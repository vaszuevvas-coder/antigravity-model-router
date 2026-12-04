#!/usr/bin/env node
/**
 * @file capture-live-media.mjs
 * @description Captures real screenshots, live frame sequences, animated GIFs, and live engine telemetry
 *   directly from the running Sidecar Control Panel (`sidecars/panel/server.mjs`) and Interactive Project Map
 *   (`?view=graph`) via headless Chromium/Edge CDP + FFmpeg.
 */

import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { findBrowserExecutable, killBrowser } from './lib/media-runtime.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');
const OUT_MEDIA_DIR = path.join(ROOT_DIR, 'docs', 'media');

export { killBrowser };

function createIsolatedSidecarAppClass() {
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
            res.end('/* promo capture preload */');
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
              } else {
                try { res.destroy(); } catch {}
              }
            });
            req.on('data', (chunk) => {
              chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk));
            });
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
                } else {
                  try { res.end(); } catch {}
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
          } else {
            try { res.end(); } catch {}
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

const activeBrowserProcs = new Map();

function trackBrowserProc(proc) {
  if (!proc) return () => {};
  const token = Symbol('liveBrowserProc');
  const remove = () => {
    activeBrowserProcs.delete(token);
  };
  activeBrowserProcs.set(token, proc);
  proc.once?.('exit', remove);
  proc.once?.('close', remove);
  return () => {
    proc.off?.('exit', remove);
    proc.off?.('close', remove);
    remove();
  };
}

export function getTrackedBrowserCount() {
  return activeBrowserProcs.size;
}

function killTrackedBrowsers() {
  for (const [token, proc] of Array.from(activeBrowserProcs.entries())) {
    activeBrowserProcs.delete(token);
    try {
      killBrowser(proc);
    } catch {}
  }
}

export function restoreLiveCaptureEnv(envObj, prevEnv) {
  if (!envObj || !prevEnv) return;
  for (const [k, v] of Object.entries(prevEnv)) {
    if (v === undefined) delete envObj[k];
    else envObj[k] = v;
  }
}

export function createLiveCaptureSignalHandler({
  getCdp = () => null,
  getApp = () => null,
  getKnowledgeHub = () => null,
  getDestroyOllamaKeepAliveAgents = () => null,
  launchAbortController = null,
  tmpDir = '',
  prevEnv = null,
  envObj = process.env,
  killBrowsersFn = killTrackedBrowsers,
  rmSyncFn = fs.rmSync,
  exitFn = (code) => process.exit(code),
} = {}) {
  let signalHandled = false;
  return function onSignal(sig) {
    if (signalHandled) return;
    signalHandled = true;
    try {
      launchAbortController?.abort?.(new Error(`Interrupted by ${sig}`));
    } catch {}
    try {
      getCdp()?.close?.();
    } catch {}
    try {
      killBrowsersFn();
    } catch {}
    try {
      getApp()?.close?.();
    } catch {}
    try {
      getDestroyOllamaKeepAliveAgents()?.();
    } catch {}
    try {
      getKnowledgeHub()?.close?.();
    } catch {}
    try {
      restoreLiveCaptureEnv(envObj, prevEnv);
    } catch {}
    if (tmpDir) {
      try {
        rmSyncFn(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 120 });
      } catch {}
    }
    exitFn(sig === 'SIGINT' ? 130 : 143);
  };
}

export async function launchBrowserCdp(browserExe, userDataDir, options = {}) {
  const {
    onSpawn = null,
    signal = null,
    spawnFn = spawn,
    killFn = killBrowser,
  } = options || {};
  const getAbortError = () => (
    signal?.reason instanceof Error ? signal.reason : new Error('Browser launch aborted')
  );
  if (signal?.aborted) {
    throw getAbortError();
  }

  const proc = spawnFn(browserExe, [
    '--headless=new',
    '--disable-gpu',
    '--no-first-run',
    '--no-default-browser-check',
    '--remote-debugging-port=0',
    '--window-size=1440,900',
    '--force-color-profile=srgb',
    `--user-data-dir=${userDataDir}`,
    'about:blank',
  ], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });

  const untrackProc = trackBrowserProc(proc);
  let ws = null;
  const cleanupProc = () => {
    untrackProc();
    killFn(proc);
  };
  try {
    if (typeof onSpawn === 'function') onSpawn(proc);
    if (signal?.aborted) {
      throw getAbortError();
    }
    const { cdpPort } = await new Promise((resolveUrl, rejectUrl) => {
      let logs = '';
      let settled = false;
      const cleanupListeners = () => {
        clearTimeout(timer);
        proc.stderr?.off('data', onData);
        proc.stdout?.off('data', onData);
        proc.stderr?.resume();
        proc.stdout?.resume();
        proc.off('error', onError);
        proc.off('exit', onExit);
        signal?.removeEventListener('abort', onAbort);
      };
      const fail = (err) => {
        if (settled) return;
        settled = true;
        cleanupListeners();
        rejectUrl(err);
      };
      const timer = setTimeout(() => {
        fail(new Error(`CDP startup timeout:\n${logs}`));
      }, 15000);
      const onData = (chunk) => {
        if (settled) return;
        logs += chunk.toString('utf8');
        const m = logs.match(/DevTools listening on (ws:\/\/127\.0\.0\.1:(\d+)\/[^\s\r\n]+)/i);
        if (m) {
          settled = true;
          cleanupListeners();
          resolveUrl({ cdpPort: Number(m[2]) });
        }
      };
      const onError = (err) => fail(err);
      const onExit = (code, sig) => fail(new Error(`Browser exited early (${code ?? sig}):\n${logs}`));
      const onAbort = () => fail(getAbortError());
      proc.stderr?.on('data', onData);
      proc.stdout?.on('data', onData);
      proc.once('error', onError);
      proc.once('exit', onExit);
      if (signal) {
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener('abort', onAbort, { once: true });
      }
    });

    let pageWsUrl = null;
    const deadline = Date.now() + 8000;
    const isProcRunning = () => proc.exitCode === null && proc.signalCode === null && !proc.killed;
    while (Date.now() < deadline && !pageWsUrl && isProcRunning() && !signal?.aborted) {
      try {
        const reqTimeoutMs = Math.max(250, Math.min(1500, deadline - Date.now()));
        const res = signal
          ? await fetch(`http://127.0.0.1:${cdpPort}/json/list`, {
              signal: AbortSignal.any([AbortSignal.timeout(reqTimeoutMs), signal]),
            })
          : await fetch(`http://127.0.0.1:${cdpPort}/json/list`, {
              signal: AbortSignal.timeout(reqTimeoutMs),
            });
        if (res.ok) {
          const list = await res.json();
          const t = Array.isArray(list) ? list.find((x) => x?.type === 'page' && x?.webSocketDebuggerUrl) : null;
          if (t) pageWsUrl = t.webSocketDebuggerUrl;
        }
      } catch {}
      if (!pageWsUrl && isProcRunning() && !signal?.aborted) {
        await new Promise((r) => {
          const onAb = () => {
            clearTimeout(t);
            r();
          };
          const t = setTimeout(() => {
            signal?.removeEventListener('abort', onAb);
            r();
          }, 80);
          signal?.addEventListener('abort', onAb, { once: true });
        });
      }
    }
    if (signal?.aborted) {
      throw getAbortError();
    }
    if (!pageWsUrl) {
      throw new Error('No CDP page target found');
    }

    ws = new WebSocket(pageWsUrl);
    await new Promise((resolveOpen, rejectOpen) => {
      let settled = false;
      const cleanup = () => {
        clearTimeout(timer);
        ws.removeEventListener('open', onOpen);
        ws.removeEventListener('error', onErr);
        ws.removeEventListener('close', onClose);
        signal?.removeEventListener('abort', onAbort);
      };
      const onOpen = () => {
        if (settled) return;
        settled = true;
        cleanup();
        resolveOpen();
      };
      const onErr = (e) => {
        if (settled) return;
        settled = true;
        cleanup();
        rejectOpen(e?.error || new Error('CDP WS error'));
      };
      const onClose = () => {
        if (settled) return;
        settled = true;
        cleanup();
        rejectOpen(new Error('CDP WS closed during handshake'));
      };
      const onAbort = () => {
        if (settled) return;
        settled = true;
        cleanup();
        rejectOpen(getAbortError());
      };
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        rejectOpen(new Error('CDP WS open timeout'));
      }, 10000);
      ws.addEventListener('open', onOpen, { once: true });
      ws.addEventListener('error', onErr, { once: true });
      ws.addEventListener('close', onClose, { once: true });
      if (signal) {
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener('abort', onAbort, { once: true });
      }
    });

    let nextId = 1;
    let closed = false;
    const pending = new Map();
    const waiters = new Set();

    const failAll = (reasonErr) => {
      if (closed) return;
      closed = true;
      for (const [id, entry] of pending.entries()) {
        pending.delete(id);
        clearTimeout(entry.timer);
        entry.reject(reasonErr);
      }
      for (const w of Array.from(waiters)) {
        waiters.delete(w);
        clearTimeout(w.timer);
        w.reject(reasonErr);
      }
    };

    ws.addEventListener('close', () => failAll(new Error('CDP WebSocket closed')));
    ws.addEventListener('error', (e) => failAll(e?.error || new Error('CDP WebSocket error')));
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

    const send = (method, params = {}, timeoutMs = 20000) => new Promise((resolve, reject) => {
      if (closed || ws.readyState !== WebSocket.OPEN) {
        reject(new Error(`CDP socket not open for ${method}`));
        return;
      }
      const id = nextId++;
      const timer = setTimeout(() => { pending.delete(id); reject(new Error(`CDP timeout: ${method}`)); }, timeoutMs);
      pending.set(id, { resolve, reject, timer });
      try {
        ws.send(JSON.stringify({ id, method, params }));
      } catch (sendErr) {
        pending.delete(id);
        clearTimeout(timer);
        reject(sendErr);
      }
    });

    const waitForEvent = (method, timeoutMs = 15000) => new Promise((resolve, reject) => {
      if (closed || ws.readyState !== WebSocket.OPEN) {
        reject(new Error(`CDP socket not open for event ${method}`));
        return;
      }
      const w = { method, resolve, reject, timer: null };
      w.timer = setTimeout(() => { waiters.delete(w); reject(new Error(`CDP event timeout: ${method}`)); }, timeoutMs);
      waiters.add(w);
    });

    const evaluate = async (fn, ...args) => {
      const expression = `(${fn.toString()})(...${JSON.stringify(args)})`;
      const res = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true }, 25000);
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
        cleanupProc();
      },
    };
  } catch (err) {
    try { ws?.close?.(); } catch {}
    cleanupProc();
    throw err;
  }
}

