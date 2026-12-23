import './helpers/router-test-env.mjs';
import { readPanelProjectGraphJsBundle, readPanelServerBundle, readPanelStylesBundle, readPanelTelemetryJsBundle } from './helpers/source-bundle.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');

function readUiSrc(rel) {
  const norm = String(rel || '').replace(/\\/g, '/');
  if (norm === 'styles.css') return readPanelStylesBundle(ROOT_DIR);
  if (norm === 'js/02-telemetry-cards.js') return readPanelTelemetryJsBundle(ROOT_DIR);
  if (norm === 'js/07-project-graph.js') return readPanelProjectGraphJsBundle(ROOT_DIR);
  return fs.readFileSync(path.join(ROOT_DIR, 'sidecars/panel/ui-src', rel), 'utf8');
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

function makeClassList(initial = []) {
  const set = new Set(initial);
  return {
    add: (...cls) => cls.forEach((c) => set.add(c)),
    remove: (...cls) => cls.forEach((c) => set.delete(c)),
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
    contains: (c) => set.has(c),
  };
}

function makeMockEl(id = '', initialClasses = []) {
  return {
    id,
    style: {},
    hidden: false,
    disabled: false,
    textContent: '',
    innerHTML: '',
    src: '',
    attrs: {},
    classList: makeClassList(initialClasses),
    setAttribute(k, v) { this.attrs[k] = String(v); },
    getAttribute(k) { return this.attrs[k] ?? null; },
    removeAttribute(k) { delete this.attrs[k]; },
    appendChild(child) { this.textContent += child?.textContent || ''; },
    querySelector() { return null; },
  };
}

test('HIGH-39: buildTelemetrySignature tracks composerHandoff, activeChats details & combo cooldowns; applyLiveTelemetry delivers handoff even on idle', () => {
  const src = readUiSrc('js/02-telemetry-cards.js');
  const fnSig = extractFn(src, 'function buildTelemetrySignature(data)');
  const fnApply = extractFn(src, 'function applyLiveTelemetry(data)');

  const handoffs = [];
  const sandbox = {
    telemetryLastSig: '',
    lastPayloadCache: {},
    currentState: {},
    detectedProjectInfo: null,
    _activeWorkspaceResolved: 'C:/repo',
    _selectedWorkspaceMode: '__auto__',
    _autoWorkspaceRefreshInFlight: false,
    _lastTelemetrySnapshot: null,
    _lastRoiTimeline: null,
    _lastQuotaPacerSnap: null,
    _hwHasLiveActivity: false,
    _gpuPullActiveUi: false,
    document: { body: makeMockEl('body') },
    getUiLanguage: () => 'ru',
    checkUiHotReload: () => false,
    syncFooterPluginVersion: () => {},
    normalizeWsClientKey: (s) => String(s || '').toLowerCase(),
    renderWorkspaceSwitcher: () => {},
    renderSmartPilotBanner: () => {},
    syncLoadedSectionsFromPayload: () => {},
    renderWiretapAndQuota: () => {},
    syncSwarmHeaderPills: () => {},
    scheduleBlockRender: () => {},
    renderSwarmTelemetry: () => {},
    renderTelemetry: () => {},
    renderRoiTimeline: () => {},
    renderCircuitBreaker: () => {},
    updateAutopilotLiveText: () => {},
    renderCompaction: () => {},
    scheduleHwBlockRender: () => {},
    renderSentinelStatus: () => {},
    renderGuardDock: () => {},
    renderBayesian: () => {},
    renderTaskProgressAndHud: () => {},
    applyExternalComposerHandoff: (h) => { handoffs.push(h); },
  };
  vm.runInNewContext(`${fnSig}\n${fnApply}`, sandbox);

  const basePayload = {
    telemetry: { counts: { S: 1 } },
    taskProgress: {
      status: 'running',
      activeChats: [
        {
          conversationId: 'c1',
          status: 'running',
          percent: 50,
          formattedText: 'step',
          subagents: [{ id: 's1', status: 'running', step: 'scan' }],
          backgroundTasks: [{ id: 'b1', status: 'running' }],
          steps: [{ status: 'in_progress', title: 'A' }],
          activeSkills: ['model-router'],
        },
      ],
    },
    quotaPacer: {
      status: 'calm',
      utilizationPct: 10,
      combo: { selected: 'neon', activeCooldowns: [], skippedOnCooldown: [] },
    },
    activeWorkspace: 'C:/repo',
  };

  const sigBase = sandbox.buildTelemetrySignature(basePayload);
  const sigSubagentChanged = sandbox.buildTelemetrySignature({
    ...basePayload,
    taskProgress: {
      ...basePayload.taskProgress,
      activeChats: [{ ...basePayload.taskProgress.activeChats[0], subagents: [{ id: 's1', status: 'done', step: 'done' }] }],
    },
  });
  assert.notEqual(sigBase, sigSubagentChanged, 'subagent change must invalidate telemetryLastSig');

  const sigBgChanged = sandbox.buildTelemetrySignature({
    ...basePayload,
    taskProgress: {
      ...basePayload.taskProgress,
      activeChats: [{ ...basePayload.taskProgress.activeChats[0], backgroundTasks: [{ id: 'b1', status: 'done' }] }],
    },
  });
  assert.notEqual(sigBase, sigBgChanged, 'backgroundTask change must invalidate telemetryLastSig');

  const sigComboChanged = sandbox.buildTelemetrySignature({
    ...basePayload,
    quotaPacer: {
      ...basePayload.quotaPacer,
      combo: { selected: 'hydrogen', activeCooldowns: ['neon'], skippedOnCooldown: ['neon'] },
    },
  });
  assert.notEqual(sigBase, sigComboChanged, 'combo cooldown change must invalidate telemetryLastSig');

  // Deliver handoff on second idle tick even when telemetry counters did not change
  sandbox.applyLiveTelemetry(basePayload);
  assert.equal(handoffs.length, 0);
  sandbox.applyLiveTelemetry({ ...basePayload, composerHandoff: { seq: 42, prompt: 'Explain graph' } });
  assert.equal(handoffs.length, 1);
  assert.equal(handoffs[0].seq, 42);
});

test('HIGH-40: resetWorkspaceScopedClientState resets caches & wsEpoch guards discard stale async loader responses', async () => {
  const wizSrc = readUiSrc('js/01-workspace-wizard.js');
  const telSrc = readUiSrc('js/02-telemetry-cards.js');

  const fnResetClient = extractFn(wizSrc, 'function resetWorkspaceScopedClientState()');
  const fnResetCaches = extractFn(telSrc, 'function resetWorkspaceTelemetryCaches()');
  const fnShield = extractFn(telSrc, 'async function runAgentShield()');
  const fnInstincts = extractFn(telSrc, 'async function loadProjectInstincts(opts)');
  const fnDoctor = extractFn(telSrc, 'async function loadSetupDoctor()');
  const fnEpisodes = extractFn(telSrc, 'async function loadSessionEpisodes()');
  const fnGates = extractFn(telSrc, 'async function refreshGatesStatus(opts)');
  const fnGraph = extractFn(telSrc, 'async function loadGraphifyOverview(opts)');
  const fnDebt = extractFn(telSrc, 'async function loadShortcutDebt(opts)');

  let epoch = 1;
  let sentinelReset = 0;
  let guardReset = 0;
  let ragCleared = 0;
  let doctorClosed = 0;
  let graphDrawerClosed = 0;
  let shieldRendered = 0;
  let instinctsRendered = 0;
  let doctorRendered = 0;
  let episodesRendered = 0;
  let gatesRendered = 0;
  let graphRendered = 0;
  let debtRendered = 0;

  const els = {
    setupDoctorBox: makeMockEl('setupDoctorBox'),
    graphDebtStatusBadge: makeMockEl('graphDebtStatusBadge'),
    agentShieldBadge: makeMockEl('agentShieldBadge'),
    agentShieldSummary: makeMockEl('agentShieldSummary'),
    projectInstinctsList: makeMockEl('projectInstinctsList'),
    sessionEpisodesContainer: makeMockEl('sessionEpisodesContainer'),
    gatesStatusBadge: makeMockEl('gatesStatusBadge'),
    graphDebtDrawer: makeMockEl('graphDebtDrawer'),
    smartBannerDoctorBtn: makeMockEl('smartBannerDoctorBtn'),
  };

  const pendingResolvers = [];
  const sandbox = {
    L: (ru) => ru,
    escapeHtml: (s) => String(s),
    document: {
      getElementById: (id) => els[id] || null,
      createElement: () => makeMockEl('div'),
    },
    getPanelWorkspaceEpoch: () => epoch,
    _activeFallbackSidecarConvId: 'conv-a',
    _activeTurnDiffPreview: { id: 'diff-a' },
    _loadedPanelSections: new Set(['memory']),
    _inFlightPanelSections: new Set(['memory']),
    lastPayloadCache: { pitfalls: [1], shadowWorktrees: [2], keepGlobal: true },
    telemetryLastSig: 'sig-a',
    _latestCheckpointsList: [{ id: 'cp-a' }],
    _latestTurnCheckpointsList: [{ id: 'tc-a' }],
    _latestWorktreesList: [{ id: 'wt-a' }],
    _latestVictoryRecipes: [{ id: 'vr-a' }],
    _latestFederatedPeers: [{ path: 'p-a' }],
    _latestKnowledgeStats: { total: 5 },
    _latestPitfallsList: [{ id: 'pf-a' }],
    _lastCompactionSnapshot: { pct: 50 },
    _lastAgentShieldData: { score: 90 },
    _lastProjectInstinctsData: [{ id: 'in-a' }],
    _lastSetupDoctorData: { ok: true },
    _lastHealthDoctorData: { ok: true },
    _lastHealthDoctorLog: [{ ok: true }],
    _lastSessionEpisodesData: [{ id: 'ep-a' }],
    _lastGatesData: { total: 2 },
    _lastGraphifyData: { ok: true },
    _lastShortcutDebtData: { items: [1] },
    _lastGraphDebtKind: 'graph',
    _setupDoctorLoadSeq: 0,
    _setupDoctorAutoCloseTimer: 0,
    _graphDebtReqSeq: 0,
    resetSentinelTransientState: () => { sentinelReset += 1; },
    resetGuardDockTransientState: () => { guardReset += 1; },
    clearLocalRagChat: () => { ragCleared += 1; },
    closeSetupDoctor: () => { doctorClosed += 1; },
    closeGraphDebtDrawer: () => { graphDrawerClosed += 1; },
    syncGraphDebtButtonsActiveState: () => {},
    renderAgentShieldData: () => { shieldRendered += 1; },
    renderProjectInstinctsList: () => { instinctsRendered += 1; },
    renderSetupDoctorReport: () => { doctorRendered += 1; },
    renderSessionEpisodesData: () => { episodesRendered += 1; },
    renderGatesStatusData: () => { gatesRendered += 1; },
    renderGraphifyData: () => { graphRendered += 1; },
    renderShortcutDebtData: () => { debtRendered += 1; },
    renderKnowledgeHub: () => {},
    flashStatus: () => {},
    panelFetch: () => new Promise((resolve) => {
      pendingResolvers.push(() => resolve({
        ok: true,
        json: async () => ({ ok: true, items: [{ id: 'stale' }], total: 1 }),
      }));
    }),
  };

  vm.runInNewContext(
    [fnResetCaches, fnResetClient, fnShield, fnInstincts, fnDoctor, fnEpisodes, fnGates, fnGraph, fnDebt].join('\n'),
    sandbox
  );

  // 1. Reset clears every workspace-scoped cache and invokes transient reset hooks
  sandbox.resetWorkspaceScopedClientState();
  assert.equal(sandbox._latestWorktreesList.length, 0);
  assert.equal(sandbox._latestVictoryRecipes.length, 0);
  assert.equal(sandbox._latestKnowledgeStats, null);
  assert.equal(sandbox._lastAgentShieldData, null);
  assert.equal(sandbox._lastSetupDoctorData, null);
  assert.equal(sandbox._lastHealthDoctorData, null);
  assert.equal(sandbox._lastGatesData, null);
  assert.equal(sandbox._lastGraphifyData, null);
  assert.equal(sandbox._lastShortcutDebtData, null);
  assert.equal(sandbox.lastPayloadCache.pitfalls, undefined);
  assert.equal(sandbox.lastPayloadCache.keepGlobal, true);
  assert.equal(sentinelReset, 1);
  assert.equal(guardReset, 1);
  assert.equal(ragCleared, 1);
  assert.equal(doctorClosed, 1);
  assert.equal(graphDrawerClosed, 1);

  // 2. Start all async loaders on epoch 1, switch workspace to epoch 2, resolve fetches -> zero stale renders
  els.graphDebtDrawer.style.display = 'none';
  const promises = [
    sandbox.runAgentShield(),
    sandbox.loadProjectInstincts({ silent: true }),
    sandbox.loadSetupDoctor(),
    sandbox.loadSessionEpisodes(),
    sandbox.refreshGatesStatus({ silent: true }),
    sandbox.loadGraphifyOverview({ force: true }),
    sandbox.loadShortcutDebt({ force: true }),
  ];
  epoch = 2;
  while (pendingResolvers.length > 0) pendingResolvers.shift()();
  await Promise.all(promises);

  assert.equal(shieldRendered, 0, 'stale runAgentShield response must be dropped');
  assert.equal(instinctsRendered, 0, 'stale loadProjectInstincts response must be dropped');
  assert.equal(doctorRendered, 0, 'stale loadSetupDoctor response must be dropped');
  assert.equal(episodesRendered, 0, 'stale loadSessionEpisodes response must be dropped');
  assert.equal(gatesRendered, 0, 'stale refreshGatesStatus response must be dropped');
  assert.equal(graphRendered, 0, 'stale loadGraphifyOverview response must be dropped');
  assert.equal(debtRendered, 0, 'stale loadShortcutDebt response must be dropped');
});

test('MED-06: panelFetch sends X-Sidecar-Token header without leaking ?token= into URL query string', async () => {
  const wizSrc = readUiSrc('js/01-workspace-wizard.js');
  const fnPanelFetch = extractFn(wizSrc, 'async function panelFetch(url, options)');
  const calls = [];
  const sandbox = {
    PANEL_AUTH_HEADER: 'antigravity-v38',
    _cachedSidecarOpenWorkspaces: [],
    _initialAuthCode: '',
    window: {},
    ensureExchangedSidecarToken: async () => {},
    getEffectiveSidecarToken: () => 'secret-tok-xyz',
    getEffectivePanelRootParam: () => '',
    nativeFetch: async (url, opts) => {
      calls.push({ url, opts });
      return { ok: true, json: async () => ({ ok: true }) };
    },
  };
  vm.runInNewContext(fnPanelFetch, sandbox);
  await sandbox.panelFetch('/api/state?sections=core', { method: 'GET' });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].opts.headers['X-Sidecar-Token'], 'secret-tok-xyz');
  assert.equal(calls[0].url.includes('token='), false, 'panelFetch must not append token= to query string');
});

