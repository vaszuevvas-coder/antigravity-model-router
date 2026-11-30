#!/usr/bin/env node
/**
 * @file render-showcase-8m-ru.mjs
 * @description Главный оркестратор сборки 8-минутного горизонтального 1080p-видео «The Tunnel v4.11.3»:
 *   1. Синтез единоголосной русской озвучки (atempo = 1.000) + .srt и экранные субтитры
 *   2. Сведение 8-актного саундтрека, подкастного EQ и 3D Haas стерео-SFX
 *   3. Генерация и линтинг детерминированной 16:9 композиции docs/demo/showcase-8m-ru.html
 *   4. Параллельный рендер 8 глав (4 воркера Edge CDP -> FFmpeg) и финальный мастеринг -14 LUFS
 */

import crypto from 'node:crypto';
import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { lintVideoCompositionContent } from '../skills/programmatic-video-studio/scripts/lint-video-composition.mjs';
import { SCENES_SPEC, SHOWCASE_META } from './showcase-8m-data.mjs';
import {
  buildCompactSubtitles,
  buildShowcaseMasterAudio,
  buildShowcaseSfxCues,
  buildShowcaseTimeline,
  formatSubtitlesAsSrt,
  synthesizeAllShowcaseVoices,
} from './showcase-8m-audio.mjs';
import { buildShowcaseHtml } from './showcase-8m-html.mjs';
import { ensureStudioSfxPack } from './lib/studio-sfx-library.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');
const FRAMES_ROOT = path.join(ROOT_DIR, '.cache', 'showcase-8m-frames');
const TTS_CACHE_DIR = path.join(ROOT_DIR, '.cache', 'showcase-8m-gemini');
const SFX_CACHE_DIR = path.join(ROOT_DIR, '.cache', 'showcase-8m-sfx');
const RENDER_CACHE_DIR = path.join(ROOT_DIR, '.cache', 'showcase-8m-render');
const DEMO_DIR = path.join(ROOT_DIR, 'docs', 'demo');
const MEDIA_DIR = path.join(ROOT_DIR, 'docs', 'media');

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

function killBrowser(proc) {
  if (!proc) return;
  if (process.platform === 'win32' && proc.pid) {
    try {
      execFileSync('taskkill', ['/PID', String(proc.pid), '/T', '/F'], {
        stdio: 'ignore',
        timeout: 5000,
        windowsHide: true,
      });
    } catch {}
  }
  try {
    if (!proc.killed) proc.kill('SIGKILL');
  } catch {}
}

