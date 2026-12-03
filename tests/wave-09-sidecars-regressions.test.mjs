import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');
const MASCOT_TOUR_SRC_PATH = path.join(ROOT_DIR, 'sidecars', 'panel', 'ui-src', 'js', '08-mascot-tour.js');

function makeMockEl(id) {
  const attrs = new Map();
  const classes = new Set();
  const listeners = new Map();
  return {
    id,
    hidden: false,
    checked: false,
    textContent: '',
    style: {},
    classList: {
      add: (c) => classes.add(c),
      remove: (c) => classes.delete(c),
      toggle: (c, force) => (force === undefined ? (classes.has(c) ? classes.delete(c) : classes.add(c)) : (force ? classes.add(c) : classes.delete(c))),
      contains: (c) => classes.has(c),
    },
    setAttribute: (k, v) => attrs.set(k, String(v)),
    getAttribute: (k) => attrs.get(k) || '',
    addEventListener: (ev, fn) => listeners.set(ev, fn),
    trigger: (ev) => { const fn = listeners.get(ev); if (fn) fn(); },
    querySelector: () => null,
    querySelectorAll: () => [],
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 320, height: 200, right: 320, bottom: 200 }),
  };
}

function buildQuickSetupHarness({
  initialState = {},
  gpuPayload = null,
  hardwareProfile = null,
  updateStateImpl = null,
} = {}) {
  const tourSrc = fs.readFileSync(MASCOT_TOUR_SRC_PATH, 'utf8');
  const updates = [];
  const rollbackSnapshots = [];
  const ollamaInstalls = [];
  const cascadePulls = [];
  const modelSearchCalls = [];
  const liveLangs = [];
  const flashes = [];

  const setupBtns = [
    'uiLanguage:ru', 'uiLanguage:en',
    'subscriptionTier:pro', 'subscriptionTier:ultra',
    'confirmBeforeRun:true', 'confirmBeforeRun:false',
    'preset:eco', 'preset:balance', 'preset:turbo',
    'gpuMode:catalog', 'gpuMode:ai', 'gpuMode:cpu',
  ].map((spec) => {
    const b = makeMockEl('btn-' + spec);
    b.setAttribute('data-tour-setup', spec);
    return b;
  });

  const els = new Map([
    'tunnelTourOverlay', 'tunnelTourBackdrop', 'tunnelTourSpotlight', 'tunnelTourMascot', 'tunnelTourBubble',
    'tunnelTourProgress', 'tunnelTourTitle', 'tunnelTourBody', 'tunnelTourPicker', 'tunnelTourNav',
    'tunnelTourPrevBtn', 'tunnelTourNextBtn', 'tunnelTourSkipChapterBtn', 'tunnelTourCloseBtn',
    'tunnelTourQuickBtn', 'tunnelTourFullBtn', 'tunnelTourSetup', 'tunnelTourSetupLangLbl',
    'tunnelTourSetupTierLbl', 'tunnelTourSetupModeLbl', 'tunnelTourSetupModeAdvisor', 'tunnelTourSetupModeAuto',
    'tunnelTourSetupPresetLbl', 'tunnelTourSetupPresetEco', 'tunnelTourSetupPresetBal', 'tunnelTourSetupPresetTurbo',
    'tunnelTourSetupGpuModeLbl', 'tunnelTourSetupGpuModeCatalog', 'tunnelTourSetupGpuModeAi', 'tunnelTourSetupGpuModeCpu',
    'tunnelTourSetupGpuModeRow', 'tunnelTourSetupGpuRow', 'tunnelTourSetupGpuChk', 'tunnelTourSetupGpuTitle',
    'tunnelTourSetupGpuHint', 'tunnelTourSetupApplyBtn', 'tunnelTourSetupOrLbl',
  ].map((id) => [id, makeMockEl(id)]));
  els.get('tunnelTourSetup').querySelectorAll = () => setupBtns;
  els.get('tunnelTourOverlay').hidden = true;

  const ctx = {
    Math, Number, String, Boolean, Array, Object, Set, Promise,
    setTimeout: (fn) => { fn(); return 1; },
    clearTimeout: () => {},
    requestAnimationFrame: () => 1,
    cancelAnimationFrame: () => {},
    navigator: { webdriver: false },
    localStorage: { getItem: () => null, setItem: () => {} },
    window: { innerWidth: 900, innerHeight: 760, addEventListener: () => {}, requestAnimationFrame: () => 1 },
    document: {
      activeElement: null,
      body: { getAttribute: () => 'cockpit', setAttribute: () => {}, classList: { add: () => {}, remove: () => {} } },
      getElementById: (id) => els.get(id) || null,
      querySelector: () => null,
      addEventListener: () => {},
    },
    currentState: { ...initialState },
    currentHardwareProfile: hardwareProfile || null,
    lastPayloadCache: gpuPayload ? { gpu: gpuPayload, state: { ...initialState } } : { state: { ...initialState } },
    UNIFIED_PRESETS: {
      eco: { hw: 'eco', sentinel: 'quiet', intel: 'base', safety: 'light', hookProfile: 'minimal' },
      balance: { hw: 'balanced', sentinel: 'full', intel: 'full', safety: 'standard', hookProfile: 'standard' },
      turbo: { hw: 'max', sentinel: 'max', intel: 'full', safety: 'strict', hookProfile: 'strict' },
    },
    TOGGLE_PRESET_GROUPS: {
      hw: { presets: { eco: { ramSotaEngines: false }, balanced: { ramSotaEngines: true }, max: { ramSotaEngines: true } } },
      sentinel: { presets: { quiet: { sentinelEnabled: false }, full: { sentinelEnabled: true }, max: { sentinelEnabled: true } } },
      intel: { presets: { base: { bayesianRouter: false }, full: { bayesianRouter: true } } },
      safety: { presets: { light: { securityGuard: true }, standard: { securityGuard: true }, strict: { securityGuard: true } } },
    },
    normalizeUiLanguage: (l) => (String(l || '').toLowerCase() === 'en' ? 'en' : 'ru'),
    applyUiLanguageToRenderedPanel: (l) => {
      liveLangs.push(l);
      ctx.currentState.uiLanguage = l;
      if (ctx.lastPayloadCache && ctx.lastPayloadCache.state) {
        ctx.lastPayloadCache.state.uiLanguage = l;
      }
    },
    updateState: (patch, opts) => {
      // Mimic 02-telemetry-cards.js:2835 capturing _batchRollbackSnap = cloneRollbackSnap(currentState)
      rollbackSnapshots.push({ ...ctx.currentState });
      updates.push({ patch: { ...patch }, opts: opts || null });
      if (typeof updateStateImpl === 'function') {
        return updateStateImpl(patch, opts, ctx);
      }
      if (!(opts && opts.skipOptimistic)) {
        ctx.currentState = { ...ctx.currentState, ...patch };
      }
      return Promise.resolve(true);
    },
    installOllamaFromPanel: () => { ollamaInstalls.push('install'); return Promise.resolve(); },
    startGpuCascadePull: (mode) => { cascadePulls.push(mode); return Promise.resolve(); },
    prepareModelSearchPrompt: () => { modelSearchCalls.push('model_search'); return Promise.resolve(); },
    flashStatus: (msg) => flashes.push(msg),
  };

  vm.runInNewContext(tourSrc, ctx);
  const getBtn = (spec) => setupBtns.find((b) => b.getAttribute('data-tour-setup') === spec);
  return { ctx, els, setupBtns, getBtn, updates, rollbackSnapshots, ollamaInstalls, cascadePulls, modelSearchCalls, liveLangs, flashes };
}

