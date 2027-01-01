    let _smartGhostText = '';
    let _smartGhostSource = '';
    let _smartLastDraft = '';
    let _smartReqSeq = 0;
    let _smartFastTimer = null;
    let _smartGpuTimer = null;
    let _smartGpuAbortCtrl = null;
    let _smartChipsLastSig = '';
    let _smartChipsLastList = [];
    let _smartComposerBound = false;
    let _composerGrillArmed = false;

    function syncComposerGrillToggleUi() {
      const btn = document.getElementById('btnToggleComposerGrill');
      if (!btn) return;
      btn.classList.toggle('active', _composerGrillArmed);
      btn.setAttribute('aria-pressed', _composerGrillArmed ? 'true' : 'false');
    }

    function toggleComposerGrillMe() {
      _composerGrillArmed = !_composerGrillArmed;
      syncComposerGrillToggleUi();
      flashComposerStatus(
        _composerGrillArmed
          ? L('Детальный опрос (Grill-Me) включён для следующего запроса', 'Deep interview (Grill-Me) armed for the next prompt')
          : L('Режим детального опроса отключён', 'Deep interview (Grill-Me) disabled'),
        'info',
        2600
      );
    }

    function updateComposerEngineBadge(_mode, _label) {
      // Badge element was removed from header; kept as safe no-op for legacy callers.
      return;
    }

    function syncSmartComposerScrollOnly() {
      const inputEl = document.getElementById('smartComposerInput');
      const mirrorEl = document.getElementById('composerMirror');
      if (!inputEl || !mirrorEl) return;
      mirrorEl.scrollTop = inputEl.scrollTop;
    }

    function syncSmartComposerSizeAndScroll() {
      const inputEl = document.getElementById('smartComposerInput');
      const mirrorEl = document.getElementById('composerMirror');
      if (!inputEl) return;
      inputEl.style.height = 'auto';
      const nextH = Math.min(148, Math.max(56, inputEl.scrollHeight || 56));
      inputEl.style.height = nextH + 'px';
      if (mirrorEl) {
        if (inputEl.clientWidth > 0) {
          mirrorEl.style.width = inputEl.clientWidth + 'px';
        }
        mirrorEl.scrollTop = inputEl.scrollTop;
      }
    }

    function renderSmartComposerMirror() {
      const inputEl = document.getElementById('smartComposerInput');
      const typedEl = document.getElementById('composerMirrorTyped');
      const ghostEl = document.getElementById('composerMirrorGhost');
      const tabPillEl = document.getElementById('composerGhostTabPill');
      const clearBtn = document.getElementById('btnClearComposer');
      if (!inputEl) return;

      const val = inputEl.value || '';
      if (clearBtn) {
        clearBtn.style.display = val.length > 0 ? 'inline-flex' : 'none';
      }
      const caretInMiddle = Boolean(
        document.activeElement === inputEl &&
        (inputEl.selectionStart !== val.length || inputEl.selectionEnd !== val.length)
      );
      const visibleGhost = (!caretInMiddle && val.trim().length > 0) ? _smartGhostText : '';
      if (typedEl) typedEl.textContent = val;
      if (ghostEl) ghostEl.textContent = visibleGhost;
      if (tabPillEl) tabPillEl.style.display = visibleGhost ? 'inline-block' : 'none';
      syncSmartComposerSizeAndScroll();
    }

    function getComposerChipIconSvg(lbl) {
      const s = String(lbl || '').toLowerCase();
      if (/тест|test|check/.test(s)) {
        return '<svg class="composer-chip-svg" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M4.5 3.5l8 4.5-8 4.5V3.5z" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round"/></svg>';
      }
      if (/узк|bottleneck|perf/.test(s)) {
        return '<svg class="composer-chip-svg" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M2.5 11.5l3.5-4 3 2.5L13.5 4.5" stroke="currentColor" stroke-width="1.3" stroke-linecap="round" stroke-linejoin="round"/></svg>';
      }
      if (/провер|inspect|review|ревью/.test(s)) {
        return '<svg class="composer-chip-svg" viewBox="0 0 16 16" fill="none" aria-hidden="true"><circle cx="7" cy="7" r="4.5" stroke="currentColor" stroke-width="1.3"/><path d="M10.5 10.5L14 14" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/></svg>';
      }
      if (/исправ|fix|риск|баг|risk|bug/.test(s)) {
        return '<svg class="composer-chip-svg" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M8 2.5L13.5 12.5H2.5L8 2.5Z" stroke="currentColor" stroke-width="1.3" stroke-linejoin="round"/><path d="M8 6.5v3" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/></svg>';
      }
      if (/план|plan/.test(s)) {
        return '<svg class="composer-chip-svg" viewBox="0 0 16 16" fill="none" aria-hidden="true"><path d="M3 4.5h10M3 8h10M3 11.5h6.5" stroke="currentColor" stroke-width="1.3" stroke-linecap="round"/></svg>';
      }
      return '<svg class="composer-chip-svg" viewBox="0 0 16 16" fill="none" aria-hidden="true"><rect x="2.5" y="2.5" width="4.5" height="4.5" rx="1" stroke="currentColor" stroke-width="1.3"/><rect x="9" y="2.5" width="4.5" height="4.5" rx="1" stroke="currentColor" stroke-width="1.3"/><rect x="5.75" y="9" width="4.5" height="4.5" rx="1" stroke="currentColor" stroke-width="1.3"/></svg>';
    }

    function renderSmartComposerChips(chips) {
      const rowEl = document.getElementById('composerChipsRow');
      if (Array.isArray(chips) && chips.length > 0) {
        _smartChipsLastList = chips;
      }
      const list = (Array.isArray(chips) && chips.length > 0) ? chips : _smartChipsLastList;
      if (!rowEl || !Array.isArray(list) || list.length === 0) return;
      const sig = getUiLanguage() + '|' + JSON.stringify(list);
      if (sig === _smartChipsLastSig) return;
      _smartChipsLastSig = sig;
      rowEl.textContent = '';
      for (let i = 0; i < list.length; i++) {
        const c = list[i];
        if (!c || !c.label || !c.prompt) continue;
        const rawLbl = pickText(c, 'label', 'labelEn', c.label);
        const lbl = String(rawLbl).replace(/^[\p{Emoji_Presentation}\p{Extended_Pictographic}\u2600-\u27BF]\s*/u, '').trim();
        const prm = pickText(c, 'prompt', 'promptEn', c.prompt);
        const ttl = pickText(c, 'title', 'titleEn', prm);
        const btn = document.createElement('button');
        btn.type = 'button';
        btn.className = 'composer-chip-btn';
        btn.setAttribute('data-action', 'applyComposerChip');
        btn.setAttribute('data-prompt', String(prm));
        btn.innerHTML = getComposerChipIconSvg(lbl);
        const span = document.createElement('span');
        span.textContent = lbl;
        btn.appendChild(span);
        btn.title = String(ttl);
        rowEl.appendChild(btn);
      }
    }

    function cancelSmartComposerPendingRequests() {
      if (_smartFastTimer) {
        clearTimeout(_smartFastTimer);
        _smartFastTimer = null;
      }
      if (_smartGpuTimer) {
        clearTimeout(_smartGpuTimer);
        _smartGpuTimer = null;
      }
      if (_smartGpuAbortCtrl) {
        try { _smartGpuAbortCtrl.abort(); } catch {}
        _smartGpuAbortCtrl = null;
      }
      if (typeof cancelComposerAtSuggest === 'function') {
        cancelComposerAtSuggest(false);
      }
    }

    function dismissSmartComposerGhost() {
      _smartReqSeq += 1;
      cancelSmartComposerPendingRequests();
      _smartGhostText = '';
      _smartGhostSource = '';
      renderSmartComposerMirror();
    }

    function scheduleSmartAutocomplete(draftVal, opts) {
      _smartReqSeq += 1;
      const seq = _smartReqSeq;
      const wsEpoch = typeof getPanelWorkspaceEpoch === 'function' ? getPanelWorkspaceEpoch() : 0;
      const isStaleWs = function () {
        return typeof getPanelWorkspaceEpoch === 'function' && wsEpoch !== getPanelWorkspaceEpoch();
      };
      cancelSmartComposerPendingRequests();

      const text = String(draftVal || '');
      const trimmed = text.trim();
      const afterAccept = Boolean(opts && opts.afterAccept);
      const isDoneSentence = (function (raw) {
        const s = String(raw || '').trimEnd();
        if (!s) return false;
        if (/[?!…]$/.test(s)) return true;
        if (!s.endsWith('.')) return false;
        const noDot = s.slice(0, -1);
        if (/(?:^|[\s(«"'])(?:т\.\s*[дпе]|и\s+др|и\s+пр|др|пр|см|напр|рис|стр|e\.g|i\.e|vs|etc)$/i.test(noDot)) {
          return false;
        }
        if (/\.\s+$/.test(raw)) return true;
        const lastTok = (noDot.match(/(\S+)$/) || [])[1] || '';
        if (!lastTok) return false;
        if (/[А-Яа-яЁё]$/.test(lastTok)) return true;
        if (/\.[A-Za-z][A-Za-z0-9]{0,5}$/.test(lastTok)) return true;
        return false;
      })(text);
      if (!trimmed || text.length > 1200) {
        _smartGhostText = '';
        _smartGhostSource = '';
        updateComposerEngineBadge('', L('RAM + GPU · 0 тк', 'RAM + GPU · 0 tok'));
        renderSmartComposerMirror();
        return;
      }

      if (!isDoneSentence) {
        _smartFastTimer = setTimeout(async function () {
          _smartFastTimer = null;
          if (seq !== _smartReqSeq || isStaleWs()) return;
          try {
            const res = await panelFetch('/api/autocomplete', {
              method: 'POST',
              body: JSON.stringify({ draft: text, stage: 'fast', seq: seq }),
            });
            if (!res || !res.ok || seq !== _smartReqSeq || isStaleWs()) return;
            const data = await res.json();
            if (!data || !data.ok || seq !== _smartReqSeq || isStaleWs()) return;
            if (Array.isArray(data.chips)) renderSmartComposerChips(data.chips);
            if (data.continuation && (_smartGhostSource !== 'gpu' || !_smartGhostText)) {
              _smartGhostText = String(data.continuation);
              _smartGhostSource = 'ram';
              updateComposerEngineBadge('ram', L('RAM · <5 мс', 'RAM · <5 ms'));
              renderSmartComposerMirror();
            }
          } catch {}
        }, 65);
      }

      if (trimmed.length >= 3 && currentState && currentState.gpuEnabled !== false) {
        const gpuDelayMs = afterAccept ? 85 : 210;
        const recentMessages = _localRagHistory
          .filter(function (m) { return m && !m.error && (m.role === 'user' || m.role === 'assistant') && m.content; })
          .slice(-4)
          .map(function (m) {
            return { role: m.role, content: String(m.content || '').trim().slice(0, 220) };
          });
        _smartGpuTimer = setTimeout(async function () {
          _smartGpuTimer = null;
          if (seq !== _smartReqSeq || isStaleWs()) return;
          updateComposerEngineBadge('loading', L('GPU · подбор...', 'GPU · drafting...'));
          const ac = typeof AbortController !== 'undefined' ? new AbortController() : null;
          _smartGpuAbortCtrl = ac;
          try {
            const fetchOpts = {
              method: 'POST',
              body: JSON.stringify({
                draft: text,
                stage: 'gpu',
                seq: seq,
                allowFollowUp: true,
                afterAccept: afterAccept,
                recentMessages: recentMessages,
              }),
            };
            if (ac) fetchOpts.signal = ac.signal;
            const res = await panelFetch('/api/autocomplete', fetchOpts);
            if (_smartGpuAbortCtrl === ac) _smartGpuAbortCtrl = null;
            if (!res || !res.ok || seq !== _smartReqSeq || (ac && ac.signal.aborted) || isStaleWs()) return;
            const data = await res.json();
            if (!data || data.aborted || seq !== _smartReqSeq || isStaleWs()) return;
            if (Array.isArray(data.chips)) renderSmartComposerChips(data.chips);
            if (data.ok && data.continuation) {
              _smartGhostText = String(data.continuation);
              _smartGhostSource = data.source || 'gpu';
              if (_smartGhostSource === 'gpu') {
                const msText = data.fromRamCache
                  ? L('кэш', 'cache')
                  : (Math.max(1, Math.round(Number(data.latencyMs || 0))) + L(' мс', ' ms'));
                updateComposerEngineBadge('gpu', 'GPU · ' + msText);
              } else {
                updateComposerEngineBadge('ram', L('RAM · <5 мс', 'RAM · <5 ms'));
              }
              renderSmartComposerMirror();
            } else {
              updateComposerEngineBadge(
                _smartGhostText ? 'ram' : '',
                _smartGhostText ? L('RAM · <5 мс', 'RAM · <5 ms') : L('RAM + GPU · 0 тк', 'RAM + GPU · 0 tok')
              );
            }
          } catch (err) {
            if (_smartGpuAbortCtrl === ac) _smartGpuAbortCtrl = null;
            if (seq === _smartReqSeq && !isStaleWs() && !_smartGhostText && (!err || err.name !== 'AbortError')) {
              updateComposerEngineBadge('', L('RAM + GPU · 0 тк', 'RAM + GPU · 0 tok'));
            }
          }
        }, gpuDelayMs);
      }
    }

    function handleSmartComposerInput() {
      const inputEl = document.getElementById('smartComposerInput');
      if (!inputEl) return;
      const val = inputEl.value || '';
      const caretAtEnd = inputEl.selectionStart === val.length && inputEl.selectionEnd === val.length;
      if (
        caretAtEnd &&
        _smartGhostText &&
        _smartLastDraft &&
        val.length > _smartLastDraft.length &&
        val.indexOf(_smartLastDraft) === 0
      ) {
        const typedDelta = val.slice(_smartLastDraft.length);
        if (_smartGhostText.toLowerCase().indexOf(typedDelta.toLowerCase()) === 0) {
          _smartGhostText = _smartGhostText.slice(typedDelta.length);
        } else {
          _smartGhostText = '';
          _smartGhostSource = '';
        }
      } else if (val !== _smartLastDraft) {
        _smartGhostText = '';
        _smartGhostSource = '';
      }
      _smartLastDraft = val;
      renderSmartComposerMirror();
      scheduleSmartAutocomplete(val);
      checkSmartComposerAtTrigger(val);
    }

    let _composerAcceptFlashTimer = null;
    function flashComposerWellAccepted() {
      const wellEl = document.querySelector('.composer-well');
      if (!wellEl) return;
      wellEl.classList.remove('is-accepted');
      if (typeof wellEl.offsetWidth === 'number') void wellEl.offsetWidth;
      wellEl.classList.add('is-accepted');
      if (_composerAcceptFlashTimer) clearTimeout(_composerAcceptFlashTimer);
      _composerAcceptFlashTimer = setTimeout(function () {
        _composerAcceptFlashTimer = null;
        wellEl.classList.remove('is-accepted');
      }, 320);
    }

    function acceptSmartComposerGhost(wordOnly) {
      const inputEl = document.getElementById('smartComposerInput');
      if (!inputEl || !_smartGhostText) return;
      const len = inputEl.value.length;
      if (inputEl.selectionStart !== len || inputEl.selectionEnd !== len) return;

      cancelSmartComposerPendingRequests();
      _smartReqSeq += 1;

      if (wordOnly) {
        const m = /^(\s*\S+)/.exec(_smartGhostText);
        const piece = m ? m[1] : _smartGhostText;
        inputEl.value += piece;
        _smartGhostText = _smartGhostText.slice(piece.length);
        if (!_smartGhostText) _smartGhostSource = '';
      } else {
        inputEl.value += _smartGhostText;
        _smartGhostText = '';
        _smartGhostSource = '';
      }
      _smartLastDraft = inputEl.value;
      const endPos = inputEl.value.length;
      inputEl.focus();
      try { inputEl.setSelectionRange(endPos, endPos); } catch {}
      flashComposerWellAccepted();
      renderSmartComposerMirror();
      if (!_smartGhostText && inputEl.value.trim().length >= 3 && inputEl.value.length <= 1200) {
        scheduleSmartAutocomplete(inputEl.value, { afterAccept: true });
      }
    }

    let _smartComposerStatusTimer = null;
    let _smartSendBtnResetTimer = null;
    function getDefaultComposerHintHtml() {
      return (
        '<span><kbd class="composer-kbd-hint">Tab</kbd> ' + L('принять', 'accept') + '</span>' +
        '<span><kbd class="composer-kbd-hint">Ctrl+→</kbd> ' + L('слово', 'word') + '</span>' +
        '<span><kbd class="composer-kbd-hint">Ctrl+↵</kbd> ' + L('локально', 'local') + '</span>' +
        '<span><kbd class="composer-kbd-hint">Enter</kbd> ' + L('в чат', 'to chat') + '</span>'
      );
    }

    const _localRagHistory = [];
    let _localRagBusy = false;
    let _localRagLastHeaderMeta = null;

    function syncLocalRagMetaHeader() {
      const labelEl = document.getElementById('localRagMetaLabel');
      if (!labelEl) return;
      if (_localRagLastHeaderMeta && _localRagHistory.length > 0) {
        const mName = _localRagLastHeaderMeta.model || 'GPU';
        const ctxStr = _localRagLastHeaderMeta.numCtxUsed ? (' · ctx ' + _localRagLastHeaderMeta.numCtxUsed) : '';
        labelEl.textContent = mName + ctxStr + L(' · 0 тк облака', ' · 0 cloud tok');
      } else {
        labelEl.textContent = L('Локальный RAG-диалог · 0 тк', 'Local RAG Chat · 0 tok');
      }
    }

    function formatSafeLocalRagMarkdown(rawText) {
      const cleanRaw = String(rawText || '').replace(/\u0000/g, '').replace(/\r\n?/g, '\n');
      let safe = escapeHtml(cleanRaw);
      const codeBlocks = [];
      const inlineCodes = [];
      safe = safe.replace(/```(?:[^\n`]*\n)?([\s\S]*?)```/g, function (_m, inner) {
        const idx = codeBlocks.length;
        codeBlocks.push('<pre class="rag-code-block"><code>' + inner.replace(/\n$/, '') + '</code></pre>');
        return '\x00CB' + idx + '\x00';
      });
      safe = safe.replace(/`([^`\n]+)`/g, function (_m, inner) {
        const idx = inlineCodes.length;
        inlineCodes.push('<code class="rag-inline-code">' + inner + '</code>');
        return '\x00IC' + idx + '\x00';
      });
      safe = safe.replace(/\*\*([^*\n]+)\*\*/g, '<strong>$1</strong>');
      safe = safe
        .split('\n')
        .map(function (ln) {
          if (/^#{1,4}\s+/.test(ln)) {
            return '<div class="rag-md-heading">' + ln.replace(/^#{1,4}\s+/, '') + '</div>';
          }
          if (/^\s*[-*]\s+/.test(ln)) {
            return '<div class="rag-md-li">• ' + ln.replace(/^\s*[-*]\s+/, '') + '</div>';
          }
          return ln;
        })
        .join('\n');
      for (let i = 0; i < inlineCodes.length; i++) {
        safe = safe.replace('\x00IC' + i + '\x00', function () { return inlineCodes[i]; });
      }
      for (let i = 0; i < codeBlocks.length; i++) {
        safe = safe.replace('\x00CB' + i + '\x00', function () { return codeBlocks[i]; });
      }
      return safe;
    }

    function renderLocalRagMessages() {
      const boxEl = document.getElementById('localRagChatBox');
      const listEl = document.getElementById('localRagMessages');
      if (!boxEl || !listEl) return;
      if (_localRagHistory.length === 0) {
        boxEl.style.display = 'none';
        listEl.textContent = '';
        return;
      }
      boxEl.style.display = 'flex';
      listEl.textContent = '';
      for (let i = 0; i < _localRagHistory.length; i++) {
        const msg = _localRagHistory[i];
        const card = document.createElement('div');
        card.className = 'local-rag-msg ' + (msg.error ? 'is-error' : (msg.role === 'user' ? 'is-user' : 'is-assistant'));

        const head = document.createElement('div');
        head.className = 'local-rag-msg-head';
        const roleSpan = document.createElement('span');
        roleSpan.textContent = msg.role === 'user'
          ? L('Вы', 'You')
          : (msg.error ? L('! Локальная модель', '! Local model') : ((msg.model || 'GPU') + L(' · 0 тк', ' · 0 tok')));
        head.appendChild(roleSpan);
        const hasStructuredMeta = Boolean(msg.grounding || msg.contextTokensEst || msg.latencyMs);
        let displayMetaText = '';
        if (hasStructuredMeta) {
          let gBadge = '';
          if (msg.grounding && typeof msg.grounding === 'object') {
            if (msg.grounding.grounded === false) {
              gBadge = L('! Есть неподтверждённые имена', '! Contains unverified symbols');
            } else {
              const vf = Array.isArray(msg.grounding.verifiedFiles) ? msg.grounding.verifiedFiles.length : 0;
              const vs = Array.isArray(msg.grounding.verifiedSymbols) ? msg.grounding.verifiedSymbols.length : 0;
              gBadge = (vf + vs) > 0 ? ('✓ AST · ' + (vf + vs)) : L('✓ Проверено в RAM', '✓ Verified in RAM');
            }
          }
          const tokStr = msg.contextTokensEst ? (msg.contextTokensEst + L(' тк окна', ' ctx tok')) : '';
          const msStr = msg.latencyMs ? (Math.round(Number(msg.latencyMs) / 100) / 10 + L(' с', ' s')) : '';
          displayMetaText = [gBadge, tokStr, msStr].filter(Boolean).join(' · ');
        } else if (msg.metaText) {
          displayMetaText = msg.metaText;
        }
        if (displayMetaText) {
          const metaSpan = document.createElement('span');
          metaSpan.textContent = displayMetaText;
          if (msg.grounding && typeof msg.grounding === 'object') {
            if (msg.grounding.grounded === false && (msg.grounding.warningRu || msg.grounding.warningEn)) {
              metaSpan.title = String(pickText(msg.grounding, 'warningRu', 'warningEn', ''));
            } else if (msg.grounding.grounded !== false) {
              metaSpan.title = L('Сверено с AST и индексом файлов проекта в RAM', 'Verified against AST and in-RAM workspace file index');
            }
          }
          head.appendChild(metaSpan);
        }
        card.appendChild(head);

        const body = document.createElement('div');
        body.className = 'local-rag-msg-body';
        if (msg.role === 'assistant' && !msg.error) {
          body.innerHTML = formatSafeLocalRagMarkdown(msg.content);
        } else {
          body.textContent = String(msg.content || '');
        }
        card.appendChild(body);

        if (Array.isArray(msg.sources) && msg.sources.length > 0) {
          const srcWrap = document.createElement('div');
          srcWrap.className = 'local-rag-sources';
          for (let j = 0; j < msg.sources.length; j++) {
            const s = msg.sources[j];
            if (!s || !s.file) continue;
            const refStr = s.file + (s.startLine ? (':L' + s.startLine + (s.endLine >= s.startLine ? '-' + s.endLine : '')) : '');
            const pill = document.createElement('button');
            pill.type = 'button';
            pill.className = 'local-rag-source-pill';
            pill.setAttribute('data-action', 'insertRagSourceRef');
            pill.setAttribute('data-source', refStr);
            pill.textContent = refStr;
            pill.title = L('Вставить ссылку ', 'Insert reference ') + refStr + L(' в поле ввода', ' into input');
            srcWrap.appendChild(pill);
          }
          card.appendChild(srcWrap);
        }

        listEl.appendChild(card);
      }
      listEl.scrollTop = listEl.scrollHeight;
    }

    let _localRagEpoch = 0;
    let _localRagShowZeroTokBadge = false;
    let _localRagAbortCtrl = null;
    let _localRagActiveReqId = '';

    function setAskLocalRagButtonLabel(btnEl, labelText) {
      if (!btnEl) return;
      const byId = (typeof document !== 'undefined' && typeof document.getElementById === 'function')
        ? document.getElementById('btnAskLocalRagLabel')
        : null;
      const spanEl = (byId && (!btnEl.contains || btnEl.contains(byId)))
        ? byId
        : (typeof btnEl.querySelector === 'function'
          ? (btnEl.querySelector('#btnAskLocalRagLabel') || btnEl.querySelector('span'))
          : null);
      if (spanEl) {
        spanEl.textContent = labelText;
        return;
      }
      const hasSvg = Boolean(typeof btnEl.querySelector === 'function' && btnEl.querySelector('svg'));
      if (hasSvg && typeof document !== 'undefined' && typeof document.createElement === 'function' && typeof btnEl.appendChild === 'function') {
        const sp = document.createElement('span');
        sp.id = 'btnAskLocalRagLabel';
        sp.textContent = labelText;
        btnEl.appendChild(sp);
        return;
      }
      btnEl.textContent = labelText;
    }

    function insertRagSourceRef(refText) {
      const inputEl = document.getElementById('smartComposerInput');
      const ref = String(refText || '').trim();
      if (!inputEl || !ref) return;
      if (typeof cancelComposerAtSuggest === 'function') cancelComposerAtSuggest(true);
      cancelSmartComposerPendingRequests();
      _smartReqSeq += 1;
      _smartGhostText = '';
      _smartGhostSource = '';
      const cur = inputEl.value || '';
      const sep = cur && !/\s$/.test(cur) ? ' ' : '';
      inputEl.value = cur + sep + ref + ' ';
      _smartLastDraft = inputEl.value;
      inputEl.focus();
      const endPos = inputEl.value.length;
      try { inputEl.setSelectionRange(endPos, endPos); } catch {}
      renderSmartComposerMirror();
      if (inputEl.value.trim().length >= 3 && inputEl.value.length <= 1200) {
        scheduleSmartAutocomplete(inputEl.value, { afterAccept: true });
      }
    }

    function clearLocalRagChat() {
      if (typeof _localRagEpoch === 'number') _localRagEpoch += 1;
      const activeReqId = typeof _localRagActiveReqId === 'string' ? _localRagActiveReqId : '';
      _localRagActiveReqId = '';
      if (typeof _localRagAbortCtrl !== 'undefined' && _localRagAbortCtrl) {
        try { _localRagAbortCtrl.abort(); } catch {}
        _localRagAbortCtrl = null;
      }
      if (activeReqId && typeof panelFetch === 'function') {
        try {
          void Promise.resolve(panelFetch('/api/local-chat/abort', {
            method: 'POST',
            body: JSON.stringify({ requestId: activeReqId }),
          })).catch(function () {});
        } catch {}
      }
      if (typeof cancelPendingComposerAuxOps === 'function') {
        cancelPendingComposerAuxOps();
      }
      if (typeof _smartReqSeq === 'number') _smartReqSeq += 1;
      if (typeof cancelSmartComposerPendingRequests === 'function') {
        cancelSmartComposerPendingRequests();
      }
      if (typeof cancelComposerAtSuggest === 'function') {
        cancelComposerAtSuggest(true);
      }
      if (typeof _localRagBusy === 'boolean') _localRagBusy = false;
      if (typeof _localRagLastHeaderMeta !== 'undefined') _localRagLastHeaderMeta = null;
      _localRagShowZeroTokBadge = true;
      const btnEl = document.getElementById('btnAskLocalRag');
      if (btnEl) {
        btnEl.disabled = false;
        setAskLocalRagButtonLabel(btnEl, L('Локально · 0 тк', 'Local · 0 tok'));
      }
      _localRagHistory.length = 0;
      const labelEl = document.getElementById('localRagMetaLabel');
      if (labelEl) labelEl.textContent = L('Локальный RAG-диалог · 0 тк', 'Local RAG Chat · 0 tok');
      updateComposerEngineBadge('', L('RAM + GPU · 0 тк', 'RAM + GPU · 0 tok'));
      flashComposerStatus('', '');
      renderLocalRagMessages();
    }

    async function askLocalRagChat() {
      if (_localRagBusy) return;
      const inputEl = document.getElementById('smartComposerInput');
      const btnEl = document.getElementById('btnAskLocalRag');
      const metaEl = document.getElementById('localRagMetaLabel');
      const text = inputEl ? inputEl.value.trim() : '';
      if (!text) {
        flashComposerStatus(L('Введите вопрос по проекту для локального RAG-чата', 'Enter a workspace question for Local RAG Chat'), 'warn', 3200);
        if (inputEl) inputEl.focus();
        return;
      }
      if (text.length > 12000) {
        flashComposerStatus(L('Слишком длинный запрос для локального RAG (макс. 12 000 символов)', 'Prompt too long for Local RAG (max 12,000 chars)'), 'warn', 4200);
        if (inputEl) inputEl.focus();
        return;
      }

      if (typeof cancelComposerAtSuggest === 'function') cancelComposerAtSuggest(true);
      cancelSmartComposerPendingRequests();
      _smartReqSeq += 1;
      _smartGhostText = '';
      _smartGhostSource = '';
      _smartLastDraft = '';
      if (inputEl) {
        inputEl.value = '';
        inputEl.style.height = '56px';
        inputEl.focus();
      }
      updateComposerEngineBadge('loading', L('GPU RAG · ответ...', 'GPU RAG · answering...'));
      renderSmartComposerMirror();

      const priorTurns = _localRagHistory
        .filter(function (m) { return !m.error && (m.role === 'user' || m.role === 'assistant'); })
        .slice(-10)
        .map(function (m) { return { role: m.role, content: m.content }; });

      _localRagHistory.push({ role: 'user', content: text });
      renderLocalRagMessages();

      const ragEpoch = typeof _localRagEpoch === 'number' ? _localRagEpoch : 0;
      const reqId = 'lc-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8);
      _localRagActiveReqId = reqId;
      const ragAbortCtrl = typeof AbortController === 'function' ? new AbortController() : null;
      if (typeof _localRagAbortCtrl !== 'undefined') _localRagAbortCtrl = ragAbortCtrl;
      _localRagBusy = true;
      _localRagShowZeroTokBadge = true;
      if (btnEl) {
        btnEl.disabled = true;
        setAskLocalRagButtonLabel(btnEl, L('Думает…', 'Thinking…'));
      }
      flashComposerStatus(L('Локальный RAG-поиск и ответ на GPU (0% квоты)…', 'Local RAG search & GPU answer (0% cloud quota)…'), 'info', 25000);

      try {
        const fetchOpts = {
          method: 'POST',
          body: JSON.stringify({ message: text, messages: priorTurns, requestId: reqId }),
        };
        if (ragAbortCtrl) fetchOpts.signal = ragAbortCtrl.signal;
        const res = await panelFetch('/api/local-chat', fetchOpts);
        if (typeof _localRagEpoch === 'number' && ragEpoch !== _localRagEpoch) return;
        const data = res ? await res.json() : null;
        if (typeof _localRagEpoch === 'number' && ragEpoch !== _localRagEpoch) return;
        if (data && data.ok && data.answer) {
          const tokNum = Number(data.contextTokensEst || 0);
          const msNum = Number(data.latencyMs || 0);
          const numCtx = Number(data.numCtxUsed || 0);
          const tokText = tokNum ? (tokNum + L(' тк окна', ' ctx tok')) : '';
          const msText = msNum ? (Math.round(msNum / 100) / 10 + L(' с', ' s')) : '';
          const groundingObj = (data.grounding && typeof data.grounding === 'object') ? data.grounding : null;
          let groundingBadgeText = '';
          if (groundingObj) {
            if (groundingObj.grounded === false) {
              groundingBadgeText = L('! Есть неподтверждённые имена', '! Contains unverified symbols');
            } else {
              const vFilesCount = Array.isArray(groundingObj.verifiedFiles) ? groundingObj.verifiedFiles.length : 0;
              const vSymsCount = Array.isArray(groundingObj.verifiedSymbols) ? groundingObj.verifiedSymbols.length : 0;
              const vCount = vFilesCount + vSymsCount;
              groundingBadgeText = vCount > 0 ? ('✓ AST · ' + vCount) : L('✓ Проверено в RAM', '✓ Verified in RAM');
            }
          }
          const metaText = [groundingBadgeText, tokText, msText].filter(Boolean).join(' · ');
          _localRagHistory.push({
            role: 'assistant',
            content: data.answer,
            model: data.model || 'GPU',
            metaText: metaText,
            contextTokensEst: tokNum,
            latencyMs: msNum,
            numCtxUsed: numCtx,
            grounding: groundingObj,
            sources: Array.isArray(data.sources) ? data.sources : [],
          });
          if (typeof _localRagLastHeaderMeta !== 'undefined') {
            _localRagLastHeaderMeta = { model: data.model || 'GPU', numCtxUsed: numCtx };
          }
          if (metaEl) {
            metaEl.textContent = (data.model || 'GPU') + (numCtx ? (' · ctx ' + numCtx) : '') + L(' · 0 тк облака', ' · 0 cloud tok');
          }
          updateComposerEngineBadge('gpu', L('GPU · 0 тк', 'GPU · 0 tok'));
          flashComposerStatus(L('✓ Ответ получен локально (0% облачной квоты)', '✓ Local answer received (0% cloud quota)'), 'ok', 4200);
        } else {
          const errText = (data && data.error) ? String(data.error) : L('Локальная модель не ответила (проверьте Ollama и переключатель GPU)', 'Local model did not respond (check Ollama and GPU toggle)');
          _localRagHistory.push({ role: 'assistant', content: errText, error: true });
          updateComposerEngineBadge('', L('RAM + GPU · 0 тк', 'RAM + GPU · 0 tok'));
          flashComposerStatus('! ' + errText, 'err', 5500);
        }
      } catch (err) {
        if (typeof _localRagEpoch === 'number' && ragEpoch !== _localRagEpoch) return;
        const errMsg = (err && err.message) ? String(err.message) : L('Сетевой сбой sidecar при обращении к /api/local-chat', 'Sidecar network error calling /api/local-chat');
        _localRagHistory.push({ role: 'assistant', content: errMsg, error: true });
        updateComposerEngineBadge('', L('RAM + GPU · 0 тк', 'RAM + GPU · 0 tok'));
        flashComposerStatus('! ' + errMsg, 'err', 5500);
      } finally {
        if (_localRagActiveReqId === reqId) {
          _localRagActiveReqId = '';
        }
        if (typeof _localRagAbortCtrl !== 'undefined' && _localRagAbortCtrl === ragAbortCtrl) {
          _localRagAbortCtrl = null;
        }
        if (typeof _localRagEpoch === 'number' && ragEpoch === _localRagEpoch || typeof _localRagEpoch !== 'number') {
          _localRagBusy = false;
          if (btnEl) {
            btnEl.disabled = false;
            setAskLocalRagButtonLabel(btnEl, L('Локально · 0 тк', 'Local · 0 tok'));
          }
          renderLocalRagMessages();
        }
      }
    }

    function flashComposerStatus(message, tone, durationMs) {
      const hintEl = document.getElementById('composerHintText');
      if (!hintEl) return;
      if (_smartComposerStatusTimer) {
        clearTimeout(_smartComposerStatusTimer);
        _smartComposerStatusTimer = null;
      }
      if (!message) {
        hintEl.className = 'composer-shortcuts';
        hintEl.innerHTML = getDefaultComposerHintHtml();
        return;
      }
      const safeTone = (tone === 'ok' || tone === 'warn' || tone === 'err' || tone === 'info') ? tone : 'info';
      hintEl.className = 'composer-shortcuts is-status-' + safeTone;
      hintEl.textContent = String(message);
      const ttl = Number(durationMs) > 0 ? Number(durationMs) : 4500;
      _smartComposerStatusTimer = setTimeout(function () {
        _smartComposerStatusTimer = null;
        hintEl.className = 'composer-shortcuts';
        hintEl.innerHTML = getDefaultComposerHintHtml();
      }, ttl);
    }

    function clearSmartComposer() {
      const inputEl = document.getElementById('smartComposerInput');
      if (typeof cancelComposerAtSuggest === 'function') cancelComposerAtSuggest(true);
      cancelSmartComposerPendingRequests();
      _smartReqSeq += 1;
      _smartGhostText = '';
      _smartGhostSource = '';
      _smartLastDraft = '';
      if (inputEl) {
        inputEl.value = '';
        inputEl.style.height = '56px';
        inputEl.focus();
      }
      flashComposerStatus('', '');
      updateComposerEngineBadge('', L('RAM + GPU · 0 тк', 'RAM + GPU · 0 tok'));
      renderSmartComposerMirror();
    }

    function applyComposerChip(promptText) {
      const inputEl = document.getElementById('smartComposerInput');
      if (!inputEl) return;
      if (typeof cancelComposerAtSuggest === 'function') cancelComposerAtSuggest(true);
      cancelSmartComposerPendingRequests();
      _smartGhostText = '';
      _smartGhostSource = '';
      const text = String(promptText || '');
      inputEl.value = text;
      _smartLastDraft = text;
      inputEl.focus();
      try { inputEl.setSelectionRange(text.length, text.length); } catch {}
      flashComposerWellAccepted();
      renderSmartComposerMirror();
      scheduleSmartAutocomplete(text);
    }

    const _SMART_SEND_QUEUE_LIMIT = 100;
    const _SMART_SEND_QUEUE_TTL_MS = 45000;
    const _smartSendQueue = [];
    let _smartSendProcessing = false;
    let _smartSendQueueTimer = null;
    let _smartSendDroppedCount = 0;

    function syncSmartSendButtonLabel(overrideText) {
      const sendBtn = document.getElementById('btnSendSmartComposer');
      if (!sendBtn) return;
      if (overrideText) {
        sendBtn.textContent = overrideText;
        return;
      }
      const totalPending = _smartSendQueue.length + (_smartSendProcessing ? 1 : 0);
      if (_smartSendQueue.length > 0) {
        sendBtn.textContent = L('В очереди (', 'Queued (') + totalPending + ')';
      } else if (_smartSendProcessing) {
        sendBtn.textContent = L('Отправка…', 'Sending…');
      } else if (!_smartSendBtnResetTimer) {
        sendBtn.textContent = L('В чат ↑', 'Send ↑');
      }
    }

    function pruneSmartSendQueue() {
      const now = Date.now();
      let dropped = 0;
      let guard = 0;
      while (_smartSendQueue.length > 0 && guard < _SMART_SEND_QUEUE_LIMIT + 10) {
        guard += 1;
        const head = _smartSendQueue[0];
        if (!head || now >= head.expiresAt) {
          _smartSendQueue.shift();
          dropped += 1;
        } else {
          break;
        }
      }
      if (dropped > 0) {
        _smartSendDroppedCount += dropped;
      }
      return dropped;
    }

    function scheduleNextSmartSendTick() {
      if (_smartSendProcessing || _smartSendQueue.length === 0 || _smartSendQueueTimer) return;
      _smartSendQueueTimer = setTimeout(function () {
        _smartSendQueueTimer = null;
        void processNextSmartSend();
      }, 0);
    }

    function enqueueSmartComposerMessage(text, options) {
      const now = Date.now();
      let dropped = pruneSmartSendQueue();
      let guard = 0;
      while (_smartSendQueue.length >= _SMART_SEND_QUEUE_LIMIT && guard < _SMART_SEND_QUEUE_LIMIT + 2) {
        guard += 1;
        _smartSendQueue.shift();
        dropped += 1;
        _smartSendDroppedCount += 1;
      }
      _smartSendQueue.push({
        text: String(text || ''),
        options: (options && typeof options === 'object') ? options : null,
        createdAt: now,
        expiresAt: now + _SMART_SEND_QUEUE_TTL_MS,
      });
      if (_smartSendBtnResetTimer) {
        clearTimeout(_smartSendBtnResetTimer);
        _smartSendBtnResetTimer = null;
      }
      syncSmartSendButtonLabel();
      if (dropped > 0) {
        flashComposerStatus(L('Лимит 100: автосброс старых задач (' + dropped + '), в очереди: ' + _smartSendQueue.length, 'Queue limit 100: dropped oldest (' + dropped + '), queued: ' + _smartSendQueue.length), 'warn', 4200);
      } else if (_smartSendQueue.length > 1 || _smartSendProcessing) {
        flashComposerStatus(L('Добавлено в очередь (в ожидании: ' + _smartSendQueue.length + ')', 'Queued (waiting: ' + _smartSendQueue.length + ')'), 'info', 4000);
      } else {
        flashComposerStatus(L('Отправка запроса в чат Antigravity…', 'Sending prompt to Antigravity chat…'), 'info', 8000);
      }
      scheduleNextSmartSendTick();
    }

    async function processNextSmartSend() {
      if (_smartSendProcessing) return;
      _smartSendProcessing = true;
      syncSmartSendButtonLabel();
      try {
        const expiredCount = pruneSmartSendQueue();
        if (expiredCount > 0 && _smartSendQueue.length === 0) {
          flashComposerStatus(L('Автосброс устаревших задач очереди (' + expiredCount + ')', 'Expired stale queued tasks (' + expiredCount + ')'), 'warn', 4200);
          return;
        }
        const item = _smartSendQueue.shift();
        if (!item || !item.text) return;

        syncSmartSendButtonLabel();
        let res = null;
        try {
          const itemOpts = item.options || null;
          const isForceNew = Boolean(itemOpts && itemOpts.forceNewConversation);
          res = await dispatchPromptToChatDetailed(
            item.text,
            L('✓ Запрос отправлен в активный чат', '✓ Sent to active chat'),
            L('Активный чат недоступен — запрос скопирован в буфер (Ctrl+V)', 'Active chat unavailable — copied to clipboard (Ctrl+V)'),
            isForceNew
              ? L('✓ Исправление запущено в отдельном чате проекта', '✓ Fix started in a separate project chat')
              : L('✓ Открыт новый чат и отправлен запрос', '✓ Opened new chat and sent prompt'),
            itemOpts
          );
        } catch (err) {
          res = {
            sent: false,
            copied: false,
            statusText: (err && err.message) ? String(err.message) : L('Ошибка шага очереди отправки', 'Send queue step error'),
          };
        }

        if (res && res.sent) {
          void loadSmartComposerContext();
          const remainingSuffix = _smartSendQueue.length > 0 ? (L(' · осталось: ', ' · remaining: ') + _smartSendQueue.length) : '';
          flashComposerStatus((res.statusText || L('✓ Запрос отправлен в чат', '✓ Sent to chat')) + remainingSuffix, 'ok', 4200);
          if (_smartSendQueue.length === 0) {
            syncSmartSendButtonLabel(L('Отправлено ✓', 'Sent ✓'));
            _smartSendBtnResetTimer = setTimeout(function () {
              _smartSendBtnResetTimer = null;
              syncSmartSendButtonLabel();
            }, 1800);
          }
        } else if (res && res.copied) {
          flashComposerStatus(res.statusText || L('Запрос скопирован в буфер — вставьте в чат (Ctrl+V)', 'Copied to clipboard — paste in chat (Ctrl+V)'), 'warn', 5500);
          if (_smartSendQueue.length === 0) {
            syncSmartSendButtonLabel(L('В буфере ✓', 'Copied ✓'));
            _smartSendBtnResetTimer = setTimeout(function () {
              _smartSendBtnResetTimer = null;
              syncSmartSendButtonLabel();
            }, 2200);
          }
        } else {
          flashComposerStatus('! ' + ((res && res.statusText) || L('Не удалось отправить запрос в чат', 'Failed to send prompt to chat')), 'err', 6000);
        }
      } finally {
        _smartSendProcessing = false;
        syncSmartSendButtonLabel();
        if (_smartSendQueue.length > 0) {
          scheduleNextSmartSendTick();
        }
      }
    }

    async function sendSmartComposer() {
      const inputEl = document.getElementById('smartComposerInput');
      const rawText = inputEl ? inputEl.value.trim() : '';
      if (!rawText) {
        flashComposerStatus(L('Введите запрос или выберите готовую подсказку выше', 'Enter a prompt or pick a quick chip above'), 'warn', 3200);
        if (inputEl) inputEl.focus();
        return;
      }
      const text = (_composerGrillArmed && !/^\[Grill-Me/i.test(rawText))
        ? ((isRu()
            ? '[Grill-Me: проведи детальный опрос по развилкам перед кодом] '
            : '[Grill-Me: run a detailed decision-tree interview before coding] ') + rawText)
        : rawText;
      if (text.length > 32000) {
        flashComposerStatus(L('Слишком длинный текст запроса (макс. 32 000 символов)', 'Prompt message is too long (max 32,000 chars)'), 'warn', 4200);
        if (inputEl) inputEl.focus();
        return;
      }
      if (_composerGrillArmed) {
        _composerGrillArmed = false;
        syncComposerGrillToggleUi();
      }
      if (typeof cancelComposerAtSuggest === 'function') cancelComposerAtSuggest(true);
      cancelSmartComposerPendingRequests();
      _smartReqSeq += 1;
      _smartGhostText = '';
      _smartGhostSource = '';
      _smartLastDraft = '';
      if (inputEl) {
        inputEl.value = '';
        inputEl.style.height = '56px';
        inputEl.focus();
      }
      updateComposerEngineBadge('', L('RAM + GPU · 0 тк', 'RAM + GPU · 0 tok'));
      renderSmartComposerMirror();
      enqueueSmartComposerMessage(text);
    }

    let _smartContextSeq = 0;

    async function loadSmartComposerContext() {
      const reqSeq = ++_smartContextSeq;
      const wsEpoch = typeof getPanelWorkspaceEpoch === 'function' ? getPanelWorkspaceEpoch() : 0;
      try {
        const res = await panelFetch('/api/autocomplete', {
          method: 'POST',
          body: JSON.stringify({ mode: 'context' }),
        });
        if (reqSeq !== _smartContextSeq) return;
        if (typeof getPanelWorkspaceEpoch === 'function' && wsEpoch !== getPanelWorkspaceEpoch()) return;
        if (!res || !res.ok) return;
        const data = await res.json();
        if (reqSeq !== _smartContextSeq) return;
        if (typeof getPanelWorkspaceEpoch === 'function' && wsEpoch !== getPanelWorkspaceEpoch()) return;
        if (data && data.ok && Array.isArray(data.chips)) {
          renderSmartComposerChips(data.chips);
        }
      } catch {}
    }

    let _composerAtTimer = null;
    let _composerAtSeq = 0;
    let _composerAtAbortCtrl = null;
    let _composerAtItems = [];
    let _composerAtActiveIdx = -1;
    let _composerAtQueryToken = '';
    let _composerAttachedImageB64 = '';
    let _composerVoiceRec = null;

    function cancelComposerAtSuggest(closeMenu) {
      if (typeof _composerAtSeq === 'number') _composerAtSeq += 1;
      if (_composerAtTimer) {
        clearTimeout(_composerAtTimer);
        _composerAtTimer = null;
      }
      if (typeof _composerAtAbortCtrl !== 'undefined' && _composerAtAbortCtrl) {
        try { _composerAtAbortCtrl.abort(); } catch {}
        _composerAtAbortCtrl = null;
      }
      if (closeMenu) {
        _composerAtQueryToken = '';
        if (typeof renderComposerAtMenu === 'function') {
          renderComposerAtMenu([]);
        }
      }
    }

    function isComposerAtMenuOpen() {
      const menuEl = document.getElementById('composerAtMenu');
      return Boolean(menuEl && menuEl.style.display === 'block' && Array.isArray(_composerAtItems) && _composerAtItems.length > 0);
    }

    function syncComposerAtMenuHighlight() {
      const menuEl = document.getElementById('composerAtMenu');
      if (!menuEl || typeof menuEl.querySelectorAll !== 'function') return;
      const btns = menuEl.querySelectorAll('button[data-action="selectComposerAtItem"]');
      for (let i = 0; i < btns.length; i++) {
        const active = i === _composerAtActiveIdx;
        if (btns[i].classList) btns[i].classList.toggle('active', active);
        if (btns[i].setAttribute) btns[i].setAttribute('aria-selected', active ? 'true' : 'false');
        if (btns[i].style) {
          btns[i].style.borderColor = active ? 'var(--accent-cyan)' : '';
          btns[i].style.background = active ? 'rgba(77, 139, 140, 0.16)' : '';
        }
        if (active && typeof btns[i].scrollIntoView === 'function') {
          try { btns[i].scrollIntoView({ block: 'nearest' }); } catch {}
        }
      }
    }

    function moveComposerAtSelection(delta) {
      if (!Array.isArray(_composerAtItems) || _composerAtItems.length === 0) return;
      const total = _composerAtItems.length;
      const base = _composerAtActiveIdx >= 0 && _composerAtActiveIdx < total ? _composerAtActiveIdx : 0;
      _composerAtActiveIdx = (base + delta + total) % total;
      syncComposerAtMenuHighlight();
    }

    function renderComposerAtMenu(items) {
      const menuEl = document.getElementById('composerAtMenu');
      if (!menuEl) return;
      if (!Array.isArray(items) || items.length === 0) {
        _composerAtItems = [];
        _composerAtActiveIdx = -1;
        menuEl.style.display = 'none';
        menuEl.innerHTML = '';
        return;
      }
      _composerAtItems = items.slice();
      _composerAtActiveIdx = 0;
      let html = '';
      for (let i = 0; i < items.length; i++) {
        const it = items[i];
        const isAct = i === 0;
        const actStyle = isAct ? ' border-color: var(--accent-cyan); background: rgba(77, 139, 140, 0.16);' : '';
        html +=
          '<button type="button" class="win-btn' + (isAct ? ' active' : '') + '" role="option" aria-selected="' + (isAct ? 'true' : 'false') + '" data-at-idx="' + i + '" data-action="selectComposerAtItem" data-token="' + escapeHtml(it.token) + '" style="display: flex; width: 100%; justify-content: space-between; align-items: center; gap: 8px; padding: 4px 7px; margin-bottom: 2px; text-align: left; font-size: 10.5px;' + actStyle + '">' +
            '<span style="font-weight: 600; color: var(--accent-cyan);">' + escapeHtml(it.token) + '</span>' +
            '<span style="color: var(--text-sub); overflow: hidden; text-overflow: ellipsis; white-space: nowrap; max-width: 190px;">' + escapeHtml(pickText(it, 'detail', 'detailEn') || pickText(it, 'label', 'labelEn', '')) + '</span>' +
          '</button>';
      }
      menuEl.innerHTML = html;
      menuEl.style.display = 'block';
    }

    function checkSmartComposerAtTrigger(val) {
      const inputEl = document.getElementById('smartComposerInput');
      if (!inputEl) return;
      const caret = Number.isInteger(inputEl.selectionStart) ? inputEl.selectionStart : val.length;
      const beforeCaret = val.slice(0, caret);
      const m = /(?:^|\s)(@[A-Za-z0-9_:./-]*)$/.exec(beforeCaret);
      if (!m) {
        cancelComposerAtSuggest(true);
        return;
      }
      const queryToken = m[1];
      _composerAtQueryToken = queryToken;
      cancelComposerAtSuggest(false);
      const atSeq = typeof _composerAtSeq === 'number' ? _composerAtSeq : 0;
      const wsEpoch = typeof getPanelWorkspaceEpoch === 'function' ? getPanelWorkspaceEpoch() : 0;
      const isStaleAtWs = function () {
        return typeof getPanelWorkspaceEpoch === 'function' && wsEpoch !== getPanelWorkspaceEpoch();
      };
      _composerAtTimer = setTimeout(async function () {
        _composerAtTimer = null;
        if ((typeof _composerAtSeq === 'number' && atSeq !== _composerAtSeq) || isStaleAtWs()) return;
        const curVal = inputEl.value || '';
        const curCaret = Number.isInteger(inputEl.selectionStart) ? inputEl.selectionStart : curVal.length;
        const curMatch = /(?:^|\s)(@[A-Za-z0-9_:./-]*)$/.exec(curVal.slice(0, curCaret));
        if (!curMatch || curMatch[1] !== queryToken) return;
        const abortCtrl = typeof AbortController === 'function' ? new AbortController() : null;
        if (typeof _composerAtAbortCtrl !== 'undefined') _composerAtAbortCtrl = abortCtrl;
        try {
          const fetchOpts = {
            method: 'POST',
            body: JSON.stringify({ query: queryToken, limit: 8 }),
          };
          if (abortCtrl) fetchOpts.signal = abortCtrl.signal;
          const res = await panelFetch('/api/composer/at-suggest', fetchOpts);
          if ((typeof _composerAtSeq === 'number' && atSeq !== _composerAtSeq) || isStaleAtWs()) return;
          if (!res || !res.ok) return;
          const data = await res.json();
          if ((typeof _composerAtSeq === 'number' && atSeq !== _composerAtSeq) || isStaleAtWs()) return;
          const liveVal = inputEl.value || '';
          const liveCaret = Number.isInteger(inputEl.selectionStart) ? inputEl.selectionStart : liveVal.length;
          const liveMatch = /(?:^|\s)(@[A-Za-z0-9_:./-]*)$/.exec(liveVal.slice(0, liveCaret));
          if (!liveMatch || liveMatch[1] !== queryToken) return;
          if (data && data.ok && Array.isArray(data.items)) {
            renderComposerAtMenu(data.items);
          }
        } catch {} finally {
          if (typeof _composerAtAbortCtrl !== 'undefined' && _composerAtAbortCtrl === abortCtrl) {
            _composerAtAbortCtrl = null;
          }
        }
      }, 65);
    }

    function syncComposerAtMenuForCaret() {
      const inputEl = document.getElementById('smartComposerInput');
      if (!inputEl) return;
      const val = inputEl.value || '';
      const caret = Number.isInteger(inputEl.selectionStart) ? inputEl.selectionStart : val.length;
      const beforeCaret = val.slice(0, caret);
      const m = /(?:^|\s)(@[A-Za-z0-9_:./-]*)$/.exec(beforeCaret);
      if (!m || (_composerAtQueryToken && m[1] !== _composerAtQueryToken)) {
        if ((typeof isComposerAtMenuOpen === 'function' && isComposerAtMenuOpen()) || _composerAtTimer || _composerAtAbortCtrl) {
          cancelComposerAtSuggest(true);
        }
      }
    }

    function selectComposerAtItem(token) {
      const cleanToken = String(token || '').trim();
      const inputEl = document.getElementById('smartComposerInput');
      cancelComposerAtSuggest(true);
      cancelSmartComposerPendingRequests();
      _smartReqSeq += 1;
      _smartGhostText = '';
      _smartGhostSource = '';
      if (!inputEl || !cleanToken) return;
      const val = inputEl.value || '';
      const caret = Number.isInteger(inputEl.selectionStart) ? inputEl.selectionStart : val.length;
      const before = val.slice(0, caret);
      const after = val.slice(caret);
      const nextBefore = before.replace(/(?:^|\s)(@[A-Za-z0-9_:./-]*)$/, function (full, tok) {
        return full.slice(0, full.length - tok.length) + cleanToken + ' ';
      });
      inputEl.value = nextBefore + after;
      _smartLastDraft = inputEl.value;
      inputEl.focus();
      try {
        inputEl.setSelectionRange(nextBefore.length, nextBefore.length);
      } catch {}
      renderSmartComposerMirror();
      if (inputEl.value.trim().length >= 3 && inputEl.value.length <= 1200) {
        scheduleSmartAutocomplete(inputEl.value, { afterAccept: true });
      }
    }

    function clearComposerScreenshot() {
      _composerVisionEpoch += 1;
      _composerAttachSeq += 1;
      _composerVisionBusy = false;
      if (_composerVisionAbortCtrl) {
        try { _composerVisionAbortCtrl.abort(); } catch {}
        _composerVisionAbortCtrl = null;
      }
      const btn = document.getElementById('btnAnalyzeVision');
      if (btn) { btn.disabled = false; btn.textContent = L('Разобрать UI · 0 тк', 'Audit UI · 0 tok'); }
      _composerAttachedImageB64 = '';
      const bar = document.getElementById('composerImagePreviewBar');
      const thumb = document.getElementById('composerImageThumb');
      if (thumb) thumb.src = 'data:image/gif;base64,R0lGODlhAQABAIAAAAAAAP///yH5BAEAAAAALAAAAAABAAEAAAIBRAA7';
      if (bar) bar.style.display = 'none';
    }

    let _composerVisionEpoch = 0;
    let _composerAttachSeq = 0;
    let _composerCommitEpoch = 0;
    let _composerVisionBusy = false;
    let _composerCommitBusy = false;
    let _composerCommitShowZeroTokBadge = false;
    let _composerVisionAbortCtrl = null;
    let _composerCommitAbortCtrl = null;

    function syncComposerActionButtonsUi() {
      const ragBtn = document.getElementById('btnAskLocalRag');
      if (ragBtn) {
        if (typeof _localRagBusy !== 'undefined' && _localRagBusy) {
          setAskLocalRagButtonLabel(ragBtn, L('Думает…', 'Thinking…'));
        } else if (_localRagShowZeroTokBadge) {
          setAskLocalRagButtonLabel(ragBtn, L('Локально · 0 тк', 'Local · 0 tok'));
        } else {
          setAskLocalRagButtonLabel(ragBtn, L('Локально', 'Local'));
        }
      }
      const commitBtn = document.getElementById('btnPrepareCommit');
      if (commitBtn) {
        if (_composerCommitBusy) {
          commitBtn.textContent = L('Проверка…', 'Checking…');
        } else if (_composerCommitShowZeroTokBadge) {
          commitBtn.textContent = L('✓ Коммит · 0 тк', '✓ Commit · 0 tok');
        } else {
          commitBtn.textContent = L('✓ Коммит', '✓ Commit');
        }
      }
      const visionBtn = document.getElementById('btnAnalyzeVision');
      if (visionBtn) {
        visionBtn.textContent = _composerVisionBusy
          ? L('Анализ…', 'Analyzing…')
          : L('Разобрать UI · 0 тк', 'Audit UI · 0 tok');
      }
    }

    function cancelPendingComposerAuxOps() {
      _composerVisionEpoch += 1;
      _composerCommitEpoch += 1;
      _composerVisionBusy = false;
      _composerCommitBusy = false;
      if (_composerVisionAbortCtrl) {
        try { _composerVisionAbortCtrl.abort(); } catch {}
        _composerVisionAbortCtrl = null;
      }
      if (_composerCommitAbortCtrl) {
        try { _composerCommitAbortCtrl.abort(); } catch {}
        _composerCommitAbortCtrl = null;
      }
      const vBtn = document.getElementById('btnAnalyzeVision');
      if (vBtn) { vBtn.disabled = false; vBtn.textContent = L('Разобрать UI · 0 тк', 'Audit UI · 0 tok'); }
      const cBtn = document.getElementById('btnPrepareCommit');
      if (cBtn) {
        _composerCommitShowZeroTokBadge = true;
        cBtn.disabled = false;
        cBtn.textContent = L('✓ Коммит · 0 тк', '✓ Commit · 0 tok');
      }
    }

    function attachComposerScreenshotFile(file) {
      if (!file || !file.type || file.type.indexOf('image/') !== 0) return;
      if (file.size > 4 * 1024 * 1024) {
        flashComposerStatus(L('Скриншот превышает лимит 4 МБ', 'Screenshot exceeds 4 MB limit'), 'warn', 4000);
        return;
      }
      const attachSeq = ++_composerAttachSeq;
      const reader = new FileReader();
      reader.onload = function () {
        if (attachSeq !== _composerAttachSeq) return;
        const resultStr = String(reader.result || '');
        if (!resultStr) return;
        if (resultStr.length > 7.5 * 1024 * 1024) {
          flashComposerStatus(L('Скриншот превышает допустимый размер запроса', 'Screenshot exceeds allowed request size'), 'warn', 4000);
          return;
        }
        _composerVisionEpoch += 1;
        _composerVisionBusy = false;
        if (_composerVisionAbortCtrl) {
          try { _composerVisionAbortCtrl.abort(); } catch {}
          _composerVisionAbortCtrl = null;
        }
        const vBtn = document.getElementById('btnAnalyzeVision');
        if (vBtn) { vBtn.disabled = false; vBtn.textContent = L('Разобрать UI · 0 тк', 'Audit UI · 0 tok'); }
        _composerAttachedImageB64 = resultStr;
        const bar = document.getElementById('composerImagePreviewBar');
        const thumb = document.getElementById('composerImageThumb');
        const meta = document.getElementById('composerImageMeta');
        if (thumb) thumb.src = resultStr;
        if (meta) meta.textContent = (file.name || L('Скриншот', 'Screenshot')) + ' · ' + Math.max(1, Math.round(file.size / 1024)) + L(' КБ', ' KB');
        if (bar) bar.style.display = 'block';
        flashComposerStatus(L('Скриншот прикреплён — нажмите «Разобрать UI · 0 тк»', 'Screenshot attached — click "Audit UI · 0 tok"'), 'ok', 3500);
      };
      reader.readAsDataURL(file);
    }

    async function analyzeComposerScreenshot() {
      if (!_composerAttachedImageB64) {
        flashComposerStatus(L('Сначала вставьте скриншот (Ctrl+V)', 'Paste a screenshot first (Ctrl+V)'), 'warn', 3000);
        return;
      }
      if (_composerVisionAbortCtrl) {
        try { _composerVisionAbortCtrl.abort(); } catch {}
      }
      const visionEpoch = ++_composerVisionEpoch;
      const ragEpoch = typeof _localRagEpoch === 'number' ? _localRagEpoch : 0;
      const ac = typeof AbortController === 'function' ? new AbortController() : null;
      _composerVisionAbortCtrl = ac;
      const snapshotB64 = _composerAttachedImageB64;
      const inputEl = document.getElementById('smartComposerInput');
      const btn = document.getElementById('btnAnalyzeVision');
      _composerVisionBusy = true;
      if (btn) { btn.disabled = true; btn.textContent = L('Анализ…', 'Analyzing…'); }
      flashComposerStatus(L('Локальный визуальный разбор скриншота (Gemma 4, 0% квоты)…', 'Local visual screenshot audit (Gemma 4, 0% quota)…'), 'info', 25000);
      try {
        const fetchOpts = {
          method: 'POST',
          body: JSON.stringify({
            imageBase64: snapshotB64,
            userHint: inputEl ? inputEl.value.trim() : '',
          }),
        };
        if (ac) fetchOpts.signal = ac.signal;
        const res = await panelFetch('/api/composer/vision', fetchOpts);
        if (visionEpoch !== _composerVisionEpoch || (typeof _localRagEpoch === 'number' && ragEpoch !== _localRagEpoch) || !_composerAttachedImageB64) {
          return;
        }
        const data = (res && typeof res.json === 'function')
          ? await res.json().catch(function () { return null; })
          : null;
        if (visionEpoch !== _composerVisionEpoch || (typeof _localRagEpoch === 'number' && ragEpoch !== _localRagEpoch) || !_composerAttachedImageB64) {
          return;
        }
        if (res && !res.ok && (!data || !data.error)) {
          flashComposerStatus('! HTTP ' + res.status, 'err', 4500);
          return;
        }
        if (data && data.ok) {
          const defectsList = isRu()
            ? (Array.isArray(data.defectsRu) ? data.defectsRu : data.defectsEn)
            : (Array.isArray(data.defectsEn) ? data.defectsEn : data.defectsRu);
          const defects = Array.isArray(defectsList) && defectsList.length
            ? ('\n• ' + defectsList.join('\n• '))
            : '';
          const analysisTxt = pickText(data, 'analysisRu', 'analysisEn', '');
          const patchTxt = pickText(data, 'promptPatchRu', 'promptPatchEn', '');
          _localRagHistory.push({
            role: 'assistant',
            content: L('Визуальный разбор UI:\n', 'Visual UI Audit:\n') + analysisTxt + defects +
              (patchTxt ? (L('\n\nПромпт для правки:\n', '\n\nFix prompt:\n') + patchTxt) : ''),
            model: data.model || 'GPU Vision',
          });
          renderLocalRagMessages();
          if (inputEl && patchTxt && !inputEl.value.trim()) {
            inputEl.value = patchTxt;
            _smartLastDraft = inputEl.value;
            renderSmartComposerMirror();
          }
          flashComposerStatus(L('✓ UI разобран локально (0 тк облака)', '✓ UI audited locally (0 cloud tok)'), 'ok', 4200);
        } else {
          flashComposerStatus('! ' + ((data && data.error) || L('Локальный GPU недоступен', 'Local GPU unavailable')), 'err', 4800);
        }
      } catch (err) {
        if (visionEpoch !== _composerVisionEpoch || (typeof _localRagEpoch === 'number' && ragEpoch !== _localRagEpoch) || (err && err.name === 'AbortError')) {
          return;
        }
        flashComposerStatus(L('! Ошибка обращения к /api/composer/vision', '! Error calling /api/composer/vision'), 'err', 4500);
      } finally {
        if (_composerVisionAbortCtrl === ac) _composerVisionAbortCtrl = null;
        if (visionEpoch === _composerVisionEpoch) {
          _composerVisionBusy = false;
          if (btn) {
            btn.disabled = false;
            btn.textContent = L('Разобрать UI · 0 тк', 'Audit UI · 0 tok');
          }
        }
      }
    }

    async function prepareLocalCommit() {
      if (_composerCommitAbortCtrl) {
        try { _composerCommitAbortCtrl.abort(); } catch {}
      }
      const commitEpoch = ++_composerCommitEpoch;
      const ragEpoch = typeof _localRagEpoch === 'number' ? _localRagEpoch : 0;
      const ac = typeof AbortController === 'function' ? new AbortController() : null;
      _composerCommitAbortCtrl = ac;
      _composerCommitBusy = true;
      _composerCommitShowZeroTokBadge = true;
      const btn = document.getElementById('btnPrepareCommit');
      if (btn) { btn.disabled = true; btn.textContent = L('Проверка…', 'Checking…'); }
      flashComposerStatus(L('Локальный Pre-Commit (Shadow Guard + секреты + сообщение, 0 тк)…', 'Local Pre-Commit (Shadow Guard + secrets + message, 0 tok)…'), 'info', 20000);
      try {
        const fetchOpts = {
          method: 'POST',
          body: JSON.stringify({ action: 'prepare_commit', force: true }),
        };
        if (ac) fetchOpts.signal = ac.signal;
        const res = await panelFetch('/api/sentinel', fetchOpts);
        if (commitEpoch !== _composerCommitEpoch || (typeof _localRagEpoch === 'number' && ragEpoch !== _localRagEpoch) || (ac && ac.signal.aborted)) return;
        const data = res ? await res.json() : null;
        if (commitEpoch !== _composerCommitEpoch || (typeof _localRagEpoch === 'number' && ragEpoch !== _localRagEpoch) || (ac && ac.signal.aborted)) return;
        const pc = data && data.preCommit ? data.preCommit : null;
        if (pc && pc.ok) {
          const statusLine = pc.readyToCommit
            ? L('✓ Готово к коммиту (0 критических блокеров)', '✓ Ready to commit (0 critical blockers)')
            : (L('[!] Блокеры перед коммитом:\n• ', '[!] Pre-commit blockers:\n• ') + (pc.blockers || []).join('\n• '));
          const warnLine = Array.isArray(pc.warnings) && pc.warnings.length
            ? (L('\n\n! Замечания:\n• ', '\n\n! Warnings:\n• ') + pc.warnings.join('\n• '))
            : '';
          const sumTxt = pickText(pc, 'summaryRu', 'summaryEn', '');
          const msgLine = pc.commitMessage
            ? (L('\n\nСообщение коммита:\n', '\n\nCommit message:\n') + pc.commitMessage + (sumTxt ? ('\n' + sumTxt) : ''))
            : ('\n\n' + (sumTxt || L('Изменений не обнаружено', 'No changes detected')));
          _localRagHistory.push({
            role: 'assistant',
            content: statusLine + warnLine + msgLine,
            model: pc.viaGpu ? 'GPU + Sentinel' : 'CPU + Sentinel',
          });
          renderLocalRagMessages();
          flashComposerStatus(
            pc.readyToCommit ? L('✓ Pre-Commit пройден', '✓ Pre-Commit passed') : L('! Найдены блокеры перед коммитом', '! Pre-Commit blockers found'),
            pc.readyToCommit ? 'ok' : 'warn',
            4500
          );
        } else {
          flashComposerStatus('! ' + ((data && data.error) || L('Pre-Commit завершился с ошибкой', 'Pre-Commit failed')), 'err', 4500);
        }
      } catch (err) {
        if (commitEpoch !== _composerCommitEpoch || (typeof _localRagEpoch === 'number' && ragEpoch !== _localRagEpoch) || (err && err.name === 'AbortError')) return;
        flashComposerStatus(L('! Ошибка вызова /api/sentinel prepare_commit', '! Error calling /api/sentinel prepare_commit'), 'err', 4500);
      } finally {
        if (_composerCommitAbortCtrl === ac) _composerCommitAbortCtrl = null;
        if (commitEpoch === _composerCommitEpoch && (typeof _localRagEpoch !== 'number' || ragEpoch === _localRagEpoch)) {
          _composerCommitBusy = false;
          if (btn) {
            btn.disabled = false;
            btn.textContent = L('✓ Коммит · 0 тк', '✓ Commit · 0 tok');
          }
        }
      }
    }

    let _composerVoiceSeq = 0;

    function toggleComposerVoice() {
      const Rec = window.SpeechRecognition || window.webkitSpeechRecognition;
      if (!Rec) {
        flashComposerStatus(L('Голосовой ввод Web Speech не поддерживается в текущем окне WebView', 'Web Speech voice input is not supported in this WebView'), 'warn', 4200);
        return;
      }
      const btn = document.getElementById('btnVoiceComposer');
      if (_composerVoiceRec) {
        const prevRec = _composerVoiceRec;
        _composerVoiceRec = null;
        if (btn) btn.classList.remove('active');
        try { prevRec.stop(); } catch {}
        flashComposerStatus(L('Запись остановлена', 'Recording stopped'), 'info', 2000);
        return;
      }
      try {
        const rec = new Rec();
        const voiceSeq = ++_composerVoiceSeq;
        const wsEpoch = typeof getPanelWorkspaceEpoch === 'function' ? getPanelWorkspaceEpoch() : 0;
        _composerVoiceRec = rec;
        rec.lang = isRu() ? 'ru-RU' : 'en-US';
        rec.interimResults = false;
        rec.maxAlternatives = 1;
        if (btn) btn.classList.add('active');
        flashComposerStatus(L('Слушаю диктовку...', 'Listening for dictation...'), 'info', 10000);
        rec.onresult = async function (ev) {
          const rawTranscript = (ev.results && ev.results[0] && ev.results[0][0] && ev.results[0][0].transcript) || '';
          if (!rawTranscript) return;
          const inputEl = document.getElementById('smartComposerInput');
          const draftBefore = inputEl ? inputEl.value : '';
          const reqSeqBefore = typeof _smartReqSeq === 'number' ? _smartReqSeq : 0;
          const isStaleDraft = function () {
            if (voiceSeq !== _composerVoiceSeq) return true;
            if (typeof getPanelWorkspaceEpoch === 'function' && wsEpoch !== getPanelWorkspaceEpoch()) return true;
            if (typeof _smartReqSeq === 'number' && _smartReqSeq !== reqSeqBefore) return true;
            if (inputEl && inputEl.value !== draftBefore) return true;
            return false;
          };
          if (isStaleDraft()) return;
          try {
            const res = await panelFetch('/api/composer/voice-structure', {
              method: 'POST',
              body: JSON.stringify({ rawTranscript }),
            });
            if (isStaleDraft()) return;
            const data = res ? await res.json() : null;
            if (isStaleDraft()) return;
            const cleanText = (data && data.ok && data.structuredPrompt) ? data.structuredPrompt : rawTranscript;
            applyComposerChip(cleanText);
            flashComposerStatus(L('✓ Голос структурирован в промпт', '✓ Voice structured into prompt'), 'ok', 3500);
          } catch {
            if (isStaleDraft()) return;
            applyComposerChip(rawTranscript);
          }
        };
        rec.onerror = function () {
          if (_composerVoiceRec !== rec) return;
          flashComposerStatus(L('Не удалось распознать речь', 'Could not recognize speech'), 'warn', 3200);
        };
        rec.onend = function () {
          if (_composerVoiceRec === rec) {
            _composerVoiceRec = null;
            if (btn) btn.classList.remove('active');
          }
        };
        rec.start();
      } catch {
        _composerVoiceRec = null;
        if (btn) btn.classList.remove('active');
      }
    }

    function initSmartComposerWidget() {
      if (_smartComposerBound) return;
      const inputEl = document.getElementById('smartComposerInput');
      if (!inputEl) return;
      _smartComposerBound = true;
      inputEl.addEventListener('scroll', syncSmartComposerScrollOnly, { passive: true });
      inputEl.addEventListener('click', function () {
        renderSmartComposerMirror();
        if (typeof syncComposerAtMenuForCaret === 'function') syncComposerAtMenuForCaret();
      });
      inputEl.addEventListener('blur', function () {
        if (typeof cancelComposerAtSuggest === 'function') cancelComposerAtSuggest(true);
      });
      inputEl.addEventListener('paste', function (ev) {
        const items = ev.clipboardData && ev.clipboardData.items;
        if (!items) return;
        for (let i = 0; i < items.length; i++) {
          if (items[i].type && items[i].type.indexOf('image/') === 0) {
            const imgFile = items[i].getAsFile();
            if (imgFile) {
              ev.preventDefault();
              attachComposerScreenshotFile(imgFile);
              break;
            }
          }
        }
      });
      inputEl.addEventListener('dragover', function (ev) {
        ev.preventDefault();
      });
      inputEl.addEventListener('drop', function (ev) {
        const files = ev.dataTransfer && ev.dataTransfer.files;
        if (files && files[0] && files[0].type && files[0].type.indexOf('image/') === 0) {
          ev.preventDefault();
          attachComposerScreenshotFile(files[0]);
        }
      });
      inputEl.addEventListener('keyup', function (ev) {
        if (
          ev.key === 'ArrowLeft' ||
          ev.key === 'ArrowRight' ||
          ev.key === 'Home' ||
          ev.key === 'End' ||
          ev.key === 'PageUp' ||
          ev.key === 'PageDown'
        ) {
          renderSmartComposerMirror();
          if (typeof syncComposerAtMenuForCaret === 'function') syncComposerAtMenuForCaret();
        }
      });
      const atMenuBox = document.getElementById('composerAtMenu');
      if (atMenuBox) {
        atMenuBox.addEventListener('mousedown', function (ev) {
          if (ev.target && ev.target.closest && ev.target.closest('button[data-action="selectComposerAtItem"]')) {
            ev.preventDefault();
          }
        });
      }
      inputEl.addEventListener('keydown', function (ev) {
        const len = inputEl.value.length;
        const caretAtEnd = inputEl.selectionStart === len && inputEl.selectionEnd === len;
        if (typeof isComposerAtMenuOpen === 'function' && isComposerAtMenuOpen()) {
          const atCaret = Number.isInteger(inputEl.selectionStart) ? inputEl.selectionStart : len;
          const atBeforeCaret = (inputEl.value || '').slice(0, atCaret);
          const hasAtAtCaret = /(?:^|\s)(@[A-Za-z0-9_:./-]*)$/.test(atBeforeCaret);
          if (!hasAtAtCaret) {
            cancelComposerAtSuggest(true);
          } else {
            if (ev.key === 'Escape') {
              ev.preventDefault();
              cancelComposerAtSuggest(true);
              return;
            }
            if (ev.key === 'ArrowDown') {
              ev.preventDefault();
              moveComposerAtSelection(1);
              return;
            }
            if (ev.key === 'ArrowUp') {
              ev.preventDefault();
              moveComposerAtSelection(-1);
              return;
            }
            if ((ev.key === 'Enter' || ev.key === 'Tab') && !ev.shiftKey && !ev.ctrlKey && !ev.metaKey && !ev.isComposing) {
              ev.preventDefault();
              const chosen = _composerAtItems[_composerAtActiveIdx >= 0 ? _composerAtActiveIdx : 0];
              if (chosen && chosen.token) {
                selectComposerAtItem(chosen.token);
              } else {
                cancelComposerAtSuggest(true);
              }
              return;
            }
          }
        }
        if (ev.key === 'Escape') {
          const menuEl = document.getElementById('composerAtMenu');
          if (menuEl && menuEl.style.display === 'block') {
            ev.preventDefault();
            renderComposerAtMenu([]);
            return;
          }
        }
        if (ev.key === 'Tab' && !ev.shiftKey && _smartGhostText && caretAtEnd) {
          ev.preventDefault();
          acceptSmartComposerGhost(false);
          return;
        }
        if (ev.key === 'ArrowRight' && (ev.ctrlKey || ev.metaKey) && _smartGhostText && caretAtEnd) {
          ev.preventDefault();
          acceptSmartComposerGhost(true);
          return;
        }
        if (ev.key === 'Escape' && _smartGhostText) {
          ev.preventDefault();
          dismissSmartComposerGhost();
          return;
        }
        if (ev.key === 'Enter' && (ev.ctrlKey || ev.metaKey) && !ev.isComposing) {
          ev.preventDefault();
          void askLocalRagChat();
          return;
        }
        if (ev.key === 'Enter' && !ev.shiftKey && !ev.isComposing) {
          ev.preventDefault();
          void sendSmartComposer();
        }
      });
      renderSmartComposerMirror();
    }

    document.addEventListener('input', function (ev) {
      const target = ev.target;
      if (!target || !target.getAttribute) return;
      if (target.id && target.id.indexOf('inp-gpu') === 0) {
        target.setAttribute('data-dirty', '1');
      }
      const inputAction = target.getAttribute('data-input-action');
      if (inputAction === 'filterSkillsView') {
        filterSkillsView(target.value);
      } else if (inputAction === 'onSmartComposerInput') {
        handleSmartComposerInput();
      } else if (inputAction === 'onProjectGraphSearch') {
        onProjectGraphSearch(target.value);
      }
    });

    const _isStandaloneGraphView = (function () {
      try {
        const pathname = String((window.location && window.location.pathname) || '').replace(/\/+$/, '');
        if (pathname === '/graph') return true;
        return new URLSearchParams(window.location.search).get('view') === 'graph';
      } catch {
        return false;
      }
    })();

    let _lastVisibilityStateRefreshAt = Date.now();
    document.body.classList.toggle('is-tab-hidden', document.visibilityState !== 'visible');
    document.addEventListener('visibilitychange', function () {
      const isHidden = document.visibilityState !== 'visible';
      document.body.classList.toggle('is-tab-hidden', isHidden);
      if (!isHidden) {
        if (!_isStandaloneGraphView) {
          const now = Date.now();
          const needsInitialHydrate = typeof _initialStateHydrated === 'boolean' && !_initialStateHydrated;
          if (needsInitialHydrate && typeof refreshAll === 'function') {
            if (typeof _initialHydrateRetryAttempt === 'number') _initialHydrateRetryAttempt = 0;
            if (typeof clearInitialHydrateRetryTimer === 'function') clearInitialHydrateRetryTimer();
            _lastVisibilityStateRefreshAt = now;
            void refreshAll({ silent: true });
          } else if (now - _lastVisibilityStateRefreshAt >= 15000 && typeof refreshAll === 'function') {
            _lastVisibilityStateRefreshAt = now;
            void refreshAll({ silent: true });
          } else if (typeof refreshSidecarOpenWorkspacesFast === 'function') {
            void refreshSidecarOpenWorkspacesFast(true).then(function () {
              pollTelemetryTick();
            });
          } else {
            pollTelemetryTick();
          }
        }
      } else {
        if (telemetryPollTimer) {
          clearTimeout(telemetryPollTimer);
          telemetryPollTimer = null;
        }
        if (typeof clearInitialHydrateRetryTimer === 'function') {
          clearInitialHydrateRetryTimer();
        }
      }
    });

    if (typeof window !== 'undefined' && typeof window.addEventListener === 'function') {
      window.addEventListener('online', function () {
        if (_isStandaloneGraphView) return;
        const needsInitialHydrate = typeof _initialStateHydrated === 'boolean' && !_initialStateHydrated;
        if (needsInitialHydrate && typeof refreshAll === 'function') {
          if (typeof _initialHydrateRetryAttempt === 'number') _initialHydrateRetryAttempt = 0;
          if (typeof clearInitialHydrateRetryTimer === 'function') clearInitialHydrateRetryTimer();
          void refreshAll({ silent: true });
        } else if (typeof _panelReconnectingActive === 'boolean' && _panelReconnectingActive && typeof pollTelemetryTick === 'function') {
          pollTelemetryTick();
        }
      });
    }

    (async function init() {
      if (_isStandaloneGraphView) {
        return;
      }
      try {
        applyPanelViewModeDom('full', false);
        const savedFullTab = localStorage.getItem(PANEL_FULL_TAB_STORAGE_KEY);
        if (typeof applyPanelFullTabDom === 'function') {
          applyPanelFullTabDom(savedFullTab || 'cockpit', false);
        }
        const savedScale = localStorage.getItem(PANEL_UI_SCALE_STORAGE_KEY);
        applyPanelUiScaleDom(savedScale || 'auto', false);
      } catch {}
      ensureBlockMoveControls();
      setupSpoilerPersistence();
      applyAllCollapsedCardsState();
      applyAllSpoilersOpenState();
      applyPanelBlockOrder(null);
      initBlockVisibilityObserver();
      initSmartComposerWidget();
      if (typeof initFullLeftRailStickySync === 'function') {
        initFullLeftRailStickySync();
      }
      await refreshAll();
      if (typeof scheduleSyncAllSlidingPills === 'function') {
        scheduleSyncAllSlidingPills();
      }
      void loadSmartComposerContext();
      if (typeof checkPluginUpdate === 'function') {
        void checkPluginUpdate({ force: false, silent: true });
      }
    })();
