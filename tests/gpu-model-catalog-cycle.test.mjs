import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { ROOT_DIR, makeTempDir, registerSuiteLifecycle } from './helpers/router-test-env.mjs';
import { EventEmitter } from 'node:events';
import {
  clearModelCatalogMemoryCache,
  fetchCatalogJsonWithRedirects,
  getModelCatalogMeta,
  isAllowedCatalogUrl,
  loadBundledModelCatalog,
  loadEffectiveModelCatalog,
  refreshModelCatalogFromRemote,
  scanLocalOllamaManifestsSync,
  selectDowngradeModelFromCatalog,
  selectOptimalModelPairFromCatalog,
  validateModelCatalog,
} from '../core/gpu/gpu-model-catalog.mjs';
import {
  buildGpuCascadeBundleForHardware,
  recommendHardwareSettings,
  resolveGpuModelPairForVramCap,
} from '../core/hardware-profiler.mjs';
import {
  clearRealityCheckReport,
  getLastRealityCheckReport,
  startGpuCascadePull,
  verifyPulledModelRealityCheck,
} from '../core/local-gpu-engine.mjs';

registerSuiteLifecycle(test);

test('1. Bundled models-catalog.json validates cleanly and drives all VRAM tiers without code hardcodes', () => {
  const bundled = loadBundledModelCatalog(ROOT_DIR);
  assert.equal(bundled.version, 1);
  assert.ok(bundled.chatModels.length >= 4);
  assert.ok(bundled.embedModels.length >= 3);

  assert.equal(resolveGpuModelPairForVramCap(4096).gpuChatModel, 'qwen3:4b');
  assert.equal(resolveGpuModelPairForVramCap(4096).gpuEmbedModel, 'qwen3-embedding:0.6b');
  assert.equal(resolveGpuModelPairForVramCap(8192).gpuChatModel, 'qwen3:4b');
  assert.equal(resolveGpuModelPairForVramCap(8192).gpuEmbedModel, 'qwen3-embedding:4b');
  assert.equal(resolveGpuModelPairForVramCap(12288).gpuChatModel, 'gemma4:12b');
  assert.equal(resolveGpuModelPairForVramCap(12288).gpuEmbedModel, 'qwen3-embedding:0.6b');
  assert.equal(resolveGpuModelPairForVramCap(14336).gpuChatModel, 'gemma4:12b');
  assert.equal(resolveGpuModelPairForVramCap(14336).gpuEmbedModel, 'qwen3-embedding:4b');
  assert.equal(resolveGpuModelPairForVramCap(20480).gpuChatModel, 'gemma4:12b');
  assert.equal(resolveGpuModelPairForVramCap(20480).gpuEmbedModel, 'qwen3-embedding:8b');

  // 24 GB GPU gets the full 20 GB tier in recommendHardwareSettings
  const rec24 = recommendHardwareSettings({
    system: { logicalCores: 16, totalRamMb: 32768 },
    gpu: { available: true, vendor: 'nvidia', isDiscrete: true, totalMb: 24576, backendHint: 'cuda' },
    ollama: { installed: true, running: true, downloadedModels: [] },
  });
  assert.equal(rec24.recommendedPatch.gpuMaxVramMb, 20480);
  assert.equal(rec24.recommendedPatch.gpuEmbedModel, 'qwen3-embedding:8b');
  assert.ok(rec24.modelCatalog && rec24.modelCatalog.modelCount >= 7);
});

