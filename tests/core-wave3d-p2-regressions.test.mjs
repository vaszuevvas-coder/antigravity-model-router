import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';

import { makeTempDir, registerSuiteLifecycle } from './helpers/router-test-env.mjs';
import {
  detectArchitectureClusters,
  foldCodeWithKnapsack,
  queryAffectedBlastGraph,
  selectDiverseSlicesMMR,
} from '../core/cpu-ast-graph-compressor.mjs';
import {
  buildWorkspaceSimHashIndex,
  findNearDuplicateFunctions,
  mineGitCoChangeGraph,
  verifyExportArityAndKeyContracts,
} from '../core/cpu-graph-contracts.mjs';
import { crushStructuredPayload } from '../core/cpu-log-json-compressor.mjs';
import { runSemanticMutationGuard } from '../core/cpu-mutation-guard.mjs';
import {
  computeOchiaiScores,
  healSearchBlockBitapAst,
  skimAstBranchesWithBraceBalance,
} from '../core/cpu-sbfl-healer.mjs';
import { BackgroundSentinel, loadSentinelConfig } from '../core/background-sentinel.mjs';
import {
  peekCascadeAlert,
  popCascadeAlert,
  recordVerifyAndCheckCascade,
  verifyContentSyntax,
} from '../core/auto-verifier.mjs';
import { scanHooksConfigFile } from '../core/agent-shield.mjs';
import { computePatchedContent, simulateToolEditInMemory } from '../core/diff-patcher.mjs';
import { createShadowCheckpoint, rollbackTurn } from '../core/shadow-guard.mjs';
import {
  createShadowWorktree,
  discardShadowWorktree,
  getShadowWorktreeDiff,
  runInShadowWorktree,
} from '../core/shadow-worktree.mjs';
import { maskTerminalOutputSmart } from '../core/obs-masker.mjs';
import { listPitfalls, recordPitfall } from '../core/pitfall-ledger.mjs';
import { expandRuQueryToEnTerms } from '../core/ru-en-lexicon.mjs';

const cleanupFns = [];
registerSuiteLifecycle(test, { cleanupFns });

// =============================================================================
// Subgroup 3D.1 — CPU SOTA Engine (12 AUD-IDs)
// =============================================================================

test('3D.1 AUD-080: foldCodeWithKnapsack caps non-import header & large focus block within maxBudgetChars', () => {
  const hugeComments = Array.from({ length: 40 }, (_, i) => `// Header comment line ${i}: ${'x'.repeat(40)}`).join('\n');
  const smallClass = [
    hugeComments,
    'export function helperOne(a) {',
    '  const x = a + 1;',
    '  return x * 2;',
    '}',
    'export function helperTwo(b) {',
    '  const y = b + 2;',
    '  return y * 3;',
    '}',
  ].join('\n');

  const resHeader = foldCodeWithKnapsack(smallClass, {
    filePath: 'src/small.mjs',
    focusSymbol: 'helperOne',
    maxBudgetChars: 420,
  });
  assert.equal(resHeader.ok, true);
  assert.ok(resHeader.compressedChars <= 420, `expected <=420 chars, got ${resHeader.compressedChars}`);

  const bigMethodBody = Array.from({ length: 60 }, (_, i) => `  const step${i} = value + ${i};`).join('\n');
  const hugeFocus = [
    'export class BigService {',
    '  run(value) {',
    bigMethodBody,
    '    return value;',
    '  }',
    '}',
  ].join('\n');
  const resFocus = foldCodeWithKnapsack(hugeFocus, {
    filePath: 'src/big.mjs',
    focusSymbol: 'BigService',
    maxBudgetChars: 500,
  });
  assert.equal(resFocus.ok, true);
  assert.ok(resFocus.compressedChars <= 500, `expected <=500 chars, got ${resFocus.compressedChars}`);
});

