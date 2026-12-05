"""
Stateful, context-loss-proof per-file deep audit workflow for `run_workflow`.
Scans repository batches via `audit-ledger.mjs`, persists each wave to disk immediately,
verifies every raw finding (P0/P1/P2) against real callers, and builds the final report.
"""

import json
import os
import subprocess
import time


def normalize_str_list(raw, default=None, upper=False):
    """Normalize comma-separated strings or iterables into a clean list of strings."""
    if raw is None or raw == "":
        items = list(default or [])
    elif isinstance(raw, str):
        items = [part.strip() for part in raw.split(",")]
    elif isinstance(raw, (list, tuple, set)):
        items = [str(part).strip() for part in raw]
    else:
        items = [str(raw).strip()]
    out = []
    for item in items:
        if not item:
            continue
        out.append(item.upper() if upper else item)
    return out


def parse_bool_arg(raw, default=False):
    """Parse boolean workflow args without inverting stringified false values."""
    if raw is None:
        return bool(default)
    if isinstance(raw, bool):
        return raw
    if isinstance(raw, (int, float)):
        return bool(raw)
    if isinstance(raw, str):
        val = raw.strip().lower()
        if not val:
            return bool(default)
        if val in ("false", "0", "no", "off"):
            return False
        if val in ("true", "1", "yes", "on"):
            return True
        return bool(default)
    return bool(raw)


def parse_int_arg(raw, default, min_val=None, max_val=None):
    """Parse integer workflow args safely, handling None/empty and optional bounds."""
    if raw is None or isinstance(raw, bool):
        val = int(default)
    elif isinstance(raw, str) and not raw.strip():
        val = int(default)
    else:
        try:
            val = int(raw)
        except (TypeError, ValueError):
            val = int(default)
    if min_val is not None and val < min_val:
        val = int(min_val)
    if max_val is not None and val > max_val:
        val = int(max_val)
    return val


target_dir = args.get("target_dir") or (WORKSPACES[0] if WORKSPACES else os.getcwd())
ledger_path = args.get("ledger_path") or ""
exclude_tests = parse_bool_arg(args.get("exclude_tests"), False)
all_files = parse_bool_arg(args.get("all_files"), False)
include_prefixes = normalize_str_list(args.get("include"))
exclude_prefixes = normalize_str_list(args.get("exclude"))
large_lines = parse_int_arg(args.get("large_lines"), 400, min_val=1)
batch_size = parse_int_arg(args.get("batch_size"), 1, min_val=1)
concurrency = parse_int_arg(args.get("concurrency"), 5, min_val=1, max_val=12)
max_batches = parse_int_arg(args.get("max_batches"), 0, min_val=0)
scan_model = args.get("scan_model") or "inherit"
agent_type = str(args.get("agent_type") or "research").strip() or "research"
verify_raw = parse_bool_arg(args.get("verify_raw"), True)
verify_priorities = set(normalize_str_list(args.get("verify_priorities"), default=["P0", "P1", "P2"], upper=True))
verify_batch_size = parse_int_arg(args.get("verify_batch_size"), 6, min_val=1)
ledger_timeout_sec = parse_int_arg(args.get("ledger_timeout_sec"), 120, min_val=5)
report_out = args.get("report_out") or ""


def resolve_ledger_script():
    explicit = str(args.get("ledger_script") or "").strip()
    if explicit:
        abs_explicit = os.path.abspath(explicit)
        if os.path.isfile(abs_explicit):
            return abs_explicit
        raise RuntimeError(f"Configured args['ledger_script'] does not exist: {abs_explicit}")
    here = globals().get("__file__")
    if here:
        candidate = os.path.join(os.path.dirname(os.path.abspath(here)), "audit-ledger.mjs")
        if os.path.isfile(candidate):
            return candidate
    home_skill = os.path.join(
        os.path.expanduser("~"),
        ".gemini",
        "config",
        "plugins",
        "antigravity-model-router",
        "skills",
        "deep-stress-auditor",
        "scripts",
        "audit-ledger.mjs",
    )
    if os.path.isfile(home_skill):
        return home_skill
    raise RuntimeError("Cannot locate audit-ledger.mjs; pass args['ledger_script']")


