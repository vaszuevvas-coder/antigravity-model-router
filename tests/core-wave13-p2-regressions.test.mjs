import { makeTempDir, registerSuiteLifecycle } from './helpers/router-test-env.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { RamMemoryEngine } from '../core/ram-memory-engine.mjs';
import { parseRunCliArgs } from '../core/ag-cli.mjs';
import { recordErrorFingerprint } from '../core/circuit-breaker.mjs';
import { recordModelOutcome } from '../core/bayesian-router.mjs';

registerSuiteLifecycle(test);

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const AG_CLI_PATH = path.join(ROOT_DIR, 'core', 'ag-cli.mjs');

function makeIsolatedEnv(baseDir, stateObj = {}) {
  const cacheDir = path.join(baseDir, '.tunnel-cache');
  const statePath = path.join(baseDir, '.isolated-router-state.json');
  fs.mkdirSync(cacheDir, { recursive: true });
  fs.writeFileSync(
    statePath,
    JSON.stringify({
      subscriptionTier: 'pro',
      gpuEnabled: false,
      gpuSemanticSearch: false,
      thinkingLimiter: true,
      uiLanguage: 'en',
      ...stateObj,
    }),
    'utf8'
  );
  return {
    cacheDir,
    statePath,
    env: {
      ...process.env,
      TUNNEL_CACHE_DIR: cacheDir,
      TUNNEL_TEST_ISOLATE_INSTALLED: '1',
      TUNNEL_TEST_STATE_PATH: statePath,
    },
  };
}

function runAgCli(cliArgs, { cwd, env, input = undefined, timeout = 20000 } = {}) {
  return spawnSync(process.execPath, [AG_CLI_PATH, ...cliArgs], {
    cwd,
    env,
    input,
    encoding: 'utf8',
    timeout,
    windowsHide: true,
  });
}

// ============================================================================
// core/ram/ram-context-packs.mjs — AUD-818, AUD-814, AUD-817
// ============================================================================

test('AUD-818: getContextPack normalizes null/malformed maxChars upfront before sub-budgets', () => {
  const repoDir = makeTempDir('amr-aud818-');
  const srcDir = path.join(repoDir, 'src');
  fs.mkdirSync(srcDir, { recursive: true });

  // Create a >160-line file plus multiple interconnected modules so explore phase runs
  // skeletonizeFile, getArchitectureClustersImpl, and getFastRepoMapImpl.
  const longLines = ['export function exploreClusterOrchestrator(input) {', '  const result = [];'];
  for (let i = 0; i < 60; i++) {
    longLines.push(`export function helperStage${i}(val) {`);
    longLines.push(`  const step${i} = Number(val || 0) + ${i};`);
    longLines.push(`  return step${i} * 2;`);
    longLines.push('}');
  }
  longLines.push('  return result;', '}');
  fs.writeFileSync(path.join(srcDir, 'orchestrator.mjs'), longLines.join('\n') + '\n', 'utf8');

  for (let i = 1; i <= 8; i++) {
    const modLines = [
      i > 1 ? `import { helperStage${i} } from './orchestrator.mjs';` : '',
      `export function moduleClusterNode${i}(arg) {`,
      `  return String(arg || '') + '_node_${i}';`,
      '}',
      `export function moduleClusterExtra${i}(x, y) {`,
      `  return (x || 0) + (y || 0) + ${i};`,
      '}',
    ].filter(Boolean);
    fs.writeFileSync(path.join(srcDir, `mod-${i}.mjs`), modLines.join('\n') + '\n', 'utf8');
  }

  const runPack = (maxChars) => {
    const ram = new RamMemoryEngine({ startWatcher: false, sqliteKnowledgeEnabled: false });
    try {
      const pack = ram.getContextPack(repoDir, 'overview exploreClusterOrchestrator moduleClusterNode', {
        maxChars,
        phase: 'explore',
      });
      const ws = ram.ensureWarm(repoDir);
      const cacheKeys = ws ? Array.from(ws.repoMapCache.keys()) : [];
      return { pack, cacheKeys };
    } finally {
      ram.close();
    }
  };

  const baseline = runPack(4800);
  const withNull = runPack(null);
  const withMalformed = runPack('4800px');
  const withZero = runPack(0);

  assert.equal(baseline.pack.ok, true);
  assert.equal(withNull.pack.ok, true);
  assert.equal(withMalformed.pack.ok, true);
  assert.equal(withZero.pack.ok, true);

  // Sub-budgets (RepoMap cache bucket key & full formatted pack) must match 4800 exactly,
  // NOT fall back to 12000-char RepoMap (rm:11904) or suppress architecture clusters.
  assert.deepEqual(withNull.cacheKeys, baseline.cacheKeys);
  assert.deepEqual(withMalformed.cacheKeys, baseline.cacheKeys);
  assert.deepEqual(withZero.cacheKeys, baseline.cacheKeys);
  assert.equal(
    withMalformed.cacheKeys.some((k) => /rm:(?:1[0-9]{4}|[2-9][0-9]{4})/.test(k)),
    false,
    `Expected normalized RepoMap budget key, got: ${JSON.stringify(withMalformed.cacheKeys)}`
  );
  assert.equal(withNull.pack.formatted, baseline.pack.formatted);
  assert.equal(withMalformed.pack.formatted, baseline.pack.formatted);
  assert.equal(withZero.pack.formatted, baseline.pack.formatted);
});

