"""Reusable dynamic workflow script for exhaustive read-only line-by-line code audits.

Run via Antigravity `run_workflow`:
    run_workflow(
        ScriptPath="/home/stenml/code/thaitalk_ios/scripts/carbon_line_audit.py",
        Description="Run resumable Carbon line-by-line code audit from .audit/manifest.json",
    )

Optional `Args` overrides:
    - manifest_path (str): path to manifest JSON (default: ".audit/manifest.json")
    - files_dir (str): per-window JSON cache directory (default: ".audit/files")
    - report_path (str): aggregated markdown report path (default: ".audit/CARBON_AUDIT_REPORT.md")
    - batch_size (int): max concurrent research workers per batch (default: 3)
"""

import json
import os
import re
from pathlib import Path

try:
    _RAW_ARGS = args  # type: ignore[name-defined]
except NameError:
    _RAW_ARGS = None
WORKFLOW_ARGS = _RAW_ARGS if isinstance(_RAW_ARGS, dict) else {}

try:
    _WORKSPACES = WORKSPACES  # type: ignore[name-defined]
except NameError:
    _WORKSPACES = ()
WORKSPACE_ROOT = Path(_WORKSPACES[0]).resolve() if _WORKSPACES else Path.cwd().resolve()

MANIFEST_PATH = WORKSPACE_ROOT / str(WORKFLOW_ARGS.get("manifest_path", ".audit/manifest.json"))
FILES_DIR = WORKSPACE_ROOT / str(WORKFLOW_ARGS.get("files_dir", ".audit/files"))
INCOMPLETE_DIR = WORKSPACE_ROOT / ".audit/incomplete"
REPORT_PATH = WORKSPACE_ROOT / str(WORKFLOW_ARGS.get("report_path", ".audit/CARBON_AUDIT_REPORT.md"))
BATCH_SIZE = max(1, int(WORKFLOW_ARGS.get("batch_size", 3)))

SEVERITY_RANK = {
    "critical": 0,
    "high": 1,
    "medium": 2,
    "low": 3,
}

AUDIT_SCHEMA = {
    "type": "object",
    "additionalProperties": False,
    "required": [
        "path",
        "audited_start",
        "audited_end",
        "range_ledger",
        "findings",
    ],
    "properties": {
        "path": {
            "type": "string",
            "description": "Repository-relative path of the audited file.",
        },
        "audited_start": {
            "type": "integer",
            "description": "First line number audited (must equal assigned start_line).",
        },
        "audited_end": {
            "type": "integer",
            "description": "Last line number audited, inclusive (must equal assigned end_line).",
        },
        "range_ledger": {
            "type": "array",
            "description": (
                "Contiguous partition of [start_line, end_line] into logical blocks "
                "of at most 40 lines with zero gaps and zero overlaps."
            ),
            "items": {
                "type": "object",
                "additionalProperties": False,
                "required": ["start", "end", "verified_summary"],
                "properties": {
                    "start": {"type": "integer"},
                    "end": {"type": "integer"},
                    "verified_summary": {"type": "string"},
                },
            },
        },
        "findings": {
            "type": "array",
            "description": "Concrete defects discovered in [start_line, end_line] (empty if clean).",
            "items": {
                "type": "object",
                "additionalProperties": False,
                "required": [
                    "severity",
                    "category",
                    "line_start",
                    "line_end",
                    "trigger_scenario",
                    "fix",
                ],
                "properties": {
                    "severity": {
                        "type": "string",
                        "enum": ["critical", "high", "medium", "low"],
                    },
                    "category": {"type": "string"},
                    "line_start": {"type": "integer"},
                    "line_end": {"type": "integer"},
                    "trigger_scenario": {"type": "string"},
                    "fix": {"type": "string"},
                },
            },
        },
    },
}


def _is_strict_int(value) -> bool:
    return isinstance(value, int) and not isinstance(value, bool)


def _normalize_rel_path(raw_path: str) -> str:
    cleaned = raw_path.strip().replace("\\", "/")
    while cleaned.startswith("./"):
        cleaned = cleaned[2:]
    return cleaned


