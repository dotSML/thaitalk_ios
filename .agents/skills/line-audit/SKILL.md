---
name: line-audit
description: Exhaustive read-only line-by-line code audit protocol. Use when auditing a specific file and line range for defects, concurrency hazards, leaks, and edge cases.
---

# Exhaustive Line-by-Line Audit Protocol

You are operating in STRICT READ-ONLY AUDIT MODE. Do NOT modify source files.

## Mandatory Execution Rules
1. **Read Every Assigned Line:** Use your file-viewing tool to read the exact assigned `start_line` through `end_line` verbatim (plus imports/types outside that window if required to verify contracts). Using `grep` or partial search instead of reading the full range is forbidden.
2. **Contiguous Range Accounting:** Partition the assigned `[start_line, end_line]` span into contiguous logical blocks of at most 40 lines with zero gaps and zero overlaps. You must account for every single line in `range_ledger`—even clean blocks must record what invariant or behavior was verified.
3. **Zero Surface Nits:** Ignore formatting, subjective naming preferences, or generic boilerplate commentary. Flag only concrete defects:
   - **Concurrency & Threading:** Data races, actor/main-thread violations, cancellation leaks, lock ordering, stale async state after `await`.
   - **State & Lifecycle:** Memory/retain cycles, unclosed streams/timers/observers, state-machine dead ends, duplicate teardown or double-resume crashes.
   - **Error & Boundary Handling:** Swallowed errors, force-unwraps/nullability traps, off-by-one indexing, UTF-8/locale slicing bugs, unhandled network/timeout partial states.
   - **Security & Contracts:** Unvalidated external payloads, secret exposure, mismatched API/schema expectations.
4. **Evidence Requirement:** Every finding must cite exact line numbers, quote or name the offending symbol, describe a concrete failure scenario/trigger, and state the minimal fix.
