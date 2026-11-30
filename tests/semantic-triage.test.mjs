import { registerSuiteLifecycle } from './helpers/router-test-env.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';

registerSuiteLifecycle(test);

import {
  SEMANTIC_TRIAGE_CLASSES,
  SEMANTIC_TRIAGE_PROTOTYPES,
  buildClassCentroids,
  classifyGreyZoneWithLocalLlm,
  classifyQueryVectorSemanticTriage,
  evaluateSemanticTriagePolicy,
  formatSemanticTriageHint,
  loadSemanticTriageStore,
  mapLlmArbiterJsonToClass,
  normalizeUnitVector,
  peekWarmSemanticTriage,
  resetSemanticTriageCache,
  warmSemanticTriagePrototypes,
} from '../core/semantic-triage.mjs';
import {
  computeTask3DMatrix,
  estimateTaskGradeAndThinkingBudget,
} from '../core/tool-pruner.mjs';

function makeBasisVec(dim, hotIdx, jitter = 0) {
  const arr = new Float32Array(dim);
  arr[hotIdx % dim] = 1.0;
  if (jitter > 0) {
    arr[(hotIdx + 1) % dim] = jitter;
  }
  return normalizeUnitVector(arr);
}

function buildSyntheticStore() {
  const dim = 12;
  const items = [];
  SEMANTIC_TRIAGE_CLASSES.forEach((cls, idx) => {
    items.push({ cls, vec: makeBasisVec(dim, idx * 2, 0.05) });
    items.push({ cls, vec: makeBasisVec(dim, idx * 2, 0.12) });
    items.push({ cls, vec: makeBasisVec(dim, idx * 2, 0.02) });
  });
  return {
    items,
    centroids: buildClassCentroids(items),
  };
}

test('1. Pure k-NN + centroid math separates classes and flags grey-zone margin < 0.04', () => {
  const store = buildSyntheticStore();
  // Exact match to narrow_deep (index 4 -> hotIdx 8)
  const deepQuery = makeBasisVec(12, 8, 0.04);
  const res = classifyQueryVectorSemanticTriage(deepQuery, store);
  assert.equal(res.ok, true);
  assert.equal(res.predictedClass, 'narrow_deep');
  assert.equal(res.isGreyZone, false);
  assert.ok(res.confidence >= 0.85, `Expected high confidence, got ${res.confidence}`);
  assert.ok(res.margin >= 0.5, `Expected large margin, got ${res.margin}`);

  // Ambiguous query right between routine_m (idx 2 -> hot 4) and narrow_deep (idx 4 -> hot 8)
  const amb = new Float32Array(12);
  amb[4] = 0.71;
  amb[8] = 0.70;
  const ambRes = classifyQueryVectorSemanticTriage(normalizeUnitVector(amb), store);
  assert.equal(ambRes.ok, true);
  assert.equal(ambRes.isGreyZone, true, `Expected grey zone for close scores, margin=${ambRes.margin}`);
});

