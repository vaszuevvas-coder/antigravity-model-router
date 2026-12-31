/**
 * @file composer-plugin-debug.mjs
 * @description Sidecar panel API routes for Smart Composer handoff/autocomplete/chat/vision/voice,
 * local RAG chat, plugin updater/changelog, and diagnostic debug logs.
 */

import { existsSync, readdirSync } from 'node:fs';
import { basename, join } from 'node:path';
import { safeReadJsonSync } from '../../../core/safe-json.mjs';
import { isGpuEmbedEnabled, isGpuModelDisabled } from '../../../core/gpu/gpu-shared-state.mjs';
import { normalizeLang, pickLang } from '../../../core/i18n.mjs';
import {
  applyPluginUpdate,
  checkForPluginUpdate,
  clearPluginUpdateStatus,
  getPluginUpdateStatus,
  isAllowedPluginDownloadUrl,
  readPluginMeta,
} from '../../../core/plugin-updater.mjs';
import { loadPluginChangelog } from '../../../core/changelog-parser.mjs';
import {
  appendDebugLog,
  buildDiagnosticBundle,
  clearDebugLog,
  formatDiagnosticBundleSummary,
  getDebugLogStatus,
  readDebugLogEntries,
  VALID_DEBUG_LOG_MODES,
} from '../../../core/debug-logger.mjs';
import { getActiveSidecarRequest } from '../lib/panel-security.mjs';
import {
  getLocalGpuMod,
  loadState,
  panelRuntime,
  postRamDaemonJson,
  safeGetCachedRepoMap,
  saveState,
} from '../lib/panel-state-skills.mjs';
import {
  ALLOWED_SLASH_COMMANDS,
  DEFAULT_CHAT_QUEUE_MAX_SIZE,
  Queue,
  SAFE_SIDE_ID_RE,
  buildComposerAtSuggestions,
  computeFastRamAutocomplete,
  dispatchChatMessageFromSidecar,
  getAutocompleteCtxRefreshQueue,
  getAutocompleteWorkspaceContext,
  prioritizeContextForDraft,
} from '../lib/panel-composer-engine.mjs';
import {
  safeGetGpuStatus,
  safeGetKnowledgeSnapshot,
  safeGetRamCacheStatus,
  safeGetWiretapFaults,
  safeListShadowWorktrees,
} from '../lib/panel-telemetry-collectors.mjs';

/**
 * Registers the 19 composer, local-chat, plugin-update, and debug panel API routes on `ctx.app`.
 * @param {ReturnType<import('../lib/panel-route-context.mjs').createPanelRouteContext>} ctx
 */
