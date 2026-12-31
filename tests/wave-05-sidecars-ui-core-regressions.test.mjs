import './helpers/router-test-env.mjs';
import { readPanelProjectGraphJsBundle, readPanelTelemetryJsBundle } from './helpers/source-bundle.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');

function readUiJs(filename) {
  if (filename === '02-telemetry-cards.js') return readPanelTelemetryJsBundle(ROOT_DIR);
  if (filename === '07-project-graph.js') return readPanelProjectGraphJsBundle(ROOT_DIR);
  return fs.readFileSync(path.join(ROOT_DIR, 'sidecars', 'panel', 'ui-src', 'js', filename), 'utf8');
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
    if (inLineComment) {
      if (ch === '\n') inLineComment = false;
      continue;
    }
    if (inBlockComment) {
      if (ch === '*' && next === '/') {
        inBlockComment = false;
        i++;
      }
      continue;
    }
    if (inSingle) {
      if (ch === '\\') { i++; continue; }
      if (ch === "'") inSingle = false;
      continue;
    }
    if (inDouble) {
      if (ch === '\\') { i++; continue; }
      if (ch === '"') inDouble = false;
      continue;
    }
    if (inTemplate) {
      if (ch === '\\') { i++; continue; }
      if (ch === '`') inTemplate = false;
      continue;
    }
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

function createDeferred() {
  let resolve;
  let reject;
  const promise = new Promise((res, rej) => {
    resolve = res;
    reject = rej;
  });
  return { promise, resolve, reject };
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
  const el = {
    tagName: String(tagName).toUpperCase(),
    id,
    value: '',
    textContent: '',
    get innerHTML() { return _innerHTML; },
    set innerHTML(v) {
      _innerHTML = String(v ?? '');
      if (_innerHTML === '') children.length = 0;
    },
    disabled: false,
    hidden: false,
    title: '',
    className: '',
    dataset: {},
    style: {
      display: '',
      width: '',
      color: '',
      setProperty(k, v) { this[k] = v; },
    },
    classList: makeClassList(),
    parentNode: null,
    children,
    setAttribute(k, v) { attrs.set(k, String(v)); },
    getAttribute(k) { return attrs.has(k) ? attrs.get(k) : null; },
    removeAttribute(k) { attrs.delete(k); },
    appendChild(child) {
      child.parentNode = el;
      children.push(child);
      return child;
    },
    removeChild(child) {
      const idx = children.indexOf(child);
      if (idx !== -1) children.splice(idx, 1);
      child.parentNode = null;
      return child;
    },
    click() {},
  };
  return el;
}

// =========================================================================
// AUD-1005: ensureExchangedSidecarToken() retries after transient network error
// =========================================================================
test('AUD-1005: ensureExchangedSidecarToken retries after transient network failure but memoizes server responses', async () => {
  const src = readUiJs('01-workspace-wizard.js');
  const fnEnsure = extractFn(src, 'function ensureExchangedSidecarToken()');
  const fnPanelFetch = extractFn(src, 'async function panelFetch(url, options)');

  const calls = [];
  let attempt = 0;
  const nativeFetch = async (url, opts) => {
    calls.push({ url, opts });
    if (url === '/api/project-graph/exchange-auth') {
      attempt += 1;
      if (attempt === 1) {
        throw new Error('ECONNREFUSED transient');
      }
      return {
        ok: true,
        async json() {
          return { ok: true, token: 'exchanged-tok-123' };
        },
      };
    }
    return { ok: true, async json() { return { ok: true }; } };
  };

  const persisted = [];
  const ctx = vm.createContext({
    URLSearchParams,
    PANEL_AUTH_HEADER: 'panel-v1',
    _exchangedSidecarToken: '',
    _initialAuthCode: 'one-time-code-xyz',
    _initialQueryToken: '',
    _authCodeExchangePromise: null,
    _cachedSidecarOpenWorkspaces: [],
    window: { location: { search: '' }, sidecar: null },
    nativeFetch,
    persistSessionSidecarToken(tok) { persisted.push(tok); },
    getEffectiveSidecarToken() { return ctx._exchangedSidecarToken; },
    getEffectivePanelRootParam() { return ''; },
  });
  vm.runInContext(`${fnEnsure}\n${fnPanelFetch}`, ctx);

  // 1. Eager attempt fails with transient transport error -> returns '' and resets cache
  const firstTok = await ctx.ensureExchangedSidecarToken();
  assert.equal(firstTok, '');
  assert.equal(ctx._authCodeExchangePromise, null, 'Transient network error must clear _authCodeExchangePromise');

  // 2. Subsequent panelFetch() retries exchange and sends X-Sidecar-Token
  await ctx.panelFetch('/api/telemetry', { method: 'GET' });
  assert.equal(attempt, 2, 'Second call must retry /api/project-graph/exchange-auth');
  assert.equal(ctx._exchangedSidecarToken, 'exchanged-tok-123');
  assert.deepEqual(persisted, ['exchanged-tok-123']);
  const telemetryCall = calls.find((c) => c.url === '/api/telemetry');
  assert.ok(telemetryCall);
  assert.equal(telemetryCall.opts.headers['X-Sidecar-Token'], 'exchanged-tok-123');

  // 3. Server response (e.g. 403 rejection) stays memoized without retry spam
  let rejectAttempts = 0;
  const ctx2 = vm.createContext({
    PANEL_AUTH_HEADER: 'panel-v1',
    _exchangedSidecarToken: '',
    _initialAuthCode: 'consumed-code',
    _authCodeExchangePromise: null,
    nativeFetch: async () => {
      rejectAttempts += 1;
      return { ok: false, status: 403, async json() { return { ok: false }; } };
    },
    persistSessionSidecarToken() {},
  });
  vm.runInContext(fnEnsure, ctx2);
  assert.equal(await ctx2.ensureExchangedSidecarToken(), '');
  assert.equal(await ctx2.ensureExchangedSidecarToken(), '');
  assert.equal(rejectAttempts, 1, 'HTTP 403 response consumed/rejected the code and must remain memoized');
});

// =========================================================================
// AUD-1006: panelFetch() sends longest fitting openWorkspaces prefix under 1800 chars
// =========================================================================
test('AUD-1006: panelFetch sends longest fitting openWorkspaces prefix instead of dropping all over 1800 chars', async () => {
  const src = readUiJs('01-workspace-wizard.js');
  const fnPanelFetch = extractFn(src, 'async function panelFetch(url, options)');

  const fetchedUrls = [];
  const longWorkspaces = Array.from({ length: 8 }, (_, idx) => (
    `file:///C:/Users/%D0%9F%D0%BE%D0%BB%D1%8C%D0%B7%D0%BE%D0%B2%D0%B0%D1%82%D0%B5%D0%BB%D1%8C/Рабочий стол/Проект ${idx + 1}/подпапка-разработки`
  ));

  const ctx = vm.createContext({
    PANEL_AUTH_HEADER: 'panel-v1',
    _exchangedSidecarToken: 'tok',
    _initialAuthCode: '',
    _cachedSidecarOpenWorkspaces: longWorkspaces,
    window: { sidecar: null },
    nativeFetch: async (url) => {
      fetchedUrls.push(url);
      return { ok: true, async json() { return {}; } };
    },
    ensureExchangedSidecarToken: async () => 'tok',
    getEffectiveSidecarToken: () => 'tok',
    getEffectivePanelRootParam: () => '',
  });
  vm.runInContext(fnPanelFetch, ctx);

  const fullEncoded = encodeURIComponent(longWorkspaces.join('|'));
  assert.ok('/api/telemetry'.length + '?openWorkspaces='.length + fullEncoded.length >= 1800);

  await ctx.panelFetch('/api/telemetry', { method: 'GET' });
  assert.equal(fetchedUrls.length, 1);
  const sentUrl = fetchedUrls[0];
  assert.ok(sentUrl.includes('openWorkspaces='), 'Must transmit fitting openWorkspaces prefix rather than omitting it');
  assert.ok(sentUrl.length < 1800, `URL must stay under 1800 chars, got ${sentUrl.length}`);

  const parsed = new URL('http://127.0.0.1' + sentUrl);
  const decodedList = (parsed.searchParams.get('openWorkspaces') || '').split('|').filter(Boolean);
  assert.ok(decodedList.length >= 1 && decodedList.length < longWorkspaces.length, `Expected partial prefix, got ${decodedList.length}`);
  assert.deepEqual(decodedList, longWorkspaces.slice(0, decodedList.length), 'Must preserve exact prefix order');

  const withNext = '/api/telemetry?openWorkspaces=' + encodeURIComponent(longWorkspaces.slice(0, decodedList.length + 1).join('|'));
  assert.ok(withNext.length >= 1800, 'Prefix must be maximal under 1800 char cap');

  // Edge case: even single workspace > 1800 chars omits openWorkspaces cleanly
  ctx._cachedSidecarOpenWorkspaces = ['file:///C:/' + 'Я'.repeat(400)];
  await ctx.panelFetch('/api/telemetry', { method: 'GET' });
  assert.equal(fetchedUrls[1], '/api/telemetry');
});

// =========================================================================
// AUD-1013: flushPendingStateUpdates preserves full non-fast payload in lastPayloadCache
// =========================================================================
test('AUD-1013: flushPendingStateUpdates caches full non-fast /api/update payload before trailing fast patch', async () => {
  const src = readUiJs('02-telemetry-cards.js');
  const fnClone = extractFn(src, 'function cloneRollbackSnap(st)');
  const fnMerge = extractFn(src, 'function mergeStatePatches(target, src)');
  const fnIsLayout = extractFn(src, 'function isUiLayoutOnlyPatch(patch)');
  const fnFlush = extractFn(src, 'async function flushPendingStateUpdates()');

  const d1 = createDeferred();
  const d2 = createDeferred();
  let callIdx = 0;
  const rendered = [];

  const ctx = vm.createContext({
    _pendingUpdatePatch: { skillModes: { alpha: 'off' } },
    _updateFlushInFlight: false,
    _updateBatchWaiters: [],
    _batchRollbackSnap: null,
    currentState: { skillModes: { alpha: 'on' }, showBadge: false },
    lastPayloadCache: {
      state: { skillModes: { alpha: 'on' }, showBadge: false },
      skills: [{ id: 'alpha', enabled: true }],
      telemetry: { version: 1 },
      gpu: { vramMb: 16384 },
    },
    L: (_ru, en) => en,
    console: { error() {} },
    invalidateInFlightTelemetryPoll() {},
    normalizePanelFullTab: (t) => t,
    flashStatus() {},
    renderPayload(p) { rendered.push(p); },
    panelFetch: async () => {
      callIdx += 1;
      if (callIdx === 1) return d1.promise;
      return d2.promise;
    },
  });
  vm.runInContext(`${fnClone}\n${fnMerge}\n${fnIsLayout}\n${fnFlush}`, ctx);

  const flushPromise = ctx.flushPendingStateUpdates();
  // Queue trailing fast update while non-fast Request 1 is still in flight
  ctx._pendingUpdatePatch = { showBadge: true };

  d1.resolve({
    ok: true,
    async json() {
      return {
        ok: true,
        state: { skillModes: { alpha: 'off' }, showBadge: false },
        skills: [{ id: 'alpha', enabled: false }],
        telemetry: { version: 2 },
        sentinel: { issues: 0 },
      };
    },
  });

  d2.resolve({
    ok: true,
    async json() {
      return {
        ok: true,
        fast: true,
        state: { skillModes: { alpha: 'off' }, showBadge: true },
      };
    },
  });

  await flushPromise;

  assert.equal(rendered.length, 1, 'Only final converged payload should render');
  assert.deepEqual(rendered[0].skills, [{ id: 'alpha', enabled: false }], 'Must keep fresh skills from Request 1');
  assert.deepEqual(rendered[0].telemetry, { version: 2 }, 'Must keep fresh telemetry from Request 1');
  assert.deepEqual(rendered[0].sentinel, { issues: 0 }, 'Must keep fresh sentinel from Request 1');
  assert.deepEqual(rendered[0].gpu, { vramMb: 16384 }, 'Must preserve previously cached deferred GPU section');
  assert.equal(rendered[0].state.showBadge, true);
  assert.deepEqual(ctx.lastPayloadCache.skills, [{ id: 'alpha', enabled: false }]);
});

// =========================================================================
// AUD-1012: Workspace-scoped async mutation handlers abort stale post-await writes
// =========================================================================
test('AUD-1012: all 9 workspace-scoped async mutation handlers guard post-await mutations with wsEpoch', async () => {
  const src = readUiJs('02-telemetry-cards.js');
  const fns = [
    'function getWsEpochSafe()',
    'async function showTurnDiff(turnId, wsRoot)',
    'async function worktreeAction(mode, id)',
    'async function clearVictoryRecipes()',
    'async function addFederatedPeer()',
    'async function removeFederatedPeer(peerPath)',
    'async function promoteInstinct(instinctId)',
    'async function deleteInstinct(instinctId)',
    'async function applySetupDoctorItem(kind)',
    'async function initGatesMd()',
  ].map((sig) => extractFn(src, sig)).join('\n');

  let wsEpoch = 1;
  const peerInp = makeMockEl('input', 'federatedPeerInput');
  peerInp.value = 'C:\\peer-a';
  const sideEffects = [];
  const pendingTimers = [];
  let fetchHandler = null;

  const ctx = vm.createContext({
    Set,
    Object,
    Array,
    window: { __instinctsIncludePromoted: false, matchMedia: () => ({ matches: false }) },
    document: { getElementById: (id) => (id === 'federatedPeerInput' ? peerInp : null) },
    getPanelWorkspaceEpoch: () => wsEpoch,
    _activeTurnDiffPreview: { from: 'proj-b' },
    _setupDoctorAutoCloseTimer: 0,
    lastPayloadCache: { victoryRecipes: ['b-recipe'], federatedPeers: ['b-peer'], knowledgeStats: { n: 9 } },
    L: (_ru, en) => en,
    pickText: (o, a, b, fb) => (o && (o[b] || o[a])) || fb || '',
    panelFetch: (url, opts) => fetchHandler(url, opts),
    renderCheckpoints: () => sideEffects.push('renderCheckpoints'),
    renderShadowWorktrees: (w) => sideEffects.push(['renderShadowWorktrees', w]),
    renderKnowledgeHub: (...args) => sideEffects.push(['renderKnowledgeHub', args]),
    renderProjectInstinctsList: (items) => sideEffects.push(['renderProjectInstinctsList', items]),
    renderSetupDoctorReport: (rec) => sideEffects.push(['renderSetupDoctorReport', rec]),
    renderGatesStatusData: (d) => sideEffects.push(['renderGatesStatusData', d]),
    loadProjectInstincts: async () => sideEffects.push('loadProjectInstincts'),
    refreshAll: async () => sideEffects.push('refreshAll'),
    refreshGatesStatus: async () => sideEffects.push('refreshGatesStatus'),
    closeSetupDoctor: () => sideEffects.push('closeSetupDoctor'),
    flashStatus: (msg) => sideEffects.push(['flashStatus', msg]),
    setTimeout: (fn, ms) => { pendingTimers.push({ fn, ms }); return pendingTimers.length; },
    clearTimeout: () => {},
  });
  vm.runInContext(fns, ctx);

  async function assertAbortsOnSwitch(invoker, responsePayload) {
    sideEffects.length = 0;
    const d = createDeferred();
    fetchHandler = () => d.promise;
    const p = invoker();
    wsEpoch += 1;
    d.resolve({ ok: true, async json() { return responsePayload; } });
    await p;
  }

  await assertAbortsOnSwitch(() => ctx.showTurnDiff('t1'), { ok: true, totalAdded: 5, files: ['a.js'] });
  assert.deepEqual(ctx._activeTurnDiffPreview, { from: 'proj-b' });
  assert.equal(sideEffects.length, 0);

  await assertAbortsOnSwitch(() => ctx.worktreeAction('promote', 'wt-1'), { ok: true, worktrees: [{ id: 'a' }] });
  assert.equal(sideEffects.filter((e) => !Array.isArray(e) || e[0] !== 'flashStatus' || !String(e[1]).includes('Applying')).length, 0);

  await assertAbortsOnSwitch(() => ctx.clearVictoryRecipes(), { ok: true, recipes: [], stats: { n: 0 } });
  assert.deepEqual(ctx.lastPayloadCache.victoryRecipes, ['b-recipe']);
  assert.equal(sideEffects.length, 0);

  peerInp.value = 'C:\\peer-a';
  await assertAbortsOnSwitch(() => ctx.addFederatedPeer(), { ok: true, peers: ['a-peer'], stats: { n: 1 } });
  assert.deepEqual(ctx.lastPayloadCache.federatedPeers, ['b-peer']);
  assert.equal(peerInp.value, 'C:\\peer-a');
  assert.equal(sideEffects.length, 0);

  await assertAbortsOnSwitch(() => ctx.removeFederatedPeer('C:\\peer-a'), { ok: true, peers: [], stats: { n: 0 } });
  assert.deepEqual(ctx.lastPayloadCache.federatedPeers, ['b-peer']);
  assert.equal(sideEffects.length, 0);

  await assertAbortsOnSwitch(() => ctx.promoteInstinct('inst-1'), { ok: true, items: [{ id: 'a' }], stats: { n: 1 }, skillSlug: 's' });
  assert.equal(sideEffects.length, 0);

  await assertAbortsOnSwitch(() => ctx.deleteInstinct('inst-1'), { ok: true, items: [], stats: { n: 0 } });
  assert.equal(sideEffects.length, 0);

  await assertAbortsOnSwitch(() => ctx.applySetupDoctorItem('gates_md'), { ok: true, recommendation: { projectHygieneSuggestions: [] } });
  assert.equal(sideEffects.filter((e) => !Array.isArray(e) || e[0] !== 'flashStatus' || !String(e[1]).includes('Applying Setup Doctor')).length, 0);
  assert.equal(pendingTimers.length, 0, 'Stale applySetupDoctorItem must not schedule auto-close timer');

  await assertAbortsOnSwitch(() => ctx.initGatesMd(), { ok: true, metCount: 1, total: 1 });
  assert.equal(sideEffects.length, 0);

  // Verify applySetupDoctorItem auto-close timer callback guards epoch during 240ms delay
  sideEffects.length = 0;
  pendingTimers.length = 0;
  fetchHandler = async () => ({ ok: true, async json() { return { ok: true, recommendation: { projectHygieneSuggestions: [] } }; } });
  await ctx.applySetupDoctorItem('agentignore');
  assert.equal(pendingTimers.length, 1);
  wsEpoch += 1;
  pendingTimers[0].fn();
  assert.ok(!sideEffects.includes('closeSetupDoctor'), 'Auto-close timer callback must abort if workspace changed during 240ms delay');
});

// =========================================================================
// AUD-1019: dismissGpuPullError() and dismissOllamaInstallStatus() update lastPayloadCache.gpu
// =========================================================================
test('AUD-1019: dismissGpuPullError and dismissOllamaInstallStatus update lastPayloadCache.gpu to prevent resurrection', async () => {
  const src = readUiJs('03-hardware-gpu.js');
  const fnDismissPull = extractFn(src, 'async function dismissGpuPullError()');
  const fnDismissInst = extractFn(src, 'async function dismissOllamaInstallStatus()');
  const fnRenderPull = extractFn(src, 'function renderGpuCascadePullStatus(pullStatus, gpu, s)');
  const fnRenderInst = extractFn(src, 'function renderGpuOllamaInstallStatus(installStatus, gpu, s)');

  const pullBox = makeMockEl('div', 'gpuCascadePullBox');
  const instBox = makeMockEl('div', 'gpuOllamaInstallBox');
  const els = new Map([
    ['gpuCascadePullBox', pullBox],
    ['gpuOllamaInstallBox', instBox],
  ]);

  let shouldFailFetch = false;
  const ctx = vm.createContext({
    Date,
    Number,
    Math,
    Array,
    Boolean,
    String,
    _lastClientPullError: { active: false, error: 'client err', dismissed: false },
    _gpuPullActiveUi: false,
    _gpuInstallActiveUi: false,
    currentState: { gpuEnabled: true },
    lastPayloadCache: {
      gpu: {
        ollama: { installed: true, running: true },
        pullStatus: { active: false, error: 'HTTP 500', dismissed: false, items: [{ name: 'gemma4:12b', status: 'error' }] },
        ollamaInstallStatus: { active: false, phase: 'error', error: 'install failed', dismissed: false },
      },
    },
    document: { getElementById: (id) => els.get(id) || null },
    L: (_ru, en) => en,
    pickText: (o, a, b, fb) => (o && (o[b] || o[a])) || fb || '',
    escapeHtml: (x) => String(x || ''),
    setHwTooltipTitle() {},
    formatGpuPullStatusText: () => '',
    refreshAll() {},
    setTimeout() {},
    panelFetch: async (_url, opts) => {
      if (shouldFailFetch) throw new Error('offline');
      const body = JSON.parse(opts.body);
      if (body.action === 'pull_dismiss_error') {
        return { ok: true, async json() { return { ok: true, pullStatus: { active: false, dismissed: true, error: '', items: [] } }; } };
      }
      return { ok: true, async json() { return { ok: true, installStatus: { active: false, phase: 'idle', dismissed: true } }; } };
    },
  });
  vm.runInContext(`${fnRenderPull}\n${fnDismissPull}\n${fnRenderInst}\n${fnDismissInst}`, ctx);

  await ctx.dismissGpuPullError();
  assert.equal(ctx.lastPayloadCache.gpu.pullStatus.dismissed, true);
  ctx.renderGpuCascadePullStatus(ctx.lastPayloadCache.gpu.pullStatus, ctx.lastPayloadCache.gpu, ctx.currentState);
  assert.equal(pullBox.style.display, 'none', 'Dismissed pull error must not resurrect on optimistic re-render');

  await ctx.dismissOllamaInstallStatus();
  assert.equal(ctx.lastPayloadCache.gpu.ollamaInstallStatus.dismissed, true);
  ctx.renderGpuOllamaInstallStatus(ctx.lastPayloadCache.gpu.ollamaInstallStatus, ctx.lastPayloadCache.gpu, ctx.currentState);
  assert.equal(instBox.style.display, 'none', 'Dismissed install error must not resurrect on optimistic re-render');

  // Verify catch branch also updates lastPayloadCache.gpu
  ctx.lastPayloadCache.gpu.pullStatus = { active: false, error: 'err2', dismissed: false, items: [] };
  ctx.lastPayloadCache.gpu.ollamaInstallStatus = { active: false, phase: 'error', error: 'err2', dismissed: false };
  shouldFailFetch = true;
  await ctx.dismissGpuPullError();
  await ctx.dismissOllamaInstallStatus();
  assert.equal(ctx.lastPayloadCache.gpu.pullStatus.dismissed, true);
  assert.equal(ctx.lastPayloadCache.gpu.ollamaInstallStatus.dismissed, true);
});

// =========================================================================
// AUD-1017: renderGpuOllamaInstallStatus() does not falsely show "not detected" before GPU loads
// =========================================================================
test('AUD-1017: renderGpuOllamaInstallStatus waits for confirmed ollama probe before showing not-detected prompt', () => {
  const src = readUiJs('03-hardware-gpu.js');
  const fnRenderInst = extractFn(src, 'function renderGpuOllamaInstallStatus(installStatus, gpu, s)');

  const box = makeMockEl('div', 'gpuOllamaInstallBox');
  const titleEl = makeMockEl('div', 'gpuOllamaInstallTitle');
  const els = new Map([
    ['gpuOllamaInstallBox', box],
    ['gpuOllamaInstallTitle', titleEl],
  ]);

  const ctx = vm.createContext({
    Date,
    Number,
    Math,
    Boolean,
    String,
    _gpuInstallActiveUi: false,
    currentState: { gpuEnabled: true },
    lastPayloadCache: null,
    document: { getElementById: (id) => els.get(id) || null },
    L: (_ru, en) => en,
    pickText: (o, a, b, fb) => (o && (o[b] || o[a])) || fb || '',
    refreshAll() {},
    setTimeout() {},
  });
  vm.runInContext(fnRenderInst, ctx);

  ctx.renderGpuOllamaInstallStatus(null, null, { gpuEnabled: true });
  assert.equal(box.style.display, 'none', 'Must NOT show Ollama not detected when gpu snapshot is null');

  ctx.renderGpuOllamaInstallStatus(null, {}, { gpuEnabled: true });
  assert.equal(box.style.display, 'none', 'Must NOT show Ollama not detected when gpu.ollama is absent');

  ctx.renderGpuOllamaInstallStatus(null, { ollama: { installed: false, running: false } }, { gpuEnabled: true });
  assert.equal(box.style.display, 'flex');
  assert.equal(titleEl.textContent, 'Ollama not detected');

  ctx.renderGpuOllamaInstallStatus(null, { ollama: { installed: true, running: false } }, { gpuEnabled: true });
  assert.equal(box.style.display, 'none');
});

// =========================================================================
// AUD-1018: syncGpuModelSelects() normalizes tagless/mixed-case installed models
// =========================================================================
test('AUD-1018: syncGpuModelSelects matches tagless and mixed-case installed models without not-downloaded duplicates', () => {
  const src = readUiJs('03-hardware-gpu.js');
  const fnSync = extractFn(src, 'function syncGpuModelSelects(s, cfg, oll, ollResolved, vramFit, modelCatalog)');

  const chatSel = makeMockEl('select', 'sel-gpuChatModel');
  const embedSel = makeMockEl('select', 'sel-gpuEmbedModel');
  const els = new Map([
    ['sel-gpuChatModel', chatSel],
    ['sel-gpuEmbedModel', embedSel],
  ]);

  const ctx = vm.createContext({
    Map,
    Set,
    Array,
    Number,
    String,
    _openCustomSelectId: '',
    lastPayloadCache: null,
    currentHardwareProfile: null,
    document: {
      activeElement: null,
      getElementById: (id) => els.get(id) || null,
      createElement: (tag) => makeMockEl(tag),
    },
    L: (_ru, en) => en,
    getUiLanguage: () => 'en',
    normPanelOllamaTag: (name) => {
      const clean = String(name || '').trim().toLowerCase();
      if (!clean) return '';
      return clean.includes(':') ? clean : `${clean}:latest`;
    },
    isOllamaEmbedModelName: (name) => /embed/i.test(String(name || '')),
    estimateClientModelVramMb: () => 2048,
    syncCustomSelectTrigger() {},
  });
  vm.runInContext(fnSync, ctx);

  ctx.syncGpuModelSelects(
    { gpuChatModel: 'Llama3', gpuEmbedModel: 'nomic-embed-text' },
    {},
    {
      running: true,
      downloadedModels: [
        { name: 'llama3:latest', sizeGb: 4.7 },
        { name: 'nomic-embed-text:latest', sizeGb: 0.3 },
      ],
    },
    { loadedModels: [] },
    { chatVramBudgetMb: 8192, capGb: 8 },
    { chatModels: [], embedModels: [] }
  );

  assert.equal(chatSel.children.length, 2, 'Must prepend Disabled and not duplicate tagless/mixed-case installed chat model');
  assert.equal(chatSel.children[0].value, 'disabled');
  assert.equal(chatSel.children[0].dataset.disabledOpt, '1');
  assert.equal(chatSel.children[1].value, 'llama3:latest');
  assert.equal(chatSel.children[1].dataset.missing, undefined);
  assert.equal(chatSel.value, 'llama3:latest', 'Must select canonical installed chat option');

  assert.equal(embedSel.children.length, 2, 'Must prepend Disabled and not duplicate tagless installed embed model');
  assert.equal(embedSel.children[0].value, 'disabled');
  assert.equal(embedSel.children[0].dataset.disabledOpt, '1');
  assert.equal(embedSel.children[1].value, 'nomic-embed-text:latest');
  assert.equal(embedSel.children[1].dataset.missing, undefined);
  assert.equal(embedSel.value, 'nomic-embed-text:latest', 'Must select canonical installed embed option');

  ctx.syncGpuModelSelects(
    { gpuChatModel: 'uninstalled-model:7b', gpuEmbedModel: 'nomic-embed-text' },
    {},
    {
      running: true,
      downloadedModels: [
        { name: 'llama3:latest', sizeGb: 4.7 },
        { name: 'nomic-embed-text:latest', sizeGb: 0.3 },
      ],
    },
    { loadedModels: [] },
    { chatVramBudgetMb: 8192, capGb: 8 },
    { chatModels: [], embedModels: [] }
  );
  assert.equal(chatSel.children.length, 3);
  assert.equal(chatSel.children[0].value, 'disabled');
  assert.equal(chatSel.children[1].value, 'uninstalled-model:7b');
  assert.equal(chatSel.children[1].dataset.missing, 'not downloaded');
  assert.equal(chatSel.value, 'uninstalled-model:7b');
});

// =========================================================================
// AUD-1023: "Checking GitHub for updates..." toast clears on apply/dismiss or stale seq
// =========================================================================
test('AUD-1023: checking update toast does not stick when applyPluginUpdateFromPanel or dismissPluginUpdateBanner runs mid-check', async () => {
  const src = readUiJs('04-sentinel-layout.js');
  const code = [
    'function clearPluginUpdateToastTimer()',
    'function renderPluginUpdateToast()',
    'function showPluginUpdateToast(state, autoHideMs)',
    'function hidePluginUpdateToast()',
    'async function checkPluginUpdate(opts)',
    'async function applyPluginUpdateFromPanel()',
    'async function dismissPluginUpdateBanner()',
  ].map((sig) => extractFn(src, sig)).join('\n');

  const toastEl = makeMockEl('div', 'pluginUpdateToast');
  const textEl = makeMockEl('span', 'pluginUpdateToastText');
  const closeBtn = makeMockEl('button', 'pluginUpdateToastCloseBtn');
  const hdrBtn = makeMockEl('button', 'checkPluginUpdateBtn');
  const els = new Map([
    ['pluginUpdateToast', toastEl],
    ['pluginUpdateToastText', textEl],
    ['pluginUpdateToastCloseBtn', closeBtn],
    ['checkPluginUpdateBtn', hdrBtn],
  ]);

  let checkDeferred = null;
  const ctx = vm.createContext({
    Number,
    Boolean,
    Array,
    Object,
    _latestPluginUpdateCheck: { latestVersion: '4.99.0', downloadUrl: 'https://example.invalid/r.zip' },
    _latestPluginUpdateStatus: null,
    _pluginUpdateCheckInFlight: false,
    _pluginUpdateToastState: null,
    _pluginUpdateToastTimer: null,
    _pluginUpdateOverlayDismissed: false,
    _pluginUpdateOpSeq: 0,
    _pluginUpdatePollFailCount: 0,
    document: { getElementById: (id) => els.get(id) || null },
    L: (_ru, en) => en,
    hidePanelStatusToast() {},
    flashStatus() {},
    setDismissedUpdateVersion() {},
    clearPluginUpdatePollTimer() {},
    schedulePluginUpdatePoll() {},
    renderPluginUpdateBanner() {},
    refreshAll: async () => {},
    setTimeout: () => 1,
    clearTimeout() {},
    panelFetch: (url) => {
      if (url.startsWith('/api/plugin/update-check')) return checkDeferred.promise;
      return Promise.resolve({ ok: true, async json() { return { ok: true, status: { active: false, phase: 'idle', dismissed: true } }; } });
    },
  });
  vm.runInContext(code, ctx);

  // Scenario 1: applyPluginUpdateFromPanel interrupts checkPluginUpdate
  checkDeferred = createDeferred();
  const pCheck1 = ctx.checkPluginUpdate({ force: true, silent: false });
  assert.equal(ctx._pluginUpdateToastState.kind, 'checking');
  assert.equal(toastEl.style.display, 'flex');
  assert.equal(closeBtn.style.display, 'none');

  await ctx.applyPluginUpdateFromPanel();
  assert.equal(ctx._pluginUpdateToastState, null, 'applyPluginUpdateFromPanel must clear checking toast immediately');
  assert.equal(toastEl.style.display, 'none');

  checkDeferred.resolve({ ok: true, async json() { return { ok: true, updateAvailable: false }; } });
  await pCheck1;
  assert.equal(ctx._pluginUpdateToastState, null);
  assert.equal(toastEl.style.display, 'none');

  // Scenario 2: dismissPluginUpdateBanner interrupts checkPluginUpdate
  checkDeferred = createDeferred();
  const pCheck2 = ctx.checkPluginUpdate({ force: true, silent: false });
  assert.equal(ctx._pluginUpdateToastState.kind, 'checking');
  await ctx.dismissPluginUpdateBanner();
  assert.equal(ctx._pluginUpdateToastState, null, 'dismissPluginUpdateBanner must clear checking toast immediately');
  assert.equal(toastEl.style.display, 'none');
  checkDeferred.reject(new Error('aborted'));
  await pCheck2;
  assert.equal(ctx._pluginUpdateToastState, null);

  // Scenario 3: external _pluginUpdateOpSeq bump clears stuck checking toast on stale-seq bailout
  checkDeferred = createDeferred();
  const pCheck3 = ctx.checkPluginUpdate({ force: true, silent: false });
  assert.equal(ctx._pluginUpdateToastState.kind, 'checking');
  ctx._pluginUpdateOpSeq += 1;
  checkDeferred.resolve({ ok: true, async json() { return { ok: true }; } });
  await pCheck3;
  assert.equal(ctx._pluginUpdateToastState, null, 'Stale-seq bailout in checkPluginUpdate must clear checking toast');
  assert.equal(toastEl.style.display, 'none');
});

// =========================================================================
// AUD-1025: exportDebugBundleDownload() defers Blob URL revoke & reports accurate fallback
// =========================================================================
test('AUD-1025: exportDebugBundleDownload defers revokeObjectURL, cleans up anchor in finally, and reports accurate fallback status', async () => {
  const src = readUiJs('04-sentinel-layout.js');
  const fnExport = extractFn(src, 'async function exportDebugBundleDownload()');

  function makeHarness({ clickThrows = false, clipboardResult = true } = {}) {
    const body = makeMockEl('body');
    const feedback = [];
    const flashes = [];
    const revoked = [];
    const timers = [];

    const ctx = vm.createContext({
      JSON,
      String,
      Boolean,
      Blob: function FakeBlob(parts, opts) { this.parts = parts; this.opts = opts; },
      URL: {
        createObjectURL: () => 'blob:mock-debug-url',
        revokeObjectURL: (u) => revoked.push(u),
      },
      document: {
        body,
        createElement: (tag) => {
          const el = makeMockEl(tag);
          el.click = () => {
            if (clickThrows) throw new Error('webview blocked download');
          };
          return el;
        },
      },
      L: (_ru, en) => en,
      formatPanelApiHttpError: () => 'err',
      setDebugActionFeedback: (m) => feedback.push(m),
      flashStatus: (m) => flashes.push(m),
      copyDiagnosticTextSafe: async () => clipboardResult,
      setTimeout: (fn, ms) => { timers.push({ fn, ms }); return timers.length; },
      panelFetch: async () => ({
        ok: true,
        async json() { return { ok: true, filename: 'the-tunnel-debug.json', bundle: { a: 1 } }; },
      }),
    });
    vm.runInContext(fnExport, ctx);
    return { ctx, body, feedback, flashes, revoked, timers };
  }

  // 1. Happy path: anchor removed, revokeObjectURL deferred (NOT synchronous)
  const h1 = makeHarness();
  await h1.ctx.exportDebugBundleDownload();
  assert.equal(h1.body.children.length, 0, 'Anchor must be removed from body');
  assert.equal(h1.revoked.length, 0, 'URL.revokeObjectURL must NOT be called synchronously after a.click()');
  assert.equal(h1.timers.length, 1);
  assert.equal(h1.timers[0].ms, 1000);
  h1.timers[0].fn();
  assert.deepEqual(h1.revoked, ['blob:mock-debug-url']);
  assert.equal(h1.feedback[0], 'Saved: the-tunnel-debug.json');

  // 2. Download click throws, clipboard succeeds -> anchor cleaned up, revoke scheduled, accurate clipboard feedback
  const h2 = makeHarness({ clickThrows: true, clipboardResult: true });
  await h2.ctx.exportDebugBundleDownload();
  assert.equal(h2.body.children.length, 0, 'Anchor must still be removed in finally when click throws');
  assert.equal(h2.timers.length, 1, 'Blob URL revocation must still be scheduled in finally');
  h2.timers[0].fn();
  assert.deepEqual(h2.revoked, ['blob:mock-debug-url']);
  assert.match(h2.feedback[0], /clipboard/i);
  assert.doesNotMatch(h2.feedback[0], /Saved:/i);

  // 3. Download click throws AND clipboard fails -> reports export failure, NOT false Saved success
  const h3 = makeHarness({ clickThrows: true, clipboardResult: false });
  await h3.ctx.exportDebugBundleDownload();
  assert.equal(h3.body.children.length, 0);
  assert.match(h3.feedback[0], /Failed to save or copy/i);
  assert.doesNotMatch(h3.feedback[0], /Saved:/i);
  assert.match(h3.flashes[0], /Failed to export/i);
});

// =========================================================================
// AUD-1024: clearDebugLogFromPanel() bumps _debugStatusSeq to invalidate stale status fetches
// =========================================================================
test('AUD-1024: clearDebugLogFromPanel increments _debugStatusSeq so in-flight status fetch cannot resurrect cleared entries', async () => {
  const src = readUiJs('04-sentinel-layout.js');
  const fnRefresh = extractFn(src, 'async function refreshDebugLogStatus(manual)');
  const fnClear = extractFn(src, 'async function clearDebugLogFromPanel()');

  let statusDeferred = null;
  let clearDeferred = null;

  const ctx = vm.createContext({
    Array,
    encodeURIComponent,
    _debugStatusSeq: 0,
    _debugLogFilter: 'all',
    _debugLastError: '',
    _debugLastStatus: null,
    _debugLastEntries: [{ message: 'old-entry' }],
    currentState: { debugLogMode: 'errors' },
    L: (_ru, en) => en,
    formatPanelApiHttpError: () => 'http err',
    setDebugActionFeedback() {},
    renderDebugLogModal() {},
    panelFetch: (url) => {
      if (url.startsWith('/api/debug/status')) return statusDeferred.promise;
      if (url === '/api/debug/clear') return clearDeferred.promise;
      throw new Error('unexpected url: ' + url);
    },
  });
  vm.runInContext(`${fnRefresh}\n${fnClear}`, ctx);

  // 1. Start GET /api/debug/status, then click Clear before GET resolves
  statusDeferred = createDeferred();
  clearDeferred = createDeferred();
  const pStatus = ctx.refreshDebugLogStatus(false);
  const pClear = ctx.clearDebugLogFromPanel();

  clearDeferred.resolve({
    ok: true,
    async json() { return { ok: true, status: { mode: 'errors', totalEntries: 0, errorCount: 0, fileSizeBytes: 0 } }; },
  });
  await pClear;
  assert.deepEqual(Array.from(ctx._debugLastEntries), []);

  statusDeferred.resolve({
    ok: true,
    async json() { return { ok: true, entries: [{ message: 'resurrected-stale-entry' }], totalEntries: 1 }; },
  });
  await pStatus;
  assert.deepEqual(Array.from(ctx._debugLastEntries), [], 'In-flight status fetch must NOT resurrect cleared log entries');

  // 2. Reverse race: Clear starts, newer status fetch completes, then stale Clear resolves -> must NOT wipe newer entries
  clearDeferred = createDeferred();
  statusDeferred = createDeferred();
  const pClear2 = ctx.clearDebugLogFromPanel();
  const pStatus2 = ctx.refreshDebugLogStatus(false);

  statusDeferred.resolve({
    ok: true,
    async json() { return { ok: true, entries: [{ message: 'fresh-after-clear' }], totalEntries: 1 }; },
  });
  await pStatus2;
  assert.deepEqual(Array.from(ctx._debugLastEntries), [{ message: 'fresh-after-clear' }]);

  clearDeferred.resolve({
    ok: true,
    async json() { return { ok: true, status: { mode: 'errors', totalEntries: 0 } }; },
  });
  await pClear2;
  assert.deepEqual(Array.from(ctx._debugLastEntries), [{ message: 'fresh-after-clear' }], 'Stale Clear response must NOT overwrite newer status fetch');
});
