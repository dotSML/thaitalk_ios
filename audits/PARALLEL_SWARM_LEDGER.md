# Khuu Parallel Resilience, Platform Modernization & Backlog Swarm — Ledger

Append-only swarm log for the Khuu parallel resilience / platform modernization /
backlog swarm. Each wave and track records scope, evidence, decisions, and
verification results so later waves can rely on prior facts without re-discovery.

- **Base branch:** `main`
- **Base commit:** `7ba865d38cfba34f0f51b0ffc093ba2d81ff5d06` (`docs(audit): record final remote CI verification`)
- **Wave 0 date:** 2026-12-21
- **Wave 0 commit subject:** `chore(swarm): reconcile live state and seed parallel swarm ledger`
- **Starting state:** working tree clean, `main` ahead of `origin/main` by 13 commits
  on top of `2af6bbd` (`chore(release): v1.9.88`), i.e. post-PWA refactor waves 0–4
  already merged.

---

## Wave 0 — Live Repo Reconciliation & Toolchain Check

### 0.1 Summary

- Verified host/toolchain and baseline test/contract commands on current `main`
  at `7ba865d`.
- Imported the two wrap-up deliverables (`WRAPUP_REPORT.md` and
  `PRIORITIZED_BACKLOG.md`) verbatim to repo root from the existing
  `integration/final` branch so later waves and the Wave 3 backlog update have a
  single tracked backlog on `main`. Their provenance and source SHAs are recorded
  below.
- Reconciled the imported backlog against current `main` after the PWA excision,
  parity-harness retirement, server/shared rescue, audio/session/Walkie
  decomposition, String Catalog migration, and dead-code sweep. Recorded what is
  already closed/obsolete, what remains open (including fixes that exist only on
  `integration/final` and are **not** on `main`), and exact current filenames for
  Tracks A–H.
- Recorded planned disjoint write scopes for Wave 1 (Tracks A–E) and Wave 2
  (Tracks F–H), plus the Wave 3 serialized integration/verification plan.
- No production source, tests, config, scripts, or existing docs were modified.
  Only the two imported root docs and this new ledger were added.

### 0.2 Host & Build Toolchain

| Item | Observed value |
|---|---|
| Host | Linux `x86_64` (GNU/Linux; `uname -s` = `Linux`) |
| Swift | `Swift version 6.4.3 (swift-6.4.3-RELEASE)`, target `x86_64-unknown-linux-gnu` |
| Node | `v24.15.0` |
| npm | `11.12.1` |
| Python | `3.15.2` |
| Make | GNU Make 4.4.1 |
| GitHub CLI | authenticated as `dotSML` (SSH git protocol) |
| Docker | `29.10.1`, daemon **up** |
| Local Xcode tooling | No `xcodebuild`; no local `xcodegen` (not installed on Linux) |
| ShellCheck | Not installed locally (`Makefile` prints fallback note; GitHub Actions enforces) |
| Local backend deps | `backend/node_modules` present; `npm run lint` and `npm test` runnable locally |
| Tracked repo tree | 334 tracked files at base (322 excluding `contracts/` and `backend/evals/cases/`) |

Release path remains: `.github/workflows/ios-ci.yml` (`macos-26`, Xcode 26.2+,
XcodeGen installed in CI) + `.agents/skills/build-and-download-ipa/SKILL.md` and
`scripts/build_and_download_ipa.sh`. Remote macOS CI is available via `gh`; it
was not dispatched in Wave 0 (verification-only scope).

### 0.3 Imported Backlog Docs — Provenance & Hashes

Imported **verbatim** via `git show integration/final:<path> > <root path>`:

| Imported path | Source path | Source refs | Source blob SHA | SHA-256 | Stats |
|---|---|---|---|---|---|
| `WRAPUP_REPORT.md` | `audits/WRAPUP_REPORT.md` | `integration/final` @ `a9e238ee892f9dd754cffbaf3a5bcbb3b08f13a9`; identical on `wrapup/master-triage` @ `a9e4b9e7e0a667fd30c88cb65789b8d0975aa654`; doc commit `a9e4b9e7e0a667fd30c88cb65789b8d0975aa654` | `5f10796155d2ba220a843dd487b147e280166feb` | `a390a179d169b21bc0490807970eb613366f817c0e8999e706a924c1fa27c801` | 85 lines · 1,352 words · 12,446 bytes |
| `PRIORITIZED_BACKLOG.md` | `audits/PRIORITIZED_BACKLOG.md` | `integration/final` @ `a9e238ee892f9dd754cffbaf3a5bcbb3b08f13a9`; identical on `wrapup/master-triage` @ `a9e4b9e7e0a667fd30c88cb65789b8d0975aa654`; doc commit `a9e4b9e7e0a667fd30c88cb65789b8d0975aa654` | `8a2ee224437bdef27e12000f880d73295fceaf27` | `065f07033d28c6cacbd835a1f8a022f63365e476cac281020c7a605eff5cd96f` | 134 lines · 2,977 words · 26,497 bytes |

- `audit/triage` @ `547c56aedbd18a643be5f1522010b50ec2b05e93` contains only an
  older `audits/PRIORITIZED_BACKLOG.md` (blob `2f9cce0e8492e0f13f4678b1a071b117b85d64e5`)
  and no `WRAPUP_REPORT.md`; it was **not** imported.
- Both imported docs were authored against `main` @ `91b14b4` (`v1.9.74`, 2026-12-19),
  i.e. **before** this repo's post-PWA refactor waves 0–4. Their paths, PWA/parity
  references, and "Post-Fix-Wave Status" describe `integration/final` branches, not
  current `main`. This ledger is the reconciliation source of truth for the swarm;
  update `PRIORITIZED_BACKLOG.md` in Wave 3 against live `main` state.
- Existing main docs inspected (not modified):
  - `audits/POST_PWA_REFACTOR_LEDGER.md` (885 lines): base `2af6bbd`, waves 0–4;
    records remote macOS CI run `50706505047` **PASSED** on `dd4350c` (both
    `verify-linux` and `Test, build & package Khuu.ipa`; downloaded IPA SHA-256
    `9c28ac64…ca48c`, 2.9 MB), plus earlier runs `50700745238` (passed) and
    `50704274770` (macOS passed, `verify-linux` flaky test later fixed in Wave 4).
  - `audits/HARVEST_REPORT.md` (193 lines): tests/tools harvest at base
    `integration/audit-fixes` @ `d9e4da0`; historical KhuuCore count 159/21 suites.
  - `backend/AUDIT_REPORT.md` (607 lines): **historical** PWA/Live Companion audit
    snapshot (explicitly superseded; references deleted `backend/server/routes/*`,
    `pushService`, Vite/Firebase files). Do not use as current inventory.

### 0.4 Baseline Verification (Current `main` @ `7ba865d`)

| Command | Result |
|---|---|
| `swift test --package-path Packages/KhuuCore` | **PASS** — `Test run with 221 tests in 29 suites passed after 0.382 seconds` (0 failures; 2 known disabled BUG-002/003 repros remain skipped) |
| `cd backend && npm test` | **PASS** — server `tests 435 / pass 435 / fail 0`; evals `tests 50 / pass 50 / fail 0` (485 total, 0 failures) |
| `cd backend && npm run lint` | **PASS** — `tsc --noEmit && oxlint --type-aware && eslint .` exit 0 |
| `python3 scripts/ci/check_contracts.py` | **PASS** — `Contract validation PASSED (9 fixtures + Swift/iOS packaging checks).` exit 0 |
| `python3 backend/scripts/ci/check_contracts.py` | **PASS** — `Contract validation PASSED (9 fixtures + TS backend route checks).` exit 0 |
| `make swift-parse` | **PASS** — `Swift parse check PASSED.` exit 0 |

Not run in Wave 0 (available / deferred): Docker container smoke
(`bash backend/scripts/ci/smoke_container.sh <tag>`), Python CI script unit tests,
`make preflight`, remote macOS CI dispatch/IPA download. Current `main`'s latest
ledger-documented remote CI is already recorded for `dd4350c` in
`audits/POST_PWA_REFACTOR_LEDGER.md`; the new Wave 0 commit itself has not been
dispatched.

### 0.5 Current Tree Reconciliation & Notable Facts

**Refactor state (waves 0–4 already on `main`):**

- **Backend PWA/Vite/Firebase excised** (Wave 1A): `backend/src/**` (129 files),
  `backend/public/**`, `index.html`, `vite.config.ts`, `devViteShim.ts`,
  `firestore.rules`, `firebase-applet-config.json`, `firebase-blueprint.json`,
  `metadata.json`, `security_spec.md` deleted. Backend runtime is
  `backend/server.ts` + `backend/server/**` + rescued shared modules under
  `backend/server/shared/{types,utils}/**` (23 modules + 20 tests). No
  `backend/src` and no `backend/contracts` (Wave 1C made root
  `contracts/fixtures/v1/` the single fixture source of truth).
- **Web Push pruned** (Wave 2C): `backend/server/pushService.ts` and
  `pushService.test.ts` deleted; VAPID/Web Push endpoints
  (`/api/push/vapid-public-key`, `/api/push/send`,
  `/api/walkie/rooms/:code/push/test`), push credential storage, and legacy
  `/api/auth/session`, `/api/auth/status`, `/api/version` removed. `web-push`
  dependency removed. `pushEnabled: false` DTO field and legacy SQLite columns
  intentionally retained for v1 fixture compatibility; frozen fixture
  `contracts/fixtures/v1/http_walkie_room.json` asserts `"pushEnabled": false`
  (`backend/server/shared/types/walkie.ts`, `walkieStore.ts`,
  `KhuuModels.swift`).
- **Parity harness retired** (Wave 1B): 13 JSONL fixtures (2.1 MB),
  `ParityScenarioDriver.swift`, `ParityTraceReplayTests.swift`,
  `backend/scripts/generate_parity_traces.ts` + test deleted; replaced by
  `Packages/KhuuCore/Tests/KhuuCoreTests/PostParityInvariantTests.swift`
  (33 tests) and other hardening/property tests. KhuuCore suite is now 221
  tests / 29 suites.
- **Audio split** (Wave 2B): `Khuu/Audio/LiveAudioEngine.swift` (2,171 lines) and
  `Khuu/Audio/AudioRouteController.swift` (432 lines) are forwarding facades
  over new `AudioSessionCoordinator.swift`, `AudioCapturePipeline.swift`,
  `AudioPlaybackPipeline.swift`, `AudioTelemetryPublisher.swift`;
  `AmbientSoundAnalyzer.swift`, `AudioBufferTransferBox.swift`,
  `CarPlaySurfaceSnapshot.swift`, `CarPlayWidgetSyncController.swift`,
  `LiveActivityController.swift`, `ObjCExceptionBridge.swift`, and
  `KhuuObjCExceptionCatcher.{h,m}` also live here.
- **Session split** (Wave 3A): `Khuu/Features/Session/ConversationViewModel.swift`
  is a coordinating facade over `SessionConnectionStore.swift`,
  `TranscriptStageStore.swift`, `AudioMeterStore.swift`,
  `SurfaceSyncCoordinator.swift`; views also read `Khuu/Features/FaceToFace/AudioMeterLeaves.swift`.
- **Walkie split** (Wave 3B): `Khuu/Features/Walkie/WalkieViewModel.swift` is a
  facade over `WalkieRoomStore.swift` and `WalkieVoiceStore.swift`; native
  pairing/share uses `khuu://walkie?room=XXXXXX` via `WalkieShareSheet.swift` /
  `WalkiePairingView.swift`; legacy http(s) QR parsing intentionally retained
  in `QRScannerSheet.swift`; `NearbyWalkieDiscovery.swift` present.
