import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { registerSuiteLifecycle } from './helpers/router-test-env.mjs';

import {
  buildWinRtTtsPowerShellScript,
  synthesizeEdgeNeuralSegment,
  synthesizeRussianVoiceover,
} from '../scripts/lib/edge-tts-v2.mjs';
import { createFfmpegPipeController } from '../scripts/lib/media-runtime.mjs';

registerSuiteLifecycle(test);

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function buildServerWsFrame(opcode, payloadBuf) {
  const len = payloadBuf.length;
  if (len < 126) {
    return Buffer.concat([Buffer.from([0x80 | opcode, len]), payloadBuf]);
  }
  const hdr = Buffer.alloc(4);
  hdr[0] = 0x80 | opcode;
  hdr[1] = 126;
  hdr.writeUInt16BE(len, 2);
  return Buffer.concat([hdr, payloadBuf]);
}

function buildAudioBinaryPayload(bytesLen = 1024) {
  const header = Buffer.from('Path:audio\r\nContent-Type:audio/mpeg\r\n', 'utf8');
  const lenBuf = Buffer.alloc(2);
  lenBuf.writeUInt16BE(header.length, 0);
  const mp3Frame = Buffer.alloc(bytesLen, 0x55);
  mp3Frame[0] = 0xff;
  mp3Frame[1] = 0xfb;
  mp3Frame[2] = 0x90;
  return Buffer.concat([lenBuf, header, mp3Frame]);
}

function createTrackedEdgeSocket({ audioBytes = 1024 } = {}) {
  const sock = new EventEmitter();
  sock.destroyed = false;
  sock.writable = true;
  sock.stats = { endCalls: 0, destroyCalls: 0, unrefCalls: 0 };
  let upgraded = false;
  let wsWrites = 0;

  sock.end = () => {
    sock.stats.endCalls += 1;
  };
  sock.destroy = () => {
    sock.stats.destroyCalls += 1;
    sock.destroyed = true;
  };
  sock.unref = () => {
    sock.stats.unrefCalls += 1;
    return sock;
  };
  sock.write = () => {
    if (!upgraded) {
      upgraded = true;
      queueMicrotask(() => {
        if (sock.destroyed) return;
        sock.emit(
          'data',
          Buffer.from('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n', 'utf8')
        );
      });
      return true;
    }
    wsWrites += 1;
    if (wsWrites >= 2) {
      queueMicrotask(() => {
        if (sock.destroyed) return;
        sock.emit('data', buildServerWsFrame(0x2, buildAudioBinaryPayload(audioBytes)));
        sock.emit('data', buildServerWsFrame(0x1, Buffer.from('Path:turn.end\r\n\r\n{}', 'utf8')));
      });
    }
    return true;
  };

  queueMicrotask(() => sock.emit('connect'));
  return sock;
}