test('2. Strict catalog security validation rejects shell injection, invalid HF URLs, and disallowed remote hosts', () => {
  assert.equal(isAllowedCatalogUrl('https://raw.githubusercontent.com/vaszuevvas-coder/antigravity-model-router/main/models-catalog.json'), true);
  assert.equal(isAllowedCatalogUrl('http://raw.githubusercontent.com/vaszuevvas-coder/antigravity-model-router/main/models-catalog.json'), false);
  assert.equal(isAllowedCatalogUrl('https://user:pass@raw.githubusercontent.com/owner/repo/main/models-catalog.json'), false);
  assert.equal(isAllowedCatalogUrl('https://evil.example.com/models-catalog.json'), false);

  const injectedTag = validateModelCatalog({
    version: 1,
    updatedAt: '2026-12-02T00:00:00Z',
    chatModels: [{ tag: 'qwen4:8b; rm -rf /', role: 'chat', estVramMb: 4000, qualityScore: 99 }],
    embedModels: [{ tag: 'qwen3-embedding:0.6b', role: 'embed', estVramMb: 950, qualityScore: 70 }],
  });
  assert.equal(injectedTag.ok, false);

  const badHf = validateModelCatalog({
    version: 1,
    updatedAt: '2026-12-02T00:00:00Z',
    chatModels: [{ tag: 'qwen4:8b', role: 'chat', estVramMb: 4000, hfTag: 'https://evil.com/model.gguf', qualityScore: 99 }],
    embedModels: [{ tag: 'qwen3-embedding:0.6b', role: 'embed', estVramMb: 950, qualityScore: 70 }],
  });
  assert.equal(badHf.ok, false);
});

test('3. Remote catalog refresh updates recommendations dynamically without code changes and falls back safely offline', async () => {
  const tmpCache = makeTempDir('amr-catalog-remote-');
  clearModelCatalogMemoryCache();

  const futureCatalog = {
    version: 1,
    updatedAt: '2027-06-15T00:00:00Z',
    chatModels: [
      {
        tag: 'qwen4:14b',
        family: 'qwen4',
        role: 'chat',
        minCapMb: 12288,
        estVramMb: 8600,
        kvHeadroomMb: 1000,
        approxDiskGb: 7.8,
        contextTokens: 32768,
        hfTag: 'hf.co/Qwen/Qwen4-14B-GGUF:Q4_K_M',
        qualityScore: 99,
        supportsThinking: true,
        vision: true,
        backends: ['cuda', 'metal'],
      },
      {
        tag: 'qwen4:4b',
        family: 'qwen4',
        role: 'chat',
        minCapMb: 4096,
        estVramMb: 2900,
        kvHeadroomMb: 0,
        approxDiskGb: 2.3,
        contextTokens: 16384,
        hfTag: 'hf.co/Qwen/Qwen4-4B-GGUF:Q4_K_M',
        qualityScore: 84,
        backends: ['cuda', 'metal', 'vulkan'],
      },
    ],
    embedModels: [
      {
        tag: 'qwen4-embedding:2b',
        family: 'qwen4-embedding',
        role: 'embed',
        minCapMb: 4096,
        estVramMb: 1050,
        approxDiskGb: 1.1,
        mrlDim: 512,
        hfTag: 'hf.co/Qwen/Qwen4-Embedding-2B-GGUF:Q4_K_M',
        qualityScore: 92,
        backends: ['cuda', 'metal', 'vulkan'],
      },
    ],
  };

  const refreshOk = await refreshModelCatalogFromRemote({
    pluginRoot: ROOT_DIR,
    cacheDir: tmpCache,
    force: true,
    fetchFn: async () => ({ ok: true, data: futureCatalog }),
  });
  assert.equal(refreshOk.ok, true);
  assert.equal(refreshOk.refreshed, true);
  assert.equal(refreshOk.changed, true);

  const loaded = loadEffectiveModelCatalog({ pluginRoot: ROOT_DIR, cacheDir: tmpCache, bypassMemoryCache: true });
  assert.equal(loaded.source, 'remote_cache');
  const pair16 = selectOptimalModelPairFromCatalog(loaded, { vramCapMb: 14336, backendHint: 'cuda' });
  assert.equal(pair16.gpuChatModel, 'qwen4:14b');
  assert.equal(pair16.gpuEmbedModel, 'qwen4-embedding:2b');

  const bundle16 = buildGpuCascadeBundleForHardware(16384, { mode: 'active_only', selectedCapMb: 14336, catalog: loaded });
  assert.ok(bundle16.models.some((m) => m.name === 'qwen4:14b' && m.hfFallbackTag === 'hf.co/Qwen/Qwen4-14B-GGUF:Q4_K_M'));

  // Offline / failed fetch keeps last valid cached catalog without crashing
  const refreshFail = await refreshModelCatalogFromRemote({
    pluginRoot: ROOT_DIR,
    cacheDir: tmpCache,
    force: true,
    fetchFn: async () => ({ ok: false, error: 'timeout' }),
  });
  assert.equal(refreshFail.ok, false);
  assert.equal(refreshFail.catalog.chatModels[0].tag, 'qwen4:14b');
  assert.equal(getModelCatalogMeta({ pluginRoot: ROOT_DIR, cacheDir: tmpCache }).source, 'remote_cache');
  clearModelCatalogMemoryCache();
});

