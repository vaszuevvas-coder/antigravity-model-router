import test from 'node:test';
import assert from 'node:assert/strict';
import { EventEmitter } from 'node:events';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import { makeTempDir, registerSuiteLifecycle } from './helpers/router-test-env.mjs';
import {
  clearWiretapFaults,
  getLatestWiretapFaults,
  ingestRuntimeFault,
  runAutomatedGitBisect,
} from '../core/runtime-wiretap.mjs';
import {
  applyPluginUpdate,
  validateZipArchivePreExtract,
} from '../core/plugin-updater.mjs';
import {
  formatProjectSetupReport,
  recommendProjectSetup,
} from '../core/project-setup-recommender.mjs';
import {
  appendDebugLog,
  readDebugLogEntries,
  sanitizeDebugPayload,
} from '../core/debug-logger.mjs';
import {
  LspBridgeManager,
  LspFrameDecoder,
  applyWorkspaceEditToText,
  encodeLspMessage,
} from '../core/lsp-bridge.mjs';

registerSuiteLifecycle(test);

function buildMinimalZipBuffer(entries) {
  const localParts = [];
  const cdParts = [];
  let offset = 0;

  for (const ent of entries) {
    const nameBuf = Buffer.from(ent.name, 'utf8');
    const dataBuf = Buffer.isBuffer(ent.data) ? ent.data : Buffer.from(String(ent.data || ''), 'utf8');

    const localHdr = Buffer.alloc(30);
    localHdr.writeUInt32LE(0x04034b50, 0);
    localHdr.writeUInt16LE(20, 4);
    localHdr.writeUInt16LE(0x0800, 6);
    localHdr.writeUInt16LE(0, 8);
    localHdr.writeUInt32LE(0, 14);
    localHdr.writeUInt32LE(dataBuf.length, 18);
    localHdr.writeUInt32LE(dataBuf.length, 22);
    localHdr.writeUInt16LE(nameBuf.length, 26);
    localHdr.writeUInt16LE(0, 28);
    localParts.push(localHdr, nameBuf, dataBuf);

    const cdHdr = Buffer.alloc(46);
    cdHdr.writeUInt32LE(0x02014b50, 0);
    cdHdr.writeUInt16LE(ent.versionMadeBy ?? (3 << 8) | 20, 4);
    cdHdr.writeUInt16LE(20, 6);
    cdHdr.writeUInt16LE(0x0800, 8);
    cdHdr.writeUInt16LE(0, 10);
    cdHdr.writeUInt32LE(0, 16);
    cdHdr.writeUInt32LE(dataBuf.length, 20);
    cdHdr.writeUInt32LE(dataBuf.length, 24);
    cdHdr.writeUInt16LE(nameBuf.length, 28);
    cdHdr.writeUInt16LE(0, 30);
    cdHdr.writeUInt16LE(0, 32);
    cdHdr.writeUInt32LE((ent.externalAttrs ?? 0) >>> 0, 38);
    cdHdr.writeUInt32LE(offset >>> 0, 42);
    cdParts.push(cdHdr, nameBuf);

    offset += localHdr.length + nameBuf.length + dataBuf.length;
  }

  const cdBuf = Buffer.concat(cdParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(cdBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, cdBuf, eocd]);
}

