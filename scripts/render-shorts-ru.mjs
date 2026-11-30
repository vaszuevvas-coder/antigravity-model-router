#!/usr/bin/env node
/**
 * @file render-shorts-ru.mjs
 * @description Renders a 20.00s vertical 1080x1920 (30fps) high-retention Russian Shorts/Reels video
 *              for The Tunnel with:
 *              - Google Gemini 3.8 Flash TTS (Voice Design persona) + Gemini 3.5 Transcribe word timings
 *                (automatic Edge Neural TTS v2 fallback when GEMINI_API_KEY is absent)
 *              - Live glass_teal Russian UI & WebGL2 Project Map captures (.cache/shorts-ru-frames/)
 *              - 3-act Lyria 3.5 / evolving stereo tech score + round-robin Haas 3D SFX @ -14 LUFS
 */

import { execFileSync, spawn } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  analyzeWavBufferAcousticMetrics,
  auditSfxCueVariety,
  synthesizeProceduralWavBuffer,
} from '../skills/programmatic-video-studio/scripts/compose-video-sfx.mjs';
import { lintVideoCompositionContent } from '../skills/programmatic-video-studio/scripts/lint-video-composition.mjs';
import {
  generateLyriaSoundtrack,
  resolveGeminiApiKey,
  synthesizeSingleTakeRussianMonologue,
  synthesizeStudioRussianVoiceover,
} from './lib/gemini-media-engine.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');
const MEDIA_DIR = path.join(ROOT_DIR, 'docs', 'media');
const DEMO_DIR = path.join(ROOT_DIR, 'docs', 'demo');
const FRAMES_ROOT = path.join(ROOT_DIR, '.cache', 'shorts-ru-frames');
const GEMINI_CACHE_DIR = path.join(ROOT_DIR, '.cache', 'shorts-gemini');

const DURATION_SEC = 20.0;
const FPS = 30;
const TOTAL_FRAMES = Math.round(DURATION_SEC * FPS); // 600 frames
const SAMPLE_RATE = 48000;
const WIDTH = 1080;
const HEIGHT = 1920;

const SCRIPT_SEGMENTS = [
  {
    id: 's1',
    rate: '+6%',
    pitch: '+1Hz',
    style: 'energetic friendly conversational podcast',
    ttsText: 'Сливаешь недельную квоту за пару часов?',
    displayGroups: [
      { words: ['Сливаешь', 'недельную'], ttsCount: 2, accent: 'pain' },
      { words: ['квоту', 'за', 'пару', 'часов?'], ttsCount: 4, accent: 'pain' },
    ],
  },
  {
    id: 's2',
    rate: '+6%',
    pitch: '-1Hz',
    style: 'energetic friendly conversational podcast',
    ttsText: '<breath> Тяжёлая модель читает файлы целиком — лимит пустой, а соседний код сломан.',
    displayGroups: [
      { words: ['Тяжёлая', 'модель'], ttsCount: 2, accent: 'pain' },
      { words: ['читает', 'файлы', 'целиком —'], ttsCount: 3 },
      { words: ['лимит', 'пустой,'], ttsCount: 2, accent: 'pain' },
      { words: ['а', 'соседний', 'код', 'сломан.'], ttsCount: 4, accent: 'pain' },
    ],
  },
  {
    id: 's3',
    rate: '+6%',
    pitch: '+1Hz',
    style: 'energetic friendly conversational podcast',
    ttsText: 'Плагин Таннел сам подберёт лёгкую модель и сбережёт треть токенов.',
    displayGroups: [
      { words: ['Плагин', 'The', 'Tunnel'], ttsCount: 2, accent: 'teal' },
      { words: ['сам', 'подберёт', 'лёгкую', 'модель'], ttsCount: 4 },
      { words: ['и', 'сбережёт', '−35%', 'токенов.'], ttsCount: 4, accent: 'amber' },
    ],
  },
  {
    id: 's4',
    rate: '+6%',
    pitch: '+1Hz',
    style: 'energetic friendly conversational podcast',
    ttsText: '<breath> Срез из памяти за миллисекунду и карта связей до правки.',
    displayGroups: [
      { words: ['Срез', 'из', 'памяти'], ttsCount: 3, accent: 'teal' },
      { words: ['за', 'миллисекунду'], ttsCount: 2, accent: 'amber' },
      { words: ['и', 'карта', 'связей', 'до', 'правки.'], ttsCount: 5, accent: 'teal' },
    ],
  },
  {
    id: 's5',
    rate: '+5%',
    pitch: '+1Hz',
    style: 'energetic friendly conversational podcast',
    ttsText: 'Бесплатно в один клик — и ты забудешь, как...',
    displayGroups: [
      { words: ['Бесплатно', 'в', '1', 'клик —'], ttsCount: 4, accent: 'amber' },
      { words: ['и', 'ты', 'забудешь,', 'как…'], ttsCount: 4, accent: 'teal' },
    ],
  },
];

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

