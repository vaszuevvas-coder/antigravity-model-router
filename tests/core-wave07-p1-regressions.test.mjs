import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeTempDir, registerSuiteLifecycle } from './helpers/router-test-env.mjs';
import {
  getOrBuildProjectPassport,
  getSessionHandoff,
  updateProjectPassport,
} from '../core/session-handoff.mjs';
import {
  computePatchedContent,
  computeSymbolReplacement,
  parseSearchReplaceBlocks,
  simulateToolEditInMemory,
} from '../core/diff-patcher.mjs';
import { ensureOllamaRunning } from '../core/gpu/gpu-vram-runtime.mjs';
import { gpuRuntime } from '../core/gpu/gpu-shared-state.mjs';
import { checkHistoryCompaction } from '../core/history-compactor.mjs';
import { checkAndRecordRead } from '../core/read-dedup.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');

registerSuiteLifecycle(test);

// =============================================================================
// AUD-193: getSessionHandoff must not create .agents/ on pure reads
// =============================================================================
test('AUD-193: getSessionHandoff defaults createDir=false and never creates .agents/ on pure reads or real workspaces under NODE_TEST_CONTEXT', () => {
  const freshWs = makeTempDir('amr-w07-193-');
  const agentsDir = path.join(freshWs, '.agents');
  assert.equal(fs.existsSync(agentsDir), false);

  const handoff = getSessionHandoff(freshWs);
  assert.ok(handoff && typeof handoff === 'object');
  assert.equal(fs.existsSync(agentsDir), false, 'Default getSessionHandoff() must not create .agents/ directory');

  // Even with explicit createDir: true on a real repo subdir under NODE_TEST_CONTEXT, must not mutate repo
  const realSubdir = path.join(ROOT_DIR, 'scripts');
  const realAgentsDir = path.join(realSubdir, '.agents');
  const existedBefore = fs.existsSync(realAgentsDir);
  const realRead = getSessionHandoff(realSubdir, { createDir: true });
  assert.ok(realRead && typeof realRead === 'object');
  if (!existedBefore) {
    assert.equal(fs.existsSync(realAgentsDir), false, 'getSessionHandoff(realSubdir, { createDir: true }) must not create .agents/ under NODE_TEST_CONTEXT');
  }
});

// =============================================================================
// AUD-191: getOrBuildProjectPassport preserves saved entrypoints & invariants when stack is empty
// =============================================================================
test('AUD-191: getOrBuildProjectPassport preserves stackless saved entrypoints/invariants and merges them when a manifest is added later', () => {
  const ws = makeTempDir('amr-w07-191-');

  const saved = updateProjectPassport({
    workspaceRoot: ws,
    entrypoints: ['app.py'],
    invariants: ['Strict typing'],
  });
  assert.equal(saved.stack, '');
  assert.deepEqual(saved.entrypoints, ['app.py']);
  assert.deepEqual(saved.invariants, ['Strict typing']);

  // Non-manifest read must preserve saved entrypoints & invariants
  const readBack = getOrBuildProjectPassport(ws, { createDir: false });
  assert.deepEqual(readBack.entrypoints, ['app.py']);
  assert.deepEqual(readBack.invariants, ['Strict typing']);

  // Later, a package.json manifest is added to the workspace
  fs.writeFileSync(
    path.join(ws, 'package.json'),
    JSON.stringify({ name: 'late-manifest', main: 'index.js', type: 'module' }),
    'utf8'
  );
  fs.writeFileSync(path.join(ws, 'index.js'), 'export const ok = true;\n', 'utf8');

  // Read-only merge must keep saved entrypoints & invariants alongside detected stack
  const mergedReadOnly = getOrBuildProjectPassport(ws, { createDir: false });
  assert.ok(mergedReadOnly.stack.length > 0, 'Should detect stack from newly added package.json');
  assert.ok(mergedReadOnly.entrypoints.includes('app.py'), 'Saved entrypoint app.py must survive manifest detection');
  assert.ok(mergedReadOnly.invariants.includes('Strict typing'), 'Saved invariant must survive manifest detection');

  // Persisted write merge must also preserve saved entrypoints & invariants on disk
  const mergedPersisted = getOrBuildProjectPassport(ws, { createDir: true });
  assert.ok(mergedPersisted.stack.length > 0);
  assert.ok(mergedPersisted.entrypoints.includes('app.py'));
  assert.ok(mergedPersisted.invariants.includes('Strict typing'));

  const onDisk = JSON.parse(fs.readFileSync(path.join(ws, '.agents', 'project-passport.json'), 'utf8'));
  assert.ok(onDisk.entrypoints.includes('app.py'));
  assert.ok(onDisk.invariants.includes('Strict typing'));
});

