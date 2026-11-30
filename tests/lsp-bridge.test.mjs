import { registerSuiteLifecycle } from './helpers/router-test-env.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

registerSuiteLifecycle(test);

import {
  LspBridgeManager,
  LspFrameDecoder,
  applyWorkspaceEditToText,
  detectLanguageForFile,
  encodeLspMessage,
  lspBridge,
} from '../core/lsp-bridge.mjs';
import { MCP_TOOLS, dispatchIpcRoute, executeMcpTool } from '../core/ram-memory-mcp.mjs';
import { RamMemoryEngine } from '../core/ram-memory-engine.mjs';
import { formatLspDiagnosticsHint } from '../core/auto-verifier.mjs';

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeMockLspServerScript(dirPath, { logPath = '' } = {}) {
  const scriptPath = path.join(dirPath, 'mock-lsp-server.mjs');
  const scriptSrc = `
import fs from 'node:fs';
import { pathToFileURL } from 'node:url';

const LOG_PATH = ${JSON.stringify(logPath || '')};
let buf = Buffer.alloc(0);
const docs = new Map();

function logMethod(method) {
  if (!LOG_PATH) return;
  try { fs.appendFileSync(LOG_PATH, method + '\\n', 'utf8'); } catch {}
}

function send(msg) {
  const body = Buffer.from(JSON.stringify(msg), 'utf8');
  const head = Buffer.from('Content-Length: ' + body.length + '\\r\\n\\r\\n', 'ascii');
  process.stdout.write(Buffer.concat([head, body]));
}

function sendChunked(msg) {
  const pkt = Buffer.concat([
    Buffer.from('Content-Length: ', 'ascii'),
    (() => {
      const body = Buffer.from(JSON.stringify(msg), 'utf8');
      return Buffer.concat([Buffer.from(String(body.length) + '\\r\\n\\r\\n', 'ascii'), body]);
    })(),
  ]);
  const mid = Math.floor(pkt.length / 2);
  process.stdout.write(pkt.subarray(0, mid));
  setTimeout(() => process.stdout.write(pkt.subarray(mid)), 4);
}

function handle(msg) {
  if (msg.method === 'initialize') {
    return send({ jsonrpc: '2.0', id: msg.id, result: { capabilities: { textDocumentSync: 1, hoverProvider: true, referencesProvider: true, codeActionProvider: true } } });
  }
  if (msg.method === 'shutdown') {
    logMethod('shutdown');
    return send({ jsonrpc: '2.0', id: msg.id, result: null });
  }
  if (msg.method === 'exit') {
    logMethod('exit');
    process.exit(0);
  }
  if (msg.method === 'textDocument/didOpen') {
    const td = msg.params.textDocument;
    docs.set(td.uri, td.text || '');
    const diags = td.text.includes('BAD_TYPE')
      ? [{ severity: 1, range: { start: { line: 1, character: 6 }, end: { line: 1, character: 14 } }, source: 'ts', code: 2322, message: "Type 'string' is not assignable to type 'number'." }]
      : [];
    return sendChunked({ jsonrpc: '2.0', method: 'textDocument/publishDiagnostics', params: { uri: td.uri, diagnostics: diags } });
  }
  if (msg.method === 'textDocument/didChange') {
    const uri = msg.params.textDocument.uri;
    const text = msg.params.contentChanges?.[0]?.text || '';
    docs.set(uri, text);
    const diags = text.includes('BAD_TYPE')
      ? [{ severity: 1, range: { start: { line: 0, character: 2 }, end: { line: 0, character: 10 } }, source: 'ts', code: 2322, message: "Type 'string' is not assignable to type 'number'." }]
      : [];
    return send({ jsonrpc: '2.0', method: 'textDocument/publishDiagnostics', params: { uri, diagnostics: diags } });
  }
  if (msg.method === 'textDocument/references') {
    const uri = msg.params.textDocument.uri;
    return send({
      jsonrpc: '2.0',
      id: msg.id,
      result: [
        { uri, range: { start: { line: 0, character: 16 }, end: { line: 0, character: 25 } } },
        { uri, range: { start: { line: 3, character: 2 }, end: { line: 3, character: 11 } } },
      ],
    });
  }
  if (msg.method === 'textDocument/definition') {
    const uri = msg.params.textDocument.uri;
    return send({ jsonrpc: '2.0', id: msg.id, result: { uri, range: { start: { line: 0, character: 16 }, end: { line: 0, character: 25 } } } });
  }
  if (msg.method === 'textDocument/hover') {
    return send({ jsonrpc: '2.0', id: msg.id, result: { contents: { kind: 'markdown', value: 'function calcTotal(x: number): number' } } });
  }
  if (msg.method === 'textDocument/codeAction') {
    const uri = msg.params.textDocument.uri;
    return send({
      jsonrpc: '2.0',
      id: msg.id,
      result: [
        {
          title: 'Add missing import',
          kind: 'quickfix',
          edit: {
            changes: {
              [uri]: [
                { range: { start: { line: 0, character: 0 }, end: { line: 0, character: 0 } }, newText: "import { helper } from './helper';\\n" },
              ],
            },
          },
        },
      ],
    });
  }
}

process.stdin.on('data', (chunk) => {
  buf = Buffer.concat([buf, chunk]);
  while (true) {
    const sep = buf.indexOf('\\r\\n\\r\\n');
    if (sep === -1) break;
    const header = buf.subarray(0, sep).toString('ascii');
    const m = /content-length:\\s*(\\d+)/i.exec(header);
    const start = sep + 4;
    if (!m) { buf = buf.subarray(start); continue; }
    const len = Number(m[1]);
    if (buf.length < start + len) break;
    const body = buf.subarray(start, start + len).toString('utf8');
    buf = buf.subarray(start + len);
    try { handle(JSON.parse(body)); } catch {}
  }
});
`;
  fs.writeFileSync(scriptPath, scriptSrc, 'utf8');
  return scriptPath;
}

