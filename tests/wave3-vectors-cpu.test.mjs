import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';

import { makeTempDir as _makeTempDir, registerSuiteLifecycle } from './helpers/router-test-env.mjs';
import {
  clearEmbedQueryVectorCache,
  dotProductUnit,
  embedTexts,
  ensureStoreFlatIndex,
  indexSingleFileVector,
  indexSkillVectors,
  indexWorkspaceVectors,
  loadWorkspaceVectorStore,
  peekWarmSemanticBundle,
  saveWorkspaceVectorStore,
  semanticSearchWorkspace,
} from '../core/gpu/gpu-vector-skills.mjs';
import { gpuRuntime, ramSkillVectorCache, ramVectorCache } from '../core/gpu/gpu-shared-state.mjs';
import { skimAstBranchesWithBraceBalance } from '../core/cpu-sbfl-healer.mjs';
import { runSemanticMutationGuard } from '../core/cpu-mutation-guard.mjs';

const cleanupFns = [];
registerSuiteLifecycle(test, { cleanupFns });

function makeTempDir(prefix) {
  const dir = _makeTempDir(prefix);
  cleanupFns.push(() => {
    try {
      fs.rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 });
    } catch {}
  });
  return dir;
}

function makeUnitVec(dim, activeCount = dim) {
  const arr = new Float32Array(dim);
  const val = 1 / Math.sqrt(Math.max(1, activeCount));
  for (let i = 0; i < Math.min(dim, activeCount); i++) {
    arr[i] = val;
  }
  return arr;
}

// ============================================================================
// HIGH-28: authentic nativeDim tracking, MRL 512 -> 1024 reset, prefix renorm
// ============================================================================
test('HIGH-28a: embedTexts distinguishes true nativeDim from server-side MRL truncation', async () => {
  clearEmbedQueryVectorCache();
  const baseCfg = {
    gpuEnabled: true,
    gpuSemanticSearch: true,
    gpuEmbedModel: 'qwen3-embedding:4b',
    gpuEmbedDim: 512,
    gpuMaxVramMb: 16384,
  };

  // 1. Server honours dimensions=512 -> nativeDim is unknown (0), NOT 512
  const resMrlHonoured = await embedTexts(['hello world'], 'document', {
    cfgOverride: baseCfg,
    httpJsonFn: async (_method, _path, payload) => {
      assert.equal(payload.dimensions, 512);
      return { ok: true, data: { embeddings: [new Array(512).fill(0.1)] } };
    },
  });
  assert.equal(resMrlHonoured.ok, true);
  assert.equal(resMrlHonoured.embeddings[0].length, 512);
  assert.equal(resMrlHonoured.nativeDim, 0);

  // 2. Server ignores dimensions=512 and returns full 2560D -> nativeDim=2560, client truncates to 512
  const resClientTrunc = await embedTexts(['hello world'], 'document', {
    cfgOverride: baseCfg,
    httpJsonFn: async () => ({ ok: true, data: { embeddings: [new Array(2560).fill(0.1)] } }),
  });
  assert.equal(resClientTrunc.ok, true);
  assert.equal(resClientTrunc.embeddings[0].length, 512);
  assert.equal(resClientTrunc.nativeDim, 2560);

  // 3. Model native cap (1024) is strictly below requested dimensions (2048) -> authentic nativeDim=1024
  const resNativeCap = await embedTexts(['hello world'], 'document', {
    cfgOverride: { ...baseCfg, gpuEmbedModel: 'qwen3-embedding:0.6b', gpuEmbedDim: 2048 },
    httpJsonFn: async (_method, _path, payload) => {
      assert.equal(payload.dimensions, 2048);
      return { ok: true, data: { embeddings: [new Array(1024).fill(0.1)] } };
    },
  });
  assert.equal(resNativeCap.ok, true);
  assert.equal(resNativeCap.embeddings[0].length, 1024);
  assert.equal(resNativeCap.nativeDim, 1024);

  // 4. Server rejects dimensions and fallback retries without dimensions -> authentic nativeDim=2560
  let calls = 0;
  const resFallback = await embedTexts(['hello world'], 'document', {
    cfgOverride: baseCfg,
    httpJsonFn: async (_method, _path, payload) => {
      calls += 1;
      if (Object.hasOwn(payload, 'dimensions')) {
        return { ok: false, error: 'unsupported parameter: dimensions' };
      }
      return { ok: true, data: { embeddings: [new Array(2560).fill(0.1)] } };
    },
  });
  assert.equal(calls, 2);
  assert.equal(resFallback.ok, true);
  assert.equal(resFallback.embeddings[0].length, 512);
  assert.equal(resFallback.nativeDim, 2560);
});

