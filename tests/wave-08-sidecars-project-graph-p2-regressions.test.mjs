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

function readSpatialCoreSrc() {
  const full = readRepo('sidecars/panel/ui-src/js/07d-project-graph-spatial.js');
  const idx = full.indexOf('(function initProjectGraphStandaloneBoot');
  return idx >= 0 ? full.slice(0, idx) : full;
}

function createWebglHarness({ pgStateOverrides = {}, isLight = false, nodeMatchesFn = () => true } = {}) {
  const spatialSrc = readSpatialCoreSrc();
  const mockGl = {
    VERTEX_SHADER: 1,
    FRAGMENT_SHADER: 2,
    COMPILE_STATUS: 3,
    LINK_STATUS: 4,
    ARRAY_BUFFER: 5,
    STATIC_DRAW: 6,
    DYNAMIC_DRAW: 7,
    COLOR_BUFFER_BIT: 8,
    BLEND: 9,
    ONE: 10,
    ONE_MINUS_SRC_ALPHA: 11,
    FLOAT: 12,
    LINES: 13,
    TRIANGLE_STRIP: 14,
    isContextLost: () => false,
    createShader: () => ({}),
    shaderSource() {},
    compileShader() {},
    getShaderParameter: () => true,
    deleteShader() {},
    createProgram: () => ({}),
    attachShader() {},
    linkProgram() {},
    getProgramParameter: () => true,
    deleteProgram() {},
    createVertexArray: () => ({}),
    bindVertexArray() {},
    createBuffer: () => ({}),
    bindBuffer() {},
    bufferData() {},
    viewport() {},
    clearColor() {},
    clear() {},
    enable() {},
    blendFunc() {},
    useProgram() {},
    getUniformLocation: () => ({}),
    uniform2f() {},
    uniform1f() {},
    getAttribLocation: (_, name) => ({
      a_pos: 0,
      a_color: 1,
      a_corner: 0,
      a_nodePos: 1,
      a_radius: 2,
      a_fillColor: 3,
      a_ringColor: 4,
      a_shape: 5,
    }[name] ?? 0),
    enableVertexAttribArray() {},
    disableVertexAttribArray() {},
    vertexAttribPointer() {},
    vertexAttribDivisor() {},
    drawArrays() {},
    drawArraysInstanced() {},
  };

  const glCanvas = {
    width: 0,
    height: 0,
    classList: { add() {}, remove() {} },
    getContext: () => mockGl,
    addEventListener() {},
  };

  const state = {
    open: true,
    camX: 0,
    camY: 0,
    camScale: 1,
    renderMode: 'webgl2',
    lens: 'arch',
    selectedNodeId: '',
    hoveredNodeId: '',
    hotspotScoreMap: new Map(),
    semanticScores: new Map(),
    blastWaveMap: new Map(),
    pathNodeSet: new Set(),
    pathEdgeSet: new Set(),
    pathFrom: '',
    pathTo: '',
    aiSpotlightMap: new Map(),
    contextCart: new Set(),
    ...pgStateOverrides,
  };

  const ctx = vm.createContext({
    Array,
    Object,
    String,
    Number,
    Boolean,
    Math,
    Map,
    Set,
    Float32Array,
    pgState: state,
    document: { getElementById: (id) => (id === 'projectGraphWebglCanvas' ? glCanvas : null) },
    pgGetClusterColor: () => '#60a5fa',
    pgGetHotspotColor: () => '#ff453a',
    pgGetHopColor: () => '#ff9f0a',
    pgIsLightTheme: () => isLight,
    pgGetCanvasThemeColors: () => ({
      isLight,
      accent: isLight ? '#09090b' : '#ffffff',
      edgeDefault: isLight ? 'rgba(24, 24, 27, 0.40)' : 'rgba(200, 215, 245, 0.40)',
      edgeCross: isLight ? 'rgba(39, 39, 42, 0.20)' : 'rgba(176, 196, 232, 0.20)',
    }),
    pgNodeMatchesFilters: nodeMatchesFn,
    pgDrawGraph() {},
  });

  vm.runInContext(
    spatialSrc + '\nthis.__getGlState = () => pgGlState;\nthis.pgRenderWebgl2Scene = pgRenderWebgl2Scene;',
    ctx
  );

  return { ctx, state, getGlState: () => ctx.__getGlState() };
}

