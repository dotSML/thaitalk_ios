# Khuu (`thaitalk_ios`) — Canonical Project & Architecture Specification

> **Status:** Living Technical Reference (source-verified across all 378 tracked files)  
> **App / Backend Version:** `1.9.113` (`project.yml`, `backend/package.json`)  
> **Primary Audience:** Technical CEO (Antigravity), stateless OpenCode CLI workers (`opencode run`), and human maintainers.  
> **Rule:** When planning features, refactors, or worker prompts, treat the **Frozen Contracts & Architectural Invariants** in this document as authoritative unless explicitly changing a versioned contract.

---

## 1. Executive Overview & Product Identity

**Khuu** is a native **iOS 26.2+** real-time bilingual voice and text interpreter supporting **English ↔ Thai (`en`↔`th`)** and **Estonian ↔ Thai (`et`↔`th`)**, paired with a self-hosted **Node.js 24 native-TypeScript** HTTP/WebSocket gateway (`https://khuu.sml.ee`).

### Core User Modes
1. **Face-to-Face Live & Manual Interpreter (`Khuu/Features/FaceToFace`)** — Split-screen across-the-table (180°-rotated partner pane) or side-by-side landscape conversation with full-duplex Auto Live streaming, Simultaneous Speech, Push-to-Talk (PTT) manual fallback, inline translation corrections that feed learned speaker memory, and Apple on-device offline fallback (`EN↔TH`).
2. **Gathering Mode (`Khuu/Features/Gathering`)** — Multi-speaker room translation with Soniox speaker diarization, pitch-based gender inference, per-speaker color/name/gender editing, and opt-in ephemeral Soniox voice cloning (up to 6 cloned speakers per session).
3. **Walkie-Talkie (`Khuu/Features/Walkie`)** — Two-device persistent rooms paired by 6-character codes, QR codes (`khuu://walkie?room=XXXXXX`), or zero-login MultipeerConnectivity/Bonjour local discovery (`_khuu-walkie._tcp`/`_udp`), backed by SQLite WAL on the server with real-time WebSocket sync and capability-gated push notifications.
4. **CarPlay, Live Activities & Widgets (`Khuu/CarPlay`, `KhuuWidgets`, `Khuu/Shared`)** — Glanceable driving-safe CarPlay `Live` and `Recent` templates, Lock Screen / Dynamic Island / CarPlay Dashboard Live Activities (`ActivityKit`), and interactive Home/CarPlay widgets (`WidgetKit`) synchronized over App Groups with a Keychain fallback for sideloaded builds.

### High-Level System Architecture

```mermaid
flowchart LR
    subgraph iOS["iOS 26.2+ App & Extension (Swift 6 Strict Concurrency)"]
        App["Khuu.app\n(ee.personal.khuu)\nFaceToFace · Gathering · Walkie · CarPlay"]
        Widgets["KhuuWidgets.appex\n(ee.personal.khuu.widgets)\nLive Activity · CarPlay Widget"]
        Core["Packages/KhuuCore\n(SwiftPM Parity Core — Linux-testable)"]
        Audio["LiveAudioEngine\n(VPIO · Capture 16/8kHz · Playback 24kHz)"]
        Offline["OfflineTranslationService\n(Apple Translation EN↔TH · SpeechAnalyzer)"]
        App --> Core
        App --> Audio
        App --> Offline
        App <-->|"ActivityKit + App Group JSON / Keychain"| Widgets
    end

    subgraph Backend["Backend Gateway (Node 24 Native TS · k8s: khuu.sml.ee)"]
        HTTP["Express REST API\n/api/* · /metrics · /sidestore"]
        LiveWS["/ws/live-translate\nJSON + KPA1/KPT1 Binary"]
        WalkieWS["/ws/walkie\nRoom Presence & Broadcast"]
        Unified["UnifiedLiveBridge + Direct Bridges\n(Soniox STT/TTS · Gemini · Anthropic · OpenRouter)"]
        Guard["TranslationGuardrail + RegisterAudit\n+ LiveOutputGate"]
        SQLite[("SQLite WAL\n/app/data/khuu.db")]
        Voices[("Saved Voices\nsaved-voices.json")]
        HTTP --> Guard
        HTTP --> SQLite
        HTTP --> Voices
        LiveWS --> Unified --> Guard
        WalkieWS --> SQLite
    end

    subgraph Providers["Upstream AI Providers"]
        Soniox["Soniox EU / Global\n(stt-rt-v6 · tts-rt-v2 · Voice Clone)"]
        Gemini["Google Gemini\n(3.5/4 Text · Live Translate/Native/Duplex · 3.8 TTS)"]
        Anthropic["Anthropic Messages SSE\n(claude-haiku-5-5)"]
        OpenRouter["OpenRouter Priority SSE\n(openai/gpt-6-luna)"]
    end

    App <-->|"HTTPS Bearer + X-Walkie-Token"| HTTP
    App <-->|"WSS /ws/live-translate"| LiveWS
    App <-->|"WSS /ws/walkie"| WalkieWS
    Unified <--> Soniox
    Unified <--> Gemini
    Unified <--> Anthropic
    Unified <--> OpenRouter
    HTTP <--> Soniox
    HTTP <--> Gemini
```

### Build & Platform Identity (`project.yml`, `backend/package.json`)
| Property | Value |
| :--- | :--- |
| iOS Deployment Target / Xcode | iOS `26.2` / Xcode `26.2+` / XcodeGen `>= 2.40.0` |
| Swift Language & Concurrency | Swift `6.0`, `SWIFT_STRICT_CONCURRENCY: complete` |
| iOS Targets & Bundle IDs | `Khuu` (`ee.personal.khuu`), `KhuuWidgets` (`ee.personal.khuu.widgets`), `KhuuTests` (`ee.personal.khuu.tests`) |
| Device Family / Catalyst | iPhone + iPad (`1,2`), Mac Catalyst disabled |
| URL Scheme / Bonjour | `khuu://` (`khuu://live`, `khuu://walkie?room=XXXXXX`); `_khuu-walkie._tcp`, `_khuu-walkie._udp` |
| Backend Runtime | Node `24.15.0` ESM (`"type": "module"`), native TypeScript (`node server.ts`, `tsconfig.json` `"noEmit": true`) |
| Production Host / Container | `https://khuu.sml.ee` (`docker.io/stenml/khuu`, Kubernetes namespace `khuu`, port `3000`) |

---

## 2. Repository Topology & Subsystem Ownership Map