test('HIGH-28b: increasing gpuEmbedDim 512 -> 1024 resets workspace store instead of mixing 512D + 1024D chunks', async () => {
  const wsDir = makeTempDir('amr-h28-ws-');
  const cacheDir = makeTempDir('amr-h28-cache-');
  const model = 'qwen3-embedding:4b';
  ramVectorCache.clear();

  try {
    const fileA = 'export function computeAlpha(x) {\n  return x * 2 + 1;\n}\n';
    const fileB = 'export function computeBeta(y) {\n  return y * 3 + 2;\n}\n';
    const ramFiles = new Map([
      ['src/a.mjs', { buf: Buffer.from(fileA, 'utf8'), ext: '.mjs', sizeBytes: fileA.length }],
      ['src/b.mjs', { buf: Buffer.from(fileB, 'utf8'), ext: '.mjs', sizeBytes: fileB.length }],
    ]);

    // Index at 512D (simulating server-side MRL returning 512D vectors)
    const idx512 = await indexWorkspaceVectors(wsDir, ramFiles, {
      cacheDir,
      skipThermalGuard: true,
      cfgOverride: { gpuEnabled: true, gpuSemanticSearch: true, gpuEmbedModel: model, gpuEmbedDim: 512 },
      embedBatchFn: async (texts) => ({
        ok: true,
        embeddings: texts.map(() => makeUnitVec(512)),
        nativeDim: 0,
      }),
    });
    assert.equal(idx512.ok, true);

    const store512 = loadWorkspaceVectorStore(wsDir, model, {
      cacheDir,
      cfgOverride: { gpuEnabled: true, gpuSemanticSearch: true, gpuEmbedModel: model, gpuEmbedDim: 512 },
    });
    assert.equal(store512.files.size, 2);
    assert.equal(store512.dim, 512);
    assert.equal(store512.nativeDim, 0);

    // Now increase gpuEmbedDim 512 -> 1024 and single-file reindex src/b.mjs (WITHOUT clearing RAM cache)
    const fileBUpdated = 'export function computeBeta(y) {\n  return y * 5 + 9;\n}\n';
    const single1024 = await indexSingleFileVector(wsDir, 'src/b.mjs', fileBUpdated, {
      cacheDir,
      skipThermalGuard: true,
      cfgOverride: { gpuEnabled: true, gpuSemanticSearch: true, gpuEmbedModel: model, gpuEmbedDim: 1024 },
      embedBatchFn: async (texts) => ({
        ok: true,
        embeddings: texts.map(() => makeUnitVec(1024)),
        nativeDim: 0,
      }),
    });
    assert.equal(single1024.ok, true);

    const store1024 = loadWorkspaceVectorStore(wsDir, model, {
      cacheDir,
      cfgOverride: { gpuEnabled: true, gpuSemanticSearch: true, gpuEmbedModel: model, gpuEmbedDim: 1024 },
    });
    const flat = ensureStoreFlatIndex(store1024);
    assert.equal(flat.heterogeneousDims, false, 'Store must never mix 512D and 1024D chunks');
    assert.equal(flat.dim, 1024);
    assert.equal(store1024.files.has('src/a.mjs'), false, 'Stale 512D file must be purged on dim upgrade');
    assert.equal(store1024.files.has('src/b.mjs'), true);

    // Also verify legacy polluted meta (dim=512, nativeDim=512, configuredDim=512) resets cleanly on 512 -> 1024
    const legacyWs = makeTempDir('amr-h28-legacy-');
    const legacyStore = loadWorkspaceVectorStore(legacyWs, model, {
      cacheDir,
      cfgOverride: { gpuEnabled: true, gpuSemanticSearch: true, gpuEmbedModel: model, gpuEmbedDim: 512 },
    });
    legacyStore.dim = 512;
    legacyStore.nativeDim = 512;
    legacyStore.configuredDim = 512;
    legacyStore.files.set('old.mjs', {
      sha1: 'aaaa1111bbbb2222',
      chunks: [{ startLine: 1, endLine: 4, vec: new Int8Array(512).fill(10) }],
    });
    assert.equal(saveWorkspaceVectorStore(legacyWs, legacyStore).ok, true);

    const upgradedLegacy = loadWorkspaceVectorStore(legacyWs, model, {
      cacheDir,
      cfgOverride: { gpuEnabled: true, gpuSemanticSearch: true, gpuEmbedModel: model, gpuEmbedDim: 1024 },
    });
    assert.equal(upgradedLegacy.files.size, 0, 'Legacy polluted nativeDim=512 store must reset when gpuEmbedDim rises to 1024');
  } finally {
    ramVectorCache.clear();
  }
});

