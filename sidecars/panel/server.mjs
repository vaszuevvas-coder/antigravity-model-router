/**
 * @file server.mjs
 * @description Sidecar HTTP server entry facade, modular route wiring, and public re-exports.
 */

import { existsSync } from 'node:fs';
import * as nodeModule from 'node:module';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { resolveTunnelCacheDir } from '../../core/cache-dir.mjs';
import { appendDebugLog } from '../../core/debug-logger.mjs';
import { safeReadJsonSync } from '../../core/safe-json.mjs';
import { createPanelRouteContext } from './lib/panel-route-context.mjs';
import { attachSidecarSecurityMiddleware, startSidecarHostWatchdog } from './lib/panel-security.mjs';
import { getTaskProgressMod, handleSidecarExitCleanup } from './lib/panel-state-skills.mjs';
import { registerCheckpointsGuardRoutes } from './routes/checkpoints-guard.mjs';
import { registerComposerPluginDebugRoutes } from './routes/composer-plugin-debug.mjs';
import { registerGpuHardwareRoutes } from './routes/gpu-hardware.mjs';
import { registerKnowledgeSkillsRoutes } from './routes/knowledge-skills.mjs';
import { registerProjectGraphRoutes } from './routes/project-graph.mjs';
import { registerStateTelemetryRoutes } from './routes/state-telemetry.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = join(__dirname, '..', '..');

try {
  if (!process.env.NODE_TEST_CONTEXT && process.env.TUNNEL_DISABLE_COMPILE_CACHE !== '1' && typeof nodeModule.enableCompileCache === 'function') {
    nodeModule.enableCompileCache(join(resolveTunnelCacheDir(PLUGIN_ROOT), 'v8-compile-cache'));
  }
} catch {}

export {
  isAllowedLoopbackEndpoint,
  isSafeCreatableFolderPath,
  isValidSidecarToken,
  isValidWorkspaceDir,
  isAllowedLoopbackHost,
  validateRequestOrigin,
  attachSidecarSecurityMiddleware,
  getActiveSidecarRequest,
  parseLoopbackHostPort,
  probeLoopbackTcpPort,
  startSidecarHostWatchdog,
} from './lib/panel-security.mjs';

export {
  DEPRECATED_STATE_KEYS,
  DEFAULT_PANEL_BLOCK_ORDER,
  COLLAPSIBLE_PANEL_CARD_IDS,
  DEFAULT_COLLAPSED_PANEL_CARDS,
  PANEL_SPOILER_IDS,
  sanitizeBooleanIdMap,
  migrateLegacyPanelCollapsedCards,
  sanitizePanelBlockOrder,
  VALID_PANEL_SECTIONS,
  resolvePanelFetchSections,
  DEFAULT_STATE,
  ALLOWED_STATE_KEYS,
  getRuntimeHardwareCeilings,
  getSubscriptionCapabilities,
  sanitizeStatePatch,
  normalizeWorkspaceUriKey,
  sanitizeSkillModesPatch,
  loadState,
  saveState,
  detectProjectProfile,
  discoverSkills,
  hasLiveRamDaemon,
  handleSidecarExitCleanup,
} from './lib/panel-state-skills.mjs';

export {
  fetchSentinelPanelStatus,
} from './lib/panel-sentinel-adapter.mjs';

export {
  buildComposerAtSuggestions,
  buildSmartContinuationChips,
  prioritizeContextForDraft,
  computeFastRamAutocomplete,
  invalidateAutocompleteContextCache,
  resolveProjectIdForWorkspace,
  extractConversationIdFromAgentApiOutput,
  DEFAULT_CHAT_QUEUE_MAX_SIZE,
  Queue,
  dispatchChatMessageFromSidecar,
} from './lib/panel-composer-engine.mjs';

export {
  collectTelemetry,
  discoverUserProjectsForGraph,
  resolveActiveWorkspaceForPanel,
  safeGetRamCacheStatus,
  mergeRamSavingsIntoTelemetry,
  safeGetCpuStatus,
} from './lib/panel-telemetry-collectors.mjs';

let SidecarApp = null;
let Response = null;
try {
  const sdk = await import('sidecar_sdk');
  SidecarApp = sdk.SidecarApp || sdk.default?.SidecarApp || null;
  Response = sdk.Response || sdk.default?.Response || null;
} catch {
  try {
    const fallbackSdkPath = join(homedir(), '.gemini', 'config', 'node_modules', 'sidecar_sdk', 'index.mjs');
    if (existsSync(fallbackSdkPath)) {
      const sdk = await import(pathToFileURL(fallbackSdkPath).href);
      SidecarApp = sdk.SidecarApp || sdk.default?.SidecarApp || null;
      Response = sdk.Response || sdk.default?.Response || null;
    }
  } catch {}
}