def _sanitize_token(raw: str) -> str:
    if raw.endswith(".json"):
        raw = raw[:-5]
    sanitized = re.sub(r"[^A-Za-z0-9._-]+", "__", raw.strip()).strip("_.")
    return sanitized or "window"


def _compute_sanitized_id(entry: dict, path: str, start_line: int, end_line: int) -> str:
    explicit = entry.get("sanitized_id") or entry.get("id")
    if isinstance(explicit, str) and explicit.strip():
        return _sanitize_token(explicit)
    safe_path = _sanitize_token(path)
    return f"{safe_path}__L{start_line:05d}-L{end_line:05d}"


def _atomic_write_text(dest: Path, content: str) -> None:
    dest.parent.mkdir(parents=True, exist_ok=True)
    tmp_path = dest.with_name(f".{dest.name}.tmp.{os.getpid()}")
    tmp_path.write_text(content, encoding="utf-8")
    os.replace(tmp_path, dest)


def _atomic_write_json(dest: Path, payload: dict) -> None:
    _atomic_write_text(dest, json.dumps(payload, indent=2, ensure_ascii=False) + "\n")


def load_manifest(manifest_path: Path) -> list[dict]:
    if not manifest_path.is_file():
        raise FileNotFoundError(
            f"Audit manifest not found at {manifest_path}. "
            "Create .audit/manifest.json before running scripts/carbon_line_audit.py."
        )

    raw = json.loads(manifest_path.read_text(encoding="utf-8"))
    if isinstance(raw, list):
        raw_items = raw
    elif isinstance(raw, dict):
        raw_items = None
        for key in ("items", "windows", "ranges", "chunks", "entries", "files"):
            candidate = raw.get(key)
            if isinstance(candidate, list):
                raw_items = candidate
                break
        if raw_items is None:
            raise ValueError(
                f"Unsupported manifest object structure in {manifest_path}; "
                "expected a JSON array or an object containing an 'items'/'windows' array."
            )
    else:
        raise ValueError(f"Unsupported manifest root type in {manifest_path}: {type(raw).__name__}")

    normalized: list[dict] = []
    seen_ids: set[str] = set()
    for idx, entry in enumerate(raw_items):
        if not isinstance(entry, dict):
            raise ValueError(f"Manifest item at index {idx} must be a JSON object.")
        raw_path = entry.get("path") or entry.get("file") or entry.get("file_path")
        if not isinstance(raw_path, str) or not raw_path.strip():
            raise ValueError(f"Manifest item at index {idx} is missing a valid 'path' string.")
        path = _normalize_rel_path(raw_path)

        start_val = entry.get("start_line", entry.get("start"))
        end_val = entry.get("end_line", entry.get("end"))
        if not (_is_strict_int(start_val) and _is_strict_int(end_val)):
            raise ValueError(
                f"Manifest item {idx} ({path}) must specify integer 'start_line' and 'end_line'."
            )
        if start_val < 1 or end_val < start_val:
            raise ValueError(
                f"Manifest item {idx} ({path}) has invalid line range [{start_val}, {end_val}]."
            )

        sanitized_id = _compute_sanitized_id(entry, path, start_val, end_val)
        if sanitized_id in seen_ids:
            sanitized_id = f"{sanitized_id}__{idx:04d}"
        seen_ids.add(sanitized_id)

        normalized.append(
            {
                "index": idx,
                "sanitized_id": sanitized_id,
                "path": path,
                "start_line": start_val,
                "end_line": end_val,
                "output_path": FILES_DIR / f"{sanitized_id}.json",
            }
        )
    return normalized


def _compress_lines_to_ranges(lines: list[int]) -> list[tuple[int, int]]:
    if not lines:
        return []
    ordered = sorted(set(lines))
    ranges: list[tuple[int, int]] = []
    run_start = ordered[0]
    run_end = ordered[0]
    for line_no in ordered[1:]:
        if line_no == run_end + 1:
            run_end = line_no
        else:
            ranges.append((run_start, run_end))
            run_start = line_no
            run_end = line_no
    ranges.append((run_start, run_end))
    return ranges


def _format_ranges(ranges: list[tuple[int, int]]) -> str:
    if not ranges:
        return "none"
    return ", ".join(f"{s}" if s == e else f"{s}-{e}" for s, e in ranges)


