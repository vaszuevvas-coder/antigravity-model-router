    // =========================================================================
    // 02c. TELEMETRY — MEMORY, CPU/HW TOGGLES, CHECKPOINTS, KNOWLEDGE & DOCTOR
    // =========================================================================

    function renderShadowWorktrees(worktrees) {
      if (Array.isArray(worktrees)) _latestWorktreesList = worktrees;
      const bar = document.getElementById('shadowWorktreeBar');
      const createBtn = bar ? bar.querySelector('[data-action="worktreeAction"][data-mode="create"]') : null;
      const box = document.getElementById('shadowWorktreeList');
      const wtEnabled = !currentState || currentState.shadowWorktreeEnabled !== false;
      if (bar) bar.style.opacity = wtEnabled ? '1' : '0.55';
      if (createBtn) {
        createBtn.disabled = !wtEnabled;
        createBtn.title = wtEnabled
          ? L('Создать изолированную копию репозитория git worktree', 'Create an isolated git worktree sandbox')
          : L('Включите «Изолированная Git-песочница» в экспертных параметрах', 'Enable "Isolated Git Sandbox" in Expert Settings');
      }
      if (!box) return;
      if (!wtEnabled) {
        box.innerHTML = '<span>' + L('Git-песочница отключена в экспертных параметрах', 'Git sandbox is disabled in Expert Settings') + '</span>';
        return;
      }
      if (!_latestWorktreesList || _latestWorktreesList.length === 0) {
        box.innerHTML = '<span>' + L('Изолированных песочниц не создано', 'No isolated sandboxes created') + '</span>';
        return;
      }
      let html = '';
      for (let i = 0; i < _latestWorktreesList.length; i++) {
        const wt = _latestWorktreesList[i];
        const wtId = wt.id || '';
        html +=
          '<div class="checkpoint-item" style="margin-top: 3px;">' +
            '<div class="checkpoint-info">' +
              '<div class="checkpoint-file" title="' + escapeHtml(wt.worktreePath || '') + '">' + escapeHtml(wt.label || wtId) + '</div>' +
              '<div class="checkpoint-meta">' + escapeHtml(wtId) + ' · ' + escapeHtml((wt.baseHead || '').slice(0, 7)) + '</div>' +
            '</div>' +
            '<div style="display: flex; gap: 3px; flex-shrink: 0;">' +
              '<button type="button" class="win-btn" style="padding: 1px 5px; font-size: 10px;" data-action="worktreeAction" data-mode="promote" data-id="' + escapeHtml(wtId) + '" title="' + L('Перенести проверенные правки в проект (с бэкапом)', 'Promote verified edits to workspace (with backup)') + '">' + L('✓ Применить', '✓ Apply') + '</button>' +
              '<button type="button" class="win-btn" style="padding: 1px 5px; font-size: 10px;" data-action="worktreeAction" data-mode="discard" data-id="' + escapeHtml(wtId) + '" title="' + L('Удалить изолированную песочницу без изменений в проекте', 'Discard isolated sandbox without changing workspace') + '">✕</button>' +
            '</div>' +
          '</div>';
      }
      box.innerHTML = html;
    }

    function renderCheckpoints(checkpoints, turnCheckpoints, worktrees) {
      if (Array.isArray(checkpoints)) _latestCheckpointsList = checkpoints;
      if (Array.isArray(turnCheckpoints)) _latestTurnCheckpointsList = turnCheckpoints;
      if (Array.isArray(worktrees)) renderShadowWorktrees(worktrees);
      syncWorkspaceSwitcherBadge();

      const snapsCountEl = document.getElementById('bugsTabCountSnaps');
      if (snapsCountEl) {
        const snapTotal = _checkpointsViewMode === 'turns' && _latestTurnCheckpointsList.length > 0
          ? _latestTurnCheckpointsList.length
          : _latestCheckpointsList.length;
        snapsCountEl.textContent = snapTotal > 0 ? String(snapTotal) : '';
      }

      document.querySelectorAll('#checkpointsViewGroup button').forEach((btn) => {
        btn.classList.toggle('active', btn.getAttribute('data-view') === _checkpointsViewMode);
      });

      const container = document.getElementById('checkpointsContainer');
      if (!container) return;

      const showProjTag = _selectedWorkspaceMode === '__all__';
      const localeTag = isRu() ? 'ru-RU' : 'en-US';

      if (_checkpointsViewMode === 'turns' && _latestTurnCheckpointsList.length > 0) {
        let html = '';
        for (let i = 0; i < _latestTurnCheckpointsList.length; i++) {
          const t = _latestTurnCheckpointsList[i];
          const tId = t.turnId || ('turn_' + i);
          const tWs = t.workspaceRoot || '';
          const tProj = t.projectName || getWorkspaceBasename(tWs);
          const title = pickText(t, 'turnLabel', 'turnLabelEn', '') || (Array.isArray(t.files) && t.files[0]) || L('Правки хода', 'Turn edits');
          const time = t.timestamp ? new Date(t.timestamp).toLocaleTimeString(localeTag) : L('недавно', 'recently');
          const filesHint = (Array.isArray(t.files) ? t.files.slice(0, 3).join(', ') : '') + (t.filesCount > 3 ? (' +' + (t.filesCount - 3)) : '');
          const diffExtra = (_activeTurnDiffPreview && _activeTurnDiffPreview.turnId === tId)
            ? (' · +' + (_activeTurnDiffPreview.totalAdded || 0) + '/-' + (_activeTurnDiffPreview.totalRemoved || 0) + L(' стр.', ' lines'))
            : '';
          const projBadge = (showProjTag && tProj)
            ? ('<button type="button" class="cp-project-badge" data-action="selectPanelWorkspaceChip" data-ws="' + escapeHtml(tWs) + '" title="' + L('Переключиться на проект ', 'Switch to project ') + escapeHtml(tWs || tProj) + '">' + escapeHtml(tProj) + '</button>')
            : '';
          const btnHtml = t.allRestored
            ? '<span style="font-size: 10px; color: var(--accent-cyan); flex-shrink: 0;">' + L('✓ Восст. хода', '✓ Turn restored') + '</span>'
            : '<div style="display: flex; gap: 3px; flex-shrink: 0;">' +
                '<button type="button" class="win-btn" style="padding: 1px 5px; font-size: 10px;" data-action="showTurnDiff" data-id="' + escapeHtml(tId) + '" data-ws="' + escapeHtml(tWs) + '" title="' + L('Показать статистику изменений за ход', 'Show diff summary for this turn') + '">Diff</button>' +
                '<button type="button" class="win-btn" style="padding: 1px 6px; font-size: 10px;" data-action="rollbackTurnById" data-id="' + escapeHtml(tId) + '" data-ws="' + escapeHtml(tWs) + '">' + L('↶ Ход', '↶ Turn') + '</button>' +
              '</div>';
          html +=
            '<div class="checkpoint-item">' +
              '<div class="checkpoint-info">' +
                '<div class="checkpoint-file" title="' + escapeHtml(filesHint) + '">' + escapeHtml(title) + '</div>' +
                '<div class="checkpoint-meta">' + projBadge + escapeHtml(time) + ' · ' + escapeHtml(String(t.filesCount || 0)) + L(' ф. (', ' f. (') + escapeHtml(filesHint || '—') + ')' + escapeHtml(diffExtra) + '</div>' +
              '</div>' +
              btnHtml +
            '</div>';
        }
        container.innerHTML = html;
        return;
      }

      const list = _latestCheckpointsList;
      if (!list || !list.length) {
        container.innerHTML = '<div style="color: var(--text-sub); font-size: 11px; padding: 4px;">' + L('Снимки файлов для выбранного проекта не найдены', 'No file snapshots found for the selected project') + '</div>';
        return;
      }
      let html = '';
      for (let i = 0; i < list.length; i++) {
        const cp = list[i];
        const cpId = cp.id || cp.checkpointId || ('cp_' + i);
        const cpWs = cp.workspaceRoot || '';
        const cpProj = cp.projectName || getWorkspaceBasename(cpWs);
        const file = cp.fileName || cp.file || cp.filePath || L('Файл', 'File');
        const fullPath = cp.filePath || file;
        const time = cp.time || (cp.timestamp ? new Date(cp.timestamp).toLocaleTimeString(localeTag) : L('недавно', 'recently'));
        const isRestored = !!cp.restored;
        const rawStatus = cp.status === 'сохранён' ? L('сохранён', 'saved') : cp.status;
        const status = isRestored ? L('откачен ✓', 'rolled back ✓') : (rawStatus || L('сохранён', 'saved'));
        const projBadge = (showProjTag && cpProj)
          ? ('<button type="button" class="cp-project-badge" data-action="selectPanelWorkspaceChip" data-ws="' + escapeHtml(cpWs) + '" title="' + L('Переключиться на проект ', 'Switch to project ') + escapeHtml(cpWs || cpProj) + '">' + escapeHtml(cpProj) + '</button>')
          : '';
        const btnHtml = isRestored
          ? '<span style="font-size: 10px; color: var(--accent-cyan); flex-shrink: 0;">' + L('✓ Восст.', '✓ Restored') + '</span>'
          : '<button type="button" class="win-btn" style="padding: 1px 6px; font-size: 10px; flex-shrink: 0;" data-action="rollbackSpecific" data-id="' + escapeHtml(cpId) + '" data-ws="' + escapeHtml(cpWs) + '">' + L('Откат', 'Rollback') + '</button>';
        html +=
          '<div class="checkpoint-item">' +
            '<div class="checkpoint-info">' +
              '<div class="checkpoint-file" title="' + escapeHtml(fullPath) + '">' + escapeHtml(file) + '</div>' +
              '<div class="checkpoint-meta">' + projBadge + escapeHtml(time) + ' · ' + escapeHtml(status) + '</div>' +
            '</div>' +
            btnHtml +
          '</div>';
      }
      container.innerHTML = html;
    }

    function applySkillsFilterDom() {
      const container = document.getElementById('skillsContainer');
      if (!container) return;
      const items = container.querySelectorAll('.skill-item');
      let visibleCount = 0;
      for (let i = 0; i < items.length; i++) {
        const item = items[i];
        const hay = item.getAttribute('data-search') || '';
        const matches = !currentSkillQuery || hay.indexOf(currentSkillQuery) !== -1;
        item.hidden = !matches;
        if (matches) visibleCount++;
      }
      const emptyEl = document.getElementById('skillsFilterEmptyMsg');
      if (emptyEl) {
        if (visibleCount === 0 && currentSkillQuery) {
          emptyEl.textContent = L('Ничего не найдено по запросу «', 'No matches found for "') + currentSkillQuery + L('»', '"');
          emptyEl.hidden = false;
        } else {
          emptyEl.hidden = true;
        }
      }
    }

    function renderSkills(skills, skillModes) {
      discoveredSkills = skills || discoveredSkills || [];
      const modes = skillModes || currentState.skillModes || {};
      const container = document.getElementById('skillsContainer');
      if (!container) return;

      let offCount = 0;
      const sigParts = [getUiLanguage()];
      for (let i = 0; i < discoveredSkills.length; i++) {
        const sk = discoveredSkills[i];
        if (modes[sk.id] === 'off') offCount++;
        const humanTitle = pickText(sk, 'title', 'titleEn', sk.id);
        const humanHint = pickText(sk, 'hint', 'hintEn', '');
        sigParts.push(String(sk.id || '') + '\x1f' + String(humanTitle) + '\x1f' + String(humanHint));
      }

      const summaryLabel = document.getElementById('skillsSummaryLabel');
      if (summaryLabel) {
        summaryLabel.textContent = offCount > 0
          ? (L('Авто: ', 'Auto: ') + (discoveredSkills.length - offCount) + L(', Выкл: ', ', Off: ') + offCount)
          : (L('Все ', 'All ') + discoveredSkills.length + L(' в умном Авто-режиме', ' in Smart Auto mode'));
      }
      const topSkillsCnt = document.getElementById('settingsTopCountSkills');
      if (topSkillsCnt) {
        topSkillsCnt.textContent = discoveredSkills.length > 0 ? String(discoveredSkills.length) : '';
      }

      if (!discoveredSkills.length) {
        _lastSkillsDomSig = '';
        container.innerHTML = '<div style="color: var(--text-sub); font-size: 11px; padding: 4px;">' + L('Все возможности управляются ИИ-автопилотом', 'All capabilities are managed by AI Autopilot') + '</div>';
        return;
      }

      const structSig = sigParts.join('\x1e');
      if (structSig === _lastSkillsDomSig && container.querySelector('.skill-item')) {
        const items = container.querySelectorAll('.skill-item');
        for (let i = 0; i < items.length; i++) {
          const item = items[i];
          const skId = item.getAttribute('data-skill-id') || '';
          const mode = modes[skId] === 'off' ? 'off' : 'auto';
          const btns = item.querySelectorAll('.skill-btn');
          for (let b = 0; b < btns.length; b++) {
            const btnMode = btns[b].getAttribute('data-mode');
            btns[b].classList.toggle('active-auto', btnMode === 'auto' && mode === 'auto');
            btns[b].classList.toggle('active-off', btnMode === 'off' && mode === 'off');
          }
        }
        applySkillsFilterDom();
        return;
      }

      let rowsHtml = '';
      for (let i = 0; i < discoveredSkills.length; i++) {
        const sk = discoveredSkills[i];
        const mode = modes[sk.id] === 'off' ? 'off' : 'auto';
        const humanTitle = pickText(sk, 'title', 'titleEn', sk.id);
        const humanHint = pickText(sk, 'hint', 'hintEn', '');
        const searchHay = (String(humanTitle) + ' ' + String(sk.title || '') + ' ' + String(sk.titleEn || '') + ' ' + String(sk.id || '') + ' ' + String(humanHint)).toLowerCase();

        rowsHtml +=
          '<div class="skill-item" data-skill-id="' + escapeHtml(sk.id) + '" data-search="' + escapeHtml(searchHay) + '">' +
            '<div class="skill-info" title="' + escapeHtml(humanHint) + '">' +
              '<div class="skill-title">' +
                '<span>' + escapeHtml(humanTitle) + '</span>' +
                '<span class="skill-id-tag">' + escapeHtml(sk.id) + '</span>' +
              '</div>' +
              '<div class="skill-hint">' + escapeHtml(humanHint) + '</div>' +
            '</div>' +
            '<div class="skill-mode-group">' +
              '<button type="button" class="skill-btn' + (mode === 'auto' ? ' active-auto' : '') + '" data-action="setSkillMode" data-skill="' + escapeHtml(sk.id) + '" data-mode="auto" title="' + L('ИИ сам включает этот навык только тогда, когда вы просите подходящую задачу', 'AI activates this skill automatically only when your task matches') + '">' + L('Авто', 'Auto') + '</button>' +
              '<button type="button" class="skill-btn' + (mode === 'off' ? ' active-off' : '') + '" data-action="setSkillMode" data-skill="' + escapeHtml(sk.id) + '" data-mode="off" title="' + L('Временно запретить использование этого навыка', 'Temporarily disable this skill') + '">' + L('Выкл', 'Off') + '</button>' +
            '</div>' +
          '</div>';
      }
      rowsHtml += '<div id="skillsFilterEmptyMsg" style="color: var(--text-sub); font-size: 11px; padding: 6px;" hidden></div>';
      container.innerHTML = rowsHtml;
      _lastSkillsDomSig = structSig;
      applySkillsFilterDom();
    }

    function renderCircuitBreaker(cb) {
      const dot = document.getElementById('circuitDot');
      const badge = document.getElementById('circuitBadgeText');
      const reasonEl = document.getElementById('circuitReason');
      if (!dot || !badge || !reasonEl) return;

      const st = (cb && cb.status) ? String(cb.status).toUpperCase() : 'CLOSED';
      const count = Number(cb && cb.repeatCount !== undefined ? cb.repeatCount : 0);
      const reason = pickText(cb, 'reason', 'reasonEn', '');

      if (st === 'TRIPPED') {
        dot.className = 'circuit-dot tripped';
        badge.textContent = L('БЛОКИРОВКА ЦИКЛА (', 'LOOP TRIPPED (') + (count || 3) + '/3)';
        badge.style.color = 'var(--status-err)';
        reasonEl.hidden = false;
        reasonEl.textContent = reason || L('Автомат сработал: обнаружено 3-кратное зацикливание правок!', 'Circuit tripped: 3 consecutive edit loops detected!');
      } else if (st === 'WARNING') {
        dot.className = 'circuit-dot warning';
        badge.textContent = L('ВНИМАНИЕ (', 'WARNING (') + count + '/3)';
        badge.style.color = 'var(--status-warn)';
        reasonEl.hidden = false;
        reasonEl.textContent = reason || L('Повторяющиеся ошибки в шагах: риск срабатывания стоп-крана.', 'Repeated step errors: risk of tripping circuit breaker.');
      } else {
        dot.className = 'circuit-dot closed';
        badge.textContent = L('НОРМА (', 'OK (') + count + '/3)';
        badge.style.color = 'var(--status-ok)';
        reasonEl.hidden = true;
        reasonEl.textContent = reason || L('Автомат замкнут. Защита от зацикливания правок активна.', 'Circuit closed. Edit-loop protection is active.');
      }
    }

    function syncGlobalCompactionIndicators(comp) {
      if (comp && typeof comp === 'object') {
        _lastCompactionSnapshot = comp;
      }
      const epoch = Number(comp && comp.epoch !== undefined ? comp.epoch : 0);
      const fill = Math.max(0, Math.min(100, Math.round(comp && comp.fillPercent !== undefined ? comp.fillPercent : 0)));
      const fallbackThresh = (currentState && Number(currentState.compactionTokenThreshold)) || 120000;
      const effectiveThresh = (comp && Number(comp.thresholdTokens) > 0) ? Number(comp.thresholdTokens) : fallbackThresh;
      const threshK = formatK(effectiveThresh);
      const totalTok = Number(comp && comp.lastPromptTokens ? comp.lastPromptTokens : 0);
      const totalSuffix = epoch > 0 && totalTok > 0 ? (L(' (всего ', ' (total ') + formatK(totalTok) + ')') : '';
      const isAutoScaled = effectiveThresh !== fallbackThresh;

      const topEpochPill = document.getElementById('topEpochAlertPill');
      const wsCapsule = document.getElementById('wsSwitcherCapsule');
      if (topEpochPill) {
        if (fill >= 70) {
          topEpochPill.style.display = 'inline-flex';
          topEpochPill.className = 'ws-epoch-seg ' + (fill >= 90 ? 'is-crit' : 'is-warn');
          topEpochPill.textContent = L('Эпоха ', 'Epoch ') + fill + '%';
          topEpochPill.style.setProperty('--epoch-fill', fill + '%');
          const epochTip = L(
            'Контекст эпохи #' + epoch + ': ' + fill + '% от ' + threshK + totalSuffix + ' — нажмите, чтобы открыть настройки порога сжатия',
            'Epoch #' + epoch + ' context: ' + fill + '% of ' + threshK + totalSuffix + ' — click to open compaction settings'
          );
          if (typeof setTooltipTitle === 'function') setTooltipTitle(topEpochPill, epochTip);
          else topEpochPill.title = epochTip;
          topEpochPill.setAttribute('aria-label', epochTip);
        } else {
          topEpochPill.style.display = 'none';
        }
      }
      if (wsCapsule) {
        wsCapsule.classList.toggle('has-epoch', fill >= 70);
      }
      const liveWrapForEpoch = document.getElementById('agLiveProgressWrap');
      if (liveWrapForEpoch) {
        liveWrapForEpoch.classList.toggle('has-epoch-alert', fill >= 70);
      }
      if (typeof refreshHeaderTickerEpochBadge === 'function') {
        refreshHeaderTickerEpochBadge();
      }
      if (_lastTelemetrySnapshot && _lastTelemetrySnapshot.activeChat && _lastTelemetrySnapshot.activeChat.steps > 0) {
        const summaryEl = document.getElementById('allChatsSummaryLabel');
        if (summaryEl) {
          const ac = _lastTelemetrySnapshot.activeChat;
          const acSaved = Number(ac.ramSavedTokens || 0);
          const lastCtx = Number(ac.lastContextTokens || totalTok || 0);
          summaryEl.textContent =
            L('Текущий чат: ~', 'Current chat: ~') + formatExactInt(acSaved) +
            L(' ток. · эпоха ', ' tok · epoch ') + fill + '%' +
            L(' от ', ' of ') + threshK +
            L(' (всего ', ' (total ') + formatK(lastCtx) + ')';
        }
      }
      return {
        epoch: epoch,
        fill: fill,
        fallbackThresh: fallbackThresh,
        effectiveThresh: effectiveThresh,
        threshK: threshK,
        totalTok: totalTok,
        totalSuffix: totalSuffix,
        isAutoScaled: isAutoScaled,
      };
    }

    function renderCompaction(comp) {
      const m = syncGlobalCompactionIndicators(comp);
      const label = document.getElementById('compactionLabel');
      const bar = document.getElementById('compactionBar');
      if (!label || !bar) return;

      label.textContent = L('Эпоха #', 'Epoch #') + m.epoch + ' · ' + m.fill + L('% от ', '% of ') + m.threshK + m.totalSuffix;
      if (m.isAutoScaled) {
        const scaleTip = L(
          'Базовый порог ' + formatK(m.fallbackThresh) + ' автоматически расширен до ' + m.threshK + ' под 1M-окно текущей модели',
          'Base threshold ' + formatK(m.fallbackThresh) + ' auto-scaled to ' + m.threshK + ' for the active 1M model window'
        );
        if (typeof setTooltipTitle === 'function') setTooltipTitle(label, scaleTip);
        else label.title = scaleTip;
      } else {
        if (typeof setTooltipTitle === 'function') setTooltipTitle(label, '');
        else label.removeAttribute('title');
      }
      bar.style.width = m.fill + '%';
      bar.style.setProperty('--fill-scale', (m.fill / 100).toFixed(4));
      bar.classList.toggle('is-crit', m.fill >= 90);
      bar.classList.toggle('is-warn', m.fill >= 70 && m.fill < 90);
      bar.classList.toggle('is-ok', m.fill < 70);
    }

    function renderPitfalls(pitfalls) {
      if (Array.isArray(pitfalls)) _latestPitfallsList = pitfalls;
      const list = Array.isArray(pitfalls) ? pitfalls : _latestPitfallsList;
      const tabCountEl = document.getElementById('bugsTabCountPitfalls');
      if (tabCountEl) {
        tabCountEl.textContent = list.length > 0 ? String(list.length) : '';
      }
      const container = document.getElementById('pitfallsContainer');
      if (!container) return;

      if (!list || list.length === 0) {
        container.innerHTML = '<div style="color: var(--text-sub); font-size: 10.5px; padding: 2px;">' + L('Пока нет зафиксированных сбоев/откатов', 'No recorded failures or rollbacks yet') + '</div>';
        return;
      }

      let html = '';
      for (let i = 0; i < list.length; i++) {
        const item = list[i];
        const rawText = typeof item === 'string' ? item : (item.rule || item.message || JSON.stringify(item));
        const cleanText = String(rawText || '').replace(/\s+/g, ' ').trim();
        const tagMatch = cleanText.match(/^\[([^\]]+)\]\s*(.+)$/);
        let fileBadge = '';
        let bodyText = cleanText;
        if (tagMatch) {
          fileBadge = '<span class="bento-file-tag">' + escapeHtml(tagMatch[1]) + '</span>';
          bodyText = tagMatch[2];
        }
        bodyText = bodyText.replace(/\\\\\?\\([A-Za-z]:\\[^\s|]+)/g, function (_, p) {
          const parts = p.split(/[\\/]/).filter(Boolean);
          return parts.length > 2 ? ('…\\' + parts.slice(-2).join('\\')) : p;
        });
        html +=
          '<div class="pitfall-item bento-pitfall-row" title="' + escapeHtml(cleanText) + '">' +
            '<span class="pitfall-bullet">!</span>' +
            '<div class="bento-pitfall-body">' +
              fileBadge +
              '<span class="pitfall-text bento-clamp-2">' + escapeHtml(bodyText) + '</span>' +
            '</div>' +
          '</div>';
      }
      container.innerHTML = html;
    }

    function renderKnowledgeHub(recipes, peers, stats) {
      if (Array.isArray(recipes)) _latestVictoryRecipes = recipes;
      if (Array.isArray(peers)) _latestFederatedPeers = peers;
      if (stats !== undefined) _latestKnowledgeStats = stats;

      const boxEl = document.getElementById('expertKnowledgeBox');
      const badge = document.getElementById('knowledgeStatsBadge');
      const extStatsEl = document.getElementById('knowledgeExtendedStats');
      const recBox = document.getElementById('victoryRecipesContainer');
      const peerBox = document.getElementById('federatedPeersContainer');
      const peerInp = document.getElementById('federatedPeerInput');
      const addBtn = boxEl ? boxEl.querySelector('[data-action="addFederatedPeer"]') : null;
      const clearBtn = boxEl ? boxEl.querySelector('[data-action="clearVictoryRecipes"]') : null;
      const epBtn = boxEl ? boxEl.querySelector('[data-action="loadSessionEpisodes"]') : null;

      const sqlEnabled = !currentState || currentState.sqliteKnowledgeEnabled !== false;
      if (peerInp) peerInp.disabled = !sqlEnabled;
      if (addBtn) addBtn.disabled = !sqlEnabled;
      if (clearBtn) clearBtn.disabled = !sqlEnabled;
      if (epBtn) epBtn.disabled = !sqlEnabled;

      const rList = _latestVictoryRecipes;
      const pList = _latestFederatedPeers;
      const curStats = _latestKnowledgeStats;
      const topKnowledgeCnt = document.getElementById('memoryTopCountKnowledge');
      if (topKnowledgeCnt) {
        const totalKnowledge = rList.length + Number(curStats && curStats.instinctsCount || 0);
        topKnowledgeCnt.textContent = (sqlEnabled && totalKnowledge > 0) ? String(totalKnowledge) : '';
      }
      if (clearBtn) clearBtn.classList.toggle('is-empty-muted', !sqlEnabled || rList.length === 0);
      if (badge) {
        if (!sqlEnabled) {
          badge.textContent = L('Откл.', 'Off');
        } else {
          const astCnt = curStats && Number(curStats.astCachedFilesCount || 0);
          badge.textContent = rList.length + L(' рец.', ' rec.') + (astCnt > 0 ? ' · AST:' + astCnt : '');
        }
      }
      if (extStatsEl) {
        if (!sqlEnabled) {
          extStatsEl.textContent = L('NVMe-память отключена', 'NVMe memory disabled');
        } else {
          const stObj = curStats && typeof curStats === 'object' ? curStats : {};
          const epCnt = Number(stObj.sessionEpisodesCount || 0);
          const ccrCnt = Number(stObj.ccrBlobsCount || 0);
          const repCnt = Number(stObj.repairBucketsCount || 0);
          const instCnt = Number(stObj.instinctsCount || 0);
          extStatsEl.textContent =
            L('Эпизоды: ', 'Episodes: ') + epCnt +
            L(' · CCR-блобы: ', ' · CCR blobs: ') + ccrCnt +
            ' · RepairKV: ' + repCnt +
            L(' · Инстинкты: ', ' · Instincts: ') + instCnt;
        }
      }
      if (recBox) {
        if (!sqlEnabled) {
          recBox.innerHTML = '<div style="color: var(--text-sub); font-size: 10.5px; padding: 2px;">' + L('NVMe-память (SQLite) отключена в настройках', 'NVMe memory (SQLite) is disabled in settings') + '</div>';
        } else if (rList.length === 0) {
          recBox.innerHTML = '<div style="color: var(--text-sub); font-size: 10.5px; padding: 2px;">' + L('Рецепты записываются автоматически при починке тестов', 'Win recipes are recorded automatically when failing tests pass') + '</div>';
        } else {
          const dedupMap = new Map();
          for (let i = 0; i < rList.length; i++) {
            const r = rList[i] || {};
            const errTxt = String(r.errorExcerpt || '').trim();
            const fixTxt = String(r.fixSummary || '').trim();
            const key = errTxt.toLowerCase().slice(0, 96) + '|' + fixTxt.toLowerCase().slice(0, 96);
            const curHits = Math.max(1, Number(r.hits || 1));
            if (dedupMap.has(key)) {
              const prev = dedupMap.get(key);
              prev.hits += curHits;
            } else {
              dedupMap.set(key, { errorExcerpt: errTxt, fixSummary: fixTxt, hits: curHits });
            }
          }
          const uniqueRecipes = Array.from(dedupMap.values()).slice(0, 8);
          recBox.innerHTML = uniqueRecipes.map(function (r) {
            let fixDisplay = r.fixSummary;
            if (isRu()) {
              const m = fixDisplay.match(/^Passing verification \(([^)]+)\) cleared (\d+) pitfall\(s\)$/i);
              if (m) {
                fixDisplay = 'Проверка (' + m[1] + ') закрыла граблей: ' + m[2];
              }
            }
            const fullLabel = (r.errorExcerpt ? r.errorExcerpt + ' → ' : '') + fixDisplay;
            let shortExcerpt = r.errorExcerpt;
            if (shortExcerpt && shortExcerpt.indexOf(',') !== -1) {
              const parts = shortExcerpt.split(',').map(function (p) { return p.trim(); }).filter(Boolean);
              if (parts.length > 2) {
                shortExcerpt = parts.slice(0, 2).join(', ') + ' +' + (parts.length - 2) + L(' ф.', ' f.');
              }
            }
            let shortFix = fixDisplay;
            if (shortFix.length > 96) {
              shortFix = shortFix.slice(0, 93).trim() + '…';
            }
            const label = (shortExcerpt ? shortExcerpt + ' → ' : '') + shortFix;
            const hitsBadge = r.hits > 1 ? '<span class="recipe-hits-badge">×' + r.hits + '</span>' : '';
            return '<div class="pitfall-item bento-recipe-row" title="' + escapeHtml(fullLabel) + '"><span class="pitfall-bullet is-win">✓</span><span class="pitfall-text bento-clamp-2">' + escapeHtml(label) + hitsBadge + '</span></div>';
          }).join('');
        }
      }
      if (peerBox) {
        if (!sqlEnabled) {
          peerBox.innerHTML = '<span>' + L('Кросс-репо поиск приостановлен', 'Cross-repo search paused') + '</span>';
        } else if (pList.length === 0) {
          peerBox.innerHTML = '<span>' + L('Связанных репозиториев нет', 'No linked repositories') + '</span>';
        } else {
          peerBox.innerHTML = pList.map(function (p) {
            const pPath = typeof p === 'string' ? p : (p.path || '');
            const pLbl = typeof p === 'string' ? p : (p.label || pPath);
            return '<span class="composer-chip-btn" style="margin:2px 4px 2px 0; display:inline-flex; align-items:center; gap:4px;">' +
              escapeHtml(pLbl) +
              ' <button type="button" class="win-btn" style="padding:0 4px;font-size:10px;" data-action="removeFederatedPeer" data-arg="' + escapeHtml(pPath) + '">×</button>' +
              '</span>';
          }).join('');
        }
      }
    }

    function readLiteHwMask() {
      if (_liteLastHwMask && (_liteLastHwMask.ram || _liteLastHwMask.gpu)) {
        return _liteLastHwMask;
      }
      try {
        const raw = localStorage.getItem(LITE_HW_MASK_STORAGE_KEY);
        if (raw) {
          const parsed = JSON.parse(raw);
          if (parsed && typeof parsed === 'object' && (parsed.ram || parsed.gpu)) {
            _liteLastHwMask = { ram: Boolean(parsed.ram), gpu: Boolean(parsed.gpu) };
            return _liteLastHwMask;
          }
        }
      } catch {}
      return { ram: true, gpu: true };
    }

    function saveLiteHwMask(ramOn, gpuOn) {
      if (!ramOn && !gpuOn) return;
      _liteLastHwMask = { ram: Boolean(ramOn), gpu: Boolean(gpuOn) };
      try {
        localStorage.setItem(LITE_HW_MASK_STORAGE_KEY, JSON.stringify(_liteLastHwMask));
      } catch {}
    }

    function toggleLiteRamGpuMaster() {
      const ramOn = currentState.ramCacheEnabled !== false;
      const gpuOn = Boolean(currentState.gpuEnabled);
      if (ramOn || gpuOn) {
        saveLiteHwMask(ramOn, gpuOn);
        void updateState({ ramCacheEnabled: false, gpuEnabled: false });
        flashStatus(L('RAM + GPU на паузе', 'RAM + GPU paused'));
        return;
      }
      const mask = readLiteHwMask();
      const nextRam = mask.ram || !mask.gpu;
      const nextGpu = Boolean(mask.gpu);
      void updateState({ ramCacheEnabled: nextRam, gpuEnabled: nextGpu });
      flashStatus(L('RAM + GPU включены ✓', 'RAM + GPU enabled ✓'));
    }

    function applyOptimisticHwToggle(patch, chkId, chkVal) {
      const nextState = mergeStatePatches(currentState, patch);
      if (chkId) {
        const chkEl = document.getElementById(chkId);
        if (chkEl) chkEl.checked = Boolean(chkVal);
      }
      if (typeof syncTogglePresetsUi === 'function') {
        syncTogglePresetsUi(nextState);
      }
      if (_lastHwRenderCtx && typeof updateLiveHardwareOpticalUi === 'function') {
        updateLiveHardwareOpticalUi(
          _lastHwRenderCtx.gpu,
          _lastHwRenderCtx.ollResolved,
          _lastHwRenderCtx.ramCache,
          nextState,
          _lastHwRenderCtx.capGb,
          _lastHwRenderCtx.ramBudgetMb,
          _lastHwRenderCtx.cpu
        );
      }
      void updateState(patch);
    }

    function toggleLiteRamOnly() {
      const nextRam = currentState.ramCacheEnabled === false;
      const curGpu = Boolean(currentState.gpuEnabled);
      if (nextRam || curGpu) saveLiteHwMask(nextRam, curGpu);
      applyOptimisticHwToggle({ ramCacheEnabled: nextRam }, 'chk-ramCacheEnabled', nextRam);
      flashStatus(nextRam ? L('RAM-кэш включён ✓', 'RAM cache enabled ✓') : L('RAM-кэш выключен', 'RAM cache disabled'));
    }

    function toggleLiteGpuOnly() {
      const curRam = currentState.ramCacheEnabled !== false;
      const nextGpu = !Boolean(currentState.gpuEnabled);
      if (curRam || nextGpu) saveLiteHwMask(curRam, nextGpu);
      applyOptimisticHwToggle({ gpuEnabled: nextGpu }, 'chk-gpuEnabled', nextGpu);
      flashStatus(nextGpu ? L('Локальный GPU включён ✓', 'Local GPU enabled ✓') : L('Локальный GPU выключен', 'Local GPU disabled'));
    }

    function toggleLiteCpuOnly() {
      const nextCpu = currentState.cpuMulticoreEnabled === false;
      applyOptimisticHwToggle({ cpuMulticoreEnabled: nextCpu }, 'chk-cpuMulticoreEnabled', nextCpu);
      flashStatus(nextCpu ? L('CPU-пул потоков включён ✓', 'CPU thread pool enabled ✓') : L('CPU-пул потоков выключен', 'CPU thread pool disabled'));
    }

    function setSkillMode(skillId, mode) {
      const patch = { skillModes: {} };
      patch.skillModes[skillId] = mode;
      void updateState(patch);
    }

    async function rollbackLastCheckpoint() {
      invalidateInFlightTelemetryPoll();
      try {
        flashStatus(L('Откат последней правки...', 'Rolling back last edit...'));
        const res = await panelFetch('/api/rollback', {
          method: 'POST',
          body: JSON.stringify({ checkpointId: 'latest' }),
        });
        const result = await res.json();
        if (res && res.ok && result && result.ok !== false && !result.error) {
          flashStatus(L('Откат выполнен успешно ✓', 'Rollback completed ✓'));
          await refreshAll({ silent: true });
        } else {
          flashStatus(L('Откат: ', 'Rollback: ') + (result ? (result.message || result.error) : L('нет снимков', 'no snapshots')));
        }
      } catch (err) {
        flashStatus(L('Ошибка при вызове отката!', 'Error invoking rollback!'));
      }
    }

    async function rollbackSpecific(cpId, wsRoot) {
      invalidateInFlightTelemetryPoll();
      try {
        flashStatus(L('Откат чекпоинта...', 'Rolling back snapshot...'));
        const payload = { checkpointId: cpId };
        if (wsRoot) payload.rootDir = wsRoot;
        const res = await panelFetch('/api/rollback', {
          method: 'POST',
          body: JSON.stringify(payload),
        });
        const result = await res.json();
        if (res && res.ok && result && result.ok !== false && !result.error) {
          flashStatus(L('Снимок ', 'Snapshot ') + cpId + L(' восстановлен ✓', ' restored ✓'));
          await refreshAll({ silent: true });
        } else {
          flashStatus(L('Ошибка отката: ', 'Rollback error: ') + (result ? (result.message || result.error) : L('сбой', 'failed')));
        }
      } catch (err) {
        flashStatus(L('Ошибка вызова rollback!', 'Error calling rollback!'));
      }
    }

    function setCheckpointsViewMode(mode) {
      _checkpointsViewMode = mode === 'files' ? 'files' : 'turns';
      renderCheckpoints();
    }

    async function rollbackTurnById(turnId, wsRoot) {
      invalidateInFlightTelemetryPoll();
      try {
        flashStatus(L('Откат всех правок хода...', 'Rolling back turn edits...'));
        const payload = { turnId: turnId || 'latest' };
        if (wsRoot) payload.rootDir = wsRoot;
        const res = await panelFetch('/api/checkpoints/rollback-turn', {
          method: 'POST',
          body: JSON.stringify(payload),
        });
        const result = await res.json();
        if (res && res.ok && result && result.ok !== false) {
          flashStatus(L('Откат хода выполнен (', 'Turn rolled back (') + (result.count || 0) + L(' ф.) ✓', ' f.) ✓'));
          _activeTurnDiffPreview = null;
          await refreshAll({ silent: true });
        } else {
          flashStatus(L('Откат хода: ', 'Turn rollback: ') + (result ? (result.error || L('нет снимков', 'no snapshots')) : L('сбой', 'failed')));
        }
      } catch {
        flashStatus(L('Ошибка вызова rollback-turn!', 'Error calling rollback-turn!'));
      }
    }

    async function showTurnDiff(turnId, wsRoot) {
      const readWsEpoch = function () {
        return typeof getWsEpochSafe === 'function'
          ? getWsEpochSafe()
          : (typeof getPanelWorkspaceEpoch === 'function' ? getPanelWorkspaceEpoch() : 0);
      };
      const wsEpoch = readWsEpoch();
      try {
        const payload = { turnId: turnId || 'latest' };
        if (wsRoot) payload.rootDir = wsRoot;
        const res = await panelFetch('/api/checkpoints/turn-diff', {
          method: 'POST',
          body: JSON.stringify(payload),
        });
        if (wsEpoch !== readWsEpoch()) return;
        const data = await res.json();
        if (wsEpoch !== readWsEpoch()) return;
        if (res && res.ok && data && data.ok) {
          _activeTurnDiffPreview = data;
          renderCheckpoints();
          flashStatus(L('Ход: +', 'Turn: +') + (data.totalAdded || 0) + '/-' + (data.totalRemoved || 0) + L(' строк (', ' lines (') + ((data.files && data.files.length) || 0) + L(' ф.)', ' f.)'));
        } else {
          flashStatus(L('Diff хода: ', 'Turn diff: ') + ((data && (data.error || data.message)) || L('нет данных', 'unavailable')));
        }
      } catch {
        if (wsEpoch !== readWsEpoch()) return;
        flashStatus(L('Ошибка загрузки diff хода!', 'Error loading turn diff!'));
      }
    }

    async function worktreeAction(mode, id) {
      const readWsEpoch = function () {
        return typeof getWsEpochSafe === 'function'
          ? getWsEpochSafe()
          : (typeof getPanelWorkspaceEpoch === 'function' ? getPanelWorkspaceEpoch() : 0);
      };
      const wsEpoch = readWsEpoch();
      try {
        flashStatus(mode === 'create'
          ? L('Создание Git-песочницы...', 'Creating Git sandbox...')
          : mode === 'promote'
            ? L('Перенос правок из песочницы...', 'Applying sandbox edits...')
            : L('Обновление Git-песочницы...', 'Updating Git sandbox...'));
        const res = await panelFetch('/api/worktree/action', {
          method: 'POST',
          body: JSON.stringify({ action: mode || 'list', id: id || '' }),
        });
        if (wsEpoch !== readWsEpoch()) return;
        const data = await res.json();
        if (wsEpoch !== readWsEpoch()) return;
        if (Array.isArray(data && data.worktrees)) {
          renderShadowWorktrees(data.worktrees);
        }
        if (res && res.ok && data && data.ok !== false) {
          flashStatus(mode === 'promote'
            ? L('Правки перенесены с чекпоинтом ✓', 'Edits applied with snapshot ✓')
            : mode === 'create'
              ? L('Git-песочница создана ✓', 'Git sandbox created ✓')
              : L('Песочница обновлена ✓', 'Sandbox updated ✓'));
          if (mode === 'promote') await refreshAll({ silent: true });
        } else {
          flashStatus('Worktree: ' + ((data && data.error) || L('операция не выполнена', 'operation failed')));
        }
      } catch {
        if (wsEpoch !== readWsEpoch()) return;
        flashStatus(L('Ошибка обращения к Git-песочнице!', 'Error accessing Git sandbox!'));
      }
    }

    async function resetCircuitBreaker() {
      invalidateInFlightTelemetryPoll();
      try {
        flashStatus(L('Сброс автомата Circuit Breaker...', 'Resetting Circuit Breaker...'));
        const res = await panelFetch('/api/circuit-reset', { method: 'POST' });
        const data = await res.json();
        if (!res || !res.ok || !data || data.ok === false) {
          throw new Error((data && data.error) ? data.error : L('Сбой сброса', 'Reset failed'));
        }
        if (data.circuitBreaker) {
          renderCircuitBreaker(data.circuitBreaker);
        }
        flashStatus(L('Circuit Breaker сброшен в НОРМУ ✓', 'Circuit Breaker reset to OK ✓'));
        await refreshAll({ silent: true });
      } catch (err) {
        console.error(err);
        flashStatus(L('Ошибка сброса Circuit Breaker!', 'Error resetting Circuit Breaker!'));
      }
    }

    async function compactDigest() {
      invalidateInFlightTelemetryPoll();
      try {
        flashStatus(L('Сборка дайджеста контекста...', 'Building context digest...'));
        const res = await panelFetch('/api/compact-digest', {
          method: 'POST',
          body: JSON.stringify({ manual: true }),
        });
        const result = await res.json();
        if (res && res.ok && result && result.ok !== false && !result.error) {
          flashStatus(L('Дайджест контекста собран ✓', 'Context digest built ✓'));
          await refreshAll({ silent: true });
        } else {
          flashStatus(L('Дайджест: ', 'Digest: ') + (result ? (result.message || result.error) : L('ошибка', 'error')));
        }
      } catch (err) {
        console.error(err);
        flashStatus(L('Ошибка сборки дайджеста!', 'Error building digest!'));
      }
    }

    async function refreshRepoMap() {
      try {
        flashStatus(L('Обновление AST-карты проекта...', 'Refreshing project AST RepoMap...'));
        const res = await panelFetch('/api/repomap', {
          method: 'POST',
          body: JSON.stringify({}),
        });
        const result = await res.json();
        if (res && res.ok && result && result.ok !== false && !result.error) {
          flashStatus(L('Карта проекта обновлена ✓', 'RepoMap updated ✓'));
        } else {
          flashStatus(L('Карта проекта: ', 'RepoMap: ') + (result ? (result.message || result.error) : L('ошибка', 'error')));
        }
      } catch (err) {
        console.error(err);
        flashStatus(L('Ошибка обновления карты проекта!', 'Error refreshing RepoMap!'));
      }
    }

    async function clearPitfalls() {
      invalidateInFlightTelemetryPoll();
      try {
        flashStatus(L('Очистка реестра граблей...', 'Clearing pitfall ledger...'));
        const res = await panelFetch('/api/pitfalls-clear', { method: 'POST' });
        const result = await res.json();
        if (res && res.ok && result && result.ok !== false && !result.error) {
          flashStatus(L('Реестр граблей очищен ✓', 'Pitfall ledger cleared ✓'));
          renderPitfalls([]);
          await refreshAll({ silent: true });
        } else {
          flashStatus(L('Ошибка очистки граблей!', 'Error clearing pitfalls!'));
        }
      } catch (err) {
        console.error(err);
        flashStatus(L('Ошибка очистки реестра!', 'Error clearing pitfall ledger!'));
      }
    }

    async function clearVictoryRecipes() {
      const readWsEpoch = function () {
        return typeof getWsEpochSafe === 'function'
          ? getWsEpochSafe()
          : (typeof getPanelWorkspaceEpoch === 'function' ? getPanelWorkspaceEpoch() : 0);
      };
      const wsEpoch = readWsEpoch();
      try {
        const res = await panelFetch('/api/knowledge/recipes', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ action: 'clear' }),
        });
        if (wsEpoch !== readWsEpoch()) return;
        const result = await res.json();
        if (wsEpoch !== readWsEpoch()) return;
        if (res && res.ok && result && result.ok) {
          if (lastPayloadCache && typeof lastPayloadCache === 'object') {
            lastPayloadCache.victoryRecipes = result.recipes || [];
            if (result.stats !== undefined) lastPayloadCache.knowledgeStats = result.stats;
          }
          renderKnowledgeHub(result.recipes || [], undefined, result.stats);
          flashStatus(L('Рецепты побед очищены ✓', 'Win recipes cleared ✓'));
        } else {
          flashStatus(L('Очистка рецептов: ', 'Clear recipes: ') + ((result && (result.error || result.message)) || L('ошибка', 'failed')));
        }
      } catch {
        if (wsEpoch !== readWsEpoch()) return;
        flashStatus(L('Ошибка очистки рецептов побед!', 'Error clearing win recipes!'));
      }
    }

    async function addFederatedPeer() {
      const inp = document.getElementById('federatedPeerInput');
      const val = inp ? String(inp.value || '').trim() : '';
      if (!val) {
        flashStatus(L('Укажите путь к папке связанного репозитория', 'Enter the path to the companion repository'));
        return;
      }
      const readWsEpoch = function () {
        return typeof getWsEpochSafe === 'function'
          ? getWsEpochSafe()
          : (typeof getPanelWorkspaceEpoch === 'function' ? getPanelWorkspaceEpoch() : 0);
      };
      const wsEpoch = readWsEpoch();
      try {
        const res = await panelFetch('/api/knowledge/federation', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ addPeer: val }),
        });
        if (wsEpoch !== readWsEpoch()) return;
        const result = await res.json();
        if (wsEpoch !== readWsEpoch()) return;
        if (res && res.ok && result && result.ok) {
          if (inp) inp.value = '';
          if (lastPayloadCache && typeof lastPayloadCache === 'object') {
            lastPayloadCache.federatedPeers = result.peers || [];
            if (result.stats !== undefined) lastPayloadCache.knowledgeStats = result.stats;
          }
          renderKnowledgeHub(undefined, result.peers || [], result.stats);
          flashStatus(L('Репозиторий связан ✓', 'Repository linked ✓'));
        } else {
          flashStatus(L('Федерация: ', 'Federation: ') + ((result && result.error) || L('папка не найдена', 'folder not found')));
        }
      } catch {
        if (wsEpoch !== readWsEpoch()) return;
        flashStatus(L('Ошибка привязки репозитория', 'Error linking repository'));
      }
    }

    async function removeFederatedPeer(peerPath) {
      if (!peerPath) return;
      const readWsEpoch = function () {
        return typeof getWsEpochSafe === 'function'
          ? getWsEpochSafe()
          : (typeof getPanelWorkspaceEpoch === 'function' ? getPanelWorkspaceEpoch() : 0);
      };
      const wsEpoch = readWsEpoch();
      try {
        const res = await panelFetch('/api/knowledge/federation', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ removePeer: peerPath }),
        });
        if (wsEpoch !== readWsEpoch()) return;
        const result = await res.json();
        if (wsEpoch !== readWsEpoch()) return;
        if (res && res.ok && result && result.ok) {
          if (lastPayloadCache && typeof lastPayloadCache === 'object') {
            lastPayloadCache.federatedPeers = result.peers || [];
            if (result.stats !== undefined) lastPayloadCache.knowledgeStats = result.stats;
          }
          renderKnowledgeHub(undefined, result.peers || [], result.stats);
          flashStatus(L('Связь удалена ✓', 'Link removed ✓'));
        } else {
          flashStatus(L('Федерация: ', 'Federation: ') + ((result && result.error) || L('не удалось удалить связь', 'failed to remove link')));
        }
      } catch {
        if (wsEpoch !== readWsEpoch()) return;
        flashStatus(L('Ошибка удаления связи репозитория', 'Error removing repository link'));
      }
    }

    function setCompactionThreshold(rawVal) {
      const n = Math.round(Number(rawVal) || 120000);
      const clean = Math.max(16000, Math.min(500000, n));
      const cleanStr = String(clean);
      document.querySelectorAll('#compactionThresholdGroup button').forEach(function (btn) {
        const isActive = btn.dataset.val === cleanStr;
        btn.classList.toggle('active', isActive);
        btn.setAttribute('aria-pressed', isActive ? 'true' : 'false');
      });
      if (typeof scheduleSyncAllSlidingPills === 'function') {
        scheduleSyncAllSlidingPills();
      }
      const prevComp = (_lastCompactionSnapshot && typeof _lastCompactionSnapshot === 'object')
        ? _lastCompactionSnapshot
        : (lastPayloadCache && lastPayloadCache.compaction && typeof lastPayloadCache.compaction === 'object'
            ? lastPayloadCache.compaction
            : null);
      const prevPromptTokens = Math.max(
        0,
        Number(
          (prevComp && prevComp.lastPromptTokens) ||
          (_lastTelemetrySnapshot && _lastTelemetrySnapshot.activeChat && _lastTelemetrySnapshot.activeChat.lastContextTokens) ||
          0
        ) || 0
      );
      const optEpoch = Math.floor(prevPromptTokens / clean);
      const optInEpoch = prevPromptTokens % clean;
      const optFill = Math.min(100, Math.round((optInEpoch / clean) * 100));
      const optComp = Object.assign({}, prevComp || {}, {
        epoch: optEpoch,
        lastPromptTokens: prevPromptTokens,
        tokensInEpoch: optInEpoch,
        thresholdTokens: clean,
        fillPercent: optFill,
        totalFillPercent: Math.round((prevPromptTokens / clean) * 100),
      });
      _lastCompactionSnapshot = optComp;
      if (lastPayloadCache && typeof lastPayloadCache === 'object') {
        lastPayloadCache = Object.assign({}, lastPayloadCache, { compaction: optComp });
      }
      void updateState({ compactionTokenThreshold: clean });
      renderCompaction(optComp);
      flashStatus(L('Порог сжатия эпохи: ', 'Epoch compaction threshold: ') + Math.round(clean / 1000) + 'k ✓');
    }

    function renderAgentShieldData(data) {
      if (!data) return;
      _lastAgentShieldData = data;
      const badge = document.getElementById('agentShieldBadge');
      const sumEl = document.getElementById('agentShieldSummary');
      if (badge) {
        badge.textContent = String(data.score ?? 100) + '/100 (' + (data.grade || 'A') + ')';
        badge.className = 'swarm-pill ' + ((data.counts && data.counts.critical > 0) ? 'warn' : (data.score >= 90 ? 'idle' : 'active'));
      }
      if (sumEl) {
        sumEl.hidden = false;
        const findings = Array.isArray(data.findings) ? data.findings : [];
        const summaryTxt = pickText(data, 'summaryRu', 'summaryEn', '');
        if (findings.length === 0) {
          sumEl.textContent = summaryTxt || L('Угроз не обнаружено', 'No threats detected');
        } else {
          sumEl.innerHTML = '<div>' + escapeHtml(summaryTxt) + '</div>' +
            findings.slice(0, 6).map(function (f) {
              return '<div class="pitfall-item"><span class="pitfall-bullet">!</span><span><strong>[' +
                escapeHtml(String(f.severity || '').toUpperCase()) + ']</strong> ' + escapeHtml(pickText(f, 'message', 'messageEn', f.message || '')) +
                '</span></div>';
            }).join('');
        }
      }
    }

    async function runAgentShield() {
      const wsEpoch = typeof getPanelWorkspaceEpoch === 'function' ? getPanelWorkspaceEpoch() : 0;
      const badge = document.getElementById('agentShieldBadge');
      const sumEl = document.getElementById('agentShieldSummary');
      if (badge) {
        badge.textContent = L('Проверка...', 'Scanning...');
        badge.className = 'swarm-pill active';
      }
      try {
        const res = await panelFetch('/api/shield', { method: 'GET' });
        if (typeof getPanelWorkspaceEpoch === 'function' && wsEpoch !== getPanelWorkspaceEpoch()) return;
        const data = await res.json();
        if (typeof getPanelWorkspaceEpoch === 'function' && wsEpoch !== getPanelWorkspaceEpoch()) return;
        if (!res || !res.ok || !data || data.ok === false) {
          throw new Error((data && data.error) || L('Ошибка аудита AgentShield', 'AgentShield audit error'));
        }
        renderAgentShieldData(data);
        flashStatus(L('Аудит AgentShield завершён ✓', 'AgentShield audit completed ✓'));
      } catch (err) {
        if (typeof getPanelWorkspaceEpoch === 'function' && wsEpoch !== getPanelWorkspaceEpoch()) return;
        if (badge) {
          badge.textContent = L('Ошибка', 'Error');
          badge.className = 'swarm-pill warn';
        }
        if (sumEl) {
          sumEl.hidden = false;
          sumEl.textContent = (err && err.message) ? err.message : L('Сбой запуска AgentShield', 'Failed to run AgentShield');
        }
      }
    }

    function syncInstinctsShowPromotedButton() {
      const btn = typeof document !== 'undefined' ? document.getElementById('btnToggleInstinctsPromoted') : null;
      if (!btn) return;
      const showAll = Boolean(typeof window !== 'undefined' && window.__instinctsIncludePromoted);
      if (btn.classList) btn.classList.toggle('is-active', showAll);
      if (typeof btn.setAttribute === 'function') btn.setAttribute('aria-pressed', showAll ? 'true' : 'false');
      btn.textContent = L('Принятые', 'Promoted');
      const tip = showAll
        ? L('Скрыть уже принятые навыки SKILL.md и показать только активные инстинкты', 'Hide already promoted SKILL.md skills and show active instincts only')
        : L('Показать также инстинкты, уже закреплённые как постоянный навык SKILL.md', 'Also show instincts already promoted to permanent SKILL.md skills');
      if (typeof setTooltipTitle === 'function') setTooltipTitle(btn, tip);
      else btn.title = tip;
    }

    function renderProjectInstinctsList(items) {
      const box = document.getElementById('projectInstinctsList');
      if (!box) return;
      const list = Array.isArray(items) ? items : [];
      _lastProjectInstinctsData = list;
      if (typeof syncInstinctsShowPromotedButton === 'function') {
        syncInstinctsShowPromotedButton();
      }
      const showPromoted = Boolean(typeof window !== 'undefined' && window.__instinctsIncludePromoted);
      if (list.length === 0) {
        box.innerHTML = '<div>' + (
          showPromoted
            ? L('Для текущего проекта пока нет ни накопленных инстинктов, ни принятых навыков.', 'No learned instincts or promoted skills for this workspace yet.')
            : L('Пока нет активных инстинктов для текущего проекта. Нажмите «Принятые», чтобы посмотреть историю закреплённых навыков.', 'No active instincts for this workspace yet. Click "Promoted" to view promoted history.')
        ) + '</div>';
        return;
      }
      box.innerHTML = list.slice(0, showPromoted ? 24 : 12).map(function (it) {
        const pct = Math.round(Number(it.effectiveConfidence || it.confidence || 0) * 100);
        const promoBtn = (!it.promotedSkill && it.readyForPromotion)
          ? '<button type="button" class="win-btn" style="padding:1px 6px;font-size:10px;" data-action="promoteInstinct" data-arg="' + escapeHtml(it.id) + '" title="' + L('Что делает: превращает этот накопленный паттерн в постоянный файл навыка SKILL.md.\nЗачем: правило закрепится в проекте навсегда, а не только как наблюдение.', 'What it does: promotes this learned pattern into a permanent SKILL.md skill.\nWhy: locks the habit into the project permanently.') + '">' + L('В навык', 'Promote') + '</button>'
          : (it.promotedSkill ? '<span class="instinct-promoted-pill" title="' + L('Этот инстинкт уже сохранён как постоянный навык проекта', 'This instinct is already promoted to a permanent project skill') + '">✓ ' + escapeHtml(it.promotedSkill) + '</span>' : '');
        const delBtn = '<button type="button" class="win-btn" style="padding:1px 5px;font-size:10px;" data-action="deleteInstinct" data-arg="' + escapeHtml(it.id) + '" title="' + L('Удалить этот инстинкт из памяти проекта', 'Remove this instinct from project memory') + '">✕</button>';
        let patternText = String(it.pattern || '');
        if (isRu()) {
          const m = patternText.match(/^Inspect surrounding callers and invariants in ([^\s]+) once before applying multi-pass edits$/i);
          if (m) {
            patternText = 'Перед многошаговой правкой ' + m[1] + ' проверять вызывающий код и инварианты за один проход';
          }
        }
        return '<div class="pitfall-item" style="justify-content:space-between;align-items:center;gap:6px;flex-wrap:wrap;" title="' + L('Накопленный паттерн работы в проекте: процент — уверенность модели, (xN) — сколько раз правило подтвердилось. При готовности появится кнопка «В навык».', 'Learned workspace pattern: % is confidence, (xN) is observation count. When ready, a Promote button appears.') + '">' +
          '<span style="min-width:0;flex:1 1 160px;word-break:break-word;"><strong>' + pct + '%</strong> (x' + Number(it.evidenceCount || 1) + ') ' + escapeHtml(patternText) + '</span>' +
          '<span style="display:inline-flex;align-items:center;gap:4px;flex-shrink:0;">' + promoBtn + delBtn + '</span>' +
          '</div>';
      }).join('');
    }

    async function loadProjectInstincts(opts) {
      const wsEpoch = typeof getPanelWorkspaceEpoch === 'function' ? getPanelWorkspaceEpoch() : 0;
      const silent = Boolean(opts && opts.silent);
      const includePromoted = Boolean(
        (opts && typeof opts.includePromoted === 'boolean' && opts.includePromoted)
        || (typeof window !== 'undefined' && window.__instinctsIncludePromoted)
      );
      try {
        const res = await panelFetch(includePromoted ? '/api/instincts?all=1' : '/api/instincts', { method: 'GET' });
        if (typeof getPanelWorkspaceEpoch === 'function' && wsEpoch !== getPanelWorkspaceEpoch()) return;
        const data = await res.json();
        if (typeof getPanelWorkspaceEpoch === 'function' && wsEpoch !== getPanelWorkspaceEpoch()) return;
        if (res && res.ok && data && data.ok) {
          renderProjectInstinctsList(data.items || []);
          if (data.stats) renderKnowledgeHub(undefined, undefined, data.stats);
          if (!silent) flashStatus(L('Список инстинктов обновлён ✓', 'Project instincts refreshed ✓'));
        }
      } catch {
        if (typeof getPanelWorkspaceEpoch === 'function' && wsEpoch !== getPanelWorkspaceEpoch()) return;
        if (!silent) flashStatus(L('Ошибка загрузки инстинктов проекта', 'Error loading project instincts'));
      }
    }

    async function promoteInstinct(instinctId) {
      if (!instinctId) return;
      const readWsEpoch = function () {
        return typeof getWsEpochSafe === 'function'
          ? getWsEpochSafe()
          : (typeof getPanelWorkspaceEpoch === 'function' ? getPanelWorkspaceEpoch() : 0);
      };
      const wsEpoch = readWsEpoch();
      try {
        const res = await panelFetch('/api/instincts/promote', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ id: instinctId }),
        });
        if (wsEpoch !== readWsEpoch()) return;
        const data = await res.json();
        if (wsEpoch !== readWsEpoch()) return;
        if (res && res.ok && data && data.ok) {
          if (typeof window !== 'undefined' && window.__instinctsIncludePromoted) {
            await loadProjectInstincts({ silent: true, includePromoted: true });
            if (wsEpoch !== readWsEpoch()) return;
          } else {
            renderProjectInstinctsList(data.items || []);
          }
          if (data.stats) renderKnowledgeHub(undefined, undefined, data.stats);
          flashStatus(L('Инстинкт повышен в навык ', 'Instinct promoted to skill ') + (data.skillSlug || '') + ' ✓');
          await refreshAll({ silent: true });
        } else {
          flashStatus(L('Не удалось повысить инстинкт: ', 'Failed to promote instinct: ') + ((data && data.error) || L('ошибка', 'error')));
        }
      } catch {
        if (wsEpoch !== readWsEpoch()) return;
        flashStatus(L('Ошибка повышения инстинкта в навык', 'Error promoting instinct to skill'));
      }
    }

    async function deleteInstinct(instinctId) {
      if (!instinctId) return;
      const readWsEpoch = function () {
        return typeof getWsEpochSafe === 'function'
          ? getWsEpochSafe()
          : (typeof getPanelWorkspaceEpoch === 'function' ? getPanelWorkspaceEpoch() : 0);
      };
      const wsEpoch = readWsEpoch();
      try {
        const res = await panelFetch('/api/instincts/delete', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ id: instinctId }),
        });
        if (wsEpoch !== readWsEpoch()) return;
        const data = await res.json();
        if (wsEpoch !== readWsEpoch()) return;
        if (res && res.ok && data && data.ok) {
          if (typeof window !== 'undefined' && window.__instinctsIncludePromoted) {
            await loadProjectInstincts({ silent: true, includePromoted: true });
            if (wsEpoch !== readWsEpoch()) return;
          } else {
            renderProjectInstinctsList(data.items || []);
          }
          if (data.stats) renderKnowledgeHub(undefined, undefined, data.stats);
          flashStatus(L('Инстинкт удалён ✓', 'Instinct deleted ✓'));
        } else {
          flashStatus(L('Удаление инстинкта: ', 'Delete instinct: ') + ((data && data.error) || L('не найден', 'not found')));
        }
      } catch {
        if (wsEpoch !== readWsEpoch()) return;
        flashStatus(L('Ошибка удаления инстинкта', 'Error deleting instinct'));
      }
    }

    function describeHealthDoctorActionProgress(fixAction) {
      const act = String(fixAction || '').trim();
      if (act === 'warm_ram_cache') return L('Прогреваем буфер In-RAM проекта…', 'Warming In-RAM workspace buffer…');
      if (act === 'start_ollama') return L('Запускаем локальный сервер Ollama…', 'Starting local Ollama server…');
      if (act === 'clean_stale_locks') return L('Удаляем зависшие lock/tmp-файлы…', 'Cleaning stale .lock/.tmp files…');
      if (act === 'prune_orphan_worktrees') return L('Очищаем сиротские git-песочницы…', 'Pruning orphaned git worktrees…');
      if (act === 'apply_vram_fallback') return L('Переключаем модель под лимит VRAM…', 'Switching model to fit VRAM cap…');
      return L('Выполняем авто-исправления Health-Doctor…', 'Running Health-Doctor auto-fixes…');
    }

    function formatHealthDoctorMessage(rawMsg) {
      const msg = String(rawMsg || '').trim();
      if (!msg) return '';
      if (/daemon-offline/i.test(msg) && !/RAM-демон|RAM daemon/i.test(msg)) {
        return msg + L(' (RAM-демон не запущен — проверьте MCP ram-memory или перезапустите Antigravity)', ' (RAM daemon is offline — check ram-memory MCP or restart Antigravity)');
      }
      return msg;
    }

    function closeSetupDoctor(opts) {
      _setupDoctorLoadSeq += 1;
      if (_setupDoctorAutoCloseTimer) {
        clearTimeout(_setupDoctorAutoCloseTimer);
        _setupDoctorAutoCloseTimer = 0;
      }
      const box = document.getElementById('setupDoctorBox');
      const btn = document.getElementById('smartBannerDoctorBtn');
      if (btn) {
        btn.setAttribute('aria-expanded', 'false');
        btn.classList.remove('is-active');
      }
      if (typeof syncFullGuardRailVisibility === 'function') syncFullGuardRailVisibility();
      if (typeof syncFullGuardActivePill === 'function') syncFullGuardActivePill();
      if (box) {
        box.classList.remove('is-rescanning');
        box.style.minHeight = '';
        if (opts && opts.immediate) {
          if (typeof cancelDisclosureAnimation === 'function') cancelDisclosureAnimation(box);
          box.style.display = 'none';
        } else if (typeof animateDisclosurePanel === 'function') {
          animateDisclosurePanel(box, false, { duration: 200 });
        } else {
          box.style.display = 'none';
        }
      }
    }

    function renderSetupDoctorReport(rec, health, fixLog) {
      const box = document.getElementById('setupDoctorBox');
      if (!box) return;
      if (rec !== undefined) _lastSetupDoctorData = rec;
      if (health !== undefined) _lastHealthDoctorData = health;
      if (Array.isArray(fixLog)) _lastHealthDoctorLog = fixLog;
      const activeRec = _lastSetupDoctorData;
      const activeHealth = _lastHealthDoctorData;
      if (!activeRec || activeRec.ok === false) {
        box.innerHTML =
          '<div style="display:flex;justify-content:space-between;align-items:center;gap:6px;">' +
            '<span style="color: var(--status-warn);">' + L('Не удалось проанализировать стек проекта: ', 'Failed to analyze project stack: ') +
              escapeHtml((activeRec && activeRec.error) || L('ошибка', 'error')) + '</span>' +
            '<button type="button" class="win-btn" style="padding:1px 6px;font-size:10px;flex-shrink:0;" data-action="closeSetupDoctor" title="' + L('Свернуть диагностику', 'Collapse diagnostics') + '" aria-label="' + L('Свернуть диагностику', 'Collapse diagnostics') + '">✕</button>' +
          '</div>';
        return;
      }
      const st = activeRec.stack || {};
      const langs = Array.isArray(st.languages) && st.languages.length ? st.languages.join(', ') : L('авто', 'auto');
      const fws = Array.isArray(st.frameworks) && st.frameworks.length ? (' · ' + st.frameworks.join(', ')) : '';
      const hyg = Array.isArray(activeRec.projectHygieneSuggestions) ? activeRec.projectHygieneSuggestions : [];
      const skills = Array.isArray(activeRec.recommendedLocalSkills) ? activeRec.recommendedLocalSkills : [];
      const ext = Array.isArray(activeRec.externalIntegrations) ? activeRec.externalIntegrations : [];
      const recProf = activeRec.recommendedHookProfile || 'standard';
      const profLabel = recProf === 'strict' ? L('Строгий', 'Strict') : (recProf === 'minimal' ? L('Лёгкий', 'Minimal') : L('Стандарт', 'Standard'));
      const profReason = pickText(activeRec, 'hookProfileReasonRu', 'hookProfileReasonEn', '');
      const applyableKinds = new Set(['hook_profile', 'agentignore', 'design_md', 'gates_md']);

      let html =
        '<div data-setup-doctor-body="1">' +
        '<div style="display:flex;justify-content:space-between;align-items:center;gap:6px;flex-wrap:wrap;margin-bottom:4px;">' +
          '<strong style="color:var(--accent-cyan);">' + L('Диагностика стека · ', 'Setup Doctor · ') + escapeHtml(langs + fws) + ' (' + Number(st.totalFiles || 0) + L(' ф.)', ' files)') + '</strong>' +
          '<div style="display:inline-flex;align-items:center;gap:4px;flex-shrink:0;">' +
            '<button type="button" class="win-btn" style="padding:1px 6px;font-size:10px;" data-action="loadSetupDoctor">' + L('↻ Пересканировать', '↻ Rescan') + '</button>' +
            '<button type="button" class="win-btn" style="padding:1px 6px;font-size:10px;" data-action="closeSetupDoctor" title="' + L('Свернуть диагностику', 'Collapse diagnostics') + '" aria-label="' + L('Свернуть диагностику', 'Collapse diagnostics') + '">✕</button>' +
          '</div>' +
        '</div>' +
        '<div style="display:flex;justify-content:space-between;align-items:center;gap:6px;flex-wrap:wrap;margin-bottom:4px;color:var(--text-sub);">' +
          '<span style="min-width:0;flex:1 1 170px;">' + L('Рекомендованный профиль: ', 'Recommended profile: ') + '<strong>' + escapeHtml(profLabel) + '</strong>' +
          (profReason ? (' — ' + escapeHtml(profReason)) : '') + '</span>' +
          '<button type="button" class="win-btn" style="padding:1px 7px;font-size:10px;" data-action="applySetupDoctorItem" data-arg="hook_profile">' + L('Применить профиль', 'Apply profile') + '</button>' +
        '</div>';

      if (hyg.length > 0) {
        html += hyg.slice(0, 4).map(function (h) {
          const canApply = applyableKinds.has(h.kind);
          const btnHtml = canApply
            ? '<button type="button" class="win-btn" style="padding:1px 6px;font-size:10px;flex-shrink:0;" data-action="applySetupDoctorItem" data-arg="' + escapeHtml(h.kind) + '">' + L('Применить', 'Apply') + '</button>'
            : '';
          return '<div class="pitfall-item" style="justify-content:space-between;align-items:center;gap:6px;flex-wrap:wrap;">' +
            '<span style="min-width:0;flex:1 1 160px;">' + escapeHtml(pickText(h, 'titleRu', 'titleEn', h.kind || '')) + '</span>' +
            btnHtml +
            '</div>';
        }).join('');
      } else {
        html += '<div style="color:var(--status-ok);font-size:10.5px;">' + L('✓ Базовая гигиена проекта (`.agentignore` / конфиги) в порядке', '✓ Baseline project hygiene (.agentignore / configs) looks good') + '</div>';
      }

      if (skills.length > 0) {
        html += '<div style="margin-top:4px;font-size:10.5px;color:var(--text-sub);">' + L('Навыки под стек: ', 'Stack skills: ') +
          skills.slice(0, 4).map(function (s) { return '<code>' + escapeHtml(s.slug) + '</code>'; }).join(', ') +
          '</div>';
      }
      if (ext.length > 0) {
        html += '<div style="margin-top:2px;font-size:10.5px;color:var(--text-sub);">' + L('Интеграции: ', 'Integrations: ') +
          ext.slice(0, 4).map(function (e) { return escapeHtml(pickText(e, 'name', 'nameEn', e.id)); }).join(', ') +
          '</div>';
      }

      if (activeHealth && activeHealth.ok) {
        const hIssues = Array.isArray(activeHealth.issues) ? activeHealth.issues : [];
        const hScore = Number(activeHealth.score ?? 100);
        const hasHigh = hIssues.some(function (i) { return i.severity === 'high'; });
        const scoreCls = hasHigh ? 'health-doctor-score is-high' : (hIssues.length > 0 ? 'health-doctor-score is-warn' : 'health-doctor-score');
        const fixBusy = Boolean(_healthDoctorFixBusyAction);
        html += '<div class="health-doctor-section" id="healthDoctorSection">';
        html += '<div class="health-doctor-head">' +
          '<div style="display:inline-flex;align-items:center;gap:6px;">' +
            '<strong>' + L('Здоровье систем · Auto-Fix', 'Runtime Health · Auto-Fix') + '</strong>' +
            '<span class="' + scoreCls + '">' + hScore + '/100</span>' +
          '</div>' +
          (hIssues.length > 0
            ? '<button type="button" class="win-btn active" style="padding:1px 7px;font-size:10px;" data-action="runHealthDoctorFix" data-arg="fix_all"' + (fixBusy ? ' disabled aria-busy="true"' : '') + '>' + (fixBusy ? L('Чиним…', 'Fixing…') : L('Починить всё (1 клик)', 'Fix all (1-click)')) + '</button>'
            : '<span style="color:var(--status-ok);font-size:10px;">' + L('✓ Все службы в норме', '✓ All systems healthy') + '</span>') +
          '</div>';
        if (hIssues.length > 0) {
          html += hIssues.map(function (it) {
            const sevCol = it.severity === 'high' ? 'var(--status-err)' : (it.severity === 'warn' ? 'var(--status-warn)' : 'var(--text-sub)');
            const isItemBusy = Boolean(fixBusy && (_healthDoctorFixBusyAction === 'fix_all' || _healthDoctorFixBusyAction === it.fixAction));
            return '<div class="pitfall-item" style="justify-content:space-between;align-items:center;gap:6px;flex-wrap:wrap;">' +
              '<span style="min-width:0;flex:1 1 160px;color:' + sevCol + ';" title="' + escapeHtml(pickText(it, 'detailRu', 'detailEn', '')) + '">' +
                escapeHtml(pickText(it, 'titleRu', 'titleEn', it.id)) +
              '</span>' +
              (it.canAutoFix
                ? '<button type="button" class="win-btn" style="padding:1px 6px;font-size:10px;flex-shrink:0;" data-action="runHealthDoctorFix" data-arg="' + escapeHtml(it.fixAction) + '"' + (fixBusy ? ' disabled aria-busy="true"' : '') + '>' + (isItemBusy ? L('Чиним…', 'Fixing…') : L('Исправить', 'Fix')) + '</button>'
                : '') +
              '</div>';
          }).join('');
        }
        if (fixBusy) {
          html += '<div class="health-doctor-log is-running" role="status" aria-live="polite"><div>⏳ ' + escapeHtml(describeHealthDoctorActionProgress(_healthDoctorFixBusyAction)) + '</div></div>';
        } else if (_lastHealthDoctorLog.length > 0) {
          html += '<div class="health-doctor-log">' +
            _lastHealthDoctorLog.map(function (entry) {
              const rawEntryTxt = pickText(entry, 'messageRu', 'messageEn', entry.action || '');
              return '<div>' + (entry.ok ? '✓ ' : '✕ ') + escapeHtml(formatHealthDoctorMessage(rawEntryTxt)) + '</div>';
            }).join('') +
            '</div>';
        }
        html += '</div>';
      }

      html += '</div>';
      box.innerHTML = html;
    }

    async function runHealthDoctorFix(fixAction) {
      const wsEpoch = typeof getPanelWorkspaceEpoch === 'function' ? getPanelWorkspaceEpoch() : 0;
      const act = String(fixAction || '').trim();
      if (!act) return { ok: false, error: 'empty fixAction', applied: 0, log: [] };
      if (_healthDoctorFixBusyAction) {
        return { ok: false, busy: true, applied: 0, log: [] };
      }
      _healthDoctorFixBusyAction = act;
      const box = document.getElementById('setupDoctorBox');
      if (box && box.style.display !== 'none' && (_lastSetupDoctorData || _lastHealthDoctorData)) {
        renderSetupDoctorReport(_lastSetupDoctorData, _lastHealthDoctorData, _lastHealthDoctorLog);
      }
      const progressTxt = describeHealthDoctorActionProgress(act);
      flashStatus('Health-Doctor: ' + progressTxt, { tone: 'running', durationMs: 22000 });
      try {
        const res = await panelFetch('/api/health-doctor/fix', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ fixAction: act }),
        });
        const data = res ? await res.json().catch(function () { return null; }) : null;
        _healthDoctorFixBusyAction = '';
        if (typeof getPanelWorkspaceEpoch === 'function' && wsEpoch !== getPanelWorkspaceEpoch()) {
          return { ok: false, stale: true, applied: 0, log: [] };
        }
        if (res && res.ok && data && data.ok) {
          const logList = Array.isArray(data.log) ? data.log : [];
          renderSetupDoctorReport(_lastSetupDoctorData, data.health || _lastHealthDoctorData, logList);
          const appliedCount = Number(data.applied || 0);
          const failedEntry = logList.find(function (entry) { return entry && entry.ok === false; });
          const primaryEntry = failedEntry || logList[0] || null;
          const rawEntryMsg = primaryEntry ? L(primaryEntry.messageRu || primaryEntry.messageEn || '', primaryEntry.messageEn || primaryEntry.messageRu || '') : '';
          const entryMsg = formatHealthDoctorMessage(rawEntryMsg);
          let outcomeTone = 'ok';
          let summaryText = '';
          if (failedEntry) {
            outcomeTone = appliedCount > 0 ? 'warn' : 'err';
            summaryText = 'Health-Doctor: ' + (entryMsg || L('часть исправлений не выполнена', 'some fixes failed'));
          } else if (appliedCount === 0 && entryMsg) {
            outcomeTone = 'info';
            summaryText = 'Health-Doctor: ' + entryMsg;
          } else if (logList.length === 1 && entryMsg) {
            outcomeTone = 'ok';
            summaryText = 'Health-Doctor: ' + entryMsg + ' ✓';
          } else {
            outcomeTone = 'ok';
            summaryText = L('Health-Doctor: выполнено исправлений ', 'Health-Doctor: fixes applied ') + appliedCount + ' ✓';
          }
          flashStatus(summaryText, { tone: outcomeTone, durationMs: failedEntry ? 5600 : 3800 });
          await refreshAll({ silent: true });
          return {
            ok: true,
            applied: appliedCount,
            log: logList,
            health: data.health || _lastHealthDoctorData,
            hasFailures: Boolean(failedEntry),
            summaryText: summaryText,
          };
        }
        const statusSuffix = res && res.status ? (' (HTTP ' + res.status + ')') : '';
        const errMsg = formatHealthDoctorMessage((data && data.error) || (L('не удалось выполнить', 'failed') + statusSuffix));
        if (box && box.style.display !== 'none' && (_lastSetupDoctorData || _lastHealthDoctorData)) {
          renderSetupDoctorReport(_lastSetupDoctorData, _lastHealthDoctorData, _lastHealthDoctorLog);
        }
        flashStatus('Health-Doctor: ' + errMsg, { tone: 'err', durationMs: 5600 });
        return { ok: false, error: errMsg, applied: 0, log: [] };
      } catch (err) {
        _healthDoctorFixBusyAction = '';
        if (typeof getPanelWorkspaceEpoch === 'function' && wsEpoch !== getPanelWorkspaceEpoch()) {
          return { ok: false, stale: true, applied: 0, log: [] };
        }
        if (box && box.style.display !== 'none' && (_lastSetupDoctorData || _lastHealthDoctorData)) {
          renderSetupDoctorReport(_lastSetupDoctorData, _lastHealthDoctorData, _lastHealthDoctorLog);
        }
        const errMsg = formatHealthDoctorMessage((err && err.message) || L('Ошибка авто-исправления Health-Doctor', 'Health-Doctor auto-fix error'));
        flashStatus(errMsg, { tone: 'err', durationMs: 5600 });
        return { ok: false, error: errMsg, applied: 0, log: [] };
      }
    }

    async function loadSetupDoctor() {
      const wsEpoch = typeof getPanelWorkspaceEpoch === 'function' ? getPanelWorkspaceEpoch() : 0;
      const box = document.getElementById('setupDoctorBox');
      if (!box) return;
      const loadSeq = ++_setupDoctorLoadSeq;
      if (_setupDoctorAutoCloseTimer) {
        clearTimeout(_setupDoctorAutoCloseTimer);
        _setupDoctorAutoCloseTimer = 0;
      }
      const guardDrawer = document.getElementById('fullGuardDrawer');
      const outgoingGuardH = (guardDrawer && guardDrawer.style.display !== 'none')
        ? (typeof uiMeasureLayoutHeight === 'function'
            ? uiMeasureLayoutHeight(guardDrawer)
            : (guardDrawer.getBoundingClientRect ? guardDrawer.getBoundingClientRect().height : 0))
        : 0;
      if (typeof closeGuardDrawer === 'function') {
        closeGuardDrawer('full', { immediate: true });
      }
      const doctorBtn = document.getElementById('smartBannerDoctorBtn');
      if (doctorBtn) {
        doctorBtn.setAttribute('aria-expanded', 'true');
        doctorBtn.classList.add('is-active');
      }
      if (
        typeof setPanelFullTab === 'function'
        && document.body
        && document.body.getAttribute('data-full-tab') !== 'bugs'
      ) {
        setPanelFullTab('bugs', { silent: true, skipAutoExpand: true, preserveScroll: false });
      }
      if (typeof syncFullGuardRailVisibility === 'function') syncFullGuardRailVisibility();
      if (typeof syncFullGuardActivePill === 'function') syncFullGuardActivePill();
      const hasExistingReport = box.style.display !== 'none' && Boolean(box.querySelector('[data-setup-doctor-body]'));
      if (hasExistingReport) {
        const rawPrevH = typeof uiMeasureLayoutHeight === 'function'
          ? uiMeasureLayoutHeight(box)
          : (box.getBoundingClientRect ? box.getBoundingClientRect().height : 0);
        const prevH = Number.isFinite(rawPrevH) ? Math.ceil(rawPrevH) : 0;
        if (prevH > 0) box.style.minHeight = prevH + 'px';
        box.classList.add('is-rescanning');
        const rescanBtn = box.querySelector('[data-action="loadSetupDoctor"]');
        if (rescanBtn) {
          rescanBtn.disabled = true;
          rescanBtn.textContent = L('↻ Анализ...', '↻ Scanning...');
        }
      } else {
        box.innerHTML = '<div class="setup-doctor-loading">' + L('Анализ стека и здоровья систем...', 'Analyzing project stack & runtime health...') + '</div>';
        if (typeof animateDisclosurePanel === 'function') {
          animateDisclosurePanel(box, true, {
            display: 'block',
            duration: 220,
            prevHeight: outgoingGuardH > 0 ? outgoingGuardH : undefined
          });
        } else {
          box.style.display = 'block';
        }
      }
      try {
        const [recSettled, healthSettled] = await Promise.allSettled([
          panelFetch('/api/setup-recommendations', { method: 'GET' }).then((r) => r.json()),
          panelFetch('/api/health-doctor', { method: 'GET' }).then((r) => r.json()),
        ]);
        if (loadSeq !== _setupDoctorLoadSeq || (typeof getPanelWorkspaceEpoch === 'function' && wsEpoch !== getPanelWorkspaceEpoch())) return;
        const data = recSettled.status === 'fulfilled' ? recSettled.value : { ok: false, error: L('Ошибка запроса Setup Doctor', 'Setup Doctor request failed') };
        const healthData = healthSettled.status === 'fulfilled' ? healthSettled.value : null;
        _lastHealthDoctorLog = [];
        const prevBoxH = typeof uiMeasureLayoutHeight === 'function'
          ? uiMeasureLayoutHeight(box)
          : (box.getBoundingClientRect ? box.getBoundingClientRect().height : 0);
        renderSetupDoctorReport(data, healthData, []);
        if (typeof animateDisclosurePanel === 'function' && box.style.display !== 'none' && prevBoxH > 0) {
          animateDisclosurePanel(box, true, { display: 'block', duration: 210, prevHeight: prevBoxH });
        }
      } catch {
        if (loadSeq !== _setupDoctorLoadSeq || (typeof getPanelWorkspaceEpoch === 'function' && wsEpoch !== getPanelWorkspaceEpoch())) return;
        renderSetupDoctorReport({ ok: false, error: L('Ошибка запроса Setup Doctor', 'Setup Doctor request failed') }, null, []);
      } finally {
        const releaseLock = function () {
          box.classList.remove('is-rescanning');
          box.style.minHeight = '';
        };
        if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
          window.requestAnimationFrame(releaseLock);
        } else {
          releaseLock();
        }
      }
    }

    function toggleSetupDoctor() {
      const box = document.getElementById('setupDoctorBox');
      if (!box) return;
      if (box.style.display !== 'none' && box.innerHTML.trim()) {
        closeSetupDoctor();
        return;
      }
      void loadSetupDoctor();
    }

    async function applySetupDoctorItem(kind) {
      if (!kind) return;
      const readWsEpoch = function () {
        return typeof getWsEpochSafe === 'function'
          ? getWsEpochSafe()
          : (typeof getPanelWorkspaceEpoch === 'function' ? getPanelWorkspaceEpoch() : 0);
      };
      const wsEpoch = readWsEpoch();
      const applyableKinds = new Set(['agentignore', 'design_md', 'gates_md']);
      try {
        flashStatus(L('Применение рекомендации Setup Doctor...', 'Applying Setup Doctor recommendation...'));
        const res = await panelFetch('/api/setup-recommendations/apply', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ kind: kind }),
        });
        if (wsEpoch !== readWsEpoch()) return;
        const data = await res.json();
        if (wsEpoch !== readWsEpoch()) return;
        if (res && res.ok && data && data.ok) {
          if (data.recommendation) renderSetupDoctorReport(data.recommendation);
          flashStatus((pickText(data, 'detail', 'detailEn', '') || L('Рекомендация применена', 'Recommendation applied')) + ' ✓');
          await refreshAll({ silent: true });
          if (wsEpoch !== readWsEpoch()) return;
          if (kind === 'gates_md') void refreshGatesStatus({ silent: true });
          const remHyg = Array.isArray(data.recommendation && data.recommendation.projectHygieneSuggestions)
            ? data.recommendation.projectHygieneSuggestions
            : [];
          const hasRemainingApplyable = remHyg.some(function (h) { return h && applyableKinds.has(h.kind); });
          if (kind === 'hook_profile' || !hasRemainingApplyable) {
            const reducedMotion = typeof window !== 'undefined' && typeof window.matchMedia === 'function' &&
              window.matchMedia('(prefers-reduced-motion: reduce)').matches;
            if (_setupDoctorAutoCloseTimer) clearTimeout(_setupDoctorAutoCloseTimer);
            if (reducedMotion) {
              closeSetupDoctor();
            } else {
              _setupDoctorAutoCloseTimer = setTimeout(function () {
                if (wsEpoch !== readWsEpoch()) return;
                closeSetupDoctor();
              }, 240);
            }
          }
        } else {
          flashStatus('Setup Doctor: ' + ((data && (pickText(data, 'detail', 'detailEn', '') || data.error)) || L('не удалось применить', 'failed to apply')));
        }
      } catch {
        if (wsEpoch !== readWsEpoch()) return;
        flashStatus(L('Ошибка применения рекомендации Setup Doctor', 'Error applying Setup Doctor recommendation'));
      }
    }

    function toggleSkillRegistryDrawer() {
      const drawer = document.getElementById('skillRegistryDrawer');
      if (!drawer) return;
      const open = drawer.style.display === 'none';
      if (typeof animateDisclosurePanel === 'function') {
        animateDisclosurePanel(drawer, open, { display: 'block', duration: 220 });
      } else {
        drawer.style.display = open ? 'block' : 'none';
      }
      if (open) {
        const inp = document.getElementById('extSkillSourceInput');
        if (inp && typeof inp.focus === 'function') {
          try { inp.focus({ preventScroll: true }); } catch { inp.focus(); }
        }
      }
    }

    async function searchExternalSkills() {
      const srcInp = document.getElementById('extSkillSourceInput');
      const resBox = document.getElementById('skillRegistryResults');
      const query = srcInp ? String(srcInp.value || '').trim() : '';
      if (resBox) {
        resBox.innerHTML = '<div>' + L('Поиск по локальному и внешнему каталогу...', 'Searching local and remote catalog...') + '</div>';
      }
      try {
        const res = await panelFetch('/api/skills/search', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ query: query, includeRemote: true, limit: 8 }),
        });
        const data = await res.json();
        if (!resBox) return;
        const locals = Array.isArray(data && data.localMatches) ? data.localMatches : [];
        const remotes = Array.isArray(data && data.remoteMatches) ? data.remoteMatches : [];
        if (locals.length === 0 && remotes.length === 0) {
          resBox.innerHTML = '<div>' + L('Совпадений не найдено.', 'No matches found.') +
            (data && data.offlineFallback ? L(' (Внешний каталог офлайн — можно ввести owner/repo вручную и нажать «Проверить и импортировать».)', ' (Remote catalog offline — enter owner/repo manually and click "Audit & import".)') : '') +
            '</div>';
          return;
        }
        let html = '';
        if (locals.length > 0) {
          html += '<div style="margin-bottom:4px;font-weight:600;color:var(--status-ok);">' + L('Локально установлено: ', 'Installed locally: ') +
            locals.slice(0, 6).map(function (m) { return '<code>' + escapeHtml(m.slug || m.id || m.name) + '</code>'; }).join(', ') +
            '</div>';
        }
        if (remotes.length > 0) {
          html += remotes.slice(0, 6).map(function (m) {
            const btn = m.sourceRepo
              ? '<button type="button" class="win-btn" style="padding:1px 6px;font-size:10px;flex-shrink:0;" data-action="importExternalSkill" data-source="' +
                escapeHtml(m.sourceRepo) + '" data-slug="' + escapeHtml(m.slug || '') + '">' +
                (m.alreadyInstalled ? L('Обновить', 'Update') : L('Импорт', 'Import')) + '</button>'
              : '';
            return '<div class="pitfall-item" style="justify-content:space-between;align-items:center;gap:6px;flex-wrap:wrap;">' +
              '<span style="min-width:0;flex:1 1 150px;"><strong>' + escapeHtml(m.slug || m.name) + '</strong>' +
              (m.sourceRepo ? ' · <code>' + escapeHtml(m.sourceRepo) + '</code>' : '') +
              (m.description ? (' — ' + escapeHtml(m.description.slice(0, 90))) : '') +
              '</span>' + btn + '</div>';
          }).join('');
        }
        if (data && data.offlineFallback) {
          html += '<div style="color:var(--text-sub);font-size:10px;margin-top:2px;">' + L('Внешний реестр недоступен (offline fallback).', 'Remote registry unavailable (offline fallback).') + '</div>';
        }
        resBox.innerHTML = html;
        flashStatus(L('Поиск навыков завершён ✓', 'Skill search complete ✓'));
      } catch {
        if (resBox) resBox.innerHTML = '<div style="color:var(--status-warn);">' + L('Ошибка поиска по каталогу навыков', 'Error searching skill catalog') + '</div>';
      }
    }

    async function importExternalSkill(sourceArg, slugArg) {
      const srcInp = document.getElementById('extSkillSourceInput');
      const slugInp = document.getElementById('extSkillSlugInput');
      const resBox = document.getElementById('skillRegistryResults');
      const source = String(sourceArg || (srcInp && srcInp.value) || '').trim();
      let slug = String(slugArg || (slugInp && slugInp.value) || '').trim();
      if (!slug && source) {
        const parts = source.replace(/\\/g, '/').replace(/\/+$/, '').split('/').filter(Boolean);
        slug = (parts[parts.length - 1] || '').toLowerCase().replace(/[^a-z0-9-_]/g, '-').replace(/^-+|-+$/g, '');
      }
      if (!source || !slug) {
        flashStatus(L('Укажите источник (owner/repo или локальную папку) и slug навыка', 'Specify source (owner/repo or local folder) and skill slug'));
        return;
      }
      if (resBox) resBox.innerHTML = '<div>' + L('Карантинная проверка AgentShield для ', 'AgentShield quarantine audit for ') + '<code>' + escapeHtml(slug) + '</code>...</div>';
      try {
        const res = await panelFetch('/api/skills/import', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ source: source, slug: slug }),
        });
        const data = await res.json();
        if (data && data.installed) {
          if (Array.isArray(data.skills)) {
            renderSkills(data.skills, (currentState && currentState.skillModes) || {});
          }
          if (resBox) {
            resBox.innerHTML = '<div style="color:var(--status-ok);">' + L('✓ Навык ', '✓ Skill ') + '<code>' + escapeHtml(data.slug || slug) + '</code>' + L(' прошёл карантин AgentShield и установлен.', ' passed AgentShield quarantine and was installed.') + '</div>';
          }
          flashStatus(L('Навык ', 'Skill ') + (data.slug || slug) + L(' импортирован ✓', ' imported ✓'));
          await refreshAll({ silent: true });
        } else {
          const reasons = Array.isArray(data && data.reasons) ? data.reasons : [];
          const msg = (data && data.securityBlocked ? L('Заблокировано AgentShield: ', 'Blocked by AgentShield: ') : L('Импорт отклонён: ', 'Import rejected: ')) +
            (reasons.length ? reasons.slice(0, 3).join('; ') : ((data && data.error) || L('не прошёл проверку', 'failed audit')));
          if (resBox) resBox.innerHTML = '<div style="color:var(--status-warn);">' + escapeHtml(msg) + '</div>';
          flashStatus(L('Импорт навыка отклонён', 'Skill import rejected'));
        }
      } catch {
        if (resBox) resBox.innerHTML = '<div style="color:var(--status-warn);">' + L('Ошибка карантинного импорта навыка', 'Skill quarantine import error') + '</div>';
      }
    }

    function renderSessionEpisodesData(items) {
      const box = document.getElementById('sessionEpisodesContainer');
      if (!box) return;
      const list = Array.isArray(items) ? items : [];
      _lastSessionEpisodesData = list;
      if (list.length === 0) {
        box.innerHTML = '<div style="color:var(--text-sub);padding:2px;">' + L('Пока нет записанных эпизодов прошлых сессий.', 'No recorded session episodes yet.') + '</div>';
        return;
      }
      box.innerHTML = list.map(function (ep) {
        const filesStr = Array.isArray(ep.files) && ep.files.length ? (' · ' + ep.files.slice(0, 2).join(', ')) : '';
        return '<div class="pitfall-item"><span class="pitfall-bullet">•</span><span style="min-width:0;word-break:break-word;"><strong>[' +
          escapeHtml((ep.date || '') + ' · ' + (ep.kind || 'session')) + ']</strong> ' +
          escapeHtml((ep.title || ep.shortId || '') + filesStr) + '</span></div>';
      }).join('');
    }

    async function loadSessionEpisodes() {
      const wsEpoch = typeof getPanelWorkspaceEpoch === 'function' ? getPanelWorkspaceEpoch() : 0;
      const box = document.getElementById('sessionEpisodesContainer');
      if (!box) return;
      box.innerHTML = '<div style="color:var(--text-sub);padding:2px;">' + L('Загрузка эпизодов памяти...', 'Loading memory episodes...') + '</div>';
      if (typeof animateDisclosurePanel === 'function') {
        animateDisclosurePanel(box, true, { display: 'block', duration: 210 });
      } else {
        box.style.display = 'block';
      }
      try {
        const res = await panelFetch('/api/knowledge/episodes?limit=12', { method: 'GET' });
        if (typeof getPanelWorkspaceEpoch === 'function' && wsEpoch !== getPanelWorkspaceEpoch()) return;
        const data = await res.json();
        if (typeof getPanelWorkspaceEpoch === 'function' && wsEpoch !== getPanelWorkspaceEpoch()) return;
        const items = Array.isArray(data && data.items) ? data.items : [];
        if (data && data.stats) renderKnowledgeHub(undefined, undefined, data.stats);
        const prevH = typeof uiMeasureLayoutHeight === 'function'
          ? uiMeasureLayoutHeight(box)
          : (box.getBoundingClientRect ? box.getBoundingClientRect().height : 0);
        renderSessionEpisodesData(items);
        if (typeof animateDisclosurePanel === 'function' && prevH > 0) {
          animateDisclosurePanel(box, true, { display: 'block', duration: 210, prevHeight: prevH });
        }
        if (items.length > 0) {
          flashStatus(L('Загружено эпизодов памяти: ', 'Loaded memory episodes: ') + items.length + ' ✓');
        }
      } catch {
        if (typeof getPanelWorkspaceEpoch === 'function' && wsEpoch !== getPanelWorkspaceEpoch()) return;
        box.innerHTML = '<div style="color:var(--status-warn);padding:2px;">' + L('Ошибка загрузки эпизодов памяти', 'Error loading memory episodes') + '</div>';
      }
    }

    function renderGatesStatusData(data) {
      const badge = document.getElementById('gatesStatusBadge');
      if (!badge || !data) return;
      _lastGatesData = data;
      if (data.exists === false) {
        badge.textContent = L('GATES.md: файл не создан', 'GATES.md: not created');
        badge.style.color = 'var(--text-sub)';
      } else {
        badge.textContent = 'GATES.md: ' + Number(data.metCount || 0) + '/' + Number(data.total || 0) + L(' выполнено', ' met');
        badge.style.color = Number(data.unmetCount || 0) > 0 ? 'var(--status-warn)' : 'var(--status-ok)';
      }
    }

    async function refreshGatesStatus(opts) {
      const wsEpoch = typeof getPanelWorkspaceEpoch === 'function' ? getPanelWorkspaceEpoch() : 0;
      const silent = Boolean(opts && opts.silent);
      const badge = document.getElementById('gatesStatusBadge');
      if (!badge) return;
      try {
        const res = await panelFetch('/api/gates', { method: 'GET' });
        if (typeof getPanelWorkspaceEpoch === 'function' && wsEpoch !== getPanelWorkspaceEpoch()) return;
        const data = await res.json();
        if (typeof getPanelWorkspaceEpoch === 'function' && wsEpoch !== getPanelWorkspaceEpoch()) return;
        if (res && res.ok && data && data.ok) {
          renderGatesStatusData(data);
          if (!silent) flashStatus(L('Статус GATES.md обновлён ✓', 'GATES.md status updated ✓'));
        }
      } catch {
        if (typeof getPanelWorkspaceEpoch === 'function' && wsEpoch !== getPanelWorkspaceEpoch()) return;
        if (!silent) flashStatus(L('Ошибка проверки GATES.md', 'Error checking GATES.md'));
      }
    }

    async function initGatesMd() {
      const readWsEpoch = function () {
        return typeof getWsEpochSafe === 'function'
          ? getWsEpochSafe()
          : (typeof getPanelWorkspaceEpoch === 'function' ? getPanelWorkspaceEpoch() : 0);
      };
      const wsEpoch = readWsEpoch();
      try {
        const res = await panelFetch('/api/gates', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({}),
        });
        if (wsEpoch !== readWsEpoch()) return;
        const data = await res.json();
        if (wsEpoch !== readWsEpoch()) return;
        if (res && res.ok && data && data.ok) {
          renderGatesStatusData(Object.assign({ exists: true, unmetCount: 0 }, data));
          flashStatus(L('Журнал GATES.md готов ✓', 'GATES.md created ✓'));
        } else {
          flashStatus('GATES.md: ' + ((data && data.error) || L('ошибка создания', 'creation error')));
        }
      } catch {
        if (wsEpoch !== readWsEpoch()) return;
        flashStatus(L('Ошибка создания GATES.md', 'Error creating GATES.md'));
      }
    }

    function syncGraphDebtButtonsActiveState(kind) {
      const btnGraph = document.querySelector('[data-action="loadGraphifyOverview"]');
      const btnDebt = document.querySelector('[data-action="loadShortcutDebt"]');
      const isGraph = kind === 'graph';
      const isDebt = kind === 'debt';
      if (btnGraph) {
        btnGraph.classList.toggle('active', isGraph);
        btnGraph.setAttribute('aria-expanded', isGraph ? 'true' : 'false');
      }
      if (btnDebt) {
        btnDebt.classList.toggle('active', isDebt);
        btnDebt.setAttribute('aria-expanded', isDebt ? 'true' : 'false');
      }
      if (typeof syncAllSlidingPillsNow === 'function') {
        syncAllSlidingPillsNow();
      }
    }

    function closeGraphDebtDrawer() {
      _graphDebtReqSeq++;
      const drawer = document.getElementById('graphDebtDrawer');
      _lastGraphDebtKind = '';
      syncGraphDebtButtonsActiveState('');
      if (!drawer) return;
      if (typeof animateDisclosurePanel === 'function') {
        animateDisclosurePanel(drawer, false, { duration: 190 });
      } else {
        drawer.style.display = 'none';
      }
    }

    function renderGraphifyData(data) {
      const drawer = document.getElementById('graphDebtDrawer');
      const badge = document.getElementById('graphDebtStatusBadge');
      if (!drawer || !data) return;
      _lastGraphifyData = data;
      _lastGraphDebtKind = 'graph';
      syncGraphDebtButtonsActiveState('graph');
      const warmth = data.cacheWarmth || {};
      const warmthLabel = warmth.status === 'warm'
        ? (L('Кэш тёплый (', 'Cache warm (') + Number(warmth.remainingSeconds || 0) + L('с)', 's)'))
        : warmth.status === 'cooling'
          ? (L('Кэш остывает (', 'Cache cooling (') + Number(warmth.remainingSeconds || 0) + L('с)', 's)'))
          : L('Кэш холодный', 'Cache cold');
      const reuse = data.reuse || {};
      const reuseLabel = reuse.reusePct !== null && reuse.reusePct !== undefined
        ? ('Reuse: ' + Number(reuse.reusePct) + '% (' + Number(reuse.reusedCount || 0) + L(' исп. / ', ' used / ') + Number(reuse.newCount || 0) + L(' нов.)', ' new)'))
        : 'Reuse: —';
      if (badge) {
        badge.textContent = 'Q=' + Number(data.modularityQ || 0) + ' · ' + Number((data.clusters || []).length) + L(' класт. · ', ' clust. · ') + reuseLabel;
        badge.style.color = '';
      }
      const clustersHtml = (data.clusters || []).slice(0, 6).map(function (c) {
        const wPct = Math.min(100, Math.max(14, Math.round((Number(c.size || 1) / Math.max(1, Number(data.fileCount || 1))) * 100)));
        return '<div style="margin-bottom:4px;">' +
          '<div style="display:flex;justify-content:space-between;gap:6px;">' +
            '<strong>' + escapeHtml(c.label || c.id) + '</strong>' +
            '<span style="color:var(--text-sub);">' + Number(c.size || 0) + L(' ф. · hub: ', ' f. · hub: ') + escapeHtml((c.hubFile || '').split('/').pop()) + '</span>' +
          '</div>' +
          '<div style="height:4px;background:var(--border-subtle);border-radius:var(--r-xs);overflow:hidden;margin-top:2px;">' +
            '<div style="height:100%;width:' + wPct + '%;background:var(--accent-cyan);"></div>' +
          '</div>' +
        '</div>';
      }).join('');
      const godsHtml = (data.godNodes || []).slice(0, 4).map(function (g) {
        return '<span class="swarm-pill idle" style="margin:1px 3px 1px 0;">[HUB] ' + escapeHtml(g.file) + ' (in:' + Number(g.inDegree || 0) + ')</span>';
      }).join('');
      const bridgesHtml = (data.bridges || []).slice(0, 4).map(function (b) {
        const confTone = b.confidence === 'AMBIGUOUS' ? 'var(--status-warn)' : 'var(--accent-cyan)';
        return '<div style="margin-top:2px;word-break:break-word;">' +
          '<span style="color:' + confTone + ';font-weight:600;">[' + escapeHtml(b.confidence || 'EXTRACTED') + ']</span> ' +
          escapeHtml(b.fromFile + ':L' + (b.callSiteLine || 1) + ' → ' + b.toFile + (b.toSymbol ? '#' + b.toSymbol : '')) +
        '</div>';
      }).join('');
      const closeBtnHtml = '<button type="button" class="win-btn gd-mini-btn win-btn-icon" data-action="closeGraphDebtDrawer" aria-label="' + L('Свернуть карточку', 'Collapse drawer') + '" title="' + L('Свернуть карточку', 'Collapse drawer') + '">✕</button>';
      drawer.innerHTML =
        '<div style="display:flex;justify-content:space-between;align-items:center;gap:6px;margin-bottom:6px;color:var(--text-sub);">' +
          '<div style="display:flex;justify-content:space-between;flex-wrap:wrap;gap:4px;flex:1;min-width:0;">' +
            '<span>' + escapeHtml(warmthLabel) + '</span>' +
            '<span>' + escapeHtml(reuseLabel) + ' · ' + escapeHtml(data.topologyHash || '') + '</span>' +
          '</div>' +
          closeBtnHtml +
        '</div>' +
        (godsHtml ? '<div style="margin-bottom:6px;">' + godsHtml + '</div>' : '') +
        (clustersHtml || '<div style="color:var(--text-sub);">' + L('Кластеры не обнаружены', 'No clusters detected') + '</div>') +
        (bridgesHtml ? '<div style="margin-top:6px;border-top:1px solid var(--border-subtle);padding-top:4px;"><strong>' + L('Межкластерные мосты:', 'Cross-cluster bridges:') + '</strong>' + bridgesHtml + '</div>' : '');
    }

    async function loadGraphifyOverview(opts) {
      const wsEpoch = typeof getPanelWorkspaceEpoch === 'function' ? getPanelWorkspaceEpoch() : 0;
      const drawer = document.getElementById('graphDebtDrawer');
      if (!drawer) return;
      if (!(opts && opts.force) && drawer.style.display !== 'none' && _lastGraphDebtKind === 'graph') {
        closeGraphDebtDrawer();
        return;
      }
      const reqSeq = ++_graphDebtReqSeq;
      _lastGraphDebtKind = 'graph';
      syncGraphDebtButtonsActiveState('graph');
      drawer.innerHTML = '<div style="color:var(--text-sub);">' + L('Построение графа архитектуры Graphify v2...', 'Building Graphify v2 architecture graph...') + '</div>';
      if (typeof animateDisclosurePanel === 'function') {
        animateDisclosurePanel(drawer, true, { display: 'block', duration: 210 });
      } else {
        drawer.style.display = 'block';
      }
      try {
        const res = await panelFetch('/api/graph', { method: 'GET' });
        if (reqSeq !== _graphDebtReqSeq || (typeof getPanelWorkspaceEpoch === 'function' && wsEpoch !== getPanelWorkspaceEpoch())) return;
        const data = await res.json();
        if (reqSeq !== _graphDebtReqSeq || (typeof getPanelWorkspaceEpoch === 'function' && wsEpoch !== getPanelWorkspaceEpoch())) return;
        if (!res || !res.ok || !data || !data.ok) {
          drawer.innerHTML = '<div style="color:var(--status-warn);">' + L('Граф недоступен: ', 'Graph unavailable: ') + escapeHtml((data && data.error) || L('ошибка', 'error')) + '</div>';
          return;
        }
        const prevH = typeof uiMeasureLayoutHeight === 'function'
          ? uiMeasureLayoutHeight(drawer)
          : (drawer.getBoundingClientRect ? drawer.getBoundingClientRect().height : 0);
        renderGraphifyData(data);
        if (typeof animateDisclosurePanel === 'function' && prevH > 0) {
          animateDisclosurePanel(drawer, true, { display: 'block', duration: 210, prevHeight: prevH });
        }
        flashStatus(L('Карта архитектуры Graphify v2 обновлена ✓', 'Graphify v2 architecture map updated ✓'));
      } catch {
        if (reqSeq !== _graphDebtReqSeq || (typeof getPanelWorkspaceEpoch === 'function' && wsEpoch !== getPanelWorkspaceEpoch())) return;
        drawer.innerHTML = '<div style="color:var(--status-warn);">' + L('Ошибка загрузки графа архитектуры', 'Error loading architecture graph') + '</div>';
      }
    }

    function renderShortcutDebtData(data) {
      const drawer = document.getElementById('graphDebtDrawer');
      const badge = document.getElementById('graphDebtStatusBadge');
      if (!drawer || !data) return;
      _lastShortcutDebtData = data;
      _lastGraphDebtKind = 'debt';
      syncGraphDebtButtonsActiveState('debt');
      const items = Array.isArray(data.items) ? data.items : [];
      if (badge) {
        badge.textContent = L('Техдолг shortcut: ', 'Shortcut debt: ') + items.length + ' (no-trigger: ' + Number(data.noTriggerCount || 0) + ')';
        badge.style.color = Number(data.noTriggerCount || 0) > 0 ? 'var(--status-warn)' : 'var(--status-ok)';
      }
      const closeBtnHtml = '<button type="button" class="win-btn gd-mini-btn win-btn-icon" data-action="closeGraphDebtDrawer" aria-label="' + L('Свернуть карточку', 'Collapse drawer') + '" title="' + L('Свернуть карточку', 'Collapse drawer') + '">✕</button>';
      if (items.length === 0) {
        drawer.innerHTML =
          '<div style="display:flex;justify-content:space-between;align-items:center;gap:6px;">' +
            '<span>' + escapeHtml(L(
              '✓ Осознанный техдолг (shortcut:) не обнаружен. Чистый реестр (' + Number(data.scannedFiles || 0) + ' файлов).',
              '✓ No deliberate shortcut: debt found. Clean ledger (' + Number(data.scannedFiles || 0) + ' files).'
            )) + '</span>' +
            closeBtnHtml +
          '</div>';
        return;
      }
      const rowsHtml = items.slice(0, 25).map(function (it) {
        const warnTag = it.rotRisk ? ' <strong style="color:var(--status-warn);">[no-trigger]</strong>' : '';
        const upg = it.upgradeTrigger ? (' · <em>' + escapeHtml(it.upgradeTrigger) + '</em>') : '';
        return '<div class="pitfall-item"><span class="pitfall-bullet">•</span><span style="min-width:0;word-break:break-word;">' +
          '<strong>' + escapeHtml(it.file + ':' + it.line) + '</strong> — ' + escapeHtml(it.ceiling || '') + upg + warnTag +
        '</span></div>';
      }).join('');
      drawer.innerHTML =
        '<div style="display:flex;justify-content:space-between;align-items:center;gap:6px;margin-bottom:4px;color:var(--text-sub);">' +
          '<span>' + escapeHtml(L('Найдено меток shortcut: ', 'Shortcut markers found: ') + items.length) + '</span>' +
          closeBtnHtml +
        '</div>' +
        rowsHtml;
    }

    async function loadShortcutDebt(opts) {
      const wsEpoch = typeof getPanelWorkspaceEpoch === 'function' ? getPanelWorkspaceEpoch() : 0;
      const drawer = document.getElementById('graphDebtDrawer');
      if (!drawer) return;
      if (!(opts && opts.force) && drawer.style.display !== 'none' && _lastGraphDebtKind === 'debt') {
        closeGraphDebtDrawer();
        return;
      }
      const reqSeq = ++_graphDebtReqSeq;
      _lastGraphDebtKind = 'debt';
      syncGraphDebtButtonsActiveState('debt');
      drawer.innerHTML = '<div style="color:var(--text-sub);">' + L('Сканирование меток техдолга shortcut:...', 'Scanning shortcut: tech debt markers...') + '</div>';
      if (typeof animateDisclosurePanel === 'function') {
        animateDisclosurePanel(drawer, true, { display: 'block', duration: 210 });
      } else {
        drawer.style.display = 'block';
      }
      try {
        const res = await panelFetch('/api/debt', { method: 'GET' });
        if (reqSeq !== _graphDebtReqSeq || (typeof getPanelWorkspaceEpoch === 'function' && wsEpoch !== getPanelWorkspaceEpoch())) return;
        const data = await res.json();
        if (reqSeq !== _graphDebtReqSeq || (typeof getPanelWorkspaceEpoch === 'function' && wsEpoch !== getPanelWorkspaceEpoch())) return;
        if (!res || !res.ok || !data || !data.ok) {
          drawer.innerHTML = '<div style="color:var(--status-warn);">' + L('Ошибка сканирования техдолга', 'Error scanning tech debt') + '</div>';
          return;
        }
        const prevH = typeof uiMeasureLayoutHeight === 'function'
          ? uiMeasureLayoutHeight(drawer)
          : (drawer.getBoundingClientRect ? drawer.getBoundingClientRect().height : 0);
        renderShortcutDebtData(data);
        if (typeof animateDisclosurePanel === 'function' && prevH > 0) {
          animateDisclosurePanel(drawer, true, { display: 'block', duration: 210, prevHeight: prevH });
        }
        const items = Array.isArray(data.items) ? data.items : [];
        if (items.length === 0) {
          flashStatus(L('Техдолг shortcut: 0 меток ✓', 'Shortcut debt: 0 markers ✓'));
        } else {
          flashStatus(L('Найдено меток shortcut: ', 'Found shortcut markers: ') + items.length + ' ✓');
        }
      } catch {
        if (reqSeq !== _graphDebtReqSeq || (typeof getPanelWorkspaceEpoch === 'function' && wsEpoch !== getPanelWorkspaceEpoch())) return;
        drawer.innerHTML = '<div style="color:var(--status-warn);">' + L('Ошибка чтения реестра техдолга', 'Error reading tech debt ledger') + '</div>';
      }
    }
