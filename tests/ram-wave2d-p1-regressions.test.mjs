import { makeTempDir, registerSuiteLifecycle } from './helpers/router-test-env.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { RamMemoryEngine } from '../core/ram-memory-engine.mjs';
import {
  augmentJsMethodSymbols,
  enrichMultiTurnChatQuery,
  extractSearchTokens,
  inferEffectiveSymbolEndLine,
} from '../core/ram/ram-index-helpers.mjs';
import { buildHybridGoldContextImpl } from '../core/ram/ram-search.mjs';
import { aggregateSemanticGraphHits } from '../core/project-graph-builder.mjs';
import { loadWorkspaceVectorStore, saveWorkspaceVectorStore } from '../core/gpu/gpu-vector-skills.mjs';
import { gpuRuntime, ramVectorCache } from '../core/gpu/gpu-shared-state.mjs';

registerSuiteLifecycle(test);

function safeRmDir(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 });
  } catch {}
}

test('AUD-378: queryKnowledgeGraph resolves case-mismatched absolute Windows paths in resolveTargetRel', () => {
  const wsDir = makeTempDir('amr-ram-378-');
  const srcDir = path.join(wsDir, 'src');
  fs.mkdirSync(srcDir, { recursive: true });
  fs.writeFileSync(path.join(srcDir, 'AlphaCore.mjs'), 'export function alphaCoreFn() { return 1; }\n', 'utf8');
  fs.writeFileSync(
    path.join(srcDir, 'BetaCaller.mjs'),
    "import { alphaCoreFn } from './AlphaCore.mjs';\nexport function runBeta() { return alphaCoreFn(); }\n",
    'utf8'
  );

  const ram = new RamMemoryEngine();
  try {
    ram.ensureWarm(wsDir);
    const mixedCaseAbs = path.join(wsDir, 'SRC', 'alphacore.mjs');
    const qRes = ram.queryKnowledgeGraph(wsDir, { mode: 'affected', target: mixedCaseAbs });
    assert.equal(qRes.ok, true);
    assert.match(qRes.formatted, /BetaCaller\.mjs/);

    const expRes = ram.queryKnowledgeGraph(wsDir, { mode: 'explain', target: mixedCaseAbs });
    assert.equal(expRes.ok, true);
    assert.match(expRes.formatted, /src\/AlphaCore\.mjs/);
  } finally {
    ram.close();
    safeRmDir(wsDir);
  }
});

test('AUD-446: searchWorkspace fastMode finds exact match line > 1 with Int32Array lineOffsets', () => {
  const wsDir = makeTempDir('amr-ram-446-');
  const lines = Array.from({ length: 60 }, (_, idx) => `// comment line ${idx + 1}`);
  lines[45] = 'const uniqueFastNeedleToken = 42;';
  fs.writeFileSync(path.join(wsDir, 'fast-lines.mjs'), lines.join('\n') + '\n', 'utf8');

  const ram = new RamMemoryEngine();
  try {
    const ws = ram.ensureWarm(wsDir);
    const entry = ws.files.get('fast-lines.mjs');
    assert.ok(entry?.lineOffsets instanceof Int32Array);
    const res = ram.search(wsDir, 'uniqueFastNeedleToken', { fastMode: true, maxResults: 3, contextLines: 1 });
    assert.equal(res.ok, true);
    assert.ok(res.results.length > 0);
    assert.equal(res.results[0].line, 46);
  } finally {
    ram.close();
    safeRmDir(wsDir);
  }
});

