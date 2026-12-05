"""
Autonomous 5-layer P1/P2 bug-fixing wave orchestrator for `run_workflow`.

Architecture (Zero-Trust Wave Pipeline):
  Layer 1: Clean git baseline + locality-clustered wave slicing (`audit-ledger.mjs next-fix-wave`)
           + PID/TTL/scope-pinned workflow lease (`wave-verifier.mjs lease-acquire`).
  Layer 2: Fresh-context Fixer agent per wave (TDD / repro-first, surgical edits, no test weakening).
  Layer 3: Deterministic verification (0 LLM tokens): scope guard, test-tampering audit, syntax,
           cross-file contracts, impacted micro-tests, and periodic/final full test suite.
  Layer 4: Independent read-only Critic agent (fresh context; audits root-cause fix vs git diff).
  Layer 5: Atomic wave git commit + ledger update (`tested`), OR 1 bounded repair turn,
           OR hard rollback (preserving pre-wave state) + `blocked` marking + circuit breaker.
"""

import json
import os
import subprocess
import time


def normalize_str_list(raw, default=None, upper=False):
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
    if raw is None:
        return bool(default)
    if isinstance(raw, bool):
        return raw
    if isinstance(raw, (int, float)):
        return bool(raw)
    if isinstance(raw, str):
        val = raw.strip().lower()
        if val in ("false", "0", "no", "off", ""):
            return False
        if val in ("true", "1", "yes", "on"):
            return True
        return bool(default)
    return bool(raw)


def parse_int_arg(raw, default, min_val=None, max_val=None):
    if raw is None or isinstance(raw, bool) or (isinstance(raw, str) and not raw.strip()):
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


def parse_companion_rules(raw):
    if raw is None or raw == "":
        return []
    parsed = raw
    if isinstance(raw, str):
        text = raw.strip()
        if not text:
            return []
        try:
            parsed = json.loads(text)
        except (TypeError, ValueError):
            return []
    if isinstance(parsed, dict):
        parsed = [parsed]
    if not isinstance(parsed, list):
        return []
    rules = []
    for item in parsed:
        if not isinstance(item, dict):
            continue
        prefix = str(item.get("prefix") or "").strip().replace("\\", "/").lstrip("./")
        raw_allowed = item.get("allowed")
        if isinstance(raw_allowed, str):
            allowed_list = [raw_allowed]
        elif isinstance(raw_allowed, (list, tuple, set)):
            allowed_list = list(raw_allowed)
        else:
            allowed_list = []
        allowed = []
        seen_allowed = set()
        for cand in allowed_list:
            rel = str(cand or "").strip().replace("\\", "/").lstrip("./")
            if not rel:
                continue
            key = rel.lower()
            if key not in seen_allowed:
                seen_allowed.add(key)
                allowed.append(rel)
        if not prefix or not allowed:
            continue
        rules.append(
            {
                "prefix": prefix,
                "allowed": allowed,
                "build_cmd": str(item.get("build_cmd") or "").strip(),
                "check_cmd": str(item.get("check_cmd") or "").strip(),
            }
        )
    return rules


target_dir = args.get("target_dir") or (WORKSPACES[0] if WORKSPACES else os.getcwd())
ledger_path = args.get("ledger_path") or ""
priorities = normalize_str_list(args.get("priorities"), default=["P1", "P2"], upper=True)
include_prefixes = normalize_str_list(args.get("include"))
exclude_prefixes = normalize_str_list(args.get("exclude"))
companion_rules = parse_companion_rules(args.get("companion_rules"))
max_bugs_per_wave = parse_int_arg(args.get("max_bugs_per_wave"), 5, min_val=1, max_val=15)
max_files_per_wave = parse_int_arg(args.get("max_files_per_wave"), 3, min_val=1, max_val=6)
max_waves = parse_int_arg(args.get("max_waves"), 5, min_val=1, max_val=40)
max_retries_per_wave = parse_int_arg(args.get("max_retries_per_wave"), 1, min_val=0, max_val=2)
max_consecutive_rollbacks = parse_int_arg(args.get("max_consecutive_rollbacks"), 2, min_val=1, max_val=5)
full_suite_every = parse_int_arg(args.get("full_suite_every"), 3, min_val=0, max_val=20)
run_final_full_suite = parse_bool_arg(args.get("run_final_full_suite"), True)
auto_commit = parse_bool_arg(args.get("auto_commit"), True)
allow_dirty = parse_bool_arg(args.get("allow_dirty"), False)
fix_model = str(args.get("fix_model") or "inherit").strip() or "inherit"
critic_model = str(args.get("critic_model") or "inherit").strip() or "inherit"
cmd_timeout_sec = parse_int_arg(args.get("cmd_timeout_sec"), 180, min_val=30, max_val=600)
full_suite_timeout_sec = parse_int_arg(args.get("full_suite_timeout_sec"), 420, min_val=60, max_val=900)
report_out = str(args.get("report_out") or "").strip()