- **String Catalogs** (Wave 1D + locale fix): `Khuu/Resources/Pane.xcstrings`
  (217 keys), `Walkie.xcstrings` (88), `Spine.xcstrings` (23) = 328 keys with
  `en`/`et`/`th` translations; `PaneCopy.swift`/`WalkieCopy.swift`/`SpineCopy.swift`
  resolve explicit `<lang>.lproj` bundles. No `InfoPlist.strings` yet.
- **KhuuCore Swift 6 pass** (Wave 2A): `Packages/KhuuCore/Package.swift`
  `swift-tools-version: 6.0`, platforms `.iOS("18.0")` / `.macOS("15.0")`,
  `swiftLanguageModes: [.v6]`; `KhuuStateLock` uses `Synchronization.Mutex`.
- **App/project config:** `project.yml` targets `Khuu`, `KhuuWidgets`,
  `KhuuTests` all iOS deployment target `26.2`, `xcodeVersion: "26.2"`,
  `minimumXcodeGenVersion: "2.40.0"`, `SWIFT_VERSION: "6.0"`,
  `SWIFT_STRICT_CONCURRENCY: complete`, `MARKETING_VERSION: "1.9.88"`,
  `CURRENT_PROJECT_VERSION: "1"`, `SWIFT_EMIT_LOC_STRINGS: YES` on app/widgets.
  `KhuuTests` bundles root `contracts/fixtures/v1` as a `folder` resource.
  No committed `.xcodeproj`.
- **Info.plist / entitlements / privacy:**
  - `Khuu/App/Info.plist` has 5 privacy usage descriptions, `NSAllowsLocalNetworking`,
    URL scheme `khuu`, 2 Bonjour services, CarPlay scene manifest,
    `UIBackgroundModes: [audio]`, Live Activities flags, 4 NotoSansThai fonts;
    **no** `ITSAppUsesNonExemptEncryption`.
  - `Khuu/App/Khuu.entitlements` contains **only**
    `com.apple.developer.carplay-voice-based-conversation = true` (contract
    checker enforces only this key).
  - `KhuuWidgets/KhuuWidgets.entitlements` is intentionally an empty `<dict/>`
    (contract checker enforces empty for Free Apple ID/SideStore signing).
  - `PrivacyInfo.xcprivacy` is **absent** repo-wide (app, widgets, resources).
  - `Khuu/Shared/KhuuSharedWidgetState.swift` already implements dynamic App
    Group candidates (`ALTAppGroups`, `group.<hostBundleID>`, default
    `group.ee.personal.khuu`) plus shared Keychain fallback; Wave 3 must verify
    graceful fallback with empty entitlements.
- **Contract checker:** `scripts/ci/check_contracts.py` validates all 9 frozen v1
  fixtures (zero-drift capabilities/models/WS frames), root-vs-source Swift
  checks, and iOS packaging: Info.plist privacy keys/Bonjour/URL scheme/fonts/
  icon/UIBackgroundModes/Live Activities/CarPlay scene, `Khuu.entitlements`
  CarPlay-only, `KhuuWidgets.entitlements` empty, widget extension point/fonts.
  `backend/scripts/ci/check_contracts.py` validates the same 9 root fixtures
  plus backend TS route/source checks. Fixtures must remain frozen unless a
  contract change is explicitly approved.
- **CI / release tooling on current main:**
  - `.github/workflows/ios-ci.yml`: `build-and-test` on `macos-26` (Xcode 26.2+,
    XcodeGen, KhuuCore test, KhuuTests simulator, unsigned Release archive +
    widget/font/version parity + IPA artifact) and `verify-linux` (contracts,
    unit tests, `shellcheck`, YAML, npm ci/lint/test); `publish-release` /
    `publish-pages` gated by tags or dispatch `publish_release=true`.
    Still lacks the `integration/final` Phase 4 hardening (dispatch branch
    restriction, tag-vs-`project.yml` version guard, explicit release `--target`,
    tag-ref dispatch refusal, etc.).
  - `backend/Dockerfile` (`node:24.15.0-slim`, non-root `node`) still defaults
    `TRUST_PROXY=1` and has **no** `DISABLE_CLIENT_DEV_CONFIG=1`; k8s
    `backend/infra/k8s/03-backend.yaml` already sets
    `DISABLE_CLIENT_DEV_CONFIG: "1"`, `TRUST_PROXY: "1"`,
    `ALLOW_WALKIE_TOKEN_FOR_AI: "0"`.
  - `.agents/skills/build-and-download-ipa/scripts/build_and_download_ipa.sh`
    still has `git add -A` release staging (SUP-08 open on main).
  - `.github/workflows/backend-image.yml` builds/smoke-tests and pushes
    `sha-<short>` (+ `latest` on branch builds, semver on tags); actions use
    floating tags (SUP-04/05 external/human-gated).
- **Stale path reconciliation from imported docs:**
  - `Khuu/Audio/NowPlayingCardRenderer.swift` and
    `Khuu/Audio/NowPlayingSessionController.swift` were removed at `0c3120e`
    (`v1.9.83`), before this refactor stack; the imported V17 report references
    are stale. Existing playback UI surfaces are `Khuu/Audio/LiveActivityController.swift`,
    `CarPlaySurfaceSnapshot.swift`, `CarPlayWidgetSyncController.swift`,
    `Khuu/CarPlay/{KhuuCarPlayAppBridge,KhuuCarPlayContentBuilder,KhuuCarPlaySceneDelegate,KhuuCarPlayTemplateBuilder}.swift`,
    `KhuuWidgets/KhuuLiveActivityWidget.swift` and `KhuuCarPlayLiveWidget.swift`.
  - Imported doc paths under `backend/src/**` do not exist on `main`; use
    `backend/server/**` + `backend/server/shared/**`.
  - `KhuuTests/LiveWireFramesTests.swift` **exists** (5 test methods);
    `KhuuTests/OfflineTranslationServiceTests.swift` is **absent** (new file
    needed if Track C adds offline-service tests; existing coverage lives in
    `NativeAudioUpgradeTests.swift` and `HardeningBatch6Tests.swift`).
  - `Khuu/Protocol/OfflineTranslationService.swift` is under `Khuu/Protocol/`
    (not `Khuu/Features/Offline/`); WebSocket clients are under `Khuu/Protocol/`;
    `NetworkMonitor.swift` is under `Khuu/App/`.
  - KhuuCore key paths: `Core/WebSocketReconnectPolicy.swift`,
    `Reducers/ManualHandshakeBuffer.swift`, `Reducers/LiveStreamWatchdog.swift`,
    `Walkie/ManualTurnResilience.swift`, `Core/LiveWireFrames.swift`,
    `Core/PCMCodec.swift`, `Core/LiveTurnBuffer.swift`,
    `Walkie/{WalkieLogic,WalkieMessageStore}.swift`.
  - Root `Package.swift` absent; only `Packages/KhuuCore/Package.swift`.

### 0.6 Backlog Reconciliation (Imported Triage vs Current `main`)

#### 0.6.1 Closed / obsolete on current `main` (do not re-fix)

| Imported item(s) | Why closed / obsolete on current `main` |
|---|---|
| `SP-03` (PWA persists raw Walkie member token in `localStorage`; `useServerWalkieRoom`, `walkieServerClient`) | PWA `backend/src/**` and hooks deleted in Wave 1A. The PWA client defect is gone. Note: backend legacy member-token acceptance (`extractWalkieMemberToken` / `khuu_walkie_token` cookie in `backend/server/httpSecurity.ts`, `ALLOW_WALKIE_TOKEN_FOR_AI`) still exists as server compatibility surface — track under backend security/session-format items, not as the old PWA bug. |
| `SP-10` (PWA app-switcher privacy shield in `backend/src/components/GlobalOverlays.tsx`) | PWA deleted in Wave 1A; component absent. |
| `DC-BE-DEPS-01` (unused `motion` devDependency / `workbox-core` PWA import) | Removed with PWA dependencies in Wave 1A; `backend/package.json` now has only `@google/genai`, `dotenv`, `express`, `ws` runtime deps. |
| Web Push / VAPID / `pushService` items (old PWA push architecture, push credential endpoints) | Wave 2C deleted `backend/server/pushService.ts`, push endpoints/credentials/VAPID config and `web-push` dependency. Do not restore Web Push. Track F is a **new capability-gated notification service** per swarm mission, default-off, preserving frozen v1 fixture `pushEnabled: false`. |
| Parity-harness / JSONL replay items (`ParityScenarioDriver`, `ParityTraceReplayTests`, `generate_parity_traces.ts`, 13 JSONL fixtures, `DC-REJ-08` replay claim, `DC-PARITY-01` harness work) | Wave 1B retired the harness and fixtures; invariants harvested into `PostParityInvariantTests.swift` (33 tests) and replay coverage is no longer a current artifact. |
| PWA/Vite/Firebase/Firestore/SPA/CSP PWA-specific subclaims and paths under `backend/src`, `public/`, `index.html`, `vite.config.ts`, `firebase*` | Deleted in Wave 1A; root fixtures only (backend `contracts` duplicate deleted Wave 1C). |
| "Fixed on main (do not re-fix)" entries from imported backlog that predate the refactor: `CML-03`, `CML-09`, `CML-10`, `CML-13`, `CML-17`, `BUG-001`, `BUG-004`, `BUG-005`, `BUG-006`, `SUP-03`, `SUP-07`, `REL-01` k8s BE-3 subset, `DC-DEPS-02` runtime dep split | Confirmed fixed/preserved on current main; do not regress or re-fix. Partial fixes listed in imported backlog (`C17`, `C22`, `C25`, `A02`, `A11`, `SUP-06`, `SUP-09`, `REL-01`, `CML-02`, `CML-06`, `C11`) remain **partial**, not closed. |
| `Khuu/Audio/NowPlayingCardRenderer.swift` / `NowPlayingSessionController.swift` bug citations in imported V17 | Files removed at `0c3120e` (`v1.9.83`); path-specific findings are obsolete, but V17's remaining CarPlay/widget/shared localization and accessibility items are still open against existing files. |

#### 0.6.2 Still open on current `main` (including `integration/final`-only fixes)

The imported backlog's "Post-Fix-Wave Status" section describes work merged
only into `integration/final` @ `a9e238e`, **not** on `main`. Current `main`
source checks confirm these remain open and were not closed by the refactors:

- **KhuuCore correctness:** `BUG-007` (ICU `$` trailing line terminator acceptance
  in `WalkieLogic.swift:79,176`), `BUG-008` / `BUG-009`≡`CR-03` (`WalkieMessageStore.swift:7-13`
  NaN ordering and negative `maxCount` trap), `BUG-010` (`WalkieLogic.swift:220`
  grapheme nonce filter), `CR-02`/`CR-04` (`PCMCodec.swift` overflow/size),
  `BUG-002`/`BUG-003` (`LiveTurnBuffer.completeTurnOrDrain`; repros remain
  disabled). `V01`–`V20` remain all open (String Catalog migration added
  Pane/Walkie/Spine only; no `InfoPlist.strings`, no Localizable catalog,
  `AppContainer`/store/UI locale wiring still absent).
- **App session/audio/WS recovery:** `C01`–`C11`, `CML-01`, `CML-02`, `CML-04`–`C08`,
  `CML-11`, `CML-12`, `CML-14`–`C16`, `CML-18`, `CML-19`, plus `W2-IOS-RECOVERY`
  items `C12`–`C27`, `CML-20`–`CML-24`, `CML-26`–`CML-31`, `A03`–`A10` are not
  on main. Their old `ConversationViewModel.swift` / `WalkieViewModel.swift`
  line references must be retargeted to the new stores (`SessionConnectionStore`,
  `TranscriptStageStore`, `SurfaceSyncCoordinator`, `WalkieRoomStore`,
  `WalkieVoiceStore`, `Audio*` components, WS clients).