LEDGER_SCRIPT = resolve_ledger_script()


def run_ledger(subcmd, extra_args=None, stdin_obj=None, parse_json=True):
    cmd = ["node", LEDGER_SCRIPT, subcmd, target_dir]
    if ledger_path:
        cmd.extend(["--ledger", ledger_path])
    if extra_args:
        cmd.extend([str(a) for a in extra_args])
    stdin_text = json.dumps(stdin_obj, ensure_ascii=False) if stdin_obj is not None else None
    try:
        proc = subprocess.run(
            cmd,
            input=stdin_text,
            capture_output=True,
            text=True,
            encoding="utf-8",
            errors="replace",
            check=False,
            timeout=ledger_timeout_sec,
        )
    except subprocess.TimeoutExpired as exc:
        raise RuntimeError(f"audit-ledger {subcmd} timed out after {ledger_timeout_sec}s") from exc
    if proc.returncode != 0:
        raise RuntimeError(f"audit-ledger {subcmd} failed ({proc.returncode}): {proc.stderr.strip()}")
    if not parse_json:
        return proc.stdout
    return json.loads(proc.stdout)


def run_ledger_with_retry(subcmd, extra_args=None, stdin_obj=None, parse_json=True, retries=3):
    last_exc = None
    for attempt in range(max(1, int(retries))):
        try:
            return run_ledger(subcmd, extra_args=extra_args, stdin_obj=stdin_obj, parse_json=parse_json)
        except Exception as exc:
            last_exc = exc
            if attempt + 1 < retries:
                time.sleep(0.25 * (attempt + 1))
    raise last_exc


SCAN_SCHEMA = {
    "type": "object",
    "required": ["scanned_files", "findings"],
    "properties": {
        "scanned_files": {"type": "array", "items": {"type": "string"}},
        "findings": {
            "type": "array",
            "items": {
                "type": "object",
                "required": ["file", "line_start", "line_end", "priority", "category", "title", "scenario", "fix_hint"],
                "properties": {
                    "file": {"type": "string"},
                    "line_start": {"type": "integer"},
                    "line_end": {"type": "integer"},
                    "priority": {"type": "string", "enum": ["P0", "P1", "P2"]},
                    "category": {
                        "type": "string",
                        "enum": ["bug", "race", "leak", "error_handling", "security", "contract", "test_flaw"],
                    },
                    "title": {"type": "string"},
                    "scenario": {"type": "string"},
                    "fix_hint": {"type": "string"},
                    "evidence": {"type": "string"},
                },
            },
        },
    },
}

VERIFY_SCHEMA = {
    "type": "object",
    "required": ["verdicts"],
    "properties": {
        "verdicts": {
            "type": "array",
            "items": {
                "type": "object",
                "required": ["id", "status", "priority", "note"],
                "properties": {
                    "id": {"type": "string"},
                    "status": {"type": "string", "enum": ["verified", "false_positive"]},
                    "priority": {"type": "string", "enum": ["P0", "P1", "P2"]},
                    "note": {"type": "string"},
                },
            },
        }
    },
}


