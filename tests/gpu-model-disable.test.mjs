import {
  ROOT_DIR,
  closeServerSafely,
  makeTempDir,
  registerSuiteLifecycle,
} from './helpers/router-test-env.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import vm from 'node:vm';

import {
  GPU_MODEL_DISABLED,
  classifySkillWithLlm,
  critiqueEditedDiffLocally,
  destroyOllamaKeepAliveAgents,
  distillText,
  embedTexts,
  enforceVramCapInOllama,
  ensureEmbedModelWarm,
  ensureOllamaRunning,
  evaluateMoeProfileGuardrails,
  evaluateVramModelFit,
  generateLocalCommitSummary,
  generatePromptContinuation,
  indexWorkspaceVectors,
  isGpuChatEnabled,
  isGpuEmbedEnabled,
  isGpuModelDisabled,
  loadGpuConfig,
  loadWorkspaceVectorStore,
  normalizeGpuModelSelection,
  pullSingleOllamaModelWithFallback,
  runLocalProjectChat,
  runMoePreflightBenchmark,
  saveWorkspaceVectorStore,
  selectBestInstalledPairForCap,
  semanticSearchWorkspace,
  startGpuCascadePull,
  structureVoiceTranscriptLocally,
  unloadModelsExceedingBudget,
  warmGgufModelsInHostRam,
} from '../core/local-gpu-engine.mjs';
import { gpuRuntime, ramVectorCache } from '../core/gpu/gpu-shared-state.mjs';
import { handlePreInvocation } from '../core/hooks/pre-invocation.mjs';
import { applyHealthDoctorFix, diagnoseRuntimeHealth } from '../core/health-doctor.mjs';
import { RamMemoryEngine } from '../core/ram-memory-engine.mjs';
import { executeMcpToolWithDeps } from '../core/ram/ram-mcp-tools.mjs';
import {
  classifyGreyZoneWithLocalLlm,
  loadSemanticTriageStore,
  peekWarmSemanticTriage,
  warmSemanticTriagePrototypes,
} from '../core/semantic-triage.mjs';
import { sanitizeMergedState } from '../install.js';
import { sanitizeStatePatch, startSidecarPanel } from '../sidecars/panel/server.mjs';
import {
  invalidateGpuStatusPanelCache,
  invalidateGuardPulseCache,
} from '../sidecars/panel/lib/panel-telemetry-collectors.mjs';

registerSuiteLifecycle(test, {
  cleanupFns: [
    () => {
      if (gpuRuntime.distillCacheSaveTimer) {
        clearTimeout(gpuRuntime.distillCacheSaveTimer);
        gpuRuntime.distillCacheSaveTimer = null;
      }
      ramVectorCache.clear();
      destroyOllamaKeepAliveAgents();
    },
  ],
});

function createSpyOllamaServer({ tags = [], loaded = [] } = {}) {
  const calls = [];
  const state = {
    tags: [...tags],
    loaded: [...loaded],
  };
  const server = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      let body = null;
      try { body = raw ? JSON.parse(raw) : null; } catch {}
      calls.push({ method: req.method, url: req.url, body });

      if (req.url === '/api/tags') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ models: state.tags }));
        return;
      }
      if (req.url === '/api/ps') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ models: state.loaded }));
        return;
      }
      if ((req.url === '/api/generate' || req.url === '/api/embed') && body && body.keep_alive === 0) {
        const target = String(body.model || '').toLowerCase();
        state.loaded = state.loaded.filter((m) => String(m?.name || m?.model || '').toLowerCase() !== target);
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true, done: true }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: true, response: 'UNEXPECTED_OLLAMA_CALL', embeddings: [[0.1, 0.2]] }));
    });
  });

  return new Promise((resolveListen) => {
    server.listen(0, '127.0.0.1', () => {
      const port = server.address().port;
      resolveListen({
        server,
        url: `http://127.0.0.1:${port}`,
        calls,
        state,
        close: () => closeServerSafely(server),
      });
    });
  });
}

function createTestSidecarAppClass() {
  return class TestSidecarApp {
    constructor() {
      this._pages = new Map();
      this._apis = new Map();
      this._server = null;
    }
    page(p, handler) { this._pages.set(p, handler); }
    api(p, handler, method = 'POST') {
      if (!this._apis.has(p)) this._apis.set(p, new Map());
      this._apis.get(p).set(method.toUpperCase(), handler);
    }
    get port() { return this._server?.address()?.port || 0; }
    run() {
      const server = http.createServer(async (req, res) => {
        const u = new URL(req.url || '/', 'http://127.0.0.1');
        if (this._apis.has(u.pathname)) {
          const handler = this._apis.get(u.pathname).get(req.method);
          if (!handler) {
            res.writeHead(405, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: 'Method Not Allowed' }));
            return;
          }
          let raw = '';
          req.on('data', (c) => { raw += c; });
          req.on('end', async () => {
            try {
              const data = {};
              for (const [k, v] of u.searchParams.entries()) data[k] = v;
              if (raw) Object.assign(data, JSON.parse(raw));
              const result = await handler(data, req);
              const code = typeof result?.status === 'number' ? result.status : 200;
              res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
              res.end(JSON.stringify(result));
            } catch (err) {
              res.writeHead(500, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ ok: false, error: err?.message || 'Internal Error' }));
            }
          });
          return;
        }
        res.writeHead(404);
        res.end('Not found');
      });
      this._server = server;
      return new Promise((resolveListen) => server.listen(0, '127.0.0.1', () => resolveListen(server)));
    }
    close() {
      const srv = this._server;
      this._server = null;
      return closeServerSafely(srv);
    }
  };
}

