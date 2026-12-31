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

function makeClassList(initial = []) {
  const set = new Set(initial);
  return {
    add(...names) {
      for (const n of names) if (n) set.add(n);
    },
    remove(...names) {
      for (const n of names) set.delete(n);
    },
    toggle(name, force) {
      if (force === undefined) {
        if (set.has(name)) {
          set.delete(name);
          return false;
        }
        set.add(name);
        return true;
      }
      if (force) {
        set.add(name);
        return true;
      }
      set.delete(name);
      return false;
    },
    contains(name) {
      return set.has(name);
    },
  };
}

function makeFakeElement(id, opts = {}) {
  const attrs = new Map();
  const styleProps = new Map();
  const children = [];
  const classList = makeClassList(opts.classes || []);
  const el = {
    id,
    textContent: opts.textContent || '',
    title: opts.title || '',
    hidden: Boolean(opts.hidden),
    dataset: Object.assign({}, opts.dataset || {}),
    className: (opts.classes || []).join(' '),
    classList,
    children,
    get childElementCount() {
      return children.length;
    },
    get firstChild() {
      return children[0] || null;
    },
    appendChild(child) {
      children.push(child);
      return child;
    },
    removeChild(child) {
      const idx = children.indexOf(child);
      if (idx >= 0) children.splice(idx, 1);
      return child;
    },
    style: {
      display: opts.display !== undefined ? opts.display : '',
      setProperty(k, v) { styleProps.set(k, String(v)); },
      getPropertyValue(k) { return styleProps.get(k) || ''; },
    },
    setAttribute(k, v) { attrs.set(k, String(v)); },
    getAttribute(k) { return attrs.has(k) ? attrs.get(k) : null; },
    hasAttribute(k) { return attrs.has(k); },
    removeAttribute(k) { attrs.delete(k); },
  };
  if (opts.attrs) {
    for (const [k, v] of Object.entries(opts.attrs)) {
      attrs.set(k, String(v));
    }
  }
  return el;
}