test('Subgroup 1.1 (AUD-278..281): runtime-wiretap URL-encoded frames, OBS-MASK headline skip, clearWiretapFaults guard & strict exitCode', () => {
  const ws = makeTempDir('amr-w3c-wiretap-');
  const cacheDir = makeTempDir('amr-w3c-wtcache-');
  const spacedDir = path.join(ws, 'My App');
  fs.mkdirSync(spacedDir, { recursive: true });
  const appFile = path.join(spacedDir, 'runner.mjs');
  fs.writeFileSync(appFile, 'const a = 1;\nconst b = boom();\nconst c = 3;\n', 'utf8');
  const appHref = pathToFileURL(appFile).href;

  // AUD-278 + AUD-279 + AUD-281: file:/// URL-encoded path + non-Error headline + null exitCode
  const f1 = ingestRuntimeFault({
    workspaceRoot: ws,
    cacheDir,
    exitCode: null,
    lang: 'en',
    rawError: `Unhandled failure in worker\n    at main (${appHref}:2:11)`,
  });
  assert.equal(f1.ok, true);
  assert.equal(f1.fault.file, 'My App/runner.mjs');
  assert.equal(f1.fault.line, 2);
  assert.match(f1.fault.codeFrame, /const b = boom\(\);/);
  assert.equal(f1.fault.exitCode, 1);
  assert.equal(/^\[[^\]]*OBS-MASK/i.test(f1.fault.summary), false);
  assert.match(f1.fault.summary, /Unhandled failure in worker/);

  // AUD-281: empty string exitCode also defaults to 1 instead of 0
  const f2 = ingestRuntimeFault({
    workspaceRoot: ws,
    cacheDir,
    exitCode: '',
    lang: 'en',
    rawError: 'Custom crash line without error keyword\nline 2',
  });
  assert.equal(f2.ok, true);
  assert.equal(f2.fault.exitCode, 1);

  // AUD-280: invalid/blocked workspaceRoot must NOT wipe other workspaces
  const blockedClear = clearWiretapFaults('__proto__', { cacheDir });
  assert.equal(blockedClear.ok, false);
  assert.equal(blockedClear.cleared, false);
  assert.equal(getLatestWiretapFaults(ws, { cacheDir }).faults.length, 2);

  // Explicit empty workspaceRoot still clears all workspaces
  const fullClear = clearWiretapFaults('', { cacheDir });
  assert.equal(fullClear.ok, true);
  assert.equal(getLatestWiretapFaults(ws, { cacheDir }).faults.length, 0);

  // AUD-282: runAutomatedGitBisect forces LC_ALL=C/LANG=C regardless of caller locale
  const srcText = fs.readFileSync(path.resolve('core/runtime-wiretap.mjs'), 'utf8');
  assert.match(srcText, /LC_ALL:\s*'C'/);
  assert.match(srcText, /LANG:\s*'C'/);
  assert.equal(typeof runAutomatedGitBisect, 'function');
});

