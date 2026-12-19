# Degradation Swarm — Pre-Spawn Inventory

- **Repo:** `/home/stenml/code/thaitalk_ios` (Khuu iOS app + KhuuCore package + backend server)
- **Branch:** `audit/degradation-swarm` (created off `main` @ `bb5e96b chore(release): v1.9.76`; clean working tree)
- **Mode:** read-only static source audit. Production source and existing tests are not to be modified. No `git stash`, no branch merges into `main`/`master`.
- **Swarm write scope:** only `audits/_swarm/<agent-id>.md` (one file per investigator) plus this inventory and `audits/SWARM_CHECKPOINT.md`.
- **Prompt note:** the inbound task text is truncated after investigator 5's intro. Investigators 6 and 7 below are scoped to the remaining inventory domains named in the prompt: networking/WebSockets/`NWPathMonitor` (S3 connection recovery) and live-transcript UI views/models + app/scene lifecycle (S1/S2 rendering/lifecycle cost).

## Environment / toolchain check (honest limitations)

| Check | Result |
|---|---|
| Host OS | `Linux fedora 7.3.8-300.fc45.x86_64` (Fedora Linux 45 Workstation), `x86_64` |
| Swift | `Swift version 6.4.3 (swift-6.4.3-RELEASE)`, target `x86_64-unknown-linux-gnu` |
| Xcode | **Not available** (`xcodebuild: not found`, `xcrun: not found`) |
| XcodeGen | **Not available** (`xcodegen: not found`) |
| iOS SDK / Simulator / device | **Not available** on this host |
| `rg` | Not installed; use `grep -RIn`, `find`, `sed`, `nl`, `awk`, `wc` |

Consequences: the app target (`Khuu`, `KhuuWidgets`) uses `UIKit`, `SwiftUI`, `AVFAudio`, `CarPlay`, `Speech`, `Translation`, and iOS 26 APIs that cannot compile or run on Linux. Runtime checks for `AVAudioSession`/`AVAudioEngine` route changes, CarPlay templates on a head unit, real `URLSessionWebSocketTask` drops, and SwiftUI frame timing require macOS + Xcode + iOS hardware/simulator. This swarm is **static source analysis with exact line citations**, not runtime reproduction. Findings that need hardware confirmation must say so and still carry a concrete code-level mechanism.

## Symptom labels

- **S1-Live:** Live translation continuously degrades the longer it runs (slower, less accurate, worse overall); only cycling live translation off and back on fixes it.
- **S2-CarPlay:** CarPlay experience progressively degrades over time (slower, less accurate, more sluggish).
- **S3-Network:** Connection losses are poorly handled (drops, hangs, bad recovery, or dirty state after reconnect).

## Evidence bar (mandatory for every finding in every shard)

1. Exact `file:line` reference (verified with `nl -ba` / `grep -n`; lines are relative to repo root).
2. Verbatim offending code snippet in a fenced block (copy exact source text).
3. Concrete step-by-step degradation mechanism answering **why it gets worse over minutes rather than failing immediately** (state/queue/context that accumulates; who produces faster than who consumes; reset/respawn behavior).
4. Linked symptom(s): `S1-Live`, `S2-CarPlay`, `S3-Network`.
5. Confidence: `High` or `Medium` only. No `Low`, no "maybe", no speculative guesses.
6. Minimal root-cause fix sketch (what invariant/reset/bound/cancel/lifecycle change removes the mechanism).

If a lead cannot be proven to that bar, put it under **"Leads not meeting evidence bar"** with the missing proof, or omit it. Do not inflate lists with guesses.

---

## Investigator assignments

### 1. `inv-cycle-diff` → `audits/_swarm/01-cycle-diff.md`

**Mission:** Smoking-gun reset diff. Trace every line executed on manual OFF→ON cycling vs continuous operation, turn/utterance boundaries, pause/resume, scene background/foreground, route switches, and automatic/soft reconnects. Build the required reset matrix and flag every resource reset on a manual cycle that survives soft reconnects, errors, route changes, or long sessions.

**Required table columns:**
`State / Buffer / Task / Timer / Observer / Socket / Audio Node | Reset on Manual Cycle? | Reset on Soft Reconnect? | Reset on Route Change? | Reset Between Utterances? | Accumulation Risk`

