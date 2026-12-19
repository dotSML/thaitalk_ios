# 01 — Cycle Diff / Reset Audit (inv-cycle-diff)

## Scope, base, environment

- **Repo:** `/home/stenml/code/thaitalk_ios`
- **Branch / base:** `audit/degradation-swarm`, checked out off `main` @ `bb5e96b` (`chore(release): v1.9.76`), clean tree apart from untracked `audits/_swarm/`.
- **Date:** 2026-12-19.
- **Mode:** read-only static source audit. No production source, tests, branches, worktrees, or git state were modified. Only this file was written.
- **Environment / limitations:** Linux x86_64, `Swift version 6.4.3` (Linux), no Xcode / `xcodebuild` / `xcrun` / `xcodegen`, no iOS SDK, simulator, device, audio hardware, CoreAudio runtime, or CarPlay head unit. `rg` is absent; `grep`, `find`, `sed`, `nl`, `awk` were used. Every cited line was checked with `nl -ba` against the working tree. No builds, tests, or runtime reproductions were attempted; hardware-dependent claims (AVAudioEngine/AVAudioSession/CarPlay/real WS drops) are explicitly bounded below.

### Path abbreviations used in tables/traces

| Key | Relative path |
|---|---|
| `VM` | `Khuu/Features/Session/ConversationViewModel.swift` |
| `AE` | `Khuu/Audio/LiveAudioEngine.swift` |
| `WS` | `Khuu/Protocol/LiveWebSocketClient.swift` |
| `AR` | `Khuu/Audio/AudioRouteController.swift` |
| `AC` | `Khuu/App/AppContainer.swift` |
| `APP` | `Khuu/App/KhuuApp.swift` |
| `NP` | `Khuu/Audio/NowPlayingSessionController.swift` |
| `LA` | `Khuu/Audio/LiveActivityController.swift` |
| `NM` | `Khuu/App/NetworkMonitor.swift` |
| `OS` | `Khuu/Protocol/OfflineTranslationService.swift` |
| `SG` | `Packages/KhuuCore/Sources/KhuuCore/Core/LiveSpeechGate.swift` |
| `ES` | `Packages/KhuuCore/Sources/KhuuCore/Core/AdaptiveEchoShield.swift` |
| `TB` | `Packages/KhuuCore/Sources/KhuuCore/Core/LiveTurnBuffer.swift` |
| `MH` | `Packages/KhuuCore/Sources/KhuuCore/Reducers/ManualHandshakeBuffer.swift` |
| `WD` | `Packages/KhuuCore/Sources/KhuuCore/Reducers/LiveStreamWatchdog.swift` |
| `PP` | `Packages/KhuuCore/Sources/KhuuCore/Reducers/LivePlaybackProgressTracker.swift` |
| `TS` | `Packages/KhuuCore/Sources/KhuuCore/Reducers/TurnSignatureRegistry.swift` |
| `WR` | `Packages/KhuuCore/Sources/KhuuCore/Core/WebSocketReconnectPolicy.swift` |
| `LB` | `backend/server/liveBridge.ts` |
| `ULB` | `backend/server/unifiedLiveBridge.ts` |
| `SD` | `backend/src/utils/sonioxDuplexLogic.ts` |
| `SST` | `backend/server/sonioxSttSession.ts` |
| `GST` | `backend/server/geminiTranscribeSttSession.ts` |
| `GLT` | `backend/server/geminiLiveTranslateBridge.ts` |
| `GLN` | `backend/server/geminiLiveNativeBridge.ts` |
| `GLD` | `backend/server/geminiLiveDuplexBridge.ts` |

### Files read

- Primary client: `Khuu/Features/Session/ConversationViewModel.swift` (full, 2909 lines), `Khuu/Protocol/LiveWebSocketClient.swift` (full, 939), `Khuu/Audio/LiveAudioEngine.swift` (full, 3134), `Khuu/Audio/AudioRouteController.swift` (full, 1212), `Khuu/App/AppContainer.swift`, `Khuu/App/KhuuApp.swift`, `Khuu/App/KhuuAppDelegate.swift`, `Khuu/App/NetworkMonitor.swift`, `Khuu/Protocol/OfflineTranslationService.swift`, `Khuu/Audio/LiveActivityController.swift`, `Khuu/Audio/NowPlayingSessionController.swift`, `Khuu/CarPlay/KhuuCarPlayAppBridge.swift`, `Khuu/CarPlay/KhuuCarPlaySceneDelegate.swift`, `Khuu/Audio/AmbientSoundAnalyzer.swift`, relevant `Khuu/Features/Walkie/WalkieViewModel.swift` ownership/lifecycle paths.
- KhuuCore: `Core/LiveTurnBuffer.swift`, `Core/AdaptiveEchoShield.swift`, `Core/LiveSpeechGate.swift`, `Core/WebSocketReconnectPolicy.swift`, `Core/LiveWireFrames.swift` (sessionInit/context frames), `Reducers/ManualHandshakeBuffer.swift`, `Reducers/LiveStreamWatchdog.swift`, `Reducers/LivePlaybackProgressTracker.swift`, `Reducers/TurnSignatureRegistry.swift`, `Reducers/LiveAudioMeter.swift`, `Live/LiveSessionLifecycleReducer.swift`, `Gathering/GatheringSpeakerRegistry.swift` (outline).
- Server cross-reference (reset boundary only): `backend/server/liveBridge.ts`, `unifiedLiveBridge.ts`, `liveBridgeTypes.ts`, `geminiLiveTranslateBridge.ts`, `geminiLiveDuplexBridge.ts`, `geminiLiveNativeBridge.ts`, `liveSttSession.ts`, `sonioxSttSession.ts`, `geminiTranscribeSttSession.ts`, `liveOutputGate.ts`, `liveTranslators/*` (targeted lifecycle greps), `backend/src/utils/sonioxDuplexLogic.ts`, `backend/src/utils/sonioxLiveLogic.ts` (`SonioxSessionContextTracker`).
- Tests read only to verify intended reset behavior: `KhuuTests/ConversationViewModelTests.swift`, `KhuuTests/AudioEngineOwnershipLifecycleTests.swift`, `KhuuTests/WebSocketLifecycleTests.swift`.

---

## Confirmed findings (meeting the evidence bar)

| ID | Confidence | Symptoms | Primary file:line | One-line mechanism |
|---|---|---|---|---|
| F1-01 | High | S1-Live, S2-CarPlay | `Khuu/Audio/LiveAudioEngine.swift:2401-2404`, `2548-2577`; `Khuu/Features/Session/ConversationViewModel.swift:2022-2028`, `2040-2045`, `2108-2129` | Client TTS playback lanes (`pendingChunks`/`activeBuffers`) are unbounded, are never flushed at auto turn boundaries, and are only cleared by full engine teardown (manual stop/route config rebuild); server emits streaming TTS audio unpaced and advances turns on generation completion, so playback backlog can grow turn after turn and never recover until OFF→ON. |
| F1-02 | Medium | S3-Network, S1-Live, S2-CarPlay | `Khuu/Features/Session/ConversationViewModel.swift:1730-1754`; `Khuu/Audio/LiveAudioEngine.swift:1137-1144`, `1282-1305` | Soft reconnect clears turn-id-keyed caches and trackers but leaves old-session playback lane chunks/player nodes and `isPlayingLiveAudio` active while the new server session reuses turn ids from 1; old audio keeps playing ahead of new audio and emits `playbackState` into the new session, compounding backlog/dirt across reconnects until a manual cycle tears the graph down. |
| F1-03 | Medium | S3-Network, S1-Live | `Khuu/Features/Session/ConversationViewModel.swift:1768-1773`, `2481-2488`, `2621-2634`; `Khuu/Protocol/LiveWebSocketClient.swift:336`, `883-884`, `929`, `578-588` | Automatic socket-failure retries and watchdog `forceReconnect` resolve `optionsProvider` to the cached `sessionOptionsSnapshot`, which is not refreshed when live turns commit; the fresh server bridge/provider is then seeded with stale/missing `recentContext`, unlike manual OFF→ON which rebuilds options from the latest `turns` suffix. |

---

### F1-01 — Unbounded TTS playback lane backlog is never reset at utterance/turn boundaries or by soft reconnect; only manual OFF→ON or an engine config rebuild clears it

**Symptoms:** S1-Live (slower/sluggish, less accurate as stale audio overlaps conversation), S2-CarPlay (same playback/echo contention on CarPlay audio route).

**Evidence.**

1) Unbounded append to per-bus playback lane — `Khuu/Audio/LiveAudioEngine.swift:2401-2404`:

```swift
            var lane = self.laneState(in: &state, for: targetKind)
            lane.pendingChunks.append(rawPCM16)
            lane.pendingSamples += samplesAdded
            self.setLaneState(lane, in: &state, for: targetKind)
```

2) Every chunk is merged into a PCM buffer and individually scheduled into the player node; `activeBuffers` grows with every scheduled buffer; no max/drop/flush exists — `Khuu/Audio/LiveAudioEngine.swift:2548-2553` and `2575-2577`:

```swift
        let (committed, speakerAudible): (Bool, Bool) = stateLock.withLockUnchecked { state -> (Bool, Bool) in
            var lane = self.laneState(in: &state, for: kind)
            guard lane.generation == burst.expectedGeneration else { return (false, false) }
            lane.rampSamplesApplied = rampApplied
            lane.activeBuffers += 1
            self.setLaneState(lane, in: &state, for: kind)
```

```swift
        let expectedGen = burst.expectedGeneration
        player.scheduleBuffer(buffer, completionCallbackType: .dataPlayedBack) { [weak self] _ in
            guard let self else { return }
```

3) Auto mode enqueues every server `audio` frame with no lane/backlog check or per-turn flush, and `turnComplete` in auto mode only updates UI state — `Khuu/Features/Session/ConversationViewModel.swift:2022-2028`:

```swift
        case .audio(let base64Pcm24k, let turnId, let targetLang):
            if settings.autoPlayAudio && !base64Pcm24k.isEmpty && !isInterrupted {
                audioEngine.setModelResponding(true)
                let resolvedTarget = targetLang ?? turnBuffer.getTurn(turnId)?.targetLang
                let bus = resolveDualRouteBus(for: resolvedTarget)
                noteLivePlaybackChunk(turnId: turnId, base64Pcm24k: base64Pcm24k, targetLang: resolvedTarget)
                audioEngine.enqueueLivePCM24k(base64: base64Pcm24k, turnId: turnId, bus: bus)
            }
```

`Khuu/Features/Session/ConversationViewModel.swift:2040-2045`:

```swift
            lastTurnCommitMonotonicMs = nil
            playbackProgressTracker.markStreamCompleted(turnId: turnId)
            audioEngine.notifyTurnCompleted()
            volatileDebounceTask?.cancel()
            volatileDebounceTask = nil
            let capturedPcm = audioEngine.takeCapturedTurnPCM24k(turnId: turnId)
```

`Khuu/Features/Session/ConversationViewModel.swift:2122-2129` (auto branch has no flush):

```swift
                } else {
                    // Keep the translated TTS audio playing to completion after the turn commits.
                    stopLiveSession(flushPlayback: false)
                }
            } else if liveMode == "auto" {
                updateLiveState(isMicMuted ? .muted : .listening)
                syncCarPlaySurfaces(immediate: true)
            }
```

4) Only manual stop (full `stopAll` → teardown) flushes lanes and stops player nodes — `Khuu/Features/Session/ConversationViewModel.swift:983-986`:

```swift
        if flushPlayback {
            offlineService?.stopSpeaking()
            audioEngine.stopAll()
            isPlayingLiveAudio = false
```

`Khuu/Audio/LiveAudioEngine.swift:1297-1305` (called from `stopAllOnQueue` at `1831-1848`; `stopAll` is reached from manual stop and `startAutoLive`'s preparatory `stopLiveSession`, not from auto turn completion or soft reconnect):

```swift
        let (displacedReplay, wasPlaying, tailMs, underruns) = stateLock.withLockUnchecked {
            state -> ((@Sendable () -> Void)?, Bool, Int, Int) in
            let playing = state.speakerLane.isActive || state.earbudLane.isActive || state.bothLane.isActive
            state.isRunning = false
            state.isVoiceProcessingActive = false
            state.dualRouteChannelMapApplied = false
            state.speakerLane.resetForFlush()
            state.earbudLane.resetForFlush()
            state.bothLane.resetForFlush()
```

5) Soft reconnect only clears turn-id caches/gates, not lanes — `Khuu/Audio/LiveAudioEngine.swift:1137-1144`:

```swift
    public func clearCapturedTurnAudio() {
        speechGate.reset()
        echoShield.reset()
        let wasResponding = stateLock.withLockUnchecked { state -> Bool in
            let wasResponding = self.clearModelRespondingLocked(&state)
            state.capturedTurnPCM24k.removeAll(keepingCapacity: false)
            state.capturedTurnOrder.removeAll(keepingCapacity: false)
            return wasResponding
        }
```

6) Server cross-reference confirms unpaced emission and early turn advance: `backend/server/unifiedLiveBridge.ts:940-943`:

```ts
      // Streaming TTS often finishes generating before the client finishes playing it.
      // Keep an open agent_text segment paced by playback_progress until audioEnded, then
      // clean up; a safety timer closes it if the client's audioEnded frame is lost.
      const agentTextStillPlaying =
```

