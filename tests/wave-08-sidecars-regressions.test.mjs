import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

function readRepo(relPath) {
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

// Helper: simulates real pgHydrateSimulation selection & render lifecycle
function makeRealisticHydrate(state, hooks = {}) {
  return function pgHydrateSimulation(rawOrViewData) {
    const isMacro = Boolean(state.viewLevel === 'folders' && state.mode === 'global' && !state.drillFolder);
    const nodes = isMacro
      ? (hooks.macroNodes || [])
      : (Array.isArray(rawOrViewData?.nodes) ? rawOrViewData.nodes.map((n, i) => ({ x: 100 + i * 25, y: 200 + i * 15, ...n })) : []);
    const nodeById = new Map(nodes.map((n) => [n.id, n]));
    state.graphData = { ...rawOrViewData, isMacro, nodes };
    state.nodes = nodes;
    state.nodeById = nodeById;

    if (rawOrViewData?.focus && nodeById.has(rawOrViewData.focus)) {
      state.selectedNodeId = rawOrViewData.focus;
    } else if (state.selectedNodeId && nodeById.has(state.selectedNodeId)) {
      // Keep selection
    } else if (nodes.length > 0) {
      const godFirst = nodes.find((n) => n.isGod) || nodes[0];
      state.selectedNodeId = godFirst.id;
    } else {
      state.selectedNodeId = '';
    }

    if (hooks.onHydrate) hooks.onHydrate(state.selectedNodeId, isMacro);
    if (typeof hooks.refreshLens === 'function') hooks.refreshLens();
    if (typeof hooks.renderToolbar === 'function') hooks.renderToolbar();
    if (typeof hooks.renderInspector === 'function') hooks.renderInspector();
    if (typeof hooks.startLoop === 'function') hooks.startLoop();
  };
}

// =========================================================================
// AUD-1056: Active cycle highlighting in macro (folders) and drillFolder views
// =========================================================================
test('AUD-1056: pgRebuildActiveCycleSubsets projects active cycle onto folder:* nodes/edges in macro view', () => {
  const lensSrc = readRepo('sidecars/panel/ui-src/js/07b-project-graph-lenses.js');
  const helperBlock = extractBlock(
    lensSrc,
    /function pgResolveMacroProjectionMap\(/,
    /\n\s*function pgComputeTransitiveBlast\(/
  );

  const rawNodes = [
    { id: 'core/a.mjs', isGod: false },
    { id: 'scripts/b.mjs', isGod: false },
    { id: 'core/c.mjs', isGod: false },
    { id: 'core/d.mjs', isGod: false },
  ];

  const ctx = vm.createContext({
    Map,
    Set,
    Array,
    String,
    Number,
    Boolean,
    pgState: {
      rawGraphData: { nodes: rawNodes, edges: [] },
      graphData: { isMacro: true, nodes: [{ id: 'folder:core', isFolder: true }, { id: 'folder:scripts', isFolder: true }] },
      cycles: [
        ['core/a.mjs', 'scripts/b.mjs', 'core/a.mjs'],
        ['core/c.mjs', 'core/d.mjs', 'core/c.mjs'],
      ],
      activeCycleIdx: 0,
      activeCycleNodeSet: new Set(),
      activeCycleEdgeSet: new Set(),
      cycleNodeSet: new Set(),
      cycleEdgeSet: new Set(),
      macroCycleNodeSet: new Set(),
      macroCycleEdgeSet: new Set(),
      orphanSet: new Set(),
    },
    pgBuildSubsystemMap: (nodes) => {
      const m = new Map();
      for (const n of nodes) {
        m.set(n.id, String(n.id).split('/')[0]);
      }
      return m;
    },
  });

  vm.runInContext(helperBlock + '\nthis.pgRebuildActiveCycleSubsets = pgRebuildActiveCycleSubsets;', ctx);

  // Cross-folder cycle in macro view
  ctx.pgRebuildActiveCycleSubsets();
  assert.equal(ctx.pgState.activeCycleNodeSet.has('folder:core'), true, 'Macro active cycle must include folder:core');
  assert.equal(ctx.pgState.activeCycleNodeSet.has('folder:scripts'), true, 'Macro active cycle must include folder:scripts');
  assert.equal(
    ctx.pgState.activeCycleEdgeSet.has('folder:core->folder:scripts'),
    true,
    'Macro active cycle must include cross-folder edge folder:core->folder:scripts'
  );
  assert.equal(
    ctx.pgState.activeCycleEdgeSet.has('folder:scripts->folder:core'),
    true,
    'Macro active cycle must include reverse cross-folder edge folder:scripts->folder:core'
  );

  // Intra-folder cycle in macro view still highlights its folder and keeps edgeSet non-empty
  ctx.pgState.activeCycleIdx = 1;
  ctx.pgRebuildActiveCycleSubsets();
  assert.equal(ctx.pgState.activeCycleNodeSet.has('folder:core'), true, 'Intra-folder cycle must highlight folder:core in macro view');
  assert.equal(ctx.pgState.activeCycleNodeSet.has('folder:scripts'), false, 'Unrelated folder:scripts must not be highlighted');
  assert.ok(ctx.pgState.activeCycleEdgeSet.size > 0, 'edgeSet stays non-empty so macroCycleEdgeSet fallback does not leak other cycles');
});

test('AUD-1056: pgSelectCycleIdx exits macro (folders) and cross-folder drillFolder views to focus cycle files', () => {
  const lensSrc = readRepo('sidecars/panel/ui-src/js/07b-project-graph-lenses.js');
  const helperBlock = extractBlock(
    lensSrc,
    /function pgResolveMacroProjectionMap\(/,
    /\n\s*function pgComputeTransitiveBlast\(/
  );
  const selectCycleFn = extractBlock(
    lensSrc,
    /function pgSelectCycleIdx\(/,
    /\n\s*async function pgQueryGraphPath\(/
  );

  const rawGraphData = {
    nodes: [
      { id: 'core/god.mjs', isGod: true },
      { id: 'core/a.mjs', isGod: false },
      { id: 'scripts/b.mjs', isGod: false },
    ],
    edges: [
      { source: 'core/a.mjs', target: 'scripts/b.mjs' },
      { source: 'scripts/b.mjs', target: 'core/a.mjs' },
    ],
  };

  let inspectorRenders = 0;
  let loopStarts = 0;

  const state = {
    lens: 'cycles',
    mode: 'global',
    viewLevel: 'folders',
    drillFolder: '',
    rawGraphData,
    graphData: { isMacro: true, nodes: [{ id: 'folder:core', isFolder: true }, { id: 'folder:scripts', isFolder: true }] },
    nodeById: new Map([
      ['folder:core', { id: 'folder:core', isFolder: true, x: 10, y: 20 }],
      ['folder:scripts', { id: 'folder:scripts', isFolder: true, x: 30, y: 40 }],
    ]),
    selectedNodeId: 'folder:core',
    camX: 0,
    camY: 0,
    cycles: [['core/a.mjs', 'scripts/b.mjs', 'core/a.mjs']],
    activeCycleIdx: -1,
    activeCycleNodeSet: new Set(),
    activeCycleEdgeSet: new Set(),
  };

  const ctx = vm.createContext({
    Map,
    Set,
    Array,
    String,
    Number,
    Boolean,
    pgState: state,
    pgBuildSubsystemMap: (nodes) => new Map(nodes.map((n) => [n.id, String(n.id).split('/')[0]])),
    pgHydrateSimulation: makeRealisticHydrate(state),
    pgRenderInspector: () => { inspectorRenders += 1; },
    pgStartLoop: () => { loopStarts += 1; },
  });

  vm.runInContext(helperBlock + '\n' + selectCycleFn + '\nthis.pgSelectCycleIdx = pgSelectCycleIdx;', ctx);

  // Scenario 1: click Cycle #0 while in macro folders view
  ctx.pgSelectCycleIdx(0);
  assert.equal(state.viewLevel, 'files', 'pgSelectCycleIdx must exit macro folders view to files');
  assert.equal(state.graphData.isMacro, false, 'Hydrated graph must no longer be macro');
  assert.equal(state.activeCycleIdx, 0);
  assert.equal(state.selectedNodeId, 'core/a.mjs', 'Must select first file of cycle');
  assert.equal(state.camX, state.nodeById.get('core/a.mjs').x, 'Must pan camX to cycle start node');
  assert.equal(state.camY, state.nodeById.get('core/a.mjs').y, 'Must pan camY to cycle start node');
  assert.equal(state.activeCycleNodeSet.has('core/a.mjs'), true);
  assert.equal(state.activeCycleNodeSet.has('scripts/b.mjs'), true);
  assert.equal(state.activeCycleEdgeSet.has('core/a.mjs->scripts/b.mjs'), true);
  assert.ok(inspectorRenders >= 1);
  assert.ok(loopStarts >= 1);

  // Toggle same cycle off
  ctx.pgSelectCycleIdx(0);
  assert.equal(state.activeCycleIdx, -1);
  assert.equal(state.activeCycleNodeSet.size, 0);
  assert.equal(state.activeCycleEdgeSet.size, 0);

  // Scenario 2: click Cycle #0 while drilled into folder 'core' (missing 'scripts/b.mjs')
  state.drillFolder = 'core';
  state.viewLevel = 'files';
  state.graphData = { isMacro: false, nodes: [{ id: 'core/a.mjs', x: 50, y: 60 }] };
  state.nodeById = new Map([['core/a.mjs', { id: 'core/a.mjs', x: 50, y: 60 }]]);
  state.selectedNodeId = 'core/a.mjs';
  ctx.pgSelectCycleIdx(0);
  assert.equal(state.drillFolder, '', 'pgSelectCycleIdx must exit drillFolder when cycle spans outside drilled folder');
  assert.equal(state.nodeById.has('scripts/b.mjs'), true, 'Full file graph must be hydrated so all cycle nodes are visible');
  assert.equal(state.selectedNodeId, 'core/a.mjs');
});

// =========================================================================
// AUD-1055: pgSetLens('cycles') from symbols view syncs selectedNodeId & UI
// =========================================================================
test('AUD-1055: pgSetLens(cycles) from symbols view restores target file and re-renders Inspector/Canvas', () => {
  const lensSrc = readRepo('sidecars/panel/ui-src/js/07b-project-graph-lenses.js');
  const resolveFn = extractBlock(
    lensSrc,
    /function pgResolveFileTargetFromNode\(/,
    /\n\s*function pgResolveMacroProjectionMap\(/
  );
  const lensBlock = extractBlock(
    lensSrc,
    /function pgEnsureFileLevelForLens\(/,
    /\n\s*function pgToggleGitDiffWave\(/
  );

  const rawGraphData = {
    focus: 'core/focus-other.mjs', // Even if rawGraphData.focus is set, targetFile must win and UI must re-sync
    nodes: [
      { id: 'core/god.mjs', isGod: true },
      { id: 'core/focus-other.mjs', isGod: false },
      { id: 'core/service.mjs', isGod: false },
    ],
    edges: [],
  };

  const events = [];
  const state = {
    lens: 'arch',
    mode: 'local',
    viewLevel: 'symbols',
    drillFolder: '',
    symbolSeq: 2,
    symbolLoading: true,
    symbolFile: 'core/service.mjs',
    symbolGraphData: { isSymbolsView: true, nodes: [] },
    _pendingSymbolTarget: 'core/service.mjs',
    activeClusterId: 'c1',
    selectedNodeId: 'sym:core/service.mjs#doWork:10',
    rawGraphData,
    graphData: { isSymbolsView: true, nodes: [] },
    nodeById: new Map([
      ['sym:core/service.mjs#doWork:10', { id: 'sym:core/service.mjs#doWork:10', isSymbol: true, file: 'core/service.mjs' }],
    ]),
    cycles: [['core/service.mjs', 'core/god.mjs', 'core/service.mjs']],
    gitDiffLoaded: true,
    gitDiffFiles: [],
    churnLoaded: true,
    pathFrom: '',
    pathTo: '',
  };

  const renderInspector = () => events.push({ type: 'inspector', selected: state.selectedNodeId, lens: state.lens });
  const renderToolbar = () => events.push({ type: 'toolbar', selected: state.selectedNodeId, lens: state.lens });
  const refreshLens = () => events.push({ type: 'refresh', selected: state.selectedNodeId, lens: state.lens });
  const startLoop = () => events.push({ type: 'loop', selected: state.selectedNodeId, lens: state.lens });

  const ctx = vm.createContext({
    Map,
    Set,
    Array,
    String,
    Number,
    Boolean,
    document: { getElementById: () => ({ style: { display: 'flex' } }) },
    pgState: state,
    pgHydrateSimulation: makeRealisticHydrate(state, {
      refreshLens,
      renderToolbar,
      renderInspector,
      startLoop,
    }),
    pgRefreshLensState: refreshLens,
    pgRenderToolbarAndStats: renderToolbar,
    pgRenderInspector: renderInspector,
    pgStartLoop: startLoop,
    pgLoadGitDiff: () => {},
    pgLoadGitChurn: () => {},
    pgComputeHotspotScores: () => {},
  });

  vm.runInContext(resolveFn + '\n' + lensBlock + '\nthis.pgSetLens = pgSetLens;', ctx);

  ctx.pgSetLens('cycles');

  assert.equal(state.viewLevel, 'files', 'Must switch from symbols to files');
  assert.equal(state.symbolFile, '');
  assert.equal(state.selectedNodeId, 'core/service.mjs', 'Must preserve inspected symbol file');

  const lastInspector = events.filter((e) => e.type === 'inspector').at(-1);
  const lastRefresh = events.filter((e) => e.type === 'refresh').at(-1);
  const lastToolbar = events.filter((e) => e.type === 'toolbar').at(-1);
  const lastLoop = events.filter((e) => e.type === 'loop').at(-1);

  assert.equal(lastInspector?.selected, 'core/service.mjs', 'Final Inspector render must reflect core/service.mjs, not fallback node');
  assert.equal(lastRefresh?.selected, 'core/service.mjs', 'Final pgRefreshLensState must reflect core/service.mjs');
  assert.equal(lastToolbar?.selected, 'core/service.mjs', 'Final toolbar render must reflect core/service.mjs');
  assert.equal(lastLoop?.selected, 'core/service.mjs', 'Final pgStartLoop must run after core/service.mjs is selected');
});

// =========================================================================
// AUD-1054: pgSetLens('path'), pgStartPathFromSelected, pgQueryGraphPath
// preserve selected folder hub file across folders -> files hydration
// =========================================================================
test('AUD-1054: pgSetLens(path) and pgEnsureFileLevelForLens preserve folder topHubFile over unrelated God Node', async () => {
  const lensSrc = readRepo('sidecars/panel/ui-src/js/07b-project-graph-lenses.js');
  const resolveFn = extractBlock(
    lensSrc,
    /function pgResolveFileTargetFromNode\(/,
    /\n\s*function pgResolveMacroProjectionMap\(/
  );
  const lensBlock = extractBlock(
    lensSrc,
    /function pgEnsureFileLevelForLens\(/,
    /\n\s*function pgToggleGitDiffWave\(/
  );
  const pathBlock = extractBlock(
    lensSrc,
    /async function pgQueryGraphPath\(/,
    /\n\s*function pgSwapPathEndpoints\(/
  );

  const rawGraphData = {
    nodes: [
      { id: 'core/god.mjs', isGod: true },
      { id: 'scripts/build.mjs', isGod: false },
      { id: 'scripts/helper.mjs', isGod: false },
    ],
    edges: [],
  };

  function createFoldersContext() {
    let toolbarCalls = 0;
    const state = {
      lens: 'arch',
      mode: 'global',
      viewLevel: 'folders',
      drillFolder: '',
      symbolFile: '',
      selectedNodeId: 'folder:scripts',
      rawGraphData,
      graphData: { isMacro: true },
      nodeById: new Map([
        ['folder:core', { id: 'folder:core', isFolder: true, topHubFile: 'core/god.mjs', fileIds: ['core/god.mjs'] }],
        ['folder:scripts', { id: 'folder:scripts', isFolder: true, topHubFile: 'scripts/build.mjs', fileIds: ['scripts/build.mjs', 'scripts/helper.mjs'] }],
      ]),
      cycles: [],
      gitDiffLoaded: true,
      gitDiffFiles: [],
      churnLoaded: true,
      pathSeq: 0,
      pathLoading: false,
      pathFrom: '',
      pathTo: '',
      pathResult: null,
    };

    const ctx = vm.createContext({
      Map,
      Set,
      Array,
      String,
      Number,
      Boolean,
      URLSearchParams,
      pgState: state,
      L: (_ru, en) => en,
      flashStatus: () => {},
      pgHydrateSimulation: makeRealisticHydrate(state),
      pgRefreshLensState: () => {},
      pgRenderToolbarAndStats: () => { toolbarCalls += 1; },
      pgRenderInspector: () => {},
      pgStartLoop: () => {},
      pgLoadGitDiff: () => {},
      pgLoadGitChurn: () => {},
      pgComputeHotspotScores: () => {},
      panelFetch: async () => ({
        ok: true,
        status: 200,
        json: async () => ({ ok: true, found: true, from: 'scripts/build.mjs', to: 'core/god.mjs', path: [], edges: [] }),
      }),
    });

    vm.runInContext(
      resolveFn + '\n' + lensBlock + '\n' + pathBlock +
      '\nthis.pgSetLens = pgSetLens; this.pgStartPathFromSelected = pgStartPathFromSelected; this.pgQueryGraphPath = pgQueryGraphPath;',
      ctx
    );
    return { ctx, state, getToolbarCalls: () => toolbarCalls };
  }

  // Case A: pgSetLens('path') from folders view
  {
    const { ctx, state, getToolbarCalls } = createFoldersContext();
    ctx.pgSetLens('path');
    assert.equal(state.viewLevel, 'files');
    assert.equal(state.selectedNodeId, 'scripts/build.mjs', 'Must preserve scripts/build.mjs instead of God Node');
    assert.equal(state.pathFrom, 'scripts/build.mjs', 'pathFrom must be scripts/build.mjs, not core/god.mjs');
    assert.ok(getToolbarCalls() >= 1, 'Must update toolbar state on folders->files switch');
  }

  // Case B: pgStartPathFromSelected() from folders view
  {
    const { ctx, state } = createFoldersContext();
    ctx.pgStartPathFromSelected();
    assert.equal(state.viewLevel, 'files');
    assert.equal(state.pathFrom, 'scripts/build.mjs');
    assert.equal(state.selectedNodeId, 'scripts/build.mjs', 'pgStartPathFromSelected must keep scripts/build.mjs selected');
  }

  // Case C: pgQueryGraphPath() from folders view
  {
    const { ctx, state } = createFoldersContext();
    await ctx.pgQueryGraphPath('folder:scripts', 'folder:core');
    assert.equal(state.viewLevel, 'files');
    assert.equal(state.pathFrom, 'scripts/build.mjs');
    assert.equal(state.pathTo, 'core/god.mjs');
    assert.equal(state.selectedNodeId, 'scripts/build.mjs', 'pgQueryGraphPath must preserve fromFile selection after folders->files switch');
  }
});

// =========================================================================
// AUD-1062: pgRunSemanticSearch refreshes blast lens waves when selecting hit
// =========================================================================
test('AUD-1062: pgRunSemanticSearch resets blastUseGitDiff and calls pgRefreshLensState before pgRenderInspector', async () => {
  const lensSrc = readRepo('sidecars/panel/ui-src/js/07b-project-graph-lenses.js');
  const visSrc = readRepo('sidecars/panel/ui-src/js/07c-project-graph-visuals.js');

  const blastAndRefreshBlock = extractBlock(
    lensSrc,
    /function pgGetNodeEstTokens\(/,
    /\n\s*function pgComputeHotspotScores\(/
  );
  const refreshFn = extractBlock(
    lensSrc,
    /function pgRefreshLensState\(/,
    /\n\s*function pgRebuildPathSets\(/
  );
  const semFn = extractBlock(
    visSrc,
    /async function pgRunSemanticSearch\(/,
    /\n\s*function pgBuildMermaidDiagram\(/
  );

  const rawGraphData = {
    nodes: [
      { id: 'core/a.mjs', lines: 50 },
      { id: 'core/b.mjs', lines: 40 },
      { id: 'core/consumer-of-b.mjs', lines: 30 },
    ],
    edges: [
      { source: 'core/consumer-of-b.mjs', target: 'core/b.mjs' },
    ],
    testFilesByTarget: {
      'core/a.mjs': ['tests/a.test.mjs'],
      'core/b.mjs': ['tests/b.test.mjs'],
    },
    cycles: [],
    cycleNodeIds: [],
    cycleEdgeKeys: [],
    orphanIds: [],
  };

  let inspectorSnapshot = null;

  const state = {
    open: true,
    lens: 'blast',
    blastUseGitDiff: true,
    gitDiffFiles: ['core/a.mjs'],
    gitDiffSet: new Set(['core/a.mjs']),
    selectedNodeId: 'core/a.mjs',
    camX: 0,
    camY: 0,
    rawGraphData,
    graphData: { isMacro: false, nodes: rawGraphData.nodes },
    nodeById: new Map([
      ['core/a.mjs', { id: 'core/a.mjs', x: 10, y: 10, lines: 50 }],
      ['core/b.mjs', { id: 'core/b.mjs', x: 250, y: 310, lines: 40 }],
      ['core/consumer-of-b.mjs', { id: 'core/consumer-of-b.mjs', x: 400, y: 420, lines: 30 }],
    ]),
    blastWaveMap: new Map([['core/a.mjs', 0]]),
    blastFileWaveMap: new Map([['core/a.mjs', 0]]),
    blastByHop: { 0: ['core/a.mjs'], 1: [], 2: [], 3: [] },
    blastAffectedTests: ['tests/a.test.mjs'],
    blastEstTokens: 550,
    semanticSearchEnabled: true,
    semanticSeq: 0,
    semanticLoading: false,
    semanticQuery: '',
    searchQuery: 'target module b',
    semanticScores: new Map(),
    semanticMode: '',
    cycles: [],
    activeCycleIdx: -1,
    activeCycleNodeSet: new Set(),
    activeCycleEdgeSet: new Set(),
    cycleNodeSet: new Set(),
    cycleEdgeSet: new Set(),
    macroCycleNodeSet: new Set(),
    macroCycleEdgeSet: new Set(),
    orphanSet: new Set(),
    hotspotScoreMap: new Map(),
  };

  const ctx = vm.createContext({
    Map,
    Set,
    Array,
    Object,
    String,
    Number,
    Boolean,
    Math,
    URLSearchParams,
    pgState: state,
    pgBuildSubsystemMap: (nodes) => new Map(nodes.map((n) => [n.id, String(n.id).split('/')[0]])),
    pgRebuildPathSets: () => {},
    pgRenderLensToolbarBadges: () => {},
    pgRenderLegendExtra: () => {},
    pgComputeHotspotScores: () => {},
    pgStartLoop: () => {},
    pgRenderInspector: () => {
      inspectorSnapshot = {
        selectedNodeId: state.selectedNodeId,
        blastUseGitDiff: state.blastUseGitDiff,
        blastWaveKeys: Array.from(state.blastWaveMap.entries()),
        blastAffectedTests: state.blastAffectedTests.slice(),
      };
    },
    panelFetch: async () => ({
      ok: true,
      json: async () => ({
        ok: true,
        mode: 'gpu',
        scoresByFile: { 'core/b.mjs': 0.94 },
        matches: [{ file: 'core/b.mjs', score: 0.94 }],
      }),
    }),
  });

  vm.runInContext(
    blastAndRefreshBlock + '\n' + refreshFn + '\n' + semFn + '\nthis.pgRunSemanticSearch = pgRunSemanticSearch;',
    ctx
  );

  await ctx.pgRunSemanticSearch('target module b');

  assert.equal(state.selectedNodeId, 'core/b.mjs');
  assert.equal(state.camX, 250);
  assert.equal(state.camY, 310);
  assert.equal(state.blastUseGitDiff, false, 'Selecting semantic hit in blast lens must turn off blastUseGitDiff');
  assert.equal(state.blastWaveMap.get('core/b.mjs'), 0, 'Blast wave hop 0 must be updated to core/b.mjs');
  assert.equal(state.blastWaveMap.get('core/consumer-of-b.mjs'), 1, 'Blast wave hop 1 must include consumer of core/b.mjs');
  assert.equal(state.blastWaveMap.has('core/a.mjs'), false, 'Stale blast wave for core/a.mjs must be cleared');
  assert.deepEqual(state.blastAffectedTests, ['tests/b.test.mjs'], 'Affected tests must update to core/b.mjs tests');
  assert.ok(inspectorSnapshot, 'pgRenderInspector must be called');
  assert.equal(inspectorSnapshot.selectedNodeId, 'core/b.mjs');
  assert.equal(inspectorSnapshot.blastUseGitDiff, false);
  assert.deepEqual(inspectorSnapshot.blastAffectedTests, ['tests/b.test.mjs'], 'Inspector must render with already-refreshed blast wave');
});