test('AUD-814: buildGroundedChatPack splits Russian compound queries on Cyrillic conjunctions without ASCII \\b failure', () => {
  const repoDir = makeTempDir('amr-aud814-');
  const srcDir = path.join(repoDir, 'src');
  fs.mkdirSync(srcDir, { recursive: true });

  fs.writeFileSync(
    path.join(srcDir, 'cache-engine.mjs'),
    [
      'export function warmupCacheEngine(bucketKey, policy) {',
      '  return `${bucketKey}:${policy}`;',
      '}',
      '',
    ].join('\n'),
    'utf8'
  );
  fs.writeFileSync(
    path.join(srcDir, 'search-fallback.mjs'),
    [
      'export function recoverSearchCrash(err) {',
      '  return `recovered:${String(err)}`;',
      '}',
      '',
    ].join('\n'),
    'utf8'
  );

  const ram = new RamMemoryEngine({ startWatcher: false, sqliteKnowledgeEnabled: false });
  try {
    // All 5 Russian compound conjunctions (plus uppercase Cyrillic) must split into 2 subqueries,
    // triggering 1 full lexRes search + 2 subLexLists searches (delta = 3 CSR lookups) and recalling both files.
    const conjunctions = ['и почему', 'и как', 'а также', 'а в частности', 'в частности', 'И ПОЧЕМУ'];
    for (const conj of conjunctions) {
      const beforeLookups = ram.sotaStats.csrLookups;
      const q = `как работает кеш warmupCacheEngine ${conj} падает поиск recoverSearchCrash`;
      const pack = ram.buildGroundedChatPack(repoDir, q, { maxFiles: 4 });
      const deltaLookups = ram.sotaStats.csrLookups - beforeLookups;
      assert.equal(pack.ok, true);
      assert.equal(
        deltaLookups,
        3,
        `Expected 1 full search + 2 decomposed sub-searches for "${conj}", got ${deltaLookups} lookups`
      );
      const files = pack.sources.map((s) => s.file);
      assert.ok(files.includes('src/cache-engine.mjs'), `Expected src/cache-engine.mjs for "${conj}"`);
      assert.ok(files.includes('src/search-fallback.mjs'), `Expected src/search-fallback.mjs for "${conj}"`);
    }

    // Cyrillic-aware boundary (?![\\p{L}\\p{N}_]) must NOT split inside longer Cyrillic words
    for (const nonConj of ['и почемучка', 'и какая']) {
      const beforeNonSplit = ram.sotaStats.csrLookups;
      const q = `как работает кеш warmupCacheEngine ${nonConj} падает поиск recoverSearchCrash`;
      const pack = ram.buildGroundedChatPack(repoDir, q, { maxFiles: 4 });
      const deltaNonSplit = ram.sotaStats.csrLookups - beforeNonSplit;
      assert.equal(pack.ok, true);
      assert.equal(
        deltaNonSplit,
        1,
        `Must not split inside Cyrillic word "${nonConj}" (expected 1 full search, got ${deltaNonSplit})`
      );
    }
  } finally {
    ram.close();
  }
});

