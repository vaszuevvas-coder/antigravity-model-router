import test from 'node:test';
import { registerSuiteLifecycle } from './helpers/router-test-env.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';

import {
  launchBrowserCdp,
  runContour5LiveGpu,
  runContour6LiveCdp,
  runMegaDiagnostic,
} from '../scripts/run-mega-diagnostic.mjs';

registerSuiteLifecycle(test);

const FAKE_CDP_BROWSER_SCRIPT = `
const http = require('node:http');
const crypto = require('node:crypto');

function writeAll(stream, totalBytes) {
  return new Promise((resolve, reject) => {
    const chunk = Buffer.alloc(8192, 0x78);
    let written = 0;
    const onError = (err) => reject(err);
    stream.once('error', onError);
    function pump() {
      while (written < totalBytes) {
        const remaining = totalBytes - written;
        const slice = remaining >= chunk.length ? chunk : chunk.subarray(0, remaining);
        written += slice.length;
        if (!stream.write(slice)) {
          stream.once('drain', pump);
          return;
        }
      }
      stream.off('error', onError);
      resolve(written);
    }
    pump();
  });
}

function sendWsText(socket, text) {
  const payload = Buffer.from(text, 'utf8');
  let header;
  if (payload.length < 126) {
    header = Buffer.from([0x81, payload.length]);
  } else if (payload.length < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x81;
    header[1] = 126;
    header.writeUInt16BE(payload.length, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x81;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(payload.length), 2);
  }
  socket.write(Buffer.concat([header, payload]));
}

const server = http.createServer((req, res) => {
  if (req.url === '/json/list') {
    const port = server.address().port;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify([
      { type: 'page', webSocketDebuggerUrl: 'ws://127.0.0.1:' + port + '/devtools/page/1' },
    ]));
    return;
  }
  res.writeHead(404);
  res.end('not found');
});

server.on('upgrade', (req, socket) => {
  const key = req.headers['sec-websocket-key'];
  const accept = crypto
    .createHash('sha1')
    .update(String(key) + '258EAFA5-E914-47DA-95CA-C5AB0DC85B11')
    .digest('base64');
  socket.write(
    'HTTP/1.1 101 Switching Protocols\\r\\n' +
    'Upgrade: websocket\\r\\n' +
    'Connection: Upgrade\\r\\n' +
    'Sec-WebSocket-Accept: ' + accept + '\\r\\n\\r\\n'
  );

  let buf = Buffer.alloc(0);
  socket.on('data', async (chunk) => {
    buf = Buffer.concat([buf, chunk]);
    while (buf.length >= 2) {
      const opcode = buf[0] & 0x0f;
      const masked = (buf[1] & 0x80) !== 0;
      let len = buf[1] & 0x7f;
      let offset = 2;
      if (len === 126) {
        if (buf.length < 4) return;
        len = buf.readUInt16BE(2);
        offset = 4;
      } else if (len === 127) {
        if (buf.length < 10) return;
        len = Number(buf.readBigUInt64BE(2));
        offset = 10;
      }
      const maskLen = masked ? 4 : 0;
      if (buf.length < offset + maskLen + len) return;
      const mask = masked ? buf.subarray(offset, offset + 4) : null;
      const dataStart = offset + maskLen;
      const payload = Buffer.from(buf.subarray(dataStart, dataStart + len));
      buf = buf.subarray(dataStart + len);
      if (mask) {
        for (let i = 0; i < payload.length; i++) payload[i] ^= mask[i & 3];
      }
      if (opcode === 8) {
        socket.end();
        return;
      }
      if (opcode !== 1) continue;
      const msg = JSON.parse(payload.toString('utf8'));
      if (msg.method === 'Test.floodPipes') {
        const targetBytes = 512 * 1024;
        const [stderrBytes, stdoutBytes] = await Promise.all([
          writeAll(process.stderr, targetBytes),
          writeAll(process.stdout, targetBytes),
        ]);
        sendWsText(socket, JSON.stringify({
          id: msg.id,
          result: { ok: true, stderrBytes, stdoutBytes },
        }));
      } else {
        sendWsText(socket, JSON.stringify({ id: msg.id, result: {} }));
      }
    }
  });
});

server.listen(0, '127.0.0.1', () => {
  const port = server.address().port;
  process.stderr.write('DevTools listening on ws://127.0.0.1:' + port + '/devtools/browser/test\\n');
});
`;