// =========================================================================
// AUD-1061: pgDrawMinimap resolves semanticScores & hotspotScoreMap for folders and symbols
// =========================================================================
test('AUD-1061: pgDrawMinimap highlights folder (fileIds) and symbol (n.file) nodes for semantic search and hotspots', () => {
  const visSrc = readRepo('sidecars/panel/ui-src/js/07c-project-graph-visuals.js');

  const folderNode = { id: 'folder:core', isFolder: true, fileIds: ['core/a.js', 'core/hot.js'], clusterId: 'c1', x: 0, y: 0 };
  const symNode = { id: 'sym:core/hot.js#run:12', isSymbol: true, file: 'core/hot.js', clusterId: 'c1', x: 100, y: 0 };
  const coldNode = { id: 'core/cold.js', clusterId: 'c1', x: 200, y: 0 };

  const state = {
    nodes: [folderNode, symNode, coldNode],
    camX: 100,
    camY: 0,
    camScale: 1,
    selectedNodeId: '',
    semanticSearchEnabled: true,
    semanticScores: new Map([['core/hot.js', 0.85]]),
    lens: 'arch',
    hotspotScoreMap: new Map([['core/hot.js', 0.92]]),
    minimapRect: null,
  };

  const dots = [];
  const mockCtx2d = {
    fillStyle: '',
    strokeStyle: '',
    lineWidth: 1,
    save() {},
    restore() {},
    clip() {},
    beginPath() {},
    moveTo() {},
    lineTo() {},
    quadraticCurveTo() {},
    closePath() {},
    arc(x, y, r) {
      this._pendingArc = { x, y, r };
    },
    fill() {
      if (this._pendingArc) {
        dots.push({ ...this._pendingArc, fillStyle: this.fillStyle });
        this._pendingArc = null;
      }
    },
    stroke() {},
    fillRect() {},
    strokeRect() {},
  };

  const ctx = vm.createContext({
    Array,
    String,
    Number,
    Boolean,
    Math,
    Map,
    Set,
    pgState: state,
    pgGetClusterColor: () => '#64748b',
    pgGetHotspotColor: () => '#f97316',
    pgIsLightTheme: () => false,
    pgGetCanvasThemeColors: () => ({ cardBgRgb: '18, 19, 22', cardBorder: '#2a2d35', accent: '#3b82f6', accentRgb: '59, 130, 246' }),
    pgDrawRoundedRectPath() {},
  });

  vm.runInContext(visSrc + '\nthis.pgDrawMinimap = pgDrawMinimap;', ctx);

  // 1. Semantic search enabled: folderNode & symNode highlight in #22c55e (r=2.8), coldNode stays cluster color
  ctx.pgDrawMinimap(mockCtx2d, 800, 600);
  assert.equal(dots.length, 3);
  assert.equal(dots[0].fillStyle, '#22c55e', 'Folder node must aggregate semanticScores via fileIds');
  assert.equal(dots[0].r, 2.8);
  assert.equal(dots[1].fillStyle, '#22c55e', 'Symbol node must look up semanticScores via n.file');
  assert.equal(dots[1].r, 2.8);
  assert.equal(dots[2].fillStyle, '#64748b', 'Unmatched node must retain cluster color');

  // 2. Hotspots lens: folderNode & symNode highlight in hotspot color (#f97316, r=2.6)
  dots.length = 0;
  state.semanticSearchEnabled = false;
  state.lens = 'hotspots';
  ctx.pgDrawMinimap(mockCtx2d, 800, 600);
  assert.equal(dots.length, 3);
  assert.equal(dots[0].fillStyle, '#f97316', 'Folder node must aggregate hotspotScoreMap via fileIds');
  assert.equal(dots[0].r, 2.6);
  assert.equal(dots[1].fillStyle, '#f97316', 'Symbol node must look up hotspotScoreMap via n.file');
  assert.equal(dots[1].r, 2.6);
  assert.equal(dots[2].fillStyle, '#64748b');
});

