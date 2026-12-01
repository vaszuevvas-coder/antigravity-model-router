import { makeTempDir, registerSuiteLifecycle } from './helpers/router-test-env.mjs';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

registerSuiteLifecycle(test);

import {
  dispatchIpcRoute,
  executeMcpTool,
  flushAsyncJobResult,
  runMcpAsyncJobSubprocess,
} from '../core/ram-memory-mcp.mjs';
import { LspBridgeManager, encodeLspMessage } from '../core/lsp-bridge.mjs';

function withTempStateFile(stateObj, fn) {
  const dir = makeTempDir('amr-w3-state-');
  const statePath = path.join(dir, 'router-state.json');
  fs.writeFileSync(statePath, JSON.stringify(stateObj, null, 2), 'utf8');
  const prevStatePath = process.env.TUNNEL_TEST_STATE_PATH;
  const prevProfile = process.env.TUNNEL_HOOK_PROFILE;
  process.env.TUNNEL_TEST_STATE_PATH = statePath;
  delete process.env.TUNNEL_HOOK_PROFILE;
  return Promise.resolve()
    .then(() => fn(statePath))
    .finally(() => {
      if (prevStatePath === undefined) delete process.env.TUNNEL_TEST_STATE_PATH;
      else process.env.TUNNEL_TEST_STATE_PATH = prevStatePath;
      if (prevProfile === undefined) delete process.env.TUNNEL_HOOK_PROFILE;
      else process.env.TUNNEL_HOOK_PROFILE = prevProfile;
      fs.rmSync(dir, { recursive: true, force: true });
    });
}

function makeSpyEngine(calls) {
  return {
    workspaces: new Map(),
    getOrCreateWorkspace: () => { calls.push('getOrCreateWorkspace'); return null; },
    ensureWarm: () => { calls.push('ensureWarm'); return null; },
    warmWorkspaceAsync: async () => { calls.push('warmWorkspaceAsync'); return { ok: true, files: new Map() }; },
    search: () => { calls.push('search'); return { ok: true, formatted: '' }; },
    slice: () => { calls.push('slice'); return { ok: true, formatted: '' }; },
    getContextPack: () => { calls.push('getContextPack'); return { ok: true, formatted: '' }; },
    searchSemantic: async () => { calls.push('searchSemantic'); return { ok: true, results: [], formatted: '' }; },
    buildHybridGoldContext: () => { calls.push('buildHybridGoldContext'); return { ok: true, results: [], formatted: '' }; },
    queryKnowledgeGraph: () => { calls.push('queryKnowledgeGraph'); return { ok: true, formatted: '' }; },
    getStats: () => ({ workspacesCount: 0, workspaces: [] }),
    evict: () => { calls.push('evict'); return { ok: true }; },
  };
}

