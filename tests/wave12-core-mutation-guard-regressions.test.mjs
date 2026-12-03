import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { makeTempDir, registerSuiteLifecycle } from './helpers/router-test-env.mjs';
import { resolveTunnelTempDir } from '../core/cache-dir.mjs';
import { generateBoundaryMutants, runSemanticMutationGuard } from '../core/cpu-mutation-guard.mjs';

registerSuiteLifecycle(test);

function findLeakedSandboxesForWorkspace(wsDir) {
  const baseName = path.basename(wsDir);
  const tunnelTmp = resolveTunnelTempDir();
  if (!fs.existsSync(tunnelTmp)) return [];
  return fs
    .readdirSync(tunnelTmp)
    .filter((name) => name.startsWith('amr-mut-') && fs.existsSync(path.join(tunnelTmp, name, baseName)));
}

test('AUD-432: generateBoundaryMutants recognizes regex literals after => and binary ops without corrupting scanState', () => {
  const arrowBacktickCode = [
    'const hasBacktick = (s) => /`/.test(s);',
    'export function checkA(x) {',
    '  if (x >= 10) return x + 1;',
    '  return 0;',
    '}',
  ].join('\n');

  const arrowBlockCommentClassCode = [
    'const hasSlashOrStar = (s) => /[/*]/.test(s);',
    'export function checkB(x) {',
    '  if (x >= 10) return x + 1;',
    '  return 0;',
    '}',
  ].join('\n');

  const binaryOpsRegexCode = [
    'const lt = a < /`/.source.length;',
    'const gt = a > /[/*]/.source.length;',
    'const sub = a - /`/.source.length;',
    'const mul = a * /[/*]/.source.length;',
    'const mod = a % /`/.source.length;',
    'export function checkC(x, y) {',
    '  if (x / 2 >= y) return x + 1;',
    '  return 0;',
    '}',
  ].join('\n');

  const mutA = generateBoundaryMutants(arrowBacktickCode, 4);
  assert.equal(mutA.length, 1, 'line 3 after arrow backtick regex must still produce mutant');
  assert.equal(mutA[0].line, 3);

  const mutB = generateBoundaryMutants(arrowBlockCommentClassCode, 4);
  assert.equal(mutB.length, 1, 'line 3 after arrow /[/*]/ regex must still produce mutant');
  assert.equal(mutB[0].line, 3);

  const mutC = generateBoundaryMutants(binaryOpsRegexCode, 4);
  assert.equal(mutC.length, 1, 'division expression after binary-op regex lines must still produce mutant');
  assert.equal(mutC[0].line, 7);
});

test('AUD-431: copyWorkspaceSubsetToTemp skips Git worktree and submodule .git pointer files', () => {
  const ws = makeTempDir('w12-431-');
  fs.mkdirSync(path.join(ws, 'sub'), { recursive: true });
  fs.writeFileSync(path.join(ws, '.git'), 'gitdir: C:/nonexistent/real-repo/.git/worktrees/subagent\n', 'utf8');
  fs.writeFileSync(path.join(ws, 'sub', '.git'), 'gitdir: ../../.git/modules/sub\n', 'utf8');
  fs.writeFileSync(path.join(ws, '.gitignore'), 'node_modules/\n', 'utf8');
  fs.writeFileSync(
    path.join(ws, 'mod.mjs'),
    'export function isPositive(x) {\n  if (x >= 1) return true;\n  return false;\n}\n',
    'utf8'
  );
  fs.writeFileSync(
    path.join(ws, 'mod.test.mjs'),
    [
      'import test from "node:test";',
      'import assert from "node:assert/strict";',
      'import fs from "node:fs";',
      'import path from "node:path";',
      'import { isPositive } from "./mod.mjs";',
      'test("sandbox has no .git pointer files and keeps regular files", () => {',
      '  assert.equal(fs.existsSync(path.join(process.cwd(), ".git")), false, "root .git pointer must not be copied");',
      '  assert.equal(fs.existsSync(path.join(process.cwd(), "sub", ".git")), false, "nested .git pointer must not be copied");',
      '  assert.equal(fs.existsSync(path.join(process.cwd(), ".gitignore")), true, ".gitignore should still be copied");',
      '  assert.equal(isPositive(1), true);',
      '  assert.equal(isPositive(0), false);',
      '});',
    ].join('\n') + '\n',
    'utf8'
  );

  const res = runSemanticMutationGuard({
    workspaceRoot: ws,
    filePath: 'mod.mjs',
    testFilePath: 'mod.test.mjs',
    maxMutants: 2,
    lang: 'en',
  });
  assert.equal(res.ok, true, res.error || 'mutation guard failed');
  assert.equal(res.killed, 1);
  assert.equal(res.survived, 0);
  assert.deepEqual(findLeakedSandboxesForWorkspace(ws), []);
});