// =========================================================================
// AUD-1063: Symbols transitions reset activeLayerTier/hoveredLayerTier/layerHeaderRects & empty minimapRect
// =========================================================================
test('AUD-1063: pgOpenFileSymbols and pgExitSymbolsLevel clear tier locks and empty-symbols minimapRect', async () => {
  const visSrc = readRepo('sidecars/panel/ui-src/js/07c-project-graph-visuals.js');

  const state = {
    open: true,
    viewLevel: 'files',
    mode: 'global',
    drillFolder: '',
    symbolFile: '',
    symbolLoading: false,
    _pendingSymbolTarget: '',
    symbolSeq: 0,
    symbolGraphData: null,
    activeClusterId: 'c1',
    activeLayerTier: 1,
    hoveredLayerTier: 2,
    layerHeaderRects: [{ tier: 1, x: 0, y: 0, w: 100, h: 20 }],
    minimapRect: { mx: 600, my: 450, mw: 150, mh: 90 },
    selectedNodeId: 'core/a.js',
    hoveredNodeId: 'core/a.js',
    rawGraphData: { nodes: [{ id: 'core/a.js' }], edges: [] },
    nodes: [{ id: 'core/a.js' }],
    edges: [],
    nodeById: new Map(),
    inNeighbors: new Map(),
    outNeighbors: new Map(),
    spatialTree: {},
  };

  let nextSymbolsPayload = { ok: true, nodes: [{ id: 'sym:core/a.js#fn:1' }], edges: [] };
  const emptyEl = { style: { display: 'none' } };
  const emptyTitle = { textContent: '' };
  const emptySub = { textContent: '' };

  const ctx = vm.createContext({
    Array,
    String,
    Number,
    Boolean,
    Map,
    Set,
    URLSearchParams,
    pgState: state,
    document: {
      getElementById: (id) => ({
        pgEmptyState: emptyEl,
        pgEmptyTitle: emptyTitle,
        pgEmptySub: emptySub,
      }[id] || null),
    },
    L: (_ru, en) => en,
    flashStatus() {},
    panelFetch: async () => ({ json: async () => nextSymbolsPayload }),
    pgHydrateSimulation() {},
    pgStopLoop() {},
    pgHideWebglCanvas() {},
    pgRenderToolbarAndStats() {},
    pgRenderClusterPills() {},
    pgRenderInspector() {},
    pgDrawGraph() {},
  });

  vm.runInContext(
    visSrc + '\nthis.pgOpenFileSymbols = pgOpenFileSymbols;\nthis.pgExitSymbolsLevel = pgExitSymbolsLevel;',
    ctx
  );

  // 1. Entering symbols view must clear activeLayerTier / hoveredLayerTier / layerHeaderRects
  await ctx.pgOpenFileSymbols('core/a.js');
  assert.equal(state.viewLevel, 'symbols');
  assert.equal(state.activeLayerTier, null, 'activeLayerTier must reset on entering symbols view');
  assert.equal(state.hoveredLayerTier, null, 'hoveredLayerTier must reset on entering symbols view');
  assert.equal(state.layerHeaderRects.length, 0, 'layerHeaderRects must reset on entering symbols view');

  // 2. Exiting symbols view to 'files' must also reset activeLayerTier / hoveredLayerTier / layerHeaderRects
  state.activeLayerTier = 0;
  state.hoveredLayerTier = 1;
  state.layerHeaderRects = [{ tier: 0, x: 0, y: 0, w: 80, h: 20 }];
  ctx.pgExitSymbolsLevel('files');
  assert.equal(state.viewLevel, 'files');
  assert.equal(state.activeLayerTier, null, 'activeLayerTier must reset when exiting symbols to files');
  assert.equal(state.hoveredLayerTier, null, 'hoveredLayerTier must reset when exiting symbols to files');
  assert.equal(state.layerHeaderRects.length, 0, 'layerHeaderRects must reset when exiting symbols to files');

  // 3. Opening a file with 0 AST symbols must explicitly clear minimapRect even if pgDrawGraph is a no-op
  state.activeLayerTier = 2;
  state.hoveredLayerTier = 3;
  state.minimapRect = { mx: 500, my: 400, mw: 140, mh: 90 };
  nextSymbolsPayload = { ok: true, nodes: [], edges: [] };
  await ctx.pgOpenFileSymbols('core/empty.js');
  assert.equal(state.minimapRect, null, 'Empty symbols branch must clear stale pgState.minimapRect');
  assert.equal(state.activeLayerTier, null);
  assert.equal(state.hoveredLayerTier, null);
  assert.equal(state.layerHeaderRects.length, 0);
});