test('Subgroup 1.2 (AUD-264..267): plugin-updater fail-closed checksumUrl, strict plugin.json identity, rollback assets/CHANGELOG & pre-extract zip symlink block', async () => {
  const root = makeTempDir('amr-w3c-updater-');
  fs.writeFileSync(
    path.join(root, 'plugin.json'),
    JSON.stringify({
      name: 'antigravity-model-router',
      version: '4.10.0',
      repository: { type: 'git', url: 'https://github.com/vaszuevvas-coder/antigravity-model-router.git' },
    }),
    'utf8'
  );
  fs.mkdirSync(path.join(root, 'assets'), { recursive: true });
  fs.writeFileSync(path.join(root, 'assets', 'logo.svg'), '<svg>orig</svg>', 'utf8');
  fs.writeFileSync(path.join(root, 'CHANGELOG.md'), '# Orig Changelog\n', 'utf8');

  const fakeZip = Buffer.from('PK\x03\x04payload');
  const fetchZipOk = async (url) => {
    if (String(url).endsWith('.sha256')) {
      return { ok: false, status: 500, text: async () => '' };
    }
    return {
      ok: true,
      status: 200,
      url,
      headers: { get: () => String(fakeZip.length) },
      arrayBuffer: async () => fakeZip.buffer.slice(fakeZip.byteOffset, fakeZip.byteOffset + fakeZip.byteLength),
    };
  };

  // AUD-264: checksumUrl HTTP 500 must fail closed and never execute installer
  let installCalled = false;
  const csFailRes = await applyPluginUpdate({
    pluginRoot: root,
    downloadUrl: 'https://github.com/vaszuevvas-coder/antigravity-model-router/releases/download/v4.11.0/pkg.zip',
    checksumUrl: 'https://github.com/vaszuevvas-coder/antigravity-model-router/releases/download/v4.11.0/pkg.zip.sha256',
    targetVersion: '4.11.0',
    lang: 'en',
    fetchFn: fetchZipOk,
    extractZipFn: async (_z, d) => {
      fs.mkdirSync(d, { recursive: true });
    },
    runInstallFn: async () => {
      installCalled = true;
    },
  });
  assert.equal(csFailRes.ok, false);
  assert.equal(installCalled, false);
  assert.match(csFailRes.error, /SHA-256|checksum/i);

  // AUD-265: archive with only package.json (no plugin.json) or missing repository must be rejected
  const validSha = createHash('sha256').update(fakeZip).digest('hex');
  const pkgOnlyRes = await applyPluginUpdate({
    pluginRoot: root,
    downloadUrl: 'https://codeload.github.com/vaszuevvas-coder/antigravity-model-router/zip/refs/tags/v4.11.0',
    expectedSha256: validSha,
    targetVersion: '4.11.0',
    lang: 'en',
    fetchFn: fetchZipOk,
    extractZipFn: async (_z, destDir) => {
      const inner = path.join(destDir, 'pkg-only');
      fs.mkdirSync(inner, { recursive: true });
      fs.writeFileSync(path.join(inner, 'package.json'), JSON.stringify({ name: 'rogue', version: '4.11.0' }), 'utf8');
    },
  });
  assert.equal(pkgOnlyRes.ok, false);
  assert.match(pkgOnlyRes.error, /plugin\.json/i);

  const missingRepoRes = await applyPluginUpdate({
    pluginRoot: root,
    downloadUrl: 'https://codeload.github.com/vaszuevvas-coder/antigravity-model-router/zip/refs/tags/v4.11.0',
    expectedSha256: validSha,
    targetVersion: '4.11.0',
    lang: 'en',
    fetchFn: fetchZipOk,
    extractZipFn: async (_z, destDir) => {
      const inner = path.join(destDir, 'no-repo');
      fs.mkdirSync(inner, { recursive: true });
      fs.writeFileSync(path.join(inner, 'plugin.json'), JSON.stringify({ name: 'antigravity-model-router', version: '4.11.0' }), 'utf8');
    },
  });
  assert.equal(missingRepoRes.ok, false);
  assert.match(missingRepoRes.error, /repository/i);

  // AUD-266: rollback restores assets/ and CHANGELOG.md on install failure
  const rbRes = await applyPluginUpdate({
    pluginRoot: root,
    downloadUrl: 'https://codeload.github.com/vaszuevvas-coder/antigravity-model-router/zip/refs/tags/v4.11.0',
    expectedSha256: validSha,
    targetVersion: '4.11.0',
    lang: 'en',
    fetchFn: fetchZipOk,
    extractZipFn: async (_z, destDir) => {
      const inner = path.join(destDir, 'valid-pkg');
      fs.mkdirSync(inner, { recursive: true });
      fs.writeFileSync(
        path.join(inner, 'plugin.json'),
        JSON.stringify({
          name: 'antigravity-model-router',
          version: '4.11.0',
          repository: 'vaszuevvas-coder/antigravity-model-router',
        }),
        'utf8'
      );
    },
    runInstallFn: async ({ targetDir }) => {
      fs.writeFileSync(path.join(targetDir, 'assets', 'logo.svg'), '<svg>corrupted</svg>', 'utf8');
      fs.writeFileSync(path.join(targetDir, 'CHANGELOG.md'), '# Corrupted\n', 'utf8');
      throw new Error('simulated install crash');
    },
  });
  assert.equal(rbRes.ok, false);
  assert.equal(fs.readFileSync(path.join(root, 'assets', 'logo.svg'), 'utf8'), '<svg>orig</svg>');
  assert.equal(fs.readFileSync(path.join(root, 'CHANGELOG.md'), 'utf8'), '# Orig Changelog\n');

  // AUD-267: pre-extract ZIP Central Directory check rejects symlink & traversal entries
  const symlinkZipPath = path.join(root, 'sym.zip');
  fs.writeFileSync(
    symlinkZipPath,
    buildMinimalZipBuffer([
      { name: 'evil-link', data: '/etc/passwd', versionMadeBy: (3 << 8) | 20, externalAttrs: (0o120777 << 16) >>> 0 },
    ])
  );
  assert.throws(() => validateZipArchivePreExtract(symlinkZipPath), /symlink/i);

  const travZipPath = path.join(root, 'trav.zip');
  fs.writeFileSync(
    travZipPath,
    buildMinimalZipBuffer([
      { name: '../outside.txt', data: 'bad', versionMadeBy: (3 << 8) | 20, externalAttrs: (0o100644 << 16) >>> 0 },
    ])
  );
  assert.throws(() => validateZipArchivePreExtract(travZipPath), /Unsafe archive entry path/i);
});

