import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { SUITE_CACHE_DIR, registerSuiteLifecycle } from './helpers/router-test-env.mjs';
import {
  fetchWebReferencesBatch,
  loadCachedReference,
  pruneWebRefCache,
  readResponseBufferLimited,
  readResponseJsonLimited,
} from '../skills/ui-ux-design-system/scripts/fetch-web-refs.mjs';
import { runCodemod } from '../skills/ast-codemod-refactor/scripts/run-codemod.mjs';
import {
  checkMarkdownLinks,
  scanTextForFingerprints,
} from '../skills/github-publish-guard/scripts/audit-github-publish.mjs';

registerSuiteLifecycle(test);

const FETCH_WEB_REFS_CLI = path.resolve('skills/ui-ux-design-system/scripts/fetch-web-refs.mjs');
const RUN_CODEMOD_CLI = path.resolve('skills/ast-codemod-refactor/scripts/run-codemod.mjs');

function makeTmpDir(prefix = 'wave13-skills-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeFakePngBuffer(size = 1536, marker = 'PNG_DATA') {
  const buf = Buffer.alloc(Math.max(size, 64), 0x41);
  // PNG magic signature
  Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]).copy(buf, 0);
  Buffer.from(marker, 'utf8').copy(buf, 16);
  return buf;
}

function makeFakeJpegBuffer(size = 1536, marker = 'JPG_DATA') {
  const buf = Buffer.alloc(Math.max(size, 64), 0x42);
  // JPEG SOI + APP0 signature
  Buffer.from([0xff, 0xd8, 0xff, 0xe0]).copy(buf, 0);
  Buffer.from(marker, 'utf8').copy(buf, 16);
  buf[buf.length - 2] = 0xff;
  buf[buf.length - 1] = 0xd9;
  return buf;
}

function runCli(scriptPath, args = [], opts = {}) {
  try {
    const stdout = execFileSync(process.execPath, [scriptPath, ...args], {
      encoding: 'utf8',
      stdio: 'pipe',
      windowsHide: true,
      cwd: opts.cwd,
      env: { ...process.env, TUNNEL_CACHE_DIR: SUITE_CACHE_DIR, TUNNEL_TEST_ISOLATE_INSTALLED: '1' },
    });
    return { code: 0, stdout: String(stdout || ''), stderr: '' };
  } catch (err) {
    return {
      code: typeof err.status === 'number' ? err.status : 1,
      stdout: String(err.stdout || ''),
      stderr: String(err.stderr || ''),
    };
  }
}

