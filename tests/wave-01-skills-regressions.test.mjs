import { makeTempDir, registerSuiteLifecycle } from './helpers/router-test-env.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fetchWebReferencesBatch } from '../skills/ui-ux-design-system/scripts/fetch-web-refs.mjs';
import { runCodemod } from '../skills/ast-codemod-refactor/scripts/run-codemod.mjs';

registerSuiteLifecycle(test);

const MAX_IMAGE_BYTES = 5 * 1024 * 1024;
const PUBLIC_DNS_LOOKUP = async () => [{ address: '93.184.216.34', family: 4 }];

function makeFakePngBuffer(totalBytes, marker = '', tailMarker = '') {
  const sig = Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
  ]);
  const buf = Buffer.alloc(Math.max(totalBytes, sig.length + marker.length + tailMarker.length + 16), 0x20);
  sig.copy(buf, 0);
  if (marker) {
    Buffer.from(marker, 'utf8').copy(buf, sig.length);
  }
  if (tailMarker) {
    const tail = Buffer.from(tailMarker, 'utf8');
    tail.copy(buf, buf.length - tail.length);
  }
  return buf;
}

function makeFakeJpegBuffer(totalBytes, marker = '') {
  const sig = Buffer.from([0xff, 0xd8, 0xff, 0xe0, 0x00, 0x10, 0x4a, 0x46, 0x49, 0x46, 0x00, 0x01]);
  const buf = Buffer.alloc(Math.max(totalBytes, sig.length + marker.length + 16), 0x41);
  sig.copy(buf, 0);
  if (marker) {
    Buffer.from(marker, 'utf8').copy(buf, sig.length);
  }
  return buf;
}

function makeChunkedStreamResponse(buf, chunkSize = 256 * 1024) {
  let offset = 0;
  let cancelled = false;
  const body = {
    getReader() {
      return {
        async read() {
          if (cancelled || offset >= buf.length) {
            return { done: true, value: undefined };
          }
          const end = Math.min(buf.length, offset + chunkSize);
          const slice = buf.subarray(offset, end);
          offset = end;
          return { done: false, value: slice };
        },
        async cancel() {
          cancelled = true;
        },
        releaseLock() {},
      };
    },
    async cancel() {
      cancelled = true;
    },
  };
  return {
    res: {
      ok: true,
      status: 200,
      headers: { get: () => 'image/png' },
      body,
    },
    wasCancelled: () => cancelled,
  };
}

