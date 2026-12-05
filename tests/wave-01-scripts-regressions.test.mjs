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
  normalizeRussianVoiceoverText,
  synthesizeEdgeNeuralSegment,
  synthesizeRussianVoiceover,
} from '../scripts/lib/edge-tts-v2.mjs';
import {
  createFfmpegPipeController,
  decodeMonoWavSamples,
  findBrowserExecutable,
} from '../scripts/lib/media-runtime.mjs';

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

test('AUD-376: normalizeRussianVoiceoverText applies customMap overrides regardless of key casing', () => {
  const out = normalizeRussianVoiceoverText('Память RAM и The Tunnel работают быстро', {
    RAM: 'ОЗУ',
    'The Tunnel': 'Таннел',
  });
  assert.ok(out.includes('ОЗУ'), `Expected custom RAM override, got: ${out}`);
  assert.equal(/оперативк/i.test(out), false, `Built-in ram lexicon must not shadow customMap RAM: ${out}`);
  assert.ok(out.includes('Таннел'), `Expected custom The Tunnel override, got: ${out}`);
  assert.equal(/Зэ Таннел/i.test(out), false, `Built-in the tunnel lexicon must not shadow customMap: ${out}`);

  const lowerOut = normalizeRussianVoiceoverText('быстрый ram и THE TUNNEL', {
    RAM: 'озу',
    'The Tunnel': 'Таннел',
  });
  assert.equal(lowerOut, 'быстрый озу и ТАННЕЛ');
});