| Path | Role / Responsibility | Footprint | Key Entry Points |
| :--- | :--- | :--- | :--- |
| `Khuu/App/` | Composition root, AppDelegate, SwiftUI root, AppIntents, Network/Idle/Orientation/Telemetry, plists & entitlements | 13 files | `AppContainer.swift`, `KhuuApp.swift`, `KhuuAppDelegate.swift`, `KhuuAppIntents.swift` |
| `Khuu/Audio/` | Single-owner `AVAudioEngine`, VPIO, capture/playback pipelines, route profiles, ambient SoundAnalysis, voice cloning, ObjC exception bridge, LiveActivity/CarPlay sync | 15 files (~9.3k LOC) | `LiveAudioEngine.swift`, `AudioSessionCoordinator.swift`, `AudioCapturePipeline.swift`, `AudioPlaybackPipeline.swift` |
| `Khuu/Features/Session/` | `@MainActor @Observable` session coordinator & focused state stores | 6 files | `ConversationViewModel.swift`, `SessionConnectionStore.swift`, `TranscriptStageStore.swift`, `AudioMeterStore.swift`, `SurfaceSyncCoordinator.swift` |
| `Khuu/Features/FaceToFace/` | Split rotated / side-by-side panes, spine, profile card, bottom dock, health banners | 10 files | `FaceToFaceScreen.swift`, `PartnerPaneView.swift`, `CenterControlSpineView.swift`, `PartnerBottomDockView.swift` |
| `Khuu/Features/Gathering/` | Multi-speaker room feed, speaker rail, rename/gender sheet, footer | 4 files | `GatheringScreen.swift`, `GatheringFeedView.swift`, `GatheringSpeakerRail.swift` |
| `Khuu/Features/Walkie/` | Two-device Walkie-Talkie rooms, QR/share/Multipeer discovery, voice/text messaging | 10 files | `WalkieViewModel.swift`, `WalkieRoomStore.swift`, `WalkieVoiceStore.swift`, `NearbyWalkieDiscovery.swift` |
| `Khuu/Features/Settings/` | Live settings, Dev settings, Server/Audio routing sheet, Saved Voices, Diagnostics HUD | 6 files | `LiveSettingsSheet.swift`, `DevSettingsSheet.swift`, `ServerConnectionSheet.swift`, `SavedVoicesSectionView.swift` |
| `Khuu/CarPlay/` | CarPlay `CPTemplateApplicationSceneDelegate`, in-process bridge, driving-safe templates | 4 files | `KhuuCarPlaySceneDelegate.swift`, `KhuuCarPlayAppBridge.swift`, `KhuuCarPlayContentBuilder.swift` |
| `Khuu/DesignSystem/` & `Khuu/Resources/` | Theme tokens, `NotoSansThai` fonts, haptics, toasts, uncertain text, `en`/`et`/`th` `.xcstrings` (397 keys) | 24 files | `KhuuTheme.swift`, `KhuuTypography.swift`, `CopyLookup.swift`, `{Pane,Spine,Walkie}.xcstrings` |
| `Khuu/Protocol/` | REST API client, Live & Walkie WS clients, Apple Offline translation & speech | 4 files | `KhuuAPIClient.swift`, `LiveWebSocketClient.swift`, `WalkieWebSocketClient.swift`, `OfflineTranslationService.swift` |
| `Khuu/Storage/` | Keychain secrets store & file-protected local JSON persistence | 2 files | `KeychainStore.swift`, `LocalPersistence.swift` |
| `Khuu/Shared/` & `KhuuWidgets/` | Shared ActivityKit attributes, App Group/Keychain widget store, Live Activity & CarPlay widgets | 9 files | `KhuuLiveActivityAttributes.swift`, `KhuuSharedWidgetState.swift`, `KhuuLiveActivityWidget.swift`, `KhuuCarPlayLiveWidget.swift` |
| `Packages/KhuuCore/` | Platform-independent Swift 6 parity domain logic, wire codecs, DSP, guardrails, reducers + tests | 62 files (29 src, 32 test, `Package.swift`) | `KhuuModels.swift`, `LiveWireFrames.swift`, `PCMCodec.swift`, `TranslationGuardrail.swift`, `SonioxDuplexLogic.swift` |
| `contracts/fixtures/v1/` | Single source of truth for frozen v1 HTTP & WS wire payloads | 9 JSON fixtures | `http_*.json`, `ws_*.json` |
| `backend/server.ts` & `backend/server/` | Express HTTP/WS server, security, SQLite Walkie store, saved voices, Prometheus metrics, live bridges, STT/TTS clients, shared logic | 101 files (54 src, 47 test) | `server.ts`, `apiRoutes.ts`, `liveBridge.ts`, `unifiedLiveBridge.ts`, `walkieBridge.ts`, `walkieStore.ts`, `translationService.ts` |
| `backend/evals/` | Text + live translation evaluation harness, 115 seed cases, deterministic scorers, LLM judge, offline gate | 31 files | `run.ts`, `validate.ts`, `lib/offlineGate.ts`, `lib/scorers.ts`, `cases/*.jsonl` |
| `backend/infra/k8s/` & `backend/Dockerfile` | Docker build, K8s namespace/DDNS/PVC/Deployment/Ingress, secret template | 9 files | `Dockerfile`, `00-namespace.yaml`..`04-ingress.yaml`, `secret.example.yaml` |
| `scripts/`, `backend/scripts/`, `.github/workflows/`, `.agents/skills/` | Contract checkers, AltSource generator, Linux sideloading, CI/CD, IPA release automation, zero-drift refactor skill | 18 files | `scripts/ci/check_contracts.py`, `backend/scripts/ci/check_contracts.py`, `ios-ci.yml`, `ci.yml`, `backend-image.yml` |

---

## 3. Core Domain Model & Model Catalogs

### Languages, Directions, Registers & Personalization
- **Languages:** `PartnerLanguage = en | et`; `LanguageCode = en | et | th`. Supported translation pairs are **`en↔th`** and **`et↔th`** (Estonian is never translated via Apple Offline).
- **Directions:** `auto`, `en-to-th`, `th-to-en`, `et-to-th`, `th-to-et`.
- **Tones & Thai Registers:**
  - Conversational `ToneRegister`: `couple` (default), `casual`, `polite`.
  - `PartnerProfile`: `{ politeParticle: khrap | kha | none, register: polite | casual | formal, customGlossary: Record<string,string> (<=24 entries), relationshipPreset?: partner | friend | elder | service }`.
  - `SpeakerGender`: `male | female | neutral` (drives Thai polite particles `ครับ` vs `ค่ะ`/`คะ` and TTS voice selection).
  - `SpeakerMemory`: `{ vocabulary: string[] (capped at 40 in logic / 200 in iOS file storage), corrections: LearnedCorrection[] (capped at 12 in logic) }`.
  - `LiveScenePreset`: `everyday | dining | travel | medical | work`; `LivePausePacing`: `normal (1500ms) | relaxed (2100ms)`.

### Live Model Catalog (`backend/server/shared/utils/liveModels.ts` ↔ `Packages/KhuuCore/Sources/KhuuCore/Core/KhuuModels.swift`)
Defaults: **`defaultModel = "soniox_gemini_polish"`**, **`defaultTts = "soniox-tts-rt-v2"`**, **`defaultStt = "soniox-stt-rt-v6"`**.

| Model ID | API Model / Spine | Provider | Pipeline | TTS Sel | STT Sel | Gathering | Simul. | Notes |
| :--- | :--- | :--- | :--- | :---: | :---: | :---: | :---: | :--- |
| `soniox_gemini_polish` *(default, Pro preset)* | `stt-rt-v6` + `gemini-3.5-flash-lite` | `soniox` | `soniox-gemini-polish` | Yes | No | Yes | Yes | Register-polished Soniox STS; skips polish in simultaneous mode & on trivial backchannels |
| `soniox_sts_v6` *(Fast preset)* | `stt-rt-v6` | `soniox` | `soniox-direct` | Yes | No | Yes | Yes | Lowest-latency Soniox native two-way/one-way STS |
| `gemini_live_translate` *(Regular preset)* | `gemini-3.5-live-translate-preview` *(opt-in: `gemini-4-live-translate`)* | `gemini` | `gemini-live-translate` | No | No | No | No | Dual direction-locked S2S slots in Auto; no session resumption |
| `apple_offline` | `apple-translation-session` | `apple` | `apple-offline` | No | No | No | No | On-device iOS `EN↔TH` only; rejected by backend |
| `soniox-direct` | `stt-rt-v6` | `soniox` | `soniox-direct` | Yes | No | No | Yes | Legacy direct Soniox STS (fallback: `gemini-4-helium`) |
| `gemini-live-1` | `gemini-live-1` *(legacy alias `gemini-4-live` migrates here)* | `gemini` | `gemini-live-native` | No | Yes | No | No | STT spine + direction-locked Gemini Live slots |
| `gemini-live-1-full` | `gemini-live-1` | `gemini` | `gemini-live-native-full` | No | No | No | No | End-to-end native Gemini Live S2S |
| `gemini-live-duplex-1` *(experimental)* | `gemini-live-duplex-1` | `gemini` | `gemini-live-duplex` | No | No | No | No | Interactions API full-duplex beta; Auto-only; kill switch `DISABLE_GEMINI_LIVE_DUPLEX=1` |
| `gemini-4-helium` | `gemini-4-helium` | `gemini` | `llm-tts` | Yes | Yes | Yes | No | Streaming LLM + TTS (fallback: `gemini-3.5-flash-lite`) |
| `gemini-4-neon` | `gemini-4-neon` | `gemini` | `llm-tts` | Yes | Yes | Yes | No | Quality tier LLM + TTS (fallback: `gemini-4-helium`) |
| `claude-haiku-5-5` *(Haiku iOS preset)* | `claude-haiku-5-5` | `anthropic` | `llm-tts` | Yes | Yes | Yes | No | Anthropic Messages SSE (`2026-10-21`), thinking disabled |
| `gpt-6-luna-fast` | `openai/gpt-6-luna` (`service_tier: priority`) | `openrouter` | `llm-tts` | Yes | Yes | Yes | No | OpenRouter Chat Completions SSE priority tier |

- **TTS Backends:** `soniox-tts-rt-v2` (default, multiplexed 24 kHz PCM16LE WS, supports voice cloning & acoustic preset matching) and `gemini-3.8-tts` (Thai → `gemini-3.8-flash-tts`, EN/ET → `gemini-3.8-flash-lite-tts`).
- **STT Backends:** `soniox-stt-rt-v6` (default, diarization + token confidence + uncertain spans + EU/Global hedging + native reconnect) and `gemini-transcribe-live-1` (no diarization/confidence, 10-minute max session rotation).

---

## 4. iOS Application Architecture (`Khuu/`, `KhuuWidgets/`)

