import { registerSuiteLifecycle, makeTempDir } from './helpers/router-test-env.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';

registerSuiteLifecycle(test);

import {
  LspBridgeManager,
  LspFrameDecoder,
  LspSession,
  applyWorkspaceEditToText,
  encodeLspMessage,
  resolveLspServerCommand,
} from '../core/lsp-bridge.mjs';

function withTempPath(pathValue, fn) {
  const prevPath = process.env.PATH;
  const prevWinPath = process.env.Path;
  process.env.PATH = pathValue;
  if (process.platform === 'win32') process.env.Path = pathValue;
  try {
    return fn();
  } finally {
    if (prevPath === undefined) delete process.env.PATH;
    else process.env.PATH = prevPath;
    if (process.platform === 'win32') {
      if (prevWinPath === undefined) delete process.env.Path;
      else process.env.Path = prevWinPath;
    }
  }
}

async function withTempPathAsync(pathValue, fn) {
  const prevPath = process.env.PATH;
  const prevWinPath = process.env.Path;
  process.env.PATH = pathValue;
  if (process.platform === 'win32') process.env.Path = pathValue;
  try {
    return await fn();
  } finally {
    if (prevPath === undefined) delete process.env.PATH;
    else process.env.PATH = prevPath;
    if (process.platform === 'win32') {
      if (prevWinPath === undefined) delete process.env.Path;
      else process.env.Path = prevWinPath;
    }
  }
}

test('AUD-324: Windows .cmd/.bat shims for Go/Rust set shell:true, quoted PATH dirs resolve, and extensionless POSIX shims are skipped', () => {
  const root = makeTempDir('amr-w06-aud324-');
  const posixShimDir = path.join(root, 'posix shims');
  const winBinDir = path.join(root, 'Program Files Bin');
  const exeDir = path.join(root, 'Native Exe Bin');
  fs.mkdirSync(posixShimDir, { recursive: true });
  fs.mkdirSync(winBinDir, { recursive: true });
  fs.mkdirSync(exeDir, { recursive: true });

  // Extensionless POSIX shims placed earlier in PATH
  fs.writeFileSync(path.join(posixShimDir, 'gopls'), '#!/bin/sh\necho posix\n', 'utf8');
  fs.writeFileSync(path.join(posixShimDir, 'rust-analyzer'), '#!/bin/sh\necho posix\n', 'utf8');

  // Windows .cmd / .bat shims inside quoted directory with spaces
  const goCmd = path.join(winBinDir, 'gopls.cmd');
  const raBat = path.join(winBinDir, 'rust-analyzer.bat');
  fs.writeFileSync(goCmd, '@echo off\r\necho gopls\r\n', 'utf8');
  fs.writeFileSync(raBat, '@echo off\r\necho ra\r\n', 'utf8');

  // Native .exe inside quoted directory
  const goExe = path.join(exeDir, 'gopls.exe');
  fs.writeFileSync(goExe, 'MZ', 'utf8');

  if (process.platform === 'win32') {
    const quotedShimPath = `"${posixShimDir}";"${winBinDir}"`;
    withTempPath(quotedShimPath, () => {
      const goRes = resolveLspServerCommand('go', root);
      assert.ok(goRes, 'gopls.cmd in quoted PATH directory must be discovered');
      assert.equal(path.resolve(goRes.command).toLowerCase(), path.resolve(goCmd).toLowerCase());
      assert.equal(goRes.shell, true, 'gopls.cmd on Windows must set shell:true to avoid EINVAL');

      const rustRes = resolveLspServerCommand('rust', root);
      assert.ok(rustRes, 'rust-analyzer.bat in quoted PATH directory must be discovered');
      assert.equal(path.resolve(rustRes.command).toLowerCase(), path.resolve(raBat).toLowerCase());
      assert.equal(rustRes.shell, true, 'rust-analyzer.bat on Windows must set shell:true to avoid EINVAL');
    });

    // Only POSIX extensionless shim present on Windows -> must NOT match
    withTempPath(`"${posixShimDir}"`, () => {
      assert.equal(resolveLspServerCommand('go', root), null, 'Extensionless POSIX gopls shim must be ignored on Windows');
      assert.equal(resolveLspServerCommand('rust', root), null, 'Extensionless POSIX rust-analyzer shim must be ignored on Windows');
    });

    // Quoted .exe directory resolves with shell:false
    withTempPath(`"${exeDir}"`, () => {
      const goExeRes = resolveLspServerCommand('go', root);
      assert.ok(goExeRes);
      assert.equal(path.resolve(goExeRes.command).toLowerCase(), path.resolve(goExe).toLowerCase());
      assert.equal(goExeRes.shell, false, 'Native gopls.exe must keep shell:false');
    });
  } else {
    withTempPath(`"${posixShimDir}"`, () => {
      const goRes = resolveLspServerCommand('go', root);
      assert.ok(goRes, 'Quoted PATH directory must resolve on POSIX');
      assert.equal(goRes.shell, false);
    });
  }
});

