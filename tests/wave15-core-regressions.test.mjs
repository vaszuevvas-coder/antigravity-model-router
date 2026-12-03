import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { ROOT_DIR, makeTempDir, registerSuiteLifecycle } from './helpers/router-test-env.mjs';
import {
  clearModelCatalogMemoryCache,
  loadBundledModelCatalog,
  refreshModelCatalogFromRemote,
  selectDowngradeModelFromCatalog,
  validateModelCatalog,
} from '../core/gpu/gpu-model-catalog.mjs';
import { buildProjectGraphPayload } from '../core/project-graph-builder.mjs';
import { RamMemoryEngine } from '../core/ram-memory-engine.mjs';
import { EpisodicRepairIndex } from '../core/ram-sota-arena.mjs';

registerSuiteLifecycle(test);

test('AUD-543: validateModelCatalog rejects 0/negative/null/empty/bool estVramMb and preserves fallback for nullish minCapMb', () => {
  const validEmbed = { tag: 'qwen3-embedding:0.6b', role: 'embed', estVramMb: 950, qualityScore: 70 };
  const badVramInputs = [0, -500, 128, 255, null, undefined, '', '   ', false, true, []];

  for (const badVram of badVramInputs) {
    const res = validateModelCatalog({
      version: 1,
      updatedAt: '2026-12-02T00:00:00Z',
      chatModels: [{ tag: 'bad-chat:4b', role: 'chat', estVramMb: badVram, qualityScore: 80 }],
      embedModels: [validEmbed],
    });
    assert.equal(res.ok, false, `Expected estVramMb=${JSON.stringify(badVram)} to be rejected`);
  }

  // Null/empty/boolean optional numeric fields must fall back rather than clamp to min
  const fallbackRes = validateModelCatalog({
    version: 1,
    updatedAt: '2026-12-02T00:00:00Z',
    chatModels: [
      {
        tag: 'valid-large:12b',
        role: 'chat',
        estVramMb: '8900',
        minCapMb: null,
        kvHeadroomMb: '',
        approxDiskGb: null,
        qualityScore: false,
        contextTokens: '   ',
      },
    ],
    embedModels: [
      {
        tag: 'valid-embed:4b',
        role: 'embed',
        estVramMb: 3150,
        minCapMb: '',
        mrlDim: null,
        qualityScore: null,
      },
    ],
  });
  assert.equal(fallbackRes.ok, true);
  const chat = fallbackRes.catalog.chatModels[0];
  const embed = fallbackRes.catalog.embedModels[0];
  assert.equal(chat.estVramMb, 8900);
  assert.equal(chat.minCapMb, 8900, 'minCapMb: null must fall back to max(2048, estVramMb), not clamp to 2048');
  assert.equal(chat.kvHeadroomMb, 0);
  assert.equal(chat.approxDiskGb, Number((8900 / 1024).toFixed(2)));
  assert.equal(chat.qualityScore, 50);
  assert.equal(chat.contextTokens, 8192);
  assert.equal(embed.minCapMb, 3150);
  assert.equal(embed.mrlDim, 512);
  assert.equal(embed.qualityScore, 50);
});