test('AUD-1071: async GPU telemetry arrival updates untouched gpuMode from cpu to catalog and reveals Ollama row, while preserving explicit user choice', () => {
  const h = buildQuickSetupHarness({
    initialState: { onboardingCompleted: false, uiLanguage: 'ru', gpuEnabled: false, subscriptionTier: 'pro', confirmBeforeRun: true },
    gpuPayload: null,
    hardwareProfile: null,
  });

  // Initial open happens before async /api/panel-sections delivers hardware/GPU info
  h.ctx.openMascotTour();
  assert.equal(h.els.get('tunnelTourSetup').hidden, false);
  assert.equal(h.els.get('tunnelTourSetupGpuModeRow').hidden, true, 'GPU mode row hidden before GPU telemetry arrives');
  assert.equal(h.els.get('tunnelTourSetupGpuRow').hidden, true, 'Ollama row hidden before GPU telemetry arrives');

  // Unrelated field edit must NOT lock gpuMode
  h.ctx.setMascotSetupField('preset:turbo');

  // Async telemetry arrives with a 16 GB discrete GPU and no Ollama installed
  h.ctx.lastPayloadCache.gpu = {
    hardware: { available: true, isDiscrete: true, vendor: 'nvidia', name: 'RTX 4080', totalMb: 16384 },
    ollama: { installed: false, running: false },
  };
  h.ctx.refreshMascotTourQuickSetup();

  assert.equal(h.els.get('tunnelTourSetupGpuModeRow').hidden, false, 'GPU mode row must appear once GPU telemetry arrives');
  assert.equal(h.getBtn('gpuMode:catalog').classList.contains('active'), true, 'Untouched gpuMode must switch to catalog when Ollama opportunity arrives');
  assert.equal(h.getBtn('gpuMode:cpu').classList.contains('active'), false, 'CPU+RAM must no longer stay stuck active');
  assert.equal(h.els.get('tunnelTourSetupGpuRow').hidden, false, 'Ollama install/download checkbox row must become visible');

  // Explicit user selection of CPU+RAM must NOT be overwritten by subsequent telemetry refreshes
  h.ctx.setMascotSetupField('gpuMode:cpu');
  assert.equal(h.getBtn('gpuMode:cpu').classList.contains('active'), true);
  assert.equal(h.els.get('tunnelTourSetupGpuRow').hidden, true);

  h.ctx.refreshMascotTourQuickSetup();
  assert.equal(h.getBtn('gpuMode:cpu').classList.contains('active'), true, 'Explicit CPU+RAM choice must be preserved on later telemetry refresh');
  assert.equal(h.els.get('tunnelTourSetupGpuRow').hidden, true, 'Ollama row must remain hidden when user explicitly picked CPU+RAM');
});