test('AUD-447: searchWorkspaceSemantic snapshots ws.files and skips background reindex after engine.close()', async () => {
  const wsDir = makeTempDir('amr-ram-447-');
  for (let i = 0; i < 12; i++) {
    fs.writeFileSync(
      path.join(wsDir, `mod-${i}.mjs`),
      `export function computeModuleValue${i}(input) {\n  return Number(input || 0) + ${i};\n}\n`,
      'utf8'
    );
  }

  const prevStatePath = process.env.TUNNEL_TEST_STATE_PATH;
  const stateDir = makeTempDir('amr-ram-447-state-');
  const statePath = path.join(stateDir, 'router-state.json');
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      if (req.url === '/api/tags') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ models: [{ name: 'qwen3-embedding:0.6b', size: 600 * 1024 * 1024 }] }));
        return;
      }
      if (req.url === '/api/ps') {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ models: [{ name: 'qwen3-embedding:0.6b', size_vram: 600 * 1024 * 1024 }] }));
        return;
      }
      if (req.url === '/api/embed') {
        const parsed = JSON.parse(body || '{}');
        const inputs = Array.isArray(parsed.input) ? parsed.input : [parsed.input];
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({ embeddings: inputs.map(() => Array(512).fill(0.04)) }));
        return;
      }
      res.writeHead(404);
      res.end();
    });
  });
  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const port = server.address().port;
  fs.writeFileSync(
    statePath,
    JSON.stringify({
      gpuEnabled: true,
      gpuSemanticSearch: true,
      gpuEndpoint: `http://127.0.0.1:${port}`,
      gpuChatModel: 'qwen3:4b',
      gpuEmbedModel: 'qwen3-embedding:0.6b',
      gpuMaxVramMb: 4096,
    }),
    'utf8'
  );
  process.env.TUNNEL_TEST_STATE_PATH = statePath;
  const prevOllamaOfflineUntilTs = gpuRuntime.ollamaOfflineUntilTs;
  const prevNvidiaProbeCache = gpuRuntime.nvidiaProbeCache;
  const prevOllamaTagsCache = gpuRuntime.ollamaTagsCache;
  const prevOllamaPsCache = gpuRuntime.ollamaPsCache;
  gpuRuntime.ollamaOfflineUntilTs = 0;
  gpuRuntime.nvidiaProbeCache = {
    ts: Date.now(),
    data: {
      available: true,
      vendor: 'nvidia',
      isDiscrete: true,
      vramReliable: true,
      totalMb: 16384,
      freeMb: 12000,
      tempC: 45,
      utilPct: 5,
    },
  };
  ramVectorCache.clear();

  // Seed disk vector store so a race with cleared ws.files would wipe it if unguarded
  const seedStore = loadWorkspaceVectorStore(wsDir, 'qwen3-embedding:0.6b');
  const unitVec = new Int8Array(512);
  unitVec[0] = 127;
  for (let i = 0; i < 2; i++) {
    seedStore.files.set(`mod-${i}.mjs`, { sha1: `seed-${i}`, chunks: [{ startLine: 1, endLine: 1, vec: unitVec }] });
  }
  saveWorkspaceVectorStore(wsDir, seedStore);

  const ram = new RamMemoryEngine();
  try {
    await ram.searchSemantic(wsDir, 'computeModuleValue1', { maxResults: 3, maxForegroundIndexFiles: 8, reindexMissing: true });
    ram.close();
    await new Promise((r) => setTimeout(r, 80));

    ramVectorCache.clear();
    const store = loadWorkspaceVectorStore(wsDir, 'qwen3-embedding:0.6b');
    assert.ok(store.files.size >= 8, `Expected disk vector store NOT to be wiped after ram.close(), got ${store.files.size}`);
  } finally {
    ram.close();
    gpuRuntime.ollamaOfflineUntilTs = prevOllamaOfflineUntilTs;
    gpuRuntime.nvidiaProbeCache = prevNvidiaProbeCache;
    gpuRuntime.ollamaTagsCache = prevOllamaTagsCache;
    gpuRuntime.ollamaPsCache = prevOllamaPsCache;
    ramVectorCache.clear();
    if (prevStatePath === undefined) delete process.env.TUNNEL_TEST_STATE_PATH;
    else process.env.TUNNEL_TEST_STATE_PATH = prevStatePath;
    await new Promise((resolve) => { server.close(resolve); server.closeAllConnections?.(); });
    safeRmDir(wsDir);
    safeRmDir(stateDir);
  }
});