test('HIGH-28c: prefix renormalization keeps cosine similarity exact when qVec.length > flat.dim', async () => {
  const wsDir = makeTempDir('amr-h28-norm-ws-');
  const cacheDir = makeTempDir('amr-h28-norm-cache-');
  const model = 'nomic-embed-text:latest';
  clearEmbedQueryVectorCache();
  ramVectorCache.clear();

  try {
    // 512D stored vector pointing along first 512 dims (uniform positive)
    const vec512 = new Int8Array(512).fill(127);
    // 1024D unit query vector with equal energy across all 1024 dims -> prefix [0..511] norm is sqrt(0.5) ~= 0.7071
    const qVec1024 = makeUnitVec(1024, 1024);

    // Direct dotProductUnit must renormalize prefix -> cosine ~ 1.0 (not 0.7071)
    const simDirect = dotProductUnit(qVec1024, vec512);
    assert.ok(simDirect > 0.99, `Expected prefix-renormalized cosine > 0.99, got ${simDirect}`);

    // Seed workspace store with 512D chunks and query with 1024D embedding via semanticSearchWorkspace & peekWarmSemanticBundle
    const cfg = { gpuEnabled: true, gpuSemanticSearch: true, gpuEmbedModel: model, gpuMaxVramMb: 16384 };
    const store = loadWorkspaceVectorStore(wsDir, model, { cacheDir, cfgOverride: cfg });
    store.dim = 512;
    store.files.set('src/target.mjs', {
      sha1: '1234567890abcdef',
      chunks: [{ startLine: 1, endLine: 20, vec: vec512 }],
    });
    assert.equal(saveWorkspaceVectorStore(wsDir, store).ok, true);

    const mockHttp1024 = async () => ({
      ok: true,
      data: { embeddings: [Array.from(qVec1024)] },
    });

    const semRes = await semanticSearchWorkspace(wsDir, 'find target module logic', 5, {
      cfgOverride: cfg,
      cacheDir,
      httpJsonFn: mockHttp1024,
    });
    assert.equal(semRes.ok, true);
    assert.equal(semRes.hits.length, 1);
    assert.ok(
      semRes.hits[0].similarity > 0.99,
      `semanticSearchWorkspace must renormalize prefix when qVec.length > flat.dim (got ${semRes.hits[0].similarity})`
    );

    // Also test peekWarmSemanticBundle -> scoreWorkspaceCodeTargets fast path (using same cacheDir via TUNNEL_CACHE_DIR)
    const prevCacheEnv = process.env.TUNNEL_CACHE_DIR;
    process.env.TUNNEL_CACHE_DIR = cacheDir;
    clearEmbedQueryVectorCache();
    ramVectorCache.clear();
    try {
      const storeDefaultDir = loadWorkspaceVectorStore(wsDir, model, { cfgOverride: cfg });
      storeDefaultDir.dim = 512;
      storeDefaultDir.files.set('src/target.mjs', {
        sha1: '1234567890abcdef',
        chunks: [{ startLine: 1, endLine: 20, vec: vec512 }],
      });
      assert.equal(saveWorkspaceVectorStore(wsDir, storeDefaultDir).ok, true);

      const bundle = await peekWarmSemanticBundle(wsDir, 'find target module logic', {
        includeCode: true,
        includeSkills: false,
        minSim: 0.9,
        cfgOverride: cfg,
        httpJsonFn: mockHttp1024,
      });
      assert.equal(bundle.semanticFiles.length, 1);
      assert.ok(
        bundle.semanticFiles[0].score > 0.99,
        `peekWarmSemanticBundle must renormalize prefix when qVec.length > flat.dim (got ${bundle.semanticFiles[0].score})`
      );
    } finally {
      if (prevCacheEnv === undefined) delete process.env.TUNNEL_CACHE_DIR;
      else process.env.TUNNEL_CACHE_DIR = prevCacheEnv;
    }
  } finally {
    clearEmbedQueryVectorCache();
    ramVectorCache.clear();
  }
});

