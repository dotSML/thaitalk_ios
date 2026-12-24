# Audit Suspected Latent Bugs (Hands-Off Registry)

> **Policy:** Every item below was discovered during the Wave 1 exhaustive read-only audit (100% of 313 tracked code/test files) without modifying runtime behavior. Fixing any of these would alter observable behavior on at least one input, so all remain **strictly hands-off** during this zero-drift refactor. Verify each with a focused failing reproduction test in a dedicated follow-up bugfix PR.

---

## iOS App, Storage, Protocol, Shared & Widgets (`shard-01`)

1. **`Khuu/Storage/LocalPersistence.swift:521-528`** — `ensureProtectedDirectory` inserts the directory URL into `preparedDirectoriesLock` even when `applyFileProtection` or `excludeFromBackup` fails and returns `false`. A subsequent save hits the prepared fast path (`:506-507`) and returns `true` without retrying protection/backup attributes.
   - *Repro:* Force protection/backup calls to fail on attempt 1 then succeed on attempt 2; write 1 aborts, write 2 proceeds into an unverified directory.
2. **`Khuu/Storage/KeychainStore.swift:49,227-232,246`** *(also noted in `PROJECT_SPEC.md`)* — Non-`errSecItemNotFound` OSStatus read errors collapse into cached `nil` negative hits for process lifetime; `delete(for:)` caches `nil` even if `SecItemDelete` fails.
3. **`Khuu/Protocol/OfflineTranslationService.swift:535-543,1163-1179`** — `refreshPackStatus` marks the pack `.unsupported` if either direction is unsupported; `translateText` rejects `packStatus == .unsupported` before checking the requested direction's `.installed` fast path.
   - *Repro:* Asymmetric `LanguageAvailability` (`en→th == .installed`, `th→en == .unsupported`) causes `en→th` translation to throw code 4 instead of running the installed direct session.
4. **`Khuu/Protocol/LiveWebSocketClient.swift:1460-1481`** — Binary KPT1 receive captures callbacks under the lock, then invokes `onBinaryAudio`/fallback `onFrame` without a post-unlock `isGenerationCurrent` recheck (unlike `pong` at `:1509-1514` and JSON frames at `:1651-1653`).
   - *Repro:* Disconnect/reconnect on MainActor between lock release and callback invocation to deliver stale binary TTS audio from a superseded generation.
5. **`Khuu/Shared/KhuuLiveActivityAttributes.swift:109-116`** — `tailFit(_:maxChars:)` documents truncation beyond `maxChars`, but its `maxChars >= 8` guard returns the full trimmed string unchanged for smaller positive caps.
   - *Repro:* `tailFit("abcdef", maxChars: 4)` returns `"abcdef"` (length 6 > 4).

## iOS Audio Engine, Pipelines & Surfaces (`shard-02`)

6. **`Khuu/Audio/AudioPlaybackPipeline.swift:971-973,1030,1244`** — Direct `AVAudioPlayerNode.stop()` calls (and mixer volume writes at `:927`, `:975`) are not wrapped in `KhuuObjCException.perform`, unlike `stopAllPlayersOnQueue` and teardown paths.
   - *Repro:* Trigger barge-in flush, replay replacement, or stop while CoreAudio route/config teardown invalidates the node graph; an AVFAudio `NSException` can escape Swift.
7. **`Khuu/Audio/AudioPlaybackPipeline.swift:610-620`** — If `AVAudioPCMBuffer` allocation fails after extracting pending chunks, the burst is restored to pending buffers without scheduling a retry timer (unlike the engine-not-running path at `:641-652`).
   - *Repro:* Transient allocation failure under memory pressure leaves restored pending audio stalled until another enqueue or flush.
8. **`Khuu/Audio/CarPlayWidgetSyncController.swift:410-423`** — `markSessionEndedIfIdle()` writes an ended payload without canceling active heartbeat/trailing flush tasks or updating `lastWrittenPayload`/`reloadGate` (and bypasses `writeGeneration`).
   - *Repro:* Invoke `markSessionEndedIfIdle()` while heartbeat is active; next `heartbeatTick` (`:568-624`) re-writes `lastWrittenPayload` (`isSessionActive: true`), resurrecting the ended widget state.
9. **`Khuu/Audio/LiveActivityController.swift:608-610,668-671,705-708`** — While `isStarting` is true, `start(snapshot:contentState:)` and `update(snapshot:immediate:contentState:)` store only `snapshot` in `pendingStartSnapshot`; replay invokes `update(snapshot: pending, immediate: true, contentState: nil)`.
   - *Repro:* Call `update` with custom `contentState` (or `immediate: false`) during an in-flight start; custom content state is dropped and forced immediate.

