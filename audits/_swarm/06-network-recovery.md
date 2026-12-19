# Investigator 6 — Network, WebSocket Reconnect & State Hygiene (S3)

Scope: `LiveWebSocketClient`, `NetworkMonitor`, `WebSocketReconnectPolicy`, `LiveStreamWatchdog`, `ManualHandshakeBuffer`, `ConversationViewModel` network/socket paths, `KhuuAPIClient`, `OfflineTranslationService`, app scene lifecycle, `ServerConnectionSheet`, Walkie cross-ref, and `backend/server` WS/session lifecycle.
Method: read-only static source audit of `main @ bb5e96b` (branch `audit/degradation-swarm`). No builds/tests/device runs (Linux host, no Xcode/iOS SDK). Every line number below was re-checked with `nl -ba`; snippets are verbatim.

## Summary table — confirmed findings

| ID | Confidence | Symptoms | Primary file:line | One-line mechanism |
|---|---|---|---|---|
| F6-01 | High | S3-Network, S1-Live | `Khuu/Protocol/LiveWebSocketClient.swift:868` + `Khuu/Features/Session/ConversationViewModel.swift:2332` | Retry budget exhaustion (5 attempts, ~20–30 s backoff) fires `onDisconnected`; VM stops the session and `reconnectNowIfWaiting()` is dead code, so returning connectivity cannot revive Auto Live. |
| F6-02 | High | S3-Network | `Khuu/Features/Session/ConversationViewModel.swift:2317` + `:908` | WS drop during manual `.translating` is ignored because `activeManualFallbackTask != nil`; if any partial output exists, `finishManualTurn` skips REST fallback and the turn hangs until the 24 s hard deadline then fails. |
| F6-03 | High | S3-Network, S2-CarPlay | `Khuu/Features/Session/ConversationViewModel.swift:645` + `Khuu/Protocol/LiveWebSocketClient.swift:339` | Any `NWPath` interface list/primary change calls `forceReconnect(.networkChanged)`, which bypasses the 1.5 s cooldown, resets `reconnectAttempt = 1`, tears down the active socket and wipes turn/handshake state on every flap. |
| F6-04 | High | S3-Network, S2-CarPlay, S1-Live | `Khuu/Features/Session/ConversationViewModel.swift:1753` + `Khuu/Audio/LiveAudioEngine.swift:1137` | Soft reconnect clears VM turn state and captured-TTS cache but never flushes playback lanes (`pendingChunks`); old-session TTS keeps playing while the new bridge restarts turn IDs at 1. |
| F6-05 | High | S3-Network, S1-Live | `Khuu/Features/Session/ConversationViewModel.swift:2621` + `:1768` | Auto reconnect builds `sessionInit` from `sessionOptionsSnapshot`, which is only refreshed on settings/ambient/network events; after minutes of conversation the new session receives stale `recentContext` and speaker memory. |
| F6-06 | Medium | S3-Network, S1-Live | `backend/server/liveBridge.ts:78` + `:1095` + `:1343` | Server waits only 1.5 s for `sessionInit`, then builds the provider bridge from defaults; a late `sessionInit` only mutates local `params` and is never applied to the live bridge (names, memory, context, glossary, partner profile lost). |
| F6-07 | Medium | S3-Network, S1-Live | `Khuu/Features/Session/ConversationViewModel.swift:1719` + `:1730` + `:1763` | Socket callbacks are hopped to the MainActor with untracked `Task`s and no socket/session generation check; stale `onDisconnected`/frames can tear down or repopulate a newer session, and a late `onReconnecting` after `ready` can wedge `.reconnecting`. |
| F6-08 | Medium | S3-Network, S1-Live | `backend/server/liveBridge.ts:926` + `:1294` | Server 15-minute idle timer is reset only by transcripts/turn completions, not by incoming audio; continuous audio with no emitted transcript is force-closed as "15 minutes of silence" with a fatal error. |
| F6-09 | Medium | S3-Network | `Khuu/App/NetworkMonitor.swift:99` + `Khuu/Features/Session/ConversationViewModel.swift:677` | If the first `NWPathMonitor` snapshot takes longer than 1.5 s, `startAutoLive` aborts with "offline"; when the first snapshot later arrives `applyPath` suppresses all callbacks (`isFirstPath`), so no recovery is triggered. |

---

## Detailed findings

### F6-01 — Auto Live dies permanently after retry-budget exhaustion; `reconnectNowIfWaiting()` is never wired

**Confidence:** High
**Symptoms:** S3-Network (session lost, requires manual cycle), S1-Live ("only cycling OFF/ON fixes it")

**Evidence — `Khuu/Protocol/LiveWebSocketClient.swift:868-889, 924-937`:**
```
            guard let fallbackOpts = state.lastOptions,
                  fallbackOpts.turnMode == "auto",
                  state.reconnectAttempt < Self.maxReconnectAttempts else {
                return FailureDecision(
                    shouldReconnect: false,
                    attempt: state.reconnectAttempt,
                    options: nil,
                    oldTask: prevTask,
                    onReconnecting: nil,
                    onDisconnected: state.onDisconnected,
                    disconnectMessage: state.lastServerErrorMessage ?? error.localizedDescription
                )
            }

            state.reconnectAttempt += 1
            let nextOpts = state.optionsProvider?() ?? fallbackOpts
            state.lastOptions = nextOpts
```
```
        let latestOptions: LiveSessionStartOptions? = lock.withLock { state in
            if state.activeGeneration == generation {
                state.reconnectSleepTask = nil
            }
            guard state.activeGeneration == generation, !state.isExplicitlyClosed else { return nil }
            let resolved = state.optionsProvider?() ?? state.lastOptions ?? decision.options
            if let resolved {
                state.lastOptions = resolved
            }
            return resolved
        }
        if let latestOptions {
            openSocket(options: latestOptions, generation: generation)
        }
```

**Evidence — `Khuu/Features/Session/ConversationViewModel.swift:2306-2338` (terminal branch):**
```
        if let reason, !reason.isEmpty, liveState != .idle {
            errorMessage = reason
        } else if liveState != .idle {
            errorMessage = "Live connection lost. Tap Live to reconnect."
        }
        stopLiveSession()
```
`stopLiveSession` clears `liveMode` (`Khuu/Features/Session/ConversationViewModel.swift:1007-1013`):
```
        turnBuffer.clear()
        activeTurns = []
        liveMode = nil
```
and the online handler is gated on that cleared `liveMode` (`Khuu/Features/Session/ConversationViewModel.swift:636-643`):
```
    public func handleNetworkBecameOnline() {
        if isAutoLiveActive {
            ws.updateOptions(buildSessionStartOptions(direction: .auto, turnMode: "auto"))
            // Covers both paused backoff retries and half-open sockets that survived an offline transition.
            ws.forceReconnect(reason: .networkChanged)
            syncCarPlaySurfaces(immediate: true)
        }
    }
```
`reconnectNowIfWaiting()` exists (`Khuu/Protocol/LiveWebSocketClient.swift:291-315`) but `grep -rn "reconnectNowIfWaiting" Khuu Packages KhuuTests --include=*.swift` returns only the protocol declaration (`:103`), the implementation (`:292`), and the test mock (`KhuuTests/ConversationViewModelTests.swift:152`). No production call site exists.

**Mechanism:**
1. Auto Live socket fails (`handleSocketFailure`) and enters the retry loop. `maxReconnectAttempts = 5` (`LiveWebSocketClient.swift:118`), backoff `min(12, 1.6^attempt)` with jitter `0.8…1.2` (`:520-524`): attempts 1–5 sleep 1.6, 2.56, 4.10, 6.55, 10.49 s = **25.3 s nominal, 20.2–30.4 s jittered**, plus up to 15 s per connection attempt (`request.timeoutInterval = 15`, `:540`). Any outage longer than that (tunnel/elevator/Wi-Fi-to-cellular handover) exhausts the budget.
2. On the next failure `state.reconnectAttempt < 5` is false (`:870`); `handleSocketFailure` returns `onDisconnected` with the error text (`:877-878`) and does not set `isExplicitlyClosed` or keep a retry loop alive (`:896-903`).
3. VM `handleSocketDisconnected` sets `errorMessage` and calls `stopLiveSession()` (`ConversationViewModel.swift:2332-2337`), which sets `liveMode = nil` (`:1009`), clears `handshakeBuffer`, calls `ws.disconnect()` (`:981-982`) → `shutdownWithoutCallbacks` sets `lastOptions = nil` (`LiveWebSocketClient.swift:267`) and bumps generation.
4. When the network returns, `NetworkMonitor.onBecameOnline` → `AppContainer` (`Khuu/App/AppContainer.swift:321-326`) → `handleNetworkBecameOnline` checks `isAutoLiveActive` (`liveMode == "auto" && liveState != .idle`, `ConversationViewModel.swift:186-188`) → false, so nothing happens. The `reconnectNowIfWaiting()` API that was designed for this (doc comment `:291`) is never invoked.
5. In contrast, Walkie explicitly keeps retry-exhausted state revivable and reconnects on foreground (`Khuu/Protocol/WalkieWebSocketClient.swift:519-531`, `:621-637`, `Khuu/App/AppContainer.swift:262`).

**Why it worsens over minutes / requires a cycle:** The longer the outage lasts, the more certain the budget exhaustion; once the 5th retry fails, all recovery state (`liveMode`, `lastOptions`) is discarded, so subsequent network returns, foregrounding, and interface switches are no-ops. The only fix is the user manually toggling Live OFF/ON, which runs `startAutoLive` → `ws.connect` and resets `lastOptions`/generation.