// ============================================================================
// HIGH-29: loadSkillVectorStore invalidates in-RAM skill cache on gpuEmbedDim change
// ============================================================================
test('HIGH-29: changing gpuEmbedDim without clearing ramSkillVectorCache invalidates RAM cache and rebuilds homogeneous store', async () => {
  const prevCache = process.env.TUNNEL_CACHE_DIR;
  const cacheDir = makeTempDir('amr-h29-cache-');
  const skillsRoot = makeTempDir('amr-h29-skills-');
  const wsDir = makeTempDir('amr-h29-ws-');
  process.env.TUNNEL_CACHE_DIR = cacheDir;
  ramSkillVectorCache.clear();

  try {
    // Create two workspace skills + two customRoot skills
    for (const root of [path.join(wsDir, '.agents', 'skills'), skillsRoot]) {
      fs.mkdirSync(path.join(root, 'skill-alpha'), { recursive: true });
      fs.writeFileSync(
        path.join(root, 'skill-alpha', 'SKILL.md'),
        '---\nname: skill-alpha\ndescription: Alpha deterministic workflow helper\n---\n\n## Usage\nRun alpha checks.\n',
        'utf8'
      );
      fs.mkdirSync(path.join(root, 'skill-beta'), { recursive: true });
      fs.writeFileSync(
        path.join(root, 'skill-beta', 'SKILL.md'),
        '---\nname: skill-beta\ndescription: Beta security validator\n---\n\n## Usage\nRun beta checks.\n',
        'utf8'
      );
    }

    const model = 'qwen3-embedding:4b';

    // 1. Disk-backed workspace skill store: build at 512D, then switch to 1024D WITHOUT clearing ramSkillVectorCache
    const res512 = await indexSkillVectors({
      wsAbsRoot: wsDir,
      cfgOverride: { gpuEnabled: true, gpuSemanticSearch: true, gpuEmbedModel: model, gpuEmbedDim: 512 },
      embedBatchFn: async (texts) => texts.map(() => Array.from(makeUnitVec(512))),
    });
    assert.equal(res512.ok, true);
    assert.equal(res512.store.dim, 512);
    assert.ok(res512.store.entries.has('skill-alpha'));

    // Change gpuEmbedDim to 1024 WITHOUT touching ramSkillVectorCache
    let embed1024Calls = 0;
    const res1024 = await indexSkillVectors({
      wsAbsRoot: wsDir,
      cfgOverride: { gpuEnabled: true, gpuSemanticSearch: true, gpuEmbedModel: model, gpuEmbedDim: 1024 },
      embedBatchFn: async (texts) => {
        embed1024Calls += 1;
        return texts.map(() => Array.from(makeUnitVec(1024)));
      },
    });
    assert.equal(res1024.ok, true);
    assert.ok(embed1024Calls >= 1, 'Stale 512D RAM skill cache must be invalidated and re-embedded');
    assert.equal(res1024.store.dim, 1024);
    for (const [slug, entry] of res1024.store.entries.entries()) {
      for (const ch of entry.chunks) {
        assert.equal(ch.vec.length, 1024, `Skill ${slug} chunk must have homogeneous 1024D length`);
      }
    }

    // Verify persisted JSON on disk also has zero 512D leftovers
    const diskJson = JSON.parse(fs.readFileSync(res1024.store.storePath, 'utf8'));
    assert.equal(diskJson.dim, 1024);
    assert.equal(diskJson.configuredDim, 1024);
    for (const [slug, entry] of Object.entries(diskJson.entries)) {
      for (const ch of entry.chunks) {
        assert.equal(ch.vec.length, 1024, `Persisted skill ${slug} chunk must be 1024D`);
      }
    }

    // 2. RAM-only customRoot skill store: build at 512D, switch to 1024D without clearing ramSkillVectorCache
    const custom512 = await indexSkillVectors({
      customRoot: skillsRoot,
      cfgOverride: { gpuEnabled: true, gpuSemanticSearch: true, gpuEmbedModel: model, gpuEmbedDim: 512 },
      embedBatchFn: async (texts) => texts.map(() => Array.from(makeUnitVec(512))),
    });
    assert.equal(custom512.ok, true);
    assert.equal(custom512.store.dim, 512);

    const custom1024 = await indexSkillVectors({
      customRoot: skillsRoot,
      cfgOverride: { gpuEnabled: true, gpuSemanticSearch: true, gpuEmbedModel: model, gpuEmbedDim: 1024 },
      embedBatchFn: async (texts) => texts.map(() => Array.from(makeUnitVec(1024))),
    });
    assert.equal(custom1024.ok, true);
    assert.equal(custom1024.store.dim, 1024);
    for (const [slug, entry] of custom1024.store.entries.entries()) {
      for (const ch of entry.chunks) {
        assert.equal(ch.vec.length, 1024, `Custom-root skill ${slug} chunk must be 1024D`);
      }
    }
  } finally {
    ramSkillVectorCache.clear();
    gpuRuntime.lastSkillSyncCheckByScope?.clear?.();
    gpuRuntime.bgSkillIndexInFlightByScope?.clear?.();
    if (prevCache === undefined) delete process.env.TUNNEL_CACHE_DIR;
    else process.env.TUNNEL_CACHE_DIR = prevCache;
  }
});