## iOS Session, FaceToFace & Gathering (`shard-03`)

10. **`Khuu/Features/Session/ConversationViewModel.swift:781-851,2961-2964,3050-3076,3286-3311`** — `applyAudioProfile`, `handleAudioRouteDidChange`, `handleAutoCarProfileChanged`, and `handleMediaServicesReset` delegate to `SessionConnectionStore`, whose internal `syncAudioConfig()` does not call `ConversationViewModel.refreshInboundAudioGate()`. `InboundAudioGateState.effectiveProfile` and dual-route settings remain stale for the inbound audio fast path.
    - *Repro:* Start Auto Live with autoPlay on, switch to `.sharedAirPods` via route/profile change, then receive binary/JSON TTS; fast path routes to the stale profile/bus until another VM `syncAudioConfig()` runs.
11. **`Khuu/Features/Session/TranscriptStageStore.swift:1056-1073`** — `playReplayData` completion checks only `replayingTurnId == turnId` without a replay generation token. Because `AudioPlaybackPipeline.playWavDataOnQueue` invokes displaced prior completions when a new WAV starts, rapid double-replay of the same turn can clear `replayingTurnId` and trigger `maybeDeactivateAfterTrailingPlaybackHook()` during the new playback.
12. **`Khuu/Features/Session/ConversationViewModel.swift:699-723`** — `previewSavedVoice` has two races: stale request errors unconditionally overwrite `savedVoiceErrorMessage` even after a newer slot started (`:717-722`), and WAV completion checks only `previewingVoiceSlot == slot` without a generation token (`:704-712`).
13. **`Khuu/Features/FaceToFace/PartnerPaneView.swift:445-469` + `PartnerProfileCardView.swift:26-29,252-259`** — `PartnerPaneView` never passes `onToggleVoiceOutput`, so the profile-card voice toggle bypasses `ConversationViewModel.toggleVoiceOutput()` (`:756-764`) and omits `KhuuUsageTelemetry.logVoiceOutputToggle` (while still mutating settings/flushing via `persistSettings`).
14. **`Khuu/Features/Session/ConversationViewModel.swift:1065-1136,1281-1406`** — Manual `useLocalTurn` (Apple Offline / offline fallback) returns before `beginSessionTelemetry(mode: "manual")` (`:1147`), so `stopLiveSession()` sees `telemetryWasActive == false` and skips `logSessionStart`/`logSessionEnd` for local offline manual sessions.

## iOS Walkie, Settings & DesignSystem (`shard-04`)

15. **`Khuu/Features/Settings/ServerConnectionSheet.swift:278-280,504-507,549-569,630-635`** — Replaced/cancelled `testTask` runs `defer { isTesting = false }` and error-status writes without an attempt token; an older slow task finishing after a newer attempt started can clear the spinner or write stale error text.
16. **`Khuu/Features/Settings/ServerConnectionSheet.swift:504-507,574-578,626-635`** — `dismissAfterSave` is not cleared on validation/health failure; failing Done -> Save & Test leaves `dismissAfterSave == true`, causing a later regular Save & Test Connection click to auto-dismiss the sheet on success.
17. **`Khuu/Features/Walkie/WalkieRoomStore.swift:305-310,341-356`** — `createRoom`/`joinRoom` catch blocks mutate `errorMessage` (and `joinRoom` 404 cleanup/token deletion) without verifying `roomSessionId`/`currentServerScope`; a slow failed request after `leaveRoom()` or server switch can pollute the new state.
18. **`Khuu/Features/Walkie/WalkieVoiceStore.swift:293-301`** — Canceling while first-use microphone permission is still pending (`isStartingRecording == true`, `isRecordingVoice == false`) invokes `stopCapture()`, `clearManualCaptureBuffer()`, and `releaseAudioEngineOwnership()` before this start acquired ownership or began capture.
19. **`Khuu/Features/Settings/DevSettingsSheet.swift:455-459`, `LiveDiagnosticsHudView.swift:306-310`, `WalkieShareSheet.swift:120-124`** — Unstored/uncancelled copy-confirmation reset tasks allow a rapid double-tap's first 1.6s/1.8s sleep to clear `copiedJson`/`copiedSnapshot`/`copiedCode` prematurely.

## `Packages/KhuuCore` (`shard-05`, `shard-06`)