test('HIGH-22a: IPC routes respect ramCacheEnabled:false without warming or evict-loop', async () => {
  const wsDir = makeTempDir('amr-w3-h22-ipc-');
  fs.writeFileSync(path.join(wsDir, 'index.mjs'), 'export const hello = 42;\n', 'utf8');
  try {
    await withTempStateFile({ ramCacheEnabled: false, lspBridgeEnabled: true }, async () => {
      const spyCalls = [];
      const spyEngine = makeSpyEngine(spyCalls);

      const ragRes = await dispatchIpcRoute('POST', '/ram/composer-rag', { wsPath: wsDir, query: 'hello world' }, { engine: spyEngine, sentinel: null });
      assert.equal(ragRes.status, 200);
      assert.equal(ragRes.body.ok, true);
      assert.equal(ragRes.body.disabled, true);
      assert.equal(ragRes.body.mode, 'disabled');
      assert.deepEqual(ragRes.body.matchedFiles, []);
      assert.deepEqual(ragRes.body.ragSnippets, []);

      const gpuWarmRes = await dispatchIpcRoute('POST', '/gpu/warm', { wsPath: wsDir }, { engine: spyEngine, sentinel: null });
      assert.equal(gpuWarmRes.status, 200);
      assert.equal(gpuWarmRes.body.ok, false);
      assert.equal(gpuWarmRes.body.disabled, true);
      assert.match(gpuWarmRes.body.error, /RAM cache disabled/i);

      const semRes = await dispatchIpcRoute('POST', '/gpu/semantic-search', { wsPath: wsDir, query: 'hello' }, { engine: spyEngine, sentinel: null });
      assert.equal(semRes.status, 200);
      assert.equal(semRes.body.ok, false);
      assert.equal(semRes.body.disabled, true);
      assert.deepEqual(semRes.body.results, []);

      const chatRes = await dispatchIpcRoute('POST', '/gpu/chat', { wsPath: wsDir, query: 'explain index' }, { engine: spyEngine, sentinel: null });
      assert.equal(chatRes.status, 200);
      assert.equal(chatRes.body.ok, false);
      assert.equal(chatRes.body.disabled, true);
      assert.equal(chatRes.body.answer, '');

      assert.deepEqual(spyCalls, [], `Expected zero warming calls on disabled RAM cache, got: ${spyCalls.join(', ')}`);

      // Also verify persistent engine does not accumulate workspaces across repeated IPC calls
      await dispatchIpcRoute('POST', '/ram/composer-rag', { wsPath: wsDir, query: 'hello' }, { sentinel: null });
      await dispatchIpcRoute('POST', '/gpu/warm', { wsPath: wsDir }, { sentinel: null });
      await dispatchIpcRoute('POST', '/gpu/semantic-search', { wsPath: wsDir, query: 'hello' }, { sentinel: null });
      await dispatchIpcRoute('POST', '/gpu/chat', { wsPath: wsDir, query: 'hello' }, { sentinel: null });
      const statsRes = await executeMcpTool('ram_stats', {});
      const parsedStats = JSON.parse(statsRes.text);
      assert.equal(parsedStats.workspaces?.length ?? 0, 0, 'Persistent engine must keep 0 workspaces when ramCacheEnabled:false');
    });
  } finally {
    fs.rmSync(wsDir, { recursive: true, force: true });
  }
});

test('HIGH-22b: executeMcpTool respects ramCacheEnabled:false and never warms or starts fs.watch', async () => {
  const wsDir = makeTempDir('amr-w3-h22-mcp-');
  fs.writeFileSync(path.join(wsDir, 'app.mjs'), 'export function runApp() { return 1; }\n', 'utf8');
  try {
    await withTempStateFile({ ramCacheEnabled: false, lspBridgeEnabled: true }, async () => {
      const spyCalls = [];
      const spyEngine = makeSpyEngine(spyCalls);

      const checks = [
        await executeMcpTool('ram_search', { workspaceRoot: wsDir, query: 'runApp' }, { engine: spyEngine }),
        await executeMcpTool('ram_slice', { workspaceRoot: wsDir, filePath: 'app.mjs' }, { engine: spyEngine }),
        await executeMcpTool('ram_context_pack', { workspaceRoot: wsDir, prompt: 'inspect runApp' }, { engine: spyEngine }),
        await executeMcpTool('ram_warm_workspace', { workspaceRoot: wsDir }, { engine: spyEngine }),
        await executeMcpTool('gpu_semantic_search', { workspaceRoot: wsDir, query: 'runApp' }, { engine: spyEngine }),
        await executeMcpTool('gpu_status', { workspaceRoot: wsDir, action: 'warm_index' }, { engine: spyEngine }),
        await executeMcpTool('ram_graph_query', { workspaceRoot: wsDir, mode: 'summary' }, { engine: spyEngine }),
        await executeMcpTool('ram_batch_query', { workspaceRoot: wsDir, steps: [{ op: 'search', query: 'runApp' }] }, { engine: spyEngine }),
      ];

      for (const out of checks) {
        assert.equal(out.isError, false, `Disabled RAM response should be clean (isError:false): ${out.text}`);
        assert.match(out.text, /RAM cache is disabled/i);
      }
      assert.deepEqual(spyCalls, [], `Expected zero engine calls when ramCacheEnabled:false, got: ${spyCalls.join(', ')}`);

      // Persistent engine check too
      const warmDirect = await executeMcpTool('ram_warm_workspace', { workspaceRoot: wsDir });
      assert.equal(JSON.parse(warmDirect.text).disabled, true);
      const statsOut = JSON.parse((await executeMcpTool('ram_stats', {})).text);
      assert.equal(statsOut.workspaces?.length ?? 0, 0, 'Persistent engine must remain empty when ramCacheEnabled:false');
    });
  } finally {
    fs.rmSync(wsDir, { recursive: true, force: true });
  }
});