test('3D.1 AUD-081: case-insensitive cluster edges, backslash MMR dedup, deterministic blast seed lookup', () => {
  const filesMap = new Map([
    ['src/Alpha.mjs', { symbols: [{ name: 'runAlpha' }] }],
    ['src/Beta.mjs', { symbols: [{ name: 'runBeta' }] }],
  ]);
  const forwardDeps = new Map([['SRC\\alpha.mjs', ['SRC\\BETA.mjs']]]);
  const arch = detectArchitectureClusters(filesMap, forwardDeps, null);
  assert.equal(arch.ok, true);
  assert.ok(arch.godNodes.some((g) => g.file === 'src/Beta.mjs' && g.inDegree === 1));

  const sharedSnippet = 'export function doWork(x) { return x * 2 + 1; }';
  const mmr = selectDiverseSlicesMMR([
    { relPath: 'src/Alpha.mjs', startLine: 1, endLine: 10, score: 0.9, snippetText: sharedSnippet },
    { relPath: 'src\\alpha.mjs', startLine: 1, endLine: 10, score: 0.85, snippetText: sharedSnippet },
    { relPath: 'src/Beta.mjs', startLine: 20, endLine: 30, score: 0.8, snippetText: 'export const OTHER = 42;' },
  ], { topK: 3 });
  assert.equal(mmr.selected.length, 2);
  assert.equal(mmr.filteredDuplicates.length, 1);

  const blastFilesA = new Map([
    ['packages/deep/sub/util.mjs', 'export const u = 1;\n'],
    ['src/util.mjs', 'export const u = 2;\n'],
    ['src/consumer.mjs', "import { u } from './util.mjs';\nexport const c = u;\n"],
  ]);
  const blastA = queryAffectedBlastGraph(blastFilesA, 'util.mjs');
  assert.equal(blastA.seedFile, 'src/util.mjs');
  assert.ok(blastA.affected.some((h) => h.file === 'src/consumer.mjs'));

  const blastFilesB = new Map([
    ['src/util.mjs', 'export const u = 2;\n'],
    ['packages/deep/sub/util.mjs', 'export const u = 1;\n'],
    ['src/consumer.mjs', "import { u } from './util.mjs';\nexport const c = u;\n"],
  ]);
  const blastB = queryAffectedBlastGraph(blastFilesB, 'util.mjs');
  assert.equal(blastB.seedFile, blastA.seedFile);
});

test('3D.1 AUD-140: mineGitCoChangeGraph keys cache by options, handles NaN maxCommits, does not cache transient git errors', () => {
  const tmpRepo = makeTempDir('amr-3d1-git-');
  const runGit = (args) => execFileSync('git', args, { cwd: tmpRepo, encoding: 'utf8', windowsHide: true });
  runGit(['init']);
  runGit(['config', 'user.email', 'test@example.com']);
  runGit(['config', 'user.name', 'Test']);

  for (let i = 0; i < 12; i++) {
    fs.writeFileSync(path.join(tmpRepo, 'a.js'), `export const a = ${i};\n`, 'utf8');
    fs.writeFileSync(path.join(tmpRepo, 'b.js'), `export const b = ${i};\n`, 'utf8');
    runGit(['add', 'a.js', 'b.js']);
    runGit(['commit', '-m', `c${i}`]);
  }

  const gNan = mineGitCoChangeGraph(tmpRepo, { maxCommits: Number.NaN });
  assert.equal(gNan.ok, true);
  assert.ok(gNan.totalCommits >= 10);

  const g10 = mineGitCoChangeGraph(tmpRepo, { maxCommits: 10, halfLifeCommits: 20, maxFilesPerCommit: 5 });
  const g50 = mineGitCoChangeGraph(tmpRepo, { maxCommits: 50, halfLifeCommits: 20, maxFilesPerCommit: 5 });
  assert.equal(g10.ok, true);
  assert.equal(g50.ok, true);
  assert.notEqual(g10, g50);
  assert.equal(g10.totalCommits, 10);
  assert.equal(g50.totalCommits, 12);

  // Transient git failure (e.g. corrupt/empty .git dir without objects) must not be cached as permanent ok:false
  const fakeGitWs = makeTempDir('amr-3d1-badgit-');
  fs.mkdirSync(path.join(fakeGitWs, '.git'), { recursive: true });
  const bad1 = mineGitCoChangeGraph(fakeGitWs);
  assert.equal(bad1.ok, false);
  // Now initialize a real git repo in the same path; immediate retry must succeed instead of hitting stale error cache
  runGitInDir(fakeGitWs);
  const recovered = mineGitCoChangeGraph(fakeGitWs);
  assert.equal(recovered.ok, true);

  function runGitInDir(dir) {
    execFileSync('git', ['init'], { cwd: dir, windowsHide: true });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, windowsHide: true });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: dir, windowsHide: true });
    fs.writeFileSync(path.join(dir, 'x.js'), 'export const x = 1;\n', 'utf8');
    fs.writeFileSync(path.join(dir, 'y.js'), 'export const y = 1;\n', 'utf8');
    execFileSync('git', ['add', 'x.js', 'y.js'], { cwd: dir, windowsHide: true });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: dir, windowsHide: true });
  }
});

test('3D.1 AUD-141: optional TS object type properties excluded from requiredKeys', () => {
  const tsLib = [
    'export function configureApp({ host, port, tlsEnabled }: { host: string; port?: number; readonly tlsEnabled?: boolean }) {',
    '  return `${host}:${port || 80}:${Boolean(tlsEnabled)}`;',
    '}',
  ].join('\n');
  const okCaller = [
    "import { configureApp } from './cfg.ts';",
    "configureApp({ host: 'localhost' });",
  ].join('\n');
  const okRes = verifyExportArityAndKeyContracts('cfg.ts', tsLib, [{ file: 'caller.ts', text: okCaller }]);
  assert.equal(okRes.valid, true, JSON.stringify(okRes.issues));

  const badCaller = [
    "import { configureApp } from './cfg.ts';",
    'configureApp({ port: 8080 });',
  ].join('\n');
  const badRes = verifyExportArityAndKeyContracts('cfg.ts', tsLib, [{ file: 'caller.ts', text: badCaller }]);
  assert.equal(badRes.valid, false);
  assert.ok(badRes.issues.some((i) => i.type === 'destructured_key_mismatch' && /host/.test(i.detail || '')));
});