def validate_report(report: dict, expected_path: str, start_line: int, end_line: int) -> dict:
    issues: list[str] = []
    if not isinstance(report, dict):
        return {
            "ok": False,
            "issues": ["Worker result is not a JSON object."],
            "missing_ranges": [(start_line, end_line)],
        }

    audited_start = report.get("audited_start")
    audited_end = report.get("audited_end")
    if audited_start != start_line:
        issues.append(f"audited_start={audited_start!r} != expected start_line={start_line}")
    if audited_end != end_line:
        issues.append(f"audited_end={audited_end!r} != expected end_line={end_line}")

    reported_path = _normalize_rel_path(str(report.get("path", "")))
    if reported_path != expected_path:
        issues.append(f"path={reported_path!r} != expected path={expected_path!r}")

    ledger = report.get("range_ledger")
    if not isinstance(ledger, list) or not ledger:
        issues.append("range_ledger is empty or not an array.")
        return {
            "ok": False,
            "issues": issues,
            "missing_ranges": [(start_line, end_line)],
        }

    valid_blocks: list[tuple[int, int, str]] = []
    for idx, block in enumerate(ledger):
        if not isinstance(block, dict):
            issues.append(f"range_ledger[{idx}] is not an object.")
            continue
        b_start = block.get("start")
        b_end = block.get("end")
        summary = block.get("verified_summary")
        if not (_is_strict_int(b_start) and _is_strict_int(b_end)):
            issues.append(f"range_ledger[{idx}] has non-integer start/end.")
            continue
        if b_start > b_end:
            issues.append(f"range_ledger[{idx}] has start ({b_start}) > end ({b_end}).")
            continue
        if not isinstance(summary, str) or not summary.strip():
            issues.append(f"range_ledger[{idx}] ({b_start}-{b_end}) has empty verified_summary.")
            continue
        valid_blocks.append((b_start, b_end, summary.strip()))

    covered_lines: set[int] = set()
    for b_start, b_end, _ in valid_blocks:
        clamped_start = max(start_line, b_start)
        clamped_end = min(end_line, b_end)
        if clamped_start <= clamped_end:
            covered_lines.update(range(clamped_start, clamped_end + 1))

    missing_lines = [
        line_no for line_no in range(start_line, end_line + 1) if line_no not in covered_lines
    ]
    missing_ranges = _compress_lines_to_ranges(missing_lines)
    if missing_ranges:
        issues.append(f"Missing unaudited lines in [{start_line}, {end_line}]: {_format_ranges(missing_ranges)}")

    sorted_blocks = sorted(valid_blocks, key=lambda item: (item[0], item[1]))
    if not sorted_blocks:
        issues.append("No valid blocks in range_ledger.")
    else:
        if sorted_blocks[0][0] != start_line:
            issues.append(
                f"First range_ledger block starts at {sorted_blocks[0][0]} instead of {start_line}."
            )
        if sorted_blocks[-1][1] != end_line:
            issues.append(
                f"Last range_ledger block ends at {sorted_blocks[-1][1]} instead of {end_line}."
            )
        for prev_block, curr_block in zip(sorted_blocks, sorted_blocks[1:]):
            if curr_block[0] > prev_block[1] + 1:
                issues.append(
                    f"Gap between range_ledger blocks {prev_block[0]}-{prev_block[1]} "
                    f"and {curr_block[0]}-{curr_block[1]}."
                )
            elif curr_block[0] <= prev_block[1]:
                issues.append(
                    f"Overlap between range_ledger blocks {prev_block[0]}-{prev_block[1]} "
                    f"and {curr_block[0]}-{curr_block[1]}."
                )

    return {
        "ok": len(issues) == 0,
        "issues": issues,
        "missing_ranges": missing_ranges,
    }


