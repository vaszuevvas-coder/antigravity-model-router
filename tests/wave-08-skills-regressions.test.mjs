import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { registerSuiteLifecycle } from './helpers/router-test-env.mjs';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const HARVESTER_SCRIPT = path.resolve(
  REPO_ROOT,
  'skills',
  'rd-innovation-harvester',
  'scripts',
  'run-rd-harvester.py'
);

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function rmSafe(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true });
  } catch {
    // ignore cleanup race on Windows
  }
}

function runPython(pyCode) {
  const candidates = process.platform === 'win32'
    ? [['python', ['-B', '-c', pyCode]], ['py', ['-3', '-B', '-c', pyCode]], ['python3', ['-B', '-c', pyCode]]]
    : [['python3', ['-B', '-c', pyCode]], ['python', ['-B', '-c', pyCode]]];

  let lastErr = null;
  for (const [bin, args] of candidates) {
    try {
      return execFileSync(bin, args, {
        cwd: REPO_ROOT,
        encoding: 'utf8',
        stdio: 'pipe',
        timeout: 25_000,
        windowsHide: true,
      });
    } catch (err) {
      if (err?.code === 'ENOENT' || err?.code === 'EACCES' || err?.status === 9009) {
        lastErr = err;
        continue;
      }
      throw new Error(
        `Python failed (${bin}): ${err?.stderr || ''}\n${err?.stdout || ''}\n${err?.message || ''}`
      );
    }
  }
  throw lastErr || new Error('No Python 3 interpreter found');
}

// ============================================================================
// AUD-1096: Track ID uniqueness & Phase 2 idea ID deduplication
// ============================================================================
test('AUD-1096: normalize_tracks enforces unique IDs for non-ASCII/dict collisions and deduplicate_wave1_ideas prevents verdict overwrites', () => {
  const py = `
import ast, datetime, errno, json, os, re, time, uuid
from pathlib import Path

src = open(${JSON.stringify(HARVESTER_SCRIPT)}, "r", encoding="utf-8").read()
tree = ast.parse(src)
ns = {"datetime": datetime, "errno": errno, "json": json, "os": os, "re": re, "time": time, "uuid": uuid, "Path": Path}
keep_assigns = {"DEFAULT_TRACKS", "DEPTH_PROFILES", "SKIP_WALK_DIRS"}
keep_funcs = {"normalize_repo_areas", "normalize_tracks", "deduplicate_wave1_ideas", "partition_reality_check_ideas"}
body = []
for node in tree.body:
    if isinstance(node, ast.Assign) and any(isinstance(t, ast.Name) and t.id in keep_assigns for t in node.targets):
        body.append(node)
    elif isinstance(node, ast.FunctionDef) and node.name in keep_funcs:
        body.append(node)
exec(compile(ast.Module(body=body, type_ignores=[]), "<test>", "exec"), ns)

# Non-ASCII Russian tracks sharing an ASCII keyword must NOT collide
ru_tracks = ns["normalize_tracks"](
    ["Оптимизация GPU индекса", "Кэш GPU дистилляции", "Мониторинг GPU памяти"],
    5,
)
ru_ids = [t["id"] for t in ru_tracks]
assert len(ru_ids) == 3 and len(set(ru_ids)) == 3, f"Colliding Russian track IDs: {ru_ids}"
assert ru_ids == ["GPU", "GPU_2", "GPU_3"], ru_ids

# Dict track collisions + mixed dict/string collisions + existing _2 suffix collision
mixed_tracks = ns["normalize_tracks"](
    [
        {"id": "GPU_2", "title": "Explicit GPU_2"},
        {"id": "GPU", "title": "First GPU"},
        {"id": "GPU", "title": "Duplicate dict GPU"},
        "Кэш GPU дистилляции",
    ],
    5,
)
mixed_ids = [t["id"] for t in mixed_tracks]
assert len(mixed_ids) == 4 and len(set(mixed_ids)) == 4, f"Colliding mixed track IDs: {mixed_ids}"

# Phase 2 idea ID deduplication handles overlapping IDs and non-string/empty IDs
wave1_results = [
    {
        "track": "GPU",
        "ideas": [
            {"id": "GPU-1", "title": "Violates Non-Goal"},
            {"id": "", "title": "Empty ID idea"},
            {"id": ["unhashable"], "title": "Unhashable ID idea"},
        ],
    },
    {
        "track": "GPU_2",
        "ideas": [
            {"id": "GPU-1", "title": "Valid idea from track 2"},
            {"id": "GPU-1", "title": "Third duplicate"},
        ],
    },
]
all_ideas = ns["deduplicate_wave1_ideas"](wave1_results, ru_tracks)
assert len(all_ideas) == 5, all_ideas
idea_ids = [i["id"] for i in all_ideas]
assert all(isinstance(i, str) and i.strip() for i in idea_ids), idea_ids
assert len(set(idea_ids)) == 5, f"Duplicate idea IDs survived: {idea_ids}"
assert idea_ids[0] == "GPU-1" and idea_ids[3] == "GPU-1_2" and idea_ids[4] == "GPU-1_3", idea_ids

# RealityCheck verdicts for distinct deduplicated IDs do not clobber each other
verdicts = [
    {"verdicts": [
        {"id": idea_ids[0], "verdict": "reject", "non_goal_conflict": True, "evidence": "Non-Goal conflict"},
        {"id": idea_ids[3], "verdict": "keep", "non_goal_conflict": False, "evidence": "Verified valid"},
    ]}
]
surv, rej, _ = ns["partition_reality_check_ideas"]([all_ideas[0], all_ideas[3]], verdicts, double_critique=False)
assert [s["id"] for s in surv] == [idea_ids[3]], surv
assert [r["id"] for r in rej] == [idea_ids[0]], rej
print("AUD_1096_OK")
`;
  const out = runPython(py);
  assert.match(out, /AUD_1096_OK/);
});

