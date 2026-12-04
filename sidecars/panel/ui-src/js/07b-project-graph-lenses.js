    // =========================================================================
    // 07b. PROJECT GRAPH LENSES (BLAST+DIFF, TARJAN CYCLES, PATH A->B, CART)
    // =========================================================================

    function pgGetHopColor(hop) {
      if (hop <= 0) return '#ff375f';
      if (hop === 1) return '#ff9f0a';
      if (hop === 2) return '#ffd60a';
      return '#9ca3af';
    }

    function pgGetNodeEstTokens(nodeId, rawNodeMap) {
      if (!nodeId) return 0;
      if (rawNodeMap && typeof rawNodeMap.get === 'function') {
        const rn = rawNodeMap.get(nodeId);
        if (rn) {
          if (Number(rn.estTokens) > 0) return Number(rn.estTokens);
          return Math.max(10, Math.round(Number(rn.lines || 20) * 11));
        }
      } else {
        const rawNodes = Array.isArray(pgState.rawGraphData?.nodes) ? pgState.rawGraphData.nodes : [];
        for (let i = 0; i < rawNodes.length; i++) {
          const rn = rawNodes[i];
          if (rn.id === nodeId) {
            if (Number(rn.estTokens) > 0) return Number(rn.estTokens);
            return Math.max(10, Math.round(Number(rn.lines || 20) * 11));
          }
        }
      }
      const n = pgState.nodeById.get(nodeId);
      if (n) {
        if (Number(n.estTokens) > 0) return Number(n.estTokens);
        return Math.max(10, Math.round(Number(n.lines || 20) * 11));
      }
      return 120;
    }

    function pgFormatTokenEstimate(tok) {
      const val = Math.max(0, Math.round(Number(tok || 0)));
      if (val >= 1000) return '~' + (val / 1000).toFixed(1) + 'k';
      return '~' + val;
    }

    function pgResolveFileTargetFromNode(nodeOrId) {
      const id = typeof nodeOrId === 'string' ? nodeOrId : (nodeOrId && nodeOrId.id ? nodeOrId.id : '');
      if (!id) return '';
      const node = typeof nodeOrId === 'object' && nodeOrId ? nodeOrId : pgState.nodeById.get(id);
      if (node && node.isSymbol && node.file) {
        return node.file;
      }
      if (node && node.isFolder) {
        return node.topHubFile || (Array.isArray(node.fileIds) && node.fileIds[0]) || '';
      }
      if (id.indexOf('folder:') === 0) {
        const subKey = id.slice(7);
        const rawNodes = Array.isArray(pgState.rawGraphData?.nodes) ? pgState.rawGraphData.nodes : [];
        if (typeof pgBuildSubsystemMap === 'function') {
          const subMap = pgBuildSubsystemMap(rawNodes);
          for (let i = 0; i < rawNodes.length; i++) {
            const rid = String(rawNodes[i].id || '');
            if (rid && subMap.get(rid) === subKey) return rid;
          }
          return '';
        }
        for (let i = 0; i < rawNodes.length; i++) {
          const rid = String(rawNodes[i].id || '');
          if (!rid) continue;
          if (subKey === 'root' ? rid.indexOf('/') === -1 : rid.indexOf(subKey + '/') === 0) return rid;
        }
        return '';
      }
      if (id.indexOf('sym:') === 0) {
        return id.slice(4).split('#')[0] || '';
      }
      return id;
    }

    function pgResolveMacroProjectionMap() {
      const rawNodes = Array.isArray(pgState.rawGraphData?.nodes) ? pgState.rawGraphData.nodes : [];
      return typeof pgBuildSubsystemMap === 'function' ? pgBuildSubsystemMap(rawNodes) : new Map();
    }

    function pgSyncCycleSetsFromRaw(rawData) {
      const cycles = Array.isArray(rawData?.cycles) ? rawData.cycles : [];
      pgState.cycles = cycles;
      pgState.cycleNodeSet = new Set(Array.isArray(rawData?.cycleNodeIds) ? rawData.cycleNodeIds : []);
      pgState.cycleEdgeSet = new Set(Array.isArray(rawData?.cycleEdgeKeys) ? rawData.cycleEdgeKeys : []);
      pgState.orphanSet = new Set(Array.isArray(rawData?.orphanIds) ? rawData.orphanIds : []);

      // Fallback compute from edges if rawData has cycles without precomputed sets
      if (cycles.length > 0 && pgState.cycleNodeSet.size === 0) {
        for (let c = 0; c < cycles.length; c++) {
          const chain = cycles[c];
          for (let i = 0; i < chain.length; i++) {
            pgState.cycleNodeSet.add(chain[i]);
            if (i + 1 < chain.length) {
              pgState.cycleEdgeSet.add(chain[i] + '->' + chain[i + 1]);
            }
          }
        }
      }

      // Project onto folder macro nodes when in macro view
      const subMap = pgResolveMacroProjectionMap();
      const macroNodes = new Set();
      const macroEdges = new Set();
      pgState.cycleNodeSet.forEach(function (fid) {
        const sk = subMap.get(fid);
        if (sk) macroNodes.add('folder:' + sk);
      });
      pgState.cycleEdgeSet.forEach(function (ek) {
        const arrowIdx = ek.indexOf('->');
        if (arrowIdx <= 0) return;
        const sKey = subMap.get(ek.slice(0, arrowIdx));
        const tKey = subMap.get(ek.slice(arrowIdx + 2));
        if (sKey && tKey && sKey !== tKey) {
          macroEdges.add('folder:' + sKey + '->folder:' + tKey);
        }
      });
      pgState.macroCycleNodeSet = macroNodes;
      pgState.macroCycleEdgeSet = macroEdges;

      if (pgState.activeCycleIdx >= cycles.length) {
        pgState.activeCycleIdx = -1;
        pgState.cycleIsolateActive = false;
        pgState._cyclePrevView = null;
      }
      pgRebuildActiveCycleSubsets();
    }

    function pgGetUniqueCycleFiles(chain) {
      const out = [];
      const seen = new Set();
      if (!Array.isArray(chain)) return out;
      for (let i = 0; i < chain.length; i++) {
        const fid = String(chain[i] || '').trim();
        if (fid && !seen.has(fid)) {
          seen.add(fid);
          out.push(fid);
        }
      }
      return out;
    }

    function pgRebuildActiveCycleSubsets() {
      const nodeSet = new Set();
      const edgeSet = new Set();
      const stepMap = new Map();
      const idx = pgState.activeCycleIdx;
      const chain = idx >= 0 && Array.isArray(pgState.cycles) ? pgState.cycles[idx] : null;
      if (Array.isArray(chain) && chain.length >= 2) {
        let step = 1;
        for (let i = 0; i < chain.length; i++) {
          const cur = chain[i];
          nodeSet.add(cur);
          if (cur && !stepMap.has(cur)) {
            stepMap.set(cur, step++);
          }
          if (i + 1 < chain.length) {
            edgeSet.add(cur + '->' + chain[i + 1]);
          }
        }
        if (pgState.graphData && pgState.graphData.isMacro && nodeSet.size > 0) {
          const subMap = pgResolveMacroProjectionMap();
          for (let i = 0; i < chain.length; i++) {
            const sk = subMap.get(chain[i]);
            if (sk) nodeSet.add('folder:' + sk);
            if (i + 1 < chain.length) {
              const tKey = subMap.get(chain[i + 1]);
              if (sk && tKey && sk !== tKey) {
                edgeSet.add('folder:' + sk + '->folder:' + tKey);
              }
            }
          }
        }
      }
      pgState.activeCycleNodeSet = nodeSet;
      pgState.activeCycleEdgeSet = edgeSet;
      pgState.activeCycleStepMap = stepMap;
    }

    function pgComputeTransitiveBlast(seedIds, maxHops) {
      const limitHops = Math.max(1, Math.min(3, Number(maxHops) || 3));
      const rawNodes = Array.isArray(pgState.rawGraphData?.nodes) ? pgState.rawGraphData.nodes : [];
      const rawEdges = Array.isArray(pgState.rawGraphData?.edges) ? pgState.rawGraphData.edges : [];
      const testFilesByTarget = (pgState.rawGraphData && typeof pgState.rawGraphData.testFilesByTarget === 'object' && pgState.rawGraphData.testFilesByTarget) || {};

      const rawNodeSet = new Set();
      const rawNodeMap = new Map();
      for (let i = 0; i < rawNodes.length; i++) {
        rawNodeSet.add(rawNodes[i].id);
        rawNodeMap.set(rawNodes[i].id, rawNodes[i]);
      }

      // Reverse adjacency: if `source` imports `target`, changing `target` impacts `source`.
      const revAdj = new Map();
      for (let i = 0; i < rawEdges.length; i++) {
        const e = rawEdges[i];
        if (!e || !e.source || !e.target) continue;
        let list = revAdj.get(e.target);
        if (!list) {
          list = [];
          revAdj.set(e.target, list);
        }
        list.push(e.source);
      }

      const expandedSeeds = [];
      const seenSeed = new Set();
      const inputSeeds = Array.isArray(seedIds) ? seedIds : [seedIds];
      for (let i = 0; i < inputSeeds.length; i++) {
        const s = String(inputSeeds[i] || '').trim();
        if (!s) continue;
        const folderNode = pgState.nodeById.get(s);
        if (folderNode && folderNode.isFolder && Array.isArray(folderNode.fileIds)) {
          for (let j = 0; j < folderNode.fileIds.length; j++) {
            const fid = folderNode.fileIds[j];
            if (rawNodeSet.has(fid) && !seenSeed.has(fid)) {
              seenSeed.add(fid);
              expandedSeeds.push(fid);
            }
          }
        } else {
          const resolvedId = rawNodeSet.has(s) ? s : pgResolveFileTargetFromNode(s);
          if (resolvedId && rawNodeSet.has(resolvedId) && !seenSeed.has(resolvedId)) {
            seenSeed.add(resolvedId);
            expandedSeeds.push(resolvedId);
          }
        }
      }

      const fileWaveMap = new Map();
      const byHop = { 0: [], 1: [], 2: [], 3: [] };
      const queue = [];

      for (let i = 0; i < expandedSeeds.length; i++) {
        const fid = expandedSeeds[i];
        fileWaveMap.set(fid, 0);
        byHop[0].push(fid);
        queue.push({ id: fid, hop: 0 });
      }

      let head = 0;
      while (head < queue.length) {
        const cur = queue[head++];
        if (cur.hop >= limitHops) continue;
        const dependents = revAdj.get(cur.id) || [];
        for (let i = 0; i < dependents.length; i++) {
          const depId = dependents[i];
          if (fileWaveMap.has(depId)) continue;
          const nextHop = cur.hop + 1;
          fileWaveMap.set(depId, nextHop);
          if (!byHop[nextHop]) byHop[nextHop] = [];
          byHop[nextHop].push(depId);
          queue.push({ id: depId, hop: nextHop });
        }
      }

      for (const hKey of Object.keys(byHop)) {
        byHop[hKey].sort();
      }

      const affectedTestsSet = new Set();
      let estTokens = 0;
      fileWaveMap.forEach(function (_hop, fid) {
        estTokens += pgGetNodeEstTokens(fid, rawNodeMap);
        const nodeObj = rawNodeMap.get(fid);
        if (nodeObj && nodeObj.isTest) {
          affectedTestsSet.add(fid);
        }
        const linkedTests = testFilesByTarget[fid];
        if (Array.isArray(linkedTests)) {
          for (let t = 0; t < linkedTests.length; t++) {
            affectedTestsSet.add(linkedTests[t]);
          }
        }
      });

      // Merge projected folder min-hop entries so macro folder canvas view can render the wave too
      const combinedWaveMap = new Map(fileWaveMap);
      if (pgState.graphData && pgState.graphData.isMacro) {
        const subMap = pgResolveMacroProjectionMap();
        fileWaveMap.forEach(function (hop, fid) {
          const sk = subMap.get(fid);
          if (!sk) return;
          const folderKey = 'folder:' + sk;
          const prev = combinedWaveMap.get(folderKey);
          if (prev === undefined || hop < prev) {
            combinedWaveMap.set(folderKey, hop);
          }
        });
      }

      return {
        waveMap: combinedWaveMap,
        fileWaveMap,
        byHop,
        fileCount: fileWaveMap.size,
        affectedTests: Array.from(affectedTestsSet).sort(),
        estTokens,
      };
    }

    function pgGetHotspotColor(score) {
      const s = Math.max(0, Math.min(1, Number(score || 0)));
      if (s >= 0.72) return '#f04848';
      if (s >= 0.42) return '#ff9f0a';
      return '#ffd60a';
    }

    function pgComputeHotspotScores() {
      const scoreMap = new Map();
      const rankList = [];
      if (pgState.churnLoading && !pgState.churnLoaded) {
        pgState.hotspotScoreMap = scoreMap;
        pgState.hotspotRankList = rankList;
        return { scoreMap, rankList };
      }
      const rawNodes = Array.isArray(pgState.rawGraphData?.nodes) ? pgState.rawGraphData.nodes : [];
      const churnMap = pgState.churnByFile && typeof pgState.churnByFile === 'object' ? pgState.churnByFile : {};
      if (rawNodes.length === 0) {
        pgState.hotspotScoreMap = scoreMap;
        pgState.hotspotRankList = rankList;
        return { scoreMap, rankList };
      }

      const rawMetrics = [];
      let maxRaw = 0;
      for (let i = 0; i < rawNodes.length; i++) {
        const rn = rawNodes[i];
        const commits = Number(churnMap[rn.id] || 0);
        if (commits <= 0) continue;
        const coupling = Number(rn.inDeg || 0) + Number(rn.outDeg || 0) + (rn.isGod ? 3 : 0) + (rn.isFragile ? 3 : 0);
        const rawScore = commits * (1 + Math.log1p(Math.max(0, coupling)));
        if (rawScore > maxRaw) maxRaw = rawScore;
        rawMetrics.push({
          id: rn.id,
          label: rn.label || rn.id,
          commits,
          inDeg: Number(rn.inDeg || 0),
          outDeg: Number(rn.outDeg || 0),
          rawScore
        });
      }

      const byBase = new Map();
      for (let i = 0; i < rawMetrics.length; i++) {
        const lbl = rawMetrics[i].label;
        if (!byBase.has(lbl)) byBase.set(lbl, []);
        byBase.get(lbl).push(rawMetrics[i]);
      }
      byBase.forEach(function (group, baseLbl) {
        if (group.length <= 1) {
          group[0].displayLabel = baseLbl;
          return;
        }
        for (let segs = 2; segs <= 5; segs++) {
          const seen = new Set();
          let dup = false;
          for (let j = 0; j < group.length; j++) {
            const parts = String(group[j].id || baseLbl).split('/');
            const cand = parts.slice(-segs).join('/');
            group[j].displayLabel = cand;
            if (seen.has(cand)) dup = true;
            seen.add(cand);
          }
          if (!dup) break;
        }
      });

      const denom = maxRaw > 0 ? maxRaw : 1;
      for (let i = 0; i < rawMetrics.length; i++) {
        const m = rawMetrics[i];
        const norm = Math.max(0.08, Math.min(1, Number((m.rawScore / denom).toFixed(3))));
        scoreMap.set(m.id, norm);
        rankList.push({ ...m, score: norm });
      }
      rankList.sort(function (a, b) {
        return b.score - a.score || b.commits - a.commits || a.id.localeCompare(b.id);
      });

      pgState.hotspotScoreMap = scoreMap;
      pgState.hotspotRankList = rankList;
      return { scoreMap, rankList };
    }

    async function pgLoadGitChurn(forceRefresh) {
      if (pgState.churnLoading && !forceRefresh) return;
      const seq = (pgState.churnSeq || 0) + 1;
      pgState.churnSeq = seq;
      pgState.churnLoading = true;
      pgState.churnError = '';
      const reqDays = pgState.churnDays || 90;
      let rendered = false;
      try {
        const params = new URLSearchParams();
        params.set('days', String(reqDays));
        if (forceRefresh) params.set('refresh', '1');
        if (typeof pgAppendWorkspaceParam === 'function') pgAppendWorkspaceParam(params);
        const res = await panelFetch('/api/project-graph/git-churn?' + params.toString());
        const data = res ? await res.json().catch(function () { return null; }) : null;
        if (seq !== pgState.churnSeq) return;
        if (res && res.ok && data && data.ok) {
          pgState.churnAvailable = Boolean(data.available);
          pgState.churnError = '';
          pgState.churnMax = Number(data.maxChurn || 0);
          pgState.churnByFile = data.churnByFile && typeof data.churnByFile === 'object' ? data.churnByFile : {};
          pgState.churnLoaded = true;
          pgState.churnLoading = false;
          pgComputeHotspotScores();
          pgRefreshLensState();
          pgRenderInspector();
          rendered = true;
          pgStartLoop();
        } else {
          pgState.churnLoaded = false;
          pgState.churnAvailable = false;
          pgState.churnByFile = {};
          pgState.churnMax = 0;
          pgState.hotspotScoreMap = new Map();
          pgState.hotspotRankList = [];
          pgState.churnError = (data && data.error) || (res && !res.ok ? ('HTTP ' + res.status) : L('Не удалось загрузить историю Git', 'Failed to load Git churn'));
        }
      } catch (err) {
        if (seq === pgState.churnSeq) {
          pgState.churnLoaded = false;
          pgState.churnAvailable = false;
          pgState.churnByFile = {};
          pgState.churnMax = 0;
          pgState.hotspotScoreMap = new Map();
          pgState.hotspotRankList = [];
          pgState.churnError = (err && err.message) || L('Ошибка загрузки истории Git', 'Git churn request failed');
        }
      } finally {
        if (seq === pgState.churnSeq) {
          pgState.churnLoading = false;
          if (!rendered) {
            pgRenderInspector();
            if (typeof pgStartLoop === 'function') {
              pgStartLoop();
            } else if (typeof pgDrawGraph === 'function') {
              pgDrawGraph();
            }
          }
        }
      }
    }

    function pgChangeChurnDays(daysArg) {
      const next = Number(daysArg) === 30 ? 30 : 90;
      if (pgState.churnDays === next && pgState.churnLoaded) return;
      pgState.churnDays = next;
      pgState.churnLoaded = false;
      pgState.churnByFile = {};
      pgState.churnMax = 0;
      pgState.churnError = '';
      pgState.hotspotScoreMap = new Map();
      pgState.hotspotRankList = [];
      const loadPromise = pgLoadGitChurn(true);
      pgRenderInspector();
      void loadPromise;
    }

    function pgAddTopHotspotsToCart() {
      const list = Array.isArray(pgState.hotspotRankList) ? pgState.hotspotRankList : [];
      if (list.length === 0) return;
      const cap = Math.min(5, list.length);
      let added = 0;
      for (let i = 0; i < cap; i++) {
        const fid = list[i].id;
        if (fid && !pgState.contextCart.has(fid)) added += 1;
        if (fid) pgState.contextCart.add(fid);
      }
      pgRenderContextCart();
      pgRenderInspector();
      pgDrawGraph();
      flashStatus(L('Топ-' + cap + ' горячих файлов в пакете (+', 'Top-' + cap + ' hotspots in cart (+') + added + ')');
    }

    function pgRefreshLensState() {
      pgState.gitDiffSet = new Set(Array.isArray(pgState.gitDiffFiles) ? pgState.gitDiffFiles : []);
      if (pgState.rawGraphData) {
        pgSyncCycleSetsFromRaw(pgState.rawGraphData);
      }

      if (pgState.lens === 'blast') {
        let seeds = [];
        if (pgState.blastUseGitDiff && pgState.gitDiffFiles.length > 0) {
          seeds = pgState.gitDiffFiles.slice();
        } else if (pgState.selectedNodeId) {
          seeds = [pgState.selectedNodeId];
        } else if (pgState.gitDiffFiles.length > 0) {
          seeds = pgState.gitDiffFiles.slice();
        }
        const blastRes = pgComputeTransitiveBlast(seeds, 3);
        pgState.blastWaveMap = blastRes.waveMap;
        pgState.blastFileWaveMap = blastRes.fileWaveMap;
        pgState.blastByHop = blastRes.byHop;
        pgState.blastAffectedTests = blastRes.affectedTests;
        pgState.blastEstTokens = blastRes.estTokens;
      } else {
        pgState.blastWaveMap = new Map();
        pgState.blastFileWaveMap = new Map();
        pgState.blastByHop = { 0: [], 1: [], 2: [], 3: [] };
        pgState.blastAffectedTests = [];
        pgState.blastEstTokens = 0;
      }

      if (pgState.lens === 'hotspots') {
        pgComputeHotspotScores();
      } else {
        pgState.hotspotScoreMap = new Map();
      }

      // Refresh path folder projection if pathResult exists
      pgRebuildPathSets();
      pgRenderLensToolbarBadges();
      pgRenderLegendExtra();
    }

    function pgRebuildPathSets() {
      const nodeSet = new Set();
      const edgeSet = new Set();
      const res = pgState.pathResult;
      const pathArr = Array.isArray(res?.path) ? res.path : [];
      const fileSeq = [];
      for (let i = 0; i < pathArr.length; i++) {
        const f = pathArr[i]?.file ? String(pathArr[i].file) : '';
        if (f) {
          nodeSet.add(f);
          if (fileSeq.length === 0 || fileSeq[fileSeq.length - 1] !== f) {
            fileSeq.push(f);
          }
        }
      }
      if (pgState.pathFrom && res && res.found) nodeSet.add(pgState.pathFrom);
      if (pgState.pathTo && res && res.found) nodeSet.add(pgState.pathTo);

      for (let i = 0; i + 1 < fileSeq.length; i++) {
        const a = fileSeq[i];
        const b = fileSeq[i + 1];
        edgeSet.add(a + '->' + b);
        edgeSet.add(b + '->' + a);
      }
      const resEdges = Array.isArray(res?.edges) ? res.edges : [];
      for (let i = 0; i < resEdges.length; i++) {
        const re = resEdges[i];
        const rawA = String(re?.from || '');
        const rawB = String(re?.to || '');
        const fA = rawA.indexOf('file:') === 0 ? rawA.slice(5) : '';
        const fB = rawB.indexOf('file:') === 0 ? rawB.slice(5) : '';
        if (fA && fB && fA !== fB) {
          nodeSet.add(fA);
          nodeSet.add(fB);
          edgeSet.add(fA + '->' + fB);
          edgeSet.add(fB + '->' + fA);
        }
      }

      if (pgState.graphData && pgState.graphData.isMacro && nodeSet.size > 0) {
        const subMap = pgResolveMacroProjectionMap();
        const macroFileSeq = [];
        nodeSet.forEach(function (fid) {
          const sk = subMap.get(fid);
          if (sk) nodeSet.add('folder:' + sk);
        });
        for (let i = 0; i < fileSeq.length; i++) {
          const sk = subMap.get(fileSeq[i]);
          if (sk) {
            const fk = 'folder:' + sk;
            if (macroFileSeq.length === 0 || macroFileSeq[macroFileSeq.length - 1] !== fk) {
              macroFileSeq.push(fk);
            }
          }
        }
        for (let i = 0; i + 1 < macroFileSeq.length; i++) {
          edgeSet.add(macroFileSeq[i] + '->' + macroFileSeq[i + 1]);
          edgeSet.add(macroFileSeq[i + 1] + '->' + macroFileSeq[i]);
        }
      }

      pgState.pathFileSequence = fileSeq;
      pgState.pathNodeSet = nodeSet;
      pgState.pathEdgeSet = edgeSet;
    }

    async function pgLoadGitDiff(forceRefresh) {
      if (pgState.gitDiffLoading && !forceRefresh) return;
      const seq = (pgState.gitDiffSeq = (pgState.gitDiffSeq || 0) + 1);
      pgState.gitDiffLoading = true;
      try {
        const params = new URLSearchParams();
        if (forceRefresh) params.set('refresh', '1');
        if (typeof pgAppendWorkspaceParam === 'function') pgAppendWorkspaceParam(params);
        const q = params.toString();
        const res = await panelFetch('/api/project-graph/git-diff' + (q ? '?' + q : ''));
        if (seq !== pgState.gitDiffSeq) return;
        const data = await res.json();
        if (seq !== pgState.gitDiffSeq) return;
        pgState.gitDiffLoading = false;
        if (data && data.ok) {
          pgState.gitDiffAvailable = Boolean(data.available);
          pgState.gitDiffFiles = Array.isArray(data.changedFiles) ? data.changedFiles : [];
          pgState.gitDiffLoaded = true;
          if (!pgState.gitDiffAvailable || pgState.gitDiffFiles.length === 0) {
            pgState.blastUseGitDiff = false;
          } else if (!pgState.selectedNodeId && pgState.gitDiffFiles.length > 0 && pgState.lens === 'blast') {
            pgState.blastUseGitDiff = true;
          }
          pgRefreshLensState();
          pgRenderInspector();
          pgStartLoop();
        } else {
          pgState.gitDiffAvailable = false;
          pgState.gitDiffFiles = [];
          pgState.blastUseGitDiff = false;
          pgRefreshLensState();
          pgRenderInspector();
          pgStartLoop();
        }
      } catch {
        if (seq !== pgState.gitDiffSeq) return;
        pgState.gitDiffLoading = false;
        pgState.gitDiffAvailable = false;
        pgState.gitDiffFiles = [];
        pgState.blastUseGitDiff = false;
        pgRefreshLensState();
        pgRenderInspector();
        pgStartLoop();
      } finally {
        if (seq === pgState.gitDiffSeq) {
          pgState.gitDiffLoading = false;
        }
      }
    }

    function pgEnsureFileLevelForLens(preservedFileId) {
      if (pgState.viewLevel === 'symbols' && pgState.rawGraphData) {
        const targetFile = preservedFileId || pgState.symbolFile || (pgState.selectedNodeId ? pgResolveFileTargetFromNode(pgState.selectedNodeId) : '');
        pgState.symbolSeq = (pgState.symbolSeq || 0) + 1;
        pgState.symbolLoading = false;
        pgState._pendingSymbolTarget = '';
        pgState.viewLevel = 'files';
        pgState.symbolFile = '';
        pgState.symbolGraphData = null;
        pgState.activeClusterId = '';
        const emptyEl = typeof document !== 'undefined' ? document.getElementById('pgEmptyState') : null;
        if (emptyEl) emptyEl.style.display = 'none';
        if (targetFile) {
          pgState.selectedNodeId = targetFile;
        }
        pgHydrateSimulation(pgState.rawGraphData);
        if (targetFile && pgState.nodeById && pgState.nodeById.has(targetFile)) {
          pgState.selectedNodeId = targetFile;
        }
        return true;
      }
      if (pgState.viewLevel === 'folders' && pgState.mode === 'global' && !pgState.drillFolder && pgState.rawGraphData) {
        const targetFile = preservedFileId || (pgState.selectedNodeId ? pgResolveFileTargetFromNode(pgState.selectedNodeId) : '');
        pgState.viewLevel = 'files';
        if (targetFile) {
          pgState.selectedNodeId = targetFile;
        }
        pgHydrateSimulation(pgState.rawGraphData);
        if (targetFile && pgState.nodeById && pgState.nodeById.has(targetFile)) {
          pgState.selectedNodeId = targetFile;
        }
        return true;
      }
      return false;
    }

    function pgSetLens(lens) {
      const valid = (lens === 'blast' || lens === 'cycles' || lens === 'path' || lens === 'hotspots') ? lens : 'arch';
      const wasCycleIsolated = Boolean(pgState.lens === 'cycles' && valid !== 'cycles' && pgState.cycleIsolateActive);
      pgState.lens = valid;
      if (valid !== 'cycles' && (pgState.cycleIsolateActive || pgState.activeCycleIdx >= 0)) {
        pgState.cycleIsolateActive = false;
        pgState.activeCycleIdx = -1;
        pgState._cyclePrevView = null;
        if (typeof pgRebuildActiveCycleSubsets === 'function') {
          pgRebuildActiveCycleSubsets();
        }
        if (wasCycleIsolated && pgState.rawGraphData && pgState.viewLevel !== 'symbols') {
          pgHydrateSimulation(pgState.rawGraphData);
        }
      }

      if (valid === 'blast') {
        const prevFile = pgState.selectedNodeId ? pgResolveFileTargetFromNode(pgState.selectedNodeId) : (pgState.symbolFile || '');
        if (pgState.viewLevel === 'symbols' && pgState.rawGraphData) {
          pgEnsureFileLevelForLens(prevFile);
        }
        if (!pgState.gitDiffLoaded) {
          void pgLoadGitDiff(false);
        }
        if (pgState.gitDiffFiles.length > 0 && !pgState.selectedNodeId) {
          pgState.blastUseGitDiff = true;
        }
      } else if (valid === 'hotspots') {
        if (!pgState.churnLoaded) {
          void pgLoadGitChurn(false);
        }
        pgComputeHotspotScores();
      } else if (valid === 'cycles') {
        if (pgState.viewLevel === 'symbols' && pgState.rawGraphData) {
          pgEnsureFileLevelForLens();
        } else if (pgState.viewLevel === 'folders' && pgState.mode === 'global' && !pgState.drillFolder && pgState.cycles.length > 0 && pgState.rawGraphData) {
          pgEnsureFileLevelForLens();
        }
      } else if (valid === 'path') {
        const resolved = pgState.selectedNodeId ? pgResolveFileTargetFromNode(pgState.selectedNodeId) : (pgState.symbolFile || '');
        if (
          (pgState.viewLevel === 'symbols' || (pgState.viewLevel === 'folders' && pgState.mode === 'global' && !pgState.drillFolder)) &&
          pgState.rawGraphData
        ) {
          pgEnsureFileLevelForLens(resolved);
          const resolvedInGraph = resolved && (!pgState.nodeById || pgState.nodeById.size === 0 || pgState.nodeById.has(resolved));
          const nextStart = resolvedInGraph ? resolved : (pgState.selectedNodeId ? pgResolveFileTargetFromNode(pgState.selectedNodeId) : resolved);
          if (nextStart && !pgState.pathFrom) pgState.pathFrom = nextStart;
          pgRefreshLensState();
          pgRenderToolbarAndStats();
          pgRenderInspector();
          pgStartLoop();
          return;
        }
        if (!pgState.pathFrom && resolved) {
          pgState.pathFrom = resolved;
        }
      }

      pgRefreshLensState();
      pgRenderToolbarAndStats();
      pgRenderInspector();
      pgStartLoop();
    }

    function pgToggleGitDiffWave() {
      if (!pgState.gitDiffLoaded) {
        pgState.blastUseGitDiff = true;
        const loadPromise = pgLoadGitDiff(true);
        pgRenderInspector();
        void loadPromise;
        return;
      }
      pgState.blastUseGitDiff = !pgState.blastUseGitDiff;
      pgRefreshLensState();
      pgRenderInspector();
      pgStartLoop();
    }

    function pgFitActiveCycleOnMap() {
      const idx = pgState.activeCycleIdx;
      const chain = idx >= 0 && Array.isArray(pgState.cycles) ? pgState.cycles[idx] : null;
      if (!Array.isArray(chain) || chain.length === 0) return;
      const uniq = pgGetUniqueCycleFiles(chain);
      const cycleNodes = [];
      for (let i = 0; i < uniq.length; i++) {
        const n = pgState.nodeById ? pgState.nodeById.get(uniq[i]) : null;
        if (n) cycleNodes.push(n);
      }
      if (cycleNodes.length > 0) {
        if (!pgState.selectedNodeId || !pgState.activeCycleNodeSet || !pgState.activeCycleNodeSet.has(pgState.selectedNodeId)) {
          pgState.selectedNodeId = cycleNodes[0].id;
        }
        if (typeof pgFitNodesToView === 'function') {
          pgFitNodesToView(cycleNodes);
        } else {
          pgState.camX = cycleNodes[0].x;
          pgState.camY = cycleNodes[0].y;
        }
      }
    }

    function pgSelectCycleIdx(idxArg) {
      const parsed = Number(idxArg);
      const nextIdx = Number.isFinite(parsed) && parsed >= 0 && parsed < pgState.cycles.length ? parsed : -1;
      const togglingOff = nextIdx < 0 || pgState.activeCycleIdx === nextIdx;

      if (togglingOff) {
        const wasIsolated = Boolean(pgState.cycleIsolateActive);
        const prevView = pgState._cyclePrevView;
        pgState.activeCycleIdx = -1;
        pgState.cycleIsolateActive = false;
        pgState._cyclePrevView = null;
        pgRebuildActiveCycleSubsets();
        if (prevView && pgState.rawGraphData && (prevView.viewLevel === 'folders' || Boolean(prevView.drillFolder))) {
          pgState.viewLevel = prevView.viewLevel === 'folders' ? 'folders' : 'files';
          pgState.drillFolder = prevView.drillFolder || '';
          pgState.activeClusterId = '';
          pgHydrateSimulation(pgState.rawGraphData);
          return;
        }
        if (wasIsolated && pgState.rawGraphData) {
          pgHydrateSimulation(pgState.rawGraphData);
          return;
        }
        if (typeof pgFitView === 'function') pgFitView();
        if (typeof pgRenderToolbarAndStats === 'function') pgRenderToolbarAndStats();
        pgRenderInspector();
        pgStartLoop();
        return;
      }

      if (pgState.activeCycleIdx < 0) {
        pgState._cyclePrevView = {
          viewLevel: pgState.viewLevel || 'files',
          drillFolder: pgState.drillFolder || '',
        };
      }
      pgState.lens = 'cycles';
      pgState.activeCycleIdx = nextIdx;

      const chain = pgState.cycles[nextIdx];
      const uniq = pgGetUniqueCycleFiles(chain);
      const firstId = uniq[0] || '';
      const isSymbols = pgState.viewLevel === 'symbols';
      const isMacro = Boolean((pgState.graphData && pgState.graphData.isMacro) || pgState.viewLevel === 'folders');
      const isDrilled = Boolean(pgState.drillFolder);
      let missingInView = false;
      if (uniq.length > 0 && pgState.rawGraphData && (isSymbols || isMacro || isDrilled)) {
        const rawNodes = Array.isArray(pgState.rawGraphData.nodes) ? pgState.rawGraphData.nodes : [];
        const missingIds = uniq.filter(function (fid) {
          return !pgState.nodeById || !pgState.nodeById.has(fid);
        });
        if (missingIds.length > 0) {
          missingInView = isSymbols || isMacro || rawNodes.some(function (rn) {
            return missingIds.indexOf(rn.id) !== -1;
          });
        }
      }
      const needFileHydrate = Boolean(
        pgState.rawGraphData && (
          missingInView ||
          isSymbols ||
          isMacro ||
          pgState.cycleIsolateActive
        )
      );

      if (needFileHydrate) {
        if (isSymbols) {
          pgState.symbolSeq = (pgState.symbolSeq || 0) + 1;
          pgState.symbolLoading = false;
          pgState._pendingSymbolTarget = '';
          pgState.symbolFile = '';
          pgState.symbolGraphData = null;
          const emptyEl = typeof document !== 'undefined' ? document.getElementById('pgEmptyState') : null;
          if (emptyEl) emptyEl.style.display = 'none';
        }
        pgState.drillFolder = '';
        pgState.viewLevel = 'files';
        pgState.activeClusterId = '';
        if (firstId) pgState.selectedNodeId = firstId;
        pgHydrateSimulation(pgState.rawGraphData);
        pgRebuildActiveCycleSubsets();
        const hydratedFirst = firstId && pgState.nodeById ? pgState.nodeById.get(firstId) : null;
        if (hydratedFirst) {
          pgState.selectedNodeId = hydratedFirst.id;
          pgState.camX = hydratedFirst.x;
          pgState.camY = hydratedFirst.y;
        }
      } else {
        pgRebuildActiveCycleSubsets();
        if (firstId) {
          let firstNode = pgState.nodeById ? pgState.nodeById.get(firstId) : null;
          if (!firstNode && isMacro && pgState.nodeById) {
            const sk = pgResolveMacroProjectionMap().get(firstId);
            if (sk) firstNode = pgState.nodeById.get('folder:' + sk) || null;
          }
          if (firstNode) {
            pgState.selectedNodeId = firstNode.id;
            pgState.camX = firstNode.x;
            pgState.camY = firstNode.y;
          }
        }
      }

      if (!pgState.cycleIsolateActive && typeof pgFitActiveCycleOnMap === 'function') {
        pgFitActiveCycleOnMap();
      }
      if (typeof pgRenderToolbarAndStats === 'function') pgRenderToolbarAndStats();
      pgRenderInspector();
      pgStartLoop();
    }

    function pgToggleCycleIsolate() {
      if (pgState.activeCycleIdx < 0 || !pgState.rawGraphData) return;
      pgState.lens = 'cycles';
      pgState.cycleIsolateActive = !pgState.cycleIsolateActive;
      if (pgState.viewLevel === 'symbols') {
        pgState.symbolSeq = (pgState.symbolSeq || 0) + 1;
        pgState.symbolLoading = false;
        pgState._pendingSymbolTarget = '';
        pgState.symbolFile = '';
        pgState.symbolGraphData = null;
      }
      pgState.viewLevel = 'files';
      pgState.drillFolder = '';
      pgHydrateSimulation(pgState.rawGraphData);
      pgRebuildActiveCycleSubsets();
      if (!pgState.cycleIsolateActive && typeof pgFitActiveCycleOnMap === 'function') {
        pgFitActiveCycleOnMap();
      }
      if (typeof flashStatus === 'function') {
        flashStatus(
          pgState.cycleIsolateActive
            ? L('Цикл изолирован кольцом на карте', 'Cycle isolated as a ring on map')
            : L('Цикл показан в контексте всей карты', 'Cycle shown in full map context')
        );
      }
    }

    function pgFocusCycleNode(fileId) {
      const targetId = String(fileId || '').trim();
      if (!targetId) return;
      if (pgState.viewLevel === 'symbols' && pgState.rawGraphData) {
        pgState.symbolSeq = (pgState.symbolSeq || 0) + 1;
        pgState.symbolLoading = false;
        pgState._pendingSymbolTarget = '';
        pgState.symbolFile = '';
        pgState.symbolGraphData = null;
        pgState.viewLevel = 'files';
        pgState.selectedNodeId = targetId;
        pgHydrateSimulation(pgState.rawGraphData);
      }
      const node = pgState.nodeById ? pgState.nodeById.get(targetId) : null;
      if (!node) return;
      pgState.selectedNodeId = node.id;
      pgState.camX = node.x;
      pgState.camY = node.y;
      if (!pgState.cycleIsolateActive) {
        pgState.camScale = Math.max(pgState.camScale || 1, 1.25);
      }
      pgRenderInspector();
      pgStartLoop();
    }

    function pgOpenCycleFileSymbols(fileId) {
      const targetId = String(fileId || '').trim();
      if (!targetId) return;
      pgState.selectedNodeId = targetId;
      if (typeof pgOpenFileSymbols === 'function') {
        void pgOpenFileSymbols(targetId);
      } else if (typeof pgOpenSymbolsForSelected === 'function') {
        pgOpenSymbolsForSelected();
      }
    }

    function pgAddCycleToCart(idxArg) {
      const parsed = idxArg !== undefined && idxArg !== '' ? Number(idxArg) : pgState.activeCycleIdx;
      const idx = Number.isFinite(parsed) && parsed >= 0 && parsed < pgState.cycles.length ? parsed : pgState.activeCycleIdx;
      const chain = idx >= 0 && Array.isArray(pgState.cycles) ? pgState.cycles[idx] : null;
      const uniq = pgGetUniqueCycleFiles(chain);
      if (uniq.length === 0) return;
      let added = 0;
      for (let i = 0; i < uniq.length; i++) {
        if (!pgState.contextCart.has(uniq[i])) added += 1;
        pgState.contextCart.add(uniq[i]);
      }
      pgRenderContextCart();
      pgRenderInspector();
      pgDrawGraph();
      if (typeof flashStatus === 'function') {
        flashStatus(L('Цикл добавлен в пакет: ', 'Cycle added to cart: ') + uniq.length + L(' ф. (+', ' f. (+') + added + ')');
      }
    }

    async function pgDiagnoseActiveCycle(modeArg) {
      const mode = String(modeArg || 'chat').trim() === 'composer' ? 'composer' : 'chat';
      const idx = pgState.activeCycleIdx;
      const chain = idx >= 0 && Array.isArray(pgState.cycles) ? pgState.cycles[idx] : null;
      const uniq = pgGetUniqueCycleFiles(chain);
      if (uniq.length === 0) return;

      const tokens = uniq.map(function (f) { return '@file:' + f; });
      const chainText = chain.join(' → ');
      const stepLines = uniq.map(function (f, i) { return (i + 1) + '. ' + f; }).join('\n');
      const promptText = L(
        'Разбери циклический импорт (Цикл #' + (idx + 1) + ', ' + uniq.length + ' ф.) и помоги безопасно разорвать петлю:\n' +
        'Цепочка: ' + chainText + '\n' +
        'Участники:\n' + stepLines + '\n\n' +
        'Определи: 1) какие именно импорты и функции/символы замыкают цикл; 2) есть ли риск TDZ / undefined-импорта при загрузке модулей; 3) минимальный безопасный рефакторинг для разрыва цикла (вынос общего контракта, DI или ленивый импорт) с сохранением API.',
        'Analyze this circular import (Cycle #' + (idx + 1) + ', ' + uniq.length + ' files) and propose a safe way to break the loop:\n' +
        'Chain: ' + chainText + '\n' +
        'Files:\n' + stepLines + '\n\n' +
        'Identify: 1) which exact imports and functions/symbols close the cycle; 2) any TDZ / undefined-export initialization risk; 3) the minimal safe refactor to break the cycle (shared contract extraction, DI, or lazy import) while preserving public API.'
      );

      if (mode === 'composer') {
        if (typeof pgDispatchToComposer === 'function') {
          pgDispatchToComposer({
            tokens: tokens,
            prompt: promptText,
            inlineOkLabel: L('Разбор цикла #' + (idx + 1) + ' добавлен в Композер ✓', 'Cycle #' + (idx + 1) + ' analysis added to Composer ✓'),
            standaloneOkLabel: L('Разбор цикла #' + (idx + 1) + ' отправлен в Умный Композер ✓', 'Cycle #' + (idx + 1) + ' analysis sent to Smart Composer ✓'),
            standaloneFallbackLabel: L('Скопирован промпт разбора цикла #' + (idx + 1), 'Copied Cycle #' + (idx + 1) + ' analysis prompt'),
          });
        }
        return;
      }

      const fullPrompt = tokens.join('\n') + '\n\n' + promptText;
      const wsRoot = (typeof pgGetEffectiveWorkspaceRoot === 'function' ? pgGetEffectiveWorkspaceRoot() : '') ||
        pgState.autoWorkspace ||
        (typeof _activeWorkspaceResolved === 'string' ? _activeWorkspaceResolved : '') ||
        '';
      const chatTitle = L('Карта (Цикл #' + (idx + 1) + ' · ' + uniq.length + ' ф.)', 'Map (Cycle #' + (idx + 1) + ' · ' + uniq.length + ' f.)');

      if (typeof dispatchPromptToChatDetailed === 'function') {
        await dispatchPromptToChatDetailed(
          fullPrompt,
          L('✓ Разбор цикла #' + (idx + 1) + ' отправлен в чат', '✓ Cycle #' + (idx + 1) + ' analysis sent to chat'),
          L('Чат недоступен — разбор цикла скопирован в буфер (Ctrl+V)', 'Chat unavailable — cycle analysis copied to clipboard (Ctrl+V)'),
          L('✓ Создан новый чат для разбора цикла #' + (idx + 1), '✓ Created new chat for Cycle #' + (idx + 1) + ' analysis'),
          {
            forceNewConversation: true,
            focusNewConversation: true,
            title: chatTitle,
            rootDir: wsRoot,
          }
        );
        return;
      }

      if (typeof pgDispatchToComposer === 'function') {
        pgDispatchToComposer({ tokens: tokens, prompt: promptText });
      }
    }

    async function pgQueryGraphPath(fromId, toId) {
      const fromFile = pgResolveFileTargetFromNode(fromId);
      const toFile = pgResolveFileTargetFromNode(toId);
      if (!fromFile || !toFile) return;

      const seq = (pgState.pathSeq = (pgState.pathSeq || 0) + 1);
      pgState.pathFrom = fromFile;
      pgState.pathTo = toFile;
      pgState.lens = 'path';

      if ((pgState.viewLevel === 'symbols' || (pgState.viewLevel === 'folders' && pgState.mode === 'global' && !pgState.drillFolder)) && pgState.rawGraphData) {
        pgEnsureFileLevelForLens(fromFile);
      }

      if (fromFile === toFile) {
        pgState.pathLoading = false;
        pgState.pathResult = {
          ok: true,
          found: true,
          from: fromFile,
          to: toFile,
          hops: 0,
          path: [{ kind: 'file', file: fromFile, label: fromFile }],
          edges: [],
        };
        pgRefreshLensState();
        pgRenderToolbarAndStats();
        pgRenderInspector();
        pgStartLoop();
        return;
      }

      pgState.pathLoading = true;
      pgRenderToolbarAndStats();
      pgRenderInspector();

      try {
        const params = new URLSearchParams();
        params.set('from', fromFile);
        params.set('to', toFile);
        params.set('maxDepth', '6');
        params.set('direction', 'both');
        if (typeof pgAppendWorkspaceParam === 'function') pgAppendWorkspaceParam(params);
        const res = await panelFetch('/api/project-graph/path?' + params.toString());
        if (seq !== pgState.pathSeq) return;
        const data = res ? await res.json().catch(function () { return null; }) : null;
        if (seq !== pgState.pathSeq) return;
        if (!res || !res.ok || !data || data.ok === false) {
          pgState.pathResult = {
            ok: false,
            found: false,
            error: (data && data.error) || (res && !res.ok ? ('HTTP ' + res.status) : 'Path query error'),
          };
        } else {
          pgState.pathResult = data;
        }
      } catch (err) {
        if (seq !== pgState.pathSeq) return;
        pgState.pathResult = { ok: false, found: false, error: err && err.message ? err.message : 'Path query error' };
      } finally {
        if (seq === pgState.pathSeq) {
          pgState.pathLoading = false;
          pgRefreshLensState();
          pgRenderToolbarAndStats();
          pgRenderInspector();
          pgStartLoop();
        }
      }
    }

    function pgStartPathFromSelected() {
      const sel = pgResolveFileTargetFromNode(pgState.selectedNodeId);
      if (!sel) return;
      pgState.lens = 'path';
      if (pgState.pathFrom && pgState.pathFrom !== sel && !pgState.pathTo) {
        void pgQueryGraphPath(pgState.pathFrom, sel);
        return;
      }
      if (!pgState.pathFrom && pgState.pathTo && pgState.pathTo !== sel) {
        void pgQueryGraphPath(sel, pgState.pathTo);
        return;
      }
      pgState.pathSeq = (pgState.pathSeq || 0) + 1;
      pgState.pathLoading = false;
      pgState.pathFrom = sel;
      pgState.pathTo = '';
      pgState.pathResult = null;
      if ((pgState.viewLevel === 'symbols' || (pgState.viewLevel === 'folders' && pgState.mode === 'global' && !pgState.drillFolder)) && pgState.rawGraphData) {
        pgEnsureFileLevelForLens(sel);
      }
      pgRefreshLensState();
      pgRenderToolbarAndStats();
      pgRenderInspector();
      pgStartLoop();
      flashStatus(L('Старт пути A выбран — кликните по узлу B (или Shift+клик)', 'Path start A set — click target node B (or Shift+click)'));
    }

    function pgSwapPathEndpoints() {
      if (!pgState.pathFrom && !pgState.pathTo) return;
      const a = pgState.pathFrom;
      const b = pgState.pathTo;
      pgState.pathFrom = b;
      pgState.pathTo = a;
      if (pgState.pathFrom && pgState.pathTo) {
        void pgQueryGraphPath(pgState.pathFrom, pgState.pathTo);
      } else {
        pgState.pathSeq = (pgState.pathSeq || 0) + 1;
        pgState.pathLoading = false;
        pgState.pathResult = null;
        pgRefreshLensState();
        pgRenderInspector();
        pgStartLoop();
      }
    }

    function pgClearPath() {
      pgState.pathSeq = (pgState.pathSeq || 0) + 1;
      pgState.pathFrom = '';
      pgState.pathTo = '';
      pgState.pathResult = null;
      pgState.pathLoading = false;
      pgRefreshLensState();
      pgRenderInspector();
      pgStartLoop();
    }

    function pgToggleNodeInCart(nodeIdArg) {
      const rawId = nodeIdArg || pgState.selectedNodeId;
      if (!rawId) return;
      const node = pgState.nodeById.get(rawId);
      if (node && node.isFolder && Array.isArray(node.fileIds) && node.fileIds.length > 0) {
        const anyIn = node.fileIds.some(function (fid) { return pgState.contextCart.has(fid); });
        if (anyIn) {
          for (let i = 0; i < node.fileIds.length; i++) pgState.contextCart.delete(node.fileIds[i]);
          flashStatus(L('Папка убрана из пакета', 'Folder removed from cart'));
        } else {
          const cap = Math.min(node.fileIds.length, 20);
          let added = 0;
          for (let i = 0; i < cap; i++) {
            if (!pgState.contextCart.has(node.fileIds[i])) added += 1;
            pgState.contextCart.add(node.fileIds[i]);
          }
          flashStatus(L('Добавлено файлов из папки: ', 'Added files from folder: ') + added);
        }
      } else {
        const fileId = pgResolveFileTargetFromNode(rawId);
        if (!fileId) return;
        if (pgState.contextCart.has(fileId)) {
          pgState.contextCart.delete(fileId);
          flashStatus(L('Убрано из пакета (' + pgState.contextCart.size + ' ф.)', 'Removed from cart (' + pgState.contextCart.size + ' f.)'));
        } else {
          pgState.contextCart.add(fileId);
          flashStatus(L('В пакете: ' + pgState.contextCart.size + ' ф. (Ctrl+клик — добавить ещё)', 'In cart: ' + pgState.contextCart.size + ' f. (Ctrl+click to add more)'));
        }
      }
      pgRenderContextCart();
      pgRenderInspector();
      pgDrawGraph();
    }

    function pgRemoveFromCart(fileId) {
      const clean = String(fileId || '').trim();
      if (!clean || !pgState.contextCart || !pgState.contextCart.has(clean)) return;
      pgState.contextCart.delete(clean);
      pgRenderContextCart();
      pgRenderInspector();
      pgDrawGraph();
    }

    function pgAddBlastWaveToCart() {
      const waveMap = pgState.blastFileWaveMap;
      if (!(waveMap instanceof Map) || waveMap.size === 0) return;
      const ordered = [];
      for (let h = 0; h <= 3; h++) {
        const list = Array.isArray(pgState.blastByHop?.[h]) ? pgState.blastByHop[h] : [];
        for (let i = 0; i < list.length; i++) ordered.push(list[i]);
      }
      const cap = Math.min(25, ordered.length);
      let added = 0;
      for (let i = 0; i < cap; i++) {
        if (!pgState.contextCart.has(ordered[i])) added += 1;
        pgState.contextCart.add(ordered[i]);
      }
      pgRenderContextCart();
      pgRenderInspector();
      pgDrawGraph();
      flashStatus(L('Волна добавлена в пакет: ', 'Wave added to cart: ') + cap + L(' ф. (+', ' f. (+') + added + ')');
    }

    function pgAddPathToCart() {
      const seq = Array.isArray(pgState.pathFileSequence) ? pgState.pathFileSequence : [];
      if (seq.length === 0) return;
      let added = 0;
      for (let i = 0; i < seq.length; i++) {
        if (!pgState.contextCart.has(seq[i])) added += 1;
        pgState.contextCart.add(seq[i]);
      }
      pgRenderContextCart();
      pgRenderInspector();
      pgDrawGraph();
      flashStatus(L('Путь добавлен в пакет (+', 'Path added to cart (+') + added + ')');
    }

    function pgToggleCartAuditMenu(forceState) {
      if (typeof pgEnsureAiListeners === 'function') pgEnsureAiListeners();
      const menuEl = document.getElementById('pgCartAuditMenu');
      const btnEl = document.getElementById('pgCartAuditBtn');
      const size = pgState.contextCart ? pgState.contextCart.size : 0;
      const nextOpen = typeof forceState === 'boolean' ? forceState : !pgState.cartAuditMenuOpen;
      if (nextOpen && size === 0) return;
      pgState.cartAuditMenuOpen = nextOpen;
      if (menuEl) menuEl.hidden = !nextOpen;
      if (btnEl) btnEl.setAttribute('aria-expanded', nextOpen ? 'true' : 'false');
    }

    function pgClearContextCart() {
      pgState.contextCart.clear();
      pgToggleCartAuditMenu(false);
      pgRenderContextCart();
      pgRenderInspector();
      pgDrawGraph();
    }

    function pgInsertFilesIntoComposer(fileIds) {
      const cleanList = [];
      const seen = new Set();
      for (let i = 0; i < fileIds.length; i++) {
        const f = String(fileIds[i] || '').trim();
        if (f && !seen.has(f)) {
          seen.add(f);
          cleanList.push(f);
        }
      }
      if (cleanList.length === 0) return;
      const tokens = cleanList.map(function (f) { return '@file:' + f; });

      if (typeof pgDispatchToComposer === 'function') {
        pgDispatchToComposer({
          tokens: tokens,
          prompt: '',
          inlineOkLabel: L('Добавлено в Композер: ', 'Added to Composer: ') + tokens.length + ' @file',
          standaloneOkLabel: L('Отправлено в Умный Композер панели: ', 'Sent to panel Smart Composer: ') + tokens.length + ' @file ✓',
          standaloneFallbackLabel: L('Скопировано для вставки в чат: ', 'Copied to paste in chat: ') + tokens.length + ' @file',
        });
        return;
      }
    }

    function pgSendCartToComposer() {
      if (!pgState.contextCart || pgState.contextCart.size === 0) return;
      pgInsertFilesIntoComposer(Array.from(pgState.contextCart));
    }

    function pgRenderContextCart() {
      const box = document.getElementById('pgContextCart');
      const sumEl = document.getElementById('pgCartSummary');
      const chipsEl = document.getElementById('pgCartChips');
      if (!box) return;
      const size = pgState.contextCart ? pgState.contextCart.size : 0;
      if (size === 0) {
        pgToggleCartAuditMenu(false);
        box.style.display = 'none';
        if (chipsEl) chipsEl.innerHTML = '';
        return;
      }
      box.style.display = 'flex';
      let totalTok = 0;
      const items = [];
      pgState.contextCart.forEach(function (fid) {
        totalTok += pgGetNodeEstTokens(fid);
        items.push(fid);
      });
      if (sumEl) {
        sumEl.textContent = L('Пакет: ', 'Cart: ') + size + L(' ф. · ', ' f. · ') + pgFormatTokenEstimate(totalTok) + L(' ток.', ' tok.');
      }
      if (chipsEl) {
        const maxShown = 12;
        const shown = items.slice(0, maxShown);
        let html = shown.map(function (fid) {
          const slashIdx = fid.lastIndexOf('/');
          const base = slashIdx >= 0 ? fid.slice(slashIdx + 1) : fid;
          return '<span class="pg-cart-chip" title="' + escapeHtml(fid) + '">' +
            '<button type="button" class="pg-cart-chip-name" data-action="pgSelectNodeById" data-arg="' + escapeHtml(fid) + '">' + escapeHtml(base) + '</button>' +
            '<button type="button" class="pg-cart-chip-rm" data-action="pgRemoveFromCart" data-arg="' + escapeHtml(fid) + '" aria-label="' + escapeHtml(L('Убрать ' + base, 'Remove ' + base)) + '">×</button>' +
          '</span>';
        }).join('');
        if (items.length > maxShown) {
          html += '<span class="pg-cart-chip-more">+' + (items.length - maxShown) + '</span>';
        }
        chipsEl.innerHTML = html;
      }
    }

    function pgRenderLensToolbarBadges() {
      const lens = pgState.lens || 'arch';
      const archBtn = document.getElementById('pgLensArchBtn');
      const blastBtn = document.getElementById('pgLensBlastBtn');
      const cyclesBtn = document.getElementById('pgLensCyclesBtn');
      const hotspotsBtn = document.getElementById('pgLensHotspotsBtn');
      const pathBtn = document.getElementById('pgLensPathBtn');
      if (archBtn) archBtn.classList.toggle('active', lens === 'arch');
      if (blastBtn) blastBtn.classList.toggle('active', lens === 'blast');
      if (cyclesBtn) {
        cyclesBtn.classList.toggle('active', lens === 'cycles');
        const cCount = Array.isArray(pgState.cycles) ? pgState.cycles.length : 0;
        cyclesBtn.classList.toggle('has-alert', cCount > 0);
        cyclesBtn.textContent = cCount > 0 ? (L('Циклы', 'Cycles') + ' (' + cCount + ')') : L('Циклы', 'Cycles');
      }
      if (hotspotsBtn) hotspotsBtn.classList.toggle('active', lens === 'hotspots');
      if (pathBtn) pathBtn.classList.toggle('active', lens === 'path');
    }

    function pgRenderLegendExtra() {
      const el = document.getElementById('pgLegendExtra');
      if (!el) return;
      const lens = pgState.lens || 'arch';
      const parts = [];
      if (lens === 'blast') {
        parts.push('<span class="pg-dot-wave"></span><span>' + L('Волна 0→3 хопа', '0→3 hop wave') + '</span>');
      } else if (lens === 'cycles') {
        parts.push('<span class="pg-dot-cycle"></span><span>' + L('Цикл SCC', 'SCC cycle') + '</span>');
      } else if (lens === 'hotspots') {
        parts.push('<span class="pg-dot-hotspot"></span><span>' + L('Горячая точка Git', 'Git hotspot') + '</span>');
      } else if (lens === 'path') {
        parts.push('<span class="pg-dot-path"></span><span>' + L('Кратчайший путь', 'Shortest path') + '</span>');
      }
      if (pgState.semanticSearchEnabled && pgState.semanticScores && pgState.semanticScores.size > 0) {
        parts.push('<span class="pg-dot-semantic"></span><span>GPU (' + pgState.semanticScores.size + ')</span>');
      }
      if (parts.length > 0) {
        el.style.display = 'inline-flex';
        el.innerHTML = parts.join('');
      } else {
        el.style.display = 'none';
        el.innerHTML = '';
      }
    }

    function pgRenderLensInspectorSection() {
      const panel = document.getElementById('pgInspLensPanel');
      if (!panel) return;
      const lens = pgState.lens || 'arch';
      if (lens === 'arch') {
        panel.style.display = 'none';
        panel.innerHTML = '';
        return;
      }

      panel.style.display = 'flex';
      if (lens === 'blast') {
        const diffCnt = Array.isArray(pgState.gitDiffFiles) ? pgState.gitDiffFiles.length : 0;
        const waveFiles = pgState.blastFileWaveMap ? pgState.blastFileWaveMap.size : 0;
        const testsCnt = Array.isArray(pgState.blastAffectedTests) ? pgState.blastAffectedTests.length : 0;
        const tokStr = pgFormatTokenEstimate(pgState.blastEstTokens || 0);
        const diffBtnLabel = pgState.gitDiffLoading
          ? L('Git Diff…', 'Git Diff…')
          : (pgState.gitDiffAvailable ? ('Git Diff (' + diffCnt + ')') : L('Без Git', 'No Git'));

        let html =
          '<div class="pg-lens-head-row">' +
            '<span class="pg-lens-title">' + L('Волна Blast & Diff (1–3 хопа)', 'Blast & Diff Wave (1–3 hops)') + '</span>' +
            '<button type="button" class="pg-toggle-pill' + (pgState.blastUseGitDiff ? ' active' : '') + '" data-action="pgToggleGitDiffWave"' + (!pgState.gitDiffAvailable && pgState.gitDiffLoaded ? ' disabled' : '') + '>' + escapeHtml(diffBtnLabel) + '</button>' +
          '</div>' +
          '<div class="pg-lens-sub">' +
            L('Затронуто: ', 'Impacted: ') + '<strong>' + waveFiles + '</strong> ' + L('ф.', 'f.') +
            ' · <strong>' + testsCnt + '</strong> ' + L('тестов', 'tests') +
            ' · <strong>' + tokStr + '</strong> ' + L('ток.', 'tok.') +
          '</div>';

        if (waveFiles > 0) {
          html += '<button type="button" class="win-btn pg-btn-full" data-action="pgAddBlastWaveToCart">＋ ' + L('Всю волну в пакет', 'Add wave to cart') + ' (' + Math.min(25, waveFiles) + ')</button>';
        } else {
          html += '<div class="pg-lens-sub">' + L('Выберите узел на карте или нажмите Git Diff для расчёта волны.', 'Select a node or toggle Git Diff to compute impact wave.') + '</div>';
        }
        panel.innerHTML = html;
        return;
      }

      if (lens === 'cycles') {
        const cycles = Array.isArray(pgState.cycles) ? pgState.cycles : [];
        const orphans = Array.from(pgState.orphanSet || []);
        let html =
          '<div class="pg-lens-head-row">' +
            '<span class="pg-lens-title">⟳ ' + L('Циклы импортов (Tarjan SCC)', 'Import Cycles (Tarjan SCC)') + '</span>' +
            '<span class="pg-badge-pill' + (cycles.length > 0 ? ' is-cycle' : '') + '">' + cycles.length + '</span>' +
          '</div>';

        if (cycles.length === 0) {
          html += '<div class="pg-lens-sub">' + L('Циклических зависимостей в видимых модулях не найдено ✓', 'No circular imports detected among shown modules ✓') + '</div>';
        } else {
          html += cycles.map(function (chain, idx) {
            const isAct = pgState.activeCycleIdx === idx;
            const uniq = pgGetUniqueCycleFiles(chain);
            const shortNames = chain.map(function (f) {
              const slash = f.lastIndexOf('/');
              return slash >= 0 ? f.slice(slash + 1) : f;
            });
            let cardHtml =
              '<div class="pg-cycle-item' + (isAct ? ' active' : '') + '">' +
                '<button type="button" class="pg-cycle-card' + (isAct ? ' active' : '') + '" data-action="pgSelectCycleIdx" data-arg="' + idx + '" aria-expanded="' + (isAct ? 'true' : 'false') + '">' +
                  '<div class="pg-cycle-card-head"><span>' + L('Цикл #', 'Cycle #') + (idx + 1) + '</span><span>' + Math.max(1, uniq.length) + ' ' + L('ф.', 'f.') + (isAct ? ' ▾' : '') + '</span></div>' +
                  '<div class="pg-cycle-chain">' + escapeHtml(shortNames.join(' → ')) + '</div>' +
                '</button>';

            if (isAct && uniq.length > 0) {
              const isoActive = Boolean(pgState.cycleIsolateActive);
              const firstShort = shortNames[0] || uniq[0];
              cardHtml +=
                '<div class="pg-cycle-drawer">' +
                  '<div class="pg-cycle-drawer-bar">' +
                    '<button type="button" class="pg-toggle-pill pg-cycle-iso-btn' + (isoActive ? ' active' : '') + '" data-action="pgToggleCycleIsolate" title="' + escapeHtml(L('Переключить между чистым кольцом цикла и контекстом всей карты', 'Toggle between isolated cycle ring and full map context')) + '">' +
                      (isoActive ? L('⊞ Показать всю карту', '⊞ Show full map') : L('◎ Изолировать кольцом', '◎ Isolate as ring')) +
                    '</button>' +
                    '<span class="pg-cycle-hint" title="' + escapeHtml(L('Двойной клик по узлу цикла на карте сразу открывает его AST-функции', 'Double-click any cycle node on the map to open its AST functions')) + '">' + L('2× клик → ƒ', '2× click → ƒ') + '</span>' +
                  '</div>' +
                  '<div class="pg-cycle-steps">' +
                    uniq.map(function (fid, stepIdx) {
                      const slash = fid.lastIndexOf('/');
                      const shortLbl = slash >= 0 ? fid.slice(slash + 1) : fid;
                      const isNodeSel = pgState.selectedNodeId === fid;
                      return '<div class="pg-cycle-step-row' + (isNodeSel ? ' active' : '') + '">' +
                        '<button type="button" class="pg-cycle-step-focus" data-action="pgFocusCycleNode" data-arg="' + escapeHtml(fid) + '" title="' + escapeHtml(fid) + '">' +
                          '<span class="pg-cycle-step-num">' + (stepIdx + 1) + '</span>' +
                          '<span class="pg-cycle-step-name">' + escapeHtml(shortLbl) + '</span>' +
                        '</button>' +
                        '<button type="button" class="pg-cycle-step-sym" data-action="pgOpenCycleFileSymbols" data-arg="' + escapeHtml(fid) + '" title="' + escapeHtml(L('Открыть функции (AST-символы) файла ' + shortLbl + ' для поиска причины цикла', 'Inspect AST functions/symbols of ' + shortLbl + ' to trace cycle cause')) + '">ƒ</button>' +
                      '</div>';
                    }).join('') +
                    '<div class="pg-cycle-step-close">↳ ' + L('замыкается на #1 ', 'loops back to #1 ') + escapeHtml(firstShort) + '</div>' +
                  '</div>' +
                  '<div class="pg-cycle-actions">' +
                    '<button type="button" class="win-btn pg-cycle-act-btn" data-action="pgAddCycleToCart" data-arg="' + idx + '" title="' + escapeHtml(L('Добавить все файлы цикла в пакет контекста', 'Add all files of this cycle to context cart')) + '">＋ ' + L('Пакет', 'Cart') + '</button>' +
                    '<button type="button" class="win-btn active pg-cycle-act-btn" data-action="pgDiagnoseActiveCycle" data-arg="chat" title="' + escapeHtml(L('Отправить цепочку и файлы цикла в чат для выявления проблемных функций и разрыва петли', 'Send cycle chain & files to chat to locate offending functions and break the loop')) + '">' + L('ИИ-разбор', 'AI Audit') + '</button>' +
                    '<button type="button" class="win-btn pg-cycle-act-btn" data-action="pgDiagnoseActiveCycle" data-arg="composer" title="' + escapeHtml(L('Подставить файлы и промпт разбора цикла в Умный Композер', 'Insert cycle files and analysis prompt into Smart Composer')) + '">' + L('Композер', 'Composer') + '</button>' +
                  '</div>' +
                '</div>';
            }

            cardHtml += '</div>';
            return cardHtml;
          }).join('');
        }

        if (orphans.length > 0) {
          html += '<div class="pg-hop-group-hdr"><span>○ ' + L('Изолированные файлы (сироты)', 'Isolated files (orphans)') + '</span><span>' + orphans.length + '</span></div>';
          html += orphans.slice(0, 12).map(function (oid) {
            return '<button type="button" class="pg-dep-row" data-action="pgSelectNodeById" data-arg="' + escapeHtml(oid) + '">' +
              '<span class="pg-dep-name">' + escapeHtml(oid) + '</span>' +
              '<span class="pg-dep-kind">' + L('сирота', 'orphan') + '</span>' +
            '</button>';
          }).join('');
        }
        panel.innerHTML = html;
        return;
      }

      if (lens === 'hotspots') {
        const list = Array.isArray(pgState.hotspotRankList) ? pgState.hotspotRankList : [];
        const days = pgState.churnDays === 30 ? 30 : 90;
        let html =
          '<div class="pg-lens-head-row">' +
            '<span class="pg-lens-title">' + L('Горячие точки Git (Hotspots)', 'Git Hotspots (Churn × Coupling)') + '</span>' +
            '<div class="pg-days-switch">' +
              '<button type="button" class="pg-toggle-pill' + (days === 30 ? ' active' : '') + '" data-action="pgChangeChurnDays" data-arg="30">' + L('30д', '30d') + '</button>' +
              '<button type="button" class="pg-toggle-pill' + (days === 90 ? ' active' : '') + '" data-action="pgChangeChurnDays" data-arg="90">' + L('90д', '90d') + '</button>' +
            '</div>' +
          '</div>';

        if (pgState.churnLoading) {
          html += '<div class="pg-lens-sub">' + L('Считаем историю правок Git…', 'Analyzing Git commit churn…') + '</div>';
        } else if (pgState.churnError) {
          html += '<div class="pg-lens-sub">' + L('Ошибка загрузки истории Git: ', 'Failed to load Git history: ') + escapeHtml(pgState.churnError) + '</div>';
        } else if (!pgState.churnAvailable && !pgState.churnLoading) {
          html += '<div class="pg-lens-sub">' + L('История Git недоступна для этой папки.', 'Git history unavailable in this folder.') + '</div>';
        } else if (list.length === 0) {
          html += '<div class="pg-lens-sub">' + L('За выбранный период нет коммитов по файлам карты.', 'No file commits found in selected window.') + '</div>';
        } else {
          html += list.slice(0, 12).map(function (item) {
            const pct = Math.max(8, Math.round(item.score * 100));
            return '<button type="button" class="pg-hotspot-card" data-action="pgSelectNodeById" data-arg="' + escapeHtml(item.id) + '" title="' + escapeHtml(item.id) + '">' +
              '<div class="pg-hotspot-card-head">' +
                '<span class="pg-dep-name">' + escapeHtml(item.displayLabel || item.label) + '</span>' +
                '<span class="pg-dep-kind">' + item.commits + L(' пр. · ←', 'c · ←') + item.inDeg + '</span>' +
              '</div>' +
              '<div class="pg-hotspot-bar"><div class="pg-hotspot-bar-fill" style="width:' + pct + '%;"></div></div>' +
            '</button>';
          }).join('');
          html += '<button type="button" class="win-btn pg-btn-full" data-action="pgAddTopHotspotsToCart">＋ ' + L('Топ-5 горячих в пакет', 'Top-5 hotspots to cart') + '</button>';
        }
        panel.innerHTML = html;
        return;
      }

      if (lens === 'path') {
        const fromStr = pgState.pathFrom || L('не выбран (кликните узел)', 'not set (click a node)');
        const toStr = pgState.pathTo || L('Shift+клик по цели B', 'Shift+click target B');
        const res = pgState.pathResult;
        let html =
          '<div class="pg-lens-head-row">' +
            '<span class="pg-lens-title">⇄ ' + L('Поиск пути A → B', 'Path Finder A → B') + '</span>' +
            '<div class="pg-zoom-group">' +
              '<button type="button" class="pg-mini-btn" data-action="pgSwapPathEndpoints" title="' + L('Поменять A и B местами', 'Swap A and B') + '">⇄</button>' +
              '<button type="button" class="pg-mini-btn" data-action="pgClearPath" title="' + L('Сбросить путь', 'Clear path') + '">×</button>' +
            '</div>' +
          '</div>' +
          '<div class="pg-path-bar">' +
            '<div class="pg-path-endpoint"><span class="pg-path-tag">A</span><span class="pg-path-name" title="' + escapeHtml(fromStr) + '">' + escapeHtml(fromStr) + '</span></div>' +
            '<div class="pg-path-endpoint"><span class="pg-path-tag">B</span><span class="pg-path-name" title="' + escapeHtml(toStr) + '">' + escapeHtml(toStr) + '</span></div>' +
          '</div>';

        if (pgState.pathLoading) {
          html += '<div class="pg-lens-sub">' + L('Ищем кратчайший путь в графе RAM…', 'Searching shortest path in RAM graph…') + '</div>';
        } else if (pgState.pathFrom && pgState.pathTo && res) {
          if (res.ok === false || res.error) {
            html += '<div class="pg-lens-sub">' + L('Ошибка поиска пути: ', 'Path query failed: ') + escapeHtml(res.error || L('запрос не выполнен', 'request failed')) + '</div>';
          } else if (res.found && Array.isArray(res.path) && res.path.length > 0) {
            html += '<div class="pg-lens-sub">' + L('Найдено за ', 'Found in ') + '<strong>' + Number(res.hops || Math.max(0, res.path.length - 1)) + '</strong> ' + L('шаг(а/ов)', 'hop(s)') + '</div>';
            for (let i = 0; i < res.path.length; i++) {
              const step = res.path[i];
              const targetFile = step.file || '';
              const labelTxt = step.kind === 'symbol' && step.file
                ? (step.label + ' (' + step.file + ':' + (step.line || 1) + ')')
                : (step.file || step.label || '');
              const edgeRel = i > 0 && Array.isArray(res.edges) && res.edges[i - 1] ? res.edges[i - 1].relation : (i === 0 ? 'START' : 'STEP');
              html += '<button type="button" class="pg-path-step" data-action="pgSelectNodeById" data-arg="' + escapeHtml(targetFile) + '">' +
                '<span class="pg-dep-name">' + escapeHtml(labelTxt) + '</span>' +
                '<span class="pg-dep-kind">' + escapeHtml(edgeRel) + '</span>' +
              '</button>';
            }
            if (Array.isArray(pgState.pathFileSequence) && pgState.pathFileSequence.length > 0) {
              html += '<button type="button" class="win-btn pg-btn-full" data-action="pgAddPathToCart">＋ ' + L('Весь путь в пакет', 'Add path to cart') + ' (' + pgState.pathFileSequence.length + ')</button>';
            }
          } else {
            html += '<div class="pg-lens-sub">' + L('Связь между A и B в пределах 6 шагов не найдена.', 'No path found between A and B within 6 hops.') + '</div>';
          }
        } else {
          html += '<div class="pg-lens-sub">' + L('Совет: Shift+клик по любому узлу сразу строит путь от текущего узла.', 'Tip: Shift+click any node to immediately trace path from current node.') + '</div>';
        }
        panel.innerHTML = html;
      }
    }

    function pgRenderBlastWaveList(listEl) {
      if (!listEl) return false;
      if (pgState.lens !== 'blast') return false;
      const byHop = pgState.blastByHop || {};
      const total = pgState.blastFileWaveMap ? pgState.blastFileWaveMap.size : 0;
      if (total === 0) return false;

      let html = '';
      for (let h = 0; h <= 3; h++) {
        const files = Array.isArray(byHop[h]) ? byHop[h] : [];
        if (files.length === 0) continue;
        const hopTitle = h === 0 ? L('Источник изменений', 'Change source') : (L('Зависимые ', 'Dependents ') + 'Hop ' + h);
        html += '<div class="pg-hop-group-hdr">' +
          '<span class="pg-hop-badge hop-' + h + '">Hop ' + h + '</span>' +
          '<span>' + escapeHtml(hopTitle) + ' (' + files.length + ')</span>' +
        '</div>';
        html += files.slice(0, 25).map(function (fid) {
          const inCart = pgState.contextCart && pgState.contextCart.has(fid);
          const tok = pgFormatTokenEstimate(pgGetNodeEstTokens(fid));
          return '<button type="button" class="pg-dep-row" data-action="pgSelectNodeById" data-arg="' + escapeHtml(fid) + '" title="' + escapeHtml(fid) + '">' +
            '<span class="pg-dep-name">' + escapeHtml(fid) + (inCart ? ' ✓' : '') + '</span>' +
            '<span class="pg-dep-kind">' + escapeHtml(tok) + '</span>' +
          '</button>';
        }).join('');
      }
      if (Array.isArray(pgState.blastAffectedTests) && pgState.blastAffectedTests.length > 0) {
        html += '<div class="pg-hop-group-hdr"><span>' + L('Затронутые тесты', 'Affected tests') + '</span><span>' + pgState.blastAffectedTests.length + '</span></div>';
        html += pgState.blastAffectedTests.slice(0, 15).map(function (tid) {
          return '<button type="button" class="pg-dep-row" data-action="pgSelectNodeById" data-arg="' + escapeHtml(tid) + '" title="' + escapeHtml(tid) + '">' +
            '<span class="pg-dep-name">' + escapeHtml(tid) + '</span>' +
            '<span class="pg-dep-kind">' + L('тест', 'test') + '</span>' +
          '</button>';
        }).join('');
      }
      listEl.innerHTML = html;
      return true;
    }