def _dedupe_findings(findings_lists: list[list]) -> list[dict]:
    deduped: list[dict] = []
    seen: set[tuple] = set()
    for findings in findings_lists:
        if not isinstance(findings, list):
            continue
        for item in findings:
            if not isinstance(item, dict):
                continue
            severity = str(item.get("severity", "")).lower().strip()
            if severity not in SEVERITY_RANK:
                continue
            line_start = item.get("line_start")
            line_end = item.get("line_end")
            if not (_is_strict_int(line_start) and _is_strict_int(line_end)):
                continue
            normalized_item = {
                "severity": severity,
                "category": str(item.get("category", "")).strip(),
                "line_start": line_start,
                "line_end": max(line_start, line_end),
                "trigger_scenario": str(item.get("trigger_scenario", "")).strip(),
                "fix": str(item.get("fix", "")).strip(),
            }
            key = (
                normalized_item["severity"],
                normalized_item["category"],
                normalized_item["line_start"],
                normalized_item["line_end"],
                normalized_item["trigger_scenario"],
                normalized_item["fix"],
            )
            if key not in seen:
                seen.add(key)
                deduped.append(normalized_item)
    return deduped


def merge_reprompt_reports(
    first_report: dict,
    second_report: dict,
    expected_path: str,
    start_line: int,
    end_line: int,
) -> dict:
    """Prefer second_report if it already passes full-window validation; otherwise
    stitch Turn 1 + Turn 2 blocks across [start_line, end_line] without fabricating lines.
    """
    merged_findings = _dedupe_findings(
        [first_report.get("findings", []), second_report.get("findings", [])]
    )

    direct_candidate = {
        "path": expected_path,
        "audited_start": second_report.get("audited_start"),
        "audited_end": second_report.get("audited_end"),
        "range_ledger": second_report.get("range_ledger", []),
        "findings": merged_findings,
    }
    if validate_report(direct_candidate, expected_path, start_line, end_line)["ok"]:
        return direct_candidate

    # Line-level ownership stitch (Turn 2 overrides Turn 1 on overlapping lines;
    # never invents owners for lines neither turn audited).
    line_owner: dict[int, tuple[int, int, str]] = {}
    for turn_rank, report in ((1, first_report), (2, second_report)):
        ledger = report.get("range_ledger", [])
        if not isinstance(ledger, list):
            continue
        for block_idx, block in enumerate(ledger):
            if not isinstance(block, dict):
                continue
            b_start = block.get("start")
            b_end = block.get("end")
            summary = block.get("verified_summary")
            if not (_is_strict_int(b_start) and _is_strict_int(b_end)) or b_start > b_end:
                continue
            if not isinstance(summary, str) or not summary.strip():
                continue
            clamped_start = max(start_line, b_start)
            clamped_end = min(end_line, b_end)
            for line_no in range(clamped_start, clamped_end + 1):
                line_owner[line_no] = (turn_rank, block_idx, summary.strip())

    stitched_ledger: list[dict] = []
    cur_start: int | None = None
    cur_end: int | None = None
    cur_tag: tuple[int, int] | None = None
    cur_summary: str | None = None

    for line_no in range(start_line, end_line + 1):
        owner = line_owner.get(line_no)
        if owner is None:
            if cur_start is not None and cur_end is not None and cur_summary is not None:
                stitched_ledger.append(
                    {"start": cur_start, "end": cur_end, "verified_summary": cur_summary}
                )
            cur_start = None
            cur_end = None
            cur_tag = None
            cur_summary = None
            continue

        tag = (owner[0], owner[1])
        summary = owner[2]
        if (
            cur_start is not None
            and cur_end is not None
            and cur_tag == tag
            and (line_no - cur_start + 1) <= 40
        ):
            cur_end = line_no
        else:
            if cur_start is not None and cur_end is not None and cur_summary is not None:
                stitched_ledger.append(
                    {"start": cur_start, "end": cur_end, "verified_summary": cur_summary}
                )
            cur_start = line_no
            cur_end = line_no
            cur_tag = tag
            cur_summary = summary

    if cur_start is not None and cur_end is not None and cur_summary is not None:
        stitched_ledger.append(
            {"start": cur_start, "end": cur_end, "verified_summary": cur_summary}
        )

    all_covered = len(line_owner) == (end_line - start_line + 1)
    return {
        "path": expected_path,
        "audited_start": start_line if all_covered else second_report.get("audited_start"),
        "audited_end": end_line if all_covered else second_report.get("audited_end"),
        "range_ledger": stitched_ledger,
        "findings": merged_findings,
    }