**Primary files:**
- `Khuu/Features/Session/ConversationViewModel.swift` (all lifecycle: `startAutoLive`, `startManualTurn`, `finishManualTurn`, `stopLiveSession`, `handleServerFrame`, `handleSocketDisconnected`, `handleAudioRouteDidChange`, `handleAutoCarProfileChanged`, `handleAudioInterruption`, `handleMediaServicesReset`, `handleNetworkBecameOnline`, `handleNetworkInterfaceChanged`, `bindAudioEngineCallbacks`, `syncAudioConfig`, `buildSessionStartOptions`, `activateCarPlaySurfaces`/`syncCarPlaySurfaces`, cache/debounce/timer tasks)
- `Khuu/Protocol/LiveWebSocketClient.swift` (`connect`, `disconnect`, `shutdownWithoutCallbacks`, `reconnectNowIfWaiting`, `forceReconnect(reason:)`, `openSocket`, pending-frame reset points)
- `Khuu/Audio/LiveAudioEngine.swift` (ownership lease handoff, `startCapture`, `stopCapture`, `stopAll`, `flushLivePlayback`, graph teardown/rebuild, tap buffer pool, converter/tap lifecycle, playback lane state, captured-turn audio, `updateConfig`)
- `Khuu/Audio/AudioRouteController.swift` (`ensureActive`, `apply`, `deactivate`, observers, car profile sync, shared AirPods rechecks, activity tokens)
- `Khuu/App/AppContainer.swift`, `Khuu/App/KhuuApp.swift`, `Khuu/App/KhuuAppDelegate.swift` (scene active/background, launch, mode handoff to Walkie, system integration closures)
- `Khuu/Protocol/OfflineTranslationService.swift` (offline fallback/recognition/TTS state across sessions)
- `Khuu/Audio/LiveActivityController.swift`, `Khuu/Audio/NowPlayingSessionController.swift`
- `Packages/KhuuCore/Sources/KhuuCore/Live/LiveSessionLifecycleReducer.swift`
- `Packages/KhuuCore/Sources/KhuuCore/Core/LiveTurnBuffer.swift`, `AdaptiveEchoShield.swift`, `LiveSpeechGate.swift`, `PCMCodec.swift`, `WebSocketReconnectPolicy.swift`
- `Packages/KhuuCore/Sources/KhuuCore/Reducers/ManualHandshakeBuffer.swift`, `LiveStreamWatchdog.swift`, `LivePlaybackProgressTracker.swift`, `TurnSignatureRegistry.swift`

**Server-side cross-reference (only where needed to prove reset differences between new WS session and soft reconnect):**
- `backend/server/liveBridge.ts`, `backend/server/unifiedLiveBridge.ts`, `backend/server/liveBridgeTypes.ts`, `backend/server/geminiLiveTranslateBridge.ts`, `backend/server/geminiLiveDuplexBridge.ts`, `backend/server/geminiLiveNativeBridge.ts`, `backend/server/liveSttSession.ts`, `backend/server/sonioxSttSession.ts`, `backend/server/geminiTranscribeSttSession.ts`, `backend/server/liveTranslators/*.ts`

**Deliverables:** lifecycle trace with line refs; full reset matrix; "reset only on manual cycle" list ranked; confirmed findings meeting evidence bar.

---

### 2. `inv-queues-latency` → `audits/_swarm/02-queues-latency.md`

**Mission:** Buffers, backpressure and latency creep. Trace every audio chunk, PCM frame, transcript token, translation item, and TTS chunk from mic capture through STT/translation to speaker playback. Hunt strictly for:
- unbounded `AsyncStream` buffering / missing `bufferingNewest`/drop policy (note: only `OfflineTranslationService.swift` has an `AsyncStream`; inspect it and any other producer/consumer queues)
- FIFO arrays/queues where producer outpaces consumer
- stale audio/interim chunks piling up and being processed late
- missing cancellation/expiry of superseded utterances
- growing copies across `await`
- O(n) or O(n²) per-chunk work (re-encoding, re-diffing, re-parsing, full-string rebuilds)

