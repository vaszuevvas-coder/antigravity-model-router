    let _sentinelActionBusy = false;
    let _sentinelOpSeq = 0;
    let _sentinelBusyOpSeq = 0;
    let _wiretapOpSeq = 0;
    let _lastNormalizedSentinelFindings = [];
    let _lastSentinelAlertCounts = { errs: 0, warns: 0, bugbot: 0 };
    let _lastDevToolsStatus = null;

    function getSentinelWsEpoch() {
      if (typeof getWsEpochSafe === 'function') return getWsEpochSafe();
      return typeof getPanelWorkspaceEpoch === 'function' ? getPanelWorkspaceEpoch() : 0;
    }

    function isSentinelOpCurrent(opSeq, wsEpoch) {
      return opSeq === _sentinelOpSeq && wsEpoch === getSentinelWsEpoch();
    }

    function isWiretapOpCurrent(opSeq, wsEpoch) {
      return opSeq === _wiretapOpSeq && wsEpoch === getSentinelWsEpoch();
    }

    function releaseSentinelBusy(opSeq) {
      if (_sentinelBusyOpSeq === opSeq) {
        _sentinelBusyOpSeq = 0;
        _sentinelActionBusy = false;
      }
    }

    // Hybrid A+B+C UI motion helpers (Vaul easing + sliding pill + GPU WAAPI FLIP)
    function uiPrefersReducedMotion() {
      return typeof window !== 'undefined' &&
        typeof window.matchMedia === 'function' &&
        window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    }

    function uiCanAnimateEl(el) {
      return Boolean(el && typeof el.animate === 'function' && !uiPrefersReducedMotion());
    }

    function uiGetElementZoom(el) {
      if (el && typeof el.currentCSSZoom === 'number' && Number.isFinite(el.currentCSSZoom) && el.currentCSSZoom > 0.25) {
        return el.currentCSSZoom;
      }
      if (typeof document !== 'undefined' && el) {
        const shell = document.querySelector('.lg-shell');
        if (shell && (shell === el || (typeof shell.contains === 'function' && shell.contains(el)))) {
          if (typeof getComputedStyle === 'function') {
            const z = parseFloat(getComputedStyle(shell).zoom);
            if (Number.isFinite(z) && z > 0.25) return z;
          }
          if (typeof getComputedStyle === 'function' && document.documentElement) {
            const scaleVar = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--panel-ui-scale'));
            if (Number.isFinite(scaleVar) && scaleVar > 0.25) return scaleVar;
          }
        }
      }
      return 1;
    }

    function uiMeasureLayoutHeight(el) {
      if (!el) return 0;
      if (typeof getComputedStyle === 'function') {
        try {
          const cs = getComputedStyle(el);
          if (cs && cs.boxSizing === 'border-box') {
            const csH = parseFloat(cs.height);
            if (Number.isFinite(csH) && csH > 0) return csH;
          }
        } catch {}
      }
      const rect = typeof el.getBoundingClientRect === 'function' ? el.getBoundingClientRect() : null;
      if (rect && rect.height > 0) {
        return rect.height / uiGetElementZoom(el);
      }
      return Number(el.offsetHeight || el.scrollHeight || 0);
    }

    function uiCaptureBaseInlineOverflow(el) {
      if (!el || !el.style || el._uiBaseInlineOverflow) return;
      el._uiBaseInlineOverflow = {
        overflow: el.style.overflow || '',
        overflowX: el.style.overflowX || '',
        overflowY: el.style.overflowY || '',
      };
    }

    function uiRestoreBaseInlineOverflow(el) {
      if (!el || !el.style) return;
      const base = el._uiBaseInlineOverflow;
      if (!base) {
        el.style.overflow = '';
        return;
      }
      el.style.overflow = base.overflow;
      if (!base.overflow) {
        el.style.overflowX = base.overflowX;
        el.style.overflowY = base.overflowY;
      }
    }

    function cancelDisclosureAnimation(el) {
      if (!el) return;
      uiCaptureBaseInlineOverflow(el);
      el._uiDiscSeq = (el._uiDiscSeq || 0) + 1;
      if (el._uiDiscAnim) {
        try { el._uiDiscAnim.cancel(); } catch {}
        el._uiDiscAnim = null;
      }
      uiRestoreBaseInlineOverflow(el);
    }

    function captureUiFlipPositions() {
      if (uiPrefersReducedMotion() || typeof document === 'undefined') return null;
      const map = [];
      const nodes = document.querySelectorAll('#fullGuardRailWrap, #fullWorkspaceShell .lg-card, #fullWorkspaceShell .expert-spoiler');
      for (let i = 0; i < nodes.length && map.length < 18; i++) {
        const node = nodes[i];
        if (!node || typeof node.getBoundingClientRect !== 'function') continue;
        const r = node.getBoundingClientRect();
        if (r.height > 0 && r.width > 0) {
          map.push([node, r.top]);
        }
      }
      return map.length > 0 ? map : null;
    }

    function playUiFlipPositions(captured, durationMs) {
      if (!captured || uiPrefersReducedMotion()) return;
      const dur = durationMs || 260;
      for (let i = 0; i < captured.length; i++) {
        const node = captured[i][0];
        const oldTop = captured[i][1];
        if (!node || !node.isConnected || typeof node.animate !== 'function') continue;
        const newTop = node.getBoundingClientRect().top;
        const zoom = uiGetElementZoom(node);
        const dy = (oldTop - newTop) / zoom;
        if (Math.abs(dy) < 1) continue;
        const clampedDy = Math.max(-220, Math.min(220, dy));
        try {
          node.animate(
            [
              { transform: 'translate3d(0, ' + clampedDy.toFixed(1) + 'px, 0)' },
              { transform: 'translate3d(0, 0, 0)' }
            ],
            { duration: dur, easing: 'cubic-bezier(0.2, 0, 0, 1)' }
          );
        } catch {}
      }
    }

    function animateDisclosurePanel(el, shouldOpen, opts) {
      if (!el) return;
      uiCaptureBaseInlineOverflow(el);
      const options = opts || {};
      const displayValue = options.display || 'block';
      const dur = Number(options.duration || (shouldOpen ? 240 : 200));
      const seq = (el._uiDiscSeq || 0) + 1;
      el._uiDiscSeq = seq;
      let inFlightSnap = null;
      if (el._uiDiscAnim) {
        const inFlightH = uiMeasureLayoutHeight(el);
        const inFlightCs = typeof getComputedStyle === 'function' ? getComputedStyle(el) : null;
        if (inFlightH > 0) {
          inFlightSnap = {
            h: inFlightH,
            opacity: inFlightCs ? inFlightCs.opacity : '1',
            pt: inFlightCs ? inFlightCs.paddingTop : '0px',
            pb: inFlightCs ? inFlightCs.paddingBottom : '0px',
            mt: inFlightCs ? inFlightCs.marginTop : '0px',
            mb: inFlightCs ? inFlightCs.marginBottom : '0px',
            btw: inFlightCs ? inFlightCs.borderTopWidth : '0px',
            bbw: inFlightCs ? inFlightCs.borderBottomWidth : '0px',
          };
        }
        try { el._uiDiscAnim.cancel(); } catch {}
        el._uiDiscAnim = null;
      }

      if (shouldOpen) {
        const wasHidden = el.style.display === 'none' || el.hidden || (typeof getComputedStyle === 'function' && getComputedStyle(el).display === 'none');
        const prevH = wasHidden ? 0 : uiMeasureLayoutHeight(el);
        el.hidden = false;
        el.style.display = displayValue;
        uiRestoreBaseInlineOverflow(el);
        if (!uiCanAnimateEl(el)) return;
        const targetH = uiMeasureLayoutHeight(el);
        if (targetH <= 0) return;

        if (inFlightSnap && inFlightSnap.h > 0) {
          const csOpen = typeof getComputedStyle === 'function' ? getComputedStyle(el) : null;
          const pt = csOpen ? csOpen.paddingTop : '0px';
          const pb = csOpen ? csOpen.paddingBottom : '0px';
          const mt = csOpen ? csOpen.marginTop : '0px';
          const mb = csOpen ? csOpen.marginBottom : '0px';
          const btw = csOpen ? csOpen.borderTopWidth : '0px';
          const bbw = csOpen ? csOpen.borderBottomWidth : '0px';
          el.style.overflow = 'hidden';
          try {
            const anim = el.animate(
              [
                { height: inFlightSnap.h + 'px', opacity: inFlightSnap.opacity, paddingTop: inFlightSnap.pt, paddingBottom: inFlightSnap.pb, marginTop: inFlightSnap.mt, marginBottom: inFlightSnap.mb, borderTopWidth: inFlightSnap.btw, borderBottomWidth: inFlightSnap.bbw, transform: 'translate3d(0, -2px, 0) scale(0.995)' },
                { height: targetH + 'px', opacity: 1, paddingTop: pt, paddingBottom: pb, marginTop: mt, marginBottom: mb, borderTopWidth: btw, borderBottomWidth: bbw, transform: 'translate3d(0, 0, 0) scale(1)' }
              ],
              { duration: dur, easing: 'cubic-bezier(0.32, 0.72, 0, 1)' }
            );
            el._uiDiscAnim = anim;
            anim.onfinish = function () {
              if (el._uiDiscSeq !== seq) return;
              el._uiDiscAnim = null;
              uiRestoreBaseInlineOverflow(el);
              if (typeof syncFullLeftRailStickyOffset === 'function') syncFullLeftRailStickyOffset();
            };
          } catch {
            uiRestoreBaseInlineOverflow(el);
          }
        } else if (wasHidden && typeof options.prevHeight === 'number' && options.prevHeight > 0) {
          el.style.overflow = 'hidden';
          try {
            const anim = el.animate(
              [
                { height: options.prevHeight + 'px', opacity: 0.72 },
                { height: targetH + 'px', opacity: 1 }
              ],
              { duration: dur, easing: 'cubic-bezier(0.32, 0.72, 0, 1)' }
            );
            el._uiDiscAnim = anim;
            anim.onfinish = function () {
              if (el._uiDiscSeq !== seq) return;
              el._uiDiscAnim = null;
              uiRestoreBaseInlineOverflow(el);
              if (typeof syncFullLeftRailStickyOffset === 'function') syncFullLeftRailStickyOffset();
            };
          } catch {
            uiRestoreBaseInlineOverflow(el);
          }
        } else if (wasHidden || prevH <= 0) {
          const csOpen = typeof getComputedStyle === 'function' ? getComputedStyle(el) : null;
          const pt = csOpen ? csOpen.paddingTop : '0px';
          const pb = csOpen ? csOpen.paddingBottom : '0px';
          const mt = csOpen ? csOpen.marginTop : '0px';
          const mb = csOpen ? csOpen.marginBottom : '0px';
          const btw = csOpen ? csOpen.borderTopWidth : '0px';
          const bbw = csOpen ? csOpen.borderBottomWidth : '0px';
          el.style.overflow = 'hidden';
          try {
            const anim = el.animate(
              [
                { height: '0px', opacity: 0, paddingTop: '0px', paddingBottom: '0px', marginTop: '0px', marginBottom: '0px', borderTopWidth: '0px', borderBottomWidth: '0px', transform: 'translate3d(0, -4px, 0) scale(0.99)' },
                { height: targetH + 'px', opacity: 1, paddingTop: pt, paddingBottom: pb, marginTop: mt, marginBottom: mb, borderTopWidth: btw, borderBottomWidth: bbw, transform: 'translate3d(0, 0, 0) scale(1)' }
              ],
              { duration: dur, easing: 'cubic-bezier(0.32, 0.72, 0, 1)' }
            );
            el._uiDiscAnim = anim;
            anim.onfinish = function () {
              if (el._uiDiscSeq !== seq) return;
              el._uiDiscAnim = null;
              uiRestoreBaseInlineOverflow(el);
              if (typeof syncFullLeftRailStickyOffset === 'function') syncFullLeftRailStickyOffset();
            };
          } catch {
            uiRestoreBaseInlineOverflow(el);
          }
        } else if (typeof options.prevHeight === 'number' && Math.abs(targetH - options.prevHeight) > 1) {
          el.style.overflow = 'hidden';
          try {
            const anim = el.animate(
              [{ height: options.prevHeight + 'px' }, { height: targetH + 'px' }],
              { duration: 210, easing: 'cubic-bezier(0.32, 0.72, 0, 1)' }
            );
            el._uiDiscAnim = anim;
            anim.onfinish = function () {
              if (el._uiDiscSeq !== seq) return;
              el._uiDiscAnim = null;
              uiRestoreBaseInlineOverflow(el);
              if (typeof syncFullLeftRailStickyOffset === 'function') syncFullLeftRailStickyOffset();
            };
          } catch {
            uiRestoreBaseInlineOverflow(el);
          }
        }
        return;
      }

      // Close flow: synchronous in JSDOM / zero-height / reduced motion, smooth collapse in browser
      const curH = (inFlightSnap && inFlightSnap.h > 0) ? inFlightSnap.h : uiMeasureLayoutHeight(el);
      if (!uiCanAnimateEl(el) || curH <= 0 || el.style.display === 'none') {
        el.style.display = 'none';
        uiRestoreBaseInlineOverflow(el);
        if (typeof options.onClosed === 'function') options.onClosed();
        return;
      }

      const cs = typeof getComputedStyle === 'function' ? getComputedStyle(el) : null;
      const startOpacity = (inFlightSnap && inFlightSnap.opacity) ? inFlightSnap.opacity : 1;
      const pt = (inFlightSnap && inFlightSnap.pt) ? inFlightSnap.pt : (cs ? cs.paddingTop : '0px');
      const pb = (inFlightSnap && inFlightSnap.pb) ? inFlightSnap.pb : (cs ? cs.paddingBottom : '0px');
      const mt = (inFlightSnap && inFlightSnap.mt) ? inFlightSnap.mt : (cs ? cs.marginTop : '0px');
      const mb = (inFlightSnap && inFlightSnap.mb) ? inFlightSnap.mb : (cs ? cs.marginBottom : '0px');
      const btw = (inFlightSnap && inFlightSnap.btw) ? inFlightSnap.btw : (cs ? cs.borderTopWidth : '0px');
      const bbw = (inFlightSnap && inFlightSnap.bbw) ? inFlightSnap.bbw : (cs ? cs.borderBottomWidth : '0px');
      el.style.overflow = 'hidden';
      try {
        const anim = el.animate(
          [
            { height: curH + 'px', opacity: startOpacity, paddingTop: pt, paddingBottom: pb, marginTop: mt, marginBottom: mb, borderTopWidth: btw, borderBottomWidth: bbw, transform: 'translate3d(0, 0, 0) scale(1)' },
            { height: '0px', opacity: 0, paddingTop: '0px', paddingBottom: '0px', marginTop: '0px', marginBottom: '0px', borderTopWidth: '0px', borderBottomWidth: '0px', transform: 'translate3d(0, -4px, 0) scale(0.985)' }
          ],
          { duration: dur, easing: 'cubic-bezier(0.32, 0.72, 0, 1)' }
        );
        el._uiDiscAnim = anim;
        anim.onfinish = function () {
          if (el._uiDiscSeq !== seq) return;
          el._uiDiscAnim = null;
          el.style.display = 'none';
          uiRestoreBaseInlineOverflow(el);
          if (typeof syncFullLeftRailStickyOffset === 'function') syncFullLeftRailStickyOffset();
          if (typeof options.onClosed === 'function') options.onClosed();
        };
      } catch {
        el.style.display = 'none';
        uiRestoreBaseInlineOverflow(el);
        if (typeof options.onClosed === 'function') options.onClosed();
      }
    }

    function animateModalOverlayState(overlay, shouldOpen, opts) {
      if (!overlay) return;
      const options = opts || {};
      const useVisibleClass = Boolean(options.useVisibleClass);
      const displayValue = options.display || 'flex';
      const cardEl = options.cardSelector ? overlay.querySelector(options.cardSelector) : overlay;
      const seq = (overlay._uiModalSeq || 0) + 1;
      overlay._uiModalSeq = seq;
      if (overlay._uiModalAnim) {
        try { overlay._uiModalAnim.cancel(); } catch {}
        overlay._uiModalAnim = null;
      }

      if (shouldOpen) {
        if (useVisibleClass) overlay.classList.add('visible');
        else overlay.style.display = displayValue;
        if (!uiCanAnimateEl(overlay)) return;
        try {
          overlay._uiModalAnim = overlay.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 170, easing: 'ease-out' });
          if (cardEl && cardEl !== overlay && typeof cardEl.animate === 'function') {
            cardEl.animate(
              [
                { opacity: 0, transform: 'scale(0.95) translate3d(0, 8px, 0)' },
                { opacity: 1, transform: 'scale(1) translate3d(0, 0, 0)' }
              ],
              { duration: 240, easing: 'cubic-bezier(0.34, 1.32, 0.64, 1)' }
            );
          }
        } catch {}
        return;
      }

      const rect = overlay.getBoundingClientRect ? overlay.getBoundingClientRect() : null;
      if (!uiCanAnimateEl(overlay) || !rect || rect.height <= 0) {
        if (useVisibleClass) overlay.classList.remove('visible');
        else overlay.style.display = 'none';
        return;
      }
      try {
        if (cardEl && cardEl !== overlay && typeof cardEl.animate === 'function') {
          cardEl.animate(
            [
              { opacity: 1, transform: 'scale(1) translate3d(0, 0, 0)' },
              { opacity: 0, transform: 'scale(0.96) translate3d(0, 6px, 0)' }
            ],
            { duration: 170, easing: 'cubic-bezier(0.32, 0.72, 0, 1)' }
          );
        }
        const anim = overlay.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 170, easing: 'ease-out' });
        overlay._uiModalAnim = anim;
        anim.onfinish = function () {
          if (overlay._uiModalSeq !== seq) return;
          overlay._uiModalAnim = null;
          if (useVisibleClass) overlay.classList.remove('visible');
          else overlay.style.display = 'none';
        };
      } catch {
        if (useVisibleClass) overlay.classList.remove('visible');
        else overlay.style.display = 'none';
      }
    }

    function syncSentinelCheckboxes(s) {
      const st = s || {};
      const chkEn = document.getElementById('chk-sentinelEnabled');
      if (chkEn) chkEn.checked = st.sentinelEnabled !== false;
      const chkSg = document.getElementById('chk-sentinelShadowGuard');
      if (chkSg) chkSg.checked = st.sentinelShadowGuard !== false;
      const chkBb = document.getElementById('chk-sentinelLocalBugBot');
      if (chkBb) chkBb.checked = st.sentinelLocalBugBot !== false;
      const chkSc = document.getElementById('chk-sentinelSymbolCards');
      if (chkSc) chkSc.checked = st.sentinelSymbolCards !== false;
      const chkSw = document.getElementById('chk-sentinelSpeculativeWarm');
      if (chkSw) chkSw.checked = st.sentinelSpeculativeWarm !== false;
      const chkSt = document.getElementById('chk-sentinelShadowTests');
      if (chkSt) chkSt.checked = Boolean(st.sentinelShadowTests);
      const chkLsp = document.getElementById('chk-lspBridgeEnabled');
      if (chkLsp) chkLsp.checked = st.lspBridgeEnabled !== false;
      const chkSql = document.getElementById('chk-sqliteKnowledgeEnabled');
      if (chkSql) chkSql.checked = st.sqliteKnowledgeEnabled !== false;
      if (typeof applyHookProfileOverridesToUi === 'function') {
        applyHookProfileOverridesToUi(st.hookProfile || 'standard', st);
      }
      const badgeEl = document.getElementById('sentinelLiveBadge');
      if (badgeEl) {
        if (st.sentinelEnabled === false) {
          badgeEl.className = 'sentinel-live-badge is-off';
          badgeEl.textContent = L('Выключен', 'Off');
          badgeEl.title = L('Фоновый Дозор отключён в настройках', 'Background Sentinel is disabled in settings');
        } else if (badgeEl.classList.contains('is-off')) {
          badgeEl.className = 'sentinel-live-badge is-idle';
          badgeEl.textContent = L('Ожидание простоя', 'Waiting for idle');
          badgeEl.title = L('Фоновый Дозор дежурит и ждёт паузы в работе', 'Background Sentinel is standing by for idle pauses');
        }
      }
    }

    function normalizeSentinelFindingEntry(rawItem, category) {
      if (!rawItem) return null;
      let loc = '';
      let desc = '';
      let prompt = '';
      if (typeof rawItem === 'string') {
        desc = rawItem.trim();
      } else if (typeof rawItem === 'object') {
        const fileStr = String(rawItem.file || rawItem.filePath || rawItem.sourceFile || '').trim();
        const partnerStr = String(rawItem.partnerFile || rawItem.partner || rawItem.coupledFile || rawItem.targetFile || '').trim();
        const lineNum = Number(rawItem.line || rawItem.startLine || 0);
        const targetLineNum = Number(rawItem.targetLine || 0);
        const lineHintStr = String(rawItem.lineHint || '').trim();
        if (category === 'clone' && fileStr && partnerStr) {
          const leftSym = rawItem.symbol ? ('#' + rawItem.symbol) : '';
          const rightSym = rawItem.targetSymbol ? ('#' + rawItem.targetSymbol) : '';
          const leftLine = lineNum > 0 ? (':L' + lineNum) : '';
          const rightLine = targetLineNum > 0 ? (':L' + targetLineNum) : '';
          loc = fileStr + leftSym + leftLine + ' ↔ ' + partnerStr + rightSym + rightLine;
        } else if (fileStr && partnerStr) {
          loc = fileStr + ' ↔ ' + partnerStr;
        } else if (fileStr) {
          if (lineNum > 0) {
            loc = fileStr + ':L' + lineNum;
          } else if (lineHintStr) {
            loc = fileStr + ' (' + lineHintStr + ')';
          } else {
            loc = fileStr;
          }
        } else if (lineHintStr) {
          loc = lineHintStr;
        }
        const rawDescRu = rawItem.issueRu || rawItem.detailRu || rawItem.detail || rawItem.message || rawItem.summary || rawItem.title || rawItem.reason || rawItem.suggestion || '';
        const rawDescEn = rawItem.issueEn || rawItem.detailEn || rawItem.detail || rawItem.messageEn || rawItem.message || rawItem.summaryEn || rawItem.summary || rawItem.title || rawItem.reason || rawItem.suggestion || '';
        desc = String(
          (isRu() ? (rawDescRu || rawDescEn) : (rawDescEn || rawDescRu)) ||
          (rawItem.symbol ? (L('Символ ', 'Symbol ') + rawItem.symbol + (rawItem.type ? (' (' + rawItem.type + ')') : '')) : '')
        ).trim();
        if (!desc && loc) {
          desc = category === 'cochange'
            ? L('Связанный файл не обновлён в текущем наборе правок', 'Co-changed file was not updated in the current edit set')
            : L('Обнаружено нарушение контракта', 'Contract violation detected');
        }
        const rawPromptRu = rawItem.fixPromptRu || rawItem.prompt || '';
        const rawPromptEn = rawItem.fixPromptEn || rawItem.prompt || '';
        const customPrompt = String(isRu() ? (rawPromptRu || rawPromptEn) : (rawPromptEn || rawPromptRu)).trim();
        if (customPrompt) {
          prompt = customPrompt;
        }
      }
      if (!desc && !loc) return null;
      const tagLabel = category === 'bugbot'
        ? 'BugBot'
        : (category === 'cochange' ? 'Co-Change' : (category === 'clone' ? L('Клон', 'Clone') : L('Контракт', 'Contract')));
      const tagClass = category === 'bugbot'
        ? 'tag-bugbot'
        : (category === 'cochange' || category === 'clone' ? 'tag-cochange' : 'tag-contract');
      if (!prompt) {
        prompt = isRu()
          ? ('Проверь находку Фонового Дозора (' + tagLabel + ')' + (loc ? (' в ' + loc) : '') + ': ' + desc + '. Предложи или внеси точечное исправление.')
          : ('Inspect Background Sentinel finding (' + tagLabel + ')' + (loc ? (' in ' + loc) : '') + ': ' + desc + '. Suggest or apply a targeted fix.');
      }
      const severityStr = typeof rawItem === 'object' && rawItem && rawItem.severity
        ? String(rawItem.severity).trim().toLowerCase()
        : (category === 'bugbot' ? 'err' : 'warn');
      return {
        category: category,
        severity: severityStr,
        tagLabel: tagLabel,
        tagClass: tagClass,
        loc: loc,
        desc: desc,
        prompt: prompt,
      };
    }

    let _sentinelFixCooldownUntil = 0;
    let _sentinelFixCooldownTimer = null;
    let _sentinelFixNoticeTimer = null;

    function syncSentinelNormalizedFindings(sentinelData) {
      const sen = (sentinelData && typeof sentinelData === 'object') ? sentinelData : {};
      const sg = (sen.shadowGuard && typeof sen.shadowGuard === 'object') ? sen.shadowGuard : {};
      const bb = (sen.bugBot && typeof sen.bugBot === 'object') ? sen.bugBot : {};
      const rawIssues = Array.isArray(sg.issues) ? sg.issues : [];
      const rawCoChange = Array.isArray(sg.coChangeAlerts) ? sg.coChangeAlerts : [];
      const rawClones = Array.isArray(sg.clonePairs) ? sg.clonePairs : [];
      const rawBugBot = Array.isArray(bb.findings) ? bb.findings : [];

      const errCount = Math.max(0, Number(sg.errorCount || 0));
      const warnCount = Math.max(0, Number(sg.warnCount || 0)) + (Number(sg.warnCount || 0) === 0 ? Math.max(0, Number(sg.cloneCount || 0)) : 0);
      const hasContractAlerts = !(errCount === 0 && warnCount === 0 && rawIssues.length === 0 && rawCoChange.length === 0);
      const shownWarns = hasContractAlerts ? Math.max(warnCount, rawCoChange.length) : 0;
      const shownErrs = hasContractAlerts
        ? Math.max(errCount, rawIssues.length > 0 && shownWarns === 0 ? rawIssues.length : errCount)
        : 0;
      const bbCount = Math.max(0, Number(bb.findingsCount || 0), rawBugBot.length);

      const normalizedFindings = [];
      for (let i = 0; i < rawIssues.length && normalizedFindings.length < 18; i++) {
        const item = normalizeSentinelFindingEntry(rawIssues[i], 'contract');
        if (item) normalizedFindings.push(item);
      }
      for (let i = 0; i < rawCoChange.length && normalizedFindings.length < 18; i++) {
        const item = normalizeSentinelFindingEntry(rawCoChange[i], 'cochange');
        if (item) normalizedFindings.push(item);
      }
      for (let i = 0; i < rawBugBot.length && normalizedFindings.length < 18; i++) {
        const item = normalizeSentinelFindingEntry(rawBugBot[i], 'bugbot');
        if (item) normalizedFindings.push(item);
      }
      for (let i = 0; i < rawClones.length && normalizedFindings.length < 18; i++) {
        const item = normalizeSentinelFindingEntry(rawClones[i], 'clone');
        if (item) normalizedFindings.push(item);
      }

      const rawCloneCount = Math.max(0, Number(sg.cloneCount || 0));
      const onlyClones = rawCloneCount > 0 && errCount === 0 && Number(sg.warnCount || 0) === 0 && bbCount === 0 && rawIssues.length === 0 && rawCoChange.length === 0;
      const hasAnyAlert = normalizedFindings.length > 0 || errCount > 0 || warnCount > 0 || bbCount > 0;
      if (hasAnyAlert && normalizedFindings.length === 0) {
        const fallbackDesc = onlyClones
          ? L('Обнаружены дубликаты кода (SimHash): ' + rawCloneCount + '. Нажмите ↻ для показа пар.', 'SimHash code duplicates detected: ' + rawCloneCount + '. Click ↻ to load pairs.')
          : L('Есть предупреждения или ошибки Дозора (' + (shownErrs + shownWarns + bbCount) + '). Нажмите ↻ для деталей.', 'Sentinel warnings or errors detected (' + (shownErrs + shownWarns + bbCount) + '). Click ↻ for details.');
        normalizedFindings.push({
          category: onlyClones ? 'clone' : 'contract',
          severity: shownErrs > 0 ? 'err' : 'warn',
          tagClass: onlyClones ? 'tag-cochange' : 'tag-contract',
          tagLabel: onlyClones ? L('Клон', 'Clone') : L('Дозор', 'Sentinel'),
          loc: '',
          desc: fallbackDesc,
          prompt: L('Проверь и исправь находки Фонового Дозора (Shadow Guard / SimHash-клоны) в текущем проекте.', 'Check and fix Background Sentinel findings (Shadow Guard / SimHash clones) in the current project.'),
        });
      }
      _lastNormalizedSentinelFindings = normalizedFindings;
      _lastSentinelAlertCounts = { errs: shownErrs, warns: shownWarns, bugbot: bbCount };
      return {
        rawIssues: rawIssues,
        rawCoChange: rawCoChange,
        rawClones: rawClones,
        rawBugBot: rawBugBot,
        errCount: errCount,
        warnCount: warnCount,
        hasContractAlerts: hasContractAlerts,
        shownWarns: shownWarns,
        shownErrs: shownErrs,
        bbCount: bbCount,
        rawCloneCount: rawCloneCount,
        normalizedFindings: normalizedFindings,
        hasAnyAlert: hasAnyAlert,
      };
    }

    function resetSentinelTransientState() {
      if (typeof _sentinelOpSeq === 'number') _sentinelOpSeq += 1;
      if (typeof _wiretapOpSeq === 'number') _wiretapOpSeq += 1;
      if (typeof _sentinelBusyOpSeq === 'number') _sentinelBusyOpSeq = 0;
      _sentinelActionBusy = false;
      _lastNormalizedSentinelFindings = [];
      _lastSentinelAlertCounts = { errs: 0, warns: 0, bugbot: 0 };
      _lastDevToolsStatus = null;
      if (typeof _latestWiretapFault !== 'undefined') {
        _latestWiretapFault = null;
      }
    }

    function renderSentinelStatus(sentinelData, state) {
      const s = state || currentState || {};
      syncSentinelCheckboxes(s);
      const parsedSen = syncSentinelNormalizedFindings(sentinelData);
      const boxEl = document.getElementById('sentinelStatusBox');
      if (!boxEl) return;

      const sen = (sentinelData && typeof sentinelData === 'object') ? sentinelData : {};
      const sg = (sen.shadowGuard && typeof sen.shadowGuard === 'object') ? sen.shadowGuard : {};
      const bb = (sen.bugBot && typeof sen.bugBot === 'object') ? sen.bugBot : {};
      const sc = (sen.symbolCards && typeof sen.symbolCards === 'object') ? sen.symbolCards : {};
      const st = (sen.shadowTests && typeof sen.shadowTests === 'object') ? sen.shadowTests : {};

      const isEnabled = s.sentinelEnabled !== false && sen.enabled !== false && sen.state !== 'disabled';
      const rawState = String(sen.state || 'idle').toLowerCase();

      const badgeEl = document.getElementById('sentinelLiveBadge');
      if (badgeEl) {
        const curTask = String(pickText(sen, 'currentTaskRu', 'currentTaskEn', '') || '').trim();
        if (!isEnabled) {
          badgeEl.className = 'sentinel-live-badge is-off';
          badgeEl.textContent = L('Выключен', 'Off');
          badgeEl.title = L('Фоновый Дозор отключён в настройках', 'Background Sentinel is disabled in settings');
        } else if (rawState === 'preempted' || rawState === 'yielded' || sen.p0Active) {
          badgeEl.className = 'sentinel-live-badge is-preempted';
          badgeEl.textContent = L('P0 Уступил чату', 'P0 Yielded to chat');
          badgeEl.title = curTask || L('Фоновая задача мгновенно уступила ресурсы активному запросу', 'Background task immediately yielded resources to active request');
        } else if (rawState === 'working' || rawState === 'running' || rawState === 'scanning' || _sentinelActionBusy) {
          badgeEl.className = 'sentinel-live-badge is-working';
          const shortTask = curTask
            .replace(/^В работе\s*[·•-]\s*/i, '')
            .replace(/^Working\s*[·•-]\s*/i, '')
            .replace(/\s+модулей$/i, '')
            .replace(/\s+modules$/i, '')
            .trim();
          badgeEl.textContent = (shortTask && shortTask !== 'Ожидание простоя' && shortTask !== 'Waiting for idle')
            ? shortTask
            : L('В работе', 'Working');
          badgeEl.title = curTask || L('Фоновый Дозор выполняет проверку', 'Background Sentinel is running checks');
        } else {
          badgeEl.className = 'sentinel-live-badge is-idle';
          badgeEl.textContent = (curTask && curTask !== 'Выключен' && curTask !== 'Off') ? curTask : L('Ожидание простоя', 'Waiting for idle');
          const sumTxt = pickText(st, 'lastSummaryRu', 'lastSummaryEn', '');
          badgeEl.title = sumTxt ? (L('Микро-тесты: ', 'Micro-tests: ') + sumTxt) : L('Дежурит в паузах с P0-приоритетом чата', 'Standing by during pauses with P0 chat priority');
        }
      }

      const rawCoChange = parsedSen.rawCoChange;
      const errCount = parsedSen.errCount;
      const hasContractAlerts = parsedSen.hasContractAlerts;
      const shownWarns = parsedSen.shownWarns;
      const shownErrs = parsedSen.shownErrs;

      const healthEl = document.getElementById('sentinelHealthVal');
      if (healthEl) {
        if (!hasContractAlerts) {
          healthEl.textContent = L('Чисто', 'Clean');
          healthEl.className = 'sentinel-metric-val is-ok';
          healthEl.title = L('Нарушений контрактов, импортов и пар Git Co-Change не обнаружено', 'No contract, import, or Git co-change violations detected');
        } else {
          healthEl.textContent = L('Ошибок: ', 'Errors: ') + shownErrs + L(' · Пред.: ', ' · Warn: ') + shownWarns;
          healthEl.className = 'sentinel-metric-val ' + (shownErrs > 0 ? 'is-err' : 'is-warn');
          healthEl.title = L('Клонов SimHash: ', 'SimHash clones: ') + Number(sg.cloneCount || 0);
        }
      }

      const cardsEl = document.getElementById('sentinelCardsVal');
      if (cardsEl) {
        const idxFiles = Math.max(0, Number(sc.indexedFiles || 0));
        const totFiles = Math.max(0, Number(sc.totalEligibleFiles || 0));
        const covPct = sc.coveragePct !== undefined
          ? Math.max(0, Math.min(100, Math.round(Number(sc.coveragePct) || 0)))
          : (totFiles > 0 ? Math.min(100, Math.round((idxFiles / totFiles) * 100)) : 0);
        cardsEl.textContent = idxFiles + ' / ' + totFiles + ' (' + covPct + '%)';
        cardsEl.className = 'sentinel-metric-val' + (covPct >= 80 && totFiles > 0 ? ' is-ok' : '');
        cardsEl.title = sc.lastFile ? (L('Последний индексированный модуль: ', 'Last indexed module: ') + sc.lastFile) : L('Покрытие семантических паспортов модулей по SHA-256', 'SHA-256 semantic module passport coverage');
      }

      const bbCount = parsedSen.bbCount;
      const bugBotEl = document.getElementById('sentinelBugBotVal');
      if (bugBotEl) {
        if (bbCount > 0) {
          bugBotEl.textContent = L('Находок: ', 'Findings: ') + bbCount;
          bugBotEl.className = 'sentinel-metric-val is-warn';
        } else {
          bugBotEl.textContent = L('Чисто', 'Clean');
          bugBotEl.className = 'sentinel-metric-val is-ok';
        }
        bugBotEl.title = L('Локальное ревью git diff в глубоком простое', 'Local git diff review during deep idle');
      }

      const specEl = document.getElementById('sentinelSpecVal');
      if (specEl) {
        const specHits = Math.max(0, Number(sen.speculativeHits || 0));
        const preempts = Math.max(0, Number(sen.preemptedCount || 0));
        specEl.textContent = L('Прогрев: ', 'Warm: ') + specHits + ' · P0: ' + preempts;
        specEl.title = L('Упреждающих сборок контекста: ', 'Speculative context packs: ') + specHits + L(' · Мгновенных P0-уступок чату: ', ' · Instant P0 yields: ') + preempts;
      }

      const normalizedFindings = parsedSen.normalizedFindings;
      const rawCloneCount = parsedSen.rawCloneCount;
      const hasAnyAlert = parsedSen.hasAnyAlert;

      const topSenCount = document.getElementById('bugsTopCountSentinel');
      if (topSenCount) {
        topSenCount.textContent = normalizedFindings.length > 0 ? String(normalizedFindings.length) : '';
      }

      const clearBtn = document.getElementById('btnClearSentinelFindings');
      if (clearBtn) {
        clearBtn.style.display = hasAnyAlert ? 'inline-flex' : 'none';
        clearBtn.disabled = !hasAnyAlert || _sentinelActionBusy;
      }

      const runBtn = document.getElementById('btnRunSentinelNow');
      if (runBtn) {
        runBtn.disabled = _sentinelActionBusy;
        runBtn.textContent = _sentinelActionBusy ? L('Проверка…', 'Checking…') : L('Проверить сейчас', 'Check now');
      }

      const listEl = document.getElementById('sentinelFindingsList');
      const emptyEl = document.getElementById('sentinelEmptyState');
      if (emptyEl) {
        emptyEl.style.display = normalizedFindings.length === 0 ? 'flex' : 'none';
      }
      if (listEl) {
        listEl.textContent = '';
        if (normalizedFindings.length === 0) {
          listEl.style.display = 'none';
        } else {
          listEl.style.display = 'flex';
          const showAll = Boolean(typeof window !== 'undefined' && window.__sentinelFindingsShowAll);
          const visibleLimit = showAll ? normalizedFindings.length : Math.min(5, normalizedFindings.length);
          for (let i = 0; i < visibleLimit; i++) {
            const f = normalizedFindings[i];
            const row = document.createElement('div');
            row.className = 'sentinel-finding-item';

            const body = document.createElement('div');
            body.className = 'sentinel-finding-body';

            const head = document.createElement('div');
            head.className = 'sentinel-finding-head';

            const tag = document.createElement('span');
            tag.className = 'sentinel-finding-tag ' + f.tagClass;
            tag.textContent = f.tagLabel;
            head.appendChild(tag);

            if (f.loc) {
              const locSpan = document.createElement('span');
              locSpan.className = 'sentinel-finding-loc';
              locSpan.textContent = f.loc;
              locSpan.title = f.loc;
              head.appendChild(locSpan);
            }
            body.appendChild(head);

            if (f.desc) {
              const descDiv = document.createElement('div');
              const isLongDesc = f.desc.length > 170;
              descDiv.className = 'sentinel-finding-desc' + (isLongDesc ? ' is-clamped' : '');
              descDiv.textContent = f.desc;
              body.appendChild(descDiv);
              if (isLongDesc) {
                const expBtn = document.createElement('button');
                expBtn.type = 'button';
                expBtn.className = 'sentinel-expand-btn';
                expBtn.setAttribute('data-action', 'toggleSentinelFindingExpand');
                expBtn.setAttribute('aria-expanded', 'false');
                expBtn.textContent = L('Показать полностью', 'Show more');
                body.appendChild(expBtn);
              }
            }

            const btn = document.createElement('button');
            btn.type = 'button';
            btn.className = 'win-btn sentinel-composer-btn';
            btn.setAttribute('data-action', 'sendSentinelToComposer');
            btn.setAttribute('data-prompt', f.prompt);
            btn.textContent = L('В композер', 'To Composer');
            btn.title = L('Перенести задачу на исправление в Умный Композер', 'Send fix prompt to Smart Composer');

            row.appendChild(body);
            row.appendChild(btn);
            listEl.appendChild(row);
          }
          if (normalizedFindings.length > 5) {
            const toggleAllBtn = document.createElement('button');
            toggleAllBtn.type = 'button';
            toggleAllBtn.className = 'win-btn sentinel-show-all-btn';
            toggleAllBtn.setAttribute('data-action', 'toggleSentinelFindingsShowAll');
            toggleAllBtn.textContent = showAll
              ? L('Свернуть до 5', 'Show fewer (5)')
              : (L('Показать все (', 'Show all (') + normalizedFindings.length + ')');
            listEl.appendChild(toggleAllBtn);
          }
        }
      }
      if (typeof syncGuardDockFromSentinel === 'function') {
        syncGuardDockFromSentinel(normalizedFindings, _lastSentinelAlertCounts);
      }
      renderDevToolsIndicators(undefined, s);
    }

    function renderDevToolsIndicators(devTools, state) {
      if (devTools && typeof devTools === 'object') {
        _lastDevToolsStatus = devTools;
      }
      const dt = (devTools && typeof devTools === 'object')
        ? devTools
        : (_lastDevToolsStatus || (typeof lastPayloadCache !== 'undefined' && lastPayloadCache && lastPayloadCache.devTools) || null);
      if (!dt || typeof dt !== 'object') return;

      const s = (state && typeof state === 'object')
        ? state
        : (typeof currentState !== 'undefined' && currentState && typeof currentState === 'object' ? currentState : {});
      const lsp = (dt.lsp && typeof dt.lsp === 'object') ? dt.lsp : {};
      const linter = (dt.linter && typeof dt.linter === 'object') ? dt.linter : {};

      const resolveFlag = function (key, fallbackBool) {
        if (state && typeof state === 'object' && Object.prototype.hasOwnProperty.call(state, key)) {
          return typeof getEffectiveToggleFlag === 'function' ? getEffectiveToggleFlag(key, state) : (state[key] !== false);
        }
        if (typeof getEffectiveToggleFlag === 'function' && (s.hookProfile === 'strict' || s.hookProfile === 'minimal')) {
          return getEffectiveToggleFlag(key, s);
        }
        if (typeof fallbackBool === 'boolean') return fallbackBool;
        return s[key] !== false;
      };

      const lspEnabled = resolveFlag('lspBridgeEnabled', lsp.enabled);
      const lspAvailable = Boolean(lsp.available);
      const lspServerName = String(lsp.serverName || 'typescript-language-server');
      const lspSessions = lspEnabled ? Math.max(0, Math.floor(Number(lsp.activeSessions || 0))) : 0;

      const lspChipEl = document.getElementById('lspBridgeChip');
      const lspDotEl = document.getElementById('lspBridgeDot');
      const lspSubEl = document.getElementById('lspBridgeSub');
      if (lspDotEl || lspSubEl || lspChipEl) {
        let dotClass = 'chip-status-dot is-off';
        let subText = L('выкл.', 'off');
        let tipText = '';
        if (!lspEnabled) {
          dotClass = 'chip-status-dot is-off';
          subText = L('выкл.', 'off');
          tipText = L(
            'Живой LSP-мост отключён.\nСервер: ' + (lspAvailable ? lspServerName : 'не найден') + ' · Активных сессий: 0.',
            'Live LSP Bridge is disabled.\nServer: ' + (lspAvailable ? lspServerName : 'not found') + ' · Active sessions: 0.'
          );
        } else if (lspAvailable && lspSessions > 0) {
          dotClass = 'chip-status-dot is-ok';
          subText = L('TS-LSP · активен', 'TS-LSP · active');
          tipText = L(
            'Живой LSP-мост активен (проверка типов и ссылок <50 мс).\nСервер: ' + lspServerName + ' · Активных сессий: ' + lspSessions + '.',
            'Live LSP Bridge is active (<50 ms type diagnostics & references).\nServer: ' + lspServerName + ' · Active sessions: ' + lspSessions + '.'
          );
        } else if (lspAvailable) {
          dotClass = 'chip-status-dot is-ok';
          subText = L('TS-LSP · готов', 'TS-LSP · ready');
          tipText = L(
            'Живой LSP-мост готов к запуску по требованию (<50 мс).\nСервер: ' + lspServerName + ' · Активных сессий: 0.',
            'Live LSP Bridge is ready to start on demand (<50 ms).\nServer: ' + lspServerName + ' · Active sessions: 0.'
          );
        } else {
          dotClass = 'chip-status-dot is-warn';
          subText = L('нет сервера', 'no server');
          tipText = L(
            'Языковой сервер TypeScript не найден в проекте или PATH.\nОжидается: ' + lspServerName + ' · Активных сессий: 0.',
            'TypeScript language server not found in workspace or PATH.\nExpected: ' + lspServerName + ' · Active sessions: 0.'
          );
        }
        if (lspDotEl) lspDotEl.className = dotClass;
        if (lspSubEl) lspSubEl.textContent = subText;
        if (lspChipEl) {
          if (typeof setTooltipTitle === 'function') setTooltipTitle(lspChipEl, tipText);
          else lspChipEl.setAttribute('title', tipText);
        }
      }

      const selfVerifyEnabled = resolveFlag('selfVerify', linter.enabled);
      const testImpactEnabled = resolveFlag('testImpactVerify', linter.testImpactEnabled);
      const linterAvailable = Boolean(linter.available);
      const linterTool = String(linter.tool || 'oxlint');
      const linterHasConfig = Boolean(linter.hasConfig);

      const svChipEl = document.getElementById('selfVerifyChip');
      const svDotEl = document.getElementById('selfVerifyLinterDot');
      const svSubEl = document.getElementById('selfVerifySub');
      if (svDotEl || svSubEl || svChipEl) {
        let dotClass = 'chip-status-dot is-off';
        let subText = L('выкл.', 'off');
        let tipText = '';
        const tiLabel = testImpactEnabled
          ? L('Test-Impact Verify: вкл.', 'Test-Impact Verify: on')
          : L('Test-Impact Verify: выкл.', 'Test-Impact Verify: off');
        const relationNote = L(
          'Связка: ' + tiLabel + ' · Полный нативный прогон: npm run audit:native.',
          'Pipeline: ' + tiLabel + ' · Full native pass: npm run audit:native.'
        );
        if (!selfVerifyEnabled) {
          dotClass = 'chip-status-dot is-off';
          subText = L('выкл.', 'off');
          tipText = L(
            'Self-Verify AST/TS отключён.\nБыстрый линтер: ' + (linterAvailable ? (linterTool + (linterHasConfig ? ' (конфиг найден)' : ' (без конфига)')) : 'не найден') + '.\n' + relationNote,
            'Self-Verify AST/TS is disabled.\nFast linter: ' + (linterAvailable ? (linterTool + (linterHasConfig ? ' (config found)' : ' (no config)')) : 'not found') + '.\n' + relationNote
          );
        } else if (linterAvailable && linterHasConfig) {
          dotClass = 'chip-status-dot is-ok';
          subText = L('AST · ' + linterTool + ' ✓', 'AST · ' + linterTool + ' ✓');
          tipText = L(
            'Self-Verify AST/TS активен вместе с быстрым линтером ' + linterTool + ' (бинарник и конфиг найдены).\n' + relationNote,
            'Self-Verify AST/TS is active with fast linter ' + linterTool + ' (binary & config found).\n' + relationNote
          );
        } else if (linterAvailable) {
          dotClass = 'chip-status-dot is-warn';
          subText = L('AST · нет конфига', 'AST · no config');
          tipText = L(
            'Self-Verify AST/TS работает в режиме AST; бинарник ' + linterTool + ' найден, но в корне проекта нет конфига (.oxlintrc.json / biome.json).\n' + relationNote,
            'Self-Verify AST/TS is running AST checks; ' + linterTool + ' binary found, but workspace config (.oxlintrc.json / biome.json) is missing.\n' + relationNote
          );
        } else {
          dotClass = 'chip-status-dot is-off';
          subText = L('только node', 'node only');
          tipText = L(
            'Self-Verify AST/TS проверяет синтаксис через встроенный Node/AST (бинарники oxlint/biome не найдены).\n' + relationNote,
            'Self-Verify AST/TS checks syntax via built-in Node/AST only (no oxlint/biome binary found).\n' + relationNote
          );
        }
        if (svDotEl) svDotEl.className = dotClass;
        if (svSubEl) svSubEl.textContent = subText;
        if (svChipEl) {
          if (typeof setTooltipTitle === 'function') setTooltipTitle(svChipEl, tipText);
          else svChipEl.setAttribute('title', tipText);
        }
      }
    }

    async function runSentinelNow() {
      if (_sentinelActionBusy) return;
      const opSeq = ++_sentinelOpSeq;
      const wsEpoch = getSentinelWsEpoch();
      if (typeof invalidateInFlightTelemetryPoll === 'function') invalidateInFlightTelemetryPoll();
      _sentinelActionBusy = true;
      _sentinelBusyOpSeq = opSeq;
      renderSentinelStatus(lastPayloadCache ? lastPayloadCache.sentinel : null, currentState);
      try {
        flashStatus(L('Запуск проверки Фонового Дозора...', 'Running Background Sentinel check...'));
        const res = await panelFetch('/api/sentinel', {
          method: 'POST',
          body: JSON.stringify({ action: 'run_now', force: true }),
        });
        if (!isSentinelOpCurrent(opSeq, wsEpoch)) return;
        const data = await res.json();
        if (!isSentinelOpCurrent(opSeq, wsEpoch)) return;
        if (!res || !res.ok || !data || data.ok === false) {
          throw new Error((data && data.error) ? data.error : L('Сбой запуска Дозора', 'Sentinel launch error'));
        }
        const snap = (data.sentinel && typeof data.sentinel === 'object') ? data.sentinel : data;
        if (lastPayloadCache) lastPayloadCache.sentinel = snap;
        releaseSentinelBusy(opSeq);
        renderSentinelStatus(snap, currentState);
        flashStatus(L('Проверка Фонового Дозора завершена ✓', 'Background Sentinel check complete ✓'));
      } catch (err) {
        if (!isSentinelOpCurrent(opSeq, wsEpoch)) return;
        console.error(err);
        releaseSentinelBusy(opSeq);
        renderSentinelStatus(lastPayloadCache ? lastPayloadCache.sentinel : null, currentState);
        flashStatus(L('Ошибка запуска Фонового Дозора!', 'Background Sentinel error!'));
      } finally {
        releaseSentinelBusy(opSeq);
      }
    }

    async function clearSentinelFindings() {
      if (_sentinelActionBusy) return;
      const opSeq = ++_sentinelOpSeq;
      const wsEpoch = getSentinelWsEpoch();
      if (typeof invalidateInFlightTelemetryPoll === 'function') invalidateInFlightTelemetryPoll();
      _sentinelActionBusy = true;
      _sentinelBusyOpSeq = opSeq;
      try {
        const res = await panelFetch('/api/sentinel', {
          method: 'POST',
          body: JSON.stringify({ action: 'clear_findings' }),
        });
        if (!isSentinelOpCurrent(opSeq, wsEpoch)) return;
        const data = await res.json();
        if (!isSentinelOpCurrent(opSeq, wsEpoch)) return;
        if (!res || !res.ok || !data || data.ok === false) {
          throw new Error((data && data.error) ? data.error : L('Сбой сброса находок', 'Failed to clear findings'));
        }
        const snap = (data.sentinel && typeof data.sentinel === 'object') ? data.sentinel : data;
        if (lastPayloadCache) lastPayloadCache.sentinel = snap;
        releaseSentinelBusy(opSeq);
        renderSentinelStatus(snap, currentState);
        flashStatus(L('Находки Фонового Дозора сброшены ✓', 'Sentinel findings cleared ✓'));
      } catch (err) {
        if (!isSentinelOpCurrent(opSeq, wsEpoch)) return;
        console.error(err);
        releaseSentinelBusy(opSeq);
        renderSentinelStatus(lastPayloadCache ? lastPayloadCache.sentinel : null, currentState);
        flashStatus(L('Ошибка сброса находок Дозора!', 'Error clearing Sentinel findings!'));
      } finally {
        releaseSentinelBusy(opSeq);
      }
    }

    function sendSentinelToComposer(promptText) {
      const clean = String(promptText || '').trim();
      if (!clean) return;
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
      applyComposerChip(clean);
      if (compCard && typeof compCard.scrollIntoView === 'function') {
        compCard.scrollIntoView({ behavior: 'smooth', block: 'nearest' });
      }
      flashStatus(L('Задача из Дозора перенесена в Композер ✓', 'Sentinel task sent to Composer ✓'));
    }

    function showSentinelFixNotice(_noticeText) {
      if (_sentinelFixNoticeTimer) {
        clearTimeout(_sentinelFixNoticeTimer);
        _sentinelFixNoticeTimer = null;
      }
    }

    function armSentinelFixCooldown() {
      _sentinelFixCooldownUntil = Date.now() + 3000;
      if (_sentinelFixCooldownTimer) clearTimeout(_sentinelFixCooldownTimer);
      _sentinelFixCooldownTimer = setTimeout(function () {
        _sentinelFixCooldownTimer = null;
        _sentinelFixCooldownUntil = 0;
        renderSentinelStatus(lastPayloadCache ? lastPayloadCache.sentinel : null, currentState);
      }, 3050);
    }

    function fixSentinelFindingNow(promptText) {
      const clean = String(promptText || '').trim();
      if (!clean) return;
      if (Date.now() < _sentinelFixCooldownUntil) return;
      if (typeof enqueueSmartComposerMessage === 'function') {
        armSentinelFixCooldown();
        enqueueSmartComposerMessage(clean, {
          forceNewConversation: true,
          focusNewConversation: false,
          title: L('Дозор: исправление', 'Sentinel: fix'),
        });
        const msg = L(
          '✓ Исправление открыто в новом стороннем чате проекта — текущий диалог не затронут.',
          '✓ Fix opened in a new separate project chat — current dialog untouched.'
        );
        showSentinelFixNotice(msg);
        flashStatus(msg);
      } else {
        sendSentinelToComposer(clean);
      }
    }

    function fixLiteSentinelFindings() {
      const findings = Array.isArray(_lastNormalizedSentinelFindings) ? _lastNormalizedSentinelFindings : [];
      if (findings.length === 1) {
        fixSentinelFindingNow(findings[0].prompt);
        return;
      }
      if (findings.length > 1) {
        const lines = findings.slice(0, 6).map(function (item, idx) {
          const locPart = item.loc ? (' [' + item.loc + ']') : '';
          return (idx + 1) + '. (' + item.tagLabel + ')' + locPart + ' ' + item.desc;
        });
        const extra = findings.length > 6
          ? ('\n' + L('И ещё находок: ', 'And additional findings: ') + (findings.length - 6))
          : '';
        const batchPrompt = isRu()
          ? ('Проверь и исправь находки Фонового Дозора:\n' + lines.join('\n') + extra)
          : ('Inspect and fix these Background Sentinel findings:\n' + lines.join('\n') + extra);
        fixSentinelFindingNow(batchPrompt);
        return;
      }
      const c = _lastSentinelAlertCounts || { errs: 0, warns: 0, bugbot: 0 };
      if (c.errs > 0 || c.warns > 0 || c.bugbot > 0) {
        const fallbackPrompt = isRu()
          ? ('Проверь и исправь предупреждения Фонового Дозора (ошибок: ' + c.errs + ', предупреждений: ' + c.warns + ', BugBot: ' + c.bugbot + ').')
          : ('Inspect and fix Background Sentinel alerts (errors: ' + c.errs + ', warnings: ' + c.warns + ', BugBot: ' + c.bugbot + ').');
        fixSentinelFindingNow(fallbackPrompt);
      }
    }

    let _latestWiretapFault = null;

    function renderWiretapAndQuota(wiretapFaults, quotaPacer) {
      if (Array.isArray(wiretapFaults)) {
        const bar = document.getElementById('wiretapAlertBar');
        const txt = document.getElementById('wiretapAlertText');
        _latestWiretapFault = wiretapFaults.length > 0 ? wiretapFaults[0] : null;
        if (bar && txt) {
          if (_latestWiretapFault) {
            const loc = _latestWiretapFault.file
              ? (_latestWiretapFault.file + (_latestWiretapFault.line ? ':' + _latestWiretapFault.line : ''))
              : (_latestWiretapFault.source || 'runtime');
            const rep = (_latestWiretapFault.occurrences || 1) > 1 ? (' (x' + _latestWiretapFault.occurrences + ')') : '';
            txt.textContent = '[' + loc + ']' + rep + ' ' + (_latestWiretapFault.summary || L('Сбой процесса', 'Runtime fault'));
            txt.title = _latestWiretapFault.excerpt || txt.textContent;
            bar.style.display = 'block';
          } else {
            bar.style.display = 'none';
          }
        }
      }
      if (quotaPacer && typeof quotaPacer === 'object') {
        const ecoDot = document.getElementById('fullTabEconomyDot');
        if (ecoDot) {
          ecoDot.style.display = 'none';
        }
        const comboTextEl = document.getElementById('comboFailoverText');
        const comboResetBtn = document.getElementById('btnResetComboCooldowns');
        const combo = quotaPacer.combo && typeof quotaPacer.combo === 'object' ? quotaPacer.combo : null;
        if (comboTextEl && combo) {
          const skippedCnt = Array.isArray(combo.skippedOnCooldown) ? combo.skippedOnCooldown.length : 0;
          const activeCnt = Array.isArray(combo.activeCooldowns) ? combo.activeCooldowns.length : 0;
          const pausedCnt = Math.max(skippedCnt, activeCnt);
          const humanSel = typeof formatComboModelHuman === 'function'
            ? formatComboModelHuman(combo.selected || 'ready')
            : (combo.selected || 'Helium');
          const comboLine = L('Страховка: ', 'Failover: ') + humanSel +
            (pausedCnt > 0 ? (L(' · на паузе: ', ' · on cooldown: ') + pausedCnt) : '');
          comboTextEl.textContent = comboLine;
          comboTextEl.style.color = combo.allExhausted ? 'var(--status-warn)' : 'var(--text-sub)';
          if (comboResetBtn) {
            comboResetBtn.style.display = pausedCnt > 0 ? 'inline-flex' : 'none';
          }
          if (typeof _hasActiveComboCooldowns !== 'undefined') {
            _hasActiveComboCooldowns = pausedCnt > 0;
          }
          const adviceEl = document.getElementById('roiQuotaAdviceText');
          if (adviceEl) {
            adviceEl.textContent = L('Временные паузы моделей после 429', 'Model cooldowns active after 429');
          }
          if (typeof syncStatsSmartAlertVisibility === 'function') {
            syncStatsSmartAlertVisibility('calm', pausedCnt > 0);
          }
        }
      }
      if (Array.isArray(wiretapFaults) && typeof renderGuardDock === 'function') {
        renderGuardDock(null);
      }
    }

    function sendWiretapFaultToComposer() {
      if (!_latestWiretapFault) return;
      const loc = _latestWiretapFault.file
        ? (_latestWiretapFault.file + (_latestWiretapFault.line ? ':' + _latestWiretapFault.line : ''))
        : L('проекте', 'project');
      const prompt = isRu()
        ? ('Исправь ошибку выполнения в ' + loc + ': ' + (_latestWiretapFault.summary || '') +
            (_latestWiretapFault.codeFrame ? ('\n\nФрагмент кода:\n' + _latestWiretapFault.codeFrame) : ''))
        : ('Fix runtime error in ' + loc + ': ' + (_latestWiretapFault.summary || '') +
            (_latestWiretapFault.codeFrame ? ('\n\nCode frame:\n' + _latestWiretapFault.codeFrame) : ''));
      applyComposerChip(prompt);
      flashStatus(L('Ошибка из Wiretap вставлена в Композер ✓', 'Wiretap fault sent to Composer ✓'));
    }

    async function clearWiretapFaults() {
      const opSeq = ++_wiretapOpSeq;
      const wsEpoch = getSentinelWsEpoch();
      if (typeof invalidateInFlightTelemetryPoll === 'function') invalidateInFlightTelemetryPoll();
      try {
        const res = await panelFetch('/api/wiretap/clear', { method: 'POST', body: '{}' });
        if (!isWiretapOpCurrent(opSeq, wsEpoch)) return;
        const data = res ? await res.json().catch(function () { return null; }) : null;
        if (!isWiretapOpCurrent(opSeq, wsEpoch)) return;
        if (!res || !res.ok || (data && data.ok === false)) {
          const statusSuffix = res && res.status ? (' (HTTP ' + res.status + ')') : '';
          throw new Error((data && data.error) || (L('Не удалось очистить журнал Wiretap', 'Failed to clear Wiretap fault log') + statusSuffix));
        }
        _latestWiretapFault = null;
        if (typeof lastPayloadCache !== 'undefined' && lastPayloadCache) lastPayloadCache.wiretapFaults = [];
        if (typeof _lastGuardPulse !== 'undefined' && _lastGuardPulse && _lastGuardPulse.bugs) {
          _lastGuardPulse.bugs.wiretapCount = 0;
        }
        renderWiretapAndQuota([], null);
        if (typeof refreshGuardPulseSilent === 'function') {
          await refreshGuardPulseSilent(true);
        }
        if (!isWiretapOpCurrent(opSeq, wsEpoch)) return;
        flashStatus(L('Журнал сбоев Wiretap очищен ✓', 'Wiretap fault log cleared ✓'));
      } catch (err) {
        if (!isWiretapOpCurrent(opSeq, wsEpoch)) return;
        console.error(err);
        flashStatus((err && err.message) || L('Ошибка очистки журнала Wiretap', 'Failed to clear Wiretap fault log'));
      }
    }

    function dispatchPanelAction(actionEl, ev) {
      if (!actionEl) return;
      const action = actionEl.getAttribute('data-action');
      const arg = actionEl.getAttribute('data-arg');
      const targetEl = ev && ev.target && typeof ev.target.closest === 'function' ? ev.target : null;
      if (targetEl && ((actionEl.id === 'mode-advisor' && targetEl.closest('#advisorBox'))
          || (actionEl.id === 'mode-autopilot' && targetEl.closest('#autopilotBox')))) {
        return;
      }
      switch (action) {
        case 'setUiLanguage': void setUiLanguage(arg); break;
        case 'setPanelViewMode': setPanelViewMode(arg); break;
        case 'togglePanelTheme': togglePanelTheme(); break;
        case 'cyclePanelUiScale': cyclePanelUiScale(); break;
        case 'setPanelUiScale': setPanelUiScale(arg); break;
        case 'toggleLiteRamGpuMaster': toggleLiteRamGpuMaster(); break;
        case 'toggleLiteRamOnly': toggleLiteRamOnly(); break;
        case 'toggleLiteGpuOnly': toggleLiteGpuOnly(); break;
        case 'toggleLiteCpuOnly': toggleLiteCpuOnly(); break;
        case 'autoCalibrateHardware': autoCalibrateHardware(); break;
        case 'sendHardwareTunePrompt': sendHardwareTunePrompt(); break;
        case 'prepareModelSearchPrompt': prepareModelSearchPrompt(); break;
        case 'sendVramFitModelPrompt': sendVramFitModelPrompt(); break;
        case 'startGpuCascadePull': startGpuCascadePull(arg || 'cascade'); break;
        case 'startGpuCascadePullHf': void startGpuCascadePullHf(); break;
        case 'dismissGpuPullError': void dismissGpuPullError(); break;
        case 'cancelGpuCascadePull': cancelGpuCascadePull(); break;
        case 'installOllamaFromPanel': void installOllamaFromPanel(); break;
        case 'dismissOllamaInstallStatus': void dismissOllamaInstallStatus(); break;
        case 'pickGpuFolder': void pickGpuFolder(arg || 'ollama'); break;
        case 'applySuggestedVramModel': if (arg) selectGpuModel('gpuChatModel', arg); break;
        case 'refreshAll': refreshAll(); break;
        case 'setSwarmMode': setSwarmMode(arg); break;
        case 'setSwarmWorkerTier': setSwarmWorkerTier(arg); break;
        case 'setGpuVramCap': setGpuVramCap(Number(arg)); break;
        case 'runGpuPanelAction': runGpuPanelAction(arg); break;
        case 'runGpuRealityCheck': if (typeof runGpuRealityCheck === 'function') void runGpuRealityCheck(); break;
        case 'refreshModelCatalogFromPanel': if (typeof refreshModelCatalogFromPanel === 'function') void refreshModelCatalogFromPanel(); break;
        case 'applyRealityCheckDowngrade': if (typeof applyRealityCheckDowngrade === 'function') void applyRealityCheckDowngrade(actionEl); break;
        case 'dismissRealityCheckAlert': if (typeof dismissRealityCheckAlert === 'function') void dismissRealityCheckAlert(); break;
        case 'setCpuMaxThreads': setCpuMaxThreads(Number(arg)); break;
        case 'setAdvisorMode': setAdvisorMode(arg === 'true'); break;
        case 'setSubscriptionTier': setSubscriptionTier(arg); break;
        case 'setConfirmThreshold': setConfirmThreshold(arg); break;
        case 'selectStrategy': selectStrategy(arg); break;
        case 'setThreshold': setThreshold(arg); break;
        case 'setUiDesignGate': setUiDesignGate(arg === 'true'); break;
        case 'setUiInspirationMode': setUiInspirationMode(arg); break;
        case 'setGrillMode': setGrillMode(arg); break;
        case 'setAutoSpecMode': setAutoSpecMode(arg); break;
        case 'setAutoSpecOutput': setAutoSpecOutput(arg); break;
        case 'setLeanMode': setLeanMode(arg); break;
        case 'setTerseMode': setTerseMode(arg); break;
        case 'toggleComposerGrillMe': toggleComposerGrillMe(); break;
        case 'selectCuratedSkillPreset': selectCuratedSkillPreset(actionEl.getAttribute('data-repo') || '', actionEl.getAttribute('data-slug') || ''); break;
        case 'rollbackLastCheckpoint': rollbackLastCheckpoint(); break;
        case 'rollbackSpecific': rollbackSpecific(actionEl.getAttribute('data-id'), actionEl.getAttribute('data-ws') || ''); break;
        case 'setCheckpointsViewMode': setCheckpointsViewMode(arg); break;
        case 'rollbackLatestTurn': rollbackTurnById('latest'); break;
        case 'rollbackTurnById': rollbackTurnById(actionEl.getAttribute('data-id'), actionEl.getAttribute('data-ws') || ''); break;
        case 'showTurnDiff': showTurnDiff(actionEl.getAttribute('data-id'), actionEl.getAttribute('data-ws') || ''); break;
        case 'worktreeAction': worktreeAction(actionEl.getAttribute('data-mode') || arg, actionEl.getAttribute('data-id') || ''); break;
        case 'selectPanelWorkspaceChip': selectPanelWorkspace(actionEl.getAttribute('data-ws') || arg || '__auto__'); break;
        case 'resetWorkspaceToAuto': selectPanelWorkspace('__auto__'); break;
        case 'resetWorkspaceFragility': resetWorkspaceFragility(); break;
        case 'resetBayesianPriors': resetBayesianPriors(); break;
        case 'resetAllSkillsToAuto': resetAllSkillsToAuto(); break;
        case 'setSkillMode': setSkillMode(actionEl.getAttribute('data-skill'), actionEl.getAttribute('data-mode')); break;
        case 'resetCircuitBreaker': resetCircuitBreaker(); break;
        case 'compactDigest': compactDigest(); break;
        case 'setCompactionThreshold': setCompactionThreshold(arg); break;
        case 'refreshRepoMap': refreshRepoMap(); break;
        case 'clearPitfalls': clearPitfalls(); break;
        case 'clearVictoryRecipes': clearVictoryRecipes(); break;
        case 'addFederatedPeer': addFederatedPeer(); break;
        case 'removeFederatedPeer': removeFederatedPeer(arg); break;
        case 'backupProfile': backupProfile(); break;
        case 'restoreProfile': restoreProfile(); break;
        case 'setPanelThemeMode': if (typeof setPanelThemeMode === 'function') setPanelThemeMode(arg); break;
        case 'applyPanelColorPreset': if (typeof applyPanelColorPreset === 'function') applyPanelColorPreset(arg); break;
        case 'resetSinglePanelColor': if (typeof resetSinglePanelColor === 'function') resetSinglePanelColor(arg); break;
        case 'resetPanelColorsTheme': if (typeof resetPanelColorsTheme === 'function') resetPanelColorsTheme(); break;
        case 'resetPanelColorsAll': if (typeof resetPanelColorsAll === 'function') resetPanelColorsAll(); break;
        case 'fixPanelColorContrast': if (typeof fixPanelColorContrast === 'function') fixPanelColorContrast(); break;
        case 'setRamBudget': setRamBudget(Number(arg)); break;
        case 'saveExpertGpuConfig': saveExpertGpuConfig(); break;
        case 'toggleSubagentsList': toggleSubagentsList(arg, actionEl); break;
        case 'toggleBgTasksList': toggleBgTasksList(arg, actionEl); break;
        case 'toggleBgTasksShowAll': toggleBgTasksShowAll(arg, actionEl); break;
        case 'resetStaleProgressChats': resetStaleProgressChats(arg); break;
        case 'dismissLastCompletedTask': dismissLastCompletedTask(actionEl.getAttribute('data-cid') || arg); break;
        case 'toggleRecentCompletedPopover': toggleRecentCompletedPopover(actionEl); break;
        case 'clearRecentCompletedTasks': clearRecentCompletedTasks(); break;
        case 'openTasksTabFromTicker': if (typeof openTasksTabFromTicker === 'function') openTasksTabFromTicker(actionEl.getAttribute('data-cid') || arg); break;
        case 'focusWaitingProgressChat': focusWaitingProgressChat(actionEl.getAttribute('data-cid') || arg); break;
        case 'toggleStepChip': toggleStepChip(actionEl.getAttribute('data-cid'), actionEl.getAttribute('data-step'), actionEl); break;
        case 'resetPanelBlockOrder': resetPanelBlockOrder(); break;
        case 'togglePanelCardCollapse': togglePanelCardCollapse(arg); break;
        case 'scrollToGpuRamCard': scrollToGpuRamCard(); break;
        case 'toggleCustomSelect': toggleCustomSelect(arg); break;
        case 'sendSmartComposer': sendSmartComposer(); break;
        case 'askLocalRagChat': askLocalRagChat(); break;
        case 'clearLocalRagChat': clearLocalRagChat(); break;
        case 'insertRagSourceRef': insertRagSourceRef(actionEl.getAttribute('data-source') || arg); break;
        case 'clearSmartComposer': clearSmartComposer(); break;
        case 'acceptSmartComposerGhost': acceptSmartComposerGhost(false); break;
        case 'applyComposerChip': applyComposerChip(actionEl.getAttribute('data-prompt') || arg); break;
        case 'runSentinelNow': runSentinelNow(); break;
        case 'clearSentinelFindings': clearSentinelFindings(); break;
        case 'sendSentinelToComposer': sendSentinelToComposer(actionEl.getAttribute('data-prompt') || arg); break;
        case 'fixLiteSentinelFindings': fixLiteSentinelFindings(); break;
        case 'fixSentinelFindingNow': fixSentinelFindingNow(actionEl.getAttribute('data-prompt') || arg); break;
        case 'sendWiretapFaultToComposer': sendWiretapFaultToComposer(); break;
        case 'clearWiretapFaults': clearWiretapFaults(); break;
        case 'selectComposerAtItem': selectComposerAtItem(actionEl.getAttribute('data-token') || arg); break;
        case 'analyzeComposerScreenshot': analyzeComposerScreenshot(); break;
        case 'clearComposerScreenshot': clearComposerScreenshot(); break;
        case 'prepareLocalCommit': prepareLocalCommit(); break;
        case 'toggleComposerVoice': toggleComposerVoice(); break;
        case 'setHookProfile': setHookProfile(arg); break;
        case 'applyTogglePreset': applyTogglePreset(arg); break;
        case 'runAgentShield': runAgentShield(); break;
        case 'loadProjectInstincts': loadProjectInstincts(); break;
        case 'toggleInstinctsShowPromoted': {
          const nextShow = !(typeof window !== 'undefined' && window.__instinctsIncludePromoted);
          if (typeof window !== 'undefined') {
            window.__instinctsIncludePromoted = nextShow;
          }
          if (typeof syncInstinctsShowPromotedButton === 'function') {
            syncInstinctsShowPromotedButton();
          }
          if (typeof loadProjectInstincts === 'function') {
            void loadProjectInstincts({ silent: true, includePromoted: nextShow });
          }
          break;
        }
        case 'promoteInstinct': promoteInstinct(arg); break;
        case 'deleteInstinct': deleteInstinct(arg); break;
        case 'toggleGuardTab': if (typeof toggleGuardTab === 'function') toggleGuardTab(arg); break;
        case 'closeGuardDrawer': if (typeof closeGuardDrawer === 'function') closeGuardDrawer(arg); break;
        case 'toggleGuardMenu': if (typeof toggleGuardMenu === 'function') toggleGuardMenu(arg); break;
        case 'runGuardAudit': if (typeof runGuardAudit === 'function') void runGuardAudit(arg || 'all'); break;
        case 'sendDeepStressAuditToChat': if (typeof sendDeepStressAuditToChat === 'function') sendDeepStressAuditToChat(); break;
        case 'evolveAllInstinctsFromDock': if (typeof evolveAllInstinctsFromDock === 'function') void evolveAllInstinctsFromDock(); break;
        case 'promoteInstinctFromDock': if (typeof promoteInstinctFromDock === 'function') void promoteInstinctFromDock(arg); break;
        case 'jumpToPanelSection': if (typeof jumpToPanelSection === 'function') jumpToPanelSection(arg); break;
        case 'toggleInlineSection': if (typeof toggleInlineSection === 'function') toggleInlineSection(arg); break;
        case 'setPanelFullTab': if (typeof setPanelFullTab === 'function') setPanelFullTab(arg); break;
        case 'setBehaviorTopView': if (typeof setBehaviorTopView === 'function') setBehaviorTopView(arg); break;
        case 'setBugsTopView': if (typeof setBugsTopView === 'function') setBugsTopView(arg); break;
        case 'setBugsSubTab': if (typeof setBugsSubTab === 'function') setBugsSubTab(arg); break;
        case 'setMemoryTopView': if (typeof setMemoryTopView === 'function') setMemoryTopView(arg); break;
        case 'setSettingsTopView': if (typeof setSettingsTopView === 'function') setSettingsTopView(arg); break;
        case 'toggleSentinelFindingsShowAll': {
          if (typeof window !== 'undefined') {
            window.__sentinelFindingsShowAll = !window.__sentinelFindingsShowAll;
          }
          renderSentinelStatus(lastPayloadCache ? lastPayloadCache.sentinel : null, currentState);
          break;
        }
        case 'setMemorySubTab': if (typeof setMemorySubTab === 'function') setMemorySubTab(arg); break;
        case 'applyUnifiedPreset': if (typeof applyUnifiedPreset === 'function') applyUnifiedPreset(arg); break;
        case 'toggleSentinelFindingExpand': {
          const bodyEl = actionEl.parentElement;
          const descEl = bodyEl ? bodyEl.querySelector('.sentinel-finding-desc') : null;
          if (descEl) {
            const nowClamped = descEl.classList.toggle('is-clamped');
            actionEl.setAttribute('aria-expanded', nowClamped ? 'false' : 'true');
            actionEl.textContent = nowClamped ? L('Показать полностью', 'Show more') : L('Свернуть', 'Show less');
          }
          break;
        }
        case 'deleteInstinctFromDock': if (typeof deleteInstinctFromDock === 'function') void deleteInstinctFromDock(arg); break;
        case 'fixGuardItemInChat': if (typeof fixGuardItemInChat === 'function') fixGuardItemInChat(actionEl.getAttribute('data-prompt') || arg); break;
        case 'fixGuardAllShieldInChat': if (typeof fixGuardAllShieldInChat === 'function') fixGuardAllShieldInChat(); break;
        case 'runHealthDoctorFixFromDock': if (typeof runHealthDoctorFixFromDock === 'function') void runHealthDoctorFixFromDock(arg || 'fix_all'); break;
        case 'clearGuardDoctorFeedback': if (typeof clearGuardDoctorFeedback === 'function') clearGuardDoctorFeedback(); break;
        case 'clearPitfallsFromDock': if (typeof clearPitfallsFromDock === 'function') void clearPitfallsFromDock(); break;
        case 'resetFragilityFromDock': if (typeof resetFragilityFromDock === 'function') void resetFragilityFromDock(); break;
        case 'resetCircuitFromDock': if (typeof resetCircuitFromDock === 'function') void resetCircuitFromDock(); break;
        case 'initGatesFromDock': if (typeof initGatesFromDock === 'function') void initGatesFromDock(); break;
        case 'jumpGuardFullSection': if (typeof jumpGuardFullSection === 'function') jumpGuardFullSection(arg); break;
        case 'openFragileInGraph': if (typeof openFragileInGraph === 'function') openFragileInGraph(arg); break;
        case 'toggleSetupDoctor': toggleSetupDoctor(); break;
        case 'closeSetupDoctor': closeSetupDoctor(); break;
        case 'loadSetupDoctor': loadSetupDoctor(); break;
        case 'applySetupDoctorItem': applySetupDoctorItem(arg); break;
        case 'runHealthDoctorFix': runHealthDoctorFix(arg); break;
        case 'setRoiTimelineScale': setRoiTimelineScale(arg); break;
        case 'setStatsU3Lens': setStatsU3Lens(arg); break;
        case 'toggleRoiLayerFilter': toggleRoiLayerFilter(arg); break;
        case 'toggleSkillRegistryDrawer': toggleSkillRegistryDrawer(); break;
        case 'searchExternalSkills': searchExternalSkills(); break;
        case 'importExternalSkill': importExternalSkill(actionEl.getAttribute('data-source') || arg, actionEl.getAttribute('data-slug') || ''); break;
        case 'loadSessionEpisodes': loadSessionEpisodes(); break;
        case 'refreshGatesStatus': refreshGatesStatus(); break;
        case 'initGatesMd': initGatesMd(); break;
        case 'loadGraphifyOverview': loadGraphifyOverview(); break;
        case 'loadShortcutDebt': loadShortcutDebt(); break;
        case 'closeGraphDebtDrawer': if (typeof closeGraphDebtDrawer === 'function') closeGraphDebtDrawer(); break;
        case 'resetComboCooldowns': resetComboCooldowns(); break;
        case 'openProjectGraphModal': openProjectGraphModal(); break;
        case 'closeProjectGraphModal': closeProjectGraphModal(); break;
        case 'pgSetGraphMode': pgSetGraphMode(arg); break;
        case 'pgSetViewLevel': pgSetViewLevel(arg); break;
        case 'pgSetLayoutMode': pgSetLayoutMode(arg); break;
        case 'pgDrillIntoFolder': pgDrillIntoFolder(arg); break;
        case 'pgExitFolderDrill': pgExitFolderDrill(); break;
        case 'pgExitToMainView': pgExitToMainView(); break;
        case 'pgOpenFileFromFolder': pgOpenFileFromFolder(arg); break;
        case 'pgRefreshGraph': pgRefreshGraph(); break;
        case 'pgClearSearch': pgClearSearch(); break;
        case 'pgToggleFilter': pgToggleFilter(arg); break;
        case 'pgToggleToolbarPopover': if (typeof pgToggleToolbarPopover === 'function') pgToggleToolbarPopover(arg); break;
        case 'pgZoomStep': pgZoomStep(arg); break;
        case 'pgFilterCluster': pgFilterCluster(arg); break;
        case 'pgClearLayerFilter': pgToggleLayerFilter(null); break;
        case 'pgResetLayeredPositions': pgResetLayeredPositions(); break;
        case 'pgSetInspectorTab': pgSetInspectorTab(arg); break;
        case 'pgSelectNodeById': pgSelectNodeById(arg); break;
        case 'pgFocusSelectedNode': pgFocusSelectedNode(); break;
        case 'pgCopySelectedPath': void pgCopySelectedPath(); break;
        case 'pgSendToComposer': pgSendToComposer(); break;
        case 'pgSetLens': pgSetLens(arg); break;
        case 'pgToggleGitDiffWave': pgToggleGitDiffWave(); break;
        case 'pgSelectCycleIdx': pgSelectCycleIdx(arg); break;
        case 'pgToggleCycleIsolate': pgToggleCycleIsolate(); break;
        case 'pgFocusCycleNode': pgFocusCycleNode(arg); break;
        case 'pgOpenCycleFileSymbols': pgOpenCycleFileSymbols(arg); break;
        case 'pgAddCycleToCart': pgAddCycleToCart(arg); break;
        case 'pgDiagnoseActiveCycle': void pgDiagnoseActiveCycle(arg); break;
        case 'pgStartPathFromSelected': pgStartPathFromSelected(); break;
        case 'pgSwapPathEndpoints': pgSwapPathEndpoints(); break;
        case 'pgClearPath': pgClearPath(); break;
        case 'pgToggleNodeInCart': pgToggleNodeInCart(arg); break;
        case 'pgRemoveFromCart': pgRemoveFromCart(arg); break;
        case 'pgToggleCartAuditMenu': pgToggleCartAuditMenu(); break;
        case 'pgRunCartAudit': void pgRunCartAudit(arg); break;
        case 'pgAddBlastWaveToCart': pgAddBlastWaveToCart(); break;
        case 'pgAddPathToCart': pgAddPathToCart(); break;
        case 'pgClearContextCart': pgClearContextCart(); break;
        case 'pgSendCartToComposer': pgSendCartToComposer(); break;
        case 'pgToggleSemanticSearch': pgToggleSemanticSearch(); break;
        case 'pgExportMermaid': void pgExportMermaid(); break;
        case 'pgExportPng': pgExportPng(); break;
        case 'pgOpenSymbolsForSelected': pgOpenSymbolsForSelected(); break;
        case 'pgExitSymbolsLevel': pgExitSymbolsLevel(arg); break;
        case 'pgChangeChurnDays': pgChangeChurnDays(arg); break;
        case 'pgAddTopHotspotsToCart': pgAddTopHotspotsToCart(); break;
        case 'pgBrowseWorkspaceFolder': void pgBrowseWorkspaceFolder(); break;
        case 'pgToggleAskAiMenu': pgToggleAskAiMenu(); break;
        case 'pgCtxAction': pgRunNodeContextAction(arg); break;
        case 'pgRunAiPreset': void pgRunAiPreset(arg); break;
        case 'pgSubmitCustomAiQuestion': void pgSubmitCustomAiQuestion(); break;
        case 'pgClearAiChat': pgClearAiChat(); break;
        case 'pgCloseAiChat': pgCloseAiChat(); break;
        case 'pgStopAiRequest': pgStopAiRequest(); break;
        case 'pgFocusAiMention': pgFocusAiMention(arg); break;
        case 'pgDismissAiMapCallout': pgDismissAiMapCallout(); break;
        case 'pgExpandAiFromCallout': pgExpandAiFromCallout(); break;
        case 'pgSendAiToComposer': pgSendAiToComposer(); break;
        case 'checkPluginUpdateManual': void checkPluginUpdate({ force: true, silent: false }); break;
        case 'applyPluginUpdateFromPanel': void applyPluginUpdateFromPanel(); break;
        case 'openMascotTour': if (typeof openMascotTour === 'function') openMascotTour(arg); break;
        case 'closeMascotTour': if (typeof closeMascotTour === 'function') closeMascotTour(); break;
        case 'startMascotTourCourse': if (typeof startMascotTourCourse === 'function') startMascotTourCourse(arg); break;
        case 'setMascotSetupField': if (typeof setMascotSetupField === 'function') setMascotSetupField(arg); break;
        case 'applyMascotQuickSetup': if (typeof applyMascotQuickSetup === 'function') applyMascotQuickSetup(arg); break;
        case 'nextMascotTourStep': if (typeof nextMascotTourStep === 'function') nextMascotTourStep(); break;
        case 'prevMascotTourStep': if (typeof prevMascotTourStep === 'function') prevMascotTourStep(); break;
        case 'skipMascotTourChapter': if (typeof skipMascotTourChapter === 'function') skipMascotTourChapter(); break;
        case 'dismissPluginUpdateBanner': void dismissPluginUpdateBanner(); break;
        case 'closePluginUpdateOverlay': closePluginUpdateOverlay(); break;
        case 'hidePluginUpdateToast': hidePluginUpdateToast(); break;
        case 'openChangelogModal':
          if (ev && typeof ev.preventDefault === 'function') ev.preventDefault();
          void openChangelogModal(arg || '');
          break;
        case 'retryLoadChangelog': void openChangelogModal(_changelogSelectedVersion || ''); break;
        case 'closeChangelogModal': closeChangelogModal(); break;
        case 'selectChangelogVersion': selectChangelogVersion(arg); break;
        case 'openDebugLogModal': void openDebugLogModal(); break;
        case 'closeDebugLogModal': closeDebugLogModal(); break;
        case 'refreshDebugLogFromPanel': void refreshDebugLogStatus(true); break;
        case 'setDebugLogMode': void setDebugLogMode(arg); break;
        case 'setDebugLogFilter': void setDebugLogFilter(arg); break;
        case 'exportDebugBundleDownload': void exportDebugBundleDownload(); break;
        case 'copyDebugBundleSummary': void copyDebugBundleSummary(); break;
        case 'clearDebugLogFromPanel': void clearDebugLogFromPanel(); break;
        default: break;
      }
      scheduleSyncAllSlidingPills();
    }

    let _slidingPillRaf = 0;

    function getRelativeOffsetWithin(el, ancestor) {
      let x = 0;
      let y = 0;
      let cur = el;
      while (cur && cur !== ancestor) {
        x += Number(cur.offsetLeft || 0);
        y += Number(cur.offsetTop || 0);
        cur = cur.offsetParent;
        if (cur && cur !== ancestor && typeof ancestor.contains === 'function' && !ancestor.contains(cur)) {
          break;
        }
      }
      return { x, y };
    }

    function syncSlidingPillContainer(container, pillClass, activeSelector) {
      if (!container || typeof container.querySelector !== 'function') return;
      let pill = null;
      const children = container.children || [];
      for (let i = 0; i < children.length; i++) {
        const ch = children[i];
        if (ch && ch.classList && ch.classList.contains(pillClass)) {
          pill = ch;
          break;
        }
      }
      if (!pill && typeof document !== 'undefined' && typeof document.createElement === 'function') {
        pill = document.createElement('span');
        pill.className = pillClass;
        pill.setAttribute('aria-hidden', 'true');
        pill._isSlidingPill = true;
        if (typeof container.insertBefore === 'function') {
          container.insertBefore(pill, container.firstChild || null);
        } else if (typeof container.appendChild === 'function') {
          container.appendChild(pill);
        }
      }
      if (!pill) return;

      const activeBtn = container.querySelector(activeSelector);
      if (
        !activeBtn ||
        typeof activeBtn.offsetWidth !== 'number' ||
        activeBtn.offsetWidth <= 0 ||
        activeBtn.offsetHeight <= 0
      ) {
        if (container.classList) container.classList.remove('has-sliding-pill');
        if (pill.style) pill.style.opacity = '0';
        pill._pillReady = false;
        return;
      }

      const pos = getRelativeOffsetWithin(activeBtn, container);
      const w = activeBtn.offsetWidth;
      const h = activeBtn.offsetHeight;
      const nextTransform = 'translate3d(' + pos.x + 'px, ' + pos.y + 'px, 0)';

      if (!pill._pillReady) {
        if (pill.style) {
          pill.style.transition = 'none';
          pill.style.width = w + 'px';
          pill.style.height = h + 'px';
          pill.style.transform = nextTransform;
          pill.style.opacity = '1';
        }
        if (container.classList) container.classList.add('has-sliding-pill');
        pill._pillReady = true;
        if (typeof requestAnimationFrame === 'function') {
          requestAnimationFrame(function () {
            if (pill && pill.style) pill.style.transition = '';
          });
        } else if (pill.style) {
          pill.style.transition = '';
        }
        return;
      }

      if (pill.style) {
        pill.style.transition = '';
        pill.style.width = w + 'px';
        pill.style.height = h + 'px';
        pill.style.transform = nextTransform;
        pill.style.opacity = '1';
      }
      if (container.classList) container.classList.add('has-sliding-pill');
      // Keep horizontally scrollable tab strips revealing the active pill without vertical scroll jumps
      if (
        typeof container.scrollWidth === 'number' &&
        typeof container.clientWidth === 'number' &&
        container.scrollWidth > container.clientWidth + 1 &&
        typeof container.scrollTo === 'function'
      ) {
        const viewLeft = Number(container.scrollLeft || 0);
        const viewRight = viewLeft + container.clientWidth;
        const targetLeft = pos.x;
        const targetRight = pos.x + w;
        const scrollBehavior = uiPrefersReducedMotion() ? 'auto' : 'smooth';
        if (targetLeft < viewLeft + 4) {
          container.scrollTo({ left: Math.max(0, targetLeft - 6), behavior: scrollBehavior });
        } else if (targetRight > viewRight - 4) {
          container.scrollTo({ left: Math.max(0, targetRight - container.clientWidth + 6), behavior: scrollBehavior });
        }
      }
    }

    function syncAllSlidingPillsNow() {
      if (typeof document === 'undefined' || typeof document.querySelectorAll !== 'function') return;
      document.querySelectorAll('.full-rail-nav').forEach(function (nav) {
        syncSlidingPillContainer(nav, 'rail-active-pill', '.full-rail-btn.is-active');
      });
      document.querySelectorAll('.bugs-top-view-bar').forEach(function (bar) {
        syncSlidingPillContainer(bar, 'top-view-active-pill', ':scope > button.win-btn.active');
      });
      document.querySelectorAll('.bento-subtabs-bar').forEach(function (bar) {
        syncSlidingPillContainer(bar, 'top-view-active-pill', ':scope > button.win-btn.active');
      });
      document.querySelectorAll('.win-btn-group').forEach(function (group) {
        syncSlidingPillContainer(
          group,
          'seg-active-pill',
          ':scope > button.win-btn.active, :scope > button.win-btn.is-active, :scope > button.win-btn[aria-pressed="true"]'
        );
      });
      if (typeof syncFullGuardActivePill === 'function') {
        syncFullGuardActivePill();
      }
    }

    function scheduleSyncAllSlidingPills() {
      if (typeof requestAnimationFrame === 'function') {
        if (_slidingPillRaf) return;
        _slidingPillRaf = requestAnimationFrame(function () {
          _slidingPillRaf = 0;
          syncAllSlidingPillsNow();
        });
        return;
      }
      syncAllSlidingPillsNow();
    }

    const COLLAPSED_CARDS_STORAGE_KEY = 'ag_tunnel_collapsed_cards_v1';
    const OPEN_SPOILERS_STORAGE_KEY = 'ag_tunnel_open_spoilers_v1';
    const INLINE_SECTIONS_STORAGE_KEY = 'ag_tunnel_inline_sections_v1';
    const INLINE_SECTION_IDS = new Set([
      'hwEnginesSection',
      'hwLifecycleSection',
      'expertRamGpuFieldset',
      'sentinelEnginesSection',
      'intelBudgetSection',
      'safetyContoursSection',
      'advisorFineTuneSection',
    ]);
    const COLLAPSIBLE_CARD_IDS = new Set();
    const DEFAULT_COLLAPSED_CARDS_MAP = {};
    const PANEL_SPOILER_IDS = new Set();
    const NESTED_TUNE_SPOILER_IDS = new Set();
    let _lastAppliedSpoilersMap = Object.create(null);
    let _spoilerListenersInitialized = false;
    let _spoilerHydratedFromServer = false;
    const _locallyToggledSpoilers = Object.create(null);

    function setInlineSectionOpen(sectionId, shouldOpen, skipStorage) {
      const id = String(sectionId || '').trim();
      if (!id) return false;
      const box = document.getElementById(id);
      if (!box) return false;
      const nextOpen = Boolean(shouldOpen);
      box.classList.toggle('is-open', nextOpen);
      const trigger = box.querySelector('[data-action="toggleInlineSection"][data-arg="' + id + '"]');
      if (trigger) {
        trigger.setAttribute('aria-expanded', nextOpen ? 'true' : 'false');
      }
      if (!skipStorage) {
        const currentMap = loadBooleanMapFromStorage(INLINE_SECTIONS_STORAGE_KEY, INLINE_SECTION_IDS);
        if (nextOpen) currentMap[id] = true;
        else delete currentMap[id];
        saveBooleanMapToStorage(INLINE_SECTIONS_STORAGE_KEY, currentMap, INLINE_SECTION_IDS);
      }
      if (typeof scheduleSyncAllSlidingPills === 'function') {
        scheduleSyncAllSlidingPills();
      }
      return nextOpen;
    }

    function toggleInlineSection(sectionId) {
      const id = String(sectionId || '').trim();
      if (!id) return false;
      const box = document.getElementById(id);
      if (!box) return false;
      const nextOpen = !box.classList.contains('is-open');
      return setInlineSectionOpen(id, nextOpen, false);
    }

    function restoreInlineSectionsDom() {
      const savedMap = loadBooleanMapFromStorage(INLINE_SECTIONS_STORAGE_KEY, INLINE_SECTION_IDS);
      INLINE_SECTION_IDS.forEach(function (id) {
        setInlineSectionOpen(id, savedMap[id] === true, true);
      });
    }

    restoreInlineSectionsDom();

    function sanitizeBooleanIdMap(rawMap, allowedSet) {
      const out = {};
      if (!rawMap || typeof rawMap !== 'object' || Array.isArray(rawMap)) return out;
      allowedSet.forEach(function (id) {
        if (rawMap[id] === true) out[id] = true;
      });
      return out;
    }

    function areBooleanMapsEqual(a, b, allowedSet) {
      const left = sanitizeBooleanIdMap(a, allowedSet);
      const right = sanitizeBooleanIdMap(b, allowedSet);
      let equal = true;
      allowedSet.forEach(function (id) {
        if (!!left[id] !== !!right[id]) equal = false;
      });
      return equal;
    }

    function loadBooleanMapFromStorage(storageKey, allowedSet) {
      try {
        const raw = localStorage.getItem(storageKey);
        if (!raw) return {};
        return sanitizeBooleanIdMap(JSON.parse(raw), allowedSet);
      } catch {
        return {};
      }
    }

    function saveBooleanMapToStorage(storageKey, map, allowedSet) {
      try {
        localStorage.setItem(storageKey, JSON.stringify(sanitizeBooleanIdMap(map, allowedSet)));
      } catch {}
    }

    function restoreCardBodyDisplay(el) {
      if (!el || !Array.isArray(el._cardBodyDisplayRestore)) return;
      el._cardBodyDisplayRestore.forEach(function (entry) {
        if (!entry || !entry.node) return;
        if (entry.value) {
          entry.node.style.setProperty('display', entry.value, entry.priority || '');
        } else {
          entry.node.style.removeProperty('display');
        }
      });
      el._cardBodyDisplayRestore = null;
    }

    function cancelCardCollapseAnimation(el) {
      if (!el) return;
      el._cardCollapseSeq = (el._cardCollapseSeq || 0) + 1;
      if (el._cardCollapseAnim) {
        try { el._cardCollapseAnim.cancel(); } catch {}
        el._cardCollapseAnim = null;
      }
      if (Array.isArray(el._cardBodyAnims)) {
        el._cardBodyAnims.forEach(function (a) {
          try { a.cancel(); } catch {}
        });
        el._cardBodyAnims = null;
      }
      restoreCardBodyDisplay(el);
      el.classList.remove('is-collapsing', 'is-expanding');
      el.style.overflow = '';
    }

    function animateCardCollapseTransition(el, isCollapsed) {
      if (!el) return;
      const seq = (el._cardCollapseSeq || 0) + 1;
      el._cardCollapseSeq = seq;
      let inFlightH = 0;
      if (el._cardCollapseAnim) {
        inFlightH = uiMeasureLayoutHeight(el);
        try { el._cardCollapseAnim.cancel(); } catch {}
        el._cardCollapseAnim = null;
      }
      if (Array.isArray(el._cardBodyAnims)) {
        el._cardBodyAnims.forEach(function (a) {
          try { a.cancel(); } catch {}
        });
        el._cardBodyAnims = null;
      }
      restoreCardBodyDisplay(el);

      if (!uiCanAnimateEl(el)) {
        el.classList.remove('is-collapsing', 'is-expanding');
        el.style.overflow = '';
        el.classList.toggle('is-collapsed', isCollapsed);
        return;
      }

      const startH = inFlightH > 0 ? inFlightH : uiMeasureLayoutHeight(el);
      const bodyNodes = Array.from(el.children || []).filter(function (ch) {
        return ch && ch.classList && !ch.classList.contains('lg-card-head');
      });

      if (!isCollapsed) {
        el.classList.remove('is-collapsed', 'is-collapsing');
        el.classList.add('is-expanding');
        const endH = uiMeasureLayoutHeight(el);
        if (startH <= 0 || endH <= startH + 1) {
          el.classList.remove('is-expanding');
          el.style.overflow = '';
          return;
        }
        el.style.overflow = 'hidden';
        try {
          const bodyAnims = [];
          bodyNodes.forEach(function (ch) {
            if (typeof ch.animate === 'function') {
              bodyAnims.push(ch.animate(
                [
                  { opacity: 0, transform: 'translate3d(0, -6px, 0)' },
                  { opacity: 1, transform: 'translate3d(0, 0, 0)' }
                ],
                { duration: 220, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' }
              ));
            }
          });
          el._cardBodyAnims = bodyAnims;
          const anim = el.animate(
            [{ height: startH + 'px' }, { height: endH + 'px' }],
            { duration: 260, easing: 'cubic-bezier(0.32, 0.72, 0, 1)' }
          );
          el._cardCollapseAnim = anim;
          anim.onfinish = function () {
            if (el._cardCollapseSeq !== seq) return;
            el._cardCollapseAnim = null;
            el._cardBodyAnims = null;
            el.style.overflow = '';
            el.classList.remove('is-expanding');
            if (typeof syncFullLeftRailStickyOffset === 'function') syncFullLeftRailStickyOffset();
            if (typeof scheduleSyncAllSlidingPills === 'function') scheduleSyncAllSlidingPills();
          };
        } catch {
          el.classList.remove('is-expanding');
          el.style.overflow = '';
        }
        return;
      }

      const capturedDisplays = bodyNodes.map(function (ch) {
        const computedDisp = typeof getComputedStyle === 'function' ? getComputedStyle(ch).display : '';
        return {
          node: ch,
          computedDisp,
          value: ch.style.getPropertyValue('display'),
          priority: ch.style.getPropertyPriority('display'),
        };
      });
      el.classList.remove('is-expanding', 'is-collapsing');
      el.classList.add('is-collapsed');
      const endH = uiMeasureLayoutHeight(el);
      if (startH <= 0 || startH <= endH + 1) {
        el.style.overflow = '';
        return;
      }
      el._cardBodyDisplayRestore = capturedDisplays;
      capturedDisplays.forEach(function (entry) {
        if (entry.computedDisp && entry.computedDisp !== 'none') {
          entry.node.style.setProperty('display', entry.computedDisp, 'important');
        }
      });
      el.classList.add('is-collapsing');
      el.style.overflow = 'hidden';
      try {
        const bodyAnims = [];
        bodyNodes.forEach(function (ch) {
          if (typeof ch.animate === 'function') {
            bodyAnims.push(ch.animate(
              [
                { opacity: 1, transform: 'translate3d(0, 0, 0)' },
                { opacity: 0, transform: 'translate3d(0, -4px, 0)' }
              ],
              { duration: 160, easing: 'ease-out', fill: 'forwards' }
            ));
          }
        });
        el._cardBodyAnims = bodyAnims;
        const anim = el.animate(
          [{ height: startH + 'px' }, { height: endH + 'px' }],
          { duration: 220, easing: 'cubic-bezier(0.32, 0.72, 0, 1)' }
        );
        el._cardCollapseAnim = anim;
        anim.onfinish = function () {
          if (el._cardCollapseSeq !== seq) return;
          if (Array.isArray(el._cardBodyAnims)) {
            el._cardBodyAnims.forEach(function (a) { try { a.cancel(); } catch {} });
          }
          el._cardCollapseAnim = null;
          el._cardBodyAnims = null;
          restoreCardBodyDisplay(el);
          el.style.overflow = '';
          el.classList.remove('is-collapsing');
          if (typeof syncFullLeftRailStickyOffset === 'function') syncFullLeftRailStickyOffset();
        };
      } catch {
        restoreCardBodyDisplay(el);
        el.classList.remove('is-collapsing');
        el.style.overflow = '';
      }
    }

    function cancelSpoilerAnimation(detailsEl) {
      if (!detailsEl) return;
      detailsEl._spoilerSeq = (detailsEl._spoilerSeq || 0) + 1;
      if (detailsEl._spoilerAnim) {
        try { detailsEl._spoilerAnim.cancel(); } catch {}
        detailsEl._spoilerAnim = null;
      }
      if (Array.isArray(detailsEl._spoilerBodyAnims)) {
        detailsEl._spoilerBodyAnims.forEach(function (a) { try { a.cancel(); } catch {} });
        detailsEl._spoilerBodyAnims = null;
      }
      detailsEl.classList.remove('is-expanding', 'is-closing');
      detailsEl.style.overflow = '';
    }

    function animateSpoilerToggle(detailsEl, shouldOpen) {
      if (!detailsEl) return;
      const seq = (detailsEl._spoilerSeq || 0) + 1;
      detailsEl._spoilerSeq = seq;
      let inFlightH = 0;
      if (detailsEl._spoilerAnim) {
        inFlightH = uiMeasureLayoutHeight(detailsEl);
        try { detailsEl._spoilerAnim.cancel(); } catch {}
        detailsEl._spoilerAnim = null;
      }
      if (Array.isArray(detailsEl._spoilerBodyAnims)) {
        detailsEl._spoilerBodyAnims.forEach(function (a) { try { a.cancel(); } catch {} });
        detailsEl._spoilerBodyAnims = null;
      }

      if (!uiCanAnimateEl(detailsEl)) {
        detailsEl.classList.remove('is-expanding', 'is-closing');
        detailsEl.style.overflow = '';
        detailsEl.open = !!shouldOpen;
        return;
      }

      const summary = detailsEl.querySelector(':scope > summary');
      const bodyNodes = Array.from(detailsEl.children || []).filter(function (ch) {
        return ch && ch.tagName && ch.tagName.toUpperCase() !== 'SUMMARY';
      });
      const startH = inFlightH > 0 ? inFlightH : uiMeasureLayoutHeight(detailsEl);

      if (shouldOpen) {
        detailsEl.classList.remove('is-closing');
        detailsEl.classList.add('is-expanding');
        detailsEl.open = true;
        const endH = uiMeasureLayoutHeight(detailsEl);
        if (startH <= 0 || endH <= startH + 1) {
          detailsEl.classList.remove('is-expanding');
          detailsEl.style.overflow = '';
          return;
        }
        detailsEl.style.overflow = 'hidden';
        try {
          const bodyAnims = [];
          bodyNodes.forEach(function (ch) {
            if (typeof ch.animate === 'function') {
              bodyAnims.push(ch.animate(
                [
                  { opacity: 0, transform: 'translate3d(0, -6px, 0)' },
                  { opacity: 1, transform: 'translate3d(0, 0, 0)' }
                ],
                { duration: 210, easing: 'cubic-bezier(0.22, 1, 0.36, 1)' }
              ));
            }
          });
          detailsEl._spoilerBodyAnims = bodyAnims;
          const anim = detailsEl.animate(
            [{ height: startH + 'px' }, { height: endH + 'px' }],
            { duration: 240, easing: 'cubic-bezier(0.32, 0.72, 0, 1)' }
          );
          detailsEl._spoilerAnim = anim;
          anim.onfinish = function () {
            if (detailsEl._spoilerSeq !== seq) return;
            detailsEl._spoilerAnim = null;
            detailsEl._spoilerBodyAnims = null;
            detailsEl.style.overflow = '';
            detailsEl.classList.remove('is-expanding');
            if (typeof syncFullLeftRailStickyOffset === 'function') syncFullLeftRailStickyOffset();
            if (typeof scheduleSyncAllSlidingPills === 'function') scheduleSyncAllSlidingPills();
          };
        } catch {
          detailsEl.classList.remove('is-expanding');
          detailsEl.style.overflow = '';
        }
        return;
      }

      if (!detailsEl.open) {
        detailsEl.classList.remove('is-expanding', 'is-closing');
        detailsEl.style.overflow = '';
        return;
      }

      const cs = typeof getComputedStyle === 'function' ? getComputedStyle(detailsEl) : null;
      const sumCs = (summary && typeof getComputedStyle === 'function') ? getComputedStyle(summary) : null;
      const sumH = summary ? (summary.offsetHeight || uiMeasureLayoutHeight(summary)) : 20;
      const padT = cs ? (parseFloat(cs.paddingTop) || 0) : 0;
      const padB = cs ? (parseFloat(cs.paddingBottom) || 0) : 0;
      const borderT = cs ? (parseFloat(cs.borderTopWidth) || 0) : 0;
      const borderB = cs ? (parseFloat(cs.borderBottomWidth) || 0) : 0;
      const openSumExtra = (detailsEl.classList.contains('expert-spoiler') && sumCs) ? (parseFloat(sumCs.paddingBottom) || 0) : 0;
      const endH = Math.max(24, Math.round(sumH - openSumExtra + padT + padB + borderT + borderB));

      detailsEl.classList.remove('is-expanding');
      detailsEl.classList.add('is-closing');
      if (startH <= 0 || startH <= endH + 1) {
        detailsEl.classList.remove('is-closing');
        detailsEl.style.overflow = '';
        detailsEl.open = false;
        return;
      }
      detailsEl.style.overflow = 'hidden';
      try {
        const bodyAnims = [];
        bodyNodes.forEach(function (ch) {
          if (typeof ch.animate === 'function') {
            bodyAnims.push(ch.animate(
              [
                { opacity: 1, transform: 'translate3d(0, 0, 0)' },
                { opacity: 0, transform: 'translate3d(0, -4px, 0)' }
              ],
              { duration: 150, easing: 'ease-out', fill: 'forwards' }
            ));
          }
        });
        detailsEl._spoilerBodyAnims = bodyAnims;
        const anim = detailsEl.animate(
          [{ height: startH + 'px' }, { height: endH + 'px' }],
          { duration: 200, easing: 'cubic-bezier(0.32, 0.72, 0, 1)' }
        );
        detailsEl._spoilerAnim = anim;
        anim.onfinish = function () {
          if (detailsEl._spoilerSeq !== seq) return;
          if (Array.isArray(detailsEl._spoilerBodyAnims)) {
            detailsEl._spoilerBodyAnims.forEach(function (a) { try { a.cancel(); } catch {} });
          }
          detailsEl._spoilerAnim = null;
          detailsEl._spoilerBodyAnims = null;
          detailsEl.style.overflow = '';
          detailsEl.classList.remove('is-closing');
          detailsEl.open = false;
          if (typeof syncFullLeftRailStickyOffset === 'function') syncFullLeftRailStickyOffset();
        };
      } catch {
        detailsEl.classList.remove('is-closing');
        detailsEl.style.overflow = '';
        detailsEl.open = false;
      }
    }

    function applyCardCollapseState(cardId, collapsed, animateFlip) {
      if (!COLLAPSIBLE_CARD_IDS.has(cardId)) return;
      const el = document.getElementById(cardId);
      if (!el) return;
      const isCollapsed = !!collapsed;
      const wasCollapsed = el.classList.contains('is-collapsed');
      if (animateFlip && uiCanAnimateEl(el) && (wasCollapsed !== isCollapsed || el._cardCollapseAnim)) {
        animateCardCollapseTransition(el, isCollapsed);
      } else {
        cancelCardCollapseAnimation(el);
        el.classList.toggle('is-collapsed', isCollapsed);
      }
      const btn = el.querySelector('.lg-card-collapse-btn[data-arg="' + cardId + '"]');
      if (btn) {
        const labelText = isCollapsed ? L('Показать содержимое блока', 'Expand card content') : L('Скрыть содержимое блока', 'Collapse card content');
        btn.setAttribute('aria-expanded', isCollapsed ? 'false' : 'true');
        btn.setAttribute('aria-label', labelText);
        btn.setAttribute('title', labelText);
      }
    }

    function loadCollapsedCardsFromStorageWithFallback() {
      try {
        const raw = localStorage.getItem(COLLAPSED_CARDS_STORAGE_KEY);
        if (!raw) return Object.assign({}, DEFAULT_COLLAPSED_CARDS_MAP);
        return sanitizeBooleanIdMap(JSON.parse(raw), COLLAPSIBLE_CARD_IDS);
      } catch {
        return Object.assign({}, DEFAULT_COLLAPSED_CARDS_MAP);
      }
    }

    function applyAllCollapsedCardsState(serverMap) {
      const hasServerMap = serverMap && typeof serverMap === 'object' && !Array.isArray(serverMap);
      const map = hasServerMap
        ? sanitizeBooleanIdMap(serverMap, COLLAPSIBLE_CARD_IDS)
        : loadCollapsedCardsFromStorageWithFallback();
      if (hasServerMap) {
        saveBooleanMapToStorage(COLLAPSED_CARDS_STORAGE_KEY, map, COLLAPSIBLE_CARD_IDS);
      }
      COLLAPSIBLE_CARD_IDS.forEach(function (id) {
        applyCardCollapseState(id, !!map[id]);
      });
    }

    function togglePanelCardCollapse(cardId) {
      if (!COLLAPSIBLE_CARD_IDS.has(cardId)) return;
      const map = {};
      COLLAPSIBLE_CARD_IDS.forEach(function (id) {
        const el = document.getElementById(id);
        if (el && el.classList.contains('is-collapsed')) {
          map[id] = true;
        }
      });
      const nextCollapsed = !map[cardId];
      if (nextCollapsed) {
        map[cardId] = true;
      } else {
        delete map[cardId];
      }
      saveBooleanMapToStorage(COLLAPSED_CARDS_STORAGE_KEY, map, COLLAPSIBLE_CARD_IDS);
      applyCardCollapseState(cardId, nextCollapsed, true);
      if (!nextCollapsed) {
        flushVisibleBlockRenders();
        maybeLoadMissingSectionsForBlock(cardId);
        if (
          cardId === 'swarmTelemetryCard' ||
          cardId === 'gpuRamCard' ||
          cardId === 'sentinelSectionCard' ||
          cardId === 'intelligenceBayesianCard' ||
          cardId === 'expertGuardrailsCard'
        ) {
          pollTelemetryTick();
        }
      }
      updateState({ panelCollapsedCards: map });
      scheduleSyncAllSlidingPills();
    }

    function readDomOpenSpoilersMap() {
      const out = {};
      PANEL_SPOILER_IDS.forEach(function (id) {
        const el = document.getElementById(id);
        if (el && el.open) out[id] = true;
      });
      return out;
    }

    function applyAllSpoilersOpenState(serverMap) {
      const hasServerMap = serverMap && typeof serverMap === 'object' && !Array.isArray(serverMap);
      const localMap = loadBooleanMapFromStorage(OPEN_SPOILERS_STORAGE_KEY, PANEL_SPOILER_IDS);
      const map = hasServerMap
        ? sanitizeBooleanIdMap(serverMap, PANEL_SPOILER_IDS)
        : Object.assign({}, localMap);
      if (hasServerMap) {
        NESTED_TUNE_SPOILER_IDS.forEach(function (id) {
          const localToggle = _locallyToggledSpoilers[id];
          if (localToggle) {
            if (Boolean(map[id]) === Boolean(localToggle.open)) {
              delete _locallyToggledSpoilers[id];
            } else {
              // Stale in-memory sidecar server or unrelated patch response dropped nested spoiler state; preserve local toggle.
              if (localToggle.open) map[id] = true;
              else delete map[id];
            }
          } else if (!map[id] && localMap[id] === true) {
            // Preserve locally opened nested tune spoiler even if a stale server strips it from panelOpenSpoilers.
            map[id] = true;
          }
        });
        _spoilerHydratedFromServer = true;
        saveBooleanMapToStorage(OPEN_SPOILERS_STORAGE_KEY, map, PANEL_SPOILER_IDS);
      }
      _lastAppliedSpoilersMap = map;
      PANEL_SPOILER_IDS.forEach(function (id) {
        const el = document.getElementById(id);
        if (!el) return;
        cancelSpoilerAnimation(el);
        const shouldOpen = !!map[id];
        if (el.open !== shouldOpen) {
          el.open = shouldOpen;
        }
      });
    }

    function setupSpoilerPersistence() {
      if (_spoilerListenersInitialized) return;
      _spoilerListenersInitialized = true;
      PANEL_SPOILER_IDS.forEach(function (id) {
        const el = document.getElementById(id);
        if (!el) return;
        const summaryEl = el.querySelector(':scope > summary');
        if (summaryEl) {
          summaryEl.addEventListener('click', function (ev) {
            if (!uiCanAnimateEl(el)) return;
            if (typeof _suppressSummaryClickUntil === 'number' && Date.now() < _suppressSummaryClickUntil) return;
            if (ev.target && ev.target.closest && ev.target.closest('button, input, select, a, .block-move-controls')) return;
            ev.preventDefault();
            const shouldOpen = el.classList.contains('is-closing') ? true : !el.open;
            animateSpoilerToggle(el, shouldOpen);
          });
        }
        el.addEventListener('toggle', function () {
          const domMap = readDomOpenSpoilersMap();
          const changed = !areBooleanMapsEqual(domMap, _lastAppliedSpoilersMap, PANEL_SPOILER_IDS);
          if (changed) {
            _locallyToggledSpoilers[id] = { open: Boolean(el.open), at: Date.now() };
            _lastAppliedSpoilersMap = domMap;
            saveBooleanMapToStorage(OPEN_SPOILERS_STORAGE_KEY, domMap, PANEL_SPOILER_IDS);
            updateState({ panelOpenSpoilers: domMap });
          }
          if (el.open) {
            refreshBlockVisibilityObserver();
            flushVisibleBlockRenders();
            maybeLoadMissingSectionsForBlock(id);
            if (!NESTED_TUNE_SPOILER_IDS.has(id)) {
              pollTelemetryTick();
            }
            if (id === 'expertDetailsBox') {
              if (typeof loadProjectInstincts === 'function') loadProjectInstincts({ silent: true });
              if (typeof refreshGatesStatus === 'function') refreshGatesStatus({ silent: true });
            }
          }
          scheduleSyncAllSlidingPills();
        });
      });
    }

    const DEFAULT_PANEL_BLOCK_ORDER = [
      'agLiveProgressWrap',
      'tasksProgressCard',
      'smartComposerCard',
      'fullGuardRailWrap',
      'unifiedPresetBar',
      'agentModeCard',
      'skillProfilesFieldset',
      'swarmBehaviorCard',
      'swarmTelemetryCard',
      'gpuRamCard',
      'expertRamGpuFieldset',
      'sentinelSectionCard',
      'intelligenceBayesianCard',
      'expertCircuitBox',
      'checkpointsCard',
      'expertPitfallsBox',
      'memoryContextCard',
      'expertKnowledgeBox',
      'panelAppearanceCard',
      'expertProfileCard',
      'expertGuardrailsCard',
      'skillsSectionCard'
    ];
    const BLOCK_ORDER_STORAGE_KEY = 'ag_tunnel_panel_block_order_v1';
    let _suppressSummaryClickUntil = 0;
    let _blockControlsInitialized = false;

    function normalizeBlockOrderList(rawOrder) {
      let candidate = Array.isArray(rawOrder) ? rawOrder : null;
      if (!candidate || candidate.length === 0) {
        try {
          const savedLocal = localStorage.getItem(BLOCK_ORDER_STORAGE_KEY);
          if (savedLocal) {
            const parsed = JSON.parse(savedLocal);
            if (Array.isArray(parsed)) candidate = parsed;
          }
        } catch {}
      }
      const validSet = new Set(DEFAULT_PANEL_BLOCK_ORDER);
      const seen = new Set();
      const out = [];
      const pushUnique = function (id) {
        if (validSet.has(id) && !seen.has(id)) {
          seen.add(id);
          out.push(id);
        }
      };
      if (Array.isArray(candidate)) {
        const trimmed = candidate.map(function (v) { return String(v || '').trim(); });
        const hasExplicitSentinel = trimmed.indexOf('sentinelSectionCard') !== -1;
        const hasExplicitProgress = trimmed.indexOf('agLiveProgressWrap') !== -1;
        for (let i = 0; i < trimmed.length; i++) {
          const id = trimmed[i];
          if (id === 'smartProjectBanner') {
            if (!hasExplicitProgress) pushUnique('agLiveProgressWrap');
            continue;
          }
          if (id === 'telemetrySwarmSpoiler') {
            pushUnique('swarmTelemetryCard');
            continue;
          }
          if (id === 'hardwareResourcesSpoiler') {
            pushUnique('gpuRamCard');
            if (!hasExplicitSentinel) pushUnique('sentinelSectionCard');
            continue;
          }
          pushUnique(id);
          if (id === 'gpuRamCard' && !hasExplicitSentinel) {
            pushUnique('sentinelSectionCard');
          }
        }
      }
      for (let i = 0; i < DEFAULT_PANEL_BLOCK_ORDER.length; i++) {
        const defId = DEFAULT_PANEL_BLOCK_ORDER[i];
        if (!seen.has(defId)) {
          seen.add(defId);
          if (defId === 'smartComposerCard') {
            const anchorIdx = out.indexOf('agLiveProgressWrap');
            if (anchorIdx >= 0) {
              out.splice(anchorIdx + 1, 0, defId);
              continue;
            }
          }
          if (defId === 'liteQuickCard') {
            const anchorIdx = out.indexOf('smartComposerCard');
            if (anchorIdx >= 0) {
              out.splice(anchorIdx + 1, 0, defId);
              continue;
            }
          }
          if (defId === 'fullGuardRailWrap') {
            const anchorIdx = out.indexOf('liteQuickCard');
            if (anchorIdx >= 0) {
              out.splice(anchorIdx + 1, 0, defId);
              continue;
            }
          }
          if (defId === 'unifiedPresetBar') {
            const anchorIdx = out.indexOf('fullGuardRailWrap');
            if (anchorIdx >= 0) {
              out.splice(anchorIdx + 1, 0, defId);
              continue;
            }
          }
          if (defId === 'sentinelSectionCard') {
            const anchorIdx = out.indexOf('gpuRamCard');
            if (anchorIdx >= 0) {
              out.splice(anchorIdx + 1, 0, defId);
              continue;
            }
          }
          if (defId === 'expertKnowledgeBox') {
            const anchorIdx = out.indexOf('expertPitfallsBox');
            if (anchorIdx >= 0) {
              out.splice(anchorIdx + 1, 0, defId);
              continue;
            }
          }
          out.push(defId);
        }
      }
      return out;
    }

    function createBlockMoveControlsElement(blockId) {
      const wrap = document.createElement('div');
      wrap.className = 'block-move-controls';
      wrap.setAttribute('data-block-controls', blockId);
      wrap.innerHTML =
        '<span class="block-drag-handle" data-role="drag-handle" data-block-id="' + escapeHtml(blockId) + '" title="' + L('Перетащите, чтобы изменить порядок блока', 'Drag to reorder card') + '">' +
        '<svg viewBox="0 0 12 12" fill="currentColor" aria-hidden="true">' +
        '<circle cx="3.75" cy="3.75" r="1.25"/><circle cx="8.25" cy="3.75" r="1.25"/>' +
        '<circle cx="3.75" cy="8.25" r="1.25"/><circle cx="8.25" cy="8.25" r="1.25"/>' +
        '</svg></span>';
      return wrap;
    }

    function ensureBlockMoveControls() {
      _blockControlsInitialized = true;
    }

    function getReorderContainers() {
      return [document.querySelector('.window-body')].filter(Boolean);
    }

    function updateBlockControlsStatus() {
      readCurrentDomBlockOrder();
    }

    function syncPinnedWindowBodyCompanions() {
      const guardWrap = document.getElementById('fullGuardRailWrap');
      const doctorBox = document.getElementById('setupDoctorBox');
      if (!guardWrap || !doctorBox || doctorBox.parentElement !== guardWrap) return;
      const guardDrawer = document.getElementById('fullGuardDrawer');
      if (guardDrawer && guardDrawer.parentElement === guardWrap && guardDrawer.nextSibling !== doctorBox) {
        guardWrap.insertBefore(doctorBox, guardDrawer.nextSibling);
      }
    }

    function applyPanelBlockOrder(rawOrder, syncLocal) {
      ensureBlockMoveControls();
      const order = normalizeBlockOrderList(rawOrder);
      if (syncLocal) {
        try {
          localStorage.setItem(BLOCK_ORDER_STORAGE_KEY, JSON.stringify(order));
        } catch {}
      }
      const rankMap = Object.create(null);
      for (let i = 0; i < order.length; i++) {
        rankMap[order[i]] = i;
      }

      const containers = getReorderContainers();
      for (let c = 0; c < containers.length; c++) {
        const parent = containers[c];
        const blocks = Array.from(parent.children).filter(function (node) {
          return node.classList && node.classList.contains('reorderable-block');
        });
        if (blocks.length < 2) continue;
        const sorted = blocks.slice().sort(function (a, b) {
          const ra = rankMap[a.id] !== undefined ? rankMap[a.id] : 999;
          const rb = rankMap[b.id] !== undefined ? rankMap[b.id] : 999;
          return ra - rb;
        });
        let changed = false;
        for (let i = 0; i < blocks.length; i++) {
          if (blocks[i] !== sorted[i]) {
            changed = true;
            break;
          }
        }
        if (changed) {
          for (let i = 0; i < sorted.length; i++) {
            parent.appendChild(sorted[i]);
          }
        }
      }
      syncPinnedWindowBodyCompanions();
      updateBlockControlsStatus();
      refreshBlockVisibilityObserver();
    }

    function readCurrentDomBlockOrder() {
      const out = [];
      const seen = new Set();
      const containers = getReorderContainers();
      for (let c = 0; c < containers.length; c++) {
        const parent = containers[c];
        const blocks = Array.from(parent.children).filter(function (node) {
          return node.classList && node.classList.contains('reorderable-block');
        });
        for (let i = 0; i < blocks.length; i++) {
          const id = blocks[i].id;
          if (id && !seen.has(id)) {
            seen.add(id);
            out.push(id);
          }
        }
      }
      for (let i = 0; i < DEFAULT_PANEL_BLOCK_ORDER.length; i++) {
        const defId = DEFAULT_PANEL_BLOCK_ORDER[i];
        if (!seen.has(defId)) {
          seen.add(defId);
          if (defId === 'smartComposerCard') {
            const anchorIdx = out.indexOf('agLiveProgressWrap');
            if (anchorIdx >= 0) {
              out.splice(anchorIdx + 1, 0, defId);
              continue;
            }
          }
          if (defId === 'liteQuickCard') {
            const anchorIdx = out.indexOf('smartComposerCard');
            if (anchorIdx >= 0) {
              out.splice(anchorIdx + 1, 0, defId);
              continue;
            }
          }
          if (defId === 'fullGuardRailWrap') {
            const anchorIdx = out.indexOf('liteQuickCard');
            if (anchorIdx >= 0) {
              out.splice(anchorIdx + 1, 0, defId);
              continue;
            }
          }
          if (defId === 'unifiedPresetBar') {
            const anchorIdx = out.indexOf('fullGuardRailWrap');
            if (anchorIdx >= 0) {
              out.splice(anchorIdx + 1, 0, defId);
              continue;
            }
          }
          if (defId === 'sentinelSectionCard') {
            const anchorIdx = out.indexOf('gpuRamCard');
            if (anchorIdx >= 0) {
              out.splice(anchorIdx + 1, 0, defId);
              continue;
            }
          }
          if (defId === 'expertKnowledgeBox') {
            const anchorIdx = out.indexOf('expertPitfallsBox');
            if (anchorIdx >= 0) {
              out.splice(anchorIdx + 1, 0, defId);
              continue;
            }
          }
          out.push(defId);
        }
      }
      return out;
    }

    function recordFlipRects(nodes) {
      const map = new Map();
      for (let i = 0; i < nodes.length; i++) {
        map.set(nodes[i], nodes[i].getBoundingClientRect());
      }
      return map;
    }

    function playFlipAnimation(nodes, prevRects, excludeNode) {
      for (let i = 0; i < nodes.length; i++) {
        const node = nodes[i];
        if (node === excludeNode) continue;
        const first = prevRects.get(node);
        if (!first) continue;
        const last = node.getBoundingClientRect();
        const dy = first.top - last.top;
        if (Math.abs(dy) < 1) continue;
        node.style.transition = 'none';
        node.style.transform = 'translate3d(0, ' + dy + 'px, 0)';
        window.requestAnimationFrame(function () {
          node.style.transition = 'transform 0.26s cubic-bezier(0.22, 1, 0.36, 1)';
          node.style.transform = '';
          setTimeout(function () {
            node.style.transition = '';
          }, 270);
        });
      }
    }

    function persistCurrentBlockOrder(statusMsg) {
      const nextOrder = readCurrentDomBlockOrder();
      try {
        localStorage.setItem(BLOCK_ORDER_STORAGE_KEY, JSON.stringify(nextOrder));
      } catch {}
      updateBlockControlsStatus();
      updateState({ panelBlockOrder: nextOrder });
      if (statusMsg) flashStatus(statusMsg);
    }

    const DISMISSED_UPDATE_VERSION_KEY = 'tunnel_dismissed_update_ver_v1';
    let _latestPluginUpdateCheck = null;
    let _latestPluginUpdateStatus = null;
    let _pluginUpdateCheckInFlight = false;
    let _pluginUpdatePollTimer = null;
    let _pluginUpdateToastState = null;
    let _pluginUpdateToastTimer = null;
    let _pluginUpdateOverlayDismissed = false;
    let _pluginUpdateOpSeq = 0;
    let _pluginUpdatePollFailCount = 0;
    const PLUGIN_UPDATE_MAX_POLL_FAILURES = 4;

    function getDismissedUpdateVersion() {
      try {
        return String(localStorage.getItem(DISMISSED_UPDATE_VERSION_KEY) || '').trim();
      } catch {
        return '';
      }
    }

    function setDismissedUpdateVersion(ver) {
      try {
        const clean = String(ver || '').trim();
        if (clean) localStorage.setItem(DISMISSED_UPDATE_VERSION_KEY, clean);
        else localStorage.removeItem(DISMISSED_UPDATE_VERSION_KEY);
      } catch {}
    }

    function clearPluginUpdatePollTimer() {
      if (_pluginUpdatePollTimer) {
        clearTimeout(_pluginUpdatePollTimer);
        _pluginUpdatePollTimer = null;
      }
    }

    function clearPluginUpdateToastTimer() {
      if (_pluginUpdateToastTimer) {
        clearTimeout(_pluginUpdateToastTimer);
        _pluginUpdateToastTimer = null;
      }
    }

    function renderPluginUpdateToast() {
      const toastEl = document.getElementById('pluginUpdateToast');
      const textEl = document.getElementById('pluginUpdateToastText');
      const closeBtn = document.getElementById('pluginUpdateToastCloseBtn');
      if (!toastEl) return;

      if (!_pluginUpdateToastState) {
        toastEl.style.display = 'none';
        toastEl.classList.remove('is-ok', 'is-info', 'is-error');
        return;
      }

      const kind = _pluginUpdateToastState.kind;
      if (typeof hidePanelStatusToast === 'function') hidePanelStatusToast();
      toastEl.style.display = 'flex';
      toastEl.classList.toggle('is-info', kind === 'checking');
      toastEl.classList.toggle('is-ok', kind === 'up_to_date');
      toastEl.classList.toggle('is-error', kind === 'error');

      if (textEl) {
        if (kind === 'checking') {
          textEl.textContent = L('Проверка обновлений на GitHub…', 'Checking GitHub for updates…');
        } else if (kind === 'up_to_date') {
          textEl.textContent =
            L('Доступных обновлений нет', 'No updates available') +
            (_pluginUpdateToastState.version ? (' (v' + _pluginUpdateToastState.version + ')') : '');
        } else {
          textEl.textContent =
            L('Не удалось проверить обновления: ', 'Failed to check for updates: ') +
            (_pluginUpdateToastState.error || L('сеть недоступна', 'network error'));
        }
      }

      if (closeBtn) {
        closeBtn.style.display = kind === 'checking' ? 'none' : 'inline-flex';
        const closeLabel = L('Закрыть уведомление', 'Close notification');
        closeBtn.title = closeLabel;
        closeBtn.setAttribute('aria-label', closeLabel);
      }
    }

    function showPluginUpdateToast(state, autoHideMs) {
      clearPluginUpdateToastTimer();
      _pluginUpdateToastState = state || null;
      renderPluginUpdateToast();
      const ttl = Number(autoHideMs) || 0;
      if (_pluginUpdateToastState && ttl > 0) {
        _pluginUpdateToastTimer = setTimeout(() => {
          _pluginUpdateToastTimer = null;
          _pluginUpdateToastState = null;
          renderPluginUpdateToast();
        }, ttl);
      }
    }

    function hidePluginUpdateToast() {
      clearPluginUpdateToastTimer();
      _pluginUpdateToastState = null;
      renderPluginUpdateToast();
    }

    function schedulePluginUpdatePoll(delayMs) {
      clearPluginUpdatePollTimer();
      if (document.visibilityState === 'hidden') return;
      const waitMs = Number.isFinite(Number(delayMs)) && Number(delayMs) >= 0 ? Number(delayMs) : 350;
      _pluginUpdatePollTimer = setTimeout(() => {
        void pollPluginUpdateStatus();
      }, waitMs);
    }

    if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
      document.addEventListener('visibilitychange', () => {
        if (document.visibilityState === 'visible' && _latestPluginUpdateStatus && _latestPluginUpdateStatus.active) {
          void pollPluginUpdateStatus();
        }
      });
    }

    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('beforeunload', () => {
        clearPluginUpdatePollTimer();
        clearPluginUpdateToastTimer();
        if (typeof clearInitialHydrateRetryTimer === 'function') {
          clearInitialHydrateRetryTimer();
        }
      });
    }

    function closePluginUpdateOverlay() {
      _pluginUpdateOverlayDismissed = true;
      const overlay = document.getElementById('pluginUpdateOverlay');
      if (overlay) {
        overlay.style.display = 'none';
        overlay.classList.remove('is-busy', 'is-done', 'is-error');
      }
      if (document.body) {
        document.body.classList.remove('is-plugin-updating');
      }
    }

    function renderPluginUpdateOverlay(st, info) {
      const overlay = document.getElementById('pluginUpdateOverlay');
      if (!overlay) return;

      const iconEl = document.getElementById('pluginUpdateOverlayIcon');
      const titleEl = document.getElementById('pluginUpdateOverlayTitle');
      const descEl = document.getElementById('pluginUpdateOverlayDesc');
      const progressWrap = document.getElementById('pluginUpdateProgressWrap');
      const progressFill = document.getElementById('pluginUpdateProgressFill');
      const stageEl = document.getElementById('pluginUpdateProgressStage');
      const pctEl = document.getElementById('pluginUpdateProgressPct');
      const errorEl = document.getElementById('pluginUpdateOverlayError');
      const actionsEl = document.getElementById('pluginUpdateOverlayActions');
      const retryBtn = document.getElementById('pluginUpdateOverlayRetryBtn');
      const closeBtn = document.getElementById('pluginUpdateOverlayCloseBtn');

      const isBusy = Boolean(st && st.active);
      const isDone = Boolean(!isBusy && st && st.phase === 'done' && st.needsRestart && !st.dismissed);
      const isErr = Boolean(!isBusy && st && st.phase === 'error' && st.error && !st.dismissed);

      if (isBusy) {
        _pluginUpdateOverlayDismissed = false;
      }

      if ((!isBusy && !isDone && !isErr) || (!isBusy && _pluginUpdateOverlayDismissed)) {
        overlay.style.display = 'none';
        overlay.classList.remove('is-busy', 'is-done', 'is-error');
        if (document.body) document.body.classList.remove('is-plugin-updating');
        return;
      }

      overlay.style.display = 'flex';
      overlay.classList.toggle('is-busy', isBusy);
      overlay.classList.toggle('is-done', isDone);
      overlay.classList.toggle('is-error', isErr);
      if (document.body) document.body.classList.add('is-plugin-updating');

      const verStr = String((st && st.targetVersion) || (info && info.latestVersion) || '').trim();
      const verSuffix = verStr ? (' v' + verStr) : '';
      const localizedStatusText = st
        ? (isRu() ? (st.statusTextRu || st.statusText) : (st.statusTextEn || st.statusText))
        : '';

      if (isBusy) {
        const rawPct = Number(st.percent || 0);
        const pct = Math.max(5, Math.min(100, Number.isFinite(rawPct) ? Math.round(rawPct) : 5));
        let stageLabel = L('Подготовка…', 'Preparing…');
        if (st.phase === 'downloading') {
          stageLabel = L('Скачивание с GitHub', 'Downloading from GitHub');
        } else if (st.phase === 'extracting') {
          stageLabel = L('Проверка и распаковка', 'Verifying & extracting');
        } else if (st.phase === 'installing') {
          stageLabel = L('Установка с сохранением настроек', 'Installing (preserving settings)');
        }
        if (iconEl) iconEl.textContent = '⬇';
        if (titleEl) titleEl.textContent = L('Идёт обновление', 'Updating') + verSuffix;
        if (descEl) descEl.textContent = localizedStatusText || L('Пожалуйста, не закрывайте окно…', 'Please keep this window open…');
        if (progressWrap) progressWrap.style.display = 'flex';
        if (progressFill) {
          progressFill.style.width = pct + '%';
          progressFill.style.setProperty('--fill-scale', (Math.max(0, Math.min(100, Number(pct) || 0)) / 100).toFixed(4));
        }
        if (stageEl) stageEl.textContent = stageLabel;
        if (pctEl) pctEl.textContent = pct + '%';
        if (errorEl) {
          errorEl.style.display = 'none';
          errorEl.textContent = '';
        }
        if (actionsEl) actionsEl.style.display = 'none';
        if (retryBtn) retryBtn.style.display = 'none';
      } else if (isDone) {
        if (iconEl) iconEl.textContent = '✓';
        if (titleEl) titleEl.textContent = L('Обновление' + verSuffix + ' установлено', 'Updated to' + verSuffix);
        if (descEl) {
          descEl.textContent = L(
            'Настройки сохранены. Перезагрузите Google Antigravity, чтобы применить изменения.',
            'Settings preserved. Restart Google Antigravity to apply changes.'
          );
        }
        if (progressWrap) progressWrap.style.display = 'flex';
        if (progressFill) {
          progressFill.style.width = '100%';
          progressFill.style.setProperty('--fill-scale', '1');
        }
        if (stageEl) stageEl.textContent = L('Готово · Требуется перезагрузка', 'Done · Restart required');
        if (pctEl) pctEl.textContent = '100%';
        if (errorEl) {
          errorEl.style.display = 'none';
          errorEl.textContent = '';
        }
        if (actionsEl) actionsEl.style.display = 'flex';
        if (retryBtn) retryBtn.style.display = 'none';
        if (closeBtn) closeBtn.textContent = L('Понятно', 'Got it');
      } else if (isErr) {
        if (iconEl) iconEl.textContent = '✕';
        if (titleEl) titleEl.textContent = L('Ошибка при установке обновления', 'Update installation failed');
        if (descEl) descEl.textContent = L('Настройки не затронуты.', 'Your settings were not affected.');
        if (progressWrap) progressWrap.style.display = 'none';
        if (errorEl) {
          errorEl.style.display = 'block';
          errorEl.textContent = localizedStatusText || String(st.error || L('Неизвестная ошибка', 'Unknown error'));
        }
        if (actionsEl) actionsEl.style.display = 'flex';
        if (retryBtn) {
          retryBtn.style.display = 'inline-flex';
          retryBtn.textContent = L('↻ Повторить', '↻ Retry');
        }
        if (closeBtn) closeBtn.textContent = L('Закрыть', 'Close');
      }
    }

    function renderPluginUpdateBanner(checkInfo, statusInfo) {
      if (checkInfo !== undefined) _latestPluginUpdateCheck = checkInfo;
      if (statusInfo !== undefined) _latestPluginUpdateStatus = statusInfo;

      const info = _latestPluginUpdateCheck;
      const st = _latestPluginUpdateStatus;
      const banner = document.getElementById('pluginUpdateBanner');
      const badgeEl = document.getElementById('pluginUpdateBadge');
      const textEl = document.getElementById('pluginUpdateBannerText');
      const linkEl = document.getElementById('pluginUpdateReleaseLink');
      const applyBtn = document.getElementById('pluginUpdateApplyBtn');
      const dismissBtn = document.getElementById('pluginUpdateDismissBtn');
      const hdrBtn = document.getElementById('checkPluginUpdateBtn');
      const hdrDot = document.getElementById('headerUpdateDot');

      const isBusy = Boolean(st && st.active);
      const isDone = Boolean(!isBusy && st && st.phase === 'done' && st.needsRestart && !st.dismissed);
      const isErr = Boolean(!isBusy && st && st.phase === 'error' && st.error && !st.dismissed);
      const hasUpdate = Boolean(info && info.ok && info.updateAvailable && info.latestVersion);
      const dismissedVer = getDismissedUpdateVersion();
      const isSuppressed = Boolean(hasUpdate && !isBusy && !isDone && !isErr && dismissedVer && dismissedVer === String(info.latestVersion));

      if (hdrDot) {
        hdrDot.style.display = (hasUpdate || isBusy) && !isDone ? 'inline-block' : 'none';
      }
      if (hdrBtn) {
        hdrBtn.classList.toggle('has-update', Boolean(hasUpdate && !isDone));
      }

      if (!banner) {
        renderPluginUpdateOverlay(st, info);
        renderPluginUpdateToast();
        return;
      }
      if (!isBusy && !isDone && !isErr && (!hasUpdate || isSuppressed)) {
        banner.style.display = 'none';
        banner.classList.remove('is-busy', 'is-done', 'is-error');
        renderPluginUpdateOverlay(st, info);
        renderPluginUpdateToast();
        return;
      }

      banner.style.display = 'flex';
      banner.classList.toggle('is-busy', isBusy);
      banner.classList.toggle('is-done', isDone);
      banner.classList.toggle('is-error', isErr);

      const localizedStatusText = st
        ? (isRu() ? (st.statusTextRu || st.statusText) : (st.statusTextEn || st.statusText))
        : '';

      if (isBusy) {
        if (badgeEl) badgeEl.textContent = L('Обновление', 'Updating');
        if (textEl) {
          const pct = Number(st.percent || 0);
          textEl.textContent = (localizedStatusText || L('Установка обновления...', 'Installing update...')) + (pct > 0 ? (' (' + pct + '%)') : '');
        }
        if (applyBtn) {
          applyBtn.style.display = 'inline-flex';
          applyBtn.disabled = true;
          applyBtn.textContent = L('Установка...', 'Installing...');
        }
        if (dismissBtn) dismissBtn.style.display = 'none';
      } else if (isDone) {
        if (badgeEl) badgeEl.textContent = L('Готово', 'Updated');
        if (textEl) {
          textEl.textContent = localizedStatusText || L('Обновлено ✓ Перезапустите Google Antigravity.', 'Updated ✓ Restart Google Antigravity.');
        }
        if (applyBtn) {
          applyBtn.style.display = 'none';
          applyBtn.disabled = false;
        }
        if (dismissBtn) dismissBtn.style.display = 'inline-flex';
      } else if (isErr) {
        if (badgeEl) badgeEl.textContent = L('Ошибка', 'Error');
        if (textEl) {
          textEl.textContent = localizedStatusText || String(st.error || L('Не удалось обновить расширение', 'Plugin update failed'));
        }
        if (applyBtn) {
          applyBtn.style.display = 'inline-flex';
          applyBtn.disabled = false;
          applyBtn.textContent = L('↻ Повторить', '↻ Retry');
        }
        if (dismissBtn) dismissBtn.style.display = 'inline-flex';
      } else {
        if (badgeEl) badgeEl.textContent = 'v' + String(info.latestVersion);
        if (textEl) {
          textEl.textContent =
            L('Доступна версия v', 'New version v') +
            String(info.latestVersion) +
            L(' (сейчас v', ' available (current v') +
            String(info.currentVersion || '?') +
            ')';
        }
        if (applyBtn) {
          applyBtn.style.display = 'inline-flex';
          applyBtn.disabled = false;
          applyBtn.textContent = L('Да, обновить', 'Yes, update');
          applyBtn.title = L('Скачать и установить обновление с GitHub с сохранением настроек', 'Download and install update from GitHub while preserving settings');
        }
        if (dismissBtn) {
          dismissBtn.style.display = 'inline-flex';
          dismissBtn.title = L('Позже', 'Later');
        }
      }

      if (linkEl) {
        const relUrl = info && typeof info.releaseUrl === 'string' ? info.releaseUrl.trim() : '';
        if (relUrl || hasUpdate || isDone) {
          linkEl.href = relUrl || 'https://github.com/vaszuevvas-coder/antigravity-model-router/releases';
          linkEl.style.display = 'inline-flex';
          linkEl.textContent = L('Что нового', 'What\'s new');
          if (info && info.releaseNotes) linkEl.title = String(info.releaseNotes);
        } else {
          linkEl.style.display = 'none';
        }
      }
      renderPluginUpdateOverlay(st, info);
      renderPluginUpdateToast();
    }

    function handlePluginUpdatePollFailure(seq, reason) {
      if (seq !== _pluginUpdateOpSeq) return;
      _pluginUpdatePollFailCount += 1;
      if (_latestPluginUpdateStatus && _latestPluginUpdateStatus.active) {
        if (_pluginUpdatePollFailCount < PLUGIN_UPDATE_MAX_POLL_FAILURES) {
          const backoffMs = Math.min(2500, 350 * Math.pow(2, _pluginUpdatePollFailCount - 1));
          schedulePluginUpdatePoll(backoffMs);
          return;
        }
        clearPluginUpdatePollTimer();
        const errMsg = reason || L('Потеряна связь со статусом обновления плагина', 'Lost connection while polling plugin update status');
        renderPluginUpdateBanner(undefined, {
          ok: false,
          active: false,
          phase: 'error',
          targetVersion: _latestPluginUpdateStatus.targetVersion || (_latestPluginUpdateCheck && _latestPluginUpdateCheck.latestVersion) || '',
          error: errMsg,
          statusTextRu: errMsg,
          statusTextEn: errMsg,
          dismissed: false,
        });
        flashStatus(L('Ошибка обновления: ', 'Update error: ') + errMsg);
        return;
      }
      clearPluginUpdatePollTimer();
    }

    async function pollPluginUpdateStatus() {
      const seq = _pluginUpdateOpSeq;
      try {
        const res = await panelFetch('/api/plugin/update-status', { method: 'GET' });
        if (seq !== _pluginUpdateOpSeq) return;
        if (!res || !res.ok) {
          handlePluginUpdatePollFailure(seq, L('Сервер обновления временно недоступен', 'Plugin update status endpoint error'));
          return;
        }
        const data = await res.json().catch(function () { return null; });
        if (seq !== _pluginUpdateOpSeq) return;
        if (!data || typeof data !== 'object') {
          handlePluginUpdatePollFailure(seq, L('Некорректный ответ статуса обновления', 'Invalid update status response'));
          return;
        }
        _pluginUpdatePollFailCount = 0;
        const st = (data && data.status) || null;
        renderPluginUpdateBanner(undefined, st);
        if (st && st.active) {
          schedulePluginUpdatePoll();
        } else {
          clearPluginUpdatePollTimer();
          if (st && st.phase === 'done' && st.needsRestart) {
            flashStatus(L('Плагин обновлён · Перезапустите Google Antigravity ✓', 'Plugin updated · Restart Google Antigravity ✓'));
            void refreshAll({ silent: true });
          } else if (st && st.phase === 'error' && st.error) {
            flashStatus(L('Ошибка обновления: ', 'Update error: ') + st.error);
          }
        }
      } catch {
        handlePluginUpdatePollFailure(seq, L('Ошибка связи при опросе статуса обновления', 'Network error polling plugin update status'));
      }
    }

    async function checkPluginUpdate(opts) {
      const o = (opts && typeof opts === 'object') ? opts : {};
      const force = Boolean(o.force);
      const silent = o.silent !== false;
      if (_pluginUpdateCheckInFlight) return null;
      const seq = _pluginUpdateOpSeq;
      _pluginUpdateCheckInFlight = true;
      const hdrBtn = document.getElementById('checkPluginUpdateBtn');
      if (!silent) {
        if (hdrBtn) hdrBtn.disabled = true;
        flashStatus(L('Проверка обновлений на GitHub...', 'Checking GitHub for updates...'));
        showPluginUpdateToast({ kind: 'checking' }, 0);
      }
      if (force) {
        setDismissedUpdateVersion('');
      }
      const clearStaleCheckingToast = function () {
        if (typeof _pluginUpdateToastState !== 'undefined' && _pluginUpdateToastState && _pluginUpdateToastState.kind === 'checking') {
          if (typeof hidePluginUpdateToast === 'function') hidePluginUpdateToast();
        }
      };
      try {
        const url = force ? '/api/plugin/update-check?force=1' : '/api/plugin/update-check';
        const res = await panelFetch(url, { method: 'GET' });
        if (seq !== _pluginUpdateOpSeq) {
          clearStaleCheckingToast();
          return null;
        }
        if (!res || !res.ok) {
          if (!silent) {
            flashStatus(L('Не удалось проверить обновления', 'Failed to check for updates'));
            showPluginUpdateToast({ kind: 'error', error: L('ошибка ответа сервера', 'server error') }, 6000);
          }
          return null;
        }
        const data = await res.json();
        if (seq !== _pluginUpdateOpSeq) {
          clearStaleCheckingToast();
          return null;
        }
        if (!data || typeof data !== 'object') {
          if (!silent) {
            showPluginUpdateToast({ kind: 'error', error: L('некорректный ответ сервера', 'invalid server response') }, 6000);
          }
          return null;
        }
        renderPluginUpdateBanner(data, data.status || null);
        if (data.status && data.status.active) {
          schedulePluginUpdatePoll();
        }
        if (!silent) {
          if (data.ok === false) {
            flashStatus(L('Ошибка проверки обновлений: ', 'Update check failed: ') + (data.error || L('сеть недоступна', 'network error')));
            showPluginUpdateToast({ kind: 'error', error: data.error || L('сеть недоступна', 'network error') }, 6000);
          } else if (data.updateAvailable) {
            hidePluginUpdateToast();
            flashStatus(L('Доступно обновление v', 'Update available: v') + data.latestVersion + ' ✓');
          } else {
            showPluginUpdateToast({ kind: 'up_to_date', version: data.currentVersion || '' }, 4500);
            flashStatus(L('Доступных обновлений нет', 'No updates available') + (data.currentVersion ? (' (v' + data.currentVersion + ')') : '') + ' ✓');
          }
        }
        return data;
      } catch {
        if (seq !== _pluginUpdateOpSeq) {
          clearStaleCheckingToast();
          return null;
        }
        if (!silent) {
          flashStatus(L('Ошибка связи при проверке обновлений', 'Connection error checking updates'));
          showPluginUpdateToast({ kind: 'error', error: L('ошибка связи', 'connection error') }, 6000);
        }
        return null;
      } finally {
        _pluginUpdateCheckInFlight = false;
        if (hdrBtn) hdrBtn.disabled = false;
      }
    }

    async function applyPluginUpdateFromPanel() {
      const seq = ++_pluginUpdateOpSeq;
      _pluginUpdatePollFailCount = 0;
      clearPluginUpdatePollTimer();
      if (typeof hidePluginUpdateToast === 'function') hidePluginUpdateToast();
      const info = _latestPluginUpdateCheck || {};
      setDismissedUpdateVersion('');
      _pluginUpdateOverlayDismissed = false;
      renderPluginUpdateBanner(undefined, {
        ok: true,
        active: true,
        phase: 'downloading',
        percent: 5,
        targetVersion: info.latestVersion || '',
        statusTextRu: 'Запуск загрузки обновления с GitHub…',
        statusTextEn: 'Starting plugin update from GitHub…',
        error: '',
        dismissed: false,
      });
      try {
        flashStatus(L('Запуск загрузки обновления с GitHub...', 'Starting plugin update from GitHub...'));
        const res = await panelFetch('/api/plugin/update-apply', {
          method: 'POST',
          body: JSON.stringify({
            downloadUrl: info.downloadUrl || '',
            targetVersion: info.latestVersion || '',
          }),
        });
        if (seq !== _pluginUpdateOpSeq) return;
        const data = res ? await res.json().catch(function () { return null; }) : null;
        if (seq !== _pluginUpdateOpSeq) return;
        const statusObj = (data && data.status && typeof data.status === 'object' && !Array.isArray(data.status))
          ? data.status
          : null;
        if (!res || !res.ok || !data || data.ok === false) {
          clearPluginUpdatePollTimer();
          const errMsg =
            (data && typeof data.error === 'string' && data.error.trim()) ||
            (statusObj && typeof statusObj.error === 'string' && statusObj.error.trim()) ||
            L('сбой запуска обновления', 'failed to start update');
          const errStatus = (statusObj && statusObj.phase === 'error')
            ? Object.assign({}, statusObj, {
                ok: false,
                active: false,
                phase: 'error',
                error: statusObj.error || errMsg,
                statusTextRu: statusObj.statusTextRu || errMsg,
                statusTextEn: statusObj.statusTextEn || errMsg,
                dismissed: false,
              })
            : {
                ok: false,
                active: false,
                phase: 'error',
                targetVersion: (statusObj && statusObj.targetVersion) || info.latestVersion || '',
                error: errMsg,
                statusTextRu: errMsg,
                statusTextEn: errMsg,
                dismissed: false,
              };
          renderPluginUpdateBanner(undefined, errStatus);
          flashStatus(L('Ошибка обновления: ', 'Update error: ') + errMsg);
        } else if (statusObj) {
          renderPluginUpdateBanner(undefined, statusObj);
          if (statusObj.active) {
            schedulePluginUpdatePoll();
          } else {
            clearPluginUpdatePollTimer();
            if (statusObj.phase === 'done' && statusObj.needsRestart) {
              flashStatus(L('Плагин обновлён · Перезапустите Google Antigravity ✓', 'Plugin updated · Restart Google Antigravity ✓'));
              void refreshAll({ silent: true });
            } else if (data.error || statusObj.error) {
              flashStatus(L('Ошибка обновления: ', 'Update error: ') + (data.error || statusObj.error));
            }
          }
        } else {
          schedulePluginUpdatePoll();
        }
      } catch {
        if (seq !== _pluginUpdateOpSeq) return;
        const netMsg = L('Ошибка связи при установке обновления', 'Connection error installing update');
        renderPluginUpdateBanner(undefined, {
          ok: false,
          active: false,
          phase: 'error',
          targetVersion: info.latestVersion || '',
          error: netMsg,
          statusTextRu: netMsg,
          statusTextEn: netMsg,
          dismissed: false,
        });
        flashStatus(netMsg);
      }
    }

    async function dismissPluginUpdateBanner() {
      const seq = ++_pluginUpdateOpSeq;
      clearPluginUpdatePollTimer();
      if (typeof hidePluginUpdateToast === 'function') hidePluginUpdateToast();
      _pluginUpdateOverlayDismissed = true;
      if (_latestPluginUpdateCheck && _latestPluginUpdateCheck.latestVersion) {
        setDismissedUpdateVersion(_latestPluginUpdateCheck.latestVersion);
      }
      try {
        const res = await panelFetch('/api/plugin/update-dismiss', { method: 'POST', body: '{}' });
        if (seq !== _pluginUpdateOpSeq) return;
        const data = res ? await res.json().catch(function () { return null; }) : null;
        if (seq !== _pluginUpdateOpSeq) return;
        const statusObj = (res && res.ok && data && data.ok !== false && data.status && typeof data.status === 'object' && !Array.isArray(data.status))
          ? data.status
          : null;
        _latestPluginUpdateStatus = statusObj || { active: false, phase: 'idle', dismissed: true };
      } catch {
        if (seq !== _pluginUpdateOpSeq) return;
        _latestPluginUpdateStatus = { active: false, phase: 'idle', dismissed: true };
      }
      if (seq !== _pluginUpdateOpSeq) return;
      renderPluginUpdateBanner(undefined, _latestPluginUpdateStatus);
    }

    function resetPanelBlockOrder() {
      ensureBlockMoveControls();
      try {
        localStorage.removeItem(BLOCK_ORDER_STORAGE_KEY);
      } catch {}
      const containers = getReorderContainers();
      for (let c = 0; c < containers.length; c++) {
        const siblings = Array.from(containers[c].children).filter(function (n) {
          return n.classList && n.classList.contains('reorderable-block');
        });
        const rects = recordFlipRects(siblings);
        applyPanelBlockOrder(DEFAULT_PANEL_BLOCK_ORDER);
        playFlipAnimation(siblings, rects, null);
      }
      updateState({ panelBlockOrder: DEFAULT_PANEL_BLOCK_ORDER.slice() });
      flashStatus(L('Восстановлен исходный порядок блоков ✓', 'Default card order restored ✓'));
    }

    // =========================================================================
    // Global Styled Tooltip Portal (replaces native browser [title] popups)
    // =========================================================================
    const _tooltipSavedTitles = typeof WeakMap === 'function' ? new WeakMap() : null;
    let _stashedTooltipEls = [];
    let _customTooltipInitialized = false;
    let _activeTooltipOwner = null;
    let _activeTooltipText = '';
    let _tooltipShowTimer = 0;
    let _tooltipLastHideAt = 0;
    let _tooltipPointerX = null;
    let _tooltipFocusShown = false;
    let _tooltipClickSuppressedOwner = null;
    let _tooltipEscapeDismissedOwner = null;
    let _tooltipMenuSuppressedTrigger = null;
    let _tooltipMutationObserver = null;
    let _restoringTooltipTitles = false;

    function isCustomSelectMenuOpen() {
      if (typeof _openCustomSelectId !== 'undefined' && Boolean(_openCustomSelectId)) {
        return true;
      }
      const menu = typeof document !== 'undefined' ? document.getElementById('lgCustomSelectMenu') : null;
      return Boolean(menu && !menu.hidden && menu.classList && menu.classList.contains('is-open'));
    }

    function isProtectedBySuppressedMenu(el) {
      if (!_tooltipMenuSuppressedTrigger || !el || !isCustomSelectMenuOpen()) return false;
      if (el === _tooltipMenuSuppressedTrigger) return true;
      return typeof el.contains === 'function' && el.contains(_tooltipMenuSuppressedTrigger);
    }

    function isTooltipHostNode(node) {
      if (!node || typeof node.tagName !== 'string') return false;
      if (node.nodeType !== undefined && node.nodeType !== 1) return false;
      const tag = String(node.tagName).toUpperCase();
      return tag !== 'HTML' && tag !== 'BODY' && tag !== 'HEAD' && tag !== 'TITLE' && tag !== 'SCRIPT' && tag !== 'STYLE';
    }

    function isTooltipElementHovered(el) {
      if (!el || typeof el.matches !== 'function') return false;
      try {
        return Boolean(el.matches(':hover'));
      } catch {
        return false;
      }
    }

    function findTooltipOwner(startNode) {
      let cur = startNode;
      while (cur && typeof cur.tagName === 'string') {
        if (!isTooltipHostNode(cur)) break;
        if (_tooltipSavedTitles && _tooltipSavedTitles.has(cur)) return cur;
        if (typeof cur.getAttribute === 'function') {
          const t = cur.getAttribute('title');
          if (typeof t === 'string' && t.trim() !== '') return cur;
        }
        cur = cur.parentElement || null;
      }
      return null;
    }

    function stashTooltipTitle(el) {
      if (!el || typeof el.getAttribute !== 'function') return '';
      const live = el.getAttribute('title');
      if (_tooltipSavedTitles && _tooltipSavedTitles.has(el)) {
        if (typeof live === 'string' && live.trim() !== '') {
          _tooltipSavedTitles.set(el, live);
          if (typeof el.removeAttribute === 'function') el.removeAttribute('title');
          if (_stashedTooltipEls.indexOf(el) === -1) _stashedTooltipEls.push(el);
          return live;
        }
        return _tooltipSavedTitles.get(el) || '';
      }
      if (typeof live !== 'string' || !live.trim()) return '';
      if (_tooltipSavedTitles) {
        _tooltipSavedTitles.set(el, live);
        if (typeof el.removeAttribute === 'function') el.removeAttribute('title');
        if (_stashedTooltipEls.indexOf(el) === -1) _stashedTooltipEls.push(el);
      }
      return live;
    }

    function stashAncestorTooltipTitles(ownerEl) {
      let cur = ownerEl ? (ownerEl.parentElement || null) : null;
      while (cur && isTooltipHostNode(cur)) {
        stashTooltipTitle(cur);
        cur = cur.parentElement || null;
      }
    }

    function restoreTooltipTitle(el) {
      if (!el || !_tooltipSavedTitles || !_tooltipSavedTitles.has(el)) return;
      const orig = _tooltipSavedTitles.get(el);
      _tooltipSavedTitles.delete(el);
      if (typeof el.getAttribute === 'function' && typeof el.setAttribute === 'function') {
        const cur = el.getAttribute('title');
        if ((cur === null || cur === '') && orig) {
          const prevRestoring = _restoringTooltipTitles;
          _restoringTooltipTitles = true;
          try {
            el.setAttribute('title', orig);
          } finally {
            if (!prevRestoring) {
              if (_tooltipMutationObserver && typeof _tooltipMutationObserver.takeRecords === 'function') {
                try { _tooltipMutationObserver.takeRecords(); } catch {}
              }
              _restoringTooltipTitles = false;
            }
          }
        }
      }
    }

    function setTooltipTitle(el, text) {
      if (!el) return;
      const nextText = typeof text === 'string' ? text : String(text == null ? '' : text);
      if ((_tooltipSavedTitles && _tooltipSavedTitles.has(el)) || isProtectedBySuppressedMenu(el)) {
        if (nextText.trim()) {
          if (_tooltipSavedTitles) _tooltipSavedTitles.set(el, nextText);
          if (_stashedTooltipEls.indexOf(el) === -1) _stashedTooltipEls.push(el);
          if (typeof el.removeAttribute === 'function' && el.getAttribute('title') !== null) {
            el.removeAttribute('title');
          }
          if (el === _activeTooltipOwner && !isCustomSelectMenuOpen()) {
            _activeTooltipText = nextText;
            const tipEl = document.getElementById('agCustomTooltip');
            if (tipEl && !tipEl.hidden) {
              tipEl.textContent = nextText;
              positionCustomTooltip(tipEl, el, _tooltipPointerX);
            }
          }
        } else {
          if (_tooltipSavedTitles) _tooltipSavedTitles.delete(el);
          const idx = _stashedTooltipEls.indexOf(el);
          if (idx !== -1) _stashedTooltipEls.splice(idx, 1);
          if (typeof el.removeAttribute === 'function') el.removeAttribute('title');
          if (el === _activeTooltipOwner) hideCustomTooltip();
        }
        return;
      }
      if (typeof el.getAttribute === 'function' && typeof el.setAttribute === 'function') {
        if (nextText.trim()) {
          if (el.getAttribute('title') !== nextText) {
            el.setAttribute('title', nextText);
          }
        } else if (el.getAttribute('title') !== null) {
          el.removeAttribute('title');
        }
      }
    }

    function positionCustomTooltip(tipEl, ownerEl, anchorX) {
      if (!tipEl || !ownerEl || typeof ownerEl.getBoundingClientRect !== 'function') return false;
      const rect = ownerEl.getBoundingClientRect();
      if (!rect || (rect.width === 0 && rect.height === 0)) return false;

      const rawVw = Math.max(200, Number(window.innerWidth) || 800);
      const clientW = (typeof document !== 'undefined' && document.documentElement && document.documentElement.clientWidth)
        ? Number(document.documentElement.clientWidth)
        : rawVw;
      const vw = Math.max(200, Math.min(rawVw, clientW > 0 ? clientW : rawVw));
      const vh = Math.max(160, Number(window.innerHeight) || 600);
      tipEl.style.left = '0px';
      tipEl.style.top = '0px';
      tipEl.style.maxWidth = Math.min(370, Math.max(160, vw - 16)) + 'px';
      tipEl.hidden = false;

      const measuredW = (typeof tipEl.getBoundingClientRect === 'function' ? tipEl.getBoundingClientRect().width : 0) || tipEl.offsetWidth || 180;
      const tipW = Math.min(vw - 16, Math.max(48, Number(measuredW) || 180));
      const tipH = Math.max(22, Number(tipEl.offsetHeight) || 28);
      const centerX = (rect.width > 260 && typeof anchorX === 'number' && anchorX >= rect.left && anchorX <= rect.right)
        ? anchorX
        : (rect.left + rect.width * 0.5);
      const left = Math.max(8, Math.min(centerX - tipW * 0.5, vw - tipW - 8));

      const gap = 7;
      const spaceBelow = vh - rect.bottom - 8;
      const spaceAbove = rect.top - 8;
      const placeTop = spaceBelow < tipH + gap && spaceAbove > spaceBelow;
      let top;
      if (placeTop) {
        top = Math.max(8, rect.top - tipH - gap);
        tipEl.setAttribute('data-placement', 'top');
      } else {
        top = Math.min(vh - tipH - 8, rect.bottom + gap);
        tipEl.setAttribute('data-placement', 'bottom');
      }

      tipEl.style.left = Math.round(left) + 'px';
      tipEl.style.top = Math.round(top) + 'px';
      return true;
    }

    function showCustomTooltipNow(ownerEl, text) {
      const tipEl = document.getElementById('agCustomTooltip');
      if (!tipEl || !ownerEl || ownerEl.isConnected === false) return;
      tipEl.textContent = text;
      tipEl.classList.remove('is-visible');
      tipEl.setAttribute('aria-hidden', 'false');
      if (!positionCustomTooltip(tipEl, ownerEl, _tooltipPointerX)) {
        hideCustomTooltip();
        return;
      }
      if (typeof window !== 'undefined' && typeof window.requestAnimationFrame === 'function') {
        window.requestAnimationFrame(function () {
          if (_activeTooltipOwner === ownerEl && !tipEl.hidden) {
            tipEl.classList.add('is-visible');
          }
        });
      } else {
        tipEl.classList.add('is-visible');
      }
    }

    function dismissCustomTooltipVisual() {
      if (_tooltipShowTimer) {
        clearTimeout(_tooltipShowTimer);
        _tooltipShowTimer = 0;
      }
      _tooltipFocusShown = false;
      const tipEl = document.getElementById('agCustomTooltip');
      if (tipEl && !tipEl.hidden) {
        _tooltipLastHideAt = Date.now();
        tipEl.classList.remove('is-visible');
        tipEl.setAttribute('aria-hidden', 'true');
        tipEl.hidden = true;
      }
    }

    function hideCustomTooltip() {
      dismissCustomTooltipVisual();
      const prevRestoring = _restoringTooltipTitles;
      _restoringTooltipTitles = true;
      try {
        if (_tooltipMenuSuppressedTrigger && isCustomSelectMenuOpen()) {
          const remaining = [];
          while (_stashedTooltipEls.length > 0) {
            const el = _stashedTooltipEls.pop();
            if (isProtectedBySuppressedMenu(el)) {
              remaining.push(el);
            } else {
              restoreTooltipTitle(el);
            }
          }
          _stashedTooltipEls = remaining;
        } else {
          while (_stashedTooltipEls.length > 0) {
            restoreTooltipTitle(_stashedTooltipEls.pop());
          }
        }
        if (_activeTooltipOwner) {
          if (!isProtectedBySuppressedMenu(_activeTooltipOwner)) {
            restoreTooltipTitle(_activeTooltipOwner);
          }
          _activeTooltipOwner = null;
        }
        _activeTooltipText = '';
        _tooltipClickSuppressedOwner = null;
      } finally {
        if (!prevRestoring) {
          if (_tooltipMutationObserver && typeof _tooltipMutationObserver.takeRecords === 'function') {
            try { _tooltipMutationObserver.takeRecords(); } catch {}
          }
          _restoringTooltipTitles = false;
        }
      }
    }

    function suppressTooltipForOpenMenu(triggerEl) {
      hideCustomTooltip();
      _tooltipMenuSuppressedTrigger = triggerEl || null;
      if (!triggerEl) return;
      stashTooltipTitle(triggerEl);
      stashAncestorTooltipTitles(triggerEl);
    }

    function releaseTooltipForClosedMenu() {
      _tooltipMenuSuppressedTrigger = null;
      hideCustomTooltip();
    }

    function activateTooltipHover(owner) {
      if (!owner) return;
      if (isCustomSelectMenuOpen()) {
        hideCustomTooltip();
        return;
      }
      if (_activeTooltipOwner && _activeTooltipOwner.isConnected === false) {
        hideCustomTooltip();
      }
      if (owner === _activeTooltipOwner) {
        const refreshed = stashTooltipTitle(owner);
        if (refreshed && refreshed !== _activeTooltipText) {
          _activeTooltipText = refreshed;
          const tipEl = document.getElementById('agCustomTooltip');
          if (tipEl && !tipEl.hidden) {
            tipEl.textContent = refreshed;
            positionCustomTooltip(tipEl, owner, _tooltipPointerX);
          }
        }
        return;
      }
      _tooltipEscapeDismissedOwner = null;
      hideCustomTooltip();
      const text = stashTooltipTitle(owner);
      if (!text) return;
      stashAncestorTooltipTitles(owner);
      _activeTooltipOwner = owner;
      _activeTooltipText = text;
      const inProjectGraph = Boolean(owner && typeof owner.closest === 'function' && owner.closest('#projectGraphModal'));
      const delay = inProjectGraph
        ? ((Date.now() - _tooltipLastHideAt < 400) ? 500 : 750)
        : ((Date.now() - _tooltipLastHideAt < 220) ? 300 : 700);
      _tooltipShowTimer = setTimeout(function () {
        _tooltipShowTimer = 0;
        if (!isCustomSelectMenuOpen() && _activeTooltipOwner === owner && _tooltipClickSuppressedOwner !== owner) {
          showCustomTooltipNow(owner, _activeTooltipText || text);
        }
      }, delay);
    }

    function syncMutatedTooltipTitle(target) {
      if (_restoringTooltipTitles) return;
      if (!target || typeof target.getAttribute !== 'function') return;
      const live = target.getAttribute('title');
      if (typeof live !== 'string' || !live.trim()) return;
      const protectedByMenu = isProtectedBySuppressedMenu(target);
      const isTracked = target === _activeTooltipOwner || _stashedTooltipEls.indexOf(target) !== -1 || protectedByMenu;
      if (!isTracked) {
        if (!isCustomSelectMenuOpen() && !_activeTooltipOwner && target !== _tooltipEscapeDismissedOwner && isTooltipElementHovered(target)) {
          activateTooltipHover(target);
        }
        return;
      }
      if (_tooltipSavedTitles) {
        _tooltipSavedTitles.set(target, live);
        if (typeof target.removeAttribute === 'function') target.removeAttribute('title');
        if (_stashedTooltipEls.indexOf(target) === -1) _stashedTooltipEls.push(target);
      }
      if (!isCustomSelectMenuOpen() && target === _activeTooltipOwner) {
        _activeTooltipText = live;
        const tipEl = document.getElementById('agCustomTooltip');
        if (tipEl && !tipEl.hidden) {
          tipEl.textContent = live;
          positionCustomTooltip(tipEl, target, _tooltipPointerX);
        }
      }
    }

    function initCustomTooltipController() {
      if (_customTooltipInitialized) return;
      if (typeof document === 'undefined' || typeof document.addEventListener !== 'function') return;
      _customTooltipInitialized = true;

      if (typeof MutationObserver === 'function' && !_tooltipMutationObserver) {
        const obsRoot = document.body || document.documentElement;
        if (obsRoot) {
          try {
            _tooltipMutationObserver = new MutationObserver(function (mutations) {
              if (_restoringTooltipTitles) return;
              for (let i = 0; i < mutations.length; i++) {
                const m = mutations[i];
                if (m && m.type === 'attributes' && m.attributeName === 'title') {
                  syncMutatedTooltipTitle(m.target);
                }
              }
            });
            _tooltipMutationObserver.observe(obsRoot, { attributes: true, attributeFilter: ['title'], subtree: true });
          } catch {
            _tooltipMutationObserver = null;
          }
        }
      }

      document.addEventListener('mouseover', function (ev) {
        _tooltipPointerX = (ev && typeof ev.clientX === 'number') ? ev.clientX : null;
        if (isCustomSelectMenuOpen()) {
          hideCustomTooltip();
          return;
        }
        const owner = findTooltipOwner(ev ? ev.target : null);
        if (!owner) {
          if (_activeTooltipOwner) hideCustomTooltip();
          return;
        }
        if (owner === _tooltipEscapeDismissedOwner) _tooltipEscapeDismissedOwner = null;
        activateTooltipHover(owner);
      });

      document.addEventListener('mousemove', function (ev) {
        _tooltipPointerX = (ev && typeof ev.clientX === 'number') ? ev.clientX : null;
        if (isCustomSelectMenuOpen()) {
          if (_activeTooltipOwner) hideCustomTooltip();
          else dismissCustomTooltipVisual();
          return;
        }
        if (_activeTooltipOwner) {
          if (_activeTooltipOwner.isConnected === false) {
            hideCustomTooltip();
            return;
          }
          if (typeof _activeTooltipOwner.getAttribute === 'function' && _activeTooltipOwner.getAttribute('title')) {
            syncMutatedTooltipTitle(_activeTooltipOwner);
          }
          return;
        }
        const owner = findTooltipOwner(ev ? ev.target : null);
        if (owner && owner !== _tooltipEscapeDismissedOwner) {
          activateTooltipHover(owner);
        }
      });

      document.addEventListener('mouseout', function (ev) {
        const nextOwner = findTooltipOwner(ev ? ev.relatedTarget : null);
        if (_tooltipEscapeDismissedOwner && nextOwner !== _tooltipEscapeDismissedOwner) {
          _tooltipEscapeDismissedOwner = null;
        }
        if (isCustomSelectMenuOpen()) {
          hideCustomTooltip();
          return;
        }
        if (!_activeTooltipOwner) return;
        if (nextOwner === _activeTooltipOwner) return;
        hideCustomTooltip();
      });

      document.addEventListener('focusin', function (ev) {
        if (isCustomSelectMenuOpen()) {
          hideCustomTooltip();
          return;
        }
        const target = ev ? ev.target : null;
        let isFocusVisible = false;
        try {
          isFocusVisible = Boolean(target && typeof target.matches === 'function' && target.matches(':focus-visible'));
        } catch {}
        if (!isFocusVisible) return;
        const owner = findTooltipOwner(target);
        if (!owner || owner === _activeTooltipOwner) return;
        _tooltipEscapeDismissedOwner = null;
        hideCustomTooltip();
        const text = stashTooltipTitle(owner);
        if (!text) return;
        stashAncestorTooltipTitles(owner);
        _activeTooltipOwner = owner;
        _activeTooltipText = text;
        _tooltipFocusShown = true;
        _tooltipPointerX = null;
        showCustomTooltipNow(owner, text);
      });

      document.addEventListener('focusout', function () {
        if (_tooltipFocusShown) hideCustomTooltip();
      });

      // Keep title stashed until mouseout so clicking never exposes native tooltip under stationary cursor
      document.addEventListener('pointerdown', function () {
        if (_activeTooltipOwner) {
          _tooltipClickSuppressedOwner = _activeTooltipOwner;
        }
        dismissCustomTooltipVisual();
      }, true);

      document.addEventListener('keydown', function (ev) {
        if (!ev) return;
        if (ev.key === 'Escape') {
          _tooltipEscapeDismissedOwner = _activeTooltipOwner;
          hideCustomTooltip();
        } else if (ev.key === 'Enter' || ev.key === ' ') {
          hideCustomTooltip();
        }
      }, true);

      if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
        window.addEventListener('scroll', hideCustomTooltip, true);
        window.addEventListener('resize', hideCustomTooltip);
        window.addEventListener('blur', hideCustomTooltip);
      }
    }

    initCustomTooltipController();

    // =========================================================================
    // In-App Changelog ("What's new") & Diagnostic Debug Logger Modals
    // =========================================================================
    let _changelogData = null;
    let _changelogDataLang = '';
    let _changelogSelectedVersion = '';
    let _changelogSearchQuery = '';
    let _changelogLoading = false;
    let _changelogError = '';
    let _debugLogFilter = 'all';
    let _debugLastStatus = null;
    let _debugLastEntries = [];
    let _debugLastError = '';
    let _clientErrorLogCount = 0;
    let _clientErrorWindowStart = 0;

    function appendFormattedInlineText(parentEl, rawText) {
      if (!parentEl) return;
      const text = String(rawText || '');
      const tokenRe = /(`[^`]+`|\*\*[^*]+\*\*)/g;
      let lastIdx = 0;
      let match;
      while ((match = tokenRe.exec(text)) !== null) {
        if (match.index > lastIdx) {
          parentEl.appendChild(document.createTextNode(text.slice(lastIdx, match.index)));
        }
        const tok = match[0];
        if (tok.startsWith('`') && tok.endsWith('`') && tok.length >= 2) {
          const codeEl = document.createElement('code');
          codeEl.textContent = tok.slice(1, -1);
          parentEl.appendChild(codeEl);
        } else if (tok.startsWith('**') && tok.endsWith('**') && tok.length >= 4) {
          const strongEl = document.createElement('strong');
          strongEl.textContent = tok.slice(2, -2);
          parentEl.appendChild(strongEl);
        } else {
          parentEl.appendChild(document.createTextNode(tok));
        }
        lastIdx = tokenRe.lastIndex;
      }
      if (lastIdx < text.length) {
        parentEl.appendChild(document.createTextNode(text.slice(lastIdx)));
      }
    }

    function versionMatchesQuery(ver, q) {
      if (!q) return true;
      if (String(ver.version || '').toLowerCase().indexOf(q) !== -1) return true;
      if (String(ver.date || '').toLowerCase().indexOf(q) !== -1) return true;
      const secs = Array.isArray(ver.sections) ? ver.sections : [];
      for (let i = 0; i < secs.length; i++) {
        if (String(secs[i].title || '').toLowerCase().indexOf(q) !== -1) return true;
        const items = Array.isArray(secs[i].items) ? secs[i].items : [];
        for (let j = 0; j < items.length; j++) {
          const hay = (String(items[j].lead || '') + ' ' + String(items[j].text || '') + ' ' + (items[j].subitems || []).join(' ')).toLowerCase();
          if (hay.indexOf(q) !== -1) return true;
        }
      }
      return false;
    }

    function buildModalErrorBox(message, retryAction) {
      const box = document.createElement('div');
      box.className = 'tunnel-modal-error-box';
      const msgDiv = document.createElement('div');
      msgDiv.textContent = String(message || '');
      box.appendChild(msgDiv);
      if (retryAction) {
        const retryBtn = document.createElement('button');
        retryBtn.type = 'button';
        retryBtn.className = 'win-btn';
        retryBtn.setAttribute('data-action', retryAction);
        retryBtn.textContent = L('↻ Повторить', '↻ Retry');
        box.appendChild(retryBtn);
      }
      return box;
    }

    function renderChangelogModal() {
      const listEl = document.getElementById('changelogVersionList');
      const bodyEl = document.getElementById('changelogVersionBody');
      const curBadge = document.getElementById('changelogCurrentBadge');
      const ghLink = document.getElementById('changelogGithubLink');
      const titleEl = document.getElementById('changelogModalTitle');
      const searchEl = document.getElementById('changelogSearchInput');
      if (titleEl) titleEl.textContent = L('История изменений', 'Changelog');
      if (searchEl) searchEl.placeholder = L('Поиск по версиям и изменениям...', 'Search versions & changes...');
      if (!listEl || !bodyEl) return;

      const data = _changelogData;
      listEl.innerHTML = '';
      bodyEl.innerHTML = '';

      if (_changelogError && !data) {
        listEl.classList.add('is-empty');
        bodyEl.appendChild(buildModalErrorBox(_changelogError, 'retryLoadChangelog'));
        return;
      }
      if (!data || _changelogLoading) {
        listEl.classList.add('is-empty');
        const loadingMsg = document.createElement('div');
        loadingMsg.className = 'tunnel-modal-empty';
        loadingMsg.textContent = L('Загрузка истории изменений…', 'Loading changelog…');
        bodyEl.appendChild(loadingMsg);
        return;
      }
      if (curBadge && data.currentVersion) {
        curBadge.textContent = 'v' + String(data.currentVersion);
      }
      if (ghLink && data.releaseUrl) {
        ghLink.href = data.releaseUrl;
      }

      const allVersions = Array.isArray(data.versions) ? data.versions : [];
      const q = String(_changelogSearchQuery || '').trim().toLowerCase();
      const filtered = q ? allVersions.filter(function (v) { return versionMatchesQuery(v, q); }) : allVersions;

      if (filtered.length === 0) {
        listEl.classList.add('is-empty');
        const emptyListMsg = document.createElement('div');
        emptyListMsg.className = 'tunnel-modal-empty';
        emptyListMsg.textContent = q
          ? L('Ничего не найдено по запросу.', 'No matching versions or changes.')
          : L('История изменений пока пуста.', 'Changelog is empty.');
        bodyEl.appendChild(emptyListMsg);
        return;
      }
      listEl.classList.remove('is-empty');

      let selected = null;
      for (let i = 0; i < filtered.length; i++) {
        if (filtered[i].version === _changelogSelectedVersion) {
          selected = filtered[i];
          break;
        }
      }
      if (!selected) {
        selected = filtered[0];
        _changelogSelectedVersion = selected.version;
      }

      for (let i = 0; i < filtered.length; i++) {
        const v = filtered[i];
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'changelog-ver-btn' + (v.version === selected.version ? ' active' : '');
        btn.setAttribute('data-action', 'selectChangelogVersion');
        btn.setAttribute('data-arg', String(v.version));
        btn.setAttribute('role', 'tab');
        btn.setAttribute('aria-selected', v.version === selected.version ? 'true' : 'false');

        const verSpan = document.createElement('span');
        verSpan.textContent = 'v' + String(v.version);
        btn.appendChild(verSpan);

        if (v.isRemotePending) {
          const tag = document.createElement('span');
          tag.className = 'changelog-ver-tag is-new';
          tag.textContent = L('Новая', 'New');
          btn.appendChild(tag);
        } else if (v.isCurrent) {
          const tag = document.createElement('span');
          tag.className = 'changelog-ver-tag';
          tag.textContent = L('Текущая', 'Current');
          btn.appendChild(tag);
        }
        listEl.appendChild(btn);
      }

      const head = document.createElement('div');
      head.className = 'changelog-ver-head';
      const headTitle = document.createElement('div');
      headTitle.className = 'changelog-ver-heading';
      headTitle.textContent = 'v' + String(selected.version) + (selected.isRemotePending
        ? L(' · Доступна к установке', ' · Available to install')
        : (selected.isCurrent ? L(' · Установлена сейчас', ' · Currently installed') : ''));
      head.appendChild(headTitle);
      if (selected.date) {
        const dateEl = document.createElement('span');
        dateEl.className = 'changelog-ver-date';
        dateEl.textContent = String(selected.date);
        head.appendChild(dateEl);
      }
      bodyEl.appendChild(head);

      const sections = Array.isArray(selected.sections) ? selected.sections : [];
      if (sections.length === 0) {
        const noSec = document.createElement('div');
        noSec.className = 'tunnel-modal-empty';
        noSec.textContent = L('Для этой версии нет подробных заметок.', 'No detailed release notes for this version.');
        bodyEl.appendChild(noSec);
        return;
      }

      for (let sIdx = 0; sIdx < sections.length; sIdx++) {
        const sec = sections[sIdx];
        const secTitle = document.createElement('h4');
        secTitle.className = 'changelog-sec-title';
        appendFormattedInlineText(secTitle, String(sec.title || ''));
        bodyEl.appendChild(secTitle);

        const ul = document.createElement('ul');
        ul.className = 'changelog-items-ul';
        const items = Array.isArray(sec.items) ? sec.items : [];
        for (let k = 0; k < items.length; k++) {
          const it = items[k];
          const li = document.createElement('li');
          if (it.lead) {
            const strong = document.createElement('strong');
            strong.textContent = String(it.lead) + (it.text ? ': ' : '');
            li.appendChild(strong);
          }
          if (it.text) {
            appendFormattedInlineText(li, it.text);
          }
          if (Array.isArray(it.subitems) && it.subitems.length > 0) {
            const subUl = document.createElement('ul');
            subUl.className = 'changelog-subitems-ul';
            for (let m = 0; m < it.subitems.length; m++) {
              const subLi = document.createElement('li');
              appendFormattedInlineText(subLi, it.subitems[m]);
              subUl.appendChild(subLi);
            }
            li.appendChild(subUl);
          }
          ul.appendChild(li);
        }
        bodyEl.appendChild(ul);
      }
    }

    let _changelogReqSeq = 0;

    function invalidateChangelogForLanguage(nextLang) {
      const targetLang = normalizeUiLanguage(nextLang || getUiLanguage());
      if (_changelogData && _changelogDataLang !== targetLang) {
        _changelogData = null;
        _changelogDataLang = '';
      }
      const chModal = document.getElementById('changelogModalOverlay');
      if (chModal && chModal.style.display === 'flex') {
        void openChangelogModal(_changelogSelectedVersion || 'latest');
      }
    }

    async function openChangelogModal(preferredVersion) {
      const overlay = document.getElementById('changelogModalOverlay');
      if (!overlay) return;
      const seq = ++_changelogReqSeq;
      const reqLang = normalizeUiLanguage(getUiLanguage());
      animateModalOverlayState(overlay, true, { display: 'flex', cardSelector: '.tunnel-modal-card' });
      const curBadge = document.getElementById('changelogCurrentBadge');
      const footerVer = document.getElementById('footerPluginVersion');
      if (curBadge && footerVer && String(footerVer.textContent || '').trim()) {
        const rawFooterVer = String(footerVer.textContent).trim();
        const verMatch = rawFooterVer.match(/v\d+\.\d+(?:\.\d+)?(?:-[0-9A-Za-z.-]+)?/i);
        if (verMatch) {
          curBadge.textContent = verMatch[0];
        }
      }
      _changelogSearchQuery = '';
      _changelogError = '';
      if (_changelogData && _changelogDataLang !== reqLang) {
        _changelogData = null;
        _changelogDataLang = '';
      }
      _changelogLoading = !_changelogData;
      const searchEl = document.getElementById('changelogSearchInput');
      if (searchEl) searchEl.value = '';
      if (preferredVersion && preferredVersion !== 'latest') {
        _changelogSelectedVersion = String(preferredVersion).replace(/^v/i, '');
      } else {
        _changelogSelectedVersion = '';
      }
      renderChangelogModal();
      try {
        const res = await panelFetch('/api/plugin/changelog?lang=' + encodeURIComponent(reqLang), { method: 'GET' });
        if (seq !== _changelogReqSeq) return;
        if (!res || !res.ok) {
          const stCode = res ? res.status : 0;
          _changelogError = stCode === 404
            ? L(
              'Сервер панели работает на старой версии — перезапустите Google Antigravity, чтобы активировать встроенную историю изменений.',
              'Panel server is running an older version — restart Google Antigravity to activate the built-in changelog.'
            )
            : L('Не удалось загрузить историю изменений (HTTP ' + stCode + ').', 'Failed to load changelog (HTTP ' + stCode + ').');
          return;
        }
        const data = await res.json();
        if (seq !== _changelogReqSeq) return;
        if (data && data.ok) {
          if (normalizeUiLanguage(getUiLanguage()) !== reqLang) return;
          _changelogData = data;
          _changelogDataLang = normalizeUiLanguage(data.lang || reqLang);
          if (!_changelogSelectedVersion && Array.isArray(data.versions) && data.versions.length > 0) {
            _changelogSelectedVersion = data.versions[0].version;
          }
        } else {
          _changelogError = L('Некорректный ответ сервера при загрузке истории изменений.', 'Invalid server response loading changelog.');
        }
      } catch (err) {
        if (seq !== _changelogReqSeq) return;
        _changelogError = (err && err.message) || L('Ошибка связи с сервером панели.', 'Panel server connection error.');
      } finally {
        if (seq === _changelogReqSeq) {
          _changelogLoading = false;
          renderChangelogModal();
        }
      }
    }

    function closeChangelogModal() {
      const overlay = document.getElementById('changelogModalOverlay');
      if (overlay) animateModalOverlayState(overlay, false, { cardSelector: '.tunnel-modal-card' });
    }

    function selectChangelogVersion(ver) {
      _changelogSelectedVersion = String(ver || '').replace(/^v/i, '');
      renderChangelogModal();
    }

    function syncDebugLoggerHeaderUi(s, debugStatus) {
      const mode = (debugStatus && debugStatus.mode) || (s && s.debugLogMode) || 'errors';
      const isRec = mode === 'verbose';
      const dot = document.getElementById('headerDebugRecDot');
      const btn = document.getElementById('openDebugLogBtn');
      if (dot) dot.style.display = isRec ? 'inline-block' : 'none';
      if (btn) btn.classList.toggle('is-recording', isRec);
    }

    function setDebugActionFeedback(msg) {
      const el = document.getElementById('debugActionFeedback');
      if (el) el.textContent = String(msg || '');
    }

    function renderDebugLogModal() {
      const titleEl = document.getElementById('debugModalTitle');
      const badgeEl = document.getElementById('debugModalModeBadge');
      const statsEl = document.getElementById('debugModalStats');
      const privacyEl = document.getElementById('debugPrivacyNote');
      const dlBtn = document.getElementById('debugExportDownloadBtn');
      const copyBtn = document.getElementById('debugCopySummaryBtn');
      const refreshBtn = document.getElementById('debugRefreshLogBtn');
      const clearBtn = document.getElementById('debugClearLogBtn');
      const listEl = document.getElementById('debugLogEntriesList');

      if (titleEl) titleEl.textContent = L('Диагностика и запись лога', 'Diagnostics & Debug Log');
      if (privacyEl) privacyEl.textContent = L(
        'Токены, ключи и пути пользователя автоматически скрываются перед сохранением и выгрузкой.',
        'Tokens, keys, and user paths are automatically redacted before saving and exporting.'
      );
      if (dlBtn) dlBtn.textContent = L('⬇ Скачать лог (.json)', '⬇ Download Log (.json)');
      if (copyBtn) copyBtn.textContent = L('Копировать отчёт', 'Copy Report');
      if (refreshBtn) refreshBtn.textContent = L('↻ Обновить', '↻ Refresh');
      if (clearBtn) clearBtn.textContent = L('Очистить', 'Clear');

      const st = _debugLastStatus || {};
      const mode = st.mode || (currentState && currentState.debugLogMode) || 'errors';
      syncDebugLoggerHeaderUi(currentState, st);

      document.querySelectorAll('#debugModePills button').forEach(function (btn) {
        const m = btn.getAttribute('data-debug-mode');
        btn.classList.toggle('active', m === mode);
        if (m === 'off') btn.textContent = L('Выкл', 'Off');
        else if (m === 'errors') btn.textContent = L('Ошибки', 'Errors');
        else if (m === 'verbose') btn.textContent = L('● Запись дебага', '● Record Debug');
      });

      document.querySelectorAll('#debugLevelFilterGroup button').forEach(function (btn) {
        const f = btn.getAttribute('data-debug-filter');
        btn.classList.toggle('active', f === _debugLogFilter);
        if (f === 'all') btn.textContent = L('Все события', 'All Events');
        else if (f === 'error') btn.textContent = L('Только ошибки', 'Errors Only');
      });

      if (badgeEl) {
        badgeEl.classList.remove('is-recording', 'is-off');
        if (mode === 'verbose') {
          badgeEl.textContent = L('Идёт запись', 'Recording');
          badgeEl.classList.add('is-recording');
        } else if (mode === 'off') {
          badgeEl.textContent = L('Выкл', 'Off');
          badgeEl.classList.add('is-off');
        } else {
          badgeEl.textContent = L('Ошибки', 'Errors');
        }
      }

      if (statsEl) {
        const total = Number(st.totalEntries || 0);
        const errs = Number(st.errorCount || 0);
        const kb = (Number(st.fileSizeBytes || 0) / 1024).toFixed(1);
        statsEl.textContent = L(
          total + ' зап. · ' + errs + ' ош. · ' + kb + ' КБ',
          total + ' entries · ' + errs + ' err · ' + kb + ' KB'
        );
      }

      if (!listEl) return;
      listEl.innerHTML = '';
      if (_debugLastError) {
        listEl.appendChild(buildModalErrorBox(_debugLastError, 'refreshDebugLogFromPanel'));
        return;
      }
      const entries = Array.isArray(_debugLastEntries) ? _debugLastEntries : [];
      if (entries.length === 0) {
        const empty = document.createElement('div');
        empty.className = 'tunnel-modal-empty';
        empty.textContent = mode === 'off'
          ? L('Запись лога выключена.', 'Debug logging is turned off.')
          : L('Записей пока нет — включите «● Запись дебага» и воспроизведите проблему.', 'No entries yet — enable "● Record Debug" and reproduce the issue.');
        listEl.appendChild(empty);
        return;
      }

      for (let i = entries.length - 1; i >= 0; i--) {
        const item = entries[i] || {};
        const lvl = String(item.level || 'info').toLowerCase();
        const row = document.createElement('div');
        row.className = 'debug-entry-row lvl-' + lvl;

        const meta = document.createElement('div');
        meta.className = 'debug-entry-meta';

        const lvlSpan = document.createElement('span');
        lvlSpan.className = 'debug-entry-lvl';
        lvlSpan.textContent = lvl;
        meta.appendChild(lvlSpan);

        const timeText = item.iso ? String(item.iso).slice(11, 19) : '';
        const srcText = String(item.source || 'core') + (item.event ? (':' + String(item.event)) : '');
        const infoSpan = document.createElement('span');
        infoSpan.textContent = (timeText ? (timeText + ' · ') : '') + srcText + (item.durationMs !== undefined ? (' (' + item.durationMs + 'ms)') : '');
        meta.appendChild(infoSpan);

        const msg = document.createElement('div');
        msg.className = 'debug-entry-msg';
        msg.textContent = String(item.message || '');

        row.appendChild(meta);
        row.appendChild(msg);
        listEl.appendChild(row);
      }
    }

    function formatPanelApiHttpError(res, fallbackRu, fallbackEn) {
      const code = res ? res.status : 0;
      if (code === 404) {
        return L(
          'Сервер панели ещё работает на старой версии — перезапустите Google Antigravity.',
          'Panel server is still running an older version — restart Google Antigravity.'
        );
      }
      return L(fallbackRu, fallbackEn) + (code ? (' (HTTP ' + code + ')') : '');
    }

    let _debugStatusSeq = 0;

    async function refreshDebugLogStatus(manual) {
      const seq = ++_debugStatusSeq;
      _debugLastError = '';
      try {
        const url = '/api/debug/status?limit=80&level=' + encodeURIComponent(_debugLogFilter);
        const res = await panelFetch(url, { method: 'GET' });
        if (seq !== _debugStatusSeq) return;
        if (!res || !res.ok) {
          _debugLastError = formatPanelApiHttpError(res, 'Ошибка загрузки дебаг-лога', 'Failed to load debug log');
          setDebugActionFeedback(_debugLastError);
          renderDebugLogModal();
          return;
        }
        const data = await res.json().catch(function () { return null; });
        if (seq !== _debugStatusSeq) return;
        if (data && data.ok) {
          _debugLastStatus = data;
          _debugLastEntries = Array.isArray(data.entries) ? data.entries : [];
          if (manual === true) {
            setDebugActionFeedback(L('Лента обновлена ✓', 'Log refreshed ✓'));
          }
          renderDebugLogModal();
        } else {
          _debugLastError = (data && data.error) || L('Ошибка загрузки дебаг-лога', 'Failed to load debug log');
          setDebugActionFeedback(_debugLastError);
          renderDebugLogModal();
        }
      } catch (err) {
        if (seq !== _debugStatusSeq) return;
        _debugLastError = (err && err.message) || L('Ошибка связи с сервером панели', 'Panel server connection error');
        setDebugActionFeedback(_debugLastError);
        renderDebugLogModal();
      }
    }

    async function openDebugLogModal() {
      const overlay = document.getElementById('debugLogModalOverlay');
      if (!overlay) return;
      animateModalOverlayState(overlay, true, { display: 'flex', cardSelector: '.tunnel-modal-card' });
      _debugLastError = '';
      setDebugActionFeedback('');
      renderDebugLogModal();
      await refreshDebugLogStatus(false);
    }

    function closeDebugLogModal() {
      const overlay = document.getElementById('debugLogModalOverlay');
      if (overlay) animateModalOverlayState(overlay, false, { cardSelector: '.tunnel-modal-card' });
    }

    let _debugModeOpSeq = 0;

    async function setDebugLogMode(mode) {
      const cleanMode = String(mode || '').trim().toLowerCase();
      if (!cleanMode) return;
      const modeSeq = ++_debugModeOpSeq;
      try {
        const res = await panelFetch('/api/debug/mode', {
          method: 'POST',
          body: JSON.stringify({ mode: cleanMode }),
        });
        if (modeSeq !== _debugModeOpSeq) return;
        if (!res || !res.ok) {
          _debugLastError = formatPanelApiHttpError(res, 'Не удалось переключить режим', 'Failed to switch debug mode');
          setDebugActionFeedback(_debugLastError);
          renderDebugLogModal();
          return;
        }
        const data = await res.json().catch(function () { return null; });
        if (modeSeq !== _debugModeOpSeq) return;
        if (data && data.ok) {
          _debugLastError = '';
          if (currentState && typeof currentState === 'object') {
            currentState.debugLogMode = data.mode;
          }
          _debugLastStatus = data.status || { mode: data.mode };
          setDebugActionFeedback(
            data.mode === 'verbose'
              ? L('Подробная запись включена ✓', 'Verbose recording enabled ✓')
              : (data.mode === 'off' ? L('Запись выключена', 'Logging turned off') : L('Режим: только ошибки', 'Mode: errors only'))
          );
          await refreshDebugLogStatus(false);
        } else {
          _debugLastError = (data && data.error) || L('Не удалось переключить режим', 'Failed to switch debug mode');
          setDebugActionFeedback(_debugLastError);
          renderDebugLogModal();
        }
      } catch (err) {
        if (modeSeq !== _debugModeOpSeq) return;
        _debugLastError = (err && err.message) || L('Ошибка переключения режима', 'Mode switch error');
        setDebugActionFeedback(_debugLastError);
        renderDebugLogModal();
      }
    }

    async function setDebugLogFilter(filterVal) {
      _debugLogFilter = filterVal === 'error' ? 'error' : 'all';
      await refreshDebugLogStatus(false);
    }

    async function copyDiagnosticTextSafe(text) {
      if (typeof copyTextToClipboardSafe === 'function') {
        return await copyTextToClipboardSafe(text);
      }
      if (typeof navigator !== 'undefined' && navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
        await navigator.clipboard.writeText(String(text || ''));
        return true;
      }
      return false;
    }

    async function exportDebugBundleDownload() {
      try {
        const res = await panelFetch('/api/debug/export', { method: 'GET' });
        if (!res || !res.ok) {
          setDebugActionFeedback(formatPanelApiHttpError(res, 'Не удалось выгрузить лог', 'Failed to export log'));
          return;
        }
        const data = await res.json();
        if (!data || !data.ok || !data.bundle) {
          setDebugActionFeedback(L('Некорректный пакет диагностики', 'Invalid diagnostic bundle'));
          return;
        }
        const jsonText = JSON.stringify(data.bundle, null, 2);
        const fileName = String(data.filename || 'the-tunnel-debug.json');
        let downloaded = false;
        if (typeof Blob === 'function' && typeof URL !== 'undefined' && typeof URL.createObjectURL === 'function') {
          let url = '';
          let a = null;
          try {
            const blob = new Blob([jsonText], { type: 'application/json;charset=utf-8' });
            url = URL.createObjectURL(blob);
            a = document.createElement('a');
            a.href = url;
            a.download = fileName;
            a.style.display = 'none';
            if (document.body) document.body.appendChild(a);
            a.click();
            downloaded = true;
          } catch {} finally {
            if (a && a.parentNode) a.parentNode.removeChild(a);
            if (url && typeof URL.revokeObjectURL === 'function') {
              const revokeUrl = url;
              setTimeout(function () {
                try { URL.revokeObjectURL(revokeUrl); } catch {}
              }, 1000);
            }
          }
        }
        if (downloaded) {
          setDebugActionFeedback(L('Лог сохранён: ', 'Saved: ') + fileName);
          flashStatus(L('Диагностический лог выгружен ✓', 'Diagnostic log exported ✓'));
        } else {
          let copied = false;
          try {
            copied = Boolean(await copyDiagnosticTextSafe(jsonText));
          } catch {
            copied = false;
          }
          if (copied) {
            setDebugActionFeedback(L('Лог скопирован в буфер ✓', 'Log copied to clipboard ✓'));
            flashStatus(L('Диагностический лог скопирован в буфер ✓', 'Diagnostic log copied to clipboard ✓'));
          } else {
            setDebugActionFeedback(L('Не удалось сохранить или скопировать лог', 'Failed to save or copy log'));
            flashStatus(L('Не удалось выгрузить диагностический лог', 'Failed to export diagnostic log'));
          }
        }
      } catch (err) {
        setDebugActionFeedback((err && err.message) || L('Ошибка экспорта лога', 'Export error'));
      }
    }

    async function copyDebugBundleSummary() {
      try {
        const res = await panelFetch('/api/debug/export', { method: 'GET' });
        if (!res || !res.ok) {
          setDebugActionFeedback(formatPanelApiHttpError(res, 'Не удалось получить отчёт', 'Failed to build report'));
          return;
        }
        const data = await res.json();
        if (!data || !data.ok) {
          setDebugActionFeedback(L('Ошибка формирования отчёта', 'Report error'));
          return;
        }
        const text = String(data.markdownSummary || JSON.stringify(data.bundle || {}, null, 2));
        const copied = await copyDiagnosticTextSafe(text);
        if (copied) {
          setDebugActionFeedback(L('Отчёт скопирован в буфер ✓', 'Report copied to clipboard ✓'));
        } else {
          setDebugActionFeedback(L('Отчёт сформирован (буфер недоступен)', 'Report built (clipboard unavailable)'));
        }
      } catch (err) {
        setDebugActionFeedback((err && err.message) || L('Ошибка копирования отчёта', 'Copy report error'));
      }
    }

    async function clearDebugLogFromPanel() {
      const hasDebugSeq = typeof _debugStatusSeq === 'number';
      const seq = hasDebugSeq ? ++_debugStatusSeq : 0;
      try {
        const res = await panelFetch('/api/debug/clear', { method: 'POST', body: '{}' });
        if (hasDebugSeq && seq !== _debugStatusSeq) return;
        if (!res || !res.ok) {
          setDebugActionFeedback(formatPanelApiHttpError(res, 'Не удалось очистить лог', 'Failed to clear log'));
          return;
        }
        const data = await res.json().catch(function () { return null; });
        if (hasDebugSeq && seq !== _debugStatusSeq) return;
        if (!data || data.ok === false) {
          setDebugActionFeedback((data && data.error) || L('Не удалось очистить лог', 'Failed to clear log'));
          return;
        }
        _debugLastError = '';
        _debugLastStatus = (data && data.status) || { mode: (currentState && currentState.debugLogMode) || 'errors', totalEntries: 0, errorCount: 0, fileSizeBytes: 0 };
        _debugLastEntries = [];
        setDebugActionFeedback(L('Лог очищен ✓', 'Log cleared ✓'));
        renderDebugLogModal();
      } catch (err) {
        if (hasDebugSeq && seq !== _debugStatusSeq) return;
        setDebugActionFeedback((err && err.message) || L('Ошибка очистки лога', 'Clear log error'));
      }
    }

    let _clientErrorReporting = false;

    function reportClientDebugError(eventName, errMsg, metaObj) {
      if (typeof _clientErrorReporting === 'boolean' && _clientErrorReporting) return;
      const now = Date.now();
      if (now - _clientErrorWindowStart > 60000) {
        _clientErrorWindowStart = now;
        _clientErrorLogCount = 0;
      }
      if (_clientErrorLogCount >= 10) return;
      _clientErrorLogCount += 1;
      if (typeof _clientErrorReporting === 'boolean') _clientErrorReporting = true;
      try {
        Promise.resolve(panelFetch('/api/debug/client-log', {
          method: 'POST',
          body: JSON.stringify({
            level: 'error',
            event: eventName || 'ui_error',
            message: String(errMsg || 'Unknown UI error').slice(0, 600),
            meta: metaObj || undefined,
          }),
        }))
          .catch(function () {})
          .finally(function () {
            if (typeof _clientErrorReporting === 'boolean') _clientErrorReporting = false;
          });
      } catch {
        if (typeof _clientErrorReporting === 'boolean') _clientErrorReporting = false;
      }
    }

    (function initChangelogAndDebugModals() {
      const searchEl = document.getElementById('changelogSearchInput');
      if (searchEl && typeof searchEl.addEventListener === 'function') {
        searchEl.addEventListener('input', function () {
          _changelogSearchQuery = searchEl.value || '';
          renderChangelogModal();
        });
      }
      const chOverlay = document.getElementById('changelogModalOverlay');
      if (chOverlay && typeof chOverlay.addEventListener === 'function') {
        chOverlay.addEventListener('click', function (ev) {
          if (ev && ev.target === chOverlay) closeChangelogModal();
        });
      }
      const dbgOverlay = document.getElementById('debugLogModalOverlay');
      if (dbgOverlay && typeof dbgOverlay.addEventListener === 'function') {
        dbgOverlay.addEventListener('click', function (ev) {
          if (ev && ev.target === dbgOverlay) closeDebugLogModal();
        });
      }
      if (typeof document !== 'undefined' && typeof document.addEventListener === 'function') {
        document.addEventListener('keydown', function (ev) {
          if (ev && ev.key === 'Escape') {
            if (chOverlay && chOverlay.style.display === 'flex') closeChangelogModal();
            if (dbgOverlay && dbgOverlay.style.display === 'flex') closeDebugLogModal();
          }
        });
      }
      if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
        window.addEventListener('error', function (ev) {
          const msg = (ev && ev.message) || 'Uncaught window error';
          reportClientDebugError('window_error', msg, {
            filename: ev && ev.filename ? String(ev.filename) : '',
            lineno: ev && ev.lineno ? Number(ev.lineno) : 0,
          });
        });
        window.addEventListener('unhandledrejection', function (ev) {
          const reason = ev && ev.reason;
          const msg = reason && reason.message ? reason.message : String(reason || 'Unhandled promise rejection');
          reportClientDebugError('unhandled_rejection', msg);
        });
      }
    })();

