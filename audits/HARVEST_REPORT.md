# Harvest Report — Tests & Tools Deliverables

- **Date:** 2026-12-19
- **Base branch:** `integration/audit-fixes` @ `d9e4da0` (`chore(release): v1.9.71`; identical to `main` and `origin/main`)
- **Integration branch:** `integration/tests-and-tools`, created off `integration/audit-fixes`
- **Constraints observed:** no merge into `main`/`master`; no `git stash`; production source paths untouched.

## 1. Deliverable branch inspection & production-path audit

No deliverable branch contained edits to production source paths.

| Branch | Committed diff vs `main` | Worktree deliverable state | Production-path edits |
|---|---|---|---|
| `audit/mutation-tests` (`db37c16`) | 3 test files + `audits/mutation-report.md` (1,007 insertions) | clean (committed) | **None** |
| `audit/chaos-tests` (`f04dfd2`) | empty | untracked `KhuuTests/APIAndStreamChaosTests.swift`, `Packages/KhuuCore/Tests/KhuuCoreTests/StreamChaosTests.swift`, `audits/api-contracts.md` | **None** |
| `audit/property-tests` (`f04dfd2`) | empty | untracked `Packages/KhuuCore/Tests/KhuuCoreTests/PropertyTests/*.swift` (7 files) + `audits/test-gaps.md` | **None** |
| `audit/repo-docs` | branch not present locally | none | n/a (skipped) |
| `tools/*` | no local branches match | none | n/a (skipped) |

Exact `git diff main...<branch> --stat` evidence:

```text
### audit/mutation-tests
 .../KhuuCoreTests/MutationHardeningCoreTests.swift | 289 ++++++++++++++++++++
 .../MutationHardeningGatheringTests.swift          | 209 +++++++++++++++++++
 .../KhuuCoreTests/MutationHardeningLiveTests.swift | 215 +++++++++++++++++++
 audits/mutation-report.md                          | 294 +++++++++++++++++++++
 4 files changed, 1007 insertions(+)
### audit/chaos-tests
### audit/property-tests
### audit/repo-docs
(branch not present)
### tools/*
```

Other `audit/*` branches were also checked for stray production edits; all committed diffs were empty except `audit/triage` (audits/ docs only) and `audit/mutation-tests` (tests + report only). No untracked production file was found in any audit worktree.

## 2. Kept / dropped / skipped

### Kept

| Source | Path in integration branch | Tests | Notes |
|---|---|---:|---|
| `audit/mutation-tests` | `Packages/KhuuCore/Tests/KhuuCoreTests/MutationHardeningCoreTests.swift` | 23 | Unchanged; all pass. |
| `audit/mutation-tests` | `Packages/KhuuCore/Tests/KhuuCoreTests/MutationHardeningGatheringTests.swift` | 17 | Stale `GATH-21` removed (see drops). |
| `audit/mutation-tests` | `Packages/KhuuCore/Tests/KhuuCoreTests/MutationHardeningLiveTests.swift` | 14 | Stale `LIVE-06/07/08` removed (see drops). |
| `audit/chaos-tests` | `Packages/KhuuCore/Tests/KhuuCoreTests/StreamChaosTests.swift` | 12 | Adapted to current base contracts (see below); all pass. |
| `audit/chaos-tests` | `KhuuTests/APIAndStreamChaosTests.swift` | 9 | Deterministic, no sleeps/real sockets/network. Parse-checked with `swiftc -parse` via `make preflight`; **not executed locally** because this Linux host has no Xcode/iOS 26.2 SDK. Kept for iOS CI. |
| `audit/property-tests` | `Packages/KhuuCore/Tests/KhuuCoreTests/PropertyTests/SeededPRNG.swift` | — | Deterministic SplitMix64/property helpers. |
| `audit/property-tests` | `Packages/KhuuCore/Tests/KhuuCoreTests/PropertyTests/PCMCodecPropertyTests.swift` | 6 | All pass. |
| `audit/property-tests` | `Packages/KhuuCore/Tests/KhuuCoreTests/PropertyTests/LiveSessionLifecyclePropertyTests.swift` | 2 | Compile pattern adapted; fixed `BUG-001` disabled repro dropped. |
| `audit/property-tests` | `Packages/KhuuCore/Tests/KhuuCoreTests/PropertyTests/LiveTurnBufferPropertyTests.swift` | 4 enabled + 2 disabled | Shadow-model/metadata expectations adapted to v1.9.71; kept disabled `BUG-002`/`BUG-003` repros (still failing on base). |
| `audit/property-tests` | `Packages/KhuuCore/Tests/KhuuCoreTests/PropertyTests/UncertainTextSegmenterPropertyTests.swift` | 4 | Fixed `BUG-005`/`BUG-006` disabled repros dropped. |
| `audit/property-tests` | `Packages/KhuuCore/Tests/KhuuCoreTests/PropertyTests/WalkieLogicPropertyTests.swift` | 6 | Reconciler shadow model adapted; fixed `BUG-004` disabled repro dropped. |
| `audit/property-tests` | `Packages/KhuuCore/Tests/KhuuCoreTests/PropertyTests/WireSerializationPropertyTests.swift` | 8 | Ready-frame legacy `gemini-4-live` expectation adapted to canonical `gemini-live-1`. |
| — | `audits/HARVEST_REPORT.md` | — | This report. |