test('MED-44: clearComposerScreenshot resets _composerVisionBusy & guards stale FileReader.onload', () => {
  const src = readUiSrc('js/06-smart-composer.js');
  const fnClear = extractFn(src, 'function clearComposerScreenshot()');
  const fnSync = extractFn(src, 'function syncComposerActionButtonsUi()');
  const fnAttach = extractFn(src, 'function attachComposerScreenshotFile(file)');

  const btnVision = makeMockEl('btnAnalyzeVision');
  const previewBar = makeMockEl('composerImagePreviewBar');
  const thumb = makeMockEl('composerImageThumb');
  const meta = makeMockEl('composerImageMeta');
  const readers = [];

  class FakeFileReader {
    readAsDataURL(file) {
      this._file = file;
      readers.push(this);
    }
  }

  const sandbox = {
    L: (ru) => ru,
    FileReader: FakeFileReader,
    document: {
      getElementById: (id) => ({
        btnAnalyzeVision: btnVision,
        composerImagePreviewBar: previewBar,
        composerImageThumb: thumb,
        composerImageMeta: meta,
      }[id] || null),
    },
    _composerVisionEpoch: 1,
    _composerAttachSeq: 0,
    _composerVisionBusy: true,
    _composerCommitBusy: false,
    _composerCommitShowZeroTokBadge: false,
    _composerVisionAbortCtrl: { abort() {} },
    _composerAttachedImageB64: 'data:image/png;base64,OLD',
    flashComposerStatus: () => {},
  };

  vm.runInNewContext(`${fnClear}\n${fnSync}\n${fnAttach}`, sandbox);

  // Scenario A: clearing mid-analysis resets _composerVisionBusy so syncComposerActionButtonsUi does not flip back to "Анализ…"
  sandbox.clearComposerScreenshot();
  assert.equal(sandbox._composerVisionBusy, false);
  sandbox.syncComposerActionButtonsUi();
  assert.equal(btnVision.textContent, 'Разобрать UI · 0 тк');

  // Scenario B: attach large file, then clear before FileReader.onload completes -> stale onload dropped
  sandbox.attachComposerScreenshotFile({ type: 'image/png', size: 1024, name: 'first.png' });
  assert.equal(readers.length, 1);
  sandbox.clearComposerScreenshot();
  readers[0].result = 'data:image/png;base64,STALE_FIRST';
  readers[0].onload();
  assert.equal(sandbox._composerAttachedImageB64, '', 'stale FileReader.onload must not restore cleared screenshot');
  assert.equal(previewBar.style.display, 'none');
});

