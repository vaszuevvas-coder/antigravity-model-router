/**
 * @file project-graph.mjs
 * @description Architecture graph, interactive project-graph, git diff/churn,
 * AST symbols, semantic search, standalone graph window, and workspace routes.
 */

import { execFile, spawn } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync } from 'node:fs';
import { join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { normalizeLang, pickLang } from '../../../core/i18n.mjs';
import {
  aggregateSemanticGraphHits,
  buildFileSymbolGraphPayload,
  buildProjectGraphPayload,
  isGraphWorktreeFile,
  parseGitChurnOutput,
} from '../../../core/project-graph-builder.mjs';
import { isValidWorkspaceDir } from '../lib/panel-security.mjs';
import {
  isEphemeralPanelCandidatePath,
  loadState,
  postRamDaemonJson,
} from '../lib/panel-state-skills.mjs';
import {
  discoverUserProjectsForGraph,
  parseWorkspaceUriToPath,
  resolveActiveWorkspaceForPanel,
  safeGetBayesianSummary,
  safeGetHudAndProgressStatus,
  safeGetRamCacheStatus,
} from '../lib/panel-telemetry-collectors.mjs';

const execFileAsync = promisify(execFile);

const FALLBACK_GRAPH_TTL_MS = 30_000;
const GIT_DIFF_TTL_MS = 15_000;
const GIT_CHURN_TTL_MS = 60_000;
const MAX_GRAPH_AUX_CACHE = 64;
const MAX_GRAPH_AUTH_CODES = 16;
const GRAPH_AUTH_CODE_TTL_MS = 30_000;

function setBoundedCacheEntry(cacheMap, key, value, maxEntries = MAX_GRAPH_AUX_CACHE) {
  if (!cacheMap || !key) return;
  if (cacheMap.has(key)) cacheMap.delete(key);
  cacheMap.set(key, value);
  while (cacheMap.size > maxEntries) {
    const oldestKey = cacheMap.keys().next().value;
    if (oldestKey === undefined) break;
    cacheMap.delete(oldestKey);
  }
}

function shouldBypassHostDaemonForGraph(wsPath) {
  return process.env.TUNNEL_TEST_ISOLATE_INSTALLED === '1' || isEphemeralPanelCandidatePath(wsPath);
}

async function loadFragileFileMap(activeWs) {
  const fragileMap = new Map();
  try {
    const bayesianSummary = await safeGetBayesianSummary(activeWs);
    const fList = Array.isArray(bayesianSummary?.fragileFiles) ? bayesianSummary.fragileFiles : [];
    for (const f of fList) {
      if (f?.file) {
        const normFile = String(f.file).replace(/\\/g, '/');
        fragileMap.set(normFile, {
          reliabilityPercent: Number(f.reliabilityPercent ?? 100),
          runs: Number(f.runs || 0),
          failures: Number(f.failures || 0),
        });
      }
    }
  } catch {}
  return fragileMap;
}

function unquoteGitPath(rawPath = '') {
  let p = String(rawPath || '').trim();
  if (p.startsWith('"') && p.endsWith('"') && p.length >= 2) {
    p = p.slice(1, -1).replace(/\\"/g, '"').replace(/\\\\/g, '\\');
  }
  return p.replace(/\\/g, '/').replace(/^\.\//, '');
}

function findStandaloneBrowserExecutable() {
  const candidates = process.platform === 'win32'
    ? [
        process.env['ProgramFiles(x86)'] ? join(process.env['ProgramFiles(x86)'], 'Microsoft', 'Edge', 'Application', 'msedge.exe') : '',
        process.env.ProgramFiles ? join(process.env.ProgramFiles, 'Microsoft', 'Edge', 'Application', 'msedge.exe') : '',
        process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, 'Microsoft', 'Edge', 'Application', 'msedge.exe') : '',
        process.env.ProgramFiles ? join(process.env.ProgramFiles, 'Google', 'Chrome', 'Application', 'chrome.exe') : '',
        process.env['ProgramFiles(x86)'] ? join(process.env['ProgramFiles(x86)'], 'Google', 'Chrome', 'Application', 'chrome.exe') : '',
        process.env.LOCALAPPDATA ? join(process.env.LOCALAPPDATA, 'Google', 'Chrome', 'Application', 'chrome.exe') : '',
      ]
    : process.platform === 'darwin'
      ? [
          '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
          '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
          '/Applications/Chromium.app/Contents/MacOS/Chromium',
        ]
      : [
          '/usr/bin/google-chrome',
          '/usr/bin/chromium',
          '/usr/bin/chromium-browser',
          '/usr/bin/microsoft-edge',
        ];
  for (const exe of candidates) {
    if (exe && existsSync(exe)) return exe;
  }
  return '';
}

/**
 * Registers all architecture graph and interactive project-graph API routes on the sidecar app.
 * @param {ReturnType<import('../lib/panel-route-context.mjs').createPanelRouteContext>} ctx
 */
export function registerProjectGraphRoutes(ctx) {
  const {
    app,
    options = {},
    logServerErr,
    resolveReq,
    hasRequestContext,
    isRouteAuthorized,
    getActiveHttpServer = () => null,
    parseOpenWorkspacesFromRequest,
    parseActiveConversationIdFromRequest = () => '',
    resolvePanelWorkspaceFromRequest,
    openNativeFolderPicker,
    registerCleanup,
  } = ctx;

  app.api('/api/graph', async (data, req) => {
    if (hasRequestContext(req) && !isRouteAuthorized(req)) return { ok: false, status: 403, error: 'Forbidden origin' };
    const lang = normalizeLang(loadState()?.uiLanguage, 'en');
    try {
      const activeWs = await resolvePanelWorkspaceFromRequest(data, req);
      const { RamMemoryEngine } = await import('../../../core/ram-memory-engine.mjs');
      const { computeCacheWarmthStatus } = await import('../../../core/quota-pacer.mjs');
      const { getSessionReuseSummary, getSessionVerificationFreshness } = await import('../../../core/completion-gates.mjs');
      const tmpEngine = new RamMemoryEngine({ budgetMb: 256, startWatcher: false });
      let graphReport = null;
      try {
        graphReport = tmpEngine.queryKnowledgeGraph(activeWs, {
          mode: 'report',
          maxClusters: 8,
          maxGodNodes: 6,
          startWatcher: false,
        });
      } finally {
        tmpEngine.evict('all');
      }
      const warmth = computeCacheWarmthStatus();
      const reuse = getSessionReuseSummary({ workspaceRoot: activeWs });
      const verification = getSessionVerificationFreshness({ workspaceRoot: activeWs });
      return {
        ok: Boolean(graphReport?.ok),
        workspaceRoot: activeWs,
        topologyHash: graphReport?.topologyHash || '',
        fileCount: Number(graphReport?.fileCount || 0),
        modularityQ: Number(graphReport?.modularityQ || 0),
        clusters: graphReport?.clusters || [],
        godNodes: graphReport?.godNodes || [],
        bridges: graphReport?.bridges || [],
        questions: graphReport?.questions || [],
        cacheWarmth: warmth,
        reuse,
        verification,
      };
    } catch (err) {
      logServerErr('api_graph_failed', err);
      return { ok: false, error: err?.message || pickLang(lang, 'Ошибка построения графа архитектуры', 'Failed to build architecture graph') };
    }
  }, 'GET');

  let fallbackGraphEntry = null;
  let fallbackGraphEvictTimer = null;
  let fallbackGraphInitPromise = null;
  let fallbackGraphInitWs = '';
  let fallbackGraphGen = 0;
  const gitDiffCache = new Map();
  const gitChurnCache = new Map();

  const retireFallbackEntry = (entry) => {
    if (!entry) return;
    entry.retired = true;
    if (entry.activeUsers <= 0) {
      try { entry.engine?.evict?.('all'); } catch {}
    }
  };

  const clearFallbackGraphEvictTimer = () => {
    if (fallbackGraphEvictTimer) {
      clearTimeout(fallbackGraphEvictTimer);
      fallbackGraphEvictTimer = null;
    }
  };

  const scheduleFallbackGraphEvict = (entry) => {
    clearFallbackGraphEvictTimer();
    if (!entry || entry.retired || fallbackGraphEntry !== entry) return;
    const elapsed = Math.max(0, Date.now() - entry.updatedAt);
    const delayMs = Math.max(50, FALLBACK_GRAPH_TTL_MS - elapsed);
    fallbackGraphEvictTimer = setTimeout(() => {
      fallbackGraphEvictTimer = null;
      if (fallbackGraphEntry === entry && entry.activeUsers <= 0 && (Date.now() - entry.updatedAt >= FALLBACK_GRAPH_TTL_MS)) {
        fallbackGraphEntry = null;
        retireFallbackEntry(entry);
      }
    }, delayMs);
    fallbackGraphEvictTimer.unref?.();
  };

  const acquireFallbackEntryHandle = (entry) => {
    entry.activeUsers += 1;
    entry.updatedAt = Date.now();
    clearFallbackGraphEvictTimer();
    let released = false;
    return {
      engine: entry.engine,
      ephemeral: false,
      release: () => {
        if (released) return;
        released = true;
        entry.activeUsers = Math.max(0, entry.activeUsers - 1);
        if (entry.retired && entry.activeUsers <= 0) {
          try { entry.engine?.evict?.('all'); } catch {}
        } else if (!entry.retired && fallbackGraphEntry === entry && entry.activeUsers <= 0) {
          scheduleFallbackGraphEvict(entry);
        }
      },
    };
  };

  const getOrCreateFallbackGraphEngine = async (activeWs, { forceRefresh = false } = {}) => {
    if (shouldBypassHostDaemonForGraph(activeWs)) {
      const { RamMemoryEngine } = await import('../../../core/ram-memory-engine.mjs');
      const ephEngine = new RamMemoryEngine({ budgetMb: 256, startWatcher: false });
      let released = false;
      return {
        engine: ephEngine,
        ephemeral: true,
        release: () => {
          if (released) return;
          released = true;
          try { ephEngine.evict('all'); } catch {}
        },
      };
    }
    while (!forceRefresh && fallbackGraphInitPromise && fallbackGraphInitWs === activeWs) {
      try {
        await fallbackGraphInitPromise;
      } catch {
        break;
      }
    }
    const now = Date.now();
    const cur = fallbackGraphEntry;
    const sameWs = Boolean(cur && cur.wsPath === activeWs);
    const isFresh = Boolean(sameWs && cur?.engine && !cur.retired && !forceRefresh && (now - cur.updatedAt < FALLBACK_GRAPH_TTL_MS));
    if (isFresh) {
      return acquireFallbackEntryHandle(cur);
    }
    const myGen = ++fallbackGraphGen;
    const initPromise = (async () => {
      const { RamMemoryEngine } = await import('../../../core/ram-memory-engine.mjs');
      const nextEngine = new RamMemoryEngine({ budgetMb: 256, startWatcher: false });
      const entry = { engine: nextEngine, wsPath: activeWs, updatedAt: Date.now(), activeUsers: 0, retired: false };
      if (myGen !== fallbackGraphGen) {
        entry.retired = true;
        return entry;
      }
      const prev = fallbackGraphEntry;
      clearFallbackGraphEvictTimer();
      retireFallbackEntry(prev);
      fallbackGraphEntry = entry;
      return entry;
    })();
    fallbackGraphInitWs = activeWs;
    fallbackGraphInitPromise = initPromise;
    try {
      const entry = await initPromise;
      return acquireFallbackEntryHandle(entry);
    } finally {
      if (fallbackGraphInitPromise === initPromise) {
        fallbackGraphInitPromise = null;
        fallbackGraphInitWs = '';
      }
    }
  };

  app.api('/api/project-graph', async (data, req) => {
    if (hasRequestContext(req) && !isRouteAuthorized(req)) return { ok: false, status: 403, error: 'Forbidden origin' };
    const lang = normalizeLang(loadState()?.uiLanguage, 'en');
    try {
      const activeWs = await resolvePanelWorkspaceFromRequest(data, req);
      const focusRaw = typeof data?.focus === 'string' ? data.focus.trim().replace(/\\/g, '/').replace(/^\.\//, '') : '';
      const depth = Math.max(1, Math.min(3, Math.floor(Number(data?.depth) || 2)));
      const maxNodes = Math.max(30, Math.min(25000, Math.floor(Number(data?.maxNodes) || 220)));
      const includeTests = data?.includeTests === true || data?.includeTests === '1' || data?.includeTests === 'true';
      const includeDocs = data?.includeDocs !== false && data?.includeDocs !== '0' && data?.includeDocs !== 'false';
      const includeWorktrees = data?.includeWorktrees === true || data?.includeWorktrees === '1' || data?.includeWorktrees === 'true';
      const forceRefresh = data?.refresh === true || data?.refresh === '1' || data?.refresh === 'true';

      const fragileMap = await loadFragileFileMap(activeWs);

      if (!forceRefresh && !shouldBypassHostDaemonForGraph(activeWs)) {
        const daemonRes = await postRamDaemonJson(
          '/graph/project-map',
          { wsPath: activeWs, focus: focusRaw, depth, maxNodes, includeTests, includeDocs, includeWorktrees },
          1200
        );
        if (daemonRes && daemonRes.ok) {
          // Strip sandbox worktree/shadow noise even if host daemon runs an older build
          if (!includeWorktrees && Array.isArray(daemonRes.nodes) && daemonRes.nodes.some((n) => n?.id && isGraphWorktreeFile(n.id))) {
            const keptNodes = daemonRes.nodes.filter((n) => !n?.id || !isGraphWorktreeFile(n.id));
            const keptIds = new Set(keptNodes.map((n) => n.id));
            const keptEdges = Array.isArray(daemonRes.edges)
              ? daemonRes.edges.filter((e) => keptIds.has(e?.source) && keptIds.has(e?.target))
              : [];
            const clusterCounts = new Map();
            for (const n of keptNodes) {
              if (n.clusterId) clusterCounts.set(n.clusterId, (clusterCounts.get(n.clusterId) || 0) + 1);
            }
            daemonRes.nodes = keptNodes;
            daemonRes.edges = keptEdges;
            daemonRes.shownNodes = keptNodes.length;
            daemonRes.shownEdges = keptEdges.length;
            if (Array.isArray(daemonRes.clusters)) {
              daemonRes.clusters = daemonRes.clusters
                .filter((c) => clusterCounts.has(c?.id))
                .map((c) => ({ ...c, shownSize: clusterCounts.get(c.id) || 0 }));
            }
            if (Array.isArray(daemonRes.orphanIds)) {
              daemonRes.orphanIds = daemonRes.orphanIds.filter((id) => keptIds.has(id));
            }
          }
          if (Array.isArray(daemonRes.nodes) && fragileMap.size > 0) {
            for (const n of daemonRes.nodes) {
              const frag = fragileMap.get(n.id);
              if (frag) {
                n.isFragile = Boolean(frag.runs > 0 && frag.reliabilityPercent < 80);
                n.reliabilityPercent = frag.reliabilityPercent;
              }
            }
          }
          return daemonRes;
        }
      }

      const { engine, release } = await getOrCreateFallbackGraphEngine(activeWs, { forceRefresh });
      try {
        return buildProjectGraphPayload(engine, activeWs, {
          focus: focusRaw,
          depth,
          maxNodes,
          includeTests,
          includeDocs,
          includeWorktrees,
          fragileMap,
          startWatcher: false,
          source: 'local_cache',
        });
      } finally {
        release();
      }
    } catch (err) {
      logServerErr('api_project_graph_failed', err);
      return { ok: false, error: err?.message || pickLang(lang, 'Ошибка построения карты проекта', 'Failed to build project graph') };
    }
  }, 'GET');

  app.api('/api/project-graph/path', async (data, req) => {
    if (hasRequestContext(req) && !isRouteAuthorized(req)) return { ok: false, status: 403, error: 'Forbidden origin' };
    const lang = normalizeLang(loadState()?.uiLanguage, 'en');
    try {
      const from = typeof data?.from === 'string' ? data.from.trim().replace(/\\/g, '/').replace(/^\.\//, '') : '';
      const to = typeof data?.to === 'string' ? data.to.trim().replace(/\\/g, '/').replace(/^\.\//, '') : '';
      if (!from || !to) {
        return {
          ok: false,
          found: false,
          error: pickLang(lang, 'Укажите оба узла для поиска пути (from и to)', 'Both "from" and "to" nodes are required'),
        };
      }
      const activeWs = await resolvePanelWorkspaceFromRequest(data, req);
      const maxDepth = Math.max(1, Math.min(8, Math.floor(Number(data?.maxDepth) || 6)));
      const direction = data?.direction === 'directed' ? 'directed' : 'both';

      if (!shouldBypassHostDaemonForGraph(activeWs)) {
        const daemonRes = await postRamDaemonJson(
          '/graph/path',
          { wsPath: activeWs, from, to, maxDepth, direction },
          1200
        );
        if (daemonRes && typeof daemonRes.found === 'boolean') {
          return {
            ok: true,
            found: daemonRes.found,
            from,
            to,
            hops: Number(daemonRes.hops || 0),
            mode: daemonRes.mode || 'none',
            path: Array.isArray(daemonRes.path) ? daemonRes.path : [],
            edges: Array.isArray(daemonRes.edges) ? daemonRes.edges : [],
            formattedHint: daemonRes.formattedHint || '',
            source: 'ram_daemon',
          };
        }
      }

      const { engine, release } = await getOrCreateFallbackGraphEngine(activeWs, { forceRefresh: false });
      try {
        const res = engine.findGraphPath(activeWs, from, to, { maxDepth, direction, startWatcher: false });
        return {
          ok: true,
          found: Boolean(res?.found),
          from,
          to,
          hops: Number(res?.hops || 0),
          mode: res?.mode || 'none',
          path: Array.isArray(res?.path) ? res.path : [],
          edges: Array.isArray(res?.edges) ? res.edges : [],
          formattedHint: res?.formattedHint || '',
          source: 'local_cache',
        };
      } finally {
        release();
      }
    } catch (err) {
      logServerErr('api_project_graph_path_failed', err);
      return { ok: false, found: false, error: err?.message || pickLang(lang, 'Ошибка поиска пути в графе', 'Failed to find graph path') };
    }
  }, 'GET');

  app.api('/api/project-graph/git-diff', async (data, req) => {
    if (hasRequestContext(req) && !isRouteAuthorized(req)) return { ok: false, status: 403, error: 'Forbidden origin' };
    try {
      const activeWs = await resolvePanelWorkspaceFromRequest(data, req);
      const forceRefresh = data?.refresh === true || data?.refresh === '1' || data?.refresh === 'true';
      const now = Date.now();
      const cached = gitDiffCache.get(activeWs);
      if (!forceRefresh && cached && (now - cached.ts < (cached.ttlMs || GIT_DIFF_TTL_MS))) {
        return cached.payload;
      }

      let payload;
      let cacheTtlMs = GIT_DIFF_TTL_MS;
      try {
        const { stdout } = await execFileAsync('git', ['-c', 'core.quotepath=false', 'status', '--porcelain=v1', '-uall'], {
          cwd: activeWs,
          timeout: 1500,
          windowsHide: true,
          maxBuffer: 1024 * 1024,
        });
        const stagedSet = new Set();
        const unstagedSet = new Set();
        const untrackedSet = new Set();
        const changedSet = new Set();

        const lines = String(stdout || '').split(/\r?\n/);
        for (const rawLine of lines) {
          if (!rawLine || rawLine.length < 4) continue;
          const x = rawLine[0];
          const y = rawLine[1];
          let filePart = rawLine.slice(3);
          if ((x === 'R' || x === 'C' || y === 'R' || y === 'C') && filePart.includes(' -> ')) {
            const parts = filePart.split(' -> ');
            filePart = parts[parts.length - 1];
          }
          const rel = unquoteGitPath(filePart);
          if (!rel) continue;
          changedSet.add(rel);
          if (x === '?' && y === '?') {
            untrackedSet.add(rel);
          } else {
            if (x !== ' ' && x !== '?') stagedSet.add(rel);
            if (y !== ' ' && y !== '?') unstagedSet.add(rel);
          }
        }

        payload = {
          ok: true,
          available: true,
          workspaceRoot: activeWs,
          changedFiles: Array.from(changedSet).sort(),
          stagedFiles: Array.from(stagedSet).sort(),
          unstagedFiles: Array.from(unstagedSet).sort(),
          untrackedFiles: Array.from(untrackedSet).sort(),
        };
      } catch (gitErr) {
        const isTransient = Boolean(gitErr?.killed || gitErr?.signal === 'SIGTERM' || gitErr?.code === 'ETIMEDOUT');
        const isConfirmedNoGit = gitErr?.code === 'ENOENT' || /not a git repository/i.test(String(gitErr?.stderr || gitErr?.message || ''));
        cacheTtlMs = isTransient ? 0 : (isConfirmedNoGit ? GIT_DIFF_TTL_MS : 2000);
        if (isTransient) logServerErr('git_diff_timeout', gitErr);
        payload = {
          ok: true,
          available: false,
          workspaceRoot: activeWs,
          changedFiles: [],
          stagedFiles: [],
          unstagedFiles: [],
          untrackedFiles: [],
        };
      }

      if (cacheTtlMs > 0) {
        setBoundedCacheEntry(gitDiffCache, activeWs, { ts: now, ttlMs: cacheTtlMs, payload });
      }
      return payload;
    } catch (err) {
      logServerErr('api_project_graph_git_diff_failed', err);
      return {
        ok: true,
        available: false,
        changedFiles: [],
        stagedFiles: [],
        unstagedFiles: [],
        untrackedFiles: [],
      };
    }
  }, 'GET');

  app.api('/api/project-graph/symbols', async (data, req) => {
    if (hasRequestContext(req) && !isRouteAuthorized(req)) return { ok: false, status: 403, error: 'Forbidden origin' };
    const lang = normalizeLang(loadState()?.uiLanguage, 'en');
    try {
      const file = typeof data?.file === 'string' ? data.file.trim().replace(/\\/g, '/').replace(/^\.\//, '') : '';
      if (!file) {
        return {
          ok: false,
          isSymbolsView: true,
          nodes: [],
          edges: [],
          error: pickLang(lang, 'Укажите файл для графа символов', 'Target file is required for symbols view'),
        };
      }
      const activeWs = await resolvePanelWorkspaceFromRequest(data, req);
      const maxExternal = Math.max(8, Math.min(60, Math.floor(Number(data?.maxExternal) || 36)));

      if (!shouldBypassHostDaemonForGraph(activeWs)) {
        const daemonRes = await postRamDaemonJson(
          '/graph/symbols',
          { wsPath: activeWs, file, maxExternal },
          1200
        );
        if (daemonRes && daemonRes.ok) {
          return daemonRes;
        }
      }

      const { engine, release } = await getOrCreateFallbackGraphEngine(activeWs, { forceRefresh: false });
      try {
        return buildFileSymbolGraphPayload(engine, activeWs, file, {
          maxExternal,
          startWatcher: false,
          source: 'local_cache',
        });
      } finally {
        release();
      }
    } catch (err) {
      logServerErr('api_project_graph_symbols_failed', err);
      return {
        ok: false,
        isSymbolsView: true,
        nodes: [],
        edges: [],
        error: err?.message || pickLang(lang, 'Ошибка построения графа AST-символов', 'Failed to build AST symbol graph'),
      };
    }
  }, 'GET');

  app.api('/api/project-graph/git-churn', async (data, req) => {
    if (hasRequestContext(req) && !isRouteAuthorized(req)) return { ok: false, status: 403, error: 'Forbidden origin' };
    try {
      const activeWs = await resolvePanelWorkspaceFromRequest(data, req);
      const days = Math.max(7, Math.min(365, Math.floor(Number(data?.days) || 90)));
      const forceRefresh = data?.refresh === true || data?.refresh === '1' || data?.refresh === 'true';
      const cacheKey = `${activeWs}|${days}`;
      const now = Date.now();
      const cached = gitChurnCache.get(cacheKey);
      if (!forceRefresh && cached && (now - cached.ts < (cached.ttlMs || GIT_CHURN_TTL_MS))) {
        return cached.payload;
      }

      let payload;
      let cacheTtlMs = GIT_CHURN_TTL_MS;
      try {
        const { stdout } = await execFileAsync('git', ['-c', 'core.quotepath=false', 'log', `--since=${days} days ago`, '--name-only', '--pretty=format:'], {
          cwd: activeWs,
          timeout: 2500,
          windowsHide: true,
          maxBuffer: 4 * 1024 * 1024,
        });
        const parsed = parseGitChurnOutput(stdout);
        payload = {
          ok: true,
          available: true,
          workspaceRoot: activeWs,
          days,
          totalTouches: parsed.totalTouches,
          maxChurn: parsed.maxChurn,
          churnByFile: parsed.churnByFile,
        };
      } catch (gitErr) {
        const isTransient = Boolean(gitErr?.killed || gitErr?.signal === 'SIGTERM' || gitErr?.code === 'ETIMEDOUT');
        const isConfirmedNoGit = gitErr?.code === 'ENOENT' || /not a git repository/i.test(String(gitErr?.stderr || gitErr?.message || ''));
        cacheTtlMs = isTransient ? 0 : (isConfirmedNoGit ? GIT_CHURN_TTL_MS : 2000);
        if (isTransient) logServerErr('git_churn_timeout', gitErr);
        payload = {
          ok: true,
          available: false,
          workspaceRoot: activeWs,
          days,
          totalTouches: 0,
          maxChurn: 0,
          churnByFile: {},
        };
      }

      if (cacheTtlMs > 0) {
        setBoundedCacheEntry(gitChurnCache, cacheKey, { ts: now, ttlMs: cacheTtlMs, payload });
      }
      return payload;
    } catch (err) {
      logServerErr('api_project_graph_git_churn_failed', err);
      return {
        ok: true,
        available: false,
        days: 90,
        totalTouches: 0,
        maxChurn: 0,
        churnByFile: {},
      };
    }
  }, 'GET');

  app.api('/api/project-graph/semantic-search', async (data, req) => {
    if (hasRequestContext(req) && !isRouteAuthorized(req)) return { ok: false, status: 403, error: 'Forbidden origin' };
    try {
      const activeWs = await resolvePanelWorkspaceFromRequest(data, req);
      const q = typeof data?.q === 'string' ? data.q.trim() : '';
      if (q.length < 2) {
        return { ok: true, query: q, mode: 'empty', scoresByFile: {}, matches: [] };
      }

      if (!shouldBypassHostDaemonForGraph(activeWs)) {
        const daemonRes = await postRamDaemonJson(
          '/graph/semantic-search',
          { wsPath: activeWs, query: q, maxResults: 14 },
          3500
        );
        if (daemonRes && daemonRes.ok) {
          return daemonRes;
        }
      }

      const { engine, release } = await getOrCreateFallbackGraphEngine(activeWs, { forceRefresh: false });
      try {
        const semRes = await engine.searchSemantic(activeWs, q, {
          maxResults: 14,
          contextLines: 0,
          reindexMissing: false,
        });
        return aggregateSemanticGraphHits(semRes, q, 'local_cache');
      } finally {
        release();
      }
    } catch (err) {
      logServerErr('api_project_graph_semantic_search_failed', err);
      return {
        ok: false,
        query: typeof data?.q === 'string' ? data.q : '',
        mode: 'error',
        scoresByFile: {},
        matches: [],
        error: err?.message || 'Semantic search failed',
      };
    }
  }, 'GET');

  const launchStandaloneGraphWindow = (targetUrl) => {
    const exe = findStandaloneBrowserExecutable();
    try {
      if (exe) {
        // Never set windowsHide:true on GUI browser launch: on Windows cold start,
        // CreateProcessW passes SW_HIDE and hides the first --app window.
        const child = spawn(
          exe,
          [
            `--app=${targetUrl}`,
            '--window-size=1440,900',
            '--start-maximized',
            '--disable-features=Translate',
            '--no-first-run',
            '--no-default-browser-check',
          ],
          {
            detached: true,
            stdio: 'ignore',
          }
        );
        child.on('error', (spawnErr) => { logServerErr('graph_window_spawn_failed', spawnErr); });
        child.unref();
        return { ok: true, mode: 'app_window' };
      }
      if (process.platform === 'win32') {
        const child = spawn('rundll32.exe', ['url.dll,FileProtocolHandler', targetUrl], {
          detached: true,
          stdio: 'ignore',
          windowsHide: true,
        });
        child.on('error', (spawnErr) => { logServerErr('graph_window_spawn_failed', spawnErr); });
        child.unref();
        return { ok: true, mode: 'browser_tab' };
      }
      const opener = process.platform === 'darwin' ? 'open' : 'xdg-open';
      const child = spawn(opener, [targetUrl], { detached: true, stdio: 'ignore' });
      child.on('error', (spawnErr) => { logServerErr('graph_window_spawn_failed', spawnErr); });
      child.unref();
      return { ok: true, mode: 'browser_tab' };
    } catch (err) {
      return { ok: false, error: err?.message || 'Failed to spawn browser window' };
    }
  };

  const graphAuthCodes = new Map();
  const pruneGraphAuthCodes = (now = Date.now(), { maxEntries = MAX_GRAPH_AUTH_CODES } = {}) => {
    for (const [k, entry] of graphAuthCodes.entries()) {
      if (!entry || entry.expiresAt <= now) graphAuthCodes.delete(k);
    }
    const cap = Number.isInteger(maxEntries) && maxEntries >= 0 ? maxEntries : MAX_GRAPH_AUTH_CODES;
    while (graphAuthCodes.size > cap) {
      const oldestKey = graphAuthCodes.keys().next().value;
      if (oldestKey === undefined) break;
      graphAuthCodes.delete(oldestKey);
    }
  };

  app.api('/api/project-graph/exchange-auth', async (data, req) => {
    if (!isRouteAuthorized(req, { allowAuthCodeExchange: true })) return { ok: false, status: 403, error: 'Forbidden origin' };
    pruneGraphAuthCodes();
    const code = typeof data?.authCode === 'string' ? data.authCode.trim() : '';
    if (!code) return { ok: false, error: 'Missing authCode' };
    const entry = graphAuthCodes.get(code);
    graphAuthCodes.delete(code);
    if (!entry || entry.expiresAt <= Date.now()) {
      return { ok: false, error: 'Invalid or expired authCode' };
    }
    return { ok: true, token: entry.token };
  }, 'POST');

  app.api('/api/project-graph/open-window', async (data, req) => {
    if (!isRouteAuthorized(req)) return { ok: false, status: 403, error: 'Forbidden origin' };
    const curState = loadState();
    const lang = normalizeLang(curState?.uiLanguage, 'en');
    const panelTheme = curState?.panelTheme === 'swiss_mono_light' ? 'swiss_mono_light' : 'glass_teal';
    try {
      const activeReq = resolveReq(req);
      const activeWs = await resolvePanelWorkspaceFromRequest(data, req);
      let port = 0;
      try {
        const activeHttpServer = getActiveHttpServer();
        const addr = activeHttpServer && typeof activeHttpServer.address === 'function' ? activeHttpServer.address() : null;
        if (addr && typeof addr === 'object' && Number.isInteger(addr.port) && addr.port > 0) {
          port = addr.port;
        }
      } catch {}
      if (!port && activeReq?.headers?.host) {
        const rawHost = String(activeReq.headers.host).trim();
        const m = /^(?:127\.0\.0\.1|localhost|\[::1\]):(\d{1,5})$/i.exec(rawHost);
        if (m) {
          const p = Number(m[1]);
          if (p >= 1 && p <= 65535) port = p;
        }
      }
      if (!port) {
        const envPort = Number(process.env.SIDECAR_PORT || process.env.ANTIGRAVITY_SIDECAR_WEB_PORT || process.env.PORT || 0);
        if (Number.isInteger(envPort) && envPort >= 1 && envPort <= 65535) port = envPort;
      }
      if (!port) {
        return {
          ok: false,
          fallbackModal: true,
          error: pickLang(lang, 'Локальный порт панели недоступен', 'Panel loopback port unavailable'),
        };
      }

      const reqHdrs = activeReq?.headers || {};
      const rawAuthHdr = reqHdrs.authorization || reqHdrs.Authorization || '';
      const bearerToken = /^Bearer\s+/i.test(String(rawAuthHdr).trim())
        ? String(rawAuthHdr).trim().replace(/^Bearer\s+/i, '').trim()
        : '';
      let queryToken = '';
      if (typeof activeReq?.url === 'string' && activeReq.url.includes('token=')) {
        try {
          queryToken = String(new URL(activeReq.url, 'http://127.0.0.1').searchParams.get('token') || '').trim();
        } catch {}
      }
      const rawToken =
        (reqHdrs['x-sidecar-token'] || reqHdrs['x-antigravity-token']) ||
        bearerToken ||
        queryToken ||
        (typeof data?.token === 'string' ? data.token : '') ||
        process.env.SIDECAR_TOKEN ||
        process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN ||
        (typeof options?.expectedToken === 'string' ? options.expectedToken : '') ||
        '';
      const rawFocus = typeof data?.focus === 'string' ? data.focus.trim().replace(/\\/g, '/').replace(/^\.\//, '') : '';
      const cleanFocus = (
        rawFocus &&
        rawFocus.length <= 512 &&
        !/[\r\n\0]/.test(rawFocus) &&
        !rawFocus.startsWith('/') &&
        !/^[a-zA-Z]:/.test(rawFocus) &&
        !/^[a-zA-Z][a-zA-Z0-9+.-]*:/.test(rawFocus) &&
        !rawFocus.split('/').some((seg) => seg === '..')
      ) ? rawFocus : '';
      const urlParams = new URLSearchParams();
      urlParams.set('view', 'graph');
      urlParams.set('lang', lang);
      urlParams.set('theme', panelTheme);
      if (activeWs) urlParams.set('rootDir', activeWs);
      if (cleanFocus) urlParams.set('focus', cleanFocus);
      const cleanToken = String(rawToken || '').trim();
      if (cleanToken) {
        pruneGraphAuthCodes(Date.now(), { maxEntries: MAX_GRAPH_AUTH_CODES - 1 });
        const authCode = randomBytes(18).toString('hex');
        graphAuthCodes.set(authCode, {
          token: cleanToken,
          expiresAt: Date.now() + GRAPH_AUTH_CODE_TTL_MS,
        });
        urlParams.set('authCode', authCode);
      }
      const targetUrl = `http://127.0.0.1:${port}/?${urlParams.toString()}`;

      if (data?.dryRun === true) {
        return { ok: true, url: targetUrl, dryRun: true, mode: 'dry_run' };
      }

      const launched = launchStandaloneGraphWindow(targetUrl);
      if (!launched.ok) {
        return { ok: false, fallbackModal: true, error: launched.error || 'Window launch failed' };
      }
      return { ok: true, url: targetUrl, mode: launched.mode };
    } catch (err) {
      logServerErr('api_project_graph_open_window_failed', err);
      return {
        ok: false,
        fallbackModal: true,
        error: err?.message || pickLang(lang, 'Не удалось открыть отдельное окно карты', 'Failed to open standalone graph window'),
      };
    }
  }, 'POST');

  app.api('/api/project-graph/workspaces', async (data, req) => {
    if (hasRequestContext(req) && !isRouteAuthorized(req)) return { ok: false, status: 403, error: 'Forbidden origin' };
    const lang = normalizeLang(loadState()?.uiLanguage, 'en');
    try {
      const state = loadState();
      const rawReqRoot = typeof data?.rootDir === 'string' ? data.rootDir.trim() : '';
      const parsedReqRoot = rawReqRoot && rawReqRoot !== '__all__' && rawReqRoot !== '__auto__'
        ? (parseWorkspaceUriToPath(rawReqRoot) || rawReqRoot)
        : '';
      const isPinnedReq = Boolean(parsedReqRoot && parsedReqRoot !== '__all__' && parsedReqRoot !== '__auto__' && isValidWorkspaceDir(parsedReqRoot));
      const openWorkspaces = parseOpenWorkspacesFromRequest(data, req);
      const activeConversationId = parseActiveConversationIdFromRequest(data, req);
      const [activeWs, autoWs, ramCache, hudPack] = await Promise.all([
        resolveActiveWorkspaceForPanel(rawReqRoot, { openWorkspaces, activeConversationId }),
        resolveActiveWorkspaceForPanel('', { openWorkspaces, activeConversationId }),
        safeGetRamCacheStatus(state).catch(() => null),
        safeGetHudAndProgressStatus(state, isPinnedReq ? resolve(parsedReqRoot) : '').catch(() => null),
      ]);
      const extraRoots = Array.isArray(data?.extraRoots)
        ? data.extraRoots
        : (typeof data?.extraRoots === 'string' ? data.extraRoots.split('|').filter(Boolean) : []);
      const workspaces = await discoverUserProjectsForGraph({
        activeWs,
        autoWs,
        extraRoots,
        openWorkspaces,
        taskProgress: hudPack?.progress || null,
        ramCache,
        allowActiveEphemeral: isPinnedReq,
      });
      return {
        ok: true,
        activeWorkspace: activeWs,
        autoWorkspace: autoWs,
        workspaces,
      };
    } catch (err) {
      logServerErr('api_project_graph_workspaces_failed', err);
      return {
        ok: false,
        workspaces: [],
        error: err?.message || pickLang(lang, 'Не удалось получить список проектов', 'Failed to list projects'),
      };
    }
  }, 'GET');

  app.api('/api/project-graph/pick-folder', async (data, req) => {
    if (!isRouteAuthorized(req)) return { ok: false, status: 403, error: 'Forbidden origin' };
    const lang = normalizeLang(loadState()?.uiLanguage, 'en');
    try {
      return await openNativeFolderPicker({
        rawPath: data && Object.prototype.hasOwnProperty.call(data, 'path') ? data.path : undefined,
        dryRun: data?.dryRun === true,
        initialDir: data?.initialDir,
        title: pickLang(lang, 'Выберите папку проекта для карты', 'Select project folder for map'),
        allowNewFolder: false,
        allowCreatablePath: false,
        lang,
      });
    } catch (err) {
      logServerErr('api_project_graph_pick_folder_failed', err);
      return {
        ok: false,
        error: err?.message || pickLang(lang, 'Не удалось открыть диалог выбора папки', 'Failed to open folder picker'),
      };
    }
  }, 'POST');

  registerCleanup(() => {
    fallbackGraphGen += 1;
    clearFallbackGraphEvictTimer();
    retireFallbackEntry(fallbackGraphEntry);
    fallbackGraphEntry = null;
    fallbackGraphInitPromise = null;
    fallbackGraphInitWs = '';
    gitDiffCache.clear();
    gitChurnCache.clear();
    graphAuthCodes.clear();
  });
}
