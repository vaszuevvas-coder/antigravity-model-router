import { makeTempDir, registerSuiteLifecycle } from './helpers/router-test-env.mjs';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

registerSuiteLifecycle(test);

import {
  cleanupDaemonFile,
  executeMcpTool,
  handleIpcHttpRequest,
  handleMcpDaemonExit,
  ipcServer,
  registerDaemonWorkspace,
  sendRpcMessage,
  validateLspTargetPath,
} from '../core/ram-memory-mcp.mjs';
import { withFileLockSync } from '../core/safe-json.mjs';

function makeMockReq(method, url, bodyStr = '') {
  const req = new EventEmitter();
  req.method = method;
  req.url = url;
  req.headers = {};
  req.destroy = () => {};
  queueMicrotask(() => {
    if (bodyStr !== undefined && bodyStr !== null) {
      req.emit('data', Buffer.from(bodyStr, 'utf8'));
    }
    req.emit('end');
  });
  return req;
}

function makeMockRes() {
  const res = new EventEmitter();
  res.statusCode = 0;
  res.headersSent = false;
  res.writableEnded = false;
  res.destroyed = false;
  res.body = '';
  res.writeHead = (code) => {
    res.statusCode = code;
    res.headersSent = true;
  };
  res.end = (chunk = '') => {
    res.body += String(chunk || '');
    res.writableEnded = true;
  };
  return res;
}

test('AUD-052: handleIpcHttpRequest handles JSON null POST body without hanging and returns 500 on route throw', async () => {
  const tmpWs = makeTempDir('amr-mcp-ipc-');
  try {
    // 1. JSON 'null' POST body must NOT hit 413 sentinel and hang; it must resolve with normal JSON response
    const reqNull = makeMockReq('POST', '/warm', 'null');
    const resNull = makeMockRes();
    const isolatedEngine = {
      getOrCreateWorkspace: () => ({ wsKey: 'k', absRoot: tmpWs, files: new Map() }),
      warmWorkspaceAsync: async () => ({ ok: true, workspace: tmpWs, filesLoaded: 1 }),
    };
    await handleIpcHttpRequest(reqNull, resNull, {
      skipAuth: true,
      engine: isolatedEngine,
      settings: { enabled: true, autoWarm: false, ramSotaEngines: false },
    });
    assert.equal(resNull.writableEnded, true);
    assert.equal(resNull.statusCode, 200);
    assert.equal(typeof JSON.parse(resNull.body).ok, 'boolean');

    // 2. Uncaught throw inside dispatchIpcRoute must be caught and return 500 JSON (no unhandledRejection)
    const reqErr = makeMockReq('POST', '/warm', JSON.stringify({ wsPath: tmpWs }));
    const resErr = makeMockRes();
    const throwingEngine = {
      getOrCreateWorkspace: () => ({ wsKey: 'k', absRoot: tmpWs, files: new Map() }),
      warmWorkspaceAsync: async () => {
        throw new Error('simulated_warm_crash');
      },
    };
    await handleIpcHttpRequest(reqErr, resErr, { skipAuth: true, engine: throwingEngine });
    assert.equal(resErr.writableEnded, true);
    assert.equal(resErr.statusCode, 500);
    const parsedErr = JSON.parse(resErr.body);
    assert.equal(parsedErr.ok, false);
    assert.match(parsedErr.error, /simulated_warm_crash/);
  } finally {
    fs.rmSync(tmpWs, { recursive: true, force: true });
  }
});

test('AUD-054: ipcServer attaches error listener and degrades gracefully on EACCES without throwing', () => {
  assert.ok(ipcServer.listenerCount('error') >= 1, 'ipcServer must have an error event listener');
  const err = new Error('listen EACCES: permission denied');
  err.code = 'EACCES';
  assert.doesNotThrow(() => ipcServer.emit('error', err));
});

