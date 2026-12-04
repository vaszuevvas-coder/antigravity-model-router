import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

import { makeTempDir, registerSuiteLifecycle } from './helpers/router-test-env.mjs';
import {
  DEFAULT_STATE,
  loadState,
  panelRuntime,
  resolvePanelStatePath,
  sanitizeStatePatch,
  saveState,
} from '../sidecars/panel/lib/panel-state-skills.mjs';
import {
  invalidateGpuStatusPanelCache,
  safeGetGpuStatus,
  safeTriggerManualCompactionDigest,
  writeGpuStatusPanelCache,
} from '../sidecars/panel/lib/panel-telemetry-collectors.mjs';
import { startSidecarPanel } from '../sidecars/panel/server.mjs';
import {
  destroyOllamaKeepAliveAgents,
  getGpuPullStatusFile,
  gpuRuntime,
  preemptBackgroundGpuWork,
  registerBackgroundGpuController,
} from '../core/gpu/gpu-shared-state.mjs';
import {
  cancelGpuPullJob,
  clearGpuPullErrorStatus,
  clearRealityCheckReport,
  findOllamaBinary,
  getGpuPullJobStatus,
  getGpuStatusSnapshot,
  getLastRealityCheckReport,
  startGpuCascadePull,
} from '../core/gpu/gpu-vram-runtime.mjs';
import {
  embedTexts,
  ensureEmbedModelWarm,
  indexSingleFileVector,
  indexSkillVectors,
  indexWorkspaceVectors,
} from '../core/gpu/gpu-vector-skills.mjs';
import {
  ensureHardwareCalibratedOnce,
  getHardwareProfile,
  probeOllamaSummary,
} from '../core/hardware-profiler.mjs';
import { backupRouterProfile, restoreRouterProfile } from '../core/router-cli.mjs';
import { buildPanelUi } from '../core/panel-ui-builder.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');

registerSuiteLifecycle(test, {
  cleanupFns: [
    () => {
      try { destroyOllamaKeepAliveAgents(); } catch {}
    },
  ],
});

function createMiniSidecarAppClass() {
  return class MiniSidecarApp {
    constructor() {
      this.routes = new Map();
    }
    html() {}
    page() {}
    api(route, handler, method = 'GET') {
      this.routes.set(`${String(method).toUpperCase()} ${route}`, handler);
    }
    async invoke(method, route, data = {}, headers = {}) {
      const fn = this.routes.get(`${String(method).toUpperCase()} ${route}`);
      assert.ok(fn, `Route not registered: ${method} ${route}`);
      const req = {
        method: String(method).toUpperCase(),
        headers: {
          origin: 'http://127.0.0.1:43123',
          'x-router-panel': 'antigravity-v38',
          ...headers,
        },
        socket: { remoteAddress: '127.0.0.1' },
      };
      return await fn(data, req);
    }
    async run() {
      return null;
    }
    async listen() {
      return {
        port: 43123,
        close: async () => {},
      };
    }
    async close() {}
  };
}

async function withMockHttpServer(handler, fn) {
  const srv = http.createServer(handler);
  await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
  const { port } = srv.address();
  const endpoint = `http://127.0.0.1:${port}`;
  try {
    return await fn({ endpoint, port, server: srv });
  } finally {
    await new Promise((resolve) => { srv.close(resolve); srv.closeAllConnections?.(); });
  }
}

