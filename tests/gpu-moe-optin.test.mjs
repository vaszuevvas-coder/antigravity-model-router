import test from 'node:test';
import assert from 'node:assert/strict';
import { ROOT_DIR, registerSuiteLifecycle } from './helpers/router-test-env.mjs';
import { DEFAULT_GPU_CONFIG, loadGpuConfig } from '../core/gpu/gpu-shared-state.mjs';
import {
  clearModelCatalogMemoryCache,
  isCatalogModelOptInMoe,
  loadBundledModelCatalog,
  selectDowngradeModelFromCatalog,
  selectOptimalModelPairFromCatalog,
} from '../core/gpu/gpu-model-catalog.mjs';
import {
  buildGpuCascadeBundleForHardware,
  recommendHardwareSettings,
  resolveGpuModelPairForVramCap,
} from '../core/hardware-profiler.mjs';
import {
  MOE_MIN_FREE_DISK_GB,
  MOE_MIN_FREE_RAM_MB,
  MOE_MIN_VRAM_CAP_MB,
  MOE_PREFLIGHT_MIN_DECODE_TPS,
  MOE_PREFLIGHT_MIN_PREFILL_TPS,
  buildOllamaSpawnEnv,
  evaluateMoeProfileGuardrails,
  probeFreeDiskGbSync,
  resolveLlamaFitTargetMb,
  runMoePreflightBenchmark,
  verifyPulledModelRealityCheck,
} from '../core/local-gpu-engine.mjs';
import { ALLOWED_STATE_KEYS, DEFAULT_STATE } from '../sidecars/panel/lib/panel-state-skills.mjs';

registerSuiteLifecycle(test);

test('1. Guardrails 1 & 6: gpuMoeOptIn defaults to false and optInOnly MoE models are isolated from auto-selection', () => {
  assert.equal(DEFAULT_GPU_CONFIG.gpuMoeOptIn, false);
  assert.equal(DEFAULT_STATE.gpuMoeOptIn, false);
  assert.equal(ALLOWED_STATE_KEYS.has('gpuMoeOptIn'), true);
  assert.equal(loadGpuConfig({}).gpuMoeOptIn, false);
  assert.equal(loadGpuConfig({ gpuMoeOptIn: true }).gpuMoeOptIn, true);

  clearModelCatalogMemoryCache();
  const bundled = loadBundledModelCatalog(ROOT_DIR);
  const gemma26 = bundled.chatModels.find((m) => m.tag === 'gemma4:26b');
  const qwen35Moe = bundled.chatModels.find((m) => m.tag === 'qwen3.5:35b-a3b');
  assert.ok(gemma26 && gemma26.optInOnly === true && gemma26.architecture === 'moe');
  assert.ok(qwen35Moe && qwen35Moe.optInOnly === true && qwen35Moe.architecture === 'moe');
  assert.equal(isCatalogModelOptInMoe('gemma4:26b', bundled), true);
  assert.equal(isCatalogModelOptInMoe('qwen3.5:35b-a3b', bundled), true);
  assert.equal(isCatalogModelOptInMoe('gemma4:12b', bundled), false);

  // Even on 16 GB / 24 GB VRAM with MoE downloaded, default auto-selection NEVER picks optInOnly MoE
  for (const cap of [12288, 14336, 16384, 20480, 24576]) {
    const pair = resolveGpuModelPairForVramCap(cap, {
      catalog: bundled,
      backendHint: 'cuda',
      downloadedModels: ['gemma4:26b', 'qwen3.5:35b-a3b', 'qwen3-embedding:0.6b', 'qwen3-embedding:4b'],
    });
    assert.equal(pair.isOptInMoe, false);
    assert.equal(isCatalogModelOptInMoe(pair.gpuChatModel, bundled), false);
  }

  // Hardware auto-recommendation and cascade bundle NEVER auto-enable or auto-pull MoE
  const rec = recommendHardwareSettings({
    system: { logicalCores: 16, totalRamMb: 65536, freeRamMb: 48000 },
    gpu: { available: true, vendor: 'nvidia', isDiscrete: true, totalMb: 16376, backendHint: 'cuda' },
    ollama: { installed: true, running: true, downloadedModels: [] },
    catalog: bundled,
  });
  assert.equal(isCatalogModelOptInMoe(rec.recommendedPatch.gpuChatModel, bundled), false);
  assert.notEqual(rec.recommendedPatch.gpuMoeOptIn, true);

  const cascade = buildGpuCascadeBundleForHardware(24576, { catalog: bundled });
  assert.equal(cascade.models.some((m) => isCatalogModelOptInMoe(m.name, bundled)), false);

  // Downgrade from MoE ALWAYS targets a dense model (never another optInOnly MoE)
  const downgrade = selectDowngradeModelFromCatalog({
    currentModel: 'gemma4:26b',
    role: 'chat',
    vramCapMb: 14336,
    catalog: bundled,
  });
  assert.ok(downgrade);
  assert.equal(isCatalogModelOptInMoe(downgrade, bundled), false);
  assert.equal(downgrade.tag, 'gemma4:12b');
});