- **Backend:** `A02` (idempotency/session cookie contract decision), `A10`,
  `SP-09` (`httpSecurity.ts` still trusts proxies; Dockerfile defaults
  `TRUST_PROXY=1`), `SP-12` (WS upgrade rate-limit/caps), `SP-13` (legacy cookie
  static non-expiring format), `SP-01`/`SP-04`/`SP-05`/`SP-06`/`SP-07`/`SP-08`
  (policy/human gates), backend dead exports (`DC-BE-EVAL-01`, `DC-BE-UTILS-01`,
  `DC-BE-SRV-01` remaining 4; preserve `WalkieStore.deleteRoom` used by
  `walkieBridge.ts`).
- **CI/release/config:** `SUP-01`, `SUP-02`, `SUP-06`, `SUP-08` (`git add -A`),
  `SUP-09` (tag-vs-version guard), `REL-01` app `#if DEBUG` gating + backend
  `Dockerfile` `DISABLE_CLIENT_DEV_CONFIG=1`, `CMP-02` warnings-as-errors,
  `SIG-02` (missing `PrivacyInfo.xcprivacy`), `SIG-03` (missing
  `ITSAppUsesNonExemptEncryption`), `BLD-01` target/min-OS constants duplication.
  `SUP-04`/`SUP-05` action/tool pinning and `SIG-01`/`SIG-04`/`REL-03` remain
  human/external-gated.
- **Dead-code sweep:** `DC-APP-01` symbols still present (`SendablePeerIDBox`
  and `peerBox` in `NearbyWalkieDiscovery.swift:242,287`; `stopSessionImmediately`
  in `QRScannerSheet.swift:379`; `reduceMotion` in `CenterControlSpineView.swift:15`);
  `DC-CORE-01` still present (`KhuuContrast.passesAA`, `KhuuModels.thaiParticle`,
  `LiveTurnBuffer.pruneStaleTurns` wrapper, `SonioxDuplexLogic.utf16Count`, 8
  `ManualTurnResilience` constants). `BUG-009`≡`CR-03` and rejections
  (`SUI M4/M7`, `DC-REJ-*`, `WLK-24`, `F2F-06`, unreachable `C-04`, `SP-11`
  residual under `CML-05`) remain rejected/duplicate.
- **Recovery overlap notes:** `W2-IOS-RECOVERY` is a broad cross-owner bundle;
  split by file owner (B/C/G) before launch. `V01`–`V20` clusters C1–C6 are
  mutually disjoint **after** earlier file owners land; Wave 1/2 ordering below
  assigns config/manifest/privacy work to Wave 3 so Wave 2 Track G can edit UI
  without `project.yml`/`Info.plist` conflicts. `W2-BACKEND-RESILIENCE` requires
  human contract decisions for `A02` idempotency/session-cookie format; launch
  safe portions (`A10`, `SP-12`, rate-limit only) and leave policy-gated parts.

#### 0.6.3 Track-relevant backlog hints (concise)

- **Track A (KhuuCore correctness):** `BUG-002`/`BUG-003` (`LiveTurnBuffer`),
  `BUG-007`/`BUG-008`/`BUG-009`≡`CR-03`/`BUG-010`, `CR-02`/`CR-04`, `DC-CORE-01`
  dead-symbol cleanup + enabled regression tests.
- **Track B (audio/session):** Wave 1 `C01`–`C11`, `CML-01/02/04/06/07/11/12/14–16/18/19`
  in audio components/session stores; `C03`/`CML-05` permission/PTT recovery;
  `C04` audio engine failure; `C05` room-switch guard; `C08` stop/restart race;
  `C09` replay/Listen reentrancy; `C10` fix-save races; `C11` persistence
  recovery; Wave 2 session/audio portion of `C12`–`C27`/`CML-20`–`C31`.
- **Track C (transport/network/offline/Walkie):** `C02`/`CML-08` WS handshake
  dead-end & stale-generation callbacks; `A07` live `sessionInit` ack;
  `A08` Walkie connect validation/presence wait; `CML-01` 60 s cap upload task;
  offline `OfflineTranslationService` resilience/check-meaning/replay recovery;
  `NetworkMonitor` path; `A01` API timeout alignment in `KhuuAPIClient.swift`
  (or serialized with Wave 2 if kept separate); new
  `KhuuTests/OfflineTranslationServiceTests.swift` if needed.
- **Track D (backend resilience/security):** `A02` (human contract),
  `A03`/`A04`/`A05`/`A09`/`A10` backend halves, `SP-09` server IP/proxy default
  (Dockerfile in Track E), `SP-12` WS upgrade limits/caps, `SP-13` cookie/session
  rate limit & expiry format (human decision on format), legacy Walkie token
  handling (`httpSecurity.ts`/`walkieBridge.ts`/`walkieStore.ts`), preserve
  frozen fixtures and `pushEnabled: false`.
- **Track E (release/CI/tooling):** `SUP-01`/`SUP-02` dispatch/tag publish
  hardening, `SUP-06` backend-image dispatch/tag guard, `SUP-08` explicit
  release script staging allowlist, `SUP-09` tag-vs-`project.yml` guard,
  `REL-01` backend Dockerfile `DISABLE_CLIENT_DEV_CONFIG=1`, `SP-09` Dockerfile
  `TRUST_PROXY=0` default while keeping k8s config intact, `SUP-04`/`SUP-05`
  human/external pinning notes. Config manifests (`project.yml`, plists,
  PrivacyInfo, entitlements) are serialized into Wave 3, not edited here.
- **Track F (capability-gated notifications, Wave 2):** reintroduce a new
  notification capability per swarm mission (capability-gated/default-off,
  no legacy Web Push/VAPID restoration), preserve frozen v1 fixtures
  (`http_walkie_room.json` `pushEnabled: false`), add backend tests and
  iOS notification integration surface; APNs/background Walkie architecture
  (`CML-32`) remains human-gated. Binary/capability toggle wiring is integrated
  in Wave 3.
- **Track G (UI/a11y/l10n + recovery UX, Wave 2):** `V01`–`V20`, `SUI SP-06`,
  `SUI SP-08`, `SUI SP-09`, view-layer portions of `C12`–`C27`/`A03`–`A09`
  (error/toast/offline/accessibility recovery UX), retarget V17 off deleted
  NowPlaying files to current CarPlay/LiveActivity/widget/shared files.
  `AUD-03`, typed-error/localization architecture (`PRT-*`, `AUD-08`–`AUD-10`,
  `DS-09`, `GAT-13/27`) remain human/architecture-gated and excluded.
- **Track H (dead-code/tests/contracts, Wave 2):** `DC-CORE-01` remaining core
  dead symbols, `DC-BE-EVAL-01`/`DC-BE-UTILS-01`/`DC-BE-SRV-01` (keep
  `WalkieStore.deleteRoom`), `DC-APP-01` non-view-overlap or coordinate with G,
  `A11`/`A12` contract checker/fixture gap residue if approved (fixtures frozen
  otherwise), `DC-BE-DEPS-01` already closed. Keep regression coverage enabled.

### 0.7 Adjusted Target Paths for Tracks A–H (Exact Current Filenames)

| Area | Current `main` paths |
|---|---|
| **Backend server** | `backend/server.ts`; `backend/server/{apiRoutes,httpSecurity,liveBridge,liveBridgeTypes,unifiedLiveBridge,walkieBridge,walkieStore,translationService,geminiClient,geminiLiveDuplexBridge,geminiLiveNativeBridge,geminiLiveTranslateBridge,geminiTranscribeSttSession,anthropicClient,openrouterClient,liveOutputGate,liveSttSession,sonioxSttSession,sonioxTtsClient,sonioxVoiceCloneClient}.ts` + co-located `*.test.ts`; `backend/server/liveTranslators/{geminiLiveSlotTranslator,liveTurnPrompts,llmTurnTranslator,sonioxDirectTurnTranslator}.ts` + tests. `backend/server/pushService.ts` is **absent** (deleted Wave 2C). |
| **Backend shared** | `backend/server/shared/types/{translator,walkie}.ts`; `backend/server/shared/utils/{audioCodec,audioPlaybackLogic,confidenceCalibration,devSettings,gatheringLogic,geminiLiveDuplexLogic,geminiLiveNativeLogic,geminiLiveTranslateLogic,liveModels,liveProtocolLogic,liveSttModels,liveTranscriptLogic,requestResilience,sonioxDuplexLogic,sonioxFastLiveLogic,sonioxLiveLogic,speakerMemoryLogic,translationGuardrail,translationLogic,translationPrompts,walkieLogic}.ts` + matching tests (`translationGuardrail.adversarial.test.ts` included). No `backend/src/**`. |
| **Backend package/evals/k8s/CI** | `backend/package.json`, `backend/package-lock.json`, `backend/tsconfig.json`, `backend/eslint.config.js`, `backend/.oxlintrc.json`, `backend/Makefile`, `backend/Dockerfile`, `backend/.dockerignore`, `backend/.env.example`; `backend/evals/{run,validate}.ts`, `backend/evals/lib/**`; `backend/scripts/ci/{check_contracts.py,test_contracts.py,smoke_container.sh}`; `backend/infra/k8s/{00-namespace,01-ddns,02-storage,03-backend,04-ingress}.yaml`, `secret.example.yaml`, `README.md`. |
| **Audio** | `Khuu/Audio/{LiveAudioEngine,AudioRouteController,AudioSessionCoordinator,AudioCapturePipeline,AudioPlaybackPipeline,AudioTelemetryPublisher,AmbientSoundAnalyzer,AudioBufferTransferBox,CarPlaySurfaceSnapshot,CarPlayWidgetSyncController,LiveActivityController,ObjCExceptionBridge}.swift`, `Khuu/Audio/KhuuObjCExceptionCatcher.{h,m}`. No `NowPlaying*` files. |
| **Session** | `Khuu/Features/Session/{ConversationViewModel,SessionConnectionStore,TranscriptStageStore,AudioMeterStore,SurfaceSyncCoordinator,TurnTextFormatting}.swift`; `Khuu/Features/FaceToFace/AudioMeterLeaves.swift`. |
| **Walkie** | `Khuu/Features/Walkie/{WalkieViewModel,WalkieRoomStore,WalkieVoiceStore,WalkieShareSheet,WalkiePairingView,QRScannerSheet,NearbyWalkieDiscovery,WalkieRoomView,WalkieComposerDockView,WalkieMessageFeedView}.swift`. |
| **Offline/transport/network** | `Khuu/Protocol/{OfflineTranslationService,LiveWebSocketClient,WalkieWebSocketClient,KhuuAPIClient}.swift`; `Khuu/App/NetworkMonitor.swift`. |
| **KhuuCore** | `Packages/KhuuCore/Package.swift`; `Packages/KhuuCore/Sources/KhuuCore/Core/{WebSocketReconnectPolicy,LiveWireFrames,PCMCodec,LiveTurnBuffer,KhuuModels,KhuuContrast,KhuuStateLock,KhuuTiming,AdaptiveEchoShield,LiveSpeechGate,TranslationGuardrail,UncertainTextSegmenter,LiveTurnLanguageResolver,KhuuURLBuilder}.swift`; `Packages/KhuuCore/Sources/KhuuCore/Reducers/{ManualHandshakeBuffer,LiveStreamWatchdog,LiveAudioMeter,LivePlaybackProgressTracker,TurnSignatureRegistry}.swift`; `Packages/KhuuCore/Sources/KhuuCore/Walkie/{ManualTurnResilience,WalkieLogic,WalkieMessageStore}.swift`; `Packages/KhuuCore/Sources/KhuuCore/Live/{LiveSessionLifecycleReducer,LiveTranscriptLogic,SonioxDuplexLogic,SonioxLiveTurnAssembler}.swift`; `Packages/KhuuCore/Sources/KhuuCore/Gathering/{GatheringSpeakerRegistry,SpeakerMemoryLogic}.swift`; `Packages/KhuuCore/Tests/KhuuCoreTests/**`. |
| **Project/config/CI/release** | `project.yml`; `Khuu/App/Info.plist`; `Khuu/App/Khuu.entitlements`; `KhuuWidgets/KhuuWidgets.entitlements`; `KhuuWidgets/Info.plist`; (new, absent: `Khuu/PrivacyInfo.xcprivacy`, `KhuuWidgets/PrivacyInfo.xcprivacy` / resource path); `.github/workflows/{ios-ci,ci,backend-image}.yml`; `.agents/skills/build-and-download-ipa/{SKILL.md,scripts/build_and_download_ipa.sh}`; `scripts/linux/{install_local_ipa,bootstrap_sidestore,check_ios_host}.sh`, `scripts/linux/SIDELOADING.md`; `scripts/ci/{check_contracts,test_contracts,generate_source_json,test_generate_source_json}.py`; `Makefile`; `contracts/fixtures/v1/*.json` (9 frozen fixtures). |
| **UI/shared/widgets** | `Khuu/App/KhuuApp.swift`, `KhuuAppIntents.swift`, `KhuuAppDelegate.swift`; `Khuu/Features/FaceToFace/**`; `Khuu/Features/Gathering/**`; `Khuu/Features/Settings/**`; `Khuu/DesignSystem/**` including `Copy/{PaneCopy,WalkieCopy,SpineCopy}.swift`; `Khuu/Shared/{KhuuLiveActivityAttributes,KhuuSharedWidgetState}.swift`; `Khuu/CarPlay/{KhuuCarPlayAppBridge,KhuuCarPlayContentBuilder,KhuuCarPlaySceneDelegate,KhuuCarPlayTemplateBuilder}.swift`; `KhuuWidgets/{KhuuWidgetsBundle,KhuuLiveActivityWidget,KhuuCarPlayLiveWidget}.swift`; `Khuu/Resources/{Pane,Walkie,Spine}.xcstrings`. |
| **Tests** | `KhuuTests/{AdaptiveEchoShieldTests,APIAndStreamChaosTests,AudioEngineOwnershipLifecycleTests,CarPlaySupportTests,ContractFixtureDecodingTests,ConversationViewModelTests,DefensiveParsingAndStorageTests,HardeningBatch6Tests,KhuuAPIClientAndURLBuilderTests,LiveSpeechGateTests,LiveWireFramesTests,NativeAudioUpgradeTests,ObjCExceptionCatcherTests,PCMCodecAndTurnBufferTests,TranslationGuardrailTests,UIPolishTests,UncertainTextTests,WalkieViewModelTests,WebSocketLifecycleTests}.swift`; `OfflineTranslationServiceTests.swift` absent (new file if needed). |