test('HIGH-22c: MCP lsp_* tools respect lspBridgeEnabled:false and lsp_diagnostics avoids warming RAM when ramCacheEnabled:false', async () => {
  const wsDir = makeTempDir('amr-w3-h22-lsp-');
  const markerPath = path.join(wsDir, 'spawned.marker');
  fs.writeFileSync(path.join(wsDir, 'sample.ts'), 'export const x: number = 1;\n', 'utf8');
  const markerOverride = {
    tsserver: {
      serverName: 'should-not-spawn',
      command: process.execPath,
      args: ['-e', `require('node:fs').writeFileSync(${JSON.stringify(markerPath)}, '1')`],
    },
  };
  try {
    await withTempStateFile({ ramCacheEnabled: true, lspBridgeEnabled: false, hookProfile: 'standard' }, async () => {
      const d = await executeMcpTool('lsp_diagnostics', { workspaceRoot: wsDir, filePath: 'sample.ts' }, { lspServerCmdOverride: markerOverride });
      const r = await executeMcpTool('lsp_references', { workspaceRoot: wsDir, filePath: 'sample.ts', line: 1 }, { lspServerCmdOverride: markerOverride });
      const c = await executeMcpTool('lsp_code_actions', { workspaceRoot: wsDir, filePath: 'sample.ts' }, { lspServerCmdOverride: markerOverride });

      for (const res of [d, r, c]) {
        assert.equal(res.isError, false);
        assert.match(res.text, /LSP bridge is disabled/i);
      }
      const ipcDiag = await dispatchIpcRoute('POST', '/ipc/lsp-diagnostics', { wsPath: wsDir, filePath: 'sample.ts' }, { lspServerCmdOverride: markerOverride });
      assert.equal(ipcDiag.body.ok, false);
      assert.equal(ipcDiag.body.disabled, true);
      assert.equal(fs.existsSync(markerPath), false, 'Disabled LSP bridge must never spawn language server');
    });

    // When ramCacheEnabled:false and lspBridgeEnabled:true, lsp_diagnostics must not call activeEngine.getOrCreateWorkspace
    await withTempStateFile({ ramCacheEnabled: false, lspBridgeEnabled: true, hookProfile: 'standard' }, async () => {
      const spyCalls = [];
      const spyEngine = makeSpyEngine(spyCalls);
      const unavailableOverride = { tsserver: { available: false } };
      await executeMcpTool('lsp_diagnostics', { workspaceRoot: wsDir, filePath: 'sample.ts' }, {
        engine: spyEngine,
        lspServerCmdOverride: unavailableOverride,
      });
      assert.deepEqual(spyCalls, [], 'lsp_diagnostics must not touch RAM engine when ramCacheEnabled:false');
    });
  } finally {
    fs.rmSync(wsDir, { recursive: true, force: true });
  }
});