test('1. LspFrameDecoder handles multi-byte UTF-8, split chunks, and coalesced frames', () => {
  const decoder = new LspFrameDecoder();
  const msg1 = { jsonrpc: '2.0', id: 1, result: { label: 'Привет мир 🚀' } };
  const msg2 = { jsonrpc: '2.0', method: 'ping', params: { ok: true } };
  const combined = Buffer.concat([encodeLspMessage(msg1), encodeLspMessage(msg2)]);

  const partA = combined.subarray(0, 22);
  const partB = combined.subarray(22, 47);
  const partC = combined.subarray(47);

  assert.deepEqual(decoder.push(partA), []);
  const outB = decoder.push(partB);
  const outC = decoder.push(partC);
  const all = [...outB, ...outC];

  assert.equal(all.length, 2);
  assert.equal(all[0].result.label, 'Привет мир 🚀');
  assert.equal(all[1].method, 'ping');
});

test('2. LspBridgeManager live stdio diagnostics, references/hover, code actions & graceful unavailable fallback', async () => {
  const tmpWs = makeTempDir('amr-lsp-bridge-');
  const logPath = path.join(tmpWs, 'lsp-methods.log');
  const scriptPath = writeMockLspServerScript(tmpWs, { logPath });
  const manager = new LspBridgeManager({
    idleUnloadMs: 60_000,
    serverCmdOverride: {
      tsserver: {
        serverName: 'mock-tsserver',
        command: process.execPath,
        args: [scriptPath],
      },
    },
  });

  try {
    const targetFile = path.join(tmpWs, 'app.ts');
    const badText = 'export function calcTotal(x: number) {\n  const BAD_TYPE: number = "oops";\n  return x;\n}\n';
    fs.writeFileSync(targetFile, badText, 'utf8');

    const diagRes = await manager.checkFileDiagnostics(tmpWs, 'app.ts', badText, { timeoutMs: 3000, waitFresh: true });
    assert.equal(diagRes.ok, true);
    assert.equal(diagRes.available, true);
    assert.equal(diagRes.errorCount, 1);
    assert.match(diagRes.formattedAlert, /L2:7/);
    assert.match(formatLspDiagnosticsHint('app.ts', diagRes), /^🧬 \[LSP Type Check\]/);

    // Subsequent clean edit updates diagnostics to 0 errors
    const cleanText = 'export function calcTotal(x: number) {\n  return x * 2;\n}\n';
    const cleanRes = await manager.checkFileDiagnostics(tmpWs, 'app.ts', cleanText, { timeoutMs: 2000, waitFresh: true });
    assert.equal(cleanRes.ok, true);
    assert.equal(cleanRes.errorCount, 0);

    // References + Definition + Hover
    const refRes = await manager.queryReferencesAndHover(tmpWs, 'app.ts', 0, 16, { timeoutMs: 2000 });
    assert.equal(refRes.ok, true);
    assert.equal(refRes.references.length, 2);
    assert.equal(refRes.definitions.length, 1);
    assert.match(refRes.hover, /calcTotal\(x: number\): number/);

    // Code Actions + applyWorkspaceEditToText
    const actRes = await manager.requestFastCodeActions(tmpWs, 'app.ts', {
      contentText: cleanText,
      apply: true,
      timeoutMs: 2000,
    });
    assert.equal(actRes.ok, true);
    assert.equal(actRes.actions.length, 1);
    assert.match(actRes.appliedText, /^import \{ helper \} from '\.\/helper';/);

    // Unavailable language server returns clean non-throwing fallback
    const missingMgr = new LspBridgeManager({
      serverCmdOverride: () => ({ available: false }),
    });
    const missRes = await missingMgr.checkFileDiagnostics(tmpWs, 'app.ts', cleanText, { timeoutMs: 100 });
    assert.equal(missRes.available, false);
    assert.deepEqual(missRes.diagnostics, []);
    await missingMgr.shutdownAll();

    // Pure helpers tolerate null / unknown extensions safely
    assert.equal(detectLanguageForFile(null), null);
    assert.equal(applyWorkspaceEditToText('abc', null).ok, false);

    await manager.shutdownAll();
    const methodsLog = fs.existsSync(logPath) ? fs.readFileSync(logPath, 'utf8') : '';
    assert.match(methodsLog, /^shutdown$/m, 'LSP session must send JSON-RPC shutdown');
    assert.match(methodsLog, /^exit$/m, 'LSP session must send JSON-RPC exit');
  } finally {
    await manager.shutdownAll();
    try { fs.rmSync(tmpWs, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); } catch {}
  }
});

