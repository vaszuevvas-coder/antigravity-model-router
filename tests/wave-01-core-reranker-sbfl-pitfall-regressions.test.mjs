import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { makeTempDir, registerSuiteLifecycle } from './helpers/router-test-env.mjs';
import { expandQueryBilingualStems, rerankCandidates } from '../core/cpu-reranker.mjs';
import {
  computeOchiaiScores,
  extractDeterministicFactTable,
  healSearchBlockBitapAst,
  localizeFaultWithV8Sbfl,
  skimAstBranchesWithBraceBalance,
} from '../core/cpu-sbfl-healer.mjs';
import {
  formatPitfallsForSessionStart,
  listPitfalls,
  recordPitfall,
} from '../core/pitfall-ledger.mjs';

const cleanupFns = [];
registerSuiteLifecycle(test, { cleanupFns });

// =============================================================================
// core/cpu-reranker.mjs — AUD-157, AUD-155, AUD-156
// =============================================================================

test('AUD-157: NON_TEST_QUERY_GUARD recognizes plural/inflected English test queries and fixture terms', () => {
  const mkTestPair = () => [
    { relPath: 'src/auth.mjs', hybridScore: 1, snippetText: 'export const ok = 1;' },
    { relPath: 'src/auth.test.mjs', hybridScore: 1, snippetText: 'export const ok = 1;' },
  ];
  const mkSpecPair = () => [
    { relPath: 'src/auth.mjs', hybridScore: 1, snippetText: 'export const ok = 1;' },
    { relPath: 'src/auth.spec.mjs', hybridScore: 1, snippetText: 'export const ok = 1;' },
  ];

  // Use .spec.mjs for 'tests'/'testing' and .test.mjs for the rest so path stems don't mask the -0.04 penalty
  const cases = [
    ['fix failing unit tests', mkSpecPair],
    ['testing cpu reranker', mkTestPair],
    ['update specs', mkTestPair],
    ['run benchmarks', mkTestPair],
    ['fuzzing parser', mkTestPair],
    ['update fixtures', mkTestPair],
    ['verifying auth flow', mkTestPair],
    ['audits security rules', mkTestPair],
  ];

  for (const [q, mkPair] of cases) {
    const res = rerankCandidates(q, mkPair(), { skipTelemetry: true });
    const prod = res.results.find((r) => r.relPath === 'src/auth.mjs');
    const tst = res.results.find((r) => r.relPath !== 'src/auth.mjs');
    assert.ok(prod && tst, `expected both candidates for query: ${q}`);
    assert.equal(
      tst.rerankScore,
      prod.rerankScore,
      `test file must not be penalized for query "${q}" (got test=${tst.rerankScore} vs prod=${prod.rerankScore})`
    );
  }

  // Non-test query still applies -0.04 penalty to test files
  const nonTestRes = rerankCandidates('refactor login session', mkTestPair(), { skipTelemetry: true });
  const prod = nonTestRes.results.find((r) => r.relPath === 'src/auth.mjs');
  const tst = nonTestRes.results.find((r) => r.relPath === 'src/auth.test.mjs');
  assert.ok(prod.rerankScore > tst.rerankScore, 'non-test query must still penalize test file');
});

test('AUD-155: expandQueryBilingualStems retains camelCase/PascalCase identifiers on long English prompts', () => {
  const longPrompt =
    'Please investigate why our authentication configuration exhibits intermittent failures when passing apiKey and topK through loadState or XMLParser across multiple concurrent requests';
  const expanded = expandQueryBilingualStems(longPrompt);

  assert.ok(expanded.rawIdentifiers.includes('apikey'), `expected apikey in ${JSON.stringify(expanded.rawIdentifiers)}`);
  assert.ok(expanded.rawIdentifiers.includes('topk'), `expected topk in ${JSON.stringify(expanded.rawIdentifiers)}`);
  assert.ok(expanded.rawIdentifiers.includes('loadstate'), `expected loadstate in ${JSON.stringify(expanded.rawIdentifiers)}`);
  assert.ok(expanded.rawIdentifiers.includes('xmlparser'), `expected xmlparser in ${JSON.stringify(expanded.rawIdentifiers)}`);
  assert.ok(!expanded.rawIdentifiers.includes('please'), 'capitalized sentence-initial prose word must not outrank identifiers');
});