// =========================================================================
// AUD-1065: pgRunSemanticSearch resets pgState.semanticMode when server returns ok: false
// =========================================================================
test('AUD-1065: pgRunSemanticSearch clears stale semanticMode on HTTP 200 ok: false', async () => {
  const visSrc = readRepo('sidecars/panel/ui-src/js/07c-project-graph-visuals.js');

  const state = {
    open: true,
    semanticSearchEnabled: true,
    semanticSeq: 0,
    semanticLoading: false,
    semanticQuery: '',
    semanticMode: '',
    semanticScores: new Map(),
    searchQuery: 'auth flow',
    nodeById: new Map(),
    lens: 'arch',
  };

  let serverResponse = {
    ok: true,
    mode: 'hybrid_gpu_ram',
    scoresByFile: { 'core/auth.js': 0.91 },
    matches: [{ file: 'core/auth.js' }],
  };

  const ctx = vm.createContext({
    Array,
    Object,
    String,
    Number,
    Boolean,
    Map,
    URLSearchParams,
    pgState: state,
    panelFetch: async () => ({ json: async () => serverResponse }),
    pgRenderLegendExtra() {},
    pgRenderInspector() {},
    pgStartLoop() {},
  });

  vm.runInContext(visSrc + '\nthis.pgRunSemanticSearch = pgRunSemanticSearch;', ctx);

  await ctx.pgRunSemanticSearch('auth flow');
  assert.equal(state.semanticMode, 'hybrid_gpu_ram');
  assert.equal(state.semanticScores.get('core/auth.js'), 0.91);

  state.searchQuery = 'broken query';
  serverResponse = { ok: false, mode: 'error', scoresByFile: {}, matches: [] };
  await ctx.pgRunSemanticSearch('broken query');
  assert.equal(state.semanticScores.size, 0);
  assert.equal(state.semanticMode, '', 'semanticMode must be cleared when server responds ok: false');
});

// =========================================================================
// AUD-1064: pgBuildMermaidDiagram caps emitted edge count at 250, not input scan index
// =========================================================================
test('AUD-1064: pgBuildMermaidDiagram emits valid edges after index 250 and caps emitted edges at 250', () => {
  const visSrc = readRepo('sidecars/panel/ui-src/js/07c-project-graph-visuals.js');

  const nodes = [];
  for (let i = 0; i < 140; i++) {
    nodes.push({ id: `src/f${i}.js`, label: `f${i}.js` });
  }

  const skippedEdges = [];
  for (let i = 0; i < 260; i++) {
    skippedEdges.push({ source: nodes[120], target: nodes[121], kind: 'import' });
  }
  const validEdges15 = [];
  for (let i = 0; i < 15; i++) {
    validEdges15.push({ source: nodes[i], target: nodes[i + 1], kind: 'import' });
  }

  const state = { nodes, edges: [...skippedEdges, ...validEdges15] };
  const ctx = vm.createContext({ Array, String, Map, pgState: state });
  vm.runInContext(visSrc + '\nthis.pgBuildMermaidDiagram = pgBuildMermaidDiagram;', ctx);

  const mmd1 = ctx.pgBuildMermaidDiagram();
  const edgeLines1 = mmd1.split('\n').filter((l) => l.includes(' --> ') || l.includes(' -.-> '));
  assert.equal(edgeLines1.length, 15, 'Valid edges after input index 250 must not be dropped when emitted < 250');

  // Emitted count must still cap at 250 when >250 valid edges exist after skipped edges
  const validEdges300 = [];
  for (let i = 0; i < 300; i++) {
    validEdges300.push({ source: nodes[i % 100], target: nodes[(i + 1) % 100], kind: 'import' });
  }
  state.edges = [...skippedEdges, ...validEdges300];
  const mmd2 = ctx.pgBuildMermaidDiagram();
  const edgeLines2 = mmd2.split('\n').filter((l) => l.includes(' --> ') || l.includes(' -.-> '));
  assert.equal(edgeLines2.length, 250, 'Emitted edge count must cap at 250');
});