**Primary files:**
- `Khuu/Audio/LiveAudioEngine.swift` (capture tap path, DSP queue, `processCopiedInputBufferOnDspQueue`, `processQueuedCaptureFramesOnDspQueue`, tap buffer pool, converter creation, playback lane scheduling/queueing, barge fade, flush work items, captured-turn audio retention, `enqueueLivePCM24k`)
- `Khuu/Audio/AudioBufferTransferBox.swift`
- `Packages/KhuuCore/Sources/KhuuCore/Core/LiveTurnBuffer.swift` (append/merge/lookup complexity, unbounded turn arrays, metadata maps)
- `Packages/KhuuCore/Sources/KhuuCore/Core/LiveSpeechGate.swift`
- `Packages/KhuuCore/Sources/KhuuCore/Core/AdaptiveEchoShield.swift`
- `Packages/KhuuCore/Sources/KhuuCore/Core/PCMCodec.swift`
- `Packages/KhuuCore/Sources/KhuuCore/Core/LiveWireFrames.swift`
- `Packages/KhuuCore/Sources/KhuuCore/Live/SonioxLiveTurnAssembler.swift`
- `Packages/KhuuCore/Sources/KhuuCore/Live/SonioxDuplexLogic.swift`
- `Packages/KhuuCore/Sources/KhuuCore/Live/LiveTranscriptLogic.swift`
- `Packages/KhuuCore/Sources/KhuuCore/Reducers/LivePlaybackProgressTracker.swift`
- `Packages/KhuuCore/Sources/KhuuCore/Reducers/LiveAudioMeter.swift`
- `Packages/KhuuCore/Sources/KhuuCore/Reducers/LiveStreamWatchdog.swift`
- `Packages/KhuuCore/Sources/KhuuCore/Reducers/ManualHandshakeBuffer.swift`
- `Packages/KhuuCore/Sources/KhuuCore/Reducers/TurnSignatureRegistry.swift`
- `Khuu/Protocol/LiveWebSocketClient.swift` (pendingFrames bounds/eviction, serial send queue, `inFlightSends`, receive loop decode cost, ping loop)
- `Khuu/Protocol/OfflineTranslationService.swift` (`AsyncStream.makeStream` input sequence and recognizer/TTS queues)
- `Khuu/Protocol/KhuuAPIClient.swift` (response payload handling, retries/backoff in fallback paths)
- `Khuu/Features/Session/ConversationViewModel.swift` (`handleCaptureFrameFromAudioThread`, `handleServerFrame`, `scheduleVolatileCaptionFlush`, `noteLivePlaybackChunk`, `playbackProgressTask`, TTS cache, turn/transcript storage, `recentContextMessages`, manual fallback tasks, base64/JSON copies)
- `Khuu/CarPlay/KhuuCarPlayAppBridge.swift` (delivery coalescing / pending task, if relevant to S2)
- `Khuu/Audio/LiveActivityController.swift` (snapshot throttling/pending work, if relevant to S2)

**Server-side cross-reference (queues/backpressure only):**
- `backend/server/liveBridge.ts`, `backend/server/unifiedLiveBridge.ts`, `backend/server/liveOutputGate.ts`, `backend/server/geminiLiveTranslateBridge.ts`, `backend/server/geminiLiveDuplexBridge.ts`, `backend/server/geminiLiveNativeBridge.ts`, `backend/server/geminiTranscribeSttSession.ts`, `backend/server/sonioxSttSession.ts`, `backend/server/liveTranslators/*.ts`, `backend/server/sonioxTtsClient.ts`

**Deliverables:** end-to-end chunk/queue flow; bounded vs unbounded inventory; quantified growth/backlog trace at 10, 30, 60 minutes (state assumptions from code); per-chunk complexity findings; confirmed findings meeting evidence bar.

---

### 3. `inv-context-accuracy` → `audits/_swarm/03-context-accuracy.md`

**Mission:** Context bloat, prompt drift and streaming-provider degradation. Inspect every payload/message/config sent to STT, Live Translate, LLM, and TTS APIs. Discover exact providers/models in the repo (`LiveModelId`, `LiveSttBackend`, `LiveTtsBackend`, server translators). Hunt strictly for:
- unbounded conversation/transcript history sent on every turn or kept in a long-lived session (token bloat, slower TTFT, truncation, drifting context, degrading accuracy)
- interim/partial/hallucinated text contaminating rolling context or speaker memory
- missing proactive session rotation before provider duration/context limits
- stuck VAD/endpointing or diarization state
- wrong/mutated language-pair hints
- accumulated silence/noise skewing adaptive state
- how error/timeout responses or empty frames alter subsequent turns