test('HIGH-23a: runMcpAsyncJobSubprocess handles child.stdin EPIPE and taskkill ENOENT without uncaughtException', async () => {
  // 1. child.stdin emits EPIPE asynchronously during end()
  const epipeSpawn = () => {
    const child = new EventEmitter();
    child.pid = 42424;
    child.stdin = new EventEmitter();
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => {};
    child.stdin.end = () => {
      queueMicrotask(() => {
        const err = new Error('write EPIPE');
        err.code = 'EPIPE';
        child.stdin.emit('error', err);
        child.stdout.emit('data', Buffer.from('\n__AMR_MCP_JOB_RESULT__:{"ok":true,"recovered":true}\n', 'utf8'));
        child.emit('close', 0);
      });
    };
    return child;
  };
  const resEpipe = await runMcpAsyncJobSubprocess('test_job', { a: 1 }, 1000, { spawnFn: epipeSpawn });
  assert.equal(resEpipe.ok, true);
  assert.equal(resEpipe.recovered, true);

  // 2. Windows timeout spawns taskkill which emits ENOENT error asynchronously
  let killerProc = null;
  let killerErrorListeners = 0;
  const winTimeoutSpawn = (cmd) => {
    if (cmd === 'taskkill') {
      const killer = new EventEmitter();
      killer.unref = () => {};
      killerProc = killer;
      queueMicrotask(() => {
        killerErrorListeners = killer.listenerCount('error');
        const err = new Error('spawn taskkill ENOENT');
        err.code = 'ENOENT';
        killer.emit('error', err);
      });
      return killer;
    }
    const child = new EventEmitter();
    child.pid = 55123;
    child.stdin = new EventEmitter();
    child.stdin.end = () => {};
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = () => {};
    return child;
  };
  const resWinTimeout = await runMcpAsyncJobSubprocess('hang_job', {}, 250, {
    spawnFn: winTimeoutSpawn,
    platform: 'win32',
  });
  await new Promise((r) => setTimeout(r, 20));
  assert.equal(resWinTimeout.ok, false);
  assert.equal(resWinTimeout.timedOut, true);
  assert.ok(killerProc, 'taskkill must be spawned on win32 timeout');
  assert.ok(killerErrorListeners >= 1, 'taskkill ChildProcess must attach error listener');
});

test('HIGH-23b: runMcpAsyncJobSubprocess uses detached:true and process-group SIGKILL (-pid) with fallback on POSIX', async () => {
  const spawnOptsSeen = [];
  const killCalls = [];
  let childKillCalls = 0;

  const makeHangingSpawn = () => (cmd, args, opts) => {
    spawnOptsSeen.push(opts);
    const child = new EventEmitter();
    child.pid = 77889;
    child.stdin = new EventEmitter();
    child.stdin.end = () => {};
    child.stdout = new EventEmitter();
    child.stderr = new EventEmitter();
    child.kill = (sig) => { childKillCalls += 1; killCalls.push({ fallback: sig }); };
    return child;
  };

  // Primary POSIX path: process.kill(-pid, 'SIGKILL') succeeds
  const resPosix = await runMcpAsyncJobSubprocess('posix_hang', {}, 250, {
    spawnFn: makeHangingSpawn(),
    platform: 'linux',
    killFn: (pid, sig) => { killCalls.push({ pid, sig }); },
  });
  assert.equal(resPosix.ok, false);
  assert.equal(resPosix.timedOut, true);
  assert.equal(spawnOptsSeen[0]?.detached, true, 'POSIX child must spawn with detached:true');
  assert.deepEqual(killCalls[0], { pid: -77889, sig: 'SIGKILL' });
  assert.equal(childKillCalls, 0);

  // Fallback POSIX path: process.kill(-pid) throws ESRCH -> child.kill('SIGKILL') called
  const resFallback = await runMcpAsyncJobSubprocess('posix_fallback', {}, 250, {
    spawnFn: makeHangingSpawn(),
    platform: 'darwin',
    killFn: () => {
      const err = new Error('ESRCH');
      err.code = 'ESRCH';
      throw err;
    },
  });
  assert.equal(resFallback.ok, false);
  assert.equal(resFallback.timedOut, true);
  assert.equal(childKillCalls, 1, 'Fallback child.kill(SIGKILL) must fire when group kill throws');
});