test('3. MCP tools registration, executeMcpTool & IPC /ipc/lsp-diagnostics and /hook/post-edit integration', async () => {
  for (const toolName of ['lsp_diagnostics', 'lsp_references', 'lsp_code_actions']) {
    const def = MCP_TOOLS.find((t) => t.name === toolName);
    assert.ok(def, `MCP_TOOLS must register ${toolName}`);
    assert.ok(def.annotations && typeof def.annotations.title === 'string');
  }

  const tmpWs = makeTempDir('amr-lsp-mcp-');
  const engine = new RamMemoryEngine({ budgetMb: 64, startWatcher: false, sqliteKnowledgeEnabled: false });
  const logPath = path.join(tmpWs, 'lsp-methods.log');
  const scriptPath = writeMockLspServerScript(tmpWs, { logPath });
  const override = {
    tsserver: {
      serverName: 'mock-tsserver',
      command: process.execPath,
      args: [scriptPath],
    },
  };
  const isoSettings = { enabled: true, lspBridgeEnabled: true };

  try {
    fs.writeFileSync(path.join(tmpWs, 'mod.ts'), 'const BAD_TYPE = 1;\n', 'utf8');

    const diagArgs = { workspaceRoot: tmpWs, filePath: 'mod.ts', timeoutMs: 3000 };
    const diagSchemaKeys = Object.keys(MCP_TOOLS.find((t) => t.name === 'lsp_diagnostics')?.inputSchema?.properties || {});
    for (const k of Object.keys(diagArgs)) {
      assert.ok(diagSchemaKeys.includes(k), `lsp_diagnostics arg "${k}" must exist in inputSchema`);
    }

    const mcpDiag = await executeMcpTool(
      'lsp_diagnostics',
      diagArgs,
      { engine, lspServerCmdOverride: override, settings: isoSettings }
    );
    assert.equal(mcpDiag.isError, false);
    const parsedDiag = JSON.parse(mcpDiag.text);
    assert.equal(parsedDiag.errorCount, 1);

    const refArgs = { workspaceRoot: tmpWs, filePath: 'mod.ts', line: 1, character: 6, timeoutMs: 2000 };
    const refSchemaKeys = Object.keys(MCP_TOOLS.find((t) => t.name === 'lsp_references')?.inputSchema?.properties || {});
    for (const k of Object.keys(refArgs)) {
      assert.ok(refSchemaKeys.includes(k), `lsp_references arg "${k}" must exist in inputSchema`);
    }

    const mcpRefs = await executeMcpTool(
      'lsp_references',
      refArgs,
      { engine, lspServerCmdOverride: override, settings: isoSettings }
    );
    assert.equal(mcpRefs.isError, false);
    const parsedRefs = JSON.parse(mcpRefs.text);
    assert.equal(parsedRefs.references.length, 2);

    const actionsArgs = { workspaceRoot: tmpWs, filePath: 'mod.ts', apply: false, timeoutMs: 2000 };
    const actionsSchemaKeys = Object.keys(MCP_TOOLS.find((t) => t.name === 'lsp_code_actions')?.inputSchema?.properties || {});
    for (const k of Object.keys(actionsArgs)) {
      assert.ok(actionsSchemaKeys.includes(k), `lsp_code_actions arg "${k}" must exist in inputSchema`);
    }
    const mcpActions = await executeMcpTool(
      'lsp_code_actions',
      actionsArgs,
      { engine, lspServerCmdOverride: override, settings: isoSettings }
    );
    assert.equal(mcpActions.isError, false);
    const parsedActions = JSON.parse(mcpActions.text);
    assert.equal(parsedActions.available, true);

    await engine.warmWorkspaceAsync(tmpWs, { startWatcher: false });
    const postEditRes = await dispatchIpcRoute(
      'POST',
      '/hook/post-edit',
      { wsPath: tmpWs, filePath: 'mod.ts' },
      { engine, lspServerCmdOverride: override, settings: isoSettings }
    );
    assert.equal(postEditRes.status, 200);
    assert.equal(postEditRes.body.ok, true);
    assert.equal(postEditRes.body.updated, true);
    assert.ok(Array.isArray(postEditRes.body.lspDiagnostics));

    const tCached = performance.now();
    const ipcRes = await dispatchIpcRoute(
      'POST',
      '/ipc/lsp-diagnostics',
      { wsPath: tmpWs, filePath: 'mod.ts', timeoutMs: 1200, waitFresh: true },
      { engine, lspServerCmdOverride: override, settings: isoSettings }
    );
    const cachedElapsedMs = performance.now() - tCached;
    assert.equal(ipcRes.status, 200);
    assert.equal(ipcRes.body.errorCount, 1);
    assert.ok(cachedElapsedMs < 900, `Unchanged waitFresh query must not stall 1200ms (took ${cachedElapsedMs.toFixed(1)}ms)`);

    fs.writeFileSync(path.join(tmpWs, 'mod.ts'), 'const OK_TYPE = 1;\n', 'utf8');
    const ipcFresh = await dispatchIpcRoute(
      'POST',
      '/ipc/lsp-diagnostics',
      { wsPath: tmpWs, filePath: 'mod.ts', timeoutMs: 2000, waitFresh: true },
      { engine, lspServerCmdOverride: override, settings: isoSettings }
    );
    assert.equal(ipcFresh.status, 200);
    assert.equal(ipcFresh.body.errorCount, 0);

    await lspBridge.shutdownAll();
    const methodsLog = fs.existsSync(logPath) ? fs.readFileSync(logPath, 'utf8') : '';
    assert.match(methodsLog, /^shutdown$/m, 'Shared lspBridge must send JSON-RPC shutdown');
    assert.match(methodsLog, /^exit$/m, 'Shared lspBridge must send JSON-RPC exit');
  } finally {
    try { engine.close(); } catch {}
    await lspBridge.shutdownAll();
    try { fs.rmSync(tmpWs, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); } catch {}
  }
});