test('AUD-373: Google and WinRT fallbacks forward execFileSyncImpl/ffprobeTimeoutMs/timeoutMs and cancel non-OK Google bodies', async () => {
  const tmpDir = makeTempDir('amr-aud373-');
  try {
    const failConnect = () => {
      const sock = new EventEmitter();
      sock.write = () => {};
      sock.destroy = () => {};
      setImmediate(() => sock.emit('error', new Error('edge_down')));
      return sock;
    };

    // 1) Google fallback forwards execFileSyncImpl + ffprobeTimeoutMs into probeAudioDurationSec
    const googleProbeCalls = [];
    const googleRes = await synthesizeRussianVoiceover(
      [{ id: 'g1', text: 'Привет новый мир' }],
      tmpDir,
      {
        connectFn: failConnect,
        maxEdgeAttempts: 1,
        ffprobeTimeoutMs: 4321,
        fetchImpl: async (url) => {
          if (String(url).includes('translate.google.com')) {
            return {
              ok: true,
              status: 200,
              arrayBuffer: async () => Buffer.alloc(512, 0x33),
            };
          }
          throw new Error('clock_down');
        },
        execFileSyncImpl: (cmd, args, opts) => {
          googleProbeCalls.push({ cmd, args, timeout: opts?.timeout });
          if (cmd === 'ffprobe') return '4.50\n';
          throw new Error(`unexpected cmd: ${cmd}`);
        },
      }
    );
    assert.equal(googleRes[0].engine, 'google-tts-fallback');
    assert.equal(googleRes[0].durationSec, 4.5);
    assert.equal(googleProbeCalls.length, 2, 'Google fallback and final probe must both use injected execFileSyncImpl');
    assert.ok(googleProbeCalls.every((c) => c.cmd === 'ffprobe' && c.timeout === 4321));
    const googleWordTotalMs = googleRes[0].words.reduce((acc, w) => acc + w.durationMs, 0);
    assert.ok(Math.abs(googleWordTotalMs - 4500) <= 20, `Expected word timings ~4500ms, got ${googleWordTotalMs}`);

    // 2) Non-OK Google TTS response cancels body stream AND WinRT fallback forwards ffprobeTimeoutMs
    let cancelCalls = 0;
    const winrtProbeCalls = [];
    const winrtRes = await synthesizeRussianVoiceover(
      [{ id: 'w1', text: 'Проверка резервного синтеза' }],
      tmpDir,
      {
        connectFn: failConnect,
        maxEdgeAttempts: 1,
        platform: 'win32',
        ffprobeTimeoutMs: 3456,
        fetchImpl: async (url) => {
          if (String(url).includes('translate.google.com')) {
            return {
              ok: false,
              status: 503,
              body: {
                cancel: async () => {
                  cancelCalls += 1;
                },
              },
            };
          }
          throw new Error('clock_down');
        },
        execFileSyncImpl: (cmd, args, opts) => {
          if (cmd === 'powershell') return '';
          if (cmd === 'ffmpeg') {
            const outMp3 = args[args.length - 1];
            fs.writeFileSync(outMp3, Buffer.alloc(512, 0x44));
            return '';
          }
          if (cmd === 'ffprobe') {
            winrtProbeCalls.push({ timeout: opts?.timeout });
            return '3.20\n';
          }
          throw new Error(`unexpected cmd: ${cmd}`);
        },
      }
    );
    assert.equal(cancelCalls, 1, 'Non-OK Google TTS response must cancel response body');
    assert.equal(winrtRes[0].engine, 'winrt-pavel-fallback');
    assert.equal(winrtProbeCalls.length, 2);
    assert.ok(winrtProbeCalls.every((c) => c.timeout === 3456));
    const winrtWordTotalMs = winrtRes[0].words.reduce((acc, w) => acc + w.durationMs, 0);
    assert.ok(Math.abs(winrtWordTotalMs - 3200) <= 20, `Expected WinRT word timings ~3200ms, got ${winrtWordTotalMs}`);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('AUD-375: synthesizeWinRtFallbackSegment rejects empty or truncated (<256 byte) MP3 outputs and removes corrupt file', async () => {
  const tmpDir = makeTempDir('amr-aud375-');
  try {
    const failConnect = () => {
      const sock = new EventEmitter();
      sock.write = () => {};
      sock.destroy = () => {};
      setImmediate(() => sock.emit('error', new Error('edge_down')));
      return sock;
    };
    const failFetch = async () => {
      throw new Error('google_down');
    };

    for (const badBytes of [0, 120]) {
      const segId = `trunc-${badBytes}`;
      const outPath = path.join(tmpDir, `${segId}.mp3`);
      await assert.rejects(
        () => synthesizeRussianVoiceover(
          [{ id: segId, text: 'Тест короткого файла' }],
          tmpDir,
          {
            connectFn: failConnect,
            maxEdgeAttempts: 1,
            fetchImpl: failFetch,
            platform: 'win32',
            execFileSyncImpl: (cmd, args) => {
              if (cmd === 'powershell') return '';
              if (cmd === 'ffmpeg') {
                fs.writeFileSync(args[args.length - 1], Buffer.alloc(badBytes, 0x11));
                return '';
              }
              throw new Error(`unexpected cmd: ${cmd}`);
            },
          }
        ),
        /empty\/truncated audio/i
      );
      assert.equal(fs.existsSync(outPath), false, `Corrupt ${badBytes}-byte MP3 must be unlinked`);
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('AUD-374: synthesizeRussianVoiceover rejects Windows DOS device names/illegal chars and breaks retries on deterministic FS errors', async () => {
  const tmpDir = makeTempDir('amr-aud374-');
  try {
    let connectCalls = 0;
    const badIds = ['NUL', 'con', 'PRN', 'AUX', 'COM1', 'LPT9.extra', 'seg<1>', 'seg?1', 'seg*1', 'seg"1', 'seg|1', 'seg\x07', 'seg.'];
    for (const badId of badIds) {
      await assert.rejects(
        () => synthesizeRussianVoiceover(
          [{ id: badId, text: 'Привет' }],
          tmpDir,
          {
            fetchImpl: async () => { throw new Error('clock_down'); },
            connectFn: () => {
              connectCalls += 1;
              throw new Error('should_not_connect');
            },
          }
        ),
        /Invalid voiceover segment id/
      );
    }
    assert.equal(connectCalls, 0, 'Invalid segment IDs must fail fast before Edge connect');

    // Deterministic FS write error (EISDIR when target .mp3 path is an existing directory)
    // must break out of retry loop immediately without 6 retries or Google/WinRT fallbacks
    const blockingDir = path.join(tmpDir, 'dir_collision.mp3');
    fs.mkdirSync(blockingDir, { recursive: true });
    let edgeAttempts = 0;
    let googleCalls = 0;
    let psCalls = 0;
    await assert.rejects(
      () => synthesizeRussianVoiceover(
        [{ id: 'dir_collision', text: 'Привет мир' }],
        tmpDir,
        {
          maxEdgeAttempts: 6,
          platform: 'win32',
          connectFn: () => {
            edgeAttempts += 1;
            return createTrackedEdgeSocket({ audioBytes: 1024 });
          },
          fetchImpl: async (url) => {
            if (String(url).includes('translate.google.com')) googleCalls += 1;
            throw new Error('clock_down');
          },
          execFileSyncImpl: (cmd) => {
            if (cmd === 'powershell') psCalls += 1;
            return '';
          },
        }
      ),
      (err) => err && (err.code === 'EISDIR' || err.code === 'EPERM' || err.code === 'EACCES')
    );
    assert.equal(edgeAttempts, 1, 'Deterministic local FS error must not retry 6 times');
    assert.equal(googleCalls, 0, 'Deterministic local FS error must not fall back to Google TTS');
    assert.equal(psCalls, 0, 'Deterministic local FS error must not fall back to WinRT TTS');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('AUD-377: synthesizeRussianVoiceover honors seg.allowSsmlBreaks=false and fails fast on marker-only segments', async () => {
  const tmpDir = makeTempDir('amr-aud377-');
  try {
    // 1) Per-segment allowSsmlBreaks: false overrides options.allowSsmlBreaks: true
    const res = await synthesizeRussianVoiceover(
      [{ id: 'optout', text: 'Первая фраза | [pause:200ms] <breath/> вторая фраза', allowSsmlBreaks: false }],
      tmpDir,
      {
        allowSsmlBreaks: true,
        fetchImpl: async () => { throw new Error('clock_down'); },
        connectFn: () => createTrackedEdgeSocket({ audioBytes: 1024 }),
        execFileSyncImpl: () => '2.0\n',
      }
    );
    assert.equal(res[0].ttsText.includes('|'), false, 'Pipe pause marker must be stripped when seg.allowSsmlBreaks=false');
    assert.equal(res[0].ttsText.includes('[pause:'), false, 'Pause tag must be stripped when seg.allowSsmlBreaks=false');
    assert.equal(res[0].ttsText.includes('<breath'), false, 'Breath tag must be stripped when seg.allowSsmlBreaks=false');
    assert.match(res[0].ttsText, /Первая фраза,\s*вторая фраза/);

    // 2) Marker-only segments must fail fast without retrying Edge or running fallbacks
    for (const allowSsmlBreaks of [false, true]) {
      let edgeCalls = 0;
      let googleCalls = 0;
      await assert.rejects(
        () => synthesizeRussianVoiceover(
          [{ id: `markers-${allowSsmlBreaks}`, text: '<|sfx:sigh|> | [pause:120ms] <breath/>' }],
          tmpDir,
          {
            allowSsmlBreaks,
            maxEdgeAttempts: 6,
            connectFn: () => {
              edgeCalls += 1;
              return createTrackedEdgeSocket({ audioBytes: 1024 });
            },
            fetchImpl: async (url) => {
              if (String(url).includes('translate.google.com')) googleCalls += 1;
              throw new Error('clock_down');
            },
          }
        ),
        /requires non-empty text/
      );
      assert.equal(edgeCalls, 0, `Marker-only segment (allowSsmlBreaks=${allowSsmlBreaks}) must not invoke Edge`);
      assert.equal(googleCalls, 0, `Marker-only segment (allowSsmlBreaks=${allowSsmlBreaks}) must not invoke Google`);
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('AUD-462: findBrowserExecutable never probes CWD-relative paths when LOCALAPPDATA is empty or relative', () => {
  assert.equal(typeof findBrowserExecutable, 'function');
  if (process.platform !== 'win32') return;

  const tmpDir = makeTempDir('amr-aud462-');
  try {
    const fakeEdgeRel = path.join(tmpDir, 'Microsoft', 'Edge', 'Application', 'msedge.exe');
    fs.mkdirSync(path.dirname(fakeEdgeRel), { recursive: true });
    fs.writeFileSync(fakeEdgeRel, 'fake-binary');

    const moduleUrl = new URL('../scripts/lib/media-runtime.mjs', import.meta.url).href;
    const probeInChild = (envOverrides) => {
      const cleanEnv = {};
      const blockedLowerKeys = new Set([
        'cdp_browser_path',
        'chrome_path',
        'edge_path',
        'programfiles',
        'programfiles(x86)',
        'programw6432',
        'localappdata',
      ]);
      for (const [k, v] of Object.entries(process.env)) {
        if (!blockedLowerKeys.has(k.toLowerCase())) cleanEnv[k] = v;
      }
      const out = execFileSync(
        process.execPath,
        ['-e', `import(${JSON.stringify(moduleUrl)}).then((m) => process.stdout.write(JSON.stringify(m.findBrowserExecutable())))`],
        {
          cwd: tmpDir,
          encoding: 'utf8',
          windowsHide: true,
          timeout: 15000,
          env: {
            ...cleanEnv,
            CDP_BROWSER_PATH: '',
            CHROME_PATH: '',
            EDGE_PATH: '',
            ProgramFiles: path.join(tmpDir, '__nonexistent_pf__'),
            'ProgramFiles(x86)': path.join(tmpDir, '__nonexistent_pf86__'),
            ...envOverrides,
          },
        }
      );
      return JSON.parse(out);
    };

    assert.equal(probeInChild({ LOCALAPPDATA: '' }), null, 'Empty LOCALAPPDATA must not resolve CWD-relative msedge.exe');
    assert.equal(probeInChild({ LOCALAPPDATA: '.' }), null, 'Relative LOCALAPPDATA must not resolve CWD-relative msedge.exe');
    assert.equal(
      probeInChild({ LOCALAPPDATA: tmpDir }),
      fakeEdgeRel,
      'Absolute LOCALAPPDATA must still discover browser executable'
    );
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('AUD-460: createFfmpegPipeController rejects finish() on early code-0 exit during backpressure and records fatalErr on stdin close', async () => {
  const makeBackpressureFf = () => {
    const ff = new EventEmitter();
    ff.pid = 0;
    ff.exitCode = null;
    ff.signalCode = null;
    ff.killed = false;
    ff.stderr = new EventEmitter();
    ff.stdin = new EventEmitter();
    ff.stdin.destroyed = false;
    ff.stdin.writableEnded = false;
    ff.stdin.write = () => false;
    ff.stdin.end = () => { ff.stdin.writableEnded = true; };
    ff.stdin.destroy = () => { ff.stdin.destroyed = true; };
    ff.kill = () => { ff.killed = true; };
    return ff;
  };

  // 1) FFmpeg exits with code 0 while writeFrame is waiting on backpressure
  const ff1 = makeBackpressureFf();
  const ctrl1 = createFfmpegPipeController(ff1, { writeTimeoutMs: 5000, finishTimeoutMs: 5000 });
  const write1 = ctrl1.writeFrame(Buffer.from('frame'));
  queueMicrotask(() => {
    ff1.exitCode = 0;
    ff1.emit('close', 0, null);
  });
  await assert.rejects(() => write1, /FFmpeg exited during write/);
  await assert.rejects(() => ctrl1.finish(), /FFmpeg exited during write/);

  // 2) ff.stdin closes while draining, followed by code-0 exit -> finish() must still reject
  const ff2 = makeBackpressureFf();
  const ctrl2 = createFfmpegPipeController(ff2, { writeTimeoutMs: 5000, finishTimeoutMs: 5000 });
  const write2 = ctrl2.writeFrame(Buffer.from('frame'));
  queueMicrotask(() => {
    ff2.stdin.destroyed = true;
    ff2.stdin.emit('close');
    ff2.exitCode = 0;
    ff2.emit('close', 0, null);
  });
  await assert.rejects(() => write2, /stdin closed while draining/);
  await assert.rejects(() => ctrl2.finish(), /stdin closed while draining/);

  // 3) writeFrame called after stdin already destroyed sets fatalErr so subsequent finish() rejects
  const ff3 = makeBackpressureFf();
  ff3.stdin.destroyed = true;
  const ctrl3 = createFfmpegPipeController(ff3, { finishTimeoutMs: 5000 });
  await assert.rejects(() => ctrl3.writeFrame(Buffer.from('frame')), /stdin closed early/);
  ff3.exitCode = 0;
  ff3.emit('close', 0, null);
  await assert.rejects(() => ctrl3.finish(), /stdin closed early/);
});

test('AUD-459: createFfmpegPipeController.finish() rejects immediately on synchronous ff.stdin.end() error without hanging', async () => {
  for (const finishTimeoutMs of [0, 60000]) {
    const ff = new EventEmitter();
    ff.pid = 0;
    ff.exitCode = null;
    ff.signalCode = null;
    ff.killed = false;
    ff.stderr = new EventEmitter();
    ff.stdin = new EventEmitter();
    ff.stdin.destroyed = false;
    ff.stdin.writableEnded = false;
    ff.stdin.write = () => true;
    ff.stdin.end = () => {
      throw new Error('EPIPE_SYNC_END');
    };
    ff.stdin.destroy = () => { ff.stdin.destroyed = true; };
    ff.kill = () => { ff.killed = true; };

    const ctrl = createFfmpegPipeController(ff, { finishTimeoutMs });
    await assert.rejects(() => ctrl.finish(), /EPIPE_SYNC_END/);
    await assert.rejects(() => ctrl.finish(), /EPIPE_SYNC_END/);
  }
});

test('AUD-461: decodeMonoWavSamples validates RIFF/WAVE header and returns empty array when data chunk is missing', () => {
  // 1) Non-WAV buffer >= 44 bytes must return empty Float32Array
  const garbage = Buffer.alloc(64, 0x5a);
  assert.equal(decodeMonoWavSamples(garbage).length, 0);

  // 2) Truncated RIFF/WAVE with fmt + LIST metadata (>= 44 bytes) and NO data chunk must return empty
  const noData = Buffer.alloc(64);
  noData.write('RIFF', 0, 'ascii');
  noData.writeUInt32LE(56, 4);
  noData.write('WAVE', 8, 'ascii');
  noData.write('fmt ', 12, 'ascii');
  noData.writeUInt32LE(16, 16);
  noData.writeUInt16LE(1, 20);
  noData.writeUInt16LE(1, 22);
  noData.writeUInt32LE(24000, 24);
  noData.writeUInt32LE(48000, 28);
  noData.writeUInt16LE(2, 32);
  noData.writeUInt16LE(16, 34);
  noData.write('LIST', 36, 'ascii');
  noData.writeUInt32LE(20, 40);
  noData.write('INFOTEST_METADATA_20', 44, 'ascii');
  assert.equal(decodeMonoWavSamples(noData).length, 0);

  // 3) Valid RIFF/WAVE with LIST metadata followed by real data chunk decodes only data samples
  const withListAndData = Buffer.alloc(64 + 12);
  noData.copy(withListAndData, 0, 0, 64);
  withListAndData.writeUInt32LE(68, 4);
  withListAndData.write('data', 64, 'ascii');
  withListAndData.writeUInt32LE(4, 68);
  withListAndData.writeInt16LE(16384, 72);
  withListAndData.writeInt16LE(-16384, 74);
  const samples = decodeMonoWavSamples(withListAndData);
  assert.equal(samples.length, 2);
  assert.ok(Math.abs(samples[0] - 0.5) < 0.001);
  assert.ok(Math.abs(samples[1] + 0.5) < 0.001);
});