test('AUD-1014: pollHwLiveTick guards abort/restart with poll sequence token and clears stale _hwLiveTimer', async () => {
  const src = readRepo('sidecars/panel/ui-src/js/03-hardware-gpu.js');
  const varsBlock = extractBlock(src, /const _hwB4Units = \{/, /\n\s*function hwB4PrefersReducedMotion\(/);
  const stopBlock = extractBlock(src, /function stopHwLivePoll\(/, /\n\s*function stopHwB4Loop\(/);
  const pollBlock = extractBlock(src, /async function pollHwLiveTick\(/, /\n\s*function bindHwB4LifecycleOnce\(/);

  let nextTimerId = 100;
  const activeTimers = new Map();
  const scheduledLogs = [];
  let shouldPoll = true;
  const appliedPayloads = [];
  const pendingFetches = [];

  class FakeAbortController {
    constructor() {
      this.signal = { aborted: false };
    }
    abort() {
      this.signal.aborted = true;
    }
  }

  const ctx = vm.createContext({
    console,
    Math,
    Number,
    String,
    Boolean,
    Array,
    Object,
    Date,
    Promise,
    AbortController: FakeAbortController,
    setTimeout: (fn, ms) => {
      const id = ++nextTimerId;
      activeTimers.set(id, { fn, ms });
      scheduledLogs.push({ id, ms });
      return id;
    },
    clearTimeout: (id) => {
      activeTimers.delete(id);
    },
    hwShouldPollLiveFast: () => shouldPoll,
    applyHwLiveFastPayload: (data) => {
      appliedPayloads.push(data);
    },
    panelFetch: (url, opts) => new Promise((resolve, reject) => {
      pendingFetches.push({ url, opts, resolve, reject });
    }),
  });

  vm.runInContext(
    `${varsBlock}\n${stopBlock}\n${pollBlock}\n` +
    `this.__getState = () => ({ timer: _hwLiveTimer, inFlight: _hwLiveInFlight, ctrl: _hwLiveAbortCtrl });\n` +
    `this.__setTimer = (v) => { _hwLiveTimer = v; };\n` +
    `this.pollHwLiveTick = pollHwLiveTick;\n` +
    `this.stopHwLivePoll = stopHwLivePoll;\n` +
    `this.ensureHwLivePoll = ensureHwLivePoll;\n`,
    ctx
  );

  // 1) Start request #1 via ensureHwLivePoll -> fire timer -> request #1 is in flight
  ctx.ensureHwLivePoll();
  assert.equal(activeTimers.size, 1, 'ensureHwLivePoll should schedule initial tick');
  const firstTimerId = scheduledLogs[0].id;
  const firstTimerFn = activeTimers.get(firstTimerId).fn;
  activeTimers.delete(firstTimerId);
  const tick1Promise = firstTimerFn();

  assert.equal(pendingFetches.length, 1);
  assert.equal(ctx.__getState().inFlight, true);
  assert.equal(ctx.__getState().timer, null, 'pollHwLiveTick must clear _hwLiveTimer on entry');

  // 2) User leaves Hardware tab -> stopHwLivePoll aborts #1; immediately switches back -> starts #2
  ctx.stopHwLivePoll();
  assert.equal(pendingFetches[0].opts.signal.aborted, true, 'stopHwLivePoll must abort request #1');
  ctx.ensureHwLivePoll();
  assert.equal(activeTimers.size, 1, 'ensureHwLivePoll must schedule restart tick after stopHwLivePoll');
  const secondTimerId = scheduledLogs[scheduledLogs.length - 1].id;
  const secondTimerFn = activeTimers.get(secondTimerId).fn;
  activeTimers.delete(secondTimerId);
  const tick2Promise = secondTimerFn();

  assert.equal(pendingFetches.length, 2);
  const ctrl2 = ctx.__getState().ctrl;
  assert.equal(ctx.__getState().inFlight, true);
  assert.equal(activeTimers.size, 0, 'No timer should be queued while request #2 is in flight');

  // 3) Request #1 settles asynchronously (abort rejection) while #2 is still in flight
  pendingFetches[0].reject(new Error('AbortError'));
  await tick1Promise;

  assert.equal(ctx.__getState().inFlight, true, 'Settling aborted #1 must NOT clobber _hwLiveInFlight of #2');
  assert.equal(ctx.__getState().ctrl, ctrl2, 'Settling aborted #1 must NOT clear _hwLiveAbortCtrl of #2');
  assert.equal(activeTimers.size, 0, 'Settling aborted #1 must NOT schedule overlapping timer while #2 is in flight');

  // Also test late resolution of an invalidated request (when AbortController wasn't honored in time)
  ctx.stopHwLivePoll();
  ctx.ensureHwLivePoll();
  const thirdTimerId = scheduledLogs[scheduledLogs.length - 1].id;
  const thirdTimerFn = activeTimers.get(thirdTimerId).fn;
  activeTimers.delete(thirdTimerId);
  const tick3Promise = thirdTimerFn();
  assert.equal(pendingFetches.length, 3);

  pendingFetches[1].resolve({
    ok: true,
    json: async () => ({ ok: true, staleTag: 'req2-stale' }),
  });
  await tick2Promise;
  assert.equal(appliedPayloads.length, 0, 'Stale invalidated response must NEVER call applyHwLiveFastPayload');
  assert.equal(ctx.__getState().inFlight, true, 'Late stale resolution must NOT clobber #3 _hwLiveInFlight');
  assert.equal(activeTimers.size, 0, 'Late stale resolution must NOT schedule duplicate timer while #3 is in flight');

  // 4) Request #3 finishes while hwShouldPollLiveFast() becomes false (without stopHwLivePoll)
  shouldPoll = false;
  pendingFetches[2].resolve({
    ok: true,
    json: async () => ({ ok: true, staleTag: 'req3-ignored-hidden' }),
  });
  await tick3Promise;

  assert.equal(ctx.__getState().inFlight, false);
  assert.equal(ctx.__getState().timer, null, 'Fired timer ID must not linger in _hwLiveTimer when exiting hidden');
  assert.equal(activeTimers.size, 0);

  // 5) Re-enabling visibility allows ensureHwLivePoll() to restart cleanly
  shouldPoll = true;
  ctx.ensureHwLivePoll();
  assert.equal(activeTimers.size, 1, 'ensureHwLivePoll must restart polling cleanly after hidden exit');

  // 6) Early return when _hwLiveInFlight is true still clears stale fired _hwLiveTimer
  const restartId = scheduledLogs[scheduledLogs.length - 1].id;
  const restartFn = activeTimers.get(restartId).fn;
  activeTimers.delete(restartId);
  const tick4Promise = restartFn();
  assert.equal(ctx.__getState().inFlight, true);
  // Simulate a stale timer handle still sitting in _hwLiveTimer when pollHwLiveTick is entered early
  ctx.__setTimer(9999);
  await ctx.pollHwLiveTick();
  assert.equal(ctx.__getState().timer, null, 'Early return in pollHwLiveTick must clear stale _hwLiveTimer');

  // Cleanup #4
  shouldPoll = false;
  pendingFetches[3].reject(new Error('done'));
  await tick4Promise;
});

test('AUD-1015: afterglow decay timer preserves fresh 4 Hz _hwLiveData and gpuUnitTempPill without triggering drawAllHwB4Static', () => {
  const src = readRepo('sidecars/panel/ui-src/js/03-hardware-gpu.js');
  const disabledHelper = extractBlock(src, /function isGpuModelDisabledValue\(/, /\n\s*function ensureDepModelOrigTitleSaved\(/);
  const formatHelpers = extractBlock(src, /function formatGpuLiveOpRu\(/, /\n\s*const _hwB4Units = \{/);
  const varsBlock = extractBlock(src, /const _hwB4Units = \{/, /\n\s*function hwB4PrefersReducedMotion\(/);
  const applyBlock = extractBlock(src, /function applyHwLiveFastPayload\(/, /\n\s*async function pollHwLiveTick\(/);
  const syncAndDecayBlock = extractBlock(src, /function syncHwB4Unit\(/, /\n\s*function scrollToGpuRamCard\(/);

  let fakeNow = 1_700_000_000_000;
  class FakeDate extends Date {
    static now() {
      return fakeNow;
    }
  }

  let nextTimerId = 1;
  const pendingTimers = new Map();
  let drawAllStaticCalls = 0;
  let drawCanvasCalls = 0;

  const elements = new Map([
    ['topRamLivePill', makeFakeElement('topRamLivePill')],
    ['topRamLiveText', makeFakeElement('topRamLiveText')],
    ['topGpuLivePill', makeFakeElement('topGpuLivePill')],
    ['topGpuLiveText', makeFakeElement('topGpuLiveText')],
    ['topCpuLivePill', makeFakeElement('topCpuLivePill')],
    ['topCpuLiveText', makeFakeElement('topCpuLiveText')],
    ['ramLiveUnitCard', makeFakeElement('ramLiveUnitCard')],
    ['ramUnitStateBadge', makeFakeElement('ramUnitStateBadge')],
    ['ramUnitMetricVal', makeFakeElement('ramUnitMetricVal')],
    ['ramUnitOpText', makeFakeElement('ramUnitOpText')],
    ['ramUnitAfterglowFill', makeFakeElement('ramUnitAfterglowFill')],
    ['ramUnitCapPct', makeFakeElement('ramUnitCapPct')],
    ['gpuLiveUnitCard', makeFakeElement('gpuLiveUnitCard')],
    ['gpuUnitStateBadge', makeFakeElement('gpuUnitStateBadge')],
    ['gpuUnitMetricVal', makeFakeElement('gpuUnitMetricVal')],
    ['gpuUnitGgufPill', makeFakeElement('gpuUnitGgufPill')],
    ['gpuUnitTempPill', makeFakeElement('gpuUnitTempPill')],
    ['gpuUnitOpText', makeFakeElement('gpuUnitOpText')],
    ['gpuUnitAfterglowFill', makeFakeElement('gpuUnitAfterglowFill')],
    ['gpuUnitCapPct', makeFakeElement('gpuUnitCapPct')],
    ['cpuLiveUnitCard', makeFakeElement('cpuLiveUnitCard')],
    ['cpuUnitStateBadge', makeFakeElement('cpuUnitStateBadge')],
    ['cpuUnitMetricVal', makeFakeElement('cpuUnitMetricVal')],
    ['cpuUnitOpText', makeFakeElement('cpuUnitOpText')],
    ['cpuUnitAfterglowFill', makeFakeElement('cpuUnitAfterglowFill')],
    ['cpuUnitCapPct', makeFakeElement('cpuUnitCapPct')],
  ]);

  const ctx = vm.createContext({
    console,
    Math,
    Number,
    String,
    Boolean,
    Array,
    Object,
    Date: FakeDate,
    RAM_AFTERGLOW_MS: 3200,
    GPU_AFTERGLOW_MS: 2400,
    CPU_AFTERGLOW_MS: 2800,
    _lastUiRamOpSeq: -1,
    _lastUiRamPulseAt: 0,
    _lastUiGpuOpSeq: -1,
    _lastUiGpuPulseAt: 0,
    _lastUiCpuOpSeq: -1,
    _lastUiCpuPulseAt: 0,
    _hwAfterglowDecayTimer: null,
    _lastHwRenderCtx: null,
    _hwHasLiveActivity: false,
    _gpuPullActiveUi: false,
    isRu: () => false,
    L: (_ru, en) => en,
    pickText: (obj, _ruKey, enKey, fb) => (obj && obj[enKey]) || fb || '',
    setHwTextIfChanged: (el, txt) => { if (el) el.textContent = String(txt); },
    setHwTooltipTitle: (el, txt) => { if (el) el.title = String(txt); },
    formatRamLiveOpRu: () => 'RAM op',
    formatHostRamWarmedLabel: () => '',
    syncHwHeaderSummaryBadge: () => {},
    hwB4IsCardCollapsed: () => false,
    hwB4PrefersReducedMotion: () => false,
    drawHwB4Canvas: () => { drawCanvasCalls += 1; },
    drawAllHwB4Static: () => { drawAllStaticCalls += 1; },
    ensureRamDecayRaf: () => {},
    ensureHwB4Loop: () => { drawAllStaticCalls += 1; },
    formatHwCanvasInspectorText: () => '',
    setTimeout: (fn, ms) => {
      const id = nextTimerId++;
      pendingTimers.set(id, { fn, ms });
      return id;
    },
    clearTimeout: (id) => {
      pendingTimers.delete(id);
    },
    document: {
      visibilityState: 'visible',
      getElementById: (id) => elements.get(id) || null,
      createElement: (tag) => makeFakeElement(tag),
    },
  });

  vm.runInContext(
    `${disabledHelper}\n${formatHelpers}\n${varsBlock}\n${applyBlock}\n${syncAndDecayBlock}\n` +
    `this.__liveData = _hwLiveData;\n` +
    `this.__units = _hwB4Units;\n` +
    `this.applyHwLiveFastPayload = applyHwLiveFastPayload;\n` +
    `this.updateLiveHardwareOpticalUi = updateLiveHardwareOpticalUi;\n`,
    ctx
  );

  // 1) Initial telemetry snapshot puts RAM, GPU, CPU into post-op afterglow window
  const staleState = { ramCacheEnabled: true, gpuEnabled: true, cpuMulticoreEnabled: true, cpuMaxThreads: 8, gpuChatModel: 'qwen3.5:9b' };
  const staleGpu = {
    ollama: { running: true },
    hardware: { available: true, name: 'RTX 4070', tempC: 51, utilPct: 12, usedMb: 4096, totalMb: 16384, freeMb: 12288 },
    liveActivity: { opSeq: 1, inFlightCount: 0, isWorking: false, isAfterglow: true, msSinceLast: 200, currentOp: 'distill' },
    telemetry: {},
  };
  const staleOllResolved = { loadedVramMb: 4096, loadedModels: [{ name: 'qwen3.5:9b', vramMb: 4096 }] };
  const staleRamCache = {
    active: true,
    cacheUsedMb: 120,
    budgetMb: 4096,
    buckets: [{ idx: 0, mb: 1, files: 1, topDir: 'stale' }],
    recentOps: [{ bucketIdx: 0, ts: fakeNow - 200, op: 'stale_op' }],
    liveActivity: { opSeq: 1, activeOps: 0, isWorking: true, msSinceLast: 200, lastOp: 'ram_search' },
  };
  const staleCpu = {
    hardware: { effectiveMaxThreads: 8, logicalCores: 16, perCorePct: [5, 5, 5, 5] },
    pool: { busyWorkers: 0, activeWorkers: 4, workerSlots: [{ id: 0, busy: false, stale: true }] },
    liveActivity: { opSeq: 1, inFlightCount: 0, isWorking: false, isAfterglow: true, msSinceLast: 200, recentThreads: 2 },
    telemetry: {},
  };

  ctx.updateLiveHardwareOpticalUi(staleGpu, staleOllResolved, staleRamCache, staleState, 16, 4096, staleCpu);
  assert.equal(drawAllStaticCalls, 1, 'Initial non-decay render should invoke ensureHwB4Loop / static draw');
  assert.equal(pendingTimers.size, 1, 'Afterglow decay timer must be scheduled');
  assert.equal(elements.get('gpuUnitTempPill').textContent, '51°C');
  assert.equal(ctx.__units.gpu.mode, 'working');

  // 2) Fresh 4 Hz /api/hw-live tick arrives with newer sensor data
  const freshBuckets = [{ idx: 3, mb: 42, files: 15, topDir: 'fresh-4hz' }];
  const freshRecentOps = [{ bucketIdx: 3, ts: fakeNow, op: 'ram_slice' }];
  const freshGpuHw = { available: true, name: 'RTX 4070', tempC: 76, utilPct: 88, usedMb: 9216, totalMb: 16384, freeMb: 7168 };
  const freshGpuVram = { models: [{ name: 'qwen3.5:9b', role: 'chat', mb: 7000 }], ollamaMb: 7000, otherAppsMb: 2216, freeMb: 7168, usedMb: 9216, totalMb: 16384, capMb: 16384 };
  const freshPerCore = [92, 85, 78, 81];
  const freshSlots = [{ id: 0, busy: true, task: 'cross_rerank' }];

  ctx.applyHwLiveFastPayload({
    ok: true,
    ram: { buckets: freshBuckets, recentOps: freshRecentOps, cacheUsedMb: 256 },
    gpu: { enabled: true, hardware: freshGpuHw, vram: freshGpuVram },
    cpu: { perCorePct: freshPerCore, workerSlots: freshSlots },
  });

  assert.equal(elements.get('gpuUnitTempPill').textContent, '76°C');
  assert.equal(elements.get('gpuUnitTempPill').classList.contains('is-warm'), true);
  const drawsBeforeDecay = drawAllStaticCalls;

  // 3) Advance 160 ms (still in afterglow) and fire afterglow decay timer
  fakeNow += 160;
  const decayTimerEntry = Array.from(pendingTimers.values())[0];
  pendingTimers.clear();
  decayTimerEntry.fn();

  assert.equal(drawAllStaticCalls, drawsBeforeDecay, 'Afterglow decay timer must NOT call drawAllHwB4Static / ensureHwB4Loop');
  assert.deepEqual(ctx.__liveData.ram.buckets, freshBuckets, 'Afterglow decay must NOT overwrite fresh _hwLiveData.ram.buckets');
  assert.deepEqual(ctx.__liveData.ram.recentOps, freshRecentOps, 'Afterglow decay must NOT overwrite fresh _hwLiveData.ram.recentOps');
  assert.equal(ctx.__liveData.gpu.hardware.tempC, 76, 'Afterglow decay must NOT overwrite fresh _hwLiveData.gpu.hardware');
  assert.equal(ctx.__liveData.gpu.vram.ollamaMb, 7000, 'Afterglow decay must NOT overwrite fresh _hwLiveData.gpu.vram');
  assert.deepEqual(ctx.__liveData.cpu.perCorePct, freshPerCore, 'Afterglow decay must NOT overwrite fresh _hwLiveData.cpu.perCorePct');
  assert.deepEqual(ctx.__liveData.cpu.workerSlots, freshSlots, 'Afterglow decay must NOT overwrite fresh _hwLiveData.cpu.workerSlots');
  assert.equal(elements.get('gpuUnitTempPill').textContent, '76°C', 'Afterglow decay must NOT revert gpuUnitTempPill to stale 51°C');

  // 4) Advance past all afterglow windows (> 3200 ms) and fire decay timer -> optical classes/modes MUST transition to standby while fresh 4 Hz data stays intact
  fakeNow += 4000;
  const finalDecayEntry = Array.from(pendingTimers.values())[0];
  assert.ok(finalDecayEntry, 'Decay timer should reschedule while still in afterglow');
  pendingTimers.clear();
  finalDecayEntry.fn();

  assert.equal(drawAllStaticCalls, drawsBeforeDecay, 'Final decay transition must NOT call drawAllHwB4Static');
  assert.equal(ctx.__units.ram.mode, 'standby', 'RAM optical mode must decay from working to standby');
  assert.equal(ctx.__units.gpu.mode, 'standby', 'GPU optical mode must decay from working to standby');
  assert.equal(ctx.__units.cpu.mode, 'standby', 'CPU optical mode must decay from working to standby');
  assert.equal(elements.get('gpuLiveUnitCard').className.includes('is-standby'), true);
  assert.equal(elements.get('gpuUnitTempPill').textContent, '76°C', 'Fresh 4 Hz temperature must still be intact after decay ends');
  assert.equal(ctx.__liveData.gpu.hardware.tempC, 76);
  assert.equal(pendingTimers.size, 0, 'Decay timer must stop rescheduling once all units exit afterglow');
});

test('AUD-1016: dismissRealityCheckAlert & applyRealityCheckDowngrade update lastPayloadCache.gpu and suppress stale poll resurrection via checkedAt watermark', async () => {
  const src = readRepo('sidecars/panel/ui-src/js/03-hardware-gpu.js');
  const disabledHelper = extractBlock(src, /function isGpuModelDisabledValue\(/, /\n\s*function ensureDepModelOrigTitleSaved\(/);
  const rcBlock = extractBlock(
    src,
    /(?:let _dismissedRealityCheck|function renderGpuRealityCheckAlert\()/,
    /\n\s*async function refreshModelCatalogFromPanel\(/
  );
  const actionsBlock = extractBlock(
    src,
    /async function runGpuRealityCheck\(/,
    /$/
  );

  const box = makeFakeElement('gpuRealityCheckAlert', { display: 'none' });
  const titleEl = makeFakeElement('gpuRealityCheckTitle');
  const descEl = makeFakeElement('gpuRealityCheckDesc');
  const applyBtn = makeFakeElement('btnApplyRealityDowngrade', { display: 'none' });

  const elements = new Map([
    ['gpuRealityCheckAlert', box],
    ['gpuRealityCheckTitle', titleEl],
    ['gpuRealityCheckDesc', descEl],
    ['btnApplyRealityDowngrade', applyBtn],
  ]);

  let pendingDismissResolve = null;
  let fetchMode = 'dismiss';
  const fetchCalls = [];

  const initialReport = {
    status: 'ram_spill',
    dismissed: false,
    checkedAt: '2026-12-03T06:00:00.000Z',
    summaryEn: 'Model spilled 3.0 GB into system RAM',
    suggestedDowngrade: {
      tag: 'qwen3:4b',
      role: 'chat',
      reasonEn: 'Fits cleanly in 4 GB VRAM',
    },
  };

  const ctx = vm.createContext({
    console,
    Math,
    Number,
    String,
    Boolean,
    Array,
    Object,
    Date,
    Promise,
    currentState: { gpuEnabled: true, gpuChatModel: 'qwen3.5:9b' },
    lastPayloadCache: {
      gpu: {
        realityCheck: { ...initialReport },
        pullStatus: { realityCheck: { ...initialReport } },
      },
    },
    getUiLanguage: () => 'en',
    L: (_ru, en) => en,
    flashStatus: () => {},
    refreshAll: async () => {},
    document: {
      getElementById: (id) => elements.get(id) || null,
    },
    panelFetch: (url, opts) => {
      fetchCalls.push({ url, body: JSON.parse(opts.body) });
      if (fetchMode === 'dismiss') {
        return new Promise((resolve) => {
          pendingDismissResolve = resolve;
        });
      }
      if (fetchMode === 'downgrade') {
        return Promise.resolve({
          ok: true,
          json: async () => ({
            ok: true,
            pullStarted: false,
            state: { gpuEnabled: true, gpuChatModel: 'qwen3:4b' },
            gpu: {
              realityCheck: null,
              pullStatus: { realityCheck: { ...initialReport, dismissed: true } },
            },
          }),
        });
      }
      if (fetchMode === 'run_check') {
        const freshReport = {
          status: 'slow',
          dismissed: false,
          checkedAt: '2026-12-03T06:00:00.000Z',
          summaryEn: 'Explicit re-check slow warning',
        };
        return Promise.resolve({
          ok: true,
          json: async () => ({
            ok: true,
            report: freshReport,
            gpu: { realityCheck: freshReport, pullStatus: { realityCheck: freshReport } },
          }),
        });
      }
      return Promise.resolve({ ok: true, json: async () => ({ ok: true }) });
    },
  });

  vm.runInContext(
    `${disabledHelper}\n${rcBlock}\n${actionsBlock}\n` +
    `this.renderGpuRealityCheckAlert = renderGpuRealityCheckAlert;\n` +
    `this.dismissRealityCheckAlert = dismissRealityCheckAlert;\n` +
    `this.applyRealityCheckDowngrade = applyRealityCheckDowngrade;\n` +
    `this.runGpuRealityCheck = runGpuRealityCheck;\n`,
    ctx
  );

  // 1) Initial render shows the warning
  ctx.renderGpuRealityCheckAlert(ctx.currentState, ctx.lastPayloadCache.gpu);
  assert.equal(box.style.display, 'flex');

  // 2) Click Dismiss: immediately hides alert AND clears lastPayloadCache.gpu before POST even resolves
  const dismissPromise = ctx.dismissRealityCheckAlert();
  assert.equal(box.style.display, 'none', 'Dismiss must hide box immediately');
  assert.equal(ctx.lastPayloadCache.gpu.realityCheck, null, 'Dismiss must clear lastPayloadCache.gpu.realityCheck immediately');
  assert.equal(ctx.lastPayloadCache.gpu.pullStatus.realityCheck.dismissed, true, 'Dismiss must mark cached pullStatus.realityCheck dismissed immediately');

  // Optimistic render while POST is still in flight must NOT resurrect alert
  ctx.renderGpuRealityCheckAlert(ctx.currentState, ctx.lastPayloadCache.gpu);
  assert.equal(box.style.display, 'none', 'Optimistic render during dismiss must keep alert hidden');

  // Stale in-flight telemetry poll with pre-dismiss report (same checkedAt, dismissed: false) must be suppressed by client watermark
  ctx.renderGpuRealityCheckAlert(ctx.currentState, {
    realityCheck: { ...initialReport },
    pullStatus: { realityCheck: { ...initialReport } },
  });
  assert.equal(box.style.display, 'none', 'Stale in-flight telemetry poll with pre-dismiss checkedAt must NOT resurrect alert');

  // Resolve POST /api/gpu dismiss response and verify lastPayloadCache.gpu is updated from server JSON
  const serverGpuSnap = {
    realityCheck: null,
    pullStatus: { realityCheck: { ...initialReport, dismissed: true } },
    marker: 'fresh-from-server',
  };
  pendingDismissResolve({
    ok: true,
    json: async () => ({ ok: true, gpu: serverGpuSnap }),
  });
  await dismissPromise;
  assert.equal(ctx.lastPayloadCache.gpu.marker, 'fresh-from-server', 'dismissRealityCheckAlert must parse response JSON and update lastPayloadCache.gpu');

  // Subsequent poll with authoritative realityCheck: null but non-dismissed pullStatus.realityCheck must stay hidden
  ctx.renderGpuRealityCheckAlert(ctx.currentState, {
    realityCheck: null,
    pullStatus: { realityCheck: { ...initialReport, dismissed: false } },
  });
  assert.equal(box.style.display, 'none', 'Authoritative realityCheck: null must not fall back to pullStatus.realityCheck');

  // 3) A genuinely NEW cascade pull report with a newer checkedAt timestamp MUST display
  const newerReport = {
    ...initialReport,
    status: 'slow',
    checkedAt: '2026-12-03T06:05:00.000Z',
    summaryEn: 'New pull detected slow throughput',
  };
  ctx.lastPayloadCache.gpu = { realityCheck: newerReport, pullStatus: { realityCheck: newerReport } };
  ctx.renderGpuRealityCheckAlert(ctx.currentState, ctx.lastPayloadCache.gpu);
  assert.equal(box.style.display, 'flex', 'New reality check with newer checkedAt must be displayed');

  // 4) applyRealityCheckDowngrade (already installed target -> pullStarted: false) advances watermark and suppresses stale resurrection
  fetchMode = 'downgrade';
  await ctx.applyRealityCheckDowngrade(applyBtn);
  assert.equal(box.style.display, 'none', 'applyRealityCheckDowngrade must hide alert');
  ctx.renderGpuRealityCheckAlert(ctx.currentState, {
    realityCheck: { ...newerReport },
    pullStatus: { realityCheck: { ...newerReport } },
  });
  assert.equal(box.style.display, 'none', 'Stale poll after applyRealityCheckDowngrade must NOT resurrect alert');

  // 5) Explicit manual runGpuRealityCheck resets watermark so user-triggered check always displays
  fetchMode = 'run_check';
  await ctx.runGpuRealityCheck();
  assert.equal(box.style.display, 'flex', 'Explicit runGpuRealityCheck must display new report');
});

test('Generated artifact sync: sidecars/panel/ui.html matches sidecars/panel/ui-src/*', () => {
  const res = buildPanelUi({ repoRoot: ROOT_DIR, checkOnly: true });
  assert.equal(res.ok, true, 'sidecars/panel/ui.html must be in sync with ui-src');
});
