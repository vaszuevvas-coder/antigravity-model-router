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

    let _lastTelemetrySnapshot = null;

    function setHwTextIfChanged(el, nextText) {
      if (!el) return;
      const str = String(nextText ?? '');
      if (el.textContent !== str) {
        el.textContent = str;
      }
    }

    let _statsU3Lens = 'economy';
    let _hasActiveComboCooldowns = false;

    let _roiScale = 'day';
    let _roiHoverIdx = -1;
    let _roiLayerFilter = null;
    let _lastRoiTimeline = null;
    let _lastQuotaPacerSnap = null;
    let _lastCompactionSnapshot = null;
    let _roiAnimRaf = 0;
    let _roiAnimCurrentHeights = [];

    let _checkpointsViewMode = 'turns';
    let _latestCheckpointsList = [];
    let _latestTurnCheckpointsList = [];
    let _latestWorktreesList = [];
    let _activeTurnDiffPreview = null;

    let _latestVictoryRecipes = [];
    let _latestFederatedPeers = [];
    let _latestKnowledgeStats = null;

    let _lastSkillsDomSig = '';

    function syncFooterPluginVersion(pluginVersion) {
      if (!pluginVersion) return;
      const cleanVer = String(pluginVersion).trim();
      if (!cleanVer) return;
      const el = document.getElementById('footerPluginVersion');
      if (el) el.textContent = 'The Tunnel v' + cleanVer;
    }

    let _latestPitfallsList = [];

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
      if (typeof renderDevToolsIndicators === 'function') {
        renderDevToolsIndicators(payload ? payload.devTools : undefined, s);
      }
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
        data.devTools ? (
          (data.devTools.lsp ? ((data.devTools.lsp.available ? 1 : 0) + ':' + (data.devTools.lsp.enabled ? 1 : 0) + ':' + (data.devTools.lsp.activeSessions || 0) + ':' + (data.devTools.lsp.serverName || '')) : '') + '/' +
          (data.devTools.linter ? ((data.devTools.linter.available ? 1 : 0) + ':' + (data.devTools.linter.tool || '') + ':' + (data.devTools.linter.hasConfig ? 1 : 0) + ':' + (data.devTools.linter.enabled ? 1 : 0) + ':' + (data.devTools.linter.testImpactEnabled ? 1 : 0)) : '')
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
        if (data.devTools !== undefined) lastPayloadCache.devTools = data.devTools;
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
      if (data.devTools !== undefined && typeof renderDevToolsIndicators === 'function') {
        renderDevToolsIndicators(data.devTools, currentState);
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
            if (typeof reportPanelBackendSuccess === 'function') {
              reportPanelBackendSuccess('telemetry');
            }
            applyLiveTelemetry(data);
          } else if (typeof reportPanelBackendFailure === 'function') {
            reportPanelBackendFailure(new Error('Invalid telemetry payload'));
          }
        } else if (typeof reportPanelBackendFailure === 'function') {
          reportPanelBackendFailure(new Error('HTTP ' + (res && res.status ? res.status : 0)));
        }
      } catch (e) {
        if ((!e || e.name !== 'AbortError') && wsEpoch === (typeof getWsEpochSafe === 'function' ? getWsEpochSafe() : 0) && (typeof _telemetryPollSeq !== 'number' || pollSeq === _telemetryPollSeq)) {
          if (typeof reportPanelBackendFailure === 'function') {
            reportPanelBackendFailure(e);
          }
        }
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
        const pillDurationMs = Number.isFinite(Number(safeOpts.durationMs)) && Number(safeOpts.durationMs) > 0
          ? Math.max(500, Math.min(60000, Math.round(Number(safeOpts.durationMs))))
          : 2500;
        flashStatusTimer = setTimeout(() => {
          flashStatusTimer = null;
          pill.textContent = L('Готово · Синхронизировано', 'Ready · Synced');
        }, pillDurationMs);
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

    function toggleOption(key, val) {
      const patch = {};
      patch[key] = val;
      const nextState = mergeStatePatches(currentState, patch);
      if (typeof syncTogglePresetsUi === 'function') {
        syncTogglePresetsUi(nextState);
      }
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
        if (typeof _initialStateHydrated === 'boolean') _initialStateHydrated = true;
        if (typeof _initialHydrateRetryAttempt === 'number') _initialHydrateRetryAttempt = 0;
        if (typeof clearInitialHydrateRetryTimer === 'function') clearInitialHydrateRetryTimer();
        if (typeof reportPanelBackendSuccess === 'function') reportPanelBackendSuccess('refreshAll');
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
          const isCurrentRefresh =
            wsEpoch === (typeof getWsEpochSafe === 'function' ? getWsEpochSafe() : 0) &&
            (typeof _refreshAllSeq !== 'number' || reqSeq === _refreshAllSeq);
          if (isCurrentRefresh) {
            if (typeof reportPanelBackendFailure === 'function') {
              reportPanelBackendFailure(e);
            }
            if (typeof _initialStateHydrated === 'boolean' && !_initialStateHydrated && typeof scheduleInitialHydrateRetry === 'function') {
              scheduleInitialHydrateRetry(false);
            }
          }
        }
      } finally {
        if (typeof _refreshAllAbortCtrl !== 'undefined' && _refreshAllAbortCtrl === abortCtrl) {
          _refreshAllAbortCtrl = null;
        }
        scheduleTelemetryPoll();
      }
    }

    let _initialStateHydrated = false;
    let _initialHydrateRetryTimer = null;
    let _initialHydrateRetryAttempt = 0;
    let _panelBackendConsecutiveErrors = 0;
    let _panelReconnectingActive = false;
    const INITIAL_HYDRATE_BACKOFF_MS = [1500, 3000, 5000];
    const PANEL_RECONNECT_ERROR_THRESHOLD = 3;

    function clearInitialHydrateRetryTimer() {
      if (_initialHydrateRetryTimer) {
        clearTimeout(_initialHydrateRetryTimer);
        _initialHydrateRetryTimer = null;
      }
    }

    function scheduleInitialHydrateRetry(immediate = false) {
      if (_initialStateHydrated) return;
      if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
      clearInitialHydrateRetryTimer();
      const useImmediate = Boolean(immediate);
      const idx = Math.min(_initialHydrateRetryAttempt, INITIAL_HYDRATE_BACKOFF_MS.length - 1);
      const delay = useImmediate ? 50 : INITIAL_HYDRATE_BACKOFF_MS[idx];
      if (useImmediate) {
        _initialHydrateRetryAttempt = 0;
      } else {
        _initialHydrateRetryAttempt = Math.min(_initialHydrateRetryAttempt + 1, INITIAL_HYDRATE_BACKOFF_MS.length - 1);
      }
      _initialHydrateRetryTimer = setTimeout(function () {
        _initialHydrateRetryTimer = null;
        if (_initialStateHydrated) return;
        if (typeof document !== 'undefined' && document.visibilityState === 'hidden') return;
        if (typeof refreshAll === 'function') {
          void refreshAll({ silent: true });
        }
      }, delay);
    }

    function applyPanelReconnectingIndicator(isReconnecting) {
      const active = Boolean(isReconnecting);
      if (typeof document !== 'undefined' && document.body && document.body.classList) {
        document.body.classList.toggle('is-panel-reconnecting', active);
      }
      const statusText = typeof L === 'function' ? L('Переподключение…', 'Reconnecting…') : 'Reconnecting…';
      const pillStatusText = typeof L === 'function' ? L('Связь…', 'Sync…') : 'Sync…';
      const titleText = typeof L === 'function'
        ? L('Переподключение к серверу панели…', 'Reconnecting to panel server…')
        : 'Reconnecting to panel server…';
      const pillPairs = [
        ['topRamLivePill', 'topRamLiveText', 'RAM'],
        ['topGpuLivePill', 'topGpuLiveText', 'GPU'],
        ['topCpuLivePill', 'topCpuLiveText', 'CPU'],
      ];
      if (typeof document === 'undefined' || typeof document.getElementById !== 'function') {
        if (active && typeof flashStatus === 'function') {
          flashStatus(statusText, { tone: 'running', durationMs: 60000 });
        }
        return;
      }
      const panelToast = document.getElementById('panelStatusToast');
      const statusPill = document.getElementById('statusPill');
      if (active) {
        if (!_initialStateHydrated) {
          for (let i = 0; i < pillPairs.length; i++) {
            const pillEl = document.getElementById(pillPairs[i][0]);
            const textEl = document.getElementById(pillPairs[i][1]);
            const prefix = pillPairs[i][2];
            if (textEl) {
              if (textEl.dataset && textEl.dataset.preReconnectText === undefined) {
                textEl.dataset.preReconnectText = textEl.textContent || '';
              }
              textEl.textContent = prefix + ' · ' + pillStatusText;
              if (!pillEl) textEl.title = titleText;
            }
            if (pillEl) {
              if (pillEl.dataset && pillEl.dataset.preReconnectTitle === undefined) {
                pillEl.dataset.preReconnectTitle = pillEl.title || '';
              }
              pillEl.title = titleText;
            }
          }
        }
        if (typeof flashStatus === 'function') {
          flashStatus(statusText, { tone: 'running', durationMs: 60000 });
        } else if (statusPill) {
          statusPill.textContent = statusText;
        }
        if (panelToast && panelToast.dataset) {
          panelToast.dataset.reconnecting = '1';
        }
      } else {
        for (let i = 0; i < pillPairs.length; i++) {
          const pillEl = document.getElementById(pillPairs[i][0]);
          const textEl = document.getElementById(pillPairs[i][1]);
          if (textEl && textEl.dataset && textEl.dataset.preReconnectText !== undefined) {
            if (textEl.textContent === pillPairs[i][2] + ' · ' + pillStatusText) {
              textEl.textContent = textEl.dataset.preReconnectText;
            }
            delete textEl.dataset.preReconnectText;
          }
          if (pillEl && pillEl.dataset && pillEl.dataset.preReconnectTitle !== undefined) {
            pillEl.title = pillEl.dataset.preReconnectTitle;
            delete pillEl.dataset.preReconnectTitle;
          }
        }
        if (panelToast && panelToast.dataset && panelToast.dataset.reconnecting === '1') {
          delete panelToast.dataset.reconnecting;
          if (typeof hidePanelStatusToast === 'function') {
            hidePanelStatusToast();
          } else {
            panelToast.hidden = true;
          }
        }
        if (typeof flashStatusTimer !== 'undefined' && flashStatusTimer) {
          clearTimeout(flashStatusTimer);
          flashStatusTimer = null;
        }
        if (statusPill && statusPill.textContent === statusText) {
          statusPill.textContent = typeof L === 'function'
            ? L('Готово · Синхронизировано', 'Ready · Synced')
            : 'Ready · Synced';
        }
      }
    }

    function reportPanelBackendSuccess(source = '') {
      const src = typeof source === 'string' ? source : '';
      _panelBackendConsecutiveErrors = 0;
      if (_panelReconnectingActive) {
        _panelReconnectingActive = false;
        applyPanelReconnectingIndicator(false);
      }
      if (!_initialStateHydrated && src !== 'refreshAll') {
        _initialHydrateRetryAttempt = 0;
        clearInitialHydrateRetryTimer();
        const refreshInFlight = typeof _refreshAllAbortCtrl !== 'undefined' && Boolean(_refreshAllAbortCtrl);
        if (!refreshInFlight && typeof refreshAll === 'function') {
          void refreshAll({ silent: true });
        }
      }
    }

    function reportPanelBackendFailure(err) {
      if (err && err.name === 'AbortError') return;
      _panelBackendConsecutiveErrors += 1;
      if (_panelBackendConsecutiveErrors >= PANEL_RECONNECT_ERROR_THRESHOLD && !_panelReconnectingActive) {
        _panelReconnectingActive = true;
        applyPanelReconnectingIndicator(true);
      }
    }

    function escHtml(str) {
      return escapeHtml(str === null || str === undefined ? '' : String(str));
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
      if (typeof _lastDevToolsStatus !== 'undefined') {
        _lastDevToolsStatus = null;
      }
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

    let _setupDoctorAutoCloseTimer = 0;
    let _lastHealthDoctorData = null;
    let _lastHealthDoctorLog = [];
    let _healthDoctorFixBusyAction = '';
    let _setupDoctorLoadSeq = 0;

    let _graphDebtReqSeq = 0;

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
      if (typeof renderDevToolsIndicators === 'function') {
        try { renderDevToolsIndicators(p ? p.devTools : undefined, s); } catch {}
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
