# 02 — Buffers, Backpressure & Latency Creep

**Investigator:** `inv-queues-latency`
**Method:** static source audit only. No builds, no device/simulator run, no audio/CarPlay hardware. All line numbers verified against branch `audit/degradation-swarm` @ `bb5e96b`.
**Scope:** mic tap → DSP queue → capture frames → WS send → server STT/translation/TTS → WS receive → `ConversationViewModel` → `turnBuffer`/`activeTurns` → TTS playback lanes → speaker, plus bounded/unbounded queues and per-chunk/per-token work.

### Assumptions used for growth math

- **A0 (nominal):** active Auto Live, 16 kHz mono capture, 20 ms frames/tap = 50 frames/s, 24 kHz mono PCM16 TTS = 48,000 B/s = 100 ms chunks (4,800 B PCM / ~6,400 B base64) emitted at 10 chunks/s, TTS playback at 1.0× real time, 6 translated turns/min.
- **A1 (backlog / creep):** translated TTS audio produced per wall-minute exceeds playback by **15%** (`r = 1.15`), or a queued server turn burst is emitted. Then queue duration grows `0.15 × elapsed`: 90 s at 10 min, 270 s at 30 min, 540 s at 60 min; PCM16 backlog = 4.32 / 12.96 / 25.92 MB; retained float32 playback buffers ≈ 8.64 / 25.92 / 51.84 MB.
- **A2 (gathering):** 16 kHz mono gathering session, target `th`, one 4 s turn per 10 s, valid speech RMS/voiced.
- All code-derived numbers are estimates from the cited constants; they are not runtime measurements.

---

## Summary table — Confirmed findings

| ID | Confidence | Symptoms | Primary file:line | One-line mechanism |
|---|---|---|---|---|
| F2-01 | High | S1-Live, S2-CarPlay, S3-Network | `Khuu/Audio/LiveAudioEngine.swift:2401-2411, 2548-2576` | Client playback lane + `AVAudioPlayerNode` have no queue bound/drop/pacing; server emits TTS in unpaced bursts and flushes up to 400 queued chunks synchronously, so any production > playback surplus accumulates until flush/manual cycle. |
| F2-02 | High | S3-Network, S1-Live, S2-CarPlay | `Khuu/Features/Session/ConversationViewModel.swift:1730-1761` | Soft reconnect clears tracking/turn state but never flushes `LiveAudioEngine` playback lanes/player nodes; old-session audio keeps playing and new audio queues behind it; only OFF/ON (`stopLiveSession` → `stopAll`) clears it. |
| F2-03 | Medium | S1-Live, S2-CarPlay | `Khuu/Protocol/LiveWebSocketClient.swift:645-707`; `Khuu/Features/Session/ConversationViewModel.swift:1719-1722`; `Packages/KhuuCore/Sources/KhuuCore/Reducers/LivePlaybackProgressTracker.swift:61-95` | Receive loop spawns an unbounded `Task { @MainActor }` per server frame; per-chunk `playbackProgressTracker.recordChunk` scans an unbounded `entries` array, so backlog linearly increases MainActor work per frame and can invert producer/consumer rates. |
| F2-04 | Medium | S3-Network, S1-Live | `Khuu/Protocol/LiveWebSocketClient.swift:383-405, 749-759` | Audio frames are bounded/evicted, but control frames (`playback_progress`, `playbackState`) are never evicted; the pong watchdog treats any inbound frame as proof of life, so an outbound send stall with live inbound traffic lets control frames accumulate unbounded with full transcript text. |
| F2-05 | Medium | S1-Live | `backend/server/liveTranslators/sonioxDirectTurnTranslator.ts:994-1023`; `backend/src/utils/sonioxFastLiveLogic.ts:475-511`; `backend/src/utils/sonioxLiveLogic.ts:1558-1596` | Default Soniox pipeline re-validates the entire accumulated translation (`rawSonioxOutput`/`heldOutputPrefix`) and rebuilds/copies the entire assembler text on every delta/token: O(n²) per turn with no cap on turn text. |
| F2-06 | Medium | S1-Live | `backend/server/liveTranslators/llmTurnTranslator.ts:604-656`; `backend/server/geminiLiveTranslateBridge.ts:558-588`; `backend/server/geminiLiveNativeBridge.ts:648-674`; `backend/src/utils/translationGuardrail.ts:330-345` | LLM/Gemini-live paths run full-text `evaluateLiveOutputGate` (including synchronous `gzipSync`) and full-text “opening buffer” release checks per token; native/duplex/live-translate also rebuild `knownTerms()` and keep unbounded turn text, giving O(n²) token latency that only resets at turn completion. |

---

## Confirmed findings

### F2-01 — Unbounded, unpaced client playback queue fed by synchronous server audio bursts

**Evidence**