test('AUD-487: fetchWebReferencesBatch rejects images exceeding MAX_IMAGE_BYTES instead of saving/caching truncated corrupt files', async () => {
  const tmpDir = makeTempDir('amr-aud487-');

  // Case 1: CodePen directImageUrl streams > MAX_IMAGE_BYTES -> skipped, fallback og:image saved & cached intact
  const oversizedPng = makeFakePngBuffer(MAX_IMAGE_BYTES + 1024, 'OVERSIZED_STREAM_IMG');
  const fallbackPng = makeFakePngBuffer(2048, 'VALID_FALLBACK_IMG');
  const streamWrap = makeChunkedStreamResponse(oversizedPng, 512 * 1024);

  const outDir1 = path.join(tmpDir, 'out-1');
  const cacheDir1 = path.join(tmpDir, 'cache-1');
  const penUrl = 'https://codepen.io/alice/pen/AbCdEf';
  const directLargeUrl = 'https://codepen.io/alice/pen/AbCdEf/image/large.png';
  const fallbackImgUrl = 'https://cdn.example.com/fallback.png';

  const res1 = await fetchWebReferencesBatch([penUrl], {
    artifactDir: outDir1,
    cacheDir: cacheDir1,
    allowHeadlessFallback: false,
    fastPng: true,
    lookupImpl: PUBLIC_DNS_LOOKUP,
    fetchImpl: async (url) => {
      if (url.includes('codepen.io/api/oembed')) {
        return {
          ok: true,
          status: 200,
          text: async () => JSON.stringify({ title: 'Neon Card Demo' }),
        };
      }
      if (url === penUrl) {
        return {
          ok: true,
          status: 200,
          text: async () => `<!doctype html><html><head><title>Neon Card</title><meta property="og:image" content="${fallbackImgUrl}"></head><body></body></html>`,
        };
      }
      if (url === directLargeUrl) {
        return streamWrap.res;
      }
      if (url === fallbackImgUrl) {
        return {
          ok: true,
          status: 200,
          arrayBuffer: async () => fallbackPng.buffer.slice(fallbackPng.byteOffset, fallbackPng.byteOffset + fallbackPng.byteLength),
        };
      }
      throw new Error(`Unexpected URL: ${url}`);
    },
  });

  assert.equal(res1.ok, true);
  assert.equal(res1.cards.length, 1);
  assert.equal(streamWrap.wasCancelled(), true, 'Oversized image stream must be cancelled once limit is exceeded');
  const saved1 = fs.readFileSync(res1.cards[0].imagePath);
  assert.equal(saved1.length, fallbackPng.length);
  assert.equal(saved1.includes(Buffer.from('VALID_FALLBACK_IMG')), true);
  assert.equal(saved1.includes(Buffer.from('OVERSIZED_STREAM_IMG')), false);

  // Case 2: Only candidate exceeds MAX_IMAGE_BYTES via arrayBuffer() -> not saved/cached as truncated 5 MB JPEG; falls back to swatch PNG
  const oversizedJpg = makeFakeJpegBuffer(MAX_IMAGE_BYTES + 512, 'OVERSIZED_JPEG_TRUNCATED');
  const outDir2 = path.join(tmpDir, 'out-2');
  const cacheDir2 = path.join(tmpDir, 'cache-2');
  const pageUrl2 = 'https://example.com/hero';
  const hugeJpgUrl = 'https://example.com/huge.jpg';

  const res2 = await fetchWebReferencesBatch([pageUrl2], {
    artifactDir: outDir2,
    cacheDir: cacheDir2,
    allowHeadlessFallback: false,
    fastPng: true,
    lookupImpl: PUBLIC_DNS_LOOKUP,
    fetchImpl: async (url) => {
      if (url === pageUrl2) {
        return {
          ok: true,
          status: 200,
          text: async () => `<!doctype html><html><head><title>Hero Page</title><meta property="og:image" content="${hugeJpgUrl}"></head><body></body></html>`,
        };
      }
      if (url === hugeJpgUrl) {
        return {
          ok: true,
          status: 200,
          arrayBuffer: async () => oversizedJpg.buffer.slice(oversizedJpg.byteOffset, oversizedJpg.byteOffset + oversizedJpg.byteLength),
        };
      }
      throw new Error(`Unexpected URL: ${url}`);
    },
  });

  assert.equal(res2.ok, true);
  assert.equal(res2.cards.length, 1);
  assert.equal(path.extname(res2.cards[0].imagePath), '.png', 'Must fall back to swatch PNG instead of saving truncated .jpg');
  const saved2 = fs.readFileSync(res2.cards[0].imagePath);
  assert.ok(saved2.length < MAX_IMAGE_BYTES, `Fallback swatch must not be a truncated 5 MB file (got ${saved2.length} bytes)`);
  assert.equal(saved2.includes(Buffer.from('OVERSIZED_JPEG_TRUNCATED')), false);
  const cachedFiles2 = fs.readdirSync(cacheDir2);
  assert.equal(cachedFiles2.some((f) => f.endsWith('.jpg')), false, 'Truncated oversized JPEG must never be persisted to cache');

  // Case 3: Boundary image of exact MAX_IMAGE_BYTES is accepted intact
  const exactPng = makeFakePngBuffer(MAX_IMAGE_BYTES, 'EXACT_LIMIT_HEAD', 'EXACT_LIMIT_TAIL');
  const outDir3 = path.join(tmpDir, 'out-3');
  const cacheDir3 = path.join(tmpDir, 'cache-3');
  const pageUrl3 = 'https://example.com/exact';
  const exactPngUrl = 'https://example.com/exact.png';

  const res3 = await fetchWebReferencesBatch([pageUrl3], {
    artifactDir: outDir3,
    cacheDir: cacheDir3,
    allowHeadlessFallback: false,
    fastPng: true,
    lookupImpl: PUBLIC_DNS_LOOKUP,
    fetchImpl: async (url) => {
      if (url === pageUrl3) {
        return {
          ok: true,
          status: 200,
          text: async () => `<!doctype html><html><head><title>Exact Page</title><meta property="og:image" content="${exactPngUrl}"></head><body></body></html>`,
        };
      }
      if (url === exactPngUrl) {
        return {
          ok: true,
          status: 200,
          arrayBuffer: async () => exactPng.buffer.slice(exactPng.byteOffset, exactPng.byteOffset + exactPng.byteLength),
        };
      }
      throw new Error(`Unexpected URL: ${url}`);
    },
  });

  assert.equal(res3.ok, true);
  assert.equal(res3.cards.length, 1);
  const saved3 = fs.readFileSync(res3.cards[0].imagePath);
  assert.equal(saved3.length, MAX_IMAGE_BYTES);
  assert.equal(saved3.includes(Buffer.from('EXACT_LIMIT_TAIL')), true);
});