Kept totals (KhuuCore): **54 mutation + 12 chaos + 30 enabled property = 96 added passing tests**, plus **2 disabled BUG-002/003 repro tests** and **9 app-level XCTest tests parse-checked but not run locally**.

### Dropped / adapted

1. **`audit/mutation-tests` — `LIVE-06`, `LIVE-07`, `LIVE-08` dropped (compile failure on base).**
   - They call `LiveTranscriptLogic.detectPrimaryLanguage`, which no longer exists on `v1.9.71`; language detection moved to `LiveTurnLanguageResolver` and is covered by existing `LanguageResolverAndLifecycleTests` plus kept mutation test `CORE-22`.
   - Exact isolated compile output:
     ```text
     MutationHardeningLiveTests.swift:37:33: error: type 'LiveTranscriptLogic' has no member 'detectPrimaryLanguage'
     MutationHardeningLiveTests.swift:44:33: error: type 'LiveTranscriptLogic' has no member 'detectPrimaryLanguage'
     MutationHardeningLiveTests.swift:51:33: error: type 'LiveTranscriptLogic' has no member 'detectPrimaryLanguage'
     ```
2. **`audit/mutation-tests` — `GATH-21` dropped (stale expectation, fails on base).**
   - `GATH-21` asserts `SpeakerMemoryLogic.removeVocabulary` is case-sensitive, but base v1.9.71 intentionally makes removal case-insensitive (existing passing test: `DeadCoreApiTests.speakerMemoryCaseInsensitiveRemovalAndIds`).
   - Exact isolated failure:
     ```text
     ✘ Test "GATH-21 removeVocabulary remains case-sensitive" recorded an issue at MutationHardeningGatheringTests.swift:179:9: Expectation failed: updated.vocabulary == ["Khao Soi", "Laur"]
     ↳ updated.vocabulary == ["Khao Soi", "Laur"] → false
     ↳   updated.vocabulary → ["Laur"]
     ```
3. **`audit/chaos-tests` — `StreamChaosTests.swift` adapted to current base.**
   - Ready-frame pattern updated from 7 to 13 associated values (`ServerLiveFrame.ready` gained fields on base).
   - Two stale fail-closed expectations updated to current lazy-decoding contract (`snapshot` wrong room type and `messageCreated` missing id now decode to `.unknown(...)` instead of throwing; base has existing `WireFrameAndWalkieHardeningTests.walkieEventLazyDecoding` enforcing this).
   - Pre-adaptation failure:
     ```text
     StreamChaosTests.swift:67:18: error: missing patterns #8, #9, #10, #11, #12, #13 in enum associated value match
     ```
     After pattern fix, before stale-expectation fix:
     ```text
     ✘ Test "Malformed Walkie events and DTOs fail closed or degrade predictably" recorded an issue at StreamChaosTests.swift:18:25: Issue recorded
     ↳ Expected decode failure for snapshot with wrong room type
     ✘ Test "Malformed Walkie events and DTOs fail closed or degrade predictably" recorded an issue at StreamChaosTests.swift:18:25: Issue recorded
     ↳ Expected decode failure for messageCreated missing required message id
     ✘ Test run with 73 tests in 12 suites failed after 0.617 seconds with 2 issues.
     ```