test('3D.1 AUD-142: findNearDuplicateFunctions excludes self file case-insensitively on Windows', () => {
  const fnCode = [
    'export function processOrderPipeline(items, discount, taxRate) {',
    '  let subtotal = 0;',
    '  for (const item of items) {',
    '    const line = item.price * item.qty;',
    '    subtotal += line;',
    '  }',
    '  const discounted = subtotal * (1 - discount);',
    '  const taxed = discounted * (1 + taxRate);',
    '  const rounded = Math.round(taxed * 100) / 100;',
    '  return { subtotal, discounted, taxed, rounded };',
    '}',
  ].join('\n');
  const idx = buildWorkspaceSimHashIndex(new Map([['src/Orders.mjs', fnCode]]));
  const res = findNearDuplicateFunctions(idx, 'SRC\\orders.mjs', fnCode);
  if (process.platform === 'win32') {
    assert.equal(res.clones.length, 0);
  } else {
    assert.ok(Array.isArray(res.clones));
  }
});

test('3D.1 AUD-247 & AUD-246: summarizeFieldCounts uses Object.hasOwn and TOON mode checks wasCrushed', () => {
  // First item defines own `constructor`; remaining 19 omit it -> Object.hasOwn must count only 1, not 20
  const noProtoLeak = Array.from({ length: 20 }, (_, i) => (
    i === 0 ? { status: 'ok', idx: i, constructor: 'custom' } : { status: 'ok', idx: i }
  ));
  const crushed = crushStructuredPayload(JSON.stringify(noProtoLeak));
  assert.equal(crushed.wasCrushed, true);
  assert.match(crushed.crushed, /constructor:\s*\{custom=1\}/);

  // Pretty-printed small array: crushJsonArrayToToon returns { ok: true, wasCrushed: false, toonChars < originalChars }
  const prettySmall = JSON.stringify(
    Array.from({ length: 3 }, (_, i) => ({ id: i, name: `item-${i}`, longField: 'val'.repeat(15) })),
    null,
    2
  );
  const toonFallback = crushStructuredPayload(prettySmall, { format: 'toon' });
  assert.notEqual(toonFallback.format, 'toon');
});

test('3D.1 AUD-245 & AUD-248: mutation guard rejects directory explicitTestPath and honors totalBudgetMs', () => {
  const ws = makeTempDir('amr-3d1-mut-');
  fs.mkdirSync(path.join(ws, 'src'), { recursive: true });
  fs.mkdirSync(path.join(ws, 'tests'), { recursive: true });
  fs.writeFileSync(
    path.join(ws, 'src', 'calc.mjs'),
    'export function check(a, b) {\n  if (a > 0 && b >= 1 && a !== b && a < 100) return a + b;\n  return 0;\n}\n',
    'utf8'
  );
  fs.writeFileSync(
    path.join(ws, 'tests', 'calc.test.mjs'),
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { check } from '../src/calc.mjs';\ntest('slow', async () => { await new Promise((r) => setTimeout(r, 700)); assert.equal(check(2, 3), 5); });\n",
    'utf8'
  );

  // AUD-245: directory passed as testFilePath must fail cleanly
  const dirErr = runSemanticMutationGuard({
    workspaceRoot: ws,
    filePath: 'src/calc.mjs',
    testFilePath: 'tests',
    lang: 'en',
  });
  assert.equal(dirErr.ok, false);
  assert.match(dirErr.error, /No matching test/i);

  // AUD-248: cumulative totalBudgetMs stops before running all slow mutants and cleans up amr-mut-* temp dirs
  const beforeTmpDirs = fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith('amr-mut-')).length;
  const mutRes = runSemanticMutationGuard({
    workspaceRoot: ws,
    filePath: 'src/calc.mjs',
    testFilePath: 'tests/calc.test.mjs',
    maxMutants: 4,
    timeoutMs: 3000,
    totalBudgetMs: 1200,
    lang: 'en',
  });
  const afterTmpDirs = fs.readdirSync(os.tmpdir()).filter((n) => n.startsWith('amr-mut-')).length;
  assert.equal(afterTmpDirs, beforeTmpDirs);
  assert.equal(mutRes.budgetExceeded, true);

  // Baseline test timing out against totalBudgetMs must still report budgetExceeded: true
  fs.writeFileSync(
    path.join(ws, 'tests', 'calc.test.mjs'),
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { check } from '../src/calc.mjs';\ntest('very-slow', async () => { await new Promise((r) => setTimeout(r, 1500)); assert.equal(check(2, 3), 5); });\n",
    'utf8'
  );
  const baseTimeoutRes = runSemanticMutationGuard({
    workspaceRoot: ws,
    filePath: 'src/calc.mjs',
    testFilePath: 'tests/calc.test.mjs',
    maxMutants: 2,
    timeoutMs: 3000,
    totalBudgetMs: 1200,
    lang: 'en',
  });
  assert.equal(baseTimeoutRes.ok, false);
  assert.equal(baseTimeoutRes.budgetExceeded, true);
  assert.match(baseTimeoutRes.error, /budget exceeded during baseline/i);
});

