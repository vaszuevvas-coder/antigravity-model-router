import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { registerSuiteLifecycle } from './helpers/router-test-env.mjs';
import { extractJsFunction, readPanelProjectGraphJsBundle, readPanelStylesBundle, readPanelTelemetryJsBundle } from './helpers/source-bundle.mjs';
import { buildPanelUi } from '../core/panel-ui-builder.mjs';

registerSuiteLifecycle(test);

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

function readRepo(relPath) {
  const norm = String(relPath || '').replace(/\\/g, '/');
  if (norm === 'sidecars/panel/ui-src/styles.css') return readPanelStylesBundle(ROOT_DIR);
  if (norm === 'sidecars/panel/ui-src/js/02-telemetry-cards.js') return readPanelTelemetryJsBundle(ROOT_DIR);
  if (norm === 'sidecars/panel/ui-src/js/07-project-graph.js') return readPanelProjectGraphJsBundle(ROOT_DIR);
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
    toArray() {
      return Array.from(set);
    },
  };
}

function makeFakeElement(id, opts = {}) {
  const attrs = new Map();
  const styleProps = new Map();
  const classList = makeClassList(opts.classes || []);
  const el = {
    id,
    checked: Boolean(opts.checked),
    disabled: false,
    textContent: opts.textContent || '',
    title: opts.title || '',
    dataset: Object.assign({}, opts.dataset || {}),
    className: (opts.classes || []).join(' '),
    classList,
    style: {
      display: opts.display !== undefined ? opts.display : '',
      width: '',
      setProperty(k, v) { styleProps.set(k, String(v)); },
      getPropertyValue(k) { return styleProps.get(k) || ''; },
    },
    setAttribute(k, v) { attrs.set(k, String(v)); },
    getAttribute(k) { return attrs.has(k) ? attrs.get(k) : null; },
    hasAttribute(k) { return attrs.has(k); },
    removeAttribute(k) { attrs.delete(k); },
    closest(sel) {
      if (sel === '[data-tab-panel]' && opts.tabPanel) {
        return {
          id: 'tabPanel-' + opts.tabPanel,
          getAttribute: (a) => (a === 'data-tab-panel' ? opts.tabPanel : null),
        };
      }
      return null;
    },
    querySelectorAll() {
      return opts.children || [];
    },
  };
  if (opts.attrs) {
    for (const [k, v] of Object.entries(opts.attrs)) {
      attrs.set(k, String(v));
    }
  }
  return el;
}

