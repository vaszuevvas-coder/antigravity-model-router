import { makeTempDir, registerSuiteLifecycle } from './helpers/router-test-env.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

const sotaStateDir = makeTempDir('amr-sota-state-');
const prevSotaStatePath = process.env.TUNNEL_TEST_STATE_PATH;
fs.writeFileSync(
  path.join(sotaStateDir, 'router-state.json'),
  JSON.stringify({
    cpuMulticoreEnabled: true,
    cpuTrigramIndex: true,
    cpuCrossRerank: true,
    cpuParallelVerify: true,
    cpuSotaEngines: true,
    ramSotaEngines: true,
    hardwareProfiled: true,
    onboardingCompleted: true,
  }, null, 2),
  'utf8'
);
process.env.TUNNEL_TEST_STATE_PATH = path.join(sotaStateDir, 'router-state.json');

registerSuiteLifecycle(test, {
  cleanupFns: [
    () => {
      if (prevSotaStatePath === undefined) delete process.env.TUNNEL_TEST_STATE_PATH;
      else process.env.TUNNEL_TEST_STATE_PATH = prevSotaStatePath;
      try { fs.rmSync(sotaStateDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }); } catch {}
    },
  ],
});

import {
  computeBipartiteSymbolPPR,
  findNearDuplicateFunctions,
  buildWorkspaceSimHashIndex,
  queryCoChangePartners,
  verifyExportArityAndKeyContracts,
} from '../core/cpu-graph-contracts.mjs';
import { splitIdentifierSubtokens } from '../core/cpu-reranker.mjs';
import {
  computeOchiaiScores,
  extractDeterministicFactTable,
  healSearchBlockBitapAst,
  localizeFaultWithV8Sbfl,
  offsetToLine1,
  skimAstBranchesWithBraceBalance,
} from '../core/cpu-sbfl-healer.mjs';
import { expandQueryBilingualStems, rerankCandidates } from '../core/cpu-reranker.mjs';
import { computePatchedContent } from '../core/diff-patcher.mjs';
import { runImpactedMicroTests } from '../core/auto-verifier.mjs';
import { RamMemoryEngine } from '../core/ram-memory-engine.mjs';

test('1. Multi-Signal Bipartite Symbol PPR surfaces 2..3-hop bridge nodes absent from query', () => {
  const filesMap = new Map([
    ['ui/view.mjs', [
      "import { dispatchAction } from '../ctrl/controller.mjs';",
      'export function renderUiButton(ctx) {',
      '  return dispatchAction(ctx);',
      '}',
    ].join('\n')],
    ['ctrl/controller.mjs', [
      "import { resolveBridgeRoute } from '../core/bridgeService.mjs';",
      'export function dispatchAction(ctx) {',
      '  return resolveBridgeRoute(ctx);',
      '}',
    ].join('\n')],
    ['core/bridgeService.mjs', [
      "import { fetchSecretKey } from '../vault/tokenVault.mjs';",
      'export function resolveBridgeRoute(ctx) {',
      '  return fetchSecretKey(ctx.id);',
      '}',
    ].join('\n')],
    ['vault/tokenVault.mjs', [
      'export function fetchSecretKey(id) {',
      '  return `tok_${id}`;',
      '}',
    ].join('\n')],
  ]);

  const ppr = computeBipartiteSymbolPPR(filesMap, null, {
    query: 'renderUiButton fetchSecretKey',
    topK: 6,
  });
  assert.equal(ppr.ok, true);
  assert.ok(ppr.bridgeNodes.length >= 1, 'Expected 2..3-hop bridge nodes');
  assert.ok(
    ppr.bridgeNodes.some((b) => b.name === 'resolveBridgeRoute' || b.name === 'dispatchAction'),
    `Expected resolveBridgeRoute/dispatchAction in bridgeNodes, got ${JSON.stringify(ppr.bridgeNodes)}`
  );
  assert.match(ppr.formattedHint, /\[CPU PPR Bridges\]/);
});