export function killBrowser(proc) {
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

export async function launchCdp(browserExe, userDataDir) {
  const proc = spawn(browserExe, [
    '--headless=new',
    '--disable-gpu',
    '--no-first-run',
    '--no-default-browser-check',
    '--remote-debugging-port=0',
    `--window-size=${WIDTH},${HEIGHT}`,
    '--force-color-profile=srgb',
    `--user-data-dir=${userDataDir}`,
    'about:blank',
  ], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });

  let ws = null;
  try {
    const { cdpPort } = await new Promise((resolveUrl, rejectUrl) => {
      let logs = '';
      let settled = false;
      const cleanupListeners = () => {
        clearTimeout(timer);
        proc.stderr?.off('data', onData);
        proc.stdout?.off('data', onData);
        proc.off('error', onError);
        proc.off('exit', onExit);
      };
      const fail = (err) => {
        if (settled) return;
        settled = true;
        cleanupListeners();
        rejectUrl(err);
      };
      const timer = setTimeout(() => fail(new Error(`CDP timeout:\n${logs}`)), 15000);
      const onError = (err) => fail(err);
      const onExit = (code, signal) => fail(new Error(`Browser exited early (${code ?? signal}):\n${logs}`));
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
    if (!pageWsUrl) {
      throw new Error('No CDP page target found');
    }

    ws = new WebSocket(pageWsUrl);
    await new Promise((res, rej) => {
      let settled = false;
      const cleanup = () => {
        clearTimeout(timer);
        ws.removeEventListener('open', onOpen);
        ws.removeEventListener('error', onErr);
        ws.removeEventListener('close', onClose);
      };
      const onOpen = () => {
        if (settled) return;
        settled = true;
        cleanup();
        res();
      };
      const onErr = (e) => {
        if (settled) return;
        settled = true;
        cleanup();
        rej(e?.error || new Error('CDP WS error'));
      };
      const onClose = () => {
        if (settled) return;
        settled = true;
        cleanup();
        rej(new Error('CDP WS closed during handshake'));
      };
      const timer = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanup();
        rej(new Error('CDP WS open timeout'));
      }, 10000);
      ws.addEventListener('open', onOpen, { once: true });
      ws.addEventListener('error', onErr, { once: true });
      ws.addEventListener('close', onClose, { once: true });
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
      let msg = null;
      try {
        msg = JSON.parse(String(ev.data));
      } catch {
        return;
      }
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
      w.timer = setTimeout(() => { waiters.delete(w); reject(new Error(`Event timeout: ${method}`)); }, timeoutMs);
      waiters.add(w);
    });

    return {
      send,
      waitForEvent,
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

export function createFfmpegPipeController(ff) {
  let ffStderr = '';
  let settled = false;
  let exited = false;
  let exitCode = null;
  let fatalErr = null;
  const drainWaiters = new Set();

  const failDrainWaiters = (err) => {
    for (const w of Array.from(drainWaiters)) {
      drainWaiters.delete(w);
      w.cleanup();
      w.reject(err);
    }
  };

  const closePromise = new Promise((resolve, reject) => {
    const finishOk = () => {
      if (settled) return;
      settled = true;
      resolve();
    };
    const finishErr = (err) => {
      if (settled) return;
      settled = true;
      fatalErr = fatalErr || err;
      failDrainWaiters(err);
      reject(err);
    };

    ff.stderr?.on('data', (c) => {
      ffStderr += c.toString('utf8');
    });
    ff.once('error', (err) => {
      exited = true;
      finishErr(err instanceof Error ? err : new Error(String(err)));
    });
    ff.stdin?.on('error', (err) => {
      const wrapped = err instanceof Error ? err : new Error(String(err));
      fatalErr = fatalErr || wrapped;
      failDrainWaiters(wrapped);
    });
    ff.once('close', (code, signal) => {
      exited = true;
      exitCode = code;
      if (code === 0 && !fatalErr) {
        failDrainWaiters(new Error('FFmpeg exited during write'));
        finishOk();
      } else {
        const reason = fatalErr || new Error(`FFmpeg failed (${code ?? signal}): ${ffStderr.slice(-600)}`);
        finishErr(reason);
      }
    });
  });
  closePromise.catch(() => {});

  const writeFrame = async (buf) => {
    if (fatalErr) throw fatalErr;
    if (exited || !ff.stdin || ff.stdin.destroyed || ff.stdin.writableEnded) {
      throw fatalErr || new Error(`FFmpeg stdin closed early (${exitCode}): ${ffStderr.slice(-600)}`);
    }
    let ok = false;
    try {
      ok = ff.stdin.write(buf);
    } catch (err) {
      fatalErr = fatalErr || err;
      throw err;
    }
    if (ok) return;
    if (fatalErr) throw fatalErr;
    if (exited || ff.stdin.destroyed || ff.stdin.writableEnded) {
      throw fatalErr || new Error(`FFmpeg exited during backpressure (${exitCode}): ${ffStderr.slice(-600)}`);
    }
    await new Promise((resolve, reject) => {
      const waiter = {
        reject,
        cleanup() {
          ff.stdin?.off('drain', onDrain);
          ff.stdin?.off('close', onStdinClose);
        },
      };
      function onDrain() {
        drainWaiters.delete(waiter);
        waiter.cleanup();
        resolve();
      }
      function onStdinClose() {
        drainWaiters.delete(waiter);
        waiter.cleanup();
        reject(fatalErr || new Error(`FFmpeg stdin closed while draining (${exitCode}): ${ffStderr.slice(-600)}`));
      }
      drainWaiters.add(waiter);
      ff.stdin.once('drain', onDrain);
      ff.stdin.once('close', onStdinClose);
    });
  };

  const finish = async () => {
    if (fatalErr) throw fatalErr;
    try {
      if (ff.stdin && !ff.stdin.destroyed && !ff.stdin.writableEnded) {
        ff.stdin.end();
      }
    } catch (err) {
      fatalErr = fatalErr || err;
    }
    await closePromise;
  };

  const abort = () => {
    try { ff.stdin?.destroy?.(); } catch {}
    if (process.platform === 'win32' && ff.pid) {
      try {
        execFileSync('taskkill', ['/PID', String(ff.pid), '/T', '/F'], {
          stdio: 'ignore',
          timeout: 5000,
          windowsHide: true,
        });
      } catch {}
    }
    try {
      if (!ff.killed && ff.exitCode === null) ff.kill('SIGKILL');
    } catch {}
  };

  return { writeFrame, finish, abort, getStderr: () => ffStderr };
}

/**
 * Custom tactile microswitch mouse click & mechanical key tap synthesizers.
 */
function synthesizeTactileClick(seed = 1) {
  const n = Math.floor(0.065 * SAMPLE_RATE);
  const out = new Float64Array(n);
  let state = seed >>> 0;
  const rand = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return (state / 4294967296) * 2 - 1;
  };
  let ph1 = 0;
  let ph2 = 0;
  for (let i = 0; i < n; i++) {
    const t = i / SAMPLE_RATE;
    // Primary microswitch click at t=0
    ph1 += (2 * Math.PI * (2900 * Math.exp(-t * 140) + 680)) / SAMPLE_RATE;
    const press = (Math.sin(ph1) * 0.65 + rand() * 0.35) * Math.exp(-t * 130);
    // Subtle spring release click at t=22ms
    let rel = 0;
    if (t >= 0.022) {
      const dt = t - 0.022;
      ph2 += (2 * Math.PI * (2100 * Math.exp(-dt * 120) + 520)) / SAMPLE_RATE;
      rel = (Math.sin(ph2) * 0.5 + rand() * 0.25) * Math.exp(-dt * 150) * 0.55;
    }
    out[i] = Math.max(-0.95, Math.min(0.95, (press + rel) * 0.92));
  }
  return out;
}

function synthesizeKeyTap(seed = 1) {
  const n = Math.floor(0.045 * SAMPLE_RATE);
  const out = new Float64Array(n);
  let state = (seed * 7919) >>> 0;
  const rand = () => {
    state = (Math.imul(state, 1664525) + 1013904223) >>> 0;
    return (state / 4294967296) * 2 - 1;
  };
  let ph = 0;
  for (let i = 0; i < n; i++) {
    const t = i / SAMPLE_RATE;
    ph += (2 * Math.PI * (1450 * Math.exp(-t * 110) + 290)) / SAMPLE_RATE;
    out[i] = Math.max(-0.9, Math.min(0.9, (Math.sin(ph) * 0.6 + rand() * 0.32) * Math.exp(-t * 115) * 0.78));
  }
  return out;
}

function decodeMonoWavSamples(wavBuf) {
  let pos = 12;
  let dataOffset = 44;
  let dataLength = wavBuf.length - 44;
  while (pos + 8 <= wavBuf.length) {
    const id = wavBuf.toString('ascii', pos, pos + 4);
    const sz = wavBuf.readUInt32LE(pos + 4);
    if (id === 'data') {
      dataOffset = pos + 8;
      dataLength = Math.min(sz, wavBuf.length - dataOffset);
      break;
    }
    pos += 8 + sz + (sz % 2);
  }
  const count = Math.floor(dataLength / 2);
  const arr = new Float32Array(count);
  for (let i = 0; i < count; i++) arr[i] = wavBuf.readInt16LE(dataOffset + i * 2) / 32768;
  return arr;
}

function decodeStereoWavSamples(wavBuf) {
  let pos = 12;
  let channels = 2;
  let dataOffset = 44;
  let dataLength = wavBuf.length - 44;
  while (pos + 8 <= wavBuf.length) {
    const id = wavBuf.toString('ascii', pos, pos + 4);
    const sz = wavBuf.readUInt32LE(pos + 4);
    if (id === 'fmt ' && pos + 24 <= wavBuf.length) {
      channels = wavBuf.readUInt16LE(pos + 10) || 2;
    } else if (id === 'data') {
      dataOffset = pos + 8;
      dataLength = Math.min(sz, wavBuf.length - dataOffset);
      break;
    }
    pos += 8 + sz + (sz % 2);
  }
  const frameCount = Math.floor(dataLength / (2 * channels));
  const left = new Float32Array(frameCount);
  const right = new Float32Array(frameCount);
  for (let i = 0; i < frameCount; i++) {
    const l = wavBuf.readInt16LE(dataOffset + i * channels * 2) / 32768;
    const r = channels >= 2 ? wavBuf.readInt16LE(dataOffset + (i * channels + 1) * 2) / 32768 : l;
    left[i] = l;
    right[i] = r;
  }
  return { left, right };
}

function encodeStereoPcm16Wav(left, right, sampleRate = SAMPLE_RATE) {
  const n = Math.min(left.length, right.length);
  const dataBytes = n * 4;
  const buf = Buffer.alloc(44 + dataBytes);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(2, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 4, 28);
  buf.writeUInt16LE(4, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(dataBytes, 40);
  for (let i = 0; i < n; i++) {
    const l = Math.max(-0.98, Math.min(0.98, left[i]));
    const r = Math.max(-0.98, Math.min(0.98, right[i]));
    buf.writeInt16LE(Math.round(l * 32767), 44 + i * 4);
    buf.writeInt16LE(Math.round(r * 32767), 44 + i * 4 + 2);
  }
  return buf;
}

/**
 * Aligns Gemini 3.5 Transcribe / Edge WordBoundary timestamps proportionally to display caption groups.
 */
export function buildSubtitleTimeline(alignedSegments) {
  const MIN_GROUP_MS = 120;
  const groups = [];
  for (const seg of alignedSegments) {
    const rawWords = Array.isArray(seg.words) ? seg.words : [];
    const segStartMs = Math.round(seg.startSec * 1000);
    const segDurMs = Math.max(seg.displayGroups.length * MIN_GROUP_MS, Math.round(seg.durationSec * 1000));
    const totalTtsTokens = seg.displayGroups.reduce((s, g) => s + g.ttsCount, 0) || 1;
    const useWordTimings = rawWords.length >= seg.displayGroups.length && rawWords.length > 0;
    let ttsIdx = 0;
    let prevSegEndMs = segStartMs - 1;

    for (let gi = 0; gi < seg.displayGroups.length; gi++) {
      const grp = seg.displayGroups[gi];
      const fracStart = ttsIdx / totalTtsTokens;
      ttsIdx += grp.ttsCount;
      const fracEnd = ttsIdx / totalTtsTokens;

      let gStartMs;
      let gEndMs;
      if (useWordTimings) {
        const startTok = Math.min(rawWords.length - 1, Math.floor(fracStart * rawWords.length));
        const endTok = Math.max(startTok, Math.min(rawWords.length - 1, Math.ceil(fracEnd * rawWords.length) - 1));
        const wFirst = rawWords[startTok];
        const wLast = rawWords[endTok];
        gStartMs = segStartMs + wFirst.offsetMs;
        gEndMs = segStartMs + wLast.offsetMs + Math.max(140, wLast.durationMs);
      } else {
        gStartMs = segStartMs + Math.round(fracStart * segDurMs);
        gEndMs = segStartMs + Math.round(fracEnd * segDurMs);
      }
      if (gi > 0 && gStartMs <= prevSegEndMs) {
        gStartMs = prevSegEndMs + 1;
      }
      if (gEndMs < gStartMs + MIN_GROUP_MS) {
        gEndMs = gStartMs + MIN_GROUP_MS;
      }
      prevSegEndMs = gEndMs;

      const dispCount = grp.words.length;
      const wordEntries = [];
      for (let wi = 0; wi < dispCount; wi++) {
        const subStart = gStartMs + Math.round((wi / dispCount) * (gEndMs - gStartMs));
        const subEnd = Math.max(
          subStart + 1,
          wi === dispCount - 1 ? gEndMs : gStartMs + Math.round(((wi + 1) / dispCount) * (gEndMs - gStartMs))
        );
        wordEntries.push({ text: grp.words[wi], startMs: subStart, endMs: subEnd });
      }
      groups.push({
        segId: seg.id,
        accent: grp.accent || '',
        startMs: gStartMs,
        endMs: gEndMs,
        words: wordEntries,
      });
    }
  }
  for (let i = 0; i < groups.length; i++) {
    if (i > 0 && groups[i].startMs <= groups[i - 1].endMs) {
      groups[i].startMs = groups[i - 1].endMs + 1;
    }
    if (groups[i].endMs < groups[i].startMs + MIN_GROUP_MS) {
      groups[i].endMs = groups[i].startMs + MIN_GROUP_MS;
    }
    const gStart = groups[i].startMs;
    const gEnd = groups[i].endMs;
    const gSpan = Math.max(1, gEnd - gStart);
    const wList = groups[i].words;
    const wCount = wList.length;
    if (wCount > 0) {
      const needsRescale =
        wList[0].startMs < gStart ||
        wList[wCount - 1].endMs > gEnd ||
        wList.some((w, wi) => w.endMs <= w.startMs || (wi > 0 && w.startMs < wList[wi - 1].endMs));
      if (needsRescale) {
        for (let wi = 0; wi < wCount; wi++) {
          wList[wi].startMs = gStart + Math.round((wi / wCount) * gSpan);
          wList[wi].endMs = Math.max(
            wList[wi].startMs + 1,
            wi === wCount - 1 ? gEnd : gStart + Math.round(((wi + 1) / wCount) * gSpan)
          );
        }
      }
    }
  }
  return groups;
}

export function buildAtempoFilters(rawRatio) {
  const ratio = Number(rawRatio);
  if (!Number.isFinite(ratio) || ratio <= 0) return [];
  if (Math.abs(ratio - 1.0) <= 0.015) return [];
  const filters = [];
  let rem = ratio;
  while (rem > 2.0) {
    filters.push('atempo=2.0000');
    rem /= 2.0;
  }
  while (rem < 0.5) {
    filters.push('atempo=0.5000');
    rem /= 0.5;
  }
  if (Math.abs(rem - 1.0) > 0.005) {
    filters.push(`atempo=${rem.toFixed(4)}`);
  }
  return filters;
}

/**
 * Decodes voice segments (or unbroken single-take monologue) into 48kHz PCM, applies warm
 * de-harsh podcast EQ (-1.8 dB @ 3.35 kHz, +1.6 dB @ 160 Hz), merges Lyria 3.5 / 3-act
 * stereo soundtrack, sidechain-ducks -12dB under speech, and layers round-robin Haas 3D SFX cues.
 */
export function buildMasterAudioWav({ alignedSegments, chapters, sfxCues, lyriaResult, tmpDir, outWavPath }) {
  const totalSamples = Math.round(DURATION_SEC * SAMPLE_RATE);
  const voiceTrack = new Float64Array(totalSamples);
  const voiceEqChain = [
    'highpass=f=78',
    'equalizer=f=160:t=q:w=1.1:g=1.6',
    'equalizer=f=3350:t=q:w=1.4:g=-1.8',
    'equalizer=f=7200:t=q:w=1.5:g=-1.2',
    'acompressor=threshold=-19dB:ratio=2.1:attack=18:release=120:makeup=1.8dB',
    'aresample=48000',
  ];

  const isSingleTake = alignedSegments.length > 0 && alignedSegments[0]?.singleTake === true;
  if (isSingleTake) {
    const mono = alignedSegments[0];
    const cleanWav = path.join(tmpDir, 'monologue-48k.wav');
    const trimDur = Math.max(0.5, (mono.monologueTrimEndSec - mono.monologueTrimStartSec) / Math.max(0.5, mono.atempo || 1));
    const fadeOutStart = Math.max(0.05, trimDur - 0.04);
    const filters = [
      `atrim=start=${mono.monologueTrimStartSec.toFixed(3)}:end=${mono.monologueTrimEndSec.toFixed(3)}`,
      'asetpts=PTS-STARTPTS',
      ...buildAtempoFilters(mono.atempo),
      `afade=t=in:st=0:d=0.02`,
      `afade=t=out:st=${fadeOutStart.toFixed(3)}:d=0.04`,
      ...voiceEqChain,
    ].join(',');
    execFileSync('ffmpeg', [
      '-y', '-i', mono.audioPath,
      '-af', filters,
      '-ac', '1', '-ar', String(SAMPLE_RATE), '-c:a', 'pcm_s16le',
      cleanWav,
    ], { stdio: 'ignore', timeout: 60000, windowsHide: true });

    const samples = decodeMonoWavSamples(fs.readFileSync(cleanWav));
    const insertSec = Number.isFinite(mono.monologueInsertSec) ? mono.monologueInsertSec : 0.12;
    const startSample = Math.max(0, Math.round(insertSec * SAMPLE_RATE));
    for (let i = 0; i < samples.length && startSample + i < totalSamples; i++) {
      voiceTrack[startSample + i] += samples[i] * 1.18;
    }
  } else {
    for (const seg of alignedSegments) {
      const cleanWav = path.join(tmpDir, `${seg.id}-48k.wav`);
      const filters = [
        `atrim=start=${seg.trimStartSec.toFixed(3)}:end=${seg.trimEndSec.toFixed(3)}`,
        'asetpts=PTS-STARTPTS',
        ...buildAtempoFilters(seg.atempo),
        ...voiceEqChain,
      ].join(',');
      execFileSync('ffmpeg', [
        '-y', '-i', seg.audioPath,
        '-af', filters,
        '-ac', '1', '-ar', String(SAMPLE_RATE), '-c:a', 'pcm_s16le',
        cleanWav,
      ], { stdio: 'ignore', timeout: 60000, windowsHide: true });

      const samples = decodeMonoWavSamples(fs.readFileSync(cleanWav));
      const startSample = Math.max(0, Math.round(seg.startSec * SAMPLE_RATE));
      for (let i = 0; i < samples.length && startSample + i < totalSamples; i++) {
        voiceTrack[startSample + i] += samples[i] * 1.15;
      }
    }
  }

  // Smooth envelope follower on voiceTrack for musical sidechain ducking
  const voiceEnv = new Float64Array(totalSamples);
  let env = 0;
  for (let i = 0; i < totalSamples; i++) {
    const a = Math.abs(voiceTrack[i]);
    const coeff = a > env ? 0.0045 : 0.00018;
    env += coeff * (a - env);
    voiceEnv[i] = env;
  }

  const left = new Float64Array(totalSamples);
  const right = new Float64Array(totalSamples);

  const act1End = chapters?.[0]?.end ?? 3.1;
  const act2End = chapters?.[1]?.end ?? 6.8;
  const act4Start = chapters?.[4]?.start ?? 16.7;

  if (lyriaResult?.ok && lyriaResult.audioPath && fs.existsSync(lyriaResult.audioPath)) {
    const lyriaWav = path.join(tmpDir, 'lyria-48k-stereo.wav');
    execFileSync('ffmpeg', [
      '-y', '-i', lyriaResult.audioPath,
      '-af', `atrim=0:${DURATION_SEC.toFixed(2)},asetpts=PTS-STARTPTS,aresample=48000`,
      '-ac', '2', '-ar', String(SAMPLE_RATE), '-c:a', 'pcm_s16le',
      lyriaWav,
    ], { stdio: 'ignore', timeout: 60000, windowsHide: true });
    const bed = decodeStereoWavSamples(fs.readFileSync(lyriaWav));
    for (let i = 0; i < totalSamples; i++) {
      const t = i / SAMPLE_RATE;
      const actGain = t < act1End ? 0.58 : (t < act2End ? 0.78 : (t < DURATION_SEC - 0.55 ? 0.92 : Math.max(0.25, (DURATION_SEC - t) / 0.55)));
      const bL = i < bed.left.length ? bed.left[i] : 0;
      const bR = i < bed.right.length ? bed.right[i] : 0;
      const duckGain = Math.max(0.20, 1.0 - Math.min(0.80, voiceEnv[i] * 7.5));
      left[i] = bL * 0.42 * actGain * duckGain + voiceTrack[i] * 0.96;
      right[i] = bR * 0.42 * actGain * duckGain + voiceTrack[i] * 0.96;
    }
  } else {
    // Evolving 3-act non-repetitive 122 BPM D-minor stereo tech score (fallback when Lyria is Free-Tier gated)
    const bpm = 122;
    const beatDur = 60 / bpm;
    const barDur = beatDur * 4;
    const chordProg = [
      { root: 73.42, third: 87.31 * 2, seventh: 130.81 * 2 },  // Dm9
      { root: 58.27, third: 73.42 * 2, seventh: 110.00 * 2 },  // Bbmaj7
      { root: 49.00, third: 58.27 * 2, seventh: 87.31 * 2 },   // Gm9
      { root: 55.00, third: 73.42 * 2, seventh: 98.00 * 2 },   // A7sus4
    ];
    const barPatterns = [
      [1, 0, 2, 1, 3, 0, 2, 1, 2, 3, 0, 1, 3, 2, 1, 0],
      [2, 1, 0, 3, 1, 2, 3, 0, 1, 0, 2, 3, 2, 1, 3, 2],
      [1, 2, 3, 0, 2, 1, 0, 3, 3, 1, 2, 0, 1, 3, 2, 1],
      [3, 0, 1, 2, 0, 3, 2, 1, 2, 0, 3, 1, 3, 2, 0, 3],
    ];
    let prng = 0x73f19a2d;
    const nextRand = () => {
      prng = (Math.imul(prng, 1664525) + 1013904223) >>> 0;
      return prng / 4294967296;
    };

    let bassPh = 0;
    let kickPh = 0;
    let arpPh = 0;
    let padPhA = 0;
    let padPhB = 0;
    let padPhC = 0;
    let lpL = 0;
    let lpR = 0;

    for (let i = 0; i < totalSamples; i++) {
      const t = i / SAMPLE_RATE;
      const masterEnv = Math.min(1, t / 0.12) * (t > DURATION_SEC - 0.35 ? Math.max(0.32, (DURATION_SEC - t) / 0.35) : 1);
      const barIdx = Math.floor(t / barDur);
      const beatIdx = Math.floor(t / beatDur);
      const beatPos = (t % beatDur) / beatDur;
      const step16 = Math.floor(t / (beatDur / 4));
      const stepPos = (t % (beatDur / 4)) / (beatDur / 4);
      const chord = chordProg[barIdx % chordProg.length];

      const inHookDry = t < act1End;
      const inPainPulse = t >= act1End && t < act2End;
      const inGroove = t >= act2End && t < 18.6;
      const inOutroTail = t >= 18.6;

      // Act 1: dry dark sub + stereo fifth drone (no drums)
      // Act 2: filtered 8th-note tension bass pulse sweeping cutoff up
      // Act 3: full syncopated tech groove with 4-bar chord & motif variation
      // Act 4: beat drops out for clean loop swell back into 0:00
      const isKickBeat = inGroove && ((beatIdx % 4 === 0) || (beatIdx % 4 === 2 && beatPos < 0.8) || (barIdx % 2 === 1 && step16 % 16 === 10));
      let kick = 0;
      if (inGroove && (step16 % 4 === 0 || (barIdx % 2 === 1 && step16 % 16 === 10))) {
        const kEnv = Math.exp(-beatPos * 11);
        const kickFreq = 142 * Math.exp(-beatPos * 19) + 46;
        kickPh += (2 * Math.PI * kickFreq) / SAMPLE_RATE;
        kick = Math.sin(kickPh) * kEnv * (isKickBeat ? 0.19 : 0.08);
      }

      const beatDuck = inGroove ? Math.min(1, 0.25 + beatPos * 1.45) : 1.0;
      const subPulse = inPainPulse ? Math.exp(-((t % (beatDur * 0.5)) / (beatDur * 0.5)) * 4.5) : 1.0;
      bassPh += (2 * Math.PI * chord.root) / SAMPLE_RATE;
      const subGain = inHookDry ? 0.095 : (inPainPulse ? 0.14 * subPulse : (inGroove ? 0.15 * beatDuck : 0.11));
      const sub = (Math.sin(bassPh) * 0.78 + Math.sin(bassPh * 2) * 0.2) * subGain;

      // Wide stereo chord pad (detuned stereo pair)
      padPhA += (2 * Math.PI * chord.root * 2.0) / SAMPLE_RATE;
      padPhB += (2 * Math.PI * chord.third) / SAMPLE_RATE;
      padPhC += (2 * Math.PI * chord.seventh) / SAMPLE_RATE;
      const padLevel = inHookDry ? 0.055 : (inPainPulse ? 0.068 : (inOutroTail ? 0.095 : 0.075));
      const padL = (Math.sin(padPhA) * 0.5 + Math.sin(padPhB + 0.4) * 0.35 + Math.sin(padPhC - 0.2) * 0.25) * padLevel * beatDuck;
      const padR = (Math.sin(padPhA + 0.3) * 0.5 + Math.sin(padPhB - 0.35) * 0.35 + Math.sin(padPhC + 0.45) * 0.25) * padLevel * beatDuck;

      // Evolving bar-varied stereo pluck motif (only enters at Act 2 pulse & blooms in Act 3)
      const pat = barPatterns[barIdx % barPatterns.length];
      const noteIdx = pat[step16 % 16];
      const arpFreqs = [0, chord.root * 4, chord.third * 2, chord.seventh * 2];
      let arpL = 0;
      let arpR = 0;
      if ((inPainPulse || inGroove) && noteIdx > 0) {
        arpPh += (2 * Math.PI * arpFreqs[noteIdx]) / SAMPLE_RATE;
        const arpEnv = Math.exp(-stepPos * (inPainPulse ? 9.5 : 7.0));
        const arpGain = inPainPulse ? 0.026 : 0.052;
        const arpSig = Math.sin(arpPh) * arpEnv * arpGain;
        const arpPan = ((step16 % 4) - 1.5) * 0.26;
        arpL = arpSig * (1 - Math.max(0, arpPan));
        arpR = arpSig * (1 + Math.min(0, arpPan));
      }

      // Crispy off-beat hi-hat & snare-rim on beats 2 & 4 during Act 3 groove
      let percL = 0;
      let percR = 0;
      if (inGroove) {
        const hatEnv = stepPos < 0.075 ? Math.exp(-stepPos * 92) : 0;
        const hatAcc = step16 % 4 === 2 ? 1.45 : (step16 % 2 === 1 ? 0.65 : 0.3);
        const hat = (nextRand() * 2 - 1) * hatEnv * 0.036 * hatAcc;
        const isSnare = (beatIdx % 4 === 1 || beatIdx % 4 === 3) && beatPos < 0.22;
        const snare = isSnare ? (nextRand() * 2 - 1) * Math.exp(-beatPos * 26) * 0.065 : 0;
        percL = hat * 0.82 + snare * 1.06;
        percR = hat * 1.18 + snare * 0.94;
      }

      const lpCoeff = inHookDry ? 0.14 : (inPainPulse ? 0.18 + ((t - act1End) / Math.max(0.5, act2End - act1End)) * 0.22 : 0.34);
      lpL += lpCoeff * ((sub + padL + kick) - lpL);
      lpR += lpCoeff * ((sub + padR + kick) - lpR);

      const musicL = lpL + arpL + percL;
      const musicR = lpR + arpR + percR;
      const duckGain = Math.max(0.20, 1.0 - Math.min(0.80, voiceEnv[i] * 7.5));
      left[i] = (musicL * duckGain + voiceTrack[i] * 0.96) * masterEnv;
      right[i] = (musicR * duckGain + voiceTrack[i] * 0.96) * masterEnv;
    }
  }

  // Layer 3: Non-repetitive 3D stereo Foley SFX (round-robin pitch + Haas micro-delay)
  for (let idx = 0; idx < sfxCues.length; idx++) {
    const cue = sfxCues[idx];
    const cuePan = Number.isFinite(Number(cue.pan)) ? Number(cue.pan) : (((idx % 5) - 2) * 0.15);
    const wavBuf = synthesizeProceduralWavBuffer(cue.kind, {
      seed: idx + 19,
      sampleRate: SAMPLE_RATE,
      stereo: true,
      variantIndex: Number.isFinite(Number(cue.variantIndex)) ? Number(cue.variantIndex) : idx,
      pitchSemitones: Number(cue.pitchSemitones) || 0,
      pan: cuePan,
      haasDelayMs: 0.34,
      ...(Number.isFinite(Number(cue.durationSec)) && Number(cue.durationSec) > 0
        ? { durationSec: Number(cue.durationSec) }
        : {}),
    });
    const decoded = decodeStereoWavSamples(wavBuf);
    const startSample = Math.max(0, Math.round(cue.timeSec * SAMPLE_RATE));
    const gainBase = cue.gain || 0.56;
    for (let j = 0; j < decoded.left.length && startSample + j < totalSamples; j++) {
      left[startSample + j] += decoded.left[j] * gainBase;
      right[startSample + j] += decoded.right[j] * gainBase;
    }
  }

  // Soft-knee limiter + peak headroom
  let peak = 0;
  for (let i = 0; i < totalSamples; i++) {
    left[i] = Math.tanh(left[i] * 1.06);
    right[i] = Math.tanh(right[i] * 1.06);
    const a = Math.max(Math.abs(left[i]), Math.abs(right[i]));
    if (a > peak) peak = a;
  }
  const scale = peak > 0.85 ? 0.85 / peak : 1;
  for (let i = 0; i < totalSamples; i++) {
    left[i] *= scale;
    right[i] *= scale;
  }

  const stereoWav = encodeStereoPcm16Wav(left, right, SAMPLE_RATE);
  fs.writeFileSync(outWavPath, stereoWav);
  return analyzeWavBufferAcousticMetrics(stereoWav);
}

function buildShortsHtml({ version, chapters, subtitles, clips }) {
  const pad4 = (n) => String(Math.max(1, n)).padStart(4, '0');
  const mapFiles = clips.map?.filesMeta || { fileNodes: 188, fileEdges: 419 };

  return `<!doctype html>
<html lang="ru">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=device-width, initial-scale=1.0" />
  <title>The Tunnel v${version} — YouTube Shorts 20s (RU)</title>
  <style>
    * { box-sizing: border-box; margin: 0; padding: 0; }
    html, body {
      width: 100%; height: 100%; overflow: hidden;
      background: #06080b; color: #f3f4f6;
      font-family: system-ui, -apple-system, 'Segoe UI', Inter, Roboto, sans-serif;
      user-select: none;
    }
    body.capture-mode { width: 1080px; height: 1920px; }
    body.capture-mode .controls-dock { display: none !important; }
    body.capture-mode .viewport-wrap { display: block; width: 1080px; height: 1920px; }

    .viewport-wrap {
      width: 100vw; height: 100vh; display: flex; flex-direction: column;
      align-items: center; justify-content: center; background: #040608;
    }
    .stage-shell {
      --accent: #ef4444;
      --accent-hi: #ff6b6b;
      --accent-soft: rgba(239,68,68,0.16);
      --accent-border: rgba(239,68,68,0.48);
      position: relative; width: 1080px; height: 1920px;
      background: radial-gradient(circle at 50% 22%, #1b1014 0%, #090b0f 52%, #06080b 100%);
      overflow: hidden; transform-origin: center center;
    }
    .stage-shell.is-teal {
      --accent: #14b8a6;
      --accent-hi: #2dd4bf;
      --accent-soft: rgba(20,184,166,0.16);
      --accent-border: rgba(45,212,191,0.50);
      background: radial-gradient(circle at 50% 22%, #0c2224 0%, #080d11 54%, #05080b 100%);
    }
    .bg-grid {
      position: absolute; inset: 0; pointer-events: none;
      background-image:
        linear-gradient(to right, rgba(255,255,255,0.036) 1px, transparent 1px),
        linear-gradient(to bottom, rgba(255,255,255,0.036) 1px, transparent 1px);
      background-size: 72px 72px;
    }
    .bg-glow-top {
      position: absolute; left: 50%; top: 190px; width: 820px; height: 820px;
      transform: translate(-50%, -50%); pointer-events: none;
      background: radial-gradient(circle, var(--accent-soft) 0%, rgba(0,0,0,0) 68%);
    }

    /* Top HUD */
    .top-hud {
      position: absolute; top: 36px; left: 42px; right: 42px; z-index: 40;
      display: flex; flex-direction: column; gap: 14px;
    }
    .stories-bars { display: grid; grid-template-columns: repeat(5, 1fr); gap: 10px; height: 6px; }
    .story-seg { background: rgba(255,255,255,0.14); border-radius: 4px; overflow: hidden; }
    .story-fill { height: 100%; width: 100%; background: var(--accent); transform-origin: left center; transform: scaleX(0); }
    .brand-bar {
      display: flex; align-items: center; justify-content: space-between;
      padding: 12px 18px; border-radius: 12px;
      background: rgba(12,15,20,0.9); border: 1px solid var(--accent-border);
    }
    .brand-left { display: flex; align-items: center; gap: 12px; font: 800 22px ui-monospace, Consolas, monospace; letter-spacing: 0.6px; }
    .brand-left span { color: var(--accent-hi); }
    .brand-right {
      display: flex; align-items: center; gap: 10px;
      font: 700 18px ui-monospace, Consolas, monospace; color: #d1d5db;
    }
    .live-dot { width: 10px; height: 10px; border-radius: 50%; background: var(--accent-hi); }

    .scan-wipe {
      position: absolute; left: 0; right: 0; top: 0; height: 8px; z-index: 45;
      background: linear-gradient(90deg, transparent, var(--accent-hi), #ffffff, var(--accent-hi), transparent);
      opacity: 0; pointer-events: none; transform: translateY(0);
    }

    /* Primary Safe Content Box (x: 42..1016, y: 158..1360) */
    .scene {
      position: absolute; left: 42px; right: 62px; top: 158px; bottom: 560px;
      opacity: 0; pointer-events: none;
      display: flex; flex-direction: column;
    }

    .kicker {
      display: inline-flex; align-items: center; gap: 10px; align-self: flex-start;
      padding: 7px 16px; border-radius: 999px;
      background: var(--accent-soft); border: 1px solid var(--accent-border);
      font: 700 19px ui-monospace, Consolas, monospace; color: var(--accent-hi); letter-spacing: 0.7px;
      text-transform: uppercase;
    }
    .h1-big {
      font-size: 72px; font-weight: 900; line-height: 1.03; letter-spacing: -2px; color: #ffffff;
    }
    .h1-big span { color: var(--accent-hi); }
    .h2-title {
      font-size: 46px; font-weight: 850; line-height: 1.08; letter-spacing: -1px; color: #f9fafb;
    }
    .h2-title span { color: var(--accent-hi); }
    .sub-lead { font-size: 27px; font-weight: 500; line-height: 1.3; color: #b7c0ce; }

    /* SCENE 0: HOOK (CRIMSON QUOTA DRAIN) */
    .s0-wrap { flex: 1; display: flex; flex-direction: column; align-items: center; justify-content: center; text-align: center; gap: 24px; }
    .quota-ring-box {
      position: relative; width: 250px; height: 250px; display: flex; align-items: center; justify-content: center;
    }
    .quota-ring-num {
      position: absolute; display: flex; flex-direction: column; align-items: center; gap: 4px;
    }
    .quota-ring-num strong { font: 900 62px ui-monospace, Consolas, monospace; color: #ff6b6b; font-variant-numeric: tabular-nums; }
    .quota-ring-num span { font: 700 17px ui-monospace, Consolas, monospace; color: #fca5a5; letter-spacing: 0.8px; }
    .burn-card {
      width: 100%; padding: 22px 26px; border-radius: 18px;
      background: rgba(24,11,14,0.95); border: 2px solid rgba(239,68,68,0.65);
      display: flex; align-items: center; justify-content: space-between; gap: 16px;
      box-shadow: 0 20px 50px rgba(239,68,68,0.22);
    }
    .burn-card strong { font: 900 44px ui-monospace, Consolas, monospace; color: #ff6b6b; font-variant-numeric: tabular-nums; }
    .burn-card span { font-size: 22px; font-weight: 700; color: #fecaca; text-align: right; }

    /* SCENE 1: PAIN (BLOAT + BROKEN NEIGHBOR FILES) */
    .s1-wrap { flex: 1; display: flex; flex-direction: column; gap: 18px; justify-content: center; }
    .bloat-card {
      background: rgba(18,12,15,0.95); border: 1.5px solid rgba(239,68,68,0.5); border-radius: 18px;
      padding: 20px 24px; display: flex; flex-direction: column; gap: 14px;
    }
    .bloat-head { display: flex; justify-content: space-between; align-items: center; font: 700 19px ui-monospace, Consolas, monospace; }
    .bloat-head b { color: #fca5a5; }
    .bloat-head span { color: #ff6b6b; }
    .bloat-bar { height: 14px; border-radius: 8px; background: #140b0e; border: 1px solid #3d1820; overflow: hidden; }
    .bloat-fill { height: 100%; width: 100%; background: linear-gradient(90deg, #dc2626, #f87171); transform-origin: left center; transform: scaleX(0); }
    .bloat-code {
      font: 600 17px ui-monospace, Consolas, monospace; color: #9ca3af; line-height: 1.45;
      background: #0c090b; border-radius: 10px; padding: 12px 16px; border: 1px solid #2b181d;
    }
    .broken-grid { display: grid; grid-template-columns: repeat(2, 1fr); gap: 14px; }
    .broken-card {
      background: rgba(24,11,14,0.96); border: 1.5px solid rgba(239,68,68,0.58); border-radius: 16px;
      padding: 18px 20px; display: flex; flex-direction: column; gap: 6px;
    }
    .broken-card strong { font: 800 21px ui-monospace, Consolas, monospace; color: #ff6b6b; }
    .broken-card span { font-size: 20px; font-weight: 600; color: #e5e7eb; }

    /* SCENE 2: SOLUTION 1 (GLASS_TEAL LIVE COCKPIT) */
    .s2-wrap { flex: 1; display: flex; flex-direction: column; gap: 16px; min-height: 0; }
    .device-frame {
      flex: 1; min-height: 0; background: #0a1014; border: 1.5px solid rgba(45,212,191,0.42); border-radius: 18px;
      overflow: hidden; display: flex; flex-direction: column; position: relative;
      box-shadow: 0 24px 60px rgba(0,0,0,0.62);
    }
    .device-bar {
      height: 48px; padding: 0 20px; background: #0f171c; border-bottom: 1px solid rgba(45,212,191,0.18);
      display: flex; align-items: center; justify-content: space-between; flex: none;
    }
    .dots-3 { display: flex; gap: 8px; }
    .dots-3 i { width: 11px; height: 11px; border-radius: 50%; display: block; background: #293840; }
    .dots-3 i:first-child { background: #14b8a6; }
    .device-bar b { font: 700 18px ui-monospace, Consolas, monospace; color: #e5e7eb; }
    .device-bar span { font: 700 17px ui-monospace, Consolas, monospace; color: #2dd4bf; }
    .device-body {
      flex: 1; min-height: 0; background: #070b0e; padding: 8px;
      display: flex; align-items: center; justify-content: center; overflow: hidden;
    }
    .device-body img { width: 100%; height: 100%; object-fit: contain; border-radius: 10px; display: block; transform-origin: 48% 36%; }
    .proof-strip {
      display: grid; grid-template-columns: repeat(3, 1fr); gap: 12px;
    }
    .proof-chip {
      background: rgba(11,22,25,0.95); border: 1.5px solid rgba(45,212,191,0.45); border-radius: 14px;
      padding: 14px 14px; text-align: center; display: flex; flex-direction: column; gap: 4px;
    }
    .proof-chip strong { font: 900 32px ui-monospace, Consolas, monospace; color: var(--c, #2dd4bf); }
    .proof-chip span { font-size: 17px; font-weight: 650; color: #cbd5e1; }

    /* SCENE 3: SOLUTION 2 (LIVE WEBGL2 MAP + <1 MS RAM) */
    .s3-wrap { flex: 1; display: flex; flex-direction: column; gap: 14px; min-height: 0; }
    .lens-pills { display: grid; grid-template-columns: repeat(4, 1fr); gap: 10px; }
    .lens-pill {
      padding: 11px 8px; border-radius: 10px; text-align: center;
      background: #0f161a; border: 1px solid #26353d;
      font: 700 16px system-ui, sans-serif; color: #94a3b8;
    }
    .lens-pill.active { background: #0c2b2c; border-color: #2dd4bf; color: #ffffff; }
    .map-hud-foot {
      position: absolute; left: 18px; right: 18px; bottom: 16px; z-index: 5;
      padding: 11px 16px; border-radius: 12px;
      background: rgba(8,14,17,0.92); border: 1px solid rgba(45,212,191,0.52);
      display: flex; justify-content: space-between; align-items: center;
    }
    .map-hud-foot strong { font: 700 18px ui-monospace, Consolas, monospace; color: #ffffff; }
    .map-hud-foot span { font: 700 17px ui-monospace, Consolas, monospace; color: #2dd4bf; }

    /* SCENE 4: PAYOFF + SEAMLESS LOOP */
    .s4-wrap { flex: 1; display: flex; flex-direction: column; align-items: center; justify-content: center; text-align: center; gap: 22px; }
    .os-pills { display: flex; gap: 12px; flex-wrap: wrap; justify-content: center; }
    .os-pill {
      padding: 11px 20px; border-radius: 10px; background: #0f1a1e; border: 1px solid rgba(45,212,191,0.35);
      font: 700 21px ui-monospace, Consolas, monospace; color: #e2e8f0;
    }
    .cmd-box {
      width: 100%; padding: 22px 26px; border-radius: 16px;
      background: #0b1417; border: 2px solid #14b8a6;
      font: 700 30px ui-monospace, Consolas, monospace; color: #ffffff;
    }
    .cmd-box span { color: #2dd4bf; }
    .cta-pill {
      margin-top: 6px; padding: 18px 36px; border-radius: 999px;
      background: linear-gradient(135deg, #0d9488, #14b8a6); color: #ffffff;
      font-size: 30px; font-weight: 850; letter-spacing: -0.3px;
      box-shadow: 0 12px 36px rgba(20,184,166,0.42);
    }

    /* KARAOKE SUBTITLES IN YOUTUBE SHORTS SAFE ZONE (x: 54..940, y: 1380..1565) */
    .subtitles-dock {
      position: absolute; left: 54px; right: 140px; top: 1380px; height: 185px; z-index: 50;
      display: flex; align-items: center; justify-content: center; pointer-events: none;
    }
    .sub-pill {
      display: inline-flex; flex-wrap: wrap; justify-content: center; align-items: center;
      gap: 8px 12px; padding: 16px 24px; border-radius: 22px;
      background: rgba(7, 10, 14, 0.93); border: 1.5px solid rgba(255,255,255,0.18);
      box-shadow: 0 18px 44px rgba(0,0,0,0.72);
      text-align: center;
    }
    .sub-word {
      font-size: 46px; font-weight: 850; line-height: 1.18; letter-spacing: -0.5px;
      color: #b8c1cf; padding: 3px 10px; border-radius: 10px;
      transform-origin: center center;
    }
    .sub-word.spoken { color: #f8fafc; }
    .sub-word.active { color: #ffffff; background: #ef4444; transform: scale(1.07); }
    .sub-word.active.teal { background: #0f766e; }
    .sub-word.active.amber { background: #d97706; }

    .safe-foot {
      position: absolute; left: 42px; right: 140px; bottom: 268px; z-index: 30;
      display: flex; justify-content: space-between; align-items: center;
      font: 600 17px ui-monospace, Consolas, monospace; color: rgba(209,213,219,0.52);
    }

    /* Interactive Controls Dock (browser preview only, hidden during capture) */
    .controls-dock {
      position: fixed; bottom: 14px; left: 50%; transform: translateX(-50%); z-index: 100;
      background: rgba(15, 16, 20, 0.94); border: 1px solid #2e323c; border-radius: 10px;
      padding: 10px 14px; display: flex; align-items: center; gap: 10px;
    }
    .ctl-btn {
      background: #181a20; border: 1px solid #303440; color: #f3f4f6; border-radius: 6px;
      padding: 6px 12px; font: 600 12px ui-monospace, Consolas, monospace; cursor: pointer;
    }
    .ctl-btn.primary { background: #14b8a6; border-color: #14b8a6; }
    .ctl-scrub { width: 200px; accent-color: #14b8a6; }
    .ctl-time { font: 700 12px ui-monospace, Consolas, monospace; color: #9ca3af; min-width: 90px; text-align: center; }
  </style>
</head>
<body>
  <div class="viewport-wrap">
    <div id="root" class="stage-shell" data-composition-id="the-tunnel-shorts-ru" data-start="0" data-duration="${DURATION_SEC}" data-width="${WIDTH}" data-height="${HEIGHT}">
      <div class="bg-grid"></div>
      <div class="bg-glow-top"></div>
      <div class="scan-wipe" id="scanWipe"></div>

      <!-- Top Stories Progress & Brand Bar -->
      <div class="top-hud">
        <div class="stories-bars">
          <div class="story-seg"><div class="story-fill" id="storyFill0"></div></div>
          <div class="story-seg"><div class="story-fill" id="storyFill1"></div></div>
          <div class="story-seg"><div class="story-fill" id="storyFill2"></div></div>
          <div class="story-seg"><div class="story-fill" id="storyFill3"></div></div>
          <div class="story-seg"><div class="story-fill" id="storyFill4"></div></div>
        </div>
        <div class="brand-bar">
          <div class="brand-left">
            <svg width="28" height="28" viewBox="0 0 128 128" aria-hidden="true">
              <rect x="10" y="10" width="108" height="108" rx="20" fill="#0d0e12" stroke="#2a2d35" stroke-width="5"/>
              <line x1="22" y1="64" x2="43" y2="64" stroke="#9ca3af" stroke-width="7" stroke-linecap="round"/>
              <line x1="85" y1="64" x2="106" y2="64" stroke="#9ca3af" stroke-width="7" stroke-linecap="round"/>
              <path id="brandDiamondOuter" d="M64 36 L90 64 L64 92 L38 64 Z" fill="#181215" stroke="#ef4444" stroke-width="7" stroke-linejoin="round"/>
              <path id="brandDiamondInner" d="M64 51 L75 64 L64 77 L53 64 Z" fill="#ef4444"/>
            </svg>
            <div>THE TUNNEL <span>v${version}</span></div>
          </div>
          <div class="brand-right">
            <span class="live-dot"></span>
            <span id="hudChapterName">01 · УТЕЧКА КВОТЫ</span>
          </div>
        </div>
      </div>

      <!-- SCENE 0: HOOK -->
      <section class="scene" id="scene0" data-start="${chapters[0].start.toFixed(2)}" data-duration="${(chapters[0].end - chapters[0].start).toFixed(2)}">
        <div class="s0-wrap">
          <div class="kicker">⚠ Недельная квота ИИ</div>
          <div class="quota-ring-box" id="s0RingBox">
            <svg width="250" height="250" viewBox="0 0 250 250">
              <circle cx="125" cy="125" r="106" fill="none" stroke="rgba(239,68,68,0.18)" stroke-width="16"/>
              <circle id="quotaArc" cx="125" cy="125" r="106" fill="none" stroke="#ef4444" stroke-width="16" stroke-linecap="round"
                stroke-dasharray="666" stroke-dashoffset="0" transform="rotate(-90 125 125)"/>
            </svg>
            <div class="quota-ring-num">
              <strong id="quotaPct">100%</strong>
              <span>ЛИМИТ</span>
            </div>
          </div>
          <h1 class="h1-big" id="s0Title">СЛИВАЕШЬ КВОТУ<span><br/>ЗА 2 ЧАСА?</span></h1>
          <div class="burn-card" id="s0BurnCard">
            <strong>−48 000</strong>
            <span>токенов сгорело<br/>на мелком фиксе</span>
          </div>
        </div>
      </section>

      <!-- SCENE 1: PAIN -->
      <section class="scene" id="scene1" data-start="${chapters[1].start.toFixed(2)}" data-duration="${(chapters[1].end - chapters[1].start).toFixed(2)}">
        <div class="s1-wrap">
          <div class="kicker">Почему падает код и лимит</div>
          <h2 class="h2-title">Тяжёлая модель <span>грузит всё подряд</span></h2>
          <div class="bloat-card" id="s1BloatCard">
            <div class="bloat-head">
              <b>read_file("core/engine.mjs")</b>
              <span id="bloatTokensLabel">1 840 строк целиком</span>
            </div>
            <div class="bloat-bar"><div class="bloat-fill" id="bloatFill"></div></div>
            <div class="bloat-code">Контекст забит на 96% → авто-сброс кэша → модель правит наугад</div>
          </div>
          <div class="broken-grid" id="s1BrokenGrid">
            <div class="broken-card" id="brk0"><strong>✗ safe-json.mjs</strong><span>Сломан контракт экспорта</span></div>
            <div class="broken-card" id="brk1"><strong>✗ hook-runner.mjs</strong><span>Упал импорт в рантайме</span></div>
            <div class="broken-card" id="brk2"><strong>✗ server.mjs</strong><span>Не найден вызов метода</span></div>
            <div class="broken-card" id="brk3"><strong>✗ 4 соседа</strong><span>Поломаны вслепую</span></div>
          </div>
        </div>
      </section>

      <!-- SCENE 2: SOLUTION 1 (GLASS_TEAL COCKPIT) -->
      <section class="scene" id="scene2" data-start="${chapters[2].start.toFixed(2)}" data-duration="${(chapters[2].end - chapters[2].start).toFixed(2)}">
        <div class="s2-wrap">
          <div class="kicker">Решение · 3D-триаж моделей</div>
          <h2 class="h2-title">Точная модель <span>и −35% токенов</span></h2>
          <div class="device-frame" id="cockpitDevice">
            <div class="device-bar">
              <div class="dots-3"><i></i><i></i><i></i></div>
              <b>The Tunnel · Живая панель RU</b>
              <span id="cockpitPhaseBadge">УМНЫЙ ВВОД @FILE</span>
            </div>
            <div class="device-body">
              <img id="cockpitLiveImg" src="../media/panel-cockpit.png" alt="Живая панель управления The Tunnel" />
            </div>
          </div>
          <div class="proof-strip" id="s2ProofStrip">
            <div class="proof-chip" style="--c:#2dd4bf;"><strong>−35%</strong><span>Меньше токенов</span></div>
            <div class="proof-chip" style="--c:#f59e0b;"><strong>3D</strong><span>Триаж глубины</span></div>
            <div class="proof-chip" style="--c:#34d399;"><strong>0</strong><span>Облачных трат GPU</span></div>
          </div>
        </div>
      </section>

      <!-- SCENE 3: SOLUTION 2 (LIVE WEBGL2 MAP + <1 MS RAM) -->
      <section class="scene" id="scene3" data-start="${chapters[3].start.toFixed(2)}" data-duration="${(chapters[3].end - chapters[3].start).toFixed(2)}">
        <div class="s3-wrap">
          <div class="kicker">RAM-срезы &lt;1 мс · Карта связей</div>
          <h2 class="h2-title">Волна влияния <span>до первой правки</span></h2>
          <div class="lens-pills">
            <div class="lens-pill active" id="mapLens0">Архитектура</div>
            <div class="lens-pill" id="mapLens1">Волна Blast</div>
            <div class="lens-pill" id="mapLens2">Горячие</div>
            <div class="lens-pill" id="mapLens3">AST-граф</div>
          </div>
          <div class="device-frame" id="mapDevice">
            <div class="device-bar">
              <div class="dots-3"><i></i><i></i><i></i></div>
              <b>Карта проекта в ОЗУ</b>
              <span>${mapFiles.fileNodes} файлов · ${mapFiles.fileEdges} связей</span>
            </div>
            <div class="device-body" style="padding:4px;">
              <img id="mapLiveImg" src="../media/project-map-arch.png" alt="Интерактивная карта проекта The Tunnel" />
            </div>
            <div class="map-hud-foot">
              <strong id="mapFootMode">Папки → Файлы · Плавный зум</strong>
              <span>WebGL2 · ОЗУ</span>
            </div>
          </div>
          <div class="proof-strip" id="s3ProofStrip">
            <div class="proof-chip" style="--c:#2dd4bf;"><strong>&lt;1 мс</strong><span>Срез из ОЗУ</span></div>
            <div class="proof-chip" style="--c:#f59e0b;"><strong>59</strong><span>Защит канона</span></div>
            <div class="proof-chip" style="--c:#34d399;"><strong>qwen3.5</strong><span>Локальный GPU</span></div>
          </div>
        </div>
      </section>

      <!-- SCENE 4: PAYOFF + SEAMLESS LOOP -->
      <section class="scene" id="scene4" data-start="${chapters[4].start.toFixed(2)}" data-duration="${(chapters[4].end - chapters[4].start).toFixed(2)}">
        <div class="s4-wrap">
          <svg width="148" height="148" viewBox="0 0 128 128" id="s4Logo">
            <rect x="8" y="8" width="112" height="112" rx="24" fill="#0b1417" stroke="#2dd4bf" stroke-width="3.5"/>
            <line x1="20" y1="64" x2="42" y2="64" stroke="#9ca3af" stroke-width="6" stroke-linecap="round"/>
            <line x1="86" y1="64" x2="108" y2="64" stroke="#9ca3af" stroke-width="6" stroke-linecap="round"/>
            <path d="M64 34 L92 64 L64 94 L36 64 Z" fill="#0d2626" stroke="#14b8a6" stroke-width="6" stroke-linejoin="round"/>
            <path d="M64 50 L76 64 L64 78 L52 64 Z" fill="#2dd4bf"/>
          </svg>
          <div class="kicker">Бесплатно · Открытый код</div>
          <h2 class="h1-big" style="font-size:66px;">The Tunnel <span>v${version}</span></h2>
          <p class="sub-lead">Ставится в 1 клик в Google Antigravity</p>
          <div class="os-pills">
            <div class="os-pill">Windows</div>
            <div class="os-pill">macOS</div>
            <div class="os-pill">Linux</div>
          </div>
          <div class="cmd-box"><span>$</span> node install.js</div>
          <div class="cta-pill" id="ctaPill">Ссылка в описании ↓</div>
        </div>
      </section>

      <!-- Karaoke Subtitles Dock (Safe Vertical Zone) -->
      <div class="subtitles-dock">
        <div class="sub-pill" id="subPill"></div>
      </div>

      <div class="safe-foot">
        <span>github.com/vaszuevvas-coder/antigravity-model-router</span>
        <span id="hudClock">00.0 / 20.0s</span>
      </div>
    </div>
  </div>

  <div class="controls-dock" id="controlsDock">
    <button type="button" class="ctl-btn primary" id="btnPlayPause">▶ Play</button>
    <input type="range" class="ctl-scrub" id="timeScrub" min="0" max="${DURATION_SEC}" step="0.04" value="0" />
    <span class="ctl-time" id="ctlTime">00.0 / 20.0s</span>
  </div>

  <script>
    (function () {
      const DURATION = ${DURATION_SEC};
      const CHAPTERS = ${JSON.stringify(chapters)};
      const SUBTITLES = ${JSON.stringify(subtitles)};
      const CLIPS = ${JSON.stringify({
        cockpitCount: clips.cockpit.frameCount,
        cockpitMilestones: clips.cockpit.milestones,
        mapCount: clips.map.frameCount,
        mapMilestones: clips.map.milestones,
      })};

      const isCapture = new URLSearchParams(location.search).get('capture') === '1';
      if (isCapture) document.body.classList.add('capture-mode');

      const clamp = (v, lo, hi) => Math.max(lo, Math.min(hi, v));
      const easeOut = (x) => 1 - Math.pow(1 - clamp(x, 0, 1), 3);
      const norm = (t, a, b) => easeOut((t - a) / Math.max(0.001, b - a));
      const pad4 = (n) => String(Math.max(1, n)).padStart(4, '0');

      const CHAPTER_TITLES = [
        '01 · УТЕЧКА КВОТЫ',
        '02 · СЛЕПЫЕ ПОЛОМКИ',
        '03 · ЖИВАЯ ПАНЕЛЬ −35%',
        '04 · КАРТА ВЛИЯНИЯ WebGL2',
        '05 · УСТАНОВКА В 1 КЛИК',
      ];
      const COCKPIT_LABELS = [
        'УМНЫЙ ВВОД @FILE',
        '3D-РОУТИНГ И AUTO-SPEC',
        'ОЗУ · ЦП · qwen3.5:9b',
        '59 ЗАЩИТ И SENTINEL',
      ];
      const MAP_LABELS = [
        'Архитектура проекта · Умный зум',
        'Волна Blast & Diff (1–3 хопа)',
        'Горячие точки Git · Фокус связей',
        'AST-граф вызовов · WebGL2',
      ];

      let currentTime = 0;

      function fitStage() {
        if (isCapture) return;
        const shell = document.getElementById('root');
        const sx = (window.innerWidth - 20) / ${WIDTH};
        const sy = (window.innerHeight - 86) / ${HEIGHT};
        const sc = Math.min(sx, sy, 1);
        shell.style.transform = 'scale(' + sc.toFixed(4) + ')';
      }
      window.addEventListener('resize', fitStage);
      fitStage();

      function renderSubtitleAtMs(tMs) {
        const pill = document.getElementById('subPill');
        if (!pill) return;
        let activeGrp = null;
        for (let i = 0; i < SUBTITLES.length; i++) {
          const g = SUBTITLES[i];
          if (tMs >= g.startMs && tMs <= g.endMs) { activeGrp = g; break; }
        }
        if (!activeGrp) {
          pill.style.opacity = '0';
          return;
        }
        pill.style.opacity = '1';
        const accentCls = activeGrp.accent ? (' ' + activeGrp.accent) : '';
        let html = '';
        for (const w of activeGrp.words) {
          const isAct = tMs >= w.startMs && tMs <= w.endMs;
          const isSpoken = tMs > w.endMs;
          const cls = isAct ? ('sub-word active' + accentCls) : (isSpoken ? 'sub-word spoken' : 'sub-word');
          html += '<span class="' + cls + '">' + w.text + '</span>';
        }
        if (pill.getAttribute('data-last-html') !== html) {
          pill.setAttribute('data-last-html', html);
          pill.innerHTML = html;
        }
      }

      function applyTime(tSec) {
        const t = clamp(Number(tSec) || 0, 0, DURATION);
        currentTime = t;
        const tMs = Math.round(t * 1000);

        const rootEl = document.getElementById('root');
        const tealActive = t >= CHAPTERS[2].start - 0.05 && t < DURATION - 0.35;
        if (rootEl) rootEl.classList.toggle('is-teal', tealActive);
        const bOuter = document.getElementById('brandDiamondOuter');
        const bInner = document.getElementById('brandDiamondInner');
        if (bOuter && bInner) {
          bOuter.setAttribute('stroke', tealActive ? '#14b8a6' : '#ef4444');
          bOuter.setAttribute('fill', tealActive ? '#0d2626' : '#181215');
          bInner.setAttribute('fill', tealActive ? '#2dd4bf' : '#ef4444');
        }

        const clk = document.getElementById('hudClock');
        if (clk) clk.textContent = t.toFixed(1).padStart(4, '0') + ' / 20.0s';
        const ctlT = document.getElementById('ctlTime');
        if (ctlT) ctlT.textContent = t.toFixed(1).padStart(4, '0') + ' / 20.0s';
        const scrub = document.getElementById('timeScrub');
        if (scrub && document.activeElement !== scrub) scrub.value = t.toFixed(2);

        let activeIdx = 0;
        let scanOp = 0;
        let scanY = 0;
        for (let i = 0; i < CHAPTERS.length; i++) {
          const ch = CHAPTERS[i];
          const fill = document.getElementById('storyFill' + i);
          const p = clamp((t - ch.start) / Math.max(0.01, ch.end - ch.start), 0, 1);
          if (fill) fill.style.transform = 'scaleX(' + p.toFixed(4) + ')';

          const el = document.getElementById('scene' + i);
          if (!el) continue;
          const fadeIn = i === 0 ? 1 : clamp((t - ch.start) / 0.16, 0, 1);
          const fadeOut = i === CHAPTERS.length - 1 ? 1 : clamp((ch.end - t) / 0.14, 0, 1);
          const inRange = t >= ch.start && (t < ch.end || (i === CHAPTERS.length - 1 && t <= DURATION));
          const op = inRange ? Math.min(fadeIn, fadeOut) : 0;
          el.style.opacity = op.toFixed(4);
          const yShift = inRange ? ((1 - fadeIn) * 22 - (1 - fadeOut) * 14) : 0;
          const loopZoom = (i === CHAPTERS.length - 1 && t > DURATION - 0.45)
            ? 1 + 0.06 * norm(t, DURATION - 0.45, DURATION)
            : 1;
          const sc = (inRange ? (0.97 + 0.03 * fadeIn) : 0.97) * loopZoom;
          el.style.transform = 'translateY(' + yShift.toFixed(1) + 'px) scale(' + sc.toFixed(4) + ')';

          if (inRange) activeIdx = i;
          if (i > 0 && t >= ch.start - 0.05 && t <= ch.start + 0.22) {
            const wProg = (t - (ch.start - 0.05)) / 0.27;
            scanOp = Math.sin(clamp(wProg, 0, 1) * Math.PI) * 0.92;
            scanY = wProg * 1550;
          }
        }

        const wipe = document.getElementById('scanWipe');
        if (wipe) {
          wipe.style.opacity = scanOp.toFixed(3);
          wipe.style.transform = 'translateY(' + scanY.toFixed(1) + 'px)';
        }
        const chName = document.getElementById('hudChapterName');
        if (chName) chName.textContent = CHAPTER_TITLES[activeIdx] || CHAPTER_TITLES[0];

        // Scene 0: Hook (Quota Drain 100% -> 0% + Mid-Beat Zoom Cut)
        if (t < CHAPTERS[0].end + 0.15) {
          const s0Dur = Math.max(0.5, CHAPTERS[0].end);
          const drain = norm(t, 0.12, s0Dur * 0.72);
          const pct = Math.max(0, Math.round(100 * (1 - drain)));
          const arcEl = document.getElementById('quotaArc');
          const pctEl = document.getElementById('quotaPct');
          if (arcEl) arcEl.setAttribute('stroke-dashoffset', (666 * drain).toFixed(1));
          if (pctEl) pctEl.textContent = pct + '%';
          const impactZoom = 1.06 - 0.06 * norm(t, 0.0, 0.35);
          document.getElementById('s0RingBox').style.transform = 'scale(' + impactZoom.toFixed(4) + ')';
          const burnP = norm(t, s0Dur * 0.46, s0Dur * 0.68);
          const burnEl = document.getElementById('s0BurnCard');
          burnEl.style.opacity = burnP.toFixed(3);
          burnEl.style.transform = 'translateY(' + ((1 - burnP) * 28).toFixed(1) + 'px) scale(' + (0.94 + 0.06 * burnP).toFixed(4) + ')';
        }

        // Scene 1: Pain (Bloated file -> 4 broken modules)
        if (t >= CHAPTERS[1].start - 0.1 && t < CHAPTERS[1].end + 0.15) {
          const s = CHAPTERS[1].start;
          const dur = CHAPTERS[1].end - s;
          const fillP = norm(t, s + 0.08, s + dur * 0.42);
          document.getElementById('bloatFill').style.transform = 'scaleX(' + (0.96 * fillP).toFixed(4) + ')';
          for (let i = 0; i < 4; i++) {
            const p = norm(t, s + dur * 0.44 + i * 0.13, s + dur * 0.62 + i * 0.13);
            const card = document.getElementById('brk' + i);
            if (card) {
              card.style.opacity = p.toFixed(3);
              card.style.transform = 'translateY(' + ((1 - p) * 24).toFixed(1) + 'px)';
            }
          }
        }

        // Scene 2: Live glass_teal Cockpit + Floating Proof Strip
        if (t >= CHAPTERS[2].start - 0.1 && t < CHAPTERS[2].end + 0.15) {
          const s = CHAPTERS[2].start;
          const dur = CHAPTERS[2].end - s;
          const u = clamp((t - s) / Math.max(0.1, dur), 0, 0.9999);
          const cFrame = Math.min(CLIPS.cockpitCount, 1 + Math.floor(u * CLIPS.cockpitCount));
          const cImg = document.getElementById('cockpitLiveImg');
          if (cImg) {
            const targetSrc = isCapture
              ? ('/shorts-ru-frames/cockpit/frame-' + pad4(cFrame) + '.png')
              : '../media/demo-cockpit.gif';
            if (cImg.getAttribute('data-cur-src') !== targetSrc) {
              cImg.setAttribute('data-cur-src', targetSrc);
              cImg.src = targetSrc;
            }
            const camZoom = 1 + 0.11 * norm(t, s + 0.3, s + dur);
            cImg.style.transform = 'scale(' + camZoom.toFixed(4) + ')';
          }
          const cm = CLIPS.cockpitMilestones || {};
          let step = 0;
          if (cFrame >= (cm.guardStartFrame || 62)) step = 3;
          else if (cFrame >= (cm.hardwareStartFrame || 45)) step = 2;
          else if (cFrame >= (cm.behaviorStartFrame || 28)) step = 1;
          const badge = document.getElementById('cockpitPhaseBadge');
          if (badge) badge.textContent = COCKPIT_LABELS[step];

          const stripP = norm(t, s + dur * 0.45, s + dur * 0.65);
          const stripEl = document.getElementById('s2ProofStrip');
          stripEl.style.opacity = stripP.toFixed(3);
          stripEl.style.transform = 'translateY(' + ((1 - stripP) * 20).toFixed(1) + 'px)';
        }

        // Scene 3: Live WebGL2 Map + <1ms RAM Proof Strip
        if (t >= CHAPTERS[3].start - 0.1 && t < CHAPTERS[3].end + 0.15) {
          const s = CHAPTERS[3].start;
          const dur = CHAPTERS[3].end - s;
          const u = clamp((t - s) / Math.max(0.1, dur), 0, 0.9999);
          const mFrame = Math.min(CLIPS.mapCount, 1 + Math.floor(u * CLIPS.mapCount));
          const mImg = document.getElementById('mapLiveImg');
          if (mImg) {
            const targetSrc = isCapture
              ? ('/shorts-ru-frames/map/frame-' + pad4(mFrame) + '.png')
              : '../media/demo-project-map.gif';
            if (mImg.getAttribute('data-cur-src') !== targetSrc) {
              mImg.setAttribute('data-cur-src', targetSrc);
              mImg.src = targetSrc;
            }
            const camZoom = 1 + 0.08 * norm(t, s + 0.2, s + dur);
            mImg.style.transform = 'scale(' + camZoom.toFixed(4) + ')';
          }
          const mm = CLIPS.mapMilestones || {};
          let lensIdx = 0;
          if (mFrame >= (mm.symbolsStartFrame || 102)) lensIdx = 3;
          else if (mFrame >= (mm.hotspotsStartFrame || 79)) lensIdx = 2;
          else if (mFrame >= (mm.blastStartFrame || 45)) lensIdx = 1;
          for (let i = 0; i < 4; i++) {
            const pill = document.getElementById('mapLens' + i);
            if (pill) pill.classList.toggle('active', i === lensIdx);
          }
          const foot = document.getElementById('mapFootMode');
          if (foot) foot.textContent = MAP_LABELS[lensIdx];

          const stripP = norm(t, s + dur * 0.40, s + dur * 0.62);
          const stripEl = document.getElementById('s3ProofStrip');
          stripEl.style.opacity = stripP.toFixed(3);
          stripEl.style.transform = 'translateY(' + ((1 - stripP) * 20).toFixed(1) + 'px)';
        }

        // Scene 4: Payoff + Seamless Loop
        if (t >= CHAPTERS[4].start - 0.1) {
          const s = CHAPTERS[4].start;
          const p = norm(t, s + 0.05, s + 0.55);
          document.getElementById('s4Logo').style.transform = 'scale(' + (0.86 + 0.14 * p).toFixed(4) + ')';
          const pulse = 1 + 0.03 * Math.sin((t - s) * 8.0);
          document.getElementById('ctaPill').style.transform = 'scale(' + pulse.toFixed(4) + ')';
        }

        renderSubtitleAtMs(tMs);
      }

      async function waitVisibleImagesDecoded() {
        const imgs = [];
        const cImg = document.getElementById('cockpitLiveImg');
        const mImg = document.getElementById('mapLiveImg');
        if (currentTime >= CHAPTERS[2].start - 0.1 && currentTime < CHAPTERS[2].end + 0.15 && cImg) imgs.push(cImg);
        if (currentTime >= CHAPTERS[3].start - 0.1 && currentTime < CHAPTERS[3].end + 0.15 && mImg) imgs.push(mImg);
        for (const img of imgs) {
          if (!img.complete) {
            await new Promise((res) => {
              const onDone = () => {
                img.removeEventListener('load', onDone);
                img.removeEventListener('error', onDone);
                res();
              };
              img.addEventListener('load', onDone);
              img.addEventListener('error', onDone);
            });
          }
          if (typeof img.decode === 'function') {
            try { await img.decode(); } catch {}
          }
        }
      }

      window.__seek = applyTime;
      window.__seekAsync = async function (tSec) {
        applyTime(tSec);
        await waitVisibleImagesDecoded();
      };
      window.__timelines = window.__timelines || {};
      window.__timelines['the-tunnel-shorts-ru'] = {
        seek: applyTime,
        pause(tSec) { if (tSec !== undefined) applyTime(tSec); },
        duration: () => DURATION,
      };
      applyTime(0);

      if (!isCapture) {
        let playing = false;
        let lastTs = 0;
        let rafId = 0;
        const tick = (ts) => {
          rafId = 0;
          if (!playing) return;
          if (!lastTs) lastTs = ts;
          const dt = Math.min(0.1, (ts - lastTs) / 1000);
          lastTs = ts;
          const next = currentTime + dt;
          if (next >= DURATION) {
            applyTime(DURATION);
            playing = false;
            document.getElementById('btnPlayPause').textContent = '↻ Replay';
            return;
          }
          applyTime(next);
          rafId = window.requestAnimationFrame(tick);
        };
        document.getElementById('btnPlayPause').addEventListener('click', () => {
          if (currentTime >= DURATION - 0.1) currentTime = 0;
          playing = !playing;
          if (rafId) {
            window.cancelAnimationFrame(rafId);
            rafId = 0;
          }
          document.getElementById('btnPlayPause').textContent = playing ? '⏸ Pause' : '▶ Play';
          if (playing) { lastTs = 0; rafId = window.requestAnimationFrame(tick); }
        });
        document.getElementById('timeScrub').addEventListener('input', (ev) => {
          applyTime(Number(ev.target.value));
        });
      }
    })();
  </script>
</body>
</html>`;
}

function startStaticServer(docsDir, framesRoot) {
  const mime = { '.html': 'text/html; charset=utf-8', '.png': 'image/png', '.json': 'application/json; charset=utf-8' };
  const isContainedPath = (rootDir, candidate) => {
    const rel = path.relative(rootDir, candidate);
    return Boolean(rel && !rel.startsWith('..') && !path.isAbsolute(rel));
  };
  const pipeStaticFile = (abs, contentType, res) => {
    const stream = fs.createReadStream(abs);
    stream.on('error', () => {
      if (!res.headersSent) {
        res.writeHead(500);
        res.end('Internal Server Error');
      } else {
        try { res.destroy(); } catch {}
      }
    });
    stream.once('open', () => {
      if (!res.headersSent) {
        res.writeHead(200, { 'Content-Type': contentType });
      }
      stream.pipe(res);
    });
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
    if (clean.startsWith('/shorts-ru-frames/')) {
      const rel = clean.slice('/shorts-ru-frames/'.length);
      const abs = path.resolve(framesRoot, rel);
      if (!isContainedPath(framesRoot, abs) || !fs.existsSync(abs) || fs.statSync(abs).isDirectory()) {
        res.writeHead(404); res.end('Not found'); return;
      }
      pipeStaticFile(abs, 'image/png', res);
      return;
    }
    const rel = clean === '/' ? 'demo/shorts-ru.html' : clean.replace(/^\/+/, '');
    const abs = path.resolve(docsDir, rel);
    if (!isContainedPath(docsDir, abs) || !fs.existsSync(abs) || fs.statSync(abs).isDirectory()) {
      res.writeHead(404); res.end('Not found'); return;
    }
    pipeStaticFile(abs, mime[path.extname(abs).toLowerCase()] || 'application/octet-stream', res);
  });
  return new Promise((resolveListen, rejectListen) => {
    server.once('error', rejectListen);
    server.listen(0, '127.0.0.1', () => {
      server.off('error', rejectListen);
      resolveListen({ server, port: server.address().port });
    });
  });
}

export function sanitizeTtsTextForProvider(text, { hasGeminiKey = false } = {}) {
  const raw = String(text || '');
  if (hasGeminiKey) return raw;
  return raw.replace(/<[^>]+>/g, ' ').replace(/\s+/g, ' ').trim();
}

function normalizeShortsChapterBounds(chapters, rawEndSec, durationSec) {
  if (!Array.isArray(chapters) || chapters.length === 0) return chapters;
  const totalDur = Math.max(0.5, Number(durationSec) || DURATION_SEC);
  for (let i = 0; i < chapters.length - 1; i++) {
    chapters[i].end = chapters[i + 1].start;
  }
  const maxBound = chapters.reduce((acc, ch) => Math.max(acc, Number(ch.start) || 0, Number(ch.end) || 0), 0);
  const unclampedTotal = Math.max(0.001, Number(rawEndSec) || 0, maxBound);
  const hasOverflowOrInvalid =
    unclampedTotal > totalDur + 0.001 ||
    chapters.some((ch) => !(ch.start < ch.end) || ch.start < 0 || ch.end > totalDur);

  if (hasOverflowOrInvalid) {
    const scale = totalDur / unclampedTotal;
    const minSlice = Math.min(0.25, totalDur / Math.max(1, chapters.length * 2));
    for (let i = 0; i < chapters.length; i++) {
      chapters[i].start = i === 0 ? 0.0 : chapters[i - 1].end;
      if (i === chapters.length - 1) {
        chapters[i].end = totalDur;
      } else {
        const maxAllowedEnd = totalDur - (chapters.length - 1 - i) * minSlice;
        const scaledEnd = Math.max(chapters[i].start + minSlice, (Number(chapters[i].end) || 0) * scale);
        chapters[i].end = Number(Math.min(maxAllowedEnd, scaledEnd).toFixed(3));
      }
    }
  } else {
    chapters[0].start = 0.0;
    chapters[chapters.length - 1].end = totalDur;
  }
  return chapters;
}

export function alignShortsTimeline(rawTts, scriptSegments = SCRIPT_SEGMENTS, durationSec = DURATION_SEC) {
  const isSingleTake = Array.isArray(rawTts)
    && rawTts.length > 0
    && rawTts.every((t) => t?.singleTake === true && t?.audioPath && t.audioPath === rawTts[0].audioPath);

  if (isSingleTake) {
    const first = rawTts[0];
    const last = rawTts[rawTts.length - 1];
    const spanStartMs = Number.isFinite(first.monologueSpeechStartMs) ? first.monologueSpeechStartMs : (first.speechStartMs || 0);
    const spanEndMs = Number.isFinite(last.monologueSpeechEndMs) ? last.monologueSpeechEndMs : (last.speechEndMs || 18000);
    const totalMonoDur = Number(first.monologueDurationSec || first.durationSec || (spanEndMs / 1000));
    const monoTrimStartSec = Math.max(0, (spanStartMs - 45) / 1000);
    const monoTrimEndSec = Math.min(totalMonoDur, (spanEndMs + 140) / 1000);
    const rawSpeechSum = Math.max(0.5, monoTrimEndSec - monoTrimStartSec);

    const introLead = 0.12;
    const outroTail = 0.24;
    const maxWindow = Math.max(1.0, durationSec - introLead - outroTail);
    const tempoRatio = rawSpeechSum <= maxWindow ? 1.0 : Math.min(1.42, rawSpeechSum / maxWindow);

    const alignedSegments = scriptSegments.map((def, i) => {
      const tts = rawTts[i] || first;
      const segStartMs = Number.isFinite(tts.speechStartMs) ? tts.speechStartMs : spanStartMs;
      const segEndMs = Number.isFinite(tts.speechEndMs) ? tts.speechEndMs : Math.max(segStartMs + 500, spanEndMs);
      const startSec = Math.max(0, introLead + ((segStartMs / 1000 - monoTrimStartSec) / tempoRatio));
      const scaledDur = Math.max(0.35, ((segEndMs - segStartMs) / 1000) / tempoRatio);
      const scaledWords = (tts.words || []).map((w) => ({
        text: w.text,
        offsetMs: Math.max(0, Math.round((w.offsetMs - segStartMs) / tempoRatio)),
        durationMs: Math.round(Math.max(60, w.durationMs || 160) / tempoRatio),
      }));
      return {
        id: def.id,
        singleTake: i === 0,
        audioPath: tts.audioPath,
        engine: tts.engine,
        monologueTrimStartSec: monoTrimStartSec,
        monologueTrimEndSec: monoTrimEndSec,
        monologueInsertSec: introLead,
        trimStartSec: Math.max(0, segStartMs / 1000),
        trimEndSec: Math.min(totalMonoDur, segEndMs / 1000),
        atempo: tempoRatio,
        startSec: Number(startSec.toFixed(3)),
        durationSec: Number(scaledDur.toFixed(3)),
        endSec: Number((startSec + scaledDur).toFixed(3)),
        words: scaledWords,
        displayGroups: def.displayGroups,
      };
    });

    const rawUnclampedEnd = alignedSegments.length > 0
      ? alignedSegments[alignedSegments.length - 1].endSec + outroTail * 0.5
      : durationSec;
    const chapters = alignedSegments.map((seg, i) => ({
      id: seg.id,
      start: i === 0 ? 0.0 : Number(((alignedSegments[i - 1].endSec + seg.startSec) * 0.5).toFixed(3)),
      end: i === alignedSegments.length - 1
        ? Number(rawUnclampedEnd.toFixed(3))
        : Number(((seg.endSec + alignedSegments[i + 1].startSec) * 0.5).toFixed(3)),
    }));
    normalizeShortsChapterBounds(chapters, rawUnclampedEnd, durationSec);
    return { alignedSegments, chapters, rawSpeechSum, tempoRatio };
  }

  const safeRawTts = Array.isArray(rawTts) ? rawTts : [];
  const trimmedMeta = safeRawTts.map((tts) => {
    const words = Array.isArray(tts?.words) ? tts.words : [];
    const firstW = words[0];
    const lastW = words[words.length - 1];
    const hasPcmBounds = Number.isFinite(tts?.speechStartMs) && Number.isFinite(tts?.speechEndMs) && tts.speechEndMs > tts.speechStartMs;
    const rawStartMs = hasPcmBounds ? tts.speechStartMs : (firstW ? firstW.offsetMs : 0);
    const rawEndMs = hasPcmBounds ? tts.speechEndMs : (lastW ? lastW.offsetMs + (lastW.durationMs || 160) : Math.round((tts?.durationSec || 1) * 1000));
    const trimStartSec = Math.max(0, (rawStartMs - 35) / 1000);
    const trimEndSec = Math.min(tts?.durationSec || (rawEndMs / 1000), (rawEndMs + 110) / 1000);
    const trimmedDur = Math.max(0.45, trimEndSec - trimStartSec);
    return { trimStartSec, trimEndSec, trimmedDur };
  });

  const gapSec = 0.14;
  const totalGaps = gapSec * Math.max(0, scriptSegments.length - 1);
  const introLead = 0.08;
  const outroTail = 0.28;
  const targetSpeechWindow = Math.max(1.0, durationSec - introLead - outroTail - totalGaps);
  const rawSpeechSum = scriptSegments.reduce((acc, _, i) => {
    const meta = trimmedMeta[i] || trimmedMeta[trimmedMeta.length - 1] || { trimmedDur: 1.0 };
    return acc + meta.trimmedDur;
  }, 0);
  const tempoRatio = rawSpeechSum <= targetSpeechWindow ? 1.0 : Math.min(1.42, rawSpeechSum / targetSpeechWindow);

  const alignedSegments = [];
  let cursorSec = introLead;
  for (let i = 0; i < scriptSegments.length; i++) {
    const def = scriptSegments[i];
    const tts = safeRawTts[i] || safeRawTts[safeRawTts.length - 1] || { engine: 'fallback', audioPath: '', words: [] };
    const meta = trimmedMeta[i] || trimmedMeta[trimmedMeta.length - 1] || { trimStartSec: 0, trimEndSec: 1.0, trimmedDur: 1.0 };
    const scaledDur = meta.trimmedDur / tempoRatio;
    const trimStartMs = Math.round(meta.trimStartSec * 1000);
    const scaledWords = (tts.words || []).map((w) => ({
      text: w.text,
      offsetMs: Math.max(0, Math.round((w.offsetMs - trimStartMs) / tempoRatio)),
      durationMs: Math.round(Math.max(60, w.durationMs || 160) / tempoRatio),
    }));
    alignedSegments.push({
      id: def.id,
      engine: tts.engine,
      audioPath: tts.audioPath,
      trimStartSec: meta.trimStartSec,
      trimEndSec: meta.trimEndSec,
      atempo: tempoRatio,
      startSec: Number(cursorSec.toFixed(3)),
      durationSec: Number(scaledDur.toFixed(3)),
      endSec: Number((cursorSec + scaledDur).toFixed(3)),
      words: scaledWords,
      displayGroups: def.displayGroups,
    });
    cursorSec += scaledDur + gapSec;
  }

  // Build exact 20.00s chapter boundaries seamlessly covering 0..durationSec
  const rawUnclampedEnd = alignedSegments.length > 0
    ? alignedSegments[alignedSegments.length - 1].endSec + gapSec * 0.45
    : durationSec;
  const chapters = alignedSegments.map((seg, i) => ({
    id: seg.id,
    start: i === 0 ? 0.0 : Number((alignedSegments[i - 1].endSec + gapSec * 0.45).toFixed(3)),
    end: i === alignedSegments.length - 1
      ? Number(rawUnclampedEnd.toFixed(3))
      : Number((seg.endSec + gapSec * 0.45).toFixed(3)),
  }));
  normalizeShortsChapterBounds(chapters, rawUnclampedEnd, durationSec);

  return { alignedSegments, chapters, rawSpeechSum, tempoRatio };
}

async function main() {
  const metricsPath = path.join(FRAMES_ROOT, 'shorts-ru-metrics.json');
  if (!fs.existsSync(metricsPath)) {
    throw new Error('Отсутствует .cache/shorts-ru-frames/shorts-ru-metrics.json — сначала запустите capture-shorts-ru-media.mjs');
  }
  const clips = JSON.parse(fs.readFileSync(metricsPath, 'utf8'));
  const version = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'package.json'), 'utf8')).version || '4.11.3';

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'tunnel-shorts-ru-'));
  const hasGeminiKey = Boolean(resolveGeminiApiKey());
  const ttsDir = hasGeminiKey ? GEMINI_CACHE_DIR : path.join(tmpDir, 'tts');
  let staticSrv = null;
  let cdp = null;
  let ffCtrl = null;

  try {
    console.log(`[1/4] Синтез русской озвучки (${hasGeminiKey ? 'Gemini 3.8 Flash TTS · Single-Take 1.00x + Transcribe 3.5' : 'Edge Neural TTS v2 fallback'}) и калибровка под ${DURATION_SEC.toFixed(2)}с...`);
    const rawTts = await synthesizeSingleTakeRussianMonologue(
      SCRIPT_SEGMENTS.map((s) => ({
        id: s.id,
        ttsText: sanitizeTtsTextForProvider(s.ttsText, { hasGeminiKey }),
        style: s.style,
        rate: s.rate,
        pitch: s.pitch,
      })),
      ttsDir,
      {
        voice: 'ru-RU-DmitryNeural',
        baseVoice: 'ru-ru-concierge-1',
        monologueStyle: 'energetic friendly conversational podcast',
      }
    );

    const { alignedSegments, chapters, rawSpeechSum, tempoRatio } = alignShortsTimeline(rawTts, SCRIPT_SEGMENTS, DURATION_SEC);
    console.log('      Движки:', rawTts.map((r) => `${r.engine}${r.cached ? '(кэш)' : ''}`).join(', '), '| rawSum:', rawSpeechSum.toFixed(2) + 'с | atempo:', tempoRatio.toFixed(3), '| конец речи:', alignedSegments[4].endSec.toFixed(2) + 'с');

    // Attempt Lyria 3.5 3-act instrumental bed (falls back seamlessly to evolving 3-act stereo synth on Free Tier)
    const lyriaResult = await generateLyriaSoundtrack({
      outMp3Path: path.join(GEMINI_CACHE_DIR, 'lyria-bed.mp3'),
      prompt: 'Create a 24-second high-tech dark electronic instrumental soundtrack at 122 BPM in D minor. Instrumental only, strictly no vocals, no singing, no spoken words. [0:00-0:03] Minimalist sub-bass tension pulse and subtle cyber shimmer. [0:03-0:07] Rising dark analog synth arp and filtered percussion tension build. [0:07-0:20] Crisp punchy modern tech-house groove with tight sub bass, clean plucks, and driving hi-hats.',
      allowProceduralFallback: true,
    });
    console.log('      Саундтрек:', lyriaResult.ok ? `Lyria (${lyriaResult.model})` : `3-Act Stereo Synth (Lyria status ${lyriaResult.status})`);

    // Non-repetitive round-robin 3D stereo SFX cues locked to chapter cuts, clicks & map events
    const sfxCues = [
      { timeSec: 0.03, kind: 'sub_drop', gain: 0.72, variantIndex: 0, pan: 0, label: 'hook_sub_drop' },
      { timeSec: 0.08, kind: 'glitch_snap', gain: 0.56, variantIndex: 1, pan: -0.25, label: 'hook_glitch' },
      { timeSec: 0.55, kind: 'tension_tick', gain: 0.42, variantIndex: 0, pitchSemitones: 2, pan: -0.32, label: 'quota_tick_0' },
      { timeSec: 1.05, kind: 'tension_tick', gain: 0.44, variantIndex: 1, pitchSemitones: 0, pan: 0.30, label: 'quota_tick_1' },
      { timeSec: Number((chapters[0].end * 0.46).toFixed(3)), kind: 'hit', gain: 0.68, variantIndex: 2, pan: 0.12, label: 'burn_card_hit' },
      // Scene 1: Pain
      { timeSec: Number(Math.max(0.1, chapters[1].start - 0.08).toFixed(3)), kind: 'whoosh', gain: 0.64, variantIndex: 0, pan: -0.28, label: 'trans_pain' },
      { timeSec: Number((chapters[1].start + (chapters[1].end - chapters[1].start) * 0.44).toFixed(3)), kind: 'glitch_snap', gain: 0.62, variantIndex: 3, pan: 0.24, label: 'broken_files_snap' },
      { timeSec: Number(Math.max(0.2, chapters[2].start - 0.48).toFixed(3)), kind: 'riser', gain: 0.52, variantIndex: 1, pan: 0, label: 'pre_drop_riser' },
      // Scene 2: Teal Reveal + Live Cockpit
      { timeSec: Number((chapters[2].start - 0.06).toFixed(3)), kind: 'scan_sweep', gain: 0.74, variantIndex: 2, pan: 0.3, label: 'teal_scan_wipe' },
      { timeSec: Number((chapters[2].start + 0.02).toFixed(3)), kind: 'magnetic_snap', gain: 0.68, variantIndex: 0, pan: 0, label: 'teal_drop_snap' },
    ];

    const chCockpit = chapters[2];
    const cDur = chCockpit.end - chCockpit.start;
    (clips.cockpit.clicks || []).forEach((clk, i) => {
      const t = chCockpit.start + (clk.frame / Math.max(1, clips.cockpit.frameCount)) * cDur;
      sfxCues.push({
        timeSec: Number(t.toFixed(3)),
        kind: i % 2 === 0 ? 'click' : 'ui_toggle',
        gain: 0.58,
        variantIndex: i + 1,
        pan: i % 2 === 0 ? -0.26 : 0.26,
        label: clk.label,
      });
    });
    sfxCues.push({
      timeSec: Number((chCockpit.start + cDur * 0.46).toFixed(3)),
      kind: 'glass_ping',
      gain: 0.55,
      variantIndex: 4,
      pan: 0.22,
      label: 'cockpit_proof_ping',
    });

    // Scene 3: Live WebGL2 Map
    const chMap = chapters[3];
    const mDur = chMap.end - chMap.start;
    sfxCues.push({ timeSec: Number((chMap.start - 0.07).toFixed(3)), kind: 'whoosh', gain: 0.66, variantIndex: 3, pan: 0.28, label: 'trans_map' });
    (clips.map.clicks || []).forEach((clk, i) => {
      const t = chMap.start + (clk.frame / Math.max(1, clips.map.frameCount)) * mDur;
      sfxCues.push({
        timeSec: Number(t.toFixed(3)),
        kind: i % 2 === 0 ? 'click' : 'pop',
        gain: 0.56,
        variantIndex: i + 2,
        pan: i % 2 === 0 ? 0.28 : -0.28,
        label: clk.label,
      });
      if (clk.label === 'map_lens_blast') {
        sfxCues.push({ timeSec: Number((t + 0.07).toFixed(3)), kind: 'sub_drop', gain: 0.64, variantIndex: 4, pan: 0, label: 'blast_wave_drop' });
      }
    });
    sfxCues.push({
      timeSec: Number((chMap.start + mDur * 0.42).toFixed(3)),
      kind: 'chime',
      gain: 0.54,
      variantIndex: 2,
      pan: -0.22,
      label: 'ram_proof_chime',
    });

    // Scene 4: Payoff & Seamless Loop Swell into 0.00s
    sfxCues.push({ timeSec: Number((chapters[4].start - 0.06).toFixed(3)), kind: 'scan_sweep', gain: 0.65, variantIndex: 5, pan: -0.25, label: 'trans_outro' });
    sfxCues.push({ timeSec: Number((chapters[4].start + 0.14).toFixed(3)), kind: 'success', gain: 0.64, variantIndex: 1, pan: 0, label: 'outro_success' });
    sfxCues.push({ timeSec: 19.35, kind: 'riser', gain: 0.52, variantIndex: 4, pan: 0, durationSec: 0.62, label: 'loop_bridge_riser' });

    const varietyCheck = auditSfxCueVariety(sfxCues);
    if (!varietyCheck.ok) {
      throw new Error(`SFX variety audit failed: ${JSON.stringify(varietyCheck)}`);
    }

    const subtitles = buildSubtitleTimeline(alignedSegments);

    console.log(`[2/4] Сведение 3D-аудио (${varietyCheck.distinctKinds.length} тембров, ${varietyCheck.totalCues} событий)...`);
    const rawMixWav = path.join(tmpDir, 'master-mix-raw.wav');
    const audioMetrics = buildMasterAudioWav({ alignedSegments, chapters, sfxCues, lyriaResult, tmpDir, outWavPath: rawMixWav });
    console.log('      Аудиометрики:', JSON.stringify({
      durationSec: audioMetrics.durationSec,
      peakDb: audioMetrics.peakDb,
      approxLufs: audioMetrics.approxLufs,
      stereoWidth: audioMetrics.stereoWidth,
      clippingSamples: audioMetrics.clippingSamples,
    }));

    fs.mkdirSync(DEMO_DIR, { recursive: true });
    fs.mkdirSync(MEDIA_DIR, { recursive: true });
    const htmlPath = path.join(DEMO_DIR, 'shorts-ru.html');
    const html = buildShortsHtml({ version, chapters, subtitles, clips });
    const lintRes = lintVideoCompositionContent(html, 'docs/demo/shorts-ru.html');
    if (!lintRes.ok) {
      throw new Error(`Composition determinism lint failed: ${JSON.stringify(lintRes.findings)}`);
    }
    fs.writeFileSync(htmlPath, html, 'utf8');

    const browserExe = findBrowserExecutable();
    if (!browserExe) throw new Error('Headless Chromium/Edge binary not found');

    staticSrv = await startStaticServer(path.join(ROOT_DIR, 'docs'), FRAMES_ROOT);
    cdp = await launchCdp(browserExe, path.join(tmpDir, 'profile'));

    await cdp.send('Page.enable');
    await cdp.send('Runtime.enable');
    await cdp.send('Emulation.setDeviceMetricsOverride', { width: WIDTH, height: HEIGHT, deviceScaleFactor: 1, mobile: false });

    const loaded = cdp.waitForEvent('Page.loadEventFired', 15000);
    loaded.catch(() => {});
    await cdp.send('Page.navigate', { url: `http://127.0.0.1:${staticSrv.port}/demo/shorts-ru.html?capture=1` });
    await loaded;

    await cdp.send('Runtime.evaluate', {
      expression: `Promise.all(Array.from(document.images).map(img => img.complete ? true : new Promise(r => { img.onload = r; img.onerror = r; })))`,
      awaitPromise: true,
    });

    const rawMp4Path = path.join(tmpDir, 'shorts-silent.mp4');
    const finalMp4Path = path.join(MEDIA_DIR, `the-tunnel-shorts-ru-v${version}.mp4`);
    const canonicalMp4Path = path.join(MEDIA_DIR, 'the-tunnel-shorts-20s-ru.mp4');

    console.log(`[3/4] Покадровый рендер ${TOTAL_FRAMES} вертикальных кадров (1080x1920 @ 30fps)...`);
    const ff = spawn('ffmpeg', [
      '-y', '-f', 'image2pipe', '-vcodec', 'png', '-framerate', String(FPS), '-i', '-',
      '-c:v', 'libx264', '-preset', 'medium', '-crf', '19', '-pix_fmt', 'yuv420p', '-movflags', '+faststart',
      rawMp4Path,
    ], { stdio: ['pipe', 'ignore', 'pipe'], windowsHide: true });

    ffCtrl = createFfmpegPipeController(ff);

    for (let f = 0; f < TOTAL_FRAMES; f++) {
      const tSec = Number((f / FPS).toFixed(4));
      const evalRes = await cdp.send('Runtime.evaluate', { expression: `window.__seekAsync(${tSec})`, awaitPromise: true });
      if (evalRes?.exceptionDetails) {
        throw new Error(
          evalRes.exceptionDetails.exception?.description ||
          evalRes.exceptionDetails.text ||
          `seekAsync runtime error at frame ${f}`
        );
      }
      const shot = await cdp.send('Page.captureScreenshot', { format: 'png' });
      const buf = Buffer.from(shot.data, 'base64');
      await ffCtrl.writeFrame(buf);
      if ((f + 1) % 150 === 0 || f === TOTAL_FRAMES - 1) {
        console.log(`      Отрендерено ${f + 1}/${TOTAL_FRAMES} кадров (${tSec.toFixed(1)}с)`);
      }
    }
    await ffCtrl.finish();
    ffCtrl = null;

    console.log('[4/4] Мастеринг -14 LUFS аудио и финальная сборка MP4...');
    execFileSync('ffmpeg', [
      '-y', '-i', rawMp4Path, '-i', rawMixWav,
      '-filter_complex', '[1:a]loudnorm=I=-14:TP=-1.2:LRA=8[aout]',
      '-map', '0:v:0', '-map', '[aout]',
      '-c:v', 'copy', '-c:a', 'aac', '-b:a', '192k', '-ar', '48000', '-movflags', '+faststart', '-shortest',
      finalMp4Path,
    ], { stdio: 'ignore', timeout: 120000, windowsHide: true });
    fs.copyFileSync(finalMp4Path, canonicalMp4Path);

    const sizeMb = (fs.statSync(canonicalMp4Path).size / (1024 * 1024)).toFixed(2);
    console.log(`✓ Готово: ${canonicalMp4Path} и ${finalMp4Path} (${sizeMb} MB)`);
  } finally {
    try { ffCtrl?.abort?.(); } catch {}
    try { cdp?.close?.(); } catch {}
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
    console.error('[render-shorts-ru] FAILED:', err);
    process.exit(1);
  });
}