def build_initial_prompt(item: dict) -> str:
    path = item["path"]
    start_line = item["start_line"]
    end_line = item["end_line"]
    abs_target = WORKSPACE_ROOT / path
    abs_skill = WORKSPACE_ROOT / ".agents/skills/line-audit/SKILL.md"
    return (
        f"Audit `{path}` lines {start_line}..{end_line} using the `line-audit` skill.\n\n"
        f"Mandatory procedure:\n"
        f"1. Read and activate the `line-audit` skill instructions at `{abs_skill}` first via `read_file`.\n"
        f"2. Read `{abs_target}` from `StartLine={start_line}` through `EndLine={end_line}` verbatim "
        f"via `read_file` (and read imports, referenced types, or callers outside that window if needed "
        f"to verify contracts).\n"
        f"3. Partition the exact span `[{start_line}, {end_line}]` into contiguous logical blocks of "
        f"at most 40 lines each in `range_ledger` with ZERO gaps and ZERO overlaps:\n"
        f"   - First block `start` MUST equal `{start_line}`.\n"
        f"   - Each next block `start` MUST equal `previous.end + 1`.\n"
        f"   - Last block `end` MUST equal `{end_line}`.\n"
        f"   - Every block (including clean blocks) MUST state the concrete invariant/behavior verified.\n"
        f"4. Flag ONLY concrete defects (concurrency/threading, state/lifecycle leaks, error/boundary traps, "
        f"security/contract mismatches). Zero formatting or style nits.\n"
        f"5. You MUST call the `finish` tool (do not end with plain text alone) conforming strictly to the JSON Schema:\n"
        f'   - `path`: "{path}"\n'
        f"   - `audited_start`: {start_line}\n"
        f"   - `audited_end`: {end_line}\n"
        f"   - `range_ledger` and `findings`."
    )


def build_reprompt(item: dict, validation: dict) -> str:
    path = item["path"]
    start_line = item["start_line"]
    end_line = item["end_line"]
    abs_target = WORKSPACE_ROOT / path
    missing_text = _format_ranges(validation["missing_ranges"])
    issues_bullets = "\n".join(f"- {issue}" for issue in validation["issues"])
    return (
        f"Coverage verification FAILED for `{path}` [{start_line}, {end_line}]:\n"
        f"{issues_bullets}\n\n"
        f"Missing line ranges that still require line-by-line audit: {missing_text}.\n\n"
        f"Action required right now:\n"
        f"1. Use `read_file` on `{abs_target}` to read every missing line verbatim "
        f"(and fix any block gaps, overlaps, or boundary mismatches across `{start_line}..{end_line}`).\n"
        f"2. Apply the `line-audit` protocol to those missing lines.\n"
        f"3. Call `finish` with the COMPLETE corrected JSON report for the entire assigned window "
        f'`path="{path}"`, `audited_start={start_line}`, `audited_end={end_line}`, '
        f"a strictly contiguous `range_ledger` covering every single line from `{start_line}` through "
        f"`{end_line}` with no gaps or overlaps (<= 40 lines per block), and all `findings` across "
        f"`[{start_line}, {end_line}]`."
    )


def load_cached_report(item: dict) -> dict | None:
    out_path: Path = item["output_path"]
    if not out_path.is_file():
        return None
    try:
        cached = json.loads(out_path.read_text(encoding="utf-8"))
    except Exception as exc:
        log(f"[WARN] Corrupt cached report at {out_path.relative_to(WORKSPACE_ROOT)} ({exc}); re-auditing.")
        return None
    if not isinstance(cached, dict):
        return None
    return cached