### Startup, DI & App Lifecycle (`Khuu/App/`)
- **`KhuuAppBootstrap`** (`@MainActor`) memoizes one `AppContainer` and one `onAppLaunch()` task; suppresses container creation under `XCTestConfigurationFilePath` unless explicitly opted in.
- **`AppContainer`** (`@MainActor @Observable`) is the composition root wiring `KeychainStore`, `LocalPersistence`, `KhuuAPIClient`, `AudioRouteController`, a **single shared `LiveAudioEngine`**, `HapticsController`, `LiveActivityController`, `CarPlayWidgetSyncController`, `NetworkMonitor`, `OfflineTranslationService`, `ToastCenter`, `NearbyWalkieDiscovery`, `LiveWebSocketClient`, `WalkieWebSocketClient`, `IdleTimerController`, `ConversationViewModel`, and `WalkieViewModel`.
- **Privacy Shield:** `KhuuApp` overlays every connected window with an opaque dark shield (tag `0x4B485555`) whenever `scenePhase != .active`.
- **Orientation, Idle Timer, Network & Telemetry:**
  - `AppOrientationPolicy`: landscape left/right only on iPhone in Side-by-Side mode; portrait otherwise; iPad allows all orientations.
  - `IdleTimerController`: sole writer of `UIApplication.shared.isIdleTimerDisabled`, computed as `isSceneActive && (keepScreenAwake || isConversationActive || isWalkieRecording)`.
  - `NetworkMonitor`: `NWPathMonitor` with 350 ms debounce after initial path, interface priority `WiFi > cellular > wired > other`, and foreground-resume signaling.
  - `KhuuUsageTelemetry`: OSLog (`ee.personal.khuu` / `Telemetry`) structured events with zero-PII discipline (`sid` hex ≤32, allowlisted `drop_reason`).
- **App Intents & Deep Links (`KhuuAppIntents.swift`):** `StartKhuuLiveIntent`, `StartKhuuGatheringIntent`, `OpenKhuuWalkieIntent`, and background `QuickTranslateTextIntent`. Deep links: `khuu://live` and `khuu://walkie?room=XXXXXX` (plus configured-host-only HTTP/HTTPS Walkie links).

### Session State & Feature Modules (`Khuu/Features/`)
- **Decomposed Session State (`Khuu/Features/Session/`):**
  - `ConversationViewModel` coordinates four focused `@MainActor @Observable` stores:
    1. `SessionConnectionStore` — capabilities, `liveState`, `liveMode`, mute, diagnostics, health banner, 500 ms stream watchdog, recovery snapshot, audio profile.
    2. `TranscriptStageStore` — persisted `turns` (max 50), `activeTurns`, `gatheringSpeakers`, `turnsRevision`, signature dedup, phonetic enrichment, captured TTS cache.
    3. `AudioMeterStore` — isolated high-frequency `audioLevel` (0.012 epsilon quantized) & `isVoiceDetected` so meter ticks only re-render leaf meter views.
    4. `SurfaceSyncCoordinator` — coalesced (120 ms) single-snapshot projection to Live Activity, CarPlay Widget, and in-process `KhuuCarPlayAppBridge`.
  - **Inbound Audio Fast Path:** Live WS binary/JSON TTS chunks bypass MainActor queuing via nonisolated `InboundAudioGateState` + `KhuuStateLock` to enqueue 24 kHz PCM straight into `LiveAudioEngine`, blocking cancelled/guardrailed/completed turns.
  - **Manual Mode & Fallbacks:** Captures up to 60 s WAV locally while streaming WS; on release waits `manualFallbackDelayMs` (12 s) with hard deadline (`max(20 s, 2×fallback)`), falling back to REST `POST /api/voice-turn` or Apple Offline if WS yields no output.
- **Face-to-Face (`FaceToFace/`):** Split vertical (top pane rotated 180° unless VoiceOver is on) or horizontal Side-by-Side (82 pt center spine). `FaceToFacePaneStateStore` holds per-language composer drafts, profile overlays, and inline Fix editors outside SwiftUI view identity so rotation/swap never loses state. Inline Fix extracts narrow corrections via `SpeakerMemoryLogic`, persists them, and pushes `.memoryUpdate` live.
- **Gathering Mode (`Gathering/`):** Two-sided lazy feed (left room guests → Thai, right Thai speaker → partner), horizontal `GatheringSpeakerRail` with color/voice-clone status badges, rename (≤32 chars) & gender override sheet, forced Soniox STT & gathering-capable model fallback.
- **Walkie-Talkie (`Walkie/`):** Split into `WalkieRoomStore` (room CRUD, membership, WS sync, 150 s presence staleness, `walkie-<id>` local notifications) and `WalkieVoiceStore` (60 s PTT capture, `submitVoiceTurn`/`translateText` + guardrail, 16-entry / 12 MB TTS WAV LRU replay cache, auto-play, DualRoute/Shared AirPods bus routing). `NearbyWalkieDiscovery` uses MultipeerConnectivity (`khuu-walkie`) strictly for discovery (always rejects invitations; room data flows only via backend HTTP/WS).
- **Settings & Diagnostics (`Settings/`):** `LiveSettingsSheet` (mid-session lock while `liveState != .idle`), `DevSettingsSheet` (draft-based client/server tuning, disabled when `devConfigEnabled == false`), `ServerConnectionSheet` (cleartext HTTP/WS blocked on public hosts; allowed only on localhost/private LAN/`.local`; Keychain rollback if health/capabilities fail), `SavedVoicesSectionView` (2 slots: `partner`, `th`; 4–12 s recording), `LiveDiagnosticsHudView`.
- **CarPlay, Widgets & Live Activities (`CarPlay/`, `KhuuWidgets/`, `Khuu/Shared/`):**
  - CarPlay (`KhuuCarPlaySceneDelegate`) exposes two driving-safe tabs (`Live` card + `Recent` list up to 20 turns) with four actions (`Start Live`, `Mute/Unmute`, `Replay`, `Stop`) routed via `KhuuLiveActivityActionBus`; requires Apple CarPlay Voice-Based Conversation entitlement on signed builds.
  - `KhuuLiveActivityWidget` renders Lock Screen, StandBy, Dynamic Island, and `.small` CarPlay Dashboard / Watch Smart Stack (read-only compact card).
  - `KhuuCarPlayLiveWidget` (`StaticConfiguration`, `.systemSmall`/`.systemMedium`) reads `KhuuSharedWidgetStore`: atomic JSON `khuu_carplay_widget_v1.json` in dynamic App Group (`ALTAppGroups` → `group.<hostBundleID>` → `group.ee.personal.khuu`), falling back to shared Keychain when no App Group container resolves.
- **Design System & Localization (`DesignSystem/`, `Resources/`):** Tailwind v4 tokens (`Tw`), 6-speaker color palette, bundled `NotoSansThai-{Regular,Medium,SemiBold,Bold}.ttf` with `.typesettingLanguage(.thai)` and non-italic uncertain-span styling, CoreHaptics throttled cues, and **397 localized keys** across `Pane.xcstrings` (274), `Spine.xcstrings` (35), and `Walkie.xcstrings` (88) in `en`, `et`, and `th`.

### Storage, Secrets & Offline (`Khuu/Storage/`, `Khuu/Protocol/OfflineTranslationService.swift`)
- **`KeychainStore`** (`kSecAttrAccessibleAfterFirstUnlockThisDeviceOnly`, service `ee.personal.khuu`): stores server base URL (default `https://khuu.sml.ee`), backend API bearer token, authoritative device ID (`dev_<10 chars>`), and server-scoped Walkie member tokens (`ee.personal.khuu.walkie_token.<FNV1a-64(scope)>.<CODE>`).
- **`LocalPersistence`**: `UserDefaults.standard` for settings/dev settings/audio profile/Walkie prefs & saved room map, plus file-protected (`.completeUntilFirstUserAuthentication`, backup-excluded) JSON files in `Application Support/Khuu/` for `conversation-turns.json` (max 50 turns, 1.5 s debounce) and `speaker-memory.json` (max 200 vocab entries), with corrupt-file quarantine (retains 5).
- **`OfflineTranslationService`**: strictly `EN↔TH` via Apple `TranslationSession` (installed fast path or `.translationTask` 25 s timeout; pack download 120 s). Offline speech prefers iOS 26 `SpeechAnalyzer`/`SpeechTranscriber`/`SpeechDetector` (`en-US`, `et-EE`, `th-TH`), falling back to on-device `SFSpeechRecognizer`, plus `AVSpeechSynthesizer` TTS.

---

## 5. iOS Real-Time Audio & Echo-Shielding Architecture (`Khuu/Audio/`)

- **Single-Owner `LiveAudioEngine`:** One shared `AVAudioEngine` arbitrated by monotonic `AudioEngineOwnershipLease(owner:generation:)` between Face-to-Face/Gathering and Walkie. Queue separation:
  - `audioQueue` (`.userInteractive`): `AVAudioEngine` graph, nodes, playback scheduling, route/config recovery.
  - `dspQueue` (`.userInteractive`): resampling, 65 Hz Butterworth HPF, 20 ms PCM16LE framing, `LiveSpeechGate`, `AdaptiveEchoShield`.
  - `modelRespondingDeadlineQueue` (`.utility`): 2.5 s model-responding deadline (deferred while buffers drain).
- **Audio Graph & ObjC Safety:**
  - **Ordering Red Line:** VPIO (`AUVoiceIO`) MUST be enabled on `inputNode` **before** accessing `mainMixerNode` or `outputNode`. Teardown order: remove tap → stop players → stop engine → disconnect output → reset → disable VPIO.
  - Every `AVFAudio` / `AVAudioSession` call that can throw uncatchable ObjC `NSException`s is wrapped in `KhuuObjCException.perform` (`KhuuObjCExceptionCatcher.{h,m}`, `ObjCExceptionBridge.swift`).
  - Graph: 4 `AVAudioPlayerNode`s (`speaker`, `earbud`, `both`, `replay` → `AVAudioUnitTimePitch`) → `stereo24k` (24 kHz mono Float32) → `mainMixerNode` (24 kHz stereo Float32, default gain `1.1`, clamped `[0.2, 1.5]`).