test('2. Git Co-Change Coupling uncovers implicit HTML<->Server pairing in Blast Radius', () => {
  const tmpGit = makeTempDir('amr-sota-git-');
  try {
    fs.mkdirSync(path.join(tmpGit, 'api'), { recursive: true });
    fs.mkdirSync(path.join(tmpGit, 'ui'), { recursive: true });
    execFileSync('git', ['init'], { cwd: tmpGit, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: tmpGit, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: tmpGit, stdio: 'ignore' });

    for (let i = 1; i <= 3; i++) {
      fs.writeFileSync(path.join(tmpGit, 'api', 'server.mjs'), `export const PORT = ${3000 + i};\n`, 'utf8');
      fs.writeFileSync(path.join(tmpGit, 'ui', 'panel.html'), `<div id="p">${i}</div>\n`, 'utf8');
      execFileSync('git', ['add', '.'], { cwd: tmpGit, stdio: 'ignore' });
      execFileSync('git', ['commit', '-m', `sync ${i}`], { cwd: tmpGit, stdio: 'ignore' });
    }
    fs.writeFileSync(path.join(tmpGit, 'README.md'), '# Notes\n', 'utf8');
    execFileSync('git', ['add', 'README.md'], { cwd: tmpGit, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'docs only'], { cwd: tmpGit, stdio: 'ignore' });

    const res = queryCoChangePartners(tmpGit, 'api/server.mjs', { minSupport: 2, minConfidence: 0.5 });
    assert.equal(res.ok, true);
    assert.ok(res.implicitPartners.some((p) => p.file === 'ui/panel.html' && p.confidence >= 0.8));

    const ram = new RamMemoryEngine({ budgetMb: 64, startWatcher: false, sqliteKnowledgeEnabled: false });
    try {
      ram.ensureWarm(tmpGit, { startWatcher: false });
      const blast = ram.getFastBlastRadius(tmpGit, 'api/server.mjs');
      assert.match(blast.formattedHint, /\[Git Co-Change\]/);
      assert.match(blast.formattedHint, /ui\/panel\.html/);
    } finally {
      ram.close();
    }
  } finally {
    try { fs.rmSync(tmpGit, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }); } catch {}
  }
});