test('2. Guardrail 2: Native Ollama LLAMA_ARG_FIT env activates strictly on gpuMoeOptIn=true without changing dense mode', () => {
  const denseEnv = buildOllamaSpawnEnv({ gpuMaxVramMb: 16384, gpuContextTokens: 16384 }, '127.0.0.1:11434', {});
  assert.equal(denseEnv.LLAMA_ARG_FIT, undefined);
  assert.equal(denseEnv.LLAMA_ARG_FIT_TARGET, '1024');
  assert.equal(resolveLlamaFitTargetMb({ gpuMaxVramMb: 16384, gpuMoeOptIn: false }), 1024);

  const moeEnv = buildOllamaSpawnEnv(
    { gpuMaxVramMb: 16384, gpuContextTokens: 16384, gpuMoeOptIn: true, gpuChatModel: 'gemma4:26b' },
    '127.0.0.1:11434',
    {}
  );
  assert.equal(moeEnv.LLAMA_ARG_FIT, 'on');
  assert.equal(moeEnv.LLAMA_ARG_FIT_TARGET, '1536');
  assert.equal(resolveLlamaFitTargetMb({ gpuMaxVramMb: 14336, gpuMoeOptIn: true }), 1536);

  // Respect explicit user override of LLAMA_ARG_FIT
  const customFitEnv = buildOllamaSpawnEnv(
    { gpuMaxVramMb: 16384, gpuMoeOptIn: true },
    '127.0.0.1:11434',
    { LLAMA_ARG_FIT: 'off' }
  );
  assert.equal(customFitEnv.LLAMA_ARG_FIT, 'off');
});

