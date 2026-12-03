import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { registerSuiteLifecycle } from './helpers/router-test-env.mjs';
import { pathToFileURL } from 'node:url';

import { auditUiViewports, sendCdpCommand } from '../skills/ui-ux-design-system/scripts/audit-ui.mjs';
import { findHeadlessBrowserExecutable } from '../skills/ui-ux-design-system/scripts/build-showroom.mjs';

registerSuiteLifecycle(test);

function makeTmpDir(prefix = 'wave06-audit-ui-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function createFakeWs(readyState = 1) {
  const listeners = new Map();
  let sendCount = 0;
  let addCount = 0;
  return {
    readyState,
    get sendCount() {
      return sendCount;
    },
    get addCount() {
      return addCount;
    },
    addEventListener(type, fn) {
      addCount += 1;
      if (!listeners.has(type)) listeners.set(type, new Set());
      listeners.get(type).add(fn);
    },
    removeEventListener(type, fn) {
      listeners.get(type)?.delete(fn);
    },
    emit(type, ev) {
      for (const fn of Array.from(listeners.get(type) || [])) {
        fn(ev);
      }
    },
    send() {
      sendCount += 1;
    },
  };
}

test('AUD-252: sendCdpCommand rejects immediately on closing/closed/missing WebSocket and ignores null/primitive JSON frames', async () => {
  for (const state of [0, 2, 3]) {
    const ws = createFakeWs(state);
    const t0 = Date.now();
    await assert.rejects(
      () => sendCdpCommand(ws, 1, 'Page.enable', {}, 5000),
      /CDP socket closed: Page\.enable/
    );
    const elapsed = Date.now() - t0;
    assert.ok(elapsed < 500, `Expected immediate reject for readyState=${state}, took ${elapsed}ms`);
    assert.equal(ws.sendCount, 0);
    assert.equal(ws.addCount, 0);
  }

  await assert.rejects(
    () => sendCdpCommand(null, 2, 'Runtime.evaluate', {}, 5000),
    /CDP socket closed: Runtime\.evaluate/
  );

  // Open socket receives JSON 'null', primitives, array, malformed JSON, then the real reply
  const openWs = createFakeWs(1);
  const cmdPromise = sendCdpCommand(openWs, 7, 'Runtime.evaluate', { expression: '1+1' }, 2000);
  assert.equal(openWs.sendCount, 1);

  assert.doesNotThrow(() => {
    openWs.emit('message', { data: 'null' });
    openWs.emit('message', { data: '42' });
    openWs.emit('message', { data: '"hello"' });
    openWs.emit('message', { data: '[]' });
    openWs.emit('message', { data: '{bad-json' });
    openWs.emit('message', { data: JSON.stringify({ id: 99, result: { wrong: true } }) });
    openWs.emit('message', { data: JSON.stringify({ id: 7, result: { value: 2 } }) });
  });

  const res = await cmdPromise;
  assert.deepEqual(res, { value: 2 });

  // CDP protocol error payload still rejects with error.message
  const errWs = createFakeWs(1);
  const errPromise = sendCdpCommand(errWs, 8, 'Runtime.evaluate', {}, 2000);
  errWs.emit('message', { data: JSON.stringify({ id: 8, error: { message: 'eval_failed' } }) });
  await assert.rejects(() => errPromise, /eval_failed/);
});

test('AUD-253: auditUiViewports blocks trailing-dot metadata hosts, metadata.goog, link-local, and IPv6-embedded metadata IPs', async () => {
  const blockedUrls = [
    'http://metadata.google.internal./computeMetadata/v1/',
    'http://metadata.google.internal.../computeMetadata/v1/',
    'http://sub.metadata.google.internal./computeMetadata/v1/',
    'http://metadata./',
    'http://metadata.goog/',
    'http://metadata.goog./computeMetadata/v1/',
    'http://sub.metadata.goog/',
    'http://instance-data/latest/meta-data/',
    'http://metadata.azure.com/metadata/instance',
    'http://metadata.tencentyun.com/latest/meta-data/',
    'http://169.254.0.1/',
    'http://169.254.170.2/v2/credentials',
    'http://169.254.169.253/',
    'http://100.100.100.200/latest/meta-data/',
    'http://[fe80::1]/',
    'http://[febf::1]/',
    'http://[fd00:0ec2:0:0:0:0:0:0254]/',
    'http://[::ffff:169.254.170.2]/',
    'http://[::ffff:100.100.100.200]/',
    'http://[::ffff:169.254.0.1]/',
    'http://[::169.254.169.254]/',
    'http://[::100.100.100.200]/',
    'http://[::ffff:0:169.254.169.254]/',
    'http://[64:ff9b::169.254.169.254]/',
    'http://[64:ff9b::100.100.100.200]/',
    'http://[64:ff9b:1::169.254.169.254]/',
    'http://[2002:a9fe:a9fe::]/',
  ];

  for (const url of blockedUrls) {
    const res = await auditUiViewports(url, { widths: [1024], timeoutMs: 2000 });
    assert.equal(res.ok, false, `Expected blocked for ${url}, got ${JSON.stringify(res)}`);
    assert.equal(res.skipped, false, `Expected non-skipped error for ${url}`);
    assert.equal(res.error, 'blocked_metadata_url', `Expected blocked_metadata_url for ${url}, got ${res.error}`);
  }
});