- **Capture Pipeline (`AudioCapturePipeline.swift`):**
  - Tap installed with `format: nil`, 12-buffer pool (`dspInFlight < 12`), converted to **16 kHz** (or **8 kHz** narrowband) mono Float32, 65 Hz HPF, 1 s circular ring buffer, emitted in **20 ms PCM16LE frames** (320 samples / 640 bytes @ 16 kHz; 160 samples @ 8 kHz).
  - Auto mode suppresses redundant silence frames after `idleSilencePauseMs` (default `8000 ms`) when eligible; manual mode bypasses echo/speech gates and records up to 60 s WAV (minimum 640 bytes to export).
- **Playback Pipeline (`AudioPlaybackPipeline.swift`):**
  - Accepts **24 kHz mono PCM16LE** across 3 independent lanes (`.speaker`, `.earbud`, `.both`).
  - `110 ms` first-burst cushion, `20 ms` raised-cosine onset ramp, `tanh(x * 0.95)` soft limiter, `220 ms` underrun drain grace, `25 ms` barge-in fade-out, `SimultaneousDuckingEnvelope` (default `0.62` gain).
  - DualRoute whisper applies `kAudioOutputUnitProperty_ChannelMap` (`speaker.pan = -1`, `earbud.pan = +1`); Shared AirPods uses stereo split (`speaker +1`, `earbud -1`).
  - Replay LRU cache: max 8 turns / 4.8 MB (2.4 MB per turn), playback rate `0.5–2.0×` pitch-preserved.
- **Session Profiles (`AudioSessionCoordinator.swift`):** Serialized on `sessionIOQueue` (48 kHz / 10 ms preferred I/O):
  - `tabletopSpeakerphone` (`.playAndRecord`, `.voiceChat`, `[.defaultToSpeaker]` + `.farFieldInput`, no HFP, built-in mic polar pattern).
  - `headsetEarbuds` (`.playAndRecord`, `.voiceChat`, `[.allowBluetoothHFP]`).
  - `carAudio` (auto-switches on CarPlay connect unless user-overridden).
  - `dualRouteWhisper` (`.multiRoute`, `.dualRoute` when secondary output exists).
  - `sharedAirPods` (deactivates HFP first, then `.playAndRecord`, `.default`, `[.defaultToSpeaker, .allowBluetoothA2DP]` with 200–1600 ms A2DP recheck ladder).
- **Ambient Analysis & Voice Cloning:** `AmbientSoundAnalyzer` runs `SNAudioStreamAnalyzer` (`SNClassifySoundRequest(.version1)`, 0.75 s window, 0.5 overlap, 5-min refresh, 2.5 s hysteresis). `VoiceCloneRecorder` captures 16 kHz mono PCM16 WAV (4–12 s).

---

## 6. Shared SwiftPM Parity Core (`Packages/KhuuCore`)

`Packages/KhuuCore` (`swift-tools-version: 6.0`, iOS 18+ / macOS 15+ / Linux x86_64) contains **29 pure-Swift files (~12,691 LOC)** using only `Foundation` + `Synchronization.Mutex` (zero UIKit/AVFoundation/NaturalLanguage dependencies) so all core algorithms, codecs, and guardrails run natively in Linux CI in `< 1s`.

### Swift ↔ Backend TypeScript Parity Matrix

| Domain | Swift (`Packages/KhuuCore/Sources/KhuuCore/`) | Backend TS (`backend/server/shared/`) | Parity Invariants |
| :--- | :--- | :--- | :--- |
| Domain Models & Wire DTOs | `Core/KhuuModels.swift`, `Core/LiveWireFrames.swift` | `types/translator.ts`, `types/walkie.ts`, `utils/liveModels.ts`, `utils/liveProtocolLogic.ts` | Exact model/TTS/STT/pipeline IDs, 9 frozen v1 fixtures, KPA1/KPT1 20-byte LE binary headers |
| Translation Guardrail | `Core/TranslationGuardrail.swift` | `utils/translationGuardrail.ts` | Exact 6 rejection reasons, length ratio caps, script purity, Finnish-in-Estonian leakage, meta-commentary, repetition guard |
| Thai Register Audit | `Core/RegisterAudit.swift` | `utils/registerAudit.ts` | Exact 6 issue codes, UTF-16 offsets, NFC Thai tokenization, preset-gated checks |
| Transcript Hygiene & Language | `Live/LiveTranscriptLogic.swift`, `Core/LiveTurnLanguageResolver.swift` | `utils/liveTranscriptLogic.ts` | Noise/thought stripping, delooping, script ratios, manual/hint/script precedence |
| Soniox Duplex, Echo & Calibration | `Live/SonioxDuplexLogic.swift`, `Live/SonioxLiveTurnAssembler.swift` | `utils/sonioxDuplexLogic.ts`, `utils/confidenceCalibration.ts`, `utils/sonioxLiveLogic.ts` | Temperature scaling (TH 1.3 / EN 1.25 / ET 1.35), Thai colloquial normalization, trigram echo containment, turn sequencing |
| Gathering & Speaker Memory | `Gathering/GatheringSpeakerRegistry.swift`, `Gathering/SpeakerMemoryLogic.swift` | `utils/gatheringLogic.ts`, `utils/speakerMemoryLogic.ts` | YIN pitch (75–340 Hz; `<162` male, `>=178` female), voice pools, clone limits (4.5–12 s, max 6), narrow correction extraction |
| Walkie Logic & Reconciliation | `Walkie/WalkieLogic.swift`, `Walkie/WalkieMessageStore.swift` | `utils/walkieLogic.ts` | 6-char room codes, `dev_` IDs, 500 ms PTT hold, 150 s online window, deterministic slot/message merge |
| iOS-Specific Reducers & DSP | `Core/{AdaptiveEchoShield,LiveSpeechGate,PCMCodec,LiveTurnBuffer,UncertainTextSegmenter,WebSocketReconnectPolicy,KhuuURLBuilder,KhuuContrast,KhuuStateLock,KhuuTiming}.swift`, `Live/LiveSessionLifecycleReducer.swift`, `Reducers/*`, `Walkie/ManualTurnResilience.swift` | Partial counterparts in `utils/{audioCodec,audioPlaybackLogic,requestResilience}.ts` | UTF-16 slicing, `jsRound` (`floor(x+0.5)`), finite clamps, bounded ring buffers & replay guards |

---

## 7. Cross-Platform Wire Protocol & Frozen Contracts (`contracts/fixtures/v1/**`)

All **9 fixtures** in `contracts/fixtures/v1/` are mechanically checked on both Swift and TypeScript sides by `scripts/ci/check_contracts.py` and `backend/scripts/ci/check_contracts.py`.

### Complete Backend HTTP API Surface (`backend/server.ts`, `apiRoutes.ts`, `walkieBridge.ts`)

