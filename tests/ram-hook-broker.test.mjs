import { ROOT_DIR, registerSuiteLifecycle } from './helpers/router-test-env.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import net from 'node:net';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

registerSuiteLifecycle(test);

import { dispatchIpcRoute, handleIpcHttpRequest } from '../core/ram-memory-mcp.mjs';
import { postCompactionArchiveBestEffort } from '../core/history-compactor.mjs';
import { RamMemoryEngine } from '../core/ram-memory-engine.mjs';
import {
  ALLOWED_STATE_KEYS,
  DEFAULT_STATE,
  collectTelemetry,
  mergeRamSavingsIntoTelemetry,
  parseLoopbackHostPort,
  probeLoopbackTcpPort,
  sanitizeStatePatch,
  startSidecarHostWatchdog,
} from '../sidecars/panel/server.mjs';
import { postRamDaemonJson } from '../sidecars/panel/lib/panel-state-skills.mjs';

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function postJson(port, urlPath, body) {
  const payload = JSON.stringify(body || {});
  return new Promise((resolveReq, rejectReq) => {
    const req = http.request(
      {
        hostname: '127.0.0.1',
        port,
        path: urlPath,
        method: 'POST',
        headers: {
          'Content-Type': 'application/json',
          'Content-Length': Buffer.byteLength(payload),
        },
      },
      (res) => {
        let raw = '';
        res.setEncoding('utf8');
        res.on('data', (c) => { raw += c; });
        res.on('end', () => {
          try {
            resolveReq({ status: res.statusCode, body: JSON.parse(raw) });
          } catch (err) {
            rejectReq(err);
          }
        });
      }
    );
    req.on('error', rejectReq);
    req.end(payload);
  });
}

test('1. IPC /hook/memo-check + /hook/memo-record + retry-bypass + /hook/post-edit invalidation', async () => {
  const wsDir = makeTempDir('amr-broker-memo-');
  const targetFile = path.join(wsDir, 'sample.mjs');
  fs.writeFileSync(targetFile, 'export const alpha = 1;\nexport const beta = 2;\n', 'utf8');

  const testEngine = new RamMemoryEngine({ budgetMb: 512, startWatcher: false, sqliteKnowledgeEnabled: false });
  await testEngine.warmWorkspaceAsync(wsDir, { startWatcher: false });

  const server = http.createServer((req, res) =>
    handleIpcHttpRequest(req, res, {
      skipAuth: true,
      engine: testEngine,
      settings: { enabled: true, budgetMb: 512, autoWarm: false, ramSotaEngines: true, gpuWarmHostRamCache: true, lspBridgeEnabled: false, sqliteKnowledgeEnabled: false },
    })
  );

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const { port } = server.address();

  try {
    const baseReq = {
      convoId: 'convo-memo-1',
      epoch: 0,
      toolName: 'run_command',
      targetKey: 'node --test sample.mjs',
      stepIdx: 4,
    };

    // Initial check -> miss
    const check1 = await postJson(port, '/hook/memo-check', { ...baseReq, currentSha1: 'sha1abc123' });
    assert.equal(check1.status, 200);
    assert.equal(check1.body.ok, true);
    assert.equal(check1.body.hit, false);

    // Record observation
    const rec = await postJson(port, '/hook/memo-record', {
      ...baseReq,
      contentSha1: 'sha1abc123',
      charLen: 1400,
      fileDeps: ['sample.mjs'],
    });
    assert.equal(rec.status, 200);
    assert.equal(rec.body.ok, true);

    // Next check (different stepIdx) -> hit with memoNotice
    const check2 = await postJson(port, '/hook/memo-check', { ...baseReq, stepIdx: 5, currentSha1: 'sha1abc123' });
    assert.equal(check2.body.ok, true);
    assert.equal(check2.body.hit, true);
    assert.match(check2.body.memoNotice, /RAM Context Memo/);
    assert.match(check2.body.memoNotice, /sha1abc1/);

    // Immediate re-call in same stepIdx -> zero-deadlock retryBypass
    const check3 = await postJson(port, '/hook/memo-check', { ...baseReq, stepIdx: 5, currentSha1: 'sha1abc123' });
    assert.equal(check3.body.ok, true);
    assert.equal(check3.body.hit, false);
    assert.equal(check3.body.retryBypass, true);

    // Re-record and verify /hook/post-edit invalidates memoized observation touching sample.mjs
    await postJson(port, '/hook/memo-record', {
      ...baseReq,
      contentSha1: 'sha1abc123',
      charLen: 1400,
      fileDeps: ['sample.mjs'],
    });
    const postEdit = await postJson(port, '/hook/post-edit', {
      wsPath: wsDir,
      filePath: targetFile,
    });
    assert.equal(postEdit.body.ok, true);

    const checkAfterEdit = await postJson(port, '/hook/memo-check', { ...baseReq, stepIdx: 7, currentSha1: 'sha1abc123' });
    assert.equal(checkAfterEdit.body.hit, false);
    assert.equal(checkAfterEdit.body.retryBypass, false);
  } finally {
    try { testEngine.close(); } catch {}
    try { server.closeAllConnections?.(); } catch {}
    await new Promise((res) => server.close(() => res()));
    try { fs.rmSync(wsDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }); } catch {}
  }
});