20. **`Packages/KhuuCore/Sources/KhuuCore/Core/KhuuModels.swift:1633-1640`** — `LiveCapabilities.init(from:)` does not canonicalize legacy `.gemini4Live` in `defaultProModel` or `proModels` (unlike `models`, `defaultModel`, and `readyLiveModel`), allowing `effectiveLiveModel(gatheringActive: true)` to return `.gemini4Live`.
21. **`Packages/KhuuCore/Sources/KhuuCore/Core/PCMCodec.swift:253-278`** — `decodeWavToFloat32PCM` clamps declared chunk size to remaining bytes and breaks at `seenFmt && seenData` before the `paddedRaw > remaining` boundary check, accepting truncated WAV payloads as partial PCM instead of returning `nil`.
22. **`Packages/KhuuCore/Sources/KhuuCore/Gathering/GatheringSpeakerRegistry.swift:70,74,78,566`** — Huge finite `sampleRate` (e.g., `1e300`) passes `isFinite && >= 4000` and traps on `Int(...)` conversion in `estimateSpeakerPitchHz` and `recordSpeakerSpeech`.
23. **`Packages/KhuuCore/Sources/KhuuCore/Gathering/SpeakerMemoryLogic.swift:53`** — `cleanShortTerm(_:maxLen:)` traps on negative `maxLen` via `units.prefix(maxLen)`.
24. **`Packages/KhuuCore/Sources/KhuuCore/Reducers/LivePlaybackProgressTracker.swift:320`** — Huge finite `nowMs` delta (e.g., `1e300` or `-1e308 -> 1e308`) overflows/traps converting to `Int`.
25. **`Packages/KhuuCore/Sources/KhuuCore/Reducers/LivePlaybackProgressTracker.swift:337-359`** — `hasQueuedNewerTurn = entries.count > 1` counts entries finished earlier in the same tick, which can prematurely finalize the last open simultaneous turn with `audioEnded: true` while `streamCompleted == false`.
26. **`Packages/KhuuCore/Sources/KhuuCore/Reducers/LiveStreamWatchdog.swift:158-164`** — `clearStall()` leaves `didForceReconnectForStall` set and `evaluate` never clears it on healthy transitions without `noteServerFrame`/`reset`, preventing a second stall-triggered forced reconnect.
27. **`Packages/KhuuCore/Sources/KhuuCore/Reducers/ManualHandshakeBuffer.swift:579,687`** — `BoundedOutboundRingBuffer` uses unchecked `Int` addition with caller-supplied `byteCount`; appending `Int.max` twice traps on `droppedBytes += frame.byteCount`.
28. **`Packages/KhuuCore/Sources/KhuuCore/Reducers/LiveAudioMeter.swift:41-42`** — `(totalSamplesWindow * 95)` can trap on `Int` overflow with extreme `sampleCount` / mutated public window fields.
29. **`Packages/KhuuCore/Sources/KhuuCore/Walkie/WalkieMessageStore.swift:13`** — Negative `maxCount` traps at `Array(sorted.suffix(maxCount))`.

## Backend Core HTTP, Security, Walkie, Clients & Scripts (`shard-07`)

30. **`backend/server/pushService.ts:116-156`** — `isPrivateOrLocalHostname` misses IPv4-mapped IPv6 forms normalized by Node (`[::ffff:7f00:1]`) and broader link-local ranges (`[fe90::1]`), permitting private/loopback IPv6 webhook URLs.
31. **`backend/server/savedVoicesStore.ts:153-166`** — `set()` validates `sanitizeClonedVoiceId(record.voiceId)` but persists/returns the raw untrimmed `record.voiceId`, whereas reloading trims it via `sanitizeLoadedRecord`.
32. **`backend/server/httpSecurity.ts:591-598`** — `LIVE_BINARY_TTS_TARGET_LANG_TO_CODE[params.targetLang]` uses prototype-chain lookup; `targetLang: 'toString'` or `'__proto__'` resolves to an inherited property, bypasses the undefined check, and encodes target lang `0` instead of returning `null`.
33. **`backend/server/walkieStore.ts:1445-1497,928-970`** — Revoking the partner clears `partner_device_id` and sets `member_count = 1` without removing the partner row from `walkie_members`, so `getRoomSnapshot` still returns an offline `members.partner` while room fields report unpaired.
34. **`.agents/skills/build-and-download-ipa/scripts/build_and_download_ipa.sh:597-600`** — Rollout verification reads `containers[0].image` while `get_deployed_backend_image` (`:437-459`) looks up `${BACKEND_CONTAINER}` by name; a leading sidecar container would falsely trigger rollback.
35. **`scripts/linux/install_local_ipa.sh:90-107`** — Inline Python JSON parsing is unguarded under `set -e`, so corrupt/non-object `source.json` aborts with a traceback even when `--allow-unverified` is supplied.
36. **`scripts/ci/check_contracts.py:350-443,936,959,1056`** — Non-dict fixture roots or corrupt `Info.plist` files raise uncaught `AttributeError`/`TypeError`/plist exceptions instead of returning structured validation errors.

