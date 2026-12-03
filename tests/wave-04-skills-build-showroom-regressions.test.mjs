import test from 'node:test';
import { registerSuiteLifecycle } from './helpers/router-test-env.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  buildOverviewSnapshotHtml,
  findHeadlessBrowserExecutable,
  generateShowroomHtml,
  generateShowroomVisualPreviews,
  renderVariantPreviewPngBuffer,
  runHeadlessBrowserSync,
} from '../skills/ui-ux-design-system/scripts/build-showroom.mjs';

registerSuiteLifecycle(test);

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const SHOWROOM_SRC_PATH = path.join(REPO_ROOT, 'skills', 'ui-ux-design-system', 'scripts', 'build-showroom.mjs');

function makeTmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function isPidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try {
    process.kill(pid, 0);
    return true;
  } catch (err) {
    return err?.code === 'EPERM';
  }
}

test('AUD-167: resolveReferenceImageSrc blocks mixed-slash UNC paths, file:// URLs, and invalid http(s) URLs while keeping valid local images and https URLs', () => {
  const tmpDir = makeTmpDir('wave04-aud167-');
  try {
    const samplePngPath = path.join(tmpDir, 'valid-ref.png');
    fs.writeFileSync(samplePngPath, renderVariantPreviewPngBuffer({ id: 'A', label: 'Ref' }, 0, 120, 80, 'en'));

    const res = generateShowroomHtml({
      title: 'AUD-167 Reference Security',
      variants: [
        { id: 'A', label: 'MixedBackFwd', html: '<div>A</div>', referenceImage: '\\/attacker.example/share/probe.png' },
        { id: 'B', label: 'MixedFwdBack', html: '<div>B</div>', referenceImage: '/\\attacker.example\\share\\probe.png' },
        { id: 'C', label: 'FileRemote', html: '<div>C</div>', referenceImage: 'file://attacker.example/share/probe.png' },
        { id: 'D', label: 'FileLocal', html: '<div>D</div>', referenceImage: 'file:///C:/Windows/win.ini' },
        { id: 'E', label: 'BadHttp', html: '<div>E</div>', referenceImage: 'https://[invalid-host/pic.png' },
        { id: 'F', label: 'ValidLocal', html: '<div>F</div>', referenceImage: samplePngPath },
      ],
      references: [
        { label: 'RefUncMixed', referenceImage: '\\/attacker.example/share/strip.png' },
        { label: 'RefFileUnc', referenceImage: 'file://attacker.example/share/strip.png' },
        { label: 'RefValidHttps', referenceImage: 'https://example.com/design-shot.png' },
      ],
    }, { lang: 'en' });

    assert.equal(res.ok, true);
    assert.equal(res.html.includes('attacker.example'), false, 'Mixed-slash UNC and file:// host URLs must be rejected');
    assert.equal(res.html.includes('file://'), false, 'file:// referenceImage URLs must never be embedded');
    assert.equal(res.html.includes('invalid-host'), false, 'Malformed https URLs must be rejected by sanitizeExternalUrl');
    assert.equal(res.html.includes('data:image/png;base64,'), true, 'Valid local PNG path must still inline as data:image/png');
    assert.equal(res.html.includes('https://example.com/design-shot.png'), true, 'Valid https referenceImage must be preserved');

    // Verify oversized http(s) URL (>2048 chars) is rejected via sanitizeExternalUrl
    const hugeUrl = `https://example.com/${'a'.repeat(2100)}.png`;
    const hugeRes = generateShowroomHtml({
      variants: [{ id: 'A', label: 'Huge', html: '<div>X</div>', referenceImage: hugeUrl }],
    }, { lang: 'en' });
    assert.equal(hugeRes.ok, true);
    assert.equal(hugeRes.html.includes('aaaaaaa'), false, 'Oversized URL must be rejected');

    // Verify post-path.resolve UNC guard exists in source
    const src = fs.readFileSync(SHOWROOM_SRC_PATH, 'utf8');
    assert.match(src, /if\s*\(\/\^\[\\\\\/\]\{2\}\/\.test\(trimmed\)\)/);
    assert.match(src, /if\s*\(\/\^\[\\\\\/\]\{2\}\/\.test\(resolved\)\)/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  }
});

test('AUD-169: runHeadlessBrowserSync validates browserExe, clamps non-finite timeouts, passes -- separator, and reaps hanging process trees', () => {
  // Invalid browserExe must return error without throwing
  for (const badExe of ['', '   ', null, undefined, 42]) {
    const r = runHeadlessBrowserSync(badExe, [], 1000);
    assert.equal(r.ok, false);
    assert.equal(r.status, null);
    assert.ok(r.error instanceof Error);
  }

  // Leading-dash executable name must not be parsed as a Node CLI flag (requires '--' separator)
  const dashRes = runHeadlessBrowserSync('--definitely-not-a-browser-binary', [], 1000);
  assert.equal(dashRes.ok, false);
  assert.equal(dashRes.status, 1);

  // Non-finite timeout (Infinity / NaN) must clamp cleanly (no ERR_OUT_OF_RANGE, no 1ms setTimeout overflow)
  const infRes = runHeadlessBrowserSync(
    process.execPath,
    ['-e', 'setTimeout(() => process.exit(0), 120);'],
    Infinity
  );
  assert.equal(infRes.ok, true, 'Infinity timeoutMs must clamp to finite default instead of throwing or firing in 1ms');
  assert.equal(infRes.status, 0);
  assert.equal(infRes.error, null);

  const nanRes = runHeadlessBrowserSync(
    process.execPath,
    ['-e', 'process.exit(0);'],
    NaN
  );
  assert.equal(nanRes.ok, true);
  assert.equal(nanRes.status, 0);

  // Hanging child + grandchild process tree must be terminated on timeout (exit 124) with no leaked grandchild
  const tmpDir = makeTmpDir('wave04-aud169-');
  const pidFile = path.join(tmpDir, 'grandchild.pid');
  try {
    const parentScript = [
      "const fs = require('node:fs');",
      "const { spawn } = require('node:child_process');",
      "const gc = spawn(process.execPath, ['-e', 'setInterval(() => {}, 1000);'], { stdio: 'ignore', windowsHide: true });",
      "fs.writeFileSync(process.argv[1], String(gc.pid), 'utf8');",
      "setInterval(() => {}, 1000);",
    ].join('\n');

    const timeoutRes = runHeadlessBrowserSync(
      process.execPath,
      ['-e', parentScript, pidFile],
      600
    );
    assert.equal(timeoutRes.ok, false);
    assert.equal(timeoutRes.status, 124);

    assert.equal(fs.existsSync(pidFile), true, 'Child must have spawned grandchild and written its PID');
    const gcPid = Number(fs.readFileSync(pidFile, 'utf8').trim());
    assert.ok(Number.isInteger(gcPid) && gcPid > 0, 'Grandchild PID must be a positive integer');

    // Wait briefly for OS process table to settle after killTree()
    const deadline = Date.now() + 1500;
    while (isPidAlive(gcPid) && Date.now() < deadline) {
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 50);
    }
    const stillAlive = isPidAlive(gcPid);
    if (stillAlive) {
      try { process.kill(gcPid, 'SIGKILL'); } catch {}
    }
    assert.equal(stillAlive, false, `Grandchild PID ${gcPid} must not leak after runHeadlessBrowserSync timeout`);

    // Verify source guards: '--' separator, SIGTERM/SIGINT handlers, POSIX close cleanup, Windows post-exit skip
    const src = fs.readFileSync(SHOWROOM_SRC_PATH, 'utf8');
    const fnStart = src.indexOf('export function runHeadlessBrowserSync');
    const fnEnd = src.indexOf('/**\n * Generates visual PNG previews', fnStart);
    const fnBody = src.slice(fnStart, fnEnd);
    assert.match(fnBody, /'-e',\s*runnerCode,\s*'--',/);
    assert.match(fnBody, /process\.on\('SIGTERM'/);
    assert.match(fnBody, /process\.on\('SIGINT'/);
    assert.match(fnBody, /if\s*\(childExited\)\s*return;/);
    assert.match(fnBody, /if\s*\(process\.platform\s*!==\s*'win32'\)\s*\{\s*killTree\(\);/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  }
});

test('AUD-168: overview snapshot HTML enforces strict CSP, strips variant.js/handlers, and blocks numeric-IP SSRF in headless capture', async () => {
  const tmpDir = makeTmpDir('wave04-aud168-');
  const hits = [];
  const server = http.createServer((req, res) => {
    hits.push(req.url || '/');
    res.writeHead(200, { 'Content-Type': 'text/plain' });
    res.end('ssrf-hit');
  });

  try {
    await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
    const { port } = server.address();
    const localPngPath = path.join(tmpDir, 'local-ok.png');
    fs.writeFileSync(localPngPath, renderVariantPreviewPngBuffer({ id: 'L', label: 'Local' }, 0, 120, 80, 'en'));

    const maliciousSpec = {
      title: 'AUD-168 SSRF & Script Guard',
      variants: [
        {
          id: 'A',
          label: 'ScriptAndSsrf',
          html: `<div class="card">SafeText</div><img src="http://127.0.0.1:${port}/from-html-img" onerror="fetch('http://127.0.0.1:${port}/from-onerror')"><svg onload="fetch('http://127.0.0.1:${port}/from-onload')"></svg><meta http-equiv="refresh" content="0;url=http://127.0.0.1:${port}/from-meta">`,
          css: `body { background-image: url("http://127.0.0.1:${port}/from-css-url"); }`,
          js: `fetch('http://127.0.0.1:${port}/from-variant-js'); window.__pwned = true;`,
          referenceImage: `http://127.0.0.1:${port}/from-variant-ref`,
          sourceUrl: 'https://example.com/ref-a',
        },
        {
          id: 'B',
          label: 'LocalDataRef',
          html: '<div class="card">LocalImageOK</div>',
          referenceImage: localPngPath,
        },
      ],
      references: [
        {
          label: 'StripRemoteRef',
          referenceImage: `http://127.0.0.1:${port}/from-strip-ref`,
        },
      ],
    };

    const overviewHtml = buildOverviewSnapshotHtml(maliciousSpec, null, 'en');
    const expectedCsp = "default-src 'none'; style-src 'unsafe-inline'; img-src data: blob:; font-src data:;";
    assert.equal(overviewHtml.includes(`<meta http-equiv="Content-Security-Policy" content="${expectedCsp}">`), true, 'Outer overview snapshot must enforce strict CSP');
    // Embedded srcdoc must also carry strict CSP (attribute-escaped inside srcdoc="...")
    const cspOccurrences = overviewHtml.split('Content-Security-Policy').length - 1;
    assert.ok(cspOccurrences >= 3, `Expected strict CSP in outer doc and all embedded variant frames (got ${cspOccurrences})`);
    assert.equal(overviewHtml.includes('sandbox=""'), true, 'Embedded overview frames must use empty sandbox=""');
    assert.equal(overviewHtml.includes('allow-scripts'), false, 'Overview snapshot must never grant allow-scripts');
    assert.equal(overviewHtml.includes('from-variant-js'), false, 'variant.js must be stripped from overview snapshot');
    assert.equal(overviewHtml.includes('from-onerror'), false, 'Inline onerror handlers must be stripped');
    assert.equal(overviewHtml.includes('from-onload'), false, 'Inline onload handlers must be stripped');
    assert.equal(overviewHtml.includes('from-meta'), false, 'Injected <meta> refresh tags must be stripped');
    assert.equal(overviewHtml.includes('from-variant-ref'), false, 'External http referenceImage must not be emitted into static overview snapshot');
    assert.equal(overviewHtml.includes('from-strip-ref'), false, 'External http strip referenceImage must not be emitted into static overview snapshot');
    assert.equal(/<script\b/i.test(overviewHtml), false, 'Overview snapshot must not contain any <script> tags');
    assert.equal(overviewHtml.includes('data:image/png;base64,'), true, 'Valid local referenceImage data URI must still render in overview snapshot');

    // End-to-end headless capture verification (runs when Chrome/Edge is installed)
    const browserExe = findHeadlessBrowserExecutable();
    if (browserExe) {
      const outDir = path.join(tmpDir, 'out');
      const previews = generateShowroomVisualPreviews(maliciousSpec, outDir, { fastPng: false, lang: 'en' });
      assert.equal(previews.ok, true);
      assert.equal(fs.existsSync(previews.overviewScreenshot), true);
      assert.ok(fs.statSync(previews.overviewScreenshot).size > 500);
      assert.deepEqual(hits, [], `Headless overview/variant snapshot capture must make 0 SSRF requests to 127.0.0.1, got: ${JSON.stringify(hits)}`);
    }
  } finally {
    await new Promise((resolve) => { server.close(resolve); server.closeAllConnections?.(); });
    fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 });
  }
});