// ============================================================================
// HIGH-30: skimAstBranchesWithBraceBalance keeps multi-line block comments & templates indivisible
// ============================================================================
test('HIGH-30: skimAstBranchesWithBraceBalance never splits multi-line block comments or template literals into invalid JS', () => {
  const longFnLines = [
    'function processTelemetryReport(input, userId) {',
    '  const unrelatedA = input.a || 1;',
    '  const unrelatedB = input.b || 2;',
    '  const unrelatedC = input.c || 3;',
    '  if (unrelatedA > 100) {',
    '    const temp1 = unrelatedA + 1;',
    '    const temp2 = temp1 * 2;',
    '    return temp2;',
    '  }',
    '  if (unrelatedB > 200) {',
    '    const temp3 = unrelatedB + 3;',
    '    const temp4 = temp3 * 4;',
    '    return temp4;',
    '  }',
    '  /*',
    '   * Multi-line block comment header line 1',
    '   * Multi-line block comment middle line 2',
    '   * Multi-line block comment mentioning quantumAuditToken',
    '   * Multi-line block comment trailing line 4',
    '   */',
    '  const banner = `',
    '    Header line inside template literal',
    '    Second template line before interpolation',
    '    Quantum token: ${String(userId).trim()}',
    '    Another template line with quantumAuditToken marker',
    '    Footer line closing template',
    '  `;',
    '  if (unrelatedC > 300) {',
    '    const pad1 = unrelatedC + 10;',
    '    const pad2 = pad1 + 20;',
    '    const pad3 = pad2 + 30;',
    '    return pad3;',
    '  }',
    '  for (let i = 0; i < 5; i++) {',
    '    const noiseA = i * 7;',
    '    const noiseB = noiseA + 11;',
    '    if (noiseB < 0) return noiseB;',
    '  }',
    '  const extraNoise1 = 101;',
    '  const extraNoise2 = 102;',
    '  const extraNoise3 = 103;',
    '  const extraNoise4 = 104;',
    '  const extraNoise5 = 105;',
    '  const extraNoise6 = 106;',
    '  const extraNoise7 = 107;',
    '  const extraNoise8 = 108;',
    '  return { banner, total: extraNoise1 + extraNoise8 };',
    '}',
  ];
  const src = longFnLines.join('\n');
  assert.ok(longFnLines.length > 45, 'Test fixture must exceed 45 lines');

  // Query specifically targets lines inside both the 6-line block comment and 7-line template literal
  const res = skimAstBranchesWithBraceBalance(src, 'quantumAuditToken banner', { maxLines: 26 });
  assert.equal(res.ok, true);
  assert.equal(res.skimmed, true, 'Function should be skimmed');
  assert.equal(res.braceBalanced, true);

  // Must parse cleanly as valid JavaScript without SyntaxError (no bare `* ...` or unclosed backtick)
  assert.doesNotThrow(
    () => new vm.Script(res.formatted),
    `Skimmed output must be syntactically valid JS:\n${res.formatted}`
  );

  // Also test when query does NOT match the comment/template (so both may be folded whole)
  const resFolded = skimAstBranchesWithBraceBalance(src, 'unrelatedA temp1', { maxLines: 24 });
  assert.equal(resFolded.ok, true);
  assert.equal(resFolded.skimmed, true);
  assert.equal(resFolded.braceBalanced, true);
  assert.doesNotThrow(
    () => new vm.Script(resFolded.formatted),
    `Skimmed output with folded comment/template must be valid JS:\n${resFolded.formatted}`
  );

  // Unclosed block comment in malformed input must NOT be reported as valid skimmed output
  const malformedLines = [
    'function brokenComment(x) {',
    ...Array.from({ length: 46 }, (_, i) => `  const v${i} = x + ${i};`),
    '  /* unclosed block comment',
    '   * line without end',
    '  return v0;',
    '}',
  ];
  const malformedRes = skimAstBranchesWithBraceBalance(malformedLines.join('\n'), 'v10', { maxLines: 24 });
  assert.equal(malformedRes.skimmed, false);
  assert.equal(malformedRes.braceBalanced, false);
  assert.equal(malformedRes.formatted, malformedLines.join('\n'));
});