## Backend Translation Service & Soniox Clients (`shard-08`)

37. **`backend/server/sonioxTtsClient.ts:576-580`** — In `openHedgedSocket`, when `this.closed || this.isClosed()` becomes true as candidate 0 resolves, it returns early without incrementing `finishedCount` or calling `finish()`, potentially leaving `ensureConnected().connectingPromise` pending forever and keeping the hedge timer alive.
38. **`backend/server/sonioxSttSession.ts:1153-1162`** — If an early-message replay callback invokes `session.close()`, `start()` breaks out of the replay loop but still installs `this.keepaliveTimer` afterward, leaking an unref'd interval.
39. **`backend/server/sonioxSttSession.ts:2350-2359,2474-2492,1989-1995`** — On `periodic-session-refresh` replacement failure, `finishRuntimeClose(1011)` marks `closed = true` without detaching/terminating the still-open previous `activeWs`, causing later `close()` calls to return early.
40. **`backend/server/sonioxSttSession.ts:721-724`** — `canUpdateGlobalRegionPref` treats `candidateUrls: []` as a custom override (`!params.candidateUrls` is false), preventing global region-preference updates even though `resolveSonioxCandidateUrls` (`:179-181`) treats `[]` as no override.
41. **`backend/server/translationService.ts:1549-1553,1575-1587`** — In `runStreamModel`, `isCancelled()` breaks out of the stream loop instead of throwing, allowing already-buffered valid `pendingDeltas` to flush to `onTextDelta` and resolve as a successful partial translation.

## Backend Live Bridges, Translators & Unified Bridge (`shard-09`, `shard-10`)

42. **`backend/server/geminiTranscribeSttSession.ts:68,176,213-214`** — `connectTimeoutMs` option is stored but never wired into `defaultOpenGeminiTranscribeSession` (which always uses `GEMINI_TRANSCRIBE_CONNECT_TIMEOUT_MS`).
43. **`backend/server/geminiLiveTranslateBridge.ts:1076-1077,1088-1097,830`** — `lastAudioAt` updates before `isIdleAudioPaused` early-returns, so continuous silent audio prevents graceful idle teardown.
44. **`backend/server/geminiLiveTranslateBridge.ts:1167,1248,884-917`** — `onGenderUpdate` and `updateMemory` are no-ops, so subsequent slot rotations/rebinds build instructions and voices from stale gender/memory/glossary values.
45. **`backend/server/liveTranslators/geminiLiveSlotTranslator.ts:1805-1811`** — `emitTurnProgressTick` emits progress only for `queuedTurnIdsByQueue`, omitting `activeGeminiTurns` and `activeFallbackTtsControllers`.
46. **`backend/server/liveTranslators/sonioxDirectTurnTranslator.ts:2213-2236`** — Unscoped `onCancelPlayback()` aborts TTS controllers but never aborts `state.textAbortController`, allowing in-flight fallback text translation to emit late transcripts/completions.
47. **`backend/server/liveBridge.ts:838-905,936-953`** — Returned cleanup function closes `wss` without detaching the anonymous `server.on('upgrade', ...)` listener from the shared HTTP server.
48. **`backend/server/geminiLiveDuplexBridge.ts:903-908`** — Missing-start fallback for `output.transcript.delta` unconditionally routes deltas to model output rather than inferring user vs. model source.
49. **`backend/server/geminiLiveNativeBridge.ts:794-804`** — `openNativeSession`'s `onclose` handler lacks the `isAborted()` guard used by `onmessage`/`onerror`, allowing late `onRuntimeClose(1006, ...)` emission after client abort.
50. **`backend/server/liveBridge.ts:1346`** — Idle max-age timeout error text hardcodes `"90-minute limit"` even when `AUTO_LIVE_MAX_SESSION_AGE_MS` is configured to a different duration.
51. **`backend/server/unifiedLiveBridge.ts:261-263,524-553,3364-3368`** — Direct Gemini bridge wrappers pass `isClosed: () => isAborted()` to `attachBinaryAudioSupport`, so after a direct bridge self-closes (e.g., reconnect exhaustion) before `isAborted()` flips, `sendBinaryAudioFrame` can still report `{ accepted: true }`.
52. **`backend/server/unifiedLiveBridge.ts:1426-1434`** — `recordUsageSessionCounters` runs before incrementing `polishedTurns`, `trivialSkips`, and `rescuedTurns` for the current turn, causing pending counter snapshots to lag by one turn if read directly before `getUsageStats()`.