if (!Response) {
  Response = class FallbackResponse {
    constructor(body, init = {}) {
      const opts = init && typeof init === 'object' ? init : {};
      this.body = body;
      this.status = opts.status || 200;
      this.headers = opts.headers || {};
      this.contentType = opts.contentType || this.headers['content-type'] || this.headers['Content-Type'] || 'text/plain';
    }
    static html(body, status = 200) {
      return new FallbackResponse(body, { status, contentType: 'text/html; charset=utf-8' });
    }
    static json(data, status = 200) {
      return new FallbackResponse(JSON.stringify(data), {
        status,
        contentType: 'application/json; charset=utf-8',
      });
    }
    static error(message, status = 500) {
      return new FallbackResponse(JSON.stringify({ ok: false, error: message }), {
        status,
        contentType: 'application/json; charset=utf-8',
      });
    }
  };
}

const UI_HTML_PATH = join(__dirname, 'ui.html');
const PLUGIN_JSON_PATH = join(__dirname, '..', '..', 'plugin.json');

function getPluginVersion() {
  try {
    const meta = safeReadJsonSync(PLUGIN_JSON_PATH, null, { selfHeal: false });
    const ver = typeof meta?.version === 'string' ? meta.version.trim() : '';
    if (ver) return ver;
  } catch {}
  return '4.14.6';
}

const PANEL_SERVER_STARTED_AT = Date.now();
const PANEL_LOADED_VERSION = getPluginVersion();

function isMainEntry() {
  try {
    if (!process.argv[1]) return false;
    const norm = (p) => resolve(p).replace(/\\/g, '/');
    const a = norm(process.argv[1]);
    const b = norm(fileURLToPath(import.meta.url));
    return process.platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
  } catch {
    return false;
  }
}

export async function startSidecarPanel(options = {}) {
  const AppCtor = options?.SidecarAppClass || SidecarApp;
  if (!AppCtor) return null;
  let app = null;
  try {
    app = new AppCtor();
  } catch (err) {
    try {
      const updaterRoot = typeof options?.pluginRoot === 'string' && options.pluginRoot.trim()
        ? resolve(options.pluginRoot.trim())
        : PLUGIN_ROOT;
      appendDebugLog({
        level: 'error',
        source: 'panel-server',
        event: 'sidecar_app_init_failed',
        message: err?.message || String(err || 'sidecar_app_init_failed'),
      }, { pluginRoot: updaterRoot });
    } catch {}
    return null;
  }

  const ctx = createPanelRouteContext({
    app,
    Response,
    options,
    panelDir: __dirname,
    pluginRoot: PLUGIN_ROOT,
    uiHtmlPath: UI_HTML_PATH,
    panelLoadedVersion: PANEL_LOADED_VERSION,
    panelServerStartedAt: PANEL_SERVER_STARTED_AT,
  });

  registerStateTelemetryRoutes(ctx);
  registerCheckpointsGuardRoutes(ctx);
  registerKnowledgeSkillsRoutes(ctx);
  registerProjectGraphRoutes(ctx);
  registerGpuHardwareRoutes(ctx);
  registerComposerPluginDebugRoutes(ctx);

  let runResult = null;
  try {
    runResult = await app.run();
  } catch (err) {
    ctx.runAllCleanups();
    throw err;
  }

  const server = runResult || app?.server || app?._server || null;
  if (server && typeof server === 'object') {
    ctx.setActiveHttpServer(server);
    const resolveCachedHtmlForReq = options?.standaloneGraphOnly
      ? (pathname, req) => {
          if (pathname === '/') {
            try {
              const u = new URL(req?.url || '/', 'http://127.0.0.1');
              if (u.searchParams.get('view') !== 'graph') return null;
            } catch {
              return null;
            }
          }
          return ctx.resolveCachedHtml();
        }
      : ctx.resolveCachedHtml;
    attachSidecarSecurityMiddleware(server, {
      expectedToken: options?.expectedToken,
      routeMaxBodyBytes: { '/api/composer/vision': 8 * 1024 * 1024 },
      resolveCachedHtml: resolveCachedHtmlForReq,
    });
    ctx.setSecurityMiddlewareActive(true);
    if (typeof server.once === 'function') {
      server.once('close', ctx.runAllCleanups);
    }
  }

  if (app && typeof app.close === 'function') {
    const origClose = app.close.bind(app);
    app.close = async (...args) => {
      ctx.runAllCleanups();
      const activeHttpServer = ctx.getActiveHttpServer();
      try {
        activeHttpServer?.closeIdleConnections?.();
      } catch {}
      const drainIdleTimer = activeHttpServer && typeof activeHttpServer.closeIdleConnections === 'function'
        ? setInterval(() => {
            try { activeHttpServer?.closeIdleConnections?.(); } catch {}
          }, 20)
        : null;
      drainIdleTimer?.unref?.();
      try {
        return await origClose(...args);
      } finally {
        if (drainIdleTimer) clearInterval(drainIdleTimer);
        ctx.runAllCleanups();
      }
    };
  }
  return app;
}

