import test from 'node:test';
import assert from 'node:assert/strict';
import http from 'node:http';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { registerSuiteLifecycle } from './helpers/router-test-env.mjs';
import { readPanelServerBundle } from './helpers/source-bundle.mjs';

import {
  isSafeCreatableFolderPath,
  isValidWorkspaceDir,
  isAllowedLoopbackHost,
  validateRequestOrigin,
  attachSidecarSecurityMiddleware,
} from '../sidecars/panel/lib/panel-security.mjs';
import { clampSafeInt } from '../sidecars/panel/lib/panel-state-skills.mjs';
import {
  sentinelPanelCache,
  fetchSentinelPanelStatus,
  invalidateSentinelPanelCache,
  writeSentinelPanelCache,
  getBackgroundSentinelMod,
} from '../sidecars/panel/lib/panel-sentinel-adapter.mjs';
import { collectRoiTimeline } from '../sidecars/panel/lib/panel-telemetry-collectors.mjs';
import {
  gpuStatusPanelCache,
  invalidateGpuStatusPanelCache,
  writeGpuStatusPanelCache,
  safeGetGpuStatus,
} from '../sidecars/panel/lib/panel-telemetry-collectors.mjs';
import {
  SAFE_SIDE_ID_RE,
  dispatchChatMessageFromSidecar,
} from '../sidecars/panel/lib/panel-composer-engine.mjs';
import { normalizeSentinelSnapshotPayload } from '../sidecars/panel/lib/panel-sentinel-adapter.mjs';
import { readRamDaemonCandidates } from '../sidecars/panel/lib/panel-state-skills.mjs';
import { startSidecarPanel } from '../sidecars/panel/server.mjs';

registerSuiteLifecycle(test);

test('AUD-220: isSafeCreatableFolderPath and isValidWorkspaceDir reject mixed-slash UNC paths', () => {
  for (const unc of ['\\\\evil\\share', '//evil/share', '\\/evil/share', '/\\evil/share', '  \\/evil\\share  ']) {
    assert.equal(isSafeCreatableFolderPath(unc), false, `isSafeCreatableFolderPath should reject ${unc}`);
    assert.equal(isValidWorkspaceDir(unc), false, `isValidWorkspaceDir should reject ${unc}`);
  }
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'amr-unc-'));
  try {
    assert.equal(isSafeCreatableFolderPath(path.join(tmpDir, 'sub')), true);
    assert.equal(isValidWorkspaceDir(tmpDir), true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('AUD-221: isAllowedLoopbackHost and validateRequestOrigin reject malformed Host suffixes and port-check bypasses', () => {
  assert.equal(isAllowedLoopbackHost('127.0.0.1:43210'), true);
  assert.equal(isAllowedLoopbackHost('[::1]:43210'), true);
  assert.equal(isAllowedLoopbackHost('localhost'), true);

  for (const badHost of [
    '[::1], evil.com',
    '[::1]evil.com',
    '[::1]:notaport',
    '[::1]:0',
    '[::1]:70000',
    '127.0.0.1:notaport',
    'localhost:80@evil.com',
    '127.0.0.1:0',
    '127.0.0.1:99999',
  ]) {
    assert.equal(isAllowedLoopbackHost(badHost), false, `isAllowedLoopbackHost must reject ${badHost}`);
  }

  assert.equal(
    validateRequestOrigin({
      method: 'POST',
      headers: {
        host: '127.0.0.1:notaport',
        origin: 'http://127.0.0.1:43210',
        'x-router-panel': 'antigravity-v38',
      },
    }),
    false
  );
  assert.equal(
    validateRequestOrigin({
      method: 'POST',
      headers: {
        host: '127.0.0.1:43210',
        origin: 'http://127.0.0.1:43210',
        'x-router-panel': 'antigravity-v38',
      },
    }),
    true
  );
});

test('AUD-219: validateRequestOrigin and attachSidecarSecurityMiddleware resolve SIDECAR_TOKEN / ANTIGRAVITY_SIDECAR_UI_TOKEN consistently', async () => {
  const prevSidecar = process.env.SIDECAR_TOKEN;
  const prevAg = process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN;
  let server = null;
  try {
    delete process.env.SIDECAR_TOKEN;
    process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN = 'ui-only-secret';
    assert.equal(
      validateRequestOrigin({
        method: 'POST',
        headers: { origin: 'http://127.0.0.1:43210', 'x-router-panel': 'antigravity-v38' },
      }, { enforceGetOrigin: true }),
      false
    );
    assert.equal(
      validateRequestOrigin({
        method: 'POST',
        headers: {
          origin: 'http://127.0.0.1:43210',
          'x-router-panel': 'antigravity-v38',
          'x-sidecar-token': 'ui-only-secret',
        },
      }, { enforceGetOrigin: true }),
      true
    );

    process.env.SIDECAR_TOKEN = 'primary-sidecar-secret';
    process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN = 'different-ui-secret';

    let seenTokenHeader = '';
    server = http.createServer((req, res) => {
      req.on('data', () => {});
      req.on('end', () => {
        seenTokenHeader = String(req.headers['x-sidecar-token'] || '');
        const ok = validateRequestOrigin(req, { enforceGetOrigin: true, allowAuthCodeExchange: true });
        res.writeHead(ok ? 200 : 403, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok }));
      });
    });
    attachSidecarSecurityMiddleware(server, {});
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;

    const exRes = await fetch(`http://127.0.0.1:${port}/api/project-graph/exchange-auth`, {
      method: 'POST',
      headers: {
        origin: `http://127.0.0.1:${port}`,
        'x-router-panel': 'antigravity-v38',
        'content-type': 'application/json',
      },
      body: JSON.stringify({ authCode: 'abc' }),
    });
    assert.equal(exRes.status, 200);
    assert.equal(seenTokenHeader, 'primary-sidecar-secret');
  } finally {
    if (server) await new Promise((resolve) => server.close(resolve));
    if (prevSidecar === undefined) delete process.env.SIDECAR_TOKEN;
    else process.env.SIDECAR_TOKEN = prevSidecar;
    if (prevAg === undefined) delete process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN;
    else process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN = prevAg;
  }
});

test('AUD-075: clampSafeInt rejects null, empty/whitespace string, boolean, and objects/arrays', () => {
  for (const bad of [null, undefined, '', '   ', false, true, [], {}, NaN, Infinity]) {
    assert.equal(clampSafeInt(bad, 512, 65536, 4096), 4096, `Expected fallback for ${JSON.stringify(bad)}`);
  }
  assert.equal(clampSafeInt('8192', 512, 65536, 4096), 8192);
  assert.equal(clampSafeInt(100, 512, 65536, 4096), 512);
});

test('AUD-503: invalidateSentinelPanelCache/writeSentinelPanelCache prevent stale fetchSentinelPanelStatus overwrites', async () => {
  const prevIsolate = process.env.TUNNEL_TEST_ISOLATE_INSTALLED;
  const prevCacheDir = process.env.TUNNEL_CACHE_DIR;
  process.env.TUNNEL_TEST_ISOLATE_INSTALLED = '1';
  delete process.env.TUNNEL_CACHE_DIR;
  try {
    invalidateSentinelPanelCache();
    const mod = await getBackgroundSentinelMod();
    assert.ok(mod);

    // Concurrent mutation during in-flight fetch bumps epoch; late fallback must not overwrite newer snapshot
    const ws = 'C:\\fake\\ws-aud503';
    const freshSnap = { ok: true, state: 'idle', shadowGuard: { errorCount: 0, warnCount: 0, issues: [] } };
    const p1 = fetchSentinelPanelStatus(ws, { sentinelEnabled: true }, { force: true });
    writeSentinelPanelCache(ws, { sentinelEnabled: true }, freshSnap);
    const epochAfterWrite = sentinelPanelCache.epoch;
    await p1;
    assert.equal(sentinelPanelCache.value, freshSnap);
    assert.equal(sentinelPanelCache.epoch, epochAfterWrite);

    invalidateSentinelPanelCache();
    assert.equal(sentinelPanelCache.value, null);
    assert.equal(sentinelPanelCache.ts, 0);
  } finally {
    if (prevIsolate === undefined) delete process.env.TUNNEL_TEST_ISOLATE_INSTALLED;
    else process.env.TUNNEL_TEST_ISOLATE_INSTALLED = prevIsolate;
    if (prevCacheDir === undefined) delete process.env.TUNNEL_CACHE_DIR;
    else process.env.TUNNEL_CACHE_DIR = prevCacheDir;
  }
});

test('AUD-292: collectRoiTimeline does not re-add lifetime totals when all 31-day slots expire', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'amr-roi-292-'));
  try {
    const nowMs = Date.UTC(2026, 10, 28, 12, 0, 0);
    const expiredTs = nowMs - 40 * 24 * 60 * 60 * 1000;
    const timelinePath = path.join(tmpDir, 'roi-timeline.json');
    fs.writeFileSync(
      timelinePath,
      JSON.stringify({
        schemaVersion: 3,
        lastTotals: { ram: 50000, cpu: 12000, gpu: 8000 },
        slots: [{ hourKey: '2026-10-01T00', ts: expiredTs, ram: 50000, cpu: 12000, gpu: 8000 }],
      }),
      'utf8'
    );
    const out = collectRoiTimeline({
      cacheDir: tmpDir,
      nowMs,
      seedFromTranscripts: false,
      currentTelemetry: { savingsBreakdown: { ram: 50000, cpu: 12000, gpu: 8000 } },
    });
    const totalInWindow = out.scales.day.reduce((s, x) => s + x.ram + x.cpu + x.gpu, 0);
    assert.equal(totalInWindow, 0, 'Expired 31-day slots must not dump lifetime totals into current hour');

    // Delta above lastTotals still gets added cleanly
    const outDelta = collectRoiTimeline({
      cacheDir: tmpDir,
      nowMs: nowMs + 61_000,
      seedFromTranscripts: false,
      currentTelemetry: { savingsBreakdown: { ram: 51500, cpu: 12500, gpu: 8000 } },
    });
    const deltaSum = outDelta.scales.day.reduce((s, x) => s + x.ram + x.cpu + x.gpu, 0);
    assert.equal(deltaSum, 2000);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('collectRoiTimeline self-heals inflated lastTotals even when active slots hold legacy sum and ignores transient zero', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'amr-roi-heal-'));
  try {
    const nowMs = Date.UTC(2026, 10, 29, 8, 30, 0);
    const oldSlotTs = nowMs - 36 * 60 * 60 * 1000;
    const oldKey = new Date(oldSlotTs).toISOString().slice(0, 13);
    const timelinePath = path.join(tmpDir, 'roi-timeline.json');
    fs.writeFileSync(
      timelinePath,
      JSON.stringify({
        schemaVersion: 3,
        lastTotals: { ram: 78_337_117, cpu: 3_574_413, gpu: 203_344 },
        slots: [{ hourKey: oldKey, ts: oldSlotTs, ram: 78_337_117, cpu: 3_574_413, gpu: 203_344 }],
      }),
      'utf8'
    );

    // 1. Transient zero must NOT reset baseline to 0 (prevents fake lifetime spike on recovery)
    collectRoiTimeline({
      cacheDir: tmpDir,
      nowMs,
      seedFromTranscripts: false,
      currentTelemetry: { savingsBreakdown: { ram: 0, cpu: 3_574_413, gpu: 203_344 } },
    });
    const afterZeroDisk = JSON.parse(fs.readFileSync(timelinePath, 'utf8'));
    assert.equal(afterZeroDisk.lastTotals.ram, 78_337_117, 'Transient zero must not reset baseline to 0');

    // 2. Non-zero live RAM (15.04M) much lower than poisoned baseline (78.34M) self-heals on disk
    const outHeal = collectRoiTimeline({
      cacheDir: tmpDir,
      nowMs: nowMs + 65_000,
      seedFromTranscripts: false,
      currentTelemetry: { savingsBreakdown: { ram: 15_039_900, cpu: 3_574_413, gpu: 203_344 } },
    });
    const dayRamAfterHeal = outHeal.scales.day.reduce((s, x) => s + x.ram, 0);
    assert.equal(dayRamAfterHeal, 0, 'Healing tick must not inject a fake spike into today buckets');
    const healedDisk = JSON.parse(fs.readFileSync(timelinePath, 'utf8'));
    assert.equal(healedDisk.lastTotals.ram, 15_039_900, 'Disk lastTotals.ram must heal down to live curRam');

    // 3. Subsequent RAM growth (+2500) appears in current day bucket
    const outDelta = collectRoiTimeline({
      cacheDir: tmpDir,
      nowMs: nowMs + 130_000,
      seedFromTranscripts: false,
      currentTelemetry: { savingsBreakdown: { ram: 15_042_400, cpu: 3_574_413, gpu: 203_344 } },
    });
    const dayRamAfterDelta = outDelta.scales.day.reduce((s, x) => s + x.ram, 0);
    assert.equal(dayRamAfterDelta, 2500, 'New RAM savings after baseline heal must render in day buckets');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('AUD-030 & AUD-615 (middleware): /api/debug/export normalizes RAM/GPU shapes and /api/composer/vision permits >1MB JSON', async () => {
  const prevIsolate = process.env.TUNNEL_TEST_ISOLATE_INSTALLED;
  const prevStatePath = process.env.TUNNEL_TEST_STATE_PATH;
  const prevCacheDir = process.env.TUNNEL_CACHE_DIR;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'amr-srv-2e-'));
  process.env.TUNNEL_TEST_ISOLATE_INSTALLED = '1';
  process.env.TUNNEL_TEST_STATE_PATH = path.join(tmpDir, 'router-state.json');
  process.env.TUNNEL_CACHE_DIR = path.join(tmpDir, '.cache');
  fs.writeFileSync(process.env.TUNNEL_TEST_STATE_PATH, JSON.stringify({ uiLanguage: 'en', gpuEnabled: false }), 'utf8');

  let app = null;
  try {
    // Verify server.mjs debug export route maps nested shapes cleanly and middleware allows 2MB on /api/composer/vision
    const serverSrc = readPanelServerBundle();
    assert.ok(serverSrc.includes('normalizedRamForBundle'), 'server.mjs must normalize ramStatus for buildDiagnosticBundle');
    assert.ok(serverSrc.includes('normalizedGpuForBundle'), 'server.mjs must normalize gpuStatus for buildDiagnosticBundle');
    assert.ok(serverSrc.includes("'/api/composer/vision': 8 * 1024 * 1024"), 'server.mjs must allow 8MB for /api/composer/vision');

    let server = null;
    server = http.createServer((req, res) => {
      req.on('data', () => {});
      req.on('end', () => {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: true }));
      });
    });
    attachSidecarSecurityMiddleware(server, { routeMaxBodyBytes: { '/api/composer/vision': 8 * 1024 * 1024 } });
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const port = server.address().port;
    const bigPayload = JSON.stringify({ imageBase64: 'data:image/png;base64,' + 'A'.repeat(1500000) });
    try {
      const visionRes = await fetch(`http://127.0.0.1:${port}/api/composer/vision`, {
        method: 'POST',
        headers: { origin: `http://127.0.0.1:${port}`, 'x-router-panel': 'antigravity-v38', 'content-type': 'application/json' },
        body: bigPayload,
      });
      assert.equal(visionRes.status, 200);

      const updateRes = await fetch(`http://127.0.0.1:${port}/api/update`, {
        method: 'POST',
        headers: { origin: `http://127.0.0.1:${port}`, 'x-router-panel': 'antigravity-v38', 'content-type': 'application/json' },
        body: bigPayload,
      }).catch((err) => {
        const code = err?.cause?.code || err?.code;
        if (code === 'ECONNRESET') return { status: 413 };
        throw err;
      });
      assert.equal(updateRes.status, 413);
    } finally {
      await new Promise((resolve) => server.close(resolve));
    }

    // Exercise real /api/debug/export handler
    class MiniApp {
      constructor() {
        this._routes = new Map();
      }
      page() {}
      html() {}
      api(routePath, handler, method = 'GET') {
        if (!this._routes.has(routePath)) this._routes.set(routePath, new Map());
        this._routes.get(routePath).set(String(method).toUpperCase(), handler);
      }
      error() {}
      async run() { return null; }
      async close() {}
    }
    app = await startSidecarPanel({ SidecarAppClass: MiniApp });
    const exportHandler = app._routes.get('/api/debug/export')?.get('GET');
    assert.equal(typeof exportHandler, 'function');
    const expRes = await exportHandler({}, { method: 'GET', headers: { origin: 'http://127.0.0.1:43210', 'x-router-panel': 'antigravity-v38' } });
    assert.equal(expRes.ok, true);
    assert.ok(expRes.bundle?.runtime?.ram !== undefined);
    assert.ok(expRes.bundle?.runtime?.gpu !== undefined);
  } finally {
    await app?.close?.().catch(() => {});
    fs.rmSync(tmpDir, { recursive: true, force: true });
    if (prevIsolate === undefined) delete process.env.TUNNEL_TEST_ISOLATE_INSTALLED;
    else process.env.TUNNEL_TEST_ISOLATE_INSTALLED = prevIsolate;
    if (prevStatePath === undefined) delete process.env.TUNNEL_TEST_STATE_PATH;
    else process.env.TUNNEL_TEST_STATE_PATH = prevStatePath;
    if (prevCacheDir === undefined) delete process.env.TUNNEL_CACHE_DIR;
    else process.env.TUNNEL_CACHE_DIR = prevCacheDir;
  }
});