test('2. Safe-Upgrade policy upgrades slang/keyword-free deep bugs & arch overhauls without ever downgrading explicit signals', () => {
  // 2a) Slang/metaphor prompt with ZERO regex deep keywords -> normally M/routine -> upgraded to L/deep_arch
  const slangPrompt = 'Когда сто человек одновременно жмут оплату, деньги списываются дважды и всё разъезжается в orders.mjs';
  const scope = {
    matchedFiles: [{ file: 'src/orders.mjs', lines: 180, symbols: ['checkout'], dependentsCount: 1 }],
    totalReverseDependents: 1,
    signals: {
      isReadOnlyQuestion: false,
      isModalAnalyticalQuestion: false,
      hasMutationVerb: true,
      hasModalImplIntent: false,
      isExtendExisting: false,
      isAnalogyOrClone: false,
      isFollowUpMultiTarget: false,
      isApprovalFollowUp: false,
    },
  };

  const withoutSem = computeTask3DMatrix({
    promptText: slangPrompt,
    scope,
    signals: scope.signals,
  });
  assert.equal(withoutSem.depth, 'routine');
  assert.equal(withoutSem.grade, 'M');

  const withSem = estimateTaskGradeAndThinkingBudget(
    slangPrompt,
    { subscriptionTier: 'ultra', uiLanguage: 'ru', confirmBeforeRun: true },
    {
      precomputedScope: scope,
      semanticTriage: {
        ok: true,
        predictedClass: 'narrow_deep',
        confidence: 0.84,
        margin: 0.11,
        source: 'knn',
        model: 'qwen3-embedding:4b',
      },
    }
  );
  assert.equal(withSem.grade, 'L');
  assert.equal(withSem.matrix3D.depth, 'deep_arch');
  assert.equal(withSem.semanticTriageApplied?.applied, true);
  assert.match(withSem.budgetHint, /🧠 \[Semantic Triage: narrow_deep · 84% via k-NN -> deep_arch\]/);

  // 2b) Multi-file slang overhaul -> upgraded to XL
  const xlScope = {
    matchedFiles: [
      { file: 'core/a.mjs', lines: 220, symbols: [], dependentsCount: 2 },
      { file: 'core/b.mjs', lines: 210, symbols: [], dependentsCount: 2 },
    ],
    totalReverseDependents: 4,
    signals: scope.signals,
  };
  const xlRes = computeTask3DMatrix({
    promptText: 'Переделай тут всю начинку по-новому, разнеси по разным кускам чтобы не ломалось',
    scope: xlScope,
    signals: xlScope.signals,
    semanticTriage: {
      ok: true,
      predictedClass: 'arch_critical_xl',
      confidence: 0.86,
      margin: 0.14,
      source: 'llm_9b',
      model: 'qwen3.5:9b',
    },
  });
  assert.equal(xlRes.grade, 'XL');
  assert.equal(xlRes.isHighBlast, true);
  assert.match(formatSemanticTriageHint(xlRes.semanticTriageApplied), /via qwen3\.5:9b -> deep_arch\+xl/);

  // 2c) NEVER downgrade explicit deep regex signal even if semanticTriage claims small_s!
  const explicitDeepPrompt = 'Почини race condition и deadlock в core/safe-json.mjs';
  const safeRes = computeTask3DMatrix({
    promptText: explicitDeepPrompt,
    scope,
    signals: scope.signals,
    semanticTriage: {
      ok: true,
      predictedClass: 'small_s',
      confidence: 0.95,
      margin: 0.30,
      source: 'knn',
    },
  });
  assert.equal(safeRes.depth, 'deep_arch');
  assert.equal(safeRes.grade, 'L');
  assert.equal(safeRes.semanticTriageApplied, null, 'Routine/non-influencing semantic triage must not emit hint');
});

test('3. Conversational slang Read-Only protection works without imperative verbs and emits compact hint', () => {
  const slangQuestion = 'Слушай, тут странная штука с кэшем — просто интересно как оно вообще крутится под капотом';
  const res = estimateTaskGradeAndThinkingBudget(
    slangQuestion,
    { subscriptionTier: 'ultra', uiLanguage: 'ru', confirmBeforeRun: true },
    {
      precomputedScope: {
        matchedFiles: [{ file: 'core/cache.mjs', lines: 240, symbols: [], dependentsCount: 3 }],
        totalReverseDependents: 3,
        signals: {
          isReadOnlyQuestion: false,
          isModalAnalyticalQuestion: false,
          hasMutationVerb: false,
          hasModalImplIntent: false,
          isExtendExisting: false,
          isAnalogyOrClone: false,
          isFollowUpMultiTarget: false,
          isApprovalFollowUp: false,
        },
      },
      semanticTriage: {
        ok: true,
        predictedClass: 'read_only',
        confidence: 0.82,
        margin: 0.09,
        source: 'knn',
      },
    }
  );
  assert.equal(res.isReadOnlyQuestion, true);
  assert.equal(res.matrix3D.matrixId, 'read_only');
  assert.match(res.budgetHint, /💬 \[Read-Only\]/);
  assert.match(res.budgetHint, /🧠 \[Semantic Triage: read_only · 82% via k-NN -> read_only\]/);
});

