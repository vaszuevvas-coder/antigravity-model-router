import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { execFileSync } from 'node:child_process';
import { ROOT_DIR, makeTempDir, registerSuiteLifecycle } from './helpers/router-test-env.mjs';
import { gpuRuntime, loadGpuConfig } from '../core/gpu/gpu-shared-state.mjs';
import {
  MOE_PREFILL_TIMEOUT_MAX_MS,
  MOE_PREFILL_TIMEOUT_MULTIPLIER,
  getGpuStatusSnapshot,
  resolveMoeAwareTimeoutMs as resolveMoeAwareTimeoutMsDirect,
} from '../core/gpu/gpu-vram-runtime.mjs';
import * as localGpuEngine from '../core/local-gpu-engine.mjs';
import {
  buildOllamaSpawnEnv,
  consolidateMemoryEpisodesLocally,
  diagnoseExternalOllamaDrift,
  generateIdleModuleSymbolCard,
  preemptBackgroundGpuWork,
  releaseForegroundGpuLease,
  resolveEffectiveKvCacheType,
  resolveMoeAwareTimeoutMs,
  resolveResidentNumCtx,
  reviewGitDiffHunkLocally,
} from '../core/local-gpu-engine.mjs';
import { computeDistillMaxInputChars, distillText } from '../core/gpu/gpu-distill.mjs';
import { BackgroundSentinel } from '../core/background-sentinel.mjs';
import { buildPanelUi } from '../core/panel-ui-builder.mjs';
import {
  loadState,
  resolveGpuContextTokensCeiling,
  sanitizeStatePatch,
  saveState,
} from '../sidecars/panel/lib/panel-state-skills.mjs';

registerSuiteLifecycle(test);

test('1. gpuContextTokens conditional clamping (65536 only at >=12GB + q4_0/auto), partial patches & gpuMoeOptIn strict boolean', () => {
  const ceil16 = { maxVramMb: 16384, maxRamBudgetMb: 16384, maxCpuThreads: 16 };
  const ceil24 = { maxVramMb: 24576, maxRamBudgetMb: 32768, maxCpuThreads: 24 };

  // Pure ceiling helper
  assert.equal(resolveGpuContextTokensCeiling(12288, 'auto'), 65536);
  assert.equal(resolveGpuContextTokensCeiling(16384, 'q4_0'), 65536);
  assert.equal(resolveGpuContextTokensCeiling(16384, 'q8_0'), 32768);
  assert.equal(resolveGpuContextTokensCeiling(8192, 'q4_0'), 32768);
  assert.equal(resolveGpuContextTokensCeiling(8192, 'auto'), 32768);

  // Key order independence: gpuContextTokens before gpuMaxVramMb
  const p64Auto = sanitizeStatePatch(
    { gpuContextTokens: 65536, gpuMaxVramMb: 16384, gpuKvCacheType: 'auto' },
    { ceilings: ceil16 }
  );
  assert.equal(p64Auto.gpuContextTokens, 65536);

  const p64Q4 = sanitizeStatePatch(
    { gpuContextTokens: 65536, gpuMaxVramMb: 12288, gpuKvCacheType: 'q4_0' },
    { ceilings: ceil16 }
  );
  assert.equal(p64Q4.gpuContextTokens, 65536);

  // Explicit q8_0 or <12GB VRAM strictly clamps to 32768
  const pQ8 = sanitizeStatePatch(
    { gpuContextTokens: 65536, gpuMaxVramMb: 24576, gpuKvCacheType: 'q8_0' },
    { ceilings: ceil24 }
  );
  assert.equal(pQ8.gpuContextTokens, 32768);

  const pLowVram = sanitizeStatePatch(
    { gpuContextTokens: 65536, gpuMaxVramMb: 8192, gpuKvCacheType: 'q4_0' },
    { ceilings: ceil16 }
  );
  assert.equal(pLowVram.gpuContextTokens, 32768);

  // 1-arg backward compatibility: default VRAM is 4096 -> clamps safely to 32768
  assert.equal(sanitizeStatePatch({ gpuContextTokens: 65536 }).gpuContextTokens, 32768);
  assert.equal(sanitizeStatePatch({ gpuContextTokens: 16384 }).gpuContextTokens, 16384);
  assert.equal(sanitizeStatePatch({ gpuContextTokens: 100 }).gpuContextTokens, 2048);

  // Partial patch transitions with currentState
  const allowPartial = sanitizeStatePatch(
    { gpuContextTokens: 65536 },
    { ceilings: ceil16, currentState: { gpuMaxVramMb: 16384, gpuKvCacheType: 'auto', gpuContextTokens: 16384 } }
  );
  assert.equal(allowPartial.gpuContextTokens, 65536);

  const clampOnQ8 = sanitizeStatePatch(
    { gpuKvCacheType: 'q8_0' },
    { ceilings: ceil16, currentState: { gpuMaxVramMb: 16384, gpuKvCacheType: 'auto', gpuContextTokens: 65536 } }
  );
  assert.equal(clampOnQ8.gpuKvCacheType, 'q8_0');
  assert.equal(clampOnQ8.gpuContextTokens, 32768);

  const clampOnLowVram = sanitizeStatePatch(
    { gpuMaxVramMb: 8192 },
    { ceilings: ceil16, currentState: { gpuMaxVramMb: 16384, gpuKvCacheType: 'q4_0', gpuContextTokens: 65536 } }
  );
  assert.equal(clampOnLowVram.gpuMaxVramMb, 8192);
  assert.equal(clampOnLowVram.gpuContextTokens, 32768);

  // gpuMoeOptIn strict boolean validation
  assert.equal(sanitizeStatePatch({ gpuMoeOptIn: true }).gpuMoeOptIn, true);
  assert.equal(sanitizeStatePatch({ gpuMoeOptIn: false }).gpuMoeOptIn, false);
  for (const badVal of ['true', 'false', '1', 1, 0, null, {}, []]) {
    const res = sanitizeStatePatch({ gpuMoeOptIn: badVal });
    assert.equal(Object.hasOwn(res, 'gpuMoeOptIn'), false, `Bad gpuMoeOptIn (${String(badVal)}) must be dropped`);
  }

  // Persisted saveState / loadState partial-patch lifecycle
  const tmpDir = makeTempDir('amr-moe-kv-state-');
  const statePath = path.join(tmpDir, 'router-state.json');
  const prevEnv = process.env.TUNNEL_TEST_STATE_PATH;
  process.env.TUNNEL_TEST_STATE_PATH = statePath;
  try {
    saveState({ gpuMaxVramMb: 16384, gpuKvCacheType: 'auto', gpuMoeOptIn: true }, { ceilings: ceil16 });
    const s1 = saveState({ gpuContextTokens: 65536 }, { ceilings: ceil16 });
    assert.equal(s1.gpuContextTokens, 65536, 'Partial patch setting 65536 on 16GB+auto state must preserve 65536');
    assert.equal(s1.gpuMoeOptIn, true);

    const loaded1 = loadState({ ceilings: ceil16 });
    assert.equal(loaded1.gpuContextTokens, 65536);

    // Switching KV to q8_0 must clamp existing 65536 down to 32768
    const s2 = saveState({ gpuKvCacheType: 'q8_0' }, { ceilings: ceil16 });
    assert.equal(s2.gpuKvCacheType, 'q8_0');
    assert.equal(s2.gpuContextTokens, 32768);

    // Re-enabling q4_0 + 65536, then lowering VRAM to 8192 must clamp to 32768
    const s3 = saveState({ gpuKvCacheType: 'q4_0', gpuContextTokens: 65536 }, { ceilings: ceil16 });
    assert.equal(s3.gpuContextTokens, 65536);
    const s4 = saveState({ gpuMaxVramMb: 8192 }, { ceilings: ceil16 });
    assert.equal(s4.gpuMaxVramMb, 8192);
    assert.equal(s4.gpuContextTokens, 32768);
  } finally {
    if (prevEnv === undefined) delete process.env.TUNNEL_TEST_STATE_PATH;
    else process.env.TUNNEL_TEST_STATE_PATH = prevEnv;
  }

  // Downstream loadGpuConfig + resolveResidentNumCtx + buildOllamaSpawnEnv must NOT wrongly clamp eligible 65536
  const cfgEligible = loadGpuConfig({
    gpuEnabled: true,
    gpuEndpoint: 'http://127.0.0.1:11434',
    gpuChatModel: 'qwen3.5:9b',
    gpuEmbedModel: 'qwen3-embedding:0.6b',
    gpuMaxVramMb: 16384,
    gpuKvCacheType: 'auto',
    gpuContextTokens: 65536,
  });
  assert.equal(cfgEligible.gpuContextTokens, 65536);
  assert.equal(resolveResidentNumCtx(cfgEligible), 65536);
  assert.equal(resolveEffectiveKvCacheType(cfgEligible, 65536), 'q4_0');

  const env64 = buildOllamaSpawnEnv(cfgEligible, '127.0.0.1:11434', {});
  assert.equal(env64.OLLAMA_CONTEXT_LENGTH, '65536');
  assert.equal(env64.OLLAMA_KV_CACHE_TYPE, 'q4_0');

  const cfgQ8Blocked = loadGpuConfig({
    gpuEnabled: true,
    gpuEndpoint: 'http://127.0.0.1:11434',
    gpuChatModel: 'qwen3.5:9b',
    gpuEmbedModel: 'qwen3-embedding:0.6b',
    gpuMaxVramMb: 16384,
    gpuKvCacheType: 'q8_0',
    gpuContextTokens: 65536,
  });
  assert.equal(cfgQ8Blocked.gpuContextTokens, 32768);
  assert.equal(resolveResidentNumCtx(cfgQ8Blocked), 16384);
});

