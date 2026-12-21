# Khuu Post-PWA Refactor Ledger

Append-only wave log for the Khuu post-PWA refactor. Each wave records its scope,
evidence, decisions, and verification results so later waves can rely on prior
facts without re-discovery.

- **Base commit:** `2af6bbd` (`chore(release): v1.9.88`, branch `main`)
- **Wave 0 date:** 2026-12-21
- **Wave 0 commit subject:** `refactor(wave-0): rescue server shared modules and record pre-flight`

---

## Wave 0 — Scout & Pre-Flight Discovery

### 0.1 Summary

- Verified the Linux development/build toolchain and the remote macOS CI path.
- Documented deployment targets and XcodeGen/SwiftPM source registration rules.
- Confirmed the 9 contract fixtures under `contracts/fixtures/v1/` and
  `backend/contracts/fixtures/v1/` are byte-for-byte identical and inventoried
  every active reference.
- Computed the server + evals + contract-checker dependency closure from
  `backend/src/types/**` and `backend/src/utils/**` (23 modules), copied it plus
  20 test files into `backend/server/shared/{types,utils}/`, and repointed server,
  evals, and backend contract CI scripts to the new shared source of truth.
- Left `backend/src/**`, `Khuu/**`, `Packages/**`, `.github/**`, `backend/package.json`,
  and all other out-of-scope paths untouched. `backend/src/**` remains for the legacy
  PWA during Wave 0 and is scheduled for removal in Wave 1A.
- All Wave 0 verification commands pass on the Linux host, including the optional
  Docker container smoke test.

### 0.2 Host & Build Toolchain

| Item | Observed value |
|---|---|
| Host | Linux `fedora` 7.3.8-300.fc45.x86_64 (`x86_64`, GNU/Linux) |
| Swift | `swift-6.4.3-RELEASE`, target `x86_64-unknown-linux-gnu` |
| Node | `v24.15.0` |
| npm | `11.12.1` |
| Python | `3.15.2` |
| GitHub CLI | `gh 2.69.0`, authenticated as `dotSML` (SSH git protocol) |
| Docker | `Docker version 29.10.1, build c48360f`, daemon **up** |
| Local Xcode tooling | No `xcodebuild`; no local `xcodegen` (not installed on Linux) |
| ShellCheck | Not installed locally (CI runs `shellcheck -S warning`) |
| Root `Makefile` targets | `contract-check`, `swift-parse`, `preflight`, `test-all` |
| Backend `Makefile` targets | `lint`, `test`, `build`, `contract-check`, `docker-build`, `test-all` |
| Release skill | `.agents/skills/build-and-download-ipa/SKILL.md` present, with helper `.agents/skills/build-and-download-ipa/scripts/build_and_download_ipa.sh` |

Release skill behavior (reference for remote verification): bumps
`MARKETING_VERSION` in `project.yml` and backend version files (unless
`--no-bump`/`--version`), commits all local changes, pushes `origin/main`,
dispatches `.github/workflows/ios-ci.yml` via `workflow_dispatch`, watches the
run, downloads + SHA-256 verifies `dist/Khuu.ipa`, and conditionally builds,
pushes, and rolls out the immutable backend Docker image.

### 0.3 Verification Commands

#### Linux host (executed in Wave 0)

| Command | Purpose | Wave 0 result |
|---|---|---|
| `swift test --package-path Packages/KhuuCore` | Native SwiftPM KhuuCore test suite on Linux | **PASS** — 179 tests in 23 suites passed (2 known disabled repro tests `BUG-002`/`BUG-003` skipped) |
| `make swift-parse` | `swiftc -parse` syntax check over `Khuu`, `KhuuTests`, `KhuuWidgets`, `Packages/KhuuCore/Sources`, `Packages/KhuuCore/Tests` (from `Makefile`) | **PASS** — `Swift parse check PASSED.` |
| `cd backend && npx tsc --noEmit` | Backend TypeScript strict typecheck | **PASS** (clean, no diagnostics) |
| `cd backend && npm test` | `tsx --test` over `src/**/*.test.ts`, `server/**/*.test.ts`, `scripts/generate_parity_traces.test.ts`, then `evals/**/*.test.ts` | **PASS** — 862 + 50 = 912 tests passed, 0 failed |
| `cd backend && npm run lint` | `tsc --noEmit && oxlint --type-aware && eslint .` | **PASS** |
| `python3 scripts/ci/check_contracts.py` | Root iOS contract + packaging validator | **PASS** — `9 fixtures + Swift/iOS packaging checks` |
| `python3 -m unittest discover -s scripts/ci -p "test_*.py" -v` | Root CI script unit tests | **PASS** — 17 tests OK |
| `python3 backend/scripts/ci/check_contracts.py` | Backend TS contract validator | **PASS** — `9 fixtures + TS backend route checks` |
| `python3 -m unittest discover -s backend/scripts/ci -p "test_*.py" -v` | Backend CI script unit tests | **PASS** — 8 tests OK |
| `bash backend/scripts/ci/smoke_container.sh khuu-smoke:wave0` | Optional Docker build + fail-closed/auth container smoke test (daemon was available) | **PASS** — `Container smoke checks passed for khuu-smoke:wave0` |

Note: `Makefile` `preflight` chains `contract-check` (the four Python contract
commands plus shell syntax/ShellCheck and YAML/JSON manifest validation) and
`swift-parse`. CI also validates shell syntax and manifests; local host lacks
`shellcheck` (documented fallback in `Makefile`).

#### Remote macOS verification path (no local `xcodebuild`)

`.github/workflows/ios-ci.yml` defines `build-and-test` on `macos-26` (Xcode
26.2+) and `verify-linux` on `ubuntu-latest`:

1. macOS CI selects the newest Xcode 26.x, installs XcodeGen, and runs
   `xcodegen generate --spec project.yml` (no committed `.xcodeproj`; it is
   gitignored).
2. Runs `swift test --package-path Packages/KhuuCore`.
3. Selects an available iOS 26.2+ iPhone Simulator and runs
   `xcodebuild test -project Khuu.xcodeproj -scheme Khuu -destination "platform=iOS Simulator,id=<UDID>" -enableCodeCoverage YES -resultBundlePath ... CODE_SIGNING_ALLOWED=NO CODE_SIGNING_REQUIRED=NO CODE_SIGN_IDENTITY=""`.
4. Archives Release with `xcodebuild archive -project Khuu.xcodeproj -scheme Khuu -configuration Release -destination "generic/platform=iOS" ...`, verifies assets/widget/fonts/version parity, and packages `dist/Khuu.ipa`.
5. `verify-linux` runs the contract scripts, backend `npm ci`, `npm run lint`,
   `npm test`, and production Vite build.
6. Dispatch/build via GitHub CLI or helper:
   - `gh workflow run ios-ci.yml -R dotSML/thaitalk_ios --ref main -f publish_release=true` (or `false` for artifact-only)
   - `./.agents/skills/build-and-download-ipa/scripts/build_and_download_ipa.sh`
   - Inspect failures with `gh run view <RUN_ID> --log-failed`.

### 0.4 Deployment Targets & Project Structure

**`project.yml` (XcodeGen):**

- `name: Khuu`; `options.deploymentTarget.iOS: "26.2"`; `xcodeVersion: "26.2"`;
  `minimumXcodeGenVersion: "2.40.0"`; `createIntermediateGroups: true`;
  `bundleIdPrefix: ee.personal`.
- Base settings: `SWIFT_VERSION: "6.0"`, `SWIFT_STRICT_CONCURRENCY: complete`,
  `IPHONEOS_DEPLOYMENT_TARGET: "26.2"`, `TARGETED_DEVICE_FAMILY: "1,2"`,
  `SUPPORTS_MACCATALYST: NO`, `MARKETING_VERSION: "1.9.88"`,
  `CODE_SIGNING_ALLOWED: "NO"`. No committed `.xcodeproj` (ignored by `.gitignore`).
