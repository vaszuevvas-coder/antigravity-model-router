    // =========================================================================
    // 07. INTERACTIVE PROJECT GRAPH (OBSIDIAN GRAPH + SPLIT INSPECTOR)
    // =========================================================================
    const PG_CLUSTER_PALETTE_DARK = [
      '#60a5fa', '#34d399', '#fbbf24', '#a78bfa',
      '#2dd4bf', '#f472b6', '#93c5fd', '#86efac',
      '#94a3b8', '#fb923c'
    ];
    const PG_CLUSTER_PALETTE_LIGHT = [
      '#2563eb', '#059669', '#d97706', '#6d28d9',
      '#0d9488', '#db2777', '#0284c7', '#4f46e5',
      '#475569', '#c2410c'
    ];

    function pgIsLightTheme() {
      return typeof document !== 'undefined' &&
        document.body &&
        typeof document.body.getAttribute === 'function' &&
        document.body.getAttribute('data-panel-theme') === 'swiss_mono_light';
    }

    function pgHexToRgbTuple(hex) {
      const m = /^#([0-9a-f]{2})([0-9a-f]{2})([0-9a-f]{2})$/i.exec(String(hex || '').trim());
      if (!m) return '';
      return parseInt(m[1], 16) + ', ' + parseInt(m[2], 16) + ', ' + parseInt(m[3], 16);
    }

    function pgGetCanvasThemeColors() {
      const isLight = pgIsLightTheme();
      const base = isLight
        ? {
            isLight: true,
            bgCanvas: '#e4e4e7',
            bgCanvasRgb: '228, 228, 231',
            shellBg: '#f4f4f5',
            shellBgRgb: '244, 244, 245',
            stageBgRgb: '244, 244, 245',
            cardBg: '#ffffff',
            cardBgRgb: '255, 255, 255',
            cardBorder: 'rgba(9, 9, 11, 0.22)',
            borderRgb: '9, 9, 11',
            textMain: '#09090b',
            textRgb: '9, 9, 11',
            textSub: '#52525b',
            accent: '#2563eb',
            accentRgb: '37, 99, 235',
            accentInk: '#ffffff',
            activeBg: '#18181b',
            activeInk: '#fafafa',
            edgeDefault: 'rgba(24, 24, 27, 0.22)',
            edgeCross: 'rgba(39, 39, 42, 0.11)',
          }
        : {
            isLight: false,
            bgCanvas: '#0a0b0d',
            bgCanvasRgb: '10, 11, 13',
            shellBg: '#0f1014',
            shellBgRgb: '15, 16, 20',
            stageBgRgb: '10, 11, 13',
            cardBg: '#16181e',
            cardBgRgb: '18, 19, 22',
            cardBorder: '#343946',
            borderRgb: '255, 255, 255',
            textMain: '#f3f4f6',
            textRgb: '228, 230, 235',
            textSub: '#9ca5b4',
            accent: '#3b82f6',
            accentRgb: '59, 130, 246',
            accentInk: '#ffffff',
            activeBg: '#272a33',
            activeInk: '#ffffff',
            edgeDefault: 'rgba(228, 230, 235, 0.17)',
            edgeCross: 'rgba(176, 196, 232, 0.085)',
          };

      const hasCustom = Boolean(
        typeof document !== 'undefined' &&
        document.body &&
        typeof document.body.getAttribute === 'function' &&
        document.body.getAttribute('data-custom-colors') === 'on' &&
        typeof getComputedStyle === 'function'
      );
      if (!hasCustom) return base;

      try {
        const cs = getComputedStyle(document.body);
        const pick = function (prop, fb) {
          const v = cs && typeof cs.getPropertyValue === 'function' ? String(cs.getPropertyValue(prop) || '').trim() : '';
          return v || fb;
        };
        const bgCanvas = pick('--bg-canvas', base.bgCanvas);
        const bgCanvasRgb = pick('--bg-canvas-rgb', pgHexToRgbTuple(bgCanvas) || base.bgCanvasRgb);
        const shellBg = pick('--shell-bg', base.shellBg);
        const shellBgRgb = pick('--shell-bg-rgb', pgHexToRgbTuple(shellBg) || base.shellBgRgb);
        const cardBg = pick('--glass-card', base.cardBg);
        const cardBgRgb = pick('--card-bg-rgb', pgHexToRgbTuple(cardBg) || base.cardBgRgb);
        const borderRgb = pick('--border-rgb', base.borderRgb);
        const cardBorder = pick('--border-strong', base.cardBorder);
        const textMain = pick('--text-main', base.textMain);
        const textRgb = pick('--text-rgb', pgHexToRgbTuple(textMain) || base.textRgb);
        const textSub = pick('--text-sub', base.textSub);
        const accent = pick('--pg-accent', base.accent);
        const accentRgb = pick('--pg-accent-rgb', pgHexToRgbTuple(accent) || base.accentRgb);
        const accentInk = pick('--pg-accent-ink', base.accentInk);
        const activeBg = pick('--ui-active-bg', base.activeBg);
        const activeInk = pick('--ui-active-ink', base.activeInk);
        return {
          isLight,
          bgCanvas,
          bgCanvasRgb,
          shellBg,
          shellBgRgb,
          stageBgRgb: isLight ? shellBgRgb : bgCanvasRgb,
          cardBg,
          cardBgRgb,
          cardBorder,
          borderRgb,
          textMain,
          textRgb,
          textSub,
          accent,
          accentRgb,
          accentInk,
          activeBg,
          activeInk,
          edgeDefault: 'rgba(' + textRgb + ', ' + (isLight ? '0.24' : '0.18') + ')',
          edgeCross: 'rgba(' + textRgb + ', ' + (isLight ? '0.11' : '0.09') + ')',
        };
      } catch {
        return base;
      }
    }

    const pgState = {
      open: false,
      loading: false,
      mode: 'global', // 'global' | 'local'
      viewLevel: 'folders', // 'folders' | 'files'
      layoutMode: 'layered', // 'layered' | 'force'
      showHulls: true,
      drillFolder: '',
      focusFile: '',
      depth: 2,
      includeTests: false,
      includeDocs: true,
      includeWorktrees: false,
      showLabels: true,
      minimapUserOverride: false,
      openPopover: '',
      searchQuery: '',
      activeClusterId: '',
      inspectorTab: 'blast', // 'blast' | 'imports' | 'overview' | 'files'
      selectedNodeId: '',
      hoveredNodeId: '',
      rawGraphData: null,
      graphData: null,
      nodes: [],
      nodeById: new Map(),
      edges: [],
      inNeighbors: new Map(),
      outNeighbors: new Map(),
      clusterColors: new Map(),
      layeredColumns: [],
      activeLayerTier: null,
      hoveredLayerTier: null,
      layerHeaderRects: [],
      edgeBadgeRects: [],
      dragLayerTier: null,
      dragLayerOrigin: null,
      alpha: 0,
      rafId: 0,
      width: 0,
      height: 0,
      dpr: 1,
      camX: 0,
      camY: 0,
      camScale: 1,
      dragMode: '', // '' | 'pan' | 'node'
      dragNode: null,
      dragMoved: false,
      lastClientX: 0,
      lastClientY: 0,
      resizeObserver: null,
      bound: false,
      fetchSeq: 0,
      lens: 'arch', // 'arch' | 'blast' | 'cycles' | 'path'
      blastUseGitDiff: false,
      blastWaveMap: new Map(),
      blastFileWaveMap: new Map(),
      blastByHop: { 0: [], 1: [], 2: [], 3: [] },
      blastAffectedTests: [],
      blastEstTokens: 0,
      gitDiffFiles: [],
      gitDiffSet: new Set(),
      gitDiffAvailable: true,
      gitDiffLoaded: false,
      gitDiffLoading: false,
      gitDiffSeq: 0,
      cycles: [],
      cycleNodeSet: new Set(),
      cycleEdgeSet: new Set(),
      macroCycleNodeSet: new Set(),
      macroCycleEdgeSet: new Set(),
      activeCycleIdx: -1,
      activeCycleNodeSet: new Set(),
      activeCycleEdgeSet: new Set(),
      activeCycleStepMap: new Map(),
      cycleIsolateActive: false,
      _cyclePrevView: null,
      orphanSet: new Set(),
      pathFrom: '',
      pathTo: '',
      pathResult: null,
      pathLoading: false,
      pathSeq: 0,
      pathFileSequence: [],
      pathNodeSet: new Set(),
      pathEdgeSet: new Set(),
      contextCart: new Set(),
      edgeBundling: true,
      showMinimap: true,
      minimapRect: null,
      symbolFile: '',
      symbolGraphData: null,
      symbolLoading: false,
      symbolSeq: 0,
      symbolReturnLevel: 'files',
      churnDays: 90,
      churnLoaded: false,
      churnLoading: false,
      churnSeq: 0,
      churnAvailable: true,
      churnMax: 0,
      churnByFile: {},
      hotspotScoreMap: new Map(),
      hotspotRankList: [],
      semanticSearchEnabled: false,
      semanticLoading: false,
      semanticMode: '',
      semanticQuery: '',
      semanticScores: new Map(),
      semanticTimer: 0,
      semanticSeq: 0,
      maxNodes: 220,
      renderMode: 'auto', // 'auto' | 'webgl2' | '2d'
      webglActive: false,
      spatialTree: null,
      workspaceRoot: '',
      knownWorkspaces: [],
      autoWorkspace: '',
      workspacesLoaded: false,
      workspacesSeq: 0,
      activePointerId: null,
      dragOriginPos: null,
      undoStack: [],
      redoStack: [],
      aiMenuOpen: false,
      aiBoxOpen: false,
      aiBusy: false,
      aiReqSeq: 0,
      aiNodeId: '',
      aiHistory: [],
      aiLastPrompt: '',
      aiAbortCtrl: null,
      aiRequestId: '',
      aiStartedAt: 0,
      aiElapsedTimer: 0,
      aiSpotlightMap: new Map(),
      aiCalloutOpen: false,
      aiCalloutNodeId: '',
      aiCalloutData: null
    };

    const PG_RECENT_WORKSPACES_STORAGE_KEY = 'ag_tunnel_pg_recent_workspaces_v1';

    function pgNormWsKey(p) {
      if (typeof normalizeWsClientKey === 'function') return normalizeWsClientKey(p);
      return String(p || '').trim().replace(/\\/g, '/').replace(/\/+$/, '').toLowerCase();
    }

    function pgWsBasename(p) {
      if (typeof getWorkspaceBasename === 'function') return getWorkspaceBasename(p);
      const clean = String(p || '').trim().replace(/[\\/]+$/, '');
      if (!clean) return '';
      const parts = clean.split(/[\\/]/).filter(Boolean);
      return parts.length > 0 ? parts[parts.length - 1] : clean;
    }

    function pgLoadRecentWorkspaces() {
      try {
        if (typeof localStorage === 'undefined' || !localStorage || typeof localStorage.getItem !== 'function') return [];
        const raw = localStorage.getItem(PG_RECENT_WORKSPACES_STORAGE_KEY);
        if (!raw) return [];
        const arr = JSON.parse(raw);
        if (!Array.isArray(arr)) return [];
        return arr.filter(function (s) { return typeof s === 'string' && s.trim(); }).slice(0, 12);
      } catch {
        return [];
      }
    }

    function pgSaveRecentWorkspace(wsPath) {
      const clean = String(wsPath || '').trim();
      if (!clean) return;
      try {
        if (typeof localStorage === 'undefined' || !localStorage || typeof localStorage.setItem !== 'function') return;
        const key = pgNormWsKey(clean);
        const prev = pgLoadRecentWorkspaces();
        const next = [clean];
        for (let i = 0; i < prev.length && next.length < 12; i++) {
          if (pgNormWsKey(prev[i]) !== key) next.push(prev[i]);
        }
        localStorage.setItem(PG_RECENT_WORKSPACES_STORAGE_KEY, JSON.stringify(next));
      } catch {}
    }

    function pgGetEffectiveWorkspaceRoot() {
      return String(pgState.workspaceRoot || '').trim();
    }

    function pgAppendWorkspaceParam(params) {
      if (!params || typeof params.set !== 'function') return params;
      const ws = pgGetEffectiveWorkspaceRoot();
      params.set('rootDir', ws || '__auto__');
      return params;
    }

    function pgSyncStandaloneUrlParam(wsRoot) {
      if (!pgIsStandaloneView()) return;
      try {
        if (typeof window === 'undefined' || !window.location || !window.history || typeof window.history.replaceState !== 'function') return;
        const qs = new URLSearchParams(window.location.search || '');
        if (wsRoot) {
          qs.set('rootDir', wsRoot);
        } else {
          qs.delete('rootDir');
        }
        const qStr = qs.toString();
        const pathname = typeof window.location.pathname === 'string' && window.location.pathname ? window.location.pathname : '/';
        const hash = typeof window.location.hash === 'string' ? window.location.hash : '';
        window.history.replaceState(null, '', pathname + (qStr ? '?' + qStr : '') + hash);
      } catch {}
    }

    function pgPrefersReducedMotion() {
      try {
        return !!(window.matchMedia && window.matchMedia('(prefers-reduced-motion: reduce)').matches);
      } catch {
        return false;
      }
    }

    function pgGetClusterPalette() {
      return pgIsLightTheme() ? PG_CLUSTER_PALETTE_LIGHT : PG_CLUSTER_PALETTE_DARK;
    }

    function pgGetClusterColor(clusterId) {
      if (!clusterId) return pgGetClusterPalette()[0];
      let idx = pgState.clusterColors.get(clusterId);
      if (idx === undefined) {
        idx = pgState.clusterColors.size;
        pgState.clusterColors.set(clusterId, idx);
      }
      const pal = pgGetClusterPalette();
      return pal[idx % pal.length];
    }

    function pgSyncCanvasSize() {
      const stage = document.getElementById('pgCanvasStage');
      const canvas = document.getElementById('projectGraphCanvas');
      if (!stage || !canvas) return false;
      const rect = stage.getBoundingClientRect();
      const w = Math.max(220, Math.floor(rect.width));
      const h = Math.max(180, Math.floor(rect.height));
      const dpr = Math.min(2.5, window.devicePixelRatio || 1);
      if (pgState.width === w && pgState.height === h && pgState.dpr === dpr) return false;
      pgState.width = w;
      pgState.height = h;
      pgState.dpr = dpr;
      canvas.width = Math.round(w * dpr);
      canvas.height = Math.round(h * dpr);
      canvas.style.width = w + 'px';
      canvas.style.height = h + 'px';
      const glCanvas = document.getElementById('projectGraphWebglCanvas');
      if (glCanvas) {
        glCanvas.width = Math.round(w * dpr);
        glCanvas.height = Math.round(h * dpr);
        glCanvas.style.width = w + 'px';
        glCanvas.style.height = h + 'px';
      }
      return true;
    }

    function pgStopLoop() {
      if (pgState.rafId) {
        cancelAnimationFrame(pgState.rafId);
        pgState.rafId = 0;
      }
    }

    function pgHasActivePulses() {
      const hasHoveredOrSelected = Boolean(pgState.hoveredNodeId || pgState.selectedNodeId);
      const hasLensPulse = Boolean(
        (pgState.lens === 'cycles' && Array.isArray(pgState.cycles) && pgState.cycles.length > 0) ||
        (pgState.lens === 'path' && pgState.pathEdgeSet && pgState.pathEdgeSet.size > 0) ||
        (pgState.lens === 'blast' && pgState.blastWaveMap && pgState.blastWaveMap.size > 1) ||
        (pgState.lens === 'hotspots' && Array.isArray(pgState.hotspotRankList) && pgState.hotspotRankList.length > 0) ||
        (pgState.semanticSearchEnabled && pgState.semanticScores && pgState.semanticScores.size > 0)
      );
      return Boolean(
        pgState.open &&
        !pgPrefersReducedMotion() &&
        (typeof document === 'undefined' || document.visibilityState !== 'hidden') &&
        (hasHoveredOrSelected || hasLensPulse) &&
        pgState.edges.length > 0
      );
    }

    function pgStartLoop(alphaBoost) {
      if (!pgState.open) return;
      if (pgState.layoutMode === 'layered') {
        pgState.alpha = 0;
        pgDrawGraph();
        if (pgHasActivePulses() && !pgState.rafId) {
          pgState.rafId = requestAnimationFrame(pgTickFrame);
        } else if (!pgHasActivePulses()) {
          pgStopLoop();
        }
        return;
      }
      if (typeof alphaBoost === 'number') {
        pgState.alpha = Math.max(pgState.alpha, alphaBoost);
      }
      if (pgPrefersReducedMotion()) {
        if (pgState.alpha > 0.02) {
          for (let i = 0; i < 65; i++) pgStepPhysics(0.06);
          pgState.alpha = 0;
        }
        pgDrawGraph();
        return;
      }
      if (!pgState.rafId && (pgState.alpha >= 0.008 || pgState.dragMode === 'node' || pgHasActivePulses())) {
        pgState.rafId = requestAnimationFrame(pgTickFrame);
      } else if (!pgState.rafId) {
        pgDrawGraph();
      }
    }

    function pgWorldToScreen(wx, wy) {
      return {
        x: (wx - pgState.camX) * pgState.camScale + pgState.width * 0.5,
        y: (wy - pgState.camY) * pgState.camScale + pgState.height * 0.5
      };
    }

    function pgScreenToWorld(sx, sy) {
      return {
        x: (sx - pgState.width * 0.5) / pgState.camScale + pgState.camX,
        y: (sy - pgState.height * 0.5) / pgState.camScale + pgState.camY
      };
    }

    function pgGetUiScale() {
      let factor = 1;
      try {
        const mode = typeof normalizePanelUiScale === 'function'
          ? normalizePanelUiScale((typeof currentState === 'object' && currentState && currentState.panelUiScale) || (typeof _activePanelUiScaleMode !== 'undefined' ? _activePanelUiScaleMode : 'auto'))
          : 'auto';
        if (mode === 'auto') {
          factor = typeof computeAutoUiScale === 'function' ? computeAutoUiScale() : 1;
        } else {
          factor = (Number(mode) || 100) / 100;
        }
      } catch {}
      if (!Number.isFinite(factor) || factor <= 0) factor = 1;
      return Math.max(0.85, Math.min(1.45, factor));
    }

    function pgGetLayerRolePalette(role, colIndex) {
      const isLight = pgIsLightTheme();
      if (role === 'entry') {
        return isLight
          ? { accentRgb: '180, 83, 9', accentHex: '#b45309', laneEvenAlpha: 0.045, laneOddAlpha: 0.045 }
          : { accentRgb: '217, 159, 68', accentHex: '#e0a94f', laneEvenAlpha: 0.04, laneOddAlpha: 0.04 };
      }
      if (role === 'core') {
        return isLight
          ? { accentRgb: '37, 99, 235', accentHex: '#2563eb', laneEvenAlpha: 0.05, laneOddAlpha: 0.05 }
          : { accentRgb: '59, 130, 246', accentHex: '#60a5fa', laneEvenAlpha: 0.05, laneOddAlpha: 0.05 };
      }
      if (role === 'single') {
        return isLight
          ? { accentRgb: '71, 85, 105', accentHex: '#475569', laneEvenAlpha: 0.04, laneOddAlpha: 0.04 }
          : { accentRgb: '148, 163, 184', accentHex: '#94a3b8', laneEvenAlpha: 0.035, laneOddAlpha: 0.035 };
      }
      const even = (Number(colIndex) || 0) % 2 === 0;
      if (isLight) {
        return even
          ? { accentRgb: '71, 85, 105', accentHex: '#475569', laneEvenAlpha: 0.038, laneOddAlpha: 0.018 }
          : { accentRgb: '100, 116, 139', accentHex: '#64748b', laneEvenAlpha: 0.038, laneOddAlpha: 0.018 };
      }
      return even
        ? { accentRgb: '148, 163, 184', accentHex: '#94a3b8', laneEvenAlpha: 0.03, laneOddAlpha: 0.014 }
        : { accentRgb: '100, 116, 139', accentHex: '#71717a', laneEvenAlpha: 0.03, laneOddAlpha: 0.014 };
    }

    function pgFindLayerHeaderAtScreen(sx, sy) {
      const rects = Array.isArray(pgState.layerHeaderRects) ? pgState.layerHeaderRects : [];
      for (let i = rects.length - 1; i >= 0; i--) {
        const r = rects[i];
        if (sx >= r.x && sx <= r.x + r.w && sy >= r.y && sy <= r.y + r.h) {
          return r;
        }
      }
      return null;
    }

    function pgToggleLayerFilter(tier) {
      if (tier === null || tier === undefined || tier === '') {
        if (pgState.activeLayerTier === null) return;
        pgState.activeLayerTier = null;
        pgRenderClusterPills();
        pgDrawGraph();
        if (typeof flashStatus === 'function') {
          flashStatus(L('Фильтр по слою сброшен', 'Layer filter cleared'));
        }
        return;
      }
      const numTier = Number(tier);
      if (!Number.isFinite(numTier)) return;
      const next = pgState.activeLayerTier === numTier ? null : numTier;
      pgState.activeLayerTier = next;
      pgRenderClusterPills();
      pgDrawGraph();
      if (typeof flashStatus === 'function') {
        if (next === null) {
          flashStatus(L('Фильтр по слою сброшен', 'Layer filter cleared'));
        } else {
          const col = (pgState.layeredColumns || []).find(function (c) { return c.tier === next; });
          const lbl = col ? (isRu() ? col.labelRu : col.labelEn) : (L('Слой ', 'Layer ') + (next + 1));
          flashStatus(L('Слой: ', 'Layer: ') + lbl + (col ? (' · ' + col.count) : ''));
        }
      }
    }

    function pgSyncNodeLayerDetachment(node) {
      if (!node || pgState.layoutMode !== 'layered' || typeof node._tier !== 'number') {
        if (node) node._detachedFromLayer = false;
        return false;
      }
      const cols = Array.isArray(pgState.layeredColumns) ? pgState.layeredColumns : [];
      const col = cols.find(function (c) { return c.tier === node._tier; });
      if (!col) {
        node._detachedFromLayer = false;
        return false;
      }
      const gap = Number(col.colGap) || 210;
      const detachDist = Math.max(gap * 0.62, 130);
      const reattachDist = Math.max(gap * 0.48, 96);
      const dx = Math.abs(Number(node.x || 0) - Number(col.x || 0));
      if (node._detachedFromLayer) {
        if (dx <= reattachDist) node._detachedFromLayer = false;
      } else if (dx > detachDist) {
        node._detachedFromLayer = true;
      }
      return Boolean(node._detachedFromLayer);
    }

    function pgResetLayeredPositions() {
      if (pgState.layoutMode !== 'layered' || !Array.isArray(pgState.layeredColumns) || !pgState.layeredColumns.length || !Array.isArray(pgState.nodes) || !pgState.nodes.length) {
        return false;
      }
      const colChanges = [];
      for (let c = 0; c < pgState.layeredColumns.length; c++) {
        const col = pgState.layeredColumns[c];
        const origX = Number.isFinite(col.origX) ? col.origX : col.x;
        if (Math.abs(col.x - origX) > 0.5) {
          colChanges.push({ tier: col.tier, prevX: col.x, nextX: origX });
        }
      }
      const nodeChanges = [];
      for (let i = 0; i < pgState.nodes.length; i++) {
        const n = pgState.nodes[i];
        const ox = Number.isFinite(n._origX) ? n._origX : n.x;
        const oy = Number.isFinite(n._origY) ? n._origY : n.y;
        if (Math.abs(n.x - ox) > 0.5 || Math.abs(n.y - oy) > 0.5 || n._detachedFromLayer) {
          nodeChanges.push({ id: n.id, prevX: n.x, prevY: n.y, nextX: ox, nextY: oy });
        }
      }
      if (colChanges.length === 0 && nodeChanges.length === 0) {
        pgFitView();
        return false;
      }
      if (!Array.isArray(pgState.undoStack)) pgState.undoStack = [];
      pgState.undoStack.push({ kind: 'batch', cols: colChanges, nodes: nodeChanges });
      if (pgState.undoStack.length > 80) pgState.undoStack.shift();
      pgState.redoStack = [];

      for (let c = 0; c < pgState.layeredColumns.length; c++) {
        const col = pgState.layeredColumns[c];
        if (Number.isFinite(col.origX)) col.x = col.origX;
      }
      for (let i = 0; i < pgState.nodes.length; i++) {
        const n = pgState.nodes[i];
        if (Number.isFinite(n._origX)) n.x = n._origX;
        if (Number.isFinite(n._origY)) n.y = n._origY;
        n.vx = 0;
        n.vy = 0;
        n.fx = null;
        n.fy = null;
        n._detachedFromLayer = false;
      }
      pgState.spatialTree = null;
      pgFitView();
      if (typeof flashStatus === 'function') {
        flashStatus(L('Слои выровнены ↺', 'Layers realigned ↺'));
      }
      return true;
    }

    function pgFitView() {
      const nodes = pgState.nodes;
      if (!nodes.length) {
        pgState.camX = 0;
        pgState.camY = 0;
        pgState.camScale = 1;
        return;
      }
      let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
      for (let i = 0; i < nodes.length; i++) {
        const n = nodes[i];
        if (n.x < minX) minX = n.x;
        if (n.x > maxX) maxX = n.x;
        if (n.y < minY) minY = n.y;
        if (n.y > maxY) maxY = n.y;
      }
      const uiScale = pgGetUiScale();
      const headerPad = pgState.layoutMode === 'layered' ? Math.round(36 * uiScale) : 12;
      const legendPad = Math.round(30 * uiScale);
      const isMacroNodes = nodes.length > 0 && Boolean(nodes[0].isFolder);
      const padX = isMacroNodes ? 160 : 72;
      const padY = isMacroNodes ? 76 : 56;
      const spanX = Math.max(140, (maxX - minX) + padX);
      const spanY = Math.max(120, (maxY - minY) + padY);
      const w = Math.max(240, (pgState.width || 600) - 24);
      const h = Math.max(180, (pgState.height || 420) - headerPad - legendPad);
      const minScale = pgState.layoutMode === 'layered' ? 0.16 : 0.28;
      const scale = Math.max(minScale, Math.min(2.1, Math.min(w / spanX, h / spanY) * 0.92));
      pgState.camX = (minX + maxX) * 0.5;
      pgState.camY = (minY + maxY) * 0.5 - ((headerPad - legendPad) * 0.5) / scale;
      pgState.camScale = scale;
      pgDrawGraph();
    }

    function pgFitNodesToView(targetNodes, opts) {
      const list = Array.isArray(targetNodes) ? targetNodes.filter(function (n) { return n && Number.isFinite(n.x) && Number.isFinite(n.y); }) : [];
      if (!list.length) {
        pgFitView();
        return;
      }
      if (list.length === 1) {
        const only = list[0];
        pgState.camX = only.x;
        pgState.camY = only.y;
        const desired = (opts && Number(opts.singleScale)) || 1.45;
        pgState.camScale = Math.max(0.6, Math.min(2.1, Math.max(pgState.camScale || 1, desired)));
        pgDrawGraph();
        return;
      }
      let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
      for (let i = 0; i < list.length; i++) {
        const n = list[i];
        if (n.x < minX) minX = n.x;
        if (n.x > maxX) maxX = n.x;
        if (n.y < minY) minY = n.y;
        if (n.y > maxY) maxY = n.y;
      }
      const uiScale = pgGetUiScale();
      const isCycleIso = Boolean(pgState.graphData && pgState.graphData.isCycleIsolated);
      const headerPad = (pgState.layoutMode === 'layered' && !isCycleIso) ? Math.round(36 * uiScale) : 16;
      const legendPad = Math.round(32 * uiScale);
      const padX = (opts && Number(opts.padX)) || 132;
      const padY = (opts && Number(opts.padY)) || 104;
      const spanX = Math.max(160, (maxX - minX) + padX);
      const spanY = Math.max(130, (maxY - minY) + padY);
      const w = Math.max(240, (pgState.width || 600) - 36);
      const h = Math.max(180, (pgState.height || 420) - headerPad - legendPad);
      const minScale = (opts && Number(opts.minScale)) || 0.22;
      const maxScale = (opts && Number(opts.maxScale)) || 1.85;
      const scale = Math.max(minScale, Math.min(maxScale, Math.min(w / spanX, h / spanY) * 0.88));
      pgState.camX = (minX + maxX) * 0.5;
      pgState.camY = (minY + maxY) * 0.5 - ((headerPad - legendPad) * 0.5) / scale;
      pgState.camScale = scale;
      pgDrawGraph();
    }

    function pgHashUnit(str) {
      let h = 2166136261;
      for (let i = 0; i < str.length; i++) {
        h ^= str.charCodeAt(i);
        h = Math.imul(h, 16777619);
      }
      return ((h >>> 0) % 10000) / 10000;
    }

    function pgBuildSubsystemMap(rawNodes) {
      const resolveRelPath = function (n) {
        const rawId = String((n && n.id) || '');
        if (n && n.file) return String(n.file);
        if (rawId.indexOf('sym:') === 0) return rawId.slice(4).split('#')[0];
        return rawId;
      };
      const subdirsBySeg0 = new Map();
      for (let i = 0; i < rawNodes.length; i++) {
        const rel = resolveRelPath(rawNodes[i]);
        const parts = rel.split('/');
        if (parts.length >= 3) {
          const seg0 = parts[0];
          const seg1 = parts[1];
          let set = subdirsBySeg0.get(seg0);
          if (!set) {
            set = new Set();
            subdirsBySeg0.set(seg0, set);
          }
          set.add(seg1);
        }
      }

      const fileToSubsystem = new Map();
      for (let i = 0; i < rawNodes.length; i++) {
        const rawId = String(rawNodes[i].id || '');
        const rel = resolveRelPath(rawNodes[i]);
        const parts = rel.split('/');
        let key = 'root';
        if (parts.length === 2) {
          key = parts[0];
        } else if (parts.length >= 3) {
          const seg0 = parts[0];
          const subSet = subdirsBySeg0.get(seg0);
          key = (subSet && subSet.size >= 1 && subSet.size <= 5) ? (seg0 + '/' + parts[1]) : seg0;
        }
        fileToSubsystem.set(rawId, key);
      }
      return fileToSubsystem;
    }

    function pgBuildMacroGraph(rawData) {
      const rawNodes = Array.isArray(rawData?.nodes) ? rawData.nodes : [];
      const rawEdges = Array.isArray(rawData?.edges) ? rawData.edges : [];
      const fileToSubsystem = pgBuildSubsystemMap(rawNodes);

      const folderAcc = new Map();
      for (let i = 0; i < rawNodes.length; i++) {
        const n = rawNodes[i];
        const fKey = fileToSubsystem.get(n.id) || 'root';
        let acc = folderAcc.get(fKey);
        if (!acc) {
          acc = {
            id: 'folder:' + fKey,
            isFolder: true,
            folderKey: fKey,
            label: fKey,
            dir: fKey,
            ext: '',
            lines: 0,
            symbolsCount: 0,
            filesCount: 0,
            godCount: 0,
            fragileCount: 0,
            reliabilitySum: 0,
            internalEdges: 0,
            clusterId: fKey,
            clusterLabel: fKey,
            inDeg: 0,
            outDeg: 0,
            inFiles: new Set(),
            outFiles: new Set(),
            fileIds: [],
            topHubFile: '',
            topHubScore: -1,
            isGod: false,
            isTest: false,
            isFragile: false,
            reliabilityPercent: 100,
            hop: -1
          };
          folderAcc.set(fKey, acc);
        }
        acc.filesCount += 1;
        acc.lines += Number(n.lines || 0);
        acc.symbolsCount += Number(n.symbolsCount || 0);
        acc.reliabilitySum += Number(n.reliabilityPercent ?? 100);
        if (n.isGod) acc.godCount += 1;
        if (n.isFragile) acc.fragileCount += 1;
        acc.fileIds.push(n.id);
        const hubScore = Number(n.inDeg || 0) * 3 + Number(n.outDeg || 0) + (n.isGod ? 20 : 0);
        if (hubScore > acc.topHubScore) {
          acc.topHubScore = hubScore;
          acc.topHubFile = n.id;
        }
      }

      const edgeMap = new Map();
      for (let i = 0; i < rawEdges.length; i++) {
        const e = rawEdges[i];
        const sKey = fileToSubsystem.get(e.source);
        const tKey = fileToSubsystem.get(e.target);
        if (!sKey || !tKey) continue;
        if (sKey === tKey) {
          const sameAcc = folderAcc.get(sKey);
          if (sameAcc) sameAcc.internalEdges += 1;
          continue;
        }
        const sFolderId = 'folder:' + sKey;
        const tFolderId = 'folder:' + tKey;
        const sAcc = folderAcc.get(sKey);
        const tAcc = folderAcc.get(tKey);
        if (sAcc) sAcc.outFiles.add(tKey);
        if (tAcc) tAcc.inFiles.add(sKey);
        const pairKey = sFolderId + '->' + tFolderId;
        let rec = edgeMap.get(pairKey);
        if (!rec) {
          rec = { source: sFolderId, target: tFolderId, kind: e.kind === 'doc' ? 'doc' : 'import', weight: 0 };
          edgeMap.set(pairKey, rec);
        }
        rec.weight += 1;
        if (e.kind !== 'doc') rec.kind = 'import';
      }

      const macroNodes = [];
      const clusters = [];
      for (const acc of folderAcc.values()) {
        acc.inDeg = acc.inFiles.size;
        acc.outDeg = acc.outFiles.size;
        acc.isGod = acc.godCount > 0 || acc.inDeg >= 4;
        acc.isFragile = acc.fragileCount > 0;
        acc.reliabilityPercent = acc.filesCount > 0 ? Math.round(acc.reliabilitySum / acc.filesCount) : 100;
        delete acc.inFiles;
        delete acc.outFiles;
        delete acc.reliabilitySum;
        delete acc.topHubScore;
        macroNodes.push(acc);
        clusters.push({
          id: acc.folderKey,
          label: acc.folderKey,
          size: acc.filesCount,
          shownSize: acc.filesCount,
          hubFile: acc.topHubFile
        });
      }
      clusters.sort(function (a, b) {
        return b.size - a.size || a.label.localeCompare(b.label);
      });

      return {
        ...rawData,
        isMacro: true,
        shownNodes: macroNodes.length,
        shownEdges: edgeMap.size,
        clusters,
        nodes: macroNodes,
        edges: Array.from(edgeMap.values())
      };
    }

    function pgComputeLayeredLayout(simNodes, simEdges, isMacro, isSymbolsView) {
      const len = simNodes.length;
      if (len === 0) {
        pgState.layeredColumns = [];
        return;
      }
      const isSymbols = typeof isSymbolsView === 'boolean'
        ? isSymbolsView
        : simNodes.some(function (n) { return Boolean(n && n.isSymbol); });

      const adjOut = new Map();
      const adjIn = new Map();
      const adjOutW = new Map();
      const adjInW = new Map();
      const inDegCount = new Map();
      for (let i = 0; i < len; i++) {
        const id = simNodes[i].id;
        adjOut.set(id, []);
        adjIn.set(id, []);
        adjOutW.set(id, []);
        adjInW.set(id, []);
        inDegCount.set(id, 0);
      }
      for (let i = 0; i < simEdges.length; i++) {
        const e = simEdges[i];
        const sId = e.source.id;
        const tId = e.target.id;
        if (sId === tId) continue;
        const ew = Math.max(1, Number(e.weight || 1));
        adjOut.get(sId).push(tId);
        adjIn.get(tId).push(sId);
        adjOutW.get(sId).push({ id: tId, w: ew });
        adjInW.get(tId).push({ id: sId, w: ew });
        inDegCount.set(tId, (inDegCount.get(tId) || 0) + 1);
      }

      // Cycle-safe topological ranking: entries on the left (tier 0), core hubs on the right
      const rank = new Map();
      const queue = [];
      for (let i = 0; i < len; i++) {
        const n = simNodes[i];
        rank.set(n.id, 0);
        if ((inDegCount.get(n.id) || 0) === 0) {
          queue.push(n.id);
        }
      }

      let head = 0;
      const visitedKahn = new Set();
      while (head < queue.length) {
        const u = queue[head++];
        visitedKahn.add(u);
        const uRank = rank.get(u) || 0;
        const outs = adjOut.get(u) || [];
        for (let i = 0; i < outs.length; i++) {
          const v = outs[i];
          if ((rank.get(v) || 0) <= uRank) {
            rank.set(v, Math.min(6, uRank + 1));
          }
          const rem = (inDegCount.get(v) || 0) - 1;
          inDegCount.set(v, rem);
          if (rem === 0) queue.push(v);
        }
      }

      // Relax remaining nodes involved in cycles (capped iterations)
      if (visitedKahn.size < len) {
        for (let iter = 0; iter < 12; iter++) {
          let changed = false;
          for (let i = 0; i < simEdges.length; i++) {
            const sId = simEdges[i].source.id;
            const tId = simEdges[i].target.id;
            if (sId === tId) continue;
            const sr = rank.get(sId) || 0;
            const tr = rank.get(tId) || 0;
            if (tr <= sr && sr < 6) {
              rank.set(tId, sr + 1);
              changed = true;
            }
          }
          if (!changed) break;
        }
      }

      // Push pure dependency sinks toward the rightmost foundation layer
      let maxTier = 0;
      for (const r of rank.values()) {
        if (r > maxTier) maxTier = r;
      }
      if (maxTier > 0) {
        for (let i = 0; i < len; i++) {
          const n = simNodes[i];
          if ((adjOut.get(n.id) || []).length === 0 && (adjIn.get(n.id) || []).length > 0) {
            rank.set(n.id, maxTier);
          }
        }
      }

      const tiers = new Map();
      for (let i = 0; i < len; i++) {
        const n = simNodes[i];
        const t = rank.get(n.id) || 0;
        n._tier = t;
        let arr = tiers.get(t);
        if (!arr) {
          arr = [];
          tiers.set(t, arr);
        }
        arr.push(n);
      }

      const tierKeys = Array.from(tiers.keys()).sort(function (a, b) { return a - b; });
      const colCount = tierKeys.length;

      // Initial deterministic order inside each column
      for (let k = 0; k < colCount; k++) {
        const colNodes = tiers.get(tierKeys[k]);
        colNodes.sort(function (a, b) {
          return String(a.subsystemKey || a.clusterId || '').localeCompare(String(b.subsystemKey || b.clusterId || '')) ||
            (Number(b.inDeg || 0) - Number(a.inDeg || 0)) ||
            a.id.localeCompare(b.id);
        });
        for (let r = 0; r < colNodes.length; r++) colNodes[r]._rowIdx = r;
      }

      // 5-pass weighted Sugiyama barycenter sweep + adjacent transpose to minimize edge crossings
      for (let pass = 0; pass < 5; pass++) {
        for (let k = 1; k < colCount; k++) {
          const colNodes = tiers.get(tierKeys[k]);
          for (let r = 0; r < colNodes.length; r++) {
            const ins = adjInW.get(colNodes[r].id) || [];
            if (ins.length === 0) {
              colNodes[r]._bary = r;
              continue;
            }
            let sum = 0;
            let wSum = 0;
            for (let j = 0; j < ins.length; j++) {
              const item = ins[j];
              const pNode = pgState.nodeById.get(item.id);
              if (pNode && pNode._tier < colNodes[r]._tier) {
                sum += (pNode._rowIdx || 0) * item.w;
                wSum += item.w;
              }
            }
            colNodes[r]._bary = wSum > 0 ? (sum / wSum) : r;
          }
          colNodes.sort(function (a, b) {
            return (a._bary - b._bary) ||
              String(a.subsystemKey || a.clusterId || '').localeCompare(String(b.subsystemKey || b.clusterId || '')) ||
              a.id.localeCompare(b.id);
          });
          for (let r = 0; r < colNodes.length; r++) colNodes[r]._rowIdx = r;
        }
        for (let k = colCount - 2; k >= 0; k--) {
          const colNodes = tiers.get(tierKeys[k]);
          for (let r = 0; r < colNodes.length; r++) {
            const outs = adjOutW.get(colNodes[r].id) || [];
            if (outs.length === 0) {
              colNodes[r]._bary = r;
              continue;
            }
            let sum = 0;
            let wSum = 0;
            for (let j = 0; j < outs.length; j++) {
              const item = outs[j];
              const cNode = pgState.nodeById.get(item.id);
              if (cNode && cNode._tier > colNodes[r]._tier) {
                sum += (cNode._rowIdx || 0) * item.w;
                wSum += item.w;
              }
            }
            colNodes[r]._bary = wSum > 0 ? (sum / wSum) : r;
          }
          colNodes.sort(function (a, b) {
            return (a._bary - b._bary) ||
              String(a.subsystemKey || a.clusterId || '').localeCompare(String(b.subsystemKey || b.clusterId || '')) ||
              a.id.localeCompare(b.id);
          });
          for (let r = 0; r < colNodes.length; r++) colNodes[r]._rowIdx = r;
        }
      }

      // Lightweight adjacent-pair transpose pass per column to eliminate local X-crossings
      function pgPairCrossings(aNode, bNode) {
        const aRow = aNode._rowIdx || 0;
        const bRow = bNode._rowIdx || 0;
        const aIns = adjInW.get(aNode.id) || [];
        const bIns = adjInW.get(bNode.id) || [];
        const aOuts = adjOutW.get(aNode.id) || [];
        const bOuts = adjOutW.get(bNode.id) || [];
        let cur = 0;
        let swapped = 0;
        for (let i = 0; i < aIns.length; i++) {
          const pa = pgState.nodeById.get(aIns[i].id);
          if (!pa || pa._tier >= aNode._tier) continue;
          for (let j = 0; j < bIns.length; j++) {
            const pb = pgState.nodeById.get(bIns[j].id);
            if (!pb || pb._tier >= bNode._tier) continue;
            const prDiff = (pa._rowIdx || 0) - (pb._rowIdx || 0);
            if ((prDiff < 0 && aRow > bRow) || (prDiff > 0 && aRow < bRow)) cur += 1;
            else if ((prDiff < 0 && bRow > aRow) || (prDiff > 0 && bRow < aRow)) swapped += 1;
          }
        }
        for (let i = 0; i < aOuts.length; i++) {
          const ca = pgState.nodeById.get(aOuts[i].id);
          if (!ca || ca._tier <= aNode._tier) continue;
          for (let j = 0; j < bOuts.length; j++) {
            const cb = pgState.nodeById.get(bOuts[j].id);
            if (!cb || cb._tier <= bNode._tier) continue;
            const crDiff = (ca._rowIdx || 0) - (cb._rowIdx || 0);
            if ((crDiff < 0 && aRow > bRow) || (crDiff > 0 && aRow < bRow)) cur += 1;
            else if ((crDiff < 0 && bRow > aRow) || (crDiff > 0 && bRow < aRow)) swapped += 1;
          }
        }
        return cur - swapped;
      }

      for (let k = 0; k < colCount; k++) {
        const colNodes = tiers.get(tierKeys[k]);
        if (colNodes.length < 2 || colNodes.length > 60) continue;
        for (let iter = 0; iter < 3; iter++) {
          let swappedAny = false;
          for (let r = 0; r < colNodes.length - 1; r++) {
            if (pgPairCrossings(colNodes[r], colNodes[r + 1]) > 0) {
              const tmp = colNodes[r];
              colNodes[r] = colNodes[r + 1];
              colNodes[r + 1] = tmp;
              colNodes[r]._rowIdx = r;
              colNodes[r + 1]._rowIdx = r + 1;
              swappedAny = true;
            }
          }
          if (!swappedAny) break;
        }
      }

      let maxColNodes = 1;
      for (let k = 0; k < colCount; k++) {
        const cnt = tiers.get(tierKeys[k]).length;
        if (cnt > maxColNodes) maxColNodes = cnt;
      }
      const stageW = Math.max(480, pgState.width || 900);
      const stageH = Math.max(360, pgState.height || 640);
      const colGap = isMacro
        ? 235
        : (colCount >= 6 ? 168 : (colCount >= 4 ? 186 : 205));
      const targetHeightSpan = Math.max(stageH * 0.86, (colCount * colGap) * (stageH / Math.max(420, stageW)) * 0.88);
      const rowGap = isMacro
        ? Math.max(78, Math.min(112, Math.round(targetHeightSpan / Math.max(2, maxColNodes))))
        : Math.max(26, Math.min(48, Math.round(targetHeightSpan / Math.max(2, maxColNodes))));
      const startX = -((colCount - 1) * colGap) * 0.5;
      const columns = [];

      for (let k = 0; k < colCount; k++) {
        const tierId = tierKeys[k];
        const colNodes = tiers.get(tierId);
        const colX = startX + k * colGap;
        const startY = -((colNodes.length - 1) * rowGap) * 0.5;
        let minY = Infinity;
        let maxY = -Infinity;
        for (let r = 0; r < colNodes.length; r++) {
          const ny = startY + r * rowGap;
          colNodes[r].x = colX;
          colNodes[r].y = ny;
          colNodes[r]._origX = colX;
          colNodes[r]._origY = ny;
          colNodes[r]._detachedFromLayer = false;
          colNodes[r].vx = 0;
          colNodes[r].vy = 0;
          if (ny < minY) minY = ny;
          if (ny > maxY) maxY = ny;
        }
        if (!Number.isFinite(minY)) minY = 0;
        if (!Number.isFinite(maxY)) maxY = 0;

        let role = 'mid';
        let labelRu = 'Слой ' + (k + 1);
        let labelEn = 'Layer ' + (k + 1);
        let shortRu = 'Слой ' + (k + 1);
        let shortEn = 'Layer ' + (k + 1);

        if (colCount === 1) {
          role = 'single';
          labelRu = isSymbols ? 'Символы' : 'Модули';
          labelEn = isSymbols ? 'Symbols' : 'Modules';
          shortRu = labelRu;
          shortEn = labelEn;
        } else if (k === 0) {
          role = 'entry';
          labelRu = isSymbols ? 'Точки входа' : 'Входы / UI';
          labelEn = isSymbols ? 'Entry Points' : 'Entries / UI';
          shortRu = 'Входы';
          shortEn = isSymbols ? 'Entry' : 'Entries';
        } else if (k === colCount - 1) {
          role = 'core';
          labelRu = isSymbols ? 'База / Утилиты' : 'Ядро / Хабы';
          labelEn = isSymbols ? 'Core / Utils' : 'Core / Hubs';
          shortRu = isSymbols ? 'База' : 'Ядро';
          shortEn = 'Core';
        } else if (isSymbols) {
          labelRu = 'Логика · Слой ' + (k + 1);
          labelEn = 'Logic · Layer ' + (k + 1);
        }

        columns.push({
          tier: tierId,
          index: k,
          role,
          x: colX,
          origX: colX,
          colGap,
          minY,
          maxY,
          count: colNodes.length,
          labelRu,
          labelEn,
          shortRu,
          shortEn
        });
      }
      pgState.layeredColumns = columns;

      // Compute long-span bypass arcs for edges skipping intermediate tiers
      let longArcIdx = 0;
      for (let i = 0; i < simEdges.length; i++) {
        const e = simEdges[i];
        const sTier = e.source._tier || 0;
        const tTier = e.target._tier || 0;
        const span = Math.abs(tTier - sTier);
        e._span = span;
        if (span >= 2) {
          const avgY = (e.source.y + e.target.y) * 0.5;
          const dirSign = avgY < 0 ? -1 : 1;
          const mag = (isMacro ? 54 : 38) + (span - 2) * 18 + (longArcIdx % 4) * 7;
          e._bypassArc = dirSign * Math.min(140, mag);
          longArcIdx += 1;
        } else {
          e._bypassArc = 0;
        }
      }
    }

    function pgComputeConvexHull(points) {
      if (!points || points.length < 3) return points || [];
      const pts = points.slice().sort(function (a, b) {
        return a.x - b.x || a.y - b.y;
      });
      const cross = function (o, a, b) {
        return (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);
      };
      const lower = [];
      for (let i = 0; i < pts.length; i++) {
        while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], pts[i]) <= 0) {
          lower.pop();
        }
        lower.push(pts[i]);
      }
      const upper = [];
      for (let i = pts.length - 1; i >= 0; i--) {
        while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], pts[i]) <= 0) {
          upper.pop();
        }
        upper.push(pts[i]);
      }
      lower.pop();
      upper.pop();
      return lower.concat(upper);
    }

    function pgComputeCycleRingLayout(simNodes, chain) {
      pgState.layeredColumns = [];
      pgState.activeLayerTier = null;
      pgState.hoveredLayerTier = null;
      pgState.layerHeaderRects = [];
      if (!Array.isArray(simNodes) || simNodes.length === 0) return;

      const orderMap = new Map();
      const rawChain = Array.isArray(chain) ? chain : [];
      let stepIdx = 0;
      for (let i = 0; i < rawChain.length; i++) {
        const fid = rawChain[i];
        if (fid && !orderMap.has(fid)) {
          orderMap.set(fid, stepIdx++);
        }
      }
      const ordered = simNodes.slice().sort(function (a, b) {
        const ia = orderMap.has(a.id) ? orderMap.get(a.id) : 9999;
        const ib = orderMap.has(b.id) ? orderMap.get(b.id) : 9999;
        return ia - ib || String(a.id || '').localeCompare(String(b.id || ''));
      });
      const count = ordered.length;
      if (count === 1) {
        const n0 = ordered[0];
        n0.x = 0; n0.y = 0; n0._origX = 0; n0._origY = 0;
        n0.anchorX = 0; n0.anchorY = 0; n0.vx = 0; n0.vy = 0;
        return;
      }
      if (count === 2) {
        const sep = 128;
        ordered[0].x = -sep; ordered[0].y = 0; ordered[0]._origX = -sep; ordered[0]._origY = 0;
        ordered[0].anchorX = -sep; ordered[0].anchorY = 0; ordered[0].vx = 0; ordered[0].vy = 0;
        ordered[1].x = sep; ordered[1].y = 0; ordered[1]._origX = sep; ordered[1]._origY = 0;
        ordered[1].anchorX = sep; ordered[1].anchorY = 0; ordered[1].vx = 0; ordered[1].vy = 0;
        return;
      }
      const ringRadius = Math.max(125, Math.min(340, Math.round(92 + count * 28)));
      for (let i = 0; i < count; i++) {
        const ang = -Math.PI * 0.5 + (i / count) * Math.PI * 2;
        const nx = Math.round(Math.cos(ang) * ringRadius);
        const ny = Math.round(Math.sin(ang) * ringRadius);
        const n = ordered[i];
        n.x = nx;
        n.y = ny;
        n._origX = nx;
        n._origY = ny;
        n.anchorX = nx;
        n.anchorY = ny;
        n.vx = 0;
        n.vy = 0;
      }
    }

    function pgBuildViewDataFromRaw(rawData) {
      if (rawData && rawData.isSymbolsView) {
        const symNodes = Array.isArray(rawData.nodes) ? rawData.nodes.map(function (n) {
          return { ...n, subsystemKey: n.clusterId || (n.isExternal ? 'external' : 'internal') };
        }) : [];
        return {
          ...rawData,
          isMacro: false,
          isSymbolsView: true,
          nodes: symNodes,
          edges: Array.isArray(rawData.edges) ? rawData.edges : []
        };
      }
      const baseNodes = Array.isArray(rawData?.nodes) ? rawData.nodes : [];
      const baseEdges = Array.isArray(rawData?.edges) ? rawData.edges : [];
      const fileToSubsystem = pgBuildSubsystemMap(baseNodes);

      const activeChain = (
        pgState.lens === 'cycles' &&
        pgState.cycleIsolateActive &&
        pgState.activeCycleIdx >= 0 &&
        Array.isArray(pgState.cycles) &&
        Array.isArray(pgState.cycles[pgState.activeCycleIdx]) &&
        pgState.cycles[pgState.activeCycleIdx].length >= 2
      ) ? pgState.cycles[pgState.activeCycleIdx] : null;

      if (activeChain) {
        const keepIds = new Set(activeChain);
        const cycleNodes = [];
        const subMap = new Map();
        for (let i = 0; i < baseNodes.length; i++) {
          const n = baseNodes[i];
          if (!keepIds.has(n.id)) continue;
          const sub = fileToSubsystem.get(n.id) || 'root';
          cycleNodes.push({ ...n, subsystemKey: sub, clusterId: sub, clusterLabel: sub });
          if (!subMap.has(sub)) subMap.set(sub, { id: sub, label: sub, size: 0, shownSize: 0 });
          subMap.get(sub).size += 1;
          subMap.get(sub).shownSize += 1;
        }
        if (cycleNodes.length > 0) {
          const cycleEdges = baseEdges.filter(function (e) {
            return keepIds.has(e.source) && keepIds.has(e.target);
          });
          return {
            ...rawData,
            isMacro: false,
            isCycleIsolated: true,
            activeCycleIdx: pgState.activeCycleIdx,
            shownNodes: cycleNodes.length,
            shownEdges: cycleEdges.length,
            clusters: Array.from(subMap.values()).sort(function (a, b) { return b.size - a.size; }),
            nodes: cycleNodes,
            edges: cycleEdges
          };
        }
      }

      if (pgState.viewLevel === 'folders' && pgState.mode === 'global' && !pgState.drillFolder) {
        return pgBuildMacroGraph(rawData);
      }

      if (pgState.drillFolder) {
        const inFolder = new Set();
        for (let i = 0; i < baseNodes.length; i++) {
          const sub = fileToSubsystem.get(baseNodes[i].id) || 'root';
          if (sub === pgState.drillFolder) inFolder.add(baseNodes[i].id);
        }
        const keepIds = new Set(inFolder);
        for (let i = 0; i < baseEdges.length; i++) {
          const e = baseEdges[i];
          if (inFolder.has(e.source)) keepIds.add(e.target);
          if (inFolder.has(e.target)) keepIds.add(e.source);
        }
        const filteredNodes = [];
        const subMap = new Map();
        for (let i = 0; i < baseNodes.length; i++) {
          const n = baseNodes[i];
          if (!keepIds.has(n.id)) continue;
          const sub = fileToSubsystem.get(n.id) || 'root';
          filteredNodes.push({ ...n, subsystemKey: sub, clusterId: sub, clusterLabel: sub });
          if (!subMap.has(sub)) subMap.set(sub, { id: sub, label: sub, size: 0, shownSize: 0 });
          subMap.get(sub).size += 1;
          subMap.get(sub).shownSize += 1;
        }
        const filteredEdges = baseEdges.filter(function (e) {
          return keepIds.has(e.source) && keepIds.has(e.target);
        });
        return {
          ...rawData,
          isMacro: false,
          drillFolder: pgState.drillFolder,
          shownNodes: filteredNodes.length,
          shownEdges: filteredEdges.length,
          clusters: Array.from(subMap.values()).sort(function (a, b) { return b.size - a.size; }),
          nodes: filteredNodes,
          edges: filteredEdges
        };
      }

      const enrichedNodes = [];
      const subClusters = new Map();
      for (let i = 0; i < baseNodes.length; i++) {
        const n = baseNodes[i];
        const sub = fileToSubsystem.get(n.id) || 'root';
        enrichedNodes.push({ ...n, subsystemKey: sub, clusterId: sub, clusterLabel: sub });
        if (!subClusters.has(sub)) subClusters.set(sub, { id: sub, label: sub, size: 0, shownSize: 0 });
        subClusters.get(sub).size += 1;
        subClusters.get(sub).shownSize += 1;
      }
      return {
        ...rawData,
        isMacro: false,
        clusters: Array.from(subClusters.values()).sort(function (a, b) { return b.size - a.size; }),
        nodes: enrichedNodes,
        edges: baseEdges
      };
    }

    function pgPackClusterAnchors(clusters, rawNodes, rawEdges, isMacro) {
      const clusterCenter = new Map();
      if (!Array.isArray(clusters) || clusters.length === 0) return clusterCenter;
      const cCount = clusters.length;

      const nodeGroupMap = new Map();
      const groupCounts = new Map();
      for (let i = 0; i < rawNodes.length; i++) {
        const rn = rawNodes[i];
        const gid = rn.subsystemKey || rn.clusterId || 'root';
        nodeGroupMap.set(rn.id, gid);
        groupCounts.set(gid, (groupCounts.get(gid) || 0) + 1);
      }

      if (cCount === 1) {
        const only = clusters[0];
        const cnt = groupCounts.get(only.id) || Number(only.shownSize || only.size || 1);
        const radius = isMacro ? 52 : Math.max(54, Math.min(275, Math.round(32 + Math.sqrt(Math.max(1, cnt)) * 23)));
        clusterCenter.set(only.id, { x: 0, y: 0, radius, count: cnt });
        pgGetClusterColor(only.id);
        return clusterCenter;
      }

      const pairWeights = new Map();
      for (let i = 0; i < rawEdges.length; i++) {
        const re = rawEdges[i];
        const gA = nodeGroupMap.get(re.source);
        const gB = nodeGroupMap.get(re.target);
        if (!gA || !gB || gA === gB) continue;
        const key = gA < gB ? (gA + '\0' + gB) : (gB + '\0' + gA);
        pairWeights.set(key, (pairWeights.get(key) || 0) + Math.max(1, Number(re.weight || 1)));
      }

      const gap = isMacro ? 58 : (cCount > 24 ? 68 : 88);
      const items = [];
      for (let i = 0; i < cCount; i++) {
        const c = clusters[i];
        const cnt = groupCounts.get(c.id) || Number(c.shownSize || c.size || 1);
        const radius = isMacro
          ? 52
          : Math.max(46, Math.min(275, Math.round(32 + Math.sqrt(Math.max(1, cnt)) * 23)));
        pgGetClusterColor(c.id);
        items.push({ id: c.id, count: cnt, radius, x: 0, y: 0 });
      }

      // Deterministic hub-first ordering so largest subsystem anchors near center
      items.sort(function (a, b) {
        return (b.count - a.count) || String(a.id).localeCompare(String(b.id));
      });

      const goldenAngle = 2.399963229728653;
      const r0 = items[0].radius;
      for (let i = 1; i < items.length; i++) {
        const ang = i * goldenAngle;
        const ringDist = r0 + items[i].radius + gap + Math.sqrt(i) * (isMacro ? 34 : 52);
        items[i].x = Math.cos(ang) * ringDist;
        items[i].y = Math.sin(ang) * ringDist;
      }

      // Fast circle-packing relaxation with connectivity attraction + strict non-overlap corridors
      const totalIters = 44;
      const relaxCutoff = 34;
      for (let iter = 0; iter < totalIters; iter++) {
        const allowAttract = iter < relaxCutoff;
        for (let i = 0; i < items.length; i++) {
          const a = items[i];
          for (let j = i + 1; j < items.length; j++) {
            const b = items[j];
            let dx = b.x - a.x;
            let dy = b.y - a.y;
            let dist = Math.sqrt(dx * dx + dy * dy);
            if (dist < 0.01) {
              const ang = (i + 1) * 1.7 + (j + 1) * 0.9;
              dx = Math.cos(ang);
              dy = Math.sin(ang);
              dist = 1;
            }
            const minDist = a.radius + b.radius + gap;
            if (dist < minDist) {
              const push = (minDist - dist) * 0.56;
              const nx = dx / dist;
              const ny = dy / dist;
              const wA = i === 0 ? 0.25 : 0.5;
              const wB = 1 - wA;
              a.x -= nx * push * wA;
              a.y -= ny * push * wA;
              b.x += nx * push * wB;
              b.y += ny * push * wB;
            } else if (allowAttract) {
              const pKey = a.id < b.id ? (a.id + '\0' + b.id) : (b.id + '\0' + a.id);
              const edgeW = pairWeights.get(pKey) || 0;
              if (edgeW > 0) {
                const pull = Math.min(20, (dist - minDist) * Math.min(0.065, 0.014 + Math.log1p(edgeW) * 0.012));
                const nx = dx / dist;
                const ny = dy / dist;
                const wA = i === 0 ? 0.2 : 0.5;
                const wB = 1 - wA;
                a.x += nx * pull * wA;
                a.y += ny * pull * wA;
                b.x -= nx * pull * wB;
                b.y -= ny * pull * wB;
              }
            }
          }
          if (allowAttract && i > 0) {
            a.x *= 0.988;
            a.y *= 0.988;
          }
        }
      }

      let minX = Infinity, maxX = -Infinity, minY = Infinity, maxY = -Infinity;
      for (let i = 0; i < items.length; i++) {
        const it = items[i];
        if (it.x - it.radius < minX) minX = it.x - it.radius;
        if (it.x + it.radius > maxX) maxX = it.x + it.radius;
        if (it.y - it.radius < minY) minY = it.y - it.radius;
        if (it.y + it.radius > maxY) maxY = it.y + it.radius;
      }
      const midX = (minX + maxX) * 0.5;
      const midY = (minY + maxY) * 0.5;
      for (let i = 0; i < items.length; i++) {
        const it = items[i];
        clusterCenter.set(it.id, {
          x: it.x - midX,
          y: it.y - midY,
          radius: it.radius,
          count: it.count
        });
      }
      return clusterCenter;
    }

    function pgHydrateSimulation(rawOrViewData) {
      const data = pgBuildViewDataFromRaw(rawOrViewData);
      pgState.graphData = data;
      pgState.clusterColors.clear();
      pgState.layeredColumns = [];
      const rawNodes = Array.isArray(data?.nodes) ? data.nodes : [];
      const rawEdges = Array.isArray(data?.edges) ? data.edges : [];
      const clusters = Array.isArray(data?.clusters) ? data.clusters : [];

      const isMultiClusterCloud = Boolean(!data?.isMacro && !data?.isSymbolsView && pgState.mode !== 'local' && clusters.length > 1);
      const clusterCenter = pgPackClusterAnchors(clusters, rawNodes, rawEdges, Boolean(data?.isMacro));

      // Disambiguate duplicate file basenames (e.g. routes/index.js vs service/index.js)
      const basenameCounts = new Map();
      for (let i = 0; i < rawNodes.length; i++) {
        const rn = rawNodes[i];
        if (rn.isFolder || rn.isSymbol) continue;
        const lbl = String(rn.label || '');
        if (lbl) basenameCounts.set(lbl, (basenameCounts.get(lbl) || 0) + 1);
      }

      const simNodes = [];
      const nodeById = new Map();
      for (let i = 0; i < rawNodes.length; i++) {
        const rn = rawNodes[i];
        const gid = rn.subsystemKey || rn.clusterId || 'root';
        const cc = clusterCenter.get(gid) || clusterCenter.get(rn.clusterId) || { x: 0, y: 0, radius: 96 };
        const angle = pgHashUnit(rn.id + '#a') * Math.PI * 2;
        const islandSpan = Math.max(22, ((cc.radius || 96) - 18) * (rn.isGod ? 0.36 : 0.78));
        const dist = rn.hop === 0
          ? 0
          : (rn.hop > 0
              ? rn.hop * 110
              : (isMultiClusterCloud
                  ? Math.sqrt(pgHashUnit(rn.id + '#d')) * islandSpan
                  : (30 + pgHashUnit(rn.id + '#d') * 110)));
        const radius = rn.isFolder
          ? Math.max(12, Math.min(20, 12 + Math.sqrt(Number(rn.filesCount || 1)) * 1.4))
          : Math.max(3.0, Math.min(9.0, 3.0 + Math.sqrt(Number(rn.inDeg || 0)) * 1.1 + (rn.isGod ? 1.4 : 0)));
        let displayLabel = String(rn.label || '');
        if (!rn.isFolder && !rn.isSymbol && displayLabel && (basenameCounts.get(displayLabel) || 0) > 1) {
          const idParts = String(rn.id || '').replace(/\\/g, '/').split('/').filter(Boolean);
          if (idParts.length >= 2) {
            displayLabel = idParts[idParts.length - 2] + '/' + displayLabel;
          }
        }
        const node = {
          ...rn,
          _displayLabel: displayLabel,
          radius,
          x: rn.hop === 0 ? 0 : (cc.x + Math.cos(angle) * dist),
          y: rn.hop === 0 ? 0 : (cc.y + Math.sin(angle) * dist),
          vx: 0,
          vy: 0,
          anchorX: cc.x,
          anchorY: cc.y,
          anchorR: cc.radius || 96,
          fx: null,
          fy: null
        };
        simNodes.push(node);
        nodeById.set(node.id, node);
      }

      const simEdges = [];
      const inNeighbors = new Map();
      const outNeighbors = new Map();
      const edgePairSet = new Set();
      for (let i = 0; i < rawEdges.length; i++) {
        const re = rawEdges[i];
        if (re?.source && re?.target && re.source !== re.target) {
          edgePairSet.add(re.source + '->' + re.target);
        }
      }
      for (let i = 0; i < rawEdges.length; i++) {
        const re = rawEdges[i];
        const sNode = nodeById.get(re.source);
        const tNode = nodeById.get(re.target);
        if (!sNode || !tNode) continue;
        const kind = re.kind === 'doc' ? 'doc' : 'import';
        const weight = Math.max(1, Number(re.weight || 1));
        const isBidir = edgePairSet.has(tNode.id + '->' + sNode.id);
        const phase = pgHashUnit(sNode.id + '->' + tNode.id);
        simEdges.push({ source: sNode, target: tNode, kind, weight, _isBidir: isBidir, _phase: phase });
        if (!outNeighbors.has(sNode.id)) outNeighbors.set(sNode.id, []);
        outNeighbors.get(sNode.id).push({ id: tNode.id, kind, weight });
        if (!inNeighbors.has(tNode.id)) inNeighbors.set(tNode.id, []);
        inNeighbors.get(tNode.id).push({ id: sNode.id, kind, weight });
      }

      pgState.nodes = simNodes;
      pgState.nodeById = nodeById;
      pgState.edges = simEdges;
      const emptyEl = document.getElementById('pgEmptyState');
      if (emptyEl && simNodes.length > 0) {
        emptyEl.style.display = 'none';
      }
      pgState.inNeighbors = inNeighbors;
      pgState.outNeighbors = outNeighbors;
      pgState.hoveredNodeId = '';
      if (pgState.dragNode) {
        pgState.dragNode.fx = null;
        pgState.dragNode.fy = null;
      }
      pgState.dragMode = '';
      pgState.dragNode = null;
      pgState.dragLayerTier = null;
      pgState.dragLayerOrigin = null;
      pgState.dragOriginPos = null;
      pgState.undoStack = [];
      pgState.redoStack = [];

      if (pgState.activeClusterId && !clusters.some(function (c) { return c.id === pgState.activeClusterId; })) {
        pgState.activeClusterId = '';
      }

      if (data?.focus && nodeById.has(data.focus)) {
        pgState.selectedNodeId = data.focus;
      } else if (pgState.selectedNodeId && nodeById.has(pgState.selectedNodeId)) {
        // Keep current selection when still in graph
      } else if (simNodes.length > 0) {
        const godFirst = simNodes.find(function (n) { return n.isGod; }) || simNodes[0];
        pgState.selectedNodeId = godFirst.id;
      } else {
        pgState.selectedNodeId = '';
      }

      if (data && data.isCycleIsolated) {
        const isoChain = Array.isArray(pgState.cycles) ? pgState.cycles[pgState.activeCycleIdx] : [];
        pgComputeCycleRingLayout(simNodes, isoChain);
        pgState.alpha = 0;
        pgStopLoop();
      } else if (pgState.layoutMode === 'layered') {
        pgComputeLayeredLayout(simNodes, simEdges, Boolean(data?.isMacro), Boolean(data?.isSymbolsView));
        if (pgState.activeLayerTier !== null && !pgState.layeredColumns.some(function (c) { return c.tier === pgState.activeLayerTier; })) {
          pgState.activeLayerTier = null;
        }
        pgState.alpha = 0;
        pgStopLoop();
      } else {
        pgState.activeLayerTier = null;
        pgState.hoveredLayerTier = null;
        pgState.layerHeaderRects = [];
        const preSteps = simNodes.length >= 1000
          ? Math.min(80, Math.max(24, Math.round(92 - simNodes.length * 0.012)))
          : Math.min(110, Math.max(45, Math.round(130 - simNodes.length * 0.2)));
        for (let s = 0; s < preSteps; s++) {
          pgStepPhysics(0.085 * (1 - s / (preSteps + 12)));
        }
        pgState.alpha = pgPrefersReducedMotion() ? 0 : 0.32;
      }

      pgState.spatialTree = typeof pgBuildQuadtree === 'function' ? pgBuildQuadtree(simNodes) : null;
      pgFitView();
      if (typeof pgRefreshLensState === 'function') {
        pgRefreshLensState();
      }
      pgRenderToolbarAndStats();
      pgRenderClusterPills();
      pgRenderInspector();
      pgStartLoop(pgState.alpha);
    }

    function pgStepPhysics(alpha) {
      const nodes = pgState.nodes;
      const edges = pgState.edges;
      const len = nodes.length;
      if (len === 0) return;

      const isMultiClusterCloud = Boolean(
        !pgState.graphData?.isMacro &&
        !pgState.graphData?.isSymbolsView &&
        pgState.mode !== 'local' &&
        Array.isArray(pgState.graphData?.clusters) &&
        pgState.graphData.clusters.length > 1
      );
      const repulseK = len > 1000 ? 1200 : (len > 140 ? 1450 : 1750);

      const applyAnchorForce = function (a) {
        if (isMultiClusterCloud) {
          const ax = Number(a.anchorX || 0);
          const ay = Number(a.anchorY || 0);
          const pullCluster = a.hop === 0 ? 0.08 : 0.068;
          a.vx += (ax - a.x) * pullCluster * alpha;
          a.vy += (ay - a.y) * pullCluster * alpha;
          const maxR = Math.max(40, Number(a.anchorR || 110) * 1.04);
          const adx = a.x - ax;
          const ady = a.y - ay;
          const aDist = Math.sqrt(adx * adx + ady * ady);
          if (aDist > maxR && aDist > 0.01) {
            const excess = aDist - maxR;
            a.vx -= (adx / aDist) * excess * 0.14 * alpha;
            a.vy -= (ady / aDist) * excess * 0.14 * alpha;
          }
        } else {
          const pullCenter = a.hop === 0 ? 0.08 : 0.022;
          a.vx += (Number(a.anchorX || 0) * 0.5 - a.x) * pullCenter * alpha;
          a.vy += (Number(a.anchorY || 0) * 0.5 - a.y) * pullCenter * alpha;
        }
      };

      if (len >= 60 && typeof pgBuildQuadtree === 'function' && typeof pgApplyBarnesHutRepulsion === 'function') {
        const tree = pgBuildQuadtree(nodes);
        pgState.spatialTree = tree;
        const theta = len > 1800 ? 0.85 : 0.72;
        for (let i = 0; i < len; i++) {
          const a = nodes[i];
          applyAnchorForce(a);
          pgApplyBarnesHutRepulsion(tree, a, theta, repulseK, alpha);
        }
      } else {
        for (let i = 0; i < len; i++) {
          const a = nodes[i];
          applyAnchorForce(a);
          const gA = a.subsystemKey || a.clusterId || '';

          for (let j = i + 1; j < len; j++) {
            const b = nodes[j];
            let dx = b.x - a.x;
            let dy = b.y - a.y;
            let distSq = dx * dx + dy * dy;
            if (distSq < 1) {
              dx = 0.7;
              dy = 0.7;
              distSq = 1;
            }
            if (distSq > 95000) continue;
            const dist = Math.sqrt(distSq);
            const crossPair = isMultiClusterCloud && gA !== (b.subsystemKey || b.clusterId || '');
            const minSep = (a.radius + b.radius + 22) * (crossPair ? 1.45 : 1);
            const overlapBoost = dist < minSep ? (minSep - dist) * (crossPair ? 0.28 : 0.22) : 0;
            const force = (((repulseK * (crossPair ? 1.35 : 1)) / distSq) * alpha) + overlapBoost * alpha;
            const fx = (dx / dist) * force;
            const fy = (dy / dist) * force;
            a.vx -= fx;
            a.vy -= fy;
            b.vx += fx;
            b.vy += fy;
          }
        }
      }

      for (let e = 0; e < edges.length; e++) {
        const edge = edges[e];
        const a = edge.source;
        const b = edge.target;
        const dx = b.x - a.x;
        const dy = b.y - a.y;
        const dist = Math.sqrt(dx * dx + dy * dy) || 1;
        const gA = a.subsystemKey || a.clusterId || '';
        const gB = b.subsystemKey || b.clusterId || '';
        const isCrossCluster = isMultiClusterCloud && Boolean(gA && gB && gA !== gB);
        let targetDist;
        let strength;
        if (isCrossCluster) {
          const anchorDist = Math.hypot((b.anchorX || 0) - (a.anchorX || 0), (b.anchorY || 0) - (a.anchorY || 0));
          targetDist = Math.max(150, Math.min(440, anchorDist * 0.84));
          strength = edge.kind === 'doc' ? 0.007 : 0.014;
        } else {
          targetDist = edge.kind === 'doc' ? (isMultiClusterCloud ? 115 : 150) : (isMultiClusterCloud ? 60 : 112);
          strength = edge.kind === 'doc' ? 0.042 : 0.095;
        }
        const f = ((dist - targetDist) / dist) * strength * alpha;
        const fx = dx * f;
        const fy = dy * f;
        a.vx += fx;
        a.vy += fy;
        b.vx -= fx;
        b.vy -= fy;
      }

      const damping = 0.82;
      for (let i = 0; i < len; i++) {
        const n = nodes[i];
        if (n.fx !== null && n.fy !== null) {
          n.x = n.fx;
          n.y = n.fy;
          n.vx = 0;
          n.vy = 0;
          continue;
        }
        n.vx *= damping;
        n.vy *= damping;
        const speed = Math.sqrt(n.vx * n.vx + n.vy * n.vy);
        if (speed > 18) {
          n.vx = (n.vx / speed) * 18;
          n.vy = (n.vy / speed) * 18;
        }
        n.x += n.vx;
        n.y += n.vy;
      }
    }

    function pgTickFrame() {
      pgState.rafId = 0;
      if (!pgState.open) return;
      const hasPhysics = pgState.layoutMode !== 'layered' && !(pgState.graphData && pgState.graphData.isCycleIsolated) && (pgState.alpha >= 0.008 || pgState.dragMode === 'node');
      if (hasPhysics) {
        const stepAlpha = pgState.dragMode === 'node' ? Math.max(0.08, pgState.alpha) : pgState.alpha;
        pgStepPhysics(stepAlpha);
        pgState.alpha *= 0.965;
        if (pgState.alpha < 0.008 && pgState.dragMode !== 'node') {
          pgState.alpha = 0;
        }
      }
      pgDrawGraph();
      if (
        (pgState.layoutMode !== 'layered' && (pgState.alpha > 0 || pgState.dragMode === 'node')) ||
        pgHasActivePulses()
      ) {
        pgState.rafId = requestAnimationFrame(pgTickFrame);
      }
    }

    function pgEvalEdgePoint(geom, t) {
      const clamped = t < 0 ? 0 : (t > 1 ? 1 : t);
      if (geom.isCubic) {
        const u = 1 - clamped;
        const u2 = u * u;
        const t2 = clamped * clamped;
        return {
          x: u2 * u * geom.sx + 3 * u2 * clamped * geom.cp1x + 3 * u * t2 * geom.cp2x + t2 * clamped * geom.tx,
          y: u2 * u * geom.sy + 3 * u2 * clamped * geom.cp1y + 3 * u * t2 * geom.cp2y + t2 * clamped * geom.ty
        };
      }
      if (geom.isQuad) {
        const u = 1 - clamped;
        return {
          x: u * u * geom.sx + 2 * u * clamped * geom.cx + clamped * clamped * geom.tx,
          y: u * u * geom.sy + 2 * u * clamped * geom.cy + clamped * clamped * geom.ty
        };
      }
      return {
        x: geom.sx + (geom.tx - geom.sx) * clamped,
        y: geom.sy + (geom.ty - geom.sy) * clamped
      };
    }

    function pgNodeMatchesFilters(node) {
      if (pgState.layoutMode === 'layered' && pgState.activeLayerTier !== null && node._tier !== pgState.activeLayerTier) {
        return false;
      }
      if (pgState.activeClusterId && node.clusterId !== pgState.activeClusterId) {
        return false;
      }
      const q = pgState.searchQuery.trim().toLowerCase();
      if (q) {
        const directTextMatch = node.id.toLowerCase().indexOf(q) !== -1 || node.label.toLowerCase().indexOf(q) !== -1;
        if (directTextMatch) return true;
        if (pgState.semanticSearchEnabled && pgState.semanticScores && pgState.semanticScores.size > 0) {
          if (pgState.semanticScores.has(node.id)) return true;
          if (node.isSymbol && node.file && pgState.semanticScores.has(node.file)) return true;
          if (node.isFolder && Array.isArray(node.fileIds) && node.fileIds.some(function (fid) { return pgState.semanticScores.has(fid); })) {
            return true;
          }
        }
        return false;
      }
      return true;
    }

    function pgGetNodeScreenRadius(node, scale) {
      const base = (node && Number(node.radius)) ? Number(node.radius) : 4.2;
      const s = Number(scale) || 1;
      if (s <= 1) {
        return Math.max(2.0, base * Math.pow(Math.max(0.1, s), 0.25));
      }
      // Shrink screen-space dot radius gently as zoom increases so zoomed views stay crisp & airy
      const minR = (node && node.isGod) ? 3.8 : 2.2;
      return Math.max(minR, base / (1 + (s - 1) * 0.30));
    }

    function pgDrawRoundedRectPath(ctx, x, y, width, height, radius) {
      const r = Math.min(radius, width * 0.5, height * 0.5);
      ctx.beginPath();
      ctx.moveTo(x + r, y);
      ctx.lineTo(x + width - r, y);
      ctx.quadraticCurveTo(x + width, y, x + width, y + r);
      ctx.lineTo(x + width, y + height - r);
      ctx.quadraticCurveTo(x + width, y + height, x + width - r, y + height);
      ctx.lineTo(x + r, y + height);
      ctx.quadraticCurveTo(x, y + height, x, y + height - r);
      ctx.lineTo(x, y + r);
      ctx.quadraticCurveTo(x, y, x + r, y);
      ctx.closePath();
    }

    function pgDrawGraph() {
      const canvas = document.getElementById('projectGraphCanvas');
      if (!canvas) return;
      const ctx = canvas.getContext('2d');
      if (!ctx) return;
      const w = pgState.width || 600;
      const h = pgState.height || 420;
      const dpr = pgState.dpr || 1;
      const scale = pgState.camScale || 1;
      const uiScale = pgGetUiScale();
      const pgTheme = pgGetCanvasThemeColors();
      const isCycleIsolated = Boolean(pgState.graphData?.isCycleIsolated);
      const isLayered = pgState.layoutMode === 'layered' && !isCycleIsolated;
      const isMacro = Boolean(pgState.graphData?.isMacro);

      ctx.save();
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, w, h);

      const nodes = pgState.nodes;
      const edges = pgState.edges;
      if (!nodes.length) {
        pgState.layerHeaderRects = [];
        pgState.edgeBadgeRects = [];
        pgState.minimapRect = null;
        pgState.webglActive = false;
        if (typeof pgHideWebglCanvas === 'function') pgHideWebglCanvas();
        ctx.restore();
        return;
      }

      const activeId = pgState.hoveredNodeId || pgState.selectedNodeId || '';
      const activeNeighbors = new Set();
      if (activeId) {
        activeNeighbors.add(activeId);
        const ins = pgState.inNeighbors.get(activeId) || [];
        const outs = pgState.outNeighbors.get(activeId) || [];
        for (let i = 0; i < ins.length; i++) activeNeighbors.add(ins[i].id);
        for (let i = 0; i < outs.length; i++) activeNeighbors.add(outs[i].id);
      }

      const rawQuery = pgState.searchQuery.trim();
      const hasSearch = Boolean(rawQuery);
      const hasQueryOrCluster = Boolean(rawQuery || pgState.activeClusterId || (isLayered && pgState.activeLayerTier !== null));
      const lens = pgState.lens || 'arch';
      const hasBlastWave = lens === 'blast' && pgState.blastWaveMap && pgState.blastWaveMap.size > 0;
      const hasCycleLens = lens === 'cycles';
      const hasAiSpotlight = Boolean(pgState.aiSpotlightMap && pgState.aiSpotlightMap.size > 0);
      const activeCycleNodes = hasCycleLens
        ? (pgState.activeCycleIdx >= 0 && pgState.activeCycleNodeSet && pgState.activeCycleNodeSet.size > 0
            ? pgState.activeCycleNodeSet
            : (isMacro ? pgState.macroCycleNodeSet : pgState.cycleNodeSet))
        : null;
      const activeCycleEdges = hasCycleLens
        ? (pgState.activeCycleIdx >= 0 && pgState.activeCycleEdgeSet && pgState.activeCycleEdgeSet.size > 0
            ? pgState.activeCycleEdgeSet
            : (isMacro ? pgState.macroCycleEdgeSet : pgState.cycleEdgeSet))
        : null;
      const hasActiveCycleHighlight = Boolean(hasCycleLens && activeCycleEdges && activeCycleEdges.size > 0);
      const hasSingleActiveCycle = Boolean(
        hasCycleLens &&
        pgState.activeCycleIdx >= 0 &&
        pgState.activeCycleNodeSet &&
        pgState.activeCycleNodeSet.size > 0
      );
      const hasPathLens = lens === 'path' && Boolean(
        (pgState.pathNodeSet && pgState.pathNodeSet.size > 0) || pgState.pathFrom || pgState.pathTo
      );
      const hasPathHighlight = Boolean(lens === 'path' && pgState.pathEdgeSet && pgState.pathEdgeSet.size > 0);
      const hasHotspotsLens = lens === 'hotspots' && pgState.hotspotScoreMap && pgState.hotspotScoreMap.size > 0;
      const hasSemanticHeat = Boolean(pgState.semanticSearchEnabled && pgState.semanticScores && pgState.semanticScores.size > 0);
      const isSymbolsView = Boolean(pgState.graphData?.isSymbolsView || pgState.viewLevel === 'symbols');
      const lodTier = scale < 0.55 ? 0 : (scale < 1.35 ? 1 : 2);
      const halfW = w * 0.5;
      const halfH = h * 0.5;

      // Project nodes into screen space once per frame
      const baseCardScale = scale < 0.7 ? Math.max(0.58, scale / 0.7) : (scale > 2.0 ? Math.max(0.76, 1 / (1 + (scale - 2) * 0.12)) : 1);
      const cardScale = baseCardScale * uiScale;
      const folderTitleFontPx = Math.max(9, Math.round(10.5 * cardScale));
      const tierBounds = isLayered ? new Map() : null;
      const detachedNodesByTier = isLayered ? new Map() : null;
      for (let i = 0; i < nodes.length; i++) {
        const n = nodes[i];
        n._sx = (n.x - pgState.camX) * scale + halfW;
        n._sy = (n.y - pgState.camY) * scale + halfH;
        if (n.isFolder) {
          const textW = Math.min(138, Math.max(82, String(n.label || '').length * 6.3 + 28));
          const minTitleW = Math.min(18, String(n.label || '').length) * (folderTitleFontPx * 0.62) + 20 * uiScale;
          n._bw = Math.round(Math.max(textW * cardScale, minTitleW));
          n._bh = Math.round(36 * cardScale);
          n._sr = n._bw * 0.5;
          n._inView = n._sx >= -120 && n._sx <= w + 120 && n._sy >= -90 && n._sy <= h + 90;
        } else {
          n._bw = 0;
          n._bh = 0;
          n._sr = pgGetNodeScreenRadius(n, scale) * Math.min(1.25, Math.max(0.92, uiScale));
          n._inView = n._sx >= -90 && n._sx <= w + 90 && n._sy >= -90 && n._sy <= h + 90;
        }
        if (isLayered && typeof n._tier === 'number') {
          if (n._detachedFromLayer) {
            let dArr = detachedNodesByTier.get(n._tier);
            if (!dArr) {
              dArr = [];
              detachedNodesByTier.set(n._tier, dArr);
            }
            dArr.push(n);
          } else if (tierBounds) {
            const hw = n.isFolder ? (n._bw * 0.5) : n._sr;
            const hh = n.isFolder ? (n._bh * 0.5) : n._sr;
            let tb = tierBounds.get(n._tier);
            if (!tb) {
              tb = { minSx: n._sx - hw, maxSx: n._sx + hw, minSy: n._sy - hh, maxSy: n._sy + hh, count: 1 };
              tierBounds.set(n._tier, tb);
            } else {
              if (n._sx - hw < tb.minSx) tb.minSx = n._sx - hw;
              if (n._sx + hw > tb.maxSx) tb.maxSx = n._sx + hw;
              if (n._sy - hh < tb.minSy) tb.minSy = n._sy - hh;
              if (n._sy + hh > tb.maxSy) tb.maxSy = n._sy + hh;
              tb.count += 1;
            }
          }
        }
      }
      const bundleCentroids = (pgState.edgeBundling && typeof pgComputeBundleCentroids === 'function')
        ? pgComputeBundleCentroids(nodes, isLayered)
        : null;

      // Draw Combo Swimlanes (1) + Focus Lane Highlight (2) + Node-Bounding Layer Frames (3); sticky headers draw after nodes
      pgState.layerHeaderRects = [];
      pgState.edgeBadgeRects = [];
      let deferredLayeredHeaders = null;
      if (isLayered && pgState.layeredColumns.length > 0) {
        const cols = pgState.layeredColumns;
        ctx.save();
        const headerH = Math.round(24 * uiScale);
        const headerY = 6;
        const laneTop = headerY + headerH + 6;
        const laneBottom = Math.max(laneTop + 40, h - 10);
        const laneHeight = laneBottom - laneTop;

        const activeNodeObj = activeId ? pgState.nodeById.get(activeId) : null;
        const hasLockedLayer = pgState.activeLayerTier !== null;
        const focusTier = hasLockedLayer
          ? pgState.activeLayerTier
          : (pgState.hoveredLayerTier !== null
              ? pgState.hoveredLayerTier
              : (activeNodeObj && typeof activeNodeObj._tier === 'number' ? activeNodeObj._tier : null));

        const colScreenXs = [];
        for (let c = 0; c < cols.length; c++) {
          colScreenXs.push((cols[c].x - pgState.camX) * scale + halfW);
        }
        const sortedOrder = [];
        for (let c = 0; c < cols.length; c++) sortedOrder.push(c);
        sortedOrder.sort(function (a, b) {
          return (colScreenXs[a] - colScreenXs[b]) || (a - b);
        });

        let minPositiveGap = Infinity;
        for (let pos = 1; pos < sortedOrder.length; pos++) {
          const g = Math.abs(colScreenXs[sortedOrder[pos]] - colScreenXs[sortedOrder[pos - 1]]);
          if (g > 1 && g < minPositiveGap) minPositiveGap = g;
        }
        const fallbackStep = Math.min(w * 0.72, 260 * Math.max(0.7, scale) * uiScale);
        const colStepScreen = sortedOrder.length > 1
          ? (Number.isFinite(minPositiveGap) ? minPositiveGap : 0)
          : fallbackStep;
        const outerHalfStep = Math.max(
          (sortedOrder.length > 1 ? Math.max(colStepScreen, 110 * Math.max(0.65, scale) * uiScale) * 0.5 : Math.min(w * 0.42, 140 * Math.max(0.7, scale) * uiScale)),
          68 * uiScale
        );

        const laneBounds = new Array(cols.length);
        for (let pos = 0; pos < sortedOrder.length; pos++) {
          const c = sortedOrder[pos];
          const cx = colScreenXs[c];
          const left = pos === 0 ? (cx - outerHalfStep) : ((colScreenXs[sortedOrder[pos - 1]] + cx) * 0.5);
          const right = pos === sortedOrder.length - 1 ? (cx + outerHalfStep) : ((cx + colScreenXs[sortedOrder[pos + 1]]) * 0.5);
          laneBounds[c] = { left, right, width: Math.max(12, right - left) };
        }

        // Pass 1: Vertical swimlane stripes + separators + focus wash
        for (let pos = 0; pos < sortedOrder.length; pos++) {
          const c = sortedOrder[pos];
          const col = cols[c];
          const lb = laneBounds[c];
          if (lb.right < -80 || lb.left > w + 80) continue;
          const pal = pgGetLayerRolePalette(col.role, c);
          const tb = tierBounds ? tierBounds.get(col.tier) : null;
          const hasAttached = Boolean(tb && tb.count > 0);
          const isFocused = focusTier === col.tier;
          const isDimmed = hasLockedLayer && pgState.activeLayerTier !== col.tier;

          const isLightTheme = pgTheme.isLight;
          if (isFocused) {
            ctx.fillStyle = 'rgba(' + pal.accentRgb + ', 0.11)';
          } else if (isDimmed) {
            ctx.fillStyle = 'rgba(' + pgTheme.stageBgRgb + ', ' + (isLightTheme ? '0.55' : '0.32') + ')';
          } else {
            const baseAlpha = (c % 2 === 0) ? pal.laneEvenAlpha : pal.laneOddAlpha;
            const bgAlpha = hasAttached ? baseAlpha : (baseAlpha * 0.45);
            ctx.fillStyle = 'rgba(' + pal.accentRgb + ', ' + bgAlpha + ')';
          }
          pgDrawRoundedRectPath(ctx, lb.left + 2, laneTop, Math.max(8, lb.width - 4), laneHeight, Math.round(5 * uiScale));
          ctx.fill();

          if (pos > 0 && lb.left >= -20 && lb.left <= w + 20) {
            const prevFocus = focusTier === cols[sortedOrder[pos - 1]].tier;
            ctx.strokeStyle = (isFocused || prevFocus)
              ? ('rgba(' + pal.accentRgb + ', 0.28)')
              : ('rgba(' + pgTheme.borderRgb + ', ' + (isLightTheme ? '0.16' : '0.12') + ')');
            ctx.lineWidth = 1;
            ctx.beginPath();
            ctx.moveTo(lb.left, laneTop + 4);
            ctx.lineTo(lb.left, laneBottom - 4);
            ctx.stroke();
          }

          if (isFocused && colScreenXs[c] >= -40 && colScreenXs[c] <= w + 40) {
            ctx.save();
            ctx.strokeStyle = 'rgba(' + pal.accentRgb + ', 0.22)';
            ctx.lineWidth = 1;
            ctx.setLineDash([4, 5]);
            ctx.beginPath();
            ctx.moveTo(colScreenXs[c], laneTop + 4);
            ctx.lineTo(colScreenXs[c], laneBottom - 4);
            ctx.stroke();
            ctx.restore();
          }
        }

        // Pass 2: Compact rounded frames wrapping attached nodes only (zero ghost boxes when empty)
        const padX = Math.round((isMacro ? 18 : 22) * uiScale);
        const padTop = Math.round(16 * uiScale);
        const padBot = Math.round(22 * uiScale);
        const cornerFontPx = Math.max(8.5, Math.round(9.2 * uiScale));
        for (let c = 0; c < cols.length; c++) {
          const col = cols[c];
          const lb = laneBounds[c];
          const tb = tierBounds ? tierBounds.get(col.tier) : null;
          if (!tb || tb.count === 0) continue;
          const pal = pgGetLayerRolePalette(col.role, c);
          const isFocused = focusTier === col.tier;
          const isDimmed = hasLockedLayer && pgState.activeLayerTier !== col.tier;

          const rawLeft = Math.min(colScreenXs[c] - 28 * uiScale, tb.minSx - padX);
          const rawRight = Math.max(colScreenXs[c] + 28 * uiScale, tb.maxSx + padX);
          const fLeft = lb.width > 34 ? Math.max(lb.left + 4, rawLeft) : rawLeft;
          const fRight = lb.width > 34 ? Math.min(lb.right - 4, rawRight) : rawRight;
          const fW = Math.max(22, fRight - fLeft);
          const fTop = Math.max(laneTop + 2, tb.minSy - padTop);
          const fBot = Math.min(laneBottom - 2, tb.maxSy + padBot);
          const fH = fBot - fTop;
          if (fH <= 14 || fRight < -60 || fLeft > w + 60) continue;

          const isLightTheme = pgTheme.isLight;
          pgDrawRoundedRectPath(ctx, fLeft, fTop, fW, fH, Math.round(6 * uiScale));
          if (isFocused) {
            ctx.fillStyle = 'rgba(' + pal.accentRgb + ', 0.095)';
            ctx.fill();
            ctx.strokeStyle = 'rgba(' + pal.accentRgb + ', 0.68)';
            ctx.lineWidth = 1.5;
            ctx.stroke();
          } else {
            ctx.fillStyle = 'rgba(' + pgTheme.cardBgRgb + ', ' + (isLightTheme ? (isDimmed ? '0.45' : '0.78') : (isDimmed ? '0.24' : '0.56')) + ')';
            ctx.fill();
            ctx.strokeStyle = 'rgba(' + pal.accentRgb + ', ' + (isDimmed ? '0.09' : '0.24') + ')';
            ctx.lineWidth = 1;
            ctx.stroke();
          }
        }

        // Subtle focus tether from hovered/filtered layer header to detached nodes of that layer
        if (focusTier !== null && detachedNodesByTier && detachedNodesByTier.has(focusTier)) {
          const focusColIdx = cols.findIndex(function (c) { return c.tier === focusTier; });
          if (focusColIdx >= 0) {
            const fCol = cols[focusColIdx];
            const fPal = pgGetLayerRolePalette(fCol.role, focusColIdx);
            const fHdrX = Math.max(12, Math.min(w - 12, colScreenXs[focusColIdx]));
            const fHdrY = headerY + headerH;
            const dNodes = detachedNodesByTier.get(focusTier) || [];
            ctx.save();
            ctx.strokeStyle = 'rgba(' + fPal.accentRgb + ', 0.42)';
            ctx.lineWidth = 1.1;
            ctx.setLineDash([4, 4]);
            for (let di = 0; di < dNodes.length; di++) {
              const dn = dNodes[di];
              ctx.beginPath();
              ctx.moveTo(fHdrX, fHdrY);
              ctx.quadraticCurveTo(fHdrX, (fHdrY + dn._sy) * 0.5, dn._sx, dn._sy);
              ctx.stroke();
            }
            ctx.restore();
          }
        }

        // Defer sticky clickable/draggable header rail until after nodes & labels so nodes never obscure headers
        deferredLayeredHeaders = {
          cols,
          sortedOrder,
          colScreenXs,
          laneBounds,
          colStepScreen,
          headerY,
          headerH,
          focusTier,
        };
        ctx.restore();
      }

      // Draw clean subsystem islands (Convex Hulls with outlier exclusion & readable header pills) in Files + Cloud mode
      if (!isMacro && !isLayered && pgState.showHulls) {
        const groups = new Map();
        for (let i = 0; i < nodes.length; i++) {
          const n = nodes[i];
          const gk = n.subsystemKey || n.clusterId;
          if (!gk) continue;
          let arr = groups.get(gk);
          if (!arr) {
            arr = [];
            groups.set(gk, arr);
          }
          arr.push({ x: n._sx, y: n._sy, node: n });
        }
        const activeNodeForHull = activeId ? pgState.nodeById.get(activeId) : null;
        const focusClusterKey = pgState.activeClusterId || (activeNodeForHull ? (activeNodeForHull.subsystemKey || activeNodeForHull.clusterId || '') : '');
        const isLightHull = pgIsLightTheme();
        const hullFontPx = Math.max(9.5, Math.round(10 * uiScale));
        ctx.save();
        ctx.font = '700 ' + hullFontPx + 'px -apple-system, BlinkMacSystemFont, "Inter", system-ui, sans-serif';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        const hullLabelQueue = [];
        for (const [gk, pts] of groups.entries()) {
          if (pts.length < 3) continue;
          // Exclude manually pinned far outliers and extreme strays so one dragged node never stretches the whole island
          const freePts = pts.filter(function (p) { return p.node.fx === null || p.node.fy === null; });
          const coreRef = freePts.length >= 3 ? freePts : pts;
          const xs = coreRef.map(function (p) { return p.x; }).sort(function (a, b) { return a - b; });
          const ys = coreRef.map(function (p) { return p.y; }).sort(function (a, b) { return a - b; });
          const medX = xs[Math.floor(xs.length * 0.5)];
          const medY = ys[Math.floor(ys.length * 0.5)];
          const dists = coreRef.map(function (p) { return Math.hypot(p.x - medX, p.y - medY); }).sort(function (a, b) { return a - b; });
          const q75 = dists[Math.min(dists.length - 1, Math.floor(dists.length * 0.75))] || 36;
          const pinnedLimit = Math.max(76, q75 * 1.85);
          const strayLimit = Math.max(130, q75 * 2.55);
          let hullPts = pts.filter(function (p) {
            const d = Math.hypot(p.x - medX, p.y - medY);
            const isPinned = p.node.fx !== null && p.node.fy !== null;
            if (isPinned && d > pinnedLimit) return false;
            if (pts.length >= 5 && d > strayLimit) return false;
            return true;
          });
          if (hullPts.length < 3) hullPts = coreRef.length >= 3 ? coreRef : pts;

          let cx = 0, cy = 0;
          for (let i = 0; i < hullPts.length; i++) {
            cx += hullPts[i].x;
            cy += hullPts[i].y;
          }
          cx /= hullPts.length;
          cy /= hullPts.length;
          const hull = pgComputeConvexHull(hullPts);
          if (hull.length < 3) continue;
          const hullPad = Math.max(14, Math.min(24, 16 * Math.min(1.25, Math.max(0.8, scale))));
          const padded = hull.map(function (p) {
            const dx = p.x - cx;
            const dy = p.y - cy;
            const d = Math.sqrt(dx * dx + dy * dy) || 1;
            return { x: p.x + (dx / d) * hullPad, y: p.y + (dy / d) * hullPad };
          });
          const col = pgGetClusterColor(gk);
          const isFocusIsland = Boolean(focusClusterKey && focusClusterKey === gk);
          const hasOtherFocus = Boolean(focusClusterKey && focusClusterKey !== gk);
          ctx.beginPath();
          const last = padded[padded.length - 1];
          const first = padded[0];
          ctx.moveTo((last.x + first.x) * 0.5, (last.y + first.y) * 0.5);
          for (let k = 0; k < padded.length; k++) {
            const cur = padded[k];
            const nxt = padded[(k + 1) % padded.length];
            ctx.quadraticCurveTo(cur.x, cur.y, (cur.x + nxt.x) * 0.5, (cur.y + nxt.y) * 0.5);
          }
          ctx.closePath();
          ctx.globalAlpha = isFocusIsland ? (isLightHull ? 0.10 : 0.11) : (hasOtherFocus ? 0.038 : (isLightHull ? 0.055 : 0.065));
          ctx.fillStyle = col;
          ctx.fill();
          ctx.globalAlpha = isFocusIsland ? 0.58 : (hasOtherFocus ? 0.16 : 0.28);
          ctx.strokeStyle = col;
          ctx.lineWidth = isFocusIsland ? 1.55 : 1.1;
          if (!isFocusIsland) ctx.setLineDash([5, 4]);
          ctx.stroke();
          ctx.setLineDash([]);

          let topY = Infinity;
          for (let k = 0; k < padded.length; k++) {
            if (padded[k].y < topY) topY = padded[k].y;
          }
          hullLabelQueue.push({
            text: gk + ' · ' + pts.length,
            count: pts.length,
            col,
            cx,
            isFocusIsland,
            hasOtherFocus,
            baseY: Math.max(14, topY - 4)
          });
        }
        hullLabelQueue.sort(function (a, b) {
          return (b.isFocusIsland ? 1 : 0) - (a.isFocusIsland ? 1 : 0) || (b.count - a.count);
        });
        const placedHullLabels = [];
        const pillH = Math.round(16 * Math.min(1.2, Math.max(0.95, uiScale)));
        for (let hi = 0; hi < hullLabelQueue.length; hi++) {
          const hl = hullLabelQueue[hi];
          const textW = typeof ctx.measureText === 'function' ? ctx.measureText(hl.text).width : hl.text.length * 6;
          const tw = textW + 20;
          const x1 = Math.max(6, Math.min(w - tw - 6, hl.cx - tw * 0.5));
          const x2 = x1 + tw;
          const yOffsets = [0, 18, -18, 36];
          let chosenY = null;
          for (let oi = 0; oi < yOffsets.length; oi++) {
            const candY = Math.max(14, Math.min(h - 20, hl.baseY + yOffsets[oi]));
            const y1 = candY - pillH * 0.5;
            const y2 = candY + pillH * 0.5;
            let hit = false;
            for (let pi = 0; pi < placedHullLabels.length; pi++) {
              const b = placedHullLabels[pi];
              if (x1 < b.x2 + 4 && x2 + 4 > b.x1 && y1 < b.y2 + 3 && y2 + 3 > b.y1) {
                hit = true;
                break;
              }
            }
            if (!hit) {
              chosenY = candY;
              placedHullLabels.push({ x1, y1, x2, y2 });
              break;
            }
          }
          if (chosenY !== null) {
            const py = chosenY - pillH * 0.5;
            ctx.globalAlpha = hl.hasOtherFocus ? 0.55 : 0.92;
            pgDrawRoundedRectPath(ctx, x1, py, tw, pillH, pillH * 0.5);
            ctx.fillStyle = 'rgba(' + pgTheme.cardBgRgb + ', ' + (isLightHull ? '0.92' : '0.88') + ')';
            ctx.fill();
            ctx.strokeStyle = hl.col;
            ctx.globalAlpha = hl.isFocusIsland ? 0.85 : (hl.hasOtherFocus ? 0.25 : 0.45);
            ctx.lineWidth = hl.isFocusIsland ? 1.25 : 0.9;
            ctx.stroke();

            ctx.globalAlpha = hl.hasOtherFocus ? 0.55 : 0.95;
            ctx.beginPath();
            ctx.arc(x1 + 8, chosenY, 2.8, 0, Math.PI * 2);
            ctx.fillStyle = hl.col;
            ctx.fill();

            ctx.fillStyle = pgTheme.textMain;
            ctx.textAlign = 'left';
            ctx.fillText(hl.text, x1 + 14, chosenY + 0.5);
            ctx.textAlign = 'center';
          }
        }
        ctx.restore();
      }

      // Optional Zero-Deps WebGL2 Instanced layer for large graphs (5k-50k+ nodes)
      const wantWebgl = typeof pgShouldUseWebglRenderer === 'function' && pgShouldUseWebglRenderer(nodes.length, isMacro);
      const renderedWebgl = Boolean(wantWebgl && typeof pgRenderWebgl2Scene === 'function' && pgRenderWebgl2Scene({
        nodes,
        edges,
        w,
        h,
        dpr,
        scale,
        isLayered,
        isMacro,
        activeId,
        activeNeighbors,
        hasQueryOrCluster,
        hasBlastWave,
        hasCycleLens,
        activeCycleNodes,
        activeCycleEdges,
        hasActiveCycleHighlight,
        hasSingleActiveCycle,
        hasPathLens,
        hasPathHighlight,
        hasHotspotsLens,
        hasSemanticHeat
      }));
      pgState.webglActive = renderedWebgl;
      if (!renderedWebgl && typeof pgHideWebglCanvas === 'function') {
        pgHideWebglCanvas();
      }

      // Draw edges in screen space (skip background bulk in WebGL2 mode, keeping active/lens glow beams)
      const edgeMidBadges = [];
      const activePulseGeoms = [];
      const isDenseCloud = !isMacro && !isLayered && nodes.length >= 35;
      const edgeLoopLimit = (renderedWebgl && !activeId && !hasBlastWave && !hasActiveCycleHighlight && !hasPathHighlight) ? 0 : edges.length;
      for (let i = 0; i < edgeLoopLimit; i++) {
        const e = edges[i];
        if (!e.source._inView && !e.target._inView) continue;
        const sMatch = pgNodeMatchesFilters(e.source);
        const tMatch = pgNodeMatchesFilters(e.target);
        const sGroupEdge = e.source.subsystemKey || e.source.clusterId || '';
        const tGroupEdge = e.target.subsystemKey || e.target.clusterId || '';
        const isCrossClusterEdge = !isMacro && !isLayered && Boolean(sGroupEdge && tGroupEdge && sGroupEdge !== tGroupEdge);
        let isActiveEdge = Boolean(activeId && (e.source.id === activeId || e.target.id === activeId));
        const edgePairKey = e.source.id + '->' + e.target.id;
        let isLensEdge = false;
        let lensEdgeColor = '';
        let blastEdgeMaxHop = 0;

        if (hasBlastWave) {
          const sHop = pgState.blastWaveMap.get(e.source.id);
          const tHop = pgState.blastWaveMap.get(e.target.id);
          if (sHop !== undefined && tHop !== undefined && sHop !== tHop) {
            isLensEdge = true;
            blastEdgeMaxHop = Math.max(sHop, tHop);
            lensEdgeColor = typeof pgGetHopColor === 'function'
              ? pgGetHopColor(blastEdgeMaxHop)
              : '#ff9f0a';
          }
        } else if (hasActiveCycleHighlight) {
          if (activeCycleEdges.has(edgePairKey)) {
            isLensEdge = true;
            lensEdgeColor = '#f04848';
          }
        } else if (hasPathHighlight) {
          if (pgState.pathEdgeSet.has(edgePairKey)) {
            isLensEdge = true;
            lensEdgeColor = '#f04848';
          }
        }
        if (renderedWebgl && !isActiveEdge && !isLensEdge) continue;

        let alpha = 1;
        if (hasBlastWave || hasActiveCycleHighlight || hasPathHighlight) {
          if (isLensEdge) {
            if (hasBlastWave && blastEdgeMaxHop >= 3) {
              alpha = 0.18;
            } else if (hasBlastWave && blastEdgeMaxHop === 2) {
              alpha = 0.42;
            } else {
              alpha = 0.96;
              isActiveEdge = true;
            }
          } else if (isActiveEdge) {
            alpha *= (hasSingleActiveCycle ? 0.22 : 0.28);
          } else {
            alpha *= (hasSingleActiveCycle ? 0.06 : 0.09);
          }
        } else if (activeId && !isActiveEdge) {
          alpha *= (isCrossClusterEdge ? 0.10 : 0.16);
        }
        if (hasQueryOrCluster && (!sMatch || !tMatch)) alpha *= 0.15;

        const sx = e.source.isFolder ? (e.source._sx + (e.target._sx >= e.source._sx ? e.source._bw * 0.45 : -e.source._bw * 0.45)) : e.source._sx;
        const sy = e.source._sy;
        const tx = e.target.isFolder ? (e.target._sx + (e.target._sx >= e.source._sx ? -e.target._bw * 0.48 : e.target._bw * 0.48)) : e.target._sx;
        const ty = e.target._sy;

        ctx.save();
        ctx.globalAlpha = alpha;
        if (e.kind === 'doc') {
          ctx.setLineDash([4, 4]);
        }
        const weightWidth = isMacro
          ? (1.05 + Math.min(2.4, Math.log1p(e.weight || 1) * 0.75))
          : (isDenseCloud && isCrossClusterEdge ? 0.75 : 0.9);
        let edgeStrokeColor;
        if (isLensEdge && lensEdgeColor) {
          edgeStrokeColor = lensEdgeColor;
          ctx.strokeStyle = edgeStrokeColor;
          if (hasBlastWave && blastEdgeMaxHop >= 3) {
            ctx.lineWidth = 0.85;
          } else if (hasBlastWave && blastEdgeMaxHop === 2) {
            ctx.lineWidth = 1.25;
          } else {
            ctx.lineWidth = hasSingleActiveCycle ? Math.max(2.6, weightWidth + 1.25) : Math.max(2.0, weightWidth + 0.85);
          }
        } else if (isActiveEdge) {
          const isIncoming = e.target.id === activeId;
          const isLight = pgIsLightTheme();
          edgeStrokeColor = isIncoming
            ? (isLight ? 'rgba(225, 29, 72, 0.90)' : 'rgba(251, 113, 133, 0.92)')
            : (isLight ? 'rgba(5, 150, 105, 0.88)' : 'rgba(52, 211, 153, 0.90)');
          ctx.strokeStyle = edgeStrokeColor;
          ctx.lineWidth = Math.max(1.75, weightWidth + 0.55);
        } else if (isDenseCloud && isCrossClusterEdge) {
          edgeStrokeColor = pgTheme.edgeCross;
          ctx.strokeStyle = edgeStrokeColor;
          ctx.lineWidth = weightWidth;
        } else {
          edgeStrokeColor = pgTheme.edgeDefault;
          ctx.strokeStyle = edgeStrokeColor;
          ctx.lineWidth = weightWidth;
        }

        let ux = 1, uy = 0, tipX = tx, tipY = ty;
        let midX = (sx + tx) * 0.5;
        let midY = (sy + ty) * 0.5;
        let pulseGeom = null;
        const bundledGeom = (!isCycleIsolated && typeof pgComputeBundledEdgeGeom === 'function')
          ? pgComputeBundledEdgeGeom(e, sx, sy, tx, ty, isLayered, isMacro, bundleCentroids, isActiveEdge)
          : null;

        if (bundledGeom) {
          ctx.beginPath();
          ctx.moveTo(sx, sy);
          if (bundledGeom.isCubic) {
            ctx.bezierCurveTo(bundledGeom.cp1x, bundledGeom.cp1y, bundledGeom.cp2x, bundledGeom.cp2y, tx, ty);
          } else if (bundledGeom.isQuad) {
            ctx.quadraticCurveTo(bundledGeom.cx, bundledGeom.cy, tx, ty);
          } else {
            ctx.lineTo(tx, ty);
          }
          ctx.stroke();
          midX = bundledGeom.midX;
          midY = bundledGeom.midY;
          ux = bundledGeom.ux;
          uy = bundledGeom.uy;
          tipX = bundledGeom.tipX;
          tipY = bundledGeom.tipY;
          pulseGeom = {
            ...bundledGeom,
            color: edgeStrokeColor,
            weight: e.weight || 1,
            phase: e._phase || 0,
            alpha
          };
        } else if (isLayered) {
          const dxSpan = Math.max(42, Math.abs(tx - sx) * 0.48);
          const dir = tx >= sx ? 1 : -1;
          const bidirSign = e._isBidir ? (e.source.id < e.target.id ? -1 : 1) : 0;
          const bidirShift = bidirSign * 16;
          const cp1x = sx + dxSpan * dir;
          const cp1y = sy + bidirShift;
          const cp2x = tx - dxSpan * dir;
          const cp2y = ty + bidirShift;
          ctx.beginPath();
          ctx.moveTo(sx, sy);
          ctx.bezierCurveTo(cp1x, cp1y, cp2x, cp2y, tx, ty);
          ctx.stroke();

          midX = 0.125 * sx + 0.375 * cp1x + 0.375 * cp2x + 0.125 * tx;
          midY = 0.125 * sy + 0.375 * cp1y + 0.375 * cp2y + 0.125 * ty;
          const tanX = tx - cp2x;
          const tanY = ty - cp2y;
          const tanLen = Math.sqrt(tanX * tanX + tanY * tanY) || 1;
          ux = tanX / tanLen;
          uy = tanY / tanLen;
          const endOffset = e.target.isFolder ? 2 : (e.target._sr + 2.5);
          tipX = tx - ux * endOffset;
          tipY = ty - uy * endOffset;
          pulseGeom = {
            isCubic: true,
            sx, sy, cp1x, cp1y, cp2x, cp2y, tx, ty,
            color: edgeStrokeColor,
            weight: e.weight || 1,
            phase: e._phase || 0,
            alpha
          };
        } else if (e._isBidir) {
          const dx = tx - sx;
          const dy = ty - sy;
          const dist = Math.sqrt(dx * dx + dy * dy) || 1;
          const nx = -dy / dist;
          const ny = dx / dist;
          const cx = (sx + tx) * 0.5 + nx * 14;
          const cy = (sy + ty) * 0.5 + ny * 14;
          ctx.beginPath();
          ctx.moveTo(sx, sy);
          ctx.quadraticCurveTo(cx, cy, tx, ty);
          ctx.stroke();

          midX = 0.25 * sx + 0.5 * cx + 0.25 * tx;
          midY = 0.25 * sy + 0.5 * cy + 0.25 * ty;
          const tanX = tx - cx;
          const tanY = ty - cy;
          const tanLen = Math.sqrt(tanX * tanX + tanY * tanY) || 1;
          ux = tanX / tanLen;
          uy = tanY / tanLen;
          const endOffset = e.target.isFolder ? 2 : (e.target._sr + 2.5);
          tipX = tx - ux * endOffset;
          tipY = ty - uy * endOffset;
          pulseGeom = {
            isQuad: true,
            sx, sy, cx, cy, tx, ty,
            color: edgeStrokeColor,
            weight: e.weight || 1,
            phase: e._phase || 0,
            alpha
          };
        } else {
          ctx.beginPath();
          ctx.moveTo(sx, sy);
          ctx.lineTo(tx, ty);
          ctx.stroke();

          const dx = tx - sx;
          const dy = ty - sy;
          const dist = Math.sqrt(dx * dx + dy * dy) || 1;
          ux = dx / dist;
          uy = dy / dist;
          const endOffset = e.target.isFolder ? 2 : (e.target._sr + 2.5);
          tipX = tx - ux * endOffset;
          tipY = ty - uy * endOffset;
          pulseGeom = {
            sx, sy, tx, ty,
            color: edgeStrokeColor,
            weight: e.weight || 1,
            phase: e._phase || 0,
            alpha
          };
        }

        if (isActiveEdge || (lodTier > 0 && scale > 0.72) || isMacro) {
          const arrowLen = (isLensEdge && hasSingleActiveCycle) ? 8.2 : (isActiveEdge ? 6.5 : 4.5);
          ctx.setLineDash([]);
          ctx.fillStyle = ctx.strokeStyle;
          ctx.beginPath();
          ctx.moveTo(tipX, tipY);
          ctx.lineTo(tipX - ux * arrowLen - uy * arrowLen * 0.45, tipY - uy * arrowLen + ux * arrowLen * 0.45);
          ctx.lineTo(tipX - ux * arrowLen + uy * arrowLen * 0.45, tipY - uy * arrowLen - ux * arrowLen * 0.45);
          ctx.closePath();
          ctx.fill();
        }
        ctx.restore();

        if (isActiveEdge && alpha > 0.18 && pulseGeom) {
          activePulseGeoms.push(pulseGeom);
        }
        if (isMacro && isActiveEdge && e.weight > 1) {
          const edgeDir = activeId
            ? (e.target.id === activeId ? 'in' : (e.source.id === activeId ? 'out' : ''))
            : '';
          edgeMidBadges.push({
            x: midX,
            y: midY,
            text: String(e.weight),
            weight: Number(e.weight || 0),
            kind: e.kind === 'doc' ? 'doc' : 'import',
            dir: edgeDir,
            sourceLabel: e.source.label || e.source.id || '',
            targetLabel: e.target.label || e.target.id || '',
            color: edgeStrokeColor,
          });
        }
      }

      // Draw smooth "fiber-optic" directional signal pulses along active edges
      if (activePulseGeoms.length > 0 && !pgPrefersReducedMotion()) {
        const nowSec = (typeof performance !== 'undefined' && performance.now ? performance.now() : Date.now()) * 0.001;
        const speedPerSec = 0.42;
        ctx.save();
        ctx.lineCap = 'round';
        for (let i = 0; i < activePulseGeoms.length; i++) {
          const g = activePulseGeoms[i];
          const packetCount = g.weight >= 10 ? 2 : 1;
          for (let p = 0; p < packetCount; p++) {
            const tHead = (nowSec * speedPerSec + g.phase + p * 0.5) % 1;
            const headPt = pgEvalEdgePoint(g, tHead);
            const segs = 5;
            const tailSpan = 0.14;
            for (let s = 0; s < segs; s++) {
              const t0 = Math.max(0, tHead - tailSpan * ((segs - s) / segs));
              const t1 = Math.max(0, tHead - tailSpan * ((segs - s - 1) / segs));
              if (t1 <= t0) continue;
              const p0 = pgEvalEdgePoint(g, t0);
              const p1 = pgEvalEdgePoint(g, t1);
              const frac = (s + 1) / segs;
              ctx.globalAlpha = g.alpha * frac * 0.72;
              ctx.strokeStyle = g.color;
              ctx.lineWidth = 1.2 + frac * 1.4;
              ctx.beginPath();
              ctx.moveTo(p0.x, p0.y);
              ctx.lineTo(p1.x, p1.y);
              ctx.stroke();
            }

            // Soft outer halo + crisp bright core dot
            ctx.globalAlpha = g.alpha * 0.28;
            ctx.fillStyle = g.color;
            ctx.beginPath();
            ctx.arc(headPt.x, headPt.y, 4.4, 0, Math.PI * 2);
            ctx.fill();

            ctx.globalAlpha = g.alpha * 0.96;
            ctx.fillStyle = '#ffffff';
            ctx.beginPath();
            ctx.arc(headPt.x, headPt.y, 2.0, 0, Math.PI * 2);
            ctx.fill();
          }
        }
        ctx.restore();
      }

      // Draw de-collided edge weight pills with directional color dot for active macro folder links
      if (edgeMidBadges.length > 0) {
        ctx.save();
        const isLightB = pgIsLightTheme();
        ctx.font = '700 ' + Math.max(8.5, Math.round(9 * uiScale)) + 'px -apple-system, BlinkMacSystemFont, "Inter", system-ui, sans-serif';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        const placedBadges = [];
        edgeMidBadges.sort(function (a, b) { return a.y - b.y || a.x - b.x; });
        for (let i = 0; i < edgeMidBadges.length; i++) {
          const b = edgeMidBadges[i];
          const bw = Math.max(22, ctx.measureText(b.text).width + 15);
          const bh = 16;
          let cx = b.x;
          let cy = b.y;
          // Resolve vertical/horizontal collisions among adjacent edge badges
          for (let attempt = 0; attempt < 10; attempt++) {
            const bx0 = cx - bw * 0.5;
            const by0 = cy - bh * 0.5;
            let hit = null;
            for (let p = 0; p < placedBadges.length; p++) {
              const r = placedBadges[p];
              if (bx0 < r.x + r.w + 3 && bx0 + bw + 3 > r.x && by0 < r.y + r.h + 3 && by0 + bh + 3 > r.y) {
                hit = r;
                break;
              }
            }
            if (!hit) break;
            const stepSign = (attempt % 2 === 0) ? 1 : -1;
            const stepMag = Math.ceil((attempt + 1) / 2);
            if (attempt < 6) {
              cy = b.y + stepSign * stepMag * (bh + 4);
            } else {
              cx = b.x + stepSign * (bw * 0.72);
              cy = b.y;
            }
          }
          const bx = cx - bw * 0.5;
          const by = cy - bh * 0.5;
          placedBadges.push({ x: bx, y: by, w: bw, h: bh });
          pgDrawRoundedRectPath(ctx, bx, by, bw, bh, 4);
          ctx.fillStyle = pgTheme.cardBg;
          ctx.fill();
          ctx.strokeStyle = b.color;
          ctx.lineWidth = 1.1;
          ctx.stroke();
          ctx.beginPath();
          ctx.arc(bx + 6, cy, 2.4, 0, Math.PI * 2);
          ctx.fillStyle = b.color;
          ctx.fill();
          ctx.fillStyle = pgTheme.textMain;
          ctx.fillText(b.text, cx + 3.5, cy + 0.5);
          pgState.edgeBadgeRects.push({
            x: bx,
            y: by,
            w: bw,
            h: bh,
            weight: b.weight,
            kind: b.kind,
            dir: b.dir,
            sourceLabel: b.sourceLabel,
            targetLabel: b.targetLabel,
          });
        }
        ctx.restore();
      }

      // Draw nodes (folder cards vs file dots) and collect ultra-compact label candidates
      const showLabels = pgState.showLabels;
      const labelCandidates = [];

      for (let i = 0; i < nodes.length; i++) {
        const n = nodes[i];
        if (!n._inView) continue;
        const color = pgGetClusterColor(n.clusterId);
        const isSelected = n.id === pgState.selectedNodeId;
        const isHovered = n.id === pgState.hoveredNodeId;
        const isNeighbor = activeId ? activeNeighbors.has(n.id) : true;
        const matchesFilter = pgNodeMatchesFilters(n);
        const waveHop = hasBlastWave ? pgState.blastWaveMap.get(n.id) : undefined;
        const isWaveNode = waveHop !== undefined;
        const isCycleNode = Boolean(hasCycleLens && activeCycleNodes && activeCycleNodes.has(n.id));
        const isOrphanNode = Boolean(!n.isFolder && pgState.orphanSet && pgState.orphanSet.has(n.id));
        const isPathNode = Boolean(hasPathLens && ((pgState.pathNodeSet && pgState.pathNodeSet.has(n.id)) || n.id === pgState.pathFrom || n.id === pgState.pathTo));
        const isPathEndpoint = Boolean(hasPathLens && (n.id === pgState.pathFrom || n.id === pgState.pathTo));
        const isCartNode = Boolean(
          pgState.contextCart && (
            pgState.contextCart.has(n.id) ||
            (n.isSymbol && n.file && pgState.contextCart.has(n.file)) ||
            (n.isFolder && Array.isArray(n.fileIds) && n.fileIds.some(function (fid) { return pgState.contextCart.has(fid); }))
          )
        );
        const isDiffNode = Boolean(
          pgState.gitDiffSet && (
            pgState.gitDiffSet.has(n.id) ||
            (n.isFolder && Array.isArray(n.fileIds) && n.fileIds.some(function (fid) { return pgState.gitDiffSet.has(fid); }))
          )
        );
        let hotspotScore = 0;
        if (hasHotspotsLens) {
          if (n.isFolder && Array.isArray(n.fileIds)) {
            for (let k = 0; k < n.fileIds.length; k++) {
              const hs = pgState.hotspotScoreMap.get(n.fileIds[k]) || 0;
              if (hs > hotspotScore) hotspotScore = hs;
            }
          } else {
            hotspotScore = pgState.hotspotScoreMap.get(n.isSymbol && n.file ? n.file : n.id) || 0;
          }
        }
        let semanticScore = 0;
        if (hasSemanticHeat) {
          if (n.isFolder && Array.isArray(n.fileIds)) {
            for (let k = 0; k < n.fileIds.length; k++) {
              const ss = pgState.semanticScores.get(n.fileIds[k]) || 0;
              if (ss > semanticScore) semanticScore = ss;
            }
          } else {
            semanticScore = pgState.semanticScores.get(n.isSymbol && n.file ? n.file : n.id) || 0;
          }
        }

        const aiRank = hasAiSpotlight ? (pgState.aiSpotlightMap.get(n.id) || 0) : 0;

        let alpha = 1;
        if (hasBlastWave) {
          if (!isWaveNode) alpha *= 0.32;
        } else if (hasCycleLens && activeCycleNodes && activeCycleNodes.size > 0) {
          if (!isCycleNode) alpha *= (hasSingleActiveCycle ? 0.14 : (isOrphanNode ? 0.62 : 0.30));
        } else if (hasHotspotsLens) {
          if (hotspotScore <= 0 && !isSelected && !isHovered) alpha *= 0.38;
        } else if (hasPathLens && pgState.pathNodeSet && pgState.pathNodeSet.size > 0) {
          if (!isPathNode) alpha *= 0.32;
        } else if (hasAiSpotlight) {
          if (!aiRank && !isSelected && !isHovered) alpha *= 0.38;
        } else if (activeId && !isNeighbor && !isCartNode) {
          alpha *= 0.46;
        }
        if (hasQueryOrCluster && !matchesFilter) alpha *= 0.36;

        if (!renderedWebgl) {
          ctx.save();
          ctx.globalAlpha = alpha;

          if (n.isFolder) {
            const accentFocusHex = pgTheme.accent;
            const x0 = n._sx - n._bw * 0.5;
            const y0 = n._sy - n._bh * 0.5;
            pgDrawRoundedRectPath(ctx, x0, y0, n._bw, n._bh, 5 * cardScale);
            ctx.fillStyle = pgTheme.cardBg;
            ctx.fill();
            let cardBorderColor = pgTheme.cardBorder;
            let cardBorderWidth = 1.1;
            if (isWaveNode && typeof pgGetHopColor === 'function') {
              cardBorderColor = pgGetHopColor(waveHop);
              cardBorderWidth = waveHop === 0 ? 2.4 : 1.7;
            } else if (isCycleNode) {
              cardBorderColor = '#ef4444';
              cardBorderWidth = 2.1;
            } else if (hotspotScore > 0.15 && typeof pgGetHotspotColor === 'function') {
              cardBorderColor = pgGetHotspotColor(hotspotScore);
              cardBorderWidth = hotspotScore >= 0.65 ? 2.3 : 1.7;
            } else if (semanticScore > 0.15) {
              cardBorderColor = '#10b981';
              cardBorderWidth = 2.1;
            } else if (isPathNode) {
              cardBorderColor = accentFocusHex;
              cardBorderWidth = isPathEndpoint ? 2.4 : 1.8;
            } else if (isSelected || isHovered) {
              cardBorderColor = accentFocusHex;
              cardBorderWidth = 2.1;
            } else if (n.isFragile) {
              cardBorderColor = '#f59e0b';
            }
            ctx.lineWidth = cardBorderWidth;
            ctx.strokeStyle = cardBorderColor;
            ctx.stroke();

            if (isCartNode) {
              pgDrawRoundedRectPath(ctx, x0 - 2.5, y0 - 2.5, n._bw + 5, n._bh + 5, 6 * cardScale);
              ctx.strokeStyle = '#10b981';
              ctx.lineWidth = 1.6;
              ctx.stroke();
            }

            if (aiRank > 0) {
              pgDrawRoundedRectPath(ctx, x0 - 3, y0 - 3, n._bw + 6, n._bh + 6, 6 * cardScale);
              ctx.strokeStyle = accentFocusHex;
              ctx.lineWidth = 2.1;
              ctx.stroke();
            }

            // Left subsystem color stripe
            if (typeof ctx.clip === 'function') {
              ctx.save();
              pgDrawRoundedRectPath(ctx, x0, y0, n._bw, n._bh, 5 * cardScale);
              ctx.clip();
              ctx.fillStyle = color;
              ctx.fillRect(x0, y0, 3.5 * cardScale, n._bh);
              ctx.restore();
            }

            if (isDiffNode) {
              ctx.beginPath();
              ctx.arc(x0 + n._bw - 6 * cardScale, y0 + 6 * cardScale, 3.2, 0, Math.PI * 2);
              ctx.fillStyle = '#f59e0b';
              ctx.fill();
            }

            if (cardScale >= 0.56) {
              const titleFont = Math.max(9, Math.round(10.5 * cardScale));
              const subFont = Math.max(8, Math.round(9 * cardScale));
              ctx.textAlign = 'left';
              ctx.textBaseline = 'middle';
              ctx.font = '700 ' + titleFont + 'px -apple-system, BlinkMacSystemFont, "Inter", system-ui, sans-serif';
              ctx.fillStyle = pgTheme.textMain;
              let titleTxt = String(n.label || '');
              const maxTextW = Math.max(24, n._bw - 15 * cardScale);
              if (ctx.measureText(titleTxt).width > maxTextW) {
                while (titleTxt.length > 3 && ctx.measureText(titleTxt + '…').width > maxTextW) {
                  titleTxt = titleTxt.slice(0, -1);
                }
                titleTxt += '…';
              }
              ctx.fillText(titleTxt, x0 + 9 * cardScale, n._sy - 5.5 * cardScale);

              ctx.font = '500 ' + subFont + 'px -apple-system, BlinkMacSystemFont, "Inter", system-ui, sans-serif';
              ctx.fillStyle = pgTheme.textSub;
              const metaTxt = L(n.filesCount + ' ф.', n.filesCount + ' f.') +
                (n.godCount > 0 ? L(' · ХАБ', ' · HUB') : '') +
                (n.fragileCount > 0 ? ' · !' : '');
              ctx.fillText(metaTxt, x0 + 9 * cardScale, n._sy + 7 * cardScale);
            }
            if (isLayered && n._detachedFromLayer && typeof n._tier === 'number') {
              const dCol = (pgState.layeredColumns || []).find(function (c) { return c.tier === n._tier; });
              if (dCol) {
                const dPal = pgGetLayerRolePalette(dCol.role, dCol.index);
                const dTxt = isRu() ? dCol.shortRu : dCol.shortEn;
                const dFont = Math.max(8, Math.round(8.5 * uiScale));
                ctx.save();
                ctx.font = '700 ' + dFont + 'px -apple-system, BlinkMacSystemFont, "Inter", system-ui, sans-serif';
                const dW = Math.max(22, ctx.measureText(dTxt).width + 10 * uiScale);
                const dH = Math.round(13 * uiScale);
                const dX = x0 + n._bw - dW + 4;
                const dY = y0 - dH * 0.65;
                pgDrawRoundedRectPath(ctx, dX, dY, dW, dH, dH * 0.5);
                ctx.fillStyle = 'rgba(' + pgTheme.cardBgRgb + ', 0.96)';
                ctx.fill();
                ctx.strokeStyle = 'rgba(' + dPal.accentRgb + ', 0.72)';
                ctx.lineWidth = 1;
                ctx.stroke();
                ctx.fillStyle = dPal.accentHex;
                ctx.textAlign = 'center';
                ctx.textBaseline = 'middle';
                ctx.fillText(dTxt, dX + dW * 0.5, dY + dH * 0.5 + 0.4);
                ctx.restore();
              }
            }
            ctx.restore();
            continue;
          }

          if (isWaveNode && typeof pgGetHopColor === 'function') {
            ctx.beginPath();
            ctx.arc(n._sx, n._sy, n._sr + (waveHop === 0 ? 4.4 : 3.2), 0, Math.PI * 2);
            ctx.strokeStyle = pgGetHopColor(waveHop);
            ctx.lineWidth = waveHop === 0 ? 2.4 : 1.7;
            ctx.stroke();
          } else if (isCycleNode) {
            ctx.beginPath();
            ctx.arc(n._sx, n._sy, n._sr + 3.6, 0, Math.PI * 2);
            ctx.strokeStyle = '#f04848';
            ctx.lineWidth = 2.0;
            ctx.stroke();
          } else if (hasCycleLens && isOrphanNode) {
            ctx.save();
            ctx.setLineDash([2.5, 2.5]);
            ctx.beginPath();
            ctx.arc(n._sx, n._sy, n._sr + 3.2, 0, Math.PI * 2);
            ctx.strokeStyle = '#94a3b8';
            ctx.lineWidth = 1.4;
            ctx.stroke();
            ctx.restore();
          } else if (isPathNode) {
            ctx.beginPath();
            ctx.arc(n._sx, n._sy, n._sr + (isPathEndpoint ? 4.5 : 3.2), 0, Math.PI * 2);
            ctx.strokeStyle = pgTheme.accent;
            ctx.lineWidth = isPathEndpoint ? 2.4 : 1.7;
            ctx.stroke();
          } else if (hotspotScore > 0.12 && typeof pgGetHotspotColor === 'function') {
            ctx.beginPath();
            ctx.arc(n._sx, n._sy, n._sr + 2.4 + hotspotScore * 3.2, 0, Math.PI * 2);
            ctx.strokeStyle = pgGetHotspotColor(hotspotScore);
            ctx.lineWidth = hotspotScore >= 0.65 ? 2.3 : 1.5;
            ctx.stroke();
          }

          if (semanticScore > 0.12) {
            ctx.beginPath();
            ctx.arc(n._sx, n._sy, n._sr + 3.5 + semanticScore * 2.5, 0, Math.PI * 2);
            ctx.strokeStyle = '#10b981';
            ctx.lineWidth = 2.0;
            ctx.stroke();
          }

          if (n.isFragile) {
            ctx.beginPath();
            ctx.arc(n._sx, n._sy, n._sr + 2.5, 0, Math.PI * 2);
            ctx.strokeStyle = '#ff453a';
            ctx.lineWidth = 1.6;
            ctx.stroke();
          }

          if (isCartNode) {
            ctx.beginPath();
            ctx.arc(n._sx, n._sy, n._sr + 5.2, 0, Math.PI * 2);
            ctx.strokeStyle = '#30d158';
            ctx.lineWidth = 1.8;
            ctx.stroke();
          }

          const isLightTheme = pgTheme.isLight;
          if (isSelected || isHovered || n.hop === 0) {
            ctx.beginPath();
            ctx.arc(n._sx, n._sy, n._sr + (isSelected ? 4.0 : 2.8), 0, Math.PI * 2);
            ctx.strokeStyle = isSelected ? pgTheme.accent : pgTheme.textMain;
            ctx.lineWidth = isSelected ? 2.1 : 1.4;
            ctx.stroke();
          }

          const fillNodeColor = (hotspotScore >= 0.45 && typeof pgGetHotspotColor === 'function')
            ? pgGetHotspotColor(hotspotScore)
            : color;
              if (n.isSymbol && n.kind === 'class') {
              const rs = n._sr * 1.12;
              ctx.beginPath();
              ctx.moveTo(n._sx, n._sy - rs);
              ctx.lineTo(n._sx + rs, n._sy);
              ctx.lineTo(n._sx, n._sy + rs);
              ctx.lineTo(n._sx - rs, n._sy);
              ctx.closePath();
              ctx.fillStyle = fillNodeColor;
              ctx.fill();
            } else {
              ctx.beginPath();
              ctx.arc(n._sx, n._sy, n._sr, 0, Math.PI * 2);
              ctx.fillStyle = fillNodeColor;
              ctx.fill();
            }

          if (n.isSymbol && n.isExternal) {
            ctx.save();
            ctx.setLineDash([2.2, 2.2]);
            ctx.strokeStyle = isLightTheme ? 'rgba(9, 9, 11, 0.45)' : 'rgba(255, 255, 255, 0.55)';
            ctx.lineWidth = 1.1;
            ctx.stroke();
            ctx.restore();
          } else if (n.isGod) {
            ctx.strokeStyle = isLightTheme ? 'rgba(9, 9, 11, 0.65)' : 'rgba(255,255,255,0.78)';
            ctx.lineWidth = 1.1;
            ctx.stroke();
          }

          if (aiRank > 0) {
            ctx.beginPath();
            ctx.arc(n._sx, n._sy, n._sr + 4.8, 0, Math.PI * 2);
            ctx.strokeStyle = '#f04848';
            ctx.lineWidth = 2.1;
            ctx.stroke();
          }

          if (isDiffNode) {
            ctx.beginPath();
            ctx.arc(n._sx + n._sr * 0.78, n._sy - n._sr * 0.78, 2.7, 0, Math.PI * 2);
            ctx.fillStyle = '#ff9f0a';
            ctx.fill();
          }
          if (isLayered && n._detachedFromLayer && typeof n._tier === 'number') {
            const dCol = (pgState.layeredColumns || []).find(function (c) { return c.tier === n._tier; });
            if (dCol) {
              const dPal = pgGetLayerRolePalette(dCol.role, dCol.index);
              const dTxt = isRu() ? dCol.shortRu : dCol.shortEn;
              const dFont = Math.max(7.5, Math.round(8 * uiScale));
              ctx.font = '700 ' + dFont + 'px -apple-system, BlinkMacSystemFont, "Inter", system-ui, sans-serif';
              const dW = Math.max(18, ctx.measureText(dTxt).width + 8 * uiScale);
              const dH = Math.round(12 * uiScale);
              const dX = n._sx - dW * 0.5;
              const dY = n._sy - n._sr - dH - 3;
              pgDrawRoundedRectPath(ctx, dX, dY, dW, dH, Math.round(3 * uiScale));
              ctx.fillStyle = 'rgba(' + pgTheme.cardBgRgb + ', 0.96)';
              ctx.fill();
              ctx.strokeStyle = 'rgba(' + dPal.accentRgb + ', 0.70)';
              ctx.lineWidth = 1;
              ctx.stroke();
              ctx.fillStyle = dPal.accentHex;
              ctx.textAlign = 'center';
              ctx.textBaseline = 'middle';
              ctx.fillText(dTxt, n._sx, dY + dH * 0.5 + 0.4);
            }
          }
          ctx.restore();
        } else if (n.isFolder) {
          continue;
        }

        if (aiRank > 0) {
          ctx.save();
          if (renderedWebgl) {
            ctx.beginPath();
            ctx.arc(n._sx, n._sy, n._sr + 4.8, 0, Math.PI * 2);
            ctx.strokeStyle = '#f04848';
            ctx.lineWidth = 2.1;
            ctx.stroke();
          }
          const bx = n._sx + n._sr * 0.85;
          const by = n._sy - n._sr * 0.85;
          ctx.beginPath();
          ctx.arc(bx, by, 6.2, 0, Math.PI * 2);
          ctx.fillStyle = '#f04848';
          ctx.fill();
          ctx.strokeStyle = '#121316';
          ctx.lineWidth = 1.2;
          ctx.stroke();
          ctx.font = '700 8.5px -apple-system, BlinkMacSystemFont, "Inter", system-ui, sans-serif';
          ctx.fillStyle = '#ffffff';
          ctx.textAlign = 'center';
          ctx.textBaseline = 'middle';
          ctx.fillText(String(aiRank), bx, by + 0.4);
          ctx.restore();
        }

        const cycleStepNum = (hasSingleActiveCycle && isCycleNode && pgState.activeCycleStepMap)
          ? (pgState.activeCycleStepMap.get(n.id) || 0)
          : 0;
        if (cycleStepNum > 0 && !aiRank) {
          ctx.save();
          const isLightBadge = pgIsLightTheme();
          if (renderedWebgl) {
            ctx.beginPath();
            ctx.arc(n._sx, n._sy, n._sr + 4.4, 0, Math.PI * 2);
            ctx.strokeStyle = '#f04848';
            ctx.lineWidth = 2.2;
            ctx.stroke();
          }
          const badgeR = Math.max(6.8, Math.min(8.4, 6.4 * uiScale));
          const bx = n._sx + n._sr * 0.88 + 1.5;
          const by = n._sy - n._sr * 0.88 - 1.5;
          ctx.beginPath();
          ctx.arc(bx, by, badgeR, 0, Math.PI * 2);
          ctx.fillStyle = '#f04848';
          ctx.fill();
          ctx.strokeStyle = isLightBadge ? '#ffffff' : '#121316';
          ctx.lineWidth = 1.4;
          ctx.stroke();
          ctx.font = '700 ' + Math.max(8, Math.round(8.6 * uiScale)) + 'px -apple-system, BlinkMacSystemFont, "Inter", system-ui, sans-serif';
          ctx.fillStyle = '#ffffff';
          ctx.textAlign = 'center';
          ctx.textBaseline = 'middle';
          ctx.fillText(String(cycleStepNum), bx, by + 0.4);
          ctx.restore();
        }

        const isLensForceLabel = Boolean(
          aiRank > 0 ||
          (hasBlastWave && waveHop === 0) ||
          isPathEndpoint ||
          (hasCycleLens && isCycleNode) ||
          (hasHotspotsLens && hotspotScore >= 0.65) ||
          (hasSemanticHeat && semanticScore >= 0.72)
        );
        const isAlwaysLabel = isHovered || isSelected || n.hop === 0 || isLensForceLabel;
        const isZoomReveal = scale >= 1.25 || lodTier === 2;
        const isActiveNeighborLabel = Boolean(activeId && isNeighbor);
        const isHubCandidate = Boolean(n.isGod || Number(n.inDeg || 0) >= 3 || (Number(n.inDeg || 0) + Number(n.outDeg || 0)) >= 5);
        const isToggleLabel = showLabels && (
          isZoomReveal ||
          isActiveNeighborLabel ||
          isHubCandidate ||
          isSymbolsView ||
          (hasSearch && matchesFilter) ||
          isPathNode ||
          (hasBlastWave && waveHop === 1) ||
          semanticScore > 0.25 ||
          hotspotScore > 0.35
        );
        if ((isAlwaysLabel || isToggleLabel) && alpha > 0.25) {
          const priority = isHovered ? 5000
            : isSelected ? 4000
            : isPathEndpoint ? 3600
            : (hasSingleActiveCycle && isCycleNode) ? (3560 - Math.min(40, cycleStepNum))
            : (semanticScore >= 0.7) ? (3450 + Math.round(semanticScore * 100))
            : (hasBlastWave && waveHop === 0) ? 3400
            : (hotspotScore >= 0.55) ? (3100 + Math.round(hotspotScore * 100))
            : n.hop === 0 ? 3000
            : isCycleNode ? 2500
            : (hasSearch && matchesFilter) ? (2200 + Number(n.inDeg || 0))
            : isActiveNeighborLabel ? (1900 + Number(n.inDeg || 0) * 3)
            : n.isGod ? (1600 + Number(n.inDeg || 0) * 3)
            : (1000 + Number(n.inDeg || 0) * 2 + Number(n.outDeg || 0));
          let subCaption = '';
          if (lodTier === 2) {
            if (semanticScore > 0.2) subCaption = Math.round(semanticScore * 100) + '% GPU';
            else if (hotspotScore > 0.2) subCaption = (pgState.churnByFile[n.id] || 0) + 'c';
            else if (n.isSymbol && n.startLine) subCaption = ':L' + n.startLine;
            else if (n.lines > 0) subCaption = n.lines + 'L';
          }
          labelCandidates.push({
            node: n,
            priority,
            subCaption,
            force: isHovered || isSelected || n.hop === 0 || isPathEndpoint || (hasBlastWave && waveHop === 0) || (hasSingleActiveCycle && isCycleNode)
          });
        }
      }

      // Draw non-overlapping labels above all dots with crisp pill backdrop & anti-collision budget
      if (labelCandidates.length > 0) {
        labelCandidates.sort(function (a, b) {
          return b.priority - a.priority;
        });
        const lblFontPx = Math.max(9.5, Math.round(10.5 * uiScale));
        const subFontPx = Math.max(8, Math.round(8.8 * uiScale));
        const lblLineH = Math.round(14 * uiScale);
        ctx.save();
        ctx.font = '600 ' + lblFontPx + 'px -apple-system, BlinkMacSystemFont, "Inter", system-ui, sans-serif';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'top';
        ctx.lineJoin = 'round';
        ctx.lineWidth = 3;
        const isLightTheme = pgTheme.isLight;
        const pillBg = 'rgba(' + pgTheme.cardBgRgb + ', ' + (isLightTheme ? '0.92' : '0.90') + ')';
        const pillBorder = 'rgba(' + pgTheme.borderRgb + ', ' + (isLightTheme ? '0.26' : '0.22') + ')';
        const pillBorderSel = 'rgba(' + pgTheme.accentRgb + ', 0.72)';
        const fillColor = pgTheme.textMain;
        const placedBoxes = [];
        const maxLabelsDraw = renderedWebgl ? 120 : (scale >= 1.25 ? 80 : 32);

        for (let i = 0; i < labelCandidates.length && placedBoxes.length < maxLabelsDraw; i++) {
          const item = labelCandidates[i];
          const n = item.node;
          const lblTxt = String(n._displayLabel || n.label || '');
          const tw = Math.min(200 * uiScale, ctx.measureText(lblTxt).width);
          const padX = 5;
          const padY = 2;
          const totalH = lblLineH + (item.subCaption ? Math.round(10 * uiScale) : 0);
          // Try below node first, then above, then right/left to maximize readable labels without overlap
          const offsets = [
            { dx: 0, dy: n._sr + 4, align: 'center' },
            { dx: 0, dy: -(n._sr + totalH + 4), align: 'center' },
            { dx: n._sr + tw * 0.5 + 8, dy: -totalH * 0.5, align: 'center' },
            { dx: -(n._sr + tw * 0.5 + 8), dy: -totalH * 0.5, align: 'center' },
          ];
          let chosen = null;
          for (let oi = 0; oi < offsets.length; oi++) {
            const off = offsets[oi];
            const lx = n._sx + off.dx;
            const ly = n._sy + off.dy;
            const box = {
              x1: lx - tw * 0.5 - padX,
              y1: ly - padY,
              x2: lx + tw * 0.5 + padX,
              y2: ly + totalH + padY
            };
            if (box.y1 < 34 * uiScale || box.y2 > h - 26 * uiScale) {
              if (!item.force) continue;
            }
            let overlaps = false;
            for (let b = 0; b < placedBoxes.length; b++) {
              const p = placedBoxes[b];
              if (box.x1 < p.x2 + 2 && box.x2 + 2 > p.x1 && box.y1 < p.y2 + 2 && box.y2 + 2 > p.y1) {
                overlaps = true;
                break;
              }
            }
            if (!overlaps) {
              chosen = { lx, ly, box };
              break;
            }
          }
          if (!chosen && item.force) {
            const lx = n._sx;
            const ly = n._sy + n._sr + 4;
            chosen = {
              lx,
              ly,
              box: { x1: lx - tw * 0.5 - padX, y1: ly - padY, x2: lx + tw * 0.5 + padX, y2: ly + totalH + padY }
            };
          }
          if (!chosen) continue;

          placedBoxes.push(chosen.box);
          const isFocusLbl = n.id === pgState.selectedNodeId || n.id === pgState.hoveredNodeId;
          pgDrawRoundedRectPath(ctx, chosen.box.x1, chosen.box.y1, chosen.box.x2 - chosen.box.x1, chosen.box.y2 - chosen.box.y1, 3.5);
          ctx.fillStyle = pillBg;
          ctx.fill();
          ctx.strokeStyle = isFocusLbl ? pillBorderSel : pillBorder;
          ctx.lineWidth = isFocusLbl ? 1.2 : 0.8;
          ctx.stroke();

          ctx.fillStyle = fillColor;
          ctx.fillText(lblTxt, chosen.lx, chosen.ly + 0.5);
          if (item.subCaption) {
            ctx.save();
            ctx.font = '500 ' + subFontPx + 'px -apple-system, BlinkMacSystemFont, "Inter", system-ui, sans-serif';
            ctx.fillStyle = pgTheme.textSub;
            ctx.fillText(item.subCaption, chosen.lx, chosen.ly + Math.round(12 * uiScale));
            ctx.restore();
          }
        }
        ctx.restore();
      }

      if (deferredLayeredHeaders) {
        const {
          cols,
          sortedOrder,
          colScreenXs,
          laneBounds,
          colStepScreen,
          headerY,
          headerH,
          focusTier,
        } = deferredLayeredHeaders;
        const isLightTheme = pgTheme.isLight;
        ctx.save();
        ctx.fillStyle = 'rgba(' + pgTheme.stageBgRgb + ', ' + (isLightTheme ? '0.92' : '0.90') + ')';
        ctx.fillRect(0, 0, w, headerY + headerH + 4);
        const hdrFontPx = Math.max(9.5, Math.round(10 * uiScale));
        ctx.font = '700 ' + hdrFontPx + 'px -apple-system, BlinkMacSystemFont, "Inter", system-ui, sans-serif';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';

        if (cols.length > 1 && colStepScreen < 28) {
          const firstCx = colScreenXs[sortedOrder[0]];
          const lastCx = colScreenXs[sortedOrder[sortedOrder.length - 1]];
          const midX = (firstCx + lastCx) * 0.5;
          const summaryTxt = isRu() ? 'Входы / UI  →  Ядро / Хабы' : 'Entries / UI  →  Core / Hubs';
          const chipW = Math.min(220 * uiScale, ctx.measureText(summaryTxt).width + 20 * uiScale);
          pgDrawRoundedRectPath(ctx, midX - chipW * 0.5, headerY, chipW, headerH, Math.round(4 * uiScale));
          ctx.fillStyle = 'rgba(' + pgTheme.cardBgRgb + ', 0.96)';
          ctx.fill();
          ctx.strokeStyle = 'rgba(' + pgTheme.borderRgb + ', ' + (isLightTheme ? '0.26' : '0.24') + ')';
          ctx.lineWidth = 1;
          ctx.stroke();
          ctx.fillStyle = pgTheme.textMain;
          ctx.fillText(summaryTxt, midX, headerY + headerH * 0.5 + 0.5);
        } else {
          for (let pos = 0; pos < sortedOrder.length; pos++) {
            const c = sortedOrder[pos];
            const col = cols[c];
            const lb = laneBounds[c];
            if (lb.right < -20 || lb.left > w + 20) continue;
            const pal = pgGetLayerRolePalette(col.role, c);
            const isActiveFilter = pgState.activeLayerTier === col.tier;
            const isFocused = focusTier === col.tier;
            const maxPillW = Math.max(26, lb.width - 8);
            const dotExtra = Math.round(12 * uiScale);
            const clearExtra = isActiveFilter ? Math.round(12 * uiScale) : 0;

            const fullLbl = (isRu() ? col.labelRu : col.labelEn) + ' · ' + col.count;
            const shortLbl = (isRu() ? col.shortRu : col.shortEn) + ' · ' + col.count;
            const microLbl = (col.role === 'mid') ? String(c + 1) : (isRu() ? col.shortRu : col.shortEn);
            const padText = Math.round(16 * uiScale) + dotExtra + clearExtra;

            let lblText = fullLbl;
            if (ctx.measureText(fullLbl).width + padText > maxPillW) {
              lblText = shortLbl;
              if (ctx.measureText(shortLbl).width + padText > maxPillW) {
                lblText = microLbl;
              }
            }

            const measuredW = ctx.measureText(lblText).width + padText;
            const pillW = Math.min(maxPillW, Math.max(28, measuredW));
            const minX = Math.max(4, lb.left + 4);
            const maxX = Math.min(w - pillW - 4, lb.right - pillW - 4);
            const pillX = minX <= maxX
              ? Math.max(minX, Math.min(maxX, colScreenXs[c] - pillW * 0.5))
              : Math.max(4, Math.min(w - pillW - 4, colScreenXs[c] - pillW * 0.5));

            pgDrawRoundedRectPath(ctx, pillX, headerY, pillW, headerH, Math.round(4 * uiScale));
            if (isLightTheme) {
              if (isActiveFilter) {
                ctx.fillStyle = pgTheme.activeBg;
              } else if (isFocused) {
                ctx.fillStyle = pgTheme.cardBg;
              } else {
                ctx.fillStyle = 'rgba(' + pgTheme.cardBgRgb + ', 0.94)';
              }
              ctx.fill();
              ctx.strokeStyle = isActiveFilter
                ? pgTheme.activeBg
                : (isFocused ? ('rgba(' + pal.accentRgb + ', 0.78)') : ('rgba(' + pgTheme.borderRgb + ', 0.24)'));
            } else {
              if (isActiveFilter) {
                ctx.fillStyle = pgTheme.activeBg;
              } else if (isFocused) {
                ctx.fillStyle = pgTheme.cardBg;
              } else {
                ctx.fillStyle = 'rgba(' + pgTheme.cardBgRgb + ', 0.96)';
              }
              ctx.fill();
              if (isActiveFilter) {
                ctx.fillStyle = 'rgba(' + pal.accentRgb + ', 0.20)';
                ctx.fill();
              }
              ctx.strokeStyle = (isActiveFilter || isFocused)
                ? ('rgba(' + pal.accentRgb + ', 0.78)')
                : ('rgba(' + pal.accentRgb + ', 0.28)');
            }
            ctx.lineWidth = isActiveFilter ? 1.5 : 1;
            ctx.stroke();

            const cy = headerY + headerH * 0.5;
            if (pillW >= 40) {
              ctx.beginPath();
              ctx.arc(pillX + Math.round(9 * uiScale), cy, Math.max(2.6, 3 * uiScale), 0, Math.PI * 2);
              ctx.fillStyle = pal.accentHex;
              ctx.fill();
            }
            const textCenterX = pillX + (pillW >= 40 ? (dotExtra * 0.45) : 0) + (pillW - clearExtra) * 0.5;
            ctx.fillStyle = isActiveFilter
              ? pgTheme.activeInk
              : (isFocused ? pgTheme.textMain : pgTheme.textSub);
            ctx.fillText(lblText + (isActiveFilter ? ' ×' : ''), textCenterX, cy + 0.5);

            pgState.layerHeaderRects.push({
              tier: col.tier,
              index: col.index,
              x: pillX,
              y: headerY,
              w: pillW,
              h: headerH,
              labelRu: col.labelRu,
              labelEn: col.labelEn,
              count: col.count,
              role: col.role
            });
          }
        }
        ctx.restore();
      }

      const shouldShowMinimap = pgState.showMinimap && (pgState.minimapUserOverride || !isMacro || nodes.length > 14);
      if (shouldShowMinimap && typeof pgDrawMinimap === 'function') {
        pgDrawMinimap(ctx, w, h);
      } else {
        pgState.minimapRect = null;
      }

      if (typeof pgPositionAiMapCallout === 'function') {
        pgPositionAiMapCallout();
      }

      ctx.restore();
    }

    function pgFindNodeAtScreen(sx, sy) {
      const scale = pgState.camScale || 1;
      if (pgState.nodes.length >= 100 && typeof pgFindNodeQuadtree === 'function') {
        if (!pgState.spatialTree && typeof pgBuildQuadtree === 'function') {
          pgState.spatialTree = pgBuildQuadtree(pgState.nodes);
        }
        if (pgState.spatialTree) {
          const wPos = pgScreenToWorld(sx, sy);
          return pgFindNodeQuadtree(pgState.spatialTree, wPos.x, wPos.y, sx, sy, scale);
        }
      }
      let best = null;
      let bestDist = Infinity;
      for (let i = pgState.nodes.length - 1; i >= 0; i--) {
        const n = pgState.nodes[i];
        const pt = pgWorldToScreen(n.x, n.y);
        if (n.isFolder && n._bw > 0 && n._bh > 0) {
          const hw = n._bw * 0.5 + 4;
          const hh = n._bh * 0.5 + 4;
          const dx = sx - pt.x;
          const dy = sy - pt.y;
          if (Math.abs(dx) <= hw && Math.abs(dy) <= hh) {
            const d = Math.sqrt(dx * dx + dy * dy);
            if (d < bestDist) {
              best = n;
              bestDist = d;
            }
          }
          continue;
        }
        const hitRadius = Math.max(7, pgGetNodeScreenRadius(n, scale) + 5);
        const dx = sx - pt.x;
        const dy = sy - pt.y;
        const d = Math.sqrt(dx * dx + dy * dy);
        if (d <= hitRadius && d < bestDist) {
          best = n;
          bestDist = d;
        }
      }
      return best;
    }

    function pgFindEdgeBadgeAtScreen(sx, sy) {
      const rects = Array.isArray(pgState.edgeBadgeRects) ? pgState.edgeBadgeRects : [];
      const pad = 3;
      for (let i = rects.length - 1; i >= 0; i--) {
        const r = rects[i];
        if (sx >= r.x - pad && sx <= r.x + r.w + pad && sy >= r.y - pad && sy <= r.y + r.h + pad) {
          return r;
        }
      }
      return null;
    }

    function pgFormatLinksCount(count) {
      const n = Math.max(0, Math.round(Number(count) || 0));
      const mod100 = n % 100;
      const mod10 = n % 10;
      let ruWord = 'связей';
      if (mod100 < 11 || mod100 > 14) {
        if (mod10 === 1) ruWord = 'связь';
        else if (mod10 >= 2 && mod10 <= 4) ruWord = 'связи';
      }
      return L(n + ' ' + ruWord, n + (n === 1 ? ' link' : ' links'));
    }

    function pgPositionHoverTooltip(tip, sx, sy) {
      tip.style.left = '0px';
      tip.style.top = '0px';
      tip.style.display = 'block';
      const stageW = Math.max(200, pgState.width || 400);
      const stageH = Math.max(160, pgState.height || 300);
      const tipW = Math.min(stageW - 20, Math.max(80, Number(tip.offsetWidth) || 260));
      const tipH = Math.max(24, Number(tip.offsetHeight) || 28);
      let left = sx + 12;
      if (left + tipW > stageW - 10) {
        left = sx - tipW - 12;
      }
      const maxLeft = Math.max(10, stageW - tipW - 10);
      const maxTop = Math.max(10, stageH - tipH - 10);
      let top = sy - tipH - 8;
      if (top < 10) top = sy + 14;
      tip.style.left = Math.min(maxLeft, Math.max(10, left)) + 'px';
      tip.style.top = Math.min(maxTop, Math.max(10, top)) + 'px';
    }

    function pgUpdateEdgeBadgeTooltip(badge, sx, sy) {
      const tip = document.getElementById('pgHoverTooltip');
      if (!tip) return;
      if (!badge) {
        tip.style.display = 'none';
        return;
      }
      const kindLabel = badge.kind === 'doc'
        ? L('док/конфиг', 'doc/config')
        : L('импорт кода', 'code imports');
      const dirLabel = badge.dir === 'in'
        ? L('входящие', 'incoming')
        : (badge.dir === 'out' ? L('исходящие', 'outgoing') : '');
      const meta = dirLabel ? (kindLabel + ' · ' + dirLabel) : kindLabel;
      tip.textContent = badge.sourceLabel + ' → ' + badge.targetLabel + ' · ' + pgFormatLinksCount(badge.weight) + ' (' + meta + ')';
      pgPositionHoverTooltip(tip, sx, sy);
    }

    function pgUpdateHoverTooltip(node, sx, sy) {
      const tip = document.getElementById('pgHoverTooltip');
      if (!tip) return;
      if (!node) {
        tip.style.display = 'none';
        return;
      }
      const inCount = Number(node.inDeg || 0);
      const outCount = Number(node.outDeg || 0);
      if (node.isFolder) {
        tip.textContent = node.label + '  · ' + L(node.filesCount + ' файлов', node.filesCount + ' files') + '  (← ' + inCount + ' · → ' + outCount + ')';
      } else if (node.isSymbol) {
        tip.textContent = 'ƒ ' + node.label + ' [' + (node.kind || 'fn') + '] · ' + (node.file || '') + ':' + (node.startLine || 1) + '  (← ' + inCount + ' · → ' + outCount + ')';
      } else {
        const churnCnt = pgState.churnByFile && pgState.churnByFile[node.id] ? pgState.churnByFile[node.id] : 0;
        const relStr = node.isFragile ? (' · ! ' + node.reliabilityPercent + '%') : '';
        const churnStr = (pgState.lens === 'hotspots' && churnCnt > 0) ? (' · ' + churnCnt + 'c') : '';
        tip.textContent = node.id + '  (← ' + inCount + ' · → ' + outCount + relStr + churnStr + ')';
      }
      pgPositionHoverTooltip(tip, sx, sy);
    }

    function pgRenderToolbarAndStats() {
      const data = pgState.graphData;
      const statsEl = document.getElementById('pgStatsPill');
      const wsBadge = document.getElementById('pgProjectBadge');
      const foldersBtn = document.getElementById('pgLevelFoldersBtn');
      const filesBtn = document.getElementById('pgLevelFilesBtn');
      const symbolsBtn = document.getElementById('pgLevelSymbolsBtn');
      const layeredBtn = document.getElementById('pgLayoutLayeredBtn');
      const forceBtn = document.getElementById('pgLayoutForceBtn');
      const globalBtn = document.getElementById('pgModeGlobalBtn');
      const localBtn = document.getElementById('pgModeLocalBtn');
      const testsBtn = document.getElementById('pgToggleTestsBtn');
      const docsBtn = document.getElementById('pgToggleDocsBtn');
      const labelsBtn = document.getElementById('pgToggleLabelsBtn');
      const hullsBtn = document.getElementById('pgToggleHullsBtn');
      const bundlingBtn = document.getElementById('pgToggleBundlingBtn');
      const minimapBtn = document.getElementById('pgToggleMinimapBtn');
      const webglBtn = document.getElementById('pgToggleWebglBtn');
      const worktreesBtn = document.getElementById('pgToggleWorktreesBtn');
      const semBtn = document.getElementById('pgSemanticSearchBtn');
      const limitSel = document.getElementById('pgLimitSelect');
      const depthSel = document.getElementById('pgDepthSelect');

      if (wsBadge) {
        wsBadge.textContent = (data && data.workspaceName)
          ? data.workspaceName
          : (pgState.workspaceRoot ? (pgWsBasename(pgState.workspaceRoot) || pgState.workspaceRoot) : getSelectedWorkspaceDisplayName());
      }
      pgRenderWorkspaceSelect();
      if (statsEl) {
        if (data && data.ok) {
          const nCount = Number(data.shownNodes || 0);
          const eCount = Number(data.shownEdges || 0);
          if (data.isSymbolsView) {
            statsEl.textContent = L(nCount + ' символов · ' + eCount + ' вызовов', nCount + ' symbols · ' + eCount + ' calls');
          } else if (data.isMacro) {
            statsEl.textContent = L(nCount + ' папок · ' + eCount + ' связей', nCount + ' folders · ' + eCount + ' links');
          } else {
            statsEl.textContent = L(nCount + ' узлов · ' + eCount + ' связей', nCount + ' nodes · ' + eCount + ' edges');
          }
        } else {
          statsEl.textContent = L('0 узлов · 0 связей', '0 nodes · 0 edges');
        }
      }
      const isSymbolsView = Boolean(pgState.viewLevel === 'symbols' || data?.isSymbolsView);
      const isFilesEffective = !isSymbolsView && (pgState.viewLevel === 'files' || pgState.mode === 'local' || Boolean(pgState.drillFolder));
      if (foldersBtn) {
        foldersBtn.classList.toggle('active', !isFilesEffective && !isSymbolsView);
        foldersBtn.disabled = false;
      }
      if (filesBtn) filesBtn.classList.toggle('active', isFilesEffective);
      if (symbolsBtn) {
        symbolsBtn.classList.toggle('active', isSymbolsView);
      }
      if (layeredBtn) layeredBtn.classList.toggle('active', pgState.layoutMode === 'layered');
      if (forceBtn) forceBtn.classList.toggle('active', pgState.layoutMode === 'force');
      if (globalBtn) globalBtn.classList.toggle('active', pgState.mode === 'global');
      if (localBtn) localBtn.classList.toggle('active', pgState.mode === 'local');
      if (testsBtn) testsBtn.classList.toggle('active', pgState.includeTests);
      if (docsBtn) docsBtn.classList.toggle('active', pgState.includeDocs);
      if (labelsBtn) {
        labelsBtn.classList.toggle('active', pgState.showLabels);
        labelsBtn.disabled = !isFilesEffective && !isSymbolsView;
      }
      if (hullsBtn) {
        hullsBtn.classList.toggle('active', pgState.showHulls);
        hullsBtn.disabled = (!isFilesEffective && !isSymbolsView) || pgState.layoutMode !== 'force';
      }
      if (bundlingBtn) {
        bundlingBtn.classList.toggle('active', pgState.edgeBundling);
      }
      if (minimapBtn) {
        minimapBtn.classList.toggle('active', pgState.showMinimap);
      }
      if (webglBtn) {
        const isGlOn = Boolean(pgState.webglActive || pgState.renderMode === 'webgl2');
        webglBtn.classList.toggle('active', isGlOn);
      }
      if (worktreesBtn) {
        worktreesBtn.classList.toggle('active', Boolean(pgState.includeWorktrees));
      }
      if (semBtn) {
        semBtn.classList.toggle('active', pgState.semanticSearchEnabled);
      }
      if (limitSel) {
        limitSel.value = String(pgState.maxNodes || 220);
        limitSel.disabled = pgState.mode === 'local' || isSymbolsView;
        limitSel.style.display = isSymbolsView ? 'none' : '';
      }
      if (depthSel) {
        depthSel.value = String(pgState.depth);
        depthSel.disabled = pgState.mode !== 'local';
      }
      const alignBtn = document.getElementById('pgAlignLayersBtn');
      if (alignBtn) {
        alignBtn.disabled = pgState.layoutMode !== 'layered';
      }
      if (typeof pgRenderLensToolbarBadges === 'function') {
        pgRenderLensToolbarBadges();
      }
    }

    function pgRenderClusterPills() {
      const bar = document.getElementById('pgClusterPills');
      if (!bar) return;
      const clusters = Array.isArray(pgState.graphData?.clusters) ? pgState.graphData.clusters : [];
      const isSymbolsView = Boolean(pgState.viewLevel === 'symbols' || pgState.graphData?.isSymbolsView);
      const hasLayerFilter = pgState.layoutMode === 'layered' && pgState.activeLayerTier !== null;
      if (!clusters.length && !pgState.drillFolder && pgState.mode !== 'local' && !isSymbolsView && !hasLayerFilter) {
        bar.innerHTML = '';
        bar.style.display = 'none';
        return;
      }
      bar.style.display = 'flex';
      let html = '';
      if (isSymbolsView) {
        html += '<button type="button" class="pg-breadcrumb-chip" data-action="pgExitSymbolsLevel" data-arg="folders" title="' + L('Вернуться к уровню папок', 'Back to folders level') + '">' +
          '← ' + L('Папки', 'Folders') + '</button>';
        html += '<button type="button" class="pg-breadcrumb-chip" data-action="pgExitSymbolsLevel" data-arg="files" title="' + L('Вернуться к уровню файлов', 'Back to files level') + '">' +
          '← ' + L('Файлы', 'Files') + '</button>';
        if (pgState.symbolFile) {
          html += '<span class="pg-breadcrumb-chip" style="opacity:0.9;cursor:default;">ƒ <strong>' + escapeHtml(pgState.symbolFile) + '</strong></span>';
        }
      } else if (pgState.mode === 'local') {
        html += '<button type="button" class="pg-breadcrumb-chip" data-action="pgExitToMainView" title="' + L('Вернуться к главному слою папок', 'Return to main folders layer') + '">' +
          '← ' + L('Главный слой (Папки)', 'Main Layer (Folders)') + '</button>';
        html += '<button type="button" class="pg-cluster-chip" data-action="pgSetGraphMode" data-arg="global" title="' + L('Показать все файлы проекта', 'Show all project files') + '">' +
          L('Все файлы', 'All files') + '</button>';
      } else if (pgState.drillFolder) {
        html += '<button type="button" class="pg-breadcrumb-chip" data-action="pgExitFolderDrill" title="' + L('Вернуться к обзору папок', 'Back to folders overview') + '">' +
          '← ' + L('Все папки', 'All folders') + ' / <strong>' + escapeHtml(pgState.drillFolder) + '</strong></button>';
      }
      if (hasLayerFilter) {
        const activeCol = (pgState.layeredColumns || []).find(function (c) { return c.tier === pgState.activeLayerTier; });
        const layerTitle = activeCol ? (isRu() ? activeCol.labelRu : activeCol.labelEn) : (L('Слой ', 'Layer ') + (pgState.activeLayerTier + 1));
        const layerCnt = activeCol ? (' · ' + activeCol.count) : '';
        html += '<button type="button" class="pg-breadcrumb-chip pg-layer-filter-chip" data-action="pgClearLayerFilter" title="' + escapeHtml(L('Сбросить фильтр по слою', 'Clear layer filter')) + '">' +
          escapeHtml(L('Слой: ', 'Layer: ') + layerTitle + layerCnt) + ' ×</button>';
      }
      html += '<button type="button" class="pg-cluster-chip' + (!pgState.activeClusterId ? ' active' : '') + '" data-action="pgFilterCluster" data-arg="">' +
        L('Все подсистемы', 'All subsystems') + ' (' + pgState.nodes.length + ')</button>';
      for (let i = 0; i < clusters.length && i < 12; i++) {
        const cl = clusters[i];
        const color = pgGetClusterColor(cl.id);
        const isActive = pgState.activeClusterId === cl.id;
        html += '<button type="button" class="pg-cluster-chip' + (isActive ? ' active' : '') + '" data-action="pgFilterCluster" data-arg="' + escapeHtml(cl.id) + '" title="' + escapeHtml(cl.label) + '">' +
          '<span class="pg-cluster-dot" style="background:' + escapeHtml(color) + ';"></span>' +
          '<span>' + escapeHtml(cl.label) + '</span>' +
          '<span class="pg-cluster-cnt">' + Number(cl.shownSize || cl.size || 0) + '</span>' +
        '</button>';
      }
      bar.innerHTML = html;
    }

    function pgRenderInspector() {
      const fnEl = document.getElementById('pgInspFilename');
      const pathEl = document.getElementById('pgInspPath');
      const badgesEl = document.getElementById('pgInspBadges');
      const metricsEl = document.getElementById('pgInspMetrics');
      const tabsEl = document.getElementById('pgInspTabs');
      const listEl = document.getElementById('pgInspList');
      const actionsEl = document.getElementById('pgInspActions');
      const focusBtn = document.getElementById('pgActionFocusBtn');
      const symbolsBtn = document.getElementById('pgActionSymbolsBtn');
      const pathBtn = document.getElementById('pgActionPathBtn');
      const copyBtn = document.getElementById('pgActionCopyBtn');
      const cartToggleBtn = document.getElementById('pgActionCartToggleBtn');
      const composerBtn = document.getElementById('pgActionComposerBtn');

      if (typeof pgRenderLensInspectorSection === 'function') {
        pgRenderLensInspectorSection();
      }
      if (typeof pgRenderContextCart === 'function') {
        pgRenderContextCart();
      }

      const node = pgState.selectedNodeId ? pgState.nodeById.get(pgState.selectedNodeId) : null;
      const askAiBtn = document.getElementById('pgActionAskAiBtn');
      const askAiMenu = document.getElementById('pgAskAiMenu');
      const aiChatBox = document.getElementById('pgAiChatBox');
      if (!node || pgState.aiNodeId !== node.id) {
        pgAbortActiveAiRequest({ clearHistory: true });
        pgClearAiMapOverlay();
        pgState.aiMenuOpen = false;
        pgState.aiBoxOpen = false;
        pgState.aiNodeId = node ? node.id : '';
        if (askAiMenu) askAiMenu.hidden = true;
        if (askAiBtn) askAiBtn.setAttribute('aria-expanded', 'false');
        if (aiChatBox) aiChatBox.style.display = 'none';
      }
      if (askAiBtn && node) {
        askAiBtn.textContent = node.isFolder
          ? L('Спросить ИИ о папке ▾', 'Ask AI about folder ▾')
          : (node.isSymbol ? L('Спросить ИИ о символе ▾', 'Ask AI about symbol ▾') : L('Спросить ИИ о файле ▾', 'Ask AI about file ▾'));
      }
      if (!node) {
        if (fnEl) fnEl.textContent = L('Выберите узел на карте', 'Select a node on the graph');
        if (pathEl) pathEl.textContent = L('Кликните по папке или файлу, чтобы увидеть зависимости', 'Click a folder or file to inspect dependencies');
        if (badgesEl) badgesEl.innerHTML = '';
        if (metricsEl) metricsEl.style.display = 'none';
        if (tabsEl) tabsEl.style.display = 'none';
        if (actionsEl) actionsEl.style.display = 'none';
        if (listEl) {
          const renderedWave = pgState.lens === 'blast' && typeof pgRenderBlastWaveList === 'function' && pgRenderBlastWaveList(listEl);
          if (!renderedWave) {
            listEl.innerHTML = '<div class="pg-insp-placeholder">' + escapeHtml(L(
              'Наведите курсор для подсветки связей. Двойной клик по папке откроет её файлы, по файлу — локальный граф (1–2 хопа).',
              'Hover to highlight links. Double-click a folder to drill into its files, or a file for its 1–2 hop neighborhood.'
            )) + '</div>';
          }
        }
        return;
      }

      if (fnEl) {
        fnEl.textContent = node.isFolder ? node.label : (node.isSymbol ? ('ƒ ' + node.label) : node.label);
      }
      if (pathEl) {
        pathEl.textContent = node.isFolder
          ? L('Подсистема · ' + node.filesCount + ' файлов · ' + (node.internalEdges || 0) + ' внутр. связей', 'Subsystem · ' + node.filesCount + ' files · ' + (node.internalEdges || 0) + ' internal links')
          : (node.isSymbol
              ? ((node.file || 'external') + ':' + Number(node.startLine || 1) + (node.endLine > node.startLine ? ('–' + node.endLine) : ''))
              : node.id);
      }

      const targetCartId = node.isSymbol && node.file ? node.file : node.id;
      const nodeInCart = Boolean(
        pgState.contextCart && (
          pgState.contextCart.has(targetCartId) ||
          (node.isFolder && Array.isArray(node.fileIds) && node.fileIds.some(function (fid) { return pgState.contextCart.has(fid); }))
        )
      );

      if (badgesEl) {
        const bList = [];
        const cColor = pgGetClusterColor(node.clusterId);
        bList.push('<span class="pg-badge-pill"><span class="pg-cluster-dot" style="background:' + escapeHtml(cColor) + ';"></span>' + escapeHtml(node.clusterLabel) + '</span>');
        if (node.isFolder) {
          if (node.godCount > 0) bList.push('<span class="pg-badge-pill is-god">' + L('Хаб ×', 'Hub ×') + Number(node.godCount) + '</span>');
          if (node.fragileCount > 0) bList.push('<span class="pg-badge-pill is-fragile">! ' + L('Хрупких: ', 'Fragile: ') + Number(node.fragileCount) + '</span>');
        } else if (node.isSymbol) {
          bList.push('<span class="pg-symbol-kind-pill">' + escapeHtml(node.kind || 'function') + '</span>');
          if (node.isExternal) bList.push('<span class="pg-badge-pill">' + L('Внешний файл', 'External file') + '</span>');
          if (node.isGod) bList.push('<span class="pg-badge-pill is-god">' + L('Хаб-символ', 'God Symbol') + '</span>');
          if (nodeInCart) bList.push('<span class="pg-badge-pill is-cart">✓ ' + L('В пакете', 'In Cart') + '</span>');
        } else {
          if (node.isGod) bList.push('<span class="pg-badge-pill is-god">' + L('Хаб', 'God Node') + '</span>');
          if (node.isFragile) bList.push('<span class="pg-badge-pill is-fragile">! ' + L('Хрупкий', 'Fragile') + '</span>');
          if (node.isTest) bList.push('<span class="pg-badge-pill">' + L('Тест', 'Test') + '</span>');
          const churnCnt = pgState.churnByFile && pgState.churnByFile[node.id] ? Number(pgState.churnByFile[node.id]) : 0;
          if (churnCnt > 0) bList.push('<span class="pg-badge-pill is-diff">' + churnCnt + ' ' + L('правок', 'commits') + '</span>');
          const semPct = pgState.semanticScores && pgState.semanticScores.get(node.id);
          if (semPct > 0) bList.push('<span class="pg-sem-pill">GPU ' + Math.round(semPct * 100) + '%</span>');
          if (pgState.cycleNodeSet && pgState.cycleNodeSet.has(node.id)) bList.push('<span class="pg-badge-pill is-cycle">⟳ ' + L('Цикл', 'Cycle') + '</span>');
          if (pgState.orphanSet && pgState.orphanSet.has(node.id)) bList.push('<span class="pg-badge-pill is-orphan">○ ' + L('Сирота', 'Orphan') + '</span>');
          if (pgState.gitDiffSet && pgState.gitDiffSet.has(node.id)) bList.push('<span class="pg-badge-pill is-diff">' + L('Правки', 'Diff') + '</span>');
          if (nodeInCart) bList.push('<span class="pg-badge-pill is-cart">✓ ' + L('В пакете', 'In Cart') + '</span>');
        }
        badgesEl.innerHTML = bList.join('');
      }

      const incoming = pgState.inNeighbors.get(node.id) || [];
      const outgoing = pgState.outNeighbors.get(node.id) || [];
      const totalInDeg = Math.max(incoming.length, Number(node.inDeg || 0));
      const totalOutDeg = Math.max(outgoing.length, Number(node.outDeg || 0));
      const fmtInt = function (v) {
        const n = Math.max(0, Math.round(Number(v) || 0));
        return String(n).replace(/\B(?=(\d{3})+(?!\d))/g, ' ');
      };

      if (metricsEl) {
        metricsEl.style.display = 'grid';
        const mIn = document.getElementById('pgMetricIn');
        const mOut = document.getElementById('pgMetricOut');
        const mLines = document.getElementById('pgMetricLines');
        const mRel = document.getElementById('pgMetricRel');
        if (mIn) mIn.textContent = fmtInt(totalInDeg);
        if (mOut) mOut.textContent = fmtInt(totalOutDeg);
        if (mLines) mLines.textContent = fmtInt(node.lines || 0);
        if (mRel) {
          const relPct = Math.max(0, Math.min(100, Math.round(Number(node.reliabilityPercent ?? 100))));
          mRel.textContent = relPct + '%';
          mRel.style.color = relPct < 75
            ? 'var(--status-err)'
            : (relPct < 90 ? 'var(--status-warn)' : 'var(--status-ok)');
        }
      }

      if (!node.isFolder && pgState.inspectorTab === 'files') {
        pgState.inspectorTab = 'blast';
      }

      if (tabsEl) {
        tabsEl.style.display = 'flex';
        const tBlast = document.getElementById('pgTabBlast');
        const tImp = document.getElementById('pgTabImports');
        const tOv = document.getElementById('pgTabOverview');
        if (tBlast) {
          tBlast.textContent = node.isFolder
            ? (L('Файлы', 'Files') + ' (' + (node.fileIds ? node.fileIds.length : 0) + ')')
            : (node.isSymbol ? (L('Кто вызывает', 'Callers') + ' (' + incoming.length + ')') : (L('Радиус влияния', 'Blast Radius') + ' (' + incoming.length + ')'));
          tBlast.classList.toggle('active', pgState.inspectorTab === 'blast' || (node.isFolder && pgState.inspectorTab === 'files'));
        }
        if (tImp) {
          tImp.textContent = (node.isSymbol ? L('Вызывает', 'Callees') : L('Импорты', 'Imports')) + ' (' + outgoing.length + ')';
          tImp.classList.toggle('active', pgState.inspectorTab === 'imports');
        }
        if (tOv) {
          tOv.textContent = node.isFolder ? (L('Зависят', 'Dependents') + ' (' + incoming.length + ')') : L('Обзор', 'Overview');
          tOv.classList.toggle('active', pgState.inspectorTab === 'overview');
        }
      }

      if (actionsEl) {
        actionsEl.style.display = 'flex';
        if (focusBtn) {
          if (node.isFolder) {
            focusBtn.textContent = L('Раскрыть', 'Drill in');
            focusBtn.setAttribute('data-action', 'pgDrillIntoFolder');
            focusBtn.setAttribute('data-arg', node.folderKey || '');
            focusBtn.title = L('Открыть файлы этой папки на карте', 'Open files inside this folder');
          } else if (pgState.mode === 'local' && pgState.focusFile === node.id) {
            focusBtn.textContent = L('← Главный слой', '← Main layer');
            focusBtn.setAttribute('data-action', 'pgExitToMainView');
            focusBtn.removeAttribute('data-arg');
            focusBtn.title = L('Вернуться на главный слой всех папок', 'Return to main folders layer');
          } else if (node.isSymbol) {
            focusBtn.textContent = L('← К файлам', '← Back to files');
            focusBtn.setAttribute('data-action', 'pgExitSymbolsLevel');
            focusBtn.setAttribute('data-arg', 'files');
            focusBtn.title = L('Вернуться к графу файлов', 'Return to files dependency map');
          } else {
            focusBtn.textContent = L('Фокус', 'Focus');
            focusBtn.setAttribute('data-action', 'pgFocusSelectedNode');
            focusBtn.removeAttribute('data-arg');
            focusBtn.title = L('Показать 1–2 хопа вокруг этого файла', 'Focus 1–2 hops around this file');
          }
        }
        if (symbolsBtn) {
          const canOpenSyms = !node.isFolder && (!node.isSymbol || (node.isExternal && Boolean(node.file)));
          symbolsBtn.style.display = canOpenSyms ? '' : 'none';
          symbolsBtn.textContent = node.isSymbol ? L('ƒ Файл', 'ƒ File') : L('ƒ Символы', 'ƒ Symbols');
        }
        if (pathBtn) {
          const isPathStart = pgState.pathFrom && (pgState.pathFrom === node.id || (node.isFolder && pgState.pathFrom === node.topHubFile));
          pathBtn.textContent = isPathStart ? L('⇄ Старт (A)', '⇄ Start (A)') : L('⇄ Путь', '⇄ Path');
        }
        if (copyBtn) copyBtn.style.display = node.isFolder ? 'none' : '';
        if (cartToggleBtn) {
          cartToggleBtn.textContent = nodeInCart ? L('✓ В пакете', '✓ In Cart') : L('＋ В пакет', '＋ To Cart');
        }
        if (composerBtn) {
          composerBtn.textContent = node.isFolder
            ? L('Хаб в Композер', 'Hub to Composer')
            : L('В Композер', 'To Composer');
        }
      }

      if (listEl) {
        if (pgState.lens === 'blast' && pgState.inspectorTab === 'blast' && typeof pgRenderBlastWaveList === 'function' && pgRenderBlastWaveList(listEl)) {
          return;
        }
        if (node.isFolder && (pgState.inspectorTab === 'blast' || pgState.inspectorTab === 'files')) {
          const fList = Array.isArray(node.fileIds) ? node.fileIds : [];
          if (!fList.length) {
            listEl.innerHTML = '<div class="pg-insp-placeholder">' + L('Папка пуста.', 'Folder is empty.') + '</div>';
          } else {
            const folderPrefix = (node.folderKey && node.folderKey !== 'root' && node.folderKey !== '.') ? (node.folderKey + '/') : '';
            listEl.innerHTML = fList.slice(0, 60).map(function (fId) {
              const isHub = fId === node.topHubFile;
              const shortName = folderPrefix && fId.startsWith(folderPrefix) ? fId.slice(folderPrefix.length) : fId;
              return '<button type="button" class="pg-dep-row" data-action="pgOpenFileFromFolder" data-arg="' + escapeHtml(fId) + '" title="' + escapeHtml(fId) + '">' +
                '<span class="pg-dep-name">' + escapeHtml(shortName) + (isHub ? L(' [ХАБ]', ' [HUB]') : '') + '</span>' +
                '<span class="pg-dep-kind is-action">' + L('откр.', 'open') + '</span>' +
              '</button>';
            }).join('');
          }
          return;
        }

        if (!node.isFolder && pgState.inspectorTab === 'overview') {
          if (node.isSymbol) {
            listEl.innerHTML =
              '<div class="pg-ov-row"><span>' + L('Файл', 'File') + '</span><code>' + escapeHtml(node.file || '—') + '</code></div>' +
              '<div class="pg-ov-row"><span>' + L('Строки', 'Lines') + '</span><strong>L' + Number(node.startLine || 1) + '–' + Number(node.endLine || node.startLine || 1) + '</strong></div>' +
              '<div class="pg-ov-row"><span>' + L('Сигнатура', 'Signature') + '</span><code>' + escapeHtml(node.signature || node.label) + '</code></div>' +
              '<div class="pg-ov-row"><span>' + L('Подсистема', 'Subsystem') + '</span><strong>' + escapeHtml(node.clusterLabel) + '</strong></div>';
          } else {
            listEl.innerHTML =
              '<div class="pg-ov-row"><span>' + L('Папка', 'Directory') + '</span><code>' + escapeHtml(node.dir || '.') + '</code></div>' +
              '<div class="pg-ov-row"><span>' + L('Подсистема', 'Subsystem') + '</span><strong>' + escapeHtml(node.clusterLabel) + '</strong></div>' +
              '<div class="pg-ov-row"><span>' + L('Символов AST', 'AST Symbols') + '</span><strong>' + fmtInt(node.symbolsCount || 0) + '</strong></div>' +
              '<div class="pg-ov-row"><span>' + L('Строк кода', 'Lines') + '</span><strong>' + fmtInt(node.lines || 0) + '</strong></div>' +
              '<div class="pg-ov-row"><span>' + L('Модульность проекта Q', 'Project Modularity Q') + '</span><strong>' + Number(pgState.graphData?.modularityQ || 0) + '</strong></div>';
          }
        } else {
          const items = pgState.inspectorTab === 'imports' ? outgoing : incoming;
          const scopeHintHtml = (pgState.inspectorTab !== 'imports' && !node.isFolder && !node.isSymbol && totalInDeg > incoming.length)
            ? '<div class="pg-insp-scope-hint">' + escapeHtml(L(
                'На карте показано ' + incoming.length + ' из ' + totalInDeg + ' входящих (остальные — тесты или вне лимита узлов)',
                'Showing ' + incoming.length + ' of ' + totalInDeg + ' total incoming (others are tests or outside node limit)'
              )) + '</div>'
            : '';
          if (!items.length) {
            const emptyMsgHtml = escapeHtml(
              pgState.inspectorTab === 'imports'
                ? L('Нет видимых исходящих связей среди текущих узлов графа.', 'No visible outgoing dependencies among shown nodes.')
                : L('Ни один из показанных узлов напрямую не зависит от этого элемента.', 'No shown nodes directly depend on this item.')
            );
            const placeholderHtml = scopeHintHtml + '<div class="pg-insp-placeholder">' + emptyMsgHtml + '</div>';
            listEl.innerHTML = placeholderHtml;
          } else {
            const rowsHtml = items.map(function (edgeItem) {
              const targetNode = pgState.nodeById.get(edgeItem.id);
              const displayLabel = targetNode && targetNode.isFolder ? targetNode.label : edgeItem.id;
              const kindBadge = node.isFolder && edgeItem.weight
                ? (edgeItem.weight + ' ' + (edgeItem.kind === 'doc' ? L('док', 'doc') : L('св.', 'lnk')))
                : (edgeItem.kind === 'doc' ? L('док', 'doc') : L('имп.', 'imp'));
              const extraBadge = targetNode && targetNode.isFragile ? ' [!]' : (targetNode && targetNode.isGod ? L(' [ХАБ]', ' [HUB]') : '');
              return '<button type="button" class="pg-dep-row" data-action="pgSelectNodeById" data-arg="' + escapeHtml(edgeItem.id) + '" title="' + escapeHtml(edgeItem.id) + '">' +
                '<span class="pg-dep-name">' + escapeHtml(displayLabel) + escapeHtml(extraBadge) + '</span>' +
                '<span class="pg-dep-kind is-tag">' + escapeHtml(kindBadge) + '</span>' +
              '</button>';
            }).join('');
            const depListHtml = scopeHintHtml + rowsHtml;
            listEl.innerHTML = depListHtml;
          }
        }
      }
    }

    async function pgLoadGraph(opts) {
      const seq = ++pgState.fetchSeq;
      pgState.symbolSeq = (pgState.symbolSeq || 0) + 1;
      pgState.symbolLoading = false;
      pgState._pendingSymbolTarget = '';
      const emptyEl = document.getElementById('pgEmptyState');
      const emptyTitle = document.getElementById('pgEmptyTitle');
      const emptySub = document.getElementById('pgEmptySub');
      pgState.loading = true;
      if (emptyEl) {
        emptyEl.style.display = 'flex';
        if (emptyTitle) emptyTitle.textContent = L('Строим карту проекта…', 'Building project graph…');
        if (emptySub) emptySub.textContent = L('Читаем связи AST и кластеры из RAM', 'Reading AST edges and clusters from RAM');
      }

      try {
        const params = new URLSearchParams();
        pgAppendWorkspaceParam(params);
        if (pgState.mode === 'local' && pgState.focusFile) {
          params.set('focus', pgState.focusFile);
          params.set('depth', String(pgState.depth));
        }
        params.set('maxNodes', pgState.mode === 'local' ? '140' : String(pgState.maxNodes || 220));
        params.set('includeTests', pgState.includeTests ? '1' : '0');
        params.set('includeDocs', pgState.includeDocs ? '1' : '0');
        params.set('includeWorktrees', pgState.includeWorktrees ? '1' : '0');
        if (opts && opts.refresh) params.set('refresh', '1');

        const res = await panelFetch('/api/project-graph?' + params.toString());
        const data = await res.json();
        if (seq !== pgState.fetchSeq || !pgState.open) return;

        if (!data || !data.ok) {
          if (emptyEl) {
            emptyEl.style.display = 'flex';
            if (emptyTitle) emptyTitle.textContent = L('Не удалось загрузить карту', 'Failed to load graph');
            if (emptySub) emptySub.textContent = (data && data.error) ? data.error : L('Ошибка сервера панели', 'Panel server error');
          }
          return;
        }

        if (!pgState.workspaceRoot && data.workspaceRoot) {
          pgState.autoWorkspace = data.workspaceRoot;
        }

        if (!Array.isArray(data.nodes) || data.nodes.length === 0) {
          pgStopLoop();
          pgState.nodes = [];
          pgState.edges = [];
          pgState.graphData = data;
          pgState.rawGraphData = data;
          pgState.nodeById = new Map();
          pgState.inNeighbors = new Map();
          pgState.outNeighbors = new Map();
          pgState.selectedNodeId = '';
          pgState.hoveredNodeId = '';
          pgState.layeredColumns = [];
          pgState.layerHeaderRects = [];
          pgState.spatialTree = null;
          if (pgState.viewLevel === 'symbols') {
            pgState.viewLevel = pgState.symbolReturnLevel === 'folders' ? 'folders' : 'files';
            pgState.symbolFile = '';
            pgState.symbolGraphData = null;
            pgState.symbolLoading = false;
            pgState._pendingSymbolTarget = '';
            pgState.symbolSeq = (pgState.symbolSeq || 0) + 1;
          }
          pgRenderToolbarAndStats();
          pgRenderClusterPills();
          pgRenderInspector();
          pgDrawGraph();
          if (emptyEl) {
            emptyEl.style.display = 'flex';
            if (emptyTitle) emptyTitle.textContent = L('Нет файлов для отображения', 'No files to display');
            if (emptySub) emptySub.textContent = L('Проверьте выбранный проект или включите отображение тестов', 'Check active project or enable test files');
          }
          return;
        }

        if (emptyEl) emptyEl.style.display = 'none';
        if (pgState.viewLevel === 'symbols') {
          pgState.viewLevel = pgState.symbolReturnLevel === 'folders' ? 'folders' : 'files';
          pgState.symbolFile = '';
          pgState.symbolGraphData = null;
          pgState.symbolLoading = false;
          pgState._pendingSymbolTarget = '';
          pgState.symbolSeq = (pgState.symbolSeq || 0) + 1;
        }
        pgState.rawGraphData = data;
        pgHydrateSimulation(data);
        if (pgState.mode === 'local' && pgState.focusFile) {
          const focusTarget = pgState.nodeById.get(pgState.focusFile) || (data.focus ? pgState.nodeById.get(data.focus) : null);
          if (focusTarget) {
            pgState.selectedNodeId = focusTarget.id;
            pgState.camX = focusTarget.x;
            pgState.camY = focusTarget.y;
            if (typeof pgRefreshLensState === 'function') pgRefreshLensState();
            pgRenderInspector();
            pgDrawGraph();
          }
        }
        if (pgState.lens === 'blast' && typeof pgLoadGitDiff === 'function' && (!pgState.gitDiffLoaded || (opts && opts.refresh))) {
          void pgLoadGitDiff(Boolean(opts && opts.refresh));
        }
        if (pgState.lens === 'hotspots' && typeof pgLoadGitChurn === 'function' && (!pgState.churnLoaded || (opts && opts.refresh))) {
          void pgLoadGitChurn(Boolean(opts && opts.refresh));
        }
        if (opts && opts.silent !== true) {
          flashStatus(L('Карта проекта обновлена ✓', 'Project graph updated ✓'));
        }
      } catch (err) {
        if (seq !== pgState.fetchSeq || !pgState.open) return;
        if (emptyEl) {
          emptyEl.style.display = 'flex';
          if (emptyTitle) emptyTitle.textContent = L('Ошибка соединения', 'Connection error');
          if (emptySub) emptySub.textContent = err && err.message ? err.message : L('Повторите попытку позже', 'Please retry');
        }
      } finally {
        if (seq === pgState.fetchSeq) pgState.loading = false;
      }
    }

    function pgApplyNodeMoveSnapshot(entry, direction) {
      if (!entry) return false;
      if (entry.kind === 'batch') {
        if (Array.isArray(entry.cols) && Array.isArray(pgState.layeredColumns)) {
          for (let i = 0; i < entry.cols.length; i++) {
            const cSnap = entry.cols[i];
            const col = pgState.layeredColumns.find(function (c) { return c.tier === cSnap.tier; });
            if (col) {
              const tx = direction === 'redo' ? cSnap.nextX : cSnap.prevX;
              if (Number.isFinite(tx)) col.x = tx;
            }
          }
        }
        if (Array.isArray(entry.nodes)) {
          for (let i = 0; i < entry.nodes.length; i++) {
            const nSnap = entry.nodes[i];
            const node = pgState.nodeById && typeof pgState.nodeById.get === 'function'
              ? pgState.nodeById.get(nSnap.id)
              : (Array.isArray(pgState.nodes) ? pgState.nodes.find(function (n) { return n && n.id === nSnap.id; }) : null);
            if (!node) continue;
            const targetX = direction === 'redo' ? nSnap.nextX : nSnap.prevX;
            const targetY = direction === 'redo' ? nSnap.nextY : nSnap.prevY;
            if (Number.isFinite(targetX)) node.x = targetX;
            if (Number.isFinite(targetY)) node.y = targetY;
            node.vx = 0;
            node.vy = 0;
            node.fx = null;
            node.fy = null;
            pgSyncNodeLayerDetachment(node);
          }
        }
        pgState.alpha = 0;
        pgStopLoop();
        if (typeof pgBuildQuadtree === 'function' && Array.isArray(pgState.nodes)) {
          pgState.spatialTree = pgBuildQuadtree(pgState.nodes);
        }
        pgDrawGraph();
        return true;
      }
      if (!entry.id) return false;
      const node = pgState.nodeById && typeof pgState.nodeById.get === 'function'
        ? pgState.nodeById.get(entry.id)
        : (Array.isArray(pgState.nodes) ? pgState.nodes.find(function (n) { return n && n.id === entry.id; }) : null);
      if (!node) return false;
      const targetX = direction === 'redo' ? entry.nextX : entry.prevX;
      const targetY = direction === 'redo' ? entry.nextY : entry.prevY;
      if (!Number.isFinite(targetX) || !Number.isFinite(targetY)) return false;
      const targetFx = direction === 'redo' ? entry.nextFx : entry.prevFx;
      const targetFy = direction === 'redo' ? entry.nextFy : entry.prevFy;
      node.x = targetX;
      node.y = targetY;
      node.vx = 0;
      node.vy = 0;
      if (pgState.layoutMode === 'force' && Number.isFinite(targetFx) && Number.isFinite(targetFy)) {
        node.fx = targetFx;
        node.fy = targetFy;
      } else {
        node.fx = null;
        node.fy = null;
      }
      pgSyncNodeLayerDetachment(node);
      pgState.alpha = 0;
      pgStopLoop();
      if (typeof pgBuildQuadtree === 'function' && Array.isArray(pgState.nodes)) {
        pgState.spatialTree = pgBuildQuadtree(pgState.nodes);
      }
      pgDrawGraph();
      return true;
    }

    function pgUndoNodeMove() {
      if (!Array.isArray(pgState.undoStack) || pgState.undoStack.length === 0) return false;
      while (pgState.undoStack.length > 0) {
        const entry = pgState.undoStack.pop();
        if (pgApplyNodeMoveSnapshot(entry, 'undo')) {
          if (!Array.isArray(pgState.redoStack)) pgState.redoStack = [];
          pgState.redoStack.push(entry);
          if (pgState.redoStack.length > 80) pgState.redoStack.shift();
          if (typeof flashStatus === 'function') {
            flashStatus(L('Отмена переноса узла ↺', 'Undid node move ↺'));
          }
          return true;
        }
      }
      return false;
    }

    function pgRedoNodeMove() {
      if (!Array.isArray(pgState.redoStack) || pgState.redoStack.length === 0) return false;
      while (pgState.redoStack.length > 0) {
        const entry = pgState.redoStack.pop();
        if (pgApplyNodeMoveSnapshot(entry, 'redo')) {
          if (!Array.isArray(pgState.undoStack)) pgState.undoStack = [];
          pgState.undoStack.push(entry);
          if (pgState.undoStack.length > 80) pgState.undoStack.shift();
          if (typeof flashStatus === 'function') {
            flashStatus(L('Возврат переноса узла ↻', 'Redid node move ↻'));
          }
          return true;
        }
      }
      return false;
    }

    function pgBindCanvasEvents() {
      if (pgState.bound) return;
      pgState.bound = true;
      const canvas = document.getElementById('projectGraphCanvas');
      const stage = document.getElementById('pgCanvasStage');
      if (!canvas || !stage) return;

      if (typeof ResizeObserver === 'function') {
        pgState.resizeObserver = new ResizeObserver(function () {
          if (pgState.open && pgSyncCanvasSize()) {
            pgDrawGraph();
          }
        });
        pgState.resizeObserver.observe(stage);
      }

      canvas.addEventListener('pointerdown', function (ev) {
        if (pgState.ctxMenuOpen) pgCloseNodeContextMenu();
        if (ev.button !== 0 && ev.pointerType === 'mouse') return;
        if (pgState.dragMode) endPointerDrag(null);
        const rect = canvas.getBoundingClientRect();
        const sx = ev.clientX - rect.left;
        const sy = ev.clientY - rect.top;
        pgState.dragMoved = false;
        pgState.lastClientX = ev.clientX;
        pgState.lastClientY = ev.clientY;
        pgState.activePointerId = ev.pointerId !== undefined ? ev.pointerId : null;
        pgState.dragOriginPos = null;
        if (pgState.showMinimap && typeof pgHitTestMinimap === 'function' && pgHitTestMinimap(sx, sy)) {
          pgState.dragMode = 'minimap';
          pgState.dragNode = null;
          if (typeof pgPanCameraFromMinimap === 'function') {
            pgPanCameraFromMinimap(sx, sy);
          }
          pgDrawGraph();
          try {
            if (canvas.setPointerCapture && ev.pointerId !== undefined) canvas.setPointerCapture(ev.pointerId);
          } catch {}
          return;
        }
        const hdrHit = pgFindLayerHeaderAtScreen(sx, sy);
        if (hdrHit) {
          pgState.dragMode = 'layer-header';
          pgState.dragNode = null;
          pgState.dragLayerTier = hdrHit.tier;
          const colObj = (pgState.layeredColumns || []).find(function (c) { return c.tier === hdrHit.tier; });
          pgState.dragLayerOrigin = colObj ? {
            tier: hdrHit.tier,
            colOrigX: colObj.x,
            startClientX: ev.clientX,
            nodes: pgState.nodes
              .filter(function (n) { return n._tier === hdrHit.tier && !n._detachedFromLayer; })
              .map(function (n) { return { id: n.id, x: n.x, y: n.y }; })
          } : null;
          try {
            if (canvas.setPointerCapture && ev.pointerId !== undefined) canvas.setPointerCapture(ev.pointerId);
          } catch {}
          return;
        }
        const hit = pgFindNodeAtScreen(sx, sy);
        if (hit) {
          pgState.dragMode = 'node';
          pgState.dragNode = hit;
          pgState.dragOriginPos = {
            id: hit.id,
            x: hit.x,
            y: hit.y,
            prevFx: Number.isFinite(hit.fx) ? hit.fx : null,
            prevFy: Number.isFinite(hit.fy) ? hit.fy : null,
          };
          hit.fx = hit.x;
          hit.fy = hit.y;
        } else {
          pgState.dragMode = 'pan';
          pgState.dragNode = null;
          stage.classList.add('is-grabbing');
        }
        try {
          if (canvas.setPointerCapture && ev.pointerId !== undefined) canvas.setPointerCapture(ev.pointerId);
        } catch {}
      });

      canvas.addEventListener('pointermove', function (ev) {
        if (pgState.dragMode && ev.pointerType === 'mouse' && typeof ev.buttons === 'number' && ev.buttons === 0) {
          endPointerDrag(ev);
          return;
        }
        const rect = canvas.getBoundingClientRect();
        const sx = ev.clientX - rect.left;
        const sy = ev.clientY - rect.top;

        if (pgState.dragMode === 'minimap') {
          pgState.dragMoved = true;
          if (typeof pgPanCameraFromMinimap === 'function') {
            pgPanCameraFromMinimap(sx, sy);
          }
          pgDrawGraph();
          return;
        }

        if (pgState.dragMode === 'layer-header' && pgState.dragLayerOrigin) {
          const dx = ev.clientX - pgState.lastClientX;
          const totalDx = Math.abs(ev.clientX - pgState.dragLayerOrigin.startClientX);
          if (totalDx > 4) pgState.dragMoved = true;
          if (pgState.dragMoved) {
            const dWorldX = dx / (pgState.camScale || 1);
            const colObj = (pgState.layeredColumns || []).find(function (c) { return c.tier === pgState.dragLayerOrigin.tier; });
            if (colObj) colObj.x += dWorldX;
            const movedRefs = pgState.dragLayerOrigin.nodes || [];
            for (let i = 0; i < movedRefs.length; i++) {
              const mn = pgState.nodeById.get(movedRefs[i].id);
              if (mn) mn.x += dWorldX;
            }
            pgState.lastClientX = ev.clientX;
            pgState.spatialTree = null;
            canvas.style.cursor = 'ew-resize';
            pgDrawGraph();
          }
          return;
        }

        if (pgState.dragMode === 'node' && pgState.dragNode) {
          const dx = ev.clientX - pgState.lastClientX;
          const dy = ev.clientY - pgState.lastClientY;
          const wasMoved = pgState.dragMoved;
          if (Math.abs(dx) > 2 || Math.abs(dy) > 2) pgState.dragMoved = true;
          if (!pgState.dragMoved) return;
          const world = pgScreenToWorld(sx, sy);
          pgState.dragNode.fx = world.x;
          pgState.dragNode.fy = world.y;
          pgState.dragNode.x = world.x;
          pgState.dragNode.y = world.y;
          pgState.dragNode.vx = 0;
          pgState.dragNode.vy = 0;
          pgSyncNodeLayerDetachment(pgState.dragNode);
          pgState.spatialTree = null;
          pgUpdateHoverTooltip(pgState.dragNode, sx, sy);
          if (!wasMoved) pgStartLoop(0.18);
          pgDrawGraph();
          return;
        }

        if (pgState.dragMode === 'pan') {
          const dx = ev.clientX - pgState.lastClientX;
          const dy = ev.clientY - pgState.lastClientY;
          if (Math.abs(dx) > 2 || Math.abs(dy) > 2) pgState.dragMoved = true;
          pgState.lastClientX = ev.clientX;
          pgState.lastClientY = ev.clientY;
          pgState.camX -= dx / pgState.camScale;
          pgState.camY -= dy / pgState.camScale;
          pgDrawGraph();
          return;
        }

        const hdrHit = pgFindLayerHeaderAtScreen(sx, sy);
        if (hdrHit) {
          const prevLayerHover = pgState.hoveredLayerTier;
          const prevNodeHover = pgState.hoveredNodeId;
          pgState.hoveredLayerTier = hdrHit.tier;
          pgState.hoveredNodeId = '';
          canvas.style.cursor = 'pointer';
          pgUpdateHoverTooltip(null, 0, 0);
          if (prevLayerHover !== hdrHit.tier || prevNodeHover) {
            pgDrawGraph();
          }
          return;
        }
        if (pgState.hoveredLayerTier !== null) {
          pgState.hoveredLayerTier = null;
          pgDrawGraph();
        }

        const prevHoverId = pgState.hoveredNodeId;
        const hit = pgFindNodeAtScreen(sx, sy);
        const nextHoverId = hit ? hit.id : '';
        if (nextHoverId !== prevHoverId) {
          pgState.hoveredNodeId = nextHoverId;
          canvas.style.cursor = hit ? 'pointer' : 'grab';
          pgStartLoop();
        }
        if (hit) {
          pgUpdateHoverTooltip(hit, sx, sy);
        } else {
          const leavingTransientHover = Boolean(prevHoverId && !pgState.selectedNodeId);
          const badgeHit = leavingTransientHover ? null : pgFindEdgeBadgeAtScreen(sx, sy);
          if (badgeHit) {
            canvas.style.cursor = 'help';
            pgUpdateEdgeBadgeTooltip(badgeHit, sx, sy);
          } else {
            canvas.style.cursor = 'grab';
            pgUpdateHoverTooltip(null, 0, 0);
          }
        }
      });

      function endPointerDrag(ev) {
        if (!pgState.dragMode) return;
        const pid = (ev && ev.pointerId !== undefined) ? ev.pointerId : pgState.activePointerId;
        try {
          if (pid !== null && pid !== undefined && canvas.releasePointerCapture) {
            canvas.releasePointerCapture(pid);
          }
        } catch {}

        const hasCoords = Boolean(ev && typeof ev.clientX === 'number' && typeof ev.clientY === 'number');
        const rect = hasCoords ? canvas.getBoundingClientRect() : null;
        const sx = hasCoords && rect ? (ev.clientX - rect.left) : 0;
        const sy = hasCoords && rect ? (ev.clientY - rect.top) : 0;

        if (pgState.dragMode === 'minimap') {
          pgState.dragMoved = true;
          if (hasCoords && typeof pgPanCameraFromMinimap === 'function') {
            pgPanCameraFromMinimap(sx, sy);
          }
          pgDrawGraph();
        } else if (pgState.dragMode === 'layer-header') {
          if (!pgState.dragMoved && pgState.dragLayerTier !== null) {
            pgToggleLayerFilter(pgState.dragLayerTier);
          } else if (pgState.dragMoved && pgState.dragLayerOrigin) {
            const origin = pgState.dragLayerOrigin;
            const colObj = (pgState.layeredColumns || []).find(function (c) { return c.tier === origin.tier; });
            if (colObj && Math.abs(colObj.x - origin.colOrigX) > 1) {
              const nodeSnapshots = [];
              const refs = origin.nodes || [];
              for (let i = 0; i < refs.length; i++) {
                const mn = pgState.nodeById.get(refs[i].id);
                if (mn) {
                  nodeSnapshots.push({ id: mn.id, prevX: refs[i].x, prevY: refs[i].y, nextX: mn.x, nextY: mn.y });
                }
              }
              if (!Array.isArray(pgState.undoStack)) pgState.undoStack = [];
              pgState.undoStack.push({
                kind: 'batch',
                cols: [{ tier: colObj.tier, prevX: origin.colOrigX, nextX: colObj.x }],
                nodes: nodeSnapshots
              });
              if (pgState.undoStack.length > 80) pgState.undoStack.shift();
              pgState.redoStack = [];
            }
            canvas.style.cursor = 'pointer';
          }
        } else if (pgState.dragMode === 'node' && pgState.dragNode) {
          const clickedNode = pgState.dragNode;
          const orig = pgState.dragOriginPos;
          if (pgState.dragMoved) {
            if (pgState.layoutMode === 'force') {
              clickedNode.fx = clickedNode.x;
              clickedNode.fy = clickedNode.y;
              clickedNode.vx = 0;
              clickedNode.vy = 0;
            } else {
              clickedNode.fx = null;
              clickedNode.fy = null;
            }
            pgSyncNodeLayerDetachment(clickedNode);
            pgState.spatialTree = null;
            if (orig && orig.id === clickedNode.id && Math.hypot(clickedNode.x - orig.x, clickedNode.y - orig.y) > 1) {
              if (!Array.isArray(pgState.undoStack)) pgState.undoStack = [];
              pgState.undoStack.push({
                id: clickedNode.id,
                prevX: orig.x,
                prevY: orig.y,
                prevFx: orig.prevFx !== undefined ? orig.prevFx : null,
                prevFy: orig.prevFy !== undefined ? orig.prevFy : null,
                nextX: clickedNode.x,
                nextY: clickedNode.y,
                nextFx: clickedNode.fx,
                nextFy: clickedNode.fy,
              });
              if (pgState.undoStack.length > 80) {
                pgState.undoStack.shift();
              }
              pgState.redoStack = [];
            }
          } else {
            clickedNode.fx = (orig && orig.id === clickedNode.id && Number.isFinite(orig.prevFx)) ? orig.prevFx : null;
            clickedNode.fy = (orig && orig.id === clickedNode.id && Number.isFinite(orig.prevFy)) ? orig.prevFy : null;
            if (hasCoords) {
              if ((ev.ctrlKey || ev.metaKey) && typeof pgToggleNodeInCart === 'function') {
                pgToggleNodeInCart(clickedNode.id);
              } else if (ev.shiftKey && typeof pgQueryGraphPath === 'function') {
                const fromCand = pgState.pathFrom || pgState.selectedNodeId || clickedNode.id;
                void pgQueryGraphPath(fromCand, clickedNode.id);
              } else if (pgState.lens === 'path' && pgState.pathFrom && !pgState.pathTo && typeof pgQueryGraphPath === 'function') {
                const targetCand = typeof pgResolveFileTargetFromNode === 'function' ? pgResolveFileTargetFromNode(clickedNode.id) : clickedNode.id;
                if (targetCand && targetCand !== pgState.pathFrom) {
                  void pgQueryGraphPath(pgState.pathFrom, clickedNode.id);
                } else {
                  pgState.selectedNodeId = clickedNode.id;
                  pgRenderInspector();
                  pgStartLoop();
                }
              } else if (pgState.lens === 'path' && !pgState.pathFrom && pgState.pathTo && typeof pgQueryGraphPath === 'function') {
                const startCand = typeof pgResolveFileTargetFromNode === 'function' ? pgResolveFileTargetFromNode(clickedNode.id) : clickedNode.id;
                if (startCand && startCand !== pgState.pathTo) {
                  void pgQueryGraphPath(clickedNode.id, pgState.pathTo);
                } else {
                  pgState.selectedNodeId = clickedNode.id;
                  pgRenderInspector();
                  pgStartLoop();
                }
              } else {
                pgState.selectedNodeId = clickedNode.id;
                if (pgState.lens === 'blast') pgState.blastUseGitDiff = false;
                if (pgState.lens === 'path' && !pgState.pathFrom && typeof pgResolveFileTargetFromNode === 'function') {
                  pgState.pathFrom = pgResolveFileTargetFromNode(clickedNode.id) || '';
                }
                if (typeof pgRefreshLensState === 'function') pgRefreshLensState();
                pgRenderInspector();
                pgStartLoop();
              }
            }
          }
        } else if (pgState.dragMode === 'pan' && !pgState.dragMoved && hasCoords) {
          const hit = pgFindNodeAtScreen(sx, sy);
          if (!hit) {
            pgState.selectedNodeId = '';
            if (typeof pgRefreshLensState === 'function') pgRefreshLensState();
            pgRenderInspector();
            pgStartLoop();
          }
        }
        pgState.dragMode = '';
        pgState.dragNode = null;
        pgState.dragLayerTier = null;
        pgState.dragLayerOrigin = null;
        pgState.activePointerId = null;
        pgState.dragOriginPos = null;
        stage.classList.remove('is-grabbing');
      }

      canvas.addEventListener('pointerup', endPointerDrag);
      canvas.addEventListener('pointercancel', endPointerDrag);
      if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
        window.addEventListener('pointerup', endPointerDrag);
        window.addEventListener('pointercancel', endPointerDrag);
        window.addEventListener('blur', function () {
          endPointerDrag(null);
        });
      }
      canvas.addEventListener('pointerleave', function () {
        const hadLayerHover = pgState.hoveredLayerTier !== null;
        pgState.hoveredLayerTier = null;
        if (!pgState.dragMode && (pgState.hoveredNodeId || hadLayerHover)) {
          pgState.hoveredNodeId = '';
          pgUpdateHoverTooltip(null, 0, 0);
          pgStartLoop();
        }
      });

      canvas.addEventListener('dblclick', function (ev) {
        const rect = canvas.getBoundingClientRect();
        const sx = ev.clientX - rect.left;
        const sy = ev.clientY - rect.top;
        const hit = pgFindNodeAtScreen(sx, sy);
        if (hit) {
          pgState.selectedNodeId = hit.id;
          if (hit.isFolder) {
            pgDrillIntoFolder(hit.folderKey);
          } else if (hit.isSymbol && hit.isExternal && hit.file && typeof pgOpenFileSymbols === 'function') {
            void pgOpenFileSymbols(hit.file);
          } else if (!hit.isSymbol && typeof pgOpenFileSymbols === 'function') {
            void pgOpenFileSymbols(hit.id);
          } else {
            pgFocusSelectedNode();
          }
        }
      });

      canvas.addEventListener('contextmenu', function (ev) {
        if (typeof ev.preventDefault === 'function') ev.preventDefault();
        const rect = canvas.getBoundingClientRect();
        const sx = ev.clientX - rect.left;
        const sy = ev.clientY - rect.top;
        const hit = pgFindNodeAtScreen(sx, sy);
        if (hit) {
          pgOpenNodeContextMenu(hit, sx, sy);
        } else {
          pgCloseNodeContextMenu();
        }
      });

      canvas.addEventListener('wheel', function (ev) {
        if (!ev.deltaY) return;
        if (pgState.ctxMenuOpen) pgCloseNodeContextMenu();
        ev.preventDefault();
        const rect = canvas.getBoundingClientRect();
        const sx = ev.clientX - rect.left;
        const sy = ev.clientY - rect.top;
        const before = pgScreenToWorld(sx, sy);
        const factor = ev.deltaY < 0 ? 1.14 : 0.88;
        const nextScale = Math.max(0.18, Math.min(8.0, pgState.camScale * factor));
        pgState.camScale = nextScale;
        const after = pgScreenToWorld(sx, sy);
        pgState.camX += before.x - after.x;
        pgState.camY += before.y - after.y;
        pgDrawGraph();
      }, { passive: false });

      document.addEventListener('keydown', function (ev) {
        if (!pgState.open) return;
        if (ev.key === 'Escape') {
          if (ev.defaultPrevented) return;
          ev.preventDefault();
          if (pgState.openPopover) {
            pgCloseToolbarPopovers();
            return;
          }
          if (pgState.ctxMenuOpen) {
            pgCloseNodeContextMenu();
            return;
          }
          if (pgState.cartAuditMenuOpen) {
            if (typeof pgToggleCartAuditMenu === 'function') pgToggleCartAuditMenu(false);
            return;
          }
          if (pgState.aiMenuOpen) {
            pgToggleAskAiMenu(false);
            return;
          }
          closeProjectGraphModal();
          return;
        }
        if ((ev.ctrlKey || ev.metaKey) && !ev.altKey) {
          const activeEl = document.activeElement;
          const activeTag = activeEl && activeEl.tagName ? String(activeEl.tagName).toUpperCase() : '';
          const isEditable = Boolean(
            activeTag === 'INPUT' ||
            activeTag === 'TEXTAREA' ||
            activeTag === 'SELECT' ||
            (activeEl && activeEl.isContentEditable)
          );
          if (isEditable) return;
          const keyLow = ev.key ? String(ev.key).toLowerCase() : '';
          if (ev.code === 'KeyZ' || keyLow === 'z') {
            ev.preventDefault();
            if (ev.shiftKey) {
              pgRedoNodeMove();
            } else {
              pgUndoNodeMove();
            }
          } else if (ev.code === 'KeyY' || keyLow === 'y') {
            ev.preventDefault();
            pgRedoNodeMove();
          }
        }
      });

      document.addEventListener('visibilitychange', function () {
        if (document.visibilityState === 'visible' && pgState.open) {
          pgStartLoop();
        } else if (document.visibilityState !== 'visible') {
          pgStopLoop();
        }
      });
    }

    function pgIsStandaloneView() {
      try {
        const pathname = String((window.location && window.location.pathname) || '').replace(/\/+$/, '');
        if (pathname === '/graph') return true;
        return new URLSearchParams(window.location.search).get('view') === 'graph';
      } catch {
        return false;
      }
    }

    let _pgStandaloneSyncBound = false;
    let _pgStandaloneSyncTimer = 0;
    async function pgSyncStandaloneThemeAndLang() {
      try {
        let res = await panelFetch('/api/state?sections=core', { method: 'GET' });
        if (!res || !res.ok) {
          res = await panelFetch('/api/state', {
            method: 'POST',
            body: JSON.stringify({}),
          });
        }
        const data = res && typeof res.json === 'function' ? await res.json() : null;
        const st = data?.state || data || {};
        if (st && typeof st === 'object') {
          if (typeof currentState !== 'undefined' && currentState) {
            Object.assign(currentState, st);
          }
          const nextTheme = typeof normalizeUiTheme === 'function'
            ? normalizeUiTheme(st.panelTheme)
            : (String(st.panelTheme || '').trim() === 'swiss_mono_light' ? 'swiss_mono_light' : 'glass_teal');
          const nextColors = (st.panelCustomColors && typeof st.panelCustomColors === 'object') ? st.panelCustomColors : {};
          const lang = typeof normalizeUiLanguage === 'function'
            ? normalizeUiLanguage(st.uiLanguage || (typeof getUiLanguage === 'function' ? getUiLanguage() : 'ru'))
            : (st.uiLanguage || 'ru');
          const nextScale = st.panelUiScale || 'auto';
          let syncSig = '';
          try {
            syncSig = nextTheme + '|' + lang + '|' + nextScale + '|' + JSON.stringify(nextColors);
          } catch {
            syncSig = nextTheme + '|' + lang + '|' + nextScale;
          }
          const hasPrevSig = Boolean(typeof pgState === 'object' && pgState && pgState._lastThemeSyncSig);
          if (hasPrevSig && pgState._lastThemeSyncSig === syncSig) {
            return;
          }
          if (typeof pgState === 'object' && pgState) {
            pgState._lastThemeSyncSig = syncSig;
          }
          if (typeof applyPanelThemeDom === 'function') {
            applyPanelThemeDom(st.panelTheme, false);
          } else if (document.body) {
            document.body.setAttribute('data-panel-theme', nextTheme);
          }
          if (typeof applyPanelCustomColorsDom === 'function') {
            applyPanelCustomColorsDom(nextColors, st.panelTheme, true);
          }
          if (typeof applyUiLanguageDom === 'function') applyUiLanguageDom(lang, true);
          if (typeof applyPanelUiScaleDom === 'function') applyPanelUiScaleDom(nextScale, false);
          document.title = lang === 'ru' ? 'Карта проекта · The Tunnel' : 'Project Map · The Tunnel';
          if (pgState.open) {
            pgRenderWorkspaceSelect();
            pgRenderToolbarAndStats();
            pgRenderClusterPills();
            pgRenderInspector();
            pgDrawGraph();
          }
        }
      } catch {}
    }

    function pgBuildMergedWorkspacesList() {
      const merged = [];
      const seen = new Set();
      const pushItem = function (raw) {
        if (!raw) return;
        const wsPath = typeof raw === 'string' ? raw.trim() : String(raw.workspaceRoot || '').trim();
        if (!wsPath || wsPath === '__all__' || wsPath === '__auto__') return;
        const key = pgNormWsKey(wsPath);
        if (!key || seen.has(key)) return;
        seen.add(key);
        const base = pgWsBasename(wsPath) || wsPath;
        if (typeof raw === 'string') {
          merged.push({
            workspaceRoot: wsPath,
            projectName: base,
            displayLabel: base,
            status: 'idle',
            source: 'recent',
          });
        } else {
          merged.push({
            workspaceRoot: wsPath,
            projectName: raw.projectName || base,
            displayLabel: raw.displayLabel || raw.projectName || base,
            status: raw.status || 'idle',
            source: raw.source || 'known',
            isOpenInIde: Boolean(raw.isOpenInIde || raw.source === 'open_ide'),
          });
        }
      };

      if (pgState.workspaceRoot) pushItem(pgState.workspaceRoot);
      const known = Array.isArray(pgState.knownWorkspaces) ? pgState.knownWorkspaces : [];
      for (let i = 0; i < known.length; i++) pushItem(known[i]);
      const recent = pgLoadRecentWorkspaces();
      for (let i = 0; i < recent.length; i++) pushItem(recent[i]);
      if (typeof _knownWorkspacesList !== 'undefined' && Array.isArray(_knownWorkspacesList)) {
        for (let i = 0; i < _knownWorkspacesList.length; i++) pushItem(_knownWorkspacesList[i]);
      }
      if (pgState.graphData && pgState.graphData.workspaceRoot) {
        pushItem({
          workspaceRoot: pgState.graphData.workspaceRoot,
          projectName: pgState.graphData.workspaceName || pgWsBasename(pgState.graphData.workspaceRoot),
          displayLabel: pgState.graphData.workspaceName || pgWsBasename(pgState.graphData.workspaceRoot),
          status: 'idle',
          source: 'known',
        });
      }
      return merged;
    }

    function pgRenderWorkspaceSelect() {
      const sel = document.getElementById('pgWorkspaceSelect');
      if (!sel) return;
      const list = pgBuildMergedWorkspacesList();
      const autoCandidate = (!pgState.workspaceRoot && pgState.graphData && pgState.graphData.workspaceRoot) ||
        (!pgState.workspaceRoot && pgState.rawGraphData && pgState.rawGraphData.workspaceRoot) ||
        pgState.autoWorkspace ||
        (typeof _autoWorkspaceResolved === 'string' ? _autoWorkspaceResolved : '') ||
        (typeof _activeWorkspaceResolved === 'string' ? _activeWorkspaceResolved : '');
      const autoLabel = autoCandidate ? pgWsBasename(autoCandidate) : '';
      const targetKey = pgNormWsKey(pgState.workspaceRoot);

      const sigParts = [getUiLanguage(), autoLabel, pgState.workspaceRoot || ''];
      for (let i = 0; i < list.length; i++) {
        const w = list[i];
        sigParts.push([w.workspaceRoot, w.displayLabel || w.projectName, w.status || ''].join(':'));
      }
      const nextSig = sigParts.join('|');
      let matchedVal = '';
      for (let i = 0; i < list.length; i++) {
        if (targetKey && pgNormWsKey(list[i].workspaceRoot) === targetKey) {
          matchedVal = list[i].workspaceRoot;
          break;
        }
      }

      if (!sel.dataset || sel.dataset.pgWsSig !== nextSig) {
        if (sel.dataset) sel.dataset.pgWsSig = nextSig;
        sel.innerHTML = '';

        const autoOpt = document.createElement('option');
        autoOpt.value = '';
        autoOpt.textContent = autoLabel
          ? L('Авто (' + autoLabel + ')', 'Auto (' + autoLabel + ')')
          : L('Авто (активный чат)', 'Auto (active chat)');
        autoOpt.title = autoCandidate || L('Автоопределение проекта по активному чату', 'Auto-detect project from active chat');
        sel.appendChild(autoOpt);

        for (let i = 0; i < list.length; i++) {
          const item = list[i];
          const opt = document.createElement('option');
          opt.value = item.workspaceRoot;
          const lbl = item.displayLabel || item.projectName || pgWsBasename(item.workspaceRoot);
          const isLive = item.status === 'running' || item.status === 'waiting_user';
          const isOpenIde = Boolean(item.isOpenInIde || item.source === 'open_ide');
          opt.textContent = (isLive ? '● ' : (isOpenIde ? '○ ' : '')) + lbl;
          opt.title = item.workspaceRoot + (isOpenIde ? L(' (открыт в Antigravity)', ' (open in Antigravity)') : '');
          sel.appendChild(opt);
        }
      }

      sel.value = matchedVal;
      sel.title = matchedVal
        ? (L('Проект карты: ', 'Map project: ') + matchedVal)
        : (autoCandidate
          ? (L('Авторежим: ', 'Auto mode: ') + autoCandidate)
          : L('Выбрать проект для карты', 'Select project for map'));
    }

    async function pgLoadWorkspaces() {
      const seq = ++pgState.workspacesSeq;
      try {
        const params = new URLSearchParams();
        pgAppendWorkspaceParam(params);
        const recent = pgLoadRecentWorkspaces();
        if (recent.length > 0) {
          params.set('extraRoots', recent.join('|'));
        }
        if (typeof refreshSidecarOpenWorkspacesFast === 'function') {
          const openUris = await refreshSidecarOpenWorkspacesFast(true);
          if (Array.isArray(openUris) && openUris.length > 0) {
            params.set('openWorkspaces', openUris.join('|'));
          }
        }
        const q = params.toString();
        const res = await panelFetch('/api/project-graph/workspaces' + (q ? '?' + q : ''));
        const data = await res.json();
        if (seq !== pgState.workspacesSeq) return;
        if (data && data.ok) {
          if (typeof data.autoWorkspace === 'string' && data.autoWorkspace) {
            pgState.autoWorkspace = data.autoWorkspace;
          }
          if (Array.isArray(data.workspaces)) {
            pgState.knownWorkspaces = data.workspaces;
          }
          pgState.workspacesLoaded = true;
          pgRenderWorkspaceSelect();
        }
      } catch {
        if (seq === pgState.workspacesSeq) {
          pgRenderWorkspaceSelect();
        }
      }
    }

    function pgResetProjectTransientState() {
      pgStopLoop();
      pgCloseNodeContextMenu();
      pgUpdateHoverTooltip(null, 0, 0);
      if (typeof pgHideWebglCanvas === 'function') pgHideWebglCanvas();
      pgState.mode = 'global';
      pgState.cycleIsolateActive = false;
      pgState._cyclePrevView = null;
      pgState.viewLevel = 'folders';
      pgState.drillFolder = '';
      pgState.focusFile = '';
      pgState.selectedNodeId = '';
      pgState.hoveredNodeId = '';
      pgState.activeClusterId = '';
      pgState.searchQuery = '';
      const searchInp = document.getElementById('pgSearchInput');
      if (searchInp) searchInp.value = '';
      const searchClear = document.getElementById('pgSearchClearBtn');
      if (searchClear) searchClear.style.display = 'none';
      pgState.rawGraphData = null;
      pgState.graphData = null;
      pgState.nodes = [];
      pgState.edges = [];
      pgState.nodeById = new Map();
      pgState.inNeighbors = new Map();
      pgState.outNeighbors = new Map();
      pgState.clusterColors = new Map();
      pgState.layeredColumns = [];
      pgState.activeLayerTier = null;
      pgState.hoveredLayerTier = null;
      pgState.layerHeaderRects = [];
      pgState.edgeBadgeRects = [];
      pgState.minimapRect = null;
      if (pgState.dragNode) {
        pgState.dragNode.fx = null;
        pgState.dragNode.fy = null;
      }
      pgState.dragMode = '';
      pgState.dragNode = null;
      pgState.dragLayerTier = null;
      pgState.dragLayerOrigin = null;
      pgState.spatialTree = null;
      pgState.symbolFile = '';
      pgState.symbolGraphData = null;
      pgState.symbolLoading = false;
      pgState.symbolSeq = (pgState.symbolSeq || 0) + 1;
      pgState.gitDiffLoaded = false;
      pgState.gitDiffLoading = false;
      pgState.gitDiffSeq = (pgState.gitDiffSeq || 0) + 1;
      pgState.gitDiffFiles = [];
      pgState.gitDiffSet = new Set();
      pgState.blastUseGitDiff = false;
      pgState.blastWaveMap = new Map();
      pgState.blastFileWaveMap = new Map();
      pgState.blastByHop = { 0: [], 1: [], 2: [], 3: [] };
      pgState.blastAffectedTests = [];
      pgState.blastEstTokens = 0;
      pgState.churnLoaded = false;
      pgState.churnLoading = false;
      pgState.churnByFile = {};
      pgState.churnMax = 0;
      pgState.hotspotScoreMap = new Map();
      pgState.hotspotRankList = [];
      pgState.churnSeq = (pgState.churnSeq || 0) + 1;
      pgState.pathFrom = '';
      pgState.pathTo = '';
      pgState.pathResult = null;
      pgState.pathLoading = false;
      pgState.pathSeq = (pgState.pathSeq || 0) + 1;
      pgState.pathFileSequence = [];
      pgState.pathNodeSet = new Set();
      pgState.pathEdgeSet = new Set();
      pgState.cycles = [];
      pgState.activeCycleIdx = -1;
      pgState.cycleNodeSet = new Set();
      pgState.cycleEdgeSet = new Set();
      pgState.macroCycleNodeSet = new Set();
      pgState.macroCycleEdgeSet = new Set();
      pgState.activeCycleNodeSet = new Set();
      pgState.activeCycleEdgeSet = new Set();
      pgState.activeCycleStepMap = new Map();
      pgState.cycleIsolateActive = false;
      pgState._cyclePrevView = null;
      pgState.orphanSet = new Set();
      pgState.semanticScores = new Map();
      pgState.semanticQuery = '';
      pgState.semanticMode = '';
      pgState.semanticLoading = false;
      if (pgState.semanticTimer) {
        clearTimeout(pgState.semanticTimer);
        pgState.semanticTimer = 0;
      }
      pgState.semanticSeq = (pgState.semanticSeq || 0) + 1;
      pgState.contextCart = new Set();
    }

    async function pgSelectWorkspace(nextRoot) {
      const clean = String(nextRoot || '').trim();
      const prevKey = pgNormWsKey(pgState.workspaceRoot);
      const nextKey = pgNormWsKey(clean);
      pgState.workspaceRoot = clean;
      if (clean) {
        pgSaveRecentWorkspace(clean);
        if (!Array.isArray(pgState.knownWorkspaces)) pgState.knownWorkspaces = [];
        const exists = pgState.knownWorkspaces.some(function (w) {
          return w && pgNormWsKey(w.workspaceRoot) === nextKey;
        });
        if (!exists) {
          const base = pgWsBasename(clean) || clean;
          pgState.knownWorkspaces.unshift({
            workspaceRoot: clean,
            projectName: base,
            displayLabel: base,
            status: 'idle',
            source: 'recent',
          });
        }
      }
      pgResetProjectTransientState();
      pgSyncStandaloneUrlParam(clean);
      pgRenderWorkspaceSelect();
      pgRenderToolbarAndStats();
      pgRenderClusterPills();
      if (typeof pgRenderContextCart === 'function') pgRenderContextCart();
      pgRenderInspector();
      pgDrawGraph();

      if (prevKey !== nextKey || !pgState.workspacesLoaded) {
        void pgLoadWorkspaces();
      }
      const label = clean ? (pgWsBasename(clean) || clean) : L('Авто (активный проект)', 'Auto (active project)');
      if (typeof flashStatus === 'function') {
        flashStatus(L('Загружаем карту проекта «' + label + '»…', 'Loading project map "' + label + '"…'));
      }
      await pgLoadGraph({ silent: false });
    }

    async function pgBrowseWorkspaceFolder() {
      const browseBtn = document.getElementById('pgBrowseWorkspaceBtn');
      if (browseBtn) browseBtn.disabled = true;
      try {
        if (typeof flashStatus === 'function') {
          flashStatus(L('Открываем выбор папки проекта…', 'Opening project folder picker…'));
        }
        const initDir = pgGetEffectiveWorkspaceRoot() ||
          (pgState.graphData && pgState.graphData.workspaceRoot) ||
          (pgState.rawGraphData && pgState.rawGraphData.workspaceRoot) ||
          pgState.autoWorkspace ||
          (typeof _activeWorkspaceResolved === 'string' ? _activeWorkspaceResolved : '') ||
          '';
        const res = await panelFetch('/api/project-graph/pick-folder', {
          method: 'POST',
          body: JSON.stringify({ initialDir: initDir }),
        });
        const data = await res.json();
        if (!data || !data.ok) {
          if (typeof flashStatus === 'function') {
            flashStatus((data && data.error) || L('Не удалось выбрать папку проекта', 'Failed to pick project folder'));
          }
          return;
        }
        if (data.cancelled || !data.workspaceRoot) {
          return;
        }
        await pgSelectWorkspace(data.workspaceRoot);
      } catch (err) {
        if (typeof flashStatus === 'function') {
          flashStatus((err && err.message) || L('Ошибка диалога выбора папки', 'Folder picker error'));
        }
      } finally {
        if (browseBtn) browseBtn.disabled = false;
      }
    }

    function pgNormalizeFocusFilePath(rawPath) {
      const s = typeof rawPath === 'string' ? rawPath.trim().replace(/\\/g, '/').replace(/^\.\//, '') : '';
      if (!s || s.length > 512 || /[\r\n\0]/.test(s) || s.startsWith('/') || /^[a-zA-Z]:/.test(s) || /^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(s)) {
        return '';
      }
      if (s.split('/').some(function (seg) { return seg === '..'; })) return '';
      return s;
    }

    function pgIsTestFilePath(relPath) {
      const p = String(relPath || '').replace(/\\/g, '/');
      if (!p) return false;
      return /(^|\/)(tests?|__tests__|specs?)(\/|$)/i.test(p) || /\.(test|spec)\.[^./]+$/i.test(p);
    }

    function pgPrepareFocusState(focusFile) {
      const cleanFocus = pgNormalizeFocusFilePath(focusFile);
      if (!cleanFocus) return false;
      pgState.focusFile = cleanFocus;
      pgState.mode = 'local';
      pgState.viewLevel = 'files';
      pgState.drillFolder = '';
      pgState.activeClusterId = '';
      pgState.activeLayerTier = null;
      pgState.hoveredLayerTier = null;
      pgState.layerHeaderRects = [];
      pgState.selectedNodeId = cleanFocus;
      if (pgIsTestFilePath(cleanFocus)) {
        pgState.includeTests = true;
      }
      return true;
    }

    function pgInitStandaloneIfNeeded() {
      if (!pgIsStandaloneView()) return false;
      let focusParam = '';
      let langParam = '';
      let themeParam = '';
      try {
        const qs = new URLSearchParams(window.location.search);
        const wsParam = String(qs.get('rootDir') || '').trim();
        focusParam = pgNormalizeFocusFilePath(qs.get('focus') || '');
        const rawLang = String(qs.get('lang') || '').trim().toLowerCase();
        if (rawLang === 'ru' || rawLang === 'en') langParam = rawLang;
        const rawTheme = String(qs.get('theme') || '').trim();
        if (rawTheme === 'swiss_mono_light' || rawTheme === 'glass_teal') themeParam = rawTheme;
        pgState.workspaceRoot = wsParam;
        if (wsParam) pgSaveRecentWorkspace(wsParam);
        if (typeof _selectedWorkspaceMode !== 'undefined') {
          _selectedWorkspaceMode = '__auto__';
        }
      } catch {}
      if (document.body) {
        document.body.classList.add('pg-standalone');
      }
      if (themeParam) {
        if (typeof applyPanelThemeDom === 'function') {
          applyPanelThemeDom(themeParam, false);
        } else if (document.body && typeof document.body.setAttribute === 'function') {
          document.body.setAttribute('data-panel-theme', themeParam);
        }
      }
      try {
        if (document.head && typeof document.createElement === 'function') {
          let fav = document.querySelector && document.querySelector('link[rel~="icon"]');
          if (!fav) {
            fav = document.createElement('link');
            fav.rel = 'icon';
            document.head.appendChild(fav);
          }
          fav.type = 'image/svg+xml';
          fav.href = '/graph-icon.svg';
        }
      } catch {}
      if (langParam && typeof applyUiLanguageDom === 'function') {
        applyUiLanguageDom(langParam, true);
        document.title = langParam === 'ru' ? 'Карта проекта · The Tunnel' : 'Project Map · The Tunnel';
      }
      if (!_pgStandaloneSyncBound) {
        _pgStandaloneSyncBound = true;
        try {
          if (typeof window.addEventListener === 'function') {
            window.addEventListener('focus', function () { void pgSyncStandaloneThemeAndLang(); });
            window.addEventListener('storage', function (ev) {
              const k = ev && typeof ev.key === 'string' ? ev.key : '';
              if (!k || k === 'tunnel.panelTheme' || k === 'tunnel.panelCustomColors' || k === 'tunnel.uiLanguage') {
                if (k === 'tunnel.panelTheme' && ev.newValue && typeof applyPanelThemeDom === 'function') {
                  applyPanelThemeDom(ev.newValue, false);
                }
                if (k === 'tunnel.panelCustomColors' && typeof applyPanelCustomColorsDom === 'function') {
                  try {
                    const parsed = ev.newValue ? JSON.parse(ev.newValue) : {};
                    applyPanelCustomColorsDom(parsed, undefined, false);
                  } catch {}
                }
                pgState._lastThemeSyncSig = '';
                void pgSyncStandaloneThemeAndLang();
              }
            });
          }
          if (typeof document.addEventListener === 'function') {
            document.addEventListener('visibilitychange', function () {
              if (document.visibilityState === 'visible') {
                void pgSyncStandaloneThemeAndLang();
              }
            });
          }
          if (!_pgStandaloneSyncTimer && typeof setInterval === 'function') {
            _pgStandaloneSyncTimer = setInterval(function () {
              if (typeof document !== 'undefined' && document.visibilityState && document.visibilityState !== 'visible') return;
              if (!pgState.open) return;
              void pgSyncStandaloneThemeAndLang();
            }, 3000);
            if (_pgStandaloneSyncTimer && typeof _pgStandaloneSyncTimer.unref === 'function') {
              _pgStandaloneSyncTimer.unref();
            }
            if (typeof window.addEventListener === 'function') {
              window.addEventListener('beforeunload', function () {
                if (_pgStandaloneSyncTimer && typeof clearInterval === 'function') {
                  clearInterval(_pgStandaloneSyncTimer);
                  _pgStandaloneSyncTimer = 0;
                }
              });
            }
          }
        } catch {}
      }
      const openOpts = focusParam ? { inlineOnly: true, focusFile: focusParam } : { inlineOnly: true };
      void openProjectGraphModal(openOpts).catch(function () {});
      void pgSyncStandaloneThemeAndLang();
      return true;
    }

    async function openProjectGraphModal(opts) {
      const requestedFocus = pgNormalizeFocusFilePath((opts && (opts.focusFile || opts.focus)) || '');
      if (!pgIsStandaloneView() && opts && opts.externalWindow === true) {
        try {
          if (typeof flashStatus === 'function') {
            flashStatus(L('Открытие карты проекта в отдельном окне…', 'Opening project map in standalone window…'));
          }
          const tok = typeof getEffectiveSidecarToken === 'function'
            ? getEffectiveSidecarToken()
            : ((window.sidecar && window.sidecar.token) || new URLSearchParams(window.location.search).get('token') || '');
          const curGraphWs = pgGetEffectiveWorkspaceRoot();
          const openBody = { token: tok };
          const openParams = new URLSearchParams();
          if (curGraphWs) {
            openBody.rootDir = curGraphWs;
            openParams.set('rootDir', curGraphWs);
          }
          if (requestedFocus) {
            openBody.focus = requestedFocus;
            openParams.set('focus', requestedFocus);
          }
          const openQs = openParams.toString();
          const openUrl = openQs
            ? '/api/project-graph/open-window?' + openQs
            : '/api/project-graph/open-window';
          const res = await panelFetch(openUrl, {
            method: 'POST',
            body: JSON.stringify(openBody),
          });
          const data = await res.json();
          if (data && data.ok) {
            if (typeof flashStatus === 'function') {
              flashStatus(L('Карта проекта открыта в отдельном окне ✓', 'Project map opened in standalone window ✓'));
            }
            return;
          }
        } catch {}
      }

      const modal = document.getElementById('projectGraphModal');
      if (!modal) return;
      if (requestedFocus) {
        pgPrepareFocusState(requestedFocus);
      }
      pgState.open = true;
      if (typeof animateModalOverlayState === 'function') {
        animateModalOverlayState(modal, true, { useVisibleClass: true });
      } else {
        modal.classList.add('visible');
      }
      pgBindCanvasEvents();
      pgSyncCanvasSize();
      if (typeof requestAnimationFrame === 'function') {
        requestAnimationFrame(function () {
          if (!pgState.open) return;
          pgSyncCanvasSize();
          pgDrawGraph();
        });
      }
      pgRenderWorkspaceSelect();
      pgRenderToolbarAndStats();
      pgRenderInspector();
      if (typeof applyUiLanguageDom === 'function') {
        applyUiLanguageDom(getUiLanguage());
      }
      if (typeof applyPanelUiScaleDom === 'function') {
        applyPanelUiScaleDom((typeof currentState === 'object' && currentState && currentState.panelUiScale) || (typeof _activePanelUiScaleMode !== 'undefined' ? _activePanelUiScaleMode : 'auto'), false);
      }
      void pgLoadWorkspaces();
      void pgLoadGraph({ silent: true });
    }

    function closeProjectGraphModal() {
      pgAbortActiveAiRequest();
      pgClearAiMapOverlay();
      if (pgIsStandaloneView()) {
        try {
          window.close();
        } catch {}
        return;
      }
      const modal = document.getElementById('projectGraphModal');
      if (modal) {
        if (typeof animateModalOverlayState === 'function') {
          animateModalOverlayState(modal, false, { useVisibleClass: true });
        } else {
          modal.classList.remove('visible');
        }
      }
      pgState.open = false;
      pgState.symbolSeq = (pgState.symbolSeq || 0) + 1;
      pgState.symbolLoading = false;
      if (pgState.semanticTimer) {
        clearTimeout(pgState.semanticTimer);
        pgState.semanticTimer = 0;
      }
      pgState.semanticSeq = (pgState.semanticSeq || 0) + 1;
      pgState.semanticLoading = false;
      pgStopLoop();
      if (typeof pgCloseToolbarPopovers === 'function') pgCloseToolbarPopovers();
      if (typeof pgToggleAskAiMenu === 'function') pgToggleAskAiMenu(false);
      if (typeof pgToggleCartAuditMenu === 'function') pgToggleCartAuditMenu(false);
      pgCloseNodeContextMenu();
      pgUpdateHoverTooltip(null, 0, 0);
    }

    function pgSetGraphMode(mode) {
      const next = mode === 'local' ? 'local' : 'global';
      if (next === 'local') {
        const selNode = pgState.selectedNodeId ? pgState.nodeById.get(pgState.selectedNodeId) : null;
        let candidate = '';
        if (selNode && selNode.isFolder) {
          candidate = selNode.topHubFile || (selNode.fileIds && selNode.fileIds[0]) || '';
        } else if (selNode && selNode.isSymbol) {
          candidate = selNode.file || pgState.symbolFile || '';
        } else if (typeof pgState.selectedNodeId === 'string' && pgState.selectedNodeId.indexOf('sym:') === 0) {
          candidate = pgState.symbolFile || pgState.focusFile || (pgState.rawGraphData?.nodes?.[0]?.id || '');
        } else {
          candidate = pgState.selectedNodeId || pgState.focusFile || (pgState.rawGraphData?.nodes?.[0]?.id || '');
        }
        if (!candidate) {
          flashStatus(L('Сначала выберите файл для локального режима', 'Select a file first for local mode'));
          return;
        }
        pgState.focusFile = candidate;
        pgState.viewLevel = 'files';
        pgState.drillFolder = '';
        pgState.symbolFile = '';
        pgState.symbolGraphData = null;
        pgState.symbolLoading = false;
        pgState.symbolSeq = (pgState.symbolSeq || 0) + 1;
      } else {
        pgState.focusFile = '';
      }
      pgState.mode = next;
      pgRenderToolbarAndStats();
      void pgLoadGraph({ silent: true });
    }

    function pgSetViewLevel(level) {
      if (level === 'symbols') {
        if (typeof pgOpenSymbolsForSelected === 'function') {
          pgOpenSymbolsForSelected();
        }
        return;
      }
      const next = level === 'files' ? 'files' : 'folders';
      pgState.symbolSeq = (pgState.symbolSeq || 0) + 1;
      pgState.symbolLoading = false;
      if (pgState.viewLevel === 'symbols') {
        pgState.symbolFile = '';
        pgState.symbolGraphData = null;
      }
      if (pgState.mode === 'local' && next === 'folders') {
        pgState.mode = 'global';
      pgState.cycleIsolateActive = false;
      pgState._cyclePrevView = null;
        pgState.focusFile = '';
        pgState.viewLevel = 'folders';
        pgState.drillFolder = '';
        pgState.selectedNodeId = '';
        pgRenderToolbarAndStats();
        void pgLoadGraph({ silent: true });
        return;
      }
      pgState.viewLevel = next;
      pgState.drillFolder = '';
      if (next === 'folders') {
        pgState.cycleIsolateActive = false;
        pgState.activeCycleIdx = -1;
        pgState._cyclePrevView = null;
        if (typeof pgRebuildActiveCycleSubsets === 'function') pgRebuildActiveCycleSubsets();
      }
      pgState.activeClusterId = '';
      pgState.activeLayerTier = null;
      pgState.hoveredLayerTier = null;
      pgState.layerHeaderRects = [];
      pgState.selectedNodeId = '';
      if (pgState.rawGraphData) {
        pgHydrateSimulation(pgState.rawGraphData);
      } else {
        void pgLoadGraph({ silent: true });
      }
    }

    function pgSetLayoutMode(layout) {
      const next = layout === 'force' ? 'force' : 'layered';
      if (pgState.layoutMode === next) return;
      pgState.layoutMode = next;
      pgState.activeLayerTier = null;
      pgState.hoveredLayerTier = null;
      pgState.layerHeaderRects = [];
      if (pgState.viewLevel === 'symbols') {
        const symData = pgState.symbolGraphData;
        if (symData && Array.isArray(symData.nodes) && symData.nodes.length > 0) {
          pgHydrateSimulation(symData);
        } else {
          pgRenderToolbarAndStats();
        }
      } else if (pgState.rawGraphData) {
        pgHydrateSimulation(pgState.rawGraphData);
      } else {
        pgRenderToolbarAndStats();
      }
    }

    function pgDrillIntoFolder(folderKey) {
      const key = String(folderKey || '').trim();
      if (!key) return;
      pgState.symbolSeq = (pgState.symbolSeq || 0) + 1;
      pgState.symbolLoading = false;
      pgState.symbolFile = '';
      pgState.symbolGraphData = null;
      pgState.drillFolder = key;
      pgState.cycleIsolateActive = false;
      pgState.viewLevel = 'files';
      pgState.activeClusterId = '';
      pgState.activeLayerTier = null;
      pgState.hoveredLayerTier = null;
      pgState.layerHeaderRects = [];
      pgState.selectedNodeId = '';
      if (pgState.rawGraphData) {
        pgHydrateSimulation(pgState.rawGraphData);
      }
    }

    function pgExitFolderDrill() {
      pgState.drillFolder = '';
      pgState.viewLevel = 'folders';
      pgState.activeClusterId = '';
      pgState.activeLayerTier = null;
      pgState.hoveredLayerTier = null;
      pgState.layerHeaderRects = [];
      pgState.selectedNodeId = '';
      if (pgState.rawGraphData) {
        pgHydrateSimulation(pgState.rawGraphData);
      }
    }

    function pgOpenFileFromFolder(fileId) {
      const targetId = String(fileId || '').trim();
      if (!targetId) return;
      pgState.drillFolder = '';
      pgState.viewLevel = 'files';
      pgState.activeClusterId = '';
      pgState.activeLayerTier = null;
      pgState.hoveredLayerTier = null;
      pgState.layerHeaderRects = [];
      pgState.selectedNodeId = targetId;
      if (pgState.rawGraphData) {
        pgHydrateSimulation(pgState.rawGraphData);
        const node = pgState.nodeById.get(targetId);
        if (node) {
          pgState.camX = node.x;
          pgState.camY = node.y;
          pgDrawGraph();
        }
      }
    }

    function pgExitToMainView() {
      pgState.symbolSeq = (pgState.symbolSeq || 0) + 1;
      pgState.symbolLoading = false;
      pgState.symbolFile = '';
      pgState.symbolGraphData = null;
      pgState.mode = 'global';
      pgState.cycleIsolateActive = false;
      pgState._cyclePrevView = null;
      pgState.focusFile = '';
      pgState.drillFolder = '';
      pgState.viewLevel = 'folders';
      pgState.activeClusterId = '';
      pgState.activeLayerTier = null;
      pgState.hoveredLayerTier = null;
      pgState.layerHeaderRects = [];
      pgState.selectedNodeId = '';
      pgRenderToolbarAndStats();
      void pgLoadGraph({ silent: true });
    }

    function pgFocusSelectedNode() {
      if (!pgState.selectedNodeId) return;
      const selNode = pgState.nodeById.get(pgState.selectedNodeId);
      if (selNode && selNode.isFolder) {
        pgDrillIntoFolder(selNode.folderKey);
        return;
      }
      const targetFile = (selNode && selNode.isSymbol)
        ? (selNode.file || pgState.symbolFile || '')
        : (typeof pgResolveFileTargetFromNode === 'function'
            ? pgResolveFileTargetFromNode(pgState.selectedNodeId)
            : pgState.selectedNodeId);
      if (!targetFile) return;
      pgState.focusFile = targetFile;
      pgState.mode = 'local';
      pgState.viewLevel = 'files';
      pgState.drillFolder = '';
      pgState.symbolFile = '';
      pgState.symbolGraphData = null;
      pgState.symbolLoading = false;
      pgState.symbolSeq = (pgState.symbolSeq || 0) + 1;
      pgRenderToolbarAndStats();
      void pgLoadGraph({ silent: true });
    }

    function pgRefreshGraph() {
      void pgLoadGraph({ silent: false, refresh: true });
    }

    function pgCloseToolbarPopovers() {
      pgState.openPopover = '';
      const pairs = [
        ['pgViewPopover', 'pgViewPopoverBtn'],
        ['pgExportPopover', 'pgExportPopoverBtn'],
      ];
      for (let i = 0; i < pairs.length; i++) {
        const panel = document.getElementById(pairs[i][0]);
        const btn = document.getElementById(pairs[i][1]);
        if (panel) panel.hidden = true;
        if (btn) btn.setAttribute('aria-expanded', 'false');
      }
    }

    function pgToggleToolbarPopover(which) {
      const target = which === 'export' ? 'export' : 'view';
      const next = pgState.openPopover === target ? '' : target;
      pgCloseToolbarPopovers();
      if (!next) return;
      pgState.openPopover = next;
      const panelId = next === 'export' ? 'pgExportPopover' : 'pgViewPopover';
      const btnId = next === 'export' ? 'pgExportPopoverBtn' : 'pgViewPopoverBtn';
      const panel = document.getElementById(panelId);
      const btn = document.getElementById(btnId);
      if (panel) panel.hidden = false;
      if (btn) btn.setAttribute('aria-expanded', 'true');
    }

    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      document.addEventListener('pointerdown', function (ev) {
        if (!pgState.openPopover) return;
        const tgt = ev && ev.target;
        if (tgt && typeof tgt.closest === 'function' && tgt.closest('.pg-popover-wrap')) return;
        pgCloseToolbarPopovers();
      });
      document.addEventListener('keydown', function (ev) {
        if (!pgState.open) return;
        if (ev && ev.key === 'Escape' && pgState.openPopover) {
          if (typeof ev.preventDefault === 'function') ev.preventDefault();
          if (typeof ev.stopImmediatePropagation === 'function') ev.stopImmediatePropagation();
          if (typeof ev.stopPropagation === 'function') ev.stopPropagation();
          pgCloseToolbarPopovers();
        }
      });
    }

    function pgToggleFilter(kind) {
      if (kind === 'tests') {
        pgState.includeTests = !pgState.includeTests;
        pgRenderToolbarAndStats();
        void pgLoadGraph({ silent: true });
      } else if (kind === 'docs') {
        pgState.includeDocs = !pgState.includeDocs;
        pgRenderToolbarAndStats();
        void pgLoadGraph({ silent: true });
      } else if (kind === 'worktrees') {
        pgState.includeWorktrees = !pgState.includeWorktrees;
        pgRenderToolbarAndStats();
        void pgLoadGraph({ silent: true });
      } else if (kind === 'labels') {
        pgState.showLabels = !pgState.showLabels;
        pgRenderToolbarAndStats();
        pgDrawGraph();
      } else if (kind === 'hulls') {
        pgState.showHulls = !pgState.showHulls;
        pgRenderToolbarAndStats();
        pgDrawGraph();
      } else if (kind === 'bundling') {
        pgState.edgeBundling = !pgState.edgeBundling;
        pgRenderToolbarAndStats();
        pgDrawGraph();
      } else if (kind === 'minimap') {
        pgState.showMinimap = !pgState.showMinimap;
        pgState.minimapUserOverride = true;
        pgRenderToolbarAndStats();
        pgDrawGraph();
      } else if (kind === 'webgl') {
        if (pgState.renderMode === 'webgl2' || pgState.webglActive) {
          pgState.renderMode = '2d';
        } else {
          pgState.renderMode = 'webgl2';
        }
        pgDrawGraph();
        pgRenderToolbarAndStats();
      }
    }

    function pgChangeNodeLimit(val) {
      const cap = Math.max(50, Math.min(25000, Math.floor(Number(val) || 220)));
      pgState.maxNodes = cap;
      pgRenderToolbarAndStats();
      if (pgState.mode === 'global' && pgState.viewLevel !== 'symbols') {
        void pgLoadGraph({ silent: true });
      }
    }

    function pgChangeDepth(val) {
      const n = Math.max(1, Math.min(3, Math.floor(Number(val) || 2)));
      pgState.depth = n;
      if (pgState.mode === 'local' && pgState.focusFile) {
        void pgLoadGraph({ silent: true });
      }
    }

    function pgFilterCluster(clusterId) {
      const cid = String(clusterId || '');
      pgState.activeClusterId = pgState.activeClusterId === cid ? '' : cid;
      pgRenderClusterPills();
      pgDrawGraph();
    }

    function onProjectGraphSearch(val) {
      pgState.searchQuery = String(val || '');
      const clearBtn = document.getElementById('pgSearchClearBtn');
      if (clearBtn) clearBtn.style.display = pgState.searchQuery.trim() ? 'inline-flex' : 'none';
      const q = pgState.searchQuery.trim().toLowerCase();
      if (q) {
        const exact = pgState.nodes.find(function (n) { return n.label.toLowerCase() === q || n.id.toLowerCase() === q; });
        const firstHit = exact || pgState.nodes.find(function (n) { return n.id.toLowerCase().indexOf(q) !== -1; });
        if (firstHit) {
          pgState.selectedNodeId = firstHit.id;
          pgState.camX = firstHit.x;
          pgState.camY = firstHit.y;
          pgState.camScale = Math.max(pgState.camScale, 1.05);
          if (pgState.lens === 'blast') pgState.blastUseGitDiff = false;
          if (typeof pgRefreshLensState === 'function') pgRefreshLensState();
          pgRenderInspector();
        }
      }
      if (pgState.semanticSearchEnabled && typeof pgScheduleSemanticSearch === 'function') {
        pgScheduleSemanticSearch(pgState.searchQuery);
      }
      pgStartLoop();
    }

    function pgClearSearch() {
      const inp = document.getElementById('pgSearchInput');
      if (inp) inp.value = '';
      onProjectGraphSearch('');
    }

    function pgZoomStep(mode) {
      if (mode === 'fit') {
        pgFitView();
        return;
      }
      const factor = mode === 'in' ? 1.24 : 0.8;
      pgState.camScale = Math.max(0.18, Math.min(8.0, pgState.camScale * factor));
      pgDrawGraph();
    }

    function pgSetInspectorTab(tab) {
      pgState.inspectorTab = (tab === 'imports' || tab === 'overview') ? tab : 'blast';
      pgRenderInspector();
    }

    function pgSelectNodeById(nodeId) {
      let node = nodeId ? pgState.nodeById.get(nodeId) : null;
      if (!node && nodeId && (pgState.viewLevel === 'symbols' || (pgState.graphData && pgState.graphData.isMacro) || Boolean(pgState.drillFolder)) && pgState.rawGraphData) {
        const rawNodes = Array.isArray(pgState.rawGraphData.nodes) ? pgState.rawGraphData.nodes : [];
        if (rawNodes.some(function (rn) { return rn.id === nodeId; })) {
          if (pgState.viewLevel === 'symbols') {
            pgState.symbolSeq = (pgState.symbolSeq || 0) + 1;
            pgState.symbolLoading = false;
            pgState._pendingSymbolTarget = '';
            pgState.symbolFile = '';
            pgState.symbolGraphData = null;
          }
          pgState.drillFolder = '';
          pgState.viewLevel = 'files';
          pgState.selectedNodeId = nodeId;
          pgState.blastUseGitDiff = false;
          pgHydrateSimulation(pgState.rawGraphData);
          node = pgState.nodeById.get(nodeId);
          if (node) {
            pgState.camX = node.x;
            pgState.camY = node.y;
            pgDrawGraph();
          }
          return;
        }
      }
      if (!node) return;
      pgState.selectedNodeId = node.id;
      if (pgState.lens === 'blast') pgState.blastUseGitDiff = false;
      pgState.camX = node.x;
      pgState.camY = node.y;
      if (typeof pgRefreshLensState === 'function') pgRefreshLensState();
      pgRenderInspector();
      pgStartLoop();
    }

    async function pgCopySelectedPath() {
      const node = pgState.selectedNodeId ? pgState.nodeById.get(pgState.selectedNodeId) : null;
      if (!node) return;
      const copyText = node.isFolder
        ? (node.folderKey || node.dir || node.label || (typeof node.id === 'string' && node.id.indexOf('folder:') === 0 ? node.id.slice(7) : node.id))
        : (node.isSymbol
            ? ((node.file || '') + (node.startLine ? (':' + node.startLine) : ''))
            : node.id);
      if (!copyText) return;
      try {
        if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
          await navigator.clipboard.writeText(copyText);
        }
        flashStatus(L('Путь скопирован: ', 'Path copied: ') + copyText);
      } catch {
        flashStatus(copyText);
      }
    }

    function pgSendToComposer() {
      const node = pgState.selectedNodeId ? pgState.nodeById.get(pgState.selectedNodeId) : null;
      if (!node) return;
      const targetFile = node.isFolder
        ? (node.topHubFile || (node.fileIds && node.fileIds[0]) || '')
        : (node.isSymbol ? (node.file || '') : node.id);
      if (!targetFile) return;
      if (typeof pgInsertFilesIntoComposer === 'function') {
        pgInsertFilesIntoComposer([targetFile]);
        return;
      }
      const token = '@file:' + targetFile;
      if (pgIsStandaloneView()) {
        try {
          if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
            Promise.resolve(navigator.clipboard.writeText(token + ' ')).catch(function () {});
          }
        } catch {}
        flashStatus(L('Скопировано для вставки в чат: ', 'Copied to paste in chat: ') + token);
        return;
      }
      const inputEl = document.getElementById('smartComposerInput');
      if (inputEl) {
        const cur = inputEl.value || '';
        if (cur.indexOf(token) === -1) {
          const sep = cur && !/\s$/.test(cur) ? ' ' : '';
          inputEl.value = cur + sep + token + ' ';
        }
        if (typeof _smartLastDraft !== 'undefined') {
          _smartLastDraft = inputEl.value;
        }
        if (typeof renderSmartComposerMirror === 'function') {
          renderSmartComposerMirror();
        }
      }
      closeProjectGraphModal();
      if (inputEl) {
        inputEl.focus();
      }
      flashStatus(L('Добавлено в Композер: ', 'Added to Composer: ') + token);
    }

    let _pgAiListenersAttached = false;

    function pgEnsureAiListeners() {
      if (_pgAiListenersAttached || typeof document === 'undefined' || typeof document.addEventListener !== 'function') {
        return;
      }
      _pgAiListenersAttached = true;
      document.addEventListener('click', function (ev) {
        const target = ev.target;
        if (pgState.ctxMenuOpen) {
          const inCtxMenu = target && target.closest && target.closest('#pgNodeContextMenu');
          if (!inCtxMenu) {
            pgCloseNodeContextMenu();
          } else {
            const subTrigger = target.closest('.pg-ctx-submenu-trigger');
            if (subTrigger) {
              if (typeof ev.preventDefault === 'function') ev.preventDefault();
              if (typeof ev.stopPropagation === 'function') ev.stopPropagation();
              const wrap = subTrigger.closest('.pg-ctx-submenu-wrap');
              const menuEl = document.getElementById('pgNodeContextMenu');
              const wasOpen = Boolean(wrap && wrap.classList && wrap.classList.contains('is-open'));
              if (menuEl && typeof menuEl.querySelectorAll === 'function') {
                const wraps = menuEl.querySelectorAll('.pg-ctx-submenu-wrap');
                for (let i = 0; i < wraps.length; i++) {
                  if (wraps[i].classList) wraps[i].classList.remove('is-open');
                  const tr = typeof wraps[i].querySelector === 'function' ? wraps[i].querySelector('.pg-ctx-submenu-trigger') : null;
                  if (tr && typeof tr.setAttribute === 'function') tr.setAttribute('aria-expanded', 'false');
                }
              }
              if (wrap && !wasOpen) {
                if (wrap.classList) wrap.classList.add('is-open');
                if (typeof subTrigger.setAttribute === 'function') subTrigger.setAttribute('aria-expanded', 'true');
              }
              return;
            }
          }
        }
        if (pgState.cartAuditMenuOpen) {
          if (!target || !target.closest || (!target.closest('#pgCartAuditMenu') && !target.closest('#pgCartAuditBtn'))) {
            if (typeof pgToggleCartAuditMenu === 'function') pgToggleCartAuditMenu(false);
          }
        }
        if (!pgState.aiMenuOpen) return;
        if (target && target.closest && (target.closest('#pgAskAiMenu') || target.closest('#pgActionAskAiBtn'))) {
          return;
        }
        pgToggleAskAiMenu(false);
      });
      document.addEventListener('keydown', function (ev) {
        if (ev.key === 'Escape') {
          if (!pgState.open) return;
          if (pgState.ctxMenuOpen) {
            if (typeof ev.preventDefault === 'function') ev.preventDefault();
            if (typeof ev.stopImmediatePropagation === 'function') ev.stopImmediatePropagation();
            if (typeof ev.stopPropagation === 'function') ev.stopPropagation();
            pgCloseNodeContextMenu();
            return;
          }
          if (pgState.cartAuditMenuOpen) {
            if (typeof ev.preventDefault === 'function') ev.preventDefault();
            if (typeof ev.stopImmediatePropagation === 'function') ev.stopImmediatePropagation();
            if (typeof ev.stopPropagation === 'function') ev.stopPropagation();
            if (typeof pgToggleCartAuditMenu === 'function') pgToggleCartAuditMenu(false);
            return;
          }
          if (pgState.aiMenuOpen) {
            if (typeof ev.preventDefault === 'function') ev.preventDefault();
            if (typeof ev.stopImmediatePropagation === 'function') ev.stopImmediatePropagation();
            if (typeof ev.stopPropagation === 'function') ev.stopPropagation();
            pgToggleAskAiMenu(false);
            return;
          }
        }
        if (ev.key === 'Enter' && !ev.shiftKey && ev.target && ev.target.id === 'pgAiQuestionInput') {
          if (typeof ev.preventDefault === 'function') ev.preventDefault();
          void pgSubmitCustomAiQuestion();
        }
      });
      if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
        window.addEventListener('pagehide', function () {
          pgAbortActiveAiRequest();
        });
      }
    }

    function pgCloseNodeContextMenu() {
      pgState.ctxMenuOpen = false;
      pgState.ctxMenuNodeId = '';
      const menuEl = document.getElementById('pgNodeContextMenu');
      if (menuEl) {
        menuEl.hidden = true;
        if (menuEl.classList) {
          menuEl.classList.remove('pg-ctx-flip-left', 'pg-ctx-flip-up');
        }
      }
    }

    function pgOpenNodeContextMenu(node, sx, sy) {
      if (!node) return;
      pgEnsureAiListeners();
      pgToggleAskAiMenu(false);
      pgUpdateHoverTooltip(null, 0, 0);

      pgState.selectedNodeId = node.id;
      if (pgState.lens === 'blast') pgState.blastUseGitDiff = false;
      if (typeof pgRefreshLensState === 'function') pgRefreshLensState();
      pgRenderInspector();
      pgStartLoop();

      const menuEl = document.getElementById('pgNodeContextMenu');
      const stageEl = document.getElementById('pgCanvasStage');
      if (!menuEl) return;

      const icon = node.isSymbol ? 'ƒ ' : '';
      const title = node.label || node.id;
      const targetCartId = node.isSymbol && node.file ? node.file : node.id;
      const inCart = Boolean(
        pgState.contextCart && (
          pgState.contextCart.has(targetCartId) ||
          (node.isFolder && Array.isArray(node.fileIds) && node.fileIds.some(function (fid) { return pgState.contextCart.has(fid); }))
        )
      );

      const nodeItems = [];
      if (node.isFolder) {
        nodeItems.push({ arg: 'drill', label: L('Раскрыть папку', 'Open folder') });
        nodeItems.push({ arg: 'focus', label: L('Фокус (1–2 хопа)', 'Focus (1–2 hops)') });
      } else if (node.isSymbol) {
        nodeItems.push({ arg: 'focus', label: L('Фокус', 'Focus') });
      } else {
        nodeItems.push({ arg: 'focus', label: L('Фокус (1–2 хопа)', 'Focus (1–2 hops)') });
        nodeItems.push({ arg: 'symbols', label: L('ƒ Символы файла', 'ƒ File symbols') });
      }
      nodeItems.push({ arg: 'path', label: L('⇄ Найти путь A→B', '⇄ Find path A→B') });
      nodeItems.push({
        arg: 'cart',
        label: inCart
          ? L('✓ Убрать из пакета', '✓ Remove from bundle')
          : L('＋ Добавить в пакет', '＋ Add to bundle'),
      });
      nodeItems.push({ arg: 'composer', label: L('Добавить @file в Композер', 'Add @file to Composer') });
      nodeItems.push({ arg: 'copy', label: L('Копировать путь', 'Copy path') });

      const explainLbl = node.isFolder
        ? L('Объяснить, за что отвечает папка', 'Explain what this folder does')
        : (node.isSymbol
            ? L('Объяснить, за что отвечает символ', 'Explain what this symbol does')
            : L('Объяснить, за что отвечает файл', 'Explain what this file does'));

      const llmItems = [
        { arg: 'ai:explain', label: explainLbl },
        { arg: 'ai:risks', label: L('Зависимости и риски (Blast Radius)', 'Dependencies & risks (Blast Radius)') },
        { arg: 'ai:bugs', label: L('Найти баги и слабые места', 'Find bugs & weak spots') },
        { arg: 'ai:tests', label: L('Что проверить тестами', 'What to cover with tests') },
        { arg: 'ai:custom', label: L('Задать свой вопрос…', 'Ask a custom question…') },
      ];

      const chatItems = [
        { arg: 'chat:explain', label: explainLbl },
        { arg: 'chat:risks', label: L('Зависимости и риски (Blast Radius)', 'Dependencies & risks (Blast Radius)') },
        { arg: 'chat:bugs', label: L('Найти баги и слабые места', 'Find bugs & weak spots') },
        { arg: 'chat:tests', label: L('Что проверить тестами', 'What to cover with tests') },
        { arg: 'ai:composer', label: L('Свой вопрос в Умном Композере…', 'Custom question in Smart Composer…') },
      ];

      const renderBtn = function (item) {
        return '<button type="button" class="pg-ai-menu-item" role="menuitem" data-action="pgCtxAction" data-arg="' +
          escapeHtml(item.arg) + '">' + escapeHtml(item.label) + '</button>';
      };

      const renderSubmenu = function (id, label, badge, items) {
        return '<div class="pg-ctx-submenu-wrap" data-ctx-submenu="' + escapeHtml(id) + '">' +
          '<button type="button" class="pg-ai-menu-item pg-ctx-submenu-trigger" role="menuitem" aria-haspopup="menu" aria-expanded="false">' +
            '<span class="pg-ctx-submenu-lbl">' + escapeHtml(label) + '</span>' +
            '<span class="pg-ctx-submenu-meta">' +
              '<span class="pg-ctx-submenu-badge">' + escapeHtml(badge) + '</span>' +
              '<span class="pg-ctx-submenu-arrow" aria-hidden="true">▸</span>' +
            '</span>' +
          '</button>' +
          '<div class="pg-ctx-submenu" role="menu">' + items.map(renderBtn).join('') + '</div>' +
        '</div>';
      };

      const cartCount = pgState.contextCart ? pgState.contextCart.size : 0;
      const cartSubmenuHtml = cartCount >= 2
        ? renderSubmenu(
            'cart',
            L('Аудит пакета (' + cartCount + ' ф.)', 'Audit bundle (' + cartCount + ' f.)'),
            L('Группа', 'Group'),
            [
              { arg: 'cart-chat:bugs', label: L('Найти баги и проблемы (новый чат)', 'Find bugs & issues (new chat)') },
              { arg: 'cart-chat:risks', label: L('Связи и риски группы (новый чат)', 'Group links & risks (new chat)') },
              { arg: 'cart-chat:explain', label: L('Объяснить связку модулей (новый чат)', 'Explain module interplay (new chat)') },
              { arg: 'cart-chat:tests', label: L('План тестов для группы (новый чат)', 'Test plan for bundle (new chat)') },
              { arg: 'cart-composer:bugs', label: L('Аудит багов в Умный Композер…', 'Bug audit in Smart Composer…') },
            ]
          )
        : '';

      menuEl.innerHTML =
        '<div class="pg-ctx-header" title="' + escapeHtml(node.id) + '">' + icon + escapeHtml(title) + '</div>' +
        nodeItems.map(renderBtn).join('') +
        '<div class="pg-ctx-sep" role="separator"></div>' +
        '<div class="pg-ctx-section-lbl">' + escapeHtml(L('Спросить ИИ', 'Ask AI')) + '</div>' +
        renderSubmenu('llm', L('Спросить LLM', 'Ask local LLM'), L('Лок. ИИ', 'Local AI'), llmItems) +
        renderSubmenu('chat', L('Спросить в чате', 'Ask in new chat'), L('Новый чат', 'New chat'), chatItems) +
        cartSubmenuHtml;

      menuEl.hidden = false;
      pgState.ctxMenuOpen = true;
      pgState.ctxMenuNodeId = node.id;

      const stageW = (stageEl && stageEl.clientWidth) ? stageEl.clientWidth : (pgState.width || 900);
      const stageH = (stageEl && stageEl.clientHeight) ? stageEl.clientHeight : (pgState.height || 600);
      const menuW = menuEl.offsetWidth || 256;
      const menuH = menuEl.offsetHeight || 340;
      const pad = 8;
      const left = Math.max(pad, Math.min(Math.round(sx), Math.max(pad, stageW - menuW - pad)));
      const top = Math.max(pad, Math.min(Math.round(sy), Math.max(pad, stageH - menuH - pad)));
      menuEl.style.left = left + 'px';
      menuEl.style.top = top + 'px';
      if (menuEl.classList && typeof menuEl.classList.toggle === 'function') {
        const flipLeft = (left + menuW + 256 + pad) > stageW;
        const flipUp = (top + menuH + 60) > stageH;
        menuEl.classList.toggle('pg-ctx-flip-left', flipLeft);
        menuEl.classList.toggle('pg-ctx-flip-up', flipUp);
      }
    }

    function pgRunNodeContextAction(actionKey) {
      const targetId = pgState.ctxMenuNodeId || pgState.selectedNodeId;
      const node = targetId ? pgState.nodeById.get(targetId) : null;
      pgCloseNodeContextMenu();
      if (!node) return;
      pgState.selectedNodeId = node.id;

      const key = String(actionKey || '');
      if (key === 'drill') {
        if (node.isFolder) pgDrillIntoFolder(node.folderKey);
        return;
      }
      if (key === 'focus') {
        if (node.isFolder) {
          pgSetGraphMode('local');
        } else {
          pgFocusSelectedNode();
        }
        return;
      }
      if (key === 'symbols') {
        pgOpenSymbolsForSelected();
        return;
      }
      if (key === 'path') {
        pgStartPathFromSelected();
        return;
      }
      if (key === 'cart') {
        pgToggleNodeInCart(node.id);
        return;
      }
      if (key === 'composer') {
        pgSendToComposer();
        return;
      }
      if (key === 'copy') {
        void pgCopySelectedPath();
        return;
      }
      if (key.indexOf('cart-chat:') === 0) {
        void pgRunCartAudit('chat:' + key.slice(10));
        return;
      }
      if (key.indexOf('cart-composer:') === 0) {
        void pgRunCartAudit('composer:' + key.slice(14));
        return;
      }
      if (key.indexOf('chat:') === 0) {
        void pgAskInNewProjectChat(key.slice(5), node);
        return;
      }
      if (key.indexOf('ai:') === 0) {
        void pgRunAiPreset(key.slice(3));
      }
    }

    function pgToggleAskAiMenu(forceState) {
      pgEnsureAiListeners();
      const menuEl = document.getElementById('pgAskAiMenu');
      const btnEl = document.getElementById('pgActionAskAiBtn');
      const node = pgState.selectedNodeId ? pgState.nodeById.get(pgState.selectedNodeId) : null;
      const nextOpen = typeof forceState === 'boolean' ? forceState : !pgState.aiMenuOpen;
      if (nextOpen && !node) {
        flashStatus(L('Сначала выберите файл или папку на карте', 'Select a file or folder on the graph first'));
        return;
      }
      pgState.aiMenuOpen = nextOpen;
      if (menuEl) menuEl.hidden = !nextOpen;
      if (btnEl) btnEl.setAttribute('aria-expanded', nextOpen ? 'true' : 'false');
    }

    function pgBuildNodeAiContext(node) {
      if (!node) return null;
      const incoming = (pgState.inNeighbors && pgState.inNeighbors.get(node.id)) || [];
      const outgoing = (pgState.outNeighbors && pgState.outNeighbors.get(node.id)) || [];
      const targetFile = node.isFolder
        ? (node.topHubFile || (node.fileIds && node.fileIds[0]) || node.id)
        : (node.isSymbol ? (node.file || node.id) : node.id);
      const topIncoming = incoming.slice(0, 6).map(function (e) { return e.id; }).filter(Boolean);
      const topOutgoing = outgoing.slice(0, 6).map(function (e) { return e.id; }).filter(Boolean);
      const hop1Set = new Set([node.id]);
      for (let i = 0; i < incoming.length; i++) {
        if (incoming[i] && incoming[i].id) hop1Set.add(incoming[i].id);
      }
      const hop2List = [];
      const hop2Seen = new Set();
      if (pgState.inNeighbors) {
        for (let i = 0; i < incoming.length && hop2List.length < 24; i++) {
          const depId = incoming[i] && incoming[i].id;
          if (!depId) continue;
          const second = pgState.inNeighbors.get(depId) || [];
          for (let j = 0; j < second.length; j++) {
            const sId = second[j] && second[j].id;
            if (sId && !hop1Set.has(sId) && !hop2Seen.has(sId)) {
              hop2Seen.add(sId);
              hop2List.push(sId);
            }
          }
        }
      }
      const rawFolderFiles = node.isFolder && Array.isArray(node.fileIds)
        ? node.fileIds.filter(Boolean)
        : [];
      const folderFiles = rawFolderFiles.slice(0, 8);
      const testMap = (pgState.rawGraphData && typeof pgState.rawGraphData.testFilesByTarget === 'object' && pgState.rawGraphData.testFilesByTarget) || null;
      const relatedTestsSet = new Set();
      const collectTestsFor = function (fileId) {
        if (!testMap || !fileId) return;
        const arr = testMap[fileId];
        if (Array.isArray(arr)) {
          for (let k = 0; k < arr.length; k++) {
            if (arr[k]) relatedTestsSet.add(arr[k]);
          }
        }
      };
      if (node.isFolder) {
        for (let i = 0; i < rawFolderFiles.length; i++) collectTestsFor(rawFolderFiles[i]);
      } else {
        collectTestsFor(targetFile);
      }
      const relatedTestsAll = Array.from(relatedTestsSet);
      const inCycle = Boolean(node.inCycle || (pgState.cycleNodeSet && pgState.cycleNodeSet.has(node.id)));
      return {
        nodeId: node.id,
        targetFile: targetFile,
        nodeLabel: node.label || node.id,
        isFolder: Boolean(node.isFolder),
        isSymbol: Boolean(node.isSymbol),
        symbolName: node.isSymbol ? (node.label || '') : '',
        startLine: node.isSymbol ? Number(node.startLine || 0) : 0,
        endLine: node.isSymbol ? Number(node.endLine || 0) : 0,
        lines: Number(node.lines || 0),
        inCount: Math.max(incoming.length, Number(node.inDeg || 0)),
        outCount: Math.max(outgoing.length, Number(node.outDeg || 0)),
        topIncoming: topIncoming,
        topOutgoing: topOutgoing,
        topHop2Incoming: hop2List.slice(0, 6),
        hop2Count: hop2List.length,
        relatedTests: relatedTestsAll.slice(0, 6),
        relatedTestsTotal: relatedTestsAll.length,
        folderFiles: folderFiles,
        folderFilesTotal: rawFolderFiles.length,
        isGod: Boolean(node.isGod || (node.godCount || 0) > 0),
        isFragile: Boolean(node.isFragile || (node.fragileCount || 0) > 0),
        inCycle: inCycle,
        reliabilityPct: Number(node.reliabilityPercent !== undefined ? node.reliabilityPercent : 100),
        clusterLabel: node.clusterLabel || '',
      };
    }

    function pgBuildAiPresetPrompt(preset, ctx) {
      if (!ctx) return '';
      const symLoc = ctx.startLine > 0
        ? (ctx.targetFile + ':L' + ctx.startLine + (ctx.endLine >= ctx.startLine ? ('-L' + ctx.endLine) : ''))
        : ctx.targetFile;
      const subject = ctx.isSymbol
        ? (ctx.symbolName + ' (' + symLoc + ')')
        : (ctx.isFolder ? (ctx.nodeLabel + L(' (хаб: ', ' (hub: ') + ctx.targetFile + ')') : ctx.targetFile);
      if (preset === 'explain') {
        return L(
          'Кратко объясни, за что отвечает ' + subject + ', какие ключевые функции/экспорты он предоставляет и как встроен в проект.',
          'Briefly explain the responsibility of ' + subject + ', its key exports/functions, and how it fits into the project.'
        );
      }
      if (preset === 'risks') {
        return L(
          'Проведи анализ зависимостей и радиуса поражения (Blast Radius) для ' + subject + ' (только анализ, без правки файлов):\n' +
          '1. Публичные контракты и экспорты: какие сигнатуры, форматы данных, события, IPC/API или shared state могут сломаться при изменении.\n' +
          '2. Прямые (1-й хоп) и транзитивные (2-й хоп) потребители: какие конкретные модули и вызовы затронет правка.\n' +
          '3. Неявные связи: конфиги, side-effects, порядок инициализации, циклы импортов.\n' +
          'Формат ответа: список рисков по приоритету (Critical / High / Medium) с указанием file:line, конкретной ловушки и короткого чек-листа безопасного изменения.',
          'Analyze dependencies and Blast Radius for ' + subject + ' (read-only analysis, do not edit files):\n' +
          '1. Public contracts & exports: signatures, data shapes, events, IPC/API, or shared state that can break on change.\n' +
          '2. Direct (1-hop) and transitive (2-hop) consumers: exact modules and call sites impacted by an edit.\n' +
          '3. Implicit coupling: configs, side effects, initialization order, and import cycles.\n' +
          'Output format: prioritized risk list (Critical / High / Medium) with file:line, exact failure trap, and a short safe-edit checklist.'
        );
      }
      if (preset === 'bugs') {
        const folderScopeRu = ctx.isFolder
          ? ' Обязательно проверь все файлы папки и стыки между ними, а не только хаб.'
          : '';
        const folderScopeEn = ctx.isFolder
          ? ' Inspect all files in the folder and their boundaries, not only the hub.'
          : '';
        return L(
          'Найди реальные потенциальные баги, гонки, утечки и слабые места обработки ошибок в ' + subject + '.' + folderScopeRu + ' Игнорируй косметику, стиль и общие советы; только аудит, файлы не редактируй.\n' +
          'Проверь по чек-листу:\n' +
          '1. Краевые случаи: null/undefined, пустые строки/массивы, границы чисел, Windows-пути.\n' +
          '2. Гонки и состояние: async/await, TOCTOU, неатомарные обновления shared state или кэша.\n' +
          '3. Утечки ресурсов: незакрытые таймеры/слушатели/AbortController, неограниченный рост Map/массивов.\n' +
          '4. Обработка ошибок и границы доверия: проглоченные исключения, неполный откат, невалидированные входы.\n' +
          'Формат ответа: Critical / High / Medium — для каждой находки укажи file:line, сценарий воспроизведения, последствие и минимальный фикс.',
          'Find real potential bugs, race conditions, leaks, and weak error handling in ' + subject + '.' + folderScopeEn + ' Skip style/cosmetics and generic advice; read-only audit, do not edit files.\n' +
          'Check specifically:\n' +
          '1. Edge cases: null/undefined, empty inputs, numeric bounds, Windows path handling.\n' +
          '2. Races & state: async/await ordering, TOCTOU, non-atomic shared state or cache updates.\n' +
          '3. Resource leaks: uncleaned timers/listeners/AbortController, unbounded Map/array growth.\n' +
          '4. Error handling & trust boundaries: swallowed exceptions, partial rollback, unvalidated inputs.\n' +
          'Output format: Critical / High / Medium — for each finding state file:line, reproduction scenario, impact, and smallest fix.'
        );
      }
      if (preset === 'tests') {
        return L(
          'Составь план тестового покрытия для ' + subject + ' (только план и сценарии, без создания файлов до подтверждения):\n' +
          '1. Сначала сверься с уже существующими тестами (если указаны в контексте связей) и не дублируй то, что уже покрыто.\n' +
          '2. Выдели критичные сценарии по уровням: Must-have (контракты для зависимых модулей), Edge (краевые/битые входы, ошибки, границы), Regression (гонки, таймауты, откат, хрупкие узлы и циклы).\n' +
          'Формат ответа: компактная таблица или список — приоритет, сценарий (Given/When/Then), целевой тест-файл и точная команда запуска.',
          'Design a test coverage plan for ' + subject + ' (plan and scenarios only, do not create files until confirmed):\n' +
          '1. Cross-check existing tests first (if listed in the relations context) and avoid duplicating already-covered cases.\n' +
          '2. Group scenarios by tier: Must-have (contracts for dependent modules), Edge (invalid/empty inputs, errors, bounds), Regression (races, timeouts, rollback, fragile/cyclic nodes).\n' +
          'Output format: compact table or list — priority, scenario (Given/When/Then), target test file, and exact run command.'
        );
      }
      return L(
        'Проанализируй ' + subject + ' и предложи ключевые улучшения.',
        'Analyze ' + subject + ' and suggest key improvements.'
      );
    }

    function pgFormatRelationNodeLabel(rawId) {
      const raw = String(rawId || '').trim();
      if (!raw) return '';
      const symMatch = /^sym:([^#]+)#([^:]+)(?::(\d+))?$/.exec(raw);
      if (symMatch) {
        return symMatch[2] + ' (' + symMatch[1] + (symMatch[3] ? (':' + symMatch[3]) : '') + ')';
      }
      if (raw.indexOf('folder:') === 0) {
        const folderName = raw.slice(7).replace(/\\/g, '/').replace(/\/+$/, '');
        return folderName ? (folderName + '/') : raw;
      }
      return raw.replace(/\\/g, '/');
    }

    function pgBuildNodeRelationsContextBlock(ctx) {
      if (!ctx) return '';
      const lines = [];
      const formatList = function (items, totalCount) {
        const labels = [];
        const seen = new Set();
        for (let i = 0; i < items.length; i++) {
          const lbl = pgFormatRelationNodeLabel(items[i]);
          if (lbl && !seen.has(lbl)) {
            seen.add(lbl);
            labels.push(lbl);
          }
        }
        if (labels.length === 0) return '';
        const extra = Math.max(0, Number(totalCount || 0) - labels.length);
        return labels.join(', ') + (extra > 0 ? L(' (и ещё +' + extra + ')', ' (+' + extra + ' more)') : '');
      };

      if (ctx.isFolder && Array.isArray(ctx.folderFiles) && ctx.folderFiles.length > 0) {
        const folderList = formatList(ctx.folderFiles, ctx.folderFilesTotal || ctx.folderFiles.length);
        if (folderList) {
          lines.push(L('Файлы в папке (' + (ctx.folderFilesTotal || ctx.folderFiles.length) + '): ', 'Files in folder (' + (ctx.folderFilesTotal || ctx.folderFiles.length) + '): ') + folderList);
        }
      }
      if (Array.isArray(ctx.topIncoming) && ctx.topIncoming.length > 0) {
        const incList = formatList(ctx.topIncoming, ctx.inCount);
        if (incList) {
          lines.push(L('Зависимые модули / Blast Radius (↙ ' + ctx.inCount + '): ', 'Dependent modules / Blast Radius (↙ ' + ctx.inCount + '): ') + incList);
        }
      }
      if (Array.isArray(ctx.topHop2Incoming) && ctx.topHop2Incoming.length > 0) {
        const hop2List = formatList(ctx.topHop2Incoming, ctx.hop2Count || ctx.topHop2Incoming.length);
        if (hop2List) {
          lines.push(L('2-й хоп Blast Radius (' + (ctx.hop2Count || ctx.topHop2Incoming.length) + '): ', '2nd-hop Blast Radius (' + (ctx.hop2Count || ctx.topHop2Incoming.length) + '): ') + hop2List);
        }
      }
      if (Array.isArray(ctx.topOutgoing) && ctx.topOutgoing.length > 0) {
        const outList = formatList(ctx.topOutgoing, ctx.outCount);
        if (outList) {
          lines.push(L('Импорты / зависимости (↗ ' + ctx.outCount + '): ', 'Imports / dependencies (↗ ' + ctx.outCount + '): ') + outList);
        }
      }
      if (Array.isArray(ctx.relatedTests) && ctx.relatedTests.length > 0) {
        const testsList = formatList(ctx.relatedTests, ctx.relatedTestsTotal || ctx.relatedTests.length);
        if (testsList) {
          lines.push(L('Связанные тесты (' + (ctx.relatedTestsTotal || ctx.relatedTests.length) + '): ', 'Related tests (' + (ctx.relatedTestsTotal || ctx.relatedTests.length) + '): ') + testsList);
        }
      }

      const meta = [];
      if (ctx.isGod) meta.push('God-module');
      if (ctx.isFragile) meta.push(L('Хрупкий (' + ctx.reliabilityPct + '%)', 'Fragile (' + ctx.reliabilityPct + '%)'));
      if (ctx.inCycle) meta.push(L('Цикл импортов', 'Import cycle'));
      if (ctx.clusterLabel) meta.push(L('кластер: ', 'cluster: ') + ctx.clusterLabel);
      if (meta.length > 0) {
        lines.push(L('Риски / метаданные: ', 'Risks / metadata: ') + meta.join(' · '));
      }

      if (lines.length === 0) return '';
      const header = L('[Контекст связей с карты проекта]', '[Project Map Relations Context]');
      return header + '\n- ' + lines.join('\n- ');
    }

    function pgFormatNodeRef(rawId) {
      const raw = String(rawId || '').trim();
      const symMatch = /^sym:([^#]+)#([^:]+)(?::(\d+))?$/.exec(raw);
      if (symMatch) {
        const filePath = symMatch[1];
        const symName = symMatch[2];
        const line = symMatch[3] || '';
        const slashIdx = filePath.lastIndexOf('/');
        const baseFile = slashIdx >= 0 ? filePath.slice(slashIdx + 1) : filePath;
        return {
          raw: raw,
          primary: symName,
          secondary: baseFile + (line ? (':' + line) : ''),
          file: filePath,
          line: line,
          isSymbol: true,
        };
      }
      const clean = raw.replace(/\\/g, '/');
      const slashIdx = clean.lastIndexOf('/');
      const base = slashIdx >= 0 ? clean.slice(slashIdx + 1) : clean;
      return {
        raw: raw,
        primary: base,
        secondary: slashIdx >= 0 ? clean : '',
        file: clean,
        line: '',
        isSymbol: false,
      };
    }

    function pgBuildStaticSummaryCard(ctx, warningText) {
      if (!ctx) return null;
      const refInfo = pgFormatNodeRef(ctx.targetFile || ctx.nodeId);
      const title = ctx.isSymbol
        ? (ctx.symbolName || refInfo.primary)
        : (ctx.isFolder ? ctx.nodeLabel : (refInfo.primary || ctx.targetFile));
      const subtitle = ctx.isSymbol
        ? (ctx.targetFile || '')
        : (ctx.isFolder ? (ctx.targetFile || '') : (refInfo.secondary || ctx.targetFile || ''));
      return {
        title: title,
        subtitle: subtitle,
        clusterLabel: ctx.clusterLabel || '',
        isSymbol: Boolean(ctx.isSymbol),
        isFolder: Boolean(ctx.isFolder),
        isGod: Boolean(ctx.isGod),
        isFragile: Boolean(ctx.isFragile),
        reliabilityPct: Number(ctx.reliabilityPct !== undefined ? ctx.reliabilityPct : 100),
        inCount: Number(ctx.inCount || 0),
        outCount: Number(ctx.outCount || 0),
        lines: Number(ctx.lines || 0),
        incoming: (Array.isArray(ctx.topIncoming) ? ctx.topIncoming : []).map(pgFormatNodeRef),
        outgoing: (Array.isArray(ctx.topOutgoing) ? ctx.topOutgoing : []).map(pgFormatNodeRef),
        warningText: String(warningText || '').trim(),
      };
    }

    function pgExtractAiTldr(msg, ctx) {
      if (msg && msg.summaryCard) {
        const card = msg.summaryCard;
        const incNames = card.incoming.slice(0, 3).map(function (r) { return r.primary; }).join(', ');
        const outNames = card.outgoing.slice(0, 2).map(function (r) { return r.primary; }).join(', ');
        const parts = [];
        if (incNames) parts.push(L('Зависимые: ', 'Dependents: ') + incNames);
        if (outNames) parts.push(L('Импорты: ', 'Imports: ') + outNames);
        if (parts.length > 0) return parts.join(' · ');
        return card.warningText || (L('Метрики: ↙ ', 'Metrics: ↙ ') + card.inCount + ' · ↗ ' + card.outCount);
      }
      let clean = String((msg && msg.content) || '')
        .replace(/```[\s\S]*?```/g, ' ')
        .replace(/^#{1,4}\s+/gm, '')
        .replace(/^\s*[-*•]\s+/gm, '')
        .replace(/\*\*([^*]+)\*\*/g, '$1')
        .replace(/`([^`]+)`/g, '$1')
        .replace(/\s+/g, ' ')
        .trim();
      if (!clean) {
        return ctx
          ? (L('Узел: ', 'Node: ') + (ctx.nodeLabel || ctx.targetFile))
          : '';
      }
      if (clean.length > 175) {
        clean = clean.slice(0, 172).replace(/\s+\S*$/, '') + '…';
      }
      return clean;
    }

    function pgResolveGraphNodeForRef(refStr) {
      const raw = String(refStr || '').trim();
      if (!raw || !pgState.nodeById) return null;
      if (pgState.nodeById.has(raw)) return pgState.nodeById.get(raw);
      const symMatch = /^sym:([^#]+)#([^:]+)(?::\d+)?$/.exec(raw);
      if (symMatch) {
        const symFile = symMatch[1];
        const symName = symMatch[2];
        if (pgState.nodeById.has(symFile)) return pgState.nodeById.get(symFile);
        if (Array.isArray(pgState.nodes)) {
          for (let i = 0; i < pgState.nodes.length; i++) {
            const n = pgState.nodes[i];
            if (n.isSymbol && n.file === symFile && n.label === symName) return n;
          }
        }
      }
      const norm = raw.replace(/\\/g, '/').replace(/^\.\//, '').replace(/:L?\d+(?:-L?\d+)?$/i, '');
      if (pgState.nodeById.has(norm)) return pgState.nodeById.get(norm);
      if (Array.isArray(pgState.nodes)) {
        for (let i = 0; i < pgState.nodes.length; i++) {
          const n = pgState.nodes[i];
          if (n.id === norm || n.file === norm || n.label === norm) return n;
          if (typeof n.id === 'string' && norm.indexOf('/') === -1 && n.id.endsWith('/' + norm)) return n;
        }
      }
      return null;
    }

    function pgClearAiMapOverlay() {
      if (pgState.aiSpotlightMap && typeof pgState.aiSpotlightMap.clear === 'function') {
        pgState.aiSpotlightMap.clear();
      } else {
        pgState.aiSpotlightMap = new Map();
      }
      pgState.aiCalloutOpen = false;
      pgState.aiCalloutNodeId = '';
      pgState.aiCalloutData = null;
      const el = document.getElementById('pgAiMapCallout');
      if (el) el.hidden = true;
      if (typeof pgStartLoop === 'function') pgStartLoop();
    }

    function pgRenderAiMapCallout() {
      const el = document.getElementById('pgAiMapCallout');
      if (!el) return;
      const d = pgState.aiCalloutData;
      if (!pgState.aiCalloutOpen || !d) {
        el.hidden = true;
        return;
      }
      const pills = [
        '<span class="pg-ai-metric-pill">↙ ' + Number(d.inCount || 0) + '</span>',
        '<span class="pg-ai-metric-pill">↗ ' + Number(d.outCount || 0) + '</span>',
      ];
      if (d.lines > 0) {
        pills.push('<span class="pg-ai-metric-pill">' + Number(d.lines) + ' ' + escapeHtml(L('стр.', 'L')) + '</span>');
      }
      if (d.spotlightCount > 1) {
        pills.push('<span class="pg-ai-metric-pill is-god">' + d.spotlightCount + ' ' + escapeHtml(L('на карте', 'on map')) + '</span>');
      }
      el.innerHTML =
        '<div class="pg-ai-callout-head">' +
          '<span class="pg-ai-callout-title">' + escapeHtml(d.title || '') + '</span>' +
          '<button type="button" class="pg-mini-btn" style="width:20px;height:20px;font-size:11px;" data-action="pgDismissAiMapCallout" title="' + escapeHtml(L('Скрыть выноску с карты', 'Hide map callout')) + '">×</button>' +
        '</div>' +
        '<div class="pg-ai-callout-tldr">' + escapeHtml(d.tldr || '') + '</div>' +
        '<div class="pg-ai-callout-meta">' + pills.join('') + '</div>' +
        '<div class="pg-ai-callout-actions">' +
          '<button type="button" class="win-btn" style="padding:2px 7px;font-size:9.5px;" data-action="pgExpandAiFromCallout">' + escapeHtml(L('Полный ответ', 'Full reply')) + '</button>' +
          '<button type="button" class="win-btn active" style="padding:2px 7px;font-size:9.5px;" data-action="pgSendAiToComposer">' + escapeHtml(L('В Композер', 'To Composer')) + '</button>' +
        '</div>';
      el.hidden = false;
    }

    function pgPositionAiMapCallout() {
      const el = document.getElementById('pgAiMapCallout');
      if (!el) return;
      if (!pgState.aiCalloutOpen || !pgState.aiCalloutNodeId || !pgState.open) {
        el.hidden = true;
        return;
      }
      const node = pgState.nodeById ? pgState.nodeById.get(pgState.aiCalloutNodeId) : null;
      if (!node) {
        el.hidden = true;
        return;
      }
      const pt = pgWorldToScreen(node.x, node.y);
      const w = pgState.width || 600;
      const h = pgState.height || 420;
      const boxW = Math.min(264, Math.max(180, w - 24));
      const boxH = el.offsetHeight || 116;
      const sr = Number(node._sr || (node.isFolder ? (node._bh || 26) * 0.5 : 10));
      const left = Math.max(12, Math.min(w - boxW - 12, Math.round(pt.x - boxW * 0.5)));
      let top = Math.round(pt.y - sr - boxH - 14);
      if (top < 12) {
        top = Math.round(pt.y + sr + 14);
      }
      top = Math.max(12, Math.min(Math.max(12, h - boxH - 42), top));
      el.hidden = false;
      if (el.style) {
        el.style.left = left + 'px';
        el.style.top = top + 'px';
      }
    }

    function pgSyncAiMapOverlay(msg, ctx) {
      if (!pgState.aiSpotlightMap || typeof pgState.aiSpotlightMap.clear !== 'function') {
        pgState.aiSpotlightMap = new Map();
      } else {
        pgState.aiSpotlightMap.clear();
      }
      const addSpot = function (refOrNode) {
        if (pgState.aiSpotlightMap.size >= 8) return;
        const n = (refOrNode && typeof refOrNode === 'object' && refOrNode.id)
          ? refOrNode
          : pgResolveGraphNodeForRef(refOrNode);
        if (n && !pgState.aiSpotlightMap.has(n.id)) {
          pgState.aiSpotlightMap.set(n.id, pgState.aiSpotlightMap.size + 1);
        }
      };
      if (ctx && ctx.nodeId) addSpot(ctx.nodeId);
      if (msg && msg.summaryCard) {
        const card = msg.summaryCard;
        for (let i = 0; i < card.incoming.length; i++) addSpot(card.incoming[i].raw);
        for (let i = 0; i < card.outgoing.length; i++) addSpot(card.outgoing[i].raw);
      }
      if (msg && Array.isArray(msg.sources)) {
        for (let i = 0; i < msg.sources.length; i++) {
          if (msg.sources[i] && msg.sources[i].file) addSpot(msg.sources[i].file);
        }
      }
      if (msg && msg.content && Array.isArray(pgState.nodes) && pgState.aiSpotlightMap.size < 8) {
        const textLower = String(msg.content).toLowerCase();
        for (let i = 0; i < pgState.nodes.length && pgState.aiSpotlightMap.size < 8; i++) {
          const n = pgState.nodes[i];
          if (!n || !n.id || pgState.aiSpotlightMap.has(n.id)) continue;
          const idLow = String(n.id).toLowerCase();
          const lblLow = String(n.label || '').toLowerCase();
          if ((idLow.length >= 5 && textLower.indexOf(idLow) !== -1) ||
              (lblLow.length >= 5 && textLower.indexOf(lblLow) !== -1)) {
            addSpot(n);
          }
        }
      }

      const anchorId = (ctx && ctx.nodeId) || '';
      const anchorNode = anchorId && pgState.nodeById ? pgState.nodeById.get(anchorId) : null;
      if (anchorNode && ctx) {
        pgState.aiCalloutNodeId = anchorNode.id;
        pgState.aiCalloutOpen = true;
        pgState.aiCalloutData = {
          title: (ctx.isSymbol ? ctx.symbolName : ctx.nodeLabel) || ctx.targetFile || anchorNode.label,
          tldr: pgExtractAiTldr(msg, ctx),
          inCount: ctx.inCount || 0,
          outCount: ctx.outCount || 0,
          lines: ctx.lines || 0,
          spotlightCount: pgState.aiSpotlightMap.size,
        };
        pgRenderAiMapCallout();
        pgPositionAiMapCallout();
      }
      if (typeof pgStartLoop === 'function') pgStartLoop();
    }

    function pgFocusAiMention(refStr) {
      const n = pgResolveGraphNodeForRef(refStr);
      if (!n) {
        flashStatus(L('Узел не отображается на текущем уровне карты', 'Node is not visible at current graph level'));
        return;
      }
      pgState.camX = n.x;
      pgState.camY = n.y;
      pgState.hoveredNodeId = n.id;
      if (typeof pgStartLoop === 'function') pgStartLoop();
    }

    function pgDismissAiMapCallout() {
      pgClearAiMapOverlay();
    }

    function pgExpandAiFromCallout() {
      pgState.aiBoxOpen = true;
      pgRenderAiChatBox();
      const boxEl = document.getElementById('pgAiChatBox');
      if (boxEl && typeof boxEl.scrollIntoView === 'function') {
        try { boxEl.scrollIntoView({ behavior: 'smooth', block: 'nearest' }); } catch {}
      }
    }

    function pgBuildStaticGraphSummary(ctx) {
      if (!ctx) return '';
      const header = ctx.isSymbol
        ? L('Символ: ', 'Symbol: ') + ctx.symbolName + ' (' + ctx.targetFile + ')'
        : (ctx.isFolder ? L('Подсистема: ', 'Subsystem: ') + ctx.nodeLabel : L('Файл: ', 'File: ') + ctx.targetFile);
      const flags = [];
      if (ctx.isGod) flags.push('God Node');
      if (ctx.isFragile) flags.push(L('! Хрупкий (', '! Fragile (') + ctx.reliabilityPct + '%)');
      const lines = [
        header + (ctx.clusterLabel ? (' · [' + ctx.clusterLabel + ']') : ''),
        L('Метрики: ', 'Metrics: ') +
          L('входящих ', 'incoming ') + ctx.inCount +
          ' · ' + L('импортов ', 'imports ') + ctx.outCount +
          (ctx.lines > 0 ? (' · ' + ctx.lines + L(' строк', ' lines')) : '') +
          (flags.length > 0 ? (' · ' + flags.join(', ')) : ''),
      ];
      if (ctx.topIncoming.length > 0) {
        lines.push(L('Зависимые (Blast Radius): ', 'Dependents (Blast Radius): ') + ctx.topIncoming.join(', '));
      }
      if (ctx.topOutgoing.length > 0) {
        lines.push(L('Импортирует: ', 'Imports: ') + ctx.topOutgoing.join(', '));
      }
      return lines.join('\n');
    }

    function pgGetAiElapsedSec() {
      if (!pgState.aiBusy || !pgState.aiStartedAt) return 0;
      return Math.max(0, Math.floor((Date.now() - pgState.aiStartedAt) / 1000));
    }

    function pgUpdateAiElapsedIndicators() {
      if (!pgState.aiBusy) return;
      const sec = pgGetAiElapsedSec();
      const unit = L('с', 's');
      const badgeEl = document.getElementById('pgAiEngineBadge');
      if (badgeEl) {
        badgeEl.textContent = L('GPU RAG · анализ…', 'GPU RAG · thinking…') + (sec > 0 ? (' ' + sec + unit) : '');
      }
      const secEl = document.getElementById('pgAiThinkingSec');
      if (secEl) {
        secEl.textContent = sec + unit;
      }
    }

    function pgAbortActiveAiRequest(opts) {
      const o = opts && typeof opts === 'object' ? opts : {};
      if (pgState.aiElapsedTimer) {
        try { clearInterval(pgState.aiElapsedTimer); } catch {}
        pgState.aiElapsedTimer = 0;
      }
      pgState.aiStartedAt = 0;
      pgState.aiReqSeq += 1;
      const reqId = pgState.aiRequestId;
      pgState.aiRequestId = '';
      if (pgState.aiAbortCtrl && typeof pgState.aiAbortCtrl.abort === 'function') {
        try { pgState.aiAbortCtrl.abort(); } catch {}
      }
      pgState.aiAbortCtrl = null;
      pgState.aiBusy = false;
      if (o.clearHistory) {
        pgState.aiHistory = [];
        pgState.aiLastPrompt = '';
      }
      if (reqId && o.notifyServer !== false && typeof panelFetch === 'function') {
        try {
          Promise.resolve(
            panelFetch('/api/local-chat/abort', {
              method: 'POST',
              body: JSON.stringify({ requestId: reqId }),
              keepalive: true,
            })
          ).catch(function () {});
        } catch {}
      }
    }

    function pgStopAiRequest() {
      if (!pgState.aiBusy) return;
      pgAbortActiveAiRequest();
      pgState.aiHistory.push({
        role: 'assistant',
        error: true,
        content: L('Генерация остановлена пользователем.', 'Generation stopped by user.'),
      });
      pgRenderAiChatBox();
    }

    function pgRenderAiChatBox() {
      const boxEl = document.getElementById('pgAiChatBox');
      const msgEl = document.getElementById('pgAiChatMessages');
      const badgeEl = document.getElementById('pgAiEngineBadge');
      const titleEl = document.getElementById('pgAiChatTitle');
      const submitBtn = document.getElementById('pgAiAskSubmitBtn');
      const node = pgState.selectedNodeId ? pgState.nodeById.get(pgState.selectedNodeId) : null;
      const ctx = pgBuildNodeAiContext(node);
      const gpuOn = Boolean(typeof currentState !== 'undefined' && currentState && currentState.gpuEnabled);
      const elapsedSec = pgGetAiElapsedSec();
      const secSuffix = elapsedSec > 0 ? (' ' + elapsedSec + L('с', 's')) : '';

      if (boxEl) boxEl.style.display = pgState.aiBoxOpen && node ? 'flex' : 'none';
      if (titleEl && ctx) {
        titleEl.textContent = ctx.nodeLabel || ctx.targetFile;
      }
      if (badgeEl) {
        if (badgeEl.classList && typeof badgeEl.classList.toggle === 'function') {
          badgeEl.classList.toggle('is-busy', Boolean(pgState.aiBusy));
        }
        if (pgState.aiBusy) {
          badgeEl.textContent = L('GPU RAG · анализ…', 'GPU RAG · thinking…') + secSuffix;
        } else if (gpuOn) {
          badgeEl.textContent = L('GPU RAG · 0 тк', 'GPU RAG · 0 tok');
        } else {
          badgeEl.textContent = L('Граф + Композер', 'Graph + Composer');
        }
      }
      if (submitBtn) {
        submitBtn.disabled = false;
        submitBtn.textContent = pgState.aiBusy ? '■' : '↑';
        submitBtn.setAttribute('data-action', pgState.aiBusy ? 'pgStopAiRequest' : 'pgSubmitCustomAiQuestion');
        submitBtn.title = pgState.aiBusy
          ? L('Остановить генерацию на GPU', 'Stop GPU generation')
          : L('Задать вопрос по выбранному файлу', 'Ask a question about selected file');
        if (submitBtn.classList && typeof submitBtn.classList.toggle === 'function') {
          submitBtn.classList.toggle('is-stop', Boolean(pgState.aiBusy));
        }
      }
      if (!msgEl) return;

      if ((!Array.isArray(pgState.aiHistory) || pgState.aiHistory.length === 0) && !pgState.aiBusy) {
        msgEl.innerHTML = '<div class="pg-insp-placeholder">' + escapeHtml(
          gpuOn
            ? L('Задайте вопрос по файлу — локальный GPU ответит прямо здесь (0% квоты).', 'Ask a question about this file — local GPU answers right here (0% quota).')
            : L('GPU выключен: доступен мгновенный разбор связей и перенос вопроса с @file в Умный Композер.', 'GPU is off: instant dependency summary & @file handoff to Smart Composer available.')
        ) + '</div>';
        return;
      }

      const renderRefChips = function (refs, groupLabel) {
        if (!Array.isArray(refs) || refs.length === 0) return '';
        return '<div class="pg-ai-chip-group">' +
          '<div class="pg-ai-chip-label">' + escapeHtml(groupLabel) + '</div>' +
          '<div class="pg-ai-chips-wrap">' + refs.map(function (r) {
            const targetNode = pgResolveGraphNodeForRef(r.raw);
            const rank = (targetNode && pgState.aiSpotlightMap) ? (pgState.aiSpotlightMap.get(targetNode.id) || 0) : 0;
            const rankHtml = rank > 0 ? ('<span class="pg-ai-rank-badge">' + rank + '</span>') : '';
            const tip = r.file + (r.line ? (':' + r.line) : '');
            return '<button type="button" class="pg-ai-ref-chip" data-action="pgFocusAiMention" data-arg="' + escapeHtml(r.raw) + '" title="' + escapeHtml(tip) + '">' +
              rankHtml +
              '<span class="pg-ai-ref-primary">' + escapeHtml(r.primary) + '</span>' +
              (r.secondary ? '<span class="pg-ai-ref-sub">' + escapeHtml(r.secondary) + '</span>' : '') +
            '</button>';
          }).join('') + '</div>' +
        '</div>';
      };

      const messagesHtml = (Array.isArray(pgState.aiHistory) ? pgState.aiHistory : []).map(function (m) {
        const cls = 'pg-ai-msg ' + (m.role === 'user' ? 'is-user' : 'is-assistant') + (m.error ? ' is-error' : '');
        let bodyHtml = '';
        if (m.role === 'assistant' && m.summaryCard) {
          const card = m.summaryCard;
          const pills = [
            '<span class="pg-ai-metric-pill">↙ ' + card.inCount + '</span>',
            '<span class="pg-ai-metric-pill">↗ ' + card.outCount + '</span>',
          ];
          if (card.lines > 0) {
            pills.push('<span class="pg-ai-metric-pill">' + card.lines + ' ' + escapeHtml(L('стр.', 'L')) + '</span>');
          }
          if (card.isGod) pills.push('<span class="pg-ai-metric-pill is-god">God</span>');
          if (card.isFragile) pills.push('<span class="pg-ai-metric-pill is-fragile">! ' + card.reliabilityPct + '%</span>');
          bodyHtml =
            '<div class="pg-ai-card">' +
              '<div class="pg-ai-card-head">' +
                '<span class="pg-ai-card-title">' + escapeHtml(card.title) + '</span>' +
                (card.clusterLabel ? '<span class="pg-ai-metric-pill">' + escapeHtml(card.clusterLabel) + '</span>' : '') +
              '</div>' +
              (card.subtitle ? '<div class="pg-ai-card-sub">' + escapeHtml(card.subtitle) + '</div>' : '') +
              '<div class="pg-ai-card-metrics">' + pills.join('') + '</div>' +
              renderRefChips(card.incoming, L('Зависимые (Blast Radius):', 'Dependents (Blast Radius):')) +
              renderRefChips(card.outgoing, L('Импортирует:', 'Imports:')) +
              (card.warningText ? '<div class="pg-ai-warn-callout">! ' + escapeHtml(card.warningText) + '</div>' : '') +
            '</div>';
        } else if (m.role === 'assistant') {
          const mdHtml = typeof formatSafeLocalRagMarkdown === 'function'
            ? formatSafeLocalRagMarkdown(m.content || '')
            : '<div class="pg-ai-msg-plain">' + escapeHtml(m.content || '') + '</div>';
          bodyHtml = '<div class="pg-ai-md-body">' + mdHtml + '</div>';
        } else {
          bodyHtml = escapeHtml(m.content || '');
        }
        const srcs = Array.isArray(m.sources) && m.sources.length > 0
          ? '<div class="pg-ai-sources-row">' + m.sources.slice(0, 4).map(function (s) {
              const lbl = s.file + (s.startLine ? (':L' + s.startLine) : '');
              const sNode = pgResolveGraphNodeForRef(s.file);
              const sRank = (sNode && pgState.aiSpotlightMap) ? (pgState.aiSpotlightMap.get(sNode.id) || 0) : 0;
              const sRankHtml = sRank > 0 ? ('<span class="pg-ai-rank-badge">' + sRank + '</span>') : '';
              return '<button type="button" class="pg-ai-source-chip" data-action="pgFocusAiMention" data-arg="' + escapeHtml(s.file) + '" title="' + escapeHtml(lbl) + '">' + sRankHtml + escapeHtml(lbl) + '</button>';
            }).join('') + '</div>'
          : '';
        return '<div class="' + cls + '">' + bodyHtml + srcs + '</div>';
      }).join('');
      const thinkingHtml = pgState.aiBusy
        ? '<div class="pg-ai-msg is-assistant is-thinking" id="pgAiThinkingBubble">' +
            '<span class="pg-ai-thinking-dot" aria-hidden="true"></span>' +
            '<span class="pg-ai-thinking-text">' +
              escapeHtml(L('GPU генерирует ответ… ', 'GPU is generating answer… ')) +
              '<strong id="pgAiThinkingSec">' + elapsedSec + escapeHtml(L('с', 's')) + '</strong>' +
            '</span>' +
            '<button type="button" class="pg-mini-btn pg-ai-stop-inline" data-action="pgStopAiRequest" title="' +
              escapeHtml(L('Остановить генерацию на GPU', 'Stop GPU generation')) + '">' +
              escapeHtml(L('■ Стоп', '■ Stop')) +
            '</button>' +
          '</div>'
        : '';
      const combinedAiHtml = [messagesHtml, thinkingHtml].join('');
      msgEl.innerHTML = combinedAiHtml;
      msgEl.scrollTop = msgEl.scrollHeight;
    }

    async function pgExecuteFileAiQuestion(promptText, displayLabel) {
      pgEnsureAiListeners();
      const node = pgState.selectedNodeId ? pgState.nodeById.get(pgState.selectedNodeId) : null;
      const ctx = pgBuildNodeAiContext(node);
      if (!node || !ctx) return;

      const cleanPrompt = String(promptText || '').trim();
      if (!cleanPrompt) return;
      pgAbortActiveAiRequest();
      pgState.aiNodeId = node.id;
      pgState.aiBoxOpen = true;
      pgState.aiLastPrompt = cleanPrompt;

      const gpuOn = Boolean(typeof currentState !== 'undefined' && currentState && currentState.gpuEnabled);
      const userVisible = String(displayLabel || cleanPrompt).trim();
      pgState.aiHistory.push({ role: 'user', content: userVisible });

      if (!gpuOn) {
        const staticSummary = pgBuildStaticGraphSummary(ctx);
        const hintLine = L(
          'Локальный GPU сейчас выключен — нажмите «В Композер», чтобы отправить готовый вопрос с @file:' + ctx.targetFile + ' агенту.',
          'Local GPU is currently disabled — click "To Composer" to send this question with @file:' + ctx.targetFile + ' to the agent.'
        );
        const offMsg = {
          role: 'assistant',
          content: staticSummary + '\n\n' + hintLine,
          summaryCard: pgBuildStaticSummaryCard(ctx, hintLine),
          sources: ctx.targetFile ? [{ file: ctx.targetFile, startLine: 1 }] : [],
        };
        pgState.aiHistory.push(offMsg);
        pgState.aiBusy = false;
        pgSyncAiMapOverlay(offMsg, ctx);
        pgRenderAiChatBox();
        return;
      }

      const seq = ++pgState.aiReqSeq;
      const requestId = 'pg-' + Date.now() + '-' + seq;
      const priorTurns = pgState.aiHistory
        .slice(0, -1)
        .filter(function (m) { return !m.error && (m.role === 'user' || m.role === 'assistant'); })
        .slice(-6)
        .map(function (m) { return { role: m.role, content: m.content }; });
      const ctrl = typeof AbortController === 'function' ? new AbortController() : null;
      pgState.aiAbortCtrl = ctrl;
      pgState.aiRequestId = requestId;
      pgState.aiBusy = true;
      pgState.aiStartedAt = Date.now();
      if (typeof setInterval === 'function') {
        pgState.aiElapsedTimer = setInterval(pgUpdateAiElapsedIndicators, 1000);
      }
      pgRenderAiChatBox();

      try {
        const wsRoot = pgGetEffectiveWorkspaceRoot() ||
          (pgState.graphData && pgState.graphData.workspaceRoot) ||
          (pgState.rawGraphData && pgState.rawGraphData.workspaceRoot) ||
          pgState.autoWorkspace ||
          (typeof _activeWorkspaceResolved === 'string' ? _activeWorkspaceResolved : '') ||
          '';
        const res = await panelFetch('/api/local-chat', {
          method: 'POST',
          body: JSON.stringify({
            requestId: requestId,
            message: cleanPrompt,
            messages: priorTurns,
            rootDir: wsRoot,
            focusFile: ctx.targetFile,
          }),
          signal: ctrl ? ctrl.signal : undefined,
        });
        const data = await res.json();
        if (seq !== pgState.aiReqSeq || pgState.aiNodeId !== node.id) return;

        if (data && data.ok && data.answer) {
          const okMsg = {
            role: 'assistant',
            content: String(data.answer).trim(),
            sources: Array.isArray(data.sources) ? data.sources : [],
            model: data.model || '',
            grounding: data.grounding || null,
          };
          pgState.aiHistory.push(okMsg);
          pgSyncAiMapOverlay(okMsg, ctx);
        } else if (data && data.aborted) {
          return;
        } else {
          const fallbackErr = (data && data.error) || L('Локальный GPU недоступен', 'Local GPU unavailable');
          const warnMsg = fallbackErr + ' — ' +
            L('нажмите «В Композер» для отправки в чат.', 'click "To Composer" to send to agent chat.');
          const errMsg = {
            role: 'assistant',
            error: true,
            content: pgBuildStaticGraphSummary(ctx) + '\n\n! ' + warnMsg,
            summaryCard: pgBuildStaticSummaryCard(ctx, warnMsg),
            sources: ctx.targetFile ? [{ file: ctx.targetFile, startLine: 1 }] : [],
          };
          pgState.aiHistory.push(errMsg);
          pgSyncAiMapOverlay(errMsg, ctx);
        }
      } catch (err) {
        if (err && err.name === 'AbortError') return;
        if (seq !== pgState.aiReqSeq || pgState.aiNodeId !== node.id) return;
        const netWarn = (err && err.message) || L('Ошибка связи с сервером панели', 'Panel server connection error');
        const catchMsg = {
          role: 'assistant',
          error: true,
          content: pgBuildStaticGraphSummary(ctx) + '\n\n! ' + netWarn,
          summaryCard: pgBuildStaticSummaryCard(ctx, netWarn),
        };
        pgState.aiHistory.push(catchMsg);
        pgSyncAiMapOverlay(catchMsg, ctx);
      } finally {
        if (seq === pgState.aiReqSeq) {
          if (pgState.aiElapsedTimer) {
            try { clearInterval(pgState.aiElapsedTimer); } catch {}
            pgState.aiElapsedTimer = 0;
          }
          pgState.aiStartedAt = 0;
          pgState.aiRequestId = '';
          pgState.aiBusy = false;
          pgState.aiAbortCtrl = null;
          pgRenderAiChatBox();
        }
      }
    }

    function pgGetAiPresetLabel(preset, ctx) {
      if (preset === 'explain') {
        if (ctx && ctx.isFolder) return L('Объяснить, за что отвечает папка', 'Explain what this folder does');
        if (ctx && ctx.isSymbol) return L('Объяснить, за что отвечает символ', 'Explain what this symbol does');
        return L('Объяснить, за что отвечает файл', 'Explain what this file does');
      }
      if (preset === 'risks') return L('Зависимости и риски (Blast Radius)', 'Dependencies & risks (Blast Radius)');
      if (preset === 'bugs') return L('Найти баги и слабые места', 'Find bugs & weak spots');
      if (preset === 'tests') return L('Что проверить тестами', 'What to cover with tests');
      return '';
    }

    async function pgRunAiPreset(preset) {
      pgToggleAskAiMenu(false);
      const node = pgState.selectedNodeId ? pgState.nodeById.get(pgState.selectedNodeId) : null;
      const ctx = pgBuildNodeAiContext(node);
      if (!node || !ctx) {
        flashStatus(L('Сначала выберите файл на карте', 'Select a file on the graph first'));
        return;
      }
      pgState.aiNodeId = node.id;
      if (preset === 'custom') {
        pgState.aiBoxOpen = true;
        pgRenderAiChatBox();
        const inp = document.getElementById('pgAiQuestionInput');
        if (inp) inp.focus();
        return;
      }
      const prompt = pgBuildAiPresetPrompt(preset, ctx);
      if (preset === 'composer') {
        pgState.aiLastPrompt = prompt;
        pgSendAiToComposer(prompt);
        return;
      }
      const relationsBlock = pgBuildNodeRelationsContextBlock(ctx);
      const promptWithContext = relationsBlock ? (prompt + '\n\n' + relationsBlock) : prompt;
      const displayLabel = pgGetAiPresetLabel(preset, ctx) || prompt;
      await pgExecuteFileAiQuestion(promptWithContext, displayLabel);
    }

    async function pgAskInNewProjectChat(preset, explicitNode) {
      const node = explicitNode || (pgState.selectedNodeId ? pgState.nodeById.get(pgState.selectedNodeId) : null);
      const ctx = pgBuildNodeAiContext(node);
      if (!node || !ctx) {
        flashStatus(L('Сначала выберите файл на карте', 'Select a file on the graph first'));
        return;
      }
      const prompt = pgBuildAiPresetPrompt(preset, ctx);
      const relationsBlock = pgBuildNodeRelationsContextBlock(ctx);
      const promptWithContext = relationsBlock ? (prompt + '\n\n' + relationsBlock) : prompt;
      const token = ctx.targetFile ? ('@file:' + ctx.targetFile) : '';
      const fullPrompt = token ? (token + '\n' + promptWithContext) : promptWithContext;
      const wsRoot = (typeof pgGetEffectiveWorkspaceRoot === 'function' ? pgGetEffectiveWorkspaceRoot() : '') ||
        (pgState.graphData && pgState.graphData.workspaceRoot) ||
        (pgState.rawGraphData && pgState.rawGraphData.workspaceRoot) ||
        pgState.autoWorkspace ||
        (typeof _activeWorkspaceResolved === 'string' ? _activeWorkspaceResolved : '') ||
        '';
      const chatTitle = L('Карта: ', 'Map: ') + String(ctx.nodeLabel || ctx.targetFile || node.id).slice(0, 64);

      if (typeof dispatchPromptToChatDetailed === 'function') {
        await dispatchPromptToChatDetailed(
          fullPrompt,
          L('✓ Вопрос отправлен в чат', '✓ Question sent to chat'),
          L('Чат недоступен — вопрос скопирован в буфер (Ctrl+V)', 'Chat unavailable — question copied to clipboard (Ctrl+V)'),
          L('✓ Создан временный чат в проекте с вопросом', '✓ Created temporary project chat with question'),
          {
            forceNewConversation: true,
            focusNewConversation: true,
            title: chatTitle,
            rootDir: wsRoot,
          }
        );
        return;
      }

      pgDispatchToComposer({
        tokens: token ? [token] : [],
        prompt: promptWithContext,
      });
    }

    function pgBuildCartAuditContext(rawFileIds) {
      const files = [];
      const seen = new Set();
      const srcList = Array.isArray(rawFileIds) ? rawFileIds : Array.from(pgState.contextCart || []);
      for (let i = 0; i < srcList.length; i++) {
        const f = String(srcList[i] || '').trim().replace(/\\/g, '/');
        if (f && !seen.has(f)) {
          seen.add(f);
          files.push(f);
        }
      }
      if (files.length === 0) return null;

      const rawNodeMap = new Map();
      const rawNodes = Array.isArray(pgState.rawGraphData && pgState.rawGraphData.nodes)
        ? pgState.rawGraphData.nodes
        : [];
      for (let i = 0; i < rawNodes.length; i++) {
        if (rawNodes[i] && rawNodes[i].id) rawNodeMap.set(rawNodes[i].id, rawNodes[i]);
      }

      const internalEdges = [];
      const internalEdgeSet = new Set();
      const extIncoming = [];
      const extIncomingSet = new Set();
      const extOutgoing = [];
      const extOutgoingSet = new Set();
      const rawEdges = Array.isArray(pgState.rawGraphData && pgState.rawGraphData.edges)
        ? pgState.rawGraphData.edges
        : (Array.isArray(pgState.edges) ? pgState.edges : []);
      for (let i = 0; i < rawEdges.length; i++) {
        const e = rawEdges[i];
        const s = typeof e.source === 'object' ? e.source.id : e.source;
        const t = typeof e.target === 'object' ? e.target.id : e.target;
        if (!s || !t || s === t) continue;
        const sIn = seen.has(s);
        const tIn = seen.has(t);
        if (sIn && tIn) {
          const pair = s + ' -> ' + t;
          if (!internalEdgeSet.has(pair)) {
            internalEdgeSet.add(pair);
            internalEdges.push(pair);
          }
        } else if (tIn && !sIn) {
          if (!extIncomingSet.has(s)) {
            extIncomingSet.add(s);
            extIncoming.push(s);
          }
        } else if (sIn && !tIn) {
          if (!extOutgoingSet.has(t)) {
            extOutgoingSet.add(t);
            extOutgoing.push(t);
          }
        }
      }

      const testMap = (pgState.rawGraphData && typeof pgState.rawGraphData.testFilesByTarget === 'object' && pgState.rawGraphData.testFilesByTarget) || null;
      const relatedTests = [];
      const testSeen = new Set();
      const godFiles = [];
      const fragileFiles = [];
      const cycleFiles = [];
      for (let i = 0; i < files.length; i++) {
        const fid = files[i];
        const meta = (pgState.nodeById && pgState.nodeById.get(fid)) || rawNodeMap.get(fid) || null;
        if (meta) {
          if (meta.isGod) godFiles.push(fid);
          if (meta.isFragile) {
            const relPct = Number(meta.reliabilityPercent !== undefined ? meta.reliabilityPercent : 100);
            fragileFiles.push(fid + ' (' + relPct + '%)');
          }
          if (meta.inCycle || (pgState.cycleNodeSet && pgState.cycleNodeSet.has(fid))) {
            cycleFiles.push(fid);
          }
        }
        if (testMap && Array.isArray(testMap[fid])) {
          for (let j = 0; j < testMap[fid].length; j++) {
            const tf = testMap[fid][j];
            if (tf && !testSeen.has(tf)) {
              testSeen.add(tf);
              relatedTests.push(tf);
            }
          }
        }
      }

      return {
        files: files,
        internalEdges: internalEdges,
        externalDependents: extIncoming,
        externalImports: extOutgoing,
        relatedTests: relatedTests,
        godFiles: godFiles,
        fragileFiles: fragileFiles,
        cycleFiles: cycleFiles,
      };
    }

    function pgBuildCartRelationsContextBlock(cartCtx) {
      if (!cartCtx || !Array.isArray(cartCtx.files) || cartCtx.files.length === 0) return '';
      const lines = [];
      lines.push(
        L('Выбранные модули (' + cartCtx.files.length + '): ', 'Selected modules (' + cartCtx.files.length + '): ') +
        cartCtx.files.join(', ')
      );
      if (cartCtx.internalEdges.length > 0) {
        const shown = cartCtx.internalEdges.slice(0, 12);
        const extra = cartCtx.internalEdges.length - shown.length;
        lines.push(
          L('Внутренние связи между выбранными (' + cartCtx.internalEdges.length + '): ', 'Internal links between selected (' + cartCtx.internalEdges.length + '): ') +
          shown.join('; ') +
          (extra > 0 ? L(' (и ещё +' + extra + ')', ' (+' + extra + ' more)') : '')
        );
      }
      if (cartCtx.externalDependents.length > 0) {
        const shown = cartCtx.externalDependents.slice(0, 8);
        const extra = cartCtx.externalDependents.length - shown.length;
        lines.push(
          L('Внешние зависимые / Blast Radius (↙ ' + cartCtx.externalDependents.length + '): ', 'External dependents / Blast Radius (↙ ' + cartCtx.externalDependents.length + '): ') +
          shown.join(', ') +
          (extra > 0 ? L(' (и ещё +' + extra + ')', ' (+' + extra + ' more)') : '')
        );
      }
      if (cartCtx.relatedTests.length > 0) {
        const shown = cartCtx.relatedTests.slice(0, 8);
        const extra = cartCtx.relatedTests.length - shown.length;
        lines.push(
          L('Связанные тесты (' + cartCtx.relatedTests.length + '): ', 'Related tests (' + cartCtx.relatedTests.length + '): ') +
          shown.join(', ') +
          (extra > 0 ? L(' (и ещё +' + extra + ')', ' (+' + extra + ' more)') : '')
        );
      }
      const risks = [];
      if (cartCtx.godFiles.length > 0) risks.push('God-module: ' + cartCtx.godFiles.slice(0, 4).join(', '));
      if (cartCtx.fragileFiles.length > 0) risks.push(L('Хрупкие: ', 'Fragile: ') + cartCtx.fragileFiles.slice(0, 4).join(', '));
      if (cartCtx.cycleFiles.length > 0) risks.push(L('Циклы: ', 'Cycles: ') + cartCtx.cycleFiles.slice(0, 4).join(', '));
      if (risks.length > 0) {
        lines.push(L('Флаги риска: ', 'Risk flags: ') + risks.join(' · '));
      }
      const header = L('[Контекст группы с карты проекта]', '[Project Map Bundle Context]');
      return header + '\n- ' + lines.join('\n- ');
    }

    function pgBuildCartAuditPrompt(preset, cartCtx) {
      const count = cartCtx ? cartCtx.files.length : 0;
      if (preset === 'risks') {
        return L(
          'Проведи комплексный анализ зависимостей и рисков для выбранной группы из ' + count + ' модулей.\n' +
          'Разбери: 1) контракты и точки хрупкости на стыках между этими файлами; 2) внешний Blast Radius и что может сломаться у зависимых модулей; 3) циклы, сильную связанность и безопасный порядок рефакторинга.',
          'Run a comprehensive dependency and risk audit across this selected bundle of ' + count + ' modules.\n' +
          'Cover: 1) cross-module contracts and fragile boundaries; 2) external Blast Radius and downstream breakage risks; 3) cycles, tight coupling, and safe refactoring order.'
        );
      }
      if (preset === 'explain') {
        return L(
          'Объясни, как выбранная группа из ' + count + ' модулей работает вместе как единый этап/подсистема.\n' +
          'Разбери поток данных, распределение ответственности, точки входа/выхода и ключевые инварианты без пересказа кода построчно.',
          'Explain how this selected bundle of ' + count + ' modules works together as a stage/subsystem.\n' +
          'Cover data flow, responsibility split, entry/exit points, and key invariants without line-by-line narration.'
        );
      }
      if (preset === 'tests') {
        return L(
          'Составь комплексный план тестирования для связки из ' + count + ' выбранных модулей (интеграционные стыки, граничные случаи и регрессии).\n' +
          'Формат: компактный список — приоритет, сценарий (Given/When/Then), целевой тест-файл и точная команда запуска.',
          'Create a comprehensive test plan for this bundle of ' + count + ' selected modules (integration boundaries, edge cases, regressions).\n' +
          'Output format: compact list — priority, scenario (Given/When/Then), target test file, and exact run command.'
        );
      }
      return L(
        'Проведи комплексный аудит выбранной группы из ' + count + ' модулей на реальные баги, гонки, утечки, рассинхрон контрактов между ними и слабые места обработки ошибок.\n' +
        'Игнорируй косметику. Для каждой проблемы укажи: файл:строка, суть бага/конфликта между модулями, сценарий воспроизведения, критичность (P0/P1/P2) и минимальный фикс.',
        'Run a comprehensive bug audit across this selected bundle of ' + count + ' modules: real bugs, race conditions, leaks, cross-module contract mismatches, and weak error handling.\n' +
        'Ignore cosmetics. For each issue provide: file:line, bug/cross-module conflict details, repro scenario, severity (P0/P1/P2), and minimal fix.'
      );
    }

    async function pgRunCartAudit(rawArg) {
      if (typeof pgToggleCartAuditMenu === 'function') pgToggleCartAuditMenu(false);
      const spec = String(rawArg || 'chat:bugs').trim();
      const parts = spec.split(':');
      const mode = (parts.length > 1 && (parts[0] === 'chat' || parts[0] === 'composer')) ? parts[0] : 'chat';
      const preset = (parts.length > 1 ? parts[1] : parts[0]) || 'bugs';

      const cartCtx = pgBuildCartAuditContext();
      if (!cartCtx || cartCtx.files.length === 0) {
        flashStatus(L('Сначала выделите точки через Ctrl+клик', 'Select nodes with Ctrl+click first'));
        return;
      }

      const tokens = cartCtx.files.map(function (f) { return '@file:' + f; });
      const prompt = pgBuildCartAuditPrompt(preset, cartCtx);
      const relationsBlock = pgBuildCartRelationsContextBlock(cartCtx);
      const promptWithContext = relationsBlock ? (prompt + '\n\n' + relationsBlock) : prompt;

      if (mode === 'composer') {
        pgDispatchToComposer({
          tokens: tokens,
          prompt: promptWithContext,
          inlineOkLabel: L('Аудит пакета (' + cartCtx.files.length + ' ф.) добавлен в Композер ✓', 'Bundle audit (' + cartCtx.files.length + ' f.) sent to Composer ✓'),
          standaloneOkLabel: L('Аудит пакета (' + cartCtx.files.length + ' ф.) отправлен в Умный Композер ✓', 'Bundle audit (' + cartCtx.files.length + ' f.) sent to panel Smart Composer ✓'),
          standaloneFallbackLabel: L('Скопирован аудит пакета: ', 'Copied bundle audit: ') + cartCtx.files.length + ' @file',
        });
        return;
      }

      const fullPrompt = tokens.join('\n') + '\n\n' + promptWithContext;
      const wsRoot = (typeof pgGetEffectiveWorkspaceRoot === 'function' ? pgGetEffectiveWorkspaceRoot() : '') ||
        (pgState.graphData && pgState.graphData.workspaceRoot) ||
        (pgState.rawGraphData && pgState.rawGraphData.workspaceRoot) ||
        pgState.autoWorkspace ||
        (typeof _activeWorkspaceResolved === 'string' ? _activeWorkspaceResolved : '') ||
        '';
      const presetTitleMap = {
        bugs: L('Аудит багов', 'Bug audit'),
        risks: L('Риски и связи', 'Risks & links'),
        explain: L('Разбор связки', 'Bundle walkthrough'),
        tests: L('План тестов', 'Test plan'),
      };
      const chatTitle = L('Карта (' + cartCtx.files.length + ' ф.): ', 'Map (' + cartCtx.files.length + ' f.): ') +
        (presetTitleMap[preset] || L('Аудит', 'Audit'));

      if (typeof dispatchPromptToChatDetailed === 'function') {
        await dispatchPromptToChatDetailed(
          fullPrompt,
          L('✓ Комплексный аудит (' + cartCtx.files.length + ' ф.) отправлен в чат', '✓ Bundle audit (' + cartCtx.files.length + ' f.) sent to chat'),
          L('Чат недоступен — аудит пакета скопирован в буфер (Ctrl+V)', 'Chat unavailable — bundle audit copied to clipboard (Ctrl+V)'),
          L('✓ Создан новый чат для комплексного аудита (' + cartCtx.files.length + ' ф.)', '✓ Created new chat for bundle audit (' + cartCtx.files.length + ' f.)'),
          {
            forceNewConversation: true,
            focusNewConversation: true,
            title: chatTitle,
            rootDir: wsRoot,
          }
        );
        return;
      }

      pgDispatchToComposer({
        tokens: tokens,
        prompt: promptWithContext,
      });
    }

    async function pgSubmitCustomAiQuestion() {
      const inp = document.getElementById('pgAiQuestionInput');
      const q = inp ? String(inp.value || '').trim() : '';
      if (!q) {
        if (inp) inp.focus();
        return;
      }
      if (inp) inp.value = '';
      await pgExecuteFileAiQuestion(q, q);
    }

    function pgClearAiChat() {
      pgAbortActiveAiRequest({ clearHistory: true });
      pgClearAiMapOverlay();
      pgRenderAiChatBox();
    }

    function pgCloseAiChat() {
      pgAbortActiveAiRequest();
      pgClearAiMapOverlay();
      pgState.aiBoxOpen = false;
      const boxEl = document.getElementById('pgAiChatBox');
      if (boxEl) boxEl.style.display = 'none';
    }

    function pgDispatchToComposer(opts) {
      const safe = opts && typeof opts === 'object' ? opts : {};
      const tokens = Array.isArray(safe.tokens) ? safe.tokens.filter(Boolean) : [];
      const draftQ = String(safe.prompt || '').trim();
      const fullText = draftQ
        ? ((tokens.length > 0 ? (tokens.join(' ') + ' ') : '') + draftQ)
        : (tokens.join(' ') + (tokens.length > 0 ? ' ' : ''));
      if (!fullText.trim()) return;

      if (pgIsStandaloneView()) {
        try {
          if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
            Promise.resolve(navigator.clipboard.writeText(fullText)).catch(function () {});
          }
        } catch {}
        const fallbackLabel = safe.standaloneFallbackLabel ||
          (L('Скопировано для вставки в чат: ', 'Copied for chat: ') + (tokens[0] || ''));
        if (typeof panelFetch === 'function') {
          void panelFetch('/api/composer/handoff', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ tokens: tokens, prompt: draftQ, text: fullText }),
          }).then(function (res) {
            if (res && res.ok) {
              flashStatus(safe.standaloneOkLabel || L('Отправлено в Умный Композер панели ✓ (и скопировано)', 'Sent to panel Smart Composer ✓ (copied)'));
            } else {
              flashStatus(fallbackLabel);
            }
          }).catch(function () {
            flashStatus(fallbackLabel);
          });
        } else {
          flashStatus(fallbackLabel);
        }
        return;
      }

      if (typeof insertIntoLocalSmartComposer === 'function') {
        insertIntoLocalSmartComposer({ tokens: tokens, prompt: draftQ, text: fullText });
      }
      if (typeof closeProjectGraphModal === 'function') {
        closeProjectGraphModal();
      }
      flashStatus(safe.inlineOkLabel || L('Вопрос и @file добавлены в Композер ✓', 'Question & @file sent to Composer ✓'));
    }

    function pgSendAiToComposer(explicitPrompt) {
      const node = pgState.selectedNodeId ? pgState.nodeById.get(pgState.selectedNodeId) : null;
      const ctx = pgBuildNodeAiContext(node);
      if (!ctx || !ctx.targetFile) return;
      const token = '@file:' + ctx.targetFile;
      const inpEl = document.getElementById('pgAiQuestionInput');
      const draftQ = String(explicitPrompt || (inpEl && inpEl.value) || pgState.aiLastPrompt || '').trim();
      const relationsBlock = pgBuildNodeRelationsContextBlock(ctx);
      const hasRelationsAlready =
        draftQ.indexOf('[Контекст связей с карты проекта]') !== -1 ||
        draftQ.indexOf('[Project Map Relations Context]') !== -1;
      const promptWithContext = (relationsBlock && !hasRelationsAlready)
        ? (draftQ ? (draftQ + '\n\n' + relationsBlock) : relationsBlock)
        : draftQ;
      pgDispatchToComposer({
        tokens: [token],
        prompt: promptWithContext,
        inlineOkLabel: L('Вопрос и @file добавлены в Композер ✓', 'Question & @file sent to Composer ✓'),
        standaloneOkLabel: L('Вопрос отправлен в Умный Композер панели ✓ (и скопирован)', 'Question sent to panel Smart Composer ✓ (copied)'),
        standaloneFallbackLabel: L('Скопировано для вставки в чат: ', 'Copied for chat: ') + token,
      });
    }

    pgEnsureAiListeners();
