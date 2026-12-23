    // =========================================================================
    // 07f. PROJECT GRAPH RENDERER (SWIMLANES, HULLS, EDGES, NODES, LABELS, OVERLAYS)
    // =========================================================================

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

      pgState.layerHeaderRects = [];
      pgState.edgeBadgeRects = [];

      const frame = {
        w,
        h,
        dpr,
        scale,
        uiScale,
        pgTheme,
        isCycleIsolated,
        isLayered,
        isMacro,
        nodes,
        edges,
        activeId,
        activeNeighbors,
        hasSearch,
        hasQueryOrCluster,
        lens,
        hasBlastWave,
        hasCycleLens,
        hasAiSpotlight,
        activeCycleNodes,
        activeCycleEdges,
        hasActiveCycleHighlight,
        hasSingleActiveCycle,
        hasPathLens,
        hasPathHighlight,
        hasHotspotsLens,
        hasSemanticHeat,
        isSymbolsView,
        lodTier,
        halfW,
        halfH,
        cardScale,
        tierBounds,
        detachedNodesByTier,
        bundleCentroids,
        renderedWebgl: false,
      };

      const deferredLayeredHeaders = pgDrawBackgroundGrid(ctx, frame);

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
      frame.renderedWebgl = renderedWebgl;

      pgDrawEdgesPass(ctx, frame);
      const labelCandidates = pgDrawNodesPass(ctx, frame);
      pgDrawLabelsPass(ctx, frame, labelCandidates);
      pgDrawSelectionOverlay(ctx, frame, deferredLayeredHeaders);

      ctx.restore();
    }


    function pgDrawBackgroundGrid(ctx, frame) {
      const {
        w,
        h,
        scale,
        uiScale,
        pgTheme,
        isLayered,
        isMacro,
        nodes,
        activeId,
        halfW,
        tierBounds,
        detachedNodesByTier
      } = frame;

      // Draw Combo Swimlanes (1) + Focus Lane Highlight (2) + Node-Bounding Layer Frames (3); sticky headers draw after nodes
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

      return deferredLayeredHeaders;
    }

    function pgDrawEdgesPass(ctx, frame) {
      const {
        scale,
        uiScale,
        pgTheme,
        isCycleIsolated,
        isLayered,
        isMacro,
        nodes,
        edges,
        activeId,
        hasQueryOrCluster,
        hasBlastWave,
        activeCycleEdges,
        hasActiveCycleHighlight,
        hasSingleActiveCycle,
        hasPathHighlight,
        lodTier,
        bundleCentroids,
        renderedWebgl
      } = frame;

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
    }

    function pgDrawNodesPass(ctx, frame) {
      const {
        scale,
        uiScale,
        pgTheme,
        isLayered,
        nodes,
        activeId,
        activeNeighbors,
        hasSearch,
        hasQueryOrCluster,
        hasBlastWave,
        hasCycleLens,
        hasAiSpotlight,
        activeCycleNodes,
        hasSingleActiveCycle,
        hasPathLens,
        hasHotspotsLens,
        hasSemanticHeat,
        isSymbolsView,
        lodTier,
        cardScale,
        renderedWebgl
      } = frame;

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

      return labelCandidates;
    }

    function pgDrawLabelsPass(ctx, frame, labelCandidates) {
      if (!Array.isArray(labelCandidates) || labelCandidates.length === 0) return;
      const { h, scale, uiScale, pgTheme, renderedWebgl } = frame;

      // Draw non-overlapping labels above all dots with crisp pill backdrop & anti-collision budget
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

    function pgDrawSelectionOverlay(ctx, frame, deferredLayeredHeaders) {
      const { w, h, uiScale, pgTheme, isMacro, nodes } = frame;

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
    }