- Targets: `Khuu` (iOS app, deployment target `26.2`, depends on local package
  `KhuuCore` and embedded `KhuuWidgets`), `KhuuWidgets` (iOS app extension,
  `26.2`), `KhuuTests` (iOS unit-test bundle, `26.2`, depends on `KhuuCore` +
  `Khuu`, hosts on `Khuu.app`, bundles `contracts/fixtures/v1` as a `folder`
  resource). Scheme `Khuu` builds/tests `KhuuTests` and archives Release.
- Both `Khuu` and `KhuuWidgets` set `SWIFT_EMIT_LOC_STRINGS: YES`.

**`Packages/KhuuCore` (SwiftPM):**

- `swift-tools-version: 6.0`; platforms `.iOS("18.0")` and `.macOS("14.0")`;
  `swiftLanguageModes: [.v6]`.
- Path-based targets: `KhuuCore` at `Sources/KhuuCore`; `KhuuCoreTests` at
  `Tests/KhuuCoreTests` with `resources: [.copy("Fixtures")]`.

**Source/resource registration (no hand-edited `.pbxproj`):**

- XcodeGen target source `sources: - path: Khuu` recursively auto-includes new
  Swift files under `Khuu/` on the next `xcodegen generate` (only
  `App/Info.plist` and `App/Khuu.entitlements` are excluded from the `Khuu`
  target; `createIntermediateGroups: true` mirrors directories). Partial overlap
  files for the widget target are listed explicitly (`Khuu/Shared/*.swift` and
  `Khuu/Resources/Fonts` as resources).
- New resources under `Khuu/Resources` are picked up by XcodeGen folder sources
  and classified by extension/build phase. `.xcstrings` String Catalog support
  was added in XcodeGen 2.39.0 (changelog: “Added support for `.xcstrings`
  String Catalogs”); this project requires XcodeGen ≥ 2.40.0 and Xcode 26.2,
  and XcodeGen guesses the build phase from the file extension (String Catalogs
  are resources). The repo currently contains **0** `.xcstrings`/`.strings`
  files; `SWIFT_EMIT_LOC_STRINGS: YES` is already enabled on app + widget. No
  `project.yml` edit is required for new `.swift`/`.xcstrings` files under
  `Khuu/`, only regeneration on macOS CI/local.
- KhuuCore SwiftPM auto-discovers new `.swift` files under `Sources/KhuuCore`
  and `Tests/KhuuCoreTests`; `Package.swift` only needs edits for new targets or
  resource declarations (new fixtures under `Tests/KhuuCoreTests/Fixtures` are
  already covered by `.copy("Fixtures")`).
- KhuuTests automatically includes new `.swift` files under `KhuuTests/`; new
  test source files under `KhuuTests/` need no project edit. Contract fixtures
  remain registered via `project.yml`.

### 0.5 Contract Fixtures

Both directories contain the same 9 JSON files and are currently byte-for-byte
identical (SHA-256 verified locally on both paths):

| Fixture | Bytes | SHA-256 | Root vs backend |
|---|---:|---|---|
| `http_live_capabilities.json` | 4237 | `d067c43d0744b2237c2f03af8df450c87c8768da4522829f7ed2fd3463d947f1` | IDENTICAL |
| `http_phonetic_enrich.json` | 156 | `24459eceacf404f5ce20afae947d44c1c6304fdbb498bf46659310d50eeac436` | IDENTICAL |
| `http_translate.json` | 1194 | `1df886eb6de38d3c1fc36d5759b7dee4c2395b07581820f36534f5d6bb3a16b4` | IDENTICAL |
| `http_tts.json` | 286 | `778ada22d45508ff5f65c1befd3db0d0eff9d441d2169be577d0649af2d143fe` | IDENTICAL |
| `http_voice_turn.json` | 939 | `347eaf323ea550eacdf0f07c4555474bd1b443cb508653564f4c237652ffeca2` | IDENTICAL |
| `http_walkie_room.json` | 1403 | `2e9cdfbfd47c8023c35214c7aa532714598c861068c59d7190005bcf4fc50eaa` | IDENTICAL |
| `ws_live_client_frames.json` | 2695 | `ada425b31e6aeb2ade5f90609adecd67152ecd7205923408a562249af7180bae` | IDENTICAL |
| `ws_live_server_frames.json` | 3413 | `0676ea6cdf0aa0e14224349e073ff6d95ed10e374564d64f7ec19d3d438e519d` | IDENTICAL |
| `ws_walkie_frames.json` | 3047 | `873820bc66ebc35f436e56f5bcf03dc7aba2f479b0b8121930fb40e85d9d6b5f` | IDENTICAL |

**All active references found (tracked repo files; excludes gitignored worktrees/plans):**

| File | Reference count | Details |
|---|---:|---|
| `project.yml` | 2 (1 path + 1 resource declaration) | Line 93: `- path: contracts/fixtures/v1` under `KhuuTests` with `buildPhase: resources`, `type: folder` (line 94-95). Only root fixture path is bundled into the test target. |
| `KhuuTests/ContractFixtureDecodingTests.swift` | 1 literal + bundle lookups | Line 5 documents `contracts/fixtures/v1/*.json`; helper resolves `subdirectory: "v1"` (and root fallback) from `Bundle(for:)`; tests all 9 fixture names. |
| `scripts/ci/check_contracts.py` | 2 path sites | Line 295: `repo_root / "contracts" / "fixtures" / "v1"` (`fixtures_dir`); line 356: `repo_root / "backend" / "contracts" / "fixtures" / "v1"` for root-vs-backend parity. `REQUIRED_FIXTURES` lists all 9 filenames. |
| `scripts/ci/test_contracts.py` | 6 sites | `_copy_minimal_repo` copies `"contracts"`, `"Khuu"`, `"KhuuWidgets"`, `"backend/contracts"` (line 20); root fixture mutation refs at lines 38, 169, 173; backend fixture refs at line 141 (and drift/missing tests around lines 139-166). |
| `backend/scripts/ci/check_contracts.py` | 1 path site | Line 78: `repo_root / "contracts" / "fixtures" / "v1"` (`REQUIRED_FIXTURES` all 9 filenames). Does not read `backend/contracts` directly; root checker enforces parity. |
| `backend/scripts/ci/test_contracts.py` | 6 sites | Line 19 copies `"contracts"` in backend subset; fixture mutation refs at lines 36, 57, 68, 79, 90. |
| `.github/workflows/ios-ci.yml` | 4 refs | Path filters `contracts/**` (push line 13, pull_request line 23) trigger iOS build; `verify-linux` runs `python3 scripts/ci/check_contracts.py` + root unittest (lines 269-270) and `python3 backend/scripts/ci/check_contracts.py` + backend unittest (lines 271-272). |
| `.github/workflows/ci.yml` | 2 script invocations | `contracts-and-scripts` runs root `check_contracts.py` + unittest (lines 35-38) and backend `check_contracts.py` + unittest (lines 41-43). |
| `Makefile` | 4 commands | `contract-check` runs all four Python contract check/test commands (lines 4-7); `preflight: contract-check swift-parse`. |
| `backend/Makefile` | 2 commands | `contract-check` runs backend `check_contracts.py` and backend unittest (lines 13-14). |
| `scripts/linux/SIDELOADING.md` | 1 doc ref | Line 44 documents `contracts/**` as an iOS CI trigger path. |

No other tracked script, test, workflow, or project config references the fixture
directories (KhuuCore parity fixtures live separately under
`Packages/KhuuCore/Tests/KhuuCoreTests/Fixtures`).

### 0.6 Server-to-PWA Import Rescue (Wave 0 staging)

#### Dependency closure

Static import scan of `backend/server/**`, `backend/evals/**` (all `.ts`,
including tests and `backend/evals/run.ts`), and the source map of
`backend/scripts/ci/check_contracts.py` found 22 direct modules in
`backend/src/{types,utils}` and a transitive closure of **23 modules** (2 types +
21 utils). Every relative import in those modules and their matching tests stays
inside `types/` or `utils/` (no `@/` alias use, no imports outside the closure).

**Rescued modules copied to `backend/server/shared/` (relative layout preserved):**