test('AUD-817: focusFile promotion does not hoist MMR-rejected pool buckets ahead of selected other files', () => {
  const repoDir = makeTempDir('amr-aud817-');
  const srcDir = path.join(repoDir, 'src');
  fs.mkdirSync(srcDir, { recursive: true });

  // Build a large focusFile with 5 distinct 45-line sections (5 separate bucket40 candidates)
  // that all mention `dispatchKernelFlow`.
  const serverBlocks = [];
  for (let b = 0; b < 5; b++) {
    serverBlocks.push(`export function serverDispatchRoute${b}(req, engine) {`);
    serverBlocks.push(`  const routeTag = 'dispatchKernelFlow_route_${b}';`);
    serverBlocks.push(`  return engine.dispatchKernelFlow(req, routeTag);`);
    for (let pad = 0; pad < 42; pad++) {
      serverBlocks.push(`  // padding line ${b}_${pad} for bucket separation`);
    }
    serverBlocks.push('}');
  }
  fs.writeFileSync(path.join(srcDir, 'server.mjs'), serverBlocks.join('\n') + '\n', 'utf8');

  fs.writeFileSync(
    path.join(srcDir, 'engine.mjs'),
    [
      'export function dispatchKernelFlow(req, tag) {',
      '  return { ok: true, req, tag };',
      '}',
      '',
    ].join('\n'),
    'utf8'
  );

  const ram = new RamMemoryEngine({ startWatcher: false, sqliteKnowledgeEnabled: false });
  try {
    const pack = ram.buildGroundedChatPack(
      repoDir,
      'How does src/server.mjs call src/engine.mjs dispatchKernelFlow?',
      {
        focusFile: 'src/server.mjs',
        maxFiles: 4,
      }
    );
    assert.equal(pack.ok, true);
    assert.ok(pack.sources.length >= 2, `Expected at least 2 sources, got ${pack.sources.length}`);
    assert.equal(pack.sources[0].file, 'src/server.mjs', 'focusFile must appear first');
    assert.ok(
      pack.sources.some((s) => s.file === 'src/engine.mjs'),
      `Explicitly named src/engine.mjs must not be evicted by MMR-rejected src/server.mjs buckets; sources=${JSON.stringify(pack.sources.map((s) => `${s.file}:L${s.startLine}-${s.endLine}`))}`
    );
  } finally {
    ram.close();
  }
});

// ============================================================================
// core/ag-cli.mjs — AUD-918, AUD-917, AUD-913, AUD-914, AUD-915, AUD-919, AUD-916
// ============================================================================

test('AUD-918: ag-cli repomap validates maxChars and never disables the cap with NaN', () => {
  const repoDir = makeTempDir('amr-aud918-');
  const srcDir = path.join(repoDir, 'src');
  fs.mkdirSync(srcDir, { recursive: true });
  // Create enough symbols so full RepoMap exceeds 4000 chars and triggers capping
  for (let i = 0; i < 20; i++) {
    const funcs = Array.from({ length: 12 }, (_, j) =>
      `export function computeServiceOperation_${i}_${j}(alphaParam, betaParam) { return alphaParam + betaParam + ${j}; }`
    ).join('\n');
    fs.writeFileSync(path.join(srcDir, `service-${i}.mjs`), funcs + '\n', 'utf8');
  }
  const { env } = makeIsolatedEnv(repoDir);

  for (const badArg of ['--toon', 'notanumber', '0', '-250']) {
    const res = runAgCli(['repomap', repoDir, badArg], { cwd: repoDir, env });
    assert.equal(res.status, 0, `repomap ${badArg} failed: ${res.stderr}`);
    assert.doesNotMatch(res.stdout, /capped at NaN chars/i);
    assert.match(res.stdout, /RepoMap capped at 4000 chars/);
    assert.ok(res.stdout.length <= 4400, `Expected capped output for ${badArg}, got length ${res.stdout.length}`);
  }
});