test('2. resolveMoeAwareTimeoutMs: 1.8x capped <=90000 for opt-in MoE, unchanged for dense/opt-out, exports preserved', () => {
  assert.equal(resolveMoeAwareTimeoutMs, resolveMoeAwareTimeoutMsDirect);
  assert.equal(MOE_PREFILL_TIMEOUT_MULTIPLIER, 1.8);
  assert.equal(MOE_PREFILL_TIMEOUT_MAX_MS, 90_000);

  // Opt-in MoE models with gpuMoeOptIn=true get 1.8x capped at 90_000
  assert.equal(
    resolveMoeAwareTimeoutMs(12000, { gpuMoeOptIn: true, gpuChatModel: 'gemma4:26b' }),
    21600
  );
  assert.equal(
    resolveMoeAwareTimeoutMs(35000, { gpuMoeOptIn: true, gpuChatModel: 'qwen3.5:35b-a3b' }),
    63000
  );
  assert.equal(
    resolveMoeAwareTimeoutMs(55000, { gpuMoeOptIn: true, gpuChatModel: 'gemma4:26b' }),
    90000
  );
  assert.equal(
    resolveMoeAwareTimeoutMs(120000, { gpuMoeOptIn: true, gpuChatModel: 'gemma4:26b' }),
    90000
  );

  // Dense models remain untouched even when gpuMoeOptIn=true
  assert.equal(
    resolveMoeAwareTimeoutMs(35000, { gpuMoeOptIn: true, gpuChatModel: 'gemma4:12b' }),
    35000
  );
  assert.equal(
    resolveMoeAwareTimeoutMs(12000, { gpuMoeOptIn: true, gpuChatModel: 'qwen3.5:9b' }),
    12000
  );

  // MoE model with gpuMoeOptIn=false remains untouched
  assert.equal(
    resolveMoeAwareTimeoutMs(35000, { gpuMoeOptIn: false, gpuChatModel: 'gemma4:26b' }),
    35000
  );

  // Explicit modelName overrides cfg.gpuChatModel
  assert.equal(
    resolveMoeAwareTimeoutMs(10000, { gpuMoeOptIn: true, gpuChatModel: 'gemma4:12b' }, 'gemma4:26b'),
    18000
  );
  assert.equal(
    resolveMoeAwareTimeoutMs(10000, { gpuMoeOptIn: true, gpuChatModel: 'gemma4:26b' }, 'gemma4:12b'),
    10000
  );

  // Non-positive/invalid timeouts returned unchanged
  assert.equal(resolveMoeAwareTimeoutMs(0, { gpuMoeOptIn: true, gpuChatModel: 'gemma4:26b' }), 0);
  assert.equal(resolveMoeAwareTimeoutMs(-500, { gpuMoeOptIn: true, gpuChatModel: 'gemma4:26b' }), -500);

  // Existing local-gpu-engine.mjs facade exports remain 100% intact
  for (const expName of [
    'loadGpuConfig',
    'resolveResidentNumCtx',
    'resolveEffectiveKvCacheType',
    'resolveLlamaFitTargetMb',
    'resolveMoeAwareTimeoutMs',
    'diagnoseExternalOllamaDrift',
    'buildOllamaSpawnEnv',
    'evaluateMoeProfileGuardrails',
    'runMoePreflightBenchmark',
    'isCatalogModelOptInMoe',
    'distillText',
    'computeSafeNumCtx',
    'generateIdleModuleSymbolCard',
    'reviewGitDiffHunkLocally',
    'consolidateMemoryEpisodesLocally',
  ]) {
    assert.equal(typeof localGpuEngine[expName], 'function', `Expected export ${expName} in core/local-gpu-engine.mjs`);
  }
});

