import test from 'node:test';
import { registerSuiteLifecycle } from './helpers/router-test-env.mjs';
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
import { syncVersionFiles, writeStagedFilesWithRollback } from '../scripts/bump-version.mjs';
import {
  buildInstallerCSharpSource,
  buildReleasePackages,
  createSanitizedMcpConfig,
} from '../scripts/pack-release.mjs';
import { classifyModelToken } from '../scripts/benchmark-model-routing.mjs';
import { synthesizeEdgeNeuralSegment } from '../scripts/lib/edge-tts-v2.mjs';

registerSuiteLifecycle(test);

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
    const rawCompPayload = '\uFEFF' + JSON.stringify({
      epochs: { c1: 3, ['__proto__']: 99, constructor: 77, prototype: 88 },
      resetTimestamps: { c1: 1700000000000 },
      strategicNotifiedEpochs: { c1: 3, c2: 1 },
      totalCompactions: 4,
    });
    assert.ok(rawCompPayload.includes('"__proto__"'), 'Serialized payload must include literal __proto__ key');
    fs.writeFileSync(compPath, rawCompPayload, 'utf8');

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

        // AUD-384 + HIGH-50: Quoted and malformed PATH entries must not throw, and broken major==0 node.exe is skipped in favor of real Node v22+
        string brokenNodeDir = Path.Combine(tmpBase, "broken node bin");
        Directory.CreateDirectory(brokenNodeDir);
        File.WriteAllText(Path.Combine(brokenNodeDir, "node.exe"), "stub");
        string quotedNodeDir = Path.Combine(tmpBase, "quoted node bin");
        Directory.CreateDirectory(quotedNodeDir);
        string realQuotedNode = Path.Combine(quotedNodeDir, "node.exe");
        File.Copy(args[1], realQuotedNode, true);
        Environment.SetEnvironmentVariable("PATH", "\\"" + brokenNodeDir + "\\";\\"" + quotedNodeDir + "\\";\\"C:\\\\bad|path<>\\";");
        string foundNode = Program.FindNodeExecutable();
        if (!string.Equals(foundNode, realQuotedNode, StringComparison.OrdinalIgnoreCase))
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

    const runOut = execFileSync(testExe, [tmpRoot, process.execPath], { encoding: 'utf8', timeout: 15000, windowsHide: true });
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
  const sharedRuntimeText = fs.readFileSync(path.join(ROOT_DIR, 'scripts', 'lib', 'media-runtime.mjs'), 'utf8');
  const sharedTaskkillIdx = sharedRuntimeText.indexOf("'taskkill'");
  const sharedSigkillIdx = sharedRuntimeText.indexOf("proc.kill('SIGKILL')");
  assert.ok(
    sharedTaskkillIdx > 0 && sharedSigkillIdx > sharedTaskkillIdx,
    'scripts/lib/media-runtime.mjs: taskkill /T /F must run before proc.kill(\'SIGKILL\')'
  );

  const cdpFiles = [
    'scripts/capture-live-media.mjs',
    'scripts/capture-shorts-ru-media.mjs',
    'scripts/run-mega-diagnostic.mjs',
    'scripts/render-promo-video.mjs',
    'scripts/render-shorts-ru.mjs',
  ];
  for (const rel of cdpFiles) {
    const text = fs.readFileSync(path.join(ROOT_DIR, rel), 'utf8');
    const usesSharedKill = /import\s*\{[^}]*\bkillBrowser\b[^}]*\}\s*from\s*'\.\/lib\/media-runtime\.mjs'/.test(text);
    if (!usesSharedKill) {
      const taskkillIdx = text.indexOf("'taskkill'");
      const sigkillIdx = text.indexOf("proc.kill('SIGKILL')");
      assert.ok(taskkillIdx > 0 && sigkillIdx > taskkillIdx, `${rel}: taskkill /T /F must run before proc.kill('SIGKILL')`);
    }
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

