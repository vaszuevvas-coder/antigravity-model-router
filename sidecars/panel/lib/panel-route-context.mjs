/**
 * @file panel-route-context.mjs
 * @description Shared route context, folder picker, composer handoff, cleanup registry,
 * cached HTML/gzip builder, and short-TTL memoized snapshot helper for sidecar panel routes.
 */

import { execFile } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, join, resolve } from 'node:path';
import { promisify } from 'node:util';
import { gzipSync } from 'node:zlib';
import { appendDebugLog } from '../../../core/debug-logger.mjs';
import { pickLang } from '../../../core/i18n.mjs';
import { extractOrBuildPanelCsp } from '../../../core/panel-ui-builder.mjs';
import {
  getActiveSidecarRequest,
  isSafeCreatableFolderPath,
  isValidWorkspaceDir,
  validateRequestOrigin,
} from './panel-security.mjs';
import { resolvePanelStatePath } from './panel-state-skills.mjs';
import { resolveActiveWorkspaceForPanel } from './panel-telemetry-collectors.mjs';

const execFileAsync = promisify(execFile);

/**
 * Short-lived in-memory memoized snapshot cache keyed by caller fingerprint + TTL.
 * Always returns plain JS objects (compatible with SidecarApp and mock tests).
 * @param {number} ttlMs
 * @param {(args: any) => string} [fingerprintFn]
 * @param {{ maxEntries?: number }} [opts]
 */
export function createMemoizedSnapshot(ttlMs = 750, fingerprintFn = () => 'default', { maxEntries = 32 } = {}) {
  const safeTtlMs = Math.max(0, Number(ttlMs) || 0);
  const safeMax = Math.max(4, Number(maxEntries) || 32);
  const cache = new Map();
  const inFlight = new Map();
  let epoch = 0;

  const prune = () => {
    while (cache.size > safeMax) {
      const oldestKey = cache.keys().next().value;
      if (oldestKey === undefined) break;
      cache.delete(oldestKey);
    }
  };

  return {
    async get(arg, producer, { bypass = false } = {}) {
      if (typeof producer !== 'function') return null;
      const key = String(fingerprintFn(arg) ?? 'default');
      const now = Date.now();
      if (!bypass && safeTtlMs > 0) {
        const hit = cache.get(key);
        if (hit && (now - hit.ts) <= safeTtlMs) {
          return hit.value && typeof hit.value === 'object' && !Array.isArray(hit.value)
            ? { ...hit.value }
            : hit.value;
        }
        if (inFlight.has(key)) {
          const val = await inFlight.get(key);
          return val && typeof val === 'object' && !Array.isArray(val) ? { ...val } : val;
        }
      }
      const startEpoch = epoch;
      const p = (async () => {
        const val = await producer();
        if (startEpoch === epoch && safeTtlMs > 0 && val && typeof val === 'object' && val.ok !== false) {
          if (cache.has(key)) cache.delete(key);
          cache.set(key, { ts: Date.now(), value: val });
          prune();
        }
        return val;
      })();
      if (!bypass && safeTtlMs > 0) inFlight.set(key, p);
      try {
        const val = await p;
        return val && typeof val === 'object' && !Array.isArray(val) ? { ...val } : val;
      } finally {
        if (inFlight.get(key) === p) inFlight.delete(key);
      }
    },
    invalidate(key) {
      epoch += 1;
      if (key === undefined) {
        cache.clear();
        inFlight.clear();
      } else {
        const k = String(key);
        cache.delete(k);
        inFlight.delete(k);
      }
    },
    clear() {
      epoch += 1;
      cache.clear();
      inFlight.clear();
    },
  };
}

/**
 * Creates the shared panel route context passed to all modular route registrars.
 */
