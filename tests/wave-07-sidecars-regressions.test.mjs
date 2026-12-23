import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { readPanelProjectGraphJsBundle, readPanelStylesBundle, readPanelTelemetryJsBundle } from './helpers/source-bundle.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

function readRepo(relPath) {
  const norm = String(relPath || '').replace(/\\/g, '/');
  if (norm === 'sidecars/panel/ui-src/styles.css') return readPanelStylesBundle(REPO_ROOT);
  if (norm === 'sidecars/panel/ui-src/js/02-telemetry-cards.js') return readPanelTelemetryJsBundle(REPO_ROOT);
  if (norm === 'sidecars/panel/ui-src/js/07-project-graph.js') return readPanelProjectGraphJsBundle(REPO_ROOT);
  return fs.readFileSync(path.join(REPO_ROOT, relPath), 'utf8');
}

function extractBlock(src, startRe, endRe) {
  const startMatch = startRe.exec(src);
  assert.ok(startMatch, `Start pattern not found: ${startRe}`);
  const rest = src.slice(startMatch.index);
  const endMatch = endRe.exec(rest);
  assert.ok(endMatch, `End pattern not found: ${endRe}`);
  return rest.slice(0, endMatch.index);
}

// =========================================================================
// AUD-1046: pgLoadGraph() invalidates in-flight pgOpenFileSymbols() requests
// =========================================================================
test('AUD-1046: pgLoadGraph() cancels in-flight pgOpenFileSymbols() and prevents stale symbol graph hijack', async () => {
  const pgSrc = readRepo('sidecars/panel/ui-src/js/07-project-graph.js');
  const visSrc = readRepo('sidecars/panel/ui-src/js/07c-project-graph-visuals.js');

  const loadGraphFn = extractBlock(
    pgSrc,
    /async function pgLoadGraph\(/,
    /\n\s*function pgApplyNodeMoveSnapshot\(/
  );
  const openSymbolsFn = extractBlock(
    visSrc,
    /async function pgOpenFileSymbols\(/,
    /\n\s*function pgOpenSymbolsForSelected\(/
  );

  let resolveSymbolsFetch = null;
  let resolveGraphFetch = null;
  const hydratedPayloads = [];
  let symbolsFetchCount = 0;

  const emptyEl = { style: { display: 'none' } };
  const emptyTitle = { textContent: '' };
  const emptySub = { textContent: '' };

  const ctx = vm.createContext({
    Map,
    Set,
    Array,
    String,
    Number,
    Boolean,
    URLSearchParams,
    pgState: {
      open: true,
      loading: false,
      fetchSeq: 0,
      mode: 'global',
      viewLevel: 'files',
      focusFile: '',
      drillFolder: '',
      depth: 2,
      maxNodes: 220,
      includeTests: false,
      includeDocs: true,
      includeWorktrees: false,
      workspaceRoot: '',
      autoWorkspace: '',
      rawGraphData: null,
      graphData: null,
      nodes: [],
      edges: [],
      nodeById: new Map(),
      inNeighbors: new Map(),
      outNeighbors: new Map(),
      selectedNodeId: '',
      hoveredNodeId: '',
      layeredColumns: [],
      layerHeaderRects: [],
      spatialTree: null,
      lens: 'arch',
      gitDiffLoaded: true,
      churnLoaded: true,
      symbolSeq: 0,
      symbolLoading: false,
      symbolFile: '',
      symbolReturnLevel: 'files',
      symbolGraphData: null,
      _pendingSymbolTarget: '',
    },
    L: (_ru, en) => en,
    flashStatus: () => {},
    pgStopLoop: () => {},
    pgHideWebglCanvas: () => {},
    pgRenderToolbarAndStats: () => {},
    pgRenderClusterPills: () => {},
    pgRenderInspector: () => {},
    pgDrawGraph: () => {},
    pgAppendWorkspaceParam: (params) => {
      params.set('rootDir', '__auto__');
      return params;
    },
    pgResolveFileTargetFromNode: (id) => String(id || ''),
    pgHydrateSimulation: (data) => {
      hydratedPayloads.push(data);
      ctx.pgState.graphData = data;
    },
    document: {
      getElementById(id) {
        if (id === 'pgEmptyState') return emptyEl;
        if (id === 'pgEmptyTitle') return emptyTitle;
        if (id === 'pgEmptySub') return emptySub;
        return null;
      },
    },
    panelFetch(url) {
      if (String(url).startsWith('/api/project-graph/symbols')) {
        symbolsFetchCount += 1;
        return new Promise((resolve) => {
          resolveSymbolsFetch = resolve;
        });
      }
      return new Promise((resolve) => {
        resolveGraphFetch = resolve;
      });
    },
  });

  vm.runInContext(
    loadGraphFn + '\n' + openSymbolsFn + '\nthis.pgLoadGraph = pgLoadGraph;\nthis.pgOpenFileSymbols = pgOpenFileSymbols;',
    ctx
  );

  // 1. User triggers AST symbol view (in-flight)
  const symPromise = ctx.pgOpenFileSymbols('core/a.mjs');
  assert.equal(symbolsFetchCount, 1);
  assert.equal(ctx.pgState.symbolLoading, true);
  assert.equal(ctx.pgState._pendingSymbolTarget, 'core/a.mjs');
  const staleSymSeq = ctx.pgState.symbolSeq;

  // 2. Before symbols resolves, user triggers pgLoadGraph() (Refresh / toggle filter / mode switch)
  const graphPromise = ctx.pgLoadGraph({ silent: true, refresh: true });

  // Immediately invalidated at start of pgLoadGraph()
  assert.ok(
    ctx.pgState.symbolSeq > staleSymSeq,
    'pgLoadGraph() must increment pgState.symbolSeq immediately to cancel in-flight symbol fetches'
  );
  assert.equal(ctx.pgState.symbolLoading, false, 'pgLoadGraph() must clear pgState.symbolLoading');
  assert.equal(ctx.pgState._pendingSymbolTarget, '', 'pgLoadGraph() must clear pgState._pendingSymbolTarget');

  // 3. Project graph resolves and hydrates
  resolveGraphFetch({
    ok: true,
    json: async () => ({
      ok: true,
      workspaceRoot: 'C:/RepoA',
      nodes: [{ id: 'core/a.mjs' }, { id: 'core/b.mjs' }],
      edges: [],
    }),
  });
  await graphPromise;
  assert.equal(hydratedPayloads.length, 1);
  assert.equal(ctx.pgState.viewLevel, 'files');

  // 4. Stale /api/project-graph/symbols response resolves late — must NOT hijack canvas
  resolveSymbolsFetch({
    ok: true,
    json: async () => ({
      ok: true,
      isSymbolsView: true,
      nodes: [{ id: 'sym:core/a.mjs#stale:1', isSymbol: true, file: 'core/a.mjs' }],
      edges: [],
    }),
  });
  await symPromise;

  assert.equal(hydratedPayloads.length, 1, 'Stale symbol response must NOT call pgHydrateSimulation');
  assert.equal(ctx.pgState.viewLevel, 'files', 'Stale symbol response must NOT overwrite viewLevel to symbols');
  assert.equal(ctx.pgState.symbolFile, '', 'Stale symbol response must NOT set symbolFile');
  assert.equal(ctx.pgState.symbolGraphData, null, 'Stale symbol response must NOT set symbolGraphData');

  // 5. Re-opening symbols for the same file right away must not be blocked by stale _pendingSymbolTarget
  const freshSymPromise = ctx.pgOpenFileSymbols('core/a.mjs');
  assert.equal(symbolsFetchCount, 2, 'Fresh pgOpenFileSymbols() for same target must not be dropped');
  resolveSymbolsFetch({
    ok: true,
    json: async () => ({
      ok: true,
      isSymbolsView: true,
      nodes: [{ id: 'sym:core/a.mjs#fresh:1', isSymbol: true, file: 'core/a.mjs' }],
      edges: [],
    }),
  });
  await freshSymPromise;
  assert.equal(ctx.pgState.viewLevel, 'symbols');
  assert.equal(hydratedPayloads.length, 2);
});

// =========================================================================
// AUD-1045: pgState.autoWorkspace updates on Auto-mode refresh & prefers graphData.workspaceRoot
// =========================================================================
test('AUD-1045: pgLoadGraph updates pgState.autoWorkspace on Auto-mode switch and downstream consumers resolve latest workspace', async () => {
  const pgSrc = readRepo('sidecars/panel/ui-src/js/07-project-graph.js');

  const helpersBlock = extractBlock(
    pgSrc,
    /const PG_RECENT_WORKSPACES_STORAGE_KEY =/,
    /\n\s*function pgSyncStandaloneUrlParam\(/
  );
  const loadGraphFn = extractBlock(
    pgSrc,
    /async function pgLoadGraph\(/,
    /\n\s*function pgApplyNodeMoveSnapshot\(/
  );
  const wsSelectBlock = extractBlock(
    pgSrc,
    /function pgBuildMergedWorkspacesList\(/,
    /\n\s*async function pgLoadWorkspaces\(/
  );
  const browseFn = extractBlock(
    pgSrc,
    /async function pgBrowseWorkspaceFolder\(/,
    /\n\s*function pgNormalizeFocusFilePath\(/
  );
  const askAiFn = extractBlock(
    pgSrc,
    /async function pgExecuteFileAiQuestion\(/,
    /\n\s*function pgGetAiPresetLabel\(/
  );
  const askNewChatFn = extractBlock(
    pgSrc,
    /async function pgAskInNewProjectChat\(/,
    /\n\s*function pgBuildCartAuditContext\(/
  );
  const cartAuditFn = extractBlock(
    pgSrc,
    /async function pgRunCartAudit\(/,
    /\n\s*async function pgSubmitCustomAiQuestion\(/
  );

  // Minimal mock <select> DOM element
  const wsSelectEl = {
    dataset: {},
    options: [],
    value: '',
    title: '',
    set innerHTML(_v) {
      this.options = [];
    },
    appendChild(opt) {
      this.options.push(opt);
    },
  };

  let graphResponseQueue = [
    {
      ok: true,
      workspaceRoot: 'C:/RepoA',
      workspaceName: 'RepoA',
      nodes: [{ id: 'src/a.mjs', label: 'a.mjs' }],
      edges: [],
    },
    {
      ok: true,
      workspaceRoot: 'C:/RepoB',
      workspaceName: 'RepoB',
      nodes: [{ id: 'src/b.mjs', label: 'b.mjs' }],
      edges: [],
    },
  ];
  const recordedRequests = [];
  const dispatchedChats = [];

  const ctx = vm.createContext({
    Map,
    Set,
    Array,
    String,
    Number,
    Boolean,
    Date,
    JSON,
    URLSearchParams,
    AbortController,
    _autoWorkspaceResolved: 'C:/RepoA',
    _activeWorkspaceResolved: 'C:/RepoA',
    _knownWorkspacesList: [],
    currentState: { gpuEnabled: true },
    pgEnsureAiListeners: () => {},
    pgState: {
      open: true,
      loading: false,
      fetchSeq: 0,
      mode: 'global',
      viewLevel: 'files',
      focusFile: '',
      drillFolder: '',
      depth: 2,
      maxNodes: 220,
      includeTests: false,
      includeDocs: true,
      includeWorktrees: false,
      workspaceRoot: '',
      autoWorkspace: '',
      knownWorkspaces: [],
      rawGraphData: null,
      graphData: null,
      nodes: [],
      edges: [],
      nodeById: new Map(),
      inNeighbors: new Map(),
      outNeighbors: new Map(),
      selectedNodeId: 'src/b.mjs',
      hoveredNodeId: '',
      layeredColumns: [],
      layerHeaderRects: [],
      spatialTree: null,
      lens: 'arch',
      gitDiffLoaded: true,
      churnLoaded: true,
      symbolSeq: 0,
      symbolLoading: false,
      symbolFile: '',
      symbolReturnLevel: 'files',
      symbolGraphData: null,
      _pendingSymbolTarget: '',
      aiReqSeq: 0,
      aiNodeId: '',
      aiHistory: [],
      aiAbortCtrl: null,
      aiRequestId: '',
      aiBusy: false,
      aiStartedAt: 0,
      aiElapsedTimer: 0,
      aiBoxOpen: false,
      contextCart: new Set(['src/b.mjs']),
    },
    getUiLanguage: () => 'en',
    L: (_ru, en) => en,
    flashStatus: () => {},
    pgStopLoop: () => {},
    pgRenderToolbarAndStats: () => {
      ctx.pgRenderWorkspaceSelect();
    },
    pgRenderClusterPills: () => {},
    pgRenderInspector: () => {},
    pgDrawGraph: () => {},
    pgRenderAiChatBox: () => {},
    pgSyncAiMapOverlay: () => {},
    pgBuildStaticGraphSummary: () => '',
    pgBuildStaticSummaryCard: () => null,
    pgUpdateAiElapsedIndicators: () => {},
    pgAbortActiveAiRequest: () => {},
    pgBuildNodeAiContext: (node) =>
      node ? { nodeLabel: node.label || node.id, targetFile: node.id, isFolder: false, isSymbol: false } : null,
    pgBuildAiPresetPrompt: () => 'Analyze this file',
    pgBuildNodeRelationsContextBlock: () => '',
    pgBuildCartAuditContext: () => ({ files: ['src/b.mjs'] }),
    pgBuildCartAuditPrompt: () => 'Audit bundle',
    pgBuildCartRelationsContextBlock: () => '',
    pgSelectWorkspace: async () => {},
    pgDispatchToComposer: () => {},
    dispatchPromptToChatDetailed: async (_prompt, _ok, _fb, _newOk, opts) => {
      dispatchedChats.push(opts);
    },
    pgHydrateSimulation: (data) => {
      ctx.pgState.graphData = data;
      ctx.pgState.nodeById = new Map((data.nodes || []).map((n) => [n.id, n]));
      ctx.pgState.selectedNodeId = data.nodes?.[0]?.id || '';
      ctx.pgRenderWorkspaceSelect();
    },
    document: {
      getElementById(id) {
        if (id === 'pgWorkspaceSelect') return wsSelectEl;
        return null;
      },
      createElement(tag) {
        return { tagName: tag.toUpperCase(), value: '', textContent: '', title: '' };
      },
    },
    panelFetch: async (url, init) => {
      const urlStr = String(url);
      if (urlStr.startsWith('/api/project-graph?')) {
        const nextData = graphResponseQueue.shift();
        return { ok: true, json: async () => nextData };
      }
      const parsedBody = init && init.body ? JSON.parse(init.body) : null;
      recordedRequests.push({ url: urlStr, body: parsedBody });
      if (urlStr === '/api/project-graph/pick-folder') {
        return { ok: true, json: async () => ({ ok: true, cancelled: true }) };
      }
      if (urlStr === '/api/local-chat') {
        return { ok: true, json: async () => ({ ok: true, answer: 'OK', sources: [] }) };
      }
      return { ok: true, json: async () => ({ ok: true }) };
    },
  });

  vm.runInContext(
    [
      helpersBlock,
      loadGraphFn,
      wsSelectBlock,
      browseFn,
      askAiFn,
      askNewChatFn,
      cartAuditFn,
      'this.pgLoadGraph = pgLoadGraph;',
      'this.pgRenderWorkspaceSelect = pgRenderWorkspaceSelect;',
      'this.pgBrowseWorkspaceFolder = pgBrowseWorkspaceFolder;',
      'this.pgExecuteFileAiQuestion = pgExecuteFileAiQuestion;',
      'this.pgAskInNewProjectChat = pgAskInNewProjectChat;',
      'this.pgRunCartAudit = pgRunCartAudit;',
      'this.pgGetEffectiveWorkspaceRoot = pgGetEffectiveWorkspaceRoot;',
    ].join('\n'),
    ctx
  );

  // 1. First load in Auto mode resolves RepoA
  await ctx.pgLoadGraph({ silent: true });
  assert.equal(ctx.pgState.autoWorkspace, 'C:/RepoA');
  assert.equal(wsSelectEl.options[0].textContent, 'Auto (RepoA)');

  // 2. Active IDE project switches to RepoB; user clicks Refresh (pgLoadGraph without pgLoadWorkspaces)
  await ctx.pgLoadGraph({ silent: false, refresh: true });
  assert.equal(
    ctx.pgState.autoWorkspace,
    'C:/RepoB',
    'pgLoadGraph() must update pgState.autoWorkspace when server returns a new Auto workspace'
  );
  assert.equal(
    wsSelectEl.options[0].textContent,
    'Auto (RepoB)',
    'Workspace dropdown must display Auto (RepoB) after Auto-mode refresh'
  );

  // 3. Downstream consumers must send RepoB (not stale RepoA)
  await ctx.pgExecuteFileAiQuestion('Explain src/b.mjs', 'Explain');
  await ctx.pgAskInNewProjectChat('explain');
  await ctx.pgRunCartAudit('chat:bugs');
  await ctx.pgBrowseWorkspaceFolder();

  const localChatReq = recordedRequests.find((r) => r.url === '/api/local-chat');
  const pickFolderReq = recordedRequests.find((r) => r.url === '/api/project-graph/pick-folder');
  assert.equal(localChatReq?.body?.rootDir, 'C:/RepoB', 'Ask AI must send latest Auto workspace rootDir');
  assert.equal(pickFolderReq?.body?.initialDir, 'C:/RepoB', 'Browse folder must open latest Auto workspace');
  assert.equal(dispatchedChats.length, 2);
  assert.equal(dispatchedChats[0].rootDir, 'C:/RepoB', 'Ask in new chat must target latest Auto workspace');
  assert.equal(dispatchedChats[1].rootDir, 'C:/RepoB', 'Cart audit must target latest Auto workspace');

  // 4. Even if pgState.autoWorkspace is temporarily stale (e.g. slow pgLoadWorkspaces race),
  // graphData.workspaceRoot must win when pgState.workspaceRoot is empty (Auto mode)
  recordedRequests.length = 0;
  dispatchedChats.length = 0;
  ctx.pgState.autoWorkspace = 'C:/RepoA';
  ctx.pgRenderWorkspaceSelect();
  assert.equal(wsSelectEl.options[0].textContent, 'Auto (RepoB)', 'Dropdown must prefer graphData.workspaceRoot over stale autoWorkspace in Auto mode');
  await ctx.pgExecuteFileAiQuestion('Explain again', 'Explain');
  await ctx.pgAskInNewProjectChat('bugs');
  await ctx.pgRunCartAudit('chat:risks');
  await ctx.pgBrowseWorkspaceFolder();

  assert.equal(recordedRequests.find((r) => r.url === '/api/local-chat')?.body?.rootDir, 'C:/RepoB');
  assert.equal(recordedRequests.find((r) => r.url === '/api/project-graph/pick-folder')?.body?.initialDir, 'C:/RepoB');
  assert.equal(dispatchedChats[0].rootDir, 'C:/RepoB');
  assert.equal(dispatchedChats[1].rootDir, 'C:/RepoB');

  // 5. Pinned mode invariant: Auto dropdown label still reflects autoWorkspace, not pinned workspaceRoot
  ctx.pgState.workspaceRoot = 'C:/RepoB';
  ctx.pgState.autoWorkspace = 'C:/RepoA';
  ctx.pgRenderWorkspaceSelect();
  assert.equal(ctx.pgGetEffectiveWorkspaceRoot(), 'C:/RepoB');
  assert.equal(wsSelectEl.options[0].textContent, 'Auto (RepoA)');
});

// =========================================================================
// AUD-1047: Deselecting node on empty canvas refreshes Blast Radius lens state
// =========================================================================
test('AUD-1047: clicking empty canvas in Blast Radius lens clears or falls back Blast wave instead of freezing', () => {
  const pgSrc = readRepo('sidecars/panel/ui-src/js/07-project-graph.js');
  const lensSrc = readRepo('sidecars/panel/ui-src/js/07b-project-graph-lenses.js');

  const endPointerDragFn = extractBlock(
    pgSrc,
    /function endPointerDrag\(ev\)/,
    /\n\s*canvas\.addEventListener\('pointerup'/
  );
  const blastComputeFn = extractBlock(
    lensSrc,
    /function pgComputeTransitiveBlast\(/,
    /\n\s*function pgComputeHotspotScores\(/
  );
  const refreshLensFn = extractBlock(
    lensSrc,
    /function pgRefreshLensState\(/,
    /\n\s*function pgRebuildPathSets\(/
  );

  let inspectorRenderCount = 0;
  let startLoopCount = 0;

  const nodeA = { id: 'core/a.mjs', label: 'a.mjs', estTokens: 200 };
  const nodeB = { id: 'core/b.mjs', label: 'b.mjs', estTokens: 150 };
  const nodeDirty = { id: 'core/dirty.mjs', label: 'dirty.mjs', estTokens: 100 };

  const ctx = vm.createContext({
    Map,
    Set,
    Array,
    String,
    Number,
    Boolean,
    Math,
    canvas: {
      style: {},
      releasePointerCapture: () => {},
      getBoundingClientRect: () => ({ left: 0, top: 0, width: 800, height: 600 }),
    },
    stage: {
      classList: { remove: () => {} },
    },
    pgState: {
      lens: 'blast',
      dragMode: 'pan',
      dragMoved: false,
      dragNode: null,
      dragLayerTier: null,
      dragLayerOrigin: null,
      activePointerId: 1,
      dragOriginPos: null,
      selectedNodeId: 'core/a.mjs',
      blastUseGitDiff: false,
      gitDiffFiles: [],
      gitDiffSet: new Set(),
      blastWaveMap: new Map(),
      blastFileWaveMap: new Map(),
      blastByHop: { 0: [], 1: [], 2: [], 3: [] },
      blastAffectedTests: [],
      blastEstTokens: 0,
      hotspotScoreMap: new Map(),
      rawGraphData: {
        nodes: [nodeA, nodeB, nodeDirty],
        edges: [{ source: 'core/b.mjs', target: 'core/a.mjs', kind: 'import' }],
        testFilesByTarget: {},
      },
      graphData: {
        isMacro: false,
        nodes: [nodeA, nodeB, nodeDirty],
        edges: [{ source: 'core/b.mjs', target: 'core/a.mjs', kind: 'import' }],
      },
      nodes: [nodeA, nodeB, nodeDirty],
      nodeById: new Map([
        ['core/a.mjs', nodeA],
        ['core/b.mjs', nodeB],
        ['core/dirty.mjs', nodeDirty],
      ]),
      inNeighbors: new Map([['core/a.mjs', [{ id: 'core/b.mjs', kind: 'import', weight: 1 }]]]),
      outNeighbors: new Map([['core/b.mjs', [{ id: 'core/a.mjs', kind: 'import', weight: 1 }]]]),
    },
    pgFindNodeAtScreen: () => null,
    pgGetNodeEstTokens: (n) => Number(n?.estTokens || 100),
    pgDrawGraph: () => {},
    pgToggleLayerFilter: () => {},
    pgSyncNodeLayerDetachment: () => {},
    pgSyncCycleSetsFromRaw: () => {},
    pgRebuildPathSets: () => {},
    pgRenderLensToolbarBadges: () => {},
    pgRenderLegendExtra: () => {},
    pgRenderInspector: () => {
      inspectorRenderCount += 1;
    },
    pgStartLoop: () => {
      startLoopCount += 1;
    },
  });

  vm.runInContext(
    [
      blastComputeFn,
      refreshLensFn,
      endPointerDragFn,
      'this.pgRefreshLensState = pgRefreshLensState;',
      'this.endPointerDrag = endPointerDrag;',
    ].join('\n'),
    ctx
  );

  // 1. Select node core/a.mjs -> populates Blast Radius wave (core/a.mjs hop 0, core/b.mjs hop 1)
  ctx.pgRefreshLensState();
  assert.equal(ctx.pgState.blastWaveMap.get('core/a.mjs'), 0);
  assert.equal(ctx.pgState.blastWaveMap.get('core/b.mjs'), 1);
  assert.deepEqual(Array.from(ctx.pgState.blastByHop[0]), ['core/a.mjs']);
  assert.deepEqual(Array.from(ctx.pgState.blastByHop[1]), ['core/b.mjs']);

  // 2. Click empty canvas space (dragMode='pan', dragMoved=false, hit=null) with no gitDiffFiles
  ctx.endPointerDrag({ pointerId: 1, clientX: 50, clientY: 50 });

  assert.equal(ctx.pgState.selectedNodeId, '');
  assert.equal(
    ctx.pgState.blastWaveMap.size,
    0,
    'Deselecting node on empty canvas must clear blastWaveMap when no gitDiffFiles exist'
  );
  assert.equal(ctx.pgState.blastByHop[0].length, 0, 'blastByHop[0] must be cleared on deselect');
  assert.equal(ctx.pgState.blastByHop[1].length, 0, 'blastByHop[1] must be cleared on deselect');
  assert.equal(inspectorRenderCount, 1);
  assert.equal(startLoopCount, 1);

  // 3. With gitDiffFiles present, deselecting a manually clicked node falls back to Git Diff blast wave
  ctx.pgState.gitDiffFiles = ['core/dirty.mjs'];
  ctx.pgState.selectedNodeId = 'core/a.mjs';
  ctx.pgState.blastUseGitDiff = false;
  ctx.pgRefreshLensState();
  assert.equal(ctx.pgState.blastWaveMap.has('core/a.mjs'), true);
  assert.equal(ctx.pgState.blastWaveMap.has('core/dirty.mjs'), false);

  ctx.pgState.dragMode = 'pan';
  ctx.pgState.dragMoved = false;
  ctx.endPointerDrag({ pointerId: 2, clientX: 70, clientY: 70 });

  assert.equal(ctx.pgState.selectedNodeId, '');
  assert.equal(
    ctx.pgState.blastWaveMap.has('core/dirty.mjs'),
    true,
    'Deselecting node with active gitDiffFiles must fall back Blast wave to gitDiffFiles'
  );
  assert.equal(
    ctx.pgState.blastWaveMap.has('core/a.mjs'),
    false,
    'Deselected node wave must not remain frozen after empty canvas click'
  );
});