test('AUD-490: readResponseBufferLimited stops immediately at exact cap, releases lock on pre-aborted signal, and honors AbortSignal on fallbacks', async () => {
  // 1) Exact-cap stream must NOT await an extra reader.read() on a keep-alive stream
  let cancelled = false;
  let pullCount = 0;
  const exactStream = new ReadableStream({
    pull(controller) {
      pullCount += 1;
      if (pullCount === 1) {
        controller.enqueue(new Uint8Array(Buffer.from('0123456789abcdef', 'utf8')));
      }
      // Intentionally keep stream open (never close) after delivering exact maxBytes
    },
    cancel() {
      cancelled = true;
    },
  });
  const startMs = Date.now();
  const exactBuf = await readResponseBufferLimited({ body: exactStream }, 16, { timeoutMs: 250 });
  const elapsedMs = Date.now() - startMs;
  assert.equal(exactBuf.toString('utf8'), '0123456789abcdef');
  assert.equal(cancelled, true, 'Reader should be cancelled immediately once exact maxBytes is reached');
  assert.equal(exactStream.locked, false, 'Reader lock must be released');
  assert.ok(elapsedMs < 200, `Exact-cap stream must not stall waiting for extra chunk (took ${elapsedMs}ms)`);

  // 2) Pre-aborted signal must release reader lock
  const preAbortedStream = new ReadableStream({
    start(controller) {
      controller.enqueue(new Uint8Array([1, 2, 3]));
    },
  });
  const preAc = new AbortController();
  preAc.abort();
  await assert.rejects(
    () => readResponseBufferLimited({ body: preAbortedStream }, 64, { signal: preAc.signal }),
    (err) => err?.name === 'AbortError'
  );
  assert.equal(preAbortedStream.locked, false, 'Pre-aborted signal must not leak res.body.locked === true');

  // 3) arrayBuffer()/text() fallback paths honor pre-aborted and in-flight AbortSignal
  let abCalled = false;
  await assert.rejects(
    () => readResponseBufferLimited(
      { arrayBuffer: async () => { abCalled = true; return new ArrayBuffer(4); } },
      64,
      { signal: preAc.signal }
    ),
    (err) => err?.name === 'AbortError'
  );
  assert.equal(abCalled, false, 'arrayBuffer() should not be invoked when signal is already aborted');

  const liveAcText = new AbortController();
  setTimeout(() => liveAcText.abort(), 30);
  await assert.rejects(
    () => readResponseBufferLimited(
      { text: () => new Promise(() => {}) },
      64,
      { signal: liveAcText.signal, timeoutMs: 5000 }
    ),
    (err) => err?.name === 'AbortError'
  );

  // 4) res.json() fallback path honors pre-aborted and in-flight AbortSignal
  let jsonCalled = false;
  await assert.rejects(
    () => readResponseJsonLimited(
      { json: async () => { jsonCalled = true; return { ok: true }; } },
      1024,
      { signal: preAc.signal }
    ),
    (err) => err?.name === 'AbortError'
  );
  assert.equal(jsonCalled, false, 'res.json() should not be invoked when signal is already aborted');

  const liveAcJson = new AbortController();
  setTimeout(() => liveAcJson.abort(), 30);
  await assert.rejects(
    () => readResponseJsonLimited(
      { json: () => new Promise(() => {}) },
      1024,
      { signal: liveAcJson.signal, timeoutMs: 5000 }
    ),
    (err) => err?.name === 'AbortError'
  );
});

