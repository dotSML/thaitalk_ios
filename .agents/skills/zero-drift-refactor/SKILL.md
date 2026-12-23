---
name: zero-drift-refactor
description: Exhaustive 6-worker repository-wide structural refactoring that leaves no stone unturned while preserving strict runtime behavioral equivalence. Use whenever the user asks to clean up, polish, audit, or refactor the whole project/codebase without changing business logic.
---

# Zero-Drift Swarm Refactor Protocol (4-Wave, 6 OpenCode CLI Workers)

This playbook executes an exhaustive, repository-wide structural cleanup across `thaitalk_ios` using **6 concurrent stateless `opencode run` workers** on `opencode-go/deepseek-v4.1-flash#max` (max reasoning effort, staying safely below OpenCode Go's 20-request concurrency ceiling) while guaranteeing **strict runtime behavioral equivalence (zero drift)**.

All worker dispatches MUST follow the hardened bash protocol, `swarmtop` telemetry hooks (`swarmtop --set-ceo --max-workers 6`, `pid-XX`, `exit-XX`), 5-part prompt template, and canonical verification commands defined in root `GEMINI.md`:
- **CEO Phase Breadcrumb (run at each wave, synthesis step, and merge gate):**
  ```bash
  swarmtop --set-ceo "Wave X: <Short Phase>" "<What CEO is currently doing>" --swarm-dir "$SWARM_DIR" --max-workers 6
  ```
- **Read-only Scout / Hostile Reviewer (slot `01`..`06`):**
  ```bash
  (cd "/target/repo-or-worktree" && \
    OPENCODE_DISABLE_CLAUDE_CODE_SKILLS=true \
    OPENCODE_DISABLE_PROJECT_CONFIG=true \
    OPENCODE_DISABLE_FILEWATCHER=true \
    opencode run --archived --agent plan --model "opencode-go/deepseek-v4.1-flash#max" \
    "$(cat "$SWARM_DIR/prompt-01.md")" < /dev/null > "$SWARM_DIR/out-01.log" 2>&1; \
    echo $? > "$SWARM_DIR/exit-01") &
  echo $! > "$SWARM_DIR/pid-01"
  ```
- **Autonomous Read/Write Execution Worker (slot `01`..`06`):**
  ```bash
  (cd "/target/repo-or-worktree" && \
    OPENCODE_DISABLE_CLAUDE_CODE_SKILLS=true \
    OPENCODE_DISABLE_PROJECT_CONFIG=true \
    OPENCODE_DISABLE_FILEWATCHER=true \
    opencode run --archived --auto --agent build --model "opencode-go/deepseek-v4.1-flash#max" \
    "$(cat "$SWARM_DIR/prompt-01.md")" < /dev/null > "$SWARM_DIR/out-01.log" 2>&1; \
    echo $? > "$SWARM_DIR/exit-01") &
  echo $! > "$SWARM_DIR/pid-01"
  ```
- **Canonical Full Local Verification Gate:**
  ```bash
  make test-all && (cd backend && npm run lint && npm run eval:gate && npm test)
  ```
- **Sibling Worktrees Root:** `../thaitalk_ios-worktrees`

---

## Core Posture & Guardrails

### Budget & Coverage Posture
- **Do not optimize for token scarcity.**
- Across Wave 1, the 6 scouts MUST read **100% of tracked non-generated source and test files line-by-line** without skimming, sampling, or skipping long files.
- Exclude only binary assets, lockfiles (`package-lock.json`), compiled/generated outputs (`dist/`, `.build/`, `*.xcassets`), and static fixture data where structural code refactoring does not apply (though fixtures/contracts must still be checked for contract coupling).

### In-Scope ("Leave No Stone Unturned")
1. Remove dead/unreachable private code, unused private helpers, unused variables, and unused imports.
2. Split oversized "god functions" into cohesive, single-responsibility **private** helpers within the same file/module.
3. Clarify obscure local variable, parameter, and private helper names for readability.
4. Extract repeated or opaque magic literals into well-named **private** constants.
5. Flatten deep nesting into early-return guard clauses **ONLY** when evaluation order, short-circuiting, and side-effect order are provably 100% identical.
6. Tighten explicit types and immutability (`let` over `var`, `readonly`, explicit return/local types) without weakening or altering runtime coercions or serialization.
7. Resolve compiler, `tsc`, `oxlint`, `eslint`, and Swift 6 strict-concurrency warnings **without** adding blind suppression directives (`@ts-ignore`, `eslint-disable`, `nonisolated(unsafe)` hacks, etc.).
8. Delete stale/misleading comments, commented-out dead blocks, and leftover debug prints.
9. DRY repetitive test setup/boilerplate into local test helpers **without** removing, loosening, or weakening any assertion or edge-case input.

### Hard Red Lines (ZERO Tolerance for Drift)
Workers MUST make **zero** changes to:
- Domain math, scoring, audio/PCM calculations, or numeric formulas (including rounding, clamping, precision, and floating-point operation order).
- Filter, routing, gating, or validation predicates and boundary comparisons (`<` vs `<=`, truthiness, regexes).
- Side-effect order, state mutation order, or operand evaluation order.
- Async/concurrency primitives, actor isolation boundaries, task cancellation semantics, locks, queues, debounce/throttle windows, or timing behavior.
- Retry counts, backoff curves, circuit-breaker thresholds, or timeout durations.
- Error types, error codes, thrown vs. swallowed error semantics, HTTP status codes, or WebSocket close codes.
- Null, `nil`, `undefined`, or empty-string/empty-collection fallback values.
- Wire, JSON, WebSocket frame, REST, SQL, plist, entitlements, or CLI schemas (including `contracts/**` and cross-platform Swift/Node protocol contracts).
- Dependency versions (`package.json`, `package-lock.json`, `Package.swift`, `project.yml` settings).
- Cross-module `public` / `open` / `exported` signatures, symbols, or barrel re-exports.

### Hands-Off Bug Policy
- Workers MUST **NOT** fix apparent runtime bugs, edge-case flaws, or subtle logic defects if fixing them changes observable behavior on **any** input.
- Preserve exact existing runtime behavior (bug-for-bug equivalence) and record the finding with exact `file:line`, observed behavior, and reproduction hypothesis for inclusion in `AUDIT_SUSPECTED_BUGS.md`.

---

## Wave 0: Baseline Lock (CEO Direct)

1. Verify clean working tree (`git status --short`). Do not proceed over dirty uncommitted changes without user approval.
2. Create and checkout the integration branch from current `HEAD`:
   ```bash
   git checkout -b integration/refactor
   ```
3. Run the full canonical verification suite directly as CEO:
   ```bash
   make test-all && (cd backend && npm run lint && npm run eval:gate && npm test)
   ```
4. Record exact baseline counts (contract checks, Python CI unit tests, Swift parse file count, `KhuuCore` SwiftPM tests, `tsc`/`oxlint`/`eslint` errors, eval gate status, backend `server` & `evals` test counts).
5. **Hard Gate:** If **anything** in Wave 0 is red, **STOP immediately** and report the baseline failure to the user. Never refactor on top of a broken baseline.

---

## Wave 1: 100% Read-Only Audit (6 `--agent plan` Workers)

1. Enumerate every tracked source and test file with `git ls-files` and partition **100%** of non-generated source/test files across **6 balanced shards** (`shard-01` .. `shard-06`), grouping related files in the same directory/module together where possible (`Khuu/`, `KhuuWidgets/`, `KhuuTests/`, `Packages/KhuuCore/`, `backend/server/`, `backend/evals/`, `scripts/`). (If partitioning into 12 finer shards, run them in two sequential batches of 6 concurrent workers.)
2. Write 6 self-contained prompt files in `SWARM_DIR="/tmp/opencode-swarm-w1-$$"` instructing each `--agent plan` scout (`opencode run --archived --agent plan --model "opencode-go/deepseek-v4.1-flash#max"`) to read every assigned file **line-by-line** and return:
   - Concrete, line-referenced in-scope zero-drift refactor opportunities per file.
   - Public/exported symbols and cross-module contracts that must stay frozen.
   - Under-tested complex modules/branches needing characterization tests before refactoring (feeds Wave 2).
   - Suspected latent runtime bugs (`file:line` + reproduction hypothesis, hands-off).
   - Cross-module refactors that cannot stay within one shard (deferred).
3. Launch up to 6 `--agent plan` workers in parallel, `wait`, inspect every `out-XX.log`, and verify `git status --short` is completely clean.
4. Synthesize the scout reports as CEO:
   - Build a conflict-free **6-Shard Disjoint Ownership Plan** where every writable file belongs to at most one shard.
   - Freeze shared configuration, lockfiles, manifests, protocol contracts, and barrel files (`project.yml`, `Makefile`, `backend/Makefile`, `backend/package.json`, `backend/package-lock.json`, `backend/tsconfig.json`, `backend/.oxlintrc.json`, `Packages/KhuuCore/Package.swift`, `contracts/**`, `.github/workflows/**`, and index/barrel exports).
   - Write two tracking artifacts at repo root (or on `integration/refactor` as agreed):
     - `AUDIT_SUSPECTED_BUGS.md` — deduplicated list of all hands-off latent bugs with `file:line` and repro hypotheses.
     - `DEFERRED_CROSS_MODULE_REFACTORS.md` — cross-shard structural improvements deferred to follow-up work.

---

## Wave 2: Characterization Safety Net (Test Files Only)

Skip only if Wave 1 confirmed every complex refactor target already has high-confidence characterization coverage.

1. For each under-tested complex module flagged in Wave 1, spin up an isolated sibling worktree outside the repo:
   ```bash
   mkdir -p ../thaitalk_ios-worktrees
   git worktree add -b refactor/test-shard-01 ../thaitalk_ios-worktrees/test-shard-01 integration/refactor
   # If shard verifies backend/:
   ln -s "$(pwd)/backend/node_modules" ../thaitalk_ios-worktrees/test-shard-01/backend/node_modules
   ```
2. Dispatch `--auto --agent build` workers whose `OWNED FILES (STRICT ALLOWLIST)` contains **ONLY test files** (`KhuuTests/**`, `Packages/KhuuCore/Tests/**`, `backend/server/**/*.test.ts`, `backend/evals/**/*.test.ts`, `scripts/ci/test_*.py`, `backend/scripts/ci/test_*.py`).
3. Instruct workers to write deterministic characterization tests locking in **exact current edge-case behavior** (including boundary inputs, error shapes, null/empty fallbacks, and ordering) without touching any production file.
4. Mechanically verify every test shard before merging:
   ```bash
   git diff --name-only integration/refactor...refactor/test-shard-XX
   ```
   - **Hard Gate:** ZERO production files may appear in the diff. If any production file was touched, strip/revert it immediately.
5. Run the canonical verification suite inside each test worktree, merge green test shards sequentially into `integration/refactor`, re-run the full verification gate on `integration/refactor`, and remove all test worktrees + temporary branches:
   ```bash
   git worktree remove --force ../thaitalk_ios-worktrees/test-shard-XX
   git branch -d refactor/test-shard-XX
   ```

---

## Wave 3: Parallel Disjoint Refactoring (6 Sibling Worktrees)

1. Create 6 sibling worktrees branched from the updated `integration/refactor`:
   ```bash
   mkdir -p ../thaitalk_ios-worktrees
   for i in $(seq -w 1 6); do
     git worktree add -b "refactor/shard-$i" "../thaitalk_ios-worktrees/shard-$i" integration/refactor
     ln -s "$(pwd)/backend/node_modules" "../thaitalk_ios-worktrees/shard-$i/backend/node_modules"
   done
   ```
2. Write 6 self-contained 5-part prompts in `SWARM_DIR="/tmp/opencode-swarm-w3-$$"` embedding for each shard:
   - Exact Wave 1 refactor checklist for its files.
   - Strict `OWNED FILES` allowlist (zero overlap across shards).
   - Explicit frozen exports, protocol contracts, and all Hard Red Lines + Hands-Off Bug Policy.
   - Atomic commit requirement: make small logical commits on `refactor/shard-XX` as each file/group passes verification, reverting any failing hunk with `git checkout -- <file>`.
   - Exact verification commands to run before finishing (`make test-all`, backend `npm run lint && npm run eval:gate && npm test`).
3. Launch all 6 `--auto --agent build` workers concurrently against `../thaitalk_ios-worktrees/shard-01` .. `shard-06`, `wait`, and inspect every `out-XX.log`.
4. **Mechanical Allowlist Enforcement (CEO Direct):**
   For every shard `01` .. `06`:
   - Check uncommitted leftovers (`git -C ../thaitalk_ios-worktrees/shard-XX status --short`). Ensure `backend/node_modules` symlink is untracked/ignored (never committed).
   - Check all changed files against the shard's allowlist:
     ```bash
     git diff --name-only integration/refactor...refactor/shard-XX
     ```
   - Immediately revert/strip any out-of-allowlist file modifications in that worktree (`git checkout integration/refactor -- <offending-file>` and commit the strip).
   - Re-verify the shard passes its applicable test/lint checks.

---

## Wave 4: Hostile Diff Audit & Sequential Merge Gate

### Step 4A: 6 Fresh Adversarial Reviewers (`--agent plan`)
1. Generate full hunk-level diffs for each non-empty shard (`git diff integration/refactor...refactor/shard-XX`) and dispatch **6 fresh `--agent plan` hostile reviewers** concurrently (each pointed at `../thaitalk_ios-worktrees/shard-XX`).
2. Instruct each hostile reviewer to audit every diff hunk line-by-line alongside surrounding file context and emit a structured verdict per hunk:
   - `SAFE`: Provably equivalent across all valid, invalid, null/empty, concurrent, and error paths.
   - `DRIFT_RISK`: Any plausible divergence in math, predicate boundaries, evaluation/side-effect order, concurrency/timing, retries/timeouts, error types/codes, null/empty fallbacks, serialization/wire schemas, or public signatures — citing exact `file:line`, the offending hunk, and a concrete counterexample input.
3. For **every** `DRIFT_RISK` finding confirmed by the CEO (when in doubt, treat as `DRIFT_RISK` — zero-drift always beats aesthetic polish):
   - Revert or strip the risky hunk inside `../thaitalk_ios-worktrees/shard-XX`, commit the surgical revert, and re-run verification inside that worktree.

### Step 4B: Sequential Merge Gate (One Shard at a Time)
From the main repository on `integration/refactor`:
1. For `i` from `01` to `06`, merge **one branch at a time**:
   ```bash
   git merge --no-ff "refactor/shard-$i" -m "refactor(shard-$i): zero-drift structural cleanup"
   ```
2. After **every single shard merge**, run the full canonical verification suite:
   ```bash
   make test-all && (cd backend && npm run lint && npm run eval:gate && npm test)
   ```
   - If a merge breaks any check, diagnose and fix/revert immediately before merging shard `i+1`.
3. Immediately remove the merged worktree and delete its shard branch (cleaning the `backend/node_modules` symlink first if needed):
   ```bash
   rm -f "../thaitalk_ios-worktrees/shard-$i/backend/node_modules"
   git worktree remove --force "../thaitalk_ios-worktrees/shard-$i"
   git branch -d "refactor/shard-$i"
   ```
4. Once all shards are merged and `../thaitalk_ios-worktrees` is empty, remove the empty sibling worktree folder and clean up any `/tmp/opencode-swarm-*` directories.

### Step 4C: Executive Delta Report & Human Approval Gate
Deliver a concise executive summary to the user covering:
- Files audited (100% coverage count) vs. files refactored.
- Net LOC / complexity / warning reductions per shard.
- Characterization tests added in Wave 2.
- `DRIFT_RISK` hunks caught and reverted in Wave 4.
- Final verification counts compared against Wave 0 baseline (confirming zero regressions).
- Pointers to `AUDIT_SUSPECTED_BUGS.md` and `DEFERRED_CROSS_MODULE_REFACTORS.md`.
- **STOP on `integration/refactor` and wait for explicit human approval before merging or touching `main`.**