- `backend/server/shared/types/translator.ts` (no unit test in `src`)
- `backend/server/shared/types/walkie.ts` (no unit test in `src`)
- `backend/server/shared/utils/audioCodec.ts` (+ `audioCodec.test.ts`)
- `backend/server/shared/utils/audioPlaybackLogic.ts` (+ `.test.ts`)
- `backend/server/shared/utils/confidenceCalibration.ts` (+ `.test.ts`; transitive dependency of Soniox logic, not directly imported by server/evals)
- `backend/server/shared/utils/devSettings.ts` (+ `.test.ts`)
- `backend/server/shared/utils/gatheringLogic.ts` (+ `.test.ts`)
- `backend/server/shared/utils/geminiLiveDuplexLogic.ts` (+ `.test.ts`)
- `backend/server/shared/utils/geminiLiveNativeLogic.ts` (no unit test in `src`)
- `backend/server/shared/utils/geminiLiveTranslateLogic.ts` (+ `.test.ts`)
- `backend/server/shared/utils/liveModels.ts` (+ `.test.ts`)
- `backend/server/shared/utils/liveProtocolLogic.ts` (+ `.test.ts`)
- `backend/server/shared/utils/liveSttModels.ts` (+ `.test.ts`)
- `backend/server/shared/utils/liveTranscriptLogic.ts` (+ `.test.ts`)
- `backend/server/shared/utils/requestResilience.ts` (+ `.test.ts`)
- `backend/server/shared/utils/sonioxDuplexLogic.ts` (+ `.test.ts`)
- `backend/server/shared/utils/sonioxFastLiveLogic.ts` (+ `.test.ts`)
- `backend/server/shared/utils/sonioxLiveLogic.ts` (+ `.test.ts`)
- `backend/server/shared/utils/speakerMemoryLogic.ts` (+ `.test.ts`)
- `backend/server/shared/utils/translationGuardrail.ts` (+ `.test.ts` + `.adversarial.test.ts`)
- `backend/server/shared/utils/translationLogic.ts` (+ `.test.ts`)
- `backend/server/shared/utils/translationPrompts.ts` (no unit test in `src`)
- `backend/server/shared/utils/walkieLogic.ts` (+ `.test.ts`)

**Copied test inventory:** 20 files total (19 module test files + the adversarial
guardrail test). All copied tests' relative imports resolve within
`backend/server/shared/**` or Node builtins; no external test-support module was
needed.

**Staging source-of-truth rule:** During Wave 0 the copies under
`backend/server/shared/{types,utils}` are the source of truth for
`backend/server/**`, `backend/evals/**`, and backend contract scripts. Original
`backend/src/**` files remain untouched solely so the legacy PWA and its tests
continue to function in Wave 0; Wave 1A removes them after the PWA retirement.
Because `backend/package.json` runs both `src/**/*.test.ts` and
`server/**/*.test.ts` globs, the 20 copied test files execute a second time in
Wave 0 (hence 862 tests in the first `npm test` invocation); Wave 1A deletion of
`src/` leaves the shared copies as the surviving coverage. Do not edit the
original `src` copies for future logic changes.

#### Import rewrites applied

- 127 import specifiers across 39 TypeScript files (31 under `backend/server/**`
  excluding new `shared/**`, 8 under `backend/evals/**`):
  - `backend/server/*.ts`: `../src/{types,utils}/...` → `./shared/{types,utils}/...`
  - `backend/server/liveTranslators/*.ts`: `../../src/...` → `../shared/...`
  - `backend/evals/lib/*.ts`: `../../src/...` → `../../server/shared/...`
  - `backend/evals/lib/adapters/*.ts`: `../../../src/...` → `../../../server/shared/...`
  - `backend/evals/run.ts`: `../src/...` → `../server/shared/...`
- `backend/scripts/ci/check_contracts.py`: 5 `source_map` keys and all checks now
  read `server/shared/types/translator.ts`,
  `server/shared/utils/{liveModels,liveProtocolLogic,sonioxLiveLogic,translationGuardrail}.ts`.
- `backend/scripts/ci/test_contracts.py`: subset copy no longer copies legacy
  `src` (`("contracts", "server", "server.ts")`); guardrail mutation test targets
  `server/shared/utils/translationGuardrail.ts`.
- Verified no `import ... from '...src/...'` remains in `backend/server/**` or
  `backend/evals/**`, and only the non-import URL prefix check
  (`req.path.startsWith('/src/')`) remains in `backend/server/devViteShim.ts`.

#### Residual `src` coupling to handle in later waves (untouched in Wave 0)

- **`backend/scripts/generate_parity_traces.ts` (Wave 1A blocker):** still imports
  from `../src/{types,utils}/...` (12 import lines, including
  `manualTurnResilience.ts`, `liveSpeechGate.ts`, and `echoShieldLogic.ts`, which
  are **not** in the server/evals closure copied above). Its test is part of
  `npm test`. Wave 1A must repoint it to shared modules (and rescue those 3 extra
  modules or retire the generator) before deleting `backend/src/**`; file was
  outside Wave 0 write scope.
- `backend/Dockerfile` lines 27-28 still `COPY src/types` and `COPY src/utils`
  into the runtime image. Runtime already copies `server/` (including
  `server/shared/`), so server imports work now; remove these src copies when the
  PWA is deleted (Dockerfile not in Wave 0 write scope). Container smoke passed.
- `backend/package.json` still has `src/**/*.test.ts` test glob and Vite/PWA
  build scripts; do not touch in Wave 0. Wave 1A will narrow test globs and
  build configuration when `src/` is removed.
- `backend/.oxlintrc.json` override lists only `src/utils/speakerMemoryLogic.ts`
  for `max-depth`; mirror/retarget to `server/shared/utils/speakerMemoryLogic.ts`
  when `src/` is removed.
- `.github/workflows/backend-image.yml` path filters include `backend/src/**`;
  `.agents/skills/build-and-download-ipa/scripts/build_and_download_ipa.sh`
  (`image_prefixes`) and `SKILL.md` also treat `backend/src/` as an image input.
  Update those in the wave that removes `backend/src/`.
- `backend/scripts/generate_parity_traces.ts` and `backend/scripts/ci/smoke_container.sh`
  are not modified in Wave 0; smoke script was only executed for verification.

### 0.7 Wave 0 Change Inventory

- New files (43): `backend/server/shared/types/{translator.ts,walkie.ts}` and
  `backend/server/shared/utils/*` (21 modules + 20 matching test files).
- Modified TS files (39): import rewrites only (127 specifier updates; 31 server
  files incl. tests/liveTranslators, 8 eval files).
- Modified Python CI scripts (2): `backend/scripts/ci/check_contracts.py`,
  `backend/scripts/ci/test_contracts.py`.
- Ledger (1): `audits/POST_PWA_REFACTOR_LEDGER.md`.
- No changes to `Khuu/**`, `Packages/**`, `.github/**`, `backend/src/**`,
  `backend/package.json`, or any other forbidden path.

### 0.8 Wave 0 Verification Record

All commands in Section 0.3 were run after the rescue and import rewrites:
`npx tsc --noEmit` PASS; `npm test` PASS (862 + 50 tests); `npm run lint` PASS;
root contract check PASS + 17 unit tests OK; backend contract check PASS + 8 unit
tests OK; `swift test --package-path Packages/KhuuCore` PASS (179 tests / 23
suites); `make swift-parse` PASS; Docker smoke container PASS. Working tree
changes were committed atomically with subject
`refactor(wave-0): rescue server shared modules and record pre-flight`; `git status`
is clean after commit.

---

## Wave 1B — Parity Trace Harvest & Harness Retirement

- **Commit (final after ledger amend):** recorded below after commit; subject
  `refactor(wave-1b): retire JSONL parity harness after harvesting invariants`.
- Audited `ParityScenarioDriver.swift` and all 13 JSONL parity categories
  (`duplex_echo_sequencer`, `echo_shield`, `gathering_registry`,
  `live_speech_gate`, `live_turn_buffer`, `live_turn_language`,
  `manual_resilience`, `session_lifecycle`, `soniox_assembler`,
  `speaker_memory`, `translation_guardrail`, `uncertain_text`, `walkie_logic`)
  against existing native test coverage.