def resolve_script(name, override_key):
    explicit = args.get(override_key)
    if explicit and os.path.exists(explicit):
        return os.path.abspath(explicit)
    here = globals().get("__file__")
    if here:
        cand = os.path.join(os.path.dirname(os.path.abspath(here)), name)
        if os.path.exists(cand):
            return cand
    local_rel = os.path.join(target_dir, "skills", "deep-stress-auditor", "scripts", name)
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
        name,
    )
    if os.path.exists(home_skill):
        return home_skill
    raise RuntimeError(f"Cannot locate {name}; pass args['{override_key}']")


LEDGER_SCRIPT = resolve_script("audit-ledger.mjs", "ledger_script")
VERIFIER_SCRIPT = resolve_script("wave-verifier.mjs", "verifier_script")


def run_node_json(script_path, subcmd, extra_args=None, stdin_obj=None, parse_json=True, timeout_sec=None):
    cmd = ["node", script_path, subcmd, target_dir]
    if extra_args:
        cmd.extend([str(a) for a in extra_args])
    stdin_text = json.dumps(stdin_obj, ensure_ascii=False) if stdin_obj is not None else None
    effective_timeout = cmd_timeout_sec if timeout_sec is None else max(15, int(timeout_sec))
    proc = subprocess.run(
        cmd,
        input=stdin_text,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        check=False,
        timeout=effective_timeout,
    )
    if proc.returncode != 0:
        raise RuntimeError(f"{os.path.basename(script_path)} {subcmd} failed ({proc.returncode}): {proc.stderr.strip()}")
    if not parse_json:
        return proc.stdout
    return json.loads(proc.stdout)


def format_test_failure_detail(test_report):
    if not isinstance(test_report, dict):
        return "Unknown test runner failure"
    failures = test_report.get("failures") or []
    if failures:
        parts = []
        for item in failures:
            if not isinstance(item, dict):
                continue
            loc = f"[{item.get('file')}] " if item.get("file") else ""
            name = str(item.get("name") or "unnamed test").strip()
            excerpt = str(item.get("excerpt") or "").strip()
            parts.append(f"{loc}{name}\n{excerpt}" if excerpt else f"{loc}{name}")
        if parts:
            return "\n---\n".join(parts)[:2500]
    if test_report.get("timedOut"):
        return f"Test suite timed out after {test_report.get('durationMs', 0)}ms"
    return str(test_report.get("tail") or "")[-1200:]


def run_full_test_suite_safe(touched_files=None):
    flags = ["--full", "--timeout-ms", str(full_suite_timeout_sec * 1000)]
    if touched_files:
        flags.extend(["--touched-files", ",".join(touched_files)])
    try:
        return run_node_json(
            VERIFIER_SCRIPT,
            "run-tests",
            flags,
            timeout_sec=full_suite_timeout_sec + 30,
        )
    except subprocess.TimeoutExpired:
        return {
            "ok": False,
            "timedOut": True,
            "exitCode": 124,
            "files": [],
            "durationMs": full_suite_timeout_sec * 1000,
            "summary": {},
            "failures": [
                {
                    "name": "Full test suite timeout",
                    "file": "",
                    "excerpt": f"wave-verifier run-tests --full timed out after {full_suite_timeout_sec}s (+30s grace).",
                }
            ],
            "failedFiles": [],
            "flakyCleared": [],
            "tail": "",
        }


def run_ledger(subcmd, extra_args=None, stdin_obj=None, parse_json=True):
    flags = []
    if ledger_path:
        flags.extend(["--ledger", ledger_path])
    if extra_args:
        flags.extend(extra_args)
    return run_node_json(LEDGER_SCRIPT, subcmd, flags, stdin_obj=stdin_obj, parse_json=parse_json)


def run_git(git_args, check=True):
    proc = subprocess.run(
        ["git", *git_args],
        cwd=target_dir,
        capture_output=True,
        text=True,
        encoding="utf-8",
        errors="replace",
        check=False,
        timeout=60,
    )
    if check and proc.returncode != 0:
        raise RuntimeError(f"git {' '.join(git_args)} failed ({proc.returncode}): {proc.stderr.strip()}")
    return proc