def build_scan_prompt(batch):
    chunks = []
    for f in batch["files"]:
        imps = ", ".join((f.get("imports") or [])[:12]) or "none"
        callers = ", ".join((f.get("importers") or [])[:12]) or "none"
        chunks.append(
            f"- {f['relPath']} ({f['lines']} lines, blastScore={f.get('blastScore', 0)}, path: {f['absPath']})\n"
            f"  1-hop imports: {imps}\n"
            f"  1-hop callers/importers: {callers}"
        )
    file_lines = "\n".join(chunks)
    return f"""Perform a deep read-only bug & weakness audit of ONLY these files in `{target_dir}`:
{file_lines}

Inspect the files thoroughly (every branch, boundary condition, async/lock path, and catch block) AND check cross-module contracts with the 1-hop imports/callers listed above for REAL defects:
- Logic bugs, off-by-one/wrong boundary conditions, broken state transitions.
- Concurrency races, lock/file I/O flaws, Windows path/encoding/EPERM/EBUSY hazards.
- Memory, timer, listener, stream, or child-process leaks.
- Swallowed errors, silent data loss, cross-module contract mismatches, security flaws (injection, traversal, prototype pollution).
- For test files: assertions that silently pass on failure, leaked temp state/processes, or race-prone tests.

STRICT FILTER:
- Do NOT report style nitpicks, refactoring preferences, missing comments, or impossible theoretical scenarios.
- Do NOT edit any files.
- Return exact JSON matching the schema with `scanned_files` listing ONLY the primary target batch file(s) listed above (never list 1-hop imports/callers in `scanned_files`) and `findings` (empty array if clean)."""


def build_verify_prompt(items):
    blocks = []
    for f in items:
        blocks.append(
            f"- [{f['id']}] ({f['priority']} / {f['category']}) {f['file']}:{f['lineStart']}-{f['lineEnd']}\n"
            f"  Title: {f['title']}\n"
            f"  Scenario: {f['scenario']}\n"
            f"  Evidence: {f.get('evidence', '')}"
        )
    joined = "\n".join(blocks)
    return f"""Verify these raw audit findings in `{target_dir}` against the actual source files AND real callers/usages across the codebase (read-only):
{joined}

For each finding ID:
1. Read the flagged lines in the target file and search for callers/consumers across the repo.
2. Mark `status`: `"verified"` if the bug/weakness is genuinely reachable/reproducible, or `"false_positive"` if upstream guards, callers, or invariants make it impossible.
3. Confirm or adjust `priority` (`P0` crash/data loss/security, `P1` serious functional/race/leak, `P2` moderate edge-case).
4. Provide a concise factual `note` citing the exact caller/line proof. Do NOT edit files."""


VALID_VERDICT_STATUSES = {"verified", "false_positive"}
VALID_PRIORITIES = {"P0", "P1", "P2"}


def is_safe_finding_file(root_dir, raw_file):
    """Return True iff raw_file is a non-empty path strictly inside root_dir and not a reserved prototype key."""
    if not isinstance(raw_file, str):
        return False
    cleaned = raw_file.strip().replace("\\", "/")
    if not cleaned or cleaned == ".":
        return False
    abs_root = os.path.abspath(root_dir or os.getcwd())
    abs_file = os.path.abspath(cleaned) if os.path.isabs(cleaned) else os.path.abspath(os.path.join(abs_root, cleaned))
    try:
        common = os.path.commonpath([abs_root, abs_file])
    except ValueError:
        return False
    if os.path.normcase(common) != os.path.normcase(abs_root) or os.path.normcase(abs_file) == os.path.normcase(abs_root):
        return False
    try:
        norm_rel = os.path.relpath(abs_file, abs_root).replace("\\", "/")
    except ValueError:
        return False
    return norm_rel not in {"__proto__", "constructor", "prototype"}


def sanitize_scan_findings(root_dir, raw_findings):
    """Keep only dict findings whose file stays inside root_dir."""
    if not isinstance(raw_findings, list):
        return [], 1 if raw_findings else 0
    valid = []
    dropped = 0
    for fnd in raw_findings:
        if not isinstance(fnd, dict) or not is_safe_finding_file(root_dir, fnd.get("file")):
            dropped += 1
            continue
        valid.append(fnd)
    return valid, dropped