test('AUD-254: auditUiViewports validates file:// targets for existence, directory index.html resolution, and .html extension', async () => {
  const tmpDir = makeTmpDir('wave06-fileurl-');
  try {
    // 1. Nonexistent file:// URL -> target_not_found (must not spawn Chromium on missing file)
    const missingPath = path.join(tmpDir, 'missing.html');
    const missingRes = await auditUiViewports(pathToFileURL(missingPath).href, { widths: [1024] });
    assert.equal(missingRes.ok, false);
    assert.equal(missingRes.skipped, false);
    assert.equal(missingRes.error, 'target_not_found');

    // 2. Non-HTML file:// URL (.css) -> skipped: true, reason: non_html_target
    const cssPath = path.join(tmpDir, 'styles.css');
    fs.writeFileSync(cssPath, 'body { color: #111; }\n', 'utf8');
    const cssRes = await auditUiViewports(pathToFileURL(cssPath).href, { widths: [1024] });
    assert.equal(cssRes.ok, true);
    assert.equal(cssRes.skipped, true);
    assert.equal(cssRes.reason, 'non_html_target');

    // 3. Empty directory via file:// URL -> skipped: true, reason: non_html_target
    const emptyDir = path.join(tmpDir, 'empty-dir');
    fs.mkdirSync(emptyDir, { recursive: true });
    const emptyDirRes = await auditUiViewports(pathToFileURL(emptyDir).href, { widths: [1024] });
    assert.equal(emptyDirRes.ok, true);
    assert.equal(emptyDirRes.skipped, true);
    assert.equal(emptyDirRes.reason, 'non_html_target');

    // 4. Remote UNC file:// URL -> invalid_url
    const uncRes = await auditUiViewports('file://attacker.example/share/index.html', { widths: [1024] });
    assert.equal(uncRes.ok, false);
    assert.equal(uncRes.error, 'invalid_url');

    // 5. Directory with index.html via file:// URL -> resolves to index.html and audits it
    const siteDir = path.join(tmpDir, 'site-dir');
    fs.mkdirSync(siteDir, { recursive: true });
    const indexHtml = path.join(siteDir, 'index.html');
    fs.writeFileSync(
      indexHtml,
      '<!doctype html><html><body style="margin:0"><main><div style="width:2200px;height:40px">wide</div></main></body></html>',
      'utf8'
    );
    const dirRes = await auditUiViewports(pathToFileURL(siteDir).href, { widths: [1024], timeoutMs: 8000 });
    assert.equal(dirRes.target, pathToFileURL(indexHtml).href);
    if (findHeadlessBrowserExecutable() && typeof globalThis.WebSocket === 'function' && !dirRes.skipped) {
      assert.equal(dirRes.ok, false, 'Must audit resolved index.html overflow, not directory index');
      assert.ok(dirRes.results[0].overflowPx > 500);
    }

    // 6. Valid file:// HTML with query/hash preserves suffix and passes clean markup
    const cleanHtml = path.join(tmpDir, 'clean.html');
    fs.writeFileSync(
      cleanHtml,
      '<!doctype html><html><body style="margin:0"><main style="min-height:120px"><h1>OK</h1></main></body></html>',
      'utf8'
    );
    const cleanUrl = `${pathToFileURL(cleanHtml).href}?mode=test#top`;
    const cleanRes = await auditUiViewports(cleanUrl, { widths: [1024], timeoutMs: 8000 });
    assert.equal(cleanRes.target, cleanUrl);
    if (findHeadlessBrowserExecutable() && typeof globalThis.WebSocket === 'function' && !cleanRes.skipped) {
      assert.equal(cleanRes.ok, true);
      assert.equal(cleanRes.results.length, 1);
      assert.equal(cleanRes.results[0].overflowPx, 0);
      assert.equal('href' in cleanRes.results[0], false);
      assert.equal('docUrl' in cleanRes.results[0], false);
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('AUD-255: auditUiViewports fails on chrome-error:// unreachable targets and waits past about:blank on slow HTTP servers', async () => {
  const hasBrowser = Boolean(findHeadlessBrowserExecutable() && typeof globalThis.WebSocket === 'function');
  if (!hasBrowser) return;

  // 1. Unreachable local port -> Chromium commits chrome-error://chromewebdata/ -> must fail with navigation_failed
  const deadSrv = http.createServer();
  await new Promise((resolve) => deadSrv.listen(0, '127.0.0.1', resolve));
  const deadPort = deadSrv.address().port;
  await new Promise((resolve) => deadSrv.close(resolve));

  const deadRes = await auditUiViewports(`http://127.0.0.1:${deadPort}/`, {
    widths: [1024],
    timeoutMs: 8000,
  });
  assert.equal(deadRes.skipped, false, `Unexpected skip: ${JSON.stringify(deadRes)}`);
  assert.equal(deadRes.ok, false, 'Unreachable URL must NOT false-pass');
  assert.equal(deadRes.error, 'navigation_failed');

  // 2. Slow HTTP server (700ms delay) serving overflowing HTML -> must wait past about:blank and detect overflow
  const slowTimers = new Set();
  const slowSrv = http.createServer((req, res) => {
    if (req.url === '/hung') {
      // Intentionally hold connection open until server closes
      return;
    }
    if (req.url === '/clean') {
      res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
      res.end('<!doctype html><html><body style="margin:0"><main style="min-height:120px"><h1>Clean</h1></main></body></html>');
      return;
    }
    const timer = setTimeout(() => {
      slowTimers.delete(timer);
      if (!res.writableEnded) {
        res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
        res.end('<!doctype html><html><body style="margin:0"><main><div style="width:2400px;height:40px">Slow Overflow</div></main></body></html>');
      }
    }, 700);
    slowTimers.add(timer);
  });
  await new Promise((resolve) => slowSrv.listen(0, '127.0.0.1', resolve));
  const slowPort = slowSrv.address().port;

  try {
    const slowRes = await auditUiViewports(`http://127.0.0.1:${slowPort}/slow`, {
      widths: [1024],
      timeoutMs: 10000,
    });
    assert.equal(slowRes.skipped, false, `Unexpected skip on slow server: ${JSON.stringify(slowRes)}`);
    assert.equal(slowRes.ok, false, 'Slow overflowing page must NOT false-pass by measuring initial about:blank');
    assert.equal(slowRes.results.length, 1);
    assert.ok(slowRes.results[0].overflowPx > 500, `Expected overflowPx > 500, got ${slowRes.results[0].overflowPx}`);

    // 3. Hung server that never responds before loadDeadline -> stays on about:blank -> must fail with navigation_failed
    const hungRes = await auditUiViewports(`http://127.0.0.1:${slowPort}/hung`, {
      widths: [1024],
      timeoutMs: 1500,
    });
    assert.equal(hungRes.skipped, false, `Unexpected skip on hung server: ${JSON.stringify(hungRes)}`);
    assert.equal(hungRes.ok, false, 'Hung server stuck on about:blank must NOT false-pass');
    assert.equal(hungRes.error, 'navigation_failed');

    // 4. Clean fast HTTP page still passes cleanly
    const cleanRes = await auditUiViewports(`http://127.0.0.1:${slowPort}/clean`, {
      widths: [1024],
      timeoutMs: 8000,
    });
    assert.equal(cleanRes.skipped, false);
    assert.equal(cleanRes.ok, true);
    assert.equal(cleanRes.results.length, 1);
    assert.equal(cleanRes.results[0].overflowPx, 0);
  } finally {
    for (const t of slowTimers) clearTimeout(t);
    await new Promise((resolve) => { slowSrv.close(resolve); slowSrv.closeAllConnections?.(); });
  }
});