// =========================================================================
// AUD-1070: Shared _bhStack clears references after quadtree traversal
// =========================================================================
test('AUD-1070: _bhStack retains zero references after pgApplyBarnesHutRepulsion and pgFindNodeQuadtree', () => {
  const spatialSrc = readSpatialCoreSrc();
  let throwOnScreen = false;
  const ctx = vm.createContext({
    Array,
    String,
    Number,
    Boolean,
    Math,
    pgWorldToScreen: (x, y) => {
      if (throwOnScreen) throw new Error('boom');
      return { x, y };
    },
    pgGetNodeScreenRadius: () => 6,
    pgGetUiScale: () => 1,
  });

  vm.runInContext(
    spatialSrc +
      '\nthis.pgBuildQuadtree = pgBuildQuadtree;' +
      '\nthis.pgApplyBarnesHutRepulsion = pgApplyBarnesHutRepulsion;' +
      '\nthis.pgFindNodeQuadtree = pgFindNodeQuadtree;' +
      '\nthis.__getBhStack = () => _bhStack;',
    ctx
  );

  const nodes = [];
  for (let i = 0; i < 32; i++) {
    nodes.push({ id: `n${i}`, x: (i % 8) * 40, y: Math.floor(i / 8) * 40, radius: 5, vx: 0, vy: 0 });
  }
  const tree = ctx.pgBuildQuadtree(nodes);
  assert.ok(tree);

  ctx.pgApplyBarnesHutRepulsion(tree, nodes[0], 0.72, 1200, 1);
  assert.equal(ctx.__getBhStack().length, 0, '_bhStack must be empty after pgApplyBarnesHutRepulsion');

  const hit = ctx.pgFindNodeQuadtree(tree, nodes[0].x, nodes[0].y, nodes[0].x, nodes[0].y, 1);
  assert.equal(hit.id, 'n0');
  assert.equal(ctx.__getBhStack().length, 0, '_bhStack must be empty after pgFindNodeQuadtree');

  throwOnScreen = true;
  assert.throws(() => ctx.pgFindNodeQuadtree(tree, nodes[0].x, nodes[0].y, nodes[0].x, nodes[0].y, 1), /boom/);
  assert.equal(ctx.__getBhStack().length, 0, '_bhStack must still be cleared in finally when traversal throws');
});

// =========================================================================
// AUD-1067: Coincident nodes in cell.bucket receive distinct, non-zero, antisymmetric separation forces
// =========================================================================
test('AUD-1067: Coincident nodes in Barnes-Hut cell.bucket separate cleanly for N=5, N=8, and duplicate IDs', () => {
  const spatialSrc = readSpatialCoreSrc();
  const ctx = vm.createContext({ Array, String, Number, Boolean, Math });
  vm.runInContext(
    spatialSrc +
      '\nthis.pgBuildQuadtree = pgBuildQuadtree;' +
      '\nthis.pgApplyBarnesHutRepulsion = pgApplyBarnesHutRepulsion;',
    ctx
  );

  for (const spec of [
    { label: '5 distinct IDs', count: 5, sameId: false },
    { label: '8 distinct IDs', count: 8, sameId: false },
    { label: '5 empty IDs', count: 5, sameId: true },
  ]) {
    const nodes = [];
    for (let i = 0; i < spec.count; i++) {
      nodes.push({ id: spec.sameId ? '' : `n${i}`, x: 100, y: 100, radius: 6, vx: 0, vy: 0 });
    }
    const tree = ctx.pgBuildQuadtree(nodes);
    for (let i = 0; i < nodes.length; i++) {
      ctx.pgApplyBarnesHutRepulsion(tree, nodes[i], 0.72, 1200, 1);
    }

    let sumVx = 0;
    let sumVy = 0;
    const vecKeys = new Set();
    for (let i = 0; i < nodes.length; i++) {
      const n = nodes[i];
      const mag = Math.hypot(n.vx, n.vy);
      assert.ok(Number.isFinite(mag) && mag > 1, `${spec.label}: node ${i} must receive non-zero repulsion (got ${mag})`);
      sumVx += n.vx;
      sumVy += n.vy;
      vecKeys.add(`${n.vx.toFixed(3)},${n.vy.toFixed(3)}`);
    }
    assert.equal(vecKeys.size, nodes.length, `${spec.label}: every coincident node must get a distinct separation velocity`);
    assert.ok(Math.abs(sumVx) < 1e-4 && Math.abs(sumVy) < 1e-4, `${spec.label}: pair-antisymmetric forces must conserve momentum`);
  }
});

