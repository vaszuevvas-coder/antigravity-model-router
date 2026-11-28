import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  maintainCacheDir,
  runInstall,
} from '../install.js';
import { syncVersionFiles } from '../scripts/bump-version.mjs';
import { buildInstallerCSharpSource } from '../scripts/pack-release.mjs';
import { synthesizeEdgeNeuralSegment } from '../scripts/lib/edge-tts-v2.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

test('AUD-235 & AUD-236: maintainCacheDir purges dead meta.workspace stores and preserves strategicNotifiedEpochs', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'amr-wave2g-cache-'));
  try {
    const cacheDir = path.join(tmpRoot, '.cache');
    const aliveWs = path.join(tmpRoot, 'alive-ws');
    const deadWs = path.join(tmpRoot, 'dead-ws');
    fs.mkdirSync(cacheDir, { recursive: true });
    fs.mkdirSync(aliveWs, { recursive: true });

    // AUD-235: meta.workspace (actual schema written by gpu-vector-skills.mjs)
    const aliveMeta = path.join(cacheDir, 'gpu-vectors-aaaa1111.meta.json');
    const aliveBin = path.join(cacheDir, 'gpu-vectors-aaaa1111.bin');
    fs.writeFileSync(aliveMeta, '\uFEFF' + JSON.stringify({ format: 'i8bin-v2', workspace: aliveWs, model: 'qwen3-embedding:0.6b' }), 'utf8');
    fs.writeFileSync(aliveBin, Buffer.alloc(32, 1));

    const deadMeta = path.join(cacheDir, 'gpu-vectors-bbbb2222.meta.json');
    const deadBin = path.join(cacheDir, 'gpu-vectors-bbbb2222.bin');
    fs.writeFileSync(deadMeta, JSON.stringify({ format: 'i8bin-v2', workspace: deadWs, model: 'qwen3-embedding:0.6b' }), 'utf8');
    fs.writeFileSync(deadBin, Buffer.alloc(32, 2));

    // Legacy workspaceRoot compatibility check
    const legacyDeadMeta = path.join(cacheDir, 'gpu-vectors-cccc3333.meta.json');
    const legacyDeadBin = path.join(cacheDir, 'gpu-vectors-cccc3333.bin');
    fs.writeFileSync(legacyDeadMeta, JSON.stringify({ format: 'i8bin-v2', workspaceRoot: deadWs, model: 'qwen3-embedding:0.6b' }), 'utf8');
    fs.writeFileSync(legacyDeadBin, Buffer.alloc(32, 3));

    // AUD-236: strategicNotifiedEpochs preserved and unsafe prototype keys stripped
    const compPath = path.join(cacheDir, 'compaction-state.json');
    fs.writeFileSync(
      compPath,
      '\uFEFF' + JSON.stringify({
        epochs: { c1: 3, __proto__: 99 },
        resetTimestamps: { c1: 1700000000000 },
        strategicNotifiedEpochs: { c1: 3, c2: 1 },
        totalCompactions: 4,
      }),
      'utf8'
    );

    const stats = maintainCacheDir(cacheDir);
    assert.equal(stats.vectorsPurged, 2);
    assert.equal(fs.existsSync(aliveMeta), true);
    assert.equal(fs.existsSync(aliveBin), true);
    assert.equal(fs.existsSync(deadMeta), false);
    assert.equal(fs.existsSync(deadBin), false);
    assert.equal(fs.existsSync(legacyDeadMeta), false);
    assert.equal(fs.existsSync(legacyDeadBin), false);

    const compAfter = JSON.parse(fs.readFileSync(compPath, 'utf8'));
    assert.deepEqual(compAfter.epochs, { c1: 3 });
    assert.deepEqual(compAfter.resetTimestamps, { c1: 1700000000000 });
    assert.deepEqual(compAfter.strategicNotifiedEpochs, { c1: 3, c2: 1 });
    assert.equal(compAfter.totalCompactions, 4);
    assert.equal(Object.hasOwn(compAfter.epochs, '__proto__'), false);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('AUD-237 & AUD-238: copyRecursive resolves file<->dir conflicts and BOM JSON preserves user state', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'amr-wave2g-install-'));
  try {
    const srcRoot = path.join(tmpRoot, 'src');
    const targetDir = path.join(tmpRoot, 'dest');

    fs.mkdirSync(path.join(srcRoot, 'core'), { recursive: true });
    fs.mkdirSync(path.join(srcRoot, 'rules'), { recursive: true });
    fs.writeFileSync(path.join(srcRoot, 'plugin.json'), JSON.stringify({ name: 'antigravity-model-router', version: '4.10.0' }), 'utf8');
    fs.writeFileSync(path.join(srcRoot, 'router-state.json'), JSON.stringify({ uiLanguage: 'en', subscriptionTier: 'pro' }), 'utf8');
    // AUD-238: BOM in source mcp_config.json
    fs.writeFileSync(
      path.join(srcRoot, 'mcp_config.json'),
      '\uFEFF' + JSON.stringify({
        mcpServers: {
          'ram-memory': { command: 'node', args: ['--max-old-space-size=4096', './core/ram-memory-mcp.mjs'] },
        },
      }),
      'utf8'
    );
    fs.writeFileSync(path.join(srcRoot, 'core', 'entry.mjs'), 'export const ok = true;\n', 'utf8');
    fs.writeFileSync(path.join(srcRoot, 'rules', 'AGENTS.md'), '# Rules\n', 'utf8');

    // AUD-237: opposite destination types (file where dir expected, dir where file expected)
    fs.mkdirSync(path.join(targetDir, 'rules', 'AGENTS.md'), { recursive: true });
    fs.writeFileSync(path.join(targetDir, 'rules', 'AGENTS.md', 'old.txt'), 'stale', 'utf8');
    fs.writeFileSync(path.join(targetDir, 'core'), 'was-a-file', 'utf8');

    // AUD-238: UTF-8 BOM in existing user router-state.json must NOT wipe settings or skip backup
    fs.writeFileSync(
      path.join(targetDir, 'router-state.json'),
      '\uFEFF' + JSON.stringify({
        uiLanguage: 'ru',
        subscriptionTier: 'ultra',
        onboardingCompleted: true,
        hardwareProfiled: true,
        ramMaxBudgetMb: 8192,
      }),
      'utf8'
    );

    const res = runInstall({ srcRoot, targetDir, silent: true });
    assert.equal(res.ok, true);
    assert.equal(fs.statSync(path.join(targetDir, 'core')).isDirectory(), true);
    assert.equal(fs.existsSync(path.join(targetDir, 'core', 'entry.mjs')), true);
    assert.equal(fs.statSync(path.join(targetDir, 'rules', 'AGENTS.md')).isFile(), true);
    assert.equal(fs.existsSync(path.join(targetDir, '.cache', 'router-state.backup.json')), true);

    const mergedState = JSON.parse(fs.readFileSync(path.join(targetDir, 'router-state.json'), 'utf8'));
    assert.equal(mergedState.subscriptionTier, 'ultra');
    assert.equal(mergedState.onboardingCompleted, true);
    assert.equal(mergedState.uiLanguage, 'ru');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('AUD-524, AUD-525 & AUD-519: install.sh (LF) and Установить плагин.bat (CRLF) preserve EOLs and safety guards', () => {
  const shBuf = fs.readFileSync(path.join(ROOT_DIR, 'install.sh'));
  assert.equal(shBuf[0] === 0xef && shBuf[1] === 0xbb && shBuf[2] === 0xbf, false, 'install.sh must have no UTF-8 BOM');
  assert.equal(shBuf.toString('latin1').includes('\r\n'), false, 'install.sh must remain LF-only');
  const shText = shBuf.toString('utf8');
  assert.match(shText, /_has_node_22\(\)/);
  assert.match(shText, /nvm\.sh[\s\S]*set \+euo pipefail[\s\S]*\.\s+"\$nvm_script"[\s\S]*set -euo pipefail/);
  assert.match(shText, /export PATH="\$PATH:\$candidate"/);

  const batBuf = fs.readFileSync(path.join(ROOT_DIR, 'Установить плагин.bat'));
  assert.equal(batBuf[0] === 0xef && batBuf[1] === 0xbb && batBuf[2] === 0xbf, false, 'bat must have no UTF-8 BOM');
  assert.equal(/(?<!\r)\n/.test(batBuf.toString('latin1')), false, 'bat must remain CRLF-only');
  const batText = batBuf.toString('utf8');
  assert.equal(batText.includes('if not errorlevel 2'), false);
  assert.match(batText, /if !ERRORLEVEL! EQU 1 \(/);

  if (process.platform === 'win32') {
    const out = execFileSync(
      'cmd',
      ['/d', '/c', 'setlocal EnableDelayedExpansion & choice /C YN /M test < NUL >NUL & if !ERRORLEVEL! EQU 1 (echo YES) else (echo NO_ABORT)'],
      { encoding: 'utf8', windowsHide: true }
    );
    assert.equal(out.trim(), 'NO_ABORT');
  }
});

test('AUD-487: bump-version handles SemVer prerelease suffixes cleanly across all companion files', () => {
  const repo = fs.mkdtempSync(path.join(os.tmpdir(), 'amr-wave2g-ver-'));
  try {
    fs.mkdirSync(path.join(repo, 'sidecars', 'panel'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'core'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'agents'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'skills', 'model-router'), { recursive: true });

    fs.writeFileSync(
      path.join(repo, 'package.json'),
      JSON.stringify({ name: 'antigravity-model-router', version: '4.10.0', description: 'The Tunnel · model router v4.10.0 for Antigravity' }, null, 2) + '\n',
      'utf8'
    );
    fs.writeFileSync(
      path.join(repo, 'plugin.json'),
      JSON.stringify({ name: 'antigravity-model-router', version: '4.10.0', description: 'The Tunnel v4.10.0 — autopilot' }, null, 2) + '\n',
      'utf8'
    );
    fs.writeFileSync(
      path.join(repo, 'sidecars', 'panel', 'server.mjs'),
      "function getPluginVersion() {\n  return '4.10.0';\n}\n",
      'utf8'
    );
    fs.writeFileSync(
      path.join(repo, 'sidecars', 'panel', 'ui.html'),
      '<title>The Tunnel — Liquid Glass v4.10.0</title>\n',
      'utf8'
    );
    fs.writeFileSync(
      path.join(repo, 'core', 'ag-cli.mjs'),
      '║  🚀 THE TUNNEL v4.10.0 — GEMINI 4 + 12GB RAM + LOCAL GPU CLI            ║\n',
      'utf8'
    );
    fs.writeFileSync(
      path.join(repo, 'core', 'router-cli.mjs'),
      "/** @description Единый интерфейс командной строки (CLI) для The Tunnel v4.10.0. */\nconst v = pluginMeta?.version || '4.10.0';\n",
      'utf8'
    );
    fs.writeFileSync(
      path.join(repo, 'core', 'task-progress.mjs'),
      "  version: '4.10.0',\n",
      'utf8'
    );
    fs.writeFileSync(
      path.join(repo, 'core', 'plugin-updater.mjs'),
      "const ver = pkg?.version || '4.10.0';\n",
      'utf8'
    );
    fs.writeFileSync(
      path.join(repo, 'core', 'debug-logger.mjs'),
      "const ver = meta?.version || '4.10.0';\n",
      'utf8'
    );
    fs.writeFileSync(
      path.join(repo, 'agents', 'router-verifier.md'),
      'Verifier in The Tunnel v4.10.0.\n',
      'utf8'
    );
    fs.writeFileSync(
      path.join(repo, 'skills', 'model-router', 'SKILL.md'),
      'Control protocol for The Tunnel v4.10.0\n# The Tunnel v4.10.0\n',
      'utf8'
    );
    fs.writeFileSync(
      path.join(repo, 'README.md'),
      [
        '# The Tunnel `v4.10.0`',
        'https://img.shields.io/badge/release-v4.10.0-f04848',
        'https://example.com/releases/download/v4.10.0/The-Tunnel-v4.10.0-Setup.exe',
        'https://example.com/releases/download/v4.10.0/The-Tunnel-v4.10.0.zip',
      ].join('\n') + '\n',
      'utf8'
    );

    // 1) Bump to prerelease
    const rcRes = syncVersionFiles({ repoRoot: repo, target: '4.10.1-rc.1' });
    assert.equal(rcRes.version, '4.10.1-rc.1');

    // 2) Bump from prerelease to release
    const relRes = syncVersionFiles({ repoRoot: repo, target: '4.10.1' });
    assert.equal(relRes.version, '4.10.1');

    // 3) Bump patch after release
    const patchRes = syncVersionFiles({ repoRoot: repo, target: 'patch' });
    assert.equal(patchRes.version, '4.10.2');

    for (const rel of [
      'package.json',
      'plugin.json',
      'sidecars/panel/server.mjs',
      'sidecars/panel/ui.html',
      'core/ag-cli.mjs',
      'core/router-cli.mjs',
      'core/task-progress.mjs',
      'core/plugin-updater.mjs',
      'core/debug-logger.mjs',
      'agents/router-verifier.md',
      'skills/model-router/SKILL.md',
      'README.md',
    ]) {
      const content = fs.readFileSync(path.join(repo, rel), 'utf8');
      assert.equal(content.includes('4.10.1-rc.1'), false, `${rel} must not retain prerelease suffix`);
      assert.equal(content.includes('4.10.2'), true, `${rel} must advance to 4.10.2`);
    }
    const readme = fs.readFileSync(path.join(repo, 'README.md'), 'utf8');
    assert.match(readme, /The-Tunnel-v4\.10\.2-Setup\.exe/);
    assert.match(readme, /The-Tunnel-v4\.10\.2\.zip/);
    assert.match(readme, /badge\/release-v4\.10\.2-f04848/);
  } finally {
    fs.rmSync(repo, { recursive: true, force: true });
  }
});

function buildServerWsFrame(opcode, payloadBuf) {
  const len = payloadBuf.length;
  let header;
  if (len < 126) {
    header = Buffer.from([0x80 | opcode, len]);
  } else if (len < 65536) {
    header = Buffer.alloc(4);
    header[0] = 0x80 | opcode;
    header[1] = 126;
    header.writeUInt16BE(len, 2);
  } else {
    header = Buffer.alloc(10);
    header[0] = 0x80 | opcode;
    header[1] = 127;
    header.writeBigUInt64BE(BigInt(len), 2);
  }
  return Buffer.concat([header, payloadBuf]);
}

function buildAudioBinaryPayload(bytesLen) {
  const hdr = Buffer.from('Path:audio\r\nContent-Type:audio/mpeg\r\n\r\n', 'utf8');
  const out = Buffer.alloc(2 + hdr.length + bytesLen);
  out.writeUInt16BE(hdr.length, 0);
  hdr.copy(out, 2);
  Buffer.alloc(bytesLen, 0x55).copy(out, 2 + hdr.length);
  return out;
}

function createMockEdgeSocket() {
  const sock = new EventEmitter();
  sock.writable = true;
  sock.destroyed = false;
  sock.writes = [];
  sock.writesAfterEnd = 0;
  sock.ended = false;
  sock.write = (buf) => {
    if (sock.ended) {
      sock.writesAfterEnd++;
      const err = new Error('write after end');
      err.code = 'ERR_STREAM_WRITE_AFTER_END';
      throw err;
    }
    sock.writes.push(Buffer.isBuffer(buf) ? buf : Buffer.from(String(buf), 'utf8'));
    return true;
  };
  sock.end = () => {
    sock.ended = true;
    sock.writable = false;
  };
  sock.destroy = () => {
    sock.destroyed = true;
    sock.writable = false;
  };
  return sock;
}

test('AUD-382, AUD-383, AUD-384, AUD-385: pack-release C# helpers handle trailing slashes, CRT quoting, quoted PATH, and FormClosing safety', () => {
  const csSource = buildInstallerCSharpSource('4.10.0');
  assert.match(csSource, /OnFormClosing\(FormClosingEventArgs e\)/);
  assert.match(csSource, /SafeUiInvoke\(Action action\)/);
  assert.match(csSource, /IsHandleCreated/);
  assert.match(csSource, /catch \(ObjectDisposedException\)/);
  assert.match(csSource, /catch \(InvalidOperationException\)/);

  if (process.platform !== 'win32') return;
  const winDir = process.env.WINDIR || 'C:\\Windows';
  const cscPath = [
    path.join(winDir, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe'),
    path.join(winDir, 'Microsoft.NET', 'Framework', 'v4.0.30319', 'csc.exe'),
  ].find((p) => fs.existsSync(p));
  assert.ok(cscPath, 'Expected .NET 4.x csc.exe on Windows');

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'amr-wave2g-cs-'));
  try {
    const csFile = path.join(tmpRoot, 'Installer.cs');
    const driverFile = path.join(tmpRoot, 'Driver.cs');
    const testExe = path.join(tmpRoot, 'Wave2GSetupTest.exe');
    fs.writeFileSync(csFile, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(csSource, 'utf8')]));

    const driverCs = `using System;
using System.IO;
using AntigravityModelRouterSetup;

internal static class Wave2GSetupTest
{
    [STAThread]
    private static int Main(string[] args)
    {
        string tmpBase = args[0];
        // AUD-383: CRT quoting with trailing backslash and embedded quotes
        string q1 = Program.QuoteArg("C:\\\\tmp\\\\plugin\\\\");
        if (q1 != "\\"C:\\\\tmp\\\\plugin\\\\\\\\\\"") throw new Exception("QuoteArg trailing backslash failed: " + q1);
        string q2 = Program.QuoteArg("a \\"b\\"\\\\");
        if (q2 != "\\"a \\\\\\"b\\\\\\"\\\\\\\\\\"") throw new Exception("QuoteArg embedded quote failed: " + q2);

        // AUD-382: NormalizeTargetPath trims trailing slash except root
        string norm = Program.NormalizeTargetPath(Path.Combine(tmpBase, "antigravity-model-router") + "\\\\");
        if (norm.EndsWith("\\\\")) throw new Exception("NormalizeTargetPath kept trailing slash: " + norm);
        string driveRoot = Path.GetPathRoot(tmpBase);
        if (Program.NormalizeTargetPath(driveRoot) != driveRoot) throw new Exception("Root normalization changed drive root");

        // AUD-384: Quoted and malformed PATH entries must not throw in FindNodeExecutable / HasWinget
        string quotedNodeDir = Path.Combine(tmpBase, "quoted node bin");
        Directory.CreateDirectory(quotedNodeDir);
        string fakeNode = Path.Combine(quotedNodeDir, "node.exe");
        File.WriteAllText(fakeNode, "stub");
        Environment.SetEnvironmentVariable("PATH", "\\"" + quotedNodeDir + "\\";\\"C:\\\\bad|path<>\\";");
        string foundNode = Program.FindNodeExecutable();
        if (!string.Equals(foundNode, fakeNode, StringComparison.OrdinalIgnoreCase))
        {
            throw new Exception("FindNodeExecutable failed on quoted PATH: " + foundNode);
        }
        Program.HasWinget();

        // AUD-382: UninstallFallbackWithoutNode with trailing backslash preserves backup in parent dir
        string parentDir = Path.Combine(tmpBase, "uninstall-parent");
        string pluginDir = Path.Combine(parentDir, "antigravity-model-router");
        Directory.CreateDirectory(pluginDir);
        File.WriteAllText(Path.Combine(pluginDir, "plugin.json"), "{\\"name\\":\\"antigravity-model-router\\"}");
        File.WriteAllText(Path.Combine(pluginDir, "router-state.json"), "{\\"uiLanguage\\":\\"ru\\"}");
        int uninstCode = Program.UninstallFallbackWithoutNode(pluginDir + "\\\\", null);
        if (uninstCode != 0) throw new Exception("UninstallFallbackWithoutNode returned: " + uninstCode);
        if (Directory.Exists(pluginDir)) throw new Exception("Plugin dir still exists after uninstall");
        string backupFile = Path.Combine(parentDir, "antigravity-model-router-state.backup.json");
        if (!File.Exists(backupFile)) throw new Exception("Backup file was deleted or missing: " + backupFile);

        Console.WriteLine("CS_TEST_OK");
        return 0;
    }
}
`;
    fs.writeFileSync(driverFile, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(driverCs, 'utf8')]));

    execFileSync(
      cscPath,
      [
        '/nologo',
        `/out:${testExe}`,
        '/main:Wave2GSetupTest',
        '/r:System.dll',
        '/r:System.Core.dll',
        '/r:System.Drawing.dll',
        '/r:System.Windows.Forms.dll',
        '/r:System.IO.Compression.dll',
        '/r:System.IO.Compression.FileSystem.dll',
        csFile,
        driverFile,
      ],
      { encoding: 'utf8', timeout: 30000 }
    );

    const runOut = execFileSync(testExe, [tmpRoot], { encoding: 'utf8', timeout: 15000, windowsHide: true });
    assert.match(runOut, /CS_TEST_OK/);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('AUD-492, AUD-493, AUD-494: edge-tts-v2 handles clean socket close, ENOENT write errors, premature 0x8, and post-turn.end Ping', async () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'amr-wave2g-tts-'));
  try {
    // 1) AUD-492: Clean server disconnect (end/close) before turn.end rejects promptly without 18s stall
    const sock492 = createMockEdgeSocket();
    const t0 = Date.now();
    const p492 = synthesizeEdgeNeuralSegment({
      text: 'Проверка разрыва',
      outMp3Path: path.join(tmpRoot, 'a.mp3'),
      serverUnixSec: 1700000000,
      timeoutMs: 4000,
      connectFn: () => sock492,
    });
    queueMicrotask(() => {
      sock492.emit('connect');
      sock492.emit('data', Buffer.from('HTTP/1.1 403 Forbidden\r\nConnection: close\r\n', 'utf8'));
      sock492.emit('end');
      sock492.emit('close');
    });
    await assert.rejects(p492, /closed before turn\.end|403/i);
    assert.ok(Date.now() - t0 < 1500, 'Clean disconnect must fail fast without waiting for socket timeout');

    // 2) AUD-493: writeFileSync ENOENT rejects Promise instead of crashing process
    const sock493 = createMockEdgeSocket();
    const missingDirOut = path.join(tmpRoot, 'missing-subdir', 'out.mp3');
    const p493 = synthesizeEdgeNeuralSegment({
      text: 'Проверка записи',
      outMp3Path: missingDirOut,
      serverUnixSec: 1700000000,
      timeoutMs: 4000,
      connectFn: () => sock493,
    });
    queueMicrotask(() => {
      sock493.emit('connect');
      sock493.emit('data', Buffer.concat([
        Buffer.from('HTTP/1.1 101 Switching Protocols\r\n\r\n', 'utf8'),
        buildServerWsFrame(0x2, buildAudioBinaryPayload(320)),
        buildServerWsFrame(0x1, Buffer.from('Path:turn.end\r\n\r\n{}', 'utf8')),
      ]));
    });
    await assert.rejects(p493, (err) => err && err.code === 'ENOENT');

    // 3) AUD-494 (part 1): Premature WS 0x8 Close with >=256 audio bytes but no Path:turn.end rejects
    const sock494a = createMockEdgeSocket();
    const truncatedOut = path.join(tmpRoot, 'truncated.mp3');
    const p494a = synthesizeEdgeNeuralSegment({
      text: 'Проверка обрыва',
      outMp3Path: truncatedOut,
      serverUnixSec: 1700000000,
      timeoutMs: 4000,
      connectFn: () => sock494a,
    });
    queueMicrotask(() => {
      sock494a.emit('connect');
      sock494a.emit('data', Buffer.concat([
        Buffer.from('HTTP/1.1 101 Switching Protocols\r\n\r\n', 'utf8'),
        buildServerWsFrame(0x2, buildAudioBinaryPayload(320)),
        buildServerWsFrame(0x8, Buffer.alloc(0)),
      ]));
    });
    await assert.rejects(p494a, /closed before turn\.end/i);
    assert.equal(fs.existsSync(truncatedOut), false);

    // 4) AUD-494 (part 2): Path:turn.end followed by 0x9 Ping in the same chunk must NOT call sock.write after sock.end()
    const sock494b = createMockEdgeSocket();
    const okOut = path.join(tmpRoot, 'ok.mp3');
    const p494b = synthesizeEdgeNeuralSegment({
      text: 'Успешный синтез',
      outMp3Path: okOut,
      serverUnixSec: 1700000000,
      timeoutMs: 4000,
      connectFn: () => sock494b,
    });
    queueMicrotask(() => {
      sock494b.emit('connect');
      sock494b.emit('data', Buffer.concat([
        Buffer.from('HTTP/1.1 101 Switching Protocols\r\n\r\n', 'utf8'),
        buildServerWsFrame(0x2, buildAudioBinaryPayload(320)),
        buildServerWsFrame(0x1, Buffer.from('Path:turn.end\r\n\r\n{}', 'utf8')),
        buildServerWsFrame(0x9, Buffer.from('ping', 'utf8')),
      ]));
    });
    const resOk = await p494b;
    assert.equal(resOk.bytes, 320);
    assert.equal(fs.existsSync(okOut), true);
    assert.equal(sock494b.writesAfterEnd, 0);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