test('AUD-491: cache rejects NaN cachedAt, skips writes on cacheTtlMs:0, prunes ttlMs:0/missing-img/orphans/stale tmp, and deletes old ext image', async () => {
  const rootDir = makeTmpDir('wave13-aud491-');
  const cacheDir = path.join(rootDir, 'cache');
  const artifactDir = path.join(rootDir, 'artifacts');
  fs.mkdirSync(cacheDir, { recursive: true });

  try {
    const targetUrl = 'https://example.com/aud491';
    const key = crypto.createHash('sha1').update(`en|${targetUrl}`).digest('hex').slice(0, 16);

    // 1) Non-numeric truthy cachedAt (ISO date string) must NOT bypass TTL forever
    const imgPath = path.join(cacheDir, `${key}.png`);
    const metaPath = path.join(cacheDir, `${key}.json`);
    fs.writeFileSync(imgPath, makeFakePngBuffer(1200, 'NAN_TEST'));
    fs.writeFileSync(
      metaPath,
      JSON.stringify({
        cachedAt: '2020-01-01T00:00:00.000Z',
        url: targetUrl,
        title: 'Corrupt Timestamp',
        host: 'example.com',
        sourceUrl: targetUrl,
        tokens: {},
        notesSummary: '',
        cachedImageFile: `${key}.png`,
      }),
      'utf8'
    );
    assert.equal(
      loadCachedReference(cacheDir, targetUrl, 60_000, 'en'),
      null,
      'Non-numeric ISO cachedAt must not bypass TTL expiration'
    );

    // 2) pruneWebRefCache cleans up corrupt timestamp, missing cachedImageFile, orphan images, and stale .tmp files
    const emptyImgMeta = path.join(cacheDir, 'empty-img.json');
    fs.writeFileSync(emptyImgMeta, JSON.stringify({ cachedAt: Date.now(), cachedImageFile: '' }), 'utf8');
    const orphanImg = path.join(cacheDir, 'orphan-unreferenced.png');
    fs.writeFileSync(orphanImg, makeFakePngBuffer(1200, 'ORPHAN'));
    const staleTmp = path.join(cacheDir, 'stale-write.json.1234.abcd.tmp');
    fs.writeFileSync(staleTmp, 'partial', 'utf8');
    const oldTime = new Date(Date.now() - 120_000);
    fs.utimesSync(staleTmp, oldTime, oldTime);
    const freshTmp = path.join(cacheDir, 'active-write.json.1234.ef01.tmp');
    fs.writeFileSync(freshTmp, 'in-progress', 'utf8');

    pruneWebRefCache(cacheDir, { ttlMs: 60_000 });
    assert.equal(fs.existsSync(metaPath), false, 'Corrupt NaN cachedAt entry must be pruned');
    assert.equal(fs.existsSync(imgPath), false, 'Image of pruned corrupt entry must be deleted');
    assert.equal(fs.existsSync(emptyImgMeta), false, 'Entry with empty cachedImageFile must be pruned');
    assert.equal(fs.existsSync(orphanImg), false, 'Unreferenced orphan image must be deleted');
    assert.equal(fs.existsSync(staleTmp), false, 'Stale .tmp file must be deleted');
    assert.equal(fs.existsSync(freshTmp), true, 'Fresh in-flight .tmp file must be preserved');
    fs.unlinkSync(freshTmp);

    // 3) cacheTtlMs: 0 skips writing to cache entirely
    const pngBuf = makeFakePngBuffer(1500, 'FIRST_PNG');
    const jpgBuf = makeFakeJpegBuffer(1500, 'SECOND_JPG');
    let mode = 'png';
    const fakeLookup = async () => [{ address: '93.184.216.34', family: 4 }];
    const fakeFetch = async (url) => {
      if (url === targetUrl) {
        const og = mode === 'png' ? 'https://example.com/hero.png' : 'https://example.com/hero.jpg';
        return new Response(
          `<html><head><title>Ref</title><meta property="og:image" content="${og}"></head><body style="background:#112233;color:#abcdef"></body></html>`,
          { status: 200, headers: { 'content-type': 'text/html' } }
        );
      }
      if (url.endsWith('.png')) {
        return new Response(pngBuf, { status: 200, headers: { 'content-type': 'image/png' } });
      }
      return new Response(jpgBuf, { status: 200, headers: { 'content-type': 'image/jpeg' } });
    };

    const zeroTtlRes = await fetchWebReferencesBatch([targetUrl], {
      cacheDir,
      artifactDir,
      lang: 'en',
      cacheTtlMs: 0,
      fastPng: true,
      lookupImpl: fakeLookup,
      fetchImpl: fakeFetch,
    });
    assert.equal(zeroTtlRes.ok, true);
    assert.deepEqual(fs.readdirSync(cacheDir), [], 'cacheTtlMs: 0 must not write entries into cacheDir');

    // 4) Extension change (.png -> .jpg) cleans up previous .png file instead of leaking it
    const firstRes = await fetchWebReferencesBatch([targetUrl], {
      cacheDir,
      artifactDir,
      lang: 'en',
      cacheTtlMs: 60_000,
      fastPng: true,
      lookupImpl: fakeLookup,
      fetchImpl: fakeFetch,
    });
    assert.equal(firstRes.ok, true);
    assert.equal(fs.existsSync(path.join(cacheDir, `${key}.png`)), true);

    // Expire entry timestamp so second fetch refreshes with .jpg
    const firstMeta = JSON.parse(fs.readFileSync(path.join(cacheDir, `${key}.json`), 'utf8'));
    firstMeta.cachedAt = Date.now() - 120_000;
    fs.writeFileSync(path.join(cacheDir, `${key}.json`), JSON.stringify(firstMeta), 'utf8');

    mode = 'jpg';
    const secondRes = await fetchWebReferencesBatch([targetUrl], {
      cacheDir,
      artifactDir,
      lang: 'en',
      cacheTtlMs: 60_000,
      fastPng: true,
      lookupImpl: fakeLookup,
      fetchImpl: fakeFetch,
    });
    assert.equal(secondRes.ok, true);
    assert.equal(fs.existsSync(path.join(cacheDir, `${key}.jpg`)), true, 'New .jpg cached image must exist');
    assert.equal(fs.existsSync(path.join(cacheDir, `${key}.png`)), false, 'Previous .png image must be deleted when ext changes');

    // 5) pruneWebRefCache(..., { ttlMs: 0 }) expires all entries
    pruneWebRefCache(cacheDir, { ttlMs: 0 });
    assert.deepEqual(fs.readdirSync(cacheDir), [], 'pruneWebRefCache with ttlMs: 0 must expire all entries');
  } finally {
    fs.rmSync(rootDir, { recursive: true, force: true });
  }
});

