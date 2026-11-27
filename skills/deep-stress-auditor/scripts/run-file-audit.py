"""
Stateful, context-loss-proof per-file deep audit workflow for `run_workflow`.
Scans repository batches via `audit-ledger.mjs`, persists each wave to disk immediately,
verifies every raw finding (P0/P1/P2) against real callers, and builds the final report.
"""

import json
import os
import subprocess

target_dir = args.get("target_dir") or (WORKSPACES[0] if WORKSPACES else os.getcwd())
ledger_path = args.get("ledger_path") or ""
exclude_tests = bool(args.get("exclude_tests", False))
all_files = bool(args.get("all_files", False))
include_prefixes = args.get("include") or []
exclude_prefixes = args.get("exclude") or []
large_lines = int(args.get("large_lines", 400))
batch_size = int(args.get("batch_size", 1))
concurrency = max(1, min(12, int(args.get("concurrency", 5))))
max_batches = int(args.get("max_batches", 0))
scan_model = args.get("scan_model") or "inherit"
verify_raw = bool(args.get("verify_raw", True))
verify_priorities = set(args.get("verify_priorities") or ["P0", "P1", "P2"])
verify_batch_size = max(1, int(args.get("verify_batch_size", 6)))
report_out = args.get("report_out") or ""


def resolve_ledger_script():
    explicit = args.get("ledger_script")
    if explicit and os.path.exists(explicit):
        return os.path.abspath(explicit)
    here = globals().get("__file__")
    if here:
        candidate = os.path.join(os.path.dirname(os.path.abspath(here)), "audit-ledger.mjs")
        if os.path.exists(candidate):
            return candidate
    local_rel = os.path.join(target_dir, "skills", "deep-stress-auditor", "scripts", "audit-ledger.mjs")
    if os.path.exists(local_rel):
        return local_rel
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
    if os.path.exists(home_skill):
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
    proc = subprocess.run(
        cmd,
        input=stdin_text,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        check=False,
    )
    if proc.returncode != 0:
        raise RuntimeError(f"audit-ledger {subcmd} failed ({proc.returncode}): {proc.stderr.strip()}")
    if not parse_json:
        return proc.stdout
    return json.loads(proc.stdout)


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
- Return exact JSON matching the schema with `scanned_files` listing the relative paths checked and `findings` (empty array if clean)."""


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

phase("Per-File Deep Scan")
processed_batches = 0
while max_batches <= 0 or processed_batches < max_batches:
    wave_count = concurrency if max_batches <= 0 else min(concurrency, max_batches - processed_batches)
    next_res = run_ledger("next", ["--count", wave_count, "--claim", "--json"])
    batches = next_res.get("batches") or []
    if not batches:
        break

    results = await parallel(
        batches,
        lambda b: agent(
            build_scan_prompt(b),
            schema=SCAN_SCHEMA,
            role=f"Audit {b['batchId']} ({len(b['files'])}f)",
            model=scan_model,
        ),
    )

    wave_added = 0
    for batch, res in zip(batches, results):
        expected_files = [f["relPath"] for f in batch["files"]]
        scanned = res.get("scanned_files") or expected_files
        # Ensure claimed batch files are marked scanned even if agent normalized differently
        merged_files = sorted(set(expected_files) | set(scanned))
        rec = run_ledger(
            "record",
            ["--stdin", "--json"],
            stdin_obj={"scanned_files": merged_files, "findings": res.get("findings") or []},
        )
        wave_added += int(rec.get("addedFindings", 0))
    processed_batches += len(batches)
    log(f"Wave complete: +{len(batches)} batches ({processed_batches} total), +{wave_added} raw findings saved")

if verify_raw:
    phase("Verify Findings (P0/P1/P2)")
    raw_all = run_ledger("list", ["--status", "raw", "--json"])
    to_verify = [f for f in raw_all if f.get("priority") in verify_priorities]
    log(f"Raw findings queued for caller verification: {len(to_verify)}")

    chunks = [to_verify[i : i + verify_batch_size] for i in range(0, len(to_verify), verify_batch_size)]
    for w_start in range(0, len(chunks), concurrency):
        wave_chunks = chunks[w_start : w_start + concurrency]
        ver_results = await parallel(
            wave_chunks,
            lambda ch: agent(
                build_verify_prompt(ch),
                schema=VERIFY_SCHEMA,
                role=f"Verify {ch[0]['id']}..{ch[-1]['id']}",
                model=scan_model,
            ),
        )
        all_verdicts = []
        for vr in ver_results:
            all_verdicts.extend(vr.get("verdicts") or [])
        if all_verdicts:
            tri = run_ledger("triage", ["--stdin", "--json"], stdin_obj={"verdicts": all_verdicts})
            log(f"Verified wave saved: updated={tri.get('updatedCount', 0)}")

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
