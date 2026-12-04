import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import https from 'node:https';
import path from 'node:path';
import { makeTempDir, registerSuiteLifecycle } from './helpers/router-test-env.mjs';
import {
  MAX_CATALOG_BYTES,
  clearModelCatalogMemoryCache,
  refreshModelCatalogFromRemote,
  scanLocalOllamaManifestsSync,
  selectOptimalModelPairFromCatalog,
} from '../core/gpu/gpu-model-catalog.mjs';
import {
  aggregateSemanticGraphHits,
  buildFileSymbolGraphPayload,
  buildProjectGraphPayload,
} from '../core/project-graph-builder.mjs';
import { RamMemoryEngine } from '../core/ram-memory-engine.mjs';

registerSuiteLifecycle(test, {
  cleanupFns: [
    () => clearModelCatalogMemoryCache(),
  ],
});

function withMockedHttpsRequest(handler, fn) {
  const origRequest = https.request;
  https.request = handler;
  return Promise.resolve()
    .then(fn)
    .finally(() => {
      https.request = origRequest;
    });
}

function makeFakeStream(statusCode = 200) {
  const res = new EventEmitter();
  res.statusCode = statusCode;
  res.complete = false;
  res.destroyed = false;
  res.resumed = false;
  res.setEncoding = () => {};
  res.resume = () => { res.resumed = true; };
  res.destroy = () => { res.destroyed = true; };
  return res;
}

function makeFakeReq() {
  const req = new EventEmitter();
  req.destroyed = false;
  req.destroy = () => { req.destroyed = true; };
  req.end = () => {};
  return req;
}

test('AUD-544: defaultFetchHttpsJson attaches res error/close handlers, guards data after done, and destroys res on oversize', async () => {
  const tmpCache = makeTempDir('amr-w13-cat-cache-');
  const allowedUrl = 'https://raw.githubusercontent.com/vaszuevvas-coder/antigravity-model-router/main/models-catalog.json';
  const prevDisable = process.env.TUNNEL_DISABLE_UPDATE_CHECK;
  delete process.env.TUNNEL_DISABLE_UPDATE_CHECK;

  try {
  // 1a. Stream error on 200 response resolves cleanly instead of crashing process with unhandled error event
  await withMockedHttpsRequest((_opts, cb) => {
    const req = makeFakeReq();
    const res = makeFakeStream(200);
    queueMicrotask(() => {
      cb(res);
      res.emit('error', Object.assign(new Error('socket reset'), { code: 'ECONNRESET' }));
    });
    return req;
  }, async () => {
    const out = await refreshModelCatalogFromRemote({
      remoteUrl: allowedUrl,
      cacheDir: tmpCache,
      force: true,
      allowInTests: true,
      timeoutMs: 3000,
    });
    assert.equal(out.ok, false);
    assert.equal(out.error, 'ECONNRESET');
  });

  // 1b. Non-200 response emitting stream error during res.resume() drain does not throw uncaught error
  await withMockedHttpsRequest((_opts, cb) => {
    const req = makeFakeReq();
    const res = makeFakeStream(503);
    queueMicrotask(() => {
      cb(res);
      res.emit('error', Object.assign(new Error('aborted during drain'), { code: 'ECONNRESET' }));
    });
    return req;
  }, async () => {
    const out = await refreshModelCatalogFromRemote({
      remoteUrl: allowedUrl,
      cacheDir: tmpCache,
      force: true,
      allowInTests: true,
      timeoutMs: 3000,
    });
    assert.equal(out.ok, false);
    assert.equal(out.error, 'http_503');
  });

  // 1c. Premature close without end resolves immediately with 'aborted' instead of stalling until timeout
  await withMockedHttpsRequest((_opts, cb) => {
    const req = makeFakeReq();
    const res = makeFakeStream(200);
    queueMicrotask(() => {
      cb(res);
      res.complete = false;
      res.emit('close');
    });
    return req;
  }, async () => {
    const t0 = Date.now();
    const out = await refreshModelCatalogFromRemote({
      remoteUrl: allowedUrl,
      cacheDir: tmpCache,
      force: true,
      allowInTests: true,
      timeoutMs: 4000,
    });
    const elapsed = Date.now() - t0;
    assert.equal(out.ok, false);
    assert.equal(out.error, 'aborted');
    assert.ok(elapsed < 1500, `Expected immediate abort resolution, took ${elapsed}ms`);
  });

  // 1d. Oversize payload destroys both res and req and ignores trailing chunks
  let capturedReq = null;
  let capturedRes = null;
  await withMockedHttpsRequest((_opts, cb) => {
    capturedReq = makeFakeReq();
    capturedRes = makeFakeStream(200);
    queueMicrotask(() => {
      cb(capturedRes);
      capturedRes.emit('data', 'x'.repeat(MAX_CATALOG_BYTES + 16));
      capturedRes.emit('data', 'trailing-after-done');
      capturedRes.emit('end');
    });
    return capturedReq;
  }, async () => {
    const out = await refreshModelCatalogFromRemote({
      remoteUrl: allowedUrl,
      cacheDir: tmpCache,
      force: true,
      allowInTests: true,
      timeoutMs: 3000,
    });
    assert.equal(out.ok, false);
    assert.equal(out.error, 'catalog_payload_too_large');
    assert.equal(capturedReq.destroyed, true);
    assert.equal(capturedRes.destroyed, true);
  });
  } finally {
    if (prevDisable === undefined) delete process.env.TUNNEL_DISABLE_UPDATE_CHECK;
    else process.env.TUNNEL_DISABLE_UPDATE_CHECK = prevDisable;
  }
});

