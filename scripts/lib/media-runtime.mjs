/**
 * @file media-runtime.mjs
 * @description Shared browser discovery/teardown, FFmpeg stdin pipe controller,
 *   and PCM16 mono WAV decoder used by media capture and promo render scripts.
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

/**
 * Finds a local Chromium/Edge executable for headless CDP capture and rendering.
 * @returns {string|null}
 */
export function findBrowserExecutable() {
  const envOverride = process.env.CDP_BROWSER_PATH || process.env.CHROME_PATH || process.env.EDGE_PATH;
  if (envOverride && fs.existsSync(envOverride)) return envOverride;

  const candidates = [];
  if (process.platform === 'win32') {
    const localAppData = (process.env.LOCALAPPDATA || '').trim();
    const pf = (process.env.ProgramFiles || '').trim() || 'C:\\Program Files';
    const pf86 = (process.env['ProgramFiles(x86)'] || '').trim() || 'C:\\Program Files (x86)';
    if (path.isAbsolute(pf86)) {
      candidates.push(path.join(pf86, 'Microsoft', 'Edge', 'Application', 'msedge.exe'));
    }
    if (path.isAbsolute(pf)) {
      candidates.push(path.join(pf, 'Microsoft', 'Edge', 'Application', 'msedge.exe'));
    }
    if (localAppData && path.isAbsolute(localAppData)) {
      candidates.push(path.join(localAppData, 'Microsoft', 'Edge', 'Application', 'msedge.exe'));
    }
    if (path.isAbsolute(pf)) {
      candidates.push(path.join(pf, 'Google', 'Chrome', 'Application', 'chrome.exe'));
    }
    if (path.isAbsolute(pf86)) {
      candidates.push(path.join(pf86, 'Google', 'Chrome', 'Application', 'chrome.exe'));
    }
    if (localAppData && path.isAbsolute(localAppData)) {
      candidates.push(path.join(localAppData, 'Google', 'Chrome', 'Application', 'chrome.exe'));
    }
  } else if (process.platform === 'darwin') {
    candidates.push(
      '/Applications/Google Chrome.app/Contents/MacOS/Google Chrome',
      '/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge',
    );
  } else {
    candidates.push(
      '/usr/bin/google-chrome',
      '/usr/bin/chromium',
      '/usr/bin/chromium-browser',
      '/usr/bin/microsoft-edge',
    );
  }

  for (const p of candidates) {
    if (p && path.isAbsolute(p) && fs.existsSync(p)) return p;
  }
  return null;
}

/**
 * Terminates a headless browser process tree safely (Win32 taskkill /T /F before SIGKILL).
 * @param {import('node:child_process').ChildProcess|null|undefined} proc
 */