test('2. IPC /hook/compaction-archive + /hook/pre-invocation RepairKV recall (fallback and engine hook)', async () => {
  const wsDir = makeTempDir('amr-broker-repair-');
  const codeFile = path.join(wsDir, 'auth-service.mjs');
  fs.writeFileSync(
    codeFile,
    'export function verifyJwtToken(token) {\n  if (!token) throw new Error("Missing token");\n  return token.split(".");\n}\n',
    'utf8'
  );

  const testEngine = new RamMemoryEngine({ budgetMb: 512, startWatcher: false, sqliteKnowledgeEnabled: false });
  await testEngine.warmWorkspaceAsync(wsDir, { startWatcher: false });
  const settings = { enabled: true, budgetMb: 512, autoWarm: false, ramSotaEngines: true, gpuWarmHostRamCache: true, lspBridgeEnabled: false, sqliteKnowledgeEnabled: false };

  try {
    // 2a) Archive & recall via fallback Map (stub engine without archiveCompactionFacts/recallCompactionFacts)
    const fallbackEngineStub = Object.assign(Object.create(Object.getPrototypeOf(testEngine)), testEngine, {
      archiveCompactionFacts: undefined,
      recallCompactionFacts: undefined,
    });
    const fbArchiveRes = await dispatchIpcRoute(
      'POST',
      '/hook/compaction-archive',
      {
        convoId: 'convo-repair-fallback',
        wsPath: wsDir,
        rawText: '- Fixed fallbackRepairMap missing bearer check in auth-service.mjs',
      },
      { engine: fallbackEngineStub, settings }
    );
    assert.equal(fbArchiveRes.status, 200);
    assert.equal(fbArchiveRes.body.archived, true);

    const fbPreRes = await dispatchIpcRoute(
      'POST',
      '/hook/pre-invocation',
      {
        convoId: 'convo-repair-fallback',
        epoch: 1,
        wsPath: wsDir,
        query: 'fallbackRepairMap bearer auth-service',
        includeSemantic: false,
      },
      { engine: fallbackEngineStub, settings }
    );
    assert.equal(fbPreRes.status, 200);
    assert.equal(fbPreRes.body.ok, true);
    assert.match(fbPreRes.body.repairKvHint, /RAM RepairKV Recall/);
    assert.match(fbPreRes.body.repairKvHint, /fallbackRepairMap/);

    // 2b) Archive & recall compaction facts via RamMemoryEngine
    const archiveRes = await dispatchIpcRoute(
      'POST',
      '/hook/compaction-archive',
      {
        convoId: 'convo-repair-1',
        wsPath: wsDir,
        rawText: '- Fixed verifyJwtToken crash when authorization header lacks Bearer prefix\n- Root cause: null token split in auth-service.mjs',
      },
      { engine: testEngine, settings }
    );
    assert.equal(archiveRes.status, 200);
    assert.equal(archiveRes.body.ok, true);
    assert.equal(archiveRes.body.archived, true);

    // Pre-invocation recalls RepairKV hint and appends to goldContextHint
    const preRes = await dispatchIpcRoute(
      'POST',
      '/hook/pre-invocation',
      {
        convoId: 'convo-repair-1',
        epoch: 1,
        wsPath: wsDir,
        query: 'verifyJwtToken authorization header error',
        includeSemantic: false,
      },
      { engine: testEngine, settings }
    );
    assert.equal(preRes.status, 200);
    assert.equal(preRes.body.ok, true);
    assert.match(preRes.body.repairKvHint, /RAM RepairKV Recall/);
    assert.match(preRes.body.repairKvHint, /verifyJwtToken/);
    assert.ok(preRes.body.goldContextHint.includes(preRes.body.repairKvHint));

    // Also verify loose-coupled engine method delegation when methods exist on engine
    let customPrefetchCalled = false;
    let customInvalidated = false;
    const mockSotaEngine = Object.assign(Object.create(Object.getPrototypeOf(testEngine)), testEngine, {
      recallCompactionFacts: async () => ({ recalled: ['custom'], formattedHint: '🔧 [RAM RepairKV Recall] Custom engine recall' }),
      invalidateObservationFile: () => { customInvalidated = true; },
      scheduleSpeculativePrefetch: () => { customPrefetchCalled = true; },
    });

    const preCustom = await dispatchIpcRoute(
      'POST',
      '/hook/pre-invocation',
      { convoId: 'c2', wsPath: wsDir, query: 'verifyJwtToken', includeSemantic: false },
      { engine: mockSotaEngine, settings }
    );
    assert.equal(preCustom.body.repairKvHint, '🔧 [RAM RepairKV Recall] Custom engine recall');

    await dispatchIpcRoute(
      'POST',
      '/hook/post-edit',
      { wsPath: wsDir, filePath: codeFile },
      { engine: mockSotaEngine, settings }
    );
    assert.equal(customInvalidated, true);
    assert.equal(customPrefetchCalled, true);

    // Best-effort compaction archive never throws when daemon offline or text empty
    const noOpArchive = await postCompactionArchiveBestEffort({ convoId: 'none', rawText: '' });
    assert.equal(noOpArchive, false);
  } finally {
    try { testEngine.close(); } catch {}
    try { fs.rmSync(wsDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }); } catch {}
  }
});