- Added `Packages/KhuuCore/Tests/KhuuCoreTests/PostParityInvariantTests.swift`
  with 33 deterministic native tests in 6 suites covering the unique invariants
  harvested from the JSONL corpus: Soniox assembler turn handoffs and flush
  semantics; duplex echo tracker / spoken audio turn sequencer ordering,
  playback-tail and cancellation boundaries; adaptive echo shield decay windows,
  quiet-frame accumulators, forced-hold expiry and full-duplex predicates;
  gathering speaker registry, ring-buffer eviction and speaker identity/gender
  logic; live speech gate and manual resilience error/retry/buffer edges;
  speaker memory, translation guardrail, language resolver, session lifecycle
  and walkie slot-resolution edge cases.
- Deleted the 13 JSONL fixtures under
  `Packages/KhuuCore/Tests/KhuuCoreTests/Fixtures/` (2.1 MB),
  `ParityScenarioDriver.swift`, `ParityTraceReplayTests.swift`,
  `backend/scripts/generate_parity_traces.ts`, and
  `backend/scripts/generate_parity_traces.test.ts`.
- Removed the now-dangling `.copy("Fixtures")` resource from
  `Packages/KhuuCore/Package.swift` (required so SwiftPM tests compile after
  fixture deletion; the one-line manifest integration was staged by the
  orchestrator and committed with this wave).
- **Verification:** `swift test --package-path Packages/KhuuCore` PASS —
  210 tests in 28 suites, 0 failures (179 baseline − 2 retired parity tests
  + 33 new invariant tests); `make swift-parse` PASS; strict grep for
  `ParityScenario|ParityTrace|\.jsonl` in `KhuuCoreTests` returns no matches;
  `git ls-files Packages/KhuuCore/Tests/KhuuCoreTests/Fixtures` empty.
- **Residual coupling (handled in Wave 1A):** `backend/package.json` still
  references the deleted parity generator test/scripts until Wave 1A prunes the
  backend manifest and test globs.

---

## Wave 1C — CI Workflows & Single-Source Contract Fixtures

- **Commit:** `7e292d9` + orchestrator integration patch (root `scripts/ci` parity
  removal), subject `refactor(wave-1c): consolidate contract fixtures and clean PWA CI steps`.
- Deleted duplicate `backend/contracts/fixtures/v1/` (9 fixtures) and the empty
  `backend/contracts/` directory; root `contracts/fixtures/v1/` is now the single
  source of truth.
- Updated `backend/scripts/ci/check_contracts.py` (repo-root resolution fixed to
  `parents[3]`, root fixture path, removed `firebase-blueprint.json` PWA check)
  and `backend/scripts/ci/test_contracts.py` (root contracts + backend server
  subset, no `backend/contracts` copies).
- Updated `KhuuTests/ContractFixtureDecodingTests.swift` doc to reflect root
  fixture bundling (decoding already reads bundled `v1/` subdirectory).
- Cleaned `.github/workflows/ci.yml`, `backend-image.yml`, `ios-ci.yml`:
  removed Vite/`npm run build` steps, obsolete PWA path triggers (`backend/src/**`,
  `public/**`, `index.html`, `vite.config.ts`, `firebase-applet-config.json`),
  and `backend/firebase-blueprint.json` manifest validation.
- Cleaned root `Makefile` (removed Firebase blueprint JSON validation) and
  `backend/Makefile` (removed Vite `build` target; `test-all: lint test contract-check`).
- Updated `backend/scripts/ci/smoke_container.sh`: removed
  `firebase-applet-config.json` existence check while retaining health/ready/auth/
  JSON-404/dev-config checks.
- **Orchestrator integration patch (out-of-scope coupling):** removed
  `_validate_backend_fixture_parity()` and backend-fixture parity tests from root
  `scripts/ci/check_contracts.py` / `scripts/ci/test_contracts.py`, and dropped
  `backend/contracts` from the minimal-repo test copy.
- **Verification:** root `python3 scripts/ci/check_contracts.py` PASS;
  root unittest 15/15 OK; backend `check_contracts.py` PASS; backend unittest
  8/8 OK; `make -C backend contract-check` PASS; YAML parse of `project.yml`,
  all 3 workflows and 6 k8s manifests PASS; contract JSON fixtures parse PASS;
  `bash -n backend/scripts/ci/smoke_container.sh` PASS; Docker container smoke
  `khuu-smoke:wave1c` PASS.
- **Residual coupling (handled next):** `backend/package.json` still has Vite/
  parity scripts and deleted parity test glob; `backend/Dockerfile` still copies
  PWA assets — both addressed in Wave 1A.

---

## Wave 1A — PWA, Vite & Firebase Client Excision

- **Commit:** `53b0a6a` + orchestrator config integration patch, subject
  `refactor(wave-1a): excise PWA, Vite and Firebase client layers`.
- Deleted 142 tracked files: `backend/src/**` (129), `backend/public/**` (7),
  `backend/index.html`, `backend/vite.config.ts`, `backend/server/devViteShim.ts`,
  `backend/firestore.rules`, `backend/firebase-applet-config.json`,
  `backend/firebase-blueprint.json`.
- Pruned `backend/package.json` and regenerated `backend/package-lock.json`:
  removed React/React-DOM/Vite/Tailwind/Workbox/Firebase client/lucide/motion/
  qrcode and related dev deps; scripts now only `dev`, `start`, `clean`, `lint`,
  `test` (`server/**/*.test.ts` + `evals/**/*.test.ts`), `eval`,
  `eval:validate`; removed Vite build/preview and parity scripts.
- `backend/server.ts`: removed frontend/Vite middleware and SPA fallback; now
  serves API + WebSocket + `/sidestore` static + health endpoints with security
  headers, API JSON 404, error middleware and graceful shutdown intact.
- `backend/server/httpSecurity.ts`: removed filesystem read of deleted
  `firebase-applet-config.json`; `loadFirebaseProjectId` uses
  `FIREBASE_PROJECT_ID` env (rejects blank/`remixed-project-id`); tightened CSP
  by dropping Google Fonts/`data:`/`blob:` PWA origins; added env-focused test.
- `backend/Dockerfile`: single-stage `node:24.15.0-slim`, prod-only `npm ci`,
  copies only `server.ts` + `server/` (including `server/shared/`), non-root
  `node` user, `/app/data` ownership, healthcheck retained; no dist/public/src/
  Vite/Firebase config in image.
- **Orchestrator config integration patch (out-of-scope coupling):**
  `backend/tsconfig.json` removed deleted Vite/PWA `types` and React `jsx`;
  `backend/eslint.config.js` replaced removed Firebase security-rules plugin with
  ignores-only config; `backend/.oxlintrc.json` removed React plugin/rules and
  retargeted `max-depth` override to `server/shared/utils/speakerMemoryLogic.ts`.
- **Verification:** fresh `npm ci` PASS (221 packages, 0 vulnerabilities);
  `npm run lint` (`tsc --noEmit && oxlint --type-aware && eslint .`) PASS;
  `npm test` PASS (server 443 tests + evals 50 tests, 0 failures);
  root + backend `check_contracts.py` and unit tests PASS; Docker smoke
  `khuu-smoke:wave1a` PASS; image inspected — no PWA assets.
- **Residual cleanup (Wave 4):** `.agents/skills/build-and-download-ipa/` helper
  and `SKILL.md` still list deleted `backend/index.html`, `vite.config.ts`,
  `firebase-applet-config.json`, `src/**`, `public/**` as backend image inputs;
  `.dockerignore` still ignores deleted `firestore.rules`/`firebase-blueprint.json`.

---

## Wave 1D — Native String Catalogs Migration

- **Commit:** `56db948` (subject `refactor(wave-1d): migrate Swift UI copy to String Catalogs`).
- Added native Xcode String Catalogs under `Khuu/Resources/`:
  - `Pane.xcstrings` — 217 keys
  - `Walkie.xcstrings` — 88 keys
  - `Spine.xcstrings` — 23 keys
  - Total 328 keys; every key has non-empty `en`, `et`, `th` `translated`
    `stringUnit` entries and consistent placeholder sets.