test('4. Grey-zone 9B JSON arbiter respects warm-only /api/ps guard and short-circuit budget', async () => {
  const longSlang = 'У нас при наплыве пользователей в пятницу вечером сервис начинает тупить и терять заказы непонятно где';

  // 4a) Cold 9B model (not in /api/ps) -> skipped immediately, zero /api/chat call!
  let chatCalled = false;
  const coldHttp = async (method, path) => {
    if (path === '/api/ps') {
      return { ok: true, data: { models: [{ name: 'qwen3-embedding:4b' }] } };
    }
    chatCalled = true;
    return { ok: true, data: {} };
  };
  const coldRes = await classifyGreyZoneWithLocalLlm(
    longSlang,
    { predictedClass: 'routine_m', margin: 0.01, isGreyZone: true },
    {
      cfgOverride: { gpuEnabled: true, gpuChatModel: 'qwen3.5:9b' },
      requireWarm: true,
      httpFn: coldHttp,
    }
  );
  assert.equal(coldRes.ok, false);
  assert.equal(coldRes.skipped, 'chat_model_cold');
  assert.equal(chatCalled, false);

  // 4b) Warm 9B model in /api/ps -> calls /api/chat with format:json + think:false and returns narrow_deep
  let seenPayload = null;
  const warmHttp = async (method, path, body) => {
    if (path === '/api/ps') {
      return { ok: true, data: { models: [{ name: 'qwen3.5:9b' }] } };
    }
    if (path === '/api/chat') {
      seenPayload = body;
      return {
        ok: true,
        data: {
          message: {
            content: '{"intent":"edit","depth":"deep","scope":"narrow","risk":"high"}',
          },
        },
      };
    }
    return { ok: false };
  };
  const warmRes = await classifyGreyZoneWithLocalLlm(
    longSlang,
    { predictedClass: 'routine_m', margin: 0.01, isGreyZone: true },
    {
      cfgOverride: { gpuEnabled: true, gpuChatModel: 'qwen3.5:9b' },
      requireWarm: true,
      httpFn: warmHttp,
    }
  );
  assert.equal(warmRes.ok, true);
  assert.equal(warmRes.predictedClass, 'narrow_deep');
  assert.equal(warmRes.source, 'llm_9b');
  assert.equal(seenPayload.format, 'json');
  assert.equal(seenPayload.think, false);

  // 4c) Mapping sanity
  assert.equal(mapLlmArbiterJsonToClass({ intent: 'question', depth: 'routine', scope: 'narrow', risk: 'clear' }).cls, 'read_only');
  assert.equal(mapLlmArbiterJsonToClass({ intent: 'edit', depth: 'deep', scope: 'wide', risk: 'high' }).cls, 'arch_critical_xl');
});