def sanitize_verdicts(raw_verdicts, allowed_ids=None):
    """Keep only valid verdict dicts (non-empty id, optional allowed_ids scope, and allowed status)."""
    if not isinstance(raw_verdicts, list):
        return [], 1 if raw_verdicts else 0
    allowed_set = (
        {str(aid).strip() for aid in allowed_ids if str(aid or "").strip()}
        if allowed_ids is not None
        else None
    )
    valid = []
    dropped = 0
    for item in raw_verdicts:
        if not isinstance(item, dict):
            dropped += 1
            continue
        fid = str(item.get("id") or "").strip()
        status = str(item.get("status") or "").strip().lower()
        if not fid or status not in VALID_VERDICT_STATUSES:
            dropped += 1
            continue
        if allowed_set is not None and fid not in allowed_set:
            dropped += 1
            continue
        cleaned = {"id": fid, "status": status}
        prio = str(item.get("priority") or "").strip().upper()
        if prio in VALID_PRIORITIES:
            cleaned["priority"] = prio
        if isinstance(item.get("note"), str) and item["note"].strip():
            cleaned["note"] = item["note"].strip()
        valid.append(cleaned)
    return valid, dropped


phase("Init / Resume Ledger")
init_flags = ["--json", "--large-lines", large_lines, "--batch-size", batch_size]
if exclude_tests:
    init_flags.append("--exclude-tests")
if all_files:
    init_flags.append("--all-files")
if include_prefixes:
    init_flags.extend(["--include", ",".join(include_prefixes)])
if exclude_prefixes:
    init_flags.extend(["--exclude", ",".join(exclude_prefixes)])

init_res = run_ledger("init", init_flags)
log(
    f"Ledger ready: {init_res['scanned']}/{init_res['total']} scanned, "
    f"{init_res['pending']} pending, {init_res['batchesRemaining']} batches left "
    f"(requeued={init_res['requeuedChanged']}, added={init_res['added']})"
)

async def run_scan_batch(batch):
    """Run a single scan subagent with per-task exception isolation."""
    try:
        return await agent(
            build_scan_prompt(batch),
            schema=SCAN_SCHEMA,
            role=f"Audit {batch['batchId']} ({len(batch['files'])}f)",
            type_name=agent_type,
            model=scan_model,
        )
    except Exception as exc:
        expected = ", ".join(f["relPath"] for f in batch.get("files") or [])
        log(f"Warning: scan agent failed for {batch.get('batchId', 'unknown')} ({expected}): {exc}")
        return None


async def run_verify_chunk(chunk):
    """Run a single verification subagent with per-task exception isolation."""
    label = f"{chunk[0]['id']}..{chunk[-1]['id']}" if chunk else "empty"
    try:
        return await agent(
            build_verify_prompt(chunk),
            schema=VERIFY_SCHEMA,
            role=f"Verify {label}",
            type_name=agent_type,
            model=scan_model,
        )
    except Exception as exc:
        log(f"Warning: verification agent failed for {label}: {exc}")
        return None