test('1. AUD-102, AUD-103 & SEAM-020: sanitizeStatePatch resists malformed enum objects, preserves numeric limits, and persists gpuEmbedDim/gpuKvCacheType', () => {
  const tmpDir = makeTempDir('w3c-state-');
  const statePath = path.join(tmpDir, 'router-state.json');
  const prevStateEnv = process.env.TUNNEL_TEST_STATE_PATH;
  const ceilings = { maxRamBudgetMb: 32768, maxVramMb: 16384, maxCpuThreads: 24 };

  try {
    process.env.TUNNEL_TEST_STATE_PATH = statePath;

    // Template & DEFAULT_STATE schema check (SEAM-020)
    assert.equal(DEFAULT_STATE.gpuEmbedDim, 512);
    assert.equal(DEFAULT_STATE.gpuKvCacheType, 'auto');
    const rootTemplate = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'router-state.json'), 'utf8'));
    assert.equal(rootTemplate.gpuEmbedDim, 512);
    assert.equal(rootTemplate.gpuKvCacheType, 'auto');

    // AUD-102: malformed object with non-callable toString/valueOf must NOT throw TypeError
    const poison = { toString: 1, valueOf: 2 };
    const sanitizedPoison = sanitizeStatePatch(
      {
        strategy: poison,
        heavyThreshold: poison,
        confirmThreshold: poison,
        swarmMode: poison,
        swarmWorkerTier: poison,
        subscriptionTier: poison,
        uiInspirationMode: poison,
        grillMode: poison,
        autoSpecMode: poison,
        autoSpecOutput: poison,
        leanMode: poison,
        terseMode: poison,
        hookProfile: poison,
        securityMode: poison,
        debugLogMode: poison,
        gpuKvCacheType: poison,
      },
      { ceilings }
    );
    assert.deepEqual(sanitizedPoison, {});

    // AUD-103: null/empty/non-numeric values must be ignored instead of resetting to 4096
    const sanitizedBadNums = sanitizeStatePatch(
      {
        ramMaxBudgetMb: null,
        gpuMaxVramMb: '',
        gpuContextTokens: 'invalid',
        cpuMaxThreads: NaN,
        compactionTokenThreshold: undefined,
        gpuEmbedDim: '',
      },
      { ceilings }
    );
    assert.deepEqual(sanitizedBadNums, {});

    // End-to-end saveState preserves numeric limits + gpuEmbedDim + gpuKvCacheType across partial patches
    const initial = saveState(
      {
        ramMaxBudgetMb: 16384,
        gpuMaxVramMb: 12288,
        gpuContextTokens: 8192,
        gpuEmbedDim: 1024,
        gpuKvCacheType: 'q8_0',
        cpuMaxThreads: 12,
      },
      { ceilings }
    );
    assert.equal(initial.ramMaxBudgetMb, 16384);
    assert.equal(initial.gpuMaxVramMb, 12288);
    assert.equal(initial.gpuEmbedDim, 1024);
    assert.equal(initial.gpuKvCacheType, 'q8_0');

    const afterPartial = saveState(
      {
        showBadge: false,
        ramMaxBudgetMb: null,
        gpuMaxVramMb: '',
        gpuEmbedDim: 'bad',
        gpuKvCacheType: poison,
        strategy: poison,
      },
      { ceilings }
    );
    assert.equal(afterPartial.showBadge, false);
    assert.equal(afterPartial.ramMaxBudgetMb, 16384);
    assert.equal(afterPartial.gpuMaxVramMb, 12288);
    assert.equal(afterPartial.gpuEmbedDim, 1024);
    assert.equal(afterPartial.gpuKvCacheType, 'q8_0');
    assert.equal(afterPartial.cpuMaxThreads, 12);

    const reloaded = loadState({ ceilings });
    assert.equal(reloaded.gpuEmbedDim, 1024);
    assert.equal(reloaded.gpuKvCacheType, 'q8_0');
  } finally {
    if (prevStateEnv === undefined) delete process.env.TUNNEL_TEST_STATE_PATH;
    else process.env.TUNNEL_TEST_STATE_PATH = prevStateEnv;
  }
});