test('AUD-322: resolveLspServerCommand honors available:false / false in object and function overrides without falling through', async () => {
  const root = makeTempDir('amr-w06-aud322-');
  const binDir = path.join(root, 'bin');
  fs.mkdirSync(binDir, { recursive: true });
  const goBin = path.join(binDir, process.platform === 'win32' ? 'gopls.exe' : 'gopls');
  fs.writeFileSync(goBin, 'stub', 'utf8');

  withTempPath(binDir, () => {
    // Sanity: auto-discovery finds gopls when not overridden
    assert.ok(resolveLspServerCommand('go', root), 'Sanity check: gopls exists in temp PATH');

    // Object override disabling via { available: false } or false or { available: false, command }
    assert.equal(
      resolveLspServerCommand('go', root, { serverCmdOverride: { go: { available: false } } }),
      null,
      'Object override { go: { available: false } } must return null'
    );
    assert.equal(
      resolveLspServerCommand('go', root, { serverCmdOverride: { go: false } }),
      null,
      'Object override { go: false } must return null'
    );
    assert.equal(
      resolveLspServerCommand('go', root, { serverCmdOverride: { go: false, default: { command: 'fallback' } } }),
      null,
      'Explicit { go: false } must not fall back to default override'
    );
    assert.equal(
      resolveLspServerCommand('go', root, { serverCmdOverride: { go: { available: false, command: 'should-not-run' } } }),
      null,
      'Object override with available:false AND command must still return null'
    );
    assert.equal(
      resolveLspServerCommand('go', root, { serverCmdOverride: { default: { available: false } } }),
      null,
      'Object default override { available: false } must return null'
    );

    // Function override returning { available: false, command } or false
    assert.equal(
      resolveLspServerCommand('go', root, { serverCmdOverride: () => ({ available: false, command: 'should-not-run' }) }),
      null,
      'Function override with available:false AND command must return null'
    );
    assert.equal(
      resolveLspServerCommand('go', root, { serverCmdOverride: () => false }),
      null,
      'Function override returning false must return null'
    );

    // Object.hasOwn protection against prototype keys
    const inheritedOverride = Object.create({ go: { command: 'proto-gopls' } });
    const resInherited = resolveLspServerCommand('go', root, { serverCmdOverride: inheritedOverride });
    assert.ok(resInherited);
    assert.notEqual(resInherited.command, 'proto-gopls', 'Inherited prototype keys must be ignored');
  });

  // LspBridgeManager must never spawn when object override sets available:false
  let spawned = false;
  fs.writeFileSync(path.join(root, 'main.go'), 'package main\n', 'utf8');
  const mgr = new LspBridgeManager({
    serverCmdOverride: { go: { available: false } },
    spawnFn: () => {
      spawned = true;
      throw new Error('spawn must not be called');
    },
  });
  try {
    await withTempPathAsync(binDir, async () => {
      const diag = await mgr.checkFileDiagnostics(root, 'main.go', 'package main\n', { timeoutMs: 50 });
      assert.equal(diag.available, false);
      assert.equal(spawned, false);
    });
  } finally {
    await mgr.shutdownAll();
  }
});