export function killBrowser(proc) {
  if (!proc) return;
  const stillRunning = proc.exitCode == null && proc.signalCode == null && !proc.killed;
  if (process.platform === 'win32' && proc.pid && stillRunning) {
    try {
      execFileSync('taskkill', ['/PID', String(proc.pid), '/T', '/F'], {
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

/**
 * Manages backpressure, timeouts, early exits, and idempotent teardown for an FFmpeg stdin pipe.
 * @param {import('node:child_process').ChildProcess} ff
 * @param {{ writeTimeoutMs?: number, finishTimeoutMs?: number, errorPrefix?: string }} [options]
 */
export function createFfmpegPipeController(
  ff,
  { writeTimeoutMs = 0, finishTimeoutMs = 0, errorPrefix = 'FFmpeg failed' } = {}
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

  let finishErr;
  const closePromise = new Promise((resolve, reject) => {
    const finishOk = () => {
      if (settled) return;
      settled = true;
      resolve();
    };
    finishErr = (err) => {
      if (settled) return;
      settled = true;
      fatalErr = fatalErr || err;
      failDrainWaiters(err);
      reject(err);
    };

    ff.stderr?.on('data', (c) => {
      ffStderr += c.toString('utf8');
      if (ffStderr.length > 32768) ffStderr = ffStderr.slice(-16384);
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
        if (drainWaiters.size > 0) {
          finishErr(new Error('FFmpeg exited during write'));
        } else {
          finishOk();
        }
      } else {
        const reason = fatalErr || new Error(`${errorPrefix} (${code ?? signal}): ${ffStderr.slice(-600)}`);
        finishErr(reason);
      }
    });
  });
  closePromise.catch(() => {});

  const writeFrame = async (buf) => {
    if (fatalErr) throw fatalErr;
    if (exited || !ff.stdin || ff.stdin.destroyed || ff.stdin.writableEnded) {
      const err = fatalErr || new Error(`FFmpeg stdin closed early (${exitCode}): ${ffStderr.slice(-600)}`);
      fatalErr = fatalErr || err;
      throw fatalErr;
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
      const err = fatalErr || new Error(`FFmpeg exited during backpressure (${exitCode}): ${ffStderr.slice(-600)}`);
      fatalErr = fatalErr || err;
      throw fatalErr;
    }
    await new Promise((resolve, reject) => {
      let drainTimer = null;
      const waiter = {
        reject,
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
        resolve();
      }
      function onStdinClose() {
        drainWaiters.delete(waiter);
        waiter.cleanup();
        const err = fatalErr || new Error(`FFmpeg stdin closed while draining (${exitCode}): ${ffStderr.slice(-600)}`);
        fatalErr = fatalErr || err;
        reject(fatalErr);
      }
      if (Number.isFinite(writeTimeoutMs) && writeTimeoutMs > 0) {
        drainTimer = setTimeout(() => {
          drainWaiters.delete(waiter);
          waiter.cleanup();
          const timeoutErr = new Error(`FFmpeg stdin drain timeout after ${writeTimeoutMs}ms: ${ffStderr.slice(-600)}`);
          fatalErr = fatalErr || timeoutErr;
          reject(timeoutErr);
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
      const wrapped = err instanceof Error ? err : new Error(String(err));
      fatalErr = fatalErr || wrapped;
      finishErr(fatalErr);
      throw fatalErr;
    }
    if (Number.isFinite(finishTimeoutMs) && finishTimeoutMs > 0) {
      let finishTimer = null;
      try {
        await Promise.race([
          closePromise,
          new Promise((_, reject) => {
            finishTimer = setTimeout(() => {
              const timeoutErr = new Error(`FFmpeg finish timeout after ${finishTimeoutMs}ms: ${ffStderr.slice(-600)}`);
              fatalErr = fatalErr || timeoutErr;
              reject(timeoutErr);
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
    const abortErr = fatalErr || new Error(`${errorPrefix} (aborted)`);
    fatalErr = abortErr;
    finishErr(abortErr);
    failDrainWaiters(abortErr);
    const stillRunning = ff.exitCode == null && ff.signalCode == null && !ff.killed;
    if (process.platform === 'win32' && ff.pid && stillRunning) {
      try {
        execFileSync('taskkill', ['/PID', String(ff.pid), '/T', '/F'], {
          stdio: 'ignore',
          timeout: 5000,
          windowsHide: true,
        });
      } catch {}
    }
    try {
      if (!ff.killed && ff.exitCode == null && ff.signalCode == null) ff.kill('SIGKILL');
    } catch {}
    try { ff.stdin?.destroy?.(); } catch {}
  };

  return { writeFrame, finish, abort, getStderr: () => ffStderr };
}

/**
 * Decodes mono 16-bit PCM RIFF/WAVE samples into normalized Float32Array [-1, 1].
 * Returns an empty Float32Array on short or non-Buffer inputs.
 * @param {Buffer} wavBuf
 * @returns {Float32Array}
 */
export function decodeMonoWavSamples(wavBuf) {
  if (!Buffer.isBuffer(wavBuf) || wavBuf.length < 44) {
    return new Float32Array(0);
  }
  if (wavBuf.toString('ascii', 0, 4) !== 'RIFF' || wavBuf.toString('ascii', 8, 12) !== 'WAVE') {
    return new Float32Array(0);
  }
  let pos = 12;
  let foundData = false;
  let dataOffset = 0;
  let dataLength = 0;
  while (pos + 8 <= wavBuf.length) {
    const id = wavBuf.toString('ascii', pos, pos + 4);
    const sz = wavBuf.readUInt32LE(pos + 4);
    if (id === 'data') {
      foundData = true;
      dataOffset = pos + 8;
      dataLength = Math.max(0, Math.min(sz, wavBuf.length - dataOffset));
      break;
    }
    pos += 8 + sz + (sz % 2);
  }
  if (!foundData || dataLength < 2) {
    return new Float32Array(0);
  }
  const safeBytes = Math.max(0, Math.min(dataLength, wavBuf.length - dataOffset));
  const count = Math.floor(safeBytes / 2);
  const arr = new Float32Array(count);
  for (let i = 0; i < count; i++) {
    arr[i] = wavBuf.readInt16LE(dataOffset + i * 2) / 32768;
  }
  return arr;
}
