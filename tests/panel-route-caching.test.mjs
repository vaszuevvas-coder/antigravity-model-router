/**
 * @file panel-route-caching.test.mjs
 * @description Unit & HTTP integration tests for Wave 1 panel-route-context caching,
 * cleanup registry, and ETag/304/gzip middleware on GET / and GET /graph.
 */

import './helpers/router-test-env.mjs';
import assert from 'node:assert/strict';
import http from 'node:http';
import test from 'node:test';
import zlib from 'node:zlib';
import { closeServerSafely, registerSuiteLifecycle } from './helpers/router-test-env.mjs';
import { createMemoizedSnapshot } from '../sidecars/panel/lib/panel-route-context.mjs';
import { startSidecarPanel } from '../sidecars/panel/server.mjs';

registerSuiteLifecycle(test);

function createMiniHttpSidecarAppClass() {
  return class MiniHttpSidecarApp {
    constructor() {
      this._pages = new Map();
      this._apis = new Map();
      this._server = null;
    }
    page(p, h) { this._pages.set(p, h); }
    api(p, h, m = 'POST') {
      if (!this._apis.has(p)) this._apis.set(p, new Map());
      this._apis.get(p).set(String(m || 'POST').toUpperCase(), h);
    }
    get server() { return this._server; }
    async run() {
      this._server = http.createServer(async (req, res) => {
        const u = new URL(req.url || '/', 'http://127.0.0.1');
        const pg = this._pages.get(u.pathname);
        if (pg && (req.method === 'GET' || req.method === 'HEAD')) {
          const out = pg(req);
          res.writeHead(out.status || 200, { 'Content-Type': out.contentType || 'text/html', ...(out.headers || {}) });
          res.end(req.method === 'HEAD' ? undefined : out.body);
          return;
        }
        res.writeHead(404, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ ok: false }));
      });
      await new Promise((r) => this._server.listen(0, '127.0.0.1', r));
      return this._server;
    }
    async close() {
      await closeServerSafely(this._server);
      this._server = null;
    }
  };
}

function httpGetRaw(port, pathname, headers = {}) {
  return new Promise((resolveReq, rejectReq) => {
    const req = http.request(
      { host: '127.0.0.1', port, path: pathname, method: 'GET', headers: { Host: `127.0.0.1:${port}`, ...headers } },
      (res) => {
        const chunks = [];
        res.on('data', (c) => chunks.push(c));
        res.on('end', () => resolveReq({ status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks) }));
      }
    );
    req.on('error', rejectReq);
    req.end();
  });
}

test('createMemoizedSnapshot caches within TTL, invalidates on fingerprint change or clear(), and respects bypass', async () => {
  let calls = 0;
  const cache = createMemoizedSnapshot(500, ({ k }) => k);
  const a1 = await cache.get({ k: 'ws1' }, async () => ({ ok: true, seq: ++calls }));
  const a2 = await cache.get({ k: 'ws1' }, async () => ({ ok: true, seq: ++calls }));
  assert.equal(a1.seq, 1);
  assert.equal(a2.seq, 1);
  assert.notEqual(a1, a2, 'Returns shallow copy to prevent caller mutation');

  const a3 = await cache.get({ k: 'ws2' }, async () => ({ ok: true, seq: ++calls }));
  assert.equal(a3.seq, 2);

  const a4 = await cache.get({ k: 'ws1' }, async () => ({ ok: true, seq: ++calls }), { bypass: true });
  assert.equal(a4.seq, 3);

  cache.clear();
  const a5 = await cache.get({ k: 'ws1' }, async () => ({ ok: true, seq: ++calls }));
  assert.equal(a5.seq, 4);

  // In-flight stale-writeback race: clear() while producer is pending must prevent stale result from poisoning cache
  let releasePending;
  const pendingPromise = cache.get({ k: 'race' }, () => new Promise((r) => { releasePending = r; }));
  cache.clear();
  releasePending({ ok: true, seq: 999 });
  await pendingPromise;
  const freshAfterRace = await cache.get({ k: 'race' }, async () => ({ ok: true, seq: 1000 }));
  assert.equal(freshAfterRace.seq, 1000, 'Stale in-flight promise must not poison cache after clear()');
});

test('attachSidecarSecurityMiddleware serves ETag, 304 Not Modified, and cached gzip for GET / and GET /graph', async () => {
  const app = await startSidecarPanel({
    SidecarAppClass: createMiniHttpSidecarAppClass(),
    expectedToken: 'tok-wave1-etag',
  });
  try {
    const port = app.server.address().port;
    const plainRes = await httpGetRaw(port, '/');
    assert.equal(plainRes.status, 200);
    assert.ok(plainRes.headers.etag && plainRes.headers.etag.startsWith('W/"'), 'Expected weak ETag header');
    assert.ok(plainRes.headers['content-security-policy'], 'Expected CSP header');
    assert.equal(plainRes.headers['x-content-type-options'], 'nosniff');
    assert.equal(plainRes.headers['content-encoding'], undefined);
    assert.match(plainRes.body.toString('utf8'), /<!doctype html>/i);

    const gzipRes = await httpGetRaw(port, '/graph', { 'Accept-Encoding': 'gzip, deflate' });
    assert.equal(gzipRes.status, 200);
    assert.equal(gzipRes.headers['content-encoding'], 'gzip');
    assert.equal(gzipRes.headers.etag, plainRes.headers.etag);
    const inflated = zlib.gunzipSync(gzipRes.body).toString('utf8');
    assert.equal(inflated, plainRes.body.toString('utf8'));
    assert.ok(gzipRes.body.length < plainRes.body.length, 'Gzip payload should be smaller than plain HTML');

    const notModRes = await httpGetRaw(port, '/', { 'If-None-Match': plainRes.headers.etag, 'Accept-Encoding': 'gzip' });
    assert.equal(notModRes.status, 304);
    assert.equal(notModRes.body.length, 0);
    assert.equal(notModRes.headers.etag, plainRes.headers.etag);

    // Reject gzip when client explicitly opts out via q=0
    const qZeroRes = await httpGetRaw(port, '/', { 'Accept-Encoding': 'gzip;q=0, identity;q=1' });
    assert.equal(qZeroRes.status, 200);
    assert.equal(qZeroRes.headers['content-encoding'], undefined, 'Must not gzip when Accept-Encoding has gzip;q=0');
    assert.equal(qZeroRes.body.toString('utf8'), plainRes.body.toString('utf8'));
  } finally {
    await app.close();
  }
});