async function launchCdp(browserExe, userDataDir) {
  const proc = spawn(browserExe, [
    '--headless=new',
    '--disable-gpu',
    '--no-first-run',
    '--no-default-browser-check',
    '--remote-debugging-port=0',
    `--window-size=${SHOWCASE_META.width},${SHOWCASE_META.height}`,
    '--force-color-profile=srgb',
    `--user-data-dir=${userDataDir}`,
    'about:blank',
  ], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });

  let ws = null;
  try {
    const { cdpPort } = await new Promise((resolveUrl, rejectUrl) => {
      let logs = '';
      let settled = false;
      const cleanup = () => {
        clearTimeout(timer);
        proc.stderr?.off('data', onData);
        proc.stdout?.off('data', onData);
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
      const onExit = (c, s) => fail(new Error(`Browser exited (${c ?? s}):\n${logs}`));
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
          pageWsUrl = Array.isArray(list)
            ? (list.find((x) => x?.type === 'page' && x?.webSocketDebuggerUrl)?.webSocketDebuggerUrl || null)
            : null;
        }
      } catch {}
      if (!pageWsUrl && proc.exitCode === null && proc.signalCode === null) await new Promise((r) => setTimeout(r, 80));
    }
    if (!pageWsUrl) throw new Error('No CDP page target found');

    ws = new WebSocket(pageWsUrl);
    await new Promise((res, rej) => {
      let settled = false;
      const cleanup = () => {
        clearTimeout(timer);
        ws.removeEventListener('open', onOpen);
        ws.removeEventListener('error', onErr);
        ws.removeEventListener('close', onClose);
      };
      const onOpen = () => { if (!settled) { settled = true; cleanup(); res(); } };
      const onErr = (e) => { if (!settled) { settled = true; cleanup(); rej(e?.error || new Error('CDP WS err')); } };
      const onClose = () => { if (!settled) { settled = true; cleanup(); rej(new Error('CDP WS closed')); } };
      const timer = setTimeout(() => { if (!settled) { settled = true; cleanup(); rej(new Error('CDP WS timeout')); } }, 10000);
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
      let msg = null;
      try { msg = JSON.parse(String(ev.data)); } catch { return; }
      if (!msg || typeof msg !== 'object') return;
      if (msg.id && pending.has(msg.id)) {
        const { resolve, reject, timer } = pending.get(msg.id);
        pending.delete(msg.id);
        clearTimeout(timer);
        if (msg.error) reject(new Error(msg.error.message || 'CDP error'));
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
      try { ws.send(JSON.stringify({ id, method, params })); } catch (e) {
        pending.delete(id); clearTimeout(timer); reject(e);
      }
    });

    const waitForEvent = (method, timeoutMs = 15000) => new Promise((resolve, reject) => {
      if (closed || ws.readyState !== WebSocket.OPEN) return reject(new Error(`CDP closed for ${method}`));
      const w = { method, resolve, reject, timer: null };
      w.timer = setTimeout(() => { waiters.delete(w); reject(new Error(`Event timeout: ${method}`)); }, timeoutMs);
      waiters.add(w);
    });

    return {
      send,
      waitForEvent,
      close() {
        failAll(new Error('CDP closed'));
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

export function createFfmpegPipeController(ff) {
  let ffStderr = '';
  let settled = false;
  let exited = false;
  let fatalErr = null;
  const drainWaiters = new Set();
  const failDrain = (err) => {
    for (const w of Array.from(drainWaiters)) {
      drainWaiters.delete(w);
      w.cleanup();
      w.reject(err);
    }
  };
  const closePromise = new Promise((resolve, reject) => {
    ff.stderr?.on('data', (c) => { ffStderr += c.toString('utf8'); });
    ff.once('error', (err) => { exited = true; if (!settled) { settled = true; fatalErr = err; failDrain(err); reject(err); } });
    ff.stdin?.on('error', (err) => { fatalErr = fatalErr || err; failDrain(err); });
    ff.once('close', (code) => {
      exited = true;
      if (code === 0 && !fatalErr) {
        failDrain(new Error('FFmpeg closed'));
        if (!settled) { settled = true; resolve(); }
      } else {
        const err = fatalErr || new Error(`FFmpeg failed (${code}): ${ffStderr.slice(-500)}`);
        fatalErr = err;
        failDrain(err);
        if (!settled) { settled = true; reject(err); }
      }
    });
  });
  closePromise.catch(() => {});

  const writeFrame = async (buf) => {
    if (fatalErr) throw fatalErr;
    if (exited || !ff.stdin || ff.stdin.destroyed || ff.stdin.writableEnded) {
      throw fatalErr || new Error(`FFmpeg stdin closed: ${ffStderr.slice(-500)}`);
    }
    const ok = ff.stdin.write(buf);
    if (ok) return;
    await new Promise((resolve, reject) => {
      const waiter = {
        reject,
        cleanup() { ff.stdin?.off('drain', onDrain); ff.stdin?.off('close', onClose); },
      };
      function onDrain() { drainWaiters.delete(waiter); waiter.cleanup(); resolve(); }
      function onClose() { drainWaiters.delete(waiter); waiter.cleanup(); reject(fatalErr || new Error('FFmpeg stdin closed on drain')); }
      drainWaiters.add(waiter);
      ff.stdin.once('drain', onDrain);
      ff.stdin.once('close', onClose);
    });
  };
  const finish = async () => {
    if (fatalErr) throw fatalErr;
    if (ff.stdin && !ff.stdin.destroyed && !ff.stdin.writableEnded) ff.stdin.end();
    await closePromise;
  };
  const abort = () => {
    try { ff.stdin?.destroy?.(); } catch {}
    if (process.platform === 'win32' && ff.pid) {
      try { execFileSync('taskkill', ['/PID', String(ff.pid), '/T', '/F'], { stdio: 'ignore', timeout: 4000, windowsHide: true }); } catch {}
    }
    try {
      if (!ff.killed && ff.exitCode === null) ff.kill('SIGKILL');
    } catch {}
  };
  return { writeFrame, finish, abort };
}

export function startStaticServer(docsDir, framesRoot) {
  const mime = {
    '.html': 'text/html; charset=utf-8',
    '.png': 'image/png',
    '.json': 'application/json; charset=utf-8',
    '.mp4': 'video/mp4',
    '.webm': 'video/webm',
  };
  const isContained = (root, cand) => {
    const rel = path.relative(root, cand);
    return Boolean(rel && !rel.startsWith('..') && !path.isAbsolute(rel));
  };
  const attachStreamCleanup = (stream, res) => {
    stream.on('error', () => {
      if (!res.headersSent) {
        res.writeHead(500);
      }
      if (!res.writableEnded) {
        res.end('Internal Server Error');
      }
    });
    res.on('close', () => {
      if (!stream.destroyed) stream.destroy();
    });
    return stream;
  };
  const serveFileWithRange = (req, res, abs) => {
    const stat = fs.statSync(abs);
    const total = stat.size;
    const ext = path.extname(abs).toLowerCase();
    const contentType = mime[ext] || 'application/octet-stream';
    const range = req.headers.range;
    if (range && /^bytes=\d*-\d*$/i.test(range)) {
      const [rawStart, rawEnd] = range.replace(/^bytes=/i, '').split('-');
      const start = rawStart ? Number(rawStart) : 0;
      const end = rawEnd ? Math.min(total - 1, Number(rawEnd)) : total - 1;
      if (!Number.isFinite(start) || !Number.isFinite(end) || start > end || start >= total) {
        res.writeHead(416, { 'Content-Range': `bytes */${total}` });
        res.end();
        return;
      }
      res.writeHead(206, {
        'Content-Type': contentType,
        'Content-Range': `bytes ${start}-${end}/${total}`,
        'Accept-Ranges': 'bytes',
        'Content-Length': String(end - start + 1),
      });
      attachStreamCleanup(fs.createReadStream(abs, { start, end }), res).pipe(res);
      return;
    }
    res.writeHead(200, {
      'Content-Type': contentType,
      'Accept-Ranges': 'bytes',
      'Content-Length': String(total),
    });
    attachStreamCleanup(fs.createReadStream(abs), res).pipe(res);
  };
  const server = http.createServer((req, res) => {
    let clean;
    try {
      clean = decodeURIComponent((req.url || '/').split('?')[0]);
    } catch {
      res.writeHead(400);
      res.end('Bad Request');
      return;
    }
    if (clean.startsWith('/showcase-8m-frames/')) {
      const rel = clean.slice('/showcase-8m-frames/'.length);
      const abs = path.resolve(framesRoot, rel);
      if (!isContained(framesRoot, abs) || !fs.existsSync(abs) || fs.statSync(abs).isDirectory()) {
        res.writeHead(404); res.end('Not found'); return;
      }
      serveFileWithRange(req, res, abs);
      return;
    }
    const rel = clean === '/' ? 'demo/showcase-8m-ru.html' : clean.replace(/^\/+/, '');
    const abs = path.resolve(docsDir, rel);
    if (!isContained(docsDir, abs) || !fs.existsSync(abs) || fs.statSync(abs).isDirectory()) {
      res.writeHead(404); res.end('Not found'); return;
    }
    serveFileWithRange(req, res, abs);
  });
  return new Promise((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', rejectListen);
      resolveListen({ server, port: server.address().port });
    });
  });
}

export function computeChapterCacheKey(rawOpts = {}) {
  const {
    chapter,
    startFrame,
    endFrame,
    scenes = [],
    htmlHash = '',
  } = rawOpts && typeof rawOpts === 'object' ? rawOpts : {};
  const sceneSig = (Array.isArray(scenes) ? scenes : [])
    .filter((sc) => sc && (!sc.chapterId || sc.chapterId === chapter?.id))
    .map((sc) => ({
      id: sc.id || '',
      startSec: Number(sc.startSec || 0),
      endSec: Number(sc.endSec || 0),
      durationSec: Number(sc.durationSec || 0),
      audioDurationSec: Number(sc.audioDurationSec || sc.ttsDurationSec || 0),
    }));
  return crypto
    .createHash('sha256')
    .update(JSON.stringify({
      chapterId: chapter?.id || '',
      startFrame: Number(startFrame) || 0,
      endFrame: Number(endFrame) || 0,
      htmlHash: String(htmlHash || ''),
      scenes: sceneSig,
    }))
    .digest('hex');
}

export function selectPendingChapterJobs(jobs, rawOpts = {}) {
  const safeJobs = Array.isArray(jobs) ? jobs : [];
  const {
    onlyChapter = '',
    isPilot = false,
    forceRerender = false,
    readCacheKey = (metaPath) => {
      if (!fs.existsSync(metaPath)) return '';
      return String(JSON.parse(fs.readFileSync(metaPath, 'utf8'))?.cacheKey || '');
    },
    statFile = (filePath) => (fs.existsSync(filePath) ? fs.statSync(filePath) : null),
  } = rawOpts && typeof rawOpts === 'object' ? rawOpts : {};
  if (onlyChapter) {
    const matched = safeJobs.filter((j) => j.chapter.id === onlyChapter);
    if (matched.length === 0) {
      throw new Error(`Неизвестная глава --chapter=${onlyChapter}`);
    }
    return matched;
  }
  return safeJobs.filter((j) => {
    if (isPilot || forceRerender) return true;
    const st = statFile(j.outMp4Path);
    if (!st || st.size <= 32768) return true;
    let cachedKey = '';
    try {
      cachedKey = readCacheKey(j.cacheMetaPath);
    } catch {
      cachedKey = '';
    }
    return !j.cacheKey || cachedKey !== j.cacheKey;
  });
}

export async function runChapterWorkerPool(pendingJobs, rawOpts = {}) {
  const { concurrency = 4, renderJob } = rawOpts && typeof rawOpts === 'object' ? rawOpts : {};
  const list = Array.isArray(pendingJobs) ? pendingJobs : [];
  if (list.length === 0) return;

  let nextJobIdx = 0;
  let aborted = false;
  let firstErr = null;
  const activeHandles = new Set();

  const registerHandle = (handle) => {
    if (!handle) return handle;
    activeHandles.add(handle);
    if (aborted) {
      try { handle.abort?.(); } catch {}
      try { handle.close?.(); } catch {}
    }
    return handle;
  };
  const unregisterHandle = (handle) => {
    if (handle) activeHandles.delete(handle);
  };
  const triggerAbort = (err) => {
    if (!firstErr) firstErr = err;
    aborted = true;
    for (const h of Array.from(activeHandles)) {
      try { h.abort?.(); } catch {}
      try { h.close?.(); } catch {}
    }
  };

  const workerCount = Math.min(Math.max(1, Number(concurrency) || 1), list.length);
  const workers = Array.from({ length: workerCount }, async (_, wId) => {
    while (!aborted) {
      const myIdx = nextJobIdx++;
      if (myIdx >= list.length) break;
      const job = list[myIdx];
      try {
        await renderJob(job, wId, {
          isAborted: () => aborted,
          registerHandle,
          unregisterHandle,
        });
      } catch (err) {
        triggerAbort(err);
        break;
      }
    }
  });

  await Promise.allSettled(workers);
  if (firstErr) throw firstErr;
}

async function renderChapterSegment({
  chapter,
  startFrame,
  endFrame,
  browserExe,
  port,
  htmlRelPath = 'demo/showcase-8m-ru.html',
  outMp4Path,
  tmpProfileDir,
  isAborted = () => false,
  registerHandle = () => {},
  unregisterHandle = () => {},
}) {
  let cdp = null;
  let ffCtrl = null;
  try {
    if (isAborted()) throw new Error(`Aborted before starting ${chapter.id}`);
    cdp = await launchCdp(browserExe, tmpProfileDir);
    registerHandle(cdp);
    if (isAborted()) throw new Error(`Aborted after CDP launch for ${chapter.id}`);
    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Emulation.setDeviceMetricsOverride', {
      width: SHOWCASE_META.width,
      height: SHOWCASE_META.height,
      deviceScaleFactor: 1,
      mobile: false,
    });
    const loaded = cdp.waitForEvent('Page.loadEventFired', 15000);
    loaded.catch(() => {});
    await cdp.send('Page.navigate', { url: `http://127.0.0.1:${port}/${htmlRelPath}?capture=1` });
    await loaded;

    if (isAborted()) throw new Error(`Aborted before FFmpeg spawn for ${chapter.id}`);
    const ff = spawn('ffmpeg', [
      '-y', '-f', 'image2pipe', '-vcodec', 'png', '-framerate', String(SHOWCASE_META.fps), '-i', '-',
      '-c:v', 'libx264', '-preset', 'medium', '-crf', '16', '-profile:v', 'high', '-level', '4.1',
      '-pix_fmt', 'yuv420p', '-r', String(SHOWCASE_META.fps), '-g', '60', '-bf', '2',
      '-video_track_timescale', '15360',
      outMp4Path,
    ], { stdio: ['pipe', 'ignore', 'pipe'], windowsHide: true });
    ffCtrl = createFfmpegPipeController(ff);
    registerHandle(ffCtrl);

    const totalInSeg = Math.max(1, endFrame - startFrame);
    for (let f = startFrame; f < endFrame; f++) {
      if (isAborted()) throw new Error(`Aborted mid-render for ${chapter.id}`);
      const tSec = Number((f / SHOWCASE_META.fps).toFixed(4));
      const evalRes = await cdp.send('Runtime.evaluate', { expression: `window.__seekAsync(${tSec})`, awaitPromise: true });
      if (evalRes?.exceptionDetails) {
        throw new Error(evalRes.exceptionDetails.exception?.description || evalRes.exceptionDetails.text || 'seekAsync runtime error');
      }
      const shot = await cdp.send('Page.captureScreenshot', { format: 'png' });
      await ffCtrl.writeFrame(Buffer.from(shot.data, 'base64'));
      const done = f - startFrame + 1;
      if (done % 300 === 0 || f === endFrame - 1) {
        console.log(`      [${chapter.id}] ${done}/${totalInSeg} кадров`);
      }
    }
    await ffCtrl.finish();
    unregisterHandle(ffCtrl);
    ffCtrl = null;
  } finally {
    unregisterHandle(ffCtrl);
    unregisterHandle(cdp);
    try { ffCtrl?.abort?.(); } catch {}
    try { cdp?.close?.(); } catch {}
  }
}