| Method & Path | Auth | Body / Rate Limit | Purpose & Key Status Codes |
| :--- | :--- | :--- | :--- |
| `GET /api/health` | None | — | Liveness probe → `200 { ok: true }` |
| `GET /api/ready` | None | — | Readiness probe (`providers`, `walkieDb`) → `200`, or `503` if prod auth unconfigured or SQLite ping fails |
| `GET /metrics` | `METRICS_TOKEN` / `KHUU_METRICS_TOKEN` Bearer, else loopback/private IP in prod (`403` public) | — | Prometheus text v0.0.4: `khuu_guardrail_intervention_total`, `khuu_live_ttft_ms`, `khuu_soniox_reconnect_total`, `khuu_turn_translation_duration_ms`, `khuu_walkie_active_rooms`, `khuu_ws_active_sessions` |
| `GET /api/live-capabilities` | API Bearer *(503 if prod unconfigured, 401 if invalid)* | — | Provider availability, model/TTS/STT/pro catalogs, defaults, `devConfigEnabled` |
| `POST /api/translate` | API Bearer | `512 KB` / `240 req/min/IP` | Text translation (`<=2000` chars) via `generateNativeTranslation` → `200`, `422` guardrail reject |
| `POST /api/voice-turn` | API Bearer | `18 MB` (`16M` b64) / `240 req/min/IP` | Manual/Walkie fallback: transcribe → translate → optional Soniox/Gemini WAV TTS (36 s total budget) → `200`, `422` noise/guardrail |
| `POST /api/tts` | API Bearer | `512 KB` / `240 req/min/IP` | On-demand replay/slow TTS (`<=2000` chars, phantom/control-char check) → `200 { audioBase64, mimeType: "audio/wav" }` |
| `POST /api/phonetic-enrich` | API Bearer | `512 KB` / `240 req/min/IP` | Fast background Thai phonetic enrichment; degrades cleanly to `{ phonetic: "" }` on errors |
| `GET /api/voices` | API Bearer | — | Returns `{ voices: { partner, th }, sonioxConfigured }` |
| `POST /api/voices/enroll` | API Bearer | `16 MB` (`14M` b64) / `240 req/min/IP` | Enrolls persistent Soniox cloned voice (`partner` or `th`), polls up to 30 s, deletes superseded voice |
| `DELETE /api/voices/:slot` | API Bearer | — | Deletes saved voice locally and best-effort upstream on Soniox |
| `POST /api/walkie/rooms` | API Bearer (`requireApiAuth`) | `512 KB` / `30/min/IP` | Host creates 2-device room → `201` + `Set-Cookie: khuu_walkie_token` (`HttpOnly; SameSite=Lax; 30d; Secure` in prod) |
| `POST /api/walkie/rooms/:code/join` | None (room code + optional existing token) | `512 KB` / `30/min/IP` | Partner joins via 6-char code → `200` + `Set-Cookie` + broadcasts `roomUpdated`/`memberUpdated` |
| `GET /api/walkie/rooms/:code` | Walkie Member Token (`X-Walkie-Token`, cookie, or Bearer) | — | Returns full room snapshot (`room`, `members`, `messages`, `slot`) |
| `PATCH /api/walkie/rooms/:code` | Walkie Member Token | `60/min/IP:room` | Updates room `name`, `tone`, `partnerLanguage` + broadcasts `roomUpdated` |
| `PATCH /api/walkie/rooms/:code/member` | Walkie Member Token | `60/min/IP:room` | Updates member profile/lang/gender/status/autoPlay + broadcasts `memberUpdated` |
| `POST /api/walkie/rooms/:code/token/rotate` | Walkie Member Token | `60/min/IP:room` | Rotates caller's own member token + updates cookie |
| `POST /api/walkie/rooms/:code/token/revoke` | Walkie Member Token | `60/min/IP:room` | Revokes `partner` token (creator kick or partner self-revoke; `403` for `creator`) + closes partner sockets |
| `POST /api/walkie/rooms/:code/messages` | Walkie Member Token | `120/min/IP:room` | Persists message (idempotent retry returns `200 { replayed: true }`), broadcasts `messageCreated`, triggers optional push if partner disconnected |
| `PATCH /api/walkie/rooms/:code/messages/:id` | Walkie Member Token | `60/min/IP:room` | Sender corrects own message + broadcasts `messageUpdated` |
| `DELETE /api/walkie/rooms/:code/messages` | Walkie Member Token | `60/min/IP:room` | Clears room messages + broadcasts `messagesCleared` |
| `DELETE /api/walkie/rooms/:code` | Walkie Creator Token (`403` partner) | `60/min/IP:room` | Deletes room, broadcasts `roomDeleted`, closes all room sockets |
| `GET /sidestore/*` | None (static) | — | Serves self-hosted AltSource v2 files (`source.json`, `icon.png`, `Khuu.ipa`) from `${KHUU_DATA_DIR}/sidestore` |
| `ALL /api/*` (unmatched) | — | — | Structured JSON `404 { error: "API route not found." }` |

### Live WebSocket Protocol (`/ws/live-translate`)
- **Governance:** Auth via `Authorization: Bearer` (or optional legacy Walkie token only when `ALLOW_WALKIE_TOKEN_FOR_AI=1`); Origin validated against `ALLOWED_WS_ORIGINS` (missing Origin allowed for native iOS); max inbound payload `512 KiB`; global limit `100` concurrent sessions (`503`), per-IP `8` (`429`), upgrade rate `180/min` (`429`); keepalive ping every `25 s`, terminate after `2` missed pongs; idle timeout `15 min`; downstream audio backpressure cap `288 KB` (drops audio + throttled `queue_busy` health event).
- **Handshake:** Client passes query params (`direction`, `partnerLang`, `turnMode`, `tone`, `liveModel`, `liveTts`, `liveStt`, `enGender`, `thGender`, `voiceMatch`, `inputSampleRate`, `scene`, `pausePacing`, `awaitInit=1`, `gathering`, `autoClone`, `enVoiceId`, `thVoiceId`, `textOnly`, `simultaneous`, `binaryAudio=1`, `binaryTts=1`) and immediately sends `sessionInit` (server waits up to `1.5 s`). Server responds with `ready` (including `sid`, `engine`, `engineSubMode`, negotiated `binaryAudio`/`binaryTts`). Pre-ready control frames (up to 64) and `gatheringSpeakerUpdate` (up to 32) are buffered and replayed after `ready`.
- **Client → Server JSON Frames (18 types):** `{audio}` (base64 PCM16), `sessionInit`, `activityStart`, `activityEnd`, `audioStreamEnd`, `ping`, `toneUpdate`, `genderUpdate`, `voiceOutputUpdate`, `contextSeed`, `memoryUpdate`, `ambientUpdate`, `gatheringSpeakerUpdate`, `devConfigUpdate`, `cancelPlayback`, `playbackState`, `playback_progress`, `partner_profile`.
- **Server → Client JSON Frames (14 types):** `ready`, `inputTranscript`, `outputTranscript`, `audio`, `turnProgress`, `guardrail_event`, `turnComplete`, `bargeIn`, `health`, `devTelemetry`, `devConfigAck`, `gatheringSpeaker`, `error`, `pong`.

### Binary Audio & TTS Frame Layouts (`KPA1` Uplink / `KPT1` Downlink)
Both use **20-byte little-endian headers** gated by `WS_BINARY_AUDIO` (enabled by default; set `0|false|off|no` to force JSON fallback):

| Offset | Size | `KPA1` (Client → Server Uplink, `binaryAudio=1`) | `KPT1` (Server → Client Downlink, `binaryTts=1`) |
| :---: | :---: | :--- | :--- |
| `0..3` | 4 B | ASCII `"KPA1"` (`4B 50 41 31`) | ASCII `"KPT1"` (`4B 50 54 31`) |
| `4` | 1 B | Version (`1`) | Version (`1`) |
| `5` | 1 B | Frame type (`1` = PCM16LE) | Frame type (`1` = PCM16LE) |
| `6` | 1 B | Flags low (`0`, part of UInt16 LE `6..7`) | Target lang (`0=none`, `1=en`, `2=th`, `3=et`) |
| `7` | 1 B | Flags high (`0`) | Flags (`0`) |
| `8..11` | 4 B | Sample rate UInt32 LE (`8000` or `16000`) | Sample rate UInt32 LE (`24000` only) |
| `12..15` | 4 B | Monotonic sequence UInt32 LE | Turn ID UInt32 LE |
| `16..19` | 4 B | Payload byte length UInt32 LE (even, `<= 256 KiB`) | Payload byte length UInt32 LE (even, `<= 512 KiB`) |
| `20..` | N B | Raw little-endian PCM16 audio (rate limit `250 fps`) | Raw little-endian 24 kHz PCM16 TTS audio |

### Walkie WebSocket Protocol (`/ws/walkie?room=XXXXXX`)
- Max payload `64 KiB`; backpressure drop at `1 MiB` (terminate at `2 MiB`); Origin check enforced; ping every `25 s` (terminate after `2` missed pongs).
- Auth immediately via `X-Walkie-Token`/cookie/Bearer header, or first JSON `{ type: "auth", memberToken }` within `5 s` (else close `1008`).
- Client sends `ping`, `auth`, `presence { status: online|speaking|translating|offline }`.
- Server broadcasts `snapshot`, `roomUpdated`, `memberUpdated`, `messageCreated`, `messageUpdated`, `messagesCleared`, `roomDeleted`, `pong`, `error`.

### Mechanically Enforced CI Contract Invariants
- **`scripts/ci/check_contracts.py` (iOS):** Validates all 9 fixtures, defaults (`soniox_gemini_polish`, `soniox-tts-rt-v2`, `soniox-stt-rt-v6`), Swift route/frame/model/guardrail symbol presence, signed vs empty sideload entitlements, `PrivacyInfo.xcprivacy` required-reason APIs (`CA92.1`, `35F9.1`, `C617.1`), `Info.plist` usage descriptions/Bonjour/URL scheme/CarPlay scene/4 `NotoSansThai` fonts, `AppIcon-1024.png` (1024×1024 8-bit opaque RGB), and **Swift public default-argument visibility** (no `public func/init` default referencing a non-public type without `@usableFromInline`).
- **`backend/scripts/ci/check_contracts.py` (Backend):** Validates all 9 fixtures, all HTTP/WS route paths, model/provider/TTS/STT defaults, `enable_agent_text_input` + `type: 'agent_text'`, `STRICT_TRANSLATION_RESPONSE_SCHEMA` + `gemini-3.5-flash-lite`, `polishRegisterTranslation`, `connectGeminiLiveTranslateBridge`, and all 6 guardrail rejection reason literals.

---

## 8. Backend Architecture & Live Translation Pipelines (`backend/server/`)