// ============================================================================
// AUD-1094: Schema validation in safe_run_agent + retries/fallbacks + list guards
// ============================================================================
test('AUD-1094: safe_run_agent validates schema required keys/types/non-empty markdown and retries or falls back cleanly', () => {
  const py = `
import ast, asyncio, json, re

src = open(${JSON.stringify(HARVESTER_SCRIPT)}, "r", encoding="utf-8").read()
tree = ast.parse(src)
logs = []
agent_calls = []
responses = []

async def mock_agent(prompt, schema=None, role="", type_name="self", workspace="inherit", model="inherit"):
    agent_calls.append({"role": role, "model": model, "schema": schema})
    return responses.pop(0)

ns = {"json": json, "re": re, "agent": mock_agent, "log": logs.append}
keep_assigns = {
    "INVENTORY_SCHEMA", "IDEA_ITEM_SCHEMA", "WAVE1_SCHEMA", "WAVE2_SCHEMA",
    "REALITY_CHECK_SCHEMA", "SKEPTIC_FILTER_SCHEMA", "REPORT_SCHEMA",
}
keep_funcs = {"parse_agent_dict", "validate_agent_output", "safe_run_agent"}
body = []
for node in tree.body:
    if isinstance(node, ast.Assign) and any(isinstance(t, ast.Name) and t.id in keep_assigns for t in node.targets):
        body.append(node)
    elif isinstance(node, (ast.FunctionDef, ast.AsyncFunctionDef)) and node.name in keep_funcs:
        body.append(node)
exec(compile(ast.Module(body=body, type_ignores=[]), "<test>", "exec"), ns)

async def run_checks():
    # 1. Empty dict {} for SKEPTIC_FILTER_SCHEMA retries on flash and falls back to fallback_accepted
    responses[:] = [{}, {"error": "malformed"}]
    agent_calls.clear()
    fb = {"accepted": [{"id": "i1"}], "rejected": [], "summary_stats": "fallback"}
    res1 = await ns["safe_run_agent"]("prompt", ns["SKEPTIC_FILTER_SCHEMA"], "Skeptic", model="inherit", fallback=fb)
    assert len(agent_calls) == 2, agent_calls
    assert agent_calls[0]["model"] == "inherit" and agent_calls[1]["model"] == "flash", agent_calls
    assert res1.get("_failed") is True and res1["accepted"] == [{"id": "i1"}], res1

    # 2. Non-list verdicts (0) fails schema validation -> attempt 2 valid dict succeeds
    responses[:] = [{"verdicts": 0}, {"verdicts": [{"id": "i1", "verdict": "keep"}]}]
    agent_calls.clear()
    res2 = await ns["safe_run_agent"]("prompt", ns["REALITY_CHECK_SCHEMA"], "Reality", model="inherit", fallback={"verdicts": []})
    assert len(agent_calls) == 2, agent_calls
    assert not res2.get("_failed") and len(res2["verdicts"]) == 1, res2

    # 3. Non-list verdicts on both attempts returns _failed=True fallback
    responses[:] = [{"verdicts": 0}, {"verdicts": [123]}]
    res3 = await ns["safe_run_agent"]("prompt", ns["REALITY_CHECK_SCHEMA"], "Reality", model="inherit", fallback={"verdicts": []})
    assert res3.get("_failed") is True and res3["verdicts"] == [], res3

    # 4. Empty or whitespace-only markdown fails REPORT_SCHEMA validation and falls back to Markdown fallback
    responses[:] = [{"markdown": "", "top_highlights": []}, {"markdown": "   \\n\\t ", "top_highlights": ["x"]}]
    fb_report = {"markdown": "# Fallback Report\\n", "top_highlights": ["ok"]}
    res4 = await ns["safe_run_agent"]("prompt", ns["REPORT_SCHEMA"], "Report", model="inherit", fallback=fb_report)
    assert res4.get("_failed") is True and res4["markdown"] == "# Fallback Report\\n", res4

    # 5. Non-list deepened_ideas (1) fails WAVE2_SCHEMA validation
    responses[:] = [{"deepened_ideas": 1, "cross_track_synergies": []}, {"deepened_ideas": [], "cross_track_synergies": []}]
    res5 = await ns["safe_run_agent"]("prompt", ns["WAVE2_SCHEMA"], "Wave2", model="flash", fallback={"deepened_ideas": [], "cross_track_synergies": []})
    assert not res5.get("_failed") and res5["deepened_ideas"] == [], res5

    # 6. Boolean must not pass as integer in schema validation
    ok_bool, _ = ns["validate_agent_output"]({"n": True}, {"type": "object", "required": ["n"], "properties": {"n": {"type": "integer"}}})
    assert ok_bool is False

asyncio.run(run_checks())
print("AUD_1094_OK")
`;
  const out = runPython(py);
  assert.match(out, /AUD_1094_OK/);
});