async def audit_single_window(item: dict) -> dict:
    path = item["path"]
    start_line = item["start_line"]
    end_line = item["end_line"]
    sanitized_id = item["sanitized_id"]
    out_path: Path = item["output_path"]

    worker = agent(
        schema=AUDIT_SCHEMA,
        role=f"Audit {path}:{start_line}-{end_line}",
        type_name="research",
        workspace="inherit",
        model="inherit",
    )
    try:
        try:
            first_report = await worker(build_initial_prompt(item), AUDIT_SCHEMA)
        except BudgetExceeded:  # type: ignore[name-defined]
            raise
        except Exception as turn1_exc:
            log(f"[RETRY-FINISH] {path}:{start_line}-{end_line} turn 1 raised ({turn1_exc}); requesting finish() submission.")
            first_report = await worker(
                f"Your previous turn did not complete via `finish` ({turn1_exc}). "
                f"Ensure you have read `{WORKSPACE_ROOT / path}` lines {start_line}..{end_line} verbatim "
                f"following `.agents/skills/line-audit/SKILL.md`, then call `finish` now with the strict JSON report "
                f'(`path="{path}"`, `audited_start={start_line}`, `audited_end={end_line}`, contiguous `range_ledger`, and `findings`).',
                AUDIT_SCHEMA,
            )
        first_report["path"] = path
        first_report["findings"] = _dedupe_findings([first_report.get("findings", [])])
        validation = validate_report(first_report, path, start_line, end_line)
        reprompted = False
        final_report = first_report

        if not validation["ok"]:
            reprompted = True
            log(
                f"[REPROMPT] {path}:{start_line}-{end_line} had coverage issues: "
                f"{'; '.join(validation['issues'])}"
            )
            second_report = await worker(build_reprompt(item, validation), AUDIT_SCHEMA)
            final_report = merge_reprompt_reports(
                first_report, second_report, path, start_line, end_line
            )
            validation = validate_report(final_report, path, start_line, end_line)

        if not validation["ok"]:
            diag_path = INCOMPLETE_DIR / f"{sanitized_id}.json"
            _atomic_write_json(
                diag_path,
                {
                    "item": {
                        "sanitized_id": sanitized_id,
                        "path": path,
                        "start_line": start_line,
                        "end_line": end_line,
                    },
                    "validation": validation,
                    "report": final_report,
                },
            )
            err_msg = (
                f"Coverage verification still failed after re-prompt for "
                f"{path}:{start_line}-{end_line}: {'; '.join(validation['issues'])}"
            )
            log(f"[FAIL] {err_msg}")
            return {
                "ok": False,
                "sanitized_id": sanitized_id,
                "path": path,
                "start_line": start_line,
                "end_line": end_line,
                "reprompted": reprompted,
                "error": err_msg,
            }

        # Clean up any stale incomplete diagnostic from an earlier failed run.
        stale_diag = INCOMPLETE_DIR / f"{sanitized_id}.json"
        if stale_diag.is_file():
            stale_diag.unlink()

        _atomic_write_json(out_path, final_report)
        finding_count = len(final_report.get("findings", []))
        log(
            f"[DONE] {path}:{start_line}-{end_line} -> "
            f"{out_path.relative_to(WORKSPACE_ROOT)} "
            f"(blocks={len(final_report['range_ledger'])}, findings={finding_count}, "
            f"reprompted={reprompted})"
        )
        return {
            "ok": True,
            "sanitized_id": sanitized_id,
            "path": path,
            "start_line": start_line,
            "end_line": end_line,
            "reprompted": reprompted,
            "findings": finding_count,
        }
    except BudgetExceeded:  # type: ignore[name-defined]
        raise
    except Exception as exc:
        err_msg = f"Worker error on {path}:{start_line}-{end_line}: {exc}"
        log(f"[ERROR] {err_msg}")
        return {
            "ok": False,
            "sanitized_id": sanitized_id,
            "path": path,
            "start_line": start_line,
            "end_line": end_line,
            "reprompted": False,
            "error": err_msg,
        }
    finally:
        del worker