test('AUD-917: ag-cli slice prints errors to stderr with exit 1 and validates focusLine', () => {
  const repoDir = makeTempDir('amr-aud917-');
  const { env } = makeIsolatedEnv(repoDir);
  const validFile = path.join(repoDir, 'calc.mjs');
  fs.writeFileSync(
    validFile,
    'export function run(x) {\n  let total = x + 1;\n  total += 2;\n  return total;\n}\n',
    'utf8'
  );

  // Missing file must write error to stderr and exit 1 (not stdout + exit 0)
  const missingFile = path.join(repoDir, 'nonexistent-target.mjs');
  const missRes = runAgCli(['slice', missingFile, 'foo'], { cwd: repoDir, env });
  assert.equal(missRes.status, 1, `Expected exit 1 on missing file, got ${missRes.status}; stdout=${missRes.stdout}`);
  assert.equal(missRes.stdout.trim(), '', 'Error must not be printed to stdout');
  assert.match(missRes.stderr, /File not found/i);

  // Non-numeric focusLine must fall back safely to 0 without forwarding NaN
  const nanFocusRes = runAgCli(['slice', validFile, 'total', 'not-a-line'], { cwd: repoDir, env });
  assert.equal(nanFocusRes.status, 0, nanFocusRes.stderr || nanFocusRes.stdout);
  assert.match(nanFocusRes.stdout, /total/);
});

