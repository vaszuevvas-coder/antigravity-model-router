import test from 'node:test';
import { registerSuiteLifecycle } from './helpers/router-test-env.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  getLedgerStatus,
  initLedger,
  planFixWaves,
  recordScanResult,
  renderMarkdownReport,
  triageFindings,
} from '../skills/deep-stress-auditor/scripts/audit-ledger.mjs';
import {
  acquireWorkflowLease,
  checkTouchedContracts,
  detectTestTamperingInDiff,
  evaluateWaveDiffGuard,
  parseNodeTestSummary,
  releaseWorkflowLease,
  runWaveNodeTests,
} from '../skills/deep-stress-auditor/scripts/wave-verifier.mjs';
import {
  handlePreInvocation,
  handlePreToolUse,
  isPathAllowedByWorkflowLease,
  resolveActiveWorkflowWaveLease,
} from '../core/hook-runner.mjs';

registerSuiteLifecycle(test);

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const LEDGER_CLI = path.join(ROOT_DIR, 'skills', 'deep-stress-auditor', 'scripts', 'audit-ledger.mjs');
const WAVE_FIXER_PY = path.join(ROOT_DIR, 'skills', 'deep-stress-auditor', 'scripts', 'run-wave-fixer.py');

function makeTmpDir(prefix = 'wave-fixer-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function rmSafe(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 5, retryDelay: 40 });
  } catch {}
}

test('1. audit-ledger planFixWaves groups by file & subsystem, supports blocked status & CLI next-fix-wave', () => {
  const dir = makeTmpDir('wf-ledger-');
  const ledgerPath = path.join(dir, '.ledger.json');
  try {
    fs.mkdirSync(path.join(dir, 'core'), { recursive: true });
    fs.mkdirSync(path.join(dir, 'sidecars'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'core', 'a.mjs'), 'export const a = 1;\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'core', 'b.mjs'), 'export const b = 2;\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'sidecars', 's.mjs'), 'export const s = 3;\n', 'utf8');

    initLedger(dir, { ledgerPath });
    recordScanResult(dir, {
      ledgerPath,
      files: ['core/a.mjs', 'core/b.mjs', 'sidecars/s.mjs'],
      findings: [
        { file: 'core/a.mjs', lineStart: 1, lineEnd: 1, priority: 'P1', category: 'bug', title: 'Bug A1', scenario: 's', fixHint: 'f' },
        { file: 'core/a.mjs', lineStart: 2, lineEnd: 2, priority: 'P2', category: 'bug', title: 'Bug A2', scenario: 's', fixHint: 'f' },
        { file: 'core/b.mjs', lineStart: 1, lineEnd: 1, priority: 'P1', category: 'race', title: 'Bug B1', scenario: 's', fixHint: 'f' },
        { file: 'sidecars/s.mjs', lineStart: 1, lineEnd: 1, priority: 'P1', category: 'leak', title: 'Bug S1', scenario: 's', fixHint: 'f' },
        { file: 'core/a.mjs', lineStart: 3, lineEnd: 3, priority: 'P0', category: 'security', title: 'Bug P0', scenario: 's', fixHint: 'f' },
      ],
    });

    triageFindings(dir, {
      ledgerPath,
      updates: [
        { id: 'AUD-001', status: 'verified' },
        { id: 'AUD-002', status: 'verified' },
        { id: 'AUD-003', status: 'verified' },
        { id: 'AUD-004', status: 'verified' },
        { id: 'AUD-005', status: 'verified' },
      ],
    });

    // P1,P2 waves must never mix core/ and sidecars/, and must exclude P0 by default
    const plan = planFixWaves(dir, { ledgerPath, priority: 'P1,P2', maxBugsPerWave: 4, maxFilesPerWave: 3 });
    assert.equal(plan.totalEligibleFindings, 4);
    assert.equal(plan.totalWaves, 2);
    assert.equal(plan.waves[0].subsystem, 'core');
    assert.deepEqual(plan.waves[0].files.map((f) => f.relPath).sort(), ['core/a.mjs', 'core/b.mjs']);
    assert.equal(plan.waves[1].subsystem, 'sidecars');
    assert.deepEqual(plan.waves[1].files.map((f) => f.relPath), ['sidecars/s.mjs']);

    // CLI next-fix-wave with --count 1 and --exclude-ids
    const cliOut = JSON.parse(
      execFileSync(
        process.execPath,
        [LEDGER_CLI, 'next-fix-wave', dir, '--ledger', ledgerPath, '--priority', 'P1,P2', '--exclude-ids', 'AUD-001,AUD-002,AUD-003', '--count', '1', '--json'],
        { encoding: 'utf8' }
      )
    );
    assert.equal(cliOut.waves.length, 1);
    assert.equal(cliOut.waves[0].findings[0].id, 'AUD-004');

    // Mark finding as blocked -> excluded from verified waves & shown in status/report
    triageFindings(dir, {
      ledgerPath,
      updates: [{ id: 'AUD-004', status: 'blocked', note: 'Needs human review' }],
    });
    const st = getLedgerStatus(dir, { ledgerPath });
    assert.equal(st.findings.byStatus.blocked, 1);
    const md = renderMarkdownReport(dir, { ledgerPath });
    assert.match(md, /blocked=1/);
  } finally {
    rmSafe(dir);
  }
});