test('5. Prototype store disk persistence + peekWarmSemanticTriage end-to-end with mocked Ollama HTTP', async () => {
  resetSemanticTriageCache();
  const tmpDir = mkdtempSync(join(tmpdir(), 'amr-sem-triage-'));
  try {
    const classIdx = Object.fromEntries(SEMANTIC_TRIAGE_CLASSES.map((c, i) => [c, i]));
    const mockHttp = async (method, path, body) => {
      if (path === '/api/embed') {
        if (Array.isArray(body.input)) {
          // Prototype batch warm
          return {
            ok: true,
            data: {
              embeddings: SEMANTIC_TRIAGE_PROTOTYPES.map((p) => Array.from(makeBasisVec(12, classIdx[p.cls] * 2, 0.05))),
            },
          };
        }
        // Single query embed -> close to narrow_deep
        return {
          ok: true,
          data: {
            embeddings: [Array.from(makeBasisVec(12, classIdx.narrow_deep * 2, 0.04))],
          },
        };
      }
      return { ok: false };
    };

    const warmRes = await warmSemanticTriagePrototypes({
      cfgOverride: { gpuEnabled: true, gpuSemanticSearch: true, gpuEmbedModel: 'qwen3-embedding:4b' },
      cacheDir: tmpDir,
      httpFn: mockHttp,
    });
    assert.equal(warmRes.ok, true);
    assert.equal(warmRes.count, SEMANTIC_TRIAGE_PROTOTYPES.length);

    resetSemanticTriageCache();
    const loaded = loadSemanticTriageStore('qwen3-embedding:4b', { cacheDir: tmpDir });
    assert.ok(loaded && loaded.items.length === SEMANTIC_TRIAGE_PROTOTYPES.length);

    const peek = await peekWarmSemanticTriage(
      'Когда сто человек жмут кнопку одновременно, всё двоится и разъезжается',
      {
        cfgOverride: { gpuEnabled: true, gpuSemanticSearch: true, gpuEmbedModel: 'qwen3-embedding:4b' },
        cacheDir: tmpDir,
        httpFn: mockHttp,
      }
    );
    assert.equal(peek.ok, true);
    assert.equal(peek.predictedClass, 'narrow_deep');
    assert.equal(peek.source, 'knn');
    assert.equal(evaluateSemanticTriagePolicy(peek).upgradeToDeep, true);
  } finally {
    resetSemanticTriageCache();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('6. AUD-383 & AUD-384: detached prototype warmup & strict arbiter JSON schema prevent k-NN deep override', async () => {
  resetSemanticTriageCache();
  const tmpDir = mkdtempSync(join(tmpdir(), 'amr-sem-triage-aud-'));
  try {
    // AUD-384: unrecognized / empty / array JSON must return null instead of routine_m
    assert.equal(mapLlmArbiterJsonToClass({}), null);
    assert.equal(mapLlmArbiterJsonToClass([]), null);
    assert.equal(mapLlmArbiterJsonToClass({ foo: 'bar' }), null);
    assert.equal(mapLlmArbiterJsonToClass({ intent: 'unknown_val', depth: 'weird' }), null);
    assert.deepEqual(mapLlmArbiterJsonToClass({ intent: 'edit', depth: 'deep' }), { cls: 'narrow_deep', confidence: 0.84 });

    const classIdx = Object.fromEntries(SEMANTIC_TRIAGE_CLASSES.map((c, i) => [c, i]));
    const greyKnn = {
      ok: true,
      predictedClass: 'narrow_deep',
      secondClass: 'arch_critical_xl',
      confidence: 0.72,
      topScore: 0.85,
      margin: 0.015,
      isGreyZone: true,
      source: 'knn',
      scores: {
        read_only: 0.25,
        small_s: 0.28,
        routine_m: 0.32,
        wide_routine: 0.30,
        narrow_deep: 0.85,
        arch_critical_xl: 0.835,
      },
    };
    const invalidArbiterHttp = async (_method, path) => {
      if (path === '/api/ps') return { ok: true, data: { models: [{ name: 'qwen3.5:9b' }] } };
      if (path === '/api/chat') return { ok: true, data: { message: { content: '{}' } } };
      return { ok: false };
    };
    const arb = await classifyGreyZoneWithLocalLlm(
      'Сложная гонка данных в модуле кэша, падает при одновременном доступе',
      greyKnn,
      { cfgOverride: { gpuEnabled: true, gpuChatModel: 'qwen3.5:9b' }, httpFn: invalidArbiterHttp }
    );
    assert.equal(arb.ok, false);
    assert.equal(arb.skipped, 'llm_invalid_json');
    assert.equal(evaluateSemanticTriagePolicy(greyKnn).upgradeToDeep, true);

    // AUD-383: missing prototype store spawns detached --warm worker when spawnFn is available
    let spawnedArgs = null;
    let unrefCalled = false;
    const warmPeek = await peekWarmSemanticTriage(
      'Investigate subtle cache lock race in core/safe-json.mjs across concurrent hooks',
      {
        cfgOverride: { gpuEnabled: true, gpuSemanticSearch: true, gpuEmbedModel: 'qwen3-embedding:4b' },
        cacheDir: tmpDir,
        detachedWarm: true,
        spawnFn: (_exec, args, opts) => {
          spawnedArgs = { args, detached: opts?.detached };
          return { unref: () => { unrefCalled = true; } };
        },
      }
    );
    assert.equal(warmPeek.warming, true);
    assert.ok(spawnedArgs && spawnedArgs.detached === true);
    assert.ok(spawnedArgs.args.includes('--warm'));
    assert.equal(unrefCalled, true);
  } finally {
    resetSemanticTriageCache();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('Wave A (#1 & #2): semantic-triage sends MRL dimensions with retry fallback, resident num_ctx in arbiter, and skips /api/embed on precomputedQueryVec', async () => {
  const tmpDir = mkdtempSync(join(tmpdir(), 'amr-triage-wavea-'));
  resetSemanticTriageCache();
  try {
    const classIdx = Object.fromEntries(SEMANTIC_TRIAGE_CLASSES.map((c, i) => [c, i]));
    const embedBodies = [];
    let chatBodyCaptured = null;
    const mockHttp = async (_method, reqPath, body) => {
      if (reqPath === '/api/embed') {
        embedBodies.push(body);
        if (embedBodies.length === 1 && Object.hasOwn(body, 'dimensions')) {
          return { ok: false, error: 'HTTP 400: unsupported dimensions field' };
        }
        if (Array.isArray(body.input)) {
          return {
            ok: true,
            data: {
              embeddings: SEMANTIC_TRIAGE_PROTOTYPES.map((p) => Array.from(makeBasisVec(12, classIdx[p.cls] * 2, 0.05))),
            },
          };
        }
        return {
          ok: true,
          data: { embeddings: [Array.from(makeBasisVec(12, classIdx.narrow_deep * 2, 0.02))] },
        };
      }
      if (reqPath === '/api/ps') {
        return { ok: true, data: { models: [{ name: 'qwen3.5:9b' }] } };
      }
      if (reqPath === '/api/chat') {
        chatBodyCaptured = body;
        return {
          ok: true,
          data: { message: { content: '{"intent":"edit","depth":"deep","scope":"narrow","risk":"high"}' } },
        };
      }
      return { ok: false };
    };

    const cfgOverride = {
      gpuEnabled: true,
      gpuSemanticSearch: true,
      gpuEmbedModel: 'qwen3-embedding:4b',
      gpuEmbedDim: 512,
      gpuChatModel: 'qwen3.5:9b',
      gpuMaxVramMb: 16384,
      gpuContextTokens: 16384,
    };

    const warmRes = await warmSemanticTriagePrototypes({ cfgOverride, cacheDir: tmpDir, httpFn: mockHttp });
    assert.equal(warmRes.ok, true);
    assert.equal(embedBodies.length, 2, 'Expected initial dimensions attempt + 1-shot retry without dimensions');
    assert.equal(embedBodies[0].dimensions, 512);
    assert.equal(Object.hasOwn(embedBodies[1], 'dimensions'), false);

    // peekWarmSemanticTriage with precomputedQueryVec skips /api/embed completely
    const preVec = makeBasisVec(12, classIdx.narrow_deep * 2, 0.01);
    const beforeEmbedCount = embedBodies.length;
    const preRes = await peekWarmSemanticTriage('Investigate subtle concurrency race condition in cache lock', {
      cfgOverride,
      cacheDir: tmpDir,
      precomputedQueryVec: preVec,
      allowGreyZoneLlm: false,
      httpFn: mockHttp,
    });
    assert.equal(preRes.ok, true);
    assert.equal(preRes.predictedClass, 'narrow_deep');
    assert.equal(embedBodies.length, beforeEmbedCount, 'precomputedQueryVec must not issue a duplicate /api/embed call');

    // Grey-zone arbiter sends resident num_ctx
    const arb = await classifyGreyZoneWithLocalLlm(
      'Странная плавающая гонка между воркерами в кэше, падает раз в час при записи',
      { ok: true, predictedClass: 'routine_m', margin: 0.01, isGreyZone: true },
      { cfgOverride, httpFn: mockHttp }
    );
    assert.equal(arb.ok, true);
    assert.equal(chatBodyCaptured?.options?.num_ctx, 16384);
  } finally {
    resetSemanticTriageCache();
    rmSync(tmpDir, { recursive: true, force: true });
  }
});
