import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import test from 'node:test';
import { registerSuiteLifecycle } from './helpers/router-test-env.mjs';
import { pathToFileURL } from 'node:url';

import { runNativeCheckers } from '../skills/deep-stress-auditor/scripts/lib/native-runners.mjs';
import { lintVideoCompositionContent } from '../skills/programmatic-video-studio/scripts/lint-video-composition.mjs';
import { generateMotionScaffoldHtml } from '../skills/programmatic-video-studio/scripts/motion-rig-kit.mjs';
import { createRenderFfmpegPipe, renderVideoComposition, runPreRenderGate } from '../skills/programmatic-video-studio/scripts/render-video.mjs';
import { createSampleStoryboard } from '../skills/programmatic-video-studio/scripts/director-storyboard.mjs';
import { validatePublicRefUrl } from '../skills/ui-ux-design-system/scripts/fetch-web-refs.mjs';
import { buildInstallerCSharpSource } from '../scripts/pack-release.mjs';
import { SandboxSidecarApp } from '../scripts/preview-ui-sandbox.mjs';
import { attachSidecarSecurityMiddleware } from '../sidecars/panel/lib/panel-security.mjs';
import { classifyModelToken } from '../scripts/benchmark-model-routing.mjs';
import { synthesizeRussianVoiceover } from '../scripts/lib/edge-tts-v2.mjs';
import { createFfmpegPipeController as createSharedFfmpegPipeController, killBrowser } from '../scripts/lib/media-runtime.mjs';
import {
  createAtomicChapterStagingPath,
  createFfmpegPipeController as createShowcaseFfmpegPipeController,
  writeChapterCacheMetaAtomic,
} from '../scripts/render-showcase-8m-ru.mjs';

registerSuiteLifecycle(test);

const REPO_ROOT = process.cwd();

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function createFakeFfmpeg({ backpressure = true } = {}) {
  const proc = new EventEmitter();
  proc.pid = 0;
  proc.exitCode = null;
  proc.signalCode = null;
  proc.killed = false;
  proc.stderr = new EventEmitter();
  proc.stdin = new EventEmitter();
  proc.stdin.destroyed = false;
  proc.stdin.writableEnded = false;
  proc.stdin.write = () => !backpressure;
  proc.stdin.end = () => {
    proc.stdin.writableEnded = true;
  };
  proc.stdin.destroy = () => {
    proc.stdin.destroyed = true;
  };
  proc.kill = () => {
    proc.killed = true;
  };
  return proc;
}

function httpRequest(port, method, reqPath, body = null, headers = {}) {
  return new Promise((resolve, reject) => {
    const req = http.request({
      host: '127.0.0.1',
      port,
      method,
      path: reqPath,
      headers,
    }, (res) => {
      const chunks = [];
      res.on('data', (c) => chunks.push(c));
      res.on('end', () => {
        resolve({
          status: res.statusCode,
          headers: res.headers,
          text: Buffer.concat(chunks).toString('utf8'),
        });
      });
    });
    req.on('error', reject);
    if (body !== null && body !== undefined) {
      req.write(body);
    }
    req.end();
  });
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

function createMockEdgeSocket({ fail403 = false, onUpgradeUrl = () => {} } = {}) {
  return (_connectOpts, onConnect) => {
    const sock = new EventEmitter();
    sock.destroyed = false;
    sock.setTimeout = () => {};
    sock.end = () => {
      if (!sock.destroyed) {
        sock.destroyed = true;
        sock.emit('close');
      }
    };
    sock.destroy = () => {
      if (!sock.destroyed) {
        sock.destroyed = true;
        sock.emit('close');
      }
    };
    let upgraded = false;
    let wsWrites = 0;
    sock.write = (chunk) => {
      const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk), 'utf8');
      if (!upgraded) {
        const raw = buf.toString('utf8');
        const reqLine = raw.split('\r\n')[0] || '';
        onUpgradeUrl(reqLine);
        upgraded = true;
        queueMicrotask(() => {
          if (fail403) {
            sock.emit('data', Buffer.from('HTTP/1.1 403 Forbidden\r\nContent-Length: 0\r\n\r\n', 'utf8'));
            sock.destroy();
            return;
          }
          sock.emit('data', Buffer.from('HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\nConnection: Upgrade\r\n\r\n', 'utf8'));
        });
        return true;
      }
      wsWrites += 1;
      // Respond once SSML frame (2nd WS write after speech.config) arrives
      if (wsWrites >= 2) {
        queueMicrotask(() => {
          if (sock.destroyed) return;
          sock.emit('data', buildServerWsFrame(0x2, buildAudioBinaryPayload(1536)));
          sock.emit('data', buildServerWsFrame(0x1, Buffer.from('Path:turn.end\r\n\r\n{}', 'utf8')));
        });
      }
      return true;
    };
    queueMicrotask(() => {
      onConnect?.();
      sock.emit('connect');
    });
    return sock;
  };
}

