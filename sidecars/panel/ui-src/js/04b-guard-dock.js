    // =========================================================================
    // Hybrid Guard Dock (Variant B tiles in Lite + Variant C 36px rail in Full)
    // =========================================================================
    const GUARD_TABS = ['bugs', 'shield', 'instincts', 'risks', 'env'];
    let _lastGuardPulse = null;
    let _gdActiveTab = { lite: null, full: null };
    let _gdAutoOpenedBugsLite = false;
    let _gdDismissedBugsSig = '';
    let _gdAuditBusy = false;
    let _gdEvolveBusy = false;
    let _gdOpenMenu = null;
    let _gdResetEpoch = 0;
    let _gdPulseReqSeq = 0;
    let _gdDoctorFixBusyAction = '';
    let _gdDoctorFixStatus = null;
    let _gdDoctorFixClearTimer = null;

    function gdEsc(str) {
      return typeof escapeHtml === 'function'
        ? escapeHtml(str)
        : String(str == null ? '' : str)
            .replace(/&/g, '&amp;')
            .replace(/</g, '&lt;')
            .replace(/>/g, '&gt;')
            .replace(/"/g, '&quot;');
    }

    function gdSeverityRank(sev) {
      if (sev === 'err') return 3;
      if (sev === 'warn') return 2;
      if (sev === 'info') return 1;
      return 0;
    }

    function gdComputeBugsSig() {
      const list = Array.isArray(_lastNormalizedSentinelFindings) ? _lastNormalizedSentinelFindings : [];
      const wtCount = (_latestWiretapFault ? 1 : 0);
      if (list.length === 0 && wtCount === 0) return '';
      return list.length + ':' + wtCount + ':' + list.slice(0, 3).map(function (f) {
        return (f.category || '') + '@' + (f.loc || '') + '@' + (f.desc || '').slice(0, 32);
      }).join('|');
    }

    function gdGetComputedBuckets() {
      const pulse = (_lastGuardPulse && typeof _lastGuardPulse === 'object') ? _lastGuardPulse : {};
      const liveSenList = Array.isArray(_lastNormalizedSentinelFindings) ? _lastNormalizedSentinelFindings : [];
      const liveCounts = (_lastSentinelAlertCounts && typeof _lastSentinelAlertCounts === 'object')
        ? _lastSentinelAlertCounts
        : { errs: 0, warns: 0, bugbot: 0 };
      const wiretapList = (lastPayloadCache && Array.isArray(lastPayloadCache.wiretapFaults))
        ? lastPayloadCache.wiretapFaults
        : (_latestWiretapFault ? [_latestWiretapFault] : []);

      const pulseBugs = pulse.bugs && typeof pulse.bugs === 'object' ? pulse.bugs : {};
      const senTotal = Math.max(
        liveSenList.length,
        Number(liveCounts.errs || 0) + Number(liveCounts.warns || 0) + Number(liveCounts.bugbot || 0),
        Number(pulseBugs.sentinelErrors || 0) + Number(pulseBugs.sentinelWarnings || 0) + Number(pulseBugs.bugBotCount || 0)
      );
      const wtCount = Math.max(wiretapList.length, Number(pulseBugs.wiretapCount || 0));
      const bugsCount = senTotal + wtCount;
      const bugsSev = (Number(liveCounts.errs || 0) > 0 || Number(liveCounts.bugbot || 0) > 0 || Number(pulseBugs.sentinelErrors || 0) > 0 || Number(pulseBugs.bugBotCount || 0) > 0 || wtCount > 0)
        ? 'err'
        : (bugsCount > 0 ? 'warn' : 'ok');

      const sh = pulse.shield && typeof pulse.shield === 'object'
        ? pulse.shield
        : { checked: false, uninitialized: true, score: null, grade: '—', count: 0, criticalHighCount: 0, severity: 'ok', findings: [] };

      const inst = pulse.instincts && typeof pulse.instincts === 'object'
        ? pulse.instincts
        : { total: 0, readyCount: 0, count: 0, severity: 'ok', items: [] };

      const rsk = pulse.risks && typeof pulse.risks === 'object'
        ? pulse.risks
        : { cbStatus: 'CLOSED', cbRepeats: 0, cbReason: '', pitfallsCount: 0, fragileCount: 0, count: 0, severity: 'ok', pitfalls: [], fragileFiles: [] };

      const env = pulse.env && typeof pulse.env === 'object'
        ? pulse.env
        : { count: 0, severity: 'ok', doctorCount: 0, doctorScore: 100, doctorIssues: [], gatesExists: false, gatesTotal: 0, gatesUnmetCount: 0, gatesItems: [], debtTotal: 0, debtNoTriggerCount: 0, debtItems: [] };

      return {
        bugs: {
          count: bugsCount,
          severity: bugsSev,
          sentinelList: liveSenList,
          wiretapList: wiretapList,
        },
        shield: sh,
        instincts: inst,
        risks: rsk,
        env: env,
      };
    }

    function gdFormatCount(n) {
      const v = Math.max(0, Number(n || 0));
      return v > 99 ? '99+' : String(v);
    }

    function gdApplyBadge(el, count, sev) {
      if (!el) return;
      const n = Math.max(0, Number(count || 0));
      if (n > 0) {
        const toneClass = sev === 'err' ? 'is-err' : (sev === 'info' ? 'is-info' : 'is-warn');
        el.className = el.className.replace(/\bis-(?:ok|err|warn|info)\b/g, '').trim() + ' ' + toneClass;
        el.textContent = gdFormatCount(n);
      } else if (sev === 'err' || sev === 'warn') {
        const toneClass = sev === 'err' ? 'is-err' : 'is-warn';
        el.className = el.className.replace(/\bis-(?:ok|err|warn|info)\b/g, '').trim() + ' ' + toneClass;
        el.textContent = '!';
      } else {
        el.className = el.className.replace(/\bis-(?:ok|err|warn|info)\b/g, '').trim() + ' is-ok';
        el.textContent = '';
      }
    }

    function gdBuildTabTooltip(tab, buckets) {
      if (tab === 'bugs') {
        const b = buckets.bugs;
        return b.count > 0
          ? L('Баги и Дозор: находок — ' + b.count + '. Нажмите для списка и починки в 1 клик.', 'Bugs & Sentinel: ' + b.count + ' findings. Click to inspect and fix in 1 click.')
          : L('Баги и Дозор: чисто · контракты, BugBot и Wiretap без ошибок.', 'Bugs & Sentinel: clean · contracts, BugBot, and Wiretap clear.');
      }
      if (tab === 'shield') {
        const s = buckets.shield;
        if (s.uninitialized) {
          return L('Щит (AgentShield): ожидает первой проверки — нажмите для сканирования.', 'Shield (AgentShield): awaiting initial scan — click to run audit.');
        }
        if (s.checked === false || s.error) {
          return L('Щит (AgentShield): проверка не выполнена — повторите сканирование.', 'Shield (AgentShield): audit failed — retry scan.');
        }
        return s.count > 0
          ? L('Щит (AgentShield): оценка ' + s.grade + ' (' + s.score + '/100) · замечаний: ' + s.count + '.', 'Shield (AgentShield): grade ' + s.grade + ' (' + s.score + '/100) · findings: ' + s.count + '.')
          : L('Щит (AgentShield): оценка ' + s.grade + ' (' + s.score + '/100) · секреты, MCP и хуки чисты.', 'Shield (AgentShield): grade ' + s.grade + ' (' + s.score + '/100) · secrets, MCP, and hooks clean.');
      }
      if (tab === 'instincts') {
        const i = buckets.instincts;
        if (i.readyCount > 0) {
          return L('Инстинкты проекта: готовы к созданию навыка — ' + i.readyCount + ' (всего ' + i.total + ').', 'Project Instincts: ready to promote — ' + i.readyCount + ' (total ' + i.total + ').');
        }
        return i.total > 0
          ? L('Инстинкты проекта: накоплено ' + i.total + ', пока набирают уверенность.', 'Project Instincts: ' + i.total + ' tracked, building confidence.')
          : L('Инстинкты проекта: повторяющиеся паттерны появятся здесь для превращения в навыки SKILL.md.', 'Project Instincts: recurring patterns will appear here for SKILL.md promotion.');
      }
      if (tab === 'risks') {
        const r = buckets.risks;
        return r.count > 0
          ? L('Риски: грабли — ' + r.pitfallsCount + ', хрупких файлов — ' + r.fragileCount + ', Circuit Breaker: ' + r.cbStatus + '.', 'Risks: pitfalls — ' + r.pitfallsCount + ', fragile files — ' + r.fragileCount + ', Circuit Breaker: ' + r.cbStatus + '.')
          : L('Риски: граблей и хрупких файлов нет · Circuit Breaker в норме (0/3).', 'Risks: no pitfalls or fragile files · Circuit Breaker normal (0/3).');
      }
      const e = buckets.env;
      if (Boolean(e.doctorError || e.error)) {
        return L('Среда: ошибка проверки Health-Doctor — повторите проверку.', 'Environment: Health-Doctor check failed — retry check.');
      }
      return e.count > 0
        ? L('Среда: Доктор — ' + e.doctorCount + ', GATES.md — ' + e.gatesUnmetCount + ', техдолг — ' + e.debtNoTriggerCount + '.', 'Environment: Doctor — ' + e.doctorCount + ', GATES.md — ' + e.gatesUnmetCount + ', tech debt — ' + e.debtNoTriggerCount + '.')
        : L('Среда: Health-Doctor, GATES.md и техдолг shortcut: в норме.', 'Environment: Health-Doctor, GATES.md, and shortcut: debt clean.');
    }

    function syncFullGuardActivePill() {
      const container = document.getElementById('fullGuardButtons');
      const pill = document.getElementById('fullGuardActivePill');
      if (!container || !pill) return;
      const doctorBtn = document.getElementById('smartBannerDoctorBtn');
      const doctorActive = Boolean(doctorBtn && doctorBtn.classList.contains('is-active'));
      const activeBtn = doctorActive
        ? doctorBtn
        : (_gdActiveTab.full ? document.getElementById('gdFullBtn-' + _gdActiveTab.full) : null);
      if (!activeBtn || typeof activeBtn.offsetLeft !== 'number') {
        container.classList.remove('has-sliding-pill');
        pill.style.opacity = '0';
        return;
      }
      const w = activeBtn.offsetWidth || 0;
      const h = activeBtn.offsetHeight || 0;
      if (w <= 0 || h <= 0) {
        container.classList.remove('has-sliding-pill');
        pill.style.opacity = '0';
        return;
      }
      container.classList.add('has-sliding-pill');
      pill.style.width = w + 'px';
      pill.style.height = h + 'px';
      pill.style.transform = 'translate3d(' + activeBtn.offsetLeft + 'px, ' + activeBtn.offsetTop + 'px, 0)';
      pill.style.opacity = '1';
    }

    function syncFullGuardRailVisibility(hasAlertsArg, hasErrArg) {
      const wrap = document.getElementById('fullGuardRailWrap');
      if (!wrap) return;
      let hasAlerts = typeof hasAlertsArg === 'boolean' ? hasAlertsArg : wrap.classList.contains('has-guard-alerts');
      let hasErr = typeof hasErrArg === 'boolean' ? hasErrArg : wrap.classList.contains('has-guard-err');
      if (typeof hasAlertsArg !== 'boolean') {
        const buckets = gdGetComputedBuckets();
        hasAlerts = false;
        hasErr = false;
        for (let i = 0; i < GUARD_TABS.length; i++) {
          const info = buckets[GUARD_TABS[i]];
          const cnt = Number(info && info.count || 0);
          const sev = (info && info.severity) || 'ok';
          if (cnt > 0 && (sev === 'err' || sev === 'warn')) {
            hasAlerts = true;
            if (sev === 'err') hasErr = true;
          }
        }
      }
      const doctorBtn = document.getElementById('smartBannerDoctorBtn');
      const doctorOpen = Boolean(doctorBtn && doctorBtn.classList.contains('is-active'));
      const drawerOpen = Boolean(_gdActiveTab.full) || doctorOpen || Boolean(_gdAuditBusy);
      wrap.classList.toggle('has-guard-alerts', hasAlerts);
      wrap.classList.toggle('has-guard-err', hasErr);
      wrap.classList.toggle('is-drawer-open', drawerOpen);
    }

    function gdTabShortLabel(tab) {
      if (tab === 'bugs') return L('Баги', 'Bugs');
      if (tab === 'shield') return L('Щит', 'Shield');
      if (tab === 'instincts') return L('Инстинкты', 'Instincts');
      if (tab === 'risks') return L('Риски', 'Risks');
      if (tab === 'env') return L('Среда', 'Env');
      return String(tab || '');
    }

    function renderGuardDock(guardPulse) {
      if (guardPulse && typeof guardPulse === 'object') {
        _lastGuardPulse = guardPulse;
      }
      const buckets = gdGetComputedBuckets();
      let totalGuardAlerts = 0;
      let hasGuardErr = false;
      let bugsCountFallback = 0;
      let bugsSevFallback = 'ok';
      const alertBreakdown = [];

      for (let i = 0; i < GUARD_TABS.length; i++) {
        const tab = GUARD_TABS[i];
        const info = buckets[tab];
        const count = Number(info.count || 0);
        const sev = info.severity || 'ok';
        const isAlerting = count > 0 && (sev === 'err' || sev === 'warn');
        if (isAlerting) {
          totalGuardAlerts += count;
          if (sev === 'err') hasGuardErr = true;
          alertBreakdown.push(gdTabShortLabel(tab) + ' · ' + count);
        }
        if (tab === 'bugs') {
          bugsCountFallback = count;
          bugsSevFallback = sev;
        }
        const tip = gdBuildTabTooltip(tab, buckets);

        // Full Variant C rail button
        const railBtn = document.getElementById('gdFullBtn-' + tab);
        const railBadge = document.getElementById('gdFullBadge-' + tab);
        if (railBtn) {
          railBtn.classList.toggle('is-active', _gdActiveTab.full === tab);
          railBtn.classList.toggle('is-alerting', isAlerting);
          railBtn.classList.toggle('is-alert-err', isAlerting && sev === 'err');
          railBtn.setAttribute('aria-selected', _gdActiveTab.full === tab ? 'true' : 'false');
          if (typeof setTooltipTitle === 'function') setTooltipTitle(railBtn, tip);
          else railBtn.title = tip;
        }
        gdApplyBadge(railBadge, count, sev);
      }

      const badgeCount = totalGuardAlerts > 0 ? totalGuardAlerts : bugsCountFallback;
      const badgeErr = totalGuardAlerts > 0 ? hasGuardErr : (bugsSevFallback === 'err');
      const navBugsBadge = document.getElementById('fullTabBadge-bugs');
      if (navBugsBadge) {
        navBugsBadge.textContent = badgeCount > 0 ? String(badgeCount > 99 ? '99+' : badgeCount) : '';
        navBugsBadge.classList.toggle('is-visible', badgeCount > 0);
        navBugsBadge.classList.toggle('is-warn', badgeCount > 0 && !badgeErr);
        navBugsBadge.classList.toggle('is-error', badgeCount > 0 && badgeErr);
      }
      const navBugsBtn = document.getElementById('fullTabBtn-bugs');
      if (navBugsBtn) {
        navBugsBtn.classList.toggle('has-guard-alerts', badgeCount > 0);
        navBugsBtn.classList.toggle('has-guard-err', badgeCount > 0 && badgeErr);
        const navTip = badgeCount > 0
          ? (L('Баги и Дозор — есть проблемы (' + badgeCount + '): ', 'Bugs & Sentinel — ' + badgeCount + ' issue(s): ')
              + (alertBreakdown.length > 0 ? alertBreakdown.join(', ') : (gdTabShortLabel('bugs') + ' · ' + badgeCount))
              + L('. Нажмите, чтобы открыть и починить.', '. Click to inspect and fix.'))
          : L(
              'Баги и Дозор: Фоновый Дозор, снимки отката, Git-песочницы, Circuit Breaker и хрупкость файлов',
              'Bugs & Sentinel: Background Sentinel, rollback snapshots, Git sandboxes, Circuit Breaker, and file fragility'
            );
        if (typeof setTooltipTitle === 'function') setTooltipTitle(navBugsBtn, navTip);
        else navBugsBtn.title = navTip;
      }

      const instBucket = buckets.instincts || { readyCount: 0, total: 0 };
      const readyInstCount = Math.max(0, Number(instBucket.readyCount || 0));
      const totalInstCount = Math.max(0, Number(instBucket.total || 0));
      const navMemBadge = document.getElementById('fullTabBadge-memory');
      if (navMemBadge) {
        navMemBadge.textContent = readyInstCount > 0 ? String(readyInstCount > 99 ? '99+' : readyInstCount) : '';
        navMemBadge.classList.toggle('is-visible', readyInstCount > 0);
        navMemBadge.classList.toggle('is-info', readyInstCount > 0);
      }
      const navMemBtn = document.getElementById('fullTabBtn-memory');
      if (navMemBtn) {
        navMemBtn.classList.toggle('has-instincts-ready', readyInstCount > 0);
        const memTip = readyInstCount > 0
          ? L(
              'Память проекта — есть инстинкты, готовые к сохранению в навык (' + readyInstCount + ' из ' + totalInstCount + '). Откройте «База опыта → Инстинкты проекта», чтобы принять.',
              'Project Memory — ' + readyInstCount + ' instinct(s) ready to promote to a skill (of ' + totalInstCount + '). Open Experience Hub → Project Instincts to promote.'
            )
          : L(
              'Память проекта: контекст эпох, модули разведки, NVMe SQLite, реестр граблей и инстинкты',
              'Project Memory: epoch context, scout modules, NVMe SQLite, pitfalls, and instincts'
            );
        if (typeof setTooltipTitle === 'function') setTooltipTitle(navMemBtn, memTip);
        else navMemBtn.title = memTip;
      }

      // Sync Smart Chat session context pills (project + active preset)
      const ctxProjEl = document.getElementById('composerCtxProject');
      const projBadgeEl = document.getElementById('agProgressProjectBadge');
      if (ctxProjEl && projBadgeEl && projBadgeEl.textContent) {
        ctxProjEl.textContent = L('Проект: ', 'Project: ') + projBadgeEl.textContent.trim();
      }
      const ctxModeEl = document.getElementById('composerCtxMode');
      const activePresetBtn = typeof document.querySelector === 'function'
        ? document.querySelector('#unifiedPresetGroup .win-btn.active span')
        : null;
      if (ctxModeEl) {
        const modeLabel = (activePresetBtn && activePresetBtn.textContent && activePresetBtn.textContent.trim())
          ? activePresetBtn.textContent.trim()
          : L('Свой', 'Custom');
        ctxModeEl.textContent = L('Режим: ', 'Mode: ') + modeLabel;
      }

      syncFullGuardRailVisibility(totalGuardAlerts > 0, hasGuardErr);
      syncFullGuardActivePill();
      syncGuardScanButtons();
      renderGuardDrawer('full', arguments[1]);
    }

    function syncGuardScanButtons() {
      const fullBtn = document.getElementById('btnFullGuardAuditAll');
      if (fullBtn) {
        fullBtn.disabled = _gdAuditBusy || _sentinelActionBusy;
        const fullLbl = document.getElementById('btnFullGuardAuditAllLabel');
        if (fullLbl) {
          fullLbl.textContent = (_gdAuditBusy || _sentinelActionBusy)
            ? L('…', '…')
            : L('Всё', 'All');
        }
      }
    }

    function syncGuardDockFromSentinel(normalizedFindings, counts) {
      const list = Array.isArray(normalizedFindings) ? normalizedFindings : [];
      const cObj = (counts && typeof counts === 'object')
        ? counts
        : ((typeof _lastSentinelAlertCounts === 'object' && _lastSentinelAlertCounts) ? _lastSentinelAlertCounts : { errs: 0, warns: 0, bugbot: 0 });
      if (_lastGuardPulse && typeof _lastGuardPulse === 'object') {
        if (!_lastGuardPulse.bugs || typeof _lastGuardPulse.bugs !== 'object') {
          _lastGuardPulse.bugs = {};
        }
        _lastGuardPulse.bugs.sentinelErrors = Math.max(0, Number(cObj.errs || 0));
        _lastGuardPulse.bugs.sentinelWarnings = Math.max(0, Number(cObj.warns || 0));
        _lastGuardPulse.bugs.bugBotCount = Math.max(0, Number(cObj.bugbot || 0));
        if (
          typeof lastPayloadCache === 'object' &&
          lastPayloadCache &&
          Array.isArray(lastPayloadCache.wiretapFaults) &&
          lastPayloadCache.wiretapFaults.length === 0 &&
          (typeof _latestWiretapFault === 'undefined' || !_latestWiretapFault)
        ) {
          _lastGuardPulse.bugs.wiretapCount = 0;
        }
      }
      const sig = gdComputeBugsSig();
      if (list.length === 0) {
        _gdDismissedBugsSig = '';
        _gdAutoOpenedBugsLite = false;
      }
      renderGuardDock(null);
    }

    function closeAllGuardMenus() {
      _gdOpenMenu = null;
    }

    function toggleGuardMenu(_surface) {
      closeAllGuardMenus();
    }

    function toggleGuardTab(spec) {
      const parts = String(spec || '').split(':');
      const surf = 'full';
      const tab = (parts.length > 1 ? parts[1] : parts[0]) || 'bugs';
      if (GUARD_TABS.indexOf(tab) === -1) return;
      closeAllGuardMenus();

      let renderOpts = null;
      if (_gdActiveTab[surf] === tab) {
        _gdActiveTab[surf] = null;
      } else {
        _gdActiveTab[surf] = tab;
        if (
          typeof setPanelFullTab === 'function'
          && document.body
          && document.body.getAttribute('data-full-tab') !== 'bugs'
        ) {
          setPanelFullTab('bugs', { silent: true, skipAutoExpand: true, preserveScroll: false });
        }
        if (typeof closeSetupDoctor === 'function') {
          const docBox = document.getElementById('setupDoctorBox');
          const docH = (docBox && docBox.style.display !== 'none')
            ? (typeof uiMeasureLayoutHeight === 'function'
                ? uiMeasureLayoutHeight(docBox)
                : (docBox.getBoundingClientRect ? docBox.getBoundingClientRect().height : 0))
            : 0;
          if (docH > 0) renderOpts = { prevHeightOverride: docH };
          closeSetupDoctor({ immediate: true });
        }
      }
      renderGuardDock(null, renderOpts);
    }

    function closeGuardDrawer(_surface, opts) {
      _gdActiveTab.full = null;
      _gdActiveTab.lite = null;
      _gdAutoOpenedBugsLite = false;
      renderGuardDock(null, opts);
    }

    function resetGuardDockTransientState() {
      if (typeof _gdResetEpoch === 'number') _gdResetEpoch += 1;
      if (typeof _gdPulseReqSeq === 'number') _gdPulseReqSeq += 1;
      if (typeof _gdDoctorFixClearTimer !== 'undefined' && _gdDoctorFixClearTimer) {
        clearTimeout(_gdDoctorFixClearTimer);
        _gdDoctorFixClearTimer = null;
      }
      if (typeof _gdDoctorFixBusyAction !== 'undefined') _gdDoctorFixBusyAction = '';
      if (typeof _gdDoctorFixStatus !== 'undefined') _gdDoctorFixStatus = null;
      _gdAuditBusy = false;
      if (typeof _gdEvolveBusy !== 'undefined') _gdEvolveBusy = false;
      _lastGuardPulse = null;
      _gdDismissedBugsSig = '';
      _gdAutoOpenedBugsLite = false;
      _gdActiveTab = { lite: null, full: null };
      closeAllGuardMenus();
      renderGuardDock(null);
    }

    function gdMakeActionBtn(label, action, arg, extraClass, titleText, promptAttr, isDisabled) {
      return '<button type="button" class="win-btn gd-mini-btn' + (extraClass ? (' ' + extraClass) : '') + '"' +
        ' data-action="' + gdEsc(action) + '"' +
        (arg !== undefined && arg !== null && arg !== '' ? (' data-arg="' + gdEsc(arg) + '"') : '') +
        (promptAttr ? (' data-prompt="' + gdEsc(promptAttr) + '"') : '') +
        (titleText ? (' title="' + gdEsc(titleText) + '"') : '') +
        (isDisabled ? ' disabled aria-busy="true"' : '') +
        '>' + gdEsc(label) + '</button>';
    }

    function gdBuildDrawerModel(tab, surf, buckets) {
      let title = '';
      let tone = 'ok';
      let primaryBtn = '';
      let extraBtn = '';
      const rows = [];

      if (tab === 'bugs') {
        const b = buckets.bugs;
        tone = b.severity;
        title = b.count > 0
          ? L('Баги и Дозор · находок: ' + b.count, 'Bugs & Sentinel · findings: ' + b.count)
          : L('Баги и Дозор · чисто', 'Bugs & Sentinel · clean');
        if (surf === 'full' && b.sentinelList.length > 0) {
          primaryBtn = gdMakeActionBtn(L('Исправить всё', 'Fix all'), 'fixLiteSentinelFindings', '', 'is-primary-err', L('Отправить все находки на исправление в отдельный чат', 'Send all findings to a separate chat to fix'));
        } else if (b.wiretapList.length > 0 && b.sentinelList.length === 0) {
          primaryBtn = gdMakeActionBtn(L('Очистить сбои', 'Clear faults'), 'clearWiretapFaults', '', 'win-btn-danger', L('Очистить журнал сбоев Wiretap', 'Clear Wiretap fault log'));
        } else {
          primaryBtn = gdMakeActionBtn(L('Проверить', 'Scan'), 'runGuardAudit', 'bugs', 'win-btn-primary', L('Запустить проверку Фонового Дозора', 'Run Background Sentinel scan'));
        }
        if (surf === 'full') {
          extraBtn = gdMakeActionBtn(L('↓ Дозор', '↓ Sentinel'), 'jumpGuardFullSection', 'sentinelSectionCard', 'win-btn-ghost', L('Перейти к полному разделу Фонового Дозора', 'Jump to full Background Sentinel section'));
          for (let i = 0; i < Math.min(4, b.sentinelList.length); i++) {
            const sf = b.sentinelList[i];
            const tagTone = (sf.category === 'bugbot' || sf.severity === 'error' || sf.severity === 'err') ? 'tone-err' : 'tone-warn';
            const lineTxt = (sf.loc ? (sf.loc + ' — ') : '') + (sf.desc || '');
            rows.push(
              '<div class="gd-item-row">' +
                '<div class="gd-item-left"><span class="gd-item-tag ' + tagTone + '">' + gdEsc(sf.tagLabel || 'Дозор') + '</span><span class="gd-item-text" title="' + gdEsc(lineTxt) + '">' + gdEsc(lineTxt) + '</span></div>' +
                '<div class="gd-item-btns">' + gdMakeActionBtn('Fix', 'fixSentinelFindingNow', '', 'win-btn-row', L('Исправить в отдельном чате', 'Fix in a separate chat'), sf.prompt) + '</div>' +
              '</div>'
            );
          }
        }
        for (let w = 0; w < Math.min(2, b.wiretapList.length); w++) {
          const wf = b.wiretapList[w];
          if (!wf) continue;
          const wLoc = wf.file ? (wf.file + (wf.line ? ':' + wf.line : '')) : (wf.source || 'runtime');
          const wTxt = '[' + wLoc + '] ' + (wf.summary || L('Сбой процесса', 'Runtime fault'));
          const wPrompt = L('Исправь ошибку выполнения в ' + wLoc + ': ' + (wf.summary || ''), 'Fix runtime fault in ' + wLoc + ': ' + (wf.summary || ''));
          rows.push(
            '<div class="gd-item-row">' +
              '<div class="gd-item-left"><span class="gd-item-tag tone-err">Wiretap</span><span class="gd-item-text" title="' + gdEsc(wTxt) + '">' + gdEsc(wTxt) + '</span></div>' +
              '<div class="gd-item-btns">' + gdMakeActionBtn('Fix', 'fixGuardItemInChat', '', 'win-btn-row', L('Исправить ошибку в отдельном чате', 'Fix fault in separate chat'), wPrompt) + '</div>' +
            '</div>'
          );
        }
        if (b.count === 0) {
          rows.push('<div class="gd-empty-note">' + L('✓ Контракты, BugBot, SimHash-клоны и Wiretap без ошибок.', '✓ Contracts, BugBot, SimHash clones, and Wiretap are clean.') + '</div>');
        } else if (rows.length === 0) {
          rows.push('<div class="gd-empty-note">' + L('Найдено замечаний: ' + b.count + '. Нажмите «Проверить» или откройте Дозор для деталей.', 'Findings reported: ' + b.count + '. Click Scan or open Sentinel for details.') + '</div>');
        }
      } else if (tab === 'shield') {
        const s = buckets.shield;
        const shieldUninitialized = Boolean(s.uninitialized);
        const shieldFailed = !shieldUninitialized && (s.checked === false || Boolean(s.error));
        tone = shieldFailed ? 'warn' : s.severity;
        title = shieldUninitialized
          ? L('AgentShield · Не проверено', 'AgentShield · Not scanned yet')
          : shieldFailed
            ? L('AgentShield · Ошибка проверки', 'AgentShield · Audit failed')
            : L('AgentShield · Оценка ' + s.grade + ' (' + s.score + '/100)', 'AgentShield · Grade ' + s.grade + ' (' + s.score + '/100)');
        primaryBtn = s.count > 0
          ? gdMakeActionBtn(L('Исправить всё', 'Fix all'), 'fixGuardAllShieldInChat', '', 'is-primary-err', L('Отправить замечания AgentShield на исправление в отдельный чат', 'Send AgentShield issues to a separate chat'))
          : gdMakeActionBtn(L('Сканировать', 'Scan'), 'runGuardAudit', 'shield', 'win-btn-primary', L('Повторно проверить MCP, хуки и SKILL.md', 'Rescan MCP, hooks, and SKILL.md'));
        if (surf === 'full') {
          extraBtn = gdMakeActionBtn(L('↓ Щит', '↓ Shield'), 'jumpGuardFullSection', 'expertGuardrailsCard', 'win-btn-ghost', L('Перейти к разделу AgentShield', 'Jump to AgentShield section'));
        }
        const list = Array.isArray(s.findings) ? s.findings : [];
        if (shieldUninitialized && list.length === 0) {
          rows.push('<div class="gd-empty-note">' + L('Проверка AgentShield ещё не выполнялась — нажмите «Сканировать».', 'AgentShield has not scanned yet — click Scan.') + '</div>');
        } else if (shieldFailed && list.length === 0) {
          const sErrTxt = s.error
            ? String(s.error)
            : L('Проверка AgentShield не выполнена — повторите сканирование.', 'AgentShield audit failed — retry scan.');
          rows.push(
            '<div class="gd-item-row">' +
              '<div class="gd-item-left"><span class="gd-item-tag tone-warn">AgentShield</span><span class="gd-item-text" title="' + gdEsc(sErrTxt) + '">' + gdEsc(sErrTxt) + '</span></div>' +
              '<div class="gd-item-btns">' + gdMakeActionBtn(L('Сканировать', 'Scan'), 'runGuardAudit', 'shield', 'win-btn-row', L('Повторно проверить MCP, хуки и SKILL.md', 'Rescan MCP, hooks, and SKILL.md')) + '</div>' +
            '</div>'
          );
        } else if (list.length === 0) {
          rows.push('<div class="gd-empty-note">' + L('✓ Конфиги MCP, хуки и SKILL.md чисты — утечек и инъекций нет.', '✓ MCP configs, hooks, and SKILL.md are clean — no leaks or injections.') + '</div>');
        } else {
          for (let i = 0; i < Math.min(4, list.length); i++) {
            const f = list[i];
            const tCls = (f.severity === 'critical' || f.severity === 'high') ? 'tone-err' : 'tone-warn';
            const fTxt = (f.file ? (f.file + ' — ') : '') + (f.message || f.ruleId || '');
            const fPrompt = L(
              'Исправь замечание безопасности AgentShield (' + (f.ruleId || f.severity) + ') в ' + (f.file || 'конфиге проекта') + ': ' + (f.message || ''),
              'Fix AgentShield security finding (' + (f.ruleId || f.severity) + ') in ' + (f.file || 'project config') + ': ' + (f.message || '')
            );
            rows.push(
              '<div class="gd-item-row">' +
                '<div class="gd-item-left"><span class="gd-item-tag ' + tCls + '">' + gdEsc(String(f.severity || 'warn').toUpperCase()) + '</span><span class="gd-item-text" title="' + gdEsc(fTxt) + '">' + gdEsc(fTxt) + '</span></div>' +
                '<div class="gd-item-btns">' + gdMakeActionBtn('Fix', 'fixGuardItemInChat', '', 'win-btn-row', L('Исправить замечание в отдельном чате', 'Fix finding in separate chat'), fPrompt) + '</div>' +
              '</div>'
            );
          }
        }
      } else if (tab === 'instincts') {
        const inst = buckets.instincts;
        tone = inst.readyCount > 0 ? 'info' : 'ok';
        title = inst.readyCount > 0
          ? L('Инстинкты · готовы к навыку: ' + inst.readyCount, 'Instincts · ready to promote: ' + inst.readyCount)
          : L('Инстинкты проекта · всего: ' + inst.total, 'Project Instincts · total: ' + inst.total);
        const evolveBusy = Boolean(typeof _gdEvolveBusy !== 'undefined' && _gdEvolveBusy);
        if (inst.readyCount > 0) {
          primaryBtn = evolveBusy
            ? gdMakeActionBtn(L('Создаём…', 'Creating…'), 'evolveAllInstinctsFromDock', '', 'is-primary-info is-busy', L('Идёт создание навыков из готовых инстинктов', 'Promoting ready instincts to skills'), '', true)
            : gdMakeActionBtn(L('Создать все (' + inst.readyCount + ')', 'Create all (' + inst.readyCount + ')'), 'evolveAllInstinctsFromDock', '', 'is-primary-info', L('Превратить все готовые инстинкты в постоянные навыки SKILL.md в 1 клик', 'Promote all ready instincts into permanent SKILL.md skills in 1 click'));
        } else {
          primaryBtn = gdMakeActionBtn(L('Обновить', 'Refresh'), 'runGuardAudit', 'instincts', 'win-btn-primary', L('Обновить список накопленных инстинктов', 'Refresh learned project instincts'));
        }
        if (surf === 'full') {
          extraBtn = gdMakeActionBtn(L('↓ Все', '↓ All'), 'jumpGuardFullSection', 'projectInstinctsWrap', 'win-btn-ghost', L('Перейти к полному списку инстинктов', 'Jump to full instincts list'));
        }
        const items = Array.isArray(inst.items) ? inst.items : [];
        if (items.length === 0) {
          rows.push('<div class="gd-empty-note">' + L('Пока нет накопленных инстинктов — они формируются автоматически из повторяющихся правок.', 'No project instincts yet — they emerge automatically from recurring workspace patterns.') + '</div>');
        } else {
          for (let i = 0; i < Math.min(5, items.length); i++) {
            const it = items[i];
            const tagTxt = it.confidencePct + '% · x' + it.evidenceCount;
            const tagCls = it.readyForPromotion ? 'tone-info' : '';
            const promoBtn = it.readyForPromotion
              ? gdMakeActionBtn(L('+ Навык', '+ Skill'), 'promoteInstinctFromDock', it.id, 'is-primary-info', L('Сохранить инстинкт как постоянный навык SKILL.md', 'Promote instinct to permanent SKILL.md'))
              : '';
            const delBtn = gdMakeActionBtn('✕', 'deleteInstinctFromDock', it.id, 'win-btn-icon', L('Удалить инстинкт из памяти проекта', 'Delete instinct'));
            rows.push(
              '<div class="gd-item-row">' +
                '<div class="gd-item-left"><span class="gd-item-tag ' + tagCls + '">' + gdEsc(tagTxt) + '</span><span class="gd-item-text" title="' + gdEsc(it.pattern) + '">' + gdEsc(it.pattern) + '</span></div>' +
                '<div class="gd-item-btns">' + promoBtn + delBtn + '</div>' +
              '</div>'
            );
          }
        }
      } else if (tab === 'risks') {
        const r = buckets.risks;
        tone = r.severity;
        title = L('Риски · Грабли: ' + r.pitfallsCount + ' · Хрупких: ' + r.fragileCount + ' · CB ' + r.cbRepeats + '/3', 'Risks · Pitfalls: ' + r.pitfallsCount + ' · Fragile: ' + r.fragileCount + ' · CB ' + r.cbRepeats + '/3');
        if (r.cbStatus !== 'CLOSED') {
          primaryBtn = gdMakeActionBtn(L('Сбросить CB', 'Reset CB'), 'resetCircuitFromDock', '', 'is-primary-err', L('Сбросить сработавший Circuit Breaker', 'Reset tripped Circuit Breaker'));
        } else if (r.pitfallsCount > 0) {
          primaryBtn = gdMakeActionBtn(L('Очистить грабли', 'Clear pitfalls'), 'clearPitfallsFromDock', '', 'win-btn-danger', L('Очистить реестр грабель проекта', 'Clear workspace pitfall ledger'));
        } else if (r.fragileCount > 0) {
          primaryBtn = gdMakeActionBtn(L('Сброс хрупк.', 'Reset fragile'), 'resetFragilityFromDock', '', 'win-btn-caution', L('Сбросить счётчики хрупких файлов', 'Reset workspace file fragility'));
        }
        if (surf === 'full') {
          extraBtn = gdMakeActionBtn(L('↓ Грабли', '↓ Risks'), 'jumpGuardFullSection', 'intelligenceBayesianCard', 'win-btn-ghost', L('Перейти к барьерам сбоев и хрупкости', 'Jump to Fault Barriers & Fragility'));
        }
        if (r.cbStatus !== 'CLOSED') {
          rows.push(
            '<div class="gd-item-row">' +
              '<div class="gd-item-left"><span class="gd-item-tag tone-err">CB ' + gdEsc(r.cbStatus) + '</span><span class="gd-item-text" title="' + gdEsc(r.cbReason || '') + '">' + gdEsc(r.cbReason || L('Зафиксирован цикл повторных ошибок', 'Repeated error loop detected')) + '</span></div>' +
              '<div class="gd-item-btns">' + gdMakeActionBtn(L('Сброс', 'Reset'), 'resetCircuitFromDock', '', 'win-btn-row', L('Вернуть автомат в норму (0/3)', 'Reset breaker to OK (0/3)')) + '</div>' +
            '</div>'
          );
        }
        const frags = Array.isArray(r.fragileFiles) ? r.fragileFiles : [];
        for (let i = 0; i < Math.min(3, frags.length); i++) {
          const ff = frags[i];
          const fTxt = ff.file + ' (' + ff.failures + '/' + ff.runs + ')';
          rows.push(
            '<div class="gd-item-row">' +
              '<div class="gd-item-left"><span class="gd-item-tag tone-warn">' + gdEsc(ff.reliabilityPercent + '%') + '</span><span class="gd-item-text" title="' + gdEsc(fTxt) + '">' + gdEsc(fTxt) + '</span></div>' +
              '<div class="gd-item-btns">' + gdMakeActionBtn(L('Карта', 'Map'), 'openFragileInGraph', ff.file, 'win-btn-row', L('Показать хрупкий файл и его зависимости на Карте проекта', 'Inspect fragile file in Project Map')) + '</div>' +
            '</div>'
          );
        }
        const pits = Array.isArray(r.pitfalls) ? r.pitfalls : [];
        for (let j = 0; j < Math.min(3, pits.length); j++) {
          const pf = pits[j];
          const pTxt = (pf.file ? ('[' + pf.file + '] ') : '') + (pf.lesson || '');
          rows.push(
            '<div class="gd-item-row">' +
              '<div class="gd-item-left"><span class="gd-item-tag tone-warn">' + L('Грабли', 'Pitfall') + '</span><span class="gd-item-text" title="' + gdEsc(pTxt) + '">' + gdEsc(pTxt) + '</span></div>' +
            '</div>'
          );
        }
        if (rows.length === 0) {
          rows.push('<div class="gd-empty-note">' + L('✓ Граблей и хрупких файлов нет · Circuit Breaker замкнут (0/3).', '✓ No pitfalls or fragile files · Circuit Breaker closed (0/3).') + '</div>');
        }
      } else {
        const e = buckets.env;
        const envFailed = Boolean(e.doctorError || e.error);
        const docFixBusy = (typeof _gdDoctorFixBusyAction === 'string') ? _gdDoctorFixBusyAction : '';
        const docFixStatus = (typeof _gdDoctorFixStatus !== 'undefined' && _gdDoctorFixStatus && _gdDoctorFixStatus.text)
          ? _gdDoctorFixStatus
          : null;
        tone = envFailed ? (e.severity === 'err' ? 'err' : 'warn') : e.severity;
        title = envFailed
          ? L('Среда · Ошибка проверки Health-Doctor', 'Env · Health-Doctor check failed')
          : L('Среда · Доктор ' + e.doctorScore + '/100 · GATES: ' + e.gatesUnmetCount + ' · Долг: ' + e.debtNoTriggerCount, 'Env · Doctor ' + e.doctorScore + '/100 · GATES: ' + e.gatesUnmetCount + ' · Debt: ' + e.debtNoTriggerCount);
        if (envFailed) {
          primaryBtn = gdMakeActionBtn(L('Проверить', 'Check'), 'runGuardAudit', 'env', 'win-btn-primary', L('Перепроверить Health-Doctor, GATES.md и техдолг', 'Recheck Health-Doctor, GATES.md, and tech debt'));
        } else if (e.doctorCount > 0) {
          primaryBtn = docFixBusy
            ? gdMakeActionBtn(L('Чиним…', 'Fixing…'), 'runHealthDoctorFixFromDock', 'fix_all', 'is-primary-err is-busy', L('Идёт авто-исправление Health-Doctor', 'Health-Doctor auto-fix in progress'), '', true)
            : gdMakeActionBtn(L('Починить всё', 'Fix all'), 'runHealthDoctorFixFromDock', 'fix_all', 'is-primary-err', L('Автоматически исправить найденные проблемы среды (Health-Doctor)', 'Auto-fix runtime environment issues (Health-Doctor)'));
        } else if (!e.gatesExists) {
          primaryBtn = gdMakeActionBtn(L('+ GATES.md', '+ GATES.md'), 'initGatesFromDock', '', 'win-btn-primary', L('Создать шаблон обязательных проверок GATES.md', 'Create GATES.md acceptance checklist'));
        } else {
          primaryBtn = gdMakeActionBtn(L('Проверить', 'Check'), 'runGuardAudit', 'env', 'win-btn-primary', L('Перепроверить Health-Doctor, GATES.md и техдолг', 'Recheck Health-Doctor, GATES.md, and tech debt'));
        }
        if (docFixStatus) {
          const stKind = (docFixStatus.kind === 'running' || docFixStatus.kind === 'ok' || docFixStatus.kind === 'warn' || docFixStatus.kind === 'err')
            ? docFixStatus.kind
            : 'info';
          const detailsArr = Array.isArray(docFixStatus.details) ? docFixStatus.details.filter(Boolean) : [];
          const detailsHtml = detailsArr.length > 0
            ? detailsArr.map(function (line) {
                return '<div class="gd-doctor-feedback-sub">' + gdEsc(line) + '</div>';
              }).join('')
            : '';
          const closeBtnHtml = stKind !== 'running'
            ? '<button type="button" class="gd-doctor-feedback-close" data-action="clearGuardDoctorFeedback" aria-label="' + L('Скрыть уведомление', 'Dismiss notice') + '" title="' + L('Скрыть', 'Dismiss') + '">✕</button>'
            : '';
          rows.push(
            '<div class="gd-doctor-feedback is-' + stKind + '" role="status" aria-live="polite">' +
              '<span class="gd-feedback-dot" aria-hidden="true"></span>' +
              '<div class="gd-doctor-feedback-body">' +
                '<div class="gd-doctor-feedback-text">' + gdEsc(docFixStatus.text) + '</div>' +
                detailsHtml +
              '</div>' +
              closeBtnHtml +
            '</div>'
          );
        }
        let hasContentRows = false;
        const docList = Array.isArray(e.doctorIssues) ? e.doctorIssues : [];
        for (let i = 0; i < Math.min(3, docList.length); i++) {
          const di = docList[i];
          const dTxt = isRu() ? (di.titleRu || di.titleEn) : (di.titleEn || di.titleRu);
          const isRowBusy = Boolean(docFixBusy && (docFixBusy === 'fix_all' || docFixBusy === di.fixAction));
          const fixBtn = (di.canAutoFix && di.fixAction)
            ? gdMakeActionBtn(
                isRowBusy ? L('Чиним…', 'Fixing…') : L('Починить', 'Fix'),
                'runHealthDoctorFixFromDock',
                di.fixAction,
                isRowBusy ? 'win-btn-row is-busy' : 'win-btn-row',
                isRowBusy ? L('Идёт авто-исправление…', 'Auto-fix in progress…') : L('Авто-исправление в 1 клик', '1-click auto-fix'),
                '',
                Boolean(docFixBusy)
              )
            : '';
          hasContentRows = true;
          rows.push(
            '<div class="gd-item-row">' +
              '<div class="gd-item-left"><span class="gd-item-tag ' + (di.severity === 'high' ? 'tone-err' : 'tone-warn') + '">' + L('Доктор', 'Doctor') + '</span><span class="gd-item-text" title="' + gdEsc(dTxt) + '">' + gdEsc(dTxt) + '</span></div>' +
              '<div class="gd-item-btns">' + fixBtn + '</div>' +
            '</div>'
          );
        }
        const gateList = Array.isArray(e.gatesItems) ? e.gatesItems : [];
        for (let g = 0; g < Math.min(2, gateList.length); g++) {
          const gt = gateList[g] && gateList[g].text ? gateList[g].text : '';
          if (!gt) continue;
          hasContentRows = true;
          rows.push(
            '<div class="gd-item-row">' +
              '<div class="gd-item-left"><span class="gd-item-tag tone-warn">GATES</span><span class="gd-item-text" title="' + gdEsc(gt) + '">' + gdEsc(gt) + '</span></div>' +
            '</div>'
          );
        }
        const debtList = Array.isArray(e.debtItems) ? e.debtItems : [];
        for (let d = 0; d < Math.min(2, debtList.length); d++) {
          const dm = debtList[d];
          const dmTxt = (dm.file ? (dm.file + (dm.line ? ':L' + dm.line : '') + ' — ') : '') + (dm.ceiling || 'shortcut:');
          const dmPrompt = L('Разбери и закрой метку техдолга shortcut: в ' + dmTxt, 'Resolve shortcut: tech debt marker in ' + dmTxt);
          hasContentRows = true;
          rows.push(
            '<div class="gd-item-row">' +
              '<div class="gd-item-left"><span class="gd-item-tag ' + (dm.rotRisk ? 'tone-warn' : 'tone-ok') + '">' + L('Долг', 'Debt') + '</span><span class="gd-item-text" title="' + gdEsc(dmTxt) + '">' + gdEsc(dmTxt) + '</span></div>' +
              '<div class="gd-item-btns">' + gdMakeActionBtn('Fix', 'fixGuardItemInChat', '', 'win-btn-row', L('Отправить на рефакторинг в отдельный чат', 'Send to separate chat to refactor'), dmPrompt) + '</div>' +
            '</div>'
          );
        }
        if (Boolean(e.doctorError || e.error)) {
          const eErrTxt = e.error
            ? String(e.error)
            : L('Ошибка проверки Health-Doctor — повторите проверку.', 'Health-Doctor check failed — retry check.');
          hasContentRows = true;
          rows.push(
            '<div class="gd-item-row">' +
              '<div class="gd-item-left"><span class="gd-item-tag tone-warn">' + L('Доктор', 'Doctor') + '</span><span class="gd-item-text" title="' + gdEsc(eErrTxt) + '">' + gdEsc(eErrTxt) + '</span></div>' +
              '<div class="gd-item-btns">' + gdMakeActionBtn(L('Проверить', 'Check'), 'runGuardAudit', 'env', 'win-btn-row', L('Перепроверить Health-Doctor, GATES.md и техдолг', 'Recheck Health-Doctor, GATES.md, and tech debt')) + '</div>' +
            '</div>'
          );
        }
        if (!hasContentRows) {
          rows.push('<div class="gd-empty-note">' + L('✓ Службы RAM/GPU, GATES.md и техдолг shortcut: в порядке.', '✓ RAM/GPU runtime, GATES.md, and shortcut: tech debt are clean.') + '</div>');
        }
      }

      return { title: title, tone: tone, primaryBtn: primaryBtn, extraBtn: extraBtn, rows: rows };
    }

    function renderGuardDrawer(surface, opts) {
      const surf = 'full';
      const activeTab = _gdActiveTab[surf];
      const drawerEl = document.getElementById('fullGuardDrawer');
      const headEl = document.getElementById('fullGuardDrawerHead');
      const bodyEl = document.getElementById('fullGuardDrawerBody');
      if (!drawerEl || !headEl || !bodyEl) return;

      if (!activeTab) {
        drawerEl.dataset.renderedTab = '';
        if (opts && opts.immediate) {
          if (typeof cancelDisclosureAnimation === 'function') cancelDisclosureAnimation(drawerEl);
          drawerEl.style.display = 'none';
          return;
        }
        if (typeof animateDisclosurePanel === 'function') {
          animateDisclosurePanel(drawerEl, false, { duration: 200 });
        } else {
          drawerEl.style.display = 'none';
        }
        return;
      }

      const wasOpen = drawerEl.style.display !== 'none';
      const prevTab = drawerEl.dataset.renderedTab || '';
      const prevH = wasOpen
        ? (typeof uiMeasureLayoutHeight === 'function'
            ? uiMeasureLayoutHeight(drawerEl)
            : (drawerEl.getBoundingClientRect ? drawerEl.getBoundingClientRect().height : 0))
        : 0;
      const overridePrevH = opts && Number(opts.prevHeightOverride) > 0 ? Number(opts.prevHeightOverride) : 0;
      const effectivePrevH = prevH > 0 ? prevH : overridePrevH;
      const isTabSwitch = Boolean(wasOpen && prevTab && prevTab !== activeTab);

      const buckets = gdGetComputedBuckets();
      const model = gdBuildDrawerModel(activeTab, surf, buckets);
      drawerEl.className = 'gd-drawer gd-full-drawer tone-' + model.tone;
      drawerEl.dataset.renderedTab = activeTab;

      headEl.innerHTML =
        '<span class="gd-drawer-title" title="' + gdEsc(model.title) + '">' + gdEsc(model.title) + '</span>' +
        '<div class="gd-drawer-acts">' +
          model.primaryBtn +
          model.extraBtn +
          '<button type="button" class="win-btn gd-mini-btn win-btn-icon" data-action="closeGuardDrawer" data-arg="' + surf + '" aria-label="' + L('Закрыть карман', 'Close drawer') + '" title="' + L('Свернуть карман', 'Collapse drawer') + '">✕</button>' +
        '</div>';

      bodyEl.innerHTML = model.rows.join('');

      if (typeof animateDisclosurePanel === 'function') {
        animateDisclosurePanel(drawerEl, true, {
          display: 'block',
          duration: 230,
          prevHeight: effectivePrevH > 0 ? effectivePrevH : undefined
        });
        if (isTabSwitch && typeof bodyEl.animate === 'function' && !(typeof uiPrefersReducedMotion === 'function' && uiPrefersReducedMotion())) {
          const prevIdx = GUARD_TABS.indexOf(prevTab);
          const nextIdx = GUARD_TABS.indexOf(activeTab);
          const dir = prevIdx >= 0 && nextIdx >= 0 && nextIdx < prevIdx ? -1 : 1;
          try {
            bodyEl.animate(
              [
                { opacity: 0.3, transform: 'translate3d(' + (dir * 10) + 'px, 0, 0)' },
                { opacity: 1, transform: 'translate3d(0, 0, 0)' }
              ],
              { duration: 170, easing: 'cubic-bezier(0.23, 1, 0.32, 1)' }
            );
          } catch {}
        }
      } else {
        drawerEl.style.display = 'block';
      }
      if (typeof syncFullLeftRailStickyOffset === 'function') {
        syncFullLeftRailStickyOffset();
      }
    }

    async function runGuardAudit(scope) {
      if (_gdAuditBusy) return;
      const epoch = typeof _gdResetEpoch === 'number' ? _gdResetEpoch : 0;
      if (typeof invalidateInFlightTelemetryPoll === 'function') invalidateInFlightTelemetryPoll();
      if (typeof _gdPulseReqSeq === 'number') _gdPulseReqSeq += 1;
      const targetScope = (typeof scope === 'string' && scope.trim()) ? scope.trim().toLowerCase() : 'all';
      closeAllGuardMenus();
      _gdAuditBusy = true;
      syncGuardScanButtons();
      flashStatus(targetScope === 'all'
        ? L('Запускаем комплексную проверку защиты (0 тк)…', 'Running full local guard audit (0 tok)…')
        : L('Запускаем проверку контура: ' + targetScope + '…', 'Running guard check: ' + targetScope + '…'));
      try {
        const res = await panelFetch('/api/guard-audit', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({ scope: targetScope }),
        });
        if (typeof _gdResetEpoch === 'number' && epoch !== _gdResetEpoch) return;
        const data = res ? await res.json().catch(function () { return null; }) : null;
        if (typeof _gdResetEpoch === 'number' && epoch !== _gdResetEpoch) return;
        if (!res || !res.ok || !data || data.ok === false) {
          const statusSuffix = res && res.status ? (' (HTTP ' + res.status + ')') : '';
          throw new Error((data && data.error) || (L('Ошибка комплексной проверки', 'Guard audit failed') + statusSuffix));
        }
        if (typeof invalidateInFlightTelemetryPoll === 'function') invalidateInFlightTelemetryPoll();
        if (typeof _gdPulseReqSeq === 'number') _gdPulseReqSeq += 1;
        if (data.sentinel && typeof renderSentinelStatus === 'function') {
          if (lastPayloadCache) lastPayloadCache.sentinel = data.sentinel;
          renderSentinelStatus(data.sentinel, currentState);
        }
        if (data.wiretapFaults !== undefined && typeof renderWiretapAndQuota === 'function') {
          if (lastPayloadCache) lastPayloadCache.wiretapFaults = data.wiretapFaults;
          renderWiretapAndQuota(data.wiretapFaults, lastPayloadCache ? lastPayloadCache.quotaPacer : null);
        }
        if (data.guardPulse) {
          if (lastPayloadCache) lastPayloadCache.guardPulse = data.guardPulse;
          _lastGuardPulse = data.guardPulse;
          if (targetScope !== 'all' && GUARD_TABS.indexOf(targetScope) >= 0) {
            const doctorBtn = (typeof document !== 'undefined' && document.getElementById)
              ? document.getElementById('smartBannerDoctorBtn')
              : null;
            const doctorBox = (typeof document !== 'undefined' && document.getElementById)
              ? document.getElementById('setupDoctorBox')
              : null;
            const doctorOpen = Boolean(
              (doctorBtn && doctorBtn.classList && doctorBtn.classList.contains('is-active')) ||
              (doctorBox && doctorBox.style && doctorBox.style.display && doctorBox.style.display !== 'none')
            );
            if (!doctorOpen) {
              _gdActiveTab.full = targetScope;
            }
          }
          renderGuardDock(data.guardPulse);
        }
        flashStatus(L('Проверка защиты завершена ✓', 'Guard audit completed ✓'));
      } catch (err) {
        if (typeof _gdResetEpoch === 'number' && epoch !== _gdResetEpoch) return;
        console.error(err);
        flashStatus(L('Ошибка проверки защиты!', 'Guard audit error!'));
      } finally {
        if (typeof _gdResetEpoch !== 'number' || epoch === _gdResetEpoch) {
          _gdAuditBusy = false;
          syncGuardScanButtons();
        }
      }
    }

    async function refreshGuardPulseSilent(force) {
      const epoch = typeof _gdResetEpoch === 'number' ? _gdResetEpoch : 0;
      const reqSeq = (typeof _gdPulseReqSeq === 'number' ? _gdPulseReqSeq : 0) + 1;
      if (typeof _gdPulseReqSeq === 'number') _gdPulseReqSeq = reqSeq;
      try {
        const res = await panelFetch('/api/guard-pulse' + (force ? '?force=1' : ''), { method: 'GET' });
        if (typeof _gdResetEpoch === 'number' && (epoch !== _gdResetEpoch || reqSeq !== _gdPulseReqSeq)) return;
        if (!res || !res.ok) return;
        const data = await res.json().catch(function () { return null; });
        if (typeof _gdResetEpoch === 'number' && (epoch !== _gdResetEpoch || reqSeq !== _gdPulseReqSeq)) return;
        if (data && data.ok) {
          const st = typeof currentState === 'object' && currentState ? currentState : {};
          if (data.sentinel && typeof data.sentinel === 'object') {
            if (lastPayloadCache) lastPayloadCache.sentinel = data.sentinel;
            if (typeof renderSentinelStatus === 'function') {
              renderSentinelStatus(data.sentinel, st);
            } else if (typeof syncSentinelNormalizedFindings === 'function') {
              syncSentinelNormalizedFindings(data.sentinel);
            }
          }
          if (Array.isArray(data.wiretapFaults)) {
            if (lastPayloadCache) lastPayloadCache.wiretapFaults = data.wiretapFaults;
            if (typeof renderWiretapAndQuota === 'function') {
              renderWiretapAndQuota(data.wiretapFaults, null);
            }
          }
          if (data.guardPulse) {
            if (lastPayloadCache) lastPayloadCache.guardPulse = data.guardPulse;
            renderGuardDock(data.guardPulse);
          }
        }
      } catch {}
    }

    async function evolveAllInstinctsFromDock() {
      if (typeof _gdEvolveBusy !== 'undefined' && _gdEvolveBusy) return;
      const epoch = typeof _gdResetEpoch === 'number' ? _gdResetEpoch : 0;
      if (typeof _gdEvolveBusy !== 'undefined') _gdEvolveBusy = true;
      if (typeof invalidateInFlightTelemetryPoll === 'function') invalidateInFlightTelemetryPoll();
      if (typeof _gdPulseReqSeq === 'number') _gdPulseReqSeq += 1;
      if (typeof _gdActiveTab === 'object' && _gdActiveTab && _gdActiveTab.full === 'instincts' && typeof renderGuardDrawer === 'function') {
        renderGuardDrawer('full');
      }
      try {
        flashStatus(L('Создаём навыки из готовых инстинктов…', 'Promoting ready instincts to skills…'));
        const res = await panelFetch('/api/instincts/evolve-all', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: '{}',
        });
        if (typeof _gdResetEpoch === 'number' && epoch !== _gdResetEpoch) return;
        const data = res ? await res.json().catch(function () { return null; }) : null;
        if (typeof _gdResetEpoch === 'number' && epoch !== _gdResetEpoch) return;
        if (!res || !res.ok || !data || data.ok === false) {
          const statusSuffix = res && res.status ? (' (HTTP ' + res.status + ')') : '';
          throw new Error((data && data.error) || (L('Ошибка создания навыков', 'Evolution failed') + statusSuffix));
        }
        if (typeof invalidateInFlightTelemetryPoll === 'function') invalidateInFlightTelemetryPoll();
        if (typeof _gdPulseReqSeq === 'number') _gdPulseReqSeq += 1;
        if (data.items && typeof renderProjectInstinctsList === 'function') {
          renderProjectInstinctsList(data.items);
        }
        if (data.guardPulse) {
          if (lastPayloadCache) lastPayloadCache.guardPulse = data.guardPulse;
          renderGuardDock(data.guardPulse);
        } else {
          await refreshGuardPulseSilent(true);
        }
        if (typeof _gdResetEpoch === 'number' && epoch !== _gdResetEpoch) return;
        flashStatus(L('Создано навыков из инстинктов: ' + Number(data.promotedCount || 0) + ' ✓', 'Skills promoted from instincts: ' + Number(data.promotedCount || 0) + ' ✓'));
        if (typeof refreshAll === 'function') void refreshAll({ silent: true });
      } catch (err) {
        if (typeof _gdResetEpoch === 'number' && epoch !== _gdResetEpoch) return;
        flashStatus((err && err.message) || L('Не удалось создать навыки из инстинктов', 'Failed to promote ready instincts'));
      } finally {
        if (typeof _gdResetEpoch !== 'number' || epoch === _gdResetEpoch) {
          if (typeof _gdEvolveBusy !== 'undefined') _gdEvolveBusy = false;
          if (typeof _gdActiveTab === 'object' && _gdActiveTab && _gdActiveTab.full === 'instincts' && typeof renderGuardDrawer === 'function') {
            renderGuardDrawer('full');
          }
        }
      }
    }

    async function promoteInstinctFromDock(instinctId) {
      if (!instinctId) return;
      const epoch = typeof _gdResetEpoch === 'number' ? _gdResetEpoch : 0;
      if (typeof promoteInstinct === 'function') {
        await promoteInstinct(instinctId);
      }
      if (typeof _gdResetEpoch === 'number' && epoch !== _gdResetEpoch) return;
      await refreshGuardPulseSilent(true);
    }

    async function deleteInstinctFromDock(instinctId) {
      if (!instinctId) return;
      const epoch = typeof _gdResetEpoch === 'number' ? _gdResetEpoch : 0;
      if (typeof deleteInstinct === 'function') {
        await deleteInstinct(instinctId);
      }
      if (typeof _gdResetEpoch === 'number' && epoch !== _gdResetEpoch) return;
      await refreshGuardPulseSilent(true);
    }

    function fixGuardItemInChat(promptText) {
      const clean = String(promptText || '').trim();
      if (!clean) return;
      if (typeof fixSentinelFindingNow === 'function') {
        fixSentinelFindingNow(clean);
      } else if (typeof applyComposerChip === 'function') {
        applyComposerChip(clean);
      }
    }

    function fixGuardAllShieldInChat() {
      const sh = (_lastGuardPulse && _lastGuardPulse.shield) || {};
      const list = Array.isArray(sh.findings) ? sh.findings : [];
      if (list.length === 0) return;
      const lines = list.slice(0, 6).map(function (f, idx) {
        return (idx + 1) + '. [' + String(f.severity || 'warn').toUpperCase() + ' · ' + (f.ruleId || '') + '] ' + (f.file || '') + ' — ' + (f.message || '');
      });
      const prompt = isRu()
        ? ('Проверь и устрани замечания безопасности AgentShield в проекте:\n' + lines.join('\n'))
        : ('Inspect and fix these AgentShield security findings in the workspace:\n' + lines.join('\n'));
      fixGuardItemInChat(prompt);
    }

    function sendDeepStressAuditToChat() {
      closeAllGuardMenus();
      const prompt = isRu()
        ? 'Проведи глубокий стресс-аудит безопасности, гонок, утечек и контрактов проекта (deep-stress-auditor) и выдай приоритетный список исправлений.'
        : 'Run a deep stress audit (deep-stress-auditor) covering security, concurrency, leaks, and API contracts, and list prioritized fixes.';
      fixGuardItemInChat(prompt);
    }

    function gdDescribeDoctorFixAction(fixAction) {
      if (typeof describeHealthDoctorActionProgress === 'function') {
        return describeHealthDoctorActionProgress(fixAction);
      }
      const act = String(fixAction || '').trim();
      if (act === 'warm_ram_cache') return L('Прогреваем буфер In-RAM проекта…', 'Warming In-RAM workspace buffer…');
      if (act === 'start_ollama') return L('Запускаем локальный сервер Ollama…', 'Starting local Ollama server…');
      if (act === 'clean_stale_locks') return L('Удаляем зависшие lock/tmp-файлы…', 'Cleaning stale .lock/.tmp files…');
      if (act === 'prune_orphan_worktrees') return L('Очищаем сиротские git-песочницы…', 'Pruning orphaned git worktrees…');
      if (act === 'apply_vram_fallback') return L('Переключаем модель под лимит VRAM…', 'Switching model to fit VRAM cap…');
      return L('Выполняем авто-исправления Health-Doctor…', 'Running Health-Doctor auto-fixes…');
    }

    function gdFormatDoctorDetail(rawMsg) {
      if (typeof formatHealthDoctorMessage === 'function') {
        return formatHealthDoctorMessage(rawMsg);
      }
      const msg = String(rawMsg || '').trim();
      if (/daemon-offline/i.test(msg) && !/RAM-демон|RAM daemon/i.test(msg)) {
        return msg + L(' (RAM-демон не запущен — проверьте MCP ram-memory или перезапустите Antigravity)', ' (RAM daemon is offline — check ram-memory MCP or restart Antigravity)');
      }
      return msg;
    }

    function clearGuardDoctorFeedback() {
      if (_gdDoctorFixClearTimer) {
        clearTimeout(_gdDoctorFixClearTimer);
        _gdDoctorFixClearTimer = null;
      }
      _gdDoctorFixStatus = null;
      if (_gdActiveTab.full === 'env') {
        renderGuardDrawer('full');
      }
    }

    async function runHealthDoctorFixFromDock(fixAction) {
      if (_gdDoctorFixBusyAction) return;
      const act = String(fixAction || 'fix_all').trim() || 'fix_all';
      const epoch = typeof _gdResetEpoch === 'number' ? _gdResetEpoch : 0;
      if (_gdDoctorFixClearTimer) {
        clearTimeout(_gdDoctorFixClearTimer);
        _gdDoctorFixClearTimer = null;
      }
      _gdDoctorFixBusyAction = act;
      _gdDoctorFixStatus = {
        kind: 'running',
        text: gdDescribeDoctorFixAction(act),
        details: [],
      };
      if (_gdActiveTab.full === 'env') {
        renderGuardDrawer('full');
      }

      let outcome = null;
      try {
        if (typeof runHealthDoctorFix === 'function') {
          outcome = await runHealthDoctorFix(act);
        } else {
          if (typeof flashStatus === 'function') {
            flashStatus('Health-Doctor: ' + gdDescribeDoctorFixAction(act), { tone: 'running', durationMs: 22000 });
          }
          const res = await panelFetch('/api/health-doctor/fix', {
            method: 'POST',
            headers: { 'Content-Type': 'application/json' },
            body: JSON.stringify({ fixAction: act }),
          });
          if (typeof _gdResetEpoch === 'number' && epoch !== _gdResetEpoch) return;
          const data = res ? await res.json().catch(function () { return null; }) : null;
          if (typeof _gdResetEpoch === 'number' && epoch !== _gdResetEpoch) return;
          if (!res || !res.ok || !data || data.ok === false) {
            const statusSuffix = res && res.status ? (' (HTTP ' + res.status + ')') : '';
            throw new Error((data && data.error) || (L('Не удалось применить исправление Health-Doctor', 'Health-Doctor fix failed') + statusSuffix));
          }
          const logList = Array.isArray(data.log) ? data.log : [];
          const appliedCount = Number(data.applied || 0);
          const failedEntry = logList.find(function (entry) { return entry && entry.ok === false; });
          outcome = {
            ok: true,
            applied: appliedCount,
            log: logList,
            hasFailures: Boolean(failedEntry),
          };
          if (typeof flashStatus === 'function') {
            const firstEntry = failedEntry || logList.find(function (entry) { return Boolean(entry && typeof entry === 'object'); }) || null;
            const firstMsg = firstEntry
              ? gdFormatDoctorDetail(L(firstEntry.messageRu || firstEntry.messageEn || '', firstEntry.messageEn || firstEntry.messageRu || ''))
              : '';
            flashStatus(
              firstMsg
                ? ('Health-Doctor: ' + firstMsg + (failedEntry ? '' : ' ✓'))
                : L('Исправление Health-Doctor выполнено ✓', 'Health-Doctor fix completed ✓'),
              { tone: failedEntry ? (appliedCount > 0 ? 'warn' : 'err') : 'ok', durationMs: failedEntry ? 5600 : 3800 }
            );
          }
        }
      } catch (err) {
        if (typeof _gdResetEpoch === 'number' && epoch !== _gdResetEpoch) return;
        console.error(err);
        const errMsg = gdFormatDoctorDetail((err && err.message) || L('Ошибка исправления Health-Doctor', 'Health-Doctor fix error'));
        outcome = { ok: false, error: errMsg, applied: 0, log: [] };
        if (typeof flashStatus === 'function') {
          flashStatus(errMsg, { tone: 'err', durationMs: 5600 });
        }
      } finally {
        if (typeof _gdResetEpoch !== 'number' || epoch === _gdResetEpoch) {
          _gdDoctorFixBusyAction = '';
        }
      }

      if (typeof _gdResetEpoch === 'number' && epoch !== _gdResetEpoch) return;

      if (outcome && (outcome.busy || outcome.stale)) {
        _gdDoctorFixStatus = null;
        if (_gdActiveTab.full === 'env') renderGuardDrawer('full');
        return;
      }

      const logList = (outcome && Array.isArray(outcome.log)) ? outcome.log : [];
      const validLogEntries = logList.filter(function (entry) {
        return Boolean(entry && typeof entry === 'object');
      });
      const formatLogEntry = function (entry) {
        const rawTxt = L(
          entry.messageRu || entry.messageEn || entry.action || '',
          entry.messageEn || entry.messageRu || entry.action || ''
        );
        const txt = gdFormatDoctorDetail(rawTxt);
        if (!txt) return '';
        return (entry.ok === false ? '✕ ' : '✓ ') + txt;
      };
      const appliedCount = Number((outcome && outcome.applied) || 0);
      const hasFailures = Boolean(
        (outcome && outcome.hasFailures) ||
        validLogEntries.some(function (entry) { return entry.ok === false; })
      );
      const failedLines = validLogEntries
        .filter(function (entry) { return entry.ok === false; })
        .map(formatLogEntry)
        .filter(Boolean);
      const okLines = validLogEntries
        .filter(function (entry) { return entry.ok !== false; })
        .map(formatLogEntry)
        .filter(Boolean);
      const formattedLines = hasFailures ? failedLines.concat(okLines) : okLines.concat(failedLines);

      let nextKind = 'ok';
      let nextText = '';
      let nextDetails = [];
      if (!outcome || outcome.ok === false) {
        nextKind = 'err';
        nextText = '✕ ' + gdFormatDoctorDetail((outcome && outcome.error) || L('Не удалось применить исправление Health-Doctor', 'Health-Doctor fix failed'));
      } else if (hasFailures) {
        nextKind = appliedCount > 0 ? 'warn' : 'err';
        if (failedLines.length > 0) {
          nextText = failedLines[0];
          nextDetails = failedLines.slice(1).concat(okLines).slice(0, 3);
        } else {
          nextText = L('✕ Часть исправлений Health-Doctor не выполнена', '✕ Some Health-Doctor fixes failed');
          nextDetails = okLines.slice(0, 3);
        }
      } else if (formattedLines.length === 1) {
        nextKind = appliedCount > 0 ? 'ok' : 'info';
        nextText = formattedLines[0];
      } else if (formattedLines.length > 1) {
        nextKind = appliedCount > 0 ? 'ok' : 'info';
        nextText = L('✓ Выполнено исправлений: ', '✓ Fixes applied: ') + appliedCount;
        nextDetails = formattedLines.slice(0, 4);
      } else {
        nextKind = 'ok';
        nextText = L('✓ Исправление Health-Doctor выполнено', '✓ Health-Doctor fix completed');
      }

      _gdDoctorFixStatus = {
        kind: nextKind,
        text: nextText,
        details: nextDetails,
      };
      if (_gdActiveTab.full === 'env') {
        renderGuardDrawer('full');
      }
      const clearMs = (nextKind === 'err' || nextKind === 'warn') ? 18000 : 12000;
      _gdDoctorFixClearTimer = setTimeout(function () {
        _gdDoctorFixClearTimer = null;
        if (_gdDoctorFixBusyAction) return;
        _gdDoctorFixStatus = null;
        if (_gdActiveTab.full === 'env') renderGuardDrawer('full');
      }, clearMs);

      await refreshGuardPulseSilent(true);
    }

    async function clearPitfallsFromDock() {
      const epoch = typeof _gdResetEpoch === 'number' ? _gdResetEpoch : 0;
      if (typeof clearPitfalls === 'function') {
        await clearPitfalls();
      }
      if (typeof _gdResetEpoch === 'number' && epoch !== _gdResetEpoch) return;
      await refreshGuardPulseSilent(true);
    }

    async function resetFragilityFromDock() {
      const epoch = typeof _gdResetEpoch === 'number' ? _gdResetEpoch : 0;
      if (typeof resetWorkspaceFragility === 'function') {
        await resetWorkspaceFragility();
      }
      if (typeof _gdResetEpoch === 'number' && epoch !== _gdResetEpoch) return;
      await refreshGuardPulseSilent(true);
    }

    async function resetCircuitFromDock() {
      const epoch = typeof _gdResetEpoch === 'number' ? _gdResetEpoch : 0;
      if (typeof resetCircuitBreaker === 'function') {
        await resetCircuitBreaker();
      }
      if (typeof _gdResetEpoch === 'number' && epoch !== _gdResetEpoch) return;
      await refreshGuardPulseSilent(true);
    }

    async function initGatesFromDock() {
      const epoch = typeof _gdResetEpoch === 'number' ? _gdResetEpoch : 0;
      if (typeof initGatesMd === 'function') {
        await initGatesMd();
      }
      if (typeof _gdResetEpoch === 'number' && epoch !== _gdResetEpoch) return;
      await refreshGuardPulseSilent(true);
    }

    function jumpGuardFullSection(targetId) {
      if (!targetId) return;
      if (typeof jumpToPanelSection === 'function') {
        jumpToPanelSection(targetId);
        return;
      }
      const el = document.getElementById(targetId);
      if (!el) return;
      const spoiler = el.closest ? el.closest('details') : null;
      if (spoiler && !spoiler.open) {
        spoiler.open = true;
      }
      if (el.classList && el.classList.contains('is-collapsed') && typeof togglePanelCardCollapse === 'function') {
        togglePanelCardCollapse(targetId);
      }
      if (typeof flushVisibleBlockRenders === 'function') flushVisibleBlockRenders();
      if (typeof maybeLoadMissingSectionsForBlock === 'function') maybeLoadMissingSectionsForBlock(targetId);
      if (typeof el.scrollIntoView === 'function') {
        el.scrollIntoView({ behavior: 'smooth', block: 'center' });
      }
    }

    function openFragileInGraph(filePath) {
      if (typeof openProjectGraphModal === 'function') {
        const cleanFocus = typeof filePath === 'string'
          ? filePath.trim().replace(/\\/g, '/').replace(/^\.\//, '')
          : '';
        void openProjectGraphModal(cleanFocus ? { focusFile: cleanFocus } : undefined);
      }
    }

    document.addEventListener('click', function (ev) {
      if (!_gdOpenMenu) return;
      const wrap = ev.target && ev.target.closest ? ev.target.closest('[data-gd-menu-wrap]') : null;
      if (!wrap) closeAllGuardMenus();
    });

    document.addEventListener('keydown', function (ev) {
      if (ev.key === 'Escape' && _gdOpenMenu) {
        closeAllGuardMenus();
      }
    });