test('AUD-480: buildGroundedChatPack preserves focusFile and explicitQueryFiles when >25 symbol matches exist', () => {
  const wsDir = makeTempDir('amr-ram-480-');
  for (let i = 0; i < 30; i++) {
    fs.writeFileSync(
      path.join(wsDir, `sym-${String(i).padStart(2, '0')}.mjs`),
      `export function sharedTargetSym${i}() {\n  return ${i};\n}\n`,
      'utf8'
    );
  }
  fs.writeFileSync(
    path.join(wsDir, 'focus-only.mjs'),
    'export function anchorHandler() {\n  return "focus-ok";\n}\n',
    'utf8'
  );
  fs.writeFileSync(
    path.join(wsDir, 'explicit-note.mjs'),
    'export function noteEntry() {\n  return "explicit-ok";\n}\n',
    'utf8'
  );

  const ram = new RamMemoryEngine();
  try {
    ram.ensureWarm(wsDir);
    const pack = ram.buildGroundedChatPack(
      wsDir,
      'Explain sharedTargetSym and check explicit-note.mjs',
      {
        focusFile: 'focus-only.mjs',
        maxFiles: 5,
        maxChars: 8000,
      }
    );
    const sourceFiles = (pack.sources || []).map((s) => s.file);
    assert.ok(sourceFiles.includes('focus-only.mjs'), `Expected focus-only.mjs in sources, got ${sourceFiles.join(', ')}`);
    assert.ok(sourceFiles.includes('explicit-note.mjs'), `Expected explicit-note.mjs in sources, got ${sourceFiles.join(', ')}`);
  } finally {
    ram.close();
    safeRmDir(wsDir);
  }
});