**Minimal root-cause fix sketch:** For `turnMode == "auto"`, treat budget exhaustion as a pause, not a terminal disconnect: keep `lastOptions`/generation open with retries suspended (Walkie's `autoReconnectPolicy.closesPermanently = false` pattern), or retry at the capped 12 s cadence indefinitely while Auto Live is active; wire `NetworkMonitor.onBecameOnline` and scene-active to `reconnectNowIfWaiting()`, and only emit `onDisconnected` on explicit user stop or non-retryable auth/HTTP errors.

---

### F6-02 — WS drop during manual `.translating` hangs 24 s and discards the turn; partial output blocks REST fallback

**Confidence:** High
**Symptoms:** S3-Network

**Evidence — `Khuu/Features/Session/ConversationViewModel.swift:2309-2319`:**
```
        if liveMode == "manual" {
            // While user is still speaking, do NOT submit partial audio or stop the session;
            // reset handshake readiness so finishManualTurn() submits the full WAV via REST fallback.
            if liveState == .speaking {
                handshakeBuffer.reset(mode: "manual")
                return
            }
            // finishManualTurn() is draining WAV / waiting for fallback; don't race it.
            if isManualFallbackInFlight || activeManualFallbackTask != nil {
                return
            }
```
**Evidence — `Khuu/Features/Session/ConversationViewModel.swift:865-875, 895-918`:**
```
        manualCompletionDeadlineTask?.cancel()
        let hardDeadlineMs = manualHardDeadlineMs
        manualCompletionDeadlineTask = Task { @MainActor [weak self] in
            guard let self else { return }
            try? await Task.sleep(for: .milliseconds(Int(hardDeadlineMs)))
            guard !Task.isCancelled, self.sessionGeneration == expectedGen else { return }
            guard self.liveMode == "manual", self.liveState == .translating else { return }
            self.ws.disconnect()
            self.errorMessage = "Translation did not complete. Tap to retry."
            self.stopLiveSession(flushPlayback: true)
        }
```
```
            if !self.handshakeBuffer.isReady() {
                // Short utterance finished before WS handshake completed (or WS dropped while speaking) — submit full WAV via REST.
                self.ws.disconnect()
                await self.runManualVoiceTurnFallback(speaker: speaker, wavBase64: capturedWav, expectedGen: expectedGen)
                return
            }

            // Manual mode sends only `activityEnd` (matching web `useLiveVoiceSession`).
            self.ws.send(.activityEnd)

            try? await Task.sleep(for: .milliseconds(Int(self.manualFallbackDelayMs)))
            guard !Task.isCancelled, self.sessionGeneration == expectedGen else { return }
            guard self.liveMode == "manual", self.liveState == .translating else { return }
            let hasStreamedOutput =
                self.isPlayingLiveAudio ||
                self.turnBuffer.getActiveTurns().contains { !$0.output.trimmingCharacters(in: .whitespacesAndNewlines).isEmpty }
            if !hasStreamedOutput {
                // Disconnect WS before handing off to the REST fallback so late WS frames cannot
                // cancel the fallback mid-flight and destroy buffered TTS.
                self.ws.disconnect()
                await self.runManualVoiceTurnFallback(speaker: speaker, wavBase64: capturedWav, expectedGen: expectedGen)
            }
            // If partial output exists, leave the stream running; the hard deadline task above
            // decides when to give up.
```
Defaults: `manualFallbackDelayMs = 12_000`, `manualHardDeadlineMs = max(20_000, delay * 2)` = **24 s** (`Khuu/Features/Session/ConversationViewModel.swift:122-123, 139`). `finishManualTurn` sets `activeManualFallbackTask` unconditionally at `:878` and never nils it when the task body finishes (`:919` end of closure), and `activeManualFallbackTask` is only cleared by `stopLiveSession` (`:953-954`) or a new turn.

**Mechanism:**
1. User records a manual turn; server sends `ready`, so `handshakeBuffer.isReady()` becomes true. Server starts streaming `outputTranscript`/`audio`, so `hasStreamedOutput` is true (or `isPlayingLiveAudio` is true).
2. User releases → `finishManualTurn()` sets `liveState = .translating`, starts the 24 s hard-deadline task and the fallback task (`:853-878`).
3. Network drops / socket errors mid-translation. `LiveWebSocketClient.handleSocketFailure` sees `turnMode != "auto"` and immediately emits `onDisconnected(error)` (`LiveWebSocketClient.swift:868-879`).
4. VM `handleSocketDisconnected` enters the manual branch; `liveState` is `.translating` (not `.speaking`), and `activeManualFallbackTask != nil`, so it **returns without error, without stopping playback, and without starting REST fallback** (`:2317-2319`).
5. Meanwhile the fallback task (after the 12 s sleep) checks `handshakeBuffer.isReady()` — still true because nothing reset it on `.translating` disconnect — so it skips the early fallback; it sends `.activityEnd` to a nil socket (dropped); after 12 s it computes `hasStreamedOutput == true` because partial text was already appended/played, so it skips `runManualVoiceTurnFallback` and leaves the stream "running" against a dead socket.
6. No further frames can arrive. At 24 s the hard-deadline task fires, shows **"Translation did not complete. Tap to retry."**, and `stopLiveSession(flushPlayback: true)` kills the turn. If the drop occurred with zero output, recovery waits the full 12 s before REST fallback; if the drop occurred during `.speaking`, fallback works only after user release (`KhuuTests/ConversationViewModelTests.swift:348-370` covers only the `.speaking` case).

**Why it hangs rather than failing immediately:** The disconnect callback deliberately suppresses all terminal handling whenever the normal finish task is in flight (step 4), and the finish task treats any partial output as "stream still healthy" (step 5) while only the 24 s hard deadline has authority to end it. There is no socket-death signal wired into the `.translating` watchdog, so the user sits in a spinner with no error until the deadline expires.

**Minimal root-cause fix sketch:** In `handleSocketDisconnected` for manual mode, treat `.translating` as a terminal WS failure: cancel the in-flight finish task's sleep, reset handshake readiness, and immediately hand the exported WAV to `runManualVoiceTurnFallback` (or `runOfflineVoiceTurnFallback` if offline), preserving already-streamed partial text if desired. In `finishManualTurn`, gate the "leave stream running" branch on an actual live socket/healthy generation rather than only `hasStreamedOutput`, and clear `activeManualFallbackTask` when the task completes.

---

### F6-03 — Interface changes force-reconnect with cooldown bypass and budget reset, thrashing the socket and wiping live turn state

**Confidence:** High
**Symptoms:** S3-Network, S2-CarPlay (phone network used by CarPlay), S1-Live

**Evidence — `Khuu/App/NetworkMonitor.swift:46-53, 110-115`:**
```
            let interfaces = path.availableInterfaces
            primaryInterfaceName = (interfaces.first(where: {
                $0.type == .wifi || $0.type == .cellular || $0.type == .wiredEthernet
            }) ?? interfaces.first)?.name ?? ""
            interfaceSignature = interfaces
                .map { "\(Self.interfaceTypeLabel($0.type)):\($0.name)" }
                .sorted()
                .joined(separator: ",")
```
```
        if !wasConnected && snapshot.satisfied {
            onBecameOnline?()
        } else if snapshot.satisfied &&
                    (prevKind != snapshot.kind ||
                     prevPrimary != snapshot.primaryInterfaceName ||
                     prevSignature != snapshot.interfaceSignature) {
            onInterfaceChanged?(snapshot.kind)
        }
```
**Evidence — `Khuu/App/AppContainer.swift:327-331`:**
```
        networkMonitor.onInterfaceChanged = { [weak self] _ in
            guard let self else { return }
            self.conversationVM.handleNetworkInterfaceChanged()
            self.walkieVM.handleNetworkInterfaceChanged()
        }
```
**Evidence — `Khuu/Features/Session/ConversationViewModel.swift:645-650`:**
```
    public func handleNetworkInterfaceChanged() {
        if isAutoLiveActive {
            ws.updateOptions(buildSessionStartOptions(direction: .auto, turnMode: "auto"))
            ws.forceReconnect(reason: .networkChanged)
        }
    }
```
**Evidence — `Khuu/Protocol/LiveWebSocketClient.swift:339-347, 363-365, 373-374`:**
```
            let bypassCooldown = reason == .serverConfigChanged
                || reason == .sampleRateChanged
                || reason == .networkChanged
            let nowUptime = ProcessInfo.processInfo.systemUptime
            guard bypassCooldown || sampleRateChanged || WebSocketReconnectPolicy.shouldAllowForceReconnect(
                lastForceReconnectUptime: state.lastForceReconnectUptime,
                nowUptime: nowUptime
            ) else { return nil }
            state.lastForceReconnectUptime = nowUptime
```
```
            state.pendingFrames.removeAll(keepingCapacity: false)
            state.reconnectAttempt = 1
            state.activeGeneration &+= 1
```
```
        onReconnecting?(1)
        openSocket(options: opts, generation: gen)
```
**Evidence — `Khuu/Features/Session/ConversationViewModel.swift:1733-1753` (state wiped on every `onReconnecting`):**
```
                updateLiveState(.reconnecting)
                self.streamWatchdog.reset()
                self.isStreamStalled = false
                self.diagnostics.isStreamStalled = false
                self.diagnostics.reconnectAttempts = attempt
                self.diagnostics.wsReconnectCount += 1
                self.turnBuffer.clear()
                self.activeTurns = []
                self.turnSignatures.reset()
                self.lastTurnCommitMonotonicMs = nil
                self.wasGateOpenLastFrame = false
                ...
                self.handshakeBuffer.reset(mode: "auto")
                self.playbackProgressTask?.cancel()
                self.playbackProgressTask = nil
                self.playbackProgressTracker.reset()
                self.activePlaybackTargetLang = nil
                self.audioEngine.clearCapturedTurnAudio()
```

**Mechanism:**
1. `NetworkMonitor` builds `interfaceSignature` from the **entire** `availableInterfaces` list (including `.other`/`.loopback` entries such as utun/VPN interfaces), and picks `primaryInterfaceName` from the first matching interface. Any change in membership, ordering-selected primary, or `interfaceKind` produces `onInterfaceChanged` after only a 350 ms debounce (`NetworkMonitor.swift:83-92`).
2. `AppContainer` forwards every such event to `handleNetworkInterfaceChanged`, which calls `ws.forceReconnect(reason: .networkChanged)` for any active Auto Live session.
3. `forceReconnect` explicitly puts `.networkChanged` in `bypassCooldown` (`:339-341`), so the shared 1.5 s `WebSocketReconnectPolicy.forceReconnectCooldownSeconds` guard is skipped entirely; it also resets `state.reconnectAttempt = 1` (`:364`) and clears `pendingFrames`/`handshakePending` (`:362-363`).
4. Every call cancels the current `URLSessionWebSocketTask` with `.goingAway` (`:372`), bumps generation, invokes `onReconnecting(1)` (`:373`), and opens a new socket. The server tears down the old bridge on close (`backend/server/liveBridge.ts:1067-1076`, `:1310-1339`) and creates a new provider bridge with turn IDs restarting at 1 (`:1383-1598`).
5. The VM `onReconnecting` handler (`:1730-1762`) clears `turnBuffer`, `activeTurns`, turn signatures, handshake buffer, playback-progress tracker, and captured-turn audio, and sets `liveState = .reconnecting`.
6. A second network event (e.g., `onBecameOnline` from `AppContainer.swift:321-326`, or a `refreshCapabilities` → `persistSettings` → `forceReconnect(.serverConfigChanged)` re-action at `ConversationViewModel.swift:300-301`) tears down the socket from step 4 before it can even become ready.

**Why it gets worse over minutes / never stabilizes:** On Wi-Fi/cellular handovers, Wi-Fi Assist, VPN toggles, or roaming, `NWPathMonitor` emits several path updates; each debounced application triggers an unthrottled teardown/rebuild (debounce floor ≈ 350 ms, so up to ~2.8 reconnect cycles/s while flapping). Because `.networkChanged` bypasses the 1.5 s cooldown and resets the retry budget, the client can retry forever in a loop where each socket is killed by the next path event. Each cycle discards in-progress fragments/turns and restarts the server bridge, so captions vanish repeatedly and audio is lost; in CarPlay sessions this is visible as progressive sluggishness, dropped speech, and repeated "Reconnecting" flashes. Returning connectivity also force-reconnects a socket that may already have auto-recovered, wiping state again.

**Minimal root-cause fix sketch:** (a) Trigger reconnects only on meaningful transitions (`kind` change or `online` transition), not on arbitrary `availableInterfaces` list churn; exclude `.other`/`.loopback` from the signature or compare only `(kind, primaryInterfaceName)`; (b) do **not** bypass `WebSocketReconnectPolicy.shouldAllowForceReconnect` for `.networkChanged` (or debounce reconnect decisions at 1–2 s); (c) never reset `reconnectAttempt` on a forced reconnect (keep the current budget), and coalesce `forceReconnect` calls made while a previous forced socket is still connecting (`handshakePending`/connecting window).

---

### F6-04 — Soft reconnect leaves queued TTS playback lanes unflushed; stale audio overlaps restarted server turn IDs

**Confidence:** High
**Symptoms:** S3-Network, S2-CarPlay, S1-Live

**Evidence — `Khuu/Features/Session/ConversationViewModel.swift:1739-1753`:**
```
                self.turnBuffer.clear()
                self.activeTurns = []
                self.turnSignatures.reset()
                self.lastTurnCommitMonotonicMs = nil
                self.wasGateOpenLastFrame = false
                // A new server bridge restarts turn ids at 1 and sends a fresh `ready`:
                // re-arm pre-ready buffering, drop stale playback-progress tracking and
                // old captured TTS audio keyed by reused turn ids, and clear the old
                // session's echo-leak latch.
                self.handshakeBuffer.reset(mode: "auto")
                self.playbackProgressTask?.cancel()
                self.playbackProgressTask = nil
                self.playbackProgressTracker.reset()
                self.activePlaybackTargetLang = nil
                self.audioEngine.clearCapturedTurnAudio()
                self.runtimeEchoLeak = false
```
**Evidence — `Khuu/Audio/LiveAudioEngine.swift:1137-1149` (`clearCapturedTurnAudio` does not touch lanes):**
```
    public func clearCapturedTurnAudio() {
        speechGate.reset()
        echoShield.reset()
        let wasResponding = stateLock.withLockUnchecked { state -> Bool in
            let wasResponding = self.clearModelRespondingLocked(&state)
            state.capturedTurnPCM24k.removeAll(keepingCapacity: false)
            state.capturedTurnOrder.removeAll(keepingCapacity: false)
            return wasResponding
        }
        if wasResponding {
            emitEngineStateChanged()
        }
    }
```
**Evidence — `Khuu/Audio/LiveAudioEngine.swift:2401-2404` (playback lane buffers are raw PCM, not keyed by turn or session):**
```
            var lane = self.laneState(in: &state, for: targetKind)
            lane.pendingChunks.append(rawPCM16)
            lane.pendingSamples += samplesAdded
            self.setLaneState(lane, in: &state, for: targetKind)
```
The engine already exposes the correct reset primitive, used for barge-in/mute (`:1164-1168`):
```
    /// Flushes in-flight live streaming playback immediately (barge-in / mute / turn cancel).
    public func flushLivePlayback() {
        audioQueue.async { [weak self] in
            self?.flushLivePlaybackOnQueue()
        }
    }
```
`flushLivePlaybackOnQueue` resets all three lanes and clears pending chunks via `resetForFlush()` (`Khuu/Audio/LiveAudioEngine.swift:2863-2871`). It is **not** called from `onReconnecting`; only VM barge-in/interrupt/stop paths do.

**Mechanism:**
1. Server streams TTS chunks (`ServerLiveFrame.audio` → `audioEngine.enqueueLivePCM24k`, `ConversationViewModel.swift:2022-2029`) which append to `speakerLane`/`earbudLane`/`bothLane` `pendingChunks` (`LiveAudioEngine.swift:2401-2404`). Chunks carry a `turnId` only for the captured-replay cache; the lane itself has no turn/session identity.
2. The WebSocket drops (ping timeout, interface switch, watchdog) while several seconds of TTS are queued or playing. `onReconnecting` clears `turnBuffer`, `activeTurns`, `playbackProgressTracker`, and `capturedTurnPCM24k` (`:1739-1753`), but not lane `pendingChunks`/active buffers; `isPlayingLiveAudio` is also not reset until the engine emits a state change.
3. The new server bridge starts a fresh session with turn IDs restarting at 1 (comment at `ConversationViewModel.swift:1744-1747`; server bridge created per connection in `backend/server/liveBridge.ts:1383-1598`).
4. Old-session TTS continues draining from the lanes at real time. When the new session's `audio` frames for turn 1 arrive, `enqueueLivePCM24kOnQueue` appends them behind the old audio (or interleaves in the same lane), so newly translated speech is played late, after speech from the discarded session. Because `playbackProgressTracker` was reset, the new session's progress/`playbackState` reporting starts fresh while the speaker is audibly playing old-turn audio; `noteLivePlaybackChunk` (`:2245-2270`) records new turn chunks with the restarted turnId while old PCM is still in the lane.
5. `turnBuffer` is empty so captions/UI no longer correspond to what is being spoken; a second reconnect before the queue drains compounds the mismatch (the VM clears state again but lanes keep draining).

**Why it gets worse over time / dirty after reconnect:** Soft reconnects are exactly the scenario where TTS is most likely queued mid-utterance (network jitter). The VM explicitly resets logical state and captured replay cache, but the engine's output queue survives because it has no session/turn epoch. Every subsequent reconnect can leave another stretch of orphaned TTS playing after captions were wiped, delaying and garbling the new session's audio. Only a full manual stop (`stopLiveSession` → `audioEngine.stopAll()` at `:985`) flushes the lanes.

**Minimal root-cause fix sketch:** In `onReconnecting` call `audioEngine.flushLivePlayback()` (or add a dedicated `resetLivePlaybackForReconnect()` that also zeroes `isPlayingLiveAudio`, lane buffers, and model-responding state) before resetting progress tracking; alternatively tag enqueued chunks with a session generation and drop chunks from an older generation inside `enqueueLivePCM24kOnQueue`/`schedulePendingLaneBuffersOnQueue`.

---

### F6-05 — Auto reconnect reuses a stale `sessionOptionsSnapshot` (old `recentContext`, speaker memory, ambient/dev flags)

**Confidence:** High
**Symptoms:** S3-Network, S1-Live (accuracy drop after reconnect)

**Evidence — `Khuu/Features/Session/ConversationViewModel.swift:1768-1773`:**
```
        ws.optionsProvider = { [sessionOptionsSnapshot] in
            sessionOptionsSnapshot.withLock { state in
                let snapshot = state
                return snapshot
            }
        }
```
**Evidence — `Khuu/Features/Session/ConversationViewModel.swift:2620-2621, 2633-2634`:**
```
            speakerMemory: speakerMemory,
            recentContext: recentContextMessages(limit: 8),
```
```
        sessionOptionsSnapshot.withLock { $0 = options }
        return options
    }
```
`buildSessionStartOptions` is only invoked from: `handleServerSettingsChanged` (`:265`), `persistSettings` (`:299`), `persistSpeakerMemory` (`:338`), `persistDevSettings` (`:354`), `handleAudioRouteDidChange` (`:506`), `handleNetworkBecameOnline` (`:638`), `handleNetworkInterfaceChanged` (`:647`), `startAutoLive` (`:733`), `startManualTurnWithGrantedPermission` (`:843`), and the ambient-noise callback (`:1694`). None of the turn commit paths (`inputTranscript`/`turnComplete`/`appendTurn` at `:1924-2129`, `:2469-2489`) refresh it, and `LiveWebSocketClient` reconnect paths (`handleSocketFailure` `:883-884`, `:929`; watchdog `forceReconnect` from `ConversationViewModel.swift:2204-2205`) only call `optionsProvider`.

**Evidence — `Khuu/Protocol/LiveWebSocketClient.swift:882-884, 924-933`:**
```
            state.reconnectAttempt += 1
            let nextOpts = state.optionsProvider?() ?? fallbackOpts
            state.lastOptions = nextOpts
```
```
            let resolved = state.optionsProvider?() ?? state.lastOptions ?? decision.options
            if let resolved {
                state.lastOptions = resolved
            }
            return resolved
```

**Mechanism:**
1. `startAutoLive()` builds options with `recentContext` = `turns.suffix(8)` at session start and stores that immutable struct in `sessionOptionsSnapshot` (`:2621`, `:2633`).
2. Over the next minutes, turns are appended to `turns` and persisted, and `sessionInit` is not re-sent; `sessionOptionsSnapshot` remains at its start-time value. (Some side effects refresh it: settings edits, speaker-memory persistence, ambient-noise changes, and network-interface callbacks. A pure conversation with no settings/ambient/network event does not.)
3. On a server-initiated close, ping/pong timeout, TCP reset, or stream-watchdog `forceReconnect(.watchdog)`, `handleSocketFailure`/`forceReconnect` resolves options via `optionsProvider` (`:883`, `:929`, `:336`). The snapshot still contains the old `recentContext`, old `speakerMemory`, old `ambientNoisy`, and any other fields captured at last refresh.
4. `openSocket` builds the new `sessionInit` from those stale options (`LiveWebSocketClient.swift:578-588`). The new server bridge seeds `SonioxSessionContextTracker`/prompt context only from that `recentContext` (`backend/server/unifiedLiveBridge.ts:385-388`) and `sessionInit` memory.
5. Meanwhile the VM clears `turnBuffer`/`activeTurns` on `onReconnecting` and the new server restarts turn IDs at 1. The user experiences a context reset to an older point in the conversation (or stale memory/ambient flags) right when a reconnect happens, with no UI indication; only a manual OFF/ON cycle calls `startAutoLive` → `buildSessionStartOptions` and restores current context.

**Why it gets worse over minutes:** The longer the session runs without a settings/ambient/network event, the larger the gap between `turns` and the snapshot. The impact is invisible until the first soft reconnect, then every subsequent soft reconnect re-seeds the server with the same stale prefix, so context-sensitive pronouns/topic carryover and speaker memory are wrong for the rest of the session.

**Minimal root-cause fix sketch:** Make the reconnect options fresh on demand: either refresh `sessionOptionsSnapshot` whenever `turns`/`speakerMemory`/`settings` change (e.g., inside `appendTurn`, `turnComplete`, `recordLearnedCorrection`) or have `optionsProvider` call a `@MainActor`/lock-protected builder that computes `recentContextMessages(limit: 8)` from current state. Add a regression test asserting reconnect `sessionInit` includes the latest 8 turns.

---

### F6-06 — Server's 1.5 s `sessionInit` wait: late `sessionInit` updates local params only and is never applied to the live provider bridge

**Confidence:** Medium (mechanism is deterministic whenever first-message latency > 1.5 s on a new socket; needs slow-link/device confirmation for frequency)
**Symptoms:** S3-Network, S1-Live

**Evidence — `backend/server/liveBridge.ts:78`:**
```
const SESSION_INIT_WAIT_MS = 1_500;
```
**Evidence — `backend/server/liveBridge.ts:1343-1358`:**
```
    if (
      params.awaitInit &&
      !sessionInitReceived &&
      !clientClosed &&
      clientWs.readyState === WebSocket.OPEN
    ) {
      await new Promise<void>((resolve) => {
        const timer = setTimeout(() => {
          resolveSessionInit = null;
          resolve();
        }, SESSION_INIT_WAIT_MS);
        resolveSessionInit = () => {
          clearTimeout(timer);
          resolve();
        };
      });
    }
```
**Evidence — `backend/server/liveBridge.ts:1383-1416` (bridge gets a copied object built from `params`):**
```
    const bridge = await connectUnified({
      apiKey: keyValidation.sonioxKey,
      ...
      params: {
        direction: params.direction,
        partnerLang: params.partnerLang,
        turnMode: params.turnMode,
        tone: params.tone,
        textOnly: params.textOnly,
        liveModel: activeLiveModel,
        liveTts: effectiveLiveTts,
        ...(effectiveLiveStt ? { liveStt: effectiveLiveStt } : {}),
        inputSampleRate: params.inputSampleRate,
        scenePreset: params.scenePreset,
        sessionGlossary: params.sessionGlossary,
        pausePacing: params.pausePacing,
        ambientNoisy: params.ambientNoisy,
        ...
        enSpeakerName: params.enSpeakerName,
        thSpeakerName: params.thSpeakerName,
        recentContext: params.recentContext,
        speakerMemory: params.speakerMemory,
        ...(params.partnerProfile
          ? { partnerProfile: params.partnerProfile }
          : {}),
        ...(params.devConfig ? { devConfig: params.devConfig } : {}),
      },
```
**Evidence — `backend/server/liveBridge.ts:1095-1119` (late `sessionInit` only mutates `params`, returns immediately):**
```
      if ('type' in msg && msg.type === 'sessionInit') {
        if (!sessionInitReceived) {
          sessionInitReceived = true;
          const sanitized = sanitizeSessionInitFrame(msg);
          if (sanitized.enSpeakerName) params.enSpeakerName = sanitized.enSpeakerName;
          if (sanitized.thSpeakerName) params.thSpeakerName = sanitized.thSpeakerName;
          if (sanitized.speakerMemory) params.speakerMemory = sanitized.speakerMemory;
          if (sanitized.recentContext.length > 0) {
            params.recentContext = sanitized.recentContext;
          }
          if (sanitized.scenePreset) params.scenePreset = sanitized.scenePreset;
          if (sanitized.sessionGlossary !== undefined) {
            params.sessionGlossary = sanitized.sessionGlossary;
          }
          if (sanitized.pausePacing) params.pausePacing = sanitized.pausePacing;
          if (sanitized.partnerProfile) {
            params.partnerProfile = sanitized.partnerProfile;
          }
          if (sanitized.devConfig && isClientDevConfigEnabled()) {
            params.devConfig = sanitized.devConfig;
          }
          resolveSessionInit?.();
          resolveSessionInit = null;
        }
        return;
      }
```
The client's URL query does not carry names/memory/recentContext/glossary (`Khuu/Protocol/LiveWebSocketClient.swift:483-495`: only direction, partnerLang, turnMode, tone, liveModel, genders, inputSampleRate, scene, pausePacing, awaitInit, optional tts/stt/ambient/gathering/textOnly), while the server's query-side defaults are empty (`backend/server/liveBridge.ts:571, 576-581`: `sessionGlossary: ''`, `enSpeakerName: ''`, `recentContext: []`, `speakerMemory: parseSpeakerMemoryFromQuery(url.searchParams.get('mem') ?? '')`).

**Mechanism:**
1. Client always connects with `awaitInit=1` (`LiveWebSocketClient.swift:494`). Server `handleClientConnection` starts the 1.5 s timer immediately on the `wss` connection event (`liveBridge.ts:1342-1358`).
2. The client sends `sessionInit` in a `sendCallQueue.async` after `wsTask.resume()` (`LiveWebSocketClient.swift:574-610`). On a slow/ congested cellular link (especially reconnect during network recovery), the first data frame can arrive >1.5 s after upgrade. The timer resolves, `sessionInitReceived` is still false.
3. Server builds and connects the provider bridge from the **empty/default** params (`recentContext: []`, empty memory/glossary/names/partnerProfile; `liveBridge.ts:1388-1417`). `sendJson({type:'ready'})` is sent (`:1597-1636`), `protocolGuard.markSetupComplete()` (`:1596`), and the client starts streaming audio.
4. The delayed `sessionInit` arrives after setup; the handler updates only the local `params` object (`:1099-1115`) and returns (`:1119`). The already-created bridge holds its own closed-over values (`backend/server/unifiedLiveBridge.ts:345-368`, `:385-388`, `:411-417`); no `activeBridge.updateMemory/updatePartnerProfile/onContextSeed` is called. The handler also has no branch for `protocolGuard.isSetupComplete()`.
5. Result: speaker names, speaker memory, recent context, session glossary, partner profile, and dev config from `sessionInit` are silently ignored for that entire connection; `scenePreset`/`pausePacing` in the URL survive, but memory/context/glossary/names do not. The client receives `ready` and shows a normal listening state, so the user cannot tell.

**Why it matters after reconnects:** Reconnects happen when the network is poor, maximizing first-frame latency; after every such reconnect the server bridge starts context-free, compounding F6-05. Only a later settings change (`persistSpeakerMemory` sends `memoryUpdate`) or manual session cycle can reapply memory/context.

**Minimal root-cause fix sketch:** For `awaitInit` connections, do not proceed past the wait on timeout without either (a) rejecting/closing so the client retries with fresh `sessionInit`, or (b) forwarding a late `sessionInit` into the already-created bridge (apply `speakerMemory/glossary/context/partnerProfile` via the bridge's existing update APIs and speaker names via a name-update API). Also allow query params (`enName`, `thName`, `mem`) to carry the values or send `sessionInit` before upgrading/allow a longer/acknowledged handshake.

---

### F6-07 — Socket callbacks hop to MainActor via untracked `Task`s; no generation/session check, so stale events can tear down or wedge a newer session

**Confidence:** Medium (race depends on MainActor queue ordering/backlog; code has no epoch token on any of the three callbacks)
**Symptoms:** S3-Network, S1-Live

**Evidence — `Khuu/Features/Session/ConversationViewModel.swift:1718-1723, 1730-1733, 1763-1766`:**
```
        ws.onFrame = { [weak self] frame in
            Task { @MainActor [weak self] in
                self?.handleServerFrame(frame)
            }
        }
```
```
        ws.onReconnecting = { [weak self] attempt in
            Task { @MainActor [weak self] in
                guard let self, self.isAutoLiveActive else { return }
                updateLiveState(.reconnecting)
```
```
        ws.onDisconnected = { [weak self] reason in
            Task { @MainActor [weak self] in
                self?.handleSocketDisconnected(reason: reason)
            }
        }
```
**Evidence — `Khuu/Features/Session/ConversationViewModel.swift:1871-1872, 2172-2176, 2306-2307`:**
```
    private func handleServerFrame(_ frame: ServerLiveFrame) {
        guard liveMode != nil && liveState != .idle else { return }
```
```
        case .error(let message, let fatal):
            errorMessage = message
            if fatal {
                stopLiveSession()
            }
```
```
    private func handleSocketDisconnected(reason: String?) {
        guard liveMode != nil && liveState != .idle else { return }
```
No check of `sessionGeneration` or of which socket produced the callback exists in any of these handlers (`sessionGeneration` is only used by async tasks such as `startAutoLive`, `finishManualTurn`, fallbacks). `LiveWebSocketClient` evaluates its generation guard before invoking the callback (`LiveWebSocketClient.swift:659-660, 685-687, 814`), but the callback body only enqueues an unstructured `Task`; delivery is not generation-gated.

**Evidence — late-reset wedge path (`Khuu/Features/Session/ConversationViewModel.swift:1732-1748` and `Packages/KhuuCore/Sources/KhuuCore/Reducers/LiveStreamWatchdog.swift:61-65`):**
```
                guard let self, self.isAutoLiveActive else { return }
                updateLiveState(.reconnecting)
                self.streamWatchdog.reset()
                ...
                self.handshakeBuffer.reset(mode: "auto")
```
```
        guard liveMode != nil,
              liveState != .idle,
              liveState != .connecting,
              liveState != .reconnecting else {
            return clearStall()
        }
```

**Mechanism:**
1. **Stale `onDisconnected` kills a new/revived session.** `handleSocketFailure` resolves its decision for generation G and calls `onDisconnected` from the receive task (`LiveWebSocketClient.swift:898-901`). The VM closure enqueues `Task { @MainActor handleSocketDisconnected }`. If the user has meanwhile stopped/restarted Auto Live, changed status (e.g. a NetworkMonitor `onBecameOnline` force-reconnect revives the socket before the queued disconnect Task runs), or started a Manual turn, `handleSocketDisconnected` only checks `liveMode != nil && liveState != .idle` (`:2307`). It then runs the auto branch `stopLiveSession()` (`:2332-2337`), tearing down the brand-new session and showing the old socket's error. The same applies to a stale fatal `.error` frame (`:2172-2176`) or stale `ready`/transcript/`audio` frames (`handleServerFrame` only checks `liveMode`/`liveState`), which can re-apply old turn IDs/audio (IDs restart at 1 per connection) onto the new session.
2. **Late `onReconnecting` after `ready` wedges the UI in `.reconnecting`.** `forceReconnect` calls `onReconnecting?(1)` before `openSocket` (`LiveWebSocketClient.swift:373-374`), and `runReceiveLoop` later calls `onFrame` for `ready` (`:707`); each callback encapsulates its work in a separate unstructured `Task { @MainActor }` (`:1719-1722`, `:1730-1732`). Swift does not guarantee FIFO execution across independently enqueued unstructured Tasks on MainActor, particularly under main-thread backlog (large transcript/CarPlay updates). If the `ready` Task runs first, it sets `liveState = .listening` and calls `handshakeBuffer.markReadyAndDrain` (`:1898-1909`) making the buffer ready. When the delayed `onReconnecting` Task then runs, it sets `liveState = .reconnecting` (`:1733`) and calls `handshakeBuffer.reset(mode: "auto")` (`:1748`) setting `isReady = false`. The server sends `ready` only once per connection (`backend/server/liveBridge.ts:1597` `if (!readySent ...)`), so no later `ready` re-arms the buffer. From then on `handleCaptureFrameFromAudioThread` buffers every audio frame instead of sending it (`ManualHandshakeBuffer.acceptCapturedFrames` returns `[]` while `!isReady`, `Packages/KhuuCore/Sources/KhuuCore/Reducers/ManualHandshakeBuffer.swift:76-95`), and `LiveStreamWatchdog.evaluate` clears stall tracking whenever `liveState == .reconnecting` (`LiveStreamWatchdog.swift:61-65`), so the stream watchdog never force-reconnects. The socket is healthy but the session is silently stuck in "Reconnecting", audio is never sent, and the user sees no translation until manually cycling Live.

**Why it does not fail immediately / gets worse over minutes:** Both problems need only one delayed MainActor hop or one user action in the callback queue window; as MainActor load grows over a long session (S1/S2 UI/carplay work), hop latency grows and the window widens. The wedge path is permanent for that socket (no re-sent `ready`; watchdog disabled in `.reconnecting`), so minutes of audio are buffered and evicted (75 frames/180 KB auto) without translation.

**Minimal root-cause fix sketch:** Pass an epoch token through the callbacks: have `LiveWebSocketProviding` callbacks carry `generation` (or have the VM capture `sessionGeneration` plus a per-connect token when calling `connect`/`forceReconnect`), and reject any `handleServerFrame`/`handleSocketDisconnected`/`onReconnecting` whose token does not match the active session/socket. Also do the handshake/state transitions synchronously on the MainActor (mark `connecting`/reset state *before* calling `openSocket`), and record a `readyReceived` epoch so a late `onReconnecting` for an older socket is ignored; never reset the handshake buffer on `onReconnecting` if a `ready` has already been received for that generation.

---

### F6-08 — Server 15-minute idle timeout counts only transcripts/turn completions, not audio frames; active audio is force-closed as "15 minutes of silence"

**Confidence:** Medium (code path is definite; product intent of the idle timeout is not documented as audio-based)
**Symptoms:** S3-Network, S1-Live

**Evidence — `backend/server/liveBridge.ts:74-79, 926-930`:**
```
const AUTO_LIVE_IDLE_TIMEOUT_MS = 15 * 60 * 1000;
const AUTO_LIVE_MAX_SESSION_AGE_MS = 90 * 60 * 1000;
const MANUAL_LIVE_IDLE_TIMEOUT_MS = 15 * 60 * 1000;
const MANUAL_LIVE_MAX_SESSION_AGE_MS = 30 * 60 * 1000;
const SESSION_INIT_WAIT_MS = 1_500;
const CLIENT_PING_INTERVAL_MS = 25_000;
```
```
  const sessionStartedAt = Date.now();
  let lastActivityAt = sessionStartedAt;
  const markActivity = () => {
    lastActivityAt = Date.now();
  };
```
**Evidence — `backend/server/liveBridge.ts:1006-1023`:**
```
    if (now - lastActivityAt >= idleLimitMs) {
      clientClosed = true;
      clearInterval(keepaliveInterval);
      sendJson({
        type: 'error',
        error:
          turnMode === 'auto'
            ? 'Auto Live paused after 15 minutes of silence. Tap Live to resume.'
            : 'Live session paused after 15 minutes of inactivity.',
        fatal: true,
      });
      closeBridge();
      try {
        clientWs.close(1000, 'Idle timeout');
      } catch {
        // Ignore close race
      }
      return;
    }
```
**Evidence — `backend/server/liveBridge.ts:1293-1300` (audio input path does not call `markActivity`):**
```
      for (const payload of result.inputs) {
        if ('audio' in payload && payload.audio.data) {
          activeBridge.sendAudioBase64(payload.audio.data);
        } else if ('activityEnd' in payload) {
          activeBridge.onActivityEnd();
        } else if ('audioStreamEnd' in payload) {
          activeBridge.onAudioStreamEnd();
        }
      }
```
`markActivity()` is only called at `:1244` (gatheringSpeakerUpdate), `:1249` (devConfigUpdate), `:1426`/`:1464` (input/output transcripts), `:1487` (non-empty turnComplete), `:1525` (bargeIn), `:1560` (gatheringSpeaker). The client app-level ping (`type:'ping'`) and the `missedClientPongs` reset at `:1089` do not touch `lastActivityAt`.

**Mechanism:**
1. `lastActivityAt` starts at WebSocket connect (`:926-927`). Every incoming audio frame follows `result.inputs` → `activeBridge.sendAudioBase64` (`:1293-1295`) with **no** `markActivity()`; even WebSocket pings/messages only reset `missedClientPongs` (`:1089`).
2. If the STT layer emits no `inputTranscript`/`outputTranscript`/non-empty `turnComplete` for 15 minutes (continuous ambient/noise audio, a user who speaks a language the STT rejects, a stalled/empty STT upstream that still accepts audio, or muted/held capture with audio frames flowing), `now - lastActivityAt` reaches 15 minutes.
3. The keepalive interval (`CLIENT_PING_INTERVAL_MS = 25 s`) sends a **fatal** error frame, closes the bridge, and closes the socket (`:1006-1023`).
4. Client `handleServerFrame` receives `.error(fatal: true)` and calls `stopLiveSession()` (`ConversationViewModel.swift:2172-2176`), ending the Auto Live session with "Tap Live to resume" even though the microphone stream was active the whole time. The 90-minute hard age limit (`:1026-1043`) similarly ends auto sessions with a fatal message.

**Why it takes minutes to show up:** The counter is silent and monotonic; a session can run with continuous audio for 14:59 and then fail abruptly, forcing a manual restart (matching "only cycling fixes it" for long sessions). It is not network loss, yet presents as an unexplained session drop.

**Minimal root-cause fix sketch:** Call `markActivity()` on accepted audio frames (and maybe `activityStart`/`sessionInit`), or base idle detection on (audio received OR transcript emitted) rather than transcripts alone; keep a separate "no-output" degraded health signal for a genuinely stalled STT instead of closing with a fatal "silence" error. If the 90-minute cap is intentional, rotate the session proactively with a `ready`-style re-init rather than fatal termination.

---

### F6-09 — Cold-start `NWPathMonitor` first snapshot slower than 1.5 s aborts Auto Live as offline; first snapshot never fires recovery callback

**Confidence:** Medium (timing dependency on NWPathMonitor first update >1.5 s; logic is deterministic once that occurs)
**Symptoms:** S3-Network

**Evidence — `Khuu/App/NetworkMonitor.swift:99-106`:**
```
        let isFirstPath = !hasReceivedInitialPath
        hasReceivedInitialPath = true
        isConnected = snapshot.satisfied
        interfaceKind = snapshot.kind
        primaryInterfaceName = snapshot.primaryInterfaceName
        lastInterfaceSignature = snapshot.interfaceSignature

        guard !isFirstPath else { return }
```
**Evidence — `Khuu/App/NetworkMonitor.swift:122-130`:**
```
    public func waitForInitialPath(maxWaitMs: Int = 1_500) async {
        guard !hasReceivedInitialPath else { return }
        let stepMs = 50
        let iterations = max(1, maxWaitMs / stepMs)
        for _ in 0..<iterations {
            guard !hasReceivedInitialPath, !Task.isCancelled else { return }
            try? await Task.sleep(for: .milliseconds(stepMs))
        }
    }
```
**Evidence — `Khuu/Features/Session/ConversationViewModel.swift:675-692`:**
```
        if let monitor = networkMonitor {
            if !monitor.hasReceivedInitialPath {
                await monitor.waitForInitialPath()
            }
            guard !Task.isCancelled, sessionGeneration == startGen else { return }
            if !monitor.isConnected {
                let msg: String
                if settings.offlineFallbackEnabled && settings.partnerLanguage == .et {
                    msg = offlineEnThOnlyMessage
                } else if settings.offlineFallbackEnabled {
                    msg = "Auto Live requires internet. Use Tap-to-Speak or typing for offline EN↔TH translation."
                } else {
                    msg = "You're offline. Reconnect to start Auto Live."
                }
                errorMessage = msg
                toastCenter?.show(.init(id: "auto-live-offline", message: msg, tone: .warning, placement: .top))
                return
            }
        }
```

**Mechanism:**
1. Cold launch with VPN/cellular/Wi-Fi association in progress: `NetworkMonitor` starts `NWPathMonitor` (`:68-80`) and debounces every path update by 350 ms (`:83-92`).
2. User taps Auto Live immediately. `startAutoLive` awaits `waitForInitialPath()` for at most 1.5 s (`:677`). If no snapshot arrived (monitor initial path + debounce >1.5 s), `hasReceivedInitialPath` is still false and `isConnected` retains its default `false` (`NetworkMonitor.swift:17-21`).
3. `startAutoLive` treats that as offline: sets `errorMessage`/toast "You're offline. Reconnect to start Auto Live." and returns without calling `ws.connect()` (`ConversationViewModel.swift:680-692`).
4. The first path snapshot arrives shortly after: `applyPath` sets `isConnected = true`, but `isFirstPath` is true, so `guard !isFirstPath else { return }` (`:106`) suppresses both `onBecameOnline` and `onInterfaceChanged` (`:108-115`). `AppContainer` network handlers (`AppContainer.swift:321-331`) therefore never run, and no retry of the aborted `startAutoLive` occurs.
5. The user must notice the error and tap Live again; until then the session is never started despite working connectivity.

**Why it matters:** Every cold start on slow-to-initialize connectivity (common with cellular data + VPN or after airplane mode toggle) can hit the 1.5 s bound; the suppressed first-path callback removes the only automatic recovery. It is a start-time hang rather than progressive degradation, but directly matches S3 "drops, hangs, bad recovery".

**Minimal root-cause fix sketch:** Distinguish "path unknown" from "offline" after the wait (retry/wait longer), or keep the Auto Live start pending and resume when the first satisfied path arrives; alternatively emit a one-shot `onBecameOnline`/`onInitialPath` callback when the first satisfied snapshot arrives so `handleNetworkBecameOnline` can start/force-reconnect the session.

---

## 1. Full state-machine / failure-path table

| Trigger | Exact code path (file:line) | Callbacks fired | ViewModel reaction | User-visible outcome | Recovery behavior | Stale-state risks |
|---|---|---|---|---|---|---|
| Clean WS close from server (1000 idle/max-age, bridge `close()`, or 1001 restart) | Server `liveBridge.ts:1006-1043` (sends fatal error + close 1000), `:1310-1339` (error frame + close), `:866-883` (1001 on shutdown); client `runReceiveLoop` `LiveWebSocketClient.swift:648, 712-715` → `handleSocketFailure` `:800-938` | Fatal-error case: `onFrame(.error(fatal))`; no `onDisconnected` because `isExplicitlyClosed`/`didEmitFatalError` short-circuits `:843-853`. Plain close: `onReconnecting(attempt)` then `onFrame(.ready)` on new socket or terminal `onDisconnected(reason)` when budget exhausted | Fatal: `ConversationViewModel.swift:2172-2176` sets `errorMessage`, `stopLiveSession()`. Plain close retry: `onReconnecting` `:1730-1762` sets `.reconnecting`, clears `turnBuffer/activeTurns/turnSignatures/handshakeBuffer/playbackProgressTracker/capturedTurnPCM`. Terminal: `handleSocketDisconnected` `:2306-2338` → error + stop | Fatal: session ends with server's message (e.g., "90-minute limit"). Plain close: brief "Reconnecting", captions cleared, resumes on new `ready` | Auto: exponential backoff, up to 5 retries `:868-893`, ready resets budget only after ≥10 s stable (`WebSocketReconnectPolicy.swift:14-23`, checked at `LiveWebSocketClient.swift:834-839`); fatal: none (manual restart) | Stale `sessionOptionsSnapshot` seeded into new bridge (F6-05), stale TTS lanes play (F6-04), stale `activeHealthBanner`/`errorMessage` persist; late old callbacks (F6-07) |
| Abnormal receive error (network lost, TCP reset, DNS, TLS, decode/transport URLError) | `LiveWebSocketClient.swift:648, 712-715` → `handleSocketFailure` `:800-938`; `isNonRetryableFailure` `:769-798`; decision lock `:813-894` | `onReconnecting(attempt)` + backoff (`:905-937`); or `onDisconnected(message)` on terminal/non-retryable (`:898-902`) | `onReconnecting`: state `.reconnecting`, clears turn/handshake/playback tracking (`ConversationViewModel.swift:1730-1762`); terminal: error + `stopLiveSession()` (`:2332-2337`) | Brief reconnect; if outage >~20–30 s (plus connect timeouts), error "Live connection lost. Tap Live to reconnect." and session ends | Retry canonical only when `turnMode == "auto"`; manual gets immediate `onDisconnected` (`:868-869`) → REST/offline fallback paths | Same as above; retry budget reset only after 10 s stable; `lastServerErrorMessage` reused as disconnect text (`:878`); manual `.translating` early-return (F6-02) |
| Ping/pong timeout (half-open socket) | `runPingLoop` `LiveWebSocketClient.swift:719-767`: sleep 15 s → send app `ping` (`:737-743`) → wait 10 s (`:746`) → if no inbound frame since `sentAt`, `task.cancel(.goingAway)` (`:761-764`) → `receive` throws → `handleSocketFailure` | None directly from ping loop; cancellation makes `runReceiveLoop` enter catch → `onReconnecting`/`onDisconnected` as above | Same as receive error; VM watchdog independent (`streamWatchdog` resets on reconnecting `:1734`) | Translation stalls up to ~25 s+ before "Reconnecting"; then recovery/terminal | Retry as above; any inbound frame (including queued TTS) suppresses pong timeout (`:756-758`) | One-way (downstream alive/upstream dead) not caught if inbound frames keep arriving; no generation leakage due to lock checks `:727, 750`; VM stream watchdog only active when `expectingServerResponse` (`LiveStreamWatchdog.swift:68-74`) |
| Send failure (`task.send` error) | `transmit` `LiveWebSocketClient.swift:452-477` / `runPingLoop` `:737-743` / init send `:593-598` → `handleSendError` `:635-643` logs and `task.cancel(.goingAway)`; recovery relies on `receive()` throwing → `handleSocketFailure` | `onReconnecting`/`onDisconnected` only after receive loop error path (`:712-715`) | Same as receive error | Same as receive error; if `receive()` does not unblock, socket can stay cancelled with no callback (lead, see §5) | Same retry logic; failed send's frame was already removed from `pendingFrames` by `dequeueFrameLocked` (`:417`), stream continues with new socket | `inFlightSends` not decremented on error but reset in `handleSocketFailure` (`:828`); `pendingFrames` cleared on failure (`:829`) drops queued controls |
| 401/403/404/400/405/426 or 200–399 non-101 upgrade; closeCode policyViolation (1008)/protocolError (1002)/unsupportedData (1003); invalid URL | Upgrade rejection in `backend/server/liveBridge.ts:788-824`, `:1365-1377`; client `isNonRetryableFailure` `LiveWebSocketClient.swift:769-798`; decision `:855-865` sets `isExplicitlyClosed = true`; invalid URL `openSocket` `:529-537`; close-code mapping `:790-797` | `onDisconnected(message)` only; no `onReconnecting`, no `onFrame` (unless server earlier sent a fatal `.error` frame on 1008 close, handled separately) | `handleSocketDisconnected(reason)` `ConversationViewModel.swift:2332-2337`: `errorMessage = reason`, `stopLiveSession()` | Error toast with actionable reason ("Update your API token in Settings", "endpoint not found", etc.); session ends | None; manual tap after fixing credentials/settings. `ServerConnectionSheet` save calls `handleServerSettingsChanged` only if `isAutoLiveActive` (`:262-267`), which is false after stop | `authUnauthorized` flag is not set for WS 401 (only REST `noteUnauthorizedIfNeeded` at `:255-259`); `lastOptions` cleared by stop (`LiveWebSocketClient.swift:267`) |
| Server `error` frame, non-fatal (e.g., 429/529/timeout mapped non-fatal) | `liveBridge.ts:1310-1340` sends `{type:'error', fatal:false}` then `close()`; `:1566-1586` maps runtime errors; client `runReceiveLoop` `:695-704` stores `lastServerErrorMessage`, forwards frame; server close → receive error → `handleSocketFailure` retryable | `onFrame(.error)` then `onReconnecting` (if close) or none; `onDisconnected` if budget exhausted using stored message | `handleServerFrame` `:2172-2176` sets `errorMessage = message` (toast), keeps session because `fatal == false`; on subsequent close `onReconnecting` wipes turn state | Error toast (e.g., "rate limit") while socket reconnects or continues | Retry with backoff; updated `ready` clears `lastServerErrorMessage` (`LiveWebSocketClient.swift:693`) | Toast remains even after successful reconnect (`errorMessage` not cleared by `.ready`); nonfatal error while server doesn't close means live continues with the error toast |
| Server `error` frame, fatal (auth/config/provider, idle/max age, repeated runtime failures) | `liveBridge.ts:1009-1016, 1029-1036, 1368-1372, 1579-1585, 1700-1704`; client `runReceiveLoop` `:695-703` sets `isExplicitlyClosed/didEmitFatalError`, cancels ping, forwards `onFrame`, cancels task and returns | `onFrame(.error(fatal:true))` only; `handleSocketFailure` later returns silently due to `:843-853` | `ConversationViewModel.swift:2172-2176`: `errorMessage = message`; `stopLiveSession()` → `ws.disconnect()`, clears all state | Session ends with server's fatal message; user must tap Live again | None (intentional for fatal auth/config, but also used for idle/max-age and repeated key errors) | Fatal frame callback is async `Task` (F6-07); if it runs after 2nd session start it stops that new session (`:2174-2175`) |
| Stream watchdog stall (no translation progress) | VM `startStreamWatchdog` `ConversationViewModel.swift:2209-2219` 500 ms tick → `evaluateStreamWatchdog` `:2192-2207`; `LiveStreamWatchdog.evaluate` `Reducers/LiveStreamWatchdog.swift:44-105` (6 s stall, 15 s force reconnect, auto only `:90-96`; skip pong `ConversationViewModel.swift:1875`; reset on any non-pong frame `:2183-2190`, `:1734`) → `ws.forceReconnect(.watchdog)` `:2204-2205` | `forceReconnect`: `onReconnecting(1)` then new socket; if cooldown blocks or no options, returns nil silently (`LiveWebSocketClient.swift:332-346`); no `onDisconnected` | `onReconnecting` → `.reconnecting`, clears turn/handshake/playback tracking, resets watchdog again (`:1734`) | UI `isStreamStalled` banner after 6 s; auto reconnect at 15 s; manual mode never force-reconnects | New socket via `forceReconnect` (bypassCooldown false for `.watchdog`; 1.5 s cooldown may reject if a prior forceReconnect happened <1.5 s ago); resets `reconnectAttempt = 1` (`:364`) | `didForceReconnectForStall` latches true until next server frame or `reset()`; if forceReconnect returns nil due to cooldown the latch remains true until a frame arrives (`LiveStreamWatchdog.swift:85-96`, `:31-38`); stale context on reconnect (F6-05) |
| `NWPath` offline → online | `NetworkMonitor.applyPath` `Khuu/App/NetworkMonitor.swift:108-109` → `onBecameOnline`; `AppContainer.swift:321-326`: `conversationVM.handleNetworkBecameOnline()`, `walkieVM.handleNetworkInterfaceChanged()`, `Task { refreshCapabilities() }`; VM `ConversationViewModel.swift:636-643` guards `isAutoLiveActive`, refreshes options, `forceReconnect(.networkChanged)` bypass cooldown; persistent settings changes from `refreshCapabilities` → `persistSettings` can call `forceReconnect(.serverConfigChanged)` (`:227-229`, `:299-301`) | `forceReconnect`: `onReconnecting(1)` + new socket. If budget already exhausted and VM stopped: no callback (guard fails) | `onReconnecting` clears turns/handshake/playback tracking; `refreshCapabilities` may call `applyCapabilities` → `persistSettings` (`:227-229`) → another `forceReconnect` if connect-time settings changed | If session was still active: "Reconnecting" then listening; if session had already been stopped by budget exhaustion: **nothing happens** (F6-01). Can tear down an already-healthy auto-recovered socket | Immediate `forceReconnect` (no backoff, cooldown bypassed); if socket was nil/sleeping, opens immediately | Double force-reconnect possible (network handler + capabilities→persistSettings), stale state wipe, budget reset `attempt=1`; offline transition itself has no callback (`NetworkMonitor.swift:108-115`) |
| Interface switch Wi-Fi ↔ cellular (or any interface list/primary change) | `NetworkMonitor.applyPath` `:110-114` (`onInterfaceChanged`) after 350 ms debounce `:83-92`; `AppContainer.swift:327-331`; `ConversationViewModel.swift:645-649` `updateOptions` + `forceReconnect(.networkChanged)`; `LiveWebSocketClient.swift:339-374` cooldown bypass, `pendingFrames` clear, `reconnectAttempt=1`, cancel old task, `onReconnecting(1)`, `openSocket` | `onReconnecting(1)`; `onFrame(.ready)` on new socket; old socket's generation-invalid errors suppressed (`:814-824`) | `onReconnecting` wipes `turnBuffer/activeTurns/turnSignatures/handshakeBuffer/playbackProgressTracker/capturedTurnPCM` (`:1730-1762`), `liveState=.reconnecting`; `ready` restores `.listening` and drains buffered audio (`:1898-1909`) | Immediate "Reconnecting"; in-progress captions vanish, TTS/lanes keep playing old audio, buffered audio from before ready can replay; repeated flaps keep resetting | Always immediate reconnect; no cooldown (`:339-341`); retry budget reset to 1 each time (`:364`) | Thrash (F6-03), stale TTS lanes (F6-04), stale options snapshot refreshed here by `buildSessionStartOptions` (`:647`) but new `onReconnecting` race (F6-07) |
| Audio route / sample-rate reconnect (8 kHz narrowband ↔ 16 kHz wideband) | `audioRoute.onRouteDidChange` → `AppContainer.swift:284-291` → `ConversationViewModel.handleAudioRouteDidChange` `:485-515`; if `isAutoLiveActive` and `activeSessionSampleRateHz != desiredRate (8k if narrowband else 16k)` (`:499-509`): set rate, `syncAudioConfig`, `audioEngine.startCapture(clearManualBuffer:false)`, `ws.updateOptions(buildSessionStartOptions)`, `ws.forceReconnect(.sampleRateChanged)` (bypass cooldown); else `syncAudioConfig` + CarPlay sync | `onReconnecting(1)` + new socket; `onFrame(.ready)`; if rate unchanged: no socket callback (only `syncAudioConfig`) | `onReconnecting` clears turn/handshake/playback tracking; new socket receives new `inputSampleRate` in URL (`LiveWebSocketClient.swift:491`) and `sessionInit`; `lastSocketInputSampleRate` updated on `openSocket` (`:560`) | Brief reconnect on 8k↔16k switch; audio may have brief gap; without route rate change just audio config update | Immediate reconnect with fresh options; `forceReconnect` sampleRateChanged bypass even though `opts`/`lastSocketInputSampleRate` compare is also checked (`:337-346`) | Playback lanes not flushed (F6-04); `onRouteDidChange` can fire during `ensureActive` inside `startAutoLive` before `activeSessionSampleRateHz` is set (`:728-730`) so the reconnect branch is skipped there (intended); stale snapshot if other routes call forceReconnect |
| App background → foreground | Background: `KhuuApp.swift:104-116` → `AppContainer.handleSceneDidEnterBackground` `:274-280` (idle timer off, walkie hidden, nearby pause, flush persistence). Active: `AppContainer.handleSceneDidBecomeActive` `:256-272`: haptics restart, `audioRoute.refreshRouteSnapshot`, `syncAutoCarAudioProfileIfNeeded`, nearby resume, **`walkieVM.reconnectNowIfNeeded()`**, idle timer — no Live WS action | No Live socket callback unless route/auto-car refresh triggers `onRouteDidChange` → `handleAudioRouteDidChange` (possible sample-rate reconnect `:499-509`); otherwise ping loop resumes on its own | `walkieVM` explicitly reconnects; Live relies on `audioRoute` callback or later ping/stream failure | After backgrounding, half-open Live socket may show stale "Listening" until ping/pong watchdog (~25 s cycle after resume) or stream watchdog (only when expecting response) fires; Walkie has explicit foreground recovery, Live does not | No explicit live foreground reconnect/health check; eventual auto-retry or budget exhaustion (F6-01) | Half-open socket can be ignored while idle listening; heartbeat suppression via inbound frames (`:756-758`); no scene-active hook for live |
| Explicit disconnect (`stopLiveSession`/user OFF) while reconnect sleeping | `ConversationViewModel.stopLiveSession` `:947-1024` → `ws.disconnect()` → `LiveWebSocketClient.shutdownWithoutCallbacks` `:262-289`: increments `activeGeneration`, sets `isExplicitlyClosed=true`, `lastOptions=nil`, clears pending/handshake, cancels `reconnectSleepTask` + receive/ping + task; old sleep in `handleSocketFailure` wakes, checks generation/isExplicitlyClosed (`:910-919`, `:924-934`) and returns nil; old `handleSocketFailure` guard `:814` ignores generation mismatch | None from socket (`shutdownWithoutCallbacks` deliberately fires no callbacks); VM sets `.idle`, clears all state/timers/tasks (`:952-1023`) | No callbacks; UI returns idle; `CarPlay/NowPlaying/LiveActivity` deactivated (`:1005-1006`, `:1023`) | Session cleanly stops; no ghost reconnect | Verified correct: cancellation + generation bump prevents sleep completion from opening a socket; pending old send completions fail generation/task identity (`:462-463`) | `shutdownWithoutCallbacks` clears `pendingFrames` and `lastOptions` (`:267, 274`); detached VM callback Tasks from pre-stop frames can still run after stop/new start (F6-07) |
| Settings server URL/token/model change | `ServerConnectionSheet.swift:582-611` saves keychain then `applyCapabilities` (`:608`) and `handleServerSettingsChanged` (`:609-611`); VM `:262-267` updates options + `forceReconnect(.serverConfigChanged)` if auto active; `persistSettings` `:299-301` may also `forceReconnect(.serverConfigChanged)` for model/TTS/STT/name changes | `onReconnecting(1)` + new socket; both changes can call `forceReconnect` back-to-back (serverConfigChanged bypasses cooldown `LiveWebSocketClient.swift:339`) | Updates options from current settings; `forceReconnect` wipes live turn/handshake state via `onReconnecting` | Reconnects with new server/token/model; any in-flight turn/caption lost | Immediate reconnect (cooldown bypass); first socket may be cancelled by second `forceReconnect` before ready | Double-forceReconnect race on save when capability application changes connect-time settings; `handleServerSettingsChanged` no-ops if session already stopped (`isAutoLiveActive` false) so a token fix after 401 still requires manual Live start |

---

## 2. Reconnect budget / backoff / cooldown analysis

**Attempt budget.**
- `maxReconnectAttempts = 5` (`LiveWebSocketClient.swift:118`), `reconnectAttempt` in `State` (`:143`).
- Initialized/reset to 0 in `connect` (`:232`), `reconnectNowIfWaiting` (`:304`), and conditionally in `handleSocketFailure` via `WebSocketReconnectPolicy.shouldResetAttemptBudget(connectedAtUptime:failedAtUptime:)` (`:834-839`).
- `connectedAtUptime` is set only when a `.ready` frame is received (`:688-692`), cleared in `openSocket` (`:559`) and `handleSocketFailure` (`:840`). The budget resets only when a connection failed **≥10 s after its `ready`** (`WebSocketReconnectPolicy.swift:9, 14-23`). A server that sends `ready` then drops within 10 s does not reset the budget; after 5 attempts the session is declared disconnected (`:868-880`).
- `forceReconnect` sets `state.reconnectAttempt = 1` (`:364`) — it never preserves the prior budget and never sets 0. Therefore every forced reconnect gives the next socket a fresh partial budget (up to attempt 5), and a forced reconnect immediately followed by failures only gets 4 auto retries before exhaustion. `networkChanged`/`serverConfigChanged`/`sampleRateChanged` are all cooldown-bypassed, so repeated user/network/route events reset this budget repeatedly.
- Exhaustion does **not** set `isExplicitlyClosed` (unlike non-retryable failures at `:855-865`), but the VM's `handleSocketDisconnected` calls `stopLiveSession()` → `ws.disconnect()` (`shutdownWithoutCallbacks` sets `isExplicitlyClosed = true`, `lastOptions = nil`), so the client-side "revivable" property is lost by the VM layer (F6-01).

**Backoff.**
- `reconnectBackoffSeconds(attempt:) = min(12.0, pow(1.6, attempt)) * clamp(jitter, 0.5, 1.5)` with jitter `0.8...1.2` (`:519-524`).
- Attempts 1–5: 1.6, 2.56, 4.096, 6.5536, 10.48576 s → nominal 25.30 s, range 20.24–30.35 s. Each connection attempt itself has `request.timeoutInterval = 15` (`:540`), so the wall-clock time to exhaustion can reach ~20 s (fast fail) to ~2+ minutes (each attempt hanging to timeout).
- The sleep is cancellable (`reconnectSleepTask` stored `:910-919`, awaited `:922`); cancellation is handled via token checks after wake (`:924-934`).

**forceReconnect gating.**
- Requires `!isExplicitlyClosed` and `lastOptions != nil` (`:332-335`); returns nil silently otherwise.
- `bypassCooldown` for `.serverConfigChanged`, `.sampleRateChanged`, `.networkChanged`; `sampleRateChanged` is also computed from `lastSocketInputSampleRate != opts.inputSampleRate` and bypasses as well (`:337-346`). Only `.userRequested` (no-arg `forceReconnect()`) and `.watchdog` are subject to `WebSocketReconnectPolicy.forceReconnectCooldownSeconds = 1.5` (`WebSocketReconnectPolicy.swift:10, 25-34`). `lastForceReconnectUptime` is set on every successful force (`:347`), even when the call was bypassed.
- On success: clears task/receive/ping/sleep pointers, pending frames, handshakePending, resets `awaitingPongSinceUptime`/`lastFrameReceivedUptime`/`inFlightSends`, increments generation, calls `onReconnecting(1)`, opens socket immediately (`:351-374`).
- A blocked (cooldown) watchdog forceReconnect returns without any callback; the VM `LiveStreamWatchdog.didForceReconnectForStall` remains true until another server frame (`LiveStreamWatchdog.swift:85-96`, `:35`) — potential dead-end if a forced reconnect is rejected, though `onReconnecting` normally resets the watchdog after any successful force (see §5 lead).

**Half-open detection latency.**
- Client ping cycle: `remainingAfterWatchdog = max(1, 25 - 10) = 15 s` initial sleep; send app-level `{"type":"ping"}`; sleep 10 s; timeout if no inbound frame since `sentAt` (`LiveWebSocketClient.swift:719-767`). Worst-case detection ≈ 25 s after last inbound frame/open, plus time for `task.cancel` to surface as a receive error, then backoff.
- Any inbound frame (including `audio`, `health`, `turnProgress`, even `unknown`) updates `lastFrameReceivedUptime` (`:658-662`) and suppresses the pong timeout (`:756-758`). Therefore a one-way failure where downstream frames keep arriving (e.g., queued TTS) but upstream is dead is not detected by ping; outbound send errors or VM stream watchdog are the only detectors.
- VM stream watchdog: 500 ms loop, 6 s stall threshold, 15 s force reconnect, only when `liveState` is `.translating` / `activeTurnsCount > 0` / (`liveMode == "auto" && liveState == .speaking && isVoiceDetected`) (`LiveStreamWatchdog.swift:68-74`), auto only for reconnect (`:90`), and pongs excluded (`ConversationViewModel.swift:1875`). During idle `.listening` with half-open socket, only the 25 s ping watchdog applies.
- Server side keepalive pings every 25 s and terminates after 2 missed WS pongs (up to 75 s) (`backend/server/liveBridge.ts:989-1064`).

**Duplicate reconnect races and generations.**
- `activeGeneration` increments in `connect` (`:227`), `shutdownWithoutCallbacks` (`:265`), `reconnectNowIfWaiting` (`:309`), `forceReconnect` (`:365`). It is **not** incremented on `handleSocketFailure`'s backoff reconnect (`:936` reuses generation); safe because task/timer/callback guards also check `state.task === box.task` (`:462-463`, `:601-603`) and the generation guards reject those same-generation callbacks from an old task by task identity.
- `connect`/`shutdown`/`forceReconnect` capture old tasks/timers under lock, cancel outside lock; old receive loops' failure handler sees generation mismatch and returns no callbacks (`:814-824`). Old `transmit` completions check generation and task identity (`:462-463`). Old sleep tasks after cancellation check generation/isExplicitlyClosed (`:924-934`).
- `openSocket` does a second lock check `state.task === wsTask` before attaching receive/ping tasks and cancels the new task if displaced (`:553-572`, `:620-632`).
- Duplicate force races remain at the VM/business layer: two independent `forceReconnect` calls with bypass reasons (e.g., `handleNetworkBecameOnline` plus `refreshCapabilities`→`persistSettings`, or ServerConnectionSheet's `applyCapabilities`→`persistSettings` plus `handleServerSettingsChanged`) execute back-to-back, each cancelling the prior socket before it can become ready (`LiveWebSocketClient.swift:351-374`).
- VM callbacks carry no generation (`ConversationViewModel.swift:1719-1766`), so socket-level generation correctness does not protect VM state from late-delivered callbacks (F6-07).

---

## 3. Pending-frame and handshake semantics across reconnect

**Client WS `pendingFrames` / send pipeline.**
- `OutgoingFrame` stores encoded text, `isAudio`, `byteLength` (`LiveWebSocketClient.swift:125-129`). `send(_:)` encodes on the caller thread; returns without queueing if `isExplicitlyClosed` or `task == nil` (`:422-433`).
- When a task exists, `appendPendingFrameLocked` appends and, for audio, evicts the **oldest audio** until ≤ `maxPendingAudioFrames = 64` and (while >1 audio frame) ≤ `maxPendingAudioBytes = 120_000` (`:122-123`, `:383-405`). Non-audio control frames are never evicted.
- Dequeue requires `!handshakePending`, non-empty queue, and `inFlightSends < 8` (`:407-420`). `handshakePending` blocks all sends until `openSocket`'s `sendCallQueue` block has issued the `sessionInit` `task.send` (`:564`, `:576-610`); it then sets `handshakePending=false` and dequeues one frame. Completion of each send decrements `inFlightSends` and dequeues the next (`:452-477`). Ordering: `sessionInit` is enqueued on the serial `sendCallQueue` before any `transmit` dispatch, so control/audio cannot overtake it on the same task.
- On every disconnect path (`handleSocketFailure` `:829`, `forceReconnect` `:363`, `reconnectNowIfWaiting` `:308`, `connect` `:240`, `shutdownWithoutCallbacks` `:274`) `pendingFrames` is cleared. Consequently any control frame appended but not yet transmitted/sent at failure is dropped, and all frames sent while `task == nil` (reconnect backoff/waiting) are dropped immediately by `send`. On a successful new socket, `openSocket` clears the queue again (`:565`).
- Bounds assume 20 ms/50 Hz audio: 64 frames ≈ 1.28 s; 120 kB ≈ 3.75 s at 16 kHz mono PCM16. Audio slow-send backlog is bounded to the newest ~1.3 s; control frames accumulate only at human/playback-progress rates (~4–10 Hz).

**Client pre-ready buffering (`ManualHandshakeBuffer`).**
- `acceptCapturedFrames` returns frames directly when `isReady` is true; otherwise buffers, evicting oldest above `75 frames / 180_000` bytes in auto and `250 frames / 640_000` bytes in manual (`Packages/KhuuCore/Sources/KhuuCore/Reducers/ManualHandshakeBuffer.swift:17-23, 76-97`). Auto cap ≈ 1.5 s @20 ms frames (byte cap 5.6 s at 16 kHz mono); manual cap ≈ 5 s of frames (or 20 s by bytes).
- `reset(mode:)` clears readiness and the buffer (`:61-69`). Called on `startAutoLive` (`:727`), `onReconnecting` (`:1748`), `stopLiveSession` (`:981`), manual start (`:821`), manual disconnect while `.speaking` (`:2313`). Audio captured while the buffer is reset but before ready is retained up to the caps; audio arriving before `onReconnecting` runs while `isReady` is still true is sent into `ws.send` and dropped because `task == nil` (see §5).
- `markReadyAndDrain` (guarded by `!isReady && !handshakeInProgress`, coalescing chunks to ≤6400 bytes in `coalesceFrames`, `:40-59, 102-135`) sends control (`activityStart` in manual; nothing in auto) then coalesced audio, then drains frames accepted reentrantly during callbacks before setting `isReady = true`. It is idempotent against duplicate `ready` calls only while `isReady`/`handshakeInProgress` remain true; a reset re-arms it.
- `handleServerFrame(.ready)` calls `markReadyAndDrain` and updates diagnostics/liveState (`ConversationViewModel.swift:1879-1922`). Audio queued pre-ready is therefore replayed *after* reconnect into a brand-new server STT session, with up to ~1.5–5 s of pre-reconnect speech prepended before live audio.

**Server handshake.**
- `awaitInit=1` (always sent by client `LiveWebSocketClient.swift:494`); server waits up to `SESSION_INIT_WAIT_MS = 1500` for `sessionInit`, then falls through (`liveBridge.ts:1343-1358`). Only the first `sessionInit` is processed (`sessionInitReceived`); duplicate `sessionInit` returns without effect (`:1095-1119`). Late-after-timeout behavior is F6-06.
- Server buffers pre-ready control frames (`PRE_READY_CONTROL_TYPES`: toneUpdate, genderUpdate, voiceOutputUpdate, contextSeed, memoryUpdate, ambientUpdate, partner_profile, cancelPlayback, playbackState, playback_progress) up to 64, then replays them after `ready` via synthetic `'message'` events (`:913-924, 1173-1183, 1638-1651`). Pre-ready audio/control not in that set goes to `LiveSessionProtocolGuard.handleClientFrame`, which returns empty inputs until `markSetupComplete()` (`backend/src/utils/liveProtocolLogic.ts:694-709`), so early audio before `markSetupComplete` would be silently dropped; the client avoids this by holding audio in `ManualHandshakeBuffer` until `ready` (except control/audio frames already sent through `send()` after `sessionInit` before server ready, e.g., `activityStart` which server ignores/queues? `activityStart` is not in `PRE_READY_CONTROL_TYPES` and is dropped pre-setup; manual flow only sends `activityStart` inside `markReadyAndDrain` after ready).
- Server marks setup complete and sends `ready` exactly once per connection (`readySent`, `:1596-1637`). `ready` resets `connectedAtUptime` and clears `lastServerErrorMessage` on the client (`LiveWebSocketClient.swift:688-694`), but does **not** reset the retry budget (by design, `WebSocketReconnectPolicy`).
- Server `pong` reply only requires `type == "ping"` and works even before setup (`liveProtocolLogic.ts:698-700`; `liveBridge.ts:1186-1189`). On the client, `runReceiveLoop` handles `.pong` before the general frame path and updates `lastFrameReceivedUptime` at `:659-662, 665-683`; `.pong` is forwarded to VM's `onFrame` but VM ignores it for watchdog purposes (`ConversationViewModel.swift:1875`).

**Post-reconnect `lastSocketInputSampleRate` / options freshness.**
- `openSocket` always sets `state.lastSocketInputSampleRate = options.inputSampleRate` (`LiveWebSocketClient.swift:560`). `forceReconnect` compares it to the current options' `inputSampleRate` to decide `sampleRateChanged` bypass (`:337-341`). The actual PCM rate sent is controlled client-side by `activeSessionSampleRateHz`/`syncAudioConfig` (`ConversationViewModel.swift:499-509, 2643-2648`), updated by `handleAudioRouteDidChange`; URL query `inputSampleRate` is built from the same value in `buildSessionStartOptions` (`:2592, 2625`).
- Freshness gap: `optionsProvider` only returns the last stored snapshot (`F6-05`); reconnect via `handleSocketFailure`/watchdog does not rebuild options. `handleNetworkBecameOnline`/`handleNetworkInterfaceChanged`/`handleAudioRouteDidChange` do call `buildSessionStartOptions` first, and `persistSettings`/`persistSpeakerMemory`/`persistDevSettings`/ambient updates call it too. So sample rate/gender/tone are fresh on those force paths, while `recentContext`/`speakerMemory`/`ambientNoisy`/dev flags can be stale on automatic reconnect.

---

## 4. State reconciliation after reconnect

| State / resource | On soft reconnect (`onReconnecting` → `ready`) | On manual cycle (`stopLiveSession` → `startAutoLive`) | Risk / notes |
|---|---|---|---|
| Turn buffer (`turnBuffer`) | Cleared (`ConversationViewModel.swift:1739`) | Cleared on stop (`:1007`) and reset/rebuild | Old server turn IDs restart at 1 per connection; cleared state avoids collision in turn buffer |
| `activeTurns` / captions UI | Cleared (`:1740`) | Cleared (`:1008`) | CarPlay/phone flash empty until new frames |
| Turn signature dedup (`turnSignatures`) | Reset (`:1741`) | Reset on stop/start (`:716`) | Needed for restarted `turnSeq` |
| `lastTurnCommitMonotonicMs`, `wasGateOpenLastFrame` | Reset (`:1742-1743`) | Reset start (`:712`) | OK |
| `handshakeBuffer` | `reset(mode:"auto")` (`:1748`) → re-arms pre-ready buffering; `ready` drains (`:1900-1908`) | Reset (`:821` in start/manual, `:981` stop) | Up to 75 frames/180 KB (auto) or 250/640 KB (manual) of pre-ready audio replayed into new server STT (delayed/stale audio) |
| Playback progress (`playbackProgressTracker`, `playbackProgressTask`, `activePlaybackTargetLang`) | Reset/cancelled (`:1749-1752`) | Reset/cancel (`:970-975`) | New progress starts at zero while old lane audio may still play (F6-04) |
| Captured-turn PCM cache (`capturedTurnPCM24k`), gates/echo | `audioEngine.clearCapturedTurnAudio()` resets `speechGate`, `echoShield`, modelResponding, captured TTS PCM (`LiveAudioEngine.swift:1137-1149`) | `audioEngine.stopAll()` (`ConversationViewModel.swift:985`) | Captured cache cleared, but playback lane `pendingChunks`/active buffers **not** cleared (F6-04) |
| Playback lanes / `isPlayingLiveAudio` | **Not flushed/reset** in `onReconnecting`; engine keeps draining old TTS; `isPlayingLiveAudio` updates only when engine emits later state (`:1626-1663`) | `stopAll()` flushes all lanes/resets state; `isPlayingLiveAudio=false` (`:985-986`) | Dirty audio after reconnect; `playbackState`/`playbackProgress` frames can be emitted toward new socket for old audio |
| `ttsCache` (WAV replay cache) | Not cleared | Not cleared (only on memory pressure/limit) | Cache keyed by targetLang/tone/voice/text, content-equivalent; acceptable |
| `runtimeEchoLeak` | Reset false (`:1754`) | Not explicitly reset on stop? `startAutoLive` resets `:707` | Intentional AEC retry |
| `streamWatchdog` | `reset()` (`:1734`) | `reset()` (`:977`) | Pong/diagnostic frames don't count (`:1875`) |
| `isStreamStalled` / `isHoldingFinalizedTurn` / `activeHealthBanner` / `errorMessage` | `isStreamStalled=false` (`:1735`); `activeHealthBanner` and `errorMessage` are **not** cleared; `isHoldingFinalizedTurn` only timer-reset after 1.2 s | `stopLiveSession` calls `resetTransientDiagnostics()` (`:1021`), which clears `activeHealthBanner` (`:1068`); `errorMessage` is overwritten by callers | Stale error toast/health banner survives soft reconnect |
| `sessionGeneration` | Unchanged on soft reconnect (same user session) | Incremented on stop (`:952`) and start (`:702`, `:794`) | Async tasks keyed to `sessionGeneration` survive soft reconnect; callbacks still lack socket epoch (F6-07) |
| Manual turn state (`activeManualSpeaker`, `liveState`) | No auto reconnect in manual mode; disconnect handled in `handleSocketDisconnected` (`:2309-2331`) | Manual stop resets | Manual `.translating` path hangs 24 s on drop (F6-02); `.speaking` resets handshake only and falls back on finish (tested) |
| Provider/server session identity | New server bridge created per connection (`liveBridge.ts:1383-1598`); server turn IDs restart at 1; `sessionInit` seeded from options snapshot (stale, F6-05) | Same fresh bridge via `connect` (`ConversationViewModel.swift:733-734`) | No server-side session continuity across reconnects; context continuity depends on `sessionInit` freshness |
| Shared audio capture / `activeSessionSampleRateHz` | Capture keeps running across soft reconnect; not restarted in `onReconnecting`; route change can restart it (`:505`) | Stopped/re-started; `activeSessionSampleRateHz` recomputed (`:730`) | Frames during the gap between socket death and `onReconnecting` reset are dropped (`ws.send` returns nil while `task==nil`, `isReady` still true) |
| CarPlay / NowPlaying / LiveActivity surfaces | `syncCarPlaySurfaces(immediate:true)` on `onReconnecting` (`:1760`) and on `ready` (`:1909`) for auto; snapshot includes `liveState=.reconnecting`, empty `activeTurns` | Deactivated on stop (`:1005-1006`), activated on start (`:740`) | Repeated flapping/spurious reconnects cause repeated CarPlay/NowPlaying refresh with empty active turns; stale TTS audio plays while CarPlay shows listening/reconnecting |

---

## 5. Leads not meeting evidence bar & cross-shard handoffs

### Leads not meeting evidence bar
- **Send failure without receive error:** `handleSendError` (`LiveWebSocketClient.swift:635-643`) only calls `task.cancel(.goingAway)` and relies on `task.receive()` throwing to reach `handleSocketFailure`. Whether a cancelled `URLSessionWebSocketTask` can leave an in-flight `receive()` pending indefinitely on iOS is platform-specific and cannot be proven statically here; missing proof is a device/runtime test with a blackholed socket. If true, it is a permanent hang with no callback and no watchdog (ping loop keeps sending `task.send` which may also remain pending, and `lastFrameReceived` never updates; pong timeout would still run only if `awaitingPongSinceUptime` is set and `lastFrameReceived < sentAt`, which would cancel again with no receive throw).
- **Background/foreground live socket health:** `AppContainer.handleSceneDidBecomeActive` (`Khuu/App/AppContainer.swift:256-272`) calls `walkieVM.reconnectNowIfNeeded()` but no live equivalent; no explicit live reconnect/health probe on foreground. Whether a suspended app's Live socket can remain half-open without the 25 s ping loop tearing it down (Swift `Task.sleep`/URLSession behavior after suspension) needs device testing to prove a user-visible hang; missing proof is iOS background suspension/timer/network behavior.
- **Watchdog forceReconnect cooldown dead-end:** `LiveWebSocketClient.forceReconnect` can return nil when `shouldAllowForceReconnect` rejects a `.watchdog` call (<1.5 s since any prior force reconnect) while `LiveStreamWatchdog.didForceReconnectForStall` is already latched true (`LiveStreamWatchdog.swift:85-96`). A concrete trigger requires a forceReconnect <1.5 s before the 15 s stall threshold without `onReconnecting` resetting the watchdog; most successful forceReconnect paths invoke `onReconnecting` via a MainActor Task, which resets the watchdog. Missing proof: a reproducible ordering where the watchdog fires inside the cooldown window; not promoted.
- **`handleServerFrame` clears no `errorMessage`/`activeHealthBanner` on `ready`:** source proves the fields survive reconnect (`ConversationViewModel.swift:1879-1897` doesn't touch them), but whether stale banner/toast persistence harms translation (vs cosmetic) is UI/product behavior; handed to shard 7, not a standalone S3 finding.
- **Server idle/max-age timers:** `AUTO_LIVE_MAX_SESSION_AGE_MS = 90 min` (`liveBridge.ts:75`) is an explicit product cutoff sending "Tap Live to start a fresh session"; not counted as a bug lead beyond F6-08's audio-not-marked-activity issue.

### Cross-shard handoffs
- **Shard 1 (`inv-cycle-diff`):** Soft reconnect reset set vs manual cycle reset set: `onReconnecting` (`ConversationViewModel.swift:1730-1762`) does not flush playback lanes (F6-04), does not reset `errorMessage`/`activeHealthBanner`/`isPlayingLiveAudio`/`ttsCache`/`isHoldingFinalizedTurn`, and leaves `sessionGeneration` unchanged; manual cycle `stopLiveSession` (`:947-1024`) calls `audioEngine.stopAll()`, deactivates the audio route, and resets diagnostics. Also server session identity changes on every reconnect (`backend/server/liveBridge.ts:1383-1598`) while client `recentContext` snapshot does not (F6-05).
- **Shard 2 (`inv-queues-latency`):** Client backlog bounds: `maxPendingAudioFrames=64`, `maxPendingAudioBytes=120_000` with oldest-audio eviction (`LiveWebSocketClient.swift:122-123, 383-405`); `ManualHandshakeBuffer` auto `75/180_000`, manual `250/640_000` (`ManualHandshakeBuffer.swift:17-23`); server downstream backpressure drops `audio` above `clientWs.bufferedAmount > 288_000` and emits throttled health `queue_busy` (`backend/server/liveBridge.ts:72, 935-965`) which client `handleServerFrame(.health)` treats as a banner (`ConversationViewModel.swift:2146-2157`) and `noteServerFrameReceived` resets the stall clock even though no translation progressed. Server audio frames do not call `markActivity` (F6-08).
- **Shard 3 (`inv-context-accuracy`):** Stale `recentContext` on reconnect (F6-05, `ConversationViewModel.swift:2621, 1768`); late `sessionInit` losing context/memory/glossary/partnerProfile (F6-06, `backend/server/liveBridge.ts:78, 1095-1119, 1343-1417`); `contextSeed` sent while socket down is dropped (`LiveWebSocketClient.swift:432`, pending frames cleared `:829`) and does not refresh the snapshot; server `SanioxSessionContextTracker` seeded from `params.recentContext` (`unifiedLiveBridge.ts:385-388`); server provider `geminiLiveTranslateBridge` internal reconnect/rotation (`backend/server/geminiLiveTranslateBridge.ts:690-860`) is invisible to the client.
- **Shard 4 (`inv-audio-echo`):** `clearCapturedTurnAudio` resets speech gate/echo shield but not playback lanes (`LiveAudioEngine.swift:1137-1149` vs `:2401-2404, 2863-2871`); `handleAudioRouteDidChange` restarts capture and force-reconnects on 8k↔16k switch (`ConversationViewModel.swift:499-509`); `handleAudioInterruption` sends `.cancelPlayback` to possibly-dead socket (`:535`); frame drop window before `onReconnecting` resets `handshakeBuffer` (`ConversationViewModel.swift:1823-1827`).
- **Shard 5 (`inv-carplay`):** Every `onReconnecting` and `ready` forces `syncCarPlaySurfaces(immediate: true)` (`ConversationViewModel.swift:1760, 1909`) after clearing `activeTurns`; CarPlay uses phone network so F6-03/F6-04/F6-01 directly cause S2; `handleAutoCarProfileChanged` only syncs surfaces (`:517-528`).
- **Shard 7 (`inv-ui-lifecycle`):** Untracked `Task { @MainActor }` callback hops (`ConversationViewModel.swift:1719-1722, 1730-1732, 1763-1766`) widen the F6-07 race under main-thread load; stale `errorMessage` toast/`activeHealthBanner` after reconnect; `isStreamStalled` diagnostics update cadence.
- **Walkie cross-reference:** `WalkieWebSocketClient` has the same `forceReconnect` cooldown check (`Khuu/Protocol/WalkieWebSocketClient.swift:258-262`) but rounds to `.reconnecting` and keeps budget on force (`:276`); it explicitly keeps retry-exhausted state revivable (`:519-531`, `:621-637`) and is wired into `handleNetworkInterfaceChanged`/`handleSceneDidBecomeActive` (`Khuu/Features/Walkie/WalkieViewModel.swift:1226-1230`, `AppContainer.swift:262`). Live differs on both points (F6-01/F6-03); Walkie's `forceReconnect()` does not resolve options/refresh snapshot and has no app-level ping/bounded queue (only presence messages), so any Live fix should be checked against Walkie for shared-policy consistency.
- **Server-side connection notes (not standalone findings):** WS upgrade rejections return HTTP 401/403/404/429/503 (`backend/server/liveBridge.ts:769-847`), idle/max-age fatal closes (`:1006-1043`), shutdown close 1001 (`:866-883`), client ping text handled pre-setup (`backend/src/utils/liveProtocolLogic.ts:698-700`), `/api/ready` returns 503 only for auth misconfig or walkie DB failure (`backend/server/apiRoutes.ts:210-234`) — the client does not call `/api/ready` before WS connect (only `checkHealth` in ServerConnectionSheet `:562-568`), so 503 provider state surfaces as provider-key fatal error frames after connect.