test('AUD-492: fetchWebReferencesBatch recovers from ENOENT/EBUSY TOCTOU race in fs.copyFileSync by falling back to live fetch', async () => {
  const rootDir = makeTmpDir('wave13-aud492-');
  const cacheDir = path.join(rootDir, 'cache');
  const artifactDir = path.join(rootDir, 'artifacts');
  fs.mkdirSync(cacheDir, { recursive: true });

  const origCopyFileSync = fs.copyFileSync;
  try {
    const targetUrl = 'https://example.com/aud492';
    const key = crypto.createHash('sha1').update(`en|${targetUrl}`).digest('hex').slice(0, 16);
    const cachedImg = path.join(cacheDir, `${key}.png`);
    const cachedMeta = path.join(cacheDir, `${key}.json`);

    const livePng = makeFakePngBuffer(1500, 'LIVE_FALLBACK_IMG');
    const fakeLookup = async () => [{ address: '93.184.216.34', family: 4 }];
    let fetchCalls = 0;
    const fakeFetch = async (url) => {
      fetchCalls += 1;
      if (url === targetUrl) {
        return new Response(
          '<html><head><title>Live Ref</title><meta property="og:image" content="https://example.com/live.png"></head><body style="background:#101010;color:#fafafa"></body></html>',
          { status: 200, headers: { 'content-type': 'text/html' } }
        );
      }
      return new Response(livePng, { status: 200, headers: { 'content-type': 'image/png' } });
    };

    for (const errCode of ['ENOENT', 'EBUSY']) {
      fs.writeFileSync(cachedImg, makeFakePngBuffer(1200, 'STALE_CACHED'));
      fs.writeFileSync(
        cachedMeta,
        JSON.stringify({
          cachedAt: Date.now(),
          url: targetUrl,
          title: 'Cached Ref',
          host: 'example.com',
          sourceUrl: targetUrl,
          tokens: {},
          notesSummary: '',
          cachedImageFile: `${key}.png`,
        }),
        'utf8'
      );

      let injected = false;
      fs.copyFileSync = function patchedCopyFileSync(src, dest, ...rest) {
        if (!injected && path.resolve(String(src)) === path.resolve(cachedImg)) {
          injected = true;
          const e = new Error(`Simulated ${errCode}`);
          e.code = errCode;
          throw e;
        }
        return origCopyFileSync.call(fs, src, dest, ...rest);
      };

      fetchCalls = 0;
      const res = await fetchWebReferencesBatch([targetUrl], {
        cacheDir,
        artifactDir,
        lang: 'en',
        cacheTtlMs: 60_000,
        fastPng: true,
        lookupImpl: fakeLookup,
        fetchImpl: fakeFetch,
      });

      assert.equal(injected, true, `Should have hit TOCTOU copyFileSync path for ${errCode}`);
      assert.equal(res.ok, true, `Batch must recover on ${errCode} instead of crashing`);
      assert.equal(res.cacheHits, 0, `${errCode} copy failure must be treated as cache miss`);
      assert.equal(res.cards.length, 1);
      assert.equal(res.cards[0].fromCache, false);
      assert.ok(fetchCalls >= 1, 'Should fall through to live fetch');
      assert.equal(fs.readFileSync(res.cards[0].imagePath).includes('LIVE_FALLBACK_IMG'), true);
    }
  } finally {
    fs.copyFileSync = origCopyFileSync;
    fs.rmSync(rootDir, { recursive: true, force: true });
  }
});