// ============================================================================
// AUD-1095: Fail-closed verdict normalization, strict boolean parsing, non-hashable & non-list guards
// ============================================================================
test('AUD-1095: partition_reality_check_ideas is fail-closed on casing/unknown verdicts and safe on non-list verdicts or non-hashable IDs', () => {
  const py = `
import ast

src = open(${JSON.stringify(HARVESTER_SCRIPT)}, "r", encoding="utf-8").read()
tree = ast.parse(src)
ns = {}
body = [n for n in tree.body if isinstance(n, ast.FunctionDef) and n.name == "partition_reality_check_ideas"]
exec(compile(ast.Module(body=body, type_ignores=[]), "<test>", "exec"), ns)

partition = ns["partition_reality_check_ideas"]

ideas = [
    {"id": "case_reject_1", "title": "Capitalized Reject"},
    {"id": "case_reject_2", "title": "UPPER REJECT"},
    {"id": "case_reject_3", "title": "Padded reject"},
    {"id": "unknown_drop", "title": "Drop verdict"},
    {"id": "unknown_dup", "title": "Duplicate verdict"},
    {"id": "empty_verdict", "title": "Empty verdict"},
    {"id": "none_verdict", "title": "None verdict"},
    {"id": "str_false_keep", "title": "Keep with string false conflict"},
    {"id": "str_true_keep", "title": "Keep with string true conflict"},
    {"id": "upper_merge", "title": "Upper MERGE"},
    {"id": ["list_id"], "title": "Unhashable list idea id"},
    {"id": {"dict": "id"}, "title": "Unhashable dict idea id"},
]

reality_results = [
    # Non-list verdicts must NOT crash with TypeError and must count as failed_chunks
    {"verdicts": 0},
    {"verdicts": True},
    {"verdicts": "not_a_list"},
    {
        "verdicts": [
            # Non-hashable & invalid IDs must NOT crash
            {"id": ["bad"], "verdict": "keep"},
            {"id": {"bad": 1}, "verdict": "reject"},
            {"id": "   ", "verdict": "keep"},
            {"id": "case_reject_1", "verdict": "Reject", "non_goal_conflict": False, "evidence": "dup"},
            {"id": "case_reject_2", "verdict": "REJECT", "non_goal_conflict": False, "evidence": "dup"},
            {"id": "case_reject_3", "verdict": " reject ", "non_goal_conflict": False, "evidence": "dup"},
            {"id": "unknown_drop", "verdict": "drop", "non_goal_conflict": False, "evidence": "drop it"},
            {"id": "unknown_dup", "verdict": "duplicate", "non_goal_conflict": False, "evidence": "already exists"},
            {"id": "empty_verdict", "verdict": "", "non_goal_conflict": False},
            {"id": "none_verdict", "verdict": None, "non_goal_conflict": False},
            # String "false" MUST NOT be truthy; valid idea survives
            {"id": "str_false_keep", "verdict": " KEEP ", "non_goal_conflict": "false", "evidence": "ok"},
            # String "true" MUST trigger rejection even with keep verdict
            {"id": "str_true_keep", "verdict": "keep", "non_goal_conflict": " True ", "evidence": "violates non-goal"},
            {"id": "upper_merge", "verdict": "MERGE", "non_goal_conflict": False, "evidence": "fold into core"},
            # Later "keep" must NOT overwrite earlier "Reject"
            {"id": "case_reject_1", "verdict": "keep", "non_goal_conflict": False, "evidence": "overwrite attempt"},
        ]
    },
]

# Express mode (double_critique=False)
surv_exp, rej_exp, meta_exp = partition(ideas, reality_results, double_critique=False)
surv_exp_ids = [s["id"] for s in surv_exp]
assert surv_exp_ids == ["str_false_keep", "upper_merge"], f"Unexpected express survivors: {surv_exp_ids}"
assert all(s["reality_check_failed"] is False for s in surv_exp), surv_exp
assert surv_exp[0]["reality_check"]["verdict"] == "keep" and surv_exp[0]["reality_check"]["non_goal_conflict"] is False
assert surv_exp[1]["reality_check"]["verdict"] == "merge"
assert len(rej_exp) == len(ideas) - 2, f"Expected 10 rejected, got {len(rej_exp)}: {rej_exp}"
assert meta_exp["failed_chunks"] == 3, meta_exp

# Deep mode (double_critique=True): invalid/rejected verdicts STILL never enter surviving_ideas
surv_deep, rej_deep, meta_deep = partition(ideas, reality_results, double_critique=True)
surv_deep_verified = [s["id"] for s in surv_deep if not s.get("reality_check_failed")]
assert surv_deep_verified == ["str_false_keep", "upper_merge"], surv_deep_verified
rej_deep_ids = {r["id"] for r in rej_deep if isinstance(r.get("id"), str)}
for must_reject in ("case_reject_1", "case_reject_2", "case_reject_3", "unknown_drop", "unknown_dup", "empty_verdict", "none_verdict", "str_true_keep"):
    assert must_reject in rej_deep_ids, f"{must_reject} leaked out of pre_rejected: {rej_deep_ids}"

print("AUD_1095_OK")
`;
  const out = runPython(py);
  assert.match(out, /AUD_1095_OK/);
});