test('2. AUD-228 & SEAM-019: pull stays active during Reality Check, cancel/clear cannot be overwritten, and dismissed alert never resurrects', async () => {
  const tmpDir = makeTempDir('w3c-pull-rc-');
  const prevCache = process.env.TUNNEL_CACHE_DIR;
  const prevGpuMod = panelRuntime.coreLocalGpu;
  const prevGpuMtime = panelRuntime.coreLocalGpuMtimeMs;

  try {
    process.env.TUNNEL_CACHE_DIR = tmpDir;

    // AUD-228: verify active===true during Reality Check and cancellation during RC does not stick active:true or overwrite clear
    let releaseRealityProbe;
    let probeEnteredResolve;
    const probeEntered = new Promise((r) => { probeEnteredResolve = r; });
    const realityProbeGate = new Promise((r) => { releaseRealityProbe = r; });

    const pullPromise = startGpuCascadePull({
      models: ['qwen3:4b'],
      mode: 'active_only',
      selectedCapMb: 4096,
      installedTags: [],
      runRealityCheck: true,
      awaitCompletion: true,
      execStepFn: async () => ({ ok: true, source: 'ollama' }),
      httpJsonFn: async (_m, urlPath) => {
        if (urlPath === '/api/show') {
          probeEnteredResolve();
          await realityProbeGate;
          return { ok: true, data: {} };
        }
        if (urlPath === '/api/generate') return { ok: true, data: { response: 'OK', eval_count: 10, eval_duration: 200_000_000 } };
        if (urlPath === '/api/ps') return { ok: true, data: { models: [{ name: 'qwen3:4b', size: 3000 * 1024 * 1024, size_vram: 3000 * 1024 * 1024 }] } };
        return { ok: false };
      },
    });

    await probeEntered;
    const duringRc = getGpuPullJobStatus();
    assert.equal(duringRc.active, true, 'Pull job must remain active during Reality Check');

    cancelGpuPullJob();
    const afterCancel = getGpuPullJobStatus();
    assert.equal(afterCancel.active, false);
    assert.equal(afterCancel.cancelled, true);

    clearGpuPullErrorStatus();
    releaseRealityProbe();
    await pullPromise;

    const diskAfterClear = JSON.parse(fs.readFileSync(getGpuPullStatusFile(), 'utf8'));
    assert.equal(diskAfterClear.active, false);
    assert.equal(diskAfterClear.dismissed, true, 'Resolving cancelled Reality Check must not clobber clearGpuPullErrorStatus()');

    // SEAM-019: run completed pull with ram_spill Reality Check -> dismiss -> verify disk, memory, cached safeGetGpuStatus, and UI
    const spillPull = await startGpuCascadePull({
      models: ['qwen3.5:9b'],
      mode: 'active_only',
      selectedCapMb: 4096,
      installedTags: [],
      runRealityCheck: true,
      awaitCompletion: true,
      execStepFn: async () => ({ ok: true, source: 'ollama' }),
      httpJsonFn: async (_m, urlPath) => {
        if (urlPath === '/api/show') return { ok: true, data: {} };
        if (urlPath === '/api/generate') return { ok: true, data: { response: 'OK', eval_count: 8, eval_duration: 1_500_000_000 } };
        if (urlPath === '/api/ps') {
          return {
            ok: true,
            data: {
              models: [{ name: 'qwen3.5:9b', size: 6000 * 1024 * 1024, size_vram: 3000 * 1024 * 1024 }],
            },
          };
        }
        return { ok: false };
      },
    });
    assert.equal(spillPull.realityCheck?.status, 'ram_spill');
    assert.equal(getLastRealityCheckReport()?.status, 'ram_spill');

    // Populate panel GPU cache with the active alert, then dismiss
    const gpuMod = await import('../core/local-gpu-engine.mjs');
    panelRuntime.coreLocalGpu = gpuMod;
    panelRuntime.coreLocalGpuMtimeMs = Number(fs.statSync(path.join(ROOT_DIR, 'core', 'local-gpu-engine.mjs')).mtimeMs) || 0;
    writeGpuStatusPanelCache({
      hardware: { available: false },
      thermalGuard: { throttled: false },
      realityCheck: getLastRealityCheckReport(),
      pullStatus: getGpuPullJobStatus(),
      ollamaInstallStatus: {},
      telemetry: {},
      liveActivity: {},
    });

    clearRealityCheckReport();
    assert.equal(getLastRealityCheckReport(), null);

    const diskPullAfterDismiss = JSON.parse(fs.readFileSync(getGpuPullStatusFile(), 'utf8'));
    assert.equal(diskPullAfterDismiss.realityCheck?.dismissed, true);

    const cachedSnapAfterDismiss = await safeGetGpuStatus({ force: false });
    assert.equal(cachedSnapAfterDismiss.realityCheck, null, 'safeGetGpuStatus cached fast-path must refresh realityCheck');

    // Verify compiled ui.html is in sync and renderGpuRealityCheckAlert does NOT resurrect alert from stale pullStatus.realityCheck
    const uiCheck = buildPanelUi({ repoRoot: ROOT_DIR, checkOnly: true });
    assert.equal(uiCheck.ok, true, 'sidecars/panel/ui.html must be in sync with ui-src');

    const jsSrc = fs.readFileSync(path.join(ROOT_DIR, 'sidecars', 'panel', 'ui-src', 'js', '03-hardware-gpu.js'), 'utf8');
    const fnStart = jsSrc.indexOf('function renderGpuRealityCheckAlert(');
    const fnEnd = jsSrc.indexOf('async function refreshModelCatalogFromPanel(', fnStart);
    assert.ok(fnStart >= 0 && fnEnd > fnStart);
    const fnSrc = jsSrc.slice(fnStart, fnEnd);

    const elements = {
      gpuRealityCheckAlert: { style: { display: 'flex' } },
      gpuRealityCheckTitle: { textContent: '' },
      gpuRealityCheckDesc: { textContent: '' },
      btnApplyRealityDowngrade: { style: { display: 'none' }, setAttribute() {} },
    };
    const sandbox = {
      document: { getElementById: (id) => elements[id] || null },
      getUiLanguage: () => 'en',
      L: (_ru, en) => en,
      Date,
    };
    vm.runInNewContext(`${fnSrc}\nthis.render = renderGpuRealityCheckAlert;`, sandbox);
    sandbox.render(
      { gpuEnabled: true },
      {
        realityCheck: null,
        pullStatus: {
          realityCheck: { status: 'ram_spill', dismissed: false, summaryEn: 'Stale spill' },
        },
      }
    );
    assert.equal(elements.gpuRealityCheckAlert.style.display, 'none', 'UI must not resurrect dismissed alert from stale pullStatus.realityCheck');
  } finally {
    invalidateGpuStatusPanelCache();
    panelRuntime.coreLocalGpu = prevGpuMod;
    panelRuntime.coreLocalGpuMtimeMs = prevGpuMtime;
    if (prevCache === undefined) delete process.env.TUNNEL_CACHE_DIR;
    else process.env.TUNNEL_CACHE_DIR = prevCache;
  }
});

