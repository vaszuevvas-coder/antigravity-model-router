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

const PY_WORKFLOW_RUNNER = `
import ast, asyncio, json, os, sys

def run_file_audit_workflow(workflow_path, run_args, mock_agent):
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
    exec(compile(wrapped, workflow_path, "exec"), ns)
    asyncio.run(ns["_wf"]())
    return {"logs": logs, "phases": phases}
`;

// ============================================================================
// AUD-1086: parse_bool_arg() must return default on empty/whitespace string
// ============================================================================
test('AUD-1086: parse_bool_arg falls back to default on empty/whitespace strings and keeps verify_raw enabled', () => {
  const tmpDir = makeTempDir('wave08-aud1086-');
  const ledgerPath = path.join(tmpDir, '.ledger.json');
  try {
    fs.mkdirSync(path.join(tmpDir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, 'src', 'app.mjs'), 'export const x = 1;\n', 'utf8');

    const py = `
${PY_WORKFLOW_RUNNER}

# 1. Direct unit assertions on parse_bool_arg
src = open(${JSON.stringify(WORKFLOW_PY)}, "r", encoding="utf-8").read()
tree = ast.parse(src, filename=${JSON.stringify(WORKFLOW_PY)})
fn_nodes = {n.name: n for n in tree.body if isinstance(n, ast.FunctionDef)}
ns_unit = {}
exec(compile(ast.Module(body=[fn_nodes["parse_bool_arg"]], type_ignores=[]), "<unit>", "exec"), ns_unit)
parse_bool_arg = ns_unit["parse_bool_arg"]

assert parse_bool_arg("", True) is True, "empty string must preserve default=True"
assert parse_bool_arg("   ", True) is True, "whitespace string must preserve default=True"
assert parse_bool_arg("", False) is False, "empty string must preserve default=False"
assert parse_bool_arg("  \\t ", False) is False, "whitespace string must preserve default=False"
assert parse_bool_arg("false", True) is False
assert parse_bool_arg("0", True) is False
assert parse_bool_arg("no", True) is False
assert parse_bool_arg("off", True) is False
assert parse_bool_arg("true", False) is True
assert parse_bool_arg("1", False) is True
assert parse_bool_arg("yes", False) is True
assert parse_bool_arg("on", False) is True
assert parse_bool_arg(None, True) is True
assert parse_bool_arg(None, False) is False

# 2. End-to-end workflow test: verify_raw="" must NOT skip verification phase
verify_calls = []

async def mock_agent(prompt, schema=None, role="", type_name="", model=""):
    if role.startswith("Audit "):
        return {
            "scanned_files": ["src/app.mjs"],
            "findings": [
                {
                    "file": "src/app.mjs",
                    "line_start": 1,
                    "line_end": 1,
                    "priority": "P2",
                    "category": "bug",
                    "title": "Sample raw finding",
                    "scenario": "Must be verified when verify_raw is empty string",
                    "fix_hint": "Fix it",
                }
            ],
        }
    if role.startswith("Verify "):
        verify_calls.append(role)
        return {
            "verdicts": [
                {
                    "id": "AUD-001",
                    "status": "verified",
                    "priority": "P2",
                    "note": "Verified with empty verify_raw arg",
                }
            ]
        }
    raise AssertionError(f"Unexpected role: {role}")

res = run_file_audit_workflow(
    ${JSON.stringify(WORKFLOW_PY)},
    {
        "target_dir": ${JSON.stringify(tmpDir)},
        "ledger_path": ${JSON.stringify(ledgerPath)},
        "ledger_script": ${JSON.stringify(LEDGER_CLI)},
        "verify_raw": "",
    },
    mock_agent,
)
assert "Verify Findings (P0/P1/P2)" in res["phases"], f"Verification phase was silently skipped: {res['phases']}"
assert len(verify_calls) == 1, f"Expected 1 verification call, got {verify_calls}"
print("AUD_1086_OK")
`;
    const out = runPython(py);
    assert.match(out, /AUD_1086_OK/);

    const ledger = readLedger(ledgerPath);
    assert.equal(ledger.findings.length, 1);
    assert.equal(ledger.findings[0].status, 'verified');
    assert.equal(ledger.findings[0].verifyNote, 'Verified with empty verify_raw arg');
  } finally {
    rmSafe(tmpDir);
  }
});