**Primary files:**
- `Khuu/Protocol/LiveWebSocketClient.swift` (`buildWebSocketURL` query params, `sessionInit` construction, `updateOptions`, `send` frames, control frames)
- `Khuu/Features/Session/ConversationViewModel.swift` (`buildSessionStartOptions`, `recentContextMessages(limit:)`, `handleServerFrame`, turn commits, speaker memory updates, guardrail/back-translation, `correctTurn`, `speakAlternativeText`, TTS cache keys, `syncAudioConfig`, capability/model selection, language resolution)
- `Khuu/Protocol/KhuuAPIClient.swift` (TTS/voice-turn/text endpoints and DTO payloads)
- `Packages/KhuuCore/Sources/KhuuCore/Core/KhuuModels.swift` (context/message models, `UserSettings`, `LiveModelId`, `LiveSttBackend`, `LiveTtsBackend`, capabilities, partner profile, glossary, speaker memory, pause pacing, scene preset)
- `Packages/KhuuCore/Sources/KhuuCore/Core/LiveWireFrames.swift` (client/server frames: sessionInit, contextSeed, memoryUpdate, ambientUpdate, transcript, turnComplete, error)
- `Packages/KhuuCore/Sources/KhuuCore/Core/LiveTurnLanguageResolver.swift`
- `Packages/KhuuCore/Sources/KhuuCore/Core/LiveTurnBuffer.swift`
- `Packages/KhuuCore/Sources/KhuuCore/Core/TranslationGuardrail.swift`
- `Packages/KhuuCore/Sources/KhuuCore/Core/UncertainTextSegmenter.swift`
- `Packages/KhuuCore/Sources/KhuuCore/Core/LiveSpeechGate.swift`
- `Packages/KhuuCore/Sources/KhuuCore/Live/SonioxDuplexLogic.swift`
- `Packages/KhuuCore/Sources/KhuuCore/Live/SonioxLiveTurnAssembler.swift`
- `Packages/KhuuCore/Sources/KhuuCore/Live/LiveTranscriptLogic.swift`
- `Packages/KhuuCore/Sources/KhuuCore/Gathering/GatheringSpeakerRegistry.swift`
- `Packages/KhuuCore/Sources/KhuuCore/Gathering/SpeakerMemoryLogic.swift`
- `Khuu/Features/Gathering/GatheringFeedView.swift` (any transcript/context display or speaker state)

**Server-side provider/prompt/context implementation (in scope — these construct provider payloads and hold long-lived sessions):**
- `backend/server/liveBridge.ts`, `backend/server/liveBridgeTypes.ts`, `backend/server/unifiedLiveBridge.ts`
- `backend/server/geminiLiveTranslateBridge.ts`, `backend/server/geminiLiveDuplexBridge.ts`, `backend/server/geminiLiveNativeBridge.ts`
- `backend/server/liveSttSession.ts`, `backend/server/sonioxSttSession.ts`, `backend/server/geminiTranscribeSttSession.ts`
- `backend/server/liveTranslators/geminiLiveSlotTranslator.ts`, `backend/server/liveTranslators/liveTurnPrompts.ts`, `backend/server/liveTranslators/llmTurnTranslator.ts`, `backend/server/liveTranslators/sonioxDirectTurnTranslator.ts`
- `backend/server/translationService.ts`, `backend/server/liveOutputGate.ts`, `backend/server/geminiClient.ts`, `backend/server/sonioxTtsClient.ts`, `backend/server/sonioxVoiceCloneClient.ts`, `backend/server/openrouterClient.ts`, `backend/server/anthropicClient.ts`
- `backend/server/apiRoutes.ts` (capabilities/model catalog if relevant)

**Deliverables:** provider/model matrix; exact payload shape per path; context-growth math; accuracy-drift mechanism chains; session-rotation audit; confirmed findings meeting evidence bar.

---

### 4. `inv-audio-echo` → `audits/_swarm/04-audio-echo.md`