test('3. Server state sanitization, token savings aggregation, router-state.json & UI toggles', () => {
  assert.equal(DEFAULT_STATE.ramSotaEngines, true);
  assert.equal(DEFAULT_STATE.gpuWarmHostRamCache, true);
  assert.equal(ALLOWED_STATE_KEYS.has('ramSotaEngines'), true);
  assert.equal(ALLOWED_STATE_KEYS.has('gpuWarmHostRamCache'), true);

  const sanitized = sanitizeStatePatch({ ramSotaEngines: false, gpuWarmHostRamCache: true });
  assert.deepEqual(sanitized, { ramSotaEngines: false, gpuWarmHostRamCache: true });

  // Token-savings aggregation includes ramStats.savedTokensEstimate / ramStats.sota.savedTokensEstimate
  const tmpBrainDir = makeTempDir('amr-broker-brain-');
  try {
    const chatLog = path.join(tmpBrainDir, 'chat-broker-1', '.system_generated', 'logs', 'transcript.jsonl');
    fs.mkdirSync(path.dirname(chatLog), { recursive: true });
    fs.writeFileSync(
      chatLog,
      [
        JSON.stringify({ type: 'USER_INPUT', source: 'USER_EXPLICIT', content: 'Test telemetry' }),
        JSON.stringify({ type: 'PLANNER_RESPONSE', input_tokens: 1000, cache_read_tokens: 2000, output_tokens: 150 }),
      ].join('\n') + '\n',
      'utf8'
    );
    const baseTel = collectTelemetry(120000, { skipGlobalGpuTelemetry: true, brainDirs: [tmpBrainDir] });
    const withSotaTel = collectTelemetry(120000, {
      skipGlobalGpuTelemetry: true,
      brainDirs: [tmpBrainDir],
      ramStats: { savedTokensEstimate: 4200, sota: { savedTokensEstimate: 4200 } },
    });
    assert.equal(withSotaTel.ramSavedTokens, baseTel.ramSavedTokens + 4200);
    assert.equal(withSotaTel.totalSavedTokens, baseTel.totalSavedTokens + 4200);
    assert.equal(withSotaTel.savingsBreakdown.ram, withSotaTel.ramSavedTokens);
  } finally {
    try { fs.rmSync(tmpBrainDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }); } catch {}
  }

  const merged = mergeRamSavingsIntoTelemetry(
    {
      cacheSavedTokens: 100,
      ramSavedTokens: 500,
      cpuSavedTokens: 50,
      gpuSavedTokens: 25,
      totalSavedTokens: 575,
      savingsBreakdown: { ram: 500, cpu: 50, gpu: 25 },
    },
    { sota: { savedTokensEstimate: 300 } }
  );
  assert.equal(merged.ramSavedTokens, 800);
  assert.equal(merged.totalSavedTokens, 875);
  assert.equal(merged.savingsBreakdown.ram, 800);

  // router-state.json defaults
  const routerState = JSON.parse(fs.readFileSync(path.join(ROOT_DIR, 'router-state.json'), 'utf8'));
  assert.equal(routerState.ramMaxBudgetMb, DEFAULT_STATE.ramMaxBudgetMb);
  assert.equal(routerState.ramSotaEngines, true);
  assert.equal(routerState.gpuWarmHostRamCache, true);

  // UI HTML preserves CPU SOTA toggle and adds both RAM/GPU toggles & live op labels
  const uiHtml = fs.readFileSync(path.join(ROOT_DIR, 'sidecars', 'panel', 'ui.html'), 'utf8');
  assert.match(uiHtml, /id="chk-cpuSotaEngines"[^>]*data-key="cpuSotaEngines"/);
  assert.match(uiHtml, /id="chk-ramSotaEngines"[^>]*data-key="ramSotaEngines"/);
  assert.match(uiHtml, /id="chk-gpuWarmHostRamCache"[^>]*data-key="gpuWarmHostRamCache"/);
  assert.match(uiHtml, /speculative_prefetch:\s*'Спекулятивный префетч'/);
  assert.match(uiHtml, /repair_kv:\s*'Память RepairKV'/);
  assert.match(uiHtml, /memo_hit:\s*'Мемоизация ACON'/);
  assert.match(uiHtml, /Мемо\/RepairKV: \+/);
});