test('3. diagnoseExternalOllamaDrift: emits soft KV pressure warning on >=32768 + q4_0 + large external model without breaking hasDrift', () => {
  // Risk case: external Ollama with large model at 32768 + auto (effective q4_0) and unconfirmed q4_0
  const risk = diagnoseExternalOllamaDrift({
    cfg: {
      gpuChatModel: 'gemma4:12b',
      gpuEmbedModel: 'qwen3-embedding:0.6b',
      gpuMaxVramMb: 16384,
      gpuContextTokens: 32768,
      gpuKvCacheType: 'auto',
    },
    psModels: [
      { name: 'gemma4:12b', size_vram: Math.round(8.2 * 1024 ** 3), context_length: 32768 },
    ],
  });
  assert.equal(risk.expectedContextLength, 32768);
  assert.equal(risk.hasDrift, false, 'Soft KV pressure diagnostic must NOT break existing hasDrift semantics');
  assert.equal(risk.kvPressureRisk, true);
  assert.match(risk.kvPressureWarningRu, /q4_0/);
  assert.match(risk.kvPressureWarningRu, /gemma4:12b/);
  assert.match(risk.kvPressureWarningEn, /q4_0/);
  assert.match(risk.kvPressureWarningEn, /gemma4:12b/);

  // Quiet when q4_0 is confirmed
  const confirmed = diagnoseExternalOllamaDrift({
    cfg: {
      gpuChatModel: 'gemma4:12b',
      gpuEmbedModel: 'qwen3-embedding:0.6b',
      gpuMaxVramMb: 16384,
      gpuContextTokens: 65536,
      gpuKvCacheType: 'auto',
    },
    psModels: [
      { name: 'gemma4:12b', size_vram: Math.round(8.2 * 1024 ** 3), context_length: 65536 },
    ],
    kvCacheTypeConfirmed: 'q4_0',
  });
  assert.equal(confirmed.expectedContextLength, 65536);
  assert.equal(confirmed.kvPressureRisk, false);
  assert.equal(confirmed.kvPressureWarningRu, '');
  assert.equal(confirmed.kvPressureWarningEn, '');

  // Quiet when router-managed (isExternalOllama: false) without mismatching kvCacheTypeConfirmed
  const managed = diagnoseExternalOllamaDrift({
    cfg: {
      gpuChatModel: 'gemma4:12b',
      gpuEmbedModel: 'qwen3-embedding:0.6b',
      gpuMaxVramMb: 16384,
      gpuContextTokens: 32768,
      gpuKvCacheType: 'q4_0',
    },
    psModels: [
      { name: 'gemma4:12b', size_vram: Math.round(8.2 * 1024 ** 3), context_length: 32768 },
    ],
    isExternalOllama: false,
  });
  assert.equal(managed.kvPressureRisk, false);

  // Defect 3 regression: router-managed Ollama started with confirmed q8_0 MUST warn when context >=32768 expects q4_0
  const managedMismatch = diagnoseExternalOllamaDrift({
    cfg: {
      gpuChatModel: 'gemma4:12b',
      gpuEmbedModel: 'qwen3-embedding:0.6b',
      gpuMaxVramMb: 16384,
      gpuContextTokens: 32768,
      gpuKvCacheType: 'auto',
    },
    psModels: [
      { name: 'gemma4:12b', size_vram: Math.round(8.2 * 1024 ** 3), context_length: 32768 },
    ],
    isExternalOllama: false,
    kvCacheTypeConfirmed: 'q8_0',
  });
  assert.equal(managedMismatch.hasDrift, false);
  assert.equal(managedMismatch.kvPressureRisk, true);
  assert.match(managedMismatch.kvPressureWarningRu, /q8_0/);
  assert.match(managedMismatch.kvPressureWarningRu, /q4_0/);
  assert.match(managedMismatch.kvPressureWarningEn, /Restart Ollama/i);
  assert.match(managedMismatch.kvPressureWarningEn, /q4_0/);

  // Managed Ollama with confirmed q4_0 stays quiet
  const managedConfirmedQ4 = diagnoseExternalOllamaDrift({
    cfg: {
      gpuChatModel: 'gemma4:12b',
      gpuEmbedModel: 'qwen3-embedding:0.6b',
      gpuMaxVramMb: 16384,
      gpuContextTokens: 65536,
      gpuKvCacheType: 'auto',
    },
    psModels: [
      { name: 'gemma4:12b', size_vram: Math.round(8.2 * 1024 ** 3), context_length: 65536 },
    ],
    isExternalOllama: false,
    kvCacheTypeConfirmed: 'q4_0',
  });
  assert.equal(managedConfirmedQ4.kvPressureRisk, false);

  // Quiet when context < 32768
  const shortCtx = diagnoseExternalOllamaDrift({
    cfg: {
      gpuChatModel: 'gemma4:12b',
      gpuEmbedModel: 'qwen3-embedding:0.6b',
      gpuMaxVramMb: 16384,
      gpuContextTokens: 16384,
      gpuKvCacheType: 'auto',
    },
    psModels: [
      { name: 'gemma4:12b', size_vram: Math.round(8.2 * 1024 ** 3), context_length: 16384 },
    ],
  });
  assert.equal(shortCtx.kvPressureRisk, false);

  // Quiet when loaded model is small (<4096 MB)
  const smallModel = diagnoseExternalOllamaDrift({
    cfg: {
      gpuChatModel: 'qwen3:1.7b',
      gpuEmbedModel: 'qwen3-embedding:0.6b',
      gpuMaxVramMb: 16384,
      gpuContextTokens: 32768,
      gpuKvCacheType: 'q4_0',
    },
    psModels: [
      { name: 'qwen3:1.7b', size_vram: Math.round(1.5 * 1024 ** 3), context_length: 32768 },
    ],
  });
  assert.equal(smallModel.kvPressureRisk, false);
});