**Mission:** `AVAudioEngine`, sample rates, feedback loops and playback pile-up. Inspect all `AVAudioSession`, `AVAudioEngine`, `AVAudioConverter`, `installTap`, player/scheduler node, TTS, voice-processing/AEC, interruption, and route-change code. Hunt strictly for:
- duplicate `installTap`, duplicate `NotificationCenter` observers, or leaked converter/engine nodes stacked after route/interruption restarts
- sample-rate/channel-count/frame-size mismatches (8/16/24/48 kHz; HFP vs A2DP vs built-in mic) and stale converters after Bluetooth/AirPods/CarPlay switches causing pitch/speed drift or garbled STT
- acoustic feedback/echo risk: translated playback leaking into the mic (missing/disabled voice processing or wrong `AVAudioSession.Category`/`Mode`/options), causing accuracy to spiral as the model hears its own output
- playback queue creep: TTS chunks backing up behind each other with no drop/catch-up/barge-in flush when audio slows down
- non-idempotent interruption/configuration-change handling (back-to-back events firing overlapping restarts)

**Primary files:**
- `Khuu/Audio/LiveAudioEngine.swift` (entire file: engine graph, `ensureEnginePreparedOnQueue`, `applyRoutingAndChannelMapOnQueue`, `installConfigChangeObserver`, `scheduleConfigRecovery`, `recoverAfterConfigurationChangeOnQueue`, `startCaptureOnQueue`, `stopCaptureOnQueue`, `handleInputTapBuffer`, `processCopiedInputBufferOnDspQueue`, `processQueuedCaptureFramesOnDspQueue`, `makeAudioConverter`, `enqueueLivePCM24kOnQueue`, `schedulePendingLaneBuffersOnQueue`, `playWavDataOnQueue`, lane/echo state)
- `Khuu/Audio/AudioRouteController.swift` (entire file: session category/mode/options config per profile, route observers, interruption handlers, route rechecks, AirPods/Car audio profiles, `setHardwareInputMuted`)
- `Khuu/Audio/AudioBufferTransferBox.swift`
- `Khuu/Audio/AmbientSoundAnalyzer.swift`
- `Packages/KhuuCore/Sources/KhuuCore/Core/AdaptiveEchoShield.swift`
- `Packages/KhuuCore/Sources/KhuuCore/Core/LiveSpeechGate.swift`
- `Packages/KhuuCore/Sources/KhuuCore/Core/PCMCodec.swift`
- `Khuu/Features/Session/ConversationViewModel.swift` (audio config sync, route/interruption/media-services handlers, playback state callbacks, `noteLivePlaybackChunk`, `syncAudioConfig`, `handleCaptureFrameFromAudioThread`, mute/echo-leak flags, `interruptLivePlayback`, replay paths)
- `Khuu/Protocol/OfflineTranslationService.swift` (offline TTS/speech audio session interactions and echo-shield hooks)
- `Khuu/Features/Settings/NativeAudioControls.swift`
- `Khuu/App/Info.plist` (background audio mode, microphone/Bluetooth descriptions, CarPlay/audio config)
- `Khuu/App/AppContainer.swift`, `Khuu/App/KhuuApp.swift` (audio session lifecycle wiring / scene phase)
- `Packages/KhuuCore/Sources/KhuuCore/Core/KhuuModels.swift` (audio profile/settings defaults if relevant)

**Deliverables:** audio graph/operator map; session configuration matrix; converter/rate/channel mismatch analysis; echo/full-duplex analysis; observer/tap/task leak analysis; playback pile-up math; confirmed findings meeting evidence bar.

---

### 5. `inv-carplay` → `audits/_swarm/05-carplay.md`

**Mission:** CarPlay UI throttling, audio routing and scene lifecycle. Inspect ALL CarPlay files, scene delegates, `Info.plist` CarPlay scene configuration, app bootstrap for cold CarPlay launch, bridge/coalescing, content/template rebuild paths, and CarPlay audio route switching.