## Backend Shared Logic & Evals (`shard-11`, `shard-12`)

53. **`backend/server/shared/utils/gatheringLogic.ts:803-824`** — `maybeApplyAcousticPresetMatch` sets `entry.presetMatched = true` even when `extractVoiceAcousticProfile` returns `null`, locking a speaker to the starter voice so later clean voiced audio never rematches.
54. **`backend/server/shared/utils/gatheringLogic.ts:1116-1145`** — `GatheringSpeakerRegistry.markCloned` and `markCloneFailed` do not enforce `voiceStatus === 'cloning'`, allowing invalid state transitions (e.g., clearing a `cloned` speaker on `markCloneFailed`).
55. **`backend/server/shared/utils/sonioxVoiceMatcher.ts:426-430`** — `extractVoiceAcousticProfileFromWav` breaks immediately on encountering `data`, so valid RIFF/WAVE files with `data` preceding `fmt ` return `null`.
56. **`backend/server/shared/utils/sonioxDuplexLogic.ts:1970-1973`** — In lane mode (`laneMode === true`), `{ tokens: [] }` returns immediately without dispatching to lane assemblers, skipping explicit provisional retraction.
57. **`backend/server/shared/utils/sonioxDuplexLogic.ts:1930-1957`** — Single-lane `pushMessage` always forwards `tokens: filteredTokens` (`[]`) even when the original message omitted `tokens`, causing metadata-only frames to retract provisional text.
58. **`backend/server/shared/utils/sonioxFastLiveLogic.ts:1271-1284`** — `FastLiveTranslationCoordinator.isIdle()` returns `true` while `lane.dispatched` has `ttsOpened === false` and `waitTimer` is armed awaiting trailing translation.
59. **`backend/server/shared/utils/walkieLogic.ts:145-151`** *(mirrored in `WalkieLogic.swift:151-157`)* — `shouldUseAutoLiveDirectionForWalkie('th', 'th')` returns `true` because the predicate checks equality only.
60. **`backend/evals/lib/report.ts:672-688`** — `renderMarkdownReport` slices critical judge errors to 50 without emitting the `... and N more` truncation line present on errors and failed checks (`:627-629`, `:667-669`).
61. **`backend/server/shared/utils/geminiLiveDuplexLogic.ts:187-212` & `geminiLiveNativeLogic.ts:157-166`** — Directional language helpers read `partnerLang` rather than the direction literal (`en-to-th`/`th-to-en`), returning Estonian codes if mismatched `direction` and `partnerLang` are passed directly.

*(Additional pre-existing spec-registry items remain tracked in `PROJECT_SPEC.md` §13 — e.g., `NetworkMonitor` initial path callback, `OfflineTranslationService.areSpeechAssetsReadyForOfflineVoice`, `VoiceCloneRecorder.minimumDurationSeconds`, `AudioSessionCoordinator` interruption resume state, `ConversationViewModel.didAppendTurn` pre-dedup flag, `PartnerBottomDockView` tap-latched background cancel, `SavedVoicesSectionView` live-lock enable/delete, `NearbyWalkieDiscovery` peer-name keying, `WalkieRoomStore.applyRoomResponse` teardown-before-token validation, `KhuuSharedWidgetState` keychain fallback/entitlements, `sonioxDirectTurnTranslator` Estonian polish fallback model, `llmTurnTranslator` scoped cancel `streamAbort`, `liveProtocolLogic` legacy `'na'` coercion, `speakerMemoryLogic.recordCorrection` raw slice, `translationGuardrail.detectEstonianMetaPhrase` target guard, `geminiLiveDuplexLogic` ignored `inputSampleRate`, and `evals/lib/{scorers,judge}.ts`.)*

---

## Additional Suspected Latent Bugs Surfaced During Wave 2 Characterization