test('4. AUD-256 regression: async EPIPE/ENOENT stream and proc errors during write and after _terminateProc never crash host', async () => {
  const tmpWs = makeTempDir('amr-lsp-epipe-');
  const spawnedProcs = [];
  const spawnMock = () => {
    const proc = new EventEmitter();
    const stdin = new EventEmitter();
    const stdout = new EventEmitter();
    const stderr = new EventEmitter();
    stdin.destroyed = false;
    stdin.write = (buf) => {
      const text = Buffer.isBuffer(buf) ? buf.toString('utf8') : String(buf);
      const sep = text.indexOf('\r\n\r\n');
      if (sep !== -1) {
        const msg = JSON.parse(text.slice(sep + 4));
        if (msg.method === 'initialize') {
          queueMicrotask(() => {
            stdout.emit('data', encodeLspMessage({ jsonrpc: '2.0', id: msg.id, result: { capabilities: {} } }));
          });
        } else if (msg.method === 'textDocument/didOpen') {
          queueMicrotask(() => {
            const err = new Error('write EPIPE');
            err.code = 'EPIPE';
            stdin.emit('error', err);
            stdout.emit('error', new Error('stdout ECONNRESET'));
            stderr.emit('error', new Error('stderr EPIPE'));
          });
        }
      }
      return true;
    };
    stdin.destroy = () => { stdin.destroyed = true; };
    stdout.destroy = () => {};
    stderr.destroy = () => {};
    proc.stdin = stdin;
    proc.stdout = stdout;
    proc.stderr = stderr;
    proc.killed = false;
    proc.kill = () => { proc.killed = true; };
    spawnedProcs.push(proc);
    return proc;
  };

  const mgr = new LspBridgeManager({
    spawnFn: spawnMock,
    serverCmdOverride: { tsserver: { serverName: 'mock-ts', command: 'mock-ts', args: [] } },
  });

  try {
    fs.writeFileSync(path.join(tmpWs, 'app.ts'), 'export const x = 1;\n', 'utf8');
    await mgr.checkFileDiagnostics(tmpWs, 'app.ts', 'export const x = 1;\n', { timeoutMs: 50 });
    assert.equal(spawnedProcs.length, 1);

    await mgr.shutdownAll();
    const p = spawnedProcs[0];
    assert.doesNotThrow(() => {
      const enoent = new Error('spawn ENOENT');
      enoent.code = 'ENOENT';
      p.emit('error', enoent);
      p.stdin.emit('error', new Error('late EPIPE'));
      p.stdout.emit('error', new Error('late stdout error'));
      p.stderr.emit('error', new Error('late stderr error'));
    });
  } finally {
    await mgr.shutdownAll();
    fs.rmSync(tmpWs, { recursive: true, force: true });
  }
});