test('3. SEAM-024: findOllamaBinary keys ollamaBinCache by customDir and apply_downgrade/getGpuStatusSnapshot accept running external Ollama', async () => {
  const tmpDir = makeTempDir('w3c-ollama-cache-');
  const dirA = path.join(tmpDir, 'ollama-a');
  const dirB = path.join(tmpDir, 'ollama-b');
  const dirEmpty = path.join(tmpDir, 'ollama-empty');
  const statePath = path.join(tmpDir, 'router-state.json');
  const binName = process.platform === 'win32' ? 'ollama.exe' : 'ollama';
  fs.mkdirSync(dirA, { recursive: true });
  fs.mkdirSync(dirB, { recursive: true });
  fs.mkdirSync(dirEmpty, { recursive: true });
  fs.writeFileSync(path.join(dirA, binName), 'binA', 'utf8');
  fs.writeFileSync(path.join(dirB, binName), 'binB', 'utf8');

  const prevStateEnv = process.env.TUNNEL_TEST_STATE_PATH;
  const prevCache = process.env.TUNNEL_CACHE_DIR;
  const prevBinCache = { ...gpuRuntime.ollamaBinCache };
  const prevGpuMod = panelRuntime.coreLocalGpu;
  const prevGpuMtime = panelRuntime.coreLocalGpuMtimeMs;

  try {
    process.env.TUNNEL_TEST_STATE_PATH = statePath;
    process.env.TUNNEL_CACHE_DIR = path.join(tmpDir, 'cache');
    gpuRuntime.ollamaBinCache = { ts: 0, path: null, customDir: '' };

    fs.writeFileSync(statePath, JSON.stringify({ gpuEnabled: true, gpuOllamaDir: dirA }), 'utf8');
    const foundA = findOllamaBinary(false);
    assert.equal(foundA, path.join(dirA, binName));

    // Switching gpuOllamaDir to dirB must immediately return dirB binary
    fs.writeFileSync(statePath, JSON.stringify({ gpuEnabled: true, gpuOllamaDir: dirB }), 'utf8');
    const foundB = findOllamaBinary(false);
    assert.equal(foundB, path.join(dirB, binName));

    // Switching gpuOllamaDir to empty dir must NOT return stale dirB path from cache
    fs.writeFileSync(statePath, JSON.stringify({ gpuEnabled: true, gpuOllamaDir: dirEmpty }), 'utf8');
    const foundAfterEmpty = findOllamaBinary(false);
    assert.notEqual(foundAfterEmpty, path.join(dirB, binName), 'Cache must invalidate when gpuOllamaDir changes');

    // External/Docker Ollama running on /api/tags without local binary -> getGpuStatusSnapshot().ollama.installed === true
    await withMockHttpServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (req.url === '/api/tags') res.end(JSON.stringify({ models: [{ name: 'qwen3:4b', size: 2_000_000_000 }] }));
      else if (req.url === '/api/ps') res.end(JSON.stringify({ models: [] }));
      else res.end(JSON.stringify({}));
    }, async ({ endpoint }) => {
      fs.writeFileSync(
        statePath,
        JSON.stringify({ gpuEnabled: true, gpuEndpoint: endpoint, gpuOllamaDir: dirEmpty }),
        'utf8'
      );
      gpuRuntime.ollamaBinCache = { ts: Date.now(), path: null, customDir: process.platform === 'win32' ? dirEmpty.toLowerCase() : dirEmpty };
      const snap = await getGpuStatusSnapshot({ force: true });
      assert.equal(snap.ollama.running, true);
      assert.equal(snap.ollama.installed, true, 'Running external Ollama must report installed: true');
    });

    // server.mjs apply_downgrade must autoPull when snapBefore.ollama.installed === false && snapBefore.ollama.running === true
    let cascadePullCalled = 0;
    const fakeGpuMod = {
      clearRealityCheckReport: () => ({ ok: true, dismissed: true }),
      getGpuStatusSnapshot: async () => ({
        ollama: { installed: false, running: true, downloadedModels: [] },
        realityCheck: null,
        pullStatus: { active: false },
      }),
      startGpuCascadePull: async (opts) => {
        cascadePullCalled += 1;
        return { active: true, models: opts.models };
      },
    };
    panelRuntime.coreLocalGpu = fakeGpuMod;
    panelRuntime.coreLocalGpuMtimeMs = Number(fs.statSync(path.join(ROOT_DIR, 'core', 'local-gpu-engine.mjs')).mtimeMs) || 0;
    invalidateGpuStatusPanelCache();

    const MiniApp = createMiniSidecarAppClass();
    const app = await startSidecarPanel({
      SidecarAppClass: MiniApp,
      port: 0,
      pluginRoot: ROOT_DIR,
    });
    assert.ok(app, 'startSidecarPanel must return MiniApp instance');
    try {
      const dgRes = await app.invoke('POST', '/api/gpu', {
        action: 'apply_downgrade',
        model: 'qwen3:4b',
        role: 'chat',
      });
      assert.equal(dgRes.ok, true);
      assert.equal(dgRes.pullStarted, true);
      assert.equal(cascadePullCalled, 1);
    } finally {
      await app?.close?.();
    }
  } finally {
    gpuRuntime.ollamaBinCache = prevBinCache;
    panelRuntime.coreLocalGpu = prevGpuMod;
    panelRuntime.coreLocalGpuMtimeMs = prevGpuMtime;
    invalidateGpuStatusPanelCache();
    if (prevStateEnv === undefined) delete process.env.TUNNEL_TEST_STATE_PATH;
    else process.env.TUNNEL_TEST_STATE_PATH = prevStateEnv;
    if (prevCache === undefined) delete process.env.TUNNEL_CACHE_DIR;
    else process.env.TUNNEL_CACHE_DIR = prevCache;
  }
});

