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
  resolveCmdWrapperToNodeScript,
  resolveLspServerCommand,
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

test('7. Phase 1A: npm 11 .cmd shim resolves to node + cli.mjs with shell:false and detects TS 7 native LSP', () => {
  const tmpRoot = makeTempDir('amr-lsp-p1a-cmd-');
  const wsDir = path.join(tmpRoot, 'ws');
  const binDir = path.join(tmpRoot, 'npm-global');
  const cliPath = path.join(binDir, 'node_modules', 'typescript-language-server', 'lib', 'cli.mjs');
  fs.mkdirSync(wsDir, { recursive: true });
  fs.mkdirSync(path.dirname(cliPath), { recursive: true });
  fs.writeFileSync(cliPath, 'console.log("ts-ls");\n', 'utf8');

  const npm11Shim = [
    '@ECHO off',
    'GOTO start',
    ':find_dp0',
    'SET dp0=%~dp0',
    'EXIT /b',
    ':start',
    'SETLOCAL',
    'CALL :find_dp0',
    'IF EXIST "%dp0%\\missing-first.js" echo ignore',
    'endLocal & goto #_undefined_# 2>NUL || title %COMSPEC% & "%_prog%"  "%dp0%\\node_modules\\typescript-language-server\\lib\\cli.mjs" %*',
  ].join('\r\n');
  const shimPath = path.join(binDir, 'typescript-language-server.cmd');
  fs.writeFileSync(shimPath, npm11Shim, 'utf8');

  const prevPath = process.env.PATH;
  const prevWinPath = process.env.Path;
  try {
    // Direct .cmd wrapper extraction skips missing first candidate and resolves real cli.mjs
    assert.equal(
      path.resolve(resolveCmdWrapperToNodeScript(shimPath)).toLowerCase(),
      path.resolve(cliPath).toLowerCase()
    );

    if (process.platform === 'win32') {
      process.env.PATH = binDir;
      process.env.Path = binDir;
      const resolvedTls = resolveLspServerCommand('tsserver', wsDir);
      assert.ok(resolvedTls, 'npm 11 typescript-language-server.cmd must resolve');
      assert.equal(resolvedTls.available, true);
      assert.equal(resolvedTls.serverName, 'typescript-language-server');
      assert.equal(resolvedTls.command, process.execPath);
      assert.equal(path.resolve(resolvedTls.args[0]).toLowerCase(), path.resolve(cliPath).toLowerCase());
      assert.equal(resolvedTls.args[1], '--stdio');
      assert.equal(resolvedTls.shell, false, 'npm 11 .cmd shim must resolve without shell:true');

      // Adding TS 7 native package (getExePath.js + platform tsc.exe, no tsserver.js) switches to native LSP with shell:false
      const tsPkg = path.join(binDir, 'node_modules', 'typescript');
      const platDir = path.join(tsPkg, 'node_modules', '@typescript', `typescript-${process.platform}-${process.arch}`, 'lib');
      fs.mkdirSync(path.join(tsPkg, 'lib'), { recursive: true });
      fs.mkdirSync(path.join(tsPkg, 'bin'), { recursive: true });
      fs.mkdirSync(platDir, { recursive: true });
      fs.writeFileSync(path.join(tsPkg, 'package.json'), '{"name":"typescript","version":"7.1.2"}\n', 'utf8');
      fs.writeFileSync(path.join(tsPkg, 'lib', 'getExePath.js'), 'export default () => "";\n', 'utf8');
      const nativeExe = path.join(platDir, 'tsc.exe');
      fs.writeFileSync(nativeExe, 'MZ', 'utf8');
      fs.writeFileSync(
        path.join(binDir, 'tsc.cmd'),
        '@ECHO off\r\n"%_prog%"  "%dp0%\\node_modules\\typescript\\bin\\tsc" %*\r\n',
        'utf8'
      );

      const resolvedTs7 = resolveLspServerCommand('tsserver', wsDir);
      assert.ok(resolvedTs7);
      assert.equal(resolvedTs7.serverName, 'typescript-native-lsp');
      assert.equal(path.resolve(resolvedTs7.command).toLowerCase(), path.resolve(nativeExe).toLowerCase());
      assert.deepEqual(resolvedTs7.args, ['--lsp', '--stdio']);
      assert.equal(resolvedTs7.shell, false);

      // When workspace has legacy node_modules/typescript/lib/tsserver.js, typescript-language-server stays preferred
      const legacyTsLib = path.join(wsDir, 'node_modules', 'typescript', 'lib');
      fs.mkdirSync(legacyTsLib, { recursive: true });
      fs.writeFileSync(path.join(legacyTsLib, 'tsserver.js'), '// legacy tsserver\n', 'utf8');
      const resolvedLegacy = resolveLspServerCommand('tsserver', wsDir);
      assert.equal(resolvedLegacy.serverName, 'typescript-language-server');
      assert.equal(resolvedLegacy.command, process.execPath);
      assert.equal(resolvedLegacy.shell, false);
    }
  } finally {
    if (prevPath === undefined) delete process.env.PATH;
    else process.env.PATH = prevPath;
    if (process.platform === 'win32') {
      if (prevWinPath === undefined) delete process.env.Path;
      else process.env.Path = prevWinPath;
    }
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('8. Phase 1A: adaptive coldStartTimeoutMs and warming:true across diagnostics, references, codeActions & MCP', async () => {
  const wsDir = makeTempDir('amr-lsp-p1a-cold-');
  const timers = [];
  const makeDelayedSpawn = ({ initDelayMs = 130, opDelayMs = 90, didChangeDelayMs = 220 } = {}) => () => {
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
          timers.push(setTimeout(() => {
            if (!proc.killed) proc.stdout.emit('data', encodeLspMessage({ jsonrpc: '2.0', id: msg.id, result: { capabilities: {} } }));
          }, initDelayMs));
        } else if (msg.method === 'textDocument/didOpen') {
          const uri = msg.params.textDocument.uri;
          timers.push(setTimeout(() => {
            if (!proc.killed) {
              proc.stdout.emit('data', encodeLspMessage({
                jsonrpc: '2.0',
                method: 'textDocument/publishDiagnostics',
                params: { uri, diagnostics: [{ severity: 1, range: { start: { line: 0, character: 0 }, end: { line: 0, character: 4 } }, source: 'ts', message: 'Cold diag err' }] },
              }));
            }
          }, opDelayMs));
        } else if (msg.method === 'textDocument/didChange') {
          const uri = msg.params.textDocument.uri;
          const ver = msg.params.textDocument.version;
          timers.push(setTimeout(() => {
            if (!proc.killed) {
              proc.stdout.emit('data', encodeLspMessage({
                jsonrpc: '2.0',
                method: 'textDocument/publishDiagnostics',
                params: { uri, version: ver, diagnostics: [] },
              }));
            }
          }, didChangeDelayMs));
        } else if (msg.method === 'textDocument/references' || msg.method === 'textDocument/definition') {
          const uri = msg.params.textDocument.uri;
          timers.push(setTimeout(() => {
            if (!proc.killed) proc.stdout.emit('data', encodeLspMessage({ jsonrpc: '2.0', id: msg.id, result: [{ uri, range: { start: { line: 0, character: 0 }, end: { line: 0, character: 3 } } }] }));
          }, opDelayMs));
        } else if (msg.method === 'textDocument/hover') {
          timers.push(setTimeout(() => {
            if (!proc.killed) proc.stdout.emit('data', encodeLspMessage({ jsonrpc: '2.0', id: msg.id, result: { contents: 'const coldOk: number' } }));
          }, opDelayMs));
        } else if (msg.method === 'textDocument/codeAction') {
          timers.push(setTimeout(() => {
            if (!proc.killed) proc.stdout.emit('data', encodeLspMessage({ jsonrpc: '2.0', id: msg.id, result: [{ title: 'Fix cold', kind: 'quickfix' }] }));
          }, opDelayMs));
        } else if (msg.method === 'shutdown') {
          proc.stdout.emit('data', encodeLspMessage({ jsonrpc: '2.0', id: msg.id, result: null }));
        } else if (msg.method === 'exit') {
          proc.killed = true;
          proc.emit('exit', 0);
        }
      }
      return true;
    };
    return proc;
  };

  fs.writeFileSync(path.join(wsDir, 'app.ts'), 'export const coldOk = 1;\n', 'utf8');
  const override = { tsserver: { serverName: 'slow-mock-ts', command: 'slow-mock-ts', args: [] } };
  const warmMgr = new LspBridgeManager({ serverCmdOverride: override, spawnFn: makeDelayedSpawn({ initDelayMs: 260 }) });
  const coldDiagMgr = new LspBridgeManager({ serverCmdOverride: override, spawnFn: makeDelayedSpawn({ initDelayMs: 130, opDelayMs: 90, didChangeDelayMs: 260 }) });
  const coldRefMgr = new LspBridgeManager({ serverCmdOverride: override, spawnFn: makeDelayedSpawn({ initDelayMs: 130, opDelayMs: 90 }) });
  const coldActMgr = new LspBridgeManager({ serverCmdOverride: override, spawnFn: makeDelayedSpawn({ initDelayMs: 130, opDelayMs: 90 }) });

  try {
    // 1. Strict short timeoutMs without coldStartTimeoutMs returns ok:true, available:true, warming:true on ALL 3 methods
    const wDiag = await warmMgr.checkFileDiagnostics(wsDir, 'app.ts', 'export const coldOk = 1;\n', { timeoutMs: 45 });
    assert.equal(wDiag.ok, true);
    assert.equal(wDiag.available, true);
    assert.equal(wDiag.warming, true);

    const wRef = await warmMgr.queryReferencesAndHover(wsDir, 'app.ts', 0, 13, { timeoutMs: 45 });
    assert.equal(wRef.ok, true);
    assert.equal(wRef.available, true);
    assert.equal(wRef.warming, true);

    const wAct = await warmMgr.requestFastCodeActions(wsDir, 'app.ts', { timeoutMs: 45 });
    assert.equal(wAct.ok, true);
    assert.equal(wAct.available, true);
    assert.equal(wAct.warming, true);

    // 2. Adaptive coldStartTimeoutMs succeeds on cold start despite tight warm timeoutMs:60, then enforces warm timeoutMs once initialized
    const dCold = await coldDiagMgr.checkFileDiagnostics(wsDir, 'app.ts', 'export const coldOk = 1;\n', {
      timeoutMs: 60,
      coldStartTimeoutMs: 900,
      waitFresh: true,
    });
    assert.equal(dCold.ok, true);
    assert.equal(dCold.warming, undefined);
    assert.equal(dCold.errorCount, 1);

    const tWarmStart = Date.now();
    const dWarmTight = await coldDiagMgr.checkFileDiagnostics(wsDir, 'app.ts', 'export const coldOk = 2;\n', {
      timeoutMs: 60,
      coldStartTimeoutMs: 900,
      waitFresh: true,
    });
    const warmElapsed = Date.now() - tWarmStart;
    assert.equal(dWarmTight.stale, true, 'Once warm, coldStartTimeoutMs must NOT extend wait beyond warm timeoutMs');
    assert.ok(warmElapsed < 220, `Warm diagnostics must respect 60ms budget (took ${warmElapsed}ms)`);

    const rCold = await coldRefMgr.queryReferencesAndHover(wsDir, 'app.ts', 0, 13, {
      timeoutMs: 60,
      coldStartTimeoutMs: 900,
    });
    assert.equal(rCold.ok, true);
    assert.equal(rCold.warming, undefined);
    assert.match(rCold.hover, /coldOk: number/);

    const aCold = await coldActMgr.requestFastCodeActions(wsDir, 'app.ts', {
      timeoutMs: 60,
      coldStartTimeoutMs: 900,
    });
    assert.equal(aCold.ok, true);
    assert.equal(aCold.warming, undefined);
    assert.equal(aCold.actions.length, 1);

    // 3. MCP lsp_* tools pass adaptive coldStartTimeoutMs:3500 when timeoutMs omitted & preserve warming:true JSON
    const seenOpts = [];
    const stubBridge = {
      checkFileDiagnostics: async (_ws, _f, _txt, opts) => {
        seenOpts.push(['diag', opts]);
        return { ok: true, available: true, warming: true, diagnostics: [], errorCount: 0, warningCount: 0, formattedAlert: '' };
      },
      queryReferencesAndHover: async (_ws, _f, _l, _c, opts) => {
        seenOpts.push(['ref', opts]);
        return { ok: true, available: true, warming: true, hover: '', definitions: [], references: [] };
      },
      requestFastCodeActions: async (_ws, _f, opts) => {
        seenOpts.push(['act', opts]);
        return { ok: true, available: true, warming: true, actions: [], appliedText: '' };
      },
    };
    const isoSettings = { enabled: false, lspBridgeEnabled: true };
    const mDiag = await executeMcpTool('lsp_diagnostics', { workspaceRoot: wsDir, filePath: 'app.ts' }, { lspBridge: stubBridge, settings: isoSettings });
    const mRef = await executeMcpTool('lsp_references', { workspaceRoot: wsDir, filePath: 'app.ts', line: 1 }, { lspBridge: stubBridge, settings: isoSettings });
    const mAct = await executeMcpTool('lsp_code_actions', { workspaceRoot: wsDir, filePath: 'app.ts' }, { lspBridge: stubBridge, settings: isoSettings });
    for (const out of [mDiag, mRef, mAct]) {
      assert.equal(out.isError, false);
      const parsed = JSON.parse(out.text);
      assert.equal(parsed.available, true);
      assert.equal(parsed.warming, true);
    }
    assert.equal(seenOpts[0][1].timeoutMs, 350);
    assert.equal(seenOpts[0][1].coldStartTimeoutMs, 3500);
    assert.equal(seenOpts[1][1].timeoutMs, 550);
    assert.equal(seenOpts[1][1].coldStartTimeoutMs, 3500);
    assert.equal(seenOpts[2][1].timeoutMs, 550);
    assert.equal(seenOpts[2][1].coldStartTimeoutMs, 3500);

    // Explicit timeoutMs omits coldStartTimeoutMs
    await executeMcpTool('lsp_diagnostics', { workspaceRoot: wsDir, filePath: 'app.ts', timeoutMs: 80 }, { lspBridge: stubBridge, settings: isoSettings });
    assert.equal(seenOpts[3][1].timeoutMs, 80);
    assert.equal(seenOpts[3][1].coldStartTimeoutMs, undefined);
  } finally {
    for (const t of timers) clearTimeout(t);
    await Promise.allSettled([warmMgr.shutdownAll(), coldDiagMgr.shutdownAll(), coldRefMgr.shutdownAll(), coldActMgr.shutdownAll()]);
    fs.rmSync(wsDir, { recursive: true, force: true });
  }
});