test('5. AUD-253/254/255/257 regressions: waiter cleanup on timeout, shutdown/exit frames, crash reset, and %3A URI normalization', async () => {
  const tmpWs = makeTempDir('amr-lsp-2c-');
  const receivedMethods = [];
  let spawnCount = 0;
  let activeProc = null;

  const spawnMock = () => {
    spawnCount += 1;
    const proc = new EventEmitter();
    const stdin = new EventEmitter();
    const stdout = new EventEmitter();
    const stderr = new EventEmitter();
    stdin.destroyed = false;
    stdin.write = (buf) => {
      const text = Buffer.isBuffer(buf) ? buf.toString('utf8') : String(buf);
      const sep = text.indexOf('\r\n\r\n');
      if (sep !== -1) {
        const msg = JSON.parse(text.slice(sep + 4));
        receivedMethods.push(msg.method);
        if (msg.method === 'initialize') {
          queueMicrotask(() => {
            stdout.emit('data', encodeLspMessage({ jsonrpc: '2.0', id: msg.id, result: { capabilities: {} } }));
          });
        } else if (msg.method === 'textDocument/didOpen') {
          const rawUri = String(msg.params?.textDocument?.uri || '');
          // AUD-257: simulate vscode-uri emitting lowercase percent-encoded drive colon (file:///c%3A/...)
          const pctUri = rawUri.replace(/^file:\/\/\/([A-Za-z]):/, (_, d) => `file:///${d.toLowerCase()}%3A`);
          if (String(msg.params?.textDocument?.text || '').includes('WITH_DIAG')) {
            queueMicrotask(() => {
              stdout.emit('data', encodeLspMessage({
                jsonrpc: '2.0',
                method: 'textDocument/publishDiagnostics',
                params: { uri: pctUri, diagnostics: [{ severity: 1, range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } }, message: 'err' }] },
              }));
            });
          }
        } else if (msg.method === 'shutdown') {
          queueMicrotask(() => {
            stdout.emit('data', encodeLspMessage({ jsonrpc: '2.0', id: msg.id, result: null }));
          });
        } else if (msg.method === 'exit') {
          queueMicrotask(() => {
            proc.emit('exit', 0);
          });
        }
      }
      return true;
    };
    stdin.destroy = () => { stdin.destroyed = true; };
    stdout.destroy = () => {};
    stderr.destroy = () => {};
    proc.stdin = stdin;
    proc.stdout = stdout;
    proc.stderr = stderr;
    proc.killed = false;
    proc.kill = () => { proc.killed = true; proc.emit('exit', 0); };
    activeProc = proc;
    return proc;
  };

  const mgr = new LspBridgeManager({
    spawnFn: spawnMock,
    serverCmdOverride: { tsserver: { serverName: 'mock-ts', command: 'mock-ts', args: [] } },
  });

  try {
    // AUD-257: applyWorkspaceEditToText matches file:///c%3A/... with file:///C:/...
    const editRes = applyWorkspaceEditToText(
      'const x = 1;\n',
      { changes: { 'file:///c%3A/repo/app.ts': [{ range: { start: { line: 0, character: 6 }, end: { line: 0, character: 7 } }, newText: 'y' }] } },
      'file:///C:/repo/app.ts'
    );
    assert.equal(editRes.ok, true);
    assert.equal(editRes.text, 'const y = 1;\n');

    // AUD-257: publishDiagnostics with %3A resolves checkFileDiagnostics
    const fileA = path.join(tmpWs, 'app.ts');
    fs.writeFileSync(fileA, 'const WITH_DIAG = 1;\n', 'utf8');
    const diagRes = await mgr.checkFileDiagnostics(tmpWs, 'app.ts', 'const WITH_DIAG = 1;\n', { timeoutMs: 200, waitFresh: true });
    assert.equal(diagRes.errorCount, 1);

    // AUD-253: waitForDiagnostics timeout removes waiter from session.diagWaiters
    const fileB = path.join(tmpWs, 'silent.ts');
    fs.writeFileSync(fileB, 'const SILENT = 1;\n', 'utf8');
    await mgr.checkFileDiagnostics(tmpWs, 'silent.ts', 'const SILENT = 1;\n', { timeoutMs: 30, waitFresh: true });
    const session = Array.from(mgr.sessions.values())[0];
    assert.equal(session.diagWaiters.size, 0);

    // AUD-255: unexpected process exit clears openDocs and resets decoder buffer, then re-opens on next call
    session.decoder.push(Buffer.from('Content-Length: 999\r\n\r\npartial'));
    assert.ok(session.decoder.buffer.length > 0);
    activeProc.emit('exit', 1);
    assert.equal(session.openDocs.size, 0);
    assert.equal(session.decoder.buffer.length, 0);

    const openCountBefore = receivedMethods.filter((m) => m === 'textDocument/didOpen').length;
    await mgr.checkFileDiagnostics(tmpWs, 'silent.ts', 'const SILENT = 1;\n', { timeoutMs: 30, waitFresh: false });
    const openCountAfter = receivedMethods.filter((m) => m === 'textDocument/didOpen').length;
    assert.equal(openCountAfter, openCountBefore + 1);
    assert.equal(spawnCount, 2);

    // AUD-254: shutdown sends LSP shutdown and exit frames
    await mgr.shutdownAll();
    assert.ok(receivedMethods.includes('shutdown'));
    assert.ok(receivedMethods.includes('exit'));
  } finally {
    await mgr.shutdownAll();
    fs.rmSync(tmpWs, { recursive: true, force: true });
  }
});