test('4. Passive local Ollama manifest scanner reads installed models synchronously without spawning Ollama', () => {
  const fakeModelsDir = makeTempDir('amr-ollama-manifests-');
  const qwenDir = path.join(fakeModelsDir, 'manifests', 'registry.ollama.ai', 'library', 'qwen3.5');
  const embDir = path.join(fakeModelsDir, 'manifests', 'registry.ollama.ai', 'library', 'qwen3-embedding');
  fs.mkdirSync(qwenDir, { recursive: true });
  fs.mkdirSync(embDir, { recursive: true });
  fs.writeFileSync(
    path.join(qwenDir, '9b'),
    JSON.stringify({ config: { size: 4096 }, layers: [{ size: 5_500_000_000 }] }),
    'utf8'
  );
  fs.writeFileSync(
    path.join(embDir, '4b'),
    JSON.stringify({ config: { size: 2048 }, layers: [{ size: 2_500_000_000 }] }),
    'utf8'
  );

  const scanned = scanLocalOllamaManifestsSync({ modelsDir: fakeModelsDir, env: {} });
  assert.equal(scanned.length, 2);
  const q = scanned.find((m) => m.name === 'qwen3.5:9b');
  const e = scanned.find((m) => m.name === 'qwen3-embedding:4b');
  assert.ok(q && q.sizeGb > 5.0);
  assert.ok(e && e.sizeGb > 2.2);
});