test('AUD-548: selectOptimalModelPairFromCatalog handles null/invalid options and empty/partial custom catalogs', () => {
  const resNullOpts = selectOptimalModelPairFromCatalog(null, null);
  assert.ok(resNullOpts && typeof resNullOpts.gpuChatModel === 'string' && resNullOpts.gpuChatModel.length > 0);
  assert.ok(typeof resNullOpts.gpuEmbedModel === 'string' && resNullOpts.gpuEmbedModel.length > 0);

  const resArrayOpts = selectOptimalModelPairFromCatalog(null, ['invalid']);
  assert.ok(resArrayOpts.gpuChatModel && resArrayOpts.gpuEmbedModel);

  const resEmptyChats = selectOptimalModelPairFromCatalog({ chatModels: [], embedModels: [] }, { vramCapMb: 8192 });
  assert.ok(resEmptyChats.gpuChatModel && resEmptyChats.gpuEmbedModel);

  const partialChatOnly = {
    chatModels: [{
      tag: 'custom:4b',
      role: 'chat',
      minCapMb: 4096,
      estVramMb: 2800,
      kvHeadroomMb: 300,
      qualityScore: 75,
      backends: ['cuda'],
    }],
  };
  const resMissingEmbed = selectOptimalModelPairFromCatalog(partialChatOnly, { vramCapMb: 8192 });
  assert.ok(resMissingEmbed.gpuChatModel && resMissingEmbed.gpuEmbedModel);

  const resEmptyEmbed = selectOptimalModelPairFromCatalog(
    { ...partialChatOnly, embedModels: [] },
    { vramCapMb: 8192 }
  );
  assert.ok(resEmptyEmbed.gpuChatModel && resEmptyEmbed.gpuEmbedModel);
});