export function registerComposerPluginDebugRoutes(ctx) {
  const {
    app,
    options,
    panelLoadedVersion,
    panelServerStartedAt,
    resolveUpdaterRoot,
    logServerErr,
    logServerInfo,
    clampFiniteInt,
    hasRequestContext,
    isRouteAuthorized,
    resolvePanelWorkspaceFromRequest,
    composerHandoff,
    invalidateReadCaches,
    registerCleanup,
  } = ctx;

  const resolveReq = typeof ctx.resolveReq === 'function'
    ? ctx.resolveReq
    : ((req) => req || getActiveSidecarRequest() || null);

  app.api('/api/composer/handoff', async (data, req) => {
    if (!isRouteAuthorized(req)) return { ok: false, status: 403, error: 'Forbidden origin' };
    const rawTokens = Array.isArray(data?.tokens) ? data.tokens : [];
    const tokens = rawTokens
      .map((t) => String(t || '').trim().slice(0, 512))
      .filter(Boolean)
      .slice(0, 32);
    const prompt = typeof data?.prompt === 'string' ? data.prompt.trim().slice(0, 6000) : '';
    const text = typeof data?.text === 'string' ? data.text.trim().slice(0, 8000) : '';
    if (tokens.length === 0 && !prompt && !text) {
      return { ok: false, error: 'Empty composer handoff payload' };
    }
    const seq = composerHandoff.set({ tokens, prompt, text });
    invalidateReadCaches?.();
    return { ok: true, seq };
  }, 'POST');

  let activeAutocompleteAbort = null;
  let autocompleteOrderSeq = 0;
  let latestAutocompleteOrderSeq = 0;
  const chatMessageQueue = new Queue({
    maxSize: DEFAULT_CHAT_QUEUE_MAX_SIZE,
    maxAgeMs: 45000,
    taskTimeoutMs: 20000,
    parallelBatchSize: 4,
    autoProcess: true,
    onError: (err) => {
      console.warn('[sidecar/chat-queue] step error:', err?.message || err);
    },
  });
  const autocompleteGpuQueue = new Queue({
    maxSize: DEFAULT_CHAT_QUEUE_MAX_SIZE,
    maxAgeMs: 8000,
    taskTimeoutMs: 6800,
    parallelBatchSize: 1,
    autoProcess: true,
    onError: (err) => {
      if (err?.code !== 'AUTOCOMPLETE_SUPERSEDED') {
        logServerErr('autocomplete_queue_error', err);
      }
    },
  });

  app.api('/api/autocomplete', async (data, req) => {
    req = resolveReq(req);
    if (!isRouteAuthorized(req)) return { ok: false, status: 403, error: 'Forbidden origin' };
    const seq = Number(data?.seq) || 0;
    const mode = String(data?.mode || 'suggest');
    const stage = data?.stage === 'fast' ? 'fast' : 'gpu';
    const reqOrder = (mode !== 'context' && stage !== 'fast') ? ++autocompleteOrderSeq : 0;
    if (reqOrder > 0) latestAutocompleteOrderSeq = reqOrder;
    try {
      const rawAutoRoot = typeof data?.rootDir === 'string' ? data.rootDir.trim() : '';
      const effectiveAutoRoot = (rawAutoRoot && rawAutoRoot !== '__auto__' && rawAutoRoot !== '__all__')
        ? rawAutoRoot
        : await resolvePanelWorkspaceFromRequest(data, req);
      const autoCtx = await getAutocompleteWorkspaceContext(effectiveAutoRoot, {
        allowStaleWhileRevalidate: mode !== 'context',
      });
      if (mode === 'context') {
        return {
          ok: true,
          workspaceName: autoCtx.workspaceName,
          touchedFiles: autoCtx.touchedFiles,
          cascadeAlert: autoCtx.cascadeAlert || null,
          chips: autoCtx.chips,
          queue: autocompleteGpuQueue.getStats(),
          ctxQueue: getAutocompleteCtxRefreshQueue().getStats(),
        };
      }

      const draft = String(data?.draft || '').slice(0, 1200);
      const scopedCtx = prioritizeContextForDraft(draft, autoCtx);
      const curState = loadState();
      const autocompleteLang = normalizeLang(curState?.uiLanguage, 'en');
      const allowFollowUp = data?.allowFollowUp !== false;
      const recentMessages = Array.isArray(data?.recentMessages)
        ? data.recentMessages
            .slice(-4)
            .map((m) => ({
              role: m?.role === 'assistant' ? 'assistant' : 'user',
              content: String(m?.content || '').trim().slice(0, 220),
            }))
            .filter((m) => m.content.length > 0)
        : [];
      const fastRes = computeFastRamAutocomplete(draft, { ...scopedCtx, lang: autocompleteLang });

      const verifyFastCandidate = async (candidateText) => {
        if (!candidateText) return '';
        const gpuModRef = panelRuntime.coreLocalGpu || (await getLocalGpuMod());
        if (typeof gpuModRef?.verifyGhostContinuationGrounding === 'function') {
          const vRes = gpuModRef.verifyGhostContinuationGrounding(draft, candidateText, {
            repoFiles: autoCtx.repoFiles || [],
            touchedFiles: autoCtx.touchedFiles || [],
            symbols: autoCtx.symbols || [],
            symbolsByFile: autoCtx.symbolsByFile || {},
            allowedSlashCommands: ALLOWED_SLASH_COMMANDS,
          });
          if (vRes && vRes.valid === false) return '';
        }
        return candidateText;
      };

      if (stage === 'fast' || curState.gpuEnabled === false || isGpuModelDisabled(curState.gpuChatModel)) {
        const verifiedFast = await verifyFastCandidate(fastRes.continuation);
        return {
          ok: true,
          seq,
          continuation: verifiedFast,
          source: verifiedFast ? 'ram' : 'none',
          latencyMs: 1,
          chips: autoCtx.chips,
        };
      }

      if (reqOrder > 0 && reqOrder !== latestAutocompleteOrderSeq) {
        return { ok: false, aborted: true, seq, continuation: '' };
      }

      if (activeAutocompleteAbort) {
        try { activeAutocompleteAbort.abort(); } catch {}
      }
      autocompleteGpuQueue.supersedePending(
        () => true,
        'AUTOCOMPLETE_SUPERSEDED',
        pickLang(autocompleteLang, 'Подсказка заменена более новым вводом', 'Suggestion superseded by newer input')
      );

      const ac = new AbortController();
      activeAutocompleteAbort = ac;
      const onClientAbort = () => {
        if (!ac.signal.aborted) {
          try { ac.abort(); } catch {}
        }
      };
      if (req?.aborted || (req?.destroyed && !req?.complete) || req?.socket?.destroyed) {
        onClientAbort();
      }
      if (req && typeof req.on === 'function') {
        req.on('aborted', onClientAbort);
      }
      if (req?.socket && typeof req.socket.on === 'function') {
        req.socket.on('close', onClientAbort);
      }
      const cleanupClientAbort = () => {
        if (req && typeof req.off === 'function') {
          try { req.off('aborted', onClientAbort); } catch {}
        }
        if (req?.socket && typeof req.socket.off === 'function') {
          try { req.socket.off('close', onClientAbort); } catch {}
        }
      };
      if (ac.signal.aborted) {
        cleanupClientAbort();
        if (activeAutocompleteAbort === ac) activeAutocompleteAbort = null;
        return { ok: false, aborted: true, seq, continuation: '' };
      }

      const gpuRes = await autocompleteGpuQueue.enqueue(
        async ({ signal }) => {
          const onQueueAbort = () => {
            try { ac.abort(); } catch {}
          };
          if (signal) {
            if (signal.aborted) onQueueAbort();
            else signal.addEventListener('abort', onQueueAbort, { once: true });
          }
          try {
            if (ac.signal.aborted) {
              return { ok: false, aborted: true };
            }
            let ragRes = null;
            if (draft.trim().length >= 5) {
              ragRes = await postRamDaemonJson(
                '/ram/composer-rag',
                { wsPath: autoCtx.wsRoot || '', query: draft.slice(-600) },
                800,
                { signal: ac.signal, stopOnResponse: true }
              ).catch(() => null);
              if (ac.signal.aborted) {
                return { ok: false, aborted: true };
              }
            }

            const ragMatchedFiles = Array.isArray(ragRes?.matchedFiles)
              ? ragRes.matchedFiles.filter(Boolean)
              : [];
            const ragMatchedSymbols = Array.isArray(ragRes?.matchedSymbols)
              ? ragRes.matchedSymbols.filter(Boolean)
              : [];
            const ragSnippets = Array.isArray(ragRes?.ragSnippets)
              ? ragRes.ragSnippets.slice(0, 3)
              : [];

            const draftLower = draft.toLowerCase();
            const hasExplicitTargetTail =
              scopedCtx.matchedDirs.length > 0 ||
              Boolean(scopedCtx.cascadeAlert?.file) ||
              /(?:^|\s)(?:файл[аеуыов]*|модул[ьяюеией]*)\s*$/i.test(draft);
            const draftMatchingTouched = scopedCtx.touchedFiles.filter((f) => {
              const baseNoExt = basename(f).replace(/\.[^.]+$/, '').toLowerCase();
              const stems = baseNoExt.split(/[-_.]/).filter((s) => s.length >= 3);
              return (baseNoExt.length >= 3 && draftLower.includes(baseNoExt)) || stems.some((s) => draftLower.includes(s));
            });

            let mergedFiles = [...ragMatchedFiles];
            if (hasExplicitTargetTail) {
              mergedFiles = [...new Set([...ragMatchedFiles, ...scopedCtx.touchedFiles])].slice(0, 6);
            } else if (mergedFiles.length === 0 && draftMatchingTouched.length > 0) {
              mergedFiles = draftMatchingTouched.slice(0, 4);
            } else {
              mergedFiles = mergedFiles.slice(0, 6);
            }

            let symbolHints = ragMatchedSymbols.slice(0, 8);
            if (!ragRes && symbolHints.length === 0) {
              symbolHints = scopedCtx.symbols
                .filter((sym) => sym.length >= 4 && draftLower.includes(sym.toLowerCase().slice(0, Math.min(sym.length, 6))))
                .slice(0, 6);
            }

            const groundingRepoFiles = Array.isArray(ragRes?.repoFiles) && ragRes.repoFiles.length > 0
              ? ragRes.repoFiles
              : (autoCtx.repoFiles || []);
            const groundingRepoSymbols = Array.isArray(ragRes?.repoSymbols) && ragRes.repoSymbols.length > 0
              ? ragRes.repoSymbols
              : (autoCtx.symbols || []);
            const groundingSymbolsByFile =
              ragRes?.symbolsByFile && typeof ragRes.symbolsByFile === 'object' && Object.keys(ragRes.symbolsByFile).length > 0
                ? ragRes.symbolsByFile
                : (autoCtx.symbolsByFile || {});
            const groundingRepoTechTerms = Array.isArray(ragRes?.repoTechTerms) ? ragRes.repoTechTerms : [];

            const mod = await getLocalGpuMod();
            if (mod && typeof mod.generatePromptContinuation === 'function') {
              return await mod.generatePromptContinuation({
                draft,
                recentGoals: scopedCtx.recentGoals,
                recentMessages,
                touchedFiles: mergedFiles,
                symbolHints,
                ragSnippets,
                repoFiles: groundingRepoFiles,
                allRepoSymbols: groundingRepoSymbols,
                symbolsByFile: groundingSymbolsByFile,
                repoTechTerms: groundingRepoTechTerms,
                allowedSlashCommands: ALLOWED_SLASH_COMMANDS,
                allowFollowUpSentence: allowFollowUp,
                maxOutputTokens: 56,
                lang: autocompleteLang,
                signal: ac.signal,
              });
            }
            return null;
          } finally {
            if (signal) {
              try { signal.removeEventListener('abort', onQueueAbort); } catch {}
            }
            if (activeAutocompleteAbort === ac) {
              activeAutocompleteAbort = null;
            }
          }
        },
        { label: `autocomplete#${seq}`, groupKey: 'autocomplete-gpu', maxAgeMs: 8000, timeoutMs: 6800 }
      ).finally(cleanupClientAbort);

      if (ac.signal.aborted || gpuRes?.aborted || (reqOrder > 0 && reqOrder !== latestAutocompleteOrderSeq)) {
        return { ok: false, aborted: true, seq, continuation: '' };
      }

      if (gpuRes && gpuRes.ok && gpuRes.continuation) {
        return {
          ok: true,
          seq,
          continuation: gpuRes.continuation,
          source: 'gpu',
          model: gpuRes.model || '',
          latencyMs: gpuRes.latencyMs || 0,
          fromRamCache: Boolean(gpuRes.fromRamCache),
          chips: autoCtx.chips,
          queue: autocompleteGpuQueue.getStats(),
        };
      }

      const gpuExplicitlySilenced = Boolean(
        gpuRes?.abstainedCompletedSentence ||
        gpuRes?.rejectedHallucination
      );
      const verifiedFallback = gpuExplicitlySilenced
        ? ''
        : await verifyFastCandidate(fastRes.continuation);
      return {
        ok: true,
        seq,
        continuation: verifiedFallback,
        source: verifiedFallback ? 'ram' : 'none',
        gpuFallbackReason: gpuRes?.rejectedHallucination || (gpuRes?.abstainedCompletedSentence ? 'completed_sentence' : (gpuRes?.error || '')),
        latencyMs: gpuRes?.latencyMs || 1,
        chips: autoCtx.chips,
        queue: autocompleteGpuQueue.getStats(),
      };
    } catch (err) {
      if (
        err?.code === 'AUTOCOMPLETE_SUPERSEDED' ||
        err?.code === 'QUEUE_OVERFLOW' ||
        err?.code === 'QUEUE_TASK_EXPIRED' ||
        err?.code === 'QUEUE_TASK_TIMEOUT' ||
        err?.code === 'QUEUE_DISPOSED'
      ) {
        return { ok: false, aborted: true, seq, continuation: '' };
      }
      logServerErr('api_autocomplete_failed', err);
      return { ok: false, error: err?.message || pickLang(normalizeLang(loadState()?.uiLanguage, 'en'), 'Ошибка автодополнения', 'Autocomplete failed'), continuation: '' };
    }
  }, 'POST');

  app.api('/api/chat-send', async (data, req) => {
    if (!isRouteAuthorized(req)) return { ok: false, status: 403, error: 'Forbidden origin' };
    const lang = normalizeLang(loadState()?.uiLanguage, 'en');
    try {
      const rawMessage = typeof data?.message === 'string' ? data.message.trim() : '';
      if (!rawMessage) {
        return { ok: false, code: 'EMPTY_MESSAGE', error: pickLang(lang, 'Пустой текст запроса', 'Prompt message is empty'), queue: chatMessageQueue.getStats() };
      }
      if (rawMessage.length > 32000) {
        return { ok: false, code: 'MESSAGE_TOO_LONG', error: pickLang(lang, 'Слишком длинный текст запроса', 'Prompt message is too long'), queue: chatMessageQueue.getStats() };
      }

      const tChat0 = Date.now();
      const rawCid = typeof data?.conversationId === 'string' ? data.conversationId.trim() : '';
      const groupKey = SAFE_SIDE_ID_RE.test(rawCid) ? rawCid : 'default';
      const result = await chatMessageQueue.enqueue(
        async ({ signal } = {}) =>
          await dispatchChatMessageFromSidecar({
            message: rawMessage,
            conversationId: data?.conversationId,
            projectId: data?.projectId,
            workspaceUris: Array.isArray(data?.workspaceUris) ? data.workspaceUris : [],
            rootDir: typeof data?.rootDir === 'string' ? data.rootDir : '',
            title: typeof data?.title === 'string' ? data.title : '',
            allowNewConversation: data?.allowNewConversation !== false,
            lang,
            signal,
          }),
        { label: 'chat-send', groupKey, maxAgeMs: 45000, timeoutMs: 20000 }
      );
      logServerInfo(
        'chat_send',
        result?.ok ? `Dispatched chat message (${result?.mode || 'ok'})` : `Chat dispatch returned ${result?.code || 'failed'}`,
        { ok: Boolean(result?.ok), mode: result?.mode || '', code: result?.code || '', chars: rawMessage.length },
        Date.now() - tChat0
      );
      return {
        ...result,
        queue: chatMessageQueue.getStats(),
      };
    } catch (err) {
      logServerErr('api_chat_send_failed', err);
      return {
        ok: false,
        code: err?.code || 'CHAT_QUEUE_ERROR',
        dropped: Boolean(err?.dropped),
        error: err?.message || pickLang(lang, 'Ошибка отправки в чат', 'Failed to send chat message'),
        queue: chatMessageQueue.getStats(),
      };
    }
  }, 'POST');

  const activeLocalChatControllers = new Map();

  app.api('/api/local-chat/abort', async (data, req) => {
    if (!isRouteAuthorized(req)) return { ok: false, status: 403, error: 'Forbidden origin' };
    const reqId = typeof data?.requestId === 'string' ? data.requestId.trim().slice(0, 128) : '';
    if (reqId) {
      const ac = activeLocalChatControllers.get(reqId);
      if (ac) {
        try { ac.abort('client_requested_abort'); } catch {}
        activeLocalChatControllers.delete(reqId);
        return { ok: true, abortedCount: 1, requestId: reqId };
      }
      return { ok: true, abortedCount: 0, requestId: reqId };
    }
    let abortedCount = 0;
    for (const [id, ac] of activeLocalChatControllers.entries()) {
      try { ac.abort('client_requested_abort'); } catch {}
      activeLocalChatControllers.delete(id);
      abortedCount += 1;
    }
    return { ok: true, abortedCount };
  }, 'POST');

  app.api('/api/local-chat', async (data, req) => {
    const activeReq = resolveReq(req);
    if (!isRouteAuthorized(activeReq)) return { ok: false, status: 403, error: 'Forbidden origin' };
    const curLocalState = loadState();
    const lang = normalizeLang(curLocalState?.uiLanguage, 'en');
    const reqAbort = new AbortController();
    const requestId = (typeof data?.requestId === 'string' && data.requestId.trim())
      ? data.requestId.trim().slice(0, 128)
      : ('lc-' + Date.now() + '-' + Math.random().toString(36).slice(2, 8));
    const prevCtrl = activeLocalChatControllers.get(requestId);
    if (prevCtrl) {
      try { prevCtrl.abort('superseded_request_id'); } catch {}
    }
    activeLocalChatControllers.set(requestId, reqAbort);

    const triggerClientAbort = () => {
      if (!reqAbort.signal.aborted) reqAbort.abort('client_disconnected');
    };
    if (activeReq?.aborted || (activeReq?.destroyed && !activeReq?.complete) || activeReq?.socket?.destroyed) {
      triggerClientAbort();
    }
    const onReqAborted = () => triggerClientAbort();
    const onSocketClose = () => triggerClientAbort();
    if (activeReq && typeof activeReq.on === 'function') activeReq.on('aborted', onReqAborted);
    if (activeReq?.socket && typeof activeReq.socket.on === 'function') activeReq.socket.on('close', onSocketClose);

    const maxLifetimeTimer = setTimeout(() => {
      if (!reqAbort.signal.aborted) reqAbort.abort('local_chat_max_lifetime');
      if (activeLocalChatControllers.get(requestId) === reqAbort) {
        activeLocalChatControllers.delete(requestId);
      }
    }, 180_000);
    maxLifetimeTimer.unref?.();

    const abortedResponse = (viaDaemon) => ({
      ok: false,
      aborted: true,
      answer: '',
      error: pickLang(lang, 'Запрос отменён', 'Request aborted'),
      ...(viaDaemon !== undefined ? { viaDaemon } : {}),
    });

    try {
      if (reqAbort.signal.aborted) return abortedResponse();
      const rawMessage = typeof data?.message === 'string' ? data.message.trim() : '';
      if (!rawMessage) {
        return { ok: false, code: 'EMPTY_MESSAGE', answer: '', error: pickLang(lang, 'Пустой текст запроса', 'Prompt message is empty') };
      }
      if (rawMessage.length > 12000) {
        return { ok: false, code: 'MESSAGE_TOO_LONG', answer: '', error: pickLang(lang, 'Слишком длинный текст запроса (макс. 12000 символов)', 'Prompt message is too long (max 12,000 chars)') };
      }
      if (isGpuModelDisabled(curLocalState?.gpuChatModel)) {
        return {
          ok: false,
          disabled: true,
          skippedGpuDisabled: true,
          answer: '',
          error: pickLang(lang, 'Чат-модель GPU отключена в настройках моделей', 'GPU chat model is disabled in model settings'),
          viaDaemon: false,
        };
      }

      const cleanMessages = Array.isArray(data?.messages)
        ? data.messages
            .filter((m) => m && (m.role === 'user' || m.role === 'assistant') && typeof m.content === 'string' && m.content.trim())
            .slice(-10)
            .map((m) => ({
              role: m.role,
              content: m.content.trim().slice(0, 4000),
            }))
        : [];

      const wsRoot = await resolvePanelWorkspaceFromRequest(data, req);
      if (reqAbort.signal.aborted) return abortedResponse();
      const focusFile = typeof data?.focusFile === 'string' ? data.focusFile.trim().slice(0, 512) : '';
      const daemonRes = (process.env.TUNNEL_TEST_ISOLATE_INSTALLED === '1' || curLocalState.gpuEnabled === false)
        ? null
        : await postRamDaemonJson(
            '/gpu/chat',
            {
              wsPath: wsRoot,
              query: rawMessage,
              focusFile,
              messages: cleanMessages,
              maxOutputTokens: data?.maxOutputTokens,
              lang,
            },
            60000,
            { signal: reqAbort.signal, stopOnResponse: true }
          );
      if (reqAbort.signal.aborted || daemonRes?.aborted) {
        return abortedResponse(true);
      }
      if (daemonRes?.timedOut) {
        return {
          ok: false,
          timedOut: true,
          answer: '',
          error: pickLang(lang, 'Превышено время ожидания локального GPU', 'Local GPU request timed out'),
          viaDaemon: true,
        };
      }
      if (daemonRes && typeof daemonRes.ok === 'boolean') {
        logServerInfo('local_chat', daemonRes.ok ? 'Local RAG chat completed (daemon)' : 'Local RAG chat failed (daemon)', { ok: daemonRes.ok, viaDaemon: true, model: daemonRes.model || '', chars: rawMessage.length }, Number(daemonRes.latencyMs || 0));
        return { ...daemonRes, viaDaemon: true };
      }

      const gpuMod = await getLocalGpuMod();
      if (!gpuMod || typeof gpuMod.runLocalProjectChat !== 'function') {
        return { ok: false, answer: '', error: pickLang(lang, 'Модуль локального GPU-движка недоступен', 'Local GPU engine module unavailable') };
      }
      const gpuCfg = typeof gpuMod.loadGpuConfig === 'function' ? gpuMod.loadGpuConfig(curLocalState) : null;
      if (gpuCfg && !gpuCfg.gpuEnabled) {
        return {
          ok: false,
          skippedGpuDisabled: true,
          answer: '',
          error: pickLang(lang, 'Локальный GPU-движок выключен в настройках', 'Local GPU engine is disabled in settings'),
          viaDaemon: false,
        };
      }
      if (reqAbort.signal.aborted) return abortedResponse(false);

      const { RamMemoryEngine } = await import('../../../core/ram-memory-engine.mjs');
      const ram = new RamMemoryEngine({ startWatcher: false });
      try {
        const warmRes = await ram.warmWorkspaceAsync(wsRoot, { startWatcher: false });
        if (reqAbort.signal.aborted) return abortedResponse(false);
        const ws = warmRes?.ok ? ram.ensureWarm(wsRoot, { startWatcher: false }) : null;
        if (!ws || !ws.files) {
          return { ok: false, answer: '', error: pickLang(lang, 'Рабочая папка проекта не найдена', 'Project workspace folder not found'), viaDaemon: false };
        }
        const queryWithFocus = focusFile && !rawMessage.toLowerCase().includes(focusFile.toLowerCase())
          ? `${rawMessage} ${focusFile}`
          : rawMessage;
        let effectiveQuery = queryWithFocus;
        if (cleanMessages.length > 0) {
          const carryTerms = [];
          const seenTerms = new Set();
          const lowerRaw = queryWithFocus.toLowerCase();
          for (const turn of cleanMessages.slice(-4)) {
            const text = String(turn?.content || '');
            const fileHits = text.match(/[A-Za-z0-9_./-]+\.(?:mjs|cjs|js|ts|tsx|jsx|json|md|html|css|py|go|rs)\b/g) || [];
            const codeHits = text.match(/\b(?:[a-z]+[A-Z][A-Za-z0-9_]*|[a-z]{2,}_[a-z0-9_]{2,})\b/g) || [];
            for (const term of [...fileHits, ...codeHits]) {
              const t = term.trim();
              const tl = t.toLowerCase();
              if (t.length >= 3 && !seenTerms.has(tl) && !lowerRaw.includes(tl)) {
                seenTerms.add(tl);
                carryTerms.push(t);
                if (carryTerms.length >= 6) break;
              }
            }
            if (carryTerms.length >= 6) break;
          }
          if (carryTerms.length > 0) {
            effectiveQuery = `${queryWithFocus} ${carryTerms.join(' ')}`;
          }
        }

        const hasBoundedIndexer = typeof gpuMod.indexWorkspaceVectors === 'function';
        const chatActive = typeof gpuMod.isLocalChatActive === 'function' && gpuMod.isLocalChatActive();
        if (!reqAbort.signal.aborted && !chatActive && isGpuEmbedEnabled(gpuCfg) && hasBoundedIndexer) {
          await gpuMod.indexWorkspaceVectors(ws.absRoot, ws.files, { maxNewFiles: 20 }).catch(() => null);
        }
        if (reqAbort.signal.aborted) return abortedResponse(false);

        const semRes = await ram.searchSemantic(ws.absRoot, effectiveQuery, {
          maxResults: 6,
          contextLines: 3,
          reindexMissing: !hasBoundedIndexer,
        });
        if (reqAbort.signal.aborted) return abortedResponse(false);

        const hits = Array.isArray(semRes?.results) ? semRes.results : [];
        const packRes = typeof ram.buildGroundedChatPack === 'function'
          ? ram.buildGroundedChatPack(ws.absRoot, queryWithFocus, {
              messages: cleanMessages,
              maxChars: 8400,
              warmSemanticHits: hits,
              focusFile,
            })
          : ram.getContextPack(ws.absRoot, queryWithFocus, {
              maxChars: 6800,
              warmSemanticHits: hits,
              toon: true,
            });
        const ragSources = [];
        const seenSrc = new Set();
        const combinedSources = [
          ...(Array.isArray(packRes?.sources) ? packRes.sources : []),
          ...hits,
        ];
        for (const h of combinedSources) {
          const rel = String(h?.file || '').trim();
          if (!rel) continue;
          const startLine = Number(h?.startLine || h?.line || 1);
          const endLine = Number(h?.endLine || startLine);
          const sKey = `${rel}:${startLine}-${endLine}`;
          if (seenSrc.has(sKey)) continue;
          seenSrc.add(sKey);
          ragSources.push({
            file: rel,
            startLine,
            endLine,
            score: Number(h?.rerankScore ?? h?.hybridScore ?? h?.similarity ?? h?.score ?? 0),
          });
          if (ragSources.length >= 6) break;
        }
        let repoFiles = Array.isArray(packRes?.repoFiles) ? packRes.repoFiles : [];
        let repoSymbols = Array.isArray(packRes?.repoSymbols) ? packRes.repoSymbols : [];
        if (repoFiles.length === 0 && ws.files instanceof Map) {
          repoFiles = Array.from(ws.files.keys()).slice(0, 500);
        }
        if (repoSymbols.length === 0 && ws.files instanceof Map) {
          const symSet = new Set();
          for (const entry of ws.files.values()) {
            for (const s of entry?.exportedSymbols || []) {
              if (typeof s === 'string' && s.length >= 3) symSet.add(s);
            }
            for (const sw of entry?.symbols || []) {
              if (typeof sw?.name === 'string' && sw.name.length >= 3) symSet.add(sw.name);
            }
            if (symSet.size >= 2500) break;
          }
          repoSymbols = Array.from(symSet).slice(0, 2500);
        }
        if (reqAbort.signal.aborted) return abortedResponse(false);
        const chatRes = await gpuMod.runLocalProjectChat({
          query: rawMessage,
          messages: cleanMessages,
          ragContext: packRes?.formatted || semRes?.formatted || '',
          ragSources,
          verifiedManifest: packRes?.verifiedManifest || '',
          repoFiles,
          repoSymbols,
          symbolsByFile: packRes?.symbolsByFile && typeof packRes.symbolsByFile === 'object' ? packRes.symbolsByFile : {},
          fetchExtraSlicesFn: typeof ram.findSymbolSlicesFast === 'function'
            ? (syms) => ram.findSymbolSlicesFast(ws.absRoot, syms, { maxSlices: 3, maxLinesPerSlice: 38 })
            : null,
          workspaceName: basename(ws.absRoot),
          maxOutputTokens: data?.maxOutputTokens,
          signal: reqAbort.signal,
          lang,
        });
        logServerInfo('local_chat', chatRes?.ok ? 'Local RAG chat completed' : 'Local RAG chat failed', { ok: Boolean(chatRes?.ok), viaDaemon: false, model: chatRes?.model || '', chars: rawMessage.length }, Number(chatRes?.latencyMs || 0));
        return { ...chatRes, viaDaemon: false };
      } finally {
        ram.evict('all');
      }
    } catch (err) {
      if (reqAbort.signal.aborted) return abortedResponse();
      logServerErr('api_local_chat_failed', err);
      return {
        ok: false,
        code: err?.code || 'LOCAL_CHAT_ERROR',
        answer: '',
        error: err?.message || pickLang(lang, 'Ошибка локального RAG-чата', 'Local RAG chat failed'),
      };
    } finally {
      clearTimeout(maxLifetimeTimer);
      if (activeLocalChatControllers.get(requestId) === reqAbort) {
        activeLocalChatControllers.delete(requestId);
      }
      if (activeReq && typeof activeReq.off === 'function') {
        activeReq.off('aborted', onReqAborted);
      } else if (activeReq && typeof activeReq.removeListener === 'function') {
        activeReq.removeListener('aborted', onReqAborted);
      }
      if (activeReq?.socket && typeof activeReq.socket.off === 'function') {
        activeReq.socket.off('close', onSocketClose);
      } else if (activeReq?.socket && typeof activeReq.socket.removeListener === 'function') {
        activeReq.socket.removeListener('close', onSocketClose);
      }
    }
  }, 'POST');

  app.api('/api/composer/at-suggest', async (data, req) => {
    if (!isRouteAuthorized(req)) return { ok: false, status: 403, error: 'Forbidden origin' };
    const curState = loadState();
    const lang = normalizeLang(curState?.uiLanguage, 'en');
    try {
      const wsRoot = await resolvePanelWorkspaceFromRequest(data, req);
      const [repoMap, wiretapFaults, knowledgeSnap] = await Promise.all([
        safeGetCachedRepoMap(wsRoot, false).catch(() => null),
        safeGetWiretapFaults(wsRoot, curState),
        safeGetKnowledgeSnapshot(wsRoot, curState),
      ]);
      const filesIndex = Array.isArray(repoMap?.filesIndex) ? repoMap.filesIndex : [];
      const files = [];
      const symbols = [];
      for (const f of filesIndex.slice(0, 100)) {
        const rel = String(f?.file || f?.relPath || '').trim();
        if (rel) files.push(rel);
        const seenFileSyms = new Set();
        const symsWithRanges = Array.isArray(f?.symbolsWithRanges) ? f.symbolsWithRanges : [];
        for (const sw of symsWithRanges.slice(0, 12)) {
          const sName = String(sw?.name || '').trim();
          if (sName && !seenFileSyms.has(sName)) {
            seenFileSyms.add(sName);
            symbols.push({ name: sName, file: rel, line: Number(sw?.startLine || sw?.line || 0) });
          }
        }
        const exported = Array.isArray(f?.exportedSymbols) ? f.exportedSymbols : [];
        for (const expName of exported.slice(0, 12)) {
          const sName = String(expName || '').trim();
          if (sName && !seenFileSyms.has(sName)) {
            seenFileSyms.add(sName);
            symbols.push({ name: sName, file: rel, line: 0 });
          }
        }
        const legacySyms = Array.isArray(f?.symbols) ? f.symbols : [];
        for (const s of legacySyms.slice(0, 12)) {
          const sName = typeof s === 'string' ? s : String(s?.name || '').trim();
          if (sName && !seenFileSyms.has(sName)) {
            seenFileSyms.add(sName);
            symbols.push({ name: sName, file: rel, line: Number(s?.line || 0) });
          }
        }
      }
      if (files.length === 0 && wsRoot && existsSync(wsRoot)) {
        try {
          for (const d of readdirSync(wsRoot, { withFileTypes: true }).slice(0, 30)) {
            if (d.isFile() && /\.(?:mjs|js|ts|tsx|py|html|css|json|md)$/i.test(d.name)) {
              files.push(d.name);
            }
          }
        } catch {}
      }
      return buildComposerAtSuggestions({
        query: typeof data?.query === 'string' ? data.query : '',
        files,
        symbols,
        wiretapFaults,
        federatedPeers: knowledgeSnap?.peers || [],
        limit: clampFiniteInt(data?.limit, 1, 50, 10),
        lang,
      });
    } catch (err) {
      logServerErr('api_composer_at_suggest_failed', err);
      return { ok: false, items: [], error: err?.message || pickLang(lang, 'Ошибка загрузки @-подсказок', 'Failed to load @-suggestions') };
    }
  }, 'POST');

  app.api('/api/composer/vision', async (data, req) => {
    if (!isRouteAuthorized(req)) return { ok: false, status: 403, error: 'Forbidden origin' };
    const curState = loadState();
    const lang = normalizeLang(curState?.uiLanguage, 'en');
    try {
      if (isGpuModelDisabled(curState?.gpuChatModel)) {
        return {
          ok: false,
          disabled: true,
          error: pickLang(lang, 'Чат-модель GPU отключена в настройках моделей', 'GPU chat model is disabled in model settings'),
        };
      }
      const gpuMod = await getLocalGpuMod();
      if (!gpuMod || typeof gpuMod.analyzeUiScreenshotLocally !== 'function') {
        return { ok: false, error: pickLang(lang, 'Модуль мультимодального анализа недоступен', 'Multimodal vision module unavailable') };
      }
      const tVis0 = Date.now();
      const visRes = await gpuMod.analyzeUiScreenshotLocally({
        imageBase64: typeof data?.imageBase64 === 'string' ? data.imageBase64 : '',
        userHint: typeof data?.userHint === 'string' ? data.userHint : '',
        timeoutMs: clampFiniteInt(data?.timeoutMs, 1000, 60000, 18000),
        lang,
      });
      logServerInfo('composer_vision', visRes?.ok ? 'Screenshot audited locally' : 'Screenshot audit failed', { ok: Boolean(visRes?.ok), model: visRes?.model || '' }, Date.now() - tVis0);
      return visRes;
    } catch (err) {
      logServerErr('api_composer_vision_failed', err);
      return { ok: false, error: err?.message || pickLang(lang, 'Ошибка анализа скриншота', 'Screenshot analysis failed') };
    }
  }, 'POST');

  app.api('/api/composer/voice-structure', async (data, req) => {
    if (!isRouteAuthorized(req)) return { ok: false, status: 403, error: 'Forbidden origin' };
    const curState = loadState();
    const lang = normalizeLang(curState?.uiLanguage, 'en');
    try {
      const wsRoot = await resolvePanelWorkspaceFromRequest(data, req);
      const gpuMod = await getLocalGpuMod();
      if (!gpuMod || typeof gpuMod.structureVoiceTranscriptLocally !== 'function') {
        return { ok: false, error: pickLang(lang, 'Модуль обработки голоса недоступен', 'Voice structuring module unavailable') };
      }
      const repoMap = await safeGetCachedRepoMap(wsRoot, false).catch(() => null);
      const workspaceFiles = Array.isArray(repoMap?.filesIndex)
        ? repoMap.filesIndex.slice(0, 20).map((f) => f?.file || f?.relPath).filter(Boolean)
        : [];
      const tVoice0 = Date.now();
      const voiceRes = await gpuMod.structureVoiceTranscriptLocally({
        rawTranscript: typeof data?.rawTranscript === 'string' ? data.rawTranscript : '',
        workspaceFiles,
        lang,
      });
      logServerInfo('composer_voice', voiceRes?.ok ? 'Voice dictation structured' : 'Voice structuring failed', { ok: Boolean(voiceRes?.ok), viaGpu: Boolean(voiceRes?.viaGpu), model: voiceRes?.model || '' }, Date.now() - tVoice0);
      return voiceRes;
    } catch (err) {
      logServerErr('api_composer_voice_structure_failed', err);
      return { ok: false, error: err?.message || pickLang(lang, 'Ошибка структурирования текста', 'Text structuring failed') };
    }
  }, 'POST');

  app.api('/api/chat-queue', async (_data, req) => {
    if (!isRouteAuthorized(req)) return { ok: false, status: 403, error: 'Forbidden origin' };
    return {
      ok: true,
      chatQueue: chatMessageQueue.getStats(),
      autocompleteQueue: autocompleteGpuQueue.getStats(),
    };
  }, 'GET');

  const updateHandlers = options?.updateHandlers && typeof options.updateHandlers === 'object'
    ? options.updateHandlers
    : null;

  let lastPluginUpdateCheck = null;

  const getUpdateRuntimeCtx = () => ({
    pid: process.pid,
    serverStartedAt: panelServerStartedAt,
    runningVersion: panelLoadedVersion,
  });

  app.api('/api/plugin/update-check', async (data, req) => {
    if (hasRequestContext(req) && !isRouteAuthorized(req)) return { ok: false, status: 403, error: 'Forbidden origin' };
    const pluginRoot = resolveUpdaterRoot();
    const force = data?.force === true || data?.force === '1' || data?.force === 'true';
    const lang = normalizeLang(loadState()?.uiLanguage, 'en');
    const runtimeCtx = getUpdateRuntimeCtx();
    try {
      const checkFn = typeof updateHandlers?.checkForPluginUpdate === 'function'
        ? updateHandlers.checkForPluginUpdate
        : checkForPluginUpdate;
      const statusFn = typeof updateHandlers?.getPluginUpdateStatus === 'function'
        ? updateHandlers.getPluginUpdateStatus
        : getPluginUpdateStatus;
      const checkRes = await checkFn({ pluginRoot, force, lang });
      if (checkRes && checkRes.ok) {
        lastPluginUpdateCheck = checkRes;
      }
      const status = statusFn(pluginRoot, runtimeCtx);
      return { ...checkRes, status };
    } catch (err) {
      logServerErr('plugin_update_check_failed', err);
      return {
        ok: false,
        updateAvailable: false,
        error: err?.message || 'Update check failed',
        status: getPluginUpdateStatus(pluginRoot, runtimeCtx),
      };
    }
  }, 'GET');

  app.api('/api/plugin/update-status', async (_data, req) => {
    if (hasRequestContext(req) && !isRouteAuthorized(req)) return { ok: false, status: 403, error: 'Forbidden origin' };
    const lang = normalizeLang(loadState()?.uiLanguage, 'en');
    try {
      const pluginRoot = resolveUpdaterRoot();
      const statusFn = typeof updateHandlers?.getPluginUpdateStatus === 'function'
        ? updateHandlers.getPluginUpdateStatus
        : getPluginUpdateStatus;
      return { ok: true, status: statusFn(pluginRoot, getUpdateRuntimeCtx()) };
    } catch (err) {
      logServerErr('plugin_update_status_failed', err);
      return { ok: false, error: err?.message || pickLang(lang, 'Ошибка чтения статуса обновления', 'Failed to read update status') };
    }
  }, 'GET');

  app.api('/api/plugin/update-apply', async (data, req) => {
    if (!isRouteAuthorized(req)) return { ok: false, status: 403, error: 'Forbidden origin' };
    const curState = loadState();
    const lang = normalizeLang(curState?.uiLanguage, 'en');
    const pluginRoot = resolveUpdaterRoot();
    const downloadUrl = typeof data?.downloadUrl === 'string' ? data.downloadUrl.trim() : '';
    const targetVersion = typeof data?.targetVersion === 'string' ? data.targetVersion.trim() : '';
    const forceApply = data?.forceApply === true || data?.force === true;
    const pinnedRepo = readPluginMeta(pluginRoot).repo;
    if (downloadUrl && !isAllowedPluginDownloadUrl(downloadUrl, pinnedRepo)) {
      return {
        ok: false,
        status: 400,
        started: false,
        error: pickLang(lang, 'Отклонён недоверенный URL обновления (не соответствует репозиторию плагина)', 'Blocked untrusted update URL (does not match plugin repository)'),
      };
    }
    let cachedCheck = lastPluginUpdateCheck && (!downloadUrl || lastPluginUpdateCheck.downloadUrl === downloadUrl)
      ? lastPluginUpdateCheck
      : null;
    if (!cachedCheck || (!cachedCheck.expectedSha256 && !cachedCheck.checksumUrl)) {
      const persistedCheckPath = join(pluginRoot, '.cache', 'plugin-update-check.json');
      const diskCheck = safeReadJsonSync(persistedCheckPath, null, { selfHeal: false });
      if (
        diskCheck &&
        typeof diskCheck === 'object' &&
        diskCheck.ok === true &&
        (!pinnedRepo || diskCheck.repo === pinnedRepo) &&
        (!downloadUrl || diskCheck.downloadUrl === downloadUrl)
      ) {
        cachedCheck = diskCheck;
        lastPluginUpdateCheck = diskCheck;
      }
    }
    if (!cachedCheck || (!cachedCheck.expectedSha256 && !cachedCheck.checksumUrl)) {
      try {
        const checkFn = typeof updateHandlers?.checkForPluginUpdate === 'function'
          ? updateHandlers.checkForPluginUpdate
          : checkForPluginUpdate;
        const freshCheck = await checkFn({ pluginRoot, force: false, lang });
        if (
          freshCheck &&
          typeof freshCheck === 'object' &&
          freshCheck.ok === true &&
          !freshCheck.skipped &&
          (!downloadUrl || freshCheck.downloadUrl === downloadUrl)
        ) {
          cachedCheck = freshCheck;
          lastPluginUpdateCheck = freshCheck;
        }
      } catch {}
    }
    try {
      const applyFn = typeof updateHandlers?.applyPluginUpdate === 'function'
        ? updateHandlers.applyPluginUpdate
        : applyPluginUpdate;
      const status = await applyFn({
        pluginRoot,
        downloadUrl,
        targetVersion,
        expectedSha256: cachedCheck?.expectedSha256 || '',
        checksumUrl: cachedCheck?.checksumUrl || '',
        forceApply,
        lang,
        awaitCompletion: false,
        appliedByPid: process.pid,
      });
      return {
        ok: status?.ok !== false && status?.phase !== 'error',
        started: Boolean(status?.active),
        status,
        error: status?.error || '',
      };
    } catch (err) {
      logServerErr('plugin_update_apply_failed', err);
      return {
        ok: false,
        started: false,
        error: err?.message || pickLang(lang, 'Ошибка запуска обновления', 'Failed to start plugin update'),
        status: getPluginUpdateStatus(pluginRoot, getUpdateRuntimeCtx()),
      };
    }
  }, 'POST');

  app.api('/api/plugin/update-dismiss', async (_data, req) => {
    if (!isRouteAuthorized(req)) return { ok: false, status: 403, error: 'Forbidden origin' };
    const lang = normalizeLang(loadState()?.uiLanguage, 'en');
    try {
      const pluginRoot = resolveUpdaterRoot();
      const dismissFn = typeof updateHandlers?.clearPluginUpdateStatus === 'function'
        ? updateHandlers.clearPluginUpdateStatus
        : clearPluginUpdateStatus;
      return { ok: true, status: dismissFn(pluginRoot) };
    } catch (err) {
      logServerErr('plugin_update_dismiss_failed', err);
      return { ok: false, error: err?.message || pickLang(lang, 'Ошибка сброса статуса обновления', 'Failed to dismiss plugin update status') };
    }
  }, 'POST');

  app.api('/api/plugin/changelog', async (data, req) => {
    if (hasRequestContext(req) && !isRouteAuthorized(req)) return { ok: false, status: 403, error: 'Forbidden origin' };
    const stateLang = normalizeLang(loadState()?.uiLanguage, 'en');
    const lang = typeof data?.lang === 'string' && data.lang.trim() ? normalizeLang(data.lang, stateLang) : stateLang;
    try {
      const pluginRoot = resolveUpdaterRoot();
      return loadPluginChangelog({
        pluginRoot,
        currentVersion: panelLoadedVersion,
        remoteRelease: lastPluginUpdateCheck,
        lang,
      });
    } catch (err) {
      logServerErr('plugin_changelog_failed', err);
      return {
        ok: false,
        lang,
        versions: [],
        error: err?.message || pickLang(lang, 'Ошибка загрузки истории изменений', 'Failed to load changelog'),
      };
    }
  }, 'GET');

  app.api('/api/debug/status', async (data, req) => {
    if (hasRequestContext(req) && !isRouteAuthorized(req)) return { ok: false, status: 403, error: 'Forbidden origin' };
    const state = loadState();
    const lang = normalizeLang(state?.uiLanguage, 'en');
    try {
      const pluginRoot = resolveUpdaterRoot();
      const rawLimit = Number(data?.limit);
      const limit = Number.isFinite(rawLimit) ? Math.max(1, Math.min(300, Math.round(rawLimit))) : 60;
      const rawLevel = typeof data?.level === 'string' ? data.level.trim().toLowerCase() : 'all';
      const level = ['all', 'error', 'warn', 'info', 'debug'].includes(rawLevel) ? rawLevel : 'all';
      const status = getDebugLogStatus({ pluginRoot, state });
      const logData = readDebugLogEntries({ pluginRoot, limit, level });
      return {
        ...status,
        entries: logData.entries,
        filteredEntries: logData.filteredEntries,
      };
    } catch (err) {
      logServerErr('debug_status_failed', err);
      return { ok: false, entries: [], filteredEntries: [], error: err?.message || pickLang(lang, 'Ошибка чтения дебаг-лога', 'Failed to read debug log status') };
    }
  }, 'GET');

  app.api('/api/debug/mode', async (data, req) => {
    if (!isRouteAuthorized(req)) return { ok: false, status: 403, error: 'Forbidden origin' };
    const pluginRoot = resolveUpdaterRoot();
    const curState = loadState();
    const lang = normalizeLang(curState?.uiLanguage, 'en');
    try {
      const mode = typeof data?.mode === 'string' ? data.mode.trim().toLowerCase() : '';
      if (!VALID_DEBUG_LOG_MODES.has(mode)) {
        return {
          ok: false,
          status: 400,
          error: pickLang(lang, 'Недопустимый режим дебаг-лога', 'Invalid debug log mode'),
        };
      }
      const nextState = saveState({ debugLogMode: mode });
      invalidateReadCaches?.();
      appendDebugLog({
        level: 'info',
        source: 'panel-server',
        event: 'debug_mode_changed',
        message: `Debug log mode set to ${mode}`,
      }, { state: nextState, pluginRoot });
      return {
        ok: true,
        mode,
        state: nextState,
        status: getDebugLogStatus({ pluginRoot, state: nextState }),
      };
    } catch (err) {
      logServerErr('debug_mode_failed', err);
      return { ok: false, error: err?.message || pickLang(lang, 'Ошибка переключения режима дебаг-лога', 'Failed to switch debug log mode') };
    }
  }, 'POST');

  app.api('/api/debug/client-log', async (data, req) => {
    if (!isRouteAuthorized(req)) return { ok: false, status: 403, error: 'Forbidden origin' };
    const state = loadState();
    const lang = normalizeLang(state?.uiLanguage, 'en');
    try {
      const pluginRoot = resolveUpdaterRoot();
      const rawLvl = typeof data?.level === 'string' ? data.level.trim().toLowerCase() : 'error';
      const level = ['debug', 'info', 'warn', 'error'].includes(rawLvl) ? rawLvl : 'error';
      const event = typeof data?.event === 'string' ? data.event.trim().slice(0, 80) : 'client_error';
      const message = typeof data?.message === 'string' ? data.message.trim().slice(0, 600) : '';
      if (!message) {
        return { ok: false, logged: false, error: 'Empty log message' };
      }
      const logged = appendDebugLog({
        level,
        source: 'panel-ui',
        event: event || 'client_error',
        message,
        meta: data?.meta,
      }, { state, pluginRoot });
      return { ok: true, logged };
    } catch (err) {
      logServerErr('debug_client_log_failed', err);
      return { ok: false, logged: false, error: err?.message || pickLang(lang, 'Ошибка записи клиентского лога', 'Failed to write client log') };
    }
  }, 'POST');

  app.api('/api/debug/clear', async (_data, req) => {
    if (!isRouteAuthorized(req)) return { ok: false, status: 403, error: 'Forbidden origin' };
    const lang = normalizeLang(loadState()?.uiLanguage, 'en');
    try {
      const pluginRoot = resolveUpdaterRoot();
      clearDebugLog({ pluginRoot });
      return {
        ok: true,
        status: getDebugLogStatus({ pluginRoot, state: loadState() }),
      };
    } catch (err) {
      logServerErr('debug_clear_failed', err);
      return { ok: false, error: err?.message || pickLang(lang, 'Ошибка очистки дебаг-лога', 'Failed to clear debug log') };
    }
  }, 'POST');

  app.api('/api/debug/export', async (data, req) => {
    if (hasRequestContext(req) && !isRouteAuthorized(req)) return { ok: false, status: 403, error: 'Forbidden origin' };
    const state = loadState();
    const lang = normalizeLang(state?.uiLanguage, 'en');
    try {
      const pluginRoot = resolveUpdaterRoot();
      const activeWs = await resolvePanelWorkspaceFromRequest(data, req);
      const [gpuStatus, ramStatus, worktrees] = await Promise.all([
        safeGetGpuStatus(),
        safeGetRamCacheStatus(state),
        safeListShadowWorktrees(activeWs),
      ]);
      let healthReport = null;
      try {
        const { diagnoseRuntimeHealth } = await import('../../../core/health-doctor.mjs');
        healthReport = diagnoseRuntimeHealth({
          workspaceRoot: activeWs,
          state,
          gpuStatus,
          ramStatus,
          worktrees,
        });
      } catch (healthErr) {
        logServerErr('debug_export_health_failed', healthErr);
      }
      const updateStatus = getPluginUpdateStatus(pluginRoot, getUpdateRuntimeCtx());
      const ramWsFilesCount = Array.isArray(ramStatus?.workspaces)
        ? ramStatus.workspaces.reduce((acc, w) => acc + Number(w?.files || w?.filesCount || 0), 0)
        : 0;
      const normalizedRamForBundle = ramStatus
        ? {
            ...ramStatus,
            daemonRunning: Boolean(ramStatus.daemonRunning ?? ramStatus.active ?? ramStatus.running),
            filesCount: Number(ramStatus.filesCount ?? ramStatus.cachedFiles ?? ramWsFilesCount),
            usedMb: Number(ramStatus.usedMb ?? ramStatus.cacheUsedMb ?? 0),
            budgetMb: Number(ramStatus.budgetMb ?? ramStatus.maxBudgetMb ?? ramStatus.ramMaxBudgetMb ?? 0),
          }
        : null;
      const normalizedGpuForBundle = gpuStatus
        ? {
            ...gpuStatus,
            reachable: Boolean(gpuStatus.reachable ?? gpuStatus.ollama?.running),
            chatModel: String(gpuStatus.chatModel || gpuStatus.config?.gpuChatModel || ''),
            embedModel: String(gpuStatus.embedModel || gpuStatus.config?.gpuEmbedModel || ''),
            error: String(gpuStatus.error || gpuStatus.pullStatus?.error || gpuStatus.ollamaInstallStatus?.error || ''),
          }
        : null;
      const bundle = buildDiagnosticBundle({
        pluginRoot,
        state,
        healthReport,
        updateStatus,
        ramStatus: normalizedRamForBundle,
        gpuStatus: normalizedGpuForBundle,
        limit: 400,
      });
      const markdownSummary = formatDiagnosticBundleSummary(bundle, lang);
      const isoDate = new Date().toISOString().slice(0, 10);
      return {
        ok: true,
        filename: `the-tunnel-debug-v${panelLoadedVersion}-${isoDate}.json`,
        bundle,
        markdownSummary,
      };
    } catch (err) {
      logServerErr('debug_export_failed', err);
      return { ok: false, error: err?.message || pickLang(lang, 'Ошибка экспорта диагностического пакета', 'Failed to export diagnostic bundle') };
    }
  }, 'GET');

  registerCleanup(() => {
    try { chatMessageQueue.dispose(); } catch {}
    try { autocompleteGpuQueue.dispose(); } catch {}
    if (activeAutocompleteAbort) {
      try { activeAutocompleteAbort.abort('panel_closing'); } catch {}
      activeAutocompleteAbort = null;
    }
    for (const [id, ac] of activeLocalChatControllers.entries()) {
      try { ac.abort('panel_closing'); } catch {}
      activeLocalChatControllers.delete(id);
    }
  });
}