- Rewrote `PaneCopy.swift`, `WalkieCopy.swift`, and `SpineCopy.swift` as
  source-compatible thin lookup wrappers backed by static-literal
  `String(localized:table:bundle:.main,locale:)` calls (`Pane`/`Walkie`/`Spine`
  tables) with explicit `en`/`et`/`th` Locale mapping; preserved all public
  structs, fields, closures, `make(...)` signatures and cached Pane variants.
- Partner-language-dependent Pane strings use `.partnerEn`/`.partnerEt` keys;
  interpolations use `%@`/`%lld` templates; `sessionGlossaryCount` plural forms
  represented as `.one`/`.other` keys with exact singular/plural behavior.
- Size reduction: combined copy Swift sources 1,388 → 787 lines
  (91,588 → 58,519 bytes; −33,069 bytes).
- **Verification:** catalog schema/locale/placeholder validation PASS (328/328
  keys); byte-for-byte runtime output comparison on Linux using a temporary
  `String(localized:table:bundle:locale:)` shim reading the real `.xcstrings`
  files PASS across all 6 Pane combinations, 3 Walkie locales, and 3×3×16 Spine
  combinations; `swiftc -parse` + `make swift-parse` PASS;
  `swift test --package-path Packages/KhuuCore` PASS (210 tests/28 suites).
  Full iOS compilation and bundle string resolution require remote macOS CI
  (orchestrator will verify). Tone labels remain sourced from KhuuCore
  `ToneRegister.label(for:)` and are interpolated via `%@`.

---

## Wave 2A — KhuuCore Idiomatic Swift 6 Pass

- **Commit:** `4dcb77b` + orchestrator cross-platform guardrail fix, subject
  `refactor(wave-2a): modernize KhuuCore state machines for Swift 6`.
- `KhuuStateLock` now uses `Synchronization.Mutex` (non-copyable, no lock
  copying) with a private `@unchecked Sendable` state box owned exclusively by
  the mutex; package macOS minimum raised to 15.0 for Mutex availability while
  iOS stays 18.0. Swift 6 language mode + strict concurrency complete verified.
- Replaced loosely typed flags/strings with exhaustive Sendable enums:
  - `LiveSessionMode` (`idle`/`auto`/`manual`) in lifecycle reducer with
    `LifecycleSnapshot.mode` String facade + typed `typedMode`/`apply(mode:)`
    bridge and invalid-start noop semantics preserved.
  - `SonioxTurnMode` (`auto`/`manual`) + internal `TurnConfiguration`
    (`manual`/`auto(splitOnSpeakerChange:)`), `PendingFlushState`,
    `ProvisionalEmissionState` in `SonioxLiveTurnAssembler` with string init
    facade preserved.
  - `SpokenOutputPlaybackState`, `QueuedTurnCompletion`, `ActiveTurnState` in
    `SonioxDuplexLogic`.
  - `ShieldPhase`/`ShieldCause` in `AdaptiveEchoShield`.
  - `GatePhase` in `LiveSpeechGate`.
  - `LiveTurnSnapshot.OutputState` in `LiveTurnBuffer`.
  - `SpeakerVoiceLifecycle` in `GatheringSpeakerRegistry`.
  - Added `KhuuTiming` monotonic/wall-clock + `Duration` ms bridge; parity-
    sensitive floating-point reducer arithmetic intentionally unchanged.
- New `Wave2AStateMachineTests.swift` (10 tests) covers typed transitions.
- **Orchestrator remote-CI/hardening fix:** Wave 1 remote macOS CI exposed
  `PostParityInvariantTests` Thai repetition-loop failure on macOS (`\u0E00`
  ICU regex escape behavior differed from Linux). Replaced the Thai ICU
  backreference regex in `TranslationGuardrail.hasRepeatingLoop` with a
  deterministic scalar-run scanner `hasRepeatedThaiRun`, preserving detection
  and removing cross-platform ICU regex divergence.
- **Verification:** `swift test --package-path Packages/KhuuCore` PASS — 220
  tests in 29 suites; `swift build --package-path Packages/KhuuCore -Xswiftc
  -strict-concurrency=complete` PASS (0 warnings, also with `--build-tests`);
  `make swift-parse` PASS; Khuu call-site audit read-only confirmed public
  signatures intact. Remote macOS CI re-run required after this commit.

---

## Wave 2B — Audio Subsystem Decomposition

- **Commit:** `03ae88a` (subject `refactor(wave-2b): decompose audio engine and route controller into components`).
- `LiveAudioEngine.swift` 3,530 → 2,171 lines (−1,359);
  `AudioRouteController.swift` 1,261 → 432 lines (−829); audio facades shrank
  by 2,188 lines. New focused components under `Khuu/Audio/`:
  - `AudioSessionCoordinator.swift` (1,042 lines): `@MainActor @Observable`
    coordinator owning all AVAudioSession category/mode lifecycle, Bluetooth
    HFP/A2DP + shared AirPods routing, CarPlay auto-profile handoff, hardware
    input mute, interruption/media-services-reset recovery, route snapshots and
    observer lifecycle. `AudioRouteController` delegates all session logic and
    preserves public/test APIs.
  - `AudioCapturePipeline.swift` (410 lines): tap install/remove via
    `KhuuObjCExceptionCatcher`, tap buffer pool/recycling, hardware format
    conversion (`makeAudioConverter`), DSP configuration/reset, high-pass
    updates, idle-silence pause, and `AudioBufferTransferBox` handoff.
  - `AudioPlaybackPipeline.swift` (1,240 lines): player nodes/routing, TTS PCM
    enqueue/scheduling, replay/WAV playback, lane drain/grace finalization,
    barge-in flush/fade, simultaneous ducking, captured-turn PCM, and echo-shield
    reference feed.
  - `AudioTelemetryPublisher.swift` (127 lines): throttled RMS/UI emission,
    ambient analyzer/noise-floor tracking and ambient-noisy callbacks.
- Public `LiveAudioEngineProviding`, `AudioCaptureConfig`, event/lease/callback
  types and all `LiveAudioEngine`/`AudioRouteController` public/internal members
  preserved as forwarding facades; static helpers (`sniffAudioFileExtension`,
  `makeAudioConverter`, `safeStopAndTeardownEngine`, route statics) retained.
  Real-time tap callbacks remain allocation/lock-light with no `@MainActor`
  hops; ObjC exception catcher wrapping preserved around graph/tap mutations.
- Added 4 targeted tests to `AudioEngineOwnershipLifecycleTests.swift`
  (291 → 433 lines) covering new facade/component boundaries.
- **Verification:** `swiftc -parse` over `Khuu/Audio/*.swift` + four allowed
  test files PASS; `make swift-parse` PASS; `git diff --check` PASS; stale-
  reference grep 0 unresolved. Full iOS compile requires remote macOS CI
  (queued after this commit).

---

## Wave 1D Follow-up — Explicit Locale Bundle Resolution

- **Commit:** `9894125` (`fix(wave-1d): resolve explicit locale bundles for
  String Catalogs`).
- Remote macOS CI compiled the app + String Catalogs successfully and exposed
  that `String(localized:table:bundle:.main,locale:)` returned English for
  explicit `et`/`th` locales in the simulator test host (3 assertions failed:
  Estonian simultaneous-speech label, Thai simultaneous-speech label, Estonian
  guardrail banner). The catalogs themselves compiled into
  `en.lproj`/`et.lproj`/`th.lproj` (`Pane.strings`, `Walkie.strings`,
  `Spine.strings`).
- Added `localizedBundle(for:)` in `PaneCopy`, `WalkieCopy`, `SpineCopy` to
  resolve the explicit `<lang>.lproj` bundle from `Bundle.main` and pass it as
  `bundle:` to `String(localized:table:bundle:locale:)`, preserving the required
  String Catalog lookup API and deterministic in-app language selection.
- `swiftc -parse` + `make swift-parse` PASS; remote CI re-run pending.

---

## Wave 2C — Backend Live Bridge & Push Pruning

- **Commit:** `b878b8b` + orchestrator manifest/config integration patch,
  subject `refactor(wave-2c): prune PWA live-bridge flags, push service and unused endpoints`.