test('AUD-399: classifyModelToken preserves tier 5 for XHigh without substring match on high', () => {
  const orchXHigh = classifyModelToken('Orchestrator (Neon · XHigh)');
  assert.equal(orchXHigh.tier, 5);
  assert.equal(orchXHigh.upperTier, 5);

  const neonXHigh = classifyModelToken('Neon · XHigh');
  assert.equal(neonXHigh.tier, 5);
  assert.equal(neonXHigh.upperTier, 5);

  const orchMixed = classifyModelToken('Orchestrator (Neon · High/XHigh)');
  assert.equal(orchMixed.tier, 4);
  assert.equal(orchMixed.upperTier, 5);

  const neonHigh = classifyModelToken('Neon · High');
  assert.equal(neonHigh.tier, 4);
  assert.equal(neonHigh.upperTier, 4);
});

test('AUD-404: writeStagedFilesWithRollback retries EBUSY/EPERM rename and throws explicit rollback errors', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'amr-wave2g-bump-'));
  try {
    const fileA = path.join(tmpRoot, 'a.txt');
    const fileB = path.join(tmpRoot, 'b.txt');
    fs.writeFileSync(fileA, 'orig-a', 'utf8');
    fs.writeFileSync(fileB, 'orig-b', 'utf8');

    // 1. Transient EBUSY on first rename succeeds on retry
    let renameCalls = 0;
    writeStagedFilesWithRollback(
      [
        { rel: 'a.txt', absPath: fileA, orig: 'orig-a', next: 'next-a' },
        { rel: 'b.txt', absPath: fileB, orig: 'orig-b', next: 'next-b' },
      ],
      {
        writeFileSync: fs.writeFileSync,
        unlinkSync: fs.unlinkSync,
        maxRenameAttempts: 3,
        baseRetryDelayMs: 5,
        renameSync(src, dst) {
          renameCalls += 1;
          if (renameCalls === 1) {
            const err = new Error('locked');
            err.code = 'EBUSY';
            throw err;
          }
          return fs.renameSync(src, dst);
        },
      }
    );
    assert.equal(renameCalls, 3);
    assert.equal(fs.readFileSync(fileA, 'utf8'), 'next-a');
    assert.equal(fs.readFileSync(fileB, 'utf8'), 'next-b');

    // 2. Permanent failure on second file triggers atomic rollback of first file
    fs.writeFileSync(fileA, 'orig-a', 'utf8');
    fs.writeFileSync(fileB, 'orig-b', 'utf8');
    assert.throws(
      () =>
        writeStagedFilesWithRollback(
          [
            { rel: 'a.txt', absPath: fileA, orig: 'orig-a', next: 'next-a' },
            { rel: 'b.txt', absPath: fileB, orig: 'orig-b', next: 'next-b' },
          ],
          {
            writeFileSync: fs.writeFileSync,
            unlinkSync: fs.unlinkSync,
            maxRenameAttempts: 2,
            baseRetryDelayMs: 2,
            renameSync(src, dst) {
              if (dst === fileB) {
                const err = new Error('permanent failure on B');
                err.code = 'EINVAL';
                throw err;
              }
              return fs.renameSync(src, dst);
            },
          }
        ),
      /permanent failure on B/
    );
    assert.equal(fs.readFileSync(fileA, 'utf8'), 'orig-a');

    // 3. Rollback failure surfaces rollbackErrors instead of silent catch
    assert.throws(
      () =>
        writeStagedFilesWithRollback(
          [
            { rel: 'a.txt', absPath: fileA, orig: 'orig-a', next: 'next-a' },
            { rel: 'b.txt', absPath: fileB, orig: 'orig-b', next: 'next-b' },
          ],
          {
            writeFileSync: fs.writeFileSync,
            unlinkSync: fs.unlinkSync,
            maxRenameAttempts: 1,
            baseRetryDelayMs: 1,
            renameSync(src, dst) {
              if (dst === fileB) {
                const err = new Error('fail-b');
                err.code = 'EINVAL';
                throw err;
              }
              if (src.includes('.bump-rollback-')) {
                const rbErr = new Error('rollback-locked');
                rbErr.code = 'EPERM';
                throw rbErr;
              }
              return fs.renameSync(src, dst);
            },
          }
        ),
      (err) => Array.isArray(err.rollbackErrors) && err.rollbackErrors.length === 1 && /rollback-locked/.test(err.message)
    );
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('AUD-334 & AUD-335: pack-release strips BOM, fails fast on corrupt JSON, preserves mcpServers and guards C# RunSilent', () => {
  const sanitizedEmpty = createSanitizedMcpConfig({});
  assert.ok(sanitizedEmpty.mcpServers && typeof sanitizedEmpty.mcpServers === 'object');

  const csSource = buildInstallerCSharpSource('4.11.3');
  assert.match(csSource, /RunSilent\(SetupOptions opts\)[\s\S]*?try[\s\S]*?ExecuteInstallOrUninstall[\s\S]*?catch \(Exception ex\)[\s\S]*?return 1;/);
  assert.match(csSource, /UninstallFallbackWithoutNode[\s\S]*?CopyFileWithRetry[\s\S]*?DeleteDirectoryWithRetry/);

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'amr-wave2g-pack-'));
  try {
    const repo = path.join(tmpRoot, 'repo');
    const outDir = path.join(tmpRoot, 'dist');
    fs.mkdirSync(path.join(repo, 'sidecars', 'panel'), { recursive: true });
    fs.mkdirSync(path.join(repo, 'core'), { recursive: true });
    fs.writeFileSync(
      path.join(repo, 'sidecars', 'panel', 'ui.html'),
      '<!doctype html><html><body></body></html>',
      'utf8'
    );
    fs.writeFileSync(path.join(repo, 'plugin.json'), '\uFEFF' + JSON.stringify({ name: 'antigravity-model-router', version: '4.11.3' }), 'utf8');
    fs.writeFileSync(path.join(repo, 'package.json'), '\uFEFF' + JSON.stringify({ name: 'antigravity-model-router', version: '4.11.3' }), 'utf8');
    fs.writeFileSync(path.join(repo, 'router-state.json'), '\uFEFF' + JSON.stringify({ strategy: 'auto_balance', uiLanguage: 'en' }), 'utf8');
    fs.writeFileSync(
      path.join(repo, 'mcp_config.json'),
      '\uFEFF' + JSON.stringify({ mcpServers: { 'ram-memory': { command: 'node', args: ['old'] } } }),
      'utf8'
    );

    const okRes = buildReleasePackages({ repoRoot: repo, outDir, zipOnly: true, silent: true });
    assert.equal(okRes.ok, true);

    // Corrupt mcp_config.json must fail fast instead of silently emitting {}
    fs.writeFileSync(path.join(repo, 'mcp_config.json'), '{broken json', 'utf8');
    assert.throws(
      () => buildReleasePackages({ repoRoot: repo, outDir, zipOnly: true, silent: true }),
      /Invalid JSON in mcp_config\.json/
    );
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('AUD-467 & AUD-468: run-mega-diagnostic Contour 6 uses pgSelectNodeById and isolates sidecar token env', () => {
  const megaSrc = fs.readFileSync(path.join(ROOT_DIR, 'scripts', 'run-mega-diagnostic.mjs'), 'utf8');
  assert.doesNotMatch(megaSrc, /\bpgSelectNode\s*\(/);
  assert.match(megaSrc, /pgSelectNodeById\(firstNode\.id\)/);
  assert.match(megaSrc, /SIDECAR_TOKEN:\s*process\.env\.SIDECAR_TOKEN/);
  assert.match(megaSrc, /ANTIGRAVITY_SIDECAR_UI_TOKEN:\s*process\.env\.ANTIGRAVITY_SIDECAR_UI_TOKEN/);
  assert.match(megaSrc, /startSidecarPanel\(\{\s*port:\s*0,\s*SidecarAppClass:\s*SidecarAppCls,\s*expectedToken:\s*''\s*\}\)/);
  assert.match(megaSrc, /\(!graphRes\.hasSelectableNode\s*\|\|\s*Boolean\(graphRes\.selectedId\)\)/);
});

test('AUD-450, AUD-451 & AUD-452: capture-live-media isolates sidecar tokens, closes knowledgeHub before tmpDir rm and catches load2', () => {
  const src = fs.readFileSync(path.join(ROOT_DIR, 'scripts', 'capture-live-media.mjs'), 'utf8');
  assert.match(src, /SIDECAR_TOKEN:\s*process\.env\.SIDECAR_TOKEN/);
  assert.match(src, /ANTIGRAVITY_SIDECAR_UI_TOKEN:\s*process\.env\.ANTIGRAVITY_SIDECAR_UI_TOKEN/);
  assert.match(src, /delete process\.env\.SIDECAR_TOKEN;/);
  assert.match(src, /delete process\.env\.ANTIGRAVITY_SIDECAR_UI_TOKEN;/);
  assert.match(src, /startSidecarPanel\(\{\s*port:\s*0,\s*SidecarAppClass:\s*SidecarAppCls,\s*expectedToken:\s*''\s*\}\)/);
  assert.match(src, /const load2 = cdp\.waitForEvent\('Page\.loadEventFired',\s*15000\);\s*\r?\n\s*load2\.catch\(\(\) => \{\}\);/);
  assert.match(src, /knowledgeHub\?\.close\?\.\(\);[\s\S]*?fs\.rmSync\(tmpDir/);
});

test('AUD-455, AUD-456, AUD-457 & AUD-458: capture-shorts-ru-media drains pipes, times out fetch, isolates token/hydration and uses pgSelectNodeById', () => {
  const src = fs.readFileSync(path.join(ROOT_DIR, 'scripts', 'capture-shorts-ru-media.mjs'), 'utf8');
  assert.match(src, /cleanupListeners\(\);\s*\r?\n\s*proc\.stdout\?\.resume\?\.\(\);\s*\r?\n\s*proc\.stderr\?\.resume\?\.\(\);/);
  assert.match(src, /fetch\(`http:\/\/127\.0\.0\.1:\$\{cdpPort\}\/json\/list`,\s*\{\s*signal:\s*AbortSignal\.timeout\(/);
  assert.match(src, /SIDECAR_TOKEN:\s*process\.env\.SIDECAR_TOKEN/);
  assert.match(src, /startSidecarPanel\(\{\s*port:\s*0,\s*SidecarAppClass:\s*SidecarAppCls,\s*expectedToken:\s*''\s*\}\)/);
  assert.match(src, /throw new Error\('Panel UI hydration timeout'\)/);
  assert.doesNotMatch(src, /\bpgSelectNode\s*\(/);
  assert.match(src, /pgSelectNodeById\(node\.id\)/);
  assert.match(src, /pgSelectNodeById\(hubId\)/);
  assert.match(src, /const savedCamX = pgState\.camX;[\s\S]*?pgSelectNodeById\(node\.id\);[\s\S]*?pgState\.camX = savedCamX;/);
});

test('AUD-650, AUD-651 & AUD-652: capture-showcase-8m-media checks webglActive/renderMode, preserves composerMirror spans and closes ramEngine & knowledgeHub', () => {
  const src = fs.readFileSync(path.join(ROOT_DIR, 'scripts', 'capture-showcase-8m-media.mjs'), 'utf8');
  assert.doesNotMatch(src, /useWebgl/);
  assert.match(src, /!pgState\.webglActive\s*&&\s*pgState\.renderMode\s*!==\s*'webgl2'/);
  assert.doesNotMatch(src, /mirror\.innerHTML\s*=/);
  assert.match(src, /composerMirrorTyped/);
  assert.match(src, /composerMirrorGhost/);
  assert.match(src, /let ramEngine = null;/);
  assert.match(src, /ramEngine\?\.close\?\.\(\);[\s\S]*?knowledgeHub\?\.close\?\.\(\);[\s\S]*?fs\.rmSync\(tmpDir/);
  assert.match(src, /tmpDir cleanup failed/);
});

test('AUD-461, AUD-463 & AUD-464: render-promo-video resumes pipes, validates promo frames and wraps ffmpeg with timeout & stderr', async () => {
  const { assertPromoFramesPresent, runFfmpegSync } = await import('../scripts/render-promo-video.mjs');
  const promoSrc = fs.readFileSync(path.join(ROOT_DIR, 'scripts', 'render-promo-video.mjs'), 'utf8');
  assert.match(promoSrc, /cleanupListeners[\s\S]*?proc\.stderr\?\.resume\?\.\(\);[\s\S]*?proc\.stdout\?\.resume\?\.\(\);/);
  assert.doesNotMatch(promoSrc, /execFileSync\('ffmpeg'/);

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'amr-wave2g-promo-'));
  try {
    assert.throws(
      () => assertPromoFramesPresent(tmpRoot),
      /Missing captured promo frames.*capture-live-media\.mjs/i
    );
    fs.mkdirSync(path.join(tmpRoot, 'cockpit'), { recursive: true });
    fs.mkdirSync(path.join(tmpRoot, 'map'), { recursive: true });
    fs.writeFileSync(path.join(tmpRoot, 'cockpit', 'frame-0001.png'), 'png');
    fs.writeFileSync(path.join(tmpRoot, 'map', 'frame-0001.png'), 'png');
    assert.doesNotThrow(() => assertPromoFramesPresent(tmpRoot));
    assert.throws(
      () => assertPromoFramesPresent(tmpRoot, { clips: { cockpitFrameCount: 10, mapFrameCount: 1 } }),
      /Incomplete cockpit promo frames \(1\/10\)/
    );
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }

  let capturedOpts = null;
  assert.throws(
    () =>
      runFfmpegSync(['-version'], {
        timeoutMs: 1234,
        label: 'ffmpeg test mux',
        execFileSyncImpl(_bin, _args, opts) {
          capturedOpts = opts;
          const err = new Error('Command failed');
          err.status = 1;
          err.stderr = 'Invalid codec parameters';
          throw err;
        },
      }),
    /ffmpeg test mux failed \(exit=1\): Invalid codec parameters/
  );
  assert.equal(capturedOpts.timeout, 1234);
  assert.equal(capturedOpts.encoding, 'utf8');
});

test('AUD-424 & AUD-425: render-shorts-ru strips <breath> for non-Gemini TTS and rescales overflowing chapters', async () => {
  const { sanitizeTtsTextForProvider, alignShortsTimeline } = await import('../scripts/render-shorts-ru.mjs');
  assert.equal(
    sanitizeTtsTextForProvider('<breath> Тяжёлая <pause/> модель', { hasGeminiKey: false }),
    'Тяжёлая модель'
  );
  assert.equal(
    sanitizeTtsTextForProvider('<breath> Тяжёлая модель', { hasGeminiKey: true }),
    '<breath> Тяжёлая модель'
  );

  // Single-take overflow (> 20.82s) must produce strictly increasing chapter bounds within 20.00s
  const singleTakeOverflow = Array.from({ length: 5 }, (_, i) => ({
    id: `s${i + 1}`,
    singleTake: true,
    audioPath: 'mono.wav',
    engine: 'gemini',
    monologueSpeechStartMs: 0,
    monologueSpeechEndMs: 29500,
    monologueDurationSec: 30.0,
    speechStartMs: i * 5900,
    speechEndMs: (i + 1) * 5900 - 100,
    words: [],
  }));
  const stRes = alignShortsTimeline(singleTakeOverflow);
  assert.equal(stRes.chapters[0].start, 0);
  assert.equal(stRes.chapters[stRes.chapters.length - 1].end, 20);
  for (let i = 0; i < stRes.chapters.length; i++) {
    assert.ok(stRes.chapters[i].start < stRes.chapters[i].end, `single-take ch${i} invalid`);
    if (i > 0) assert.equal(stRes.chapters[i].start, stRes.chapters[i - 1].end);
  }

  // Multi-segment overflow + short rawTts (<5) must rescale earlier chapters (<20) instead of scale=1.0
  const multiOverflow = [
    { id: 's1', engine: 'edge', audioPath: '1.wav', durationSec: 9.0, speechStartMs: 0, speechEndMs: 8800, words: [] },
    { id: 's2', engine: 'edge', audioPath: '2.wav', durationSec: 9.0, speechStartMs: 0, speechEndMs: 8800, words: [] },
    { id: 's3', engine: 'edge', audioPath: '3.wav', durationSec: 9.0, speechStartMs: 0, speechEndMs: 8800, words: [] },
  ];
  const msRes = alignShortsTimeline(multiOverflow);
  assert.equal(msRes.chapters.length, 5);
  assert.equal(msRes.chapters[0].start, 0);
  assert.equal(msRes.chapters[4].end, 20);
  assert.ok(msRes.chapters[3].end < 20, `Expected rescaled ch4.end < 20, got ${msRes.chapters[3].end}`);
  for (let i = 0; i < msRes.chapters.length; i++) {
    assert.ok(msRes.chapters[i].start < msRes.chapters[i].end, `multi ch${i} invalid`);
    if (i > 0) assert.equal(msRes.chapters[i].start, msRes.chapters[i - 1].end);
  }
});

test('AUD-658, AUD-660 & AUD-744: render-showcase-8m-ru validates chapter cache/concat, drains non-zero ffmpeg errors, kills on non-win32 and settles aborted workers', async () => {
  const {
    computeChapterCacheKey,
    selectPendingChapterJobs,
    createFfmpegPipeController: createShowcaseFf,
    runChapterWorkerPool,
  } = await import('../scripts/render-showcase-8m-ru.mjs');

  const src = fs.readFileSync(path.join(ROOT_DIR, 'scripts', 'render-showcase-8m-ru.mjs'), 'utf8');
  const mediaRuntimeSrc = fs.readFileSync(path.join(ROOT_DIR, 'scripts', 'lib', 'media-runtime.mjs'), 'utf8');
  assert.match(src, /if\s*\(onlyChapter\)\s*\{[\s\S]*?return;/);
  assert.match(src, /createSharedFfmpegPipeController\(/);
  assert.match(mediaRuntimeSrc, /if\s*\(!ff\.killed\s*&&\s*ff\.exitCode\s*==\s*null\s*&&\s*ff\.signalCode\s*==\s*null\)\s*ff\.kill\('SIGKILL'\)/);

  // AUD-658: cache key changes with frame/audio/htmlHash; --chapter selects only target chapter
  const k1 = computeChapterCacheKey({
    chapter: { id: 'ch01' },
    startFrame: 0,
    endFrame: 300,
    scenes: [{ id: 'sc1', chapterId: 'ch01', startSec: 0, endSec: 10, durationSec: 10, audioDurationSec: 9.5 }],
    htmlHash: 'hashA',
  });
  const k2 = computeChapterCacheKey({
    chapter: { id: 'ch01' },
    startFrame: 0,
    endFrame: 300,
    scenes: [{ id: 'sc1', chapterId: 'ch01', startSec: 0, endSec: 10, durationSec: 10, audioDurationSec: 11.2 }],
    htmlHash: 'hashA',
  });
  assert.notEqual(k1, k2);

  const jobs = [
    { chapter: { id: 'ch01' }, outMp4Path: 'ch01.mp4', cacheMetaPath: 'ch01.mp4.cache.json', cacheKey: k1 },
    { chapter: { id: 'ch02' }, outMp4Path: 'ch02.mp4', cacheMetaPath: 'ch02.mp4.cache.json', cacheKey: 'k2' },
  ];
  const onlyCh02 = selectPendingChapterJobs(jobs, { onlyChapter: 'ch02' });
  assert.deepEqual(onlyCh02.map((j) => j.chapter.id), ['ch02']);
  const staleCache = selectPendingChapterJobs(jobs, {
    statFile: () => ({ size: 100000 }),
    readCacheKey: (p) => (p.includes('ch01') ? 'old-stale-hash' : 'k2'),
  });
  assert.deepEqual(staleCache.map((j) => j.chapter.id), ['ch01']);

  // AUD-660: non-zero exit rejects active drain waiter immediately with FFmpeg error
  const drainWaiter = new EventEmitter();
  drainWaiter.writableEnded = false;
  drainWaiter.destroyed = false;
  drainWaiter.write = () => false; // force backpressure drain wait
  drainWaiter.end = () => {};
  drainWaiter.destroy = () => { drainWaiter.destroyed = true; };
  const fakeFf = new EventEmitter();
  fakeFf.stdin = drainWaiter;
  fakeFf.stderr = new EventEmitter();
  fakeFf.killed = false;
  fakeFf.exitCode = null;
  let sigkillCount = 0;
  fakeFf.kill = (sig) => { if (sig === 'SIGKILL') sigkillCount += 1; fakeFf.killed = true; };

  const ctrl = createShowcaseFf(fakeFf);
  const writePromise = ctrl.writeFrame(Buffer.from('frame'));
  fakeFf.stderr.emit('data', Buffer.from('codec fail stderr'));
  fakeFf.exitCode = 1;
  fakeFf.emit('close', 1);
  await assert.rejects(writePromise, /FFmpeg failed \(1\): codec fail stderr/);

  // Active (not yet exited) process must receive SIGKILL on abort()
  const liveFf = new EventEmitter();
  liveFf.stdin = { destroy() {} };
  liveFf.stderr = new EventEmitter();
  liveFf.killed = false;
  liveFf.exitCode = null;
  liveFf.kill = (sig) => { if (sig === 'SIGKILL') sigkillCount += 1; liveFf.killed = true; };
  const liveCtrl = createShowcaseFf(liveFf);
  liveCtrl.abort();
  assert.equal(sigkillCount, 1);

  // AUD-744: failing worker aborts active handles and waits for all workers to settle before rejecting
  let siblingSettled = false;
  let abortedHandles = 0;
  await assert.rejects(
    runChapterWorkerPool([{ id: 1 }, { id: 2 }, { id: 3 }], {
      concurrency: 2,
      async renderJob(job, _wId, ctx) {
        const handle = { abort() { abortedHandles += 1; } };
        ctx.registerHandle(handle);
        try {
          if (job.id === 1) {
            await new Promise((r) => setTimeout(r, 15));
            throw new Error('worker-1-boom');
          }
          await new Promise((r) => setTimeout(r, 60));
          siblingSettled = true;
        } finally {
          ctx.unregisterHandle(handle);
        }
      },
    }),
    /worker-1-boom/
  );
  assert.equal(siblingSettled, true, 'All workers must settle before worker pool rejects');
  assert.ok(abortedHandles >= 1, 'Active handles must be aborted on first worker failure');
});

test('Shared media-runtime helpers and encodeStereoPcm16Wav clamp preserve contracts and edge safety', async () => {
  const { decodeMonoWavSamples, createFfmpegPipeController } = await import('../scripts/lib/media-runtime.mjs');
  const { encodeStereoPcm16Wav } = await import(
    '../skills/programmatic-video-studio/scripts/compose-video-sfx.mjs'
  );

  // Short/invalid WAV buffers return empty Float32Array instead of throwing
  assert.equal(decodeMonoWavSamples(null).length, 0);
  assert.equal(decodeMonoWavSamples(Buffer.alloc(12)).length, 0);

  // Round-trip mono PCM16 decode (3 samples: 0, +0.5, -0.5)
  const monoBuf = Buffer.alloc(44 + 6);
  monoBuf.write('RIFF', 0, 'ascii');
  monoBuf.writeUInt32LE(36 + 6, 4);
  monoBuf.write('WAVE', 8, 'ascii');
  monoBuf.write('fmt ', 12, 'ascii');
  monoBuf.writeUInt32LE(16, 16);
  monoBuf.writeUInt16LE(1, 20);
  monoBuf.writeUInt16LE(1, 22);
  monoBuf.writeUInt32LE(48000, 24);
  monoBuf.writeUInt32LE(96000, 28);
  monoBuf.writeUInt16LE(2, 32);
  monoBuf.writeUInt16LE(16, 34);
  monoBuf.write('data', 36, 'ascii');
  monoBuf.writeUInt32LE(6, 40);
  monoBuf.writeInt16LE(0, 44);
  monoBuf.writeInt16LE(16384, 46);
  monoBuf.writeInt16LE(-16384, 48);
  const decoded = decodeMonoWavSamples(monoBuf);
  assert.equal(decoded.length, 3);
  assert.ok(Math.abs(decoded[1] - 0.5) < 0.001);
  assert.ok(Math.abs(decoded[2] + 0.5) < 0.001);

  // encodeStereoPcm16Wav honors custom clamp and caps invalid/over-1 clamp values safely
  const clampedWav = encodeStereoPcm16Wav(new Float32Array([1.5]), new Float32Array([-1.5]), 48000, { clamp: 0.98 });
  assert.equal(clampedWav.readInt16LE(44), Math.round(0.98 * 32767));
  assert.equal(clampedWav.readInt16LE(46), Math.round(-0.98 * 32767));
  const cappedWav = encodeStereoPcm16Wav(new Float32Array([1.5]), new Float32Array([-1.5]), 48000, { clamp: 2.5 });
  assert.equal(cappedWav.readInt16LE(44), 32767);
  assert.equal(cappedWav.readInt16LE(46), -32767);

  // createFfmpegPipeController respects errorPrefix on non-zero exit
  const proc = spawn(process.execPath, ['-e', 'process.exit(2)'], {
    stdio: ['pipe', 'ignore', 'pipe'],
    windowsHide: true,
  });
  const ctrl = createFfmpegPipeController(proc, { errorPrefix: 'Custom FFmpeg failure' });
  await assert.rejects(ctrl.finish(), /Custom FFmpeg failure \(2\)/);
  assert.doesNotThrow(() => ctrl.abort());
});