test('AUD-433: runSemanticMutationGuard respects overallTimeoutMs fallback with cleanup headroom', () => {
  const ws = makeTempDir('w12-433-');
  fs.writeFileSync(
    path.join(ws, 'slow.mjs'),
    'export function check(x) {\n  if (x >= 1) return true;\n  return false;\n}\n',
    'utf8'
  );
  fs.writeFileSync(
    path.join(ws, 'slow.test.mjs'),
    [
      'import test from "node:test";',
      'import assert from "node:assert/strict";',
      'import { check } from "./slow.mjs";',
      'test("slow baseline", async () => {',
      '  await new Promise((r) => setTimeout(r, 2500));',
      '  assert.equal(check(1), true);',
      '});',
    ].join('\n') + '\n',
    'utf8'
  );

  const t0 = Date.now();
  const res = runSemanticMutationGuard({
    workspaceRoot: ws,
    filePath: 'slow.mjs',
    testFilePath: 'slow.test.mjs',
    timeoutMs: 10_000,
    overallTimeoutMs: 2800,
    maxMutants: 2,
    lang: 'en',
  });
  const elapsed = Date.now() - t0;

  assert.equal(res.ok, false);
  assert.equal(res.budgetExceeded, true);
  assert.ok(elapsed < 2700, `Expected guard to stop before overallTimeoutMs headroom, took ${elapsed}ms`);
  assert.deepEqual(findLeakedSandboxesForWorkspace(ws), []);
});

test('AUD-428: infinite-loop mutant timeout kills child cleanly without leaking sandbox and sweeps stale amr-mut-* dirs', () => {
  const ws = makeTempDir('w12-428-');
  const isolatedTmp = makeTempDir('w12-428-tmp-');
  const prevTunnelTempDir = process.env.TUNNEL_TEMP_DIR;
  const staleDir = fs.mkdtempSync(path.join(isolatedTmp, 'amr-mut-w12-stale-'));
  const freshDir = fs.mkdtempSync(path.join(isolatedTmp, 'amr-mut-w12-fresh-'));
  const oldDate = new Date(Date.now() - 20 * 60 * 1000);
  fs.utimesSync(staleDir, oldDate, oldDate);

  try {
    process.env.TUNNEL_TEMP_DIR = isolatedTmp;
    fs.writeFileSync(
      path.join(ws, 'loop.mjs'),
      [
        'export function sumTo(n) {',
        '  let total = 0;',
        '  let i = 0;',
        '  while (i < n) {',
        '    total += i;',
        '    i = i + 1;',
        '  }',
        '  return total;',
        '}',
      ].join('\n') + '\n',
      'utf8'
    );
    fs.writeFileSync(
      path.join(ws, 'loop.test.mjs'),
      [
        'import test from "node:test";',
        'import assert from "node:assert/strict";',
        'import { sumTo } from "./loop.mjs";',
        'test("sumTo terminates and computes sum", () => {',
        '  assert.equal(sumTo(4), 6);',
        '});',
      ].join('\n') + '\n',
      'utf8'
    );

    const res = runSemanticMutationGuard({
      workspaceRoot: ws,
      filePath: 'loop.mjs',
      testFilePath: 'loop.test.mjs',
      maxMutants: 2,
      timeoutMs: 1000,
      totalBudgetMs: 8000,
      lang: 'en',
    });

    assert.equal(res.ok, true, res.error || 'mutation guard should succeed');
    assert.equal(res.killed, 1, 'infinite-loop mutant (+ 1 -> - 1) must be killed by per-mutant timeout');
    assert.equal(res.survived, 0);
    assert.equal(res.budgetExceeded, false);
    const remainingMutDirs = fs.readdirSync(isolatedTmp).filter((n) => n.startsWith('amr-mut-'));
    assert.deepEqual(
      remainingMutDirs,
      [path.basename(freshDir)],
      'only the fresh dir should remain; timed-out sandbox and stale dir must be deleted'
    );
    assert.equal(fs.existsSync(staleDir), false, 'stale amr-mut-* directory older than 10m should be swept');
    assert.equal(fs.existsSync(freshDir), true, 'fresh amr-mut-* directory must not be swept');
  } finally {
    if (prevTunnelTempDir === undefined) delete process.env.TUNNEL_TEMP_DIR;
    else process.env.TUNNEL_TEMP_DIR = prevTunnelTempDir;
    fs.rmSync(staleDir, { recursive: true, force: true });
    fs.rmSync(freshDir, { recursive: true, force: true });
  }
});