test('AUD-326: applyWorkspaceEditToText prefers documentChanges over changes and preserves same-position insertion order', () => {
  const uri = 'file:///repo/app.ts';

  // 1. WorkspaceEdit containing BOTH documentChanges and changes must NOT double-apply
  const bothEdit = {
    changes: {
      [uri]: [
        { range: { start: { line: 0, character: 6 }, end: { line: 0, character: 7 } }, newText: 'alpha' },
      ],
    },
    documentChanges: [
      {
        textDocument: { uri, version: 1 },
        edits: [
          { range: { start: { line: 0, character: 6 }, end: { line: 0, character: 7 } }, newText: 'beta' },
        ],
      },
    ],
  };
  const bothRes = applyWorkspaceEditToText('const x = 1;\n', bothEdit, uri);
  assert.equal(bothRes.ok, true);
  assert.equal(bothRes.editsApplied, 1, 'Must prefer documentChanges and not apply changes too');
  assert.equal(bothRes.text, 'const beta = 1;\n');

  // 2. Two zero-length insertions at the same position must preserve array order per LSP 3.17
  const insertEdit = {
    documentChanges: [
      {
        textDocument: { uri, version: 1 },
        edits: [
          { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } }, newText: "import A from './a';\n" },
          { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } }, newText: "import B from './b';\n" },
        ],
      },
    ],
  };
  const insertRes = applyWorkspaceEditToText('export const v = 1;\n', insertEdit, uri);
  assert.equal(insertRes.ok, true);
  assert.equal(insertRes.editsApplied, 2);
  assert.equal(
    insertRes.text,
    "import A from './a';\nimport B from './b';\nexport const v = 1;\n",
    'Same-position zero-length insertions must keep original order (A before B)'
  );
});