test('AUD-976: launchBrowserCdp resumes stdout and stderr after port discovery so heavy logging never deadlocks CDP', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'amr-wave5-cdp-'));
  let cdp = null;
  try {
    const spawnFn = (_exe, _args, spawnOpts) =>
      spawn(process.execPath, ['-e', FAKE_CDP_BROWSER_SCRIPT], spawnOpts);

    cdp = await launchBrowserCdp('fake-chromium', path.join(tmpDir, 'profile'), { spawnFn });

    assert.equal(
      cdp.proc.stderr.readableFlowing,
      true,
      'stderr pipe must remain in flowing mode after CDP port discovery'
    );
    assert.equal(
      cdp.proc.stdout.readableFlowing,
      true,
      'stdout pipe must remain in flowing mode after CDP port discovery'
    );

    const res = await cdp.send('Test.floodPipes', {}, 4000);
    assert.equal(res.ok, true);
    assert.equal(res.stderrBytes, 512 * 1024);
    assert.equal(res.stdoutBytes, 512 * 1024);
  } finally {
    try { cdp?.close?.(); } catch {}
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  }
});

test('AUD-977: runContour5LiveGpu converts thrown GPU/CPU errors into structured failure and still runs cleanup', async () => {
  let cpuShutdownCalls = 0;
  let ollamaDestroyCalls = 0;

  const earlyErrRes = await runContour5LiveGpu({
    gpuMod: {
      getGpuStatusSnapshot: async () => {
        throw new Error('GPU probe exploded');
      },
      embedTexts: async () => ({ ok: true, embeddings: [[1]] }),
      peekWarmSemanticSkills: async () => ({ semanticSkills: [] }),
      distillText: async () => ({ ok: true, summary: 'ok' }),
      destroyOllamaKeepAliveAgents: () => { ollamaDestroyCalls += 1; },
    },
    cpuMod: {
      runCpuBatch: async () => [],
      shutdownCpuPool: async () => { cpuShutdownCalls += 1; },
    },
  });

  assert.equal(earlyErrRes.ok, false);
  assert.equal(earlyErrRes.error, 'GPU probe exploded');
  assert.equal(typeof earlyErrRes.elapsedMs, 'number');
  assert.equal(cpuShutdownCalls, 1);
  assert.equal(ollamaDestroyCalls, 1);

  const lateErrRes = await runContour5LiveGpu({
    gpuMod: {
      getGpuStatusSnapshot: async () => ({
        ollama: { running: true },
        hardware: { name: 'RTX 5090', usedMb: 1200, totalMb: 16384 },
        config: { gpuChatModel: 'qwen', gpuEmbedModel: 'embed' },
      }),
      embedTexts: async () => ({ ok: true, embeddings: [[0.1, 0.2]] }),
      peekWarmSemanticSkills: async () => ({ semanticSkills: [] }),
      distillText: async () => ({ ok: true, summary: 'root cause found' }),
      destroyOllamaKeepAliveAgents: () => { ollamaDestroyCalls += 1; },
    },
    cpuMod: {
      runCpuBatch: async () => {
        throw new Error('CPU worker pool crashed');
      },
      shutdownCpuPool: async () => { cpuShutdownCalls += 1; },
    },
  });

  assert.equal(lateErrRes.ok, false);
  assert.equal(lateErrRes.error, 'CPU worker pool crashed');
  assert.equal(lateErrRes.gpuName, 'RTX 5090');
  assert.equal(cpuShutdownCalls, 2);
  assert.equal(ollamaDestroyCalls, 2);
});

test('AUD-977: runContour6LiveCdp guards against null or port-0 sidecar panel and restores env', async () => {
  const prevStatePath = process.env.TUNNEL_TEST_STATE_PATH;
  const sentinelStatePath = path.join(os.tmpdir(), 'amr-wave5-sentinel-state.json');
  process.env.TUNNEL_TEST_STATE_PATH = sentinelStatePath;

  try {
    let launchCalled = false;
    const nullRes = await runContour6LiveCdp('', {
      findBrowserExecutable: () => 'fake-chromium',
      startSidecarPanel: async () => null,
      launchBrowserCdp: async () => {
        launchCalled = true;
        throw new Error('should not launch browser when sidecar is null');
      },
      gpuSharedMod: { destroyOllamaKeepAliveAgents: () => {} },
      cpuMod: { shutdownCpuPool: async () => {} },
    });

    assert.equal(nullRes.ok, false);
    assert.match(nullRes.error, /valid loopback port/i);
    assert.deepEqual(nullRes.runtimeErrors, []);
    assert.deepEqual(nullRes.httpErrors, []);
    assert.equal(launchCalled, false);
    assert.equal(process.env.TUNNEL_TEST_STATE_PATH, sentinelStatePath);

    let appClosed = false;
    const zeroPortRes = await runContour6LiveCdp('', {
      findBrowserExecutable: () => 'fake-chromium',
      startSidecarPanel: async () => ({
        port: 0,
        close: async () => { appClosed = true; },
      }),
      launchBrowserCdp: async () => {
        launchCalled = true;
        throw new Error('should not launch browser when sidecar port is 0');
      },
      gpuSharedMod: { destroyOllamaKeepAliveAgents: () => {} },
      cpuMod: { shutdownCpuPool: async () => {} },
    });

    assert.equal(zeroPortRes.ok, false);
    assert.match(zeroPortRes.error, /valid loopback port/i);
    assert.equal(appClosed, true);
    assert.equal(launchCalled, false);
    assert.equal(process.env.TUNNEL_TEST_STATE_PATH, sentinelStatePath);
  } finally {
    if (prevStatePath === undefined) delete process.env.TUNNEL_TEST_STATE_PATH;
    else process.env.TUNNEL_TEST_STATE_PATH = prevStatePath;
  }
});