test('HIGH-23c: flushAsyncJobResult flushes >128KB JSON completely before exit and real --mcp-async-job works cleanly', async () => {
  // 1. Backpressured async stream >128KB payload: exit must wait for write callback
  const payload = { ok: true, items: Array.from({ length: 2000 }, (_, i) => ({ idx: i, body: 'A'.repeat(80) })) };
  let captured = '';
  let exitCalledAt = 0;
  let flushCompletedAt = 0;
  let exitCodeSeen = -1;

  const slowStream = new EventEmitter();
  slowStream.write = (chunk, cb) => {
    const str = String(chunk);
    const half = Math.floor(str.length / 2);
    captured += str.slice(0, half);
    setTimeout(() => {
      captured += str.slice(half);
      flushCompletedAt = Date.now();
      cb();
    }, 35);
    return false;
  };

  await new Promise((resolveDone) => {
    flushAsyncJobResult(payload, {
      stream: slowStream,
      exitCode: 0,
      guardMs: 2000,
      exitFn: (code) => {
        exitCalledAt = Date.now();
        exitCodeSeen = code;
        resolveDone();
      },
    });
    // Synchronous check: must NOT have exited yet before write callback fired
    assert.equal(exitCalledAt, 0, 'flushAsyncJobResult must not call exit synchronously before stdout drains');
  });

  assert.equal(exitCodeSeen, 0);
  assert.ok(flushCompletedAt > 0 && exitCalledAt >= flushCompletedAt);
  const marker = '__AMR_MCP_JOB_RESULT__:';
  const markerIdx = captured.indexOf(marker);
  assert.ok(markerIdx !== -1);
  const parsed = JSON.parse(captured.slice(markerIdx + marker.length).trim());
  assert.ok(Buffer.byteLength(captured, 'utf8') > 128 * 1024, 'Serialized output must exceed 128KB');
  assert.equal(parsed.ok, true);
  assert.equal(parsed.items.length, 2000);

  // 2. Real CLI subprocess execution of --mcp-async-job
  const realRes = await runMcpAsyncJobSubprocess('unknown_probe_job', { sample: 'ok' }, 5000);
  assert.equal(realRes.ok, false);
  assert.match(String(realRes.error || ''), /Unknown async job/i);
});

