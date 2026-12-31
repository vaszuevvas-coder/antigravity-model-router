import test from 'node:test';
import { registerSuiteLifecycle } from './helpers/router-test-env.mjs';
import { extractJsFunction, readPanelProjectGraphJsBundle, readPanelStylesBundle, readPanelTelemetryJsBundle } from './helpers/source-bundle.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import vm from 'node:vm';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

registerSuiteLifecycle(test);

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');

function readRepo(relPath) {
  const norm = String(relPath || '').replace(/\\/g, '/');
  if (norm === 'sidecars/panel/ui-src/styles.css') return readPanelStylesBundle(ROOT_DIR);
  if (norm === 'sidecars/panel/ui-src/js/02-telemetry-cards.js') return readPanelTelemetryJsBundle(ROOT_DIR);
  if (norm === 'sidecars/panel/ui-src/js/07-project-graph.js') return readPanelProjectGraphJsBundle(ROOT_DIR);
  return fs.readFileSync(path.join(ROOT_DIR, relPath), 'utf8');
}

function extractBlock(src, startRe, endRe) {
  const mStart = startRe.exec(src);
  assert.ok(mStart, `Could not find start pattern: ${startRe}`);
  const rest = src.slice(mStart.index);
  const mEnd = endRe.exec(rest);
  assert.ok(mEnd, `Could not find end pattern: ${endRe}`);
  return rest.slice(0, mEnd.index);
}

// =========================================================================
// SEAM-014 & SEAM-015: Dead DOM selectors removed & ui.html compiled clean
// =========================================================================
test('SEAM-014 & SEAM-015: Dead #u3ComboSummaryInline and stale Lite selectors removed across ui-src and ui.html', () => {
  const s02 = readRepo('sidecars/panel/ui-src/js/02-telemetry-cards.js');
  const s04 = readRepo('sidecars/panel/ui-src/js/04-sentinel-layout.js');
  const uiHtml = readRepo('sidecars/panel/ui.html');

  assert.equal(s04.includes('u3ComboSummaryInline'), false, '04-sentinel-layout.js must not reference #u3ComboSummaryInline');
  assert.equal(uiHtml.includes('u3ComboSummaryInline'), false, 'ui.html must not reference #u3ComboSummaryInline');

  for (const staleId of ['liteConfirmThresholdGroup', 'liteSwarmModeGroup', 'liteUiDesignGateGroup']) {
    assert.equal(s02.includes(staleId), false, `02-telemetry-cards.js must not reference #${staleId}`);
    assert.equal(uiHtml.includes(staleId), false, `ui.html must not reference #${staleId}`);
  }
  assert.equal(s04.includes('liteShellCards'), false, '04-sentinel-layout.js must not reference #liteShellCards');
  assert.equal(uiHtml.includes('liteShellCards'), false, 'ui.html must not reference #liteShellCards');
});