test('AUD-977: runContour6LiveCdp catches hydration timeout while preserving runtimeErrors, httpErrors and cleanup', async () => {
  let cdpClosed = false;
  let appClosed = false;
  let cpuShutdown = false;
  let ollamaDestroyed = false;

  const res = await runContour6LiveCdp('', {
    findBrowserExecutable: () => 'fake-chromium',
    startSidecarPanel: async () => ({
      port: 43210,
      close: async () => { appClosed = true; },
    }),
    launchBrowserCdp: async () => ({
      runtimeErrors: ['TypeError: ui boom'],
      httpErrors: ['500 http://127.0.0.1:43210/api/state'],
      send: async () => ({}),
      waitForEvent: () => Promise.resolve({}),
      evaluate: async () => {
        throw new Error('Panel UI hydration timeout');
      },
      close: () => { cdpClosed = true; },
    }),
    gpuSharedMod: { destroyOllamaKeepAliveAgents: () => { ollamaDestroyed = true; } },
    cpuMod: { shutdownCpuPool: async () => { cpuShutdown = true; } },
  });

  assert.equal(res.ok, false);
  assert.equal(res.error, 'Panel UI hydration timeout');
  assert.deepEqual(res.runtimeErrors, ['TypeError: ui boom']);
  assert.deepEqual(res.httpErrors, ['500 http://127.0.0.1:43210/api/state']);
  assert.deepEqual(res.screenshots, []);
  assert.equal(cdpClosed, true);
  assert.equal(appClosed, true);
  assert.equal(cpuShutdown, true);
  assert.equal(ollamaDestroyed, true);
});

test('AUD-977: runMegaDiagnostic preserves Contours 1-4 and still executes Contour 6 when Contour 5 throws', async () => {
  let contour6Called = false;

  const report = await runMegaDiagnostic({
    liveGpu: true,
    liveCdp: true,
    buildPanelUi: () => ({ ok: true }),
    runNodeStep: async (label) => {
      if (label === 'audit-ui') {
        return { ok: true, elapsedMs: 5, stdout: JSON.stringify({ ok: true, averageScore: 20 }), stderr: '' };
      }
      if (label === 'webapp-dogfood') {
        return { ok: true, elapsedMs: 5, stdout: JSON.stringify({ ok: true, issues: [] }), stderr: '' };
      }
      if (label === 'deep-stress-auditor') {
        return {
          ok: true,
          elapsedMs: 10,
          stdout: JSON.stringify({ status: 'PASSED', summary: { CRITICAL: 0, HIGH: 0, MEDIUM: 0 }, findings: [] }),
          stderr: '',
        };
      }
      if (label === 'full-test-suite') {
        return { ok: true, elapsedMs: 15, stdout: '# pass 42\n# fail 0\n', stderr: '' };
      }
      return { ok: true, elapsedMs: 5, stdout: 'ok', stderr: '' };
    },
    runContour5: async () => {
      throw new Error('Contour 5 fatal crash');
    },
    runContour6: async () => {
      contour6Called = true;
      throw new Error('Panel UI hydration timeout');
    },
  });

  assert.equal(report.ok, false);
  assert.equal(contour6Called, true, 'Contour 6 must still run even if Contour 5 throws');
  assert.equal(report.contours.length, 6);
  assert.deepEqual(
    report.contours.map((c) => c.id),
    [
      'contour_1_hygiene',
      'contour_2_stress_fuzz',
      'contour_3_missions_m1_m8',
      'contour_4_regression',
      'contour_5_live_gpu',
      'contour_6_live_cdp',
    ]
  );

  for (const c of report.contours.slice(0, 4)) {
    assert.equal(c.ok, true, `${c.id} must remain preserved with ok: true`);
  }

  const c5 = report.contours[4];
  assert.equal(c5.ok, false);
  assert.equal(c5.error, 'Contour 5 fatal crash');
  assert.equal(typeof c5.elapsedMs, 'number');

  const c6 = report.contours[5];
  assert.equal(c6.ok, false);
  assert.equal(c6.error, 'Panel UI hydration timeout');
  assert.equal(typeof c6.elapsedMs, 'number');
  assert.deepEqual(c6.runtimeErrors, []);
  assert.deepEqual(c6.httpErrors, []);
});
