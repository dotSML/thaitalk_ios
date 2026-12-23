# Deferred Cross-Module Refactors

> **Policy:** The structural improvements below cross shard boundaries, touch shared barrel exports, alter cross-module/public API signatures, or require coordinated test-infrastructure files. They were intentionally excluded from Wave 3 parallel disjoint refactoring to guarantee zero merge collisions and zero public API drift. Execute these sequentially in dedicated follow-up PRs.

---

## 1. Cross-Target & Cross-Module Swift Duplication (`Khuu/`, `KhuuWidgets/`, `Packages/KhuuCore/`)

1. **Shared Networking / WS Plumbing (`Khuu/Protocol/{LiveWebSocketClient,WalkieWebSocketClient,KhuuAPIClient}.swift`):** Consolidate duplicated `URLSession` factory setup, `TaskBox`, and nonretryable HTTP/WS status/close-code mapping into an internal shared networking utility.
2. **Shared Security / Keychain Helpers (`Khuu/Storage/KeychainStore.swift` ↔ `Khuu/Shared/KhuuSharedWidgetState.swift`):** Unify duplicated `SecItem*` query construction, update/duplicate-retry logic, and access-group helpers into a target-safe shared Security utility while keeping Keychain attributes/entitlements intact.
3. **Cross-Target Thai Scalar Predicate, Palette Tokens & CarPlay Constants (`Khuu/App/KhuuAppIntents.swift`, `Khuu/DesignSystem/{KhuuTheme,KhuuTypography}.swift`, `Khuu/CarPlay/*`, `KhuuWidgets/*`, `Packages/KhuuCore`):** Promote shared Thai Unicode scalar detection, `Tw`/`KhuuColorTokens` palette unification, `khuu://live` URL constant, and shared CarPlay strings/state comparison helpers into a single target-safe module.
4. **Invert Storage → UIKit Dependency (`Khuu/Storage/LocalPersistence.swift` ↔ `Khuu/App/AppOrientationPolicy.swift`):** Move `sideBySideDefaultsKey` into `KhuuCore` so storage does not depend on App/UIKit orientation policy.
5. **Audio Internal Shared Utilities (`Khuu/Audio/{LiveAudioEngine,AudioCapturePipeline,AudioPlaybackPipeline,AudioRouteController,AudioSessionCoordinator,VoiceCloneRecorder}.swift`):**
   - Consolidate duplicated `monotonicNowMs`, sendable box wrappers, port-classification sets (`stereoCapablePorts`, earbud/speaker/BT sets), `defaultModelRespondingTimeoutMs`, and audio-rate/cushion constants into one internal `AudioInternalSupport.swift`.
   - Route `VoiceCloneRecorder` `AVAudioSession` activation through `AudioSessionCoordinator` ownership in a behavior-reviewed follow-up.
   - Share `KhuuObjCException` error-domain constants across `KhuuObjCExceptionCatcher.m` and `ObjCExceptionBridge.swift`.
6. **Surface Status-Bucket & Sanitization Consolidation (`Khuu/Audio/{CarPlaySurfaceSnapshot,LiveActivityController,CarPlayWidgetSyncController}.swift`):** Unify duplicated `structuralStatusBucket`/`foregroundFlowBucket`/`reloadStatusBucket` and text/UTF-8 sanitization budgets.
7. **Session & Walkie Facade Simplification (`Khuu/Features/Session/ConversationViewModel.swift`, `SessionConnectionStore.swift`, `TranscriptStageStore.swift`, `Khuu/Features/Walkie/{WalkieViewModel,WalkieRoomStore,WalkieVoiceStore}.swift`):**
   - Reduce public forwarding boilerplate on `ConversationViewModel` (25 init params) and `WalkieViewModel` by migrating views to bind directly to focused stores.
   - Wire a direct `syncAudioConfig` → `refreshInboundAudioGate()` hook across `SessionConnectionStore` and `ConversationViewModel`.
   - Share `activeSavedVoiceId` normalization between `ConversationViewModel` and `TranscriptStageStore`.
8. **FaceToFace / Gathering Shared View & Copy Helpers:**
   - Consolidate duplicated `meterBars`/`liveMeterBars` leaf fallback chains across `AudioMeterLeaves`, `CenterControlSpineView`, `PartnerBottomDockView`, and `GatheringFooterView`.
   - Consolidate FaceToFace/Gathering fix-editor auto-pause/save/cancel controllers and Gathering voice-status presentation mappings (`GatheringFeedView` ↔ `GatheringSpeakerRail`).
   - Unify Walkie room-code validation/parsing/URL generation across `NearbyWalkieDiscovery`, `QRScannerSheet`, `WalkieRoomStore`, and `WalkiePairingView`.
   - Audit read-only `@Bindable var vm` wrappers in Gathering views after verifying Observation projections.
9. **`KhuuCore` Internal Shared Helpers & Multi-Subsystem File Splits:**
   - Consolidate duplicated little-endian byte helpers (`PCMCodec.swift` ↔ `LiveWireFrames.swift`), legacy `.gemini4Live` canonicalization (`KhuuModels.swift` ↔ `LiveWireFrames.swift`), `jsRound` (`GatheringSpeakerRegistry.swift` ↔ `PCMCodec.swift`), and regex-replace helpers (`SpeakerMemoryLogic.swift` ↔ `SonioxDuplexLogic.swift`).
   - Split large multi-subsystem `KhuuCore` files (`SonioxDuplexLogic.swift`, `GatheringSpeakerRegistry.swift`, `ManualHandshakeBuffer.swift`) into focused source files while preserving every public symbol.
   - Revisit `SpeechGateFrameInput` vs `SpeechGateRawFrameInput` 16-field duplication, weakly typed public strings (`turnMode`, `duplexMode`, `whisperSafeMode`), and `WalkieLogic` migrated compatibility facades in a coordinated API release.