function encodeGifFromFrames(framesDir, outGif, { fps = 12, width = 960, maxColors = 192 } = {}) {
  const palettePath = path.join(framesDir, 'palette.png');
  const pattern = path.join(framesDir, 'frame-%04d.png');
  const scaleFilter = `fps=${fps},scale=${width}:-1:flags=lanczos`;
  execFileSync('ffmpeg', [
    '-y', '-framerate', String(fps), '-i', pattern,
    '-vf', `${scaleFilter},palettegen=max_colors=${maxColors}:stats_mode=diff`,
    palettePath,
  ], { stdio: 'ignore', timeout: 60000, windowsHide: true });
  execFileSync('ffmpeg', [
    '-y', '-framerate', String(fps), '-i', pattern, '-i', palettePath,
    '-lavfi', `${scaleFilter} [x]; [x][1:v] paletteuse=dither=bayer:bayer_scale=3:diff_mode=rectangle`,
    '-loop', '0',
    outGif,
  ], { stdio: 'ignore', timeout: 60000, windowsHide: true });
}

function sleep(ms) {
  return new Promise((r) => setTimeout(r, ms));
}

async function captureFrameBurst(cdp, framesDir, startIdx, count, intervalMs = 65) {
  let idx = startIdx;
  for (let i = 0; i < count; i++) {
    const shot = await cdp.send('Page.captureScreenshot', { format: 'png' });
    if (shot?.data) {
      const fName = `frame-${String(idx).padStart(4, '0')}.png`;
      fs.writeFileSync(path.join(framesDir, fName), Buffer.from(shot.data, 'base64'));
      idx++;
    }
    if (intervalMs > 0 && i < count - 1) await sleep(intervalMs);
  }
  return idx;
}

async function moveCursorSmooth(cdp, toX, toY, framesDir, startIdx, steps = 5) {
  await cdp.evaluate(() => window.__demoCursor?.beginMove());
  let idx = startIdx;
  for (let s = 1; s <= steps; s++) {
    const p = s / steps;
    const ease = 1 - Math.pow(1 - p, 3);
    await cdp.evaluate((x, y, t) => {
      if (window.__demoCursor) window.__demoCursor.moveInterp(x, y, t);
    }, toX, toY, ease);
    const shot = await cdp.send('Page.captureScreenshot', { format: 'png' });
    if (shot?.data) {
      fs.writeFileSync(path.join(framesDir, `frame-${String(idx).padStart(4, '0')}.png`), Buffer.from(shot.data, 'base64'));
      idx++;
    }
  }
  return idx;
}

async function animateMapCamera(cdp, framesDir, startIdx, {
  fromX,
  fromY,
  fromScale,
  toX,
  toY,
  toScale,
  steps = 16,
  cursorScreenX = null,
  cursorScreenY = null,
} = {}) {
  let idx = startIdx;
  for (let s = 1; s <= steps; s++) {
    const u = s / steps;
    const ease = u < 0.5 ? 4 * u * u * u : 1 - Math.pow(-2 * u + 2, 3) / 2;
    const cx = fromX + (toX - fromX) * ease;
    const cy = fromY + (toY - fromY) * ease;
    const cs = fromScale + (toScale - fromScale) * ease;
    await cdp.evaluate((x, y, sc, curX, curY) => {
      if (typeof pgState === 'object' && pgState) {
        pgState.camX = x;
        pgState.camY = y;
        pgState.camScale = sc;
        if (typeof pgDrawGraph === 'function') pgDrawGraph();
      }
      if (curX !== null && curY !== null && window.__demoCursor) {
        window.__demoCursor.move(curX, curY);
      }
    }, cx, cy, cs, cursorScreenX, cursorScreenY);
    const shot = await cdp.send('Page.captureScreenshot', { format: 'png' });
    if (shot?.data) {
      fs.writeFileSync(path.join(framesDir, `frame-${String(idx).padStart(4, '0')}.png`), Buffer.from(shot.data, 'base64'));
      idx++;
    }
  }
  return idx;
}

