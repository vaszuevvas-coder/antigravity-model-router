    function escapeHtml(str) {
      if (str === null || str === undefined) return '';
      return String(str)
        .replace(/&/g, '&amp;')
        .replace(/</g, '&lt;')
        .replace(/>/g, '&gt;')
        .replace(/"/g, '&quot;')
        .replace(/'/g, '&#039;');
    }

    function formatExactInt(num) {
      const n = Math.round(Number(num || 0));
      return n.toLocaleString(isRu() ? 'ru-RU' : 'en-US');
    }

    function formatK(num) {
      const n = Number(num || 0);
      if (n >= 1000000) return (n / 1000000).toFixed(2) + 'M';
      if (n >= 10000) return (n / 1000).toFixed(1).replace(/\.0$/, '') + 'k';
      if (n >= 1000) return (n / 1000).toFixed(2).replace(/\.?0+$/, '') + 'k';
      return String(Math.round(n));
    }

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

    let _lastTelemetrySnapshot = null;

    function setHwTextIfChanged(el, nextText) {
      if (!el) return;
      const str = String(nextText ?? '');
      if (el.textContent !== str) {
        el.textContent = str;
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

    let _statsU3Lens = 'economy';
    let _hasActiveComboCooldowns = false;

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

    let _roiScale = 'day';
    let _roiHoverIdx = -1;
    let _roiLayerFilter = null;
    let _lastRoiTimeline = null;
    let _lastQuotaPacerSnap = null;
    let _lastCompactionSnapshot = null;
    let _roiAnimRaf = 0;
    let _roiAnimCurrentHeights = [];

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

    let _checkpointsViewMode = 'turns';
    let _latestCheckpointsList = [];
    let _latestTurnCheckpointsList = [];
    let _latestWorktreesList = [];
    let _activeTurnDiffPreview = null;

    let _latestVictoryRecipes = [];
    let _latestFederatedPeers = [];
    let _latestKnowledgeStats = null;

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

    let _lastSkillsDomSig = '';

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

    function syncFooterPluginVersion(pluginVersion) {
      if (!pluginVersion) return;
      const cleanVer = String(pluginVersion).trim();
      if (!cleanVer) return;
      const el = document.getElementById('footerPluginVersion');
      if (el) el.textContent = 'The Tunnel v' + cleanVer;
    }

    let _latestPitfallsList = [];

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

    const BLOCK_REQUIRED_SECTIONS = {
      skillsSectionCard: ['skills'],
      agentModeCard: ['circuit'],
      swarmBehaviorCard: ['swarm'],
      swarmTelemetryCard: ['swarm'],
      gpuRamCard: ['hw'],
      expertRamGpuFieldset: ['hw'],
      sentinelSectionCard: ['hw'],
      checkpointsCard: ['checkpoints'],
      intelligenceBayesianCard: ['bayesian', 'circuit'],
      expertCircuitBox: ['circuit'],
      memoryContextCard: ['compaction'],
      expertPitfallsBox: ['pitfalls'],
      expertKnowledgeBox: ['pitfalls'],
      expertGuardrailsCard: ['compaction'],
    };
    const _visibleBlockIds = new Set();
    let _blockIntersectionObserver = null;
    let _blockObserverReady = false;
    const _pendingBlockRenders = Object.create(null);
    const _loadedPanelSections = new Set();
    const _inFlightPanelSections = new Set();
    let _pendingHwRenderArgs = null;

    function isBlockRenderable(blockId, opts) {
      const el = document.getElementById(blockId);
      if (!el) return false;
      if (el.classList.contains('is-collapsed')) return false;
      if (document.body && document.body.getAttribute('data-panel-view') === 'full') {
        const curTab = normalizePanelFullTab(document.body.getAttribute('data-full-tab'));
        const tabHost = el.closest ? el.closest('[data-tab-panel]') : null;
        const ownTab = tabHost && typeof tabHost.getAttribute === 'function' ? tabHost.getAttribute('data-tab-panel') : '';
        if (ownTab && ownTab !== curTab) return false;
      }
      if (!(opts && opts.ignoreObserver) && _blockObserverReady && _visibleBlockIds.size > 0) {
        if (_visibleBlockIds.has(blockId)) return true;
        const tabHost = el.closest ? el.closest('[data-tab-panel]') : null;
        if (tabHost && tabHost.id && _visibleBlockIds.has(tabHost.id)) {
          return true;
        }
        return false;
      }
      return true;
    }

    function scheduleBlockRender(blockId, fn) {
      _pendingBlockRenders[blockId] = fn;
      if (isBlockRenderable(blockId)) {
        delete _pendingBlockRenders[blockId];
        fn();
      }
    }

    function scheduleHwBlockRender(gpu, ramCache, s, cpu) {
      if (typeof syncHwHeaderSummaryBadge === 'function') {
        syncHwHeaderSummaryBadge(s, gpu, ramCache);
      }
      const sentinelSnap = lastPayloadCache ? lastPayloadCache.sentinel : null;
      if (sentinelSnap !== undefined && sentinelSnap !== null) {
        scheduleBlockRender('sentinelSectionCard', function () {
          renderSentinelStatus(sentinelSnap, s);
        });
      }
      _pendingHwRenderArgs = { gpu: gpu, ramCache: ramCache, s: s, cpu: cpu };
      const runHwOnce = function () {
        if (!_pendingHwRenderArgs) return;
        const args = _pendingHwRenderArgs;
        _pendingHwRenderArgs = null;
        delete _pendingBlockRenders.gpuRamCard;
        delete _pendingBlockRenders.expertRamGpuFieldset;
        renderGpuAndRam(args.gpu, args.ramCache, args.s, args.cpu);
      };
      const isLiteView = document.body && document.body.getAttribute('data-panel-view') === 'lite';
      if (isLiteView || isBlockRenderable('gpuRamCard') || isBlockRenderable('expertRamGpuFieldset')) {
        runHwOnce();
        return;
      }
      if (typeof syncHeaderHardwareLivePills === 'function') {
        syncHeaderHardwareLivePills(gpu, ramCache, s, cpu);
      }
      _pendingBlockRenders.gpuRamCard = runHwOnce;
      _pendingBlockRenders.expertRamGpuFieldset = runHwOnce;
    }

    function flushVisibleBlockRenders(opts) {
      const keys = Object.keys(_pendingBlockRenders);
      for (let i = 0; i < keys.length; i++) {
        const blockId = keys[i];
        const fn = _pendingBlockRenders[blockId];
        if (typeof fn === 'function' && isBlockRenderable(blockId, opts)) {
          delete _pendingBlockRenders[blockId];
          fn();
        }
      }
    }

    function syncLoadedSectionsFromPayload(payload) {
      if (!payload || typeof payload !== 'object') return;
      if (payload.telemetry !== undefined) {
        _loadedPanelSections.add('core');
        if (payload.telemetry && typeof payload.telemetry === 'object' && payload.telemetry.swarm !== undefined) {
          _loadedPanelSections.add('swarm');
        }
      }
      if (payload.skills !== undefined) _loadedPanelSections.add('skills');
      if (
        payload.checkpoints !== undefined ||
        payload.turnCheckpoints !== undefined ||
        payload.shadowWorktrees !== undefined
      ) {
        _loadedPanelSections.add('checkpoints');
      }
      if (payload.bayesian !== undefined) _loadedPanelSections.add('bayesian');
      if (payload.circuitBreaker !== undefined) _loadedPanelSections.add('circuit');
      if (payload.compaction !== undefined) _loadedPanelSections.add('compaction');
      if (
        payload.pitfalls !== undefined ||
        payload.victoryRecipes !== undefined ||
        payload.knowledgeStats !== undefined
      ) {
        _loadedPanelSections.add('pitfalls');
      }
      if (
        payload.gpu !== undefined ||
        payload.ramCache !== undefined ||
        payload.cpu !== undefined
      ) {
        _loadedPanelSections.add('hw');
      }
    }

    let _refreshAllSeq = 0;
    let _refreshAllAbortCtrl = null;
    let _telemetryPollSeq = 0;
    let _telemetryPollAbortCtrl = null;

    function invalidateInFlightTelemetryPoll() {
      _telemetryPollSeq += 1;
      telemetryLastSig = '';
      telemetryPollInFlight = false;
      if (_telemetryPollAbortCtrl) {
        try { _telemetryPollAbortCtrl.abort(); } catch {}
        _telemetryPollAbortCtrl = null;
      }
    }

    function getWsEpochSafe() {
      return typeof getPanelWorkspaceEpoch === 'function' ? getPanelWorkspaceEpoch() : 0;
    }

    async function ensurePanelSectionsLoaded(sectionNames) {
      if (!Array.isArray(sectionNames) || sectionNames.length === 0) return null;
      const missing = [];
      for (let i = 0; i < sectionNames.length; i++) {
        const sec = sectionNames[i];
        if (!sec || _loadedPanelSections.has(sec) || _inFlightPanelSections.has(sec)) continue;
        if (missing.indexOf(sec) === -1) missing.push(sec);
      }
      if (missing.length === 0) return null;
      const wsEpoch = getWsEpochSafe();
      for (let i = 0; i < missing.length; i++) {
        _inFlightPanelSections.add(missing[i]);
      }
      try {
        const res = await panelFetch('/api/panel-sections?sections=' + encodeURIComponent(missing.join(',')), { method: 'GET' });
        if (wsEpoch !== getWsEpochSafe()) return null;
        if (!res || !res.ok) return null;
        const data = await res.json();
        if (wsEpoch !== getWsEpochSafe()) return null;
        if (!data || data.ok === false) return null;
        syncLoadedSectionsFromPayload(data);
        if (!lastPayloadCache) {
          lastPayloadCache = { state: currentState };
        }
        if (data.telemetry !== undefined) {
          lastPayloadCache.telemetry = data.telemetry;
          _lastTelemetrySnapshot = data.telemetry;
          syncSwarmHeaderPills(data.telemetry, currentState);
          scheduleBlockRender('swarmBehaviorCard', function () {
            renderSwarmTelemetry(data.telemetry ? data.telemetry.swarm : null, currentState);
          });
          scheduleBlockRender('swarmTelemetryCard', function () {
            renderTelemetry(data.telemetry);
          });
        }
        if (data.skills !== undefined) lastPayloadCache.skills = data.skills;
        if (data.checkpoints !== undefined) lastPayloadCache.checkpoints = data.checkpoints;
        if (data.turnCheckpoints !== undefined) lastPayloadCache.turnCheckpoints = data.turnCheckpoints;
        if (data.shadowWorktrees !== undefined) lastPayloadCache.shadowWorktrees = data.shadowWorktrees;
        if (data.pitfalls !== undefined) lastPayloadCache.pitfalls = data.pitfalls;
        if (data.victoryRecipes !== undefined) lastPayloadCache.victoryRecipes = data.victoryRecipes;
        if (data.federatedPeers !== undefined) lastPayloadCache.federatedPeers = data.federatedPeers;
        if (data.knowledgeStats !== undefined) lastPayloadCache.knowledgeStats = data.knowledgeStats;
        if (data.bayesian !== undefined) lastPayloadCache.bayesian = data.bayesian;
        if (data.circuitBreaker !== undefined) lastPayloadCache.circuitBreaker = data.circuitBreaker;
        if (data.compaction !== undefined) lastPayloadCache.compaction = data.compaction;
        if (data.ramCache !== undefined) lastPayloadCache.ramCache = data.ramCache;
        if (data.gpu !== undefined) lastPayloadCache.gpu = data.gpu;
        if (data.cpu !== undefined) lastPayloadCache.cpu = data.cpu;
        if (data.sentinel !== undefined) lastPayloadCache.sentinel = data.sentinel;
        if (data.hardwareProfile !== undefined) {
          lastPayloadCache.hardwareProfile = data.hardwareProfile;
          currentHardwareProfile = data.hardwareProfile;
        }
        if ((data.gpu !== undefined || data.hardwareProfile !== undefined) && typeof refreshMascotTourQuickSetup === 'function') {
          refreshMascotTourQuickSetup();
        }
        if (data.hardwareCeilings) {
          lastPayloadCache.hardwareCeilings = data.hardwareCeilings;
          currentHardwareCeilings = data.hardwareCeilings;
        } else if (data.hardwareProfile && data.hardwareProfile.hardwareCeilings) {
          currentHardwareCeilings = data.hardwareProfile.hardwareCeilings;
        }

        if (data.skills !== undefined) {
          scheduleBlockRender('skillsSectionCard', function () {
            renderSkills(data.skills, currentState.skillModes);
          });
        }
        if (data.checkpoints !== undefined || data.turnCheckpoints !== undefined || data.shadowWorktrees !== undefined) {
          scheduleBlockRender('checkpointsCard', function () {
            renderCheckpoints(data.checkpoints, data.turnCheckpoints, data.shadowWorktrees);
          });
        }
        if (data.pitfalls !== undefined) {
          scheduleBlockRender('expertPitfallsBox', function () {
            renderPitfalls(data.pitfalls);
          });
        }
        if (data.victoryRecipes !== undefined || data.federatedPeers !== undefined || data.knowledgeStats !== undefined) {
          scheduleBlockRender('expertKnowledgeBox', function () {
            renderKnowledgeHub(data.victoryRecipes, data.federatedPeers, data.knowledgeStats);
          });
        }
        if (data.bayesian !== undefined) {
          scheduleBlockRender('intelligenceBayesianCard', function () {
            renderBayesian(data.bayesian, currentState);
          });
        }
        if (data.circuitBreaker !== undefined) {
          scheduleBlockRender('expertCircuitBox', function () {
            renderCircuitBreaker(data.circuitBreaker);
          });
          updateAutopilotLiveText(currentState, data.circuitBreaker);
        }
        if (data.compaction !== undefined) {
          if (typeof syncGlobalCompactionIndicators === 'function') {
            syncGlobalCompactionIndicators(data.compaction);
          }
          scheduleBlockRender('memoryContextCard', function () {
            renderCompaction(data.compaction);
          });
        }
        if (data.gpu !== undefined || data.ramCache !== undefined || data.cpu !== undefined) {
          scheduleHwBlockRender(
            data.gpu !== undefined ? data.gpu : lastPayloadCache.gpu,
            data.ramCache !== undefined ? data.ramCache : lastPayloadCache.ramCache,
            currentState,
            data.cpu !== undefined ? data.cpu : lastPayloadCache.cpu
          );
        }
        if (data.sentinel !== undefined) {
          if (typeof syncSentinelNormalizedFindings === 'function') {
            syncSentinelNormalizedFindings(data.sentinel);
          }
          scheduleBlockRender('sentinelSectionCard', function () {
            renderSentinelStatus(data.sentinel, currentState);
          });
          if (typeof syncGuardDockFromSentinel === 'function') {
            syncGuardDockFromSentinel(
              typeof _lastNormalizedSentinelFindings !== 'undefined' ? _lastNormalizedSentinelFindings : [],
              typeof _lastSentinelAlertCounts !== 'undefined' ? _lastSentinelAlertCounts : null
            );
          } else if (typeof renderGuardDock === 'function') {
            renderGuardDock(null);
          }
        }
        return data;
      } catch (e) {
        return null;
      } finally {
        if (wsEpoch === getWsEpochSafe()) {
          for (let i = 0; i < missing.length; i++) {
            _inFlightPanelSections.delete(missing[i]);
          }
        }
      }
    }

    function maybeLoadMissingSectionsForBlock(blockId, opts) {
      const req = BLOCK_REQUIRED_SECTIONS[blockId];
      if (!req || req.length === 0) return;
      if (!isBlockRenderable(blockId, opts)) return;
      void ensurePanelSectionsLoaded(req);
    }

    function computeActiveTelemetrySections() {
      if (document.body && document.body.getAttribute('data-panel-view') === 'lite') {
        return ['core', 'swarm', 'hw', 'compaction'];
      }
      const curTab = normalizePanelFullTab(document.body && document.body.getAttribute('data-full-tab'));
      const secs = ['core', 'hw', 'compaction'];
      if (curTab === 'behavior' || curTab === 'economy') {
        secs.push('swarm');
      }
      if (curTab === 'behavior' || curTab === 'bugs') {
        secs.push('circuit');
      }
      if (curTab === 'bugs') {
        secs.push('bayesian');
      }
      return secs;
    }

    function refreshBlockVisibilityObserver() {
      _visibleBlockIds.clear();
      _blockObserverReady = false;
      if (!_blockIntersectionObserver) return;
      _blockIntersectionObserver.disconnect();
      for (let i = 0; i < DEFAULT_PANEL_BLOCK_ORDER.length; i++) {
        const el = document.getElementById(DEFAULT_PANEL_BLOCK_ORDER[i]);
        if (el) _blockIntersectionObserver.observe(el);
      }
    }

    function initBlockVisibilityObserver() {
      if (typeof window.IntersectionObserver !== 'function') return;
      if (_blockIntersectionObserver) {
        refreshBlockVisibilityObserver();
        return;
      }
      _blockIntersectionObserver = new IntersectionObserver(function (entries) {
        const becameVisible = [];
        for (let i = 0; i < entries.length; i++) {
          const entry = entries[i];
          const id = entry && entry.target ? entry.target.id : '';
          if (!id) continue;
          if (entry.isIntersecting) {
            _visibleBlockIds.add(id);
            entry.target.classList.remove('is-offscreen');
            becameVisible.push(id);
          } else {
            _visibleBlockIds.delete(id);
            entry.target.classList.add('is-offscreen');
          }
        }
        _blockObserverReady = true;
        if (becameVisible.length > 0) {
          flushVisibleBlockRenders();
          for (let i = 0; i < becameVisible.length; i++) {
            maybeLoadMissingSectionsForBlock(becameVisible[i]);
          }
        }
      }, { root: null, rootMargin: '140px 0px', threshold: 0.01 });
      refreshBlockVisibilityObserver();
    }

    function renderPayload(payload) {
      if (payload && payload.state && (payload.telemetry || payload.gpu || payload.skills || payload.includedSections)) {
        const mergedCache = lastPayloadCache ? Object.assign({}, lastPayloadCache, payload) : Object.assign({}, payload);
        delete mergedCache._uiLayoutOnly;
        lastPayloadCache = mergedCache;
      }
      syncLoadedSectionsFromPayload(payload);
      if (payload && payload.pluginVersion) {
        syncFooterPluginVersion(payload.pluginVersion);
      }
      if (payload && (payload.knownWorkspaces || payload.activeWorkspace || payload.autoWorkspace)) {
        const prevWsKey = typeof normalizeWsClientKey === 'function' ? normalizeWsClientKey(_activeWorkspaceResolved) : String(_activeWorkspaceResolved || '');
        const nextWsRaw = (payload && typeof payload.activeWorkspace === 'string' && payload.activeWorkspace) ? payload.activeWorkspace : '';
        const nextWsKey = nextWsRaw ? (typeof normalizeWsClientKey === 'function' ? normalizeWsClientKey(nextWsRaw) : nextWsRaw) : '';
        if (prevWsKey && nextWsKey && prevWsKey !== nextWsKey) {
          if (typeof resetSentinelTransientState === 'function') resetSentinelTransientState();
          if (typeof resetGuardDockTransientState === 'function') resetGuardDockTransientState();
        }
        renderWorkspaceSwitcher(payload);
      } else {
        syncWorkspaceSwitcherBadge();
      }
      const s = payload && payload.state ? payload.state : (payload || {});
      currentState = s;
      const activeLangEarly = normalizeUiLanguage(s.uiLanguage);
      if (typeof applyUiLanguageDom === 'function') {
        applyUiLanguageDom(activeLangEarly);
      }
      if (typeof maybeAutoStartMascotTour === 'function') {
        maybeAutoStartMascotTour(s);
      }
      ensureBlockMoveControls();
      applyPanelBlockOrder(s.panelBlockOrder, Array.isArray(s.panelBlockOrder));
      applyAllCollapsedCardsState(s.panelCollapsedCards);
      applyAllSpoilersOpenState(s.panelOpenSpoilers);
      const isAdvisor = s.confirmBeforeRun !== false;
      const confirmThr = s.confirmThreshold || 'M';

      applyAgentModeBoxes(isAdvisor);

      document.querySelectorAll('#confirmThresholdGroup button').forEach((btn) => {
        btn.classList.toggle('active', btn.dataset.val === confirmThr);
      });

      const activeSubTier = s.subscriptionTier === 'ultra' ? 'ultra' : 'pro';
      applySubscriptionTierDom(activeSubTier);

      document.querySelectorAll('#strategyGroup button').forEach((btn) => {
        btn.classList.toggle('active', btn.dataset.val === s.strategy);
      });

      document.querySelectorAll('#thresholdGroup button').forEach((btn) => {
        btn.classList.toggle('active', btn.dataset.val === s.heavyThreshold);
      });

      const activeSwarmMode = s.swarmMode || 'auto_xl';
      document.querySelectorAll('#swarmModeGroup button').forEach((btn) => {
        btn.classList.toggle('active', btn.dataset.val === activeSwarmMode);
      });

      const rawSwarmTier = s.swarmWorkerTier || 'helium_auto';
      const activeSwarmTier = activeSubTier === 'pro' && rawSwarmTier === 'carbon_auto'
        ? 'neon_auto'
        : (rawSwarmTier === 'helium_auto' || rawSwarmTier === 'hydrogen_auto' || rawSwarmTier === 'neon_auto' || rawSwarmTier === 'carbon_auto' || rawSwarmTier === 'inherit' ? rawSwarmTier : 'helium_auto');
      document.querySelectorAll('#swarmWorkerTierGroup button').forEach((btn) => {
        btn.classList.toggle('active', btn.dataset.val === activeSwarmTier);
      });

      if (typeof applyPanelThemeDom === 'function') {
        applyPanelThemeDom(s.panelTheme, true);
      } else {
        document.body.setAttribute('data-panel-theme', typeof normalizeUiTheme === 'function' ? normalizeUiTheme(s.panelTheme) : 'glass_teal');
      }
      if (typeof applyPanelCustomColorsDom === 'function') {
        if (typeof isPanelCustomColorsSavePending === 'function' && isPanelCustomColorsSavePending()) {
          applyPanelCustomColorsDom(undefined, s.panelTheme, false);
        } else {
          applyPanelCustomColorsDom(s.panelCustomColors || {}, s.panelTheme, true);
        }
      }

      const activeLang = normalizeUiLanguage(s.uiLanguage);
      if (typeof syncConfirmedUiLanguageBaseline === 'function' && s && typeof s.uiLanguage === 'string' && s.uiLanguage.trim()) {
        syncConfirmedUiLanguageBaseline(activeLang);
      }
      if (typeof applyUiLanguageDom === 'function') {
        applyUiLanguageDom(activeLang);
      }

      const activeViewMode = normalizePanelViewMode(s.panelViewMode);
      applyPanelViewModeDom(activeViewMode, true);

      if (_panelFullTabUserSelected && _panelFullTabActiveLocal) {
        if (currentState && typeof currentState === 'object') {
          currentState.panelFullTab = _panelFullTabActiveLocal;
        }
        applyPanelFullTabDom(_panelFullTabActiveLocal, false);
      } else {
        applyPanelFullTabDom(s.panelFullTab, Boolean(s.panelFullTab));
      }

      if (typeof applyPanelUiScaleDom === 'function') {
        applyPanelUiScaleDom(s.panelUiScale || 'auto', true);
      }

      const swVerifierEl = document.getElementById('chk-swarmAutoVerifier');
      if (swVerifierEl) swVerifierEl.checked = s.swarmAutoVerifier !== false;
      const swQuotaEl = document.getElementById('chk-swarmQuotaFailover');
      if (swQuotaEl) swQuotaEl.checked = s.swarmQuotaFailover !== false;

      const designGateOn = s.uiDesignPreviewGate !== false;
      document.querySelectorAll('#uiDesignGateGroup button').forEach((btn) => {
        btn.classList.toggle('active', (btn.dataset.val === 'on') === designGateOn);
      });

      const activeUiInspMode = (s.uiInspirationMode === 'showroom' || s.uiInspirationMode === 'web_refs')
        ? s.uiInspirationMode
        : 'ask';
      document.querySelectorAll('#uiInspirationModeGroup button').forEach((btn) => {
        btn.classList.toggle('active', btn.dataset.val === activeUiInspMode);
      });
      const inspRowEl = document.getElementById('uiInspirationModeRow');
      if (inspRowEl) {
        inspRowEl.style.opacity = designGateOn ? '1' : '0.5';
      }
      const inspHintEl = document.getElementById('uiInspirationModeHint');
      if (inspHintEl) {
        if (!designGateOn) {
          inspHintEl.textContent = L(
            'Превью-гейт отключён: включите показ примеров выше, чтобы использовать витрину A/B/C или поиск веб-референсов.',
            'Preview gate is off: enable previews above to use the A/B/C showroom or web reference search.'
          );
        } else if (activeUiInspMode === 'showroom') {
          inspHintEl.textContent = L(
            'Режим «Витрина A/B/C»: ИИ сразу спросит желаемый стиль и соберёт 3 авторских интерактивных прототипа без веб-поиска.',
            '"A/B/C Showroom" mode: AI asks your style preference and builds 3 custom interactive prototypes without web search.'
          );
        } else if (activeUiInspMode === 'web_refs') {
          inspHintEl.textContent = L(
            'Режим «Веб-референсы»: ИИ спросит стиль и соберёт 3 открытых референса + CSS-токены через локальный Zero-LLM экстрактор и кэш (минимум токенов).',
            '"Web Refs" mode: AI gathers 3 live references + CSS tokens via the local Zero-LLM extractor & cache (minimal tokens).'
          );
        } else {
          inspHintEl.textContent = L(
            'Режим «Спрашивать»: ИИ предложит выбор между 3 локальными прототипами A/B/C, поиском живых примеров в сети (21st.dev, Godly, CodePen и др.) и гибридом.',
            '"Ask" mode: AI offers a choice between 3 local A/B/C prototypes, live web references (21st.dev, Godly, CodePen, etc.), or a hybrid.'
          );
        }
      }

      const activeGrillMode = (s.grillMode === 'off' || s.grillMode === 'always') ? s.grillMode : 'auto';
      document.querySelectorAll('#grillModeGroup button').forEach((btn) => {
        btn.classList.toggle('active', btn.dataset.val === activeGrillMode);
      });

      const activeAutoSpecMode = (s.autoSpecMode === 'off' || s.autoSpecMode === 'always') ? s.autoSpecMode : 'auto';
      const activeAutoSpecOutput = s.autoSpecOutput === 'chat' ? 'chat' : 'thinking';
      document.querySelectorAll('#autoSpecModeGroup button').forEach((btn) => {
        btn.classList.toggle('active', btn.dataset.val === activeAutoSpecMode);
      });
      document.querySelectorAll('#autoSpecOutputGroup button').forEach((btn) => {
        btn.classList.toggle('active', btn.dataset.val === activeAutoSpecOutput);
      });
      const autoSpecOutputRowEl = document.getElementById('autoSpecOutputRow');
      if (autoSpecOutputRowEl) {
        autoSpecOutputRowEl.classList.toggle('is-sub-disabled', activeAutoSpecMode === 'off');
      }
      const autoSpecHintEl = document.getElementById('autoSpecModeHint');
      if (autoSpecHintEl) {
        if (activeAutoSpecMode === 'off') {
          autoSpecHintEl.textContent = L('Выкл · разово через /spec', 'Off · trigger once via /spec');
        } else if (activeAutoSpecMode === 'always') {
          autoSpecHintEl.textContent = L('Карта файлов и контрактов на S–XL', 'Files & contracts spec on S–XL');
        } else {
          autoSpecHintEl.textContent = L('Карта файлов и контрактов на M–XL', 'Files & contracts spec on M–XL');
        }
      }

      const activeLeanMode = (s.leanMode === 'off' || s.leanMode === 'lite' || s.leanMode === 'ultra') ? s.leanMode : 'full';
      document.querySelectorAll('#leanModeGroup button').forEach((btn) => {
        btn.classList.toggle('active', btn.dataset.val === activeLeanMode);
      });
      const leanHintEl = document.getElementById('leanModeHint');
      if (leanHintEl) {
        if (activeLeanMode === 'off') {
          leanHintEl.textContent = L(
            'Режим «Выкл»: правила экономии нового кода Ponytail отключены.',
            '"Off" mode: Ponytail code-reuse ladder is disabled.'
          );
        } else if (activeLeanMode === 'lite') {
          leanHintEl.textContent = L(
            'Режим «Lite»: подсказывает компактные альтернативы на базе существующих функций проекта.',
            '"Lite" mode: suggests compact alternatives reusing existing repo helpers.'
          );
        } else if (activeLeanMode === 'ultra') {
          leanHintEl.textContent = L(
            'Режим «Ultra»: жёстко оспаривает лишние абстракции и новые зависимости до правок.',
            '"Ultra" mode: strictly challenges redundant abstractions and deps before editing.'
          );
        } else {
          leanHintEl.textContent = L(
            'Режим «Full»: 7-ступенчатая лестница переиспользования кода и метки shortcut:.',
            '"Full" mode: 7-step code-reuse ladder with explicit shortcut: markers.'
          );
        }
      }

      const activeTerseMode = (s.terseMode === 'caveman' || s.terseMode === 'ultracave') ? s.terseMode : 'off';
      document.querySelectorAll('#terseModeGroup button').forEach((btn) => {
        btn.classList.toggle('active', btn.dataset.val === activeTerseMode);
      });
      const terseHintEl = document.getElementById('terseModeHint');
      if (terseHintEl) {
        if (activeTerseMode === 'caveman') {
          terseHintEl.textContent = L(
            'Режим «Caveman»: стандарт ASD-STE100 (до 20 слов во фразе, без воды; код не сокращается).',
            '"Caveman" mode: ASD-STE100 brevity (<=20 words/sentence, zero filler; code untouched).'
          );
        } else if (activeTerseMode === 'ultracave') {
          terseHintEl.textContent = L(
            'Режим «Ultra»: сверхплотный телеграфный ответ до 12 слов во фразе (код без сокращений).',
            '"Ultra" mode: ultra-dense <=12 words/sentence telegraphic replies (code untouched).'
          );
        } else {
          terseHintEl.textContent = L(
            'Режим «Выкл»: стандартный лаконичный стиль ответов без жёсткого лимита слов.',
            '"Off" mode: standard concise replies without strict per-sentence word cap.'
          );
        }
      }
      const advisorFineTuneBadgeEl = document.getElementById('advisorFineTuneBadge');
      if (advisorFineTuneBadgeEl) {
        const fineParts = [];
        if (activeLeanMode !== 'off') {
          fineParts.push(
            activeLeanMode === 'lite'
              ? L('Ponytail: Мягкий', 'Ponytail: Soft')
              : (activeLeanMode === 'ultra' ? L('Ponytail: Макс', 'Ponytail: Max') : L('Ponytail: Строгий', 'Ponytail: Strict'))
          );
        }
        if (activeTerseMode === 'caveman') fineParts.push(L('Кратко', 'Brief'));
        else if (activeTerseMode === 'ultracave') fineParts.push(L('Сверхкратко', 'Ultra-brief'));
        advisorFineTuneBadgeEl.textContent = fineParts.length > 0 ? fineParts.join(' · ') : L('Стандарт', 'Default');
      }
      const grillHintEl = document.getElementById('grillModeHint');
      if (grillHintEl) {
        if (activeGrillMode === 'off') {
          grillHintEl.textContent = L('Выкл · разово кнопкой Grill-Me', 'Off · trigger once via Grill-Me');
        } else if (activeGrillMode === 'always') {
          grillHintEl.textContent = L('Интервью по развилкам на S–XL', 'Decision-tree interview on S–XL');
        } else {
          grillHintEl.textContent = L('Опрос развилок на задачах M–XL', 'Decision-tree interview on M–XL');
        }
      }

      // Оформление ответов, связка с Orchestrator и кристаллизация навыков
      const orchSynEl = document.getElementById('chk-orchestratorSmartSynergy');
      if (orchSynEl) orchSynEl.checked = s.orchestratorSmartSynergy !== false;
      const showBadgeEl = document.getElementById('chk-showBadge');
      if (showBadgeEl) showBadgeEl.checked = !!s.showBadge;
      const skillCrysEl = document.getElementById('chk-skillCrystallizer');
      if (skillCrysEl) skillCrysEl.checked = s.skillCrystallizer !== false;

      // Синхронизация подсветки диапазонов Матрицы S / M / L / XL
      const BMX_RANK = { S: 0, M: 1, L: 2, XL: 3 };
      const markBmxSpan = (rootId, startIdx, opts) => {
        const root = document.getElementById(rootId);
        if (!root) return;
        const skipSm = Boolean(opts && opts.synergySkipSm);
        root.querySelectorAll('.bmx-cell[data-scale]').forEach((cell) => {
          const rank = BMX_RANK[cell.dataset.scale];
          const covered = typeof rank === 'number' && rank >= startIdx;
          if (covered) cell.setAttribute('data-covered', 'true');
          else cell.removeAttribute('data-covered');
          if (covered && skipSm && rank <= 1) cell.setAttribute('data-synergy-skip', 'true');
          else cell.removeAttribute('data-synergy-skip');
        });
      };
      const smartSynergyOn = s.orchestratorSmartSynergy !== false;
      const confirmStartRank = !isAdvisor ? 99 : (confirmThr === 'ALL' ? 0 : (confirmThr === 'L' ? 2 : 1));
      markBmxSpan('confirmThresholdGroup', confirmStartRank, { synergySkipSm: isAdvisor && smartSynergyOn && confirmThr !== 'ALL' });
      const bmxConfirmSubEl = document.getElementById('bmxConfirmSub');
      if (bmxConfirmSubEl) {
        if (confirmThr === 'ALL') {
          bmxConfirmSubEl.textContent = L('Подтверждение плана на всех S–XL', 'Plan gate on all S–XL tasks');
        } else if (confirmThr === 'L') {
          bmxConfirmSubEl.textContent = L('S/M сразу · опрос только на L–XL', 'S/M auto · gate on L–XL only');
        } else {
          bmxConfirmSubEl.textContent = smartSynergyOn
            ? L('С M+ (Orchestrator без опросов на S/M)', 'From M+ (Orchestrator skips S/M)')
            : L('S сразу · опрос на задачах M–XL', 'S auto · gate on M–XL tasks');
        }
      }
      markBmxSpan('grillModeGroup', activeGrillMode === 'always' ? 0 : (activeGrillMode === 'auto' ? 1 : 99));
      markBmxSpan('autoSpecModeGroup', activeAutoSpecMode === 'always' ? 0 : (activeAutoSpecMode === 'auto' ? 1 : 99));
      const thrStartRank = s.heavyThreshold === 'M' ? 1 : (s.heavyThreshold === 'XL' ? 3 : 2);
      markBmxSpan('thresholdGroup', thrStartRank);
      markBmxSpan('bmxBadgeSpan', s.showBadge ? 1 : 99);
      const swarmStartRank = activeSwarmMode === 'auto_all' ? 0 : (activeSwarmMode === 'aggressive_l' ? 2 : (activeSwarmMode === 'auto_xl' ? 3 : 99));
      markBmxSpan('swarmModeGroup', swarmStartRank);

      const activeHookProfile = (s.hookProfile === 'minimal' || s.hookProfile === 'strict') ? s.hookProfile : 'standard';
      document.querySelectorAll('#hookProfileGroup button').forEach((btn) => {
        btn.classList.toggle('active', btn.dataset.val === activeHookProfile);
      });
      const hookProfileHintEl = document.getElementById('hookProfileHint');
      if (hookProfileHintEl) {
        if (activeHookProfile === 'minimal') {
          hookProfileHintEl.textContent = L(
            'Профиль «Лёгкий»: отключены тяжёлые каскады и мутационные проверки — минимум задержек.',
            '"Minimal" profile: disables heavy cascade & mutation checks for lowest latency.'
          );
        } else if (activeHookProfile === 'strict') {
          hookProfileHintEl.textContent = L(
            'Профиль «Строгий»: принудительно активны все щиты, LSP и защита конфигов линтеров.',
            '"Strict" profile: forces all shields, LSP and linter config protection on.'
          );
        } else {
          hookProfileHintEl.textContent = L(
            'Профиль «Стандарт»: действуют ваши индивидуальные переключатели контуров.',
            '"Standard" profile: uses your individual contour toggles below.'
          );
        }
      }

      // 24 ключевые системы разведки, мышления и защиты ИИ-Пилота
      const guardrailModules = [
        'repoMap', 'pageRankGraph', 'zeroTurnSlices', 'sessionHandoff', 'pitfallLedger',
        'thinkingLimiter', 'bayesianRouter', 'toolPruning', 'readDedup', 'obsMasking', 'historyCompaction',
        'diffOnly', 'transactionalPatch', 'shadowCheckpoints', 'shadowWorktreeEnabled', 'blastRadius',
        'selfVerify', 'cascadeVerify', 'testImpactVerify', 'circuitBreaker', 'securityGuard', 'configProtection',
        'completionGates', 'runtimeWiretapEnabled', 'quotaPacerEnabled'
      ];
      for (let i = 0; i < guardrailModules.length; i++) {
        const k = guardrailModules[i];
        const el = document.getElementById('chk-' + k);
        if (el) el.checked = s[k] !== false;
      }
      const chkVoiceComp = document.getElementById('chk-composerVoiceEnabled');
      if (chkVoiceComp) chkVoiceComp.checked = Boolean(s.composerVoiceEnabled);
      const chkMutGuard = document.getElementById('chk-mutationGuardEnabled');
      if (chkMutGuard) chkMutGuard.checked = Boolean(s.mutationGuardEnabled);
      if (typeof TOGGLE_PRESET_GROUPS !== 'undefined' && TOGGLE_PRESET_GROUPS && TOGGLE_PRESET_GROUPS.hw && Array.isArray(TOGGLE_PRESET_GROUPS.hw.keys)) {
        for (let i = 0; i < TOGGLE_PRESET_GROUPS.hw.keys.length; i++) {
          const hk = TOGGLE_PRESET_GROUPS.hw.keys[i];
          const hel = document.getElementById('chk-' + hk);
          if (hel) {
            const defFalse = typeof HOOK_PROFILE_DEFAULT_FALSE_KEYS !== 'undefined' && HOOK_PROFILE_DEFAULT_FALSE_KEYS && HOOK_PROFILE_DEFAULT_FALSE_KEYS.has(hk);
            hel.checked = defFalse ? Boolean(s[hk]) : s[hk] !== false;
          }
        }
      }
      const voiceBtnEl = document.getElementById('btnVoiceComposer');
      if (voiceBtnEl) voiceBtnEl.style.display = s.composerVoiceEnabled ? 'inline-flex' : 'none';
      if (typeof syncTogglePresetsUi === 'function') syncTogglePresetsUi(s);

      if (payload && (payload.wiretapFaults !== undefined || payload.quotaPacer !== undefined)) {
        renderWiretapAndQuota(payload.wiretapFaults, payload.quotaPacer);
      }

      if (payload && payload.skills !== undefined) {
        scheduleBlockRender('skillsSectionCard', function () {
          renderSkills(payload.skills, s.skillModes);
        });
      } else if (discoveredSkills.length > 0) {
        scheduleBlockRender('skillsSectionCard', function () {
          renderSkills(discoveredSkills, s.skillModes);
        });
      }

      if (payload && payload.telemetry) {
        _lastTelemetrySnapshot = payload.telemetry;
        syncSwarmHeaderPills(payload.telemetry, s);
        scheduleBlockRender('swarmBehaviorCard', function () {
          renderSwarmTelemetry(payload.telemetry.swarm, s);
        });
        scheduleBlockRender('swarmTelemetryCard', function () {
          renderTelemetry(payload.telemetry);
          renderRoiTimeline(payload.roiTimeline || _lastRoiTimeline, payload.quotaPacer || _lastQuotaPacerSnap, false);
        });
      } else {
        syncSwarmHeaderPills(null, s);
        scheduleBlockRender('swarmBehaviorCard', function () {
          renderSwarmTelemetry(null, s);
        });
        scheduleBlockRender('swarmTelemetryCard', function () {
          if (_lastRoiTimeline) renderRoiTimeline(_lastRoiTimeline, payload ? payload.quotaPacer : _lastQuotaPacerSnap, false);
        });
      }

      if (payload && (payload.checkpoints !== undefined || payload.turnCheckpoints !== undefined || payload.shadowWorktrees !== undefined)) {
        scheduleBlockRender('checkpointsCard', function () {
          renderCheckpoints(payload.checkpoints, payload.turnCheckpoints, payload.shadowWorktrees);
        });
      } else {
        renderShadowWorktrees();
      }

      if (payload && payload.hardwareProfile) {
        currentHardwareProfile = payload.hardwareProfile;
      }
      if (payload && payload.hardwareCeilings) {
        currentHardwareCeilings = payload.hardwareCeilings;
      } else if (payload && payload.hardwareProfile && payload.hardwareProfile.hardwareCeilings) {
        currentHardwareCeilings = payload.hardwareProfile.hardwareCeilings;
      }
      if (payload && payload.circuitBreaker !== undefined) {
        scheduleBlockRender('expertCircuitBox', function () {
          renderCircuitBreaker(payload.circuitBreaker);
        });
      }
      if (payload && payload.compaction !== undefined) {
        if (typeof syncGlobalCompactionIndicators === 'function') {
          syncGlobalCompactionIndicators(payload.compaction);
        }
        scheduleBlockRender('memoryContextCard', function () {
          renderCompaction(payload.compaction);
        });
      }
      if (payload && payload.pitfalls !== undefined) {
        renderPitfalls(payload.pitfalls);
        scheduleBlockRender('expertKnowledgeBox', function () {
          renderKnowledgeHub(payload.victoryRecipes, payload.federatedPeers, payload.knowledgeStats);
        });
      } else {
        renderKnowledgeHub();
      }
      if (payload && payload.bayesian !== undefined) {
        scheduleBlockRender('intelligenceBayesianCard', function () {
          renderBayesian(payload.bayesian, s);
        });
      }
      syncSentinelCheckboxes(s);
      const curThresh = String(s.compactionTokenThreshold || 120000);
      document.querySelectorAll('#compactionThresholdGroup button').forEach(function (btn) {
        const isActive = btn.dataset.val === curThresh;
        btn.classList.toggle('active', isActive);
        btn.setAttribute('aria-pressed', isActive ? 'true' : 'false');
      });
      applyHookProfileOverridesToUi(activeHookProfile, s);
      const hwSnapCtx = typeof _lastHwRenderCtx !== 'undefined' ? _lastHwRenderCtx : null;
      const resolvedGpuForRender = (payload && payload.gpu !== undefined)
        ? payload.gpu
        : ((lastPayloadCache && lastPayloadCache.gpu !== undefined) ? lastPayloadCache.gpu : (hwSnapCtx ? hwSnapCtx.gpu : null));
      const resolvedRamForRender = (payload && payload.ramCache !== undefined)
        ? payload.ramCache
        : ((lastPayloadCache && lastPayloadCache.ramCache !== undefined) ? lastPayloadCache.ramCache : (hwSnapCtx ? hwSnapCtx.ramCache : null));
      const resolvedCpuForRender = (payload && payload.cpu !== undefined)
        ? payload.cpu
        : ((lastPayloadCache && lastPayloadCache.cpu !== undefined) ? lastPayloadCache.cpu : (hwSnapCtx ? hwSnapCtx.cpu : null));

      if (typeof syncHwHeaderSummaryBadge === 'function') {
        syncHwHeaderSummaryBadge(s, resolvedGpuForRender, resolvedRamForRender);
      }
      const hasAnyHwData = Boolean(
        (payload && (payload.gpu !== undefined || payload.ramCache !== undefined || payload.cpu !== undefined)) ||
        resolvedGpuForRender ||
        resolvedRamForRender ||
        resolvedCpuForRender
      );
      if (
        !(payload && payload._uiLayoutOnly === true) &&
        hasAnyHwData
      ) {
        scheduleHwBlockRender(
          resolvedGpuForRender,
          resolvedRamForRender,
          s,
          resolvedCpuForRender
        );
      }
      if (payload && payload.sentinel !== undefined) {
        if (typeof syncSentinelNormalizedFindings === 'function') {
          syncSentinelNormalizedFindings(payload.sentinel);
        }
        scheduleBlockRender('sentinelSectionCard', function () {
          renderSentinelStatus(payload.sentinel, s);
        });
      }
      if (payload && payload.guardPulse !== undefined && typeof renderGuardDock === 'function') {
        renderGuardDock(payload.guardPulse);
      }
      renderTaskProgressAndHud(payload ? payload.taskProgress : null, payload ? payload.floatingHud : null, s);

      // Смарт-баннер разговорного ИИ-пилота и профиль воркспейса
      if (payload && payload.projectDetection) {
        detectedProjectInfo = payload.projectDetection;
      }
      renderSmartPilotBanner(detectedProjectInfo);

      // Сводная карточка размышлений ИИ-пилота и авто-защиты
      const healthTitleEl = document.getElementById('autopilotHealthTitle');
      const liveTelemEl = document.getElementById('autopilotLiveTelemetry');
      if (healthTitleEl && liveTelemEl) {
        let activeCount = 0;
        for (let i = 0; i < guardrailModules.length; i++) {
          if (s[guardrailModules[i]] !== false) activeCount++;
        }
        if (activeCount === guardrailModules.length) {
          healthTitleEl.textContent = L(
            'Глубокое мышление без урезания + самостоятельная разведка файлов активны',
            'Unthrottled deep thinking + autonomous file scouting active'
          );
        } else {
          healthTitleEl.textContent = L(
            'Разведка ИИ-Пилота активна (' + activeCount + ' из ' + guardrailModules.length + ' ключевых контуров включено)',
            'AI Pilot scouting active (' + activeCount + ' of ' + guardrailModules.length + ' core contours enabled)'
          );
        }

        updateAutopilotLiveText(s, payload ? payload.circuitBreaker : null);
      }
      if (typeof syncDebugLoggerHeaderUi === 'function') {
        syncDebugLoggerHeaderUi(s, payload ? payload.debugLogStatus : null);
      }
      if (typeof scheduleSyncAllSlidingPills === 'function') {
        scheduleSyncAllSlidingPills();
      }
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

    const TELEMETRY_POLL_MS = 2800;
    let telemetryPollTimer = null;
    let telemetryPollInFlight = false;
    let telemetryLastSig = '';

    function buildTelemetrySignature(data) {
      if (!data || !data.telemetry) return '';
      const t = data.telemetry;
      const ac = t.activeChat || {};
      const sw = t.swarm || {};
      const cb = data.circuitBreaker || {};
      const comp = data.compaction || {};
      const prog = data.taskProgress || {};
      const hud = data.floatingHud || {};
      const gpu = data.gpu || {};
      const gpuTel = gpu.telemetry || {};
      const cpu = data.cpu || {};
      const cpuTel = cpu.telemetry || {};
      const ram = data.ramCache || {};
      const bay = data.bayesian || {};
      const sen = data.sentinel || {};
      const senSg = sen.shadowGuard || {};
      const senBb = sen.bugBot || {};
      const senSc = sen.symbolCards || {};
      const senSt = sen.shadowTests || {};
      return [
        t.steps || 0,
        t.inputTokens || 0,
        t.outputTokens || 0,
        t.totalSavedTokens || 0,
        t.ramSavedTokens || 0,
        t.cpuSavedTokens || 0,
        t.gpuSavedTokens || 0,
        t.cacheHitRate || 0,
        t.totalChats || 0,
        ac.steps || 0,
        ac.cacheSavedTokens || 0,
        ac.lastContextTokens || 0,
        t.subagents ? t.subagents.total : 0,
        sw.active ? 1 : 0,
        sw.activeWorkers || 0,
        sw.boardPosts || 0,
        cb.status || 'CLOSED',
        cb.repeatCount || 0,
        comp.epoch || 0,
        comp.fillPercent || 0,
        comp.lastPromptTokens || 0,
        comp.thresholdTokens || 0,
        gpuTel.savedTokensEstimate || 0,
        gpuTel.semanticSearches || 0,
        gpuTel.distillCalls || 0,
        (gpu.ollama && gpu.ollama.loadedVramMb) || 0,
        (gpu.hardware && gpu.hardware.usedMb) || 0,
        (gpu.hardware && gpu.hardware.tempC) || 0,
        (gpu.hardware && gpu.hardware.utilPct) || 0,
        (gpu.thermalGuard && gpu.thermalGuard.throttled) ? 1 : 0,
        (gpu.liveActivity && gpu.liveActivity.inFlightCount) || 0,
        (gpu.liveActivity && gpu.liveActivity.opSeq) || 0,
        (gpu.liveActivity && gpu.liveActivity.isWorking) ? 1 : 0,
        (gpu.liveActivity && gpu.liveActivity.isAfterglow) ? 1 : 0,
        (gpu.pullStatus && gpu.pullStatus.active) ? 1 : 0,
        (gpu.pullStatus && gpu.pullStatus.completedCount) || 0,
        (gpu.pullStatus && gpu.pullStatus.currentPercent) || 0,
        (gpu.pullStatus && gpu.pullStatus.error) || '',
        (gpu.pullStatus && gpu.pullStatus.dismissed) ? 1 : 0,
        (gpu.ollamaInstallStatus && gpu.ollamaInstallStatus.active) ? 1 : 0,
        (gpu.ollamaInstallStatus && gpu.ollamaInstallStatus.phase) || '',
        (gpu.ollamaInstallStatus && gpu.ollamaInstallStatus.percent) || 0,
        (gpu.ollamaInstallStatus && gpu.ollamaInstallStatus.error) || '',
        (gpu.ollamaInstallStatus && gpu.ollamaInstallStatus.dismissed) ? 1 : 0,
        cpuTel.rerankCalls || 0,
        cpuTel.workerBatches || 0,
        cpuTel.lastRerankMs || 0,
        (cpuTel.sbflLocalizations || 0) + (cpuTel.bitapHealedPatches || 0) + (cpuTel.pprBridgeQueries || 0),
        (cpu.liveActivity && cpu.liveActivity.opSeq) || 0,
        (cpu.liveActivity && cpu.liveActivity.inFlightCount) || 0,
        (cpu.liveActivity && cpu.liveActivity.isWorking) ? 1 : 0,
        (cpu.liveActivity && cpu.liveActivity.isAfterglow) ? 1 : 0,
        (cpu.liveActivity && cpu.liveActivity.currentOp) || '',
        (cpu.pool && cpu.pool.busyWorkers) || 0,
        ram.active ? 1 : 0,
        ram.cacheUsedMb || 0,
        ram.hits || 0,
        ram.slices || 0,
        ram.searches || 0,
        (ram.liveActivity && ram.liveActivity.opSeq) || 0,
        (ram.liveActivity && ram.liveActivity.activeOps) || 0,
        (ram.liveActivity && ram.liveActivity.isWorking) ? 1 : 0,
        (ram.liveActivity && ram.liveActivity.lastOp) || '',
        (data.hardwareCeilings && data.hardwareCeilings.maxVramMb) || 0,
        (data.hardwareCeilings && data.hardwareCeilings.maxRamBudgetMb) || 0,
        (data.hardwareCeilings && data.hardwareCeilings.maxCpuThreads) || 0,
        bay.totalRuns || 0,
        sen.enabled === false ? 0 : 1,
        getUiLanguage(),
        sen.state || 'idle',
        sen.currentTaskRu || '',
        sen.currentTaskEn || '',
        sen.preemptedCount || 0,
        sen.speculativeHits || 0,
        senSg.status || 'healthy',
        senSg.errorCount || 0,
        senSg.warnCount || 0,
        senSg.cloneCount || 0,
        Array.isArray(senSg.issues) ? senSg.issues.length : 0,
        Array.isArray(senSg.coChangeAlerts) ? senSg.coChangeAlerts.length : 0,
        senBb.findingsCount || (Array.isArray(senBb.findings) ? senBb.findings.length : 0),
        senSc.indexedFiles || 0,
        senSc.totalEligibleFiles || 0,
        senSc.coveragePct || 0,
        senSt.lastStatus || 'idle',
        prog.status || 'idle',
        prog.currentStep || 0,
        prog.totalSteps || 0,
        prog.percent || 0,
        prog.formattedText || '',
        Array.isArray(prog.activeChats)
          ? prog.activeChats.map(function (c) {
              const subs = Array.isArray(c.subagents)
                ? c.subagents.map(function (s) { return (s.id || s.name || '') + ':' + (s.status || '') + ':' + (s.step || ''); }).join(',')
                : '';
              const bgs = Array.isArray(c.backgroundTasks)
                ? c.backgroundTasks.map(function (b) { return (b.id || b.label || '') + ':' + (b.status || ''); }).join(',')
                : '';
              const stepsSig = Array.isArray(c.steps)
                ? c.steps.map(function (st) { return (st.status || '') + ':' + (st.label || st.title || ''); }).join(',')
                : '';
              const skillsSig = Array.isArray(c.activeSkills) ? c.activeSkills.join(',') : '';
              return (c.conversationId || '') + ':' + (c.status || '') + ':' + (c.percent || 0) + ':' + (c.formattedText || '') +
                '[' + subs + '|' + bgs + '|' + stepsSig + '|' + skillsSig + ']';
            }).join(';')
          : '',
        hud.running ? 1 : 0,
        Array.isArray(data.wiretapFaults) ? (data.wiretapFaults.length + ':' + ((data.wiretapFaults[0] && data.wiretapFaults[0].occurrences) || 0)) : '0',
        data.quotaPacer ? (
          (data.quotaPacer.status || 'calm') + ':' + (data.quotaPacer.utilizationPct || 0) + ':' +
          (data.quotaPacer.combo ? (
            (data.quotaPacer.combo.selected || '') + ':' +
            (Array.isArray(data.quotaPacer.combo.activeCooldowns) ? data.quotaPacer.combo.activeCooldowns.length : 0) + ':' +
            (Array.isArray(data.quotaPacer.combo.skippedOnCooldown) ? data.quotaPacer.combo.skippedOnCooldown.length : 0)
          ) : '')
        ) : 'calm',
        data.composerHandoff ? String(data.composerHandoff.seq || 0) : '0',
        Array.isArray(data.includedSections) ? data.includedSections.join(',') : 'all',
        data.activeWorkspace || '',
        data.autoWorkspace || '',
        data.projectDetection ? (data.projectDetection.label || '') : '',
        data.projectDetection ? (data.projectDetection.labelEn || '') : '',
        data.guardPulse ? (
          (data.guardPulse.bugs ? data.guardPulse.bugs.count : 0) + ':' +
          (data.guardPulse.shield ? (data.guardPulse.shield.count + ':' + data.guardPulse.shield.score) : '0') + ':' +
          (data.guardPulse.instincts ? (data.guardPulse.instincts.readyCount + '/' + data.guardPulse.instincts.total) : '0') + ':' +
          (data.guardPulse.risks ? data.guardPulse.risks.count : 0) + ':' +
          (data.guardPulse.env ? data.guardPulse.env.count : 0)
        ) : '',
        Array.isArray(data.knownWorkspaces) ? data.knownWorkspaces.map(function (w) { return (w.workspaceRoot || '') + ':' + (w.checkpointsCount || 0) + ':' + (w.status || ''); }).join(',') : '',
      ].join('|');
    }

    function renderSmartPilotBanner(info) {
      if (info && typeof info === 'object') {
        detectedProjectInfo = info;
      }
      if (typeof syncWorkspaceSwitcherBadge === 'function') {
        syncWorkspaceSwitcherBadge();
      }
    }

    let _knownUiBuildVersion = null;
    let _autoWorkspaceRefreshInFlight = false;

    function checkUiHotReload(data) {
      if (!data || !data.uiBuildVersion || data.uiBuildVersion === '0') return false;
      if (_knownUiBuildVersion === null) {
        _knownUiBuildVersion = data.uiBuildVersion;
        return false;
      }
      if (_knownUiBuildVersion !== data.uiBuildVersion) {
        _knownUiBuildVersion = data.uiBuildVersion;
        window.location.reload();
        return true;
      }
      return false;
    }

    function applyLiveTelemetry(data) {
      if (!data || !data.telemetry) return;
      if (checkUiHotReload(data)) return;
      if (data.pluginVersion) {
        syncFooterPluginVersion(data.pluginVersion);
      }
      const prevActiveWsKey = normalizeWsClientKey(_activeWorkspaceResolved);
      if (data.knownWorkspaces || data.activeWorkspace || data.autoWorkspace) {
        renderWorkspaceSwitcher(data);
      }
      if (data.projectDetection) {
        detectedProjectInfo = data.projectDetection;
        renderSmartPilotBanner(detectedProjectInfo);
      }
      const nextActiveWsKey = normalizeWsClientKey(data.activeWorkspace || '');
      if (
        _selectedWorkspaceMode === '__auto__' &&
        prevActiveWsKey &&
        nextActiveWsKey &&
        nextActiveWsKey !== prevActiveWsKey &&
        !_autoWorkspaceRefreshInFlight
      ) {
        _autoWorkspaceRefreshInFlight = true;
        const switchSeq = typeof bumpPanelWorkspaceEpoch === 'function' ? bumpPanelWorkspaceEpoch() : 0;
        if (typeof resetWorkspaceScopedClientState === 'function') {
          resetWorkspaceScopedClientState();
        } else {
          _activeTurnDiffPreview = null;
          _loadedPanelSections.clear();
          if (typeof _inFlightPanelSections !== 'undefined' && _inFlightPanelSections) _inFlightPanelSections.clear();
          telemetryLastSig = '';
          resetWorkspaceTelemetryCaches();
        }
        Promise.resolve(refreshAll({ silent: true })).then(function () {
          if (typeof getPanelWorkspaceEpoch === 'function' && switchSeq !== getPanelWorkspaceEpoch()) return;
          if (typeof loadSmartComposerContext === 'function') loadSmartComposerContext();
        }).finally(function () {
          _autoWorkspaceRefreshInFlight = false;
        });
        return;
      }
      if (data.composerHandoff && typeof applyExternalComposerHandoff === 'function') {
        applyExternalComposerHandoff(data.composerHandoff);
      }
      const sig = buildTelemetrySignature(data);
      if (sig && sig === telemetryLastSig) return;
      telemetryLastSig = sig;
      syncLoadedSectionsFromPayload(data);
      if (lastPayloadCache) {
        lastPayloadCache.telemetry = data.telemetry;
        if (data.roiTimeline !== undefined) lastPayloadCache.roiTimeline = data.roiTimeline;
        if (data.wiretapFaults !== undefined) lastPayloadCache.wiretapFaults = data.wiretapFaults;
        if (data.quotaPacer !== undefined) lastPayloadCache.quotaPacer = data.quotaPacer;
        if (data.circuitBreaker !== undefined) lastPayloadCache.circuitBreaker = data.circuitBreaker;
        if (data.compaction !== undefined) lastPayloadCache.compaction = data.compaction;
        if (data.ramCache !== undefined) lastPayloadCache.ramCache = data.ramCache;
        if (data.gpu !== undefined) lastPayloadCache.gpu = data.gpu;
        if (data.cpu !== undefined) lastPayloadCache.cpu = data.cpu;
        if (data.sentinel !== undefined) lastPayloadCache.sentinel = data.sentinel;
        if (data.guardPulse !== undefined) lastPayloadCache.guardPulse = data.guardPulse;
        if (data.hardwareCeilings) lastPayloadCache.hardwareCeilings = data.hardwareCeilings;
        if (data.bayesian !== undefined) lastPayloadCache.bayesian = data.bayesian;
        if (data.taskProgress) lastPayloadCache.taskProgress = data.taskProgress;
        if (data.floatingHud) lastPayloadCache.floatingHud = data.floatingHud;
      }
      if (data.wiretapFaults !== undefined || data.quotaPacer !== undefined) {
        renderWiretapAndQuota(data.wiretapFaults, data.quotaPacer);
      }
      if (data.hardwareCeilings) {
        currentHardwareCeilings = data.hardwareCeilings;
      }
      if (Array.isArray(data.includedSections) && data.includedSections.indexOf('hw') === -1) {
        _hwHasLiveActivity = Boolean(_gpuPullActiveUi);
      }
      _lastTelemetrySnapshot = data.telemetry;
      syncSwarmHeaderPills(data.telemetry, currentState);
      scheduleBlockRender('swarmBehaviorCard', function () {
        renderSwarmTelemetry(data.telemetry ? data.telemetry.swarm : null, currentState);
      });
      scheduleBlockRender('swarmTelemetryCard', function () {
        renderTelemetry(data.telemetry);
        if (data.roiTimeline || _lastRoiTimeline) {
          renderRoiTimeline(data.roiTimeline || _lastRoiTimeline, data.quotaPacer || _lastQuotaPacerSnap, false);
        }
      });
      if (data.circuitBreaker !== undefined) {
        scheduleBlockRender('expertCircuitBox', function () {
          renderCircuitBreaker(data.circuitBreaker);
        });
        updateAutopilotLiveText(currentState, data.circuitBreaker);
      }
      if (data.compaction !== undefined) {
        if (typeof syncGlobalCompactionIndicators === 'function') {
          syncGlobalCompactionIndicators(data.compaction);
        }
        scheduleBlockRender('memoryContextCard', function () {
          renderCompaction(data.compaction);
        });
      }
      if (data.gpu || data.ramCache || data.cpu) {
        scheduleHwBlockRender(
          data.gpu || (lastPayloadCache ? lastPayloadCache.gpu : null),
          data.ramCache || (lastPayloadCache ? lastPayloadCache.ramCache : null),
          currentState,
          data.cpu || (lastPayloadCache ? lastPayloadCache.cpu : null)
        );
      }
      if (data.sentinel !== undefined) {
        if (typeof syncSentinelNormalizedFindings === 'function') {
          syncSentinelNormalizedFindings(data.sentinel);
        }
        const isLiteViewNow = document.body && document.body.getAttribute('data-panel-view') === 'lite';
        scheduleBlockRender(isLiteViewNow ? 'liteQuickCard' : 'sentinelSectionCard', function () {
          renderSentinelStatus(data.sentinel, currentState);
        });
      }
      if (data.guardPulse !== undefined && typeof renderGuardDock === 'function') {
        renderGuardDock(data.guardPulse);
      }
      if (data.bayesian !== undefined) {
        scheduleBlockRender('intelligenceBayesianCard', function () {
          renderBayesian(data.bayesian, currentState);
        });
      }
      if (data.taskProgress || data.floatingHud) {
        renderTaskProgressAndHud(data.taskProgress, data.floatingHud, currentState);
      }
    }

    let _agHasLiveTasks = false;
    let _hwHasLiveActivity = false;

    function scheduleTelemetryPoll() {
      if (telemetryPollTimer) {
        clearTimeout(telemetryPollTimer);
        telemetryPollTimer = null;
      }
      if (document.visibilityState === 'hidden') return;
      const pollDelay = (_agHasLiveTasks || _hwHasLiveActivity) ? 750 : TELEMETRY_POLL_MS;
      telemetryPollTimer = setTimeout(pollTelemetryTick, pollDelay);
    }

    async function pollTelemetryTick() {
      if (telemetryPollInFlight || document.visibilityState === 'hidden') return;
      telemetryPollInFlight = true;
      const wsEpoch = typeof getWsEpochSafe === 'function' ? getWsEpochSafe() : 0;
      const pollSeq = (typeof _telemetryPollSeq === 'number' ? _telemetryPollSeq : 0) + 1;
      if (typeof _telemetryPollSeq === 'number') _telemetryPollSeq = pollSeq;
      const abortCtrl = typeof AbortController === 'function' ? new AbortController() : null;
      _telemetryPollAbortCtrl = abortCtrl;
      try {
        if (typeof refreshSidecarOpenWorkspacesFast === 'function') {
          await refreshSidecarOpenWorkspacesFast(false);
        }
        if (wsEpoch !== (typeof getWsEpochSafe === 'function' ? getWsEpochSafe() : 0) || pollSeq !== _telemetryPollSeq) return;
        const activeSections = computeActiveTelemetrySections();
        const fetchOpts = abortCtrl ? { method: 'GET', signal: abortCtrl.signal } : { method: 'GET' };
        const res = await panelFetch('/api/telemetry?sections=' + encodeURIComponent(activeSections.join(',')), fetchOpts);
        if (wsEpoch !== (typeof getWsEpochSafe === 'function' ? getWsEpochSafe() : 0) || (typeof _telemetryPollSeq === 'number' && pollSeq !== _telemetryPollSeq)) return;
        if (res && res.ok) {
          const data = await res.json();
          if (wsEpoch !== (typeof getWsEpochSafe === 'function' ? getWsEpochSafe() : 0) || (typeof _telemetryPollSeq === 'number' && pollSeq !== _telemetryPollSeq)) return;
          if (data && data.telemetry) {
            applyLiveTelemetry(data);
          }
        }
      } catch (e) {
        // Silent retry on next tick to keep panel responsive if sidecar restarts
      } finally {
        if (pollSeq === _telemetryPollSeq) {
          telemetryPollInFlight = false;
        }
        if (_telemetryPollAbortCtrl === abortCtrl) {
          _telemetryPollAbortCtrl = null;
        }
        scheduleTelemetryPoll();
      }
    }

    let flashStatusTimer = null;
    let pgStatusToastTimer = null;
    let panelStatusToastTimer = null;
    let _lastComposerHandoffSeq = 0;

    function insertIntoLocalSmartComposer(opts) {
      const safe = opts && typeof opts === 'object' ? opts : {};
      const tokens = Array.isArray(safe.tokens) ? safe.tokens.filter(Boolean) : [];
      const draftQ = String(safe.prompt || '').trim();
      const rawText = String(safe.text || '').trim();
      if (document.body && document.body.getAttribute('data-panel-view') === 'full' && typeof setPanelFullTab === 'function') {
        const curTab = document.body.getAttribute('data-full-tab') || 'cockpit';
        if (curTab !== 'cockpit') {
          setPanelFullTab('cockpit', { silent: true, skipAutoExpand: true });
        }
      }
      const compCard = document.getElementById('smartComposerCard');
      if (compCard && compCard.classList.contains('is-collapsed')) {
        compCard.classList.remove('is-collapsed');
      }
      const compInput = document.getElementById('smartComposerInput');
      if (!compInput) return false;
      let cur = compInput.value || '';
      if (tokens.length > 0 || draftQ) {
        for (let i = 0; i < tokens.length; i++) {
          const tok = tokens[i];
          if (cur.indexOf(tok) === -1) {
            const sep = cur && !/\s$/.test(cur) ? (draftQ ? '\n' : ' ') : '';
            cur = cur + sep + tok;
          }
        }
        if (draftQ && cur.indexOf(draftQ) === -1) {
          const sep = cur && !/\s$/.test(cur) ? ' ' : '';
          cur = cur + sep + draftQ;
        }
        compInput.value = (draftQ || !cur || /\s$/.test(cur)) ? cur : (cur + ' ');
      } else if (rawText) {
        const sep = cur && !/\s$/.test(cur) ? '\n' : '';
        compInput.value = cur.indexOf(rawText) !== -1 ? cur : (cur + sep + rawText);
      }
      if (typeof _smartLastDraft !== 'undefined') {
        _smartLastDraft = compInput.value;
      }
      if (typeof renderSmartComposerMirror === 'function') {
        renderSmartComposerMirror();
      }
      if (compCard && typeof compCard.scrollIntoView === 'function') {
        try { compCard.scrollIntoView({ behavior: 'smooth', block: 'nearest' }); } catch {}
      }
      try { compInput.focus(); } catch {}
      return true;
    }

    function applyExternalComposerHandoff(handoff) {
      if (!handoff || typeof handoff !== 'object') return false;
      if (typeof pgIsStandaloneView === 'function' && pgIsStandaloneView()) return false;
      const seq = Number(handoff.seq || 0);
      if (!seq || seq <= _lastComposerHandoffSeq) return false;
      _lastComposerHandoffSeq = seq;
      const ok = insertIntoLocalSmartComposer(handoff);
      if (ok) {
        flashStatus(L('Вопрос из Карты проекта добавлен в Композер ✓', 'Project Map question added to Composer ✓'));
      }
      return ok;
    }

    function inferFlashStatusTone(text, explicitTone) {
      if (explicitTone === 'running' || explicitTone === 'ok' || explicitTone === 'warn' || explicitTone === 'err' || explicitTone === 'info') {
        return explicitTone;
      }
      const msg = String(text || '');
      if (/(?:ошибк|не удалось|сбой|failed|error|✕|❌|blocked)/i.test(msg)) return 'err';
      if (/(?:✓|✔|готово|выполнено|сохранен|применен|прогрет|запущен|очищен|сброшен|добавлен|completed|applied|saved|warmed|started|cleared|reset)/i.test(msg)) return 'ok';
      if (/(?:предупрежд|не найден|отключ|warning|offline|unavailable|skipped)/i.test(msg)) return 'warn';
      if (/(?:\.\.\.|…)/.test(msg)) return 'running';
      return 'info';
    }

    function hidePanelStatusToast() {
      const panelToast = document.getElementById('panelStatusToast');
      if (panelToast) panelToast.hidden = true;
      if (panelStatusToastTimer) {
        clearTimeout(panelStatusToastTimer);
        panelStatusToastTimer = null;
      }
    }

    function flashStatus(text, opts) {
      const msg = String(text == null ? '' : text);
      const safeOpts = opts && typeof opts === 'object' ? opts : {};
      const pill = document.getElementById('statusPill');
      if (pill) {
        pill.textContent = msg;
        if (flashStatusTimer) clearTimeout(flashStatusTimer);
        flashStatusTimer = setTimeout(() => {
          flashStatusTimer = null;
          pill.textContent = L('Готово · Синхронизировано', 'Ready · Synced');
        }, 2500);
      }
      const pgToast = document.getElementById('pgStatusToast');
      const pgModal = document.getElementById('projectGraphModal');
      const isPgVisible = Boolean(
        (document.body && document.body.classList && document.body.classList.contains('pg-standalone')) ||
        (typeof pgState !== 'undefined' && pgState && pgState.open) ||
        (pgModal && pgModal.classList && (pgModal.classList.contains('visible') || pgModal.classList.contains('open')))
      );
      if (pgToast && isPgVisible) {
        pgToast.textContent = msg;
        pgToast.hidden = false;
        if (pgStatusToastTimer) clearTimeout(pgStatusToastTimer);
        pgStatusToastTimer = setTimeout(() => {
          pgStatusToastTimer = null;
          pgToast.hidden = true;
        }, 3200);
        return;
      }
      const panelToast = document.getElementById('panelStatusToast');
      const panelToastText = document.getElementById('panelStatusToastText');
      const updateToast = document.getElementById('pluginUpdateToast');
      const isUpdateToastVisible = Boolean(
        updateToast &&
        updateToast.style &&
        updateToast.style.display &&
        updateToast.style.display !== 'none'
      );
      if (isUpdateToastVisible) {
        hidePanelStatusToast();
        return;
      }
      if (panelToast && msg.trim()) {
        const tone = inferFlashStatusTone(msg, safeOpts.tone);
        if (panelToastText) panelToastText.textContent = msg;
        else panelToast.textContent = msg;
        if (panelToast.classList) {
          panelToast.classList.remove('is-running', 'is-ok', 'is-warn', 'is-err', 'is-info');
          panelToast.classList.add('is-' + tone);
        }
        panelToast.hidden = false;
        if (panelStatusToastTimer) clearTimeout(panelStatusToastTimer);
        const ttl = Number(safeOpts.durationMs) > 0
          ? Number(safeOpts.durationMs)
          : (tone === 'err' || tone === 'warn' ? 5000 : (tone === 'running' ? 15000 : 3400));
        panelStatusToastTimer = setTimeout(() => {
          panelStatusToastTimer = null;
          panelToast.hidden = true;
        }, ttl);
      }
    }

    let _pendingUpdatePatch = null;
    let _updateFlushInFlight = false;
    let _updateBatchWaiters = [];
    let _batchRollbackSnap = null;

    function cloneRollbackSnap(st) {
      const s = (st && typeof st === 'object') ? st : {};
      return Object.assign({}, s, {
        skillModes: Object.assign({}, s.skillModes || {}),
        panelCollapsedCards: Object.assign({}, s.panelCollapsedCards || {}),
        panelOpenSpoilers: Object.assign({}, s.panelOpenSpoilers || {}),
      });
    }

    function mergeStatePatches(target, src) {
      const out = Object.assign({}, target || {});
      if (!src || typeof src !== 'object') return out;
      for (const k of Object.keys(src)) {
        if (k === 'skillModes' && src.skillModes && typeof src.skillModes === 'object') {
          if (src.replaceSkillModes) {
            out.skillModes = Object.assign({}, src.skillModes);
          } else {
            out.skillModes = Object.assign({}, out.skillModes || {}, src.skillModes);
          }
        } else if ((k === 'panelCollapsedCards' || k === 'panelOpenSpoilers') && src[k] && typeof src[k] === 'object' && !Array.isArray(src[k])) {
          // Complete DOM boolean maps: clone latest snapshot so omitting a key expands/closes cleanly without resurrecting stale entries.
          out[k] = Object.assign({}, src[k]);
        } else {
          out[k] = src[k];
        }
      }
      if (src.replaceSkillModes) {
        out.replaceSkillModes = true;
      }
      return out;
    }

    async function flushPendingStateUpdates() {
      if (_updateFlushInFlight) return;
      _updateFlushInFlight = true;
      invalidateInFlightTelemetryPoll();
      let priorBatchFailedErr = '';
      try {
        while (_pendingUpdatePatch) {
          const patchToSend = _pendingUpdatePatch;
          const waiters = _updateBatchWaiters;
          _pendingUpdatePatch = null;
          _updateBatchWaiters = [];
          const rollbackSnap = _batchRollbackSnap || cloneRollbackSnap(currentState);
          let ok = false;
          const useFastUpdate = Boolean(
            patchToSend &&
            !patchToSend.rootDir &&
            !patchToSend.workspaceScope &&
            !patchToSend.skillModes &&
            !patchToSend.replaceSkillModes
          );
          try {
            const res = await panelFetch('/api/update', {
              method: 'POST',
              headers: useFastUpdate ? { 'x-panel-fast-update': '1' } : undefined,
              body: JSON.stringify(patchToSend),
            });
            if (!res || !res.ok) {
              throw new Error('HTTP ' + (res ? res.status : 'err'));
            }
            const updated = await res.json();
            if (!updated || updated.ok === false || !updated.state) {
              throw new Error((updated && updated.error) ? updated.error : L('Ответ сервера без state', 'Server response missing state'));
            }
            if (patchToSend && patchToSend.panelFullTab && updated.state && updated.state.panelFullTab !== patchToSend.panelFullTab) {
              updated.state.panelFullTab = normalizePanelFullTab(patchToSend.panelFullTab);
            }
            // Refresh rollback baseline to confirmed server state for any trailing queued batch.
            _batchRollbackSnap = cloneRollbackSnap(updated.state);
            const sentKeys = patchToSend && typeof patchToSend === 'object' ? Object.keys(patchToSend) : [];
            const isLayoutOnlySent = isUiLayoutOnlyPatch(patchToSend);
            const isFullUpdatePayload = Boolean(
              updated.fast !== true &&
              (updated.telemetry || updated.gpu || updated.skills || updated.includedSections)
            );
            const isWorkspaceSwitchPatch = Boolean(patchToSend && (patchToSend.rootDir || patchToSend.workspaceScope));
            const baseCache = updated.fast === true && lastPayloadCache
              ? Object.assign({}, lastPayloadCache, updated)
              : (isFullUpdatePayload && lastPayloadCache && !isWorkspaceSwitchPatch
                ? Object.assign({}, lastPayloadCache, updated)
                : Object.assign({}, updated));
            delete baseCache._uiLayoutOnly;
            if ((updated.fast === true && lastPayloadCache) || isFullUpdatePayload) {
              lastPayloadCache = baseCache;
            }
            const payloadForRender = (updated.fast === true && isLayoutOnlySent)
              ? Object.assign({}, baseCache, { _uiLayoutOnly: true })
              : baseCache;
            if (!_pendingUpdatePatch) {
              renderPayload(payloadForRender);
              if (priorBatchFailedErr) {
                flashStatus(L('Часть изменений не сохранилась: ', 'Earlier change failed to save: ') + priorBatchFailedErr);
              } else if (!(sentKeys.length === 1 && sentKeys[0] === 'panelFullTab')) {
                flashStatus(L('Сохранено в router-state.json ✓', 'Saved to router-state.json ✓'));
              }
            } else if (updated.state) {
              currentState = mergeStatePatches(updated.state, _pendingUpdatePatch);
            }
            ok = true;
          } catch (err) {
            console.error(err);
            const errMsg = (err && err.message) ? err.message : L('сбой', 'failed');
            if (!_pendingUpdatePatch) {
              renderPayload(Object.assign({}, lastPayloadCache || {}, { state: rollbackSnap }));
              flashStatus(L('Ошибка записи: ', 'Save error: ') + errMsg);
            } else {
              priorBatchFailedErr = errMsg;
              flashStatus(L('Ошибка записи: ', 'Save error: ') + errMsg);
            }
            ok = false;
          }
          for (let i = 0; i < waiters.length; i++) {
            try { waiters[i](ok); } catch {}
          }
        }
      } finally {
        _batchRollbackSnap = null;
        _updateFlushInFlight = false;
      }
    }

    function isUiLayoutOnlyPatch(patch) {
      if (!patch || typeof patch !== 'object') return false;
      const keys = Object.keys(patch);
      return keys.length > 0 && keys.every(function (k) {
        return k === 'panelCollapsedCards' || k === 'panelOpenSpoilers' || k === 'panelBlockOrder' || k === 'panelFullTab';
      });
    }

    function updateState(patch, opts) {
      const skipOptimistic = Boolean(opts && opts.skipOptimistic);
      if (!_batchRollbackSnap) {
        _batchRollbackSnap = cloneRollbackSnap(currentState);
      }
      const optimistic = mergeStatePatches(currentState, patch);
      if (patch && patch.skillModes) {
        const mergedModes = patch.replaceSkillModes ? {} : Object.assign({}, currentState.skillModes || {});
        for (const k of Object.keys(patch.skillModes)) {
          if (patch.skillModes[k] === 'auto') delete mergedModes[k];
          else mergedModes[k] = patch.skillModes[k];
        }
        optimistic.skillModes = mergedModes;
      }
      if (!skipOptimistic) {
        const optPayload = Object.assign({}, lastPayloadCache || {}, { state: optimistic });
        delete optPayload._uiLayoutOnly;
        if (isUiLayoutOnlyPatch(patch)) {
          optPayload._uiLayoutOnly = true;
        }
        renderPayload(optPayload);
      }
      _pendingUpdatePatch = mergeStatePatches(_pendingUpdatePatch, patch);
      return new Promise((resolve) => {
        _updateBatchWaiters.push(resolve);
        void flushPendingStateUpdates();
      });
    }

    let _agentModeLastAdvisor = null;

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

    const PANEL_VIEW_STORAGE_KEY = 'ag_panel_view_mode_v1';
    const LITE_HW_MASK_STORAGE_KEY = 'ag_lite_hw_mask_v1';
    let _liteLastHwMask = null;

    function applyPanelViewModeDom(mode, syncStorage) {
      const valid = 'full';
      if (document.body) {
        document.body.setAttribute('data-panel-view', valid);
      }
      if (syncStorage) {
        try {
          localStorage.setItem(PANEL_VIEW_STORAGE_KEY, valid);
        } catch {}
      }
      if (typeof syncSmartComposerSizeAndScroll === 'function') {
        syncSmartComposerSizeAndScroll();
      }
      return valid;
    }

    function setPanelViewMode() {
      const valid = applyPanelViewModeDom('full', true);
      void updateState({ panelViewMode: valid });
      flushVisibleBlockRenders({ ignoreObserver: true });
      for (let i = 0; i < DEFAULT_PANEL_BLOCK_ORDER.length; i++) {
        maybeLoadMissingSectionsForBlock(DEFAULT_PANEL_BLOCK_ORDER[i], { ignoreObserver: true });
      }
      void pollTelemetryTick();
      if (typeof renderGuardDock === 'function') {
        renderGuardDock(lastPayloadCache ? lastPayloadCache.guardPulse : null);
      }
    }

    const PANEL_FULL_TAB_STORAGE_KEY = 'tunnel.panelFullTab';
    let _panelFullTabUserSelected = false;
    let _panelFullTabActiveLocal = null;
    const VALID_PANEL_FULL_TABS = new Set(['tasks', 'cockpit', 'behavior', 'economy', 'hardware', 'bugs', 'memory', 'settings']);
    const LEGACY_PANEL_FULL_TAB_MAP = {
      core: 'settings',
      all: 'cockpit',
    };
    const FULL_TAB_OWNED_BLOCKS = {
      tasks: ['tasksProgressCard'],
      cockpit: ['smartComposerCard'],
      behavior: ['agentModeCard', 'skillProfilesFieldset', 'swarmBehaviorCard'],
      economy: ['swarmTelemetryCard'],
      hardware: ['gpuRamCard', 'expertRamGpuFieldset'],
      bugs: ['sentinelSectionCard', 'checkpointsCard', 'intelligenceBayesianCard', 'expertCircuitBox', 'expertPitfallsBox'],
      memory: ['memoryContextCard', 'expertKnowledgeBox'],
      settings: ['skillsSectionCard', 'expertGuardrailsCard', 'panelAppearanceCard', 'expertProfileCard'],
    };

    let _behaviorTopViewActive = 'mode';
    let _bugsTopViewActive = 'sentinel';
    let _bugsSubTabActive = 'snaps';
    let _memoryTopViewActive = 'context';
    let _memorySubTabActive = 'recipes';
    let _settingsTopViewActive = 'profile';

    function setBehaviorTopView(view) {
      const valid = (view === 'swarm' || view === 'design') ? view : 'mode';
      _behaviorTopViewActive = valid;
      if (document.body) {
        document.body.setAttribute('data-behavior-view', valid);
      }
      document.querySelectorAll('#behaviorTopViewBar [data-behavior-view-tab]').forEach(function (btn) {
        const on = btn.getAttribute('data-behavior-view-tab') === valid;
        btn.classList.toggle('active', on);
        btn.setAttribute('aria-selected', on ? 'true' : 'false');
      });
      if (typeof refreshBlockVisibilityObserver === 'function') refreshBlockVisibilityObserver();
      if (typeof flushVisibleBlockRenders === 'function') flushVisibleBlockRenders({ ignoreObserver: true });
      if (valid === 'swarm' && typeof maybeLoadMissingSectionsForBlock === 'function') {
        maybeLoadMissingSectionsForBlock('swarmBehaviorCard', { ignoreObserver: true });
      }
      if (typeof scheduleSyncAllSlidingPills === 'function') scheduleSyncAllSlidingPills();
      if (typeof scheduleCategoryScrollFadeSync === 'function') scheduleCategoryScrollFadeSync();
    }

    function setMemoryTopView(view) {
      const valid = view === 'knowledge' ? 'knowledge' : 'context';
      _memoryTopViewActive = valid;
      if (document.body) {
        document.body.setAttribute('data-memory-view', valid);
      }
      document.querySelectorAll('#memoryTopViewBar [data-memory-view-tab]').forEach(function (btn) {
        const on = btn.getAttribute('data-memory-view-tab') === valid;
        btn.classList.toggle('active', on);
        btn.setAttribute('aria-selected', on ? 'true' : 'false');
      });
      if (typeof refreshBlockVisibilityObserver === 'function') refreshBlockVisibilityObserver();
      if (typeof flushVisibleBlockRenders === 'function') flushVisibleBlockRenders({ ignoreObserver: true });
      if (valid === 'knowledge') {
        if (typeof maybeLoadMissingSectionsForBlock === 'function') {
          maybeLoadMissingSectionsForBlock('expertKnowledgeBox', { ignoreObserver: true });
        }
        if (_memorySubTabActive === 'instincts' && typeof loadProjectInstincts === 'function') {
          void loadProjectInstincts({ silent: true });
        }
      } else if (typeof maybeLoadMissingSectionsForBlock === 'function') {
        maybeLoadMissingSectionsForBlock('memoryContextCard', { ignoreObserver: true });
      }
      if (typeof scheduleSyncAllSlidingPills === 'function') scheduleSyncAllSlidingPills();
      if (typeof scheduleCategoryScrollFadeSync === 'function') scheduleCategoryScrollFadeSync();
    }

    function setSettingsTopView(view) {
      const valid = (view === 'appearance' || view === 'safety' || view === 'skills') ? view : 'profile';
      _settingsTopViewActive = valid;
      if (document.body) {
        document.body.setAttribute('data-settings-view', valid);
      }
      document.querySelectorAll('#settingsTopViewBar [data-settings-view-tab]').forEach(function (btn) {
        const on = btn.getAttribute('data-settings-view-tab') === valid;
        btn.classList.toggle('active', on);
        btn.setAttribute('aria-selected', on ? 'true' : 'false');
      });
      if (typeof refreshBlockVisibilityObserver === 'function') refreshBlockVisibilityObserver();
      if (typeof flushVisibleBlockRenders === 'function') flushVisibleBlockRenders({ ignoreObserver: true });
      if (valid === 'safety' && typeof maybeLoadMissingSectionsForBlock === 'function') {
        maybeLoadMissingSectionsForBlock('expertGuardrailsCard', { ignoreObserver: true });
      } else if (valid === 'skills' && typeof maybeLoadMissingSectionsForBlock === 'function') {
        maybeLoadMissingSectionsForBlock('skillsSectionCard', { ignoreObserver: true });
      }
      if (typeof scheduleSyncAllSlidingPills === 'function') scheduleSyncAllSlidingPills();
      if (typeof scheduleCategoryScrollFadeSync === 'function') scheduleCategoryScrollFadeSync();
    }

    function setBugsTopView(view) {
      const valid = view === 'barriers' ? 'barriers' : 'sentinel';
      _bugsTopViewActive = valid;
      if (document.body) {
        document.body.setAttribute('data-bugs-view', valid);
      }
      document.querySelectorAll('#bugsTopViewBar [data-bugs-view-tab]').forEach(function (btn) {
        const on = btn.getAttribute('data-bugs-view-tab') === valid;
        btn.classList.toggle('active', on);
        btn.setAttribute('aria-selected', on ? 'true' : 'false');
      });
      if (typeof refreshBlockVisibilityObserver === 'function') refreshBlockVisibilityObserver();
      if (typeof flushVisibleBlockRenders === 'function') flushVisibleBlockRenders({ ignoreObserver: true });
      if (valid === 'barriers') {
        if (typeof maybeLoadMissingSectionsForBlock === 'function') {
          maybeLoadMissingSectionsForBlock('intelligenceBayesianCard', { ignoreObserver: true });
          maybeLoadMissingSectionsForBlock('checkpointsCard', { ignoreObserver: true });
        }
      }
      if (typeof scheduleSyncAllSlidingPills === 'function') scheduleSyncAllSlidingPills();
      if (typeof scheduleCategoryScrollFadeSync === 'function') scheduleCategoryScrollFadeSync();
    }

    function setBugsSubTab(sub) {
      const valid = (sub === 'fragile' || sub === 'pitfalls') ? sub : 'snaps';
      _bugsSubTabActive = valid;
      if (_bugsTopViewActive !== 'barriers') {
        setBugsTopView('barriers');
      }
      if (document.body) {
        document.body.setAttribute('data-bugs-subtab', valid);
      }
      document.querySelectorAll('#bugsSubTabsBar [data-bugs-tab]').forEach(function (btn) {
        const on = btn.getAttribute('data-bugs-tab') === valid;
        btn.classList.toggle('active', on);
        btn.setAttribute('aria-selected', on ? 'true' : 'false');
      });
      if (typeof refreshBlockVisibilityObserver === 'function') refreshBlockVisibilityObserver();
      if (typeof flushVisibleBlockRenders === 'function') flushVisibleBlockRenders({ ignoreObserver: true });
      if (valid === 'pitfalls') {
        if (typeof maybeLoadMissingSectionsForBlock === 'function') maybeLoadMissingSectionsForBlock('expertPitfallsBox', { ignoreObserver: true });
        renderPitfalls();
      } else if (valid === 'fragile') {
        if (typeof maybeLoadMissingSectionsForBlock === 'function') maybeLoadMissingSectionsForBlock('intelligenceBayesianCard', { ignoreObserver: true });
      } else {
        if (typeof maybeLoadMissingSectionsForBlock === 'function') maybeLoadMissingSectionsForBlock('checkpointsCard', { ignoreObserver: true });
      }
      if (typeof scheduleSyncAllSlidingPills === 'function') scheduleSyncAllSlidingPills();
      if (typeof scheduleCategoryScrollFadeSync === 'function') scheduleCategoryScrollFadeSync();
    }

    function setMemorySubTab(sub) {
      const valid = (sub === 'instincts' || sub === 'peers') ? sub : 'recipes';
      _memorySubTabActive = valid;
      if (_memoryTopViewActive !== 'knowledge') {
        setMemoryTopView('knowledge');
      }
      if (document.body) {
        document.body.setAttribute('data-memory-subtab', valid);
      }
      document.querySelectorAll('#memorySubTabsBar [data-memory-tab]').forEach(function (btn) {
        const on = btn.getAttribute('data-memory-tab') === valid;
        btn.classList.toggle('active', on);
        btn.setAttribute('aria-selected', on ? 'true' : 'false');
      });
      if (valid === 'instincts' && typeof loadProjectInstincts === 'function') {
        void loadProjectInstincts({ silent: true });
      }
      if (typeof scheduleSyncAllSlidingPills === 'function') scheduleSyncAllSlidingPills();
      if (typeof scheduleCategoryScrollFadeSync === 'function') scheduleCategoryScrollFadeSync();
    }

    function normalizePanelFullTab(rawTab) {
      const s = typeof rawTab === 'string' ? rawTab.trim().toLowerCase() : '';
      const mapped = LEGACY_PANEL_FULL_TAB_MAP[s] || s;
      return VALID_PANEL_FULL_TABS.has(mapped) ? mapped : 'cockpit';
    }

    function getFullTabForElementId(elId) {
      const id = String(elId || '').trim();
      if (!id) return 'cockpit';
      const el = document.getElementById(id);
      if (el && typeof el.closest === 'function') {
        const host = el.closest('[data-tab-panel]');
        const attrTab = host && typeof host.getAttribute === 'function' ? host.getAttribute('data-tab-panel') : '';
        if (attrTab && VALID_PANEL_FULL_TABS.has(attrTab)) return attrTab;
      }
      const tabKeys = Object.keys(FULL_TAB_OWNED_BLOCKS);
      for (let i = 0; i < tabKeys.length; i++) {
        if (FULL_TAB_OWNED_BLOCKS[tabKeys[i]].indexOf(id) !== -1) {
          return tabKeys[i];
        }
      }
      let cur = el ? el.parentElement : null;
      while (cur) {
        if (cur.id) {
          for (let i = 0; i < tabKeys.length; i++) {
            if (FULL_TAB_OWNED_BLOCKS[tabKeys[i]].indexOf(cur.id) !== -1) {
              return tabKeys[i];
            }
          }
        }
        cur = cur.parentElement;
      }
      return 'cockpit';
    }

    function applyPanelFullTabDom(tab, syncStorage) {
      let raw = tab;
      if (!raw) {
        try {
          raw = localStorage.getItem(PANEL_FULL_TAB_STORAGE_KEY) || '';
        } catch {}
      }
      const valid = normalizePanelFullTab(raw);
      _panelFullTabActiveLocal = valid;
      if (document.body) {
        document.body.setAttribute('data-full-tab', valid);
        if (!document.body.getAttribute('data-behavior-view')) {
          document.body.setAttribute('data-behavior-view', _behaviorTopViewActive);
        }
        if (!document.body.getAttribute('data-bugs-view')) {
          document.body.setAttribute('data-bugs-view', _bugsTopViewActive);
        }
        if (!document.body.getAttribute('data-bugs-subtab')) {
          document.body.setAttribute('data-bugs-subtab', _bugsSubTabActive);
        }
        if (!document.body.getAttribute('data-memory-view')) {
          document.body.setAttribute('data-memory-view', _memoryTopViewActive);
        }
        if (!document.body.getAttribute('data-memory-subtab')) {
          document.body.setAttribute('data-memory-subtab', _memorySubTabActive);
        }
        if (!document.body.getAttribute('data-settings-view')) {
          document.body.setAttribute('data-settings-view', _settingsTopViewActive);
        }
      }
      document.querySelectorAll('#fullTabsBar [data-full-tab]').forEach(function (btn) {
        const active = btn.getAttribute('data-full-tab') === valid;
        btn.classList.toggle('is-active', active);
        btn.setAttribute('aria-selected', active ? 'true' : 'false');
      });
      if (syncStorage) {
        try {
          localStorage.setItem(PANEL_FULL_TAB_STORAGE_KEY, valid);
        } catch {}
      }
      if (valid === 'cockpit' && typeof syncSmartComposerSizeAndScroll === 'function') {
        syncSmartComposerSizeAndScroll();
      }
      if (typeof scheduleSyncAllSlidingPills === 'function') {
        scheduleSyncAllSlidingPills();
      }
      if (typeof scheduleCategoryScrollFadeSync === 'function') {
        scheduleCategoryScrollFadeSync();
      }
      if (typeof ensureHwB4Loop === 'function') {
        ensureHwB4Loop();
      }
      if (typeof syncFullLeftRailStickyOffset === 'function') {
        syncFullLeftRailStickyOffset();
      }
      return valid;
    }

    function setPanelFullTab(tab, opts) {
      _panelFullTabUserSelected = true;
      const valid = applyPanelFullTabDom(tab, true);
      _panelFullTabActiveLocal = valid;
      if (!opts || !opts.preserveScroll) {
        const wbScroller = document.querySelector('.full-workspace-shell > .window-body');
        if (wbScroller) wbScroller.scrollTop = 0;
      }
      void updateState({ panelFullTab: valid });
      if (typeof refreshBlockVisibilityObserver === 'function') refreshBlockVisibilityObserver();
      if (typeof flushVisibleBlockRenders === 'function') flushVisibleBlockRenders({ ignoreObserver: true });
      if (typeof maybeLoadMissingSectionsForBlock === 'function') {
        const owned = FULL_TAB_OWNED_BLOCKS[valid] || [];
        for (let i = 0; i < owned.length; i++) {
          maybeLoadMissingSectionsForBlock(owned[i], { ignoreObserver: true });
        }
      }
      if (valid === 'memory' && typeof loadProjectInstincts === 'function') {
        void loadProjectInstincts({ silent: true });
      }
      if (valid === 'bugs' && typeof refreshGatesStatus === 'function') {
        void refreshGatesStatus({ silent: true });
      }
      if (valid !== 'cockpit' && typeof pollTelemetryTick === 'function') {
        void pollTelemetryTick();
      }
      if (!opts || !opts.silent) {
        const tabLabels = {
          tasks: L('Раздел: Задачи ✓', 'Tab: Tasks ✓'),
          cockpit: L('Раздел: Умный чат ✓', 'Tab: Smart Chat ✓'),
          behavior: L('Раздел: Поведение ✓', 'Tab: Behavior ✓'),
          economy: L('Раздел: Статистика ✓', 'Tab: Stats ✓'),
          hardware: L('Раздел: ПК ✓', 'Tab: PC ✓'),
          bugs: L('Раздел: Баги ✓', 'Tab: Bugs ✓'),
          memory: L('Раздел: Память ✓', 'Tab: Memory ✓'),
          settings: L('Раздел: Настройки ✓', 'Tab: Settings ✓'),
        };
        flashStatus(tabLabels[valid] || tabLabels.cockpit);
      }
    }

    const PANEL_UI_SCALE_STORAGE_KEY = 'tunnel.panelUiScale';
    const PANEL_UI_SCALE_CYCLE = ['auto', '100', '115', '130', '90'];
    let _activePanelUiScaleMode = 'auto';

    function normalizePanelUiScale(rawScale) {
      const s = (typeof rawScale === 'string' || typeof rawScale === 'number')
        ? String(rawScale).trim().toLowerCase()
        : '';
      return (s === '90' || s === '100' || s === '115' || s === '130' || s === 'auto') ? s : 'auto';
    }

    function computeAutoUiScale(metricsOverride) {
      const m = (metricsOverride && typeof metricsOverride === 'object') ? metricsOverride : null;
      const winObj = typeof window !== 'undefined' ? window : null;
      const dpr = Math.max(1, Number(m ? m.devicePixelRatio : (winObj && winObj.devicePixelRatio)) || 1);
      const rawScreenW = Number(m ? m.screenWidth : (winObj && winObj.screen && winObj.screen.width)) || 0;
      const rawScreenH = Number(m ? m.screenHeight : (winObj && winObj.screen && winObj.screen.height)) || 0;
      const vpW = Number(m ? m.innerWidth : (winObj && winObj.innerWidth)) || 0;
      const vpH = Number(m ? m.innerHeight : (winObj && winObj.innerHeight)) || 0;
      const screenW = Math.max(rawScreenW, vpW);
      const screenH = Math.max(rawScreenH, vpH);
      if (screenW <= 0) return 1;

      const physW = Math.round(screenW * dpr);
      const physH = Math.round(screenH * dpr);
      let scale = 1;

      if (physW >= 3400 || physH >= 1900) {
        if (dpr <= 1.1) scale = 1.25;
        else if (dpr <= 1.6) scale = 1.14;
        else scale = 1.04;
      } else if (physW >= 2400 || physH >= 1350) {
        if (dpr <= 1.1) scale = 1.12;
        else if (dpr <= 1.35) scale = 1.06;
        else scale = 1.0;
      }

      if (vpW > 0 && vpW < 360) {
        scale = Math.min(scale, 1.06);
      }
      return Math.round(scale * 100) / 100;
    }

    function applyPanelUiScaleDom(mode, syncStorage) {
      const valid = normalizePanelUiScale(mode);
      _activePanelUiScaleMode = valid;
      const factor = valid === 'auto' ? computeAutoUiScale() : Number(valid) / 100;
      if (document.documentElement && document.documentElement.style) {
        if (typeof document.documentElement.style.setProperty === 'function') {
          document.documentElement.style.setProperty('--panel-ui-scale', String(factor));
        } else {
          document.documentElement.style['--panel-ui-scale'] = String(factor);
        }
      }
      if (document.body) {
        document.body.setAttribute('data-panel-scale', valid);
      }
      const pct = Math.round(factor * 100);
      const btnText = valid === 'auto'
        ? L('Авто', 'Auto')
        : (valid + '%');
      const scaleTip = valid === 'auto'
        ? L('Масштаб интерфейса: Авто (' + pct + '%) — нажмите для переключения (Авто / 100% / 115% / 130% / 90%)', 'UI scale: Auto (' + pct + '%) — click to cycle (Auto / 100% / 115% / 130% / 90%)')
        : L('Масштаб интерфейса: ' + valid + '% — нажмите для переключения', 'UI scale: ' + valid + '% — click to cycle');
      const scaleBtnIds = ['panelUiScaleBtn', 'pgUiScaleBtn'];
      for (let i = 0; i < scaleBtnIds.length; i++) {
        const btn = document.getElementById(scaleBtnIds[i]);
        if (btn) {
          const lbl = typeof btn.querySelector === 'function' ? btn.querySelector('.scale-btn-label') : null;
          if (lbl) lbl.textContent = btnText;
          else btn.textContent = btnText;
          btn.setAttribute('data-scale-factor', String(factor));
          if (typeof setTooltipTitle === 'function') setTooltipTitle(btn, scaleTip);
          else btn.title = scaleTip;
        }
      }
      if (syncStorage) {
        try {
          localStorage.setItem(PANEL_UI_SCALE_STORAGE_KEY, valid);
        } catch {}
      }
      if (typeof syncSmartComposerSizeAndScroll === 'function') {
        syncSmartComposerSizeAndScroll();
      }
      if (typeof syncFullLeftRailStickyOffset === 'function') {
        syncFullLeftRailStickyOffset();
      }
      if (typeof pgState === 'object' && pgState && pgState.open) {
        try {
          if (typeof pgSyncCanvasSize === 'function') pgSyncCanvasSize();
          if (typeof pgDrawGraph === 'function') pgDrawGraph();
        } catch {}
      }
      return valid;
    }

    function setPanelUiScale(mode) {
      const valid = applyPanelUiScaleDom(mode, true);
      void updateState({ panelUiScale: valid });
      const label = valid === 'auto'
        ? L('Авто (', 'Auto (') + Math.round(computeAutoUiScale() * 100) + '%)'
        : (valid + '%');
      flashStatus(L('Масштаб интерфейса: ', 'UI scale: ') + label + ' ✓');
    }

    function cyclePanelUiScale() {
      const cur = normalizePanelUiScale((currentState && currentState.panelUiScale) || _activePanelUiScaleMode);
      const idx = PANEL_UI_SCALE_CYCLE.indexOf(cur);
      const next = PANEL_UI_SCALE_CYCLE[(idx + 1) % PANEL_UI_SCALE_CYCLE.length];
      setPanelUiScale(next);
    }

    const PANEL_THEME_STORAGE_KEY = 'tunnel.panelTheme';
    let _activePanelTheme = 'glass_teal';
    try {
      const savedTheme = localStorage.getItem(PANEL_THEME_STORAGE_KEY);
      if (savedTheme && typeof normalizeUiTheme === 'function') {
        _activePanelTheme = normalizeUiTheme(savedTheme);
      } else if (savedTheme === 'swiss_mono_light') {
        _activePanelTheme = 'swiss_mono_light';
      }
    } catch {}

    function applyPanelThemeDom(rawTheme, syncStorage) {
      const valid = typeof normalizeUiTheme === 'function'
        ? normalizeUiTheme(rawTheme)
        : (String(rawTheme || '').trim() === 'swiss_mono_light' ? 'swiss_mono_light' : 'glass_teal');
      const prevTheme = _activePanelTheme;
      _activePanelTheme = valid;
      const isLight = valid === 'swiss_mono_light';
      if (document.documentElement && typeof document.documentElement.setAttribute === 'function') {
        document.documentElement.setAttribute('data-panel-theme', valid);
      }
      if (document.body && typeof document.body.setAttribute === 'function') {
        document.body.setAttribute('data-panel-theme', valid);
      }
      const btn = document.getElementById('panelThemeToggleBtn');
      if (btn) {
        btn.setAttribute('aria-pressed', isLight ? 'true' : 'false');
        const titleTxt = isLight
          ? L('Светлая тема (нажмите для тёмной)', 'Light theme (click for dark)')
          : L('Тёмная тема (нажмите для светлой)', 'Dark theme (click for light)');
        btn.setAttribute('title', titleTxt);
        btn.setAttribute('aria-label', titleTxt);
        btn.innerHTML = isLight
          ? '<svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M13.2 10.1A5.6 5.6 0 0 1 5.9 2.8a5.6 5.6 0 1 0 7.3 7.3z" stroke="currentColor" stroke-width="1.45" stroke-linejoin="round"/></svg>'
          : '<svg width="13" height="13" viewBox="0 0 16 16" fill="none" aria-hidden="true"><circle cx="8" cy="8" r="3.2" stroke="currentColor" stroke-width="1.45" /><path d="M8 1.8v1.6M8 12.6v1.6M1.8 8h1.6M12.6 8h1.6M3.6 3.6l1.1 1.1M11.3 11.3l1.1 1.1M12.4 3.6l-1.1 1.1M4.7 11.3l-1.1 1.1" stroke="currentColor" stroke-width="1.35" stroke-linecap="round" /></svg>';
      }
      if (syncStorage) {
        try {
          localStorage.setItem(PANEL_THEME_STORAGE_KEY, valid);
        } catch {}
      }
      if (prevTheme !== valid) {
        if (typeof applyPanelCustomColorsDom === 'function') {
          try { applyPanelCustomColorsDom(undefined, valid, false); } catch {}
        }
        if (typeof _lastRoiTimeline !== 'undefined' && _lastRoiTimeline && typeof renderRoiTimeline === 'function') {
          try { renderRoiTimeline(_lastRoiTimeline, _lastQuotaPacerSnap, true); } catch {}
        }
        if (typeof pgState === 'object' && pgState && pgState.open) {
          try {
            if (typeof pgRenderClusterPills === 'function') pgRenderClusterPills();
            if (typeof pgDrawGraph === 'function') pgDrawGraph();
          } catch {}
        }
      }
      return valid;
    }

    function togglePanelTheme() {
      const cur = (currentState && currentState.panelTheme) || _activePanelTheme;
      const validCur = typeof normalizeUiTheme === 'function' ? normalizeUiTheme(cur) : 'glass_teal';
      const next = validCur === 'swiss_mono_light' ? 'glass_teal' : 'swiss_mono_light';
      applyPanelThemeDom(next, false);
      void updateState({ panelTheme: next }).then(function (ok) {
        if (ok) {
          applyPanelThemeDom(next, true);
          flashStatus(
            next === 'swiss_mono_light'
              ? L('Тема: Светлая (Монохром) ✓', 'Theme: Light (Mono) ✓')
              : L('Тема: Тёмная ✓', 'Theme: Dark ✓')
          );
        } else {
          applyPanelThemeDom(validCur, true);
        }
      });
    }

    try {
      applyPanelThemeDom(_activePanelTheme, false);
    } catch {}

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

    function toggleOption(key, val) {
      const patch = {};
      patch[key] = val;
      const nextState = mergeStatePatches(currentState, patch);
      if (typeof syncTogglePresetsUi === 'function') {
        syncTogglePresetsUi(nextState);
      }
      void updateState(patch);
    }

    function setSkillMode(skillId, mode) {
      const patch = { skillModes: {} };
      patch.skillModes[skillId] = mode;
      void updateState(patch);
    }

    async function refreshAll(opts) {
      const silent = Boolean(opts && opts.silent);
      const wsEpoch = typeof getWsEpochSafe === 'function' ? getWsEpochSafe() : 0;
      const reqSeq = (typeof _refreshAllSeq === 'number' ? _refreshAllSeq : 0) + 1;
      if (typeof _refreshAllSeq === 'number') _refreshAllSeq = reqSeq;
      invalidateInFlightTelemetryPoll();
      if (typeof _refreshAllAbortCtrl !== 'undefined' && _refreshAllAbortCtrl) {
        try { _refreshAllAbortCtrl.abort(); } catch {}
        _refreshAllAbortCtrl = null;
      }
      const abortCtrl = typeof AbortController === 'function' ? new AbortController() : null;
      if (typeof _refreshAllAbortCtrl !== 'undefined') _refreshAllAbortCtrl = abortCtrl;
      try {
        if (typeof refreshSidecarOpenWorkspacesFast === 'function') {
          await refreshSidecarOpenWorkspacesFast(false);
        }
        if (wsEpoch !== (typeof getWsEpochSafe === 'function' ? getWsEpochSafe() : 0) || (typeof _refreshAllSeq === 'number' && reqSeq !== _refreshAllSeq)) {
          return;
        }
        _loadedPanelSections.clear();
        const fetchOpts = abortCtrl ? { method: 'GET', signal: abortCtrl.signal } : { method: 'GET' };
        const res = await panelFetch('/api/state?adaptive=1', fetchOpts);
        if (wsEpoch !== (typeof getWsEpochSafe === 'function' ? getWsEpochSafe() : 0) || (typeof _refreshAllSeq === 'number' && reqSeq !== _refreshAllSeq)) {
          return;
        }
        const data = await res.json();
        if (wsEpoch !== (typeof getWsEpochSafe === 'function' ? getWsEpochSafe() : 0) || (typeof _refreshAllSeq === 'number' && reqSeq !== _refreshAllSeq)) {
          return;
        }
        if (!res || !res.ok || !data || typeof data !== 'object' || data.error || data.ok === false) {
          throw new Error((data && data.error) ? data.error : L('Ошибка ответа сервера', 'Server response error'));
        }
        renderPayload(data);
        telemetryLastSig = buildTelemetrySignature(data);
        if (!_loadedPanelSections.has('hw')) {
          void ensurePanelSectionsLoaded(['hw']);
        }
        if (!silent) {
          flashStatus(L('Телеметрия, ROI и скиллы обновлены ✓', 'Telemetry, ROI & skills updated ✓'));
        }
      } catch (e) {
        if (!e || e.name !== 'AbortError') {
          console.error('Refresh error:', e);
        }
      } finally {
        if (typeof _refreshAllAbortCtrl !== 'undefined' && _refreshAllAbortCtrl === abortCtrl) {
          _refreshAllAbortCtrl = null;
        }
        scheduleTelemetryPoll();
      }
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

    function escHtml(str) {
      return escapeHtml(str === null || str === undefined ? '' : String(str));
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

    const HOOK_PROFILE_UI_OVERRIDES = {
      minimal: {
        cascadeVerify: false,
        testImpactVerify: false,
        gpuPostEditCritic: false,
        mutationGuardEnabled: false,
        sentinelLocalBugBot: false,
        blastRadius: false,
        skillCrystallizer: false,
        configProtection: false,
        completionGates: false,
      },
      strict: {
        securityGuard: true,
        configProtection: true,
        selfVerify: true,
        cascadeVerify: true,
        testImpactVerify: true,
        transactionalPatch: true,
        circuitBreaker: true,
        blastRadius: true,
        lspBridgeEnabled: true,
        completionGates: true,
      },
      standard: {},
    };
    const HOOK_PROFILE_OVERRIDE_KEYS = [
      'cascadeVerify', 'testImpactVerify', 'gpuPostEditCritic', 'mutationGuardEnabled',
      'sentinelLocalBugBot', 'blastRadius', 'skillCrystallizer', 'configProtection',
      'completionGates', 'securityGuard', 'selfVerify', 'transactionalPatch',
      'circuitBreaker', 'lspBridgeEnabled',
    ];

    const HOOK_PROFILE_DEFAULT_FALSE_KEYS = new Set([
      'mutationGuardEnabled',
      'composerVoiceEnabled',
      'sentinelShadowTests',
    ]);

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

    const TOGGLE_PRESET_GROUPS = {
      hw: {
        groupElId: null,
        customPillId: null,
        badgeElId: 'hwEnginesCountBadge',
        keys: [
          'gpuSemanticSearch', 'gpuAutoDistillLogs', 'gpuPostEditCritic',
          'cpuTrigramIndex', 'cpuCrossRerank', 'cpuParallelVerify',
          'cpuSotaEngines', 'ramSotaEngines', 'gpuWarmHostRamCache',
        ],
        presets: {
          eco: {
            gpuSemanticSearch: false,
            gpuAutoDistillLogs: true,
            gpuPostEditCritic: false,
            cpuTrigramIndex: true,
            cpuCrossRerank: false,
            cpuParallelVerify: false,
            cpuSotaEngines: false,
            ramSotaEngines: false,
            gpuWarmHostRamCache: false,
          },
          balanced: {
            gpuSemanticSearch: true,
            gpuAutoDistillLogs: true,
            gpuPostEditCritic: true,
            cpuTrigramIndex: true,
            cpuCrossRerank: true,
            cpuParallelVerify: true,
            cpuSotaEngines: true,
            ramSotaEngines: false,
            gpuWarmHostRamCache: false,
          },
          max: {
            gpuSemanticSearch: true,
            gpuAutoDistillLogs: true,
            gpuPostEditCritic: true,
            cpuTrigramIndex: true,
            cpuCrossRerank: true,
            cpuParallelVerify: true,
            cpuSotaEngines: true,
            ramSotaEngines: true,
            gpuWarmHostRamCache: true,
          },
        },
        labels: {
          eco: ['Ускорение: Эконом', 'Acceleration: Eco'],
          balanced: ['Ускорение: Баланс', 'Acceleration: Balanced'],
          max: ['Ускорение: Максимум', 'Acceleration: Max'],
        },
      },
      sentinel: {
        groupElId: 'sentinelPresetGroup',
        customPillId: 'sentinelPresetCustomPill',
        badgeElId: 'sentinelEnginesCountBadge',
        keys: [
          'sentinelEnabled', 'sentinelShadowGuard', 'sentinelLocalBugBot',
          'sentinelSymbolCards', 'sentinelSpeculativeWarm', 'sentinelShadowTests',
          'lspBridgeEnabled', 'runtimeWiretapEnabled',
        ],
        presets: {
          off: { sentinelEnabled: false },
          quiet: {
            sentinelEnabled: true,
            sentinelShadowGuard: true,
            sentinelLocalBugBot: false,
            sentinelSymbolCards: false,
            sentinelSpeculativeWarm: true,
            sentinelShadowTests: false,
            lspBridgeEnabled: true,
            runtimeWiretapEnabled: true,
          },
          full: {
            sentinelEnabled: true,
            sentinelShadowGuard: true,
            sentinelLocalBugBot: true,
            sentinelSymbolCards: true,
            sentinelSpeculativeWarm: true,
            sentinelShadowTests: false,
            lspBridgeEnabled: true,
            runtimeWiretapEnabled: true,
          },
          max: {
            sentinelEnabled: true,
            sentinelShadowGuard: true,
            sentinelLocalBugBot: true,
            sentinelSymbolCards: true,
            sentinelSpeculativeWarm: true,
            sentinelShadowTests: true,
            lspBridgeEnabled: true,
            runtimeWiretapEnabled: true,
          },
        },
        labels: {
          off: ['Дозор: Выкл', 'Sentinel: Off'],
          quiet: ['Дозор: Тихий', 'Sentinel: Quiet'],
          full: ['Дозор: Полный', 'Sentinel: Full'],
          max: ['Дозор: Максимум', 'Sentinel: Max'],
        },
      },
      intel: {
        groupElId: 'intelPresetGroup',
        customPillId: 'intelPresetCustomPill',
        badgeElId: 'intelBudgetCountBadge',
        keys: [
          'repoMap', 'pageRankGraph', 'zeroTurnSlices', 'sessionHandoff',
          'pitfallLedger', 'thinkingLimiter', 'bayesianRouter', 'toolPruning',
          'readDedup', 'obsMasking', 'historyCompaction', 'quotaPacerEnabled',
        ],
        presets: {
          base: {
            repoMap: true,
            pageRankGraph: false,
            zeroTurnSlices: true,
            sessionHandoff: true,
            pitfallLedger: true,
            thinkingLimiter: true,
            bayesianRouter: false,
            toolPruning: true,
            readDedup: true,
            obsMasking: true,
            historyCompaction: true,
            quotaPacerEnabled: false,
          },
          full: {
            repoMap: true,
            pageRankGraph: true,
            zeroTurnSlices: true,
            sessionHandoff: true,
            pitfallLedger: true,
            thinkingLimiter: true,
            bayesianRouter: true,
            toolPruning: true,
            readDedup: true,
            obsMasking: true,
            historyCompaction: true,
            quotaPacerEnabled: true,
          },
          raw: {
            repoMap: true,
            pageRankGraph: false,
            zeroTurnSlices: false,
            sessionHandoff: false,
            pitfallLedger: false,
            thinkingLimiter: false,
            bayesianRouter: false,
            toolPruning: false,
            readDedup: false,
            obsMasking: false,
            historyCompaction: false,
            quotaPacerEnabled: false,
          },
        },
        labels: {
          base: ['Разведка: Базовый', 'Intel: Basic'],
          full: ['Разведка: Полный', 'Intel: Full'],
          raw: ['Разведка: Без экономии', 'Intel: Raw'],
        },
      },
      safety: {
        groupElId: 'safetyPresetGroup',
        customPillId: 'safetyPresetCustomPill',
        badgeElId: 'safetyContoursCountBadge',
        keys: [
          'diffOnly', 'transactionalPatch', 'shadowCheckpoints', 'shadowWorktreeEnabled',
          'blastRadius', 'selfVerify', 'cascadeVerify', 'testImpactVerify',
          'circuitBreaker', 'securityGuard', 'configProtection', 'mutationGuardEnabled',
        ],
        presets: {
          light: {
            diffOnly: true,
            transactionalPatch: true,
            shadowCheckpoints: true,
            shadowWorktreeEnabled: false,
            blastRadius: false,
            selfVerify: true,
            cascadeVerify: false,
            testImpactVerify: false,
            circuitBreaker: true,
            securityGuard: true,
            configProtection: false,
            mutationGuardEnabled: false,
          },
          standard: {
            diffOnly: true,
            transactionalPatch: true,
            shadowCheckpoints: true,
            shadowWorktreeEnabled: true,
            blastRadius: true,
            selfVerify: true,
            cascadeVerify: true,
            testImpactVerify: true,
            circuitBreaker: true,
            securityGuard: true,
            configProtection: true,
            mutationGuardEnabled: false,
          },
          strict: {
            diffOnly: true,
            transactionalPatch: true,
            shadowCheckpoints: true,
            shadowWorktreeEnabled: true,
            blastRadius: true,
            selfVerify: true,
            cascadeVerify: true,
            testImpactVerify: true,
            circuitBreaker: true,
            securityGuard: true,
            configProtection: true,
            mutationGuardEnabled: true,
          },
        },
        labels: {
          light: ['Защита правок: Лёгкий', 'Edit Safety: Light'],
          standard: ['Защита правок: Стандарт', 'Edit Safety: Standard'],
          strict: ['Защита правок: Параноик', 'Edit Safety: Paranoid'],
        },
      },
    };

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

    const UNIFIED_PRESETS = {
      eco: {
        hw: 'eco',
        sentinel: 'quiet',
        intel: 'base',
        safety: 'light',
        hookProfile: 'minimal',
        labelRu: 'Эконом',
        labelEn: 'Eco',
        summaryRu: 'Ускорение: Эконом · Дозор: Тихий · Хуки: Лёгкий · Разведка: Базовый · Защита: Лёгкий',
        summaryEn: 'Accel: Eco · Sentinel: Quiet · Hooks: Minimal · Intel: Basic · Safety: Light',
      },
      balance: {
        hw: 'balanced',
        sentinel: 'full',
        intel: 'full',
        safety: 'standard',
        hookProfile: 'standard',
        labelRu: 'Баланс',
        labelEn: 'Balance',
        summaryRu: 'Ускорение: Баланс · Дозор: Полный · Хуки: Стандарт · Разведка: Полный · Защита: Стандарт',
        summaryEn: 'Accel: Balanced · Sentinel: Full · Hooks: Standard · Intel: Full · Safety: Standard',
      },
      turbo: {
        hw: 'max',
        sentinel: 'max',
        intel: 'full',
        safety: 'strict',
        hookProfile: 'strict',
        labelRu: 'Турбо',
        labelEn: 'Turbo',
        summaryRu: 'Ускорение: Максимум · Дозор: Максимум · Хуки: Строгий · Разведка: Полный · Защита: Параноик',
        summaryEn: 'Accel: Max · Sentinel: Max · Hooks: Strict · Intel: Full · Safety: Paranoid',
      },
    };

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

    let _lastAgentShieldData = null;
    let _lastProjectInstinctsData = null;
    let _lastSetupDoctorData = null;
    let _lastSessionEpisodesData = null;
    let _lastGatesData = null;
    let _lastGraphifyData = null;
    let _lastShortcutDebtData = null;
    let _lastGraphDebtKind = '';

    function resetWorkspaceTelemetryCaches() {
      if (typeof _pendingBlockRenders !== 'undefined' && _pendingBlockRenders && typeof _pendingBlockRenders === 'object') {
        const pendingKeys = Object.keys(_pendingBlockRenders);
        for (let i = 0; i < pendingKeys.length; i++) {
          delete _pendingBlockRenders[pendingKeys[i]];
        }
      }
      if (typeof _pendingHwRenderArgs !== 'undefined') {
        _pendingHwRenderArgs = null;
      }
      _latestCheckpointsList = [];
      _latestTurnCheckpointsList = [];
      _latestWorktreesList = [];
      _latestVictoryRecipes = [];
      _latestFederatedPeers = [];
      _latestKnowledgeStats = null;
      _latestPitfallsList = [];
      _lastCompactionSnapshot = null;
      if (typeof document !== 'undefined' && document && typeof document.getElementById === 'function') {
        const topEpochPill = document.getElementById('topEpochAlertPill');
        if (topEpochPill && topEpochPill.style) {
          topEpochPill.style.display = 'none';
        }
        const wsCapsule = document.getElementById('wsSwitcherCapsule');
        if (wsCapsule && wsCapsule.classList) {
          wsCapsule.classList.remove('has-epoch');
        }
        const liveWrapForEpoch = document.getElementById('agLiveProgressWrap');
        if (liveWrapForEpoch && liveWrapForEpoch.classList) {
          liveWrapForEpoch.classList.remove('has-epoch-alert');
        }
      }
      if (typeof refreshHeaderTickerEpochBadge === 'function') {
        refreshHeaderTickerEpochBadge();
      }
      _lastAgentShieldData = null;
      _lastProjectInstinctsData = null;
      _lastSetupDoctorData = null;
      _lastHealthDoctorData = null;
      _lastHealthDoctorLog = [];
      _lastSessionEpisodesData = null;
      _lastGatesData = null;
      _lastGraphifyData = null;
      _lastShortcutDebtData = null;
      _lastGraphDebtKind = '';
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

    function jumpToPanelSection(blockId) {
      const id = String(blockId || '').trim();
      if (!id) return;
      const el = document.getElementById(id);
      if (!el) return;
      if (document.body && document.body.getAttribute('data-panel-view') === 'full' && typeof getFullTabForElementId === 'function' && typeof setPanelFullTab === 'function') {
        const curTab = document.body.getAttribute('data-full-tab') || 'cockpit';
        const ownerTab = getFullTabForElementId(id);
        if (curTab !== 'all' && curTab !== ownerTab) {
          setPanelFullTab(ownerTab, { silent: true, skipAutoExpand: true, preserveScroll: true });
        }
      }
      if (id === 'sentinelSectionCard') setBugsTopView('sentinel');
      else if (id === 'checkpointsCard') setBugsSubTab('snaps');
      else if (id === 'bayesianWidget' || id === 'intelligenceBayesianCard') setBugsSubTab('fragile');
      else if (id === 'expertPitfallsBox' || id === 'pitfallsContainer') setBugsSubTab('pitfalls');
      else if (id === 'agentModeCard' || (el.closest && el.closest('#agentModeCard'))) setBehaviorTopView('mode');
      else if (id === 'swarmBehaviorCard' || (el.closest && el.closest('#swarmBehaviorCard'))) setBehaviorTopView('swarm');
      else if (id === 'skillProfilesFieldset' || (el.closest && el.closest('#skillProfilesFieldset'))) setBehaviorTopView('design');
      else if (id === 'memoryContextCard' || (el.closest && el.closest('#memoryContextCard'))) setMemoryTopView('context');
      else if (id === 'projectInstinctsWrap' || id === 'projectInstinctsList') setMemorySubTab('instincts');
      else if (id === 'victoryRecipesContainer' || id === 'sessionEpisodesContainer') setMemorySubTab('recipes');
      else if (id === 'federatedPeersContainer' || id === 'federatedPeerInput') setMemorySubTab('peers');
      else if (id === 'expertKnowledgeBox' || (el.closest && el.closest('#expertKnowledgeBox'))) setMemoryTopView('knowledge');
      else if (id === 'expertProfileCard' || (el.closest && el.closest('#expertProfileCard'))) setSettingsTopView('profile');
      else if (id === 'panelAppearanceCard' || (el.closest && el.closest('#panelAppearanceCard'))) setSettingsTopView('appearance');
      else if (id === 'expertGuardrailsCard' || (el.closest && el.closest('#expertGuardrailsCard'))) setSettingsTopView('safety');
      else if (id === 'skillsSectionCard' || (el.closest && el.closest('#skillsSectionCard'))) setSettingsTopView('skills');
      let cur = el.parentElement;
      while (cur) {
        if (cur.tagName === 'DETAILS' && !cur.open) {
          cur.open = true;
        }
        if (cur.classList && cur.classList.contains('is-inline-accordion') && cur.id && !cur.classList.contains('is-open') && typeof setInlineSectionOpen === 'function') {
          setInlineSectionOpen(cur.id, true, false);
        }
        cur = cur.parentElement;
      }
      if (el.tagName === 'DETAILS' && !el.open) {
        el.open = true;
      }
      if (el.classList && el.classList.contains('is-inline-accordion') && el.id && !el.classList.contains('is-open') && typeof setInlineSectionOpen === 'function') {
        setInlineSectionOpen(el.id, true, false);
      }
      if (el.classList && el.classList.contains('is-collapsed') && typeof togglePanelCardCollapse === 'function') {
        togglePanelCardCollapse(id);
      }
      if (typeof flushVisibleBlockRenders === 'function') flushVisibleBlockRenders();
      if (typeof maybeLoadMissingSectionsForBlock === 'function') maybeLoadMissingSectionsForBlock(id);
      if (typeof el.scrollIntoView === 'function') {
        el.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }
      if (el.classList) {
        el.classList.add('is-jump-flash');
        setTimeout(function () {
          el.classList.remove('is-jump-flash');
        }, 1200);
      }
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

    let _setupDoctorAutoCloseTimer = 0;
    let _lastHealthDoctorData = null;
    let _lastHealthDoctorLog = [];
    let _healthDoctorFixBusyAction = '';
    let _setupDoctorLoadSeq = 0;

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

    let _graphDebtReqSeq = 0;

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
      const closeBtnHtml = '<button type="button" class="win-btn gd-mini-btn" data-action="closeGraphDebtDrawer" aria-label="' + L('Свернуть карточку', 'Collapse drawer') + '" title="' + L('Свернуть карточку', 'Collapse drawer') + '">✕</button>';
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
      const closeBtnHtml = '<button type="button" class="win-btn gd-mini-btn" data-action="closeGraphDebtDrawer" aria-label="' + L('Свернуть карточку', 'Collapse drawer') + '" title="' + L('Свернуть карточку', 'Collapse drawer') + '">✕</button>';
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

    function flushAllRendersForLanguageChange() {
      const s = (typeof currentState === 'object' && currentState) ? currentState : {};
      const p = (typeof lastPayloadCache === 'object' && lastPayloadCache) ? lastPayloadCache : null;

      if (typeof _lastSkillsDomSig !== 'undefined') _lastSkillsDomSig = '';
      if (typeof telemetryLastSig !== 'undefined') telemetryLastSig = '';

      const pendingKeys = Object.keys(_pendingBlockRenders);
      for (let i = 0; i < pendingKeys.length; i++) {
        const k = pendingKeys[i];
        const fn = _pendingBlockRenders[k];
        delete _pendingBlockRenders[k];
        if (typeof fn === 'function') {
          try { fn(); } catch {}
        }
      }

      if (typeof discoveredSkills !== 'undefined' && Array.isArray(discoveredSkills) && typeof renderSkills === 'function') {
        try { renderSkills(discoveredSkills, s.skillModes || {}); } catch {}
      }
      if (typeof renderCheckpoints === 'function') {
        try {
          renderCheckpoints(
            p && Array.isArray(p.checkpoints) ? p.checkpoints : undefined,
            p && Array.isArray(p.turnCheckpoints) ? p.turnCheckpoints : undefined,
            p && Array.isArray(p.shadowWorktrees) ? p.shadowWorktrees : undefined
          );
        } catch {}
      }
      const telSnap = (p && p.telemetry) || (typeof _lastTelemetrySnapshot !== 'undefined' ? _lastTelemetrySnapshot : null);
      if (telSnap && typeof renderTelemetry === 'function') {
        try { renderTelemetry(telSnap); } catch {}
      }
      if (typeof renderSwarmTelemetry === 'function') {
        try { renderSwarmTelemetry(telSnap ? telSnap.swarm : null, s); } catch {}
      }
      if (p && p.circuitBreaker !== undefined && typeof renderCircuitBreaker === 'function') {
        try { renderCircuitBreaker(p.circuitBreaker); } catch {}
      }
      const compSnapForLang = (p && p.compaction !== undefined)
        ? p.compaction
        : (typeof _lastCompactionSnapshot !== 'undefined' ? _lastCompactionSnapshot : null);
      if (compSnapForLang !== null && compSnapForLang !== undefined && typeof renderCompaction === 'function') {
        try { renderCompaction(compSnapForLang); } catch {}
      }
      if (typeof renderGuardDock === 'function') {
        try { renderGuardDock(p && p.guardPulse ? p.guardPulse : null); } catch {}
      }
      if (p && p.pitfalls !== undefined && typeof renderPitfalls === 'function') {
        try { renderPitfalls(p.pitfalls); } catch {}
      }
      if (typeof renderKnowledgeHub === 'function') {
        try {
          if (p) renderKnowledgeHub(p.victoryRecipes, p.federatedPeers, p.knowledgeStats);
          else renderKnowledgeHub();
        } catch {}
      }
      if (p && p.bayesian !== undefined && typeof renderBayesian === 'function') {
        try { renderBayesian(p.bayesian, s); } catch {}
      }
      if (typeof renderSentinelStatus === 'function') {
        try { renderSentinelStatus(p ? p.sentinel : null, s); } catch {}
      }
      const hwCtx = typeof _lastHwRenderCtx !== 'undefined' ? _lastHwRenderCtx : null;
      if ((p && (p.gpu !== undefined || p.ramCache !== undefined || p.cpu !== undefined)) || hwCtx) {
        const effGpu = p && p.gpu !== undefined ? p.gpu : (hwCtx ? hwCtx.gpu : null);
        const effRam = p && p.ramCache !== undefined ? p.ramCache : (hwCtx ? hwCtx.ramCache : null);
        const effCpu = p && p.cpu !== undefined ? p.cpu : (hwCtx ? hwCtx.cpu : null);
        if (typeof renderGpuAndRam === 'function') {
          try { renderGpuAndRam(effGpu, effRam, s, effCpu); } catch {}
        }
        if (typeof syncHwHeaderSummaryBadge === 'function') {
          try { syncHwHeaderSummaryBadge(s, effGpu, effRam); } catch {}
        }
        if (hwCtx && typeof updateLiveHardwareOpticalUi === 'function') {
          try {
            updateLiveHardwareOpticalUi(
              hwCtx.gpu,
              hwCtx.ollResolved,
              hwCtx.ramCache,
              s,
              hwCtx.capGb,
              hwCtx.ramBudgetMb,
              hwCtx.cpu
            );
          } catch {}
        }
      }
      if (typeof renderWiretapAndQuota === 'function') {
        try { renderWiretapAndQuota(p ? p.wiretapFaults : undefined, p ? p.quotaPacer : undefined); } catch {}
      }
      if (typeof renderTaskProgressAndHud === 'function') {
        try { renderTaskProgressAndHud(p ? p.taskProgress : null, p ? p.floatingHud : null, s); } catch {}
      }
      if (typeof detectedProjectInfo !== 'undefined' && detectedProjectInfo && typeof renderSmartPilotBanner === 'function') {
        try { renderSmartPilotBanner(detectedProjectInfo); } catch {}
      }

      if (_lastSetupDoctorData) {
        const docBox = document.getElementById('setupDoctorBox');
        if (docBox && docBox.style.display !== 'none') {
          try { renderSetupDoctorReport(_lastSetupDoctorData); } catch {}
        }
      }
      if (_lastAgentShieldData) {
        try { renderAgentShieldData(_lastAgentShieldData); } catch {}
      }
      if (_lastGatesData) {
        try { renderGatesStatusData(_lastGatesData); } catch {}
      }
      if (_lastProjectInstinctsData !== null) {
        try { renderProjectInstinctsList(_lastProjectInstinctsData); } catch {}
      }
      if (_lastSessionEpisodesData !== null) {
        const epBox = document.getElementById('sessionEpisodesContainer');
        if (epBox && epBox.style.display !== 'none') {
          try { renderSessionEpisodesData(_lastSessionEpisodesData); } catch {}
        }
      }
      const gdDrawer = document.getElementById('graphDebtDrawer');
      if (gdDrawer && gdDrawer.style.display !== 'none') {
        if (_lastGraphDebtKind === 'graph' && _lastGraphifyData) {
          try { renderGraphifyData(_lastGraphifyData); } catch {}
        } else if (_lastGraphDebtKind === 'debt' && _lastShortcutDebtData) {
          try { renderShortcutDebtData(_lastShortcutDebtData); } catch {}
        }
      }
    }

    const EXPERT_GPU_INPUT_IDS = [
      'inp-gpuEndpoint',
      'inp-gpuKeepAlive',
      'inp-gpuEmbedKeepAlive',
      'inp-gpuContextTokens',
      'inp-gpuOllamaDir',
      'inp-gpuModelsDir',
    ];

    function clearExpertGpuInputsDirty() {
      for (let i = 0; i < EXPERT_GPU_INPUT_IDS.length; i++) {
        const el = document.getElementById(EXPERT_GPU_INPUT_IDS[i]);
        if (el) el.removeAttribute('data-dirty');
      }
    }

    function syncExpertInput(id, val) {
      const el = document.getElementById(id);
      if (!el || document.activeElement === el || el.getAttribute('data-dirty') === '1') return;
      el.value = val === undefined || val === null ? '' : String(val);
    }