// ============================================================================
// AUD-1085: is_safe_finding_file() must reject reserved prototype keys
// ============================================================================
test('AUD-1085: is_safe_finding_file rejects reserved prototype keys so valid findings in the same batch persist cleanly', () => {
  const tmpDir = makeTempDir('wave08-aud1085-');
  const ledgerPath = path.join(tmpDir, '.ledger.json');
  try {
    fs.mkdirSync(path.join(tmpDir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, 'src', 'real.mjs'), 'export const ok = true;\n', 'utf8');

    const py = `
${PY_WORKFLOW_RUNNER}

# 1. Direct unit assertions on is_safe_finding_file & sanitize_scan_findings
src = open(${JSON.stringify(WORKFLOW_PY)}, "r", encoding="utf-8").read()
tree = ast.parse(src, filename=${JSON.stringify(WORKFLOW_PY)})
fn_nodes = {n.name: n for n in tree.body if isinstance(n, ast.FunctionDef)}
ns_unit = {"os": os}
for name in ("is_safe_finding_file", "sanitize_scan_findings"):
    exec(compile(ast.Module(body=[fn_nodes[name]], type_ignores=[]), "<unit>", "exec"), ns_unit)

is_safe = ns_unit["is_safe_finding_file"]
sanitize = ns_unit["sanitize_scan_findings"]
root = ${JSON.stringify(tmpDir)}

for bad in (
    "__proto__",
    "constructor",
    "prototype",
    "./__proto__",
    "./constructor",
    "./prototype",
    "src/../__proto__",
    "__proto__/",
    os.path.join(root, "__proto__"),
    os.path.join(root, "constructor"),
    os.path.join(root, "prototype"),
):
    assert is_safe(root, bad) is False, f"Reserved prototype key should be rejected: {bad!r}"

for good in ("src/real.mjs", "src/constructor.mjs", "src/prototype"):
    assert is_safe(root, good) is True, f"Valid relative path should be accepted: {good!r}"

clean, dropped = sanitize(
    root,
    [
        {"file": "src/real.mjs", "title": "Valid finding"},
        {"file": "__proto__", "title": "Proto key"},
        {"file": "./constructor", "title": "Constructor key"},
        {"file": "prototype", "title": "Prototype key"},
    ],
)
assert len(clean) == 1 and clean[0]["file"] == "src/real.mjs" and dropped == 3

# 2. End-to-end workflow test: batch containing both a valid finding and reserved-key findings
# must drop the reserved-key findings and record the valid finding into audit-ledger.mjs without failing.
async def mock_agent(prompt, schema=None, role="", type_name="", model=""):
    return {
        "scanned_files": ["src/real.mjs"],
        "findings": [
            {
                "file": "__proto__",
                "line_start": 1,
                "line_end": 1,
                "priority": "P2",
                "category": "bug",
                "title": "Poison reserved key 1",
                "scenario": "Should be dropped before ledger record",
                "fix_hint": "Drop",
            },
            {
                "file": "./constructor",
                "line_start": 1,
                "line_end": 1,
                "priority": "P2",
                "category": "bug",
                "title": "Poison reserved key 2",
                "scenario": "Should be dropped before ledger record",
                "fix_hint": "Drop",
            },
            {
                "file": "prototype",
                "line_start": 1,
                "line_end": 1,
                "priority": "P2",
                "category": "bug",
                "title": "Poison reserved key 3",
                "scenario": "Should be dropped before ledger record",
                "fix_hint": "Drop",
            },
            {
                "file": "src/real.mjs",
                "line_start": 1,
                "line_end": 1,
                "priority": "P1",
                "category": "bug",
                "title": "Real finding that must survive",
                "scenario": "Valid finding in same batch must be persisted",
                "fix_hint": "Keep valid finding",
            },
        ],
    }

res = run_file_audit_workflow(
    ${JSON.stringify(WORKFLOW_PY)},
    {
        "target_dir": ${JSON.stringify(tmpDir)},
        "ledger_path": ${JSON.stringify(ledgerPath)},
        "ledger_script": ${JSON.stringify(LEDGER_CLI)},
        "verify_raw": False,
    },
    mock_agent,
)
assert not any("record failed" in line for line in res["logs"]), f"Batch record failed unexpectedly: {res['logs']}"
assert any("dropped 3 invalid finding(s)" in line for line in res["logs"]), f"Expected dropped warning in logs: {res['logs']}"
print("AUD_1085_OK")
`;
    const out = runPython(py);
    assert.match(out, /AUD_1085_OK/);

    const ledger = readLedger(ledgerPath);
    assert.equal(ledger.files['src/real.mjs']?.status, 'scanned');
    assert.equal(ledger.findings.length, 1);
    assert.equal(ledger.findings[0].file, 'src/real.mjs');
    assert.equal(ledger.findings[0].title, 'Real finding that must survive');
  } finally {
    rmSafe(tmpDir);
  }
});