def render_markdown_report(
    manifest_items: list[dict],
    completed_reports: dict[str, dict],
    skipped_count: int,
    audited_now_count: int,
    failures: list[dict],
    token_stats: dict,
) -> str:
    all_findings: list[dict] = []
    total_lines_audited = 0
    total_blocks = 0

    for item in manifest_items:
        sid = item["sanitized_id"]
        rep = completed_reports.get(sid)
        if not rep:
            continue
        total_lines_audited += item["end_line"] - item["start_line"] + 1
        ledger = rep.get("range_ledger", [])
        if isinstance(ledger, list):
            total_blocks += len(ledger)
        for finding in _dedupe_findings([rep.get("findings", [])]):
            all_findings.append(
                {
                    **finding,
                    "path": rep.get("path", item["path"]),
                    "window_start": item["start_line"],
                    "window_end": item["end_line"],
                    "sanitized_id": sid,
                }
            )

    # Deduplicate across overlapping manifest windows if any exist, then sort by severity.
    unique_findings: list[dict] = []
    seen_global: set[tuple] = set()
    for f in all_findings:
        gkey = (
            f["severity"],
            f["path"],
            f["line_start"],
            f["line_end"],
            f["category"],
            f["trigger_scenario"],
            f["fix"],
        )
        if gkey not in seen_global:
            seen_global.add(gkey)
            unique_findings.append(f)

    unique_findings.sort(
        key=lambda f: (
            SEVERITY_RANK.get(f["severity"], 99),
            f["path"],
            f["line_start"],
            f["line_end"],
            f["category"],
        )
    )

    counts = {sev: 0 for sev in ("critical", "high", "medium", "low")}
    for f in unique_findings:
        if f["severity"] in counts:
            counts[f["severity"]] += 1

    lines: list[str] = [
        "# Carbon Exhaustive Line-by-Line Audit Report",
        "",
        "## Executive Summary",
        "",
        f"- **Manifest:** `{MANIFEST_PATH.relative_to(WORKSPACE_ROOT)}`",
        f"- **Completed Windows:** {len(completed_reports)} / {len(manifest_items)} "
        f"(audited this run: {audited_now_count}, resumed from cache: {skipped_count}, "
        f"incomplete/failed: {len(failures)})",
        f"- **Contiguous Lines Verified:** {total_lines_audited:,} across {total_blocks:,} ledger blocks",
        f"- **Total Findings:** {len(unique_findings)} "
        f"(`critical`: {counts['critical']}, `high`: {counts['high']}, "
        f"`medium`: {counts['medium']}, `low`: {counts['low']})",
        f"- **Workflow Tokens (This Run):** total={token_stats.get('total_tokens', 0):,} "
        f"(input={token_stats.get('input_tokens', 0):,}, "
        f"output={token_stats.get('output_tokens', 0):,}, "
        f"cache_read={token_stats.get('cache_read_tokens', 0):,})",
        "",
        "| Severity | Count |",
        "| :--- | ---: |",
        f"| Critical | {counts['critical']} |",
        f"| High | {counts['high']} |",
        f"| Medium | {counts['medium']} |",
        f"| Low | {counts['low']} |",
        f"| **Total** | **{len(unique_findings)}** |",
        "",
    ]

    if failures:
        lines.extend(
            [
                "## Incomplete / Failed Windows",
                "",
                "Re-run `scripts/carbon_line_audit.py` to resume these windows automatically:",
                "",
            ]
        )
        for fail in failures:
            lines.append(
                f"- `{fail['path']}:{fail['start_line']}-{fail['end_line']}` "
                f"(`{fail['sanitized_id']}`): {fail['error']}"
            )
        lines.append("")

    lines.extend(["## Findings (Sorted by Severity)", ""])
    if not unique_findings:
        lines.append("_No concrete defects identified across completed audit windows._")
        lines.append("")
    else:
        for idx, f in enumerate(unique_findings, start=1):
            sev_upper = f["severity"].upper()
            loc = (
                f"{f['path']}:{f['line_start']}"
                if f["line_start"] == f["line_end"]
                else f"{f['path']}:{f['line_start']}-{f['line_end']}"
            )
            lines.extend(
                [
                    f"### {idx}. [{sev_upper}] `{loc}` — {f['category']}",
                    "",
                    f"- **Window:** `{f['path']}:{f['window_start']}-{f['window_end']}` "
                    f"(`.audit/files/{f['sanitized_id']}.json`)",
                    f"- **Trigger / Failure Scenario:** {f['trigger_scenario']}",
                    f"- **Minimal Fix:** {f['fix']}",
                    "",
                ]
            )

    lines.extend(
        [
            "## Audited Window Ledger",
            "",
            "| Window | Lines | Ledger Blocks | Findings | Artifact |",
            "| :--- | ---: | ---: | ---: | :--- |",
        ]
    )
    for item in manifest_items:
        sid = item["sanitized_id"]
        rep = completed_reports.get(sid)
        span_str = f"`{item['path']}:{item['start_line']}-{item['end_line']}`"
        line_cnt = item["end_line"] - item["start_line"] + 1
        if rep is None:
            lines.append(f"| {span_str} | {line_cnt} | — | — | _INCOMPLETE_ |")
        else:
            b_cnt = len(rep.get("range_ledger", []))
            f_cnt = len(_dedupe_findings([rep.get("findings", [])]))
            rel_art = item["output_path"].relative_to(WORKSPACE_ROOT)
            lines.append(f"| {span_str} | {line_cnt} | {b_cnt} | {f_cnt} | `{rel_art}` |")
    lines.append("")
    return "\n".join(lines)


