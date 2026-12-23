# Zero-Drift Refactor State (`integration/refactor`)

**Current Wave:** Wave 1 — Exhaustive Read-Only Audit (in progress)
**Base Branch / SHA:** `main` @ `18b65bdb80ab7be55983841e2c806114fc8b0c05`
**Integration Branch:** `integration/refactor`
**Worker Model:** `opencode-go/deepseek-v4.1-flash#max` (12-shard topology, rolling concurrency cap 6 per `GEMINI.md`)

## Wave Progress

- [x] **Wave 0 — Baseline Lock:** Branch `integration/refactor` created, full canonical verification suite green.
- [ ] **Wave 1 — Exhaustive Read-Only Audit:** 12 `--agent plan` scouts audit 100% of 313 tracked code/test files; synthesize `SHARD_MATRIX.md`, `AUDIT_SUSPECTED_BUGS.md`, `DEFERRED_CROSS_MODULE_REFACTORS.md`.
- [ ] **Wave 2 — Characterization Safety Net:** Isolated test-only worktrees lock in under-tested edge cases; merged sequentially into `integration/refactor`.
- [ ] **Wave 3 — Parallel Disjoint Structural Refactoring:** 12 sibling worktrees (`refactor/shard-01` .. `refactor/shard-12`) with strict mechanical allowlist enforcement.
- [ ] **Wave 4 — Hostile Diff Cross-Audit & Sequential Merge Gate:** 12 fresh `--agent plan` reviewers inspect every hunk; revert all `DRIFT_RISK`; merge shards sequentially with full verification gate after every merge.

## Baseline Metrics (Wave 0 — `18b65bd`)

| Verification Layer | Command | Baseline Result | Warnings / Errors |
| :--- | :--- | :--- | :--- |
| Tracked files (`git ls-files`) | `git ls-files \| wc -l` | 382 total (313 auditable code/test + 69 config/contract/asset/doc/lockfile) | — |
| Root contract check | `python3 scripts/ci/check_contracts.py` | PASS (9 fixtures + Swift/iOS packaging) | 0 / 0 |
| Root Python CI tests | `python3 -m unittest discover -s scripts/ci -p "test_*.py" -v` | 29 passed, 0 failed | 0 / 0 |
| Backend contract check | `python3 backend/scripts/ci/check_contracts.py` | PASS (9 fixtures + TS backend route checks) | 0 / 0 |
| Backend Python CI tests | `python3 -m unittest discover -s backend/scripts/ci -p "test_*.py" -v` | 8 passed, 0 failed | 0 / 0 |
| Shell syntax + YAML validation | `bash -n ...` + YAML safe_load | PASS | 0 / 0 |
| Swift syntax parse | `make swift-parse` | PASS (173 `.swift` files) | 0 / 0 |
| `KhuuCore` SwiftPM build & tests | `make khuucore-test` | 301 passed (298 Swift Testing in 39 suites + 3 XCTest), 0 failed | 0 / 0 |
| Backend static analysis & lint | `(cd backend && npm run lint)` (`tsc`, `oxlint --type-aware`, `eslint`) | PASS (128 files) | 0 / 0 |
| Backend offline eval gate | `(cd backend && npm run eval:gate)` | PASS (7/7 checks, 171 cases, 175 refs) | 0 / 0 |
| Backend server tests | `tsx --test "server/**/*.test.ts"` | 702 passed, 0 failed | 0 / 0 |
| Backend eval tests | `tsx --test "evals/**/*.test.ts"` | 64 passed, 0 failed | 0 / 0 |
| **Total Local Automated Tests** | `make test-all && (cd backend && npm run lint && npm run eval:gate && npm test)` | **1,104 tests + 7 eval gate checks + 2 contract suites PASS** | **0 warnings, 0 errors** |

## Shard Tip SHAs & Status

| Shard | Scope | Wave 1 Audit | Wave 2 Tests | Wave 3 Branch Tip | Wave 4 Audit | Merged |
| :--- | :--- | :---: | :---: | :---: | :---: | :---: |
| `shard-01` | iOS App, Storage, Protocol, CarPlay, Shared, Widgets + tests | pending | pending | — | pending | no |
| `shard-02` | iOS Audio engine, pipelines, coordinators + tests | pending | pending | — | pending | no |
| `shard-03` | iOS Session, FaceToFace, Gathering + tests | pending | pending | — | pending | no |
| `shard-04` | iOS Walkie, Settings, DesignSystem + tests | pending | pending | — | pending | no |
| `shard-05` | `Packages/KhuuCore` Core + Core tests | pending | pending | — | pending | no |
| `shard-06` | `Packages/KhuuCore` Live, Gathering, Reducers, Walkie + tests | pending | pending | — | pending | no |
| `shard-07` | Backend HTTP/Security/Walkie/Metrics/Voices/Clients + CI/Release scripts | pending | pending | — | pending | no |
| `shard-08` | Backend TranslationService + Soniox STT/TTS/VoiceClone + tests | pending | pending | — | pending | no |
| `shard-09` | Backend LiveBridge, OutputGate, Direct Gemini Bridges, LiveTranslators + tests | pending | pending | — | pending | no |
| `shard-10` | Backend UnifiedLiveBridge + test suite | pending | pending | — | pending | no |
| `shard-11` | Backend Shared Logic Part A (Soniox, Gathering, Audio, Calibration, DevSettings) + tests | pending | pending | — | pending | no |
| `shard-12` | Backend Shared Logic Part B (Types, Models, Protocol, Guardrail, Register, Prompts, Walkie, Resilience, Telemetry) + Evals | pending | pending | — | pending | no |
