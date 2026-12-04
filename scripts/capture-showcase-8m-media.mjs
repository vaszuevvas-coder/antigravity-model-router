#!/usr/bin/env node
/**
 * @file capture-showcase-8m-media.mjs
 * @description Неразрушающий живой захват панели управления The Tunnel и WebGL2-карты
 *   реального репозитория D:\ag-mega-bench\vite для 8-минутного видео (`1920x1080`).
 *   Снимает чистые PNG без вшитого курсора и сохраняет точные DOM-координаты (`rects`)
 *   всех кнопок и узлов в `.cache/showcase-8m-frames/manifest.json`.
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { execFileSync, spawn } from 'node:child_process';
import http from 'node:http';
import { createFfmpegPipeController, killBrowser } from './lib/media-runtime.mjs';
import { SHOWCASE_META } from './showcase-8m-data.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');
const OUT_ROOT = path.join(ROOT_DIR, '.cache', 'showcase-8m-frames');
const VITE_REPO = SHOWCASE_META.repoPath;

function findBrowserExecutable() {
  const envOverride = process.env.CDP_BROWSER_PATH || process.env.CHROME_PATH || process.env.EDGE_PATH;
  if (envOverride && fs.existsSync(envOverride)) return envOverride;
  const pf = process.env.ProgramFiles || 'C:\\Program Files';
  const pf86 = process.env['ProgramFiles(x86)'] || 'C:\\Program Files (x86)';
  const local = process.env.LOCALAPPDATA || '';
  const candidates = process.platform === 'win32'
    ? [
        path.join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
        path.join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
        path.join(local, 'Microsoft', 'Edge', 'Application', 'msedge.exe'),
        path.join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'),
      ]
    : ['/usr/bin/google-chrome', '/usr/bin/chromium', '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome'];
  return candidates.find((p) => p && fs.existsSync(p)) || null;
}

export function createIsolatedSidecarAppClass() {
  return class IsolatedSidecarApp {
    constructor() {
      this._pages = new Map();
      this._apis = new Map();
      this._server = null;
    }
    page(p, handler) { this._pages.set(p, handler); }
    api(p, handler, method = 'POST') {
      if (!this._apis.has(p)) this._apis.set(p, new Map());
      this._apis.get(p).set(method.toUpperCase(), handler);
    }
    get port() { return this._server?.address()?.port || 0; }
    run() {
      const server = http.createServer(async (req, res) => {
        try {
          const u = new URL(req.url || '/', 'http://127.0.0.1');
          if (req.method === 'GET' && u.pathname === '/preload.js') {
            res.writeHead(200, { 'Content-Type': 'application/javascript; charset=utf-8' });
            res.end('/* showcase 8m capture preload */');
            return;
          }
          if (req.method === 'GET' && this._pages.has(u.pathname)) {
            const r = await this._pages.get(u.pathname)();
            res.writeHead(r?.status || 200, {
              'Content-Type': r?.contentType || 'text/html; charset=utf-8',
              ...(r?.headers || {}),
            });
            res.end(r?.body ?? String(r || ''));
            return;
          }
          if (this._apis.has(u.pathname)) {
            const handler = this._apis.get(u.pathname).get(req.method);
            if (!handler) {
              res.writeHead(405, { 'Content-Type': 'application/json; charset=utf-8' });
              res.end(JSON.stringify({ ok: false, error: 'Method Not Allowed' }));
              return;
            }
            const chunks = [];
            req.on('error', () => {
              if (!res.headersSent) {
                res.writeHead(400, { 'Content-Type': 'application/json; charset=utf-8' });
                res.end(JSON.stringify({ ok: false, error: 'Request stream error' }));
              }
            });
            req.on('data', (c) => chunks.push(Buffer.isBuffer(c) ? c : Buffer.from(c)));
            req.on('end', async () => {
              try {
                const body = chunks.length ? Buffer.concat(chunks).toString('utf8') : '';
                const data = {};
                for (const [k, v] of u.searchParams.entries()) {
                  if (k.toLowerCase() !== 'token') data[k] = v;
                }
                if (body) Object.assign(data, JSON.parse(body));
                const result = await handler(data, req);
                if (result && typeof result === 'object' && result.contentType && result.body !== undefined) {
                  res.writeHead(result.status || 200, {
                    'Content-Type': result.contentType,
                    ...(result.headers || {}),
                  });
                  res.end(result.body);
                  return;
                }
                res.writeHead(typeof result?.status === 'number' ? result.status : 200, {
                  'Content-Type': 'application/json; charset=utf-8',
                });
                res.end(JSON.stringify(result));
              } catch (err) {
                if (!res.headersSent) {
                  res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
                  res.end(JSON.stringify({ ok: false, error: err?.message || 'Internal Error' }));
                }
              }
            });
            return;
          }
          res.writeHead(404);
          res.end('Not found');
        } catch (err) {
          if (!res.headersSent) {
            res.writeHead(500, { 'Content-Type': 'application/json; charset=utf-8' });
            res.end(JSON.stringify({ ok: false, error: err?.message || 'Internal Error' }));
          }
        }
      });
      this._server = server;
      return new Promise((resolveListen, rejectListen) => {
        server.once('error', rejectListen);
        server.listen(0, '127.0.0.1', () => {
          server.off('error', rejectListen);
          resolveListen(server);
        });
      });
    }
    close() {
      const srv = this._server;
      this._server = null;
      if (!srv) return Promise.resolve();
      try { srv.closeAllConnections?.(); } catch {}
      return new Promise((resolveClose) => srv.close(() => resolveClose()));
    }
  };
}

export function buildShowcaseBrowserArgs(userDataDir) {
  return [
    '--headless=new',
    '--use-angle=swiftshader',
    '--enable-unsafe-swiftshader',
    '--enable-webgl',
    '--no-first-run',
    '--no-default-browser-check',
    '--remote-debugging-port=0',
    '--window-size=1440,900',
    '--force-color-profile=srgb',
    `--user-data-dir=${userDataDir}`,
    'about:blank',
  ];
}