### 0.8 Planned Disjoint Write Scopes — Wave 1 (Tracks A–E, parallel)

Rules: no two tracks edit the same file; frozen `contracts/fixtures/v1/`
untouched; no track edits `project.yml`, `Info.plist`, entitlements,
`PrivacyInfo.xcprivacy`, root docs, or existing ledgers (Wave 3 owns
serialized manifest/privacy work; future waves append to this ledger).

| Track | Theme / backlog focus | Exclusive write scope (current paths) | Verification |
|---|---|---|---|
| **A** | KhuuCore correctness & fuzz regressions — `BUG-002/003`, `BUG-007`–`BUG-010`, `CR-02/04`, `DC-CORE-01` safe core symbols | `Packages/KhuuCore/Sources/KhuuCore/**` (especially `Core/LiveTurnBuffer.swift`, `Walkie/{WalkieLogic,WalkieMessageStore,ManualTurnResilience}.swift`, `Core/PCMCodec.swift`, `Core/{KhuuContrast,KhuuModels,LiveWireFrames,WebSocketReconnectPolicy}.swift`, `Reducers/{ManualHandshakeBuffer,LiveStreamWatchdog}.swift`, `Live/SonioxDuplexLogic.swift`); `Packages/KhuuCore/Tests/KhuuCoreTests/**`; `Packages/KhuuCore/Package.swift` only if required | `swift test --package-path Packages/KhuuCore`; enabled BUG regressions; `make swift-parse` |
| **B** | Audio/session lifecycle & recovery (Wave 1 + safe W2 session/audio portions) — `C01`–`C11` app/audio/session items, `CML-01/02/04/06/07/11/12/14–16/18/19`, permission/PTT/route/persistence recovery | `Khuu/Audio/**`; `Khuu/Features/Session/**`; `Khuu/Storage/**`; `Khuu/Features/FaceToFace/**`; `Khuu/Features/Gathering/**`; `Khuu/App/{AppContainer,KhuuApp}.swift`; `KhuuTests/{AudioEngineOwnershipLifecycleTests,ConversationViewModelTests,DefensiveParsingAndStorageTests,UIPolishTests}.swift` + new owned test files | `swiftc -parse` / `make swift-parse`; KhuuCore tests; note `KhuuTests` run requires remote macOS CI |
| **C** | Transport, offline, network & Walkie store recovery — `C02`/`CML-08`, `A01` (client budgets), `A07`, `A08`, `CML-01` upload cap, offline service/replay recovery, Walkie recovery slices of `C12`–`C27` | `Khuu/Protocol/**` (`LiveWebSocketClient`, `WalkieWebSocketClient`, `OfflineTranslationService`, `KhuuAPIClient`); `Khuu/App/NetworkMonitor.swift`; `Khuu/Features/Walkie/{WalkieViewModel,WalkieRoomStore,WalkieVoiceStore}.swift`; `Khuu/Features/Settings/ServerConnectionSheet.swift`; `KhuuTests/{WebSocketLifecycleTests,WalkieViewModelTests,NativeAudioUpgradeTests,HardeningBatch6Tests,LiveWireFramesTests,KhuuAPIClientAndURLBuilderTests,APIAndStreamChaosTests}.swift`; new `KhuuTests/OfflineTranslationServiceTests.swift` | `swiftc -parse` / `make swift-parse`; KhuuCore tests; contract checks; remote macOS CI required for KhuuTests |
| **D** | Backend resilience/security — `A02` safe/contract-gated parts, `A03`–`A05`/`A09`/`A10` backend portions, `SP-09` server logic, `SP-12`, `SP-13` rate-limit portion, legacy Walkie token/session handling, backend dead exports if coordinated? (backend dead exports assigned to H; do not overlap) | `backend/server.ts`; `backend/server/**` (including `server/shared/**` and co-located tests); `backend/evals/**` only if needed for `A10`/shared consumer; **not** `backend/package*.json`, `Dockerfile`, `backend/scripts/ci/**`, `backend/infra/k8s/**`, `contracts/fixtures/v1/**` | `cd backend && npm run lint && npm test`; `python3 backend/scripts/ci/check_contracts.py`; keep `pushEnabled:false` and fixtures frozen |
| **E** | Release engineering, CI, backend image & tooling — `SUP-01/02/06/08/09`, `REL-01` backend Dockerfile, `SP-09` Dockerfile default, `SUP-04/05` notes | `.github/workflows/{ios-ci,backend-image,ci}.yml`; `.agents/skills/build-and-download-ipa/**`; `scripts/linux/**`; `backend/Dockerfile`; `backend/.dockerignore`; `backend/infra/k8s/**`; `backend/package.json`, `backend/package-lock.json` (version sync/dep manifest only if required), `backend/tsconfig.json`, `backend/eslint.config.js`, `backend/.oxlintrc.json`, `backend/Makefile`, `backend/scripts/ci/**`, `Makefile`, `scripts/ci/**` (no frozen fixture changes) | YAML parse; `bash -n`; shell script tests; `python3 -m unittest discover -s backend/scripts/ci -p "test_*.py" -v`; `python3 -m unittest discover -s scripts/ci -p "test_*.py" -v`; `make preflight`; Docker smoke optional |

Cross-wave note: Wave 2 starts only after Wave 1 Track changes are merged into
the swarm integration branch (so F–H can edit shared files sequentially without
Wave 1 conflicts). Wave 2 F–H write scopes are mutually disjoint:

| Track | Theme / backlog focus | Exclusive write scope | Notes |
|---|---|---|---|
| **F** | Capability-gated notification service (new mission; default-off) — replace old Web Push capability via new service, preserve v1 fixture semantics (`pushEnabled:false`), add backend tests + iOS notification surface; `CML-32`/APNs background architecture stays human-gated | new backend notification module(s) under `backend/server/` + minimal hooks in `backend/server/{apiRoutes,walkieBridge,walkieStore}.ts` + co-located tests; new `Khuu/Notifications/**` (or equivalent new dir); `Khuu/App/KhuuAppDelegate.swift`; new notification tests only | No legacy Web Push/VAPID restore; no edits to G-owned views/strings or H-owned dead-code files; no `project.yml`/plist/entitlement edits (Wave 3 toggle wiring) |
| **G** | UI accessibility, localization & recovery UX — `V01`–`V20`, `SUI SP-06/08/09`, view-layer recovery UX from `C12`–`C27`/`A03`–`A09`; retarget V17 off deleted NowPlaying files | `Khuu/Features/FaceToFace/**`; `Khuu/Features/Gathering/**`; `Khuu/Features/Settings/**`; `Khuu/Features/Walkie/{WalkieRoomView,WalkieComposerDockView,WalkieMessageFeedView,WalkiePairingView,WalkieShareSheet,QRScannerSheet,NearbyWalkieDiscovery}.swift`; `Khuu/DesignSystem/**`; `Khuu/App/{KhuuApp,KhuuAppIntents}.swift`; `Khuu/Shared/**` (UI/ContentState/copy only); `Khuu/CarPlay/**`; `KhuuWidgets/**`; `Khuu/Resources/{Pane,Walkie,Spine}.xcstrings` + new copy Swift/catalog files; UI tests (`UIPolishTests`, `CarPlaySupportTests`, new copy tests) | Must not edit stores (`Khuu/Features/Session/**`, `Khuu/Features/Walkie/{WalkieRoomStore,WalkieVoiceStore,WalkieViewModel}.swift`), `Khuu/Audio/**`, `Khuu/Protocol/**`, or KhuuCore; no `project.yml`/`Info.plist`/`PrivacyInfo`/entitlements edits (Wave 3); new resources under `Khuu/` auto-discovered by XcodeGen, but `.lproj/InfoPlist.strings` require Wave 3 manifest integration |
| **H** | Dead-code/dependency & contract-test sweep — `DC-CORE-01` remaining core symbols, `DC-BE-EVAL-01`/`UTILS-01`/`SRV-01` (preserve `WalkieStore.deleteRoom`), `A11`/`A12` checker gaps if fixture contract allows, non-G-overlap `DC-APP-01` | `Packages/KhuuCore/Sources/KhuuCore/{Core/KhuuContrast.swift,Core/KhuuModels.swift,Live/SonioxDuplexLogic.swift,Walkie/ManualTurnResilience.swift}` + KhuuCore dead-code tests; `backend/evals/lib/**`; `backend/server/{geminiClient,geminiLiveTranslateBridge}.ts` (plus their co-located tests); `scripts/ci/**`, `backend/scripts/ci/**`, `contracts/fixtures/v1/**` only for approved contract-gap fixes; `KhuuTests/{ContractFixtureDecodingTests,LiveWireFramesTests}.swift` | Avoid all F-owned notification files and G-owned views/strings; preserve frozen fixtures unless human/contract approval; keep `WalkieStore.deleteRoom`; no npm registry/lockfile changes (E/human-gated) |

### 0.9 Wave 3 — Serialized Integration & Verification Plan

1. **Merge/integrate Wave 1 (A–E) then Wave 2 (F–H)** in ownership order with
   `--no-ff` merges into the swarm integration branch; keep branches/worktrees
   isolated, never stash, and append track results to this ledger as they land.