test('AUD-547: refreshModelCatalogFromRemote surfaces cache write errors and computes changed from effective catalog', async () => {
  const tmpDir = makeTempDir('amr-aud547-');
  clearModelCatalogMemoryCache();

  const futureCatalog = {
    version: 1,
    updatedAt: '2028-01-01T00:00:00Z',
    chatModels: [{ tag: 'qwen9:4b', role: 'chat', estVramMb: 3000, minCapMb: 4096, qualityScore: 91 }],
    embedModels: [{ tag: 'qwen9-embed:1b', role: 'embed', estVramMb: 900, minCapMb: 2048, qualityScore: 85 }],
  };

  // 1) Cache write failure: pass a regular file path as cacheDir so creating/writing cache file fails deterministically
  const blockingFile = path.join(tmpDir, 'not-a-directory');
  fs.writeFileSync(blockingFile, 'lock', 'utf8');
  const writeFailRes = await refreshModelCatalogFromRemote({
    pluginRoot: ROOT_DIR,
    cacheDir: blockingFile,
    force: true,
    fetchFn: async () => ({ ok: true, data: futureCatalog }),
  });
  assert.equal(writeFailRes.ok, false);
  assert.equal(writeFailRes.refreshed, false);
  assert.equal(writeFailRes.changed, false);
  assert.equal(writeFailRes.error, 'cache_write_failed');
  assert.equal(writeFailRes.catalog.source, 'bundled');

  // 2) Stale remote catalog (older updatedAt than bundled): loadEffectiveModelCatalog keeps bundled, so changed must be false
  const staleCacheDir = path.join(tmpDir, 'stale-cache');
  const staleRemoteCatalog = {
    version: 1,
    updatedAt: '2020-01-01T00:00:00Z',
    chatModels: [{ tag: 'ancient:4b', role: 'chat', estVramMb: 3000, minCapMb: 4096, qualityScore: 50 }],
    embedModels: [{ tag: 'ancient-embed:0.5b', role: 'embed', estVramMb: 800, minCapMb: 2048, qualityScore: 50 }],
  };
  const staleRes = await refreshModelCatalogFromRemote({
    pluginRoot: ROOT_DIR,
    cacheDir: staleCacheDir,
    force: true,
    fetchFn: async () => ({ ok: true, data: staleRemoteCatalog }),
  });
  assert.equal(staleRes.ok, true);
  assert.equal(staleRes.refreshed, true);
  assert.equal(staleRes.catalog.source, 'bundled');
  assert.equal(staleRes.changed, false, 'changed must be false when effective catalog stays bundled');

  // 3) Newer remote catalog still updates and sets changed=true
  const freshCacheDir = path.join(tmpDir, 'fresh-cache');
  const freshRes = await refreshModelCatalogFromRemote({
    pluginRoot: ROOT_DIR,
    cacheDir: freshCacheDir,
    force: true,
    fetchFn: async () => ({ ok: true, data: futureCatalog }),
  });
  assert.equal(freshRes.ok, true);
  assert.equal(freshRes.refreshed, true);
  assert.equal(freshRes.changed, true);
  assert.equal(freshRes.catalog.source, 'remote_cache');
  assert.equal(freshRes.catalog.chatModels[0].tag, 'qwen9:4b');
});

test('AUD-546: selectDowngradeModelFromCatalog enforces vramCapMb, minCapMb, and kvHeadroomMb even when currentVramMb > 0', () => {
  const bundled = loadBundledModelCatalog(ROOT_DIR);

  // 4 GB GPU running oversized 14B model (11000 MB): must NOT suggest gemma4:12b or qwen3.5:9b
  const dg4gb = selectDowngradeModelFromCatalog({
    currentModel: 'qwen3:14b',
    role: 'chat',
    currentVramMb: 11000,
    vramCapMb: 4096,
    catalog: bundled,
  });
  assert.ok(dg4gb);
  assert.equal(dg4gb.tag, 'qwen3:4b');
  assert.ok(dg4gb.minCapMb <= 4096);
  assert.ok(dg4gb.estVramMb + (dg4gb.kvHeadroomMb || 0) <= 4096);

  // 6 GB GPU running gemma4:12b (10000 MB): qwen3.5:9b has estVramMb 5600 + kvHeadroomMb 600 = 6200 > 6144 and minCapMb 10240 > 6144
  const dg6gb = selectDowngradeModelFromCatalog({
    currentModel: 'gemma4:12b',
    role: 'chat',
    currentVramMb: 10000,
    vramCapMb: 6144,
    catalog: bundled,
  });
  assert.ok(dg6gb);
  assert.equal(dg6gb.tag, 'qwen3:4b');
  assert.ok(dg6gb.minCapMb <= 6144);
  assert.ok(dg6gb.estVramMb + (dg6gb.kvHeadroomMb || 0) <= 6144);

  // Embedder downgrade on 6 GB GPU: must skip qwen3-embedding:4b (minCapMb 8192 > 6144) and pick 0.6b
  const dgEmbed6gb = selectDowngradeModelFromCatalog({
    currentModel: 'qwen3-embedding:8b',
    role: 'embed',
    currentVramMb: 5700,
    vramCapMb: 6144,
    catalog: bundled,
  });
  assert.ok(dgEmbed6gb);
  assert.equal(dgEmbed6gb.tag, 'qwen3-embedding:0.6b');

  // When current model fits cap (slow throughput), still downgrades strictly below currentVramMb - 256
  const dgSlow = selectDowngradeModelFromCatalog({
    currentModel: 'qwen3:4b',
    role: 'chat',
    currentVramMb: 3000,
    vramCapMb: 4096,
    catalog: bundled,
  });
  assert.ok(dgSlow);
  assert.equal(dgSlow.tag, 'qwen2.5-coder:3b');
});