async function launchBrowserCdp(browserExe, userDataDir) {
  const proc = spawn(browserExe, buildShowcaseBrowserArgs(userDataDir), {
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });

  let ws = null;
  try {
    const { cdpPort } = await new Promise((resolveUrl, rejectUrl) => {
      let logs = '';
      let settled = false;
      const cleanup = () => {
        clearTimeout(timer);
        proc.stderr?.off('data', onData);
        proc.stdout?.off('data', onData);
        proc.stderr?.resume();
        proc.stdout?.resume();
        proc.off('error', onError);
        proc.off('exit', onExit);
      };
      const fail = (err) => {
        if (settled) return;
        settled = true;
        cleanup();
        rejectUrl(err);
      };
      const timer = setTimeout(() => fail(new Error(`CDP timeout:\n${logs}`)), 15000);
      const onError = (err) => fail(err);
      const onExit = (code, sig) => fail(new Error(`Browser exited (${code ?? sig}):\n${logs}`));
      const onData = (chunk) => {
        if (settled) return;
        logs += chunk.toString('utf8');
        const m = logs.match(/DevTools listening on (ws:\/\/127\.0\.0\.1:(\d+)\/[^\s\r\n]+)/i);
        if (m) {
          settled = true;
          cleanup();
          resolveUrl({ cdpPort: Number(m[2]) });
        }
      };
      proc.stderr?.on('data', onData);
      proc.stdout?.on('data', onData);
      proc.once('error', onError);
      proc.once('exit', onExit);
    });

    let pageWsUrl = null;
    const dl = Date.now() + 8000;
    while (Date.now() < dl && !pageWsUrl && proc.exitCode === null && proc.signalCode === null) {
      try {
        const res = await fetch(`http://127.0.0.1:${cdpPort}/json/list`, {
          signal: AbortSignal.timeout(Math.max(250, Math.min(2000, dl - Date.now()))),
        });
        if (res.ok) {
          const list = await res.json();
          const t = Array.isArray(list) ? list.find((x) => x?.type === 'page' && x?.webSocketDebuggerUrl) : null;
          if (t) pageWsUrl = t.webSocketDebuggerUrl;
        }
      } catch {}
      if (!pageWsUrl && proc.exitCode === null && proc.signalCode === null) await new Promise((r) => setTimeout(r, 80));
    }
    if (!pageWsUrl) throw new Error('No CDP page target found');

    ws = new WebSocket(pageWsUrl);
    await new Promise((resolveOpen, rejectOpen) => {
      let settled = false;
      const cleanup = () => {
        clearTimeout(timer);
        ws.removeEventListener('open', onOpen);
        ws.removeEventListener('error', onErr);
        ws.removeEventListener('close', onClose);
      };
      const onOpen = () => { if (!settled) { settled = true; cleanup(); resolveOpen(); } };
      const onErr = (e) => { if (!settled) { settled = true; cleanup(); rejectOpen(e?.error || new Error('CDP WS err')); } };
      const onClose = () => { if (!settled) { settled = true; cleanup(); rejectOpen(new Error('CDP WS closed')); } };
      const timer = setTimeout(() => { if (!settled) { settled = true; cleanup(); rejectOpen(new Error('CDP WS timeout')); } }, 10000);
      ws.addEventListener('open', onOpen, { once: true });
      ws.addEventListener('error', onErr, { once: true });
      ws.addEventListener('close', onClose, { once: true });
    });

    let nextId = 1;
    let closed = false;
    const pending = new Map();
    const waiters = new Set();

    const failAll = (err) => {
      if (closed) return;
      closed = true;
      for (const [id, entry] of pending.entries()) {
        pending.delete(id);
        clearTimeout(entry.timer);
        entry.reject(err);
      }
      for (const w of Array.from(waiters)) {
        waiters.delete(w);
        clearTimeout(w.timer);
        w.reject(err);
      }
    };

    ws.addEventListener('close', () => failAll(new Error('CDP closed')));
    ws.addEventListener('error', (e) => failAll(e?.error || new Error('CDP err')));
    ws.addEventListener('message', (ev) => {
      let msg;
      try { msg = JSON.parse(String(ev.data)); } catch { return; }
      if (msg.id && pending.has(msg.id)) {
        const { resolve, reject, timer } = pending.get(msg.id);
        pending.delete(msg.id);
        clearTimeout(timer);
        if (msg.error) reject(new Error(msg.error.message || JSON.stringify(msg.error)));
        else resolve(msg.result);
      } else if (msg.method) {
        for (const w of [...waiters]) {
          if (w.method === msg.method) {
            waiters.delete(w);
            clearTimeout(w.timer);
            w.resolve(msg.params);
          }
        }
      }
    });

    const send = (method, params = {}, timeoutMs = 25000) => new Promise((resolve, reject) => {
      if (closed || ws.readyState !== WebSocket.OPEN) return reject(new Error(`CDP closed for ${method}`));
      const id = nextId++;
      const timer = setTimeout(() => { pending.delete(id); reject(new Error(`CDP timeout: ${method}`)); }, timeoutMs);
      pending.set(id, { resolve, reject, timer });
      try { ws.send(JSON.stringify({ id, method, params })); } catch (err) {
        pending.delete(id); clearTimeout(timer); reject(err);
      }
    });

    const waitForEvent = (method, timeoutMs = 15000) => new Promise((resolve, reject) => {
      if (closed || ws.readyState !== WebSocket.OPEN) return reject(new Error(`CDP closed for ${method}`));
      const w = { method, resolve, reject, timer: null };
      w.timer = setTimeout(() => { waiters.delete(w); reject(new Error(`Event timeout: ${method}`)); }, timeoutMs);
      waiters.add(w);
    });

    const evaluate = async (fn, ...args) => {
      const expression = `(${fn.toString()})(...${JSON.stringify(args)})`;
      const res = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, 30000);
      if (res?.exceptionDetails) {
        throw new Error(res.exceptionDetails.exception?.description || res.exceptionDetails.text || 'CDP eval error');
      }
      return res?.result?.value;
    };

    return {
      send,
      waitForEvent,
      evaluate,
      close() {
        failAll(new Error('CDP client closed'));
        try { ws.close(); } catch {}
        killBrowser(proc);
      },
    };
  } catch (err) {
    try { ws?.close?.(); } catch {}
    killBrowser(proc);
    throw err;
  }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

async function capturePng(cdp, outFile) {
  const shot = await cdp.send('Page.captureScreenshot', { format: 'png' });
  if (!shot?.data) throw new Error(`Empty screenshot for ${outFile}`);
  fs.mkdirSync(path.dirname(outFile), { recursive: true });
  fs.writeFileSync(outFile, Buffer.from(shot.data, 'base64'));
}

async function recordLiveClip(cdp, outMp4Path, { frames = 150, fps = 30, onFrame }) {
  fs.mkdirSync(path.dirname(outMp4Path), { recursive: true });
  const ff = spawn('ffmpeg', [
    '-y', '-f', 'image2pipe', '-vcodec', 'png', '-framerate', String(fps), '-i', '-',
    '-c:v', 'libx264', '-preset', 'fast', '-crf', '17', '-profile:v', 'main',
    '-pix_fmt', 'yuv420p', '-g', '10', '-bf', '0', '-movflags', '+faststart',
    outMp4Path,
  ], { stdio: ['pipe', 'ignore', 'pipe'], windowsHide: true });

  const ffCtrl = createFfmpegPipeController(ff, {
    writeTimeoutMs: 60000,
    finishTimeoutMs: 120000,
    errorPrefix: 'FFmpeg clip encode failed',
  });

  try {
    for (let f = 0; f < frames; f++) {
      const p = frames > 1 ? f / (frames - 1) : 1;
      if (typeof onFrame === 'function') await onFrame(f, p, frames);
      const shot = await cdp.send('Page.captureScreenshot', { format: 'png' });
      if (!shot?.data) throw new Error(`Empty frame ${f} for ${outMp4Path}`);
      const buf = Buffer.from(shot.data, 'base64');
      await ffCtrl.writeFrame(buf);
    }
    await ffCtrl.finish();
  } catch (err) {
    ffCtrl.abort();
    throw err;
  }
}

async function collectDomRects(cdp, selectorsMap) {
  return cdp.evaluate((map) => {
    const out = {};
    for (const [key, sel] of Object.entries(map)) {
      const el = document.querySelector(sel);
      if (!el) continue;
      const r = el.getBoundingClientRect();
      if (r.width > 0 && r.height > 0) {
        out[key] = {
          x: Math.round(r.left),
          y: Math.round(r.top),
          w: Math.round(r.width),
          h: Math.round(r.height),
          cx: Math.round(r.left + r.width / 2),
          cy: Math.round(r.top + r.height / 2),
        };
      }
    }
    return out;
  }, selectorsMap);
}

function readCodeExcerpt(absFile, startLine = 1, endLine = 34) {
  if (!fs.existsSync(absFile)) return [];
  const lines = fs.readFileSync(absFile, 'utf8').split(/\r?\n/);
  return lines.slice(startLine - 1, endLine).map((text, idx) => ({
    line: startLine + idx,
    text,
  }));
}

const ISOLATED_CAPTURE_ENV_KEYS = [
  'TUNNEL_TEST_STATE_PATH',
  'TUNNEL_CACHE_DIR',
  'TUNNEL_TEST_ISOLATE_INSTALLED',
  'SIDECAR_TOKEN',
  'ANTIGRAVITY_SIDECAR_UI_TOKEN',
];

export function isolateCaptureEnv(env, { statePath, cacheDir }) {
  const prevEnv = {};
  for (const key of ISOLATED_CAPTURE_ENV_KEYS) {
    prevEnv[key] = env[key];
  }
  env.TUNNEL_TEST_STATE_PATH = statePath;
  env.TUNNEL_CACHE_DIR = cacheDir;
  env.TUNNEL_TEST_ISOLATE_INSTALLED = '1';
  delete env.SIDECAR_TOKEN;
  delete env.ANTIGRAVITY_SIDECAR_UI_TOKEN;
  return prevEnv;
}

export function restoreCaptureEnv(env, prevEnv) {
  if (!prevEnv || typeof prevEnv !== 'object') return;
  for (const [k, v] of Object.entries(prevEnv)) {
    if (v === undefined) delete env[k];
    else env[k] = v;
  }
}

export function buildSidecarPanelStartOptions(SidecarAppClass) {
  return { port: 0, SidecarAppClass, expectedToken: '' };
}

export function resolveCaptureExecutionPlan(argv = [], outRoot = OUT_ROOT) {
  const args = Array.isArray(argv) ? argv : [];
  const clipsOnlyMode = args.includes('--clips-only');
  const statesOnlyMode = args.includes('--states-only');
  const composerClipOnlyMode = args.includes('--composer-clip-only');
  if (clipsOnlyMode && statesOnlyMode) {
    throw new Error('Нельзя одновременно указывать --clips-only и --states-only');
  }
  const manifestPath = path.join(outRoot, 'manifest.json');
  let existingManifest = null;
  if (clipsOnlyMode && !composerClipOnlyMode) {
    if (!fs.existsSync(manifestPath)) {
      throw new Error(
        `--clips-only требует существующий manifest.json (${manifestPath}). Сначала выполните полный захват или --states-only.`
      );
    }
    const parsed = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error(`Повреждённый manifest.json для --clips-only: ${manifestPath}`);
    }
    existingManifest = parsed;
  } else if (statesOnlyMode && fs.existsSync(manifestPath)) {
    existingManifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));
  }
  return {
    clipsOnlyMode,
    statesOnlyMode,
    composerClipOnlyMode,
    manifestPath,
    existingManifest,
    shouldCleanOutRoot: !clipsOnlyMode && !statesOnlyMode && !composerClipOnlyMode,
    shouldCaptureCockpitStates: !clipsOnlyMode && !composerClipOnlyMode,
    shouldCaptureMapStates: !clipsOnlyMode && !composerClipOnlyMode,
  };
}