test('HIGH-34: slow LSP initialize (>600ms) returns warming:true within 50ms budget WITHOUT killing server, then completes cleanly', async () => {
  const tmpWs = makeTempDir('amr-w3-h34-lsp-');
  const targetFile = path.join(tmpWs, 'slow.ts');
  fs.writeFileSync(targetFile, 'const x: number = "BAD_TYPE";\n', 'utf8');

  let spawnCount = 0;
  let lastProc = null;
  let initTimer = null;

  const slowInitSpawn = () => {
    spawnCount += 1;
    const proc = new EventEmitter();
    const stdin = new EventEmitter();
    const stdout = new EventEmitter();
    const stderr = new EventEmitter();
    stdin.destroyed = false;
    stdin.destroy = () => { stdin.destroyed = true; };
    stdout.destroy = () => {};
    stderr.destroy = () => {};
    stdin.write = (buf) => {
      const text = Buffer.isBuffer(buf) ? buf.toString('utf8') : String(buf);
      const sep = text.indexOf('\r\n\r\n');
      if (sep !== -1) {
        const msg = JSON.parse(text.slice(sep + 4));
        if (msg.method === 'initialize') {
          // Simulate slow real-world LSP cold start (650ms > old 540ms kill cutoff)
          initTimer = setTimeout(() => {
            if (!proc.killed) {
              stdout.emit('data', encodeLspMessage({
                jsonrpc: '2.0',
                id: msg.id,
                result: { capabilities: { textDocumentSync: 1 } },
              }));
            }
          }, 650);
          if (typeof initTimer.unref === 'function') initTimer.unref();
        } else if (msg.method === 'textDocument/didOpen') {
          const uri = msg.params?.textDocument?.uri || '';
          queueMicrotask(() => {
            stdout.emit('data', encodeLspMessage({
              jsonrpc: '2.0',
              method: 'textDocument/publishDiagnostics',
              params: {
                uri,
                diagnostics: [{
                  severity: 1,
                  range: { start: { line: 0, character: 6 }, end: { line: 0, character: 7 } },
                  source: 'ts',
                  message: "Type 'string' is not assignable to type 'number'.",
                }],
              },
            }));
          });
        } else if (msg.method === 'shutdown') {
          queueMicrotask(() => {
            stdout.emit('data', encodeLspMessage({ jsonrpc: '2.0', id: msg.id, result: null }));
          });
        } else if (msg.method === 'exit') {
          queueMicrotask(() => {
            proc.killed = true;
            proc.emit('exit', 0);
          });
        }
      }
      return true;
    };
    proc.stdin = stdin;
    proc.stdout = stdout;
    proc.stderr = stderr;
    proc.killed = false;
    proc.kill = () => {
      proc.killed = true;
      proc.emit('exit', 0);
    };
    proc.unref = () => {};
    lastProc = proc;
    return proc;
  };

  const mgr = new LspBridgeManager({
    spawnFn: slowInitSpawn,
    serverCmdOverride: { tsserver: { serverName: 'slow-ts', command: 'slow-ts', args: [] } },
  });

  try {
    // 1. First hook call with tiny 50ms budget must return warming:true promptly
    const t0 = Date.now();
    const firstRes = await mgr.checkFileDiagnostics(tmpWs, 'slow.ts', 'const x: number = "BAD_TYPE";\n', { timeoutMs: 50 });
    const elapsedFirst = Date.now() - t0;
    assert.equal(firstRes.ok, true);
    assert.equal(firstRes.available, true);
    assert.equal(firstRes.warming, true);
    assert.ok(elapsedFirst < 250, `Hook must return quickly within short budget, took ${elapsedFirst}ms`);
    assert.equal(spawnCount, 1);

    // 2. Wait past 650ms cold start (and past old 540ms cutoff): server must NOT be killed and must finish init!
    await new Promise((r) => setTimeout(r, 760));
    assert.equal(lastProc.killed, false, 'Slow warming LSP server (>600ms) must NOT be killed by hook timeoutMs');
    const session = Array.from(mgr.sessions.values())[0];
    assert.equal(session.initialized, true, 'Slow LSP server must complete initialization cleanly in background');

    // 3. Subsequent diagnostics call uses the already-initialized server with 0 respawns
    const secondRes = await mgr.checkFileDiagnostics(tmpWs, 'slow.ts', 'const x: number = "BAD_TYPE";\n', { timeoutMs: 200, waitFresh: true });
    assert.equal(secondRes.ok, true);
    assert.equal(secondRes.warming, undefined);
    assert.equal(secondRes.errorCount, 1);
    assert.equal(spawnCount, 1, 'Initialized LSP server must be reused without respawning');

    // 4. Hung LSP server that exceeds explicit initTimeoutMs IS terminated cleanly
    let hungProc = null;
    const hungMgr = new LspBridgeManager({
      initTimeoutMs: 250,
      serverCmdOverride: { tsserver: { serverName: 'hung-ts', command: 'hung-ts', args: [] } },
      spawnFn: () => {
        const proc = new EventEmitter();
        proc.stdin = new EventEmitter();
        proc.stdin.destroyed = false;
        proc.stdin.write = () => true;
        proc.stdin.destroy = () => { proc.stdin.destroyed = true; };
        proc.stdout = new EventEmitter();
        proc.stdout.destroy = () => {};
        proc.stderr = new EventEmitter();
        proc.stderr.destroy = () => {};
        proc.killed = false;
        proc.kill = () => { proc.killed = true; proc.emit('exit', 0); };
        proc.unref = () => {};
        hungProc = proc;
        return proc;
      },
    });
    const hungRes = await hungMgr.checkFileDiagnostics(tmpWs, 'slow.ts', 'const ok = 1;\n', { timeoutMs: 50 });
    assert.equal(hungRes.warming, true);
    await new Promise((r) => setTimeout(r, 340));
    assert.equal(hungProc.killed, true, 'Hung LSP server exceeding initTimeoutMs must be terminated');
    await hungMgr.shutdownAll();
  } finally {
    if (initTimer) clearTimeout(initTimer);
    await mgr.shutdownAll();
    fs.rmSync(tmpWs, { recursive: true, force: true });
  }
});
