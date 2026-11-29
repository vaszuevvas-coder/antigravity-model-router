import { registerSuiteLifecycle, makeTempDir } from './helpers/router-test-env.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import {
  chunkFileForVectors,
  formatContextualHeader,
  getVectorBlobCachePaths,
  indexSingleFileVector,
  indexWorkspaceVectors,
  loadWorkspaceVectorStore,
  readCachedSentinelSymbolCards,
} from '../core/local-gpu-engine.mjs';

const tempDirs = [];
registerSuiteLifecycle(test, {
  cleanupFns: [
    () => {
      for (const dir of tempDirs) {
        try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }); } catch {}
      }
    },
  ],
});

function makeMockEmbedder() {
  let calls = 0;
  let embeddedTextsCount = 0;
  const embedBatchFn = async (texts) => {
    calls += 1;
    embeddedTextsCount += texts.length;
    const embeddings = texts.map((t) => {
      const vec = new Float32Array(128);
      const h = crypto.createHash('sha256').update(String(t || '')).digest();
      let sumSq = 0;
      for (let i = 0; i < 128; i++) {
        const v = (h[i % h.length] - 128) / 128;
        vec[i] = v;
        sumSq += v * v;
      }
      const norm = Math.sqrt(sumSq) || 1;
      for (let i = 0; i < 128; i++) vec[i] /= norm;
      return vec;
    });
    return { ok: true, model: 'qwen3-embedding:0.6b', embeddings };
  };
  return {
    embedBatchFn,
    getStats: () => ({ calls, embeddedTextsCount }),
    resetStats: () => { calls = 0; embeddedTextsCount = 0; },
  };
}

function buildRamFilesMap(filesObj) {
  const m = new Map();
  for (const [rel, content] of Object.entries(filesObj)) {
    const buf = Buffer.from(content, 'utf8');
    m.set(rel, {
      relPath: rel,
      ext: path.extname(rel).toLowerCase(),
      sizeBytes: buf.byteLength,
      buf,
      sha1: crypto.createHash('sha1').update(buf).digest('hex').slice(0, 16),
    });
  }
  return m;
}

test('Stage 3.1: SHA-256 blob cache reuses embeddings across path renames, branch switches, and git worktrees with 0 embed calls', async () => {
  const cacheDir = makeTempDir('amr-v412-veccache-');
  const wsMain = makeTempDir('amr-v412-ws-main-');
  const wsWorktree = makeTempDir('amr-v412-ws-wt-');
  tempDirs.push(cacheDir, wsMain, wsWorktree);

  const cfgOverride = {
    gpuEnabled: true,
    gpuSemanticSearch: true,
    gpuEmbedModel: 'qwen3-embedding:0.6b',
    gpuEmbedDim: 128,
  };
  const codeAlpha = [
    'export function computeOrderTotal(items, taxRate = 0.2) {',
    '  const subtotal = items.reduce((acc, item) => acc + item.price * item.qty, 0);',
    '  return Number((subtotal * (1 + taxRate)).toFixed(2));',
    '}',
    '',
  ].join('\n');
  const codeBeta = [
    'export function formatCurrencyRub(amount) {',
    '  return `${Number(amount || 0).toFixed(2)} RUB`;',
    '}',
    '',
  ].join('\n');

  const mock = makeMockEmbedder();

  // 1) Initial indexing in wsMain -> calls mock embedder once
  const res1 = await indexWorkspaceVectors(wsMain, buildRamFilesMap({ 'src/calc.mjs': codeAlpha }), {
    cacheDir,
    cfgOverride,
    embedBatchFn: mock.embedBatchFn,
    skipThermalGuard: true,
  });
  assert.equal(res1.ok, true);
  assert.equal(res1.indexedNow, 1);
  assert.equal(res1.blobCacheHits, 0);
  assert.equal(mock.getStats().calls, 1);

  const blobPaths = getVectorBlobCachePaths('qwen3-embedding:0.6b', 128, { cacheDir });
  assert.equal(fs.existsSync(blobPaths.metaPath), true);
  assert.equal(fs.existsSync(blobPaths.binPath), true);

  // 2) Parallel git worktree with different root & path -> 0 embed calls via SHA-256 blobHash hit!
  mock.resetStats();
  const resWorktree = await indexWorkspaceVectors(wsWorktree, buildRamFilesMap({ 'lib/renamed-calc.mjs': codeAlpha }), {
    cacheDir,
    cfgOverride,
    embedBatchFn: mock.embedBatchFn,
    skipThermalGuard: true,
  });
  assert.equal(resWorktree.ok, true);
  assert.equal(resWorktree.blobCacheHits, 1);
  assert.equal(resWorktree.embeddedChunks, 0);
  assert.equal(mock.getStats().calls, 0, 'Worktree / moved file must hit SHA-256 cache with 0 embed calls');

  const wtStore = loadWorkspaceVectorStore(wsWorktree, 'qwen3-embedding:0.6b', {
    cacheDir,
    forceReload: true,
    skipCache: true,
    cfgOverride,
  });
  assert.equal(wtStore.files.has('lib/renamed-calc.mjs'), true);
  assert.ok(wtStore.files.get('lib/renamed-calc.mjs').chunks.length >= 1);

  // 3) Branch switch simulation in wsMain: switch to codeBeta, then switch back to codeAlpha -> 0 embed calls on return!
  mock.resetStats();
  const resBranchB = await indexWorkspaceVectors(wsMain, buildRamFilesMap({ 'src/calc.mjs': codeBeta }), {
    cacheDir,
    cfgOverride,
    embedBatchFn: mock.embedBatchFn,
    skipThermalGuard: true,
  });
  assert.equal(resBranchB.ok, true);
  assert.equal(mock.getStats().calls, 1);

  mock.resetStats();
  const resBranchA = await indexWorkspaceVectors(wsMain, buildRamFilesMap({ 'src/calc.mjs': codeAlpha }), {
    cacheDir,
    cfgOverride,
    embedBatchFn: mock.embedBatchFn,
    skipThermalGuard: true,
  });
  assert.equal(resBranchA.ok, true);
  assert.equal(resBranchA.blobCacheHits, 1);
  assert.equal(resBranchA.embeddedChunks, 0);
  assert.equal(mock.getStats().calls, 0);

  // 4) indexSingleFileVector also hits SHA-256 blob cache cleanly
  mock.resetStats();
  const singleHit = await indexSingleFileVector(wsMain, 'src/copy-calc.mjs', codeBeta, {
    cacheDir,
    cfgOverride,
    embedBatchFn: mock.embedBatchFn,
    skipThermalGuard: true,
  });
  assert.equal(singleHit.ok, true);
  assert.equal(singleHit.blobCacheHit, true);
  assert.equal(mock.getStats().calls, 0);

  // 5) Soft fallback when blob cache is corrupted on disk
  fs.writeFileSync(blobPaths.metaPath, '{corrupted json!!!', 'utf8');
  const futureDate = new Date(Date.now() + 2500);
  fs.utimesSync(blobPaths.metaPath, futureDate, futureDate);
  mock.resetStats();
  const fallbackRes = await indexSingleFileVector(wsMain, 'src/fresh-file.mjs', 'export function freshFn() { return 42; }\n', {
    cacheDir,
    cfgOverride,
    embedBatchFn: mock.embedBatchFn,
    skipThermalGuard: true,
  });
  assert.equal(fallbackRes.ok, true);
  assert.equal(mock.getStats().calls, 1);
});