test('4. gpu-distill.mjs: proportional q4_0 char budget with hard cap + MoE-aware timeout strictly for opt-in MoE', async () => {
  // Pure char budget scaling
  const b16 = computeDistillMaxInputChars(16384, 450, { gpuKvCacheType: 'auto' });
  const b32Q8 = computeDistillMaxInputChars(32768, 450, { gpuKvCacheType: 'q8_0' });
  const b32Q4 = computeDistillMaxInputChars(32768, 450, { gpuKvCacheType: 'auto' });
  const b40Q4 = computeDistillMaxInputChars(40960, 450, { gpuKvCacheType: 'q4_0' });
  const b64Q4 = computeDistillMaxInputChars(65536, 450, { gpuKvCacheType: 'q4_0' });
  const bHugeQ4 = computeDistillMaxInputChars(131072, 450, { gpuKvCacheType: 'q4_0' });

  assert.equal(b16, 40128);
  assert.equal(b32Q8, 82726);
  assert.ok(b32Q4 > b32Q8, `32K q4_0 (${b32Q4}) must exceed 32K q8_0 (${b32Q8})`);
  assert.ok(b40Q4 > b32Q4, `40K q4_0 (${b40Q4}) must scale above 32K q4_0 (${b32Q4})`);
  assert.ok(b64Q4 > b40Q4, `64K q4_0 (${b64Q4}) must scale above 40K q4_0 (${b40Q4})`);
  assert.equal(b64Q4, 131072, '64K q4_0 must honor safe hard cap');
  assert.equal(bHugeQ4, 131072, 'Hard ceiling must prevent unbounded prefill');

  // distillText applies MoE-aware timeout ONLY for opt-in MoE + expands input chars at 65536 q4_0
  const bigLog = Array.from({ length: 2400 }, (_, i) => `L${i}: ${i % 2 === 0 ? 'ERROR fail' : 'info'} payload line ${'x'.repeat(58)}`).join('\n');
  assert.ok(bigLog.length > 150_000);

  let moeCapturedTimeout = 0;
  let moeCapturedPromptLen = 0;
  const moeRes = await distillText({
    text: bigLog,
    mode: 'error_log',
    timeoutMs: 25000,
    skipThermalGuard: true,
    cfgOverride: {
      gpuEnabled: true,
      gpuEndpoint: 'http://127.0.0.1:11434',
      gpuChatModel: 'gemma4:26b',
      gpuEmbedModel: 'qwen3-embedding:0.6b',
      gpuMaxVramMb: 16384,
      gpuContextTokens: 65536,
      gpuKvCacheType: 'auto',
      gpuMoeOptIn: true,
    },
    hwProbeFn: () => ({ available: true, vendor: 'nvidia', totalMb: 16384, freeMb: 14500 }),
    httpJsonFn: async (method, urlPath, body, reqTimeoutMs) => {
      if (method === 'GET' && urlPath === '/api/ps') {
        return { ok: true, data: { models: [{ name: 'gemma4:26b', size_vram: Math.round(13.5 * 1024 ** 3) }] } };
      }
      if (method === 'GET' && urlPath === '/api/tags') {
        return { ok: true, data: { models: [{ name: 'gemma4:26b', size: Math.round(14.5 * 1024 ** 3) }] } };
      }
      if (method === 'POST' && urlPath === '/api/chat') {
        moeCapturedTimeout = reqTimeoutMs;
        moeCapturedPromptLen = String(body?.messages?.[1]?.content || '').length;
        return { ok: true, data: { message: { content: '- Root error distilled' } } };
      }
      return { ok: false };
    },
  });
  assert.equal(moeRes.ok, true);
  assert.equal(moeRes.numCtx, 65536);
  assert.equal(moeCapturedTimeout, 45000, 'Warm MoE distill timeout must scale 25000 * 1.8 = 45000');
  assert.ok(moeCapturedPromptLen > 100_000 && moeCapturedPromptLen <= 132_000, `Prompt length (${moeCapturedPromptLen}) must use expanded q4_0 budget with hard cap`);

  let denseCapturedTimeout = 0;
  const denseRes = await distillText({
    text: 'Error: failed at app.mjs:10',
    mode: 'error_log',
    timeoutMs: 25000,
    skipThermalGuard: true,
    cfgOverride: {
      gpuEnabled: true,
      gpuEndpoint: 'http://127.0.0.1:11434',
      gpuChatModel: 'gemma4:12b',
      gpuEmbedModel: 'qwen3-embedding:0.6b',
      gpuMaxVramMb: 16384,
      gpuContextTokens: 16384,
      gpuMoeOptIn: true,
    },
    hwProbeFn: () => ({ available: true, vendor: 'nvidia', totalMb: 16384, freeMb: 14500 }),
    httpJsonFn: async (method, urlPath, _body, reqTimeoutMs) => {
      if (method === 'GET' && urlPath === '/api/ps') {
        return { ok: true, data: { models: [{ name: 'gemma4:12b', size_vram: Math.round(8.2 * 1024 ** 3) }] } };
      }
      if (method === 'GET' && urlPath === '/api/tags') {
        return { ok: true, data: { models: [{ name: 'gemma4:12b', size: Math.round(8.2 * 1024 ** 3) }] } };
      }
      if (method === 'POST' && urlPath === '/api/chat') {
        denseCapturedTimeout = reqTimeoutMs;
        return { ok: true, data: { message: { content: '- Dense summary' } } };
      }
      return { ok: false };
    },
  });
  assert.equal(denseRes.ok, true);
  assert.equal(denseCapturedTimeout, 25000, 'Dense model distill timeout must remain unmodified (25000)');

  // Defect 1a regression: strictTimeout: true must NEVER expand beyond strict budget even on opt-in MoE
  let strictMoeTimeout = 0;
  const strictMoeRes = await distillText({
    text: 'Error: strict timeout regression check',
    mode: 'error_log',
    timeoutMs: 12000,
    strictTimeout: true,
    skipThermalGuard: true,
    cfgOverride: {
      gpuEnabled: true,
      gpuEndpoint: 'http://127.0.0.1:11434',
      gpuChatModel: 'gemma4:26b',
      gpuEmbedModel: 'qwen3-embedding:0.6b',
      gpuMaxVramMb: 16384,
      gpuContextTokens: 16384,
      gpuMoeOptIn: true,
    },
    hwProbeFn: () => ({ available: true, vendor: 'nvidia', totalMb: 16384, freeMb: 14500 }),
    httpJsonFn: async (method, urlPath, _body, reqTimeoutMs) => {
      if (method === 'GET' && urlPath === '/api/ps') {
        return { ok: true, data: { models: [{ name: 'gemma4:26b', size_vram: Math.round(13.5 * 1024 ** 3) }] } };
      }
      if (method === 'GET' && urlPath === '/api/tags') {
        return { ok: true, data: { models: [{ name: 'gemma4:26b', size: Math.round(14.5 * 1024 ** 3) }] } };
      }
      if (method === 'POST' && urlPath === '/api/chat') {
        strictMoeTimeout = reqTimeoutMs;
        return { ok: true, data: { message: { content: '- Strict summary' } } };
      }
      return { ok: false };
    },
  });
  assert.equal(strictMoeRes.ok, true);
  assert.equal(strictMoeTimeout, 12000, 'strictTimeout: true must keep exact 12000ms timeout without MoE 1.8x expansion');

  // Defect 1b regression: explicit caller timeoutMs > 90000 must NEVER shrink down to 90000 on opt-in MoE
  let largeExplicitTimeout = 0;
  const largeExplicitRes = await distillText({
    text: 'Error: explicit 110s timeout regression check',
    mode: 'error_log',
    timeoutMs: 110000,
    strictTimeout: false,
    skipThermalGuard: true,
    cfgOverride: {
      gpuEnabled: true,
      gpuEndpoint: 'http://127.0.0.1:11434',
      gpuChatModel: 'gemma4:26b',
      gpuEmbedModel: 'qwen3-embedding:0.6b',
      gpuMaxVramMb: 16384,
      gpuContextTokens: 16384,
      gpuMoeOptIn: true,
    },
    hwProbeFn: () => ({ available: true, vendor: 'nvidia', totalMb: 16384, freeMb: 14500 }),
    httpJsonFn: async (method, urlPath, _body, reqTimeoutMs) => {
      if (method === 'GET' && urlPath === '/api/ps') {
        return { ok: true, data: { models: [{ name: 'gemma4:26b', size_vram: Math.round(13.5 * 1024 ** 3) }] } };
      }
      if (method === 'GET' && urlPath === '/api/tags') {
        return { ok: true, data: { models: [{ name: 'gemma4:26b', size: Math.round(14.5 * 1024 ** 3) }] } };
      }
      if (method === 'POST' && urlPath === '/api/chat') {
        largeExplicitTimeout = reqTimeoutMs;
        return { ok: true, data: { message: { content: '- Large timeout summary' } } };
      }
      return { ok: false };
    },
  });
  assert.equal(largeExplicitRes.ok, true);
  assert.equal(largeExplicitTimeout, 110000, 'Explicit timeoutMs=110000 must not be shrunk to 90000 on MoE');
});