export function shouldSkipCockpitSnap({ clipsOnlyMode = false, composerClipOnlyMode = false } = {}) {
  return Boolean(clipsOnlyMode || composerClipOnlyMode);
}

export async function captureSettingsCockpitSequence({ cdp, collectCockpitRects, snapCockpit }) {
  // Settings (Language & Profile), Safety accordion (Hooks & Safety), EN/RU switch, Scale
  await cdp.evaluate(async () => {
    if (typeof setPanelFullTab === 'function') setPanelFullTab('settings', { silent: true });
    if (typeof setSettingsTopView === 'function') setSettingsTopView('profile');
    await new Promise((r) => setTimeout(r, 260));
  });
  await collectCockpitRects({
    'cockpit:settingsLanguageGroup': '#settingsLanguageGroup',
    'cockpit:langRuBtn': '#settingsLanguageGroup [data-lang="ru"]',
    'cockpit:langEnBtn': '#settingsLanguageGroup [data-lang="en"]',
  });
  await snapCockpit('cockpit_tab_settings');

  await cdp.evaluate(async () => {
    if (typeof setSettingsTopView === 'function') setSettingsTopView('safety');
    await new Promise((r) => setTimeout(r, 240));
  });
  await collectCockpitRects({
    'cockpit:safetyPresetGroup': '#safetyPresetGroup',
    'cockpit:safetyContoursBtn': '#safetyContoursSection .tune-section-head',
  });
  await cdp.evaluate(async () => {
    if (typeof toggleInlineSection === 'function') toggleInlineSection('safetyContoursSection');
    await new Promise((r) => setTimeout(r, 220));
  });
  await snapCockpit('cockpit_safety_open');

  await cdp.evaluate(async () => {
    if (typeof toggleInlineSection === 'function') toggleInlineSection('safetyContoursSection');
    if (typeof setSettingsTopView === 'function') setSettingsTopView('profile');
    if (typeof setUiLanguage === 'function') await setUiLanguage('en');
    await new Promise((r) => setTimeout(r, 300));
  });
  await snapCockpit('cockpit_settings_en');

  await cdp.evaluate(async () => {
    if (typeof setUiLanguage === 'function') await setUiLanguage('ru');
    if (typeof applyPanelUiScaleDom === 'function') applyPanelUiScaleDom('115', false);
    await new Promise((r) => setTimeout(r, 260));
  });
  await snapCockpit('cockpit_scale_115');
  await cdp.evaluate(async () => {
    if (typeof applyPanelUiScaleDom === 'function') applyPanelUiScaleDom('auto', false);
    if (typeof setPanelFullTab === 'function') setPanelFullTab('cockpit', { silent: true });
    await new Promise((r) => setTimeout(r, 220));
  });
}

export const VALID_PG_NODE_LIMIT_OPTIONS = Object.freeze(['220', '1500', '5000', '15000']);

export async function collectMapToolbarRectsSequence({ cdp, collectCockpitRects }) {
  await collectCockpitRects({
    'map:pgLevelFoldersBtn': '#pgLevelFoldersBtn',
    'map:pgLevelFilesBtn': '#pgLevelFilesBtn',
    'map:pgLevelSymbolsBtn': '#pgLevelSymbolsBtn',
    'map:pgLensArchBtn': '#pgLensArchBtn',
    'map:pgLensBlastBtn': '#pgLensBlastBtn',
    'map:pgLensCyclesBtn': '#pgLensCyclesBtn',
    'map:pgLensHotspotsBtn': '#pgLensHotspotsBtn',
    'map:pgLensPathBtn': '#pgLensPathBtn',
    'map:pgViewPopoverBtn': '#pgViewPopoverBtn',
  });
  await cdp.evaluate(async () => {
    if (typeof pgState === 'undefined' || pgState.openPopover !== 'view') {
      if (typeof pgToggleToolbarPopover === 'function') pgToggleToolbarPopover('view');
    }
    await new Promise((r) => setTimeout(r, 60));
  });
  try {
    await collectCockpitRects({
      'map:pgToggleWebglBtn': '#pgToggleWebglBtn',
      'map:pgLimitSelect': '#pgLimitSelect',
    });
  } finally {
    await cdp.evaluate(() => {
      if (typeof pgCloseToolbarPopovers === 'function') pgCloseToolbarPopovers();
    });
  }
}

export async function setNodeLimitAndAwaitGraphInPage(limitValue, opts = {}) {
  const allowedLimits = ['220', '1500', '5000', '15000'];
  const strVal = String(limitValue ?? '').trim();
  if (!allowedLimits.includes(strVal)) {
    throw new Error(`Invalid #pgLimitSelect option: "${strVal}" (expected one of ${allowedLimits.join(', ')})`);
  }
  const viewLevel = opts?.viewLevel || '';
  const lens = opts?.lens || '';
  const enableWebgl = Boolean(opts?.enableWebgl);
  const timeoutMs = Number.isFinite(opts?.timeoutMs) ? opts.timeoutMs : 18000;
  const pollMs = Number.isFinite(opts?.pollMs) ? opts.pollMs : 80;
  const settleMs = Number.isFinite(opts?.settleMs) ? opts.settleMs : 250;

  if (typeof pgState !== 'undefined' && pgState) {
    if (pgState.mode !== 'global') {
      pgState.mode = 'global';
      pgState.focusFile = '';
    }
    if (viewLevel && pgState.viewLevel === 'symbols' && typeof pgSetViewLevel === 'function') {
      await pgSetViewLevel(viewLevel);
    }
  }

  const sel = typeof document !== 'undefined' ? document.getElementById('pgLimitSelect') : null;
  if (sel) {
    if (sel.options && sel.options.length > 0) {
      const hasOption = Array.from(sel.options).some((opt) => String(opt?.value) === strVal);
      if (!hasOption) {
        throw new Error(`#pgLimitSelect does not contain option "${strVal}"`);
      }
    }
    sel.value = strVal;
  }

  let startedViaLimitChange = false;
  if (typeof pgChangeNodeLimit === 'function') {
    await pgChangeNodeLimit(strVal);
    startedViaLimitChange = Boolean(typeof pgState !== 'undefined' && pgState?.loading);
  } else if (typeof pgState !== 'undefined' && pgState) {
    pgState.maxNodes = Number(strVal);
  }
  if (!startedViaLimitChange && typeof pgLoadGraph === 'function') {
    await pgLoadGraph({ silent: true });
  }

  const deadline = Date.now() + timeoutMs;
  while (Date.now() < deadline) {
    if (
      typeof pgState !== 'undefined' &&
      !pgState.loading &&
      Array.isArray(pgState.nodes) &&
      pgState.nodes.length > 0
    ) {
      break;
    }
    await new Promise((r) => setTimeout(r, pollMs));
  }

  if (
    typeof pgState === 'undefined' ||
    pgState.loading ||
    !Array.isArray(pgState.nodes) ||
    pgState.nodes.length === 0
  ) {
    const nodeCount = typeof pgState !== 'undefined' && Array.isArray(pgState.nodes) ? pgState.nodes.length : 0;
    const isLoading = typeof pgState !== 'undefined' ? Boolean(pgState.loading) : null;
    throw new Error(
      `Project Graph reload for node limit ${strVal} timed out or returned empty graph (loading=${isLoading}, nodes=${nodeCount})`
    );
  }

  if (viewLevel && typeof pgSetViewLevel === 'function') {
    await pgSetViewLevel(viewLevel);
  }
  if (lens && typeof pgSetLens === 'function') {
    await pgSetLens(lens);
  }
  if (enableWebgl && pgState && !pgState.webglActive && pgState.renderMode !== 'webgl2' && typeof pgToggleFilter === 'function') {
    pgToggleFilter('webgl');
  }
  if (settleMs > 0) {
    await new Promise((r) => setTimeout(r, settleMs));
  }
  return {
    limit: Number(strVal),
    nodes: pgState.nodes.length,
    loading: Boolean(pgState.loading),
    viewLevel: pgState.viewLevel || '',
    lens: pgState.lens || '',
    renderMode: pgState.renderMode || '',
  };
}