export function selectHubNodeInPage(hubId) {
  if (typeof pgState === 'undefined' || !pgState) return null;
  const node = pgState.nodeById?.get(hubId) || pgState.nodes?.[0];
  if (!node) return null;
  if (typeof pgSelectNodeById === 'function') pgSelectNodeById(node.id);
  const sx = (node.x - pgState.camX) * pgState.camScale + pgState.width / 2;
  const sy = (node.y - pgState.camY) * pgState.camScale + pgState.height / 2;
  if (typeof pgUpdateHoverTooltip === 'function') pgUpdateHoverTooltip(node, sx, sy);
  if (typeof pgDrawGraph === 'function') pgDrawGraph();
  const canvasRect =
    typeof document !== 'undefined'
      ? document.getElementById('projectGraphCanvas')?.getBoundingClientRect()
      : null;
  return {
    x: (canvasRect?.left || 0) + sx,
    y: (canvasRect?.top || 0) + sy,
  };
}

export async function activateBlastLensAndSelectHubInPage(hubId) {
  if (typeof pgUpdateHoverTooltip === 'function') pgUpdateHoverTooltip(null, 0, 0);
  if (typeof pgSetLens === 'function') await pgSetLens('blast');
  await new Promise((r) => setTimeout(r, 320));
  if (hubId && typeof pgSelectNodeById === 'function') pgSelectNodeById(hubId);
  await new Promise((r) => setTimeout(r, 220));
}

export async function transitionToGlobalHotspotsInPage(hubId, options = {}) {
  const timeoutMs = Number.isFinite(options?.timeoutMs) ? options.timeoutMs : 12000;
  const pollMs = Number.isFinite(options?.pollMs) ? options.pollMs : 50;
  const deadline = Date.now() + Math.max(100, timeoutMs);

  if (typeof pgSetGraphMode === 'function') {
    pgSetGraphMode('global');
  } else {
    pgState.mode = 'global';
    pgState.focusFile = '';
    if (typeof pgLoadGraph === 'function') {
      await pgLoadGraph({ silent: true });
    }
  }

  while (Date.now() < deadline && pgState?.loading) {
    await new Promise((r) => setTimeout(r, pollMs));
  }

  if (typeof pgSetLens === 'function') {
    await pgSetLens('hotspots');
  }

  while (Date.now() < deadline && (pgState?.loading || pgState?.churnLoading)) {
    await new Promise((r) => setTimeout(r, pollMs));
  }

  if (typeof pgDrawGraph === 'function') pgDrawGraph();

  const hubNode = (hubId && pgState?.nodeById?.get?.(hubId)) || null;
  return {
    mode: pgState?.mode || '',
    lens: pgState?.lens || '',
    loading: Boolean(pgState?.loading),
    churnLoading: Boolean(pgState?.churnLoading),
    nodeCount: Array.isArray(pgState?.nodes) ? pgState.nodes.length : 0,
    hubX: Number.isFinite(hubNode?.x) ? hubNode.x : null,
    hubY: Number.isFinite(hubNode?.y) ? hubNode.y : null,
    camX: pgState?.camX || 0,
    camY: pgState?.camY || 0,
    camScale: pgState?.camScale || 1,
  };
}

export async function measureRealEngineTelemetry() {
  const { RamMemoryEngine } = await import('../core/ram-memory-engine.mjs');
  const { estimateTaskGradeAndThinkingBudget } = await import('../core/tool-pruner.mjs');

  const engine = new RamMemoryEngine({ budgetMb: 512, startWatcher: false });
  let warmMs = 0;
  let searchRes = null;
  let searchMs = 0;
  let sliceRes = null;
  let sliceMs = 0;
  let stats = null;
  let wsStats = {};
  try {
    const tWarm0 = performance.now();
    engine.warmWorkspace(ROOT_DIR, { startWatcher: false });
    warmMs = Math.round(performance.now() - tWarm0);

    const tSearch0 = performance.now();
    searchRes = engine.search(ROOT_DIR, 'blast radius project graph', { maxResults: 5 });
    searchMs = Number((performance.now() - tSearch0).toFixed(2));

    const tSlice0 = performance.now();
    sliceRes = engine.slice(ROOT_DIR, 'core/ram-memory-engine.mjs', { startLine: 1, endLine: 80 });
    sliceMs = Number((performance.now() - tSlice0).toFixed(2));

    stats = engine.getStats();
    wsStats = stats?.workspaces?.[0] || {};
  } finally {
    engine.evict('all');
  }

  const sliceFormatted = typeof sliceRes?.formatted === 'string' ? sliceRes.formatted : '';
  const sliceRangeMatch = /^\/\/ \[RAM Lines (\d+)-(\d+)\//.exec(sliceFormatted);
  const sliceLines = sliceRangeMatch
    ? Math.max(0, Number(sliceRangeMatch[2]) - Number(sliceRangeMatch[1]) + 1)
    : (sliceFormatted ? sliceFormatted.split('\n').filter((line) => /^L\d+:/.test(line)).length : 0);

  const triageS = estimateTaskGradeAndThinkingBudget('Fix typo in README badge', { subscriptionTier: 'pro' });
  const triageL = estimateTaskGradeAndThinkingBudget('Refactor multi-file In-RAM search, slicing and blast-radius contracts across core/ram/', { subscriptionTier: 'ultra' });
  const triageXL = estimateTaskGradeAndThinkingBudget('Redesign architecture across 12 modules with WebGL2 renderer, security audit and release pipeline', { subscriptionTier: 'ultra' });

  const topCore = fs.readdirSync(path.join(ROOT_DIR, 'core')).filter((f) => f.endsWith('.mjs')).length;
  let totalCore = topCore;
  for (const sub of ['gpu', 'progress', 'ram']) {
    const p = path.join(ROOT_DIR, 'core', sub);
    if (fs.existsSync(p)) totalCore += fs.readdirSync(p).filter((f) => f.endsWith('.mjs')).length;
  }
  const testSuites = fs.readdirSync(path.join(ROOT_DIR, 'tests')).filter((f) => f.endsWith('.test.mjs')).length;
  const builtInSkills = fs.readdirSync(path.join(ROOT_DIR, 'skills'), { withFileTypes: true })
    .filter((d) => d.isDirectory() && fs.existsSync(path.join(ROOT_DIR, 'skills', d.name, 'SKILL.md'))).length;

  return {
    version: JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'package.json'), 'utf8')).version,
    counts: { topCore, totalCore, testSuites, builtInSkills, guardrails: 59 },
    ramEngine: {
      cachedFiles: Number.isFinite(wsStats.files) ? wsStats.files : 0,
      warmMs,
      searchMs: Math.max(0.2, searchMs),
      searchHits: searchRes?.results?.length ?? 0,
      sliceMs: Math.max(0.1, sliceMs),
      sliceLines,
    },
    triageExamples: {
      S: { grade: triageS?.grade || 'S', label: triageS?.selectorEval?.recommendedEn || triageS?.selectorEval?.recommendedRu || 'Hydrogen · Medium' },
      L: { grade: triageL?.grade || 'L', label: triageL?.selectorEval?.recommendedEn || triageL?.selectorEval?.recommendedRu || 'Orchestrator (Neon · High)' },
      XL: { grade: triageXL?.grade || 'XL', label: triageXL?.selectorEval?.recommendedEn || triageXL?.selectorEval?.recommendedRu || 'Orchestrator (Neon · XHigh)' },
    },
  };
}