function ensureShortsReferenceVoiceWav() {
  const envRef = String(process.env.HIGGS_REF_AUDIO || '').trim();
  if (envRef && fs.existsSync(envRef)) {
    return {
      refAudioPath: envRef,
      refText: String(process.env.HIGGS_REF_TEXT || '').trim(),
    };
  }
  const sourceMono = path.join(ROOT_DIR, '.cache', 'shorts-gemini', 'monologue-3256cb25e66e.wav');
  if (!fs.existsSync(sourceMono)) return {};
  fs.mkdirSync(TTS_CACHE_DIR, { recursive: true });
  const refOut = path.join(TTS_CACHE_DIR, 'ref-shorts-v4113-voice.wav');
  if (!fs.existsSync(refOut) || fs.statSync(refOut).size < 4096) {
    execFileSync('ffmpeg', [
      '-y', '-i', sourceMono,
      '-af', 'atrim=start=7.22:end=15.05,asetpts=PTS-STARTPTS',
      '-ac', '1', '-ar', '24000', '-c:a', 'pcm_s16le',
      refOut,
    ], { stdio: 'ignore', timeout: 60000, windowsHide: true });
  }
  return {
    refAudioPath: refOut,
    refText: 'Плагин Таннел сам подберёт лёгкую модель и сбережёт треть токенов. Срез из памяти за миллисекунду и карта связей до правки.',
  };
}