2. **Platform manifest/config integration (serialized):** update `project.yml`,
   `Khuu/App/Info.plist`, `KhuuWidgets/Info.plist` if needed,
   `Khuu/App/Khuu.entitlements`, `KhuuWidgets/KhuuWidgets.entitlements`, and add
   `PrivacyInfo.xcprivacy` (app/widget as required). Respect the existing
   contract constraints: `Khuu.entitlements` currently allows only the CarPlay
   key, widget entitlements must stay empty for Free Apple ID/SideStore unless a
   human-approved policy/contract change says otherwise. `SIG-02` collected-data
   declarations and `SIG-03` `ITSAppUsesNonExemptEncryption` require explicit
   human compliance answers; `SIG-04` CarPlay entitlement/iOS 26.4-vs-26.2 policy
   and `REL-03` ATS/LAN cleartext policy remain human-gated. Update contract
   checkers/tests if new plist/privacy/lproj resources are added.
3. **Binary/capability toggle wiring:** wire Track F's capability-gated
   notification service and Wave 1/2 binary toggle surfaces into app/server
   composition with default-safe/off behavior; wire app `#if DEBUG` dev-settings
   gating (`REL-01` app subset) without leaking runtime overrides in Release;
   confirm `DISABLE_CLIENT_DEV_CONFIG=1` / `TRUST_PROXY` defaults match deployment
   manifests (k8s config intact) and no frozen v1 fixture regressions.
4. **Graceful App Group fallbacks:** verify `Khuu/Shared/KhuuSharedWidgetState.swift`
   candidate resolution (`ALTAppGroups`, `group.<hostBundleID>`, default
   `group.ee.personal.khuu`) and Keychain shared-access fallback behave
   gracefully under empty app/widget entitlements; add/adjust tests where
   runnable and note macOS/device-only validation honestly.
5. **Full verification:**
   - `swift test --package-path Packages/KhuuCore`
   - `cd backend && npm run lint && npm test`
   - `python3 scripts/ci/check_contracts.py`, root + backend Python unittest
     suites, `python3 backend/scripts/ci/check_contracts.py`
   - `make swift-parse`, `make preflight`, `git diff --check`
   - confirm `git diff <base> -- contracts/fixtures/v1` is empty unless approved
   - optional Docker container smoke: `bash backend/scripts/ci/smoke_container.sh <tag>`
   - remote macOS CI via `gh workflow run ios-ci.yml -R dotSML/thaitalk_ios --ref main -f publish_release=false`
     (or release helper `.agents/skills/build-and-download-ipa/scripts/build_and_download_ipa.sh`):
     wait for both `verify-linux` and `Build & Unsigned IPA (macos-26 / Xcode 26)`
     jobs, verify `KhuuTests` on iOS 26.2+ Simulator, unsigned archive/widget/fonts/
     lproj/version parity; if release path, download and SHA-256 verify
     `dist/Khuu.ipa`. Record exact run ID/SHAs in this ledger; do not fabricate
     local macOS/Xcode results.
6. **Backlog/docs closeout:** update `PRIORITIZED_BACKLOG.md` against live
   `main` state (mark closures with current paths/SHAs, remove stale PWA/parity/
   Web Push references, add Track F notification capability notes, preserve
   rejected/human-gated items) and append the final Wave 3 summary + wave/track
   SHA map below in this ledger; keep all provenance/SHAs recorded.

### 0.10 Wave 0 Change Inventory & Guardrails

- New files only (3):
  - `WRAPUP_REPORT.md` — imported verbatim from `integration/final` (85 lines, 12,446 bytes, SHA-256 `a390a179…7c801`).
  - `PRIORITIZED_BACKLOG.md` — imported verbatim from `integration/final` (134 lines, 26,497 bytes, SHA-256 `065f0703…5cd96f`).
  - `audits/PARALLEL_SWARM_LEDGER.md` — this append-friendly ledger.
- No edits to production source/tests/config/scripts or existing
  `audits/POST_PWA_REFACTOR_LEDGER.md`, `audits/HARVEST_REPORT.md`,
  `backend/AUDIT_REPORT.md`.
- Wave 0 commit subject: `chore(swarm): reconcile live state and seed parallel swarm ledger`
  (single atomic commit; commit SHA recorded in handoff/final ledger SHA map
  because a commit cannot contain its own SHA).

---

## Wave 1 — Upstream Deadlines, Recovery, Offline Speech, Compliance & Accessibility (Parallel Tracks A–E)

Tracks A–E ran concurrently in isolated git worktrees based on Wave 0
(`4eec5d4`) and were cherry-picked onto `main` sequentially (disjoint write
scopes, zero conflicts). Final `main` SHAs below; worktree SHAs recorded per
track.

### Track A — Soniox Jan 15, 2027 Auth Migration & Native Stream Recovery

- **Main commit:** `e23291c` (`feat(track-a): migrate Soniox auth handshake and stream recovery`; worktree `swarm/wave1-a` @ `bfebddf`).
- Files: `backend/server/sonioxSttSession.ts` (+tests),
  `backend/server/sonioxTtsClient.ts`, `backend/server/sonioxVoiceCloneClient.test.ts`
  (2,178 insertions / 132 deletions incl. tests). `sonioxDirectTurnTranslator.ts`
  and shared `sonioxLiveLogic.ts` had no WS transport/auth changes needed.
- **Auth:** all outbound Soniox STT/TTS/voice-clone WS handshakes use only
  `Authorization: Bearer <key>`; defensive sanitization strips
  `api_key`/`apiKey`/authorization from start/config/reconnect JSON frames; no
  `api_key` emitted by STT/TTS/clone test fakes.
- **Reconnect:** tracks inbound `reconnect_token`, validated `reconnect_url`
  (ws/wss + allowlisted origin; rejects unsafe/cross-origin URLs before header
  send), `seq`/`last_seq`, `reconnected.last_request`, outbound message
  numbering/bounded buffer (512 frames / 2 MiB). Transient drops/recycles send
  `{type:'reconnect', reconnect_token, last_seq}` then replay only frames after
  `last_request` in order; adopts rotated token, suppresses duplicate inbound
  `seq` tokens, preserves active turns; falls back to fresh start on rejection,
  timeout, incomplete replay, invalid URL, or changed config; fresh streams/close
  clear recovery state. Abandoned STT sockets close with code `4000`.
- **Teardown:** STT/TTS close drains graceful path: empty **text** WS frame
  `ws.send('')` (never binary), forward final responses until `finished`, then
  close 1000; bounded timeout falls back to quiet terminate; TTS queues cancel
  frames before graceful close. Abrupt stall/error paths keep terminate semantics.
- **Tests/verification:** `npm ci`; `npx tsc --noEmit`; `npm run lint`; targeted
  `sonioxSttSession.test.ts` + `sonioxVoiceCloneClient.test.ts` 18/18; full
  `npm test` 442 server + 50 eval PASS; root + backend contract checks PASS;
  `git diff --check` clean.
- **Residual:** unrecoverable reconnect falls back to fresh start flushing
  pre-drop provisional state; buffer overflow beyond 512 frames/2 MiB forces
  fresh fallback; TTS completion behavior unchanged for existing contracts.

### Track B — Deferred "W2" iOS Connection-Loss & Session Recovery

- **Main commit:** `af7f7ae` (`feat(track-b): harden iOS websocket reconnect and session recovery`; worktree `swarm/wave1-b` @ `c0b4d73`).
- Files: `Khuu/Protocol/{LiveWebSocketClient,WalkieWebSocketClient}.swift`, `Khuu/App/NetworkMonitor.swift`, KhuuCore `WebSocketReconnectPolicy.swift`, `ManualHandshakeBuffer.swift`, `LiveStreamWatchdog.swift`, `ManualTurnResilience.swift`, `KhuuTests/{WebSocketLifecycleTests,APIAndStreamChaosTests}.swift` (9 files, +2,405/−221).
- **Policy/recovery:** bounded connect (15 s) and handshake (12 s) deadlines,
  offline vs degraded classification, jittered backoff, 0.75 s network-transition
  cooldown, stable-window budget reset, terminal `.degraded`/`.offline` transitions
  with `shouldClearTransientState`; additive `WebSocketRecoveryPhase`/
  `WebSocketRecoverySnapshot` + default protocol-extension implementations preserve
  existing app fake conformances. Stale-generation/session callbacks guarded;
  malformed frames rejected before liveness/pong updates; foreground NetworkMonitor
  re-emits one interface change after suspension for half-open sockets.
- **Buffering/dedupe:** Live client bounded outbound ring: **512 frames / 512,000 payload bytes / 10,000 ms PCM**; oldest audio evicted first, manual turn boundaries (`activityStart`/`activityEnd`/`audioStreamEnd`) preserved FIFO to hard cap; in-flight frames requeued ahead of pending, flushed after `sessionInit`; health/drop counters via `outboundBufferHealth()`. `TurnReplayGuard` dedupes non-empty committed `turnComplete` by `turnSeq`/`segmentId`/turnId+signature, preserves repeated empty control completions, resets on new socket/session/connect/disconnect/config/sample-rate reconnect. `ManualHandshakeBuffer` caps preserved with added health/drop/malformed counters. `LiveStreamWatchdog.evaluateSocketLiveness(...)` handles half-open/captive/dead sockets; `ManualTurnResilience` adds reusable PCM16/base64 size/duration bounds.
- **Tests/verification:** deterministic tests cover flapping/cooldown, stable-window
  reset/exhaustion, connect/handshake timeouts, degraded/offline, malformed frames,
  ring overflow/requeue/boundary preservation, replay dedupe/reset, half-open
  liveness, spinner-clear snapshots. `swift test --package-path Packages/KhuuCore`
  221 tests/29 suites PASS; `make swift-parse` + direct `swiftc -parse` PASS;
  `git diff --check` PASS; local Swift 6 strict stub harness compiled changed
  clients/tests and 17 tests passed. Full iOS compile pending remote CI.
- **Wave 3 out-of-scope hooks:** wire `onRecoveryStateChange` into
  `SessionConnectionStore`/`ConversationViewModel` and
  `WalkieRoomStore`/`WalkieViewModel` to clear wedged connecting/joining/finishing
  spinners on terminal snapshots; call `streamWatchdog.evaluateSocketLiveness(...)`
  in 500 ms tick (valid inbound timestamp incl. pongs) and trigger
  `ws.forceReconnect(reason: .watchdog)`; optionally render degraded/offline banner
  from recovery snapshot.

### Track C — iOS 26/27 On-Device `SpeechAnalyzer` + `TranslationSession` Pipeline

- **Main commit:** `7a36c2a` (`feat(track-c): add iOS 26 SpeechAnalyzer offline transcription path`; worktree `swarm/wave1-c` @ `12efd35`).
- Files: `Khuu/Protocol/OfflineTranslationService.swift` (+1,184/−87 → 2,056 lines) and new `KhuuTests/OfflineTranslationServiceTests.swift` (+648, 28 tests).
- **Implementation:** `#if canImport(Speech)` + `if #available(iOS 26.0, *)` path
  builds `SpeechAnalyzer` with `SpeechDetector()` + `SpeechTranscriber` modules,
  feeds `AsyncStream<AnalyzerInput>`, consumes `transcriber.results` (no
  `SFSpeechRecognizer` ~1-min limit). Added pure seams
  `OfflineSpeechFrameworkProbe`, `resolveSpeechPreflight(capabilities:)`,
  `OfflineSpeechLocaleCapabilities`, `OfflineSpeechPreflightResult`,
  `OfflineSpeechPreparationResult`. Preflight covers `en-US`/`et-EE`/`th-TH`:
  `SpeechTranscriber.isAvailable`, locale resolution, `AssetInventory.status`,
  per-locale on-device `SFSpeechRecognizer`; Estonian translation pair remains
  unsupported (`supportsPair` unchanged) while speech availability is reported.
  Fallback chain: `SpeechAnalyzer` → on-device `SFSpeechRecognizer`
  (`requiresOnDeviceRecognition = true`) → descriptive unavailable error;
  text-only `TranslationSession` untouched. `prepareOfflineSpeechAssets`
  performs bounded `AssetInventory.assetInstallationRequest`/`downloadAndInstall`
  with KVO progress + timeout; `prepareOfflineLanguagePack` remains EN↔TH and
  does not fail translation readiness on speech asset errors. `ActiveSpeechSessionRegistry`/
  `OfflineSpeechCancellationBox` + bounded waits cancel analyzer/result tasks on
  `cancelPendingWork()`. Doc comments note `NSSpeechRecognitionUsageDescription`
  (already in Info.plist).