test('AUD-545: selectOptimalModelPairFromCatalog tie-breaker compares totalRequiredMb consistently regardless of catalog order', () => {
  const bigger = {
    tag: 'bigger:9b',
    role: 'chat',
    minCapMb: 8192,
    estVramMb: 5800,
    kvHeadroomMb: 1000,
    approxDiskGb: 5.5,
    contextTokens: 8192,
    qualityScore: 80,
    backends: ['cuda'],
  };
  const smaller = {
    tag: 'smaller:8b',
    role: 'chat',
    minCapMb: 8192,
    estVramMb: 6000,
    kvHeadroomMb: 0,
    approxDiskGb: 5.0,
    contextTokens: 8192,
    qualityScore: 80,
    backends: ['cuda'],
  };
  const embed = {
    tag: 'embed:1b',
    role: 'embed',
    minCapMb: 2048,
    estVramMb: 1000,
    approxDiskGb: 1.0,
    qualityScore: 70,
    backends: ['cuda'],
  };

  // bigger totalRequired = 7800 (estTotal = 6800); smaller totalRequired = 7000 (estTotal = 7000)
  const forward = selectOptimalModelPairFromCatalog(
    { version: 1, updatedAt: '2026-12-01T00:00:00Z', chatModels: [bigger, smaller], embedModels: [embed] },
    { vramCapMb: 12288, backendHint: 'cuda' }
  );
  const reversed = selectOptimalModelPairFromCatalog(
    { version: 1, updatedAt: '2026-12-01T00:00:00Z', chatModels: [smaller, bigger], embedModels: [embed] },
    { vramCapMb: 12288, backendHint: 'cuda' }
  );
  assert.equal(forward.gpuChatModel, 'smaller:8b');
  assert.equal(reversed.gpuChatModel, 'smaller:8b');

  // Equal totalRequiredMb (7000 vs 7000) breaks ties by smaller estTotalVramMb (6000 vs 7000)
  const kvHeavy = {
    ...bigger,
    tag: 'kv-heavy:8b',
    estVramMb: 5000,
    kvHeadroomMb: 1000,
  };
  const eqForward = selectOptimalModelPairFromCatalog(
    { version: 1, updatedAt: '2026-12-01T00:00:00Z', chatModels: [smaller, kvHeavy], embedModels: [embed] },
    { vramCapMb: 12288, backendHint: 'cuda' }
  );
  const eqReversed = selectOptimalModelPairFromCatalog(
    { version: 1, updatedAt: '2026-12-01T00:00:00Z', chatModels: [kvHeavy, smaller], embedModels: [embed] },
    { vramCapMb: 12288, backendHint: 'cuda' }
  );
  assert.equal(eqForward.gpuChatModel, 'kv-heavy:8b');
  assert.equal(eqReversed.gpuChatModel, 'kv-heavy:8b');
});

test('AUD-549: scanLocalOllamaManifestsSync skips dotfiles, OS metadata, empty, corrupt, and non-manifest JSON files', () => {
  const modelsDir = makeTempDir('amr-w13-ollama-');
  const libDir = path.join(modelsDir, 'manifests', 'registry.ollama.ai', 'library');
  const qwenDir = path.join(libDir, 'qwen3.5');
  const hiddenModelDir = path.join(libDir, '.hidden-model');
  fs.mkdirSync(qwenDir, { recursive: true });
  fs.mkdirSync(hiddenModelDir, { recursive: true });

  // Valid Ollama manifest
  fs.writeFileSync(
    path.join(qwenDir, '9b'),
    JSON.stringify({ config: { size: 2048 }, layers: [{ size: 5_000_000_000 }] }),
    'utf8'
  );
  // Invalid / junk entries that must be ignored
  fs.writeFileSync(path.join(qwenDir, '.DS_Store'), 'binary-ds-store', 'utf8');
  fs.writeFileSync(path.join(qwenDir, 'Thumbs.db'), Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0x00, 0x01]));
  fs.writeFileSync(path.join(qwenDir, 'empty.tmp'), '', 'utf8');
  fs.writeFileSync(path.join(qwenDir, 'corrupt'), '{not valid json', 'utf8');
  fs.writeFileSync(path.join(qwenDir, 'plainobj'), JSON.stringify({ unrelated: true }), 'utf8');
  fs.writeFileSync(path.join(qwenDir, 'arr'), JSON.stringify([1, 2, 3]), 'utf8');
  fs.writeFileSync(path.join(qwenDir, 'nullval'), 'null', 'utf8');
  fs.writeFileSync(
    path.join(qwenDir, '.partial'),
    JSON.stringify({ config: { size: 1024 }, layers: [{ size: 1024 }] }),
    'utf8'
  );
  fs.writeFileSync(
    path.join(hiddenModelDir, 'latest'),
    JSON.stringify({ config: { size: 1024 }, layers: [{ size: 1024 }] }),
    'utf8'
  );

  const scanned = scanLocalOllamaManifestsSync({ modelsDir, env: {} });
  assert.deepEqual(
    scanned.map((m) => m.name),
    ['qwen3.5:9b']
  );
  assert.ok(scanned[0].sizeBytes > 5_000_000_000);
});