test('HIGH-44: native-runners python-ast passes -X utf8 and decodes UTF-8 stdin bytes cleanly for Cyrillic paths', async () => {
  const seenCalls = [];
  const cyrillicRel = 'тест_кириллица/сломанный.py';
  const mockExecFile = (bin, args, _opts, cb) => {
    let stdinData = '';
    const child = {
      stdin: {
        on() {},
        end(chunk) { stdinData += String(chunk || ''); },
      },
    };
    seenCalls.push({ bin, args, getStdin: () => stdinData });
    queueMicrotask(() => {
      if (bin === 'python') {
        cb(null, JSON.stringify([{ file: cyrillicRel, line: 1, msg: 'expected :' }]), '');
      } else {
        const err = new Error('ENOENT');
        err.code = 'ENOENT';
        cb(err, '', '');
      }
    });
    return child;
  };

  const mocked = await runNativeCheckers({
    rootDir: REPO_ROOT,
    stack: { languages: ['python'] },
    files: [{ relPath: cyrillicRel, language: 'python', readError: false }],
    execFileImpl: mockExecFile,
  });
  const pyCall = seenCalls.find((c) => c.bin === 'python');
  assert.ok(pyCall, 'Expected python invocation');
  assert.equal(pyCall.args[0], '-X');
  assert.equal(pyCall.args[1], 'utf8');
  assert.ok(pyCall.args.some((a) => String(a).includes('sys.stdin.buffer.read().decode("utf-8"')));
  assert.equal(mocked.findings.length, 1);
  assert.equal(mocked.findings[0].file, cyrillicRel);

  // Live Python check with PYTHONUTF8 explicitly cleared on a real Cyrillic file
  const pyProbe = spawnSync('python', ['--version'], { stdio: 'ignore', windowsHide: true });
  if (pyProbe.status === 0) {
    const tmpDir = makeTempDir('amr-high44-');
    const prevPythonUtf8 = process.env.PYTHONUTF8;
    try {
      const subDir = path.join(tmpDir, 'тест_волна5');
      fs.mkdirSync(subDir, { recursive: true });
      fs.writeFileSync(path.join(subDir, 'сломанный.py'), 'def broken(:\n  pass\n', 'utf8');
      delete process.env.PYTHONUTF8;
      const live = await runNativeCheckers({
        rootDir: tmpDir,
        stack: { languages: ['python'] },
        files: [{ relPath: 'тест_волна5/сломанный.py', language: 'python', readError: false }],
      });
      const syntaxFinding = live.findings.find((f) => f.ruleId === 'PYTHON_SYNTAX_ERROR');
      assert.ok(syntaxFinding, 'Expected live python-ast to detect syntax error in Cyrillic path without PYTHONUTF8');
      assert.equal(syntaxFinding.file, 'тест_волна5/сломанный.py');
    } finally {
      if (prevPythonUtf8 === undefined) delete process.env.PYTHONUTF8;
      else process.env.PYTHONUTF8 = prevPythonUtf8;
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  }
});

test('HIGH-45: FFmpeg pipe controllers reject backpressure deadlocks & EPIPE promptly without hanging', async () => {
  for (const [label, factory] of [
    ['media-runtime', createSharedFfmpegPipeController],
    ['render-video', createRenderFfmpegPipe],
    ['render-showcase-8m-ru', createShowcaseFfmpegPipeController],
  ]) {
    // 1) Crash with EPIPE + close during backpressure
    const ffCrash = createFakeFfmpeg({ backpressure: true });
    const ctrlCrash = factory(ffCrash, { writeTimeoutMs: 5000, finishTimeoutMs: 5000 });
    const writePromise = ctrlCrash.writeFrame(Buffer.from('frame-data'));
    queueMicrotask(() => {
      ffCrash.stderr.emit('data', Buffer.from('broken pipe'));
      ffCrash.stdin.emit('error', Object.assign(new Error('write EPIPE'), { code: 'EPIPE' }));
      ffCrash.exitCode = 1;
      ffCrash.emit('close', 1, null);
    });
    await assert.rejects(writePromise, /EPIPE|broken pipe|failed|exit/i, `${label} must reject on EPIPE during drain`);

    // 2) Drain timeout when FFmpeg stalls indefinitely
    const ffStall = createFakeFfmpeg({ backpressure: true });
    const ctrlStall = factory(ffStall, { writeTimeoutMs: 40, finishTimeoutMs: 100 });
    await assert.rejects(
      ctrlStall.writeFrame(Buffer.from('stalled-frame')),
      /timeout/i,
      `${label} must reject on drain timeout`
    );
    ctrlStall.abort();
  }

  // Verify callers wire explicit timeouts
  const shortsSrc = fs.readFileSync(path.join(REPO_ROOT, 'scripts/render-shorts-ru.mjs'), 'utf8');
  assert.match(shortsSrc, /createFfmpegPipeController\(ff,\s*\{\s*writeTimeoutMs:\s*60000,\s*finishTimeoutMs:\s*180000/);
  const capture8mSrc = fs.readFileSync(path.join(REPO_ROOT, 'scripts/capture-showcase-8m-media.mjs'), 'utf8');
  assert.match(capture8mSrc, /createFfmpegPipeController\(ff,\s*\{\s*writeTimeoutMs:\s*60000,\s*finishTimeoutMs:\s*120000/);
  assert.equal(capture8mSrc.includes("ff.stdin.once('drain'"), false);
});

test('HIGH-46: motion-rig-kit compositions pass strict lint & Pre-Render Gate while arbitrary setTimeout stays blocked', async () => {
  const scaffold = generateMotionScaffoldHtml({ archetype: 'ui-spotlight', title: 'Wave 5 Gate Check' });
  const strictLint = lintVideoCompositionContent(scaffold.html, 'ui-spotlight.html', { strict: true });
  const timerErrors = strictLint.findings.filter((f) => f.ruleId === 'async-timer-in-render');
  assert.equal(timerErrors.length, 0, `Expected 0 async-timer-in-render errors in strict mode, got: ${JSON.stringify(timerErrors)}`);

  const tmpDir = makeTempDir('amr-high46-');
  try {
    const htmlPath = path.join(tmpDir, 'ui-spotlight.html');
    fs.writeFileSync(htmlPath, scaffold.html, 'utf8');
    const gate = await runPreRenderGate({
      htmlPath,
      htmlContent: scaffold.html,
      format: '16:9',
      durationSec: 6,
      strictLint: true,
      mute: true,
      browserExe: '',
    });
    assert.equal(gate.ok, true, `Expected Pre-Render Gate to pass for motion-rig-kit scaffold, got: ${JSON.stringify(gate)}`);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }

  // Arbitrary setTimeout MUST still be rejected in strict mode
  const badHtml = '<div data-composition-id="bad" data-duration="4"></div><script>setTimeout(() => console.log(1), 500);</script>';
  const badLint = lintVideoCompositionContent(badHtml, 'bad.html', { strict: true });
  assert.ok(badLint.findings.some((f) => f.ruleId === 'async-timer-in-render'), 'Arbitrary setTimeout must still fail strict lint');
});

test('HIGH-47: validatePublicRefUrl allows public fc*/fd* domains while still blocking IPv6 ULA/link-local', () => {
  for (const url of ['https://fdroid.org/en/', 'https://fda.gov/safety', 'https://fcenter.ru/']) {
    const res = validatePublicRefUrl(url);
    assert.equal(res.ok, true, `Public domain ${url} must not be blocked as SSRF: ${JSON.stringify(res)}`);
  }
  for (const blocked of ['http://[fc00::1]/', 'http://[fd12:3456::1]/', 'http://[fe80::1]/']) {
    const res = validatePublicRefUrl(blocked);
    assert.equal(res.ok, false, `Private IPv6 ${blocked} must stay blocked`);
    assert.equal(res.reason, 'ssrf_private_host');
  }
});

test('HIGH-48: renderVideoComposition injects <base href> pointing to source storyboard directory for JSON inputs', async () => {
  const tmpDir = makeTempDir('amr-high48-');
  try {
    const sb = createSampleStoryboard();
    const sbPath = path.join(tmpDir, 'demo-storyboard.json');
    fs.writeFileSync(sbPath, JSON.stringify(sb, null, 2), 'utf8');

    const res = await renderVideoComposition({
      inputPath: sbPath,
      format: '16:9',
      mute: true,
      browserExe: '',
    });
    assert.equal(res.ok, false);
    assert.equal(res.error, 'headless_browser_unavailable');
    assert.equal(res.gate?.ok, true, 'Compiled storyboard HTML must pass Pre-Render Gate');

    const renderSrc = fs.readFileSync(path.join(REPO_ROOT, 'skills/programmatic-video-studio/scripts/render-video.mjs'), 'utf8');
    assert.match(renderSrc, /new URL\('\.\/', pathToFileURL\(absInput\)\)\.href/);
    assert.match(renderSrc, /<base href="\$\{baseHref\}">/);
    assert.equal(new URL('./', pathToFileURL(sbPath)).href.endsWith('/'), true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('HIGH-49: all 7 Chromium CDP scripts drain stderr/stdout after handshake and guard Win32 taskkill', () => {
  const filesToCheck = [
    'scripts/capture-live-media.mjs',
    'scripts/capture-showcase-8m-media.mjs',
    'scripts/render-shorts-ru.mjs',
    'scripts/render-showcase-8m-ru.mjs',
    'skills/programmatic-video-studio/scripts/render-video.mjs',
    'skills/programmatic-video-studio/scripts/inspect-video-keyframes.mjs',
    'skills/ui-ux-design-system/scripts/audit-ui.mjs',
  ];
  for (const rel of filesToCheck) {
    const src = fs.readFileSync(path.join(REPO_ROOT, rel), 'utf8');
    assert.match(src, /proc\.stderr\?\.resume\(\)/, `${rel} must drain proc.stderr after CDP handshake`);
  }
  const renderVideoSrc = fs.readFileSync(path.join(REPO_ROOT, 'skills/programmatic-video-studio/scripts/render-video.mjs'), 'utf8');
  assert.match(renderVideoSrc, /taskkill/);
  const inspectSrc = fs.readFileSync(path.join(REPO_ROOT, 'skills/programmatic-video-studio/scripts/inspect-video-keyframes.mjs'), 'utf8');
  assert.match(inspectSrc, /taskkill/);

  // killBrowser must NOT attempt to kill an already exited child process
  let killCalled = false;
  killBrowser({
    pid: 999999999,
    exitCode: 0,
    signalCode: null,
    killed: false,
    kill() { killCalled = true; },
  });
  assert.equal(killCalled, false, 'killBrowser must skip kill on already exited process');
});

test('HIGH-50: FindNodeExecutable in pack-release.mjs skips early return on broken major==0 and prefers major>0 fallback', () => {
  const cs = buildInstallerCSharpSource({
    version: '4.12.2',
    payloadBase64: 'UEsFBgAAAAAAAAAAAAAAAAAAAAAAAA==',
    payloadSha256: '0'.repeat(64),
  });
  assert.equal(
    cs.includes('if (major >= 22 || (major == 0 && string.IsNullOrEmpty(fallbackNode)))'),
    false,
    'Broken major==0 early-return branch must be removed'
  );
  assert.ok(cs.includes('if (major >= 22)'), 'Must only short-circuit on Node v22+');
  assert.ok(
    cs.includes('string.IsNullOrEmpty(fallbackNode) || (fallbackMajor == 0 && major > 0)'),
    'Must prefer working major>0 fallback over broken major==0 candidate'
  );
});

test('HIGH-51 & HIGH-52: SandboxSidecarApp merges GET query params, preserves HTTP error status, and survives headersSent/destroy', async () => {
  const app = new SandboxSidecarApp(0);
  let capturedQueryPayload = null;
  app.api('/api/test-query', async (data) => {
    capturedQueryPayload = data;
    return { ok: true, received: data };
  }, 'GET');
  app.api('/api/test-forbidden', async () => ({
    ok: false,
    status: 403,
    error: 'Forbidden origin',
  }), 'GET');
  app.api('/api/test-post', async (data) => ({
    ok: true,
    echo: data,
  }), 'POST');
  app.api('/api/test-crash', async () => {
    throw new Error('boom');
  }, 'GET');

  await app.run();
  const testToken = 'wave5-test-token';
  attachSidecarSecurityMiddleware(app.server, { expectedToken: testToken, maxBodyBytes: 1024 });
  const port = app.port;
  assert.ok(port > 0);
  const authHeaders = {
    'x-sidecar-token': testToken,
    Origin: `http://127.0.0.1:${port}`,
  };
  try {
    // 1) GET query params merged into data (excluding token & __proto__)
    const qRes = await httpRequest(port, 'GET', '/api/test-query?rootDir=C%3A%5Crepo&maxNodes=50&token=secret&__proto__=bad', null, authHeaders);
    assert.equal(qRes.status, 200);
    const qJson = JSON.parse(qRes.text);
    assert.equal(qJson.received.rootDir, 'C:\\repo');
    assert.equal(qJson.received.maxNodes, '50');
    assert.equal('token' in capturedQueryPayload, false);
    assert.equal(Object.prototype.hasOwnProperty.call(capturedQueryPayload, '__proto__'), false);

    // 2) Non-envelope JSON error preserves HTTP 403 status
    const fRes = await httpRequest(port, 'GET', '/api/test-forbidden', null, authHeaders);
    assert.equal(fRes.status, 403);
    assert.equal(JSON.parse(fRes.text).error, 'Forbidden origin');

    // 3) Unhandled throw returns 500 without crashing server
    const cRes = await httpRequest(port, 'GET', '/api/test-crash', null, authHeaders);
    assert.equal(cRes.status, 500);
    assert.equal(JSON.parse(cRes.text).error, 'boom');

    // 4) Invalid JSON rejected by attachSidecarSecurityMiddleware (400) does NOT trigger ERR_HTTP_HEADERS_SENT
    const badJsonRes = await httpRequest(port, 'POST', '/api/test-post', '{broken-json', {
      ...authHeaders,
      'Content-Type': 'application/json',
    });
    assert.equal(badJsonRes.status, 400);

    // 5) Oversized chunked POST rejected mid-stream with 413 + req.destroy() does NOT crash SandboxSidecarApp
    const bigPayload = JSON.stringify({ data: 'x'.repeat(2048) });
    const bigRes = await httpRequest(port, 'POST', '/api/test-post', bigPayload, {
      ...authHeaders,
      'Content-Type': 'application/json',
      'Transfer-Encoding': 'chunked',
    });
    assert.equal(bigRes.status, 413);

    // Confirm server still responds normally afterwards
    const afterRes = await httpRequest(port, 'GET', '/api/test-query?ok=1', null, authHeaders);
    assert.equal(afterRes.status, 200);
  } finally {
    await new Promise((resolve) => app.server.close(resolve));
  }
});

test('HIGH-53: classifyModelToken classifies Russian "Сверхвысокий" as tier 5 instead of tier 4', () => {
  const neonXHigh = classifyModelToken('Neon · Сверхвысокий');
  assert.equal(neonXHigh.tier, 5);
  assert.equal(neonXHigh.upperTier, 5);

  const orchXHigh = classifyModelToken('Orchestrator (Neon · Сверхвысокий)');
  assert.equal(orchXHigh.tier, 5);
  assert.equal(orchXHigh.upperTier, 5);

  const neonHigh = classifyModelToken('Neon · Высокий');
  assert.equal(neonHigh.tier, 4);
  assert.equal(neonHigh.upperTier, 4);

  const neonRange = classifyModelToken('Neon · Высокий/Сверхвысокий');
  assert.equal(neonRange.tier, 4);
  assert.equal(neonRange.upperTier, 5);
});

test('HIGH-54: synthesizeRussianVoiceover advances clockOffsetSec over >5min batches and refreshes offset on 403', async () => {
  const tmpDir = makeTempDir('amr-high54-');
  const realDateNow = Date.now;
  let fakeNowMs = 1_750_000_000_000;
  let serverFetchCalls = 0;
  let serverDriftSec = 10;
  const seenGecs = [];
  let attemptNum = 0;

  Date.now = () => fakeNowMs;
  try {
    const fetchImpl = async () => {
      serverFetchCalls += 1;
      const dateStr = new Date((Math.floor(fakeNowMs / 1000) + serverDriftSec) * 1000).toUTCString();
      return {
        ok: true,
        status: 200,
        headers: { get: (k) => (String(k).toLowerCase() === 'date' ? dateStr : null) },
      };
    };

    const connectFn = (opts, cb) => {
      attemptNum += 1;
      // On 2nd segment's first attempt, advance clock >360s and simulate 403 so offset refreshes
      const shouldFail403 = attemptNum === 2;
      if (attemptNum === 2) {
        serverDriftSec = 620;
      }
      const mockFactory = createMockEdgeSocket({
        fail403: shouldFail403,
        onUpgradeUrl: (line) => {
          const m = /Sec-MS-GEC=([A-F0-9]+)/i.exec(line);
          if (m) seenGecs.push(m[1]);
          if (attemptNum === 1) {
            // Advance wall clock by 360 seconds before segment 2
            fakeNowMs += 360_000;
          }
        },
      });
      return mockFactory(opts, cb);
    };

    const res = await synthesizeRussianVoiceover(
      [
        { id: 's01', text: 'Первый сегмент озвучки' },
        { id: 's02', text: 'Второй сегмент озвучки' },
      ],
      tmpDir,
      { fetchImpl, connectFn, maxEdgeAttempts: 3 }
    );

    assert.equal(res.length, 2);
    assert.equal(seenGecs.length, 3, 'Expected 1st seg + 2nd seg 403 + 2nd seg retry');
    assert.notEqual(seenGecs[0], seenGecs[1], 'Sec-MS-GEC must advance after +360s instead of freezing');
    assert.notEqual(seenGecs[1], seenGecs[2], 'Sec-MS-GEC must update after 403 server time refresh');
    assert.ok(serverFetchCalls >= 2, `Expected server clock refresh on 403, got ${serverFetchCalls} fetches`);
  } finally {
    Date.now = realDateNow;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('HIGH-55: render-showcase-8m-ru stages chapter MP4 and cache meta atomically without leaving .tmp artifacts', () => {
  const tmpDir = makeTempDir('amr-high55-');
  try {
    const outMp4 = path.join(tmpDir, 'ch01.mp4');
    const stageA = createAtomicChapterStagingPath(outMp4);
    const stageB = createAtomicChapterStagingPath(outMp4);
    assert.ok(stageA.startsWith(`${outMp4}.tmp-${process.pid}-`));
    assert.ok(stageA.endsWith('.mp4'));
    assert.notEqual(stageA, stageB);

    const metaPath = path.join(tmpDir, 'ch01.mp4.cache.json');
    writeChapterCacheMetaAtomic(metaPath, { cacheKey: 'k-v1', chapterId: 'ch01' });
    assert.equal(JSON.parse(fs.readFileSync(metaPath, 'utf8')).cacheKey, 'k-v1');
    const leftovers = fs.readdirSync(tmpDir).filter((n) => n.includes('.tmp-'));
    assert.equal(leftovers.length, 0, 'No temporary files should remain after atomic meta write');

    const src = fs.readFileSync(path.join(REPO_ROOT, 'scripts/render-showcase-8m-ru.mjs'), 'utf8');
    assert.match(src, /fs\.renameSync\(tmpMp4Path,\s*outMp4Path\)/);
    assert.match(src, /if \(fs\.existsSync\(tmpMp4Path\)\) fs\.unlinkSync\(tmpMp4Path\)/);
    assert.match(src, /if \(fs\.existsSync\(cacheMetaPath\)\) fs\.unlinkSync\(cacheMetaPath\)/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