def snapshot_git_status():
    proc = run_git(["status", "--porcelain=v1", "-z"], check=True)
    tracked = set()
    untracked = set()
    entries = [e for e in proc.stdout.split("\0") if e]
    idx = 0
    while idx < len(entries):
        entry = entries[idx]
        code = entry[:2]
        rel = entry[3:].replace("\\", "/").lstrip("./")
        if code == "??":
            if rel:
                untracked.add(rel)
        else:
            if rel:
                tracked.add(rel)
            if "R" in code or "C" in code:
                idx += 1
        idx += 1
    return tracked, untracked


def rollback_wave_changes(pre_untracked):
    run_git(["reset", "HEAD", "--", "."], check=False)
    run_git(["checkout", "HEAD", "--", "."], check=False)
    _, cur_untracked = snapshot_git_status()
    newly_created = sorted(cur_untracked - pre_untracked)
    for rel in newly_created:
        abs_p = os.path.abspath(os.path.join(target_dir, rel))
        abs_root = os.path.abspath(target_dir)
        try:
            if os.path.commonpath([abs_root, abs_p]) != abs_root:
                continue
        except ValueError:
            continue
        if os.path.isfile(abs_p) or os.path.islink(abs_p):
            try:
                os.remove(abs_p)
            except OSError:
                pass
    return newly_created


def build_wave_diff_text(max_chars=26000):
    proc = run_git(["diff", "--unified=3", "HEAD"], check=False)
    diff_text = proc.stdout or ""
    if len(diff_text) > max_chars:
        diff_text = diff_text[:max_chars] + f"\n... [diff truncated at {max_chars} chars] ..."
    return diff_text


FIX_SCHEMA = {
    "type": "object",
    "required": ["results", "touched_files", "tests_added_or_updated", "summary"],
    "properties": {
        "results": {
            "type": "array",
            "items": {
                "type": "object",
                "required": ["id", "outcome", "note"],
                "properties": {
                    "id": {"type": "string"},
                    "outcome": {
                        "type": "string",
                        "enum": ["fixed", "false_positive", "needs_human", "skipped"],
                    },
                    "note": {"type": "string"},
                    "test_ref": {"type": "string"},
                },
            },
        },
        "touched_files": {"type": "array", "items": {"type": "string"}},
        "tests_added_or_updated": {"type": "array", "items": {"type": "string"}},
        "summary": {"type": "string"},
    },
}

CRITIC_SCHEMA = {
    "type": "object",
    "required": ["verdict", "finding_checks", "new_defects", "summary"],
    "properties": {
        "verdict": {"type": "string", "enum": ["APPROVE", "REVISE", "REJECT"]},
        "finding_checks": {
            "type": "array",
            "items": {
                "type": "object",
                "required": ["id", "root_cause_fixed", "test_proves_fix", "note"],
                "properties": {
                    "id": {"type": "string"},
                    "root_cause_fixed": {"type": "boolean"},
                    "test_proves_fix": {"type": "boolean"},
                    "note": {"type": "string"},
                },
            },
        },
        "new_defects": {"type": "array", "items": {"type": "string"}},
        "summary": {"type": "string"},
    },
}


def match_companion_rules(raw_files, rules=None):
    active_rules = companion_rules if rules is None else (rules or [])
    if not active_rules:
        return []
    norm_keys = [
        str(p or "").strip().replace("\\", "/").lstrip("./").lower()
        for p in (raw_files or [])
        if str(p or "").strip()
    ]
    matched = []
    for rule in active_rules:
        pref = str(rule.get("prefix") or "").strip().replace("\\", "/").lstrip("./").lower()
        if pref and any(k.startswith(pref) for k in norm_keys):
            matched.append(rule)
    return matched


def expand_wave_allowed_files(raw_files, rules=None):
    out = []
    seen = set()
    for raw in raw_files or []:
        rel = str(raw or "").strip().replace("\\", "/").lstrip("./")
        if not rel:
            continue
        key = rel.lower()
        if key not in seen:
            seen.add(key)
            out.append(rel)
    for rule in match_companion_rules(out, rules):
        for comp in rule.get("allowed") or []:
            rel = str(comp or "").strip().replace("\\", "/").lstrip("./")
            if not rel:
                continue
            key = rel.lower()
            if key not in seen:
                seen.add(key)
                out.append(rel)
    return out


