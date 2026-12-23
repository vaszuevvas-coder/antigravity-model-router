import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';
import { extractJsFunction, readPanelProjectGraphJsBundle, readPanelStylesBundle, readPanelTelemetryJsBundle } from './helpers/source-bundle.mjs';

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
// AUD-1052: pgDrawGraph() early return & pgResetProjectTransientState() clear hit-test rects
// =========================================================================
test('AUD-1052: pgDrawGraph() on empty nodes and pgResetProjectTransientState() clear stale hit-test rects', () => {
  const pgSrc = readRepo('sidecars/panel/ui-src/js/07-project-graph.js');
  const drawFn = extractBlock(
    pgSrc,
    /function pgDrawGraph\(/,
    /\n\s*function pgFindNodeAtScreen\(/
  );
  const resetFn = extractBlock(
    pgSrc,
    /function pgResetProjectTransientState\(/,
    /\n\s*async function pgSelectWorkspace\(/
  );

  let clearedRect = null;
  let webglHidden = 0;
  const mockCtx2d = {
    save() {},
    restore() {},
    setTransform() {},
    clearRect(x, y, w, h) { clearedRect = { x, y, w, h }; },
  };
  const mockCanvas = {
    getContext: (kind) => (kind === '2d' ? mockCtx2d : null),
  };

  const state = {
    width: 800,
    height: 600,
    dpr: 1,
    camScale: 1,
    layoutMode: 'layered',
    graphData: { isMacro: false, isCycleIsolated: false },
    nodes: [],
    edges: [],
    layerHeaderRects: [{ tier: 0, x: 10, y: 6, w: 120, h: 24 }],
    edgeBadgeRects: [{ x: 100, y: 120, w: 28, h: 16, weight: 4 }],
    minimapRect: { mx: 620, my: 490, mw: 156, mh: 96, mScale: 0.2, minX: 0, minY: 0, offX: 620, offY: 490 },
    webglActive: true,
    dragNode: null,
    semanticTimer: 0,
    symbolSeq: 0,
    gitDiffSeq: 0,
    churnSeq: 0,
    pathSeq: 0,
    semanticSeq: 0,
  };

  const ctx = vm.createContext({
    Map,
    Set,
    Array,
    String,
    Number,
    Boolean,
    Math,
    pgState: state,
    document: {
      getElementById: (id) => (id === 'projectGraphCanvas' ? mockCanvas : null),
    },
    pgGetUiScale: () => 1,
    pgGetCanvasThemeColors: () => ({ isLight: false, accent: '#3b82f6', textMain: '#fff' }),
    pgHideWebglCanvas: () => { webglHidden += 1; },
    pgStopLoop: () => {},
    pgCloseNodeContextMenu: () => {},
    pgUpdateHoverTooltip: () => {},
    clearTimeout: () => {},
  });

  vm.runInContext(
    drawFn + '\n' + resetFn + '\nthis.pgDrawGraph = pgDrawGraph;\nthis.pgResetProjectTransientState = pgResetProjectTransientState;',
    ctx
  );

  // 1. pgDrawGraph() with empty nodes must clear all hit-test rects before returning
  ctx.pgDrawGraph();
  assert.deepEqual(clearedRect, { x: 0, y: 0, w: 800, h: 600 });
  assert.equal(state.layerHeaderRects.length, 0, 'layerHeaderRects must be cleared on empty-nodes early return');
  assert.equal(state.edgeBadgeRects.length, 0, 'edgeBadgeRects must be cleared on empty-nodes early return');
  assert.equal(state.minimapRect, null, 'minimapRect must be cleared on empty-nodes early return');
  assert.equal(state.webglActive, false);
  assert.equal(webglHidden, 1);

  // 2. pgResetProjectTransientState() must also clear edgeBadgeRects and minimapRect
  state.layerHeaderRects = [{ tier: 1, x: 20, y: 6, w: 100, h: 24 }];
  state.edgeBadgeRects = [{ x: 50, y: 50, w: 24, h: 16, weight: 2 }];
  state.minimapRect = { mx: 600, my: 450, mw: 150, mh: 90 };
  ctx.pgResetProjectTransientState();
  assert.equal(state.layerHeaderRects.length, 0);
  assert.equal(state.edgeBadgeRects.length, 0, 'pgResetProjectTransientState must clear edgeBadgeRects');
  assert.equal(state.minimapRect, null, 'pgResetProjectTransientState must clear minimapRect');
});

// =========================================================================
// AUD-1051: God/external node border stroke must not overwrite AI spotlight ring
// =========================================================================
test('AUD-1051: pgDrawGraph() strokes God and external symbol borders on node path before AI spotlight ring', () => {
  const pgSrc = readRepo('sidecars/panel/ui-src/js/07-project-graph.js');
  const drawFn = extractBlock(
    pgSrc,
    /function pgDrawGraph\(/,
    /\n\s*function pgFindNodeAtScreen\(/
  );

  const strokes = [];
  let curPath = null;
  const mockCtx2d = {
    strokeStyle: '',
    fillStyle: '',
    lineWidth: 1,
    globalAlpha: 1,
    font: '',
    textAlign: 'left',
    textBaseline: 'alphabetic',
    save() {},
    restore() {},
    setTransform() {},
    clearRect() {},
    setLineDash() {},
    beginPath() { curPath = { ops: [] }; },
    arc(x, y, r) {
      if (!curPath) curPath = { ops: [] };
      curPath.ops.push({ kind: 'arc', x, y, r });
    },
    moveTo(x, y) {
      if (!curPath) curPath = { ops: [] };
      curPath.ops.push({ kind: 'moveTo', x, y });
    },
    lineTo(x, y) {
      if (!curPath) curPath = { ops: [] };
      curPath.ops.push({ kind: 'lineTo', x, y });
    },
    closePath() {
      if (curPath) curPath.ops.push({ kind: 'closePath' });
    },
    fill() {},
    stroke() {
      strokes.push({
        strokeStyle: this.strokeStyle,
        lineWidth: this.lineWidth,
        path: curPath ? curPath.ops.slice() : [],
      });
    },
    fillText() {},
    measureText: (t) => ({ width: String(t || '').length * 6 }),
  };

  const godNode = {
    id: 'core/hub.mjs',
    label: 'hub.mjs',
    x: 0,
    y: 0,
    radius: 8,
    isGod: true,
    isFolder: false,
    isSymbol: false,
    inDeg: 10,
    outDeg: 4,
    clusterId: 'core',
  };
  const extClassSym = {
    id: 'sym:core/ext.mjs#MyClass:1',
    label: 'MyClass',
    file: 'core/ext.mjs',
    x: 120,
    y: 0,
    radius: 6,
    isGod: false,
    isFolder: false,
    isSymbol: true,
    kind: 'class',
    isExternal: true,
    inDeg: 2,
    outDeg: 1,
    clusterId: 'core',
  };

  const state = {
    width: 800,
    height: 600,
    dpr: 1,
    camX: 0,
    camY: 0,
    camScale: 1,
    layoutMode: 'force',
    lens: 'arch',
    showLabels: false,
    showHulls: false,
    edgeBundling: false,
    searchQuery: '',
    activeClusterId: '',
    activeLayerTier: null,
    selectedNodeId: '',
    hoveredNodeId: '',
    graphData: { isMacro: false, isSymbolsView: false, isCycleIsolated: false },
    nodes: [godNode, extClassSym],
    edges: [],
    nodeById: new Map([
      [godNode.id, godNode],
      [extClassSym.id, extClassSym],
    ]),
    inNeighbors: new Map(),
    outNeighbors: new Map(),
    layeredColumns: [],
    layerHeaderRects: [],
    edgeBadgeRects: [],
    minimapRect: null,
    aiSpotlightMap: new Map([
      [godNode.id, 1],
      [extClassSym.id, 2],
    ]),
    contextCart: new Set(),
    churnByFile: {},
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
    pgState: state,
    document: {
      getElementById: (id) => (id === 'projectGraphCanvas' ? { getContext: () => mockCtx2d } : null),
    },
    pgGetUiScale: () => 1,
    pgGetCanvasThemeColors: () => ({
      isLight: false,
      accent: '#3b82f6',
      textMain: '#f3f4f6',
      cardBgRgb: '18, 19, 22',
      edgeDefault: 'rgba(255,255,255,0.2)',
      edgeCross: 'rgba(255,255,255,0.1)',
    }),
    pgGetNodeScreenRadius: (n) => n.radius,
    pgGetClusterColor: () => '#60a5fa',
    pgNodeMatchesFilters: () => true,
    pgDrawRoundedRectPath: () => {},
    pgIsLightTheme: () => false,
    pgHideWebglCanvas: () => {},
    pgDrawMinimap: () => {},
    isRu: () => false,
  });

  vm.runInContext(drawFn + '\nthis.pgDrawGraph = pgDrawGraph;', ctx);
  ctx.pgDrawGraph();

  // Inspect strokes centered on godNode (sx=400, sy=300, sr=8)
  const godBorderStrokeIdx = strokes.findIndex(
    (s) => s.strokeStyle === 'rgba(255,255,255,0.78)' && s.path.length === 1 && s.path[0].kind === 'arc' && Math.abs(s.path[0].x - 400) < 1
  );
  assert.notEqual(godBorderStrokeIdx, -1, 'God node border must be stroked');
  assert.equal(
    strokes[godBorderStrokeIdx].path[0].r,
    8,
    'God node border must stroke the node radius (8), NOT the AI spotlight ring (12.8)'
  );

  const godAiRingIdx = strokes.findIndex(
    (s) => s.strokeStyle === '#f04848' && s.path.length === 1 && s.path[0].kind === 'arc' && Math.abs(s.path[0].x - 400) < 1 && Math.abs(s.path[0].r - 12.8) < 0.01
  );
  assert.notEqual(godAiRingIdx, -1, 'God node AI spotlight ring (#f04848 at r+4.8) must be stroked');
  assert.ok(godAiRingIdx > godBorderStrokeIdx, 'AI spotlight ring must be stroked AFTER God node border so it is not overwritten');

  // Inspect strokes for external class symbol (sx=520, sy=300, sr=6)
  const extBorderIdx = strokes.findIndex(
    (s) => s.strokeStyle === 'rgba(255, 255, 255, 0.55)' && s.path.some((op) => op.kind === 'moveTo' && Math.abs(op.x - 520) < 1)
  );
  assert.notEqual(extBorderIdx, -1, 'External class symbol dashed border must stroke its diamond path, NOT the circular AI spotlight ring');

  const extAiRingIdx = strokes.findIndex(
    (s) => s.strokeStyle === '#f04848' && s.path.length === 1 && s.path[0].kind === 'arc' && Math.abs(s.path[0].x - 520) < 1 && Math.abs(s.path[0].r - 10.8) < 0.01
  );
  assert.notEqual(extAiRingIdx, -1, 'External symbol AI spotlight ring (#f04848 at r+4.8) must be stroked');
  assert.ok(extAiRingIdx > extBorderIdx, 'AI spotlight ring must be stroked AFTER external symbol border');
});

// =========================================================================
// AUD-1050: pgCopySelectedPath() strips synthetic 'folder:' prefix for folders
// =========================================================================
test('AUD-1050: pgCopySelectedPath() copies clean workspace directory path for folder nodes', async () => {
  const pgSrc = readRepo('sidecars/panel/ui-src/js/07-project-graph.js');
  const copyFn = extractBlock(
    pgSrc,
    /async function pgCopySelectedPath\(/,
    /\n\s*function pgSendToComposer\(/
  );

  const copied = [];
  const statuses = [];
  const state = {
    selectedNodeId: 'folder:sidecars/panel',
    nodeById: new Map([
      ['folder:sidecars/panel', { id: 'folder:sidecars/panel', isFolder: true, folderKey: 'sidecars/panel', dir: 'sidecars/panel', label: 'sidecars/panel' }],
      ['folder:core/gpu', { id: 'folder:core/gpu', isFolder: true }],
      ['core/a.mjs', { id: 'core/a.mjs', isFolder: false, isSymbol: false }],
      ['sym:core/a.mjs#run:42', { id: 'sym:core/a.mjs#run:42', isSymbol: true, file: 'core/a.mjs', startLine: 42 }],
    ]),
  };

  const ctx = vm.createContext({
    Map,
    String,
    pgState: state,
    navigator: {
      clipboard: {
        writeText: async (txt) => { copied.push(txt); },
      },
    },
    L: (_ru, en) => en,
    flashStatus: (m) => statuses.push(m),
  });
  vm.runInContext(copyFn + '\nthis.pgCopySelectedPath = pgCopySelectedPath;', ctx);

  await ctx.pgCopySelectedPath();
  assert.equal(copied[0], 'sidecars/panel', 'Folder copy must not include synthetic folder: prefix');

  state.selectedNodeId = 'folder:core/gpu';
  await ctx.pgCopySelectedPath();
  assert.equal(copied[1], 'core/gpu', 'Folder fallback must strip folder: prefix from node.id');

  state.selectedNodeId = 'core/a.mjs';
  await ctx.pgCopySelectedPath();
  assert.equal(copied[2], 'core/a.mjs');

  state.selectedNodeId = 'sym:core/a.mjs#run:42';
  await ctx.pgCopySelectedPath();
  assert.equal(copied[3], 'core/a.mjs:42');
});

// =========================================================================
// AUD-1048: Context menu Cart label reflects folder fileIds membership
// =========================================================================
test('AUD-1048: pgOpenNodeContextMenu() reflects folder Cart status via fileIds lookup', () => {
  const pgSrc = readRepo('sidecars/panel/ui-src/js/07-project-graph.js');
  const openCtxFn = extractBlock(
    pgSrc,
    /function pgOpenNodeContextMenu\(/,
    /\n\s*function pgRunNodeContextAction\(/
  );

  const menuEl = {
    innerHTML: '',
    hidden: true,
    offsetWidth: 256,
    offsetHeight: 340,
    style: {},
    classList: { toggle() {} },
  };
  const stageEl = { clientWidth: 1000, clientHeight: 700 };

  const folderNode = {
    id: 'folder:core',
    isFolder: true,
    folderKey: 'core',
    label: 'core',
    fileIds: ['core/a.mjs', 'core/b.mjs'],
  };

  const state = {
    selectedNodeId: '',
    lens: 'arch',
    blastUseGitDiff: false,
    contextCart: new Set(),
    ctxMenuOpen: false,
    ctxMenuNodeId: '',
    width: 1000,
    height: 700,
  };

  const ctx = vm.createContext({
    Set,
    Array,
    String,
    Boolean,
    Math,
    pgState: state,
    document: {
      getElementById: (id) => (id === 'pgNodeContextMenu' ? menuEl : (id === 'pgCanvasStage' ? stageEl : null)),
    },
    pgEnsureAiListeners: () => {},
    pgToggleAskAiMenu: () => {},
    pgUpdateHoverTooltip: () => {},
    pgRefreshLensState: () => {},
    pgRenderInspector: () => {},
    pgStartLoop: () => {},
    escapeHtml: (s) => String(s || ''),
    L: (_ru, en) => en,
  });
  vm.runInContext(openCtxFn + '\nthis.pgOpenNodeContextMenu = pgOpenNodeContextMenu;', ctx);

  // Empty cart -> Add to bundle
  ctx.pgOpenNodeContextMenu(folderNode, 100, 100);
  assert.ok(menuEl.innerHTML.includes('Add to bundle'), 'Unbundled folder should show Add to bundle');
  assert.ok(!menuEl.innerHTML.includes('Remove from bundle'));

  // File from folder in contextCart (not 'folder:core') -> Remove from bundle
  state.contextCart.add('core/b.mjs');
  ctx.pgOpenNodeContextMenu(folderNode, 100, 100);
  assert.ok(
    menuEl.innerHTML.includes('Remove from bundle'),
    'Folder whose fileIds are in contextCart must show Remove from bundle'
  );
  assert.ok(!menuEl.innerHTML.includes('Add to bundle'));
});

// =========================================================================
// AUD-1049: Context menu 'focus' on folder enters local 1-2 hop mode instead of drill
// =========================================================================
test('AUD-1049: pgRunNodeContextAction("focus") on folder invokes local 1-2 hop mode instead of pgDrillIntoFolder', () => {
  const pgSrc = readRepo('sidecars/panel/ui-src/js/07-project-graph.js');
  const setModeFn = extractBlock(
    pgSrc,
    /function pgSetGraphMode\(/,
    /\n\s*function pgSetViewLevel\(/
  );
  const runActionFn = extractJsFunction(pgSrc, 'function pgRunNodeContextAction(');

  const calls = [];
  const folderNode = {
    id: 'folder:core',
    isFolder: true,
    folderKey: 'core',
    topHubFile: 'core/hub.mjs',
    fileIds: ['core/a.mjs', 'core/hub.mjs'],
  };
  const fileNode = {
    id: 'core/a.mjs',
    isFolder: false,
  };

  const state = {
    mode: 'global',
    viewLevel: 'folders',
    drillFolder: '',
    focusFile: '',
    selectedNodeId: 'folder:core',
    ctxMenuNodeId: 'folder:core',
    symbolFile: '',
    symbolGraphData: null,
    symbolLoading: false,
    symbolSeq: 0,
    rawGraphData: { nodes: [fileNode] },
    nodeById: new Map([
      [folderNode.id, folderNode],
      [fileNode.id, fileNode],
    ]),
  };

  const ctx = vm.createContext({
    Map,
    String,
    pgState: state,
    pgCloseNodeContextMenu: () => {},
    pgDrillIntoFolder: (k) => calls.push(['drill', k]),
    pgFocusSelectedNode: () => calls.push(['focusSelected', state.selectedNodeId]),
    pgRenderToolbarAndStats: () => calls.push(['toolbar']),
    pgLoadGraph: (opts) => calls.push(['loadGraph', opts]),
    flashStatus: () => {},
    L: (_ru, en) => en,
  });

  vm.runInContext(
    setModeFn + '\n' + runActionFn + '\nthis.pgRunNodeContextAction = pgRunNodeContextAction;',
    ctx
  );

  // 'focus' on folder must enter local mode targeting topHubFile, NOT call pgDrillIntoFolder
  ctx.pgRunNodeContextAction('focus');
  assert.equal(state.mode, 'local', 'Folder focus action must enter local mode');
  assert.equal(state.focusFile, 'core/hub.mjs', 'Folder focus action must focus topHubFile');
  assert.equal(state.viewLevel, 'files', 'Folder focus action must switch to files viewLevel');
  assert.equal(state.drillFolder, '');
  assert.ok(!calls.some((c) => c[0] === 'drill'), 'Folder focus action must not duplicate drill');

  // 'drill' on folder still drills into folder
  state.ctxMenuNodeId = 'folder:core';
  ctx.pgRunNodeContextAction('drill');
  assert.deepEqual(calls.find((c) => c[0] === 'drill'), ['drill', 'core']);

  // 'focus' on file still delegates to pgFocusSelectedNode
  state.ctxMenuNodeId = 'core/a.mjs';
  ctx.pgRunNodeContextAction('focus');
  assert.deepEqual(calls.find((c) => c[0] === 'focusSelected'), ['focusSelected', 'core/a.mjs']);
});

// =========================================================================
// AUD-1053: Rejected navigator.clipboard.writeText() in standalone Composer handoff is caught
// =========================================================================
test('AUD-1053: pgSendToComposer() and pgDispatchToComposer() catch async clipboard writeText rejections', async () => {
  const pgSrc = readRepo('sidecars/panel/ui-src/js/07-project-graph.js');
  const sendFn = extractBlock(
    pgSrc,
    /function pgSendToComposer\(/,
    /\n\s*let _pgAiListenersAttached/
  );
  const dispatchFn = extractBlock(
    pgSrc,
    /function pgDispatchToComposer\(/,
    /\n\s*function pgSendAiToComposer\(/
  );

  const unhandled = [];
  const onUnhandled = (reason) => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);

  try {
    let writeAttempts = 0;
    const statuses = [];
    const ctx = vm.createContext({
      Map,
      Array,
      String,
      Promise,
      JSON,
      pgState: {
        selectedNodeId: 'core/a.mjs',
        nodeById: new Map([['core/a.mjs', { id: 'core/a.mjs', isFolder: false, isSymbol: false }]]),
      },
      pgIsStandaloneView: () => true,
      navigator: {
        clipboard: {
          writeText() {
            writeAttempts += 1;
            return Promise.reject(new Error('NotAllowedError: Document is not focused'));
          },
        },
      },
      panelFetch: async () => ({ ok: true }),
      flashStatus: (m) => statuses.push(m),
      L: (_ru, en) => en,
    });

    vm.runInContext(
      sendFn + '\n' + dispatchFn + '\nthis.pgSendToComposer = pgSendToComposer;\nthis.pgDispatchToComposer = pgDispatchToComposer;',
      ctx
    );

    ctx.pgSendToComposer();
    ctx.pgDispatchToComposer({ tokens: ['@file:core/a.mjs'], prompt: 'Analyze dependencies' });

    await new Promise((r) => setTimeout(r, 30));
    assert.equal(writeAttempts, 2, 'Both standalone paths should attempt clipboard writeText');
    assert.equal(unhandled.length, 0, 'Rejected clipboard promises must not cause unhandledRejection');
  } finally {
    process.off('unhandledRejection', onUnhandled);
  }
});

// =========================================================================
// AUD-1060: pgResolveFileTargetFromNode resolves folder:root, nested folders, and uncached sym: IDs
// =========================================================================
test('AUD-1060: pgResolveFileTargetFromNode() resolves folder:root, nested subsystems, and uncached sym: IDs', () => {
  const pgSrc = readRepo('sidecars/panel/ui-src/js/07-project-graph.js');
  const lensSrc = readRepo('sidecars/panel/ui-src/js/07b-project-graph-lenses.js');
  const subMapFn = extractBlock(
    pgSrc,
    /function pgBuildSubsystemMap\(/,
    /\n\s*function pgBuildMacroGraph\(/
  );
  const resolveFn = extractBlock(
    lensSrc,
    /function pgResolveFileTargetFromNode\(/,
    /\n\s*function pgResolveMacroProjectionMap\(/
  );

  const rawGraphData = {
    nodes: [
      { id: 'install.js' },
      { id: 'core/a.mjs' },
      { id: 'core/gpu/vram.mjs' },
      { id: 'sidecars/panel/server.mjs' },
    ],
  };

  // With pgBuildSubsystemMap available
  const ctxWithSubMap = vm.createContext({
    Map,
    Set,
    Array,
    String,
    pgState: {
      nodeById: new Map(),
      rawGraphData,
    },
  });
  vm.runInContext(
    subMapFn + '\n' + resolveFn + '\nthis.pgResolveFileTargetFromNode = pgResolveFileTargetFromNode;',
    ctxWithSubMap
  );

  assert.equal(ctxWithSubMap.pgResolveFileTargetFromNode('folder:root'), 'install.js');
  assert.equal(ctxWithSubMap.pgResolveFileTargetFromNode('folder:core'), 'core/a.mjs');
  assert.equal(ctxWithSubMap.pgResolveFileTargetFromNode('folder:core/gpu'), 'core/gpu/vram.mjs');
  assert.equal(ctxWithSubMap.pgResolveFileTargetFromNode('folder:missing'), '');
  assert.equal(ctxWithSubMap.pgResolveFileTargetFromNode('sym:core/a.mjs#fn:10'), 'core/a.mjs');
  assert.equal(ctxWithSubMap.pgResolveFileTargetFromNode('sym:install.js'), 'install.js');

  // Fallback without pgBuildSubsystemMap
  const ctxFallback = vm.createContext({
    Map,
    Array,
    String,
    pgState: {
      nodeById: new Map(),
      rawGraphData,
    },
  });
  vm.runInContext(resolveFn + '\nthis.pgResolveFileTargetFromNode = pgResolveFileTargetFromNode;', ctxFallback);

  assert.equal(ctxFallback.pgResolveFileTargetFromNode('folder:root'), 'install.js');
  assert.equal(ctxFallback.pgResolveFileTargetFromNode('folder:core/gpu'), 'core/gpu/vram.mjs');
  assert.equal(ctxFallback.pgResolveFileTargetFromNode('sym:core/a.mjs#fn:10'), 'core/a.mjs');
});

// =========================================================================
// AUD-1057: pgLoadGitChurn failure resets churnLoaded=false and triggers canvas redraw
// =========================================================================
test('AUD-1057: pgLoadGitChurn() failure resets churnLoaded=false, redraws canvas, and allows retries', async () => {
  const lensSrc = readRepo('sidecars/panel/ui-src/js/07b-project-graph-lenses.js');
  const churnBlock = extractBlock(
    lensSrc,
    /async function pgLoadGitChurn\(/,
    /\n\s*function pgAddTopHotspotsToCart\(/
  );

  let fetchCalls = 0;
  let fetchMode = 'http500';
  let inspectorRenders = 0;
  let loopStarts = 0;

  const state = {
    lens: 'hotspots',
    churnDays: 90,
    churnLoaded: true,
    churnLoading: false,
    churnAvailable: true,
    churnError: '',
    churnMax: 14,
    churnByFile: { 'core/a.mjs': 14 },
    hotspotScoreMap: new Map([['core/a.mjs', 1]]),
    hotspotRankList: [{ id: 'core/a.mjs', score: 1, commits: 14 }],
    churnSeq: 0,
  };

  const ctx = vm.createContext({
    Map,
    URLSearchParams,
    String,
    Number,
    Boolean,
    pgState: state,
    panelFetch: async () => {
      fetchCalls += 1;
      if (fetchMode === 'http500') {
        return { ok: false, status: 500, json: async () => ({ ok: false, error: 'git failed' }) };
      }
      if (fetchMode === 'throw') {
        throw new Error('network down');
      }
      return { ok: true, status: 200, json: async () => ({ ok: true, available: true, maxChurn: 5, churnByFile: { 'core/a.mjs': 5 } }) };
    },
    pgComputeHotspotScores: () => {},
    pgRefreshLensState: () => {},
    pgRenderInspector: () => { inspectorRenders += 1; },
    pgStartLoop: () => { loopStarts += 1; },
    L: (_ru, en) => en,
  });

  vm.runInContext(
    churnBlock + '\nthis.pgLoadGitChurn = pgLoadGitChurn;\nthis.pgChangeChurnDays = pgChangeChurnDays;',
    ctx
  );

  // 1. HTTP 500 on refresh clears churnLoaded and triggers canvas redraw
  await ctx.pgLoadGitChurn(true);
  assert.equal(state.churnLoaded, false, 'HTTP failure must reset churnLoaded=false so retries are not blocked');
  assert.equal(state.hotspotScoreMap.size, 0);
  assert.equal(state.churnError, 'git failed');
  assert.equal(inspectorRenders, 1);
  assert.equal(loopStarts, 1, 'HTTP failure must trigger canvas redraw to clear stale hotspot colors');

  // 2. Clicking the same 90d pill must retry now that churnLoaded is false
  fetchMode = 'throw';
  ctx.pgChangeChurnDays(90);
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(fetchCalls, 2, 'pgChangeChurnDays(90) must retry after prior failure');
  assert.equal(state.churnLoaded, false, 'Network throw must reset churnLoaded=false');
  assert.equal(state.churnError, 'network down');
  assert.equal(loopStarts, 2, 'Network throw must trigger canvas redraw');

  // 3. Subsequent retry succeeds and marks churnLoaded=true
  fetchMode = 'ok';
  await ctx.pgLoadGitChurn(false);
  assert.equal(fetchCalls, 3);
  assert.equal(state.churnLoaded, true);
  assert.equal(state.churnError, '');
});

// =========================================================================
// AUD-1058: pgLoadGitDiff clears blastUseGitDiff & stale gitDiffFiles when unavailable or on error
// =========================================================================
test('AUD-1058: pgLoadGitDiff() & pgToggleGitDiffWave() clear stuck blastUseGitDiff on No Git / empty / failure', async () => {
  const lensSrc = readRepo('sidecars/panel/ui-src/js/07b-project-graph-lenses.js');
  const loadDiffFn = extractBlock(
    lensSrc,
    /async function pgLoadGitDiff\(/,
    /\n\s*function pgEnsureFileLevelForLens\(/
  );
  const toggleFn = extractBlock(
    lensSrc,
    /function pgToggleGitDiffWave\(/,
    /\n\s*function pgFitActiveCycleOnMap\(/
  );
  const renderInspectorFn = extractBlock(
    lensSrc,
    /function pgRenderLensInspectorSection\(/,
    /\n\s*function pgRenderBlastWaveList\(/
  );

  let resolveFetch = null;
  let fetchResponse = null;
  let fetchShouldThrow = false;
  const panelEl = { style: {}, innerHTML: '' };
  const inspectorHistory = [];

  const state = {
    lens: 'blast',
    selectedNodeId: '',
    gitDiffLoaded: false,
    gitDiffLoading: false,
    gitDiffAvailable: false,
    gitDiffFiles: [],
    gitDiffSeq: 0,
    blastUseGitDiff: false,
    blastFileWaveMap: new Map(),
    blastAffectedTests: [],
    blastEstTokens: 0,
  };

  const ctx = vm.createContext({
    Map,
    Array,
    String,
    Number,
    Boolean,
    Math,
    URLSearchParams,
    Promise,
    pgState: state,
    document: {
      getElementById: (id) => (id === 'pgInspLensPanel' ? panelEl : null),
    },
    panelFetch: () => {
      if (fetchShouldThrow) return Promise.reject(new Error('timeout'));
      if (fetchResponse !== null) {
        const body = fetchResponse;
        return Promise.resolve({ ok: true, json: async () => body });
      }
      return new Promise((r) => {
        resolveFetch = (body) => r({ ok: true, json: async () => body });
      });
    },
    pgFormatTokenEstimate: () => '~0',
    pgRefreshLensState: () => {},
    pgStartLoop: () => {},
    escapeHtml: (s) => String(s || ''),
    L: (_ru, en) => en,
  });

  vm.runInContext(
    loadDiffFn + '\n' + toggleFn + '\n' + renderInspectorFn + '\n' +
    'this.pgRenderInspector = function () { pgRenderLensInspectorSection(); inspectorHistory.push({ loading: pgState.gitDiffLoading, html: panelEl.innerHTML }); };\n' +
    'this.pgLoadGitDiff = pgLoadGitDiff;\nthis.pgToggleGitDiffWave = pgToggleGitDiffWave;',
    ctx
  );
  ctx.inspectorHistory = inspectorHistory;
  ctx.panelEl = panelEl;

  // 1. Toggle Git Diff before loaded -> renders loading label synchronously
  ctx.pgToggleGitDiffWave();
  assert.equal(inspectorHistory.length, 1, 'pgToggleGitDiffWave must render inspector immediately to show loading state');
  assert.equal(inspectorHistory[0].loading, true);
  assert.ok(inspectorHistory[0].html.includes('Git Diff…'));

  // 2. Server responds available: false, changedFiles: [] -> blastUseGitDiff resets to false
  resolveFetch({ ok: true, available: false, changedFiles: [] });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(state.gitDiffAvailable, false);
  assert.equal(state.blastUseGitDiff, false, 'blastUseGitDiff must reset to false when Git is unavailable');
  assert.ok(panelEl.innerHTML.includes('disabled'), 'No Git pill should be disabled');
  assert.ok(!panelEl.innerHTML.includes('pg-toggle-pill active'), 'Disabled No Git pill must not remain stuck active');

  // 3. Server responds available: true, changedFiles: [] -> blastUseGitDiff resets to false
  state.blastUseGitDiff = true;
  fetchResponse = { ok: true, available: true, changedFiles: [] };
  await ctx.pgLoadGitDiff(true);
  assert.equal(state.blastUseGitDiff, false, 'blastUseGitDiff must reset to false when changedFiles is empty');

  // 4. Refresh failure with prior gitDiffFiles clears stale files & blastUseGitDiff
  state.gitDiffAvailable = true;
  state.gitDiffFiles = ['core/stale.mjs'];
  state.blastUseGitDiff = true;
  fetchResponse = { ok: false, error: 'git status failed' };
  await ctx.pgLoadGitDiff(true);
  assert.deepEqual(Array.from(state.gitDiffFiles), [], 'Error response must clear stale gitDiffFiles');
  assert.equal(state.gitDiffAvailable, false);
  assert.equal(state.blastUseGitDiff, false);

  // 5. Network throw with prior gitDiffFiles also clears stale files & blastUseGitDiff
  state.gitDiffAvailable = true;
  state.gitDiffFiles = ['core/stale2.mjs'];
  state.blastUseGitDiff = true;
  fetchShouldThrow = true;
  await ctx.pgLoadGitDiff(true);
  assert.deepEqual(Array.from(state.gitDiffFiles), [], 'Thrown fetch must clear stale gitDiffFiles');
  assert.equal(state.gitDiffAvailable, false);
  assert.equal(state.blastUseGitDiff, false);
});

// =========================================================================
// AUD-1059: Single-endpoint swap (!pathFrom && pathTo) triggers path query on click and Path button
// =========================================================================
test('AUD-1059: Swapping single path endpoint (!pathFrom && pathTo) queries path on canvas click and pgStartPathFromSelected', () => {
  const pgSrc = readRepo('sidecars/panel/ui-src/js/07-project-graph.js');
  const lensSrc = readRepo('sidecars/panel/ui-src/js/07b-project-graph-lenses.js');

  const pathFns = extractBlock(
    lensSrc,
    /function pgStartPathFromSelected\(/,
    /\n\s*function pgClearPath\(/
  );
  const endPointerDragFn = extractBlock(
    pgSrc,
    /function endPointerDrag\(ev\)\s*\{/,
    /\n\s*canvas\.addEventListener\('pointerup'/
  );

  const queried = [];
  const leafNode = { id: 'core/leaf.mjs', x: 100, y: 100, fx: null, fy: null };
  const hubNode = { id: 'core/hub.mjs', x: 200, y: 200, fx: null, fy: null };

  const state = {
    lens: 'path',
    viewLevel: 'files',
    mode: 'global',
    drillFolder: '',
    rawGraphData: null,
    selectedNodeId: 'core/hub.mjs',
    pathFrom: 'core/hub.mjs',
    pathTo: '',
    pathResult: { ok: true, found: true },
    pathLoading: false,
    pathSeq: 0,
    dragMode: 'node',
    dragMoved: false,
    dragNode: leafNode,
    dragOriginPos: { id: leafNode.id, prevFx: null, prevFy: null },
    activePointerId: 1,
    undoStack: [],
    redoStack: [],
  };

  const ctx = vm.createContext({
    Array,
    String,
    Number,
    Boolean,
    pgState: state,
    canvas: {
      releasePointerCapture() {},
      getBoundingClientRect: () => ({ left: 0, top: 0 }),
    },
    stage: { classList: { remove() {} } },
    pgResolveFileTargetFromNode: (id) => String(id || ''),
    pgQueryGraphPath: (from, to) => {
      queried.push([from, to]);
      state.pathFrom = from;
      state.pathTo = to;
    },
    pgRefreshLensState: () => {},
    pgRenderToolbarAndStats: () => {},
    pgRenderInspector: () => {},
    pgStartLoop: () => {},
    flashStatus: () => {},
    L: (_ru, en) => en,
  });

  vm.runInContext(
    pathFns + '\n' + endPointerDragFn +
    '\nthis.pgStartPathFromSelected = pgStartPathFromSelected;\nthis.pgSwapPathEndpoints = pgSwapPathEndpoints;\nthis.endPointerDrag = endPointerDrag;',
    ctx
  );

  // 1. Swap with only pathFrom set -> (!pathFrom && pathTo) and clears stale pathResult
  ctx.pgSwapPathEndpoints();
  assert.equal(state.pathFrom, '');
  assert.equal(state.pathTo, 'core/hub.mjs');
  assert.equal(state.pathResult, null);

  // 2. Canvas click on core/leaf.mjs while (!pathFrom && pathTo) must query path (leaf -> hub)
  ctx.endPointerDrag({ pointerId: 1, clientX: 100, clientY: 100 });
  assert.deepEqual(
    queried,
    [['core/leaf.mjs', 'core/hub.mjs']],
    'Canvas click when (!pathFrom && pathTo) must trigger pgQueryGraphPath(clicked, pathTo)'
  );

  // 3. Reset to (!pathFrom && pathTo) and invoke pgStartPathFromSelected() for core/leaf.mjs
  queried.length = 0;
  state.pathFrom = '';
  state.pathTo = 'core/hub.mjs';
  state.selectedNodeId = 'core/leaf.mjs';
  ctx.pgStartPathFromSelected();
  assert.deepEqual(
    queried,
    [['core/leaf.mjs', 'core/hub.mjs']],
    'pgStartPathFromSelected when (!pathFrom && pathTo) must query (selected -> pathTo) instead of wiping pathTo'
  );
});