// =========================================================================
// AUD-436, AUD-437, AUD-439: install.bat & Установить плагин.bat
// =========================================================================
test('AUD-436, AUD-437 & AUD-439: Batch wrappers preserve CRLF, enforce Node >= 22, and keep --json/--help clean', () => {
  for (const rel of ['install.bat', 'Установить плагин.bat']) {
    const buf = fs.readFileSync(path.join(ROOT_DIR, rel));
    assert.equal(buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf, false, `${rel} must have no UTF-8 BOM`);
    assert.equal(/(?<!\r)\n/.test(buf.toString('latin1')), false, `${rel} must be CRLF-only`);
    const text = buf.toString('utf8');
    assert.match(text, /:CHECK_NODE_CANDIDATE/, `${rel} must validate node candidates`);
    assert.match(text, /for \/f "usebackq tokens=1 delims=v\." %%V in/, `${rel} must probe Node major version`);
    assert.match(text, /GEQ 22/, `${rel} must require Node >= 22`);
    assert.equal(text.includes('cd /d "%SCRIPT_DIR%"'), false, `${rel} must not mutate caller CWD with cd /d`);
  }

  const ruBat = readRepo('Установить плагин.bat');
  assert.match(ruBat, /set "JSON_MODE=0"/);
  assert.match(ruBat, /set "HELP_MODE=0"/);
  assert.match(ruBat, /set "QUIET_BANNER=0"/);
  assert.match(ruBat, /set "NO_PAUSE=0"/);
  assert.match(ruBat, /echo \{"ok":false,"error":/);

  if (process.platform === 'win32') {
    const tmpTarget = fs.mkdtempSync(path.join(os.tmpdir(), 'amr-bat-aud436-'));
    try {
      const jsonOut = execFileSync(
        'cmd.exe',
        ['/d', '/c', `""Установить плагин.bat" --status --json --target="${tmpTarget}""`],
        { cwd: ROOT_DIR, encoding: 'utf8', windowsHide: true, windowsVerbatimArguments: true, timeout: 15000 }
      );
      const parsed = JSON.parse(jsonOut.trim());
      assert.equal(typeof parsed, 'object');
      assert.equal(parsed.targetDir.toLowerCase(), tmpTarget.toLowerCase());

      const helpOut = execFileSync(
        'cmd.exe',
        ['/d', '/c', '""Установить плагин.bat" --help"'],
        { cwd: ROOT_DIR, encoding: 'utf8', windowsHide: true, windowsVerbatimArguments: true, timeout: 15000 }
      );
      assert.doesNotMatch(helpOut, /Запуск установщика The Tunnel/, '--help must suppress banner');
    } finally {
      fs.rmSync(tmpTarget, { recursive: true, force: true });
    }
  }
});

// =========================================================================
// AUD-191 & AUD-192: install.js compactJsonStore & computeMergedState
// =========================================================================
test('AUD-191: compactJsonStore preserves UTF-8 BOM cache files and strips prototype-polluting keys', async () => {
  const installSrc = readRepo('install.js');
  assert.match(installSrc, /JSON\.parse\(stripBom\(fs\.readFileSync\(fp, 'utf8'\)\)\)/);
  assert.match(installSrc, /k === '__proto__' \|\| k === 'constructor' \|\| k === 'prototype'/);
  assert.match(installSrc, /const nextMap = Object\.create\(null\);/);

  const { maintainCacheDir } = await import('../install.js');
  const tmpPlugin = fs.mkdtempSync(path.join(os.tmpdir(), 'amr-aud191-'));
  try {
    const cacheDir = path.join(tmpPlugin, '.cache');
    fs.mkdirSync(cacheDir, { recursive: true });
    const nowIso = new Date().toISOString();
    const cbFile = path.join(cacheDir, 'circuit-breaker.json');
    const bomPayload = '\uFEFF' + JSON.stringify({
      buckets: {
        'good-bucket': { status: 'OPEN', updatedAt: nowIso },
        constructor: { status: 'OPEN', updatedAt: nowIso },
        prototype: { status: 'OPEN', updatedAt: nowIso },
      },
    }).replace('"good-bucket"', '"__proto__":{"status":"OPEN","updatedAt":"' + nowIso + '"},"good-bucket"');
    fs.writeFileSync(cbFile, bomPayload, 'utf8');

    maintainCacheDir(cacheDir);
    assert.equal(fs.existsSync(cbFile), true, 'BOM-prefixed circuit-breaker.json must NOT be deleted');
    const rawAfter = fs.readFileSync(cbFile, 'utf8');
    assert.equal(rawAfter.includes('"__proto__"'), false, '__proto__ key must be stripped');
    assert.equal(rawAfter.includes('"constructor"'), false, 'constructor key must be stripped');
    assert.equal(rawAfter.includes('"prototype"'), false, 'prototype key must be stripped');
    const parsedAfter = JSON.parse(rawAfter);
    assert.ok(parsedAfter.buckets['good-bucket'], 'Valid bucket must survive compaction');
  } finally {
    fs.rmSync(tmpPlugin, { recursive: true, force: true });
  }
});

test('AUD-192: computeMergedState passes existingState to findOllamaBinary and applies hwAutoDefaults over unprofiled template state', async () => {
  const installSrc = readRepo('install.js');
  assert.match(installSrc, /findOllamaBinary\(false, existingState\)/);
  assert.match(installSrc, /\.\.\.srcState,\s*\r?\n\s*\.\.\.existingState,\s*\r?\n\s*\.\.\.hwAutoDefaults,/);

  const { runInstall } = await import('../install.js');
  const tmpTarget = fs.mkdtempSync(path.join(os.tmpdir(), 'amr-aud192-'));
  try {
    const destStatePath = path.join(tmpTarget, 'router-state.json');
    const templateState = JSON.parse(readRepo('router-state.json'));
    // Unprofiled state with bogus small template value (ramMaxBudgetMb: 512, cpuMaxThreads: 1)
    const unprofiled = {
      ...templateState,
      onboardingCompleted: false,
      hardwareProfiled: false,
      ramMaxBudgetMb: 512,
      cpuMaxThreads: 1,
      subscriptionTier: 'ultra',
    };
    fs.writeFileSync(destStatePath, JSON.stringify(unprofiled, null, 2), 'utf8');

    const res = runInstall({ targetDir: tmpTarget, dryRun: false, silent: true });
    assert.equal(res.ok, true);
    const merged1 = JSON.parse(fs.readFileSync(destStatePath, 'utf8'));
    assert.equal(merged1.hardwareProfiled, true);
    assert.equal(merged1.subscriptionTier, 'ultra');
    assert.ok(merged1.ramMaxBudgetMb !== 512 || os.totalmem() < 4 * 1024 * 1024 * 1024, 'Unprofiled template ramMaxBudgetMb must be calibrated by hwAutoDefaults');

    // Configured user must keep explicit overrides untouched
    const configured = {
      ...templateState,
      onboardingCompleted: true,
      hardwareProfiled: true,
      ramMaxBudgetMb: 1024,
      cpuMaxThreads: 2,
    };
    fs.writeFileSync(destStatePath, JSON.stringify(configured, null, 2), 'utf8');
    const res2 = runInstall({ targetDir: tmpTarget, dryRun: false, silent: true });
    assert.equal(res2.ok, true);
    const merged2 = JSON.parse(fs.readFileSync(destStatePath, 'utf8'));
    assert.equal(merged2.ramMaxBudgetMb, 1024);
    assert.equal(merged2.cpuMaxThreads, 2);
  } finally {
    fs.rmSync(tmpTarget, { recursive: true, force: true });
  }
});

// =========================================================================
// AUD-446, AUD-447, AUD-737: Demo HTML players
// =========================================================================
test('AUD-446 & AUD-447: docs/demo/index.html cleans image listeners with timeout and handles AudioContext failures', async () => {
  const html = readRepo('docs/demo/index.html');
  const waitFnSrc = extractBlock(html, /async function waitVisibleImagesDecoded\(\)/, /\n\s*\/\/ Deterministic timeline registry/);
  const ensureAudioSrc = extractBlock(html, /function ensureAudio\(\)/, /\n\s*function playWebSfx/);

  // Test waitVisibleImagesDecoded cleans up BOTH load and error listeners on load, and resolves on stalled img via timeout
  const listeners = { load: new Set(), error: new Set() };
  const imgLoad = {
    complete: false,
    addEventListener(ev, fn) { listeners[ev].add(fn); },
    removeEventListener(ev, fn) { listeners[ev].delete(fn); },
    decode: async () => {},
  };
  const imgStall = {
    complete: false,
    addEventListener() {},
    removeEventListener() {},
  };
  const timers = [];
  const ctx1 = vm.createContext({
    currentTime: 10,
    document: { getElementById: (id) => (id === 'cockpitLiveImg' ? imgLoad : null) },
    setTimeout: (fn) => { timers.push(fn); return timers.length; },
    clearTimeout: () => {},
  });
  vm.runInContext(waitFnSrc + '\nthis.waitVisibleImagesDecoded = waitVisibleImagesDecoded;', ctx1);
  const p1 = ctx1.waitVisibleImagesDecoded();
  assert.equal(listeners.load.size, 1);
  assert.equal(listeners.error.size, 1);
  // Trigger load
  for (const fn of [...listeners.load]) fn();
  await p1;
  assert.equal(listeners.load.size, 0, 'load listener removed');
  assert.equal(listeners.error.size, 0, 'error listener removed (no leak)');

  // Stalled image resolves via timeout
  const timers2 = [];
  const ctx2 = vm.createContext({
    currentTime: 18,
    document: { getElementById: (id) => (id === 'mapLiveImg' ? imgStall : null) },
    setTimeout: (fn) => { timers2.push(fn); return 1; },
    clearTimeout: () => {},
  });
  vm.runInContext(waitFnSrc + '\nthis.waitVisibleImagesDecoded = waitVisibleImagesDecoded;', ctx2);
  const p2 = ctx2.waitVisibleImagesDecoded();
  assert.equal(timers2.length, 1, 'Bounded timeout scheduled');
  timers2[0]();
  await p2;

  // Test ensureAudio with throwing AudioContext and rejecting resume
  const ctx3 = vm.createContext({
    soundOn: true,
    audioCtx: null,
    window: { AudioContext: function () { throw new Error('no audio device'); } },
  });
  vm.runInContext(ensureAudioSrc + '\nthis.ensureAudio = ensureAudio;', ctx3);
  assert.equal(ctx3.ensureAudio(), null);
  assert.equal(ctx3.soundOn, false, 'soundOn gracefully disabled on AudioContext throw');

  let caughtReject = false;
  const ctx4 = vm.createContext({
    soundOn: true,
    audioCtx: {
      state: 'suspended',
      resume: () => ({ catch: (fn) => { caughtReject = typeof fn === 'function'; return Promise.resolve(); } }),
    },
    window: {},
  });
  vm.runInContext(ensureAudioSrc + '\nthis.ensureAudio = ensureAudio;', ctx4);
  ctx4.ensureAudio();
  assert.equal(caughtReject, true, 'resume() rejection must have .catch attached');
});

test('AUD-737: docs/demo/showcase-pilot-40s-ru.html cancels previous requestAnimationFrame on pause/restart', () => {
  const html = readRepo('docs/demo/showcase-pilot-40s-ru.html');
  const block = extractBlock(html, /\/\/ Interactive player mode controls/, /(?:const\s+scrubEl\s*=\s*)?document\.getElementById\('timeScrub'\)/);
  let nextId = 1;
  const scheduled = new Map();
  const cancelled = [];
  let clickHandler = null;
  const btn = {
    textContent: '',
    addEventListener(ev, fn) { if (ev === 'click') clickHandler = fn; },
  };
  const ctx = vm.createContext({
    isCapture: false,
    DURATION: 40,
    currentTime: 0,
    applyTime(t) { this.currentTime = t; },
    document: { getElementById: () => btn },
    window: {
      requestAnimationFrame(fn) { const id = nextId++; scheduled.set(id, fn); return id; },
      cancelAnimationFrame(id) { cancelled.push(id); scheduled.delete(id); },
    },
  });
  vm.runInContext(block + '}', ctx);
  assert.ok(clickHandler, 'btnPlayPause click handler wired');

  // Play -> Pause -> Play within same frame
  clickHandler(); // play -> schedules id 1
  clickHandler(); // pause -> cancels id 1
  clickHandler(); // play -> schedules id 2
  assert.deepEqual(cancelled, [1], 'Prior rAF must be cancelled on pause');
  assert.equal(scheduled.size, 1, 'Only one active rAF loop should remain');
});

// =========================================================================
// AUD-751, AUD-484, AUD-487, AUD-752, AUD-485, AUD-486: 02-telemetry-cards.js
// =========================================================================
test('AUD-751: flushPendingStateUpdates surfaces error when patch1 fails while patch2 is queued', async () => {
  const src = readRepo('sidecars/panel/ui-src/js/02-telemetry-cards.js');
  const block = extractBlock(src, /function mergeStatePatches\(/, /\n\s*let _agentModeLastAdvisor/);

  const statuses = [];
  let callNum = 0;
  let releaseFirst;
  const firstPending = new Promise((r) => { releaseFirst = r; });

  const ctx = vm.createContext({
    currentState: { a: 1, b: 1 },
    lastPayloadCache: { state: { a: 1, b: 1 } },
    _pendingUpdatePatch: null,
    _updateBatchWaiters: [],
    _batchRollbackSnap: null,
    _updateFlushInFlight: false,
    cloneRollbackSnap: (s) => ({ ...s }),
    invalidateInFlightTelemetryPoll: () => {},
    normalizePanelFullTab: (x) => x,
    renderPayload: (p) => { ctx.currentState = p.state; },
    flashStatus: (msg) => { statuses.push(msg); },
    L: (_ru, en) => en,
    console: { error: () => {} },
    panelFetch: async (_url, opts) => {
      callNum++;
      if (callNum === 1) {
        await firstPending;
        return { ok: false, status: 500 };
      }
      const sent = JSON.parse(opts.body);
      return { ok: true, status: 200, json: async () => ({ ok: true, state: { a: 1, ...sent } }) };
    },
  });
  vm.runInContext(block + '\nthis.updateState = updateState;', ctx);

  const p1 = ctx.updateState({ a: 2 });
  const p2 = ctx.updateState({ b: 2 });
  releaseFirst();
  const [ok1, ok2] = await Promise.all([p1, p2]);
  assert.equal(ok1, false);
  assert.equal(ok2, true);
  assert.ok(statuses.some((m) => /Save error|Failed/i.test(m)), 'Failed patch1 must report error via flashStatus');
  assert.equal(statuses[statuses.length - 1].includes('Saved to router-state.json ✓'), false, 'Trailing success must not display misleading Saved ✓ after earlier failure');
});

test('AUD-484: togglePanelTheme reverts currentState, DOM, and localStorage when updateState fails', async () => {
  const src = readRepo('sidecars/panel/ui-src/js/02-telemetry-cards.js');
  const block = extractBlock(src, /function togglePanelTheme\(/, /\n\s*try \{\s*\r?\n\s*applyPanelThemeDom/);

  const applied = [];
  const storage = new Map([['k', 'glass_teal']]);
  let capturedBeforeMutate = null;
  const ctx = vm.createContext({
    currentState: { panelTheme: 'glass_teal' },
    _activePanelTheme: 'glass_teal',
    normalizeUiTheme: (v) => (v === 'swiss_mono_light' ? 'swiss_mono_light' : 'glass_teal'),
    applyPanelThemeDom: (theme, syncStorage) => {
      ctx._activePanelTheme = theme;
      applied.push({ theme, syncStorage });
      if (syncStorage) storage.set('k', theme);
    },
    updateState: async (patch) => {
      capturedBeforeMutate = ctx.currentState.panelTheme;
      return false; // simulate failed /api/update
    },
    flashStatus: () => {},
    L: (_ru, en) => en,
  });
  vm.runInContext(block + '\nthis.togglePanelTheme = togglePanelTheme;', ctx);

  ctx.togglePanelTheme();
  await new Promise((r) => setTimeout(r, 10));
  assert.equal(capturedBeforeMutate, 'glass_teal', 'currentState.panelTheme must not be pre-mutated before updateState snapshots rollback');
  assert.equal(ctx._activePanelTheme, 'glass_teal', 'DOM theme must revert to glass_teal on failure');
  assert.equal(storage.get('k'), 'glass_teal', 'localStorage must remain reverted to glass_teal on failure');
});

test('AUD-487 & AUD-752: showTurnDiff and clearVictoryRecipes surface HTTP/API and network errors via flashStatus', async () => {
  const src = readRepo('sidecars/panel/ui-src/js/02-telemetry-cards.js');
  const diffFn = extractBlock(src, /async function showTurnDiff\(/, /\n\s*async function worktreeAction/);
  const clearFn = extractBlock(src, /async function clearVictoryRecipes\(/, /\n\s*async function addFederatedPeer/);

  const statuses = [];
  let mode = 'http500';
  const ctx = vm.createContext({
    _activeTurnDiffPreview: null,
    lastPayloadCache: {},
    renderCheckpoints: () => {},
    renderKnowledgeHub: () => {},
    flashStatus: (m) => statuses.push(m),
    L: (_ru, en) => en,
    panelFetch: async () => {
      if (mode === 'throw') throw new Error('offline');
      return { ok: false, status: 500, json: async () => ({ ok: false, error: 'backend_err' }) };
    },
  });
  vm.runInContext(diffFn + '\n' + clearFn + '\nthis.showTurnDiff=showTurnDiff;this.clearVictoryRecipes=clearVictoryRecipes;', ctx);

  await ctx.showTurnDiff('t1');
  await ctx.clearVictoryRecipes();
  mode = 'throw';
  await ctx.showTurnDiff('t1');
  await ctx.clearVictoryRecipes();
  assert.equal(statuses.length, 4, 'All 4 failure paths must surface flashStatus feedback');
  assert.ok(statuses[0].includes('backend_err'));
  assert.ok(statuses[1].includes('backend_err'));
  assert.ok(/Error/i.test(statuses[2]));
  assert.ok(/Error/i.test(statuses[3]));
});

test('AUD-485: resetComboCooldowns updates _lastQuotaPacerSnap and lastPayloadCache.quotaPacer', async () => {
  const src = readRepo('sidecars/panel/ui-src/js/02-telemetry-cards.js');
  const fn = extractBlock(src, /async function resetComboCooldowns\(/, /\n\s*function renderGatesStatusData/);

  const freshQp = { combo: { selected: 'Hydrogen', activeCooldowns: [], skippedOnCooldown: [] } };
  const ctx = vm.createContext({
    _lastQuotaPacerSnap: { combo: { selected: 'Hydrogen', activeCooldowns: ['a'] } },
    lastPayloadCache: { quotaPacer: { combo: { selected: 'Hydrogen', activeCooldowns: ['a'] } } },
    invalidateInFlightTelemetryPoll: () => {},
    renderWiretapAndQuota: () => {},
    flashStatus: () => {},
    L: (_ru, en) => en,
    panelFetch: async () => ({ ok: true, json: async () => ({ ok: true, quotaPacer: freshQp }) }),
  });
  vm.runInContext(fn + '\nthis.resetComboCooldowns = resetComboCooldowns;', ctx);
  await ctx.resetComboCooldowns();
  assert.deepEqual(ctx._lastQuotaPacerSnap, freshQp);
  assert.deepEqual(ctx.lastPayloadCache.quotaPacer, freshQp);
});

test('AUD-486: _graphDebtReqSeq prevents stale /api/graph response from overwriting /api/debt or reopening closed drawer', async () => {
  const src = readRepo('sidecars/panel/ui-src/js/02-telemetry-cards.js');
  const block = [
    'let _graphDebtReqSeq = 0;',
    extractJsFunction(src, 'function closeGraphDebtDrawer('),
    extractJsFunction(src, 'function renderGraphifyData('),
    extractJsFunction(src, 'async function loadGraphifyOverview('),
    extractJsFunction(src, 'function renderShortcutDebtData('),
    extractJsFunction(src, 'async function loadShortcutDebt('),
  ].join('\n');

  let resolveGraph;
  const graphPending = new Promise((r) => { resolveGraph = r; });
  const drawer = { style: { display: 'none' }, innerHTML: '' };
  const ctx = vm.createContext({
    _lastGraphDebtKind: '',
    _lastGraphifyData: null,
    _lastShortcutDebtData: null,
    document: { getElementById: (id) => (id === 'graphDebtDrawer' ? drawer : null) },
    syncGraphDebtButtonsActiveState: () => {},
    escapeHtml: (s) => String(s),
    flashStatus: () => {},
    L: (_ru, en) => en,
    panelFetch: async (url) => {
      if (url === '/api/graph') {
        await graphPending;
        return { ok: true, json: async () => ({ ok: true, modularityQ: 0.5, clusters: [], fileCount: 1 }) };
      }
      return { ok: true, json: async () => ({ ok: true, items: [], scannedFiles: 10 }) };
    },
  });
  vm.runInContext(block + '\nthis.loadGraphifyOverview=loadGraphifyOverview;this.loadShortcutDebt=loadShortcutDebt;this.closeGraphDebtDrawer=closeGraphDebtDrawer;', ctx);

  const pGraph = ctx.loadGraphifyOverview();
  await ctx.loadShortcutDebt();
  assert.equal(ctx._lastGraphDebtKind, 'debt');
  const debtHtml = drawer.innerHTML;
  resolveGraph();
  await pGraph;
  assert.equal(ctx._lastGraphDebtKind, 'debt', 'Late /api/graph must not clobber debt kind');
  assert.equal(drawer.innerHTML, debtHtml, 'Late /api/graph must not overwrite debt drawer');
});

// =========================================================================
// AUD-489 & AUD-490: 03-hardware-gpu.js
// =========================================================================
test('AUD-489: cancelGpuCascadePull surfaces HTTP/API/network failures via flashStatus', async () => {
  const src = readRepo('sidecars/panel/ui-src/js/03-hardware-gpu.js');
  const fn = extractBlock(src, /async function cancelGpuCascadePull\(/, /\n\s*let _gpuInstallActiveUi/);

  const statuses = [];
  let mode = 'err403';
  const ctx = vm.createContext({
    renderGpuCascadePullStatus: () => {},
    flashStatus: (m) => statuses.push(m),
    L: (_ru, en) => en,
    panelFetch: async () => {
      if (mode === 'throw') throw new Error('ECONNREFUSED');
      if (mode === 'apiFalse') return { ok: true, status: 200, json: async () => ({ ok: false, error: 'no active job' }) };
      return { ok: false, status: 403, json: async () => ({ ok: false, error: 'forbidden' }) };
    },
  });
  vm.runInContext(fn + '\nthis.cancelGpuCascadePull = cancelGpuCascadePull;', ctx);

  await ctx.cancelGpuCascadePull();
  mode = 'apiFalse';
  await ctx.cancelGpuCascadePull();
  mode = 'throw';
  await ctx.cancelGpuCascadePull();
  assert.equal(statuses.length, 3);
  assert.ok(statuses[0].includes('forbidden'));
  assert.ok(statuses[1].includes('no active job'));
  assert.ok(statuses[2].includes('ECONNREFUSED'));
});

test('AUD-490: syncGpuModelSelects normalizes loadedMap keys via normPanelOllamaTag', () => {
  const src = readRepo('sidecars/panel/ui-src/js/03-hardware-gpu.js');
  const normFn = extractBlock(src, /function normPanelOllamaTag\(/, /\n\s*function estimateClientModelVramMb/);
  const estFn = extractBlock(src, /function estimateClientModelVramMb\(/, /\n\s*function computeClientVramFit/);
  const syncFn = extractBlock(src, /function syncGpuModelSelects\(/, /\n\s*function canSendToSidecarChat/);

  const optionsCreated = [];
  const selChat = {
    attrs: {},
    innerHTML: '',
    value: '',
    getAttribute(k) { return this.attrs[k]; },
    setAttribute(k, v) { this.attrs[k] = v; },
    appendChild(opt) { optionsCreated.push(opt); },
  };
  const ctx = vm.createContext({
    _openCustomSelectId: '',
    document: {
      activeElement: null,
      getElementById: (id) => (id === 'sel-gpuChatModel' ? selChat : null),
      createElement: () => ({ dataset: {}, value: '', textContent: '' }),
    },
    isOllamaEmbedModelName: () => false,
    getUiLanguage: () => 'en',
    syncCustomSelectDisplay: () => {},
    syncCustomSelectTrigger: () => {},
    L: (_ru, en) => en,
  });
  vm.runInContext(normFn + '\n' + estFn + '\n' + syncFn + '\nthis.syncGpuModelSelects = syncGpuModelSelects;', ctx);

  ctx.syncGpuModelSelects(
    { gpuChatModel: 'qwen3' },
    {},
    { running: true, downloadedModels: [{ name: 'QWEN3:LATEST', sizeGb: 5.0 }] },
    { loadedModels: [{ name: 'qwen3:latest', vramMb: 4096 }] },
    { chatVramBudgetMb: 6000, capGb: 8 }
  );
  const optTagged = optionsCreated.find((o) => o.value === 'QWEN3:LATEST');
  assert.equal(optionsCreated.length, 2, 'Tagless qwen3 must deduplicate onto canonical installed QWEN3:LATEST (plus Disabled option)');
  assert.equal(optionsCreated[0].value, 'disabled', 'First option must be Disabled sentinel');
  assert.equal(selChat.value, 'QWEN3:LATEST', 'Dropdown must select canonical installed QWEN3:LATEST');
  assert.ok(optTagged && optTagged.textContent.includes('VRAM 4.0 GB'), 'Mixed-case QWEN3:LATEST must match qwen3:latest in VRAM');

  // When not present in downloadedModels, bare currentVal still normalizes against loadedMap
  optionsCreated.length = 0;
  ctx.syncGpuModelSelects(
    { gpuChatModel: 'qwen3' },
    {},
    { running: true, downloadedModels: [] },
    { loadedModels: [{ name: 'qwen3:latest', vramMb: 4096 }] },
    { chatVramBudgetMb: 6000, capGb: 8 }
  );
  const optBare = optionsCreated.find((o) => o.value === 'qwen3');
  assert.ok(optBare && optBare.textContent.includes('VRAM 4.0 GB'), 'Bare qwen3 must match qwen3:latest in VRAM');

  // Un-downloaded catalog models appear as muted downloadable options without duplicating installed ones
  optionsCreated.length = 0;
  ctx.syncGpuModelSelects(
    { gpuChatModel: 'qwen3.5:9b' },
    {},
    { running: true, downloadedModels: [{ name: 'qwen3.5:9b', sizeGb: 6.1 }] },
    { loadedModels: [] },
    { chatVramBudgetMb: 8192, capGb: 8 },
    {
      chatModels: [
        { tag: 'qwen3.5:9b', approxDiskGb: 5.5, estVramMb: 5600, labelEn: 'Qwen 3.5 9B' },
        { tag: 'gemma4:12b', approxDiskGb: 8.0, estVramMb: 8900, labelEn: 'Gemma 4 12B' },
      ],
      embedModels: [],
    }
  );
  const installedQwen = optionsCreated.filter((o) => o.value === 'qwen3.5:9b');
  const catalogGemma = optionsCreated.find((o) => o.value === 'gemma4:12b');
  assert.equal(installedQwen.length, 1, 'Installed model must not be duplicated from catalog');
  assert.equal(installedQwen[0].dataset.catalog, undefined);
  assert.ok(catalogGemma, 'Un-downloaded catalog model must be appended to select');
  assert.equal(catalogGemma.dataset.catalog, '1');
  assert.equal(catalogGemma.dataset.pullKey, 'gpuChatModel');
  assert.equal(catalogGemma.dataset.size, '~8.0 GB');
  assert.equal(catalogGemma.dataset.overCap, '> 8 GB');
});

// =========================================================================
// AUD-492 & AUD-756: 04-sentinel-layout.js
// =========================================================================
test('AUD-492: runSentinelNow & clearSentinelFindings reset _sentinelActionBusy and drop stale results on workspace epoch change', async () => {
  const src = readRepo('sidecars/panel/ui-src/js/04-sentinel-layout.js');
  const head = extractBlock(src, /let _sentinelActionBusy = false;/, /\n\s*\/\/ Hybrid A\+B\+C/);
  const runClear = extractBlock(src, /async function runSentinelNow\(/, /\n\s*function sendSentinelToComposer/);

  let wsEpoch = 1;
  let resolveFetch;
  const fetchPending = new Promise((r) => { resolveFetch = r; });
  let renderedCount = 0;

  const ctx = vm.createContext({
    getWsEpochSafe: () => wsEpoch,
    invalidateInFlightTelemetryPoll: () => {},
    lastPayloadCache: { sentinel: { old: true } },
    currentState: {},
    renderSentinelStatus: () => { renderedCount++; },
    flashStatus: () => {},
    L: (_ru, en) => en,
    console: { error: () => {} },
    panelFetch: async () => {
      await fetchPending;
      return { ok: true, json: async () => ({ ok: true, sentinel: { staleWs: true } }) };
    },
  });
  vm.runInContext(head + '\n' + runClear + '\nthis.runSentinelNow=runSentinelNow;this.isBusy=()=>_sentinelActionBusy;', ctx);

  const p = ctx.runSentinelNow();
  assert.equal(ctx.isBusy(), true);
  wsEpoch = 2; // workspace switched without resetSentinelTransientState
  const rendersBeforeResolve = renderedCount;
  resolveFetch();
  await p;
  assert.equal(ctx.isBusy(), false, '_sentinelActionBusy must be reset on stale workspace epoch');
  assert.equal(ctx.lastPayloadCache.sentinel.staleWs, undefined, 'Stale sentinel payload must not mutate cache');
  assert.equal(renderedCount, rendersBeforeResolve, 'Stale sentinel payload must not render');
});

test('AUD-756: setDebugLogMode ignores out-of-order stale mode responses', async () => {
  const src = readRepo('sidecars/panel/ui-src/js/04-sentinel-layout.js');
  const fn = extractBlock(src, /let _debugModeOpSeq = 0;/, /\n\s*async function setDebugLogFilter/);

  let resolveFirst;
  const firstPending = new Promise((r) => { resolveFirst = r; });
  const feedback = [];
  let refreshCount = 0;

  const ctx = vm.createContext({
    _debugLastError: '',
    _debugLastStatus: null,
    currentState: { debugLogMode: 'error' },
    formatPanelApiHttpError: () => 'err',
    setDebugActionFeedback: (m) => feedback.push(m),
    renderDebugLogModal: () => {},
    refreshDebugLogStatus: async () => { refreshCount++; },
    L: (_ru, en) => en,
    panelFetch: async (_u, opts) => {
      const { mode } = JSON.parse(opts.body);
      if (mode === 'verbose') {
        await firstPending;
        return { ok: true, json: async () => ({ ok: true, mode: 'verbose', status: { mode: 'verbose' } }) };
      }
      return { ok: true, json: async () => ({ ok: true, mode: 'off', status: { mode: 'off' } }) };
    },
  });
  vm.runInContext(fn + '\nthis.setDebugLogMode = setDebugLogMode;', ctx);

  const p1 = ctx.setDebugLogMode('verbose');
  const p2 = ctx.setDebugLogMode('off');
  await p2;
  assert.equal(ctx.currentState.debugLogMode, 'off');
  resolveFirst();
  await p1;
  assert.equal(ctx.currentState.debugLogMode, 'off', 'Late verbose response must not clobber newer off mode');
  assert.equal(refreshCount, 1, 'Stale response must not trigger refreshDebugLogStatus');
});

// =========================================================================
// AUD-495 & AUD-494: 04b-guard-dock.js
// =========================================================================
test('AUD-495: uninitialized Shield fallback shows neutral Not scanned yet state instead of Grade A + audit failed', () => {
  const src = readRepo('sidecars/panel/ui-src/js/04b-guard-dock.js');
  const computeFn = extractBlock(src, /function gdGetComputedBuckets\(/, /\n\s*function gdFormatCount/);
  const tooltipFn = extractBlock(src, /function gdBuildTabTooltip\(/, /\n\s*function syncFullGuardActivePill/);

  const ctx = vm.createContext({
    _lastGuardPulse: null,
    lastPayloadCache: null,
    _lastNormalizedSentinelFindings: [],
    _lastSentinelAlertCounts: { errs: 0, warns: 0, bugbot: 0 },
    _latestWiretapFault: null,
    L: (_ru, en) => en,
  });
  vm.runInContext(computeFn + '\n' + tooltipFn + '\nthis.gdGetComputedBuckets=gdGetComputedBuckets;this.gdBuildTabTooltip=gdBuildTabTooltip;', ctx);

  const buckets = ctx.gdGetComputedBuckets();
  assert.equal(buckets.shield.uninitialized, true);
  assert.notEqual(buckets.shield.grade, 'A');
  const tip = ctx.gdBuildTabTooltip('shield', buckets);
  assert.match(tip, /awaiting initial scan/i);
  assert.doesNotMatch(tip, /grade A/i);
  assert.match(src, /AgentShield · Not scanned yet/);
});

test('AUD-494: runGuardAudit bumps _gdPulseReqSeq so earlier refreshGuardPulseSilent cannot overwrite fresh audit', async () => {
  const src = readRepo('sidecars/panel/ui-src/js/04b-guard-dock.js');
  const block = extractBlock(src, /async function runGuardAudit\(/, /\n\s*async function evolveAllInstinctsFromDock/);

  let resolveSilent;
  const silentPending = new Promise((r) => { resolveSilent = r; });
  const freshPulse = { shield: { checked: true, score: 100, grade: 'A' } };
  const stalePulse = { shield: { checked: true, score: 50, grade: 'D' } };

  const ctx = vm.createContext({
    _gdAuditBusy: false,
    _gdResetEpoch: 1,
    _gdPulseReqSeq: 0,
    _lastGuardPulse: null,
    _gdActiveTab: { full: 'bugs' },
    GUARD_TABS: ['bugs', 'shield', 'instincts', 'risks', 'env'],
    lastPayloadCache: {},
    currentState: {},
    closeAllGuardMenus: () => {},
    syncGuardScanButtons: () => {},
    renderGuardDock: (p) => { ctx._lastGuardPulse = p; },
    flashStatus: () => {},
    L: (_ru, en) => en,
    console: { error: () => {} },
    panelFetch: async (url) => {
      if (url.startsWith('/api/guard-pulse')) {
        await silentPending;
        return { ok: true, json: async () => ({ ok: true, guardPulse: stalePulse }) };
      }
      return { ok: true, json: async () => ({ ok: true, guardPulse: freshPulse }) };
    },
  });
  vm.runInContext(block + '\nthis.runGuardAudit=runGuardAudit;this.refreshGuardPulseSilent=refreshGuardPulseSilent;', ctx);

  const pSilent = ctx.refreshGuardPulseSilent(true);
  await ctx.runGuardAudit('all');
  assert.deepEqual(ctx._lastGuardPulse, freshPulse);
  resolveSilent();
  await pSilent;
  assert.deepEqual(ctx._lastGuardPulse, freshPulse, 'Earlier silent pulse must not overwrite newer runGuardAudit result');
});

// =========================================================================
// AUD-499, AUD-501, AUD-498, AUD-500: 05-progress-hud.js
// =========================================================================
test('AUD-499: resetStaleProgressChats reports error instead of success toast on failed /api/hud response', async () => {
  const src = readRepo('sidecars/panel/ui-src/js/05-progress-hud.js');
  const fn = extractBlock(src, /async function resetStaleProgressChats\(/, /\n\s*function agDoesTaskMatchWorkspaceFilter/);

  const statuses = [];
  let failThrow = false;
  const ctx = vm.createContext({
    _agPinnedCompletedTask: null,
    _agLastTrackedChatsByCid: Object.create(null),
    _selectedWorkspaceMode: '__auto__',
    _autoWorkspaceResolved: '',
    _activeWorkspaceResolved: '',
    renderTaskProgressAndHud: () => {},
    flashStatus: (m) => statuses.push(m),
    L: (_ru, en) => en,
    panelFetch: async () => {
      if (failThrow) throw new Error('network down');
      return { ok: false, status: 500, json: async () => ({ ok: false, error: 'hud failed' }) };
    },
  });
  vm.runInContext(fn + '\nthis.resetStaleProgressChats = resetStaleProgressChats;', ctx);

  await ctx.resetStaleProgressChats();
  failThrow = true;
  await ctx.resetStaleProgressChats();
  assert.equal(statuses.length, 2);
  assert.equal(statuses.some((m) => m.includes('Progress cards cleared ✓')), false);
  assert.ok(statuses[0].includes('hud failed'));
  assert.ok(statuses[1].includes('network down'));
});

test('AUD-501 & AUD-498: agArchiveCompletedChat uses static Russian fallback and clearRecentCompletedTasks prevents immediate re-archive', () => {
  const src = readRepo('sidecars/panel/ui-src/js/05-progress-hud.js');
  const archiveBlock = extractBlock(src, /const _agClearedCompletedKeys = new Set\(\);/, /\n\s*function renderRecentCompletedUi/);
  const clearFn = extractBlock(src, /function clearRecentCompletedTasks\(/, /\n\s*let _agChatsStackFadeRaf/);

  const completedChat = {
    conversationId: 'cid-1',
    status: 'completed',
    percent: 100,
    completedAt: Date.now() - 1000,
    topicLabel: '',
    stepTitle: '',
  };
  const ctx = vm.createContext({
    _agRecentCompletedTasks: [],
    _agPinnedCompletedTask: null,
    AG_RECENT_COMPLETED_MAX: 10,
    _agLastProgressPayload: { activeChats: [completedChat] },
    closeRecentCompletedPopover: () => {},
    renderTaskProgressAndHud(p) {
      for (const c of (p.activeChats || [])) {
        if (c.status === 'completed') ctx.agArchiveCompletedChat(c);
      }
    },
    L: (_ru, en) => en, // EN mode active!
  });
  vm.runInContext(archiveBlock + '\n' + clearFn + '\nthis.agArchiveCompletedChat=agArchiveCompletedChat;this.clearRecentCompletedTasks=clearRecentCompletedTasks;', ctx);

  const archived = ctx.agArchiveCompletedChat(completedChat);
  assert.equal(archived.title, 'Задача завершена', 'Russian title field must stay Russian even when UI is in EN mode');
  assert.equal(archived.titleEn, 'Task completed');
  assert.equal(ctx._agRecentCompletedTasks.length, 1);

  ctx.clearRecentCompletedTasks();
  assert.equal(ctx._agRecentCompletedTasks.length, 0, 'Cleared completed task still in activeChats must not re-archive');

  // A newer completion later still archives normally
  const newerChat = { conversationId: 'cid-1', status: 'completed', percent: 100, completedAt: Date.now() + 5000 };
  const archived2 = ctx.agArchiveCompletedChat(newerChat);
  assert.ok(archived2, 'Newer completed task must still archive');
  assert.equal(ctx._agRecentCompletedTasks.length, 1);
});

test('AUD-500: cleanupChatRowAnimState removes parent and descendant subagent animation state', () => {
  const src = readRepo('sidecars/panel/ui-src/js/05-progress-hud.js');
  const helper = extractBlock(src, /function cleanupChatRowAnimState\(/, /\n\s*\/\/ Always keep at least 1 stable status-bar capsule/);

  const cancelled = [];
  const ctx = vm.createContext({
    cancelChatPctAnim: (k) => cancelled.push(k),
    _agDisplayedPctByChat: { 'chat-1': 80, 'sub:sub-a': 45, 'sub:sub-b': 90, 'chat-2': 50 },
    _agExpandedSubagentsByChat: { 'chat-1': true },
    _agExpandedBgTasksByChat: { 'chat-1': true },
    _agShowAllBgTasksByChat: { 'chat-1': true },
    _agExpandedStepsByChat: { 'chat-1': new Set(['1']) },
  });
  vm.runInContext(helper + '\nthis.cleanupChatRowAnimState = cleanupChatRowAnimState;', ctx);

  const fakeNode = {
    querySelectorAll: () => [
      { getAttribute: () => 'sub-a' },
      { getAttribute: () => 'sub-b' },
    ],
  };
  ctx.cleanupChatRowAnimState(fakeNode, 'chat-1');
  assert.deepEqual(cancelled, ['chat-1', 'sub:sub-a', 'sub:sub-b']);
  assert.equal(ctx._agDisplayedPctByChat['chat-1'], undefined);
  assert.equal(ctx._agDisplayedPctByChat['sub:sub-a'], undefined);
  assert.equal(ctx._agDisplayedPctByChat['sub:sub-b'], undefined);
  assert.equal(ctx._agDisplayedPctByChat['chat-2'], 50, 'Unrelated chat state untouched');
});

// =========================================================================
// AUD-506, AUD-504, AUD-505: 06-smart-composer.js
// =========================================================================
test('AUD-506 & AUD-504: sendSmartComposer validates post-Grill-Me length & loadSmartComposerContext guards stale workspace chips', async () => {
  const src = readRepo('sidecars/panel/ui-src/js/06-smart-composer.js');
  const block = extractBlock(src, /async function sendSmartComposer\(/, /\n\s*function cancelComposerAtSuggest/);

  const inputEl = { value: 'x'.repeat(31970), style: {}, focus: () => {} };
  let enqueued = 0;
  let wsEpoch = 1;
  let resolveSlow;
  const slowPending = new Promise((r) => { resolveSlow = r; });
  const renderedChips = [];

  const ctx = vm.createContext({
    _composerGrillArmed: true,
    _smartReqSeq: 0,
    _smartGhostText: '',
    _smartGhostSource: '',
    _smartLastDraft: '',
    document: { getElementById: (id) => (id === 'smartComposerInput' ? inputEl : null) },
    isRu: () => false,
    L: (_ru, en) => en,
    flashComposerStatus: () => {},
    syncComposerGrillToggleUi: () => {},
    cancelSmartComposerPendingRequests: () => {},
    updateComposerEngineBadge: () => {},
    renderSmartComposerMirror: () => {},
    enqueueSmartComposerMessage: () => { enqueued++; },
    getPanelWorkspaceEpoch: () => wsEpoch,
    renderSmartComposerChips: (c) => renderedChips.push(c),
    panelFetch: async () => {
      if (wsEpoch === 1) {
        await slowPending;
        return { ok: true, json: async () => ({ ok: true, chips: ['OLD_WS'] }) };
      }
      return { ok: true, json: async () => ({ ok: true, chips: ['NEW_WS'] }) };
    },
  });
  vm.runInContext(block + '\nthis.sendSmartComposer=sendSmartComposer;this.loadSmartComposerContext=loadSmartComposerContext;', ctx);

  await ctx.sendSmartComposer();
  assert.equal(enqueued, 0, 'Combined Grill-Me prompt > 32000 chars must be rejected client-side');
  assert.equal(ctx._composerGrillArmed, true, 'Grill-Me toggle must remain armed on length rejection');
  assert.equal(inputEl.value.length, 31970, 'User draft must not be cleared on length rejection');

  // AUD-504 stale workspace chip guard
  const pOld = ctx.loadSmartComposerContext();
  wsEpoch = 2;
  await ctx.loadSmartComposerContext();
  resolveSlow();
  await pOld;
  assert.deepEqual(renderedChips, [['NEW_WS']], 'Stale workspace chips must be ignored');
});

test('AUD-505: toggleComposerVoice isolates onend/onerror per instance and guards async onresult against newer drafts', async () => {
  const src = readRepo('sidecars/panel/ui-src/js/06-smart-composer.js');
  const block = extractBlock(src, /let _composerVoiceSeq = 0;/, /\n\s*function initSmartComposerWidget/);

  const instances = [];
  class FakeRec {
    constructor() { instances.push(this); }
    start() {}
    stop() {}
  }
  const btn = {
    classes: new Set(),
    classList: {
      add(c) { btn.classes.add(c); },
      remove(c) { btn.classes.delete(c); },
    },
  };
  const inputEl = { value: '' };
  let resolveStruct;
  const structPending = new Promise((r) => { resolveStruct = r; });
  const appliedChips = [];

  const ctx = vm.createContext({
    _composerVoiceRec: null,
    _smartReqSeq: 0,
    window: { SpeechRecognition: FakeRec },
    document: {
      getElementById: (id) => (id === 'btnVoiceComposer' ? btn : (id === 'smartComposerInput' ? inputEl : null)),
    },
    isRu: () => false,
    L: (_ru, en) => en,
    flashComposerStatus: () => {},
    applyComposerChip: (t) => appliedChips.push(t),
    panelFetch: async () => {
      await structPending;
      return { ok: true, json: async () => ({ ok: true, structuredPrompt: 'VOICE_TEXT' }) };
    },
  });
  vm.runInContext(block + '\nthis.toggleComposerVoice = toggleComposerVoice;', ctx);

  ctx.toggleComposerVoice(); // start rec1
  const rec1 = instances[0];
  ctx.toggleComposerVoice(); // stop rec1
  ctx.toggleComposerVoice(); // start rec2 before rec1.onend fires
  const rec2 = instances[1];
  rec1.onend(); // stale onend from rec1
  assert.equal(ctx._composerVoiceRec, rec2, 'Delayed rec1.onend must not clear rec2');
  assert.equal(btn.classes.has('active'), true, 'Delayed rec1.onend must not remove active class for rec2');

  // Trigger onresult on rec2, then user edits inputEl before /api/composer/voice-structure resolves
  const pRes = rec2.onresult({ results: [[{ transcript: 'hello' }]] });
  inputEl.value = 'user typed manually';
  resolveStruct();
  await pRes;
  assert.deepEqual(appliedChips, [], 'Stale voice-structure response must not overwrite newer user draft');
});

// =========================================================================
// AUD-507, AUD-509, AUD-508: 07-project-graph.js
// =========================================================================
test('AUD-507, AUD-509 & AUD-508: pgAppendWorkspaceParam sends __auto__, sub-threshold pointermove skips teleport, pgClearAiChat aborts', () => {
  const src = readRepo('sidecars/panel/ui-src/js/07-project-graph.js');
  const wsBlock = extractBlock(src, /function pgGetEffectiveWorkspaceRoot\(/, /\n\s*function pgSyncStandaloneUrlParam/);
  const clearBlock = extractBlock(src, /function pgClearAiChat\(/, /\n\s*function pgCloseAiChat/);

  // AUD-507
  const ctxWs = vm.createContext({ pgState: { workspaceRoot: '' } });
  vm.runInContext(wsBlock + '\nthis.pgAppendWorkspaceParam = pgAppendWorkspaceParam;', ctxWs);
  const pAuto = new URLSearchParams();
  ctxWs.pgAppendWorkspaceParam(pAuto);
  assert.equal(pAuto.get('rootDir'), '__auto__');
  ctxWs.pgState.workspaceRoot = 'C:\\RepoA';
  const pPinned = new URLSearchParams();
  ctxWs.pgAppendWorkspaceParam(pPinned);
  assert.equal(pPinned.get('rootDir'), 'C:\\RepoA');

  // AUD-509
  assert.match(src, /if \(Math\.abs\(dx\) > 2 \|\| Math\.abs\(dy\) > 2\) pgState\.dragMoved = true;\r?\n\s*if \(!pgState\.dragMoved\) return;/);

  // AUD-508
  let abortOpts = null;
  const ctxClear = vm.createContext({
    pgAbortActiveAiRequest: (o) => { abortOpts = o; },
    pgClearAiMapOverlay: () => {},
    pgRenderAiChatBox: () => {},
  });
  vm.runInContext(clearBlock + '\nthis.pgClearAiChat = pgClearAiChat;', ctxClear);
  ctxClear.pgClearAiChat();
  assert.equal(abortOpts && abortOpts.clearHistory, true);
});

// =========================================================================
// AUD-512 & AUD-511: 07b-project-graph-lenses.js
// =========================================================================
test('AUD-512: pgComputeTransitiveBlast computes tokens in O(N) using rawNodeMap', () => {
  const src = readRepo('sidecars/panel/ui-src/js/07b-project-graph-lenses.js');
  const estFn = extractBlock(src, /function pgGetNodeEstTokens\(/, /\n\s*function pgFormatTokenEstimate/);
  const blastFn = extractBlock(src, /function pgComputeTransitiveBlast\(/, /\n\s*function pgGetHotspotColor/);

  const N = 4000;
  const nodes = [];
  const edges = [];
  for (let i = 0; i < N; i++) {
    nodes.push({ id: `f${i}.js`, estTokens: 100 });
    if (i > 0) edges.push({ source: `f${i}.js`, target: 'f0.js' });
  }
  const ctx = vm.createContext({
    pgState: {
      rawGraphData: { nodes, edges, testFilesByTarget: {} },
      nodeById: new Map(),
      graphData: { isMacro: false },
    },
    pgResolveFileTargetFromNode: (x) => x,
    pgResolveMacroProjectionMap: () => new Map(),
  });
  vm.runInContext(estFn + '\n' + blastFn + '\nthis.pgComputeTransitiveBlast = pgComputeTransitiveBlast;', ctx);

  const t0 = performance.now();
  const res = ctx.pgComputeTransitiveBlast(['f0.js'], 1);
  const dt = performance.now() - t0;
  assert.equal(res.estTokens, N * 100);
  assert.ok(dt < 500, `Expected O(N) blast calculation < 500ms, took ${dt.toFixed(1)}ms`);
});

test('AUD-511: pgChangeChurnDays clears stale churnByFile and inspector surfaces churn/path errors', async () => {
  const src = readRepo('sidecars/panel/ui-src/js/07b-project-graph-lenses.js');
  const hotspotBlock = extractBlock(src, /function pgComputeHotspotScores\(/, /\n\s*function pgAddTopHotspotsToCart/);
  const pathFn = extractBlock(src, /async function pgQueryGraphPath\(/, /\n\s*function pgStartPathFromSelected/);
  const inspFn = extractBlock(src, /function pgRenderLensInspectorSection\(/, /\n\s*function pgRenderBlastWaveList/);

  const panel = { style: {}, innerHTML: '' };
  const ctx = vm.createContext({
    pgState: {
      lens: 'hotspots',
      churnDays: 90,
      churnLoaded: true,
      churnLoading: false,
      churnAvailable: true,
      churnError: '',
      churnMax: 10,
      churnByFile: { 'a.js': 10 },
      hotspotScoreMap: new Map([['a.js', 1]]),
      hotspotRankList: [{ id: 'a.js', label: 'a.js', score: 1, commits: 10, inDeg: 1 }],
      rawGraphData: { nodes: [{ id: 'a.js', label: 'a.js', inDeg: 1, outDeg: 0 }] },
      pathFrom: 'a.js',
      pathTo: 'b.js',
      pathResult: null,
      pathLoading: false,
      viewLevel: 'files',
    },
    document: { getElementById: (id) => (id === 'pgInspLensPanel' ? panel : null) },
    escapeHtml: (s) => String(s),
    L: (_ru, en) => en,
    pgResolveFileTargetFromNode: (x) => x,
    pgRefreshLensState: () => {},
    pgRenderToolbarAndStats: () => {},
    pgRenderInspector: () => ctx.pgRenderLensInspectorSection(),
    pgStartLoop: () => {},
    URLSearchParams,
    panelFetch: async () => ({ ok: false, status: 500, json: async () => ({ ok: false, error: 'git crashed' }) }),
  });
  vm.runInContext(
    hotspotBlock + '\n' + pathFn + '\n' + inspFn +
    '\nthis.pgComputeHotspotScores=pgComputeHotspotScores;this.pgChangeChurnDays=pgChangeChurnDays;this.pgLoadGitChurn=pgLoadGitChurn;this.pgQueryGraphPath=pgQueryGraphPath;this.pgRenderLensInspectorSection=pgRenderLensInspectorSection;',
    ctx
  );

  ctx.pgChangeChurnDays(30);
  assert.equal(Object.keys(ctx.pgState.churnByFile).length, 0, 'pgChangeChurnDays must clear stale churnByFile immediately');
  assert.equal(ctx.pgState.churnMax, 0);
  // Calling pgComputeHotspotScores while churnLoading && !churnLoaded must yield empty
  const mid = ctx.pgComputeHotspotScores();
  assert.equal(mid.rankList.length, 0);

  await new Promise((r) => setTimeout(r, 15));
  assert.match(panel.innerHTML, /Failed to load Git history: git crashed/);
  assert.doesNotMatch(panel.innerHTML, /No file commits found/);

  // Path failure surfaces error instead of "No path found"
  await ctx.pgQueryGraphPath('a.js', 'b.js');
  assert.match(panel.innerHTML, /Path query failed: git crashed/);
  assert.doesNotMatch(panel.innerHTML, /No path found between A and B/);
});

// =========================================================================
// AUD-515: 07c-project-graph-visuals.js
// =========================================================================
test('AUD-515: pgRunSemanticSearch clears stale highlights and re-renders legend/inspector/canvas on error', async () => {
  const src = readRepo('sidecars/panel/ui-src/js/07c-project-graph-visuals.js');
  const fn = extractBlock(src, /async function pgRunSemanticSearch\(/, /\n\s*function pgBuildMermaidDiagram/);

  let legendCalled = 0;
  let inspectorCalled = 0;
  let loopCalled = 0;
  const ctx = vm.createContext({
    pgState: {
      open: true,
      semanticSearchEnabled: true,
      semanticSeq: 0,
      semanticLoading: false,
      semanticQuery: '',
      semanticMode: 'gpu',
      semanticScores: new Map([['a.js', 0.9]]),
    },
    URLSearchParams,
    pgRenderLegendExtra: () => { legendCalled++; },
    pgRenderInspector: () => { inspectorCalled++; },
    pgStartLoop: () => { loopCalled++; },
    panelFetch: async () => { throw new Error('sidecar down'); },
  });
  vm.runInContext(fn + '\nthis.pgRunSemanticSearch = pgRunSemanticSearch;', ctx);

  await ctx.pgRunSemanticSearch('auth');
  assert.equal(ctx.pgState.semanticScores.size, 0);
  assert.equal(ctx.pgState.semanticMode, '');
  assert.equal(legendCalled, 1);
  assert.equal(inspectorCalled, 1);
  assert.equal(loopCalled, 1);
});

// =========================================================================
// AUD-517, AUD-518, AUD-757, AUD-759, AUD-758: 08-mascot-tour.js
// =========================================================================
test('AUD-517 & AUD-518: mtPrepareStepContext scrolls visible fallbackSelector and picker mode calls mtPositionOverlay synchronously', () => {
  const src = readRepo('sidecars/panel/ui-src/js/08-mascot-tour.js');
  const prepFn = extractBlock(src, /function mtPrepareStepContext\(/, /\n\s*function mtClamp/);
  const renderFn = extractBlock(src, /function mtRenderUi\(/, /\n\s*function mtGetFocusableTourElements/);

  const scrolled = [];
  const fallbackEl = { id: 'fallback' };
  const ctx = vm.createContext({
    document: { body: { getAttribute: () => 'cockpit' } },
    mtResolveStepTarget: () => ({ el: fallbackEl, rect: { width: 100, height: 40 } }),
    mtScrollTargetIntoView: (el) => scrolled.push(el),
  });
  vm.runInContext(prepFn + '\nthis.mtPrepareStepContext = mtPrepareStepContext;', ctx);
  ctx.mtPrepareStepContext({ selector: '#hiddenPrimary', fallbackSelector: '#fallback' }, 400);
  assert.deepEqual(scrolled, [fallbackEl], 'Must scroll resolved visible fallbackSelector');

  const calls = [];
  const fakeEl = () => ({ textContent: '', hidden: false, setAttribute: () => {}, querySelector: () => null });
  const ctx2 = vm.createContext({
    _mascotTourState: { mode: 'picker', open: true },
    document: { getElementById: () => fakeEl() },
    mtText: (_r, e) => e,
    mtPositionOverlay: () => calls.push('sync'),
    mtScheduleReposition: () => calls.push('raf'),
  });
  vm.runInContext(renderFn + '\nthis.mtRenderUi = mtRenderUi;', ctx2);
  ctx2.mtRenderUi();
  assert.deepEqual(calls, ['sync', 'raf'], 'Picker mode must call mtPositionOverlay() synchronously before mtScheduleReposition()');
});

test('AUD-757, AUD-759 & AUD-758: open/close mascot tour preserves prevTab & scrollTop on re-entry and re-checks modals in 320ms timer', () => {
  const src = readRepo('sidecars/panel/ui-src/js/08-mascot-tour.js');
  const openClose = extractBlock(src, /function openMascotTour\(/, /\n\s*function refreshMascotTourLanguage/);
  const autoStart = src.slice(src.indexOf('function mtHasBlockingModalOpen('));

  const scrollBody = { scrollTop: 240 };
  const tabHistory = [];
  let curTab = 'memory';
  const overlay = { hidden: true, setAttribute: () => {}, contains: () => true, focus: () => {} };
  const prevBtn = { isConnected: true, focusCalls: 0, focus() { this.focusCalls++; } };

  const ctx = vm.createContext({
    _mascotTourState: {
      open: false,
      mode: 'picker',
      course: 'quick',
      stepIdx: 0,
      prevTab: null,
      prevBugsSubTab: null,
      prevMemorySubTab: null,
      prevScrollTop: null,
      prevFocusEl: null,
      rafId: 0,
      tiltTimer: 0,
    },
    document: {
      activeElement: prevBtn,
      body: {
        getAttribute: (a) => (a === 'data-full-tab' ? curTab : 'snaps'),
        classList: { add: () => {}, remove: () => {} },
      },
      getElementById: (id) => (id === 'tunnelTourOverlay' ? overlay : null),
      querySelector: (sel) => (sel === '.full-workspace-shell > .window-body' ? scrollBody : null),
    },
    mtBindListeners: () => {},
    mtRenderUi: () => {},
    mtFocusIntoTourOverlay: () => {},
    mtMarkTourCompleted: () => {},
    mtClearBlurTargets: () => {},
    setPanelFullTab: (t) => { curTab = t; tabHistory.push(t); },
    setBugsSubTab: () => {},
    setMemorySubTab: () => {},
  });
  vm.runInContext(openClose + '\nthis.openMascotTour=openMascotTour;this.closeMascotTour=closeMascotTour;', ctx);

  ctx.openMascotTour('quick');
  assert.equal(ctx._mascotTourState.prevTab, 'memory');
  assert.equal(ctx._mascotTourState.prevScrollTop, 240);

  // Tour navigates to another tab & scrolls down; re-entering openMascotTour while open must NOT clobber prevTab/prevScrollTop
  curTab = 'hardware';
  scrollBody.scrollTop = 980;
  ctx.openMascotTour();
  assert.equal(ctx._mascotTourState.prevTab, 'memory', 'Re-entry while open must preserve original prevTab');
  assert.equal(ctx._mascotTourState.prevScrollTop, 240, 'Re-entry while open must preserve original prevScrollTop');

  ctx.closeMascotTour();
  assert.equal(curTab, 'memory', 'closeMascotTour must restore original prevTab');
  assert.equal(scrollBody.scrollTop, 240, 'closeMascotTour must restore pre-tour scrollTop');
  assert.equal(prevBtn.focusCalls, 1, 'closeMascotTour must restore pre-tour focus');

  // AUD-758: modal opened during 320ms delay blocks auto-start
  assert.doesNotMatch(src.slice(src.indexOf('function maybeAutoStartMascotTour')), /catch\s*\{\s*\}/, 'maybeAutoStartMascotTour must not wrap whole function in empty catch {}');
  let scheduledCb = null;
  let openedCount = 0;
  const changelog = { style: { display: 'none' } };
  const ctxAuto = vm.createContext({
    _mascotTourState: { autoStartChecked: false, open: false, autoStartTimer: 0 },
    currentState: { onboardingCompleted: false },
    window: { requestAnimationFrame: () => 1 },
    navigator: { webdriver: false },
    document: { getElementById: (id) => (id === 'changelogModalOverlay' ? changelog : null) },
    setTimeout: (fn) => { scheduledCb = fn; return 7; },
    clearTimeout: () => {},
    openMascotTour: () => { openedCount++; },
  });
  vm.runInContext(autoStart + '\nthis.maybeAutoStartMascotTour = maybeAutoStartMascotTour;', ctxAuto);
  ctxAuto.maybeAutoStartMascotTour({ onboardingCompleted: false });
  assert.ok(scheduledCb, '320ms timer should be scheduled');
  // User opens Changelog modal during the 320ms delay
  changelog.style.display = 'flex';
  scheduledCb();
  assert.equal(openedCount, 0, 'Auto-start timer must re-check open modals before opening tour overlay');
});
