    // =========================================================================
    // 07g. PROJECT GRAPH INTERACTIONS (EVENTS, HIT-TEST, INSPECTOR, UNDO, MENUS)
    // =========================================================================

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
