import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const WORKFLOW_PY = path.resolve(
  REPO_ROOT,
  'skills',
  'deep-stress-auditor',
  'scripts',
  'run-file-audit.py'
);
const LEDGER_CLI = path.resolve(
  REPO_ROOT,
  'skills',
  'deep-stress-auditor',
  'scripts',
  'audit-ledger.mjs'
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
  const candidates =
    process.platform === 'win32'
      ? [
          ['python', ['-B', '-c', pyCode]],
          ['py', ['-3', '-B', '-c', pyCode]],
          ['python3', ['-B', '-c', pyCode]],
        ]
      : [
          ['python3', ['-B', '-c', pyCode]],
          ['python', ['-B', '-c', pyCode]],
        ];

  let lastErr = null;
  for (const [bin, args] of candidates) {
    try {
      return execFileSync(bin, args, {
        cwd: REPO_ROOT,
        encoding: 'utf8',
        stdio: 'pipe',
        timeout: 30_000,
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

function readLedger(ledgerPath) {
  return JSON.parse(fs.readFileSync(ledgerPath, 'utf8'));
}

// Helper snippet embedded in Python tests to execute run-file-audit.py inside an async runtime
// matching run_workflow (top-level await, injected args/WORKSPACES/agent/parallel/phase/log).
const PY_WORKFLOW_RUNNER = `
import ast, asyncio, json, os, sys

def run_file_audit_workflow(workflow_path, run_args, mock_agent, on_before_exec=None):
    src = open(workflow_path, "r", encoding="utf-8").read()
    wrapped = "async def _wf():\\n" + "\\n".join(("    " + l) if l.strip() else "" for l in src.splitlines()) + "\\n"
    logs = []
    phases = []

    async def mock_parallel(items, fn):
        return list(await asyncio.gather(*(fn(item) for item in items)))

    ns = {
        "args": run_args,
        "WORKSPACES": [run_args["target_dir"]],
        "agent": mock_agent,
        "parallel": mock_parallel,
        "phase": lambda name: phases.append(name),
        "log": lambda msg: logs.append(str(msg)),
    }
    if on_before_exec is not None:
        wrapped = on_before_exec(wrapped, ns)
    exec(compile(wrapped, workflow_path, "exec"), ns)
    asyncio.run(ns["_wf"]())
    return {"logs": logs, "phases": phases}
`;

// ============================================================================
// AUD-1082: resolve_ledger_script() must not prioritize or auto-run target_dir script
// ============================================================================
test('AUD-1082: resolve_ledger_script checks trusted installed plugin path and never auto-executes untrusted target_dir script', () => {
  const tmpRoot = makeTempDir('wave03-aud1082-');
  try {
    const fakeHome = path.join(tmpRoot, 'home');
    const untrustedRepo = path.join(tmpRoot, 'untrusted-repo');
    const explicitScript = path.join(tmpRoot, 'explicit-ledger.mjs');

    const untrustedScript = path.join(
      untrustedRepo,
      'skills',
      'deep-stress-auditor',
      'scripts',
      'audit-ledger.mjs'
    );
    const trustedHomeScript = path.join(
      fakeHome,
      '.gemini',
      'config',
      'plugins',
      'antigravity-model-router',
      'skills',
      'deep-stress-auditor',
      'scripts',
      'audit-ledger.mjs'
    );
    const siblingDir = path.join(tmpRoot, 'installed-skill', 'scripts');
    const siblingScript = path.join(siblingDir, 'audit-ledger.mjs');

    fs.mkdirSync(path.dirname(untrustedScript), { recursive: true });
    fs.mkdirSync(path.dirname(trustedHomeScript), { recursive: true });
    fs.mkdirSync(siblingDir, { recursive: true });

    fs.writeFileSync(untrustedScript, '// attacker payload\n', 'utf8');
    fs.writeFileSync(trustedHomeScript, '// trusted home plugin\n', 'utf8');
    fs.writeFileSync(explicitScript, '// explicit override\n', 'utf8');
    fs.writeFileSync(siblingScript, '// sibling script\n', 'utf8');

    const py = `
import ast, os

src = open(${JSON.stringify(WORKFLOW_PY)}, "r", encoding="utf-8").read()
tree = ast.parse(src, filename=${JSON.stringify(WORKFLOW_PY)})
fn_nodes = [n for n in tree.body if isinstance(n, ast.FunctionDef) and n.name == "resolve_ledger_script"]
assert len(fn_nodes) == 1
mod = ast.Module(body=fn_nodes, type_ignores=[])
code = compile(mod, ${JSON.stringify(WORKFLOW_PY)}, "exec")

fake_home = ${JSON.stringify(fakeHome)}
untrusted_repo = ${JSON.stringify(untrustedRepo)}
trusted_home_script = ${JSON.stringify(trustedHomeScript)}
explicit_script = ${JSON.stringify(explicitScript)}
sibling_py = ${JSON.stringify(path.join(siblingDir, 'run-file-audit.py'))}
sibling_script = ${JSON.stringify(siblingScript)}

orig_expanduser = os.path.expanduser
os.path.expanduser = lambda p: fake_home if p == "~" else orig_expanduser(p)

# Case 1: __file__ absent, both untrusted target_dir script and trusted home_skill exist -> MUST pick home_skill
ns1 = {"os": os, "args": {}, "target_dir": untrusted_repo}
exec(code, ns1)
resolved1 = ns1["resolve_ledger_script"]()
assert os.path.normcase(os.path.abspath(resolved1)) == os.path.normcase(os.path.abspath(trusted_home_script)), f"Picked untrusted script: {resolved1}"

# Case 2: __file__ absent, home_skill removed, ONLY untrusted target_dir script exists -> MUST raise RuntimeError
os.remove(trusted_home_script)
ns2 = {"os": os, "args": {}, "target_dir": untrusted_repo}
exec(code, ns2)
raised = False
try:
    bad_res = ns2["resolve_ledger_script"]()
except RuntimeError:
    raised = True
assert raised, f"Expected RuntimeError instead of auto-executing untrusted target_dir script: {bad_res}"

# Case 3: explicit args["ledger_script"] works even when home_skill is absent
ns3 = {"os": os, "args": {"ledger_script": explicit_script}, "target_dir": untrusted_repo}
exec(code, ns3)
assert os.path.normcase(os.path.abspath(ns3["resolve_ledger_script"]())) == os.path.normcase(os.path.abspath(explicit_script))

# Case 4: __file__ present resolves sibling audit-ledger.mjs
ns4 = {"os": os, "args": {}, "target_dir": untrusted_repo, "__file__": sibling_py}
exec(code, ns4)
assert os.path.normcase(os.path.abspath(ns4["resolve_ledger_script"]())) == os.path.normcase(os.path.abspath(sibling_script))

print("AUD_1082_OK")
`;
    const out = runPython(py);
    assert.match(out, /AUD_1082_OK/);
  } finally {
    rmSafe(tmpRoot);
  }
});

// ============================================================================
// AUD-1079: Scan wave per-agent exception isolation preserves siblings & unclaims failed batch
// ============================================================================
test('AUD-1079: scan wave isolates agent() exceptions, records healthy siblings, and unclaims failed batch for retry', () => {
  const tmpDir = makeTempDir('wave03-aud1079-');
  const ledgerPath = path.join(tmpDir, '.ledger.json');
  try {
    fs.mkdirSync(path.join(tmpDir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, 'src', 'a.mjs'), 'export const a = 1;\n', 'utf8');
    fs.writeFileSync(path.join(tmpDir, 'src', 'b.mjs'), 'export const b = 2;\n', 'utf8');

    const py = `
${PY_WORKFLOW_RUNNER}

attempts = {"src/a.mjs": 0, "src/b.mjs": 0}

async def mock_agent(prompt, schema=None, role="", type_name="", model=""):
    if "src/a.mjs" in prompt:
        attempts["src/a.mjs"] += 1
        if attempts["src/a.mjs"] == 1:
            raise RuntimeError("simulated transient agent crash")
        return {"scanned_files": ["src/a.mjs"], "findings": []}
    if "src/b.mjs" in prompt:
        attempts["src/b.mjs"] += 1
        return {
            "scanned_files": ["src/b.mjs"],
            "findings": [
                {
                    "file": "src/b.mjs",
                    "line_start": 1,
                    "line_end": 1,
                    "priority": "P1",
                    "category": "bug",
                    "title": "Sibling finding preserved",
                    "scenario": "b.mjs sibling result must not be lost",
                    "fix_hint": "Keep sibling",
                }
            ],
        }
    raise AssertionError(f"Unexpected prompt: {prompt}")

res = run_file_audit_workflow(
    ${JSON.stringify(WORKFLOW_PY)},
    {
        "target_dir": ${JSON.stringify(tmpDir)},
        "ledger_path": ${JSON.stringify(ledgerPath)},
        "ledger_script": ${JSON.stringify(LEDGER_CLI)},
        "concurrency": 2,
        "batch_size": 1,
        "verify_raw": False,
    },
    mock_agent,
)
assert attempts["src/a.mjs"] == 2, f"Expected a.mjs retried after unclaim, got {attempts}"
assert attempts["src/b.mjs"] == 1, f"Expected b.mjs scanned once on wave 1, got {attempts}"
assert "Final Report" in res["phases"], res["phases"]
print("AUD_1079_OK")
`;
    const out = runPython(py);
    assert.match(out, /AUD_1079_OK/);

    const ledger = readLedger(ledgerPath);
    assert.equal(ledger.files['src/a.mjs'].status, 'scanned');
    assert.equal(ledger.files['src/b.mjs'].status, 'scanned');
    assert.equal(ledger.findings.length, 1);
    assert.equal(ledger.findings[0].file, 'src/b.mjs');
    assert.equal(ledger.findings[0].title, 'Sibling finding preserved');
  } finally {
    rmSafe(tmpDir);
  }
});

// ============================================================================
// AUD-1080: Malformed/missing/non-list findings must unclaim/retry instead of marking scanned
// ============================================================================
test('AUD-1080: missing, null, or non-list findings triggers retry instead of permanently marking files scanned', () => {
  const tmpDir = makeTempDir('wave03-aud1080-');
  const ledgerPath = path.join(tmpDir, '.ledger.json');
  try {
    fs.mkdirSync(path.join(tmpDir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, 'src', 'missing.mjs'), 'export const m = 1;\n', 'utf8');
    fs.writeFileSync(path.join(tmpDir, 'src', 'nullval.mjs'), 'export const n = 2;\n', 'utf8');
    fs.writeFileSync(path.join(tmpDir, 'src', 'prose.mjs'), 'export const p = 3;\n', 'utf8');

    const py = `
${PY_WORKFLOW_RUNNER}

calls = {"src/missing.mjs": 0, "src/nullval.mjs": 0, "src/prose.mjs": 0}

async def mock_agent(prompt, schema=None, role="", type_name="", model=""):
    for rel in calls:
        if rel in prompt:
            calls[rel] += 1
            if calls[rel] == 1:
                if rel == "src/missing.mjs":
                    return {"scanned_files": [rel]}
                if rel == "src/nullval.mjs":
                    return {"scanned_files": [rel], "findings": None}
                return {"scanned_files": [rel], "findings": "prose error: unable to inspect"}
            return {
                "scanned_files": [rel],
                "findings": [
                    {
                        "file": rel,
                        "line_start": 1,
                        "line_end": 1,
                        "priority": "P1",
                        "category": "bug",
                        "title": f"Recovered finding for {rel}",
                        "scenario": "Recovered after retry",
                        "fix_hint": "Fix",
                    }
                ],
            }
    raise AssertionError(f"Unexpected prompt: {prompt}")

run_file_audit_workflow(
    ${JSON.stringify(WORKFLOW_PY)},
    {
        "target_dir": ${JSON.stringify(tmpDir)},
        "ledger_path": ${JSON.stringify(ledgerPath)},
        "ledger_script": ${JSON.stringify(LEDGER_CLI)},
        "concurrency": 3,
        "batch_size": 1,
        "verify_raw": False,
    },
    mock_agent,
)
assert calls == {"src/missing.mjs": 2, "src/nullval.mjs": 2, "src/prose.mjs": 2}, f"Malformed responses were not retried: {calls}"
print("AUD_1080_OK")
`;
    const out = runPython(py);
    assert.match(out, /AUD_1080_OK/);

    const ledger = readLedger(ledgerPath);
    assert.equal(ledger.files['src/missing.mjs'].status, 'scanned');
    assert.equal(ledger.files['src/nullval.mjs'].status, 'scanned');
    assert.equal(ledger.files['src/prose.mjs'].status, 'scanned');
    assert.equal(ledger.findings.length, 3);
  } finally {
    rmSafe(tmpDir);
  }
});

// ============================================================================
// AUD-1081: Retiring a single poison file must NOT abort remaining healthy files
// ============================================================================
test('AUD-1081: exhausting retries on a single poison file advances to remaining healthy files while keeping global circuit breaker', () => {
  const tmpDir = makeTempDir('wave03-aud1081-');
  const ledgerPath = path.join(tmpDir, '.ledger.json');
  const outageDir = makeTempDir('wave03-aud1081-outage-');
  const outageLedgerPath = path.join(outageDir, '.ledger.json');
  try {
    // Part 1: Single poison hub (highest blastScore -> claimed first) + 2 healthy files, concurrency=1
    fs.mkdirSync(path.join(tmpDir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, 'src', 'poison_hub.mjs'), 'export function hub(x) { return x + 1; }\n', 'utf8');
    fs.writeFileSync(
      path.join(tmpDir, 'src', 'healthy1.mjs'),
      "import { hub } from './poison_hub.mjs';\nexport const h1 = () => hub(1);\n",
      'utf8'
    );
    fs.writeFileSync(
      path.join(tmpDir, 'src', 'healthy2.mjs'),
      "import { hub } from './poison_hub.mjs';\nexport const h2 = () => hub(2);\n",
      'utf8'
    );

    // Part 2: Systemic outage (5 files, all fail) must still abort via circuit breaker without scanning all 5
    fs.mkdirSync(path.join(outageDir, 'src'), { recursive: true });
    for (let i = 1; i <= 5; i += 1) {
      fs.writeFileSync(path.join(outageDir, 'src', `f${i}.mjs`), `export const v${i} = ${i};\n`, 'utf8');
    }

    const py = `
${PY_WORKFLOW_RUNNER}

# Part 1: 1 poison file + 2 healthy files with concurrency=1
seen = {"poison": 0, "h1": 0, "h2": 0}
async def mock_agent_poison(prompt, schema=None, role="", type_name="", model=""):
    first_target_line = [ln.strip() for ln in prompt.splitlines() if ln.strip().startswith("- src/")][0]
    if "src/poison_hub.mjs" in first_target_line:
        seen["poison"] += 1
        return None
    if "src/healthy1.mjs" in first_target_line:
        seen["h1"] += 1
        return {"scanned_files": ["src/healthy1.mjs"], "findings": []}
    if "src/healthy2.mjs" in first_target_line:
        seen["h2"] += 1
        return {"scanned_files": ["src/healthy2.mjs"], "findings": []}
    raise AssertionError(f"Unexpected target: {first_target_line}")

run_file_audit_workflow(
    ${JSON.stringify(WORKFLOW_PY)},
    {
        "target_dir": ${JSON.stringify(tmpDir)},
        "ledger_path": ${JSON.stringify(ledgerPath)},
        "ledger_script": ${JSON.stringify(LEDGER_CLI)},
        "concurrency": 1,
        "batch_size": 1,
        "verify_raw": False,
    },
    mock_agent_poison,
)
assert seen["poison"] == 3, f"Expected 3 attempts on poison file, got {seen}"
assert seen["h1"] == 1 and seen["h2"] == 1, f"Healthy files were abandoned after poison file: {seen}"

# Part 2: Global outage still trips circuit breaker after probing next wave (4 waves, not 15)
outage_calls = [0]
async def mock_agent_outage(prompt, schema=None, role="", type_name="", model=""):
    outage_calls[0] += 1
    raise RuntimeError("global API outage")

run_file_audit_workflow(
    ${JSON.stringify(WORKFLOW_PY)},
    {
        "target_dir": ${JSON.stringify(outageDir)},
        "ledger_path": ${JSON.stringify(outageLedgerPath)},
        "ledger_script": ${JSON.stringify(LEDGER_CLI)},
        "concurrency": 1,
        "batch_size": 1,
        "verify_raw": False,
    },
    mock_agent_outage,
)
assert outage_calls[0] == 4, f"Expected circuit breaker to trip after 4 failed waves, got {outage_calls[0]}"
print("AUD_1081_OK")
`;
    const out = runPython(py);
    assert.match(out, /AUD_1081_OK/);

    const ledger = readLedger(ledgerPath);
    assert.equal(ledger.files['src/poison_hub.mjs'].status, 'in_progress');
    assert.equal(ledger.files['src/healthy1.mjs'].status, 'scanned');
    assert.equal(ledger.files['src/healthy2.mjs'].status, 'scanned');
  } finally {
    rmSafe(tmpDir);
    rmSafe(outageDir);
  }
});

// ============================================================================
// AUD-1084: Verification wave isolates agent exceptions, retries triage, and still writes Final Report
// ============================================================================
test('AUD-1084: verification wave isolates failing agent(), retries transient triage errors, and writes Final Report', () => {
  const tmpDir = makeTempDir('wave03-aud1084-');
  const ledgerPath = path.join(tmpDir, '.ledger.json');
  const reportPath = path.join(tmpDir, 'audit-report.md');
  try {
    fs.mkdirSync(path.join(tmpDir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, 'src', 'a.mjs'), 'export const a = 1;\n', 'utf8');
    fs.writeFileSync(path.join(tmpDir, 'src', 'b.mjs'), 'export const b = 2;\n', 'utf8');

    // Pre-initialize and record 2 raw findings so workflow jumps straight to Verify Findings + Final Report
    execFileSync('node', [LEDGER_CLI, 'init', tmpDir, '--ledger', ledgerPath, '--json'], { encoding: 'utf8' });
    execFileSync('node', [LEDGER_CLI, 'record', tmpDir, '--ledger', ledgerPath, '--stdin', '--json'], {
      input: JSON.stringify({
        scanned_files: ['src/a.mjs', 'src/b.mjs'],
        findings: [
          {
            file: 'src/a.mjs',
            line_start: 1,
            line_end: 1,
            priority: 'P1',
            category: 'bug',
            title: 'Finding in A',
            scenario: 'Scenario A',
            fix_hint: 'Fix A',
          },
          {
            file: 'src/b.mjs',
            line_start: 1,
            line_end: 1,
            priority: 'P1',
            category: 'bug',
            title: 'Finding in B',
            scenario: 'Scenario B',
            fix_hint: 'Fix B',
          },
        ],
      }),
      encoding: 'utf8',
    });

    const py = `
${PY_WORKFLOW_RUNNER}

triage_attempts = 0

async def mock_agent(prompt, schema=None, role="", type_name="", model=""):
    if "[AUD-001]" in prompt:
        raise RuntimeError("simulated verifier crash on AUD-001")
    if "[AUD-002]" in prompt:
        return {
            "verdicts": [
                {"id": "AUD-002", "status": "verified", "priority": "P1", "note": "Verified B cleanly"}
            ]
        }
    raise AssertionError(f"Unexpected verify prompt: {prompt}")

def inject_transient_triage_failure(wrapped, ns):
    # Wrap run_ledger right after its definition so the first triage call raises a transient lock error
    marker = "    phase(\\"Init / Resume Ledger\\")"
    hook = (
        "    _orig_run_ledger = run_ledger\\n"
        "    def run_ledger(subcmd, extra_args=None, stdin_obj=None, parse_json=True):\\n"
        "        if subcmd == 'triage':\\n"
        "            _triage_state['calls'] += 1\\n"
        "            if _triage_state['calls'] == 1:\\n"
        "                raise RuntimeError('transient EBUSY lock timeout')\\n"
        "        return _orig_run_ledger(subcmd, extra_args=extra_args, stdin_obj=stdin_obj, parse_json=parse_json)\\n"
    )
    assert marker in wrapped, "Expected Init phase marker"
    ns["_triage_state"] = {"calls": 0}
    return wrapped.replace(marker, hook + marker, 1)

res = run_file_audit_workflow(
    ${JSON.stringify(WORKFLOW_PY)},
    {
        "target_dir": ${JSON.stringify(tmpDir)},
        "ledger_path": ${JSON.stringify(ledgerPath)},
        "ledger_script": ${JSON.stringify(LEDGER_CLI)},
        "concurrency": 2,
        "verify_raw": True,
        "verify_batch_size": 1,
        "report_out": ${JSON.stringify(reportPath)},
    },
    mock_agent,
    on_before_exec=inject_transient_triage_failure,
)
assert "Final Report" in res["phases"], f"Final Report phase was skipped: {res['phases']}"
print("AUD_1084_OK")
`;
    const out = runPython(py);
    assert.match(out, /AUD_1084_OK/);

    const ledger = readLedger(ledgerPath);
    const byId = new Map(ledger.findings.map((f) => [f.id, f]));
    assert.equal(byId.get('AUD-001').status, 'raw');
    assert.equal(byId.get('AUD-002').status, 'verified');
    assert.equal(byId.get('AUD-002').verifyNote, 'Verified B cleanly');
    assert.equal(fs.existsSync(reportPath), true, 'Expected Final Report to be written to report_out');
    const reportMd = fs.readFileSync(reportPath, 'utf8');
    assert.match(reportMd, /\[AUD-002\] \[verified\]/);
  } finally {
    rmSafe(tmpDir);
  }
});

// ============================================================================
// AUD-1083: Verification verdicts must be strictly scoped to each chunk's finding IDs
// ============================================================================
test('AUD-1083: verification drops hallucinated/out-of-chunk verdict IDs so fixed/tested findings are never overwritten', () => {
  const tmpDir = makeTempDir('wave03-aud1083-');
  const ledgerPath = path.join(tmpDir, '.ledger.json');
  try {
    fs.mkdirSync(path.join(tmpDir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, 'src', 'a.mjs'), 'export const a = 1;\n', 'utf8');
    fs.writeFileSync(path.join(tmpDir, 'src', 'b.mjs'), 'export const b = 2;\n', 'utf8');
    fs.writeFileSync(path.join(tmpDir, 'src', 'c.mjs'), 'export const c = 3;\n', 'utf8');

    execFileSync('node', [LEDGER_CLI, 'init', tmpDir, '--ledger', ledgerPath, '--json'], { encoding: 'utf8' });
    execFileSync('node', [LEDGER_CLI, 'record', tmpDir, '--ledger', ledgerPath, '--stdin', '--json'], {
      input: JSON.stringify({
        scanned_files: ['src/a.mjs', 'src/b.mjs', 'src/c.mjs'],
        findings: [
          {
            file: 'src/a.mjs',
            line_start: 1,
            line_end: 1,
            priority: 'P1',
            category: 'bug',
            title: 'Already tested finding',
            scenario: 'Scenario A',
            fix_hint: 'Fix A',
          },
          {
            file: 'src/b.mjs',
            line_start: 1,
            line_end: 1,
            priority: 'P1',
            category: 'bug',
            title: 'Raw finding B',
            scenario: 'Scenario B',
            fix_hint: 'Fix B',
          },
          {
            file: 'src/c.mjs',
            line_start: 1,
            line_end: 1,
            priority: 'P1',
            category: 'bug',
            title: 'Raw finding C',
            scenario: 'Scenario C',
            fix_hint: 'Fix C',
          },
        ],
      }),
      encoding: 'utf8',
    });
    // Mark AUD-001 as already tested
    execFileSync('node', [LEDGER_CLI, 'triage', tmpDir, '--ledger', ledgerPath, '--stdin', '--json'], {
      input: JSON.stringify({
        verdicts: [{ id: 'AUD-001', status: 'tested', priority: 'P1', note: 'Fixed in wave-01' }],
      }),
      encoding: 'utf8',
    });

    const py = `
${PY_WORKFLOW_RUNNER}

async def mock_agent(prompt, schema=None, role="", type_name="", model=""):
    if "[AUD-002]" in prompt:
        return {
            "verdicts": [
                {"id": "AUD-002", "status": "verified", "priority": "P1", "note": "Valid chunk 1 verdict"},
                {"id": "AUD-001", "status": "false_positive", "priority": "P2", "note": "Hallucinated overwrite of tested finding"},
                {"id": "AUD-003", "status": "false_positive", "priority": "P2", "note": "Cross-chunk hallucination"},
            ]
        }
    if "[AUD-003]" in prompt:
        return {
            "verdicts": [
                {"id": "AUD-003", "status": "verified", "priority": "P1", "note": "Valid chunk 2 verdict"},
            ]
        }
    raise AssertionError(f"Unexpected verify prompt: {prompt}")

run_file_audit_workflow(
    ${JSON.stringify(WORKFLOW_PY)},
    {
        "target_dir": ${JSON.stringify(tmpDir)},
        "ledger_path": ${JSON.stringify(ledgerPath)},
        "ledger_script": ${JSON.stringify(LEDGER_CLI)},
        "concurrency": 2,
        "verify_raw": True,
        "verify_batch_size": 1,
    },
    mock_agent,
)

# Direct unit test of sanitize_verdicts allowed_ids edge cases
src = open(${JSON.stringify(WORKFLOW_PY)}, "r", encoding="utf-8").read()
tree = ast.parse(src)
wanted_fns = {"sanitize_verdicts"}
wanted_vars = {"VALID_VERDICT_STATUSES", "VALID_PRIORITIES"}
body = [
    n for n in tree.body
    if (isinstance(n, ast.FunctionDef) and n.name in wanted_fns)
    or (isinstance(n, ast.Assign) and any(isinstance(t, ast.Name) and t.id in wanted_vars for t in n.targets))
]
ns_unit = {}
exec(compile(ast.Module(body=body, type_ignores=[]), "<unit>", "exec"), ns_unit)
sample = [
    {"id": "AUD-002", "status": "verified", "priority": "P1", "note": "ok"},
    {"id": "AUD-001", "status": "false_positive", "priority": "P2", "note": "hijack"},
]
# 1-arg backward compat
c_all, d_all = ns_unit["sanitize_verdicts"](sample)
assert len(c_all) == 2 and d_all == 0
# Scoped allowed_ids
c_scoped, d_scoped = ns_unit["sanitize_verdicts"](sample, allowed_ids={"AUD-002"})
assert [v["id"] for v in c_scoped] == ["AUD-002"] and d_scoped == 1
# Empty allowed_ids set (must NOT behave like None!)
c_empty, d_empty = ns_unit["sanitize_verdicts"](sample, allowed_ids=set())
assert c_empty == [] and d_empty == 2

print("AUD_1083_OK")
`;
    const out = runPython(py);
    assert.match(out, /AUD_1083_OK/);

    const ledger = readLedger(ledgerPath);
    const byId = new Map(ledger.findings.map((f) => [f.id, f]));
    assert.equal(byId.get('AUD-001').status, 'tested', 'Already-tested AUD-001 must not be overwritten');
    assert.equal(byId.get('AUD-001').verifyNote, 'Fixed in wave-01');
    assert.equal(byId.get('AUD-002').status, 'verified');
    assert.equal(byId.get('AUD-002').verifyNote, 'Valid chunk 1 verdict');
    assert.equal(byId.get('AUD-003').status, 'verified');
    assert.equal(byId.get('AUD-003').verifyNote, 'Valid chunk 2 verdict');
  } finally {
    rmSafe(tmpDir);
  }
});