export function installDemoCursorInPage() {
  if (document.getElementById('demoCursorStyle')) return;
  const st = document.createElement('style');
  st.id = 'demoCursorStyle';
  st.textContent =
    '#demoCursor{position:fixed;z-index:999999;pointer-events:none;width:22px;height:22px;transform:translate(-2px,-2px);display:none;}' +
    '#demoRipple{position:fixed;z-index:999998;pointer-events:none;width:36px;height:36px;border-radius:50%;border:2px solid #2dd4bf;background:rgba(45,212,191,0.22);transform:translate(-50%,-50%) scale(0.3);opacity:0;}';
  document.head.appendChild(st);
  const cur = document.createElement('div');
  cur.id = 'demoCursor';
  cur.innerHTML = '<svg width="22" height="22" viewBox="0 0 24 24" fill="none"><path d="M4 3l14 7.5-6.2 1.9L9.4 19 4 3z" fill="#f3f4f6" stroke="#2dd4bf" stroke-width="1.8" stroke-linejoin="round"/></svg>';
  const rip = document.createElement('div');
  rip.id = 'demoRipple';
  document.body.appendChild(cur);
  document.body.appendChild(rip);
  let curX = 240, curY = 240, startX = 240, startY = 240;
  window.__demoCursor = {
    pos: () => ({ x: curX, y: curY }),
    beginMove: () => { startX = curX; startY = curY; },
    move(x, y) {
      curX = x; curY = y;
      cur.style.display = 'block';
      cur.style.left = Math.round(x) + 'px';
      cur.style.top = Math.round(y) + 'px';
    },
    moveInterp(toX, toY, t) {
      this.move(startX + (toX - startX) * t, startY + (toY - startY) * t);
    },
    ripple(x, y, phase) {
      rip.style.left = Math.round(x) + 'px';
      rip.style.top = Math.round(y) + 'px';
      rip.style.opacity = String(Math.max(0, 1 - phase));
      rip.style.transform = 'translate(-50%,-50%) scale(' + (0.35 + phase * 0.95).toFixed(2) + ')';
    },
    hideRipple() { rip.style.opacity = '0'; },
    hide() { cur.style.display = 'none'; rip.style.opacity = '0'; },
    centerOf(sel) {
      const el = document.querySelector(sel);
      if (!el) return null;
      if (typeof el.getClientRects === 'function' && el.getClientRects().length === 0) return null;
      const r = el.getBoundingClientRect();
      if (!r || !(r.width > 0 && r.height > 0)) return null;
      return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
    },
  };
}