export function focusHubNodeInPage() {
  const nodes = (pgState.nodes || []).filter((n) => !n.isFolder);
  const hub =
    nodes.find((n) => /packages\/vite\/src\/node\/config\.ts$/i.test(n.id || '')) ||
    nodes.find((n) => /config\.ts$/i.test(n.id || '')) ||
    [...nodes].sort((a, b) => ((b.inDeg || 0) + (b.outDeg || 0)) - ((a.inDeg || 0) + (a.outDeg || 0)))[0];
  if (!hub) return null;
  if (typeof pgSelectNodeById === 'function') pgSelectNodeById(hub.id);
  pgState.camX = hub.x - 40;
  pgState.camY = hub.y;
  pgState.camScale = Math.min(2.35, Math.max(1.65, (pgState.camScale || 1) * 1.9));
  const sx = (hub.x - pgState.camX) * pgState.camScale + pgState.width / 2;
  const sy = (hub.y - pgState.camY) * pgState.camScale + pgState.height / 2;
  if (typeof pgUpdateHoverTooltip === 'function') pgUpdateHoverTooltip(hub, sx, sy);
  if (typeof pgDrawGraph === 'function') pgDrawGraph();
  const cr = document.getElementById('projectGraphCanvas')?.getBoundingClientRect();
  return {
    hubId: hub.id,
    inDeg: hub.inDeg || 0,
    outDeg: hub.outDeg || 0,
    screenRect: {
      x: Math.round((cr?.left || 0) + sx - 24),
      y: Math.round((cr?.top || 0) + sy - 24),
      w: 48,
      h: 48,
      cx: Math.round((cr?.left || 0) + sx),
      cy: Math.round((cr?.top || 0) + sy),
    },
  };
}

export async function activateBlastLensAndSelectHubInPage(hubId) {
  if (typeof pgUpdateHoverTooltip === 'function') pgUpdateHoverTooltip(null, 0, 0);
  if (typeof pgSetLens === 'function') await pgSetLens('blast');
  await new Promise((r) => setTimeout(r, 450));
  if (hubId && typeof pgSelectNodeById === 'function') pgSelectNodeById(hubId);
  await new Promise((r) => setTimeout(r, 450));
}

export async function activatePathLensInPage(settleMs = 650) {
  const nodes = (pgState.nodes || []).filter((n) => !n.isFolder);
  const fromN = nodes.find((n) => /cli\.ts$/i.test(n.id || '')) || nodes[0];
  const toN = nodes.find((n) => /config\.ts$/i.test(n.id || '')) || nodes[Math.min(5, nodes.length - 1)];
  if (fromN && toN && typeof pgQueryGraphPath === 'function') {
    await pgQueryGraphPath(fromN.id, toN.id);
  } else if (typeof pgSetLens === 'function') {
    if (fromN && toN) {
      pgState.pathFrom = fromN.id;
      pgState.pathTo = toN.id;
    }
    await pgSetLens('path');
  }
  if (settleMs > 0) {
    await new Promise((r) => setTimeout(r, settleMs));
  }
}

export function focusTopSymbolNodeInPage() {
  const nodes = pgState?.nodes || [];
  const hub = [...nodes].sort((a, b) => ((b.inDeg || 0) + (b.outDeg || 0)) - ((a.inDeg || 0) + (a.outDeg || 0)))[0];
  if (hub) {
    if (typeof pgSelectNodeById === 'function') pgSelectNodeById(hub.id);
    pgState.camX = hub.x - 40;
    pgState.camY = hub.y;
    pgState.camScale = Math.min(2.4, (pgState.camScale || 1) * 1.85);
    if (typeof pgDrawGraph === 'function') pgDrawGraph();
  }
}

export async function activateClipOrbitBlastInPage(hubId) {
  if (hubId && typeof pgSelectNodeById === 'function') pgSelectNodeById(hubId);
  if (typeof pgSetLens === 'function') await pgSetLens('blast');
  await new Promise((r) => setTimeout(r, 180));
}