export function createPanelRouteContext({
  app,
  Response,
  options = {},
  panelDir,
  pluginRoot,
  uiHtmlPath,
  panelLoadedVersion = '4.13.2',
  panelServerStartedAt = Date.now(),
}) {
  const resolveUpdaterRoot = () => (
    typeof options?.pluginRoot === 'string' && options.pluginRoot.trim()
      ? resolve(options.pluginRoot.trim())
      : pluginRoot
  );

  const logServerErr = (event, err, level = 'warn') => {
    try {
      appendDebugLog({
        level,
        source: 'panel-server',
        event,
        message: err?.message || String(err || event),
      }, { pluginRoot: resolveUpdaterRoot() });
    } catch {}
  };

  const logServerInfo = (event, message, meta = undefined, durationMs = undefined) => {
    try {
      appendDebugLog({
        level: 'info',
        source: 'panel-server',
        event,
        message,
        ...(durationMs !== undefined ? { durationMs } : {}),
        ...(meta !== undefined ? { meta } : {}),
      }, { pluginRoot: resolveUpdaterRoot() });
    } catch {}
  };

  const clampFiniteInt = (raw, min, max, fallback) => {
    const n = Number(raw);
    return Number.isFinite(n) ? Math.max(min, Math.min(max, Math.floor(n))) : fallback;
  };

  let securityMiddlewareActive = false;
  let activeHttpServer = null;

  const resolveReq = (req) => req || getActiveSidecarRequest() || null;
  const hasRequestContext = (req) => Boolean(resolveReq(req));
  const ensureMethodReq = (req, expectedMethod = '') => {
    if (!req || typeof req !== 'object') return req;
    const method = String(expectedMethod || req.method || 'POST').toUpperCase();
    return req.method === method ? req : { ...req, method };
  };
  const isRouteAuthorized = (req, authOpts = {}) => {
    const activeReq = resolveReq(req);
    return activeReq
      ? validateRequestOrigin(ensureMethodReq(activeReq, authOpts?.method), {
          enforceGetOrigin: true,
          expectedToken: options?.expectedToken,
          allowAuthCodeExchange: Boolean(authOpts?.allowAuthCodeExchange),
        })
      : securityMiddlewareActive;
  };

  const getUiBuildVersion = () => {
    try {
      const st = statSync(uiHtmlPath);
      return `${Math.round(st.mtimeMs)}-${st.size}`;
    } catch {
      return '0';
    }
  };

  let uiHtmlCache = { key: '', etag: '', html: '', csp: '', htmlBuf: null, gzipBuf: null };

  const loadCachedHtmlEntry = () => {
    const st = statSync(uiHtmlPath);
    const cacheKey = `${Math.round(st.mtimeMs)}-${st.size}`;
    if (uiHtmlCache.key !== cacheKey || !uiHtmlCache.html) {
      const html = readFileSync(uiHtmlPath, 'utf-8');
      const csp = extractOrBuildPanelCsp(html);
      const htmlBuf = Buffer.from(html, 'utf8');
      let gzipBuf = null;
      try {
        gzipBuf = gzipSync(htmlBuf, { level: 6 });
      } catch {}
      uiHtmlCache = {
        key: cacheKey,
        etag: `W/"${cacheKey}"`,
        html,
        csp,
        htmlBuf,
        gzipBuf,
      };
    }
    return uiHtmlCache;
  };

  const resolveCachedHtml = () => {
    try {
      const entry = loadCachedHtmlEntry();
      return {
        etag: entry.etag,
        htmlBuf: entry.htmlBuf,
        gzipBuf: entry.gzipBuf,
        headers: {
          'Content-Type': 'text/html; charset=utf-8',
          'Cache-Control': 'no-cache',
          'Content-Security-Policy': entry.csp,
          'X-Content-Type-Options': 'nosniff',
        },
      };
    } catch {
      return null;
    }
  };

  const servePanelHtmlPage = () => {
    try {
      const entry = loadCachedHtmlEntry();
      return new Response(entry.html, {
        contentType: 'text/html; charset=utf-8',
        headers: {
          'Cache-Control': 'no-store, no-cache, must-revalidate',
          'Content-Security-Policy': entry.csp,
          'X-Content-Type-Options': 'nosniff',
        },
      });
    } catch (err) {
      logServerErr('serve_ui_html_failed', err, 'error');
      return new Response('<!doctype html><html><body><h1>Panel UI unavailable</h1></body></html>', {
        status: 503,
        contentType: 'text/html; charset=utf-8',
        headers: {
          'Cache-Control': 'no-store, no-cache, must-revalidate',
          'Content-Security-Policy': "default-src 'none'",
          'X-Content-Type-Options': 'nosniff',
        },
      });
    }
  };

  function parseOpenWorkspacesFromRequest(data, req) {
    const activeReq = resolveReq(req);
    const out = [];
    const seen = new Set();
    const pushItem = (raw) => {
      const s = String(raw || '').trim();
      if (!s || seen.has(s)) return;
      seen.add(s);
      out.push(s);
    };
    if (Array.isArray(data?.openWorkspaces)) {
      for (const item of data.openWorkspaces) pushItem(item);
    } else if (typeof data?.openWorkspaces === 'string' && data.openWorkspaces.trim()) {
      for (const item of data.openWorkspaces.split('|')) pushItem(item);
    }
    const hdr = activeReq?.headers?.['x-open-workspaces'] || activeReq?.headers?.['X-Open-Workspaces'] || '';
    if (typeof hdr === 'string' && hdr.trim()) {
      let decoded = hdr;
      try { decoded = decodeURIComponent(hdr); } catch {}
      for (const item of decoded.split('|')) pushItem(item);
    }
    return out.slice(0, 24);
  }

  function parseActiveConversationIdFromRequest(data, req) {
    const activeReq = resolveReq(req);
    const fromData = typeof data?.activeConversationId === 'string' ? data.activeConversationId.trim() : '';
    if (fromData) return fromData.slice(0, 128);
    const hdr = activeReq?.headers?.['x-active-conversation-id'] || activeReq?.headers?.['X-Active-Conversation-Id'] || '';
    return typeof hdr === 'string' ? hdr.trim().slice(0, 128) : '';
  }

  function resolvePanelWorkspaceFromRequest(data, req, extraOpts = {}) {
    const rawReqRoot = typeof data?.rootDir === 'string' ? data.rootDir.trim() : '';
    const openWorkspaces = Array.isArray(extraOpts.openWorkspaces)
      ? extraOpts.openWorkspaces
      : parseOpenWorkspacesFromRequest(data, req);
    const activeConversationId = typeof extraOpts.activeConversationId === 'string'
      ? extraOpts.activeConversationId
      : parseActiveConversationIdFromRequest(data, req);
    return resolveActiveWorkspaceForPanel(rawReqRoot, {
      ...extraOpts,
      openWorkspaces,
      activeConversationId,
    });
  }

  const sharedState = {
    mcpStartupSynced: false,
    hardwareCalibInFlight: null,
    gpuVramPatchSeq: 0,
  };

  const COMPOSER_HANDOFF_TTL_MS = 60_000;
  let composerHandoffSeq = 0;
  let latestComposerHandoff = null;

  const composerHandoff = {
    TTL_MS: COMPOSER_HANDOFF_TTL_MS,
    getSeq() {
      return composerHandoffSeq;
    },
    getActive() {
      if (!latestComposerHandoff) return null;
      if (Date.now() - latestComposerHandoff.ts > COMPOSER_HANDOFF_TTL_MS) {
        latestComposerHandoff = null;
        return null;
      }
      return latestComposerHandoff;
    },
    set({ tokens, prompt, text }) {
      composerHandoffSeq += 1;
      latestComposerHandoff = {
        seq: composerHandoffSeq,
        tokens,
        prompt,
        text,
        ts: Date.now(),
      };
      return composerHandoffSeq;
    },
    clear() {
      latestComposerHandoff = null;
    },
  };

  const cleanupFns = [];
  let resourcesCleaned = false;
  const registerCleanup = (fn) => {
    if (typeof fn === 'function') cleanupFns.push(fn);
  };

  const readCaches = [];
  const createManagedSnapshotCache = (ttlMs, fingerprintFn, opts = {}) => {
    const inst = createMemoizedSnapshot(ttlMs, fingerprintFn, opts);
    readCaches.push(inst);
    return inst;
  };
  const invalidateReadCaches = () => {
    for (const c of readCaches) {
      try { c.clear(); } catch {}
    }
  };

  const getStateFileFingerprint = () => {
    try {
      const p = resolvePanelStatePath();
      const st = statSync(p);
      return `${p}:${Math.round(st.mtimeMs)}:${st.size}`;
    } catch {
      return 'no-state';
    }
  };

  let activeFolderPickerPromise = null;
  let activeFolderPickerController = null;

  async function openNativeFolderPicker({
    rawPath = undefined,
    dryRun = false,
    initialDir = '',
    title = '',
    allowNewFolder = false,
    allowCreatablePath = false,
    lang = 'en',
  } = {}) {
    if (typeof rawPath === 'string') {
      const clean = rawPath.trim();
      if (allowCreatablePath) {
        if (!isSafeCreatableFolderPath(clean)) {
          return {
            ok: false,
            error: pickLang(lang, 'Указан некорректный путь к папке', 'Specified folder path is invalid'),
          };
        }
        if (process.platform === 'win32') {
          const drv = /^([A-Za-z]):/.exec(clean);
          if (drv && !existsSync(`${drv[1]}:\\`)) {
            return {
              ok: false,
              error: pickLang(lang, `Диск ${drv[1]}: не найден`, `Drive ${drv[1]}: not found`),
            };
          }
        }
      } else if (!isValidWorkspaceDir(clean)) {
        return {
          ok: false,
          error: pickLang(lang, 'Указанная папка не существует или недоступна', 'Specified folder does not exist or is inaccessible'),
        };
      }
      const abs = resolve(clean);
      return {
        ok: true,
        cancelled: false,
        workspaceRoot: abs,
        dir: abs,
        projectName: basename(abs) || abs,
      };
    }

    if (dryRun === true) {
      return { ok: true, cancelled: true, dryRun: true, workspaceRoot: '', dir: '' };
    }

    if (activeFolderPickerPromise) {
      return activeFolderPickerPromise;
    }

    const runPicker = (async () => {
      const rawInit = typeof initialDir === 'string' ? initialDir.trim() : '';
      const safeInitDir = rawInit && isValidWorkspaceDir(rawInit) ? resolve(rawInit) : '';
      const pickerTitle = title || pickLang(lang, 'Выберите папку', 'Select folder');
      const pickerEnv = {
        ...process.env,
        AG_PICKER_INITIAL_DIR: safeInitDir,
        AG_PICKER_TITLE: pickerTitle,
      };

      let picked = '';
      const pickerController = new AbortController();
      activeFolderPickerController = pickerController;
      if (process.platform === 'win32') {
        const psScript = [
          '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8',
          'Add-Type -AssemblyName System.Windows.Forms',
          '[System.Windows.Forms.Application]::EnableVisualStyles()',
          '$dlg = New-Object System.Windows.Forms.FolderBrowserDialog',
          "$dlg.Description = if ($env:AG_PICKER_TITLE) { $env:AG_PICKER_TITLE } else { 'Select folder' }",
          `$dlg.ShowNewFolderButton = ${allowNewFolder ? '$true' : '$false'}`,
          'if ($env:AG_PICKER_INITIAL_DIR -and (Test-Path -LiteralPath $env:AG_PICKER_INITIAL_DIR -PathType Container)) { $dlg.SelectedPath = $env:AG_PICKER_INITIAL_DIR }',
          "$owner = New-Object System.Windows.Forms.Form -Property @{ TopMost = $true; ShowInTaskbar = $false; FormBorderStyle = 'None'; Opacity = 0; Width = 1; Height = 1; StartPosition = 'CenterScreen' }",
          '$owner.Show()',
          '$owner.Activate()',
          '$res = $dlg.ShowDialog($owner)',
          '$owner.Close()',
          '$owner.Dispose()',
          'if ($res -eq [System.Windows.Forms.DialogResult]::OK -and $dlg.SelectedPath) { [Console]::Out.Write($dlg.SelectedPath) }',
        ].join('; ');
        try {
          const { stdout } = await execFileAsync(
            'powershell.exe',
            ['-NoProfile', '-NonInteractive', '-STA', '-Command', psScript],
            { timeout: 120000, windowsHide: true, env: pickerEnv, maxBuffer: 1024 * 1024, signal: pickerController.signal }
          );
          picked = String(stdout || '').trim();
        } catch (psErr) {
          if (psErr?.name === 'AbortError' || pickerController.signal.aborted) {
            return { ok: true, cancelled: true, workspaceRoot: '', dir: '' };
          }
          logServerErr('folder_picker_win32_failed', psErr);
          if (psErr?.code === 1 && !String(psErr?.stderr || '').trim()) {
            return { ok: true, cancelled: true, workspaceRoot: '', dir: '' };
          }
          throw new Error(pickLang(lang, 'Не удалось открыть системный диалог выбора папки', 'Failed to open native folder picker dialog'));
        }
      } else if (process.platform === 'darwin') {
        const osaScript = [
          'set initDir to system attribute "AG_PICKER_INITIAL_DIR"',
          'set dlgTitle to system attribute "AG_PICKER_TITLE"',
          'if initDir is not "" then',
          '  POSIX path of (choose folder with prompt dlgTitle default location (POSIX file initDir))',
          'else',
          '  POSIX path of (choose folder with prompt dlgTitle)',
          'end if',
        ].join('\n');
        try {
          const { stdout } = await execFileAsync('osascript', ['-e', osaScript], {
            timeout: 120000,
            env: pickerEnv,
            maxBuffer: 1024 * 1024,
            signal: pickerController.signal,
          });
          picked = String(stdout || '').trim();
        } catch (err) {
          if (err?.name === 'AbortError' || pickerController.signal.aborted) {
            return { ok: true, cancelled: true, workspaceRoot: '', dir: '' };
          }
          const msg = String(err?.stderr || err?.message || '');
          if (err?.code === 1 || /user canceled|-128/i.test(msg)) {
            return { ok: true, cancelled: true, workspaceRoot: '', dir: '' };
          }
          throw err;
        }
      } else {
        const zenityArgs = ['--file-selection', '--directory', `--title=${pickerTitle}`];
        if (safeInitDir) zenityArgs.push(`--filename=${safeInitDir.replace(/\/+$/, '')}/`);
        try {
          const { stdout } = await execFileAsync('zenity', zenityArgs, {
            timeout: 120000,
            env: pickerEnv,
            maxBuffer: 1024 * 1024,
            signal: pickerController.signal,
          });
          picked = String(stdout || '').trim();
        } catch (zenErr) {
          if (zenErr?.name === 'AbortError' || pickerController.signal.aborted) {
            return { ok: true, cancelled: true, workspaceRoot: '', dir: '' };
          }
          if (zenErr?.code === 1) {
            return { ok: true, cancelled: true, workspaceRoot: '', dir: '' };
          }
          if (zenErr?.code === 'ENOENT') {
            const kdArgs = ['--getexistingdirectory', safeInitDir || homedir(), '--title', pickerTitle];
            try {
              const { stdout } = await execFileAsync('kdialog', kdArgs, {
                timeout: 120000,
                env: pickerEnv,
                maxBuffer: 1024 * 1024,
                signal: pickerController.signal,
              });
              picked = String(stdout || '').trim();
            } catch (kdErr) {
              if (kdErr?.name === 'AbortError' || pickerController.signal.aborted) {
                return { ok: true, cancelled: true, workspaceRoot: '', dir: '' };
              }
              if (kdErr?.code === 1) {
                return { ok: true, cancelled: true, workspaceRoot: '', dir: '' };
              }
              throw kdErr;
            }
          } else {
            throw zenErr;
          }
        }
      }

      if (!picked) {
        return { ok: true, cancelled: true, workspaceRoot: '', dir: '' };
      }
      if (!isValidWorkspaceDir(picked)) {
        return {
          ok: false,
          error: pickLang(lang, 'Выбранная папка недоступна', 'Selected folder is inaccessible'),
        };
      }
      const abs = resolve(picked);
      return {
        ok: true,
        cancelled: false,
        workspaceRoot: abs,
        dir: abs,
        projectName: basename(abs) || abs,
      };
    })();

    activeFolderPickerPromise = runPicker;
    try {
      return await runPicker;
    } finally {
      activeFolderPickerController = null;
      if (activeFolderPickerPromise === runPicker) {
        activeFolderPickerPromise = null;
      }
    }
  }

  registerCleanup(() => {
    if (activeFolderPickerController) {
      try { activeFolderPickerController.abort('panel_closing'); } catch {}
      activeFolderPickerController = null;
    }
    composerHandoff.clear();
    invalidateReadCaches();
  });

  const runAllCleanups = () => {
    if (resourcesCleaned) return;
    resourcesCleaned = true;
    for (const fn of cleanupFns) {
      try { fn(); } catch {}
    }
  };

  return {
    app,
    Response,
    options,
    panelDir,
    pluginRoot,
    uiHtmlPath,
    panelLoadedVersion,
    panelServerStartedAt,
    execFileAsync,
    resolveUpdaterRoot,
    logServerErr,
    logServerInfo,
    clampFiniteInt,
    resolveReq,
    hasRequestContext,
    ensureMethodReq,
    isRouteAuthorized,
    setSecurityMiddlewareActive(active) {
      securityMiddlewareActive = Boolean(active);
    },
    isSecurityMiddlewareActive() {
      return securityMiddlewareActive;
    },
    setActiveHttpServer(server) {
      activeHttpServer = server;
    },
    getActiveHttpServer() {
      return activeHttpServer;
    },
    getUiBuildVersion,
    resolveCachedHtml,
    servePanelHtmlPage,
    parseOpenWorkspacesFromRequest,
    parseActiveConversationIdFromRequest,
    resolvePanelWorkspaceFromRequest,
    sharedState,
    composerHandoff,
    openNativeFolderPicker,
    createMemoizedSnapshot: createManagedSnapshotCache,
    invalidateReadCaches,
    getStateFileFingerprint,
    registerCleanup,
    runAllCleanups,
  };
}