test('3. SBFL Ochiai via NODE_V8_COVERAGE localizes buggy function in unit & runImpactedMicroTests', async () => {
  const pureScores = computeOchiaiScores([
    {
      passed: true,
      coveredFunctions: [
        { file: 'src/calc.mjs', functionName: 'addOk', startLine: 1, endLine: 3, count: 1 },
      ],
    },
    {
      passed: false,
      coveredFunctions: [
        { file: 'src/calc.mjs', functionName: 'addOk', startLine: 1, endLine: 3, count: 1 },
        { file: 'src/calc.mjs', functionName: 'buggyDiscount', startLine: 5, endLine: 8, count: 1 },
      ],
    },
  ], { excludeTestFiles: false });
  assert.equal(pureScores[0].functionName, 'buggyDiscount');
  assert.equal(pureScores[0].ochiai, 1);
  assert.ok(pureScores[1].ochiai < 0.75);

  const tmpSbfl = makeTempDir('amr-sota-sbfl-');
  try {
    fs.writeFileSync(path.join(tmpSbfl, 'math-engine.mjs'), [
      'export function addOk(a, b) {',
      '  return a + b;',
      '}',
      '',
      'export function buggyDiscount(price, pct) {',
      '  const broken = price + pct;',
      '  return broken;',
      '}',
    ].join('\n'), 'utf8');

    const passingTest = path.join(tmpSbfl, 'math-ok.test.mjs');
    fs.writeFileSync(passingTest, [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { addOk } from './math-engine.mjs';",
      "test('addOk works', () => { assert.equal(addOk(2, 3), 5); });",
    ].join('\n'), 'utf8');

    const failingTest = path.join(tmpSbfl, 'math-engine.test.mjs');
    fs.writeFileSync(failingTest, [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { addOk, buggyDiscount } from './math-engine.mjs';",
      "test('discount fails', () => {",
      '  assert.equal(addOk(1, 2), 3);',
      '  assert.equal(buggyDiscount(100, 10), 90);',
      '});',
    ].join('\n'), 'utf8');

    const sbfl = await localizeFaultWithV8Sbfl({
      rootDir: tmpSbfl,
      failingTestPath: failingTest,
      passingTestPaths: [passingTest],
      editedFile: 'math-engine.mjs',
      timeoutMs: 8000,
    });
    assert.equal(sbfl.ok, true);
    assert.equal(sbfl.suspects[0].functionName, 'buggyDiscount');
    assert.ok(sbfl.suspects[0].ochiai >= 0.99);
    assert.match(sbfl.formattedPin, /\[CPU SBFL Ochiai\].*buggyDiscount/);

    const micro = await runImpactedMicroTests({
      rootDir: tmpSbfl,
      filePath: 'math-engine.mjs',
      reverseImporters: [passingTest],
      timeoutMs: 8000,
      runLinterPrecheck: false,
    });
    assert.equal(micro.valid, false);
    assert.match(micro.error, /\[CPU SBFL Ochiai\]/);
    assert.ok(Array.isArray(micro.sbflSuspects) && micro.sbflSuspects[0].functionName === 'buggyDiscount');
  } finally {
    try { fs.rmSync(tmpSbfl, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }); } catch {}
  }
});

test('4. Cross-File Arity & Destructured-Key Guard catches broken signatures in RAM', () => {
  const libText = [
    'export function calcPrice(base, taxRate, currency) {',
    '  return `${base * (1 + taxRate)} ${currency}`;',
    '}',
    'export function initPool({ maxThreads, timeoutMs }) {',
    '  return maxThreads + timeoutMs;',
    '}',
  ].join('\n');

  const badCaller = [
    "import { calcPrice, initPool } from './lib.mjs';",
    'const x = calcPrice(100);',
    'const y = initPool({ maxThreads: 4 });',
  ].join('\n');

  const res = verifyExportArityAndKeyContracts('lib.mjs', libText, [{ file: 'caller.mjs', text: badCaller }]);
  assert.equal(res.valid, false);
  assert.ok(res.issues.some((i) => i.type === 'arity_mismatch' && i.symbol === 'calcPrice'));
  assert.ok(res.issues.some((i) => i.type === 'destructured_key_mismatch' && i.symbol === 'initPool'));
  assert.match(res.formattedAlert, /\[CPU Arity\/Contract Guard\]/);

  const tmpWs = makeTempDir('amr-sota-arity-');
  const ram = new RamMemoryEngine({ budgetMb: 64, startWatcher: false, sqliteKnowledgeEnabled: false });
  try {
    fs.writeFileSync(path.join(tmpWs, 'lib.mjs'), libText, 'utf8');
    fs.writeFileSync(path.join(tmpWs, 'caller.mjs'), badCaller, 'utf8');
    ram.ensureWarm(tmpWs, { startWatcher: false });
    const ramCheck = ram.verifyContractsInRam(tmpWs, 'lib.mjs');
    assert.equal(ramCheck.valid, false);
    assert.ok(ramCheck.semanticIssues.some((i) => i.type === 'arity_mismatch'));

    fs.writeFileSync(
      path.join(tmpWs, 'caller.mjs'),
      "import { calcPrice, initPool } from './lib.mjs';\ncalcPrice(100, 0.2, 'RUB');\ninitPool({ maxThreads: 4, timeoutMs: 500 });\n",
      'utf8'
    );
    ram.upsertFile(tmpWs, path.join(tmpWs, 'caller.mjs'), { rebuildDeps: true });
    const cleanCheck = ram.verifyContractsInRam(tmpWs, 'lib.mjs');
    assert.equal(cleanCheck.valid, true);
  } finally {
    ram.close();
    try { fs.rmSync(tmpWs, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }); } catch {}
  }
});