- **Tests/verification:** `swiftc -parse` both files PASS; `make swift-parse` PASS;
  `swift test --package-path Packages/KhuuCore` 221/29 PASS; caller grep confirmed
  all existing public APIs/signatures compatible; `git diff --check` clean.
  Simulator tests avoid real frameworks/network via probe injection.
- **Residual/iOS compile caveats:** Linux cannot type-check real iOS 26.2 SDK
  declarations/strict concurrency for `SpeechAnalyzer` actor methods
  (`start(inputSequence:)`, `finalizeAndFinishThroughEndOfInput()`,
  `cancelAndFinishNow()`, `bestAvailableAudioFormat(compatibleWith:)`),
  `SpeechTranscriber.isAvailable`/`supportedLocale(equivalentTo:)`/init,
  `SpeechDetector()`, `[any SpeechModule]`, `AssetInventory.status(forModules:)`,
  `assetInstallationRequest(supporting:)`, `AssetInstallationRequest.progress`
  KVO + `downloadAndInstall()`, `Locale.identifier(.bcp47)`. Remote macOS CI must
  validate and may require minor strict-concurrency fixes.

### Track D — Privacy Manifests (`PrivacyInfo.xcprivacy`) & Sideload-Safe Entitlements

- **Main commit:** `7299c65` (`feat(track-d): add privacy manifests and sideload/signed entitlements`; worktree `swarm/wave1-d` @ `667241b`).
- Files (8): new `Khuu/App/PrivacyInfo.xcprivacy`, `KhuuWidgets/PrivacyInfo.xcprivacy`, `Khuu/App/Khuu.Sideload.entitlements`; updated `Khuu/App/Khuu.entitlements`, `KhuuWidgets/KhuuWidgets.entitlements`, `.github/workflows/ios-ci.yml`, `.agents/skills/build-and-download-ipa/scripts/build_and_download_ipa.sh`, `SKILL.md`.
- **Required-reason audit:** `NSPrivacyAccessedAPICategoryUserDefaults` `CA92.1`
  (`UserDefaults.standard` only in `AppOrientationPolicy.swift`, `LocalPersistence.swift`;
  no suiteName); `SystemBootTime` `35F9.1` (`ProcessInfo.systemUptime` across
  audio/session/CarPlay/LiveActivity/WS/widget sync + `KhuuTiming.swift`);
  `FileTimestamp` `C617.1` (`contentModificationDateKey` in `LocalPersistence.swift`
  quarantine). No disk-space/active-keyboard APIs found (not declared). Widget
  manifest has empty arrays (no direct calls). Both `NSPrivacyTracking=false`,
  empty domains. App conservative collected data: `AudioData`, `OtherUserContent`,
  `EmailsOrTextMessages`, `Name`, `DeviceID` (linked, non-tracking, AppFunctionality);
  human compliance review noted for retention/labeling/`DeviceID` vs `UserID`.
- **Entitlements:** signed `Khuu.entitlements` = App Groups
  `["group.ee.personal.khuu"]` + CarPlay voice conversation true; no `aps-environment`
  added because code has no remote push registration (`Activity.request(pushType: nil)`
  + local notifications only). `Khuu.Sideload.entitlements` = empty `<dict/>`
  (free-account/xtool/iloader/SideStore). `KhuuWidgets.entitlements` = signed App
  Group same ID; sideload CI overrides both targets via
  `CODE_SIGN_ENTITLEMENTS=Khuu/App/Khuu.Sideload.entitlements`.
- **CI/release profile:** `ios-ci.yml` workflow_dispatch `build_profile`
  `sideload|signed` (default `sideload`), resolved/validated app entitlements,
  job output `build_profile`, sideload test/archive override, signed uses
  project.yml target entitlements; both keep unsigned archive/packaging/fonts/
  version/IPA verification; added `plutil -lint` for all plists; dispatch
  `publish_release` default changed `true`→`false` (script still passes `true`
  for release mode; publish gating preserved). `build_and_download_ipa.sh` adds
  `--profile sideload|signed` (`KHUU_BUILD_PROFILE`, default `sideload`), validation,
  help/dry-run/dispatch forwarding + SKILL.md docs.
- **Verification:** Python plistlib/XML parse all 5 plist files + PrivacyInfo
  required keys/types/reasons PASS; YAML parse workflow/project PASS; `bash -n`
  workflow run blocks + script PASS; script help/invalid-profile/dry-run
  sideload+signed PASS; `git diff --check` clean. ShellCheck unavailable locally.
- **Expected Wave 3 coupling (currently failing contract checker):**
  `scripts/ci/check_contracts.py` + `test_contracts.py` still enforce
  CarPlay-only app entitlements and empty widget entitlements; Wave 3 must allow
  App Group `group.ee.personal.khuu` + CarPlay on signed app/widget, require empty
  sideload plist, validate PrivacyInfo manifests. `project.yml` must exclude
  `App/Khuu.Sideload.entitlements` from Khuu sources and register PrivacyInfo
  resources in app/widget targets; add sideload widget entitlement strategy or
  profile-aware widget override. `Khuu/App/Info.plist` lacks
  `ITSAppUsesNonExemptEncryption`. Update stale `scripts/linux/SIDELOADING.md`
  entitlement docs. Runtime App Group/Keychain fallback audit remains Wave 3.

### Track E — Thai Script Typography, Dynamic Type & VoiceOver Accessibility Sweep

- **Main commit:** `a50484e` (`feat(track-e): improve Thai typography and accessibility sweep`; worktree `swarm/wave1-e` @ `33ca985`).
- Files (23, +1,268/−154): `Khuu/DesignSystem/**` (including new `CopyLookup.swift`, `KhuuAccessibility.swift`), `Khuu/Features/FaceToFace/**`, `Khuu/Features/Gathering/**`, `KhuuTests/UIPolishTests.swift`, `Packages/KhuuCore/Tests/KhuuCoreTests/ColorContrastTests.swift`.
- **Typography/Dynamic Type:** `KhuuTypography` adds `baseLineSpacing`,
  trait-aware `scaledPointSize(...compatibleWith:)`/`lineSpacing(...)`,
  `diacriticSafeLineHeight` for Thai stacked marks; `thaiText`/`thaiTextIfNeeded`
  accept `relativeTo:` to scale with text style. `UncertainTextView` applies
  `.typesettingLanguage(.thai)` for Thai scalars. FaceToFace/Gathering/DesignSystem
  views cap Dynamic Type at `.accessibility2`, use `minHeight` for text controls,
  `fixedSize(vertical:)` on wrapping Thai text, `minimumScaleFactor` on constrained
  labels, adaptive empty-card height. `AudioBarsView` exposes testable
  `clampedLevel`/`shouldAnimate`; Reduce Motion respected in bars and turn/feed
  animations (`GatheringFeedView.scrollToBottom` double-guards).
- **Accessibility:** meaningful labels/values/hints/selected traits/custom
  `accessibilityAction(named:)` across `CenterControlSpineView` (live/mute/voice/
  walkie/gathering state + auto-live/swap/mute/clear container actions),
  `PartnerPaneView` (swap/flip, replay/slow, prev/next, mic toggle, dismiss health,
  clear), `PartnerTurnStageView` (replay/slow/fix), `PartnerBottomDockView`
  (bars/mic/cancel/interrupt/keyboard/composer), `PartnerStatusActionsView`
  (chips/turn position/profile/status), `GatheringFooterView`/`GatheringFeedView`/
  `GatheringScreen`/`GatheringSpeakerRail`/`PartnerProfileCardView`/`HealthBannerView`/
  `KhuuComponents`/`KhuuToast`. Destructive clear actions invoke existing
  confirmation flows. Public view initializers stay source-compatible (defaulted/
  trailing params).
- **Hardcoded strings:** resolved with localized lookup/fallbacks in
  `GatheringScreen`, `PartnerStatusActionsView`, `PartnerProfileCardView`,
  `KhuuToast`, `KhuuAlertBanner`; remaining literals are punctuation/data formatting.
  New catalog keys used with English fallback via
  `Bundle.localizedString(forKey:value:table:)` (existing catalog entries win) —
  Wave 3 must add translations to `Pane.xcstrings`/`Spine.xcstrings` for the
  `pane.a11y.*`, `pane.gathering.*`, and `spine.a11y.*` keys referenced in the
  allowed view/CopyLookup diff (grep `KhuuCopyLookup.value`/`localizedKey` keys).
- **Verification:** `swift test --package-path Packages/KhuuCore` **223 tests /
  29 suites** PASS (2 new contrast tests); `UIPolishTests` +5 tests for Dynamic
  Type Thai metrics/diacritic heights, bars Reduce Motion, accessibility copy/
  fallback, AX helpers, replay/stepper labels; `swiftc -parse` all changed files
  PASS; `make swift-parse` PASS; `git diff --check` clean. iOS/UIKit/`KhuuTests`
  compile pending remote macOS CI.
- **Wave 3 coupling:** add missing EN/ET/TH catalog entries (no forbidden
  Resources edits in track); verify generated/referenced keys; possibly
  `InfoPlist.strings` if needed.

---

## Wave 2 — Walkie Policy, Observability/Evals & Binary Transport (Parallel Tracks F–H)

Tracks F–H ran concurrently in isolated git worktrees based on Wave 1 final
(`f000de1`) and were cherry-picked onto `main` (disjoint paths, zero conflicts).

### Track F — Walkie Session Policy Management & Capability-Gated Notifications

- **Main commit:** `8f7b077` (`feat(track-f): add Walkie session policy and capability-gated notifications`; worktree `swarm/wave2-f` @ `b58f08f`).
- Files (7, +2,558/−29): `backend/server/{walkieStore,walkieBridge,pushService}.ts` + tests, `Khuu/Audio/LiveActivityController.swift`.
- **Env-configurable policy** (typed/clamped/default-safe; injectable `{policy, env, now}`):
  - `WALKIE_ROOM_IDLE_TTL_MS` default 24h (1m..30d; legacy bridge 30d → 24h default);
  - `WALKIE_ROOM_MAX_LIFETIME_MS` default 7d (1m..90d hard cap even active);
  - `WALKIE_MAX_MESSAGES_PER_ROOM` default 200 (1..2000);
  - `WALKIE_PARTICIPANT_HEARTBEAT_TIMEOUT_MS` default 150000ms (1m..24h).
  - `cleanupExpiredRooms()` runs stale-presence expiry + idle/max-lifetime
    eviction; bridge timer broadcasts `memberUpdated` offline + `roomDeleted` and
    closes sockets; legacy `deleteAbandonedRooms()` preserved. WS pong/inbound
    refresh heartbeat via `touchMemberPresence`; snapshots expire stale presence;
    retention uses policy for pruning/snapshot reads. Additive SQLite migration
    `user_version` 3 adds `walkie_members.token_revoked_at_ms` + cleanup indexes
    (v2→v3 upgrade tested). Token rotation/revocation:
    `rotateMemberToken()`/`revokeMemberToken()` + authenticated routes
    `POST /api/walkie/rooms/:code/token/rotate` and `/token/revoke`; revoked tokens
    fail verification immediately and partner sockets close.