function createPosixFsHarness(initialModes, { umask = 0o022, failRenameFor = null } = {}) {
  const virtualModes = new Map();
  for (const [p, m] of Object.entries(initialModes)) {
    virtualModes.set(path.resolve(p), m);
  }
  const ops = [];
  const maxObservedModeForTarget = new Map();

  const recordModeExposure = (targetPath, mode) => {
    const prev = maxObservedModeForTarget.get(targetPath) ?? 0;
    maxObservedModeForTarget.set(targetPath, prev | mode);
  };

  const fsImpl = {
    readFileSync(p, enc) {
      return fs.readFileSync(p, enc);
    },
    statSync(p) {
      const realStat = fs.statSync(p);
      const abs = path.resolve(p);
      if (virtualModes.has(abs)) {
        return Object.assign(Object.create(Object.getPrototypeOf(realStat)), realStat, {
          mode: 0o100000 | virtualModes.get(abs),
        });
      }
      return realStat;
    },
    writeFileSync(p, data, opts) {
      const abs = path.resolve(p);
      const requestedMode = typeof opts === 'object' && opts && typeof opts.mode === 'number' ? opts.mode : 0o666;
      const effectiveMode = requestedMode & ~umask;
      virtualModes.set(abs, effectiveMode);
      ops.push({ op: 'writeFileSync', path: abs, requestedMode, effectiveMode });
      const baseTarget = abs.replace(/\.\d+\.[0-9a-f]+\.tmp$/i, '');
      recordModeExposure(baseTarget, effectiveMode);
      // Forward actual write on disk without Windows read-only mode quirks
      fs.writeFileSync(p, data, 'utf8');
    },
    chmodSync(p, mode) {
      const abs = path.resolve(p);
      virtualModes.set(abs, mode & 0o7777);
      ops.push({ op: 'chmodSync', path: abs, mode: mode & 0o7777 });
      const baseTarget = abs.replace(/\.\d+\.[0-9a-f]+\.tmp$/i, '');
      recordModeExposure(baseTarget, mode & 0o7777);
    },
    renameSync(src, dest) {
      const absSrc = path.resolve(src);
      const absDest = path.resolve(dest);
      ops.push({ op: 'renameSync', src: absSrc, dest: absDest, srcMode: virtualModes.get(absSrc) });
      if (failRenameFor && absDest === path.resolve(failRenameFor)) {
        const err = new Error(`EACCES: permission denied, rename '${src}' -> '${dest}'`);
        err.code = 'EACCES';
        throw err;
      }
      fs.renameSync(src, dest);
      if (virtualModes.has(absSrc)) {
        const movedMode = virtualModes.get(absSrc);
        virtualModes.set(absDest, movedMode);
        virtualModes.delete(absSrc);
        recordModeExposure(absDest, movedMode);
      }
    },
    existsSync(p) {
      return fs.existsSync(p);
    },
    unlinkSync(p) {
      const abs = path.resolve(p);
      ops.push({ op: 'unlinkSync', path: abs });
      virtualModes.delete(abs);
      fs.unlinkSync(p);
    },
  };

  return { fsImpl, virtualModes, ops, maxObservedModeForTarget };
}