test('3. Guardrails 3 & 4: Hardware floor (14336 VRAM / 24000 RAM / 20 GB disk) and embedder pairing warning', () => {
  const bundled = loadBundledModelCatalog(ROOT_DIR);

  assert.equal(MOE_MIN_VRAM_CAP_MB, 14336);
  assert.equal(MOE_MIN_FREE_RAM_MB, 24000);
  assert.equal(MOE_MIN_FREE_DISK_GB, 20);
  assert.ok(probeFreeDiskGbSync(ROOT_DIR) >= 0);

  // Fails when opt-in is false even on strong hardware
  const optOut = evaluateMoeProfileGuardrails({
    cfg: { gpuMoeOptIn: false, gpuMaxVramMb: 16384, gpuChatModel: 'gemma4:26b', gpuEmbedModel: 'qwen3-embedding:0.6b' },
    freeRamMb: 40000,
    freeDiskGb: 80,
    catalog: bundled,
  });
  assert.equal(optOut.eligible, false);
  assert.equal(optOut.hardwarePassed, true);
  assert.ok(optOut.blockedReasons.includes('opt_in_disabled'));

  // Fails when any single hardware floor is unmet
  const lowVram = evaluateMoeProfileGuardrails({
    cfg: { gpuMoeOptIn: true, gpuMaxVramMb: 12288, gpuChatModel: 'gemma4:26b', gpuEmbedModel: 'qwen3-embedding:0.6b' },
    freeRamMb: 40000,
    freeDiskGb: 80,
    catalog: bundled,
  });
  assert.equal(lowVram.eligible, false);
  assert.deepEqual(lowVram.hardwareBlockedReasons, ['vram_below_floor']);

  const lowRam = evaluateMoeProfileGuardrails({
    cfg: { gpuMoeOptIn: true, gpuMaxVramMb: 14336, gpuChatModel: 'gemma4:26b', gpuEmbedModel: 'qwen3-embedding:0.6b' },
    freeRamMb: 18000,
    freeDiskGb: 80,
    catalog: bundled,
  });
  assert.equal(lowRam.eligible, false);
  assert.deepEqual(lowRam.hardwareBlockedReasons, ['ram_below_floor']);

  const lowDisk = evaluateMoeProfileGuardrails({
    cfg: { gpuMoeOptIn: true, gpuMaxVramMb: 14336, gpuChatModel: 'gemma4:26b', gpuEmbedModel: 'qwen3-embedding:0.6b' },
    freeRamMb: 32000,
    freeDiskGb: 12,
    catalog: bundled,
  });
  assert.equal(lowDisk.eligible, false);
  assert.deepEqual(lowDisk.hardwareBlockedReasons, ['disk_below_floor']);

  // Guardrail 4: on 16 GB VRAM, 4b embedder emits explicit RAM-spill warning and recommends qwen3-embedding:0.6b
  const spillWarn = evaluateMoeProfileGuardrails({
    cfg: { gpuMoeOptIn: true, gpuMaxVramMb: 14336, gpuChatModel: 'gemma4:26b', gpuEmbedModel: 'qwen3-embedding:4b' },
    freeRamMb: 32000,
    freeDiskGb: 60,
    catalog: bundled,
    lang: 'ru',
  });
  assert.equal(spillWarn.eligible, true);
  assert.equal(spillWarn.embedderCheck.spillRisk, true);
  assert.equal(spillWarn.embedderCheck.recommendedEmbedModel, 'qwen3-embedding:0.6b');
  assert.match(spillWarn.embedderCheck.warningRu, /спилл/i);
  assert.match(spillWarn.embedderCheck.warningEn, /RAM spill/i);

  // With qwen3-embedding:0.6b there is no embedder spill warning
  const cleanPairCheck = evaluateMoeProfileGuardrails({
    cfg: { gpuMoeOptIn: true, gpuMaxVramMb: 14336, gpuChatModel: 'gemma4:26b', gpuEmbedModel: 'qwen3-embedding:0.6b' },
    freeRamMb: 32000,
    freeDiskGb: 60,
    catalog: bundled,
  });
  assert.equal(cleanPairCheck.eligible, true);
  assert.equal(cleanPairCheck.embedderCheck.spillRisk, false);

  // Explicit opt-in pair solver on 14336 MB cap picks gemma4:26b + qwen3-embedding:0.6b when hardware passes
  const moePair = selectOptimalModelPairFromCatalog(bundled, {
    vramCapMb: 14336,
    backendHint: 'cuda',
    gpuMoeOptIn: true,
    freeRamMb: 32000,
    freeDiskGb: 60,
  });
  assert.equal(moePair.isOptInMoe, true);
  assert.equal(moePair.gpuChatModel, 'gemma4:26b');
  assert.equal(moePair.gpuEmbedModel, 'qwen3-embedding:0.6b');

  // If RAM is below 24000 even with gpuMoeOptIn: true, solver falls back to dense pair
  const blockedPair = selectOptimalModelPairFromCatalog(bundled, {
    vramCapMb: 14336,
    backendHint: 'cuda',
    gpuMoeOptIn: true,
    freeRamMb: 16000,
    freeDiskGb: 60,
  });
  assert.equal(blockedPair.isOptInMoe, false);
  assert.equal(blockedPair.gpuChatModel, 'gemma4:12b');
});