- **Notification policy:** default (`ENABLE_APNS` unset/false) realtime-only:
  zero outbound calls; preserves `pushEnabled:false` fixture shape. Optional
  `ENABLE_APNS=true` uses new `pushService.ts` webhook stub gated on
  `APNS_WEBHOOK_URL` (HTTPS only, public host, no credentials/control chars),
  `APNS_BEARER_TOKEN`, `APNS_WEBHOOK_TIMEOUT_MS` (default 5000, 10..30000);
  exports `isApnsEnabled`, `isApnsConfigured`, `resolveApnsConfig`,
  `getNotificationPolicy`, `sendWalkieNotification` returning structured
  `disabled|unconfigured|invalid_input|timeout|network_error|http_error|malformed_response|provider_rejected`;
  sanitized payload + bearer + optional `Idempotency-Key`; bridge fires
  non-blocking only when partner exists and has no active WS socket. No
  VAPID/Web Push/`/api/push` restoration; no new deps. `LiveActivityController`
  adds `LiveActivityCapabilityStatus`, `capabilityStatus`, `isDegradedMode`,
  local-only `pushType:nil` reporting + degraded guards clearing pending starts/
  trailing flushes; existing APIs preserved.
- **Verification:** `npm ci`; `npx tsc --noEmit`; `npm run lint`; `npm test`
  459 server + 50 eval PASS (17 new); backend contract check PASS; frozen
  fixtures unchanged; `swiftc -parse LiveActivityController.swift`; `make
  swift-parse`; `swift test --package-path Packages/KhuuCore` 223/29 PASS;
  `git diff --check`. Root contract check expected fail on Track D entitlements.
- **Wave 3 coupling:** document env vars in `.env.example`/k8s secrets;
  entitlement checker update; real APNs relay/human CML-32 remains out of scope.

### Track G — Automated Translation Eval Gate & K8s Prometheus Observability

- **Main commit:** `36393e8` (`feat(track-g): add metrics registry and offline eval gate`; worktree `swarm/wave2-g` @ `8d6ad1f`).
- Files (12, +2,679/−6): new `backend/server/metrics.ts`/`metrics.test.ts`, new `backend/evals/lib/offlineGate.ts`/`.test.ts`, updated `apiRoutes.ts`/test, `backend/evals/validate.ts`, `backend/infra/k8s/{03-backend.yaml,README.md,secret.example.yaml}`, `backend/.env.example`.
- **Metrics:** zero-dependency `MetricsRegistry`/`createMetricsRegistry` +
  `defaultMetricsRegistry`/`metricsRegistry`/`resetDefaultMetrics`: histograms
  `khuu_live_ttft_ms` and `khuu_turn_translation_duration_ms` (provider +
  normalized language pair labels, cumulative buckets/sum/count, bounded label
  allowlists collapsing unknown→`other`); gauges/counters
  `khuu_ws_active_sessions`, `khuu_soniox_reconnect_total`,
  `khuu_guardrail_intervention_total{action,provider,reason}`,
  `khuu_walkie_active_rooms`. Deterministic Prometheus text exposition with
  escaping/NaN/Inf handling; ignores negative/non-finite observations.
- **Endpoint/security:** `GET /metrics` root route in `apiRoutes.ts` with
  `text/plain; version=0.0.4; charset=utf-8`, `Cache-Control: no-store`;
  bearer token `METRICS_TOKEN` (precedence) or `KHUU_METRICS_TOKEN` constant-time
  SHA-256 compare; if unset, allowed in dev/test and production loopback/private
  trusted client IP only (public 403); optional `getWalkieActiveRooms` callback
  updates gauge read-only; `registerApiRoutes` source-compatible (`metrics`
  optional). Instrumented allowed routes: `/api/tts`, `/api/translate`,
  `/api/voice-turn` guardrail rejection counters + turn duration histograms.
- **K8s/env:** pod template annotations `prometheus.io/scrape=true`,
  `prometheus.io/port=3000`, `prometheus.io/path=/metrics`; README scrape/auth
  docs; secret example optional `METRICS_TOKEN`; `.env.example` docs token
  precedence/IP gating.
- **Offline eval gate:** `backend/evals/lib/offlineGate.ts` + `validate.ts
  --offline-gate`; checks all 3 datasets (`en-th`, `et-th`, `personal`) for
  schema/load/hash/determinism/duplicates/references/status/pairs/directions/
  counts; guardrail false-positive over 76 references + 9 curated safe fixtures;
  explicit rejection fixtures for all 6 reasons; deterministic scorer references
  + invariants; phonetic response contract; adapter registry; no network/API
  keys. `validate.ts` plain behavior unchanged. Deterministic byte-identical
  output on repeated runs; `npm run eval:validate -- --offline-gate` works.
- **Verification:** `npm ci`; `npx tsc --noEmit`; `npm run lint`; `npm test`
  452 server + 54 eval PASS; backend contract PASS; YAML parse PASS; `git diff
  --check`. Root contract expected fail on Track D entitlements.
- **Wave 3 coupling:** add `backend/package.json` script
  `"eval:gate": "tsx evals/validate.ts --offline-gate"`; add CI steps in
  `ci.yml`/`ios-ci.yml`; wire producer calls (`setWsActiveSessions`,
  `observeLiveTtft`, `observeTurnTranslationDuration`,
  `incGuardrailIntervention`, `incSonioxReconnect`, `setWalkieActiveRooms`/
  `getWalkieActiveRooms`) into `unifiedLiveBridge.ts`, `liveBridge.ts`,
  `sonioxSttSession.ts`, `walkieStore.ts`/`server.ts`.

### Track H — Negotiated Binary WebSocket Audio Framing & Backend Lockfile Hygiene

- **Main commit:** `f73d6b3` (`feat(track-h): add negotiated binary websocket audio framing`; worktree `swarm/wave2-h` @ `fc573b6`).
- Files (7, +2,047/−13): `backend/server/{httpSecurity,unifiedLiveBridge}.ts` + tests, `Packages/KhuuCore/Sources/KhuuCore/Core/{LiveWireFrames,PCMCodec}.swift`, `KhuuTests/LiveWireFramesTests.swift`. `package.json`/lock unchanged.
- **Lockfile hygiene:** all runtime/dev deps verified used; `npm
  install --package-lock-only --ignore-scripts` zero diff; clean `npm ci` (212
  packages); `npm ls --depth=0` clean; `npm audit --omit=dev` and `npm audit` =
  0 vulnerabilities.
- **WS hardening (`httpSecurity.ts`):** constants
  `SONIOX_WS_HARD_MAX_PAYLOAD_BYTES=2,097,144`,
  `MAX_LIVE_WS_INBOUND_FRAME_BYTES=512 KiB`,
  `MAX_LIVE_WS_BINARY_AUDIO_BYTES=256 KiB`,
  `MAX_LIVE_BINARY_AUDIO_FRAME_BYTES=20+256 KiB`,
  `MAX_LIVE_WS_BASE64_AUDIO_CHARS=349,528`,
  `MAX_LIVE_WS_BASE64_JSON_ENVELOPE_BYTES=350,552`; helpers
  `validateLiveWsInboundFrameSize`, `validateLiveWsBase64Audio`,
  `parseLiveBinaryAudioFrame`; strict origin normalization/validation
  (`normalizeAllowedWsOrigins`, `validateLiveWsUpgradeOrigin` with production
  missing-origin rejection by default); `validateLiveWsUpgradeHeaders`
  (RFC6455 upgrade/connection/version/key + content-type/auth syntax checks);
  `WebSocketConnectionGuard` per-IP/global rate limits (default 180/min/IP,
  1800/min global, 8/IP concurrent, 100 total) with idempotent release/stats.
  `unifiedLiveBridge.ts` validates binary frames/rate/sample-rate and drops
  oversized base64/JSON before upstream.
- **KPA1 binary framing:** 20-byte little-endian header: magic `"KPA1"`,
  version 1, frame type 1 (PCM16LE audio), flags/reserved 0, sampleRate
  UInt32 (8000/16000), sequence UInt32, payloadLength UInt32, then non-empty
  even PCM16LE payload ≤262,144 bytes. Swift `LiveBinaryAudioFrame`
  (`Sendable`, validated throwing init, `encode`/`decode`, `encode(pcm16LE:)`,
  `fromBase64PCM`, `base64PCM`, `clientLiveFrame`, `encodeClientJSON`, query
  constants `binaryAudio`/`1`), `LiveBinaryAudioFrameCodecError`, strict
  `PCMCodec.pcm16Data(fromBase64:)`/`base64PCM16(fromPCM16Data:)`; existing
  JSON frame APIs/fixtures unchanged. Measured 48,000-byte PCM: v1 JSON 64,012
  bytes vs KPA1 48,020 bytes (~25% full-frame / eliminates 33.3% base64 expansion).
  `connectUnifiedLiveBridge` accepts `binaryAudio?: boolean`, returns additive
  `binaryAudio`, `binaryAudioCapability` (protocol `kpa1`, negotiated, sampleRate,
  limits) and `sendBinaryAudioFrame` (accepts only negotiated; converts to
  base64 through existing pipeline preserving order/ring/echo/turn semantics;
  not-negotiated returns `{accepted:false,reason:'not_negotiated'}`; malformed/
  oversized/rate-limited rejected before upstream). Applies across Soniox spine
  and delegated pipelines.
- **Verification:** `npm ci`; `npx tsc --noEmit`; `npm run lint`; `npm test`
  448 server + 50 eval PASS (6 new); `npx tsx evals/validate.ts` PASS; backend
  contract PASS; `swift test --package-path Packages/KhuuCore` 223/29 PASS;
  `make swift-parse` PASS; `swiftc -typecheck LiveWireFramesTests.swift` PASS;
  temp Linux probe ran 8/8 LiveWireFrames tests incl 3 new binary tests; `git
  diff --check`; frozen fixtures unchanged.
- **Wave 3 coupling (forbidden files):** `liveBridge.ts`: add
  `binaryAudio` parsed from exact `binaryAudio=1`, pass to
  `connectUnified`, route binary WS messages to
  `activeBridge.sendBinaryAudioFrame(raw)`, add additive `binaryAudio`/
  `binaryAudioCapability` to ready frame, wire upgrade header/origin/guard
  helpers (mind native `URLSessionWebSocketTask` missing Origin policy);
  `liveBridgeTypes.ts` additive fields; `LiveWebSocketClient.swift`:
  `binaryAudioEnabled` option/query `binaryAudio=1`, parse ready negotiation,
  buffer/send `.audio` as binary KPA1 after negotiation with JSON fallback,
  preserve FIFO/reconnect replay; `SessionConnectionStore.swift` pass setting;
  `KhuuModels`/`DevSettingsSheet` toggle default enabled once capability
  confirmed; client→server only (downstream audio remains JSON). Residual:
  production origin policy must account for native URLSession missing Origin;
  strict header validation vs proxies; 250 frames/sec per-session binary rate
  limit; tune if chunking changes.

---

<!-- Later waves/tracks: append below using `## Wave N — <title>` and
`### Track <X> — <title>` sections. Do not rewrite Wave 0 evidence or the two
imported root docs' provenance; update PRIORITIZED_BACKLOG.md in Wave 3. -->

---

## Wave 3 — Integration, Manifest Registration & Verification

Wave 3 integrated the Wave 2 contracts/manifests/CI/backend/catalog work onto
`main` as Wave 3A (`ca07661`) and completed the final iOS wiring as Wave 3B
(this commit). Historical Wave 0–2 sections above are retained unchanged.

### Wave 3A — Integration, manifests, CI, backend and catalogs (`ca07661`)