### Server Runtime, Security & Persistence (`server.ts`, `httpSecurity.ts`, `walkieStore.ts`, `savedVoicesStore.ts`, `pushService.ts`)
- **Startup & Fail-Closed Security:** In production (`NODE_ENV=production` or `npm start`), blank `KHUU_API_TOKEN` fails closed (`/api/ready` → `503`, protected HTTP → `503`, `/ws/live-translate` rejects). Tokens are compared via SHA-256 + `crypto.timingSafeEqual`. `ALLOW_WALKIE_TOKEN_FOR_AI` defaults to `"0"`. `securityHeadersMiddleware` sets `nosniff`, `Referrer-Policy`, `X-Frame-Options: SAMEORIGIN`, `Permissions-Policy`, CSP, and HSTS on HTTPS/forwarded-HTTPS.
- **Persistence (`KHUU_DATA_DIR`, default `./data`, K8s `/app/data`):**
  - `khuu.db`: Node built-in `node:sqlite` (`DatabaseSync`) in `WAL` mode (`busy_timeout = 5000`, `foreign_keys = ON`) with transactional additive migrations via `PRAGMA user_version`. Stores `walkie_rooms`, `walkie_members` (hashed tokens), and `walkie_messages`. Governance env knobs (`WALKIE_ROOM_IDLE_TTL_MS`, `WALKIE_ROOM_MAX_LIFETIME_MS`, `WALKIE_MAX_MESSAGES_PER_ROOM` default `2000`, `WALKIE_PARTICIPANT_HEARTBEAT_TIMEOUT_MS` default `150s`), hourly cleanup sweep in `walkieBridge.ts`.
  - `saved-voices.json`: Atomic temp-file + `renameSync` persistence for 2 saved Soniox voice slots (`partner`, `th`).
- **Capability-Gated Notifications (`pushService.ts`):** Default `ENABLE_APNS=false` → `realtime-only` (zero outbound network calls; safe for sideload builds). When `ENABLE_APNS=true`, requires public `https://` `APNS_WEBHOOK_URL` (SSRF-filtered against private/loopback/local hosts) + `APNS_BEARER_TOKEN`, bounded timeout (default `5s`), fire-and-forget after WS broadcast only when partner has no active WS.
- **Graceful Shutdown (`server.ts`):** On `SIGTERM`/`SIGINT`, closes live and Walkie WebSockets (`1001 Server restarting`), drains HTTP requests via `server.close()`, closes SQLite once drained, with a 20 s hard exit inside K8s's 30 s grace period.

### Live Streaming Pipeline Architecture (`liveBridge.ts`, `unifiedLiveBridge.ts`, `liveTranslators/`, `soniox*.ts`, `geminiLive*.ts`)
1. **Direct End-to-End Gemini Pipelines (bypass Soniox STT spine):**
   - `geminiLiveTranslateBridge.ts` (`gemini_live_translate`): 2 direction-locked slots in Auto (`partner→th`, `th→partner`), setup-only target language, no session resumption, GoAway pre-open rebind, foreign-language rejection, 500 ms cross-slot caption dedup, 15 s silence pause.
   - `geminiLiveNativeBridge.ts` (`gemini-live-1-full`): Single native S2S session, GoAway in-place rotation, idle rotation after ≥10 turns or 8 min.
   - `geminiLiveDuplexBridge.ts` (`gemini-live-duplex-1`, experimental, Auto-only): Interactions API WebSocket with interaction resume on reconnect (`[200, 600, 1200] ms`), 10 min idle rotation, 400 ms keepalive silence.
2. **Unified STT Spine (`unifiedLiveBridge.ts`):**
   - **STT Layer (`sonioxSttSession.ts` / `geminiTranscribeSttSession.ts`):**
     - Soniox STT: EU/Global Happy Eyeballs hedging (backup launched on immediate error incl. 401/403 or after `750 ms`), Bearer auth, validated `reconnect_url` native session recovery (`512` frames / `2 MiB` replay buffer), `4 s` keepalive ping, **12 s deaf-ASR stall recycle** (`asr_stall`) & 3.5 s processing-lag recycle, 3-min quiet-gated fresh rotation, and closed-loop `agent_text` echo feedback driven by client `playback_progress` (80 ms lookahead, ref-counted segment close).
     - Gemini Transcribe STT: Verbatim text transcription, 10-min rotation, up to 1,000 deduped vocabulary hints; disabled in Gathering mode.
   - **Turn Hygiene & Routing (`SonioxLanguageLaneRouter`):** Per-lane full-duplex coalescing (connectors `800 ms`, numbers `750 ms`, max 2 merges), confidence/rate phantom filters, echo-oscillation circuit breaker (`10 s` retention, `20 s` simultaneous cooldown), `SpokenAudioTurnSequencer` (zero overlapping TTS audio), and Gathering `SpeakerPcmRingBuffer` (clean speech extraction ≥700 ms & confidence ≥0.65 → pitch/gender inference → `SonioxEphemeralVoiceManager` cloning).
   - **Pluggable Translators:**
     - `sonioxDirectTurnTranslator.ts` (`soniox_sts_v6`, `soniox_gemini_polish`): Direct Soniox translation tokens with zero-latency target-script prefix gate, simultaneous clause sealing (`1100 ms`), optional Gemini register polish (skipped on trivial backchannels or lag shedding `1200 ms` / ET `2500 ms`), guardrail rescue fallback.
     - `llmTurnTranslator.ts` (`gemini-4-helium`, `gemini-4-neon`, `claude-haiku-5-5`, `gpt-6-luna-fast`): Per-lane MT queue (`max 3`, reverse shedding of oldest), rolling 8-turn median RTF load shedding, streaming output gate, entity/number survival check, detached streaming TTS with per-lane first-audio barriers.
     - `geminiLiveSlotTranslator.ts` (`gemini-live-1`): Persistent direction-locked Gemini Live slots (4-turn / 8-min rotation), fallback chain `gemini-live-1 → gemini-4-live → gemini-3.8-live`, glitch-audio (<150 ms) stripping + TTS fallback.
   - **Output Gate & Turn Ordering (`liveOutputGate.ts`):** Audio is **never** emitted before transcript output passes `evaluateLiveOutputGate` (empty → `TranslationGuardrail` → meta-commentary → same-language echo → stale-context parrot → invalid live output). Held audio is bounded to `400 ms` and `384,000` decoded bytes.
   - **TTS & Provider Clients (`sonioxTtsClient.ts`, `translationService.ts`, `anthropicClient.ts`, `openrouterClient.ts`, `geminiClient.ts`):**
     - Soniox TTS (`tts-rt-v2`): Persistent multiplexed WS (max 5 concurrent streams, 1-socket warm pool 25 s TTL, EU/Global 750 ms hedging, 2-byte PCM alignment, 20 ms/1920 B first emit, 60 ms/4800 B steady emit, 3 s one-shot timeout retry). Cross-provider failover between Soniox TTS and Gemini 3.8 streaming TTS.
     - `translationService.ts`: Process-wide Gemini text circuit breaker (`429` quota backoff `60 s → 300 s`; `503/529` overload backoff `20 s → 120 s`), schema-locked JSON (`STRICT_TRANSLATION_RESPONSE_SCHEMA`, `LIVE_POLISH_RESPONSE_SCHEMA`), with Anthropic (`2026-10-21` SSE) and OpenRouter (`priority` tier SSE) fallbacks.

---

## 9. Translation Safety & Evaluation Harness (`backend/evals/`)

### Deterministic Translation Safety
- **`TranslationGuardrail`** (6 canonical reasons): `empty_output`, `length_ratio` (source-length & target-language tiered caps; wider for `th→et`), `script_purity` (Latin ≤35% in Thai >25 chars; Thai ≤20% in EN/ET; Finnish-only leakage tokens in Estonian), `meta_commentary` (EN/ET/TH interpreter-leak phrases with narrow language-question exceptions), `parenthetical_gloss` (>30% trailing `(...)` or `—`/`–`/` - ` absent from source), `repetition_loop` (compression-ratio & repeated n-gram/word loops).
- **`RegisterAudit`** (6 canonical Thai codes when `relationshipPreset` is set): `maleFemaleParticle`, `femaleMaleParticle`, `mixedGenderParticles`, `missingPoliteEnding`, `intimateParticleInFormalPreset`, `politeParticleMismatch`.

### Evaluation Framework (`backend/evals/`)
- **Seed Corpus:** **115 cases / 119 references** across `cases/en-th.jsonl` (43), `cases/et-th.jsonl` (48), and `cases/personal.jsonl` (24) — covering `en→th` (48), `th→en` (17), `et→th` (28), `th→et` (22) across `casual` (55), `polite` (32), `couple` (28) tones and 63 tags (including `partner-profile`, `context`, `memory`, `glossary`, `diacritics`, `anti-finnish`, `numbers`, `particles`). *(Note: `backend/evals/README.md` still cites an older 72-case figure; actual seed files contain 115 cases.)*
- **Adapters:**
  - Text tier (`--tier text`): `native[:model]`, `polish[:model]`, `llm-tts:<liveModelId>` (`default` expands to `polish`, `native`, `llm-tts:gemini-4-helium`).
  - Live tier (`--tier live`): spins up in-process `/ws/live-translate`, streams 16 kHz mono PCM16 WAV in 20 ms (640-byte) real-time chunks, measures E2E/TTFT/first-audio/WER/CER.