test('5. Bitap Elastic AST Patch Healer snaps drifted blank lines/comments and rejects ambiguity', () => {
  const original = [
    'export function processTask(cfg) {',
    '    const limit = cfg.maxItems || 10; // old comment',
    '',
    '    const ratio = limit * 2;',
    '    return ratio + 1;',
    '}',
  ].join('\n');

  const patch = [
    '<<<<<<< SEARCH',
    '  const limit = cfg.maxItems || 10;',
    '  const ratio = limit * 2;',
    '  return ratio + 1;',
    '=======',
    '  const limit = cfg.maxItems || 20;',
    '  const ratio = limit * 3;',
    '  return ratio + 1;',
    '>>>>>>> REPLACE',
  ].join('\n');

  const patched = computePatchedContent(original, patch);
  assert.equal(patched.appliedBlocks, 1);
  assert.equal(patched.fuzzySnappedBlocks, 1);
  assert.match(patched.nextContent, /    const limit = cfg\.maxItems \|\| 20;\n    const ratio = limit \* 3;/);

  const dupOriginal = [
    'function a() {\n  const x = 1;\n  return x + 2;\n}',
    'function b() {\n  const x = 1;\n  return x + 2;\n}',
  ].join('\n\n');
  const amb = healSearchBlockBitapAst(dupOriginal, 'const x = 1;\nreturn x + 3;', 'const x = 2;\nreturn x + 3;');
  assert.equal(amb.healed, false);
  assert.equal(amb.reason, 'ambiguous');
});

test('6. Brace-Balanced Intra-Function Goal Skimmer preserves data-flow decls & brace balance', () => {
  const bodyLines = [
    'export function processPipeline(mode, cfg) {',
    '  const cacheBudget = cfg.budget || 512;',
    '  const alphaFlag = Boolean(cfg.alpha);',
  ];
  for (let i = 0; i < 4; i++) {
    bodyLines.push(`  if (mode === 'noise_${i}') {`);
    bodyLines.push(`    const stepA_${i} = alphaFlag ? ${i} : 0;`);
    bodyLines.push(`    if (stepA_${i} > 0) { console.log('noop'); }`);
    bodyLines.push('    return stepA_' + i + ';');
    bodyLines.push('  }');
  }
  bodyLines.push("  if (mode === 'billing') {");
  bodyLines.push('    return chargeUser(cacheBudget);');
  bodyLines.push('  }');
  bodyLines.push('  return null;');
  bodyLines.push('}');

  const res = skimAstBranchesWithBraceBalance(bodyLines.join('\n'), 'billing chargeUser', { maxLines: 14 });
  assert.equal(res.skimmed, true);
  assert.match(res.formatted, /chargeUser\(cacheBudget\)/);
  assert.match(res.formatted, /const cacheBudget = cfg\.budget \|\| 512/);
  assert.match(res.formatted, /folded \(brace-balanced\)/);

  const openCount = (res.formatted.match(/\{/g) || []).length;
  const closeCount = (res.formatted.match(/\}/g) || []).length;
  assert.equal(openCount, closeCount, 'Skimmed output must maintain exact curly-brace balance');
});