test('AUD-015, AUD-158, AUD-159, AUD-160, AUD-330, AUD-361, AUD-398: RAM engine Wave 2A.2 P1 regressions', async () => {
  // AUD-015: evictToTarget resets warmedAt=0 on emptied workspace so ensureWarm re-warms
  const wsA = makeTempDir('amr-ram-015-a-');
  const wsB = makeTempDir('amr-ram-015-b-');
  fs.writeFileSync(path.join(wsA, 'alpha.mjs'), 'export function alphaWarm() { return 1; }\n', 'utf8');
  fs.writeFileSync(path.join(wsB, 'beta.mjs'), `export function betaWarm() { return "${'x'.repeat(200)}"; }\n`, 'utf8');
  const eng15 = new RamMemoryEngine({ budgetMb: 1, startWatcher: false, sqliteKnowledgeEnabled: false });
  try {
    eng15.ensureWarm(wsA);
    const wsObjA = eng15.getOrCreateWorkspace(wsA);
    assert.equal(wsObjA.files.size, 1);
    eng15.evictToTarget(0);
    assert.equal(wsObjA.files.size, 0);
    assert.equal(wsObjA.warmedAt, 0, 'Emptied workspace must reset warmedAt = 0');
    const rewarmed = eng15.ensureWarm(wsA);
    assert.equal(rewarmed.files.size, 1, 'ensureWarm must re-warm previously evicted workspace');
  } finally {
    eng15.close();
  }

  // AUD-158: linear O(N) runtime on 100k uppercase run & 50k unbroken token in FILE_MENTION_RE
  const t0 = performance.now();
  const toks = extractSearchTokens('A'.repeat(100000));
  const enriched = enrichMultiTurnChatQuery('check status', [{ role: 'user', content: 'a'.repeat(50000) }]);
  const redosMs = performance.now() - t0;
  assert.equal(toks.size, 0); // >48 char token skipped
  assert.ok(typeof enriched === 'string');
  assert.ok(redosMs < 150, `Expected linear O(N) runtime <150ms, got ${redosMs.toFixed(1)}ms`);

  // AUD-159 & AUD-160: inferEffectiveSymbolEndLine skips {} inside multi-line params & augmentJsMethodSymbols computes real endLine
  const methodSrc = [
    'export class Service {',
    '  async handle(',
    '    { alpha, beta } = {},',
    '    opts: { id: string } = { id: "1" }',
    '  ) {',
    '    const sum = alpha || beta;',
    '    return sum;',
    '  }',
    '}',
  ].join('\n');
  const lines = methodSrc.split('\n');
  const fakeEntry = {
    lineCount: lines.length,
    buf: Buffer.from(methodSrc, 'utf8'),
    lineOffsets: (() => {
      const arr = [0];
      for (let i = 0; i < methodSrc.length; i++) if (methodSrc[i] === '\n') arr.push(i + 1);
      return Int32Array.from(arr);
    })(),
  };
  const aug = augmentJsMethodSymbols('.ts', methodSrc, [{ name: 'Service', kind: 'class', startLine: 1, endLine: 9 }]);
  const handleSym = aug.find((s) => s.name === 'handle');
  assert.ok(handleSym, 'augmentJsMethodSymbols must detect multi-line destructured method');
  assert.equal(handleSym.endLine, 8, 'augmentJsMethodSymbols must compute actual closing brace line 8');
  const effEnd = inferEffectiveSymbolEndLine(fakeEntry, aug, 2, 2);
  assert.equal(effEnd, 8, 'inferEffectiveSymbolEndLine must ignore {} inside multi-line parameter list');

  // AUD-330: queryKnowledgeGraphImpl({ startWatcher: false }) never creates fs.watch handles across sub-modes
  const wsGraph = makeTempDir('amr-ram-330-');
  fs.mkdirSync(path.join(wsGraph, 'src'), { recursive: true });
  fs.writeFileSync(path.join(wsGraph, 'src', 'a.mjs'), "import { bFn } from './b.mjs';\nexport function aFn() { return bFn(); }\n", 'utf8');
  fs.writeFileSync(path.join(wsGraph, 'src', 'b.mjs'), 'export function bFn() { return 1; }\n', 'utf8');
  const eng330 = new RamMemoryEngine({ startWatcher: true, sqliteKnowledgeEnabled: false });
  try {
    eng330.ensureWarm(wsGraph, { startWatcher: false });
    const ws330 = eng330.getOrCreateWorkspace(wsGraph);
    assert.equal(ws330.watcher, null);
    for (const mode of ['clusters', 'god_nodes', 'summary', 'bridges', 'questions', 'report']) {
      eng330.queryKnowledgeGraph(wsGraph, { mode, startWatcher: false });
      assert.equal(ws330.watcher, null, `queryKnowledgeGraph(mode=${mode}, startWatcher:false) leaked fs.watch`);
    }
    eng330.queryKnowledgeGraph(wsGraph, { mode: 'path', from: 'aFn', to: 'bFn', startWatcher: false });
    assert.equal(ws330.watcher, null, 'queryKnowledgeGraph(mode=path, startWatcher:false) leaked fs.watch');
    eng330.queryKnowledgeGraph(wsGraph, { mode: 'explain', target: 'src/a.mjs', startWatcher: false });
    assert.equal(ws330.watcher, null, 'queryKnowledgeGraph(mode=explain, startWatcher:false) leaked fs.watch');
  } finally {
    eng330.close();
  }

  // AUD-361: buildHybridGoldContextImpl / hybrid results emit snippet, score, rrfScore, line for aggregateSemanticGraphHits
  const eng361 = new RamMemoryEngine({ startWatcher: false, sqliteKnowledgeEnabled: false });
  try {
    eng361.ensureWarm(wsGraph, { startWatcher: false });
    const gold = buildHybridGoldContextImpl(eng361, wsGraph, 'bFn', [{ file: 'src/a.mjs', startLine: 1, endLine: 2, similarity: 0.41 }], { maxResults: 3 });
    assert.equal(gold.ok, true);
    for (const r of gold.results) {
      assert.ok(typeof r.snippet === 'string' && r.snippet.length > 0, 'Hybrid result must include non-empty snippet');
      assert.ok(Number.isFinite(r.score) && r.score > 0, 'Hybrid result must include finite score');
      assert.ok(Number.isFinite(r.rrfScore) && r.rrfScore > 0, 'Hybrid result must include finite rrfScore');
      assert.ok(Number.isFinite(r.line) && r.line >= 1, 'Hybrid result must include line');
    }
    const agg = aggregateSemanticGraphHits(gold, 'bFn');
    assert.equal(agg.ok, true);
    assert.ok(agg.matches.some((m) => m.snippet.length > 0));
  } finally {
    eng361.close();
  }

  // AUD-398: searchComposerContextFastImpl keeps explicitly mentioned file even with 20+ .mjs files
  const ws398 = makeTempDir('amr-ram-398-');
  for (let i = 0; i < 20; i++) {
    fs.writeFileSync(path.join(ws398, `a-mod-${String(i).padStart(2, '0')}.mjs`), `export function modHelper${i}() { return ${i}; }\n`, 'utf8');
  }
  fs.writeFileSync(path.join(ws398, 'zzz-target-server.mjs'), 'export function bootGateway() { return 200; }\n', 'utf8');
  const eng398 = new RamMemoryEngine({ startWatcher: false, sqliteKnowledgeEnabled: false });
  try {
    eng398.ensureWarm(ws398, { startWatcher: false });
    const comp = eng398.searchComposerContextFast(ws398, 'check zzz-target-server.mjs and modHelper', { maxFiles: 5 });
    assert.ok(comp.matchedFiles.includes('zzz-target-server.mjs'), `Expected zzz-target-server.mjs in matchedFiles, got ${comp.matchedFiles.join(', ')}`);
  } finally {
    eng398.close();
  }
});