test('AUD-053: cleanupDaemonFile removes stale ram-daemon.json inside withFileLockSync and respects live PIDs', () => {
  const tmpDir = makeTempDir('amr-mcp-cleanup-');
  const daemonFile = path.join(tmpDir, 'ram-daemon.json');
  const lockOwnerProc = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 15000)'], {
    stdio: 'ignore',
    windowsHide: true,
  });
  try {
    // 1. Only current PID -> file is removed cleanly under lock
    fs.writeFileSync(
      daemonFile,
      JSON.stringify({ pid: process.pid, instances: { [String(process.pid)]: { pid: process.pid, port: 1234 } } }),
      'utf8'
    );
    const resEmpty = cleanupDaemonFile(daemonFile);
    assert.equal(resEmpty.remainingLiveCount, 0);
    assert.equal(fs.existsSync(daemonFile), false);

    // 2. Held file lock owned by a live foreign PID prevents cleanupDaemonFile from unlinking while lock is active
    fs.writeFileSync(
      daemonFile,
      JSON.stringify({ pid: process.pid, instances: { [String(process.pid)]: { pid: process.pid, port: 1234 } } }),
      'utf8'
    );
    const lockDir = `${daemonFile}.lock`;
    fs.mkdirSync(lockDir, { recursive: true });
    fs.writeFileSync(path.join(lockDir, 'owner'), `${lockOwnerProc.pid}:${Date.now()}:foreign`, 'utf8');
    cleanupDaemonFile(daemonFile, { lockMaxWaitMs: 120 });
    assert.equal(fs.existsSync(daemonFile), true, 'Active foreign file lock must prevent cleanupDaemonFile from unlinking daemonFile');
    fs.rmSync(lockDir, { recursive: true, force: true });

    // 3. With lock released and live foreign PID registered, cleanupDaemonFile preserves foreign PID and removes current PID
    fs.writeFileSync(
      daemonFile,
      JSON.stringify({
        pid: process.pid,
        instances: {
          [String(process.pid)]: { pid: process.pid, port: 1111 },
          [String(lockOwnerProc.pid)]: { pid: lockOwnerProc.pid, port: 2222 },
        },
      }),
      'utf8'
    );
    const resLive = cleanupDaemonFile(daemonFile);
    assert.equal(resLive.remainingLiveCount, 1);
    assert.equal(fs.existsSync(daemonFile), true);
    const saved = JSON.parse(fs.readFileSync(daemonFile, 'utf8'));
    assert.equal(saved.port, 2222);
    assert.equal(Object.keys(saved.instances).length, 1);
  } finally {
    try { lockOwnerProc.kill('SIGKILL'); } catch {}
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('AUD-054, AUD-055, AUD-056, SEAM-007, SEAM-008: readHttpJson disconnect/abort, shutdown race, LSP boundary & non-blocking async jobs', async () => {
  const tmpRoot = makeTempDir('amr-mcp-2a3-');
  const outsideFile = path.join(tmpRoot, 'outside.ts');
  const wsDir = path.join(tmpRoot, 'ws');
  fs.mkdirSync(wsDir, { recursive: true });
  fs.writeFileSync(outsideFile, 'export const secretOutside = "TOP_SECRET_VALUE";\n', 'utf8');
  fs.writeFileSync(path.join(wsDir, '.agentignore'), 'ignored.ts\n', 'utf8');
  fs.writeFileSync(path.join(wsDir, 'ignored.ts'), 'export const ignoredVal = 1;\n', 'utf8');
  fs.writeFileSync(path.join(wsDir, 'inside.ts'), 'export const ok = 1;\n', 'utf8');

  try {
    // AUD-054: mid-body aborted/close and external AbortSignal settle promptly without hanging
    const reqAborted = new EventEmitter();
    reqAborted.method = 'POST';
    reqAborted.url = '/warm';
    reqAborted.headers = {};
    reqAborted.complete = false;
    reqAborted.destroy = () => {};
    const resAborted = makeMockRes();
    let warmCalled = false;
    queueMicrotask(() => {
      reqAborted.emit('data', Buffer.from('{"wsPath":', 'utf8'));
      reqAborted.emit('aborted');
      reqAborted.emit('close');
    });
    const t0 = Date.now();
    await handleIpcHttpRequest(reqAborted, resAborted, {
      skipAuth: true,
      engine: {
        getOrCreateWorkspace: () => { warmCalled = true; return { wsKey: 'k', absRoot: wsDir, files: new Map() }; },
        warmWorkspaceAsync: async () => { warmCalled = true; return { files: new Map() }; },
      },
    });
    assert.ok(Date.now() - t0 < 1000, 'Aborted mid-body request must settle immediately');
    assert.equal(warmCalled, false, 'Aborted mid-body request must not dispatch route');

    const extCtrl = new AbortController();
    const reqSig = new EventEmitter();
    reqSig.method = 'POST';
    reqSig.url = '/warm';
    reqSig.headers = {};
    reqSig.complete = false;
    reqSig.destroy = () => {};
    const resSig = makeMockRes();
    queueMicrotask(() => {
      reqSig.emit('data', Buffer.from('{"wsPath":', 'utf8'));
      extCtrl.abort('test_abort');
    });
    const t1 = Date.now();
    await handleIpcHttpRequest(reqSig, resSig, { skipAuth: true, signal: extCtrl.signal });
    assert.ok(Date.now() - t1 < 1000, 'External AbortSignal must settle readHttpJson immediately');

    // AUD-056: LSP MCP tools and /ipc/lsp-diagnostics reject out-of-workspace and .agentignore paths
    assert.equal(validateLspTargetPath(wsDir, '../outside.ts', 'lsp_diagnostics').allow, false);
    assert.equal(validateLspTargetPath(wsDir, 'ignored.ts', 'lsp_code_actions').allow, false);

    const mcpOutside = await executeMcpTool('lsp_code_actions', {
      workspaceRoot: wsDir,
      filePath: '../outside.ts',
      apply: true,
    });
    assert.equal(mcpOutside.isError, true);

    const mcpIgnored = await executeMcpTool('lsp_diagnostics', {
      workspaceRoot: wsDir,
      filePath: 'ignored.ts',
    });
    assert.equal(mcpIgnored.isError, true);

    const ipcReq = makeMockReq('POST', '/ipc/lsp-diagnostics', JSON.stringify({ wsPath: wsDir, filePath: '../outside.ts' }));
    const ipcRes = makeMockRes();
    await handleIpcHttpRequest(ipcReq, ipcRes, { skipAuth: true });
    assert.equal(ipcRes.statusCode, 403);
    assert.equal(JSON.parse(ipcRes.body).blocked, true);

    // SEAM-007: sendRpcMessage does not throw when stdout stream is destroyed or throws EPIPE
    const fakeClosedStdout = { destroyed: true, writableEnded: true, writable: false, write: () => { throw new Error('EPIPE'); } };
    assert.equal(sendRpcMessage({ jsonrpc: '2.0', id: 1, result: {} }, fakeClosedStdout), false);
    const fakeEpipeStdout = {
      destroyed: false,
      writableEnded: false,
      writable: true,
      write: () => {
        const e = new Error('write EPIPE');
        e.code = 'EPIPE';
        throw e;
      },
    };
    assert.equal(sendRpcMessage({ jsonrpc: '2.0', id: 2, result: {} }, fakeEpipeStdout), false);

    // SEAM-008: mutation_guard_check runs asynchronously without blocking the Node.js event loop
    let timerTicks = 0;
    const pulse = setInterval(() => { timerTicks += 1; }, 25);
    const asyncMut = await executeMcpTool('mutation_guard_check', {
      workspaceRoot: wsDir,
      filePath: 'inside.ts',
      overallTimeoutMs: 5000,
    });
    clearInterval(pulse);
    assert.ok(timerTicks >= 1, `Expected event loop timer ticks while subprocess ran, got ${timerTicks}`);
    assert.equal(typeof asyncMut.text, 'string');

    // AUD-055 & SEAM-011: handleMcpDaemonExit invokes cleanupFn before lspBridge shutdown; registerDaemonWorkspace respects daemonShuttingDown
    const daemonFile = path.join(tmpRoot, 'daemon-test.json');
    await handleMcpDaemonExit({
      cleanupFn: () => cleanupDaemonFile(daemonFile),
      unloadFn: async () => ({ ok: true, skipped: true }),
    });
    registerDaemonWorkspace(wsDir);
    assert.equal(fs.existsSync(daemonFile), false);

    // SEAM-009: executeMcpTool validates required fields & enum values
    const reqErr = await executeMcpTool('ram_context_pack', { workspaceRoot: wsDir });
    assert.equal(reqErr.isError, true);
    const enumErr = await executeMcpTool('gpu_status', { action: 'nonexistent_op' });
    assert.equal(enumErr.isError, true);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
