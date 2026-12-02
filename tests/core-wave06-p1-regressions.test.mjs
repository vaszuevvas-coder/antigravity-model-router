import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import vm from 'node:vm';
import { makeTempDir, registerSuiteLifecycle } from './helpers/router-test-env.mjs';
import { resolveTunnelTempDir } from '../core/cache-dir.mjs';
import {
  healSearchBlockBitapAst,
  localizeFaultWithV8Sbfl,
  skimAstBranchesWithBraceBalance,
} from '../core/cpu-sbfl-healer.mjs';
import {
  clearPitfalls,
  listPitfalls,
  recordPitfall,
  resolvePitfallsForFile,
} from '../core/pitfall-ledger.mjs';

const cleanupFns = [];
registerSuiteLifecycle(test, { cleanupFns });

const PITFALL_MODULE_URL = pathToFileURL(
  path.resolve('core', 'pitfall-ledger.mjs')
).href;

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

function acquireExternalLockDir(targetFile) {
  const lockDir = `${targetFile}.lock`;
  fs.mkdirSync(lockDir, { recursive: true });
  fs.writeFileSync(path.join(lockDir, 'owner'), `${process.pid}:${Date.now()}:test`, 'utf8');
  return () => {
    try {
      fs.rmSync(lockDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 20 });
    } catch {}
  };
}