# --- Workflow Entrypoint ---

phase("Load manifest & resume state")
FILES_DIR.mkdir(parents=True, exist_ok=True)
manifest_items = load_manifest(MANIFEST_PATH)

pending_items: list[dict] = []
skipped_count = 0
for item in manifest_items:
    if load_cached_report(item) is not None:
        skipped_count += 1
    else:
        pending_items.append(item)

log(
    f"Loaded {len(manifest_items)} manifest windows from {MANIFEST_PATH.relative_to(WORKSPACE_ROOT)}: "
    f"{skipped_count} cached in {FILES_DIR.relative_to(WORKSPACE_ROOT)}, "
    f"{len(pending_items)} remaining (batch_size={BATCH_SIZE})."
)

failures: list[dict] = []
audited_now_count = 0
total_batches = (len(pending_items) + BATCH_SIZE - 1) // BATCH_SIZE if pending_items else 0

for batch_num, offset in enumerate(range(0, len(pending_items), BATCH_SIZE), start=1):
    batch = pending_items[offset : offset + BATCH_SIZE]
    labels = ", ".join(f"{it['path']}:{it['start_line']}-{it['end_line']}" for it in batch)
    phase(f"Audit batch {batch_num}/{total_batches} ({len(batch)} workers)")
    log(f"Starting batch {batch_num}/{total_batches}: {labels}")
    results = await parallel(batch, audit_single_window)  # type: ignore[name-defined]
    for res in results:
        if res["ok"]:
            audited_now_count += 1
        else:
            failures.append(res)

    # Refresh live progress report after each completed batch so progress is inspectable mid-run.
    live_completed: dict[str, dict] = {}
    for m_item in manifest_items:
        cached = load_cached_report(m_item)
        if cached is not None:
            live_completed[m_item["sanitized_id"]] = cached
    _atomic_write_text(
        REPORT_PATH,
        render_markdown_report(
            manifest_items=manifest_items,
            completed_reports=live_completed,
            skipped_count=skipped_count,
            audited_now_count=audited_now_count,
            failures=failures,
            token_stats=tokens_used(),  # type: ignore[name-defined]
        ),
    )

phase("Aggregate CARBON_AUDIT_REPORT.md")
completed_reports: dict[str, dict] = {}
for item in manifest_items:
    cached = load_cached_report(item)
    if cached is not None:
        completed_reports[item["sanitized_id"]] = cached

token_stats = tokens_used()  # type: ignore[name-defined]
report_md = render_markdown_report(
    manifest_items=manifest_items,
    completed_reports=completed_reports,
    skipped_count=skipped_count,
    audited_now_count=audited_now_count,
    failures=failures,
    token_stats=token_stats,
)
_atomic_write_text(REPORT_PATH, report_md)
log(
    f"Wrote aggregated report to {REPORT_PATH.relative_to(WORKSPACE_ROOT)} "
    f"({len(completed_reports)}/{len(manifest_items)} windows complete)."
)

if failures:
    raise RuntimeError(
        f"{len(failures)} audit window(s) failed or remained incomplete after re-prompt. "
        f"See {REPORT_PATH.relative_to(WORKSPACE_ROOT)} and re-run to resume."
    )

print(
    json.dumps(
        {
            "manifest_windows": len(manifest_items),
            "resumed_from_cache": skipped_count,
            "audited_this_run": audited_now_count,
            "report_path": str(REPORT_PATH.relative_to(WORKSPACE_ROOT)),
        },
        indent=2,
    )
)
