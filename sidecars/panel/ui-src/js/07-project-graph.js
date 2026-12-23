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
              if (typeof document !== 'undefined' && (document.visibilityState === 'hidden' || (document.visibilityState && document.visibilityState !== 'visible'))) return;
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
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      if (!pgState.open || !pgState.aiBusy) return;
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
        pgState.aiElapsedTimer = setInterval(function () {
          if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
          if (!pgState.open || !pgState.aiBusy) return;
          pgUpdateAiElapsedIndicators();
        }, 1000);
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
