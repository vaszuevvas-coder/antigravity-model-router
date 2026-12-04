/**
 * @file wave-04-core-regressions.test.mjs
 * @description Regression tests for Autonomous Fix Wave wave-04-core:
 * - AUD-317: runInShadowWorktree rejects raw NUL/CR/LF bytes before asStr sanitization
 * - AUD-316: promoteShadowWorktree and discardShadowWorktree return { ok: false, error } on lock/IO failures
 * - AUD-367: Persistent vector blob/chunk cache reloads cleanly when gpuEmbedDim > native model dim
 * - AUD-368: chunkVectorsBatch worker item.error fallback & staged rollback on mid-loop exceptions
 * - AUD-369: ensureEmbedModelWarm fetches /api/tags when ollamaTagsCache is cold for multimodal VRAM eviction
 * - AUD-366: indexSkillVectors commits ramSkillVectorCache mutations atomically only after embedding succeeds
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { makeTempDir, registerSuiteLifecycle } from './helpers/router-test-env.mjs';
import {
  createShadowWorktree,
  discardShadowWorktree,
  promoteShadowWorktree,
  runInShadowWorktree,
} from '../core/shadow-worktree.mjs';
import {
  chunkFileForVectors,
  ensureEmbedModelWarm,
  getVectorBlobCachePaths,
  indexWorkspaceVectors,
  indexSkillVectors,
  loadWorkspaceVectorStore,
} from '../core/gpu/gpu-vector-skills.mjs';
import {
  gpuRuntime,
  ramSkillVectorCache,
  ramVectorCache,
} from '../core/gpu/gpu-shared-state.mjs';

registerSuiteLifecycle(test, {
  cleanupFns: [
    () => {
      ramVectorCache.clear();
      ramSkillVectorCache.clear();
    },
  ],
});

function initTempGitRepo(prefix = 'amr-w04-git-') {
  const repoDir = makeTempDir(prefix);
  execFileSync('git', ['init'], { cwd: repoDir, stdio: 'pipe', windowsHide: true });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir, stdio: 'pipe', windowsHide: true });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: repoDir, stdio: 'pipe', windowsHide: true });
  fs.writeFileSync(path.join(repoDir, 'app.mjs'), 'export const version = 1;\n', 'utf8');
  execFileSync('git', ['add', 'app.mjs'], { cwd: repoDir, stdio: 'pipe', windowsHide: true });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, stdio: 'pipe', windowsHide: true });
  return repoDir;
}

function makeUnitVec(dim, seed = 1) {
  const out = new Array(dim).fill(0);
  const idxA = Math.abs(seed) % dim;
  const idxB = Math.abs(seed * 7 + 3) % dim;
  out[idxA] = 0.8;
  out[idxB] = idxA === idxB ? 1.0 : 0.6;
  return out;
}

async function withMockHttpServer(handler, fn) {
  const server = http.createServer(handler);
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const endpoint = `http://127.0.0.1:${port}`;
  try {
    return await fn({ server, endpoint, port });
  } finally {
    try { server.closeAllConnections?.(); } catch {}
    await new Promise((resolve) => server.close(() => resolve()));
  }
}

function writeSkill(rootDir, slug, description) {
  const dir = path.join(rootDir, slug);
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, 'SKILL.md');
  fs.writeFileSync(
    file,
    `---\nname: ${slug}\ndescription: ${description}\n---\n\n## Workflow\nExecute deterministic ${slug} checks.\n`,
    'utf8'
  );
  return file;
}

// ============================================================================
// AUD-317: NUL-byte injection in runInShadowWorktree command and args
// ============================================================================
test('AUD-317: runInShadowWorktree rejects raw NUL bytes in command and args fail-closed before asStr strips them', () => {
  const repoDir = initTempGitRepo('amr-aud317-repo-');
  const cacheDir = makeTempDir('amr-aud317-cache-');

  const wt = createShadowWorktree({ workspaceRoot: repoDir, cacheDir, label: 'aud317', lang: 'en' });
  assert.equal(wt.ok, true, `Failed to create worktree: ${wt.error}`);

  try {
    // 1. NUL byte inside command
    const cmdNul = runInShadowWorktree({
      id: wt.id,
      cacheDir,
      command: `${process.execPath}\0`,
      args: ['-e', 'console.log("should-not-run")'],
      lang: 'en',
    });
    assert.equal(cmdNul.ok, false);
    assert.equal(cmdNul.exitCode, 1);
    assert.match(cmdNul.error, /Control characters \(CR\/LF\/NUL\)/i);

    // 2. NUL byte inside explicit args entry
    const argNul = runInShadowWorktree({
      id: wt.id,
      cacheDir,
      command: process.execPath,
      args: ['-e', 'console.log("file.txt\0.bak")'],
      lang: 'en',
    });
    assert.equal(argNul.ok, false);
    assert.equal(argNul.exitCode, 1);
    assert.match(argNul.error, /Control characters \(CR\/LF\/NUL\)/i);

    // 3. NUL byte inside command string without explicit args
    const rawStrNul = runInShadowWorktree({
      id: wt.id,
      cacheDir,
      command: 'git status\0 --short',
      lang: 'en',
    });
    assert.equal(rawStrNul.ok, false);
    assert.equal(rawStrNul.exitCode, 1);
    assert.match(rawStrNul.error, /Control characters \(CR\/LF\/NUL\)/i);

    // 4. Clean command still executes normally
    const okRun = runInShadowWorktree({
      id: wt.id,
      cacheDir,
      command: process.execPath,
      args: ['-e', 'console.log("clean-ok")'],
      lang: 'en',
    });
    assert.equal(okRun.ok, true, `Clean run failed: ${okRun.error || okRun.stderr}`);
    assert.match(okRun.stdout, /clean-ok/);
  } finally {
    discardShadowWorktree({ id: wt.id, cacheDir, lang: 'en' });
  }
});

// ============================================================================
// AUD-316: promoteShadowWorktree & discardShadowWorktree catch lock/IO errors
// ============================================================================
test('AUD-316: promoteShadowWorktree and discardShadowWorktree return { ok: false, error } on lock timeout and index IO errors', () => {
  const repoDir = initTempGitRepo('amr-aud316-repo-');
  const cacheDir = makeTempDir('amr-aud316-cache-');

  const wt = createShadowWorktree({ workspaceRoot: repoDir, cacheDir, label: 'aud316', lang: 'en' });
  assert.equal(wt.ok, true, `Failed to create worktree: ${wt.error}`);

  const indexFile = path.join(cacheDir, 'shadow-worktrees.json');
  const lockDir = `${indexFile}.lock`;
  const ownerFile = path.join(lockDir, 'owner');

  try {
    // 1. Simulate active lock held by a live PID -> lock acquisition timeout must return { ok: false, error }
    fs.mkdirSync(lockDir, { recursive: true });
    fs.writeFileSync(ownerFile, `${process.pid}:${Date.now()}:test-holder`, 'utf8');

    const promoteTimeout = promoteShadowWorktree({ id: wt.id, cacheDir, maxWaitMs: 60, lang: 'en' });
    assert.equal(promoteTimeout.ok, false);
    assert.match(String(promoteTimeout.error || ''), /lock|timeout/i);

    const discardTimeout = discardShadowWorktree({ id: wt.id, cacheDir, maxWaitMs: 60, lang: 'en' });
    assert.equal(discardTimeout.ok, false);
    assert.match(String(discardTimeout.error || ''), /lock|timeout/i);

    fs.rmSync(lockDir, { recursive: true, force: true });

    // 2. Simulate OS I/O error on indexFile (replace file with a directory -> EISDIR)
    const indexBackup = `${indexFile}.bak`;
    fs.renameSync(indexFile, indexBackup);
    fs.mkdirSync(indexFile);

    try {
      const promoteIoErr = promoteShadowWorktree({ id: wt.id, cacheDir, maxWaitMs: 120, lang: 'en' });
      assert.equal(promoteIoErr.ok, false);
      assert.ok(typeof promoteIoErr.error === 'string' && promoteIoErr.error.length > 0);

      const discardIoErr = discardShadowWorktree({ id: wt.id, cacheDir, maxWaitMs: 120, lang: 'en' });
      assert.equal(discardIoErr.ok, false);
      assert.ok(typeof discardIoErr.error === 'string' && discardIoErr.error.length > 0);
    } finally {
      fs.rmSync(indexFile, { recursive: true, force: true });
      fs.renameSync(indexBackup, indexFile);
    }
  } finally {
    if (fs.existsSync(lockDir)) {
      fs.rmSync(lockDir, { recursive: true, force: true });
    }
    discardShadowWorktree({ id: wt.id, cacheDir, lang: 'en' });
  }
});

// ============================================================================
// AUD-367: Persistent vector blob/chunk cache when gpuEmbedDim > native dim
// ============================================================================
test('AUD-367: persistent blob/chunk cache reloads all 1024D entries when gpuEmbedDim (2048) exceeds native model dim', async () => {
  const cacheDir = makeTempDir('amr-aud367-cache-');
  const wsA = makeTempDir('amr-aud367-wsa-');
  const wsB = makeTempDir('amr-aud367-wsb-');
  const model = 'qwen3-embedding:0.6b';
  const cfgOverride = {
    gpuEnabled: true,
    gpuSemanticSearch: true,
    gpuEmbedModel: model,
    gpuEmbedDim: 2048,
    gpuAutoStart: false,
  };

  const file1Text = 'export function computeChecksumAlpha(input) {\n  return String(input || "").trim().length * 31;\n}\n';
  const sharedFnText = 'export function parseHeaderBlock(raw) {\n  return String(raw || "").split("\\n").filter(Boolean);\n}\n';
  const addedFnText = `${'\n'.repeat(8)}export function formatFooterBlock(items) {\n  return (items || []).join(", ");\n}\n`;

  let embedCallCount = 0;
  const native1024EmbedFn = async (texts) => {
    embedCallCount += 1;
    return {
      ok: true,
      nativeDim: 1024,
      embeddings: texts.map((_, idx) => makeUnitVec(1024, idx + embedCallCount)),
    };
  };

  // 1. Index workspace A -> persists 1024D blobs & chunks under dim=2048 partition
  const filesA = new Map([
    ['src/alpha.mjs', { buf: Buffer.from(file1Text, 'utf8'), ext: '.mjs', sizeBytes: Buffer.byteLength(file1Text) }],
    ['src/shared.mjs', { buf: Buffer.from(sharedFnText, 'utf8'), ext: '.mjs', sizeBytes: Buffer.byteLength(sharedFnText) }],
  ]);
  const resA = await indexWorkspaceVectors(wsA, filesA, {
    cacheDir,
    cfgOverride,
    skipThermalGuard: true,
    embedBatchFn: native1024EmbedFn,
  });
  assert.equal(resA.ok, true);
  assert.equal(resA.indexedNow, 2);

  // Verify meta.json persists actual vector dim (1024), not configured cap (2048)
  const blobPaths = getVectorBlobCachePaths(model, 2048, { cacheDir });
  assert.equal(fs.existsSync(blobPaths.metaPath), true);
  assert.equal(fs.existsSync(blobPaths.binPath), true);
  const metaJson = JSON.parse(fs.readFileSync(blobPaths.metaPath, 'utf8'));
  assert.equal(metaJson.dim, 1024, `Expected persisted blob cache meta.dim to be 1024, got ${metaJson.dim}`);

  // 2. Force disk reload of ramBlobVectorCache by bumping metaPath mtime (simulating process restart)
  const st = fs.statSync(blobPaths.metaPath);
  const bumped = new Date(st.mtimeMs + 3000);
  fs.utimesSync(blobPaths.metaPath, bumped, bumped);
  ramVectorCache.clear();

  // 3. Index workspace B:
  //    - src/alpha.mjs has exact same blob as wsA -> must hit persistent blob cache (0 embed calls)
  //    - src/shared.mjs keeps exact same first chunk + adds a second chunk -> first chunk must hit persistent chunk cache
  const embeddedTextsB = [];
  const resB = await indexWorkspaceVectors(wsB, new Map([
    ['src/alpha.mjs', { buf: Buffer.from(file1Text, 'utf8'), ext: '.mjs', sizeBytes: Buffer.byteLength(file1Text) }],
    ['src/shared.mjs', { buf: Buffer.from(sharedFnText + addedFnText, 'utf8'), ext: '.mjs', sizeBytes: Buffer.byteLength(sharedFnText + addedFnText) }],
  ]), {
    cacheDir,
    cfgOverride,
    skipThermalGuard: true,
    embedBatchFn: async (texts) => {
      embeddedTextsB.push(...texts);
      return {
        ok: true,
        nativeDim: 1024,
        embeddings: texts.map((_, idx) => makeUnitVec(1024, 50 + idx)),
      };
    },
  });
  assert.equal(resB.ok, true);
  assert.equal(resB.blobCacheHits, 1, 'Reloaded blob cache must hit for identical 1024D file');
  assert.ok(resB.chunkCacheHits >= 1, `Reloaded chunk cache must hit for unchanged 1024D chunk (got ${resB.chunkCacheHits})`);
  assert.equal(embeddedTextsB.length, 1, 'Only the newly added chunk should be embedded after disk reload');
});

// ============================================================================
// AUD-368: chunkVectorsBatch worker item.error & exception state isolation
// ============================================================================
test('AUD-368: worker chunkVectorsBatch item.error preserves/falls back instead of deleting files, and mid-loop exception does not leak duplicate jobs or chunkCacheHits', async () => {
  const cacheDir = makeTempDir('amr-aud368-cache-');
  const wsDir = makeTempDir('amr-aud368-ws-');
  const model = 'qwen3-embedding:0.6b';
  const cfgOverride = {
    gpuEnabled: true,
    gpuSemanticSearch: true,
    gpuEmbedModel: model,
    gpuEmbedDim: 512,
    gpuAutoStart: false,
  };

  const makeFileEntry = (idx, suffix = 'v1') => {
    const text = `export function workerFileFn${idx}_${suffix}(x) {\n  return x + ${idx};\n}\n`;
    return { buf: Buffer.from(text, 'utf8'), ext: '.mjs', sizeBytes: Buffer.byteLength(text), text };
  };

  // Seed initial 8 files so f3.mjs has an existing entry in store.files
  const initialMap = new Map();
  for (let i = 0; i < 8; i++) {
    const f = makeFileEntry(i, 'v1');
    initialMap.set(`src/f${i}.mjs`, { buf: f.buf, ext: f.ext, sizeBytes: f.sizeBytes });
  }
  const seedRes = await indexWorkspaceVectors(wsDir, initialMap, {
    cacheDir,
    cfgOverride,
    skipThermalGuard: true,
    cpuBatchFn: async (_type, items) => items.map((it) => ({
      relPath: it.relPath,
      sha1: it.sha1,
      chunks: chunkFileForVectors(it.relPath, it.text, it.opts || {}),
    })),
    embedBatchFn: async (texts) => ({
      ok: true,
      nativeDim: 1024,
      embeddings: texts.map((_, idx) => makeUnitVec(512, idx + 1)),
    }),
  });
  assert.equal(seedRes.ok, true);
  assert.equal(seedRes.totalFiles, 8);

  // Part A: Update all 8 files; worker returns item.error for src/f3.mjs
  const updatedMapA = new Map();
  for (let i = 0; i < 8; i++) {
    const f = makeFileEntry(i, 'v2');
    updatedMapA.set(`src/f${i}.mjs`, { buf: f.buf, ext: f.ext, sizeBytes: f.sizeBytes });
  }
  const resA = await indexWorkspaceVectors(wsDir, updatedMapA, {
    cacheDir,
    cfgOverride,
    skipThermalGuard: true,
    cpuBatchFn: async (_type, items) => items.map((it) => {
      if (it.relPath === 'src/f3.mjs') {
        return { relPath: it.relPath, sha1: '', chunks: [], error: 'Simulated worker failure' };
      }
      return {
        relPath: it.relPath,
        sha1: it.sha1,
        chunks: chunkFileForVectors(it.relPath, it.text, it.opts || {}),
      };
    }),
    embedBatchFn: async (texts) => ({
      ok: true,
      nativeDim: 1024,
      embeddings: texts.map((_, idx) => makeUnitVec(512, idx + 20)),
    }),
  });
  assert.equal(resA.ok, true);
  assert.equal(resA.removed, 0, 'Worker item.error must NOT delete valid file from vector store');
  assert.equal(resA.totalFiles, 8, 'All 8 files including src/f3.mjs must remain indexed via inline fallback');
  const storeAfterA = loadWorkspaceVectorStore(wsDir, model, { cacheDir, cfgOverride });
  assert.equal(storeAfterA.files.has('src/f3.mjs'), true, 'src/f3.mjs must still exist in store.files');

  // Part B: Mid-loop exception in worker result processing must NOT leak partial allChunkJobs or chunkCacheHits into inline fallback
  // Keep 3 files with an already-cached v2 chunk + a new second chunk so chunkCacheHits > 0 for first 3 files,
  // and throw on item index 4 while iterating chunkedRes.
  const updatedMapB = new Map();
  for (let i = 0; i < 8; i++) {
    const baseText = makeFileEntry(i, 'v2').text;
    const text = i < 3
      ? `${baseText}${'\n'.repeat(8)}export function extraFn${i}_v3(y) {\n  return y * ${i + 2};\n}\n`
      : makeFileEntry(i, 'v3').text;
    updatedMapB.set(`src/f${i}.mjs`, { buf: Buffer.from(text, 'utf8'), ext: '.mjs', sizeBytes: Buffer.byteLength(text) });
  }

  let embeddedJobsCount = 0;
  const resB = await indexWorkspaceVectors(wsDir, updatedMapB, {
    cacheDir,
    cfgOverride,
    skipThermalGuard: true,
    cpuBatchFn: async (_type, items) => items.map((it, idx) => {
      if (idx === 4) {
        return {
          relPath: it.relPath,
          sha1: it.sha1,
          get chunks() {
            throw new Error('Corrupted worker item payload');
          },
        };
      }
      return {
        relPath: it.relPath,
        sha1: it.sha1,
        chunks: chunkFileForVectors(it.relPath, it.text, it.opts || {}),
      };
    }),
    embedBatchFn: async (texts) => {
      embeddedJobsCount += texts.length;
      return {
        ok: true,
        nativeDim: 1024,
        embeddings: texts.map((_, idx) => makeUnitVec(512, idx + 80)),
      };
    },
  });
  assert.equal(resB.ok, true);
  assert.equal(resB.totalFiles, 8);
  assert.equal(resB.chunkCacheHits, 3, `chunkCacheHits must NOT be double-counted after mid-loop throw (got ${resB.chunkCacheHits})`);
  assert.equal(embeddedJobsCount, 8, `Inline fallback must embed each non-cached chunk exactly once without duplicates (got ${embeddedJobsCount})`);
});

// ============================================================================
// AUD-369: ensureEmbedModelWarm fetches /api/tags when ollamaTagsCache is cold
// ============================================================================
test('AUD-369: ensureEmbedModelWarm fetches /api/tags on cold ollamaTagsCache so under-reported multimodal model is reconciled and evicted', async () => {
  const prevTagsCache = gpuRuntime.ollamaTagsCache;
  gpuRuntime.ollamaTagsCache = { ts: 0, endpoint: '', map: new Map() };

  let gemmaLoaded = true;
  let tagsFetchCount = 0;
  const unloadedModels = [];
  let embedWarmCalls = 0;

  try {
    await withMockHttpServer((req, res) => {
      let body = '';
      req.on('data', (chunk) => { body += chunk; });
      req.on('end', () => {
        if (req.url === '/api/tags') {
          tagsFetchCount += 1;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            models: [
              { name: 'gemma4:12b', size: Math.round(8.5 * 1024 ** 3) },
              { name: 'qwen3-embedding:0.6b', size: Math.round(0.6 * 1024 ** 3) },
            ],
          }));
          return;
        }
        if (req.url === '/api/ps') {
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({
            models: gemmaLoaded
              ? [{ name: 'gemma4:12b', size: 900 * 1024 * 1024, size_vram: 900 * 1024 * 1024 }]
              : [],
          }));
          return;
        }
        if (req.url === '/api/generate' || req.url === '/api/chat') {
          const parsed = JSON.parse(body || '{}');
          if (parsed.keep_alive === 0 && parsed.model) {
            unloadedModels.push(parsed.model);
            if (String(parsed.model).startsWith('gemma4:12b')) {
              gemmaLoaded = false;
            }
          }
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ done: true }));
          return;
        }
        if (req.url === '/api/embed') {
          embedWarmCalls += 1;
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ embeddings: [[1, 0]] }));
          return;
        }
        res.writeHead(404);
        res.end();
      });
    }, async ({ endpoint }) => {
      const warmRes = await ensureEmbedModelWarm({
        minFreeVramMb: 1500,
        noAutostart: true,
        cfgOverride: {
          gpuEnabled: true,
          gpuSemanticSearch: true,
          gpuEndpoint: endpoint,
          gpuMaxVramMb: 8192,
          gpuEmbedModel: 'qwen3-embedding:0.6b',
          gpuAutoStart: false,
        },
        hwProbeFn: () => ({
          available: true,
          vramReliable: true,
          totalMb: 12288,
          usedMb: gemmaLoaded ? 11500 : 1000,
          freeMb: gemmaLoaded ? 788 : 11288,
          tempC: 45,
          utilPct: 5,
        }),
      });

      assert.equal(tagsFetchCount >= 1, true, 'ensureEmbedModelWarm must fetch /api/tags when ollamaTagsCache is cold');
      assert.ok(
        unloadedModels.some((m) => String(m).startsWith('gemma4:12b')),
        `Under-reported multimodal gemma4:12b must be reconciled and evicted (unloaded=${JSON.stringify(unloadedModels)})`
      );
      assert.equal(warmRes.ok, true, `Expected warmup to succeed after eviction, got: ${JSON.stringify(warmRes)}`);
      assert.equal(embedWarmCalls, 1);
    });
  } finally {
    gpuRuntime.ollamaTagsCache = prevTagsCache;
  }
});

// ============================================================================
// AUD-366: indexSkillVectors must not mutate ramSkillVectorCache on embed failure
// ============================================================================
test('AUD-366: indexSkillVectors does not prune entries or desync skillsCount in ramSkillVectorCache when embedding fails', async () => {
  const skillsRoot = makeTempDir('amr-aud366-skills-');
  const model = 'qwen3-embedding:0.6b';
  const cfgOverride = {
    gpuEnabled: true,
    gpuSemanticSearch: true,
    gpuEmbedModel: model,
    gpuEmbedDim: 512,
    gpuAutoStart: false,
  };

  writeSkill(skillsRoot, 'skill-old-a', 'Legacy alpha audit skill for verification');
  writeSkill(skillsRoot, 'skill-old-b', 'Legacy beta refactor skill for verification');

  // 1. Build initial warm skill vector cache
  const initialRes = await indexSkillVectors({
    customRoot: skillsRoot,
    cfgOverride,
    embedBatchFn: async (texts) => texts.map((_, idx) => makeUnitVec(512, idx + 1)),
  });
  assert.equal(initialRes.ok, true);
  assert.equal(initialRes.skillsCount, 2);
  assert.equal(initialRes.store.skillsCount, 2);
  assert.equal(initialRes.store.entries.has('skill-old-a'), true);
  assert.equal(initialRes.store.entries.has('skill-old-b'), true);

  // 2. Remove both legacy skills and add a brand-new skill
  fs.rmSync(path.join(skillsRoot, 'skill-old-a'), { recursive: true, force: true });
  fs.rmSync(path.join(skillsRoot, 'skill-old-b'), { recursive: true, force: true });
  writeSkill(skillsRoot, 'skill-new-c', 'Fresh gamma security scanner workflow');

  // 3. Fail during embedding -> live store in ramSkillVectorCache must remain completely consistent
  const failedRes = await indexSkillVectors({
    customRoot: skillsRoot,
    cfgOverride,
    embedBatchFn: async () => null,
  });
  assert.equal(failedRes.ok, false);

  const cachedStore = ramSkillVectorCache.get(initialRes.store.cacheKey);
  assert.ok(cachedStore, 'Cached skill store must still be present in ramSkillVectorCache');
  const realCount = Array.from(cachedStore.entries.keys()).filter((k) => k !== '__none__').length;
  assert.equal(cachedStore.skillsCount, realCount, 'store.skillsCount must stay synchronized with real entries on embed failure');
  assert.equal(cachedStore.entries.has('skill-old-a'), true, 'Pruned slugs must not be deleted before embedding succeeds');
  assert.equal(cachedStore.entries.has('skill-old-b'), true, 'Pruned slugs must not be deleted before embedding succeeds');
  assert.equal(cachedStore.entries.has('skill-new-c'), false);

  // 4. Subsequent successful embedding commits pruning + new skill atomically
  const recoveredRes = await indexSkillVectors({
    customRoot: skillsRoot,
    cfgOverride,
    embedBatchFn: async (texts) => texts.map((_, idx) => makeUnitVec(512, idx + 30)),
  });
  assert.equal(recoveredRes.ok, true);
  assert.equal(recoveredRes.skillsCount, 1);
  assert.equal(recoveredRes.store.skillsCount, 1);
  assert.equal(recoveredRes.store.entries.has('skill-old-a'), false);
  assert.equal(recoveredRes.store.entries.has('skill-old-b'), false);
  assert.equal(recoveredRes.store.entries.has('skill-new-c'), true);
});