test('4. Guardrail 5: Pre-Flight Live Benchmark enforces decode>=25 & prefill>=120 tok/s and auto-rolls back on fail/timeout', async () => {
  assert.equal(MOE_PREFLIGHT_MIN_DECODE_TPS, 25);
  assert.equal(MOE_PREFLIGHT_MIN_PREFILL_TPS, 120);
  const bundled = loadBundledModelCatalog(ROOT_DIR);
  const baseCfg = {
    gpuEnabled: true,
    gpuMoeOptIn: true,
    gpuMaxVramMb: 14336,
    gpuChatModel: 'gemma4:26b',
    gpuEmbedModel: 'qwen3-embedding:0.6b',
  };

  // A) Passing benchmark (decode 38 tok/s, prefill 240 tok/s)
  let rollbackCalls = 0;
  const passReport = await runMoePreflightBenchmark({
    modelName: 'gemma4:26b',
    cfg: baseCfg,
    freeRamMb: 36000,
    freeDiskGb: 80,
    catalog: bundled,
    persist: false,
    onRollback: () => {
      rollbackCalls += 1;
    },
    httpJsonFn: async (method, urlPath) => {
      if (urlPath === '/api/generate') {
        return {
          ok: true,
          data: {
            response: 'It evicts oldest entries until total bytes fit maxBytes.',
            prompt_eval_count: 120,
            prompt_eval_duration: 0.5e9, // 240 tok/s
            eval_count: 19,
            eval_duration: 0.5e9, // 38 tok/s
          },
        };
      }
      if (urlPath === '/api/ps') {
        return {
          ok: true,
          data: {
            models: [{ name: 'gemma4:26b', size: 18 * 1024 ** 3, size_vram: 12 * 1024 ** 3 }],
          },
        };
      }
      return { ok: false, error: 'unexpected' };
    },
  });
  assert.equal(passReport.ok, true);
  assert.equal(passReport.passed, true);
  assert.equal(passReport.status, 'passed');
  assert.equal(passReport.decodeTokPerSec, 38);
  assert.equal(passReport.prefillTokPerSec, 240);
  assert.equal(passReport.rollbackApplied, false);
  assert.equal(rollbackCalls, 0);

  // B) Slow decode (<25 tok/s) triggers auto-rollback to dense pair
  let appliedPatch = null;
  const slowDecodeReport = await runMoePreflightBenchmark({
    modelName: 'gemma4:26b',
    cfg: baseCfg,
    freeRamMb: 36000,
    freeDiskGb: 80,
    catalog: bundled,
    persist: false,
    onRollback: (patch) => {
      appliedPatch = patch;
    },
    httpJsonFn: async (method, urlPath) => {
      if (urlPath === '/api/generate') {
        return {
          ok: true,
          data: {
            response: 'Slow.',
            prompt_eval_count: 160,
            prompt_eval_duration: 1e9, // 160 tok/s (ok)
            eval_count: 14,
            eval_duration: 1e9, // 14 tok/s (<25)
          },
        };
      }
      return { ok: true, data: { models: [] } };
    },
  });
  assert.equal(slowDecodeReport.ok, false);
  assert.equal(slowDecodeReport.passed, false);
  assert.equal(slowDecodeReport.status, 'slow_decode');
  assert.equal(slowDecodeReport.rollbackRecommended, true);
  assert.equal(slowDecodeReport.rollbackApplied, true);
  assert.ok(appliedPatch);
  assert.equal(appliedPatch.gpuMoeOptIn, false);
  assert.equal(isCatalogModelOptInMoe(appliedPatch.gpuChatModel, bundled), false);
  assert.equal(appliedPatch.gpuChatModel, 'gemma4:12b');

  // C) Slow prefill (<120 tok/s) triggers auto-rollback to dense pair
  let prefillPatch = null;
  const slowPrefillReport = await runMoePreflightBenchmark({
    modelName: 'qwen3.5:35b-a3b',
    cfg: baseCfg,
    freeRamMb: 36000,
    freeDiskGb: 80,
    catalog: bundled,
    persist: false,
    onRollback: (patch) => {
      prefillPatch = patch;
    },
    httpJsonFn: async (method, urlPath) => {
      if (urlPath === '/api/generate') {
        return {
          ok: true,
          data: {
            response: 'Slow prefill.',
            prompt_eval_count: 80,
            prompt_eval_duration: 1e9, // 80 tok/s (<120)
            eval_count: 35,
            eval_duration: 1e9, // 35 tok/s (>=25)
          },
        };
      }
      return { ok: true, data: { models: [] } };
    },
  });
  assert.equal(slowPrefillReport.passed, false);
  assert.equal(slowPrefillReport.status, 'slow_prefill');
  assert.equal(slowPrefillReport.rollbackApplied, true);
  assert.equal(prefillPatch.gpuMoeOptIn, false);
  assert.equal(prefillPatch.gpuChatModel, 'gemma4:12b');

  // D) Timeout triggers auto-rollback to dense pair
  let timeoutPatch = null;
  const timeoutReport = await runMoePreflightBenchmark({
    modelName: 'gemma4:26b',
    cfg: baseCfg,
    freeRamMb: 36000,
    freeDiskGb: 80,
    catalog: bundled,
    persist: false,
    onRollback: (patch) => {
      timeoutPatch = patch;
    },
    httpJsonFn: async (method, urlPath) => {
      if (urlPath === '/api/generate') {
        return { ok: false, error: 'Request timeout after 15000ms' };
      }
      return { ok: true, data: { models: [] } };
    },
  });
  assert.equal(timeoutReport.passed, false);
  assert.equal(timeoutReport.status, 'timeout');
  assert.equal(timeoutReport.rollbackApplied, true);
  assert.equal(timeoutPatch.gpuMoeOptIn, false);

  // E) Hardware floor failure triggers immediate auto-rollback without calling Ollama
  let httpCalled = false;
  let hwPatch = null;
  const hwFailReport = await runMoePreflightBenchmark({
    modelName: 'gemma4:26b',
    cfg: { ...baseCfg, gpuMaxVramMb: 8192 },
    freeRamMb: 16000,
    freeDiskGb: 10,
    catalog: bundled,
    persist: false,
    onRollback: (patch) => {
      hwPatch = patch;
    },
    httpJsonFn: async () => {
      httpCalled = true;
      return { ok: true, data: {} };
    },
  });
  assert.equal(httpCalled, false);
  assert.equal(hwFailReport.passed, false);
  assert.equal(hwFailReport.status, 'hardware_blocked');
  assert.equal(hwFailReport.rollbackApplied, true);
  assert.equal(hwPatch.gpuMoeOptIn, false);
  assert.equal(hwPatch.gpuChatModel, 'qwen3:4b');
});