62. **`backend/server/translationService.ts:428-518`** *(discovered via live characterization race)* — In `runNonGeminiTextFallbackAttempt`, `withTimeout(iterator.next(), deadlineMs - Date.now(), timeoutMessage)` races the outer `setTimeout(..., timeoutMs)` that calls `controller.abort(...)`. Because `remainingMs = deadlineMs - Date.now()` is slightly shorter than `timeoutMs` on subsequent iterations, `withTimeout` frequently rejects first; `finally` then calls `clearTimeout(timer)` without aborting `controller`, and `iterator.return()` queues behind the hanging `await reader.read()` instead of cancelling the stream reader, leaking the upstream HTTP/SSE stream.
    - *Repro:* Return an SSE stream that yields one delta and then hangs forever with `primaryTimeoutMs: 80` under load; `withTimeout` wins the race and `ReadableStream.cancel()` is never invoked.
63. **`Packages/KhuuCore/Sources/KhuuCore/Core/RegisterAudit.swift:189-191`** — Suffix-only particle matching misses intimate particles when followed by a polite suffix inside one unspaced token (e.g., `"มากินข้าวด้วยกันจ๊ะครับ"` flags neutral mismatch rather than `intimateParticleInFormalPreset`).
64. **`Packages/KhuuCore/Sources/KhuuCore/Reducers/LiveAudioMeter.swift:38`** — Non-finite `frameRms` or `noiseFloor` (`.nan` or `+.infinity`) falls through `min`/`max` so `noiseFloor` jumps to the upper clamp `0.06` instead of freezing.
65. **`backend/server/liveTranslators/llmTurnTranslator.ts:1280-1290`** — `dispose()` clears `laneMtQueues`, but an in-flight `drainLaneMtQueue()` retains its local `laneQueue` reference; if the host is not closed/aborted, pending queued turns can still start after `dispose()`.
66. **`backend/server/unifiedLiveBridge.ts:3291-3298,3334-3339`** — `sttStartConfigChanged` checks `maxEndpointDelayMs` override presence rather than effective delay changes, so explicitly setting default `1500` when no override existed triggers an unnecessary STT recycle.
67. **`backend/server/unifiedLiveBridge.ts:3269-3281`** — `updateDevConfig` resolves `nextResolvedRaw` from defaults rather than carrying forward session-only overrides, reporting unchanged session-only keys (e.g., `maxClonedSpeakers`) in `pendingRestartKeys` when omitted from a later update.
68. **`backend/server/shared/utils/sonioxLiveLogic.ts:115`** — Leading-vowel guard requires `cut > 1`, so `extractStreamingTtsChunk('เก', 'th', { minBreakChars: 1, thaiMaxChars: 1 })` orphans `เ` (`emit: 'เ'`, `remainder: 'ก'`).
69. **`backend/server/shared/utils/sonioxLiveLogic.ts:579`** — `extractSimultaneousStartChunk` decimal-point protection is bypassed by fallback to `extractStreamingTtsChunk`; with `minStartChars: 2`, `'3.14'` splits into `'3.'` / `'14'`.
70. **`backend/server/shared/utils/sonioxLiveLogic.ts:3739`** — `SonioxSessionContextTracker.getRecent(Number.NaN | Infinity)` coerces via `slice(-limit)` and returns all stored entries instead of normalizing non-finite limits.
71. **`backend/server/shared/utils/sonioxLiveLogic.ts:2803`** — On opposite-language split, buffered undecided deltas replay under the fresh turn ID while assembler continuation text still includes that token, producing overlapping output (`'500'` followed by `'500ไปกินข้าว'`).
72. **`backend/evals/lib/adapters/liveAdapter.ts:294`** — Malformed `runtime.baseWsUrl` throws a raw `TypeError` from `new URL()` before the WebSocket `try/catch` (`:484-494`), bypassing the structured `Failed to open live eval WebSocket` error path.
73. **`backend/server/shared/utils/speakerMemoryLogic.ts:151-184`** — Char-diff fallback can split Thai combining/tone marks into separate correction tokens (`extractCorrectionPair('ท่า', 'ท้า')` yields `ท่` → `ท้`).
74. **`backend/server/shared/utils/translationPrompts.ts:211-217`** — `sanitizePromptContextHistory(raw, 0)` calls `raw.slice(-0)`, returning all turns instead of an empty list.
75. **`backend/server/shared/utils/geminiLiveTranslateLogic.ts:47-56`** — `geminiLiveTranslateBackoffMs(NaN | Infinity)` returns `4000 ms` via fallback, inconsistent with negative/zero attempts returning `200 ms`.
