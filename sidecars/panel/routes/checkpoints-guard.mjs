/**
 * @file checkpoints-guard.mjs
 * @description Modular sidecar panel routes for checkpoints, shadow worktrees,
 * runtime wiretap, repomap, circuit/bayesian/pitfall resets, compaction digest,
 * AgentShield, Guard Dock pulse/audit, GATES.md acceptance gates, and shortcut debt.
 */

import { existsSync, readFileSync, statSync } from 'node:fs';
import { join } from 'node:path';
import { resolveTunnelCacheDir } from '../../../core/cache-dir.mjs';
import { normalizeLang, pickLang } from '../../../core/i18n.mjs';
import { isValidWorkspaceDir } from '../lib/panel-security.mjs';
import {
  getRuntimeWiretapMod,
  getShadowWorktreeMod,
  loadState,
  postRamDaemonJson,
  resolveCheckpointScopeWs,
  safeGetCachedRepoMap,
} from '../lib/panel-state-skills.mjs';
import {
  fetchSentinelPanelStatus,
  getBackgroundSentinelMod,
  invalidateSentinelPanelCache,
  normalizeSentinelSnapshotPayload,
  writeSentinelPanelCache,
} from '../lib/panel-sentinel-adapter.mjs';
import {
  collectTelemetry,
  invalidateGuardPulseCache,
  parseWorkspaceUriToPath,
  primeGuardPulseShieldCache,
  safeClearPitfalls,
  safeGetGpuStatus,
  safeGetGuardPulse,
  safeGetRamCacheStatus,
  safeGetTurnDiffSummary,
  safeGetWiretapFaults,
  safeListShadowWorktrees,
  safeListTurnCheckpoints,
  safeResetBayesianPriors,
  safeResetCircuitBreaker,
  safeRollbackCheckpoint,
  safeRollbackTurn,
  safeTriggerManualCompactionDigest,
} from '../lib/panel-telemetry-collectors.mjs';

const ALLOWED_GUARD_AUDIT_SCOPES = new Set(['all', 'bugs', 'shield', 'instincts', 'risks', 'env']);

const GUARD_PULSE_CACHE_FILES = [
  'circuit-breaker.json',
  'pitfalls.json',
  'pitfalls-ledger.json',
  'runtime-wiretap.json',
  'shadow-worktrees.json',
  'turn-checkpoints.json',
  'shield-audit.json',
  'domain-priors.json',
];

function getFileStatSig(filePath) {
  if (!filePath) return '0:0';
  try {
    const st = statSync(filePath);
    return `${Math.round(st.mtimeMs)}:${st.size}`;
  } catch {
    return '0:0';
  }
}

function extractGateItems(parsed) {
  return Array.isArray(parsed?.items)
    ? parsed.items
    : [
        ...(Array.isArray(parsed?.unmet) ? parsed.unmet : []),
        ...(Array.isArray(parsed?.met) ? parsed.met : []),
        ...(Array.isArray(parsed?.abandoned) ? parsed.abandoned : []),
      ];
}

/**
 * Registers checkpoints, wiretap, rollback, shield, guard pulse/audit, gates, and debt routes.
 * @param {object} ctx Shared route context created by `createPanelRouteContext`.
 */