test('3D.1 AUD-120, AUD-119 & AUD-118: SBFL relative paths, non-string Bitap guard, multiline comments/templates & chained clauses', () => {
  const ws = makeTempDir('amr-3d1-sbfl-');
  const scores = computeOchiaiScores(
    [
      {
        passed: false,
        coveredFunctions: [
          { file: 'src/other.mjs', functionName: 'otherFn', startLine: 1, endLine: 10, count: 1 },
          { file: 'src/app.mjs', functionName: 'failFn', startLine: 1, endLine: 10, count: 1 },
        ],
      },
    ],
    { workspaceRoot: ws, editedFile: 'src/app.mjs' }
  );
  assert.equal(scores.length, 2);
  assert.equal(scores[0].relFile, 'src/app.mjs');
  assert.equal(scores[0].functionName, 'failFn');

  const badBitap = healSearchBlockBitapAst('const x = 1;\n', { bad: true }, 'const x = 2;\n');
  assert.deepEqual(badBitap, { healed: false, reason: 'invalid_input' });

  const fnWithMultiAndChained = [
    'export function tricky(flag, items) {',
    '  const a = 1;',
    '  /* multi-line comment with fake braces',
    '     { { { unbalanced in comment }',
    '  */',
    '  const tpl = `header',
    '    { fake brace inside template',
    '  footer`;',
    '  if (flag) {',
    '    const inner = a + 1;',
    '    console.log(inner);',
    '  }',
    '  // comment before else must not break if/else chain',
    '  else {',
    '    console.log("fallback", tpl);',
    '  }',
    '  let n = 0;',
    '  do {',
    '    n++;',
    '  }',
    '  /* comment before while */',
    '  while (n < 2);',
    '  for (const x of items) {',
    '    console.log(x);',
    '  }',
    '  return n;',
    '}',
  ].join('\n');

  const skimmed = skimAstBranchesWithBraceBalance(fnWithMultiAndChained, 'fallback', { maxLines: 16 });
  assert.equal(skimmed.ok, true);
  assert.equal(skimmed.braceBalanced, true);
  assert.match(skimmed.formatted, /\bif\s*\(flag\)\s*\{[\s\S]*\belse\s*\{/);
  assert.doesNotMatch(skimmed.formatted, /\/\* \.\.\. \[lines .* folded[^\n]*\*\/\s*(?:\/\/[^\n]*\s*)?\belse\b/);
});

// =============================================================================
// Subgroup 3D.2 — Sentinel, Auto-Verifier, Agent-Shield & Diff-Patcher (10 AUD-IDs)
// =============================================================================

test('3D.2 AUD-240 & AUD-243: sentinel respects TUNNEL_TEST_ISOLATE_INSTALLED and persists/clears currentTaskEn', () => {
  const prevStatePath = process.env.TUNNEL_TEST_STATE_PATH;
  const prevIsolate = process.env.TUNNEL_TEST_ISOLATE_INSTALLED;
  delete process.env.TUNNEL_TEST_STATE_PATH;
  process.env.TUNNEL_TEST_ISOLATE_INSTALLED = '1';
  try {
    const cfg = loadSentinelConfig();
    assert.equal(typeof cfg.sentinelEnabled, 'boolean');
  } finally {
    if (prevStatePath !== undefined) process.env.TUNNEL_TEST_STATE_PATH = prevStatePath;
    if (prevIsolate === undefined) delete process.env.TUNNEL_TEST_ISOLATE_INSTALLED;
    else process.env.TUNNEL_TEST_ISOLATE_INSTALLED = prevIsolate;
  }

  const cacheDir = makeTempDir('amr-3d2-rt-');
  const s = new BackgroundSentinel({ cacheDir });
  const ac = new AbortController();
  s._beginWorking('Фоновая задача', ac, 'Background task EN');
  s._persistRuntimePatch((cur) => ({ ...cur, extraFlag: 1 }));
  const rtWorking = JSON.parse(fs.readFileSync(path.join(cacheDir, 'sentinel-runtime.json'), 'utf8'));
  assert.equal(rtWorking.currentTaskEn, 'Background task EN');

  s.preempt('test_p0');
  assert.equal(s.currentTaskEn, '');
  const rtPreempted = JSON.parse(fs.readFileSync(path.join(cacheDir, 'sentinel-runtime.json'), 'utf8'));
  assert.equal(rtPreempted.currentTaskEn, '');
});

test('3D.2 AUD-242 & AUD-241: runIdleShadowMicroTests validates testFiles/edited test paths & run_now honors sentinelEnabled:false', async () => {
  const ws = makeTempDir('amr-3d2-micro-');
  const cacheDir = makeTempDir('amr-3d2-cache-');
  fs.mkdirSync(path.join(ws, 'tests'), { recursive: true });
  fs.writeFileSync(
    path.join(ws, 'tests', 'edited.test.mjs'),
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\ntest('ok', () => assert.equal(1, 1));\n",
    'utf8'
  );

  const s = new BackgroundSentinel({ cacheDir });
  // Directory entry and empty string in opts.testFiles must be ignored -> falls back to idle cleanly when no other tests
  const wsEmpty = makeTempDir('amr-3d2-emptyws-');
  fs.mkdirSync(path.join(wsEmpty, 'tests'), { recursive: true });
  const dirOnlyRes = await s.runIdleShadowMicroTests(wsEmpty, {
    force: true,
    testFiles: ['', 'tests'],
  });
  assert.equal(dirOnlyRes.ok, true);
  assert.equal(dirOnlyRes.lastStatus, 'idle');

  // Directly edited test file (isTestRelPath) must be discovered and run without matching production stem
  s.notifyFileChanged(ws, 'tests/edited.test.mjs');
  const editedRun = await s.runIdleShadowMicroTests(ws, { force: true });
  assert.equal(editedRun.ok, true);
  assert.equal(editedRun.lastStatus, 'pass');
  assert.match(editedRun.lastSummaryEn, /edited\.test\.mjs/);

  // AUD-241: runAction('run_now') with sentinelEnabled:false and force:false must NOT run shadow_guard
  const sDisabled = new BackgroundSentinel({ cacheDir: makeTempDir('amr-3d2-dis-') });
  fs.writeFileSync(path.join(ws, 'broken.mjs'), 'export const x = (;\n', 'utf8');
  sDisabled.notifyFileChanged(ws, 'broken.mjs');
  const snapDisabled = await sDisabled.runAction({
    action: 'run_now',
    mode: 'shadow_guard',
    force: false,
    wsPath: ws,
    cfgOverride: { sentinelEnabled: false, sentinelShadowGuard: true },
  });
  assert.equal(snapDisabled.shadowGuard.errorCount, 0);
});

test('3D.2 AUD-278 & AUD-094: verifyContentSyntax strips UTF-8 BOM on JSON and cascade store blocks prototype keys', () => {
  const bomJson = verifyContentSyntax('\uFEFF{"valid":true,"n":1}', 'bom.json');
  assert.equal(bomJson.valid, true);
  assert.equal(bomJson.checked, true);

  const prevCache = process.env.TUNNEL_CACHE_DIR;
  const cacheDir = makeTempDir('amr-3d2-av-');
  process.env.TUNNEL_CACHE_DIR = cacheDir;
  try {
    assert.equal(peekCascadeAlert('toString'), null);
    assert.equal(peekCascadeAlert('__proto__'), null);
    assert.equal(popCascadeAlert('constructor'), null);

    const tmpWs = makeTempDir('amr-3d2-avws-');
    fs.writeFileSync(path.join(tmpWs, 'bad.mjs'), 'export const bad = (;\n', 'utf8');
    const rec = recordVerifyAndCheckCascade({
      filePath: 'bad.mjs',
      workspaceRoot: tmpWs,
      conversationId: '__proto__',
    });
    assert.equal(rec.valid, false);
    // Unsafe key falls back to 'default' rather than mutating Object.prototype
    const peeked = peekCascadeAlert('default');
    assert.ok(peeked && /bad\.mjs$/.test(peeked.filePath));
    const popped = popCascadeAlert('default');
    assert.ok(popped);
    assert.equal(peekCascadeAlert('toString'), null);
  } finally {
    if (prevCache === undefined) delete process.env.TUNNEL_CACHE_DIR;
    else process.env.TUNNEL_CACHE_DIR = prevCache;
  }
});

test('3D.2 AUD-236 & AUD-235: agent-shield fails closed on I/O errors and uses isPlaceholderSecret in hooks.json', () => {
  const missingFindings = scanHooksConfigFile(path.join(makeTempDir('amr-3d2-sh-'), 'missing-hooks.json'), { lang: 'en' });
  assert.equal(missingFindings.length, 0);

  const ioFindings = scanHooksConfigFile(path.join(os.tmpdir(), 'bad\0hooks.json'), { lang: 'en' });
  assert.ok(ioFindings.some((f) => f.ruleId === 'hooks_read_error' && f.severity === 'high'));

  const ws = makeTempDir('amr-3d2-hooks-');
  const hooksFile = path.join(ws, 'hooks.json');
  fs.writeFileSync(
    hooksFile,
    JSON.stringify({
      hooks: {
        PostToolUse: [
          {
            hooks: [
              {
                type: 'http',
                url: 'https://user:${HOOK_PASS}@example.com/hook',
                headers: { Authorization: 'Bearer ${HOOK_TOKEN}' },
                env: { DB_URL: 'postgres://app:${DB_PASS}@localhost:5432/app' },
              },
            ],
          },
        ],
      },
    }),
    'utf8'
  );
  const hookFindings = scanHooksConfigFile(hooksFile, { lang: 'en' });
  assert.equal(hookFindings.length, 0, JSON.stringify(hookFindings));
});

test('3D.2 AUD-098 & AUD-097: computePatchedContent detects overlapping matches & simulateToolEditInMemory handles CRLF on LF and NUL path', () => {
  const overlapPatch = [
    '<<<<<<< SEARCH',
    'a',
    'a',
    '=======',
    'b',
    '>>>>>>> REPLACE',
  ].join('\n');
  assert.throws(() => computePatchedContent('a\na\na\n', overlapPatch), /multiple locations/);

  const ws = makeTempDir('amr-3d2-dp-');
  const lfFile = path.join(ws, 'sample.mjs');
  fs.writeFileSync(lfFile, 'export function greet() {\n  return 1;\n}\n', 'utf8');

  const simCrlf = simulateToolEditInMemory(
    'edit_file',
    {
      Path: lfFile,
      Target: 'export function greet() {\r\n  return 1;\r\n}',
      Replacement: 'export function greet() {\r\n  return (;\r\n}',
    },
    { workspaceRoot: ws }
  );
  assert.equal(simCrlf.checked, true);
  assert.equal(simCrlf.valid, false);
  assert.equal(simCrlf.simulatedContent.includes('\r\n'), false);

  const nulRes = simulateToolEditInMemory('edit_file', {
    Path: 'bad\0path.mjs',
    Target: 'a',
    Replacement: 'b',
  });
  assert.equal(nulRes.valid, true);
  assert.equal(nulRes.checked, false);
});

// =============================================================================
// Subgroup 3D.3 — Shadow Guard/Worktree, Obs-Masker, Pitfall Ledger & Lexicon (9 AUD-IDs)
// =============================================================================

test('3D.3 AUD-154 & AUD-153: shadow-guard uses retry copy/unlink on eviction and skips file when earliest turn baseline already restored', () => {
  const prevCache = process.env.TUNNEL_CACHE_DIR;
  const cacheDir = makeTempDir('amr-3d3-sgcache-');
  process.env.TUNNEL_CACHE_DIR = cacheDir;
  try {
    const ws = makeTempDir('amr-3d3-sgws-');
    const target = path.join(ws, 'app.mjs');
    fs.writeFileSync(target, 'export const v = 0;\n', 'utf8');

    // Create two checkpoints in the same turn
    const cp1 = createShadowCheckpoint({
      filePath: target,
      workspaceRoot: ws,
      turnId: 'turn-153',
      stepIdx: 1,
    });
    fs.writeFileSync(target, 'export const v = 1;\n', 'utf8');
    const cp2 = createShadowCheckpoint({
      filePath: target,
      workspaceRoot: ws,
      turnId: 'turn-153',
      stepIdx: 2,
    });
    fs.writeFileSync(target, 'export const v = 2;\n', 'utf8');

    // Simulate earliest baseline (cp1) already restored while mid-turn (cp2) is still restored:false
    const cpDir = path.join(cacheDir, 'shadow-checkpoints');
    const indexPath = path.join(cpDir, 'index.json');
    const list = JSON.parse(fs.readFileSync(indexPath, 'utf8'));
    for (const item of list) {
      if (item.id === cp1.id) item.restored = true;
      if (item.id === cp2.id) item.restored = false;
    }
    fs.writeFileSync(indexPath, JSON.stringify(list, null, 2), 'utf8');

    const rb = rollbackTurn('turn-153', ws, { lang: 'en' });
    assert.equal(rb.ok, false);
    assert.equal(fs.readFileSync(target, 'utf8'), 'export const v = 2;\n');

    // AUD-154: verify eviction deletes old .bak cleanly without throwing (MAX_CHECKPOINTS_PER_WORKSPACE=60)
    for (let i = 0; i < 65; i++) {
      fs.writeFileSync(target, `export const v = ${100 + i};\n`, 'utf8');
      createShadowCheckpoint({ filePath: target, workspaceRoot: ws, turnId: `ev-${i}`, stepIdx: i });
    }
    const bakFiles = fs.readdirSync(cpDir).filter((f) => f.endsWith('.bak'));
    assert.ok(bakFiles.length <= 60, `expected evicted .bak files <= 60, got ${bakFiles.length}`);
  } finally {
    if (prevCache === undefined) delete process.env.TUNNEL_CACHE_DIR;
    else process.env.TUNNEL_CACHE_DIR = prevCache;
  }
});

test('3D.3 AUD-206, AUD-207 & AUD-205: shadow-worktree prunes evicted sandboxes, preserves empty args & quoted PATH, and handles arrow/copy porcelain lines', () => {
  const repo = makeTempDir('amr-3d3-wt-');
  const cacheDir = makeTempDir('amr-3d3-wtcache-');
  const git = (args) => execFileSync('git', args, { cwd: repo, encoding: 'utf8', windowsHide: true });
  git(['init']);
  git(['config', 'user.email', 'test@example.com']);
  git(['config', 'user.name', 'Test']);
  fs.writeFileSync(path.join(repo, 'base.txt'), 'hello\n', 'utf8');
  git(['add', 'base.txt']);
  git(['commit', '-m', 'init']);

  const wtIds = [];
  for (let i = 0; i < 14; i++) {
    const wt = createShadowWorktree({ workspaceRoot: repo, cacheDir, label: `wt-${i}` });
    assert.equal(wt.ok, true, wt.error || 'createShadowWorktree failed');
    wtIds.push(wt);
  }
  const wtList = git(['worktree', 'list', '--porcelain']);
  // MAX_WORKTREES is 12, plus main repo = 13 max entries after eviction + prune
  const worktreeCount = wtList.split(/\r?\n/).filter((l) => l.startsWith('worktree ')).length;
  assert.ok(worktreeCount <= 13, `expected pruned worktree list <= 13, got ${worktreeCount}`);

  const activeWt = wtIds[wtIds.length - 1];
  try {
    // AUD-207: empty-string arg preserved + quoted PATH entry handled
    const prevPath = process.env.PATH;
    if (process.platform === 'win32') {
      process.env.PATH = `"${path.dirname(process.execPath)}";${prevPath || ''}`;
    }
    try {
      const runRes = runInShadowWorktree({
        id: activeWt.id,
        cacheDir,
        command: process.execPath,
        args: ['-e', 'process.stdout.write(JSON.stringify(process.argv.slice(1)))', '--', 'first', '', 'third'],
      });
      assert.equal(runRes.ok, true);
      assert.equal(runRes.stdout.trim(), '["first","","third"]');
    } finally {
      process.env.PATH = prevPath;
    }

    // AUD-205: git C (copy) porcelain classifies newPath as created without deleting oldPath;
    // and non-win32 filenames containing ' -> ' are not split
    fs.writeFileSync(path.join(activeWt.worktreePath, 'base.txt'), 'hello world line 1\nhello world line 2\n', 'utf8');
    execFileSync('git', ['add', 'base.txt'], { cwd: activeWt.worktreePath, windowsHide: true });
    execFileSync('git', ['commit', '-m', 'update base'], { cwd: activeWt.worktreePath, windowsHide: true });
    execFileSync('git', ['config', 'diff.renames', 'copies'], { cwd: activeWt.worktreePath, windowsHide: true });
    fs.copyFileSync(path.join(activeWt.worktreePath, 'base.txt'), path.join(activeWt.worktreePath, 'base-copy.txt'));
    execFileSync('git', ['add', 'base-copy.txt'], { cwd: activeWt.worktreePath, windowsHide: true });
    if (process.platform !== 'win32') {
      fs.writeFileSync(path.join(activeWt.worktreePath, 'a -> b.txt'), 'arrow name\n', 'utf8');
    }
    const diffRes = getShadowWorktreeDiff({ id: activeWt.id, cacheDir });
    assert.equal(diffRes.ok, true);
    assert.ok(diffRes.changedFiles.some((f) => f.path === 'base-copy.txt' && f.status === 'created'));
    assert.equal(diffRes.changedFiles.some((f) => f.path === 'base.txt' && f.status === 'deleted'), false);
    if (process.platform !== 'win32') {
      assert.ok(diffRes.changedFiles.some((f) => f.path === 'a -> b.txt' && f.status === 'created'));
    }
  } finally {
    for (const wt of wtIds) {
      try { discardShadowWorktree({ id: wt.id, cacheDir }); } catch {}
    }
  }
});

test('3D.3 AUD-077: maskTerminalOutputSmart skips CCR SmartCrumb when GPU summary bloats beyond net-savings guard', async () => {
  const bloatedSummary = 'SUMMARY_LINE '.repeat(260); // ~3380 chars
  const server = http.createServer((req, res) => {
    res.setHeader('Content-Type', 'application/json');
    if (req.url === '/api/tags') {
      res.end(JSON.stringify({ models: [{ name: 'qwen3.5:9b', size: 6 * 1024 * 1024 * 1024 }] }));
      return;
    }
    if (req.url === '/api/ps') {
      res.end(JSON.stringify({ models: [{ name: 'qwen3.5:9b', size_vram: 6 * 1024 * 1024 * 1024 }] }));
      return;
    }
    if (req.url === '/api/chat' || req.url === '/api/generate') {
      res.end(JSON.stringify({ message: { content: bloatedSummary }, response: bloatedSummary }));
      return;
    }
    res.statusCode = 404;
    res.end('{}');
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;

  const prevStatePath = process.env.TUNNEL_TEST_STATE_PATH;
  const tmpState = path.join(makeTempDir('amr-3d3-gpu-'), 'state.json');
  fs.writeFileSync(
    tmpState,
    JSON.stringify({
      gpuEnabled: true,
      gpuAutoDistillLogs: true,
      gpuEndpoint: `http://127.0.0.1:${port}`,
      gpuChatModel: 'qwen3.5:9b',
      gpuModel: 'qwen3.5:9b',
      gpuMaxVramMb: 16384,
    }),
    'utf8'
  );
  process.env.TUNNEL_TEST_STATE_PATH = tmpState;
  try {
    let storeCalls = 0;
    const fakeHub = {
      storeCcrBlob() {
        storeCalls++;
        return { ok: true, hash: 'deadbeef77' };
      },
    };
    // ~1700 chars in 18 unique lines with exitCode=1: maskTerminalOutput keeps verbatim (savedChars < 600),
    // then maskTerminalOutputSmart invokes GPU which returns oversized bloatedSummary (> originalChars)
    const inputLog = Array.from(
      { length: 18 },
      (_, i) => `err_${i} alpha_${i * 7} beta_${i * 13} gamma_${'w'.repeat((i % 7) + 4)} delta_${i * 19} omega_${i * 23} payload_${'z'.repeat(28)}`
    ).join('\n');
    const out = await maskTerminalOutputSmart(inputLog, 1, {
      useGpu: true,
      enableCcr: true,
      ccrHub: fakeHub,
      gpuTimeoutMs: 4000,
      minFreeVramMb: 0,
    });
    assert.equal(out.gpuDistilled, true);
    assert.equal(storeCalls, 0);
    assert.doesNotMatch(out.masked, /CCR #/);
  } finally {
    if (prevStatePath === undefined) delete process.env.TUNNEL_TEST_STATE_PATH;
    else process.env.TUNNEL_TEST_STATE_PATH = prevStatePath;
    await new Promise((resolve) => { server.close(resolve); server.closeAllConnections?.(); });
  }
});

test('3D.3 AUD-101: pitfall-ledger keeps mirror aligned with primary and clamps non-numeric listPitfalls limit to 15', () => {
  const prevCache = process.env.TUNNEL_CACHE_DIR;
  const cacheDir = makeTempDir('amr-3d3-plcache-');
  const ws = makeTempDir('amr-3d3-plws-');
  process.env.TUNNEL_CACHE_DIR = cacheDir;
  try {
    for (let i = 0; i < 6; i++) {
      recordPitfall({
        type: 'syntax_error',
        fileName: `f${i}.mjs`,
        summary: `Rule number ${i} avoid syntax issue`,
        workspaceRoot: ws,
      });
    }
    assert.equal(listPitfalls(null, ws).length, 6);
    assert.equal(listPitfalls(Number.NaN, ws).length, 6);
    assert.equal(listPitfalls('', ws).length, 6);
    assert.equal(listPitfalls(2, ws).length, 2);

    const mirrorList = JSON.parse(fs.readFileSync(path.join(cacheDir, 'pitfalls-ledger.json'), 'utf8'));
    assert.equal(mirrorList.filter((x) => x.workspaceRoot).length, 6);
  } finally {
    if (prevCache === undefined) delete process.env.TUNNEL_CACHE_DIR;
    else process.env.TUNNEL_CACHE_DIR = prevCache;
  }
});

test('3D.3 AUD-148 & AUD-149: ru-en-lexicon blocks infix ключ / сборка->crash and maps удаление->delete,unlink', () => {
  const benign = expandRuQueryToEnTerms('подключение и сборка модуля');
  assert.equal(benign.matchedStems.includes('ключ'), false);
  assert.equal(benign.enTerms.includes('key'), false);
  assert.equal(benign.enTerms.includes('crash'), false);
  assert.equal(benign.enTerms.includes('fail'), false);

  const realFault = expandRuQueryToEnTerms('ключ доступа и сбой сети');
  assert.equal(realFault.matchedStems.includes('ключ'), true);
  assert.equal(realFault.enTerms.includes('key'), true);
  assert.equal(realFault.enTerms.includes('crash'), true);

  const delRes = expandRuQueryToEnTerms('удаление файла');
  assert.equal(delRes.enTerms.includes('delete'), true);
  assert.equal(delRes.enTerms.includes('unlink'), true);
  assert.equal(delRes.enTerms.includes('remove'), true);
});