test('AUD-493: fetch-web-refs.mjs CLI exits non-zero when ok:false and rejects missing values for value-taking flags', () => {
  const workDir = makeTmpDir('wave13-aud493-');
  try {
    // 1) Empty URLs -> res.ok === false -> exit 1
    const emptyRes = runCli(FETCH_WEB_REFS_CLI, ['--artifact-dir', path.join(workDir, 'out')], { cwd: workDir });
    assert.equal(emptyRes.code, 1, 'CLI must exit non-zero when fetchWebReferencesBatch returns ok:false');
    const parsedEmpty = JSON.parse(emptyRes.stdout);
    assert.equal(parsedEmpty.ok, false);

    // 2) All URLs blocked/invalid -> res.ok === false -> exit 1
    const blockedRes = runCli(
      FETCH_WEB_REFS_CLI,
      ['http://127.0.0.1/private', '--artifact-dir', path.join(workDir, 'out2')],
      { cwd: workDir }
    );
    assert.equal(blockedRes.code, 1, 'CLI must exit non-zero when all URLs are blocked');
    const parsedBlocked = JSON.parse(blockedRes.stdout);
    assert.equal(parsedBlocked.ok, false);

    // 3) Adjacent flag after value-taking flag must NOT be swallowed as a value
    const missingFlagCases = [
      ['--artifact-dir', '--no-cache', 'https://example.com'],
      ['--cache-dir', '--fast-png', 'https://example.com'],
      ['--limit', '--no-cache', 'https://example.com'],
      ['--timeout', '--fast-png', 'https://example.com'],
      ['--title', '--no-cache', 'https://example.com'],
      ['--lang', '--no-cache', 'https://example.com'],
      ['--artifact-dir'],
    ];
    for (const cliArgs of missingFlagCases) {
      const flagRes = runCli(FETCH_WEB_REFS_CLI, cliArgs, { cwd: workDir });
      assert.equal(flagRes.code, 1, `Expected non-zero exit for args: ${cliArgs.join(' ')}`);
      const parsed = JSON.parse(flagRes.stdout);
      assert.equal(parsed.ok, false);
      assert.match(parsed.error, /Missing value for --/);
    }
    assert.equal(
      fs.existsSync(path.join(workDir, '--no-cache')),
      false,
      'Must never create a directory named --no-cache from a swallowed flag'
    );
  } finally {
    fs.rmSync(workDir, { recursive: true, force: true });
  }
});