// =============================================================================
// AUD-201: parseSearchReplaceBlocks handles UTF-8 BOM and rejects stray REPLACE in IDLE
// =============================================================================
test('AUD-201: parseSearchReplaceBlocks strips leading UTF-8 BOM and rejects stray REPLACE markers in IDLE state', () => {
  const bomMultiPatch =
    '\uFEFF<<<<<<< SEARCH\nconst a = 1;\n=======\nconst a = 2;\n>>>>>>> REPLACE\n' +
    '<<<<<<< SEARCH\nconst b = 1;\n=======\nconst b = 2;\n>>>>>>> REPLACE';

  const blocks = parseSearchReplaceBlocks(bomMultiPatch);
  assert.equal(blocks.length, 2, 'BOM-prefixed Block #1 must not be silently dropped');
  assert.equal(blocks[0].search, 'const a = 1;');
  assert.equal(blocks[0].replace, 'const a = 2;');
  assert.equal(blocks[1].search, 'const b = 1;');
  assert.equal(blocks[1].replace, 'const b = 2;');

  const patched = computePatchedContent('const a = 1;\nconst b = 1;\n', bomMultiPatch);
  assert.equal(patched.appliedBlocks, 2);
  assert.equal(patched.nextContent, 'const a = 2;\nconst b = 2;\n');

  // Typo in Block #1 opening marker (6 '<') leaves state IDLE -> stray >>>>>>> REPLACE must throw
  const typoMultiPatch =
    '<<<<<< SEARCH\nconst a = 1;\n=======\nconst a = 2;\n>>>>>>> REPLACE\n' +
    '<<<<<<< SEARCH\nconst b = 1;\n=======\nconst b = 2;\n>>>>>>> REPLACE';
  assert.throws(
    () => parseSearchReplaceBlocks(typoMultiPatch),
    /Malformed SEARCH\/REPLACE block/
  );
});