- **Contracts/CI/packaging:** contract checker and unit tests extended for
  signed/sideload entitlements, widget App Group, privacy manifests and
  encryption declaration; root/backend checker parity kept; CI adds offline
  eval gates (`npm run eval:gate`), Xcode project sideload exclusions and
  explicit PrivacyInfo resource phases; `scripts/linux/SIDELOADING.md`
  documents entitlement/profile/privacy behavior.
- **Catalogs:** 49 missing localized fallback keys (38 Pane + 11 Spine) added
  with en/et/th translations while preserving existing values; `Pane.xcstrings`
  and `Spine.xcstrings` updated.
- **Backend integration:** `liveBridge.ts` parses exact `binaryAudio=1`, passes
  negotiation into `connectUnified`, routes inbound binary WS frames through
  `sendBinaryAudioFrame`, emits additive ready `binaryAudio` /
  `binaryAudioCapability` (protocol `kpa1`), validates upgrade headers/origins
  and connection guard slots; metrics producers wired for TTFT, turn duration,
  active WS sessions, reconnect count, guardrail interventions and active
  rooms; `WalkieStore.countRooms()` added.
- **Verification (3A):** backend 477 server + 54 eval tests PASS, `npm run
  eval:gate` PASS, root/backend contract checks PASS, Docker smoke PASS,
  KhuuCore 223 tests / 29 suites PASS, `make preflight` PASS.

### Wave 3B — Final iOS integration (`this commit`)

- **Recovery hooks (Track B wiring):**
  - `ConversationViewModel.wireCallbacks` subscribes to
    `LiveWebSocketProviding.onRecoveryStateChange`; `SessionConnectionStore`
    records `lastRecoveryPhase` / `lastRecoveryMessage` and
    `applyRecoverySnapshot(_:)` clears `isStreamStalled`,
    `diagnostics.isStreamStalled`, reconnect attempts and the stream watchdog on
    terminal/idle snapshots, resetting wedged `.connecting`/`.reconnecting`
    states to `.idle` while preserving active session data.
    `handleSocketDisconnected` still tears down a session whose state was
    cleared by the terminal snapshot, and fatal error frames remain surfaced
    after snapshot clearing.
  - `SessionConnectionStore.evaluateStreamWatchdog` now evaluates
    `LiveStreamWatchdog.evaluateSocketLiveness(isConnected:lastInboundAtMs:nowMs:)`
    using `ws.currentRecoverySnapshot().phase == .connected` (fake/default idle
    snapshots never force reconnect). `noteServerFrameReceived` refreshes both
    translation-stall and socket liveness; `handleServerFrame(.pong)` calls
    `noteSocketInbound()` so pongs refresh socket liveness without masking an
    upstream translation stall. Force decisions call
    `ws.forceReconnect(reason: .watchdog)`.
  - `WalkieRoomStore` subscribes to `WalkieWebSocketProviding.onRecoveryStateChange`;
    `applyRecoverySnapshot(_:)` clears wedged `isCreatingRoom`/`isJoiningRoom`
    spinners, sets `connectionState = .disconnected` when there is no room or
    the snapshot is terminal, and asks `WalkieVoiceStore` to clear in-flight
    send/finish state without touching room/message/membership data or active
    capture/replay.
- **Negotiated binary audio (Track H wiring):**
  - `LiveSessionStartOptions` gains trailing default
    `binaryAudioEnabled: Bool = true`; `SessionConnectionStore.buildSessionStartOptions`
    passes `devSettings.enabled ? devSettings.client.binaryAudioEnabled : true`;
    `ClientDevConfig` encodes/decodes `binaryAudioEnabled` with legacy default
    `true`; `DevSettingsSheet` exposes the "Binary WebSocket Audio" Audio &
    Output toggle and includes it in `hasMatchingAudioRows` and
    `DevSettingCatalog.modifiedCount` (30 tracked settings).
  - `LiveWebSocketClient.buildWebSocketURL` appends `binaryAudio=1` when enabled
    and omits it when disabled.
  - Raw ready JSON is parsed for additive `binaryAudio == true` and
    `binaryAudioCapability.negotiated == true` (tolerant of absent/false/
    malformed/non-ready payloads); `ServerLiveFrame.ready` enum arity and v1 JSON
    frames are unchanged. Binary mode is enabled only when options allow it and
    the server confirms; negotiation resets on new socket, failure,
    config/sample-rate change, `connect`/`disconnect` and option toggle.
  - `BufferedOutboundFrame` carries optional `binaryPayload: Data?` and accounts
    for binary payload bytes/emptiness in the bounded ring buffer while keeping
    the JSON text fallback. On negotiated `.audio` sends, the client builds a
    monotonic-sequence `LiveBinaryAudioFrame` and transmits `.data(binaryPayload)`
    with JSON fallback for controls, unnegotiated/encoding failures, and
    reconnect replay before renegotiation; FIFO ordering, requeue, health and
    drop counters are preserved.
- **Sideload/App Group audit:** verified `KhuuSharedWidgetState` candidates,
  container/keychain fallback returns nil/false without container or
  entitlement, `CarPlayWidgetSyncController` calls
  `isStoreAvailableProvider()` before all sync/write/reload/heartbeat paths, and
  `LiveActivityController` Track F capability/degraded guards cover start/
  update/retry/heartbeat. Added regression tests for unavailable widget store
  and degraded Live Activity; no production hardening patch was required.
- **Verification (3B, local):**
  - `swift test --package-path Packages/KhuuCore`: **226 tests / 30 suites
    PASS** (223 baseline + 3 new tests for dev config defaults, ready
    negotiation parser, and binary ring-buffer accounting).
  - `swiftc -parse` over all changed Swift files PASS; `make swift-parse` PASS.
  - `make preflight` PASS: root contract checker (9 fixtures + Swift/iOS
    packaging checks), root 20 CI unit tests, backend contract checker (9
    fixtures + TS route checks), backend 8 CI unit tests, shell syntax, YAML
    validation, Swift parse; ShellCheck not installed locally (CI-enforced).
  - `cd backend && npm run lint && npm test && npm run eval:gate`: PASS; **477
    server + 54 eval tests** PASS; offline gate PASS (72 cases, 76 references,
    datasets hash `1633923fea6605b0ef5d7b5d243ab2adf04d5574832259d58b481bf6b9cee822`).
  - `python3 scripts/ci/check_contracts.py` PASS; `git diff --check` clean;
    frozen `contracts/fixtures/v1/*` unchanged.
  - Local Linux host cannot compile/run iOS app/widget/SwiftUI/`KhuuTests`;
    remote macOS CI must regenerate the Xcode project and compile/test all
    targets (including the new `KhuuTests` coverage) before release.

### Config flags and defaults (Wave 3 cumulative)

- Build profile: CI `build_profile=sideload|signed`; release helper `--profile`
  / `KHUU_BUILD_PROFILE` / `SIDELOAD_PROFILE=true|false` (default `sideload`;
  signed full entitlements vs empty sideload plists selected by `project.yml`).
- Notifications: `ENABLE_APNS=false` default (realtime-only, zero outbound
  push); optional `APNS_WEBHOOK_URL` / `APNS_BEARER_TOKEN` /
  `APNS_WEBHOOK_TIMEOUT_MS`.
- Walkie policy defaults: `WALKIE_ROOM_IDLE_TTL_MS` (alias `WALKIE_ROOM_TTL_MS`;
  24h), `WALKIE_ROOM_MAX_LIFETIME_MS` (7d), `WALKIE_MAX_MESSAGES_PER_ROOM` (200),
  `WALKIE_PARTICIPANT_HEARTBEAT_TIMEOUT_MS` (150000 ms); values
  clamped/validated.
- Metrics: `/metrics` bearer auth via `METRICS_TOKEN` or
  `KHUU_METRICS_TOKEN` (dev/test open; production loopback/private trusted IP
  fallback when unset).
- Binary audio: live WS query `binaryAudio=1` (client default enabled, dev
  toggle can disable; server confirms via additive ready metadata; server
  global kill switch `WS_BINARY_AUDIO=0|false|off|no` forces v1 JSON frames).

### Remote macOS CI & IPA Verification (Final)

Final verified code commit: `a4c35f8` on branch `swarm/post-pwa-resilience`
(workflow_dispatch `publish_release=false`, `build_profile=sideload`).

CI fix history discovered by remote verification:
- `50751319458` failed app compile: internal `OfflineSpeechTiming.downloadMs`
  referenced from public default argument → fixed in `3379c78` (also added
  `SIDELOAD_PROFILE`, `WALKIE_ROOM_TTL_MS`, `WS_BINARY_AUDIO` aliases).
- `50752018444` failed app compile: invalid SwiftUI
  `.frame(width:minHeight:)` overloads in Track E views → fixed 14 occurrences
  in `860d31d`.
- `50752454259` failed KhuuTests compile: missing
  `LiveActivityController.hasActiveHeartbeatForTesting` test seam → restored in
  `4307c1e`.
- `50753114549` hit Swift type-checker timeout in `PartnerPaneView` body →
  split body into typed helper subviews/modifier steps in `a4c35f8`.

**Final remote CI run `50753778403` — PASSED both jobs:**
- `Contracts, Scripts & Backend Verification`: PASS (contract checks, backend
  lint, `npm run eval:gate`, backend tests).
- `Build & Unsigned IPA (macos-26 / Xcode 26)`: PASS (XcodeGen project
  generation, entitlement/privacy plist validation, KhuuCore SwiftPM tests,
  `KhuuTests` on iOS 26.2+ Simulator, Release archive + unsigned `Khuu.ipa`).
- Downloaded `Khuu-ipa` artifact verified: **3.1 MB**, SHA-256
  `688e4e06a7fda84a9324244f1af241e4b547347f9c1968d35d9089b459545518`;
  contains `Payload/Khuu.app/Khuu`, `PlugIns/KhuuWidgets.appex/KhuuWidgets`,
  `Assets.car`, app + widget `PrivacyInfo.xcprivacy` (app categories
  UserDefaults/SystemBootTime/FileTimestamp), all 4 NotoSansThai fonts, all
  `en`/`et`/`th` `lproj/{Pane,Walkie,Spine}.strings`, version `1.9.88` build
  `102`, URL scheme `khuu`, `CFBundleLocalizations=["en","et","th"]`,
  `ITSAppUsesNonExemptEncryption=false`.

### Final Commit SHA Map

| Wave / Track | Main commit |
|---|---|
| Wave 0 reconciliation ledger seed | `4eec5d4` |
| Track A — Soniox auth handshake & stream recovery | `e23291c` |
| Track B — iOS WebSocket reconnect/recovery APIs | `af7f7ae` |
| Track C — iOS 26 SpeechAnalyzer offline path | `7a36c2a` |
| Track D — privacy manifests & signed/sideload entitlements | `7299c65` |
| Track E — Thai typography & accessibility sweep | `a50484e` |
| Wave 1 ledger | `f000de1` |
| Track F — Walkie session policy & gated notifications | `8f7b077` |
| Track G — metrics registry & offline eval gate | `36393e8` |
| Track H — negotiated binary WS audio framing | `f73d6b3` |
| Wave 2 ledger | `be72b4a` |
| Wave 3A — integration, manifests, CI, backend, catalogs | `ca07661` |
| Wave 3B — final iOS integration | `e1cc7a5` |
| Wave 3 fixes — iOS default arg + env aliases | `3379c78` |
| Wave 3 fixes — SwiftUI frame modifiers | `860d31d` |
| Wave 3 fixes — LiveActivity test seam | `4307c1e` |
| Wave 3 fixes — PartnerPaneView type-check split (final verified code) | `a4c35f8` |

Remote macOS CI run `50753778403` PASSED on `a4c35f8`; final ledger/CI-results
commit is documentation-only.