- **Deterministic Scorers (`lib/scorers.ts`):** chrF (order 6, β=2), normalized exact match, WER/CER, status match, production `evaluateTranslationGuardrail`, boundary-aware required/glossary/forbidden terms, script validation, Thai gender particle check, Estonian meta-phrase & Finnish-leakage detectors.
- **LLM Judge (`lib/judge.ts`):** Optional Gemini/Anthropic rubric (`accuracy`, `naturalness`, `toneFit` 1–5, `meaningPreserved`, `criticalError`; passes on `!criticalError && accuracy >= 4`).
- **Offline Gate (`npm run eval:gate` → `lib/offlineGate.ts`):** Zero-network 7-check gate enforced in CI (`dataset-schema`, `guardrail-false-positive`, `guardrail-rejections`, `scorer-references`, `scorer-invariants`, `phonetic-contract`, `adapter-registry`).
- **Regression Gating (`run.ts --baseline <file> --fail-on-regression`):** Flags deterministic pass→fail, new attempt errors, judge accuracy drop ≥1, new critical error, chrF drop ≥0.03, or newly missing required terms.

---

## 10. Infrastructure, CI/CD, Deployment & Sideloading

- **Container (`backend/Dockerfile`):** `node:24.15.0-slim`, non-root `USER node`, `npm ci --omit=dev`, copies `server.ts` + `server/`, creates `/app/data`, healthchecks `GET http://127.0.0.1:3000/api/health`, entrypoint `node server.ts`. Validated by `backend/scripts/ci/smoke_container.sh` (verifies fail-closed `503` without token, JSON `404`, and authenticated `200` with `devConfigEnabled: false`).
- **Kubernetes (`backend/infra/k8s/`):**
  - `00-namespace.yaml`: Namespace `khuu`.
  - `01-ddns.yaml`: `Deployment/cloudflare-ddns-khuu-sml` in `default` (`khuu.sml.ee`, `PROXIED=false`).
  - `02-storage.yaml`: `PVC/khuu-data` (`1Gi`, `ReadWriteOnce`, `local-path`) mounted at `/app/data`.
  - `03-backend.yaml`: `ConfigMap/khuu-config` + `Deployment/khuu` (`replicas: 1`, `strategy: Recreate`, initContainer `fix-data-perms` chown `1000:1000`, readiness `/api/ready`, liveness `/api/health`, `25m/64Mi` req → `1000m/1Gi` limit, Prometheus scrape `/metrics:3000`, `Service/khuu` ClusterIP `3000`).
  - `04-ingress.yaml`: `Ingress/khuu-ingress` (class `nginx`/Traefik, TLS `khuu-sml-tls` via `letsencrypt-prod`, `proxy-read/send-timeout: 3600`, `proxy-buffering: off`, `proxy-body-size: 20m`, `ssl-redirect: true`).
  - `secret.example.yaml`: Required `KHUU_API_TOKEN`, `SONIOX_API_KEY`, `GEMINI_API_KEY`; optional `ANTHROPIC_API_KEY`, `OPENROUTER_API_KEY`, `METRICS_TOKEN`/`KHUU_METRICS_TOKEN`, `ENABLE_APNS`/`APNS_WEBHOOK_URL`/`APNS_BEARER_TOKEN`/`APNS_WEBHOOK_TIMEOUT_MS`.
- **GitHub Actions (`.github/workflows/`):**
  - `ci.yml`: Contracts + Python CI tests + `bash -n` + `shellcheck -S warning` + YAML parse; conditional Node 24 backend lint + eval gate + tests when `backend/**` changes.
  - `ios-ci.yml`: `macos-26` (`Xcode_26*`, XcodeGen, `plutil -lint`, `KhuuCore` tests, `KhuuTests` on iOS 26.2+ Simulator, unsigned Release archive + font/version parity + `dist/Khuu.ipa` artifact) + `verify-linux` (full contracts + backend suite) + `publish-release` / `publish-pages` / `deploy-pages` (GitHub Release + AltSource v2 `source.json` on `v*` tags or `workflow_dispatch` with `publish_release=true`). Supports `build_profile`: `sideload` (default, empty entitlements) vs `signed` (App Group + CarPlay entitlements).
  - `backend-image.yml`: Backend lint + eval gate + tests + container smoke test + Docker Hub Buildx push (`docker.io/stenml/khuu:sha-<7>`, semver on `v*` tags, `:latest` on branch builds).
- **Linux Sideloading & Release Skill (`scripts/linux/`, `.agents/skills/build-and-download-ipa/`):**
  - `install_local_ipa.sh` downloads `Khuu.ipa` + `source.json` via `gh` and SHA-256 verifies before placing `dist/Khuu.ipa`; user installs with `iloader` (or SideStore feed `https://dotSML.github.io/thaitalk_ios/source.json`).
  - `build_and_download_ipa.sh` automates version bumping (`project.yml`, `backend/package.json`, `backend/package-lock.json`), committing/pushing `main`, dispatching `ios-ci.yml`, SHA-verifying `dist/Khuu.ipa`, and conditionally building/pushing/rolling out `deployment/khuu` via SSH `kubectl` when backend image inputs changed.

---

## 11. Verification Pyramid & Canonical Commands

### Live-Verified Test Pyramid (`main` @ `v1.9.113`)
| Layer | Location | Verified Count | Runs Locally (Linux)? |
| :--- | :--- | :---: | :---: |
| Root Contracts & Packaging CI Tests | `scripts/ci/check_contracts.py` + `test_*.py` | 9 fixtures + **25** tests | Yes (`make contract-check`) |
| Backend Contracts CI Tests | `backend/scripts/ci/check_contracts.py` + `test_*.py` | 9 fixtures + **8** tests | Yes (`make contract-check`) |
| Swift Syntax Parse | `Khuu`, `KhuuTests`, `KhuuWidgets`, `KhuuCore` | All `.swift` files | Yes (`make swift-parse`) |
| `KhuuCore` SwiftPM Suite (unit, parity, property `SeededPRNG`, mutation, chaos) | `Packages/KhuuCore/Tests/KhuuCoreTests/` (32 files) | **294** Swift Testing (38 suites) + **3** XCTest = **297** | Yes (`make khuucore-test`) |
| Backend Static Analysis & Lint | `backend/` (`tsc --noEmit && oxlint --type-aware && eslint .`) | **0** warnings, **0** errors | Yes (`npm run lint`) |
| Backend Offline Eval Gate | `backend/evals/validate.ts --offline-gate` | **7** gate checks (115 cases / 119 refs) | Yes (`npm run eval:gate`) |
| Backend Server Unit & Integration Tests | `backend/server/**/*.test.ts` (47 files) | **693** passing (`0` failed) | Yes (`npm test`) |
| Backend Eval Harness Unit Tests | `backend/evals/**/*.test.ts` | **59** passing (`0` failed) | Yes (`npm test`) |
| iOS App & UI Simulator Tests | `KhuuTests/` (26 `XCTestCase` files) | **439** `test*` methods | **macOS 26 CI only** (`ios-ci.yml`) |
| **Total Automated Coverage** | **Across all layers** | **1,082 local** (+ **439** macOS CI = **1,521 total**) | — |

### Canonical Full Local Verification Gate (Linux / macOS)
```bash
make test-all && (cd backend && npm run lint && npm run eval:gate && npm test)
```

---

## 12. Frozen Architectural Invariants & Red Lines (Team Quick-Reference)

Every CEO plan and stateless worker prompt MUST enforce these non-negotiable invariants:
1. **Single-Owner Audio Lease & VPIO Ordering:** Only one feature may own `LiveAudioEngine` at a time (`AudioEngineOwnershipLease`). VPIO must be enabled before accessing `mainMixerNode`/`outputNode`, torn down only while stopped/disconnected, and wrapped in `KhuuObjCException.perform`.
2. **Audio-After-Gate Turn Ordering:** Live backend bridges MUST NOT emit TTS audio for a turn before its transcript passes `evaluateLiveOutputGate`, and `SpokenAudioTurnSequencer` MUST prevent overlapping playback across turns.
3. **Cross-Platform Parity & 9 Frozen v1 Fixtures:** Any wire frame, route, model ID, TTS/STT ID, guardrail reason, or Thai register issue code change must stay synchronized across `contracts/fixtures/v1/**`, `Packages/KhuuCore`, `Khuu/Protocol`, and `backend/server/**`, and pass both contract checkers.
4. **Swift Public Default-Argument Visibility:** Never reference an internal/private Swift type in a `public func`/`public init` default argument without `@usableFromInline` (enforced by `scripts/ci/check_contracts.py`).
5. **Fail-Closed Production Auth:** Production (`NODE_ENV=production`) with blank `KHUU_API_TOKEN` MUST reject protected HTTP (`503`), `/api/ready` (`503`), and `/ws/live-translate`. Default `ALLOW_WALKIE_TOKEN_FOR_AI=0`, `ENABLE_APNS=false`, and `DISABLE_CLIENT_DEV_CONFIG=1` in K8s.
6. **Sideload vs Signed Entitlements Parity:** `Khuu.Sideload.entitlements` and `KhuuWidgets.Sideload.entitlements` MUST stay empty `<dict/>` plists; signed entitlements retain only `group.ee.personal.khuu` (and CarPlay on app). Never add `aps-environment`.
7. **Additive SQLite Migrations & Atomic Writes:** All `khuu.db` schema changes must be ordered, transactional `PRAGMA user_version` migrations; JSON stores (`saved-voices.json`, `khuu_carplay_widget_v1.json`) use atomic temp-file rename.
8. **Zero-PII Telemetry:** Never log raw transcripts, translations, speaker names, audio payloads, or secrets in `KhuuUsageTelemetry` or `[KhuuTelemetry]`.
9. **Node 24 Native TypeScript Runtime Compatibility:** Because `backend/Dockerfile` runs `node server.ts` directly without `tsconfig.json` or a build step, production `backend/server/**` code must use erasable TypeScript syntax and explicit relative `.ts` imports (no runtime `@/*` path aliases).