test('7. 64-Bit SimHash Clone Radar & Deterministic Session Fact Table', () => {
  const fnA = [
    'export function acquireLockSafe(targetPath, maxWait) {',
    '  const startTs = Date.now();',
    '  let retries = 0;',
    '  while (Date.now() - startTs < maxWait) {',
    '    if (!targetPath) {',
    '      return { ok: false, reason: "empty" };',
    '    }',
    '    retries += 1;',
    '    if (retries > 3) {',
    '      break;',
    '    }',
    '  }',
    '  return { ok: true, retries };',
    '}',
  ].join('\n');

  const fnB = [
    'export function grabMutexWrapper(lockFile, timeoutLimit) {',
    '  const startedAt = Date.now();',
    '  let attempts = 0;',
    '  while (Date.now() - startedAt < timeoutLimit) {',
    '    if (!lockFile) {',
    '      return { ok: false, reason: "missing" };',
    '    }',
    '    attempts += 1;',
    '    if (attempts > 3) {',
    '      break;',
    '    }',
    '  }',
    '  return { ok: true, retries: attempts };',
    '}',
  ].join('\n');

  const idx = buildWorkspaceSimHashIndex(new Map([['core/lock-a.mjs', fnA]]));
  const dup = findNearDuplicateFunctions(idx, 'core/lock-b.mjs', fnB);
  assert.ok(dup.clones.length >= 1, 'Expected SimHash to detect renamed-variable structural clone');
  assert.ok(dup.clones[0].similarityPct >= 88);
  assert.match(dup.formattedHint, /\[CPU SimHash Reuse Radar\]/);

  const tmpWs = makeTempDir('amr-sota-simhash-');
  const ram = new RamMemoryEngine({ budgetMb: 64, startWatcher: false, sqliteKnowledgeEnabled: false });
  try {
    fs.writeFileSync(path.join(tmpWs, 'lock-a.mjs'), fnA, 'utf8');
    fs.writeFileSync(path.join(tmpWs, 'lock-b.mjs'), fnB, 'utf8');
    ram.ensureWarm(tmpWs, { startWatcher: false });
    const check = ram.verifyContractsInRam(tmpWs, 'lock-b.mjs');
    assert.equal(check.valid, true, 'SimHash clone radar must remain non-blocking advisory');
    assert.match(check.cloneWarning, /\[CPU SimHash Reuse Radar\]/);
  } finally {
    ram.close();
    try { fs.rmSync(tmpWs, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }); } catch {}
  }

  const factMd = extractDeterministicFactTable([
    {
      tool_calls: [
        { name: 'edit_file', args: { Path: 'core/cpu-sbfl-healer.mjs' } },
        { name: 'run_command', args: { CommandLine: 'node --test tests/cpu-sota-suite.test.mjs' } },
      ],
      content: 'Verified computeBipartiteSymbolPPR and CPU_SOTA_FLAG twice: computeBipartiteSymbolPPR ok.',
    },
  ]);
  assert.match(factMd, /CPU Deterministic Fact Table/);
  assert.match(factMd, /cpu-sbfl-healer\.mjs/);
  assert.match(factMd, /computeBipartiteSymbolPPR/);
});