test('AUD-508: buildProjectGraphPayload enforces includeWorktrees:false in detectOrphanFiles and testFilesByTarget', () => {
  const ws = makeTempDir('amr-w13-pg-wt-');
  fs.mkdirSync(path.join(ws, 'src'), { recursive: true });
  fs.mkdirSync(path.join(ws, 'tests'), { recursive: true });
  fs.mkdirSync(path.join(ws, '.worktrees', 'exp1'), { recursive: true });

  fs.writeFileSync(path.join(ws, 'src', 'lonely.mjs'), 'export function lonely() { return 1; }\n', 'utf8');
  fs.writeFileSync(path.join(ws, 'src', 'core.mjs'), 'export function coreFn() { return 2; }\n', 'utf8');
  fs.writeFileSync(
    path.join(ws, 'src', 'index.mjs'),
    "import { coreFn } from './core.mjs';\nexport const run = () => coreFn();\n",
    'utf8'
  );
  fs.writeFileSync(
    path.join(ws, 'tests', 'core.test.mjs'),
    "import { coreFn } from '../src/core.mjs';\ncoreFn();\n",
    'utf8'
  );
  fs.writeFileSync(
    path.join(ws, '.worktrees', 'exp1', 'importer.mjs'),
    "import { lonely } from '../../src/lonely.mjs';\nexport const w = () => lonely();\n",
    'utf8'
  );
  fs.writeFileSync(
    path.join(ws, '.worktrees', 'exp1', 'core.test.mjs'),
    "import { coreFn } from '../../src/core.mjs';\ncoreFn();\n",
    'utf8'
  );

  const engine = new RamMemoryEngine();
  try {
    const withoutWt = buildProjectGraphPayload(engine, ws, {
      includeWorktrees: false,
      includeTests: false,
      startWatcher: false,
    });
    assert.equal(withoutWt.ok, true);
    const lonelyNode = withoutWt.nodes.find((n) => n.id === 'src/lonely.mjs');
    assert.ok(lonelyNode, 'src/lonely.mjs should be present in graph');
    assert.equal(lonelyNode.inDeg, 0);
    assert.equal(lonelyNode.isOrphan, true);
    assert.ok(withoutWt.orphanIds.includes('src/lonely.mjs'));
    assert.deepEqual(withoutWt.testFilesByTarget['src/core.mjs'], ['tests/core.test.mjs']);

    const withWt = buildProjectGraphPayload(engine, ws, {
      includeWorktrees: true,
      includeTests: false,
      startWatcher: false,
    });
    assert.equal(withWt.ok, true);
    const lonelyNodeWithWt = withWt.nodes.find((n) => n.id === 'src/lonely.mjs');
    assert.ok(lonelyNodeWithWt && lonelyNodeWithWt.inDeg >= 1);
    assert.equal(lonelyNodeWithWt.isOrphan, false);
    assert.equal(withWt.orphanIds.includes('src/lonely.mjs'), false);
    assert.deepEqual(
      withWt.testFilesByTarget['src/core.mjs'],
      ['.worktrees/exp1/core.test.mjs', 'tests/core.test.mjs']
    );
  } finally {
    engine.close();
  }
});

test('AUD-506 & AUD-509: aggregateSemanticGraphHits prioritizes final rerank/score over raw rrfScore and stores __proto__ safely', () => {
  const res = aggregateSemanticGraphHits(
    {
      ok: true,
      results: [
        { file: 'src/pre-rerank-high.mjs', rrfScore: 0.048, hybridScore: 0.048, score: 0.22, rerankScore: 0.22, similarity: 0.81, startLine: 10 },
        { file: 'src/rerank-winner.mjs', rrfScore: 0.025, hybridScore: 0.025, score: 0.94, rerankScore: 0.94, similarity: 0.65, startLine: 20 },
      ],
    },
    'rerank ordering'
  );
  assert.equal(res.ok, true);
  assert.equal(res.matches[0].file, 'src/rerank-winner.mjs');
  assert.equal(res.matches[0].score, 1);
  assert.ok(res.scoresByFile['src/rerank-winner.mjs'] > res.scoresByFile['src/pre-rerank-high.mjs']);

  // Fallback without rerankScore: score still beats raw rrfScore
  const scoreRes = aggregateSemanticGraphHits({
    ok: true,
    results: [
      { file: 'a.mjs', rrfScore: 0.05, score: 0.30, startLine: 1 },
      { file: 'b.mjs', rrfScore: 0.02, score: 0.85, startLine: 2 },
    ],
  });
  assert.equal(scoreRes.matches[0].file, 'b.mjs');

  // AUD-509: prototype-safe storage for __proto__, constructor, toString
  const protoRes = aggregateSemanticGraphHits({
    ok: true,
    results: [
      { file: '__proto__', score: 0.9, line: 1 },
      { file: 'constructor', score: 0.6, line: 2 },
      { file: 'toString', score: 0.3, line: 3 },
    ],
  });
  assert.equal(Object.getPrototypeOf(protoRes.scoresByFile), Object.prototype);
  assert.equal(Object.hasOwn(protoRes.scoresByFile, '__proto__'), true);
  assert.equal(protoRes.scoresByFile['__proto__'], 1);
  assert.equal(Object.hasOwn(protoRes.scoresByFile, 'constructor'), true);
  assert.equal(Object.hasOwn(protoRes.scoresByFile, 'toString'), true);
});

