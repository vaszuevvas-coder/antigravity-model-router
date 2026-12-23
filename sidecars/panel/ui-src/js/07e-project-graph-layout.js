    // =========================================================================
    // 07e. PROJECT GRAPH LAYOUT & PHYSICS (SUBSYSTEMS, SUGIYAMA, PACKING, FORCE)
    // =========================================================================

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
