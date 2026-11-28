import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  maintainCacheDir,
  runInstall,
} from '../install.js';
import { syncVersionFiles } from '../scripts/bump-version.mjs';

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