test('5. BackgroundSentinel: MoE-aware timeout on background passes + instant P0 preemption / AbortController yield', async () => {
  const wsDir = makeTempDir('amr-moe-sentinel-ws-');
  const cacheDir = makeTempDir('amr-moe-sentinel-cache-');

  execFileSync('git', ['init'], { cwd: wsDir, windowsHide: true });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: wsDir, windowsHide: true });
  execFileSync('git', ['config', 'user.name', 'Test'], { cwd: wsDir, windowsHide: true });
  fs.writeFileSync(path.join(wsDir, 'mod.mjs'), 'export function calc(x) { return x + 1; }\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: wsDir, windowsHide: true });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: wsDir, windowsHide: true });
  fs.writeFileSync(path.join(wsDir, 'mod.mjs'), 'export function calc(x) { return x + 2; }\n', 'utf8');

  const sentinel = new BackgroundSentinel({ cacheDir });

  // 5a) Dense BugBot pass uses unmodified 12000 ms timeout; MoE BugBot pass uses 21600 ms
  let denseBugTimeout = 0;
  const denseBugRes = await sentinel.runIdleLocalBugBotPass(wsDir, null, {
    force: true,
    cfgOverride: {
      gpuEnabled: true,
      gpuEndpoint: 'http://127.0.0.1:11434',
      gpuChatModel: 'gemma4:12b',
      gpuEmbedModel: 'qwen3-embedding:0.6b',
      gpuMoeOptIn: true,
    },
    httpJsonFn: async (_m, urlPath, _body, reqTimeoutMs) => {
      if (urlPath === '/api/chat') {
        denseBugTimeout = reqTimeoutMs;
        return { ok: true, data: { message: { content: '{"findings":[]}' } } };
      }
      return { ok: true, data: {} };
    },
  });
  assert.equal(denseBugRes.ok, true);
  assert.equal(denseBugTimeout, 12000);

  let moeBugTimeout = 0;
  const moeBugRes = await sentinel.runIdleLocalBugBotPass(wsDir, null, {
    force: true,
    cfgOverride: {
      gpuEnabled: true,
      gpuEndpoint: 'http://127.0.0.1:11434',
      gpuChatModel: 'gemma4:26b',
      gpuEmbedModel: 'qwen3-embedding:0.6b',
      gpuMoeOptIn: true,
    },
    httpJsonFn: async (_m, urlPath, _body, reqTimeoutMs) => {
      if (urlPath === '/api/chat') {
        moeBugTimeout = reqTimeoutMs;
        return { ok: true, data: { message: { content: '{"findings":[]}' } } };
      }
      return { ok: true, data: {} };
    },
  });
  assert.equal(moeBugRes.ok, true);
  assert.equal(moeBugTimeout, 21600);

  // 5b) CRITICAL: P0 foreground preemption immediately aborts in-flight MoE Symbol Cards pass (<500ms, never waits 16200ms)
  let inFlightMoeTimeout = 0;
  let signalAborted = false;
  const t0 = Date.now();
  const pendingPass = sentinel.runIdleSymbolCardsPass(wsDir, null, {
    force: true,
    cfgOverride: {
      gpuEnabled: true,
      gpuEndpoint: 'http://127.0.0.1:11434',
      gpuChatModel: 'gemma4:26b',
      gpuEmbedModel: 'qwen3-embedding:0.6b',
      gpuMoeOptIn: true,
    },
    httpJsonFn: (_m, urlPath, _body, reqTimeoutMs, _ep, reqOpts) => {
      if (urlPath !== '/api/chat') return Promise.resolve({ ok: true, data: {} });
      inFlightMoeTimeout = reqTimeoutMs;
      return new Promise((resolveReq) => {
        const sig = reqOpts?.signal;
        if (sig?.aborted) {
          signalAborted = true;
          return resolveReq({ ok: false, aborted: true, error: 'Ollama request aborted' });
        }
        const timer = setTimeout(() => {
          resolveReq({ ok: false, error: 'Should have been preempted before timeout' });
        }, reqTimeoutMs);
        if (sig && typeof sig.addEventListener === 'function') {
          sig.addEventListener(
            'abort',
            () => {
              signalAborted = true;
              clearTimeout(timer);
              resolveReq({ ok: false, aborted: true, error: 'Ollama request aborted' });
            },
            { once: true }
          );
        }
      });
    },
  });

  // Wait briefly for in-flight request to start, then fire P0 foreground lease preemption
  await new Promise((r) => setTimeout(r, 35));
  preemptBackgroundGpuWork('p0_interactive_test', { leaseMs: 2500 });
  const abortedRes = await pendingPass;
  const elapsedMs = Date.now() - t0;

  assert.equal(inFlightMoeTimeout, 16200, 'MoE Symbol Cards pass must receive 9000 * 1.8 = 16200ms timeout');
  assert.equal(signalAborted, true, 'AbortController signal must fire immediately on P0 preemption');
  assert.equal(abortedRes.aborted, true);
  assert.ok(elapsedMs < 1500, `P0 preemption must abort immediately without waiting for MoE timeout (took ${elapsedMs}ms)`);

  // Subsequent non-forced pass while sentinel P0 lease is active must immediately yield
  sentinel.preempt('p0_lease_guard_test', { leaseMs: 2500 });
  const skippedP0 = await sentinel.runIdleSymbolCardsPass(wsDir, null, {
    cfgOverride: {
      gpuEnabled: true,
      gpuEndpoint: 'http://127.0.0.1:11434',
      gpuChatModel: 'gemma4:26b',
      gpuEmbedModel: 'qwen3-embedding:0.6b',
      gpuMoeOptIn: true,
    },
    httpJsonFn: async () => {
      throw new Error('Must not call Ollama while P0 foreground lease is active');
    },
  });
  assert.equal(skippedP0.skippedP0Lease, true);
  sentinel.p0LeaseUntilTs = 0;
  releaseForegroundGpuLease();

  // Defect 4 regression: gpu-critic-chat background helpers allow MoE-expanded timeouts up to 90000ms (not clipped at 60000ms)
  const moeCfg = {
    gpuEnabled: true,
    gpuEndpoint: 'http://127.0.0.1:11434',
    gpuChatModel: 'gemma4:26b',
    gpuEmbedModel: 'qwen3-embedding:0.6b',
    gpuMoeOptIn: true,
  };
  let bugHighTimeout = 0;
  const bugHighRes = await reviewGitDiffHunkLocally({
    relPath: 'mod.mjs',
    diffText: '+export const x = 2;',
    timeoutMs: 81000,
    cfgOverride: moeCfg,
    httpJsonFn: async (_m, urlPath, _body, reqTimeoutMs) => {
      if (urlPath === '/api/chat') {
        bugHighTimeout = reqTimeoutMs;
        return { ok: true, data: { message: { content: '{"findings":[]}' } } };
      }
      return { ok: true, data: {} };
    },
  });
  assert.equal(bugHighRes.ok, true);
  assert.equal(bugHighTimeout, 81000, 'reviewGitDiffHunkLocally must not clip 81000ms down to 60000ms');

  let cardHighTimeout = 0;
  const cardHighRes = await generateIdleModuleSymbolCard({
    relPath: 'mod.mjs',
    codeText: 'export function calc(x) { return x + 2; }',
    exportedSymbols: ['calc'],
    timeoutMs: 84000,
    cfgOverride: moeCfg,
    httpJsonFn: async (_m, urlPath, _body, reqTimeoutMs) => {
      if (urlPath === '/api/chat') {
        cardHighTimeout = reqTimeoutMs;
        return { ok: true, data: { message: { content: '{"purposeRu":"Калькулятор","purposeEn":"Calc","keyContracts":"calc(x)"}' } } };
      }
      return { ok: true, data: {} };
    },
  });
  assert.equal(cardHighRes.ok, true);
  assert.equal(cardHighTimeout, 84000, 'generateIdleModuleSymbolCard must not clip 84000ms down to 60000ms');

  let sleepHighTimeout = 0;
  const sleepHighRes = await consolidateMemoryEpisodesLocally({
    episodes: [{ title: 'MoE timeout', summary: 'Verify 90s ceiling in mod.mjs', touchedFiles: ['mod.mjs'] }],
    timeoutMs: 120000,
    cfgOverride: moeCfg,
    httpJsonFn: async (_m, urlPath, _body, reqTimeoutMs) => {
      if (urlPath === '/api/chat') {
        sleepHighTimeout = reqTimeoutMs;
        return { ok: true, data: { message: { content: '{"instincts":[]}' } } };
      }
      return { ok: true, data: {} };
    },
  });
  assert.equal(sleepHighRes.ok, true);
  assert.equal(sleepHighTimeout, 90000, 'consolidateMemoryEpisodesLocally must cap at MOE_PREFILL_TIMEOUT_MAX_MS (90000ms)');
});