async function panelReq(baseUrl, pathname, body = null) {
  const res = await fetch(`${baseUrl}${pathname}`, {
    method: body ? 'POST' : 'GET',
    headers: {
      Origin: baseUrl,
      'x-router-panel': 'antigravity-v38',
      ...(body ? { 'Content-Type': 'application/json' } : {}),
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, data: await res.json() };
}

function extractFn(src, signature) {
  const idx = src.indexOf(signature);
  assert.ok(idx !== -1, `Function signature not found: ${signature}`);
  const braceStart = src.indexOf('{', idx);
  assert.ok(braceStart !== -1, `Opening brace not found for: ${signature}`);
  let depth = 0;
  let inSingle = false;
  let inDouble = false;
  let inTemplate = false;
  let inLineComment = false;
  let inBlockComment = false;
  for (let i = braceStart; i < src.length; i++) {
    const ch = src[i];
    const next = src[i + 1];
    if (inLineComment) { if (ch === '\n') inLineComment = false; continue; }
    if (inBlockComment) { if (ch === '*' && next === '/') { inBlockComment = false; i++; } continue; }
    if (inSingle) { if (ch === '\\') { i++; continue; } if (ch === "'") inSingle = false; continue; }
    if (inDouble) { if (ch === '\\') { i++; continue; } if (ch === '"') inDouble = false; continue; }
    if (inTemplate) { if (ch === '\\') { i++; continue; } if (ch === '`') inTemplate = false; continue; }
    if (ch === '/' && next === '/') { inLineComment = true; i++; continue; }
    if (ch === '/' && next === '*') { inBlockComment = true; i++; continue; }
    if (ch === "'") { inSingle = true; continue; }
    if (ch === '"') { inDouble = true; continue; }
    if (ch === '`') { inTemplate = true; continue; }
    if (ch === '{') depth++;
    else if (ch === '}') {
      depth--;
      if (depth === 0) return src.slice(idx, i + 1);
    }
  }
  throw new Error(`Unclosed function block for: ${signature}`);
}

function makeClassList(initial = []) {
  const set = new Set(initial);
  return {
    add: (...cls) => cls.forEach((c) => set.add(c)),
    remove: (...cls) => cls.forEach((c) => set.delete(c)),
    contains: (c) => set.has(c),
    toggle: (c, force) => {
      if (force === undefined) {
        if (set.has(c)) { set.delete(c); return false; }
        set.add(c);
        return true;
      }
      if (force) set.add(c);
      else set.delete(c);
      return Boolean(force);
    },
  };
}

function makeMockEl(tagName = 'div', id = '') {
  const attrs = new Map();
  const children = [];
  let _innerHTML = '';
  let _value = '';
  const el = {
    tagName: String(tagName).toUpperCase(),
    id,
    textContent: '',
    checked: false,
    disabled: false,
    hidden: false,
    title: '',
    className: '',
    dataset: {},
    style: {},
    parentNode: null,
    children,
    classList: makeClassList(),
    get innerHTML() { return _innerHTML; },
    set innerHTML(v) {
      _innerHTML = String(v ?? '');
      if (_innerHTML === '') children.length = 0;
    },
    get options() { return children; },
    get value() { return _value; },
    set value(v) { _value = String(v ?? ''); },
    get selectedIndex() {
      return children.findIndex((c) => c.value === _value);
    },
    appendChild(child) {
      child.parentNode = el;
      children.push(child);
      return child;
    },
    getAttribute(k) { return attrs.has(k) ? attrs.get(k) : null; },
    setAttribute(k, v) { attrs.set(k, String(v)); },
    removeAttribute(k) { attrs.delete(k); },
    closest(sel) {
      const targetTag = String(sel || '').trim().toUpperCase();
      let cur = el;
      while (cur) {
        if (cur.tagName === targetTag) return cur;
        cur = cur.parentNode;
      }
      return null;
    },
    querySelector(sel) {
      if (sel.startsWith('.')) {
        const cls = sel.slice(1);
        return children.find((c) => c.classList?.contains(cls)) || null;
      }
      return null;
    },
  };
  return el;
}

// =========================================================================
// 1. Core state & sanitization
// =========================================================================
test('1. Core state helpers, loadGpuConfig, sanitizeStatePatch, and install.js sanitizeMergedState preserve/normalize disabled sentinel', () => {
  assert.equal(GPU_MODEL_DISABLED, 'disabled');

  for (const raw of ['disabled', 'DISABLED', '  off ', 'None', 'none']) {
    assert.equal(isGpuModelDisabled(raw), true, `Expected disabled for ${JSON.stringify(raw)}`);
    assert.equal(normalizeGpuModelSelection(raw, 'gemma4:12b'), 'disabled');
  }
  for (const raw of ['gemma4:12b', 'qwen3-embedding:4b', '', null, undefined, 0, {}]) {
    assert.equal(isGpuModelDisabled(raw), false, `Expected non-disabled for ${JSON.stringify(raw)}`);
  }
  assert.equal(normalizeGpuModelSelection('  gemma4:12b  ', 'fallback'), 'gemma4:12b');
  assert.equal(normalizeGpuModelSelection('   ', 'fallback'), 'fallback');

  assert.equal(isGpuChatEnabled({ gpuEnabled: true, gpuChatModel: 'gemma4:12b' }), true);
  assert.equal(isGpuChatEnabled({ gpuEnabled: false, gpuChatModel: 'gemma4:12b' }), false);
  assert.equal(isGpuChatEnabled({ gpuEnabled: true, gpuChatModel: 'disabled' }), false);
  assert.equal(isGpuChatEnabled({ gpuEnabled: true, gpuChatModel: 'OFF' }), false);

  assert.equal(isGpuEmbedEnabled({ gpuEnabled: true, gpuSemanticSearch: true, gpuEmbedModel: 'qwen3-embedding:0.6b' }), true);
  assert.equal(isGpuEmbedEnabled({ gpuEnabled: true, gpuSemanticSearch: false, gpuEmbedModel: 'qwen3-embedding:0.6b' }), false);
  assert.equal(isGpuEmbedEnabled({ gpuEnabled: false, gpuSemanticSearch: true, gpuEmbedModel: 'qwen3-embedding:0.6b' }), false);
  assert.equal(isGpuEmbedEnabled({ gpuEnabled: true, gpuSemanticSearch: true, gpuEmbedModel: 'disabled' }), false);
  assert.equal(isGpuEmbedEnabled({ gpuEnabled: true, gpuSemanticSearch: true, gpuEmbedModel: 'none' }), false);

  const cfgDirect = loadGpuConfig({
    gpuEnabled: true,
    gpuMaxVramMb: 12288,
    gpuChatModel: 'disabled',
    gpuEmbedModel: 'disabled',
  });
  assert.equal(cfgDirect.gpuChatModel, 'disabled');
  assert.equal(cfgDirect.gpuEmbedModel, 'disabled');

  const cfgAliases = loadGpuConfig({
    gpuEnabled: true,
    gpuMaxVramMb: 12288,
    gpuChatModel: '  OFF ',
    gpuEmbedModel: 'NONE',
  });
  assert.equal(cfgAliases.gpuChatModel, 'disabled');
  assert.equal(cfgAliases.gpuEmbedModel, 'disabled');

  const patched = sanitizeStatePatch({
    gpuChatModel: 'off',
    gpuEmbedModel: 'None',
  });
  assert.equal(patched.gpuChatModel, 'disabled');
  assert.equal(patched.gpuEmbedModel, 'disabled');

  const patchedDirect = sanitizeStatePatch({
    gpuChatModel: 'disabled',
    gpuEmbedModel: 'disabled',
  });
  assert.equal(patchedDirect.gpuChatModel, 'disabled');
  assert.equal(patchedDirect.gpuEmbedModel, 'disabled');

  const merged = sanitizeMergedState({
    gpuEnabled: true,
    gpuChatModel: 'disabled',
    gpuEmbedModel: 'disabled',
    uiLanguage: 'ru',
  });
  assert.equal(merged.gpuChatModel, 'disabled');
  assert.equal(merged.gpuEmbedModel, 'disabled');
});

// =========================================================================
// 2. VRAM fit & eviction
// =========================================================================
test('2. evaluateVramModelFit handles disabled chat and disabled embed without false mismatch or wasted reserve', () => {
  // Chat disabled: no mismatch, no download prompt, even with empty tags & small cap
  const fitChatOff = evaluateVramModelFit({
    cfg: {
      gpuEnabled: true,
      gpuMaxVramMb: 4096,
      gpuChatModel: 'disabled',
      gpuEmbedModel: 'qwen3-embedding:0.6b',
      gpuSemanticSearch: true,
    },
    tagModels: [],
    loadedModels: [],
  });
  assert.equal(fitChatOff.chatModelDisabled, true);
  assert.equal(fitChatOff.embedModelDisabled, false);
  assert.equal(fitChatOff.selectedChatModel, 'disabled');
  assert.equal(fitChatOff.selectedChatFits, true);
  assert.equal(fitChatOff.selectedSizeFits, true);
  assert.equal(fitChatOff.selectedChatDownloaded, true);
  assert.equal(fitChatOff.needsModelDownload, false);
  assert.equal(fitChatOff.reasonRu, '');
  assert.equal(fitChatOff.reasonEn, '');

  // Embed disabled: embedReserveMb = 0, full capMb granted to chatVramBudgetMb
  const fitEmbedOff = evaluateVramModelFit({
    cfg: {
      gpuEnabled: true,
      gpuMaxVramMb: 12288,
      gpuChatModel: 'qwen3.5:9b',
      gpuEmbedModel: 'disabled',
      gpuSemanticSearch: true,
    },
    tagModels: [{ name: 'qwen3.5:9b', size: 6.5 * 1024 ** 3 }],
    loadedModels: [],
  });
  assert.equal(fitEmbedOff.embedModelDisabled, true);
  assert.equal(fitEmbedOff.chatModelDisabled, false);
  assert.equal(fitEmbedOff.embedReserveMb, 0);
  assert.equal(fitEmbedOff.chatVramBudgetMb, 12288);
  assert.equal(fitEmbedOff.selectedChatFits, true);
});

test('3. unloadModelsExceedingBudget, enforceVramCapInOllama, ensureOllamaRunning, and warmGgufModelsInHostRam enforce disabled eviction', async () => {
  const mkMockHttp = (loadedModels, tags = []) => {
    const reqs = [];
    const fn = async (method, urlPath, body) => {
      reqs.push({ method, urlPath, body });
      if (urlPath === '/api/ps') return { ok: true, data: { models: loadedModels } };
      if (urlPath === '/api/tags') return { ok: true, data: { models: tags } };
      return { ok: true, data: { done: true } };
    };
    return { fn, reqs };
  };

  const GB = 1024 ** 3;
  const loadedPair = [
    { name: 'qwen3:4b', size: Math.round(3.2 * GB), size_vram: Math.round(3.2 * GB) },
    { name: 'qwen3-embedding:4b', size: Math.round(2.8 * GB), size_vram: Math.round(2.8 * GB) },
  ];

  // (a) Chat disabled on 16 GB cap (6 GB / 16 GB < 75% utilization!): chat MUST unload, embed stays warm
  {
    const { fn, reqs } = mkMockHttp(loadedPair, loadedPair);
    const res = await enforceVramCapInOllama({
      cfgOverride: {
        gpuEnabled: true,
        gpuMaxVramMb: 16384,
        gpuChatModel: 'disabled',
        gpuEmbedModel: 'qwen3-embedding:4b',
      },
      httpJsonFn: fn,
      hwProbeFn: () => ({ available: true, totalMb: 16384, freeMb: 10000, vramReliable: true }),
    });
    assert.deepEqual(res.unloaded, ['qwen3:4b']);
    assert.deepEqual(res.kept.map((m) => m.name), ['qwen3-embedding:4b']);
    const unloadReq = reqs.find((r) => r.urlPath === '/api/generate' && r.body?.keep_alive === 0);
    assert.equal(unloadReq?.body?.model, 'qwen3:4b');
    assert.equal(reqs.some((r) => r.urlPath === '/api/embed' && r.body?.keep_alive === 0), false);
  }

  // (b) Symmetrical: embed disabled on 16 GB cap -> embed MUST unload, chat stays warm
  {
    const { fn, reqs } = mkMockHttp(loadedPair, loadedPair);
    const res = await enforceVramCapInOllama({
      cfgOverride: {
        gpuEnabled: true,
        gpuMaxVramMb: 16384,
        gpuChatModel: 'qwen3:4b',
        gpuEmbedModel: 'disabled',
      },
      httpJsonFn: fn,
      hwProbeFn: () => ({ available: true, totalMb: 16384, freeMb: 10000, vramReliable: true }),
    });
    assert.deepEqual(res.unloaded, ['qwen3-embedding:4b']);
    assert.deepEqual(res.kept.map((m) => m.name), ['qwen3:4b']);
    const unloadReq = reqs.find((r) => r.urlPath === '/api/embed' && r.body?.keep_alive === 0);
    assert.equal(unloadReq?.body?.model, 'qwen3-embedding:4b');
    assert.equal(reqs.some((r) => r.urlPath === '/api/generate' && r.body?.keep_alive === 0), false);
  }

  // (c) forceUnloadModels unloads custom non-regex tag even when well under budget
  {
    const loadedCustom = [
      { name: 'my-custom-vec:v1', size: Math.round(1.5 * GB), size_vram: Math.round(1.5 * GB) },
      { name: 'qwen3:4b', size: Math.round(3.2 * GB), size_vram: Math.round(3.2 * GB) },
    ];
    const { fn, reqs } = mkMockHttp(loadedCustom, loadedCustom);
    const res = await unloadModelsExceedingBudget({
      cfg: {
        gpuEnabled: true,
        gpuMaxVramMb: 16384,
        gpuChatModel: 'qwen3:4b',
        gpuEmbedModel: 'disabled',
        gpuEndpoint: 'http://127.0.0.1:11434',
      },
      loadedModels: loadedCustom,
      tagModels: loadedCustom,
      callHttp: fn,
      forceUnloadModels: ['my-custom-vec:v1'],
    });
    assert.deepEqual(res.unloaded, ['my-custom-vec:v1']);
    assert.deepEqual(res.remainingRec.map((m) => m.name), ['qwen3:4b']);
    assert.equal(reqs.some((r) => r.body?.model === 'my-custom-vec:v1' && r.body?.keep_alive === 0), true);
  }

  // (d) Both models disabled -> ALL unloaded, ensureOllamaRunning skips, warmGgufModelsInHostRam skips
  {
    const { fn } = mkMockHttp(loadedPair, loadedPair);
    const enf = await enforceVramCapInOllama({
      cfgOverride: {
        gpuEnabled: true,
        gpuMaxVramMb: 16384,
        gpuChatModel: 'disabled',
        gpuEmbedModel: 'disabled',
      },
      httpJsonFn: fn,
    });
    assert.equal(enf.unloaded.length, 2);
    assert.deepEqual(enf.kept, []);

    const ensureRes = await ensureOllamaRunning({
      gpuEnabled: true,
      gpuChatModel: 'disabled',
      gpuEmbedModel: 'disabled',
      gpuEndpoint: 'http://127.0.0.1:1',
    });
    assert.equal(ensureRes.ok, false);
    assert.equal(ensureRes.running, false);
    assert.equal(ensureRes.started, false);
    assert.equal(ensureRes.reason, 'all_gpu_models_disabled');

    const warmRes = await warmGgufModelsInHostRam({
      cfgOverride: {
        gpuEnabled: true,
        gpuWarmHostRamCache: true,
        gpuChatModel: 'disabled',
        gpuEmbedModel: 'disabled',
      },
      freeRamMbOverride: 32768,
      force: true,
    });
    assert.equal(warmRes.ok, false);
    assert.equal(warmRes.skippedReason, 'all_models_disabled');
    assert.equal(warmRes.blobsWarmed, 0);
    assert.equal(warmRes.warmedMb, 0);
  }
});

// =========================================================================
// 3. Panel server routes (state-telemetry.mjs & gpu-hardware.mjs)
// =========================================================================
test('4. Panel routes preserve disabled on VRAM cap edits, restore pair on auto_apply, and block disabled GPU actions cleanly', async () => {
  const tmpDir = makeTempDir('amr-panel-gpu-dis-');
  const statePath = path.join(tmpDir, 'router-state.json');
  const GB = 1024 ** 3;
  const spy = await createSpyOllamaServer({
    tags: [
      { name: 'qwen3:4b', size: Math.round(3.2 * GB) },
      { name: 'qwen3.5:9b', size: Math.round(6.6 * GB) },
      { name: 'qwen3-embedding:0.6b', size: Math.round(0.65 * GB) },
      { name: 'qwen3-embedding:4b', size: Math.round(2.8 * GB) },
    ],
    loaded: [
      { name: 'qwen3:4b', size: Math.round(3.2 * GB), size_vram: Math.round(3.2 * GB) },
      { name: 'qwen3-embedding:4b', size: Math.round(2.8 * GB), size_vram: Math.round(2.8 * GB) },
    ],
  });

  const prevStatePath = process.env.TUNNEL_TEST_STATE_PATH;
  const prevIsolate = process.env.TUNNEL_TEST_ISOLATE_INSTALLED;
  let app = null;

  try {
    fs.writeFileSync(
      statePath,
      JSON.stringify({
        uiLanguage: 'ru',
        gpuEnabled: true,
        gpuEndpoint: spy.url,
        gpuMaxVramMb: 12288,
        gpuChatModel: 'disabled',
        gpuEmbedModel: 'qwen3-embedding:4b',
        gpuSemanticSearch: true,
        hardwareProfiled: true,
        onboardingCompleted: true,
      }, null, 2),
      'utf8'
    );
    process.env.TUNNEL_TEST_STATE_PATH = statePath;
    // Allow full state-telemetry VRAM enforcement branch against our local spy Ollama
    process.env.TUNNEL_TEST_ISOLATE_INSTALLED = '0';
    invalidateGpuStatusPanelCache();
    invalidateGuardPulseCache();

    app = await startSidecarPanel({ SidecarAppClass: createTestSidecarAppClass(), disableWatchdog: true });
    const baseUrl = `http://127.0.0.1:${app.port}`;

    // (a) Changing gpuMaxVramMb when gpuChatModel='disabled' MUST strictly preserve 'disabled'
    const vramRes1 = await panelReq(baseUrl, '/api/state', { fast: true, gpuMaxVramMb: 8192 });
    assert.equal(vramRes1.status, 200);
    assert.equal(vramRes1.data.ok, true);
    assert.equal(vramRes1.data.state.gpuChatModel, 'disabled', 'VRAM cap change must never overwrite disabled chat model');
    assert.equal(vramRes1.data.state.gpuMaxVramMb, 8192);
    assert.ok(
      Array.isArray(vramRes1.data.capEnforcement?.unloaded) && vramRes1.data.capEnforcement.unloaded.includes('qwen3:4b'),
      'Disabled chat model must be evicted from Ollama on enforcement'
    );

    // (b) Disabling embed model too & changing gpuMaxVramMb again MUST preserve both 'disabled'
    const disEmbedRes = await panelReq(baseUrl, '/api/state', { fast: true, gpuEmbedModel: 'disabled' });
    assert.equal(disEmbedRes.status, 200);
    assert.equal(disEmbedRes.data.ok, true);
    assert.equal(disEmbedRes.data.state.gpuEmbedModel, 'disabled');
    assert.ok(
      Array.isArray(disEmbedRes.data.capEnforcement?.unloaded) && disEmbedRes.data.capEnforcement.unloaded.includes('qwen3-embedding:4b'),
      'Newly disabled embed model must be evicted from Ollama'
    );
    const vramRes2 = await panelReq(baseUrl, '/api/state', { fast: true, gpuMaxVramMb: 12288 });
    assert.equal(vramRes2.status, 200);
    assert.equal(vramRes2.data.ok, true);
    assert.equal(vramRes2.data.state.gpuChatModel, 'disabled', 'Chat must stay disabled on VRAM resize');
    assert.equal(vramRes2.data.state.gpuEmbedModel, 'disabled', 'Embed must stay disabled on VRAM resize');

    // (c) /api/gpu actions for disabled roles return { ok: false, disabled: true } + localized error and ZERO inference calls
    spy.calls.length = 0;

    const tdRu = await panelReq(baseUrl, '/api/gpu', { action: 'test_distill' });
    assert.equal(tdRu.status, 200);
    assert.equal(tdRu.data.ok, false);
    assert.equal(tdRu.data.disabled, true);
    assert.match(tdRu.data.error, /отключена/i);

    const warmRu = await panelReq(baseUrl, '/api/gpu', { action: 'warm' });
    assert.equal(warmRu.status, 200);
    assert.equal(warmRu.data.ok, false);
    assert.equal(warmRu.data.disabled, true);
    assert.match(warmRu.data.error, /отключена/i);

    const rcChat = await panelReq(baseUrl, '/api/gpu', { action: 'reality_check', role: 'chat' });
    assert.equal(rcChat.status, 200);
    assert.equal(rcChat.data.ok, false);
    assert.equal(rcChat.data.disabled, true);
    assert.match(rcChat.data.error, /отключена/i);

    const rcEmbed = await panelReq(baseUrl, '/api/gpu', { action: 'reality_check', role: 'embed' });
    assert.equal(rcEmbed.status, 200);
    assert.equal(rcEmbed.data.ok, false);
    assert.equal(rcEmbed.data.disabled, true);
    assert.match(rcEmbed.data.error, /отключена/i);

    const dgChatRu = await panelReq(baseUrl, '/api/gpu', { action: 'apply_downgrade', role: 'chat', model: 'disabled' });
    assert.equal(dgChatRu.status, 200);
    assert.equal(dgChatRu.data.ok, false);
    assert.equal(dgChatRu.data.disabled, true);
    assert.match(dgChatRu.data.error, /отключ/i);

    const dgEmbedRu = await panelReq(baseUrl, '/api/gpu', { action: 'apply_downgrade', role: 'embed', model: 'disabled' });
    assert.equal(dgEmbedRu.status, 200);
    assert.equal(dgEmbedRu.data.ok, false);
    assert.equal(dgEmbedRu.data.disabled, true);
    assert.match(dgEmbedRu.data.error, /отключ/i);

    // Check EN localization on disabled errors too
    await panelReq(baseUrl, '/api/state', { fast: true, uiLanguage: 'en' });
    const tdEn = await panelReq(baseUrl, '/api/gpu', { action: 'test_distill' });
    assert.equal(tdEn.data.ok, false);
    assert.equal(tdEn.data.disabled, true);
    assert.match(tdEn.data.error, /disabled/i);

    const dgChatEn = await panelReq(baseUrl, '/api/gpu', { action: 'apply_downgrade', role: 'chat', model: 'disabled' });
    assert.equal(dgChatEn.status, 200);
    assert.equal(dgChatEn.data.ok, false);
    assert.equal(dgChatEn.data.disabled, true);
    assert.match(dgChatEn.data.error, /disabled/i);

    assert.equal(
      spy.calls.filter((c) => c.url === '/api/generate' || c.url === '/api/chat' || c.url === '/api/embed').length,
      0,
      'Disabled /api/gpu actions must make ZERO inference/embed calls to Ollama'
    );

    // (d) Manual hardware auto-calibrate (auto_apply) picks/applies full optimal pair even when state was 'disabled'
    const autoRes = await panelReq(baseUrl, '/api/hardware', { action: 'auto_apply' });
    assert.equal(autoRes.status, 200);
    assert.equal(autoRes.data.ok, true);
    assert.equal(isGpuModelDisabled(autoRes.data.state.gpuChatModel), false, 'auto_apply must pick a real chat model');
    assert.equal(isGpuModelDisabled(autoRes.data.state.gpuEmbedModel), false, 'auto_apply must pick a real embed model');
    assert.ok(autoRes.data.state.gpuChatModel.length > 0);
    assert.ok(autoRes.data.state.gpuEmbedModel.length > 0);
  } finally {
    if (app) await app.close();
    await spy.close();
    if (prevStatePath === undefined) delete process.env.TUNNEL_TEST_STATE_PATH;
    else process.env.TUNNEL_TEST_STATE_PATH = prevStatePath;
    if (prevIsolate === undefined) delete process.env.TUNNEL_TEST_ISOLATE_INSTALLED;
    else process.env.TUNNEL_TEST_ISOLATE_INSTALLED = prevIsolate;
    invalidateGpuStatusPanelCache();
    invalidateGuardPulseCache();
  }
});

// =========================================================================
// 4. Feature guards — Chat disabled (ZERO Ollama HTTP calls)
// =========================================================================
test('5. Chat-disabled feature guards make ZERO Ollama calls across distill, critic, chat, composer, skills, pre-invocation, and health-doctor', async () => {
  const spy = await createSpyOllamaServer();
  let injectedHttpCalls = 0;
  const failHttp = async () => {
    injectedHttpCalls += 1;
    throw new Error('HTTP must NOT be called when chat model is disabled');
  };

  const chatDisabledCfg = {
    gpuEnabled: true,
    gpuEndpoint: spy.url,
    gpuMaxVramMb: 16384,
    gpuChatModel: 'disabled',
    gpuEmbedModel: 'qwen3-embedding:0.6b',
    gpuPostEditCritic: true,
    gpuSemanticSearch: true,
    uiLanguage: 'en',
  };

  try {
    // distillText
    const distRes = await distillText({
      text: 'TypeError: boom\n'.repeat(30),
      cfgOverride: chatDisabledCfg,
      httpJsonFn: failHttp,
    });
    assert.equal(distRes.ok, false);
    assert.equal(distRes.disabled, true);

    // critiqueEditedDiffLocally: keeps CPU ref bug scan, NEVER falls back to qwen3:4b
    const criticBug = await critiqueEditedDiffLocally({
      filePath: 'src/demo.mjs',
      oldText: 'export function run(x) {\n  return x + 1;\n}\n',
      newText: 'export function run(x) {\n  return undeclaredHelperFn(x) + 1;\n}\n',
      cfgOverride: chatDisabledCfg,
      httpJsonFn: failHttp,
    });
    assert.equal(criticBug.ok, true);
    assert.equal(criticBug.hasBug, true);
    assert.equal(criticBug.source, 'cpu_ref_guard');

    const criticClean = await critiqueEditedDiffLocally({
      filePath: 'src/demo.mjs',
      oldText: 'export function run(x) {\n  return x + 1;\n}\n',
      newText: 'export function run(x) {\n  const adjustedValue = Number(x) + 42;\n  return adjustedValue;\n}\n',
      cfgOverride: chatDisabledCfg,
      httpJsonFn: failHttp,
    });
    assert.equal(criticClean.ok, true);
    assert.equal(criticClean.hasBug, false);
    assert.equal(criticClean.source, 'cpu_ref_guard');

    // runLocalProjectChat
    const chatRes = await runLocalProjectChat({
      query: 'Explain router flow',
      cfgOverride: chatDisabledCfg,
      httpJsonFn: failHttp,
    });
    assert.equal(chatRes.ok, false);
    assert.equal(chatRes.disabled, true);
    assert.equal(chatRes.reason, 'chat_model_disabled');

    // generatePromptContinuation
    const contRes = await generatePromptContinuation({
      draft: 'Refactor the authentication middleware to support',
      cfgOverride: chatDisabledCfg,
      httpJsonFn: failHttp,
    });
    assert.equal(contRes.ok, false);
    assert.equal(contRes.disabled, true);
    assert.equal(contRes.reason, 'chat_model_disabled');

    // generateLocalCommitSummary -> deterministic fallback, 0 Ollama calls
    const commitRes = await generateLocalCommitSummary({
      diffText: '+export function add(a, b) { return a + b; }\n',
      changedFiles: ['core/math.mjs'],
      cfgOverride: chatDisabledCfg,
      httpJsonFn: failHttp,
      lang: 'en',
    });
    assert.equal(commitRes.ok, true);
    assert.equal(commitRes.viaGpu, false);
    assert.ok(typeof commitRes.commitMessage === 'string' && commitRes.commitMessage.length > 0);

    // structureVoiceTranscriptLocally -> deterministic fallback, 0 Ollama calls
    const voiceRes = await structureVoiceTranscriptLocally({
      rawTranscript: 'Please refactor the cache loader and add unit tests for retry backoff',
      cfgOverride: chatDisabledCfg,
      httpJsonFn: failHttp,
      lang: 'en',
    });
    assert.equal(voiceRes.ok, true);
    assert.equal(voiceRes.viaGpu, false);
    assert.ok(typeof voiceRes.structuredPrompt === 'string' && voiceRes.structuredPrompt.length > 0);

    // classifySkillWithLlm
    const skillRes = await classifySkillWithLlm(
      'Audit my Chrome accessibility layout',
      [{ slug: 'a11y-debugging', description: 'Accessibility debugging' }],
      { cfgOverride: chatDisabledCfg, chatHttpFn: failHttp }
    );
    assert.equal(skillRes.ok, false);
    assert.equal(skillRes.disabled, true);
    assert.equal(skillRes.reason, 'chat_model_disabled');

    // handlePreInvocation: no "(disabled |" or gpu_distill directive when chat is disabled
    const wsTmp = makeTempDir('amr-preinv-dis-');
    const hugePrompt = `Analyze this error dump:\n${'ERROR line stackframe token noise\n'.repeat(120)}`;
    const preOut = await handlePreInvocation(
      {
        conversationId: `conv-chat-dis-${Date.now()}`,
        workspacePath: wsTmp,
        userInput: hugePrompt,
        _forceFullPreInvocation: true,
      },
      {
        ...chatDisabledCfg,
        ramCacheEnabled: false,
        confirmBeforeRun: false,
        showBadge: false,
      }
    );
    const preText = JSON.stringify(preOut || {});
    assert.equal(preText.includes('(disabled |'), false, 'PreInvocation must never emit "(disabled |" model directive');
    assert.equal(preText.includes('run gpu_distill first'), false, 'PreInvocation must not suggest gpu_distill when chat model is disabled');

    // diagnoseRuntimeHealth + applyHealthDoctorFix
    const diagCache = makeTempDir('amr-health-dis-');
    const healthChatDis = diagnoseRuntimeHealth({
      cacheDir: diagCache,
      state: { gpuEnabled: true, gpuChatModel: 'disabled', gpuEmbedModel: 'qwen3-embedding:0.6b', ramCacheEnabled: false },
      gpuStatus: {
        ollama: { installed: true, running: true },
        vramFit: { selectedChatFits: false, bestFallbackChatModel: 'qwen3:4b' },
      },
    });
    assert.equal(healthChatDis.issues.some((i) => i.id === 'vram_mismatch'), false, 'No vram_mismatch when chat model is disabled');

    let savedStateCalls = 0;
    const fixFallback = await applyHealthDoctorFix({
      fixAction: 'apply_vram_fallback',
      cacheDir: diagCache,
      state: { gpuEnabled: true, gpuChatModel: 'disabled', gpuEmbedModel: 'qwen3-embedding:0.6b' },
      gpuStatus: { vramFit: { selectedChatFits: false, bestFallbackChatModel: 'qwen3:4b' } },
      saveStateFn: () => { savedStateCalls += 1; },
    });
    assert.equal(savedStateCalls, 0, 'apply_vram_fallback must never overwrite disabled gpuChatModel');
    assert.equal(fixFallback.applied, 0);
    assert.equal(fixFallback.log[0]?.skipped, true);

    const healthBothDis = diagnoseRuntimeHealth({
      cacheDir: diagCache,
      state: { gpuEnabled: true, gpuChatModel: 'disabled', gpuEmbedModel: 'disabled', ramCacheEnabled: false },
      gpuStatus: {
        ollama: { installed: true, running: false },
        vramFit: { selectedChatFits: false, bestFallbackChatModel: 'qwen3:4b' },
      },
    });
    assert.equal(healthBothDis.issues.some((i) => i.id === 'ollama_offline'), false, 'No ollama_offline when both models are disabled');
    assert.equal(healthBothDis.issues.some((i) => i.id === 'vram_mismatch'), false);

    let startOllamaCalls = 0;
    const fixStart = await applyHealthDoctorFix({
      fixAction: 'start_ollama',
      cacheDir: diagCache,
      state: { gpuEnabled: true, gpuChatModel: 'disabled', gpuEmbedModel: 'disabled' },
      startOllamaFn: () => { startOllamaCalls += 1; return { ok: true }; },
    });
    assert.equal(startOllamaCalls, 0, 'start_ollama must skip when both models are disabled');
    assert.equal(fixStart.log[0]?.skipped, true);

    assert.equal(injectedHttpCalls, 0, 'Injected HTTP mock must have 0 calls');
    assert.equal(spy.calls.length, 0, `Spy Ollama must have 0 calls, got: ${JSON.stringify(spy.calls)}`);
  } finally {
    await spy.close();
  }
});

// =========================================================================
// 5. Feature guards — Embed disabled & MCP tools (ZERO Ollama HTTP calls)
// =========================================================================
test('6. Embed-disabled guards make ZERO Ollama calls, preserve vector store on disk, fall back to BM25F, and guard MCP tools', async () => {
  const spy = await createSpyOllamaServer();
  let injectedHttpCalls = 0;
  const failHttp = async () => {
    injectedHttpCalls += 1;
    throw new Error('HTTP must NOT be called when embed model is disabled');
  };

  const wsDir = makeTempDir('amr-embed-dis-ws-');
  const vecCacheDir = makeTempDir('amr-embed-dis-cache-');
  const stateDir = makeTempDir('amr-embed-dis-state-');
  const statePath = path.join(stateDir, 'router-state.json');
  const prevStatePath = process.env.TUNNEL_TEST_STATE_PATH;

  fs.writeFileSync(
    path.join(wsDir, 'auth-service.mjs'),
    'export function verifySessionJwtToken(token) {\n  return Boolean(token && token.startsWith("jwt_"));\n}\n',
    'utf8'
  );

  const embedDisabledCfg = {
    gpuEnabled: true,
    gpuEndpoint: spy.url,
    gpuMaxVramMb: 12288,
    gpuChatModel: 'gemma4:12b',
    gpuEmbedModel: 'disabled',
    gpuSemanticSearch: true,
    uiLanguage: 'en',
  };

  const ram = new RamMemoryEngine({ startWatcher: false });

  try {
    // Seed an existing workspace vector store file on disk under a real model
    const seedCfg = { ...embedDisabledCfg, gpuEmbedModel: 'qwen3-embedding:0.6b' };
    const seededStore = loadWorkspaceVectorStore(wsDir, 'qwen3-embedding:0.6b', {
      cacheDir: vecCacheDir,
      cfgOverride: seedCfg,
    });
    seededStore.dim = 4;
    seededStore.files.set('auth-service.mjs', {
      sha1: 'deadbeef12345678',
      chunks: [{ startLine: 1, endLine: 3, vec: new Int8Array([64, 64, 64, 64]) }],
    });
    const saveSeedRes = saveWorkspaceVectorStore(wsDir, seededStore);
    assert.equal(saveSeedRes.ok, true);
    assert.equal(fs.existsSync(seededStore.metaPath), true, 'Seeded vector meta file must exist before test');
    const metaBytesBefore = fs.readFileSync(seededStore.metaPath);

    // embedTexts
    const embRes = await embedTexts(['verify session token'], 'query', {
      cfgOverride: embedDisabledCfg,
      httpJsonFn: failHttp,
    });
    assert.equal(embRes.ok, false);
    assert.equal(embRes.disabled, true);

    // ensureEmbedModelWarm
    const warmRes = await ensureEmbedModelWarm({ cfgOverride: embedDisabledCfg });
    assert.equal(warmRes.ok, false);
    assert.equal(warmRes.disabled, true);

    // indexWorkspaceVectors MUST NOT delete existing vector store file on disk
    const ramWs = ram.ensureWarm(wsDir);
    const idxRes = await indexWorkspaceVectors(wsDir, ramWs.files, {
      cfgOverride: embedDisabledCfg,
      cacheDir: vecCacheDir,
      embedBatchFn: failHttp,
    });
    assert.equal(idxRes.ok, false);
    assert.equal(idxRes.disabled, true);
    assert.equal(fs.existsSync(seededStore.metaPath), true, 'Existing vector store meta file MUST NOT be deleted');
    assert.deepEqual(fs.readFileSync(seededStore.metaPath), metaBytesBefore, 'Existing vector store content must stay intact');

    // semanticSearchWorkspace
    const semRes = await semanticSearchWorkspace(wsDir, 'verify session jwt', 5, {
      cfgOverride: embedDisabledCfg,
      cacheDir: vecCacheDir,
      httpJsonFn: failHttp,
    });
    assert.equal(semRes.ok, false);
    assert.equal(semRes.disabled, true);
    assert.deepEqual(semRes.hits, []);

    // semantic-triage guards (embed disabled + chat disabled grey-zone)
    assert.equal(loadSemanticTriageStore('disabled', { cacheDir: vecCacheDir }), null);
    const triageWarm = await warmSemanticTriagePrototypes({
      cfgOverride: embedDisabledCfg,
      cacheDir: vecCacheDir,
      httpFn: failHttp,
    });
    assert.equal(triageWarm.ok, false);
    assert.equal(triageWarm.disabled, true);

    const triagePeek = await peekWarmSemanticTriage('explain authentication flow', {
      cfgOverride: embedDisabledCfg,
      cacheDir: vecCacheDir,
      httpFn: failHttp,
    });
    assert.equal(triagePeek.ok, false);

    const greyZoneRes = await classifyGreyZoneWithLocalLlm(
      'refactor the whole payment module carefully across files',
      { topLabel: 'M', topScore: 0.55, margin: 0.02 },
      {
        cfgOverride: { ...embedDisabledCfg, gpuChatModel: 'disabled' },
        httpFn: failHttp,
      }
    );
    assert.equal(greyZoneRes.ok, false);
    assert.equal(greyZoneRes.skipped, 'chat_model_disabled');

    // Write router-state.json with embed disabled & chat disabled for ram-search + ram-mcp-tools
    fs.writeFileSync(
      statePath,
      JSON.stringify({
        gpuEnabled: true,
        gpuEndpoint: spy.url,
        gpuMaxVramMb: 12288,
        gpuChatModel: 'disabled',
        gpuEmbedModel: 'disabled',
        gpuSemanticSearch: true,
        ramCacheEnabled: true,
      }, null, 2),
      'utf8'
    );
    process.env.TUNNEL_TEST_STATE_PATH = statePath;

    // ram-search BM25F lexical fallback
    const ramSearchRes = await ram.searchSemantic(wsDir, 'verifySessionJwtToken', { maxResults: 5 });
    assert.equal(ramSearchRes.ok, true);
    assert.equal(ramSearchRes.mode, 'lexical_fallback');
    assert.equal(ramSearchRes.embedDisabled, true);
    assert.ok(ramSearchRes.results.some((r) => r.file === 'auth-service.mjs'));

    // ram-mcp-tools: gpu_distill, gpu_semantic_search, and gpu_status warm_index
    const mcpDistill = await executeMcpToolWithDeps(
      'gpu_distill',
      { text: 'ERROR: stacktrace noise\n'.repeat(20), workspaceRoot: wsDir },
      { engine: ram },
      { loadRamSettings: () => ({ enabled: true, lspBridgeEnabled: false, federatedWorkspaces: [] }) }
    );
    assert.equal(mcpDistill.isError, false);
    assert.match(mcpDistill.text, /gpuChatModel="disabled"/);

    const mcpSem = await executeMcpToolWithDeps(
      'gpu_semantic_search',
      { query: 'verifySessionJwtToken', workspaceRoot: wsDir },
      { engine: ram },
      { loadRamSettings: () => ({ enabled: true, lspBridgeEnabled: false, federatedWorkspaces: [] }) }
    );
    assert.equal(mcpSem.isError, false);
    assert.match(mcpSem.text, /local embedding model disabled — using BM25F search/i);
    assert.match(mcpSem.text, /auth-service\.mjs/);

    const mcpWarm = await executeMcpToolWithDeps(
      'gpu_status',
      { action: 'warm_index', workspaceRoot: wsDir },
      { engine: ram },
      { loadRamSettings: () => ({ enabled: true, lspBridgeEnabled: false, federatedWorkspaces: [] }) }
    );
    assert.equal(mcpWarm.isError, false);
    const parsedWarm = JSON.parse(mcpWarm.text);
    assert.equal(parsedWarm.ok, false);
    assert.equal(parsedWarm.disabled, true);

    assert.equal(injectedHttpCalls, 0, 'Injected HTTP mock must have 0 calls');
    assert.equal(spy.calls.length, 0, `Spy Ollama must have 0 calls, got: ${JSON.stringify(spy.calls)}`);
  } finally {
    ram.evict('all');
    if (prevStatePath === undefined) delete process.env.TUNNEL_TEST_STATE_PATH;
    else process.env.TUNNEL_TEST_STATE_PATH = prevStatePath;
    await spy.close();
  }
});

// =========================================================================
// 6. UI contract tests (VM/DOM against 03-hardware-gpu.js + built ui.html)
// =========================================================================
test('7. UI contract: disabled option at index 0 with 0 VRAM, trigger/dependent classes without mutating checkboxes, clean restore', () => {
  const hwJsPath = path.join(ROOT_DIR, 'sidecars', 'panel', 'ui-src', 'js', '03-hardware-gpu.js');
  const builtHtmlPath = path.join(ROOT_DIR, 'sidecars', 'panel', 'ui.html');
  const hwJs = fs.readFileSync(hwJsPath, 'utf8');
  const builtHtml = fs.readFileSync(builtHtmlPath, 'utf8');

  // Verify built ui.html includes compiled per-model disable CSS & JS hooks
  assert.ok(builtHtml.includes('function isGpuModelDisabledValue('), 'Built ui.html must include isGpuModelDisabledValue');
  assert.ok(builtHtml.includes('function syncGpuDisabledModelDependentUi('), 'Built ui.html must include syncGpuDisabledModelDependentUi');
  assert.ok(builtHtml.includes('.is-model-disabled'), 'Built ui.html must include .is-model-disabled styles');
  assert.ok(builtHtml.includes('.is-dep-model-disabled'), 'Built ui.html must include .is-dep-model-disabled styles');

  const fnsCode = [
    extractFn(hwJs, 'function isGpuModelDisabledValue(val)'),
    extractFn(hwJs, 'function ensureDepModelOrigTitleSaved(el)'),
    extractFn(hwJs, 'function applyDepModelHintToEl(el, isMuted, hintText, options)'),
    extractFn(hwJs, 'function syncGpuDisabledModelDependentUi(s, cfg)'),
    extractFn(hwJs, 'function syncCustomSelectTrigger(selId)'),
    extractFn(hwJs, 'function syncGpuModelSelects(s, cfg, oll, ollResolved, vramFit, modelCatalog)'),
  ].join('\n\n');

  const chatSel = makeMockEl('select', 'sel-gpuChatModel');
  const embedSel = makeMockEl('select', 'sel-gpuEmbedModel');
  const makeTrigger = (selId) => {
    const tr = makeMockEl('button', `trigger-${selId}`);
    const txt = makeMockEl('span');
    txt.classList.add('lg-select-trigger-text');
    tr.appendChild(txt);
    return tr;
  };
  const triggers = new Map([
    ['sel-gpuChatModel', makeTrigger('sel-gpuChatModel')],
    ['sel-gpuEmbedModel', makeTrigger('sel-gpuEmbedModel')],
  ]);

  const makeToggleRow = (chkId, initialChecked = true) => {
    const label = makeMockEl('label', `row-${chkId}`);
    label.setAttribute('title', `Orig ${chkId}`);
    const chk = makeMockEl('input', chkId);
    chk.checked = initialChecked;
    label.appendChild(chk);
    return { label, chk };
  };

  const rows = {
    distill: makeToggleRow('chk-gpuAutoDistillLogs', true),
    critic: makeToggleRow('chk-gpuPostEditCritic', true),
    bugbot: makeToggleRow('chk-sentinelLocalBugBot', true),
    cards: makeToggleRow('chk-sentinelSymbolCards', true),
    semantic: makeToggleRow('chk-gpuSemanticSearch', true),
  };

  const btnDistill = makeMockEl('button', 'btn-test-distill');
  const btnReality = makeMockEl('button', 'btn-reality');
  const btnWarm = makeMockEl('button', 'btn-warm');
  const qsMap = new Map([
    ['#hwQuickActionsBar button[data-action="runGpuPanelAction"][data-arg="test_distill"]', btnDistill],
    ['#hwQuickActionsBar button[data-action="runGpuRealityCheck"]', btnReality],
    ['#hwQuickActionsBar button[data-action="runGpuPanelAction"][data-arg="warm"]', btnWarm],
  ]);

  const els = new Map([
    ['sel-gpuChatModel', chatSel],
    ['sel-gpuEmbedModel', embedSel],
    ['chk-gpuAutoDistillLogs', rows.distill.chk],
    ['chk-gpuPostEditCritic', rows.critic.chk],
    ['chk-sentinelLocalBugBot', rows.bugbot.chk],
    ['chk-sentinelSymbolCards', rows.cards.chk],
    ['chk-gpuSemanticSearch', rows.semantic.chk],
  ]);

  let currentLang = 'ru';
  const ctx = vm.createContext({
    Map,
    Set,
    Array,
    Number,
    String,
    Boolean,
    _openCustomSelectId: '',
    currentState: {},
    lastPayloadCache: null,
    currentHardwareProfile: null,
    document: {
      activeElement: null,
      getElementById: (id) => els.get(id) || null,
      querySelector: (sel) => qsMap.get(sel) || null,
      createElement: (tag) => makeMockEl(tag),
    },
    L: (ru, en) => (currentLang === 'ru' ? ru : en),
    getUiLanguage: () => currentLang,
    setHwTooltipTitle: (el, title) => { if (el) el.setAttribute('title', title); },
    getCustomSelectTrigger: (selId) => triggers.get(selId) || null,
    normPanelOllamaTag: (name) => {
      const clean = String(name || '').trim().toLowerCase();
      if (!clean) return '';
      return clean.includes(':') ? clean : `${clean}:latest`;
    },
    isOllamaEmbedModelName: (name) => /embed/i.test(String(name || '')),
    estimateClientModelVramMb: () => 2048,
  });
  vm.runInContext(fnsCode, ctx);

  const ollStub = {
    running: true,
    downloadedModels: [
      { name: 'gemma4:12b', sizeGb: 7.4 },
      { name: 'qwen3-embedding:0.6b', sizeGb: 0.65 },
    ],
  };

  // (a) RU: chat disabled, embed active
  const stChatOff = { gpuEnabled: true, gpuChatModel: 'disabled', gpuEmbedModel: 'qwen3-embedding:0.6b' };
  ctx.syncGpuModelSelects(stChatOff, {}, ollStub, { loadedModels: [] }, { chatVramBudgetMb: 12288, capGb: 12 }, { chatModels: [], embedModels: [] });
  ctx.syncGpuDisabledModelDependentUi(stChatOff, {});

  assert.equal(chatSel.children[0].value, 'disabled');
  assert.equal(chatSel.children[0].textContent, 'Отключено');
  assert.equal(chatSel.children[0].dataset.vram, '0 VRAM');
  assert.equal(chatSel.children[0].dataset.disabledOpt, '1');
  assert.equal(embedSel.children[0].value, 'disabled');
  assert.equal(embedSel.children[0].textContent, 'Отключено');
  assert.equal(embedSel.children[0].dataset.vram, '0 VRAM');

  assert.equal(triggers.get('sel-gpuChatModel').classList.contains('is-model-disabled'), true);
  assert.equal(triggers.get('sel-gpuChatModel').querySelector('.lg-select-trigger-text').textContent, 'Отключено');
  assert.equal(triggers.get('sel-gpuEmbedModel').classList.contains('is-model-disabled'), false);

  for (const r of [rows.distill, rows.critic, rows.bugbot, rows.cards]) {
    assert.equal(r.label.classList.contains('is-dep-model-disabled'), true);
    assert.equal(r.chk.checked, true, 'Disabling chat model must NEVER mutate checkbox .checked');
  }
  assert.equal(btnDistill.classList.contains('is-dep-model-disabled'), true);
  assert.equal(btnDistill.getAttribute('aria-disabled'), 'true');
  assert.equal(btnReality.classList.contains('is-dep-model-disabled'), true);
  assert.equal(btnReality.getAttribute('aria-disabled'), 'true');
  assert.equal(rows.semantic.label.classList.contains('is-dep-model-disabled'), false);
  assert.equal(btnWarm.classList.contains('is-dep-model-disabled'), false);

  // (b) EN: embed disabled, chat active
  currentLang = 'en';
  const stEmbedOff = { gpuEnabled: true, gpuChatModel: 'gemma4:12b', gpuEmbedModel: 'disabled' };
  ctx.syncGpuModelSelects(stEmbedOff, {}, ollStub, { loadedModels: [] }, { chatVramBudgetMb: 12288, capGb: 12 }, { chatModels: [], embedModels: [] });
  ctx.syncGpuDisabledModelDependentUi(stEmbedOff, {});

  assert.equal(chatSel.children[0].textContent, 'Disabled');
  assert.equal(embedSel.children[0].textContent, 'Disabled');
  assert.equal(embedSel.children[0].dataset.vram, '0 VRAM');
  assert.equal(triggers.get('sel-gpuChatModel').classList.contains('is-model-disabled'), false);
  assert.equal(triggers.get('sel-gpuEmbedModel').classList.contains('is-model-disabled'), true);
  assert.equal(triggers.get('sel-gpuEmbedModel').querySelector('.lg-select-trigger-text').textContent, 'Disabled');
  assert.equal(rows.semantic.label.classList.contains('is-dep-model-disabled'), true);
  assert.equal(rows.semantic.chk.checked, true, 'Disabling embed model must NEVER mutate chk-gpuSemanticSearch.checked');
  assert.equal(btnWarm.classList.contains('is-dep-model-disabled'), true);
  assert.equal(btnWarm.getAttribute('aria-disabled'), 'true');

  // (c) Restore both real models -> removes all disabled classes & aria-disabled while keeping checked=true
  const stBothOn = { gpuEnabled: true, gpuChatModel: 'gemma4:12b', gpuEmbedModel: 'qwen3-embedding:0.6b' };
  ctx.syncGpuModelSelects(stBothOn, {}, ollStub, { loadedModels: [] }, { chatVramBudgetMb: 12288, capGb: 12 }, { chatModels: [], embedModels: [] });
  ctx.syncGpuDisabledModelDependentUi(stBothOn, {});

  assert.equal(triggers.get('sel-gpuChatModel').classList.contains('is-model-disabled'), false);
  assert.equal(triggers.get('sel-gpuEmbedModel').classList.contains('is-model-disabled'), false);
  for (const r of Object.values(rows)) {
    assert.equal(r.label.classList.contains('is-dep-model-disabled'), false);
    assert.equal(r.chk.checked, true);
  }
  for (const b of [btnDistill, btnReality, btnWarm]) {
    assert.equal(b.classList.contains('is-dep-model-disabled'), false);
    assert.equal(b.getAttribute('aria-disabled'), null);
  }
});

// =========================================================================
// 9. P1 regressions: selectBestInstalledPairForCap, MoE guardrails/preflight/rollback, cascade pull
// =========================================================================
test('10. P1 #1: selectBestInstalledPairForCap gives full cap to chatBudgetMb when embedDisabled=true', () => {
  // 8 GB cap with a ~6.2 GB chat model (qwen3.5:9b), ~1.4 GB fallback (qwen3:1.7b), and ~2.5 GB embedder (qwen3-embedding:4b)
  const tagModels = [
    { name: 'qwen3.5:9b', size: Math.round(5.6 * (1024 ** 3)) },
    { name: 'qwen3:1.7b', size: Math.round(1.4 * (1024 ** 3)) },
    { name: 'qwen3-embedding:4b', size: Math.round(2.5 * (1024 ** 3)) },
  ];

  const withEmbed = selectBestInstalledPairForCap({
    capMb: 8192,
    tagModels,
    embedDisabled: false,
  });
  assert.ok(withEmbed.embedEstMb > 0, 'Active embedder must reserve VRAM');
  assert.ok(withEmbed.chatBudgetMb < 8192, 'Active embedder must reduce chatBudgetMb below cap');
  assert.equal(withEmbed.gpuChatModel, 'qwen3:1.7b', 'With active embedder reserve, larger chat model is excluded');

  const withoutEmbed = selectBestInstalledPairForCap({
    capMb: 8192,
    tagModels,
    embedDisabled: true,
  });
  assert.equal(withoutEmbed.gpuEmbedModel, GPU_MODEL_DISABLED);
  assert.equal(withoutEmbed.embedEstMb, 0, 'Disabled embedder must reserve 0 MB VRAM');
  assert.equal(withoutEmbed.chatBudgetMb, 8192, 'Disabled embedder must leave full cap for chatBudgetMb');
  assert.equal(withoutEmbed.gpuChatModel, 'qwen3.5:9b', 'Full cap allows selecting larger installed chat model');
});

test('11. P1 #2: MoE guardrails use 0 MB for disabled embedder, preflight rejects disabled model, and rollback preserves disabled embedder', async () => {
  // (a) evaluateMoeProfileGuardrails with disabled embedder -> 0 MB reserve & no spillRisk
  const grEmbedOff = evaluateMoeProfileGuardrails({
    cfg: {
      gpuMoeOptIn: true,
      gpuMaxVramMb: 16384,
      gpuChatModel: 'gemma4:26b',
      gpuEmbedModel: 'disabled',
      gpuSemanticSearch: true,
    },
    freeRamMb: 40000,
    freeDiskGb: 80,
    lang: 'en',
  });
  assert.equal(grEmbedOff.embedderCheck.embedEstMb, 0);
  assert.equal(grEmbedOff.embedderCheck.disabled, true);
  assert.equal(grEmbedOff.embedderCheck.spillRisk, false);
  assert.equal(grEmbedOff.embedderCheck.currentEmbedModel, GPU_MODEL_DISABLED);

  const grSemOff = evaluateMoeProfileGuardrails({
    cfg: {
      gpuMoeOptIn: true,
      gpuMaxVramMb: 16384,
      gpuChatModel: 'gemma4:26b',
      gpuEmbedModel: 'qwen3-embedding:4b',
      gpuSemanticSearch: false,
    },
    freeRamMb: 40000,
    freeDiskGb: 80,
    lang: 'en',
  });
  assert.equal(grSemOff.embedderCheck.embedEstMb, 0);
  assert.equal(grSemOff.embedderCheck.disabled, true);
  assert.equal(grSemOff.embedderCheck.spillRisk, false);

  // (b) runMoePreflightBenchmark immediately guards disabled chat model BEFORE any Ollama HTTP call
  let httpCalls = 0;
  const failHttp = async () => {
    httpCalls += 1;
    throw new Error('Ollama /api/generate must NOT be called when model is disabled');
  };

  const preflightExplicit = await runMoePreflightBenchmark({
    modelName: 'disabled',
    cfg: { gpuMoeOptIn: true, gpuMaxVramMb: 16384, gpuChatModel: 'gemma4:26b', gpuEmbedModel: 'qwen3-embedding:0.6b' },
    httpJsonFn: failHttp,
    forceProbe: true,
    persist: false,
    lang: 'en',
  });
  assert.equal(preflightExplicit.ok, false);
  assert.equal(preflightExplicit.disabled, true);
  assert.equal(preflightExplicit.error, 'Model is disabled');
  assert.equal(httpCalls, 0);

  const preflightFromCfg = await runMoePreflightBenchmark({
    cfg: { gpuMoeOptIn: true, gpuMaxVramMb: 16384, gpuChatModel: 'disabled', gpuEmbedModel: 'disabled' },
    httpJsonFn: failHttp,
    forceProbe: true,
    persist: false,
    lang: 'en',
  });
  assert.equal(preflightFromCfg.ok, false);
  assert.equal(preflightFromCfg.disabled, true);
  assert.equal(preflightFromCfg.error, 'Model is disabled');
  assert.equal(httpCalls, 0);

  // (c) buildDenseRollbackPatch preserves gpuEmbedModel: 'disabled' when rollback triggers
  let capturedRollback = null;
  const preflightRollback = await runMoePreflightBenchmark({
    modelName: 'gemma4:26b',
    cfg: {
      gpuMoeOptIn: true,
      gpuMaxVramMb: 16384,
      gpuChatModel: 'gemma4:26b',
      gpuEmbedModel: 'disabled',
    },
    freeRamMb: 40000,
    freeDiskGb: 80,
    autoRollback: true,
    persist: false,
    lang: 'en',
    onRollback: (patch) => {
      capturedRollback = patch;
    },
    httpJsonFn: async () => ({
      ok: true,
      data: {
        response: 'ok',
        eval_count: 10,
        eval_duration: 2_000_000_000, // 5 tok/s -> fails 25 tok/s gate -> triggers rollback
        prompt_eval_count: 20,
        prompt_eval_duration: 2_000_000_000,
      },
    }),
  });
  assert.equal(preflightRollback.passed, false);
  assert.equal(preflightRollback.rollbackApplied, true);
  assert.ok(capturedRollback, 'onRollback must receive rollbackPatch');
  assert.equal(capturedRollback.gpuEmbedModel, GPU_MODEL_DISABLED, 'MoE rollback must preserve disabled embedder');
  assert.equal(preflightRollback.rollbackPatch.gpuEmbedModel, GPU_MODEL_DISABLED);
});

test('12. P1 #3: startGpuCascadePull & pullSingleOllamaModelWithFallback filter/reject disabled models cleanly', async () => {
  const execCalls = [];
  const spyExec = async (args) => {
    execCalls.push(args);
    return { ok: true };
  };

  // (a) Direct single-model pull rejects 'disabled'
  const singleRes = await pullSingleOllamaModelWithFallback('disabled', {
    lang: 'en',
    execStepFn: spyExec,
  });
  assert.equal(singleRes.ok, false);
  assert.equal(singleRes.disabled, true);
  assert.equal(execCalls.length, 0);

  // (b) Cascade pull with only disabled entries returns { ok: false, disabled: true } and NEVER falls back to downloading defaults
  const allDisRes = await startGpuCascadePull({
    models: ['disabled', 'off', 'none'],
    installedTags: [],
    awaitCompletion: true,
    runRealityCheck: false,
    lang: 'en',
    execStepFn: spyExec,
  });
  assert.equal(allDisRes.ok, false);
  assert.equal(allDisRes.disabled, true);
  assert.equal(allDisRes.error, 'No enabled models to pull');
  assert.deepEqual(allDisRes.items, []);
  assert.equal(execCalls.length, 0);

  // (c) Mixed list filters out 'disabled' and only processes valid enabled models
  const mixedRes = await startGpuCascadePull({
    models: ['disabled', 'qwen3:4b', 'none'],
    installedTags: ['qwen3:4b'],
    awaitCompletion: true,
    runRealityCheck: false,
    lang: 'en',
    execStepFn: spyExec,
  });
  assert.deepEqual((mixedRes.items || []).map((it) => it.name), ['qwen3:4b']);
  assert.equal(execCalls.length, 0);
});
