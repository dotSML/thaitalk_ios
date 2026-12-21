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

<!-- Later waves/tracks: append below using `## Wave N — <title>` and
`### Track <X> — <title>` sections. Do not rewrite Wave 0 evidence or the two
imported root docs' provenance; update PRIORITIZED_BACKLOG.md in Wave 3. -->