function runNodeScript(scriptCode, env = {}) {
  return new Promise((resolve, reject) => {
    const child = spawn(process.execPath, ['--input-type=module', '-e', scriptCode], {
      env: { ...process.env, ...env },
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (d) => { stdout += d.toString('utf8'); });
    child.stderr.on('data', (d) => { stderr += d.toString('utf8'); });
    child.once('error', reject);
    child.once('close', (code) => resolve({ code, stdout, stderr }));
  });
}

// =============================================================================
// AUD-180: localizeFaultWithV8Sbfl dedup/filter, large stdout, tree-kill & cleanup
// =============================================================================
test('AUD-180: localizeFaultWithV8Sbfl deduplicates/filters passingTestPaths before slice and handles >1MB stdout', async () => {
  const ws = makeTempDir('amr-w06-180-dedup-');
  fs.mkdirSync(path.join(ws, 'src'), { recursive: true });
  fs.mkdirSync(path.join(ws, 'tests'), { recursive: true });

  fs.writeFileSync(
    path.join(ws, 'src', 'calc.mjs'),
    [
      'export function sharedHelper(n) {',
      '  return n + 1;',
      '}',
      'export function buggyPath(n) {',
      '  return sharedHelper(n) * 999;',
      '}',
    ].join('\n'),
    'utf8'
  );

  const failTest = path.join(ws, 'tests', 'fail.test.mjs');
  const pass1Test = path.join(ws, 'tests', 'pass1.test.mjs');
  const pass2Test = path.join(ws, 'tests', 'pass2.test.mjs');
  const missingTest = path.join(ws, 'tests', 'does-not-exist.test.mjs');

  fs.writeFileSync(
    failTest,
    [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { buggyPath } from '../src/calc.mjs';",
      "test('buggy', () => { assert.equal(buggyPath(1), 2); });",
    ].join('\n'),
    'utf8'
  );

  // pass1 emits >1.2MB to stdout (would previously exceed execFile's 1MB maxBuffer and falsely fail)
  fs.writeFileSync(
    pass1Test,
    [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { sharedHelper } from '../src/calc.mjs';",
      "test('pass1 loud', () => {",
      "  process.stdout.write('X'.repeat(1_250_000) + '\\n');",
      '  assert.equal(sharedHelper(2), 3);',
      '});',
    ].join('\n'),
    'utf8'
  );

  fs.writeFileSync(
    pass2Test,
    [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { sharedHelper } from '../src/calc.mjs';",
      "test('pass2', () => { assert.equal(sharedHelper(5), 6); });",
    ].join('\n'),
    'utf8'
  );

  const res = await localizeFaultWithV8Sbfl({
    rootDir: ws,
    failingTestPath: failTest,
    // Missing file + duplicate of failTest come first; must be filtered before slicing to 2
    passingTestPaths: [missingTest, failTest, pass1Test, pass1Test, pass2Test],
    editedFile: 'src/calc.mjs',
    timeoutMs: 4000,
  });

  assert.equal(res.ok, true);
  const buggy = res.suspects.find((s) => s.functionName === 'buggyPath');
  const shared = res.suspects.find((s) => s.functionName === 'sharedHelper');
  assert.ok(buggy, 'buggyPath must be in suspects');
  assert.ok(shared, 'sharedHelper must be in suspects');
  assert.equal(buggy.ef, 1, 'failing test must only run once (not duplicated via passingTestPaths)');
  assert.equal(buggy.ep, 0);
  assert.equal(shared.ef, 1);
  assert.equal(shared.ep, 2, 'both pass1 (>1MB stdout) and pass2 must pass and be counted');
  assert.ok(buggy.ochiai > shared.ochiai, 'buggyPath must outrank sharedHelper');
});

test('AUD-180: localizeFaultWithV8Sbfl kills grandchild process tree on timeout and cleans up amr-sbfl-* temp dir', async () => {
  const ws = makeTempDir('amr-w06-180-kill-');
  fs.mkdirSync(path.join(ws, 'tests'), { recursive: true });
  const pidFile = path.join(ws, 'grandchild.pid');
  const hangTest = path.join(ws, 'tests', 'hang.test.mjs');

  fs.writeFileSync(
    hangTest,
    [
      "import test from 'node:test';",
      "import { spawn } from 'node:child_process';",
      "import fs from 'node:fs';",
      `const pidFile = ${JSON.stringify(pidFile)};`,
      "test('hangs with grandchild', async () => {",
      "  const gc = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000)'], { stdio: 'ignore', windowsHide: true });",
      "  fs.writeFileSync(pidFile, String(gc.pid), 'utf8');",
      '  await new Promise((r) => setTimeout(r, 30000));',
      '});',
    ].join('\n'),
    'utf8'
  );

  const tmpRoot = resolveTunnelTempDir();
  const beforeDirs = new Set(fs.readdirSync(tmpRoot).filter((n) => n.startsWith('amr-sbfl-')));

  const t0 = Date.now();
  await localizeFaultWithV8Sbfl({
    rootDir: ws,
    failingTestPath: hangTest,
    timeoutMs: 900,
  });
  const elapsed = Date.now() - t0;

  assert.ok(elapsed < 8000, `localizeFaultWithV8Sbfl should terminate promptly on timeout (took ${elapsed}ms)`);
  assert.equal(fs.existsSync(pidFile), true, 'grandchild test must spawn and record its PID before timeout');

  const gcPid = Number(fs.readFileSync(pidFile, 'utf8').trim());
  assert.ok(Number.isInteger(gcPid) && gcPid > 0, `invalid grandchild PID: ${gcPid}`);
  // Wait briefly for OS process table to reap terminated grandchild
  await new Promise((r) => setTimeout(r, 150));
  const alive = isPidAlive(gcPid);
  if (alive) {
    try { process.kill(gcPid, 'SIGKILL'); } catch {}
  }
  assert.equal(alive, false, `grandchild PID ${gcPid} must not survive SBFL timeout`);

  const leakedDirs = fs.readdirSync(tmpRoot).filter((n) => n.startsWith('amr-sbfl-') && !beforeDirs.has(n));
  assert.deepEqual(leakedDirs, [], 'amr-sbfl-* temporary coverage directory must be removed');
});

// =============================================================================
// AUD-177: Inline block comments containing '//' and apostrophes
// =============================================================================
test('AUD-177: stripTrailingLineCommentSafe ignores // and apostrophes inside inline /* ... */ comments', () => {
  const origWithUrl = [
    'export function demo() {',
    '  const x = 1; /* see https://a.com */ const y = 2;',
    '  return x + y;',
    '}',
  ].join('\n');

  const wrongSearch = [
    '  const x = 1; /* see https://b.com */ const z = 999;',
    '  return x + y;',
  ].join('\n');

  const resWrong = healSearchBlockBitapAst(origWithUrl, wrongSearch, '  const overwritten = true;\n  return 0;');
  assert.equal(resWrong.healed, false, 'inline /* https://... */ must not truncate trailing code into a false match');

  const origWithApostrophe = [
    'export function check() {',
    "  const alpha = 10; /* don't mutate */ // old trailing comment",
    '  return alpha * 2;',
    '}',
  ].join('\n');

  const searchWithDifferentTrailing = [
    "  const alpha = 10; /* don't mutate */ // different comment",
    '  return alpha * 2;',
  ].join('\n');

  const resApostrophe = healSearchBlockBitapAst(
    origWithApostrophe,
    searchWithDifferentTrailing,
    "  const alpha = 10; /* don't mutate */\n  return alpha * 3;"
  );
  assert.equal(resApostrophe.healed, true, "apostrophe inside /* don't */ must not break trailing // comment stripping");
  assert.equal(resApostrophe.similarity, 1);
  assert.match(resApostrophe.nextContent, /return alpha \* 3;/);
});

// =============================================================================
// AUD-176: Ambiguity gate on overlapping matches & near-miss competitors (< minSim)
// =============================================================================
test('AUD-176: healSearchBlockBitapAst rejects overlapping identical blocks and near-miss competitors below minSim', () => {
  const overlappingOrig = [
    'function repeat() {',
    '  const x = 1;',
    '  const x = 1;',
    '  const x = 1;',
    '  return x;',
    '}',
  ].join('\n');

  const overlapRes = healSearchBlockBitapAst(
    overlappingOrig,
    '  const x = 1;\n  const x = 1;',
    '  const x = 2;\n  const x = 2;'
  );
  assert.equal(overlapRes.healed, false);
  assert.equal(overlapRes.reason, 'ambiguous');

  const nearTwinOrig = [
    'function runTaskOne(cfg) {',
    '  const p = makeReq(cfg);',
    '  const route = selectUpstreamCluster(cfg.region, "alpha-east-1", cfg.zone);',
    '  return sendReq(p, route);',
    '}',
    '',
    'function runTaskTwo(cfg) {',
    '  const p = makeReq(cfg);',
    '  const route = selectFallbackCluster(cfg.region, "gamma-south-9", cfg.zone);',
    '  return sendReq(p, route);',
    '}',
  ].join('\n');

  // Slight drift against block 1 (>= 0.86) while block 2 sits below minSim (< 0.86, gap < 0.18)
  const nearTwinSearch = [
    '  const p = makeReq(cfg);',
    '  const route = selectUpstreamCluster(cfg.region, "alpha-west-2", cfg.zone);',
    '  return sendReq(p, route);',
  ].join('\n');

  // Verify precondition: block 1 alone matches >= 0.86, while block 2 alone is below 0.86 (no_match)
  const block1Only = nearTwinOrig.split('\n\n')[0];
  const block2Only = nearTwinOrig.split('\n\n')[1];
  const single1 = healSearchBlockBitapAst(block1Only, nearTwinSearch, nearTwinSearch);
  const single2 = healSearchBlockBitapAst(block2Only, nearTwinSearch, nearTwinSearch);
  assert.equal(single1.healed, true, 'precondition: block 1 must exceed minSim');
  assert.equal(single2.healed, false, 'precondition: block 2 must sit below minSim (0.86)');

  const nearTwinRes = healSearchBlockBitapAst(
    nearTwinOrig,
    nearTwinSearch,
    '  const p = makeReq(cfg);\n  const route = selectUpstreamCluster(cfg.region, "updated", cfg.zone);\n  return sendReq(p, route);'
  );
  assert.equal(nearTwinRes.healed, false);
  assert.equal(nearTwinRes.reason, 'ambiguous');
});

// =============================================================================
// AUD-175: Preserve tab indentation on column-0 blocks when indentDelta === 0
// =============================================================================
test('AUD-175: healSearchBlockBitapAst preserves tab indentation on column-0 blocks and Makefiles', () => {
  const tabJs = [
    'function compute(a, b) {',
    '\tconst sum = a + b;',
    '\treturn sum;',
    '}',
    '',
  ].join('\n');

  const jsHeal = healSearchBlockBitapAst(
    tabJs,
    'function compute(a, b) {\n\tconst sum = a + b; // drift\n\treturn sum;\n}',
    'function compute(a, b) {\n\tconst sum = a + b + 1;\n\treturn sum;\n}'
  );
  assert.equal(jsHeal.healed, true);
  assert.ok(jsHeal.nextContent.includes('\tconst sum = a + b + 1;\n\treturn sum;'), 'must preserve tab indentation');
  assert.equal(jsHeal.nextContent.includes('  const sum'), false, 'must not convert tabs to 2 spaces');

  const makefile = [
    'build:',
    '\t@echo compiling',
    '\tnode build.mjs',
    '',
  ].join('\n');

  const makeHeal = healSearchBlockBitapAst(
    makefile,
    'build:\n\t@echo compiling\n\n\tnode build.mjs',
    'build:\n\t@echo done\n\tnode build.mjs'
  );
  assert.equal(makeHeal.healed, true);
  assert.ok(makeHeal.nextContent.includes('build:\n\t@echo done\n\tnode build.mjs'));
});

// =============================================================================
// AUD-179: Keyword-preceded regexes, template ${regex}, and accurate braceBalanced
// =============================================================================
test('AUD-179: skimAstBranchesWithBraceBalance lexes keyword-preceded and template-interpolated regexes and computes braceBalanced', () => {
  const fnWithKeywordAndTplRegex = [
    'export function parseInput(kind, str) {',
    '  const tag = (strings, ...vals) => strings.join("") + vals.join("");',
    '  const tagged = tag`hello ${/a}b/.test(str)}`;',
    "  if (kind === 'brace') {",
    '    return /\\{/.test(str);',
    '  }',
    '  switch (kind) {',
    "    case 'close':",
    '      return /\\}/.test(str);',
    '    default:',
    '      break;',
    '  }',
    ...Array.from({ length: 5 }, (_, i) => [
      `  if (kind === 'noise_${i}') {`,
      `    const v${i} = str.length + ${i};`,
      `    console.log(v${i}, tagged);`,
      `    return v${i};`,
      '  }',
    ]).flat(),
    "  if (kind === 'billing') {",
    '    return chargeBilling(str, tagged);',
    '  }',
    '  return false;',
    '}',
  ].join('\n');

  const res = skimAstBranchesWithBraceBalance(fnWithKeywordAndTplRegex, 'billing chargeBilling', { maxLines: 18 });
  assert.equal(res.ok, true);
  assert.equal(res.skimmed, true);
  assert.equal(res.braceBalanced, true);
  assert.ok(res.keptLines < res.originalLines, `expected folding, got ${res.keptLines}/${res.originalLines}`);
  assert.match(res.formatted, /chargeBilling/);
  // Verify output is syntactically valid JS
  assert.doesNotThrow(() => new vm.Script(res.formatted.replace(/^export\s+/, '')));

  // Unbalanced input (missing final closing brace) must not report hardcoded braceBalanced: true
  const unbalancedFn = fnWithKeywordAndTplRegex.split('\n').slice(0, -1).join('\n');
  const unbalRes = skimAstBranchesWithBraceBalance(unbalancedFn, 'billing chargeBilling', { maxLines: 18 });
  assert.equal(unbalRes.braceBalanced, false, 'unbalanced input must report braceBalanced: false');
});

// =============================================================================
// AUD-178: Multi-line parenthesized/bracketed expressions must not split mid-expr
// =============================================================================
test('AUD-178: skimAstBranchesWithBraceBalance keeps multi-line () and [] expressions syntactically intact', () => {
  const fnWithMultilineExprs = [
    'export function routeRequest(req, cfg) {',
    '  const allowed = [',
    "    'application/json',",
    "    'text/plain',",
    "    'application/octet-stream',",
    '  ];',
    '  if (',
    '    req.method === "POST" &&',
    '    req.headers["content-type"] === "application/json" &&',
    '    allowed.includes(req.headers["content-type"])',
    '  ) {',
    '    const parsed = JSON.parse(req.body);',
    '    console.log(parsed);',
    '  }',
    ...Array.from({ length: 4 }, (_, i) => [
      `  if (req.path === '/noise_${i}') {`,
      `    const n${i} = cfg.scale * ${i + 1};`,
      `    return n${i};`,
      '  }',
    ]).flat(),
    "  if (req.path === '/billing') {",
    '    return processBilling(req, cfg);',
    '  }',
    '  return null;',
    '}',
  ].join('\n');

  const res = skimAstBranchesWithBraceBalance(fnWithMultilineExprs, 'billing processBilling', { maxLines: 16 });
  assert.equal(res.ok, true);
  assert.equal(res.skimmed, true);
  assert.equal(res.braceBalanced, true);
  assert.match(res.formatted, /processBilling/);
  // Must parse cleanly as JS (no orphaned `req.headers[...] ) {`)
  assert.doesNotThrow(() => new vm.Script(res.formatted.replace(/^export\s+/, '')));
});

// =============================================================================
// AUD-187: Secondary mirror write errors must not abort recordPitfall after primary succeeds
// =============================================================================
test('AUD-187: recordPitfall succeeds and commits primary ledger even when shared mirror cache dir fails', () => {
  const prevCache = process.env.TUNNEL_CACHE_DIR;
  const ws = makeTempDir('amr-w06-187-ws-');
  const tmpHolder = makeTempDir('amr-w06-187-badcache-');
  // Point TUNNEL_CACHE_DIR to a regular file so ensureCacheDir / mirror atomic write fails with EEXIST/ENOTDIR
  const blockingFile = path.join(tmpHolder, 'not-a-dir');
  fs.writeFileSync(blockingFile, 'blocker', 'utf8');
  process.env.TUNNEL_CACHE_DIR = blockingFile;
  try {
    const rec = recordPitfall({
      type: 'syntax_abort',
      fileName: 'broken.mjs',
      summary: 'SyntaxError: Unexpected token }',
      workspaceRoot: ws,
    });
    assert.ok(rec.id && rec.id.startsWith('pf_'));
    const primaryFile = path.join(ws, '.agents', 'pitfalls-ledger.json');
    assert.equal(fs.existsSync(primaryFile), true);
    const items = JSON.parse(fs.readFileSync(primaryFile, 'utf8'));
    assert.equal(items.length, 1);
    assert.match(items[0].rule, /broken\.mjs/);
  } finally {
    if (prevCache === undefined) delete process.env.TUNNEL_CACHE_DIR;
    else process.env.TUNNEL_CACHE_DIR = prevCache;
  }
});

// =============================================================================
// AUD-185: Cleared empty primary [] must not resurrect pitfalls from mirror
// =============================================================================
test('AUD-185: existing empty primary [] does not fall back to stale mirror and concurrent clearPitfalls is not resurrected', async () => {
  const prevCache = process.env.TUNNEL_CACHE_DIR;
  const cacheDir = makeTempDir('amr-w06-185-cache-');
  const ws = makeTempDir('amr-w06-185-ws-');
  process.env.TUNNEL_CACHE_DIR = cacheDir;
  try {
    // Part 1: If primaryPath exists as [], listPitfalls and next recordPitfall must NOT resurrect stale mirror entries
    recordPitfall({
      type: 'syntax_error',
      fileName: 'stale.mjs',
      summary: 'Old stale pitfall E1',
      workspaceRoot: ws,
    });
    const primaryFile = path.join(ws, '.agents', 'pitfalls-ledger.json');
    const mirrorFile = path.join(cacheDir, 'pitfalls-ledger.json');
    assert.equal(fs.existsSync(primaryFile), true);
    assert.equal(fs.existsSync(mirrorFile), true);

    // Simulate primary cleared to [] while mirror still holds stale E1
    fs.writeFileSync(primaryFile, '[]', 'utf8');
    assert.deepEqual(listPitfalls(15, ws), [], 'listPitfalls must treat existing [] primary as authoritative');

    recordPitfall({
      type: 'syntax_error',
      fileName: 'fresh.mjs',
      summary: 'Fresh pitfall E2',
      workspaceRoot: ws,
    });
    const afterFresh = listPitfalls(15, ws);
    assert.equal(afterFresh.length, 1);
    assert.match(afterFresh[0].rule, /Fresh pitfall E2/);

    // Part 2: Deterministic concurrent race — Process B clears primary [] while Process A waits on mirror lock
    clearPitfalls(ws);
    const releaseMirrorLock = acquireExternalLockDir(mirrorFile);
    let childPromise;
    try {
      childPromise = runNodeScript(
        `import { recordPitfall } from ${JSON.stringify(PITFALL_MODULE_URL)};
         recordPitfall({ type: 'rollback', fileName: 'race.mjs', summary: 'Race pitfall E1', workspaceRoot: ${JSON.stringify(ws)} });`,
        { TUNNEL_CACHE_DIR: cacheDir }
      );

      // Wait until child has written E1 to primaryFile and is now blocked waiting on mirrorFile.lock
      const deadline = Date.now() + 4000;
      let sawPrimaryWritten = false;
      while (Date.now() < deadline) {
        try {
          const cur = JSON.parse(fs.readFileSync(primaryFile, 'utf8'));
          if (Array.isArray(cur) && cur.some((it) => it.rule?.includes('Race pitfall E1'))) {
            sawPrimaryWritten = true;
            break;
          }
        } catch {}
        await new Promise((r) => setTimeout(r, 20));
      }
      assert.equal(sawPrimaryWritten, true, 'child must commit E1 to primaryFile before mirror lock');

      // Concurrent Process B clears primary to [] before Process A enters mirror lock
      fs.writeFileSync(primaryFile, '[]', 'utf8');
    } finally {
      releaseMirrorLock();
    }

    const childRes = await childPromise;
    assert.equal(childRes.code, 0, `child failed: ${childRes.stderr}`);

    const mirrorAfter = JSON.parse(fs.readFileSync(mirrorFile, 'utf8'));
    assert.equal(
      mirrorAfter.some((it) => it?.rule?.includes('Race pitfall E1')),
      false,
      'mirror sync must not resurrect E1 when authoritative primary on disk is []'
    );
    assert.deepEqual(listPitfalls(15, ws), []);
  } finally {
    if (prevCache === undefined) delete process.env.TUNNEL_CACHE_DIR;
    else process.env.TUNNEL_CACHE_DIR = prevCache;
  }
});

// =============================================================================
// AUD-186: resolvePitfallsForFile cleans mirror despite TOCTOU preview & counts accurately
// =============================================================================
test('AUD-186: resolvePitfallsForFile cleans mirror even when preview missed mirror entry and counts mirror removals when primaryRemoved === 0', async () => {
  const prevCache = process.env.TUNNEL_CACHE_DIR;
  const cacheDir = makeTempDir('amr-w06-186-cache-');
  const ws = makeTempDir('amr-w06-186-ws-');
  process.env.TUNNEL_CACHE_DIR = cacheDir;
  try {
    // Seed E1 in primary + mirror, then wipe mirror to simulate in-flight recordPitfall before mirror sync
    recordPitfall({
      type: 'test_failure',
      fileName: 'target.mjs',
      summary: 'Test-Impact fail (target.mjs): AssertionError boom',
      workspaceRoot: ws,
    });
    const primaryFile = path.join(ws, '.agents', 'pitfalls-ledger.json');
    const mirrorFile = path.join(cacheDir, 'pitfalls-ledger.json');
    const seededEntries = JSON.parse(fs.readFileSync(primaryFile, 'utf8'));
    assert.equal(seededEntries.length, 1);

    // Case A: mirror starts empty at preview time -> parent writes E1 to mirror while child waits on primary lock
    fs.writeFileSync(mirrorFile, '[]', 'utf8');
    const readyMarkerA = path.join(ws, 'ready-a.flag');
    const releasePrimaryLockA = acquireExternalLockDir(primaryFile);
    let childA;
    try {
      childA = runNodeScript(
        `import fs from 'node:fs';
         import { resolvePitfallsForFile } from ${JSON.stringify(PITFALL_MODULE_URL)};
         fs.writeFileSync(${JSON.stringify(readyMarkerA)}, '1', 'utf8');
         const res = resolvePitfallsForFile({ fileName: 'target.mjs', workspaceRoot: ${JSON.stringify(ws)} });
         console.log(JSON.stringify(res));`,
        { TUNNEL_CACHE_DIR: cacheDir }
      );
      const deadlineA = Date.now() + 4000;
      while (!fs.existsSync(readyMarkerA) && Date.now() < deadlineA) {
        await new Promise((r) => setTimeout(r, 15));
      }
      assert.equal(fs.existsSync(readyMarkerA), true, 'childA must start before lock release');
      // Give childA enough time to complete the synchronous <1ms unlocked previews and block on primaryFile.lock
      await new Promise((r) => setTimeout(r, 80));
      // Simulate Process A finishing mirror sync AFTER Process B's unlocked preview saw hasMirrorMatch=false
      fs.writeFileSync(mirrorFile, JSON.stringify(seededEntries, null, 2), 'utf8');
    } finally {
      releasePrimaryLockA();
    }

    const resA = await childA;
    assert.equal(resA.code, 0, `childA failed: ${resA.stderr}`);
    assert.equal(JSON.parse(resA.stdout.trim()).removed, 1);
    const mirrorAfterA = JSON.parse(fs.readFileSync(mirrorFile, 'utf8'));
    assert.equal(mirrorAfterA.length, 0, 'E1 must not be stranded in mirror after resolvePitfallsForFile');
    assert.deepEqual(listPitfalls(15, ws), []);

    // Case B: primary preview matched, but primary is cleared concurrently before primary lock -> mirror still removes 1 and reports removed: 1
    fs.writeFileSync(primaryFile, JSON.stringify(seededEntries, null, 2), 'utf8');
    fs.writeFileSync(mirrorFile, JSON.stringify(seededEntries, null, 2), 'utf8');
    const readyMarkerB = path.join(ws, 'ready-b.flag');
    const releasePrimaryLockB = acquireExternalLockDir(primaryFile);
    let childB;
    try {
      childB = runNodeScript(
        `import fs from 'node:fs';
         import { resolvePitfallsForFile } from ${JSON.stringify(PITFALL_MODULE_URL)};
         fs.writeFileSync(${JSON.stringify(readyMarkerB)}, '1', 'utf8');
         const res = resolvePitfallsForFile({ fileName: 'target.mjs', workspaceRoot: ${JSON.stringify(ws)} });
         console.log(JSON.stringify(res));`,
        { TUNNEL_CACHE_DIR: cacheDir }
      );
      const deadlineB = Date.now() + 4000;
      while (!fs.existsSync(readyMarkerB) && Date.now() < deadlineB) {
        await new Promise((r) => setTimeout(r, 15));
      }
      assert.equal(fs.existsSync(readyMarkerB), true, 'childB must start before lock release');
      await new Promise((r) => setTimeout(r, 80));
      // Primary cleared concurrently so primaryRemoved will be 0 inside primary lock
      fs.writeFileSync(primaryFile, '[]', 'utf8');
    } finally {
      releasePrimaryLockB();
    }

    const resB = await childB;
    assert.equal(resB.code, 0, `childB failed: ${resB.stderr}`);
    assert.equal(
      JSON.parse(resB.stdout.trim()).removed,
      1,
      'removed must reflect mirror removal when primaryRemoved === 0'
    );
    const mirrorAfterB = JSON.parse(fs.readFileSync(mirrorFile, 'utf8'));
    assert.equal(mirrorAfterB.length, 0);
  } finally {
    if (prevCache === undefined) delete process.env.TUNNEL_CACHE_DIR;
    else process.env.TUNNEL_CACHE_DIR = prevCache;
  }
});