test('AUD-325: Windows cmd.exe-wrapped LSP sessions terminate process tree via taskkill without sync proc.kill race', async () => {
  if (process.platform !== 'win32') return;
  const root = makeTempDir('amr-w06-aud325-');

  function makeMockSpawn({
    respondToInit = false,
    exitOnLspExit = false,
    pid = 44556,
    taskkillMode = 'success', // 'success' | 'enoent' | 'nonzero'
    taskkillDelayMs = 25,
  } = {}) {
    const taskkillCalls = [];
    const serverProcs = [];
    const events = [];
    const spawnFn = (cmd, args, opts) => {
      if (String(cmd).toLowerCase() === 'taskkill') {
        const killer = new EventEmitter();
        let unrefCalled = false;
        killer.unref = () => { unrefCalled = true; };
        const rec = {
          cmd,
          args,
          opts,
          killer,
          get unrefCalled() { return unrefCalled; },
          errorListeners: 0,
          procKillCountAtSpawn: serverProcs[0]?.killCount ?? 0,
        };
        taskkillCalls.push(rec);
        events.push('taskkill:spawn');
        const t = setTimeout(() => {
          rec.errorListeners = killer.listenerCount('error');
          rec.procKillCountBeforeSettle = serverProcs[0]?.killCount ?? 0;
          if (taskkillMode === 'enoent') {
            events.push('taskkill:error');
            const err = new Error('simulated taskkill ENOENT');
            err.code = 'ENOENT';
            killer.emit('error', err);
          } else if (taskkillMode === 'nonzero') {
            events.push('taskkill:exit-128');
            killer.emit('exit', 128);
          } else {
            // Simulate taskkill /t /f terminating cmd.exe + grandchild before exiting 0
            events.push('taskkill:kill-tree');
            const target = serverProcs[0];
            if (target && target.exitCode == null) {
              target.exitCode = 1;
              target.emit('exit', 1);
            }
            events.push('taskkill:exit-0');
            killer.emit('exit', 0);
          }
        }, taskkillDelayMs);
        if (typeof t.unref === 'function') t.unref();
        return killer;
      }
      const proc = new EventEmitter();
      proc.pid = pid;
      proc.killed = false;
      proc.exitCode = null;
      proc.signalCode = null;
      proc.killCount = 0;
      proc.stdout = new EventEmitter();
      proc.stderr = new EventEmitter();
      proc.stdin = new EventEmitter();
      proc.stdin.destroyed = false;
      proc.stdin.destroy = () => { proc.stdin.destroyed = true; };
      proc.stdout.destroy = () => {};
      proc.stderr.destroy = () => {};
      proc.unref = () => {};
      proc.kill = () => {
        proc.killCount += 1;
        events.push('proc:kill');
        proc.killed = true;
        proc.exitCode = 1;
        proc.emit('exit', 1);
      };
      proc.stdin.write = (chunk) => {
        const dec = new LspFrameDecoder();
        for (const msg of dec.push(chunk)) {
          if (respondToInit && msg.method === 'initialize') {
            queueMicrotask(() => {
              proc.stdout.emit('data', encodeLspMessage({ jsonrpc: '2.0', id: msg.id, result: { capabilities: {} } }));
            });
          } else if (exitOnLspExit && msg.method === 'shutdown') {
            queueMicrotask(() => {
              proc.stdout.emit('data', encodeLspMessage({ jsonrpc: '2.0', id: msg.id, result: null }));
            });
          } else if (exitOnLspExit && msg.method === 'exit') {
            queueMicrotask(() => {
              proc.exitCode = 0;
              proc.emit('exit', 0);
            });
          }
        }
        return true;
      };
      serverProcs.push(proc);
      return proc;
    };
    return { spawnFn, taskkillCalls, serverProcs, events };
  }

  // Case A: initialize timeout + successful taskkill (exit 0) must NOT call proc.kill() prematurely
  const mockInitSuccess = makeMockSpawn({ respondToInit: false, pid: 71111, taskkillMode: 'success', taskkillDelayMs: 30 });
  const sessTimeout = new LspSession({
    wsRoot: root,
    langGroup: 'python',
    serverCmd: { serverName: 'pylsp', command: 'C:\\tools\\pylsp.cmd', args: [], shell: true },
    initTimeoutMs: 200,
    spawnFn: mockInitSuccess.spawnFn,
  });
  const okTimeout = await sessTimeout.ensureStarted(50, { initTimeoutMs: 200 });
  assert.equal(okTimeout, false);
  await new Promise((r) => setTimeout(r, 290));
  assert.equal(mockInitSuccess.taskkillCalls.length, 1, 'Init timeout must invoke taskkill once on Windows');
  assert.deepEqual(mockInitSuccess.taskkillCalls[0].args, ['/pid', '71111', '/t', '/f']);
  assert.equal(mockInitSuccess.taskkillCalls[0].opts.windowsHide, true);
  assert.equal(mockInitSuccess.taskkillCalls[0].opts.stdio, 'ignore');
  assert.equal(mockInitSuccess.taskkillCalls[0].unrefCalled, true);
  assert.ok(mockInitSuccess.taskkillCalls[0].errorListeners >= 1, 'taskkill child must attach error listener');
  assert.equal(mockInitSuccess.taskkillCalls[0].procKillCountBeforeSettle, 0, 'proc.kill() must NOT race taskkill before taskkill finishes');
  assert.equal(mockInitSuccess.serverProcs[0].killCount, 0, 'Successful taskkill (exit 0) must NOT invoke fallback proc.kill()');
  assert.equal(mockInitSuccess.serverProcs[0].exitCode, 1);
  await sessTimeout.shutdown();

  // Case B: hung shutdown gives taskkill fresh wait budget after 150ms+150ms graceful phase & avoids sync proc.kill()
  const mockHungSuccess = makeMockSpawn({ respondToInit: true, exitOnLspExit: false, pid: 72222, taskkillMode: 'success', taskkillDelayMs: 40 });
  const sessHung = new LspSession({
    wsRoot: root,
    langGroup: 'python',
    serverCmd: { serverName: 'pylsp', command: 'C:\\tools\\pylsp.cmd', args: [], shell: true },
    initTimeoutMs: 500,
    spawnFn: mockHungSuccess.spawnFn,
  });
  assert.equal(await sessHung.ensureStarted(400), true);
  await sessHung.shutdown();
  assert.equal(mockHungSuccess.taskkillCalls.length, 1, 'Hung shutdown must invoke taskkill once on Windows');
  assert.deepEqual(mockHungSuccess.taskkillCalls[0].args, ['/pid', '72222', '/t', '/f']);
  assert.equal(mockHungSuccess.taskkillCalls[0].unrefCalled, true);
  assert.equal(mockHungSuccess.serverProcs[0].exitCode, 1, 'shutdown() must wait for taskkill to terminate proc before resolving');
  assert.equal(mockHungSuccess.serverProcs[0].killCount, 0, 'Hung shutdown with successful taskkill must NOT race proc.kill()');

  // Case C: taskkill ENOENT triggers async fallback proc.kill() AFTER error event (never synchronously before)
  const mockEnoent = makeMockSpawn({ respondToInit: true, exitOnLspExit: false, pid: 73333, taskkillMode: 'enoent', taskkillDelayMs: 25 });
  const sessEnoent = new LspSession({
    wsRoot: root,
    langGroup: 'python',
    serverCmd: { serverName: 'pylsp', command: 'C:\\tools\\pylsp.cmd', args: [], shell: true },
    initTimeoutMs: 500,
    spawnFn: mockEnoent.spawnFn,
  });
  assert.equal(await sessEnoent.ensureStarted(400), true);
  await sessEnoent.shutdown();
  assert.equal(mockEnoent.taskkillCalls.length, 1);
  assert.ok(mockEnoent.taskkillCalls[0].errorListeners >= 1, 'taskkill child must attach error listener');
  assert.equal(mockEnoent.taskkillCalls[0].procKillCountBeforeSettle, 0, 'proc.kill() must wait for taskkill error');
  assert.equal(mockEnoent.serverProcs[0].killCount, 1, 'ENOENT from taskkill must trigger async fallback proc.kill()');
  assert.deepEqual(mockEnoent.events, ['taskkill:spawn', 'taskkill:error', 'proc:kill']);

  // Case D: taskkill non-zero exit triggers async fallback proc.kill() AFTER non-zero exit
  const mockNonZero = makeMockSpawn({ respondToInit: true, exitOnLspExit: false, pid: 74444, taskkillMode: 'nonzero', taskkillDelayMs: 25 });
  const sessNonZero = new LspSession({
    wsRoot: root,
    langGroup: 'python',
    serverCmd: { serverName: 'pylsp', command: 'C:\\tools\\pylsp.cmd', args: [], shell: true },
    initTimeoutMs: 500,
    spawnFn: mockNonZero.spawnFn,
  });
  assert.equal(await sessNonZero.ensureStarted(400), true);
  await sessNonZero.shutdown();
  assert.equal(mockNonZero.taskkillCalls.length, 1);
  assert.equal(mockNonZero.taskkillCalls[0].procKillCountBeforeSettle, 0, 'proc.kill() must wait for taskkill exit');
  assert.equal(mockNonZero.serverProcs[0].killCount, 1, 'Non-zero exit from taskkill must trigger fallback proc.kill()');
  assert.deepEqual(mockNonZero.events, ['taskkill:spawn', 'taskkill:exit-128', 'proc:kill']);

  // Case E: graceful shutdown that exits cleanly does NOT spawn taskkill or proc.kill
  const mockCleanShutdown = makeMockSpawn({ respondToInit: true, exitOnLspExit: true, pid: 75555 });
  const sessClean = new LspSession({
    wsRoot: root,
    langGroup: 'python',
    serverCmd: { serverName: 'pylsp', command: 'C:\\tools\\pylsp.cmd', args: [], shell: true },
    initTimeoutMs: 500,
    spawnFn: mockCleanShutdown.spawnFn,
  });
  assert.equal(await sessClean.ensureStarted(400), true);
  await sessClean.shutdown();
  assert.equal(mockCleanShutdown.taskkillCalls.length, 0, 'Graceful clean exit must not invoke taskkill');
  assert.equal(mockCleanShutdown.serverProcs[0].killCount, 0, 'Graceful clean exit must not invoke proc.kill()');
});