test('AUD-156: short tokens do not falsely inflate AST, coverage, or export scores via substring matches', () => {
  // Repro 1: 'ram' must NOT match 'trigram' or 'params' or 'parseParams'
  const ramRes = rerankCandidates(
    'ram memory',
    [
      {
        relPath: 'core/trigram-params.mjs',
        hybridScore: 1,
        symbols: ['parseParams'],
        exportedSymbols: ['parseParams'],
        snippetText: 'const x = 1;',
      },
      {
        relPath: 'core/other.mjs',
        hybridScore: 1,
        symbols: ['otherFn'],
        exportedSymbols: ['otherFn'],
        snippetText: 'const x = 1;',
      },
      {
        relPath: 'core/ram-memory.mjs',
        hybridScore: 1,
        symbols: ['ramMemoryEngine'],
        exportedSymbols: ['RamMemoryEngine'],
        snippetText: 'const x = 1;',
      },
    ],
    { skipTelemetry: true }
  );

  const trigram = ramRes.results.find((r) => r.relPath === 'core/trigram-params.mjs');
  const other = ramRes.results.find((r) => r.relPath === 'core/other.mjs');
  const genuine = ramRes.results.find((r) => r.relPath === 'core/ram-memory.mjs');

  assert.equal(
    trigram.rerankScore,
    other.rerankScore,
    `trigram-params must not get phantom boost from 'ram' (got ${trigram.rerankScore} vs ${other.rerankScore})`
  );
  assert.ok(
    genuine.rerankScore > other.rerankScore,
    `genuine ram-memory must still beat unrelated file (${genuine.rerankScore} vs ${other.rerankScore})`
  );

  // Repro 2: short English prepositions ('in', 'to') must NOT boost unrelated exports like initFormatOption / toJson / signIn
  const proseRes = rerankCandidates(
    'how to fix cache in router',
    [
      {
        relPath: 'core/unrelated.mjs',
        hybridScore: 1,
        symbols: ['initFormatOption', 'toJson', 'signIn'],
        exportedSymbols: ['initFormatOption', 'toJson', 'signIn'],
        snippetText: 'const x = 1;',
      },
      {
        relPath: 'core/bare.mjs',
        hybridScore: 1,
        symbols: [],
        exportedSymbols: [],
        snippetText: 'const x = 1;',
      },
    ],
    { skipTelemetry: true }
  );

  const unrelated = proseRes.results.find((r) => r.relPath === 'core/unrelated.mjs');
  const bare = proseRes.results.find((r) => r.relPath === 'core/bare.mjs');
  assert.equal(
    unrelated.rerankScore,
    bare.rerankScore,
    `unrelated export must not receive phantom boost from short prose words (got ${unrelated.rerankScore} vs ${bare.rerankScore})`
  );
});

// =============================================================================
// core/cpu-sbfl-healer.mjs — AUD-181, AUD-184, AUD-182, AUD-183
// =============================================================================