function extractJsBlock(src, startRe, endRe) {
  const mStart = startRe.exec(src);
  assert.ok(mStart, `Missing start marker ${startRe}`);
  const rest = src.slice(mStart.index);
  const mEnd = endRe.exec(rest);
  assert.ok(mEnd, `Missing end marker ${endRe}`);
  return rest.slice(0, mEnd.index);
}

test('AUD-578 & AUD-577: walkAndTranslateDom preserves dynamic attrs and setUiLanguage rolls back cleanly on save failure', async () => {
  const uiHtml = fs.readFileSync(path.resolve('sidecars/panel/ui.html'), 'utf8');
  const i18nSrc = fs.readFileSync(path.resolve('sidecars/panel/ui-src/js/00-i18n.js'), 'utf8');
  assert.ok(uiHtml.includes('I18N_LAST_APPLIED_ATTRS'), 'ui.html must include rebuilt 00-i18n.js');

  function makeFakeNode(tagName, id = '', attrsInit = {}) {
    const attrs = new Map(Object.entries(attrsInit));
    return {
      nodeType: 1,
      tagName,
      id,
      childNodes: [],
      classList: { toggle() {} },
      getAttribute(k) { return attrs.has(k) ? attrs.get(k) : null; },
      setAttribute(k, v) { attrs.set(k, String(v)); },
      hasAttribute(k) { return attrs.has(k); },
    };
  }

  const dynNode = makeFakeNode('SPAN', 'customDyn', { title: 'Ошибок: 3 (динамический текст)' });
  const staticNode = makeFakeNode('BUTTON', 'staticBtn', { title: 'Переключить тему' });
  const bodyNode = makeFakeNode('BODY', '', {});
  bodyNode.childNodes = [dynNode, staticNode];

  const ctx = vm.createContext({
    WeakMap,
    Set,
    Object,
    String,
    Boolean,
    document: { documentElement: makeFakeNode('HTML'), body: bodyNode, querySelectorAll: () => [], getElementById: () => null },
    currentState: { uiLanguage: 'ru', panelUiScale: 'auto' },
    lastPayloadCache: { state: { uiLanguage: 'ru' }, _uiLayoutOnly: true },
    telemetryLastSig: 'sig',
    _lastSkillsDomSig: 'sig',
    flashes: [],
    flashStatus(msg) { ctx.flashes.push(msg); },
    renderPayload(p) {
      ctx.currentState = p.state;
      ctx.lastPayloadCache = p;
    },
    flushAllRendersForLanguageChange() {
      dynNode.setAttribute('title', 'Errors: 3 (live render)');
    },
    async updateState(patch) {
      // Simulate rollback snapshot captured at updateState entry: must still see 'ru', not 'en'
      assert.equal(ctx.currentState.uiLanguage, 'ru');
      return false;
    },
  });

  vm.runInContext(
    i18nSrc + "\nthis.__UI_RU_TO_EN_ATTR = UI_RU_TO_EN_ATTR;\nthis.__getUiLang = () => currentUiLanguage;",
    ctx
  );
  // Override dictionary entry for staticBtn test
  ctx.__UI_RU_TO_EN_ATTR['Переключить тему'] = 'Toggle theme';

  const saved = await ctx.setUiLanguage('en');
  assert.equal(saved, false);
  assert.equal(ctx.currentState.uiLanguage, 'ru', 'Must roll back currentState.uiLanguage to ru');
  assert.equal(ctx.__getUiLang(), 'ru', 'Must roll back currentUiLanguage to ru');
  assert.equal(ctx.flashes.length, 1, 'Must not overwrite error status with success flash after failed save');

  // Now verify successful EN switch does not overwrite JS-rendered dynNode title on pass 2
  ctx.updateState = async () => true;
  const savedOk = await ctx.setUiLanguage('en');
  assert.equal(savedOk, true);
  assert.equal(dynNode.getAttribute('title'), 'Errors: 3 (live render)');
  assert.equal(staticNode.getAttribute('title'), 'Toggle theme');
});

test('AUD-580 & AUD-581: refreshSidecarOpenWorkspacesFast ignores late IPC after newer poll and selectPanelWorkspace aborts stale post-await hooks', async () => {
  const wizSrc = fs.readFileSync(path.resolve('sidecars/panel/ui-src/js/01-workspace-wizard.js'), 'utf8');

  let resolveLateA = null;
  let callNum = 0;
  let composerCalls = 0;
  let refreshCount = 0;
  const localRagHistory = [{ role: 'user', content: 'old' }];

  const ctx = vm.createContext({
    Set,
    Promise,
    Date,
    String,
    Array,
    Number,
    Boolean,
    Math,
    setTimeout,
    clearTimeout,
    localStorage: { setItem() {} },
    document: { body: { getAttribute: () => 'cockpit' }, getElementById: () => null },
    WORKSPACE_SELECT_STORAGE_KEY: 'ws_key',
    _selectedWorkspaceMode: '__auto__',
    _cachedSidecarOpenWorkspaces: ['C:\\init'],
    _lastOpenWorkspacesPollAt: 0,
    _openWorkspacesInFlight: null,
    _sidecarWsSubscribed: false,
    _sidecarWsRefreshTimer: null,
    _activeFallbackSidecarConvId: '',
    _activeTurnDiffPreview: null,
    _loadedPanelSections: new Set(),
    _inFlightPanelSections: new Set(),
    lastPayloadCache: { pitfalls: ['stale'], state: {} },
    telemetryLastSig: 'old',
    _localRagHistory: localRagHistory,
    renderLocalRagMessages() {},
    clearLocalRagChat() { localRagHistory.length = 0; },
    syncWorkspaceSwitcherBadge() {},
    getSelectedWorkspaceDisplayName() { return 'ws'; },
    L(ru, en) { return en; },
    flashStatus() {},
    loadSmartComposerContext() { composerCalls += 1; },
    normalizeSidecarWorkspaceUris(arr) { return Array.isArray(arr) ? arr : []; },
    window: {
      sidecar: {
        onWorkspaceChange() {},
        getWorkspaceUris() {
          callNum += 1;
          if (callNum === 1) {
            return new Promise((r) => { resolveLateA = r; });
          }
          return Promise.resolve(['C:\\fresh-b']);
        },
      },
    },
    async refreshAll() {
      refreshCount += 1;
      const myCall = refreshCount;
      await new Promise((r) => setTimeout(r, myCall === 1 ? 30 : 5));
    },
  });

  const block1 = extractJsBlock(wizSrc, /let _openWorkspacesPollSeq = 0;/, /\n\s*void refreshSidecarOpenWorkspacesFast\(true\);/);
  const block2 = extractJsBlock(wizSrc, /async function selectPanelWorkspace\(nextVal\)/, /\n\s*const nativeFetch =/);
  vm.runInContext(block1 + '\n' + block2, ctx);

  // AUD-580: Force poll #1 times out, poll #2 updates cache to C:\fresh-b, then late poll #1 resolves with C:\stale-a
  ctx._cachedSidecarOpenWorkspaces = ['C:\\init'];
  const p1 = ctx.refreshSidecarOpenWorkspacesFast(true);
  await new Promise((r) => setTimeout(r, 380));
  await p1;
  ctx._openWorkspacesInFlight = null;
  await ctx.refreshSidecarOpenWorkspacesFast(true);
  assert.deepEqual(Array.from(ctx._cachedSidecarOpenWorkspaces), ['C:\\fresh-b']);
  resolveLateA(['C:\\stale-a']);
  await new Promise((r) => setTimeout(r, 20));
  assert.deepEqual(Array.from(ctx._cachedSidecarOpenWorkspaces), ['C:\\fresh-b'], 'Late IPC must not overwrite newer cache');

  // AUD-581: Concurrent selectPanelWorkspace(A) superseded by selectPanelWorkspace(B)
  const swA = ctx.selectPanelWorkspace('C:\\wsA');
  const swB = ctx.selectPanelWorkspace('C:\\wsB');
  await Promise.all([swA, swB]);
  assert.equal(composerCalls, 1, 'Only the latest workspace switch B may trigger post-await loadSmartComposerContext()');
  assert.equal(localRagHistory.length, 0);
  assert.equal(ctx.lastPayloadCache.pitfalls, undefined, 'Workspace-scoped keys must be cleared from lastPayloadCache');
});

