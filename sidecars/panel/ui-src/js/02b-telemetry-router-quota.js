    // =========================================================================
    // 02b. TELEMETRY — ROUTER, SWARM, QUOTA, ROI, BAYESIAN & HOOK PRESETS
    // =========================================================================

    function getSwarmModeLabel(modeKey) {
      const map = {
        auto_xl: L('Авто XL', 'Auto XL'),
        aggressive_l: L('Командный L+', 'Team L+'),
        auto_all: L('Авто все', 'Auto All'),
        always_ask: L('Спрашивать', 'Ask'),
        manual_only: L('По /swarm', 'On /swarm'),
        off: L('Рой выкл', 'Swarm Off')
      };
      return map[modeKey] || L('Авто XL', 'Auto XL');
    }

    function getSwarmTierHint(tierKey) {
      const map = {
        helium_auto: L(
          'авторы правок автоматически сядут на быстрый Gemini Helium (-40% токенов) в ветках share',
          'workers automatically code on fast Gemini Helium (-40% output tokens) in share workspaces'
        ),
        hydrogen_auto: L(
          'авторы правок автоматически сядут на совместимый Gemini 4 Hydrogen в ветках share',
          'workers automatically code on legacy Gemini 4 Hydrogen in share workspaces'
        ),
        neon_auto: L(
          'авторы правок будут работать на мощной кодинг-модели Gemini 4 Neon в ветках share',
          'workers code on Gemini 4 Neon in share workspaces'
        ),
        carbon_auto: L(
          'авторы правок будут работать на старшем архитекторе Gemini 4 Carbon в ветках share',
          'workers code on flagship architect Gemini 4 Carbon in share workspaces'
        ),
        inherit: L(
          'все воркеры Роя будут наследовать выбранную в селекторе модель',
          'all Swarm workers inherit the currently selected chat model'
        )
      };
      return map[tierKey] || map.helium_auto;
    }

    function renderSwarmTelemetry(sw, s) {
      const dotEl = document.getElementById('swarmStatusDot');
      const headEl = document.getElementById('swarmStatusHeadline');
      const badgeEl = document.getElementById('swarmStatusBadge');
      const detailsEl = document.getElementById('swarmStatusDetails');
      const chipsBar = document.getElementById('swarmMembersBar');
      if (!dotEl || !headEl || !badgeEl || !detailsEl || !chipsBar) return;

      const activeSub = s && s.subscriptionTier === 'ultra' ? 'ultra' : 'pro';
      const modeKey = (s && s.swarmMode) ? s.swarmMode : 'auto_xl';
      const rawTierKey = (s && s.swarmWorkerTier) ? s.swarmWorkerTier : 'helium_auto';
      const tierKey = activeSub === 'pro' && rawTierKey === 'carbon_auto'
        ? 'neon_auto'
        : (rawTierKey === 'helium_auto' || rawTierKey === 'hydrogen_auto' || rawTierKey === 'neon_auto' || rawTierKey === 'carbon_auto' || rawTierKey === 'inherit' ? rawTierKey : 'helium_auto');
      const tierHint = getSwarmTierHint(tierKey);
      const isSwarmActive = Boolean(sw && sw.active && sw.totalSpawned > 0);
      const topSwarmCnt = document.getElementById('behaviorTopCountSwarm');
      if (topSwarmCnt) {
        topSwarmCnt.textContent = isSwarmActive ? String(sw.activeWorkers || sw.totalSpawned || '') : '';
      }

      if (isSwarmActive) {
        dotEl.className = 'swarm-dot active';
        const titlePart = sw.title ? (L('«', '"') + sw.title + L('»', '"')) : L('Активный Рой', 'Active Swarm');
        headEl.textContent = titlePart + L(' · В строю: ', ' · Active: ') + sw.activeWorkers + L(' из ', ' of ') + sw.totalSpawned;
        badgeEl.className = 'swarm-pill';
        const fastLabel = (sw.heliumWorkers > 0)
          ? ('Helium: ' + sw.heliumWorkers + (sw.hydrogenWorkers > 0 ? (' · Hydrogen: ' + sw.hydrogenWorkers) : ''))
          : ('Hydrogen: ' + (sw.hydrogenWorkers || 0));
        const neonPart = (sw.neonWorkers > 0) ? (' · Neon: ' + sw.neonWorkers) : '';
        badgeEl.textContent = fastLabel + neonPart + L(' · Проверок: ', ' · Verifiers: ') + (sw.verifiers || 0);

        const extras = [];
        extras.push(L('Авторов: ', 'Authors: ') + (sw.authors || 0));
        if (sw.verifiers > 0) extras.push(L('Ревизоров: ', 'Verifiers: ') + sw.verifiers);
        if (sw.supportWorkers > 0) extras.push(L('Монитор/Обзор: ', 'Monitor/Overview: ') + sw.supportWorkers);
        if (sw.channelsCount > 0) extras.push(L('Каналов: #', 'Channels: #') + sw.channelsCount);
        if (sw.modelSwitches > 0) extras.push(L('Смен модели (квота): ', 'Model switches (quota): ') + sw.modelSwitches);
        if (sw.boardPosts > 0) extras.push(L('Сообщений на доске: ', 'Board posts: ') + sw.boardPosts);
        detailsEl.textContent = extras.join(' · ');

        const aliveMembers = Array.isArray(sw.members) ? sw.members.filter((m) => m && m.alive) : [];
        if (aliveMembers.length > 0) {
          chipsBar.style.display = 'flex';
          chipsBar.innerHTML = aliveMembers.slice(0, 10).map((m) => {
            const cls = m.role === 'verifier' ? 'swarm-chip verifier' : ((m.isHelium || m.isHydrogen) ? 'swarm-chip hydrogen' : (m.isNeon ? 'swarm-chip neon' : 'swarm-chip'));
            const wsBadge = m.workspace === 'share' ? ' [share]' : '';
            return '<span class="' + cls + '" title="' + L('Модель: ', 'Model: ') + escapeHtml(m.model || 'inherit') + '">@' + escapeHtml(m.name) + wsBadge + '</span>';
          }).join('');
        } else {
          chipsBar.style.display = 'none';
          chipsBar.innerHTML = '';
        }
      } else {
        dotEl.className = 'swarm-dot';
        badgeEl.className = 'swarm-pill idle';
        badgeEl.textContent = modeKey === 'off' ? L('Откл.', 'Off') : L('Дежурный', 'Standby');
        chipsBar.style.display = 'none';
        chipsBar.innerHTML = '';

        const shortTier = tierKey === 'neon_auto'
          ? 'Neon'
          : (tierKey === 'carbon_auto'
              ? 'Carbon'
              : (tierKey === 'inherit'
                  ? L('модель чата', 'chat model')
                  : (tierKey === 'hydrogen_auto' ? 'Hydrogen' : 'Helium')));
        if (modeKey === 'off') {
          headEl.textContent = L('Командный Рой отключён', 'Agent Swarm disabled');
          detailsEl.textContent = L(
            'Одиночный агент или Оркестратор без доски Роя',
            'Single agent or Orchestrator without Swarm board'
          );
        } else if (modeKey === 'manual_only') {
          headEl.textContent = L('Дежурный режим · Запуск только вручную (/swarm)', 'Standby mode · Manual trigger only (/swarm)');
          detailsEl.textContent = L(
            'Запуск только по команде /swarm · страховка квот активна',
            'Manual /swarm trigger only · quota failover ready'
          );
        } else if (modeKey === 'always_ask') {
          headEl.textContent = L('Режим с подтверждением на задачах L и XL', 'Ask before spawning on L and XL tasks');
          detailsEl.textContent = L('Спрашивает запуск Роя на L–XL · воркеры: ', 'Asks before spawning on L–XL · workers: ') + shortTier;
        } else if (modeKey === 'auto_all') {
          headEl.textContent = L('Максимальный Рой: подключается на многомодульных задачах', 'Max Swarm: enabled on multi-module tasks');
          detailsEl.textContent = L('Авто-Рой на всех S–XL · воркеры: ', 'Auto Swarm on S–XL · workers: ') + shortTier;
        } else if (modeKey === 'aggressive_l') {
          headEl.textContent = L('Готов к запуску на многофайловых задачах (L и XL)', 'Ready for multi-file tasks (L and XL)');
          detailsEl.textContent = L('Авто-Рой на L–XL (3+ файлов) · воркеры: ', 'Auto Swarm on L–XL (3+ files) · workers: ') + shortTier;
        } else {
          headEl.textContent = L('Адаптивный режим: бережёт квоту на S/M/L, включает Рой на XL', 'Adaptive mode: saves quota on S/M/L, enables Swarm on XL');
          detailsEl.textContent = L('S/M/L одиночно · XL (4+ мод.) Рой на ', 'S/M/L solo · XL (4+ mod.) Swarm on ') + shortTier;
        }
      }
    }

    function syncSwarmHeaderPills(t, s) {
      const st = s || currentState || {};
      const badgeEl = document.getElementById('swarmStatusBadge');
      if (badgeEl) {
        const sw = t ? t.swarm : null;
        const modeKey = st.swarmMode ? st.swarmMode : 'auto_xl';
        const isSwarmActive = Boolean(sw && sw.active && sw.totalSpawned > 0);
        if (isSwarmActive) {
          badgeEl.className = 'swarm-pill';
          const fastLabel = (sw.heliumWorkers > 0)
            ? ('Helium: ' + sw.heliumWorkers + (sw.hydrogenWorkers > 0 ? (' · Hydrogen: ' + sw.hydrogenWorkers) : ''))
            : ('Hydrogen: ' + (sw.hydrogenWorkers || 0));
          const neonPart = (sw.neonWorkers > 0) ? (' · Neon: ' + sw.neonWorkers) : '';
          badgeEl.textContent = fastLabel + neonPart + L(' · Проверок: ', ' · Verifiers: ') + (sw.verifiers || 0);
        } else {
          badgeEl.className = 'swarm-pill idle';
          badgeEl.textContent = modeKey === 'off' ? L('Откл.', 'Off') : L('Дежурный', 'Standby');
        }
      }
    }

    function setStatsTooltip(el, text) {
      if (!el) return;
      if (typeof setTooltipTitle === 'function') {
        setTooltipTitle(el, text);
      } else {
        el.title = String(text == null ? '' : text);
      }
    }

    function formatComboModelHuman(raw) {
      const s = String(raw || '').trim().toLowerCase();
      if (!s || s === 'ready') return 'Helium';
      if (s.includes('local_ollama') || s.includes('ollama')) return L('Локальная GPU', 'Local GPU');
      if (s.includes('orchestrator_carbon')) return 'Orch · Carbon';
      if (s.includes('orchestrator_neon') || s === 'orchestrator') return 'Orch · Neon';
      if (s.includes('helium')) return 'Helium';
      if (s.includes('hydrogen')) return 'Hydrogen';
      if (s.includes('neon')) return 'Neon';
      if (s.includes('carbon')) return 'Carbon';
      if (s.includes('claude') && s.includes('opus')) return 'Claude Opus';
      if (s.includes('claude') && s.includes('sonnet')) return 'Claude Sonnet';
      return String(raw);
    }

    function setStatsU3Lens() {
      _statsU3Lens = 'economy';
      const ecoPane = document.getElementById('statsU3EconomyPane');
      if (ecoPane) ecoPane.style.display = 'flex';
      renderRoiTimeline(_lastRoiTimeline, _lastQuotaPacerSnap, false);
    }

    function renderTelemetry(t) {
      if (!t) return;
      _lastTelemetrySnapshot = t;
      const ac = t.activeChat || null;
      const savedTotalEl = document.getElementById('metricTotalSaved');
      const topSavingsGroup = document.getElementById('u3TopSavingsGroup');
      const bk = t.savingsBreakdown || {};
      const ramSaved = Number(bk.ram ?? t.ramSavedTokens ?? 0);
      const cpuSaved = Number(bk.cpu ?? t.cpuSavedTokens ?? 0);
      const gpuSaved = Number(bk.gpu ?? t.gpuSavedTokens ?? 0);
      const localSavedTotal = Number(t.totalSavedTokens ?? (ramSaved + cpuSaved + gpuSaved));
      if (savedTotalEl) {
        savedTotalEl.textContent = '~' + formatK(localSavedTotal) + L(' ток.', ' tok');
      }
      const totalChats = Number(t.totalChats || 0);
      const totalSteps = Number(t.steps || 0);
      const ctxTokens = Number((ac && ac.lastContextTokens) || t.lastContextTokens || 0);
      const ctxCap = Number(t.compactionThresholdTokens || 180000);
      const ctxPct = ctxCap > 0 ? Math.min(100, Math.round((ctxTokens / ctxCap) * 100)) : 0;
      const totalTip =
        L('Сэкономлено локально: ~', 'Local savings: ~') + formatExactInt(localSavedTotal) + L(' ток. ', ' tok ') +
        '(RAM ~' + formatExactInt(ramSaved) +
        ' + CPU ~' + formatExactInt(cpuSaved) +
        ' + GPU ~' + formatExactInt(gpuSaved) + '). ' +
        L('Охват: ', 'Coverage: ') + totalChats + L(' чатов · ', ' chats · ') + totalSteps + L(' шагов. ', ' steps. ') +
        L('Контекст текущего чата: ', 'Active chat context: ') + formatK(ctxTokens) + ' / ' + formatK(ctxCap) + ' (' + ctxPct + '%).';
      setStatsTooltip(topSavingsGroup || savedTotalEl, totalTip);

      const setBkCell = (id, val) => {
        const el = document.getElementById(id);
        if (el) el.textContent = formatK(val || 0);
      };
      setBkCell('metricSavedRamVal', ramSaved);
      setBkCell('metricSavedCpuVal', cpuSaved);
      setBkCell('metricSavedGpuVal', gpuSaved);

      const ops = t.layerOps && typeof t.layerOps === 'object' ? t.layerOps : {};
      const ramOps = ops.ram || t.ramCalls || {};
      const ramSlices = Number(ramOps.slices || 0);
      const ramSearches = Number(ramOps.searches || 0);
      const ramPacks = Number(ramOps.contextPacks || 0);
      const ramOpsTotal = Number(ramOps.total ?? (ramSlices + ramSearches + ramPacks));
      const cpuOps = ops.cpu || {};
      const cpuDrain = Number(cpuOps.drainLogs || 0);
      const cpuToon = Number(cpuOps.toonPayloads || 0);
      const cpuRerank = Number(cpuOps.rerankCalls || 0);
      const cpuOpsTotal = Number(cpuOps.total ?? (cpuDrain + cpuToon + cpuRerank));
      const gpuOps = ops.gpu || {};
      const gpuDistill = Number(gpuOps.distillCalls || 0);
      const gpuSem = Number(gpuOps.semanticSearches || 0);
      const gpuCacheHits = Number(gpuOps.cacheHits || 0);
      const gpuOpsTotal = Number(gpuOps.total ?? (gpuDistill + gpuSem));

      const setOpsLabel = (id, val, ruSuffix, enSuffix) => {
        const el = document.getElementById(id);
        if (el) el.textContent = formatK(val) + L(ruSuffix, enSuffix);
      };
      setOpsLabel('metricSavedRamOps', ramOpsTotal, ' опер.', ' ops');
      setOpsLabel('metricSavedCpuOps', cpuOpsTotal, ' сжатий', ' comp.');
      setOpsLabel('metricSavedGpuOps', gpuOpsTotal, ' выз.', ' calls');

      setStatsTooltip(
        document.querySelector('#metricSavedBreakdownGrid [data-layer="ram"]'),
        L(
          'In-RAM движок: ' + formatExactInt(ramSlices) + ' срезов, ' + formatExactInt(ramSearches) + ' поисков, ' + formatExactInt(ramPacks) + ' контекст-паков (~' + formatExactInt(ramSaved) + ' ток.). Нажмите, чтобы изолировать слой на графике.',
          'In-RAM engine: ' + formatExactInt(ramSlices) + ' slices, ' + formatExactInt(ramSearches) + ' searches, ' + formatExactInt(ramPacks) + ' context packs (~' + formatExactInt(ramSaved) + ' tok). Click to isolate layer.'
        )
      );
      setStatsTooltip(
        document.querySelector('#metricSavedBreakdownGrid [data-layer="cpu"]'),
        L(
          'CPU-конвейер: Drain3 логов (' + formatExactInt(cpuDrain) + '), упаковка TOON (' + formatExactInt(cpuToon) + '), кросс-реранк (' + formatExactInt(cpuRerank) + ') (~' + formatExactInt(cpuSaved) + ' ток.). Нажмите, чтобы изолировать слой.',
          'CPU pipeline: Drain3 logs (' + formatExactInt(cpuDrain) + '), TOON (' + formatExactInt(cpuToon) + '), cross-rerank (' + formatExactInt(cpuRerank) + ') (~' + formatExactInt(cpuSaved) + ' tok). Click to isolate layer.'
        )
      );
      setStatsTooltip(
        document.querySelector('#metricSavedBreakdownGrid [data-layer="gpu"]'),
        L(
          'Локальная GPU Ollama: ' + formatExactInt(gpuDistill) + ' дистилляций (кэш-попаданий: ' + formatExactInt(gpuCacheHits) + ') и ' + formatExactInt(gpuSem) + ' семантических поисков (~' + formatExactInt(gpuSaved) + ' ток.). Нажмите, чтобы изолировать слой.',
          'Local GPU Ollama: ' + formatExactInt(gpuDistill) + ' distillations (cache hits: ' + formatExactInt(gpuCacheHits) + ') and ' + formatExactInt(gpuSem) + ' semantic searches (~' + formatExactInt(gpuSaved) + ' tok). Click to isolate layer.'
        )
      );

      const pctTotal = ramSaved + cpuSaved + gpuSaved;
      const layerShares = { ram: 0, cpu: 0, gpu: 0 };
      if (pctTotal > 0) {
        const raw = [
          { k: 'ram', v: (Number(ramSaved || 0) / pctTotal) * 100 },
          { k: 'cpu', v: (Number(cpuSaved || 0) / pctTotal) * 100 },
          { k: 'gpu', v: (Number(gpuSaved || 0) / pctTotal) * 100 },
        ];
        const floors = raw.map(function (r) {
          return { k: r.k, fl: Math.floor(r.v), rem: r.v - Math.floor(r.v) };
        });
        let remPts = 100 - floors.reduce(function (acc, f) { return acc + f.fl; }, 0);
        floors.slice().sort(function (a, b) { return b.rem - a.rem; }).forEach(function (f) {
          if (remPts > 0) {
            f.fl += 1;
            remPts -= 1;
          }
        });
        for (let i = 0; i < floors.length; i++) {
          layerShares[floors[i].k] = floors[i].fl;
        }
      }
      const setLayerShare = (pctId, barId, share) => {
        const pctEl = document.getElementById(pctId);
        if (pctEl) pctEl.textContent = share + '%';
        const barEl = document.getElementById(barId);
        if (barEl) barEl.style.width = share + '%';
      };
      setLayerShare('metricSavedRamPct', 'metricSavedRamBar', layerShares.ram);
      setLayerShare('metricSavedCpuPct', 'metricSavedCpuBar', layerShares.cpu);
      setLayerShare('metricSavedGpuPct', 'metricSavedGpuBar', layerShares.gpu);

      const summaryEl = document.getElementById('allChatsSummaryLabel');
      if (summaryEl) {
        if (ac && ac.steps > 0) {
          const acSaved = Number(ac.ramSavedTokens || 0);
          const compSnap = (_lastCompactionSnapshot && typeof _lastCompactionSnapshot === 'object') ? _lastCompactionSnapshot : null;
          const baseThreshold = Math.max(1000, Number((currentState && currentState.compactionTokenThreshold) || 120000));
          const compThreshold = (compSnap && Number(compSnap.thresholdTokens) > 0)
            ? Number(compSnap.thresholdTokens)
            : baseThreshold;
          const lastCtx = Number(ac.lastContextTokens || (compSnap && compSnap.lastPromptTokens) || 0);
          const epochPct = (compSnap && compSnap.fillPercent !== undefined && compSnap.fillPercent !== null)
            ? Math.max(0, Math.min(100, Math.round(Number(compSnap.fillPercent))))
            : Math.min(100, Math.round(((lastCtx % compThreshold) / compThreshold) * 100));
          const threshK = formatK(compThreshold);
          summaryEl.textContent =
            L('Текущий чат: ~', 'Current chat: ~') + formatExactInt(acSaved) +
            L(' ток. · эпоха ', ' tok · epoch ') + epochPct + '%' +
            L(' от ', ' of ') + threshK +
            L(' (всего ', ' (total ') + formatK(lastCtx) + ')';
        } else {
          summaryEl.textContent = L(
            'Текущий чат: ожидание первого хода',
            'Current chat: awaiting first turn'
          );
        }
      }

      renderSwarmTelemetry(t.swarm, currentState);
    }

    function getRoiLayerColors() {
      const isLight = typeof document !== 'undefined' &&
        document.body &&
        typeof document.body.getAttribute === 'function' &&
        document.body.getAttribute('data-panel-theme') === 'swiss_mono_light';
      const base = isLight
        ? {
            ram: '#0f766e',
            cpu: '#b45309',
            gpu: '#0284c7',
            grid: 'rgba(9, 9, 11, 0.08)',
            dotGrid: 'rgba(9, 9, 11, 0.14)',
            baseline: 'rgba(9, 9, 11, 0.22)',
            crosshair: 'rgba(9, 9, 11, 0.34)',
            tick: '#3f3f46',
            tickActive: '#09090b',
          }
        : {
            ram: '#8ec5c6',
            cpu: '#d48c57',
            gpu: '#7dd3fc',
            grid: 'rgba(255, 255, 255, 0.06)',
            dotGrid: 'rgba(255, 255, 255, 0.10)',
            baseline: 'rgba(255, 255, 255, 0.14)',
            crosshair: 'rgba(255, 255, 255, 0.22)',
            tick: '#a9b1bd',
            tickActive: '#f3f4f6',
          };
      if (
        typeof document !== 'undefined' &&
        document.body &&
        typeof document.body.getAttribute === 'function' &&
        document.body.getAttribute('data-custom-colors') === 'on' &&
        typeof getComputedStyle === 'function'
      ) {
        try {
          const cs = getComputedStyle(document.body);
          const pick = (v, fb) => {
            const s = (cs.getPropertyValue(v) || '').trim();
            return s || fb;
          };
          base.ram = pick('--status-ok', base.ram);
          base.cpu = pick('--status-warn', base.cpu);
          base.gpu = pick('--gpu-chart-accent', base.gpu);
          base.tick = pick('--text-sub', base.tick);
          base.tickActive = pick('--text-main', base.tickActive);
          const borderRgb = (cs.getPropertyValue('--border-rgb') || '').trim();
          if (borderRgb) {
            base.grid = 'rgba(' + borderRgb + ', 0.16)';
            base.dotGrid = 'rgba(' + borderRgb + ', 0.24)';
            base.baseline = 'rgba(' + borderRgb + ', 0.36)';
            base.crosshair = 'rgba(' + borderRgb + ', 0.52)';
          }
        } catch {}
      }
      return base;
    }

    function toggleRoiLayerFilter(layer) {
      const valid = (layer === 'ram' || layer === 'cpu' || layer === 'gpu') ? layer : null;
      _roiLayerFilter = (_roiLayerFilter === valid) ? null : valid;
      document.querySelectorAll('#metricSavedBreakdownGrid .stats-u3-layer-btn, #roiLegendRow .roi-legend-btn').forEach(function (btn) {
        const key = btn.getAttribute('data-layer');
        const isSel = _roiLayerFilter === key;
        const isDim = Boolean(_roiLayerFilter && _roiLayerFilter !== key);
        btn.classList.toggle('is-selected', isSel);
        btn.classList.toggle('is-dimmed', isDim);
        btn.setAttribute('aria-pressed', isSel ? 'true' : 'false');
      });
      renderRoiTimeline(_lastRoiTimeline, _lastQuotaPacerSnap, true);
    }

    function updateRoiHoverReadout(buckets) {
      const readoutEl = document.getElementById('roiHoverReadout');
      if (!readoutEl) return;
      if (!Array.isArray(buckets) || buckets.length === 0) {
        readoutEl.textContent = L('Нет накопленных данных за выбранный период', 'No saved token data for selected range');
        return;
      }
      if (_roiHoverIdx >= 0 && _roiHoverIdx < buckets.length) {
        const b = buckets[_roiHoverIdx];
        const lbl = isRu() ? (b.periodLabelRu || b.labelRu || '') : (b.periodLabelEn || b.labelEn || '');
        if (b.beforeInstall && !(b.total > 0)) {
          readoutEl.textContent = lbl + ' · ' + L('До запуска расширения (0 ток.)', 'Before extension activity (0 tok)');
          return;
        }
        if (_roiLayerFilter) {
          const layerName = _roiLayerFilter.toUpperCase();
          readoutEl.textContent = lbl + ' · ' + layerName + ': ~' + formatK(b[_roiLayerFilter] || 0) + L(' ток.', ' tok');
          return;
        }
        readoutEl.textContent =
          lbl + ' · ' + L('Всего ~', 'Total ~') + formatK(b.total || 0) +
          ' (RAM ' + formatK(b.ram || 0) +
          ' · CPU ' + formatK(b.cpu || 0) +
          ' · GPU ' + formatK(b.gpu || 0) + ')';
        return;
      }
      if (_roiLayerFilter) {
        readoutEl.textContent = L(
          'Фильтр: только ' + _roiLayerFilter.toUpperCase() + ' (нажмите снова для сброса)',
          'Filter: ' + _roiLayerFilter.toUpperCase() + ' only (click again to reset)'
        );
        return;
      }
      readoutEl.textContent = L('Наведите на столбец для детализации · клик по слою фильтрует', 'Hover a bar for breakdown · click a layer to filter');
    }

    function drawRoiCanvasFrame(buckets, animProgress) {
      const canvas = document.getElementById('roiTimelineCanvas');
      if (!canvas || typeof canvas.getContext !== 'function') return;
      const rect = typeof canvas.getBoundingClientRect === 'function' ? canvas.getBoundingClientRect() : null;
      if (rect && rect.width === 0 && rect.height === 0 && !canvas.clientWidth) return;
      const ctx = canvas.getContext('2d', { willReadFrequently: true }) || canvas.getContext('2d');
      if (!ctx || (typeof ctx.isContextLost === 'function' && ctx.isContextLost())) return;

      const w = Math.max(200, Math.floor((rect && rect.width) || canvas.clientWidth || 320));
      const h = Math.max(92, Math.floor((rect && rect.height) || Number(canvas.getAttribute('height')) || 116));
      const dpr = (typeof window !== 'undefined' && window.devicePixelRatio) ? Math.min(2.5, window.devicePixelRatio) : 1;
      const targetW = Math.round(w * dpr);
      const targetH = Math.round(h * dpr);
      if (canvas.width !== targetW || canvas.height !== targetH) {
        canvas.width = targetW;
        canvas.height = targetH;
      }
      ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
      ctx.clearRect(0, 0, w, h);

      const pal = getRoiLayerColors();
      const pad = { l: 6, r: 40, t: 8, b: 18 };
      const cw = Math.max(40, w - pad.l - pad.r);
      const ch = Math.max(30, h - pad.t - pad.b);

      ctx.fillStyle = pal.dotGrid;
      for (let gx = pad.l + 8; gx < w - pad.r; gx += 16) {
        for (let gy = pad.t + 6; gy < pad.t + ch; gy += 16) {
          ctx.fillRect(gx, gy, 1, 1);
        }
      }

      const shownVal = (b) => (_roiLayerFilter ? Number((b && b[_roiLayerFilter]) || 0) : Number((b && b.total) || 0));
      const rawPeak = Array.isArray(buckets) && buckets.length > 0
        ? Math.max(1, ...buckets.map(shownVal))
        : 1;
      const computeNiceMax = (peak) => {
        const target = Math.max(10, peak * 1.12);
        const exp = Math.pow(10, Math.floor(Math.log10(target)));
        const norm = target / exp;
        const niceNorm = norm <= 1.2 ? 1.2 : (norm <= 1.5 ? 1.5 : (norm <= 2 ? 2 : (norm <= 3 ? 3 : (norm <= 4 ? 4 : (norm <= 5 ? 5 : (norm <= 6 ? 6 : (norm <= 8 ? 8 : 10)))))));
        return Math.max(2, Math.round(niceNorm * exp));
      };
      const maxTotal = computeNiceMax(rawPeak);

      ctx.strokeStyle = pal.grid;
      ctx.lineWidth = 1;
      for (let g = 0; g < 2; g++) {
        const gy = Math.round(pad.t + (ch / 2) * g) + 0.5;
        ctx.beginPath();
        ctx.moveTo(pad.l, gy);
        ctx.lineTo(w - pad.r, gy);
        ctx.stroke();

        const axisVal = Math.round(maxTotal * (1 - g * 0.5));
        ctx.fillStyle = pal.tick;
        ctx.font = '600 9.5px system-ui, -apple-system, "Segoe UI", sans-serif';
        ctx.textAlign = 'left';
        ctx.textBaseline = 'middle';
        ctx.fillText(formatK(axisVal), w - pad.r + 5, gy);
      }
      ctx.strokeStyle = pal.baseline;
      const baseY = Math.round(pad.t + ch) + 0.5;
      ctx.beginPath();
      ctx.moveTo(pad.l, baseY);
      ctx.lineTo(w - pad.r, baseY);
      ctx.stroke();

      if (!Array.isArray(buckets) || buckets.length === 0) return;
      const step = cw / buckets.length;
      const barW = Math.min(30, Math.max(11, step * 0.56));
      const easeP = Math.max(0, Math.min(1, Number(animProgress ?? 1)));

      for (let i = 0; i < buckets.length; i++) {
        const b = buckets[i];
        const x = pad.l + step * i + (step - barW) * 0.5;
        const rawTotal = shownVal(b);
        const prevH = _roiAnimCurrentHeights[i] || 0;
        const targetTotalH = (rawTotal / maxTotal) * ch;
        const totalH = prevH + (targetTotalH - prevH) * easeP;
        if (easeP >= 1) _roiAnimCurrentHeights[i] = targetTotalH;

        if (_roiHoverIdx === i) {
          const cxLine = Math.round(x + barW * 0.5) + 0.5;
          ctx.strokeStyle = pal.crosshair;
          ctx.lineWidth = 1;
          ctx.beginPath();
          ctx.moveTo(cxLine, pad.t);
          ctx.lineTo(cxLine, pad.t + ch);
          ctx.stroke();
        }

        ctx.globalAlpha = (_roiHoverIdx === -1 || _roiHoverIdx === i) ? 1 : 0.36;
        if (rawTotal > 0 && totalH > 0.5) {
          if (_roiLayerFilter) {
            ctx.fillStyle = pal[_roiLayerFilter] || pal.ram;
            ctx.fillRect(x, pad.t + ch - totalH, barW, Math.max(1.5, totalH));
          } else {
            const segs = [
              { val: Number(b.ram || 0), col: pal.ram },
              { val: Number(b.cpu || 0), col: pal.cpu },
              { val: Number(b.gpu || 0), col: pal.gpu },
            ];
            let accY = pad.t + ch;
            for (let sIdx = 0; sIdx < segs.length; sIdx++) {
              const seg = segs[sIdx];
              if (seg.val <= 0) continue;
              const sh = Math.max(1.5, (seg.val / rawTotal) * totalH);
              accY -= sh;
              ctx.fillStyle = seg.col;
              ctx.fillRect(x, accY, barW, Math.max(1, sh - 0.8));
            }
          }
        } else {
          ctx.fillStyle = pal.baseline;
          ctx.fillRect(x, pad.t + ch - 1.5, barW, 1.5);
        }
        ctx.globalAlpha = 1;
        const lbl = isRu() ? (b.labelRu || b.labelEn || '') : (b.labelEn || b.labelRu || '');
        ctx.fillStyle = _roiHoverIdx === i ? pal.tickActive : pal.tick;
        const fontPx = lbl.length > 7 ? '8.5px' : '9.5px';
        ctx.font = (_roiHoverIdx === i ? '700 ' : '600 ') + fontPx + ' system-ui, -apple-system, "Segoe UI", sans-serif';
        ctx.textAlign = 'center';
        ctx.textBaseline = 'bottom';
        ctx.fillText(lbl, x + barW * 0.5, h - 2);
      }
    }

    function bindRoiCanvasEventsOnce() {
      const canvas = document.getElementById('roiTimelineCanvas');
      if (!canvas || canvas.dataset.roiBound === '1') return;
      canvas.dataset.roiBound = '1';
      canvas.addEventListener('mousemove', function (ev) {
        const scales = _lastRoiTimeline && _lastRoiTimeline.scales ? _lastRoiTimeline.scales : null;
        const buckets = scales && Array.isArray(scales[_roiScale]) ? scales[_roiScale] : [];
        if (!buckets.length) return;
        const rect = canvas.getBoundingClientRect();
        const relX = ev.clientX - rect.left - 6;
        const cw = Math.max(40, rect.width - 46);
        const idx = Math.max(0, Math.min(buckets.length - 1, Math.floor((relX / cw) * buckets.length)));
        if (idx !== _roiHoverIdx) {
          _roiHoverIdx = idx;
          updateRoiHoverReadout(buckets);
          drawRoiCanvasFrame(buckets, 1);
        }
      });
      canvas.addEventListener('mouseleave', function () {
        if (_roiHoverIdx !== -1) {
          _roiHoverIdx = -1;
          const scales = _lastRoiTimeline && _lastRoiTimeline.scales ? _lastRoiTimeline.scales : null;
          const buckets = scales && Array.isArray(scales[_roiScale]) ? scales[_roiScale] : [];
          updateRoiHoverReadout(buckets);
          drawRoiCanvasFrame(buckets, 1);
        }
      });
      canvas.addEventListener('contextlost', function (ev) {
        if (ev && typeof ev.preventDefault === 'function') ev.preventDefault();
      });
      canvas.addEventListener('contextrestored', function () {
        const scales = _lastRoiTimeline && _lastRoiTimeline.scales ? _lastRoiTimeline.scales : null;
        const buckets = scales && Array.isArray(scales[_roiScale]) ? scales[_roiScale] : [];
        drawRoiCanvasFrame(buckets, 1);
      });
      if (typeof ResizeObserver === 'function') {
        let _roiLastRoW = 0;
        const _roiResizeObserver = new ResizeObserver(function () {
          const r = typeof canvas.getBoundingClientRect === 'function' ? canvas.getBoundingClientRect() : null;
          const rw = Math.floor((r && r.width) || canvas.clientWidth || 0);
          const rh = Math.floor((r && r.height) || canvas.clientHeight || 0);
          if (rw < 10 || rh < 8 || rw === _roiLastRoW) return;
          _roiLastRoW = rw;
          const scales = _lastRoiTimeline && _lastRoiTimeline.scales ? _lastRoiTimeline.scales : null;
          const buckets = scales && Array.isArray(scales[_roiScale]) ? scales[_roiScale] : [];
          drawRoiCanvasFrame(buckets, 1);
        });
        _roiResizeObserver.observe(canvas.parentElement || canvas);
      }
    }

    function formatQuotaTierDisplay(tierKey) {
      const map = {
        helium: 'Helium',
        hydrogen: 'Hydrogen',
        orchestrator: 'Orch',
        orchestrator_neon: 'Orch · Neon',
        orchestrator_carbon: 'Orch · Carbon',
        neon: 'Neon',
        carbon: 'Carbon',
        claude_sonnet: 'Claude Sonnet',
        claude_opus: 'Claude Opus',
      };
      return map[tierKey] || 'Helium';
    }

    function syncStatsSmartAlertVisibility(status, hasCooldowns) {
      const footerEl = document.getElementById('statsSmartAlertFooter');
      if (!footerEl) return;
      const shouldShow = Boolean(hasCooldowns);
      footerEl.style.display = shouldShow ? 'flex' : 'none';
      footerEl.classList.remove('is-critical');
    }

    function renderQuotaBulletMeter(roiData, quotaPacer) {
      const qb = (roiData && roiData.quotaBullet) || {};
      const qp = quotaPacer || _lastQuotaPacerSnap || {};
      const hasLiveQp = Boolean(qp && typeof qp === 'object' && Object.keys(qp).length > 0);
      const src = hasLiveQp ? qp : qb;
      const turns5h = Math.max(0, Math.round(Number(src.turnsLast5h ?? qb.turnsLast5h ?? src.turnsLast60m ?? qb.turnsLast60m ?? 0)));
      const turns60m = Math.max(0, Math.round(Number(src.turnsLast60m ?? qb.turnsLast60m ?? 0)));
      const sub5h = Math.max(0, Math.round(Number(src.subagentTurnsLast5h ?? qb.subagentTurnsLast5h ?? 0)));
      const sub60m = Math.max(0, Math.round(Number(src.subagentTurnsLast60m ?? qb.subagentTurnsLast60m ?? 0)));

      const topQuotaGroup = document.getElementById('u3TopQuotaGroup');
      const statusEl = document.getElementById('roiQuotaStatusLabel');
      const valEl = document.getElementById('roiQuotaValueLabel');
      const topResEl = document.getElementById('u3TopReserveInline');
      const adviceEl = document.getElementById('roiQuotaAdviceText');

      const comboObj = (qp && qp.combo) || (src && src.combo) || null;
      const comboHuman = comboObj && comboObj.selected
        ? formatComboModelHuman(comboObj.selected)
        : 'Helium';

      if (statusEl) statusEl.textContent = L('Субагенты (5 ч):', 'Subagents (5h):');
      if (valEl) {
        valEl.textContent = sub5h + L(' ход.', ' turns');
        valEl.classList.remove('is-elevated', 'is-critical');
      }
      if (topResEl) topResEl.textContent = L('всего: ', 'total: ') + turns5h;
      setStatsTooltip(
        topQuotaGroup,
        L(
          'Активность за 5 ч: ходов субагентов — ' + sub5h + ' (за 1 ч: ' + sub60m + '), всего ходов (главный чат + субагенты) — ' + turns5h + ' (за 1 ч: ' + turns60m + '). Страховка 429: ' + comboHuman + '.',
          'Last 5h activity: subagent turns — ' + sub5h + ' (1h: ' + sub60m + '), total turns (main + subagents) — ' + turns5h + ' (1h: ' + turns60m + '). 429 Failover: ' + comboHuman + '.'
        )
      );

      if (adviceEl) {
        adviceEl.textContent = L('Временные паузы моделей после 429', 'Model cooldowns active after 429');
      }
      syncStatsSmartAlertVisibility('calm', _hasActiveComboCooldowns);
    }

    function renderRoiTimeline(roiData, quotaPacer, animateTransition) {
      if (roiData) _lastRoiTimeline = roiData;
      if (quotaPacer) _lastQuotaPacerSnap = quotaPacer;
      const activeData = _lastRoiTimeline;
      bindRoiCanvasEventsOnce();
      renderQuotaBulletMeter(activeData, _lastQuotaPacerSnap);

      document.querySelectorAll('#roiScaleGroup button').forEach(function (btn) {
        btn.classList.toggle('active', btn.dataset.scale === _roiScale);
      });

      const scales = activeData && activeData.scales ? activeData.scales : null;
      const buckets = scales && Array.isArray(scales[_roiScale]) ? scales[_roiScale] : [];

      const gainPill = document.getElementById('roiPeriodGainPill');
      if (gainPill) {
        let sumTotal = 0;
        let sumRam = 0;
        let sumCpu = 0;
        let sumGpu = 0;
        for (let i = 0; i < buckets.length; i++) {
          sumTotal += Number((buckets[i] && buckets[i].total) || 0);
          sumRam += Number((buckets[i] && buckets[i].ram) || 0);
          sumCpu += Number((buckets[i] && buckets[i].cpu) || 0);
          sumGpu += Number((buckets[i] && buckets[i].gpu) || 0);
        }
        const rangeSuffix = _roiScale === 'week'
          ? L(' за 7 дн.', ' / 7d')
          : (_roiScale === 'month' ? L(' за 4 нед.', ' / 4w') : L(' за 24 ч', ' / 24h'));
        gainPill.textContent = '+' + formatK(sumTotal) + rangeSuffix;
        setStatsTooltip(
          gainPill,
          L('Экономия за выбранный период (', 'Savings for selected range (') + rangeSuffix.trim() + '): ~' + formatExactInt(sumTotal) + L(' ток. ', ' tok ') +
            '(RAM ~' + formatExactInt(sumRam) + ' · CPU ~' + formatExactInt(sumCpu) + ' · GPU ~' + formatExactInt(sumGpu) + ')'
        );
      }

      updateRoiHoverReadout(buckets);

      if (_roiAnimRaf && typeof cancelAnimationFrame === 'function') {
        cancelAnimationFrame(_roiAnimRaf);
        _roiAnimRaf = 0;
      }

      const reducedMotion = typeof window !== 'undefined' && typeof window.matchMedia === 'function' &&
        window.matchMedia('(prefers-reduced-motion: reduce)').matches;
      if (!animateTransition || reducedMotion || typeof requestAnimationFrame !== 'function') {
        drawRoiCanvasFrame(buckets, 1);
        return;
      }

      const t0 = Date.now();
      const duration = 220;
      const tick = function () {
        const raw = Math.min(1, (Date.now() - t0) / duration);
        const eased = 1 - Math.pow(1 - raw, 3);
        drawRoiCanvasFrame(buckets, eased);
        if (raw < 1) {
          _roiAnimRaf = requestAnimationFrame(tick);
        } else {
          _roiAnimRaf = 0;
        }
      };
      _roiAnimRaf = requestAnimationFrame(tick);
    }

    function setRoiTimelineScale(scale) {
      const valid = (scale === 'week' || scale === 'month') ? scale : 'day';
      if (_roiScale === valid) return;
      _roiScale = valid;
      _roiHoverIdx = -1;
      renderRoiTimeline(_lastRoiTimeline, _lastQuotaPacerSnap, true);
    }

    function updateAutopilotLiveText(s, circuitBreaker) {
      const liveTelemEl = document.getElementById('autopilotLiveTelemetry');
      if (!liveTelemEl) return;
      const st = (s && typeof s === 'object') ? s : currentState;
      const cbSt = (circuitBreaker && circuitBreaker.status)
        ? String(circuitBreaker.status).toUpperCase()
        : 'CLOSED';
      const cbText = cbSt === 'CLOSED' ? L('нет', 'none') : (cbSt === 'WARNING' ? L('риск', 'warning') : L('блокировка', 'tripped'));
      const handoffState = (st.historyCompaction !== false && st.sessionHandoff !== false)
        ? L('авто-перенос контекста включён', 'auto-handoff enabled')
        : L('базовый режим', 'basic mode');
      liveTelemEl.textContent =
        L('ИИ сам находит нужные файлы по вашим словам · Память между чатами: ', 'AI scouts relevant files automatically · Cross-chat memory: ') +
        handoffState + L(' · Зацикливаний: ', ' · Loops: ') + cbText;
    }

    function animateSubSettingsBox(box, shouldShow) {
      if (!box) return;
      const seq = (box._subSettingsSeq || 0) + 1;
      box._subSettingsSeq = seq;
      let inFlightH = 0;
      let inFlightOpacity = null;
      if (box._subSettingsAnim) {
        inFlightH = typeof uiMeasureLayoutHeight === 'function' ? uiMeasureLayoutHeight(box) : 0;
        if (typeof getComputedStyle === 'function') {
          try { inFlightOpacity = getComputedStyle(box).opacity; } catch {}
        }
        try { box._subSettingsAnim.cancel(); } catch {}
        box._subSettingsAnim = null;
      }

      if (typeof uiCanAnimateEl !== 'function' || !uiCanAnimateEl(box)) {
        box.classList.remove('is-animating');
        box.classList.toggle('visible', shouldShow);
        box.style.overflow = '';
        return;
      }

      if (shouldShow) {
        box.classList.add('visible', 'is-animating');
        const cs = typeof getComputedStyle === 'function' ? getComputedStyle(box) : null;
        const targetH = typeof uiMeasureLayoutHeight === 'function' ? uiMeasureLayoutHeight(box) : 0;
        if (targetH <= 0) {
          box.classList.remove('is-animating');
          return;
        }
        const mt = cs ? cs.marginTop : '8px';
        const pt = cs ? cs.paddingTop : '8px';
        const startH = inFlightH > 0 ? inFlightH : 0;
        const startOpacity = inFlightOpacity !== null ? inFlightOpacity : 0;
        try {
          const anim = box.animate(
            [
              {
                height: startH + 'px',
                opacity: startOpacity,
                marginTop: inFlightH > 0 ? mt : '0px',
                paddingTop: inFlightH > 0 ? pt : '0px',
                transform: 'translate3d(0, -4px, 0)'
              },
              {
                height: targetH + 'px',
                opacity: 1,
                marginTop: mt,
                paddingTop: pt,
                transform: 'translate3d(0, 0, 0)'
              }
            ],
            { duration: 240, easing: 'cubic-bezier(0.32, 0.72, 0, 1)' }
          );
          box._subSettingsAnim = anim;
          anim.onfinish = function () {
            if (box._subSettingsSeq !== seq) return;
            box._subSettingsAnim = null;
            box.classList.remove('is-animating');
            box.style.overflow = '';
            if (typeof scheduleSyncAllSlidingPills === 'function') scheduleSyncAllSlidingPills();
            if (typeof syncFullLeftRailStickyOffset === 'function') syncFullLeftRailStickyOffset();
          };
        } catch {
          box.classList.remove('is-animating');
        }
        return;
      }

      const cs = typeof getComputedStyle === 'function' ? getComputedStyle(box) : null;
      const startH = inFlightH > 0 ? inFlightH : (typeof uiMeasureLayoutHeight === 'function' ? uiMeasureLayoutHeight(box) : 0);
      box.classList.remove('visible');
      if (startH <= 0) {
        box.classList.remove('is-animating');
        return;
      }
      box.classList.add('is-animating');
      const mt = cs ? cs.marginTop : '8px';
      const pt = cs ? cs.paddingTop : '8px';
      const startOpacity = inFlightOpacity !== null ? inFlightOpacity : 1;
      try {
        const anim = box.animate(
          [
            { height: startH + 'px', opacity: startOpacity, marginTop: mt, paddingTop: pt, transform: 'translate3d(0, 0, 0)' },
            { height: '0px', opacity: 0, marginTop: '0px', paddingTop: '0px', transform: 'translate3d(0, -4px, 0)' }
          ],
          { duration: 200, easing: 'cubic-bezier(0.32, 0.72, 0, 1)' }
        );
        box._subSettingsAnim = anim;
        anim.onfinish = function () {
          if (box._subSettingsSeq !== seq) return;
          box._subSettingsAnim = null;
          box.classList.remove('is-animating');
          box.style.overflow = '';
          if (typeof syncFullLeftRailStickyOffset === 'function') syncFullLeftRailStickyOffset();
        };
      } catch {
        box.classList.remove('is-animating');
      }
    }

    function applyAgentModeBoxes(isAdvisor) {
      const advCard = document.getElementById('mode-advisor');
      const autoCard = document.getElementById('mode-autopilot');
      const advBox = document.getElementById('advisorBox');
      const autoBox = document.getElementById('autopilotBox');
      if (advCard) advCard.className = 'mode-card' + (isAdvisor ? ' active-card' : '');
      if (autoCard) autoCard.className = 'mode-card' + (!isAdvisor ? ' active-card' : '');
      const shouldAnimate = _agentModeLastAdvisor !== null && _agentModeLastAdvisor !== isAdvisor;
      if (advBox) {
        if (shouldAnimate) animateSubSettingsBox(advBox, isAdvisor);
        else {
          advBox.classList.remove('is-animating');
          advBox.classList.toggle('visible', isAdvisor);
        }
      }
      if (autoBox) {
        if (shouldAnimate) animateSubSettingsBox(autoBox, !isAdvisor);
        else {
          autoBox.classList.remove('is-animating');
          autoBox.classList.toggle('visible', !isAdvisor);
        }
      }
      _agentModeLastAdvisor = isAdvisor;
    }

    function setAdvisorMode(confirmBeforeRun) {
      void updateState({ confirmBeforeRun: confirmBeforeRun });
    }

    function applySubscriptionTierDom(tier) {
      const cleanTier = tier === 'ultra' ? 'ultra' : 'pro';
      document.body.setAttribute('data-subscription-tier', cleanTier);
      document.querySelectorAll('#subscriptionTierGroup button').forEach((btn) => {
        btn.classList.toggle('active', btn.dataset.val === cleanTier);
      });
      const subHintEl = document.getElementById('subscriptionTierHint');
      if (subHintEl) {
        subHintEl.textContent = cleanTier === 'ultra'
          ? L(
              'Подписка Ultra: открыт полный набор моделей — включая Orchestrator (Carbon), Carbon и расширенный выбор воркеров Роя.',
              'Ultra Tier: unlocks the full model lineup — including Orchestrator (Carbon), Carbon, and extended Swarm worker tiers.'
            )
          : L(
              'Подписка Pro: бережёт квоту — Helium на S/M и Orchestrator (Neon) на сложных задачах.',
              'Pro Tier: saves quota — Helium on S/M and Orchestrator (Neon) on complex tasks.'
            );
      }
      const gateNoteEl = document.getElementById('subscriptionTierGateNote');
      if (gateNoteEl) {
        gateNoteEl.style.display = cleanTier === 'pro' ? '' : 'none';
        gateNoteEl.textContent = cleanTier === 'pro'
          ? L('Режим Pro: скрыты настройки моделей Ultra (Carbon).', 'Pro mode: Ultra (Carbon) model settings are hidden.')
          : '';
      }
      const proArchBtn = document.getElementById('btnStrategyProArchitect');
      if (proArchBtn) {
        proArchBtn.textContent = cleanTier === 'ultra' ? 'Neon / Carbon' : 'Neon';
        proArchBtn.title = cleanTier === 'ultra'
          ? L('Максимальная точность и архитектурный контроль через Neon / Carbon', 'Maximum precision and architectural control via Neon / Carbon')
          : L('Максимальная точность и архитектурный контроль через Orchestrator (Neon) / Neon', 'Maximum precision and architectural control via Orchestrator (Neon) / Neon');
      }
      const heavyLblEl = document.getElementById('heavyThresholdLabel');
      if (heavyLblEl) {
        heavyLblEl.textContent = cleanTier === 'ultra'
          ? L('Порог Neon/Carbon:', 'Neon/Carbon threshold:')
          : L('Порог Neon:', 'Neon threshold:');
      }
      const synLblEl = document.getElementById('orchestratorSmartSynergyLabel');
      if (synLblEl) {
        synLblEl.title = cleanTier === 'ultra'
          ? L(
              'Когда выбран Orchestrator (Neon / Carbon), штатный движок сам передаёт правки на Helium (-24% квоты), поэтому на S/M лишние опросы не показываются',
              'When Orchestrator (Neon / Carbon) is selected, the native engine delegates edits to Helium (-24% quota), skipping extra S/M prompts'
            )
          : L(
              'Когда выбран Orchestrator (Neon), штатный движок сам передаёт правки на Helium (-24% квоты), поэтому на S/M лишние опросы не показываются',
              'When Orchestrator (Neon) is selected, the native engine delegates edits to Helium (-24% quota), skipping extra S/M prompts'
            );
      }
      const swHelBtn = document.getElementById('btnSwarmTierHelium');
      if (swHelBtn) {
        swHelBtn.title = cleanTier === 'ultra'
          ? L(
              'Координатор планирует на вашей основной модели (Neon/Carbon), а рабочие авторы пишут код на быстром Gemini Helium (-40% токенов) в изолированных ветках share',
              'Coordinator plans on your main model (Neon/Carbon) while workers code on fast Gemini Helium (-40% output tokens) in isolated share workspaces'
            )
          : L(
              'Координатор планирует на вашей основной модели (Neon), а рабочие авторы пишут код на быстром Gemini Helium (-40% токенов) в изолированных ветках share',
              'Coordinator plans on your main model (Neon) while workers code on fast Gemini Helium (-40% output tokens) in isolated share workspaces'
            );
      }
      const swHydBtn = document.getElementById('btnSwarmTierHydrogen');
      if (swHydBtn) {
        swHydBtn.title = cleanTier === 'ultra'
          ? L(
              'Координатор планирует на вашей основной модели (Neon/Carbon), а рабочие авторы пишут код на совместимом Gemini 4 Hydrogen в изолированных ветках share',
              'Coordinator plans on your main model (Neon/Carbon) while workers code on legacy Gemini 4 Hydrogen in isolated share workspaces'
            )
          : L(
              'Координатор планирует на вашей основной модели (Neon), а рабочие авторы пишут код на совместимом Gemini 4 Hydrogen в изолированных ветках share',
              'Coordinator plans on your main model (Neon) while workers code on legacy Gemini 4 Hydrogen in isolated share workspaces'
            );
      }
    }

    function setSubscriptionTier(tier) {
      const cleanTier = tier === 'ultra' ? 'ultra' : 'pro';
      const patch = { subscriptionTier: cleanTier };
      if (cleanTier === 'pro' && currentState.swarmWorkerTier === 'carbon_auto') {
        patch.swarmWorkerTier = 'neon_auto';
      } else if (
        currentState.swarmWorkerTier &&
        currentState.swarmWorkerTier !== 'helium_auto' &&
        currentState.swarmWorkerTier !== 'hydrogen_auto' &&
        currentState.swarmWorkerTier !== 'neon_auto' &&
        currentState.swarmWorkerTier !== 'carbon_auto' &&
        currentState.swarmWorkerTier !== 'inherit'
      ) {
        patch.swarmWorkerTier = 'helium_auto';
      }
      void updateState(patch);
    }

    function setConfirmThreshold(confirmThreshold) {
      void updateState({ confirmThreshold: confirmThreshold });
    }

    function selectStrategy(strategy) {
      void updateState({ strategy: strategy });
    }

    function setThreshold(heavyThreshold) {
      void updateState({ heavyThreshold: heavyThreshold });
    }

    function setSwarmMode(swarmMode) {
      void updateState({ swarmMode: swarmMode });
    }

    function setSwarmWorkerTier(swarmWorkerTier) {
      void updateState({ swarmWorkerTier: swarmWorkerTier });
    }

    function renderBayesian(bayesian, s) {
      const metaEl = document.getElementById('bayesianSummaryMeta');
      const domEl = document.getElementById('bayesianDomainsLine');
      const fragileEl = document.getElementById('bayesianFragileList');
      if (!metaEl || !domEl || !fragileEl) return;

      const enabled = !s || s.bayesianRouter !== false;
      if (!enabled) {
        metaEl.textContent = L('Отключён', 'Disabled');
        domEl.textContent = L('Bayesian v2 приостановлен пользователем.', 'Bayesian v2 paused by user.');
        fragileEl.innerHTML = '';
        return;
      }
      if (!bayesian) {
        metaEl.textContent = L('Нет данных', 'No data');
        return;
      }

      const conf = Number(bayesian.overallConfidencePercent ?? 0);
      const runs = Number(bayesian.totalRuns ?? 0);
      const fpPct = bayesian.overallFirstPassPercent !== undefined ? Number(bayesian.overallFirstPassPercent) : null;
      const expTurns = bayesian.overallExpectedTurns !== undefined ? Number(bayesian.overallExpectedTurns) : null;
      const shortFp = fpPct !== null ? (L(' · 1-й проход: ', ' · 1st-pass: ') + fpPct + '%') : '';
      metaEl.textContent = L('Доверие: ', 'Trust: ') + conf + '%' + shortFp;
      const detailParts = [L('Запусков: ', 'Runs: ') + runs];
      if (expTurns !== null) detailParts.push('~' + expTurns.toFixed(1) + L(' итер.', ' iter.'));
      if (Number(bayesian.contextualUpdates || 0) > 0) detailParts.push(L('конт. модель: ', 'ctx model: ') + Number(bayesian.contextualUpdates));
      metaEl.title = detailParts.join(' · ');

      const domainsRaw = Array.isArray(bayesian.domains)
        ? bayesian.domains
        : Object.entries(bayesian.domains || {}).map(([name, info]) => ({ name, ...(info || {}) }));
      const topDomains = [...domainsRaw]
        .filter((d) => Number(d?.runs || 0) > 0 || Number(d?.confidencePercent || 0) > 0)
        .sort((a, b) => Number(b?.runs || 0) - Number(a?.runs || 0))
        .slice(0, 6);
      domEl.textContent = topDomains.length > 0
        ? L('Домены: ', 'Domains: ') + topDomains.map((d) => {
            const label = pickText(d, 'label', 'labelEn', d.name || d.domain || d.key || L('Общий', 'General'));
            const fpPart = (Number(d.runs || 0) > 0 && d.firstPassPercent !== undefined) ? (L(', 1п:', ', 1p:') + Number(d.firstPassPercent) + '%') : '';
            return label + ' (' + (d.confidencePercent ?? 0) + '%' + fpPart + ')';
          }).join(' · ')
        : (L('Домены: базовый априорный профиль (', 'Domains: baseline prior profile (') + conf + '%)');

      const fragile = Array.isArray(bayesian.fragileFiles) ? bayesian.fragileFiles : [];
      const fragileCountEl = document.getElementById('bugsTabCountFragile');
      if (fragileCountEl) {
        fragileCountEl.textContent = fragile.length > 0 ? String(fragile.length) : '';
      }
      if (fragile.length === 0) {
        fragileEl.innerHTML = '<span style="color: var(--status-ok); font-weight:600;">' + L('✓ Хрупких файлов с повторными сбоями не зафиксировано', '✓ No fragile files with repeat failures recorded') + '</span>';
      } else {
        fragileEl.innerHTML =
          fragile
            .map((f) => {
              const isCrit = f.reliabilityPercent < 60;
              const pillCls = isCrit ? 'bento-risk-pill is-err' : 'bento-risk-pill is-warn';
              const deps = f.dependentsCount > 0 ? (' · ' + Number(f.dependentsCount) + L(' св.', ' deps')) : '';
              const fullTitle = L('Надёжность ', 'Reliability ') + Number(f.reliabilityPercent) + '% · ' + L('сбоев ', 'fails ') + Number(f.failures || 0) + '/' + Number(f.runs || 0) + (f.dependentsCount > 0 ? (L(' · связей: ', ' · deps: ') + Number(f.dependentsCount)) : '');
              return (
                '<div class="bento-list-row" title="' + escHtml(fullTitle) + '">' +
                  '<code class="bento-file-path">' + escHtml(f.file) + '</code>' +
                  '<span class="' + pillCls + '">' + Number(f.reliabilityPercent) + '%' + deps + '</span>' +
                '</div>'
              );
            })
            .join('');
      }
    }

    async function resetWorkspaceFragility() {
      invalidateInFlightTelemetryPoll();
      try {
        flashStatus(L('Сброс хрупкости файлов выбранного проекта...', 'Resetting workspace file fragility...'));
        const res = await panelFetch('/api/bayesian-reset', {
          method: 'POST',
          body: JSON.stringify({ onlyFragility: true }),
        });
        const data = await res.json();
        if (!res || !res.ok || !data || data.ok === false) {
          throw new Error((data && data.error) ? data.error : L('Сбой сброса', 'Reset failed'));
        }
        if (data.summary) {
          renderBayesian(data.summary, currentState);
        }
        flashStatus(L('Хрупкость файлов проекта сброшена ✓', 'Workspace file fragility reset ✓'));
        await refreshAll({ silent: true });
      } catch (err) {
        console.error(err);
        flashStatus(L('Ошибка сброса хрупкости проекта!', 'Error resetting workspace fragility!'));
      }
    }

    async function resetBayesianPriors() {
      invalidateInFlightTelemetryPoll();
      try {
        flashStatus(L('Сброс весов Байесовского доверия...', 'Resetting Bayesian confidence priors...'));
        const res = await panelFetch('/api/bayesian-reset', { method: 'POST' });
        const data = await res.json();
        if (!res || !res.ok || !data || data.ok === false) {
          throw new Error((data && data.error) ? data.error : L('Сбой сброса', 'Reset failed'));
        }
        if (data.summary) {
          renderBayesian(data.summary, currentState);
        }
        flashStatus(L('Веса доверия сброшены к базовым ✓', 'Bayesian confidence priors reset ✓'));
        await refreshAll({ silent: true });
      } catch (err) {
        console.error(err);
        flashStatus(L('Ошибка сброса весов доверия!', 'Error resetting confidence weights!'));
      }
    }

    function applyHookProfileOverridesToUi(profile, stateObj) {
      const clean = (profile === 'minimal' || profile === 'strict') ? profile : 'standard';
      const overrides = HOOK_PROFILE_UI_OVERRIDES[clean] || {};
      const st = (stateObj && typeof stateObj === 'object') ? stateObj : (currentState || {});
      const profLabel = clean === 'minimal' ? L('Лёгкий', 'Minimal') : L('Строгий', 'Strict');
      for (let i = 0; i < HOOK_PROFILE_OVERRIDE_KEYS.length; i++) {
        const key = HOOK_PROFILE_OVERRIDE_KEYS[i];
        const el = document.getElementById('chk-' + key);
        if (!el) continue;
        const row = el.closest ? el.closest('label') : null;
        if (row && !row.hasAttribute('data-orig-title-saved')) {
          const i18nOrig = (typeof I18N_ORIG_ATTRS !== 'undefined' && I18N_ORIG_ATTRS.get(row)) ? I18N_ORIG_ATTRS.get(row).title : '';
          const rawTitle = i18nOrig || row.getAttribute('title') || '';
          const ruTitle = rawTitle;
          const enTitle = (typeof translateUiString === 'function' && typeof UI_RU_TO_EN_ATTR !== 'undefined' && /[А-Яа-яЁё]/.test(ruTitle))
            ? translateUiString(ruTitle, UI_RU_TO_EN_ATTR)
            : ruTitle;
          row.setAttribute('data-orig-title-ru', ruTitle);
          row.setAttribute('data-orig-title-en', enTitle);
          row.setAttribute('data-orig-title-saved', '1');
        }
        if (Object.prototype.hasOwnProperty.call(overrides, key)) {
          el.checked = Boolean(overrides[key]);
          el.disabled = true;
          if (row) {
            row.setAttribute('title', L('Управляется активным профилем хуков («' + profLabel + '»)', 'Managed by active hook profile ("' + profLabel + '")'));
          }
        } else {
          el.disabled = false;
          el.checked = HOOK_PROFILE_DEFAULT_FALSE_KEYS.has(key) ? Boolean(st[key]) : st[key] !== false;
          if (row) {
            const origTitle = L(
              row.getAttribute('data-orig-title-ru') || '',
              row.getAttribute('data-orig-title-en') || row.getAttribute('data-orig-title-ru') || ''
            );
            if (origTitle) row.setAttribute('title', origTitle);
            else row.removeAttribute('title');
          }
        }
      }
      const effectiveSt = st.hookProfile === clean ? st : Object.assign({}, st, { hookProfile: clean });
      if (typeof syncTogglePresetsUi === 'function') {
        syncTogglePresetsUi(effectiveSt);
      }
      if (typeof syncUnifiedPresetUi === 'function') {
        syncUnifiedPresetUi(effectiveSt);
      }
    }

    function getEffectiveToggleFlag(key, stateObj) {
      const st = (stateObj && typeof stateObj === 'object') ? stateObj : (currentState || {});
      const activeHookProf = (st.hookProfile === 'minimal' || st.hookProfile === 'strict') ? st.hookProfile : 'standard';
      const overrides = (typeof HOOK_PROFILE_UI_OVERRIDES !== 'undefined' && HOOK_PROFILE_UI_OVERRIDES && HOOK_PROFILE_UI_OVERRIDES[activeHookProf])
        ? HOOK_PROFILE_UI_OVERRIDES[activeHookProf]
        : {};
      if (Object.prototype.hasOwnProperty.call(overrides, key)) {
        return Boolean(overrides[key]);
      }
      return HOOK_PROFILE_DEFAULT_FALSE_KEYS.has(key) ? Boolean(st[key]) : st[key] !== false;
    }

    function syncTogglePresetsUi(stateObj) {
      const st = (stateObj && typeof stateObj === 'object') ? stateObj : (currentState || {});
      const groupKeys = Object.keys(TOGGLE_PRESET_GROUPS);
      for (let g = 0; g < groupKeys.length; g++) {
        const gKey = groupKeys[g];
        const cfg = TOGGLE_PRESET_GROUPS[gKey];
        if (!cfg) continue;

        const effectiveMap = Object.create(null);
        let activeCount = 0;
        for (let i = 0; i < cfg.keys.length; i++) {
          const k = cfg.keys[i];
          const val = getEffectiveToggleFlag(k, st);
          effectiveMap[k] = val;
          if (val) activeCount++;
        }

        const badgeEl = document.getElementById(cfg.badgeElId);
        if (badgeEl) {
          const shownCount = (gKey === 'sentinel' && !effectiveMap.sentinelEnabled) ? 0 : activeCount;
          badgeEl.textContent = shownCount + '/' + cfg.keys.length;
        }

        let matchedPreset = null;
        if (gKey === 'sentinel' && !effectiveMap.sentinelEnabled) {
          matchedPreset = 'off';
        } else {
          const presetIds = Object.keys(cfg.presets);
          for (let p = 0; p < presetIds.length; p++) {
            const pId = presetIds[p];
            if (gKey === 'sentinel' && pId === 'off') continue;
            const pMap = cfg.presets[pId];
            let allMatch = true;
            for (let i = 0; i < cfg.keys.length; i++) {
              const k = cfg.keys[i];
              if (Boolean(effectiveMap[k]) !== Boolean(pMap[k])) {
                allMatch = false;
                break;
              }
            }
            if (allMatch) {
              matchedPreset = pId;
              break;
            }
          }
        }

        const btnGroup = cfg.groupElId ? document.getElementById(cfg.groupElId) : null;
        if (btnGroup) {
          btnGroup.querySelectorAll('button').forEach((btn) => {
            btn.classList.toggle('active', Boolean(matchedPreset) && btn.dataset.val === matchedPreset);
          });
        }
        const customPill = cfg.customPillId ? document.getElementById(cfg.customPillId) : null;
        if (customPill) {
          customPill.style.display = matchedPreset ? 'none' : 'inline-flex';
        }
      }
      syncUnifiedPresetUi(st);
      if (typeof scheduleSyncAllSlidingPills === 'function') {
        scheduleSyncAllSlidingPills();
      }
    }

    function detectUnifiedPreset(stateObj) {
      const st = (stateObj && typeof stateObj === 'object') ? stateObj : (currentState || {});
      const activeHookProf = (st.hookProfile === 'minimal' || st.hookProfile === 'strict') ? st.hookProfile : 'standard';
      const hookOverrides = HOOK_PROFILE_UI_OVERRIDES[activeHookProf] || {};
      const keys = ['eco', 'balance', 'turbo'];
      for (let idx = 0; idx < keys.length; idx++) {
        const pKey = keys[idx];
        const def = UNIFIED_PRESETS[pKey];
        if (def.hookProfile !== activeHookProf) continue;
        let matchesAll = true;
        const groups = ['hw', 'sentinel', 'intel', 'safety'];
        for (let g = 0; g < groups.length; g++) {
          const gName = groups[g];
          const cfg = TOGGLE_PRESET_GROUPS[gName];
          const targetMap = cfg && cfg.presets ? cfg.presets[def[gName]] : null;
          if (!cfg || !targetMap) {
            matchesAll = false;
            break;
          }
          for (let kIdx = 0; kIdx < cfg.keys.length; kIdx++) {
            const flagKey = cfg.keys[kIdx];
            const expectedVal = Object.prototype.hasOwnProperty.call(hookOverrides, flagKey)
              ? Boolean(hookOverrides[flagKey])
              : Boolean(targetMap[flagKey]);
            const actualVal = getEffectiveToggleFlag(flagKey, st);
            if (actualVal !== expectedVal) {
              matchesAll = false;
              break;
            }
          }
          if (!matchesAll) break;
        }
        if (matchesAll) return pKey;
      }
      return null;
    }

    function syncUnifiedPresetUi(stateObj) {
      const st = (stateObj && typeof stateObj === 'object') ? stateObj : (currentState || {});
      const matched = detectUnifiedPreset(st);
      document.querySelectorAll('#unifiedPresetGroup button[data-unified-preset]').forEach((btn) => {
        btn.classList.toggle('active', Boolean(matched) && btn.getAttribute('data-unified-preset') === matched);
      });
      const customPill = document.getElementById('unifiedPresetCustomPill');
      if (customPill) {
        customPill.style.display = matched ? 'none' : 'inline-flex';
      }
      const ctxModeEl = document.getElementById('composerCtxMode');
      if (ctxModeEl) {
        const presetLabelMap = {
          eco: L('Эконом', 'Eco'),
          balance: L('Баланс', 'Balanced'),
          turbo: L('Турбо', 'Turbo'),
        };
        ctxModeEl.textContent = L('Режим: ', 'Mode: ') + (matched && presetLabelMap[matched] ? presetLabelMap[matched] : L('Свой', 'Custom'));
      }
      const sumEl = document.getElementById('unifiedPresetSummary');
      const summaryText = (matched && UNIFIED_PRESETS[matched])
        ? L(UNIFIED_PRESETS[matched].summaryRu, UNIFIED_PRESETS[matched].summaryEn)
        : L('Своя связка · ', 'Custom mix · ') + (st.hookProfile === 'minimal'
            ? L('Хуки: Лёгкий', 'Hooks: Minimal')
            : (st.hookProfile === 'strict' ? L('Хуки: Строгий', 'Hooks: Strict') : L('Хуки: Стандарт', 'Hooks: Standard')));
      if (sumEl) {
        sumEl.textContent = summaryText;
      }
      const presetBarEl = document.getElementById('unifiedPresetBar');
      if (presetBarEl) {
        const tipVal = L('Единый профиль', 'Unified Profile') + ' · ' + summaryText;
        if (typeof setTooltipTitle === 'function') setTooltipTitle(presetBarEl, tipVal);
        else presetBarEl.title = tipVal;
      }
      if (typeof scheduleSyncAllSlidingPills === 'function') {
        scheduleSyncAllSlidingPills();
      }
    }

    function applyUnifiedPreset(presetKey) {
      const def = UNIFIED_PRESETS[presetKey];
      if (!def) return;
      const patch = Object.assign(
        {},
        TOGGLE_PRESET_GROUPS.hw.presets[def.hw],
        TOGGLE_PRESET_GROUPS.sentinel.presets[def.sentinel],
        TOGGLE_PRESET_GROUPS.intel.presets[def.intel],
        TOGGLE_PRESET_GROUPS.safety.presets[def.safety],
        { hookProfile: def.hookProfile }
      );
      const nextState = mergeStatePatches(currentState, patch);
      const patchKeys = Object.keys(patch);
      for (let i = 0; i < patchKeys.length; i++) {
        const k = patchKeys[i];
        if (k === 'hookProfile') continue;
        const chk = document.getElementById('chk-' + k);
        if (chk) {
          chk.checked = Boolean(patch[k]);
        }
      }
      document.querySelectorAll('#hookProfileGroup button').forEach((btn) => {
        btn.classList.toggle('active', btn.dataset.val === def.hookProfile);
      });
      const hookProfileHintEl = document.getElementById('hookProfileHint');
      if (hookProfileHintEl) {
        if (def.hookProfile === 'minimal') {
          hookProfileHintEl.textContent = L(
            'Профиль «Лёгкий»: оставлены базовые щиты для максимальной скорости на простых правках.',
            '"Minimal" profile: keeps essential guards for maximum speed on quick edits.'
          );
        } else if (def.hookProfile === 'strict') {
          hookProfileHintEl.textContent = L(
            'Профиль «Строгий»: принудительно активны все щиты, LSP и защита конфигов линтеров.',
            '"Strict" profile: forces all shields, LSP, and linter config protection ON.'
          );
        } else {
          hookProfileHintEl.textContent = L(
            'Профиль «Стандарт»: действуют ваши индивидуальные переключатели контуров.',
            '"Standard" profile: uses your individual contour toggles below.'
          );
        }
      }
      applyHookProfileOverridesToUi(def.hookProfile, nextState);
      if (typeof syncSentinelCheckboxes === 'function') {
        syncSentinelCheckboxes(nextState);
      } else {
        syncTogglePresetsUi(nextState);
      }
      syncUnifiedPresetUi(nextState);
      void updateState(patch);
      if (typeof flashStatus === 'function') {
        flashStatus(L('Профиль «' + def.labelRu + '» применён ✓', 'Profile "' + def.labelEn + '" applied ✓'));
      }
    }

    function applyTogglePreset(spec) {
      const parts = String(spec || '').split(':');
      const gKey = parts[0] || '';
      const pId = parts[1] || '';
      const cfg = TOGGLE_PRESET_GROUPS[gKey];
      if (!cfg || !cfg.presets[pId]) return;

      const presetMap = cfg.presets[pId];
      const patch = Object.assign({}, presetMap);
      const patchKeys = Object.keys(patch);

      const st = (currentState && typeof currentState === 'object') ? currentState : {};
      const activeHookProf = (st.hookProfile === 'minimal' || st.hookProfile === 'strict') ? st.hookProfile : 'standard';
      if (activeHookProf !== 'standard' && patchKeys.some((k) => HOOK_PROFILE_OVERRIDE_KEYS.indexOf(k) !== -1)) {
        patch.hookProfile = 'standard';
      }

      const nextState = mergeStatePatches(currentState, patch);

      for (let i = 0; i < patchKeys.length; i++) {
        const k = patchKeys[i];
        if (k === 'hookProfile') continue;
        const chk = document.getElementById('chk-' + k);
        if (chk) {
          chk.checked = Boolean(patch[k]);
        }
      }

      if (patch.hookProfile) {
        document.querySelectorAll('#hookProfileGroup button').forEach((btn) => {
          btn.classList.toggle('active', btn.dataset.val === 'standard');
        });
        const hookProfileHintEl = document.getElementById('hookProfileHint');
        if (hookProfileHintEl) {
          hookProfileHintEl.textContent = L(
            'Профиль «Стандарт»: действуют ваши индивидуальные переключатели контуров.',
            '"Standard" profile: uses your individual contour toggles below.'
          );
        }
        applyHookProfileOverridesToUi('standard', nextState);
      } else {
        applyHookProfileOverridesToUi(activeHookProf, nextState);
      }

      if (gKey === 'sentinel' && typeof syncSentinelCheckboxes === 'function') {
        syncSentinelCheckboxes(nextState);
      } else {
        syncTogglePresetsUi(nextState);
      }

      void updateState(patch);
      const lblPair = cfg.labels && cfg.labels[pId];
      if (lblPair && typeof flashStatus === 'function') {
        flashStatus(L(lblPair[0], lblPair[1]) + ' ✓');
      }
    }

    function setHookProfile(profile) {
      const clean = (profile === 'minimal' || profile === 'strict') ? profile : 'standard';
      document.querySelectorAll('#hookProfileGroup button').forEach((btn) => {
        btn.classList.toggle('active', btn.dataset.val === clean);
      });
      applyHookProfileOverridesToUi(clean, currentState);
      void updateState({ hookProfile: clean });
    }

    async function resetComboCooldowns() {
      invalidateInFlightTelemetryPoll();
      try {
        const res = await panelFetch('/api/quota/reset-cooldowns', { method: 'POST', body: '{}' });
        const data = await res.json();
        if (res && res.ok && data && data.ok) {
          if (data.quotaPacer) {
            _lastQuotaPacerSnap = data.quotaPacer;
            if (lastPayloadCache && typeof lastPayloadCache === 'object') {
              lastPayloadCache.quotaPacer = data.quotaPacer;
            }
            renderWiretapAndQuota(undefined, data.quotaPacer);
          }
          flashStatus(L('Временные паузы Combo сброшены ✓', 'Combo cooldowns reset ✓'));
        } else {
          flashStatus('Combo: ' + ((data && data.error) || L('ошибка сброса', 'reset error')));
        }
      } catch {
        flashStatus(L('Ошибка сброса пауз Combo', 'Error resetting Combo cooldowns'));
      }
    }