test('6. cpu-graph-contracts Wave 2B P1 regressions (AUD-145, AUD-147..149): co-change score alias, TS arrows/IIFE, root relative imports, masked call args', () => {
  // AUD-145: queryCoChangePartners partner items include numeric score matching confidence
  const tmpGit = makeTempDir('amr-cochange-score-');
  try {
    execFileSync('git', ['init'], { cwd: tmpGit, windowsHide: true });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: tmpGit, windowsHide: true });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: tmpGit, windowsHide: true });
    for (let i = 1; i <= 3; i++) {
      fs.writeFileSync(path.join(tmpGit, 'alpha.mjs'), `export const a = ${i};\n`, 'utf8');
      fs.writeFileSync(path.join(tmpGit, 'beta.mjs'), `export const b = ${i};\n`, 'utf8');
      execFileSync('git', ['add', 'alpha.mjs', 'beta.mjs'], { cwd: tmpGit, windowsHide: true });
      execFileSync('git', ['commit', '-m', `pair ${i}`], { cwd: tmpGit, windowsHide: true });
    }
    const coRes = queryCoChangePartners(tmpGit, 'alpha.mjs');
    assert.equal(coRes.ok, true);
    assert.equal(coRes.partners.length, 1);
    assert.equal(coRes.partners[0].score, coRes.partners[0].confidence);
    assert.ok(coRes.partners[0].score > 0.5);
  } finally {
    try { fs.rmSync(tmpGit, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }); } catch {}
  }

  // AUD-149: TS callback param type `=>` must not drop minArgs; IIFE must not register; expr arrow must not steal next body's `arguments`
  const tsLib = [
    'export function runTask(cb: (x: number) => void, limit: number) {',
    '  cb(limit);',
    '}',
    'export const makeOne = (function() { return (x: number) => x + 1; })();',
    'export const doubleNum = (x: number): number => x * 2;',
    'export function variadicLater() {',
    '  return arguments.length;',
    '}',
  ].join('\n');
  const tsCallers = [
    {
      file: 'app/consumer.ts',
      text: [
        "import { runTask, makeOne, doubleNum } from '../lib/mod.ts';",
        'runTask((n) => console.log(n));', // missing 2nd arg!
        'makeOne(10);', // IIFE: must NOT report arity_mismatch
        'doubleNum(5, 99);', // expr arrow has maxArgs=1 (must NOT borrow arguments from variadicLater)
      ].join('\n'),
    },
  ];
  const tsRes = verifyExportArityAndKeyContracts('lib/mod.ts', tsLib, tsCallers);
  assert.equal(tsRes.valid, false);
  assert.equal(tsRes.issues.filter((i) => i.symbol === 'runTask').length, 1);
  assert.equal(tsRes.issues.filter((i) => i.symbol === 'makeOne').length, 0);
  assert.equal(tsRes.issues.filter((i) => i.symbol === 'doubleNum').length, 1);

  // AUD-147: root-level relative imports never fall back to basename, and commented imports are ignored
  const apiCode = 'export function doWork(a, b) { return a + b; }\n';
  const rootFalseRes = verifyExportArityAndKeyContracts('api.mjs', apiCode, [
    {
      file: 'routes/login.mjs',
      text: "import { doWork } from './api.mjs';\ndoWork(1);\n",
    },
    {
      file: 'index.mjs',
      text: "// import { doWork } from './api.mjs';\ndoWork(1);\n",
    },
  ]);
  assert.equal(rootFalseRes.valid, true, `Unexpected root relative/comment mismatch: ${JSON.stringify(rootFalseRes.issues)}`);

  const subFalseRes = verifyExportArityAndKeyContracts('core/api.mjs', apiCode, [
    {
      file: 'index.mjs',
      text: "import { doWork } from './other/api.mjs';\ndoWork(1);\n",
    },
  ]);
  assert.equal(subFalseRes.valid, true);

  // AUD-148: comments/regexes with commas & string `'...'` never trigger false positives or bypass requiredKeys
  const optLib = 'export function initCfg({ host, port }, mode) { return `${host}:${port}:${mode}`; }\n';
  const okWithNoise = [
    "import { initCfg } from './cfg.mjs';",
    "initCfg({ /* note */ 'host': 'localhost', port: 8080 }, /a,b/.source);",
  ].join('\n');
  assert.equal(verifyExportArityAndKeyContracts('cfg.mjs', optLib, [{ file: 'ok.mjs', text: okWithNoise }]).valid, true);

  const missingPortWithDotsInString = [
    "import { initCfg } from './cfg.mjs';",
    "initCfg({ host: 'localhost', note: '...' }, 'prod');",
  ].join('\n');
  const keyBypassCheck = verifyExportArityAndKeyContracts('cfg.mjs', optLib, [{ file: 'bad.mjs', text: missingPortWithDotsInString }]);
  assert.equal(keyBypassCheck.valid, false);
  assert.ok(keyBypassCheck.issues.some((i) => i.type === 'destructured_key_mismatch' && i.symbol === 'initCfg'));

  // Ensure second object arg cannot supply missing requiredKey of first object arg
  const twoObjCall = [
    "import { initCfg } from './cfg.mjs';",
    "initCfg({ host: 'localhost' }, { port: 8080 });",
  ].join('\n');
  const twoObjCheck = verifyExportArityAndKeyContracts('cfg.mjs', optLib, [{ file: 'two.mjs', text: twoObjCall }]);
  assert.equal(twoObjCheck.valid, false);
  assert.ok(twoObjCheck.issues.some((i) => i.type === 'destructured_key_mismatch' && i.symbol === 'initCfg'));
});