test('5. Post-Pull Reality Check detects healthy VRAM, RAM spill (>15%) -> downgrade suggestion, and slow throughput', async () => {
  const prevCache = process.env.TUNNEL_CACHE_DIR;
  const tmpCache = makeTempDir('amr-reality-check-');
  process.env.TUNNEL_CACHE_DIR = tmpCache;
  try {
    // 5a. Healthy resident model (0% RAM spill, 42 tok/s)
    const okRes = await verifyPulledModelRealityCheck({
      modelName: 'gemma4:12b',
      role: 'chat',
      vramCapMb: 14336,
      lang: 'ru',
      httpJsonFn: async (method, urlPath) => {
        if (urlPath === '/api/show') {
          return { ok: true, data: { capabilities: ['completion', 'thinking'], model_info: { 'gemma4.context_length': 32768 } } };
        }
        if (urlPath === '/api/generate') {
          return { ok: true, data: { response: 'OK', eval_count: 10, eval_duration: 238_000_000 } };
        }
        if (urlPath === '/api/ps') {
          return { ok: true, data: { models: [{ name: 'gemma4:12b', size: 8_800 * 1024 * 1024, size_vram: 8_800 * 1024 * 1024 }] } };
        }
        return { ok: false };
      },
    });
    assert.equal(okRes.ok, true);
    assert.equal(okRes.status, 'ok');
    assert.equal(okRes.ramSpillPct, 0);
    assert.ok(okRes.tokPerSec >= 35);
    assert.equal(okRes.suggestedDowngrade, null);
    assert.equal(okRes.contextLength, 32768);

    // 5b. RAM spill (40% offloaded to host RAM) -> proposes smaller catalog model (qwen3.5:9b)
    const spillRes = await verifyPulledModelRealityCheck({
      modelName: 'gemma4:12b',
      role: 'chat',
      vramCapMb: 12288,
      lang: 'ru',
      httpJsonFn: async (_method, urlPath) => {
        if (urlPath === '/api/show') return { ok: true, data: { capabilities: ['completion'] } };
        if (urlPath === '/api/generate') return { ok: true, data: { response: 'OK', eval_count: 8, eval_duration: 1_500_000_000 } };
        if (urlPath === '/api/ps') {
          return { ok: true, data: { models: [{ name: 'gemma4:12b', size: 10_000 * 1024 * 1024, size_vram: 6_000 * 1024 * 1024 }] } };
        }
        return { ok: false };
      },
    });
    assert.equal(spillRes.ok, false);
    assert.equal(spillRes.status, 'ram_spill');
    assert.equal(spillRes.ramSpillPct, 40);
    assert.ok(spillRes.suggestedDowngrade);
    assert.equal(spillRes.suggestedDowngrade.tag, 'qwen3.5:9b');
    assert.equal(getLastRealityCheckReport()?.status, 'ram_spill');

    // 5c. Slow throughput (< 8 tok/s) -> proposes downgrade from qwen3:4b to qwen2.5-coder:3b
    const slowRes = await verifyPulledModelRealityCheck({
      modelName: 'qwen3:4b',
      role: 'chat',
      vramCapMb: 4096,
      lang: 'en',
      httpJsonFn: async (_method, urlPath) => {
        if (urlPath === '/api/show') return { ok: true, data: {} };
        if (urlPath === '/api/generate') return { ok: true, data: { response: 'OK', eval_count: 8, eval_duration: 2_000_000_000 } };
        if (urlPath === '/api/ps') {
          return { ok: true, data: { models: [{ name: 'qwen3:4b', size: 3_000 * 1024 * 1024, size_vram: 3_000 * 1024 * 1024 }] } };
        }
        return { ok: false };
      },
    });
    assert.equal(slowRes.status, 'slow');
    assert.equal(slowRes.tokPerSec, 4);
    assert.equal(slowRes.suggestedDowngrade?.tag, 'qwen2.5-coder:3b');

    // 5d. Cascade pull integrates post-pull reality check when enabled
    const pullRes = await startGpuCascadePull({
      models: ['qwen3:4b'],
      installedTags: [],
      awaitCompletion: true,
      runRealityCheck: true,
      execStepFn: async () => ({ ok: true, source: 'ollama' }),
      httpJsonFn: async (_m, urlPath) => {
        if (urlPath === '/api/show') return { ok: true, data: {} };
        if (urlPath === '/api/generate') return { ok: true, data: { response: 'OK', eval_count: 10, eval_duration: 200_000_000 } };
        if (urlPath === '/api/ps') return { ok: true, data: { models: [{ name: 'qwen3:4b', size: 3000 * 1024 * 1024, size_vram: 3000 * 1024 * 1024 }] } };
        return { ok: false };
      },
    });
    assert.equal(pullRes.realityCheck?.status, 'ok');

    clearRealityCheckReport();
    assert.equal(getLastRealityCheckReport(), null);

    // Direct helper check
    const dg = selectDowngradeModelFromCatalog({ currentModel: 'qwen3.5:9b', role: 'chat', currentVramMb: 5600 });
    assert.equal(dg?.tag, 'qwen3:4b');
  } finally {
    if (prevCache === undefined) delete process.env.TUNNEL_CACHE_DIR;
    else process.env.TUNNEL_CACHE_DIR = prevCache;
  }
});

test('6. Compiled ui.html includes model catalog bar, Reality Check alert, downloadable catalog dropdowns, and 3-way GPU mode selector', () => {
  const uiHtml = fs.readFileSync(path.join(ROOT_DIR, 'sidecars', 'panel', 'ui.html'), 'utf8');
  assert.ok(uiHtml.includes('id="gpuModelCatalogBar"'));
  assert.ok(uiHtml.includes('id="btnRefreshModelCatalog"'));
  assert.ok(uiHtml.includes('id="gpuRealityCheckAlert"'));
  assert.ok(uiHtml.includes('id="btnApplyRealityDowngrade"'));
  assert.ok(uiHtml.includes('id="tunnelTourSetupGpuModeRow"'));
  assert.ok(uiHtml.includes('data-tour-setup="gpuMode:ai"'));
  assert.ok(uiHtml.includes('data-tour-setup="gpuMode:cpu"'));
  assert.ok(uiHtml.includes('refreshModelCatalogFromPanel'));
  assert.ok(uiHtml.includes('runGpuRealityCheck'));
  assert.ok(uiHtml.includes('is-catalog-downloadable'));
  assert.ok(uiHtml.includes('lg-select-dl-btn'));
  assert.ok(uiHtml.includes('lg-select-footer-action'));
  assert.ok(uiHtml.includes('startSingleGpuModelPull'));
});