test('AUD-328: stale pre-edit diagnostics are never surfaced after didChange timeout or in workspace cache/status', async () => {
  const ws = makeTempDir('amr-w06-aud328-');
  const timers = [];
  let activeProc = null;

  const mgr = new LspBridgeManager({
    serverCmdOverride: { tsserver: { serverName: 'mock-ts', command: 'mock-ts', args: [] } },
    spawnFn: () => {
      const proc = new EventEmitter();
      proc.killed = false;
      proc.stdout = new EventEmitter();
      proc.stderr = new EventEmitter();
      proc.stdin = new EventEmitter();
      proc.stdin.destroyed = false;
      proc.stdin.destroy = () => { proc.stdin.destroyed = true; };
      proc.stdout.destroy = () => {};
      proc.stderr.destroy = () => {};
      proc.kill = () => { proc.killed = true; proc.emit('exit', 0); };
      proc.unref = () => {};
      proc.stdin.write = (chunk) => {
        const dec = new LspFrameDecoder();
        for (const msg of dec.push(chunk)) {
          if (msg.method === 'initialize') {
            queueMicrotask(() => {
              proc.stdout.emit('data', encodeLspMessage({ jsonrpc: '2.0', id: msg.id, result: { capabilities: {} } }));
            });
          } else if (msg.method === 'textDocument/didOpen') {
            const uri = msg.params.textDocument.uri;
            queueMicrotask(() => {
              proc.stdout.emit('data', encodeLspMessage({
                jsonrpc: '2.0',
                method: 'textDocument/publishDiagnostics',
                params: {
                  uri,
                  version: msg.params.textDocument.version,
                  diagnostics: [
                    { severity: 1, range: { start: { line: 0, character: 6 }, end: { line: 0, character: 9 } }, source: 'ts', message: 'Old Edit 1 type error' },
                  ],
                },
              }));
            });
          } else if (msg.method === 'textDocument/didChange') {
            const uri = msg.params.textDocument.uri;
            const ver = msg.params.textDocument.version;
            // Delay Edit 2 diagnostics past both initial and repeated waitFresh post-edit budgets
            const t = setTimeout(() => {
              proc.stdout.emit('data', encodeLspMessage({
                jsonrpc: '2.0',
                method: 'textDocument/publishDiagnostics',
                params: { uri, version: ver, diagnostics: [] },
              }));
            }, 220);
            timers.push(t);
          }
        }
        return true;
      };
      activeProc = proc;
      return proc;
    },
  });

  try {
    const file = path.join(ws, 'app.ts');
    const edit1 = 'const x: number = "bad";\n';
    const edit2 = 'const x: number = 42;\n';
    fs.writeFileSync(file, edit1, 'utf8');

    // Edit 1 caches 1 live error
    const res1 = await mgr.checkFileDiagnostics(ws, 'app.ts', edit1, { timeoutMs: 250, waitFresh: true });
    assert.equal(res1.errorCount, 1);
    assert.match(res1.formattedAlert, /Old Edit 1 type error/);
    assert.equal(mgr.getCachedDiagnosticsForWorkspace(ws).length, 1);

    // Edit 2 fixes the error, but LSP takes 220ms (> 40ms budget)
    fs.writeFileSync(file, edit2, 'utf8');
    const res2 = await mgr.checkFileDiagnostics(ws, 'app.ts', edit2, { timeoutMs: 40 });
    assert.equal(res2.errorCount, 0, 'Timed-out didChange must NOT return stale Edit 1 errorCount');
    assert.deepEqual(res2.diagnostics, [], 'Timed-out didChange must NOT return stale Edit 1 diagnostics');
    assert.equal(res2.formattedAlert, '', 'Timed-out didChange must NOT emit stale formattedAlert');
    assert.equal(res2.stale, true, 'Timed-out didChange should report stale:true');

    // Repeated call for same Edit 2 text with waitFresh:true before server publishes must preserve stale:true
    const res2Repeat = await mgr.checkFileDiagnostics(ws, 'app.ts', edit2, { timeoutMs: 30, waitFresh: true });
    assert.equal(res2Repeat.errorCount, 0);
    assert.deepEqual(res2Repeat.diagnostics, []);
    assert.equal(res2Repeat.formattedAlert, '');
    assert.equal(res2Repeat.stale, true, 'Repeated waitFresh:true timeout on already-stale doc must keep stale:true');

    // While diagnosticsReceived === false after didChange, workspace cache & status must skip stale errors
    assert.deepEqual(mgr.getCachedDiagnosticsForWorkspace(ws), []);
    assert.equal(mgr.getStatusSnapshot(ws).diagnosticsErrorCount, 0);

    // A delayed publishDiagnostics tagged with superseded version 1 must be ignored
    const session = Array.from(mgr.sessions.values())[0];
    const docEntry = Array.from(session.openDocs.values())[0];
    activeProc.stdout.emit('data', encodeLspMessage({
      jsonrpc: '2.0',
      method: 'textDocument/publishDiagnostics',
      params: {
        uri: docEntry.uri,
        version: 1,
        diagnostics: [{ severity: 1, range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } }, message: 'Out-of-order v1 error' }],
      },
    }));
    assert.deepEqual(mgr.getCachedDiagnosticsForWorkspace(ws), [], 'Superseded version diagnostics must be ignored');

    // Once Edit 2 fresh [] arrives, stale flag clears
    await new Promise((r) => setTimeout(r, 220));
    const res3 = await mgr.checkFileDiagnostics(ws, 'app.ts', edit2, { timeoutMs: 50 });
    assert.equal(res3.errorCount, 0);
    assert.equal(res3.stale, undefined);
  } finally {
    for (const t of timers) clearTimeout(t);
    await mgr.shutdownAll();
  }
});