// ============================================================================
// AUD-1097 + E2E Workflow Verification: Same-day reports never clobbered by drafts,
// mid-flight failure preserves existing report, malformed Phase 4B/5 responses recover safely
// ============================================================================
test('AUD-1097 & E2E: progressive drafts write to checkpoint_dir, existing same-day report is preserved on failure and disambiguated on completion', () => {
  const tmp = makeTempDir('wave08-harvester-e2e-');
  try {
    fs.mkdirSync(path.join(tmp, 'core'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'core', 'router.mjs'), 'export const ok = true;\n', 'utf8');
    fs.writeFileSync(path.join(tmp, 'package.json'), JSON.stringify({ name: 'demo-repo', version: '1.0.0' }), 'utf8');
    fs.writeFileSync(
      path.join(tmp, 'AGENTS.md'),
      '# Rules\n\n## Отклонённые решения (Non-Goals)\n- **No second engine**: forbidden\n',
      'utf8'
    );

    const py = `
import ast, asyncio, datetime, io, json, os, sys
from pathlib import Path

script_path = ${JSON.stringify(HARVESTER_SCRIPT)}
target_dir = Path(${JSON.stringify(tmp)})
src = open(script_path, "r", encoding="utf-8").read()
today_slug = datetime.datetime.now().strftime("%Y-%m-%d")

reports_dir = target_dir / "docs" / "rd-reports"
reports_dir.mkdir(parents=True, exist_ok=True)
existing_default = reports_dir / f"{today_slug}-rd-innovations.md"
existing_content = "# COMPLETED DEEP REPORT (DO NOT CLOBBER)\\n"
existing_default.write_text(existing_content, encoding="utf-8")

explicit_existing = reports_dir / "custom-existing.md"
explicit_content = "# EXPLICIT EXISTING REPORT (DO NOT CLOBBER ON FAILURE)\\n"
explicit_existing.write_text(explicit_content, encoding="utf-8")

def exec_workflow(run_args, mock_agent_fn):
    tree = ast.parse(src, filename=script_path)
    async_fn = ast.AsyncFunctionDef(
        name="_workflow_main",
        args=ast.arguments(posonlyargs=[], args=[], kwonlyargs=[], kw_defaults=[], defaults=[]),
        body=tree.body,
        decorator_list=[],
    )
    mod = ast.Module(body=[async_fn], type_ignores=[])
    ast.fix_missing_locations(mod)
    logs = []
    async def mock_parallel(items, fn):
        return [await fn(item) for item in items]
    ns = {
        "args": run_args,
        "WORKSPACES": [str(target_dir)],
        "agent": mock_agent_fn,
        "parallel": mock_parallel,
        "phase": lambda name: logs.append(f"PHASE:{name}"),
        "log": lambda msg: logs.append(msg),
    }
    exec(compile(mod, script_path, "exec"), ns)
    buf = io.StringIO()
    old_stdout = sys.stdout
    sys.stdout = buf
    try:
        asyncio.run(ns["_workflow_main"]())
    finally:
        sys.stdout = old_stdout
    return buf.getvalue(), logs

# Case A: Mid-flight failure with explicit output_path must NOT overwrite explicit_existing; draft lands in checkpoint_dir
ckpt_abort = target_dir / "ckpt-abort"
async def aborting_agent(prompt, schema=None, role="", **kwargs):
    if role.startswith("Inventory"):
        return {"subsystem": "s", "existing_capabilities": [], "key_files": [], "pain_points": []}
    if role.startswith("Wave1"):
        return {"track": "GPU", "search_queries": ["q"], "ideas": [{"id": "GPU-1", "track": "GPU", "title": "T", "problem": "P", "proposal": "X", "target_files": ["core/router.mjs"], "sources": ["s"], "novelty_1_to_5": 4, "effort": "S"}]}
    raise KeyboardInterrupt("Simulated mid-flight cancel after Phase 2")

aborted = False
try:
    exec_workflow(
        {
            "target_dir": str(target_dir),
            "depth": "balanced",
            "tracks": ["Оптимизация GPU индекса"],
            "output_path": str(explicit_existing),
            "checkpoint_dir": str(ckpt_abort),
        },
        aborting_agent,
    )
except KeyboardInterrupt:
    aborted = True

assert aborted, "Expected simulated KeyboardInterrupt"
assert explicit_existing.read_text(encoding="utf-8") == explicit_content, "Explicit report was clobbered before Phase 5!"
draft_file = ckpt_abort / "draft-report.md"
assert draft_file.exists(), "Progressive draft was not written to checkpoint_dir/draft-report.md"
assert "черновик после Фазы 2" in draft_file.read_text(encoding="utf-8")

# Case B: Full same-day run with default output_path + colliding Russian tracks + malformed Phase 4B & Phase 5 responses
ckpt_full = target_dir / "ckpt-full"
async def malformed_e2e_agent(prompt, schema=None, role="", **kwargs):
    if role.startswith("Inventory"):
        return {"subsystem": "core", "existing_capabilities": ["routing"], "key_files": ["core/router.mjs"], "pain_points": ["gap"]}
    if role.startswith("Wave1"):
        # Deliberately emit colliding GPU-1 from both Russian tracks
        return {
            "track": role.replace("Wave1 ", ""),
            "search_queries": ["sota 2026"],
            "ideas": [
                {
                    "id": "GPU-1",
                    "track": role,
                    "title": f"Idea from {role}",
                    "problem": "pain",
                    "proposal": "prop",
                    "target_files": ["core/router.mjs"],
                    "sources": ["https://example.com"],
                    "novelty_1_to_5": 4,
                    "effort": "S",
                }
            ],
        }
    if role.startswith("RealityCheck"):
        return {
            "verdicts": [
                {"id": "GPU-1", "verdict": "REJECT", "existing_overlap": "none", "non_goal_conflict": True, "verified_files": ["core/router.mjs"], "blast_radius": "low", "evidence": "Violates Non-Goal"},
                {"id": "GPU-1_2", "verdict": "KEEP", "existing_overlap": "none", "non_goal_conflict": "false", "verified_files": ["core/router.mjs"], "blast_radius": "low", "evidence": "Verified ok"},
            ]
        }
    if role.startswith("Skeptical Architect"):
        # Malformed {} -> must trigger retry and fallback_accepted (preserving GPU-1_2, NOT wiping to [])
        return {}
    if role.startswith("Synthesize R&D Report"):
        # Empty markdown -> must trigger retry and Markdown fallback (NOT raw critique_bundle JSON)
        return {"markdown": "   ", "top_highlights": []}
    return {}

stdout_text, _ = exec_workflow(
    {
        "target_dir": str(target_dir),
        "depth": "balanced",
        "tracks": ["Оптимизация GPU индекса", "Кэш GPU дистилляции"],
        "checkpoint_dir": str(ckpt_full),
    },
    malformed_e2e_agent,
)
result = json.loads(stdout_text)
assert result["status"] == "ok", result
assert result["raw_ideas"] == 2, result
assert result["accepted"] == 1, f"Expected fallback_accepted to preserve 1 verified idea, got: {result}"
assert result["rejected"] == 1, result

# Prior same-day report must be untouched; new report must be disambiguated
assert existing_default.read_text(encoding="utf-8") == existing_content, "Prior same-day report was overwritten!"
new_output = Path(result["output_path"])
assert new_output.resolve() != existing_default.resolve(), f"Same-day output was not disambiguated: {new_output}"
assert new_output.exists(), f"New report missing: {new_output}"
new_md = new_output.read_text(encoding="utf-8")
assert new_md.startswith("# R&D-отчёт"), f"Expected Markdown fallback instead of raw JSON: {new_md[:120]}"
assert "GPU-1_2" in new_md and "GPU-1\\"" not in new_md, new_md
assert (ckpt_full / "draft-report.md").exists()

print("AUD_1097_E2E_OK")
`;

registerSuiteLifecycle(test);
    const out = runPython(py);
    assert.match(out, /AUD_1097_E2E_OK/);
  } finally {
    rmSafe(tmp);
  }
});