def build_fixer_prompt(wave, lease_token, allowed_files=None, rules=None):
    active_rules = companion_rules if rules is None else (rules or [])
    base_files = [f.get("relPath") for f in (wave.get("files") or [])]
    effective_allowed = expand_wave_allowed_files(
        allowed_files if allowed_files is not None else base_files,
        active_rules,
    )
    matched_rules = match_companion_rules(effective_allowed, active_rules)
    listed_paths = set()
    file_lines = []
    for f in wave.get("files") or []:
        rel = str(f.get("relPath") or "").strip().replace("\\", "/").lstrip("./")
        if rel:
            listed_paths.add(rel.lower())
        imps = ", ".join((f.get("imports") or [])[:10]) or "none"
        callers = ", ".join((f.get("importers") or [])[:10]) or "none"
        file_lines.append(
            f"- {f['relPath']} ({f.get('lines', 0)}L, blastScore={f.get('blastScore', 0)})\n"
            f"  imports: {imps}\n"
            f"  callers: {callers}"
        )
    for rule in matched_rules:
        for comp in rule.get("allowed") or []:
            key = comp.lower()
            if key not in listed_paths:
                listed_paths.add(key)
                file_lines.append(
                    f"- {comp} (generated companion artifact — auto-allowed for `{rule['prefix']}*` waves)"
                )

    finding_lines = []
    for item in wave.get("findings") or []:
        rng = f"{item.get('lineStart', 0)}-{item.get('lineEnd', item.get('lineStart', 0))}"
        verify_note = str(item.get("verifyNote") or "").strip()
        note_line = f"\n  Prior critic/verify note: {verify_note}" if verify_note else ""
        finding_lines.append(
            f"- [{item['id']}] ({item['priority']} / {item['category']}) {item['file']}:{rng}\n"
            f"  Title: {item.get('title', '')}\n"
            f"  Scenario: {item.get('scenario', '')}\n"
            f"  Fix hint: {item.get('fixHint', '')}\n"
            f"  Evidence: {item.get('evidence', '')}{note_line}"
        )

    companion_rule_block = ""
    if matched_rules:
        sync_notes = []
        for rule in matched_rules:
            allowed_str = ", ".join(f"`{p}`" for p in rule.get("allowed") or [])
            cmd_parts = []
            if rule.get("build_cmd"):
                cmd_parts.append(f"run `{rule['build_cmd']}`")
            if rule.get("check_cmd"):
                cmd_parts.append(f"verify `{rule['check_cmd']}` passes")
            cmd_clause = " and ".join(cmd_parts) if cmd_parts else f"keep {allowed_str} synchronized"
            sync_notes.append(
                f"After ANY edit under `{rule['prefix']}`, {cmd_clause} ({allowed_str} already included in allowedFiles/lease)."
            )
        companion_rule_block = "\n8. GENERATED ARTIFACT SYNC: " + " ".join(sync_notes)

    return f"""[WAVE_LEASE:{lease_token}]
Autonomous Fix Wave `{wave['waveId']}` (subsystem: `{wave.get('subsystem', '')}`) in `{target_dir}`.

ALLOWED TARGET FILES (plus `tests/**` for regression tests ONLY):
{chr(10).join(file_lines)}

VERIFIED FINDINGS TO RESOLVE:
{chr(10).join(finding_lines)}

STRICT ENGINEERING RULES (NON-NEGOTIABLE):
1. Do NOT call `ask_question` or wait for user approval; this wave is pre-authorized via lease.
2. Inspect exact lines and 1-hop callers BEFORE editing. If a finding is already guarded/impossible on current code, mark `outcome: "false_positive"` with exact line proof.
3. For every real bug:
   - Fix the ROOT CAUSE with a minimal, surgical `edit_file` diff. NEVER swallow errors (`catch {{}}`) or hardcode test workarounds.
   - Preserve ALL exported signatures and caller contracts.
   - Add or extend a focused regression test in `tests/` that FAILS on the buggy code and PASSES with your fix.
4. NEVER delete existing tests, weaken existing assertions, or add `.skip`/`.todo`. Automated diff-tampering guards will reject the wave.
5. NEVER edit files outside the allowed target files and `tests/**`.
6. NEVER call `process.chdir()` inside tests — always pass explicit `path.resolve(...)` / absolute paths so parallel `node --test` runs never corrupt shared CWD state.
7. Run the relevant `node --test <testfile>` command(s) before calling `finish`, and return exact JSON matching the required schema.{companion_rule_block}"""


