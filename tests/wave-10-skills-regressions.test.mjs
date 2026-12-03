import test from 'node:test';
import { registerSuiteLifecycle } from './helpers/router-test-env.mjs';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import EventEmitter from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawn } from 'node:child_process';
import {
  fetchWebReferencesBatch,
  loadCachedReference,
  pruneWebRefCache,
  safeFetchWithRedirectGuard,
  tryCaptureHeadlessScreenshot,
  validatePublicRefUrl,
} from '../skills/ui-ux-design-system/scripts/fetch-web-refs.mjs';

registerSuiteLifecycle(test);

function makeTmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeFakePngBuffer(totalBytes = 1536, marker = '') {
  const sig = Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  ]);
  const buf = Buffer.alloc(Math.max(totalBytes, sig.length + marker.length + 16), 0x20);
  sig.copy(buf, 0);
  if (marker) {
    Buffer.from(marker, 'utf8').copy(buf, sig.length);
  }
  return buf;
}

function sha1Key(str) {
  return crypto.createHash('sha1').update(String(str || '')).digest('hex').slice(0, 16);
}

test('AUD-485: validatePublicRefUrl exposes exact normalized hostname and safeFetchWithRedirectGuard re-checks DNS when res.url adds/strips www.', async () => {
  const apex = validatePublicRefUrl('https://Example.COM./gallery');
  const www = validatePublicRefUrl('https://www.Example.COM./gallery');
  assert.equal(apex.ok, true);
  assert.equal(apex.host, 'example.com');
  assert.equal(apex.hostname, 'example.com');
  assert.equal(www.ok, true);
  assert.equal(www.host, 'example.com');
  assert.equal(www.hostname, 'www.example.com');

  // Case A: apex (public IP) transparently redirects via res.url to www (loopback IP)
  const lookedUpA = [];
  let cancelledA = false;
  const resA = await safeFetchWithRedirectGuard('https://example.com/start', {
    lookupImpl: async (hostname) => {
      lookedUpA.push(hostname);
      if (hostname === 'example.com') return [{ address: '93.184.216.34', family: 4 }];
      if (hostname === 'www.example.com') return [{ address: '127.0.0.1', family: 4 }];
      return [{ address: '93.184.216.34', family: 4 }];
    },
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      url: 'https://www.example.com/internal',
      body: {
        cancel: async () => {
          cancelledA = true;
        },
      },
    }),
  });
  assert.equal(resA.ok, false);
  assert.equal(resA.blocked, true);
  assert.equal(resA.reason, 'ssrf_private_ip_dns');
  assert.equal(cancelledA, true);
  assert.deepEqual(lookedUpA, ['example.com', 'www.example.com']);

  // Case B: www (public IP) transparently redirects via res.url to apex (RFC1918 IP)
  const lookedUpB = [];
  const resB = await safeFetchWithRedirectGuard('https://www.example.com/start', {
    lookupImpl: async (hostname) => {
      lookedUpB.push(hostname);
      if (hostname === 'www.example.com') return [{ address: '93.184.216.34', family: 4 }];
      if (hostname === 'example.com') return [{ address: '10.0.0.5', family: 4 }];
      return [{ address: '93.184.216.34', family: 4 }];
    },
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      url: 'https://example.com/private',
      body: { cancel: async () => {} },
    }),
  });
  assert.equal(resB.ok, false);
  assert.equal(resB.blocked, true);
  assert.equal(resB.reason, 'ssrf_private_ip_dns');
  assert.deepEqual(lookedUpB, ['www.example.com', 'example.com']);

  // Case C: both apex and www resolve to public IPs -> allowed
  const lookedUpC = [];
  const resC = await safeFetchWithRedirectGuard('https://example.com/start', {
    lookupImpl: async (hostname) => {
      lookedUpC.push(hostname);
      return [{ address: hostname === 'www.example.com' ? '93.184.216.35' : '93.184.216.34', family: 4 }];
    },
    fetchImpl: async () => ({
      ok: true,
      status: 200,
      url: 'https://www.example.com/public',
      body: { cancel: async () => {} },
    }),
  });
  resC.clearDeadline?.();
  assert.equal(resC.ok, true);
  assert.deepEqual(lookedUpC, ['example.com', 'www.example.com']);
});

