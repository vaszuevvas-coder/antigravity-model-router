#!/usr/bin/env node
/**
 * @file render-video.mjs
 * @description Single-command deterministic HTML/Storyboard -> MP4 renderer:
 *   Pre-Render Gate (lintVideoCompositionContent + Level A inspectVideoKeyframes)
 *   -> single-session headless Chromium CDP frame capture piped into FFmpeg image2pipe
 *   -> 3-bus audio mix (VO + sidechain-ducked music + round-robin 3D SFX) + loudnorm.
 */

import { spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { sendCdpCommand } from '../../ui-ux-design-system/scripts/audit-ui.mjs';
import { findHeadlessBrowserExecutable } from '../../ui-ux-design-system/scripts/build-showroom.mjs';
import {
  analyzeWavBufferAcousticMetrics,
  auditMasteredAudioTrack,
  auditSfxCueVariety,
  auditVoiceoverAudio,
  buildFfmpegMixArgs,
  extractTimelineAudioCues,
  resolveCueAudioAsset,
  resolveTimelineCuesRoundRobin,
} from './compose-video-sfx.mjs';
import { compileStoryboardToTargets, normalizeStoryboardIr } from './director-storyboard.mjs';
import { buildCdpChromiumArgs, inspectVideoKeyframes } from './inspect-video-keyframes.mjs';
import { lintVideoCompositionContent } from './lint-video-composition.mjs';
import { FORMATS, resolveFormatSpec } from './motion-rig-kit.mjs';

const __filename = fileURLToPath(import.meta.url);

function clamp(val, min, max) {
  return Math.min(max, Math.max(min, val));
}

function round(val, digits = 3) {
  const f = 10 ** digits;
  return Math.round(val * f) / f;
}

/**
 * Parses CLI arguments for render-video.mjs.
 * @param {string[]} argv
 */
export function parseRenderCliArgs(argv = []) {
  const args = Array.isArray(argv) ? argv : [];
  const getArg = (flag) => {
    const eq = args.find((a) => a.startsWith(`${flag}=`));
    if (eq) return eq.slice(flag.length + 1);
    const idx = args.indexOf(flag);
    return idx >= 0 && args[idx + 1] && !args[idx + 1].startsWith('-') ? args[idx + 1] : '';
  };

  const valueFlags = new Set([
    '--out', '--format', '--fps', '--quality', '--pilot-sec', '--scale',
    '--cues', '--voiceover', '--music', '--sfx-pack', '--preset', '--out-dir',
  ]);
  let inputPath = '';
  for (let i = 0; i < args.length; i++) {
    const tok = args[i];
    if (tok.startsWith('-')) {
      if (valueFlags.has(tok) && args[i + 1] && !args[i + 1].startsWith('-')) i += 1;
      continue;
    }
    if (!inputPath) inputPath = tok;
  }

  const rawFps = Number(getArg('--fps')) || 30;
  const fps = rawFps >= 45 ? 60 : 30;
  const qualityExplicit = args.some((a) => a === '--quality' || a.startsWith('--quality='));
  const rawQuality = String(getArg('--quality') || 'web').toLowerCase();
  const quality = rawQuality === 'master' ? 'master' : 'web';
  const isPilotFlag = args.includes('--pilot');
  const rawScale = Number(getArg('--scale'));
  const scale = Number.isFinite(rawScale) && rawScale > 0 ? clamp(rawScale, 0.25, 1.0) : (isPilotFlag ? 0.5 : 1.0);
  const rawPilot = Number(getArg('--pilot-sec'));
  const pilotSec = Number.isFinite(rawPilot) && rawPilot > 0 ? rawPilot : (isPilotFlag ? 12 : 0);
  const formatArg = getArg('--format');
  const format = formatArg ? resolveFormatSpec(formatArg).id : '';

  return {
    help: args.includes('--help') || args.includes('-h'),
    asJson: args.includes('--json'),
    inputPath,
    outputMp4: getArg('--out') || '',
    format,
    fps,
    quality,
    qualityExplicit,
    pilot: isPilotFlag || pilotSec > 0,
    pilotSec,
    scale,
    cuesPath: getArg('--cues') || '',
    voiceoverPath: getArg('--voiceover') || '',
    musicPath: getArg('--music') || '',
    sfxPackDir: getArg('--sfx-pack') || '',
    preset: getArg('--preset') || '',
    mute: args.includes('--mute'),
    force: args.includes('--force'),
    strict: args.includes('--strict'),
    outDir: getArg('--out-dir') || '',
  };
}

/**
 * Generates 6-8 deterministic QA checkpoints covering 0.0s, beat transitions, zoom/click peaks, and finale.
 */
export function buildKeyframeCheckpoints(durationSec = 6.0, beats = [], targetCount = 8) {
  const dur = Math.max(0.5, Number(durationSec) || 6.0);
  const count = clamp(Math.round(Number(targetCount) || 8), 6, 8);
  const pts = new Set([0]);

  let cursor = 0;
  if (Array.isArray(beats) && beats.length > 0) {
    for (const b of beats) {
      const bDur = Math.max(0.2, Number(b?.durationSec) || 2.0);
      const start = cursor;
      const mid = start + bDur * 0.5;
      const clickPt = start + bDur * 0.56;
      const peak = start + bDur * 0.65;
      cursor += bDur;
      if (start > 0.02 && start < dur) pts.add(round(Math.min(dur - 0.05, start + 0.12), 2));
      if (mid < dur) pts.add(round(mid, 2));
      if (clickPt < dur && (b?.cursor || b?.archetype === 'ui-spotlight')) pts.add(round(clickPt, 2));
      if (peak < dur) pts.add(round(peak, 2));
    }
  }

  for (let i = 1; i < count; i++) {
    const t = (i / count) * Math.max(0.2, dur - 0.08);
    pts.add(round(t, 2));
  }
  pts.add(round(Math.max(0, dur - 0.08), 2));

  const sorted = Array.from(pts).filter((n) => n >= 0 && n <= dur).sort((a, b) => a - b);
  if (sorted.length <= count) return sorted;

  const picked = [sorted[0]];
  const step = (sorted.length - 1) / (count - 1);
  for (let i = 1; i < count - 1; i++) {
    picked.push(sorted[Math.round(i * step)]);
  }
  picked.push(sorted[sorted.length - 1]);
  return Array.from(new Set(picked)).sort((a, b) => a - b);
}

/**
 * Builds deterministic FFmpeg arguments for image2pipe PNG -> MP4 encoding.
 */
export function buildRenderFfmpegArgs({
  fps = 30,
  width = 1920,
  height = 1080,
  scale = 1.0,
  quality = 'web',
  qualityExplicit = false,
  isPilot = false,
  audioPath = '',
  durationSec = 0,
  totalFrames = 0,
  outputMp4 = 'output.mp4',
} = {}) {
  const safeFps = Number(fps) >= 45 ? 60 : 30;
  const effScale = clamp(Number(scale) || 1.0, 0.25, 1.0);
  const outWidth = Math.max(64, Math.floor((Math.max(64, Number(width) || 1920) * effScale) / 2) * 2);
  const outHeight = Math.max(64, Math.floor((Math.max(64, Number(height) || 1080) * effScale) / 2) * 2);
  const isMaster = String(quality || 'web').toLowerCase() === 'master';
  const useMasterCrf = isMaster || (Boolean(isPilot) && !qualityExplicit);
  const crf = useMasterCrf ? '16' : '18';
  const preset = isMaster ? 'slow' : 'medium';

  const exactFrames = Number.isFinite(Number(totalFrames)) && Number(totalFrames) > 0
    ? Math.max(1, Math.round(Number(totalFrames)))
    : (Number.isFinite(Number(durationSec)) && Number(durationSec) > 0
      ? Math.max(1, Math.round(Number(durationSec) * safeFps))
      : 0);
  const exactDurationSec = exactFrames > 0 ? exactFrames / safeFps : 0;

  const args = [
    '-y',
    '-f', 'image2pipe',
    '-vcodec', 'png',
    '-framerate', String(safeFps),
    '-i', 'pipe:0',
  ];

  const hasAudio = Boolean(String(audioPath || '').trim());
  if (hasAudio) {
    if (exactDurationSec > 0) {
      args.push('-t', exactDurationSec.toFixed(6));
    }
    args.push('-i', path.resolve(audioPath));
  }

  args.push(
    '-vf', `scale=${outWidth}:${outHeight}:flags=lanczos`,
    '-c:v', 'libx264',
    '-pix_fmt', 'yuv420p',
    '-crf', crf,
    '-preset', preset,
    '-r', String(safeFps),
    '-movflags', '+faststart'
  );

  if (hasAudio) {
    args.push('-map', '0:v:0', '-map', '1:a:0');
    if (exactDurationSec > 0) {
      const exactDurStr = exactDurationSec.toFixed(6);
      args.push('-af', `apad=whole_dur=${exactDurStr},atrim=0:${exactDurStr}`);
    }
    args.push('-c:a', 'aac', '-b:a', '192k');
  } else {
    args.push('-an');
  }

  args.push(path.resolve(outputMp4));
  return {
    args,
    outWidth,
    outHeight,
    fps: safeFps,
    crf: Number(crf),
    preset,
    hasAudio,
    exactDurationSec,
  };
}

function sanitizeGateForReport(gate = {}) {
  const kq = gate?.keyframeQa;
  const cleanKq = kq
    ? {
        ok: kq.ok,
        skipped: kq.skipped,
        reason: kq.reason,
        totalFrames: kq.totalFrames,
        uniqueCount: kq.uniqueCount,
        dedupedCount: kq.dedupedCount,
        keyframeFiles: Array.isArray(kq.frames)
          ? kq.frames.filter((f) => f && f.path).map((f) => ({ t: f.t, path: f.path, isDuplicate: Boolean(f.isDuplicate) }))
          : [],
        findings: kq.findings || [],
      }
    : null;
  return {
    ok: Boolean(gate?.ok),
    stage: gate?.stage || 'unknown',
    forced: Boolean(gate?.forced),
    lint: gate?.lint || null,
    keyframeQa: cleanKq,
  };
}

/**
 * Executes Pre-Render Gate: static composition lint + Level A CDP keyframe QA.
 */
export async function runPreRenderGate({
  htmlPath,
  htmlContent,
  format = '16:9',
  durationSec = 6.0,
  beats = [],
  force = false,
  strictLint = false,
  mute = false,
  hasExternalAudio = false,
  sfxCues = [],
  browserExe = undefined,
  outDir = '',
} = {}) {
  const lint = lintVideoCompositionContent(htmlContent, htmlPath, {
    strict: Boolean(strictLint),
    preRenderGate: Boolean(strictLint),
    mute: Boolean(mute),
    hasExternalAudio: Boolean(hasExternalAudio),
    sfxCues,
  });
  if (!lint.ok && !force) {
    return sanitizeGateForReport({
      ok: false,
      stage: 'lint',
      forced: false,
      lint,
      keyframeQa: null,
    });
  }

  const checkpoints = buildKeyframeCheckpoints(durationSec, beats, 8);
  const keyframeQa = await inspectVideoKeyframes(htmlPath, {
    format,
    timestampsSec: checkpoints,
    maxDriftPx: 1.5,
    savePngs: Boolean(outDir),
    outDir: outDir || undefined,
    browserExe,
  });

  const qaFailed = !keyframeQa.skipped && !keyframeQa.ok;
  if (qaFailed && !force) {
    return sanitizeGateForReport({
      ok: false,
      stage: 'keyframe_qa',
      forced: false,
      lint,
      keyframeQa,
    });
  }

  return sanitizeGateForReport({
    ok: true,
    stage: 'passed',
    forced: Boolean(force && (!lint.ok || qaFailed)),
    lint,
    keyframeQa,
  });
}

function inferHtmlCompositionMeta(rawHtml = '', fallbackFormat = '16:9') {
  const fmtMatch = /data-width\s*=\s*["'](\d+)["'][^>]*data-height\s*=\s*["'](\d+)["']/i.exec(rawHtml);
  let format = fallbackFormat && FORMATS[fallbackFormat] ? fallbackFormat : '';
  if (!format && fmtMatch) {
    format = Number(fmtMatch[2]) > Number(fmtMatch[1]) ? '9:16' : '16:9';
  }
  if (!format) {
    format = /\bwidth\s*:\s*1080px\s*;[^}]*\bheight\s*:\s*1920px/i.test(rawHtml) ? '9:16' : '16:9';
  }
  const durMatch = /data-duration\s*=\s*["']([0-9]+(?:\.[0-9]+)?)["']/i.exec(rawHtml);
  const durationSec = durMatch ? Math.max(0.5, Number(durMatch[1])) : 6.0;
  return { format, durationSec };
}

function checkFfmpegAvailable() {
  try {
    const res = spawnSync('ffmpeg', ['-version'], { windowsHide: true, timeout: 4000, encoding: 'utf8' });
    return res?.status === 0;
  } catch {
    return false;
  }
}

function killChildProcessTree(proc) {
  if (!proc) return;
  const stillRunning = proc.exitCode == null && proc.signalCode == null && !proc.killed;
  if (process.platform === 'win32' && proc.pid && stillRunning) {
    try {
      spawnSync('taskkill', ['/PID', String(proc.pid), '/T', '/F'], {
        stdio: 'ignore',
        timeout: 5000,
        windowsHide: true,
      });
    } catch {}
  }
  try {
    if (proc.exitCode == null && proc.signalCode == null && !proc.killed) proc.kill('SIGKILL');
  } catch {}
}

export function createRenderFfmpegPipe(
  ff,
  { writeTimeoutMs = 60000, finishTimeoutMs = 180000, errorPrefix = 'ffmpeg_exit' } = {}
) {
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

  const closePromise = new Promise((resolveExit, rejectExit) => {
    const finishOk = () => {
      if (settled) return;
      settled = true;
      resolveExit();
    };
    const finishErr = (err) => {
      if (settled) return;
      settled = true;
      fatalErr = fatalErr || err;
      failDrainWaiters(err);
      rejectExit(err);
    };

    ff.stderr?.on('data', (chunk) => {
      ffStderr += chunk.toString('utf8');
      if (ffStderr.length > 16384) ffStderr = ffStderr.slice(-8192);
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
        failDrainWaiters(new Error('ffmpeg_exited_during_write'));
        finishOk();
      } else {
        const reason = fatalErr || new Error(`${errorPrefix}_${code ?? signal}: ${ffStderr.trim().slice(-600)}`);
        finishErr(reason);
      }
    });
  });
  closePromise.catch(() => {});

  const writeFrame = async (buf) => {
    if (fatalErr) throw fatalErr;
    if (exited || !ff.stdin || ff.stdin.destroyed || ff.stdin.writableEnded) {
      throw fatalErr || new Error(`ffmpeg_exited_early_${exitCode}: ${ffStderr.trim().slice(-600)}`);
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
      throw fatalErr || new Error(`ffmpeg_exited_during_backpressure_${exitCode}: ${ffStderr.trim().slice(-600)}`);
    }
    await new Promise((resolveDrain, rejectDrain) => {
      let drainTimer = null;
      const waiter = {
        reject: rejectDrain,
        cleanup() {
          if (drainTimer) {
            clearTimeout(drainTimer);
            drainTimer = null;
          }
          ff.stdin?.off('drain', onDrain);
          ff.stdin?.off('close', onStdinClose);
        },
      };
      function onDrain() {
        drainWaiters.delete(waiter);
        waiter.cleanup();
        resolveDrain();
      }
      function onStdinClose() {
        drainWaiters.delete(waiter);
        waiter.cleanup();
        rejectDrain(fatalErr || new Error(`ffmpeg_stdin_closed_draining_${exitCode}: ${ffStderr.trim().slice(-600)}`));
      }
      if (Number.isFinite(writeTimeoutMs) && writeTimeoutMs > 0) {
        drainTimer = setTimeout(() => {
          drainWaiters.delete(waiter);
          waiter.cleanup();
          const timeoutErr = new Error(`ffmpeg_drain_timeout_${writeTimeoutMs}ms: ${ffStderr.trim().slice(-600)}`);
          fatalErr = fatalErr || timeoutErr;
          rejectDrain(timeoutErr);
        }, writeTimeoutMs);
        drainTimer.unref?.();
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
    if (Number.isFinite(finishTimeoutMs) && finishTimeoutMs > 0) {
      let finishTimer = null;
      try {
        await Promise.race([
          closePromise,
          new Promise((_, rejectTimeout) => {
            finishTimer = setTimeout(() => {
              const timeoutErr = new Error('ffmpeg_render_timeout');
              fatalErr = fatalErr || timeoutErr;
              killChildProcessTree(ff);
              rejectTimeout(timeoutErr);
            }, finishTimeoutMs);
            finishTimer.unref?.();
          }),
        ]);
      } finally {
        if (finishTimer) clearTimeout(finishTimer);
      }
      return;
    }
    await closePromise;
  };

  const abort = () => {
    try { ff.stdin?.destroy?.(); } catch {}
    killChildProcessTree(ff);
  };

  return { writeFrame, finish, abort, getStderr: () => ffStderr };
}

async function captureCdpFramesToFfmpeg({
  htmlPath,
  browserExe,
  width,
  height,
  scale,
  fps,
  durationSec,
  totalFrames: explicitTotalFrames = 0,
  ffmpegArgs,
  timeoutMs = 60000,
}) {
  const totalFrames = Number.isFinite(Number(explicitTotalFrames)) && Number(explicitTotalFrames) > 0
    ? Math.max(1, Math.round(Number(explicitTotalFrames)))
    : Math.max(1, Math.round(durationSec * fps));
  const tmpProfile = fs.mkdtempSync(path.join(os.tmpdir(), 'pvs-render-cdp-'));
  const targetUrl = pathToFileURL(htmlPath).href;
  let proc = null;
  let ws = null;
  let ff = null;

  try {
    proc = spawn(
      browserExe,
      buildCdpChromiumArgs({ targetUrl, width, height, profileDir: tmpProfile }),
      { detached: false, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] }
    );

    const wsBaseUrl = await new Promise((resolveUrl, rejectUrl) => {
      let buf = '';
      let settled = false;
      const cleanupProc = () => {
        clearTimeout(timer);
        proc.stderr?.off('data', onData);
        proc.stderr?.resume();
        proc.off('exit', onExit);
        proc.off('error', onErr);
      };
      const done = (fn, val) => {
        if (settled) return;
        settled = true;
        cleanupProc();
        fn(val);
      };
      const timer = setTimeout(() => done(rejectUrl, new Error('devtools_listen_timeout')), 8000);
      const onData = (chunk) => {
        if (settled) return;
        buf += chunk.toString('utf8');
        if (buf.length > 65536) buf = buf.slice(-16384);
        const m = /DevTools listening on (ws:\/\/[^\s]+)/i.exec(buf);
        if (m) done(resolveUrl, m[1]);
      };
      const onExit = (code) => done(rejectUrl, new Error(`browser_exited_${code}`));
      const onErr = (err) => done(rejectUrl, err || new Error('browser_spawn_error'));
      proc.stderr?.on('data', onData);
      proc.once('exit', onExit);
      proc.once('error', onErr);
    });
    proc.on('error', () => {});

    const httpBase = wsBaseUrl.replace(/^ws:/i, 'http:').replace(/\/devtools\/browser\/.*$/, '');
    let pageTarget = null;
    const deadline = Date.now() + 5000;
    while (Date.now() <= deadline) {
      try {
        const res = await fetch(`${httpBase}/json/list`, { signal: AbortSignal.timeout(1500) });
        const targets = await res.json();
        pageTarget = (Array.isArray(targets) ? targets : []).find((t) => t.type === 'page' && t.webSocketDebuggerUrl) || null;
        if (pageTarget) break;
      } catch {}
      await new Promise((r) => setTimeout(r, 80));
    }
    if (!pageTarget) throw new Error('no_cdp_page_target');

    ws = new globalThis.WebSocket(pageTarget.webSocketDebuggerUrl);
    await new Promise((res, rej) => {
      const t = setTimeout(() => rej(new Error('ws_open_timeout')), 4000);
      ws.addEventListener('open', () => { clearTimeout(t); res(); }, { once: true });
      ws.addEventListener('error', (e) => { clearTimeout(t); rej(e?.error || new Error('ws_error')); }, { once: true });
    });

    let seq = 1;
    await sendCdpCommand(ws, seq++, 'Page.enable');
    await sendCdpCommand(ws, seq++, 'Runtime.enable');
    await sendCdpCommand(ws, seq++, 'Emulation.setDeviceMetricsOverride', {
      width,
      height,
      deviceScaleFactor: 1,
      mobile: false,
    });

    const loadDeadline = Date.now() + 5000;
    while (Date.now() <= loadDeadline) {
      const ready = await sendCdpCommand(ws, seq++, 'Runtime.evaluate', {
        returnByValue: true,
        expression: `document.readyState === 'complete'`,
      });
      if (ready?.result?.value === true) break;
      await new Promise((r) => setTimeout(r, 60));
    }

    ff = spawn('ffmpeg', ffmpegArgs, { windowsHide: true, stdio: ['pipe', 'ignore', 'pipe'] });
    const ffPipe = createRenderFfmpegPipe(ff, {
      writeTimeoutMs: Math.min(60000, timeoutMs),
      finishTimeoutMs: timeoutMs,
      errorPrefix: 'ffmpeg_exit',
    });

    let capturedFrames = 0;
    for (let frame = 0; frame < totalFrames; frame++) {
      const t = Math.min(durationSec, frame / fps);
      const evalRes = await sendCdpCommand(ws, seq++, 'Runtime.evaluate', {
        awaitPromise: true,
        returnByValue: true,
        expression: `(async () => {
          const sec = ${t.toFixed(6)};
          if (typeof window.__seekAsync === 'function') {
            await window.__seekAsync(sec);
          } else if (window.__timelines) {
            const tls = Object.values(window.__timelines);
            for (const tl of tls) {
              if (tl && typeof tl.seek === 'function') tl.seek(sec);
            }
          }
          return true;
        })()`,
      });
      if (evalRes?.exceptionDetails) {
        const desc =
          evalRes.exceptionDetails.exception?.description ||
          evalRes.exceptionDetails.text ||
          'unknown_runtime_exception';
        throw new Error(`runtime_seek_exception_at_frame_${frame}: ${desc}`);
      }

      const shot = await sendCdpCommand(ws, seq++, 'Page.captureScreenshot', {
        format: 'png',
        optimizeForSpeed: true,
        clip: { x: 0, y: 0, width, height, scale },
      });
      if (!shot?.data) throw new Error(`empty_screenshot_at_frame_${frame}`);
      const pngBuf = Buffer.from(shot.data, 'base64');
      await ffPipe.writeFrame(pngBuf);
      capturedFrames += 1;
    }

    await ffPipe.finish();

    return {
      totalFrames: capturedFrames,
      droppedFrames: Math.max(0, totalFrames - capturedFrames),
    };
  } finally {
    try { ws?.close(); } catch {}
    killChildProcessTree(proc);
    try { ff?.stdin?.destroy?.(); } catch {}
    killChildProcessTree(ff);
    try { fs.rmSync(tmpProfile, { recursive: true, force: true }); } catch {}
  }
}

/**
 * Runs full gated render pipeline: Storyboard/HTML -> Lint -> Level A Keyframe QA -> 3-bus Audio -> MP4.
 */
export async function renderVideoComposition(opts = {}) {
  const startedAt = Date.now();
  const absInput = path.resolve(String(opts.inputPath || ''));
  if (!absInput || !fs.existsSync(absInput)) {
    return { ok: false, error: 'input_not_found', inputPath: absInput };
  }

  let tmpWork = '';
  let gate = null;
  try {
    tmpWork = fs.mkdtempSync(path.join(os.tmpdir(), 'pvs-render-work-'));
    const lowerInput = absInput.toLowerCase();
    const isJson = lowerInput.endsWith('.json');
    const isHtml = lowerInput.endsWith('.html') || lowerInput.endsWith('.htm');
    if (!isJson && !isHtml) {
      return {
        ok: false,
        error: 'raw_prompt_single_pass_forbidden',
        inputPath: absInput,
        message: 'Single-pass MP4 rendering from raw text/prompts is forbidden; compile a validated storyboard.json first.',
      };
    }

    let targetFormat = opts.format ? resolveFormatSpec(opts.format).id : '';
    let htmlPath = absInput;
    let htmlContent = '';
    let durationSec = 6.0;
    let beats = [];
    let rawCues = [];

    if (isJson) {
      const rawJsonText = fs.readFileSync(absInput, 'utf8').replace(/^\uFEFF/, '');
      let storyboard;
      try {
        storyboard = JSON.parse(rawJsonText);
      } catch (parseErr) {
        return {
          ok: false,
          error: 'invalid_storyboard_json',
          message: String(parseErr?.message || parseErr),
          inputPath: absInput,
          gate: null,
        };
      }
      const norm = normalizeStoryboardIr(storyboard);
      if (!norm.ok) {
        return {
          ok: false,
          error: norm.error || 'raw_prompt_single_pass_forbidden',
          inputPath: absInput,
        };
      }
      targetFormat = targetFormat || norm.storyboard?.meta?.format || '16:9';
      const compiled = compileStoryboardToTargets(storyboard, {
        formats: [targetFormat],
        strict: Boolean(opts.strict),
      });
      if (!compiled.ok) {
        return { ok: false, error: 'storyboard_validation_failed', validation: compiled.validation };
      }
      const target = compiled.targets[targetFormat];
      htmlPath = path.join(tmpWork, `${targetFormat.replace(':', '-')}.html`);
      htmlContent = target.html;
      // Inject <base href> pointing to source storyboard directory so relative mediaSrc/broll.src resolve from tmpWork
      const baseHref = new URL('./', pathToFileURL(absInput)).href;
      const baseTag = `<base href="${baseHref}">`;
      const htmlWithBase = /<base\s+href=/i.test(htmlContent)
        ? htmlContent
        : (/<head(?:\s[^>]*)?>/i.test(htmlContent)
            ? htmlContent.replace(/<head(?:\s[^>]*)?>/i, (m) => `${m}${baseTag}`)
            : `${baseTag}\n${htmlContent}`);
      fs.writeFileSync(htmlPath, htmlWithBase, 'utf8');
      durationSec = target.durationSec;
      beats = Array.isArray(norm.storyboard?.beats) ? norm.storyboard.beats : [];
      rawCues = compiled.sfxCues || [];
    } else {
      htmlContent = fs.readFileSync(absInput, 'utf8');
      const inferred = inferHtmlCompositionMeta(htmlContent, targetFormat);
      targetFormat = inferred.format;
      durationSec = inferred.durationSec;
      rawCues = extractTimelineAudioCues(htmlContent, absInput).cues;
    }

    if (opts.cuesPath) {
      const absCues = path.resolve(opts.cuesPath);
      if (fs.existsSync(absCues)) {
        rawCues = extractTimelineAudioCues(fs.readFileSync(absCues, 'utf8'), absCues).cues;
      }
    }

    const fmtSpec = resolveFormatSpec(targetFormat);
    const fps = Number(opts.fps) >= 45 ? 60 : 30;
    const scale = clamp(Number(opts.scale) || 1.0, 0.25, 1.0);
    const quality = String(opts.quality || 'web').toLowerCase() === 'master' ? 'master' : 'web';
    const isPilotRender = Boolean(opts.pilot) || Number(opts.pilotSec) > 0;
    const effectiveDurationSec = Number(opts.pilotSec) > 0
      ? Math.min(durationSec, Number(opts.pilotSec))
      : (opts.pilot ? Math.min(durationSec, 12) : durationSec);
    const totalFrames = Math.max(1, Math.round(effectiveDurationSec * fps));
    const frameGridDurationSec = totalFrames / fps;
    const audioMixDurationSec = Math.ceil((frameGridDurationSec + 0.05) * 1000) / 1000;

    const outputMp4 = path.resolve(
      opts.outputMp4 || path.join(path.dirname(absInput), `${path.basename(absInput, path.extname(absInput))}-${fmtSpec.alias}.mp4`)
    );
    const qaOutDir = opts.outDir || (opts.saveKeyframes === false ? '' : path.join(path.dirname(outputMp4), 'qa-keyframes'));

    const browserExe = opts.browserExe !== undefined ? opts.browserExe : findHeadlessBrowserExecutable();
    const hasExternalAudio = Boolean(opts.voiceoverPath || opts.musicPath);
    gate = await runPreRenderGate({
      htmlPath,
      htmlContent,
      format: fmtSpec.id,
      durationSec: effectiveDurationSec,
      beats,
      force: Boolean(opts.force),
      strictLint: true,
      mute: Boolean(opts.mute),
      hasExternalAudio,
      sfxCues: rawCues,
      browserExe,
      outDir: qaOutDir,
    });

    if (!gate.ok) {
      return {
        ok: false,
        error: `pre_render_gate_failed:${gate.stage}`,
        gate,
      };
    }

    if (!browserExe || typeof globalThis.WebSocket !== 'function') {
      return { ok: false, error: 'headless_browser_unavailable', gate };
    }
    if (!checkFfmpegAvailable()) {
      return { ok: false, error: 'ffmpeg_unavailable', gate };
    }

    // Prepare 3-bus master audio (unless --mute)
    const isMuted = Boolean(opts.mute);
    let masterAudioPath = '';
    let audioReport = {
      muted: isMuted,
      cueCount: 0,
      varietyAudit: { ok: true, totalCues: 0, distinctKinds: [], duplicateAdjacencies: [], duplicateFileAdjacencies: [], issues: [] },
      voiceoverAudit: null,
      masterAudit: null,
      metrics: null,
    };

    if (!isMuted) {
      const sfxDir = path.join(tmpWork, 'sfx');
      const filteredCues = rawCues.filter((c) => Number(c.timeSec) <= effectiveDurationSec);
      const resolvedCues = resolveTimelineCuesRoundRobin(filteredCues, {
        outDir: sfxDir,
        seed: 1,
        sfxPackDir: opts.sfxPackDir || '',
        preferEarshot: false,
      });

      const varietyAudit = auditSfxCueVariety(resolvedCues);
      if (!varietyAudit.ok && !opts.force) {
        return { ok: false, error: 'sfx_variety_audit_failed', gate, varietyAudit };
      }
      const voiceoverAudit = opts.voiceoverPath ? auditVoiceoverAudio(opts.voiceoverPath) : null;
      if (voiceoverAudit && !voiceoverAudit.ok && !opts.force) {
        return { ok: false, error: 'voiceover_audit_failed', gate, voiceoverAudit };
      }

      const audioPreset = opts.preset || (fmtSpec.id === '9:16' ? 'shorts' : 'cinema');
      masterAudioPath = path.join(tmpWork, 'master-audio.wav');
      const mixPlan = buildFfmpegMixArgs({
        cueFiles: resolvedCues,
        voiceoverPath: opts.voiceoverPath ? path.resolve(opts.voiceoverPath) : '',
        musicPath: opts.musicPath ? path.resolve(opts.musicPath) : '',
        outputWavPath: masterAudioPath,
        preset: audioPreset,
        durationSec: audioMixDurationSec,
        padToDuration: true,
        mute: false,
      });

      if (!mixPlan.ok) {
        return { ok: false, error: 'silent_output_without_mute', gate };
      }

      const mixExec = spawnSync('ffmpeg', mixPlan.args, { windowsHide: true, timeout: 30000, encoding: 'utf8' });
      if (mixExec?.status !== 0 || !fs.existsSync(masterAudioPath)) {
        return {
          ok: false,
          error: `audio_mix_failed: ${String(mixExec?.stderr || mixExec?.error?.message || '').trim()}`,
          gate,
        };
      }
      const masterAudit = auditMasteredAudioTrack(masterAudioPath, {
        expectedDurationSec: frameGridDurationSec,
        maxDesyncSec: 0.35,
        maxPeakDb: -0.9,
      });
      if (!masterAudit.ok && !opts.force) {
        return { ok: false, error: 'master_audio_audit_failed', gate, masterAudit };
      }
      audioReport = {
        muted: false,
        preset: audioPreset,
        targetLufs: mixPlan.targetLufs,
        truePeakDb: mixPlan.truePeakDb,
        cueCount: resolvedCues.length,
        varietyAudit,
        voiceoverAudit,
        masterAudit,
        metrics: masterAudit.metrics,
      };
    }

    fs.mkdirSync(path.dirname(outputMp4), { recursive: true });

    const ffmpegPlan = buildRenderFfmpegArgs({
      fps,
      width: fmtSpec.width,
      height: fmtSpec.height,
      scale,
      quality,
      qualityExplicit: Boolean(opts.qualityExplicit),
      isPilot: isPilotRender,
      audioPath: masterAudioPath,
      durationSec: frameGridDurationSec,
      totalFrames,
      outputMp4,
    });

    const captureStats = await captureCdpFramesToFfmpeg({
      htmlPath,
      browserExe,
      width: fmtSpec.width,
      height: fmtSpec.height,
      scale,
      fps,
      durationSec: effectiveDurationSec,
      totalFrames,
      ffmpegArgs: ffmpegPlan.args,
      timeoutMs: Math.max(120000, Math.round(effectiveDurationSec * fps * 1000)),
    });

    const renderTimeMs = Date.now() - startedAt;
    const fileSize = fs.existsSync(outputMp4) ? fs.statSync(outputMp4).size : 0;

    return {
      ok: fileSize > 0 && captureStats.droppedFrames === 0,
      outputMp4,
      fileSizeBytes: fileSize,
      format: fmtSpec.id,
      width: ffmpegPlan.outWidth,
      height: ffmpegPlan.outHeight,
      scale,
      fps,
      quality,
      crf: ffmpegPlan.crf,
      pixFmt: 'yuv420p',
      codec: 'libx264',
      pilotSec: isPilotRender ? effectiveDurationSec : 0,
      durationSec: round(effectiveDurationSec, 3),
      totalFrames: captureStats.totalFrames,
      droppedFrames: captureStats.droppedFrames,
      renderTimeMs,
      gate: {
        ok: gate.ok,
        stage: gate.stage,
        forced: gate.forced,
        lintErrors: gate.lint?.errors || [],
        lintWarnings: gate.lint?.warnings || [],
        lintFindings: gate.lint?.findings || [],
        keyframeFindings: gate.keyframeQa?.findings || [],
        keyframeFiles: gate.keyframeQa?.keyframeFiles || [],
        checkpointsChecked: gate.keyframeQa?.totalFrames || 0,
      },
      audio: audioReport,
    };
  } catch (err) {
    const msg = String(err?.message || err || 'render_pipeline_failed');
    const errCode = /^[a-z0-9_:-]+$/i.test(msg)
      ? msg
      : (msg.match(/^([a-z][a-z0-9_:-]{2,64})(?:\s*:|$)/i)?.[1] || 'render_pipeline_failed');
    return {
      ok: false,
      error: errCode,
      message: msg,
      inputPath: absInput,
      gate,
    };
  } finally {
    if (tmpWork) {
      try { fs.rmSync(tmpWork, { recursive: true, force: true }); } catch {}
    }
  }
}

function isMainEntry() {
  if (!process.argv[1]) return false;
  const selfPath = path.resolve(__filename);
  const entryPath = path.resolve(process.argv[1]);
  return process.platform === 'win32'
    ? selfPath.toLowerCase() === entryPath.toLowerCase()
    : selfPath === entryPath;
}

if (isMainEntry()) {
  const cli = parseRenderCliArgs(process.argv.slice(2));
  if (cli.help || !cli.inputPath) {
    console.log(
      'Usage: node render-video.mjs <composition.html|storyboard.json> [--out <out.mp4>] [--format 16:9|9:16] ' +
      '[--fps 30|60] [--quality master|web] [--pilot-sec <N>] [--scale <0.25..1>] ' +
      '[--cues <cues.json>] [--voiceover <vo.wav>] [--music <bed.wav>] [--sfx-pack <dir>] ' +
      '[--preset shorts|cinema] [--mute] [--strict] [--force] [--json]'
    );
    process.exit(cli.help ? 0 : 1);
  }

  try {
    const report = await renderVideoComposition(cli);
    if (cli.asJson) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.log(
        `🎬 [RenderVideo] ok=${report.ok} | frames=${report.totalFrames ?? 0} (dropped=${report.droppedFrames ?? 0}) | ` +
        `${report.renderTimeMs ?? 0}ms -> ${report.outputMp4 || report.error || 'failed'}`
      );
    }
    if (!report.ok) process.exit(1);
  } catch (err) {
    const report = {
      ok: false,
      error: 'render_cli_exception',
      message: String(err?.message || err || 'unknown_error'),
      gate: null,
    };
    if (cli.asJson) {
      console.log(JSON.stringify(report, null, 2));
    } else {
      console.error(`🎬 [RenderVideo] ok=false | ${report.error}: ${report.message}`);
    }
    process.exit(1);
  }
}