- Removed Web Push: deleted `backend/server/pushService.ts` and
  `pushService.test.ts`; removed `web-push` imports and `/api/push/vapid-public-key`,
  `/api/push/send`, `/api/walkie/rooms/:code/push/test`, background push delivery
  in `walkieBridge.ts`, push credential storage/lookup in `walkieStore.ts`, and
  VAPID/notification helpers from `shared/utils/walkieLogic.ts`. Preserved public
  `pushEnabled: false` member DTO field for v1 fixture compatibility and kept
  legacy SQLite columns untouched for old-DB compatibility.
- Removed unused PWA HTTP/auth endpoints: `/api/auth/session` (POST/DELETE),
  `/api/auth/status`, `/api/version`, and `getServerReleaseInfo`; removed
  session-cookie/Firebase ID-token verification helpers from `httpSecurity.ts`
  (Bearer `KHUU_API_TOKEN`, fail-closed production behavior, `x-walkie-token`,
  legacy Walkie rollout flag, security headers preserved).
- Removed dead legacy PWA WebSocket query aliases (`engine`, `model`, `proModel`,
  `tts`, `proTts`, `stt`) from `liveBridge.ts`; canonical `liveModel`/`liveTts`/
  `liveStt` + iOS params retained and all `ready` output fields preserved
  (`proModel`, `proTts`, `engineSubMode`, etc.; `engineSubMode: legacy` retained
  only for still-reachable `llm-tts` models).
- Removed browser `audio/webm` workaround from `apiRoutes.ts` and
  `translationService.ts`; audio MIME default is now `audio/wav`.
- Added regression tests for removed endpoints/aliases and rejected webm;
  updated push/auth/live-bridge tests. Eval adapter tests/`validate.ts` pass.
- **Orchestrator integration patch (out-of-scope coupling):** removed `web-push`
  + `@types/web-push` from `backend/package.json` and regenerated
  `package-lock.json` (0 web-push entries, `npm ci` 0 vulnerabilities); removed
  VAPID env/docs from `Dockerfile`, `backend/.env.example`,
  `backend/scripts/ci/smoke_container.sh`, `backend/infra/k8s/{03-backend.yaml,
  secret.example.yaml,README.md}`; removed deleted Firebase/firestore/VAPID lines
  from `backend/.dockerignore` and updated k8s README PWA wording.
- **Verification:** `npm ci` PASS; `npm run lint` PASS; `npm test` PASS (435
  server + 50 eval tests, 0 failures); root + backend contract checks + unit tests
  PASS; `npx tsx evals/validate.ts` PASS (72 cases); Docker smoke
  `khuu-smoke:wave2c-integrated` PASS. All 9 contract fixtures untouched.

---

## Wave 3A — Conversation Session `@Observable` Split

- **Commit:** `6c439f3` (subject `refactor(wave-3a): split ConversationViewModel into observable session stores`).
- `ConversationViewModel.swift` reduced 3,243 → 1,991 lines (−1,252 / 38.6%) and
  split into four focused stores under `Khuu/Features/Session/`:
  - `SessionConnectionStore.swift` (930 lines, `@MainActor @Observable`): live
    state/mode, capabilities, dev settings, error/health/diagnostics/auth state,
    mic mute, preferred audio profile, capability sync, network/auth handling,
    watchdog/diagnostics, audio config/route/interruption/echo/full-duplex logic.
  - `TranscriptStageStore.swift` (908 lines, `@MainActor @Observable`): turns,
    active turns, gathering speakers, viewing index, replay state, sending state,
    holding/checking flags, turn buffer/signatures/revisions, phonetic
    enrichment, text translation/correction/back-translation, replay/TTS cache,
    recording timer and stale-turn pruning.
  - `AudioMeterStore.swift` (36 lines, `@MainActor @Observable`): high-frequency
    `audioLevel`/`isVoiceDetected` with 0.012 threshold update and reset.
  - `SurfaceSyncCoordinator.swift` (182 lines, `@MainActor`): debounced
    LiveActivity/CarPlayWidgetSync projection, snapshot building, history slice
    cache keyed by turns revision, session-end handling.
- `ConversationViewModel` remains a lightweight `@MainActor @Observable`
  coordinating facade exposing `sessionConnection`, `transcriptStage`,
  `audioMeter`, `surfaceSync`, with computed forwarding properties/methods so
  AppContainer/KhuuApp/Intents/CarPlay/Walkie/AudioBars and all tests compile
  unchanged. All internal tasks/generations/caches/timers/non-UI vars marked
  `@ObservationIgnored`; no `@Published`/`ObservableObject` on live path.
- View wiring (13 files in FaceToFace/Gathering/Settings): read narrow stores
  directly; added `AudioMeterLeaves.swift` leaf views; parent bodies
  (`FaceToFaceScreen`, `PartnerPaneView`, `GatheringFeedView`, etc.) no longer
  read `audioLevel`/`isVoiceDetected` directly; `PartnerStatusActionsView` uses
  `VoiceDetectedReader` leaf closures; existing view initializers kept
  source-compatible with defaults.
- Tests updated in `ConversationViewModelTests.swift` / `UIPolishTests.swift`
  with meter threshold/reset, store/facade forwarding and surface snapshot/cache
  coverage.
- **Verification:** `swiftc -parse` over all modified/new Swift + `make
  swift-parse` PASS; `swift test --package-path Packages/KhuuCore` PASS (220
  tests/29 suites); standalone `swiftc -typecheck AudioMeterStore.swift` PASS.
  Remote macOS CI for 2B + locale fix + all KhuuTests/archive PASSED (run
  `50700745238`). 3A remote compile/test pending.

---

## Wave 3B — Walkie `@Observable` Split & Native Pairing Cleanup

- **Commit:** `e25eb33` (subject `refactor(wave-3b): split WalkieViewModel and switch to native pairing links`).
- `WalkieViewModel.swift` reduced 1,368 → 336 lines (−1,032 / 75.4%) and split
  into two focused stores under `Khuu/Features/Walkie/`:
  - `WalkieRoomStore.swift` (831 lines, `@MainActor @Observable`): room, slot,
    members, messages, preferences (`myName`/`myLang`/`myGender`),
    saved room code, visibility/presence, loading/connection/error state,
    WebSocket binding/events/reconnect, room/message operations, notifications,
    token/scope/session generations (`@ObservationIgnored`), native
    `shareURLString`/`serverHost`/`nativePairingURLString(roomCode:)`.
  - `WalkieVoiceStore.swift` (651 lines, `@MainActor @Observable`): recording,
    sending, replay state, recording/send tasks and generations, audio meter
    (`audioLevel`/`isVoiceDetected` with 0.012 epsilon), WAV LRU cache, auto-play,
    audio engine ownership/route activation, capture frames, interruption/media
    reset/route hooks; internal tasks/caches/generations `@ObservationIgnored`.
  - `WalkieViewModel` is a 336-line coordinating facade exposing `roomStore` /
    `voiceStore` and forwarding every existing public/internal property/method
    (including compatibility computed `audioLevel`/`isVoiceDetected` for the
    forbidden `AudioBarsView` leaf); stores linked via strong/weak references to
    avoid cycles.
- Native pairing cleanup:
  - `shareURLString` now generates `khuu://walkie?room=XXXXXX` via
    `URLComponents` (uppercase valid room code; empty string when no valid room
    code so QR/share are suppressed). Removed dead web-PWA
    `/?mode=walkie&room=` invite URL generation.
  - Added `serverHost` computed from normalized API base URL; `WalkiePairingView`
    now uses it as `expectedServerHost` so native `khuu://` QR links pass host
    checks while legacy http(s) cross-server warnings still work.
  - `WalkieShareSheet` QR/ShareLink use native URI; `QRScannerSheet` retains
    native-first parsing plus legacy http(s) `mode=walkie&room=` and bare 6-char
    codes; `NearbyWalkieDiscovery` audited (no web invite links).
- Updated allowed Walkie views (`WalkieRoomView`, `WalkieComposerDockView`,
  `WalkieMessageFeedView`, `WalkiePairingView`, `WalkieShareSheet`) to read
  narrow stores; docs updated in `QRScannerSheet`/`WalkieWebSocketClient`.
