# 04 — Audio / AVAudioEngine / Echo / Playback Backlog Audit (`inv-audio-echo`)

**Scope:** `Khuu/Audio/*`, `Khuu/Features/Session/ConversationViewModel.swift` audio paths, `Khuu/Protocol/OfflineTranslationService.swift` audio hooks, `Khuu/App/{AppContainer,KhuuApp,Info.plist}`, `Packages/KhuuCore/Sources/KhuuCore/Core/{AdaptiveEchoShield,LiveSpeechGate,PCMCodec,KhuuModels}.swift`, `Packages/KhuuCore/Sources/KhuuCore/Reducers/LiveAudioMeter.swift`, and supporting server/web references where needed to prove frame arrival rates or burst delivery.

**Method / limits:** Read-only static source audit of `main @ bb5e96b` (branch `audit/degradation-swarm`). Linux host: no Xcode/iOS SDK/simulator/audio hardware/CarPlay. No builds/tests/runtime repros. Every `file:line` below was checked with `nl -ba`; snippets are verbatim. Confidence is `High` or `Medium` only. Hardware-dependent effects (actual AEC residual, exact `AVAudioSession` sample-rate reports, duplicate OS notifications) are stated explicitly as conditions and, where proof is missing, moved to **Leads not meeting evidence bar**.

---

## Summary table — confirmed findings

| ID | Confidence | Symptoms | Primary file:line | One-line mechanism |
|---|---|---|---|---|
| F4-01 | High | S1-Live, S2-CarPlay, S3-Network | `Khuu/Audio/LiveAudioEngine.swift:2401-2417` + `:2471-2576` | Live TTS lane queue has no playback-lead bound, drop, catch-up or turn-complete flush; server multi-turn bursts (`sonioxDuplexLogic.ts:912-914,1040-1044`) are scheduled in full, and the echo shield gates the mic with silence for the whole accumulated playback lead. |
| F4-02 | High | S3-Network, S1-Live, S2-CarPlay | `Khuu/Audio/LiveAudioEngine.swift:1135-1149` + `Khuu/Features/Session/ConversationViewModel.swift:1730-1754` | Soft reconnect clears turn/captured-TTS state but does not stop/flush playback lanes or replay; old-session TTS keeps draining while the new server session reuses turn IDs from 1 (overlaps F6-04). |
| F4-03 | Medium | S1-Live, S2-CarPlay | `Khuu/Features/Session/ConversationViewModel.swift:927-936,2022-2029` + `Khuu/Audio/LiveAudioEngine.swift:2342-2361` | Client barge-in/cancel has no cancelled-turn latch or session/turn tag; in-flight `.audio` chunks after a flush are re-enqueued, re-latch `modelResponding`, clear the post-playback gate and resume stale TTS. |
| F4-04 | Medium | S1-Live | `Khuu/Audio/LiveAudioEngine.swift:2117-2130` + `LiveAudioMeter.swift:12-33` | Manual mode calls the noise-floor meter without `isSpeech`, so manual speech raises `audioMeter.noiseFloor` toward speech RMS (≤0.06); `startCaptureOnQueue` never resets it, permanently raising Auto Live speech-gate thresholds and poisoning ambient-noise tracking. |
| F4-05 | Medium | S1-Live, S2-CarPlay | `Khuu/Features/Session/ConversationViewModel.swift:2711-2721` + `AdaptiveEchoShield.swift:98-108,182-196` | Full-duplex is enabled for Soniox Auto Live from the VPIO-enabled flag alone; during live speaker playback the client echo shield ignores `modelResponding`/active lanes entirely on built-in speaker routes, and the server `echo_leak` latch is cleared by any route notification (`ConversationViewModel.swift:485-489`). |
| F4-06 | High | None direct; S1/S2 echo-mitigation & route state | `Khuu/Audio/AudioRouteController.swift:656-703,713-725,469-470` | `presentSystemMicrophoneModes` captures `expectedGen`, then `ensureActive → apply → stopMicrophoneModeProbe` increments the generation; the post-probe guard always fails when activation was needed, so the picker never opens and the session activated for the probe is never deactivated. |
| F4-07 | Medium | S1-Live, S2-CarPlay (conditional: Shared AirPods selected, no stereo headphones) | `Khuu/Audio/AudioRouteController.swift:458-466,548-571,829-836` | After Shared AirPods falls back to tabletop speakerphone, `isSharedAirPodsSessionConfigured=false` while `effectiveProfile=.tabletopSpeakerphone`; every `ensureActive(.sharedAirPods)` re-runs `apply`, deactivates/reactivates `AVAudioSession`, then after the cumulative ~4.0 s recheck window (delays 200+400+700+1100+1600 ms) reconfigures to tabletop again, restarting capture/playback graph twice. |

F4-06 and F4-07 are real code defects found in scope but are not by themselves monotonic multi-minute degradation chains; they are marked here rather than omitted. Primary degradation findings are F4-01..F4-05.

---

## Detailed findings

### F4-01 — Unbounded live playback lane backlog; no cap/drop/flush, server turn burst scheduled in full, mic echo-shielded while backlogged

**Confidence:** High
**Symptoms:** S1-Live, S2-CarPlay, S3-Network

**Evidence — `Khuu/Audio/LiveAudioEngine.swift:2401-2417`:**
```swift
            var lane = self.laneState(in: &state, for: targetKind)
            lane.pendingChunks.append(rawPCM16)
            lane.pendingSamples += samplesAdded
            self.setLaneState(lane, in: &state, for: targetKind)

            let cushion = state.config.playbackFirstBurstCushionMs
            if lane.turnActive {
                return (true, cushion)
            }
            let minSamples = Int(round((cushion / 1000.0) * 24_000.0))
            return (lane.pendingSamples >= max(480, minSamples), cushion)
        }

        if shouldFlushNow {
            flushWorkItem(for: targetKind)?.cancel()
            setFlushWorkItem(nil, for: targetKind)
            schedulePendingLaneBuffersOnQueue(kind: targetKind)
```

**Evidence — `Khuu/Audio/LiveAudioEngine.swift:282-305` (lane state has no byte/lead/backlog bound):**
```swift
    private struct PlaybackLaneState {
        var generation: UInt64 = 0
        var pendingChunks: [Data] = []
        var pendingSamples: Int = 0
        var oddByteRemainder: UInt8? = nil
        var turnActive: Bool = false
        var rampSamplesApplied: Int = 0
        var activeBuffers: Int = 0
        var drainToken: UInt64 = 0
```
```swift
        var isActive: Bool {
            activeBuffers > 0 || !pendingChunks.isEmpty || turnActive
        }
```

**Evidence — `Khuu/Audio/LiveAudioEngine.swift:2471-2475,2576`:**
```swift
            for chunk in lane.pendingChunks {
                combined.append(chunk)
            }
            lane.pendingChunks.removeAll(keepingCapacity: true)
            lane.pendingSamples = 0
```
```swift
        player.scheduleBuffer(buffer, completionCallbackType: .dataPlayedBack) { [weak self] _ in
```

**Evidence — `Khuu/Features/Session/ConversationViewModel.swift:2022-2029` (every `.audio` frame is accepted, no backlog/lead check):**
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

**Evidence — `Khuu/Features/Session/ConversationViewModel.swift:2035-2045` (turnComplete does not flush/drop backlog):**
```swift
        case .turnComplete(
            let empty, let turnId, let sourceLang, let targetLang, _,
            let avgConf, let spans, _, let spkId, let spkLabel, let spkColor, let spkVoice, let telemetry,
            let turnSeq, let segmentId
        ):
            lastTurnCommitMonotonicMs = nil
            playbackProgressTracker.markStreamCompleted(turnId: turnId)
            audioEngine.notifyTurnCompleted()
            volatileDebounceTask?.cancel()
            volatileDebounceTask = nil
            let capturedPcm = audioEngine.takeCapturedTurnPCM24k(turnId: turnId)
```

**Evidence — `Khuu/Features/Session/ConversationViewModel.swift:2131-2136` (only server barge-in flush path is dev-gated; default off):**
```swift
        case .bargeIn(let turnId, _, _):
            guard devSettings.server.bargeInEnabled == true else { return }
            audioEngine.flushLivePlayback()
            audioEngine.setForcedHold(ms: 150)
            turnBuffer.interruptTurn(turnId)
            activeTurns = turnBuffer.getActiveTurns()
```
Defaults: `Packages/KhuuCore/Sources/KhuuCore/Core/KhuuModels.swift:1155-1159` (`DevSettingsState.enabled = false`, `server: ServerDevConfig()`; `bargeInEnabled` is `Bool?` nil at `:1138-1139`); server default `bargeInEnabled: false` at `backend/src/utils/devSettings.ts:213`.

**Evidence — playback lane buffers are gated as audible and the microphone is replaced by silence (`Khuu/Audio/LiveAudioEngine.swift:2049-2056,2208-2237`):**
```swift
                let speakerAudibleBuffers = max(
                    state.speakerLane.activeBuffers + state.bothLane.activeBuffers,
                    (state.speakerLane.isActive || state.bothLane.isActive) ? 1 : 0
                )
```
```swift
            if shieldDecision.shielded {
                speechGate.onShielded()
                ...
                emitCaptureFrame(
                    CaptureFrameEvent(
                        framesBase64: [silence],
                        ...
                        gateOpen: false,
                        shielded: true,
                        shieldReason: shieldDecision.reason,
                        ...
                    ),
                    generation: generation
                )
                continue
            }
```

**Supporting burst source — `backend/src/utils/sonioxDuplexLogic.ts:912-914,1034-1044` (queued overlapping turns are released in one tight loop, no pacing):**
```ts
const MAX_QUEUED_CHUNKS_PER_TURN = 4000;
const MAX_QUEUED_SPOKEN_TURNS = 6;
const MAX_TOTAL_QUEUED_SPOKEN_CHUNKS = 400;
```
```ts
        const entry = this.queued.get(nextId)!;
        this.queued.delete(nextId);
        this.queuedChunkCount = Math.max(
          0,
          this.queuedChunkCount - entry.chunks.length
        );
        this.current = nextId;
        for (const chunk of entry.chunks) {
          if (this.current !== nextId) break;
          this.callbacks.emitAudio(nextId, chunk);
        }
```
Chunk coalescing floor is 100 ms / 4,800 bytes (`backend/server/sonioxTtsClient.ts:21-27`).

**Web parity contrast — `backend/src/hooks/audio/useLiveVoiceSession.ts:359,1314-1320`:** the web client explicitly drops scheduling above a 4.0 s playback lead:
```ts
const MAX_LIVE_PLAYBACK_BACKLOG_SEC = 4.0;
```
```ts
      if (
        activeLiveSourcesRef.current.size > 0 &&
        nextStartTimeRef.current - ctx.currentTime >=
          MAX_LIVE_PLAYBACK_BACKLOG_SEC
      ) {
        return;
      }
```
No equivalent cap exists in `LiveAudioEngine.swift`.

**Mechanism (step-by-step):**
1. Each server `.audio` frame is pushed onto `audioQueue` (`enqueueLivePCM24k` → `enqueueLivePCM24kOnQueue`); while a lane is `turnActive`, `enqueueLivePCM24kOnQueue` returns `shouldFlushNow=true` and immediately calls `schedulePendingLaneBuffersOnQueue`. That extracts **all** pending chunks into one `AVAudioPCMBuffer` and calls `player.scheduleBuffer` (`:2576`) without looking at already-scheduled playback duration (`activeBuffers` or per-lane scheduled samples) and without dropping/replacing/trimming anything.
2. `PlaybackLaneState` has only `pendingChunks: [Data]` and `activeBuffers: Int`, both unbounded. `turnComplete` only calls `notifyTurnCompleted()` (clears `modelResponding`; `:2042`), never flushes or bounds the lane. `.bargeIn` flush is gated on local dev settings (`:2132`) whose default is disabled/off; server default is also `false`.
3. Server-side `SpokenAudioTurnSequencer` buffers overlapping turns up to `MAX_TOTAL_QUEUED_SPOKEN_CHUNKS = 400` chunks (minimum 100 ms each = **≈40 s of audio**, `MAX_QUEUED_SPOKEN_TURNS = 6`, `MAX_QUEUED_CHUNKS_PER_TURN = 4000`) and when the current turn completes, `advance()` emits every queued chunk in a synchronous `for` loop (`:1041-1044`). Each emitted chunk becomes a WebSocket `.audio` frame; the client enqueues all of them on `AVAudioPlayerNode` in arrival order.
4. `AVAudioPlayerNode` serial playback drains at 1× real time, while arrival delivers ≥40 s in one burst. Let arrival audio duration in a window be `A` and wall-clock elapsed be `T`; playback lead grows as `L += A − T` whenever `A > T`. With a 40 s burst, `L ≈ 40 s`; if TTS generation itself runs faster than real time (e.g. 2×), each minute of talk adds another ~60 s of lead (`(2−1)×60 s`). Nothing in the Swift engine trims or drops chunks at the 4 s lead the web client enforces.
5. While `L > 0`, `speakerLane.isActive` is true (`activeBuffers > 0` or pending chunks), so `speakerAudibleBuffers ≥ 1`; half-duplex `AdaptiveEchoShield.evaluate` returns `shielded=true, reason=.activePlayback`, and `processQueuedCaptureFramesOnDspQueue` sends cached **silence** frames instead of mic audio (`:2208-2237`). Every 20 ms of backlog is 20 ms in which user speech is replaced by silence to the server, so STT loses live speech; when playback finally drains, translations are tens of seconds late, captions and audio are desynchronised, and newly arriving turns queue behind stale ones.
6. `AudioEngine` resets nothing per turn; only `stopAll` → `teardownEngineGraphOnQueue` resets `speakerLane/earbudLane/bothLane` (`:1303-1305`). That is exactly the manual OFF→ON cycle; a long-running live session never clears the lead.

**Why it gets worse over minutes rather than failing immediately:** the first few normal turns fit inside the 110 ms first-burst cushion and play fine. Lead accumulates because each burst/long turn adds `A − T`; playback is serial with no refund of lag. Overlapping speech/turns, slower network recovery, and TTS bursts make `A > T` repeatedly; the echo shield then gates the microphone for the whole accumulated lead, inducing more repetition/overlap, which adds more queued turns. `activeBuffers` and `pendingChunks` grow monotonically until the session is recycled.

**Minimal root-cause fix sketch:** track per-lane playback lead (scheduled samples / deadline) and enforce a hard cap before append/schedule (align with web `MAX_LIVE_PLAYBACK_BACKLOG_SEC = 4.0`): drop stale incoming chunks or trim the oldest queued chunks while preserving the newest; bound `pendingChunks` bytes; flush/reset lanes on `turnComplete` when lead exceeds the cap or when a new turn preempts an old one; expose lead in diagnostics. Server-side pacing (or bounded emission per tick in `SpokenAudioTurnSequencer.advance`) should also be considered.

---

### F4-02 — Soft reconnect keeps old-session playback lanes/replay running; stale TTS overlaps new session turn IDs (overlaps F6-04)

**Confidence:** High
**Symptoms:** S3-Network, S1-Live, S2-CarPlay