**Primary files:**
- `Khuu/CarPlay/KhuuCarPlayAppBridge.swift`
- `Khuu/CarPlay/KhuuCarPlayContentBuilder.swift`
- `Khuu/CarPlay/KhuuCarPlaySceneDelegate.swift`
- `Khuu/CarPlay/KhuuCarPlayTemplateBuilder.swift`
- `Khuu/App/Info.plist` (scene manifest, `CPTemplateApplicationScene`, background audio)
- `Khuu/App/KhuuAppDelegate.swift`, `Khuu/App/KhuuApp.swift`, `Khuu/App/AppContainer.swift` (cold CarPlay bootstrap, scene lifecycle, `KhuuCarPlayAppBridge` wiring)
- `Khuu/Audio/AudioRouteController.swift` (CarPlay route detection, auto Car audio profile, route/activation/deactivation, observers)
- `Khuu/Features/Session/ConversationViewModel.swift` (CarPlay surface sync methods, `handleAutoCarProfileChanged`, `currentCarPlaySnapshot`, `activateCarPlaySurfaces`, `performCarPlaySurfaceSync`, `syncCarPlayAppBridge`, frame handling that triggers sync, `carPlaySyncTask` throttle, turns/recent context feeding history)
- `Khuu/Audio/LiveActivityController.swift` (snapshot/content state and action bus, since CarPlay reuses it)
- `Khuu/Audio/NowPlayingSessionController.swift`, `Khuu/Audio/NowPlayingCardRenderer.swift` (if they affect CarPlay media/UI/route or shared main-thread work)
- `Khuu/Shared/KhuuLiveActivityAttributes.swift` (CarPlay action/snapshot models if referenced)
- `Khuu/DesignSystem/Copy/PaneCopy.swift` (only CarPlay-referenced copy helpers if needed)
- `Packages/KhuuCore/Sources/KhuuCore/Core/KhuuModels.swift` (`CarPlaySurfaceSnapshot` and related model definitions)
- `Packages/KhuuCore/Sources/KhuuCore/Core/LiveWireFrames.swift` (if snapshot/transcript fields relevant)
- `KhuuWidgets/KhuuLiveActivityWidget.swift`, `KhuuWidgets/KhuuWidgetsBundle.swift` (only if shared state/activity updates interact with CarPlay)

**Cross-reference:** `Khuu/Features/FaceToFace/*` and `Khuu/Features/Gathering/*` only to compare phone vs CarPlay update cadence/rebuild effects; not primary.

**Deliverables:** CarPlay scene/session lifecycle trace (cold launch, connect/disconnect, background/foreground, reconnect); bridge coalescing/throttle analysis; `CPInformationTemplate`/`CPListTemplate` update semantics and rebuild cost as turns/transcript grow; audio route/activation analysis; main-thread contention links to S1/S2; confirmed findings meeting evidence bar.

---

### 6. `inv-network-recovery` → `audits/_swarm/06-network-recovery.md`

**Mission:** Connection loss, reconnect and state hygiene (S3). Trace every drop path, hang, server `error`/close, watchdog trigger, network interface switch, route switch reconnect, forceReconnect, reconnect backoff, queued-frame handling, manual fallback, and post-reconnect state reconciliation.

**Primary files:**
- `Khuu/Protocol/LiveWebSocketClient.swift` (entire file: state machine, generation guards, `connect`, `updateOptions`, `disconnect`, `shutdownWithoutCallbacks`, `reconnectNowIfWaiting`, `forceReconnect`, cooldown, attempt budget, `appendPendingFrameLocked`, `dequeueFrameLocked`, `send`, `transmit`, `openSocket`, `runReceiveLoop`, `runPingLoop`, `handleSendError`, `handleSocketFailure`, `isNonRetryableFailure`)
- `Khuu/App/NetworkMonitor.swift` (`NWPathMonitor`, debounce, `onBecameOnline`, `onInterfaceChanged`, initial path wait)
- `Packages/KhuuCore/Sources/KhuuCore/Core/WebSocketReconnectPolicy.swift`
- `Khuu/Features/Session/ConversationViewModel.swift` (network handlers, `handleSocketDisconnected`, `evaluateStreamWatchdog`, `startStreamWatchdog`, `handleServerFrame` error/ready frames, `handleAudioRouteDidChange` reconnect, `handleAutoCarProfileChanged`, manual fallback paths, `ws.forceReconnect` call sites, `syncCarPlaySurfaces` after reconnect, stale state on reconnect, sessionGeneration)
- `Packages/KhuuCore/Sources/KhuuCore/Reducers/LiveStreamWatchdog.swift`
- `Packages/KhuuCore/Sources/KhuuCore/Reducers/ManualHandshakeBuffer.swift`
- `Packages/KhuuCore/Sources/KhuuCore/Core/LiveWireFrames.swift` (ready/error frames, handshake fields)
- `Khuu/Protocol/KhuuAPIClient.swift` (timeouts, retries, fallback REST calls after WS loss)
- `Khuu/Protocol/OfflineTranslationService.swift` (offline fallback after network loss)
- `Khuu/Protocol/WalkieWebSocketClient.swift` (only shared reconnect-policy/pattern cross-ref; note if same bugs affect live)
- `Khuu/App/KhuuApp.swift`, `Khuu/App/AppContainer.swift` (scene active triggers, `reconnectNowIfNeeded`, network wiring)
- `Khuu/Features/Settings/ServerConnectionSheet.swift` (server URL/token changes and force-reconnect behavior if relevant)
- `Packages/KhuuCore/Sources/KhuuCore/Core/KhuuURLBuilder.swift` (WS URL base/token handling)