test('4. Sidecar host watchdog: parses loopback LS endpoints, probes TCP, and exits cleanly when host or parent dies', async () => {
  // 1) Endpoint parsing & loopback SSRF guard
  assert.deepEqual(parseLoopbackHostPort('127.0.0.1:49394'), { host: '127.0.0.1', port: 49394 });
  assert.deepEqual(parseLoopbackHostPort('http://localhost:54756/'), { host: 'localhost', port: 54756 });
  assert.deepEqual(parseLoopbackHostPort('https://[::1]:8443'), { host: '::1', port: 8443 });
  assert.equal(parseLoopbackHostPort('0.0.0.0:8080'), null);
  assert.equal(parseLoopbackHostPort('example.com:443'), null);
  assert.equal(parseLoopbackHostPort('/var/run/ls.sock'), null);
  assert.equal(parseLoopbackHostPort(''), null);

  // 2) Real ephemeral loopback TCP probe (open -> true, closed -> false)
  const srv = net.createServer();
  await new Promise((res) => srv.listen(0, '127.0.0.1', res));
  const { port } = srv.address();
  try {
    assert.equal(await probeLoopbackTcpPort('127.0.0.1', port, 800), true);
  } finally {
    await new Promise((res) => srv.close(res));
  }
  assert.equal(await probeLoopbackTcpPort('127.0.0.1', port, 800), false);

  // 3) Parent PID death triggers immediate host-lost callback
  let parentLostReason = '';
  let parentAlive = true;
  const parentWatchdog = startSidecarHostWatchdog({
    lsAddress: '',
    initialPpid: 4242,
    getCurrentPpidFn: () => 4242,
    isPidAliveFn: () => parentAlive,
    intervalMs: 60000,
    warmupDelayMs: -1,
    onHostLost: (reason) => { parentLostReason = reason; },
  });
  try {
    assert.equal((await parentWatchdog.checkOnce()).alive, true);
    parentAlive = false;
    const deadParentRes = await parentWatchdog.checkOnce();
    assert.equal(deadParentRes.alive, false);
    assert.equal(deadParentRes.reason, 'parent_dead');
    assert.equal(parentLostReason, 'parent_dead');
    assert.equal(parentWatchdog.getState().stopped, true);
  } finally {
    parentWatchdog.stop();
  }

  // 4) Windows cmd.exe wrapper stays alive, but LS TCP dies -> triggers after maxConsecutiveFailures
  let lsUp = true;
  let lsLostReason = '';
  const lsWatchdog = startSidecarHostWatchdog({
    lsAddress: '127.0.0.1:49394',
    initialPpid: 9999,
    getCurrentPpidFn: () => 9999,
    isPidAliveFn: () => true,
    probeTcpFn: async () => lsUp,
    intervalMs: 60000,
    warmupDelayMs: -1,
    maxConsecutiveFailures: 2,
    onHostLost: (reason) => { lsLostReason = reason; },
  });
  try {
    assert.equal((await lsWatchdog.checkOnce()).reason, 'ls_tcp_ok');
    assert.equal(lsWatchdog.getState().lsEverReachable, true);
    lsUp = false;
    const retry1 = await lsWatchdog.checkOnce();
    assert.equal(retry1.alive, true);
    assert.equal(retry1.reason, 'ls_probe_retry');
    assert.equal(lsLostReason, '');
    const retry2 = await lsWatchdog.checkOnce();
    assert.equal(retry2.alive, false);
    assert.equal(retry2.reason, 'ls_unreachable');
    assert.equal(lsLostReason, 'ls_unreachable');
  } finally {
    lsWatchdog.stop();
  }

  // 5) Never-seen-reachable LS tolerates 2 misses and triggers on 3rd
  let neverLostReason = '';
  const neverWatchdog = startSidecarHostWatchdog({
    lsAddress: '127.0.0.1:49395',
    initialPpid: 9998,
    getCurrentPpidFn: () => 9998,
    isPidAliveFn: () => true,
    probeTcpFn: async () => false,
    intervalMs: 60000,
    warmupDelayMs: -1,
    maxConsecutiveFailures: 2,
    onHostLost: (reason) => { neverLostReason = reason; },
  });
  try {
    assert.equal((await neverWatchdog.checkOnce()).alive, true);
    assert.equal((await neverWatchdog.checkOnce()).alive, true);
    assert.equal(neverLostReason, '');
    const fail3 = await neverWatchdog.checkOnce();
    assert.equal(fail3.alive, false);
    assert.equal(neverLostReason, 'ls_unreachable');
  } finally {
    neverWatchdog.stop();
  }
});