test('MED-45: advisorFineTuneSection is persisted in INLINE_SECTION_IDS', () => {
  const src = readUiSrc('js/04-sentinel-layout.js');
  const m = src.match(/const INLINE_SECTION_IDS = new Set\(\[([\s\S]*?)\]\);/);
  assert.ok(m, 'INLINE_SECTION_IDS definition found');
  assert.ok(m[1].includes("'advisorFineTuneSection'"), 'advisorFineTuneSection must be in INLINE_SECTION_IDS');
});

test('HIGH-41, HIGH-42, HIGH-43, MED-48, MED-49, MED-50: Project Graph state, layout, overlay, WebGL2, standalone palette, Escape & drillFolder fixes', async () => {
  const pgSrc = readUiSrc('js/07-project-graph.js');
  const spSrc = readUiSrc('js/07d-project-graph-spatial.js');

  // HIGH-41: pgSetLayoutMode rehydrates symbolGraphData in symbols view
  {
    const fnLayout = extractFn(pgSrc, 'function pgSetLayoutMode(layout)');
    let hydratedWith = null;
    const rawGraph = { nodes: [{ id: 'a.mjs' }], edges: [] };
    const symGraph = { nodes: [{ id: 'sym:foo', isSymbol: true }], edges: [], isSymbolsView: true };
    const sandbox = {
      pgState: {
        layoutMode: 'layered',
        viewLevel: 'symbols',
        rawGraphData: rawGraph,
        symbolGraphData: symGraph,
        activeLayerTier: 1,
        hoveredLayerTier: 1,
        layerHeaderRects: [1],
      },
      pgHydrateSimulation: (d) => { hydratedWith = d; },
      pgRenderToolbarAndStats: () => {},
    };
    vm.runInNewContext(fnLayout, sandbox);
    sandbox.pgSetLayoutMode('force');
    assert.strictEqual(hydratedWith, symGraph, 'pgSetLayoutMode must rebuild symbolGraphData in symbols mode');
    assert.equal(sandbox.pgState.viewLevel, 'symbols');
  }

  // HIGH-42: pgHydrateSimulation hides #pgEmptyState when simNodes.length > 0
  assert.match(
    pgSrc,
    /const emptyEl = document\.getElementById\('pgEmptyState'\);\s*if \(emptyEl && simNodes\.length > 0\) \{\s*emptyEl\.style\.display = 'none';\s*\}/,
    'pgHydrateSimulation must hide #pgEmptyState when nodes are present'
  );

  // HIGH-43: pgShouldUseWebglRenderer disables WebGL2 in isMacro folders mode
  {
    const fnWebgl = extractFn(spSrc, 'function pgShouldUseWebglRenderer(nodeCount, isMacro)');
    const sandbox = {
      pgGlState: { failed: false, contextLost: false },
      pgState: { renderMode: 'webgl2', graphData: { isMacro: true } },
    };
    vm.runInNewContext(fnWebgl, sandbox);
    assert.equal(sandbox.pgShouldUseWebglRenderer(20, true), false, 'WebGL2 must be disabled in macro folders mode');
    assert.equal(sandbox.pgShouldUseWebglRenderer(20), false, 'WebGL2 must respect pgState.graphData.isMacro fallback');
    sandbox.pgState.graphData = { isMacro: false };
    assert.equal(sandbox.pgShouldUseWebglRenderer(20, false), true, 'WebGL2 remains enabled for flat file graphs');
  }

  // MED-48: pgSyncStandaloneThemeAndLang calls applyPanelCustomColorsDom
  {
    const fnSync = extractFn(pgSrc, 'async function pgSyncStandaloneThemeAndLang()');
    const colorCalls = [];
    const sandbox = {
      currentState: {},
      document: { body: makeMockEl('body'), title: '' },
      pgState: { open: false },
      panelFetch: async () => ({
        ok: true,
        json: async () => ({
          state: {
            panelTheme: 'swiss_mono_light',
            uiLanguage: 'ru',
            panelUiScale: 'auto',
            panelCustomColors: { light: { statusInfo: '#f59e0b' } },
          },
        }),
      }),
      applyPanelThemeDom: () => {},
      applyPanelCustomColorsDom: (c, t, sync) => { colorCalls.push({ c, t, sync }); },
      normalizeUiLanguage: (l) => l,
      applyUiLanguageDom: () => {},
      applyPanelUiScaleDom: () => {},
    };
    vm.runInNewContext(fnSync, sandbox);
    await sandbox.pgSyncStandaloneThemeAndLang();
    assert.equal(colorCalls.length, 1);
    assert.equal(colorCalls[0].c.light.statusInfo, '#f59e0b');
    assert.equal(colorCalls[0].t, 'swiss_mono_light');
    assert.equal(colorCalls[0].sync, true);
  }

  // MED-49: closeProjectGraphModal closes toolbar popovers, aiMenu, cartAuditMenu; Escape guards when modal closed
  {
    const fnClose = extractFn(pgSrc, 'function closeProjectGraphModal()');
    let popoversClosed = 0;
    let aiClosed = 0;
    let cartClosed = 0;
    const modal = makeMockEl('projectGraphModal', ['visible']);
    const sandbox = {
      document: { getElementById: (id) => (id === 'projectGraphModal' ? modal : null) },
      pgState: { open: true, openPopover: 'view', aiMenuOpen: true, cartAuditMenuOpen: true, symbolSeq: 0, semanticSeq: 0 },
      pgAbortActiveAiRequest: () => {},
      pgClearAiMapOverlay: () => {},
      pgIsStandaloneView: () => false,
      pgStopLoop: () => {},
      pgCloseToolbarPopovers: () => { popoversClosed += 1; sandbox.pgState.openPopover = ''; },
      pgToggleAskAiMenu: (v) => { if (v === false) { aiClosed += 1; sandbox.pgState.aiMenuOpen = false; } },
      pgToggleCartAuditMenu: (v) => { if (v === false) { cartClosed += 1; sandbox.pgState.cartAuditMenuOpen = false; } },
      pgCloseNodeContextMenu: () => {},
      pgUpdateHoverTooltip: () => {},
    };
    vm.runInNewContext(fnClose, sandbox);
    sandbox.closeProjectGraphModal();
    assert.equal(sandbox.pgState.open, false);
    assert.equal(popoversClosed, 1);
    assert.equal(aiClosed, 1);
    assert.equal(cartClosed, 1);

    // Popover Escape handler calls preventDefault() so main Escape handler does not close the modal
    assert.match(pgSrc, /if \(!pgState\.open\) return;\s*if \(ev && ev\.key === 'Escape' && pgState\.openPopover\)[\s\S]*ev\.preventDefault\(\)/);
    // pgEnsureAiListeners keydown guards Escape on !pgState.open
    assert.match(pgSrc, /document\.addEventListener\('keydown', function \(ev\) \{\s*if \(ev\.key === 'Escape'\) \{\s*if \(!pgState\.open\) return;/);
  }

  // MED-50: pgSelectNodeById exits active drillFolder when target node is outside drilled folder
  {
    const fnSelect = extractFn(pgSrc, 'function pgSelectNodeById(nodeId)');
    const rawNodes = [
      { id: 'core/a.mjs', x: 10, y: 20 },
      { id: 'sidecars/panel/server.mjs', x: 100, y: 200 },
    ];
    const sandbox = {
      pgState: {
        viewLevel: 'files',
        drillFolder: 'core',
        graphData: { isMacro: false },
        rawGraphData: { nodes: rawNodes, edges: [] },
        nodeById: new Map([['core/a.mjs', rawNodes[0]]]),
        selectedNodeId: 'core/a.mjs',
        camX: 0,
        camY: 0,
      },
      pgHydrateSimulation: (data) => {
        sandbox.pgState.nodeById = new Map(data.nodes.map((n) => [n.id, n]));
      },
      pgDrawGraph: () => {},
      pgRenderInspector: () => {},
      pgStartLoop: () => {},
    };
    vm.runInNewContext(fnSelect, sandbox);
    sandbox.pgSelectNodeById('sidecars/panel/server.mjs');
    assert.equal(sandbox.pgState.drillFolder, '', 'drillFolder must be cleared when navigating to external node');
    assert.equal(sandbox.pgState.selectedNodeId, 'sidecars/panel/server.mjs');
    assert.equal(sandbox.pgState.camX, 100);
    assert.equal(sandbox.pgState.camY, 200);
  }
});

test('MED-46 & MED-47: mtHasBlockingModalOpen detects open Project Graph; styles.css does not shadow --pg-accent* on .pg-overlay', () => {
  const tourSrc = readUiSrc('js/08-mascot-tour.js');
  const fnModal = extractFn(tourSrc, 'function mtHasBlockingModalOpen()');

  const pgEl = makeMockEl('projectGraphModal', ['visible']);
  const bodyEl = makeMockEl('body', []);
  const sandbox = {
    pgState: { open: false },
    document: {
      body: bodyEl,
      getElementById: (id) => (id === 'projectGraphModal' ? pgEl : null),
    },
  };
  vm.runInNewContext(fnModal, sandbox);
  assert.equal(sandbox.mtHasBlockingModalOpen(), true, 'visible class on #projectGraphModal must block mascot tour');

  pgEl.classList.remove('visible');
  assert.equal(sandbox.mtHasBlockingModalOpen(), false);

  sandbox.pgState.open = true;
  assert.equal(sandbox.mtHasBlockingModalOpen(), true, 'pgState.open must block mascot tour');

  sandbox.pgState.open = false;
  bodyEl.classList.add('pg-standalone');
  assert.equal(sandbox.mtHasBlockingModalOpen(), true, 'pg-standalone body class must block mascot tour');

  // MED-47: --pg-accent* moved off .pg-overlay onto :root / body[data-panel-theme="swiss_mono_light"]
  const css = readUiSrc('styles.css');
  const overlayRule = css.match(/\.pg-overlay\s*\{([\s\S]*?)\}/);
  assert.ok(overlayRule, '.pg-overlay rule exists');
  assert.doesNotMatch(overlayRule[1], /--pg-accent\b/, '.pg-overlay must not shadow inherited --pg-accent* variables');
  const lightOverlayRule = css.match(/body\[data-panel-theme="swiss_mono_light"\]\s+\.pg-overlay\s*\{([\s\S]*?)\}/);
  assert.ok(lightOverlayRule, 'light .pg-overlay rule exists');
  assert.doesNotMatch(lightOverlayRule[1], /--pg-accent\b/, 'light .pg-overlay must not shadow inherited --pg-accent* variables');
  assert.match(css, /:root\s*\{\s*--pg-accent:\s*#3b82f6;/);
  assert.match(css, /body\[data-panel-theme="swiss_mono_light"\]\s*\{\s*--pg-accent:\s*#2563eb;/);
});

test('Project Graph theme & custom palette sync: accent priority, Canvas token resolver, stageBgRgb & standalone live sync', async () => {
  const cpSrc = readUiSrc('js/09-color-palette.js');
  const pgSrc = readUiSrc('js/07-project-graph.js');
  const visSrc = readUiSrc('js/07c-project-graph-visuals.js');
  const spSrc = readUiSrc('js/07d-project-graph-spatial.js');
  const srvSrc = readPanelServerBundle(ROOT_DIR);

  // 1. buildPanelColorCssVars: accent takes priority for --pg-accent*, statusInfo acts as fallback when accent is absent
  {
    const helpers = [
      extractFn(cpSrc, 'function panelColorHexToRgb(hex)'),
      extractFn(cpSrc, 'function panelColorRgbToHex(r, g, b)'),
      extractFn(cpSrc, 'function panelColorRgba(hex, alpha)'),
      extractFn(cpSrc, 'function panelColorMixHex(hexA, hexB, weightA)'),
      extractFn(cpSrc, 'function panelColorRelLuminance(hex)'),
      extractFn(cpSrc, 'function panelColorContrastRatio(hexA, hexB)'),
      extractFn(cpSrc, 'function panelColorPickReadableInk(bgHex)'),
      extractFn(cpSrc, 'function buildPanelColorCssVars(overrides, isLight)'),
    ].join('\n\n');
    const sb = {
      PANEL_HEX6_RE: /^#[0-9a-f]{6}$/i,
      PANEL_DEFAULT_PALETTES: {
        dark: { cardBg: '#121316' },
        light: { cardBg: '#ffffff' },
      },
    };
    vm.runInNewContext(helpers, sb);

    // Amethyst preset has both accent (#a78bfa) and statusInfo (#60a5fa) -> --pg-accent must follow accent
    const amethystVars = sb.buildPanelColorCssVars({
      bgCanvas: '#0b0a11',
      shellBg: '#100e19',
      cardBg: '#14121f',
      accent: '#a78bfa',
      statusInfo: '#60a5fa',
    }, false);
    assert.equal(amethystVars['--pg-accent'], '#a78bfa');
    assert.equal(amethystVars['--pg-accent-rgb'], '167, 139, 250');
    assert.equal(amethystVars['--bg-canvas-rgb'], '11, 10, 17');
    assert.equal(amethystVars['--shell-bg-rgb'], '16, 14, 25');
    assert.equal(amethystVars['--card-bg-rgb'], '20, 18, 31');

    // statusInfo-only customization still sets --pg-accent* as fallback
    const infoOnlyVars = sb.buildPanelColorCssVars({ statusInfo: '#f59e0b' }, true);
    assert.equal(infoOnlyVars['--pg-accent'], '#f59e0b');
    assert.equal(infoOnlyVars['--pg-accent-rgb'], '245, 158, 11');
  }

  // 2. pgGetCanvasThemeColors resolves custom Dark & Light tokens and reverts cleanly when custom colors are off
  {
    const fns = [
      extractFn(pgSrc, 'function pgIsLightTheme()'),
      extractFn(pgSrc, 'function pgHexToRgbTuple(hex)'),
      extractFn(pgSrc, 'function pgGetCanvasThemeColors()'),
    ].join('\n\n');
    const bodyEl = makeMockEl('body');
    const cssProps = new Map();
    const sb = {
      document: { body: bodyEl },
      getComputedStyle: () => ({
        getPropertyValue: (k) => cssProps.get(k) || '',
      }),
    };
    vm.runInNewContext(fns, sb);

    // Default dark
    const defDark = sb.pgGetCanvasThemeColors();
    assert.equal(defDark.isLight, false);
    assert.equal(defDark.accent, '#3b82f6');
    assert.equal(defDark.stageBgRgb, '10, 11, 13');

    // Custom dark (Amethyst) -> stageBgRgb uses --bg-canvas-rgb
    bodyEl.setAttribute('data-custom-colors', 'on');
    cssProps.set('--bg-canvas', '#0b0a11');
    cssProps.set('--bg-canvas-rgb', '11, 10, 17');
    cssProps.set('--shell-bg', '#100e19');
    cssProps.set('--shell-bg-rgb', '16, 14, 25');
    cssProps.set('--glass-card', '#14121f');
    cssProps.set('--card-bg-rgb', '20, 18, 31');
    cssProps.set('--pg-accent', '#a78bfa');
    cssProps.set('--pg-accent-rgb', '167, 139, 250');
    cssProps.set('--ui-active-bg', '#5b21b6');
    const customDark = sb.pgGetCanvasThemeColors();
    assert.equal(customDark.cardBg, '#14121f');
    assert.equal(customDark.accent, '#a78bfa');
    assert.equal(customDark.stageBgRgb, '11, 10, 17');
    assert.equal(customDark.activeBg, '#5b21b6');

    // Custom light (Lavender) -> stageBgRgb uses --shell-bg-rgb
    bodyEl.setAttribute('data-panel-theme', 'swiss_mono_light');
    cssProps.set('--bg-canvas', '#eae6f4');
    cssProps.set('--bg-canvas-rgb', '234, 230, 244');
    cssProps.set('--shell-bg', '#f5f2fb');
    cssProps.set('--shell-bg-rgb', '245, 242, 251');
    cssProps.set('--glass-card', '#ffffff');
    cssProps.set('--card-bg-rgb', '255, 255, 255');
    cssProps.set('--text-main', '#171126');
    cssProps.set('--pg-accent', '#6d28d9');
    cssProps.set('--pg-accent-rgb', '109, 40, 217');
    const customLight = sb.pgGetCanvasThemeColors();
    assert.equal(customLight.isLight, true);
    assert.equal(customLight.stageBgRgb, '245, 242, 251');
    assert.equal(customLight.textMain, '#171126');
    assert.equal(customLight.accent, '#6d28d9');

    // Clearing data-custom-colors reverts to default light
    bodyEl.removeAttribute('data-custom-colors');
    const revertedLight = sb.pgGetCanvasThemeColors();
    assert.equal(revertedLight.accent, '#2563eb');
    assert.equal(revertedLight.textMain, '#09090b');
  }

  // 3. pgSyncStandaloneThemeAndLang deduplicates unchanged polls & re-applies on theme/color change
  {
    const fnSync = extractFn(pgSrc, 'async function pgSyncStandaloneThemeAndLang()');
    let serverTheme = 'glass_teal';
    let serverColors = { dark: { accent: '#a78bfa' } };
    const colorCalls = [];
    const drawCalls = [];
    const sandbox = {
      currentState: {},
      document: { body: makeMockEl('body'), title: '' },
      pgState: { open: true },
      panelFetch: async () => ({
        ok: true,
        json: async () => ({
          state: {
            panelTheme: serverTheme,
            uiLanguage: 'ru',
            panelUiScale: 'auto',
            panelCustomColors: serverColors,
          },
        }),
      }),
      applyPanelThemeDom: () => {},
      applyPanelCustomColorsDom: (c, t, sync) => { colorCalls.push({ c, t, sync }); },
      normalizeUiLanguage: (l) => l,
      applyUiLanguageDom: () => {},
      applyPanelUiScaleDom: () => {},
      pgRenderWorkspaceSelect: () => {},
      pgRenderToolbarAndStats: () => {},
      pgRenderClusterPills: () => {},
      pgRenderInspector: () => {},
      pgDrawGraph: () => { drawCalls.push(1); },
    };
    vm.runInNewContext(fnSync, sandbox);

    await sandbox.pgSyncStandaloneThemeAndLang();
    assert.equal(colorCalls.length, 1);
    assert.equal(drawCalls.length, 1);

    // Identical state -> skipped without redundant redraw
    await sandbox.pgSyncStandaloneThemeAndLang();
    assert.equal(colorCalls.length, 1, 'Unchanged poll must not redundantly re-apply custom colors');
    assert.equal(drawCalls.length, 1, 'Unchanged poll must not redundantly redraw graph');

    // Theme + palette changed -> re-applied and redrawn immediately
    serverTheme = 'swiss_mono_light';
    serverColors = { light: { accent: '#6d28d9' } };
    await sandbox.pgSyncStandaloneThemeAndLang();
    assert.equal(colorCalls.length, 2);
    assert.equal(colorCalls[1].t, 'swiss_mono_light');
    assert.equal(colorCalls[1].c.light.accent, '#6d28d9');
    assert.equal(drawCalls.length, 2);
  }

  // 4. Wiring checks across minimap, WebGL2 & server open-window ?theme=
  assert.match(visSrc, /pgGetCanvasThemeColors/, 'Minimap must read pgGetCanvasThemeColors()');
  assert.match(spSrc, /pgGetCanvasThemeColors/, 'WebGL2 renderer must read pgGetCanvasThemeColors()');
  assert.match(srvSrc, /urlParams\.set\('theme',\s*panelTheme\)/, '/api/project-graph/open-window must pass theme query param');
});
