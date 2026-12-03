import test from 'node:test';
import { registerSuiteLifecycle } from './helpers/router-test-env.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildPendingBatches,
  getLedgerStatus,
  initLedger,
  listFindings,
  nextBatches,
  recordScanResult,
  renderMarkdownReport,
  resetLedger,
  resolveDefaultLedgerPath,
  safeNormalizeRelPath,
  triageFindings,
} from '../skills/deep-stress-auditor/scripts/audit-ledger.mjs';

registerSuiteLifecycle(test);

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const LEDGER_CLI = path.join(ROOT_DIR, 'skills', 'deep-stress-auditor', 'scripts', 'audit-ledger.mjs');
const WORKFLOW_PY = path.join(ROOT_DIR, 'skills', 'deep-stress-auditor', 'scripts', 'run-file-audit.py');

function makeTempProject() {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsa-ledger-proj-'));
  const ledgerPath = path.join(dir, '.isolated-ledger.json');
  return { dir, ledgerPath };
}

test('1. resolveDefaultLedgerPath stays outside repo & safeNormalizeRelPath blocks traversal', () => {
  const tmpEnvDir = fs.mkdtempSync(path.join(os.tmpdir(), 'dsa-ledger-env-'));
  try {
    const p1 = resolveDefaultLedgerPath(ROOT_DIR, { envDir: tmpEnvDir });
    const p2 = resolveDefaultLedgerPath(ROOT_DIR, { envDir: tmpEnvDir });
    assert.equal(p1, p2);
    assert.equal(p1.startsWith(tmpEnvDir), true);
    assert.equal(p1.endsWith('.json'), true);

    assert.equal(safeNormalizeRelPath(ROOT_DIR, 'core\\safe-json.mjs'), 'core/safe-json.mjs');
    assert.equal(safeNormalizeRelPath(ROOT_DIR, './core/i18n.mjs'), 'core/i18n.mjs');
    assert.throws(() => safeNormalizeRelPath(ROOT_DIR, '../outside.mjs'), /escapes targetRoot/);
    assert.throws(() => safeNormalizeRelPath(ROOT_DIR, ''), /non-empty/);
  } finally {
    fs.rmSync(tmpEnvDir, { recursive: true, force: true });
  }
});