test('AUD-1072: selecting gpuMode=catalog sets gpuEnabled=true when Ollama and recommended models are already installed (opp.mode === ready)', async () => {
  const h = buildQuickSetupHarness({
    initialState: { onboardingCompleted: false, uiLanguage: 'en', gpuEnabled: false, subscriptionTier: 'pro', confirmBeforeRun: true },
    gpuPayload: {
      hardware: { available: true, isDiscrete: true, vendor: 'nvidia', name: 'RTX 4090', totalMb: 24576 },
      ollama: { installed: true, running: true },
      cascadeStatus: { missingCount: 0, approxMissingDiskGb: 0 },
    },
  });

  h.ctx.openMascotTour();
  assert.equal(h.els.get('tunnelTourSetupGpuModeRow').hidden, false, 'GPU-ready host must show GPU Models selector');
  assert.equal(h.els.get('tunnelTourSetupGpuRow').hidden, true, 'No download row needed when models are already ready');
  assert.equal(h.getBtn('gpuMode:cpu').classList.contains('active'), true, 'Starts on CPU+RAM while gpuEnabled is false');

  h.ctx.setMascotSetupField('gpuMode:catalog');
  assert.equal(h.getBtn('gpuMode:catalog').classList.contains('active'), true);

  await h.ctx.applyMascotQuickSetup();
  assert.equal(h.updates.length, 1, 'Apply must persist settings in a single updateState call');
  assert.equal(h.updates[0].patch.gpuEnabled, true, 'Explicitly selecting Catalog on a GPU-ready host must set gpuEnabled: true');
});

