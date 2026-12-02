import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { makeTempDir, registerSuiteLifecycle } from './helpers/router-test-env.mjs';
import {
  chunkFileForVectors,
  getVectorBlobCachePaths,
  getVectorStorePaths,
  indexSingleFileVector,
  indexSkillVectors,
  indexWorkspaceVectors,
  loadWorkspaceVectorStore,
  matchSkillsAi,
  peekWarmSemanticBundle,
  saveWorkspaceVectorStore,
} from '../core/gpu/gpu-vector-skills.mjs';
import {
  gpuRuntime,
  preemptBackgroundGpuWork,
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
    `---\nname: ${slug}\ndescription: ${description}\n---\n\n## Workflow\nExecute deterministic ${slug} validation checks across target modules.\n`,
    'utf8'
  );
  return file;
}

// ============================================================================
// AUD-364: chunkFileForVectors must skip covered nested method spans and avoid
// inverted ranges poisoning subsequent top-level function Symbols headers
// ============================================================================
test('AUD-364: chunkFileForVectors skips covered nested class methods, preserves class window method headers, and does not poison following top-level function', () => {
  const lines = [
    'export class TallService {',
    '  alphaOne(a) {',
    '    const v1 = a + 1;',
    '    const v2 = v1 * 2;',
    '    const v3 = v2 + 3;',
    '    const v4 = v3 - 1;',
    '    return v4;',
    '  }',
    '',
    '  betaTwo(b) {',
    '    const v1 = b + 2;',
    '    const v2 = v1 * 3;',
    '    const v3 = v2 + 4;',
    '    const v4 = v3 - 2;',
    '    return v4;',
    '  }',
    '',
    '  gammaThree(c) {',
    '    const v1 = c + 3;',
    '    const v2 = v1 * 4;',
    '    const v3 = v2 + 5;',
    '    const v4 = v3 - 3;',
    '    return v4;',
    '  }',
    '',
    '  deltaFour(d) {',
    '    const v1 = d + 4;',
    '    const v2 = v1 * 5;',
    '    const v3 = v2 + 6;',
    '    const v4 = v3 - 4;',
    '    return v4;',
    '  }',
    '',
    '  epsilonFive(e) {',
    '    const v1 = e + 5;',
    '    const v2 = v1 * 6;',
    '    const v3 = v2 + 7;',
    '    const v4 = v3 - 5;',
    '    return v4;',
    '  }',
    '',
    '  zetaSix(z) {',
    '    const v1 = z + 6;',
    '    const v2 = v1 * 7;',
    '    const v3 = v2 + 8;',
    '    const v4 = v3 - 6;',
    '    return v4;',
    '  }',
    '',
    '  etaSeven(n) {',
    '    const v1 = n + 7;',
    '    const v2 = v1 * 8;',
    '    const v3 = v2 + 9;',
    '    const v4 = v3 - 7;',
    '    return v4;',
    '  }',
    '',
    '  thetaEight(t) {',
    '    const v1 = t + 8;',
    '    const v2 = v1 * 9;',
    '    const v3 = v2 + 10;',
    '    const v4 = v3 - 8;',
    '    return v4;',
    '  }',
    '}',
    '',
    'export function standaloneRouterTarget(req, res) {',
    '  const normalized = String(req?.path || "").trim();',
    '  const status = normalized ? 200 : 400;',
    '  return { status, path: normalized, ok: Boolean(res) };',
    '}',
  ];
  assert.ok(lines.length > 65, 'Fixture class must exceed 55 lines');

  const chunks = chunkFileForVectors('src/tall-service.mjs', lines.join('\n'), { maxLines: 55 });
  assert.ok(chunks.length >= 3, `Expected windowed class chunks + top-level function chunk, got ${chunks.length}`);

  for (const ch of chunks) {
    assert.ok(ch.startLine <= ch.endLine, `Chunk range must never invert: L${ch.startLine}-L${ch.endLine}`);
  }

  const topFnChunk = chunks.find((c) => c.textForEmbed.includes('export function standaloneRouterTarget'));
  assert.ok(topFnChunk, 'Must emit a chunk containing standaloneRouterTarget');
  const topFnHeader = topFnChunk.textForEmbed.split('\n')[0];
  assert.match(topFnHeader, /Symbols:\s*standaloneRouterTarget\b/, `Top-level function header must name standaloneRouterTarget, got: ${topFnHeader}`);
  assert.doesNotMatch(topFnHeader, /alphaOne|betaTwo|gammaThree|deltaFour|epsilonFive|zetaSix|etaSeven|thetaEight/, `Top-level function header must NOT be poisoned with nested class methods: ${topFnHeader}`);

  const classChunks = chunks.filter((c) => c.endLine <= 65);
  assert.ok(classChunks.length >= 2, 'Tall class must be emitted as multiple windows');
  const firstClassHeader = classChunks[0].textForEmbed.split('\n')[0];
  const lastClassHeader = classChunks[classChunks.length - 1].textForEmbed.split('\n')[0];
  assert.match(firstClassHeader, /Symbols:\s*TallService\b/);
  assert.match(firstClassHeader, /\balphaOne\b/, `First class window should include overlapping method alphaOne: ${firstClassHeader}`);
  assert.match(lastClassHeader, /Symbols:\s*TallService\b/);
  assert.match(lastClassHeader, /\bthetaEight\b/, `Last class window should include overlapping method thetaEight: ${lastClassHeader}`);
});