- Tests: `WalkieViewModelTests.swift` +116 lines covering native QR/deep-link
  payload generation/round-trip parsing, legacy parsing/bare codes, invalid
  scheme/code rejection, and server host behavior.
- **Verification:** `swiftc -parse` over modified/new Walkie files + tests PASS;
  `make swift-parse` PASS; `swift test --package-path Packages/KhuuCore` PASS
  (220 tests/29 suites); `git diff --check` PASS; Linux Observation macro
  typecheck PASS. Remote macOS CI pending.

---

<!-- Later waves: append below using ## Wave N — <title> sections. -->

---

## Wave 4 — Final Integration, Dead-Code Sweep & Verification

- **Commit subject:** `refactor(wave-4): final integration, dead-code sweep and verification`
  (final SHA is not embeddable in its own commit; recorded in the SHA map below).
- **Scope:** wire decomposed stores through app composition, remove stale PWA/config/docs
  references, sweep dead symbols, harden the flaky backend recycle test, and run the full
  local verification suite.

### 4.1 Deleted Files & New Module Boundaries

**Deleted across the refactor (since base `2af6bbd`):**

- Wave 1A — 142 tracked PWA/Vite/Firebase files: `backend/src/**` (129),
  `backend/public/**` (7), `backend/index.html`, `backend/vite.config.ts`,
  `backend/server/devViteShim.ts`, `backend/firestore.rules`,
  `backend/firebase-applet-config.json`, `backend/firebase-blueprint.json`.
- Wave 1B — 13 JSONL parity fixtures (2.1 MB), `ParityScenarioDriver.swift`,
  `ParityTraceReplayTests.swift`, `backend/scripts/generate_parity_traces.ts`, and
  `backend/scripts/generate_parity_traces.test.ts`.
- Wave 1C — duplicate `backend/contracts/fixtures/v1/` (9 fixtures); root
  `contracts/fixtures/v1/` is the single source of truth.
- Wave 2C — `backend/server/pushService.ts` and `pushService.test.ts` (Web Push/VAPID
  endpoints, delivery and credential handling removed; `pushEnabled: false` DTO field
  retained for v1 contract compatibility).
- Wave 4 — stale PWA-only `backend/metadata.json` (AI Studio manifest) and
  `backend/security_spec.md` (Firestore rules spec); removed their stale ignore/config
  references (`backend/.dockerignore`, `backend/.gitignore`, `dev-dist` lint/tsconfig
  ignores, `.env.example` AI Studio wording).

**New module boundaries:**

- **KhuuCore Swift 6 state machines (Wave 2A):** `KhuuStateLock` backed by
  `Synchronization.Mutex`; `KhuuTiming` monotonic/wall-clock + `Duration` bridge;
  `LiveSessionMode` + `LifecycleSnapshot.typedMode`/`apply(mode:)`,
  `SonioxTurnMode` + internal `TurnConfiguration`, `PendingFlushState`,
  `ProvisionalEmissionState`; `ShieldPhase`/`ShieldCause` (`AdaptiveEchoShield`),
  `GatePhase` (`LiveSpeechGate`), `LiveTurnSnapshot.OutputState`, `SpeakerVoiceLifecycle`,
  `SpokenOutputPlaybackState`/`QueuedTurnCompletion`/`ActiveTurnState`; macOS minimum
  raised to 15.0 while iOS stays 18.0. Package test suite: 221 tests in 29 suites.
- **Audio subsystem (Wave 2B):** `LiveAudioEngine` 3,530 → 2,171 lines and
  `AudioRouteController` 1,261 → 432 lines as forwarding facades over
  `AudioSessionCoordinator` (1,042), `AudioCapturePipeline` (410),
  `AudioPlaybackPipeline` (1,240), and `AudioTelemetryPublisher` (127). Shared
  `LiveAudioEngine`/`AudioRouteController` remain owned by `AppContainer`.
- **Conversation session stores (Wave 3A):** `ConversationViewModel` 3,243 → 1,991
  lines as coordinating facade over `SessionConnectionStore` (930),
  `TranscriptStageStore` (908), `AudioMeterStore` (36), and `SurfaceSyncCoordinator`
  (182); `AudioMeterLeaves.swift` isolates leaf meter reads.
- **Walkie stores (Wave 3B):** `WalkieViewModel` 1,368 → 336 lines as coordinating
  facade over `WalkieRoomStore` (831) and `WalkieVoiceStore` (651); native
  `khuu://walkie?room=XXXXXX` share/QR links, `serverHost` host validation, and legacy
  http(s) QR parsing retained intentionally.
- **Native String Catalogs (Wave 1D + locale fix):** `Pane.xcstrings` (217 keys),
  `Walkie.xcstrings` (88), `Spine.xcstrings` (23) = 328 keys with `en`/`et`/`th`
  translations; thin source-compatible copy wrappers resolve explicit `<lang>.lproj`
  bundles.

**Total LOC delta from base `2af6bbd` (working tree at Wave 4 commit):**
311 files changed, **+22,776 / −77,003 (net −54,227 lines)**. By area:
`backend/` +2,474 / −64,075 (net −61,601), `Khuu` + `KhuuTests` + `KhuuWidgets`
+15,914 / −6,908 (net +9,006), `Packages/KhuuCore` +3,508 / −5,898 (net −2,390),
plus ledger/scripts/contracts/root configs.

### 4.2 App Composition & Transitional Shim Audit

- Added narrow store accessors on `AppContainer`:
  `sessionConnection`, `transcriptStage`, `audioMeter`, `surfaceSync`, `walkieRoom`,
  `walkieVoice`. `AppContainer` and `KhuuApp` now read/wire these stores directly
  (session callbacks, error/auth observation, walkie room/presence, surface retry,
  memory-pressure trims, audio route/network callbacks); existing `conversationVM` /
  `walkieVM` facade properties remain for views/tests/previews.
- `KhuuAppIntents.swift` and `Khuu/CarPlay/*` have no direct ViewModel references
  (intents use persistence/API directly; CarPlay reads `KhuuCarPlayAppBridge` fed by
  `SurfaceSyncCoordinator`), so no speculative changes were made.
- Verified `Khuu/App/Info.plist` already registers `CFBundleURLSchemes = ["khuu"]`
  with role `Editor`; no duplicate scheme added.
- `LiveAudioBarsView` now observes `AudioMeterStore` directly (new `meter:` initializer;
  source-compatible `vm:` initializer retained). Private `WalkieLiveAudioBarsView`
  observes `WalkieVoiceStore` directly. Public `ConversationViewModel.audioLevel` /
  `isVoiceDetected` and `WalkieViewModel.audioLevel` / `isVoiceDetected` forwarding
  properties are retained as documented public facade APIs (used by tests/previews and
  likely external callers); no public API was removed.
- Legacy http(s) `mode=walkie&room=` parsing remains intentionally in `QRScannerSheet`,
  `KhuuCore.WalkieLogic.parseWalkieDeepLink`, and backend
  `shared/utils/walkieLogic.ts` (documented in source); legacy `buildWalkieInviteUrl`
  helpers remain annotated for compatibility and are not used by native share/QR
  generation.

### 4.3 Stale PWA/Config/Docs Cleanup

- `.agents/skills/build-and-download-ipa/scripts/build_and_download_ipa.sh`:
  `image_exact_paths` now only `backend/{Dockerfile,.dockerignore,package.json,
  package-lock.json,server.ts,tsconfig.json}`; `image_prefixes = ("backend/server/",)`.
  Removed deleted `index.html`, `vite.config.ts`, `firebase-applet-config.json`,
  `src/**`, `public/**`.
- `.agents/skills/build-and-download-ipa/SKILL.md` updated to the same image-affecting
  path list. `bash -n` PASS.
- `backend/server/apiRoutes.ts` / `backend/server.ts`: removed unused `rootDir` and
  `isProduction` options from `registerApiRoutes`; `apiRoutes.test.ts` updated (no
  behavior change; production auth tests still set `NODE_ENV`).
- Updated stale KhuuCore doc comments from `backend/src/utils/...` to
  `backend/server/shared/utils/...`, removed parity-harness wording, and cleaned stale
  PWA wording in Swift design/view comments.