test('AUD-570: runCodemod preserves POSIX permissions (0o755, 0o600, 0o775) before rename without widening restricted files', () => {
  const dir = makeTempDir('amr-aud570-ok-');
  const cliFile = path.join(dir, 'cli.mjs');
  const secretFile = path.join(dir, 'secret.mjs');
  const sharedFile = path.join(dir, 'shared.mjs');

  fs.writeFileSync(cliFile, '#!/usr/bin/env node\nexport const oldSym = 1;\n', 'utf8');
  fs.writeFileSync(secretFile, 'export const oldSym = "secret";\n', 'utf8');
  fs.writeFileSync(sharedFile, 'export const oldSym = 3;\n', 'utf8');

  const harness = createPosixFsHarness(
    {
      [cliFile]: 0o755,
      [secretFile]: 0o600,
      [sharedFile]: 0o775,
    },
    { umask: 0o022 }
  );

  const res = runCodemod({
    rootDir: dir,
    find: 'oldSym',
    replace: 'newSym',
    extensions: ['.mjs'],
    platform: 'linux',
    fsImpl: harness.fsImpl,
  });

  assert.equal(res.ok, true);
  assert.equal(res.modifiedFiles.length, 3);
  assert.equal(fs.readFileSync(cliFile, 'utf8'), '#!/usr/bin/env node\nexport const newSym = 1;\n');
  assert.equal(fs.readFileSync(secretFile, 'utf8'), 'export const newSym = "secret";\n');
  assert.equal(fs.readFileSync(sharedFile, 'utf8'), 'export const newSym = 3;\n');

  // Final POSIX modes must match original modes exactly
  assert.equal(harness.virtualModes.get(path.resolve(cliFile)), 0o755);
  assert.equal(harness.virtualModes.get(path.resolve(secretFile)), 0o600);
  assert.equal(harness.virtualModes.get(path.resolve(sharedFile)), 0o775);

  // Restricted 0o600 file (and its temp file) must NEVER be temporarily widened (e.g. to 0o644)
  assert.equal(
    harness.maxObservedModeForTarget.get(path.resolve(secretFile)) & ~0o600,
    0,
    `Restricted 0o600 file was widened during write: 0o${(harness.maxObservedModeForTarget.get(path.resolve(secretFile)) || 0).toString(8)}`
  );

  // chmodSync must happen strictly BEFORE renameSync for each target file
  for (const [filePath, expectedMode] of [
    [cliFile, 0o755],
    [secretFile, 0o600],
    [sharedFile, 0o775],
  ]) {
    const abs = path.resolve(filePath);
    const renameIdx = harness.ops.findIndex((o) => o.op === 'renameSync' && o.dest === abs);
    assert.ok(renameIdx > 0, `Expected renameSync for ${filePath}`);
    const tmpSrc = harness.ops[renameIdx].src;
    const chmodIdx = harness.ops.findIndex((o) => o.op === 'chmodSync' && o.path === tmpSrc && o.mode === expectedMode);
    assert.ok(chmodIdx >= 0 && chmodIdx < renameIdx, `Expected chmodSync(${tmpSrc}, 0o${expectedMode.toString(8)}) before renameSync`);
    assert.equal(harness.ops[renameIdx].srcMode, expectedMode);
  }
});