test('AUD-505: buildProjectGraphPayload with startWatcher:false never spawns fs.watch via getArchitectureClusters or getDocRefGraph', () => {
  const tmpWs = makeTempDir('amr-aud505-');
  fs.writeFileSync(path.join(tmpWs, 'index.mjs'), 'import { helper } from "./helper.mjs";\nexport const run = () => helper();\n', 'utf8');
  fs.writeFileSync(path.join(tmpWs, 'helper.mjs'), 'export function helper() { return 42; }\n', 'utf8');
  fs.writeFileSync(path.join(tmpWs, 'README.md'), '# Demo\nSee `index.mjs` and `helper.mjs`.\n', 'utf8');

  const engine = new RamMemoryEngine({ budgetMb: 64 });
  assert.equal(engine.defaultStartWatcher, true, 'Default RamMemoryEngine has defaultStartWatcher=true');

  let ensureWatcherCalls = 0;
  const origEnsureWatcher = engine.ensureWatcher.bind(engine);
  engine.ensureWatcher = (ws) => {
    ensureWatcherCalls += 1;
    return origEnsureWatcher(ws);
  };

  try {
    const payload = buildProjectGraphPayload(engine, tmpWs, { startWatcher: false, includeDocs: true });
    assert.equal(payload.ok, true);
    assert.ok(payload.totalFiles >= 3);
    assert.equal(ensureWatcherCalls, 0, 'ensureWatcher must not be invoked when startWatcher: false');
    const ws = engine.getOrCreateWorkspace(tmpWs);
    assert.equal(ws.watcher, null, 'ws.watcher must remain null when startWatcher: false');

    // Also verify when ws.docRefGraph is null and getArchitectureClusters does not populate it
    ws.docRefGraph = null;
    const origGetArch = engine.getArchitectureClusters.bind(engine);
    engine.getArchitectureClusters = (rootDir, opts) => {
      const res = origGetArch(rootDir, opts);
      ws.docRefGraph = null;
      return res;
    };
    const payload2 = buildProjectGraphPayload(engine, tmpWs, { startWatcher: false, includeDocs: true });
    assert.equal(payload2.ok, true);
    assert.equal(ensureWatcherCalls, 0, 'ensureWatcher must not be invoked via docRefGraph fallback when startWatcher: false');
    assert.equal(ws.watcher, null, 'ws.watcher must still remain null');
    assert.ok(ws.docRefGraph, 'docRefGraph should still be computed safely without spawning a watcher');
  } finally {
    engine.close();
  }
});