def build_revision_prompt(wave, lease_token, layer3_issues, critic_res, allowed_files=None, rules=None):
    blocks = []
    if layer3_issues:
        blocks.append("DETERMINISTIC LAYER-3 FAILURES:\n" + "\n".join(f"- {x}" for x in layer3_issues))
    if isinstance(critic_res, dict):
        blocks.append(f"INDEPENDENT CRITIC VERDICT: {critic_res.get('verdict')} — {critic_res.get('summary', '')}")
        defects = critic_res.get("new_defects") or []
        if defects:
            blocks.append("CRITIC DEFECTS:\n" + "\n".join(f"- {d}" for d in defects))
        for chk in critic_res.get("finding_checks") or []:
            if not chk.get("root_cause_fixed") or not chk.get("test_proves_fix"):
                blocks.append(
                    f"- [{chk.get('id')}] root_cause_fixed={chk.get('root_cause_fixed')}, "
                    f"test_proves_fix={chk.get('test_proves_fix')}: {chk.get('note', '')}"
                )
    sync_note = ""
    matched_rules = match_companion_rules(allowed_files, rules)
    if matched_rules:
        parts = []
        for rule in matched_rules:
            cmds = [f"`{c}`" for c in (rule.get("build_cmd"), rule.get("check_cmd")) if c]
            allowed_str = ", ".join(f"`{p}`" for p in rule.get("allowed") or [])
            if cmds:
                parts.append(f"if you edited `{rule['prefix']}*`, re-run {' and '.join(cmds)} so {allowed_str} stays in sync")
        if parts:
            sync_note = " " + "; ".join(parts) + "."
    return f"""[WAVE_LEASE:{lease_token}]
Wave `{wave['waveId']}` FAILED verification/critic review. You have ONE repair turn to fix every issue below cleanly:

{chr(10).join(blocks)}

Repair the root cause and tests surgically without weakening any existing assertions or touching out-of-scope files.{sync_note} Re-run targeted `node --test` checks, then call `finish` with updated JSON."""


def build_critic_prompt(wave, fixer_res, diff_text, test_report):
    finding_lines = []
    for item in wave.get("findings") or []:
        finding_lines.append(
            f"- [{item['id']}] ({item['priority']}/{item['category']}) {item['file']}:{item.get('lineStart', 0)}-{item.get('lineEnd', 0)} — {item.get('title', '')}\n"
            f"  Scenario: {item.get('scenario', '')}"
        )
    return f"""Perform an independent, adversarial READ-ONLY review of Fix Wave `{wave['waveId']}` in `{target_dir}`.
Do NOT edit any files. Verify ONLY against real source code, callers, and the git diff below.

TARGET FINDINGS:
{chr(10).join(finding_lines)}

FIXER SELF-REPORT:
{json.dumps(fixer_res, ensure_ascii=False, indent=2)[:4000]}

AUTOMATED LAYER-3 TEST SUMMARY:
ok={test_report.get('ok')} | files={test_report.get('files')} | summary={test_report.get('summary')}

GIT DIFF OF THIS WAVE:
```diff
{diff_text}
```

AUDIT CHECKLIST (be strict):
1. For each finding ID: does the diff genuinely fix the ROOT CAUSE (not a silent swallow, shallow mask, or test hack)?
2. Does the added/updated regression test genuinely prove the fix (would it fail before this diff)?
3. Did the diff introduce ANY new bugs: race conditions, Windows path/locking hazards, resource leaks, prototype pollution, or broken caller contracts?
4. Verdict:
   - `"APPROVE"` ONLY if all fixed findings address root causes, tests are genuine, and zero new defects were introduced.
   - `"REVISE"` if fixable issues exist (list exact actionable defects in `new_defects`).
   - `"REJECT"` if the patch is fundamentally unsafe, breaks contracts, or fakes tests."""


# =========================================================================
# MAIN 5-LAYER AUTONOMOUS WAVE LOOP
# =========================================================================

phase("Pre-Flight & Baseline Check")
pre_tracked, pre_untracked_init = snapshot_git_status()
if not allow_dirty and pre_tracked:
    raise RuntimeError(
        f"Refusing to start wave fixer on dirty git working tree ({len(pre_tracked)} modified tracked file(s): "
        f"{', '.join(sorted(pre_tracked)[:8])}). Commit or stash first, or pass allow_dirty=True."
    )
if not auto_commit and max_waves > 1:
    log("Warning: auto_commit=False with max_waves>1; clamping max_waves to 1 for safe rollback boundaries.")
    max_waves = 1

status_start = run_ledger("status", ["--json"])
log(
    f"Ledger ready: verified={status_start['findings']['byStatus'].get('verified', 0)} | "
    f"tested={status_start['findings']['byStatus'].get('tested', 0)} | "
    f"blocked={status_start['findings']['byStatus'].get('blocked', 0)}"
)