test('Subgroup 1.3 (AUD-273..276): project-setup-recommender relative sub-pkg filter, BOM/>64KB parse, RU name contract & file-path error', () => {
  const outer = makeTempDir('amr-w3c-setup-');
  const docsParent = path.join(outer, 'docs', 'monorepo');
  const subPkgDir = path.join(docsParent, 'packages', 'web');
  fs.mkdirSync(subPkgDir, { recursive: true });
  fs.writeFileSync(path.join(docsParent, 'package.json'), JSON.stringify({ name: 'mono', private: true }), 'utf8');
  fs.writeFileSync(path.join(docsParent, 'index.js'), 'console.log(1);\n', 'utf8');

  // AUD-273 + AUD-275: UTF-8 BOM + >64KB sub-package.json under ancestor 'docs/' dir
  const bigScripts = {};
  for (let i = 0; i < 1600; i++) {
    bigScripts[`task_${i}`] = 'node -e "console.log(\'' + 'x'.repeat(25) + '\')"';
  }
  const bigPkgJson = '\uFEFF' + JSON.stringify({
    name: 'web',
    scripts: bigScripts,
    dependencies: { react: '^19.0.0', '@google/genai': '^1.0.0' },
    devDependencies: { playwright: '^1.48.0' },
  });
  assert.ok(bigPkgJson.length > 64_000);
  fs.writeFileSync(path.join(subPkgDir, 'package.json'), bigPkgJson, 'utf8');

  // AUD-274: generating in EN mode must keep ext.name in Russian
  const setupEn = recommendProjectSetup({ workspaceRoot: docsParent, lang: 'en' });
  assert.equal(setupEn.ok, true);
  const geminiExt = setupEn.externalIntegrations.find((e) => e.id === 'gemini-api');
  assert.ok(geminiExt);
  assert.match(geminiExt.name, /уже установлен/);
  assert.match(geminiExt.nameEn, /already installed/);
  assert.ok(setupEn.externalIntegrations.some((e) => e.id === 'playwright'));

  const ruReport = formatProjectSetupReport(setupEn, 'ru');
  assert.match(ruReport, /Gemini API Dev Skill \(уже установлен\)/);

  // AUD-276: passing a file path returns ok:false instead of 0-file workspace
  const fileTarget = path.join(docsParent, 'index.js');
  const fileRes = recommendProjectSetup({ workspaceRoot: fileTarget, lang: 'en' });
  assert.equal(fileRes.ok, false);
  assert.equal(fileRes.error, 'workspace_not_directory');
});

test('Subgroup 1.4 (AUD-250..252): debug-logger rotation lock/retries, numeric compactionTokenThreshold & strict ts validation', () => {
  const root = makeTempDir('amr-w3c-dbg-');
  const prevCacheDir = process.env.TUNNEL_CACHE_DIR;
  process.env.TUNNEL_CACHE_DIR = path.join(root, '.cache');
  try {
    // AUD-251: compactionTokenThreshold stays numeric while secret strings stay redacted
    const san = sanitizeDebugPayload({
      compactionTokenThreshold: 120000,
      maxTokens: 4096,
      apiToken: 'sk-1234567890abcdef1234567890',
    });
    assert.equal(san.compactionTokenThreshold, 120000);
    assert.equal(san.maxTokens, 4096);
    assert.equal(san.apiToken, '[REDACTED]');

    // AUD-252: null/empty/out-of-range ts must NOT coerce to 0 or throw
    const before = Date.now() - 1000;
    assert.equal(appendDebugLog({ level: 'error', event: 'ts_null', ts: null, durationMs: null, message: 'a' }, { pluginRoot: root, force: true }), true);
    assert.equal(appendDebugLog({ level: 'error', event: 'ts_empty', ts: '', durationMs: '', message: 'b' }, { pluginRoot: root, force: true }), true);
    assert.equal(appendDebugLog({ level: 'error', event: 'ts_huge', ts: 1e20, message: 'c' }, { pluginRoot: root, force: true }), true);
    const logs = readDebugLogEntries({ pluginRoot: root });
    assert.equal(logs.entries.length, 3);
    for (const e of logs.entries) {
      assert.ok(e.ts >= before);
      if (e.event === 'ts_null' || e.event === 'ts_empty') {
        assert.equal(Object.hasOwn(e, 'durationMs'), false);
      }
    }

    // AUD-250: rotation moves active log to prevPath cleanly
    const bigMsg = 'M'.repeat(900);
    for (let i = 0; i < 4; i++) {
      assert.equal(appendDebugLog({ level: 'error', event: `rot_${i}`, message: bigMsg }, { pluginRoot: root, force: true, maxBytes: 1024 }), true);
    }
    const cacheDir = path.join(root, '.cache');
    assert.equal(fs.existsSync(path.join(cacheDir, 'debug-log.prev.ndjson')), true);
  } finally {
    if (prevCacheDir === undefined) delete process.env.TUNNEL_CACHE_DIR;
    else process.env.TUNNEL_CACHE_DIR = prevCacheDir;
  }
});