---

## 13. Known Limitations, Backlog Context & Suspected Latent Bugs Registry

### Platform & Operational Constraints
- **Local Linux Host Limits:** No Xcode, iOS SDK, iOS Simulator, or `shellcheck` locally — `KhuuTests` (439 methods), `KhuuWidgets` compilation, and `shellcheck -S warning` are enforced by remote GitHub Actions (`ci.yml`, `ios-ci.yml`).
- **Historical Backlog Reconciliation:** `PRIORITIZED_BACKLOG.md` mixes snapshots from pre-split branches (`v1.9.74` / `integration/final`) and older file line numbers predating the `ConversationViewModel`/`WalkieViewModel`/`LiveAudioEngine` store splits and PWA removal. Always verify backlog items against current split files before acting; ignore obsolete PWA/VAPID/JSONL-parity items.
- **SQLite Event-Loop Execution:** `WalkieStore` (`DatabaseSync`) currently runs synchronously on the Node event loop (noted as deferred `BE-7`); keep queries indexed and bounded.

### Suspected Latent Bugs Surfaced During Spec Audit (Hands-Off — For Future Triage)
*These items were surfaced read-only during the 12-domain audit; none were altered while generating this spec. Re-verify each with a focused reproduction test before fixing:*

- **iOS App / Storage / Protocol:**
  - `Khuu/Storage/KeychainStore.swift:49,227-232,246` — Non-`errSecItemNotFound` OSStatus read errors collapse to cached `nil` negative hits for process lifetime; `delete(for:)` caches `nil` even if `SecItemDelete` fails.
  - `Khuu/Storage/LocalPersistence.swift:98,122,128` — Quarantining a corrupt protected JSON file falls back to legacy `UserDefaults`, which can resurrect stale history if an old key remains.
  - `Khuu/App/NetworkMonitor.swift:138` — Initial satisfied `NWPath` snapshot does not invoke `onBecameOnline`, so launch requests failing before first path never receive an online-transition retry callback.
  - `Khuu/Protocol/WalkieWebSocketClient.swift:705` — Reconnect presence re-assertion sends a pre-unlock captured value, which can race and overwrite a newer concurrent `sendPresence`.
  - `Khuu/Protocol/OfflineTranslationService.swift:809` — `areSpeechAssetsReadyForOfflineVoice` returns false when `SpeechAnalyzer` assets are missing even if on-device `SFSpeechRecognizer` fallback is ready.
- **iOS Audio / UI / Walkie / Widgets:**
  - `Khuu/Audio/VoiceCloneRecorder.swift:10` — `minimumDurationSeconds` (`4.0 s`) is declared but not enforced on stop.
  - `Khuu/Audio/AudioPlaybackPipeline.swift:289,610` — Async ducking update from `dspQueue` can reapply stale duck gain after reset; buffer allocation failure after burst extraction restores payload without scheduling retry.
  - `Khuu/Audio/AudioSessionCoordinator.swift:1451` — Interruption `.ended` without `.shouldResume` leaves `isSessionDesiredActive = true`, allowing later route/config events to reactivate automatically.
  - `Khuu/Audio/CarPlayWidgetSyncController.swift:410` — `markSessionEndedIfIdle` bypasses `writeGeneration` fence and can race a newly queued active write.
  - `Khuu/Features/Session/ConversationViewModel.swift:2171` — `didAppendTurn = true` is set before `appendTurn` dedup runs, so duplicate-signature turns can skip manual REST fallback and inflate counts.
  - `Khuu/Features/FaceToFace/PartnerBottomDockView.swift:575` — Scene-resign cancellation checks `isPressingMic`, so tap-latched manual recordings can survive backgrounding.
  - `Khuu/Features/Settings/SavedVoicesSectionView.swift:119,163` — Enable/Delete controls stay enabled during `isLiveLocked` and can trigger mid-session reconnects.
  - `Khuu/Features/Walkie/NearbyWalkieDiscovery.swift:292-324` — Discovered rooms are keyed/removed by peer display name rather than unique `MCPeerID`.
  - `Khuu/Features/Walkie/WalkieRoomStore.swift:700-706` — `applyRoomResponse` tears down an existing active room before validating non-empty `memberToken`.
  - `Khuu/Shared/KhuuSharedWidgetState.swift:169-233,257-285` — Keychain fallback is skipped if an App Group container URL exists even when file read/write fails, and widget entitlements do not declare `keychain-access-groups` for `<teamPrefix>.ee.personal.khuu.shared-widget`.
- **`KhuuCore` & Contracts:**
  - `Packages/KhuuCore/Sources/KhuuCore/Core/KhuuModels.swift:185-188,1581-1588` — Explicit `duplexMode == "full-duplex"` bypasses AEC/echo checks in `isFullDuplexLiveSession`; `defaultProModel`/`proModels` omit `gemini-4-live → geminiLive1` migration.
  - `Packages/KhuuCore/Sources/KhuuCore/Walkie/WalkieMessageStore.swift:13` & `Core/PCMCodec.swift:320-322` — Negative `maxCount` in `sortedMessages` (`Array.suffix`) and extreme finite `fadeMs`/`sampleRate` in `applyFadeOutPCM16` can trap.
  - `scripts/ci/check_contracts.py:637-643,697-710` — Implicit `internal` Swift types and cross-file internal types are not caught by the per-file public default-argument visibility scanner.
- **Backend Live Bridges, Shared Logic, Evals & CI:**
  - `backend/server/geminiLiveTranslateBridge.ts:1074-1097,1167-1171` — `lastAudioAt` updates before `isIdleAudioPaused` early return (preventing graceful idle teardown); `onGenderUpdate` is a no-op; muting does not clear `heldAudioBase64`.
  - `backend/server/geminiLiveDuplexBridge.ts:937-954` — `cancelOutputTurn` does not clear completion timers, allowing `finalizeTurn` to emit `turnComplete` for cancelled turns.
  - `backend/server/geminiLiveNativeBridge.ts:644-647` — Hardcodes `echoFiltered: true` on final input transcripts despite having no server-side echo tracker.
  - `backend/server/liveTranslators/sonioxDirectTurnTranslator.ts:1282-1283` — Polished turns hardcode `fallbackModel = 'gemini-3.5-flash-lite'` even on Estonian `gemini-4-helium` paths.
  - `backend/server/liveTranslators/llmTurnTranslator.ts:1241-1258` — Scoped playback cancel aborts TTS but not `streamAbort`, allowing late output transcript emission.
  - `backend/server/shared/utils/liveProtocolLogic.ts:337-342` — `sanitizePartnerProfile` coerces legacy `'na'` particle to `'none'` despite `translationPrompts.ts` supporting `'na'`.
  - `backend/server/shared/utils/speakerMemoryLogic.ts:419-430` — `recordCorrection` stores raw 40-char `heard`/`meant` instead of the extracted narrow `correctionPair`.
  - `backend/server/shared/utils/translationGuardrail.ts:286-311` — `detectEstonianMetaPhrase` lacks an early `target !== 'et'` guard.
  - `backend/server/shared/utils/geminiLiveDuplexLogic.ts:160-183` — `inputSampleRate` parameter is ignored (always emits `audio/pcm;rate=16000`).
  - `backend/evals/lib/scorers.ts:279-288` & `backend/evals/lib/judge.ts:227-249` — Thai gender scorer ignores per-side gender overrides; Anthropic judge omits temperature/schema lock.
  - `.github/workflows/ios-ci.yml:382-407` & `backend-image.yml:99-112` — `publish-release` calls Pages API without `pages: read`; `workflow_dispatch` on non-`main` branches can move Docker `:latest`.
  - `.agents/skills/build-and-download-ipa/scripts/build_and_download_ipa.sh:611-617,662-668` — `--reuse-latest` can pick a build-only run without a GitHub Release; backend rollout occurs before iOS CI finishes.