test('2. detectTestTamperingInDiff catches skipped tests, deleted assertions & deleted test blocks, allows stronger tests', () => {
  const tamperingDiff = [
    'diff --git a/tests/foo.test.mjs b/tests/foo.test.mjs',
    '--- a/tests/foo.test.mjs',
    '+++ b/tests/foo.test.mjs',
    '@@ -10,4 +10,3 @@',
    '-test("old case", () => {',
    '-  assert.equal(fn(1), 2);',
    '-  assert.equal(fn(2), 4);',
    '+test.skip("old case", () => {',
    '+  assert.equal(fn(1), 2);',
  ].join('\n');

  const v = detectTestTamperingInDiff(tamperingDiff);
  const kinds = new Set(v.map((x) => x.kind));
  assert.equal(kinds.has('test_skip_added'), true);
  assert.equal(kinds.has('assertions_weakened'), true);
  assert.equal(kinds.has('tests_deleted'), true);

  const healthyDiff = [
    'diff --git a/tests/foo.test.mjs b/tests/foo.test.mjs',
    '--- a/tests/foo.test.mjs',
    '+++ b/tests/foo.test.mjs',
    '@@ -10,2 +10,5 @@',
    '-  assert.equal(fn(1), 2);',
    '+  assert.strictEqual(fn(1), 2);',
    '+  assert.strictEqual(fn(0), 0);',
    '+test("regression AUD-001", () => {',
    '+  assert.throws(() => fn(null));',
    '+});',
  ].join('\n');
  assert.deepEqual(detectTestTamperingInDiff(healthyDiff), []);

  const parsed = parseNodeTestSummary('ℹ tests 12\nℹ pass 11\nℹ fail 1\nℹ skipped 0\nℹ cancelled 0\n');
  assert.deepEqual(parsed, { total: 12, pass: 11, fail: 1, skipped: 0, cancelled: 0 });
});