test('4. SEAM-021: background embedTexts/indexWorkspaceVectors/indexSkillVectors/ensureEmbedModelWarm do not preempt Sentinel and abort on P0 preemption', async () => {
  const tmpDir = makeTempDir('w3c-bg-prio-');
  const wsDir = path.join(tmpDir, 'ws');
  const skillsDir = path.join(tmpDir, 'skills');
  fs.mkdirSync(wsDir, { recursive: true });
  fs.mkdirSync(path.join(skillsDir, 'demo-bg-skill'), { recursive: true });
  fs.writeFileSync(
    path.join(skillsDir, 'demo-bg-skill', 'SKILL.md'),
    '---\nname: demo-bg-skill\ndescription: Background skill indexing preemption check\n---\nBody text.\n',
    'utf8'
  );

  let holdEmbed = false;
  let embedStartedResolve = null;
  const openResList = [];

  await withMockHttpServer((req, res) => {
    if (req.url === '/api/tags') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ models: [{ name: 'qwen3-embedding:0.6b', size: 600_000_000 }] }));
      return;
    }
    if (req.url === '/api/ps') {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ models: [] }));
      return;
    }
    if (req.url === '/api/embed') {
      if (holdEmbed) {
        openResList.push(res);
        if (embedStartedResolve) {
          const r = embedStartedResolve;
          embedStartedResolve = null;
          r();
        }
        return;
      }
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        const parsed = JSON.parse(body || '{}');
        const inputs = Array.isArray(parsed.input) ? parsed.input : [parsed.input];
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ embeddings: inputs.map(() => new Array(128).fill(0.1)) }));
      });
      return;
    }
    res.writeHead(404);
    res.end();
  }, async ({ endpoint }) => {
    const cfgOverride = {
      gpuEnabled: true,
      gpuSemanticSearch: true,
      gpuEndpoint: endpoint,
      gpuMaxVramMb: 8192,
      gpuEmbedModel: 'qwen3-embedding:0.6b',
      gpuEmbedDim: 128,
      gpuAutoStart: false,
    };

    // 1) Background embedTexts MUST NOT abort an active Sentinel background controller
    const sentinelCtrl = new AbortController();
    const unregSentinel = registerBackgroundGpuController(sentinelCtrl);
    try {
      const okBg = await embedTexts(['hello background'], 'document', {
        cfgOverride,
        priority: 'background',
      });
      assert.equal(okBg.ok, true);
      assert.equal(sentinelCtrl.signal.aborted, false, 'Background embedTexts must NOT preempt Sentinel');
    } finally {
      unregSentinel();
    }

    // 2) Background indexWorkspaceVectors MUST NOT preempt Sentinel AND MUST abort when preemptBackgroundGpuWork fires
    const filesMap = new Map([
      ['a.mjs', { ext: '.mjs', sizeBytes: 64, buf: Buffer.from('export function alpha() { return 42; }\n', 'utf8') }],
    ]);
    holdEmbed = true;
    const waitStart = new Promise((r) => { embedStartedResolve = r; });
    const bgIndexPromise = indexWorkspaceVectors(wsDir, filesMap, {
      cacheDir: path.join(tmpDir, 'cache'),
      cfgOverride,
      skipThermalGuard: true,
      priority: 'background',
    });
    await Promise.race([waitStart, bgIndexPromise]);
    const preemptRes = preemptBackgroundGpuWork('p0_test_preempt');
    assert.ok(preemptRes.preemptedCount >= 1, 'Background indexWorkspaceVectors must be registered in activeBackgroundGpuControllers');
    const bgIndexRes = await bgIndexPromise;
    assert.equal(bgIndexRes.ok, false);
    assert.equal(bgIndexRes.aborted, true);

    // 3) indexSingleFileVector with priority:'background' aborts on preemption
    const waitSingle = new Promise((r) => { embedStartedResolve = r; });
    const bgSinglePromise = indexSingleFileVector(wsDir, 'b.mjs', 'export function beta() { return 7; }\n', {
      cacheDir: path.join(tmpDir, 'cache'),
      cfgOverride,
      skipThermalGuard: true,
      priority: 'background',
    });
    await Promise.race([waitSingle, bgSinglePromise]);
    preemptBackgroundGpuWork('p0_test_single');
    const bgSingleRes = await bgSinglePromise;
    assert.equal(bgSingleRes.ok, false);
    assert.equal(bgSingleRes.aborted, true);

    // 4) indexSkillVectors defaults to background priority and aborts on preemption
    const waitSkill = new Promise((r) => { embedStartedResolve = r; });
    const bgSkillPromise = indexSkillVectors({
      customRoot: skillsDir,
      cfgOverride,
      noAutostart: true,
    });
    await Promise.race([waitSkill, bgSkillPromise]);
    preemptBackgroundGpuWork('p0_test_skill');
    const bgSkillRes = await bgSkillPromise;
    assert.equal(bgSkillRes.ok, false);
    assert.equal(bgSkillRes.aborted, true);

    // 5) ensureEmbedModelWarm with isBackground: true aborts on preemption
    const waitWarm = new Promise((r) => { embedStartedResolve = r; });
    const bgWarmPromise = ensureEmbedModelWarm({
      cfgOverride,
      isBackground: true,
      noAutostart: true,
      hwProbeFn: () => ({ available: true, vramReliable: true, totalMb: 8192, freeMb: 6000, tempC: 45, utilPct: 5 }),
    });
    await Promise.race([waitWarm, bgWarmPromise]);
    preemptBackgroundGpuWork('p0_test_warm');
    const bgWarmRes = await bgWarmPromise;
    assert.equal(bgWarmRes.ok, false);
    assert.equal(bgWarmRes.aborted, true);

    for (const r of openResList) {
      try { r.destroy(); } catch {}
    }
  });

  // Verify static wiring of P0 guard in scheduleBackgroundGpuWarm and priority:'background' in ram-search catch-up
  const mcpSrc = fs.readFileSync(path.join(ROOT_DIR, 'core', 'ram-memory-mcp.mjs'), 'utf8');
  const bgWarmStart = mcpSrc.indexOf('function scheduleBackgroundGpuWarm');
  const debouncedStart = mcpSrc.indexOf('function scheduleDebouncedFileReindex');
  const scheduleWarmStart = mcpSrc.indexOf('function scheduleWarm(');
  assert.ok(bgWarmStart >= 0 && debouncedStart > bgWarmStart && scheduleWarmStart > debouncedStart);
  const bgWarmSrc = mcpSrc.slice(bgWarmStart, debouncedStart);
  const debouncedSrc = mcpSrc.slice(debouncedStart, scheduleWarmStart);
  assert.match(bgWarmSrc, /isForegroundGpuLeaseActive\(\) \|\| isLocalChatActive\(\) \|\| activeChatIpcCount > 0/);
  assert.match(
    debouncedSrc,
    /(?:const\s+indexSingleFileFn\s*=[^\n]*\bindexSingleFileVector\b[\s\S]*indexSingleFileFn|indexSingleFileVector)\(wsAbsRoot,\s*relPath,\s*liveEntry\.buf,\s*\{\s*priority:\s*'background'\s*\}\)/
  );
  const ramSearchSrc = fs.readFileSync(path.join(ROOT_DIR, 'core', 'ram', 'ram-search.mjs'), 'utf8');
  assert.match(ramSearchSrc, /indexWorkspaceVectors\(ws\.absRoot,\s*new Map\(ws\.files\),\s*\{\s*maxNewFiles:\s*220,\s*priority:\s*'background'\s*\}\)/);
});