// =============================================================================
// AUD-202: computeSymbolReplacement precise Go receiver & Rust impl block lookup
// =============================================================================
test('AUD-202: computeSymbolReplacement matches Rust impl blocks and Go receivers precisely without parameter/substring false hits', () => {
  const rsCode = [
    'struct Server {}',
    'struct Client {}',
    'struct HttpServer {}',
    '',
    'fn handle(s: &Server) -> i32 {',
    '    0',
    '}',
    '',
    'fn make_handler() -> impl Server {',
    '    Server {}',
    '}',
    '',
    'impl Client {',
    '    fn handle(&self, s: &Server) -> i32 {',
    '        1',
    '    }',
    '}',
    '',
    'impl HttpServer {',
    '    fn handle(&self) -> i32 {',
    '        2',
    '    }',
    '}',
    '',
    'impl<T> Server<T>',
    'where',
    '    T: Clone,',
    '{',
    '    pub fn handle(&self) -> i32 {',
    '        3',
    '    }',
    '}',
  ].join('\n');

  const rsPatched = computeSymbolReplacement(
    rsCode,
    'Server.handle',
    '    pub fn handle(&self) -> i32 {\n        99\n    }',
    'server.rs'
  );
  assert.match(rsPatched.nextContent, /pub fn handle\(&self\) -> i32 \{\n\s+99\n\s+\}/);
  assert.match(rsPatched.nextContent, /fn handle\(&self, s: &Server\) -> i32 \{\n\s+1\n\s+\}/);
  assert.match(rsPatched.nextContent, /impl HttpServer \{\n\s+fn handle\(&self\) -> i32 \{\n\s+2\n\s+\}/);
  assert.match(rsPatched.nextContent, /fn handle\(s: &Server\) -> i32 \{\n\s+0\n\}/);

  // Rust file without impl Server must NOT match Client.handle(&self, s: &Server)
  const rsNoServerImpl = [
    'impl Client {',
    '    fn handle(&self, s: &Server) -> i32 {',
    '        1',
    '    }',
    '}',
  ].join('\n');
  assert.throws(
    () => computeSymbolReplacement(rsNoServerImpl, 'Server.handle', '    fn handle(&self) {}', 'client.rs'),
    /not found/i
  );

  // Trait impl in Rust: impl Handler for Server
  const rsTraitImpl = [
    'impl Handler for Server {',
    '    fn serve(&self) -> i32 {',
    '        7',
    '    }',
    '}',
  ].join('\n');
  const rsTraitPatched = computeSymbolReplacement(
    rsTraitImpl,
    'Server.serve',
    '    fn serve(&self) -> i32 {\n        42\n    }',
    'trait_server.rs'
  );
  assert.match(rsTraitPatched.nextContent, /42/);

  // Go: must match only receiver type Server (not Client param *Server, not HttpServer, not var named Server, not free func)
  const goCode = [
    'package net',
    '',
    'func handle(s *Server) int {',
    '  return 0',
    '}',
    '',
    'func (c *Client) handle(s *Server) int {',
    '  return 1',
    '}',
    '',
    'func (s *HttpServer) handle() int {',
    '  return 2',
    '}',
    '',
    'func (Server *Client) handle() int {',
    '  return 3',
    '}',
    '',
    'func (s *Server[T]) handle() int {',
    '  return 4',
    '}',
  ].join('\n');

  const goPatched = computeSymbolReplacement(
    goCode,
    'Server.handle',
    'func (s *Server[T]) handle() int {\n  return 44\n}',
    'server.go'
  );
  assert.match(goPatched.nextContent, /func \(s \*Server\[T\]\) handle\(\) int \{\n  return 44\n\}/);
  assert.match(goPatched.nextContent, /func \(c \*Client\) handle\(s \*Server\) int \{\n  return 1\n\}/);
  assert.match(goPatched.nextContent, /func \(s \*HttpServer\) handle\(\) int \{\n  return 2\n\}/);
  assert.match(goPatched.nextContent, /func \(Server \*Client\) handle\(\) int \{\n  return 3\n\}/);
  assert.match(goPatched.nextContent, /func handle\(s \*Server\) int \{\n  return 0\n\}/);
});

// =============================================================================
// AUD-203: simulateToolEditInMemory respects StartLine/EndLine & AllowMultiple semantics
// =============================================================================
test('AUD-203: simulateToolEditInMemory scopes replacements to StartLine/EndLine and skips ambiguous multi-match edits unless AllowMultiple=true', () => {
  const ws = makeTempDir('amr-w07-203-');
  const file = path.join(ws, 'dual.mjs');
  const src = [
    'export async function loadRemote(fetchData) {',
    '  return null;',
    '}',
    '',
    'export function loadSync() {',
    '  return null;',
    '}',
    '',
  ].join('\n');
  fs.writeFileSync(file, src, 'utf8');

  // 1. Scoped to async function lines 1..3 -> valid syntax, sync function untouched
  const scoped = simulateToolEditInMemory(
    'edit_file',
    {
      Path: file,
      Target: 'return null;',
      Replacement: 'return await fetchData();',
      StartLine: 1,
      EndLine: 3,
    },
    { workspaceRoot: ws }
  );
  assert.equal(scoped.checked, true);
  assert.equal(scoped.valid, true, `Scoped edit inside async fn must pass syntax check, got: ${scoped.error}`);
  assert.match(scoped.simulatedContent, /export async function loadRemote[\s\S]*return await fetchData\(\);/);
  assert.match(scoped.simulatedContent, /export function loadSync\(\) \{\n  return null;\n\}/);

  // 2. Unscoped ambiguous match with AllowMultiple omitted -> skip simulation instead of injecting await into sync fn
  const ambiguous = simulateToolEditInMemory(
    'edit_file',
    {
      Path: file,
      Target: 'return null;',
      Replacement: 'return await fetchData();',
    },
    { workspaceRoot: ws }
  );
  assert.equal(ambiguous.checked, false);
  assert.equal(ambiguous.valid, true);
  assert.equal(ambiguous.simulatedContent, null);

  // 3. Explicit AllowMultiple: true -> replaces both occurrences, triggering real syntax error in sync fn
  const multi = simulateToolEditInMemory(
    'edit_file',
    {
      Path: file,
      Target: 'return null;',
      Replacement: 'return await fetchData();',
      AllowMultiple: true,
    },
    { workspaceRoot: ws }
  );
  assert.equal(multi.checked, true);
  assert.equal(multi.valid, false);
});

// =============================================================================
// AUD-229: ensureOllamaRunning bypasses offline backoff on initial /api/tags probe when gpuAutoStart=true
// =============================================================================
test('AUD-229: ensureOllamaRunning probes /api/tags with bypassOfflineBackoff when gpuAutoStart=true', async () => {
  let probeHits = 0;
  const server = http.createServer((req, res) => {
    if (req.url === '/api/tags') {
      probeHits += 1;
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ models: [{ name: 'qwen3.5:9b' }] }));
      return;
    }
    res.writeHead(404);
    res.end();
  });

  await new Promise((resolve) => server.listen(0, '127.0.0.1', resolve));
  const { port } = server.address();
  const endpoint = `http://127.0.0.1:${port}`;

  const prevUntil = gpuRuntime.ollamaOfflineUntilTs;
  const prevEndpoint = gpuRuntime.ollamaOfflineEndpoint;
  const prevSpawnTs = gpuRuntime.lastOllamaSpawnTs;
  const prevPromise = gpuRuntime.ensureOllamaPromise;

  try {
    // Arm both offline backoff circuit breaker AND spawn cooldown
    gpuRuntime.ollamaOfflineUntilTs = Date.now() + 15000;
    gpuRuntime.ollamaOfflineEndpoint = endpoint;
    gpuRuntime.lastOllamaSpawnTs = Date.now();
    gpuRuntime.ensureOllamaPromise = null;

    // With gpuAutoStart: false, backoff circuit still short-circuits without hitting network
    const blocked = await ensureOllamaRunning({
      gpuEnabled: true,
      gpuAutoStart: false,
      gpuEndpoint: endpoint,
    });
    assert.equal(blocked.ok, false);
    assert.equal(probeHits, 0);

    // With gpuAutoStart: true, initial probe must bypass offline backoff and discover live Ollama
    const recovered = await ensureOllamaRunning({
      gpuEnabled: true,
      gpuAutoStart: true,
      gpuEndpoint: endpoint,
    });
    assert.equal(recovered.ok, true, `Expected live Ollama discovery, got: ${recovered.error}`);
    assert.equal(recovered.running, true);
    assert.equal(probeHits, 1);
    assert.equal(gpuRuntime.ollamaOfflineUntilTs, 0);
    assert.equal(gpuRuntime.ollamaOfflineEndpoint, '');
    assert.equal(recovered.models.length, 1);
  } finally {
    gpuRuntime.ollamaOfflineUntilTs = prevUntil;
    gpuRuntime.ollamaOfflineEndpoint = prevEndpoint;
    gpuRuntime.lastOllamaSpawnTs = prevSpawnTs;
    gpuRuntime.ensureOllamaPromise = prevPromise;
    await new Promise((resolve) => { server.close(resolve); server.closeAllConnections?.(); });
  }
});