**Server-side cross-reference:**
- `backend/server.ts` (upgrade routing), `backend/server/apiRoutes.ts` (ready/503 behavior), `backend/server/httpSecurity.ts`
- `backend/server/liveBridge.ts`, `backend/server/unifiedLiveBridge.ts`, `backend/server/liveBridgeTypes.ts`
- `backend/server/geminiLiveTranslateBridge.ts`, `backend/server/geminiLiveDuplexBridge.ts`, `backend/server/geminiLiveNativeBridge.ts`
- `backend/server/liveSttSession.ts`, `backend/server/sonioxSttSession.ts`, `backend/server/geminiTranscribeSttSession.ts`
- `backend/server/liveOutputGate.ts`, `backend/server/liveTranslators/*.ts`

**Deliverables:** client + server socket state machine; every failure path mapped to behavior; attempt-budget/backoff/cooldown analysis; pending-frame and queued-audio semantics across reconnect; stale/dirty state after reconnect; hang scenarios; confirmed findings meeting evidence bar.

---

### 7. `inv-ui-lifecycle` → `audits/_swarm/07-ui-lifecycle.md`

**Mission:** Live-transcript UI views/models, main-thread cost and app/scene lifecycle effects on S1/S2. Inspect the SwiftUI transcript/face-to-face/gathering surfaces plus the `@Observable` model paths that mutate on every audio/transcript/playback update. Hunt for view-update coupons, per-frame/per-token full rebuilds, unbounded lists in layout, observation churn, high-frequency @Observable writes, animation lifts, memory growth in persisted transcripts/speaker rails, and lifecycle listeners/tasks that accumulate. Also verify whether UI work is scheduled every frame/tick regardless of visibility (phone backgrounded, CarPlay active, Walkie mode).

