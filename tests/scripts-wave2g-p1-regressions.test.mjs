import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { execFileSync, spawn } from 'node:child_process';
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

test('AUD-545 & AUD-547: capture-live-media reads real engine telemetry fields and isolates env before measuring', async () => {
  const { measureRealEngineTelemetry } = await import('../scripts/capture-live-media.mjs');
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'amr-wave2g-telemetry-'));
  const prevEnv = {
    TUNNEL_TEST_STATE_PATH: process.env.TUNNEL_TEST_STATE_PATH,
    TUNNEL_CACHE_DIR: process.env.TUNNEL_CACHE_DIR,
    TUNNEL_TEST_ISOLATE_INSTALLED: process.env.TUNNEL_TEST_ISOLATE_INSTALLED,
  };
  try {
    const isoStatePath = path.join(tmpRoot, 'router-state.json');
    const isoCacheDir = path.join(tmpRoot, 'cache');
    fs.mkdirSync(isoCacheDir, { recursive: true });
    fs.copyFileSync(path.join(ROOT_DIR, 'router-state.json'), isoStatePath);
    process.env.TUNNEL_TEST_STATE_PATH = isoStatePath;
    process.env.TUNNEL_CACHE_DIR = isoCacheDir;
    process.env.TUNNEL_TEST_ISOLATE_INSTALLED = '1';

    const telemetry = await measureRealEngineTelemetry();
    assert.ok(Number.isInteger(telemetry.ramEngine.cachedFiles) && telemetry.ramEngine.cachedFiles > 0);
    assert.equal(telemetry.ramEngine.sliceLines, 80);
    assert.equal(typeof telemetry.ramEngine.searchHits, 'number');
    assert.match(telemetry.triageExamples.S.label, /Hydrogen|Orchestrator|Neon|Flash/i);
    assert.match(telemetry.triageExamples.L.label, /Orchestrator|Neon|Carbon/i);
    assert.match(telemetry.triageExamples.XL.label, /Orchestrator|Neon|Carbon/i);

    const src = fs.readFileSync(path.join(ROOT_DIR, 'scripts', 'capture-live-media.mjs'), 'utf8');
    const envSetIdx = src.indexOf("process.env.TUNNEL_CACHE_DIR = isoCacheDir;");
    const measureCallIdx = src.indexOf('const telemetry = await measureRealEngineTelemetry();');
    assert.ok(envSetIdx > 0 && measureCallIdx > envSetIdx, 'TUNNEL_CACHE_DIR must be isolated before measureRealEngineTelemetry()');
  } finally {
    try {
      const { knowledgeHub } = await import('../core/sqlite-knowledge-hub.mjs');
      knowledgeHub.close();
    } catch {}
    for (const [k, v] of Object.entries(prevEnv)) {
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 120 });
  }
});