test('7. getModelCatalogMeta exposes compact UI model lists and scripts/update-models-catalog.mjs safely discovers & merges new models', async () => {
  const meta = getModelCatalogMeta({ pluginRoot: ROOT_DIR });
  assert.ok(Array.isArray(meta.chatModels) && meta.chatModels.length >= 5);
  assert.ok(Array.isArray(meta.embedModels) && meta.embedModels.length >= 3);
  assert.equal(typeof meta.ageDays, 'number');
  assert.ok(meta.chatModels.every((m) => typeof m.tag === 'string' && Number(m.approxDiskGb) > 0 && Number(m.estVramMb) > 0));

  const {
    parseOllamaTagsHtml,
    matchHfMirrorTag,
    runCatalogUpdate,
  } = await import('../scripts/update-models-catalog.mjs');

  const parsed = parseOllamaTagsHtml(
    'qwen4',
    '<a href="/library/qwen4:9b">qwen4:9b</a><span>5.8GB</span><a href="/library/qwen4:9b-fp16">qwen4:9b-fp16</a><span>18GB</span><a href="/library/qwen4:30b-a3b">qwen4:30b-a3b</a><span>19.2 GB</span>'
  );
  assert.deepEqual(
    parsed.map((p) => p.tag),
    ['qwen4:9b', 'qwen4:30b-a3b']
  );
  assert.equal(parsed[0].approxDiskGb, 5.8);
  assert.equal(parsed[1].approxDiskGb, 19.2);

  const hfMatch = matchHfMirrorTag('qwen4:9b', [{ id: 'Qwen/Qwen4-9B-GGUF' }]);
  assert.equal(hfMatch, 'hf.co/Qwen/Qwen4-9B-GGUF:Q4_K_M');

  const tmpDir = makeTempDir('amr-catalog-updater-');
  const tmpCatalogPath = path.join(tmpDir, 'models-catalog.json');
  const tmpSummaryPath = path.join(tmpDir, 'summary.md');
  fs.copyFileSync(path.join(ROOT_DIR, 'models-catalog.json'), tmpCatalogPath);

  const fakeFetch = async (url) => {
    if (url.includes('huggingface.co/api/models') && url.includes('author=Qwen')) {
      return {
        ok: true,
        status: 200,
        text: JSON.stringify([
          { id: 'Qwen/Qwen4-9B-GGUF' },
          { id: 'Qwen/Qwen4-Embedding-2B-GGUF' },
        ]),
      };
    }
    if (url.includes('/library/qwen4/tags')) {
      return { ok: true, status: 200, text: '<div>qwen4:9b · 5.7GB</div><div>qwen4:30b-a3b · 19.5GB</div>' };
    }
    if (url.includes('/library/qwen4-embedding/tags')) {
      return { ok: true, status: 200, text: '<div>qwen4-embedding:2b · 1.2GB</div>' };
    }
    return { ok: false, status: 404, error: 'http_404', text: '' };
  };

  const upd = await runCatalogUpdate({
    catalogPath: tmpCatalogPath,
    summaryFile: tmpSummaryPath,
    write: true,
    nowIso: '2026-12-10T12:00:00Z',
    fetchFn: fakeFetch,
  });
  assert.equal(upd.ok, true);
  assert.equal(upd.changed, true);
  assert.ok(upd.added.includes('qwen4:9b'));
  assert.ok(upd.added.includes('qwen4:30b-a3b'));
  assert.ok(upd.added.includes('qwen4-embedding:2b'));

  const written = JSON.parse(fs.readFileSync(tmpCatalogPath, 'utf8'));
  const qwen4Entry = written.chatModels.find((m) => m.tag === 'qwen4:9b');
  const qwen4Moe = written.chatModels.find((m) => m.tag === 'qwen4:30b-a3b');
  const gemmaOrig = written.chatModels.find((m) => m.tag === 'gemma4:12b');
  assert.equal(qwen4Entry?.hfTag, 'hf.co/Qwen/Qwen4-9B-GGUF:Q4_K_M');
  assert.equal(qwen4Moe?.optInOnly, true);
  assert.equal(qwen4Moe?.architecture, 'moe');
  assert.equal(gemmaOrig?.qualityScore, 95, 'Existing hand-curated entries must remain intact');
  assert.ok(fs.readFileSync(tmpSummaryPath, 'utf8').includes('qwen4:9b'));

  // Re-running against updated catalog is idempotent (changed=false)
  const updAgain = await runCatalogUpdate({
    catalogPath: tmpCatalogPath,
    write: true,
    fetchFn: fakeFetch,
  });
  assert.equal(updAgain.ok, true);
  assert.equal(updAgain.changed, false);
});