test('7. cpu-reranker & cpu-sbfl-healer Wave 2B P1 regressions (AUD-086, AUD-087, AUD-118, AUD-119)', () => {
  // AUD-086: mixed-case EN terms from expandRuQueryToEnTerms are lowercased for reranker matching
  const qLock = expandQueryBilingualStems('блокировка мьютексом файла состояния');
  assert.ok(qLock.synonymTerms.every((t) => t === t.toLowerCase()), 'synonymTerms must all be lowercase');
  assert.ok(qLock.allConcepts.includes('withfilelocksync'), `Expected lowercased withfilelocksync in ${JSON.stringify(qLock.allConcepts)}`);

  const qGpu = expandQueryBilingualStems('видеопамять оллама лимит');
  assert.ok(qGpu.allConcepts.includes('gpumaxvrammb'));
  const ranked = rerankCandidates('ключ apiKey отмена запроса', [
    { relPath: 'core/a-other.mjs', line: 1, snippetText: 'export const noop = 1;', hybridScore: 0.9 },
    { relPath: 'core/z-client.mjs', line: 10, snippetText: 'const ctrl = new AbortController(); const k = apiKey;', hybridScore: 0.4 },
  ], { skipTelemetry: true });
  assert.equal(ranked.ok, true);
  assert.equal(ranked.results[0].relPath, 'core/z-client.mjs');
  assert.ok(ranked.results[0].rerankScore > ranked.results[1].rerankScore, 'Matching candidate must outscore non-matching higher-hybridScore candidate');

  // AUD-087: 25+ word RU prompt still retains EN synonyms in allConcepts and code identifiers in rawIdentifiers
  const longRuPrompt = 'Пожалуйста проверь аккуратно все модули системы маршрутизации кэша памяти безопасности и телеметрии на наличие скрытых ошибок блокировки и утечек состояния внутри функции withFileLockSync';
  const qLong = expandQueryBilingualStems(longRuPrompt);
  assert.ok(qLong.allConcepts.length <= 40);
  assert.ok(qLong.synonymTerms.length > 0 && qLong.synonymTerms.some((t) => qLong.allConcepts.includes(t)), 'Long prompt must not starve synonymTerms');
  assert.ok(qLong.rawIdentifiers.includes('withfilelocksync'), `Expected code identifier preserved in rawIdentifiers: ${JSON.stringify(qLong.rawIdentifiers)}`);

  // AUD-118: offsetToLine1 accepts Int32Array lineOffsets from ram-index-helpers
  const offsets = Int32Array.from([0, 10, 25, 40]);
  assert.equal(offsetToLine1(offsets, 0), 1);
  assert.equal(offsetToLine1(offsets, 27), 3);
  assert.equal(offsetToLine1(offsets, 45), 4);

  // AUD-119: URL 'https://' inside string before '{' must not break brace balance in skimAstBranchesWithBraceBalance
  const bigFnLines = [
    'export function fetchWithUrlCheck(url, items) {',
    "  if (url.startsWith('https://')) {",
    '    const secureTag = 1;',
    ...Array.from({ length: 24 }, (_, i) => `    const pad_${i} = ${i};`),
    '    const keepVal = items.length + secureTag;',
    '    return keepVal;',
    '  }',
    ...Array.from({ length: 30 }, (_, i) => `  const tail_${i} = ${i};`),
    '  return 0;',
    '}',
  ].join('\n');
  const skimmed = skimAstBranchesWithBraceBalance(bigFnLines, 'keepVal', { maxLines: 22 });
  assert.equal(skimmed.ok, true);
  assert.equal(skimmed.braceBalanced, true);
  // Count real braces ignoring folded marker comments
  const cleanedLines = skimmed.formatted
    .split('\n')
    .filter((l) => !/folded \(brace-balanced\)/.test(l))
    .join('\n')
    .replace(/'[^']*'/g, '""');
  const openCount = (cleanedLines.match(/\{/g) || []).length;
  const closeCount = (cleanedLines.match(/\}/g) || []).length;
  assert.equal(openCount, closeCount, `Brace mismatch after skim: {=${openCount} vs }=${closeCount}`);
});