test('AUD-913: ag-cli patch and patch-symbol do not poison rollback checkpoints on aborted edits, and patch-symbol records handoff', () => {
  const repoDir = makeTempDir('amr-aud913-');
  const { cacheDir, env } = makeIsolatedEnv(repoDir);
  fs.writeFileSync(path.join(repoDir, 'package.json'), JSON.stringify({ name: 'aud913', type: 'module' }), 'utf8');

  // --- Part A: patch ---
  const targetA = path.join(repoDir, 'a.mjs');
  fs.writeFileSync(targetA, 'export const version = 1;\n', 'utf8');

  const patch1 = '<<<<<<< SEARCH\nexport const version = 1;\n=======\nexport const version = 2;\n>>>>>>> REPLACE\n';
  const r1 = runAgCli(['patch', targetA, '-'], { cwd: repoDir, env, input: patch1 });
  assert.equal(r1.status, 0, r1.stderr || r1.stdout);
  assert.match(fs.readFileSync(targetA, 'utf8'), /version = 2/);

  // Aborted edit #2: unmatched SEARCH block
  const badPatchMatch = '<<<<<<< SEARCH\nexport const nonexistent = 999;\n=======\nexport const nonexistent = 0;\n>>>>>>> REPLACE\n';
  const r2 = runAgCli(['patch', targetA, '-'], { cwd: repoDir, env, input: badPatchMatch });
  assert.equal(r2.status, 1);

  // Aborted edit #3: syntax error before write
  const badPatchSyntax = '<<<<<<< SEARCH\nexport const version = 2;\n=======\nexport const version = ;\n>>>>>>> REPLACE\n';
  const r3 = runAgCli(['patch', targetA, '-'], { cwd: repoDir, env, input: badPatchSyntax });
  assert.equal(r3.status, 1);

  // Aborted edit #4: nonexistent file must not leave phantom existed:false checkpoint
  const missingTarget = path.join(repoDir, 'ghost.mjs');
  const r4 = runAgCli(['patch', missingTarget, '-'], { cwd: repoDir, env, input: patch1 });
  assert.equal(r4.status, 1);

  // Checkpoint list must contain ONLY the valid checkpoint from edit #1
  const listA = runAgCli(['rollback', 'list'], { cwd: repoDir, env });
  assert.equal(listA.status, 0, listA.stderr);
  const cpsA = JSON.parse(listA.stdout);
  assert.equal(cpsA.length, 1, `Expected exactly 1 checkpoint after 1 ok + 3 aborted patches, got ${cpsA.length}`);
  assert.equal(cpsA[0].existed, true);

  // Rollback latest must revert edit #1 back to version = 1
  const rbA = runAgCli(['rollback', 'latest'], { cwd: repoDir, env });
  assert.equal(rbA.status, 0, rbA.stderr || rbA.stdout);
  assert.match(fs.readFileSync(targetA, 'utf8'), /version = 1/);

  // --- Part B: patch-symbol ---
  const targetB = path.join(repoDir, 'b.mjs');
  fs.writeFileSync(targetB, 'export function computeVal() {\n  return 10;\n}\n', 'utf8');

  const symOk = runAgCli(['patch-symbol', targetB, 'computeVal', '-'], {
    cwd: repoDir,
    env,
    input: 'export function computeVal() {\n  return 20;\n}\n',
  });
  assert.equal(symOk.status, 0, symOk.stderr || symOk.stdout);
  assert.match(fs.readFileSync(targetB, 'utf8'), /return 20;/);

  // Verify patch-symbol recorded handoff action (parity with patch)
  const handoffOut = runAgCli(['handoff', repoDir], { cwd: repoDir, env });
  assert.equal(handoffOut.status, 0, handoffOut.stderr);
  assert.match(handoffOut.stdout, /b\.mjs/);

  // Aborted patch-symbol #2: missing symbol
  const symMiss = runAgCli(['patch-symbol', targetB, 'unknownFn', '-'], {
    cwd: repoDir,
    env,
    input: 'export function unknownFn() { return 0; }\n',
  });
  assert.equal(symMiss.status, 1);

  // Aborted patch-symbol #3: invalid syntax error
  const symSyntax = runAgCli(['patch-symbol', targetB, 'computeVal', '-'], {
    cwd: repoDir,
    env,
    input: 'export function computeVal() { return ((( ; }\n',
  });
  assert.equal(symSyntax.status, 1);

  // Aborted patch-symbol #4: nonexistent file
  const symGhost = runAgCli(['patch-symbol', path.join(repoDir, 'ghost-sym.mjs'), 'computeVal', '-'], {
    cwd: repoDir,
    env,
    input: 'export function computeVal() { return 1; }\n',
  });
  assert.equal(symGhost.status, 1);

  // Rollback latest must revert patch-symbol edit #1 back to return 10;
  const rbB = runAgCli(['rollback', 'latest'], { cwd: repoDir, env });
  assert.equal(rbB.status, 0, rbB.stderr || rbB.stdout);
  assert.match(fs.readFileSync(targetB, 'utf8'), /return 10;/);
  assert.ok(fs.existsSync(cacheDir));
});