- Tracked-repo stale-reference scan now finds only intentional legacy parser/generator
  fixtures and tests plus the local `.vapid-keys.json` ignore guard.

### 4.4 Dead-Symbol Sweep

- Audited Wave 2A modernized KhuuCore types (`KhuuTiming` clock/Duration helpers,
  `LiveSessionMode` + typed bridge, `SonioxTurnMode` + typed initializer, enum state
  machines) — all remain referenced; no dead symbols found.
- Expanded `Packages/KhuuCore/Tests/KhuuCoreTests/DeadCoreApiTests.swift` with
  `wave2AModernizedTypeBridges` covering `KhuuTiming`, `LiveSessionMode`,
  `LiveSessionLifecycleReducer` typed transitions, and `SonioxTurnMode` parsing.
- Scanned new Wave 2B–3B audio/session/walkie stores and facades for unreferenced
  members/private helpers — none found. Backend `httpSecurity` cookie/member-token
  helpers remain live through `walkieBridge`; no contract-required endpoints/fields
  removed. All 9 v1 fixtures remain byte-identical and `check_contracts.py` passes.

### 4.5 Flaky Backend Test Investigation & Hardening

- **Failure:** remote CI run `50704274770` failed `verify-linux` in
  `backend/server/unifiedLiveBridge.test.ts` test
  `Pro Live recycleSonioxSttSocket flushes laneRouter before clearing pcmRingBuffer on asr_stall and defers memory_refresh if speech starts mid-handshake`
  (`expected speaker 2 gender female, got neutral`; local pass).
- **Root cause (test timing race, not production):** Part A waited only for the server
  WebSocket `upgrade` event (`stallSockets.length >= 2`) and flush completion before
  sending post-stall 220 Hz PCM. The server-side upgrade fires before
  `openSonioxSttWithFallback` verifies/commits the replacement socket and before
  `onBeforeSocketCommit` clears `pcmRingBuffer`; PCM sent in that window is dropped
  (old socket terminated for `asr_stall`) or cleared (Part B `memory_refresh`), leaving
  an empty clean slice and a `neutral` speaker profile. Part B had the same race for
  socket #3 and used the default 6 s keepalive interval.
- **Fix:** test now counts pings per mock socket and waits for the second ping on the
  replacement socket (the first post-commit keepalive ping, after the handshake ping)
  before sending post-swap PCM; Part B sets `sttPingIntervalMs: 30` to make that
  deterministic. No assertions weakened and no production behavior changed.
- **Evidence:** 20/20 isolated hardened test runs PASS; full backend suite PASS twice
  (435 server + 50 eval each time).

### 4.6 Wave 4 Verification Record

| Command | Result |
|---|---|
| `cd backend && npm ci` | **PASS** — 212 packages added, 213 audited, 0 vulnerabilities |
| `cd backend && npm run lint` | **PASS** — `tsc --noEmit`, `oxlint --type-aware`, `eslint .` clean |
| `cd backend && npm test` (run 1) | **PASS** — 435 server + 50 eval tests, 0 failures |
| `cd backend && npm test` (run 2) | **PASS** — 435 server + 50 eval tests, 0 failures |
| `cd backend && npx tsx evals/validate.ts` | **PASS** — 72 cases (46 en-th, 26 et-th), hash `1633923fea6605b0ef5d7b5d243ab2adf04d5574832259d58b481bf6b9cee822` |
| `python3 scripts/ci/check_contracts.py` | **PASS** — 9 fixtures + Swift/iOS packaging checks |
| `python3 -m unittest discover -s scripts/ci -p "test_*.py" -v` | **PASS** — 15 tests OK |
| `python3 backend/scripts/ci/check_contracts.py` | **PASS** — 9 fixtures + TS backend route checks |
| `python3 -m unittest discover -s backend/scripts/ci -p "test_*.py" -v` | **PASS** — 8 tests OK |
| `bash backend/scripts/ci/smoke_container.sh khuu-smoke:wave4` | **PASS** — image built; fail-closed + auth container smoke checks passed |
| `swift test --package-path Packages/KhuuCore` | **PASS** — 221 tests in 29 suites, 0 failures (2 known disabled BUG-002/BUG-003 skipped) |
| `make swift-parse` | **PASS** — `Swift parse check PASSED.` |
| `make preflight` | **PASS** — contract-check + Swift parse + YAML validation; `shellcheck` not installed locally (Makefile fallback; enforced in GitHub Actions CI) |
| `bash -n .agents/skills/build-and-download-ipa/scripts/build_and_download_ipa.sh` | **PASS** |
| `git diff --check` | **PASS** — no whitespace errors |
| `git diff 2af6bbd -- contracts/fixtures/v1` | **EMPTY** — frozen v1 fixtures unchanged |

**Remote macOS CI verification (final):** run `50706505047` on `dd4350c`
(`post-pwa-ci`, `workflow_dispatch publish_release=false`) **PASSED** both jobs:
- `Contracts, Scripts & Backend Verification` — PASS (contracts, lint, full backend
  tests, evals).
- `Build & Unsigned IPA (macos-26 / Xcode 26)` — PASS (`swift test` 221 tests,
  `KhuuTests` on iOS 26.2+ Simulator, Release archive + unsigned `Khuu.ipa`).
- Downloaded artifact `Khuu-ipa` verified locally: 2.9 MB, SHA-256
  `9c28ac64335f16fe0ad7a49eea6c5d96e82171aa5bfdf383fcf566a40d6ca48c`;
  archive contains `Payload/Khuu.app/Khuu`, `Assets.car`,
  `PlugIns/KhuuWidgets.appex`, all four NotoSansThai fonts, `en`/`et`/`th`
  `lproj/{Pane,Walkie,Spine}.strings`, `CFBundleShortVersionString=1.9.88`,
  `CFBundleVersion=97`, and `CFBundleURLSchemes=["khuu"]`.

Earlier remote runs: `50700745238` PASSED for Wave 2B + Wave 1D locale fix;
`50704274770` passed the macOS build/test/archive job for Wave 3A but its
`verify-linux` job hit the flaky `unifiedLiveBridge` timing test fixed in Wave 4;
the final run `50706505047` supersedes all earlier runs. No local macOS
archive/build was claimed.

### 4.7 Final Commit SHA Map

The wave ledger sections above retain the original commit IDs recorded at the time of
each wave; amended/rebased final SHAs are:

| Wave | Subject | Final SHA |
|---|---|---|
| Base | `chore(release): v1.9.88` | `2af6bbd` |
| Wave 0 | `refactor(wave-0): rescue server shared modules and record pre-flight` | `9b6a642` |
| Wave 1B | `refactor(wave-1b): retire JSONL parity harness after harvesting invariants` | `2e968d5` |
| Wave 1C | `refactor(wave-1c): consolidate contract fixtures and clean PWA CI steps` | `470529f` |
| Wave 1A | `refactor(wave-1a): excise PWA, Vite and Firebase client layers` | `d5b7393` |
| Wave 1D | `refactor(wave-1d): migrate Swift UI copy to String Catalogs` | `4df90f3` |
| Wave 1D locale fix | `fix(wave-1d): resolve explicit locale bundles for String Catalogs` | `6e31a96` |
| Wave 2A | `refactor(wave-2a): modernize KhuuCore state machines for Swift 6` | `0528d53` |
| Wave 2B | `refactor(wave-2b): decompose audio engine and route controller into components` | `03ae88a` |
| Wave 2C | `refactor(wave-2c): prune PWA live-bridge flags, push service and unused endpoints` | `a3dbdba` |
| Wave 3A | `refactor(wave-3a): split ConversationViewModel into observable session stores` | `de411b7` |
| Wave 3B | `refactor(wave-3b): split WalkieViewModel and switch to native pairing links` | `ed7d803` |
| Wave 4 | `refactor(wave-4): final integration, dead-code sweep and verification` | `dd4350c` |

**Remote CI status:** run `50706505047` **PASSED** for `dd4350c` (contracts/backend
verification + macOS `KhuuTests` + unsigned IPA archive; artifact verified — see
§4.6). Follow-up audit-only commit records this final CI result in the ledger.