// ============================================================================
// AUD-363: Transient disk read/lock failures must NOT poison RAM caches with
// real disk mtime or cause single-file saves to wipe the workspace index
// ============================================================================
test('AUD-363: transient read failures do not poison ramVectorCache, ramBlobVectorCache, or ramSkillVectorCache and do not wipe index on save', async () => {
  const prevCacheEnv = process.env.TUNNEL_CACHE_DIR;
  const cacheDir = makeTempDir('amr-aud363-cache-');
  const wsDir = makeTempDir('amr-aud363-ws-');
  const model = 'qwen3-embedding:0.6b';
  const cfgOverride = {
    gpuEnabled: true,
    gpuSemanticSearch: true,
    gpuEmbedModel: model,
    gpuEmbedDim: 512,
    gpuAutoStart: false,
  };

  process.env.TUNNEL_CACHE_DIR = cacheDir;
  ramVectorCache.clear();
  ramSkillVectorCache.clear();

  try {
    // 1) Workspace vector store: seed 2 files on disk
    const initialStore = loadWorkspaceVectorStore(wsDir, model, { cacheDir, cfgOverride });
    initialStore.dim = 512;
    initialStore.nativeDim = 1024;
    initialStore.files.set('keep-a.mjs', {
      sha1: 'aaaa1111aaaa1111',
      chunks: [{ startLine: 1, endLine: 5, vec: new Int8Array(512).fill(11) }],
    });
    initialStore.files.set('keep-b.mjs', {
      sha1: 'bbbb2222bbbb2222',
      chunks: [{ startLine: 1, endLine: 5, vec: new Int8Array(512).fill(22) }],
    });
    const saveInitial = saveWorkspaceVectorStore(wsDir, initialStore);
    assert.equal(saveInitial.ok, true);
    const { binPath } = {
      binPath: path.join(cacheDir, path.basename(getVectorStorePaths(wsDir, model).binPath)),
    };
    const savedBinBackup = `${binPath}.testbak`;

    // Simulate transient .bin read failure (EISDIR on Windows/POSIX)
    ramVectorCache.clear();
    fs.renameSync(binPath, savedBinBackup);
    fs.mkdirSync(binPath);

    const failedStore = loadWorkspaceVectorStore(wsDir, model, { cacheDir, cfgOverride });
    assert.equal(failedStore.files.size, 0);
    assert.equal(failedStore.metaMtimeMs, 0, 'Failed load must reset metaMtimeMs to 0');
    assert.equal(failedStore.dim, 0, 'Failed load must reset dim to 0');
    assert.equal(failedStore.nativeDim, 0, 'Failed load must reset nativeDim to 0');

    // Restore .bin and verify subsequent load (without forceReload) retries disk and recovers all files
    fs.rmdirSync(binPath);
    fs.renameSync(savedBinBackup, binPath);

    const recoveredStore = loadWorkspaceVectorStore(wsDir, model, { cacheDir, cfgOverride });
    assert.equal(recoveredStore.files.has('keep-a.mjs'), true, 'Subsequent load must recover keep-a.mjs from disk');
    assert.equal(recoveredStore.files.has('keep-b.mjs'), true, 'Subsequent load must recover keep-b.mjs from disk');
    assert.equal(recoveredStore.files.size, 2);

    // Verify saving a single file onto the failedStore merges existing disk entries instead of wiping them
    failedStore.files.set('new-c.mjs', {
      sha1: 'cccc3333cccc3333',
      chunks: [{ startLine: 1, endLine: 5, vec: new Int8Array(512).fill(33) }],
    });
    const mergedSave = saveWorkspaceVectorStore(wsDir, failedStore, {
      merge: {
        embedModel: model,
        updatedRels: new Set(['new-c.mjs']),
        removedRels: new Set(),
        cacheDir,
        cfgOverride,
      },
    });
    assert.equal(mergedSave.ok, true);

    ramVectorCache.clear();
    const afterSingleSave = loadWorkspaceVectorStore(wsDir, model, { cacheDir, cfgOverride, forceReload: true });
    assert.equal(afterSingleSave.files.has('keep-a.mjs'), true, 'keep-a.mjs must survive single-file save after transient load failure');
    assert.equal(afterSingleSave.files.has('keep-b.mjs'), true, 'keep-b.mjs must survive single-file save after transient load failure');
    assert.equal(afterSingleSave.files.has('new-c.mjs'), true, 'new-c.mjs must be persisted');

    // 2) Vector blob cache: transient .bin read failure must not poison ramBlobVectorCache
    const blobContent = 'export function deterministicBlobPayload(x) { return x * 13 + 7; }\n';
    let blobEmbedCalls = 0;
    const blobEmbedFn = async (texts) => {
      blobEmbedCalls += 1;
      return {
        ok: true,
        embeddings: texts.map(() => Array.from({ length: 512 }, (_, idx) => (idx === 0 ? 1 : 0))),
      };
    };
    const wsBlob = makeTempDir('amr-aud363-blobws-');
    const firstBlobIdx = await indexWorkspaceVectors(
      wsBlob,
      new Map([['src/blob-a.mjs', { ext: '.mjs', sizeBytes: blobContent.length, buf: Buffer.from(blobContent, 'utf8') }]]),
      { cacheDir, cfgOverride, skipThermalGuard: true, embedBatchFn: blobEmbedFn }
    );
    assert.equal(firstBlobIdx.ok, true);
    assert.equal(blobEmbedCalls, 1);

    const blobPaths = getVectorBlobCachePaths(model, 512, { cacheDir });
    const blobBinBak = `${blobPaths.binPath}.testbak`;
    // Force cache miss by bumping metaPath mtime, then make blobPaths.binPath fail transiently
    const bumpSec = (Date.now() + 4000) / 1000;
    fs.utimesSync(blobPaths.metaPath, bumpSec, bumpSec);
    fs.renameSync(blobPaths.binPath, blobBinBak);
    fs.mkdirSync(blobPaths.binPath);

    // Call indexSingleFileVector with failing embed so it loads blobCache (and fails disk read) without overwriting blobCache
    const transientSingle = await indexSingleFileVector(
      wsBlob,
      'src/transient-miss.mjs',
      'export function transientMissTarget() { return "miss-content-unique"; }\n',
      {
        cacheDir,
        cfgOverride,
        skipThermalGuard: true,
        embedBatchFn: async () => ({ ok: false, error: 'transient embed error' }),
      }
    );
    assert.equal(transientSingle.ok, false);

    // Restore blobPaths.binPath and verify next indexSingleFileVector hits disk blob cache (0 embed calls)
    fs.rmdirSync(blobPaths.binPath);
    fs.renameSync(blobBinBak, blobPaths.binPath);
    blobEmbedCalls = 0;
    const recoveredBlobHit = await indexSingleFileVector(wsBlob, 'src/blob-copy.mjs', blobContent, {
      cacheDir,
      cfgOverride,
      skipThermalGuard: true,
      embedBatchFn: blobEmbedFn,
    });
    assert.equal(recoveredBlobHit.ok, true);
    assert.equal(recoveredBlobHit.blobCacheHit, true, 'Blob cache must retry disk after transient failure instead of serving poisoned empty RAM slot');
    assert.equal(blobEmbedCalls, 0);

    // 3) Skill vector store: transient read failure must not poison ramSkillVectorCache
    const wsSkills = makeTempDir('amr-aud363-skillws-');
    writeSkill(path.join(wsSkills, '.agents', 'skills'), 'aud363-ws-skill', 'Audit skill cache recovery.');
    const discOpts = {
      homeDir: wsSkills,
      pluginsDir: path.join(wsSkills, 'empty-plugins'),
      configPath: path.join(wsSkills, 'missing-config.json'),
      builtinSkillsDir: path.join(wsSkills, 'empty-builtin'),
    };
    let skillEmbedCalls = 0;
    const skillEmbedFn = async (texts) => {
      skillEmbedCalls += 1;
      return texts.map(() => Array.from({ length: 512 }, (_, idx) => (idx === 1 ? 1 : 0)));
    };
    const seededSkills = await indexSkillVectors({
      wsAbsRoot: wsSkills,
      discoveryOptions: discOpts,
      cfgOverride,
      embedBatchFn: skillEmbedFn,
    });
    assert.equal(seededSkills.ok, true);
    assert.equal(seededSkills.skillsCount, 1);
    assert.ok(seededSkills.store.storePath && fs.existsSync(seededSkills.store.storePath));

    const skillStorePath = seededSkills.store.storePath;
    const skillBak = `${skillStorePath}.testbak`;
    ramSkillVectorCache.clear();
    fs.renameSync(skillStorePath, skillBak);
    fs.writeFileSync(skillStorePath, '{truncated-transient', 'utf8');

    // Trigger loadSkillVectorStore while disk JSON is transiently unreadable (fail embed so store is not overwritten)
    const failedSkillIdx = await indexSkillVectors({
      wsAbsRoot: wsSkills,
      discoveryOptions: discOpts,
      cfgOverride,
      embedBatchFn: async () => null,
    });
    assert.equal(failedSkillIdx.ok, false);
    assert.equal(ramSkillVectorCache.has(seededSkills.store.cacheKey), false, 'Failed loadSkillVectorStore must not poison ramSkillVectorCache');

    // Restore valid skill store and verify subsequent call hits disk cache with 0 re-embeds
    fs.unlinkSync(skillStorePath);
    fs.renameSync(skillBak, skillStorePath);
    skillEmbedCalls = 0;
    const recoveredSkillIdx = await indexSkillVectors({
      wsAbsRoot: wsSkills,
      discoveryOptions: discOpts,
      cfgOverride,
      embedBatchFn: skillEmbedFn,
    });
    assert.equal(recoveredSkillIdx.ok, true);
    assert.equal(recoveredSkillIdx.updatedCount, 0, 'Recovered skill store must reuse on-disk vectors');
    assert.equal(skillEmbedCalls, 0);
  } finally {
    if (prevCacheEnv === undefined) delete process.env.TUNNEL_CACHE_DIR;
    else process.env.TUNNEL_CACHE_DIR = prevCacheEnv;
  }
});