if (isMainEntry() && SidecarApp) {
  const sidecarBootAt = Date.now();
  let sidecarShutdownPromise = null;
  let shutdownStarted = false;
  let shutdownRequested = false;
  let activeSidecarApp = null;
  let hostWatchdog = null;
  const safeErrorString = (val, fallback) => {
    try {
      if (val && typeof val === 'object' && typeof val.message === 'string' && val.message) {
        return val.message;
      }
      if (typeof val === 'symbol') return val.toString();
      const str = String(val ?? '');
      return str || fallback;
    } catch {
      return fallback;
    }
  };
  const triggerSidecarExitCleanup = (triggerReason = 'unknown', meta = null, exitCode = 0) => {
    shutdownRequested = true;
    if (sidecarShutdownPromise) return sidecarShutdownPromise;
    if (shutdownStarted) return Promise.resolve();
    shutdownStarted = true;
    const safeExitCode = Number.isInteger(exitCode) ? exitCode : 0;
    const diag = {
      reason: safeErrorString(triggerReason, 'unknown'),
      exitCode: safeExitCode,
      uptimeMs: Math.max(0, Date.now() - sidecarBootAt),
      pid: process.pid,
      ppid: process.ppid,
      lsAddress: process.env.ANTIGRAVITY_LS_ADDRESS || '',
      ...(meta ? { meta } : {}),
    };
    try {
      console.error('[sidecar] shutdown:', JSON.stringify(diag));
    } catch {
      try { console.error('[sidecar] shutdown:', diag.reason); } catch {}
    }
    try {
      appendDebugLog({
        level: safeExitCode !== 0 ? 'error' : 'warn',
        source: 'panel-server',
        event: 'sidecar_shutdown',
        message: `Sidecar shutdown: ${diag.reason} (exitCode=${safeExitCode}, uptimeMs=${diag.uptimeMs})`,
        meta: diag,
      }, { pluginRoot: PLUGIN_ROOT });
    } catch {}
    try { hostWatchdog?.stop(); } catch {}
    const forceTimer = setTimeout(() => process.exit(safeExitCode), 2500);
    if (typeof forceTimer.unref === 'function') forceTimer.unref();
    sidecarShutdownPromise = Promise.allSettled([
      Promise.resolve().then(() => (activeSidecarApp?.close ? activeSidecarApp.close() : undefined)),
      Promise.resolve().then(() => handleSidecarExitCleanup()),
      Promise.resolve()
        .then(() => getTaskProgressMod())
        .then((progMod) => progMod?.markHostRestartAndReapActiveTasks?.({ bootAt: Date.now() }))
        .catch(() => {}),
    ])
      .catch(() => {})
      .finally(() => {
        clearTimeout(forceTimer);
        process.exit(safeExitCode);
      });
    return sidecarShutdownPromise;
  };
  process.on('SIGINT', () => void triggerSidecarExitCleanup('signal:SIGINT', null, 0));
  process.on('SIGTERM', () => void triggerSidecarExitCleanup('signal:SIGTERM', null, 0));
  process.on('SIGHUP', () => void triggerSidecarExitCleanup('signal:SIGHUP', null, 0));
  process.on('SIGBREAK', () => void triggerSidecarExitCleanup('signal:SIGBREAK', null, 0));
  process.on('uncaughtException', (err) => {
    const message = safeErrorString(err, 'uncaughtException');
    const stack = err && typeof err === 'object' && typeof err.stack === 'string' ? err.stack : '';
    try {
      console.error('[sidecar] uncaughtException:', message, stack);
    } catch {}
    try {
      appendDebugLog({
        level: 'error',
        source: 'panel-server',
        event: 'sidecar_uncaught_exception',
        message,
        meta: { stack, pid: process.pid, ppid: process.ppid },
      }, { pluginRoot: PLUGIN_ROOT });
    } catch {}
    void triggerSidecarExitCleanup('uncaughtException', { message, stack }, 1);
  });
  process.on('unhandledRejection', (reason) => {
    const message = safeErrorString(reason, 'unhandledRejection');
    const stack = reason && typeof reason === 'object' && typeof reason.stack === 'string' ? reason.stack : '';
    try {
      console.error('[sidecar] unhandledRejection:', message, stack);
    } catch {}
    try {
      appendDebugLog({
        level: 'error',
        source: 'panel-server',
        event: 'sidecar_unhandled_rejection',
        message,
        meta: { stack, pid: process.pid, ppid: process.ppid },
      }, { pluginRoot: PLUGIN_ROOT });
    } catch {}
  });
  startSidecarPanel()
    .then((app) => {
      activeSidecarApp = app;
      if (shutdownRequested) {
        try { app?.close?.().catch?.(() => {}); } catch {}
        return;
      }
      if (app) {
        getTaskProgressMod()
          .then((progMod) => progMod?.markHostRestartAndReapActiveTasks?.({ bootAt: Date.now() }))
          .catch(() => {});
        hostWatchdog = startSidecarHostWatchdog({
          intervalMs: 12000,
          probeTimeoutMs: 4500,
          maxConsecutiveFailures: 6,
          neverReachableFailures: 8,
          parentFailThreshold: 2,
          eventLoopLagGraceMs: 1500,
          onHostLost: (reason, meta) => {
            void triggerSidecarExitCleanup(`watchdog:${reason || 'unknown'}`, meta, 0);
          },
        });
      }
    })
    .catch((err) => {
      console.error('[sidecar] Startup failed:', err?.message || err);
      process.exitCode = 1;
    });
}