test('AUD-181: SBFL excludes cross-drive/sibling paths while preserving legitimate in-workspace ..* files', async () => {
  const ws = makeTempDir('amr-w01-sbfl-');
  const weirdFile = path.join(ws, '..weird.mjs');
  const outsideParent = path.resolve(ws, '..', 'outside-sbfl.mjs');
  const crossDrive = process.platform === 'win32'
    ? (ws.toUpperCase().startsWith('C:') ? 'D:\\external\\lib.mjs' : 'C:\\external\\lib.mjs')
    : '/external/cross-drive-check/lib.mjs';

  const scores = computeOchiaiScores(
    [
      {
        passed: false,
        coveredFunctions: [
          { file: weirdFile, functionName: 'weirdFn', startLine: 1, endLine: 5, count: 1 },
          { file: outsideParent, functionName: 'outsideFn', startLine: 1, endLine: 5, count: 1 },
          { file: crossDrive, functionName: 'crossDriveFn', startLine: 1, endLine: 5, count: 1 },
        ],
      },
    ],
    { workspaceRoot: ws }
  );

  assert.ok(
    scores.some((s) => s.relFile === '..weird.mjs' && s.functionName === 'weirdFn'),
    `expected legitimate ..weird.mjs to be preserved, got ${JSON.stringify(scores)}`
  );
  assert.equal(
    scores.some((s) => s.functionName === 'outsideFn' || s.functionName === 'crossDriveFn'),
    false,
    `out-of-workspace files must be excluded, got ${JSON.stringify(scores)}`
  );

  // parseV8CoverageDir sibling-prefix boundary test via localizeFaultWithV8Sbfl
  const parentTmp = makeTempDir('amr-w01-sibwrap-');
  const projDir = path.join(parentTmp, 'proj');
  const siblingDir = path.join(parentTmp, 'proj-other');
  fs.mkdirSync(path.join(projDir, 'src'), { recursive: true });
  fs.mkdirSync(path.join(projDir, 'tests'), { recursive: true });
  fs.mkdirSync(siblingDir, { recursive: true });

  fs.writeFileSync(
    path.join(siblingDir, 'external.mjs'),
    'export function siblingHelper(v) {\n  return v + 1;\n}\n',
    'utf8'
  );
  fs.writeFileSync(
    path.join(projDir, 'src', 'app.mjs'),
    "import { siblingHelper } from '../../proj-other/external.mjs';\nexport function buggyAdd(a, b) {\n  return siblingHelper(a) - b;\n}\n",
    'utf8'
  );
  fs.writeFileSync(
    path.join(projDir, 'tests', 'fail.test.mjs'),
    "import assert from 'node:assert/strict';\nimport { buggyAdd } from '../src/app.mjs';\nassert.equal(buggyAdd(2, 3), 5);\n",
    'utf8'
  );

  const sbfl = await localizeFaultWithV8Sbfl({
    rootDir: projDir,
    failingTestPath: 'tests/fail.test.mjs',
    editedFile: 'src/app.mjs',
  });
  assert.equal(sbfl.ok, true);
  assert.ok(sbfl.suspects.some((s) => s.functionName === 'buggyAdd'));
  assert.equal(
    sbfl.suspects.some((s) => s.functionName === 'siblingHelper' || s.relFile.includes('proj-other')),
    false,
    `sibling-prefix directory must never leak into SBFL suspects: ${JSON.stringify(sbfl.suspects)}`
  );
});

test('AUD-184: healSearchBlockBitapAst rejects unmatched leading/trailing comments instead of duplicating them', () => {
  const originalLead = [
    '// Old header explaining auth flow in full detail',
    'export function verifyToken(token) {',
    '  return Boolean(token && token.length > 4);',
    '}',
  ].join('\n');
  const searchLeadMismatch = [
    '// Short header',
    'export function verifyToken(token) {',
    '  return Boolean(token && token.length > 4)',
    '}',
  ].join('\n');
  const replaceLead = [
    '// New header',
    'export function verifyToken(token) {',
    '  return Boolean(token && token.length > 8);',
    '}',
  ].join('\n');

  const leadRes = healSearchBlockBitapAst(originalLead, searchLeadMismatch, replaceLead);
  assert.equal(leadRes.healed, false);
  assert.equal(leadRes.reason, 'comment_mismatch');

  const originalTrail = [
    'export function verifyToken(token) {',
    '  return Boolean(token && token.length > 4);',
    '}',
    '// Detailed trailing note about legacy compatibility',
  ].join('\n');
  const searchTrailMismatch = [
    'export function verifyToken(token) {',
    '  return Boolean(token && token.length > 4)',
    '}',
    '// End',
  ].join('\n');
  const replaceTrail = [
    'export function verifyToken(token) {',
    '  return Boolean(token && token.length > 8);',
    '}',
    '// Updated end',
  ].join('\n');

  const trailRes = healSearchBlockBitapAst(originalTrail, searchTrailMismatch, replaceTrail);
  assert.equal(trailRes.healed, false);
  assert.equal(trailRes.reason, 'comment_mismatch');
});