test('AUD-488: tryCaptureHeadlessScreenshot clears stale outPngPath before spawn and validates PNG magic bytes', async () => {
  const tmpDir = makeTmpDir('wave10-aud488-');
  const outPng = path.join(tmpDir, 'ref-1.png');
  const publicLookup = async () => [{ address: '93.184.216.34', family: 4 }];

  try {
    // Case A: stale PNG exists (>1000 bytes), headless browser exits 0 without writing a new screenshot
    fs.writeFileSync(outPng, makeFakePngBuffer(2048, 'STALE_PREVIOUS_RUN'));
    let existedDuringSpawn = true;
    const staleRes = await tryCaptureHeadlessScreenshot('https://example.com/new-page', outPng, {
      browserExe: 'mock-chrome',
      lookupImpl: publicLookup,
      execFileSyncImpl: () => {},
      killPidImpl: () => {},
      spawnImpl: () => {
        existedDuringSpawn = fs.existsSync(outPng);
        const child = new EventEmitter();
        child.pid = 42001;
        child.exitCode = null;
        child.signalCode = null;
        child.kill = () => {};
        queueMicrotask(() => {
          child.exitCode = 0;
          child.emit('exit', 0, null);
        });
        return child;
      },
    });
    assert.equal(existedDuringSpawn, false, 'Stale outPngPath must be removed before spawning headless browser');
    assert.equal(staleRes, false, 'Must not return true when browser exits 0 without creating a fresh screenshot');
    assert.equal(fs.existsSync(outPng), false);

    // Case B: browser writes >1000 bytes of non-PNG garbage and exits 0 -> rejected
    const badMagicRes = await tryCaptureHeadlessScreenshot('https://example.com/bad-png', outPng, {
      browserExe: 'mock-chrome',
      lookupImpl: publicLookup,
      execFileSyncImpl: () => {},
      killPidImpl: () => {},
      spawnImpl: () => {
        const child = new EventEmitter();
        child.pid = 42002;
        child.exitCode = null;
        child.signalCode = null;
        child.kill = () => {};
        queueMicrotask(() => {
          fs.writeFileSync(outPng, Buffer.alloc(2048, 0x41)); // "AAAA..."
          child.exitCode = 0;
          child.emit('exit', 0, null);
        });
        return child;
      },
    });
    assert.equal(badMagicRes, false, 'Must reject non-PNG payload even when size > 1000');
    assert.equal(fs.existsSync(outPng), false, 'Invalid non-PNG output should be removed');

    // Case C: browser writes fresh valid PNG >1000 bytes and exits 0 -> accepted
    const goodRes = await tryCaptureHeadlessScreenshot('https://example.com/good-png', outPng, {
      browserExe: 'mock-chrome',
      lookupImpl: publicLookup,
      execFileSyncImpl: () => {},
      killPidImpl: () => {},
      spawnImpl: () => {
        const child = new EventEmitter();
        child.pid = 42003;
        child.exitCode = null;
        child.signalCode = null;
        child.kill = () => {};
        queueMicrotask(() => {
          fs.writeFileSync(outPng, makeFakePngBuffer(2048, 'FRESH_SHOT'));
          child.exitCode = 0;
          child.emit('exit', 0, null);
        });
        return child;
      },
    });
    assert.equal(goodRes, true);
    assert.equal(fs.existsSync(outPng), true);
    assert.equal(fs.readFileSync(outPng).includes('FRESH_SHOT'), true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('AUD-489: tryCaptureHeadlessScreenshot cleans up full process tree on POSIX and Windows and waits for exit before removing tmpProfileDir', async () => {
  const tmpDir = makeTmpDir('wave10-aud489-');
  const outPng = path.join(tmpDir, 'shot.png');
  const publicLookup = async () => [{ address: '93.184.216.34', family: 4 }];

  try {
    // Case A: POSIX timeout -> detached:true, process.kill(-pid, SIGTERM) -> SIGKILL, waits for exit before deleting tmpProfileDir
    let spawnOptsPosix = null;
    let posixProfileDir = '';
    let profileExistedAtSigkill = false;
    let profileExistedRightBeforeExit = false;
    const posixSignals = [];

    const posixTimeoutRes = await tryCaptureHeadlessScreenshot('https://example.com/hang', outPng, {
      browserExe: 'mock-chrome',
      platform: 'linux',
      timeoutMs: 40,
      sigtermGraceMs: 40,
      postKillGraceMs: 400,
      lookupImpl: publicLookup,
      killPidImpl: (pid, sig) => {
        posixSignals.push([pid, sig]);
        if (sig === 'SIGKILL' && posixProfileDir) {
          profileExistedAtSigkill = fs.existsSync(posixProfileDir);
        }
      },
      spawnImpl: (_exe, args, opts) => {
        spawnOptsPosix = opts;
        const profArg = args.find((a) => a.startsWith('--user-data-dir='));
        posixProfileDir = profArg ? profArg.slice('--user-data-dir='.length) : '';
        const child = new EventEmitter();
        child.pid = 51001;
        child.exitCode = null;
        child.signalCode = null;
        child.kill = () => {};
        // Simulate process ignoring SIGTERM and terminating 45ms after SIGKILL is delivered
        const checkInterval = setInterval(() => {
          if (posixSignals.some(([, s]) => s === 'SIGKILL')) {
            clearInterval(checkInterval);
            setTimeout(() => {
              profileExistedRightBeforeExit = fs.existsSync(posixProfileDir);
              child.signalCode = 'SIGKILL';
              child.emit('exit', null, 'SIGKILL');
            }, 45);
          }
        }, 5);
        if (typeof checkInterval.unref === 'function') checkInterval.unref();
        return child;
      },
    });
    assert.equal(posixTimeoutRes, false);
    assert.equal(spawnOptsPosix?.detached, true, 'POSIX headless browser must spawn detached for process-group signaling');
    assert.deepEqual(posixSignals[0], [-51001, 'SIGTERM'], 'POSIX timeout must signal full process group (-pid) with SIGTERM');
    assert.deepEqual(posixSignals[1], [-51001, 'SIGKILL'], 'POSIX timeout must escalate to full process group (-pid) SIGKILL');
    assert.equal(profileExistedAtSigkill, true, 'tmpProfileDir must not be deleted before SIGKILL finishes');
    assert.equal(profileExistedRightBeforeExit, true, 'Must wait for child exit after SIGKILL before deleting tmpProfileDir');
    assert.equal(fs.existsSync(posixProfileDir), false, 'tmpProfileDir must be removed after child exits');

    // Case B: POSIX normal exit -> still sweeps process group (-pid) with SIGKILL
    const posixNormalSignals = [];
    const posixNormalRes = await tryCaptureHeadlessScreenshot('https://example.com/ok', outPng, {
      browserExe: 'mock-chrome',
      platform: 'linux',
      lookupImpl: publicLookup,
      killPidImpl: (pid, sig) => posixNormalSignals.push([pid, sig]),
      spawnImpl: () => {
        const child = new EventEmitter();
        child.pid = 51002;
        child.exitCode = null;
        child.signalCode = null;
        child.kill = () => {};
        queueMicrotask(() => {
          fs.writeFileSync(outPng, makeFakePngBuffer(2048, 'POSIX_OK'));
          child.exitCode = 0;
          child.emit('exit', 0, null);
        });
        return child;
      },
    });
    assert.equal(posixNormalRes, true);
    assert.deepEqual(posixNormalSignals, [[-51002, 'SIGKILL']]);

    // Case C: Windows normal exit -> detached:false, still runs taskkill /PID <pid> /T /F on exit
    let spawnOptsWin = null;
    const winTaskkillCalls = [];
    const winNormalRes = await tryCaptureHeadlessScreenshot('https://example.com/win-ok', outPng, {
      browserExe: 'mock-edge.exe',
      platform: 'win32',
      lookupImpl: publicLookup,
      execFileSyncImpl: (cmd, args) => {
        winTaskkillCalls.push({ cmd, args });
      },
      spawnImpl: (_exe, _args, opts) => {
        spawnOptsWin = opts;
        const child = new EventEmitter();
        child.pid = 61001;
        child.exitCode = null;
        child.signalCode = null;
        child.kill = () => {};
        queueMicrotask(() => {
          fs.writeFileSync(outPng, makeFakePngBuffer(2048, 'WIN_OK'));
          child.exitCode = 0;
          child.emit('exit', 0, null);
        });
        return child;
      },
    });
    assert.equal(winNormalRes, true);
    assert.equal(spawnOptsWin?.detached, false, 'Windows must not spawn detached');
    assert.equal(winTaskkillCalls.length >= 1, true, 'Windows must invoke taskkill /T /F on normal exit to sweep helper processes');
    assert.equal(winTaskkillCalls[0].cmd, 'taskkill');
    assert.deepEqual(winTaskkillCalls[0].args, ['/PID', '61001', '/T', '/F']);

    // Case D: Real OS child process timeout & cleanup smoke test
    let realProfileDir = '';
    let realChildPid = 0;
    const realTimeoutRes = await tryCaptureHeadlessScreenshot('https://example.com/real-hang', outPng, {
      browserExe: process.execPath,
      timeoutMs: 120,
      sigtermGraceMs: 60,
      postKillGraceMs: 400,
      lookupImpl: publicLookup,
      spawnImpl: (_exe, args, opts) => {
        const profArg = args.find((a) => a.startsWith('--user-data-dir='));
        realProfileDir = profArg ? profArg.slice('--user-data-dir='.length) : '';
        const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 10000);'], opts);
        realChildPid = child.pid || 0;
        return child;
      },
    });
    assert.equal(realTimeoutRes, false);
    assert.ok(realChildPid > 0);
    assert.equal(fs.existsSync(realProfileDir), false, 'Real child tmpProfileDir must be cleaned up cleanly');
    assert.throws(() => process.kill(realChildPid, 0), 'Real timed-out child process must no longer be alive');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('AUD-484: cache path traversal in cachedImageFile cannot copy or unlink files outside cacheDir', async () => {
  const rootDir = makeTmpDir('wave10-aud484-');
  const secretPath = path.join(rootDir, 'secret.png');
  const cacheDir = path.join(rootDir, 'nested', 'cache');
  const artifactDir = path.join(rootDir, 'artifacts');

  try {
    fs.mkdirSync(cacheDir, { recursive: true });
    fs.mkdirSync(artifactDir, { recursive: true });
    fs.writeFileSync(secretPath, makeFakePngBuffer(1536, 'TOP_SECRET_OUTSIDE_CACHE'));

    const targetUrl = 'https://example.com/design-card';
    const key = sha1Key(`en|${targetUrl}`);
    const traversalPayloads = [
      '../../secret.png',
      '..\\..\\secret.png',
      secretPath,
      './../../secret.png',
    ];

    for (const maliciousFile of traversalPayloads) {
      fs.writeFileSync(
        path.join(cacheDir, `${key}.json`),
        JSON.stringify({
          cachedAt: Date.now(),
          url: targetUrl,
          title: 'Poisoned Cache Entry',
          host: 'example.com',
          sourceUrl: targetUrl,
          tokens: { palette: ['#112233'] },
          notesSummary: 'poisoned',
          cachedImageFile: maliciousFile,
        }),
        'utf8'
      );

      // 1) loadCachedReference must refuse traversal paths
      assert.equal(
        loadCachedReference(cacheDir, targetUrl, 60_000, 'en'),
        null,
        `loadCachedReference must reject traversal cachedImageFile: ${maliciousFile}`
      );
    }

    // 2) fetchWebReferencesBatch must not copy secretPath into artifactDir and must not touch secretPath
    fs.writeFileSync(
      path.join(cacheDir, `${key}.json`),
      JSON.stringify({
        cachedAt: Date.now(),
        url: targetUrl,
        title: 'Poisoned Cache Entry',
        host: 'example.com',
        sourceUrl: targetUrl,
        tokens: {},
        notesSummary: '',
        cachedImageFile: '../../secret.png',
      }),
      'utf8'
    );
    const freshPng = makeFakePngBuffer(1536, 'LEGIT_FRESH_IMAGE');
    const batchRes = await fetchWebReferencesBatch([targetUrl], {
      cacheDir,
      artifactDir,
      lang: 'en',
      fastPng: true,
      lookupImpl: async () => [{ address: '93.184.216.34', family: 4 }],
      fetchImpl: async (url) => {
        if (url === targetUrl) {
          return new Response(
            '<html><head><title>Safe Page</title><meta property="og:image" content="https://example.com/og.png"></head><body style="background:#112233;color:#abcdef"></body></html>',
            { status: 200, headers: { 'content-type': 'text/html' } }
          );
        }
        return new Response(freshPng, { status: 200, headers: { 'content-type': 'image/png' } });
      },
    });
    assert.equal(batchRes.ok, true);
    assert.equal(batchRes.cacheHits, 0, 'Poisoned traversal cache entry must not produce a cache hit');
    assert.equal(fs.existsSync(secretPath), true, 'External secret file must still exist');
    const copiedArtifact = fs.readFileSync(batchRes.cards[0].imagePath);
    assert.equal(copiedArtifact.includes('TOP_SECRET_OUTSIDE_CACHE'), false, 'External secret file must never be copied into artifacts');
    assert.equal(copiedArtifact.includes('LEGIT_FRESH_IMAGE'), true);

    // 3) pruneWebRefCache must NEVER unlink external files on expiry or eviction
    const expiredMeta = path.join(cacheDir, 'expired-poison.json');
    fs.writeFileSync(
      expiredMeta,
      JSON.stringify({ cachedAt: 1, cachedImageFile: '../../secret.png' }),
      'utf8'
    );
    const freshEvictMeta = path.join(cacheDir, 'fresh-poison.json');
    fs.writeFileSync(
      freshEvictMeta,
      JSON.stringify({ cachedAt: Date.now() - 5000, cachedImageFile: '..\\..\\secret.png' }),
      'utf8'
    );
    const validLocalImg = path.join(cacheDir, 'valid-oldest.png');
    const validLocalMeta = path.join(cacheDir, 'valid-oldest.json');
    fs.writeFileSync(validLocalImg, makeFakePngBuffer(1200, 'OLD_LOCAL'));
    fs.writeFileSync(
      validLocalMeta,
      JSON.stringify({ cachedAt: Date.now() - 4000, cachedImageFile: 'valid-oldest.png' }),
      'utf8'
    );

    pruneWebRefCache(cacheDir, { ttlMs: 60_000, maxEntries: 1 });
    assert.equal(fs.existsSync(secretPath), true, 'pruneWebRefCache must never delete files outside cacheDir');
    assert.equal(fs.existsSync(expiredMeta), false, 'Expired poisoned metadata JSON should be cleaned up');
    assert.equal(fs.existsSync(freshEvictMeta), false, 'Unsafe traversal metadata JSON should be cleaned up');
    assert.equal(fs.existsSync(validLocalImg), false, 'Legitimate oldest local cache image should still be evicted');
  } finally {
    fs.rmSync(rootDir, { recursive: true, force: true });
  }
});

test('AUD-486: fetchWebReferencesBatch forwards options.lookupImpl to all 4 safeFetchWithRedirectGuard HTTP calls', async () => {
  const tmpDir = makeTmpDir('wave10-aud486-');
  const cacheDir = path.join(tmpDir, 'cache');
  const artifactDir = path.join(tmpDir, 'artifacts');

  try {
    // Part 1: Full CodePen pipeline exercises oEmbed, page HTML, external CSS, and candidate images
    const lookedUpHosts = [];
    const fetchedUrls = [];
    const validPng = makeFakePngBuffer(1536, 'SAFE_OG_IMAGE');

    const res = await fetchWebReferencesBatch(['https://codepen.io/alice/pen/AbCd12'], {
      cacheDir,
      artifactDir,
      noCache: true,
      fastPng: true,
      lang: 'en',
      lookupImpl: async (hostname) => {
        lookedUpHosts.push(hostname);
        if (hostname === 'ssrf-thumb.example.test') {
          return [{ address: '127.0.0.1', family: 4 }];
        }
        return [{ address: '93.184.216.34', family: 4 }];
      },
      fetchImpl: async (url) => {
        fetchedUrls.push(url);
        if (url.includes('/api/oembed')) {
          return new Response(
            JSON.stringify({
              title: 'Neon Card Demo',
              thumbnail_url: 'https://ssrf-thumb.example.test/thumb.png',
            }),
            { status: 200, headers: { 'content-type': 'application/json' } }
          );
        }
        if (url === 'https://codepen.io/alice/pen/AbCd12') {
          return new Response(
            '<html><head><title>Pen</title><link rel="stylesheet" href="https://styles.example.test/theme.css"><meta property="og:image" content="https://img.example.test/preview.png"></head><body></body></html>',
            { status: 200, headers: { 'content-type': 'text/html' } }
          );
        }
        if (url === 'https://styles.example.test/theme.css') {
          return new Response(
            ':root { --bg: #0f172a; --accent: #38bdf8; } body { color: #f8fafc; }',
            { status: 200, headers: { 'content-type': 'text/css' } }
          );
        }
        if (url.includes('/image/large.png')) {
          return new Response('Not found', { status: 404 });
        }
        if (url === 'https://img.example.test/preview.png') {
          return new Response(validPng, { status: 200, headers: { 'content-type': 'image/png' } });
        }
        return new Response('unexpected', { status: 404 });
      },
    });

    assert.equal(res.ok, true);
    assert.equal(res.count, 1);
    assert.ok(lookedUpHosts.includes('codepen.io'), 'lookupImpl must be invoked for oEmbed/page host');
    assert.ok(lookedUpHosts.includes('styles.example.test'), 'lookupImpl must be invoked for external CSS host');
    assert.ok(lookedUpHosts.includes('ssrf-thumb.example.test'), 'lookupImpl must be invoked for candidate oEmbed thumbnail host');
    assert.ok(lookedUpHosts.includes('img.example.test'), 'lookupImpl must be invoked for candidate og:image host');
    assert.equal(
      fetchedUrls.some((u) => u.includes('ssrf-thumb.example.test')),
      false,
      'Candidate image whose host resolves to 127.0.0.1 via lookupImpl must never be fetched'
    );

    // Part 2: Page URL resolving to private IP via custom lookupImpl + custom fetchImpl must be blocked before fetch
    let blockedPageFetchCalled = false;
    const blockedRes = await fetchWebReferencesBatch(['https://rebind-page.example.test/ui'], {
      cacheDir,
      artifactDir,
      noCache: true,
      fastPng: true,
      lang: 'en',
      lookupImpl: async () => [{ address: '192.168.1.50', family: 4 }],
      fetchImpl: async () => {
        blockedPageFetchCalled = true;
        return new Response('<html></html>', { status: 200 });
      },
    });
    assert.equal(blockedRes.ok, false);
    assert.equal(blockedPageFetchCalled, false, 'fetchImpl must never be called when lookupImpl returns a private IP');
    assert.equal(blockedRes.skipped[0]?.reason, 'ssrf_private_ip_dns');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
