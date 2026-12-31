/**
 * @file state-telemetry.mjs
 * @description Panel page routes and state/telemetry/sentinel/quota/profile/HUD API routes.
 */

import { existsSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { getDebugLogStatus } from '../../../core/debug-logger.mjs';
import { isGpuModelDisabled } from '../../../core/gpu/gpu-shared-state.mjs';
import { normalizeLang, pickLang } from '../../../core/i18n.mjs';
import { getPricingPhaseStatus } from '../../../core/model-profile.mjs';
import { safeReadJsonSync } from '../../../core/safe-json.mjs';
import { getActiveSidecarRequest, isValidWorkspaceDir } from '../lib/panel-security.mjs';
import {
  STATE_PATH,
  detectProjectProfile,
  discoverSkills,
  getFloatingHudMod,
  getLocalGpuMod,
  getPanelCacheDir,
  getRuntimeHardwareCeilings,
  getSubscriptionCapabilities,
  getTaskProgressMod,
  loadState,
  panelRuntime,
  postRamDaemonJson,
  querySingleRamDaemon,
  readRamDaemonCandidates,
  resolveCheckpointScopeWs,
  resolvePanelFetchSections,
  resolvePanelStatePath,
  saveState,
} from '../lib/panel-state-skills.mjs';
import {
  fetchSentinelPanelStatus,
  getBackgroundSentinelMod,
  invalidateSentinelPanelCache,
  normalizeSentinelSnapshotPayload,
  writeSentinelPanelCache,
} from '../lib/panel-sentinel-adapter.mjs';
import {
  collectHwLiveFast,
  collectKnownWorkspacesForPanel,
  collectRoiTimeline,
  collectTelemetry,
  invalidateGpuStatusPanelCache,
  invalidateGuardPulseCache,
  mergeRamSavingsIntoTelemetry,
  parseWorkspaceUriToPath,
  resolveActiveWorkspaceForPanel,
  safeCheckCompaction,
  safeGetBayesianSummary,
  safeGetCircuitState,
  safeGetCpuStatus,
  safeGetDevToolsStatus,
  safeGetGpuStatus,
  safeGetGuardPulse,
  safeGetHardwareProfile,
  safeGetHudAndProgressStatus,
  safeGetKnowledgeSnapshot,
  safeGetQuotaForecast,
  safeGetRamCacheStatus,
  safeGetWiretapFaults,
  safeListCheckpoints,
  safeListPitfalls,
  safeListShadowWorktrees,
  safeListTurnCheckpoints,
} from '../lib/panel-telemetry-collectors.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const DEFAULT_PANEL_DIR = resolve(__dirname, '..');
const DEFAULT_PLUGIN_ROOT = resolve(__dirname, '..', '..', '..');

const GRAPH_ICON_FALLBACK_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" fill="none"><circle cx="8" cy="8" r="2.2" stroke="#f04848" stroke-width="1.5"/><circle cx="3" cy="3.5" r="1.6" stroke="#f04848" stroke-width="1.4"/><circle cx="13" cy="4" r="1.6" stroke="#f04848" stroke-width="1.4"/><circle cx="12.5" cy="12.5" r="1.6" stroke="#f04848" stroke-width="1.4"/><circle cx="3.5" cy="12.5" r="1.6" stroke="#f04848" stroke-width="1.4"/><path d="M4.2 4.6L6.4 6.6M11.7 5L9.7 6.8M9.6 9.5L11.4 11.3M6.3 9.5L4.6 11.4" stroke="#f04848" stroke-width="1.3" stroke-linecap="round"/></svg>';

const FAVICON_SVG =
  '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16"><circle cx="8" cy="8" r="6" fill="#0a84ff"/></svg>';

// Key `.cache` JSON files fingerprinted for immediate invalidation on out-of-band disk writes
const TELEMETRY_CACHE_FILES = [
  'task-progress.json',
  'ram-daemon.json',
  'gpu-telemetry.json',
  'gpu-live-activity.json',
  'cpu-telemetry.json',
  'cpu-live-activity.json',
  'pitfalls.json',
  'pitfalls-ledger.json',
  'sentinel-runtime.json',
  'sentinel-health.json',
  'sentinel-bugbot.json',
  'sentinel-sleep.json',
  'bayesian-priors.json',
  'domain-priors.json',
  'ram-telemetry.json',
  'roi-timeline.json',
  'circuit-breaker.json',
  'turn-checkpoints.json',
  'shadow-checkpoints/index.json',
  'shadow-worktrees.json',
  'runtime-wiretap.json',
  'quota-pacer.json',
  'combo-cooldowns.json',
  'floating-hud.json',
];

function isForceRefreshBypass(data) {
  return (
    data?.force === true ||
    data?.refresh === true ||
    data?.force === '1' ||
    data?.force === 'true' ||
    data?.refresh === '1' ||
    data?.refresh === 'true'
  );
}

function getCacheFilesFingerprint(wsDir = '') {
  const cacheDir = getPanelCacheDir();
  const parts = [cacheDir];
  for (const rel of TELEMETRY_CACHE_FILES) {
    try {
      const st = statSync(join(cacheDir, rel));
      parts.push(`${rel}:${st.mtimeMs}:${st.size}:${st.ino || 0}`);
    } catch {
      parts.push(`${rel}:-`);
    }
  }
  if (wsDir && typeof wsDir === 'string') {
    for (const rel of ['GATES.md', '.agentignore', '.agents/pitfalls-ledger.json', '.git/HEAD', 'package.json']) {
      try {
        const st = statSync(join(wsDir, rel));
        parts.push(`ws:${rel}:${st.mtimeMs}:${st.size}:${st.ino || 0}`);
      } catch {
        parts.push(`ws:${rel}:-`);
      }
    }
  }
  return parts.join('|');
}

/**
 * Registers page routes and state/telemetry/sentinel/quota/profile/HUD API routes on `ctx.app`.
 * @param {ReturnType<import('../lib/panel-route-context.mjs').createPanelRouteContext>} ctx
 */
export function registerStateTelemetryRoutes(ctx) {
  const {
    app,
    Response,
    panelDir = DEFAULT_PANEL_DIR,
    pluginRoot = DEFAULT_PLUGIN_ROOT,
    panelLoadedVersion = '4.14.4',
    resolveUpdaterRoot,
    logServerErr,
    logServerInfo,
    hasRequestContext,
    isRouteAuthorized,
    getUiBuildVersion,
    servePanelHtmlPage,
    parseOpenWorkspacesFromRequest,
    parseActiveConversationIdFromRequest,
    resolvePanelWorkspaceFromRequest,
    sharedState,
    composerHandoff,
    createMemoizedSnapshot,
    invalidateReadCaches,
    getStateFileFingerprint,
  } = ctx;

  const resolveReq = typeof ctx.resolveReq === 'function'
    ? ctx.resolveReq
    : (req) => req || getActiveSidecarRequest() || null;

  const pluginJsonPath = join(pluginRoot, 'plugin.json');
  const getPluginVersion = () => {
    try {
      const meta = safeReadJsonSync(pluginJsonPath, null, { selfHeal: false });
      const ver = typeof meta?.version === 'string' ? meta.version.trim() : '';
      if (ver) return ver;
    } catch {}
    return panelLoadedVersion || '4.14.4';
  };

  // Short-TTL memoized read caches (auto-cleared via ctx.invalidateReadCaches)
  const hwLiveCache = createMemoizedSnapshot(
    500,
    ({ lang, stateFp }) => `${lang}|${stateFp}`
  );
  const telemetryCache = createMemoizedSnapshot(
    750,
    ({ wsKey, lang, openKey, cid, handoffKey, secKey, stateFp, cacheFp }) =>
      `${wsKey}|${lang}|${openKey}|${cid}|${handoffKey}|${secKey}|${stateFp}|${cacheFp}`
  );
  const panelSectionsCache = createMemoizedSnapshot(
    750,
    ({ wsKey, lang, secKey, openKey, cid, stateFp, cacheFp }) =>
      `${wsKey}|${lang}|${secKey}|${openKey}|${cid}|${stateFp}|${cacheFp}`
  );

  // ── Page routes (4) ──────────────────────────────────────────────────────────
  app.page('/', servePanelHtmlPage);
  app.page('/graph', servePanelHtmlPage);

  const graphIconPath = join(panelDir, 'graph-icon.svg');

  app.page('/graph-icon.svg', () => {
    let svg = GRAPH_ICON_FALLBACK_SVG;
    try {
      if (existsSync(graphIconPath)) svg = readFileSync(graphIconPath, 'utf-8');
    } catch (err) {
      logServerErr('serve_graph_icon_failed', err);
    }
    return new Response(svg, {
      contentType: 'image/svg+xml; charset=utf-8',
      headers: { 'Cache-Control': 'public, max-age=86400' },
    });
  });

  app.page('/favicon.ico', () => {
    return new Response(FAVICON_SVG, {
      contentType: 'image/svg+xml; charset=utf-8',
      headers: { 'Cache-Control': 'public, max-age=86400' },
    });
  });

  // ── State & Telemetry GET routes (4) ─────────────────────────────────────────
  app.api('/api/state', async (data, req) => {
    if (hasRequestContext(req) && !isRouteAuthorized(req)) return { ok: false, status: 403, error: 'Forbidden origin' };
    let state = loadState();
    const lang = normalizeLang(state?.uiLanguage, 'en');
    try {
      const panelPluginRoot = resolveUpdaterRoot();
      const isDevRepoDefaultState =
        !process.env.TUNNEL_TEST_STATE_PATH &&
        existsSync(join(panelPluginRoot, '.git')) &&
        resolve(resolvePanelStatePath()).toLowerCase() === resolve(STATE_PATH).toLowerCase();
      if (
        process.env.TUNNEL_TEST_ISOLATE_INSTALLED !== '1' &&
        !isDevRepoDefaultState &&
        state.onboardingCompleted === false &&
        state.hardwareProfiled !== true &&
        panelRuntime.hardwareProfilerSync?.ensureHardwareCalibratedOnce
      ) {
        try {
          if (!sharedState.hardwareCalibInFlight) {
            sharedState.hardwareCalibInFlight = Promise.resolve(
              panelRuntime.hardwareProfilerSync.ensureHardwareCalibratedOnce({
                pluginRoot: panelPluginRoot,
                statePath: resolvePanelStatePath(),
              })
            ).finally(() => {
              sharedState.hardwareCalibInFlight = null;
            });
          }
          const cal = await sharedState.hardwareCalibInFlight;
          if (cal?.calibrated && cal.state) {
            state = loadState();
            sharedState.mcpStartupSynced = true;
            invalidateReadCaches();
          }
        } catch (err) {
          logServerErr('hardware_calib_once_failed', err);
        }
      }
      if (
        !sharedState.mcpStartupSynced &&
        !process.env.TUNNEL_TEST_STATE_PATH &&
        process.env.TUNNEL_TEST_ISOLATE_INSTALLED !== '1' &&
        panelRuntime.hardwareProfilerSync?.syncMcpRamBudget
      ) {
        try {
          panelRuntime.hardwareProfilerSync.syncMcpRamBudget(panelPluginRoot, state.ramMaxBudgetMb || 4096, {
            resolveAbsoluteEntry: true,
            gpuEnabled: Boolean(state.gpuEnabled),
          });
          sharedState.mcpStartupSynced = true;
        } catch (err) {
          logServerErr('mcp_startup_sync_failed', err);
        }
      }
      const rawReqRoot = typeof data?.rootDir === 'string' ? data.rootDir.trim() : '';
      const parsedReqRoot = rawReqRoot && rawReqRoot !== '__all__' && rawReqRoot !== '__auto__'
        ? (parseWorkspaceUriToPath(rawReqRoot) || rawReqRoot)
        : '';
      const isAllScope = data?.workspaceScope === 'all' || rawReqRoot === '__all__';
      const isPinned = Boolean(parsedReqRoot && parsedReqRoot !== '__all__' && parsedReqRoot !== '__auto__' && isValidWorkspaceDir(parsedReqRoot));
      const openWorkspaces = parseOpenWorkspacesFromRequest(data, req);
      const activeConversationId = parseActiveConversationIdFromRequest(data, req);
      const hudPack = await safeGetHudAndProgressStatus(state, isPinned ? resolve(parsedReqRoot) : '');
      const autoWs = await resolveActiveWorkspaceForPanel('', {
        taskProgress: hudPack.progress,
        openWorkspaces,
        activeConversationId,
      });
      const activeWs = isPinned ? resolve(parsedReqRoot) : autoWs;
      const cpWs = resolveCheckpointScopeWs(data, activeWs);
      const sec = resolvePanelFetchSections(data, state, { endpoint: 'state' });
      const needHwProfile = sec.all || sec.hw || state.onboardingCompleted === false;
      const telemetry = collectTelemetry(state.compactionTokenThreshold || 120000, { workspaceRoot: activeWs });
      const [checkpoints, turnCheckpoints, shadowWorktrees, wiretapFaults, quotaPacer, circuitBreaker, compaction, pitfalls, bayesian, ramStatusForTelemetry, gpu, hardwareProfile, sentinel, knowledgeSnap, devTools] = await Promise.all([
        sec.checkpoints ? safeListCheckpoints(isAllScope ? 20 : 10, cpWs) : Promise.resolve(undefined),
        sec.checkpoints ? safeListTurnCheckpoints(isAllScope ? 16 : 10, cpWs) : Promise.resolve(undefined),
        sec.checkpoints && state.shadowWorktreeEnabled !== false ? safeListShadowWorktrees(activeWs) : Promise.resolve(undefined),
        safeGetWiretapFaults(activeWs, state),
        safeGetQuotaForecast(state),
        sec.circuit ? safeGetCircuitState(activeWs) : Promise.resolve(undefined),
        sec.compaction
          ? safeCheckCompaction(telemetry.compactionThresholdTokens || state.compactionTokenThreshold || 120000, telemetry)
          : Promise.resolve(undefined),
        sec.pitfalls ? safeListPitfalls(10, activeWs) : Promise.resolve(undefined),
        sec.bayesian ? safeGetBayesianSummary(activeWs) : Promise.resolve(undefined),
        safeGetRamCacheStatus(state),
        sec.hw ? safeGetGpuStatus({ autoStartIfOffline: true }) : Promise.resolve(undefined),
        needHwProfile ? safeGetHardwareProfile(state, false) : Promise.resolve(undefined),
        fetchSentinelPanelStatus(activeWs, state),
        sec.pitfalls ? safeGetKnowledgeSnapshot(activeWs, state) : Promise.resolve(undefined),
        safeGetDevToolsStatus(activeWs, state),
      ]);
      const ramCache = sec.hw ? ramStatusForTelemetry : undefined;
      const knownWorkspaces = await collectKnownWorkspacesForPanel({
        activeWs,
        autoWs,
        openWorkspaces,
        taskProgress: hudPack.progress,
        ramCache: ramStatusForTelemetry,
      });
      const mergedTelemetry = mergeRamSavingsIntoTelemetry(telemetry, ramStatusForTelemetry, { persistSotaLedger: true });
      const roiTimeline = collectRoiTimeline({
        currentTelemetry: mergedTelemetry,
        quotaPacer,
        workspaceRoot: activeWs,
      });
      const skills = sec.skills ? discoverSkills(activeWs) : undefined;
      const cpu = sec.hw ? safeGetCpuStatus(state, ramCache) : undefined;
      const guardPulse = await safeGetGuardPulse(activeWs, state, {
        sentinel,
        wiretapFaults,
        circuitBreaker,
        pitfalls,
        bayesian,
        gpu,
        ramCache,
        shadowWorktrees,
      });
      return {
        state,
        activeWorkspace: activeWs,
        autoWorkspace: autoWs,
        workspaceScope: isAllScope ? 'all' : (isPinned ? 'pinned' : 'auto'),
        knownWorkspaces,
        ...(skills !== undefined ? { skills } : {}),
        projectDetection: detectProjectProfile(activeWs),
        telemetry: mergedTelemetry,
        roiTimeline,
        ...(checkpoints !== undefined ? { checkpoints } : {}),
        ...(turnCheckpoints !== undefined ? { turnCheckpoints } : {}),
        ...(shadowWorktrees !== undefined ? { shadowWorktrees } : {}),
        wiretapFaults,
        quotaPacer,
        ...(circuitBreaker !== undefined ? { circuitBreaker } : {}),
        ...(compaction !== undefined ? { compaction } : {}),
        ...(pitfalls !== undefined ? { pitfalls } : {}),
        ...(knowledgeSnap !== undefined ? { victoryRecipes: knowledgeSnap.recipes, federatedPeers: knowledgeSnap.peers, knowledgeStats: knowledgeSnap.stats } : {}),
        ...(bayesian !== undefined ? { bayesian } : {}),
        ...(ramCache !== undefined ? { ramCache } : {}),
        ...(gpu !== undefined ? { gpu } : {}),
        ...(cpu !== undefined ? { cpu } : {}),
        sentinel,
        guardPulse,
        devTools,
        ...(hardwareProfile !== undefined ? { hardwareProfile } : {}),
        hardwareCeilings: hardwareProfile?.hardwareCeilings || getRuntimeHardwareCeilings(),
        subscriptionCapabilities: getSubscriptionCapabilities(state?.subscriptionTier),
        pricingPhase: getPricingPhaseStatus(),
        floatingHud: hudPack.hud,
        taskProgress: hudPack.progress,
        pluginVersion: getPluginVersion(),
        uiBuildVersion: getUiBuildVersion(),
        debugLogStatus: getDebugLogStatus({ pluginRoot: resolveUpdaterRoot(), state }),
        includedSections: sec.included,
        deferredSections: sec.deferred,
      };
    } catch (err) {
      logServerErr('api_state_get_failed', err, 'error');
      return { ok: false, error: err?.message || pickLang(lang, 'Ошибка загрузки состояния панели', 'Failed to load panel state') };
    }
  }, 'GET');

  app.api('/api/hw-live', async (data, req) => {
    if (hasRequestContext(req) && !isRouteAuthorized(req)) return { ok: false, status: 403, error: 'Forbidden origin' };
    const state = loadState();
    const lang = normalizeLang(state?.uiLanguage, 'en');
    try {
      return await hwLiveCache.get(
        { lang, stateFp: getStateFileFingerprint() },
        () => collectHwLiveFast(state),
        { bypass: isForceRefreshBypass(data) }
      );
    } catch (err) {
      logServerErr('api_hw_live_failed', err);
      return { ok: false, error: err?.message || pickLang(lang, 'Ошибка live-телеметрии железа', 'Failed to collect live hardware telemetry') };
    }
  }, 'GET');

  app.api('/api/telemetry', async (data, req) => {
    if (hasRequestContext(req) && !isRouteAuthorized(req)) return { ok: false, status: 403, error: 'Forbidden origin' };
    const state = loadState();
    const lang = normalizeLang(state?.uiLanguage, 'en');
    try {
      const rawReqRoot = typeof data?.rootDir === 'string' ? data.rootDir.trim() : '';
      const parsedReqRoot = rawReqRoot && rawReqRoot !== '__all__' && rawReqRoot !== '__auto__'
        ? (parseWorkspaceUriToPath(rawReqRoot) || rawReqRoot)
        : '';
      const isAllScope = data?.workspaceScope === 'all' || rawReqRoot === '__all__';
      const isPinned = Boolean(parsedReqRoot && parsedReqRoot !== '__all__' && parsedReqRoot !== '__auto__' && isValidWorkspaceDir(parsedReqRoot));
      const openWorkspaces = parseOpenWorkspacesFromRequest(data, req);
      const activeConversationId = parseActiveConversationIdFromRequest(data, req);
      const sec = resolvePanelFetchSections(data, state, { endpoint: 'telemetry' });
      const wsKey = isPinned
        ? `pinned:${resolve(parsedReqRoot)}`
        : `${isAllScope ? 'all' : 'auto'}:${rawReqRoot}`;
      const handoffActive = composerHandoff.getActive();
      const cacheKeyArg = {
        wsKey,
        lang,
        openKey: openWorkspaces.join('|'),
        cid: activeConversationId,
        handoffKey: `${composerHandoff.getSeq()}:${handoffActive ? 1 : 0}`,
        secKey: Array.isArray(sec?.included) ? sec.included.join(',') : '',
        stateFp: getStateFileFingerprint(),
        cacheFp: getCacheFilesFingerprint(isPinned ? resolve(parsedReqRoot) : ''),
      };
      return await telemetryCache.get(
        cacheKeyArg,
        async () => {
          const hudPack = await safeGetHudAndProgressStatus(state, isPinned ? resolve(parsedReqRoot) : '');
          const autoWs = await resolveActiveWorkspaceForPanel('', {
            taskProgress: hudPack.progress,
            openWorkspaces,
            activeConversationId,
          });
          const activeWs = isPinned ? resolve(parsedReqRoot) : autoWs;
          const telemetry = collectTelemetry(state.compactionTokenThreshold || 120000, { workspaceRoot: activeWs });
          const [circuitBreaker, compaction, ramStatusForTelemetry, gpu, bayesian, sentinel, wiretapFaults, quotaPacer, devTools] = await Promise.all([
            sec.circuit ? safeGetCircuitState(activeWs) : Promise.resolve(undefined),
            sec.compaction
              ? safeCheckCompaction(telemetry.compactionThresholdTokens || state.compactionTokenThreshold || 120000, telemetry)
              : Promise.resolve(undefined),
            safeGetRamCacheStatus(state),
            sec.hw ? safeGetGpuStatus() : Promise.resolve(undefined),
            sec.bayesian ? safeGetBayesianSummary(activeWs) : Promise.resolve(undefined),
            fetchSentinelPanelStatus(activeWs, state),
            safeGetWiretapFaults(activeWs, state),
            safeGetQuotaForecast(state),
            safeGetDevToolsStatus(activeWs, state),
          ]);
          const ramCache = sec.hw ? ramStatusForTelemetry : undefined;
          const knownWorkspaces = await collectKnownWorkspacesForPanel({
            activeWs,
            autoWs,
            openWorkspaces,
            taskProgress: hudPack.progress,
            ramCache: ramStatusForTelemetry,
          });
          const mergedTelemetry = mergeRamSavingsIntoTelemetry(telemetry, ramStatusForTelemetry, { persistSotaLedger: true });
          const roiTimeline = collectRoiTimeline({
            currentTelemetry: mergedTelemetry,
            quotaPacer,
            workspaceRoot: activeWs,
          });
          const cpu = sec.hw ? safeGetCpuStatus(state, ramCache) : undefined;
          const guardPulse = await safeGetGuardPulse(activeWs, state, {
            sentinel,
            wiretapFaults,
            circuitBreaker,
            bayesian,
            gpu,
            ramCache,
          });
          return {
            ok: true,
            activeWorkspace: activeWs,
            autoWorkspace: autoWs,
            workspaceScope: isAllScope ? 'all' : (isPinned ? 'pinned' : 'auto'),
            knownWorkspaces,
            projectDetection: detectProjectProfile(activeWs),
            telemetry: mergedTelemetry,
            roiTimeline,
            wiretapFaults,
            quotaPacer,
            ...(circuitBreaker !== undefined ? { circuitBreaker } : {}),
            ...(compaction !== undefined ? { compaction } : {}),
            ...(ramCache !== undefined ? { ramCache } : {}),
            ...(gpu !== undefined ? { gpu } : {}),
            ...(cpu !== undefined ? { cpu } : {}),
            sentinel,
            guardPulse,
            devTools,
            hardwareCeilings: getRuntimeHardwareCeilings(),
            ...(bayesian !== undefined ? { bayesian } : {}),
            floatingHud: hudPack.hud,
            taskProgress: hudPack.progress,
            composerHandoff: composerHandoff.getActive(),
            pricingPhase: getPricingPhaseStatus(),
            pluginVersion: getPluginVersion(),
            uiBuildVersion: getUiBuildVersion(),
            includedSections: sec.included,
            ts: Date.now(),
          };
        },
        { bypass: isForceRefreshBypass(data) }
      );
    } catch (err) {
      logServerErr('api_telemetry_failed', err);
      return { ok: false, error: err?.message || pickLang(lang, 'Ошибка сбора телеметрии', 'Failed to collect telemetry') };
    }
  }, 'GET');

  app.api('/api/panel-sections', async (data, req) => {
    if (hasRequestContext(req) && !isRouteAuthorized(req)) return { ok: false, status: 403, error: 'Forbidden origin' };
    const state = loadState();
    const lang = normalizeLang(state?.uiLanguage, 'en');
    try {
      const rawReqRoot = typeof data?.rootDir === 'string' ? data.rootDir.trim() : '';
      const isAllScope = data?.workspaceScope === 'all' || rawReqRoot === '__all__';
      const openWorkspaces = parseOpenWorkspacesFromRequest(data, req);
      const activeConversationId = parseActiveConversationIdFromRequest(data, req);
      const sec = resolvePanelFetchSections(data, state, { endpoint: 'sections', defaultNone: true });
      const parsedSecRoot = rawReqRoot && rawReqRoot !== '__all__' && rawReqRoot !== '__auto__'
        ? (parseWorkspaceUriToPath(rawReqRoot) || rawReqRoot)
        : '';
      const secWsHint = parsedSecRoot && isValidWorkspaceDir(parsedSecRoot) ? resolve(parsedSecRoot) : '';
      const cacheKeyArg = {
        wsKey: `${isAllScope ? 'all' : 'scoped'}:${rawReqRoot}`,
        lang,
        secKey: Array.isArray(sec?.included) ? sec.included.join(',') : '',
        openKey: openWorkspaces.join('|'),
        cid: activeConversationId,
        stateFp: getStateFileFingerprint(),
        cacheFp: getCacheFilesFingerprint(secWsHint),
      };
      return await panelSectionsCache.get(
        cacheKeyArg,
        async () => {
          const activeWs = await resolvePanelWorkspaceFromRequest(data, req, {
            openWorkspaces,
            activeConversationId,
          });
          const cpWs = resolveCheckpointScopeWs(data, activeWs);
          const telemetry = (sec.compaction || sec.swarm)
            ? collectTelemetry(state.compactionTokenThreshold || 120000, { workspaceRoot: activeWs })
            : undefined;
          const [checkpoints, turnCheckpoints, shadowWorktrees, circuitBreaker, compaction, pitfalls, bayesian, ramCache, gpu, hardwareProfile, sentinel, knowledgeSnap] = await Promise.all([
            sec.checkpoints ? safeListCheckpoints(isAllScope ? 20 : 10, cpWs) : Promise.resolve(undefined),
            sec.checkpoints ? safeListTurnCheckpoints(isAllScope ? 16 : 10, cpWs) : Promise.resolve(undefined),
            sec.checkpoints && state.shadowWorktreeEnabled !== false ? safeListShadowWorktrees(activeWs) : Promise.resolve(undefined),
            sec.circuit ? safeGetCircuitState(activeWs) : Promise.resolve(undefined),
            sec.compaction && telemetry
              ? safeCheckCompaction(telemetry.compactionThresholdTokens || state.compactionTokenThreshold || 120000, telemetry)
              : Promise.resolve(undefined),
            sec.pitfalls ? safeListPitfalls(10, activeWs) : Promise.resolve(undefined),
            sec.bayesian ? safeGetBayesianSummary(activeWs) : Promise.resolve(undefined),
            sec.hw ? safeGetRamCacheStatus(state) : Promise.resolve(undefined),
            sec.hw ? safeGetGpuStatus({ autoStartIfOffline: true }) : Promise.resolve(undefined),
            sec.hw ? safeGetHardwareProfile(state, false) : Promise.resolve(undefined),
            sec.hw ? fetchSentinelPanelStatus(activeWs, state) : Promise.resolve(undefined),
            sec.pitfalls ? safeGetKnowledgeSnapshot(activeWs, state) : Promise.resolve(undefined),
          ]);
          const skills = sec.skills ? discoverSkills(activeWs) : undefined;
          const cpu = sec.hw ? safeGetCpuStatus(state, ramCache) : undefined;
          return {
            ok: true,
            includedSections: sec.included,
            ...(sec.swarm && telemetry ? { telemetry } : {}),
            ...(skills !== undefined ? { skills } : {}),
            ...(checkpoints !== undefined ? { checkpoints } : {}),
            ...(turnCheckpoints !== undefined ? { turnCheckpoints } : {}),
            ...(shadowWorktrees !== undefined ? { shadowWorktrees } : {}),
            ...(circuitBreaker !== undefined ? { circuitBreaker } : {}),
            ...(compaction !== undefined ? { compaction } : {}),
            ...(pitfalls !== undefined ? { pitfalls } : {}),
            ...(knowledgeSnap !== undefined ? { victoryRecipes: knowledgeSnap.recipes, federatedPeers: knowledgeSnap.peers, knowledgeStats: knowledgeSnap.stats } : {}),
            ...(bayesian !== undefined ? { bayesian } : {}),
            ...(ramCache !== undefined ? { ramCache } : {}),
            ...(gpu !== undefined ? { gpu } : {}),
            ...(cpu !== undefined ? { cpu } : {}),
            ...(sentinel !== undefined ? { sentinel } : {}),
            ...(hardwareProfile !== undefined ? { hardwareProfile } : {}),
            ...(hardwareProfile?.hardwareCeilings ? { hardwareCeilings: hardwareProfile.hardwareCeilings } : {}),
            ts: Date.now(),
          };
        },
        { bypass: isForceRefreshBypass(data) }
      );
    } catch (err) {
      logServerErr('api_panel_sections_failed', err);
      return { ok: false, error: err?.message || pickLang(lang, 'Ошибка загрузки секций панели', 'Failed to load panel sections') };
    }
  }, 'GET');

  // ── State update POST routes (2) ─────────────────────────────────────────────
  const handleStateUpdate = async (data, req) => {
    const activeReq = resolveReq(req);
    if (!isRouteAuthorized(activeReq)) {
      return { ok: false, status: 403, error: 'Forbidden origin' };
    }
    const prevState = loadState();
    const prevChatModel = typeof prevState?.gpuChatModel === 'string' ? prevState.gpuChatModel.trim() : '';
    const prevEmbedModel = typeof prevState?.gpuEmbedModel === 'string' ? prevState.gpuEmbedModel.trim() : '';
    const lang = normalizeLang(prevState?.uiLanguage, 'en');
    try {
      let next = saveState(data);
      invalidateReadCaches();
      const rawReqRoot = typeof data?.rootDir === 'string' ? data.rootDir.trim() : '';
      const isFastUpdate =
        data?.fast === '1' ||
        data?.fast === true ||
        data?.fast === 'true' ||
        String(activeReq?.headers?.['x-panel-fast-update'] || '') === '1';
      const canUseFastPath = Boolean(
        isFastUpdate &&
        !data?.skillModes &&
        !data?.replaceSkillModes
      );
      const patchKeys = data && typeof data === 'object' ? Object.keys(data) : [];
      if (patchKeys.length > 0) {
        logServerInfo('state_updated', 'Panel state updated', { keys: patchKeys.slice(0, 20), fast: canUseFastPath });
      }
      const hasGpuPatch = patchKeys.some((k) => k.startsWith('gpu'));
      const touchesVramOrModel = Boolean(
        data &&
        typeof data === 'object' &&
        (
          Object.hasOwn(data, 'gpuMaxVramMb') ||
          Object.hasOwn(data, 'gpuChatModel') ||
          Object.hasOwn(data, 'gpuEmbedModel') ||
          Object.hasOwn(data, 'gpuEnabled')
        )
      );
      let capEnforcement = null;
      if (touchesVramOrModel && process.env.TUNNEL_TEST_ISOLATE_INSTALLED !== '1') {
        sharedState.gpuVramPatchSeq = (Number(sharedState.gpuVramPatchSeq) || 0) + 1;
        const myVramSeq = sharedState.gpuVramPatchSeq;
        try {
          const gpuMod = await getLocalGpuMod();
          if (next.gpuEnabled === false) {
            if (myVramSeq === sharedState.gpuVramPatchSeq && gpuMod?.unloadAllModels) {
              await gpuMod.unloadAllModels().catch(() => {});
            }
          } else if (
            Object.hasOwn(data, 'gpuMaxVramMb') ||
            Object.hasOwn(data, 'gpuChatModel') ||
            Object.hasOwn(data, 'gpuEmbedModel')
          ) {
            if (
              Object.hasOwn(data, 'gpuMaxVramMb') &&
              gpuMod?.selectBestInstalledPairForCap &&
              (!Object.hasOwn(data, 'gpuChatModel') || !Object.hasOwn(data, 'gpuEmbedModel'))
            ) {
              const preSnap = gpuMod.getGpuStatusSnapshot
                ? await gpuMod.getGpuStatusSnapshot({ force: true }).catch(() => null)
                : null;
              if (myVramSeq === sharedState.gpuVramPatchSeq) {
                const bestPair = gpuMod.selectBestInstalledPairForCap({
                  capMb: next.gpuMaxVramMb,
                  tagModels: preSnap?.ollama?.downloadedModels || null,
                  loadedModels: preSnap?.ollama?.loadedModels || [],
                  hw: preSnap?.hardware || null,
                  embedDisabled: isGpuModelDisabled(next.gpuEmbedModel),
                });
                const pairPatch = {};
                if (
                  !Object.hasOwn(data, 'gpuChatModel') &&
                  !isGpuModelDisabled(next.gpuChatModel) &&
                  bestPair?.gpuChatModel &&
                  bestPair.gpuChatModel !== next.gpuChatModel
                ) {
                  pairPatch.gpuChatModel = bestPair.gpuChatModel;
                }
                if (
                  !Object.hasOwn(data, 'gpuEmbedModel') &&
                  !isGpuModelDisabled(next.gpuEmbedModel) &&
                  bestPair?.gpuEmbedModel &&
                  bestPair.gpuEmbedModel !== next.gpuEmbedModel
                ) {
                  pairPatch.gpuEmbedModel = bestPair.gpuEmbedModel;
                }
                if (!Object.hasOwn(data, 'gpuContextTokens') && bestPair?.gpuContextTokens && bestPair.gpuContextTokens !== next.gpuContextTokens) {
                  pairPatch.gpuContextTokens = bestPair.gpuContextTokens;
                }
                if (Object.keys(pairPatch).length > 0) {
                  next = saveState(pairPatch);
                }
              }
            }
            const chatNowDisabled = isGpuModelDisabled(next.gpuChatModel);
            const embedNowDisabled = isGpuModelDisabled(next.gpuEmbedModel);
            const chatJustDisabled =
              Object.hasOwn(data, 'gpuChatModel') &&
              chatNowDisabled &&
              Boolean(prevChatModel) &&
              !isGpuModelDisabled(prevChatModel);
            const embedJustDisabled =
              Object.hasOwn(data, 'gpuEmbedModel') &&
              embedNowDisabled &&
              Boolean(prevEmbedModel) &&
              !isGpuModelDisabled(prevEmbedModel);
            const forceUnloadModels = [];
            if (chatJustDisabled) forceUnloadModels.push(prevChatModel);
            if (embedJustDisabled) forceUnloadModels.push(prevEmbedModel);
            if (myVramSeq === sharedState.gpuVramPatchSeq && (chatNowDisabled || embedNowDisabled || chatJustDisabled || embedJustDisabled)) {
              // Preempt active background GPU tasks before evicting disabled models so nothing reloads them
              gpuMod?.preemptBackgroundGpuWork?.('gpu_model_disabled');
            }
            if (myVramSeq === sharedState.gpuVramPatchSeq && gpuMod?.enforceVramCapInOllama) {
              capEnforcement = await gpuMod.enforceVramCapInOllama({ cfgOverride: next, forceUnloadModels }).catch(() => null);
              if (
                myVramSeq === sharedState.gpuVramPatchSeq &&
                chatNowDisabled &&
                embedNowDisabled &&
                typeof gpuMod?.unloadAllModels === 'function' &&
                (!capEnforcement || (Array.isArray(capEnforcement.kept) && capEnforcement.kept.length > 0))
              ) {
                await gpuMod.unloadAllModels().catch(() => {});
              }
              if (
                myVramSeq === sharedState.gpuVramPatchSeq &&
                Object.hasOwn(data, 'gpuMaxVramMb') &&
                !Object.hasOwn(data, 'gpuChatModel') &&
                !isGpuModelDisabled(next.gpuChatModel) &&
                capEnforcement?.vramFit &&
                !capEnforcement.vramFit.selectedChatFits &&
                capEnforcement.vramFit.bestFallbackChatModel
              ) {
                next = saveState({ gpuChatModel: capEnforcement.vramFit.bestFallbackChatModel });
              }
            } else if (
              myVramSeq === sharedState.gpuVramPatchSeq &&
              chatNowDisabled &&
              embedNowDisabled &&
              typeof gpuMod?.unloadAllModels === 'function'
            ) {
              await gpuMod.unloadAllModels().catch(() => {});
            }
          }
        } catch (err) {
          logServerErr('gpu_vram_enforce_failed', err);
        }
        invalidateGpuStatusPanelCache();
        invalidateReadCaches();
      } else if (hasGpuPatch) {
        invalidateGpuStatusPanelCache();
      }
      const hasSentinelPatch = patchKeys.some((k) => k.startsWith('sentinel')) || Boolean(data && typeof data === 'object' && Object.hasOwn(data, 'hookProfile'));
      if (hasSentinelPatch) {
        invalidateSentinelPanelCache();
      }
      const touchesEnvDoctorSettings = Boolean(
        data &&
        typeof data === 'object' &&
        (
          Object.hasOwn(data, 'gpuEnabled') ||
          Object.hasOwn(data, 'gpuMaxVramMb') ||
          Object.hasOwn(data, 'gpuChatModel') ||
          Object.hasOwn(data, 'gpuEmbedModel') ||
          Object.hasOwn(data, 'ramCacheEnabled') ||
          Object.hasOwn(data, 'ramMaxBudgetMb') ||
          Object.hasOwn(data, 'shadowWorktreeEnabled')
        )
      );
      if (touchesEnvDoctorSettings) {
        invalidateGuardPulseCache('', ['env']);
      }
      if (
        process.env.TUNNEL_TEST_ISOLATE_INSTALLED !== '1' &&
        data &&
        typeof data === 'object' &&
        (
          Object.hasOwn(data, 'ramCacheEnabled') ||
          Object.hasOwn(data, 'ramMaxBudgetMb') ||
          Object.hasOwn(data, 'hookProfile') ||
          Object.hasOwn(data, 'lspBridgeEnabled')
        )
      ) {
        await Promise.all(readRamDaemonCandidates().map((c) => querySingleRamDaemon(c))).catch(() => {});
      }

      const hasDevToolsPatch = patchKeys.some(
        (k) => k === 'lspBridgeEnabled' || k === 'selfVerify' || k === 'testImpactVerify' || k === 'hookProfile'
      );

      if (canUseFastPath) {
        const hasRamOrCpuPatch = patchKeys.some(
          (k) => k.startsWith('ram') || k.startsWith('cpu') || k === 'hookProfile' || k === 'lspBridgeEnabled'
        );
        const hasCompactionPatch = Boolean(data && typeof data === 'object' && Object.hasOwn(data, 'compactionTokenThreshold'));
        const activeWsFast = (hasSentinelPatch || hasCompactionPatch || hasDevToolsPatch)
          ? await resolvePanelWorkspaceFromRequest(data, req)
          : '';
        const [gpu, sentinel, ramCache, compactionFast, devToolsFast] = await Promise.all([
          hasGpuPatch ? safeGetGpuStatus({ force: true }) : Promise.resolve(undefined),
          hasSentinelPatch
            ? fetchSentinelPanelStatus(activeWsFast, next, { force: true })
            : Promise.resolve(undefined),
          hasRamOrCpuPatch ? safeGetRamCacheStatus(next) : Promise.resolve(undefined),
          hasCompactionPatch
            ? (() => {
                const fastTel = collectTelemetry(next.compactionTokenThreshold || 120000, { workspaceRoot: activeWsFast });
                return safeCheckCompaction(fastTel.compactionThresholdTokens || next.compactionTokenThreshold || 120000, fastTel);
              })()
            : Promise.resolve(undefined),
          hasDevToolsPatch ? safeGetDevToolsStatus(activeWsFast, next) : Promise.resolve(undefined),
        ]);
        const cpu = hasRamOrCpuPatch ? safeGetCpuStatus(next, ramCache) : undefined;
        return {
          ok: true,
          fast: true,
          state: next,
          ...(gpu !== undefined ? { gpu } : {}),
          ...(capEnforcement ? { capEnforcement } : {}),
          ...(sentinel !== undefined ? { sentinel } : {}),
          ...(ramCache !== undefined ? { ramCache } : {}),
          ...(cpu !== undefined ? { cpu } : {}),
          ...(compactionFast !== undefined ? { compaction: compactionFast } : {}),
          ...(devToolsFast !== undefined ? { devTools: devToolsFast } : {}),
          subscriptionCapabilities: getSubscriptionCapabilities(next?.subscriptionTier),
          pluginVersion: getPluginVersion(),
          uiBuildVersion: getUiBuildVersion(),
        };
      }

      const isAllScope = data?.workspaceScope === 'all' || rawReqRoot === '__all__';
      const parsedReqRoot = rawReqRoot && rawReqRoot !== '__all__' && rawReqRoot !== '__auto__'
        ? (parseWorkspaceUriToPath(rawReqRoot) || rawReqRoot)
        : '';
      const isPinned = Boolean(parsedReqRoot && parsedReqRoot !== '__all__' && parsedReqRoot !== '__auto__' && isValidWorkspaceDir(parsedReqRoot));
      const openWorkspaces = parseOpenWorkspacesFromRequest(data, req);
      const activeConversationId = parseActiveConversationIdFromRequest(data, req);
      const autoWs = await resolveActiveWorkspaceForPanel('', { openWorkspaces, activeConversationId });
      const activeWs = isPinned ? resolve(parsedReqRoot) : autoWs;
      const cpWs = resolveCheckpointScopeWs(data, activeWs);
      const telemetry = collectTelemetry(next.compactionTokenThreshold || 120000, { workspaceRoot: activeWs });
      const [checkpoints, turnCheckpoints, shadowWorktrees, wiretapFaults, quotaPacer, circuitBreaker, compaction, pitfalls, bayesian, ramCache, gpu, hardwareProfile, hudPack, sentinel, knowledgeSnap, devTools] = await Promise.all([
        safeListCheckpoints(isAllScope ? 20 : 10, cpWs),
        safeListTurnCheckpoints(isAllScope ? 16 : 10, cpWs),
        next.shadowWorktreeEnabled !== false ? safeListShadowWorktrees(activeWs) : Promise.resolve([]),
        safeGetWiretapFaults(activeWs, next),
        safeGetQuotaForecast(next),
        safeGetCircuitState(activeWs),
        safeCheckCompaction(telemetry.compactionThresholdTokens || next.compactionTokenThreshold || 120000, telemetry),
        safeListPitfalls(10, activeWs),
        safeGetBayesianSummary(activeWs),
        safeGetRamCacheStatus(next),
        safeGetGpuStatus({ force: hasGpuPatch }),
        safeGetHardwareProfile(next, false),
        safeGetHudAndProgressStatus(next, activeWs),
        fetchSentinelPanelStatus(activeWs, next, { force: hasSentinelPatch }),
        safeGetKnowledgeSnapshot(activeWs, next),
        safeGetDevToolsStatus(activeWs, next),
      ]);
      const knownWorkspaces = await collectKnownWorkspacesForPanel({
        activeWs,
        autoWs,
        openWorkspaces,
        taskProgress: hudPack.progress,
        ramCache,
      });
      const mergedTelemetry = mergeRamSavingsIntoTelemetry(telemetry, ramCache, { persistSotaLedger: true });
      const roiTimeline = collectRoiTimeline({
        currentTelemetry: mergedTelemetry,
        quotaPacer,
        workspaceRoot: activeWs,
      });
      const guardPulse = await safeGetGuardPulse(activeWs, next, {
        sentinel,
        wiretapFaults,
        circuitBreaker,
        pitfalls,
        bayesian,
        gpu,
        ramCache,
        shadowWorktrees,
      });
      return {
        state: next,
        activeWorkspace: activeWs,
        autoWorkspace: autoWs,
        workspaceScope: isAllScope ? 'all' : (isPinned ? 'pinned' : 'auto'),
        knownWorkspaces,
        skills: discoverSkills(activeWs),
        projectDetection: detectProjectProfile(activeWs),
        telemetry: mergedTelemetry,
        roiTimeline,
        checkpoints,
        turnCheckpoints,
        shadowWorktrees,
        wiretapFaults,
        quotaPacer,
        circuitBreaker,
        compaction,
        pitfalls,
        victoryRecipes: knowledgeSnap.recipes,
        federatedPeers: knowledgeSnap.peers,
        knowledgeStats: knowledgeSnap.stats,
        bayesian,
        ramCache,
        gpu,
        capEnforcement,
        cpu: safeGetCpuStatus(next, ramCache),
        sentinel,
        guardPulse,
        devTools,
        hardwareProfile,
        hardwareCeilings: hardwareProfile?.hardwareCeilings || getRuntimeHardwareCeilings(),
        subscriptionCapabilities: getSubscriptionCapabilities(next?.subscriptionTier),
        floatingHud: hudPack.hud,
        taskProgress: hudPack.progress,
        debugLogStatus: getDebugLogStatus({ pluginRoot: resolveUpdaterRoot(), state: next }),
        pricingPhase: getPricingPhaseStatus(),
        pluginVersion: getPluginVersion(),
        uiBuildVersion: getUiBuildVersion(),
      };
    } catch (err) {
      logServerErr('api_state_post_failed', err, 'error');
      return { ok: false, error: err?.message || pickLang(lang, 'Ошибка обновления настроек панели', 'Failed to update panel settings') };
    }
  };

  app.api('/api/state', handleStateUpdate, 'POST');
  app.api('/api/update', handleStateUpdate, 'POST');

  // ── Sentinel, Quota, Profile Backup & HUD POST routes (4) ────────────────────
  app.api('/api/sentinel', async (data, req) => {
    if (!isRouteAuthorized(req)) return { ok: false, status: 403, error: 'Forbidden origin' };
    try {
      invalidateSentinelPanelCache();
      invalidateReadCaches();
      const wsRoot = await resolvePanelWorkspaceFromRequest(data, req);
      const curState = loadState();
      const ALLOWED_SENTINEL_ACTIONS = new Set(['run_now', 'clear_findings', 'speculative_warm', 'preempt', 'prepare_commit']);
      const ALLOWED_SENTINEL_MODES = new Set(['all', 'shadow_guard', 'bugbot', 'symbol_cards', 'shadow_tests', 'sleep_consolidator']);
      const rawAction = typeof data?.action === 'string' ? data.action.trim() : 'run_now';
      const rawMode = typeof data?.mode === 'string' ? data.mode.trim() : 'all';
      const actionPayload = {
        action: ALLOWED_SENTINEL_ACTIONS.has(rawAction) ? rawAction : 'run_now',
        mode: ALLOWED_SENTINEL_MODES.has(rawMode) ? rawMode : 'all',
        query: typeof data?.query === 'string' ? data.query.slice(0, 600) : '',
        force: Boolean(data?.force),
        wsPath: wsRoot,
        cfgOverride: curState,
        lang: normalizeLang(curState?.uiLanguage, 'en'),
      };
      const daemonRes = process.env.TUNNEL_TEST_ISOLATE_INSTALLED === '1'
        ? null
        : await postRamDaemonJson('/sentinel/action', actionPayload, 25000);
      if (daemonRes && daemonRes.ok) {
        const normalized = normalizeSentinelSnapshotPayload(daemonRes, curState);
        writeSentinelPanelCache(wsRoot, curState, normalized);
        invalidateReadCaches();
        return { ok: true, sentinel: normalized, ...(daemonRes.preCommit ? { preCommit: daemonRes.preCommit } : {}) };
      }

      const sentinelMod = await getBackgroundSentinelMod();
      let res = null;
      if (sentinelMod?.sentinel && typeof sentinelMod.sentinel.runAction === 'function') {
        res = await sentinelMod.sentinel.runAction(actionPayload);
      } else if (typeof sentinelMod?.runAction === 'function') {
        res = await sentinelMod.runAction(actionPayload);
      } else if (typeof sentinelMod?.runSentinelAction === 'function') {
        res = await sentinelMod.runSentinelAction(actionPayload);
      } else if (sentinelMod?.default && typeof sentinelMod.default.runAction === 'function') {
        res = await sentinelMod.default.runAction(actionPayload);
      }
      if (res) {
        const normalized = normalizeSentinelSnapshotPayload(res, curState);
        writeSentinelPanelCache(wsRoot, curState, normalized);
        invalidateReadCaches();
        return { ok: true, sentinel: normalized, ...(res.preCommit ? { preCommit: res.preCommit } : {}) };
      }

      const fallback = await fetchSentinelPanelStatus(wsRoot, curState, { force: true });
      invalidateReadCaches();
      return { ok: true, sentinel: fallback };
    } catch (err) {
      logServerErr('api_sentinel_failed', err);
      const lang = normalizeLang(loadState()?.uiLanguage, 'en');
      return { ok: false, error: err?.message || pickLang(lang, 'Ошибка выполнения Фонового Дозора', 'Background Sentinel execution failed') };
    }
  }, 'POST');

  app.api('/api/quota/reset-cooldowns', async (_data, req) => {
    if (!isRouteAuthorized(req)) return { ok: false, status: 403, error: 'Forbidden origin' };
    const lang = normalizeLang(loadState()?.uiLanguage, 'en');
    try {
      const { clearExpiredComboCooldowns } = await import('../../../core/quota-pacer.mjs');
      const cleared = clearExpiredComboCooldowns({ resetAll: true });
      invalidateReadCaches();
      const quotaPacer = await safeGetQuotaForecast(loadState());
      return { ok: true, cleared, quotaPacer };
    } catch (err) {
      logServerErr('api_quota_reset_cooldowns_failed', err);
      return { ok: false, error: err?.message || pickLang(lang, 'Ошибка сброса пауз Combo', 'Failed to reset Combo cooldowns') };
    }
  }, 'POST');

  app.api('/api/profile-backup', async (data, req) => {
    if (!isRouteAuthorized(req)) return { ok: false, status: 403, error: 'Forbidden origin' };
    try {
      const cli = await import('../../../core/router-cli.mjs');
      const panelStatePath = resolvePanelStatePath();
      if (data?.action === 'restore') {
        const res = cli.restoreRouterProfile('', { statePath: panelStatePath });
        if (res?.ok) {
          invalidateGpuStatusPanelCache();
          invalidateSentinelPanelCache();
          invalidateGuardPulseCache('', ['env', 'fast']);
          invalidateReadCaches();
          if (panelRuntime?.discoverSkillsCache) {
            panelRuntime.discoverSkillsCache.ts = 0;
          }
          const restored = loadState();
          if (
            !process.env.TUNNEL_TEST_STATE_PATH &&
            process.env.TUNNEL_TEST_ISOLATE_INSTALLED !== '1' &&
            panelRuntime.hardwareProfilerSync?.syncMcpRamBudget
          ) {
            const localRoot = resolveUpdaterRoot();
            const installedRoot = join(homedir(), '.gemini', 'config', 'plugins', 'antigravity-model-router');
            try {
              panelRuntime.hardwareProfilerSync.syncMcpRamBudget(localRoot, restored.ramMaxBudgetMb || 4096, {
                gpuEnabled: Boolean(restored.gpuEnabled),
              });
            } catch (syncErr) {
              logServerErr('profile_restore_mcp_sync_local_failed', syncErr);
            }
            try {
              if (
                resolve(installedRoot).toLowerCase() !== resolve(localRoot).toLowerCase() &&
                existsSync(installedRoot)
              ) {
                panelRuntime.hardwareProfilerSync.syncMcpRamBudget(installedRoot, restored.ramMaxBudgetMb || 4096, {
                  resolveAbsoluteEntry: true,
                  gpuEnabled: Boolean(restored.gpuEnabled),
                });
              }
            } catch (syncErr) {
              logServerErr('profile_restore_mcp_sync_installed_failed', syncErr);
            }
          }
          return { ...res, state: restored };
        }
        return res;
      }
      return cli.backupRouterProfile('', { statePath: panelStatePath });
    } catch (err) {
      logServerErr('api_profile_backup_failed', err);
      return { ok: false, error: err?.message || String(err || 'Profile backup failed') };
    }
  }, 'POST');

  app.api('/api/hud', async (data, req) => {
    if (!isRouteAuthorized(req)) return { ok: false, status: 403, error: 'Forbidden origin' };
    const lang = normalizeLang(loadState()?.uiLanguage, 'en');
    try {
      const [hudMod, progMod] = await Promise.all([getFloatingHudMod(), getTaskProgressMod()]);
      if (!progMod) return { ok: false, error: pickLang(lang, 'Модуль прогресса задач недоступен', 'Task progress module unavailable') };
      const action = String(data?.action || 'status');
      // External Floating HUD window is permanently disabled: always ensure it stays stopped
      if (hudMod?.stopFloatingHud) {
        hudMod.stopFloatingHud();
      }
      if (action === 'demo') {
        const progress = progMod.setExplicitTaskProgress({
          currentStep: 2,
          totalSteps: 4,
          percent: 55,
          stepTitle: pickLang(lang, 'Демо-прогресс в панели', 'Demo progress in panel'),
          status: 'running',
        });
        invalidateReadCaches();
        return { ok: true, floatingHud: { running: false, enabled: false }, taskProgress: progress };
      }
      if (action === 'start' || action === 'stop') {
        const next = saveState({ floatingHudEnabled: false });
        invalidateReadCaches();
        return { ok: true, state: next, floatingHud: { running: false, enabled: false }, taskProgress: progMod.getTaskProgressSnapshot() };
      }
      if (action === 'reset_stale' || action === 'dismiss_chat') {
        const progress = typeof progMod.dismissStaleChats === 'function'
          ? progMod.dismissStaleChats({
              conversationId: typeof data?.conversationId === 'string' ? data.conversationId : '',
              workspaceRoot: typeof data?.workspaceRoot === 'string' ? data.workspaceRoot : '',
            })
          : progMod.resetTaskProgress();
        invalidateReadCaches();
        return { ok: true, floatingHud: { running: false, enabled: false }, taskProgress: progress };
      }
      if (action === 'set_progress') {
        const progress = progMod.setExplicitTaskProgress({
          currentStep: data?.currentStep,
          totalSteps: data?.totalSteps,
          percent: data?.percent,
          stepTitle: data?.stepTitle,
          status: data?.status,
          steps: data?.steps,
        });
        invalidateReadCaches();
        return { ok: true, floatingHud: { running: false, enabled: false }, taskProgress: progress };
      }
      return { ok: true, floatingHud: { running: false, enabled: false }, taskProgress: progMod.getTaskProgressSnapshot() };
    } catch (err) {
      logServerErr('api_hud_failed', err);
      return { ok: false, error: err?.message || pickLang(lang, 'Ошибка HUD-прогресса', 'HUD operation failed') };
    }
  }, 'POST');
}