test('AUD-372: synthesizeEdgeNeuralSegment destroys, unrefs, and detaches listeners on success and post-turn.end errors', async () => {
  const tmpDir = makeTempDir('amr-aud372-');
  try {
    // 1) Success path after Path:turn.end
    let okSock = null;
    const outOk = path.join(tmpDir, 'ok.mp3');
    const res = await synthesizeEdgeNeuralSegment({
      text: 'Привет мир',
      outMp3Path: outOk,
      serverUnixSec: 1700000000,
      connectFn: () => {
        okSock = createTrackedEdgeSocket({ audioBytes: 1024 });
        return okSock;
      },
    });
    assert.equal(res.engine, 'edge-neural-v2');
    assert.equal(okSock.stats.endCalls, 1);
    assert.equal(okSock.stats.destroyCalls, 1, 'socket must be destroyed on turn.end success');
    assert.equal(okSock.stats.unrefCalls, 1, 'socket must be unrefed on turn.end success');
    assert.equal(okSock.listenerCount('data'), 0, 'data listener must be detached');
    assert.equal(okSock.listenerCount('connect'), 0, 'connect listener must be detached');
    assert.equal(okSock.listenerCount('end'), 0, 'end listener must be detached');
    assert.equal(okSock.listenerCount('close'), 0, 'close listener must be detached');
    assert.equal(okSock.listenerCount('error'), 1, 'no-op error listener must remain to swallow late socket errors');
    assert.doesNotThrow(() => okSock.emit('error', new Error('late_reset_after_destroy')));

    // 2) Post-turn.end empty audio (<256 bytes) rejection path
    let smallSock = null;
    const outSmall = path.join(tmpDir, 'small.mp3');
    await assert.rejects(
      () => synthesizeEdgeNeuralSegment({
        text: 'Привет мир',
        outMp3Path: outSmall,
        serverUnixSec: 1700000000,
        connectFn: () => {
          smallSock = createTrackedEdgeSocket({ audioBytes: 32 });
          return smallSock;
        },
      }),
      /Edge TTS returned empty audio/
    );
    assert.equal(smallSock.stats.destroyCalls, 1, 'socket must be destroyed on <256 byte rejection');
    assert.equal(smallSock.stats.unrefCalls, 1, 'socket must be unrefed on <256 byte rejection');
    assert.equal(smallSock.listenerCount('data'), 0);
    assert.equal(smallSock.listenerCount('connect'), 0);

    // 3) Post-turn.end writeFileSync failure path
    let writeErrSock = null;
    const outMissingDir = path.join(tmpDir, 'does-not-exist', 'fail.mp3');
    await assert.rejects(
      () => synthesizeEdgeNeuralSegment({
        text: 'Привет мир',
        outMp3Path: outMissingDir,
        serverUnixSec: 1700000000,
        connectFn: () => {
          writeErrSock = createTrackedEdgeSocket({ audioBytes: 1024 });
          return writeErrSock;
        },
      })
    );
    assert.equal(writeErrSock.stats.destroyCalls, 1, 'socket must be destroyed on writeFileSync error');
    assert.equal(writeErrSock.stats.unrefCalls, 1, 'socket must be unrefed on writeFileSync error');
    assert.equal(writeErrSock.listenerCount('data'), 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('AUD-370: buildWinRtTtsPowerShellScript escapes Unicode single quotes, rejects control chars, and WinRT fallback uses env vars', async () => {
  const craftedTxt = "C:\\tmp\\O\u2019Connor; Write-Output INJECTED #\u2018\u201A\u201B'.tmp.txt";
  const craftedWav = "C:\\tmp\\O\u2019Connor\u2018\u201A\u201B'.tmp.wav";
  const script = buildWinRtTtsPowerShellScript(craftedTxt, craftedWav);

  assert.ok(script.includes("O\u2019\u2019Connor"), 'U+2019 must be doubled');
  assert.ok(script.includes('\u2018\u2018'), 'U+2018 must be doubled');
  assert.ok(script.includes('\u201A\u201A'), 'U+201A must be doubled');
  assert.ok(script.includes('\u201B\u201B'), 'U+201B must be doubled');
  assert.ok(script.includes("''"), 'ASCII single quote must be doubled');
  assert.ok(script.includes('-LiteralPath'), 'Get-Content should use -LiteralPath');

  assert.throws(() => buildWinRtTtsPowerShellScript('C:\\tmp\\a\nb.txt', 'C:\\tmp\\b.wav'), /control characters/i);
  assert.throws(() => buildWinRtTtsPowerShellScript('C:\\tmp\\a.txt', 'C:\\tmp\\b\rc.wav'), /control characters/i);
  assert.throws(() => buildWinRtTtsPowerShellScript('C:\\tmp\\a\0b.txt', 'C:\\tmp\\b.wav'), /control characters/i);

  // Runtime WinRT fallback must pass paths via env vars rather than interpolating into -Command
  const tmpDir = makeTempDir('amr-aud370-');
  try {
    let psInvocation = null;
    const fakeConnect = () => {
      const sock = new EventEmitter();
      sock.write = () => {};
      sock.destroy = () => {};
      setImmediate(() => sock.emit('error', new Error('edge_down')));
      return sock;
    };
    const fakeFetch = async () => {
      throw new Error('google_down');
    };
    const fakeExec = (cmd, args, opts) => {
      if (cmd === 'powershell') {
        psInvocation = { cmd, args, opts };
        throw new Error('winrt_stub_stop');
      }
      throw new Error(`unexpected cmd: ${cmd}`);
    };

    const injectedId = 's1\u2019; Write-Output PWNED #';
    await assert.rejects(
      () => synthesizeRussianVoiceover(
        [{ id: injectedId, text: 'Привет мир' }],
        tmpDir,
        {
          connectFn: fakeConnect,
          maxEdgeAttempts: 1,
          fetchImpl: fakeFetch,
          execFileSyncImpl: fakeExec,
          platform: 'win32',
        }
      ),
      /winrt_stub_stop/
    );

    assert.ok(psInvocation, 'powershell should be invoked on win32 fallback');
    const cmdScript = String(psInvocation.args?.[2] || '');
    assert.ok(cmdScript.includes('$env:AMR_WINRT_TXT_PATH'), 'WinRT script must read txt path from env var');
    assert.ok(cmdScript.includes('$env:AMR_WINRT_WAV_PATH'), 'WinRT script must read wav path from env var');
    assert.equal(cmdScript.includes('Write-Output PWNED'), false, 'segment id must never be interpolated into PowerShell script');
    assert.ok(psInvocation.opts?.env?.AMR_WINRT_TXT_PATH?.includes(injectedId));
    assert.ok(psInvocation.opts?.env?.AMR_WINRT_WAV_PATH?.includes(injectedId));

    // Live Windows PowerShell 5.1 verification that Unicode single-quote breakout cannot execute injected code
    if (process.platform === 'win32') {
      const markerPath = path.join(tmpDir, 'pwned-marker.txt');
      const liveTxt = path.join(tmpDir, `s1\u2019; Set-Content '${markerPath}' 'PWNED' #.tmp.txt`);
      const liveWav = path.join(tmpDir, 'out.tmp.wav');
      const liveScript = buildWinRtTtsPowerShellScript(liveTxt, liveWav);
      // Extract the single-quoted literal passed to Get-Content -LiteralPath and evaluate only that assignment
      const m = liveScript.match(/-LiteralPath\s+('[^\n]+')/);
      assert.ok(m, 'Expected -LiteralPath single-quoted argument in generated PowerShell script');
      const outB64 = execFileSync(
        'powershell',
        ['-NoProfile', '-Command', `$p = ${m[1]}; [Convert]::ToBase64String([Text.Encoding]::UTF8.GetBytes($p))`],
        {
          windowsHide: true,
          encoding: 'utf8',
          timeout: 15000,
        }
      ).trim();
      const out = Buffer.from(outB64, 'base64').toString('utf8');
      assert.equal(fs.existsSync(markerPath), false, 'Injected PowerShell command must NOT execute');
      assert.equal(out, liveTxt, 'PowerShell must decode escaped Unicode single quotes back to exact original path');
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('AUD-458: createFfmpegPipeController.abort() kills FFmpeg before destroying stdin and rejects closePromise & drainWaiters', async () => {
  // 1) Even if stdin.destroy() causes FFmpeg to flush and exit with code 0, abort() must reject finish() and kill first
  const events = [];
  const ffRace = new EventEmitter();
  ffRace.pid = 0; // avoid spawning real taskkill; exercise SIGKILL ordering deterministically
  ffRace.exitCode = null;
  ffRace.signalCode = null;
  ffRace.killed = false;
  ffRace.stderr = new EventEmitter();
  ffRace.stdin = new EventEmitter();
  ffRace.stdin.destroyed = false;
  ffRace.stdin.writableEnded = false;
  ffRace.stdin.write = () => true;
  ffRace.stdin.end = () => {
    ffRace.stdin.writableEnded = true;
  };
  ffRace.kill = (sig) => {
    events.push(`kill:${sig}`);
    ffRace.killed = true;
  };
  ffRace.stdin.destroy = () => {
    events.push('stdin.destroy');
    ffRace.stdin.destroyed = true;
    // Simulate FFmpeg flushing image2pipe on EOF and exiting cleanly with code 0
    ffRace.exitCode = 0;
    ffRace.emit('close', 0, null);
  };

  const ctrlRace = createFfmpegPipeController(ffRace, { errorPrefix: 'FFmpeg showcase failed' });
  const finishBeforeAbort = ctrlRace.finish();
  ctrlRace.abort();

  await assert.rejects(
    () => finishBeforeAbort,
    /FFmpeg showcase failed \(aborted\)/
  );
  assert.deepEqual(events, ['kill:SIGKILL', 'stdin.destroy'], 'FFmpeg must be killed before stdin is destroyed');

  // Subsequent finish() or writeFrame() after abort() must also reject immediately
  await assert.rejects(() => ctrlRace.finish(), /aborted/);
  await assert.rejects(() => ctrlRace.writeFrame(Buffer.from('frame')), /aborted/);

  // 2) abort() while awaiting finish() with finishTimeoutMs === 0 and no 'close' event must reject promptly (no hang)
  const ffSilent = new EventEmitter();
  ffSilent.pid = 0;
  ffSilent.exitCode = null;
  ffSilent.signalCode = null;
  ffSilent.killed = false;
  ffSilent.stderr = new EventEmitter();
  ffSilent.stdin = new EventEmitter();
  ffSilent.stdin.destroyed = false;
  ffSilent.stdin.writableEnded = false;
  ffSilent.stdin.write = () => true;
  ffSilent.stdin.end = () => { ffSilent.stdin.writableEnded = true; };
  ffSilent.stdin.destroy = () => { ffSilent.stdin.destroyed = true; };
  ffSilent.kill = () => { ffSilent.killed = true; };

  const ctrlSilent = createFfmpegPipeController(ffSilent, { finishTimeoutMs: 0 });
  const pendingFinish = ctrlSilent.finish();
  ctrlSilent.abort();
  await assert.rejects(() => pendingFinish, /FFmpeg failed \(aborted\)/);

  // 3) abort() while writeFrame() is blocked on backpressure drain must reject drainWaiter immediately
  const ffBackpressure = new EventEmitter();
  ffBackpressure.pid = 0;
  ffBackpressure.exitCode = null;
  ffBackpressure.signalCode = null;
  ffBackpressure.killed = false;
  ffBackpressure.stderr = new EventEmitter();
  ffBackpressure.stdin = new EventEmitter();
  ffBackpressure.stdin.destroyed = false;
  ffBackpressure.stdin.writableEnded = false;
  ffBackpressure.stdin.write = () => false; // force backpressure waiter
  ffBackpressure.stdin.end = () => { ffBackpressure.stdin.writableEnded = true; };
  ffBackpressure.stdin.destroy = () => { ffBackpressure.stdin.destroyed = true; };
  ffBackpressure.kill = () => { ffBackpressure.killed = true; };

  const ctrlBp = createFfmpegPipeController(ffBackpressure, { writeTimeoutMs: 60000 });
  const pendingWrite = ctrlBp.writeFrame(Buffer.from('frame-data'));
  ctrlBp.abort();
  await assert.rejects(() => pendingWrite, /FFmpeg failed \(aborted\)/);
});