test('3. hook-runner workflow wave lease bypasses Pre-Task Gate strictly within scope and fails closed on invalid leases', async () => {
  const wsDir = makeTmpDir('wf-lease-ws-');
  const cacheDir = makeTmpDir('wf-lease-cache-');
  const prevCacheEnv = process.env.TUNNEL_CACHE_DIR;
  process.env.TUNNEL_CACHE_DIR = cacheDir;

  try {
    fs.mkdirSync(path.join(wsDir, 'core'), { recursive: true });
    fs.mkdirSync(path.join(wsDir, 'tests'), { recursive: true });
    const targetFile = path.join(wsDir, 'core', 'target.mjs');
    const unrelatedFile = path.join(wsDir, 'core', 'other.mjs');
    const testFile = path.join(wsDir, 'tests', 'target.test.mjs');
    fs.writeFileSync(targetFile, 'export const v = 1;\n', 'utf8');
    fs.writeFileSync(unrelatedFile, 'export const o = 1;\n', 'utf8');
    fs.writeFileSync(testFile, 'import assert from "node:assert/strict";\nassert.equal(1, 1);\n', 'utf8');

    const { lease } = acquireWorkflowLease({
      workspaceRoot: wsDir,
      leaseId: 'wave-01-core',
      pid: process.pid,
      allowedFiles: ['core/target.mjs'],
      allowTests: true,
      ttlMs: 60_000,
      cacheDir,
    });

    // Direct validation checks
    const valid = resolveActiveWorkflowWaveLease({ wsPath: wsDir, expectedToken: lease.token });
    assert.ok(valid && valid.leaseId === 'wave-01-core');
    assert.equal(resolveActiveWorkflowWaveLease({ wsPath: wsDir, expectedToken: '00000000000000000000000000000000' }), null);
    assert.equal(resolveActiveWorkflowWaveLease({ wsPath: wsDir, expectedToken: lease.token, pidCheck: () => false }), null);
    assert.equal(resolveActiveWorkflowWaveLease({ wsPath: wsDir, expectedToken: lease.token, nowMs: lease.expiresAt + 1000 }), null);
    assert.equal(isPathAllowedByWorkflowLease(valid, targetFile, wsDir), true);
    assert.equal(isPathAllowedByWorkflowLease(valid, testFile, wsDir), true);
    assert.equal(isPathAllowedByWorkflowLease(valid, unrelatedFile, wsDir), false);

    const hookState = {
      confirmBeforeRun: true,
      confirmThreshold: 'ALL',
      ramCacheEnabled: false,
      gpuEnabled: false,
      securityGuard: false,
      transactionalPatch: false,
      circuitBreaker: false,
      selfVerify: false,
      sessionHandoff: false,
    };

    // Wave worker convo WITH valid [WAVE_LEASE:<token>]
    const workerConvo = `wf-worker-${Date.now()}`;
    await handlePreInvocation(
      {
        conversationId: workerConvo,
        workspacePaths: [wsDir],
        lastUserInput: `[WAVE_LEASE:${lease.token}]\nFix bug in core/target.mjs and add regression test.`,
        modelName: 'Gemini 4 Neon (High)',
      },
      hookState
    );

    const allowTarget = await handlePreToolUse(
      {
        conversationId: workerConvo,
        workspacePaths: [wsDir],
        toolName: 'edit_file',
        args: { Path: targetFile, Target: 'v = 1', Replacement: 'v = 2' },
      },
      hookState
    );
    assert.equal(allowTarget.decision, 'allow', 'Allowed wave target must bypass Pre-Task Gate');

    const allowTest = await handlePreToolUse(
      {
        conversationId: workerConvo,
        workspacePaths: [wsDir],
        toolName: 'edit_file',
        args: { Path: testFile, Target: '1, 1', Replacement: '2, 2' },
      },
      hookState
    );
    assert.equal(allowTest.decision, 'allow', 'Workspace test file must be allowed by wave lease');

    const denyOutOfScope = await handlePreToolUse(
      {
        conversationId: workerConvo,
        workspacePaths: [wsDir],
        toolName: 'edit_file',
        args: { Path: unrelatedFile, Target: 'o = 1', Replacement: 'o = 2' },
      },
      { ...hookState, confirmBeforeRun: false }
    );
    assert.equal(denyOutOfScope.decision, 'deny', 'Out-of-scope file must be denied even when confirmBeforeRun=false');
    assert.match(denyOutOfScope.reason, /Workflow Wave Scope Guard/);

    // Normal user conversation WITHOUT token must still hit Pre-Task Gate Guard
    const normalConvo = `wf-normal-${Date.now()}`;
    await handlePreInvocation(
      {
        conversationId: normalConvo,
        workspacePaths: [wsDir],
        lastUserInput: 'Fix bug in core/target.mjs now',
        modelName: 'Gemini 4 Hydrogen (Medium)',
      },
      hookState
    );
    const normalDeny = await handlePreToolUse(
      {
        conversationId: normalConvo,
        workspacePaths: [wsDir],
        toolName: 'edit_file',
        args: { Path: targetFile, Target: 'v = 1', Replacement: 'v = 2' },
      },
      hookState
    );
    assert.equal(normalDeny.decision, 'deny');
    assert.match(normalDeny.reason, /Pre-Task Gate Guard|Model-Switch Gate Guard/);

    // Release with wrong token is ignored; release with matching token removes file
    const wrongRel = releaseWorkflowLease({ token: 'deadbeefdeadbeefdeadbeefdeadbeef', cacheDir });
    assert.equal(wrongRel.skippedMismatch, true);
    const okRel = releaseWorkflowLease({ token: lease.token, cacheDir });
    assert.equal(okRel.removed, true);
    assert.equal(resolveActiveWorkflowWaveLease({ wsPath: wsDir, expectedToken: lease.token }), null);
  } finally {
    if (prevCacheEnv === undefined) delete process.env.TUNNEL_CACHE_DIR;
    else process.env.TUNNEL_CACHE_DIR = prevCacheEnv;
    rmSafe(wsDir);
    rmSafe(cacheDir);
  }
});