test('9. Phase 1A live integration: real global TypeScript LSP diagnoses @ts-check .mjs and resolves cross-file references/hover', async (t) => {
  const tmpWs = makeTempDir('amr-lsp-live-mjs-');
  const cmd = resolveLspServerCommand('tsserver', tmpWs);
  if (!cmd || !cmd.available) {
    fs.rmSync(tmpWs, { recursive: true, force: true });
    t.skip('No global TypeScript LSP server available in PATH');
    return;
  }

  const manager = new LspBridgeManager({ idleUnloadMs: 30_000 });
  try {
    assert.equal(cmd.shell, false, 'Live TypeScript LSP must launch without shell:true');
    fs.writeFileSync(
      path.join(tmpWs, 'jsconfig.json'),
      JSON.stringify({
        compilerOptions: {
          target: 'ES2024',
          module: 'NodeNext',
          moduleResolution: 'NodeNext',
          allowJs: true,
          checkJs: false,
          noEmit: true,
        },
      }, null, 2),
      'utf8'
    );
    fs.writeFileSync(
      path.join(tmpWs, 'lib.mjs'),
      '/** @param {number} a @param {number} b */\nexport function addNums(a, b) { return a + b; }\n',
      'utf8'
    );
    const badSrc = [
      '// @ts-check',
      "import { addNums } from './lib.mjs';",
      '/** @type {number} */',
      "export const badVal = 'oops';",
      'export const total = addNums(2, 3);',
      '',
    ].join('\n');
    fs.writeFileSync(path.join(tmpWs, 'app.mjs'), badSrc, 'utf8');

    const diagRes = await manager.checkFileDiagnostics(tmpWs, 'app.mjs', badSrc, {
      timeoutMs: 350,
      coldStartTimeoutMs: 5000,
      waitFresh: true,
    });
    assert.equal(diagRes.ok, true);
    assert.equal(diagRes.available, true);
    assert.ok(diagRes.errorCount >= 1, `Expected >=1 type error on // @ts-check .mjs, got: ${JSON.stringify(diagRes)}`);
    assert.ok(
      diagRes.diagnostics.some((d) => /2322/.test(String(d.code)) || /not assignable to type 'number'/i.test(d.message)),
      `Expected TS2322 mismatch diagnostic, got: ${JSON.stringify(diagRes.diagnostics)}`
    );

    const refRes = await manager.queryReferencesAndHover(tmpWs, 'app.mjs', 5, 23, {
      oneBased: true,
      timeoutMs: 550,
      coldStartTimeoutMs: 5000,
    });
    assert.equal(refRes.ok, true);
    assert.equal(refRes.available, true);
    assert.ok(refRes.references.length >= 2, `Expected >=2 references for addNums across .mjs files, got: ${JSON.stringify(refRes.references)}`);
    assert.ok(refRes.references.some((r) => r.file === 'lib.mjs'), `Expected reference in lib.mjs, got: ${JSON.stringify(refRes.references)}`);
    assert.match(refRes.hover, /addNums/, `Expected hover signature for addNums, got: ${JSON.stringify(refRes.hover)}`);
  } finally {
    await manager.shutdownAll();
    try { fs.rmSync(tmpWs, { recursive: true, force: true, maxRetries: 10, retryDelay: 50 }); } catch {}
  }
});
