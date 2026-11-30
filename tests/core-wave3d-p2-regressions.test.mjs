import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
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
  assert.doesNotMatch(skimmed.formatted, /\/\* \.\.\. \[lines .* folded[\s\S]*\belse\b/);
});