test('AUD-429: >2 MiB stdout in passing baseline or failing mutant does not trigger ENOBUFS or false budgetExceeded', () => {
  const ws = makeTempDir('w12-429-');
  fs.writeFileSync(
    path.join(ws, 'noisy.mjs'),
    [
      'export function checkThreshold(x) {',
      '  if (x >= 10) return true;',
      '  return false;',
      '}',
    ].join('\n') + '\n',
    'utf8'
  );
  fs.writeFileSync(
    path.join(ws, 'noisy.test.mjs'),
    [
      'import test from "node:test";',
      'import assert from "node:assert/strict";',
      'import { checkThreshold } from "./noisy.mjs";',
      'test("noisy output exceeding 1 MiB maxBuffer", () => {',
      '  process.stdout.write("A".repeat(2 * 1024 * 1024));',
      '  assert.equal(checkThreshold(10), true);',
      '  assert.equal(checkThreshold(9), false);',
      '});',
    ].join('\n') + '\n',
    'utf8'
  );

  // Use a tight totalBudgetMs <= timeoutMs so budgetCappedBase & budgetCappedMutant are both true
  const res = runSemanticMutationGuard({
    workspaceRoot: ws,
    filePath: 'noisy.mjs',
    testFilePath: 'noisy.test.mjs',
    maxMutants: 2,
    timeoutMs: 10_000,
    totalBudgetMs: 6000,
    lang: 'en',
  });

  assert.equal(res.ok, true, res.error || 'verbose baseline test must not fail with ENOBUFS');
  assert.equal(res.budgetExceeded, false, 'failing verbose mutant must not be misclassified as budgetExceeded');
  assert.equal(res.killed, 1);
  assert.equal(res.survived, 0);
  assert.deepEqual(findLeakedSandboxesForWorkspace(ws), []);
});

test('AUD-430: leading-dash testFilePath cannot inject Node CLI flags and valid -dash.test.mjs executes safely', () => {
  const ws = makeTempDir('w12-430-');
  fs.writeFileSync(
    path.join(ws, 'target.mjs'),
    'export function ok(x) {\n  if (x >= 5) return true;\n  return false;\n}\n',
    'utf8'
  );
  // Create decoy root-level files whose names look like Node CLI flags
  fs.writeFileSync(path.join(ws, '-v'), 'not a js test\n', 'utf8');
  fs.writeFileSync(path.join(ws, '--eval=process.exit(0)'), 'not a js test\n', 'utf8');
  // Create a legitimate test file starting with '-' and one resembling '--eval=...' with .mjs ext
  const validDashTestCode = [
    'import test from "node:test";',
    'import assert from "node:assert/strict";',
    'import { ok } from "./target.mjs";',
    'test("leading dash test filename", () => {',
    '  assert.equal(ok(5), true);',
    '  assert.equal(ok(4), false);',
    '});',
  ].join('\n') + '\n';
  fs.writeFileSync(path.join(ws, '-dash.test.mjs'), validDashTestCode, 'utf8');
  fs.writeFileSync(path.join(ws, '--eval=process.exit(0).mjs'), validDashTestCode, 'utf8');

  const flagRes = runSemanticMutationGuard({
    workspaceRoot: ws,
    filePath: 'target.mjs',
    testFilePath: '-v',
    lang: 'en',
  });
  assert.equal(flagRes.ok, false, 'non-JS flag-like filename -v must be rejected');

  const evalRes = runSemanticMutationGuard({
    workspaceRoot: ws,
    filePath: 'target.mjs',
    testFilePath: '--eval=process.exit(0)',
    lang: 'en',
  });
  assert.equal(evalRes.ok, false, 'non-JS flag-like filename --eval=... must be rejected');

  const dashTestRes = runSemanticMutationGuard({
    workspaceRoot: ws,
    filePath: 'target.mjs',
    testFilePath: '-dash.test.mjs',
    maxMutants: 2,
    lang: 'en',
  });
  assert.equal(dashTestRes.ok, true, dashTestRes.error || 'valid leading-dash .test.mjs must run safely');
  assert.equal(dashTestRes.testFile, '-dash.test.mjs');
  assert.equal(dashTestRes.killed, 1);
  assert.equal(dashTestRes.survived, 0);

  const evalMjsRes = runSemanticMutationGuard({
    workspaceRoot: ws,
    filePath: 'target.mjs',
    testFilePath: '--eval=process.exit(0).mjs',
    maxMutants: 2,
    lang: 'en',
  });
  assert.equal(evalMjsRes.ok, true, evalMjsRes.error || 'flag-shaped .mjs filename must execute as file, not --eval');
  assert.equal(evalMjsRes.killed, 1, 'mutant must be killed rather than bypassed by --eval=process.exit(0)');
  assert.equal(evalMjsRes.survived, 0);
  assert.deepEqual(findLeakedSandboxesForWorkspace(ws), []);
});
