import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { runInstall } from '../install.js';
import { registerSuiteLifecycle } from './helpers/router-test-env.mjs';

registerSuiteLifecycle(test);

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');
const isWin = process.platform === 'win32';

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function stageBatWithStubInstallJs(batFileName, tmpDir, markerFile) {
  const batDst = path.join(tmpDir, batFileName);
  fs.copyFileSync(path.join(ROOT_DIR, batFileName), batDst);
  const stub = `
import fs from 'node:fs';
fs.writeFileSync(${JSON.stringify(markerFile)}, JSON.stringify({ argv: process.argv.slice(2) }));
`;
  fs.writeFileSync(path.join(tmpDir, 'install.js'), stub, 'utf8');
  return batDst;
}

test('AUD-496: copyRecursive only calibrates/merges root router-state.json and mcp_config.json (depth === 0)', () => {
  const tmpRoot = makeTempDir('amr-aud496-');
  try {
    const srcRoot = path.join(tmpRoot, 'src');
    const destRoot = path.join(tmpRoot, 'dest');

    const nestedStateDir = path.join(srcRoot, 'skills', 'demo-skill', 'examples');
    const nestedMcpDir = path.join(srcRoot, 'skills', 'demo-skill', 'references');
    fs.mkdirSync(nestedStateDir, { recursive: true });
    fs.mkdirSync(nestedMcpDir, { recursive: true });

    fs.writeFileSync(
      path.join(srcRoot, 'plugin.json'),
      JSON.stringify({ name: 'antigravity-model-router', version: '4.12.8' }, null, 2),
      'utf8'
    );
    fs.writeFileSync(
      path.join(srcRoot, 'router-state.json'),
      JSON.stringify({ uiLanguage: 'en', subscriptionTier: 'pro', ramMaxBudgetMb: 4096 }, null, 2),
      'utf8'
    );
    fs.writeFileSync(
      path.join(srcRoot, 'mcp_config.json'),
      JSON.stringify({
        mcpServers: {
          'ram-memory': { command: 'node', args: ['--max-old-space-size=4096', './core/ram-memory-mcp.mjs'] },
        },
      }, null, 2),
      'utf8'
    );

    const nestedStateRaw = JSON.stringify({ exampleOnly: true, subscriptionTier: 'sample-only', ramMaxBudgetMb: 123 }, null, 2) + '\n';
    const nestedMcpRaw = '["non-object-sample-mcp-array"]\n';
    fs.writeFileSync(path.join(nestedStateDir, 'router-state.json'), nestedStateRaw, 'utf8');
    fs.writeFileSync(path.join(nestedMcpDir, 'mcp_config.json'), nestedMcpRaw, 'utf8');

    // Seed an external backup so any leak of fallbackExistingState into nested router-state.json is detected
    const extBackupPath = path.join(tmpRoot, 'antigravity-model-router-state.backup.json');
    fs.writeFileSync(
      extBackupPath,
      JSON.stringify({
        uiLanguage: 'ru',
        subscriptionTier: 'ultra',
        onboardingCompleted: true,
        hardwareProfiled: true,
        ramMaxBudgetMb: 6144,
      }, null, 2),
      'utf8'
    );

    const res = runInstall({ srcRoot, targetDir: destRoot, silent: true, lang: 'en' });
    assert.equal(res.ok, true, `Expected install to succeed, got error: ${res.error}`);
    assert.equal(res.restoredFromBackup, true);

    // Nested sample files must be copied verbatim without calibration, backup leak, or MCP validation failure
    assert.equal(
      fs.readFileSync(path.join(destRoot, 'skills', 'demo-skill', 'examples', 'router-state.json'), 'utf8'),
      nestedStateRaw
    );
    assert.equal(
      fs.readFileSync(path.join(destRoot, 'skills', 'demo-skill', 'references', 'mcp_config.json'), 'utf8'),
      nestedMcpRaw
    );

    // Root router-state.json and root mcp_config.json must still be merged/calibrated normally
    const rootState = JSON.parse(fs.readFileSync(path.join(destRoot, 'router-state.json'), 'utf8'));
    assert.equal(rootState.subscriptionTier, 'ultra');
    assert.equal(rootState.onboardingCompleted, true);

    const rootMcp = JSON.parse(fs.readFileSync(path.join(destRoot, 'mcp_config.json'), 'utf8'));
    const expectedEntry = path.join(destRoot, 'core', 'ram-memory-mcp.mjs');
    assert.equal(rootMcp.mcpServers['ram-memory'].args.includes(expectedEntry), true);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('AUD-500: runInstall surfaces syncMcpRamBudget false return as a warning when mcp_config.json exists', () => {
  const tmpRoot = makeTempDir('amr-aud500-');
  try {
    // 1. In-place install with malformed/invalid mcp_config.json -> syncMcpRamBudget returns false -> warning recorded
    const badMcpDir = path.join(tmpRoot, 'inplace-bad-mcp');
    fs.mkdirSync(badMcpDir, { recursive: true });
    fs.writeFileSync(path.join(badMcpDir, 'plugin.json'), JSON.stringify({ name: 'antigravity-model-router', version: '4.12.8' }), 'utf8');
    fs.writeFileSync(path.join(badMcpDir, 'router-state.json'), JSON.stringify({ uiLanguage: 'en', ramMaxBudgetMb: 4096 }), 'utf8');
    fs.writeFileSync(path.join(badMcpDir, 'mcp_config.json'), JSON.stringify({ mcpServers: {} }), 'utf8');

    const badRes = runInstall({ srcRoot: badMcpDir, targetDir: badMcpDir, silent: true, lang: 'en' });
    assert.equal(badRes.ok, true);
    assert.equal(badRes.inPlace, true);
    assert.equal(
      Array.isArray(badRes.warnings) && badRes.warnings.some((w) => w.includes('syncMcpRamBudget')),
      true,
      `Expected syncMcpRamBudget warning when mcp_config.json fails sync, got warnings=${JSON.stringify(badRes.warnings)}`
    );

    // 2. Counterfactual: in-place install with no mcp_config.json -> no spurious warning
    const noMcpDir = path.join(tmpRoot, 'inplace-no-mcp');
    fs.mkdirSync(noMcpDir, { recursive: true });
    fs.writeFileSync(path.join(noMcpDir, 'plugin.json'), JSON.stringify({ name: 'antigravity-model-router', version: '4.12.8' }), 'utf8');
    fs.writeFileSync(path.join(noMcpDir, 'router-state.json'), JSON.stringify({ uiLanguage: 'en', ramMaxBudgetMb: 4096 }), 'utf8');

    const noMcpRes = runInstall({ srcRoot: noMcpDir, targetDir: noMcpDir, silent: true, lang: 'en' });
    assert.equal(noMcpRes.ok, true);
    assert.equal(
      noMcpRes.warnings.some((w) => w.includes('syncMcpRamBudget')),
      false,
      `Must not emit syncMcpRamBudget warning when mcp_config.json does not exist: ${JSON.stringify(noMcpRes.warnings)}`
    );
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('AUD-498: runInstall logs internal backup source path when restoring from .cache/router-state.backup.json', () => {
  const tmpRoot = makeTempDir('amr-aud498-');
  try {
    const destRoot = path.join(tmpRoot, 'antigravity-model-router');
    const first = runInstall({ targetDir: destRoot, silent: true, lang: 'en' });
    assert.equal(first.ok, true);

    const destStatePath = path.join(destRoot, 'router-state.json');
    const customState = {
      ...JSON.parse(fs.readFileSync(destStatePath, 'utf8')),
      subscriptionTier: 'ultra',
      onboardingCompleted: true,
      hardwareProfiled: true,
    };
    fs.writeFileSync(destStatePath, JSON.stringify(customState, null, 2) + '\n', 'utf8');

    // Second install seeds internal .cache/router-state.backup.json
    const seed = runInstall({ targetDir: destRoot, silent: true, lang: 'en' });
    assert.equal(seed.ok, true);

    const internalBackupPath = path.join(destRoot, '.cache', 'router-state.backup.json');
    const externalBackupPath = path.join(tmpRoot, 'antigravity-model-router-state.backup.json');
    assert.equal(fs.existsSync(internalBackupPath), true);
    if (fs.existsSync(externalBackupPath)) fs.unlinkSync(externalBackupPath);

    // Corrupt live router-state.json so restore triggers from internal backup
    fs.writeFileSync(destStatePath, '{corrupted', 'utf8');

    const cliOut = execFileSync(
      process.execPath,
      [path.join(ROOT_DIR, 'install.js'), '--target', destRoot, '--lang=en'],
      { cwd: ROOT_DIR, encoding: 'utf8', timeout: 25000 }
    );
    assert.equal(
      cliOut.includes(`User settings restored from backup: ${internalBackupPath}`),
      true,
      `Expected log to report internal backup path (${internalBackupPath}), got:\n${cliOut}`
    );
    assert.equal(
      cliOut.includes(`User settings restored from backup: ${externalBackupPath}`),
      false,
      `Log must not report unread external backup path (${externalBackupPath})`
    );
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('AUD-499: install.js CLI executes when invoked via directory symlink/junction or Windows 8.3 short path', () => {
  const tmpRoot = makeTempDir('amr-aud499-');
  try {
    const linkDir = path.join(tmpRoot, 'repo-link');
    const fakeTarget = path.join(tmpRoot, 'status-target');
    fs.symlinkSync(ROOT_DIR, linkDir, isWin ? 'junction' : 'dir');

    const linkedOut = execFileSync(
      process.execPath,
      [path.join(linkDir, 'install.js'), '--status', '--json', '--target', fakeTarget],
      { cwd: tmpRoot, encoding: 'utf8', timeout: 15000 }
    );
    assert.ok(linkedOut.trim().length > 0, 'CLI via symlink/junction must not silently exit without output');
    const parsed = JSON.parse(linkedOut.trim());
    assert.equal(parsed.installed, false);
    assert.equal(path.resolve(parsed.targetDir).toLowerCase(), path.resolve(fakeTarget).toLowerCase());

    if (isWin) {
      const shortProbe = spawnSync(
        'cmd.exe',
        ['/d', '/c', `"for %I in ("${ROOT_DIR}") do @echo %~sI"`],
        {
          encoding: 'utf8',
          windowsHide: true,
          windowsVerbatimArguments: true,
          timeout: 10000,
        }
      );
      const shortDir = String(shortProbe.stdout || '').trim().replace(/^"+|"+$/g, '');
      if (shortDir && fs.existsSync(path.join(shortDir, 'install.js')) && shortDir.toLowerCase() !== ROOT_DIR.toLowerCase()) {
        const shortOut = execFileSync(
          process.execPath,
          [path.join(shortDir, 'install.js'), '--status', '--json', '--target', fakeTarget],
          { cwd: tmpRoot, encoding: 'utf8', timeout: 15000 }
        );
        assert.ok(shortOut.trim().length > 0, 'CLI via Windows 8.3 short path must execute');
        const shortParsed = JSON.parse(shortOut.trim());
        assert.equal(shortParsed.installed, false);
      }
    }
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('AUD-907: install.bat parses flags token-by-token without substring false positives, recognizes status/uninstall, and prevents cmd injection', () => {
  const buf = fs.readFileSync(path.join(ROOT_DIR, 'install.bat'));
  assert.equal(buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf, false, 'install.bat must have no UTF-8 BOM');
  assert.equal(/(?<!\r)\n/.test(buf.toString('latin1')), false, 'install.bat must remain CRLF-only');
  const text = buf.toString('utf8');
  assert.equal(text.includes('set _ARGS_RAW='), false, 'install.bat must not expand unquoted %* into _ARGS_RAW');
  assert.equal(text.includes('call :DETECT_FLAGS %*'), false, 'install.bat must not re-parse unquoted %* via call');

  if (!isWin) return;

  const tmpRoot = makeTempDir('amr-aud907-');
  try {
    const enDir = path.join(tmpRoot, 'en');
    fs.mkdirSync(enDir, { recursive: true });

    const enMarker = path.join(enDir, 'argv.json');
    stageBatWithStubInstallJs('install.bat', enDir, enMarker);

    // AUD-907 (1): --target="C:\tmp\foo --help bar" must NOT trigger HELP_MODE or suppress banner
    const enHelpRes = spawnSync(
      'cmd.exe',
      ['/d', '/c', '""install.bat" --dry-run --silent --target="C:\\tmp\\foo --help bar""'],
      { cwd: enDir, encoding: 'utf8', windowsVerbatimArguments: true, windowsHide: true, timeout: 15000 }
    );
    assert.equal(enHelpRes.status, 0, `stderr=${enHelpRes.stderr}`);
    assert.match(enHelpRes.stdout, /Installing The Tunnel plugin\.\.\./, '--help inside --target must not suppress install banner');
    assert.deepEqual(JSON.parse(fs.readFileSync(enMarker, 'utf8')).argv, ['--dry-run', '--silent', '--target', 'C:\\tmp\\foo --help bar']);

    // AUD-907 (2): positional uninstall and status subcommands select matching banners
    fs.unlinkSync(enMarker);
    const enUninstRes = spawnSync(
      'cmd.exe',
      ['/d', '/c', '""install.bat" uninstall --dry-run --silent --target="C:\\tmp\\x""'],
      { cwd: enDir, encoding: 'utf8', windowsVerbatimArguments: true, windowsHide: true, timeout: 15000 }
    );
    assert.equal(enUninstRes.status, 0, `stderr=${enUninstRes.stderr}`);
    assert.match(enUninstRes.stdout, /Uninstalling The Tunnel plugin\.\.\./);
    assert.doesNotMatch(enUninstRes.stdout, /Installing The Tunnel plugin\.\.\./);

    fs.unlinkSync(enMarker);
    const enStatusRes = spawnSync(
      'cmd.exe',
      ['/d', '/c', '""install.bat" status --silent --target "C:\\Projects\\App -h 1""'],
      { cwd: enDir, encoding: 'utf8', windowsVerbatimArguments: true, windowsHide: true, timeout: 15000 }
    );
    assert.equal(enStatusRes.status, 0, `stderr=${enStatusRes.stderr}`);
    assert.match(enStatusRes.stdout, /Checking The Tunnel plugin status\.\.\./);
    assert.deepEqual(JSON.parse(fs.readFileSync(enMarker, 'utf8')).argv, ['status', '--silent', '--target', 'C:\\Projects\\App -h 1']);

    // AUD-907 (3): exclamation mark '!' and cmd-escaped ^& in install.bat must be preserved without command injection
    fs.unlinkSync(enMarker);
    const enBangRes = spawnSync(
      'cmd.exe',
      ['/d', '/c', '""install.bat" --target "C:\\tmp\\bang!dir" --status --silent"'],
      { cwd: enDir, encoding: 'utf8', windowsVerbatimArguments: true, windowsHide: true, timeout: 15000 }
    );
    assert.equal(enBangRes.status, 0, `stderr=${enBangRes.stderr}`);
    assert.deepEqual(JSON.parse(fs.readFileSync(enMarker, 'utf8')).argv, ['--target', 'C:\\tmp\\bang!dir', '--status', '--silent']);

    fs.unlinkSync(enMarker);
    const enAmpRes = spawnSync(
      'cmd.exe',
      ['/d', '/c', '""install.bat" --target C:\\tmp\\A^&echo.AUD907_INJECTED --status --silent"'],
      { cwd: enDir, encoding: 'utf8', windowsVerbatimArguments: true, windowsHide: true, timeout: 15000 }
    );
    assert.equal(enAmpRes.status, 0, `stderr=${enAmpRes.stderr}`);
    assert.equal(enAmpRes.stdout.includes('AUD907_INJECTED'), false, `Command injection executed in EN bat: ${enAmpRes.stdout}`);
    assert.deepEqual(JSON.parse(fs.readFileSync(enMarker, 'utf8')).argv, ['--target', 'C:\\tmp\\A&echo.AUD907_INJECTED', '--status', '--silent']);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('AUD-909: install.sh is tracked with executable Git mode 100755 and stays LF-only', () => {
  const stageLine = execFileSync('git', ['ls-files', '--stage', 'install.sh'], {
    cwd: ROOT_DIR,
    encoding: 'utf8',
    timeout: 10000,
  }).trim();
  assert.match(stageLine, /^100755\s+[0-9a-f]{40}\s+0\tinstall\.sh$/, `Expected install.sh mode 100755, got: ${stageLine}`);

  const buf = fs.readFileSync(path.join(ROOT_DIR, 'install.sh'));
  assert.equal(buf[0] === 0xef && buf[1] === 0xbb && buf[2] === 0xbf, false, 'install.sh must have no UTF-8 BOM');
  assert.equal(buf.toString('latin1').includes('\r\n'), false, 'install.sh must remain LF-only');
});