test('AUD-914: ag-cli run preserves child --timeout/--no-gpu/--gpu args, supports --, and keeps legacy trailing flags for quoted commands', () => {
  // Pure unit checks for parseRunCliArgs
  assert.deepEqual(parseRunCliArgs(['npx', 'vitest', '--timeout', '5000']), {
    noGpu: false,
    timeoutMs: 120_000,
    cmdTokens: ['npx', 'vitest', '--timeout', '5000'],
  });
  assert.deepEqual(parseRunCliArgs(['pytest', '--timeout=30']), {
    noGpu: false,
    timeoutMs: 120_000,
    cmdTokens: ['pytest', '--timeout=30'],
  });
  assert.deepEqual(parseRunCliArgs(['mytool', '--no-gpu']), {
    noGpu: false,
    timeoutMs: 120_000,
    cmdTokens: ['mytool', '--no-gpu'],
  });
  assert.deepEqual(parseRunCliArgs(['--no-gpu', '--timeout', '4000', 'mytool', '--no-gpu', '--timeout=30']), {
    noGpu: true,
    timeoutMs: 4000,
    cmdTokens: ['mytool', '--no-gpu', '--timeout=30'],
  });
  assert.deepEqual(parseRunCliArgs(['--no-gpu', '--', 'mytool', '--gpu', '--timeout', '999']), {
    noGpu: true,
    timeoutMs: 120_000,
    cmdTokens: ['mytool', '--gpu', '--timeout', '999'],
  });
  assert.deepEqual(parseRunCliArgs(['npm test', '--no-gpu', '--timeout', '5000'], { fileExistsFn: () => false }), {
    noGpu: true,
    timeoutMs: 5000,
    cmdTokens: ['npm test'],
  });
  // Spaced executable path followed by --no-gpu must NOT strip --no-gpu
  assert.deepEqual(
    parseRunCliArgs(['C:\\Program Files\\tool\\app.exe', '--no-gpu'], { fileExistsFn: () => true }),
    {
      noGpu: false,
      timeoutMs: 120_000,
      cmdTokens: ['C:\\Program Files\\tool\\app.exe', '--no-gpu'],
    }
  );

  // E2E check: child command receives --timeout 5000 --timeout=30 --no-gpu --gpu intact
  const tmpDir = makeTempDir('amr-aud914-');
  const { env } = makeIsolatedEnv(tmpDir);
  const childRes = runAgCli(
    [
      'run',
      '--no-gpu',
      '--',
      process.execPath,
      '-e',
      'console.log(JSON.stringify(process.argv.slice(1)))',
      '--',
      '--timeout',
      '5000',
      '--timeout=30',
      '--no-gpu',
      '--gpu',
    ],
    { cwd: tmpDir, env }
  );
  assert.equal(childRes.status, 0, childRes.stderr || childRes.stdout);
  assert.match(childRes.stdout, /\["--timeout","5000","--timeout=30","--no-gpu","--gpu"\]/);

  // E2E check without `--`: multi-token child flags are still preserved after command starts
  const childNoSepRes = runAgCli(
    [
      'run',
      '--no-gpu',
      process.execPath,
      '-e',
      'console.log(JSON.stringify(process.argv.slice(1)))',
      '--',
      '--timeout',
      '5000',
      '--no-gpu',
    ],
    { cwd: tmpDir, env }
  );
  assert.equal(childNoSepRes.status, 0, childNoSepRes.stderr || childNoSepRes.stdout);
  assert.match(childNoSepRes.stdout, /\["--timeout","5000","--no-gpu"\]/);

  // Legacy quoted single-string form with trailing --no-gpu --timeout=5000 still works
  const legacyRes = runAgCli(
    ['run', 'node -e "console.log(\'LEGACY_RUN_OK\')"', '--no-gpu', '--timeout=5000'],
    { cwd: tmpDir, env }
  );
  assert.equal(legacyRes.status, 0, legacyRes.stderr || legacyRes.stdout);
  assert.match(legacyRes.stdout, /LEGACY_RUN_OK/);
});