test('5. verifyPulledModelRealityCheck honors MoE speed gates without breaking dense Reality Check semantics', async () => {
  const bundled = loadBundledModelCatalog(ROOT_DIR);

  // MoE with intentional 33% RAM offload passes Reality Check if decode >= 25 & prefill >= 120
  const moeOk = await verifyPulledModelRealityCheck({
    modelName: 'gemma4:26b',
    role: 'chat',
    vramCapMb: 14336,
    catalog: bundled,
    persist: false,
    httpJsonFn: async (method, urlPath) => {
      if (urlPath === '/api/show') return { ok: true, data: { capabilities: ['completion', 'thinking'] } };
      if (urlPath === '/api/generate') {
        return {
          ok: true,
          data: { prompt_eval_count: 150, prompt_eval_duration: 1e9, eval_count: 32, eval_duration: 1e9 },
        };
      }
      if (urlPath === '/api/ps') {
        return { ok: true, data: { models: [{ name: 'gemma4:26b', size: 18 * 1024 ** 3, size_vram: 12 * 1024 ** 3 }] } };
      }
      return { ok: false };
    },
  });
  assert.equal(moeOk.ok, true);
  assert.equal(moeOk.isOptInMoe, true);
  assert.equal(moeOk.decodeTokPerSec, 32);
  assert.equal(moeOk.prefillTokPerSec, 150);

  // Slow MoE (<25 decode) fails Reality Check and suggests dense gemma4:12b downgrade
  const moeSlow = await verifyPulledModelRealityCheck({
    modelName: 'gemma4:26b',
    role: 'chat',
    vramCapMb: 14336,
    catalog: bundled,
    persist: false,
    httpJsonFn: async (method, urlPath) => {
      if (urlPath === '/api/show') return { ok: true, data: { capabilities: ['completion'] } };
      if (urlPath === '/api/generate') {
        return {
          ok: true,
          data: { prompt_eval_count: 150, prompt_eval_duration: 1e9, eval_count: 12, eval_duration: 1e9 },
        };
      }
      if (urlPath === '/api/ps') {
        return { ok: true, data: { models: [{ name: 'gemma4:26b', size: 18 * 1024 ** 3, size_vram: 12 * 1024 ** 3 }] } };
      }
      return { ok: false };
    },
  });
  assert.equal(moeSlow.ok, false);
  assert.equal(moeSlow.status, 'slow');
  assert.equal(moeSlow.suggestedDowngrade?.tag, 'gemma4:12b');
});
