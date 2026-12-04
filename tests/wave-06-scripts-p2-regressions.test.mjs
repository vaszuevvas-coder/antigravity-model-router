import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { makeTempDir, registerSuiteLifecycle } from './helpers/router-test-env.mjs';
import { SandboxSidecarApp } from '../scripts/preview-ui-sandbox.mjs';
import { startSidecarPanel } from '../sidecars/panel/server.mjs';

registerSuiteLifecycle(test);

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const SANDBOX_MODULE_URL = pathToFileURL(path.join(REPO_ROOT, 'scripts', 'preview-ui-sandbox.mjs')).href;

function httpRequest(port, method, reqPath, body = null, headers = {}) {
  return new Promise((resolve, reject) => {
    const reqHeaders = { ...headers };
    if (
      body !== null &&
      body !== undefined &&
      !Object.keys(reqHeaders).some((k) => k.toLowerCase() === 'content-length' || k.toLowerCase() === 'transfer-encoding')
    ) {
      reqHeaders['Content-Length'] = Buffer.byteLength(body);
    }
    const req = http.request({
      host: '127.0.0.1',
      port,
      method,
      path: reqPath,
      headers: reqHeaders,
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

test('AUD-887: SandboxSidecarApp validates port range, rejects coercive primitives, and guards invalid SANDBOX_PORT', () => {
  // Invalid constructor ports must fall back to valid default (4319 when SANDBOX_PORT is unset)
  const invalidPorts = [70000, -1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, null, '', '   ', false, true, 'abc', '70000', '-5', {}, []];
  for (const bad of invalidPorts) {
    const app = new SandboxSidecarApp(bad);
    assert.ok(
      Number.isInteger(app._listenPort) && app._listenPort >= 1 && app._listenPort <= 65535,
      `Expected valid fallback port for ${JSON.stringify(bad)}, got ${app._listenPort}`
    );
  }

  // Valid explicit ports including ephemeral 0 and upper bound 65535 are preserved
  assert.equal(new SandboxSidecarApp(0)._listenPort, 0);
  assert.equal(new SandboxSidecarApp('0')._listenPort, 0);
  assert.equal(new SandboxSidecarApp(65535)._listenPort, 65535);
  assert.equal(new SandboxSidecarApp(' 4325 ')._listenPort, 4325);

  // Invalid SANDBOX_PORT env values must fall back to literal 4319 without crashing server.listen
  for (const envPort of ['abc', '-1', '70000', '1.5', '   ']) {
    const out = execFileSync(
      process.execPath,
      [
        '--input-type=module',
        '-e',
        `import { SandboxSidecarApp } from ${JSON.stringify(SANDBOX_MODULE_URL)};`
        + `const a = new SandboxSidecarApp(); const b = new SandboxSidecarApp(70000);`
        + `console.log(JSON.stringify({ a: a._listenPort, b: b._listenPort }));`,
      ],
      {
        encoding: 'utf8',
        env: { ...process.env, SANDBOX_PORT: envPort },
        windowsHide: true,
      }
    );
    const parsed = JSON.parse(out.trim());
    assert.equal(parsed.a, 4319, `SANDBOX_PORT=${envPort} should fall back to 4319`);
    assert.equal(parsed.b, 4319, `Invalid arg with SANDBOX_PORT=${envPort} should fall back to 4319`);
  }

  // Valid SANDBOX_PORT env value is respected
  const validEnvOut = execFileSync(
    process.execPath,
    [
      '--input-type=module',
      '-e',
      `import { SandboxSidecarApp } from ${JSON.stringify(SANDBOX_MODULE_URL)};`
      + `console.log(new SandboxSidecarApp()._listenPort);`,
    ],
    {
      encoding: 'utf8',
      env: { ...process.env, SANDBOX_PORT: '4325' },
      windowsHide: true,
    }
  );
  assert.equal(Number(validEnvOut.trim()), 4325);
});

test('AUD-891: SandboxSidecarApp returns 405 JSON with Allow header on wrong HTTP method for registered API route', async () => {
  const app = new SandboxSidecarApp(0);
  app.api('/api/update', async () => ({ ok: true }), 'POST');
  app.api('/api/state', async () => ({ ok: true }), 'GET');
  await app.run();

  try {
    const res1 = await httpRequest(app.port, 'GET', '/api/update');
    assert.equal(res1.status, 405);
    assert.match(String(res1.headers['content-type'] || ''), /^application\/json/i);
    assert.equal(res1.headers.allow, 'POST');
    assert.deepEqual(JSON.parse(res1.text), { ok: false, error: 'Method Not Allowed' });

    const res2 = await httpRequest(app.port, 'DELETE', '/api/state');
    assert.equal(res2.status, 405);
    assert.match(String(res2.headers['content-type'] || ''), /^application\/json/i);
    assert.equal(res2.headers.allow, 'GET');
    assert.deepEqual(JSON.parse(res2.text), { ok: false, error: 'Method Not Allowed' });

    // Unregistered routes continue to return 404
    const res404 = await httpRequest(app.port, 'GET', '/api/nonexistent');
    assert.equal(res404.status, 404);
  } finally {
    await app.close();
  }
});

test('AUD-889: SandboxSidecarApp rejects malformed and non-object JSON bodies with 400 without invoking handler', async () => {
  const app = new SandboxSidecarApp(0);
  let handlerCalls = 0;
  app.api('/api/echo', async (data) => {
    handlerCalls += 1;
    return { ok: true, data };
  }, 'POST');
  app.api('/api/item', async (data) => {
    handlerCalls += 1;
    return { ok: true, data };
  }, 'DELETE');
  await app.run();

  try {
    for (const [method, reqPath, rawBody] of [
      ['POST', '/api/echo', '{broken'],
      ['DELETE', '/api/item', '{broken'],
      ['POST', '/api/echo', '[1, 2, 3]'],
      ['POST', '/api/echo', '123'],
      ['POST', '/api/echo', '"hello"'],
      ['POST', '/api/echo', 'null'],
      ['POST', '/api/echo', 'true'],
    ]) {
      const res = await httpRequest(app.port, method, reqPath, rawBody, {
        'Content-Type': 'application/json',
      });
      assert.equal(res.status, 400, `Expected 400 for ${method} ${reqPath} body=${rawBody}`);
      assert.match(String(res.headers['content-type'] || ''), /^application\/json/i);
      assert.deepEqual(JSON.parse(res.text), { ok: false, error: 'Invalid JSON payload' });
    }
    assert.equal(handlerCalls, 0, 'Handler must never execute on malformed or non-object JSON');

    // Empty body and valid JSON object still succeed
    const emptyRes = await httpRequest(app.port, 'POST', '/api/echo', '');
    assert.equal(emptyRes.status, 200);
    assert.equal(handlerCalls, 1);

    const validRes = await httpRequest(app.port, 'POST', '/api/echo', JSON.stringify({ hello: 'world' }), {
      'Content-Type': 'application/json',
    });
    assert.equal(validRes.status, 200);
    assert.deepEqual(JSON.parse(validRes.text), { ok: true, data: { hello: 'world' } });
    assert.equal(handlerCalls, 2);
  } finally {
    await app.close();
  }
});

test('AUD-890: SandboxSidecarApp strips query token case-insensitively while preserving JSON body token and blocking proto keys', async () => {
  const app = new SandboxSidecarApp(0);
  let captured = null;
  app.api('/api/project-graph/open-window', async (data) => {
    captured = data;
    return { ok: true, data };
  }, 'POST');
  app.api('/api/state', async (data) => {
    captured = data;
    return { ok: true, data };
  }, 'GET');
  await app.run();

  try {
    // Query param ?Token= / ?TOKEN= / ?token= must all be stripped
    const getRes = await httpRequest(
      app.port,
      'GET',
      '/api/state?Token=secret1&TOKEN=secret2&token=secret3&__proto__=bad&constructor=bad&prototype=bad&focus=core%2Findex.mjs'
    );
    assert.equal(getRes.status, 200);
    assert.equal('Token' in captured, false);
    assert.equal('TOKEN' in captured, false);
    assert.equal('token' in captured, false);
    assert.equal(Object.prototype.hasOwnProperty.call(captured, '__proto__'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(captured, 'constructor'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(captured, 'prototype'), false);
    assert.equal(captured.focus, 'core/index.mjs');

    // JSON body `token` must be preserved while body prototype keys are stripped
    const rawBody = '{"token":"body-secret-token","focus":"scripts/preview-ui-sandbox.mjs","__proto__":{"polluted":true},"constructor":"x","prototype":"y"}';
    const postRes = await httpRequest(
      app.port,
      'POST',
      '/api/project-graph/open-window?Token=query-secret',
      rawBody,
      { 'Content-Type': 'application/json' }
    );
    assert.equal(postRes.status, 200);
    assert.equal(captured.token, 'body-secret-token');
    assert.equal('Token' in captured, false);
    assert.equal(captured.focus, 'scripts/preview-ui-sandbox.mjs');
    assert.equal(Object.prototype.hasOwnProperty.call(captured, '__proto__'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(captured, 'constructor'), false);
    assert.equal(Object.prototype.hasOwnProperty.call(captured, 'prototype'), false);
    assert.equal(({}).polluted, undefined);
  } finally {
    await app.close();
  }
});

test('AUD-888: SandboxSidecarApp implements close() and integrates cleanly with startSidecarPanel shutdown contract', async () => {
  // 1) Calling close() before run() is a safe no-op
  const unstarted = new SandboxSidecarApp(0);
  assert.equal(typeof unstarted.close, 'function');
  await unstarted.close();

  // 2) Direct lifecycle: run() -> active -> close() (idempotent & concurrent) -> port closed
  const direct = new SandboxSidecarApp(0);
  direct.api('/api/ping', async () => ({ ok: true }), 'GET');
  await direct.run();
  const directPort = direct.port;
  assert.ok(directPort > 0);
  const pingRes = await httpRequest(directPort, 'GET', '/api/ping');
  assert.equal(pingRes.status, 200);

  await Promise.all([direct.close(), direct.close()]);
  assert.equal(direct.server, null);
  assert.equal(direct.port, 0);
  await direct.close(); // idempotent second call
  await assert.rejects(httpRequest(directPort, 'GET', '/api/ping'), /ECONNREFUSED|ECONNRESET|socket hang up/i);

  // 3) Integration with startSidecarPanel wraps app.close() and cleanly shuts down the HTTP server
  const tmpDir = makeTempDir('amr-wave06-sandbox-');
  const tmpStatePath = path.join(tmpDir, 'router-state.json');
  fs.copyFileSync(path.join(REPO_ROOT, 'router-state.json'), tmpStatePath);
  const prevStateEnv = process.env.TUNNEL_TEST_STATE_PATH;
  process.env.TUNNEL_TEST_STATE_PATH = tmpStatePath;

  class EphemeralSandboxApp extends SandboxSidecarApp {
    constructor() {
      super(0);
    }
  }

  let panelApp = null;
  let closeEventFired = false;
  try {
    panelApp = await startSidecarPanel({
      SidecarAppClass: EphemeralSandboxApp,
      expectedToken: '',
      pluginRoot: REPO_ROOT,
    });
    assert.ok(panelApp, 'Expected startSidecarPanel to return app instance');
    assert.equal(typeof panelApp.close, 'function', 'startSidecarPanel app must expose close()');
    assert.ok(panelApp.port > 0, 'Expected ephemeral port > 0');
    const panelPort = panelApp.port;
    panelApp.server.once('close', () => {
      closeEventFired = true;
    });

    await panelApp.close();
    assert.equal(closeEventFired, true, 'Underlying server close event (and cleanupPanelResources) must run on app.close()');
    assert.equal(panelApp.port, 0);
    await assert.rejects(httpRequest(panelPort, 'GET', '/'), /ECONNREFUSED|ECONNRESET|socket hang up/i);
  } finally {
    if (panelApp) {
      try { await panelApp.close(); } catch {}
    }
    if (prevStateEnv === undefined) delete process.env.TUNNEL_TEST_STATE_PATH;
    else process.env.TUNNEL_TEST_STATE_PATH = prevStateEnv;
  }
});