test('6. IPC /gpu/chat client disconnect abort & postRamDaemonJson signal/stopOnResponse', async () => {
  const tmpWs = makeTempDir('tunnel-gpu-abort-');
  fs.writeFileSync(path.join(tmpWs, 'index.mjs'), 'export const ping = () => 1;\n', 'utf8');

  let observedSignal = null;
  let chatFinished = false;
  let resolveChatStarted;
  const chatStarted = new Promise((r) => { resolveChatStarted = r; });
  let resolveChatDone;
  const chatDone = new Promise((r) => { resolveChatDone = r; });
  const engine = new RamMemoryEngine({ budgetMb: 64 });
  await engine.warmWorkspaceAsync(tmpWs, { startWatcher: false });

  const server = http.createServer((req, res) =>
    handleIpcHttpRequest(req, res, {
      skipAuth: true,
      engine,
      runLocalProjectChatFn: ({ signal }) =>
        new Promise((resolve) => {
          observedSignal = signal;
          resolveChatStarted();
          const finish = (val) => {
            chatFinished = true;
            resolveChatDone();
            resolve(val);
          };
          if (signal?.aborted) return finish({ ok: false, aborted: true, answer: '' });
          signal?.addEventListener('abort', () => finish({ ok: false, aborted: true, answer: '' }), { once: true });
          const t = setTimeout(() => finish({ ok: true, answer: 'too-late' }), 2000);
          if (typeof t.unref === 'function') t.unref();
        }),
    })
  );

  let d1Hits = 0;
  let d2Hits = 0;
  let d1ClosedEarly = false;
  let resolveD1Ready;
  const d1Ready = new Promise((r) => { resolveD1Ready = r; });
  let resolveD1Closed;
  const d1Closed = new Promise((r) => { resolveD1Closed = r; });
  const daemon1 = http.createServer((req, res) => {
    d1Hits += 1;
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      if (d1Hits === 1) {
        res.on('close', () => {
          if (!res.writableEnded) {
            d1ClosedEarly = true;
            resolveD1Closed();
          }
        });
        resolveD1Ready();
        const t = setTimeout(() => {
          if (!res.destroyed && !res.writableEnded) {
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: true, answer: 'late' }));
          }
        }, 1500);
        if (typeof t.unref === 'function') t.unref();
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ ok: false, answer: '', error: 'Ollama down' }));
    });
  });
  const daemon2 = http.createServer((req, res) => {
    d2Hits += 1;
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.end(JSON.stringify({ ok: true, answer: 'should-not-run' }));
  });

  try {
    await new Promise((r) => server.listen(0, '127.0.0.1', r));
    await new Promise((r) => daemon1.listen(0, '127.0.0.1', r));
    await new Promise((r) => daemon2.listen(0, '127.0.0.1', r));

    // 6a) Disconnecting HTTP client on /gpu/chat must abort signal inside runLocalProjectChatFn
    const payload = JSON.stringify({ wsPath: tmpWs, query: 'ping' });
    const req = http.request({
      hostname: '127.0.0.1',
      port: server.address().port,
      path: '/gpu/chat',
      method: 'POST',
      headers: {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(payload),
      },
    });
    req.on('error', () => {});
    req.write(payload);
    req.end();

    await Promise.race([chatStarted, new Promise((r) => setTimeout(r, 2000))]);
    try { req.destroy(); } catch {}
    await Promise.race([chatDone, new Promise((r) => setTimeout(r, 1500))]);
    assert.ok(observedSignal, 'runLocalProjectChatFn must receive AbortSignal');
    assert.equal(chatFinished, true, 'runLocalProjectChatFn must finish on client disconnect');
    assert.equal(observedSignal.aborted, true, 'Disconnecting client must abort /gpu/chat signal');

    // 6b) postRamDaemonJson with AbortSignal stops immediately and never falls through to daemon2
    const candidates = [
      { pid: process.pid, port: daemon1.address().port, token: 't1' },
      { pid: process.pid, port: daemon2.address().port, token: 't2' },
    ];
    const ac = new AbortController();
    const abortPromise = postRamDaemonJson('/gpu/chat', { query: 'test' }, 5000, {
      signal: ac.signal,
      stopOnResponse: true,
      candidates,
    });
    await Promise.race([d1Ready, new Promise((r) => setTimeout(r, 2000))]);
    ac.abort();
    const abortRes = await abortPromise;
    await Promise.race([d1Closed, new Promise((r) => setTimeout(r, 1500))]);
    assert.equal(abortRes?.aborted, true);
    assert.equal(d1Hits, 1);
    assert.equal(d2Hits, 0, 'Aborted postRamDaemonJson must not query second daemon');
    assert.equal(d1ClosedEarly, true, 'Aborted postRamDaemonJson must destroy daemon socket');

    // 6c) stopOnResponse:true prevents retrying second daemon when first daemon returns structured error
    const errRes = await postRamDaemonJson('/gpu/chat', { query: 'test' }, 5000, {
      stopOnResponse: true,
      candidates,
    });
    assert.equal(errRes?.ok, false);
    assert.equal(errRes?.error, 'Ollama down');
    assert.equal(d2Hits, 0, 'stopOnResponse must not retry second daemon on structured ok:false');
  } finally {
    try { engine.close(); } catch {}
    try { server.closeAllConnections?.(); } catch {}
    try { daemon1.closeAllConnections?.(); } catch {}
    try { daemon2.closeAllConnections?.(); } catch {}
    await Promise.all([
      new Promise((r) => { try { server.close(() => r()); } catch { r(); } }),
      new Promise((r) => { try { daemon1.close(() => r()); } catch { r(); } }),
      new Promise((r) => { try { daemon2.close(() => r()); } catch { r(); } }),
    ]);
    try { fs.rmSync(tmpWs, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }); } catch {}
  }
});

