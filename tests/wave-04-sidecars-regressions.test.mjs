import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { registerSuiteLifecycle } from './helpers/router-test-env.mjs';
import { buildPanelUi } from '../core/panel-ui-builder.mjs';

registerSuiteLifecycle(test);

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

function readRepo(relPath) {
  return fs.readFileSync(path.join(ROOT_DIR, relPath), 'utf8');
}

function extractBlock(src, startRx, endRx) {
  const startMatch = src.match(startRx);
  assert.ok(startMatch, `Start marker not found: ${startRx}`);
  const startIdx = startMatch.index;
  const rest = src.slice(startIdx);
  const endMatch = rest.match(endRx);
  assert.ok(endMatch, `End marker not found: ${endRx}`);
  return rest.slice(0, endMatch.index);
}

// =========================================================================
// AUD-1020: Dedicated _wiretapOpSeq & _sentinelBusyOpSeq release
// =========================================================================
test('AUD-1020: clearWiretapFaults during in-flight runSentinelNow/clearSentinelFindings neither deadlocks _sentinelActionBusy nor drops either UI update', async () => {
  const src = readRepo('sidecars/panel/ui-src/js/04-sentinel-layout.js');
  const head = extractBlock(src, /let _sentinelActionBusy = false;/, /\n\s*\/\/ Hybrid A\+B\+C UI motion helpers/);
  const resetBlock = extractBlock(src, /function resetSentinelTransientState\(\)/, /\n\s*function renderSentinelStatus\(/);
  const sentinelOps = extractBlock(src, /async function runSentinelNow\(\)/, /\n\s*function sendSentinelToComposer\(/);
  const wiretapClear = extractBlock(src, /async function clearWiretapFaults\(\)/, /\n\s*function dispatchPanelAction\(/);

  let wsEpoch = 1;
  let resolveSentinelFetch;
  let resolveWiretapFetch;
  const sentinelPending = new Promise((r) => { resolveSentinelFetch = r; });
  const wiretapPending = new Promise((r) => { resolveWiretapFetch = r; });

  const renderedSentinels = [];
  const renderedWiretaps = [];
  const flashed = [];

  const ctx = vm.createContext({
    Object,
    String,
    Boolean,
    Promise,
    Error,
    console: { error() {} },
    getWsEpochSafe: () => wsEpoch,
    invalidateInFlightTelemetryPoll() {},
    lastPayloadCache: { sentinel: { state: 'idle' }, wiretapFaults: [{ id: 'f1' }] },
    _lastGuardPulse: { bugs: { wiretapCount: 1 } },
    _latestWiretapFault: { id: 'f1', summary: 'boom' },
    currentState: {},
    renderSentinelStatus: (snap) => renderedSentinels.push(snap),
    renderWiretapAndQuota: (faults) => renderedWiretaps.push(faults),
    refreshGuardPulseSilent: async () => {},
    flashStatus: (msg) => flashed.push(msg),
    L: (_ru, en) => en,
    panelFetch: async (url) => {
      if (url === '/api/sentinel') {
        await sentinelPending;
        return {
          ok: true,
          json: async () => ({ ok: true, sentinel: { state: 'idle', findingsCount: 0, checked: true } }),
        };
      }
      if (url === '/api/wiretap/clear') {
        await wiretapPending;
        return {
          ok: true,
          json: async () => ({ ok: true }),
        };
      }
      throw new Error('Unexpected URL: ' + url);
    },
  });

  vm.runInContext(
    head + '\n' + resetBlock + '\n' + sentinelOps + '\n' + wiretapClear +
    '\nthis.runSentinelNow = runSentinelNow;' +
    '\nthis.clearSentinelFindings = clearSentinelFindings;' +
    '\nthis.clearWiretapFaults = clearWiretapFaults;' +
    '\nthis.resetSentinelTransientState = resetSentinelTransientState;' +
    '\nthis.isBusy = () => _sentinelActionBusy;',
    ctx
  );

  // Scenario A: runSentinelNow() in flight, user clicks clearWiretapFaults() before /api/sentinel resolves
  const pSentinel = ctx.runSentinelNow();
  assert.equal(ctx.isBusy(), true, 'Sentinel must be busy while scan is in flight');

  const pWiretap = ctx.clearWiretapFaults();
  resolveWiretapFetch();
  await pWiretap;

  assert.equal(ctx._latestWiretapFault, null, 'Wiretap fault must be cleared');
  assert.equal(renderedWiretaps.length, 1, 'Wiretap UI clear must render');

  resolveSentinelFetch();
  await pSentinel;

  assert.equal(ctx.isBusy(), false, '_sentinelActionBusy must NOT deadlock after interleaved clearWiretapFaults()');
  assert.equal(ctx.lastPayloadCache.sentinel.checked, true, 'Sentinel result must NOT be dropped by wiretap clear');
  assert.ok(flashed.some((m) => m.includes('Background Sentinel check complete')), 'Sentinel completion toast must fire');

  // Scenario B: Symmetrical — clearWiretapFaults() in flight, user starts clearSentinelFindings() before /api/wiretap/clear resolves
  let resolveWiretap2;
  const wiretapPending2 = new Promise((r) => { resolveWiretap2 = r; });
  let resolveClearSen;
  const clearSenPending = new Promise((r) => { resolveClearSen = r; });
  ctx._latestWiretapFault = { id: 'f2', summary: 'err2' };
  ctx.lastPayloadCache.wiretapFaults = [{ id: 'f2' }];
  ctx.panelFetch = async (url) => {
    if (url === '/api/wiretap/clear') {
      await wiretapPending2;
      return { ok: true, json: async () => ({ ok: true }) };
    }
    if (url === '/api/sentinel') {
      await clearSenPending;
      return { ok: true, json: async () => ({ ok: true, sentinel: { state: 'idle', cleared: true } }) };
    }
    throw new Error('Unexpected URL: ' + url);
  };

  const pW2 = ctx.clearWiretapFaults();
  const pClear = ctx.clearSentinelFindings();
  assert.equal(ctx.isBusy(), true);

  resolveClearSen();
  await pClear;
  assert.equal(ctx.isBusy(), false, 'clearSentinelFindings must release busy flag');
  assert.equal(ctx.lastPayloadCache.sentinel.cleared, true);

  const wiretapRendersBefore = renderedWiretaps.length;
  resolveWiretap2();
  await pW2;
  assert.equal(ctx._latestWiretapFault, null, 'Symmetrical clearWiretapFaults must still clear fault after Sentinel op');
  assert.equal(renderedWiretaps.length, wiretapRendersBefore + 1, 'Symmetrical clearWiretapFaults must NOT drop UI clear');

  // Scenario C: Workspace switch during in-flight clearWiretapFaults() drops stale wiretap clear
  let resolveWiretap3;
  const wiretapPending3 = new Promise((r) => { resolveWiretap3 = r; });
  ctx._latestWiretapFault = { id: 'ws2-fault' };
  ctx.panelFetch = async () => {
    await wiretapPending3;
    return { ok: true, json: async () => ({ ok: true }) };
  };
  const pW3 = ctx.clearWiretapFaults();
  wsEpoch = 2;
  ctx.resetSentinelTransientState();
  ctx._latestWiretapFault = { id: 'ws2-new-fault' };
  const wiretapRendersBeforeWs = renderedWiretaps.length;
  resolveWiretap3();
  await pW3;
  assert.deepEqual(ctx._latestWiretapFault, { id: 'ws2-new-fault' }, 'Stale ws1 clearWiretapFaults must not wipe ws2 fault');
  assert.equal(renderedWiretaps.length, wiretapRendersBeforeWs, 'Stale ws1 clearWiretapFaults must not render');

  // Scenario D: Stale ws1 runSentinelNow() must NOT clear _sentinelActionBusy owned by a newer ws2 runSentinelNow()
  let resolveWs1Sen;
  let resolveWs2Sen;
  const ws1SenPending = new Promise((r) => { resolveWs1Sen = r; });
  const ws2SenPending = new Promise((r) => { resolveWs2Sen = r; });
  let senCalls = 0;
  ctx.panelFetch = async () => {
    const callIdx = ++senCalls;
    if (callIdx === 1) {
      await ws1SenPending;
      return { ok: true, json: async () => ({ ok: true, sentinel: { ws: 1 } }) };
    }
    await ws2SenPending;
    return { ok: true, json: async () => ({ ok: true, sentinel: { ws: 2 } }) };
  };
  const pWs1 = ctx.runSentinelNow();
  wsEpoch = 3;
  ctx.resetSentinelTransientState();
  const pWs2 = ctx.runSentinelNow();
  assert.equal(ctx.isBusy(), true, 'ws2 sentinel op should own busy lock');
  resolveWs1Sen();
  await pWs1;
  assert.equal(ctx.isBusy(), true, 'Stale ws1 completion must NOT release ws2 busy lock');
  resolveWs2Sen();
  await pWs2;
  assert.equal(ctx.isBusy(), false, 'ws2 completion must release its own busy lock');
});

// =========================================================================
// AUD-1021: Update apply/dismiss reject numeric status & idle error-fallback
// =========================================================================
test('AUD-1021: applyPluginUpdateFromPanel and dismissPluginUpdateBanner handle numeric HTTP status, idle error fallback, and missing statusObj', async () => {
  const src = readRepo('sidecars/panel/ui-src/js/04-sentinel-layout.js');
  const applyBlock = extractBlock(src, /async function applyPluginUpdateFromPanel\(\)/, /\n\s*function resetPanelBlockOrder\(/);

  const renderedStatuses = [];
  const flashed = [];
  let pollScheduled = 0;
  let pollCleared = 0;
  let nextResponse = null;

  const ctx = vm.createContext({
    Object,
    Array,
    String,
    Boolean,
    Promise,
    JSON,
    _pluginUpdateOpSeq: 0,
    _pluginUpdatePollFailCount: 0,
    _latestPluginUpdateCheck: { latestVersion: '4.13.0', downloadUrl: 'https://evil.example/a.zip' },
    _latestPluginUpdateStatus: null,
    _pluginUpdateOverlayDismissed: false,
    clearPluginUpdatePollTimer: () => { pollCleared += 1; },
    schedulePluginUpdatePoll: () => { pollScheduled += 1; },
    setDismissedUpdateVersion: () => {},
    renderPluginUpdateBanner: (_chk, st) => {
      ctx._latestPluginUpdateStatus = st;
      renderedStatuses.push(st);
    },
    flashStatus: (msg) => flashed.push(msg),
    refreshAll: async () => {},
    L: (_ru, en) => en,
    panelFetch: async () => nextResponse,
  });

  vm.runInContext(
    applyBlock +
    '\nthis.applyPluginUpdateFromPanel = applyPluginUpdateFromPanel;' +
    '\nthis.dismissPluginUpdateBanner = dismissPluginUpdateBanner;',
    ctx
  );

  // Case 1: 400 untrusted URL returns numeric data.status = 400
  renderedStatuses.length = 0;
  flashed.length = 0;
  nextResponse = {
    ok: false,
    status: 400,
    json: async () => ({ ok: false, status: 400, started: false, error: 'Blocked untrusted update URL' }),
  };
  await ctx.applyPluginUpdateFromPanel();
  const last1 = renderedStatuses[renderedStatuses.length - 1];
  assert.equal(typeof last1, 'object', 'Status snapshot must be an object, not numeric 400');
  assert.equal(last1.phase, 'error', '400 error must render explicit error phase');
  assert.equal(last1.error, 'Blocked untrusted update URL');
  assert.equal(last1.dismissed, false);
  assert.ok(flashed.some((m) => m.includes('Blocked untrusted update URL')));

  // Case 2: 403 Forbidden origin returns numeric data.status = 403
  renderedStatuses.length = 0;
  nextResponse = {
    ok: false,
    status: 403,
    json: async () => ({ ok: false, status: 403, error: 'Forbidden origin' }),
  };
  await ctx.applyPluginUpdateFromPanel();
  const last2 = renderedStatuses[renderedStatuses.length - 1];
  assert.equal(typeof last2, 'object', 'Status snapshot must not be corrupted to 403');
  assert.equal(last2.phase, 'error');
  assert.equal(last2.error, 'Forbidden origin');

  // Case 3: Server catch block returns { ok: false, error: 'disk full', status: { active: false, phase: 'idle', error: '' } }
  renderedStatuses.length = 0;
  flashed.length = 0;
  nextResponse = {
    ok: true,
    status: 200,
    json: async () => ({
      ok: false,
      started: false,
      error: 'disk full',
      status: { active: false, phase: 'idle', error: '' },
    }),
  };
  await ctx.applyPluginUpdateFromPanel();
  const last3 = renderedStatuses[renderedStatuses.length - 1];
  assert.equal(last3.phase, 'error', 'Server catch idle-fallback status must be promoted to phase: error');
  assert.equal(last3.error, 'disk full');
  assert.equal(last3.dismissed, false);
  assert.ok(flashed.some((m) => m.includes('disk full')));

  // Case 4: { ok: true } without statusObj schedules poll instead of sticking on optimistic overlay
  pollScheduled = 0;
  nextResponse = {
    ok: true,
    status: 200,
    json: async () => ({ ok: true }),
  };
  await ctx.applyPluginUpdateFromPanel();
  assert.equal(pollScheduled, 1, 'Successful response without statusObj must schedule status poll');

  // Case 5: dismissPluginUpdateBanner with 403 { ok: false, status: 403 } must NOT corrupt _latestPluginUpdateStatus to 403
  renderedStatuses.length = 0;
  nextResponse = {
    ok: false,
    status: 403,
    json: async () => ({ ok: false, status: 403, error: 'Forbidden origin' }),
  };
  await ctx.dismissPluginUpdateBanner();
  assert.equal(typeof ctx._latestPluginUpdateStatus, 'object', 'dismiss must not assign numeric 403');
  assert.equal(ctx._latestPluginUpdateStatus.phase, 'idle');
  assert.equal(ctx._latestPluginUpdateStatus.dismissed, true);
});

// =========================================================================
// AUD-1022: MutationObserver must not resurrect tooltip on hideCustomTooltip()
// =========================================================================
test('AUD-1022: hideCustomTooltip restores stashed ancestor/owner titles without MutationObserver resurrecting tooltip', async () => {
  const src = readRepo('sidecars/panel/ui-src/js/04-sentinel-layout.js');
  const tooltipBlock = extractBlock(
    src,
    /const _tooltipSavedTitles = typeof WeakMap/,
    /\n\s*initCustomTooltipController\(\);/
  );

  // Fake MutationObserver implementing standard queued microtask delivery + takeRecords()
  const observers = [];
  class FakeMutationObserver {
    constructor(cb) {
      this._cb = cb;
      this._queue = [];
      this._scheduled = false;
      observers.push(this);
    }
    observe() {}
    disconnect() { this._queue = []; }
    takeRecords() {
      const drained = this._queue.slice();
      this._queue.length = 0;
      return drained;
    }
    _enqueue(rec) {
      this._queue.push(rec);
      if (!this._scheduled) {
        this._scheduled = true;
        Promise.resolve().then(() => {
          this._scheduled = false;
          if (this._queue.length === 0) return;
          const batch = this._queue.splice(0, this._queue.length);
          this._cb(batch, this);
        });
      }
    }
  }

  function makeEl(tag, title, parent = null) {
    const attrs = new Map();
    if (title) attrs.set('title', title);
    const el = {
      tagName: tag,
      nodeType: 1,
      isConnected: true,
      parentElement: parent,
      hovered: false,
      getAttribute(name) {
        return attrs.has(name) ? attrs.get(name) : null;
      },
      setAttribute(name, val) {
        attrs.set(name, String(val));
        if (name === 'title') {
          for (const obs of observers) {
            obs._enqueue({ type: 'attributes', attributeName: 'title', target: el });
          }
        }
      },
      removeAttribute(name) {
        attrs.delete(name);
        if (name === 'title') {
          for (const obs of observers) {
            obs._enqueue({ type: 'attributes', attributeName: 'title', target: el });
          }
        }
      },
      matches(sel) {
        if (sel === ':hover') return Boolean(this.hovered);
        return false;
      },
      closest() { return null; },
      getBoundingClientRect() { return { left: 10, top: 10, right: 110, bottom: 30, width: 100, height: 20 }; },
    };
    return el;
  }

  const tipEl = {
    hidden: true,
    textContent: '',
    style: {},
    classList: { remove() {}, add() {} },
    setAttribute() {},
    getBoundingClientRect() { return { width: 120, height: 28 }; },
  };
  const listeners = new Map();
  const doc = {
    body: { tagName: 'BODY', nodeType: 1 },
    documentElement: { clientWidth: 800, clientHeight: 600 },
    getElementById(id) { return id === 'agCustomTooltip' ? tipEl : null; },
    addEventListener(type, fn) {
      if (!listeners.has(type)) listeners.set(type, []);
      listeners.get(type).push(fn);
    },
  };

  const ctx = vm.createContext({
    Object,
    Array,
    String,
    Number,
    Boolean,
    Math,
    Date,
    WeakMap,
    Promise,
    MutationObserver: FakeMutationObserver,
    setTimeout: (fn) => { ctx._lastTimerFn = fn; return 42; },
    clearTimeout: () => { ctx._lastTimerFn = null; },
    document: doc,
    window: {
      innerWidth: 800,
      innerHeight: 600,
      addEventListener() {},
      requestAnimationFrame: (fn) => fn(),
    },
    _lastTimerFn: null,
  });

  vm.runInContext(
    tooltipBlock +
    '\ninitCustomTooltipController();' +
    '\nthis.activateTooltipHover = activateTooltipHover;' +
    '\nthis.hideCustomTooltip = hideCustomTooltip;' +
    '\nthis.getActiveOwner = () => _activeTooltipOwner;' +
    '\nthis.getActiveText = () => _activeTooltipText;',
    ctx
  );

  const grandparent = makeEl('SECTION', 'Grandparent title', null);
  const parent = makeEl('DIV', 'Parent title', grandparent);
  const btn = makeEl('BUTTON', 'Button title', parent);

  // Pointer is hovering over button (so btn, parent, and grandparent all match :hover)
  grandparent.hovered = true;
  parent.hovered = true;
  btn.hovered = true;

  ctx.activateTooltipHover(btn);
  // Drain microtasks from initial hover stashing before simulating scroll/resize/blur dismiss
  await Promise.resolve();
  assert.equal(ctx.getActiveOwner(), btn);
  assert.equal(btn.getAttribute('title'), null, 'Owner title stashed');
  assert.equal(parent.getAttribute('title'), null, 'Parent title stashed');
  assert.equal(grandparent.getAttribute('title'), null, 'Grandparent title stashed');

  // Dismiss via scroll/resize/blur/Enter/Space -> hideCustomTooltip() while still hovered
  ctx.hideCustomTooltip();
  assert.equal(ctx.getActiveOwner(), null, 'Tooltip owner cleared synchronously');
  assert.equal(btn.getAttribute('title'), 'Button title', 'Owner title restored');
  assert.equal(parent.getAttribute('title'), 'Parent title', 'Parent title restored');
  assert.equal(grandparent.getAttribute('title'), 'Grandparent title', 'Grandparent title restored');

  // Flush microtasks so MutationObserver delivers any queued records
  await Promise.resolve();
  await Promise.resolve();

  assert.equal(
    ctx.getActiveOwner(),
    null,
    'MutationObserver must NOT resurrect tooltip with ancestor/owner title after hideCustomTooltip()'
  );
  assert.equal(ctx.getActiveText(), '', 'Active tooltip text must stay empty after dismiss');

  // Verify real external title mutation AFTER hideCustomTooltip() is still observed properly
  btn.setAttribute('title', 'Dynamic updated title');
  await Promise.resolve();
  assert.equal(ctx.getActiveOwner(), btn, 'Genuine external title mutation on hovered element should still activate tooltip');
  assert.equal(ctx.getActiveText(), 'Dynamic updated title');
});

// =========================================================================
// Generated UI artifact parity check
// =========================================================================
test('wave-04-sidecars: generated sidecars/panel/ui.html stays in sync with ui-src', () => {
  const res = buildPanelUi({ repoRoot: ROOT_DIR, checkOnly: true });
  assert.equal(res.ok, true, 'sidecars/panel/ui.html must be rebuilt via node scripts/build-panel-ui.mjs');
});