4. **`audit/property-tests` — stale adaptations and duplicate repro drops.**
   - `LiveSessionLifecyclePropertyTests.swift`: `.start(let nextMode)` → `.start(let nextMode, _)` for v1.9.71's added `partnerLang` associated value. Dropped disabled `BUG-001` repro because base v1.9.71 fixes it (existing `LanguageResolverAndLifecycleTests` test `Lifecycle drained completion uses completed turnId instead of collapsing to zero` covers it).
   - `LiveTurnBufferPropertyTests.swift`: shadow model's drain expectation now includes provisional input; multi-turn speaker metadata expectation now follows base's coherent newest-speaker-tuple rule.
   - `WalkieLogicPropertyTests.swift`: reconciler shadow model now clears optimistic rows on snapshot/reconnect and bounds optimistic rows at `maxOptimisticCount` (32); dropped fixed `BUG-004` repro (existing `WireFrameAndWalkieHardeningTests.clientMessageIdASCIIAndInt64Safety` covers it).
   - `UncertainTextSegmenterPropertyTests.swift`: dropped fixed `BUG-005`/`BUG-006` disabled repros (existing `UncertainTextHardeningTests` covers both).
   - `WireSerializationPropertyTests.swift`: seeded ready expectation maps legacy `gemini-4-live` to canonical `gemini-live-1`.
   - Pre-curation property run (after compile fix):
     ```text
     ✘ Test run with 97 tests in 17 suites failed after 0.767 seconds with 4 issues.
     ```
     The four failures were the stale shadow/legacy expectations above; all now pass after adaptation.
5. **Branch audit prose reports (`audits/mutation-report.md`, `audits/api-contracts.md`, `audits/test-gaps.md`) not copied.** They contain pre-v1.9.71 counts/claims that are now stale (e.g., 6 open BUG repros, old Walkie decode semantics); this report is the authoritative harvest summary.
6. **Docs skipped:** `audit/repo-docs` does not exist; neither `AGENTS.proposed.md` nor `docs/architecture-invariants.md` exists anywhere in the repository branches/worktrees (`docs/` directory is absent), so there were no cited paths/commands to spot-check. No stale doc entries were found because no doc deliverable exists.
7. **Tooling skipped:** no `tools/*` branches exist and no `scripts/checks/*` deliverable exists; no scripts were added. Existing repo tooling was smoke-tested via `make preflight` (see below).

## 3. Exact verification commands / outputs

All KhuuCore runs were executed in the `integration/tests-and-tools` worktree with `swift test --package-path Packages/KhuuCore` on Swift 6.4.3 (Linux x86_64).

### Baseline (integration base before adding tests)

```text
✔ Test run with 61 tests in 11 suites passed after 0.617 seconds.
```

### Isolated suite runs (before curation / adaptation)

Mutation Core+Gathering (Live excluded due to compile errors above):

```text
✘ Test "GATH-21 removeVocabulary remains case-sensitive" failed after 0.003 seconds with 1 issue.
✘ Suite "Mutation hardening — Gathering" failed after 0.005 seconds with 1 issue.
✘ Test run with 102 tests in 13 suites failed after 0.631 seconds with 1 issue.
```

Mutation Live with stale `LIVE-06/07/08` removed:

```text
✔ Test run with 75 tests in 12 suites passed after 0.631 seconds.
```

Chaos Core after pattern/contract adaptation (included in final run below); pre-adaptation results recorded above.