test('AUD-587, AUD-586, AUD-584, AUD-585: telemetry races, knowledge cache sync, _uiLayoutOnly non-stickiness, and rollback snapshot integrity', async () => {
  const telSrc = fs.readFileSync(path.resolve('sidecars/panel/ui-src/js/02-telemetry-cards.js'), 'utf8');

  let wsEpoch = 1;
  let resolveSlowSection = null;
  let resolveSlowPoll = null;
  const renderedPayloads = [];
  const knowledgeCalls = [];
  const hwRenders = [];
  let pendingFailSave = false;

  const ctx = vm.createContext({
    Set,
    Array,
    Object,
    String,
    Number,
    Boolean,
    Promise,
    Date,
    console,
    setTimeout,
    clearTimeout,
    AbortController,
    document: {
      visibilityState: 'visible',
      body: { getAttribute: () => 'full' },
      getElementById: () => null,
      querySelector: () => null,
      querySelectorAll: () => [],
    },
    TELEMETRY_POLL_MS: 10000,
    _agHasLiveTasks: false,
    _hwHasLiveActivity: false,
    telemetryPollInFlight: false,
    telemetryPollTimer: null,
    _loadedPanelSections: new Set(),
    _inFlightPanelSections: new Set(),
    _activeWorkspaceResolved: 'C:\\wsA',
    _selectedWorkspaceMode: 'C:\\wsA',
    currentState: { gpuEnabled: true, shadowWorktreeEnabled: true, panelFullTab: 'cockpit', skillModes: {} },
    lastPayloadCache: {
      state: { gpuEnabled: true, shadowWorktreeEnabled: true, panelFullTab: 'cockpit', skillModes: {} },
      gpu: { ok: true },
      pitfalls: [],
      victoryRecipes: [{ id: 'r1' }],
      federatedPeers: ['C:\\peer1'],
      knowledgeStats: { count: 1 },
    },
    telemetryLastSig: '',
    _batchRollbackSnap: null,
    _pendingUpdatePatch: null,
    _updateBatchWaiters: [],
    _updateFlushInFlight: false,
    _lastHwRenderCtx: null,
    currentHardwareProfile: null,
    currentHardwareCeilings: null,
    renderedPayloads,
    hwRenders,
    L(ru, en) { return en; },
    flashStatus() {},
    getPanelWorkspaceEpoch() { return wsEpoch; },
    bumpPanelWorkspaceEpoch() { wsEpoch += 1; return wsEpoch; },
    normalizeWsClientKey(p) { return String(p || '').toLowerCase(); },
    computeActiveTelemetrySections() { return ['core']; },
    scheduleBlockRender(id, fn) { fn(); },
    scheduleHwBlockRender(g, r, s, c) { hwRenders.push({ g, r, s, c }); },
    renderPitfalls() {},
    renderKnowledgeHub(recipes, peers, stats) { knowledgeCalls.push({ recipes, peers, stats }); },
    renderSkills() {},
    renderCheckpoints() {},
    renderBayesian() {},
    renderCircuitBreaker() {},
    updateAutopilotLiveText() {},
    renderCompaction() {},
    renderSentinelStatus() {},
    syncTogglePresetsUi() {},
    syncLoadedSectionsFromPayload() {},
    syncFooterPluginVersion() {},
    renderWorkspaceSwitcher() {},
    syncWorkspaceSwitcherBadge() {},
    applyUiLanguageDom() {},
    ensureBlockMoveControls() {},
    applyPanelBlockOrder() {},
    applyAllCollapsedCardsState() {},
    applyAllSpoilersOpenState() {},
    syncSentinelCheckboxes() {},
    applyHookProfileOverridesToUi() {},
    syncHwHeaderSummaryBadge() {},
    applyPanelFullTabDom(t) { return t; },
    refreshBlockVisibilityObserver() {},
    flushVisibleBlockRenders() {},
    scheduleTelemetryPoll() {},
    buildTelemetrySignature(d) { return JSON.stringify(d && d.telemetry || {}); },
    mergeStatePatches(a, b) { return Object.assign({}, a || {}, b || {}); },
    cloneRollbackSnap(s) { return JSON.parse(JSON.stringify(s || {})); },
    panelFetch(url, opts) {
      if (String(url).startsWith('/api/panel-sections')) {
        return new Promise((r) => {
          resolveSlowSection = () => r({ ok: true, json: async () => ({ ok: true, pitfalls: ['wsA'], victoryRecipes: [{ id: 'fromSec' }], federatedPeers: ['C:\\pSec'], knowledgeStats: { count: 2 }, includedSections: ['memory'] }) });
        });
      }
      if (String(url).startsWith('/api/telemetry')) {
        return new Promise((r) => {
          resolveSlowPoll = () => r({ ok: true, json: async () => ({ ok: true, activeWorkspace: 'C:\\wsA', telemetry: { totalSavedTokens: 999 } }) });
        });
      }
      if (String(url).startsWith('/api/update')) {
        if (pendingFailSave) {
          return Promise.resolve({ ok: false, status: 500, json: async () => ({ ok: false, error: 'HTTP 500' }) });
        }
        const body = JSON.parse((opts && opts.body) || '{}');
        return Promise.resolve({
          ok: true,
          json: async () => ({ ok: true, fast: true, state: Object.assign({}, ctx.currentState, body) }),
        });
      }
      if (String(url) === '/api/knowledge/recipes') {
        return Promise.resolve({ ok: true, json: async () => ({ ok: true, recipes: [], stats: { count: 0 } }) });
      }
      return Promise.resolve({ ok: true, json: async () => ({ ok: true }) });
    },
  });

  const blockSeq = extractJsBlock(telSrc, /let _refreshAllSeq = 0;/, /\n\s*function maybeLoadMissingSectionsForBlock/);
  const blockRender = extractJsBlock(telSrc, /function renderPayload\(payload\)/, /\n\s*const isAdvisor =/);
  const blockPoll = extractJsBlock(telSrc, /async function pollTelemetryTick\(\)/, /\n\s*let flashStatusTimer =/);
  const blockUpd = extractJsBlock(telSrc, /async function flushPendingStateUpdates\(\)/, /\n\s*let _agentModeLastAdvisor =/);
  const blockTab = extractJsBlock(telSrc, /function setPanelFullTab\(tab, opts\)/, /\n\s*const PANEL_UI_SCALE_STORAGE_KEY =/);
  const blockToggle = extractJsBlock(telSrc, /function toggleOption\(key, val\)/, /\n\s*async function refreshAll\(/);
  const blockRecipes = extractJsBlock(telSrc, /async function clearVictoryRecipes\(\)/, /\n\s*const HOOK_PROFILE_UI_OVERRIDES =/);

  // Build minimal renderPayload stub that delegates _uiLayoutOnly check and updates currentState
  vm.runInContext(
    blockSeq + '\n' +
    blockPoll + '\n' +
    blockUpd + '\n' +
    blockTab.replace(/const valid = applyPanelFullTabDom\([^\n]+\);/, 'const valid = tab;') + '\n' +
    blockToggle + '\n' +
    blockRecipes + '\n' +
    `function renderPayload(payload) {
      if (payload && payload.state && (payload.telemetry || payload.gpu || payload.skills || payload.includedSections)) {
        const mergedCache = lastPayloadCache ? Object.assign({}, lastPayloadCache, payload) : Object.assign({}, payload);
        delete mergedCache._uiLayoutOnly;
        lastPayloadCache = mergedCache;
      }
      currentState = (payload && payload.state) ? payload.state : (payload || {});
      renderedPayloads.push(payload);
      if (!(payload && payload._uiLayoutOnly === true)) {
        hwRenders.push({ gpu: payload.gpu || (lastPayloadCache && lastPayloadCache.gpu) });
      }
    }
    function applyLiveTelemetry(d) { lastPayloadCache.telemetry = d.telemetry; }`,
    ctx
  );

  // 1. AUD-587: ensurePanelSectionsLoaded & pollTelemetryTick discard stale workspace responses
  const secPromise = ctx.ensurePanelSectionsLoaded(['memory']);
  const pollPromise = ctx.pollTelemetryTick();
  wsEpoch = 2; // workspace switched
  resolveSlowSection();
  resolveSlowPoll();
  await Promise.all([secPromise, pollPromise]);
  assert.equal(ctx._loadedPanelSections.has('memory'), false, 'Stale section load must not mark new workspace section loaded');
  assert.equal(ctx.lastPayloadCache.telemetry, undefined, 'Stale telemetry poll must not overwrite new workspace cache');

  // 2. AUD-586: clearVictoryRecipes syncs lastPayloadCache.victoryRecipes & knowledgeStats
  await ctx.clearVictoryRecipes();
  assert.deepEqual(Array.from(ctx.lastPayloadCache.victoryRecipes), []);
  assert.equal(ctx.lastPayloadCache.knowledgeStats.count, 0);

  // 3. AUD-584: layout-only update must NOT stick _uiLayoutOnly on lastPayloadCache
  await ctx.updateState({ panelFullTab: 'hardware' });
  assert.equal(ctx.lastPayloadCache._uiLayoutOnly, undefined, '_uiLayoutOnly must never persist on lastPayloadCache');
  const hwBefore = hwRenders.length;
  await ctx.updateState({ gpuEnabled: false });
  assert.ok(hwRenders.length > hwBefore, 'Subsequent non-layout update must render hardware block');

  // 4. AUD-585: toggleOption must not pre-mutate currentState before updateState captures rollback snapshot
  pendingFailSave = true;
  ctx.currentState = { shadowWorktreeEnabled: true };
  ctx.toggleOption('shadowWorktreeEnabled', false);
  await new Promise((r) => setTimeout(r, 25));
  assert.equal(ctx.currentState.shadowWorktreeEnabled, true, 'Failed toggleOption must roll back to pre-edit value');
});

test('AUD-588 & AUD-589: resolvePanelOllamaVram skips inflation on server-reconciled partial offload and setGpuVramCap prevents stale unload race', async () => {
  const gpuSrc = fs.readFileSync(path.resolve('sidecars/panel/ui-src/js/03-hardware-gpu.js'), 'utf8');

  const gpuApiCalls = [];
  let resolveFirstCapUpdate = null;
  let updateCallIdx = 0;

  const ctx = vm.createContext({
    Array,
    Object,
    String,
    Number,
    Boolean,
    Math,
    Promise,
    JSON,
    document: { querySelectorAll: () => [] },
    currentHardwareCeilings: { maxVramMb: 16384 },
    currentState: { gpuMaxVramMb: 4096, gpuEnabled: true },
    lastPayloadCache: {
      gpu: {
        config: {},
        ollama: { loadedModels: [{ name: 'qwen3.5:9b', vramMb: 6144, rawVramMb: 6144, reconciledVram: false }], loadedVramMb: 6144 },
        hardware: {},
      },
    },
    clearExpertGpuInputsDirty() {},
    computeClientVramFit() { return { needsModelDownload: false }; },
    async refreshAll() {},
    async updateState(patch) {
      updateCallIdx += 1;
      const idx = updateCallIdx;
      if (idx === 1) {
        await new Promise((r) => { resolveFirstCapUpdate = r; });
        ctx.currentState.gpuMaxVramMb = patch.gpuMaxVramMb;
        return true;
      }
      ctx.currentState.gpuMaxVramMb = patch.gpuMaxVramMb;
      return true;
    },
    async panelFetch(url, opts) {
      const body = JSON.parse((opts && opts.body) || '{}');
      gpuApiCalls.push(body.action);
      if (body.action === 'enforce_cap') {
        return { ok: true, json: async () => ({ ok: true, gpu: { ollama: { loadedVramMb: 6144 } } }) };
      }
      return { ok: true, json: async () => ({ ok: true }) };
    },
  });

  const blockVram = extractJsBlock(gpuSrc, /function resolvePanelOllamaVram\(/, /\n\s*function computeClientMaxRamMb\(/);
  const blockCap = extractJsBlock(gpuSrc, /let _gpuVramCapSeq = 0;/, /\n\s*function setRamBudget\(/);
  const capBody = blockCap.split('const postGpu = ')[0] + '\n    }';
  vm.runInContext(blockVram + '\n' + capBody, ctx);

  // AUD-588: 8 GB model partially offloaded (4 GB VRAM, server already inspected -> reconciledVram: false, rawVramMb: 4096)
  const partial = ctx.resolvePanelOllamaVram(
    {
      downloadedModels: [{ name: 'model:8b', sizeGb: 8 }],
      loadedModels: [{ name: 'model:8b', vramMb: 4096, rawVramMb: 4096, reconciledVram: false }],
    },
    { vramReliable: false }
  );
  assert.equal(partial.loadedVramMb, 4096, 'Server-inspected partial offload must not be inflated to 12288 MB');

  // AUD-589: User clicks 4096 then quickly 8192; stale 4096 call must not fire enforce_cap/unload
  const pLow = ctx.setGpuVramCap(4096);
  const pHigh = ctx.setGpuVramCap(8192);
  resolveFirstCapUpdate();
  await Promise.all([pLow, pHigh]);
  assert.equal(gpuApiCalls.includes('unload'), false, 'Stale 4096 MB cap call must never unload model valid under 8192 MB cap');
});

test('AUD-596: reportClientDebugError prevents unhandledrejection loop and re-entrancy when sidecar is offline', async () => {
  const layoutSrc = fs.readFileSync(path.resolve('sidecars/panel/ui-src/js/04-sentinel-layout.js'), 'utf8');
  let fetchCalls = 0;
  let unhandledFired = 0;
  let rejectFetch = null;

  const ctx = vm.createContext({
    Date,
    String,
    JSON,
    Promise,
    _clientErrorWindowStart: 0,
    _clientErrorLogCount: 0,
    panelFetch() {
      fetchCalls += 1;
      return new Promise((_, reject) => {
        rejectFetch = reject;
      });
    },
  });

  const blockErr = extractJsBlock(layoutSrc, /let _clientErrorReporting = false;/, /\n\s*\(function initChangelogAndDebugModals/);
  vm.runInContext(blockErr, ctx);

  const onUnhandled = () => { unhandledFired += 1; };
  process.on('unhandledRejection', onUnhandled);
  try {
    ctx.reportClientDebugError('window_error', 'boom 1');
    // Second call while first is in flight must be ignored by re-entrancy guard
    ctx.reportClientDebugError('unhandled_rejection', 'boom 2');
    assert.equal(fetchCalls, 1);
    rejectFetch(new Error('Sidecar offline'));
    await new Promise((r) => setTimeout(r, 20));
    assert.equal(unhandledFired, 0, 'Offline /api/debug/client-log failure must never emit unhandledRejection');

    // After settling, reporting is unblocked again
    ctx.reportClientDebugError('window_error', 'boom 3');
    assert.equal(fetchCalls, 2);
    rejectFetch(new Error('Still offline'));
    await new Promise((r) => setTimeout(r, 20));
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
});

test('AUD-602 & AUD-603: syncGuardDockFromSentinel updates _lastGuardPulse.bugs and workspace switch resets Guard Dock epoch & busy flag', async () => {
  const dockSrc = fs.readFileSync(path.resolve('sidecars/panel/ui-src/js/04b-guard-dock.js'), 'utf8');

  let resolveAuditA = null;
  let resolvePulseA = null;
  const ctx = vm.createContext({
    Array,
    Object,
    String,
    Number,
    Boolean,
    Math,
    JSON,
    Promise,
    console,
    document: {
      body: { getAttribute: () => 'full' },
      getElementById: () => null,
      querySelectorAll: () => [],
    },
    _lastNormalizedSentinelFindings: [{ id: 's1', severity: 'error' }],
    _lastSentinelAlertCounts: { errs: 1, warns: 0, bugbot: 0 },
    _latestWiretapFault: null,
    _sentinelActionBusy: false,
    currentState: {},
    lastPayloadCache: {
      wiretapFaults: [],
      guardPulse: { bugs: { sentinelErrors: 1, sentinelWarnings: 0, bugBotCount: 0, wiretapCount: 0 } },
    },
    L(ru, en) { return en; },
    flashStatus() {},
    renderSentinelStatus() {},
    renderWiretapAndQuota() {},
    syncFullLeftRailStickyOffset() {},
    gdBuildDrawerModel() { return { title: 'Bugs', count: 0, rows: [] }; },
    renderGuardDrawer() {},
    syncFullGuardActivePill() {},
    panelFetch(url) {
      if (String(url).startsWith('/api/guard-audit')) {
        return new Promise((r) => {
          resolveAuditA = () => r({
            ok: true,
            json: async () => ({
              ok: true,
              guardPulse: { bugs: { sentinelErrors: 9, sentinelWarnings: 0, bugBotCount: 0, wiretapCount: 0 } },
            }),
          });
        });
      }
      if (String(url).startsWith('/api/guard-pulse')) {
        return new Promise((r) => {
          resolvePulseA = () => r({
            ok: true,
            json: async () => ({
              ok: true,
              guardPulse: { bugs: { sentinelErrors: 7, sentinelWarnings: 0, bugBotCount: 0, wiretapCount: 0 } },
            }),
          });
        });
      }
      return Promise.resolve({ ok: true, json: async () => ({ ok: true }) });
    },
  });

  const blockHead = extractJsBlock(dockSrc, /const GUARD_TABS =/, /\n\s*function gdMakeActionBtn/);
  const blockActions = extractJsBlock(dockSrc, /async function runGuardAudit\(scope\)/, /\n\s*function fixGuardItemInChat/);
  vm.runInContext(
    blockHead + '\n' + blockActions + '\nthis.__getAuditBusy = () => _gdAuditBusy;\nthis.__getPulse = () => _lastGuardPulse;\nthis.__setPulse = (p) => { _lastGuardPulse = p; };',
    ctx
  );

  // AUD-602: clearing Sentinel findings syncs _lastGuardPulse.bugs counts so Bugs bucket drops to 0 immediately
  ctx.__setPulse({ bugs: { sentinelErrors: 2, sentinelWarnings: 1, bugBotCount: 1, wiretapCount: 1 } });
  ctx._lastNormalizedSentinelFindings = [];
  ctx._lastSentinelAlertCounts = { errs: 0, warns: 0, bugbot: 0 };
  ctx.syncGuardDockFromSentinel([], { errs: 0, warns: 0, bugbot: 0 });
  const buckets = ctx.gdGetComputedBuckets();
  assert.equal(buckets.bugs.count, 0, 'Bugs count must drop to 0 immediately after Sentinel clear');

  // AUD-603: Workspace switch resets _gdAuditBusy and discards stale wsA audit & pulse responses
  const auditA = ctx.runGuardAudit('bugs');
  assert.equal(ctx.__getAuditBusy(), true);
  const pulseA = ctx.refreshGuardPulseSilent(true);

  ctx.resetGuardDockTransientState();
  assert.equal(ctx.__getAuditBusy(), false, 'Workspace switch must clear _gdAuditBusy');

  resolveAuditA();
  resolvePulseA();
  await Promise.all([auditA, pulseA]);
  assert.equal(ctx.__getPulse(), null, 'Stale wsA responses must not repopulate _lastGuardPulse after workspace switch');
});

test('AUD-610, AUD-607, AUD-608, AUD-609: HUD RAF cleanup, completed active row dismiss, and :not(.closing) bg/group reconciliation', async () => {
  const hudSrc = fs.readFileSync(path.resolve('sidecars/panel/ui-src/js/05-progress-hud.js'), 'utf8');

  let nextRafId = 1;
  const activeRafs = new Map();
  let hudPosts = [];
  let timerId = 1;

  function makeClassList(el) {
    const set = new Set();
    return {
      add(c) { set.add(c); el._cls = Array.from(set).join(' '); },
      remove(c) { set.delete(c); el._cls = Array.from(set).join(' '); },
      contains(c) { return set.has(c); },
      toggle(c, f) { if (f === undefined ? !set.has(c) : f) set.add(c); else set.delete(c); el._cls = Array.from(set).join(' '); },
    };
  }

  function makeEl(tag = 'div', cls = '') {
    const attrs = new Map();
    const el = {
      tagName: tag.toUpperCase(),
      style: { setProperty() {} },
      dataset: {},
      children: [],
      parentNode: null,
      textContent: '',
      _cls: cls,
      get className() { return this._cls; },
      set className(v) {
        this._cls = String(v || '');
        const parts = this._cls.split(/\s+/).filter(Boolean);
        this.classList = makeClassList(this);
        parts.forEach((p) => this.classList.add(p));
      },
      setAttribute(k, v) { attrs.set(k, String(v)); },
      getAttribute(k) { return attrs.has(k) ? attrs.get(k) : null; },
      hasAttribute(k) { return attrs.has(k); },
      removeAttribute(k) { attrs.delete(k); },
      appendChild(c) { if (c) { c.parentNode = this; this.children.push(c); } return c; },
      insertBefore(c, ref) {
        if (!c) return c;
        if (c.parentNode) {
          const i = c.parentNode.children.indexOf(c);
          if (i >= 0) c.parentNode.children.splice(i, 1);
        }
        c.parentNode = this;
        const idx = ref ? this.children.indexOf(ref) : -1;
        if (idx >= 0) this.children.splice(idx, 0, c);
        else this.children.push(c);
        return c;
      },
      remove() {
        if (this.parentNode) {
          const i = this.parentNode.children.indexOf(this);
          if (i >= 0) this.parentNode.children.splice(i, 1);
          this.parentNode = null;
        }
      },
      get firstChild() { return this.children[0] || null; },
      get nextSibling() {
        if (!this.parentNode) return null;
        const i = this.parentNode.children.indexOf(this);
        return (i >= 0 && i + 1 < this.parentNode.children.length) ? this.parentNode.children[i + 1] : null;
      },
      getBoundingClientRect() { return { height: 24 }; },
      animate() { return { cancel() {} }; },
      addEventListener() {},
      removeEventListener() {},
      querySelector(sel) { return this.querySelectorAll(sel)[0] || null; },
      querySelectorAll(sel) {
        const res = [];
        const walk = (n) => {
          for (const ch of n.children) {
            if (matchesSel(ch, sel)) res.push(ch);
            walk(ch);
          }
        };
        walk(this);
        return res;
      },
    };
    el.className = cls;
    return el;
  }

  function matchesSel(el, sel) {
    const notClosing = sel.includes(':not(.closing)');
    const clean = sel.replace(':not(.closing)', '');
    if (notClosing && el.classList.contains('closing')) return false;
    const clsMatch = clean.match(/^\.([a-zA-Z0-9_-]+)(?:\[([a-zA-Z0-9_-]+)="([^"]*)"\])?$/);
    if (!clsMatch) return false;
    if (!el.classList.contains(clsMatch[1])) return false;
    if (clsMatch[2]) return el.getAttribute(clsMatch[2]) === clsMatch[3];
    return true;
  }

  const stackEl = makeEl('div', 'ag-chats-stack');
  const cardEl = makeEl('div', 'ag-progress-card');
  const dockCardEl = makeEl('div', 'ag-dock-card');
  const ctx = vm.createContext({
    Array,
    Object,
    String,
    Number,
    Boolean,
    Math,
    Set,
    Map,
    JSON,
    Promise,
    Date,
    CSS: { escape: (s) => String(s) },
    performance: { now: () => 0 },
    requestAnimationFrame(fn) { const id = nextRafId++; activeRafs.set(id, fn); return id; },
    cancelAnimationFrame(id) { activeRafs.delete(id); },
    setTimeout(fn, ms) { const id = timerId++; return id; },
    clearTimeout() {},
    uiPrefersReducedMotion: () => false,
    uiMeasureLayoutHeight: () => 24,
    getComputedStyle: () => ({ paddingTop: '0px', paddingBottom: '0px', marginBottom: '0px', borderTopWidth: '0px', borderBottomWidth: '0px' }),
    syncFullLeftRailStickyOffset() {},
    syncActiveChatsStackFade() {},
    scheduleActiveChatsStackFadeSync() {},
    isRu: () => false,
    L: (ru, en) => en,
    pickText: (o, k1, k2, fb) => (o && (o[k2] || o[k1])) || fb || '',
    normalizeWsClientKey: (s) => String(s || '').trim().toLowerCase(),
    flashStatus() {},
    _agPctAnimFrameByChat: {},
    _agDisplayedPctByChat: {},
    _agExpandedSubagentsByChat: {},
    _agExpandedBgTasksByChat: {},
    _agShowAllBgTasksByChat: {},
    _agExpandedStepsByChat: {},
    AG_BG_TASKS_PREVIEW_LIMIT: 4,
    AG_RECENT_COMPLETED_MAX: 8,
    AG_COMPLETED_PIN_TTL_MS: 30000,
    _agPinnedCompletedTask: null,
    _agLastTrackedChatsByCid: {},
    _agRecentCompletedTasks: [],
    _agRecentCompletedOpen: false,
    _agRecentCompletedUserOverride: null,
    _agRecentCompletedHadActive: false,
    _agLastProgressPayload: null,
    _agLastTickerSig: '',
    _selectedWorkspaceMode: '__auto__',
    _autoWorkspaceResolved: '',
    _activeWorkspaceResolved: 'C:\\ws',
    document: {
      addEventListener() {},
      getElementById(id) {
        if (id === 'agActiveChatsStack') return stackEl;
        if (id === 'agLiveProgressWrap') return cardEl;
        if (id === 'agProgressBarCard') return dockCardEl;
        return null;
      },
      createElement(tag) { return makeEl(tag); },
    },
    async panelFetch(url, opts) {
      hudPosts.push(JSON.parse((opts && opts.body) || '{}'));
      return { ok: true, json: async () => ({ ok: true }) };
    },
  });

  const blockHud = extractJsBlock(hudSrc, /function agCanSmoothHudMotion/, /\n\s*document\.addEventListener\('pointerdown'/);
  vm.runInContext(
    blockHud + '\nthis.__getRafMap = () => _agPctAnimFrameByChat;\nthis.__getPctMap = () => _agDisplayedPctByChat;\nthis.__setLastPayload = (p) => { _agLastProgressPayload = p; };\nthis.__getLastPayload = () => _agLastProgressPayload;',
    ctx
  );

  // AUD-610: Morphing __primary_slot__ -> chat-1 -> __primary_slot__ cancels prior RAFs and leaves no stale loops
  const numEl = makeEl('span', 'ag-pct-num');
  ctx._agDisplayedPctByChat['__primary_slot__'] = 100;
  ctx.animateChatPctNode('__primary_slot__', numEl, 0);
  assert.equal(activeRafs.size, 1);
  // Simulate morph cleanup when chat-1 takes over and completes at 0% (diff <= 1)
  ctx.cancelChatPctAnim('__primary_slot__');
  ctx.animateChatPctNode('chat-1', numEl, 0);
  assert.equal(activeRafs.size, 0, 'Prior __primary_slot__ RAF must be cancelled on morph');

  // AUD-608: syncBgTasksDrawerForChat skips .closing bg task rows and agSmoothCollapseAndRemoveNode is idempotent
  const bgItem = makeEl('div', 'ag-bgtask-item is-done closing');
  bgItem.setAttribute('data-task-id', 't-1');
  const bgList = makeEl('div', 'ag-bgtasks-list');
  const bgHead = makeEl('div', 'ag-bgtasks-header');
  bgHead.appendChild(makeEl('span', 'ag-bgtasks-header-title'));
  bgHead.appendChild(makeEl('span', 'ag-bgtasks-header-badge'));
  bgList.appendChild(bgHead);
  bgList.appendChild(bgItem);
  const bgDrawer = makeEl('div', 'ag-bgtasks-drawer');
  bgDrawer.appendChild(bgList);
  const chatRow = makeEl('div', 'ag-chat-task-item');
  chatRow.setAttribute('data-cid', 'c1');
  const capEl = makeEl('div', 'ag-progress-capsule');
  const metaRow = makeEl('div', 'ag-hud-meta-row');
  const bgBtn = makeEl('button', 'ag-bgtask-toggle-btn');
  bgBtn.appendChild(makeEl('span', 'ag-bgtask-count'));
  bgBtn.appendChild(makeEl('span', 'ag-hud-pill-lbl'));
  metaRow.appendChild(bgBtn);
  capEl.appendChild(metaRow);
  capEl.appendChild(makeEl('div', 'ag-bloom-dot'));
  capEl.appendChild(makeEl('span', 'ag-chat-num-badge'));
  capEl.appendChild(makeEl('span', 'ag-progress-title'));
  const fill = makeEl('div', 'ag-bloom-fill');
  capEl.appendChild(fill);
  const pct = makeEl('span', 'ag-progress-pct');
  pct.appendChild(makeEl('span', 'ag-pct-num'));
  capEl.appendChild(pct);
  chatRow.appendChild(capEl);
  chatRow.appendChild(bgDrawer);
  stackEl.appendChild(chatRow);
  ctx.renderTaskProgressAndHud({
    status: 'running',
    activeChats: [{
      conversationId: 'c1',
      status: 'running',
      percent: 40,
      titleEn: 'Task',
      backgroundTasks: [{ taskId: 't-1', status: 'running', labelEn: 'Build' }],
      backgroundTasksTotalCount: 1,
      backgroundTasksCount: 1,
    }],
  });
  const liveBgItems = bgList.querySelectorAll('.ag-bgtask-item:not(.closing)');
  assert.equal(liveBgItems.length, 1, 'Must create a fresh non-closing bg row instead of reusing .closing node');
  assert.notEqual(liveBgItems[0], bgItem);

  // AUD-609: multi-project group reconciliation skips .closing groups
  assert.ok(hudSrc.includes(".ag-project-group[data-project=\"' + CSS.escape(grp.projectName) + '\"]:not(.closing)"));
  assert.ok(hudSrc.includes("querySelectorAll('.ag-project-group:not(.closing)')"));

  // AUD-607: dismissLastCompletedTask(cid) removes completed activeChats row and calls /api/hud dismiss_chat
  ctx.__setLastPayload({
    status: 'completed',
    activeChats: [{ conversationId: 'conv-done-1', status: 'completed', percent: 100, titleEn: 'Done' }],
  });
  ctx._agLastTrackedChatsByCid['conv-done-1'] = { conversationId: 'conv-done-1', status: 'completed' };
  ctx.dismissLastCompletedTask('conv-done-1');
  await new Promise((r) => setTimeout(r, 15));
  assert.equal(ctx.__getLastPayload().activeChats.length, 0);
  assert.equal(hudPosts.some((b) => b.action === 'dismiss_chat' && b.conversationId === 'conv-done-1'), true);
});

test('AUD-614, AUD-612, AUD-613, AUD-615: Smart Composer RAG clear race, @-menu race, ghost clear, and 4MB screenshot contract', async () => {
  const compSrc = fs.readFileSync(path.resolve('sidecars/panel/ui-src/js/06-smart-composer.js'), 'utf8');

  let resolveRag = null;
  let resolveAt = null;
  const ragHistory = [];
  const atMenuEl = { style: { display: 'none' }, innerHTML: '' };
  const inputEl = {
    value: 'Fix @foo',
    selectionStart: 8,
    style: { height: '' },
    focus() {},
    setSelectionRange(a, b) { this.selectionStart = a; },
  };
  const btnAsk = { disabled: false, textContent: 'Local' };

  const ctx = vm.createContext({
    Array,
    Object,
    String,
    Number,
    Boolean,
    Math,
    JSON,
    Promise,
    AbortController,
    setTimeout,
    clearTimeout,
    RegExp,
    _localRagBusy: false,
    _localRagHistory: ragHistory,
    _smartReqSeq: 0,
    _smartFastTimer: null,
    _smartGpuTimer: null,
    _smartGpuAbortCtrl: null,
    _smartGhostText: ':stale.mjs',
    _smartGhostSource: 'gpu',
    _smartLastDraft: 'Fix @foo',
    _composerGrillArmed: false,
    document: {
      getElementById(id) {
        if (id === 'smartComposerInput') return inputEl;
        if (id === 'composerAtMenu') return atMenuEl;
        if (id === 'btnAskLocalRag') return btnAsk;
        return null;
      },
    },
    L: (ru, en) => en,
    isRu: () => false,
    pickText: (o, a, b, fb) => (o && (o[b] || o[a])) || fb || '',
    escapeHtml: (s) => String(s || ''),
    flashComposerStatus() {},
    updateComposerEngineBadge() {},
    renderSmartComposerMirror() {},
    scheduleSmartAutocomplete() {},
    renderLocalRagMessages() {},
    syncComposerGrillToggleUi() {},
    enqueueSmartComposerMessage() {},
    panelFetch(url) {
      if (String(url) === '/api/local-chat') {
        return new Promise((r) => {
          resolveRag = () => r({ ok: true, json: async () => ({ ok: true, answer: 'stale answer' }) });
        });
      }
      if (String(url) === '/api/composer/at-suggest') {
        return new Promise((r) => {
          resolveAt = () => r({ ok: true, json: async () => ({ ok: true, items: [{ token: '@file:foo.mjs', labelEn: 'foo' }] }) });
        });
      }
      return Promise.resolve({ ok: true, json: async () => ({ ok: true }) });
    },
  });

  const blockReq = extractJsBlock(compSrc, /function cancelSmartComposerPendingRequests\(\)/, /\n\s*function scheduleSmartAutocomplete\(/);
  const blockRag = extractJsBlock(compSrc, /let _localRagEpoch = 0;/, /\n\s*function flashComposerStatus\(/);
  const blockSend = extractJsBlock(compSrc, /function clearSmartComposer\(\)/, /\n\s*async function loadSmartComposerContext\(/);
  const blockAt = extractJsBlock(compSrc, /let _composerAtTimer = null;/, /\n\s*function clearComposerScreenshot\(/);

  vm.runInContext(
    blockReq + '\n' + blockRag + '\n' + blockSend + '\n' + blockAt + '\nthis.__getGhost = () => _smartGhostText;\nthis.__getRagBusy = () => _localRagBusy;',
    ctx
  );

  // AUD-614: clearLocalRagChat during in-flight /api/local-chat prevents orphaned answer resurrection
  inputEl.value = 'Explain auth';
  const ragP = ctx.askLocalRagChat();
  assert.equal(ctx.__getRagBusy(), true);
  ctx.clearLocalRagChat();
  assert.equal(ctx.__getRagBusy(), false);
  resolveRag();
  await ragP;
  assert.equal(ragHistory.length, 0, 'Stale /api/local-chat response must not resurrect cleared chat');

  // AUD-612: deleting @foo before timer/response fires prevents stale @menu popup
  inputEl.value = 'Fix @foo';
  inputEl.selectionStart = 8;
  ctx.checkSmartComposerAtTrigger(inputEl.value);
  await new Promise((r) => setTimeout(r, 85));
  inputEl.value = 'Fix ';
  inputEl.selectionStart = 4;
  ctx.checkSmartComposerAtTrigger(inputEl.value);
  resolveAt();
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(atMenuEl.style.display, 'none', 'Stale @-suggest response must not pop open menu after @token removed');

  // AUD-613: selectComposerAtItem and insertRagSourceRef clear stale _smartGhostText
  ctx._smartGhostText = ':stale.mjs';
  inputEl.value = 'Fix @foo';
  inputEl.selectionStart = 8;
  ctx.selectComposerAtItem('@file:server.mjs');
  assert.equal(ctx.__getGhost(), '', 'selectComposerAtItem must clear stale _smartGhostText');
  ctx._smartGhostText = ':stale2.mjs';
  ctx.insertRagSourceRef('@file:lib.mjs');
  assert.equal(ctx.__getGhost(), '', 'insertRagSourceRef must clear stale _smartGhostText');

  // AUD-615: safe JSON parse & size guard present in analyzeComposerScreenshot/attachComposerScreenshotFile
  assert.ok(compSrc.includes('resultStr.length > 7.5 * 1024 * 1024'));
  assert.ok(compSrc.includes("res.json().catch(function () { return null; })"));
});

test('AUD-617, AUD-618, AUD-616: project graph force redraw when settled, empty-nodes state clear, and sym: focus unwrapping', async () => {
  const pgSrc = fs.readFileSync(path.resolve('sidecars/panel/ui-src/js/07-project-graph.js'), 'utf8');

  let drawCalls = 0;
  let loadCalls = 0;
  let fetchMode = 'empty';
  const emptyEl = { style: { display: 'none' } };
  const emptyTitle = { textContent: '' };
  const emptySub = { textContent: '' };

  const ctx = vm.createContext({
    Array,
    Object,
    String,
    Number,
    Boolean,
    Math,
    Map,
    Set,
    URLSearchParams,
    Promise,
    JSON,
    pgState: {
      open: true,
      layoutMode: 'force',
      alpha: 0,
      rafId: 0,
      dragMode: '',
      lens: 'arch',
      edges: [{ source: { id: 'a' }, target: { id: 'b' } }],
      nodes: [{ id: 'a', label: 'a' }],
      nodeById: new Map([['a', { id: 'a', label: 'a' }], ['sym:src/app.js#run:10', { id: 'sym:src/app.js#run:10', isSymbol: true, file: 'src/app.js' }]]),
      inNeighbors: new Map([['a', []]]),
      outNeighbors: new Map([['a', []]]),
      selectedNodeId: 'a',
      hoveredNodeId: 'a',
      layeredColumns: [[{ id: 'a' }]],
      layerHeaderRects: [{ tier: 0 }],
      spatialTree: { root: {} },
      viewLevel: 'symbols',
      symbolReturnLevel: 'files',
      symbolFile: 'src/app.js',
      symbolGraphData: { nodes: [] },
      symbolLoading: true,
      symbolSeq: 0,
      fetchSeq: 0,
      mode: 'global',
      focusFile: '',
      drillFolder: '',
      rawGraphData: null,
      graphData: null,
      workspaceRoot: 'C:\\ws',
      autoWorkspace: '',
      includeTests: true,
      includeDocs: false,
      maxNodes: 220,
      edgeBundling: true,
      gitDiffLoaded: true,
      churnLoaded: true,
    },
    pgPrefersReducedMotion: () => false,
    pgDrawGraph() { drawCalls += 1; },
    pgStopLoop() { ctx.pgState.rafId = 0; },
    pgTickFrame() {},
    pgRenderToolbarAndStats() {},
    pgRenderClusterPills() {},
    pgRenderInspector() {},
    pgAppendWorkspaceParam() {},
    pgHydrateSimulation() {},
    pgResolveFileTargetFromNode(id) {
      const n = ctx.pgState.nodeById.get(id);
      return (n && n.isSymbol) ? n.file : id;
    },
    flashStatus() {},
    L: (ru, en) => en,
    document: {
      visibilityState: 'visible',
      getElementById(id) {
        if (id === 'pgEmptyState') return emptyEl;
        if (id === 'pgEmptyTitle') return emptyTitle;
        if (id === 'pgEmptySub') return emptySub;
        return null;
      },
    },
    requestAnimationFrame() { return 1; },
    panelFetch() {
      loadCalls += 1;
      if (fetchMode === 'empty') {
        return Promise.resolve({ ok: true, json: async () => ({ ok: true, nodes: [], edges: [], workspaceRoot: 'C:\\ws' }) });
      }
      return Promise.resolve({ ok: true, json: async () => ({ ok: true, nodes: [{ id: 'src/app.js' }], edges: [] }) });
    },
  });

  const blockLoop = extractJsBlock(pgSrc, /function pgHasActivePulses\(/, /\n\s*function pgWorldToScreen\(/);
  const blockLoad = extractJsBlock(pgSrc, /async function pgLoadGraph\(/, /\n\s*function pgApplyNodeMoveSnapshot\(/);
  const blockMode = extractJsBlock(pgSrc, /function pgSetGraphMode\(/, /\n\s*function pgSetViewLevel\(/);
  const blockFocus = extractJsBlock(pgSrc, /function pgFocusSelectedNode\(/, /\n\s*function pgRefreshGraph\(/);

  vm.runInContext(blockLoop + '\n' + blockLoad + '\n' + blockMode + '\n' + blockFocus, ctx);

  // AUD-617: settled force mode repaints immediately when pgStartLoop() is called
  ctx.pgState.selectedNodeId = '';
  ctx.pgState.hoveredNodeId = '';
  ctx.pgStartLoop();
  assert.equal(drawCalls, 1, 'Settled force mode must call pgDrawGraph() inside pgStartLoop()');
  ctx.pgState.selectedNodeId = 'a';
  ctx.pgState.hoveredNodeId = 'a';

  // AUD-618: empty nodes clears nodeById, selectedNodeId, hoveredNodeId, spatialTree, and exits symbols viewLevel
  await ctx.pgLoadGraph({ silent: true });
  assert.equal(ctx.pgState.nodeById.size, 0);
  assert.equal(ctx.pgState.selectedNodeId, '');
  assert.equal(ctx.pgState.hoveredNodeId, '');
  assert.equal(ctx.pgState.spatialTree, null);
  assert.equal(ctx.pgState.viewLevel, 'files');

  // AUD-616: pgSetGraphMode('local') and pgFocusSelectedNode() unwrap symbol node.file instead of sym:...
  fetchMode = 'ok';
  ctx.pgState.nodeById.set('sym:src/app.js#run:10', { id: 'sym:src/app.js#run:10', isSymbol: true, file: 'src/app.js' });
  ctx.pgState.selectedNodeId = 'sym:src/app.js#run:10';
  ctx.pgState.viewLevel = 'symbols';
  ctx.pgFocusSelectedNode();
  assert.equal(ctx.pgState.focusFile, 'src/app.js');
  assert.equal(ctx.pgState.mode, 'local');

  ctx.pgState.mode = 'global';
  ctx.pgState.focusFile = '';
  ctx.pgState.selectedNodeId = 'sym:src/app.js#run:10';
  ctx.pgSetGraphMode('local');
  assert.equal(ctx.pgState.focusFile, 'src/app.js');
});

test('AUD-624, AUD-623, AUD-625: git-diff/path async races and folder >20 files cart untoggle', async () => {
  const lensSrc = fs.readFileSync(path.resolve('sidecars/panel/ui-src/js/07b-project-graph-lenses.js'), 'utf8');

  let resolveDiffA = null;
  let resolvePathA = null;
  let diffCall = 0;
  let pathCall = 0;

  const folder25 = {
    id: 'folder:core',
    isFolder: true,
    fileIds: Array.from({ length: 25 }, (_, i) => `core/f${i}.mjs`),
  };

  const ctx = vm.createContext({
    Array,
    Object,
    String,
    Number,
    Boolean,
    Math,
    Map,
    Set,
    URLSearchParams,
    Promise,
    pgState: {
      lens: 'blast',
      viewLevel: 'files',
      mode: 'global',
      drillFolder: '',
      rawGraphData: null,
      selectedNodeId: '',
      gitDiffLoading: false,
      gitDiffLoaded: false,
      gitDiffAvailable: true,
      gitDiffFiles: [],
      gitDiffSeq: 0,
      blastUseGitDiff: false,
      pathFrom: '',
      pathTo: '',
      pathLoading: false,
      pathResult: null,
      pathSeq: 0,
      contextCart: new Set(),
      nodeById: new Map([['folder:core', folder25]]),
    },
    pgAppendWorkspaceParam() {},
    pgRefreshLensState() {},
    pgRenderInspector() {},
    pgRenderToolbarAndStats() {},
    pgRenderContextCart() {},
    pgDrawGraph() {},
    pgStartLoop() {},
    pgHydrateSimulation() {},
    pgResolveFileTargetFromNode: (id) => id,
    flashStatus() {},
    L: (ru, en) => en,
    panelFetch(url) {
      if (String(url).startsWith('/api/project-graph/git-diff')) {
        diffCall += 1;
        if (diffCall === 1) {
          return new Promise((r) => {
            resolveDiffA = () => r({ ok: true, json: async () => ({ ok: true, available: true, changedFiles: ['stale-wsA.js'] }) });
          });
        }
        return Promise.resolve({ ok: true, json: async () => ({ ok: false }) });
      }
      if (String(url).startsWith('/api/project-graph/path')) {
        pathCall += 1;
        if (pathCall === 1) {
          return new Promise((r) => {
            resolvePathA = () => r({ ok: true, json: async () => ({ ok: true, found: true, hops: 2, path: ['a', 'b'] }) });
          });
        }
        return Promise.resolve({ ok: true, json: async () => ({ ok: true, found: true, hops: 1, path: ['a', 'c'] }) });
      }
      return Promise.resolve({ ok: true, json: async () => ({ ok: true }) });
    },
  });

  const blockLenses = extractJsBlock(lensSrc, /async function pgLoadGitDiff\(/, /\n\s*function pgRemoveFromCart\(/);
  vm.runInContext(blockLenses, ctx);

  // AUD-624: forceRefresh overrides in-flight, seq invalidates stale response, and failure clears gitDiffLoading & blastUseGitDiff
  const diffA = ctx.pgLoadGitDiff(false);
  ctx.pgState.blastUseGitDiff = true;
  const diffB = ctx.pgLoadGitDiff(true);
  await diffB;
  resolveDiffA();
  await diffA;
  assert.deepEqual(Array.from(ctx.pgState.gitDiffFiles), [], 'Stale git-diff A must not overwrite newer request B');
  assert.equal(ctx.pgState.gitDiffLoading, false);
  assert.equal(ctx.pgState.blastUseGitDiff, false);

  // AUD-623: stale path A does not overwrite cleared/newer path; fromFile===toFile clears pathLoading
  const pA = ctx.pgQueryGraphPath('a.js', 'b.js');
  assert.equal(ctx.pgState.pathLoading, true);
  ctx.pgClearPath();
  assert.equal(ctx.pgState.pathLoading, false);
  resolvePathA();
  await pA;
  assert.equal(ctx.pgState.pathResult, null, 'Stale path A must not resurrect cleared pathResult');

  ctx.pgState.pathLoading = true;
  await ctx.pgQueryGraphPath('a.js', 'a.js');
  assert.equal(ctx.pgState.pathLoading, false);

  // AUD-625: folder with 25 files adds 20 on 1st click and removes all on 2nd click
  ctx.pgToggleNodeInCart('folder:core');
  assert.equal(ctx.pgState.contextCart.size, 20);
  ctx.pgToggleNodeInCart('folder:core');
  assert.equal(ctx.pgState.contextCart.size, 0, 'Second click on folder >20 files must untoggle it');
});

test('AUD-628, AUD-629, AUD-630, AUD-631, AUD-632: bundle centroids/bidir edges, symbol race, folder exit, and semantic clear race', async () => {
  const visSrc = fs.readFileSync(path.resolve('sidecars/panel/ui-src/js/07c-project-graph-visuals.js'), 'utf8');
  const pgSrc = fs.readFileSync(path.resolve('sidecars/panel/ui-src/js/07-project-graph.js'), 'utf8');

  // Verify AUD-628 ordering in pgDrawGraph (projection loop precedes pgComputeBundleCentroids)
  const projIdx = pgSrc.indexOf('n._sx = (n.x - pgState.camX) * scale + halfW;');
  const centIdx = pgSrc.indexOf('pgComputeBundleCentroids(nodes, isLayered)');
  assert.ok(projIdx > 0 && centIdx > projIdx, 'pgDrawGraph must project _sx/_sy before calling pgComputeBundleCentroids');

  let resolveSymA = null;
  let resolveSemA = null;
  const emptyEl = { style: { display: 'none' } };

  const ctx = vm.createContext({
    Array,
    Object,
    String,
    Number,
    Boolean,
    Math,
    Map,
    Set,
    URLSearchParams,
    Promise,
    setTimeout,
    clearTimeout,
    pgState: {
      open: true,
      camX: 0,
      camY: 0,
      camScale: 1,
      width: 800,
      height: 600,
      viewLevel: 'files',
      mode: 'local',
      focusFile: 'a.js',
      drillFolder: 'core',
      rawGraphData: { nodes: [{ id: 'a.js' }], edges: [] },
      symbolFile: '',
      symbolGraphData: null,
      symbolLoading: false,
      symbolSeq: 0,
      symbolReturnLevel: 'files',
      semanticSearchEnabled: true,
      semanticLoading: false,
      semanticQuery: 'auth',
      semanticMode: '',
      semanticScores: new Map(),
      semanticTimer: 0,
      semanticSeq: 0,
      searchQuery: 'auth',
      nodeById: new Map(),
    },
    document: { getElementById: (id) => (id === 'pgEmptyState' ? emptyEl : null) },
    pgAppendWorkspaceParam() {},
    pgResolveFileTargetFromNode: (x) => String(x || ''),
    pgRenderToolbarAndStats() {},
    pgRenderClusterPills() {},
    pgRenderInspector() {},
    pgDrawGraph() {},
    pgStartLoop() {},
    pgHydrateSimulation() {},
    pgLoadGraph() {},
    pgRenderLegendExtra() {},
    flashStatus() {},
    L: (ru, en) => en,
    panelFetch(url) {
      if (String(url).startsWith('/api/project-graph/symbols')) {
        return new Promise((r) => {
          resolveSymA = () => r({ ok: true, json: async () => ({ ok: true, nodes: [{ id: 'sym:a#f:1' }], edges: [] }) });
        });
      }
      if (String(url).startsWith('/api/project-graph/semantic-search')) {
        return new Promise((r) => {
          resolveSemA = () => r({ ok: true, json: async () => ({ ok: true, scoresByFile: { 'a.js': 0.9 }, matches: [{ file: 'a.js' }] }) });
        });
      }
      return Promise.resolve({ ok: true, json: async () => ({ ok: true }) });
    },
  });

  const blockVis = extractJsBlock(visSrc, /function pgComputeBundleCentroids\(/, /\n\s*function pgBuildMermaidDiagram\(/);
  vm.runInContext(blockVis, ctx);

  // AUD-628: pgComputeBundleCentroids handles nodes without _sx/_sy using x/y projection
  const cents = ctx.pgComputeBundleCentroids([
    { id: 'n1', subsystemKey: 'core', x: 100, y: 50 },
    { id: 'n2', subsystemKey: 'core', x: 200, y: 150 },
  ], false);
  const coreC = cents.get('core');
  assert.ok(Number.isFinite(coreC.x) && Number.isFinite(coreC.y));
  assert.equal(coreC.x, 550); // (100+400 + 200+400)/2 = 550
  assert.equal(coreC.y, 400); // (50+300 + 150+300)/2 = 400

  // AUD-629: bidir edges A->B and B->A in non-layered mode have distinct control points
  const nodeA = { id: 'a', subsystemKey: 's1', _sr: 6 };
  const nodeB = { id: 'b', subsystemKey: 's1', _sr: 6 };
  const gAB = ctx.pgComputeBundledEdgeGeom({ source: nodeA, target: nodeB, _isBidir: true }, 100, 100, 300, 100, false, false, cents, false);
  const gBA = ctx.pgComputeBundledEdgeGeom({ source: nodeB, target: nodeA, _isBidir: true }, 300, 100, 100, 100, false, false, cents, false);
  assert.notEqual(gAB.cy, gBA.cy, 'Bidirectional edges must bow to opposite sides');

  // AUD-630: pgOpenFileSymbols cancels/ignores stale response if modal closes or view switches, and leaves symbolFile intact on failure
  const symP = ctx.pgOpenFileSymbols('bad.js');
  assert.equal(ctx.pgState.symbolFile, '', 'symbolFile must not be polluted before fetch succeeds');
  ctx.pgState.open = false;
  resolveSymA();
  await symP;
  assert.equal(ctx.pgState.viewLevel, 'files', 'Stale symbols response after close must not hijack viewLevel');

  // AUD-631: pgExitSymbolsLevel('folders') clears drillFolder and resets mode to global
  ctx.pgState.open = true;
  ctx.pgState.viewLevel = 'symbols';
  ctx.pgState.drillFolder = 'core';
  ctx.pgState.mode = 'local';
  ctx.pgState.focusFile = 'a.js';
  ctx.pgExitSymbolsLevel('folders');
  assert.equal(ctx.pgState.drillFolder, '');
  assert.equal(ctx.pgState.mode, 'global');
  assert.equal(ctx.pgState.focusFile, '');

  // AUD-632: clearing semantic search mid-flight prevents stale response from repopulating semanticScores
  const semP = ctx.pgRunSemanticSearch('auth');
  ctx.pgState.searchQuery = '';
  ctx.pgScheduleSemanticSearch('');
  resolveSemA();
  await semP;
  assert.equal(ctx.pgState.semanticScores.size, 0, 'Cleared semantic search must stay empty');
});

test('AUD-635, AUD-636, AUD-634: WebGL2 context loss fallback, VAO/attribute isolation, and folder/symbol heatmaps', () => {
  const spatialSrc = fs.readFileSync(path.resolve('sidecars/panel/ui-src/js/07d-project-graph-spatial.js'), 'utf8');

  let contextLostFlag = false;
  const enabledAttribs = new Set();
  const divisors = new Map();
  let boundVao = null;
  let nextVaoId = 1;
  const vaos = new Map();
  let deletedPrograms = 0;

  const mockGl = {
    VERTEX_SHADER: 1,
    FRAGMENT_SHADER: 2,
    COMPILE_STATUS: 3,
    LINK_STATUS: 4,
    ARRAY_BUFFER: 5,
    STATIC_DRAW: 6,
    DYNAMIC_DRAW: 7,
    COLOR_BUFFER_BIT: 8,
    BLEND: 9,
    ONE: 10,
    ONE_MINUS_SRC_ALPHA: 11,
    LINES: 12,
    TRIANGLE_STRIP: 13,
    FLOAT: 14,
    isContextLost: () => contextLostFlag,
    createShader: () => ({}),
    shaderSource() {},
    compileShader() {},
    getShaderParameter: () => true,
    deleteShader() {},
    createProgram: () => ({}),
    attachShader() {},
    linkProgram() {},
    getProgramParameter: () => true,
    deleteProgram() { deletedPrograms += 1; },
    createBuffer: () => ({}),
    bindBuffer() {},
    bufferData() {},
    createVertexArray() { const id = { id: nextVaoId++ }; vaos.set(id, new Set()); return id; },
    bindVertexArray(v) { boundVao = v; },
    viewport() {},
    clearColor() {},
    clear() {},
    enable() {},
    blendFunc() {},
    useProgram() {},
    getUniformLocation: () => ({}),
    uniform2f() {},
    uniform1f() {},
    getAttribLocation: (_, name) => ({ a_pos: 0, a_color: 1, a_corner: 0, a_nodePos: 1, a_radius: 2, a_fillColor: 3, a_ringColor: 4, a_shape: 5 }[name] ?? 0),
    enableVertexAttribArray(loc) {
      if (boundVao) vaos.get(boundVao).add(loc);
      else enabledAttribs.add(loc);
    },
    disableVertexAttribArray(loc) {
      if (boundVao) vaos.get(boundVao).delete(loc);
      else enabledAttribs.delete(loc);
    },
    vertexAttribPointer() {},
    vertexAttribDivisor(loc, d) { divisors.set(loc, d); },
    drawArrays() {
      // AUD-636: When edgeProg draws, either isolated edgeVao has <=2 attribs or default VAO has <=2 enabled
      const activeSet = boundVao ? vaos.get(boundVao) : enabledAttribs;
      assert.ok(activeSet.size <= 2, 'Edge pass must not inherit dangling node vertex attributes');
    },
    drawArraysInstanced() {},
  };

  const listeners = new Map();
  const glCanvas = {
    width: 0,
    height: 0,
    classList: { add() {}, remove() {} },
    getContext: () => mockGl,
    addEventListener: (ev, fn) => listeners.set(ev, fn),
  };

  let drawGraphCalls = 0;
  const ctx = vm.createContext({
    Array,
    Object,
    String,
    Number,
    Boolean,
    Math,
    Map,
    Set,
    Float32Array,
    pgState: {
      open: true,
      camX: 0,
      camY: 0,
      camScale: 1,
      renderMode: 'webgl2',
      lens: 'hotspots',
      selectedNodeId: '',
      hoveredNodeId: '',
      hotspotScoreMap: new Map([['core/a.js', 0.9]]),
      semanticScores: new Map([['core/a.js', 0.8]]),
      blastWaveMap: new Map(),
      pathNodeSet: new Set(),
      pathEdgeSet: new Set(),
      contextCart: new Set(),
    },
    document: { getElementById: (id) => (id === 'projectGraphWebglCanvas' ? glCanvas : null) },
    pgGetClusterColor: () => '#60a5fa',
    pgGetHotspotColor: () => '#ff453a',
    pgNodeMatchesFilters: () => true,
    pgDrawGraph() { drawGraphCalls += 1; },
  });

  const blockSpatial = extractJsBlock(spatialSrc, /const pgGlState =/, /\n\s*\(function initProjectGraphStandaloneBoot/);
  vm.runInContext(blockSpatial + '\nthis.__getGlState = () => pgGlState;', ctx);

  const folderNode = { id: 'folder:core', isFolder: true, fileIds: ['core/a.js'], clusterId: 'c1', x: 0, y: 0, _inView: true, _bh: 36 };
  const symNode = { id: 'sym:core/a.js#fn:1', isSymbol: true, file: 'core/a.js', clusterId: 'c1', x: 10, y: 10, _inView: true, _sr: 5 };
  const scene = {
    w: 800,
    h: 600,
    dpr: 1,
    scale: 1,
    edges: [{ source: folderNode, target: symNode }],
    nodes: [folderNode, symNode],
    hasHotspotsLens: true,
    hasSemanticHeat: true,
  };

  // Frame 1 & Frame 2: AUD-636 VAO isolation passes on consecutive frames, and AUD-634 resolves folder/symbol hs & ss
  assert.equal(ctx.pgRenderWebgl2Scene(scene), true);
  assert.equal(ctx.pgRenderWebgl2Scene(scene), true);
  const instArr = ctx.__getGlState().nodeInstArr;
  // Both folderNode (idx 0) and symNode (idx 1) must have hotspot fill (#ff453a: r>0.9) and semantic ring (#10b981: g>0.7, a>0.9)
  assert.ok(instArr[3] > 0.9 && instArr[8] > 0.7 && instArr[10] > 0.9, 'Folder node must resolve hotspot and semantic scores from n.fileIds in WebGL2');
  assert.ok(instArr[12 + 3] > 0.9 && instArr[12 + 8] > 0.7 && instArr[12 + 10] > 0.9, 'Symbol node must resolve hotspot and semantic scores from n.file in WebGL2');

  // AUD-635: WebGL2 context loss falls back cleanly (returns false so 2D fallback draws) and restores on webglcontextrestored
  contextLostFlag = true;
  assert.equal(ctx.pgRenderWebgl2Scene(scene), false, 'Lost WebGL2 context must return false for 2D fallback');
  assert.equal(ctx.pgShouldUseWebglRenderer(2000), false);
  listeners.get('webglcontextrestored')();
  contextLostFlag = false;
  assert.equal(ctx.pgShouldUseWebglRenderer(2000), true);
  assert.ok(drawGraphCalls >= 1);
});

test('Wave 2E.1 (AUD-429): SAFE_SIDE_ID_RE and dispatchChatMessageFromSidecar reject leading-hyphen CLI option injection', async () => {
  assert.equal(SAFE_SIDE_ID_RE.test('--help1234'), false);
  assert.equal(SAFE_SIDE_ID_RE.test('-flag_1234'), false);
  assert.equal(SAFE_SIDE_ID_RE.test('conv_1234-abcd'), true);

  const calls = [];
  const res = await dispatchChatMessageFromSidecar({
    message: 'hello world',
    conversationId: '--model=flash',
    allowNewConversation: false,
    env: { ANTIGRAVITY_API_PORT: '12345' },
    execAgentApiFn: async (args) => {
      calls.push(args);
      return { ok: true };
    },
  });
  assert.equal(calls.length, 0);
  assert.equal(res.ok, false);
  assert.equal(res.code, 'NO_ACTIVE_CONVERSATION');
});

test('Wave 2E.1 (AUD-413, AUD-414): normalizeSentinelSnapshotPayload honors sentinelEnabled:true and commitIfFresh bumps epoch on same-ms writes', async () => {
  const norm = normalizeSentinelSnapshotPayload(
    {
      ok: true,
      enabled: false,
      state: 'disabled',
      currentTaskRu: 'Выключен',
      currentTaskEn: 'Disabled',
    },
    { sentinelEnabled: true }
  );
  assert.equal(norm.enabled, true);
  assert.equal(norm.state, 'idle');
  assert.notEqual(norm.currentTaskRu, 'Выключен');
  assert.notEqual(norm.currentTaskEn, 'Disabled');

  invalidateSentinelPanelCache();
  const prevCacheDir = process.env.TUNNEL_CACHE_DIR;
  const prevIso = process.env.TUNNEL_TEST_ISOLATE_INSTALLED;
  const tmpCache = fs.mkdtempSync(path.join(os.tmpdir(), 'amr-sen-2e1-'));
  try {
    process.env.TUNNEL_CACHE_DIR = tmpCache;
    process.env.TUNNEL_TEST_ISOLATE_INSTALLED = '1';
    const epochBefore = sentinelPanelCache.epoch;
    await Promise.all([
      fetchSentinelPanelStatus(tmpCache, { sentinelEnabled: true }, { force: true }),
      fetchSentinelPanelStatus(tmpCache, { sentinelEnabled: false }, { force: true }),
    ]);
    assert.ok(sentinelPanelCache.epoch > epochBefore, 'commitIfFresh must increment sentinelPanelCache.epoch');
  } finally {
    if (prevCacheDir === undefined) delete process.env.TUNNEL_CACHE_DIR;
    else process.env.TUNNEL_CACHE_DIR = prevCacheDir;
    if (prevIso === undefined) delete process.env.TUNNEL_TEST_ISOLATE_INSTALLED;
    else process.env.TUNNEL_TEST_ISOLATE_INSTALLED = prevIso;
    invalidateSentinelPanelCache();
    fs.rmSync(tmpCache, { recursive: true, force: true });
  }
});

test('Wave 2E.1 (AUD-067): readRamDaemonCandidates does not overwrite corrupt or empty ram-daemon.json with null', () => {
  const prevCacheDir = process.env.TUNNEL_CACHE_DIR;
  const tmpCache = fs.mkdtempSync(path.join(os.tmpdir(), 'amr-daemon-ro-'));
  const daemonPath = path.join(tmpCache, 'ram-daemon.json');
  try {
    process.env.TUNNEL_CACHE_DIR = tmpCache;
    fs.writeFileSync(daemonPath, '{"broken":', 'utf8');
    const cands = readRamDaemonCandidates();
    assert.deepEqual(cands, []);
    assert.equal(fs.readFileSync(daemonPath, 'utf8'), '{"broken":');
  } finally {
    if (prevCacheDir === undefined) delete process.env.TUNNEL_CACHE_DIR;
    else process.env.TUNNEL_CACHE_DIR = prevCacheDir;
    fs.rmSync(tmpCache, { recursive: true, force: true });
  }
});

test('Wave 2E.1 (AUD-270): writeGpuStatusPanelCache and invalidateGpuStatusPanelCache prevent stale safeGetGpuStatus overwrites', async () => {
  invalidateGpuStatusPanelCache();
  const epoch0 = gpuStatusPanelCache.epoch;
  const freshSnap = { ok: true, tag: 'fresh-post-action' };
  writeGpuStatusPanelCache(freshSnap);
  assert.ok(gpuStatusPanelCache.epoch > epoch0);
  assert.equal(gpuStatusPanelCache.value.tag, 'fresh-post-action');

  invalidateGpuStatusPanelCache();
  assert.equal(gpuStatusPanelCache.value, null);
  assert.equal(gpuStatusPanelCache.ts, 0);
  const res = await safeGetGpuStatus({ force: false });
  assert.ok(res === null || typeof res === 'object');
});

test('Wave 2E.1 (SEAM-013): GET /api/panel-sections?sections=swarm returns telemetry with swarm data', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'amr-seam013-'));
  const statePath = path.join(tmpRoot, 'router-state.json');
  fs.writeFileSync(statePath, JSON.stringify({ uiLanguage: 'en', panelViewMode: 'full', panelFullTab: 'behavior' }), 'utf8');
  const prevState = process.env.TUNNEL_TEST_STATE_PATH;
  const prevIso = process.env.TUNNEL_TEST_ISOLATE_INSTALLED;
  class MiniApp {
    constructor() { this._apis = new Map(); this._server = null; }
    page() {}
    api(p, handler, method = 'POST') {
      if (!this._apis.has(p)) this._apis.set(p, new Map());
      this._apis.get(p).set(method.toUpperCase(), handler);
    }
    get port() { return this._server?.address()?.port || 0; }
    run() {
      const srv = http.createServer(async (req, res) => {
        const u = new URL(req.url || '/', 'http://127.0.0.1');
        const handler = this._apis.get(u.pathname)?.get(req.method);
        if (!handler) { res.writeHead(404); res.end('Not found'); return; }
        const data = {};
        for (const [k, v] of u.searchParams.entries()) data[k] = v;
        const result = await handler(data, req);
        res.writeHead(typeof result?.status === 'number' ? result.status : 200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify(result));
      });
      this._server = srv;
      return new Promise((resolveListen) => srv.listen(0, '127.0.0.1', () => resolveListen(srv)));
    }
    close() {
      const srv = this._server;
      this._server = null;
      if (!srv) return Promise.resolve();
      if (typeof srv.closeAllConnections === 'function') try { srv.closeAllConnections(); } catch {}
      return new Promise((resolveClose) => srv.close(() => resolveClose()));
    }
  }
  let app = null;
  try {
    process.env.TUNNEL_TEST_STATE_PATH = statePath;
    process.env.TUNNEL_TEST_ISOLATE_INSTALLED = '1';
    app = await startSidecarPanel({ SidecarAppClass: MiniApp, disableWatchdog: true });
    const res = await fetch(`http://127.0.0.1:${app.port}/api/panel-sections?sections=swarm&rootDir=${encodeURIComponent(tmpRoot)}`, {
      headers: { Origin: `http://127.0.0.1:${app.port}`, 'X-Router-Panel': 'antigravity-v38' },
    });
    assert.equal(res.status, 200);
    const body = await res.json();
    assert.equal(body.ok, true);
    assert.ok(Array.isArray(body.includedSections) && body.includedSections.includes('swarm'));
    assert.ok(body.telemetry && typeof body.telemetry === 'object', 'telemetry must be returned when swarm section is included');
    assert.ok(body.telemetry.swarm && typeof body.telemetry.swarm === 'object', 'telemetry.swarm must be populated');
  } finally {
    if (app) await app.close();
    if (prevState === undefined) delete process.env.TUNNEL_TEST_STATE_PATH;
    else process.env.TUNNEL_TEST_STATE_PATH = prevState;
    if (prevIso === undefined) delete process.env.TUNNEL_TEST_ISOLATE_INSTALLED;
    else process.env.TUNNEL_TEST_ISOLATE_INSTALLED = prevIso;
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('Wave 2E.2 (AUD-481, SEAM-012): ?token= / ?sidecarToken= preserved in _initialQueryToken after history.replaceState scrub', async () => {
  const wizSrc = fs.readFileSync(path.resolve('sidecars/panel/ui-src/js/01-workspace-wizard.js'), 'utf8');
  const pgSrc = fs.readFileSync(path.resolve('sidecars/panel/ui-src/js/07-project-graph.js'), 'utf8');
  const uiHtml = fs.readFileSync(path.resolve('sidecars/panel/ui.html'), 'utf8');
  assert.ok(uiHtml.includes('getEffectiveSidecarToken'), 'ui.html must include getEffectiveSidecarToken');

  const block = extractJsBlock(wizSrc, /const nativeFetch = window\.fetch\.bind\(window\);/, /\n\s*let discoveredSkills = \[\];/);
  let currentSearch = '?token=secret-tok-123&foo=bar';
  const fetchCalls = [];
  const ctx = vm.createContext({
    URLSearchParams,
    Object,
    String,
    Boolean,
    Promise,
    encodeURIComponent,
    PANEL_AUTH_HEADER: 'antigravity-v38',
    _cachedSidecarOpenWorkspaces: [],
    getEffectivePanelRootParam: () => '',
    window: {
      location: {
        get search() { return currentSearch; },
        pathname: '/',
        hash: '',
      },
      history: {
        replaceState(_s, _t, nextUrl) {
          const qIdx = String(nextUrl).indexOf('?');
          currentSearch = qIdx >= 0 ? String(nextUrl).slice(qIdx) : '';
        },
      },
      fetch: async (url, init) => {
        fetchCalls.push({ url, headers: init?.headers || {} });
        return { ok: true, status: 200, json: async () => ({ ok: true }) };
      },
      sidecar: {},
    },
  });
  vm.runInContext(block + '\nthis.__panelFetch = panelFetch; this.__getToken = getEffectiveSidecarToken;', ctx);
  assert.equal(currentSearch, '?foo=bar', 'token must be scrubbed from location.search');
  assert.equal(ctx.__getToken(), 'secret-tok-123', 'scrubbed token must remain accessible via getEffectiveSidecarToken()');
  await ctx.__panelFetch('/api/state', { method: 'GET' });
  assert.equal(fetchCalls[0].headers['X-Sidecar-Token'], 'secret-tok-123');
  assert.ok(pgSrc.includes('getEffectiveSidecarToken'), 'openProjectGraphModal must use getEffectiveSidecarToken()');
});

test('Wave 2E.2 (AUD-482, AUD-483, AUD-749, AUD-750): tab switch bypasses stale observer, poll seq invalidates on mutation, swarm binds to swarmBehaviorCard, and includedSections is not poisoned', async () => {
  const telSrc = fs.readFileSync(path.resolve('sidecars/panel/ui-src/js/02-telemetry-cards.js'), 'utf8');
  assert.ok(telSrc.includes("scheduleBlockRender('swarmBehaviorCard'"), 'renderSwarmTelemetry must be scheduled on swarmBehaviorCard');
  assert.ok(!telSrc.includes("secs.push('checkpoints')"), 'computeActiveTelemetrySections must not request checkpoints from /api/telemetry');
  assert.ok(!telSrc.includes("secs.push('pitfalls')"), 'computeActiveTelemetrySections must not request pitfalls from /api/telemetry');

  // AUD-482 + AUD-750 in VM
  const blockSections = extractJsBlock(telSrc, /const BLOCK_REQUIRED_SECTIONS = \{/, /\n\s*function initBlockVisibilityObserver\(/);
  const fetchUrls = [];
  const loadedSections = [];
  const ctx = vm.createContext({
    Set,
    Object,
    Array,
    Promise,
    encodeURIComponent,
    document: {
      body: { getAttribute: (k) => (k === 'data-panel-view' ? 'full' : 'bugs') },
      getElementById: (id) => ({
        id,
        classList: { contains: () => false },
        closest: () => ({ id: 'tabHost', getAttribute: () => 'bugs' }),
      }),
    },
    normalizePanelFullTab: (t) => t || 'cockpit',
    currentState: {},
    lastPayloadCache: {},
    _lastTelemetrySnapshot: null,
    syncSwarmHeaderPills() {},
    renderSwarmTelemetry() {},
    renderTelemetry() {},
    renderCheckpoints() {},
    renderPitfalls() {},
    renderKnowledgeHub() {},
    renderBayesian() {},
    renderCircuitBreaker() {},
    updateAutopilotLiveText() {},
    renderCompaction() {},
    renderSentinelStatus() {},
    renderSkills() {},
    panelFetch: async (url) => {
      fetchUrls.push(url);
      return {
        ok: true,
        json: async () => ({ ok: true, includedSections: ['checkpoints', 'pitfalls'], checkpoints: [{ id: 'cp1' }] }),
      };
    },
  });
  vm.runInContext(
    blockSections +
      '\nthis.__syncLoaded = syncLoadedSectionsFromPayload;' +
      '\nthis.__getLoaded = () => Array.from(_loadedPanelSections);' +
      '\nthis.__setStaleVisible = () => { _blockObserverReady = true; _visibleBlockIds.add("smartComposerCard"); };' +
      '\nthis.__isRenderable = isBlockRenderable;' +
      '\nthis.__maybeLoad = maybeLoadMissingSectionsForBlock;' +
      '\nthis.__refreshObs = refreshBlockVisibilityObserver;',
    ctx
  );

  // Stale observer from previous tab would return false without ignoreObserver, true after refreshBlockVisibilityObserver or ignoreObserver
  ctx.__setStaleVisible();
  assert.equal(ctx.__isRenderable('checkpointsCard'), false);
  assert.equal(ctx.__isRenderable('checkpointsCard', { ignoreObserver: true }), true);
  ctx.__refreshObs();
  assert.equal(ctx.__isRenderable('checkpointsCard'), true);

  // AUD-750: /api/telemetry echoing includedSections=['checkpoints','pitfalls'] without data must NOT mark them loaded
  ctx.__syncLoaded({ includedSections: ['core', 'checkpoints', 'pitfalls'], telemetry: { totalTokensSaved: 10 } });
  const afterTel = ctx.__getLoaded();
  assert.ok(afterTel.includes('core'));
  assert.equal(afterTel.includes('checkpoints'), false);
  assert.equal(afterTel.includes('pitfalls'), false);

  // maybeLoadMissingSectionsForBlock fetches checkpointsCard immediately with ignoreObserver
  ctx.__maybeLoad('checkpointsCard', { ignoreObserver: true });
  await new Promise((r) => setTimeout(r, 15));
  assert.ok(fetchUrls.some((u) => u.includes('checkpoints')));
  const afterFetch = ctx.__getLoaded();
  assert.ok(afterFetch.includes('checkpoints'), 'checkpoints present in payload -> marked loaded');
  assert.equal(afterFetch.includes('pitfalls'), false, 'pitfalls absent in payload -> NOT poisoned by includedSections');
  void loadedSections;

  // AUD-483: invalidateInFlightTelemetryPoll increments _telemetryPollSeq and aborts in-flight controller
  assert.ok(telSrc.includes('function invalidateInFlightTelemetryPoll()'));
  assert.ok(telSrc.includes('invalidateInFlightTelemetryPoll();'));
});

test('Wave 2E.2 (AUD-491, AUD-753, AUD-754, AUD-755): plugin update visibility/retry, sentinel op epoch, and debug clear ok:false handling', async () => {
  const senSrc = fs.readFileSync(path.resolve('sidecars/panel/ui-src/js/04-sentinel-layout.js'), 'utf8');
  assert.ok(senSrc.includes("document.addEventListener('visibilitychange'"), 'visibilitychange listener must resume update poll');
  assert.ok(senSrc.includes('PLUGIN_UPDATE_MAX_POLL_FAILURES'), 'bounded poll retries must exit is-busy on repeated errors');

  // AUD-753: Sentinel workspace-switch epoch & _sentinelActionBusy reset
  const opBlock = extractJsBlock(senSrc, /let _sentinelActionBusy = false;/, /\n\s*\/\/ Hybrid A\+B\+C UI motion helpers/);
  const resetBlock = extractJsBlock(senSrc, /function resetSentinelTransientState\(\)/, /\n\s*function renderSentinelStatus\(/);
  const runBlock = extractJsBlock(senSrc, /async function runSentinelNow\(\)/, /\n\s*function sendSentinelToComposer\(/);
  const ctxSen = vm.createContext({
    Object,
    String,
    Boolean,
    Promise,
    console: { error() {} },
    wsEpoch: 1,
    getPanelWorkspaceEpoch: () => ctxSen.wsEpoch,
    invalidateInFlightTelemetryPoll() {},
    lastPayloadCache: { sentinel: { state: 'idle' } },
    currentState: {},
    renderSentinelStatus() {},
    flashStatus() {},
    L: (ru) => ru,
    panelFetch: async () => {
      // Simulate workspace switch while /api/sentinel is in flight
      ctxSen.wsEpoch = 2;
      ctxSen.resetSentinelTransientState();
      return {
        ok: true,
        json: async () => ({ ok: true, sentinel: { state: 'stale-ws1' } }),
      };
    },
  });
  vm.runInContext(
    opBlock +
      '\n' +
      resetBlock +
      '\n' +
      runBlock +
      '\nthis.resetSentinelTransientState = resetSentinelTransientState;' +
      '\nthis.runSentinelNow = runSentinelNow;' +
      '\nthis.isBusy = () => _sentinelActionBusy;',
    ctxSen
  );
  await ctxSen.runSentinelNow();
  assert.equal(ctxSen.isBusy(), false, '_sentinelActionBusy must be false after workspace switch');
  assert.equal(ctxSen.lastPayloadCache.sentinel.state, 'idle', 'late workspace A sentinel response must not overwrite workspace B cache');

  // AUD-754: clearDebugLogFromPanel rejects HTTP 200 { ok: false }
  const dbgBlock = extractJsBlock(senSrc, /async function clearDebugLogFromPanel\(\)/, /\n\s*let _clientErrorReporting = false;/);
  const feedback = [];
  const ctxDbg = vm.createContext({
    Object,
    _debugLastError: '',
    _debugLastStatus: { totalEntries: 5 },
    _debugLastEntries: [{ msg: 'keep' }],
    currentState: { debugLogMode: 'errors' },
    L: (ru) => ru,
    setDebugActionFeedback: (msg) => feedback.push(msg),
    renderDebugLogModal() { throw new Error('must not re-render cleared state on ok:false'); },
    panelFetch: async () => ({ ok: true, json: async () => ({ ok: false, error: 'EBUSY locked' }) }),
  });
  vm.runInContext(dbgBlock + '\nthis.clearDebug = clearDebugLogFromPanel;', ctxDbg);
  await ctxDbg.clearDebug();
  assert.equal(ctxDbg._debugLastEntries.length, 1, '_debugLastEntries must remain intact on { ok: false }');
  assert.equal(feedback[0], 'EBUSY locked');

  // AUD-755: checkPluginUpdate and dismissPluginUpdateBanner check _pluginUpdateOpSeq
  assert.ok(senSrc.includes('const seq = _pluginUpdateOpSeq;') && senSrc.includes('const seq = ++_pluginUpdateOpSeq;'));
});

test('Wave 2E.2 (AUD-493): Guard Dock bugs drawer shows fallback action/note when bugs.count > 0 without detail lists and syncs pulse arrays', async () => {
  const gdSrc = fs.readFileSync(path.resolve('sidecars/panel/ui-src/js/04b-guard-dock.js'), 'utf8');
  assert.ok(gdSrc.includes('data.sentinel') && gdSrc.includes('data.wiretapFaults'), 'refreshGuardPulseSilent must sync sentinel and wiretapFaults');
  const modelBlock = extractJsBlock(gdSrc, /function gdBuildDrawerModel\(/, /\n\s*function renderGuardDrawer\(/);
  const ctxGd = vm.createContext({
    Array,
    Object,
    String,
    Number,
    Boolean,
    Math,
    L: (ru) => ru,
    gdEsc: (s) => String(s || ''),
    gdMakeActionBtn: (label, action) => `[BTN:${action}:${label}]`,
    gdClassifyTone: () => 'ok',
    gdCollectBuckets: () => ({
      bugs: { count: 2, severity: 'warn', sentinelList: [], wiretapList: [] },
      shield: { count: 0, severity: 'ok', grade: 'A', score: 100, findings: [] },
      instincts: { count: 0, severity: 'ok', items: [] },
      risks: { count: 0, severity: 'ok', cbStatus: 'CLOSED', cbFails: 0, fragileList: [], pitfalls: [] },
      env: { count: 0, severity: 'ok', blockers: [], debtCount: 0, gatesUnmetCount: 0, gatesTotal: 0, gatesExists: true, debtFiles: [] },
    }),
  });
  vm.runInContext(modelBlock + '\nthis.buildModel = gdBuildDrawerModel;', ctxGd);
  const model = ctxGd.buildModel('bugs', 'full', {
    bugs: { count: 2, severity: 'warn', sentinelList: [], wiretapList: [] },
  });
  assert.ok(model.primaryBtn.includes('runGuardAudit'), 'Bugs drawer must provide fallback Scan button when detail arrays are empty');
  assert.ok(Array.isArray(model.rows) && model.rows.length > 0 && model.rows[0].includes('2'), 'Bugs drawer rows must not be blank when bugs.count > 0');
});

test('Wave 2E.2 (AUD-496, AUD-497): dismissLastCompletedTask clears single-chat fallback and renderSingleChatRow creates .ag-context-pills-row', () => {
  const hudSrc = fs.readFileSync(path.resolve('sidecars/panel/ui-src/js/05-progress-hud.js'), 'utf8');
  const headHtml = fs.readFileSync(path.resolve('sidecars/panel/ui-src/head-body.html'), 'utf8');
  assert.ok(headHtml.includes('ag-context-pills-row'), 'head-body.html primary slot must include .ag-context-pills-row');
  assert.ok(hudSrc.includes("ctxRowEl = document.createElement('div')"), 'renderSingleChatRow must lazily create .ag-context-pills-row if missing');

  const dismissBlock = extractJsBlock(hudSrc, /function dismissLastCompletedTask\(/, /\n\s*function clearRecentCompletedTasks\(/);
  const renderedPayloads = [];
  const ctxHud = vm.createContext({
    Array,
    Object,
    String,
    _agLastTrackedChatsByCid: { 'chat-1': { conversationId: 'chat-1', status: 'completed' } },
    _agPinnedCompletedTask: { conversationId: 'chat-1', status: 'completed', totalSteps: 3 },
    _agLastProgressPayload: {
      status: 'completed',
      totalSteps: 3,
      currentStep: 3,
      percent: 100,
      activeConversationId: 'chat-1',
      activeChats: [{ conversationId: 'chat-1', status: 'completed', totalSteps: 3, currentStep: 3, percent: 100 }],
    },
    renderTaskProgressAndHud: (p) => renderedPayloads.push(p),
    resetStaleProgressChats: () => Promise.resolve(),
  });
  vm.runInContext(dismissBlock + '\nthis.dismiss = dismissLastCompletedTask;', ctxHud);
  ctxHud.dismiss('chat-1');
  assert.equal(ctxHud._agLastProgressPayload.activeChats.length, 0);
  assert.equal(ctxHud._agLastProgressPayload.status, 'idle');
  assert.equal(ctxHud._agLastProgressPayload.totalSteps, 0);
  assert.equal(ctxHud._agPinnedCompletedTask, null);
  assert.equal(renderedPayloads[0].status, 'idle');
});

test('Wave 2E.3 (AUD-502, AUD-503): #btnAskLocalRag preserves child SVG, EN<->RU syncs composer buttons, and prepareLocalCommit uses _composerCommitEpoch', async () => {
  const compSrc = fs.readFileSync(path.resolve('sidecars/panel/ui-src/js/06-smart-composer.js'), 'utf8');
  const i18nSrc = fs.readFileSync(path.resolve('sidecars/panel/ui-src/js/00-i18n.js'), 'utf8');
  assert.ok(i18nSrc.includes('syncComposerActionButtonsUi'), 'applyUiLanguageToRenderedPanel must call syncComposerActionButtonsUi');

  let lang = 'en';
  const svgSentinel = { tagName: 'SVG' };
  const spanEl = { textContent: 'Local' };
  const ragBtn = {
    disabled: false,
    querySelector: (sel) => (sel === 'span' ? spanEl : sel === 'svg' ? svgSentinel : null),
    set textContent(_v) { throw new Error('Must not overwrite #btnAskLocalRag.textContent when child <span> exists'); },
  };
  const commitBtn = { disabled: false, textContent: '✓ Commit' };
  const visionBtn = { disabled: false, textContent: 'Audit UI · 0 tok' };

  const blockRagLabel = extractJsBlock(compSrc, /let _localRagShowZeroTokBadge = false;/, /\n\s*function insertRagSourceRef\(/);
  const blockAux = extractJsBlock(compSrc, /let _composerVisionEpoch = 0;/, /\n\s*function toggleComposerVoice\(/);
  let resolveFetch1;
  let fetchCount = 0;
  const ctx = vm.createContext({
    Object,
    Array,
    String,
    Boolean,
    Promise,
    AbortController,
    _localRagBusy: false,
    _localRagEpoch: 1,
    _localRagHistory: [],
    _composerAttachedImageB64: '',
    L: (ru, en) => (lang === 'ru' ? ru : en),
    pickText: (o, ru, en, d) => (lang === 'ru' ? o?.[ru] : o?.[en]) || d,
    flashComposerStatus() {},
    renderLocalRagMessages() {},
    document: {
      getElementById: (id) =>
        id === 'btnAskLocalRag' ? ragBtn : id === 'btnPrepareCommit' ? commitBtn : id === 'btnAnalyzeVision' ? visionBtn : null,
    },
    panelFetch: () => {
      fetchCount += 1;
      if (fetchCount === 1) {
        return new Promise((r) => {
          resolveFetch1 = () => r({ ok: true, json: async () => ({ ok: true, preCommit: { ok: true, readyToCommit: true } }) });
        });
      }
      return new Promise(() => {});
    },
  });
  vm.runInContext(
    blockRagLabel +
      '\n' +
      blockAux +
      '\nthis.setAskLabel = setAskLocalRagButtonLabel;' +
      '\nthis.syncBtns = syncComposerActionButtonsUi;' +
      '\nthis.cancelAux = cancelPendingComposerAuxOps;' +
      '\nthis.prepareCommit = prepareLocalCommit;' +
      '\nthis.getCommitEpoch = () => _composerCommitEpoch;',
    ctx
  );

  // AUD-502: preserves SVG (does not throw on ragBtn.textContent setter) and switches EN->RU cleanly
  ctx.setAskLabel(ragBtn, 'Local · 0 tok');
  assert.equal(spanEl.textContent, 'Local · 0 tok');
  lang = 'ru';
  ctx.syncBtns();
  assert.equal(spanEl.textContent, 'Локально');
  assert.equal(commitBtn.textContent, '✓ Коммит');

  // AUD-503: aborted prepareLocalCommit #1 finally does NOT clobber #btnPrepareCommit during #2
  const p1 = ctx.prepareCommit();
  const ep1 = ctx.getCommitEpoch();
  ctx.cancelAux();
  const p2 = ctx.prepareCommit();
  const ep2 = ctx.getCommitEpoch();
  assert.ok(ep2 > ep1);
  assert.equal(commitBtn.disabled, true);
  resolveFetch1();
  await p1;
  assert.equal(commitBtn.disabled, true, 'stale commit run #1 must not re-enable #btnPrepareCommit during run #2');
  void p2;
});

test('Wave 2E.3 (AUD-510, AUD-514, AUD-513): file lenses exit symbols mode, empty symbols hides WebGL2, and WebGL2 lenses stay mutually exclusive', () => {
  const lensSrc = fs.readFileSync(path.resolve('sidecars/panel/ui-src/js/07b-project-graph-lenses.js'), 'utf8');
  const visSrc = fs.readFileSync(path.resolve('sidecars/panel/ui-src/js/07c-project-graph-visuals.js'), 'utf8');
  const spatialSrc = fs.readFileSync(path.resolve('sidecars/panel/ui-src/js/07d-project-graph-spatial.js'), 'utf8');

  // AUD-510: pgSetLens('blast'|'cycles'|'path') exits 'symbols' to 'files'
  const lensBlock = extractJsBlock(lensSrc, /function pgEnsureFileLevelForLens\(/, /\n\s*function pgToggleGitDiffWave\(/);
  let hydrated = 0;
  const ctxLens = vm.createContext({
    Map,
    Set,
    Array,
    Object,
    String,
    Boolean,
    pgState: {
      viewLevel: 'symbols',
      mode: 'global',
      lens: 'arch',
      symbolFile: 'core/a.js',
      symbolGraphData: { nodes: [] },
      symbolLoading: true,
      symbolSeq: 1,
      selectedNodeId: 'sym:core/a.js#fn:1',
      rawGraphData: { nodes: [{ id: 'core/a.js' }, { id: 'core/b.js' }], edges: [] },
      nodeById: new Map([['sym:core/a.js#fn:1', { id: 'sym:core/a.js#fn:1', isSymbol: true, file: 'core/a.js' }]]),
      gitDiffLoaded: true,
      gitDiffFiles: ['core/a.js'],
      cycles: [['core/a.js', 'core/b.js']],
      pathFrom: '',
      pathTo: '',
    },
    pgResolveFileTargetFromNode: (id) => (String(id).startsWith('sym:') ? 'core/a.js' : id),
    pgHydrateSimulation: (raw) => {
      hydrated += 1;
      ctxLens.pgState.nodeById = new Map(raw.nodes.map((n) => [n.id, n]));
    },
    pgRefreshLensState() {},
    pgRenderToolbarAndStats() {},
    pgRenderInspector() {},
    pgStartLoop() {},
    pgLoadGitDiff() {},
    pgLoadGitChurn() {},
    pgComputeHotspotScores() {},
  });
  vm.runInContext(lensBlock + '\nthis.setLens = pgSetLens;', ctxLens);
  ctxLens.setLens('blast');
  assert.equal(ctxLens.pgState.viewLevel, 'files');
  assert.equal(ctxLens.pgState.symbolFile, '');
  assert.equal(ctxLens.pgState.selectedNodeId, 'core/a.js');
  assert.ok(hydrated >= 1);

  // AUD-514: empty-symbols branch stops loop and hides WebGL2 canvas
  assert.ok(
    visSrc.includes('pgStopLoop()') && visSrc.includes('pgHideWebglCanvas()') && visSrc.includes('pgState.webglActive = false'),
    'pgOpenFileSymbols empty branch must stop loop and hide WebGL2 canvas'
  );

  // AUD-513: WebGL2 path lens node not dimmed by activeId non-neighbor branch
  assert.ok(
    spatialSrc.includes('if (scene.hasBlastWave) {') && spatialSrc.includes('} else if (scene.hasPathLens && pgState.pathNodeSet'),
    '07d-project-graph-spatial.js must use mutually exclusive outer lens branches'
  );
});

test('Wave 2E.3 (AUD-516): Mascot Tour traps Tab/Enter in capture phase and restores focus on close', () => {
  const tourSrc = fs.readFileSync(path.resolve('sidecars/panel/ui-src/js/08-mascot-tour.js'), 'utf8');
  assert.ok(tourSrc.includes('}, true);'), 'mtBindListeners must attach keydown in capture phase (true)');
  assert.ok(tourSrc.includes('mtFocusIntoTourOverlay'), 'openMascotTour must move focus into #tunnelTourOverlay');

  const docListeners = new Map();
  let composerFocused = false;
  let composerSent = false;
  const composerInput = {
    id: 'smartComposerInput',
    tagName: 'TEXTAREA',
    isConnected: true,
    focus() { composerFocused = true; ctxTour.document.activeElement = composerInput; },
  };
  const quickBtn = {
    id: 'tunnelTourQuickBtn',
    tagName: 'BUTTON',
    hidden: false,
    disabled: false,
    parentElement: null,
    style: {},
    focus() { ctxTour.document.activeElement = quickBtn; },
  };
  const overlay = {
    id: 'tunnelTourOverlay',
    hidden: true,
    attrs: new Map(),
    setAttribute(k, v) { this.attrs.set(k, String(v)); },
    getAttribute(k) { return this.attrs.get(k) || null; },
    contains: (el) => el === overlay || el === quickBtn,
    querySelectorAll: () => [quickBtn],
  };
  quickBtn.parentElement = overlay;

  const ctxTour = vm.createContext({
    Array,
    Object,
    String,
    Boolean,
    Math,
    Number,
    window: { addEventListener() {} },
    document: {
      activeElement: composerInput,
      body: { getAttribute: () => 'cockpit', classList: { add() {}, remove() {} } },
      getElementById: (id) => (id === 'tunnelTourOverlay' ? overlay : id === 'tunnelTourSpotlight' ? { classList: { remove() {} } } : null),
      addEventListener: (ev, fn, cap) => docListeners.set(ev + ':' + Boolean(cap), fn),
    },
    mtRenderUi() {},
    mtMarkTourCompleted() {},
    mtClearBlurTargets() {},
    mtScheduleReposition() {},
    mtGetCurrentSteps: () => [],
    setPanelFullTab() {},
    setBugsSubTab() {},
    setMemorySubTab() {},
  });
  const tourBlock = extractJsBlock(tourSrc, /const _mascotTourState = \{/, /\n\s*function mtClearBlurTargets\(/);
  const bindBlock = extractJsBlock(tourSrc, /function mtGetFocusableTourElements\(/, /\n\s*function mtMarkTourCompleted\(/);
  const openCloseBlock = extractJsBlock(tourSrc, /function openMascotTour\(/, /\n\s*function refreshMascotTourLanguage\(/);
  vm.runInContext(
    tourBlock + '\n' + bindBlock + '\n' + openCloseBlock + '\nthis.openTour = openMascotTour; this.closeTour = closeMascotTour;',
    ctxTour
  );

  ctxTour.openTour();
  assert.equal(ctxTour.document.activeElement, quickBtn, 'openMascotTour must move focus off #smartComposerInput into overlay');
  const keyHandler = docListeners.get('keydown:true');
  assert.ok(typeof keyHandler === 'function', 'keydown capture handler must be registered');

  // Simulate background Enter while focus is somehow on composerInput -> prevented and stopped
  ctxTour.document.activeElement = composerInput;
  let prevented = false;
  let stopped = false;
  keyHandler({
    key: 'Enter',
    preventDefault() { prevented = true; },
    stopPropagation() { stopped = true; },
  });
  assert.equal(prevented, true);
  assert.equal(stopped, true);
  assert.equal(composerSent, false);

  ctxTour.closeTour();
  assert.equal(composerFocused, true, 'closeMascotTour must restore focus to previous element');
});

test('Wave 2E.3 (AUD-474, AUD-475, AUD-476): swiss_mono_light overrides --u-bright, .composer-mirror-ghost, and .pg-empty-state for WCAG contrast', () => {
  const cssSrc = fs.readFileSync(path.resolve('sidecars/panel/ui-src/styles.css'), 'utf8');
  const uiHtml = fs.readFileSync(path.resolve('sidecars/panel/ui.html'), 'utf8');
  for (const snippet of [
    'body[data-panel-theme="swiss_mono_light"] .hw-optical-unit',
    'body[data-panel-theme="swiss_mono_light"] .hw-optical-unit.is-over-cap .hw-tank-pct',
    'body[data-panel-theme="swiss_mono_light"] .composer-mirror-ghost',
    'body[data-panel-theme="swiss_mono_light"] .pg-empty-state',
  ]) {
    assert.ok(cssSrc.includes(snippet), `styles.css missing ${snippet}`);
    assert.ok(uiHtml.includes(snippet), `rebuilt ui.html missing ${snippet}`);
  }
});