test('7. Wave A (#2): /hook/pre-invocation acquires P0 lease and coalesces warm semanticTriage in 1 /api/embed round-trip', async () => {
  const {
    clearEmbedQueryVectorCache,
    isForegroundGpuLeaseActive,
    releaseForegroundGpuLease,
  } = await import('../core/local-gpu-engine.mjs');
  const {
    SEMANTIC_TRIAGE_CLASSES,
    SEMANTIC_TRIAGE_PROTOTYPES,
    resetSemanticTriageCache,
    warmSemanticTriagePrototypes,
  } = await import('../core/semantic-triage.mjs');
  const { handlePreInvocation } = await import('../core/hook-runner.mjs');

  const tmpDir = makeTempDir('tunnel-wavea-coalesce-');
  const wsDir = path.join(tmpDir, 'ws');
  const cacheDir = path.join(tmpDir, 'cache');
  fs.mkdirSync(wsDir, { recursive: true });
  fs.mkdirSync(cacheDir, { recursive: true });
  fs.writeFileSync(path.join(wsDir, 'lock.mjs'), 'export function acquireCacheLock(k) { return k; }\n', 'utf8');

  const prevCacheEnv = process.env.TUNNEL_CACHE_DIR;
  const prevStateEnv = process.env.TUNNEL_TEST_STATE_PATH;
  const statePath = path.join(tmpDir, 'router-state.json');

  let queryEmbedCallCount = 0;
  const classIdx = Object.fromEntries(SEMANTIC_TRIAGE_CLASSES.map((c, i) => [c, i]));
  const makeVec = (hotIdx) => {
    const v = new Array(12).fill(0);
    v[hotIdx % 12] = 1;
    return v;
  };
  const mockOllama = http.createServer((req, res) => {
    let raw = '';
    req.on('data', (c) => { raw += c; });
    req.on('end', () => {
      const body = raw ? JSON.parse(raw) : {};
      if (req.url === '/api/embed') {
        const inputs = Array.isArray(body.input) ? body.input : [body.input];
        if (inputs.some((s) => typeof s === 'string' && s.includes('acquireCacheLock'))) {
          queryEmbedCallCount += 1;
        }
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(JSON.stringify({
          embeddings: inputs.map(() => makeVec(classIdx.narrow_deep * 2)),
        }));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json' });
      res.end(JSON.stringify({ models: [] }));
    });
  });

  const engine = new RamMemoryEngine({ budgetMb: 64 });
  let daemonSrv = null;
  try {
    await new Promise((r) => mockOllama.listen(0, '127.0.0.1', r));
    const ollamaEndpoint = `http://127.0.0.1:${mockOllama.address().port}`;
    process.env.TUNNEL_CACHE_DIR = cacheDir;
    process.env.TUNNEL_TEST_STATE_PATH = statePath;
    fs.writeFileSync(
      statePath,
      JSON.stringify({
        ramCacheEnabled: true,
        gpuEnabled: true,
        gpuSemanticSearch: true,
        gpuEndpoint: ollamaEndpoint,
        gpuEmbedModel: 'qwen3-embedding:4b',
        gpuEmbedDim: 512,
        gpuChatModel: 'qwen3.5:9b',
      }),
      'utf8'
    );

    clearEmbedQueryVectorCache();
    resetSemanticTriageCache();
    releaseForegroundGpuLease();

    // Pre-warm triage store in cacheDir using mock prototypes
    const warmRes = await warmSemanticTriagePrototypes({
      cfgOverride: {
        gpuEnabled: true,
        gpuSemanticSearch: true,
        gpuEndpoint: ollamaEndpoint,
        gpuEmbedModel: 'qwen3-embedding:4b',
        gpuEmbedDim: 512,
      },
      cacheDir,
      httpFn: async () => ({
        ok: true,
        data: {
          embeddings: SEMANTIC_TRIAGE_PROTOTYPES.map((p) => makeVec(classIdx[p.cls] * 2)),
        },
      }),
    });
    assert.equal(warmRes.ok, true);
    await engine.warmWorkspaceAsync(wsDir, { startWatcher: false });

    // 7a) Direct dispatchIpcRoute('/hook/pre-invocation') acquires P0 lease and returns coalesced semanticTriage
    queryEmbedCallCount = 0;
    const ipcRes = await dispatchIpcRoute(
      'POST',
      '/hook/pre-invocation',
      { wsPath: wsDir, query: 'Debug race condition in acquireCacheLock across concurrent hooks' },
      { engine }
    );
    assert.equal(ipcRes.status, 200);
    assert.equal(ipcRes.body?.ok, true);
    assert.equal(isForegroundGpuLeaseActive(), true, '/hook/pre-invocation must acquire P0 foreground lease');
    assert.equal(ipcRes.body?.semanticTriage?.ok, true, '/hook/pre-invocation must return coalesced semanticTriage');
    assert.equal(ipcRes.body?.semanticTriage?.predictedClass, 'narrow_deep');
    assert.equal(queryEmbedCallCount, 1, 'Expected exactly 1 query /api/embed round-trip for warm pre-invocation');

    // 7b) End-to-end hook-runner handlePreInvocation reuses daemon semanticTriage without a duplicate /api/embed
    clearEmbedQueryVectorCache();
    daemonSrv = http.createServer((req, res) => handleIpcHttpRequest(req, res, { skipAuth: true, engine }));
    await new Promise((r) => daemonSrv.listen(0, '127.0.0.1', r));
    fs.writeFileSync(
      path.join(cacheDir, 'ram-daemon.json'),
      JSON.stringify({ pid: process.pid, port: daemonSrv.address().port, token: 'wavea-test-token', workspaces: [wsDir] }),
      'utf8'
    );

    queryEmbedCallCount = 0;
    const hookOut = await handlePreInvocation(
      {
        workspacePath: wsDir,
        conversationId: 'wavea-coalesce-test',
        userInput: 'Investigate concurrent race condition inside acquireCacheLock in lock.mjs',
      },
      {
        ramCacheEnabled: true,
        gpuEnabled: true,
        gpuSemanticSearch: true,
        gpuEndpoint: ollamaEndpoint,
        gpuEmbedModel: 'qwen3-embedding:4b',
        gpuEmbedDim: 512,
        gpuChatModel: 'qwen3.5:9b',
      }
    );
    assert.ok(hookOut && typeof hookOut === 'object');
    assert.equal(queryEmbedCallCount, 1, 'hook-runner must reuse daemon semanticTriage with 0 duplicate query /api/embed calls');
  } finally {
    releaseForegroundGpuLease();
    clearEmbedQueryVectorCache();
    resetSemanticTriageCache();
    try { engine.close(); } catch {}
    if (prevCacheEnv === undefined) delete process.env.TUNNEL_CACHE_DIR;
    else process.env.TUNNEL_CACHE_DIR = prevCacheEnv;
    if (prevStateEnv === undefined) delete process.env.TUNNEL_TEST_STATE_PATH;
    else process.env.TUNNEL_TEST_STATE_PATH = prevStateEnv;
    try { daemonSrv?.closeAllConnections?.(); } catch {}
    try { mockOllama.closeAllConnections?.(); } catch {}
    await Promise.all([
      daemonSrv ? new Promise((r) => { try { daemonSrv.close(() => r()); } catch { r(); } }) : Promise.resolve(),
      new Promise((r) => { try { mockOllama.close(() => r()); } catch { r(); } }),
    ]);
    try { fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }); } catch {}
  }
});