test('8. fetchCatalogJsonWithRedirects follows allowlisted 301/302 redirects and blocks untrusted hosts or loops', async () => {
  const makeMockRequestImpl = (handler) => (options, cb) => {
    const req = new EventEmitter();
    req.destroy = () => {};
    req.end = () => {
      queueMicrotask(() => {
        const res = new EventEmitter();
        res.complete = true;
        res.setEncoding = () => {};
        res.resume = () => {};
        res.destroy = () => {};
        const spec = handler(options);
        res.statusCode = spec.statusCode;
        res.headers = spec.headers || {};
        cb(res);
        if (spec.body !== undefined) {
          res.emit('data', spec.body);
          res.emit('end');
        }
      });
    };
    return req;
  };

  // 1) Valid 301 redirect from old repo slug to renamed The-Tunnel slug on raw.githubusercontent.com
  const visited = [];
  const okRes = await fetchCatalogJsonWithRedirects(
    'https://raw.githubusercontent.com/vaszuevvas-coder/antigravity-model-router/main/models-catalog.json',
    {
      requestImpl: makeMockRequestImpl((opts) => {
        visited.push(`${opts.hostname}${opts.path}`);
        if (opts.path.includes('antigravity-model-router')) {
          return {
            statusCode: 301,
            headers: {
              location: 'https://raw.githubusercontent.com/vaszuevvas-coder/The-Tunnel/main/models-catalog.json',
            },
          };
        }
        return {
          statusCode: 200,
          body: JSON.stringify({ version: 1, updatedAt: '2026-12-27T00:00:00Z' }),
        };
      }),
    }
  );
  assert.equal(okRes.ok, true);
  assert.equal(okRes.data?.version, 1);
  assert.equal(visited.length, 2);
  assert.ok(visited[1].includes('/vaszuevvas-coder/The-Tunnel/main/models-catalog.json'));

  // 2) Redirect to untrusted host must be blocked
  const evilRes = await fetchCatalogJsonWithRedirects(
    'https://raw.githubusercontent.com/vaszuevvas-coder/antigravity-model-router/main/models-catalog.json',
    {
      requestImpl: makeMockRequestImpl(() => ({
        statusCode: 302,
        headers: { location: 'https://evil.example.com/models-catalog.json' },
      })),
    }
  );
  assert.equal(evilRes.ok, false);
  assert.equal(evilRes.error, 'disallowed_catalog_redirect');

  // 3) Protocol downgrade to http:// must be blocked
  const downgradeRes = await fetchCatalogJsonWithRedirects(
    'https://raw.githubusercontent.com/vaszuevvas-coder/antigravity-model-router/main/models-catalog.json',
    {
      requestImpl: makeMockRequestImpl(() => ({
        statusCode: 301,
        headers: { location: 'http://raw.githubusercontent.com/vaszuevvas-coder/The-Tunnel/main/models-catalog.json' },
      })),
    }
  );
  assert.equal(downgradeRes.ok, false);
  assert.equal(downgradeRes.error, 'disallowed_catalog_redirect');

  // 4) Redirect loop exceeding maxRedirects must fail safely
  const loopRes = await fetchCatalogJsonWithRedirects(
    'https://raw.githubusercontent.com/vaszuevvas-coder/antigravity-model-router/main/models-catalog.json',
    {
      maxRedirects: 2,
      requestImpl: makeMockRequestImpl(() => ({
        statusCode: 302,
        headers: { location: 'https://raw.githubusercontent.com/vaszuevvas-coder/The-Tunnel/main/models-catalog.json' },
      })),
    }
  );
  assert.equal(loopRes.ok, false);
  assert.equal(loopRes.error, 'too_many_redirects');
});