// ============================================================================
// AUD-365: indexSkillVectors thermal guard & VRAM cap, matchSkillsAi VRAM cap,
// and peekWarmSemanticBundle deferred background skill indexing ordering
// ============================================================================
test('AUD-365: indexSkillVectors & matchSkillsAi enforce thermal/VRAM guards and peekWarmSemanticBundle defers background skill indexing until after foreground embed', async () => {
  const prevCacheEnv = process.env.TUNNEL_CACHE_DIR;
  const prevOfflineUntil = gpuRuntime.ollamaOfflineUntilTs;
  const prevSyncMap = gpuRuntime.lastSkillSyncCheckByScope instanceof Map
    ? new Map(gpuRuntime.lastSkillSyncCheckByScope)
    : gpuRuntime.lastSkillSyncCheckByScope;
  const prevBgMap = gpuRuntime.bgSkillIndexInFlightByScope instanceof Map
    ? new Map(gpuRuntime.bgSkillIndexInFlightByScope)
    : gpuRuntime.bgSkillIndexInFlightByScope;
  const prevBgFlag = gpuRuntime.bgSkillIndexInFlight;
  const prevProbeCache = gpuRuntime.nvidiaProbeCache;

  const cacheDir = makeTempDir('amr-aud365-cache-');
  const skillsRoot = makeTempDir('amr-aud365-skills-');
  const wsDir = makeTempDir('amr-aud365-ws-');
  writeSkill(skillsRoot, 'aud365-skill', 'Specialized database migration verification workflow.');
  writeSkill(path.join(wsDir, '.agents', 'skills'), 'aud365-ws-drift', 'Workspace drift skill for deferred background indexing test.');

  process.env.TUNNEL_CACHE_DIR = cacheDir;
  ramVectorCache.clear();
  ramSkillVectorCache.clear();
  gpuRuntime.ollamaOfflineUntilTs = 0;
  gpuRuntime.nvidiaProbeCache = {
    ts: Date.now(),
    data: { available: true, vendor: 'nvidia', isDiscrete: true, vramReliable: true, totalMb: 16384, freeMb: 12000, tempC: 45, utilPct: 5 },
  };

  try {
    // 1) Thermal & external GPU load guard in indexSkillVectors
    const extBusyRes = await indexSkillVectors({
      customRoot: skillsRoot,
      isBackground: true,
      noAutostart: true,
      cfgOverride: {
        gpuEnabled: true,
        gpuSemanticSearch: true,
        gpuEndpoint: 'http://127.0.0.1:1',
        gpuMaxVramMb: 8192,
        gpuEmbedModel: 'qwen3-embedding:0.6b',
      },
      hwProbeFn: () => ({ available: true, tempC: 68, utilPct: 95 }),
    });
    assert.equal(extBusyRes.ok, false);
    assert.equal(extBusyRes.skippedThermalGuard, true);
    assert.equal(extBusyRes.thermalReason, 'external_gpu_busy');

    const hotRes = await indexSkillVectors({
      customRoot: skillsRoot,
      isBackground: true,
      noAutostart: true,
      cfgOverride: {
        gpuEnabled: true,
        gpuSemanticSearch: true,
        gpuEndpoint: 'http://127.0.0.1:1',
        gpuMaxVramMb: 8192,
        gpuEmbedModel: 'qwen3-embedding:0.6b',
      },
      hwProbeFn: () => ({ available: true, tempC: 88, utilPct: 20 }),
    });
    assert.equal(hotRes.ok, false);
    assert.equal(hotRes.skippedThermalGuard, true);
    assert.equal(hotRes.thermalReason, 'thermal_throttle');

    // 2) VRAM cap guard in indexSkillVectors and matchSkillsAi
    let oversizedEmbedHits = 0;
    await withMockHttpServer((req, res) => {
      if (req.url === '/api/tags') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ models: [{ name: 'qwen3-embedding:8b', size: 5_000_000_000 }] }));
        return;
      }
      if (req.url === '/api/embed') {
        oversizedEmbedHits += 1;
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ embeddings: [[1, 0, 0, 0]] }));
        return;
      }
      res.writeHead(404);
      res.end('{}');
    }, async ({ endpoint }) => {
      const capCfg = {
        gpuEnabled: true,
        gpuSemanticSearch: true,
        gpuEndpoint: endpoint,
        gpuMaxVramMb: 2048,
        gpuEmbedModel: 'qwen3-embedding:8b',
        gpuAutoStart: false,
      };
      const idxCapRes = await indexSkillVectors({
        customRoot: skillsRoot,
        cfgOverride: capCfg,
        noAutostart: true,
        skipThermalGuard: true,
      });
      assert.equal(idxCapRes.ok, false);
      assert.equal(idxCapRes.skippedVramCap, true, 'indexSkillVectors must reject embed models exceeding VRAM cap');
      assert.equal(oversizedEmbedHits, 0, 'indexSkillVectors must not call /api/embed when model exceeds VRAM cap');

      // Seed customRoot skill store via embedBatchFn so indexSkillVectors inside matchSkillsAi is cached,
      // then verify matchSkillsAi still blocks the query /api/embed call under VRAM cap
      const seeded = await indexSkillVectors({
        customRoot: skillsRoot,
        cfgOverride: capCfg,
        embedBatchFn: async (texts) => texts.map(() => [1, 0, 0, 0]),
      });
      assert.equal(seeded.ok, true);

      const matchRes = await matchSkillsAi('Verify database migration schema', {
        customRoot: skillsRoot,
        cfgOverride: capCfg,
        allowLlmFallback: false,
      });
      assert.equal(matchRes.skippedVramCap, true, 'matchSkillsAi must enforce VRAM cap before calling /api/embed');
      assert.equal(oversizedEmbedHits, 0, 'matchSkillsAi must not call /api/embed when embed model exceeds VRAM cap');
    });

    // 3) peekWarmSemanticBundle defers background indexSkillVectors until AFTER foreground /api/embed completes
    const store = loadWorkspaceVectorStore(wsDir, 'qwen3-embedding:0.6b', { cacheDir });
    const unitVec = new Int8Array(512);
    unitVec[0] = 127;
    store.dim = 512;
    store.files.set('src/app.mjs', { sha1: '1234abcd', chunks: [{ startLine: 1, endLine: 10, vec: unitVec }] });
    saveWorkspaceVectorStore(wsDir, store);

    const requestOrder = [];
    let fgInFlight = false;
    let bgStartedDuringFg = false;
    let bgSkillStartedResolve = null;
    const bgSkillStarted = new Promise((r) => { bgSkillStartedResolve = r; });
    const openBgResponses = [];

    await withMockHttpServer((req, res) => {
      let body = '';
      req.on('data', (c) => { body += c; });
      req.on('end', () => {
        if (req.url === '/api/tags') {
          if (fgInFlight) bgStartedDuringFg = true;
          requestOrder.push('tags');
          res.writeHead(200, { 'Content-Type': 'application/json' });
          res.end(JSON.stringify({ models: [{ name: 'qwen3-embedding:0.6b', size: 650_000_000 }] }));
          return;
        }
        if (req.url === '/api/embed') {
          const parsed = JSON.parse(body || '{}');
          const inputs = Array.isArray(parsed.input) ? parsed.input : [parsed.input];
          const isFgQuery = inputs.length === 1 && String(inputs[0] || '').includes('find deferred ordering target');
          if (isFgQuery) {
            requestOrder.push('fg_embed_start');
            fgInFlight = true;
            setTimeout(() => {
              fgInFlight = false;
              requestOrder.push('fg_embed_end');
              if (!res.writableEnded && !res.destroyed) {
                res.writeHead(200, { 'Content-Type': 'application/json' });
                res.end(JSON.stringify({ embeddings: [Array.from({ length: 512 }, (_, i) => (i === 0 ? 1 : 0))] }));
              }
            }, 60);
            return;
          }
          if (fgInFlight) bgStartedDuringFg = true;
          requestOrder.push('bg_skill_embed');
          openBgResponses.push(res);
          if (bgSkillStartedResolve) {
            const r = bgSkillStartedResolve;
            bgSkillStartedResolve = null;
            r();
          }
          return;
        }
        res.writeHead(404);
        res.end('{}');
      });
    }, async ({ endpoint }) => {
      if (gpuRuntime.lastSkillSyncCheckByScope instanceof Map) {
        gpuRuntime.lastSkillSyncCheckByScope.clear();
      }
      if (gpuRuntime.bgSkillIndexInFlightByScope instanceof Map) {
        gpuRuntime.bgSkillIndexInFlightByScope.clear();
      }
      gpuRuntime.bgSkillIndexInFlight = false;

      const peekRes = await peekWarmSemanticBundle(wsDir, 'find deferred ordering target', {
        timeoutMs: 800,
        includeCode: true,
        includeSkills: true,
        cfgOverride: {
          gpuEnabled: true,
          gpuSemanticSearch: true,
          gpuEndpoint: endpoint,
          gpuMaxVramMb: 8192,
          gpuEmbedModel: 'qwen3-embedding:0.6b',
          gpuEmbedDim: 512,
          gpuAutoStart: false,
        },
      });

      assert.equal(peekRes.semanticFiles.length, 1, 'Foreground semantic code search must succeed cleanly');
      assert.equal(bgStartedDuringFg, false, 'Background skill indexing must NOT run while foreground embed is in flight');

      await Promise.race([
        bgSkillStarted,
        new Promise((_, reject) => setTimeout(() => reject(new Error('Deferred background skill embed did not start')), 2500)),
      ]);

      const fgEndIdx = requestOrder.indexOf('fg_embed_end');
      const bgEmbedIdx = requestOrder.indexOf('bg_skill_embed');
      assert.ok(fgEndIdx >= 0 && bgEmbedIdx > fgEndIdx, `Expected bg_skill_embed after fg_embed_end, got order: ${requestOrder.join(' -> ')}`);

      // Verify deferred background skill indexing is registered as background work and preemptible by P0
      const preempt = preemptBackgroundGpuWork('p0_aud365_verify');
      assert.ok(preempt.preemptedCount >= 1, 'Deferred background indexSkillVectors must be preemptible as background GPU work');

      for (const r of openBgResponses) {
        try { r.destroy(); } catch {}
      }
      // Wait for finally cleanup of bgSkillIndexInFlightByScope
      const waitStart = Date.now();
      while (gpuRuntime.bgSkillIndexInFlight && Date.now() - waitStart < 1500) {
        await new Promise((r) => setTimeout(r, 20));
      }
    });
  } finally {
    if (prevCacheEnv === undefined) delete process.env.TUNNEL_CACHE_DIR;
    else process.env.TUNNEL_CACHE_DIR = prevCacheEnv;
    gpuRuntime.ollamaOfflineUntilTs = prevOfflineUntil;
    gpuRuntime.lastSkillSyncCheckByScope = prevSyncMap;
    gpuRuntime.bgSkillIndexInFlightByScope = prevBgMap;
    gpuRuntime.bgSkillIndexInFlight = prevBgFlag;
    gpuRuntime.nvidiaProbeCache = prevProbeCache;
  }
});