test('AUD-327: _formatDiagnosticsList sorts errors before slicing to 25 and normalizes omitted severity consistently', async () => {
  const ws = makeTempDir('amr-w06-aud327-');
  const rawDiags = [];
  // 28 warnings/hints before 2 fatal errors
  for (let i = 0; i < 28; i++) {
    rawDiags.push({
      severity: i % 2 === 0 ? 2 : 4,
      range: { start: { line: i, character: 0 }, end: { line: i, character: 3 } },
      source: 'ts',
      message: `Unused local var_${i}`,
    });
  }
  rawDiags.push({
    severity: 1,
    range: { start: { line: 40, character: 4 }, end: { line: 40, character: 10 } },
    source: 'ts',
    message: 'Fatal type mismatch on line 41',
  });
  // Omitted optional LSP severity -> must normalize to severity:1 & severityLabel:'error'
  rawDiags.push({
    range: { start: { line: 45, character: 2 }, end: { line: 45, character: 8 } },
    source: 'ts',
    message: 'Omitted severity fatal error on line 46',
  });

  const mgr = new LspBridgeManager({
    serverCmdOverride: { tsserver: { serverName: 'mock-ts', command: 'mock-ts', args: [] } },
    spawnFn: () => {
      const proc = new EventEmitter();
      proc.killed = false;
      proc.stdout = new EventEmitter();
      proc.stderr = new EventEmitter();
      proc.stdin = new EventEmitter();
      proc.stdin.destroyed = false;
      proc.stdin.destroy = () => { proc.stdin.destroyed = true; };
      proc.stdout.destroy = () => {};
      proc.stderr.destroy = () => {};
      proc.kill = () => { proc.killed = true; proc.emit('exit', 0); };
      proc.unref = () => {};
      proc.stdin.write = (chunk) => {
        const dec = new LspFrameDecoder();
        for (const msg of dec.push(chunk)) {
          if (msg.method === 'initialize') {
            queueMicrotask(() => {
              proc.stdout.emit('data', encodeLspMessage({ jsonrpc: '2.0', id: msg.id, result: { capabilities: {} } }));
            });
          } else if (msg.method === 'textDocument/didOpen') {
            const uri = msg.params.textDocument.uri;
            queueMicrotask(() => {
              proc.stdout.emit('data', encodeLspMessage({
                jsonrpc: '2.0',
                method: 'textDocument/publishDiagnostics',
                params: { uri, diagnostics: rawDiags },
              }));
            });
          }
        }
        return true;
      };
      return proc;
    },
  });

  try {
    const file = path.join(ws, 'many.ts');
    fs.writeFileSync(file, 'export const a = 1;\n', 'utf8');
    const res = await mgr.checkFileDiagnostics(ws, 'many.ts', 'export const a = 1;\n', { timeoutMs: 250, waitFresh: true });
    assert.equal(res.diagnostics.length, 25);
    assert.equal(res.errorCount, 2, 'Both errors after 28 warnings must survive severity-first truncation');
    assert.equal(res.diagnostics[0].severity, 1);
    assert.equal(res.diagnostics[0].severityLabel, 'error');
    assert.equal(res.diagnostics[1].severity, 1);
    assert.equal(res.diagnostics[1].severityLabel, 'error', 'Omitted severity must be labeled error, not info');
    assert.match(res.formattedAlert, /Fatal type mismatch on line 41/);
    assert.match(res.formattedAlert, /Omitted severity fatal error on line 46/);

    // BackgroundSentinel cache & getStatusSnapshot must agree on both errors
    const cached = mgr.getCachedDiagnosticsForWorkspace(ws);
    assert.equal(cached.length, 2);
    const snap = mgr.getStatusSnapshot(ws);
    assert.equal(snap.diagnosticsErrorCount, 2);
  } finally {
    await mgr.shutdownAll();
  }
});