test('AUD-546, AUD-550..552, AUD-557, AUD-560, AUD-563..565: CDP scripts fail fast on early exit, kill tree before SIGKILL, and clean WS/timers', async () => {
  const cdpFiles = [
    'scripts/capture-live-media.mjs',
    'scripts/capture-shorts-ru-media.mjs',
    'scripts/run-mega-diagnostic.mjs',
    'scripts/render-promo-video.mjs',
    'scripts/render-shorts-ru.mjs',
  ];
  for (const rel of cdpFiles) {
    const text = fs.readFileSync(path.join(ROOT_DIR, rel), 'utf8');
    const taskkillIdx = text.indexOf("'taskkill'");
    const sigkillIdx = text.indexOf("proc.kill('SIGKILL')");
    assert.ok(taskkillIdx > 0 && sigkillIdx > taskkillIdx, `${rel}: taskkill /T /F must run before proc.kill('SIGKILL')`);
    assert.match(text, /maxRetries:\s*5/);
    assert.match(text, /proc\.once\('exit'/);
    assert.match(text, /ws\.addEventListener\('close'/);
    assert.match(text, /\.catch\(\(\) => \{\}\);/);
  }

  const { launchBrowserCdp: launchMegaCdp } = await import('../scripts/run-mega-diagnostic.mjs');
  const { launchBrowserCdp: launchLiveCdp } = await import('../scripts/capture-live-media.mjs');
  const { launchBrowserCdp: launchShortsCdp } = await import('../scripts/capture-shorts-ru-media.mjs');
  const { launchCdp: launchPromoCdp } = await import('../scripts/render-promo-video.mjs');
  const { launchCdp: launchRuCdp } = await import('../scripts/render-shorts-ru.mjs');

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'amr-wave2g-cdp-'));
  try {
    for (const launcher of [launchMegaCdp, launchLiveCdp, launchShortsCdp, launchPromoCdp, launchRuCdp]) {
      const t0 = Date.now();
      await assert.rejects(
        launcher(path.join(tmpRoot, 'nonexistent-browser-bin.exe'), path.join(tmpRoot, 'profile')),
        /ENOENT|spawn|exited early/i
      );
      assert.ok(Date.now() - t0 < 3000, 'Missing browser binary must fail fast without waiting 15s');

      // Early exit using node.exe (ignores chromium flags and exits non-zero immediately)
      const t1 = Date.now();
      await assert.rejects(
        launcher(process.execPath, path.join(tmpRoot, 'profile')),
        /exited early|CDP/i
      );
      assert.ok(Date.now() - t1 < 3000, 'Immediate process exit must fail fast without 15s timeout');
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('AUD-558 & AUD-559: FFmpeg pipe controllers handle ENOENT, early exit without drain deadlock, and idempotent abort()', async () => {
  const { createFfmpegPipeController: createPromoFf } = await import('../scripts/render-promo-video.mjs');
  const { createFfmpegPipeController: createShortsFf } = await import('../scripts/render-shorts-ru.mjs');

  for (const createCtrl of [createPromoFf, createShortsFf]) {
    // 1) ENOENT spawn must reject cleanly via controller without uncaught 'error' event
    const missingProc = spawn('__nonexistent_ffmpeg_wave2g_bin__', [], {
      stdio: ['pipe', 'ignore', 'pipe'],
      windowsHide: true,
    });
    const ctrlMissing = createCtrl(missingProc);
    await assert.rejects(ctrlMissing.finish(), /ENOENT|FFmpeg/i);
    assert.doesNotThrow(() => ctrlMissing.abort());

    // 2) Child exits immediately with code 1 during stdin writes — must reject cleanly without hanging
    const failingProc = spawn(process.execPath, ['-e', 'process.exit(1)'], {
      stdio: ['pipe', 'ignore', 'pipe'],
      windowsHide: true,
    });
    const ctrlFail = createCtrl(failingProc);
    await assert.rejects(
      (async () => {
        for (let i = 0; i < 40; i++) {
          await ctrlFail.writeFrame(Buffer.alloc(65536, 0xaa));
          await new Promise((r) => setTimeout(r, 15));
        }
        await ctrlFail.finish();
      })(),
      /FFmpeg|EPIPE|closed|exited/i
    );
    assert.doesNotThrow(() => ctrlFail.abort());
  }
});

test('AUD-435, AUD-438 & SEAM-020: install.bat & Установить плагин.bat survive quoted (x86)/& PATH and --target="spaces/Cyrillic" on Win32', () => {
  for (const relName of ['install.bat', 'Установить плагин.bat']) {
    const batPath = path.join(ROOT_DIR, relName);
    const batBuf = fs.readFileSync(batPath);
    assert.equal(batBuf[0] === 0xef && batBuf[1] === 0xbb && batBuf[2] === 0xbf, false, `${relName} must have no UTF-8 BOM`);
    assert.equal(/(?<!\r)\n/.test(batBuf.toString('latin1')), false, `${relName} must remain CRLF-only`);
    const batText = batBuf.toString('utf8');
    assert.match(batText, /if defined ProgramFiles\(x86\) call :CHECK_NODE_DIR/);
    assert.doesNotMatch(batText, /:CHECK_NODE_DIR[\s\S]*if exist "%~1\\node\.exe" \(/);
    assert.doesNotMatch(batText, /set "PATH=%~1;%PATH%"/);
  }

  if (process.platform === 'win32') {
    const tmpBase = fs.mkdtempSync(path.join(os.tmpdir(), 'amr-bat-seam20-'));
    try {
      const targetWithSpacesCyrillic = path.join(tmpBase, 'Папка Плагина 1');
      const targetWithAmp = path.join(tmpBase, 'Target & Space');
      const sys32 = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32');
      const winRoot = process.env.SystemRoot || 'C:\\Windows';
      // Deliberately force PATH without node.exe and with quoted (x86) + & metacharacters, resolving via NVM_SYMLINK
      const testEnv = {
        ...process.env,
        PATH: `"C:\\Program Files (x86)\\Fake & Quoted";${sys32};${winRoot}`,
        Path: `"C:\\Program Files (x86)\\Fake & Quoted";${sys32};${winRoot}`,
        NVM_SYMLINK: path.dirname(process.execPath),
      };

      const cmdQuote = (v) => `"${v}"`;
      const out1Silent = execFileSync(
        'cmd.exe',
        ['/d', '/c', `install.bat --dry-run --silent --lang=en --target=${cmdQuote(targetWithSpacesCyrillic)}`],
        { cwd: ROOT_DIR, env: testEnv, encoding: 'utf8', windowsHide: true, windowsVerbatimArguments: true, timeout: 15000 }
      );
      assert.match(out1Silent, /Installing The Tunnel plugin/);

      const out1 = execFileSync(
        'cmd.exe',
        ['/d', '/c', `install.bat --dry-run --lang=en --target=${cmdQuote(targetWithSpacesCyrillic)}`],
        { cwd: ROOT_DIR, env: testEnv, encoding: 'utf8', input: '\r\n', windowsHide: true, windowsVerbatimArguments: true, timeout: 15000 }
      );
      assert.match(out1, /\[DRY-RUN\] Target directory:/);
      assert.ok(out1.includes(targetWithSpacesCyrillic), `Expected target in output: ${out1}`);

      const out2 = execFileSync(
        'cmd.exe',
        ['/d', '/c', `install.bat --status --json --target=${cmdQuote(targetWithAmp)}`],
        { cwd: ROOT_DIR, env: testEnv, encoding: 'utf8', windowsHide: true, windowsVerbatimArguments: true, timeout: 15000 }
      );
      const parsedStatus = JSON.parse(out2);
      assert.equal(parsedStatus.targetDir, targetWithAmp);

      const out3 = execFileSync(
        'cmd.exe',
        ['/d', '/c', `""Установить плагин.bat" --dry-run --silent --lang=ru --target=${cmdQuote(targetWithSpacesCyrillic)}"`],
        { cwd: ROOT_DIR, env: testEnv, encoding: 'utf8', windowsHide: true, windowsVerbatimArguments: true, timeout: 15000 }
      );
      assert.match(out3, /Запуск установщика The Tunnel/);
    } finally {
      fs.rmSync(tmpBase, { recursive: true, force: true });
    }
  }
});