// ============================================================================
// HIGH-31: runSemanticMutationGuard does not count budget-aborted mutants as killed
// ============================================================================
test('HIGH-31: mutant aborted by tight totalBudgetMs sets budgetExceeded=true, skippedMutants>=1, and does NOT increment killed', () => {
  const ws = makeTempDir('amr-h31-mut-');
  fs.mkdirSync(path.join(ws, 'tests'), { recursive: true });

  const modPath = path.join(ws, 'threshold.mjs');
  const origSource = [
    'export function evaluateThreshold(v) {',
    '  if (v >= 20) return 2;',
    '  if (v === 10) return 1;',
    '  return 0;',
    '}',
  ].join('\n') + '\n';
  fs.writeFileSync(modPath, origSource, 'utf8');

  // Baseline passes fast; mutated behavior triggers a long delay so totalBudgetMs aborts it
  fs.writeFileSync(
    path.join(ws, 'tests', 'threshold.test.mjs'),
    [
      "import test from 'node:test';",
      "import assert from 'node:assert/strict';",
      "import { evaluateThreshold } from '../threshold.mjs';",
      "test('evaluateThreshold', async () => {",
      '  if (evaluateThreshold(20) !== 2) {',
      '    await new Promise((r) => setTimeout(r, 4000));',
      '    assert.fail("mutated >= boundary");',
      '  }',
      '  assert.equal(evaluateThreshold(10), 1);',
      '  assert.equal(evaluateThreshold(1), 0);',
      '});',
    ].join('\n') + '\n',
    'utf8'
  );

  const res = runSemanticMutationGuard({
    workspaceRoot: ws,
    filePath: 'threshold.mjs',
    testFilePath: 'tests/threshold.test.mjs',
    timeoutMs: 10_000,
    totalBudgetMs: 1400,
    maxMutants: 2,
    lang: 'en',
  });

  assert.equal(res.ok, true, `Expected ok=true, got: ${JSON.stringify(res)}`);
  assert.equal(res.budgetExceeded, true, 'Expected budgetExceeded=true when totalBudgetMs aborts mutant');
  assert.ok(res.skippedMutants >= 1, `Expected skippedMutants>=1, got ${res.skippedMutants}`);
  assert.equal(res.killed, 0, 'Budget-aborted mutant must NOT be counted as killed');
  assert.equal(fs.readFileSync(modPath, 'utf8'), origSource, 'Original target file must remain unmodified');
});