test('AUD-166, AUD-167, SEAM-006, AUD-168, AUD-169: .cmd relative resolution, workspace boundaries, concurrent shutdown & all-rejected queryReferencesAndHover', async () => {
  const { resolveCmdWrapperToNodeScript, LspBridgeManager } = await import('../core/lsp-bridge.mjs');
  const tmpRoot = makeTempDir('amr-lsp-2a3-');
  const wsDir = path.join(tmpRoot, 'ws');
  fs.mkdirSync(path.join(wsDir, 'node_modules', 'pkg', 'bin'), { recursive: true });
  fs.writeFileSync(path.join(wsDir, '.agentignore'), 'secret.ts\n', 'utf8');
  fs.writeFileSync(path.join(wsDir, 'secret.ts'), 'export const s = 1;\n', 'utf8');
  fs.writeFileSync(path.join(wsDir, 'app.ts'), 'export const a = 1;\n', 'utf8');
  const outsideTs = path.join(tmpRoot, 'outside.ts');
  fs.writeFileSync(outsideTs, 'export const outSecret = 99;\n', 'utf8');

  try {
    // AUD-166: .cmd wrapper resolves relative %dp0%\node_modules\... from shim directory, not drive root
    const targetCli = path.join(wsDir, 'node_modules', 'pkg', 'bin', 'cli.mjs');
    fs.writeFileSync(targetCli, 'console.log("ok");\n', 'utf8');
    const shimCmd = path.join(wsDir, 'mock-lsp.cmd');
    fs.writeFileSync(shimCmd, '@ECHO off\r\n"%dp0%\\node_modules\\pkg\\bin\\cli.mjs" %*\r\n', 'utf8');
    assert.equal(
      path.resolve(resolveCmdWrapperToNodeScript(shimCmd)).toLowerCase(),
      path.resolve(targetCli).toLowerCase()
    );

    // AUD-167 & SEAM-006: block traversal, outside absolute paths, and .agentignore
    const mgr = new LspBridgeManager({
      serverCmdOverride: { tsserver: { serverName: 'mock-ts', command: 'mock-ts', args: [] } },
      spawnFn: () => {
        throw new Error('spawn must NOT be called for blocked targets');
      },
    });
    const dOut = await mgr.checkFileDiagnostics(wsDir, '../outside.ts');
    assert.equal(dOut.ok, false);
    assert.equal(dOut.blocked, true);
    const rIgnore = await mgr.queryReferencesAndHover(wsDir, 'secret.ts', 1, 0);
    assert.equal(rIgnore.ok, false);
    assert.equal(rIgnore.blocked, true);
    const cOut = await mgr.requestFastCodeActions(wsDir, outsideTs, { apply: true });
    assert.equal(cOut.ok, false);
    assert.equal(cOut.blocked, true);
    assert.equal(cOut.appliedText, '');

    // AUD-168 & AUD-169: concurrent shutdown() awaits termination & all-rejected queryReferencesAndHover returns ok:false
    let exitEmitted = false;
    const mgrLive = new LspBridgeManager({
      serverCmdOverride: { tsserver: { serverName: 'mock-ts', command: 'mock-ts', args: [] } },
      spawnFn: () => {
        const proc = new EventEmitter();
        proc.killed = false;
        proc.stdin = {
          destroyed: false,
          write: (chunk) => {
            const text = String(chunk || '');
            for (const line of text.split(/\r?\n/)) {
              if (!line.startsWith('{')) continue;
              const msg = JSON.parse(line);
              if (msg.method === 'initialize') {
                const body = JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { capabilities: {} } });
                proc.stdout.emit('data', Buffer.from(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`));
              } else if (
                msg.method === 'textDocument/references' ||
                msg.method === 'textDocument/definition' ||
                msg.method === 'textDocument/hover'
              ) {
                const body = JSON.stringify({ jsonrpc: '2.0', id: msg.id, error: { code: -32603, message: 'boom' } });
                proc.stdout.emit('data', Buffer.from(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`));
              } else if (msg.method === 'shutdown') {
                const body = JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: null });
                proc.stdout.emit('data', Buffer.from(`Content-Length: ${Buffer.byteLength(body)}\r\n\r\n${body}`));
                setTimeout(() => {
                  exitEmitted = true;
                  proc.killed = true;
                  proc.emit('exit', 0);
                }, 40);
              }
            }
            return true;
          },
          destroy() {},
        };
        proc.stdout = new EventEmitter();
        proc.stderr = new EventEmitter();
        proc.kill = () => {
          exitEmitted = true;
          proc.killed = true;
          proc.emit('exit', 0);
        };
        return proc;
      },
    });

    const refsFail = await mgrLive.queryReferencesAndHover(wsDir, 'app.ts', 1, 0, { timeoutMs: 200 });
    assert.equal(refsFail.ok, false, 'All 3 rejected LSP requests must return ok:false');

    const session = Array.from(mgrLive.sessions.values())[0];
    const p1 = session.shutdown();
    const p2 = session.shutdown();
    await Promise.all([p1, p2]);
    assert.equal(exitEmitted, true, 'Concurrent shutdown() must wait until process exit completes');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