test('AUD-510: EpisodicRepairIndex.archiveFacts redacts multi-line PEM keys and truncated command secrets before splitting/truncating', () => {
  const index = new EpisodicRepairIndex();
  const pemSecretLine1 = 'MIIEpAIBAAKCAQEA7VJTUt9Us8cKjMzEfYyjiWA4R4/M2bS1fWIcPm15jKeyBodyA';
  const pemSecretLine2 = 'AbCdEfGhIjKlMnOpQrStUvWxYz0123456789/SecretChunkB/PrivatePayload';
  const pemBeginRsa = ['-----BEGIN ', 'RSA PRIVATE KEY-----'].join('');
  const pemEndRsa = ['-----END ', 'RSA PRIVATE KEY-----'].join('');
  const pemBeginPriv = ['-----BEGIN ', 'PRIVATE KEY-----'].join('');
  const pemEndPriv = ['-----END ', 'PRIVATE KEY-----'].join('');
  const rawPemText = [
    'Fixed auth bug in core/auth.mjs validateSessionToken',
    pemBeginRsa,
    pemSecretLine1,
    pemSecretLine2,
    pemEndRsa,
  ].join('\r\n');

  const bearerToken = 'eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.superSecretPayload1234567890.signatureXYZ';
  const openaiKey = ['sk', 'proj', 'AbCdEfGhIjKlMnOpQrStUvWxYz0123456789Secret'].join('-');
  const stepPemLine = 'Q29uZmlkZW50aWFsU2VjcmV0S2V5TGluZUFhQmJDY0RkEeFf/StepBodyChunkC';

  const originalCmd1 = `curl -sS -H "Authorization: Bearer ${bearerToken}" https://api.example.com/v1/auth`;
  const originalCmd2 = `node scripts/deploy.mjs --api-key=${openaiKey} --env=prod`;
  const steps = [
    {
      role: 'assistant',
      content: [
        'Decided to keep core/auth.mjs contract intact',
        pemBeginPriv,
        stepPemLine,
        pemEndPriv,
      ].join('\n'),
      tool_calls: [
        { name: 'run_command', args: { CommandLine: originalCmd1 } },
        { name: 'run_command', args: { CommandLine: originalCmd2 } },
      ],
    },
  ];

  index.archiveFacts({
    convoId: 'aud510-convo',
    wsPath: '/tmp/aud510-ws',
    rawText: rawPemText,
    steps,
  });

  // Caller steps must not be mutated in place
  assert.equal(steps[0].tool_calls[0].args.CommandLine, originalCmd1);
  assert.equal(steps[0].tool_calls[1].args.CommandLine, originalCmd2);

  const allArchivedText = Array.from(index.buckets.values())
    .flat()
    .map((r) => `${r.text} ${(r.symbols || []).join(' ')} ${(r.files || []).join(' ')} ${(r.stems || []).join(' ')}`)
    .join('\n');

  // Verify ZERO leak of PEM bodies or truncated secret prefixes
  assert.equal(allArchivedText.includes('MIIEpAIBAAKCAQEA'), false, 'rawText PEM body line 1 leaked');
  assert.equal(allArchivedText.includes('SecretChunkB'), false, 'rawText PEM body line 2 leaked');
  assert.equal(allArchivedText.includes('StepBodyChunkC'), false, 'step.content PEM body leaked');
  assert.equal(allArchivedText.includes('eyJhbGciOiJIUz'), false, 'truncated Bearer token prefix leaked');
  assert.equal(allArchivedText.includes('sk-proj-AbCdEf'), false, 'truncated sk-proj key prefix leaked');

  // Verify normal salient facts are preserved and recallable
  const recall = index.recallFacts({
    convoId: 'aud510-convo',
    wsPath: '/tmp/aud510-ws',
    query: 'core/auth.mjs validateSessionToken',
    topK: 5,
  });
  assert.ok(recall.recalled.length > 0);
  assert.ok(recall.formattedHint.includes('core/auth.mjs'));
  assert.equal(recall.formattedHint.includes('MIIEpAIBAAKCAQEA'), false);
  assert.equal(recall.formattedHint.includes('eyJhbGciOiJIUz'), false);
});