test('AUD-507: buildFileSymbolGraphPayload avoids double-counting internal call weights and misattributing local callers across same-named symbols', () => {
  const ws = makeTempDir('amr-w13-sym-graph-');
  fs.mkdirSync(path.join(ws, 'src'), { recursive: true });

  const serviceSrc = [
    'export function helper() {',
    '  return 42;',
    '}',
    'export class Alpha {',
    '  run() {',
    '    return helper();',
    '  }',
    '}',
    'export class Beta {',
    '  run() {',
    '    return 99;',
    '  }',
    '}',
    'export function driver() {',
    '  return run();',
    '}',
  ].join('\n');
  fs.writeFileSync(path.join(ws, 'src', 'service.mjs'), serviceSrc, 'utf8');
  fs.writeFileSync(
    path.join(ws, 'src', 'consumer.mjs'),
    [
      "import { helper } from './service.mjs';",
      'export function consume() {',
      '  return helper();',
      '}',
    ].join('\n'),
    'utf8'
  );

  const engine = new RamMemoryEngine();
  try {
    const payload = buildFileSymbolGraphPayload(engine, ws, 'src/service.mjs', { startWatcher: false });
    assert.equal(payload.ok, true);

    const helperNode = payload.nodes.find((n) => !n.isExternal && n.symbolName === 'helper');
    const driverNode = payload.nodes.find((n) => !n.isExternal && n.symbolName === 'driver');
    const runNodes = payload.nodes
      .filter((n) => !n.isExternal && n.symbolName === 'run')
      .sort((a, b) => a.startLine - b.startLine);
    assert.ok(helperNode && driverNode);
    assert.equal(runNodes.length, 2);
    const [alphaRun, betaRun] = runNodes;

    // Internal edge Alpha.run -> helper must have weight 1 (not double-counted as 2)
    const runToHelper = payload.edges.find((e) => e.source === alphaRun.id && e.target === helperNode.id);
    assert.ok(runToHelper, 'Expected internal call edge Alpha.run -> helper');
    assert.equal(runToHelper.weight, 1);

    // External caller consume -> helper still present with weight 1
    const consumeNode = payload.nodes.find((n) => n.isExternal && n.symbolName === 'consume');
    assert.ok(consumeNode, 'Expected external caller node consume');
    const extToHelper = payload.edges.find((e) => e.source === consumeNode.id && e.target === helperNode.id);
    assert.ok(extToHelper);
    assert.equal(extToHelper.weight, 1);

    // Local caller driver -> run must attach only once to Alpha.run (weight 1) and NOT misattribute to Beta.run
    const driverToAlphaRun = payload.edges.find((e) => e.source === driverNode.id && e.target === alphaRun.id);
    const driverToBetaRun = payload.edges.find((e) => e.source === driverNode.id && e.target === betaRun.id);
    assert.ok(driverToAlphaRun, 'Expected driver -> Alpha.run edge');
    assert.equal(driverToAlphaRun.weight, 1);
    assert.equal(driverToBetaRun, undefined, 'driver must not be misattributed to Beta.run');
    assert.equal(betaRun.inDeg, 0);
  } finally {
    engine.close();
  }
});