1. `Khuu/Audio/LiveAudioEngine.swift:2401-2411` — lane `pendingChunks` and `pendingSamples` have no capacity check; only a first-burst cushion is computed:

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
```

2. `Khuu/Audio/LiveAudioEngine.swift:2548-2576` — every extracted burst increments `activeBuffers` and is scheduled on the player node with no upper bound and no stale-drop policy:

```swift
        let (committed, speakerAudible): (Bool, Bool) = stateLock.withLockUnchecked { state -> (Bool, Bool) in
            var lane = self.laneState(in: &state, for: kind)
            guard lane.generation == burst.expectedGeneration else { return (false, false) }
            lane.rampSamplesApplied = rampApplied
            lane.activeBuffers += 1
            self.setLaneState(lane, in: &state, for: kind)
            // Shared AirPods routes both pan-split lanes to earbuds (no built-in speaker output).
            return (true, kind != .earbud && !state.config.stereoEarbudSplitActive)
        }
        guard committed else { return }

        if !burst.wasAlreadyActive {
            emitPlaybackState(
                PlaybackStateEvent(
                    isPlaying: true,
                    isSpeakerAudible: speakerAudible,
                    remainingMs: Int(round((Double(burst.sampleCount) / 24_000.0) * 1000.0)),
                    hardwareTailMs: burst.hwTailMs,
                    underrunCount: burst.underruns
                )
            )
        }

        if !player.isPlaying, let liveEngine = engine, liveEngine.isRunning {
            player.play()
        }

        let expectedGen = burst.expectedGeneration
        player.scheduleBuffer(buffer, completionCallbackType: .dataPlayedBack) { [weak self] _ in
```

`schedulePendingLaneBuffersOnQueue` also returns early before consuming `pendingChunks` when the engine cannot start (`2428-2434`), leaving `pendingChunks` unbounded during any transient engine-start failure while TTS chunks continue arriving.

3. `backend/server/unifiedLiveBridge.ts:899-920` — server writes every TTS chunk to the WebSocket immediately when the sequencer emits it; there is no gate on client playback progress or backlog:

```ts
  const audioSequencer = new SpokenAudioTurnSequencer({
    emitAudio: (turnId, chunk) => {
      if (closed || isAborted() || cancelledAudioTurnIds.has(turnId)) return;
      const now = Date.now();
      const targetLang = turnTargetLangById.get(turnId);
      const chunkDurationMs = estimatePcm16ChunksDurationMs(
        [chunk],
        SONIOX_TTS_SAMPLE_RATE
      );
      // If the downstream client socket rejected the chunk (backpressure drop),
      // do not advance echo/playback timelines for audio the client never received.
      const accepted = options.onAudioChunk(chunk, turnId, targetLang);
      if (accepted === false) return;
```

`backend/server/liveBridge.ts:1475-1481` forwards that directly to `sendJson({ type: 'audio', ... })`.

4. `backend/server/sonioxTtsClient.ts:637-661` coalesces TTS PCM only to `SONIOX_TTS_MIN_EMIT_PCM_BYTES = 4_800` (100 ms of 24 kHz mono PCM16, lines 22-27) and flushes immediately whenever that threshold is reached or after 60 ms; it does not pace to real time.

5. `backend/src/utils/sonioxDuplexLogic.ts:912-914, 944-963, 965-999, 1020-1048` — the server `SpokenAudioTurnSequencer` queues up to **400 chunks across up to 6 queued turns** (`MAX_QUEUED_CHUNKS_PER_TURN=4000` only per-turn; total cap `400`), and `advance()` emits all buffered chunks for the next turn in one synchronous loop:

```ts
        this.current = nextId;
        for (const chunk of entry.chunks) {
          if (this.current !== nextId) break;
          this.callbacks.emitAudio(nextId, chunk);
        }
```

At the 100 ms chunk size this is a single up-to **40 s** audio burst written to the client WebSocket with no pacing/ack gate. `complete()` is called by `emitTurnComplete` when TTS generation finishes (`unifiedLiveBridge.ts:999-1001`, called from translators at end of TTS generation, not at client playback end).

6. Client default barge-in cancellation is disabled: `backend/src/utils/devSettings.ts:213` `bargeInEnabled: false`, and `ConversationViewModel.swift:2131-2136` ignores server `.bargeIn` unless the client dev toggle is enabled. Client only flushes playback on manual interrupt/stop/mute, not on new incoming turn audio (`ConversationViewModel.swift:2022-2029`).

**Mechanism**

1. `LiveAudioEngine.enqueueLivePCM24kOnQueue` appends each server audio chunk to `lane.pendingChunks`, extracts it as an `AVAudioPCMBuffer`, increments `lane.activeBuffers`, and calls `player.scheduleBuffer`. The player node's scheduled-buffer queue is unbounded; `activeBuffers` has no cap.
2. The server's TTS pipeline is not paced to the client's playback clock; `SpokenAudioTurnSequencer.advance()` flushes queued turn audio in a tight loop, and `complete()` advances the sequencer on TTS **generation** completion, not on `playback_progress`/`audioEnded`.
3. Every turn's audio is therefore appended behind the previous turn's remaining playback. If the produced audio duration per wall-minute exceeds 1.0× playback (translation expansion, slow speech register, bursts, retries, or a 40 s queued-turn flush), the queue depth grows monotonically. There is no catch-up/skip/realtime-edge drop.
4. As the backlog grows, `LivePlaybackProgressTracker.entries` gains an unfinished entry per queued turn and never drops ahead-of-playback entries; per-audio-chunk main-actor work grows (see F2-03).
5. Stale translated speech plays while the user is speaking new input. In half-duplex this keeps the echo shield / speech gate in playback mode while the lane is active; in full duplex the delayed playback overlaps live mic input, and server `SpokenOutputEchoTracker` assumes playback starts/advances on the audio emission timeline (`backend/src/utils/sonioxDuplexLogic.ts:425-443`) so acoustic echo can be re-transcribed as new speech. The user experiences slower, stale, less accurate responses that keep worsening; only `stopAll`/`flushLivePlayback` (manual OFF/ON or explicit interrupt) resets the lanes (`LiveAudioEngine.swift:1265-1330, 2851-2893`).

**Why it worsens over minutes**

Playback consumption is fixed at 1× (48 KB/s of 24 kHz PCM16), while production is unbounded in a schema with no client feedback. With A1 (`r = 1.15`) the queued audio is 90 s at 10 min, 270 s at 30 min and 540 s at 60 min; 4.32 / 12.96 / 25.92 MB of PCM16 equivalents (`activeBuffers` ≈ 900 / 2700 / 5400 100-ms buffers). Even at `r = 1.0`, a single 400-chunk server burst leaves a persistent 40 s backlog because nothing ever skips ahead. It does not fail immediately: small turns drain, but excess accumulates every turn.

**Symptoms:** S1-Live, S2-CarPlay, S3-Network (after reconnect, see F2-02).

**Minimal root-cause fix sketch**

- Bound the client playback lane by queued duration/samples (e.g., 1.5–2.5 s) and implement live-edge behavior: when a new chunk would exceed the bound, drop/skip oldest scheduled audio (stop/recreate player node or track scheduled sample counts and trim stale pending chunks), emit an underrun/skip health event, and never let `activeBuffers` grow without bound.
- Flush or trim obsolete audio on a new turn/new utterance when appropriate, and make `enqueueLivePCM24kOnQueue` cap `pendingChunks` even when `ensureEnginePreparedOnQueue` fails.
- On the server, do not synchronously flush all queued turn chunks in `SpokenAudioTurnSequencer.advance()`; pace emission to the playback deadline / client `playback_progress`, or bound total emitted-ahead duration and drop stale queued turns. Gate audio emission on client playback backlog when available.

---

### F2-02 — Soft reconnect does not flush playback lanes; old-session audio survives and queues ahead of the new session

**Evidence**

1. `Khuu/Features/Session/ConversationViewModel.swift:1730-1761` — `onReconnecting` clears turn/tracker/handshake state and calls only `clearCapturedTurnAudio()`:

```swift
                self.handshakeBuffer.reset(mode: "auto")
                self.playbackProgressTask?.cancel()
                self.playbackProgressTask = nil
                self.playbackProgressTracker.reset()
                self.activePlaybackTargetLang = nil
                self.audioEngine.clearCapturedTurnAudio()
                self.runtimeEchoLeak = false
```

2. `Khuu/Audio/LiveAudioEngine.swift:1137-1149` — `clearCapturedTurnAudio()` resets gate/echo and captured replay PCM, but explicitly does not touch `speakerLane`/`earbudLane`/`bothLane`, `pendingChunks`, `activeBuffers`, or player nodes:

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
        if wasResponding {
            emitEngineStateChanged()
        }
    }
```

3. The only paths that stop players and reset lanes are `performLivePlaybackFlushStopOnQueue()` (`LiveAudioEngine.swift:2851-2893`, called by explicit `flushLivePlayback`) and `teardownEngineGraphOnQueue()` (`1265-1330`, called by `stopAll`). The manual OFF/ON path `stopLiveSession(flushPlayback: true)` calls `audioEngine.stopAll()` at `ConversationViewModel.swift:983-985`; `startAutoLive` calls that before starting the new session (`701-734`).

**Mechanism**

- WebSocket reconnect (`onReconnecting`) is a state reset in the ViewModel (`turnBuffer.clear`, tracker reset, handshake reset) but not in the audio engine playback lane. Already-scheduled `AVAudioPlayerNode` buffers and `lane.pendingChunks/activeBuffers` from the old session continue to play; `speakerLane.turnActive` and `activeBuffers` remain nonzero.
- The new server session restarts turn IDs at 1 and sends new audio; `enqueueLivePCM24kOnQueue` appends it to the same lane's `pendingChunks`/player queue behind old-session audio. Because the old queue is not dropped, the reconnect does not restore low latency.
- `clearCapturedTurnAudio()` also reset `speechGate` and `echoShield` while old audio is still scheduled, so the freshly reset echo shield does not know about the remaining old playback (its `modelResponding`/playback lane state is partially cleared only for model-responding; lane `activeBuffers` still exists, but the post-playback timing is based on the new session's state). Stale translation audio can re-enter the mic after the trackers were reset.
- Reconnect attempts repeat this without clearing the backlog; only a manual OFF/ON (`stopLiveSession(flushPlayback: true)` → `stopAllOnQueue` → `teardownEngineGraphOnQueue`) or explicit interrupt resets `pendingChunks`/`activeBuffers`/player nodes.

**Why it worsens over minutes**

Every soft reconnect (watchdog/NWPath/route/temporary drop) resets the bookkeeping that could otherwise let a future flush or progress tracker reason about the old queue, but leaves the actual queued audio in the AVAudioPlayerNode/lanes. The old backlog continues consuming real time, new-session audio queues behind it, and `activeBuffers`/`pendingChunks` can only be drained by manual OFF/ON. Repeated reconnects compound stale playback while the new session's `turnId` space is already reused, so the new session's `turnBuffer`/progress state no longer corresponds to the audio being played.

**Symptoms:** S3-Network, S1-Live, S2-CarPlay.

**Confidence:** High.

**Minimal root-cause fix sketch**

- Invoke a dedicated `cancelSessionPlayback`/`flushLivePlayback()` on the first `onReconnecting` attempt (or on every generation change/new `connect`) that calls the same stop/reset path as `performLivePlaybackFlushStopOnQueue`/`teardownEngineGraphOnQueue` for all lanes (stop players, `resetForFlush`, bump generation, emit `isPlaying:false`). Make `clearCapturedTurnAudio()` either flush lanes too or rename/split so callers cannot forget.
- Clear `isPlayingLiveAudio`, replay state, and pending audio frames consistently with the flush; keep `stopAll` as the full reset and reuse its lane reset for session transitions.

---

### F2-03 — Unbounded per-frame MainActor Task fan-out + O(entries) playback-progress tracking

**Evidence**

1. `Khuu/Protocol/LiveWebSocketClient.swift:645-707` — `runReceiveLoop` decodes and invokes `callback?(frame)` for every inbound message without awaiting the consumer or bounding queued frames; it immediately loops back to `task.receive()`:

```swift
                let (callback, shouldTearDown) = lock.withLock {
                    state -> ((@Sendable (ServerLiveFrame) -> Void)?, Bool) in
                    guard state.activeGeneration == generation, !state.isExplicitlyClosed else { return (nil, true) }
                    if case .ready = frame {
                        // Do not reset the retry budget here: a server that sends ready and
                        // immediately drops would otherwise reconnect forever. The budget is
                        // only reset once the connection has stayed healthy (handleSocketFailure).
                        state.connectedAtUptime = ProcessInfo.processInfo.systemUptime
                        state.lastServerErrorMessage = nil
                    }
                    if case .error(let message, let fatal) = frame {
                        state.lastServerErrorMessage = message
                        if fatal {
                            state.isExplicitlyClosed = true
                            state.didEmitFatalError = true
                            state.pingLoopTask?.cancel()
                            state.pingLoopTask = nil
                            return (state.onFrame, true)
                        }
                    }
                    return (state.onFrame, false)
                }
                callback?(frame)
```

2. `Khuu/Features/Session/ConversationViewModel.swift:1719-1722` — every frame creates a new unstructured MainActor task with no inbox, coalescing, or ordering/backpressure:

```swift
        ws.onFrame = { [weak self] frame in
            Task { @MainActor [weak self] in
                self?.handleServerFrame(frame)
            }
        }
```

And the capture callback similarly spawns MainActor work for up to 20 Hz UI updates (`ConversationViewModel.swift:1823-1868`, `Task { @MainActor ... }` at 1829).

3. `Khuu/Features/Session/ConversationViewModel.swift:2245-2269` — every audio frame on MainActor trims/copies the full base64 string, copies the turn's full output text, and calls the tracker:

```swift
        // Decode byte count from Base64 length without allocating/decoding PCM on the MainActor.
        let clean = base64Pcm24k.trimmingCharacters(in: .whitespacesAndNewlines)
        let padding: Int
...
        let byteCount = max(0, (clean.utf8.count / 4) * 3 - padding)
        let chunkMs = Int((Double(byteCount / 2) * 1000.0 / 24_000.0).rounded())
        let outputText = turnBuffer.getTurn(turnId)?.output
        playbackProgressTracker.recordChunk(
            turnId: turnId,
            chunkMs: max(0, chunkMs),
            nowMs: ProcessInfo.processInfo.systemUptime * 1000.0,
            text: outputText
        )
        startPlaybackProgressLoop()
```

4. `Packages/KhuuCore/Sources/KhuuCore/Reducers/LivePlaybackProgressTracker.swift:61-95` — `recordChunk` scans `entries` twice with linear searches and appends one entry per new turn with no cap:

```swift
    public mutating func recordChunk(
        turnId: Int,
        chunkMs: Int,
        nowMs: Double,
        text: String? = nil
    ) {
        guard turnId > 0 else { return }
        guard !entries.contains(where: { $0.turnId == turnId && $0.finished }) else { return }
        let hadPendingBeforeAppend = hasPendingTurns
        let ms = max(0, chunkMs)
        let cleanText = text?.trimmingCharacters(in: .whitespacesAndNewlines) ?? ""
        if let idx = entries.firstIndex(where: { $0.turnId == turnId && !$0.finished }) {
            entries[idx].durationMs += ms
            if !cleanText.isEmpty {
                entries[idx].text = cleanText
            }
        } else {
            entries.append(
                Entry(
                    turnId: turnId,
                    durationMs: ms,
                    playedMs: 0,
                    streamCompleted: false,
                    finished: false,
                    text: cleanText
                )
            )
        }
```

`tick(nowMs:)` walks `entries` linearly (`144-232`), and `hasPendingTurns` (`47-49`) scans on every 250 ms tick (`ConversationViewModel.swift:2287-2303`). Entries are marked finished only when `streamCompleted == true` and `playedMs >= durationMs` (`166-212`); an entry with `remaining == 0` and `streamCompleted == false` hits `break` at line 182 and blocks later entries from advancing.

**Mechanism**

- The server can emit bursts of audio/transcript/control frames (F2-01; 400 audio chunks synchronously from `SpokenAudioTurnSequencer.advance`, plus partial transcript deltas and `playbackProgress` updates). Each frame becomes an independent `Task { @MainActor }`; because the WebSocket receive loop never waits for MainActor, the task queue can grow without bound during any MainActor stall, and all those tasks retain frame payload Strings.
- When playback backlog grows (F2-01), each new turn adds an unfinished `LivePlaybackProgressTracker.Entry`; `recordChunk` does `entries.contains(where:)` + `entries.firstIndex(where:)` (O(entries)) for every audio chunk (10/s), plus `text?.trimmingCharacters` copies the entire accumulated turn text. `tick`/`hasPendingTurns` are also O(entries) at 4 Hz.
- The resulting MainActor work grows linearly with the number of queued turns; when per-frame service time crosses the 10 audio frames/s arrival rate (plus transcript tokens and 20 Hz capture UI updates), the `Task` queue grows, which delays processing of new audio/transcript frames; delayed frames are then enqueued into playback late and `handleServerFrame(.audio)` keeps `modelResponding`/echo state updated from stale timing. This is a positive feedback loop on top of F2-01.

**Why it worsens over minutes**

`entries` grows with every turn whose audio is received ahead of playback, and the server emits ahead of playback by design (F2-01). At A1 and 6 turns/min, the pending-turn count ahead of playback grows to ~9 / 27 / 54 at 10 / 30 / 60 min, increasing per-chunk MainActor scans and per-tick work linearly and reducing MainActor service rate; the unbounded MainActor task queue has no cap or drop, so latency and queued memory increase as the session runs. Only manual stop/reconnect reset clears the tracker/tasks (`ConversationViewModel.swift:970-974, 1751`).

**Symptoms:** S1-Live, S2-CarPlay.

**Confidence:** Medium (code-level unbounded fan-out and O(n) tracker are high-confidence; end-to-end rate inversion requires the playback backlog or equivalent MainActor load).

**Minimal root-cause fix sketch**

- Replace per-frame `Task { @MainActor }` fan-out with a single bounded MainActor pump (actor inbox/`AsyncStream(bufferingPolicy: .bufferingNewest(...))` or a serial coalescing queue): drop/coalesce stale partial-caption/audio frames by turn/generation; preserve ordering; expose queue depth/health.
- Change `LivePlaybackProgressTracker` to an `[Int: Entry]` dictionary / deque keyed by turnId with O(1) record/update, cap entries (evict finished/oldest), handle missing `turnCompleted` with expiry, and avoid scanning the whole array per chunk/tick.
- Move per-frame audio bookkeeping off MainActor where possible (decode/enqueue on audio queue; pass only turn id/duration), and skip copying full base64/transcript strings on MainActor.

---

### F2-04 — Control-frame queue has no cap; pong watchdog only checks inbound liveness

**Evidence**

1. `Khuu/Protocol/LiveWebSocketClient.swift:383-405` — backpressure eviction applies **only if `frame.isAudio`**; non-audio control frames are appended forever and never evicted:

```swift
    private static func appendPendingFrameLocked(
        _ frame: OutgoingFrame,
        into state: inout State
    ) {
        state.pendingFrames.append(frame)
        guard frame.isAudio else { return }
        var audioFrames = 0
        var audioBytes = 0
        for pending in state.pendingFrames where pending.isAudio {
            audioFrames += 1
            audioBytes += pending.byteLength
        }
        // Evict the OLDEST queued audio when backpressured so the upstream stream keeps
        // the newest speech instead of accumulating seconds of stale audio or dropping
        // the current utterance. Control frames remain ordered and are never evicted.
```

`send` appends every frame and only dequeues when `inFlightSends < maxInFlightSends` (`422-450`, `407-420`); `maxInFlightSends = 8` (`121`).

2. `Khuu/Protocol/LiveWebSocketClient.swift:749-760` — the pong watchdog treats any inbound frame as proof the link is healthy:

```swift
            let timedOut = lock.withLock { state -> Bool in
                guard state.activeGeneration == generation,
                      !state.isExplicitlyClosed,
                      state.task === task,
                      let waitingSince = state.awaitingPongSinceUptime else {
                    return false
                }
                // Any inbound frame (including queued TTS audio) proves the link is alive even if
                // the application-layer pong is stuck behind downstream playback backpressure.
                guard state.lastFrameReceivedUptime < sentAt else { return false }
                return waitingSince == sentAt
            }
```

3. `Khuu/Features/Session/ConversationViewModel.swift:2272-2303` — while playback progress is pending, `.playbackProgress` frames are sent every 250 ms and carry the full accumulated `text` of the turn:

```swift
    private func sendPlaybackProgressUpdates(_ updates: [LivePlaybackProgressTracker.Update]) {
        for update in updates {
            ws.send(
                .playbackProgress(
                    turnId: update.turnId,
                    playedMs: update.playedMs,
                    durationMs: update.durationMs,
                    text: update.text,
                    characterIndex: nil,
                    audioEnded: update.audioEnded
                )
            )
        }
    }
```

**Mechanism**

- Outbound WebSocket sends can stall independently of inbound delivery (asymmetric uplink congestion, TCP send-buffer pressure, URLSession send completion not firing while reads continue). Once `inFlightSends` reaches 8, every later `ws.send` appends to `pendingFrames`; audio frames are capped/evicted, but control frames are not.
- `playbackProgressTracker` feeds `.playbackProgress` every 250 ms while `hasPendingTurns` (which grows under F2-01); `.playbackState` sends on playback start/end; each stores a full JSON string including full transcript text in `OutgoingFrame.text`.
- `runPingLoop` will not tear down the socket if any inbound frame arrives after the ping (`lastFrameReceivedUptime >= sentAt`), so downlink streaming (TTS/transcript) can keep the connection “alive” while the outbound control queue grows indefinitely. When sends later resume, a long stale backlog is transmitted first, delaying current control/audio frames; memory grows linearly with stall duration.

**Why it worsens over minutes**

At 4 `playback_progress` frames/s, a write-side stall for 10/30/60 min accumulates ~2,400 / 7,200 / 14,400 control frames (each carrying a full turn text string; several MB/hour at normal transcript lengths), plus `playbackState` frames. Because there is no total-pending cap and no outbound-progress watchdog, the queue does not drain or reset until the send path unblocks or the user cycles the session; inbound traffic alone suppresses the reconnect that would otherwise clear `pendingFrames` (`handleSocketFailure` clears at `829`).

**Symptoms:** S3-Network, S1-Live.

**Confidence:** Medium (requires an outbound send stall while inbound frames continue; code has no cap/outbound liveness check and the growth path is explicit).

**Minimal root-cause fix sketch**

- Add a total `pendingFrames` cap (including control frames) with coalescing/drop policy: keep only the latest `.playbackProgress` per turn, collapse redundant `.playbackState`, and drop stale control frames when over budget.
- Track oldest in-flight send age / last send completion and force reconnect on outbound stall, not only on inbound silence.
- Expose pending-control count/bytes in diagnostics; on reconnect/stop clear them (already done in `connect`/`shutdown`/`handleSocketFailure`).

---

### F2-05 — Default Soniox pipeline: per-delta full-string revalidation and full-string rebuilds (O(n²) per turn)

**Evidence**

1. `backend/server/liveTranslators/sonioxDirectTurnTranslator.ts:994-1032` — every streamed translation delta appends to the unbounded per-turn `state.rawSonioxOutput` and calls `isInvalidFastTranslationMidStream` over the **entire** accumulated output:

```ts
        state.rawSonioxOutput += delta;

        if (state.outputReleased) {
          if (
            state.targetLang &&
            isInvalidFastTranslationMidStream({
              outputText: state.rawSonioxOutput,
              sourceText: state.sourceText,
              targetLang: state.targetLang,
              partnerLang: host.params.partnerLang,
            })
          ) {
            return;
          }
          emitValidatedOutput(state, delta);
          return;
        }

        // Zero-latency target-script prefix gate: release immediately (0ms) once target
        // script appears and mid-stream validation passes; hold ONLY zero-target-script
        // prefixes (e.g. leading loanwords or same-language echoes) or unresolved langs.
        state.heldOutputPrefix += delta;
        if (!state.targetLang || !state.sourceLang) return;
        if (
          isInvalidFastTranslationMidStream({
            outputText: state.heldOutputPrefix,
            sourceText: state.sourceText,
            targetLang: state.targetLang,
            partnerLang: host.params.partnerLang,
          })
        ) {
          return;
        }
```

2. `backend/src/utils/sonioxFastLiveLogic.ts:475-511` — per-delta validation normalizes/copies the full output and runs meta/invalid/script checks; `isInvalidLiveTranslationOutput` (`backend/src/utils/sonioxLiveLogic.ts:810-886`) re-normalizes and re-scans `sourceText` every call:

```ts
export function isInvalidFastTranslationMidStream(params: {
  outputText: string;
  sourceText: string;
  targetLang: LanguageCode;
  partnerLang: PartnerLanguage;
}): boolean {
  const outClean = params.outputText.replace(/\s+/g, ' ').trim();
  if (!outClean) return false;
  if (LEAKED_DIRECTIVE_RE.test(outClean)) return true;
  if (
    isInterpreterMetaCommentary(outClean, params.sourceText, params.partnerLang)
  ) {
    return true;
  }
  if (
    isInvalidLiveTranslationOutput({
      outputText: outClean,
      sourceText: params.sourceText,
      targetLang: params.targetLang,
      isFinal: false,
    })
  ) {
    return true;
  }
```

3. `backend/src/utils/sonioxLiveLogic.ts:1558-1596` — the assembler scans the growing finalized string with a regex and re-copies both original and provisional strings on every token/frame:

```ts
      if (tok.is_final) {
        sawAnySpeechTokenInSegment = true;
        const hadNonWhitespaceBefore = /\S/.test(this.finalizedOriginal);
        this.finalizedOriginal += text;
        this.finalizedTokens.push(tokenRecord);
...
    const cumulativeOriginal = `${this.finalizedOriginal}${this.provisionalOriginal}`;
    const postActiveSpeechText = hasActiveSpeechTokens
      ? cumulativeOriginal.trim() || msgOriginalText.trim()
      : undefined;
```

**Mechanism**

- The default model `.soniox_gemini_polish` (`Packages/KhuuCore/Sources/KhuuCore/Core/KhuuModels.swift:908`; `backend/src/utils/liveModels.ts:71,94-102`) selects `createSonioxDirectTurnTranslator` (`backend/server/unifiedLiveBridge.ts:1136-1138`). For each streamed translation delta, `rawSonioxOutput` grows and `isInvalidFastTranslationMidStream` runs `replace(/\s+/g,' ')`, `trim`, meta regexes, `isInvalidLiveTranslationOutput` (which itself regex-normalizes source and output, global regex counts), and script tests. `sourceText` is re-normalized each delta even though unchanged for the turn.
- Cost grows linearly with accumulated output length `L` per delta; with `D` deltas the turn costs O(L²) character work plus repeated allocations. The assembler adds `/\S/.test(finalizedOriginal)` and full `finalizedOriginal + provisionalOriginal` copy per frame, also O(n²) in token count.
- When TTS is active, `onAppendTts` also performs `cleanLiveTranscript(state.rawSonioxOutput)` over the full string on each delta until TTS starts (`1075-1131`) and `pendingTtsAppend += delta`; later deltas arrive after more accumulation, so TTS start and polish (which runs on full turn text) are delayed relative to speech; live captions lag and the client receives a growing burst at turn completion.

**Why it worsens over minutes**

There is no bound on `rawSonioxOutput`/`heldOutputPrefix`/`finalizedOriginal` within a turn. In Auto Live, `<end>`/dispatch is delayed when a speaker continues without a quiet endpoint or when cross-talk requires idle-lane flushing (`backend/src/utils/sonioxDuplexLogic.ts:1960-1994`); a long uninterrupted monologue/merged turn grows `L` over minutes, so each later delta does proportionally more full-string copying/regex work (O(L²) total), progressively delaying captions/TTS until an endpoint or OFF→ON resets the translator state. Even ordinary turns show monotonically increasing per-delta latency from first to last token.

**Symptoms:** S1-Live.

**Confidence:** Medium (code path and O(n²) are certain; the over-minutes symptom requires a long/merged turn without endpoint dispatch, which Auto Live permits).

**Minimal root-cause fix sketch**

- Validate only the new delta plus a bounded suffix/window (or incremental state machine) instead of re-normalizing full `rawSonioxOutput`/`sourceText` per delta; cache normalized source and script counts per turn.
- Bound per-turn `rawSonioxOutput`/assembler `finalizedOriginal` (or force a turn dispatch/rollover at a max duration/char length), resetting state deterministically.
- In `SonioxLiveTurnAssembler`, track `hasNonWhitespace` incrementally and avoid building `finalizedOriginal + provisionalOriginal` full copies on every frame (only when a completed/active speech string is actually emitted).

---

### F2-06 — LLM / Gemini-live bridges: full-text validation + synchronous gzip per token, unbounded opening buffers

**Evidence**

1. `backend/server/liveTranslators/llmTurnTranslator.ts:604-619` — on every text delta, `accumulatedText` grows and `evaluateLiveOutputGate` validates the entire accumulated string:

```ts
          onTextDelta: (delta) => {
            if (!delta || host.isClosedOrAborted() || rejectedEarly) return;
            if (firstDeltaAt === null) {
              firstDeltaAt = Date.now();
            }
            accumulatedText += delta;
            const streamingVerdict = evaluateLiveOutputGate({
              outputText: accumulatedText,
              sourceText: mtInputText,
              targetLang,
              sourceLang,
              partnerLang: host.params.partnerLang,
              isFinal: false,
              knownTerms: knownCopyThroughTerms,
              recentContext: recentContextSnapshot,
            });
```

At `644-656`, while `openingBufferOpen`, every delta also runs `shouldReleaseLiveOutputBuffer` on the entire accumulated text, which calls `evaluateLiveOutputGate` **again** internally (`backend/server/liveOutputGate.ts:145-158`).

2. `backend/src/utils/translationGuardrail.ts:330-345` — each live-output-gate evaluation includes a synchronous zlib gzip of the full output whenever output > 80 bytes:

```ts
  const utf8Bytes = Buffer.byteLength(output, 'utf8');
  const maxCompressionRatio = target === 'th' ? 3.3 : 2.4;
  if (utf8Bytes > 80) {
    try {
      const compressedBytes = gzipSync(Buffer.from(output, 'utf8')).length;
      if (compressedBytes > 0 && utf8Bytes / compressedBytes > maxCompressionRatio) {
```

3. `backend/server/geminiLiveTranslateBridge.ts:558-588` — every `outputTranscription` token appends to unbounded `slot.currentOutputText`, runs `validateSlotTurn`, and while opening `bufferedTranscriptChunks.push(text)` (unbounded until release) also calls `shouldReleaseLiveOutputBuffer` (second full gate) with `slotKnownTerms()` rebuilt from memory/glossary on every call (`349-358`):

```ts
        const text = content.outputTranscription.text;
        const turnId = ensureTurnId(slot);
        slot.currentOutputText += text;
        const verdict = validateSlotTurn(slot, false);
        if (!verdict.ok) {
          rejectSlotTurn(slot, turnId, verdict);
        } else {
          slot.outputValidated = true;
          if (slot.openingBufferOpen) {
            slot.bufferedTranscriptChunks.push(text);
            if (
              shouldReleaseLiveOutputBuffer({
                outputText: slot.currentOutputText,
                sourceText: slot.currentInputText,
                guardrailSourceText: '',
                targetLang: slot.targetLang,
                partnerLang: params.partnerLang,
                knownTerms: slotKnownTerms(),
                recentContext: params.recentContext,
              })
            ) {
```

4. `backend/server/geminiLiveNativeBridge.ts:648-674` does the same per-token pattern (`turn.outputText += text`, `validateTurnOutput`, `bufferedTranscriptChunks.push`, `shouldReleaseLiveOutputBuffer` with fresh `knownTerms()`); `backend/server/geminiLiveDuplexBridge.ts:651-668, 313-325` validates full `turn.outputText` on every final delta (bounded to 8,000 chars by `.slice(0, 8000)` at 654/691) and rebuilds `knownTerms()` per call.

**Mechanism**

- For LLM/TTS pipeline models (`gemini-4-helium`, `gemini-4-neon`, `claude-haiku-5-5`, `gpt-6-luna-fast`) and Gemini live pipelines, token deltas arrive rapidly (streaming models). Each delta triggers full-text validation: regex scans, script counts, stale-context trigram overlap, plus `gzipSync` (native compression/allocation) when >80 bytes; while the opening buffer is open it triggers the full gate twice. `knownTerms()` (in gemini-live bridges) allocates/splits arrays per token.
- Per-delta cost grows linearly with accumulated output length `L`; `D` deltas yield O(L²) work on the single Node event loop. Since `evaluateLiveOutputGate` is synchronous, it blocks all other WebSocket I/O and STT/TTS work during each validation; provider stream reads and TTS starts are delayed, causing transcript/audio lag.
- `geminiLiveTranslateBridge` `currentOutputText` and `bufferedTranscriptChunks` have no cap; if `openingBufferOpen` stays true (threshold/release predicate not met, e.g., low-chars or stalled output) the array and full text grow for the entire turn; `onCancelPlayback` resets slot state without emitting `onTurnComplete` (`960-977`), which is a separate reset hazard (see Leads).

**Why it worsens over minutes**

For long streaming turns (long sentences, full-duplex/continuous output, or opening buffer held), accumulated text grows linearly with streaming time while each token cost grows proportionally, so token latency and event-loop occupancy grow over minutes; gzip/validation of an ever-longer output consumes increasing Node main-thread time, backing up WS frames and TTS. In normal short turns the state resets at `turnComplete`, so the effect is per-turn O(n²) inflation rather than unbounded cross-turn memory; the Gemini-live opening buffer is the case where it can span a long period without reset. Only turn completion/rejection/close/OFF→ON clears state.

**Symptoms:** S1-Live (and S2-CarPlay when main-thread/frame delivery is delayed by server latency).

**Confidence:** Medium (exact O(n²) per-token cost is high-confidence; continuous cross-minute accumulation requires a long/uncompleted turn or opening buffer).

**Minimal root-cause fix sketch**

- Do incremental validation on delta/suffix with cached source-derived values (normalized source, script counts, known terms/context normalization); skip `evaluateLiveOutputGate`/`gzipSync` on every token (rate-limit or run only on sentence/final boundaries, and never run it twice per delta while opening).
- Cap `currentOutputText`/`bufferedTranscriptChunks`/`outputText` (force flush/validation/rollover at a max length or elapsed time); precompute `knownTerms` once per turn/config change.
- Compute the opening `shouldRelease` decision without re-running the full gate (reuse the validated verdict).

---

## 1. End-to-end data-flow map (mic → speaker)

Numbered handoffs with exact file:line references; every bound/drop/cancel point is marked **[bound]** / **[drop]** / **[cancel]**.

### 1.1 Mic capture tap and DSP queue (iOS)

1. **Engine/capture start:** `Khuu/Audio/LiveAudioEngine.swift:1693-1773` (`startCaptureOnQueue`): builds converter `makeAudioConverter` (`1706-1714`), resets `speechGate`/`echoShield`/`ambientAnalyzer` (`1716-1719`), increments `captureGeneration` and clears `pendingCaptureSamples` (`1721-1734`), allocates/prepares tap buffer pool (`1752-1753`, `prepareTapBufferPool` `1219-1228`), installs input tap with callback `handleInputTapBuffer` (`1756-1758`).
2. **Tap callback (CoreAudio IO thread):** `LiveAudioEngine.swift:1854-1922` (`handleInputTapBuffer`). Checks capture generation/mute; increments `dspInFlight` up to `maxDspInFlight = 12` (**[drop]** increments `tapDropCount` when full, `271`, `1857-1869`); copies PCM into pooled/fresh `AVAudioPCMBuffer` (`1876-1911`, off-pool allocation fallback `1881-1889`, `acquireTapBuffer` `1230-1247`); dispatches serial `dspQueue` block (`1913-1921`); `defer` decrements `dspInFlight` and recycles buffer into pool (capped `pooledCount < maxDspInFlight`, `recycleTapBuffer` `1249-1256`).
3. **Serial DSP (dspQueue):** `LiveAudioEngine.swift:1970-2034` (`processCopiedInputBufferOnDspQueue`): checks generation; lazily rebuilds `AVAudioConverter` on format change (`1976-1985`); converts with `AudioBufferTransferBox` (`1992-2013`, `Khuu/Audio/AudioBufferTransferBox.swift:1-12`); `AUDIOConverter` allocates output PCM buffer (`1994`); copies to `[Float]` (`2017`), runs `ButterworthHighPassFilter.processInPlace` (`2019`, `Packages/KhuuCore/Sources/KhuuCore/Core/PCMCodec.swift:73-96`); appends samples to `EngineState.pendingCaptureSamples` under `stateLock` (`2020-2025`); submits copy to bounded `AmbientSoundAnalyzer` (`2029-2031`, max 4 in-flight buffers, `Khuu/Audio/AmbientSoundAnalyzer.swift:151, 288-320`, **[drop]** when busy).
4. **20 ms frame extraction / gating (dspQueue):** `LiveAudioEngine.swift:2036-2290` (`processQueuedCaptureFramesOnDspQueue`): while `pendingCaptureSamples.count >= frameSize` (`frameSize = max(160, sampleRate*20/1000)` `2042-2043`), slices `frame` and removes first frame size from array (`2044-2045`, O(n) shift but array drained same serial queue); reads lane/model/echo-shield state under lock (`2038-2081`); encodes PCM16+base64 (`PCMCodec.encodeFloat32ToInt16Base64WithMetrics`, `2110`, `PCMCodec.swift:111-140`); manual mode bypass (`2117-2165`); Echo Shield evaluation (`2171-2188`, `AdaptiveEchoShield.evaluate`); shielded path emits cached silence (`2208-2238`); Speech Gate (`LiveSpeechGate.evaluateFrame` `2240-2259`, `LiveSpeechGate.swift:249-478`) returns `framesBase64` (pre-roll coalesced `LiveSpeechGate.swift:209-241, 351-370`); emits `CaptureFrameEvent` via `emitCaptureFrame` (`2269-2288`; lock/generation check `733-739`). **[cancel]** generation mismatch/mute drops frame (`1971-1973, 2041`); **[bound]** pre-roll ring `LiveSpeechGate.swift:127, 401-435` (400 ms idle / 100 ms playback); silence base64 cache bounded to 8 (`1942-1951`).
5. **ViewModel capture callback (dspQueue thread):** `ConversationViewModel.swift:1823-1868` (`handleCaptureFrameFromAudioThread`, nonisolated): calls `handshakeBuffer.acceptCapturedFrames(event.framesBase64)` (`1824`; `ManualHandshakeBuffer.swift:76-97`, **[bound]** auto 75 frames/180 KB, manual 250 frames/640 KB, oldest evicted `89-93`); for each returned chunk calls `ws.send(.audio(base64Pcm:))` (`1825-1827`); if `shouldUpdateUI` (`meterThrottle` 20 Hz + state changes `LiveAudioEngine.swift:1954-1968`, `LiveAudioMeter` `LiveAudioMeter.swift:37-70`) spawns MainActor `Task` updating visible state/diagnostics (`1829-1868`).

### 1.2 Client WebSocket send / receive

6. **Frame encode + pending queue:** `Khuu/Protocol/LiveWebSocketClient.swift:422-450` (`send`): `frame.encodeJSON()` (`423`; `LiveWireFrames.swift:302-397`, base64 fast path `314-318`); lock appends `OutgoingFrame` via `appendPendingFrameLocked` (`433`, `383-405`); if not handshake-pending dequeues up to `maxInFlightSends = 8` (`407-420, 121, 441-446`); `transmit` (`452-477`) async on serial `sendCallQueue` (`162`) calls `task.send(.string)` (`455`); completion decrements `inFlightSends` and dequeues next (`461-474`). **[bound/drop]** audio `maxPendingAudioFrames=64`, `maxPendingAudioBytes=120_000`; evicts oldest audio (`397-404`); control frames never evicted (F2-04).
7. **Server side inbound WS:** `backend/server/liveBridge.ts:1088` `clientWs.on('message')`; frame parse/guard ~`1088-1308`; audio payload loop calls `activeBridge.sendAudioBase64(payload.audio.data)` (`1293-1295`).
8. **Server session/bridge:** `backend/server/unifiedLiveBridge.ts:1933-1944` `sendAudioBase64` calls `sttSession.sendAudioBase64(base64Pcm, onPcmSent)`; gathering mode copies PCM into bounded 45 s `SpeakerPcmRingBuffer` (`1936-1943`, `470-475`, TS `backend/src/utils/gatheringLogic.ts:265-365`, **[bound]** `maxDurationMs=45000`); `SonioxSttSession.sendAudioBase64` (`backend/server/sonioxSttSession.ts:707-769`) decodes PCM, checks `activeWs.bufferedAmount > maxBufferedBytes` (96 KB, `22, 721-741`, **[drop]** `queue_busy`) and sends to Soniox; `GeminiTranscribeSttSession.sendAudioBase64` (`backend/server/geminiTranscribeSttSession.ts:270-330`) buffers up to 250 chunks/384 KB while rotating/reconnecting (`288-302`, `deferredAudioBase64`), then sends direct.
9. **STT messages → router → translation dispatch:** `SonioxSttSession` message handlers call `unifiedLiveBridge` `handleSonioxMessage` (`1822-1829`) → `pushOriginalSonioxMessage` (`1763-1820`) → `laneRouter.pushMessage(msg)` (`backend/src/utils/sonioxDuplexLogic.ts:1838-1958`; per-lane assembler `SonioxLiveTurnAssembler` TS `backend/src/utils/sonioxLiveLogic.ts:1176-1719` / Swift mirror `Packages/KhuuCore/Sources/KhuuCore/Live/SonioxLiveTurnAssembler.swift:280-540`); lane router callbacks (`unifiedLiveBridge.ts:1615-1744`) deliver input transcripts, provisional captions (`.inputTranscript`), then `dispatchValidatedTurn` (`1530-1598`) creates `DispatchedLiveTurnTask` and calls translator `onTurnDispatched` (`1597`).
10. **Translation/TTS executor:** selection `unifiedLiveBridge.ts:1136-1141`: `soniox-direct`/`soniox-gemini-polish` → `createSonioxDirectTurnTranslator`; `gemini-live-native` → `createGeminiLiveSlotTranslator`; else `createLlmTurnTranslator`. Per-lane queues bounded: LLM `MAX_PENDING_TURNS_PER_LANE=3` (`llmTurnTranslator.ts:54, 1088-1174`, reverse queue shedding `1144-1166`); Gemini live slot queue `MAX_PENDING_TURNS_PER_LANE` (`geminiLiveSlotTranslator.ts:1719-1771`); direct translator `turnStates` per turn (`sonioxDirectTurnTranslator.ts:129-173, 1324-1344`). TTS output:
    - Soniox direct/Soniox TTS: `SonioxTtsWebSocketClient.startStream` (`backend/server/sonioxTtsClient.ts:766-862`), `appendText` (`864-888`), coalesces PCM to 4,800 B/100 ms (`637-663`) and emits via `onAudio` (`665-698`) → translator `pushAudio` (`sonioxDirectTurnTranslator.ts:581-588`, `425, 442, 532`) → `host.audioSequencer.pushAudio` (`unifiedLiveBridge.ts:944-975`).
    - LLM/Gemini live/slot: streaming TTS functions (`llmTurnTranslator.ts:381-414, 895-923, 926-1085`; `geminiLiveSlotTranslator.ts:1460-1560`; `geminiLiveTranslateBridge.ts:593-605, 419-468`; `geminiLiveDuplexBridge.ts:508-558`; `geminiLiveNativeBridge.ts:643-693`) push audio to `audioSequencer.pushAudio` or direct `options.onAudioChunk`.
11. **Server audio sequencing / output:** `SpokenAudioTurnSequencer` (`backend/src/utils/sonioxDuplexLogic.ts:923-1091`): `pushAudio` (`944-963`) emits current turn immediately, buffers non-current turns up to 400 chunks/6 turns, evicts/suppresses overflow (`965-999`); `complete` (`1001-1018`) called on translator `emitTurnComplete` (`unifiedLiveBridge.ts:999-1001`), `advance` (`1020-1053`) flushes queued turn chunks synchronously. `emitAudio` callback (`unifiedLiveBridge.ts:899-925`) calls `options.onAudioChunk(chunk, turnId, targetLang)` (no playback gate), updates `echoTracker.noteAudioEmitted` (`913-917`), updates `clientPlaybackActiveUntilAt` (`919-920`). `liveBridge.sendJson` (`backend/server/liveBridge.ts:935-964`) drops `type:'audio'` if `clientWs.bufferedAmount > 288_000` (`72, 935-963`, **[drop]** audio-only; health `queue_busy` throttled 5 s); otherwise `safeWsSend(JSON.stringify(payload))` (`964`). Turn text/complete frames go through `onOutputTranscript` (`1459-1474`), `onTurnComplete` (`1482-1519`), `onTurnProgress` (`1521-1523`).
12. **Client WS receive → ViewModel:** `LiveWebSocketClient.runReceiveLoop` (`645-717`) awaits `task.receive`, decodes `ServerLiveFrame.decode` (`663`; `LiveWireFrames.swift:566-702`, double JSON decode per frame), `callback?(frame)` (`707`) → `ConversationViewModel` `ws.onFrame` spawns `Task { @MainActor }` (`1719-1722`) → `handleServerFrame` (`1871-2181`).
    - `.inputTranscript` (`1924-1978`): provisional vs final `turnBuffer.setProvisionalInput`/`appendInput`/`setInputMetadata`/`setTurnIdentity` → `activeTurns = turnBuffer.getActiveTurns()`; `syncCarPlaySurfaces(immediate:false)`.
    - `.outputTranscript` (`1980-2020`): `audioEngine.setModelResponding(true)`; `turnBuffer.appendOutput` (`isFinalToken` determination `1990-1993`); non-final path schedules 150 ms `scheduleVolatileCaptionFlush` (`2007`, `2222-2233`); final engine path immediately refreshes `activeTurns` (`2004-2005`); CarPlay sync (`2018-2019`).
    - `.audio` (`2022-2029`): guards `autoPlayAudio && !isInterrupted`; `setModelResponding(true)`; resolves bus; `noteLivePlaybackChunk` (`2245-2269`) updates `LivePlaybackProgressTracker` and starts 250 ms progress loop; `audioEngine.enqueueLivePCM24k` (`2028`).
    - `.turnProgress` (`2031-2033`): `audioEngine.noteModelProgress()`, `turnBuffer.touchTurn`.
    - `.turnComplete` (`2035-2129`): `playbackProgressTracker.markStreamCompleted` (`2041`), `audioEngine.notifyTurnCompleted` (`2042`), cancels volatile debounce, `takeCapturedTurnPCM24k` (`2045`), `turnBuffer.completeTurnOrDrain` (`2053`), creates `ConversationTurn`, `appendTurn` (cap 50, `2469-2489`), stores captured PCM WAV into TTS cache (`2099-2104`), manual/auto cleanup; `syncCarPlaySurfaces(immediate:true)` for auto (`2126-2129`).
    - `.bargeIn` (`2131-2136`): guarded by `devSettings.server.bargeInEnabled == true` (default false); flush/setForcedHold/interruptTurn.
    - `.ready` (`1879-1922`): metadata + `handshakeBuffer.markReadyAndDrain(...)` (`1900-1921`), which coalesces buffered pre-ready frames (`ManualHandshakeBuffer.swift:102-135`) and sends via `ws.send(.audio)`.
13. **Turn storage / context / caches:** `LiveTurnBuffer` (`Packages/KhuuCore/Sources/KhuuCore/Core/LiveTurnBuffer.swift:100-592`): bound `maxBufferedTurns=8` (`101, 121-125`), linear array order/turn arrays; `getActiveTurns` (`562-575`) copies active snapshots; `ConversationViewModel.appendTurn` caps `turns` at 50 (`2481-2488`) and persists asynchronously (`Khuu/Storage/LocalPersistence.swift:116-119`); `recentContextMessages(limit:)` (`2503-2512`) slices last N for session init/context seed/fallback; `ttsCache` bounded 24 entries /16 MB LRU (`61-65, 2838-2864`).
14. **TTS playback enqueue / lane scheduling (audioQueue):** `LiveAudioEngine.enqueueLivePCM24k` (`1157-1162`) base64-decodes on `audioQueue` (`1159`), calls `enqueueLivePCM24kOnQueue` (`2342-2426`): clears pending barge fade (`2345-2347`), updates echo shield/model deadline (`2351-2361`), ensures engine (`2363`), chooses target lane (`2369-2382`), records captured PCM bounded LRU (`2388-2398`; constants `369-371`, `enforceCapturedTurnPCMBounds` `2334-2340`), appends to `lane.pendingChunks`/`pendingSamples` (`2401-2411`, no cap); if first burst/turnActive schedules `schedulePendingLaneBuffersOnQueue` (`2414-2417`) else arms `flushWorkItem` 60–110 ms (`2418-2425`). `schedulePendingLaneBuffersOnQueue` (`2428-2665`): ensures engine running (`2429-2435`), extracts all `pendingChunks` combining Data (`2450-2506`, no bound), creates `AVAudioPCMBuffer`, converts Int16→Float32 with onset ramp+tanh (`2518-2542`), increments `activeBuffers` under lock (`2548-2556`, no bound), emits playback start (`2559-2569`), `player.play()`, `player.scheduleBuffer(..., completionCallbackType:.dataPlayedBack)` (`2576-2664`); completion decrements `activeBuffers`, emits `PlaybackState`/drains lane (`2580-2664`, `finalizeDrainedLaneIfIdleOnQueue` `2683-2760`).
15. **Playback state → ViewModel → progress/server/UI:** `LiveAudioEngine.emitPlaybackState` (`741-744`) → `ConversationViewModel.bindAudioEngineCallbacks` (`1626-1664`): sets `isPlayingLiveAudio`, updates diagnostics, sends `.playbackState` to WS (`1637-1646`), calls `playbackProgressTracker.setPlaybackActive` and starts/updates/ends 250 ms progress send loop (`1650-1660`, `2272-2303`), CarPlay surface sync (`1632`), trailing deactivate (`1661`).
16. **Sinks:** speaker/earbud/both `AVAudioPlayerNode` output → `AVAudioMixerNode`/engine (`LiveAudioEngine.swift:1382-1416, 2571-2576`). Parallel UI/CarPlay paths: `currentCarPlaySnapshot` (`ConversationViewModel.swift:2754-2765`) → `NowPlayingSessionController.update` (`Khuu/Audio/NowPlayingSessionController.swift:87-133`, artwork render coalesced `173-219`) and `LiveActivityController.update` (`Khuu/Audio/LiveActivityController.swift:348-396`, pump coalescing `150-183`), KV `KhuuCarPlayAppBridge.update` (`Khuu/CarPlay/KhuuCarPlayAppBridge.swift:39-85`, 150 ms streaming coalesce).
17. **Reset/cancel points:** manual stop/start `ConversationViewModel.stopLiveSession` (`943-1024`, `audioEngine.stopAll` at 985) → `LiveAudioEngine.stopAllOnQueue` (`1831-1848`) → `teardownEngineGraphOnQueue` (`1265-1330`) resets all lanes/players/captured turn audio; explicit `flushLivePlayback` (`1165-1170`, `2762-2894`) → `performLivePlaybackFlushStopOnQueue` (`2851-2894`) stops players + `resetForFlush`; route/config recovery `recoverAfterConfigurationChangeOnQueue` (`1616-1691`) resets lanes too; **soft reconnect `onReconnecting` (`1730-1761`) does not call either** (F2-02).

---

## 2. Queue / buffer inventory

Growth columns use assumptions A0/A1 (A2 for gathering). “Reset on manual cycle?” means OFF→ON live translation via `stopLiveSession(flushPlayback:true)`/`startAutoLive`.

| Resource | Bound / drop policy (code line) | Producer rate (assumption) | Consumer rate | Growth at 10 / 30 / 60 min | Reset on manual cycle? | Symptom | Confidence |
|---|---|---|---|---|---|---|---|
| Tap in-flight buffers (`LiveAudioEngine.swift:271, 1857-1869, 1913-1921`) | 12 in-flight; new tap callback **dropped** (`tapDropCount += 1`) when full; pool max 12 (`1221-1226, 1249-1255`) | 50 frames/s (20 ms) = 1.5–3.0k frames/min | serial `dspQueue` per frame | Constant ≤12 buffers (~8 KB) at 10/30/60; drops only under >~240 ms DSP stall | Yes (`stopCapture`/`stopAll` clears pool) | S1 if CPU stalls | High |
| `EngineState.pendingCaptureSamples` (`LiveAudioEngine.swift:354, 2020-2025, 2042-2045`) | No explicit cap; appended on serial dspQueue and drained same callback to < frameSize | 16 kHz = 320 samples/20 ms → 16k samples/s | same serial callback drains 320 samples/frame | Constant <~1.3 KB (leftover < 1 frame); no cross-minute growth | Yes (cleared on start/stop/mute/reconnect reset) | S1 only if dspQueue stalls (then frames drop upstream) | High |
| `LiveSpeechGate.preRoll` (`LiveSpeechGate.swift:112-124, 401-435`) | Bounded by 400 ms idle / 100 ms playback samples (oldest `removeFirst`) | 20 ms frames while gate closed | flushed on gate open | Constant ≤~20 entries / ~6.4 KB PCM16 at all times | `reset`/`onShielded` | None (bounded) | High |
| Ambient SoundAnalysis in-flight (`AmbientSoundAnalyzer.swift:151, 288-320`) | Max 4 buffers; **drops** submission when 4 in flight | 50/s (same output buffers) | utility serial queue analyzer | Constant ≤4 buffers; no accumulation | `reset`/configure | None (bounds latency) | High |
| `ManualHandshakeBuffer.bufferedFrames` (`ManualHandshakeBuffer.swift:17-23, 76-97`) | Auto 75 frames / 180,000 decoded bytes (~1.5 s); manual 250 frames / 640,000 (~5 s); evicts oldest | 50 frames/s while awaiting WS ready | drained/coalesced on `.ready` (`102-135`) | Constant cap; reset each reconnect attempt (`ConversationViewModel.swift:1748`) | Yes (`981`) | S3/S1 transient | High |
| `LiveWebSocketClient.pendingFrames` audio (`LiveWebSocketClient.swift:121-123, 383-405`) | 64 audio frames or 120,000 JSON bytes; oldest audio evicted | 50 audio frames/s (~44 KB/s JSON) | send queue with `maxInFlightSends=8` (`407-420`) | Constant ~0–64 frames (~1.28 s, ~56 KB) during a live stall; bounded | Yes (cleared on connect/disconnect/reconnect failure `240, 274, 308, 363, 565, 829`) | S3 | High |
| `LiveWebSocketClient.pendingFrames` control (`LiveWebSocketClient.swift:383-405, 749-759`; `ConversationViewModel.swift:2272-2303`) | **Unbounded** (control frames are never evicted; no cap) | ~4 `playback_progress`/s + playbackState/turnProgress while playback pending | send queue only when `inFlightSends < 8` | A0: ~0–few; A1/write-stall: ~2.4k / 7.2k / 14.4k frames at 10/30/60, each full-text JSON (~several MB/hr) | Yes (`connect`/disconnect); not during live send stall | S3/S1 (F2-04) | Medium |
| `LiveAudioEngine` playback lanes `pendingChunks` + `activeBuffers` + `AVAudioPlayerNode` scheduled buffers (`LiveAudioEngine.swift:282-306, 2401-2411, 2428-2665`) | **No total cap**; `pendingChunks` unbounded while engine not running/scheduling fails; `activeBuffers` unbounded; no drop/skip | Server TTS bursts 100 ms chunks; up to 400-chunk synchronous burst (40 s at 100 ms) | AVAudioPlayerNode serial playback 1× (48 KB/s 24 kHz PCM16) | A0 constant ~1–2 buffers; A1 (+15%): backlog 90 s / 270 s / 540 s; retained float32 ≈ 8.6 / 25.9 / 51.8 MB; ~900 / 2700 / 5400 100-ms buffers (F2-01) | Yes (`stopAll`/`flushLivePlayback`) | S1, S2, S3 | High |
| `EngineState.capturedTurnPCM24k` (`LiveAudioEngine.swift:369-371, 2334-2340, 2388-2398, 2045`) | Max 2.4 MB/turn, 8 turns / 4.8 MB total LRU; dropped by eviction | 48 KB/s TTS (same chunks as playback) | `takeCapturedTurnPCM24k` on `turnComplete` (`2045`) | A0/A1 hard cap ≤4.8 MB (2.4 MB/turn max); not grow over minutes | Yes (`preserveTurnAudio:false` line 1311-1314); reconnect `clearCapturedTurnAudio` | S1 memory bounded | High |
| `LiveAudioEngine.silenceBase64Cache` (`LiveAudioEngine.swift:432, 1942-1951`) | Cleared when >8 entries; max 8 | 1 per distinct frame sample count | lookup each frame | Constant ≤8 strings (~few KB) | New engine/capture? persists until cache filled; bounded | None | High |
| `EngineState.modelRespondingDeadlineWorkItem` GCD queue (`LiveAudioEngine.swift:861-1009`) | One current work item tracked; canceled items remain queued until their 2.5 s deadline; `asyncAfter` new item per `setModelResponding(true)`/`noteModelProgress` | 10 audio/s + output tokens (e.g., ~5–40/s) → ~15–50/s items | GCD deadline queue runs canceled/no-op items | ~2.5 s × rate ≈ 40–125 pending no-op items constant; no minute growth (unless token rate grows) | Yes/cleared on turnComplete/stop | S1 CPU churn (not unbounded) | Medium |
| `LivePlaybackProgressTracker.entries` (`LivePlaybackProgressTracker.swift:41-49, 61-95, 144-232`) | **No cap**; one entry per turn with audio; entries finish only when playedMs catches duration; `remaining==0 && !streamCompleted` breaks tick at 182 | 10 audio chunks/s + 1 entry new turn (6/min) | 250 ms tick (4/s) advances FIFO by wall delta | A0: ~1–2; A1: ~9 / 27 / 54 unfinished entries (turns ahead) at 10/30/60; per-chunk recordChunk O(entries) scans | Yes (`stopLiveSession` `970-974`); reconnect `1751` | S1, S2 (F2-03) | High code |
| MainActor server-frame `Task` queue (`LiveWebSocketClient.swift:645-707`; `ConversationViewModel.swift:1719-1722, 1829-1868`) | **No bound / no coalescing**; receive loop keeps reading/decoding while MainActor tasks queue | 10 audio/s + transcript tokens (~10–30/s during speech) + 4 progress/s + 20 capture UI/s | Single MainActor @MainActor tasks | A0 ~constant if service rate > arrival; A1: unbounded if MainActor service slows (task count ≈ ∫(arrival−service)); no cap | Stop cancels? tasks already queued still drain; reconnect does not bound old tasks | S1, S2 (F2-03) | Medium |
| `ConversationViewModel.turns` + persistence queue (`ConversationViewModel.swift:2481-2488`; `LocalPersistence.swift:116-119`) | `turns` capped 50 (`removeFirst(count-50)`); persistence writes suffix 50 async on storage queue | 6 turns/min | UI/JSON writes per turn | Constant ≤50 turns at 10/30/60; per-write ~tens KB | `turns` not cleared by stopLiveSession (persists across sessions; bounded 50) | S1 UI/main bounded | High |
| `LiveTurnBuffer` (`LiveTurnBuffer.swift:101, 115-127, 562-575`) | max 8 buffered turns; oldest evicted; order array | tokens/turns as received | `getActiveTurns`/`completeTurnOrDrain` | Constant ≤8 turns; per-turn text unbounded within turn but reset on turnComplete | `stopLiveSession` clear (`1007`) | S1 bounded | High |
| `ttsCache` (`ConversationViewModel.swift:61-65, 2838-2864`) | 24 entries / 16 MB LRU; evicts oldest on insert | one WAV per completed turn (captured audio) or replay | replay/fetch | Constant ≤16 MB across session; persists across OFF/ON (not cleared by `stopLiveSession`) | `clearConversation`/memory pressure only; not stop | S1 memory bounded | High |
| `KhuuCarPlayAppBridge` / `LiveActivityController` pending work (`KhuuCarPlayAppBridge.swift:39-85`; `LiveActivityController.swift:150-183, 348-396`) | Single trailing task / single `pendingUpdate` latest-wins pump; gate 150/180 ms; heartbeat one command/45 s | server frames/UI sync up to 8/s | observer/main actor delivery | Bounded constant; no queue growth (F2-03 main actor contention can delay delivery) | `end` clears tasks/pending (`398-419`) | S2 (indirect) | High |
| Server downstream WS backpressure (`backend/server/liveBridge.ts:72, 935-964`) | Drops `type:'audio'` when `clientWs.bufferedAmount > 288,000` (~6 s at 48 KB/s); health `queue_busy` 5 s throttle; `safeWsSend` otherwise | 10 TTS chunks/s (48 KB/s) + transcript/control | client WS TCP drain | No queued array; bounded socket buffer; drops audio under slow client; 0 growth in Node | New bridge/session on reconnect; manual cycle closes | S3, S1 audio gaps | High |
| Server `SpokenAudioTurnSequencer` (`backend/src/utils/sonioxDuplexLogic.ts:912-914, 944-999, 1020-1053`) | 6 queued turns, 400 total queued chunks, 4000 per turn; evicts/suppresses oldest queued turn; `suppressedTurnIds` cap 64 (`992-997`) | up to ~10–40 TTS chunks/s/turn; queued turns while current generates | current turn emits synchronously to WS | A0 ~1 current; A1 queued ≤6 turns/400 chunks = ≤40 s at 100 ms chunks; bounded server memory; **bursts up to 40 s to client** | New bridge on manual cycle; cleanup `1853` | S1, S2 (feeds F2-01) | High |
| Server `SonioxTtsWebSocketClient` streams (`backend/server/sonioxTtsClient.ts:136-137, 785-792, 637-698, 864-888`) | Max 5 concurrent streams (`786-791`); idle timeout 12 s, max stream 30 s (`18-19`); PCM coalesced 4,800 B / 60 ms; `pendingPayloads`/`accumulatedText` bounded by 30 s stream timer | streaming provider tokens/chunks | WS provider send / `onAudio` to sequencer | Constant per stream ≤30 s text/audio; cleared on settle/cancel; timing arrays copied per emit (complexity) | Closed/new client on manual cycle | S1 latency, S3 retry | High |
| Server `GeminiLiveTranslateBridge` slot buffers (`geminiLiveTranslateBridge.ts:239-264, 419-468, 558-647`) | `pendingAudioBase64` 250 chunks/384 KB; `heldAudioBase64` 64 chunks/384 KB; **`bufferedTranscriptChunks`/`currentOutputText` unbounded** within turn | audio chunks + output transcription tokens; held audio during validation ≤400 ms budget | flush held audio / output transcripts | Audio bounded; output text/opening buffer per turn unbounded if long/uncompleted (F2-06); resets `turnComplete`/reject/close | Close on manual cycle; not cross-turn | S1 | High (unbounded field) |
| Server `GeminiLiveDuplexBridge` (`geminiLiveDuplexBridge.ts:193-199, 353-371, 508-558, 1060-1085`) | `pendingAudio` `MAX_DUPLEX_HELD_AUDIO_CHUNKS` + 384 KB; reconnect buffer 250 chunks/384 KB; `turns` deleted on complete (`370`); `outputText` capped 8,000 (`654,691`) | audio/token stream | complete / flush | Bounded per turn; `userTranscripts`/`modelTranscripts` maps cleaned on stop/close (not cleared in close but object released) | Close/new bridge | S1/S3 | High |
| Server `GeminiLiveNativeBridge` (`geminiLiveNativeBridge.ts:189-209, 508-601, 643-676`) | `pendingAudio` `MAX_NATIVE_HELD_AUDIO_CHUNKS` + 384 KB; **`turn.outputText += text` unbounded** within turn; single `currentTurn` | audio + output tokens | flush/settle | Audio bounded; output text/turn unbounded if long turn (F2-06) | Close/new bridge | S1 | High |
| Server `SonioxSttSession` upstream (`sonioxSttSession.ts:18-22, 707-769, 1020-1045`) | Drop audio when provider WS `bufferedAmount > 96,000` (~3 s at 32 KB/s); processing lag >8,000 ms for 2 keepalive ticks recycles socket; lag telemetry `getCurrentProcessingLagMs` | 50 frames/s 16k PCM = 32 KB/s | Soniox WS send / provider | No Node queue; bounded drop/rotate; provider WS internal buffer capped by check | New bridge/manual reconnect | S1/S3 | High |
| Server `GeminiTranscribeSttSession` (`geminiTranscribeSttSession.ts:270-303, 526-535, 604-609`) | Deferred audio 250 chunks/384 KB while rotating/reconnecting; rotating messages cap 128; `pendingStartMessages` **unbounded** before `start` | 50 audio frames/s; messages around rotation | replay on rotation/start | Bounded except pre-start messages (start synchronous in normal path) | New bridge | S3/S1 | High (except pre-start lead) |
| Server `Gathering` (`unifiedLiveBridge.ts:470-483, 1424-1452, 1933-1943`; `backend/src/utils/gatheringLogic.ts:89-227, 265-365, 599-700`) | `SpeakerPcmRingBuffer` 45 s (~1.44 MB at 16k); speaker enrollment ≤12 s; `pitchSamplesHz` ≤16; **`speakers` map/order unbounded per unique speakerId**; YIN pitch runs every turn | 32 KB/s capture into ring; 1 turn/10 s A2 | ring trimmed; per-turn extraction + pitch | Ring constant 1.44 MB; speaker profiles grow with unique IDs; per-turn pitch ~13.6M inner iterations (see C2-07); no hard speaker cap | New bridge/manual cycle clears | S1/S2 gathering CPU | High code / Medium growth |
| `OfflineTranslationService` `AsyncStream` (`Khuu/Protocol/OfflineTranslationService.swift:607-643`) | Default unbounded `AsyncStream.makeStream` but **one** `yield(AnalyzerInput(buffer: feedBuffer))` then `finish()` (`625-627`); per-call local stream | 1 buffer per offline transcription call | `SpeechAnalyzer` consumes and finishes | No queue; local lifetime ends per call; not a leak/growth path | N/A (per-call) | None | High |

---

## 3. Per-chunk / per-token complexity findings

These are code-confirmed complexity/copy costs. Where no over-minutes accumulation is proven, the finding is listed here rather than as a separate confirmed degradation finding; F2-05/F2-06 above cover the paths that can accumulate within long turns.

### C2-01 — `LiveAudioEngine` frame extraction uses O(n) `Array.removeFirst` and full-frame copies
`Khuu/Audio/LiveAudioEngine.swift:2042-2045`:
```swift
                let frameSize = max(160, (state.captureSampleRate * 20) / 1000)
                guard state.pendingCaptureSamples.count >= frameSize else { return nil }
                let slice = Array(state.pendingCaptureSamples.prefix(frameSize))
                state.pendingCaptureSamples.removeFirst(frameSize)
```
`removeFirst(frameSize)` shifts remaining elements; bounded here because same serial dspQueue drains to <frameSize (~320 samples) each callback, so cost ~constant (unless dspQueue falls behind, in which case `maxDspInFlight=12` drops tap callbacks first). Same file `2110-2113`: `PCMCodec.encodeFloat32ToInt16Base64WithMetrics` allocates `Data` + base64 string per 20 ms frame (`PCMCodec.swift:111-140`), O(320) per frame = O(16k/s) constant. Not a creep source by itself; called out for completeness.

### C2-02 — Playback buffer combine/conversion under audioQueue + stateLock; O(queued samples) when backlog exists
`Khuu/Audio/LiveAudioEngine.swift:2450-2505` computes `lane.pendingChunks.reduce`, allocates `Data(capacity:)`, appends every chunk while holding `stateLock`, and `2530-2542` converts/tanh every sample on `audioQueue`. When F2-01 backlog delays scheduling or engine-start failures retain `pendingChunks`, this cost and lock hold time grow with queued audio; it also blocks `audioQueue` serial `flushLivePlayback`/`stopAll` and `enqueueLivePCM24k` behind it. Exact snippet lines `2454-2474` quoted in F2-01 above.

### C2-03 — `LiveWebSocketClient` pending-frame eviction scans and `removeFirst` O(n) per frame
`Khuu/Protocol/LiveWebSocketClient.swift:383-405` (quoted F2-04): every audio frame sent while pending is non-empty loops `state.pendingFrames` to count audio frames/bytes (`391-394`), and eviction calls `remove(at: idx)` (`401`) which shifts the array. Bounded by 64 audio frames (+ unbounded control frames, F2-04), so under normal backpressure it is bounded ~O(64) per frame; during a control-frame stall (F2-04) the loop becomes O(total pending frames) per audio frame and O(n²) over the stall. `dequeueFrameLocked` (`417`) uses `removeFirst()` shifting the whole array on every send.

### C2-04 — `ManualHandshakeBuffer` coalescing copies/evicts bounded but O(n²) over pre-ready burst
`ManualHandshakeBuffer.swift:76-97`: each accepted frame appends (`85`), and eviction loop calls `removeFirst()` and re-estimates base64 length (`91-92`); max 250 manual frames. `markReadyAndDrain` (`102-135`) decodes and re-encodes all buffered frames in `coalesceFrames` (`40-59`), then loops re-coalescing frames arriving during `sendAudio` callbacks (`119-134`). Bounded by caps (~160 KB decoded manual), one-time at ready; not a minute-scale cost.

### C2-05 — `LiveTurnBuffer` linear snapshot/merge and full-string rebuilds
`Packages/KhuuCore/Sources/KhuuCore/Core/LiveTurnBuffer.swift`:
- `maxBufferedTurns=8` (`101`), `getOrCreate` uses `order.removeFirst()` (`123`) and dictionary remove/reinsert (`116, 138, 201`); `appendOutput` does `entry.committedText += entry.volatileTailText + text` (`211`) and `volatileTailText += text` (`214`), so each delta copies/appends in a string; `output` computed property (`41-47`) concatenates full strings on every read (`CarPlaySurfaceSnapshot.build`, `noteLivePlaybackChunk`).
- `completeTurnOrDrain` (`366-498`) merges up to 8 turns with `compactMap`, repeated trimming, `utf16` offsets and span loops; cost O(total turn text), once per complete.
- `Note`: bounded 8 turns; per-turn text length can still be large in a long monologue, and `getActiveTurns` (`562-575`) copies snapshots on every token (`ConversationViewModel.swift:1975, 2005`).

### C2-06 — `LivePlaybackProgressTracker` O(entries) scans per chunk/tick; entries unbounded
Quoted in F2-03 (`61-95, 144-232`). `recordChunk` scans `entries.contains` + `firstIndex` twice; `hasPendingTurns` scans; `tick` scans; `setPlaybackActive(false)` filters/maps all entries. Under F2-01 backlog entries grow ~linearly with turns ahead; at 6 turns/min and +15% surplus, ~9/27/54 entries at 10/30/60 min, making per-chunk main-actor cost grow; with a missing/never-completed entry (`remaining==0 && !streamCompleted`), `tick` breaks at line 182 forever and the 250 ms loop never exits (`ConversationViewModel.swift:2296-2298` checks `hasPendingTurns`).

### C2-07 — Gathering mode runs YIN pitch estimation synchronously for every turn
`backend/server/unifiedLiveBridge.ts:1424-1452` calls `speakerRegistry.recordSpeakerSpeech` for every target-`th` turn with duration ≥700 ms and confidence ≥0.65; `backend/src/utils/gatheringLogic.ts:645` calls `estimateSpeakerPitchHz(pcm, validSampleRate)` unconditionally (even after speaker is cloned/preset? `enrollment` is conditional on preset, but pitch call is outside that block). `gatheringLogic.ts:89-227` loop: at 16 kHz, frameSeconds=0.03 → 480 samples, `maxLag=floor(16000/75)=213`, `windowSize=480-213-1=266`, up to `PITCH_MAX_FRAMES=240`; for each voiced frame, inner loop `tau=1..213 × j=0..265` ≈ 56,658 multiply-adds; 240 frames ≈ **13.6M inner iterations per turn** on the Node single thread, plus `Float64Array` allocations and `view.getInt16` per frame sample. It blocks the WS event loop/scheduler while running, delaying inbound audio/transcript and other sessions; at A2 (6 turns/min) ≈ 82M inner iterations/min. No cache/gate to skip after `voiceStatus` is `.preset` with enough pitch samples. Code-confirmed CPU cost; not listed as a separately quantified over-minutes queue because it blocks per turn rather than accumulating state, but it compounds F2-01/F2-03 and can push Soniox lag >8 s recycle threshold (`sonioxSttSession.ts:1020-1045`).

### C2-08 — Server Soniox/VAD/guardrail per-token regex/string copies (summary of exact hotspots)
- `backend/src/utils/sonioxLiveLogic.ts:1558-1596` (F2-05): `/\S/.test(this.finalizedOriginal)` per final token; `finalizedOriginal += text`; `const cumulativeOriginal = finalizedOriginal + provisionalOriginal` per frame; `buildBoundedProvisionalText` (`1149-1164`) joins up to `PROVISIONAL_MAX_TOKENS` tokens and runs `.replace(/\s+/g,' ')` per frame.
- `backend/src/utils/sonioxFastLiveLogic.ts:475-511` (F2-05): full `replace(/\s+/g,' ')` + meta + invalid script scans per delta; `isInvalidLiveTranslationOutput` (`sonioxLiveLogic.ts:810-886`) recomputes `srcCompact` (`833-835`) and global regex counts per delta.
- `backend/server/liveTranslators/llmTurnTranslator.ts:604-656` + `backend/src/utils/translationGuardrail.ts:330-345` (F2-06): full accumulated text + sync `gzipSync` per delta; `shouldReleaseLiveOutputBuffer` repeats full gate while opening.
- `backend/server/geminiLiveTranslateBridge.ts:558-588, 349-358` and `geminiLiveNativeBridge.ts:648-674`: full-text gate per token + fresh `knownTerms()` array/glossary split per token; `bufferedTranscriptChunks` unbounded while opening.
- `backend/server/sonioxTtsClient.ts:446-453, 685-695`: per-stream `characterStartTimesSeconds`/`characterEndTimesSeconds` arrays appended per provider message; every emitted 100 ms audio chunk passes **full copies** (`[...stream.characterStartTimesSeconds]`, `[...stream.characterEndTimesSeconds]`) to `onAudio` (O(chars) per chunk; streams capped at 30 s).
- `backend/server/liveBridge.ts:935-964`: `JSON.stringify(payload)` full payload per send on Node; `unifiedLiveBridge.ts:983-997` builds `nextAccumulated = previous + text` full turn text per output delta for `turnOutputTextById` (unbounded within turn; cleaned at `emitComplete`).
- `backend/src/utils/liveTranscriptLogic.ts:503-529` `cleanLiveTranscript` runs 8 full-string regex replaces + trims; called per delta in `sonioxDirectTurnTranslator.ts:1047,1083,1104` and per delta in `llmTurnTranslator.ts:742` / final validation; O(n) each.

### C2-09 — Client JSON decode/encode copies per frame
`Packages/KhuuCore/Sources/KhuuCore/Core/LiveWireFrames.swift:566-702` creates a fresh `JSONDecoder` for `TypeEnvelope` then another for the payload on every inbound frame (audio frames 10/s, ~6.4 KB base64; double parse + Data copies). `encodeJSON` `.audio` (`314-318`) scans the whole base64 UTF-8 string with `b64.utf8.contains(where:)` and builds a new JSON string per outbound 20 ms frame (50/s). O(bytes) per frame, constant rate; contributes main/WS CPU but bounded.

---

## 4. Leads not meeting the evidence bar

1. **`LivePlaybackProgressTracker` permanent wedge on missing `turnComplete`** — Code path exists (`tick` line 182 breaks forever if `streamCompleted` false; `ConversationViewModel.handleServerFrame(.turnComplete)` line 2041 is the only `markStreamCompleted` call; `geminiLiveTranslateBridge.onCancelPlayback` resets slot state at `960-977` without emitting `onTurnComplete`; main-actor `Task` ordering is not guaranteed). Client currently flushes playback on both `cancelPlayback` call sites (`ConversationViewModel.swift:535/544` and `928/932`), and backend bridges normally emit complete after audio. **Missing proof:** a real frame sequence where an audio-bearing turnId reaches the client and no `turnComplete`/playback-stop clears its entry (or reordering causes `turnComplete` before the first audio frame), or evidence that an un-cancelled server path skips `onTurnComplete`. If confirmed, impact: tracker loop never sleeps/exits, entries grow forever, F2-03 worsens without bound.
2. **`LiveWebSocketClient.send` cross-thread ordering race** — `send` locks/dequeues then calls `transmit` after unlocking (`LiveWebSocketClient.swift:431-449`); a MainActor `playback_progress` send and a dspQueue audio send can interleave such that `transmit` enqueues in a different order. **Missing proof:** observable harm; server tolerates control/audio reordering, and all audio frames come from the same serial dspQueue. Not counted as a latency/queue finding beyond F2-04’s unbounded control queue.
3. **`GeminiTranscribeSttSession.pendingStartMessages` unbounded** (`geminiTranscribeSttSession.ts:604-609`): pushes every message emitted before `started` with no cap; `start` is called synchronously in `connectUnifiedLiveBridge` (`1879-1917`) right after connect, so normal startup only buffers early provider messages. **Missing proof:** a long-lived pre-start window or a runtime path leaving `started=false` for minutes.
4. **Server `GatheringSpeakerRegistry.speakers`/`speakerOrder` unbounded per unique speakerId** (`backend/src/utils/gatheringLogic.ts:431, 567, 750-787`; Swift mirror `GatheringSpeakerRegistry.swift:349-350, 452-496`): `getAllProfiles()` is used in `getKnownCopyThroughTerms()` (`unifiedLiveBridge.ts:1014-1027`) and `pickDistinctVoice` iterates all speakers; if diarization emits noisy new IDs over a long session this becomes O(speakers) per validation. **Missing proof:** real Soniox diarization emits unbounded new speaker IDs in a long gathering session (typically bounded participant count).
5. **`LiveAudioEngine.pendingChunks` growth on persistent engine-start failure** (`LiveAudioEngine.swift:2428-2435` returns before consuming chunks; `2401-2404` still appends): included as a failure mode inside F2-01; **missing proof** of a long-lived engine-start failure while server keeps streaming TTS (interruption/route paths normally flush/ignore audio).
6. **MainActor `Task { @MainActor }` ordering between `.audio` and `.turnComplete`** — If the main-actor scheduler can execute a later-created task before an earlier one under load, playback progress durations and `turnComplete` ordering could diverge. **Missing proof:** runtime evidence of out-of-order main-actor task execution for web socket frames.
7. **`LiveAudioEngine.modelRespondingDeadlineQueue` canceled work-item churn** — `noteModelProgress()`/`setModelResponding(true)` schedule a fresh `DispatchWorkItem` + `asyncAfter(2.5 s)` on every output/audio frame (`861-1009`); cancellation does not remove queued items. Steady-state count is bounded by `rate × 2.5 s` (~50–125 no-op blocks), not growing over minutes; not a confirmed finding, but contributes CPU/allocator pressure on hot audio/translation paths.
8. **`OfflineTranslationService` AsyncStream** — inspected at `Khuu/Protocol/OfflineTranslationService.swift:607-643`: `AsyncStream.makeStream(of: AnalyzerInput.self)` uses default unbounded buffering, but each `transcribeFloat32PCM` call yields exactly one `AnalyzerInput` then immediately `finish()`s and awaits `finalizeAndFinishThroughEndOfInput`; the stream is local per call. No producer/consumer pile-up. Not a finding.

---

## 5. Cross-shard handoffs

- **`inv-cycle-diff` (1) — reset mismatch / lifecycle:** F2-02 is the clearest reset-only-on-manual-cycle evidence: `ConversationViewModel.swift:1730-1761` (`onReconnecting`) resets trackers/handshake/`clearCapturedTurnAudio` (`LiveAudioEngine.swift:1137-1149`) but does not call `audioEngine.flushLivePlayback()`/`stopAll()`; only `stopLiveSession` (`983-985`) → `stopAllOnQueue` (`1831-1848`) → `teardownEngineGraphOnQueue` (`1265-1330`) and `performLivePlaybackFlushStopOnQueue` (`2851-2893`) reset playback lanes/players. Also `ttsCache` (`ConversationViewModel.swift:61-65`) and `turns`/persisted history are not cleared on OFF→ON (only `clearConversation`), while `turnBuffer`/progress tracker are (`970-974, 1007-1008`). Route/config recovery does reset lanes (`LiveAudioEngine.swift:1616-1691`), making reconnect the outlier.
- **`inv-context-accuracy` (3) — server context/validation hotspots:** F2-05/F2-06 include exact server per-token validation (`sonioxDirectTurnTranslator.ts:994-1032`, `sonioxFastLiveLogic.ts:475-511`, `sonioxLiveLogic.ts:1558-1616`, `llmTurnTranslator.ts:604-656`, `liveOutputGate.ts:59-138`, `translationGuardrail.ts:330-345`) and unbounded in-turn text (`geminiLiveTranslateBridge.ts:558-588`, `geminiLiveNativeBridge.ts:648-674`). Also `unifiedLiveBridge.ts:1763-1820` provisional/caption cleanup and `contextTracker` pushes at `1163, 1254, 1290, 1385, 1568, 1235, 1279, 1196` if context bloat needs cross-ref.
- **`inv-audio-echo` (4) — playback pile-up/echo interaction:** F2-01’s unbounded playback queue keeps `speakerLane/earbudLane/bothLane` `activeBuffers`/`turnActive` positive for minutes; `LiveAudioEngine.processQueuedCaptureFramesOnDspQueue` feeds `speakerLane.activeBuffers` into `AdaptiveEchoShield` (`2049-2081, 2171-2188`) and `engine.hasPendingLivePlayback` (`471-478`). Delayed playback can overlap live mic input while server echo guard timelines (`sonioxDuplexLogic.ts:425-443`, `unifiedLiveBridge.ts:899-924, 977-981`) assume playback starts at emission + lead; F2-02 leaves stale old-session audio playing after `clearCapturedTurnAudio` resets `echoShield`/`speechGate` (`1137-1149`). Device-level AEC/echo confirmation still requires hardware (not available here).
- **`inv-carplay` (5) — snapshot/bridge cadence:** Checked `KhuuCarPlayAppBridge.swift:39-85` (single trailing task, 150 ms streaming coalesce), `LiveActivityController.swift:150-183, 348-396` (latest-wins pending update pump, 180 ms gate), `NowPlayingSessionController.swift:87-133, 173-219` (300 ms partial artwork throttle, one pending render), `NowPlayingCardRenderer.swift:160-301` (snapshot build sanitizes/truncates strings). These queues are bounded; no unbounded bridge/activity pending queue found. MainActor contention from F2-03 and delayed/stale audio in F2-01/F2-02 are the likely S2 contributors; CarPlay template rebuild cost itself belongs to shard 5/7.
- **`inv-network-recovery` (6) — WebSocket pending/control queue & reconnect audio:** F2-04 (`LiveWebSocketClient.swift:383-405, 749-759` with `ConversationViewModel.swift:2272-2303`) shows control frames never evicted and pong watchdog checking only inbound `lastFrameReceivedUptime`; send-stall recovery can be suppressed indefinitely while downlink streams. Also cross-ref `handleSocketFailure` clearing `pendingFrames` at `LiveWebSocketClient.swift:829` (drops all pending audio on failure), `reconnectNowIfWaiting`/`forceReconnect` clearing at `308, 363`, `handleSendError` cancelling task `635-643` without decrementing `inFlightSends` (reset only on failure path), and server downstream audio drop at `liveBridge.ts:72, 935-964`.
- **`inv-ui-lifecycle` (7) — MainActor load:** F2-03’s per-frame `Task { @MainActor }` from `LiveWebSocketClient` receive (`1719-1722`) plus capture UI task (`1829-1868`), `activeTurns = turnBuffer.getActiveTurns()` on every input token (`1975`) and every **final-per-token** Soniox output (`2004-2005`), `syncCarPlaySurfaces` snapshot build every 120 ms (`2784-2807`), and O(entries) `recordChunk` (`2245-2269`) all contend for the main actor; when the `Task` queue builds, UI/CarPlay updates and frame handling delay each other (and late audio frames still enqueue playback).

---

## 6. Quick reset matrix for the queues above

| Resource/Task | Manual OFF→ON (`stopLiveSession`/`startAutoLive`) | Soft reconnect (`onReconnecting`) | Route/config change (`recoverAfterConfigurationChangeOnQueue`) | Between turns |
|---|---|---|---|---|
| Playback lanes `pendingChunks`/`activeBuffers`/players (`LiveAudioEngine`) | **Cleared** (`stopAll` `985` → `teardown` `1265-1330`) | **NOT cleared** (F2-02; only `clearCapturedTurnAudio` `1753`/`1137-1149`) | Cleared (`1616-1691` `resetForFlush`) | Kept across turns (lane drains on completion/grace, `2580-2664`) |
| `capturedTurnPCM24k`/order | Cleared (`preserveTurnAudio:false` `1311-1314`) | Cleared (`clearCapturedTurnAudio` `1142-1143`) | Preserved (`preserveTurnAudio:true` in rebuild `1334`; recovery leaves) | One entry per turn removed on `turnComplete` (`2045`) |
| `LivePlaybackProgressTracker.entries` | Reset (`970-974`) | Reset (`1751`) | Not reset (same session) | Entries finish by FIFO clock; no cap (F2-03) |
| `turnBuffer`/`activeTurns` | Cleared (`1007-1008`); start also resets | Cleared (`1739-1740`) | Not reset | Completed turns removed (`completeTurn` `336-344`) |
| `handshakeBuffer` | Reset (`981`); start auto/manual reset (`727, 821`) | Reset (`1748`) | Not reset | Ready state persists after drain |
| `ws.pendingFrames` | Cleared (`ws.disconnect` `982` → `shutdownWithoutCallbacks` `274`) | Cleared in `handleSocketFailure` `829` / `connect` `240` / `forceReconnect` `363` | Not reset unless socket reconnect | Bounded audio evicted; control unbounded (F2-04) |
| `turns`/`ttsCache`/persistence | `turns`/`ttsCache` **not** cleared by stop (`clearConversation` only `443-452`); bounded 50/24/16 MB | Not cleared | Not cleared | `turns` capped 50; `ttsCache` LRU 24/16 MB |
| Server `SpokenAudioTurnSequencer`/bridge maps/TTS client | New WS/new bridge; old bridge `cleanupAll` (`1847-1877`) | New bridge on reconnect; old cleanup | Depends on reconnect (new bridge) | Sequencer advances on generation complete; queued cap 400/6; maps deleted in `emitComplete` `926-975` |
| MainActor per-frame Tasks (`ws.onFrame`/capture UI) | Queued tasks from old frames are not cancelled; check `liveMode`/generation only; `handleServerFrame` guard `1872` | Old tasks not cancelled; `handleServerFrame` continues on new state; `liveMode` stays non-nil | Not cancelled | Always unbounded by design (F2-03) |