## 2. Backend Cross-Module & Shared-Logic Cleanups (`backend/server/**`, `backend/evals/**`)

10. **Provider HTTP/SSE Client Base (`backend/server/{anthropicClient,openrouterClient,geminiClient}.ts`):** Extract shared API-key placeholder validation and SSE line/event buffering + abort machinery while preserving provider-specific headers, payloads, and error labels.
11. **Auth, Private-IP & Rate-Limit Middleware Unification (`backend/server/{server,apiRoutes,httpSecurity,metrics,pushService,walkieBridge}.ts`):**
    - Unify `verifyLiveAuth`/`isAuthorizedForAiOrLive` and `enforceApiAuth`/`requireApiAuth`.
    - Share one IPv4/IPv6 private/local address classifier across `metrics.ts`, `pushService.ts`, and `httpSecurity.ts` (and fix IPv4-mapped IPv6 handling in a dedicated bugfix).
    - Share Walkie message-ID validation (`walkieStore.ts` ↔ `pushService.ts`) and reconcile `Retry-After` clamping between `apiRoutes.ts` and `walkieBridge.ts`.
12. **Soniox Transport Layering Cleanup (`backend/server/{sonioxSttSession,sonioxTtsClient,sonioxVoiceCloneClient}.ts`):** Extract shared `SonioxRegion`, region-env parsing, `terminateSocketQuietly`, URL/origin validation, and abortable-sleep helpers (`translationService.ts` ↔ `sonioxVoiceCloneClient.ts`) into a clean `sonioxCommon.ts` module to break the STT → TTS → VoiceClone import chain.
13. **Direct Gemini Live Bridges Shared Utilities (`backend/server/{geminiLiveDuplexBridge,geminiLiveNativeBridge,geminiLiveTranslateBridge,geminiTranscribeSttSession}.ts`):** Consolidate identical `hasNonSilentPcm16Base64`, `knownTerms()` assembly, language-tag normalization, safe-close, and restart-ack helpers into a shared internal bridge support module.
14. **Unified Bridge & LiveTranslator Contract Cleanup (`backend/server/{unifiedLiveBridge,liveBridgeTypes,liveBridge}.ts`, `liveTranslators/*`):**
    - Propagate direct-bridge self-closure state into `attachBinaryAudioSupport`.
    - Pass actual recycle reason through `SonioxSttSessionHandlers.onBeforeSocketCommit`.
    - Consolidate `emitProgressForTurnAndQueue` across `llmTurnTranslator.ts` and `geminiLiveSlotTranslator.ts`, and reconcile duplicated option fields (`enVoiceId`/`thVoiceId`/`telemetrySid`, unused `connectTimeoutMs`).
15. **Shared Audio DSP, Echo Normalization & Language-Exemption Consolidation (`backend/server/shared/utils/`):**
    - Extract shared YIN pitch estimator, `computeMedian`, and `isSpeechBearingPcm16` from `gatheringLogic.ts` and `sonioxVoiceMatcher.ts`.
    - Extract shared echo-normalization/trigram helpers out of `sonioxDuplexLogic.ts` and `sonioxLiveLogic.ts` without introducing circular imports.
    - Centralize Estonian `fi`/`en` Latin exemptions and third-language allowlist predicates repeated across `sonioxDuplexLogic.ts`, `sonioxFastLiveLogic.ts`, `sonioxLiveLogic.ts`, and `confidenceCalibration.ts`.
    - Unify duplicate `PartnerProfile`/`ThaiPoliteParticle`/`ThaiSpeechRegister` type declarations (`types/translator.ts` ↔ `translationPrompts.ts`), export an effective particle type including `'na'`, and share the Finnish-only marker list between `translationGuardrail.ts` and `evals/lib/scorers.ts`.
    - Remove unused exported helpers (`supportsLiveSttSelection`, `describeCaseDirection`, `rawCaseToResolvedForTests`) and obsolete legacy barrel `translationLogic.ts` only after verifying zero external consumers.
    - Deduplicate memory/glossary/relationship/Estonian prompt blocks across `geminiLiveDuplexLogic.ts`, `geminiLiveNativeLogic.ts`, and `translationPrompts.ts` behind byte-identical builders.

## 3. Shared Test & CI/Script Infrastructure

16. **Shared Swift & Node Test Harnesses:**
    - `KhuuTests/`: Extract shared `URLProtocol` stub, `FakeKhuuAPI`, fake WS/audio engines, and Keychain/temp-storage harnesses into a shared `KhuuTests/Support/` helper file (requires `project.yml`/XcodeGen alignment).
    - `Packages/KhuuCore/Tests/`: Extract shared `SeededPRNG`/Walkie random generators, synthetic PCM square-wave fixtures, and mutable test clocks (`LiveMutationClock`, `PostParityClock`, `Wave2AClock`).
    - `backend/server/**/*.test.ts`: Extract shared mock HTTP/WS server lifecycle, `waitForCondition`, env save/restore (`withEnv`), fetch spy, Soniox ping/pong, and `[KhuuTelemetry]` capture utilities into `backend/server/testSupport.ts`.
17. **CI Contract & Linux Sideloading Scripts (`scripts/ci/*`, `backend/scripts/ci/*`, `scripts/linux/*`, `.agents/skills/build-and-download-ipa/scripts/build_and_download_ipa.sh`):** Share common fixture inventory/version-parsing utilities across Python contract checkers and shared PATH/USB-JSON helpers across Linux shell scripts.