Property tests before curation:

```text
✘ Test run with 97 tests in 17 suites failed after 0.767 seconds with 4 issues.
```

### Final combined suite

```text
➜ Test "BUG-003: single-turn drain trimming keeps uncertain spans within the trimmed input" skipped: "BUG-003: single-turn completeTurnOrDrain returns unclamped spans relative to untrimmed input"
➜ Test "BUG-002: multi-turn drain subtracts leading trim from an already-clamped span end" skipped: "BUG-002: span end is computed after clamping to trimmed length, shrinking by leadingTrimUtf16"
✔ Test run with 159 tests in 21 suites passed after 0.754 seconds.
```

### Repro tests for still-open bugs (temporarily enabled to verify they still fail on base)

```text
✘ Test "BUG-003: single-turn drain trimming keeps uncertain spans within the trimmed input" recorded an issue at LiveTurnBufferPropertyTests.swift:694:13: Expectation failed: span.end <= length
↳ span.end → 7
↳ length → 5
✘ Test "BUG-003: single-turn drain trimming keeps uncertain spans within the trimmed input" recorded an issue at LiveTurnBufferPropertyTests.swift:692:13: Expectation failed: span.start >= 0
↳ span.start → -5
✘ Test "BUG-002: multi-turn drain subtracts leading trim from an already-clamped span end" recorded an issue at LiveTurnBufferPropertyTests.swift:716:9: Expectation failed: completed.uncertainSpans?.first?.end == 5
↳ completed.uncertainSpans?.first?.end → 3
✘ Test "BUG-002: multi-turn drain subtracts leading trim from an already-clamped span end" failed after 0.117 seconds with 1 issue.
✘ Test run with 159 tests in 21 suites failed after 0.763 seconds with 3 issues.
```

### Repo preflight / parse / self-tests

`make preflight` in the integration worktree (exact final lines):

```text
Contract validation PASSED (9 fixtures + Swift/iOS packaging checks).
Ran 17 tests in 0.241s
OK
Contract validation PASSED (9 fixtures + TS backend route checks).
Ran 8 tests in 0.183s
OK
bash -n scripts/linux/*.sh
[INFO] shellcheck not installed locally; enforced in GitHub Actions CI.
YAML/JSON validation PASSED.
Swift parse check PASSED.
PREFLIGHT_STATUS=0
```

`swiftc -parse KhuuTests/APIAndStreamChaosTests.swift Packages/KhuuCore/Tests/KhuuCoreTests/StreamChaosTests.swift` exited `0`.

## 4. Open bugs exposed by kept repro tests (backlog status)

Kept repro tests remain disabled with clear `BUG-00x` labels so the suite stays green; both still fail when enabled against `v1.9.71` and remain open in `audit/triage`'s `audits/PRIORITIZED_BACKLOG.md`:

| Backlog ID | Backlog status | Component / failure | Repro test kept |
|---|---|---|---|
| `BUG-002` | Wave 2 — `W2-CORE-TURNBUFFER` (after W1-IOS; shares `LiveTurnBuffer`) | `LiveTurnBuffer.completeTurnOrDrain` multi-turn drain clamps span end to trimmed length then subtracts leading trim again; expected end `5`, actual `3` | `LiveTurnBufferPropertyTests.swift` — `BUG-002: multi-turn drain subtracts leading trim from an already-clamped span end` (disabled) |
| `BUG-003` | Wave 2 — `W2-CORE-TURNBUFFER` (after W1-IOS) | Single-turn drain returns raw unnormalized spans (`start=-5`, `end=7` for trimmed input length `5`) | `LiveTurnBufferPropertyTests.swift` — `BUG-003: single-turn drain trimming keeps uncertain spans within the trimmed input` (disabled) |

Previously reported `BUG-001`, `BUG-004`, `BUG-005`, and `BUG-006` are fixed on base `v1.9.71` and covered by existing tests; their disabled repro duplicates were dropped as stale/redundant (see §2.4).