attempted_ids = set()
waves_committed = 0
waves_rolled_back = 0
consecutive_rollbacks = 0
last_full_suite_wave = 0
wave_summaries = []

for wave_num in range(1, max_waves + 1):
    wave_args = [
        "--priority",
        ",".join(priorities),
        "--status",
        "verified",
        "--max-bugs",
        str(max_bugs_per_wave),
        "--max-files",
        str(max_files_per_wave),
        "--count",
        "1",
        "--json",
    ]
    if include_prefixes:
        wave_args.extend(["--include", ",".join(include_prefixes)])
    if exclude_prefixes:
        wave_args.extend(["--exclude", ",".join(exclude_prefixes)])
    if attempted_ids:
        wave_args.extend(["--exclude-ids", ",".join(sorted(attempted_ids))])

    plan = run_ledger("next-fix-wave", wave_args)
    waves = plan.get("waves") or []
    if not waves:
        log("No more eligible verified findings remaining. Stopping wave loop.")
        break

    wave = waves[0]
    wave_id = f"wave-{wave_num:02d}-{wave.get('subsystem', 'root')}"
    wave["waveId"] = wave_id
    finding_ids = [f["id"] for f in (wave.get("findings") or [])]
    allowed_files = expand_wave_allowed_files([f["relPath"] for f in (wave.get("files") or [])])
    for fid in finding_ids:
        attempted_ids.add(fid)

    phase(f"Wave {wave_num}/{max_waves}: {', '.join(finding_ids)} ({', '.join(allowed_files)})")
    log(f"Starting {wave_id}: files={allowed_files} | findings={finding_ids}")

    _, pre_wave_untracked = snapshot_git_status()
    lease_info = run_node_json(
        VERIFIER_SCRIPT,
        "lease-acquire",
        [
            "--lease-id",
            wave_id,
            "--pid",
            str(os.getpid()),
            "--allowed-files",
            ",".join(allowed_files),
            "--ttl-ms",
            str(25 * 60 * 1000),
        ],
    )
    lease_token = lease_info["lease"]["token"]
    wave_accepted = False
    failure_reasons = []
    fixer = None

    try:
        fixer = agent(
            "You are a surgical senior software engineer fixing verified audit findings with TDD discipline.",
            role=f"Fixer {wave_id}",
            type_name="self",
            model=fix_model,
        )

        fixer_res = None
        critic_res = None
        test_report = None

        for attempt in range(max_retries_per_wave + 1):
            if attempt == 0:
                fixer_res = await fixer(build_fixer_prompt(wave, lease_token, allowed_files), FIX_SCHEMA)
            else:
                log(f"{wave_id}: running bounded repair turn {attempt}/{max_retries_per_wave}")
                fixer_res = await fixer(
                    build_revision_prompt(wave, lease_token, failure_reasons, critic_res, allowed_files),
                    FIX_SCHEMA,
                )

            failure_reasons = []

            # Layer 3A: Diff scope, test-tampering, syntax, contracts
            diff_guard = run_node_json(
                VERIFIER_SCRIPT,
                "check-diff",
                ["--base-ref", "HEAD", "--allowed-files", ",".join(allowed_files)],
            )
            changed_files = diff_guard.get("changedFiles") or []

            # Handle waves where every finding was confirmed false_positive with no edits
            all_fp = (
                isinstance(fixer_res, dict)
                and len(fixer_res.get("results") or []) > 0
                and all(r.get("outcome") == "false_positive" for r in (fixer_res.get("results") or []))
                and len(changed_files) == 0
            )
            if not all_fp and len(changed_files) == 0:
                failure_reasons.append("No files were modified despite non-false_positive findings.")

            if diff_guard.get("outOfScopeFiles"):
                failure_reasons.append(f"Out-of-scope edits: {diff_guard['outOfScopeFiles']}")
            for v in diff_guard.get("tamperingViolations") or []:
                failure_reasons.append(f"Test tampering ({v.get('kind')}): {v.get('detail')}")
            for s in diff_guard.get("syntaxErrors") or []:
                failure_reasons.append(f"Syntax error in {s.get('file')}: {s.get('error')}")
            for b in (diff_guard.get("contracts") or {}).get("brokenImports") or []:
                failure_reasons.append(f"Broken contract in {b.get('file')}: {b.get('title')}")

            # Layer 3B: Two-stage tests — fast impacted micro-tests FIRST, then periodic full suite only if impacted pass
            run_full_now = full_suite_every > 0 and ((waves_committed + 1) % full_suite_every == 0)
            has_fixed_claims = any(
                isinstance(r, dict) and r.get("outcome") == "fixed"
                for r in ((fixer_res or {}).get("results") or [])
            )
            if not failure_reasons and not all_fp:
                disc = run_node_json(
                    VERIFIER_SCRIPT,
                    "discover-tests",
                    ["--files", ",".join(changed_files), "--max-tests", "12"],
                )
                impacted_tests = disc.get("testFiles") or []
                if has_fixed_claims and len(impacted_tests) == 0:
                    test_report = {"ok": False, "exitCode": 1, "files": [], "summary": {}, "failures": []}
                    failure_reasons.append(
                        "No impacted or regression test files found for fixed findings. "
                        "Add or extend a regression test under tests/ that proves each fix."
                    )
                else:
                    try:
                        impacted_report = run_node_json(
                            VERIFIER_SCRIPT,
                            "run-tests",
                            ["--files", ",".join(impacted_tests)],
                        )
                    except subprocess.TimeoutExpired:
                        impacted_report = {
                            "ok": False,
                            "timedOut": True,
                            "exitCode": 124,
                            "files": impacted_tests,
                            "durationMs": cmd_timeout_sec * 1000,
                            "summary": {},
                            "failures": [
                                {
                                    "name": "Impacted tests timeout",
                                    "file": "",
                                    "excerpt": f"Impacted tests timed out after {cmd_timeout_sec}s.",
                                }
                            ],
                            "failedFiles": [],
                            "flakyCleared": [],
                            "tail": "",
                        }
                    test_report = impacted_report
                    if not impacted_report.get("ok"):
                        failure_reasons.append(
                            f"Impacted tests failed (exit={impacted_report.get('exitCode')}, summary={impacted_report.get('summary')}):\n"
                            f"{format_test_failure_detail(impacted_report)}"
                        )
                    elif run_full_now:
                        log(f"{wave_id}: impacted tests passed ({len(impacted_tests)} files); running periodic full test suite (timeout={full_suite_timeout_sec}s)")
                        full_report = run_full_test_suite_safe(changed_files)
                        test_report = full_report
                        if full_report.get("flakyCleared"):
                            log(f"{wave_id}: WARNING — cleared unrelated parallel flaky files in isolation: {full_report['flakyCleared']}")
                        if not full_report.get("ok"):
                            failure_reasons.append(
                                f"Full test suite failed (exit={full_report.get('exitCode')}, summary={full_report.get('summary')}):\n"
                                f"{format_test_failure_detail(full_report)}"
                            )
            else:
                test_report = {"ok": all_fp, "files": [], "summary": {}, "failures": []}

            # Layer 4: Independent Read-Only Critic (fresh context)
            if not failure_reasons:
                diff_text = build_wave_diff_text()
                critic_res = await agent(
                    build_critic_prompt(wave, fixer_res, diff_text, test_report),
                    schema=CRITIC_SCHEMA,
                    role=f"Critic {wave_id}",
                    type_name="research",
                    model=critic_model,
                )
                verdict = str((critic_res or {}).get("verdict") or "REJECT").upper()
                if verdict == "APPROVE":
                    wave_accepted = True
                    if run_full_now:
                        last_full_suite_wave = waves_committed + 1
                    break
                if verdict == "REJECT":
                    failure_reasons.append(f"Critic REJECT: {(critic_res or {}).get('summary', '')}")
                    break
                failure_reasons.append(f"Critic REVISE: {(critic_res or {}).get('summary', '')}")

        # Layer 5: Commit + Record OR Hard Rollback + Blocked
        if wave_accepted:
            updates = []
            res_by_id = {r["id"]: r for r in (fixer_res.get("results") or []) if isinstance(r, dict) and r.get("id")}
            critic_by_id = {
                c["id"]: c for c in (critic_res.get("finding_checks") or []) if isinstance(c, dict) and c.get("id")
            }
            for fid in finding_ids:
                fr = res_by_id.get(fid, {})
                cr = critic_by_id.get(fid, {})
                outcome = fr.get("outcome", "fixed")
                note = f"[{wave_id}] {fr.get('note', '')} | Critic: {cr.get('note', 'approved')}".strip()
                if outcome == "false_positive":
                    updates.append({"id": fid, "status": "false_positive", "note": note})
                elif outcome in ("needs_human", "skipped"):
                    updates.append({"id": fid, "status": "blocked", "note": note})
                else:
                    updates.append(
                        {
                            "id": fid,
                            "status": "tested",
                            "note": note,
                            "testRef": fr.get("test_ref") or ",".join((test_report or {}).get("files") or [])[:240],
                        }
                    )

            diff_final = run_node_json(
                VERIFIER_SCRIPT,
                "check-diff",
                ["--base-ref", "HEAD", "--allowed-files", ",".join(allowed_files), "--no-contracts"],
            )
            final_touched = diff_final.get("changedFiles") or []
            commit_sha = ""
            if auto_commit and final_touched:
                run_git(["add", "--", *final_touched], check=True)
                msg = f"fix(audit-wave): resolve {', '.join(finding_ids[:6])} ({wave.get('subsystem', 'core')})"
                run_git(["commit", "-m", msg], check=True)
                commit_sha = run_git(["rev-parse", "--short", "HEAD"], check=True).stdout.strip()

            run_ledger("triage", ["--stdin", "--json"], stdin_obj={"updates": updates})
            waves_committed += 1
            consecutive_rollbacks = 0
            wave_summaries.append(
                f"PASS {wave_id}: findings={finding_ids} | files={final_touched} | commit={commit_sha or 'uncommitted'}"
            )
            log(f"Wave {wave_id} ACCEPTED & saved (commit={commit_sha or 'none'})")
        else:
            removed_untracked = rollback_wave_changes(pre_wave_untracked)
            reason_short = "; ".join(failure_reasons)[:500] or "Verification/critic failed"
            updates = [{"id": fid, "status": "blocked", "note": f"[{wave_id} ROLLBACK] {reason_short}"} for fid in finding_ids]
            run_ledger("triage", ["--stdin", "--json"], stdin_obj={"updates": updates})
            waves_rolled_back += 1
            consecutive_rollbacks += 1
            wave_summaries.append(f"ROLLBACK {wave_id}: findings={finding_ids} | reason={reason_short}")
            log(f"Wave {wave_id} ROLLED BACK (removed untracked={removed_untracked}): {reason_short}")
            if consecutive_rollbacks >= max_consecutive_rollbacks:
                log(f"Circuit breaker tripped: {consecutive_rollbacks} consecutive rollbacks. Stopping.")
                break
    finally:
        if fixer is not None:
            del fixer
        try:
            run_node_json(
                VERIFIER_SCRIPT,
                "lease-release",
                ["--lease-id", wave_id, "--token", lease_token],
            )
        except Exception as rel_exc:
            log(f"Warning: failed to release lease {wave_id}: {rel_exc}")