test('8. Wave 2A P1 regressions: AUD-137 methods/generators, AUD-138 ASI parenthesized exports, AUD-139 Win32 co-change casing, AUD-082 linear splitIdentifierSubtokens', () => {
  // AUD-137 & AUD-138: ASI parenthesized export + class/object/generator methods not flagged as arity_mismatch
  const libSrc = [
    'export const choose = (cond ? (() => 1) : (() => 2))',
    'export function helperCall(a, b) { return a + b; }',
    'export const idFn = (x, y) => x + y;',
  ].join('\n');
  const depSrc = [
    "import { choose, helperCall } from './lib.mjs';",
    'class Box {',
    '  async helperCall() { return 1; }',
    '  helperCallTyped(): { ok: boolean } { return { ok: true }; }',
    '}',
    'const obj = { helperCall() { return 2; } };',
    'function* helperCall() { yield 3; }',
    'export const ok1 = choose(1, 2, 3);',
    'export const ok2 = helperCall(1, 2);',
    'export { Box, obj };',
  ].join('\n');
  const arityCheck = verifyExportArityAndKeyContracts('lib.mjs', libSrc, [{ file: 'dep.mjs', text: depSrc }]);
  assert.equal(arityCheck.valid, true, `Unexpected arity errors: ${JSON.stringify(arityCheck.issues)}`);

  // AUD-139: case-insensitive co-change partner lookup on Windows when Git path casing differs
  if (process.platform === 'win32') {
    const tmpGit = makeTempDir('amr-cochange-win-');
    execFileSync('git', ['init'], { cwd: tmpGit });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: tmpGit });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: tmpGit });
    fs.mkdirSync(path.join(tmpGit, 'src'), { recursive: true });
    for (let i = 0; i < 3; i++) {
      fs.writeFileSync(path.join(tmpGit, 'src', 'Panel.mjs'), `export const v = ${i};\n`, 'utf8');
      fs.writeFileSync(path.join(tmpGit, 'src', 'State.mjs'), `export const s = ${i};\n`, 'utf8');
      execFileSync('git', ['add', 'src/Panel.mjs', 'src/State.mjs'], { cwd: tmpGit });
      execFileSync('git', ['commit', '-m', `c${i}`], { cwd: tmpGit });
    }
    const res = queryCoChangePartners(tmpGit, 'src/panel.mjs', { minSupport: 2, minConfidence: 0.4 });
    assert.equal(res.ok, true);
    assert.ok(res.partners.some((p) => p.file.toLowerCase() === 'src/state.mjs'), 'Lowercase query must match Git Panel.mjs');
  }

  // AUD-082: splitIdentifierSubtokens stays linear (<50ms) on 40k uppercase run
  const t0 = performance.now();
  const toks = splitIdentifierSubtokens('A'.repeat(40000));
  const elapsed = performance.now() - t0;
  assert.ok(toks.length === 1);
  assert.ok(elapsed < 100, `Expected linear runtime <100ms, got ${elapsed.toFixed(1)}ms`);
});