async function main() {
  const plan = resolveCaptureExecutionPlan(process.argv, OUT_ROOT);
  const {
    clipsOnlyMode,
    statesOnlyMode,
    composerClipOnlyMode,
    manifestPath,
    existingManifest,
    shouldCleanOutRoot,
    shouldCaptureCockpitStates,
    shouldCaptureMapStates,
  } = plan;

  if (!fs.existsSync(VITE_REPO)) {
    throw new Error(`Тестовый репозиторий Vite не найден: ${VITE_REPO}`);
  }
  const browserExe = findBrowserExecutable();
  if (!browserExe) throw new Error('Headless Edge/Chrome не найден');

  let prevEnv = null;
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tunnel-8m-cap-'));
  let app = null;
  let cdp = null;
  let ramEngine = null;
  let shutdownCpuPool = null;
  let destroyOllamaKeepAliveAgents = null;

  try {
    const isoStatePath = path.join(tmpDir, 'router-state.json');
    const isoCacheDir = path.join(tmpDir, 'cache');
    const framesDir = path.join(OUT_ROOT, 'states');
    if (shouldCleanOutRoot) {
      fs.rmSync(OUT_ROOT, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    }
    fs.mkdirSync(isoCacheDir, { recursive: true });
    fs.mkdirSync(framesDir, { recursive: true });

    const baseState = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'router-state.json'), 'utf8'));
    const demoState = {
      ...baseState,
      uiLanguage: 'ru',
      panelTheme: 'glass_teal',
      panelViewMode: 'full',
      panelFullTab: 'cockpit',
      hardwareProfiled: true,
      onboardingCompleted: true,
      subscriptionTier: 'ultra',
      ramCacheEnabled: true,
      ramMaxBudgetMb: 16384,
      cpuMulticoreEnabled: true,
      cpuMaxThreads: 16,
      gpuEnabled: true,
      gpuMaxVramMb: 12288,
      sentinelEnabled: true,
      quotaPacerEnabled: true,
      autoSpecMode: 'auto',
      autoSpecOutput: 'thinking',
      debugLogMode: 'errors',
    };
    fs.writeFileSync(isoStatePath, JSON.stringify(demoState, null, 2), 'utf8');

    prevEnv = isolateCaptureEnv(process.env, { statePath: isoStatePath, cacheDir: isoCacheDir });

    console.log('[1/4] Прогрев D:\\ag-mega-bench\\vite в RamMemoryEngine и чтение реальных фрагментов кода...');
    const { RamMemoryEngine } = await import('../core/ram-memory-engine.mjs');
    ramEngine = new RamMemoryEngine({ maxBudgetMb: 2048 });
    const tWarm0 = performance.now();
    const ws = ramEngine.ensureWarm(VITE_REPO, { startWatcher: false });
    const warmMs = Math.round(performance.now() - tWarm0);
    const tSl0 = performance.now();
    ramEngine.slice(VITE_REPO, 'packages/vite/src/node/config.ts', { startLine: 1, endLine: 40 });
    const sliceMs = Number((performance.now() - tSl0).toFixed(2));

    const codeExcerpts = {
      'packages/vite/src/node/config.ts': readCodeExcerpt(path.join(VITE_REPO, 'packages/vite/src/node/config.ts'), 1, 30),
      'packages/vite/src/node/server/index.ts': readCodeExcerpt(path.join(VITE_REPO, 'packages/vite/src/node/server/index.ts'), 1, 30),
      'packages/vite/src/node/plugin.ts': readCodeExcerpt(path.join(VITE_REPO, 'packages/vite/src/node/plugin.ts'), 1, 30),
    };

    const { startSidecarPanel } = await import('../sidecars/panel/server.mjs');
    ({ destroyOllamaKeepAliveAgents } = await import('../core/gpu/gpu-shared-state.mjs'));
    ({ shutdownCpuPool } = await import('../core/cpu-worker-pool.mjs'));

    const SidecarAppCls = createIsolatedSidecarAppClass();
    app = await startSidecarPanel(buildSidecarPanelStartOptions(SidecarAppCls));
    const originUrl = `http://127.0.0.1:${app.port}`;
    cdp = await launchBrowserCdp(browserExe, path.join(tmpDir, 'profile'));

    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: SHOWCASE_META.cockpitCaptureSize.width,
      height: SHOWCASE_META.cockpitCaptureSize.height,
      deviceScaleFactor: 2,
      mobile: false,
    });

    const loaded = cdp.waitForEvent('Page.loadEventFired', 15000);
    loaded.catch(() => {});
    await cdp.send('Page.navigate', { url: `${originUrl}/` });
    await loaded;

    console.log('[2/4] Инициализация русской темы glass_teal и очистка панели под демонстрацию Vite...');
    await cdp.evaluate(async (viteFilesCount) => {
      const deadline = Date.now() + 12000;
      while (Date.now() < deadline) {
        const ver = document.getElementById('footerPluginVersion')?.textContent || '';
        const theme = document.body.getAttribute('data-panel-theme');
        if (/\bv\d+\./.test(ver) && theme) break;
        await new Promise((r) => setTimeout(r, 50));
      }
      if (typeof setUiLanguage === 'function') await setUiLanguage('ru');
      if (typeof setPanelFullTab === 'function') setPanelFullTab('cockpit', { silent: true });
      await new Promise((r) => setTimeout(r, 450));

      const SHOWCASE_CHAT_HTML =
        '<div class="ag-chat-task-item" style="padding:7px 10px;border:1px solid rgba(45,212,191,0.22);border-radius:5px;background:#0a1214;margin-top:4px;">' +
        '<div style="display:flex;justify-content:space-between;align-items:center;gap:8px;font-size:11.5px;">' +
        '<span style="display:inline-flex;align-items:center;gap:6px;min-width:0;overflow:hidden;"><span style="width:7px;height:7px;border-radius:50%;background:#14b8a6;flex:none;"></span><span style="background:#0d2626;color:#2dd4bf;border:1px solid rgba(45,212,191,0.45);padding:1px 6px;border-radius:3px;font-weight:700;font-size:10px;flex:none;">Чат #1</span><strong style="color:#f3f4f6;font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">@file:packages/vite/src/node/config.ts · 3D-анализ</strong></span>' +
        '<span style="font-family:ui-monospace,monospace;color:#2dd4bf;font-weight:700;flex:none;">82%</span></div>' +
        '<div style="height:4px;background:#132024;border-radius:2px;margin-top:6px;overflow:hidden;"><div style="width:82%;height:100%;background:#14b8a6;"></div></div>' +
        '</div>';

      window.__showcaseWsMode = 'auto';
      const applyCleanShowcase = () => {
        const convoPill = document.getElementById('agProgressProjectBadge');
        if (convoPill) {
          convoPill.textContent = window.__showcaseWsMode === 'vite'
            ? 'vite · 3 018 ф.'
            : 'Авто (antigravity-model-router)';
        }
        const heading = document.getElementById('agProgressHeadingText');
        if (heading) heading.textContent = 'ПРОГРЕСС ЗАДАЧ (1)';
        const progressList = document.getElementById('agActiveChatsStack');
        if (progressList && progressList.innerHTML !== SHOWCASE_CHAT_HTML) {
          progressList.innerHTML = SHOWCASE_CHAT_HTML;
        }
        const ramPill = document.getElementById('topRamLivePill');
        const ramTxt = document.getElementById('topRamLiveText');
        if (ramPill && ramTxt) {
          ramPill.classList.remove('is-off');
          ramPill.classList.add('is-on');
          ramTxt.textContent = window.__showcaseWsMode === 'vite'
            ? ('ОЗУ · Прогрето (' + viteFilesCount + 'ф)')
            : 'ОЗУ · Прогрето';
        }
        const cpuPill = document.getElementById('topCpuLivePill');
        const cpuTxt = document.getElementById('topCpuLiveText');
        if (cpuPill && cpuTxt) {
          cpuPill.classList.remove('is-off');
          cpuPill.classList.add('is-on');
          cpuTxt.textContent = 'ЦП · 16 потоков';
        }
        const gpuPill = document.getElementById('topGpuLivePill');
        const gpuTxt = document.getElementById('topGpuLiveText');
        if (gpuPill && gpuTxt) {
          gpuPill.classList.remove('is-off');
          gpuPill.classList.add('is-on');
          gpuTxt.textContent = 'GPU · qwen3.5:9b';
        }
      };

      const origFetch = window.fetch.bind(window);
      window.fetch = async function (input, init) {
        const u = typeof input === 'string' ? input : (input?.url || '');
        if (/\/api\/progress\b/.test(u)) {
          return new Response(JSON.stringify({ ok: true, chats: [], activeCount: 0, recentCompleted: [] }), {
            status: 200,
            headers: { 'Content-Type': 'application/json' },
          });
        }
        return origFetch(input, init);
      };
      for (let tid = 1; tid < 5000; tid++) { try { clearInterval(tid); } catch {} }
      window.__applyCleanShowcase = applyCleanShowcase;
      applyCleanShowcase();
      if (typeof flushVisibleBlockRenders === 'function') flushVisibleBlockRenders();
    }, ws.files.size);

    const rects = {};
    const states = {};
    const snapCockpit = async (key) => {
      if (shouldSkipCockpitSnap({ clipsOnlyMode, composerClipOnlyMode })) return;
      await cdp.evaluate(() => { window.__applyCleanShowcase?.(); });
      await sleep(160);
      const relPath = `states/${key}.png`;
      await capturePng(cdp, path.join(OUT_ROOT, relPath));
      states[key] = relPath;
    };

    if (composerClipOnlyMode) {
      console.log('[composer-clip-only] Запись живого клипа Smart Composer 2.0 (без Project Graph)...');
      await cdp.send('Emulation.setDeviceMetricsOverride', {
        width: SHOWCASE_META.cockpitCaptureSize.width,
        height: SHOWCASE_META.cockpitCaptureSize.height,
        deviceScaleFactor: 1,
        mobile: false,
      });
      await cdp.evaluate(async () => {
        if (typeof setPanelFullTab === 'function') setPanelFullTab('cockpit', { silent: true });
        window.__showcaseWsMode = 'vite';
        window.__applyCleanShowcase?.();
        const ta = document.getElementById('smartComposerInput');
        if (ta) {
          ta.focus();
          ta.value = '';
          ta.dispatchEvent(new Event('input', { bubbles: true }));
        }
        await new Promise((r) => setTimeout(r, 200));
      });
      const fullPromptText = 'Проверь кэш конфига @file:packages/vite/src/node/config.ts и @file:packages/vite/src/node/server/index.ts';
      const ghostSuffix = ' с учётом горячих перезагрузок и зависимостей плагинов';
      const clipComposerRel = 'clips/clip_composer_typing.mp4';
      let grillToggled = false;
      await recordLiveClip(cdp, path.join(OUT_ROOT, clipComposerRel), {
        frames: 150,
        fps: 30,
        onFrame: async (f) => {
          if (f === 116 && !grillToggled) {
            grillToggled = true;
            await cdp.evaluate(() => {
              if (typeof toggleComposerGrillMe === 'function') toggleComposerGrillMe();
            });
          }
          await cdp.evaluate((promptStr, ghostStr, frameIdx) => {
            const ta = document.getElementById('smartComposerInput');
            const typedEl = document.getElementById('composerMirrorTyped');
            const ghostEl = document.getElementById('composerMirrorGhost');
            const typedChars = Math.min(promptStr.length, Math.floor((frameIdx / 92) * promptStr.length));
            const cur = promptStr.slice(0, typedChars);
            if (ta && ta.value !== cur) {
              ta.value = cur;
              ta.dispatchEvent(new Event('input', { bubbles: true }));
            }
            const showGhost = frameIdx >= 94;
            const ghostAlpha = showGhost ? Math.min(0.52, (frameIdx - 94) * 0.04) : 0;
            if (typedEl) typedEl.textContent = cur;
            if (ghostEl) {
              ghostEl.textContent = showGhost ? ghostStr : '';
              ghostEl.style.opacity = showGhost ? ghostAlpha.toFixed(2) : '';
            }
          }, fullPromptText, ghostSuffix, f);
        },
      });
      console.log('✓ Записан чистый клип Smart Composer:', path.join(OUT_ROOT, clipComposerRel));
      return;
    }

    const collectCockpitRects = async (prefixMap) => {
      const got = await collectDomRects(cdp, prefixMap);
      Object.assign(rects, got);
    };

    if (shouldCaptureCockpitStates) {
      console.log('[3/4] Съёмка всех состояний Кокпита (920x820)...');
      await collectCockpitRects({
        'cockpit:btnPanelWorkspace': '#btn-panelWorkspace',
        'cockpit:topRamLivePill': '#topRamLivePill',
        'cockpit:topGpuLivePill': '#topGpuLivePill',
        'cockpit:topCpuLivePill': '#topCpuLivePill',
        'cockpit:hwLiveHeaderPills': '#hwLiveHeaderPills',
        'cockpit:agLiveProgressWrap': '#agLiveProgressWrap',
        'cockpit:openProjectGraphBtn': '#openProjectGraphBtn',
        'cockpit:panelUiScaleBtn': '#panelUiScaleBtn',
        'cockpit:fullGuardRailWrap': '#fullGuardRailWrap',
        'cockpit:gdFullBtnShield': '#gdFullBtn-shield',
        'cockpit:smartBannerDoctorBtn': '#smartBannerDoctorBtn',
        'cockpit:btnFullGuardAuditAll': '#btnFullGuardAuditAll',
        'cockpit:fullTabsBar': '#fullTabsBar',
        'cockpit:fullTabBtnCockpit': '#fullTabBtn-cockpit',
        'cockpit:fullTabBtnBehavior': '#fullTabBtn-behavior',
        'cockpit:fullTabBtnEconomy': '#fullTabBtn-economy',
        'cockpit:fullTabBtnHardware': '#fullTabBtn-hardware',
        'cockpit:fullTabBtnBugs': '#fullTabBtn-bugs',
        'cockpit:fullTabBtnMemory': '#fullTabBtn-memory',
        'cockpit:fullTabBtnSettings': '#fullTabBtn-settings',
        'cockpit:unifiedPresetBar': '#unifiedPresetBar',
        'cockpit:presetEcoBtn': '[data-unified-preset="eco"]',
        'cockpit:presetBalanceBtn': '[data-unified-preset="balance"]',
        'cockpit:presetTurboBtn': '[data-unified-preset="turbo"]',
        'cockpit:smartComposerInput': '#smartComposerInput',
        'cockpit:composerChipsRow': '#composerChipsRow .composer-chip-btn',
        'cockpit:btnToggleComposerGrill': '#btnToggleComposerGrill',
        'cockpit:checkPluginUpdateBtn': '#checkPluginUpdateBtn',
        'cockpit:openChangelogBtn': '#openChangelogBtn',
      });

      await snapCockpit('cockpit_auto_ws');

      // Switch workspace indicator to Vite
      await cdp.evaluate(() => { window.__showcaseWsMode = 'vite'; window.__applyCleanShowcase?.(); });
      await snapCockpit('cockpit_vite_ws');

      // Composer states
      await snapCockpit('cockpit_composer_empty');
      await cdp.evaluate(() => {
        const ta = document.getElementById('smartComposerInput');
        if (ta) {
          ta.focus();
          ta.value = 'Проверь кэш конфига @file:packages/vite/src/node/config.ts';
          ta.dispatchEvent(new Event('input', { bubbles: true }));
        }
      });
      await snapCockpit('cockpit_composer_step1');
      await cdp.evaluate(() => {
        const ta = document.getElementById('smartComposerInput');
        if (ta) {
          ta.value = 'Проверь кэш конфига @file:packages/vite/src/node/config.ts и @file:packages/vite/src/node/server/index.ts';
          ta.dispatchEvent(new Event('input', { bubbles: true }));
        }
        const typedEl = document.getElementById('composerMirrorTyped');
        const ghostEl = document.getElementById('composerMirrorGhost');
        if (typedEl) {
          typedEl.textContent = 'Проверь кэш конфига @file:packages/vite/src/node/config.ts и @file:packages/vite/src/node/server/index.ts';
        }
        if (ghostEl) {
          ghostEl.textContent = ' с учётом горячих перезагрузок и зависимостей плагинов';
          ghostEl.style.opacity = '0.45';
        }
      });
      await snapCockpit('cockpit_composer_ghost');
      await cdp.evaluate(() => {
        if (typeof toggleComposerGrillMe === 'function') toggleComposerGrillMe();
      });
      await snapCockpit('cockpit_composer_grill');
      await cdp.evaluate(() => {
        if (typeof toggleComposerGrillMe === 'function') toggleComposerGrillMe();
        const typedEl = document.getElementById('composerMirrorTyped');
        const ghostEl = document.getElementById('composerMirrorGhost');
        if (typedEl) typedEl.textContent = '';
        if (ghostEl) {
          ghostEl.textContent = '';
          ghostEl.style.opacity = '';
        }
        const ta = document.getElementById('smartComposerInput');
        if (ta) { ta.value = ''; ta.dispatchEvent(new Event('input', { bubbles: true })); }
      });

      // Presets & Behavior
      await cdp.evaluate(async () => {
        if (typeof setPanelFullTab === 'function') setPanelFullTab('behavior', { silent: true });
        await new Promise((r) => setTimeout(r, 250));
      });
      await snapCockpit('cockpit_tab_behavior');
      await cdp.evaluate(async () => {
        if (typeof applyUnifiedPreset === 'function') applyUnifiedPreset('eco');
        await new Promise((r) => setTimeout(r, 220));
      });
      await snapCockpit('cockpit_preset_eco');
      await cdp.evaluate(async () => {
        if (typeof applyUnifiedPreset === 'function') applyUnifiedPreset('turbo');
        await new Promise((r) => setTimeout(r, 220));
      });
      await snapCockpit('cockpit_preset_turbo');
      await cdp.evaluate(async () => {
        if (typeof applyUnifiedPreset === 'function') applyUnifiedPreset('balance');
        await new Promise((r) => setTimeout(r, 180));
      });

      // Economy tab
      await cdp.evaluate(async () => {
        if (typeof setPanelFullTab === 'function') setPanelFullTab('economy', { silent: true });
        await new Promise((r) => setTimeout(r, 250));
      });
      await collectCockpitRects({
        'cockpit:economyCardCenter': '#swarmTelemetryCard',
      });
      await snapCockpit('cockpit_tab_economy');

      // Hardware tab
      await cdp.evaluate(async () => {
        if (typeof setPanelFullTab === 'function') setPanelFullTab('hardware', { silent: true });
        await new Promise((r) => setTimeout(r, 280));
      });
      await collectCockpitRects({
        'cockpit:ramLiveUnitCard': '#ramLiveUnitCard',
        'cockpit:gpuLiveUnitCard': '#gpuLiveUnitCard',
        'cockpit:cpuLiveUnitCard': '#cpuLiveUnitCard',
        'cockpit:hwQuickActionsBar': '#hwQuickActionsBar',
        'cockpit:hwCalibrateBtn': '#hwQuickActionsBar [data-action="autoCalibrateHardware"]',
        'cockpit:hwEnginesSectionBtn': '#hwEnginesSection .tune-section-head',
      });
      await snapCockpit('cockpit_tab_hardware');
      await cdp.evaluate(async () => {
        if (typeof toggleInlineSection === 'function') toggleInlineSection('hwEnginesSection');
        await new Promise((r) => setTimeout(r, 200));
      });
      await snapCockpit('cockpit_hw_engines');

      // Guard drawers
      await cdp.evaluate(async () => {
        if (typeof setPanelFullTab === 'function') setPanelFullTab('cockpit', { silent: true });
        if (typeof toggleGuardTab === 'function') toggleGuardTab('full:shield');
        await new Promise((r) => setTimeout(r, 240));
      });
      await snapCockpit('cockpit_guard_shield');
      await cdp.evaluate(async () => {
        if (typeof toggleGuardTab === 'function') toggleGuardTab('full:shield');
        if (typeof toggleSetupDoctor === 'function') toggleSetupDoctor();
        await new Promise((r) => setTimeout(r, 240));
      });
      await snapCockpit('cockpit_guard_doctor');
      await cdp.evaluate(async () => {
        if (typeof closeSetupDoctor === 'function') {
          closeSetupDoctor({ immediate: true });
        } else if (typeof toggleSetupDoctor === 'function') {
          const docBox = document.getElementById('setupDoctorBox');
          if (docBox && docBox.style.display !== 'none') toggleSetupDoctor();
        } else {
          const docBox = document.getElementById('setupDoctorBox');
          if (docBox) docBox.style.display = 'none';
        }
        await new Promise((r) => setTimeout(r, 60));
      });

      // Bugs & Memory
      await cdp.evaluate(async () => {
        if (typeof setPanelFullTab === 'function') setPanelFullTab('bugs', { silent: true });
        await new Promise((r) => setTimeout(r, 260));
      });
      await collectCockpitRects({
        'cockpit:bugsMainCenter': '.window-body',
      });
      await snapCockpit('cockpit_tab_bugs');

      await cdp.evaluate(async () => {
        if (typeof setPanelFullTab === 'function') setPanelFullTab('memory', { silent: true });
        await new Promise((r) => setTimeout(r, 260));
      });
      await snapCockpit('cockpit_tab_memory');

      await captureSettingsCockpitSequence({ cdp, collectCockpitRects, snapCockpit });

      // Update toast & Changelog modal
      await cdp.evaluate(() => {
        const toast = document.getElementById('pluginUpdateToast');
        const toastTxt = document.getElementById('pluginUpdateToastText');
        if (toast && toastTxt) {
          toastTxt.textContent = 'Установлена актуальная версия v4.11.3 ✓';
          toast.style.display = 'flex';
        }
      });
      await snapCockpit('cockpit_update_toast');
      await cdp.evaluate(async () => {
        const toast = document.getElementById('pluginUpdateToast');
        if (toast) toast.style.display = 'none';
        if (typeof openChangelogModal === 'function') openChangelogModal();
        await new Promise((r) => setTimeout(r, 280));
      });
      await snapCockpit('cockpit_changelog_modal');
      await cdp.evaluate(() => {
        const ov = document.getElementById('changelogModalOverlay');
        if (ov) ov.style.display = 'none';
      });
    }

    // =========================================================================
    // СЕРИЯ Б: ЖИВАЯ КАРТА ПРОЕКТА НА D:\ag-mega-bench\vite (1440x840)
    // =========================================================================
    console.log('[4/4] Съёмка живой WebGL2-карты репозитория Vite (1440x840)...');
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: SHOWCASE_META.mapCaptureSize.width,
      height: SHOWCASE_META.mapCaptureSize.height,
      deviceScaleFactor: 2,
      mobile: false,
    });

    const graphSummary = await cdp.evaluate(async (vitePath) => {
      if (typeof openProjectGraphModal === 'function') await openProjectGraphModal({ inlineOnly: true });
      if (typeof pgSelectWorkspace === 'function') await pgSelectWorkspace(vitePath);
      const dl = Date.now() + 18000;
      while (Date.now() < dl) {
        if (typeof pgState !== 'undefined' && Array.isArray(pgState.nodes) && pgState.nodes.length > 0 && !pgState.loading) break;
        await new Promise((r) => setTimeout(r, 100));
      }
      await new Promise((r) => setTimeout(r, 750));
      return {
        nodes: pgState?.nodes?.length || 0,
        edges: pgState?.edges?.length || 0,
        stats: document.getElementById('pgStatsPill')?.textContent?.trim() || '',
      };
    }, VITE_REPO);

    const clips = {};
    const clipsOnly = clipsOnlyMode;
    if (existingManifest?.clips) Object.assign(clips, existingManifest.clips);

    const snapMap = async (key) => {
      if (clipsOnly) return;
      await sleep(220);
      const relPath = `states/${key}.png`;
      await capturePng(cdp, path.join(OUT_ROOT, relPath));
      states[key] = relPath;
    };

    let hubInfo = null;
    if (shouldCaptureMapStates) {
    await collectMapToolbarRectsSequence({ cdp, collectCockpitRects });

    await snapMap('map_folders');

    // Files level
    await cdp.evaluate(async () => {
      if (typeof pgSetViewLevel === 'function') await pgSetViewLevel('files');
      await new Promise((r) => setTimeout(r, 900));
    });
    await snapMap('map_files_wide');

    // Focus hub packages/vite/src/node/config.ts + compute exact screen coords
    hubInfo = await cdp.evaluate(focusHubNodeInPage);
    if (hubInfo?.screenRect) rects['map:hubNodeScreen'] = hubInfo.screenRect;
    await snapMap('map_files_hub_tooltip');

    // Blast & Diff lens + add wave to cart
    await cdp.evaluate(activateBlastLensAndSelectHubInPage, hubInfo?.hubId || 'packages/vite/src/node/config.ts');
    await collectCockpitRects({
      'map:pgAddBlastWaveToCart': '[data-action="pgAddBlastWaveToCart"]',
    });
    await snapMap('map_lens_blast');

    await cdp.evaluate(async () => {
      if (typeof pgAddBlastWaveToCart === 'function') pgAddBlastWaveToCart();
      await new Promise((r) => setTimeout(r, 320));
    });
    await collectCockpitRects({
      'map:pgSendCartToComposer': '[data-action="pgSendCartToComposer"]',
    });
    await snapMap('map_blast_cart');

    // Cycles lens
    await cdp.evaluate(async () => {
      if (typeof pgSetLens === 'function') await pgSetLens('cycles');
      await new Promise((r) => setTimeout(r, 600));
    });
    await snapMap('map_lens_cycles');

    // Hotspots lens
    await cdp.evaluate(async () => {
      if (typeof pgSetLens === 'function') await pgSetLens('hotspots');
      await new Promise((r) => setTimeout(r, 850));
    });
    await snapMap('map_lens_hotspots');

    // Path A -> B lens
    await cdp.evaluate(activatePathLensInPage, 650);
    await snapMap('map_lens_path');

    // Symbols AST call graph on server/index.ts
    await cdp.evaluate(async () => {
      if (typeof pgSetLens === 'function') await pgSetLens('arch');
      await new Promise((r) => setTimeout(r, 200));
      if (typeof pgOpenFileSymbols === 'function') {
        await pgOpenFileSymbols('packages/vite/src/node/server/index.ts');
      }
      await new Promise((r) => setTimeout(r, 950));
    });
    await snapMap('map_symbols_ast');

    await cdp.evaluate(focusTopSymbolNodeInPage);
    await snapMap('map_symbols_zoom');

    // Mega 1.5k nodes + WebGL2
    await cdp.evaluate(setNodeLimitAndAwaitGraphInPage, '1500', {
      viewLevel: 'files',
      enableWebgl: true,
      settleMs: 500,
    });
    await snapMap('map_mega_1500');
    } // end shouldCaptureMapStates

    if (statesOnlyMode) {
      const mergedManifest = {
        generatedAt: new Date().toISOString(),
        repo: {
          path: VITE_REPO,
          totalFiles: SHOWCASE_META.repoTotalFiles,
          cachedFiles: ws.files.size,
          warmMs,
          sliceMs,
          graphSummary,
          hubInfo,
        },
        cockpitCaptureSize: SHOWCASE_META.cockpitCaptureSize,
        mapCaptureSize: SHOWCASE_META.mapCaptureSize,
        dpr: 2,
        states,
        clips,
        rects,
        codeExcerpts,
      };
      fs.writeFileSync(manifestPath, JSON.stringify(mergedManifest, null, 2), 'utf8');
      console.log('✓ Захват states-only завершён:', JSON.stringify({
        statesCount: Object.keys(states).length,
        clipsCount: Object.keys(clips).length,
        rectsCount: Object.keys(rects).length,
        manifestPath,
      }));
      return;
    }

    // =========================================================================
    // СЕРИЯ В: ЖИВЫЕ 30 FPS ВИДЕО-КЛИПЫ (CINEMA V4 — ZERO STATIC SLIDESHOW)
    // =========================================================================
    console.log('[5/5] Запись 4 живых 30fps клипов (Smart Composer + WebGL2-карта Vite)...');

    // Clip 1: Live WebGL2 Project Map Orbit + Blast & Diff Wave (1440x840 @ 1x -> 180 frames = 6.0s)
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: SHOWCASE_META.mapCaptureSize.width,
      height: SHOWCASE_META.mapCaptureSize.height,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await cdp.evaluate(setNodeLimitAndAwaitGraphInPage, '220', {
      viewLevel: 'files',
      lens: 'arch',
      settleMs: 250,
    });
    const mapAnchor = await cdp.evaluate(() => {
      const nodes = (pgState.nodes || []).filter((n) => !n.isFolder);
      const hub =
        nodes.find((n) => /packages\/vite\/src\/node\/config\.ts$/i.test(n.id || '')) ||
        nodes.find((n) => /config\.ts$/i.test(n.id || '')) ||
        [...nodes].sort((a, b) => ((b.inDeg || 0) + (b.outDeg || 0)) - ((a.inDeg || 0) + (a.outDeg || 0)))[0];
      const server = nodes.find((n) => /server\/index\.ts$/i.test(n.id || '')) || nodes[Math.min(3, nodes.length - 1)];
      return {
        hubId: hub?.id || '',
        hubX: hub?.x || 0,
        hubY: hub?.y || 0,
        srvId: server?.id || '',
        srvX: server?.x || 120,
        srvY: server?.y || -80,
        baseX: pgState.camX || 0,
        baseY: pgState.camY || 0,
        baseScale: pgState.camScale || 1,
      };
    });
    const clipOrbitRel = 'clips/clip_map_orbit_blast.mp4';
    let blastSwitched = false;
    await recordLiveClip(cdp, path.join(OUT_ROOT, clipOrbitRel), {
      frames: 180,
      fps: 30,
      onFrame: async (f, p) => {
        if (f === 84 && !blastSwitched) {
          blastSwitched = true;
          await cdp.evaluate(activateClipOrbitBlastInPage, mapAnchor.hubId);
        }
        await cdp.evaluate((st, pVal, frameIdx) => {
          const ease = (u) => (u >= 1 ? 1 : 1 - Math.pow(1 - Math.max(0, Math.min(1, u)), 3));
          const u1 = ease(pVal / 0.45);
          const u2 = ease((pVal - 0.50) / 0.48);
          const tx = frameIdx < 84
            ? st.baseX + (st.hubX - st.baseX) * u1 + Math.sin(pVal * Math.PI * 2) * 32
            : st.hubX + (st.srvX - st.hubX) * u2 * 0.42 + Math.cos(pVal * Math.PI * 2.5) * 26;
          const ty = frameIdx < 84
            ? st.baseY + (st.hubY - st.baseY) * u1 + Math.cos(pVal * Math.PI * 2) * 22
            : st.hubY + (st.srvY - st.hubY) * u2 * 0.35 + Math.sin(pVal * Math.PI * 2.5) * 18;
          const sc = frameIdx < 84
            ? st.baseScale + (Math.max(1.85, st.baseScale * 1.95) - st.baseScale) * u1
            : Math.max(1.85, st.baseScale * 1.95) - 0.32 * u2;
          pgState.camX = tx;
          pgState.camY = ty;
          pgState.camScale = sc;
          if (typeof pgDrawGraph === 'function') pgDrawGraph();
        }, mapAnchor, p, f);
      },
    });
    clips.clip_map_orbit_blast = { path: clipOrbitRel, durationSec: 6.0, fps: 30 };

    // Clip 2: Live WebGL2 Cycles -> Hotspots -> Path A->B (150 frames = 5.0s)
    const clipCyclesRel = 'clips/clip_map_cycles_hotspots.mp4';
    await cdp.evaluate(async () => {
      if (typeof pgSetLens === 'function') await pgSetLens('cycles');
      await new Promise((r) => setTimeout(r, 400));
    });
    await recordLiveClip(cdp, path.join(OUT_ROOT, clipCyclesRel), {
      frames: 150,
      fps: 30,
      onFrame: async (f, p) => {
        if (f === 52) {
          await cdp.evaluate(async () => {
            if (typeof pgSetLens === 'function') await pgSetLens('hotspots');
            await new Promise((r) => setTimeout(r, 250));
          });
        } else if (f === 104) {
          await cdp.evaluate(activatePathLensInPage, 250);
        }
        await cdp.evaluate((st, pVal) => {
          pgState.camX = st.baseX + Math.sin(pVal * Math.PI * 2) * 85;
          pgState.camY = st.baseY + Math.cos(pVal * Math.PI * 1.5) * 45;
          pgState.camScale = Math.max(0.95, st.baseScale * (1.12 + 0.28 * Math.sin(pVal * Math.PI)));
          if (typeof pgDrawGraph === 'function') pgDrawGraph();
        }, mapAnchor, p);
      },
    });
    clips.clip_map_cycles_hotspots = { path: clipCyclesRel, durationSec: 5.0, fps: 30 };

    // Clip 3: Live 1500-node Mega WebGL2 Graph -> Symbols AST Zoom (150 frames = 5.0s)
    const clipMegaRel = 'clips/clip_map_mega_webgl.mp4';
    await cdp.evaluate(setNodeLimitAndAwaitGraphInPage, '1500', {
      viewLevel: 'files',
      lens: 'arch',
      settleMs: 250,
    });
    await recordLiveClip(cdp, path.join(OUT_ROOT, clipMegaRel), {
      frames: 150,
      fps: 30,
      onFrame: async (f, p) => {
        if (f === 96) {
          await cdp.evaluate(async () => {
            if (typeof pgOpenFileSymbols === 'function') {
              await pgOpenFileSymbols('packages/vite/src/node/server/index.ts');
            }
            await new Promise((r) => setTimeout(r, 350));
          });
        }
        await cdp.evaluate((st, pVal, frameIdx) => {
          const localP = frameIdx < 96 ? frameIdx / 95 : (frameIdx - 96) / 53;
          if (frameIdx < 96) {
            pgState.camX = st.baseX + Math.cos(localP * Math.PI * 1.6) * 140 * (1 - localP * 0.4);
            pgState.camY = st.baseY + Math.sin(localP * Math.PI * 1.6) * 85 * (1 - localP * 0.4);
            pgState.camScale = Math.max(0.62, st.baseScale * (0.85 + localP * 0.92));
          } else {
            pgState.camScale = Math.min(2.2, (pgState.camScale || 1) * (1 + 0.008));
          }
          if (typeof pgDrawGraph === 'function') pgDrawGraph();
        }, mapAnchor, p, f);
      },
    });
    clips.clip_map_mega_webgl = { path: clipMegaRel, durationSec: 5.0, fps: 30 };

    // Clip 4: Live Smart Composer 2.0 Typing + Ghost Text + Grill-Me (150 frames = 5.0s, 920x820 @ 1x)
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: SHOWCASE_META.cockpitCaptureSize.width,
      height: SHOWCASE_META.cockpitCaptureSize.height,
      deviceScaleFactor: 1,
      mobile: false,
    });
    await cdp.evaluate(async () => {
      if (typeof closeProjectGraphModal === 'function') closeProjectGraphModal();
      for (const id of ['projectGraphModal', 'projectGraphModalOverlay', 'pgModalOverlay', 'pgModal']) {
        const el = document.getElementById(id);
        if (el) el.style.display = 'none';
      }
      document.querySelectorAll('.pg-modal-overlay, .project-graph-overlay, [id*="projectGraph"]').forEach((el) => {
        if (el.id !== 'openProjectGraphBtn') el.style.display = 'none';
      });
      if (typeof setPanelFullTab === 'function') setPanelFullTab('cockpit', { silent: true });
      window.__showcaseWsMode = 'vite';
      window.__applyCleanShowcase?.();
      const ta = document.getElementById('smartComposerInput');
      if (ta) {
        ta.focus();
        ta.value = '';
        ta.dispatchEvent(new Event('input', { bubbles: true }));
      }
      await new Promise((r) => setTimeout(r, 260));
    });
    const fullPromptText = 'Проверь кэш конфига @file:packages/vite/src/node/config.ts и @file:packages/vite/src/node/server/index.ts';
    const ghostSuffix = ' с учётом горячих перезагрузок и зависимостей плагинов';
    const clipComposerRel = 'clips/clip_composer_typing.mp4';
    let grillToggledInClip = false;
    await recordLiveClip(cdp, path.join(OUT_ROOT, clipComposerRel), {
      frames: 150,
      fps: 30,
      onFrame: async (f) => {
        if (f === 116 && !grillToggledInClip) {
          grillToggledInClip = true;
          await cdp.evaluate(() => {
            if (typeof toggleComposerGrillMe === 'function') toggleComposerGrillMe();
          });
        }
        await cdp.evaluate((promptStr, ghostStr, frameIdx) => {
          const ta = document.getElementById('smartComposerInput');
          const typedChars = Math.min(promptStr.length, Math.floor((frameIdx / 92) * promptStr.length));
          const cur = promptStr.slice(0, typedChars);
          if (ta && ta.value !== cur) {
            ta.value = cur;
            ta.dispatchEvent(new Event('input', { bubbles: true }));
          }
          const typedEl = document.getElementById('composerMirrorTyped');
          const ghostEl = document.getElementById('composerMirrorGhost');
          const showGhost = frameIdx >= 94;
          const ghostAlpha = showGhost ? Math.min(0.52, (frameIdx - 94) * 0.04) : 0;
          if (typedEl) typedEl.textContent = cur;
          if (ghostEl) {
            ghostEl.textContent = showGhost ? ghostStr : '';
            ghostEl.style.opacity = showGhost ? ghostAlpha.toFixed(2) : '';
          }
        }, fullPromptText, ghostSuffix, f);
      },
    });
    clips.clip_composer_typing = { path: clipComposerRel, durationSec: 5.0, fps: 30 };

    const manifest = existingManifest
      ? {
          ...existingManifest,
          generatedAt: new Date().toISOString(),
          clips,
        }
      : {
          generatedAt: new Date().toISOString(),
          repo: {
            path: VITE_REPO,
            totalFiles: SHOWCASE_META.repoTotalFiles,
            cachedFiles: ws.files.size,
            warmMs,
            sliceMs,
            graphSummary,
            hubInfo,
          },
          cockpitCaptureSize: SHOWCASE_META.cockpitCaptureSize,
          mapCaptureSize: SHOWCASE_META.mapCaptureSize,
          dpr: 2,
          states,
          clips,
          rects,
          codeExcerpts,
        };

    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2), 'utf8');
    console.log('✓ Захват завершён:', JSON.stringify({
      statesCount: Object.keys(manifest.states || {}).length,
      clipsCount: Object.keys(manifest.clips || {}).length,
      rectsCount: Object.keys(manifest.rects || {}).length,
      cachedFiles: ws.files.size,
      warmMs,
      sliceMs,
      manifestPath,
    }));
  } finally {
    try { cdp?.close?.(); } catch {}
    try { await app?.close?.(); } catch {}
    try { await shutdownCpuPool?.(); } catch {}
    try { destroyOllamaKeepAliveAgents?.(); } catch {}
    try {
      ramEngine?.close?.();
    } catch (ramCloseErr) {
      console.warn('[capture-showcase-8m-media] ramEngine.close failed:', ramCloseErr?.message || ramCloseErr);
    }
    try {
      const { knowledgeHub } = await import('../core/sqlite-knowledge-hub.mjs');
      knowledgeHub?.close?.();
    } catch (khCloseErr) {
      console.warn('[capture-showcase-8m-media] knowledgeHub.close failed:', khCloseErr?.message || khCloseErr);
    }
    restoreCaptureEnv(process.env, prevEnv);
    try {
      fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 120 });
    } catch (rmErr) {
      console.warn('[capture-showcase-8m-media] tmpDir cleanup failed:', rmErr?.message || rmErr);
    }
  }
}

const isMain = (() => {
  if (!process.argv[1]) return false;
  const self = path.resolve(__filename);
  const arg = path.resolve(process.argv[1]);
  return process.platform === 'win32' ? self.toLowerCase() === arg.toLowerCase() : self === arg;
})();
if (isMain) {
  main().catch((err) => {
    console.error('[capture-showcase-8m-media] FAILED:', err);
    process.exit(1);
  });
}