test('AUD-1010: global #topEpochAlertPill updates off memory tab, polls compaction on all tabs, and clears on workspace reset', async () => {
  const src = readRepo('sidecars/panel/ui-src/js/02-telemetry-cards.js');
  const formatBlock = extractJsFunction(src, 'function formatExactInt(') + '\n' + extractJsFunction(src, 'function formatK(');
  const compBlock = extractJsFunction(src, 'function syncGlobalCompactionIndicators(');
  const schedBlock = extractBlock(src, /const _visibleBlockIds = new Set\(\);/, /\n\s*function syncLoadedSectionsFromPayload\(/);
  const sectionsBlock = extractBlock(src, /async function ensurePanelSectionsLoaded\(/, /\n\s*function refreshBlockVisibilityObserver\(/);
  const liveBlock = extractBlock(src, /function buildTelemetrySignature\(/, /\n\s*let _agHasLiveTasks = false;/);
  const resetBlock = extractJsFunction(src, 'function resetWorkspaceTelemetryCaches(');

  let panelView = 'full';
  let activeTab = 'cockpit';
  const elements = new Map([
    ['memoryContextCard', makeFakeElement('memoryContextCard', { tabPanel: 'memory' })],
    ['compactionLabel', makeFakeElement('compactionLabel', { tabPanel: 'memory' })],
    ['compactionBar', makeFakeElement('compactionBar', { tabPanel: 'memory' })],
    ['topEpochAlertPill', makeFakeElement('topEpochAlertPill', { display: 'none' })],
    ['wsSwitcherCapsule', makeFakeElement('wsSwitcherCapsule')],
    ['allChatsSummaryLabel', makeFakeElement('allChatsSummaryLabel', { tabPanel: 'economy' })],
    ['swarmBehaviorCard', makeFakeElement('swarmBehaviorCard', { tabPanel: 'behavior' })],
    ['swarmTelemetryCard', makeFakeElement('swarmTelemetryCard', { tabPanel: 'economy' })],
  ]);

  let sectionResponse = null;
  const ctx = vm.createContext({
    console,
    Math,
    Number,
    String,
    Boolean,
    Array,
    Object,
    Set,
    Promise,
    Date,
    isRu: () => false,
    getUiLanguage: () => 'en',
    L: (_ru, en) => en,
    normalizePanelFullTab: (t) => t || 'cockpit',
    normalizeWsClientKey: (w) => String(w || '').toLowerCase(),
    currentState: { compactionTokenThreshold: 120000 },
    lastPayloadCache: {},
    telemetryLastSig: '',
    _lastTelemetrySnapshot: null,
    _lastCompactionSnapshot: null,
    _lastRoiTimeline: null,
    _lastQuotaPacerSnap: null,
    _selectedWorkspaceMode: '__auto__',
    _activeWorkspaceResolved: 'c:/ws-a',
    _gpuPullActiveUi: false,
    _hwHasLiveActivity: false,
    _latestCheckpointsList: [],
    _latestTurnCheckpointsList: [],
    _latestWorktreesList: [],
    _latestVictoryRecipes: [],
    _latestFederatedPeers: [],
    _latestKnowledgeStats: null,
    _latestPitfallsList: [],
    _lastAgentShieldData: null,
    _lastProjectInstinctsData: null,
    _lastSetupDoctorData: null,
    _lastHealthDoctorData: null,
    _lastHealthDoctorLog: [],
    _lastSessionEpisodesData: null,
    _lastGatesData: null,
    _lastGraphifyData: null,
    _lastShortcutDebtData: null,
    _lastGraphDebtKind: '',
    getWsEpochSafe: () => 1,
    syncLoadedSectionsFromPayload: () => {},
    syncFooterPluginVersion: () => {},
    renderWorkspaceSwitcher: () => {},
    syncWorkspaceSwitcherBadge: () => {},
    renderWiretapAndQuota: () => {},
    syncSwarmHeaderPills: () => {},
    renderSwarmTelemetry: () => {},
    renderTelemetry: () => {},
    renderRoiTimeline: () => {},
    renderCircuitBreaker: () => {},
    updateAutopilotLiveText: () => {},
    renderSentinelStatus: () => {},
    renderGuardDock: () => {},
    renderBayesian: () => {},
    renderTaskProgressAndHud: () => {},
    panelFetch: async () => ({ ok: true, json: async () => sectionResponse }),
    document: {
      body: {
        getAttribute: (name) => {
          if (name === 'data-panel-view') return panelView;
          if (name === 'data-full-tab') return activeTab;
          return '';
        },
      },
      getElementById: (id) => elements.get(id) || null,
    },
  });

  vm.runInContext(
    [formatBlock, compBlock, schedBlock, sectionsBlock, liveBlock, resetBlock].join('\n'),
    ctx
  );

  // 1. computeActiveTelemetrySections requests 'compaction' on ALL full tabs and in lite view
  for (const tab of ['cockpit', 'economy', 'behavior', 'hardware', 'bugs', 'memory', 'settings']) {
    panelView = 'full';
    activeTab = tab;
    const secs = Array.from(ctx.computeActiveTelemetrySections());
    assert.ok(secs.includes('compaction'), `Expected 'compaction' in active telemetry sections for tab "${tab}", got ${JSON.stringify(secs)}`);
  }
  panelView = 'lite';
  assert.ok(Array.from(ctx.computeActiveTelemetrySections()).includes('compaction'), 'Expected "compaction" in lite telemetry sections');

  // 2. While on cockpit tab (memoryContextCard deferred), applyLiveTelemetry updates global #topEpochAlertPill & #allChatsSummaryLabel
  panelView = 'full';
  activeTab = 'cockpit';
  ctx.applyLiveTelemetry({
    activeWorkspace: 'c:/ws-a',
    telemetry: { activeChat: { steps: 4, ramSavedTokens: 2500, lastContextTokens: 98400 } },
    compaction: { epoch: 1, fillPercent: 82, thresholdTokens: 120000, lastPromptTokens: 98400 },
  });

  const pill = elements.get('topEpochAlertPill');
  const capsule = elements.get('wsSwitcherCapsule');
  const label = elements.get('compactionLabel');
  const summary = elements.get('allChatsSummaryLabel');

  assert.equal(pill.style.display, 'inline-flex', 'Global #topEpochAlertPill must appear off memory tab when fill >= 70%');
  assert.equal(pill.className, 'ws-epoch-seg is-warn');
  assert.match(pill.textContent, /82%/);
  assert.equal(capsule.classList.contains('has-epoch'), true, '#wsSwitcherCapsule must gain has-epoch class');
  assert.equal(ctx._lastCompactionSnapshot.fillPercent, 82, '_lastCompactionSnapshot must update off memory tab');
  assert.match(summary.textContent, /82%/, '#allChatsSummaryLabel must update off memory tab');
  assert.equal(label.textContent, '', 'Deferred memoryContextCard DOM must stay unrendered while on cockpit');

  // 3. Crossing 90% upgrades pill to is-crit off memory tab
  ctx.applyLiveTelemetry({
    activeWorkspace: 'c:/ws-a',
    telemetry: { activeChat: { steps: 5, ramSavedTokens: 2800, lastContextTokens: 112800 } },
    compaction: { epoch: 1, fillPercent: 94, thresholdTokens: 120000, lastPromptTokens: 112800 },
  });
  assert.equal(pill.className, 'ws-epoch-seg is-crit');
  assert.match(pill.textContent, /94%/);

  // 4. Workspace reset while off memory tab hides #topEpochAlertPill and clears has-epoch
  ctx.resetWorkspaceTelemetryCaches();
  assert.equal(pill.style.display, 'none', 'resetWorkspaceTelemetryCaches must hide #topEpochAlertPill');
  assert.equal(capsule.classList.contains('has-epoch'), false, 'resetWorkspaceTelemetryCaches must remove has-epoch');
  assert.equal(ctx._lastCompactionSnapshot, null);

  // 5. ensurePanelSectionsLoaded(['compaction']) off memory tab also updates #topEpochAlertPill immediately
  sectionResponse = {
    ok: true,
    includedSections: ['compaction'],
    compaction: { epoch: 2, fillPercent: 76, thresholdTokens: 120000, lastPromptTokens: 91200 },
  };
  await ctx.ensurePanelSectionsLoaded(['compaction']);
  assert.equal(pill.style.display, 'inline-flex', 'ensurePanelSectionsLoaded must update #topEpochAlertPill off memory tab');
  assert.equal(pill.className, 'ws-epoch-seg is-warn');
  assert.match(pill.textContent, /76%/);
});

test('AUD-1009: applyLiveTelemetry and ensurePanelSectionsLoaded sync Sentinel findings before deferring sentinelSectionCard', async () => {
  const telSrc = readRepo('sidecars/panel/ui-src/js/02-telemetry-cards.js');
  const senSrc = readRepo('sidecars/panel/ui-src/js/04-sentinel-layout.js');
  const dockSrc = readRepo('sidecars/panel/ui-src/js/04b-guard-dock.js');

  const schedBlock = extractBlock(telSrc, /const _visibleBlockIds = new Set\(\);/, /\n\s*function syncLoadedSectionsFromPayload\(/);
  const sectionsBlock = extractBlock(telSrc, /async function ensurePanelSectionsLoaded\(/, /\n\s*function refreshBlockVisibilityObserver\(/);
  const liveBlock = extractBlock(telSrc, /function buildTelemetrySignature\(/, /\n\s*let _agHasLiveTasks = false;/);

  const normFn = extractBlock(senSrc, /function normalizeSentinelFindingEntry\(/, /\n\s*let _sentinelFixCooldownUntil =/);
  const syncSenFn = extractBlock(senSrc, /function syncSentinelNormalizedFindings\(/, /\n\s*function renderSentinelStatus\(/);
  const dockBucketsFn = extractBlock(dockSrc, /function gdGetComputedBuckets\(/, /\n\s*function gdFormatCount\(/);
  const dockSyncFn = extractBlock(dockSrc, /function syncGuardDockFromSentinel\(/, /\n\s*function closeAllGuardMenus\(/);

  let activeTab = 'cockpit';
  let sentinelDomRenderCount = 0;
  const dockSnapshots = [];
  const elements = new Map([
    ['sentinelSectionCard', makeFakeElement('sentinelSectionCard', { tabPanel: 'bugs' })],
    ['swarmBehaviorCard', makeFakeElement('swarmBehaviorCard', { tabPanel: 'behavior' })],
    ['swarmTelemetryCard', makeFakeElement('swarmTelemetryCard', { tabPanel: 'economy' })],
  ]);

  let sectionResponse = null;
  const ctx = vm.createContext({
    console,
    Math,
    Number,
    String,
    Boolean,
    Array,
    Object,
    Set,
    Promise,
    Date,
    isRu: () => false,
    getUiLanguage: () => 'en',
    L: (_ru, en) => en,
    pickText: (o, _ruK, enK, fb) => (o && o[enK]) || fb || '',
    normalizePanelFullTab: (t) => t || 'cockpit',
    normalizeWsClientKey: (w) => String(w || '').toLowerCase(),
    currentState: {},
    lastPayloadCache: { wiretapFaults: [] },
    telemetryLastSig: '',
    _lastTelemetrySnapshot: null,
    _lastRoiTimeline: null,
    _lastQuotaPacerSnap: null,
    _selectedWorkspaceMode: '__auto__',
    _activeWorkspaceResolved: 'c:/ws-a',
    _gpuPullActiveUi: false,
    _hwHasLiveActivity: false,
    _lastNormalizedSentinelFindings: [],
    _lastSentinelAlertCounts: { errs: 0, warns: 0, bugbot: 0 },
    _lastGuardPulse: null,
    _latestWiretapFault: null,
    _gdDismissedBugsSig: '',
    _gdAutoOpenedBugsLite: false,
    getWsEpochSafe: () => 1,
    gdComputeBugsSig: () => '',
    syncLoadedSectionsFromPayload: () => {},
    syncFooterPluginVersion: () => {},
    renderWorkspaceSwitcher: () => {},
    syncWorkspaceSwitcherBadge: () => {},
    renderWiretapAndQuota: () => {},
    syncSwarmHeaderPills: () => {},
    renderSwarmTelemetry: () => {},
    renderTelemetry: () => {},
    renderRoiTimeline: () => {},
    renderCircuitBreaker: () => {},
    updateAutopilotLiveText: () => {},
    syncGlobalCompactionIndicators: () => {},
    renderCompaction: () => {},
    renderBayesian: () => {},
    renderTaskProgressAndHud: () => {},
    renderSentinelStatus: () => { sentinelDomRenderCount += 1; },
    renderGuardDock(pulse) {
      if (pulse && typeof pulse === 'object') ctx._lastGuardPulse = pulse;
      const b = ctx.gdGetComputedBuckets();
      dockSnapshots.push({
        count: b.bugs.count,
        sentinelLen: b.bugs.sentinelList.length,
        firstLoc: b.bugs.sentinelList[0] ? b.bugs.sentinelList[0].loc : '',
      });
    },
    panelFetch: async () => ({ ok: true, json: async () => sectionResponse }),
    document: {
      body: {
        getAttribute: (name) => {
          if (name === 'data-panel-view') return 'full';
          if (name === 'data-full-tab') return activeTab;
          return '';
        },
      },
      getElementById: (id) => elements.get(id) || null,
    },
  });

  vm.runInContext(
    [normFn, syncSenFn, dockBucketsFn, dockSyncFn, schedBlock, sectionsBlock, liveBlock].join('\n'),
    ctx
  );

  // 1. New Sentinel finding arrives via applyLiveTelemetry while user is on cockpit tab
  ctx.applyLiveTelemetry({
    activeWorkspace: 'c:/ws-a',
    telemetry: { steps: 1 },
    sentinel: {
      shadowGuard: {
        errorCount: 1,
        warnCount: 0,
        issues: [{ file: 'src/app.mjs', line: 42, issueEn: 'Broken export foo' }],
      },
      bugBot: { findingsCount: 0, findings: [] },
    },
    guardPulse: { bugs: { sentinelErrors: 1, sentinelWarnings: 0, bugBotCount: 0, wiretapCount: 0 } },
  });

  assert.equal(sentinelDomRenderCount, 0, 'sentinelSectionCard DOM render must remain deferred while on cockpit');
  assert.equal(ctx._lastNormalizedSentinelFindings.length, 1, '_lastNormalizedSentinelFindings must sync immediately off bugs tab');
  assert.equal(dockSnapshots.at(-1).count, 1);
  assert.equal(dockSnapshots.at(-1).sentinelLen, 1, 'Guard Dock Bugs drawer must see populated sentinel rows');
  assert.equal(dockSnapshots.at(-1).firstLoc, 'src/app.mjs:L42');

  // 2. Sentinel finding is cleared in next telemetry poll while still on cockpit tab
  ctx.applyLiveTelemetry({
    activeWorkspace: 'c:/ws-a',
    telemetry: { steps: 2 },
    sentinel: {
      shadowGuard: { errorCount: 0, warnCount: 0, issues: [] },
      bugBot: { findingsCount: 0, findings: [] },
    },
    guardPulse: { bugs: { sentinelErrors: 0, sentinelWarnings: 0, bugBotCount: 0, wiretapCount: 0 } },
  });

  assert.equal(ctx._lastNormalizedSentinelFindings.length, 0, 'Cleared findings must empty _lastNormalizedSentinelFindings');
  assert.equal(ctx._lastSentinelAlertCounts.errs, 0, 'Cleared findings must zero _lastSentinelAlertCounts');
  assert.equal(dockSnapshots.at(-1).count, 0, 'Guard Dock Bugs badge must clear to 0 without visiting bugs tab');
  assert.equal(dockSnapshots.at(-1).sentinelLen, 0);

  // 3. ensurePanelSectionsLoaded(['hw']) loads fresh sentinel findings off bugs tab
  sectionResponse = {
    ok: true,
    includedSections: ['hw'],
    sentinel: {
      shadowGuard: {
        errorCount: 2,
        warnCount: 0,
        issues: [
          { file: 'src/x.mjs', line: 7, issueEn: 'Missing import X' },
          { file: 'src/y.mjs', line: 19, issueEn: 'Missing import Y' },
        ],
      },
      bugBot: { findingsCount: 0, findings: [] },
    },
  };
  await ctx.ensurePanelSectionsLoaded(['hw']);
  assert.equal(sentinelDomRenderCount, 0, 'sentinelSectionCard must remain deferred on cockpit');
  assert.equal(ctx._lastNormalizedSentinelFindings.length, 2, 'ensurePanelSectionsLoaded must sync normalized findings');
  assert.equal(dockSnapshots.at(-1).count, 2, 'Guard Dock must refresh immediately after ensurePanelSectionsLoaded');
  assert.equal(dockSnapshots.at(-1).sentinelLen, 2);
});

test('AUD-1008: getEffectiveToggleFlag reads stateObj + hookProfile overrides instead of unrendered hardware DOM checkboxes', () => {
  const src = readRepo('sidecars/panel/ui-src/js/02-telemetry-cards.js');
  const presetsBlock = extractBlock(src, /const HOOK_PROFILE_UI_OVERRIDES =/, /\n\s*function applyUnifiedPreset\(/);

  // Build unrendered DOM where all 9 hardware checkboxes start false (matching head-body.html before renderGpuAndRam runs)
  const hwKeys = [
    'gpuSemanticSearch', 'gpuAutoDistillLogs', 'gpuPostEditCritic',
    'cpuTrigramIndex', 'cpuCrossRerank', 'cpuParallelVerify',
    'cpuSotaEngines', 'ramSotaEngines', 'gpuWarmHostRamCache',
  ];
  const elements = new Map();
  for (const k of hwKeys) {
    elements.set('chk-' + k, makeFakeElement('chk-' + k, { checked: false }));
  }

  const presetButtons = ['eco', 'balance', 'turbo'].map((p) =>
    makeFakeElement('btn-unified-' + p, { attrs: { 'data-unified-preset': p }, dataset: { unifiedPreset: p } })
  );
  elements.set('unifiedPresetGroup', makeFakeElement('unifiedPresetGroup', { children: presetButtons }));
  elements.set('unifiedPresetCustomPill', makeFakeElement('unifiedPresetCustomPill', { display: 'none' }));
  elements.set('unifiedPresetSummary', makeFakeElement('unifiedPresetSummary'));
  elements.set('unifiedPresetBar', makeFakeElement('unifiedPresetBar'));
  elements.set('composerCtxMode', makeFakeElement('composerCtxMode'));
  elements.set('hwEnginesCountBadge', makeFakeElement('hwEnginesCountBadge'));
  elements.set('sentinelEnginesCountBadge', makeFakeElement('sentinelEnginesCountBadge'));
  elements.set('intelBudgetCountBadge', makeFakeElement('intelBudgetCountBadge'));
  elements.set('safetyContoursCountBadge', makeFakeElement('safetyContoursCountBadge'));

  const ctx = vm.createContext({
    console,
    Object,
    Array,
    Set,
    Boolean,
    String,
    Number,
    L: (_ru, en) => en,
    currentState: {},
    document: {
      getElementById: (id) => elements.get(id) || null,
      querySelectorAll: (sel) => {
        if (sel === '#unifiedPresetGroup button[data-unified-preset]') return presetButtons;
        return [];
      },
    },
  });

  vm.runInContext(
    presetsBlock + '\nthis.__UNIFIED_PRESETS = UNIFIED_PRESETS;\nthis.__TOGGLE_PRESET_GROUPS = TOGGLE_PRESET_GROUPS;',
    ctx
  );

  function buildPresetState(presetName) {
    const def = ctx.__UNIFIED_PRESETS[presetName];
    return Object.assign(
      {},
      ctx.__TOGGLE_PRESET_GROUPS.hw.presets[def.hw],
      ctx.__TOGGLE_PRESET_GROUPS.sentinel.presets[def.sentinel],
      ctx.__TOGGLE_PRESET_GROUPS.intel.presets[def.intel],
      ctx.__TOGGLE_PRESET_GROUPS.safety.presets[def.safety],
      { hookProfile: def.hookProfile }
    );
  }

  // 1. Balance preset must be detected even though all 9 hardware DOM checkboxes are stale false
  const balanceState = buildPresetState('balance');
  ctx.applyHookProfileOverridesToUi(balanceState.hookProfile, balanceState);
  assert.equal(ctx.detectUnifiedPreset(balanceState), 'balance');
  assert.equal(elements.get('hwEnginesCountBadge').textContent, '7/9');
  assert.equal(elements.get('unifiedPresetCustomPill').style.display, 'none');
  assert.equal(presetButtons[1].classList.contains('active'), true, 'Balance button must be active');
  assert.match(elements.get('composerCtxMode').textContent, /Balanced/);

  // 2. Eco preset must be detected with 2/9 hw badge
  const ecoState = buildPresetState('eco');
  ctx.applyHookProfileOverridesToUi(ecoState.hookProfile, ecoState);
  assert.equal(ctx.detectUnifiedPreset(ecoState), 'eco');
  assert.equal(elements.get('hwEnginesCountBadge').textContent, '2/9');
  assert.equal(elements.get('unifiedPresetCustomPill').style.display, 'none');
  assert.equal(presetButtons[0].classList.contains('active'), true, 'Eco button must be active');
  assert.match(elements.get('composerCtxMode').textContent, /Eco/);

  // 3. Turbo preset must be detected with 9/9 hw badge even if DOM checkboxes were mutated to false
  const turboState = buildPresetState('turbo');
  for (const k of hwKeys) elements.get('chk-' + k).checked = false;
  ctx.applyHookProfileOverridesToUi(turboState.hookProfile, turboState);
  assert.equal(ctx.detectUnifiedPreset(turboState), 'turbo');
  assert.equal(elements.get('hwEnginesCountBadge').textContent, '9/9');
  assert.equal(elements.get('unifiedPresetCustomPill').style.display, 'none');
  assert.equal(presetButtons[2].classList.contains('active'), true, 'Turbo button must be active');
  assert.match(elements.get('composerCtxMode').textContent, /Turbo/);

  // 4. Rollback scenario: DOM checkboxes had optimistic Turbo=true, state rolled back to Eco -> Eco detected cleanly
  for (const k of hwKeys) elements.get('chk-' + k).checked = true;
  ctx.syncTogglePresetsUi(ecoState);
  assert.equal(ctx.detectUnifiedPreset(ecoState), 'eco');
  assert.equal(elements.get('hwEnginesCountBadge').textContent, '2/9');

  // 5. applyHookProfileOverridesToUi with new profile ('minimal') before currentState.hookProfile mutates respects override
  ctx.applyHookProfileOverridesToUi('minimal', balanceState);
  assert.equal(elements.get('hwEnginesCountBadge').textContent, '6/9', 'minimal hookProfile must force gpuPostEditCritic=false in badge count');
});

test('AUD-1011: resetWorkspaceTelemetryCaches clears _pendingBlockRenders and _pendingHwRenderArgs so stale workspace closures cannot run', () => {
  const src = readRepo('sidecars/panel/ui-src/js/02-telemetry-cards.js');
  const schedBlock = extractBlock(src, /const _visibleBlockIds = new Set\(\);/, /\n\s*function syncLoadedSectionsFromPayload\(/);
  const resetBlock = extractJsFunction(src, 'function resetWorkspaceTelemetryCaches(');
  const langFlushBlock = extractJsFunction(src, 'function flushAllRendersForLanguageChange(');

  let activeTab = 'cockpit';
  const executedStale = [];
  const elements = new Map([
    ['checkpointsCard', makeFakeElement('checkpointsCard', { tabPanel: 'bugs' })],
    ['expertPitfallsBox', makeFakeElement('expertPitfallsBox', { tabPanel: 'memory' })],
    ['memoryContextCard', makeFakeElement('memoryContextCard', { tabPanel: 'memory' })],
    ['gpuRamCard', makeFakeElement('gpuRamCard', { tabPanel: 'hardware' })],
    ['expertRamGpuFieldset', makeFakeElement('expertRamGpuFieldset', { tabPanel: 'hardware' })],
    ['topEpochAlertPill', makeFakeElement('topEpochAlertPill', { display: 'inline-flex' })],
    ['wsSwitcherCapsule', makeFakeElement('wsSwitcherCapsule', { classes: ['has-epoch'] })],
  ]);

  const ctx = vm.createContext({
    console,
    Object,
    Array,
    Set,
    Boolean,
    String,
    Number,
    normalizePanelFullTab: (t) => t || 'cockpit',
    currentState: {},
    lastPayloadCache: null,
    _lastTelemetrySnapshot: null,
    _lastCompactionSnapshot: { epoch: 2, fillPercent: 85 },
    _latestCheckpointsList: [{ id: 'cp-ws-a' }],
    _latestTurnCheckpointsList: [],
    _latestWorktreesList: [],
    _latestVictoryRecipes: [],
    _latestFederatedPeers: [],
    _latestKnowledgeStats: null,
    _latestPitfallsList: [{ id: 'pf-ws-a' }],
    _lastAgentShieldData: null,
    _lastProjectInstinctsData: null,
    _lastSetupDoctorData: null,
    _lastHealthDoctorData: null,
    _lastHealthDoctorLog: [],
    _lastSessionEpisodesData: null,
    _lastGatesData: null,
    _lastGraphifyData: null,
    _lastShortcutDebtData: null,
    _lastGraphDebtKind: '',
    renderGpuAndRam: (gpu) => { executedStale.push('gpu:' + (gpu && gpu.ws)); },
    document: {
      body: {
        getAttribute: (name) => {
          if (name === 'data-panel-view') return 'full';
          if (name === 'data-full-tab') return activeTab;
          return '';
        },
      },
      getElementById: (id) => elements.get(id) || null,
    },
  });

  vm.runInContext(
    [
      schedBlock,
      resetBlock,
      langFlushBlock,
      'this.__getPendingKeys = () => Object.keys(_pendingBlockRenders);',
      'this.__getPendingHwArgs = () => _pendingHwRenderArgs;',
    ].join('\n'),
    ctx
  );

  // 1. Park Project A deferred closures & hw args while on cockpit
  ctx.scheduleBlockRender('checkpointsCard', () => executedStale.push('checkpoints:ws-a'));
  ctx.scheduleBlockRender('expertPitfallsBox', () => executedStale.push('pitfalls:ws-a'));
  ctx.scheduleBlockRender('memoryContextCard', () => executedStale.push('compaction:ws-a'));
  ctx.scheduleHwBlockRender({ ws: 'ws-a' }, null, {}, null);

  assert.ok(ctx.__getPendingKeys().length >= 4, 'Project A closures must be parked in _pendingBlockRenders');
  assert.notEqual(ctx.__getPendingHwArgs(), null, '_pendingHwRenderArgs must hold Project A args before reset');

  // 2. Switch workspace -> resetWorkspaceTelemetryCaches runs
  ctx.resetWorkspaceTelemetryCaches();
  assert.deepEqual(Array.from(ctx.__getPendingKeys()), [], 'resetWorkspaceTelemetryCaches must clear all _pendingBlockRenders entries');
  assert.equal(ctx.__getPendingHwArgs(), null, 'resetWorkspaceTelemetryCaches must clear _pendingHwRenderArgs');

  // 3. Switching to bugs/memory/hardware or changing language must NOT execute Project A closures
  for (const tab of ['bugs', 'memory', 'hardware']) {
    activeTab = tab;
    ctx.flushVisibleBlockRenders({ ignoreObserver: true });
  }
  ctx.flushAllRendersForLanguageChange();
  assert.deepEqual(executedStale, [], 'Zero stale Project A closures may execute after workspace cache reset');
});

test('Generated artifact sync: sidecars/panel/ui.html matches sidecars/panel/ui-src/*', () => {
  const res = buildPanelUi({ repoRoot: ROOT_DIR, checkOnly: true });
  assert.equal(res.ok, true, 'sidecars/panel/ui.html must be in sync with ui-src');
});