// =========================================================================
// AUD-1068: WebGL2 edge pass dims non-lens edges in Cycles/Path lenses and applies hasQueryOrCluster
// =========================================================================
test('AUD-1068: WebGL2 edge pass dims non-cycle/non-path edges and applies hasQueryOrCluster filter', () => {
  const nA = { id: 'a', clusterId: 'c1', x: 0, y: 0, _inView: true, _sr: 5 };
  const nB = { id: 'b', clusterId: 'c1', x: 10, y: 0, _inView: true, _sr: 5 };
  const nC = { id: 'c', clusterId: 'c1', x: 20, y: 0, _inView: true, _sr: 5 };
  const nD = { id: 'd', clusterId: 'c1', x: 30, y: 0, _inView: true, _sr: 5 };
  const edges = [
    { source: nA, target: nB }, // 0: highlighted lens edge
    { source: nA, target: nC }, // 1: non-lens edge incident to activeId='a'
    { source: nC, target: nD }, // 2: non-lens background edge
  ];

  // 1. Cycles lens (all cycles, hasSingleActiveCycle=false)
  {
    const { ctx, getGlState } = createWebglHarness();
    ctx.pgRenderWebgl2Scene({
      w: 800,
      h: 600,
      dpr: 1,
      scale: 1,
      activeId: 'a',
      nodes: [nA, nB, nC, nD],
      edges,
      hasActiveCycleHighlight: true,
      hasSingleActiveCycle: false,
      activeCycleEdges: new Set(['a->b']),
    });
    const colArr = getGlState().edgeColArr;
    // Edge 0: highlighted #f04848 * 0.96 -> alpha ~ 0.96
    assert.ok(colArr[3] > 0.90, `Cycle edge alpha must be high, got ${colArr[3]}`);
    // Edge 1 (non-cycle active edge): dimmed default edge (0.40 * 0.30 = 0.12), NOT bright red/green (~0.84+)
    assert.ok(colArr[8 + 3] < 0.20, `Non-cycle incident edge must be dimmed, got alpha=${colArr[8 + 3]}`);
    // Edge 2 (non-cycle background edge): dimmed default edge (0.40 * 0.10 = 0.04)
    assert.ok(colArr[16 + 3] < 0.08, `Non-cycle background edge must be dimmed, got alpha=${colArr[16 + 3]}`);
  }

  // 2. Path lens (hasPathHighlight=true)
  {
    const { ctx, getGlState } = createWebglHarness({
      pgStateOverrides: { lens: 'path', pathEdgeSet: new Set(['a->b']) },
    });
    ctx.pgRenderWebgl2Scene({
      w: 800,
      h: 600,
      dpr: 1,
      scale: 1,
      activeId: 'a',
      nodes: [nA, nB, nC, nD],
      edges,
      hasPathHighlight: true,
    });
    const colArr = getGlState().edgeColArr;
    assert.ok(colArr[3] > 0.90, `Path edge alpha must be high, got ${colArr[3]}`);
    assert.ok(colArr[8 + 3] < 0.20, `Non-path incident edge must be dimmed, got alpha=${colArr[8 + 3]}`);
    assert.ok(colArr[16 + 3] < 0.08, `Non-path background edge must be dimmed, got alpha=${colArr[16 + 3]}`);
  }

  // 3. hasQueryOrCluster filter dims edges where either endpoint does not match filters
  {
    const { ctx, getGlState } = createWebglHarness({
      nodeMatchesFn: (n) => n.id === 'a' || n.id === 'b',
    });
    ctx.pgRenderWebgl2Scene({
      w: 800,
      h: 600,
      dpr: 1,
      scale: 1,
      nodes: [nA, nB, nC, nD],
      edges,
      hasQueryOrCluster: true,
    });
    const colArr = getGlState().edgeColArr;
    // Edge 0 (a->b, both match): ~0.40
    assert.ok(colArr[3] > 0.35, `Matching edge must keep full alpha, got ${colArr[3]}`);
    // Edge 1 (a->c, target does not match): 0.40 * 0.15 = 0.06
    assert.ok(colArr[8 + 3] < 0.08, `Filtered-out edge must dim by 0.15x, got ${colArr[8 + 3]}`);
  }
});