export function registerCheckpointsGuardRoutes(ctx) {
  const {
    app,
    pluginRoot,
    resolveUpdaterRoot,
    logServerErr,
    hasRequestContext,
    isRouteAuthorized,
    parseActiveConversationIdFromRequest,
    resolvePanelWorkspaceFromRequest,
    createMemoizedSnapshot,
    invalidateReadCaches,
    getStateFileFingerprint,
  } = ctx;

  const invalidateCachesSafe = () => {
    if (typeof invalidateReadCaches === 'function') invalidateReadCaches();
  };

  const guardPulseSnapshot = createMemoizedSnapshot(750, ({ activeWs, lang, stateFingerprint }) => {
    const rootDir = typeof resolveUpdaterRoot === 'function' ? resolveUpdaterRoot() : pluginRoot;
    const cacheDir = resolveTunnelCacheDir(rootDir);
    const fileSigs = GUARD_PULSE_CACHE_FILES.map((name) => getFileStatSig(join(cacheDir, name)));
    fileSigs.push(getFileStatSig(join(cacheDir, 'shadow-checkpoints', 'index.json')));
    if (activeWs) {
      fileSigs.push(getFileStatSig(join(activeWs, '.agents', 'pitfalls-ledger.json')));
      fileSigs.push(getFileStatSig(join(activeWs, 'GATES.md')));
      fileSigs.push(getFileStatSig(join(activeWs, '.agentignore')));
      fileSigs.push(getFileStatSig(join(activeWs, '.git', 'HEAD')));
    }
    return `${cacheDir}|${activeWs}|${lang}|${stateFingerprint}|${fileSigs.join(',')}`;
  });

  app.api('/api/rollback', async (data, req) => {
    if (!isRouteAuthorized(req)) return { ok: false, status: 403, error: 'Forbidden origin' };
    const lang = normalizeLang(loadState()?.uiLanguage, 'en');
    try {
      const activeWs = await resolvePanelWorkspaceFromRequest(data, req);
      const cpWs = resolveCheckpointScopeWs(data, activeWs);
      const res = await safeRollbackCheckpoint(data?.checkpointId || 'latest', cpWs, { lang });
      invalidateCachesSafe();
      return res;
    } catch (err) {
      logServerErr('api_rollback_failed', err);
      return { ok: false, error: err?.message || pickLang(lang, 'Ошибка отката контрольной точки', 'Failed to rollback checkpoint') };
    }
  }, 'POST');

  app.api('/api/checkpoints/turns', async (data, req) => {
    if (hasRequestContext(req) && !isRouteAuthorized(req)) return { ok: false, status: 403, error: 'Forbidden origin' };
    const curState = loadState();
    const lang = normalizeLang(curState?.uiLanguage, 'en');
    try {
      const activeWs = await resolvePanelWorkspaceFromRequest(data, req);
      const cpWs = resolveCheckpointScopeWs(data, activeWs);
      const [turns, worktrees] = await Promise.all([
        safeListTurnCheckpoints(cpWs === '__all__' ? 20 : 15, cpWs),
        curState.shadowWorktreeEnabled !== false ? safeListShadowWorktrees(activeWs) : Promise.resolve([]),
      ]);
      return { ok: true, turns, worktrees };
    } catch (err) {
      logServerErr('api_checkpoints_turns_failed', err);
      return { ok: false, turns: [], worktrees: [], error: err?.message || pickLang(lang, 'Ошибка чтения снимков ходов', 'Failed to list turn checkpoints') };
    }
  }, 'GET');

  app.api('/api/checkpoints/turn-diff', async (data, req) => {
    if (!isRouteAuthorized(req)) return { ok: false, status: 403, error: 'Forbidden origin' };
    const lang = normalizeLang(loadState()?.uiLanguage, 'en');
    try {
      const activeWs = await resolvePanelWorkspaceFromRequest(data, req);
      const cpWs = resolveCheckpointScopeWs(data, activeWs);
      return await safeGetTurnDiffSummary(data?.turnId || 'latest', cpWs, { lang });
    } catch (err) {
      logServerErr('api_turn_diff_failed', err);
      return { ok: false, error: err?.message || pickLang(lang, 'Ошибка чтения diff хода', 'Failed to load turn diff') };
    }
  }, 'POST');

  app.api('/api/checkpoints/rollback-turn', async (data, req) => {
    if (!isRouteAuthorized(req)) return { ok: false, status: 403, error: 'Forbidden origin' };
    const lang = normalizeLang(loadState()?.uiLanguage, 'en');
    try {
      const activeWs = await resolvePanelWorkspaceFromRequest(data, req);
      const cpWs = resolveCheckpointScopeWs(data, activeWs);
      const res = await safeRollbackTurn(data?.turnId || 'latest', cpWs, { lang });
      invalidateCachesSafe();
      return res;
    } catch (err) {
      logServerErr('api_rollback_turn_failed', err);
      return { ok: false, error: err?.message || pickLang(lang, 'Ошибка отката хода', 'Failed to rollback turn') };
    }
  }, 'POST');

  app.api('/api/worktree/action', async (data, req) => {
    if (!isRouteAuthorized(req)) return { ok: false, status: 403, error: 'Forbidden origin' };
    const curState = loadState();
    const lang = normalizeLang(curState?.uiLanguage, 'en');
    try {
      const activeWs = await resolvePanelWorkspaceFromRequest(data, req);
      const mod = await getShadowWorktreeMod();
      if (!mod) return { ok: false, error: pickLang(lang, 'Модуль Git-песочницы недоступен', 'Git sandbox module unavailable') };
      const act = String(data?.action || 'list').trim();
      if (act === 'create') {
        const created = mod.createShadowWorktree({ workspaceRoot: activeWs, label: data?.label || '', state: curState, lang });
        invalidateCachesSafe();
        return { ...created, worktrees: mod.listShadowWorktrees(activeWs) };
      }
      if (act === 'diff') {
        invalidateCachesSafe();
        return mod.getShadowWorktreeDiff({ id: data?.id || '', workspaceRoot: activeWs, lang });
      }
      if (act === 'promote') {
        const res = mod.promoteShadowWorktree({ id: data?.id || '', workspaceRoot: activeWs, cleanup: data?.cleanup !== false, lang });
        invalidateCachesSafe();
        return { ...res, worktrees: mod.listShadowWorktrees(activeWs) };
      }
      if (act === 'discard') {
        const res = mod.discardShadowWorktree({ id: data?.id || '', workspaceRoot: activeWs, lang });
        invalidateCachesSafe();
        return { ...res, worktrees: mod.listShadowWorktrees(activeWs) };
      }
      invalidateCachesSafe();
      return { ok: true, worktrees: mod.listShadowWorktrees(activeWs) };
    } catch (err) {
      logServerErr('api_worktree_action_failed', err);
      return { ok: false, error: err?.message || pickLang(lang, 'Ошибка операции Git-песочницы', 'Git sandbox action failed') };
    }
  }, 'POST');

  app.api('/api/wiretap/faults', async (data, req) => {
    if (hasRequestContext(req) && !isRouteAuthorized(req)) return { ok: false, status: 403, error: 'Forbidden origin' };
    const curState = loadState();
    const lang = normalizeLang(curState?.uiLanguage, 'en');
    try {
      const activeWs = await resolvePanelWorkspaceFromRequest(data, req);
      return { ok: true, faults: await safeGetWiretapFaults(activeWs, curState) };
    } catch (err) {
      logServerErr('api_wiretap_faults_failed', err);
      return { ok: false, faults: [], error: err?.message || pickLang(lang, 'Ошибка чтения журнала Wiretap', 'Failed to read Wiretap faults') };
    }
  }, 'GET');

  app.api('/api/wiretap/fault', async (data, req) => {
    if (!isRouteAuthorized(req)) return { ok: false, status: 403, error: 'Forbidden origin' };
    const curState = loadState();
    const lang = normalizeLang(curState?.uiLanguage, 'en');
    try {
      const activeWs = await resolvePanelWorkspaceFromRequest(data, req);
      const mod = await getRuntimeWiretapMod();
      if (!mod) return { ok: false, error: pickLang(lang, 'Модуль Wiretap недоступен', 'Runtime Wiretap module unavailable') };
      const ingestRes = mod.ingestRuntimeFault({
        workspaceRoot: activeWs,
        source: data?.source || 'panel',
        command: data?.command || '',
        rawError: data?.rawError || data?.error || '',
        exitCode: data?.exitCode ?? 1,
        state: curState,
        lang,
      });
      invalidateCachesSafe();
      return { ...ingestRes, faults: await safeGetWiretapFaults(activeWs, curState) };
    } catch (err) {
      logServerErr('api_wiretap_ingest_failed', err);
      return { ok: false, error: err?.message || pickLang(lang, 'Ошибка регистрации сбоя Wiretap', 'Failed to ingest Wiretap fault') };
    }
  }, 'POST');

  app.api('/api/wiretap/clear', async (data, req) => {
    if (!isRouteAuthorized(req)) return { ok: false, status: 403, error: 'Forbidden origin' };
    const lang = normalizeLang(loadState()?.uiLanguage, 'en');
    try {
      const activeWs = await resolvePanelWorkspaceFromRequest(data, req);
      const mod = await getRuntimeWiretapMod();
      if (!mod) return { ok: false, error: pickLang(lang, 'Модуль Wiretap недоступен', 'Runtime Wiretap module unavailable') };
      const res = mod.clearWiretapFaults(activeWs);
      invalidateCachesSafe();
      return res;
    } catch (err) {
      logServerErr('api_wiretap_clear_failed', err);
      return { ok: false, error: err?.message || pickLang(lang, 'Ошибка очистки Wiretap', 'Failed to clear Wiretap faults') };
    }
  }, 'POST');

  app.api('/api/repomap', async (data, req) => {
    if (!isRouteAuthorized(req)) return { ok: false, status: 403, error: 'Forbidden origin' };
    const lang = normalizeLang(loadState()?.uiLanguage, 'en');
    try {
      const rawRoot = typeof data?.rootDir === 'string' ? data.rootDir.trim() : '';
      const isAutoSentinel = !rawRoot || rawRoot === '__auto__' || rawRoot === '__all__';
      const root = isAutoSentinel
        ? await resolvePanelWorkspaceFromRequest({ ...(data && typeof data === 'object' ? data : {}), rootDir: '' }, req)
        : parseWorkspaceUriToPath(rawRoot);
      if (!isValidWorkspaceDir(root)) {
        return { ok: false, status: 400, error: 'Invalid workspace directory' };
      }
      return await safeGetCachedRepoMap(root, true);
    } catch (err) {
      logServerErr('api_repomap_failed', err);
      return { ok: false, error: err?.message || pickLang(lang, 'Ошибка обновления карты репозитория', 'Failed to refresh RepoMap') };
    }
  }, 'POST');

  app.api('/api/circuit-reset', async (data, req) => {
    if (!isRouteAuthorized(req)) return { ok: false, status: 403, error: 'Forbidden origin' };
    const lang = normalizeLang(loadState()?.uiLanguage, 'en');
    try {
      const activeWs = await resolvePanelWorkspaceFromRequest(data, req);
      const res = await safeResetCircuitBreaker(activeWs);
      invalidateGuardPulseCache(activeWs, ['fast']);
      invalidateCachesSafe();
      return res;
    } catch (err) {
      logServerErr('api_circuit_reset_failed', err);
      return { ok: false, error: err?.message || pickLang(lang, 'Ошибка сброса предохранителя', 'Failed to reset circuit breaker') };
    }
  }, 'POST');

  app.api('/api/bayesian-reset', async (data, req) => {
    if (!isRouteAuthorized(req)) return { ok: false, status: 403, error: 'Forbidden origin' };
    const lang = normalizeLang(loadState()?.uiLanguage, 'en');
    try {
      const activeWs = await resolvePanelWorkspaceFromRequest(data, req);
      const res = await safeResetBayesianPriors(activeWs, Boolean(data?.onlyFragility));
      invalidateGuardPulseCache(activeWs, ['fast']);
      invalidateCachesSafe();
      return res;
    } catch (err) {
      logServerErr('api_bayesian_reset_failed', err);
      return { ok: false, error: err?.message || pickLang(lang, 'Ошибка сброса байесовской статистики', 'Failed to reset Bayesian priors') };
    }
  }, 'POST');

  app.api('/api/compact-digest', async (data, req) => {
    if (!isRouteAuthorized(req)) return { ok: false, status: 403, error: 'Forbidden origin' };
    const curState = loadState();
    const lang = normalizeLang(curState?.uiLanguage, 'en');
    try {
      const directCid = typeof data?.conversationId === 'string' ? data.conversationId.trim() : '';
      let conversationId = directCid
        || (typeof parseActiveConversationIdFromRequest === 'function' ? parseActiveConversationIdFromRequest(data, req) : '');
      if (!conversationId) {
        try {
          const activeWs = await resolvePanelWorkspaceFromRequest(data, req);
          const tel = collectTelemetry(curState, { workspaceRoot: activeWs });
          conversationId = String(tel?.activeChat?.convoId || '').trim();
        } catch {}
      }
      const payload = data && typeof data === 'object' && !Array.isArray(data)
        ? { ...data, ...(conversationId ? { conversationId } : {}) }
        : { ...(conversationId ? { conversationId } : {}) };
      const res = await safeTriggerManualCompactionDigest(payload);
      invalidateCachesSafe();
      return res;
    } catch (err) {
      logServerErr('api_compact_digest_failed', err);
      return { ok: false, error: err?.message || pickLang(lang, 'Ошибка сборки дайджеста контекста', 'Failed to trigger compaction digest') };
    }
  }, 'POST');

  app.api('/api/pitfalls-clear', async (data, req) => {
    if (!isRouteAuthorized(req)) return { ok: false, status: 403, error: 'Forbidden origin' };
    const lang = normalizeLang(loadState()?.uiLanguage, 'en');
    try {
      const activeWs = await resolvePanelWorkspaceFromRequest(data, req);
      const res = await safeClearPitfalls(activeWs);
      invalidateGuardPulseCache(activeWs, ['fast']);
      invalidateCachesSafe();
      return res;
    } catch (err) {
      logServerErr('api_pitfalls_clear_failed', err);
      return { ok: false, error: err?.message || pickLang(lang, 'Ошибка очистки журнала граблей', 'Failed to clear pitfalls') };
    }
  }, 'POST');

  app.api('/api/shield', async (data, req) => {
    if (hasRequestContext(req) && !isRouteAuthorized(req)) return { ok: false, status: 403, error: 'Forbidden origin' };
    const lang = normalizeLang(loadState()?.uiLanguage, 'en');
    try {
      const activeWs = await resolvePanelWorkspaceFromRequest(data, req);
      const { auditAgentEnvironment } = await import('../../../core/agent-shield.mjs');
      const includeGlobal = !(data?.workspaceOnly === '1' || data?.workspaceOnly === true || data?.workspaceOnly === 'true');
      const report = auditAgentEnvironment({ workspaceRoot: activeWs, includeGlobal, lang });
      if (includeGlobal) {
        primeGuardPulseShieldCache(activeWs, report, lang);
      }
      invalidateCachesSafe();
      return report;
    } catch (err) {
      logServerErr('api_shield_failed', err);
      return { ok: false, error: err?.message || pickLang(lang, 'Ошибка аудита AgentShield', 'AgentShield audit failed') };
    }
  }, 'GET');

  app.api('/api/guard-pulse', async (data, req) => {
    if (hasRequestContext(req) && !isRouteAuthorized(req)) return { ok: false, status: 403, error: 'Forbidden origin' };
    const curState = loadState();
    const lang = normalizeLang(curState?.uiLanguage, 'en');
    try {
      const activeWs = await resolvePanelWorkspaceFromRequest(data, req);
      const force = data?.force === '1' || data?.force === true || data?.force === 'true';
      const refresh = data?.refresh === '1' || data?.refresh === true || data?.refresh === 'true';
      const bypass = force || refresh;
      const stateFingerprint = typeof getStateFileFingerprint === 'function' ? getStateFileFingerprint() : 'no-state';
      return await guardPulseSnapshot.get(
        { activeWs, lang, stateFingerprint },
        async () => {
          const [sentinel, wiretapFaults, gpu, ramCache, shadowWorktrees] = await Promise.all([
            fetchSentinelPanelStatus(activeWs, curState, { force }),
            safeGetWiretapFaults(activeWs, curState),
            safeGetGpuStatus(),
            safeGetRamCacheStatus(curState),
            curState.shadowWorktreeEnabled !== false ? safeListShadowWorktrees(activeWs) : Promise.resolve([]),
          ]);
          const guardPulse = await safeGetGuardPulse(activeWs, curState, {
            force,
            sentinel,
            wiretapFaults,
            gpu,
            ramCache,
            shadowWorktrees,
          });
          return { ok: true, guardPulse, sentinel, wiretapFaults };
        },
        { bypass }
      );
    } catch (err) {
      logServerErr('api_guard_pulse_failed', err);
      return { ok: false, error: err?.message || pickLang(lang, 'Ошибка пульса защиты', 'Guard pulse failed') };
    }
  }, 'GET');

  app.api('/api/guard-audit', async (data, req) => {
    if (!isRouteAuthorized(req)) return { ok: false, status: 403, error: 'Forbidden origin' };
    const curState = loadState();
    const lang = normalizeLang(curState?.uiLanguage, 'en');
    const rawScope = typeof data?.scope === 'string' ? data.scope.trim().toLowerCase() : 'all';
    const scope = ALLOWED_GUARD_AUDIT_SCOPES.has(rawScope) ? rawScope : 'all';
    try {
      const activeWs = await resolvePanelWorkspaceFromRequest(data, req);
      if (scope === 'all') {
        invalidateGuardPulseCache(activeWs);
      } else if (scope === 'shield') {
        invalidateGuardPulseCache(activeWs, ['shield']);
      } else if (scope === 'env') {
        invalidateGuardPulseCache(activeWs, ['env']);
      } else if (scope === 'instincts' || scope === 'risks') {
        invalidateGuardPulseCache(activeWs, ['fast']);
      }

      let sentinel = null;
      if (scope === 'all' || scope === 'bugs') {
        invalidateSentinelPanelCache();
        const actionPayload = {
          action: 'run_now',
          mode: 'all',
          force: true,
          wsPath: activeWs,
          cfgOverride: curState,
          lang,
        };
        const daemonRes = process.env.TUNNEL_TEST_ISOLATE_INSTALLED === '1'
          ? null
          : await postRamDaemonJson('/sentinel/action', actionPayload, 20000);
        if (daemonRes && daemonRes.ok) {
          sentinel = normalizeSentinelSnapshotPayload(daemonRes, curState);
        } else {
          const sentinelMod = await getBackgroundSentinelMod();
          let res = null;
          if (sentinelMod?.sentinel && typeof sentinelMod.sentinel.runAction === 'function') {
            res = await sentinelMod.sentinel.runAction(actionPayload);
          } else if (typeof sentinelMod?.runAction === 'function') {
            res = await sentinelMod.runAction(actionPayload);
          } else if (typeof sentinelMod?.runSentinelAction === 'function') {
            res = await sentinelMod.runSentinelAction(actionPayload);
          }
          sentinel = res
            ? normalizeSentinelSnapshotPayload(res, curState)
            : await fetchSentinelPanelStatus(activeWs, curState, { force: true });
        }
        writeSentinelPanelCache(activeWs, curState, sentinel);
      } else {
        sentinel = await fetchSentinelPanelStatus(activeWs, curState);
      }

      const [wiretapFaults, gpu, ramCache, shadowWorktrees] = await Promise.all([
        safeGetWiretapFaults(activeWs, curState),
        safeGetGpuStatus({ force: scope === 'all' || scope === 'env' }),
        safeGetRamCacheStatus(curState),
        curState.shadowWorktreeEnabled !== false ? safeListShadowWorktrees(activeWs) : Promise.resolve([]),
      ]);

      const guardPulse = await safeGetGuardPulse(activeWs, curState, {
        force: scope === 'all',
        forceShield: scope === 'all' || scope === 'shield',
        forceEnv: scope === 'all' || scope === 'env',
        forceFast: scope === 'all' || scope === 'instincts' || scope === 'risks',
        sentinel,
        wiretapFaults,
        gpu,
        ramCache,
        shadowWorktrees,
      });
      invalidateCachesSafe();
      return { ok: true, scope, guardPulse, sentinel, wiretapFaults, ts: Date.now() };
    } catch (err) {
      logServerErr('api_guard_audit_failed', err);
      return { ok: false, error: err?.message || pickLang(lang, 'Ошибка комплексной проверки защиты', 'Guard audit failed') };
    }
  }, 'POST');

  app.api('/api/gates', async (data, req) => {
    if (hasRequestContext(req) && !isRouteAuthorized(req)) return { ok: false, status: 403, error: 'Forbidden origin' };
    try {
      const activeWs = await resolvePanelWorkspaceFromRequest(data, req);
      const gatesPath = join(activeWs, 'GATES.md');
      if (!existsSync(gatesPath)) {
        return { ok: true, exists: false, gatesPath, total: 0, metCount: 0, unmetCount: 0, items: [] };
      }
      const { parseAcceptanceGatesMarkdown } = await import('../../../core/completion-gates.mjs');
      const parsed = parseAcceptanceGatesMarkdown(readFileSync(gatesPath, 'utf8'));
      const gateItems = extractGateItems(parsed);
      return {
        ok: true,
        exists: true,
        gatesPath,
        total: Number(parsed?.total || 0),
        metCount: Array.isArray(parsed?.met) ? parsed.met.length : 0,
        unmetCount: Array.isArray(parsed?.unmet) ? parsed.unmet.length : 0,
        abandonedCount: Array.isArray(parsed?.abandoned) ? parsed.abandoned.length : 0,
        items: gateItems,
      };
    } catch (err) {
      logServerErr('api_gates_get_failed', err);
      const lang = normalizeLang(loadState()?.uiLanguage, 'en');
      return { ok: false, error: err?.message || pickLang(lang, 'Ошибка чтения GATES.md', 'Failed to read GATES.md') };
    }
  }, 'GET');

  app.api('/api/gates', async (data, req) => {
    if (!isRouteAuthorized(req)) return { ok: false, status: 403, error: 'Forbidden origin' };
    const lang = normalizeLang(loadState()?.uiLanguage, 'en');
    try {
      const activeWs = await resolvePanelWorkspaceFromRequest(data, req);
      const { initAcceptanceGatesMarkdown, parseAcceptanceGatesMarkdown } = await import('../../../core/completion-gates.mjs');
      const initRes = initAcceptanceGatesMarkdown(activeWs, { overwrite: Boolean(data?.overwrite), lang });
      invalidateGuardPulseCache(activeWs, ['env']);
      invalidateCachesSafe();
      const gatesPath = join(activeWs, 'GATES.md');
      const parsed = existsSync(gatesPath) ? parseAcceptanceGatesMarkdown(readFileSync(gatesPath, 'utf8')) : null;
      const gateItems = extractGateItems(parsed);
      return {
        ok: Boolean(initRes?.ok || initRes?.exists),
        exists: existsSync(gatesPath),
        gatesPath,
        total: Number(parsed?.total || 0),
        metCount: Array.isArray(parsed?.met) ? parsed.met.length : 0,
        unmetCount: Array.isArray(parsed?.unmet) ? parsed.unmet.length : 0,
        abandonedCount: Array.isArray(parsed?.abandoned) ? parsed.abandoned.length : 0,
        items: gateItems,
      };
    } catch (err) {
      logServerErr('api_gates_post_failed', err);
      return { ok: false, error: err?.message || pickLang(lang, 'Ошибка создания GATES.md', 'Failed to create GATES.md') };
    }
  }, 'POST');

  app.api('/api/debt', async (data, req) => {
    if (hasRequestContext(req) && !isRouteAuthorized(req)) return { ok: false, status: 403, error: 'Forbidden origin' };
    const lang = normalizeLang(loadState()?.uiLanguage, 'en');
    try {
      const activeWs = await resolvePanelWorkspaceFromRequest(data, req);
      const { scanShortcutDebt } = await import('../../../core/shortcut-debt-ledger.mjs');
      const res = scanShortcutDebt(activeWs, {
        marker: typeof data?.marker === 'string' ? data.marker : '',
        lang,
      });
      return res;
    } catch (err) {
      logServerErr('api_debt_failed', err);
      return { ok: false, error: err?.message || pickLang(lang, 'Ошибка сканирования техдолга shortcut:', 'Failed to scan shortcut debt ledger') };
    }
  }, 'GET');
}