test('Stage 3.2: formatContextualHeader & chunkFileForVectors enrich headers from cached Sentinel symbol cards without breaking legacy format', () => {
  const legacy = formatContextualHeader('core/foo.mjs', 1, 20, ['alpha'], ['alpha'], 'export function alpha()');
  assert.equal(legacy, 'File: core/foo.mjs [L1-L20] | Symbols: alpha | Exports: alpha | Sig: export function alpha()');

  const withRole = formatContextualHeader('core/foo.mjs', 1, 20, ['alpha'], ['alpha'], 'export function alpha()', {
    purposeEn: 'Validates JWT session tokens',
    keyContracts: ['verifyToken', 'refreshJwt'],
  });
  assert.ok(withRole.startsWith(legacy));
  assert.match(withRole, / \| Role: Validates JWT session tokens \(verifyToken, refreshJwt\)$/);

  const cacheDir = makeTempDir('amr-v412-sentinel-card-');
  const wsDir = makeTempDir('amr-v412-sentinel-ws-');
  tempDirs.push(cacheDir, wsDir);

  const absWs = path.resolve(wsDir);
  const normWs = process.platform === 'win32' ? absWs.toLowerCase() : absWs;
  const wsHash = crypto.createHash('sha1').update(normWs).digest('hex').slice(0, 16);
  fs.mkdirSync(path.join(cacheDir, 'symbol-cards'), { recursive: true });
  fs.writeFileSync(
    path.join(cacheDir, 'symbol-cards', `${wsHash}.json`),
    JSON.stringify({
      wsKey: normWs,
      files: {
        'src/auth.mjs': {
          sha256: 'abc',
          purposeEn: 'Session token authentication gateway',
          keyContracts: ['verifySession'],
        },
      },
    }),
    'utf8'
  );

  const cards = readCachedSentinelSymbolCards(wsDir, { cacheDir });
  assert.ok(cards && cards['src/auth.mjs']);

  const chunks = chunkFileForVectors(
    'src/auth.mjs',
    'export function verifySession(tok) {\n  return typeof tok === "string" && tok.length > 5;\n}\n',
    { sentinelRole: cards['src/auth.mjs'] }
  );
  assert.ok(chunks.length >= 1);
  assert.match(chunks[0].textForEmbed, /^File: src\/auth\.mjs \[L1-L\d+\] \| Symbols: verifySession \| Exports: verifySession \| Sig: .* \| Role: Session token authentication gateway \(verifySession\)/);
  assert.match(chunks[0].chunkBodyHash, /^[a-f0-9]{64}$/);
});
