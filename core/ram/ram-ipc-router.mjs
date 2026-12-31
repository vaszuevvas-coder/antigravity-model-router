/**
 * @file ram-ipc-router.mjs
 * @description Localhost loopback IPC route dispatcher for the In-RAM Project Memory MCP daemon.
 * Handles all 26 IPC endpoints with lazy dynamic loading for heavy optional subsystems
 * (Local GPU engine, Project Graph builder, LSP bridge) to keep cold startup minimal.
 */

import { existsSync } from 'node:fs';
import path from 'node:path';
import {
  checkFileSecurity as defaultCheckFileSecurity,
  redactSecretsInText as defaultRedactSecretsInText,
} from '../security-guard.mjs';
import { isGpuChatEnabled, isGpuEmbedEnabled, isGpuModelDisabled } from '../gpu/gpu-shared-state.mjs';
import { isEphemeralTestWorkspace as defaultIsEphemeralTestWorkspace } from '../session-handoff.mjs';
import {
  getLocalGpuMod,
  getLspBridgeMod,
  getProjectGraphMod,
  peekLocalGpuMod,
  peekLspBridgeMod,
} from './ram-lazy-deps.mjs';

const HEALTH_SENTINEL_CACHE_TTL_MS = 5000;
const healthSentinelSnapCache = new WeakMap();

/**
 * Merges base Gold Context hint, RepairKV/Victory-Recipe recall hint, and Sentinel alert
 * within strict character budgets for PreInvocation prompt injection.
 *
 * @param {string} [baseHint='']
 * @param {string} [repairKvHint='']
 * @param {string} [sentinelAlert='']
 * @returns {string}
 */
export function finalizePreInvocationHint(baseHint = '', repairKvHint = '', sentinelAlert = '') {
  let hint = String(baseHint || '');
  if (repairKvHint) {
    const maxHintLen = 2100;
    if (!hint) {
      hint = repairKvHint.slice(0, 1800);
    } else if (hint.length + 1 + repairKvHint.length <= maxHintLen) {
      hint = `${hint}\n${repairKvHint}`;
    } else {
      const availBase = Math.max(600, maxHintLen - repairKvHint.length - 1);
      hint = `${hint.slice(0, availBase)}\n${repairKvHint.slice(0, maxHintLen - availBase - 1)}`;
    }
  }
  if (sentinelAlert) {
    const cleanAlert = String(sentinelAlert).trim().slice(0, 450);
    if (cleanAlert) {
      const maxTotal = 2400;
      if (!hint) {
        hint = cleanAlert;
      } else if (hint.length + 1 + cleanAlert.length <= maxTotal) {
        hint = `${hint}\n${cleanAlert}`;
      } else {
        const availBeforeAlert = Math.max(400, maxTotal - cleanAlert.length - 1);
        hint = `${hint.slice(0, availBeforeAlert)}\n${cleanAlert}`;
      }
    }
  }
  return hint;
}

function defaultValidateLspTargetPath(wsRoot, fileArg, toolName = 'lsp_diagnostics', checkFileSecurityFn = defaultCheckFileSecurity) {
  const cleanFile = String(fileArg || '').trim();
  if (!cleanFile) {
    return { allow: false, category: 'invalid_path', reason: 'LSP error: filePath is required.' };
  }
  const sec = checkFileSecurityFn({
    filePath: cleanFile,
    workspaceRoot: wsRoot,
    toolName,
    enforceWorkspaceBoundary: true,
  });
  if (!sec.allow) {
    return {
      allow: false,
      category: sec.category || 'security_blocked',
      reason: sec.reason || `Access to '${cleanFile}' is blocked by security policy.`,
    };
  }
  return { allow: true, category: 'clean', reason: '' };
}

function createFallbackWorkspaceResolver(deps) {
  const normalizeWorkspacePathInput = typeof deps.normalizeWorkspacePathInput === 'function'
    ? deps.normalizeWorkspacePathInput
    : (raw = '') => {
        if (!raw || typeof raw !== 'string') return '';
        const trimmed = raw.trim();
        if (!trimmed || /^[A-Za-z]:(?![\\/])/.test(trimmed)) return '';
        try {
          return path.resolve(trimmed);
        } catch {
          return '';
        }
      };
  const isWinDriveRelative = typeof deps.isWinDriveRelative === 'function'
    ? deps.isWinDriveRelative
    : (p = '') => typeof p === 'string' && /^[A-Za-z]:(?![\\/])/.test(p.trim());
  const isEphemeralOrScratchWorkspace = typeof deps.isEphemeralOrScratchWorkspace === 'function'
    ? deps.isEphemeralOrScratchWorkspace
    : () => false;
  const isEphemeralTestWs = typeof deps.isEphemeralTestWorkspace === 'function'
    ? deps.isEphemeralTestWorkspace
    : defaultIsEphemeralTestWorkspace;

  return function resolveFallbackWorkspace(explicitWs, targetRelFile = '') {
    if (explicitWs && typeof explicitWs === 'string' && explicitWs.trim()) {
      const normalizedExplicit = normalizeWorkspacePathInput(explicitWs);
      if (normalizedExplicit) return normalizedExplicit;
    }

    let primary = process.cwd();
    const rawRegistered = typeof deps.getRegisteredWorkspaces === 'function'
      ? deps.getRegisteredWorkspaces()
      : null;
    const registeredList = rawRegistered instanceof Map
      ? Array.from(rawRegistered.values())
      : (Array.isArray(rawRegistered) ? rawRegistered : []);

    if (isEphemeralOrScratchWorkspace(primary) && registeredList.length > 0) {
      let latestAnyWs = '';
      for (const absPath of registeredList) {
        if (isEphemeralOrScratchWorkspace(absPath) || isEphemeralTestWs(absPath)) continue;
        latestAnyWs = absPath;
      }
      if (latestAnyWs) primary = latestAnyWs;
    }

    if (
      targetRelFile &&
      typeof targetRelFile === 'string' &&
      targetRelFile.trim() &&
      !path.isAbsolute(targetRelFile) &&
      !isWinDriveRelative(targetRelFile)
    ) {
      const cleanRel = targetRelFile.trim();
      const primaryTarget = path.resolve(primary, cleanRel);
      const primaryRel = path.relative(primary, primaryTarget);
      const existsInPrimary = !primaryRel.startsWith('..') && !path.isAbsolute(primaryRel) && existsSync(primaryTarget);
      if (!existsInPrimary && registeredList.length > 0) {
        for (const candWs of registeredList.slice().reverse()) {
          if (isEphemeralOrScratchWorkspace(candWs)) continue;
          const candTarget = path.resolve(candWs, cleanRel);
          const candRel = path.relative(candWs, candTarget);
          if (!candRel.startsWith('..') && !path.isAbsolute(candRel) && existsSync(candTarget)) {
            return candWs;
          }
        }
      }
    }

    return primary;
  };
}

/**
 * Dispatches all 26 localhost loopback IPC routes using injected daemon dependencies and
 * lazy-loaded heavy modules (Local GPU, Project Graph builder, LSP bridge).
 *
 * @param {string} method
 * @param {string} url
 * @param {Record<string, any>} [body={}]
 * @param {Record<string, any>} [opts={}]
 * @param {Record<string, any>} [deps={}]
 * @returns {Promise<{ status: number, body: Record<string, any> }>}
 */