**Evidence — `Khuu/Audio/LiveAudioEngine.swift:1135-1149`:**
```swift
    /// Drops cached captured TTS PCM keyed by server turnId (called on reconnect where
    /// the new server session reuses low turn ids).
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

**Evidence — `Khuu/Features/Session/ConversationViewModel.swift:1730-1754`:**
```swift
        ws.onReconnecting = { [weak self] attempt in
            Task { @MainActor [weak self] in
                guard let self, self.isAutoLiveActive else { return }
                updateLiveState(.reconnecting)
                ...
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

**Evidence — lanes have no turn/session identity and keep draining (`Khuu/Audio/LiveAudioEngine.swift:2401-2404,2576,2851-2869`):**
```swift
            var lane = self.laneState(in: &state, for: targetKind)
            lane.pendingChunks.append(rawPCM16)
            lane.pendingSamples += samplesAdded
            self.setLaneState(lane, in: &state, for: targetKind)
```
`clearCapturedTurnAudio()` never calls `speakerPlayerNode/earbudPlayerNode/bothPlayerNode/replayPlayerNode.stop()`, never calls `resetForFlush()` on lanes, never bumps `replayGeneration`, and never clears `pendingReplayCompletion` / `isExternalPlaying`. The only lane reset paths are `flushLivePlayback` / `stopAll` / recovery (`:2867-2869`, `:1303-1305`).

**Web parity contrast — `backend/src/hooks/audio/useLiveVoiceSession.ts:3989-3997`:**
```ts
        if (isReconnect) {
          const reconnectNow = Date.now();
          reconnectingFlagRef.current = true;
          // The replacement server session has no echo-tracking entries for audio still
          // playing from the old session, so stop it and start the new socket clean.
          stopAllLiveOutputAudio(0);
          echoShieldRef.current.reset();
          forcedHoldUntilRef.current = 0;
          livePlaybackEndedAtRef.current = 0;
```

**Mechanism (step-by-step):**
1. `LiveWebSocketClient.handleSocketFailure` (auto retry path, `Khuu/Protocol/LiveWebSocketClient.swift:896-905`) fires `onReconnecting` while `liveMode` stays `"auto"`. VM resets `turnBuffer`, `activeTurns`, `playbackProgressTracker`, `handshakeBuffer`, and calls `audioEngine.clearCapturedTurnAudio()`.
2. The engine clears only `capturedTurnPCM24k`/`capturedTurnOrder`, `modelResponding`, and resets `speechGate`/`echoShield`; it does **not** flush `speakerLane`/`earbudLane`/`bothLane` `pendingChunks` or timed-out scheduled buffers, and does not stop `speakerPlayerNode`/`earbudPlayerNode`/`bothPlayerNode`/`replayPlayerNode`. If an offline/WAV replay is active, `state.isExternalPlaying` also stays true.
3. Old-session TTS continues playing at real time. When the new socket receives `ready` (new bridge restarts turn IDs at 1) and begins emitting `.audio` for turn 1, `enqueueLivePCM24kOnQueue` appends new chunks to the same lanes behind old-session audio (or merges them into the same turnActive burst). New session audio is therefore played after stale audio from the discarded bridge; if old audio was a long F4-01 backlog, that delay can be tens of seconds.
4. While old/new lane audio is draining, the echo shield sees active playback and converts the new session's mic frames to silence; new utterances immediately after reconnect are lost/masked. `playbackProgressTracker` was reset while the speaker is still rendering old audio, so progress/`playbackState` frames sent to the new socket describe a different audio stream than what is actually audible.
5. Old `capturedTurnPCM24k` was also discarded, so if the user taps Replay for an old caption, new fetch/TTS is required; conversely stale lane PCM cannot be attributed to a turn for cancellation. Repeated reconnect cycles during poor network can repeatedly orphan another stretch of queued TTS.

**Why it gets worse over minutes / after reconnect:** soft reconnects happen most during network jitter while TTS is streaming (the exact moment lanes have queued audio); every reconnect adds orphaned old-session audio ahead of fresh speech and extends the echo-shield silence window. The resumed bridge is healthy but perceived live translation is stale/slow and missing speech; only a full stop (`stopLiveSession` → `audioEngine.stopAll()`) resets lanes.

**Minimal root-cause fix sketch:** make `onReconnecting` call `audioEngine.flushLivePlayback()` (or a dedicated `resetPlaybackForReconnect()` that stops all player nodes, clears lanes/replay generation/pendingReplayCompletion/isExternalPlaying, emits `PlaybackStateEvent(isPlaying:false)`, and resets `modelResponding`), before resetting `playbackProgressTracker`; alternatively tag queued PCM/scheduled buffers with socket session generation and drop mismatched chunks in `enqueueLivePCM24kOnQueue`. Add a regression test using the engine test seam.

---

### F4-03 — Barge-in/cancel is not latched client-side; late cancelled-turn `.audio` frames re-enqueue stale TTS and disarm the post-playback gate

**Confidence:** Medium (in-flight frame count is RTT-dependent; code path is deterministic)
**Symptoms:** S1-Live, S2-CarPlay

**Evidence — `Khuu/Features/Session/ConversationViewModel.swift:927-936`:**
```swift
    public func interruptLivePlayback() {
        audioEngine.flushLivePlayback()
        stopReplay()
        haptics?.play(.bargeInInterrupt)
        if isAutoLiveActive {
            ws.send(.cancelPlayback(turnId: nil))
            updateLiveState(isMicMuted ? .muted : .listening)
            syncCarPlaySurfaces(immediate: true)
        }
    }
```

**Evidence — `Khuu/Features/Session/ConversationViewModel.swift:2022-2029` (only `isInterrupted`, an AVAudioSession-interruption flag, gates audio):**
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

**Evidence — `Khuu/Features/Session/ConversationViewModel.swift:2131-2136`:** `.bargeIn` also only calls `flushLivePlayback()` + `setForcedHold(ms:150)`; it does not record cancelled turn IDs.

**Evidence — `Khuu/Audio/LiveAudioEngine.swift:2342-2361` (arrival mid-barge completes the fade, clears the post-playback gate, disarms the echo shield, and enqueues):**
```swift
    private func enqueueLivePCM24kOnQueue(_ rawPCM16: Data, turnId: Int, bus: AudioOutputBus) {
        // Complete any in-flight barge-in fade before accepting fresh TTS audio so stale
        // playback cannot be stopped after the new turn has been scheduled.
        if pendingBargeFlushWorkItem != nil || pendingBargeFlushMixer != nil {
            finishPendingBargeFlushOnQueue()
        }
        // Fresh TTS audio arrives: immediately disarm any stale post-playback echo deadline
        // under the same lock that guards the playback ring/lane buffers. Also refresh the
        // model-responding deadline so streaming audio keeps the lane alive.
        let nowMs = currentMonotonicNowMs()
        let playbackEndedAtMs = stateLock.withLockUnchecked { state -> Double in
            let ended = state.playbackEndedAtMs
            state.postPlaybackGateUntilMs = 0
            if state.modelResponding {
                state.modelRespondingAtMs = nowMs
                state.modelRespondingDeadlineMs = nowMs + self.modelRespondingTimeoutMs
            }
            return ended
        }
        echoShield.disarmPostPlaybackGate(playbackEndedAtMs: playbackEndedAtMs)
```
Also `performLivePlaybackFlushStopOnQueue` sets the protection that this clears (`Khuu/Audio/LiveAudioEngine.swift:2870-2879`):
```swift
            _ = self.clearModelRespondingLocked(&state)
            if speakerWasActive {
                state.playbackEndedAtMs = nowMs + Double(state.config.hardwareTailMs)
                if !state.config.fullDuplex {
                    let gateMs = max(0, min(800, state.config.echoPostPlaybackGateMs))
                    if gateMs > 0 {
                        state.postPlaybackGateUntilMs = nowMs + gateMs
                    }
                }
            }
```

**Web parity contrast — `backend/src/hooks/audio/useLiveVoiceSession.ts:1937-1980`** maintains `cancelledPlaybackTurnIdsRef`, adds the active turn before flushing, and later drops matching `.audio` frames (`:4961-4964`):
```ts
    const cancelledTurnId = activePlaybackTurnIdRef.current;
    if (cancelledTurnId !== null) {
      cancelledPlaybackTurnIdsRef.current.add(cancelledTurnId);
    }
```
```ts
              if (
                voiceOutputMutedRef.current ||
                cancelledPlaybackTurnIdsRef.current.has(msgTurnId)
              ) {
                ...
                return;
              }
```
No equivalent cancelled-turn set exists on the Swift path (`ConversationViewModel` fields `:62-106`; `LiveAudioEngine.PlaybackLaneState` has no turn ID).

**Mechanism (step-by-step):**
1. User barge-in (UI/NowPlaying `interruptLivePlayback`, or `.bargeIn` when dev-enabled) calls `flushLivePlayback()`, which enqueues a stop on `audioQueue` and resets lanes, and sends `.cancelPlayback` over the WebSocket. Server processing is asynchronous; any `.audio` frames already written to TCP before the server reads `cancelPlayback` are still delivered in order after the client's local flush.
2. The VM `.audio` handler has no per-turn cancellation latch (only `isInterrupted`, set only by `AVAudioSession` interruption in `handleAudioInterruption`, `:534`). A late frame for the cancelled turn calls `setModelResponding(true)` and `enqueueLivePCM24k`.
3. In `enqueueLivePCM24kOnQueue`, the late frame first finishes any in-flight barge fade (`finishPendingBargeFlushOnQueue`), clears `postPlaybackGateUntilMs`, calls `echoShield.disarmPostPlaybackGate`, appends to the lane and schedules playback again. The flush is undone by stale frames; the cancelled turn's audio resumes after the user has already started speaking.
4. Because modelResponding is re-latched and lanes active, half-duplex echo shield gates the mic again, masking the barge-in user's speech; the new utterance's TTS queues behind stale cancelled-turn audio (compounding F4-01). If server queued overlapping turns (F4-01) or TTS streams rapidly, the number of post-flush in-flight chunks can be significant.
5. Each barge-in repeats this race; stale audio and echo-shield silence windows accumulate with overlapping turns, making live turn-taking feel progressively more lagged/confused until stop.

**Why it gets worse over minutes rather than failing immediately:** healthy first barge-ins have small RTT in-flight tails and are barely noticeable; as turn overlap/TTS bursts grow (F4-01), each cancel has more queued upstream audio and more chunks in flight, so more stale audio survives the flush and each survives as a new playback burst plus modelResponding window. Repeated barge-ins stack these tails, and mic gating during them drops user speech.

**Minimal root-cause fix sketch:** add a bounded cancelled-turn set / generation in VM and engine: on `interruptLivePlayback`/`.bargeIn` latch the active playback turn ID(s) (and unkeyed 0 only if that turn is still streaming), drop `.audio` and `.outputTranscript` for latched IDs until a new turn/complete clears them (mirroring web); tag `enqueueLivePCM24k` with turn/session epoch and ignore chunks for cancelled epochs; do not disarm `postPlaybackGateUntilMs` for a stale/cancelled turn. Ensure server `onCancelPlayback` is sent with targeted turn ID where known.

---

### F4-04 — Manual mode raises and persists the adaptive noise floor (missing `isSpeech`), poisoning Auto Live speech-gate thresholds and ambient-noise state

**Confidence:** Medium (arithmetic/code path deterministic; perceptual impact depends on speech RMS and SoundAnalysis VAD availability)
**Symptoms:** S1-Live

**Evidence — `Khuu/Audio/LiveAudioEngine.swift:2117-2130` (manual branch calls meter with default `isSpeech=false`):**
```swift
            if config.turnMode == "manual" {
                let (updatedFloor, clippingRatio) = stateLock.withLockUnchecked { state -> (Double, Double) in
                    let meter = state.audioMeter.update(
                        frameRms: frameRms,
                        sampleCount: frame.count,
                        clippedSamples: encoded.clippedSamples,
                        freezeNoiseFloor: playbackActiveNow
                    )
                    let maxBytes = sampleRate * 2 * 60
                    if state.manualCapturePCM.count + encoded.pcm16Data.count <= maxBytes {
                        state.manualCapturePCM.append(encoded.pcm16Data)
                    }
                    return meter
                }
```

**Evidence — auto branch does pass `isSpeech` (`Khuu/Audio/LiveAudioEngine.swift:2193-2206`):**
```swift
            let isLikelySpeech = speechGate.isGateOpen
                || (config.neuralVadEnabled && ambientSnap.isProcessorSpeech)
            let freezeNoiseFloor = shieldDecision.shielded || playbackActiveNow
            let (updatedFloor, clippingRatio) = stateLock.withLockUnchecked { state -> (Double, Double) in
                state.audioMeter.update(
                    frameRms: frameRms,
                    sampleCount: frame.count,
                    clippedSamples: encoded.clippedSamples,
                    freezeNoiseFloor: freezeNoiseFloor,
                    isSpeech: isLikelySpeech
                )
            }
```

**Evidence — meter recurrence (`Packages/KhuuCore/Sources/KhuuCore/Reducers/LiveAudioMeter.swift:12-27`):**
```swift
    public mutating func update(
        frameRms: Double,
        sampleCount: Int,
        clippedSamples: Int,
        freezeNoiseFloor: Bool,
        isSpeech: Bool = false
    ) -> (noiseFloor: Double, clippingRatio: Double) {
        // Never let speech raise the ambient noise floor. Previously the non-frozen EMA
        // converged toward speech RMS over continuous talking, raising both idle and
        // playback gate thresholds until real speech could no longer open the gate.
        if !freezeNoiseFloor && !isSpeech {
            if frameRms < noiseFloor * 1.8 {
                noiseFloor = max(0.0004, min(0.06, noiseFloor * 0.96 + frameRms * 0.04))
            } else {
                noiseFloor = max(0.0004, min(0.06, noiseFloor * 0.996 + frameRms * 0.004))
            }
        }
```

**Evidence — capture restart does not reset noiseFloor (`Khuu/Audio/LiveAudioEngine.swift:1721-1729`):**
```swift
            let (nextGeneration, cutoffHz) = stateLock.withLockUnchecked { state -> (UInt64, Double) in
                state.captureGeneration &+= 1
                state.isCapturing = true
                state.isMicModeProbeActive = false
                state.captureSampleRate = Int(targetRate)
                state.pendingCaptureSamples.removeAll(keepingCapacity: true)
                state.audioMeter.totalSamplesWindow = 0
                state.audioMeter.clippedSamplesWindow = 0
                state.playbackUnderrunCount = 0
```
`teardownEngineGraphOnQueue` (`:1265-1330`), `stopCaptureOnQueue` (`:1813-1829`) and `stopAllOnQueue` (`:1831-1848`) also do not reset `state.audioMeter.noiseFloor`. `LiveAudioEngine` is a singleton (`AppContainer.swift:111`).

**Evidence — gate thresholds scale with noiseFloor (`Packages/KhuuCore/Sources/KhuuCore/Core/LiveSpeechGate.swift:286-296`):**
```swift
            let minFloor = (input.whisperSafe || overrideIdleRmsMin != nil) ? 0.0002 : 0.0015
            let safeFloor = input.noiseFloor.isFinite ? max(minFloor, input.noiseFloor) : 0.004

            let playbackRmsMin = overridePlaybackRmsMin ?? (input.whisperSafe && input.aecConfirmedOn ? 0.004 : 0.022)
            let playbackFloorMult = (input.whisperSafe && input.aecConfirmedOn) ? 1.8 : 3.5
            let idleRmsMin = overrideIdleRmsMin ?? (input.whisperSafe ? 0.0015 : 0.0055)
            let idleFloorMult = overrideIdleFloorMult ?? (input.whisperSafe ? 1.35 : 1.65)

            let activeThreshold = input.playbackActive
                ? max(playbackRmsMin, safeFloor * playbackFloorMult)
                : max(idleRmsMin, safeFloor * idleFloorMult)
```
`processQueuedCaptureFramesOnDspQueue` passes this `updatedFloor` to `speechGate.evaluateFrame` (`LiveAudioEngine.swift:2240-2258`).

**Evidence — ambient noise latch uses noiseFloor ≥ 0.018 (`Khuu/Audio/AmbientSoundAnalyzer.swift:84-103`):**
```swift
        let noisySample = smoothedNoise >= 0.48 || noiseFloor >= 0.018
        let quietSample = smoothedNoise < 0.30 && noiseFloor < 0.012

        if noisySample {
            quietStreakStartMs = nil
            if let start = noisyStreakStartMs {
                if !ambientNoisy && (nowMs - start) >= 2_500 {
                    ambientNoisy = true
                }
            } else {
                noisyStreakStartMs = nowMs
            }
        }
```
Manual branch updates the analyzer floor each frame: `ambientAnalyzer.updateNoiseFloor(updatedFloor)` (`LiveAudioEngine.swift:2132`). VM callback then updates diagnostics and sends `.ambientUpdate` to the server (`ConversationViewModel.swift:1686-1696`).

**Mechanism (step-by-step):**
1. In manual PTT mode, `turnMode == "manual"` takes the branch at `LiveAudioEngine.swift:2117` and calls `state.audioMeter.update(...)` **without** the `isSpeech` argument; `LiveAudioMeterState.update` defaults `isSpeech = false`. While a user speaks during a manual turn, `freezeNoiseFloor` is false (no speaker playback), so speech frames satisfy `frameRms >= noiseFloor * 1.8` and execute `noiseFloor = noiseFloor*0.996 + frameRms*0.004` (later, once `noiseFloor > frameRms/1.8`, `noiseFloor*0.96 + frameRms*0.04`), converging toward the speech RMS, clamped at `0.06`.
2. Example: speech RMS ≈ 0.03; starting at 0.005, after ~3.1 s (157 frames at 20 ms) the floor crosses `0.03/1.8 ≈ 0.0167`; branch 2 then converges to ≈0.0266 after ~0.6 s more. A 10 s manual turn drives the floor to ≈0.03 (cap 0.06); a loud turn reaches the cap.
3. `startCaptureOnQueue` resets window counters but not `audioMeter.noiseFloor`; `teardownEngine`/`stopAll` also leave it intact. When Auto Live starts next (same shared engine), `processQueuedCaptureFramesOnDspQueue` uses this persistent `noiseFloor` for `LiveSpeechGate`: with floor 0.03 and default `whisperSafe=true`, idle threshold = `max(0.0015, 0.03*1.35) ≈ 0.0405`, playback threshold = `max(0.004, 0.03*1.8) ≈ 0.054`. Normal conversational RMS (~0.03–0.05) is below the RMS onset threshold, so the gate opens only when SoundAnalysis `isProcessorSpeech` fires (or on louder peaks); if VAD is disabled/unavailable/low-confidence, the gate stays closed and the engine sends silence frames (`speechGate` pre-roll/idle silence) upstream, causing dropped words and worse translations.
4. While Auto Live continues, floor decays only on non-speech, non-frozen frames (`floor*0.96` per 20 ms toward frame RMS); if the user keeps talking (gate closed), each speech frame counts as non-speech and chases the floor toward that speech RMS again (idle threshold 1.35× speech RMS remains above steady speech RMS), making the degradation self-sustaining until a quiet pause.
5. The poisoned floor is also sent to `AmbientSoundAnalyzer.updateNoiseFloor`; once >= 0.018, tracker `noisySample` is permanently true, so after 2.5 s `ambientNoisy` latches and VM `onAmbientNoisyChanged` runs `syncAudioConfig()` and sends `.ambientUpdate(ambientNoisy:true)` to the server; this can further change server/client noise handling (and in dev-enabled mode sets `whisperSafe=false`, raising thresholds to 1.65×/3.5× mult at `ConversationViewModel.swift:2661-2664`).
6. Over minutes of mixed manual/Auto usage (or repeated manual taps), every manual turn with sufficient speech RMS re-raises the floor; OFF→ON resets `ambientNoisy` via `AmbientSoundAnalyzer.reset()` but does **not** reset `audioMeter.noiseFloor`, so residual gate elevation survives cycles until quiet decay.

**Minimal root-cause fix sketch:** pass `isSpeech: true` (or `freezeNoiseFloor: true`) in the manual branch so manual speech cannot train the ambient floor; reset `audioMeter.noiseFloor` to a sane default (e.g. 0.005) in `startCaptureOnQueue` (and reset `AmbientSoundAnalyzer.latestNoiseFloor` in `reset()`); have `AmbientSoundTracker` require smoothed noise evidence in addition to absolute floor when the floor derives from capture; add unit tests on `LiveAudioMeterState` across manual→auto transitions.

---

### F4-05 — Full-duplex bypasses the client echo shield on built-in speaker playback from the VPIO flag alone; `echo_leak` latch is cleared by any route notification

**Confidence:** Medium (hardware AEC residual above gate threshold is the condition; code path and policy are explicit)
**Symptoms:** S1-Live, S2-CarPlay

**Evidence — `Khuu/Features/Session/ConversationViewModel.swift:2711-2721`:**
```swift
        let effectiveAec = cfg.aecConfirmedOn && (liveMode == nil || audioEngine.isVoiceProcessingActive)
        if let sessionModel = diagnostics.sessionModel, !sessionModel.isEmpty {
            diagnostics.isFullDuplex = AdaptiveEchoShield.isFullDuplexLiveSession(
                turnMode: liveMode ?? "auto",
                sessionModel: sessionModel,
                aecActive: effectiveAec,
                runtimeEchoLeak: runtimeEchoLeak,
                duplexMode: devSettings.enabled ? devSettings.client.duplexMode : "auto"
            )
        }
        cfg.fullDuplex = diagnostics.isFullDuplex
```
`isVoiceProcessingActive` is just `state.isVoiceProcessingActive = newEngine.inputNode.isVoiceProcessingEnabled` (`LiveAudioEngine.swift:1423-1428,1480-1483`; updated on recovery `:1671-1674`). It indicates VPIO was enabled, not that acoustic echo was actually cancelled.

**Evidence — `Packages/KhuuCore/Sources/KhuuCore/Core/AdaptiveEchoShield.swift:98-109,182-196`:**
```swift
    public static func isFullDuplexLiveSession(
        turnMode: String,
        sessionModel: String,
        aecActive: Bool = true,
        runtimeEchoLeak: Bool = false,
        duplexMode: String = "auto"
    ) -> Bool {
        if duplexMode == "half-duplex" { return false }
        if duplexMode == "full-duplex" { return turnMode == "auto" }
        if !aecActive || runtimeEchoLeak { return false }
        return turnMode == "auto" && (sessionModel.hasPrefix("soniox-") || sessionModel.hasPrefix("soniox_"))
    }
```
```swift
            let modelRespondingStillActive =
                !input.fullDuplex &&
                !input.voiceOutputMuted &&
                input.modelResponding &&
                (nowMs - modelRespondingAtMs) < 4000.0

            let hasActivePlayback =
                modelRespondingStillActive ||
                (!input.fullDuplex && input.activeLiveSourcesCount > 0) ||
                input.isExternalPlaybackActive
```

**Evidence — server `echo_leak` handling and latch clear (`Khuu/Features/Session/ConversationViewModel.swift:2148-2151,485-489`):**
```swift
            if event.code == .echoLeak {
                runtimeEchoLeak = true
                diagnostics.isFullDuplex = false
                syncAudioConfig()
            }
```
```swift
    public func handleAudioRouteDidChange() {
        // A route change (e.g. speakerphone -> AirPods/headphones) invalidates a prior
        // echo-leak latch; give acoustic AEC/full-duplex another chance instead of staying
        // half-duplex for the rest of a long session.
        runtimeEchoLeak = false
```
`handleAudioRouteDidChange` is invoked from `AudioRouteController.onRouteDidChange` on every route notification (including self-triggered `apply` category/override changes, shared AirPods rechecks, CarPlay profile switches; `AppContainer.swift:284-291`, `AudioRouteController.swift:1018-1024,1177-1180`).

**Evidence — speech gate accepts low-level echo during playback when `whisperSafe && aecConfirmedOn` (`Packages/KhuuCore/Sources/KhuuCore/Core/LiveSpeechGate.swift:289-296`):**
```swift
            let playbackRmsMin = overridePlaybackRmsMin ?? (input.whisperSafe && input.aecConfirmedOn ? 0.004 : 0.022)
            let playbackFloorMult = (input.whisperSafe && input.aecConfirmedOn) ? 1.8 : 3.5
            let idleRmsMin = overrideIdleRmsMin ?? (input.whisperSafe ? 0.0015 : 0.0055)
            let idleFloorMult = overrideIdleFloorMult ?? (input.whisperSafe ? 1.35 : 1.65)
```
Default config sets `cfg.aecConfirmedOn = true`, `cfg.whisperSafe = true` when dev settings are off (`ConversationViewModel.swift:2685-2701`). The model ready frame for Soniox pipelines starts with `soniox-` (`backend/src/utils/liveModels.ts:644-650` + `getLiveSttSessionPrefix`), so default Auto Live with Soniox models and successful VPIO enable produces `fullDuplex=true`.

**Mechanism (step-by-step):**
1. Tabletop/Car Audio profiles use `AVAudioSession` `.playAndRecord`, mode `.voiceChat`, options include `.defaultToSpeaker` (`AudioRouteController.swift:728-740,854-869`); `LiveAudioEngine` enables VPIO on the input node (`LiveAudioEngine.swift:1421-1446`). If `inputNode.isVoiceProcessingEnabled` is true after start, `state.isVoiceProcessingActive=true` (`:1480-1483`).
2. For default Auto Live with a Soniox session model (`sessionModel.hasPrefix("soniox-")`), `syncAudioConfig` sets `diagnostics.isFullDuplex=true` and `cfg.fullDuplex=true`. `AdaptiveEchoShield.evaluate` then sets `modelRespondingStillActive=false` and ignores `activeLiveSourcesCount` (`!input.fullDuplex && ...`), i.e. **no client-side shield while the live translated voice is rendered on the built-in speaker**. Only `isExternalPlaybackActive` (replay/offline speech) is shielded.
3. During live TTS, the client streams mic PCM whenever `speechGate` opens. With `whisperSafe=true` and `aecConfirmedOn=true`, the gate's playback threshold is only `max(0.004, floor*1.8)` (`LiveSpeechGate.swift:289-296`); sustained speaker bleed above ~0.004 RMS accumulates `consecutiveSoftMs` and opens/passes the gate. The model/server therefore receives the translated voice mixed with user speech whenever hardware VPIO AEC leaves residual echo (loud built-in speaker, high volume, imperfect AEC convergence, car cabin/phone speaker coupling). The server has an echo guard and oscillation detector, but the client cannot distinguish self-echo from user speech when the shield is disabled.
4. Server-side mitigation: `unifiedLiveBridge.ts:1350-1390` detects only **consecutive-turn oscillation** (turn N output matched in a later turn input within 8 s) and only then emits `health(code: echo_leak)`. Client sets `runtimeEchoLeak=true` and disables full-duplex at `ConversationViewModel.swift:2148-2151`. There is a window before that detection (and echo that is filtered without oscillation does not downgrade) during which the client keeps streaming residual speaker echo into STT.
5. The `runtimeEchoLeak` latch is **not sticky per route**: any `AudioRouteController` route callback calls `handleAudioRouteDidChange` which clears `runtimeEchoLeak=false` at `:489` before recomputing full-duplex. Route notifications occur on profile applies/rechecks (CarPlay connect/disconnect, Shared AirPods recheck at 200/400/700/1100/1600 ms, DualRoute device changes, interruption resume `apply`), and `onRouteDidChange` is also fired from `apply` for self-triggered category/override changes. If the server no longer repeats oscillation immediately, full-duplex is silently re-armed on a route where it previously leaked (same or similar acoustic path, e.g. CarPlay connected but output still phone speaker or car audio profile apply).
6. Repeat cycles: echo-aided transcripts enter the server pipeline, degrade turn text/context, trigger occasional `echo_leak`, get knocked to half-duplex briefly, then route churn resets the latch and re-enables full-duplex; microphone gating toggles, translation accuracy drifts. In full-duplex the client also never applies a decay tail for live TTS (`AdaptiveEchoShield.swift:163-168` uses only `externalPlaybackEndedAtMs` when `fullDuplex`), so post-TTS echo is accepted unless server-side guard catches it.

**Minimal root-cause fix sketch:** gate full-duplex eligibility on output route acoustics, not just VPIO enabled (disable full-duplex on `.builtInSpeaker` and vehicle speaker routes unless the user explicitly opts into headphones/CarPlay cabin mic with hardware AEC), or retain a reduced client post-playback decay/hold for loudspeaker routes; make `runtimeEchoLeak` sticky for the current route/topology signature and clear it only on an actual output-route change (not every category/override notification or self-triggered recheck); add server echoLeak downgrade when same-turn echo filtering drops audio, not only cross-turn oscillation.

---

### F4-06 — Idle Mic Mode picker always aborts: `ensureActive → apply` invalidates the probe generation, and the probe-activated session is never deactivated

**Confidence:** High for code behavior; Symptom link indirect/Medium
**Symptoms:** None directly in S1/S2/S3 accumulation; affects S1/S2 indirectly (users cannot open iOS Mic Mode / enable Voice Isolation when idle to mitigate echo, and an active `playAndRecord` session is left running).

**Evidence — `Khuu/Audio/AudioRouteController.swift:659-703`:**
```swift
        stopMicrophoneModeProbe()
        micModeProbeGeneration &+= 1
        let expectedGen = micModeProbeGeneration
```
```swift
        do {
            guard micModeProbeGeneration == expectedGen else { return }
            ensureActive(profile: activeProfile, intent: activeCaptureIntent)
            if let startProbe {
                try await startProbe()
                guard micModeProbeGeneration == expectedGen else {
                    stopProbe?()
                    return
                }
                isMicModeProbeActive = true
                stopMicModeProbeHandler = stopProbe
                ...
                try? await Task.sleep(for: .milliseconds(150))
                guard isMicModeProbeActive, micModeProbeGeneration == expectedGen else { return }
            }
            AVCaptureDevice.showSystemUserInterface(.microphoneModes)
```
`ensureActive` calls `apply` if not already configured (`AudioRouteController.swift:457-467`), and `apply` begins with `stopMicrophoneModeProbe()` (`:469-470`), which increments `micModeProbeGeneration` (`:713-714`).

**Evidence — `stopMicrophoneModeProbe` has no session deactivation (`AudioRouteController.swift:713-725`):**
```swift
    public func stopMicrophoneModeProbe() {
        micModeProbeGeneration &+= 1
        micModeProbeCleanupTask?.cancel()
        micModeProbeCleanupTask = nil
        didResignActiveDuringMicModeProbe = false
        if isMicModeProbeActive {
            isMicModeProbeActive = false
            let handler = stopMicModeProbeHandler
            stopMicModeProbeHandler = nil
            handler?()
        } else {
            stopMicModeProbeHandler = nil
        }
    }
```
`apply` sets `isSessionDesiredActive = true` at `:485` and after success `isSessionActive = true`, `isSessionConfiguredForEffectiveProfile = true` at `:574-575`.

**Mechanism (step-by-step):**
1. Caller (`ConversationViewModel.presentSystemMicrophoneModes`, `:413-424`) passes `isCaptureAlreadyActive: isAutoLiveActive || liveMode == "manual"`; when idle or only replaying, this is false.
2. `presentSystemMicrophoneModes` runs `stopMicrophoneModeProbe()` → generation++ then `micModeProbeGeneration &+= 1` → captures `expectedGen` (e.g. 3).
3. Permission is granted/known; it calls `ensureActive(profile: activeProfile, intent: activeCaptureIntent)`. In the normal idle case after `stopLiveSession` → `audioRoute.deactivate()`, `isSessionActive`/`isSessionConfiguredForEffectiveProfile` are false, so `ensureActive` calls `apply`, which calls `stopMicrophoneModeProbe()` at line 470 and increments `micModeProbeGeneration` to 4. `apply` configures and activates `AVAudioSession` (`isSessionDesiredActive=true`, `isSessionActive=true`).
4. `startProbe()` runs (`LiveAudioEngine.startMicModeProbe()` prepares/starts the AVAudioEngine and installs the probe tap), then `guard micModeProbeGeneration == expectedGen` (4 == 3) fails. It calls `stopProbe?()` and returns **before** setting `isMicModeProbeActive`, scheduling cleanup, or calling `AVCaptureDevice.showSystemUserInterface(.microphoneModes)`. The picker never appears; no error banner is set; `defer` only clears `isPreparingMicrophoneMode`.
5. Because `apply` succeeded, `isSessionDesiredActive/isSessionActive/isSessionConfiguredForEffectiveProfile` stay true with no activity tokens and no capture/playback probe (`stopProbe` tears down engine because no capture/playback). The active `playAndRecord` session is left behind. On subsequent route events (`AudioRouteController.handleRouteChangeNotification`/`didBecomeActive`), `isSessionDesiredActive` is now true, so CarPlay/SharedAirPods/DualRoute auto-switch logic can call `apply` and fire `onRouteDidChange` while the VM is idle; `handleNetworkBecameOnline`/etc. are not active, but session remains desired-active until explicit `deactivate()`.
6. If the session was already active for another reason (e.g. replay session), `ensureActive` early-returns, generation stays 3 and the probe path can succeed; after dismissal/45 s cleanup, `stopMicrophoneModeProbe` still does not deactivate a probe-only session, so the retained-session defect also applies there.

**Minimal root-cause fix sketch:** do not reuse `stopMicrophoneModeProbe()` inside `apply` to bump the probe generation, or capture a fresh generation **after** `ensureActive`/`apply` returns (and use that token for the guard, cleanup task and `stopMicModeProbeHandler`); track whether this call activated the session solely for the probe and call `deactivate()` (or restore previous desired/active state) in `stopMicrophoneModeProbe` when no activity/capture remains. Add test seam to assert generation/probe lifecycle and session deactivation after idle picker.

---

### F4-07 — Shared AirPods fallback is not settled: every `ensureActive(.sharedAirPods)` re-runs full session activation + delayed A2DP→tabletop switch, restarting audio

**Confidence:** Medium
**Symptoms:** S1-Live, S2-CarPlay (conditional on Shared AirPods profile selected without connected stereo headphones; no fallback settling in current code)

**Evidence — `Khuu/Audio/AudioRouteController.swift:458-466` (guard never satisfied after fallback):**
```swift
    public func ensureActive(profile: KhuuAudioProfile, intent: AudioCaptureIntent = .tabletopFarField) {
        if isSessionConfiguredForEffectiveProfile,
           isSessionActive,
           activeProfile == profile,
           activeCaptureIntent == intent,
           !isMicModeProbeActive,
           effectiveProfile == profile || (profile == .sharedAirPods && isSharedAirPodsSessionConfigured) {
            return
        }
        apply(profile: profile, intent: intent)
    }
```

**Evidence — `Khuu/Audio/AudioRouteController.swift:548-571` (no-headphone branch sets effectiveProfile tabletop, schedules recheck, keeps activeProfile sharedAirPods):**
```swift
            case .sharedAirPods:
                let routeState = try configureSharedAirPods(session: session, intent: intent)
                isSharedAirPodsSessionConfigured = true
                isDualRouteActive = false
                switch routeState {
                ...
                case .noHeadphoneOutput:
                    effectiveProfile = .tabletopSpeakerphone
                    isSharedAirPodsStereoReady = false
                    fallbackNotice = "Connect stereo AirPods or headphones for Shared AirPods; using Speakerphone."
                    scheduleSharedAirPodsRecheck()
                }
```

**Evidence — `Khuu/Audio/AudioRouteController.swift:825-836` (last recheck finally clears `isSharedAirPodsSessionConfigured` and switches category/mode to tabletop):**
```swift
                case .noHeadphoneOutput:
                    self.effectiveProfile = .tabletopSpeakerphone
                    self.isSharedAirPodsStereoReady = false
                    self.fallbackNotice = "Connect stereo AirPods or headphones for Shared AirPods; using Speakerphone."
                    if index == delaysMs.count - 1 {
                        // No AirPods appeared during the grace window: hand back to the full
                        // tabletop speakerphone configuration.
                        self.isSharedAirPodsSessionConfigured = false
                        try? self.configureTabletopSpeakerphone(session: session, intent: self.activeCaptureIntent)
                        self.sharedAirPodsRecheckTask = nil
                        self.refreshRouteSnapshot()
                        self.onRouteDidChange?()
                    }
```

**Evidence — `configureSharedAirPods` deactivates and reactivates session every time (`AudioRouteController.swift:749-770`):**
```swift
        // Deactivate first so an existing HFP (call-mode) Bluetooth link is torn down and iOS
        // renegotiates the AirPods as A2DP instead of reusing the HFP route.
        try? session.setActive(false, options: [.notifyOthersOnDeactivation])

        try session.setCategory(
            .playAndRecord,
            mode: .default,
            options: [.defaultToSpeaker, .allowBluetoothA2DP]
        )
```
`ensureActive` is called while a session is active from `handleAudioInterruption` resume (`ConversationViewModel.swift:561`), `setMicMuted(false)` capture-paused resume (`:627`), `handleMediaServicesReset` (`:585`), and every replay/alternative-speak path (`:1491,1524,1565,1598,2826`).

**Mechanism (step-by-step):**
1. User selects `.sharedAirPods` in Settings (`ServerConnectionSheet.swift:310-380`; `ConversationViewModel.applyAudioProfile` `:397-406`). If AirPods are absent/not in stereo A2DP, `configureSharedAirPods` returns `.noHeadphoneOutput`; `apply` keeps `activeProfile=.sharedAirPods`, sets `effectiveProfile=.tabletopSpeakerphone`, sets `isSharedAirPodsSessionConfigured=true`, and starts a 5-step recheck task (200/400/700/1100/1600 ms) with an initial A2DP-allow session (mode `.default`, options `[.defaultToSpeaker, .allowBluetoothA2DP]`).
2. After the cumulative ~4.0 s grace window (last sleep 1600 ms), if no headphones appeared, recheck sets `isSharedAirPodsSessionConfigured=false`, calls `configureTabletopSpeakerphone` (category/mode switch to `.playAndRecord/.voiceChat` + `.allowBluetoothHFP`), refreshes snapshot and fires `onRouteDidChange`.
3. Now `activeProfile=.sharedAirPods`, `effectiveProfile=.tabletopSpeakerphone`, `isSharedAirPodsSessionConfigured=false`, `isSessionActive=true`, `isSessionConfiguredForEffectiveProfile=true`. Any later `ensureActive(profile: .sharedAirPods, intent: ...)` evaluates the guard: `effectiveProfile == profile` is false and `(profile == .sharedAirPods && isSharedAirPodsSessionConfigured)` is false → calls `apply(.sharedAirPods)` again.
4. `apply` resets flags, calls `configureSharedAirPods`: `try? session.setActive(false)` tears down the live audio session, then sets category `.playAndRecord/.default/[.defaultToSpeaker,.allowBluetoothA2DP]`, activates, returns noHeadphoneOutput, schedules another ~4.0 s recheck (and sets effectiveProfile tabletop again). AVAudioEngine sees configuration changes → `scheduleConfigRecovery` (80 ms debounce, `LiveAudioEngine.swift:1601-1614`) → `recoverAfterConfigurationChangeOnQueue` stops all player nodes, resets all three lanes (discarding queued TTS), removes/reinstalls capture tap (`:1616-1691`), then after the cumulative recheck grace `configureTabletopSpeakerphone` causes a second category change/recovery.
5. Every ensureActive trigger (replay during live session, interruption resume, unmute after interruption pause, media services reset) re-enacts the deactivate/reactivate + delayed category switch (~4.0 s later): playback cut/dropped, capture restarted twice, WS sample-rate/channel state may churn. With repeated replays/interruptions over a session, audio keeps glitching and queued TTS is discarded (see F4-01/F4-02 interactions); only neither choosing Shared AirPods without hardware nor deactivating the live session avoids it.

**Minimal root-cause fix sketch:** add an `isSharedAirPodsFallbackSettled` state (set true when grace window ends with noHeadphoneOutput, cleared on `apply`, stereoReady, or new device/foreground events); have `ensureActive(.sharedAirPods)` treat settled tabletop fallback as satisfied (`profile == .sharedAirPods && (isSharedAirPodsSessionConfigured || isSharedAirPodsFallbackSettled)`) so idle fallback stays cheap; avoid `configureSharedAirPods`/`setActive(false)` when re-entering fallback until a real device-available/foreground change requests retry. Add unit test using the debug-settled seam pattern (state transition only).

---

## Required Matrix 1 — Audio graph / operator map

### 1.1 `AVAudioSession` configuration per `KhuuAudioProfile` (`Khuu/Audio/AudioRouteController.swift`)

| Profile | Category | Mode | Options | Preferred sample / IO / latency | Input route/port action | Activation | Source lines |
|---|---|---|---|---|---|---|---|
| `.tabletopSpeakerphone` | `.playAndRecord` | `.voiceChat` | `[.defaultToSpeaker, .allowBluetoothHFP]` | 48 kHz, 10 ms, haptics true; `outputLatencyMs` floor 120 ms (BT 260, car 240), cap 480 | `setPreferredInput(nil)`; built-in mic polar pattern omnidirectional (`tabletopFarField`) or cardioid/subcardioid/omni (`handheldDirectional`) via `configureBuiltInMicPolarPattern` | `setActive(true, options: [])` in `configureTabletopSpeakerphone`; lazy idle `apply` | `configureTabletopSpeakerphone:728-740`; polar pattern `871-893`; latency `refreshRouteSnapshot:971-973` |
| `.headsetEarbuds` | `.playAndRecord` | `.voiceChat` | `[.allowBluetoothHFP]` | 48 kHz, 10 ms, haptics true | `try? setPreferredInput(nil)` | `setActive(true, options: [])` | `apply:500-512` |
| `.carAudio` | `.playAndRecord` | `.voiceChat` | `[.allowBluetoothHFP, .defaultToSpeaker]` | 48 kHz, 10 ms, haptics true; floor 240 ms | After activation: prefer `availableInputs` `.carAudio`, else `setPreferredInput(nil)` | `setActive(true, options: [])`; auto-switch via `refreshRouteSnapshot` + `syncAutoCarAudioProfileIfNeeded` | `configureCarAudio:854-869`; detection `CarAudioRouteDetection.detect:173-189`; transition `202-226`; auto-switch `979-1013`; route handler `1177` |
| `.dualRouteWhisper` | `.multiRoute` | `.dualRoute` | `[.allowBluetoothHFP, .farFieldInput]` | 48 kHz, 10 ms, haptics true | `configureBuiltInMicPolarPattern` after activation; requires `hasEligibleSecondaryDevice` (`headsetMic`, `bluetoothHFP`, `bluetoothLE`, `usbAudio` input; or `headphones`, `bluetoothHFP/A2DP/LE`, `usbAudio` current output) | `setActive(true, options: [])`; on error/no device falls back to `configureTabletopSpeakerphone` + `isDualRouteActive=false` | `apply:519-545`; eligibility `895-901`; topology `33-138` |
| `.sharedAirPods` | `.playAndRecord` | `.default` | `[.defaultToSpeaker, .allowBluetoothA2DP]` (no HFP) | 48 kHz, 10 ms, haptics true; `setPreferredOutputNumberOfChannels(2)` | `try? setActive(false)` first to break HFP; `setPreferredInput(nil)`; pin `.builtInMic` if available; `configureBuiltInMicPolarPattern` before/after activation | `setActive(true, options: [])`; route state from outputs/`outputNumberOfChannels` → stereoReady/waiting/noHeadphone; recheck task if not stereo; fallback tabletop on final no-headphone | `configureSharedAirPods:745-777`; route state `376-389`; recheck `795-849`; apply `547-573` |

Notes:
- Background audio mode `audio` enabled in `Khuu/App/Info.plist:88-91`; CarPlay scene `CPTemplateApplicationScene` / `KhuuCarPlaySceneDelegate` `:69-87`; usage strings mic/Bluetooth/speech `:43-57`.
- No `.mixWithOthers` is used, intentionally preserving CarPlay Now Playing (`configureCarAudio` doc `:851-853`).
- `deactivate()` (`:596-616`) calls `stopMicrophoneModeProbe()`, cancels Shared AirPods recheck, clears activity tokens/flags, and calls `setActive(false, options:[.notifyOthersOnDeactivation])` if any active/desired/configured flag was set (`attemptSessionDeactivation:618-627`).
- `setHardwareInputMuted(_:)` (`:629-634`) records `lastSelfMuteSet` then `AVAudioApplication.shared.setInputMuted(muted)`; hardware mute notification echo suppressed for 0.35 s (`handleHardwareMuteNotification:1183-1192`).

### 1.2 `AVAudioEngine` graph (`Khuu/Audio/LiveAudioEngine.swift`)

| Node / component | Type | Attachment / connection | Format | Role / control |
|---|---|---|---|---|
| Input node | `AVAudioEngine.inputNode` (implicit) | Tap installed on bus 0 with `format: nil` (`startCaptureOnQueue:1756`; probe silent tap `1792`) | Hardware output format (`hwFormat = inputNode.outputFormat(forBus:0)`, `:1699`); tap buffers pooled by actual format (`:1219-1262`, `:1854-1922`) | VPIO capture; optional `setVoiceProcessingEnabled(true)` with AGC/mute/ducking/muted-speech listener (`:1423-1445`); must be disabled before engine stop (`:1279-1281`) |
| `speakerPlayerNode` (`spkNode`) | `AVAudioPlayerNode` | → `splitMixer` | `liveMono24k` (Float32, 24 kHz, 1 ch, non-interleaved) | Speaker lane; pan 0 normally, +1 in stereo earbud split (`:1548-1549`), channel-map lanes set in `applyRoutingAndChannelMapOnQueue:1502-1544`; connected `:1411` |
| `earbudPlayerNode` (`earNode`) | `AVAudioPlayerNode` | → `splitMixer` | `liveMono24k` | Earbud lane; pan -1 in stereo split; `:1412,1548-1549` |
| `bothPlayerNode` (`bothNode`) | `AVAudioPlayerNode` | → `splitMixer` | `liveMono24k` | Center/both lane for `.defaultBus` when split active; pan fixed 0 (`:1499`, `:1413`, `:2380`) |
| `replayPlayerNode` (`repNode`) | `AVAudioPlayerNode` | → `replayTimePitchNode` → `splitMixer` | `liveMono24k` | In-memory WAV/replay (replay/slow mode/Walkie); pan set per bus in `playWavDataOnQueue:2929-2951`; `:1414-1415` |
| `replayTimePitchNode` | `AVAudioUnitTimePitch` | `repNode` → pitch → `splitMixer` | mono 24 kHz | Slow replay `rate` 0.5–2.0 (`:2925-2927`); `:1387,1414-1415` |
| `stereoSplitMixer` | `AVAudioMixerNode` | Inputs spk/ear/both/pitch; output → `mainMixerNode` | stereo24k output (`liveMono24k` mono inputs) | Panning and channel-map routing source; `:1382,1410-1416` |
| `mainMixerNode` | engine implicit mixer | → `outputNode` | negotiated with output unit | Global gain `clamp(outputBusGain, 0.2…1.5)` (`:1418-1419`, `updateConfig:825`); barge fade target (`flushLivePlaybackOnQueue:2772-2800`, restore after stop `:2851-2861`) |
| `outputNode.audioUnit` | RemoteIO AudioUnit | `kAudioOutputUnitProperty_ChannelMap` via `AudioUnitSetProperty` | topology output channels | DualRoute channel map maps speaker channels→engine bus 0, earbud channels→bus 1; resets to nil on restore (`applyRoutingAndChannelMapOnQueue:1488-1585`) |

### 1.3 Capture / DSP queues and converters

| Stage | Owner queue / lock | Detail | Source lines |
|---|---|---|---|
| Tap callback | CoreAudio real-time thread | Bail out on muted/stale generation; `dspInFlight` cap `maxDspInFlight=12` (drops counted in `tapDropCount`); copy into pooled/allocated `AVAudioPCMBuffer`; `memcpy` by `AudioBufferList`; offload to `dspQueue` | `:271, :1854-1922`; pool `:1219-1263` |
| Capture DSP | serial `dspQueue` (`.userInteractive`) | `activeDspGeneration`/`captureConverter`/`captureTargetFormat`/`highPassFilter`/`silenceBase64Cache`/`meterThrottle` owned here; drop if `generation != activeDspGeneration` or muted/capture generation changed | `:427-433, :1970-2034`; start handoff `:1736-1747` |
| Converter | `AVAudioConverter` on `dspQueue` | Initial `hwFormat`→mono target (16 kHz default; 8 kHz if `config.narrowbandMode`); `AVAudioConverter.channelMap=[0]` for multichannel VPIO input; lazily rebuilt if `inputBuffer.format` doesn't match `existing.inputFormat` (rate/channel/interleaving/commonFormat mismatch) | `:1705-1714`, `:1934-1939`, `:1970-1985` |
| High-pass | `ButterworthHighPassFilter` on `dspQueue` | 65 Hz default, biquad re-configured on cutoff changes (`:812-818`) and at capture start with target rate; processed in place on converted mono samples | `:430, :1736-1745, :2017-2019`; `PCMCodec.swift:25-97` |
| Frame assembler | `dspQueue`, `state.pendingCaptureSamples` bracket | 20 ms frames (`frameSize = max(160, sampleRate*20/1000)`), encoded to PCM16 base64 + RMS/peak/clipped metrics; manual branch stores raw PCM up to 60 s (`sampleRate*2*60` bytes) | `:2036-2134` |
| Gate / shield | `speechGate` (`LiveSpeechGate`), `echoShield` (`AdaptiveEchoShield`) | `dspQueue` calls `echoShield.evaluate` then either emits cached silence on shield (`:2208-2237`) or calls `speechGate.evaluateFrame` (`:2240-2258`) and emits `framesToSend` + metrics; manual mode bypasses shield/gate and emits all frames | `:2117-2289`; `AdaptiveEchoShield.swift:156-234`; `LiveSpeechGate.swift:249-478` |
| Neural VAD/ambient | `AmbientSoundAnalyzer` (`SNAudioStreamAnalyzer`) on its own serial `queue` | Buffers cloned on dsp queue (`submitBuffer`), in-flight cap 4; configured with target mono format; `AmbientSoundTracker` tracks smoothed speech/noise + `noiseFloor >= 0.018` noisy streak 2.5 s / quiet 4 s | `AmbientSoundAnalyzer.swift:150-321`; `:2029-2031` |
| UI emission | `LiveAudioMeterThrottle` | 20 Hz (`50 ms`) or immediate on gate/shield/reason/ambient edge | `:272, :1954-1968`; `LiveAudioMeter.swift:36-71` |
| Playback scheduling | serial `audioQueue` (`.userInteractive`) | `ensureEnginePreparedOnQueue`, lane state, ramp, scheduleBuffer/completion, barge fade, replay, config change recovery | `:527, :799-837, :2342-3133` |
| Model deadline | `modelRespondingDeadlineQueue` (`.utility`) | 2.5 s deadline; refresh on progress/audio; rescheduled 200 ms if playback buffers remain; expires only when no lanes have active/pending buffers; emits state change | `:271-344, :861-1009` |

### 1.4 Playback buses / lanes

| `AudioOutputBus` | Non-split target lane | Split active target lane | Output pan / mapping |
|---|---|---|---|
| `.defaultBus` | `.speaker` | `.both` | center; in DualRoute channel map both stereo buses; sharedAirPods `defaultBus` not produced by `resolveDualRouteBus` for shared profile |
| `.speakerOnly` | `.speaker` | `.speaker` | DualRoute split: `spkNode.pan = -1.0` maps channel 0→built-in speaker (`LiveAudioEngine.swift:1537-1539`); sharedAirPods split: `spkNode.pan = 1.0` (right pod, `:1546-1549`; `SharedAirPodsSplitRouting` `:16-25`) |
| `.earbudsOnly` | `.speaker` (not ready fallback) | `.earbud` | DualRoute split: `earNode.pan = 1.0` maps channel 1→earbuds; sharedAirPods: `earNode.pan = -1.0` (left pod) |

Bus selection in `ConversationViewModel.resolveDualRouteBus` (`:2730-2752`): `.sharedAirPods` uses `SharedAirPodsSplitRouting.outputBus`; `.dualRouteWhisper` uses `dualRouteOutputPolicy` (`both`→default, `earbudsOnly`→earbuds, `splitByLanguage`→wearer language earbuds else speaker); otherwise default.

### 1.5 Listeners / observers / system wiring

| Owner | Listener | Registration | Removal / lifetime | Callback behavior |
|---|---|---|---|---|
| `AudioRouteController` | `AVAudioSession.routeChangeNotification` | `installNotificationObservers:1018-1025`, queue `.main`, hops `Task @MainActor` | `RouteObserverTokenBag` deinit (`:15-24`); controller is AppContainer singleton (`AppContainer.swift:110`) | `handleRouteChangeNotification:1121-1181`: refresh snapshot, 0.35 s self-apply dedupe only for categoryChange/override with identical signature, DualRoute/SharedAirPods reapply, auto-car switch, `onRouteDidChange` |
| `AudioRouteController` | `AVAudioApplication.inputMuteStateChangeNotification` (iOS17+) | `:1027-1040` | token bag | self-mute echo suppression 0.35 s → `onHardwareMuteChanged` |
| `AudioRouteController` | `AVAudioSession.interruptionNotification` | `:1042-1050` | token bag | flags false on `.began`; `.ended` `shouldResume && desiredActive` → `apply`; notifies VM (`1194-1211`) |
| `AudioRouteController` | `AVAudioSession.mediaServicesWereResetNotification` | `:1052-1066` | token bag | clears configured/active flags, re-applies or refresh, then `onMediaServicesReset` |
| `AudioRouteController` | `UIApplication.willResignActiveNotification` / `didBecomeActiveNotification` | `:1068-1119` | token bag | probe resign flag; foreground refresh + auto-car/DualRoute/SharedAirPods rechecks + probe stop |
| `LiveAudioEngine` | `.AVAudioEngineConfigurationChange` on current engine | `installConfigChangeObserver:1587-1599` (called for new engine `:1450`, recovery if nil `:1665-1667`) | removes previous token at install, `:1455-1458` start failure, teardown `:1271-1274`, deinit `:581-584` | schedules 80 ms debounced `recoverAfterConfigurationChangeOnQueue` |
| `ConversationViewModel` | WS frames/metrics/reconnect/disconnect | `wireCallbacks:1719-1767` | VM lifetime | uncoalesced `Task { @MainActor }` per event (see F7-05) |
| `ConversationViewModel` | Audio engine callbacks (capture/playback/error/muted/ambient/state) | `bindAudioEngineCallbacks:1621-1707`; `acquireOwnership(.conversation)` `:1706` | `releaseAudioEngineOwnership:1710-1714`; ownership swaps atomically in engine (`:599-627`) | Capture callback nonisolated sends WS audio then hops UI updates; playback callback updates `isPlayingLiveAudio`, diagnostics, sends playback state/progress, CarPlay sync |
| AppContainer | route/auto-car/hardware-mute/interruption/media-reset forwarding | `wireSystemIntegrations:282-318` | app lifetime | routes to Walkie VM if `screenMode == .walkie`, else Conversation VM; media reset calls `sharedAudioEngine.stopAll()` before VM handler |
| `KhuuApp` | `scenePhase` onChange | `KhuuApp.swift:104-116` | app lifetime | active → `handleSceneDidBecomeActive`; background → idle timer/persistence; no audio-session deactivation or pause |
| `NowPlayingSessionController` | `MPRemoteCommandCenter` targets | `registerCommands:271-375`; cleared on deactivate | `RemoteCommandTargetBag` removes targets/deinit `:74-76` | **No `AVAudioSession` configuration or category changes** (only `MPNowPlayingInfoCenter`); verified by grep over file (`import Foundation, MediaPlayer, UIKit, os`). No audio session impact to map. |

---

## Required Matrix 2 — Lifecycle trace (what is recreated vs retained; idempotency)

| Event / path | Code path | Recreated | Retained / not reset | Idempotency / failure notes |
|---|---|---|---|---|
| App launch | `AppContainer.init:106-178`; `onAppLaunch:180-197` | `AudioRouteController` (observers once), `LiveAudioEngine` (one instance), VM lease via `bindAudioEngineCallbacks` | no engine graph until capture/replay; preferred profile loaded from persistence via `setPreferredProfile` (idle branch `AudioRouteController:432-453`) | `wireAudioRouteCallbacks:false` in AppContainer so route handlers wired once in `wireSystemIntegrations`; no duplicate observers; `onAppLaunch` guarded by `hasStartedLaunch` |
| Start Auto Live | `startAutoLive:657-741` | `stopLiveSession(flush:true,deactivate:false)` → `audioEngine.stopAll()` tears down engine graph; new lease/callbacks; `audioRoute.ensureActive(desiredCaptureProfile,.tabletopFarField)`; engine graph created lazily at `startCapture`; tap installed `LiveAudioEngine:1756`; WS `connect` | `turns`/`ttsCache`/`speakerMemory`; `audioMeter.noiseFloor` (F4-04); engine object identity; route observers | `isStartingAutoLive` guard; `sessionGeneration` bump; stopLive resets lanes/captured PCM via teardown `preserveTurnAudio:false`; `syncAudioConfig` called before/after capture; potential double route callbacks from `ensureActive` → `apply` → `onRouteDidChange` (harmless initial sync) |
| Start Manual Turn | `startManualTurnWithGrantedPermission:776-851` | if previous live/manual active: `stopLiveSession(flushPlayback:false,deactivate:false)` → only `stopCapture` + leave playback lanes alive; `bindAudioEngineCallbacks` same-owner re-acquire; `stopReplay`; `ensureActive(profile, .handheldDirectional)` triggers `apply` (category/polar change); startCapture | previous lane playback (if any) can keep playing; `audioMeter.noiseFloor` (F4-04); `sessionGeneration` bumped `:794`; `isManualFallbackInFlight` reset | Same-owner acquire has no handoff drain (`LiveAudioEngine.acquireOwnership:601-619`), but `stopLiveSession` queued stopCapture/stopAll before startCapture on serial audioQueue; no duplicate tap (startCapture removes tap first); route apply may trigger engine config recovery 80 ms after capture start (restarts tap) |
| Capture start (`startCaptureOnQueue`) | `LiveAudioEngine:1693-1773` | `ensureEnginePreparedOnQueue` (new engine if nil); tap installed; `dspQueue` async sets `activeDspGeneration`, `captureConverter`, `captureTargetFormat`, HPF config/reset, meter throttle; `speechGate.reset`/`echoShield.reset`/`ambientAnalyzer.reset+configure`; tap pool prealloc 12 | `audioMeter.noiseFloor` retained; `capturedTurnPCM24k` retained unless `clearManualBuffer`; playback lanes/replay retained; `configuredAecIntent` retained if engine existing | Always removes existing tap before install (`:1697`); error guards (`hwFormat`/converter) return after removeTap without clearing `isCapturing` (lead); `emitEngineStateChanged` triggers VM `syncAudioConfig` via lease callback |
| Route change (`AudioRouteController.handleRouteChangeNotification`) | `:1121-1181` | maybe `apply(profile:)` for DualRoute/SharedAirPods/auto-car; re-refresh snapshot/`outputLatencyMs`; VM `handleAudioRouteDidChange` | session/engine remain unless apply/config-change; `runtimeEchoLeak` cleared every event (`VM:489`) | Dedupe only `categoryChange`/`override` within 0.35 s if signature unchanged; other reasons (routeConfigurationChange/noSuitableRoute/etc.) always call `onRouteDidChange`; new device/old device can call `apply` repeatedly for SharedAirPods; `handleAudioRouteDidChange` if sample rate differs: sets active rate, sync config, startCapture, update options, `ws.forceReconnect(.sampleRateChanged)` (bypass cooldown) |
| `AVAudioEngineConfigurationChange` recovery | `scheduleConfigRecovery:1601-1614`; `recoverAfterConfigurationChangeOnQueue:1616-1691` | 80 ms debounce; removes tap; stops all player nodes; resets all lanes/replay generation/isExternalPlaying/postPlaybackGate; restarts engine if stopped; re-applies channel map; restarts capture if `wasCapturing` (or mic probe) | `configuredAecIntent` set to current config if nil; captured turn cache retained; speechGate/echoShield NOT reset here; playback queued audio discarded | Recovery re-applies `applyRoutingAndChannelMapOnQueue` and re-installs tap through `startCaptureOnQueue`; failure catch only clears `isRunning` (and probe flag) but not `isCapturing` or tap state (lead); every config change drops current playback |
| Interruption begin | `AudioRouteController:1197-1200` → VM `handleAudioInterruption(began:true,shouldResume:false)`:531-550 | route flags configured/active false; VM sets `isInterrupted=true`, sends `.cancelPlayback` (if auto), auto-saves `wasAutoMutedByInterruption=!isMicMuted`, sets `isMicMuted=true`, `.muted`, `capturePausedByInterruption=true`, `audioEngine.setMuted(true)` (clears pending samples, speechGate.onShielded, ambient resetTracking, input mute), `stopCapture()` (removes tap, clears pool, generation++), `flushLivePlayback()` | `isSessionDesiredActive` stays true; audio meter noiseFloor retained; captured turn PCM retained; lanes reset only by flush | Not idempotent for repeated `.began`: second `.began` recomputes `wasAutoMutedByInterruption = !isMicMuted` → false, losing auto-unmute on resume (lead: OS duplicate-began proof missing); manual mode stops session; idle stops replay only |
| Interruption end | `AudioRouteController:1201-1207` → VM `handleAudioInterruption(began:false,shouldResume:)`:551-579 | If `.shouldResume`: route controller re-applies profile (and fires `onRouteDidChange` → VM `handleAudioRouteDidChange` before VM interruption handler), VM `ensureActive` (likely early-return), `audioEngine.startCapture(clearManualBuffer:false)`, haptic restart, `setMicMuted(false)` if auto-muted; if no resume: remains muted/paused | `audioMeter.noiseFloor`; ttsCache; captured PCM; route profile state; `isSessionDesiredActive` remains true | Double `startCapture` possible on resume: `apply`'s `onRouteDidChange` → `handleAudioRouteDidChange` may restart capture if desiredRate changed, then handler restarts capture again (serialized, removeTap/install twice); `.shouldResume=false` does not deactivate audio session; flag overwrite issue above |
| Media services reset | `AudioRouteController:1052-1066` → AppContainer `:309-318` → VM `handleMediaServicesReset:582-595` | Controller clears configured/active flags; if desired active re-applies; AppContainer calls `sharedAudioEngine.stopAll()` (teardown engine, preserveTurnAudio false clears captured turn PCM); VM ensures active, sync config, sets mute, startCapture | `activeSessionSampleRateHz` retained (no WS reconnect); TTS cache retained; `diagnostics` not fully reset; meter noiseFloor retained | `apply` triggers `onRouteDidChange` before AppContainer's `onMediaServicesReset`; VM then starts capture; `stopAll` and controller `apply` can each trigger config recovery; manual mode stops session; idle branch only clears `replayingTurnId` (does not stop offline TTS) |
| Ownership handoff (shared engine) | `acquireOwnership` / `releaseOwnership` / `drainForOwnershipHandoffOnQueue`:599-710 | Different-owner acquire increments `ownershipCallbackGeneration`, bumps captureGeneration, clears `pendingCaptureSamples`, queues drain (cancel barge/flush, clear tap pool, ambient/speech/echo reset, remove tap, stop players, reset lanes/replay/external/postPlayback/forcedHold, clear modelResponding, invoke displaced replay completion); last release queues stopCapture+stopReplay | Engine graph/nodes stay alive across handoff (not torn down); capturedTurnPCM stays; `audioMeter.noiseFloor`/timers retained; same-owner acquire does NOT drain | `queuedReleaseStop` skipped when newer lease active (counters/tested); `drainForOwnershipHandoffOnQueue` runs only if expected lease current or nil; drain does NOT emit `PlaybackStateEvent(isPlaying:false)` when it stops playback (VM `isPlayingLiveAudio` can remain stale if handoff occurs without prior stopAll) |
| Stop / flush | `stopLiveSession:947-1024`, `flushLivePlayback:2762-2894`, `stopAll:1103-1106,1831-1848` | `stopAll` → `stopAllOnQueue`: ambient reset, clear pool, clear capture flags/pending samples/modelResponding, dsp clears converter if stale, `teardownEngineGraphOnQueue(preserveTurnAudio:false)` (stops nodes, disables VPIO, engine nil, lanes reset, replay gen++, clear captured PCM); `flushLivePlayback` → if active lanes, barge fade over `bargeInFadeOutMs` (25 ms default) via `mainMixerNode.outputVolume` steps, `finishPendingBargeFlushOnQueue` or immediate `performLivePlaybackFlushStopOnQueue` (stop player nodes, reset lanes, clear modelResponding, set `playbackEndedAtMs=now+tail`, `postPlaybackGateUntilMs=now+echoPostPlaybackGateMs` only if speaker active && !fullDuplex) | `stopCapture` only (manual turn keep-playing path) leaves playback lanes/replay and engine running; `flushLivePlayback` leaves engine running and doesn't clear restored volume if `pendingBargeFlushMixer` nil; `audioMeter.noiseFloor`; graph config settings | StopAll idempotent; `flush` idempotent via generation; `pendingBargeFlushWorkItem` finish path stops nodes before fade complete (intended); route deactivation in VM only when `deactivateAudioSession` true and no pending playback (or safety timer 20 s); `pendingDeactivateAfterPlayback` cleared on `maybeDeactivateAfterTrailingPlayback` |
| Replay (`playWavData`) | `LiveAudioEngine:2898-3111`; VM `replayTurn:1461-1537`, `speakAlternativeText:1539-1611`, `playReplayData:2819-2836` | `ensureEnginePreparedOnQueue`; decode WAV PCM in memory (`PCMCodec.decodeWavToFloat32PCM`) or temp file `AVAudioFile` + `AVAudioConverter` to 24k mono; stop previous `replayPlayerNode`; displace `pendingReplayCompletion`; set `isExternalPlaying=true` before schedule; completion sets false + `externalPlaybackEndedAtMs=now+tail` | Replay node single; engine retains `replayGeneration`; completion callback invoked on displacement; `stopReplay` sets postPlayback gate if playing; offline `AVSpeechSynthesizer` is separate external playback via VM init callback `:163-165` | Multiple replay requests supersede previous cleanly via generation; if a temp WAV file write fails error path calls onComplete; play path uses `node.play()` before scheduleBuffer; echo shield treats external playback active; `offlineService.onSpeakingStateChanged` only wired in VM init (if nil offline service, no external flag) |
| Reconnect (soft WS retry) | `LiveWebSocketClient.handleSocketFailure:800-938` → `onReconnecting` → VM `:1730-1762` | VM clears `turnBuffer`/`activeTurns`/signatures/handshake/playbackProgressTracker/captured turn PCM; sets liveState `.reconnecting`; `runtimeEchoLeak=false`; no engine teardown; engine keeps capture tap running and playback lanes/replay active | Playback lanes, current `isPlayingLiveAudio`, `isExternalPlaying`, `audioMeter.noiseFloor`, `runtimeEchoLeak` cleared, offline synthesizer playback; `capturedTurnPCM` cleared | F4-02: lanes not flushed (overlaps F6-04); `onReconnecting` callback per attempt is uncoalesced MainActor Task; new server turn IDs reuse 1; capture continues sending audio before ready via handshake buffer (`ManualHandshakeBuffer` bounded) |

---

## Required Matrix 3 — Leak / duplication audit

| Resource / hook | Create / install sites | Remove / reset sites | Can it stack across restarts/route/interruption? |
|---|---|---|---|
| `AVAudioEngine` + 6 attached nodes (`splitMixer`, 3 live player nodes, replay player, TimePitch) | `ensureEnginePreparedOnQueue:1378-1416` (new engine only when `engine == nil`; existing running reused) | `teardownEngineGraphOnQueue:1277-1295` stops/removes tap, disables VPIO, stops nodes, sets `engine=nil` and all node refs nil; called by `rebuildEnginePreservingStateOnQueue`, `stopAllOnQueue`, `stopMicModeProbeOnQueue` when idle | No node stacking: new engine created only after teardown sets nil; `rebuild` tears down first; `recoverAfterConfigurationChangeOnQueue` reuses existing engine without attaching new nodes |
| Capture tap (`inputNode.installTap(onBus:0,...)`) | `startCaptureOnQueue:1756`; probe `startMicModeProbeOnQueue:1792` | Every install path calls `removeTap(onBus:0)` first (`startCapture:1697`, probe `:1781`); `stopCapture:1814`, `stopAll` via teardown `:1277`, teardown itself `:1277`, probe stop when no capture/playback `:1809`, deinit `:585`, `stopCaptureAndExportManualWav`:1040, start failure `:1459` | Max one tap by construction; however `startCaptureOnQueue` early returns after removeTap on invalid `hwFormat`/converter (`:1700-1703`, `:1711-1713`) leaving prior `isCapturing` true with no tap (lead); `recover` failure removes tap and does not reinstall (catch `:1682-1689` only clears `isRunning`/probe, leaves `isCapturing`) |
| `AVAudioEngineConfigurationChange` observer | `installConfigChangeObserver:1592-1598` (new engine `:1450`; recovery if token nil `:1665-1667`) | Removes old token at start of install `:1588-1591`; start failure `:1455-1458`; teardown `:1271-1274`; deinit `:581-584` | No stacking: explicit token replace; note `configReconfigureWorkItem` is canceled before replace (`:1604`) and 80 ms debounce |
| `AVAudioConverter` capture | Initial `makeAudioConverter` in `startCaptureOnQueue:1711`; dsp handoff `:1737-1747`; lazy rebuild `:1976-1982` | `stopCaptureOnQueue` dsp `:1824-1828`; `stopAllOnQueue` dsp `:1842-1846`; `stopCaptureAndExportManualWav` dsp `:1064-1065`; overwritten on new start | Not accumulating: single `captureConverter` under dsp ownership; stale-generation frames rejected at `:1970-1974`; lazy rebuild replaces reference and old is released; note `stopCapture` condition `activeDspGeneration < nextGen` skips clear if a newer start already ran (correct) |
| `AVAudioMixerNode`/player nodes playback buffer queues | `AVAudioPlayerNode.scheduleBuffer` in `schedulePendingLaneBuffersOnQueue:2576` and replay `:3087` | Lanes reset via `PlaybackLaneState.resetForFlush` (generation++, buffers/chunks/activeBuffers cleared) at flush/teardown/handoff/recovery; `AVAudioPlayerNode.stop()` stops node queue (does it free scheduled completion closures? generation guard ignores stale completions) | **Buffer backlog stacks unbounded** in `pendingChunks` and player node scheduled queue across turns (F4-01: no cap/drop). Not across engine restarts: teardown/flush/recovery reset lane state and `stop()` player nodes. `replayPlayerNode` single-shot stopped before each new replay; previous completion displaced (`:2904-2912`) |
| Tap buffer pool | `prepareTapBufferPool:1219-1228` creates 12 `AVAudioPCMBuffer`s keyed by `TapBufferPoolFormatKey`; `acquireTapBuffer:1230-1247`; `recycleTapBuffer:1249-1256` | `clearTapBufferPool:1258-1263` at stopCapture, stopAll, teardown, `stopCaptureAndExport`; `recycleTapBuffer` caps `pooledCount < maxDspInFlight (12)`; pools keyed by format and overwritten on `prepareTapBufferPool` | Bounded to 12 pooled buffers total; however off-pool fallback allocates matching buffer per mismatch (`handleInputTapBuffer:1881-1889`) and recycles only up to cap; formats not seen by `prepareTapBufferPool` remain in `pools` until `clearTapBufferPool` (bounded total count but dictionary format entries bounded by actual hardware formats during a capture; cleared on stop). `dspInFlight` decremented in `defer` (`:1914-1920`) unless `self` deallocated (irrelevant to live singleton) |
| `AmbientSoundAnalyzer` stream analyzer/observer | `configure(format:)`: increments generation, replaces observation generator (`streamAnalyzer` + `observerProxy`) on analyzer queue (`:225-252`) | `reset()` clears `streamAnalyzer`/`observerProxy`/`configuredFormat` and increments generation (`:268-285`); deinit `removeAllRequests` (`:180-182`); configure removes old requests before replacing (`:233-235`) | No accumulation: old analyzer released and generation-guarded observer callbacks ignored (`:343`); `submitBuffer` serial queue with `inFlightBuffers < 4` drop (`:288-321`). `reset()` does not reset `latestNoiseFloor` (input to F4-04) |
| `AudioRouteController` NotificationCenter observers | Once in `init` → `installNotificationObservers:1015-1119` (6 tokens) | `RouteObserverTokenBag.deinit:15-24` removes all; controller singleton never deinit in production | No duplication (single controller, single init); **notification handlers spawn untracked `Task { @MainActor }`** with no coalescing/generation; back-to-back notifications can queue multiple MainActor tasks, but cannot duplicate observers |
| `AudioRouteController` tasks | `sharedAirPodsRecheckTask` (`:795-849`), `micModeProbeCleanupTask` (`:693-698`) | `cancelSharedAirPodsRechecks():787-791` called before scheduling and on apply non-shared, deactivate, global timer; `stopMicrophoneModeProbe():713-725` cancels cleanup task | Tasks cancel prior before replacement; not stacking. Probe cleanup guard uses `expectedGen` which is invalidated in current probe bug (F4-06) so cleanup task is never scheduled in broken path |
| Shared engine callbacks / ownership | `acquireOwnership:599-627` replaces all callback slots and increments generation under `stateLock`; `releaseOwnership:629-670` clears slots if lease matches; test seam extension (`:218-236`) same for provider mocks | `releaseOwnership` clears callbacks when current; stale release rejected (`ownershipLease == lease` guard); drain queued on different owner / queued stop skipped if newer lease | No duplicate callback slots (atomic single-owner swap; tested in `AudioEngineOwnershipLifecycleTests`). Note same-owner re-acquire does not drain old capture/playback because `requiresHandoff` only when `previousOwner != owner` (`:601-602,621-625`) |
| VM tasks around audio | `recordingTimerTask`, `manualCompletionDeadlineTask`, `activeManualFallbackTask`, `stalePruneTask`, `streamWatchdogTask`, `volatileDebounceTask`, `finalizedHoldTask`, `playbackProgressTask`, `carPlaySyncTask`, `pendingDeactivateSafetyTask` | `start*` methods cancel prior before assigning; `stopLiveSession:952-973` cancels all; `onReconnecting` cancels playbackProgress only; `maybeDeactivate`:1109-1112 cancels safety task | No timer/task stacking across manual cycles; `onReconnecting` does not cancel `volatileDebounceTask` while clearing `turnBuffer` (stale task may publish empty activeTurns later); uncoalesced `Task` per audio/WS callback is not canceled by generation (F7-05/F6-07 overlap) |
| `PlaybackLaneState` captured buffers / `capturedTurnPCM24k` | `enqueueLivePCM24kOnQueue:2388-2398` records PCM per turn; bounds `maxCapturedTurnPCMBytesPerTurn=2_400_000`, `maxCapturedTurnCount=8`, total `4_800_000` (`:369-371`, `enforceCapturedTurnPCMBounds:2334-2340`) | `takeCapturedTurnPCM24k:1081-1086` removes per turnComplete; `clearCapturedTurnAudio` clears; teardown clears unless `preserveTurnAudio`; handoff/drain resets playback lanes but not captured map until stopAll | Captured map bounded 8 turns/4.8 MB; `capturedTurnOrder` deduplicated/LRU; lane `pendingChunks`/`activeBuffers` not bounded (F4-01); captured map survives reconnect? cleared by `clearCapturedTurnAudio`; manual replay cache `ttsCache` bounded 24/16 MB (`VM:62-65,2848-2864`) |
| `silenceBase64Cache` | `cachedSilenceBase64OnDspQueue:1942-1952` keyed by sampleCount; clears when count > 8 | lives on dspQueue; cleared when >8 entries | Bounded ≤9; no growth |
| `dspInFlight` / tap drop counters | `handleInputTapBuffer:1857-1869`; cap 12 | decrement in dsp block defer `:1916-1919`; error paths decrement manually | No positive leak of count; drops silently at 12 in-flight (potential dropped syllables if dsp queue stalls; see leads) |
| Replay `pendingReplayCompletion` / `replayGeneration` | `playWavDataOnQueue:2904-2913,3075-3084` | displaced completion invoked; teardown/recovery/reset clear and invoke displaced; completion checks generation | Single slot, cleanly displaced; recovery also invokes displaced completion (`:1637-1648`) |
| Test hooks / `Mutex` callback state | `onStateChanged` lease-scoped (`LiveAudioEngine.swift:155-157, 611-612, 637-639`); `setStateChangeListener` legacy test seam (`:1152-1154`); diagnostics counters `modelRespondingTimeoutCount`, `ownershipHandoffCount`, `queuedRelease*`, `tapDropCount`, `tapBufferPoolFallbackAllocationCount` (`:486-513`) | Counters monotonic for engine lifetime; test seam listener replaced by `acquireOwnership` | No production stack; test seam from `AudioEngineOwnershipLifecycleTests` verifies callback clearing; counters grow unbounded but are diagnostic only |

---

## Required Matrix 4 — Sample-rate / channel-count matrix and mismatch analysis

| Scenario / route | `AVAudioSession` config (source) | `hwFormat` seen by tap (`inputNode.outputFormat(forBus:0)`) | Client capture target (`startCaptureOnQueue:1705-1710`) | Server declared `inputSampleRate` (`buildSessionStartOptions:2592,2625`) | Resampling / channel map | Echo / duplex implications |
|---|---|---|---|---|---|---|
| Built-in speakerphone / built-in mic, default tabletop | playAndRecord / voiceChat / defaultToSpeaker + allowBluetoothHFP, pref 48 kHz, IO 10 ms (`AudioRouteController:728-740`) | likely 48 kHz mono/stereo (VPIO can report multichannel or 24/48 kHz); `hwFormat.channelCount` guarded >0 | 16 kHz mono Float32 (`narrowbandMode` false) | 16,000 (`activeSessionSampleRateHz` set 16k at start if not narrowband) | `AVAudioConverter` hw→16k mono; `channelMap=[0]` if input>1 ch (`:1934-1939`); lazy rebuild on format change (`:1976-1982`); HPF reconfigured for target 16k | VPIO enabled if `aecConfirmedOn=true`; full-duplex true for Soniox Auto; 65 Hz HPF; speech gate uses noiseFloor (F4-04) |
| Bluetooth HFP CVSD 8 kHz (narrowband) | Same tabletop/headset profile (`allowBluetoothHFP`); session sampleRate reported 8 kHz → `isNarrowbandHardware=true` (`isNarrowbandSampleRate:338-344`, `refresh:963-967`) | 8 kHz mono (1 ch) HFP | 8 kHz mono (`narrowbandMode=true` via `activeSessionSampleRateHz<=8000` or hardware) | 8,000; `handleAudioRouteDidChange:499-509` reconnects WS (`forceReconnect(.sampleRateChanged)`), syncs config, restarts capture | 8k→8k or converter 8k↔16k if hw reports differ; channelMap not set (mono); converter lazy rebuilt on SCO rate changes (`:1979-1982`) | Bluetooth `isBluetoothRoute=true` widens echo decay (`requiresEchoWidening` true, config decay 540/1180 in `syncAudioConfig:2680-2700`); narrowband 8k still VPIO (`aecConfirmedOn` default true); speech gate frame size 160 (20 ms) because `captureSampleRate=8000` |
| Bluetooth HFP mSBC 16 kHz (wideband) | Same profile; session sample rate 16 kHz → `isNarrowbandHardware=false` (explicit test `NativeAudioUpgradeTests:47-59`) | 16 kHz mono HFP | 16 kHz mono | 16,000 | 16k→16k; no converter change needed | Still Bluetooth → echo decay widened; no sample-rate WS reconnect |
| A2DP/headphones + built-in mic (`.sharedAirPods`) | playAndRecord / **default** (no voiceChat) / defaultToSpeaker + allowBluetoothA2DP, preferredOutputChannels 2, preferredInput built-in mic (`AudioRouteController:745-777`) | built-in mic 48 kHz mono; output stereo 2ch A2DP | 16 kHz mono (config `narrowbandMode` false unless active rate 8k) | 16,000 | Built-in mic →16k mono; output engine graph stereo24k/splitMixer; stereo split uses pans `spkNode.pan=1.0`, `earNode.pan=-1.0` (`LiveAudioEngine:1546-1549`); `applyRouting` resets channel map if previously applied | `syncAudioConfig:2704-2709` forces `aecConfirmedOn=false`, `voiceProcessingAGC=false`; engine rebuilt without VPIO; full-duplex disabled (`aecActive=false`), echo shield half-duplex; earbudOnlyMode in `processQueued:2169-2170` suppresses shield for headphone playback |
| DualRoute Whisper (speaker + earbuds) | multiRoute / dualRoute / allowBluetoothHFP + farFieldInput; pref 48 kHz IO 10 ms; built-in mic polar configured (`AudioRouteController:519-545`) | built-in mic 48/24/16 kHz depending route; output multichannel topology from `session.currentRoute.outputs` + `session.outputNumberOfChannels` reconciled (`DualRouteChannelTopology:54-99`) | 16 kHz mono (or 8k if narrowband hardware) | 16,000 (or 8,000 narrowband) | HPF target rate; output channel map built from topology (`buildSplitChannelMap:127-137`) via `kAudioOutputUnitProperty_ChannelMap` (`LiveAudioEngine:1502-1544`); matrix supports speaker channels + earbud channels; restore nil map on non-split (`:1555-1582`) | If `supportsIndependentSplit=false` → `dualRouteSplitActive=false` (`syncAudioConfig:2651-2652`) and bus fallback `.defaultBus`; `earbudOnlyMode` bypasses echo shield for earbud-only playback (`LiveAudioEngine:2169-2170`); `hasEligibleSecondaryDevice` accepts USB input but topology `compute` does not classify `.usbAudio` as earbud (mismatch edge, see leads) |
| CarPlay / Car Audio | playAndRecord / voiceChat / allowBluetoothHFP + defaultToSpeaker; pref 48 kHz; prefers `.carAudio` input after activation (`AudioRouteController:854-869`) | car mic could be 8/16/24/48 kHz; profile selects `carAudio` input; `isNarrowbandSampleRate` includes car route (`<=8k`) | 16 kHz mono by default; 8 kHz if car route reports <=8 kHz narrowband | 16,000 normally; 8,000 if narrowband; `handleAudioRouteDidChange` updates rate + force reconnect on mismatch | Converter hw→target; car mic may switch built-in→car input after activation, triggers route/config change and lazy converter rebuild; output stereo 2ch via main mixer | VPIO enabled with `.voiceChat`; full-duplex policy depends on `isVoiceProcessingActive` + Soniox model; car route `isExternalPlaybackRoute` true (outputs has `.carAudio`) → `requiresEchoWidening` decay 540/1180; CarPlay profile auto-switch `syncAutoCarAudioProfileIfNeeded` reconfigures session on connect/disconnect (`AudioRouteController:979-1013`) |
| Offline fallback / replay WAV (24 kHz TTS / WAV arbitrary rate) | Existing live route session; replay calls `ensureActive` (`VM:2819-2827`) | Not capture; decode `PCMCodec.decodeWavToFloat32PCM` gives source rate/channels; fallback `AVAudioFile` for non-WAV | Playback target fixed `liveMono24k` | n/a | `playWavDataOnQueue:2953-3069`: PCM WAV → Float32 source format; if not 24k mono converts via `AVAudioConverter` into accumulated mono24k buffer; MP3/AAC fallback temp file + `AVAudioFile` read + converter; `AVAudioUnitTimePitch` rate clamp 0.5…2.0 | `state.isExternalPlaying=true` before play, completion sets `externalPlaybackEndedAtMs=now+hardwareTailMs`; echo shield shields external playback even in full-duplex; offline AVSpeechSynthesizer also sets same external flag via `OfflineTranslationService.onSpeakingStateChanged` (`VM:163-165`) |
| Offline transcriber input (`OfflineTranslationService`) | No category change; uses active session via existing route | WAV from `stopCaptureAndExportManualWavBase64` wrapped at `captureSampleRate` (8k/16k) | n/a | n/a | `transcribeFloat32PCM` creates source format at passed sampleRate, `SpeechAnalyzer.bestAvailableAudioFormat`, converts via `AVAudioConverter` or SFSpeechRecognizer temp WAV (`OfflineTranslationService:572-605,785-872`) | No echo state; synthesizer uses app audio session (`usesApplicationAudioSession=true`, line 122); `speak`/`stopSpeaking` hook engine `setExternalSpeechActive` (`OfflineTranslationService:874-917`, `VM:163-165`) |

**Sample-rate / channel conclusions:**
- Rate consistency between capture target and server declaration is structurally enforced by `activeSessionSampleRateHz` in `syncAudioConfig` (`VM:2643-2648`) and `buildSessionStartOptions` (`:2592,2625`); route handler (`:499-509`) forces reconnect when desired 8k/16k changes.
- Converter staleness after route/SCO/VPIO renegotiation is explicitly handled by lazy `formatsMatch(inputBuffer.format, existing.inputFormat)` rebuild with `channelMap=[0]` (`LiveAudioEngine:1970-1985,1934-1939`), and tap uses `format:nil` to avoid explicit hardware-format assertions (`:1754-1756`). No confirmed static converter-stacking bug found.
- The confirmed audio degradation in this shard is not a sample-rate conversion mismatch; it is lane backlog (F4-01), reconnect stale playback (F4-02), cancel-latch stale audio (F4-03), noise-floor poisoning (F4-04), echo policy (F4-05), plus config churn (F4-06/F4-07).
- Edge mismatch for leads: `hasEligibleSecondaryDevice` accepts `usbAudio` input as secondary (`AudioRouteController:895-901`), but `DualRouteChannelTopology.compute` only classifies `.headphones/.bluetoothHFP/.bluetoothA2DP/.bluetoothLE` as earbud output ports (`:105-117`), so a USB secondary device passes eligibility, activates `.multiRoute/.dualRoute`, but `supportsIndependentSplit` may be false and split silently falls back (no confirmed progression to minutes; static edge).

---

## Required analysis 5 — Echo / full-duplex analysis

| Mode / state | Behavior in code | Source |
|---|---|---|
| VPIO / hardware AEC | Enabled only when `desiredAec = state.config.aecConfirmedOn` and `configuredAecIntent != desiredAec` triggers rebuild. Enabled on `inputNode` after playback graph attached; sets AGC, input mute, ducking (`enableAdvancedDucking: true`, `.default`), muted-speech listener. `configuredAecIntent` guards infinite rebuild on routes that decline VPIO. Teardown disables VPIO before `engine.stop()`. | `LiveAudioEngine:1421-1445,1279-1281,1347-1360` |
| Session category/mode/options and AEC | Tabletop/headset/car use `.playAndRecord/.voiceChat` with `.voiceChat` mode; VPIO active; shared AirPods uses `.default` mode and config forces `aecConfirmedOn=false`/AGC false; DualRoute uses `.multiRoute/.dualRoute` (VPIO enabled by config default unless route behavior differs) | `AudioRouteController:728-740,500-512,519-545,745-777,854-869`; `VM:2704-2709` |
| Echo shield state machine | Half-duplex: shielded if `modelResponding` fresh (<4 s) or active live sources (unless fullDuplex/voiceOutputMuted) or external playback active; after playback ends, hard decayMin (360 ms default, 540 ms widened external/BT), then adaptive quiet settle to decayMax (920/1180 ms); quiet 60 ms. `forcedHoldUntilMs` shields; `postPlaybackGateUntilMs` folded into forced hold for non-fullDuplex (`LiveAudioEngine:2103-2109`). | `AdaptiveEchoShield:156-234`; `LiveAudioEngine:2102-2188` |
| Full-duplex policy | `isFullDuplexLiveSession`: `duplexMode` dev override `half-duplex`→false / `full-duplex`→auto only; `auto`: requires `aecActive` and no `runtimeEchoLeak`, `turnMode=="auto"`, model prefix `soniox-`/`soniox_`. `effectiveAec = cfg.aecConfirmedOn && (liveMode == nil || audioEngine.isVoiceProcessingActive)`. When fullDuplex: shield ignores `modelResponding` and active live sources; only external playback/external tail and forced hold shield; live playback decay timestamp ignored (`playbackEndedAt` uses only `externalPlaybackEndedAtMs`). | `AdaptiveEchoShield:98-108,162-168,182-196`; `VM:2711-2721,2148-2151` |
| Echo leak downgrade | Server `echo_leak` health event sets `runtimeEchoLeak=true`, `diagnostics.isFullDuplex=false`, sync config; latch cleared on any `handleAudioRouteDidChange` (`runtimeEchoLeak=false`), `applyAudioProfile`, startAutoLive, onReconnecting, media reset. Server side emits `echo_leak` on consecutive-turn oscillation in `unifiedLiveBridge.ts:1350-1390`; echo guard drops exact same-turn echoes (`shouldDropAsEcho`). | `VM:2148-2151,485-489,398,707,1754,583`; server `unifiedLiveBridge.ts:1350-1390` |
| Speech gate during playback | `playbackActive = speakerAudioPlaying || isExternalPlaying`; in full-duplex live speaker audio `playbackActive=true` so gate uses playback thresholds; `playbackRmsMin` = 0.004 when `whisperSafe && aecConfirmedOn` else 0.022; floor mult 1.8 vs 3.5; playback onset 80 ms; pre-roll trimmed to 100 ms playback limit; controlled onset `consecutiveSoftMs` resets on playback onset; quiet bleed suppression via threshold. Gate bypasses shield only when not shielded; in full-duplex shield not active. | `LiveAudioEngine:2171-2188,2240-2258,2102-2115`; `LiveSpeechGate:289-301,307-341,415-444` |
| Post-playback gate timing | Live lane end: `playbackEndedAtMs = now + hardwareTailMs` (only if `kind != .earbud && !stereoEarbudSplitActive`, `LiveAudioEngine:2609-2615`; deferred drain finalize `:2715-2717`); flush sets `playbackEndedAtMs` if speaker lane active and `postPlaybackGateUntilMs = now + min(800,echoPostPlaybackGateMs)` only if `!fullDuplex` (`:2872-2879`); external replay end sets `externalPlaybackEndedAtMs=now+tail` (`:3093-3095`); `stopReplayOnQueue` sets post gate `<max 800ms>` if was external playing && !fullDuplex (`:3118-3126`); `setExternalSpeechActive(false)` sets external tail (`:719-722`). | `LiveAudioEngine:2609-2615,2715-2717,2872-2879,3093-3095,3118-3126,719-722` |
| Hardware latency tail | `outputLatencyMs = min(480, max(floorMs, (ioBuffer+outputLatency)*1000))`; floor 260 BT, 240 car, 120 built-in; used as `cfg.hardwareTailMs` and diagnostics; BT/external playback route widens echo decay (`requiresEchoWidening`) | `AudioRouteController:928-932,971-973`; `VM:2642,2680-2700` |
| Ambient/noise adaptation feedback | `noiseFloor` used for gate thresholds and `AmbientSoundAnalyzer` noisy latch (noiseFloor>=0.018); prefilled from `audioMeter`; manual mode raises it (F4-04); playback/shielded frames freeze it in auto. | `LiveAudioEngine:2117-2130,2190-2206,2258`; `AmbientSoundAnalyzer:84-103` |
| Barge-in / external speech | `flushLivePlayback` fades `mainMixerNode` over `bargeInFadeOutMs` (25 ms default) then stops players; `setForcedHold(150ms)` in `.bargeIn`; no turn latch so late audio re-arms playback/gate (F4-03); offline `AVSpeechSynthesizer` sets `isExternalPlaying` via `OfflineTranslationService.onSpeakingStateChanged` → engine `setExternalSpeechActive` (`VM:163-165`, `LiveAudioEngine:714-727`); `stopSpeaking` called on stopLive flush (`VM:984`) and stopReplay (`:1616`). | `LiveAudioEngine:714-727,2762-2894`; `OfflineTranslationService:874-958`; `VM:927-936,1613-1619` |

**Echo/full-duplex findings:** F4-03 (late cancellation re-enables playback/clears post gate), F4-05 (full-duplex bypass/latch reset), F4-04 (noise-floor threshold drift hurts gate/echo discrimination). No missing voice-processing call is omitted on tabletop/headset/car; the only explicit VPIO-off mode is shared AirPods by design (in-ear assumption) and simulated/dev AEC-off fallback. No duplicate `setVoiceProcessingEnabled` calls; it is set true once during new-engine preparation and false at teardown/catch. `setMutededSpeechActivityEventListener` is set once per engine; old engine deallocated on teardown.

---

## Required analysis 6 — Playback pile-up math

**Constants / units:**
- Live TTS format: 24 kHz mono Int16 PCM (2 bytes/sample) = **48,000 bytes/s PCM**, **96,000 base64 chars/s** (4/3 expansion); 20 ms = 960 bytes; 1 s = 48,000 bytes.
- Server Soniox TTS coalescing floor: 4,800 bytes = **100 ms** per emitted chunk, timer flush at 60 ms while below floor (`sonioxTtsClient.ts:21-27`).
- Server `SpokenAudioTurnSequencer`: per-turn 4,000 chunks, 6 queued turns, 400 total queued chunks (`sonioxDuplexLogic.ts:912-914`). Minimum queued audio at full cap = 400 × 100 ms = **40 s** (larger chunks/more per turn only increase).
- Client first-burst cushion default: 110 ms (`playbackFirstBurstCushionMs`, `AudioConfig` `LiveAudioEngine.swift:113`, KhuuModels `:1125`); onset ramp default 200 ms (`:113`); barge fade 25 ms; `AVAudioPlayerNode` drains scheduled buffers at 24 kHz real time; no playback speed factor/trim on live lane.
- Web bound (for comparison): `MAX_LIVE_PLAYBACK_BACKLOG_SEC = 4.0` (`useLiveVoiceSession.ts:359,1315-1319`). iOS has no equivalent bound.

**Arrival vs consumption:**
- For one burst of audio duration `A` delivered over wall interval `T`, playback lead change is `ΔL = A − T` (when `T` is short relative to A). A 40 s burst arriving in one WS loop (`T ≈ 0`) sets `L = 40 s`; the queue takes 40 s of real time to drain.
- If TTS generation runs at `k`× real time continuously (`A = k·T`), lead grows at `(k − 1)` s per second: at `k=2`, +60 s lead per minute of continuous speaking; at `k=1.25`, +15 s/min. Even if average `k≈1`, overlapping turns and network stalls create bursts with `A ≫ T`, and every drained queue is followed by another overlapping burst (server sequencer releases queued turns only when previous turn completes; overlapping speech in Auto Live is common).
- `enqueueLivePCM24kOnQueue` schedules a new `AVAudioPCMBuffer` per chunk once `turnActive` (every `.audio` frame triggers `schedulePendingLaneBuffersOnQueue` at `:2407-2417`), so `activeBuffers` count grows by chunk count. At 100 ms coalesced chunks, a 40 s burst = 400 scheduled buffers; at 20 ms chunks = 2,000 buffers.
- Memory: 40 s × 48,000 B/s = **1.92 MB** live PCM (plus `AVAudioPCMBuffer`/closure overhead), well below memory pressure; the problem is latency/gating, not OOM. In `capturedTurnPCM24k`, per-turn cache capped at 2.4 MB = **50 s** at 24k mono (`LiveAudioEngine:369`); 8 turns/4.8 MB total, so cache bounds do not bound the player lane.
- Playback start gating: after first 110 ms cushion, first buffer emits `isPlaying=true`; lane stays `isActive` while `activeBuffers>0` (all scheduled buffers) or pending chunks; completion only decrements one per `.dataPlayedBack`; when `modelResponding` true after lane empty, deferred drain grace is 220 ms with 200 ms timer reschedule (`:2667-2760`), but while 400 buffers are scheduled the lane never drains.
- Microphone impact: for the entire 40 s lead, `processQueuedCaptureFramesOnDspQueue` at 20 ms frame cadence sees `speakerAudibleBuffers ≥ 1` (lane active) → `shieldDecision.shielded=true` in half-duplex → emits cached 80-byte silence (`silenceBase64(sampleCount: frame.count)`) and `continue` (`LiveAudioEngine:2208-2237`). That is **2,000 consecutive 20 ms frames (40 s) of silence** sent upstream. If the user speaks during the backlog, the server receives silence, cannot transcribe; when backlog clears, only later speech is heard, and any user repetition adds new turns/queries.
- Reset comparison: `turnComplete` only calls `notifyTurnCompleted` + captured-PCM take (`VM:2041-2045`); `.bargeIn` dev-gated default false (`VM:2132`, KhuuModels `:1155-1159`, server default false `devSettings.ts:213`); route/engine config recovery resets lanes (drops audio) but does not bound arrival; `stopAll` resets lanes/engine and is only called on OFF/ON, explicit stop, reconnect? (reconnect does not, F4-02), mode switches, interrupt flush.
- Quantified examples:
  - 3 overlapping Auto Live turns queued behind a 10 s turn at 100 ms chunks: server holds up to 400 chunks/40 s; on current turn complete, releases 30 s queued audio in one burst → client 30 s lead → 1,500 frames of silence upstream while translations play.
  - Conversational overlap of one turn per 4 s (user repeats/backchannels) with 6 s TTS each and 25% TTS faster-than-realtime: effective arrival 1.25×, queue lead grows ≈ +60 s/min if turns keep overlapping while previous plays (server holds up to 6 turns, 40 s). Even a single 40 s burst locks mic for 40 s; by the time it drains, the next overlap adds another burst.
  - CarPlay route adds `outputLatencyMs` floor 240 ms only to decay tail, not queue drain; same player lane/AVAudioPlayerNode output. CarPlay connection/disconnection can trigger `scheduleConfigRecovery` clearing lanes (drops queued audio) but not backlog during a connected session.

---

## 7. Additional verified audio-domain defects (outside primary S1/S2/S3 accumulation chain)

These are deterministic code defects in assigned audio files; included with evidence bar fields and honest symptom mapping.

### F4-06 — Idle Mic Mode picker aborts due to probe-generation invalidation; active session retained
See full detail above. **Confidence:** High for code behavior. **Symptoms:** None direct in accumulation; indirect S1/S2 (cannot enable Voice Isolation to reduce echo; active `playAndRecord` session remains desired-active and can be re-applied on route events). **Primary lines:** `AudioRouteController.swift:659-703, 713-725, 469-470`. **Minimal fix:** fresh probe token after `ensureActive`, track probe-only session activation and deactivate on stop; regression test.

### F4-07 — Shared AirPods fallback re-enters apply on every ensureActive
See full detail above. **Confidence:** Medium. **Symptoms:** S1-Live/S2-CarPlay conditional (Shared AirPods profile selected without stereo headphones; repeated replay/interruption/foreground events tear down/reactivate session + engine config recovery + cumulative ~4.0 s delayed tabletop switch). **Primary lines:** `AudioRouteController.swift:458-466, 548-571, 745-770, 795-849`; callers `VM:561,585,627,1491,1524,1565,1598,2826`. **Minimal fix:** `isSharedAirPodsFallbackSettled` flag / avoid re-apply until device/foreground change; tests via state seam.

---

## Leads not meeting evidence bar / unproven runtime conditions

1. **Duplicate interruption `.began` overwrites `wasAutoMutedByInterruption`** — `ConversationViewModel.handleAudioInterruption:531-567`: first `.began` sets `wasAutoMutedByInterruption = !isMicMuted` then `isMicMuted=true`; a second `.began` before `.ended` computes `!true=false`; on `.ended(.shouldResume)` `setMicMuted(false)` is skipped, leaving engine `isMuted=true` and `handleInputTapBuffer` rejecting all frames. Missing proof: iOS can deliver back-to-back `.began` notifications without an intervening `.ended` in normal CarPlay/call/Siri contention; also this is a stuck-mute failure rather than gradual minutes-scale degradation. Fix candidate: guard `if !isInterrupted` or OR the flag.
2. **Config-change recovery discards all queued playback + failure leaves stale capture flags** — `recoverAfterConfigurationChangeOnQueue:1616-1691` stops all player nodes and `resetForFlush()` lanes (queued TTS dropped) on any `AVAudioEngineConfigurationChange`; catch only clears `isRunning`/probe flag, leaving `state.isCapturing=true`/`isMicModeProbeActive` stale and tap absent. `startCaptureOnQueue:1700-1713` also returns after `removeTap` on invalid format/converter without clearing `isCapturing` or generation. Missing proof: frequency/composition of hardware config-change events on CarPlay/Bluetooth over a multi-minute session (would need device instrumentation), and reproduction of format-unavailable error in the field.
3. **`handleInputTapBuffer` drops input frames at `maxDspInFlight=12`** — `LiveAudioEngine.swift:271,1857-1869`: when dspQueue occupancy ≥12 (240 ms at 20 ms taps) frames are dropped and `tapDropCount` incremented silently. Missing proof: that dspQueue service time grows past 240 ms over minutes in production (UI hop is non-blocking, SoundAnalysis is offloaded); no device trace showing tap drops/audio gaps. Fix candidate: adaptive backpressure/larger ring or prioritize capture path; surface drop diagnostics.
4. **DualRoute USB secondary classification mismatch** — `AudioRouteController.hasEligibleSecondaryDevice:895-901` accepts `.usbAudio` input, while `DualRouteChannelTopology.compute:101-124` does not classify `.usbAudio` output as earbud port, so `supportsIndependentSplit` can be false after activating `.multiRoute/.dualRoute`; split silently becomes `.defaultBus`. Missing proof this causes observable degradation vs. supported hardware; likely an edge mode bug.
5. **Route-change notifications not debounced/coalesced for non-category/override reasons** — `AudioRouteController.handleRouteChangeNotification:1121-1181` only dedupes `categoryChange`/`override` within 0.35 s if signature matches; other reasons each call `onRouteDidChange` and may reapply SharedAirPods/DualRoute. Combined with VM per-notification `Task @MainActor` and CarPlay surfaces sync, bursty route notifications could amplify main-thread load; missing proof of actual notification storm frequency and measurable degradation on hardware.
6. **`LiveAudioEngine.teardownEngineGraphOnQueue` does not reset `playbackEndedAtMs`/`externalPlaybackEndedAtMs`/`forcedHoldUntilMs`** (only `postPlaybackGateUntilMs=0`; drain handoff resets them at `:700-703`). Stale monotonic timestamps are normally far older than decay windows on next start; only immediate restart within decay window could conservatively shield briefly. No confirmed degradation; note for lifecycle hygiene.
7. **`AmbientSoundAnalyzer.reset()` does not reset `latestNoiseFloor`** (`AmbientSoundAnalyzer.swift:268-285`); contributes to F4-04 persistence, but separate behavior not independently promoted.
8. **`OfflineTranslationService` audio session** — `usesApplicationAudioSession = true` with no category configuration; relies on `AudioRouteController` active playAndRecord session. `stopSpeaking`/`speak` hooks external speech flag correctly; no confirmed leak beyond `stopLiveSession` idle media reset branch (`ConversationViewModel.handleMediaServicesReset:592-594`) setting `replayingTurnId=nil` without stopping offline synthesizer or replay (AppContainer calls `sharedAudioEngine.stopAll` but not `offlineService.stopSpeaking`). No progressive degradation proof; potential stuck external flag if media reset during offline speech.

---

## Cross-shard handoffs

| Handoff | Evidence file:line | Recipient / reason |
|---|---|---|
| Server multi-turn audio burst feeds client playback backlog | `backend/src/utils/sonioxDuplexLogic.ts:912-914,994-995,1034-1044`; `backend/server/sonioxTtsClient.ts:21-27,637-694` | `inv-queues-latency` (F4-01 server-side queue/drain pacing); server-side frames are emitted in a tight loop with up to 40 s queued audio. |
| Soft reconnect doesn't flush playback lanes | `Khuu/Audio/LiveAudioEngine.swift:1135-1149,2401-2404`; `Khuu/Features/Session/ConversationViewModel.swift:1744-1754` | `inv-network-recovery` — overlaps its **F6-04**; this shard adds engine-side mechanism (no lane/replay reset, no session/turn tag, `isExternalPlaying` retained). |
| Cancelled-turn latch absent vs web | `ConversationViewModel.swift:927-936,2022-2029,2131-2136`; `LiveAudioEngine.swift:2342-2361`; `useLiveVoiceSession.ts:1937-1980,4961-4964` | `inv-queues-latency` / `inv-network-recovery`: late audio after cancel/stop; potential server cancel frame drop when socket not ready. |
| Playback state callback bypasses CarPlay sync throttle | `ConversationViewModel.swift:1626-1663` calls `syncCarPlaySurfaces(immediate: true)` on every playback start/end; `:2784-2807` 120 ms coalescing only for non-immediate | `inv-carplay` / `inv-ui-lifecycle`: on each playback state edge, immediate full CarPlay snapshot + NowPlaying/LiveActivity work. |
| Capture UI MainActor task per audio frame | `ConversationViewModel.swift:1823-1868`; `LiveAudioEngine.swift:1954-1968,2136-2163,2261-2288` | `inv-ui-lifecycle` (F7-05): 20 Hz + edge-triggered uncoalesced tasks; our audio meter/throttle constants confirm cadence. |
| Shared AirPods fallback/session re-apply + CarPlay profile churn | `AudioRouteController.swift:432-453,458-466,547-573,745-777,795-849,979-1013,1121-1181` | `inv-carplay`: route/auto profile switching can trigger repeated session reconfigurations and `onRouteDidChange`; F4-07 conditional when sharedAirPods fallback; F4-06 idle session leak makes `isSessionDesiredActive` true so foreground/CarPlay route changes auto-apply while idle. |
| Echo/full-duplex server guard only emits echoLeak on oscillation; client latch reset on route changes | `ConversationViewModel.swift:485-489,2148-2151`; `backend/server/unifiedLiveBridge.ts:1350-1390,1642-1658`; `backend/src/utils/echoShieldLogic.ts:53-74` | `inv-context-accuracy` (server echo guard/feedback loop) and `inv-cycle-diff` (runtimeEchoLeak reset vs manual cycle); server logs echo-dropped turns/telemetry. |
| `handleMediaServicesReset` / reset path clears captured TTS via AppContainer stopAll but not offlineService speaking | `AppContainer.swift:309-317`; `ConversationViewModel.swift:582-595`; `LiveAudioEngine.swift:1135-1149,1309-1314` | `inv-cycle-diff` / `inv-network-recovery`: reset matrix (what survives media reset/reconnect). |
| `LiveAudioEngine` route/manual noise floor and converter/tap invariants | `LiveAudioEngine.swift:1219-1263,1693-1773,1934-2039,2117-2290` | `inv-queues-latency`: DSP queue complexity/drop cap; F4-04 noise floor; tap pool bounds. |
| `NowPlayingSessionController` has no `AVAudioSession` calls | `Khuu/Audio/NowPlayingSessionController.swift:1-43,78-156` | `inv-carplay`: confirmed it does not change audio session/category/route; only MPRemoteCommand/NowPlayingInfo. |

---

## Verification / self-check

- All listed line numbers were checked against `nl -ba` outputs during this read-only audit (no source/test files modified; no git state changes; only `audits/_swarm/04-audio-echo.md` written).
- `Khuu/Audio/AudioBufferTransferBox.swift` is a 12-line synchronous transfer wrapper around `AVAudioPCMBuffer` (`:6-11`); no buffering/state retention beyond call scope.
- `PCMCodec.swift` pure utilities verified for WAV header/fade/silence math; no accumulation state (bounded by caller).
- `AmbientSoundAnalyzer.swift` checked for observer/stream analyzer lifetime and in-flight caps (bounded 4, generation-guarded); `noiseFloor` retention noted under F4-04/leads.
- `NativeAudioControls.swift` is SwiftUI/AVKit route-picker + mic-mode button UI only (no engine/session code).
- `Khuu/App/Info.plist` verified `UIBackgroundModes audio` (`:88-91`), CarPlay scene (`:69-87`), usage descriptions (`:43-57`).
- Unavailable on host: Xcode/iOS SDK/simulator/device/CarPlay hardware/audio session/AVAudioEngine runtime; all mechanisms are static code proofs. Hardware-dependent items are separated as leads with missing proof stated.