# Final Full-Suite Regression Verification
final_full_res = None
if waves_committed > 0 and run_final_full_suite and last_full_suite_wave != waves_committed:
    phase("Final Full Test Suite Gate")
    final_full_res = run_full_test_suite_safe()
    if final_full_res.get("flakyCleared"):
        log(f"Final full suite WARNING — cleared unrelated parallel flaky files in isolation: {final_full_res['flakyCleared']}")
    log(
        f"Final full suite: ok={final_full_res.get('ok')} | timedOut={final_full_res.get('timedOut')} | "
        f"summary={final_full_res.get('summary')} | durationMs={final_full_res.get('durationMs')}"
    )
    if not final_full_res.get("ok"):
        log(f"Final full suite failure detail:\n{format_test_failure_detail(final_full_res)}")

phase("Final Wave Fixer Summary")
status_end = run_ledger("status", ["--json"])
report_flags = []
if report_out:
    report_flags.extend(["--out", report_out])
if report_out:
    run_ledger("report", report_flags, parse_json=False)

summary_lines = [
    f"Autonomous Wave Fixer finished: committed={waves_committed}, rolled_back={waves_rolled_back}",
    f"Ledger status: verified={status_end['findings']['byStatus'].get('verified', 0)} | "
    f"tested={status_end['findings']['byStatus'].get('tested', 0)} | "
    f"blocked={status_end['findings']['byStatus'].get('blocked', 0)} | "
    f"false_positive={status_end['findings']['byStatus'].get('false_positive', 0)}",
]
if final_full_res is not None:
    flaky_note = f" | flakyCleared={final_full_res.get('flakyCleared')}" if final_full_res.get("flakyCleared") else ""
    timeout_note = " | TIMED_OUT" if final_full_res.get("timedOut") else ""
    summary_lines.append(
        f"Final full suite: ok={final_full_res.get('ok')} ({final_full_res.get('summary')}){flaky_note}{timeout_note}"
    )
summary_lines.extend(wave_summaries)
output_text = "\n".join(summary_lines)
log(output_text)
print(output_text)