export async function dispatchIpcRouteWithDeps(method, url, body = {}, opts = {}, deps = {}) {
  const safeBody = body && typeof body === 'object' ? body : {};
  const safeOpts = opts && typeof opts === 'object' ? opts : {};
  const safeDeps = deps && typeof deps === 'object' ? deps : {};

  const targetEngine = safeOpts.engine || safeDeps.engine;
  const targetKnowledgeHub = safeOpts.knowledgeHub || safeDeps.knowledgeHub;

  const refreshBudgetFromState = typeof safeDeps.refreshBudgetFromState === 'function'
    ? safeDeps.refreshBudgetFromState
    : (typeof safeDeps.loadRamSettings === 'function' ? safeDeps.loadRamSettings : () => ({ enabled: true }));
  const st = safeOpts.settings || refreshBudgetFromState();

  const sentinel = safeOpts.sentinel !== undefined
    ? safeOpts.sentinel
    : (
        safeDeps.loadedSentinel ||
        (typeof safeDeps.getLoadedSentinel === 'function' ? safeDeps.getLoadedSentinel() : null) ||
        (typeof safeDeps.ensureSentinelLoaded === 'function' ? await safeDeps.ensureSentinelLoaded() : null)
      );

  const resolveDefaultWorkspace = typeof safeDeps.resolveDefaultWorkspace === 'function'
    ? safeDeps.resolveDefaultWorkspace
    : createFallbackWorkspaceResolver(safeDeps);

  const registerDaemonWorkspace = typeof safeDeps.registerDaemonWorkspace === 'function'
    ? safeDeps.registerDaemonWorkspace
    : () => {};
  const scheduleBackgroundGpuWarm = typeof safeDeps.scheduleBackgroundGpuWarm === 'function'
    ? safeDeps.scheduleBackgroundGpuWarm
    : () => {};
  const scheduleDebouncedFileReindex = typeof safeDeps.scheduleDebouncedFileReindex === 'function'
    ? safeDeps.scheduleDebouncedFileReindex
    : () => {};
  const scheduleWarm = typeof safeDeps.scheduleWarm === 'function'
    ? safeDeps.scheduleWarm
    : () => {};

  const fallbackCheckMemo = typeof safeDeps.fallbackCheckMemo === 'function'
    ? safeDeps.fallbackCheckMemo
    : () => ({ hit: false, retryBypass: false });
  const fallbackRecordMemo = typeof safeDeps.fallbackRecordMemo === 'function'
    ? safeDeps.fallbackRecordMemo
    : () => {};
  const fallbackInvalidateObservationFile = typeof safeDeps.fallbackInvalidateObservationFile === 'function'
    ? safeDeps.fallbackInvalidateObservationFile
    : () => {};
  const fallbackArchiveCompactionFacts = typeof safeDeps.fallbackArchiveCompactionFacts === 'function'
    ? safeDeps.fallbackArchiveCompactionFacts
    : () => {};
  const fallbackRecallCompactionFacts = typeof safeDeps.fallbackRecallCompactionFacts === 'function'
    ? safeDeps.fallbackRecallCompactionFacts
    : () => ({ recalled: [], formattedHint: '' });

  const isEphemeralOrScratchWorkspace = typeof safeDeps.isEphemeralOrScratchWorkspace === 'function'
    ? safeDeps.isEphemeralOrScratchWorkspace
    : () => false;
  const isEphemeralTestWs = typeof safeDeps.isEphemeralTestWorkspace === 'function'
    ? safeDeps.isEphemeralTestWorkspace
    : defaultIsEphemeralTestWorkspace;

  const getCpuStatusSnapshotFn = typeof safeDeps.getCpuStatusSnapshot === 'function'
    ? safeDeps.getCpuStatusSnapshot
    : () => null;
  const enrichMultiTurnChatQueryFn = typeof safeDeps.enrichMultiTurnChatQuery === 'function'
    ? safeDeps.enrichMultiTurnChatQuery
    : (q) => String(q || '');
  const checkFileSecurityFn = typeof safeDeps.checkFileSecurity === 'function'
    ? safeDeps.checkFileSecurity
    : defaultCheckFileSecurity;
  const redactSecretsInTextFn = typeof safeDeps.redactSecretsInText === 'function'
    ? safeDeps.redactSecretsInText
    : defaultRedactSecretsInText;

  const incActiveChatIpcCount = typeof safeDeps.incActiveChatIpcCount === 'function'
    ? safeDeps.incActiveChatIpcCount
    : () => {};
  const decActiveChatIpcCount = typeof safeDeps.decActiveChatIpcCount === 'function'
    ? safeDeps.decActiveChatIpcCount
    : () => {};

  const validateLspTargetPathFn = typeof safeDeps.validateLspTargetPath === 'function'
    ? safeDeps.validateLspTargetPath
    : (wsRoot, fileArg, toolName = 'lsp_diagnostics') =>
        defaultValidateLspTargetPath(wsRoot, fileArg, toolName, checkFileSecurityFn);

  const loadLocalGpu = async () => safeOpts.localGpu || peekLocalGpuMod() || await getLocalGpuMod();
  const loadProjectGraph = async () => safeOpts.projectGraph || await getProjectGraphMod();
  const loadLspBridge = async () => safeOpts.lspBridge || (peekLspBridgeMod() || await getLspBridgeMod()).lspBridge;

  // 1. GET /health
  if (method === 'GET' && url === '/health') {
    let sentinelSnap = null;
    if (sentinel && typeof sentinel.getStatusSnapshot === 'function') {
      const defaultWs = resolveDefaultWorkspace('');
      const cacheKey = `${defaultWs}|${sentinel.currentState || ''}|${sentinel.lastPreemptTs || 0}|${sentinel.lastActivityTs || 0}`;
      const now = Date.now();
      const cached = healthSentinelSnapCache.get(sentinel);
      if (cached && cached.key === cacheKey && (now - cached.ts) < HEALTH_SENTINEL_CACHE_TTL_MS) {
        sentinelSnap = cached.snap;
      } else {
        try {
          sentinelSnap = await sentinel.getStatusSnapshot(defaultWs, targetEngine);
          healthSentinelSnapCache.set(sentinel, { key: cacheKey, ts: Date.now(), snap: sentinelSnap });
        } catch {
          sentinelSnap = null;
        }
      }
    }
    return {
      status: 200,
      body: {
        ok: true,
        pid: process.pid,
        stats: targetEngine.getStats({ skipFsProbe: true }),
        cpu: getCpuStatusSnapshotFn(),
        sentinel: sentinelSnap,
      },
    };
  }

  // 2. GET|POST /sentinel/status
  if ((method === 'GET' || method === 'POST') && (url === '/sentinel/status' || url.startsWith('/sentinel/status?'))) {
    let queryWs = '';
    if (url.includes('?')) {
      try {
        queryWs = new URL(url, 'http://127.0.0.1').searchParams.get('wsPath') || '';
      } catch {}
    }
    const wsPath = resolveDefaultWorkspace(safeBody?.wsPath || queryWs);
    if (!sentinel || typeof sentinel.getStatusSnapshot !== 'function') {
      return { status: 200, body: { ok: false, error: 'Sentinel unavailable' } };
    }
    try {
      const snap = await sentinel.getStatusSnapshot(wsPath, targetEngine);
      return { status: 200, body: snap };
    } catch (err) {
      return { status: 200, body: { ok: false, error: err?.message || 'Sentinel status failed' } };
    }
  }

  // 3. POST /sentinel/action
  if (method === 'POST' && url === '/sentinel/action') {
    const wsPath = resolveDefaultWorkspace(safeBody?.wsPath);
    if (!sentinel || typeof sentinel.runAction !== 'function') {
      return { status: 200, body: { ok: false, error: 'Sentinel unavailable' } };
    }
    try {
      const res = await sentinel.runAction({ ...safeBody, wsPath, ramEngine: targetEngine });
      return { status: 200, body: res };
    } catch (err) {
      return { status: 200, body: { ok: false, error: err?.message || 'Sentinel action failed' } };
    }
  }

  // 4. POST /hook/session-start
  if (method === 'POST' && url === '/hook/session-start') {
    const wsPath = typeof safeBody.wsPath === 'string' ? safeBody.wsPath.trim() : '';
    const maxChars = Number(safeBody.maxChars || 12000);
    if (!st.enabled || !wsPath) return { status: 200, body: { ok: false } };

    registerDaemonWorkspace(wsPath);
    const ws = targetEngine.getOrCreateWorkspace(wsPath);
    if (ws && ws.files.size > 0 && !ws.partialLazyLoad) {
      scheduleBackgroundGpuWarm(wsPath, 250);
      const tMap0 = performance.now();
      const map = targetEngine.getFastRepoMap(wsPath, maxChars);
      targetEngine.recordCompletedOp?.('session_repomap', {
        target: path.basename(wsPath),
        latencyMs: performance.now() - tMap0,
      });
      return { status: 200, body: { ok: true, warm: true, repoMapMarkdown: map?.markdown || '', files: ws.files.size } };
    }
    if (st.autoWarm) scheduleWarm(wsPath, targetEngine);
    return { status: 200, body: { ok: true, warm: false, warming: true } };
  }

  // 5. POST /warm
  if (method === 'POST' && url === '/warm') {
    const wsPath = resolveDefaultWorkspace(safeBody?.wsPath);
    if (!st.enabled || !wsPath) {
      return { status: 200, body: { ok: false, error: !st.enabled ? 'RAM cache disabled' : 'Invalid workspace' } };
    }
    registerDaemonWorkspace(wsPath);
    refreshBudgetFromState();
    const warmRes = await targetEngine.warmWorkspaceAsync(wsPath);
    if (!warmRes?.ok) {
      return { status: 200, body: { ok: false, error: 'Failed to warm workspace', filesLoaded: 0, filesCached: 0 } };
    }
    scheduleBackgroundGpuWarm(wsPath, 400);
    return {
      status: 200,
      body: {
        ok: true,
        workspace: warmRes.workspace || wsPath,
        filesLoaded: Number(warmRes.filesLoaded || 0),
        filesCached: Number(warmRes.filesLoaded || 0),
        symbolsCount: Number(warmRes.symbolsCount || 0),
        usedMb: Number(warmRes.usedMb || 0),
      },
    };
  }

  // 6. POST /hook/memo-check
  if (method === 'POST' && url === '/hook/memo-check') {
    if (!st.enabled || st.ramSotaEngines === false) {
      return { status: 200, body: { ok: true, hit: false, retryBypass: false, disabled: true } };
    }
    const res = typeof targetEngine?.checkObservationMemo === 'function'
      ? await targetEngine.checkObservationMemo(safeBody)
      : fallbackCheckMemo(safeBody);
    return { status: 200, body: { ok: true, ...(res || { hit: false, retryBypass: false }) } };
  }

  // 7. POST /hook/memo-record
  if (method === 'POST' && url === '/hook/memo-record') {
    if (!st.enabled || st.ramSotaEngines === false) {
      return { status: 200, body: { ok: true, skipped: true } };
    }
    if (typeof targetEngine?.recordObservationMemo === 'function') {
      await targetEngine.recordObservationMemo(safeBody);
    } else {
      fallbackRecordMemo(safeBody);
    }
    return { status: 200, body: { ok: true } };
  }

  // 8. POST /hook/compaction-archive
  if (method === 'POST' && url === '/hook/compaction-archive') {
    if (!st.enabled || st.ramSotaEngines === false) {
      return { status: 200, body: { ok: true, archived: false, skipped: true } };
    }
    const archiveArgs = {
      convoId: safeBody.convoId,
      wsPath: typeof safeBody.wsPath === 'string' ? safeBody.wsPath.trim() : '',
      rawText: safeBody.rawText,
      steps: safeBody.steps,
    };
    if (typeof targetEngine?.archiveCompactionFacts === 'function') {
      await targetEngine.archiveCompactionFacts(archiveArgs);
    } else {
      const archivedMap = fallbackArchiveCompactionFacts(archiveArgs);
      if (st.sqliteKnowledgeEnabled !== false && archiveArgs.wsPath) {
        try {
          const repairMap = safeDeps.fallbackRepairMap
            ?? (typeof safeDeps.getFallbackRepairMap === 'function' ? safeDeps.getFallbackRepairMap() : undefined)
            ?? (archivedMap instanceof Map ? archivedMap : undefined);
          targetKnowledgeHub?.saveRepairKvBuckets?.(archiveArgs.wsPath, repairMap);
        } catch {}
      }
    }
    return { status: 200, body: { ok: true, archived: true } };
  }

  // 9. POST /graph/overview
  if (method === 'POST' && url === '/graph/overview') {
    const wsPath = resolveDefaultWorkspace(typeof safeBody.wsPath === 'string' ? safeBody.wsPath : '');
    if (!st.enabled || !wsPath) return { status: 200, body: { ok: false } };
    const isEphemeral = isEphemeralOrScratchWorkspace(wsPath) || isEphemeralTestWs(wsPath);
    if (!isEphemeral) registerDaemonWorkspace(wsPath, { makeActive: false });
    const res = targetEngine.queryKnowledgeGraph(wsPath, {
      mode: 'report',
      maxClusters: Number(safeBody.maxClusters) || 8,
      maxGodNodes: Number(safeBody.maxGodNodes) || 6,
      startWatcher: !isEphemeral,
    });
    return { status: 200, body: res };
  }

  // 10. POST /graph/project-map
  if (method === 'POST' && url === '/graph/project-map') {
    const wsPath = resolveDefaultWorkspace(typeof safeBody.wsPath === 'string' ? safeBody.wsPath : '');
    if (!st.enabled || !wsPath) return { status: 200, body: { ok: false } };
    const isEphemeral = isEphemeralOrScratchWorkspace(wsPath) || isEphemeralTestWs(wsPath);
    if (!isEphemeral) registerDaemonWorkspace(wsPath, { makeActive: false });
    const buildProjectGraphPayloadFn = typeof safeOpts.buildProjectGraphPayload === 'function'
      ? safeOpts.buildProjectGraphPayload
      : (await loadProjectGraph()).buildProjectGraphPayload;
    const payload = buildProjectGraphPayloadFn(targetEngine, wsPath, {
      focus: safeBody.focus,
      depth: safeBody.depth,
      maxNodes: safeBody.maxNodes,
      includeTests: safeBody.includeTests,
      includeDocs: safeBody.includeDocs,
      ...(safeBody.includeWorktrees !== undefined ? { includeWorktrees: Boolean(safeBody.includeWorktrees) } : {}),
      startWatcher: !isEphemeral,
      source: 'ram_daemon',
    });
    return { status: 200, body: payload };
  }

  // 11. POST /graph/path
  if (method === 'POST' && url === '/graph/path') {
    const wsPath = resolveDefaultWorkspace(typeof safeBody.wsPath === 'string' ? safeBody.wsPath : '');
    if (!st.enabled || !wsPath) return { status: 200, body: { ok: false, found: false } };
    const isEphemeral = isEphemeralOrScratchWorkspace(wsPath) || isEphemeralTestWs(wsPath);
    if (!isEphemeral) registerDaemonWorkspace(wsPath, { makeActive: false });
    const maxDepth = Math.max(1, Math.min(8, Math.floor(Number(safeBody.maxDepth) || 6)));
    const direction = safeBody.direction === 'directed' ? 'directed' : 'both';
    const res = targetEngine.findGraphPath(wsPath, safeBody.from || '', safeBody.to || '', {
      maxDepth,
      direction,
      startWatcher: !isEphemeral,
    });
    return { status: 200, body: res };
  }

  // 12. POST /graph/symbols
  if (method === 'POST' && url === '/graph/symbols') {
    const wsPath = resolveDefaultWorkspace(typeof safeBody.wsPath === 'string' ? safeBody.wsPath : '');
    if (!st.enabled || !wsPath || !safeBody.file) {
      return { status: 200, body: { ok: false, isSymbolsView: true, nodes: [], edges: [] } };
    }
    const isEphemeral = isEphemeralOrScratchWorkspace(wsPath) || isEphemeralTestWs(wsPath);
    if (!isEphemeral) registerDaemonWorkspace(wsPath, { makeActive: false });
    const buildFileSymbolGraphPayloadFn = typeof safeOpts.buildFileSymbolGraphPayload === 'function'
      ? safeOpts.buildFileSymbolGraphPayload
      : (await loadProjectGraph()).buildFileSymbolGraphPayload;
    const payload = buildFileSymbolGraphPayloadFn(targetEngine, wsPath, safeBody.file, {
      startWatcher: !isEphemeral,
      maxExternal: safeBody.maxExternal,
      source: 'ram_daemon',
    });
    return { status: 200, body: payload };
  }

  // 13. POST /graph/semantic-search
  if (method === 'POST' && url === '/graph/semantic-search') {
    const wsPath = resolveDefaultWorkspace(typeof safeBody.wsPath === 'string' ? safeBody.wsPath : '');
    const query = String(safeBody.query || '').trim();
    if (!st.enabled || !wsPath || query.length < 2) {
      return { status: 200, body: { ok: false, query, scoresByFile: {}, matches: [] } };
    }
    const isEphemeral = isEphemeralOrScratchWorkspace(wsPath) || isEphemeralTestWs(wsPath);
    if (!isEphemeral) registerDaemonWorkspace(wsPath, { makeActive: false });
    const maxResults = Math.max(4, Math.min(30, Math.floor(Number(safeBody.maxResults) || 14)));
    const semRes = await targetEngine.searchSemantic(wsPath, query, {
      maxResults,
      contextLines: 0,
      reindexMissing: false,
    });
    const aggregateSemanticGraphHitsFn = typeof safeOpts.aggregateSemanticGraphHits === 'function'
      ? safeOpts.aggregateSemanticGraphHits
      : (await loadProjectGraph()).aggregateSemanticGraphHits;
    return { status: 200, body: aggregateSemanticGraphHitsFn(semRes, query, 'ram_daemon') };
  }

  // 14. POST /hook/pre-invocation
  if (method === 'POST' && url === '/hook/pre-invocation') {
    const preLeaseMs = 3000;
    let gpuMod = safeOpts.localGpu || peekLocalGpuMod();
    try {
      if (!gpuMod) gpuMod = await getLocalGpuMod();
      if (sentinel && typeof sentinel.preempt === 'function') {
        sentinel.preempt('pre_invocation', { leaseMs: preLeaseMs });
      } else {
        gpuMod.preemptBackgroundGpuWork('pre_invocation', { leaseMs: preLeaseMs });
      }
      gpuMod.acquireForegroundGpuLease(preLeaseMs, 'pre_invocation');
    } catch {}
    const wsPath = typeof safeBody.wsPath === 'string' ? safeBody.wsPath.trim() : '';
    const query = typeof safeBody.query === 'string' ? safeBody.query : '';
    const convoId = typeof safeBody.convoId === 'string' && safeBody.convoId.trim() ? safeBody.convoId.trim() : 'default';
    const epoch = Number.isFinite(Number(safeBody.epoch)) ? Number(safeBody.epoch) : 0;
    if (!st.enabled || !wsPath || !query) return { status: 200, body: { ok: false } };

    let repairKvHint = '';
    if (st.ramSotaEngines !== false) {
      try {
        const recallRes = typeof targetEngine?.recallCompactionFacts === 'function'
          ? await targetEngine.recallCompactionFacts({ convoId, wsPath, query, topK: 3, epoch })
          : fallbackRecallCompactionFacts({ convoId, wsPath, query, topK: 3 });
        if (recallRes?.formattedHint) {
          repairKvHint = String(recallRes.formattedHint).trim();
        }
      } catch {}
    }
    if (st.sqliteKnowledgeEnabled !== false) {
      try {
        const activeHub = targetKnowledgeHub;
        const vr = activeHub?.matchVictoryRecipes?.(wsPath, query, { topK: 2 });
        if (vr?.formattedHint) {
          repairKvHint = repairKvHint
            ? `${repairKvHint}\n${vr.formattedHint}`
            : vr.formattedHint;
        }
      } catch {}
    }

    registerDaemonWorkspace(wsPath);
    const ws = targetEngine.getOrCreateWorkspace(wsPath);

    let specHit = null;
    let sentinelAlert = '';
    let cardMatches = [];
    if (sentinel) {
      try {
        specHit = sentinel.consumeSpeculativeContext?.(wsPath, query) || null;
      } catch {}
      try {
        sentinelAlert = sentinel.formatSentinelAlertForPrompt?.(wsPath) || '';
      } catch {}
      try {
        cardMatches = sentinel.searchSymbolCardsLexical?.(wsPath, query, { topK: 4 }) || [];
      } catch {}
    }

    const mergeSymbolCards = (baseFiles = []) => {
      const merged = Array.isArray(baseFiles) ? [...baseFiles] : [];
      if (!Array.isArray(cardMatches) || cardMatches.length === 0) return merged;
      const absBase = ws?.absRoot || path.resolve(wsPath);
      const seen = new Set(
        merged.map((sf) => String(sf?.file || sf || '').replace(/\\/g, '/').trim()).filter(Boolean)
      );
      for (const cm of cardMatches) {
        const score = Number(cm?.score ?? 0);
        let rel = String(cm?.file || cm?.relPath || cm?.filePath || '').trim();
        if (rel && path.isAbsolute(rel)) {
          const r = path.relative(absBase, rel);
          if (r && !r.startsWith('..') && !path.isAbsolute(r)) rel = r;
        }
        rel = rel.replace(/\\/g, '/').replace(/^\.\//, '');
        if (!rel || !(score > 0) || seen.has(rel)) continue;
        seen.add(rel);
        merged.push({
          file: rel,
          score: Number(Math.min(0.78, Math.max(0, score)).toFixed(4)),
          source: cm?.source || 'symbol_card',
          startLine: Number(cm?.startLine || cm?.line || 1) || 1,
          endLine: Number(cm?.endLine || (cm?.startLine ? Number(cm.startLine) + 35 : 45)) || 45,
        });
      }
      return merged;
    };

    if (specHit?.hit && specHit.goldContextHint) {
      const specSemanticFiles = mergeSymbolCards(Array.isArray(specHit.semanticFiles) ? specHit.semanticFiles : []);
      const specSemanticSkills = Array.isArray(specHit.semanticSkills) ? specHit.semanticSkills : [];
      const fastHint = finalizePreInvocationHint(specHit.goldContextHint, repairKvHint, sentinelAlert);
      let specTriage = specHit.semanticTriage || null;
      if (!specTriage && safeBody.includeSemantic !== false && query.trim().length >= 10) {
        let triTimer = null;
        try {
          const activeGpu = gpuMod || (await loadLocalGpu());
          const preGpuCfg = typeof activeGpu?.loadGpuConfig === 'function' ? activeGpu.loadGpuConfig() : null;
          if (!preGpuCfg || isGpuEmbedEnabled(preGpuCfg)) {
            const triBundle = await Promise.race([
              activeGpu.peekWarmSemanticBundle(ws?.absRoot || wsPath, query, {
                includeCode: false,
                includeSkills: false,
                includeTriage: true,
                timeoutMs: 120,
              }).finally(() => {
                if (triTimer) clearTimeout(triTimer);
              }),
              new Promise((resolveRace) => {
                triTimer = setTimeout(() => resolveRace({ semanticTriage: null }), 135);
              }),
            ]);
            if (triBundle?.semanticTriage?.ok) specTriage = triBundle.semanticTriage;
          }
        } catch {}
      }
      return {
        status: 200,
        body: {
          ok: true,
          speculativeHit: true,
          goldContextHint: fastHint,
          repairKvHint,
          semanticFiles: specSemanticFiles,
          semanticSkills: specSemanticSkills,
          skillIndexWarm: Boolean(specHit.skillIndexWarm),
          semanticTriage: specTriage,
          usedSemantic: Boolean(specHit.usedSemantic ?? true),
        },
      };
    }

    if (!ws || ws.files.size === 0 || ws.partialLazyLoad) {
      if (st.autoWarm) scheduleWarm(wsPath, targetEngine);
      let skillTimer = null;
      let skillRes = { semanticSkills: [], skillIndexWarm: false, semanticTriage: null };
      if (safeBody.includeSemantic !== false) {
        const activeGpu = gpuMod || (await loadLocalGpu().catch(() => null));
        const preGpuCfg = typeof activeGpu?.loadGpuConfig === 'function' ? activeGpu.loadGpuConfig() : null;
        if (activeGpu?.peekWarmSemanticSkills && (!preGpuCfg || isGpuEmbedEnabled(preGpuCfg))) {
          skillRes = await Promise.race([
            activeGpu.peekWarmSemanticSkills(query, { topK: 3, timeoutMs: 180, wsAbsRoot: wsPath, includeTriage: true }).finally(() => {
              if (skillTimer) clearTimeout(skillTimer);
            }),
            new Promise((resolveRace) => {
              skillTimer = setTimeout(() => resolveRace({ semanticSkills: [], skillIndexWarm: false, semanticTriage: null }), 195);
            }),
          ]);
        }
      }
      return {
        status: 200,
        body: {
          ok: false,
          warming: true,
          speculativeHit: false,
          repairKvHint,
          semanticSkills: skillRes.semanticSkills || [],
          skillIndexWarm: Boolean(skillRes.skillIndexWarm),
          semanticTriage: skillRes?.semanticTriage?.ok ? skillRes.semanticTriage : null,
        },
      };
    }

    let raceTimer = null;
    let bundle = { semanticFiles: [], semanticSkills: [], skillIndexWarm: false, semanticTriage: null };
    if (safeBody.includeSemantic !== false) {
      const activeGpu = gpuMod || (await loadLocalGpu().catch(() => null));
      const preGpuCfg = typeof activeGpu?.loadGpuConfig === 'function' ? activeGpu.loadGpuConfig() : null;
      if (activeGpu?.peekWarmSemanticBundle && (!preGpuCfg || isGpuEmbedEnabled(preGpuCfg))) {
        bundle = await Promise.race([
          activeGpu.peekWarmSemanticBundle(ws.absRoot, query, { topK: 6, minSim: 0.38, skillTopK: 3, timeoutMs: 220, recordTelemetry: true, includeTriage: true }).finally(() => {
            if (raceTimer) clearTimeout(raceTimer);
          }),
          new Promise((resolveRace) => {
            raceTimer = setTimeout(() => resolveRace({ semanticFiles: [], semanticSkills: [], skillIndexWarm: false, semanticTriage: null }), 235);
          }),
        ]);
      }
    }
    const semanticFiles = mergeSymbolCards(Array.isArray(bundle?.semanticFiles) ? bundle.semanticFiles : []);
    const semanticSkills = Array.isArray(bundle?.semanticSkills) ? bundle.semanticSkills : [];
    const skillIndexWarm = Boolean(bundle?.skillIndexWarm);
    const semanticTriage = bundle?.semanticTriage?.ok ? bundle.semanticTriage : null;

    const hybridRes = targetEngine.buildHybridGoldContext(wsPath, query, semanticFiles, { maxResults: 4, contextLines: 3 });
    if (!hybridRes.ok || hybridRes.results.length === 0) {
      const fallbackGold = finalizePreInvocationHint('', repairKvHint, sentinelAlert);
      return {
        status: 200,
        body: { ok: true, speculativeHit: false, goldContextHint: fallbackGold, repairKvHint, semanticFiles, semanticSkills, skillIndexWarm, semanticTriage, usedSemantic: false },
      };
    }
    targetEngine.recordCompletedOp?.('gold_context', {
      target: hybridRes.results[0]?.file || path.basename(wsPath),
      latencyMs: hybridRes.rerankElapsedMs || 0.7,
    });
    const hasTrueGpuSemantic = semanticFiles.some((sf) => sf && sf.source !== 'symbol_card');
    const rerankTag = hybridRes.usedRerank ? ' + CPU-Rerank' : '';
    const label = hybridRes.usedSemantic && hasTrueGpuSemantic
      ? `⚡ [RAM + GPU${rerankTag} Hybrid Gold Context (${ws.files.size} files | BM25F + Qwen3 RRF)]`
      : (hybridRes.usedSemantic
          ? `⚡ [RAM + Symbol Cards${rerankTag} Gold Context (${ws.files.size} files)]`
          : `⚡ [RAM Gold Context (${ws.files.size} files in RAM)]`);
    const egoHint = targetEngine.getEgoGraphHintForResults(wsPath, hybridRes.results, query);
    const repoGraphLine = egoHint?.edgesFound > 0 && egoHint.formattedHint ? `\n${egoHint.formattedHint}` : '';
    const baseHint = `${label}\n${hybridRes.formatted.slice(0, 1500)}${repoGraphLine}`;
    const hint = finalizePreInvocationHint(baseHint, repairKvHint, sentinelAlert);
    return {
      status: 200,
      body: { ok: true, speculativeHit: false, goldContextHint: hint, repairKvHint, semanticFiles, semanticSkills, skillIndexWarm, semanticTriage, usedSemantic: hybridRes.usedSemantic },
    };
  }

  // 15. POST /hook/post-edit
  if (method === 'POST' && url === '/hook/post-edit') {
    const wsPath = typeof safeBody.wsPath === 'string' ? safeBody.wsPath.trim() : '';
    const filePath = typeof safeBody.filePath === 'string' ? safeBody.filePath.trim() : '';
    if (!st.enabled || !wsPath || !filePath) return { status: 200, body: { ok: false } };

    if (st.ramSotaEngines !== false) {
      try {
        if (typeof targetEngine?.invalidateObservationFile === 'function') {
          targetEngine.invalidateObservationFile(wsPath, filePath);
        } else {
          fallbackInvalidateObservationFile(wsPath, filePath);
        }
      } catch {}
    }

    registerDaemonWorkspace(wsPath);
    const ws = targetEngine.getOrCreateWorkspace(wsPath);
    if (ws && ws.files.size > 0 && !ws.partialLazyLoad) {
      const entry = targetEngine.upsertFile(wsPath, filePath, { rebuildDeps: true });
      if (entry) {
        scheduleDebouncedFileReindex(ws.absRoot, entry, targetEngine);
      }
      try {
        sentinel?.notifyFileChanged?.(ws.absRoot, entry?.relPath || filePath, targetEngine);
      } catch {}
      if (st.ramSotaEngines !== false && typeof targetEngine.scheduleSpeculativePrefetch === 'function') {
        try {
          targetEngine.scheduleSpeculativePrefetch(wsPath, filePath);
        } catch {}
      }
      const blast = targetEngine.getFastBlastRadius(wsPath, filePath);
      const contracts = targetEngine.verifyContractsInRam(wsPath, filePath);
      let lspRes = null;
      if (st.lspBridgeEnabled !== false) {
        try {
          const docText = entry?.buf ? entry.buf.toString('utf8') : undefined;
          const activeLspBridge = await loadLspBridge();
          lspRes = await activeLspBridge.checkFileDiagnostics(ws.absRoot, entry?.relPath || filePath, docText, {
            timeoutMs: 50,
            serverCmdOverride: safeOpts.lspServerCmdOverride,
          });
        } catch {}
      }
      return {
        status: 200,
        body: {
          ok: true,
          updated: true,
          blastRadiusHint: blast?.formattedHint || '',
          dependents: blast?.dependents || [],
          contractValid: contracts.valid,
          contractAlert: contracts.alert || '',
          cloneWarning: contracts.cloneWarning || '',
          brokenImports: contracts.brokenImports || [],
          semanticIssues: contracts.semanticIssues || [],
          lspDiagnostics: Array.isArray(lspRes?.diagnostics) ? lspRes.diagnostics : [],
          lspAlert: lspRes?.formattedAlert || '',
        },
      };
    }
    try {
      sentinel?.notifyFileChanged?.(ws?.absRoot || path.resolve(wsPath), filePath, targetEngine);
    } catch {}
    return { status: 200, body: { ok: false } };
  }

  // 16. POST /hook/failure-slices
  if (method === 'POST' && url === '/hook/failure-slices') {
    const wsPath = typeof safeBody.wsPath === 'string' ? safeBody.wsPath.trim() : '';
    const frames = Array.isArray(safeBody.frames) ? safeBody.frames.slice(0, 5) : [];
    const radius = Math.max(2, Math.min(16, Math.round(Number(safeBody.radius) || 8)));
    const maxTotalChars = Math.max(256, Math.min(3000, Math.round(Number(safeBody.maxTotalChars) || 1600)));
    if (!st.enabled || !wsPath || frames.length === 0) {
      return { status: 200, body: { ok: true, warm: false, slices: [] } };
    }
    const hasWarm = typeof targetEngine?.hasWarmWorkspace === 'function'
      ? targetEngine.hasWarmWorkspace(wsPath)
      : false;
    const ws = hasWarm ? targetEngine.getOrCreateWorkspace(wsPath) : null;
    if (!ws || !ws.files || ws.files.size === 0) {
      return { status: 200, body: { ok: true, warm: false, slices: [] } };
    }

    const slices = [];
    let usedChars = 0;
    for (const frame of frames) {
      if (usedChars >= maxTotalChars) break;
      const rawFile = typeof frame?.file === 'string' ? frame.file.trim() : '';
      const rawAbs = typeof frame?.absPath === 'string' ? frame.absPath.trim() : '';
      const lineNum = Number.parseInt(frame?.line, 10);
      if ((!rawFile && !rawAbs) || !Number.isInteger(lineNum) || lineNum < 1) continue;

      const absTarget = rawAbs && path.isAbsolute(rawAbs)
        ? path.resolve(rawAbs)
        : path.resolve(ws.absRoot, rawFile);
      const sec = checkFileSecurityFn({
        filePath: absTarget,
        workspaceRoot: ws.absRoot,
        toolName: 'failure_triage',
        enforceWorkspaceBoundary: true,
      });
      if (!sec?.allow) continue;

      const relNorm = path.relative(ws.absRoot, absTarget).replace(/\\/g, '/');
      if (!relNorm || relNorm.startsWith('..')) continue;
      const canonRel = typeof targetEngine._resolveCanonicalRel === 'function'
        ? targetEngine._resolveCanonicalRel(ws, relNorm)
        : relNorm;
      const entry = ws.files.get(canonRel);
      const buf = entry?.buf;
      if (!buf || buf.length === 0) continue;

      const lineOffsets = entry.lineOffsets;
      const totalLines = Number(entry.lineCount || (lineOffsets ? lineOffsets.length : 0));
      if (totalLines <= 0) continue;
      const actualStart = Math.max(1, Math.min(totalLines, lineNum - radius));
      const actualEnd = Math.max(actualStart, Math.min(totalLines, lineNum + radius));
      let rawLines;
      if (lineOffsets && lineOffsets.length >= actualStart) {
        const startByte = lineOffsets[actualStart - 1] ?? 0;
        const endByte = actualEnd < lineOffsets.length ? lineOffsets[actualEnd] : buf.length;
        rawLines = buf.subarray(startByte, endByte).toString('utf8').replace(/\r?\n$/, '').split(/\r?\n/);
      } else {
        rawLines = buf.toString('utf8').split(/\r?\n/).slice(actualStart - 1, actualEnd);
      }
      const rendered = rawLines.map((lnText, idx) => {
        const ln = actualStart + idx;
        return `${ln === lineNum ? `>L${ln}: ` : ` L${ln}: `}${lnText}`;
      });
      const cleanSnippet = redactSecretsInTextFn(rendered.join('\n'));
      const remaining = maxTotalChars - usedChars;
      const finalSnippet = cleanSnippet.length > remaining
        ? `${cleanSnippet.slice(0, Math.max(0, remaining - 4)).trimEnd()}\n...`
        : cleanSnippet;
      if (!finalSnippet) continue;

      slices.push({
        file: canonRel,
        line: lineNum,
        startLine: actualStart,
        endLine: actualEnd,
        snippet: finalSnippet,
      });
      usedChars += finalSnippet.length + canonRel.length + 24;
    }

    return { status: 200, body: { ok: true, warm: true, slices } };
  }

  // 17. GET /gpu/status
  if (method === 'GET' && url === '/gpu/status') {
    const getGpuStatusSnapshotFn = typeof safeOpts.getGpuStatusSnapshot === 'function'
      ? safeOpts.getGpuStatusSnapshot
      : (await loadLocalGpu()).getGpuStatusSnapshot;
    const snap = await getGpuStatusSnapshotFn();
    return { status: 200, body: { ok: true, ...snap } };
  }

  // 18. POST /gpu/warm
  if (method === 'POST' && url === '/gpu/warm') {
    if (!st.enabled) {
      return { status: 200, body: { ok: false, disabled: true, error: 'RAM cache disabled' } };
    }
    const warmGpuMod = await loadLocalGpu().catch(() => null);
    const warmGpuCfg = typeof warmGpuMod?.loadGpuConfig === 'function' ? warmGpuMod.loadGpuConfig() : null;
    if (warmGpuCfg && isGpuModelDisabled(warmGpuCfg.gpuEmbedModel)) {
      return { status: 200, body: { ok: false, disabled: true, error: 'GPU embedding model disabled' } };
    }
    const wsPath = resolveDefaultWorkspace(safeBody.wsPath);
    registerDaemonWorkspace(wsPath);
    const warmRes = await targetEngine.warmWorkspaceAsync(wsPath);
    const ws = warmRes?.files
      ? warmRes
      : (warmRes?.ok && typeof targetEngine.getOrCreateWorkspace === 'function'
          ? targetEngine.getOrCreateWorkspace(wsPath)
          : null);
    if (!ws || !ws.files) return { status: 200, body: { ok: false, error: 'Invalid workspace' } };
    const maxNewFiles = Number(safeBody.maxNewFiles || 300);
    let resWarm;
    if (typeof safeDeps.warmWorkspaceVectorsOnce === 'function') {
      resWarm = await safeDeps.warmWorkspaceVectorsOnce(ws.absRoot, ws.files, {
        maxNewFiles,
        includeSkills: true,
      });
    } else {
      const gpuMod = await loadLocalGpu();
      const [vecRes, skillIndex] = await Promise.all([
        gpuMod.indexWorkspaceVectors(ws.absRoot, ws.files, { maxNewFiles }),
        gpuMod.indexSkillVectors({ wsAbsRoot: ws.absRoot }).catch((err) => ({ ok: false, error: err?.message || 'skill index error' })),
      ]);
      resWarm = { ...vecRes, skillIndex };
    }
    return { status: 200, body: resWarm };
  }

  // 19. POST /skills/match
  if (method === 'POST' && url === '/skills/match') {
    const matchSkillsAiFn = typeof safeOpts.matchSkillsAi === 'function'
      ? safeOpts.matchSkillsAi
      : (await loadLocalGpu()).matchSkillsAi;
    const matchRes = await matchSkillsAiFn(String(safeBody.query || ''), {
      customRoot: typeof safeBody.customRoot === 'string' ? safeBody.customRoot : '',
      allowLlmFallback: safeBody.allowLlmFallback !== false,
      topK: Math.max(1, Math.min(10, Number(safeBody.topK) || 3)),
      llmTimeoutMs: Math.max(1000, Math.min(30000, Number(safeBody.timeoutMs) || 10000)),
    });
    return { status: 200, body: matchRes };
  }

  // 20. POST /gpu/unload
  if (method === 'POST' && url === '/gpu/unload') {
    const unloadAllModelsFn = typeof safeOpts.unloadAllModels === 'function'
      ? safeOpts.unloadAllModels
      : (await loadLocalGpu()).unloadAllModels;
    const resUnload = await unloadAllModelsFn();
    return { status: 200, body: resUnload };
  }

  // 21. POST /gpu/distill
  if (method === 'POST' && url === '/gpu/distill') {
    const distillWorkspaceRoot = resolveDefaultWorkspace(
      safeBody.workspaceRoot || safeBody.wsPath,
      typeof safeBody.filePath === 'string' ? safeBody.filePath : ''
    );
    const commonOpts = {
      workspaceRoot: distillWorkspaceRoot,
      ...(safeBody.query !== undefined ? { query: safeBody.query } : {}),
      ...(safeBody.mode !== undefined ? { mode: safeBody.mode } : {}),
      ...(safeBody.maxOutputTokens !== undefined ? { maxOutputTokens: safeBody.maxOutputTokens } : {}),
      ...(safeBody.timeoutMs !== undefined ? { timeoutMs: safeBody.timeoutMs } : {}),
      ...(safeBody.lang !== undefined ? { lang: safeBody.lang } : {}),
      ...(safeBody.strictTimeout !== undefined ? { strictTimeout: safeBody.strictTimeout } : {}),
      ...(safeBody.minFreeVramMb !== undefined ? { minFreeVramMb: safeBody.minFreeVramMb } : {}),
    };
    const needLazyGpu = safeBody.filePath
      ? typeof safeOpts.distillLocalFile !== 'function'
      : typeof safeOpts.distillText !== 'function';
    const gpuMod = needLazyGpu ? await loadLocalGpu() : null;
    if (needLazyGpu && typeof gpuMod?.loadGpuConfig === 'function') {
      const distillCfg = gpuMod.loadGpuConfig();
      if (!isGpuChatEnabled(distillCfg) && isGpuModelDisabled(distillCfg.gpuChatModel)) {
        return { status: 200, body: { ok: false, disabled: true, error: 'GPU chat/distill model disabled' } };
      }
    }
    const runDistillFile = typeof safeOpts.distillLocalFile === 'function'
      ? safeOpts.distillLocalFile
      : gpuMod?.distillLocalFile;
    const runDistillText = typeof safeOpts.distillText === 'function'
      ? safeOpts.distillText
      : gpuMod?.distillText;
    const resDistill = safeBody.filePath
      ? await runDistillFile({
          ...commonOpts,
          filePath: safeBody.filePath,
          ...(safeBody.startLine !== undefined ? { startLine: safeBody.startLine } : {}),
          ...(safeBody.endLine !== undefined ? { endLine: safeBody.endLine } : {}),
        })
      : await runDistillText({
          ...commonOpts,
          ...(safeBody.text !== undefined ? { text: safeBody.text } : {}),
        });
    return { status: 200, body: resDistill };
  }

  // 22. POST /gpu/semantic-search
  if (method === 'POST' && url === '/gpu/semantic-search') {
    if (!st.enabled) {
      return {
        status: 200,
        body: { ok: false, disabled: true, error: 'RAM cache disabled', results: [], formatted: 'RAM cache is disabled.' },
      };
    }
    const wsPath = resolveDefaultWorkspace(safeBody.wsPath);
    registerDaemonWorkspace(wsPath);
    const resSearch = await targetEngine.searchSemantic(wsPath, safeBody.query || '', {
      maxResults: safeBody.maxResults || 6,
      contextLines: safeBody.contextLines ?? 2,
    });
    return { status: 200, body: resSearch };
  }

  // 23. POST /ram/composer-rag
  if (method === 'POST' && url === '/ram/composer-rag') {
    if (!st.enabled) {
      return {
        status: 200,
        body: {
          ok: true,
          disabled: true,
          mode: 'disabled',
          matchedFiles: [],
          matchedSymbols: [],
          ragSnippets: [],
          repoFiles: [],
          repoSymbols: [],
        },
      };
    }
    try {
      sentinel?.preempt?.('composer_typing');
    } catch {}
    const wsPath = resolveDefaultWorkspace(safeBody.wsPath);
    const query = String(safeBody.query || '').trim().slice(0, 600);
    if (!query) {
      return {
        status: 200,
        body: {
          ok: true,
          mode: 'cpu_ram_fast',
          matchedFiles: [],
          matchedSymbols: [],
          ragSnippets: [],
          repoFiles: [],
          repoSymbols: [],
        },
      };
    }
    registerDaemonWorkspace(wsPath);
    const ws = targetEngine.ensureWarm(wsPath);
    if (!ws || !ws.files) {
      return {
        status: 200,
        body: {
          ok: true,
          mode: 'cpu_ram_fast',
          matchedFiles: [],
          matchedSymbols: [],
          ragSnippets: [],
          repoFiles: [],
          repoSymbols: [],
        },
      };
    }

    if (query.length >= 8 && sentinel?.scheduleSpeculativeWarm) {
      try {
        Promise.resolve(sentinel?.scheduleSpeculativeWarm?.(ws.absRoot, query, targetEngine)).catch(() => {});
      } catch {}
    }

    const hasFastFn = typeof targetEngine.searchComposerContextFast === 'function';
    const fastRes = hasFastFn
      ? targetEngine.searchComposerContextFast(ws.absRoot, query, {
          maxFiles: Number(safeBody.maxFiles) || 5,
          maxSymbols: Number(safeBody.maxSymbols) || 10,
        })
      : null;

    if (hasFastFn && safeBody.allowSemantic !== true) {
      return {
        status: 200,
        body: {
          ok: true,
          mode: fastRes?.mode || 'cpu_ram_fast',
          matchedFiles: Array.isArray(fastRes?.matchedFiles) ? fastRes.matchedFiles : [],
          matchedSymbols: Array.isArray(fastRes?.matchedSymbols) ? fastRes.matchedSymbols : [],
          ragSnippets: Array.isArray(fastRes?.ragSnippets) ? fastRes.ragSnippets : [],
          repoFiles: Array.isArray(fastRes?.repoFiles) ? fastRes.repoFiles : [],
          repoSymbols: Array.isArray(fastRes?.repoSymbols) ? fastRes.repoSymbols : [],
          symbolsByFile: fastRes?.symbolsByFile && typeof fastRes.symbolsByFile === 'object' ? fastRes.symbolsByFile : {},
          repoTechTerms: Array.isArray(fastRes?.repoTechTerms) ? fastRes.repoTechTerms : [],
        },
      };
    }

    const semRes = await targetEngine.searchSemantic(ws.absRoot, query, {
      maxResults: 4,
      contextLines: 1,
      reindexMissing: false,
    });
    const hits = Array.isArray(semRes?.results) ? semRes.results : [];
    const matchedFiles = [...(Array.isArray(fastRes?.matchedFiles) ? fastRes.matchedFiles : [])];
    const matchedSymbols = [...(Array.isArray(fastRes?.matchedSymbols) ? fastRes.matchedSymbols : [])];
    const ragSnippets = [...(Array.isArray(fastRes?.ragSnippets) ? fastRes.ragSnippets : [])];
    const seenFiles = new Set(matchedFiles);
    const seenSyms = new Set(matchedSymbols);
    for (const h of hits) {
      const rel = String(h?.file || '').trim();
      if (!rel) continue;
      if (!seenFiles.has(rel) && matchedFiles.length < 6) {
        seenFiles.add(rel);
        matchedFiles.push(rel);
      }
      const fileEntry = typeof targetEngine.resolveWorkspaceEntry === 'function'
        ? targetEngine.resolveWorkspaceEntry(ws, rel)
        : ws.files.get(rel);
      const localSyms = [];
      const rawSyms = [
        ...(Array.isArray(fileEntry?.exportedSymbols) ? fileEntry.exportedSymbols : []),
        ...(Array.isArray(fileEntry?.symbols) ? fileEntry.symbols : []),
      ];
      for (const s of rawSyms) {
        const name = typeof s === 'string' ? s.trim() : String(s?.name || '').trim();
        if (!name || name.length < 3 || name === 'anonymous') continue;
        if (localSyms.length < 4 && !localSyms.includes(name)) localSyms.push(name);
        if (!seenSyms.has(name) && matchedSymbols.length < 10) {
          seenSyms.add(name);
          matchedSymbols.push(name);
        }
      }
      if (ragSnippets.length < 3 && !ragSnippets.some((sn) => sn.file === rel)) {
        ragSnippets.push({
          file: rel,
          startLine: Number(h?.startLine || h?.line || 0),
          endLine: Number(h?.endLine || h?.line || 0),
          symbols: localSyms,
        });
      }
    }

    let repoFiles = Array.isArray(fastRes?.repoFiles) ? fastRes.repoFiles : [];
    let repoSymbols = Array.isArray(fastRes?.repoSymbols) ? fastRes.repoSymbols : [];
    if (!hasFastFn) {
      repoFiles = Array.from(ws.files.keys()).slice(0, 500);
      const fallbackSyms = [];
      const seenFallback = new Set();
      for (const entry of ws.files.values()) {
        for (const s of [...(entry.exportedSymbols || []), ...(entry.symbols || [])]) {
          const n = typeof s === 'string' ? s.trim() : String(s?.name || '').trim();
          if (!n || n.length < 2 || n === 'anonymous' || seenFallback.has(n)) continue;
          seenFallback.add(n);
          fallbackSyms.push(n);
          if (fallbackSyms.length >= 2500) break;
        }
        if (fallbackSyms.length >= 2500) break;
      }
      repoSymbols = fallbackSyms;
    }

    return {
      status: 200,
      body: {
        ok: true,
        mode: semRes?.mode || fastRes?.mode || 'hybrid',
        matchedFiles,
        matchedSymbols,
        ragSnippets,
        repoFiles,
        repoSymbols,
        symbolsByFile: fastRes?.symbolsByFile && typeof fastRes.symbolsByFile === 'object' ? fastRes.symbolsByFile : {},
        repoTechTerms: Array.isArray(fastRes?.repoTechTerms) ? fastRes.repoTechTerms : [],
      },
    };
  }

  // 24. POST /gpu/chat
  if (method === 'POST' && url === '/gpu/chat') {
    const signal = safeOpts.signal || null;
    const abortedBody = () => ({ status: 200, body: { ok: false, aborted: true, answer: '', error: 'Request aborted' } });
    if (signal?.aborted) return abortedBody();
    if (!st.enabled) {
      return { status: 200, body: { ok: false, disabled: true, answer: '', error: 'RAM cache disabled' } };
    }

    const query = String(safeBody.query || '').trim();
    if (!query) {
      return { status: 200, body: { ok: false, answer: '', error: 'Empty query' } };
    }
    const wsPath = resolveDefaultWorkspace(safeBody.wsPath);
    registerDaemonWorkspace(wsPath);
    incActiveChatIpcCount();
    try {
      if (signal?.aborted) return abortedBody();
      let ws = targetEngine.getOrCreateWorkspace(wsPath);
      if (!ws || !ws.files || ws.files.size === 0 || ws.partialLazyLoad) {
        const warmRes = await targetEngine.warmWorkspaceAsync(wsPath);
        if (signal?.aborted) return abortedBody();
        if (warmRes?.ok) {
          ws = targetEngine.ensureWarm(wsPath);
        }
      }
      if (!ws || !ws.files) {
        return { status: 200, body: { ok: false, answer: '', error: 'Invalid workspace' } };
      }

      const cleanMessages = Array.isArray(safeBody.messages) ? safeBody.messages : [];
      const focusFile = typeof safeBody.focusFile === 'string' ? safeBody.focusFile.trim().slice(0, 512) : '';
      const queryWithFocus = focusFile && !query.toLowerCase().includes(focusFile.toLowerCase())
        ? `${query} ${focusFile}`
        : query;
      const effectiveQuery = enrichMultiTurnChatQueryFn(queryWithFocus, cleanMessages, { maxExtraTerms: 6 });

      let gpuMod = null;
      if (!safeOpts.runLocalProjectChatFn && !signal?.aborted) {
        gpuMod = await loadLocalGpu();
        if (signal?.aborted) return abortedBody();
        const gpuCfg = typeof gpuMod?.loadGpuConfig === 'function' ? gpuMod.loadGpuConfig() : null;
        if (gpuCfg && isGpuModelDisabled(gpuCfg.gpuChatModel)) {
          return {
            status: 200,
            body: { ok: false, disabled: true, skippedGpuDisabled: true, answer: '', error: 'GPU chat model disabled' },
          };
        }
        if (!gpuMod.isLocalChatActive()) {
          if (gpuCfg && isGpuEmbedEnabled(gpuCfg)) {
            await gpuMod.indexWorkspaceVectors(ws.absRoot, ws.files, { maxNewFiles: 20 }).catch(() => null);
          }
        }
      }
      if (signal?.aborted) return abortedBody();

      const semRes = await targetEngine.searchSemantic(ws.absRoot, effectiveQuery, {
        maxResults: 6,
        contextLines: 3,
        reindexMissing: false,
      });
      if (signal?.aborted) return abortedBody();
      const hits = Array.isArray(semRes?.results) ? semRes.results : [];
      const maxContextChars = Math.max(1600, Math.min(16000, Number(safeBody.maxContextChars) || 8400));
      const packRes = typeof targetEngine.buildGroundedChatPack === 'function'
        ? targetEngine.buildGroundedChatPack(ws.absRoot, queryWithFocus, {
            messages: cleanMessages,
            maxChars: maxContextChars,
            warmSemanticHits: hits,
            focusFile,
          })
        : targetEngine.getContextPack(ws.absRoot, effectiveQuery, {
            maxChars: maxContextChars,
            warmSemanticHits: hits,
            toon: true,
          });

      const ragSources = [];
      const seenSourceKeys = new Set();
      const rawSourcePool = [
        ...(Array.isArray(packRes?.sources) ? packRes.sources : []),
        ...hits,
      ];
      for (const h of rawSourcePool) {
        const rel = String(h?.file || h?.relPath || '').trim();
        if (!rel) continue;
        const startLine = Number(h?.startLine || h?.line || 1);
        const endLine = Number(h?.endLine || startLine);
        const sKey = `${rel}:${startLine}-${endLine}`;
        if (seenSourceKeys.has(sKey)) continue;
        seenSourceKeys.add(sKey);
        ragSources.push({
          file: rel,
          startLine,
          endLine,
          score: Number(h?.rerankScore ?? h?.hybridScore ?? h?.similarity ?? h?.score ?? 0),
        });
        if (ragSources.length >= 6) break;
      }

      const ragContext = packRes?.formatted || semRes?.formatted || '';
      const chatRunner = typeof safeOpts.runLocalProjectChatFn === 'function'
        ? safeOpts.runLocalProjectChatFn
        : (gpuMod || await loadLocalGpu()).runLocalProjectChat;
      if (signal?.aborted) return abortedBody();
      const chatOut = await chatRunner({
        query,
        messages: cleanMessages,
        ragContext,
        ragSources,
        verifiedManifest: packRes?.verifiedManifest || '',
        repoFiles: Array.isArray(packRes?.repoFiles) ? packRes.repoFiles : [],
        repoSymbols: Array.isArray(packRes?.repoSymbols) ? packRes.repoSymbols : [],
        symbolsByFile: packRes?.symbolsByFile && typeof packRes.symbolsByFile === 'object' ? packRes.symbolsByFile : {},
        fetchExtraSlicesFn: typeof targetEngine.findSymbolSlicesFast === 'function'
          ? (syms) => targetEngine.findSymbolSlicesFast(ws.absRoot, syms, { maxSlices: 3, maxLinesPerSlice: 38 })
          : null,
        workspaceName: path.basename(ws.absRoot),
        maxOutputTokens: safeBody.maxOutputTokens,
        timeoutMs: safeBody.timeoutMs,
        signal,
        lang: typeof safeBody.lang === 'string' ? safeBody.lang : '',
      });
      return { status: 200, body: chatOut };
    } finally {
      decActiveChatIpcCount();
    }
  }

  // 25. POST /ipc/lsp-diagnostics
  if (method === 'POST' && url === '/ipc/lsp-diagnostics') {
    if (st.lspBridgeEnabled === false) {
      return { status: 200, body: { ok: false, disabled: true, available: false, diagnostics: [] } };
    }
    const wsPath = resolveDefaultWorkspace(safeBody?.wsPath);
    const fp = String(safeBody?.filePath || '').trim();
    if (!fp) return { status: 200, body: { ok: false, available: false, diagnostics: [] } };
    const sec = validateLspTargetPathFn(wsPath, fp, 'lsp_diagnostics');
    if (!sec.allow) {
      return {
        status: 403,
        body: { ok: false, available: false, blocked: true, category: sec.category, error: sec.reason, diagnostics: [] },
      };
    }
    const activeLspBridge = await loadLspBridge();
    const diagRes = await activeLspBridge.checkFileDiagnostics(wsPath, fp, safeBody?.contentText, {
      timeoutMs: safeBody?.timeoutMs || 150,
      waitFresh: safeBody?.waitFresh !== false,
      serverCmdOverride: safeOpts.lspServerCmdOverride,
    });
    return { status: 200, body: diagRes };
  }

  // 26. GET|POST /ipc/lsp-status
  if ((method === 'GET' || method === 'POST') && (url === '/ipc/lsp-status' || url.startsWith('/ipc/lsp-status?'))) {
    let qWs = '';
    try {
      qWs = new URL(url, 'http://localhost').searchParams.get('wsPath') || '';
    } catch {}
    const rawWs = safeBody?.wsPath || qWs;
    const wsPath = rawWs ? resolveDefaultWorkspace(rawWs) : '';
    const activeLspBridge = await loadLspBridge();
    return { status: 200, body: activeLspBridge.getStatusSnapshot(wsPath) };
  }

  return { status: 404, body: { ok: false, error: 'Not found' } };
}