// =========================================================================
// AUD-1069: WebGL2 Path lens keeps pathFrom/pathTo endpoints bright and renders Path ring
// =========================================================================
test('AUD-1069: WebGL2 Path lens preserves pathFrom/pathTo endpoints and renders blue path ring', () => {
  const nStart = { id: 'start', clusterId: 'c1', x: 0, y: 0, _inView: true, _sr: 5 };
  const nMid = { id: 'mid', clusterId: 'c1', x: 10, y: 0, _inView: true, _sr: 5 };
  const nEnd = { id: 'end', clusterId: 'c1', x: 20, y: 0, _inView: true, _sr: 5 };
  const nOther = { id: 'other', clusterId: 'c1', x: 30, y: 0, _inView: true, _sr: 5 };

  for (const isLight of [false, true]) {
    const { ctx, getGlState } = createWebglHarness({
      isLight,
      pgStateOverrides: {
        lens: 'path',
        pathFrom: 'start',
        pathTo: 'end',
        pathNodeSet: new Set(['mid']),
      },
    });
    ctx.pgRenderWebgl2Scene({
      w: 800,
      h: 600,
      dpr: 1,
      scale: 1,
      nodes: [nStart, nMid, nEnd, nOther],
      edges: [],
      hasPathLens: true,
    });

    const inst = getGlState().nodeInstArr;
    // Stride is 12: [x, y, r, fillR, fillG, fillB, fillA, ringR, ringG, ringB, ringA, shape]
    for (const [idx, label] of [[0, 'pathFrom'], [1, 'pathNodeSet'], [2, 'pathTo']]) {
      const off = idx * 12;
      assert.ok(inst[off + 6] > 0.9, `${label} (light=${isLight}) must not be dimmed, got fillA=${inst[off + 6]}`);
      assert.ok(inst[off + 10] > 0.9, `${label} (light=${isLight}) must have Path ring, got ringA=${inst[off + 10]}`);
      assert.ok(inst[off + 9] > 0.85, `${label} (light=${isLight}) ring must be blue, got ringB=${inst[off + 9]}`);
    }
    // Unrelated node is dimmed to 0.16 and has no ring
    const otherOff = 3 * 12;
    assert.ok(inst[otherOff + 6] < 0.25, `Non-path node must be dimmed, got fillA=${inst[otherOff + 6]}`);
    assert.equal(inst[otherOff + 10], 0, 'Non-path node must have no ring');
  }
});

// =========================================================================
// AUD-1066: WebGL2 AI Map Spotlight works when scene.hasAiSpotlight is omitted and renders #f04848 ring
// =========================================================================
test('AUD-1066: WebGL2 AI Map Spotlight resolves fallback from pgState.aiSpotlightMap and renders #f04848 ring', () => {
  const nHot = { id: 'core/hot.js', clusterId: 'c1', x: 0, y: 0, _inView: true, _sr: 5 };
  const nCold = { id: 'core/cold.js', clusterId: 'c1', x: 20, y: 0, _inView: true, _sr: 5 };

  const { ctx, getGlState } = createWebglHarness({
    pgStateOverrides: {
      aiSpotlightMap: new Map([['core/hot.js', 1]]),
    },
  });

  // 1. scene omits hasAiSpotlight (matching 07-project-graph.js pgDrawGraph payload)
  ctx.pgRenderWebgl2Scene({
    w: 800,
    h: 600,
    dpr: 1,
    scale: 1,
    nodes: [nHot, nCold],
    edges: [],
  });

  const inst = getGlState().nodeInstArr;
  // nHot: full fill alpha (~1.0) + #f04848 ring (r ~ 0.94, g ~ 0.28, b ~ 0.28, a ~ 1.0)
  assert.ok(inst[6] > 0.9, `Spotlight node fillA must stay bright, got ${inst[6]}`);
  assert.ok(inst[7] > 0.9 && inst[8] < 0.35 && inst[9] < 0.35 && inst[10] > 0.9, 'Spotlight node must render #f04848 ring');
  // nCold: dimmed to 0.24, no ring
  assert.ok(inst[12 + 6] < 0.30, `Non-spotlight node must be dimmed to ~0.24, got ${inst[12 + 6]}`);
  assert.equal(inst[12 + 10], 0, 'Non-spotlight node must have no ring');

  // 2. Explicit scene.hasAiSpotlight: false overrides pgState.aiSpotlightMap
  ctx.pgRenderWebgl2Scene({
    w: 800,
    h: 600,
    dpr: 1,
    scale: 1,
    nodes: [nHot, nCold],
    edges: [],
    hasAiSpotlight: false,
  });
  const instOff = getGlState().nodeInstArr;
  assert.ok(instOff[12 + 6] > 0.9, 'Explicit hasAiSpotlight: false must disable dimming');
  assert.equal(instOff[10], 0, 'Explicit hasAiSpotlight: false must disable spotlight ring');
});