test('AUD-182: skimAstBranchesWithBraceBalance keeps do-while attached after semicolon-less statement', () => {
  const code = [
    'export function runBatch(items, targetLimit) {',
    '  let total = 0;',
    '  for (const item of items) {',
    '    const step1 = item + 1;',
    '    const step2 = step1 * 2;',
    '    total += step2;',
    '  }',
    '  if (total > 100) {',
    '    const extraA = total - 10;',
    '    const extraB = extraA / 2;',
    '    total = extraB;',
    '  }',
    '  initStep()',
    '  do {',
    '    work();',
    '    total += 1;',
    '  }',
    '  while (targetLimit-- > 0);',
    '  if (total > 0) {',
    '    const finalNeedle = total * 3;',
    '    return finalNeedle;',
    '  }',
    '  return 0;',
    '}',
  ].join('\n');

  // Query targets `targetLimit` (on while line) -> must NOT fold `do { ... }` and leave orphaned `while (...)`
  const resWhileFocus = skimAstBranchesWithBraceBalance(code, 'targetLimit', { maxLines: 16 });
  assert.equal(resWhileFocus.ok, true);
  assert.equal(resWhileFocus.braceBalanced, true);
  assert.doesNotMatch(
    resWhileFocus.formatted,
    /\/\* \.\.\. \[lines .* folded[^\n]*\*\/\s*while\s*\(/,
    `do block was split from while:\n${resWhileFocus.formatted}`
  );
  assert.match(resWhileFocus.formatted, /\bdo\s*\{[\s\S]*?\}\s*while\s*\(\s*targetLimit/);

  // Query targets `work` (inside do body) -> must NOT fold `while (...)` and leave broken `do { ... }`
  const resDoFocus = skimAstBranchesWithBraceBalance(code, 'work', { maxLines: 16 });
  assert.equal(resDoFocus.ok, true);
  assert.equal(resDoFocus.braceBalanced, true);
  assert.match(resDoFocus.formatted, /\bdo\s*\{[\s\S]*?\}\s*while\s*\(\s*targetLimit/);
});

test('AUD-183: extractDeterministicFactTable avoids O(N^2) ReDoS and still extracts valid symbols', () => {
  const adversarial = 'a' + 'A'.repeat(25000) + '_';
  const t0 = performance.now();
  const md = extractDeterministicFactTable([
    {
      content: `${adversarial} computeOchiaiScores myAPIKey MAX_PITFALLS`,
    },
    {
      content: 'Verified computeOchiaiScores and MAX_PITFALLS after patch.',
    },
  ]);
  const elapsedMs = performance.now() - t0;

  assert.ok(elapsedMs < 100, `expected linear-time execution (<100ms), took ${elapsedMs.toFixed(1)}ms`);
  assert.match(md, /`computeOchiaiScores`/);
  assert.match(md, /`MAX_PITFALLS`/);
});

// =============================================================================
// core/pitfall-ledger.mjs — AUD-188, AUD-189
// =============================================================================

test('AUD-188: pitfall-ledger ignores null/primitive/array JSON elements without throwing TypeError', () => {
  const cacheDir = makeTempDir('amr-w01-pf-cache-');
  const wsDir = makeTempDir('amr-w01-pf-ws-');
  const prevCache = process.env.TUNNEL_CACHE_DIR;
  process.env.TUNNEL_CACHE_DIR = cacheDir;

  try {
    const agentsDir = path.join(wsDir, '.agents');
    fs.mkdirSync(agentsDir, { recursive: true });
    const normWsPath = path.resolve(wsDir).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
    const validEntry = {
      id: 'pf_valid_1',
      type: 'rollback',
      fileName: 'router.mjs',
      rule: '[router.mjs] Keep exports stable',
      workspaceRoot: normWsPath,
      createdAt: new Date().toISOString(),
      normKey: 'rollback::router.mjs::valid',
    };

    // Corrupt both workspace primary and mirror with null, primitives, and nested arrays
    const polluted = [null, 42, 'bad-string', ['nested'], false, validEntry];
    fs.writeFileSync(path.join(agentsDir, 'pitfalls-ledger.json'), JSON.stringify(polluted), 'utf8');
    fs.writeFileSync(path.join(cacheDir, 'pitfalls-ledger.json'), JSON.stringify(polluted), 'utf8');

    const listed = listPitfalls(15, wsDir);
    assert.equal(listed.length, 1);
    assert.equal(listed[0].id, 'pf_valid_1');

    const formatted = formatPitfallsForSessionStart(wsDir);
    assert.match(formatted, /Keep exports stable/);

    // Also test mirror-hydration path when workspace primary file does not exist yet
    const wsHydrate = makeTempDir('amr-w01-pf-hydrate-');
    const recorded = recordPitfall({
      type: 'syntax_abort',
      fileName: 'app.mjs',
      summary: 'Avoid unmatched brace',
      workspaceRoot: wsHydrate,
    });
    assert.ok(recorded.id);
    const listedHydrate = listPitfalls(15, wsHydrate);
    assert.equal(listedHydrate.length, 1);
    assert.match(listedHydrate[0].rule, /Avoid unmatched brace/);
  } finally {
    if (prevCache === undefined) delete process.env.TUNNEL_CACHE_DIR;
    else process.env.TUNNEL_CACHE_DIR = prevCache;
  }
});

test('AUD-189: recordPitfall mirror sync prunes >14-day expired entries from other workspaces before 60-item cap', () => {
  const cacheDir = makeTempDir('amr-w01-pf-ttl-cache-');
  const wsActiveA = makeTempDir('amr-w01-pf-active-a-');
  const wsActiveB = makeTempDir('amr-w01-pf-active-b-');
  const prevCache = process.env.TUNNEL_CACHE_DIR;
  process.env.TUNNEL_CACHE_DIR = cacheDir;

  try {
    const expiredIso = new Date(Date.now() - 20 * 24 * 3600 * 1000).toISOString();
    const freshIso = new Date().toISOString();
    const normWsB = path.resolve(wsActiveB).replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();

    // Seed mirror with 59 expired dead-workspace items followed by 1 fresh item for active workspace B
    const seededMirror = [];
    for (let i = 0; i < 59; i++) {
      seededMirror.push({
        id: `pf_dead_${i}`,
        type: 'rollback',
        fileName: `dead${i}.mjs`,
        rule: `[dead${i}.mjs] Old expired lesson ${i}`,
        workspaceRoot: `c:/deleted-workspace-${i}`,
        createdAt: expiredIso,
        normKey: `rollback::dead${i}.mjs::${i}`,
      });
    }
    seededMirror.push({
      id: 'pf_live_b',
      type: 'rollback',
      fileName: 'live-b.mjs',
      rule: '[live-b.mjs] Must not be evicted by expired entries',
      workspaceRoot: normWsB,
      createdAt: freshIso,
      normKey: 'rollback::live-b.mjs::keep',
    });

    fs.writeFileSync(path.join(cacheDir, 'pitfalls-ledger.json'), JSON.stringify(seededMirror), 'utf8');

    // Active workspace A records a new pitfall (non-mirror primary path -> triggers mirror sync)
    recordPitfall({
      type: 'rollback',
      fileName: 'live-a.mjs',
      summary: 'New active lesson in workspace A',
      workspaceRoot: wsActiveA,
    });

    const mirrorAfter = JSON.parse(fs.readFileSync(path.join(cacheDir, 'pitfalls-ledger.json'), 'utf8'));
    assert.equal(
      mirrorAfter.some((item) => item.id?.startsWith('pf_dead_')),
      false,
      'expired entries from other workspaces must be pruned during mirror sync'
    );
    assert.ok(
      mirrorAfter.some((item) => item.id === 'pf_live_b'),
      'fresh entry from active workspace B must not be evicted by expired entries'
    );
    assert.ok(
      mirrorAfter.some((item) => item.fileName === 'live-a.mjs'),
      'new entry from workspace A must be synced to mirror'
    );
  } finally {
    if (prevCache === undefined) delete process.env.TUNNEL_CACHE_DIR;
    else process.env.TUNNEL_CACHE_DIR = prevCache;
  }
});