test('6. Panel UI bundle: check:ui clean, RU/EN MoE TTFT & q4_0 badges present, zero syntax/TDZ errors', () => {
  const checkRes = buildPanelUi({ repoRoot: ROOT_DIR, checkOnly: true });
  assert.equal(checkRes.ok, true);
  assert.equal(checkRes.changed, false, 'sidecars/panel/ui.html must be up-to-date with ui-src');

  const uiHtml = fs.readFileSync(path.join(ROOT_DIR, 'sidecars', 'panel', 'ui.html'), 'utf8');
  assert.ok(uiHtml.includes('id="chk-gpuMoeOptIn"'), 'ui.html must include #chk-gpuMoeOptIn');
  assert.ok(uiHtml.includes('id="sel-gpuKvCacheType"'), 'ui.html must include #sel-gpuKvCacheType');
  assert.ok(uiHtml.includes('id="gpuMoeTtftBadge"'), 'ui.html must include #gpuMoeTtftBadge');
  assert.ok(uiHtml.includes('id="gpuKvQ4Badge"'), 'ui.html must include #gpuKvQ4Badge');
  assert.ok(uiHtml.includes('id="inp-gpuContextTokens"') && uiHtml.includes('max="65536"'), 'ui.html must allow max="65536" on #inp-gpuContextTokens');
  assert.ok(uiHtml.includes('TTFT первого префилла'), 'ui.html must include RU MoE TTFT warning');
  assert.ok(uiHtml.includes('first-prefill TTFT'), 'ui.html must include EN MoE TTFT warning');
  assert.ok(uiHtml.includes('авто-квантование KV-кэша q4_0'), 'ui.html must include RU q4_0 indicator');
  assert.ok(uiHtml.includes('automatic q4_0 KV-cache quantization'), 'ui.html must include EN q4_0 indicator');
  assert.ok(
    uiHtml.includes("document.addEventListener('input'") && uiHtml.includes("target.id !== 'inp-gpuContextTokens'"),
    'ui.html must bind live input event listener on #inp-gpuContextTokens'
  );

  // Compile extracted inline script via vm.Script to verify zero syntax errors
  const scriptMatches = Array.from(uiHtml.matchAll(/<script\b[^>]*>([\s\S]*?)<\/script>/gi));
  assert.ok(scriptMatches.length >= 1, 'ui.html must contain compiled inline script');
  const scriptCode = scriptMatches[scriptMatches.length - 1][1];
  assert.doesNotThrow(() => new vm.Script(scriptCode, { filename: 'sidecars/panel/ui.html' }));

  // Lightweight harness to verify syncGpuTuningBadges & setGpuKvCacheType behavior in RU & EN without TDZ
  const makeEl = (id, value = '') => ({
    id,
    value,
    max: '32768',
    checked: false,
    textContent: '',
    style: { display: 'none' },
  });
  const els = new Map([
    ['sel-gpuKvCacheType', makeEl('sel-gpuKvCacheType', 'auto')],
    ['inp-gpuContextTokens', makeEl('inp-gpuContextTokens', '65536')],
    ['gpuMoeTtftBadge', makeEl('gpuMoeTtftBadge')],
    ['gpuKvQ4Badge', makeEl('gpuKvQ4Badge')],
  ]);
  let lang = 'ru';
  const sentPatches = [];
  const fnSliceMatch = scriptCode.match(
    /function resolveClientGpuContextTokensCeiling\([\s\S]*?function setGpuKvCacheType\([\s\S]*?\n    \}/
  );
  assert.ok(fnSliceMatch, 'Compiled ui.html script must define resolveClientGpuContextTokensCeiling, syncGpuTuningBadges & setGpuKvCacheType');

  const sandbox = {
    document: {
      activeElement: null,
      getElementById: (id) => els.get(id) || null,
    },
    currentHardwareCeilings: { maxVramMb: 16384 },
    currentState: { gpuMaxVramMb: 16384, gpuKvCacheType: 'auto', gpuContextTokens: 65536, gpuMoeOptIn: true },
    L: (ru, en) => (lang === 'ru' ? ru : en),
    updateState: (p) => { sentPatches.push(p); },
  };
  vm.runInNewContext(`${fnSliceMatch[0]}\nthis.__exports = { resolveClientGpuContextTokensCeiling, resolveClientEffectiveVramCapMb, syncGpuTuningBadges, setGpuKvCacheType };`, sandbox);

  // Eligible 16GB + auto + 65536 + MoE on -> both badges shown in RU
  sandbox.__exports.syncGpuTuningBadges(sandbox.currentState, {}, 16384);
  assert.equal(els.get('inp-gpuContextTokens').max, '65536');
  assert.equal(els.get('gpuMoeTtftBadge').style.display, 'block');
  assert.match(els.get('gpuMoeTtftBadge').textContent, /TTFT/);
  assert.equal(els.get('gpuKvQ4Badge').style.display, 'block');
  assert.match(els.get('gpuKvQ4Badge').textContent, /q4_0/);

  // Switch to EN -> both badges update to English
  lang = 'en';
  sandbox.__exports.syncGpuTuningBadges(sandbox.currentState, {}, 16384);
  assert.match(els.get('gpuMoeTtftBadge').textContent, /first-prefill TTFT/);
  assert.match(els.get('gpuKvQ4Badge').textContent, /4× VRAM context savings/);

  // Defect 5a regression: setGpuKvCacheType('q8_0') clamps unsaved inp-gpuContextTokens.value='65536' down to '32768'
  sandbox.currentState = { gpuMaxVramMb: 16384, gpuKvCacheType: 'auto', gpuContextTokens: 16384, gpuMoeOptIn: false };
  els.get('inp-gpuContextTokens').value = '65536';
  els.get('sel-gpuKvCacheType').value = 'q8_0';
  sandbox.__exports.setGpuKvCacheType('q8_0');
  assert.equal(els.get('inp-gpuContextTokens').max, '32768');
  assert.equal(els.get('inp-gpuContextTokens').value, '32768', 'Unsaved input value >32768 must clamp immediately on q8_0 switch');
  assert.equal(els.get('gpuKvQ4Badge').style.display, 'none');

  // Defect 5b & 5c regression: currentHardwareCeilings.maxVramMb caps stale state VRAM & clamps empty-input fallback
  sandbox.currentHardwareCeilings = { maxVramMb: 8192 };
  sandbox.currentState = { gpuMaxVramMb: 16384, gpuKvCacheType: 'auto', gpuContextTokens: 65536, gpuMoeOptIn: false };
  els.get('sel-gpuKvCacheType').value = 'auto';
  els.get('inp-gpuContextTokens').value = '';
  sandbox.__exports.syncGpuTuningBadges(sandbox.currentState, {});
  assert.equal(els.get('inp-gpuContextTokens').max, '32768', 'Hardware ceiling 8192MB must cap maxAllowedCtx to 32768');
  assert.equal(els.get('gpuKvQ4Badge').style.display, 'none', 'Empty input fallback must be clamped by maxAllowedCtx so q4_0 badge stays hidden');
});

test('7. Defect 2 regression: managedOllamaOrigin/KvCacheType initialized cleanly & cleared on unreachable Ollama disconnect', async () => {
  assert.equal(Object.hasOwn(gpuRuntime, 'managedOllamaOrigin'), true);
  assert.equal(Object.hasOwn(gpuRuntime, 'managedOllamaKvCacheType'), true);

  const prevStateEnv = process.env.TUNNEL_TEST_STATE_PATH;
  const prevOrigin = gpuRuntime.managedOllamaOrigin;
  const prevKv = gpuRuntime.managedOllamaKvCacheType;
  const tmpDir = makeTempDir('amr-managed-ollama-clear-');
  const statePath = path.join(tmpDir, 'router-state.json');
  const deadOrigin = 'http://127.0.0.1:1';
  fs.writeFileSync(
    statePath,
    JSON.stringify({
      gpuEnabled: true,
      gpuAutoStart: false,
      gpuEndpoint: deadOrigin,
      gpuMaxVramMb: 16384,
      gpuContextTokens: 32768,
      gpuKvCacheType: 'auto',
      gpuChatModel: 'gemma4:12b',
      gpuEmbedModel: 'qwen3-embedding:0.6b',
    }),
    'utf8'
  );
  process.env.TUNNEL_TEST_STATE_PATH = statePath;
  gpuRuntime.managedOllamaOrigin = deadOrigin;
  gpuRuntime.managedOllamaKvCacheType = 'q4_0';

  try {
    const snap = await getGpuStatusSnapshot({ probeTimeoutMs: 350 });
    assert.equal(snap.ollama.running, false);
    assert.equal(gpuRuntime.managedOllamaOrigin, '', 'Disconnect/ECONNREFUSED must clear stale managedOllamaOrigin');
    assert.equal(gpuRuntime.managedOllamaKvCacheType, '', 'Disconnect/ECONNREFUSED must clear stale managedOllamaKvCacheType');
  } finally {
    if (prevStateEnv === undefined) delete process.env.TUNNEL_TEST_STATE_PATH;
    else process.env.TUNNEL_TEST_STATE_PATH = prevStateEnv;
    gpuRuntime.managedOllamaOrigin = prevOrigin;
    gpuRuntime.managedOllamaKvCacheType = prevKv;
  }
});