**Primary files:**
- `Khuu/Features/FaceToFace/FaceToFaceScreen.swift`, `FaceToFacePaneState.swift`, `CenterControlSpineView.swift`, `HealthBannerView.swift`, `PartnerBottomDockView.swift`, `PartnerPaneView.swift`, `PartnerProfileCardView.swift`, `PartnerStatusActionsView.swift`, `PartnerTurnStageView.swift`
- `Khuu/Features/Gathering/GatheringFeedView.swift`, `GatheringFooterView.swift`, `GatheringScreen.swift`, `GatheringSpeakerRail.swift`
- `Khuu/Features/Session/ConversationViewModel.swift` (observable properties and mutation frequency: `turns`, `activeTurns`, `activeHealthBanner`, `diagnostics`, `audioLevel`, `isVoiceDetected`, `recordingElapsedSeconds`, `isPlayingLiveAudio`, `viewingTurnIndexFromEnd`, `syncCarPlaySurfaces`, `startRecordingTimer`, `startStalePruneLoop`, `handleServerFrame` UI updates, `scheduleVolatileCaptionFlush`)
- `Khuu/Features/Session/TurnTextFormatting.swift`
- `Khuu/DesignSystem/AudioBarsView.swift`, `UncertainTextView.swift`, `KhuuComponents.swift`, `KhuuTheme.swift`, `KhuuToast.swift`, `HapticsController.swift`
- `Khuu/Features/Settings/LiveDiagnosticsHudView.swift`, `LiveSettingsSheet.swift`, `DevSettingsSheet.swift`, `NativeAudioControls.swift`, `ServerConnectionSheet.swift`
- `Khuu/App/KhuuApp.swift`, `Khuu/App/AppContainer.swift`, `Khuu/App/KhuuAppIntents.swift`, `Khuu/App/AppOrientationPolicy.swift`
- `Khuu/Shared/KhuuLiveActivityAttributes.swift`, `KhuuWidgets/KhuuLiveActivityWidget.swift`, `KhuuWidgets/KhuuWidgetsBundle.swift`
- `Khuu/Audio/LiveActivityController.swift`, `Khuu/Audio/NowPlayingSessionController.swift` (main-actor/activity update pressure)
- `Khuu/Storage/LocalPersistence.swift` (settings/turn persistence growth, flush/write behavior on main actor)
- `Khuu/DesignSystem/Copy/PaneCopy.swift`, `SpineCopy.swift` (only if called in hot UI paths)
- `Packages/KhuuCore/Sources/KhuuCore/Core/KhuuModels.swift` (`ConversationTurn`, transcript/model arrays, memory types)
- `Packages/KhuuCore/Sources/KhuuCore/Core/LiveTurnBuffer.swift` (model-to-UI diff cost)
- `Packages/KhuuCore/Sources/KhuuCore/Core/UncertainTextSegmenter.swift` (per-token/per-render segmentation cost)
- `Khuu/Features/Walkie/WalkieViewModel.swift` (only shared engine/visibility/scene lifecycle interactions that can leak or contend with live translation)

**Deliverables:** UI data-flow map from audio/server frames to SwiftUI body evaluation; per-frame/per-token cost findings; list/transcript growth and observation-churn findings; scene background/CarPlay/Walkie visibility effects; confirmed findings meeting evidence bar.

---

## File coverage map (domain → assigned investigators)

| Domain / files | Investigators |
|---|---|
| `Khuu/Features/Session/ConversationViewModel.swift` | 1, 2, 3, 4, 5, 6, 7 (different concerns; read-only) |
| `Khuu/Audio/LiveAudioEngine.swift`, `AudioRouteController.swift`, `AudioBufferTransferBox.swift`, `AmbientSoundAnalyzer.swift` | 1, 2, 4 (+5 CarPlay routing) |
| `Khuu/Protocol/LiveWebSocketClient.swift`, `KhuuAPIClient.swift`, `OfflineTranslationService.swift` | 1, 2, 3, 6 (4 offline audio hooks) |
| `Khuu/CarPlay/*` | 5 (2 bridge coalescing; 7 only if activity state shares) |
| `Khuu/App/*`, `Khuu/Shared/*`, `KhuuWidgets/*` | 1, 4, 5, 6, 7 |
| `Khuu/Features/FaceToFace/*`, `Gathering/*` | 7 (+5 phone-vs-CarPlay cross-ref; 3 gathering speaker/context) |
| `Khuu/Features/Settings/*`, `DesignSystem/*` | 4, 5, 7 |
| `Packages/KhuuCore/Sources/KhuuCore/Core/*` | 1, 2, 3, 4, 5, 6, 7 as relevant |
| `Packages/KhuuCore/Sources/KhuuCore/Live/*`, `Reducers/*` | 1, 2, 3, 6 |
| `Packages/KhuuCore/Sources/KhuuCore/Gathering/*` | 3 |
| `backend/server/liveBridge.ts`, `unifiedLiveBridge.ts`, `liveBridgeTypes.ts`, `geminiLive*Bridge.ts`, `*SttSession.ts`, `liveTranslators/*` | 1 (session reset), 2 (queues), 3 (provider context/prompts), 6 (connection lifecycle) |
| `backend/server.ts`, `apiRoutes.ts`, `httpSecurity.ts` | 6 (and 3 for model capabilities) |

No source or test file is edited by any investigator. No investigator writes to another investigator's output file. If a finding belongs to another specialist's shard, list it under **"Cross-shard handoffs"** with line refs rather than expanding scope.