test('4. wave-verifier E2E on git repo enforces scope, syntax, test pass/fail & run-wave-fixer.py syntax is valid', () => {
  const repoDir = makeTmpDir('wf-git-repo-');
  try {
    execFileSync('git', ['init'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: repoDir, stdio: 'ignore' });

    fs.mkdirSync(path.join(repoDir, 'src'), { recursive: true });
    fs.mkdirSync(path.join(repoDir, 'tests'), { recursive: true });
    fs.writeFileSync(path.join(repoDir, 'src', 'calc.mjs'), 'export function add(a, b) { return a + b; }\n', 'utf8');
    fs.writeFileSync(path.join(repoDir, 'src', 'other.mjs'), 'export const x = 1;\n', 'utf8');
    fs.writeFileSync(
      path.join(repoDir, 'tests', 'calc.test.mjs'),
      "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { add } from '../src/calc.mjs';\ntest('add', () => { assert.equal(add(2, 3), 5); });\n",
      'utf8'
    );
    execFileSync('git', ['add', '.'], { cwd: repoDir, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'ignore' });

    // Valid scoped edit + real test
    fs.writeFileSync(path.join(repoDir, 'src', 'calc.mjs'), 'export function add(a, b) { return Number(a) + Number(b); }\n', 'utf8');
    const okGuard = evaluateWaveDiffGuard({ targetDir: repoDir, allowedFiles: ['src/calc.mjs'], checkContracts: false });
    assert.equal(okGuard.ok, true);
    const okTests = runWaveNodeTests({ targetDir: repoDir, testFiles: ['tests/calc.test.mjs'] });
    assert.equal(okTests.ok, true);
    assert.equal(okTests.summary.pass, 1);

    // Out-of-scope edit fails Layer 3
    fs.writeFileSync(path.join(repoDir, 'src', 'other.mjs'), 'export const x = 2;\n', 'utf8');
    const badScope = evaluateWaveDiffGuard({ targetDir: repoDir, allowedFiles: ['src/calc.mjs'], checkContracts: false });
    assert.equal(badScope.ok, false);
    assert.deepEqual(badScope.outOfScopeFiles, ['src/other.mjs']);

    // Verify run-wave-fixer.py parses cleanly inside an async workflow wrapper (matching run_workflow runtime)
    const pyCode = fs.readFileSync(WAVE_FIXER_PY, 'utf8');
    const checkScript = [
      'import ast, sys',
      'src = sys.stdin.read()',
      'wrapped = "async def _wf():\\n" + "\\n".join(("    " + l) if l.strip() else "" for l in src.splitlines()) + "\\n"',
      'ast.parse(wrapped)',
      'print("AST_OK")',
    ].join('\n');
    const pyOut = execFileSync('python', ['-c', checkScript], { input: pyCode, encoding: 'utf8' }).trim();
    assert.equal(pyOut, 'AST_OK');
    assert.match(pyCode, /run_git\(\["reset", "HEAD", "--", "\."\], check=False\)\s*\r?\n\s*run_git\(\["checkout", "HEAD", "--", "\."\]/);
  } finally {
    rmSafe(repoDir);
  }
});

test('5. wave-verifier mirrors workflow-wave-lease.json to installedPluginRoot when no explicit cacheDir/TUNNEL_CACHE_DIR is set', async () => {
  const { resolveLeasePaths } = await import('../skills/deep-stress-auditor/scripts/wave-verifier.mjs');
  const fakeInstalled = makeTmpDir('wf-installed-plugin-');
  const wsDir = makeTmpDir('wf-mirror-ws-');
  const prevCacheEnv = process.env.TUNNEL_CACHE_DIR;
  let leaseToken = '';
  try {
    delete process.env.TUNNEL_CACHE_DIR;
    const paths = resolveLeasePaths('', { installedPluginRoot: fakeInstalled });
    assert.equal(paths.length, 2, 'Should resolve both local plugin root and installed plugin root');
    const mirrorPath = path.join(fakeInstalled, '.cache', 'workflow-wave-lease.json');
    assert.equal(paths[1], mirrorPath);

    const acq = acquireWorkflowLease({
      workspaceRoot: wsDir,
      leaseId: 'wave-mirror-test',
      pid: process.pid,
      allowedFiles: ['scripts/a.mjs'],
      ttlMs: 60_000,
      installedPluginRoot: fakeInstalled,
    });
    leaseToken = acq.lease.token;
    assert.equal(fs.existsSync(acq.leasePath), true);
    assert.equal(fs.existsSync(mirrorPath), true);
    const mirrorData = JSON.parse(fs.readFileSync(mirrorPath, 'utf8'));
    assert.equal(mirrorData.token, leaseToken);

    const rel = releaseWorkflowLease({ token: leaseToken, installedPluginRoot: fakeInstalled });
    assert.equal(rel.removed, true);
    assert.equal(fs.existsSync(mirrorPath), false);
    assert.equal(fs.existsSync(acq.leasePath), false);
  } finally {
    if (leaseToken) {
      try {
        releaseWorkflowLease({ token: leaseToken, installedPluginRoot: fakeInstalled });
      } catch {}
    }
    if (prevCacheEnv === undefined) delete process.env.TUNNEL_CACHE_DIR;
    else process.env.TUNNEL_CACHE_DIR = prevCacheEnv;
    rmSafe(fakeInstalled);
    rmSafe(wsDir);
  }
});

test('6. runWaveNodeTests extracts structured failures & failedFiles without err.message argv spam', () => {
  const repoDir = makeTmpDir('wf-fail-diag-');
  try {
    const testsDir = path.join(repoDir, 'tests');
    fs.mkdirSync(testsDir, { recursive: true });
    // Create many passing files to ensure err.message would be huge if accidentally appended
    for (let i = 0; i < 20; i++) {
      fs.writeFileSync(
        path.join(testsDir, `ok-padding-suite-file-name-${String(i).padStart(2, '0')}.test.mjs`),
        "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('ok', () => { assert.equal(1, 1); });\n",
        'utf8'
      );
    }
    fs.writeFileSync(
      path.join(testsDir, 'real-fail.test.mjs'),
      "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('detects broken invariant', () => { assert.equal(42, 99, 'UNIQUE_BOOM_TOKEN'); });\n",
      'utf8'
    );

    const res = runWaveNodeTests({
      targetDir: repoDir,
      fullSuite: true,
      concurrency: 2,
      touchedFiles: ['tests/real-fail.test.mjs'],
    });
    assert.equal(res.ok, false);
    assert.equal(res.timedOut, false);
    assert.deepEqual(res.flakyCleared, []);
    assert.deepEqual(res.failedFiles, ['tests/real-fail.test.mjs']);
    assert.ok(Array.isArray(res.failures) && res.failures.length >= 1, 'failures array must be populated');
    assert.equal(res.failures[0].file, 'tests/real-fail.test.mjs');
    assert.match(res.failures[0].name, /detects broken invariant/);
    assert.match(res.failures[0].excerpt, /UNIQUE_BOOM_TOKEN|ERR_ASSERTION/);
    assert.doesNotMatch(res.tail, /Command failed:/, 'tail must never include execFileSync err.message argv dump');
  } finally {
    rmSafe(repoDir);
  }
});

test('7. runWaveNodeTests isolates & clears unrelated flaky file on --full, while rejecting touched flaky or persistent failures', () => {
  const repoDir = makeTmpDir('wf-flaky-iso-');
  try {
    const testsDir = path.join(repoDir, 'tests');
    fs.mkdirSync(testsDir, { recursive: true });
    const markerPath = path.join(repoDir, '.flaky-once.marker');

    fs.writeFileSync(
      path.join(testsDir, 'stable.test.mjs'),
      "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('stable', () => { assert.ok(true); });\n",
      'utf8'
    );
    // Fails on 1st execution (creates marker), passes on isolated retry
    fs.writeFileSync(
      path.join(testsDir, 'unrelated-flaky.test.mjs'),
      [
        "import test from 'node:test';",
        "import assert from 'node:assert/strict';",
        "import fs from 'node:fs';",
        `const marker = ${JSON.stringify(markerPath)};`,
        "test('flaky once under load', () => {",
        "  if (!fs.existsSync(marker)) {",
        "    fs.writeFileSync(marker, '1', 'utf8');",
        "    assert.fail('SIMULATED_PARALLEL_FLAKE');",
        "  }",
        "  assert.ok(true);",
        "});",
      ].join('\n'),
      'utf8'
    );

    // 7a. Unrelated flaky file is cleared via 1x isolated retry
    const clearedRes = runWaveNodeTests({
      targetDir: repoDir,
      fullSuite: true,
      concurrency: 2,
      touchedFiles: ['scripts/unrelated-prod.mjs'],
    });
    assert.equal(clearedRes.ok, true, 'Unrelated flaky failure passing in isolation should clear');
    assert.deepEqual(clearedRes.flakyCleared, ['tests/unrelated-flaky.test.mjs']);
    assert.deepEqual(clearedRes.failures, []);
    assert.deepEqual(clearedRes.failedFiles, []);

    // 7b. Same flaky file when listed in touchedFiles must NOT be cleared
    fs.rmSync(markerPath, { force: true });
    const touchedRes = runWaveNodeTests({
      targetDir: repoDir,
      fullSuite: true,
      concurrency: 2,
      touchedFiles: ['tests/unrelated-flaky.test.mjs'],
    });
    assert.equal(touchedRes.ok, false, 'Flaky failure in a touched test file must not be silently cleared');
    assert.deepEqual(touchedRes.flakyCleared, []);
    assert.deepEqual(touchedRes.failedFiles, ['tests/unrelated-flaky.test.mjs']);

    // 7c. Deterministic persistent failure stays ok:false even after isolated retry
    fs.writeFileSync(
      path.join(testsDir, 'persistent-fail.test.mjs'),
      "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('always fails', () => { assert.fail('ALWAYS_RED'); });\n",
      'utf8'
    );
    const persistRes = runWaveNodeTests({
      targetDir: repoDir,
      fullSuite: true,
      concurrency: 2,
      touchedFiles: ['scripts/other.mjs'],
    });
    assert.equal(persistRes.ok, false);
    assert.deepEqual(persistRes.flakyCleared, []);
    assert.deepEqual(persistRes.failedFiles, ['tests/persistent-fail.test.mjs']);
    assert.match(persistRes.failures[0]?.excerpt || '', /ALWAYS_RED/);
  } finally {
    rmSafe(repoDir);
  }
});

test('8. run-wave-fixer.py enforces full_suite_timeout_sec, TimeoutExpired handling, two-stage Layer 3B & process.chdir ban', () => {
  const pyCode = fs.readFileSync(WAVE_FIXER_PY, 'utf8');
  const checkScript = [
    'import ast, sys',
    'src = sys.stdin.read()',
    'wrapped = "async def _wf():\\n" + "\\n".join(("    " + l) if l.strip() else "" for l in src.splitlines()) + "\\n"',
    'ast.parse(wrapped)',
    'print("AST_OK")',
  ].join('\n');
  const pyOut = execFileSync('python', ['-c', checkScript], { input: pyCode, encoding: 'utf8' }).trim();
  assert.equal(pyOut, 'AST_OK');
  assert.match(pyCode, /full_suite_timeout_sec\s*=\s*parse_int_arg\(args\.get\("full_suite_timeout_sec"\),\s*420/);
  assert.match(pyCode, /"--timeout-ms",\s*str\(full_suite_timeout_sec \* 1000\)/);
  assert.match(pyCode, /except subprocess\.TimeoutExpired:/);
  assert.match(pyCode, /NEVER call `process\.chdir\(\)` inside tests/);
  assert.match(pyCode, /impacted_report\s*=\s*run_node_json[\s\S]+?elif run_full_now:[\s\S]+?run_full_test_suite_safe/);
});

test('9. run-wave-fixer.py supports repo-agnostic companion_rules for generated artifacts without hardcoded repo paths', () => {
  const pyCode = fs.readFileSync(WAVE_FIXER_PY, 'utf8');
  assert.doesNotMatch(pyCode, /ui\.html/);
  const helperTestScript = [
    'import ast, json, sys',
    'src = sys.stdin.read()',
    'wrapped = "async def _wf():\\n" + "\\n".join(("    " + l) if l.strip() else "" for l in src.splitlines()) + "\\n"',
    'tree = ast.parse(wrapped)',
    'fn_names = {"parse_companion_rules", "match_companion_rules", "expand_wave_allowed_files", "build_fixer_prompt", "build_revision_prompt"}',
    'fn_nodes = [n for n in tree.body[0].body if isinstance(n, ast.FunctionDef) and n.name in fn_names]',
    'mod = ast.Module(body=fn_nodes, type_ignores=[])',
    'ns = {"json": json, "target_dir": "/repo", "companion_rules": []}',
    'exec(compile(mod, "<wave-fixer-helpers>", "exec"), ns)',
    'rules = ns["parse_companion_rules"](json.dumps([{"prefix": "sidecars/panel/ui-src/", "allowed": "sidecars/panel/ui.html", "build_cmd": "node scripts/build-panel-ui.mjs", "check_cmd": "node scripts/build-panel-ui.mjs --check"}]))',
    'ns["companion_rules"] = rules',
    'expanded_ui = ns["expand_wave_allowed_files"](["sidecars\\\\panel\\\\ui-src\\\\js\\\\04-sentinel-layout.js"])',
    'expanded_dedup = ns["expand_wave_allowed_files"](["sidecars/panel/ui-src/styles.css", "sidecars/panel/ui.html"])',
    'expanded_core = ns["expand_wave_allowed_files"](["core/hook-runner.mjs"])',
    'prompt_ui = ns["build_fixer_prompt"]({"waveId": "wave-01-sidecars", "subsystem": "sidecars", "files": [{"relPath": "sidecars/panel/ui-src/js/04-sentinel-layout.js", "lines": 100, "blastScore": 1}], "findings": []}, "tok", expanded_ui)',
    'prompt_core = ns["build_fixer_prompt"]({"waveId": "wave-01-core", "subsystem": "core", "files": [{"relPath": "core/hook-runner.mjs", "lines": 100, "blastScore": 1}], "findings": []}, "tok", expanded_core)',
    'rev_ui = ns["build_revision_prompt"]({"waveId": "wave-01-sidecars"}, "tok", ["scope"], None, expanded_ui)',
    'print(json.dumps({"rules": rules, "expanded_ui": expanded_ui, "expanded_dedup": expanded_dedup, "expanded_core": expanded_core, "prompt_ui": prompt_ui, "prompt_core": prompt_core, "rev_ui": rev_ui}))',
  ].join('\n');
  const out = JSON.parse(execFileSync('python', ['-c', helperTestScript], { input: pyCode, encoding: 'utf8' }));
  assert.equal(out.rules.length, 1);
  assert.deepEqual(out.expanded_ui, ['sidecars/panel/ui-src/js/04-sentinel-layout.js', 'sidecars/panel/ui.html']);
  assert.deepEqual(out.expanded_dedup, ['sidecars/panel/ui-src/styles.css', 'sidecars/panel/ui.html']);
  assert.deepEqual(out.expanded_core, ['core/hook-runner.mjs']);
  assert.match(out.prompt_ui, /sidecars\/panel\/ui\.html/);
  assert.match(out.prompt_ui, /node scripts\/build-panel-ui\.mjs/);
  assert.match(out.prompt_ui, /node scripts\/build-panel-ui\.mjs --check/);
  assert.doesNotMatch(out.prompt_core, /build-panel-ui\.mjs/);
  assert.match(out.rev_ui, /node scripts\/build-panel-ui\.mjs/);
});

test('10. checkTouchedContracts invokes analyzeCrossFileAndContracts with object contract and detects broken exports/imports', () => {
  const dir = makeTmpDir('wf-contracts-');
  try {
    fs.mkdirSync(path.join(dir, 'src'), { recursive: true });
    fs.writeFileSync(path.join(dir, 'src', 'lib.mjs'), 'export function keepMe(x) { return x + 1; }\n', 'utf8');
    fs.writeFileSync(
      path.join(dir, 'src', 'consumer.mjs'),
      "import { keepMe } from './lib.mjs';\nexport const val = keepMe(1);\n",
      'utf8'
    );

    const okRes = checkTouchedContracts(dir, ['src/lib.mjs']);
    assert.equal(okRes.checked, true, `Expected checked=true, got: ${JSON.stringify(okRes)}`);
    assert.equal(okRes.error, undefined);
    assert.deepEqual(okRes.brokenImports, []);

    // Removing an imported export from touched src/lib.mjs must be caught via BROKEN_NAMED_EXPORT
    fs.writeFileSync(path.join(dir, 'src', 'lib.mjs'), 'export function renamedHelper(x) { return x + 1; }\n', 'utf8');
    const brokenExportRes = checkTouchedContracts(dir, ['src/lib.mjs']);
    assert.equal(brokenExportRes.checked, true);
    assert.ok(
      brokenExportRes.brokenImports.some(
        (b) => b.file === 'src/consumer.mjs' && /BROKEN_NAMED_EXPORT/.test(b.title) && /keepMe/.test(b.title)
      ),
      `Expected BROKEN_NAMED_EXPORT in brokenImports, got: ${JSON.stringify(brokenExportRes)}`
    );

    // Unresolved relative import in touched file must be caught via BROKEN_RELATIVE_IMPORT
    fs.writeFileSync(
      path.join(dir, 'src', 'consumer.mjs'),
      "import { ghost } from './does-not-exist.mjs';\nexport const v = ghost;\n",
      'utf8'
    );
    const brokenRelRes = checkTouchedContracts(dir, ['src/consumer.mjs']);
    assert.equal(brokenRelRes.checked, true);
    assert.ok(
      brokenRelRes.brokenImports.some(
        (b) => b.file === 'src/consumer.mjs' && /BROKEN_RELATIVE_IMPORT/.test(b.title)
      ),
      `Expected BROKEN_RELATIVE_IMPORT in brokenImports, got: ${JSON.stringify(brokenRelRes)}`
    );
  } finally {
    rmSafe(dir);
  }
});