phase("Per-File Deep Scan")
processed_batches = 0
file_retry_counts = {}
max_file_retries = 2
# Allow retiring a poison batch (max_file_retries + 1 failed waves) plus 1 probe wave on the next pending batch.
max_consecutive_failed_waves = max_file_retries + 2
consecutive_failed_waves = 0
while max_batches <= 0 or processed_batches < max_batches:
    wave_count = concurrency if max_batches <= 0 else min(concurrency, max_batches - processed_batches)
    next_res = run_ledger("next", ["--count", wave_count, "--claim", "--json"])
    batches = next_res.get("batches") or []
    if not batches:
        break

    results = await parallel(batches, run_scan_batch)

    wave_added = 0
    wave_recorded = 0
    wave_unclaimed = 0
    for batch, res in zip(batches, results):
        expected_files = [f["relPath"] for f in batch["files"]]
        recorded_ok = False
        if not isinstance(res, dict) or not isinstance(res.get("findings"), list):
            if res is not None:
                log(f"Warning: malformed scan result for {batch['batchId']} ({', '.join(expected_files)})")
        else:
            # Strictly record only the claimed batch files so 1-hop inspection never skips neighbor scans.
            valid_findings, dropped_findings = sanitize_scan_findings(target_dir, res["findings"])
            if dropped_findings:
                log(f"Warning: dropped {dropped_findings} invalid finding(s) in {batch['batchId']}")
            try:
                rec = run_ledger_with_retry(
                    "record",
                    ["--stdin", "--json"],
                    stdin_obj={"scanned_files": expected_files, "findings": valid_findings},
                )
                wave_added += int(rec.get("addedFindings", 0))
                wave_recorded += 1
                processed_batches += 1
                recorded_ok = True
            except Exception as exc:
                log(f"Warning: record failed for {batch['batchId']} after retries: {exc}")
        if recorded_ok:
            continue

        retryable_files = []
        for rel in expected_files:
            attempts = file_retry_counts.get(rel, 0)
            if attempts < max_file_retries:
                file_retry_counts[rel] = attempts + 1
                retryable_files.append(rel)
        if retryable_files:
            try:
                unclaim_res = run_ledger_with_retry(
                    "unclaim",
                    ["--stdin", "--json"],
                    stdin_obj={"files": retryable_files},
                )
                wave_unclaimed += int(unclaim_res.get("unclaimedCount", 0))
            except Exception as exc:
                log(f"Warning: unclaim failed for {batch['batchId']}: {exc}")
                processed_batches += 1
        else:
            log(f"Warning: max retries exhausted for {batch['batchId']}; leaving batch failed")
            processed_batches += 1

    if wave_recorded == 0:
        consecutive_failed_waves += 1
        if consecutive_failed_waves >= max_consecutive_failed_waves:
            log(
                f"Warning: aborting scan loop after {consecutive_failed_waves} consecutive failed waves "
                f"with zero recorded batches"
            )
            break
    else:
        consecutive_failed_waves = 0

    log(
        f"Wave complete: recorded={wave_recorded}/{len(batches)} "
        f"(unclaimed={wave_unclaimed}, total_recorded={processed_batches}), +{wave_added} raw findings saved"
    )

if verify_raw:
    phase("Verify Findings (P0/P1/P2)")
    raw_all = run_ledger("list", ["--status", "raw", "--json"])
    to_verify = [f for f in raw_all if f.get("priority") in verify_priorities]
    log(f"Raw findings queued for caller verification: {len(to_verify)}")

    chunks = [to_verify[i : i + verify_batch_size] for i in range(0, len(to_verify), verify_batch_size)]
    for w_start in range(0, len(chunks), concurrency):
        wave_chunks = chunks[w_start : w_start + concurrency]
        ver_results = await parallel(wave_chunks, run_verify_chunk)
        all_verdicts = []
        for ch, vr in zip(wave_chunks, ver_results):
            if not isinstance(vr, dict):
                if vr is not None:
                    log("Warning: skipping malformed verification response (non-dict)")
                continue
            allowed_ids = {
                str(f.get("id") or "").strip()
                for f in ch
                if isinstance(f, dict) and str(f.get("id") or "").strip()
            }
            raw_verdicts = vr.get("verdicts")
            clean_verdicts, dropped_verdicts = sanitize_verdicts(
                raw_verdicts if raw_verdicts is not None else [],
                allowed_ids=allowed_ids,
            )
            if dropped_verdicts:
                log(f"Warning: dropped {dropped_verdicts} invalid or out-of-scope verdict(s)")
            all_verdicts.extend(clean_verdicts)
        if all_verdicts:
            try:
                tri = run_ledger_with_retry("triage", ["--stdin", "--json"], stdin_obj={"verdicts": all_verdicts})
                log(f"Verified wave saved: updated={tri.get('updatedCount', 0)}")
            except Exception as exc:
                log(f"Warning: triage failed for verification wave after retries: {exc}")

phase("Final Report")
status_res = run_ledger("status", ["--json"])
report_flags = []
if report_out:
    report_flags.extend(["--out", report_out])
report_md = run_ledger("report", report_flags, parse_json=False)
log(
    f"Audit summary: {status_res['files']['scanned']}/{status_res['files']['total']} files scanned | "
    f"verified={status_res['findings']['byStatus']['verified']} | "
    f"false_positive={status_res['findings']['byStatus']['false_positive']} | "
    f"raw={status_res['findings']['byStatus']['raw']}"
)
print(report_md)