test('8. Resilient sidecar host watchdog: probeTimeoutMs, parentFailThreshold, lag guard, neverReachableFailures, and diagnostic meta', async () => {
  // 8a) probeTimeoutMs passed to probeTcpFn (custom value & clamped min 200)
  const observedTimeouts = [];
  const timeoutWd = startSidecarHostWatchdog({
    lsAddress: '127.0.0.1:49401',
    initialPpid: 7001,
    getCurrentPpidFn: () => 7001,
    isPidAliveFn: () => true,
    probeTimeoutMs: 4500,
    probeTcpFn: async (_host, _port, timeoutMs) => {
      observedTimeouts.push(timeoutMs);
      return true;
    },
    intervalMs: 60000,
    warmupDelayMs: -1,
  });
  const clampedWd = startSidecarHostWatchdog({
    lsAddress: '127.0.0.1:49402',
    initialPpid: 7002,
    getCurrentPpidFn: () => 7002,
    isPidAliveFn: () => true,
    probeTimeoutMs: 50,
    probeTcpFn: async (_host, _port, timeoutMs) => {
      observedTimeouts.push(timeoutMs);
      return true;
    },
    intervalMs: 60000,
    warmupDelayMs: -1,
  });
  try {
    assert.equal((await timeoutWd.checkOnce()).reason, 'ls_tcp_ok');
    assert.equal((await clampedWd.checkOnce()).reason, 'ls_tcp_ok');
    assert.deepEqual(observedTimeouts, [4500, 200]);
  } finally {
    timeoutWd.stop();
    clampedWd.stop();
  }

  // 8b) parentFailThreshold: 2 -> 1st fail retries, alive tick resets counter, 2 consecutive fails stop & report meta
  let parentAlive = true;
  let curPpidVal = 7100;
  let parentLostCall = null;
  const parentResilientWd = startSidecarHostWatchdog({
    lsAddress: '127.0.0.1:49403',
    initialPpid: 7100,
    getCurrentPpidFn: () => curPpidVal,
    isPidAliveFn: () => parentAlive,
    probeTcpFn: async () => true,
    parentFailThreshold: 2,
    intervalMs: 60000,
    warmupDelayMs: -1,
    onHostLost: (reason, meta) => { parentLostCall = { reason, meta }; },
  });
  try {
    // 1st transient failure -> parent_probe_retry
    parentAlive = false;
    const pRetry1 = await parentResilientWd.checkOnce();
    assert.equal(pRetry1.alive, true);
    assert.equal(pRetry1.reason, 'parent_probe_retry');
    assert.equal(pRetry1.failures, 1);
    assert.equal(parentResilientWd.getState().parentFailures, 1);
    assert.equal(parentResilientWd.getState().stopped, false);
    assert.equal(parentLostCall, null);

    // Alive tick resets parentFailures back to 0
    parentAlive = true;
    const pRecovered = await parentResilientWd.checkOnce();
    assert.equal(pRecovered.alive, true);
    assert.equal(pRecovered.reason, 'ls_tcp_ok');
    assert.equal(parentResilientWd.getState().parentFailures, 0);

    // 2 consecutive failures -> parent_dead with full meta
    curPpidVal = 1;
    const pRetry2 = await parentResilientWd.checkOnce();
    assert.equal(pRetry2.alive, true);
    assert.equal(pRetry2.reason, 'parent_probe_retry');
    assert.equal(pRetry2.failures, 1);
    assert.equal(parentLostCall, null);

    const pDead = await parentResilientWd.checkOnce();
    assert.equal(pDead.alive, false);
    assert.equal(pDead.reason, 'parent_dead');
    assert.equal(pDead.failures, 2);
    assert.equal(parentResilientWd.getState().stopped, true);
    assert.equal(parentResilientWd.getState().parentFailures, 2);
    assert.equal(parentLostCall?.reason, 'parent_dead');
    assert.deepEqual(parentLostCall?.meta, pDead.meta);
    assert.equal(parentLostCall?.meta?.reason, 'parent_dead');
    assert.equal(parentLostCall?.meta?.failures, 2);
    assert.equal(parentLostCall?.meta?.parentFailures, 2);
    assert.equal(parentLostCall?.meta?.initialPpid, 7100);
    assert.equal(parentLostCall?.meta?.curPpid, 1);
    assert.equal(parentLostCall?.meta?.lsEverReachable, true);
    assert.deepEqual(parentLostCall?.meta?.endpoint, { host: '127.0.0.1', port: 49403 });
    assert.equal(parentLostCall?.meta?.lsAddress, '127.0.0.1:49403');
  } finally {
    parentResilientWd.stop();
  }

  // 8c) Event-loop lag guard (ls_probe_lag_skip) via injected lag & probe overshoot, bounded by maxConsecutiveLagSkips
  let fakeNow = 10000;
  let injectedLag = 0;
  let lsReachable = true;
  let simulateOvershootMs = 0;
  let lagLostCall = null;
  const lagWd = startSidecarHostWatchdog({
    lsAddress: '127.0.0.1:49404',
    initialPpid: 7200,
    getCurrentPpidFn: () => 7200,
    isPidAliveFn: () => true,
    probeTimeoutMs: 1000,
    maxConsecutiveFailures: 2,
    eventLoopLagGraceMs: 1500,
    maxConsecutiveLagSkips: 2,
    nowFn: () => fakeNow,
    getEventLoopLagMsFn: () => injectedLag,
    probeTcpFn: async () => {
      if (simulateOvershootMs > 0) fakeNow += 1000 + simulateOvershootMs;
      return lsReachable;
    },
    intervalMs: 60000,
    warmupDelayMs: -1,
    onHostLost: (reason, meta) => { lagLostCall = { reason, meta }; },
  });
  try {
    // Establish lsEverReachable = true
    assert.equal((await lagWd.checkOnce()).reason, 'ls_tcp_ok');
    assert.equal(lagWd.getState().lsEverReachable, true);

    // Probe fails due to event-loop lag (overshoot >= 1500ms) -> skipped, lsFailures stays 0
    lsReachable = false;
    simulateOvershootMs = 1800;
    const skip1 = await lagWd.checkOnce();
    assert.equal(skip1.alive, true);
    assert.equal(skip1.reason, 'ls_probe_lag_skip');
    assert.equal(skip1.failures, 0);
    assert.equal(skip1.lagSkips, 1);
    assert.equal(skip1.lagMs, 1800);
    assert.equal(lagWd.getState().lsLagSkips, 1);
    assert.equal(lagWd.getState().lsFailures, 0);

    // Recovery resets lsLagSkips back to 0
    lsReachable = true;
    simulateOvershootMs = 0;
    assert.equal((await lagWd.checkOnce()).reason, 'ls_tcp_ok');
    assert.equal(lagWd.getState().lsLagSkips, 0);

    // Permanent dead host under sustained high lag still exits because lag skips are bounded (maxConsecutiveLagSkips = 2)
    lsReachable = false;
    injectedLag = 2200;
    // Skip 1 & 2 before 1st counted failure
    assert.equal((await lagWd.checkOnce()).reason, 'ls_probe_lag_skip');
    assert.equal((await lagWd.checkOnce()).reason, 'ls_probe_lag_skip');
    const fail1 = await lagWd.checkOnce();
    assert.equal(fail1.alive, true);
    assert.equal(fail1.reason, 'ls_probe_retry');
    assert.equal(fail1.failures, 1);
    assert.equal(lagWd.getState().lsLagSkips, 0);
    assert.equal(lagLostCall, null);

    // Next 2 lag skips, then 2nd counted failure -> ls_unreachable with diagnostic meta
    assert.equal((await lagWd.checkOnce({ lagMs: 2500 })).reason, 'ls_probe_lag_skip');
    assert.equal((await lagWd.checkOnce({ lagMs: 2500 })).reason, 'ls_probe_lag_skip');
    const fail2 = await lagWd.checkOnce({ lagMs: 2500 });
    assert.equal(fail2.alive, false);
    assert.equal(fail2.reason, 'ls_unreachable');
    assert.equal(fail2.failures, 2);
    assert.equal(lagWd.getState().stopped, true);
    assert.equal(lagLostCall?.reason, 'ls_unreachable');
    assert.deepEqual(lagLostCall?.meta, fail2.meta);
    assert.equal(lagLostCall?.meta?.lsFailures, 2);
    assert.equal(lagLostCall?.meta?.lsLagSkips, 0);
    assert.equal(lagLostCall?.meta?.lsEverReachable, true);
    assert.equal(lagLostCall?.meta?.lagMs, 2500);
    assert.deepEqual(lagLostCall?.meta?.endpoint, { host: '127.0.0.1', port: 49404 });
    assert.equal(lagLostCall?.meta?.lsAddress, '127.0.0.1:49404');
  } finally {
    lagWd.stop();
  }

  // 8d) Custom neverReachableFailures threshold & meta reporting
  let neverLostCall = null;
  const customNeverWd = startSidecarHostWatchdog({
    lsAddress: '127.0.0.1:49405',
    initialPpid: 7300,
    getCurrentPpidFn: () => 7300,
    isPidAliveFn: () => true,
    probeTcpFn: async () => false,
    maxConsecutiveFailures: 2,
    neverReachableFailures: 5,
    intervalMs: 60000,
    warmupDelayMs: -1,
    onHostLost: (reason, meta) => { neverLostCall = { reason, meta }; },
  });
  try {
    for (let i = 1; i <= 4; i++) {
      const r = await customNeverWd.checkOnce();
      assert.equal(r.alive, true);
      assert.equal(r.reason, 'ls_probe_retry');
      assert.equal(r.failures, i);
      assert.equal(neverLostCall, null);
    }
    const r5 = await customNeverWd.checkOnce();
    assert.equal(r5.alive, false);
    assert.equal(r5.reason, 'ls_unreachable');
    assert.equal(r5.failures, 5);
    assert.equal(neverLostCall?.reason, 'ls_unreachable');
    assert.equal(neverLostCall?.meta?.lsEverReachable, false);
    assert.equal(neverLostCall?.meta?.failures, 5);
    assert.equal(neverLostCall?.meta?.lsFailures, 5);
    assert.equal(neverLostCall?.meta?.initialPpid, 7300);
    assert.equal(neverLostCall?.meta?.curPpid, 7300);
  } finally {
    customNeverWd.stop();
  }
});
