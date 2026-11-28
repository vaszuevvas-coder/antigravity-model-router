import { makeTempDir, registerSuiteLifecycle } from './helpers/router-test-env.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { RamMemoryEngine } from '../core/ram-memory-engine.mjs';
import { loadWorkspaceVectorStore, saveWorkspaceVectorStore } from '../core/gpu/gpu-vector-skills.mjs';
import { gpuRuntime, ramVectorCache } from '../core/gpu/gpu-shared-state.mjs';

registerSuiteLifecycle(test);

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
    if (prevStatePath === undefined) delete process.env.TUNNEL_TEST_STATE_PATH;
    else process.env.TUNNEL_TEST_STATE_PATH = prevStatePath;
    server.closeAllConnections?.();
    await new Promise((resolve) => server.close(resolve));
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
  }
});