test('AUD-570: runCodemod Pass 2 rollback restores original content and original POSIX modes without leaving temp files', () => {
  const dir = makeTempDir('amr-aud570-rb-');
  const fileA = path.join(dir, 'a-exec.mjs');
  const fileB = path.join(dir, 'b-secret.mjs');
  const fileC = path.join(dir, 'c-fail.mjs');

  const origA = '#!/usr/bin/env node\nexport const oldSym = "A";\n';
  const origB = 'export const oldSym = "B";\n';
  const origC = 'export const oldSym = "C";\n';

  fs.writeFileSync(fileA, origA, 'utf8');
  fs.writeFileSync(fileB, origB, 'utf8');
  fs.writeFileSync(fileC, origC, 'utf8');

  const harness = createPosixFsHarness(
    {
      [fileA]: 0o755,
      [fileB]: 0o600,
      [fileC]: 0o644,
    },
    { umask: 0o022, failRenameFor: fileC }
  );

  const res = runCodemod({
    rootDir: dir,
    find: 'oldSym',
    replace: 'newSym',
    extensions: ['.mjs'],
    platform: 'linux',
    fsImpl: harness.fsImpl,
  });

  assert.equal(res.ok, false);
  assert.equal(res.modifiedFiles.length, 0);
  assert.equal(fs.readFileSync(fileA, 'utf8'), origA);
  assert.equal(fs.readFileSync(fileB, 'utf8'), origB);
  assert.equal(fs.readFileSync(fileC, 'utf8'), origC);

  // Original POSIX modes must be restored on rollback
  assert.equal(harness.virtualModes.get(path.resolve(fileA)), 0o755);
  assert.equal(harness.virtualModes.get(path.resolve(fileB)), 0o600);
  assert.equal(harness.virtualModes.get(path.resolve(fileC)), 0o644);

  // Restricted 0o600 file must never be widened during initial write OR rollback
  assert.equal(harness.maxObservedModeForTarget.get(path.resolve(fileB)) & ~0o600, 0);

  // Both a-exec.mjs and b-secret.mjs were written and then rolled back via 2 renames each, with chmodSync before every rename
  for (const [filePath, expectedMode] of [
    [fileA, 0o755],
    [fileB, 0o600],
  ]) {
    const abs = path.resolve(filePath);
    const renames = harness.ops.filter((o) => o.op === 'renameSync' && o.dest === abs);
    assert.equal(renames.length, 2, `Expected initial write + rollback rename for ${filePath}`);
    for (const r of renames) {
      assert.equal(r.srcMode, expectedMode);
    }
  }

  // Failed temp file for fileC must be cleaned up
  const leftoverTmp = fs.readdirSync(dir).filter((name) => name.endsWith('.tmp'));
  assert.deepEqual(leftoverTmp, []);
});

test('AUD-570: runCodemod real-FS end-to-end preserves POSIX modes on non-win32 and writes cleanly on win32', () => {
  const dir = makeTempDir('amr-aud570-real-');
  const execFile = path.join(dir, 'bin.mjs');
  const secretFile = path.join(dir, 'priv.mjs');

  fs.writeFileSync(execFile, '#!/usr/bin/env node\nexport const oldVal = 10;\n', 'utf8');
  fs.writeFileSync(secretFile, 'export const oldVal = 20;\n', 'utf8');

  if (process.platform !== 'win32') {
    fs.chmodSync(execFile, 0o755);
    fs.chmodSync(secretFile, 0o600);
  }

  const res = runCodemod({
    rootDir: dir,
    find: 'oldVal',
    replace: 'newVal',
    extensions: ['.mjs'],
  });

  assert.equal(res.ok, true);
  assert.equal(res.modifiedFiles.length, 2);
  assert.equal(fs.readFileSync(execFile, 'utf8'), '#!/usr/bin/env node\nexport const newVal = 10;\n');
  assert.equal(fs.readFileSync(secretFile, 'utf8'), 'export const newVal = 20;\n');

  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(execFile).mode & 0o7777, 0o755);
    assert.equal(fs.statSync(secretFile).mode & 0o7777, 0o600);
  }

  const leftoverTmp = fs.readdirSync(dir).filter((name) => name.endsWith('.tmp'));
  assert.deepEqual(leftoverTmp, []);
});