export function buildValidatedShowcaseTimeline(voiceSegments, activeScenes = SCENES_SPEC) {
  const segList = Array.isArray(voiceSegments) ? voiceSegments : [];
  const specs = Array.isArray(activeScenes) && activeScenes.length > 0 ? activeScenes : SCENES_SPEC;
  const byId = new Map();
  for (const seg of segList) {
    const id = seg?.id || seg?.sceneId || '';
    if (id && !byId.has(id)) byId.set(id, seg);
  }
  const alignedSegments = specs.map((spec, idx) => {
    const matched = (spec?.id && byId.get(spec.id)) || segList[idx];
    if (!matched) {
      throw new Error(`Отсутствует голосовой сегмент для сцены ${spec?.id || `#${idx}`}`);
    }
    if (matched.id && spec?.id && matched.id !== spec.id) {
      throw new Error(`Рассинхрон сцен и озвучки: ожидалась ${spec.id}, получена ${matched.id}`);
    }
    return matched;
  });
  const timeline = buildShowcaseTimeline(alignedSegments, specs);
  for (const sc of timeline.scenes) {
    const start = Number.isFinite(Number(sc.trimStartSec)) ? Math.max(0, Number(sc.trimStartSec)) : 0;
    let end = Number.isFinite(Number(sc.trimEndSec)) ? Number(sc.trimEndSec) : start + 0.1;
    if (!(end > start)) {
      end = Number((start + Math.max(0.05, Number(sc.speechDurSec) || 0.1)).toFixed(3));
    }
    sc.trimStartSec = start;
    sc.trimEndSec = end;
  }
  return timeline;
}

async function main() {
  const args = new Set(process.argv.slice(2));
  const forceRerender = args.has('--force-render');
  const refreshTts = args.has('--refresh-tts');
  const pilotArg = process.argv.find((a) => a.startsWith('--pilot-scenes='));
  const pilotCount = pilotArg ? Math.max(1, Math.min(SCENES_SPEC.length, Number(pilotArg.split('=')[1]) || 2)) : 0;
  const isPilot = pilotCount > 0;
  const activeScenes = isPilot ? SCENES_SPEC.slice(0, pilotCount) : SCENES_SPEC;
  const onlyChapterArg = process.argv.find((a) => a.startsWith('--chapter='));
  const onlyChapter = onlyChapterArg ? onlyChapterArg.split('=')[1].trim() : '';

  const manifestPath = path.join(FRAMES_ROOT, 'manifest.json');
  if (!fs.existsSync(manifestPath)) {
    throw new Error('Отсутствует .cache/showcase-8m-frames/manifest.json — сначала выполните capture-showcase-8m-media.mjs');
  }
  const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'));

  const refVoice = ensureShortsReferenceVoiceWav();
  console.log(`[1/5] Озвучка ${activeScenes.length} сцен через Higgs Audio v3 (atempo = 1.000, компактные нижние субтитры + .srt)...`);
  const voiceResult = await synthesizeAllShowcaseVoices(TTS_CACHE_DIR, {
    provider: process.env.TTS_PROVIDER || 'higgs',
    scenes: activeScenes,
    forceRefresh: refreshTts,
    maxTokens: 2048,
    temperature: 0.72,
    seed: 42,
    ...refVoice,
  });
  const timeline = buildValidatedShowcaseTimeline(voiceResult.segments, activeScenes);
  console.log(`      Движок: ${voiceResult.engine} (${refVoice.refAudioPath ? 'voice-clone: shorts v4.11.3' : voiceResult.voiceId}) | Длительность: ${timeline.totalDurationSec.toFixed(2)}с (${(timeline.totalDurationSec / 60).toFixed(2)} мин)`);

  if (isPilot) {
    if (timeline.totalDurationSec < 18 || timeline.totalDurationSec > 80) {
      throw new Error(`Длительность пилота вне ожидаемого окна 18-80с: ${timeline.totalDurationSec.toFixed(1)}с`);
    }
  } else if (timeline.totalDurationSec < 410 || timeline.totalDurationSec > 610) {
    throw new Error(`Длительность вне коридора 7-10 мин: ${timeline.totalDurationSec.toFixed(1)}с`);
  }

  const subtitles = buildCompactSubtitles(timeline.scenes);
  fs.mkdirSync(MEDIA_DIR, { recursive: true });
  fs.mkdirSync(DEMO_DIR, { recursive: true });
  const segCacheDir = isPilot ? path.join(RENDER_CACHE_DIR, 'pilot') : RENDER_CACHE_DIR;
  fs.mkdirSync(segCacheDir, { recursive: true });

  const srtPath = path.join(MEDIA_DIR, isPilot ? 'the-tunnel-showcase-pilot-40s-ru.srt' : 'the-tunnel-showcase-8m-ru.srt');
  fs.writeFileSync(srtPath, formatSubtitlesAsSrt(subtitles), 'utf8');

  console.log('[2/5] Подготовка 37 студийных CC0-звуков и сведение Dark-Tech саундтрека...');
  const sfxPack = await ensureStudioSfxPack(SFX_CACHE_DIR);
  if (sfxPack.failures.length > 0) {
    console.warn(`[SFX] Пропущено ${sfxPack.failures.length} сэмплов: ${sfxPack.failures.map((f) => f.relPath).join(', ')}`);
  }
  const { cues: sfxCues, variety } = buildShowcaseSfxCues(timeline, manifest);
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tunnel-8m-render-'));
  let staticSrv = null;

  try {
    const rawMixWav = path.join(tmpDir, 'master-mix-raw.wav');
    const voiceOnlyOutPath = isPilot ? path.join(MEDIA_DIR, 'the-tunnel-showcase-pilot-40s-voice.wav') : '';
    const audioMetrics = buildShowcaseMasterAudio({ timeline, sfxCues, sfxCacheDir: SFX_CACHE_DIR, tmpDir, outWavPath: rawMixWav, voiceOnlyOutPath });
    console.log(`      Звук: ${variety.totalCues} CC0-SFX (${variety.distinctKinds.length} категорий) | peak=${audioMetrics.peakDb}dB | LUFS=${audioMetrics.approxLufs}`);

    console.log('[3/5] Генерация и проверка 4-слойной HTML-композиции (1920x1080)...');
    const htmlRelPath = isPilot ? 'demo/showcase-pilot-40s-ru.html' : 'demo/showcase-8m-ru.html';
    const htmlPath = path.join(ROOT_DIR, 'docs', htmlRelPath);
    const html = buildShowcaseHtml({ timeline, subtitles, manifest });
    const lintRes = lintVideoCompositionContent(html, `docs/${htmlRelPath}`);
    if (!lintRes.ok) {
      throw new Error(`Composition lint failed: ${JSON.stringify(lintRes.findings)}`);
    }
    fs.writeFileSync(htmlPath, html, 'utf8');

    const browserExe = findBrowserExecutable();
    if (!browserExe) throw new Error('Headless Edge/Chrome не найден');
    staticSrv = await startStaticServer(path.join(ROOT_DIR, 'docs'), FRAMES_ROOT);

    const htmlHash = crypto.createHash('sha256').update(html).digest('hex');
    const totalFrames = Math.round(timeline.totalDurationSec * SHOWCASE_META.fps);
    const jobs = timeline.chapters.map((ch, idx) => {
      const startFrame = idx === 0 ? 0 : timeline.chapters[idx - 1].endFrame;
      const endFrame = idx === timeline.chapters.length - 1 ? totalFrames : ch.endFrame;
      const outMp4Path = path.join(segCacheDir, `${ch.id}.mp4`);
      const cacheMetaPath = `${outMp4Path}.cache.json`;
      const cacheKey = computeChapterCacheKey({
        chapter: ch,
        startFrame,
        endFrame,
        scenes: timeline.scenes,
        htmlHash,
      });
      return {
        chapter: ch,
        startFrame,
        endFrame,
        outMp4Path,
        cacheMetaPath,
        cacheKey,
      };
    });

    const pendingJobs = selectPendingChapterJobs(jobs, {
      onlyChapter,
      isPilot,
      forceRerender,
    });

    const CONCURRENCY = Number(process.env.SHOWCASE_WORKERS) || 4;
    console.log(`[4/5] Параллельный рендер ${pendingJobs.length}/${jobs.length} глав (${totalFrames} кадров, воркеров: ${CONCURRENCY})...`);

    await runChapterWorkerPool(pendingJobs, {
      concurrency: CONCURRENCY,
      renderJob: async (job, wId, ctx) => {
        const profDir = path.join(tmpDir, `prof-${wId}-${job.chapter.id}`);
        await renderChapterSegment({
          chapter: job.chapter,
          startFrame: job.startFrame,
          endFrame: job.endFrame,
          browserExe,
          port: staticSrv.port,
          htmlRelPath,
          outMp4Path: job.outMp4Path,
          tmpProfileDir: profDir,
          isAborted: ctx.isAborted,
          registerHandle: ctx.registerHandle,
          unregisterHandle: ctx.unregisterHandle,
        });
        fs.writeFileSync(
          job.cacheMetaPath,
          JSON.stringify({
            cacheKey: job.cacheKey,
            chapterId: job.chapter.id,
            startFrame: job.startFrame,
            endFrame: job.endFrame,
            updatedAt: new Date().toISOString(),
          }, null, 2),
          'utf8'
        );
      },
    });

    if (onlyChapter) {
      console.log(`✓ Глава ${onlyChapter} отрендерена (${pendingJobs[0]?.outMp4Path}); финальная склейка пропущена в режиме --chapter=.`);
      return;
    }

    const missingSegments = jobs.filter((j) => !fs.existsSync(j.outMp4Path) || fs.statSync(j.outMp4Path).size <= 32768);
    if (missingSegments.length > 0) {
      throw new Error(`Отсутствуют или повреждены сегменты глав для concat: ${missingSegments.map((j) => j.chapter.id).join(', ')}`);
    }

    console.log('[5/5] Склейка глав и мастеринг -14 LUFS в финальный MP4...');
    const concatListPath = path.join(tmpDir, 'concat.txt');
    fs.writeFileSync(
      concatListPath,
      jobs.map((j) => `file '${j.outMp4Path.replace(/\\/g, '/').replace(/'/g, "'\\''")}'`).join('\n'),
      'utf8'
    );
    const silentFullPath = path.join(tmpDir, 'full-silent.mp4');
    execFileSync('ffmpeg', [
      '-y', '-f', 'concat', '-safe', '0', '-i', concatListPath,
      '-c', 'copy',
      silentFullPath,
    ], { stdio: 'ignore', timeout: 180000, windowsHide: true });

    const finalMp4Path = path.join(MEDIA_DIR, isPilot ? 'the-tunnel-showcase-pilot-40s-ru.mp4' : 'the-tunnel-showcase-8m-ru.mp4');
    execFileSync('ffmpeg', [
      '-y', '-i', silentFullPath, '-i', rawMixWav,
      '-filter_complex', '[1:a]loudnorm=I=-14:TP=-1.2:LRA=8[aout]',
      '-map', '0:v:0', '-map', '[aout]',
      '-c:v', 'copy', '-c:a', 'aac', '-b:a', '192k', '-ar', '48000',
      '-movflags', '+faststart', '-shortest',
      finalMp4Path,
    ], { stdio: 'ignore', timeout: 300000, windowsHide: true });

    const mb = (fs.statSync(finalMp4Path).size / (1024 * 1024)).toFixed(2);
    console.log(`✓ Готово: ${finalMp4Path} (${mb} MB) | ${htmlPath}`);
  } finally {
    try { staticSrv?.server?.close?.(); } catch {}
    try { staticSrv?.server?.closeAllConnections?.(); } catch {}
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
    console.error('[render-showcase-8m-ru] FAILED:', err);
    process.exit(1);
  });
}