test('5. SEAM-022, SEAM-026 & SEAM-027: hardware profiler custom dir/endpoint, /api/compact-digest convoId, and /api/profile-backup statePath', async () => {
  const tmpDir = makeTempDir('w3c-seams-');
  const customOllamaDir = path.join(tmpDir, 'custom-ollama');
  const binName = process.platform === 'win32' ? 'ollama.exe' : 'ollama';
  fs.mkdirSync(customOllamaDir, { recursive: true });
  fs.writeFileSync(path.join(customOllamaDir, binName), 'fake-ollama', 'utf8');

  const panelStatePath = path.join(tmpDir, 'panel-router-state.json');
  const fakeHome = path.join(tmpDir, 'fake-home');
  const installedStatePath = path.join(fakeHome, '.gemini', 'config', 'plugins', 'antigravity-model-router', 'router-state.json');
  fs.mkdirSync(path.dirname(installedStatePath), { recursive: true });
  fs.writeFileSync(installedStatePath, JSON.stringify({ strategy: 'economy', ramMaxBudgetMb: 2048 }), 'utf8');

  const prevStateEnv = process.env.TUNNEL_TEST_STATE_PATH;
  const prevCache = process.env.TUNNEL_CACHE_DIR;
  const prevIsolate = process.env.TUNNEL_TEST_ISOLATE_INSTALLED;
  const prevCompactor = panelRuntime.coreCompactor;
  const prevHwMod = panelRuntime.coreHardwareProfiler;

  try {
    process.env.TUNNEL_TEST_STATE_PATH = panelStatePath;
    process.env.TUNNEL_CACHE_DIR = path.join(tmpDir, 'cache');
    process.env.TUNNEL_TEST_ISOLATE_INSTALLED = '1';

    // SEAM-022 (unit): probeOllamaSummary + getHardwareProfile + ensureHardwareCalibratedOnce honor custom gpuOllamaDir & endpoint
    await withMockHttpServer((req, res) => {
      res.writeHead(200, { 'Content-Type': 'application/json' });
      if (req.url === '/api/tags') {
        res.end(JSON.stringify({ models: [{ name: 'gemma4:12b', size: 8_000_000_000 }] }));
      } else {
        res.end(JSON.stringify({}));
      }
    }, async ({ endpoint }) => {
      const ollSummary = await probeOllamaSummary({
        endpoint,
        gpuOllamaDir: customOllamaDir,
      });
      assert.equal(ollSummary.installed, true);
      assert.equal(ollSummary.running, true);
      assert.equal(ollSummary.binaryPath, path.join(customOllamaDir, binName));

      const hwProf = await getHardwareProfile({
        pluginRoot: tmpDir,
        endpoint,
        gpuOllamaDir: customOllamaDir,
        nvidiaProbeFn: () => ({ available: true, name: 'RTX 4070 Ti', totalMb: 16384, usedMb: 1000, freeMb: 15384, tempC: 40, utilPct: 5 }),
      });
      assert.equal(hwProf.ollama.installed, true);
      assert.equal(hwProf.ollama.running, true);
      assert.equal(hwProf.recommendation.recommendedPatch.gpuEnabled, true);

      // ensureHardwareCalibratedOnce uses state.gpuEndpoint & state.gpuOllamaDir
      const calStateFile = path.join(tmpDir, 'cal-state.json');
      fs.writeFileSync(
        calStateFile,
        JSON.stringify({
          onboardingCompleted: false,
          hardwareProfiled: false,
          gpuEnabled: true,
          gpuEndpoint: endpoint,
          gpuOllamaDir: customOllamaDir,
        }),
        'utf8'
      );
      const calRes = await ensureHardwareCalibratedOnce({
        pluginRoot: tmpDir,
        statePath: calStateFile,
        nvidiaProbeFn: () => ({ available: true, name: 'RTX 4070 Ti', totalMb: 16384, usedMb: 1000, freeMb: 15384, tempC: 40, utilPct: 5 }),
      });
      assert.equal(calRes.calibrated, true);
      assert.equal(calRes.state.gpuEnabled, true, 'ensureHardwareCalibratedOnce must not disable gpuEnabled when custom Ollama is active');

      // Server /api/hardware auto_apply passes curState.gpuEndpoint & curState.gpuOllamaDir
      let capturedHwOpts = null;
      const realHwMod = await import('../core/hardware-profiler.mjs');
      panelRuntime.coreHardwareProfiler = {
        ...realHwMod,
        getHardwareProfile: async (opts) => {
          capturedHwOpts = opts;
          return await realHwMod.getHardwareProfile({
            ...opts,
            nvidiaProbeFn: () => ({ available: true, name: 'RTX 4070 Ti', totalMb: 16384, usedMb: 1000, freeMb: 15384, tempC: 40, utilPct: 5 }),
          });
        },
      };

      fs.writeFileSync(
        panelStatePath,
        JSON.stringify({
          strategy: 'pro_architect',
          gpuEnabled: true,
          gpuEndpoint: endpoint,
          gpuOllamaDir: customOllamaDir,
          gpuEmbedDim: 1024,
          gpuKvCacheType: 'q8_0',
        }),
        'utf8'
      );

      // SEAM-026: stub compactor to record conversationId received via /api/compact-digest
      const seenCompactionCids = [];
      panelRuntime.coreCompactor = {
        checkHistoryCompaction: () => null,
        triggerManualCompactionDigest: async (cid) => {
          seenCompactionCids.push(cid);
          return { ok: true, conversationId: cid };
        },
      };

      const MiniApp = createMiniSidecarAppClass();
      const app = await startSidecarPanel({
        SidecarAppClass: MiniApp,
        port: 0,
        pluginRoot: ROOT_DIR,
      });
      assert.ok(app, 'startSidecarPanel must return MiniApp instance');
      try {
        // Test /api/hardware auto_apply (SEAM-022)
        const autoRes = await app.invoke('POST', '/api/hardware', { action: 'auto_apply' });
        assert.equal(autoRes.ok, true);
        assert.equal(capturedHwOpts?.endpoint, endpoint);
        assert.equal(capturedHwOpts?.gpuOllamaDir, customOllamaDir);
        assert.equal(autoRes.state.gpuEnabled, true, 'auto_apply must keep gpuEnabled:true for custom Ollama dir/endpoint');

        // Test /api/compact-digest with header X-Active-Conversation-Id and activeConversationId body (SEAM-026)
        const c1 = await app.invoke(
          'POST',
          '/api/compact-digest',
          { manual: true },
          { 'x-active-conversation-id': 'conv-header-777' }
        );
        assert.equal(c1.ok, true);
        assert.equal(seenCompactionCids.at(-1), 'conv-header-777');

        const c2 = await app.invoke('POST', '/api/compact-digest', {
          manual: true,
          activeConversationId: 'conv-body-888',
        });
        assert.equal(c2.ok, true);
        assert.equal(seenCompactionCids.at(-1), 'conv-body-888');

        // Also direct safeTriggerManualCompactionDigest with activeConversationId
        const c3 = await safeTriggerManualCompactionDigest({ activeConversationId: 'conv-direct-999' });
        assert.equal(c3.ok, true);
        assert.equal(seenCompactionCids.at(-1), 'conv-direct-999');

        // Test /api/profile-backup backup & restore against resolvePanelStatePath() (SEAM-027)
        assert.equal(resolvePanelStatePath(), path.resolve(panelStatePath));
        saveState({ strategy: 'pro_architect', showBadge: false });
        const bkRes = await app.invoke('POST', '/api/profile-backup', { action: 'backup' });
        assert.equal(bkRes.ok, true);
        const bkData = JSON.parse(fs.readFileSync(bkRes.path, 'utf8'));
        assert.equal(bkData.state.strategy, 'pro_architect', 'Backup must read resolvePanelStatePath()');

        // Mutate panelStatePath, then restore via /api/profile-backup
        saveState({ strategy: 'balanced', showBadge: true });
        assert.equal(loadState().strategy, 'balanced');

        const rstRes = await app.invoke('POST', '/api/profile-backup', { action: 'restore' });
        assert.equal(rstRes.ok, true);
        assert.equal(rstRes.state.strategy, 'pro_architect', 'Restore must write back into resolvePanelStatePath()');
        assert.equal(loadState().strategy, 'pro_architect');

        // Direct backupRouterProfile / restoreRouterProfile with explicit { statePath }
        const customStateFile = path.join(tmpDir, 'custom-cli-state.json');
        const customBackupFile = path.join(tmpDir, 'custom-cli-backup.json');
        fs.writeFileSync(customStateFile, JSON.stringify({ strategy: 'performance', gpuEmbedDim: 768 }), 'utf8');
        const cliBk = backupRouterProfile(customBackupFile, { allowArbitraryPath: true, statePath: customStateFile });
        assert.equal(cliBk.ok, true);
        fs.writeFileSync(customStateFile, JSON.stringify({ strategy: 'balanced', gpuEmbedDim: 512 }), 'utf8');
        const cliRst = restoreRouterProfile(customBackupFile, { allowArbitraryPath: true, statePath: customStateFile });
        assert.equal(cliRst.ok, true);
        const restoredCliState = JSON.parse(fs.readFileSync(customStateFile, 'utf8'));
        assert.equal(restoredCliState.strategy, 'performance');
        assert.equal(restoredCliState.gpuEmbedDim, 768);
      } finally {
        await app?.close?.();
      }
    });
  } finally {
    panelRuntime.coreCompactor = prevCompactor;
    panelRuntime.coreHardwareProfiler = prevHwMod;
    if (prevStateEnv === undefined) delete process.env.TUNNEL_TEST_STATE_PATH;
    else process.env.TUNNEL_TEST_STATE_PATH = prevStateEnv;
    if (prevCache === undefined) delete process.env.TUNNEL_CACHE_DIR;
    else process.env.TUNNEL_CACHE_DIR = prevCache;
    if (prevIsolate === undefined) delete process.env.TUNNEL_TEST_ISOLATE_INSTALLED;
    else process.env.TUNNEL_TEST_ISOLATE_INSTALLED = prevIsolate;
  }
});