and `backend/src/utils/sonioxDuplexLogic.ts:1006-1010` (`complete` advances the next turn's audio to the client without waiting for playback end):

```ts
    if (this.current === turnId) {
      this.current = null;
      this.callbacks.emitComplete(turnId, empty);
      this.advance();
      return;
    }
```

**Mechanism (step by step).**

1. Server TTS for a turn streams chunks to the client as generated; `onAudioChunk` sends without client-side pacing (`ULB 899-924`). The server itself documents that TTS generation completes before client playback completes (`ULB 940-943`).
2. Client `VM .audio` decodes/forwards every chunk to `audioEngine.enqueueLivePCM24k` (`VM 2022-2028`). On `audioQueue`, `enqueueLivePCM24kOnQueue` appends the raw PCM to the selected lane's `pendingChunks` with no bound (`AE 2401-2404`) and, once the lane is active, immediately merges/schedules it as an `AVAudioPCMBuffer` on `AVAudioPlayerNode` and increments `activeBuffers` (`AE 2414-2424`, `2450-2525`, `2548-2577`).
3. Because `lane.turnActive` remains `true` until the node queue drains AND `modelResponding` is false (`AE 2583-2618`, `2690-2714`), every new chunk during a turn is scheduled immediately behind all previously scheduled buffers. There is no per-lane/per-turn queue cap, drop rule, or barge/catch-up flush for auto mode.
4. At `turnComplete` in auto mode, VM notifies `audioEngine` and refreshes UI, but does not flush or bound the lane (`VM 2035-2129`). The server can complete the next turn (and `SpokenAudioTurnSequencer.complete` advances to it at `SD 1006-1010`) while earlier audio is still queued in the client lane. New turn chunks append behind the existing backlog.
5. Translated TTS is often longer than or overlaps the source utterance (full-duplex auto models do not gate the mic during speaker playback — `ES 107`/`188-191` conditions are bypassed when `cfg.fullDuplex` is true; `VM 2711-2721`). Over minutes of continuous conversation, produced TTS duration can exceed played duration; the queue accumulates. Even a single turn's burst sits fully queued before playback drains, so the next turn is added on top.
6. While the lane queue is nonempty, `hasPendingLivePlayback` stays true and echo/gate state treats playback as active (`AE 303-305`, `2049-2055`, `2167-2188`). In half-duplex modes the mic is gated longer and longer; in full-duplex modes stale audio overlaps live speech and echo cancellation works harder, and playback lags further behind the conversation. User-perceived latency rises, translated speech becomes stale/less useful, and the CarPlay/phone surfaces remain in "playing" state.
7. Only `AE.stopAll` (via manual OFF `VM stopLiveSession` / `startAutoLive`'s preparatory stop) and engine graph rebuild/configuration recovery reset the lanes and stop nodes (`VM 983-986`; `AE 1831-1848`, `1265-1315`, `1616-1635`). Soft reconnect calls `clearCapturedTurnAudio`, which resets speech gate/echo shield/model-responding/captured-turn PCM but leaves `pendingChunks`, `activeBuffers`, `turnActive`, and the player nodes untouched (`AE 1137-1144`; `VM 1730-1754`). Therefore the backlog survives network reconnects and only manual OFF→ON fixes it.

**Why it worsens over minutes rather than failing immediately.** The queue is a producer/consumer backlog, not a hard failure: server emits streaming TTS chunks as generated (`ULB 899-924`), while the client consumes PCM at real-time 24 kHz playback (`AE 2576` schedules `.dataPlayedBack`; `579-582` pass-through buffer formatting). The backlog equals cumulative generated audio time minus played time. Any turn whose TTS generation finishes ahead of playback (explicitly expected at `ULB 940`) leaves its remaining audio queued; overlapping full-duplex/verbose turns add their audio to the same lane. The queue has no cap, so latency and echo-shield active time grow monotonically with cumulative excess until manual teardown.

**Minimal root-cause fix sketch.**
- Add a hard bound on per-lane queued samples/buffers with a deterministic policy: on new auto turn (or when queued playback exceeds e.g. one turn/`N` seconds behind live), flush the old lane (stop player, `resetForFlush()`) instead of appending behind stale audio; or drop oldest queued audio after a ceiling while keeping newest speech.
- In `clearCapturedTurnAudio()` / `onReconnecting` also flush/stop playback lanes (call `flushLivePlayback`/`resetForFlush` under `audioQueue`, or reset lanes and player nodes) so reconnects do not inherit old-session audio; emit a single playback-ended event.
- Optionally pace/flow-control server TTS from `playback_progress`/queue feedback instead of emitting an entire turn burst ahead of playback, and have the server drop/supersede audio for turns whose client playback queue is already over budget.

---

### F1-02 — Soft reconnect leaves old-session playback lanes/player nodes and stale playback flags alive while resetting turn-id-keyed caches, creating compounding dirty state

**Symptoms:** S3-Network (dirty state after reconnect, old audio/events crossing sessions), S1-Live/S2-CarPlay (stale audio and echo-gate contention after reconnects).

**Evidence.**

1) Soft reconnect callback resets turn state, progress tracking, handshake, and turn-id-keyed captured audio, but performs no engine/player/lane stop or flush — `Khuu/Features/Session/ConversationViewModel.swift:1730-1754`:

```swift
        ws.onReconnecting = { [weak self] attempt in
            Task { @MainActor [weak self] in
                guard let self, self.isAutoLiveActive else { return }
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

2) `clearCapturedTurnAudio` does not touch `speakerLane`/`earbudLane`/`bothLane`, does not stop `speakerPlayerNode`/`earbudPlayerNode`/`bothPlayerNode`, does not clear `activeBuffers`/`pendingChunks`/`turnActive`, and does not touch `isPlayingLiveAudio` — `Khuu/Audio/LiveAudioEngine.swift:1137-1144` (quoted above) and `Khuu/Features/Session/ConversationViewModel.swift:1730-1754` (quoted above).

3) Manual cycle does tear down and stop the nodes/lanes — `Khuu/Features/Session/ConversationViewModel.swift:983-986` (quoted in F1-01), `Khuu/Audio/LiveAudioEngine.swift:1282-1305`:

```swift
        speakerPlayerNode?.stop()
        earbudPlayerNode?.stop()
        bothPlayerNode?.stop()
        replayPlayerNode?.stop()
        engine?.stop()
```

```swift
        let (displacedReplay, wasPlaying, tailMs, underruns) = stateLock.withLockUnchecked {
            state -> ((@Sendable () -> Void)?, Bool, Int, Int) in
            let playing = state.speakerLane.isActive || state.earbudLane.isActive || state.bothLane.isActive
            state.isRunning = false
            state.isVoiceProcessingActive = false
            state.dualRouteChannelMapApplied = false
            state.speakerLane.resetForFlush()
            state.earbudLane.resetForFlush()
            state.bothLane.resetForFlush()
```

4) Old playback completion callbacks remain valid because `clearCapturedTurnAudio` does not bump lane generations; each completion decrements `activeBuffers` and emits `PlaybackStateEvent`/`playbackState` frames using the new session's VM state — `Khuu/Audio/LiveAudioEngine.swift:2576-2663` and `Khuu/Features/Session/ConversationViewModel.swift:1626-1662`. Meanwhile the new server session restarts turn ids at 1 (the comment at `VM 1744-1747` already assumes this), and the old lane chunks have no turn id to separate them.

5) New session audio is appended behind the old chunks in the same lane (`AE 2401-2404`, `2414-2424`), and `isPlayingLiveAudio` is only updated when a playback state event arrives (`VM 1626-1629`); it is not reset to false in `onReconnecting` (lines 1730-1761) or in `clearCapturedTurnAudio` (`AE 1137-1144`).

**Mechanism (step by step).**

1. An automatic reconnect occurs (`handleSocketFailure` after close/error/pong timeout, `forceReconnect` from watchdog/network/server-config/sample-rate, or server close on Gemini Native `goAway`). `WS` opens a new WebSocket; `onReconnecting` runs the reset subset at `VM 1730-1761`.
2. `clearCapturedTurnAudio()` drops `capturedTurnPCM24k`/`capturedTurnOrder` and resets `speechGate`/`echoShield`/`modelResponding`, but the old session's `AVAudioPlayerNode` buffers and per-lane `pendingChunks`/`activeBuffers`/`turnActive` remain scheduled/queued (`AE 1137-1144`; `AE 1282-1305` is not called).
3. The new server bridge starts turn ids at 1 (`VM 1744-1747`, server `LB 886-924`/new `connectUnified` at `1383-1417`). New `audio` frames for turn 1 are pushed into the same lane behind old-session audio (`VM 2022-2028`; `AE 2401-2404`), and old scheduled buffers' completion callbacks continue to mutate the lane and emit `PlaybackStateEvent`s (`AE 2576-2663`) into the new session's `ws.send(.playbackState)` (`VM 1634-1647`).
4. Because `speakerLane`/`bothLane` still contain `activeBuffers > 0`/`turnActive`, `hasPendingLivePlayback` is true (`AE 303-305`), echo shield/speech gate treat playback as active on reconnect (`AE 2049-2055`, `2167-2188`), and `isPlayingLiveAudio` can remain stale until old buffers drain (`VM 1626-1662`, not reset at `1730-1761`). `NowPlaying`/`LiveActivity` are not deactivated/reactivated on soft reconnect (only `syncCarPlaySurfaces(immediate:true)` at `VM 1760`; manual stop/start does `nowPlaying.deactivate()`/`liveActivity.end()` at `VM 1005-1006` and re-activates at `2767-2774`).
5. Each subsequent reconnect repeats this: old queues are again not flushed, and new session audio is appended behind the remaining backlog. Old completion callbacks for earlier buffers can arrive after `playbackProgressTracker.reset()` and the new session's `ready` (VM `1751`, `1879-1922`), producing mismatched `playbackState`/playback-ended events against the new provider's turn ids.

**Why it worsens over minutes rather than failing immediately.** A single reconnect leaves residual audio that drains, but each reconnect is additive and the lane is unbounded (F1-01). Under repeated network transitions or watchdog retries over minutes (Wi-Fi/cellular handovers, 25 s ping/10 s pong watchdog, server-side `goAway` from Gemini Native at `GLN 712-728`), the unflushed queue and stale callbacks accumulate; audio stays behind live speech, echo gating remains active longer, and turn-id reuse mixes old/new audio state. Only a manual cycle tears down the engine graph, lanes, and player nodes (`VM 947-1023`, `AE 1265-1330`) and resets `isPlayingLiveAudio` (`VM 986`).

**Minimal root-cause fix sketch.**
- On `ws.onReconnecting` / `clearCapturedTurnAudio()`, stop and reset all playback lanes and player nodes (off-main via `audioQueue`), increment lane generations to invalidate old completion callbacks, clear `activeBuffers`/`pendingChunks`/`turnActive` and `pendingBargeFlush*`, clear `isExternalPlaying`/`postPlaybackGateUntilMs`, and emit one `isPlaying:false` event. Also reset `isPlayingLiveAudio` and playback target state in the reconnect reset.
- Ensure old `PlaybackStateEvent`/`playbackProgress` sends are generation-guarded against the reconnect, and either recreate/deactivate NowPlaying/LiveActivity or explicitly re-sync them after lane flush.
- Combine with F1-01's queue bound/new-turn flush so reconnects cannot leave an unbounded carry-over.

---

### F1-03 — Automatic reconnect re-seeds a fresh server/provider session with a stale `sessionOptionsSnapshot` (`recentContext` not refreshed on turn commits)

**Symptoms:** S3-Network (bad recovery after drops/hangs), S1-Live (accuracy/context loss after automatic reconnects; manual cycle restores current context).

**Evidence.**

1) The only source for reconnect options is `sessionOptionsSnapshot` — `Khuu/Features/Session/ConversationViewModel.swift:1768-1773`:

```swift
        ws.optionsProvider = { [sessionOptionsSnapshot] in
            sessionOptionsSnapshot.withLock { state in
                let snapshot = state
                return snapshot
            }
        }
```

2) That snapshot is only rewritten when `buildSessionStartOptions` runs (start, settings, certain events, sample-rate/network handlers) — `Khuu/Features/Session/ConversationViewModel.swift:2621-2634`:

```swift
            recentContext: recentContextMessages(limit: 8),
            scenePreset: settings.scenePreset,
            sessionGlossary: settings.sessionGlossary,
            pausePacing: settings.pausePacing,
            inputSampleRate: rate,
            ambientNoisy: diagnostics.isAmbientNoisy,
            gatheringMode: isGatheringSession,
            gatheringAutoClone: settings.gatheringAutoClone,
            textOnly: !settings.autoPlayAudio,
            devConfig: effectiveServerDevConfig(),
            partnerProfile: settings.partnerProfile
        )
        sessionOptionsSnapshot.withLock { $0 = options }
        return options
```

`appendTurn` commits live turns without refreshing the snapshot — `Khuu/Features/Session/ConversationViewModel.swift:2481-2488`:

```swift
        turns.append(turn)
        viewingTurnIndexFromEnd = 0
        if turns.count > 50 {
            turns.removeFirst(turns.count - 50)
        }
        persistence.saveTurns(turns)
        syncCarPlayAppBridge()
        return true
```

3) Automatic failure retry and watchdog reconnect resolve the provider's `optionsProvider` (the cached snapshot), not a freshly built options object — `Khuu/Protocol/LiveWebSocketClient.swift:883-884`:

```swift
            let nextOpts = state.optionsProvider?() ?? fallbackOpts
            state.lastOptions = nextOpts
```

`Khuu/Protocol/LiveWebSocketClient.swift:929`:

```swift
            let resolved = state.optionsProvider?() ?? state.lastOptions ?? decision.options
```

`Khuu/Protocol/LiveWebSocketClient.swift:336` (`forceReconnect`, used by watchdog at `VM 2204-2206`):

```swift
            let opts = state.optionsProvider?() ?? fallback
```

By contrast manual ON at `VM 733-734` calls `buildSessionStartOptions` immediately before `ws.connect(options:)`, so it sends the latest `turns.suffix(8)` (`VM 2503-2512`, `2621`). Network-became-online/interface/settings/sample-rate handlers also call `buildSessionStartOptions` before `forceReconnect` (`VM 265-266`, `299-301`, `338`, `354`, `506-507`, `638-640`, `647-648`), but the automatic failure path in `WS.handleSocketFailure` and watchdog force-reconnect do not.

4) The new socket's `sessionInit` is built from the passed options — `Khuu/Protocol/LiveWebSocketClient.swift:578-588`:

```swift
        let initFrame = ClientLiveFrame.sessionInit(
            enSpeakerName: options.enSpeakerName,
            thSpeakerName: options.thSpeakerName,
            speakerMemory: options.speakerMemory,
            recentContext: options.recentContext,
            scenePreset: options.scenePreset,
            sessionGlossary: options.sessionGlossary,
            pausePacing: options.pausePacing,
            devConfig: options.devConfig,
            partnerProfile: options.partnerProfile
        )
```

5) Server consumes that `recentContext` for the new bridge's seed context — `backend/server/liveBridge.ts:1102-1104`, `1411`:

```ts
          if (sanitized.recentContext.length > 0) {
            params.recentContext = sanitized.recentContext;
          }
```

```ts
        recentContext: params.recentContext,
```

`backend/server/unifiedLiveBridge.ts:385-388` creates a fresh `SonioxSessionContextTracker` per new bridge (new client WS), seeded from that stale context:

```ts
  const contextTracker = new SonioxSessionContextTracker(
    params.recentContext,
    8
  );
```

6) New client WS = new server bridge/provider: `backend/server/liveBridge.ts:849-864` calls `handleClientConnection` per connection; `1383-1417` calls `connectUnified`; `backend/server/unifiedLiveBridge.ts:309-327` dispatches to a fresh provider bridge per call; `GLD`/`GLT`/`GLN` each create new provider sessions inside their connect functions (`GLT 863-870` initial `rebindSlot('initial')`; `GLN 777-800` opens `initialSession`; `GLD 1025-1040` opens `initialSession`). Server cleanup on close clears per-session maps/trackers (`ULB 1847-1877`; `LB 1067-1076`).

**Mechanism (step by step).**

1. During a continuous auto session, turns commit via `appendTurn` (`VM 2469-2489`) but `sessionOptionsSnapshot` remains whatever was written the last time `buildSessionStartOptions` ran (typically start of the session, possibly an earlier settings/ambient event). `recentContext` inside it is fixed at that moment.
2. If the socket fails (close, send error, ping/pong timeout, TCP reset, server-side `goAway` close) `LiveWebSocketClient.handleSocketFailure` resolves `nextOpts` from `optionsProvider` (`WS 883-884`, `929`), sleeps backoff, and opens a new socket (`WS 935-936`). If the stream watchdog times out (`VM 2192-2207`), `forceReconnect(.watchdog)` resolves `options` from `optionsProvider` at `WS 336`.
3. `openSocket` sends a fresh `sessionInit` carrying `options.recentContext` (`WS 578-588`). The server creates a brand-new bridge/provider session and seeds its `SonioxSessionContextTracker` with that stale list (`LB 1102-1104`, `1411`; `ULB 385-388`). All turns committed since the snapshot was taken are absent; if the snapshot was taken at session start, it contains only turns from before this live session (or empty on a fresh conversation).
4. Because the new provider/bridge has no memory of the current conversation, translation prompts lose recent context; the client continues with fresh server turn ids (starting at 1) while `turns` history is preserved only locally. Accuracy drops after the reconnect, and consecutive automatic reconnects keep re-seeding the same stale context (until a settings/network/interface/sample-rate event happens to invoke `buildSessionStartOptions` or the user cycles OFF→ON).
5. Manual OFF→ON calls `startAutoLive` → `buildSessionStartOptions` (`VM 733`, `2621`, `2633`) after the latest turns are in `turns`, so the new server session is seeded with the most recent 8 turns. That is the reset difference: manual cycle refreshes context; automatic failure/watchdog reconnect does not.

**Why it worsens over minutes rather than failing immediately.** The local session keeps running and translating, so the defect is not a hard failure; it manifests at recovery time. The longer the session runs between the last `buildSessionStartOptions` write and a transport failure/watchdog reconnect, the more live conversation turns are missing from the seed. Repeated automatic reconnects re-apply the same stale seed, so translation quality after each recovery is worse than the pre-recovery quality and does not converge back to the manual-cycle baseline; only manual OFF→ON sends the updated suffix (`VM 2503-2512`, `2621`).

**Minimal root-cause fix sketch.**
- Refresh `sessionOptionsSnapshot` whenever `turns` changes (e.g., in `appendTurn`, snapshot `recentContextMessages(limit: 8)` plus current settings/speaker memory), or make `optionsProvider` compute a fresh `LiveSessionStartOptions` from MainActor-isolated state (or return a compact recentContext snapshot refreshed on each turn commit) instead of returning the last `buildSessionStartOptions` value.
- On soft reconnect/`onReconnecting`, rebuild options from current turns before the new `sessionInit` (at minimum update `recentContext`); ensure server `sessionInit` merges with any `contextSeed` sent later.
- Add a regression test asserting that after committing turn N and triggering a socket failure reconnect, the next `sessionInit.recentContext` contains the latest turn(s) rather than the start-of-session list.

---

## Lifecycle traces (exact order and line refs)

### T1 — Manual OFF (`toggleAutoLive` → `stopLiveSession`)

1. UI/toggle calls `toggleAutoLive()` (`VM 599-605`); when `isAutoLiveActive` it calls `stopLiveSession()` (`VM 601`), which calls `stopLiveSession(flushPlayback: true, deactivateAudioSession: true)` (`VM 943-945`).
2. `stopLiveSession` computes `hasPendingOrActiveLivePlayback` from `isPlayingLiveAudio`, `playbackProgressTracker.hasPendingTurns`, `audioEngine.hasPendingLivePlayback`, `replayingTurnId` (`VM 948-951`), increments `sessionGeneration` (`VM 952`).
3. Cancels tracked tasks: `activeManualFallbackTask`, `manualCompletionDeadlineTask` (`VM 953-956`), sets `isManualFallbackInFlight=false` (`957`), cancels `recordingTimerTask` (`958-959`), `stalePruneTask` (`960-961`), `finalizedHoldTask` (`962-963`), `streamWatchdogTask` (`964-965`), `volatileDebounceTask` (`966-967`), `carPlaySyncTask` (`968-969`), `playbackProgressTask` (`970-971`), `pendingDeactivateSafetyTask` (`972-973`).
4. Resets `playbackProgressTracker` (`974`), `activePlaybackTargetLang=nil` (`975`), `isHoldingFinalizedTurn=false` (`976`), `streamWatchdog.reset()` (`977`), `isStreamStalled=false` (`978`), `checkingMeaningTurnId=nil` (`979`), `handshakeBuffer.reset(mode:nil)` (`981`).
5. `ws.disconnect()` (`VM 982`) → `LiveWebSocketClient.disconnect()` (`WS 258-260`) → `shutdownWithoutCallbacks()` (`WS 262-289`): increments `activeGeneration`, sets `isExplicitlyClosed=true`, `lastOptions=nil`, `connectedAtUptime=0`, `lastServerErrorMessage=nil`, `awaitingPongSinceUptime=nil`, `lastPingSentUptime=0`, `inFlightSends=0`, `handshakePending=false`, `pendingFrames.removeAll`, nils task/loops/sleep, cancels sleep/recv/ping, cancels task with `.normalClosure` (`WS 285-288`). `reconnectNowIfWaiting`/`forceReconnect` require `!isExplicitlyClosed` and `lastOptions`, so all are disabled until next `connect`.
6. `flushPlayback == true` branch (`VM 983-990`): `offlineService?.stopSpeaking()` (`984`; `OS 904-916` clears active utterance/completion, stops synthesizer, invokes `onSpeakingStateChanged(false)`), `audioEngine.stopAll()` (`985`) → `AE.stopAll` dispatches `stopAllOnQueue` (`AE 1102-1107`, `1831-1848`):
   - `ambientAnalyzer.reset()` (`1832`; stops stream analyzer/request, resets tracker/state, `AmbientSoundAnalyzer.swift 268-285`),
   - `clearTapBufferPool()` (`1833`; `AE 1258-1263`),
   - state lock: `isCapturing=false`, `isMicModeProbeActive=false`, `clearModelRespondingLocked`, `captureGeneration++`, `pendingCaptureSamples.removeAll` (`1834-1841`),
   - `dspQueue` clears `captureConverter`/`captureTargetFormat` if its generation is older (`1842-1846`),
   - `teardownEngineGraphOnQueue(preserveTurnAudio: false)` (`1847`, `1265-1330`): cancels config reconfigure/flush/barge work, `clearTapBufferPool`, removes `configChangeToken`, removes input tap, disables VPIO, stops all four player nodes, stops/nils `AVAudioEngine`, clears mixer/nodes/format, resets state running/VPIO/channel-map, `speakerLane`/`earbudLane`/`bothLane.resetForFlush()`, bumps `replayGeneration`, `isExternalPlaying=false`, `postPlaybackGateUntilMs=0`, clears displaced replay completion, clears `capturedTurnPCM24k`/`capturedTurnOrder` because `preserveTurnAudio=false`, emits playback-ended if playing, emits engine-state-changed (`1271-1329`).
   - VM sets `isPlayingLiveAudio=false`, `pendingDeactivateAfterPlayback=false` (`VM 986-987`); because `deactivateAudioSession=true`, calls `audioRoute.deactivate()` (`VM 988-990`, `AR 596-616`): stops mic-mode probe, cancels Shared AirPods rechecks, clears activity tokens, clears desired/configured/shared/dual/status/fallback/error flags, calls `session.setActive(false, options:[.notifyOthersOnDeactivation])` if it was active (`AR 612-614`), `refreshRouteSnapshot()` (`615`).
7. `audioRoute.setHardwareInputMuted(false)` (`VM 1004`; `AR 629-634` calls `AVAudioApplication.shared.setInputMuted(false)`), `nowPlaying?.deactivate()` (`VM 1005`; `NP 135-156`: cancels artwork/trailing tasks, clears snapshots/artwork/throttle state, removes/disables remote command targets, clears `MPNowPlayingInfoCenter` info and sets `.stopped`), `liveActivity?.end()` (`VM 1006`; `LA 398-420`: cancels trailing/heartbeat/state-observer, clears pending/submitted/gate, nils `activeActivityId`, enqueues end of all ActivityKit activities).
8. `turnBuffer.clear()` (`VM 1007`; `TB 586-591`), `activeTurns=[]` (`1008`), `liveMode=nil` (`1009`), `activeManualSpeaker=nil` (`1010`), `activeSessionSampleRateHz=nil` (`1011`), `recordingElapsedSeconds=0` (`1012`), `liveState=.idle` (`1013`), mic/interruption flags false (`1014-1017`), audio level/voice detected zero (`1018-1019`), `wasGateOpenLastFrame=false` (`1020`), `resetTransientDiagnostics()` (`VM 1021`, `1031-1068`: resets all diagnostics fields, counters, `activeHealthBanner=nil`), idle timer enabled again (`1022`), `syncCarPlayAppBridge(snapshot:nil)` (`1023`; `VM 2809-2816` sends `isSessionActive:false`, snapshot nil, existing `turns` to `KhuuCarPlayAppBridge`).

### T2 — Manual ON (`toggleAutoLive`/`startAutoLive`; plus manual-turn start)

1. `toggleAutoLive()` when not active schedules `Task { await startAutoLive() }` (`VM 603`). `startAutoLive` guards re-entry (`657-660`), rejects local-only Apple Offline in auto mode (`662-672`), captures `startGen = sessionGeneration` (`674`), awaits `networkMonitor.waitForInitialPath()` if needed (`675-678`), rejects offline (`680-692`), checks mic permission (`695-699`).
2. Calls `stopLiveSession(flushPlayback: true, deactivateAudioSession: false)` (`VM 701`): repeats T1 steps 2–6 including `ws.disconnect()`, `audioEngine.stopAll()`, task cancellations, diagnostics reset, etc., but **skips `audioRoute.deactivate()`** because `deactivateAudioSession` is false (`VM 988-990`). On an OFF→ON cycle the preceding manual OFF already deactivated the route; on a direct start, `ensureActive` below may be a no-op if route was already configured.
3. `sessionGeneration &+= 1` (`702`), `resetTransientDiagnostics()` (`703`), `bindAudioEngineCallbacks()` (`704`; `VM 1621-1707` builds all capture/playback/error/muted/ambient/state callbacks and `audioEngine.acquireOwnership(.conversation, callbacks:)` at `1706`; `AE 599-627` replaces callbacks/lease, increments callback generation, and if previous owner differed queues handoff drain `621-625`/`672-710`), `viewingTurnIndexFromEnd=0` (`705`), `errorMessage=nil` (`706`), `runtimeEchoLeak=false` (`707`), `isMicMuted=false` (`708`), `isInterrupted=false`/`wasAutoMutedByInterruption=false`/`capturePausedByInterruption=false` (`709-711`), `wasGateOpenLastFrame=false` (`712`), `pendingDeactivateAfterPlayback=false`/cancel safety task (`713-715`), `turnSignatures.reset()` (`716`), `gatheringSpeakers.removeAll()` (`717`), `lastTurnCommitMonotonicMs=nil` (`718`), `streamWatchdog.reset()`/`lastServerFrameAtMs=now` (`719-720`), `isStreamStalled=false`/`isHoldingFinalizedTurn=false`/`checkingMeaningTurnId=nil` (`721-723`), `liveMode="auto"` (`724`), `liveState=.connecting` (`725`), `activeManualSpeaker=nil` (`726`), `handshakeBuffer.reset(mode:"auto")` (`727`).
4. `audioRoute.ensureActive(profile: desiredCaptureProfile, intent:.tabletopFarField)` (`VM 728`; `AR 457-467` returns early only if configured/active/profile/intent/probe/effective match, else `apply` `469-592`: sets desired-active, applies category/mode/options/input polar pattern/preferred sample rate 48k/IO buffer 10ms and `setActive(true)` per profile, marks configured/active, `refreshRouteSnapshot`, invokes `onRouteDidChange`). `audioRoute.setHardwareInputMuted(false)` (`VM 729`). `activeSessionSampleRateHz = isNarrowbandHardware ? 8_000 : 16_000` (`730`), `syncAudioConfig()` (`731`; `VM 2637-2728`: builds `AudioCaptureConfig` from mode/settings/route/dev-config, calls `audioEngine.updateConfig` `2727`; `AE 799-837` stores config, updates speech/echo configs, ambient analyzer enabled, mixer volume, and rebuilds engine if AEC intent changed `823-835`).
5. `buildSessionStartOptions(direction:.auto, turnMode:"auto")` (`VM 733`, `2591-2634`): computes model/TTS/STT, `recentContext: recentContextMessages(limit:8)` from `turns.suffix(8)` (`2621`, `2503-2512`), speaker memory, scene/glossary/pacing, `inputSampleRate: rate`, `ambientNoisy`, gathering/autoClone/textOnly, devConfig, partnerProfile; writes `sessionOptionsSnapshot` (`2633`).
6. `ws.connect(options:)` (`VM 734`; `WS 224-255` resets State: activeGeneration++, `isExplicitlyClosed=false`, `didEmitFatalError=false`, lastFrameReceived 0, lastOptions=options, reconnectAttempt 0, connectedAt 0, lastForceReconnect 0, lastServerError nil, awaitingPong nil, lastPing 0, inFlightSends 0, handshakePending false, pendingFrames.clear, nils task/loops/sleep, cancels old; then `openSocket` `526-633`: builds `/ws/live-translate` URL with query params `479-517`, creates new `URLSessionWebSocketTask`, stores as state.task, resets connectedAt/inflight/handshakePending=true/pendingFrames, resumes, sends `sessionInit` JSON containing `recentContext` from options `578-588` on serial sendCallQueue `591-610`, starts new receive/ping Tasks `612-627`).
7. `audioEngine.setMuted(false)` (`VM 735`; `AE 839-859` clears state.isMuted, clears pending capture samples, audioQueue sets VPIO input muted false), `audioEngine.startCapture(clearManualBuffer: true)` (`VM 736`; `AE 1089-1093` → `startCaptureOnQueue` `1693-1773`):
   - `ensureEnginePreparedOnQueue` (`1695`, `1347-1486`): if no engine (T1 stopped it) creates new `AVAudioEngine`, attaches `AVAudioMixerNode`, four `AVAudioPlayerNode`s (`speaker/earbud/both/replay`), `AVAudioUnitTimePitch`, connects playback graph, enables VPIO if desired (AEC/AGC/muted/ducking/muted-speech listener), installs config-change observer (`1587-1599`), prepares/starts engine, stores nodes/formats, applies channel map (`1488-1585`), emits state changed.
   - `inputNode.removeTap(onBus:0)`, reads `hwFormat = inputNode.outputFormat(forBus:0)` (`1696-1699`), target rate from config narrowband (`1705`), builds target format and new `AVAudioConverter(from: hwFormat, to: targetFormat)` (`1706-1714`), calls `speechGate.reset()` (`1716`; `SG 157-170`), `echoShield.reset()` (`1717`; `ES 132-139`), `ambientAnalyzer.reset()` + `configure(format:)` (`1718-1719`; `AmbientSoundAnalyzer.swift 268-285`, `225-252`).
   - State lock: `captureGeneration++`, `isCapturing=true`, `isMicModeProbeActive=false`, `captureSampleRate=Int(targetRate)`, `pendingCaptureSamples.removeAll(keepingCapacity:true)`, `audioMeter.totalSamplesWindow=0`, `clippedSamplesWindow=0`, `playbackUnderrunCount=0`, clears `manualCapturePCM` if requested (`1721-1734`).
   - dspQueue: sets `activeDspGeneration`, `captureConverter`, `captureTargetFormat`, configures/resets `captureHighPassFilter`, replaces `meterThrottle` (`1739-1747`).
   - Computes `tapFrames`/`poolCapacity`, `prepareTapBufferPool(format: hwFormat, frameCapacity: poolCapacity)` (`1749-1753`; `AE 1219-1228` allocates 12 `AVAudioPCMBuffer`s and sets `pooledCount=12`), installs input tap with `format:nil` (`1754-1758`), starts engine if not running (`1761-1767`), logs/emits state (`1768-1769`).
8. `setIdleTimerDisabled(true)` (`VM 737`), `startStalePruneLoop()` (`738`; `VM 2876-2888` cancels prior and starts 5 s loop pruning stale turn ids from `turnBuffer`), `startStreamWatchdog()` (`739`; `VM 2209-2220` cancels prior, resets timestamps, starts 500 ms loop calling `evaluateStreamWatchdog` → `WD.evaluate` and `ws.forceReconnect(reason:.watchdog)` when auto stalled ≥15 s after 6 s stall threshold `VM 2192-2207`), `activateCarPlaySurfaces()` (`740`; `VM 2767-2775` cancels `carPlaySyncTask`, sets `lastCarPlaySurfaceSyncMs=now`, builds `currentCarPlaySnapshot`, `nowPlaying?.activate(snapshot)` (`NP 78-85` registers remote commands if inactive), `liveActivity?.start(snapshot)` (`LA 264-346` resets gate/trailing/pending, starts/requests Activity, heartbeat, state observer), `syncCarPlayAppBridge(snapshot)`).
9. **Manual turn start** (`startManualTurnWithGrantedPermission`, `VM 776-851`): if `liveMode != nil || liveState != .idle` calls `stopLiveSession(flushPlayback:false, deactivateAudioSession:false)` (`791-793`; this does `stopCapture` at `992`, leaves playback to drain, only `stopAll`/deactivate if no pending playback `994-1001`); increments `sessionGeneration`, resets diagnostics (`794-795`), reacquires callbacks (`796`), resets view/flags/timers/turnSignatures/gatheringSpeakers/watchdog/handshake mode manual (`797-821`), ensures route intent handheldDirectional (`822`), sets active sample rate/sync config (`823-824`), either starts local capture (`826-832`) or `buildSessionStartOptions(direction:turnMode:"manual")` + **new `ws.connect(options:)` per manual turn** (`843-844`) + audio setMuted/startCapture/recording timer/watchdog (`845-850`).
10. **Manual turn end** (`finishManualTurn`, `VM 853-920`): cancels recording timer, sets liveState `.translating`, arms hard deadline task (`865-875`; on expiry disconnects WS, error, calls `stopLiveSession(flushPlayback:true)`), cancels previous fallback and starts `activeManualFallbackTask` (`877-919`): awaits `audioEngine.stopCaptureAndExportManualWavBase64()` (`VM 880`; `AE 1033-1078` removes tap, resets analyzer, clears tap pool, drains dspQueue, snapshots manual PCM, sets `isCapturing=false`, bumps captureGeneration/clears pending/converters, wraps WAV), guards generation; chooses offline path (`888-893`), if handshake not ready disconnects WS and submits REST fallback (`895-899`), otherwise sends `.activityEnd` (`902-903`), waits `manualFallbackDelayMs` (`905`), checks for streamed output (`908-916`), falls back to REST if none and disconnects WS (`914-915`). When server sends `turnComplete` in manual mode (`VM 2108-2125`) it cancels fallback/deadline and calls `stopLiveSession(flushPlayback:false)` (or schedules REST fallback if empty); `stopLiveSession(flushPlayback:false)` always calls `ws.disconnect()` (`982`), calls `audioEngine.stopCapture()` (`992`), and if playback exists sets `pendingDeactivateAfterPlayback=true` + 20 s safety timer (`998-1001`, `1071-1083`), then when playback ends `maybeDeactivateAfterTrailingPlayback` (`1103-1114`) calls `audioEngine.stopAll()` + `audioRoute.deactivate()`.

### T3 — Soft reconnect and automatic error reconnect

1. **Trigger points:**
   - Socket failure: `WS.runReceiveLoop` receives/decodes/observes socket error/close → `handleSocketFailure(task:error:generation:)` (`WS 645-717`, `712-714`, `800-938`). `runPingLoop` pong timeout (25 s interval −10 s remaining, 10 s pong wait) calls `task.cancel(.goingAway)` (`WS 719-767`), leading to receive failure/reconnect. Send error cancels task `.goingAway` (`WS 635-643`). Fatal server `.error` sets `isExplicitlyClosed=true`/`didEmitFatalError=true` and closes task without retry (`WS 695-711`; VM handles fatal `error` by `stopLiveSession()` at `VM 2172-2177`).
   - `forceReconnect(reason:)` (`WS 322-375`): called by `VM` on network online `VM 636-642`, interface change `VM 645-649`, watchdog `VM 2204-2206`, sample-rate route change `VM 500-507`, settings class changes/persist `VM 262-267`, `299-301`; `LiveReconnectReason` cases at `WS 84-90`.
   - `reconnectNowIfWaiting()` (`WS 292-315`) exists but has **zero call sites** in `Khuu/` (only protocol declaration `WS 103` and test fake `KhuuTests/ConversationViewModelTests.swift:152`).
2. **`handleSocketFailure` decision (`WS 800-938`):** computes non-retryable reason (`769-798`: oversized message, HTTP 401/403/404/400/405/426/non-101, close codes policy/protocol/unsupported). Under lock: cancels ping task, clears awaiting-pong/inFlight/pendingFrames, clears task/receiveLoop, resets `reconnectAttempt=0` only if connected ≥10 s (`WR 14-23`), clears connectedAt; if closed/fatal returns no callbacks; if non-retryable sets `isExplicitlyClosed=true`, returns `onDisconnected`; otherwise guard `lastOptions.turnMode == "auto"` and `reconnectAttempt < 5` else returns `onDisconnected(lastServerErrorMessage ?? error)`; increments attempt, resolves `nextOpts = optionsProvider?() ?? fallbackOpts`, sets lastOptions, returns `onReconnecting` callback. Outside lock cancels old task `.goingAway`, if no reconnect calls `onDisconnected` (VM `handleSocketDisconnected` at `VM 2306-2338`: manual speaking path resets handshake only; manual draining returns; otherwise sets error and calls `stopLiveSession()` full stop/idle); else calls `onReconnecting?(attempt)`, computes jittered exponential backoff `min(12, 1.6^attempt) * jitter` (`WS 520-524`), starts sleep Task, stores it, awaits, resolves `optionsProvider?() ?? lastOptions ?? decision.options` again (`WS 924-934`), calls `openSocket(options:generation:)` (`WS 935-936`).
3. **`forceReconnect(reason:)` (`WS 322-375`):** under lock guards `!isExplicitlyClosed`, `lastOptions != nil`; resolves `opts = optionsProvider?() ?? fallback`; computes `sampleRateChanged` from `lastSocketInputSampleRate != opts.inputSampleRate`; `bypassCooldown` true only for `.serverConfigChanged`, `.sampleRateChanged`, `.networkChanged`; otherwise applies 1.5 s `WebSocketReconnectPolicy.shouldAllowForceReconnect` cooldown (`WR 25-34`); sets `lastForceReconnectUptime`, `lastOptions`, clears connectedAt/error/awaitingPong/lastFrameReceived/inFlight/handshakePending/pendingFrames, nils old tasks, sets `reconnectAttempt=1`, increments `activeGeneration`; outside lock cancels old sleep/recv/ping/task `.goingAway`, invokes `onReconnecting?(1)` then `openSocket(options:gen)`.
4. **VM `onReconnecting` reset (asynchronous MainActor Task, `VM 1730-1762`):** guard `isAutoLiveActive`; sets `liveState=.reconnecting` (`1733`), `streamWatchdog.reset()`, `isStreamStalled=false`, `diagnostics.isStreamStalled=false`, `diagnostics.reconnectAttempts=attempt`, `diagnostics.wsReconnectCount += 1` (`1734-1738`); `turnBuffer.clear()`/`activeTurns=[]` (`1739-1740`); `turnSignatures.reset()`/`lastTurnCommitMonotonicMs=nil`/`wasGateOpenLastFrame=false` (`1741-1743`); `handshakeBuffer.reset(mode:"auto")` (`1748`; `MH 61-69` clears buffer/readiness); cancels `playbackProgressTask` (`1749-1750`); `playbackProgressTracker.reset()`/`activePlaybackTargetLang=nil` (`1751-1752`); `audioEngine.clearCapturedTurnAudio()` (`1753`; `AE 1137-1149` resets speech gate, echo shield, model-responding, capturedTurnPCM/order); `runtimeEchoLeak=false` (`1754`); connection warning haptic possibly (`1755-1759`); `syncCarPlaySurfaces(immediate:true)` (`1760`). **Not reset here:** audio engine graph/nodes/tap/lanes/activeBuffers/player nodes, `isPlayingLiveAudio`, `ambientAnalyzer`, `isMicMuted`/interruption flags, `gatheringSpeakers`, `errorMessage`, `activeHealthBanner`, `sessionOptionsSnapshot`, NowPlaying/LiveActivity activity, `streamWatchdogTask`/`stalePruneTask` tasks, `finalizedHoldTask`/`checkingMeaningTurnId`, `audioRoute` config, or WS/server frame-task generation.
5. **New socket and server bridge:** `openSocket` (`526-633`) builds URL, creates new `URLSessionWebSocketTask`, sets state.task/connectedAt=0/lastSocketInputSampleRate=options.inputSampleRate/inFlight=0/handshakePending=true/clears pendingFrames, resumes, sends `sessionInit` from `options` including potentially stale `recentContext` (`578-588`), starts receive/ping loops (`612-627`). Server `LB 849-864` runs `handleClientConnection` for this new connection: parses query params (`LB 896-898`), receives `sessionInit` and updates `params` including `recentContext` (`1095-1118`), awaits init (`1343-1358`), validates keys (`1365-1381`), calls `connectUnified` (`1383-1417`) creating a new bridge/provider session, sends `ready` (`1595-1637`). Client `VM .ready` (`1879-1922`) updates diagnostics/model/engine/STT backend, resets `reconnectAttempts=0`, calls `syncAudioConfig()`, sets `liveState` listening/muted, `handshakeBuffer.markReadyAndDrain` (drains pre-ready buffered audio; normally empty on reconnect after reset), syncs CarPlay.
6. **Route-triggered reconnect specifically:** `AudioRouteController.handleRouteChangeNotification` (`AR 1121-1181`) refreshes snapshot; may `apply` for DualRoute/SharedAirPods/CarPlay auto profile (full profile config at `AR 469-592`); then invokes `onRouteDidChange` → `AC 284-291` → `VM handleAudioRouteDidChange` (`VM 485-515`): clears `runtimeEchoLeak`, refreshes notice, computes desired 8k/16k; if auto and `activeSessionSampleRateHz != desiredRate`, updates rate, `syncAudioConfig`, `audioEngine.startCapture(clearManualBuffer:false)` (removes/reinstalls tap, resets speechGate/echoShield/ambient, windows, converter/tap pool), `ws.updateOptions(buildSessionStartOptions(...))`, `ws.forceReconnect(reason:.sampleRateChanged)`, `syncCarPlaySurfaces`; otherwise just `syncAudioConfig` and CarPlay sync — no WS reconnect and no engine graph reset. Independently, CoreAudio config changes invoke `AE` config observer (`1587-1599`) → 80 ms debounced `recoverAfterConfigurationChangeOnQueue` (`1601-1691`): cancels barge/flush/tap, removes tap, stops players, resets lanes/replay/external/post-gate, optionally starts engine, re-installs observer if nil, applies routing map, restarts capture (`startCaptureOnQueue` resets gates/ambient/tap pool/converter) — this *does* flush lanes/backend state even without WS reconnect, if the notification fires.

### T4 — Utterance / turn boundary

1. **Auto mode capture:** `audioEngine` tap → `AE.handleInputTapBuffer` (`1854-1922`) copies into pooled/fallback buffer, `dspQueue` processes `processCopiedInputBufferOnDspQueue` (`1970-2034`) converter/highpass/SoundAnalysis/append to `pendingCaptureSamples`, `processQueuedCaptureFramesOnDspQueue` (`2036-2290`) slices 20 ms frames, meter update, 16k target, `echoShield.evaluate` (`2171-2188`), `speechGate.evaluateFrame` (`2240-2259`), emits `CaptureFrameEvent` with static silence/gate-open PCM; `VM.handleCaptureFrameFromAudioThread` (`1823-1869`) sends frames via `handshakeBuffer.acceptCapturedFrames` (`1824`; direct when ready `MH 76-96`) to `ws.send(.audio)` (`1826`), and on UI update refreshes diagnostics/state via MainActor Task (`1829-1868`).
2. **Server -> client frames** processed in `VM.handleServerFrame` (`1871-2181`):
   - `.ready` (`1879-1922`): diagnostics model/backend/engine, syncAudioConfig, liveState `.listening`/`.muted`, handshake drain (sends buffered auto audio), CarPlay immediate. Does not reset turn/progress/engine/player state.
   - `.inputTranscript` (`1924-1978`): provisional → `turnBuffer.setProvisionalInput`; final → `turnBuffer.appendInput`; metadata/turn identity; updates `diagnostics.speakingRateWpm`; `activeTurns = turnBuffer.getActiveTurns()`; CarPlay throttled sync. Buffer bounded to 8 turns (`TB 101-126`).
   - `.outputTranscript` (`1980-2020`): manual fallback cancel if in flight; `audioEngine.setModelResponding(true)` (`1988`; `AE 861-878` schedules deadline), `turnBuffer.appendOutput` with `isFinalToken` heuristic (`1994-2000`), identity update, final updates `activeTurns`, non-final schedules 150 ms volatile caption flush (`2007`; `VM 2222-2233`), first audio latency diagnostic, sets `.translating` in auto, CarPlay throttled sync.
   - `.audio` (`2022-2029`): if autoPlayAudio/unmuted sends `setModelResponding(true)`, resolves target/bus, `noteLivePlaybackChunk` (decodes base64 size without allocating, records chunk/progress in `LivePlaybackProgressTracker`, starts 250 ms progress loop `VM 2245-2303`), `audioEngine.enqueueLivePCM24k` (F1-01/F1-02).
   - `.turnProgress` (`2031-2033`): `audioEngine.noteModelProgress()` (extends model-responding deadline if responding, `AE 882-895`), `turnBuffer.touchTurn`.
   - `.turnComplete` (`2035-2129`): clears `lastTurnCommitMonotonicMs`, `playbackProgressTracker.markStreamCompleted`, `audioEngine.notifyTurnCompleted()` (`AE 902-906` clears modelResponding and calls `speechGate.onTurnCompleted()` `SG 187-191`, which only updates `hasSpeechInTurn`), cancels volatile flush, `takeCapturedTurnPCM24k(turnId:)` (`AE 1081-1086` removes one turn's cached PCM), updates diagnostics/telemetry, `turnBuffer.completeTurnOrDrain(turnId:allowManualDrain)` removes/returns turn (`TB 366-498`), updates tracker text, `activeTurns`, resolves languages, constructs `ConversationTurn`, `appendTurn` (append, cap 50, persist, CarPlay sync `VM 2469-2489`; on new turn holds finalized UI 1.2 s `2095`, spawns untracked phonetic enrichment Task `2096`/`2428-2462`, haptics), caches WAV from captured PCM for replay (`2099-2104`, bounded `ttsCache`), then manual branch stops session/capture/fallback (`2108-2125`) or auto branch only updates liveState + CarPlay immediate (`2126-2129`) — **no lane flush, no speech/echo reset beyond `onTurnCompleted`, no WS/server reconnect, no context seed/option refresh**.
   - `.bargeIn` (`2131-2136`): only if `devSettings.server.bargeInEnabled == true`; flushes playback (`audioEngine.flushLivePlayback()`), sets 150 ms forced hold, interrupts turn; otherwise ignored.
   - `.guardrailEvent` (`2138-2144`): increments diagnostics, interrupts turn; `.health` (`2146-2157`): records banner and on `echoLeak` latches `runtimeEchoLeak=true`, recomputes non-full-duplex via `syncAudioConfig`, on `rtfShedding` sets diagnostics flag; `.devTelemetry`, `.devConfigAck`, `.gatheringSpeaker` (append/update client array `2165-2170`), `.error` (`2172-2177`: sets errorMessage; fatal calls `stopLiveSession()`), `.pong/.unknown` break.
   - Watchdog `noteServerFrameReceived` (`2183-2190`, called `1876`) resets stall state via `WD.noteServerFrame`; `streamWatchdogTask` periodically evaluates (`VM 2192-2220`).
3. **Manual boundary:** each manual turn starts a new WS/session (`VM 843-844`), `finishManualTurn` (`853-920`) stops capture/exports WAV/sends `activityEnd`/arms REST fallback; `.turnComplete` manual branch (`2108-2125`) calls `stopLiveSession(flushPlayback:false)` (stops capture, disconnects WS, lets TTS drain then deactivates/stops all via `maybeDeactivateAfterTrailingPlayback`/safety timer), and next PTT creates a fresh WS. Split boundary is therefore much more thorough than auto boundary for playback/server state (but still leaves `turns`, speaker memory, ttsCache, audio meter noiseFloor).

### T5 — Scene background / foreground

1. SwiftUI scene phase (`APP 104-116`) calls `container.handleSceneDidEnterBackground()` on `.background` and `container.handleSceneDidBecomeActive()` on `.active` (initial `.task` awaits `KhuuAppBootstrap.awaitAppLaunch`, `APP 98-100`).
2. Background (`AC 274-280`): sets `UIApplication.shared.isIdleTimerDisabled=false` (`276`), `walkieVM.isWalkieVisible=false` (`277`), `nearbyDiscovery.pauseForBackground()` (`278`), `persistence.flushPendingWrites()` (`279`). **No live session pause/stop, no audio engine/route deactivate, no WS disconnect/reconnect, no task cancellation, no state reset.**
3. Active (`AC 256-272`): `haptics.restartEngineIfNeeded()` (`257`), `audioRoute.refreshRouteSnapshot()` (`258`), `audioRoute.syncAutoCarAudioProfileIfNeeded()` (`259`; may `apply` car profile if car audio available/active, `AR 979-1013`), `nearbyDiscovery.resumeIfNeeded()` (`260`), `walkieVM.isWalkieVisible = (screenMode == .walkie)` (`261`), **`walkieVM.reconnectNowIfNeeded()` (`262`) only** — there is no `conversationVM` live reconnect call (`WS.reconnectNowIfWaiting` has no call sites). Re-enables idle timer if live auto/manual recording (`263-265`), consumes pending app intent (`266-271`).
4. Independently, `AudioRouteController` observes `UIApplication.didBecomeActiveNotification` (`AR 1077-1118`): refreshes snapshot, calls `syncAutoCarAudioProfileIfNeeded()` if desired active, re-applies DualRoute if eligibility changed, re-applies/promotes Shared AirPods if needed, stops mic-mode probe if needed. It does not touch live WS/engine graph unless `apply`/route-change fires and triggers VM `handleAudioRouteDidChange`. If the engine was interrupted/stopped by system while backgrounded, recovery relies on AVAudioSession/AVAudioEngine notifications (`AR 1015-1118`, `AE 1587-1691`), not scene foreground. No reset of ConversationViewModel diagnostics/turns/options/engine state on foreground.

### T6 — Audio interruption / media-services reset

1. **Interruption observers:** `AR.installNotificationObservers` (`AR 1042-1050`) receives `AVAudioSession.interruptionNotification`, extracts type/options, tasks MainActor `handleInterruption(typeRaw:optionsRaw:)` (`AR 1194-1211`): `.began` sets `isSessionConfiguredForEffectiveProfile=false`, `isSessionActive=false`, invokes `onInterruptionChanged?(true,false)` (`1198-1200`); `.ended` computes `shouldResume = options.contains(.shouldResume)`, if `shouldResume && isSessionDesiredActive` calls `apply(profile: activeProfile, intent: activeCaptureIntent)` (full route reconfiguration + `onRouteDidChange`, `1202-1206`), then invokes `onInterruptionChanged?(false,shouldResume)` (`1207`).
2. `AC 301-307` routes `onInterruptionChanged` to `conversationVM.handleAudioInterruption(began:shouldResume:)` unless in Walkie (`walkieVM.handleAudioInterruption` cancels recording/replay at `WalkieViewModel.swift 1213-1219`). VM handler (`VM 531-580`):
   - `began` in auto (`532-545`): sets `isInterrupted=true`, sends `ws.send(.cancelPlayback(turnId:nil))`, records `wasAutoMutedByInterruption = !isMicMuted`, `capturePausedByInterruption=true`, sets `isMicMuted=true`, liveState `.muted`, zero audioLevel/voiceDetected, `audioEngine.setMuted(true)` (`AE 839-859`: sets state.isMuted, clears pending samples, speechGate.onShielded, ambientAnalyzer.resetTracking, highpass reset, VPIO input muted true), `audioEngine.stopCapture()` (`AE 1096-1100`, `1813-1829`: removes tap, ambientAnalyzer.reset, clear tap pool, state.isCapturing=false/captureGeneration++/pending clear, dspQueue clears converters), `audioEngine.flushLivePlayback()` (`AE 1165-1169`, `2762-2894`: barge fade or immediate stop players, reset all lanes, clear modelResponding, set playbackEnded/postPlayback gate if speaker was active), sync CarPlay immediate. Manual mode → `stopLiveSession(flushPlayback:true)` (full manual stop, `546-547`); idle → `stopReplay()` (`549`).
   - `ended` in auto (`551-579`): if not auto clears flags (`552-556`); sets `isInterrupted=false` (`558`); if `shouldResume`: `capturePausedByInterruption=false`, `audioRoute.ensureActive(...)` (`AR 457-592`; may return early after route `apply` above, or apply profile if not active), `audioEngine.startCapture(clearManualBuffer:false)` (`AE 1693-1773`: removes old tap/reinstalls, resets speechGate/echoShield/ambient/audio meter windows/playbackUnderrun, rebuilds converter/tap pool), `haptics.restartEngineIfNeeded()`, if auto-muted clears flag and calls `setMicMuted(false)` (`612-634`: if capture paused false now, just unmute state/liveState/listening, hardware mute false, sync). If not shouldResume (`568-578`): clears autoMuted flag, keeps `capturePausedByInterruption=true`/`isMicMuted=true`/liveState muted, `audioEngine.setMuted(true)`, zero levels, sync CarPlay. **Not reset:** `runtimeEchoLeak`, `turnBuffer`/`activeTurns`/`turnSignatures`, playbackProgressTracker, WS/socket/server session (stays connected; server may have received cancel/state), `sessionOptionsSnapshot`, `gatheringSpeakers`, `diagnostics` beyond level fields, NowPlaying/LiveActivity.
3. **Media-services reset:** `AR 1052-1066` observes `.mediaServicesWereResetNotification`; sets `isSessionConfiguredForEffectiveProfile=false`, `isSessionActive=false`; if `isSessionDesiredActive` calls `apply(profile: activeProfile, intent: activeCaptureIntent)` (full profile config and `onRouteDidChange` → VM `handleAudioRouteDidChange`), else `refreshRouteSnapshot`; then invokes `onMediaServicesReset?()`.
4. `AC 309-318`: on media reset calls `sharedAudioEngine.stopAll()` (full engine teardown as in T1 step 6, but without VM `stopLiveSession` conversation resets, without `ws.disconnect`, without `nowPlaying/liveActivity` end), `haptics.restartEngineIfNeeded()`, then routes to Walkie (`walkieVM.handleMediaServicesReset` cancels recording/replay, `WalkieViewModel.swift 1221-1224`) or conversationVM (`VM handleMediaServicesReset`, `582-595`): clears `runtimeEchoLeak`, if auto: `audioRoute.ensureActive`, `syncAudioConfig`, `audioEngine.setMuted(isMicMuted)`, `audioEngine.startCapture(clearManualBuffer:false)` (queues after `stopAll` on audioQueue, so creates fresh engine/tap/gates/ambient/converter; resets meter windows/playbackUnderrun), `syncCarPlaySurfaces(immediate:true)`; if manual: `stopLiveSession(flushPlayback:true)` full stop; else `replayingTurnId=nil`. **Not reset:** VM turn state (`turnBuffer`, `activeTurns`, `turnSignatures`, `playbackProgressTracker`, `handshakeBuffer` mode/ready, `sessionOptionsSnapshot`, diagnostics/health banner, gatheringSpeakers), WS connection/server session/provider, sessionGeneration, muted/interruption flags? (`isMicMuted` preserved; capture restarts but `isInterrupted` not explicitly cleared on media reset), audioEngine EngineState counters/noiseFloor/timestamps (stopAll/teardown doesn't reset those), route controller `savedPreCarProfile` etc (apply sets active profile).

### T7 — Walkie ↔ Live handoff

1. **Live → Walkie:** `AC.openWalkieMode()` (`AC 199-205`) calls `conversationVM.cancelPendingTextWork()` (`VM 1240-1243`: increments `textWorkGeneration`, `stopReplay()` → `VM 1613-1619`: `replayGeneration++`, `audioEngine.stopReplay()`, `offlineService.stopSpeaking()`, clears `replayingTurnId`, maybe deactivate trailing playback), then `conversationVM.stopLiveSession()` (`VM 943-1024`, full T1 stop including `audioEngine.stopAll()`/teardown, `audioRoute.deactivate()`, `nowPlaying.deactivate()`, `liveActivity.end()`, turnBuffer/activeTurns/liveMode reset, diagnostics reset, `syncCarPlayAppBridge(nil)`), then `conversationVM.releaseAudioEngineOwnership()` (`VM 1710-1714`: nil lease, `audioEngine.releaseOwnership(lease)`; `AE 629-670` validates lease, clears callbacks/ownership, clears modelResponding, bumps captureGeneration/clears pending; audioQueue async rechecks lease and if no newer owner calls `stopCaptureOnQueue` `1813-1829` + `stopReplayOnQueue` `3113-3133`), then `sharedAudioEngine.stopAll()` again (`AC 203`; queues teardown), then `screenMode=.walkie` (`204`; didSet sets `walkieVM.isWalkieVisible=true` from `screenMode didSet` `AC 58-62`).
2. **Walkie recording acquisition:** `WalkieViewModel.startVoiceRecording` (`WalkieViewModel.swift 591-616`) calls `activateWalkieAudioSession` (`1108-1112`: `audioRoute.ensureActive(profile:intent:.handheldDirectional)`) then creates callbacks, `audioEngine.acquireOwnership(.walkie, callbacks:)` (`613`; `AE 599-627` — previous conversation lease already nil after release, so `requiresHandoff=false`, ownershipHandoffCount not incremented; callbacks swapped), `updateConfig(manual)` (`614`; `AE 799-837`), `setMuted(false)`, `startCapture(clearManualBuffer:true)` (`616`; `AE 1693-1773` resets speechGate/echoShield/ambient/tap pool/converter and state windows). `finishVoiceRecording` (`701-706`) drains WAV via `stopCaptureAndExportManualWavBase64`, releases lease; `cancelVoiceRecording` (`638-668`) stops capture, clears buffer, releases lease, `maybeDeactivateAudioSessionIfIdle` (`1114-1123`: calls `audioRoute.deactivate()` when no lease/replay/recording), but leaves engine graph allocated (no `stopAll` in Walkie release path; `releaseOwnership` queues `stopCaptureOnQueue`/`stopReplayOnQueue`, `AE 645-669`).
3. **Walkie → Live-ish:** `AC.returnToFaceToFace()` (`AC 207-224`): computes `comingFromGathering`; `walkieVM.cancelVoiceRecording()` (stop capture/release lease/deactivate route if idle); `walkieVM.stopReplay()` (stop replay + `maybeDeactivateAudioSessionIfIdle`); `sharedAudioEngine.stopAll()` (full engine teardown on audioQueue); `conversationVM.bindAudioEngineCallbacks()` (`VM 1621-1707`; acquires `.conversation`; previous owner nil after Walkie released → `requiresHandoff=false`; if persistent route still active, callbacks swapped, engine.config remains Walkie manual until `syncAudioConfig` below), restore `screenMode` (if coming from gathering, if settings.gatheringMode true calls `conversationVM.setGatheringMode(false)` which stops any manual/live? `VM 430-441`: wasActive captured, if manual stop, settings.gatheringMode=false + persist, if wasAutoActive stop+restart auto), else screenMode gathering/faceToFace based on settings; `conversationVM.syncAudioConfig()` (`VM 2637-2728`; sets `cfg.turnMode = liveMode ?? "auto"` and updates engine even though engine nil after stopAll, so config persists for next start). **Live session is not auto-restarted by returning to face-to-face**; user must tap Live/PTT. If Walkie had owned lease while `conversationVM.bindAudioEngineCallbacks` is called directly (e.g., `returnToFaceToFace` before Walkie release? `cancelVoiceRecording` releases first; deep link/AppIntent `returnToFaceToFace` calls same), handoff drain `AE 672-710` would clear tap pool/speech/echo/ambient/lanes/player nodes if owner differed.

---

## Required reset matrix

Column names are exactly: `State / Buffer / Task / Timer / Observer / Socket / Audio Node` | `Reset on Manual Cycle?` | `Reset on Soft Reconnect?` | `Reset on Route Change?` | `Reset on Between Utterances?` | `Accumulation Risk`.

“Manual Cycle” = public OFF (`VM stopLiveSession` default `flushPlayback:true, deactivate:true`) followed by ON (`VM startAutoLive`, including its preparatory stop and start).
“Soft Reconnect” = `WS.forceReconnect` / `handleSocketFailure` / `onReconnecting` + new `openSocket` (and server new WS bridge).
“Route Change” = `AR` route notification → `VM.handleAudioRouteDidChange` + any `AR.apply`/`AE` configuration recovery; a route change only forces a WS reconnect when active input sample rate changes (`VM 500-507`).
“Between Utterances” = auto `turnComplete` boundary (manual mode stops the session each turn via `VM 2108-2125`).

| State / Buffer / Task / Timer / Observer / Socket / Audio Node | Reset on Manual Cycle? | Reset on Soft Reconnect? | Reset on Route Change? | Reset on Between Utterances? | Accumulation Risk |
|---|---|---|---|---|---|
| `[VM] turns: [ConversationTurn]` | No — preserved; cleared only `clearConversation` `VM 443-458`; capped 50 `VM 2481-2486` | No — `onReconnecting` doesn't clear `turns` `VM 1730-1761` | No | No — appended per turn `VM 2093`, capped 50 `2483-2485` | Bounded 50; CarPlay/history cost grows to cap then flat; manual cycle does not clear it |
| `[VM] speakerMemory` + learned corrections | No — only `persistSpeakerMemory`; load on init `VM 142-148` | No | No | No — corrected only via user correction `VM 2491-2501`; capped 60 | Bounded 60 corrections; persists across cycles |
| `[VM] turnBuffer` active turn map/order | Yes — `stopLiveSession` `turnBuffer.clear()` `VM 1007`; start reset | Yes — `turnBuffer.clear()` / `activeTurns=[]` `VM 1739-1740` | No direct clear; old turns complete/drain normally; route forceReconnect invokes soft reconnect reset | Partial — `completeTurnOrDrain` removes completed turn `VM 2053-2056`, `TB 366-498`; auto active cap 8 `TB 101-126`; stale prune 5s `VM 2876-2888` | Low bounded (8); stale prune if output empty |
| `[VM] activeTurns` UI snapshot | Yes — `VM 1008` | Yes — `VM 1740` | No | Yes — recomputed on input/output/turnComplete/prune `VM 1975`, `2005`, `2058`, `2884` | Bounded derived view |
| `[VM] turnSignatures` registry | Yes — `startAutoLive` `VM 716`, manual start `805` (stop doesn't reset) | Yes — `VM 1741` | No (unless rate reconnect) | No — keys capped 256 `TS 8-27` | Bounded 256 |
| `[VM] handshakeBuffer` + buffered pre-ready frames | Yes — stop `VM 981` mode nil, start `727` mode auto | Yes — `VM 1748` mode auto; `MH 61-69` clears frames/ready/handshake flag | No (not reset by syncAudioConfig; if rate reconnect occurs, soft reset path applies) | No — ready stays true after `.ready` `VM 1898-1908`; frames buffered only pre-ready bounded 75/180KB `MH 17-23, 76-96` | Low bounded |
| `[VM] streamWatchdog` state | Yes — `VM 977`, start resets `VM 719-720` | Yes — `VM 1734` | No (unless route forceReconnect) | Reset on any server frame `VM 2183-2190`; auto stall → force reconnect `VM 2192-2207` | Bounded state machine |
| `[VM] streamWatchdogTask` loop | Yes — cancel `VM 964-965`; restart start `739` | No — task survives reconnect; state reset only | No | No — continuous 500 ms loop `VM 2209-2220` | Single task; no leak; keeps polling through reconnect |
| `[VM] playbackProgressTracker` entries | Yes — reset `VM 974` | Yes — reset `VM 1751` | No (unless route reconnect); playback callbacks update | Partial — `markStreamCompleted` on turnComplete; entries removed when playback stops/tick finishes `PP 118-141, 228-238`; can linger if no playback-state end for pending entry `VM 2287-2303` | Low/Medium; pending entry can keep 250 ms progress loop alive if playback never transitions false (`VM 2287-2303` condition only breaks when no pending) |
| `[VM] playbackProgressTask` 250 ms loop | Yes — cancel `VM 970-971` | Yes — cancel `VM 1749-1750` | No | Partial — cancelled on playback end `VM 1655-1657`, else kept | Single task; guard `playbackProgressTask == nil` |
| `[VM] activePlaybackTargetLang` / `isPlayingLiveAudio` | Yes — stop sets nil/false `VM 975`, `986` | `activePlaybackTargetLang` yes `VM 1752`; `isPlayingLiveAudio` **No** (only playback callback/stop `VM 1629`, `986`) | No; updates via playback callbacks `VM 1626-1662` | Partial — set on audio chunks `VM 2245-2249`, cleared on playback end `VM 1660` | Medium: stale true while old lane continues after soft reconnect (F1-02) |
| `[VM] replayGeneration` / replaying flags | Partial — `stopLiveSession(flush:true)` calls `audioEngine.stopAll`/teardown, which invokes displaced replay completion and clears engine replay (`VM 983-986`; `AE 1297-1317`), and `offlineService.stopSpeaking()` invokes callback (`VM 984`); `stopLiveSession(flush:false)` leaves trailing replay to drain (`VM 2123-2125`) | No — soft reconnect doesn't call `stopReplay`, increment `replayGeneration`, or clear `replayingTurnId`; only `clearModelResponding` etc (`VM 1730-1761`; `AE 1137-1144`) | No | No — replay completion clears `replayingTurnId` (`VM 2827-2835`) | Medium: engine/offline replay state can outlive soft reconnect; manual full teardown stops replay |
| `[VM] ttsCache` (data/order/bytes) | No — bounded 24/16MB `VM 61-65, 2848-2870`; cleared only clearConversation/memory pressure `2866-2874` | No | No | Partial — stored on turnComplete if captured PCM `VM 2099-2104`, bounded | Bounded by bytes/count; manual cycle does not clear |
| `[VM] diagnostics` struct + `activeHealthBanner` | Yes — `resetTransientDiagnostics()` called stop `VM 1021` and start `VM 703` (`1031-1068` resets all fields/banner) | Partial — only `isStreamStalled`, `reconnectAttempts`, `wsReconnectCount`, plus ready fields/model/STT/engine and capture-level fields reset (`VM 1734-1738`, `1879-1891`, `1831-1842`); counters `guardrailRejectCount`, `echoGateSuppressedMs`, `firstAudioLatencyMs`, `latestTurnTelemetry`, `activeHealthBanner`, and `diagnostics.sessionModel` until a new `.ready` overwrites it survive reconnect | No global reset; fields updated by sync/config/ready/capture callbacks | Partial — per-frame/capture updates, guardrail counters/telemetry updated per event; banner only on health/dismiss | Medium diagnostic counters unbounded (Int); `isAmbientNoisy` feeds dev whisperSafe config `VM 1689-1692`; health banner can remain stale after reconnect |
| `[VM] errorMessage` / `activeHealthBanner` | Yes — start `VM 706` error nil; stop diagnostics `1068` banner nil | Partial — reconnect/ready does not clear `errorMessage`/banner; `handleSocketDisconnected`/start stop clear; `resetTransientDiagnostics` not called | No | No | Low UI-stale state after reconnect |
| `[VM] runtimeEchoLeak` latch | Yes — `startAutoLive VM 707`; `applyAudioProfile VM 398` | Yes — `VM 1754` | Yes — `VM 489` + media reset `583` | No — only set true on server `.health(echoLeak)` `VM 2146-2151` and used in `syncAudioConfig` `2713-2718` | Medium: stays half-duplex until route/reconnect/manual; safety latch (see handoff/leads) |
| `[VM] gatheringSpeakers` array | Yes — start auto `VM 717`, start manual `806`, clearConversation `446`; not stop | No | No | No — appended/update per `.gatheringSpeaker` `VM 2165-2170` | Medium/High in gathering: unbounded array, stale profiles across reconnects; only manual/clear resets |
| `[VM] sessionOptionsSnapshot` (and `recentContext`, speaker memory, settings captured) | Yes — rebuilt via `buildSessionStartOptions` `VM 733` (and manual `843`), writing snapshot `2633` | No for automatic `handleSocketFailure`/watchdog `WS 883,929,336`; yes for handlers that call `buildSessionStartOptions` before forceReconnect (`VM 265,299,338,354,506,638,647`) | Partial — route handler builds only on rate mismatch `VM 500-507`; otherwise not | No — `appendTurn` doesn't rebuild `VM 2481-2488`; no `contextSeed` for live turns (only `sendTextTurn` `VM 1354-1356`) | High: stale context sent to new provider session on automatic reconnect (F1-03) |
| `[VM] viewingTurnIndexFromEnd` / `isStreamStalled` / `isHoldingFinalizedTurn` / `checkingMeaningTurnId` | Yes — `VM 705`, `979-976`, `721-723` | Partial — `isStreamStalled` yes `1735`; `isHoldingFinalizedTurn`/`checkingMeaningTurnId` NOT reset (only stop/start) | No | `isHoldingFinalizedTurn` task 1.2 s `VM 2235-2243`; `checkingMeaningTurnId` cleared by defer `VM 1178-1180` | Low transient UI |
| `[VM] isMicMuted` + interruption/mute flags (`isInterrupted`, `wasAutoMutedByInterruption`, `capturePausedByInterruption`, `pendingDeactivateAfterPlayback`, `pendingDeactivateSafetyTask`) | Yes — stop `VM 1014-1017`, `987`, `972-973`; start `708-715` | No — preserved across soft reconnect (interruption-independent), not toggled `VM 1730-1761` | No | No | Low; stale mute animation/flag only if reconnect during interruption |
| `[VM] recordingElapsedSeconds` / `recordingTimerTask` | Yes — stop `VM 958-959`, `1012`; manual start timer `848` | No (not used auto) | No | Manual only; finish cancels `VM 856-857` | Low |
| `[VM] stalePruneTask` 5 s loop | Yes — canceled stop `VM 960-961`, restarted start `738` | No — surviving 5 s loop continues `VM 2876-2888` | No | No | Single task bounded work `TB 500-517` |
| `[VM] volatileDebounceTask` / `finalizedHoldTask` | Yes — cancel `VM 966-967`, `962-963` | Partial — not cancelled in `onReconnecting` (only stop/start); will complete in 150 ms/1.2 s | No | Created per output; cancels previous (single task) `VM 2222-2233`, `2235-2243` | Low |
| `[VM] carPlaySyncTask` / `lastCarPlaySurfaceSyncMs` | Yes — stop cancels task `968-969`; `activateCarPlaySurfaces` resets timestamp `2770` | Partial — `syncCarPlaySurfaces(immediate:true)` updates timestamp but doesn't cancel an existing pending task; task guards `isAutoLiveActive` `VM 2784-2807` | No | Throttled 120 ms; single task `VM 2784-2807` | Low |
| `[VM] activeManualFallbackTask` / `manualCompletionDeadlineTask` / `isManualFallbackInFlight` | Yes — cancel/nil/reset `VM 953-957`, start manual `800-803` | No (manual only; auto not active) | No | Manual only; finish cancels/restarts `VM 865-919` | Low |
| `[VM] pendingDeactivateSafetyTask` 20 s timer | Yes — cancel `VM 972-973` | No (only created on manual drift) | No | Manual/trailing playback only | Low |
| `[VM] enqueueBackgroundPhoneticEnrich Tasks (per turn)` | No cancellation/reset tracked | No | No | Spawned per committed turn `VM 2096`, `2428-2462`; checks turn content stable but no generation cancel | Medium under slow API (untracked tasks); manual cycle doesn't cancel them |
| `[VM] ws.onFrame MainActor Tasks` (per server frame) | Not cancelled/allowed to drain; no generation check in `handleServerFrame` `VM 1719-1722`, `1871-1872` | Not cancelled; same no generation check — old frames can execute after reset | No | Per frame; all inline processing done on MainActor | Medium/S3 stale frames after reconnect/error; no explicit backlog cap |
| `[VM] ws.optionsProvider` callback + snapshot reference | Yes captured once at init, snapshot state reset by build start | No callback replacement; returns updated snapshot only when rebuilt | No | No | Medium as F1-03 |
| `[VM] audioEngineLease` / callbacks closure | Yes — stop doesn't release lease, start `bindAudioEngineCallbacks` replaces callbacks/lease `VM 704`, `1621-1707`; Walkie handoff releases `VM 1710-1714` | No — lease/callbacks persist across socket reconnect | No (unless route/profile updates call sync only) | No | Low; same-owner acquire doesn't handoff; callback closure single slot |
| `[VM] syncAudioConfig / AudioCaptureConfig` | Yes — start `VM 731`; Stop doesn't call sync directly but stopAll/teardown; mode changes | No — config persists; ready calls `syncAudioConfig` `VM 1897` | Yes — route handler calls `syncAudioConfig` `VM 511`; apply/config changes can rebuild engine | No | Config bounded; config changes can rebuild engine (`AE 823-835`) |
| `[AE] AVAudioEngine + node graph (input/mixer/4 players/timePitch)` | Yes — `stopAll` → `teardownEngineGraphOnQueue` nils engine/nodes `AE 1265-1330`, `1831-1848`; next `startCapture` rebuilds via `ensureEnginePreparedOnQueue` `1347-1486` | No — `clearCapturedTurnAudio` only gates/PCM; graph, nodes, VPIO, config observer stay alive | Partial — `AE.updateConfig` rebuilds graph only if AEC intent changes `823-835`; AVAudioEngineConfigurationChange recovery restarts in place/removes/reinstalls tap, does not rebuild graph `1601-1691` | No | Medium/hardware: long-lived CoreAudio graph; see tap pool lead; cross-shard inv-audio-echo |
| `[AE] PlaybackLaneState` (`pendingChunks`, `pendingSamples`, `oddByteRemainder`, `turnActive`, `rampSamplesApplied`, `activeBuffers`, `drainToken`) | Yes — teardown `resetForFlush()` all 3 lanes `AE 1303-1305`; player stops `1282-1285` (also `flush` path resets `2855-2869`) | No — absent from `clearCapturedTurnAudio` `AE 1137-1149`; old chunks/buffers/players stay | Partial — `recoverAfterConfigurationChangeOnQueue` resets all lanes & stops players `AE 1628-1635`, `1623-1626`; route handler alone only `syncAudioConfig` if no rate reconnect/config notification; `rebuildEnginePreservingState` resets via teardown `1334`/`1303-1305` | No — auto `turnComplete` does not flush `VM 2126-2129`; lane drains only when all buffers played + modelResponding false `AE 2583-2618, 2683-2760` | **High** — unbounded per-turn queue growth (F1-01) and stale lanes after soft reconnect (F1-02) |
| `[AE] capturedTurnPCM24k` dictionary / `capturedTurnOrder` (LRU) | Yes — teardown `preserveTurnAudio:false` clears `AE 1311-1314` (`stopAllOnQueue 1847`), also `clearCapturedTurnAudio 1142-1143` | Yes — `clearCapturedTurnAudio` clears `AE 1142-1143` | Partial — `rebuildEnginePreservingStateOnQueue` uses `preserveTurnAudio:true` keeps `AE 1334`/`1311-1314`; config recovery doesn't clear; rate-change reconnect triggers soft reset | Yes on turnComplete — `takeCapturedTurnPCM24k(turnId:)` removes one `AE 1081-1086`, called `VM 2045` (also capped 8/4.8MB `AE 2334-2340`) | Low bounded |
| `[AE] tapBufferPool` (`pools`, `pooledCount`) / `tapBufferPoolFallbackAllocationCount` | Yes — `clearTapBufferPool` in stopAll `1833`/teardown `1270`; `prepareTapBufferPool` new pool on startCapture `1753` | No — not touched by `clearCapturedTurnAudio` | Partial — `recoverAfterConfigurationChangeOnQueue` restarts capture → `prepareTapBufferPool` replaces pools `1678`/`1753`; route handler without engine callback leaves pool | No | Medium/hardware lead: if delivered tap format differs from `hwFormat` key, `recycleTapBuffer` guard `pooledCount < maxDspInFlight` (`1249-1255`) rejects every fallback buffer because old pool holds 12 (`1224-1226`), causing per-tap allocation (`1876-1890`); needs hardware confirmation |
| `[AE] captureConverter`, `captureTargetFormat`, `captureHighPassFilter`, `meterThrottle` | Yes — stopAll/teardown clears converter in dspQueue `1842-1846`; startCapture sets new converter/filter/throttle `1739-1747` | No — kept; capture continues with same converter/filter/throttle | Partial — config recovery startCapture creates new converter/tap/filter/throttle; sample-rate route startCapture too | No | Low/medium; converter lazily rebuilt on format mismatch `1976-1982`; high-pass filter state is continuous |
| `[AE] speechGate` state (`preRoll`, `pendingSilenceSkipSamples`, hangover/onset/gate flags) | Yes — `startCaptureOnQueue` calls `speechGate.reset()` `AE 1716`; `stopAllOnQueue` itself doesn't reset but next start does; manual stop keeps state until start | Yes — `clearCapturedTurnAudio` calls `speechGate.reset()` `AE 1138` | Partial — starts capture on config recovery `1678` → `reset` `1716`; config update only changes config not state `819` | No — `turnComplete` calls `notifyTurnCompleted` → `SG.onTurnCompleted` only sets `hasSpeechInTurn` (`AE 902-906`, `SG 187-191`), full state persists | Low/medium bounded pre-roll debt ≤400 ms (`SG 351-357`, `409-414`); no unbounded growth found |
| `[AE] echoShield` state (`quietMsAfterPlayback`, `clearedPlaybackEndedAtMs`, etc.) | Yes — `startCaptureOnQueue` `echoShield.reset()` `AE 1717`; manual `reset` via start | Yes — `clearCapturedTurnAudio` `echoShield.reset()` `AE 1139` | Partial — startCapture recovery resets `1717`; `disarmPostPlaybackGate` on fresh audio `enqueue` `2361`; config update only config `820` | No — reset not called on turnComplete; only `onTurnCompleted` speech gate, echo shield persists | Low bounded decay state |
| `[AE] ambientAnalyzer` (`smoothedSpeech/Noise`, streak, `latest`, `analysisFramePosition`, `SNAudioStreamAnalyzer`, `inFlightBuffers`) | Yes — stopAll `ambientAnalyzer.reset()` `1832`, startCapture `reset()`+`configure` `1718-1719` (`AmbientSoundAnalyzer.swift 268-285, 225-252`) | No — `clearCapturedTurnAudio` doesn't touch ambientAnalyzer | Partial — config recovery startCapture resets/configure `1678`; route handler without capture restart doesn't | No | Low/medium: tracker EMA bounded; `analysisFramePosition` Int64 grows monotonic; stream analyzer persists through soft reconnect (`AmbientSoundAnalyzer.swift 288-321`) |
| `[AE] audioMeter` (`noiseFloor`, `totalSamplesWindow`, `clippedSamplesWindow`), `playbackUnderrunCount` | Partial — startCapture resets windows & underrun `AE 1727-1729`; `noiseFloor` is **not** reset by stopAll/start (EngineState init only `329`) | No | Partial — config recovery startCapture resets windows/underrun; noiseFloor persists | No — updated per 20 ms frame `AE 2196-2204`; `freezeNoiseFloor` while shielded/playback | Low bounded noiseFloor [0.0004,0.06] (`LiveAudioMeter.swift 22-27`); not fixed by manual cycle |
| `[AE] modelResponding` + deadline work item/generation/count | Yes — `clearModelRespondingLocked` in `stopAllOnQueue` `AE 1837`; `clearCapturedTurnAudio` clears `1141`; start sync; `teardownEngineGraphOnQueue` itself does not clear it | Yes — `clearCapturedTurnAudio` clears `AE 1141`; `emitEngineStateChanged` if was responding `1146-1148` | Partial — config recovery startCapture does not clear modelResponding; rate-change reconnect triggers soft reset; `updateConfig` rebuild via teardown preserves modelResponding | Yes — `notifyTurnCompleted` clears `AE 902-906`; timeout/deadline also expires `927-1008` | Low bounded with timeout; canceled DispatchWorkItems stay queued on `modelRespondingDeadlineQueue` for ~2.5 s |
| `[AE] EngineState counters` (`modelRespondingTimeoutCount`, `ownershipHandoffCount`, `queuedRelease...`, `tapDropCount`, `tapBufferPoolFallbackAllocationCount`) | No — persist for engine lifetime; not reset manual | No | No | No | Diagnostic counters monotonic; tiny memory; tapDropCount can indicate drop stress |
| `[AE] playbackEndedAtMs` / `externalPlaybackEndedAtMs` / `forcedHoldUntilMs` / `postPlaybackGateUntilMs` | Partial — teardown resets `postPlaybackGateUntilMs=0` `AE 1308`; lanes/replay/external flags reset; timestamps/forcedHold survive teardown | Partial — `clearCapturedTurnAudio` resets echoShield internal but not these EngineState timestamps; `postPlaybackGateUntilMs` zeroed on new audio `AE 2354` | Partial — config recovery resets `postPlaybackGateUntilMs`/external flags `1628-1636`, not playbackEnded timestamps | Set by playback/barge/echo; timestamps are monotonic deadlines | Low |
| `[AE] silenceBase64Cache` | No — bounded cache clears when >8 `AE 1942-1951` | No | No | No | Low bounded 8 |
| `[AE] configChangeToken` (NotificationCenter observer on engine) + `configReconfigureWorkItem` | Yes — teardown removes observer/cancels work `AE 1271-1274`; new install on new engine `1450`/`1587-1599` | No — observer/work item survive reconnect; engine stays | Partial — recovery uses existing token if present `1665-1667`; config rebuild tears down/installs; route events schedule debounce `1601-1613` | No | Single observer; stale work canceled on reschedule; low |
| `[AE] installed input tap` | Yes — teardown removes tap `AE 1277`; start installs new `1756` | No — tap not removed on soft reconnect; `clearCapturedTurnAudio` doesn't touch tap | Partial — `recoverAfterConfigurationChangeOnQueue` removes and `startCaptureOnQueue` reinstalls `1621`, `1678`, `1697`, `1756`; route handler without engine recovery leaves tap | No | Single tap; removed before install in startCapture `1697` |
| `[VM/AR] AVAudioSession category/mode/options/preferred sample rate/IO buffer/input` | Yes — OFF `audioRoute.deactivate()` (setActive false, clears flags/tokens/rechecks `AR 596-616`); ON `ensureActive`→`apply` full profile config `AR 457-592` | No — reconnect doesn't call `audioRoute` or `ensureActive`; route may stay configured/active | Partial — `AR.handleRouteChangeNotification` refreshes snapshot and may `apply` for DualRoute/SharedAirPods/auto CarPlay (`AR 1121-1181`); `handleAudioRouteDidChange` only `syncAudioConfig`/rate reconnect `VM 485-515`; `apply` reconfigures session where triggered | No | Medium: long-lived session config; route changes on non-special profiles do not re-run profile setup; no proven accumulation |
| `[AR] route snapshot fields` (`activeProfile`, `effectiveProfile`, `activeCaptureIntent`, `isBluetoothRoute`, `isCarAudioRoute/Available`, `topology`, `outputLatencyMs`, `fallbackNotice`, `lastError`, `isSessionDesiredActive`, etc.) | Partial — `deactivate` clears desired/config/dual/shared/fallback flags `AR 596-616`, does not reset `activeProfile`/`outputLatencyMs` (refresh at 615); apply/refresh updates | No — reconnect doesn't refresh; `refreshRouteSnapshot` only route/app/notification paths (`AR 916-974`, `1077-1086`) | Yes — refresh on route changes `1121-1125`; apply may update effective/fallback/snapshot `469-592` | No | Low/medium route-state staleness |
| `[AR] sharedAirPodsRecheckTask` + generation, `micModeProbeCleanupTask`, `stopMicModeProbeHandler`, `isMicModeProbeActive` | Yes — `deactivate` calls `stopMicrophoneModeProbe()` and `cancelSharedAirPodsRechecks()` `AR 596-599`; apply also stops/cancels `470-474` | No | Partial — route handler/apply cancels or reschedules for Shared AirPods/DualRoute `470-474`, `1135-1175`, `795-849`; probe cleanup 45 s task | No | Single task each; cancel/generation guards; low |
| `[AR] activeActivityTokens` + `nextActivityTokenId`, `lastSelfApplyUptime`, `lastSelfMuteSet`, `isApplyingAutoCarSwitch`, `savedPreCarProfile`, `userOverrodeInCarSession` | Yes — deactivate clears `activeActivityTokens`/`isApplyingAutoCarSwitch`/fallback/error `AR 596-616`; `savedPreCarProfile`/user override not cleared by deactivate; apply updates lastSelfApplyUptime | No | Partial — apply updates lastSelfApply/fallback; syncAutoCar updates savedPreCar/override `AR 979-1013`; `didBecomeActive` resets probe etc | No | Low; `beginAudioActivity` has no callers in `Khuu` (grep only `AR 405-428`) |
| `[AR] 6 NotificationCenter observers` (routeChange, inputMute, interruption, mediaServicesReset, willResignActive, didBecomeActive) | No — installed once in `init` `AR 331-334`, retained in `tokenBag` `311`, `1015-1118` | No | No | No | Fixed set, no accumulation; tokenBag deinit removes |
| `[WS] State`: task/receive/ping/sleep tasks, generation, `lastOptions`, `reconnectAttempt`, `connectedAtUptime`, `lastForceReconnectUptime`, `lastSocketInputSampleRate`, `lastServerErrorMessage`, `awaitingPong`, `lastPingSent`, `inFlightSends`, `handshakePending`, `pendingFrames` | Yes — `connect` resets state `WS 224-255` and `shutdownWithoutCallbacks` `262-289` clears lastOptions/closed/flags/pending/tasks; new `openSocket` | Partial — `forceReconnect` resets task/old loops/pending/inFlight/handshake/awaitingPong/error/connectedAt/lastForceReconnect/reconnectAttempt=1 `WS 322-375`; `handleSocketFailure` resets old task/ping/awaitingPong/inFlight/pending/connectedAt and increments attempt `813-894`; `openSocket` resets task/sampleRate/handshakePending/pending/inFlight `553-566`; `reconnectNowIfWaiting` resets subset if called (no call sites) `292-315`; `didEmitFatalError` only reset in `connect`, not force/failure (closed guards prevent use) | Partial — route sample-rate mismatch calls `forceReconnect` `VM 500-507`; otherwise no WS reset | No — `runReceiveLoop`/`runPingLoop` alive between turns | Medium: `pendingFrames` audio bounded `WS 383-405` but **non-audio/control frames (`playbackProgress` 4 Hz, `playbackState`, updates) are never evicted**; `appendPendingFrameLocked` scans all pending on every audio frame `391-394`; clears on manual/soft reconnect/openSocket but not during long continuous session under backpressure — handoff inv-queues/inv-network |
| `[WS] sendCallQueue` serial DispatchQueue / in-flight transmit callbacks | No queue reset; manual disconnect bumps generation + cancels task, old completion guards generation/task `WS 452-477`; pending frames clear | Yes pending cleared on force/failure/open; generation guards stale callbacks `WS 452-477` | Partial only if forceReconnect; otherwise unchanged | No | Low; GCD queue itself drains; stale completion drops if generation changed |
| `[VM] socket disconnect/error path` (`handleSocketDisconnected`) | N/A / calls `stopLiveSession()` full reset on non-manual or manual non-speaking `VM 2306-2338` | N/A — only invoked when retry exhausted/nonretryable; full stop not soft reconnect | N/A | N/A | S3 gap: after 5 attempts client becomes idle and requires manual tap (`WS 868-880`, `VM 2332-2337`); no automatic endless recovery |
| `[NM] NetworkMonitor` (`isConnected`, `interfaceKind`, `primaryInterfaceName`, `hasReceivedInitialPath`, `lastInterfaceSignature`, `pathSequence`, `debounceTask`, callbacks) | No process-wide reset; callbacks wired once `AC 320-331` | No | Independent of route; `onInterfaceChanged`/`onBecameOnline` trigger `forceReconnect(.networkChanged)` in VM `636-649` | No | Debounce cancels prior task `NM 83-92`; single monitor; low accumulation; `forceReconnect(.networkChanged)` bypasses cooldown (`WS 339-343`) |
| `[OS] OfflineTranslationService`: `packStatus`, `speechAssetsInstalled`, `isSpeaking`, `activeUtterance`, `speakCompletion`, `pending/inFlightTranslation`, `pending/inFlightDownload`, `translationConfiguration`, `nextSlotId` | Partial — manual stop flush calls `stopSpeaking()` `VM 984` (`OS 904-916` stops synth/clears active/completion); `cancelPendingWork()` (translation/download waiters) is not called by stop/start, only Walkie/terminate (`AC 200`, `385`, `OS 316-320`) | No — soft reconnect doesn't call OS | No | No | Low/medium: pending waiters single-slot displaced on next request (`OS 264-311`, `421-452`), timeouts 25 s; offline only/not active cloud S1 |
| `[NP] NowPlayingSessionController` (`isActive`, remote command targets, `lastPublishedSnapshot`, `lastRenderedSnapshot`, `cachedArtwork`, artwork tasks/generation/queue, `lastNowPlayingInfoWriteAtMs`, feedback labels, `MPNowPlayingInfoCenter`) | Yes — stop `nowPlaying.deactivate()` `VM 1005`/`NP 135-156`; start `activate(snapshot:)` `VM 2772`/`NP 78-85` re-registers commands | No — `syncCarPlaySurfaces(immediate:true)` only `NP.update` (`VM 1760`, `2779`); `isActive`/cached artwork/commands/tasks persist | No | Partial — updated on playback state / CarPlay sync (`VM 1631-1633`, `1977`, `2019`, `2128`); deactivate only stop | Low/medium: bounded single artwork task/cache; manual cycle clears/re-registers remote targets and artwork; soft reconnect does not (relevant S2/5) |
| `[LA] LiveActivityController` (`activeActivityId`, `isStarting`, `startGeneration`, `pendingStartSnapshot`, `lastSubmittedState/At`, `pendingTrailingState`, `trailingTask`, `pendingUpdate`, `isUpdatePumpScheduled`, `heartbeatTask`, `stateObserverTask`, `commandQueueTask`, `updateGate`, `suppressedAutoRestartForSession`) | Yes — stop `liveActivity.end()` `VM 1006`/`LA 398-420`; start `start(snapshot:)` `VM 2773`/`LA 264-346` resets gate/tasks/state and requests new activity | No — only `liveActivity.update(snapshot:immediate:)` via CarPlay sync; active Activity/heartbeat/observer/command chain persist | No | Partial — updated via CarPlay sync on frames/playback; Activity updates throttled/coalesced `LA 348-396` | Low/medium bounded/coalesced single pending; manual resets Activity lifecycle, soft reconnect keeps old Activity |
| `[CarPlay] KhuuCarPlayAppBridge` (`state`, `observers`, `lastDeliveredState`, `lastDeliveredAtMs`, `trailingTask`) | Partial — stop `syncCarPlayAppBridge(snapshot:nil)` sets inactive snapshot nil `VM 1023`; start `activateCarPlaySurfaces` syncs active snapshot `VM 2774`; `turns` remains | No observer/state reset; immediate updated snapshot only `VM 1760`; `trailingTask` could still deliver latest state | No | Updated on `appendTurn` `VM 2487` and surface syncs; coalesced 150 ms (`Bridge 65-85`) | Low; observers removed on CarPlay disconnect (`SceneDelegate 107-118`) |
| `[CarPlay] KhuuCarPlaySceneDelegate` templates/last-applied caches | No (scene lifetime independent of manual cycle) | No | No | Applied on bridge deliveries when content/turns change `SceneDelegate 120-149` | Low bounded; see inv-carplay |
| `[Server] per-connection bridge/provider state`: `params`, `protocolGuard`, `activeBridge`, pending control/speaker maps, `asio`; `connectUnified` locals (`contextTracker`, `echoTracker`, `noise/echo/voice`, turn maps, `audioSequencer`, `sonioxTtsClient`, `sttSessionRef`, gathering registry/voice manager, translator state) | Yes — manual ON `ws.connect` creates new WS → new `LB.handleClientConnection` and `connectUnified`; prior store closed by `LB.closeBridge`/`ULB.cleanupAll` `LB 978-987`, `ULB 1847-1877` | Yes — soft reconnect/forceReconnect opens new WS via `openSocket` → fresh `handleClientConnection`/`connectUnified`/provider session; old cleanups run on close; only new `sessionInit` options may be stale (F1-03) | Partial — route change does **not** reconnect WS unless active input rate differs (`VM 500-507`); sample-rate change forceReconnect creates fresh server bridge; plain profile/route event keeps old server session/provider | No — auto turns share one provider/bridge; per-turn maps deleted in `emitComplete` (`ULB 926-974`), definitions 358-407; some local state is session-lifetime | **High for long continuous session**: provider socket/session + session-level state survive for entire WS lifetime until server idle 15 min/max age 90 min fatal (`LB 1006-1044`); STT/Soniox rotation differences and provider drift are cross-shard (inv-context/inv-queues) |
| `[Server] Soniox STT session` (`SonioxSttSession`) | Yes — new WS creates new STT via `connectLiveSttSession` (`ULB 1186-1215`); old closed on bridge close | Yes — new WS creates new STT | Partial — no reconnect unless rate change; `scheduleMemoryRefresh` only on config changes | No — persists across auto turns; only memory refresh/asr stall/stale recycle `SST 822-873`, `1013-1057`; no periodic max-session timer (compare Gemini Transcribe `GST 24, 613-636`) | High/lead: provider decoder/session state can live indefinitely; handoff inv-context/inv-network |
| `[Server] Gemini Translate slots` (two directional slots, rotate/idle timers, pending audio) | Yes — new WS creates new bridge/sessions (`GLT 863-870`); cleanup closes | Yes — same | Partial only if rate reconnect; otherwise existing sessions | No — sessions persist; internal `goAway`/error rebind or rotate timer `GLT 533-537`, `704-861`, `829-834` (max session); context state slot-level | Medium; provider rotation exists (`GLT 829-834`), handoff context |
| `[Server] Gemini Native session` | Yes — new WS creates new native session (`GLN 777-800`); cleanup | Yes — new WS; on server `goAway` bridge closes client WS (`GLN 712-729`), which triggers client soft reconnect | Partial rate reconnect only | No — persists across turns; `goAway` closes WS | Medium; each `goAway` produces soft reconnect with F1-02/F1-03 effects; handoff context/network |
| `[Server] Gemini Duplex session` | Yes — new WS creates new interaction/session (`GLD 1025-1040`); cleanup | Yes — new WS; bridge has its own internal `scheduleReconnect` preserving `interactionId` on provider drop (`GLD 960-1022`) | Partial rate reconnect only | No — persists across turns | Medium; internal reconnect preserves interaction while resending pending audio `GLD 947-958`; handoff context/queues |
| `[Process] AVAudioSession global + `AudioRouteController` singleton + `LiveAudioEngine` singleton + `NowPlaying`/`LiveActivity`/`NetworkMonitor`/`OfflineTranslationService` + `KhuuCarPlayAppBridge.shared` | Partial — singletons are never recreated; manual cycle resets some sub-state through the above paths (engine teardown, route deactivate, nowPlaying/liveactivity end, VM state, new WS/server) but retains turns/speaker memory/ttsCache/noiseFloor/route profile fields/offline pending | No singleton recreation; soft reconnect resets only VM/clearCapturedTurnAudio subset | No singleton recreation; route/config recovery subset | No | This is the fundamental reset diff: manual cycle is a client+server session boundary plus engine/route/CarPlay teardown; soft reconnect is only a socket/bridge boundary plus partial VM/engine gate reset |

---

## Ranked list — resources reset by manual OFF→ON but surviving soft reconnect, route change, or long continuous sessions

1. **Server bridge + provider sessions and session-scoped provider state (long continuous sessions / non-reconnecting route changes; reset on manual and on any soft reconnect/new WS).** Manual ON calls `ws.connect` → new URLSessionWebSocketTask (`WS 224-255`, `526-633`) → server `handleClientConnection`/`connectUnified` (`LB 849-864, 1383-1417`; `ULB 309-327`) creating fresh bridge, `SonioxSessionContextTracker`, `SpokenOutputEchoTracker`, turn maps, `audioSequencer`, TTS client, STT session and translator state (`ULB 345-407`, `899-975`, `1186-1215`); old bridge `close()` runs `cleanupAll` (`ULB 1847-1877`). Soft reconnect also opens a new WS (`WS 374`, `936`, `openSocket 526-633`) and thus also gets a fresh server/provider session — but continuous operation and route changes that do not change 8k/16k input rate (`VM 500-510` vs `485-515`) keep the same provider session. Server `LB 1006-1044` only terminates at idle 15 min or max age 90 min (fatal). Soniox STT has no periodic max-session rotation timer (only memory refresh/asr-stall/stale recycle `SST 822-873, 1013-1057`), unlike Gemini Transcribe's 10 min rotation (`GST 24, 613-636`); provider-long-session drift is handed to inv-context-accuracy and inv-queues-latency.
2. **Client playback lane backlog/player-node queue — F1-01/F1-02.** Reset by manual `stopAll`/teardown (`VM 983-986`; `AE 1265-1315, 1831-1848`); survives soft reconnect (`AE 1137-1149`), auto turn boundaries (`VM 2035-2129`), and route events unless an AVAudioEngine configuration recovery happens to fire (`AE 1601-1691`). Unbounded `pendingChunks`/`activeBuffers` (`AE 2401-2404, 2548-2577`); server explicitly emits faster than playback (`ULB 940-943`) and advances turns early (`SD 1006-1010`). Primary S1/S2 mechanism.
3. **`sessionOptionsSnapshot` / `recentContext` for automatic reconnect — F1-03.** Reset/rebuilt on manual ON (`VM 733`, `2621-2634`); soft reconnect from `handleSocketFailure`/watchdog uses stale cached options (`WS 336, 883-884, 929`) and seeds fresh server context (`LB 1102-1104, 1411`; `ULB 385-388`); turns do not refresh snapshot (`VM 2481-2488`). Handlers for network/interface/settings/sample-rate do call `buildSessionStartOptions` immediately before forceReconnect, so staleness is specifically on silent transport failures and watchdog reconnects.
4. **Audio engine graph, ambient analyzer, converters, tap pool, and per-engine continuous state.** Manual cycle tears down/recreates AVAudioEngine + nodes + VPIO + config observer (`AE 1265-1330, 1347-1486`), resets ambient analyzer (`1832`, `1718-1719`), tap pool (`1219-1263`), converter/highpass/throttle (`1739-1747`), audio meter windows/underrun (`1727-1729`), speech gate/echo shield (`1716-1717`). Soft reconnect only runs `clearCapturedTurnAudio` (`AE 1137-1149`), so graph, ambient analyzer, converter/highpass/tap pool and most `EngineState` fields survive; route change only partially recovers: engine config notification does in-place `recoverAfterConfigurationChangeOnQueue` (`AE 1601-1691`, flushing lanes and restarting capture) while plain route profile events without engine config change only sync config (`VM 511`). Hardware-dependent tap-pool recycling lead documented in handoff.
5. **AudioRouteController/AVAudioSession full profile configuration and route state.** Manual OFF deactivates (`VM 988-990`; `AR 596-616` setActive false, clears tokens/rechecks/flags) and manual ON re-runs `ensureActive`→`apply` (`VM 728`; `AR 457-592`), re-applying category/mode/options/preferred sample rate/IO buffer/input/polar pattern and marking configured. Soft reconnect does not touch `AudioRouteController`; route changes refresh snapshot and only `apply` for DualRoute/SharedAirPods/auto-CarPlay (`AR 1121-1181`), otherwise only `syncAudioConfig`/potential rate reconnect (`VM 485-515`). No static proof of minute-scale degradation by itself, but full reset is manual-only.
6. **NowPlaying / LiveActivity / CarPlay surface service lifecycle.** Manual cycle calls `nowPlaying.deactivate()` (`VM 1005`; cancels artwork/trailing tasks, clears caches, removes remote targets, clears NowPlayingInfo) and `liveActivity.end()` (`VM 1006`; cancels heartbeat/observer/trailing, ends Activity, resets update gate), then `activateCarPlaySurfaces()` (`VM 2767-2775`; activates both and syncs bridge). Soft reconnect only calls `syncCarPlaySurfaces(immediate:true)` (`VM 1760`), preserving `isActive`, cached artwork, remote targets, Activity/heartbeat/observer, and throttle state; route changes likewise. State is bounded/coalesced (`NP 135-156`, `LA 264-420`), so accumulation risk is low/medium; relevant to S2/CarPlay recovery parity (cross-ref inv-carplay).
7. **`gatheringSpeakers` client profile array.** Manual start resets (`VM 717`, manual `806`, clearConversation `446`); soft reconnect (`VM 1730-1761`), route change, and auto turn boundaries leave it untouched; `.gatheringSpeaker` appends unboundedly (`VM 2165-2170`). Risk: unbounded/stale profiles across long gathering session and soft reconnects; server gathering registry is per-connection (`ULB` new bridge) so speaker IDs/labels can be re-emitted/old entries remain. No proof here that server emits unbounded unique IDs in a normal long session (lead/handoff).
8. **Diagnostics counters + health/error banner.** `resetTransientDiagnostics` resets all fields/banner on manual stop/start (`VM 1021`, `703`, `1031-1068`), while soft reconnect resets only selected fields (`VM 1734-1738`, `1879-1891`) and never clears `errorMessage`/`activeHealthBanner`; route/turn boundaries only update subsets. Counters (`echoGateSuppressedMs`, `guardrailRejectCount`, `wsReconnectCount`) are monotonic; `diagnostics.isAmbientNoisy` feeds `syncAudioConfig` whisperSafe selection (`VM 1689-1692`) only dev-mode. Low functional impact, diagnostic/UI drift.
9. **VM task lifecycle extras (`finalizedHoldTask`, `checkingMeaningTurnId`, `stalePruneTask`/`streamWatchdogTask` restart, `carPlaySyncTask`, `gatheringSpeakers`) and `ws.onFrame` MainActor frame tasks.** Manual stop cancels/restarts the tracked tasks and start builds fresh options/handshake (`VM 953-981, 738-740`); soft reconnect leaves stalePrune/watchdog loops running (state reset only), doesn't clear finalized-hold/checkingMeaning, and old `Task { @MainActor handleServerFrame(frame) }` closures have no session-generation guard (`VM 1719-1722`, `1871-1872`). Risk low/medium transient stale frames on reconnect.
10. **WebSocket non-audio pending frames under backpressure.** Reset by manual disconnect (`WS 274`), soft reconnect/force/open (`WS 363, 829, 565`) and failure cleanup; survives long continuous healthy-ish sessions under backpressure. Only audio frames are bounded/evicted (`WS 383-405`); control frames (`playbackProgress` every 250 ms from `VM 2287-2303`/`2293-2299`, `playbackState` from `VM 1634-1647`, updates) are never evicted, and every audio append scans all pending frames (`WS 391-394`). Queued stale control frames also drain in FIFO ahead of newer audio (`WS 407-419`). Cross-shard inv-queues-latency/inv-network-recovery.
11. **OfflineTranslationService pending work/synthesizer state.** Manual stop flush calls `stopSpeaking()` (`VM 984`; `OS 904-916`) but not `cancelPendingWork()` (only Walkie/terminate: `AC 200, 385`, `OS 316-320`); soft reconnect/route/turn boundaries don't touch OS. Pending waiters are single-slot displaced with 25 s timeouts (`OS 264-311, 421-452`); low risk, offline/fallback only.

---

## Cross-shard handoffs

- **inv-queues-latency (`02-queues-latency.md`):** `LiveWebSocketClient.appendPendingFrameLocked` bounds only audio frames; non-audio/control frames (`playbackProgress`, `playbackState`) append forever while backpressured (`WS 383-405`, `407-420`, `422-450`), and every audio append performs an O(n) scan of `pendingFrames` (`WS 391-394`). Producer: `VM.noteLivePlaybackChunk`/`startPlaybackProgressLoop` 250 ms (`VM 2245-2303`) sends full turn text (`PlaybackProgressTracker.tick` `PP 144-231`, `updateText` `99-107`), `onPlaybackStateChanged` sends state frames (`VM 1626-1647`). Also playback lane backlog math in F1-01 (`AE 2401-2404, 2450-2577`; `ULB 899-924, 940-943`; `SD 944-1010`) overlaps your shard—please confirm queue-growth quantification and server-side pacing/drop behavior.
- **inv-audio-echo (`04-audio-echo.md`):** Tap buffer pool recycling bug in `LiveAudioEngine`: `prepareTapBufferPool` sets `pools=[key:12 buffers]` and `pooledCount=12` (`AE 1219-1228`); if the delivered tap format/frames differ from `inputNode.outputFormat(forBus:0)` sampled before start (comment `AE 1872-1875` explicitly expects this after VPIO/route renegotiation), `acquireTapBuffer` misses and allocates off-pool (`1876-1890`), but `recycleTapBuffer` rejects because `pooledCount < maxDspInFlight` is false (`1249-1255`), so every callback allocates a fresh `AVAudioPCMBuffer` (≈50 Hz at 20 ms) until a full restart/clear. Manual `stopAll`/startCapture clears and rebuilds pool (`1832-1833, 1753`); soft reconnect does not (`1137-1149`). Needs device confirmation of actual delivered format mismatch and drop/jitter impact; also long-lived VPIO graph recovery (`AE 1587-1691`) and repair of `tearDownEngineGraph`/`rebuildEnginePreservingState` reset paths are in your shard.
- **inv-context-accuracy (`03-context-accuracy.md`) / inv-queues-latency:** Server provider session lifetime and rotation. A new client WS (manual cycle and soft reconnect) creates a fresh `connectUnifiedLiveBridge` + fresh STT/TTS/translator/provider sessions (`LB 849-864, 1383-1417`; `ULB 309-327, 1137-1215`); continuous operation and non-rate route changes keep the same provider session. `SonioxSttSession` has memory refresh/asr-stall/stale recycle (`SST 822-873, 1013-1057`) but no periodic max-session timer comparable to `GST 24, 613-636` (`GEMINI_TRANSCRIBE_MAX_SESSION_MS = 10 * 60 * 1000`, `armSessionRotationTimer` `613-624`, `rotateSession` `668-707`). `GeminiLiveTranslate` rotates on max session (`GLT 829-834, 704-861`); `GeminiLiveNative` closes WS on `goAway` (`GLN 712-729`) causing client soft reconnect (F1-02/F1-03); `GeminiLiveDuplex` internally reconnects with same `interactionId` (`GLD 960-1022`). Also `SonioxSessionContextTracker` bounded 8 (`backend/src/utils/sonioxLiveLogic.ts 3424-3474`) and echoed user maps are pruned per turn (`ULB 926-975, 1847-1877`), so please assess provider-side prompt/context accumulation/rotation with these boundaries.
- **inv-network-recovery (`06-network-recovery.md`):** (a) `LiveWebSocketClient.reconnectNowIfWaiting` has zero production call sites (`WS 292-315`; only protocol declaration `103` and test fake `ConversationViewModelTests.swift:152`), while `AppContainer.handleSceneDidBecomeActive` calls only `walkieVM.reconnectNowIfNeeded()` (`AC 256-272`) and never reconnects/wakes live WS on foreground; (b) forceReconnect `.networkChanged` bypasses 1.5 s cooldown (`WS 339-343`), NetworkMonitor debounces 350 ms but emits interface-change on any interface signature/primary change (`NM 94-115`), so flapping VPN/interface changes repeatedly wipe turn state via `onReconnecting` (`VM 1730-1761`) and create fresh server sessions; (c) max retry 5 then `onDisconnected` → `handleSocketDisconnected` set error + `stopLiveSession()` idle (`WS 868-880`, `VM 2306-2338`), requiring manual tap; (d) stale MainActor frame tasks have no session generation check (`VM 1719-1722, 1871-1872`); `WS.runReceiveLoop` passes generation-guarded frames to `callback?(frame)` (`WS 685-707`) but VM wraps each in an untracked `Task` with only `liveMode != nil && liveState != .idle` guard (`VM 1871-1872`), so frames queued before reconnect/error can mutate the new session; (e) `forceReconnect`/`handleSocketFailure` reset state details in matrix rows above.
- **inv-context-accuracy / inv-ui-lifecycle (`03`, `07`):** `ConversationViewModel.gatheringSpeakers` is an unbounded client array appended per `.gatheringSpeaker` and cleared only manual start/manual turn/clearConversation, not soft reconnect/route/turn (`VM 465-481, 716-717, 805-806, 2165-2170`); server GatheringSpeakerRegistry is per-connection (`ULB 1424-1490`, new per bridge at `309-327`), so client profiles from prior session can linger. Verify whether server can emit unbounded unique speaker IDs in a long gathering session and whether UI/CarPlay consumes stale entries.
- **inv-carplay (`05-carplay.md`):** Manual cycle does `nowPlaying.deactivate()`/`liveActivity.end()` and restarts both (`VM 1005-1006, 2767-2775`; `NP 135-156`, `LA 264-420`), while soft reconnect/route/continuous only call `syncCarPlaySurfaces(immediate:)` / `update(snapshot:)` (`VM 1760, 1909, 2777-2806`). No static growth found in these controllers (tasks/caches bounded/coalesced), but S2 sluggishness reset parity is worth cross-checking with your CarPlay template rebuild analysis and `NowPlayingCardRenderer` cost.
- **inv-ui-lifecycle (`07-ui-lifecycle.md`):** Unbounded per-frame MainActor Task hops (`ws.onFrame` `VM 1719-1722`; capture UI `VM 1829`) and diagnostics counters (`echoGateSuppressedMs += 20` `VM 1844`, `guardrailRejectCount` `VM 2139`/`1155`, `wsReconnectCount` `VM 1738`) are not reset on soft reconnect; `turns` capped 50 but CarPlay/history UI cost varies; `streamWatchdogTask`/`stalePruneTask` continue across reconnect. Also `activeHealthBanner`/`errorMessage` survive soft reconnect (`VM 1730-1761, 1879-1922`).

---

## Leads not meeting the evidence bar

1. **`LiveAudioEngine` tap-buffer-pool format mismatch causing per-callback off-pool allocations** (`AE 1219-1263`, `1872-1890`). Static code condition is clear (`recycleTapBuffer` rejects when `pooledCount==12` from an old format key), but proving it is triggered in production requires a device/route observation that `inputBuffer.format` differs from `inputNode.outputFormat(forBus:0)` at tap install and that `tapDropCount`/CPU/memory pressure actually worsens over minutes (allocation is immediately freed, so memory should stay flat). Missing proof: device-side captured buffer format vs prepared `hwFormat` and `tapDropCount`/`tapBufferPoolFallbackAllocationCount` deltas over a long session. Handed to inv-audio-echo.
2. **`runtimeEchoLeak` half-duplex latch persisting for the rest of a long session** (`VM 2146-2154`, `2711-2721`; server trigger `ULB 1350-1409`). Code path is proven and reset by manual/route/reconnect, but it is an intentional safety response to detected acoustic echo oscillation; treating it as a degradation finding requires proof that it triggers in normal use (not just actual speaker feedback) and that the half-duplex gate materially worsens accuracy/speed without the server aborting turns. Missing proof: reproducible normal-usage trigger and measured pre/post cycle behavior. (Not called a finding.)
3. **WebSocket control-frame pending queue growth under backpressure** (`WS 383-405, 407-420, 422-450`; producers `VM 2245-2303`, `1626-1647`). Meets code-level evidence of unbounded control queue and O(n) scan, but requires sustained socket backpressure to grow; no evidence of how often `URLSessionWebSocketTask.send` callbacks stall in real networks and it is explicitly assigned to inv-queues-latency/inv-network-recovery. Handoff rather than duplicate finding.
4. **Server-side Soniox STT/provider long-session degradation** (`LB 849-864, 1006-1044`; `SST 822-873, 1013-1057`; `ULB 309-327, 1137-1215`; no max-session rotation timer in `SonioxSttSession`). Reset boundary (new WS/fresh provider session) is proven; whether a single long-lived Soniox/TTS/translator session actually accumulates harmful state over minutes (vs provider-managed) is not established from client code and belongs to inv-context-accuracy/inv-queues-latency. Missing proof: server/provider-side state deltas and measured latency/quality drift across a long single connection vs cycling.
5. **`gatheringSpeakers` unbounded client array** (`VM 2165-2170`, reset only `446, 717, 806`). Unbounded append and reset gap are proven, but no evidence yet that server emits a continuously growing set of distinct speaker IDs in a realistic long gathering session (`GatheringSpeakerRegistry`/Soniox diarization may reuse bounded speaker IDs). Missing proof: server emitted-profile count over a long continuous gathering session/soft reconnect.
6. **Scene foreground does not call `LiveWS.reconnectNowIfWaiting`** (`WS 292-315`; `AC 256-272`; only Walkie reconnect at `262`; `reconnectNowIfWaiting` has no call sites). This is a confirmed S3 recovery omission (a half-open/paused live socket during background is left to the watchdog/next response path), but it is a recovery latency/correctness issue rather than slow continuous degradation; listed for inv-network-recovery rather than called an F finding here.
7. **`LiveSpeechGate.pendingSilenceSkipSamples` debt** (`SG 110-117`, `351-357`, `409-414`, reset on `onShielded` `172-185`/`reset` `157-170`). Debt appears bounded by max pre-roll (~400 ms) because only frames sent as silence add debt and skipped frames are marked `sentAsSilence=false`; no minute-scale unbounded growth proven. Handoff to inv-queues-latency if they find a scenario where debt monotonic without shield/turn resets.
8. **Long-lived `AmbientSoundAnalyzer` stream across soft reconnect / `analysisFramePosition` monotonic** (`AE 1137-1149`, `AmbientSoundAnalyzer.swift 225-321`). State survives soft reconnect (reset on manual/route recovery), but tracker is an EMA with fixed decay/hysteresis and `analysisFramePosition` is Int64 frame position with no per-frame allocation from it; no proven degradation. Handoff/observation only.