test('AUD-1073: applyMascotQuickSetup awaits updateState(patch) before triggering prepareModelSearchPrompt, installOllamaFromPanel, or startGpuCascadePull', async () => {
  // 1) AI Chat mode (prepareModelSearchPrompt)
  let resolveAiSave;
  const hAi = buildQuickSetupHarness({
    initialState: { onboardingCompleted: false, uiLanguage: 'ru', gpuEnabled: false, subscriptionTier: 'pro' },
    hardwareProfile: { gpu: { available: true, isDiscrete: true, vendor: 'nvidia', name: 'RTX 4080', totalMb: 16384 }, ollama: { installed: false, running: false } },
    updateStateImpl: (patch, _opts, ctx) => new Promise((resolve) => {
      resolveAiSave = (ok) => {
        if (ok) ctx.currentState = { ...ctx.currentState, ...patch };
        resolve(ok);
      };
    }),
  });
  hAi.ctx.openMascotTour();
  hAi.ctx.setMascotSetupField('uiLanguage:en');
  hAi.ctx.setMascotSetupField('gpuMode:ai');
  const aiPromise = hAi.ctx.applyMascotQuickSetup();
  assert.equal(hAi.updates.length, 1);
  assert.equal(hAi.modelSearchCalls.length, 0, 'prepareModelSearchPrompt must wait until updateState(patch) finishes');
  resolveAiSave(true);
  await aiPromise;
  assert.deepEqual(hAi.modelSearchCalls, ['model_search'], 'prepareModelSearchPrompt must run after updateState(patch) resolves');

  // 2) Install Ollama mode (installOllamaFromPanel)
  let resolveInstallSave;
  const hInst = buildQuickSetupHarness({
    initialState: { onboardingCompleted: false, uiLanguage: 'ru', gpuEnabled: false, subscriptionTier: 'pro' },
    hardwareProfile: { gpu: { available: true, isDiscrete: true, vendor: 'nvidia', name: 'RTX 4070', totalMb: 12288 }, ollama: { installed: false, running: false } },
    updateStateImpl: (patch, _opts, ctx) => new Promise((resolve) => {
      resolveInstallSave = (ok) => {
        if (ok) ctx.currentState = { ...ctx.currentState, ...patch };
        resolve(ok);
      };
    }),
  });
  hInst.ctx.openMascotTour();
  hInst.els.get('tunnelTourSetupGpuChk').checked = true;
  hInst.els.get('tunnelTourSetupGpuChk').trigger('change');
  const instPromise = hInst.ctx.applyMascotQuickSetup();
  assert.equal(hInst.ollamaInstalls.length, 0, 'installOllamaFromPanel must wait until updateState(patch) resolves');
  resolveInstallSave(true);
  await instPromise;
  assert.deepEqual(hInst.ollamaInstalls, ['install'], 'installOllamaFromPanel must run after updateState(patch) resolves');

  // 3) Pull missing models mode (startGpuCascadePull) + failed save guard
  let resolvePullSave;
  const hPull = buildQuickSetupHarness({
    initialState: { onboardingCompleted: false, uiLanguage: 'ru', gpuEnabled: false, subscriptionTier: 'pro' },
    gpuPayload: {
      hardware: { available: true, isDiscrete: true, vendor: 'nvidia', name: 'RTX 4080', totalMb: 16384 },
      ollama: { installed: true, running: true },
      cascadeStatus: { missingCount: 2, approxMissingDiskGb: 8.2 },
    },
    updateStateImpl: () => new Promise((resolve) => { resolvePullSave = resolve; }),
  });
  hPull.ctx.openMascotTour();
  hPull.ctx.setMascotSetupField('uiLanguage:en');
  hPull.els.get('tunnelTourSetupGpuChk').checked = true;
  hPull.els.get('tunnelTourSetupGpuChk').trigger('change');
  const pullPromise = hPull.ctx.applyMascotQuickSetup();
  assert.equal(hPull.cascadePulls.length, 0, 'startGpuCascadePull must wait until updateState(patch) resolves');
  resolvePullSave(false);
  await pullPromise;
  assert.equal(hPull.cascadePulls.length, 0, 'startGpuCascadePull must NOT run when updateState(patch) fails');
  assert.equal(hPull.ctx.currentState.uiLanguage, 'ru', 'Failed save must revert previewed uiLanguage back to pre-edit baseline');
});