test('AUD-915: ag-cli gpu subcommands disable fs.watch, snapshot ws.files, run finally ram.close(), and exit 1 on warm failure', () => {
  const tmpDir = makeTempDir('amr-aud915-');
  const { env } = makeIsolatedEnv(tmpDir, { gpuEnabled: false, gpuSemanticSearch: false });
  fs.writeFileSync(path.join(tmpDir, 'mod.mjs'), 'export const ping = 1;\n', 'utf8');

  // gpu warm with gpuEnabled:false returns { ok: false } and must exit 1 (not 0)
  const warmFail = runAgCli(['gpu', 'warm', tmpDir], { cwd: tmpDir, env });
  assert.equal(warmFail.status, 1, `Expected exit 1 when gpu warm fails, got ${warmFail.status}\nSTDOUT:\n${warmFail.stdout}`);
  const parsedWarm = JSON.parse(warmFail.stdout);
  assert.equal(parsedWarm.ok, false);

  // Invalid workspace path must exit 1 cleanly across warm, search, chat
  const missingDir = path.join(tmpDir, 'does-not-exist-ws');
  for (const subArgs of [
    ['gpu', 'warm', missingDir],
    ['gpu', 'search', 'ping', missingDir],
    ['gpu', 'chat', 'ping', missingDir],
  ]) {
    const r = runAgCli(subArgs, { cwd: tmpDir, env });
    assert.equal(r.status, 1, `Expected exit 1 for ${subArgs.join(' ')}, got ${r.status}`);
    assert.match(r.stderr, /Invalid workspace/i);
  }

  // Verify structural guarantees in core/ag-cli.mjs for gpu warm/search/chat
  const src = fs.readFileSync(AG_CLI_PATH, 'utf8');
  const gpuBlockStart = src.indexOf("if (cmd === 'gpu')");
  const gpuBlockEnd = src.indexOf("if (cmd === 'watch')", gpuBlockStart);
  assert.ok(gpuBlockStart !== -1 && gpuBlockEnd > gpuBlockStart);
  const gpuBlock = src.slice(gpuBlockStart, gpuBlockEnd);

  assert.doesNotMatch(gpuBlock, /new RamMemoryEngine\(\s*\)/, 'One-shot gpu subcommands must pass { startWatcher: false }');
  const watcherOffMatches = gpuBlock.match(/new RamMemoryEngine\(\{\s*startWatcher:\s*false\s*\}\)/g) || [];
  assert.equal(watcherOffMatches.length, 3, 'warm, search, and chat must all disable startWatcher');
  assert.doesNotMatch(gpuBlock, /indexWorkspaceVectors\(ws\.absRoot,\s*ws\.files\b/, 'Must snapshot new Map(ws.files) before async indexing');
  const tryFinallyBlocks = gpuBlock.match(/try\s*\{[\s\S]*?\}\s*finally\s*\{\s*ram\.close\(\);/g) || [];
  assert.equal(tryFinallyBlocks.length, 3);
  for (const blk of tryFinallyBlocks) {
    assert.doesNotMatch(blk, /process\.exit\(/, 'Must use process.exitCode = 1; return; inside try/finally so ram.close() runs');
  }
});

test('AUD-919: ag-cli watch preserves empty-string arguments in multi-token mode without shifting flags', () => {
  const tmpDir = makeTempDir('amr-aud919-');
  const { env } = makeIsolatedEnv(tmpDir);

  const res = runAgCli(
    [
      'watch',
      process.execPath,
      '-e',
      'console.log(JSON.stringify(process.argv.slice(1)))',
      '--',
      '--prefix',
      '',
      'target.js',
    ],
    { cwd: tmpDir, env }
  );
  assert.equal(res.status, 0, res.stderr || res.stdout);
  assert.deepEqual(JSON.parse(res.stdout.trim()), ['--prefix', '', 'target.js']);

  // Empty binary token or whitespace-only single command must still exit 1 with Usage
  for (const badArgs of [['watch', '   '], ['watch', '', 'target.js']]) {
    const bad = runAgCli(badArgs, { cwd: tmpDir, env });
    assert.equal(bad.status, 1);
    assert.match(bad.stderr, /Usage:/);
  }
});

test('AUD-916: ag-cli status scopes circuit breaker and Bayesian summary to [dir] and reports WARNING accurately', () => {
  const baseDir = makeTempDir('amr-aud916-');
  const cleanRepo = path.join(baseDir, 'clean-repo');
  const warnRepo = path.join(baseDir, 'warn-repo');
  const dirtyRepo = path.join(baseDir, 'dirty-repo');
  fs.mkdirSync(cleanRepo, { recursive: true });
  fs.mkdirSync(warnRepo, { recursive: true });
  fs.mkdirSync(dirtyRepo, { recursive: true });

  const { cacheDir, statePath, env } = makeIsolatedEnv(baseDir);

  const prevCache = process.env.TUNNEL_CACHE_DIR;
  const prevState = process.env.TUNNEL_TEST_STATE_PATH;
  const prevIsolate = process.env.TUNNEL_TEST_ISOLATE_INSTALLED;
  process.env.TUNNEL_CACHE_DIR = cacheDir;
  process.env.TUNNEL_TEST_STATE_PATH = statePath;
  process.env.TUNNEL_TEST_ISOLATE_INSTALLED = '1';
  try {
    // Trip circuit breaker in dirtyRepo (3 repeats -> TRIPPED) + record Bayesian domain outcome
    for (let i = 0; i < 3; i++) {
      recordErrorFingerprint({
        source: 'test',
        errorText: 'TypeError: dirty repo boom',
        workspaceRoot: dirtyRepo,
      });
    }
    recordModelOutcome({
      domain: 'algo_refactor',
      workspaceRoot: dirtyRepo,
      success: true,
    });

    // Trigger WARNING state in warnRepo (2 repeats -> WARNING)
    for (let i = 0; i < 2; i++) {
      recordErrorFingerprint({
        source: 'test',
        errorText: 'ReferenceError: warn repo retry',
        workspaceRoot: warnRepo,
      });
    }
  } finally {
    if (prevCache === undefined) delete process.env.TUNNEL_CACHE_DIR;
    else process.env.TUNNEL_CACHE_DIR = prevCache;
    if (prevState === undefined) delete process.env.TUNNEL_TEST_STATE_PATH;
    else process.env.TUNNEL_TEST_STATE_PATH = prevState;
    if (prevIsolate === undefined) delete process.env.TUNNEL_TEST_ISOLATE_INSTALLED;
    else process.env.TUNNEL_TEST_ISOLATE_INSTALLED = prevIsolate;
  }

  // 1. cleanRepo must report OK (not TRIPPED from dirtyRepo)
  const cleanOut = runAgCli(['status', cleanRepo], { cwd: baseDir, env });
  assert.equal(cleanOut.status, 0, cleanOut.stderr || cleanOut.stdout);
  assert.match(cleanOut.stdout, /\[Circuit Breaker\] Status: OK \| Repeat Count: 0/);
  assert.match(cleanOut.stdout, /\[Bayesian Domains\] Tracked domains: \d+/);

  // 2. warnRepo must report WARNING | Repeat Count: 2 (not masked as OK)
  const warnOut = runAgCli(['status', warnRepo], { cwd: baseDir, env });
  assert.equal(warnOut.status, 0, warnOut.stderr || warnOut.stdout);
  assert.match(warnOut.stdout, /\[Circuit Breaker\] Status: WARNING \| Repeat Count: 2/);

  // 3. dirtyRepo must report TRIPPED | Repeat Count: 3
  const dirtyOut = runAgCli(['status', dirtyRepo], { cwd: baseDir, env });
  assert.equal(dirtyOut.status, 0, dirtyOut.stderr || dirtyOut.stdout);
  assert.match(dirtyOut.stdout, /\[Circuit Breaker\] Status: TRIPPED \| Repeat Count: 3/);

  // 4. Verify status wires dir + subscriptionTier into getBayesianSummary & getCircuitState
  const src = fs.readFileSync(AG_CLI_PATH, 'utf8');
  assert.match(src, /getBayesianSummary\(dir,\s*\{\s*subscriptionTier:\s*cliState\?\.subscriptionTier\s*\}\)/);
  assert.match(src, /getCircuitState\(\{\s*workspaceRoot:\s*dir\s*\}\)/);
});