test('AUD-571: runCodemod does not destroy a single-file symlink passed as rootDir', () => {
  const tmpDir = makeTmpDir('wave13-aud571-');
  const origLstatSync = fs.lstatSync;
  try {
    const realFile = path.join(tmpDir, 'real-target.js');
    const linkFile = path.join(tmpDir, 'link-target.js');
    fs.writeFileSync(realFile, 'export const oldSym = 1;\n', 'utf8');

    // 1) Deterministic cross-platform check: lstatSync reports symlink while statSync follows to regular file
    fs.lstatSync = function patchedLstatSync(p, ...rest) {
      if (path.resolve(String(p)) === path.resolve(realFile)) {
        return {
          isSymbolicLink: () => true,
          isFile: () => false,
          isDirectory: () => false,
        };
      }
      return origLstatSync.call(fs, p, ...rest);
    };
    const simulatedRes = runCodemod({
      rootDir: realFile,
      find: 'oldSym',
      replace: 'newSym',
      extensions: ['.js'],
    });
    fs.lstatSync = origLstatSync;
    assert.equal(simulatedRes.ok, true);
    assert.equal(simulatedRes.scannedFiles, 0, 'collectFiles must check lstatSync and skip single-file symlinks');
    assert.equal(simulatedRes.modifiedFiles.length, 0);
    assert.equal(fs.readFileSync(realFile, 'utf8'), 'export const oldSym = 1;\n', 'Symlinked single-file rootDir must not be overwritten');

    // 2) Real OS symlink check when permitted by host OS privileges
    let symlinkCreated = false;
    try {
      fs.symlinkSync(realFile, linkFile, 'file');
      symlinkCreated = true;
    } catch (err) {
      if (!(process.platform === 'win32' && (err?.code === 'EPERM' || err?.code === 'EACCES'))) {
        throw err;
      }
    }
    if (symlinkCreated) {
      const realRes = runCodemod({
        rootDir: linkFile,
        find: 'oldSym',
        replace: 'newSym',
        extensions: ['.js'],
      });
      assert.equal(realRes.ok, true);
      assert.equal(fs.lstatSync(linkFile).isSymbolicLink(), true, 'Symlink rootDir must never be replaced with a regular file');
      assert.equal(realRes.scannedFiles, 0, 'Single-file symlink must be skipped consistently with directory traversal');
      assert.equal(fs.readFileSync(realFile, 'utf8'), 'export const oldSym = 1;\n');
    }
  } finally {
    fs.lstatSync = origLstatSync;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('AUD-572, AUD-573, AUD-574: runCodemod validates rootDir, trims/validates extensions, and CLI requires --replace', () => {
  const tmpDir = makeTmpDir('wave13-aud572-');
  try {
    const jsFile = path.join(tmpDir, 'sample.js');
    const mjsFile = path.join(tmpDir, 'sample.mjs');
    fs.writeFileSync(jsFile, 'export const fooVal = 1;\n', 'utf8');
    fs.writeFileSync(mjsFile, 'export const fooVal = 2;\n', 'utf8');

    // AUD-572: empty / whitespace / non-string rootDir must fail instead of mutating process.cwd()
    for (const badRoot of ['', '   ', null, 123, {}]) {
      const badRes = runCodemod({ rootDir: badRoot, find: 'fooVal', replace: 'barVal' });
      assert.equal(badRes.ok, false, `Expected failure for rootDir=${JSON.stringify(badRoot)}`);
      assert.match(badRes.error, /Invalid rootDir/);
    }
    const cliEmptyRoot = runCli(RUN_CODEMOD_CLI, ['', '--find', 'fooVal', '--replace', 'barVal']);
    assert.equal(cliEmptyRoot.code, 1, 'CLI must reject empty string rootDir');
    assert.match(JSON.parse(cliEmptyRoot.stdout).error, /Invalid rootDir/);

    // AUD-574: whitespace-padded extensions normalize properly; empty/dot-only extensions fail fast
    const paddedRes = runCodemod({
      rootDir: tmpDir,
      find: 'fooVal',
      replace: 'barVal',
      extensions: [' js ', ' .MJS '],
      dryRun: true,
    });
    assert.equal(paddedRes.ok, true);
    assert.equal(paddedRes.scannedFiles, 2, 'Trimmed extensions [" js ", " .MJS "] must match .js and .mjs files');
    assert.equal(paddedRes.modifiedFiles.length, 2);

    for (const badExts of [[''], ['   '], ['.'], ['..'], []]) {
      const extRes = runCodemod({ rootDir: tmpDir, find: 'fooVal', replace: 'barVal', extensions: badExts });
      assert.equal(extRes.ok, false, `Expected failure for extensions=${JSON.stringify(badExts)}`);
      assert.match(extRes.error, /At least one valid extension/);
    }
    for (const cliExtArgs of [
      [tmpDir, '--find', 'fooVal', '--replace', 'barVal', '--ext='],
      [tmpDir, '--find', 'fooVal', '--replace', 'barVal', '--ext=,'],
      [tmpDir, '--find', 'fooVal', '--replace', 'barVal', '--ext', '.'],
    ]) {
      const extCli = runCli(RUN_CODEMOD_CLI, cliExtArgs);
      assert.equal(extCli.code, 1, `CLI must fail on empty/invalid --ext: ${cliExtArgs.join(' ')}`);
      assert.match(JSON.parse(extCli.stdout).error, /At least one valid extension/);
    }

    // AUD-573: omitting --replace on CLI must fail without deleting matches
    const missingReplace = runCli(RUN_CODEMOD_CLI, [tmpDir, '--find', 'fooVal']);
    assert.equal(missingReplace.code, 1, 'CLI must exit 1 when --replace is omitted');
    assert.match(JSON.parse(missingReplace.stdout).error, /Missing required flag: --replace/);
    assert.equal(fs.readFileSync(jsFile, 'utf8'), 'export const fooVal = 1;\n', 'Target file must remain untouched');

    // Explicit --replace "" and --replace= must still work for intentional deletions
    const delFile = path.join(tmpDir, 'notes.md');
    fs.writeFileSync(delFile, 'hello REMOVE_ME world\n', 'utf8');
    const explicitEmpty = runCli(RUN_CODEMOD_CLI, [delFile, '--find', 'REMOVE_ME ', '--replace=']);
    assert.equal(explicitEmpty.code, 0, `Explicit --replace= should succeed: ${explicitEmpty.stdout}`);
    assert.equal(fs.readFileSync(delFile, 'utf8'), 'hello world\n');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('AUD-605 & AUD-607: audit-github-publish catches file:///Users and file:///home leaks and rejects Windows drive paths in Markdown links', () => {
  // AUD-605: file:///Users/<name> and file:///home/<name> detection
  const userLeak = scanTextForFingerprints(
    'const u = "file:///Users/SecretOwner/project";',
    'src/a.js',
    { currentUsername: 'SecretOwner' }
  );
  assert.equal(userLeak.some((f) => f.ruleId === 'machine_user_path'), true, 'Must catch current username in file:///Users/ URI');
  assert.equal(userLeak.length, 1, 'Must deduplicate machine_user_path vs abs_home_path at same offset');

  const homeLeak = scanTextForFingerprints(
    '[spec](file:///home/jdoe_dev/work/doc.md)',
    'README.md',
    { currentUsername: 'otheruser' }
  );
  assert.equal(homeLeak.some((f) => f.ruleId === 'abs_home_path'), true, 'Must catch file:///home/<name> in Markdown');

  const otherUserJs = scanTextForFingerprints(
    'const uri = "FILE:///Users/BobSmith/repo";',
    'src/b.js',
    { currentUsername: 'SecretOwner' }
  );
  assert.equal(otherUserJs.some((f) => f.ruleId === 'abs_home_path'), true, 'Must catch uppercase FILE:///Users/<name>');

  // Must NOT false-positive on normal HTTP/HTTPS URLs containing /Users/ or /home/
  const benignHttp = scanTextForFingerprints(
    'const api = "https://example.com/Users/SecretOwner/profile";\nconst p = "http://docs.example.org/home/alice";',
    'src/c.js',
    { currentUsername: 'SecretOwner' }
  );
  assert.equal(benignHttp.length, 0, 'Must not flag https://example.com/Users/... or http://.../home/...');

  // Long line (>8192 chars) crossing chunk boundary right between file:// and /Users/
  const padding = ' '.repeat(8185);
  const chunkedLeak = scanTextForFingerprints(
    `${padding}file:///Users/SecretOwner/project`,
    'src/long.js',
    { currentUsername: 'SecretOwner' }
  );
  assert.equal(
    chunkedLeak.some((f) => f.ruleId === 'machine_user_path'),
    true,
    'Must catch file:///Users/<name> across chunkAuditLine boundary'
  );

  // AUD-607: checkMarkdownLinks must flag Windows drive paths instead of treating them as external URI schemes
  const tmpRepo = makeTmpDir('wave13-aud607-');
  try {
    fs.writeFileSync(path.join(tmpRepo, 'local.md'), '# ok\n', 'utf8');
    const md = [
      '[Guide](D:/local/secret.md)',
      '[Spec](C:\\work\\doc.md)',
      '[ValidRel](local.md)',
      '[External](https://example.com/path)',
      '[Mail](mailto:test@example.com)',
      '[Phone](tel:+123456789)',
      '[Anchor](#heading)',
      '[Proto](//cdn.example.com/app.js)',
    ].join('\n');

    const mdFindings = checkMarkdownLinks(md, 'README.md', tmpRepo);
    assert.equal(mdFindings.length, 2, `Expected exactly 2 broken_md_link findings, got: ${JSON.stringify(mdFindings)}`);
    assert.ok(mdFindings.every((f) => f.ruleId === 'broken_md_link'));
    assert.match(mdFindings[0].message, /escapes repository root.*D:\/local\/secret\.md/);
    assert.match(mdFindings[1].message, /escapes repository root.*C:\\work\\doc\.md/);
  } finally {
    fs.rmSync(tmpRepo, { recursive: true, force: true });
  }
});