test('2. initLedger includes tests by default, respects --exclude-tests, batches large files solo, and merges SHA-256 changes', () => {
  const { dir, ledgerPath } = makeTempProject();
  try {
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'tests'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'node_modules', 'pkg'), { recursive: true });

    fs.writeFileSync(path.join(dir, 'src', 'a.mjs'), 'export const a = 1;\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'src', 'b.mjs'), 'export const b = 2;\n', 'utf8');
    const bigLines = Array.from({ length: 420 }, (_, i) => `export const v_${i} = ${i};`).join('\n') + '\n';
    fs.writeFileSync(path.join(dir, 'src', 'big.mjs'), bigLines, 'utf8');
    fs.writeFileSync(path.join(dir, 'tests', 'a.test.mjs'), 'import assert from "node:assert";\nassert.equal(1, 1);\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'README.md'), '# Docs\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'node_modules', 'pkg', 'index.js'), 'module.exports = 1;\n', 'utf8');

    const init1 = initLedger(dir, { ledgerPath });
    assert.equal(init1.total, 4);
    assert.equal(init1.pending, 4);
    assert.equal(init1.added, 4);

    // Verify 1-file-per-agent default (batchSize: 1) and batchSize: 2 grouping
    const defaultBatches = nextBatches(dir, { ledgerPath, count: 10, claim: false });
    assert.equal(defaultBatches.batches.length, 4);
    assert.equal(defaultBatches.batches.every((b) => b.files.length === 1), true);

    const groupedLedger = path.join(dir, '.grouped-ledger.json');
    initLedger(dir, { ledgerPath: groupedLedger, batchSize: 3 });
    const claimGrouped = nextBatches(dir, { ledgerPath: groupedLedger, count: 10, claim: false });
    const bigBatch = claimGrouped.batches.find((b) => b.files.some((f) => f.relPath === 'src/big.mjs'));
    assert.equal(bigBatch.files.length, 1);
    const smallSrcBatch = claimGrouped.batches.find((b) => b.files.some((f) => f.relPath === 'src/a.mjs'));
    assert.equal(smallSrcBatch.files.length, 2);

    // Mark src/a.mjs scanned and record a finding
    recordScanResult(dir, {
      ledgerPath,
      files: ['src/a.mjs'],
      findings: [
        {
          file: 'src/a.mjs',
          lineStart: 1,
          lineEnd: 1,
          priority: 'P1',
          category: 'bug',
          title: 'Initial bug on a.mjs',
          scenario: 'Breaks on edge case',
          fixHint: 'Fix it',
        },
      ],
    });

    // Modify src/a.mjs, delete src/b.mjs, leave big.mjs & test unchanged
    fs.writeFileSync(path.join(dir, 'src', 'a.mjs'), 'export const a = 999;\n', 'utf8');
    fs.unlinkSync(path.join(dir, 'src', 'b.mjs'));

    const init2 = initLedger(dir, { ledgerPath });
    assert.equal(init2.total, 3);
    assert.equal(init2.requeuedChanged, 1);
    assert.equal(init2.removed, 1);

    const aFindings = listFindings(dir, { ledgerPath, file: 'src/a.mjs' });
    assert.equal(aFindings.length, 1);
    assert.equal(aFindings[0].staleFileChanged, true);

    // Separate ledger with excludeTests skips tests/a.test.mjs
    const noTestLedger = path.join(dir, '.no-tests-ledger.json');
    const initNoTests = initLedger(dir, { ledgerPath: noTestLedger, excludeTests: true });
    assert.equal(initNoTests.total, 2);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('3. Claim TTL recovery, finding deduplication, full triage lifecycle, and Markdown report', () => {
  const { dir, ledgerPath } = makeTempProject();
  try {
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'alpha.mjs'), 'export function run(x) { return x; }\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'src', 'beta.mjs'), 'export function stop() {}\n', 'utf8');

    initLedger(dir, { ledgerPath, batchSize: 2 });

    // Claim batch 1 at t0
    const t0 = Date.parse('2026-01-01T00:00:00.000Z');
    const c1 = nextBatches(dir, { ledgerPath, count: 1, claim: true, nowMs: t0 });
    assert.equal(c1.batches.length, 1);
    assert.equal(c1.batches[0].files.length, 2);

    // Immediate second call sees 0 pending batches
    const c2 = nextBatches(dir, { ledgerPath, count: 1, claim: true, nowMs: t0 + 1000 });
    assert.equal(c2.batches.length, 0);

    // After 31 minutes (> 30m TTL), stale in_progress is reclaimed automatically
    const c3 = nextBatches(dir, { ledgerPath, count: 1, claim: false, nowMs: t0 + 31 * 60 * 1000 });
    assert.equal(c3.batches.length, 1);

    // Record scan + duplicate finding on nearly identical line/title
    const rec1 = recordScanResult(dir, {
      ledgerPath,
      files: ['src/alpha.mjs', 'src/beta.mjs'],
      findings: [
        {
          file: 'src/alpha.mjs',
          lineStart: 1,
          lineEnd: 1,
          priority: 'P0',
          category: 'security',
          title: 'Unvalidated path input',
          scenario: 'Caller passes ../',
          fixHint: 'Validate inside root',
          evidence: 'run(x)',
        },
        {
          file: 'src/alpha.mjs',
          lineStart: 3,
          lineEnd: 3,
          priority: 'P0',
          category: 'security',
          title: 'Unvalidated path input',
          scenario: 'Duplicate report',
          fixHint: 'Validate inside root',
        },
        {
          file: 'src/beta.mjs',
          lineStart: 1,
          lineEnd: 1,
          priority: 'P2',
          category: 'leak',
          title: 'Unused timer handle',
          scenario: 'Spurious finding',
          fixHint: 'Clear timer',
        },
      ],
    });
    assert.equal(rec1.addedFindings, 2);
    assert.equal(rec1.deduplicated, 1);
    assert.deepEqual(rec1.addedIds, ['AUD-001', 'AUD-002']);

    // Triage AUD-001 -> verified -> fixed -> tested, and AUD-002 -> false_positive
    const t1 = triageFindings(dir, {
      ledgerPath,
      updates: [
        { id: 'AUD-001', status: 'verified', note: 'Confirmed reachable from CLI' },
        { id: 'AUD-002', status: 'false_positive', note: 'Guarded upstream' },
        { id: 'AUD-999', status: 'verified' },
      ],
    });
    assert.equal(t1.updatedCount, 2);
    assert.deepEqual(t1.notFoundIds, ['AUD-999']);

    const t2 = triageFindings(dir, {
      ledgerPath,
      updates: [{ id: 'AUD-001', status: 'tested', testRef: 'tests/alpha.test.mjs' }],
    });
    assert.equal(t2.updatedCount, 1);

    const status = getLedgerStatus(dir, { ledgerPath });
    assert.equal(status.files.scanned, 2);
    assert.equal(status.findings.byStatus.tested, 1);
    assert.equal(status.findings.byStatus.false_positive, 1);

    const mdDefault = renderMarkdownReport(dir, { ledgerPath });
    assert.equal(mdDefault.includes('AUD-001'), true);
    assert.equal(mdDefault.includes('AUD-002'), false);

    const mdAll = renderMarkdownReport(dir, { ledgerPath, includeFalsePositives: true });
    assert.equal(mdAll.includes('AUD-002'), true);

    const rst = resetLedger(dir, { ledgerPath });
    assert.equal(rst.reset, true);
    assert.equal(fs.existsSync(ledgerPath), false);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('4. CLI end-to-end with stdin piping & run-file-audit.py syntax check', () => {
  const { dir, ledgerPath } = makeTempProject();
  try {
    fs.mkdirSync(path.join(dir, 'lib'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'lib', 'calc.mjs'), 'export const sum = (a, b) => a + b;\n', 'utf8');

    const initOut = JSON.parse(
      execFileSync('node', [LEDGER_CLI, 'init', dir, '--ledger', ledgerPath, '--json'], { encoding: 'utf8' })
    );
    assert.equal(initOut.total, 1);

    const nextOut = JSON.parse(
      execFileSync('node', [LEDGER_CLI, 'next', dir, '--ledger', ledgerPath, '--count', '1', '--claim', '--json'], {
        encoding: 'utf8',
      })
    );
    assert.equal(nextOut.batches.length, 1);

    const recOut = JSON.parse(
      execFileSync('node', [LEDGER_CLI, 'record', dir, '--ledger', ledgerPath, '--stdin', '--json'], {
        input: JSON.stringify({
          scanned_files: ['lib/calc.mjs'],
          findings: [
            {
              file: 'lib/calc.mjs',
              line_start: 1,
              line_end: 1,
              priority: 'P1',
              category: 'bug',
              title: 'Type coercion on string inputs',
              scenario: 'sum("1", 2) returns "12"',
              fix_hint: 'Validate numeric inputs',
            },
          ],
        }),
        encoding: 'utf8',
      })
    );
    assert.equal(recOut.addedFindings, 1);

    const triageOut = JSON.parse(
      execFileSync('node', [LEDGER_CLI, 'triage', dir, '--ledger', ledgerPath, '--stdin', '--json'], {
        input: JSON.stringify({
          verdicts: [{ id: 'AUD-001', status: 'verified', priority: 'P1', note: 'Confirmed' }],
        }),
        encoding: 'utf8',
      })
    );
    assert.equal(triageOut.updatedCount, 1);

    const reportOut = execFileSync('node', [LEDGER_CLI, 'report', dir, '--ledger', ledgerPath], { encoding: 'utf8' });
    assert.equal(reportOut.includes('[AUD-001] [verified]'), true);

    assert.equal(fs.existsSync(WORKFLOW_PY), true);
    const pyText = fs.readFileSync(WORKFLOW_PY, 'utf8');
    assert.equal(pyText.includes('await parallel('), true);
    assert.equal(pyText.includes('audit-ledger.mjs'), true);
    assert.equal(pyText.includes('1-hop callers/importers'), true);
    // Compile Python workflow with top-level await support if a real Python interpreter is available
    for (const pyBin of ['python3', 'py', 'python']) {
      try {
        execFileSync(
          pyBin,
          [
            '-c',
            'import ast,sys; src=open(sys.argv[1],"r",encoding="utf-8").read(); compile(src,sys.argv[1],"exec",ast.PyCF_ALLOW_TOP_LEVEL_AWAIT)',
            WORKFLOW_PY,
          ],
          { encoding: 'utf8', stdio: 'pipe' }
        );
        break;
      } catch (err) {
        if (err?.code === 'ENOENT' || err?.status === 9009) continue;
        throw err;
      }
    }
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('5. 1-hop graph context (imports/importers) and blastScore priority ordering', () => {
  const { dir, ledgerPath } = makeTempProject();
  try {
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(
      path.join(dir, 'src', 'hub.mjs'),
      'export function coreFn(x) { if (x > 1) return x * 2; return x; }\n',
      'utf8'
    );
    fs.writeFileSync(
      path.join(dir, 'src', 'caller1.mjs'),
      "import { coreFn } from './hub.mjs';\nexport const c1 = () => coreFn(2);\n",
      'utf8'
    );
    fs.writeFileSync(
      path.join(dir, 'src', 'caller2.mjs'),
      "import { coreFn } from './hub.mjs';\nexport const c2 = () => coreFn(3);\n",
      'utf8'
    );
    fs.writeFileSync(path.join(dir, 'src', 'leaf.mjs'), 'export const leaf = 1;\n', 'utf8');

    initLedger(dir, { ledgerPath });
    const res = nextBatches(dir, { ledgerPath, count: 10, claim: false });
    assert.equal(res.batches.length, 4);
    // Highest blastScore hub (src/hub.mjs) is scheduled first with its 1-hop importers
    const firstFile = res.batches[0].files[0];
    assert.equal(firstFile.relPath, 'src/hub.mjs');
    assert.equal(firstFile.blastScore > 0, true);
    assert.deepEqual(firstFile.importers.slice().sort(), ['src/caller1.mjs', 'src/caller2.mjs']);

    const caller1Batch = res.batches.find((b) => b.files[0].relPath === 'src/caller1.mjs');
    assert.deepEqual(caller1Batch.files[0].imports, ['src/hub.mjs']);
  } finally {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

test('6. run-file-audit.py enforces type_name=research, expected_files only, input normalization, and malformed response isolation', () => {
  const pyText = fs.readFileSync(WORKFLOW_PY, 'utf8');
  assert.equal(pyText.includes('args.get("agent_type") or "research"'), true);
  assert.equal(pyText.includes('type_name=agent_type'), true);
  assert.equal(pyText.includes('set(expected_files) | set(scanned)'), false);
  assert.equal(pyText.includes('stdin_obj={"scanned_files": expected_files, "findings": valid_findings}'), true);
  assert.equal(pyText.includes('def normalize_str_list('), true);
  assert.equal(pyText.includes('def is_safe_finding_file('), true);
  assert.equal(pyText.includes('def sanitize_scan_findings('), true);
  assert.equal(pyText.includes('def sanitize_verdicts('), true);
  assert.equal(pyText.includes('if not isinstance(res, dict)'), true);
  assert.equal(pyText.includes('if not isinstance(vr, dict)'), true);

  const pyScript = [
    'import ast, json, os, sys',
    'src = open(sys.argv[1], "r", encoding="utf-8").read()',
    'tree = ast.parse(src, filename=sys.argv[1])',
    'wanted_fns = {"normalize_str_list", "is_safe_finding_file", "sanitize_scan_findings", "sanitize_verdicts"}',
    'wanted_vars = {"VALID_VERDICT_STATUSES", "VALID_PRIORITIES"}',
    'selected = []',
    'for node in tree.body:',
    '    if isinstance(node, ast.FunctionDef) and node.name in wanted_fns:',
    '        selected.append(node)',
    '    elif isinstance(node, ast.Assign) and any(isinstance(t, ast.Name) and t.id in wanted_vars for t in node.targets):',
    '        selected.append(node)',
    'mod = ast.Module(body=selected, type_ignores=[])',
    'ns = {"os": os}',
    'exec(compile(mod, sys.argv[1], "exec"), ns)',
    'root = sys.argv[2]',
    'assert ns["normalize_str_list"]("src, lib") == ["src", "lib"]',
    'assert ns["normalize_str_list"](["core", " tests "]) == ["core", "tests"]',
    'assert ns["normalize_str_list"]("p0, p1", upper=True) == ["P0", "P1"]',
    'assert ns["is_safe_finding_file"](root, "core/safe-json.mjs") is True',
    'assert ns["is_safe_finding_file"](root, "") is False',
    'assert ns["is_safe_finding_file"](root, ".") is False',
    'assert ns["is_safe_finding_file"](root, "../outside.mjs") is False',
    'f_ok = {"file": "core/safe-json.mjs", "title": "Valid"}',
    'f_bad = {"file": "../evil.mjs", "title": "Escapes"}',
    'f_empty = {"file": "", "title": "Empty"}',
    'clean_f, drop_f = ns["sanitize_scan_findings"](root, [f_ok, f_bad, f_empty, "raw-str"])',
    'assert len(clean_f) == 1 and clean_f[0]["title"] == "Valid" and drop_f == 3',
    'v_in = [{"id": "AUD-1", "status": "VERIFIED", "priority": "p1", "note": " ok "}, {"id": "AUD-2", "status": "bogus"}, {"id": "", "status": "verified"}, "bad"]',
    'clean_v, drop_v = ns["sanitize_verdicts"](v_in)',
    'assert clean_v == [{"id": "AUD-1", "status": "verified", "priority": "P1", "note": "ok"}] and drop_v == 3',
    'print(json.dumps({"ok": True}))',
  ].join('\n');

  // Execute live Python helper assertions when a real Python interpreter is available
  for (const pyBin of ['python3', 'py', 'python']) {
    try {
      const out = execFileSync(pyBin, ['-c', pyScript, WORKFLOW_PY, ROOT_DIR], {
        encoding: 'utf8',
        stdio: 'pipe',
      });
      assert.equal(JSON.parse(out.trim()).ok, true);
      break;
    } catch (err) {
      if (err?.code === 'ENOENT' || err?.status === 9009) continue;
      throw err;
    }
  }
});