test('AUD-1074: clean rollback snapshots in applyMascotQuickSetup/mtMarkTourCompleted and language preview revert on Quick Setup dismiss', async () => {
  // Part A: applyMascotQuickSetup must NOT mutate currentState before updateState captures rollback snapshot
  const hApply = buildQuickSetupHarness({
    initialState: { onboardingCompleted: false, uiLanguage: 'ru', subscriptionTier: 'pro', confirmBeforeRun: true },
    hardwareProfile: { gpu: { available: false, isDiscrete: false, totalMb: 0 }, ollama: { installed: false } },
  });
  hApply.ctx.openMascotTour();
  hApply.ctx.setMascotSetupField('uiLanguage:en');
  hApply.ctx.setMascotSetupField('subscriptionTier:ultra');
  hApply.ctx.setMascotSetupField('confirmBeforeRun:false');
  await hApply.ctx.applyMascotQuickSetup();

  assert.equal(hApply.updates.length, 1, 'Apply must invoke updateState exactly once without duplicate mtMarkTourCompleted');
  assert.equal(hApply.rollbackSnapshots[0].onboardingCompleted, false, 'Rollback snapshot must keep pre-edit onboardingCompleted=false');
  assert.equal(hApply.rollbackSnapshots[0].uiLanguage, 'ru', 'Rollback snapshot must keep pre-edit uiLanguage=ru');
  assert.equal(hApply.rollbackSnapshots[0].subscriptionTier, 'pro', 'Rollback snapshot must keep pre-edit subscriptionTier=pro');
  assert.equal(hApply.rollbackSnapshots[0].confirmBeforeRun, true, 'Rollback snapshot must keep pre-edit confirmBeforeRun=true');
  assert.equal(hApply.ctx.currentState.uiLanguage, 'en', 'Applied language must stay active after Apply');

  // Part B: Dismissing Quick Setup after previewing another language must revert uiLanguage & keep clean mtMarkTourCompleted snapshot
  const hDismiss = buildQuickSetupHarness({
    initialState: { onboardingCompleted: false, uiLanguage: 'ru', subscriptionTier: 'pro', confirmBeforeRun: true },
    hardwareProfile: { gpu: { available: false, isDiscrete: false, totalMb: 0 }, ollama: { installed: false } },
  });
  hDismiss.ctx.openMascotTour();
  hDismiss.ctx.setMascotSetupField('uiLanguage:en');
  assert.equal(hDismiss.ctx.currentState.uiLanguage, 'en', 'Preview updates live language immediately');
  assert.deepEqual(hDismiss.liveLangs, ['en']);

  hDismiss.ctx.closeMascotTour();
  assert.deepEqual(hDismiss.liveLangs, ['en', 'ru'], 'Dismissing Quick Setup without Apply must revert language via applyUiLanguageToRenderedPanel');
  assert.equal(hDismiss.ctx.currentState.uiLanguage, 'ru', 'currentState.uiLanguage must be restored to pre-tour language on dismiss');
  assert.equal(hDismiss.updates.length, 1, 'Dismissing tour marks onboardingCompleted via updateState');
  assert.deepEqual(hDismiss.updates[0].patch, { onboardingCompleted: true });
  assert.equal(hDismiss.rollbackSnapshots[0].onboardingCompleted, false, 'mtMarkTourCompleted must NOT pre-mutate currentState.onboardingCompleted before updateState');
  assert.equal(hDismiss.rollbackSnapshots[0].uiLanguage, 'ru', 'mtMarkTourCompleted rollback snapshot must capture reverted uiLanguage=ru');

  // Part C: Starting a tour course after editing language applies it and closing the tour later keeps the applied language
  const hCourse = buildQuickSetupHarness({
    initialState: { onboardingCompleted: false, uiLanguage: 'ru', subscriptionTier: 'pro', confirmBeforeRun: true },
    hardwareProfile: { gpu: { available: false, isDiscrete: false, totalMb: 0 }, ollama: { installed: false } },
  });
  hCourse.ctx.openMascotTour();
  hCourse.ctx.setMascotSetupField('uiLanguage:en');
  await hCourse.ctx.startMascotTourCourse('quick');
  assert.equal(hCourse.updates.length, 1);
  assert.equal(hCourse.updates[0].patch.uiLanguage, 'en');
  assert.equal(hCourse.rollbackSnapshots[0].uiLanguage, 'ru');

  hCourse.ctx.closeMascotTour();
  assert.equal(hCourse.ctx.currentState.uiLanguage, 'en', 'Closing running tour after Quick Setup was applied must keep applied uiLanguage');
  assert.equal(hCourse.updates.length, 1, 'Closing running tour after Quick Setup already persisted onboardingCompleted must not send a duplicate updateState');

  // Part D: If startMascotTourCourse('quick') fails to save Quick Setup (updateState -> false),
  // setupApplied must reset so a subsequent closeMascotTour() still calls mtMarkTourCompleted()
  let callIdx = 0;
  const hCourseFail = buildQuickSetupHarness({
    initialState: { onboardingCompleted: false, uiLanguage: 'ru', subscriptionTier: 'pro', confirmBeforeRun: true },
    hardwareProfile: { gpu: { available: false, isDiscrete: false, totalMb: 0 }, ollama: { installed: false } },
    updateStateImpl: (patch, opts, ctx) => {
      callIdx += 1;
      if (callIdx === 1) {
        // First call (Quick Setup patch) fails and rolls back currentState
        return Promise.resolve(false);
      }
      if (!(opts && opts.skipOptimistic)) {
        ctx.currentState = { ...ctx.currentState, ...patch };
      }
      return Promise.resolve(true);
    },
  });
  hCourseFail.ctx.openMascotTour();
  hCourseFail.ctx.setMascotSetupField('uiLanguage:en');
  const firstResult = await hCourseFail.ctx.startMascotTourCourse('quick');
  assert.equal(firstResult, false);
  assert.equal(hCourseFail.updates.length, 1);
  assert.equal(hCourseFail.ctx.currentState.onboardingCompleted, false, 'Failed Quick Setup save keeps onboardingCompleted=false');
  assert.equal(hCourseFail.ctx.currentState.uiLanguage, 'ru', 'Failed Quick Setup save reverts previewed language to ru');

  hCourseFail.ctx.closeMascotTour();
  assert.equal(hCourseFail.updates.length, 2, 'Closing running tour after failed Quick Setup save must still persist onboardingCompleted via mtMarkTourCompleted');
  assert.deepEqual(hCourseFail.updates[1].patch, { onboardingCompleted: true });
  assert.equal(hCourseFail.rollbackSnapshots[1].onboardingCompleted, false, 'Retry mtMarkTourCompleted snapshot must remain clean');
  assert.equal(hCourseFail.rollbackSnapshots[1].uiLanguage, 'ru', 'Retry mtMarkTourCompleted snapshot must have reverted uiLanguage=ru');
});