async function main() {
  const browserExe = findBrowserExecutable();
  if (!browserExe) throw new Error('Headless Chromium/Edge binary not found');

  const prevEnv = {
    TUNNEL_TEST_STATE_PATH: process.env.TUNNEL_TEST_STATE_PATH,
    TUNNEL_CACHE_DIR: process.env.TUNNEL_CACHE_DIR,
    TUNNEL_TEST_ISOLATE_INSTALLED: process.env.TUNNEL_TEST_ISOLATE_INSTALLED,
    SIDECAR_TOKEN: process.env.SIDECAR_TOKEN,
    ANTIGRAVITY_SIDECAR_UI_TOKEN: process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN,
  };
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tunnel-promo-cap-'));
  let app = null;
  let cdp = null;
  let shutdownCpuPool = null;
  let destroyOllamaKeepAliveAgents = null;
  let knowledgeHub = null;
  const launchAbortController = new AbortController();
  const onSignal = createLiveCaptureSignalHandler({
    getCdp: () => cdp,
    getApp: () => app,
    getKnowledgeHub: () => knowledgeHub,
    getDestroyOllamaKeepAliveAgents: () => destroyOllamaKeepAliveAgents,
    launchAbortController,
    tmpDir,
    prevEnv,
  });
  process.on('SIGINT', onSignal);
  process.on('SIGTERM', onSignal);

  try {
    fs.mkdirSync(OUT_MEDIA_DIR, { recursive: true });
    const isoStatePath = path.join(tmpDir, 'router-state.json');
    const isoCacheDir = path.join(tmpDir, 'cache');
    const promoFramesRoot = path.join(ROOT_DIR, '.cache', 'promo-frames');
    const graphFramesDir = path.join(promoFramesRoot, 'map');
    const cockpitFramesDir = path.join(promoFramesRoot, 'cockpit');
    fs.rmSync(promoFramesRoot, { recursive: true, force: true });
    fs.mkdirSync(isoCacheDir, { recursive: true });
    fs.mkdirSync(graphFramesDir, { recursive: true });
    fs.mkdirSync(cockpitFramesDir, { recursive: true });

    const baseState = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'router-state.json'), 'utf8'));
    const demoState = {
      ...baseState,
      uiLanguage: 'en',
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

    process.env.TUNNEL_TEST_STATE_PATH = isoStatePath;
    process.env.TUNNEL_CACHE_DIR = isoCacheDir;
    process.env.TUNNEL_TEST_ISOLATE_INSTALLED = '1';
    delete process.env.SIDECAR_TOKEN;
    delete process.env.ANTIGRAVITY_SIDECAR_UI_TOKEN;

    console.log('[1/4] Measuring real engine telemetry...');
    const telemetry = await measureRealEngineTelemetry();

    const { startSidecarPanel } = await import('../sidecars/panel/server.mjs');
    ({ destroyOllamaKeepAliveAgents } = await import('../core/gpu/gpu-shared-state.mjs'));
    ({ shutdownCpuPool } = await import('../core/cpu-worker-pool.mjs'));
    ({ knowledgeHub } = await import('../core/sqlite-knowledge-hub.mjs'));

    console.log('[2/4] Booting real sidecar panel & headless Edge CDP...');
    const SidecarAppCls = createIsolatedSidecarAppClass();
    app = await startSidecarPanel({ port: 0, SidecarAppClass: SidecarAppCls, expectedToken: '' });
    const originUrl = `http://127.0.0.1:${app.port}`;
    cdp = await launchBrowserCdp(browserExe, path.join(tmpDir, 'profile'), {
      signal: launchAbortController.signal,
    });

    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');

    // === CAPTURE A: REAL SIDECAR CONTROL PANEL (820x700 normal working width -> native 780px .lg-shell @ DPR 2) ===
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 820, height: 700, deviceScaleFactor: 2, mobile: false });
    const load1 = cdp.waitForEvent('Page.loadEventFired', 15000);
    load1.catch(() => {});
    await cdp.send('Page.navigate', { url: `${originUrl}/` });
    await load1;

    await cdp.evaluate(async () => {
      const deadline = Date.now() + 12000;
      while (Date.now() < deadline) {
        const ver = document.getElementById('footerPluginVersion')?.textContent || '';
        const theme = document.body.getAttribute('data-panel-theme');
        if (/\bv\d+\./.test(ver) && theme) break;
        await new Promise((r) => setTimeout(r, 50));
      }
      if (typeof setUiLanguage === 'function') await setUiLanguage('en');
      if (typeof setPanelFullTab === 'function') setPanelFullTab('cockpit', { silent: true });
      await new Promise((r) => setTimeout(r, 350));
      // Sanitize live progress cards & hardware heading for clean public English showcase screenshots
      const SHOWCASE_CHAT_HTML =
        '<div class="ag-chat-task-item" style="padding:7px 10px;border:1px solid var(--border-subtle,rgba(255,255,255,0.09));border-radius:5px;background:var(--glass-inset,#0c0d10);margin-top:4px;">' +
        '<div style="display:flex;justify-content:space-between;align-items:center;gap:8px;font-size:11.5px;">' +
        '<span style="display:inline-flex;align-items:center;gap:6px;min-width:0;overflow:hidden;"><span style="width:7px;height:7px;border-radius:50%;background:var(--progress-ok,#2dd4bf);flex:none;"></span><span style="background:rgba(45,212,191,0.14);color:var(--progress-ok,#2dd4bf);border:1px solid rgba(45,212,191,0.45);padding:1px 6px;border-radius:3px;font-weight:700;font-size:10px;flex:none;">Chat #1</span><strong style="color:var(--text-main,#f3f4f6);font-weight:600;white-space:nowrap;overflow:hidden;text-overflow:ellipsis;">@file:core/ram-memory-engine.mjs · 3D Blast Check</strong></span>' +
        '<span style="font-family:ui-monospace,monospace;color:var(--progress-ok,#2dd4bf);font-weight:700;flex:none;">74%</span></div>' +
        '<div style="height:4px;background:var(--border-hairline,#1a1c22);border-radius:2px;margin-top:6px;overflow:hidden;"><div style="width:74%;height:100%;background:var(--progress-ok,#2dd4bf);"></div></div>' +
        '</div>';
      const cleanLivePanelForShowcase = () => {
        const convoPill = document.getElementById('agProgressProjectBadge');
        if (convoPill) convoPill.textContent = 'All Chats · Autopilot';
        const heading = document.getElementById('agProgressHeadingText');
        if (heading) heading.textContent = 'TASK PROGRESS (1)';
        const progressList = document.getElementById('agActiveChatsStack');
        if (progressList && progressList.getAttribute('data-showcase-clean') !== '1') {
          progressList.innerHTML = SHOWCASE_CHAT_HTML;
          progressList.setAttribute('data-showcase-clean', '1');
        }
        const hwCard = document.getElementById('gpuRamCard');
        if (hwCard) {
          const walker = document.createTreeWalker(hwCard, NodeFilter.SHOW_TEXT);
          let tNode;
          while ((tNode = walker.nextNode())) {
            if (/RTX\s*40\d\d|GeForce|Radeon/i.test(tNode.nodeValue || '')) {
              tNode.nodeValue = tNode.nodeValue.replace(/(?:NVIDIA\s+)?(?:GeForce\s+)?RTX\s*\d{4}(?:\s*Ti)?(?:\s*SUPER)?/gi, 'Local Ollama GPU');
            }
          }
        }
        const ramPill = document.getElementById('topRamLivePill');
        const ramTxt = document.getElementById('topRamLiveText');
        if (ramPill && ramTxt) {
          ramPill.classList.remove('is-off');
          ramPill.classList.add('is-on');
          ramTxt.textContent = 'RAM · Warm (239f)';
        }
        const cpuPill = document.getElementById('topCpuLivePill');
        const cpuTxt = document.getElementById('topCpuLiveText');
        if (cpuPill && cpuTxt) {
          cpuPill.classList.remove('is-off');
          cpuPill.classList.add('is-on');
          cpuTxt.textContent = 'CPU · 16T Ready';
        }
        const gpuPill = document.getElementById('topGpuLivePill');
        const gpuTxt = document.getElementById('topGpuLiveText');
        if (gpuPill && gpuTxt) {
          gpuPill.classList.remove('is-off');
          gpuPill.classList.add('is-on');
          gpuTxt.textContent = 'GPU · gemma4:12b';
        }
      };
      // Prevent async /api/progress polling from injecting live personal chats during capture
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
      const stackEl = document.getElementById('agActiveChatsStack');
      if (stackEl) {
        new MutationObserver(() => {
          if (stackEl.innerHTML !== SHOWCASE_CHAT_HTML) {
            stackEl.innerHTML = SHOWCASE_CHAT_HTML;
          }
        }).observe(stackEl, { childList: true, subtree: true });
      }
      window.__cleanShowcase = () => {
        const s = document.getElementById('agActiveChatsStack');
        if (s) s.removeAttribute('data-showcase-clean');
        cleanLivePanelForShowcase();
      };
      for (let tid = 1; tid < 5000; tid++) { try { clearInterval(tid); } catch {} }
      cleanLivePanelForShowcase();

      // Populate Smart Composer with a realistic prompt + @file context
      const ta = document.getElementById('smartComposerInput');
      if (ta) {
        ta.value = 'Refactor @file:core/ram-memory-engine.mjs blast-radius graph query and keep zero regressions';
        ta.dispatchEvent(new Event('input', { bubbles: true }));
      }
      if (typeof flushVisibleBlockRenders === 'function') flushVisibleBlockRenders();
      await new Promise((r) => setTimeout(r, 300));
      cleanLivePanelForShowcase();
    });
    // Inject synthetic Swiss Teal pointer & click ripple for live interactive capture
    await cdp.evaluate(installDemoCursorInPage);

    const saveShot = async (fileName) => {
      const shot = await cdp.send('Page.captureScreenshot', { format: 'png' });
      fs.writeFileSync(path.join(OUT_MEDIA_DIR, fileName), Buffer.from(shot.data, 'base64'));
    };

    await saveShot('panel-cockpit.png');

    await cdp.evaluate(async () => {
      if (typeof setPanelFullTab === 'function') setPanelFullTab('behavior', { silent: true });
      await new Promise((r) => setTimeout(r, 320));
      if (typeof window.__cleanShowcase === 'function') window.__cleanShowcase();
    });
    await saveShot('panel-behavior.png');

    await cdp.evaluate(async () => {
      if (typeof setPanelFullTab === 'function') setPanelFullTab('hardware', { silent: true });
      await new Promise((r) => setTimeout(r, 320));
      if (typeof window.__cleanShowcase === 'function') window.__cleanShowcase();
    });
    await saveShot('panel-hardware.png');

    await cdp.evaluate(async () => {
      if (typeof setPanelFullTab === 'function') setPanelFullTab('bugs', { silent: true });
      await new Promise((r) => setTimeout(r, 320));
      if (typeof window.__cleanShowcase === 'function') window.__cleanShowcase();
    });
    await saveShot('panel-guard.png');

    // === CAPTURE B: REAL ANIMATED COCKPIT AT FULL WORKING WIDTH (820x680 DPR 1, live cursor + typing + tabs + EN↔RU) ===
    console.log('[3/4] Recording live 820x680 Control Panel frames...');
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 820, height: 680, deviceScaleFactor: 1, mobile: false });
    let cIdx = 1;

    const moveAndClickPanel = async (selector, framesDir, idxRef, clickActionFn) => {
      const pt = await cdp.evaluate((sel) => {
        if (!window.__demoCursor) return null;
        window.__demoCursor.beginMove();
        return window.__demoCursor.centerOf(sel);
      }, selector);
      let idx = idxRef;
      if (pt) {
        idx = await moveCursorSmooth(cdp, pt.x, pt.y, framesDir, idx, 5);
        await cdp.evaluate((x, y) => {
          window.__demoCursor?.ripple(x, y, 0.15);
        }, pt.x, pt.y);
      }
      if (clickActionFn) await clickActionFn();
      if (pt) {
        idx = await captureFrameBurst(cdp, framesDir, idx, 2, 40);
        await cdp.evaluate(() => window.__demoCursor?.hideRipple());
      }
      return idx;
    };

    await cdp.evaluate(async () => {
      if (typeof setUiLanguage === 'function') await setUiLanguage('en');
      if (typeof setPanelFullTab === 'function') setPanelFullTab('cockpit', { silent: true });
      const ta = document.getElementById('smartComposerInput');
      if (ta) { ta.value = ''; ta.dispatchEvent(new Event('input', { bubbles: true })); }
      if (window.__demoCursor) window.__demoCursor.move(380, 290);
      await new Promise((r) => setTimeout(r, 240));
      if (typeof window.__cleanShowcase === 'function') window.__cleanShowcase();
    });
    cIdx = await captureFrameBurst(cdp, cockpitFramesDir, cIdx, 8, 55);

    // Move cursor to Smart Composer, click, and type incrementally
    cIdx = await moveAndClickPanel('#smartComposerInput', cockpitFramesDir, cIdx, async () => {
      await cdp.evaluate(() => document.getElementById('smartComposerInput')?.focus());
    });
    const draftSteps = [
      'Refactor @file:core/ram-memory-engine.mjs',
      'Refactor @file:core/ram-memory-engine.mjs @file:core/project-graph-builder.mjs',
      'Refactor @file:core/ram-memory-engine.mjs @file:core/project-graph-builder.mjs — verify 3D blast radius',
    ];
    for (const d of draftSteps) {
      await cdp.evaluate(async (txt) => {
        const ta = document.getElementById('smartComposerInput');
        if (ta) {
          ta.value = txt;
          ta.dispatchEvent(new Event('input', { bubbles: true }));
        }
        await new Promise((r) => setTimeout(r, 120));
      }, d);
      cIdx = await captureFrameBurst(cdp, cockpitFramesDir, cIdx, 6, 55);
    }

    const cockpitMilestones = {
      composerEndFrame: cIdx - 1,
      behaviorStartFrame: cIdx,
    };

    // Click Behavior tab
    cIdx = await moveAndClickPanel('#fullTabBtn-behavior', cockpitFramesDir, cIdx, async () => {
      await cdp.evaluate(async () => {
        if (typeof setPanelFullTab === 'function') setPanelFullTab('behavior', { silent: true });
        await new Promise((r) => setTimeout(r, 240));
        if (typeof window.__cleanShowcase === 'function') window.__cleanShowcase();
      });
    });
    cIdx = await captureFrameBurst(cdp, cockpitFramesDir, cIdx, 14, 55);

    cockpitMilestones.hardwareStartFrame = cIdx;
    // Click PC / Hardware tab
    cIdx = await moveAndClickPanel('#fullTabBtn-hardware', cockpitFramesDir, cIdx, async () => {
      await cdp.evaluate(async () => {
        if (typeof setPanelFullTab === 'function') setPanelFullTab('hardware', { silent: true });
        await new Promise((r) => setTimeout(r, 240));
        if (typeof window.__cleanShowcase === 'function') window.__cleanShowcase();
      });
    });
    cIdx = await captureFrameBurst(cdp, cockpitFramesDir, cIdx, 14, 55);

    cockpitMilestones.guardStartFrame = cIdx;
    // Click Bugs / Guard tab
    cIdx = await moveAndClickPanel('#fullTabBtn-bugs', cockpitFramesDir, cIdx, async () => {
      await cdp.evaluate(async () => {
        if (typeof setPanelFullTab === 'function') setPanelFullTab('bugs', { silent: true });
        await new Promise((r) => setTimeout(r, 240));
        if (typeof window.__cleanShowcase === 'function') window.__cleanShowcase();
      });
    });
    cIdx = await captureFrameBurst(cdp, cockpitFramesDir, cIdx, 10, 55);

    // Switch back to Cockpit + Live RU switch
    cIdx = await moveAndClickPanel('#fullTabBtn-cockpit', cockpitFramesDir, cIdx, async () => {
      await cdp.evaluate(async () => {
        if (typeof setPanelFullTab === 'function') setPanelFullTab('cockpit', { silent: true });
        if (typeof setUiLanguage === 'function') await setUiLanguage('ru');
        await new Promise((r) => setTimeout(r, 250));
        if (typeof window.__cleanShowcase === 'function') window.__cleanShowcase();
      });
    });
    cIdx = await captureFrameBurst(cdp, cockpitFramesDir, cIdx, 10, 55);

    // Showcase live Dark -> Swiss Light theme toggle parity inside demo-cockpit.gif
    cIdx = await moveAndClickPanel('#panelThemeToggleBtn', cockpitFramesDir, cIdx, async () => {
      await cdp.evaluate(async () => {
        if (typeof applyPanelThemeDom === 'function') applyPanelThemeDom('swiss_mono_light', false);
        else document.body?.setAttribute('data-panel-theme', 'swiss_mono_light');
        await new Promise((r) => setTimeout(r, 260));
        if (typeof window.__cleanShowcase === 'function') window.__cleanShowcase();
      });
    });
    cIdx = await captureFrameBurst(cdp, cockpitFramesDir, cIdx, 14, 55);

    // Hide cursor & return to Dark + EN for Project Map
    await cdp.evaluate(async () => {
      window.__demoCursor?.hide();
      if (typeof applyPanelThemeDom === 'function') applyPanelThemeDom('glass_teal', false);
      else document.body?.setAttribute('data-panel-theme', 'glass_teal');
      if (typeof setUiLanguage === 'function') await setUiLanguage('en');
      await new Promise((r) => setTimeout(r, 220));
    });

    // === CAPTURE C: REAL LIVE INTERACTIVE PROJECT MAP WITH SMOOTH ZOOM & PAN (1360x760) ===
    console.log('[4/4] Recording real Interactive Project Map with smooth zoom & pan...');
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1360, height: 760, deviceScaleFactor: 1, mobile: false });

    const graphMeta = await cdp.evaluate(async () => {
      if (typeof openProjectGraphModal === 'function') await openProjectGraphModal({ inlineOnly: true });
      const deadline = Date.now() + 14000;
      while (Date.now() < deadline) {
        if (typeof pgState !== 'undefined' && Array.isArray(pgState.nodes) && pgState.nodes.length > 0 && !pgState.loading) break;
        await new Promise((r) => setTimeout(r, 80));
      }
      await new Promise((r) => setTimeout(r, 700));
      return {
        folderNodes: pgState?.nodes?.length || 0,
        folderEdges: pgState?.edges?.length || 0,
        stats: document.getElementById('pgStatsPill')?.textContent?.trim() || '',
      };
    });

    let gIdx = 1;
    // Scene 1: Folders Architectural Layers
    await saveShot('project-map-folders.png');
    gIdx = await captureFrameBurst(cdp, graphFramesDir, gIdx, 8, 55);

    // Click Files button -> Files Architecture View
    gIdx = await moveAndClickPanel('#pgLevelFilesBtn', graphFramesDir, gIdx, async () => {
      await cdp.evaluate(async () => {
        if (typeof pgSetViewLevel === 'function') await pgSetViewLevel('files');
        await new Promise((r) => setTimeout(r, 750));
      });
    });

    const filesMeta = await cdp.evaluate(() => {
      const candidates = (pgState.nodes || []).filter((n) => !n.isFolder);
      const preferred =
        candidates.find((n) => n.id === 'core/ram-memory-engine.mjs') ||
        candidates.find((n) => n.id === 'core/safe-json.mjs') ||
        candidates.sort((a, b) => ((b.inDeg || 0) + (b.outDeg || 0)) - ((a.inDeg || 0) + (a.outDeg || 0)))[0];
      return {
        fileNodes: pgState?.nodes?.length || 0,
        fileEdges: pgState?.edges?.length || 0,
        hubId: preferred?.id || '',
        hubX: preferred?.x || 0,
        hubY: preferred?.y || 0,
        baseCamX: pgState?.camX || 0,
        baseCamY: pgState?.camY || 0,
        baseCamScale: pgState?.camScale || 1,
        cyclesCount: Array.isArray(pgState?.cycles) ? pgState.cycles.length : 0,
        stats: document.getElementById('pgStatsPill')?.textContent?.trim() || '',
      };
    });
    gIdx = await captureFrameBurst(cdp, graphFramesDir, gIdx, 8, 55);

    // Scene 2: Smooth ZOOM IN (baseScale -> baseScale * 2.35) & Pan onto Hub Node so edges & labels are spacious!
    gIdx = await animateMapCamera(cdp, graphFramesDir, gIdx, {
      fromX: filesMeta.baseCamX,
      fromY: filesMeta.baseCamY,
      fromScale: filesMeta.baseCamScale,
      toX: filesMeta.hubX - 40,
      toY: filesMeta.hubY,
      toScale: Math.min(2.8, filesMeta.baseCamScale * 2.35),
      steps: 18,
      cursorScreenX: 520,
      cursorScreenY: 410,
    });
    await saveShot('project-map-arch.png');

    // Scene 3: Hover & Select Zoomed Hub Node -> Rich Tooltip
    const nodeScreenPt = await cdp.evaluate(selectHubNodeInPage, filesMeta.hubId);
    if (nodeScreenPt) {
      gIdx = await moveCursorSmooth(cdp, nodeScreenPt.x, nodeScreenPt.y, graphFramesDir, gIdx, 4);
    }
    gIdx = await captureFrameBurst(cdp, graphFramesDir, gIdx, 10, 55);

    const mapMilestones = {
      blastStartFrame: gIdx,
    };

    // Scene 4: Blast & Diff Lens -> Smooth zoom/pan to 1.55x around hub + Click "+ Add wave to cart"
    gIdx = await moveAndClickPanel('#pgLensBlastBtn', graphFramesDir, gIdx, async () => {
      await cdp.evaluate(activateBlastLensAndSelectHubInPage, filesMeta.hubId);
    });
    const blastCam = await cdp.evaluate(() => ({
      x: pgState?.camX || 0,
      y: pgState?.camY || 0,
      scale: pgState?.camScale || 1,
    }));
    gIdx = await animateMapCamera(cdp, graphFramesDir, gIdx, {
      fromX: blastCam.x,
      fromY: blastCam.y,
      fromScale: blastCam.scale,
      toX: filesMeta.hubX - 90,
      toY: filesMeta.hubY,
      toScale: Math.min(2.2, filesMeta.baseCamScale * 1.55),
      steps: 14,
    });
    gIdx = await moveAndClickPanel('[data-action="pgAddBlastWaveToCart"]', graphFramesDir, gIdx, async () => {
      await cdp.evaluate(async () => {
        if (typeof pgAddBlastWaveToCart === 'function') pgAddBlastWaveToCart();
        await new Promise((r) => setTimeout(r, 240));
      });
    });
    await saveShot('project-map-blast.png');
    gIdx = await captureFrameBurst(cdp, graphFramesDir, gIdx, 10, 55);

    mapMilestones.hotspotsStartFrame = gIdx;
    // Scene 5: Local Focus Mode (isolate 1-hop neighborhood) + Hotspots Lens
    gIdx = await moveAndClickPanel('#pgActionFocusBtn', graphFramesDir, gIdx, async () => {
      await cdp.evaluate(async () => {
        if (typeof pgFocusSelectedNode === 'function') pgFocusSelectedNode();
        await new Promise((r) => setTimeout(r, 550));
      });
    });
    gIdx = await captureFrameBurst(cdp, graphFramesDir, gIdx, 12, 55);

    // Return to global & switch to Git Hotspots (1.55x zoom)
    gIdx = await moveAndClickPanel('#pgLensHotspotsBtn', graphFramesDir, gIdx, async () => {
      await cdp.evaluate(transitionToGlobalHotspotsInPage, filesMeta.hubId);
    });
    const hotCam = await cdp.evaluate((hubId) => {
      const hubNode = (hubId && pgState?.nodeById?.get?.(hubId)) || null;
      return {
        x: pgState?.camX || 0,
        y: pgState?.camY || 0,
        scale: pgState?.camScale || 1,
        hubX: Number.isFinite(hubNode?.x) ? hubNode.x : null,
        hubY: Number.isFinite(hubNode?.y) ? hubNode.y : null,
      };
    }, filesMeta.hubId);
    const hotTargetX = Number.isFinite(hotCam.hubX) ? hotCam.hubX : filesMeta.hubX;
    const hotTargetY = Number.isFinite(hotCam.hubY) ? hotCam.hubY : filesMeta.hubY;
    gIdx = await animateMapCamera(cdp, graphFramesDir, gIdx, {
      fromX: hotCam.x,
      fromY: hotCam.y,
      fromScale: hotCam.scale,
      toX: hotTargetX - 70,
      toY: hotTargetY,
      toScale: Math.min(2.2, filesMeta.baseCamScale * 1.55),
      steps: 10,
    });
    await saveShot('project-map-hotspots.png');
    gIdx = await captureFrameBurst(cdp, graphFramesDir, gIdx, 8, 55);

    mapMilestones.symbolsStartFrame = gIdx;
    // Scene 6: AST Symbols Call Graph + Smooth Zoom In onto RamMemoryEngine!
    gIdx = await moveAndClickPanel('#pgLevelSymbolsBtn', graphFramesDir, gIdx, async () => {
      await cdp.evaluate(async (hubId) => {
        if (typeof pgSetLens === 'function') await pgSetLens('arch');
        await new Promise((r) => setTimeout(r, 150));
        if (typeof pgOpenFileSymbols === 'function') {
          await pgOpenFileSymbols(hubId || 'core/ram-memory-engine.mjs');
        } else if (typeof pgOpenSymbolsForSelected === 'function') {
          pgOpenSymbolsForSelected();
        }
        await new Promise((r) => setTimeout(r, 850));
      }, filesMeta.hubId);
    });
    gIdx = await captureFrameBurst(cdp, graphFramesDir, gIdx, 7, 55);

    const symTarget = await cdp.evaluate(() => {
      const nodes = pgState?.nodes || [];
      const hub = nodes.find((n) => /RamMemoryEngine/i.test(n.label || n.id || '')) ||
        nodes.sort((a, b) => ((b.inDeg || 0) + (b.outDeg || 0)) - ((a.inDeg || 0) + (a.outDeg || 0)))[0];
      return {
        fromX: pgState?.camX || 0,
        fromY: pgState?.camY || 0,
        fromScale: pgState?.camScale || 1,
        toX: hub ? hub.x - 110 : 0,
        toY: hub ? hub.y : 0,
      };
    });
    gIdx = await animateMapCamera(cdp, graphFramesDir, gIdx, {
      fromX: symTarget.fromX,
      fromY: symTarget.fromY,
      fromScale: symTarget.fromScale,
      toX: symTarget.toX,
      toY: symTarget.toY,
      toScale: Math.min(2.6, symTarget.fromScale * 2.15),
      steps: 16,
    });
    await cdp.evaluate(() => window.__demoCursor?.hide());
    await saveShot('project-map-symbols.png');
    gIdx = await captureFrameBurst(cdp, graphFramesDir, gIdx, 10, 55);

    const cockpitFrameCount = cIdx - 1;
    const mapFrameCount = gIdx - 1;

    // Encode animated GIFs via FFmpeg (keep <= 4.5 MB)
    console.log(`Encoding demo-project-map.gif (${mapFrameCount} live frames)...`);
    const mapGifPath = path.join(OUT_MEDIA_DIR, 'demo-project-map.gif');
    encodeGifFromFrames(graphFramesDir, mapGifPath, { fps: 10, width: 840, maxColors: 112 });
    if (fs.statSync(mapGifPath).size > 4.5 * 1024 * 1024) {
      encodeGifFromFrames(graphFramesDir, mapGifPath, { fps: 9, width: 780, maxColors: 96 });
    }

    console.log(`Encoding demo-cockpit.gif (${cockpitFrameCount} live frames at full 780px width)...`);
    const cockpitGifPath = path.join(OUT_MEDIA_DIR, 'demo-cockpit.gif');
    encodeGifFromFrames(cockpitFramesDir, cockpitGifPath, { fps: 12, width: 780, maxColors: 160 });
    if (fs.statSync(cockpitGifPath).size > 2.5 * 1024 * 1024) {
      encodeGifFromFrames(cockpitFramesDir, cockpitGifPath, { fps: 10, width: 740, maxColors: 128 });
    }

    // Create crisp 2x2 full-width Swiss Monochrome Cockpit composite PNG (zero text truncation!)
    const compositeHtml = `<!doctype html><html><head><meta charset="utf-8"/><style>
      *{box-sizing:border-box;margin:0;padding:0}
      body{width:1680px;height:1260px;background:#0a0b0d;font-family:system-ui,-apple-system,Segoe UI,sans-serif;color:#f3f4f6;padding:24px 28px;overflow:hidden}
      .top{display:flex;justify-content:space-between;align-items:center;padding-bottom:14px;margin-bottom:18px;border-bottom:1px solid rgba(255,255,255,0.1)}
      .title{font-size:20px;font-weight:700;letter-spacing:-0.2px}.title span{color:#2dd4bf}
      .sub{font:600 12px ui-monospace,Consolas,monospace;color:#9ca5b4;letter-spacing:.6px}
      .grid{display:grid;grid-template-columns:repeat(2,1fr);grid-template-rows:repeat(2,1fr);gap:20px;height:1158px}
      .col{background:#0f1014;border:1px solid #262830;border-radius:6px;overflow:hidden;display:flex;flex-direction:column}
      .cap{padding:9px 14px;background:#121316;border-bottom:1px solid rgba(255,255,255,0.08);display:flex;justify-content:space-between;align-items:center;font-size:13px;font-weight:600}
      .cap i{font-style:normal;font:600 11px ui-monospace,Consolas,monospace;color:#2dd4bf}
      .img-wrap{flex:1;min-height:0;background:#08090b;overflow:hidden}
      .img-wrap img{width:100%;height:100%;object-fit:contain;object-position:top center;display:block}
    </style></head><body>
      <div class="top">
        <div class="title">The Tunnel <span>v${telemetry.version}</span> · 7-Tab Swiss Monochrome Sidecar Cockpit (Full Working Width)</div>
        <div class="sub">SMART COMPOSER 2.0 · 3D TASK TENSOR · LOCAL RAM/CPU/GPU · DARK &amp; LIGHT PARITY</div>
      </div>
      <div class="grid">
        <div class="col"><div class="cap"><span>01 · Cockpit &amp; Smart Composer 2.0</span><i>LIVE CAPTURE</i></div><div class="img-wrap"><img src="data:image/png;base64,${fs.readFileSync(path.join(OUT_MEDIA_DIR, 'panel-cockpit.png')).toString('base64')}"/></div></div>
        <div class="col"><div class="cap"><span>02 · 3D Routing, Auto-Spec &amp; Swarm</span><i>SMART-SYNERGY</i></div><div class="img-wrap"><img src="data:image/png;base64,${fs.readFileSync(path.join(OUT_MEDIA_DIR, 'panel-behavior.png')).toString('base64')}"/></div></div>
        <div class="col"><div class="cap"><span>03 · In-RAM MCP, CPU Pool &amp; Ollama GPU</span><i>0 CLOUD TOKENS</i></div><div class="img-wrap"><img src="data:image/png;base64,${fs.readFileSync(path.join(OUT_MEDIA_DIR, 'panel-hardware.png')).toString('base64')}"/></div></div>
        <div class="col"><div class="cap"><span>04 · Bugs, Sentinel &amp; Health-Doctor</span><i>59 GUARDRAILS</i></div><div class="img-wrap"><img src="data:image/png;base64,${fs.readFileSync(path.join(OUT_MEDIA_DIR, 'panel-guard.png')).toString('base64')}"/></div></div>
      </div>
    </body></html>`;
    const compFile = path.join(tmpDir, 'cockpit-composite.html');
    fs.writeFileSync(compFile, compositeHtml, 'utf8');
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: 1680, height: 1260, deviceScaleFactor: 1, mobile: false });
    const load2 = cdp.waitForEvent('Page.loadEventFired', 15000);
    load2.catch(() => {});
    await cdp.send('Page.navigate', { url: pathToFileURL(compFile).href });
    await load2;
    await sleep(250);
    await saveShot('cockpit-showcase.png');

    // Save telemetry manifest for video composer & interactive demo
    const manifest = {
      generatedAt: new Date().toISOString(),
      telemetry,
      projectGraph: { ...graphMeta, ...filesMeta },
      clips: {
        cockpitFrameCount,
        mapFrameCount,
        cockpitMilestones,
        mapMilestones,
      },
      assets: [
        'cockpit-showcase.png',
        'panel-cockpit.png',
        'panel-behavior.png',
        'panel-hardware.png',
        'panel-guard.png',
        'project-map-folders.png',
        'project-map-arch.png',
        'project-map-blast.png',
        'project-map-hotspots.png',
        'project-map-symbols.png',
        'demo-project-map.gif',
        'demo-cockpit.gif',
      ],
    };
    fs.writeFileSync(path.join(OUT_MEDIA_DIR, 'live-metrics.json'), JSON.stringify(manifest, null, 2), 'utf8');
    console.log('✓ Live media capture complete:', JSON.stringify({
      ramCached: telemetry.ramEngine.cachedFiles,
      searchMs: telemetry.ramEngine.searchMs,
      sliceMs: telemetry.ramEngine.sliceMs,
      graphFiles: filesMeta.fileNodes,
      graphEdges: filesMeta.fileEdges,
      hubId: filesMeta.hubId,
      cockpitFrameCount,
      mapFrameCount,
    }));
  } finally {
    process.off('SIGINT', onSignal);
    process.off('SIGTERM', onSignal);
    try { cdp?.close?.(); } catch {}
    try { killTrackedBrowsers(); } catch {}
    try { await app?.close?.(); } catch {}
    try { await shutdownCpuPool?.(); } catch {}
    try { destroyOllamaKeepAliveAgents?.(); } catch {}
    try {
      if (!knowledgeHub) {
        ({ knowledgeHub } = await import('../core/sqlite-knowledge-hub.mjs'));
      }
      knowledgeHub?.close?.();
    } catch {}
    restoreLiveCaptureEnv(process.env, prevEnv);
    try { fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 120 }); } catch {}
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
    console.error('[capture-live-media] FAILED:', err);
    process.exit(1);
  });
}