test('Subgroup 1.5 (AUD-258, AUD-259, AUD-261): lsp-bridge earliest LF/CRLF delimiter, EOF line offset & unopened diagnostics isolation', async () => {
  // AUD-258: LF message followed by CRLF message in the same chunk must decode LF first
  const dec = new LspFrameDecoder();
  const body1 = Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: 1, result: 'lf' }), 'utf8');
  const frame1 = Buffer.concat([Buffer.from(`Content-Length: ${body1.length}\n\n`, 'ascii'), body1]);
  const frame2 = encodeLspMessage({ jsonrpc: '2.0', id: 2, result: 'crlf' });
  const decoded = dec.push(Buffer.concat([frame1, frame2]));
  assert.equal(decoded.length, 2);
  assert.equal(decoded[0].result, 'lf');
  assert.equal(decoded[1].result, 'crlf');

  // AUD-259: out-of-range EOF line when file has no trailing newline maps to text.length
  const editRes = applyWorkspaceEditToText('line0\nline1', {
    changes: {
      'file:///a.js': [
        { range: { start: { line: 2, character: 0 }, end: { line: 2, character: 0 } }, newText: '\nline2' },
      ],
    },
  }, 'file:///a.js');
  assert.equal(editRes.ok, true);
  assert.equal(editRes.text, 'line0\nline1\nline2');

  // AUD-261: publishDiagnostics for unopened files must not pollute openDocs or trigger didClose
  const ws = makeTempDir('amr-w3c-lsp-');
  const sentMethods = [];
  const bridge = new LspBridgeManager({
    spawnFn: () => {
      const proc = new EventEmitter();
      proc.killed = false;
      proc.stdout = new EventEmitter();
      proc.stderr = new EventEmitter();
      proc.stdin = {
        destroyed: false,
        on: () => {},
        removeAllListeners: () => {},
        destroy: () => {},
        write: (chunk) => {
          const msgDec = new LspFrameDecoder();
          for (const m of msgDec.push(chunk)) {
            sentMethods.push(m);
            if (m.method === 'initialize') {
              proc.stdout.emit('data', encodeLspMessage({ jsonrpc: '2.0', id: m.id, result: { capabilities: {} } }));
            }
          }
          return true;
        },
      };
      proc.kill = () => { proc.killed = true; };
      return proc;
    },
    serverCmdOverride: {
      tsserver: { serverName: 'mock-ts', command: 'mock', args: [] },
    },
  });

  try {
    const fOpen = path.join(ws, 'opened.ts');
    fs.writeFileSync(fOpen, 'const a = 1;\n', 'utf8');
    await bridge.checkFileDiagnostics(ws, fOpen, 'const a = 1;\n', { timeoutMs: 300 });
    const session = Array.from(bridge.sessions.values())[0];
    assert.ok(session);
    assert.equal(session.openDocs.size, 1);

    // Push 140 publishDiagnostics for unopened files -> openDocs stays at 1, no didClose sent!
    for (let i = 0; i < 140; i++) {
      const uri = pathToFileURL(path.join(ws, `unopened_${i}.ts`)).href;
      session.proc.stdout.emit('data', encodeLspMessage({
        jsonrpc: '2.0',
        method: 'textDocument/publishDiagnostics',
        params: {
          uri,
          diagnostics: [{ severity: 1, range: { start: { line: 0, character: 0 }, end: { line: 0, character: 1 } }, message: `err_${i}` }],
        },
      }));
    }
    assert.equal(session.openDocs.size, 1);
    assert.equal(sentMethods.some((m) => m.method === 'textDocument/didClose'), false);

    // Opening one of those unopened files picks up its cached diagnostics
    const fTarget = path.join(ws, 'unopened_139.ts');
    const resTarget = await bridge.checkFileDiagnostics(ws, fTarget, 'bad()', { timeoutMs: 50 });
    assert.equal(resTarget.errorCount, 1);
    assert.equal(resTarget.diagnostics[0].message, 'err_139');
  } finally {
    await bridge.shutdownAll();
  }
});