// =============================================================================
// AUD-210 & AUD-209: Strategic Compact must not poison resetTimestamps; Epoch-0 CHECKPOINT must invalidate dedup & reset strategic flag
// =============================================================================
test('AUD-210 & AUD-209: Strategic Compact preserves read-dedup cache (no resetTimestamps mutation), while Epoch-0 CHECKPOINT refreshes resetTimestamps, clears strategicNotifiedEpochs, and invalidates read-dedup', async () => {
  const ws = makeTempDir('amr-w07-209-210-');
  const cacheDir = process.env.TUNNEL_CACHE_DIR;
  const convoId = `conv-w07-epoch0-${Date.now()}`;
  const sampleFile = path.join(ws, 'module.mjs');
  fs.writeFileSync(
    sampleFile,
    Array.from({ length: 40 }, (_, i) => `export const val_${i} = ${i} * 10; // padding to exceed 600B read-dedup threshold`).join('\n') + '\n',
    'utf8'
  );

  const trPath = path.join(ws, 'transcript.jsonl');
  fs.writeFileSync(
    trPath,
    [
      JSON.stringify({ type: 'USER_INPUT', content: 'Inspect module.mjs', input_tokens: 60000, cache_read_tokens: 0 }),
      JSON.stringify({ type: 'PLANNER_RESPONSE', content: 'Ready for edits', input_tokens: 62000, cache_read_tokens: 0 }),
    ].join('\n') + '\n',
    'utf8'
  );

  // Step 1: Cache a file read via Read-Once Guard in Epoch 0
  const firstRead = checkAndRecordRead({
    conversationId: convoId,
    filePath: sampleFile,
    startLine: 1,
    endLine: 50,
    workspaceRoot: ws,
    stepIdx: 1,
  });
  assert.equal(firstRead.allow, true);
  assert.equal(firstRead.duplicate, false);

  // Step 2 (AUD-210): Strategic Compact suggestion at 62% of Epoch 0 (no actual compaction!)
  const strategic = await checkHistoryCompaction({
    conversationId: convoId,
    transcriptPath: trPath,
    thresholdTokens: 100000,
    phaseTransition: 'explore_to_edit',
    workspaceRoot: ws,
    lang: 'en',
  });
  assert.equal(strategic.strategicCompactionSuggested, true);

  const stateAfterStrategic = JSON.parse(fs.readFileSync(path.join(cacheDir, 'compaction-state.json'), 'utf8'));
  assert.equal(
    Object.hasOwn(stateAfterStrategic.resetTimestamps || {}, convoId),
    false,
    'Strategic Compact suggestion must NOT write resetTimestamps[convoId]'
  );
  assert.ok(
    Number(stateAfterStrategic.activityTimestamps?.[convoId] || 0) > 0,
    'Strategic Compact suggestion should record activityTimestamps[convoId] for LRU retention'
  );
  assert.equal(stateAfterStrategic.strategicNotifiedEpochs?.[convoId], 0);

  // Immediately re-reading the same file must STILL be deduplicated (not falsely invalidated!)
  const dupRead = checkAndRecordRead({
    conversationId: convoId,
    filePath: sampleFile,
    startLine: 1,
    endLine: 50,
    workspaceRoot: ws,
    stepIdx: 2,
  });
  assert.equal(dupRead.duplicate, true, 'Read-Once Guard must still suppress duplicate read after Strategic Compact suggestion');
  assert.equal(dupRead.allow, false);

  // Step 3 (AUD-209): User runs /compact in Epoch 0 -> IDE appends CHECKPOINT + low-token step
  const beforeCheckpointTs = Date.now();
  fs.appendFileSync(
    trPath,
    [
      JSON.stringify({ type: 'CHECKPOINT', created_at: '2026-12-02T19:00:00Z', content: '<CONTEXT_SUMMARY>Compacted epoch 0</CONTEXT_SUMMARY>' }),
      JSON.stringify({ type: 'USER_INPUT', content: 'Continue after compact', input_tokens: 12000, cache_read_tokens: 0 }),
    ].join('\n') + '\n',
    'utf8'
  );

  const afterCheckpoint = await checkHistoryCompaction({
    conversationId: convoId,
    transcriptPath: trPath,
    thresholdTokens: 100000,
    workspaceRoot: ws,
    lang: 'en',
  });
  assert.equal(afterCheckpoint.epoch, 0);

  const stateAfterCheckpoint = JSON.parse(fs.readFileSync(path.join(cacheDir, 'compaction-state.json'), 'utf8'));
  assert.ok(
    Number(stateAfterCheckpoint.resetTimestamps?.[convoId] || 0) >= beforeCheckpointTs,
    'Epoch-0 CHECKPOINT must refresh resetTimestamps[convoId]'
  );
  assert.equal(
    Object.hasOwn(stateAfterCheckpoint.strategicNotifiedEpochs || {}, convoId),
    false,
    'Epoch-0 CHECKPOINT must clear strategicNotifiedEpochs[convoId]'
  );

  // Re-reading module.mjs without transcriptPath must now be ALLOWED (read cache was invalidated)
  const postCompactRead = checkAndRecordRead({
    conversationId: convoId,
    filePath: sampleFile,
    startLine: 1,
    endLine: 50,
    workspaceRoot: ws,
    stepIdx: 3,
  });
  assert.equal(postCompactRead.allow, true, 'Read-Once Guard cache must be invalidated after Epoch-0 CHECKPOINT');
  assert.equal(postCompactRead.duplicate, false);

  // Strategic Compact must be able to trigger again later in post-compaction Epoch 0
  fs.appendFileSync(
    trPath,
    JSON.stringify({ type: 'PLANNER_RESPONSE', content: 'Post-compact milestone', input_tokens: 65000, cache_read_tokens: 0 }) + '\n',
    'utf8'
  );
  const strategicAgain = await checkHistoryCompaction({
    conversationId: convoId,
    transcriptPath: trPath,
    thresholdTokens: 100000,
    phaseTransition: 'verify_passed',
    workspaceRoot: ws,
    lang: 'en',
  });
  assert.equal(
    strategicAgain.strategicCompactionSuggested,
    true,
    'Strategic Compact must not remain permanently suppressed after Epoch-0 compaction'
  );
});
