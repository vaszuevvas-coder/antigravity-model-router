import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const RU_BAT_SRC = path.join(ROOT_DIR, 'Установить плагин.bat');
const isWin = process.platform === 'win32';

function makeTempWorkspace(prefix = 'amr-ru-bat-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function copyRuBatWithStubInstallJs(tmpDir, markerFile) {
  const batDst = path.join(tmpDir, 'Установить плагин.bat');
  fs.copyFileSync(RU_BAT_SRC, batDst);
  const installStub = `
    import fs from 'node:fs';
    fs.writeFileSync(${JSON.stringify(markerFile)}, JSON.stringify({ argv: process.argv.slice(2), execPath: process.execPath }));
  `;
  fs.writeFileSync(path.join(tmpDir, 'install.js'), installStub, 'utf8');
  return batDst;
}

function runRuBat(batPath, args, envOverrides = {}, spawnOpts = {}) {
  const systemRoot = process.env.SystemRoot || 'C:\\Windows';
  const basePath = `${systemRoot}\\System32;${systemRoot}`;
  const env = {
    SystemRoot: systemRoot,
    COMSPEC: process.env.COMSPEC || `${systemRoot}\\System32\\cmd.exe`,
    TEMP: os.tmpdir(),
    TMP: os.tmpdir(),
    PATH: basePath,
    ...envOverrides,
  };
  return spawnSync('cmd.exe', ['/d', '/c', batPath, ...args], {
    cwd: path.dirname(batPath),
    env,
    encoding: 'utf8',
    timeout: 15000,
    windowsHide: true,
    ...spawnOpts,
  });
}

test('AUD-901: :CHECK_NODE_CANDIDATE handles paths with parentheses (Program Files (x86)) and & without syntax crash or command injection', { skip: !isWin }, () => {
  const tmpDir = makeTempWorkspace('amr-aud901-');
  try {
    const markerFile = path.join(tmpDir, 'install-called.json');
    const batPath = copyRuBatWithStubInstallJs(tmpDir, markerFile);

    // 1) Program Files (x86) directory containing a real Node 22+ binary (copied from process.execPath)
    const pf86 = path.join(tmpDir, 'Program Files (x86)');
    const nodeDir86 = path.join(pf86, 'nodejs');
    fs.mkdirSync(nodeDir86, { recursive: true });
    fs.copyFileSync(process.execPath, path.join(nodeDir86, 'node.exe'));

    const res86 = runRuBat(batPath, ['--silent'], {
      'ProgramFiles(x86)': pf86,
      ProgramFiles: path.join(tmpDir, 'empty-pf'),
      LOCALAPPDATA: path.join(tmpDir, 'empty-local'),
      USERPROFILE: path.join(tmpDir, 'empty-profile'),
    });
    assert.equal(res86.status, 0, `Expected exit 0 with ProgramFiles(x86), got ${res86.status}. stderr=${res86.stderr} stdout=${res86.stdout}`);
    assert.equal(fs.existsSync(markerFile), true, 'Expected stub install.js to run via Node in Program Files (x86)');
    const info86 = JSON.parse(fs.readFileSync(markerFile, 'utf8'));
    assert.equal(path.resolve(info86.execPath).toLowerCase(), path.resolve(path.join(nodeDir86, 'node.exe')).toLowerCase());

    // 2) Path containing '&' and injection payload in directory name
    fs.unlinkSync(markerFile);
    const safeAmpDir = path.join(tmpDir, 'A & echo PWNED_INJECTED & B', 'nodejs');
    fs.mkdirSync(safeAmpDir, { recursive: true });
    fs.copyFileSync(process.execPath, path.join(safeAmpDir, 'node.exe'));

    const resAmp = runRuBat(batPath, ['--silent'], {
      ProgramFiles: path.join(tmpDir, 'A & echo PWNED_INJECTED & B'),
      'ProgramFiles(x86)': path.join(tmpDir, 'empty-pf86'),
      LOCALAPPDATA: path.join(tmpDir, 'empty-local'),
      USERPROFILE: path.join(tmpDir, 'empty-profile'),
    });
    assert.equal(resAmp.status, 0, `Expected exit 0 with & in path, got ${resAmp.status}. stderr=${resAmp.stderr} stdout=${resAmp.stdout}`);
    assert.equal(resAmp.stdout.includes('PWNED_INJECTED'), false, `Command injection detected in stdout: ${resAmp.stdout}`);
    assert.equal(resAmp.stderr.includes('unexpected'), false, `cmd.exe parse error in stderr: ${resAmp.stderr}`);
    assert.equal(fs.existsSync(markerFile), true, 'Expected stub install.js to run via Node in path containing &');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('AUD-902: --dry-run, --status, status, --uninstall, uninstall, and /U do not invoke winget when Node 22+ is absent', { skip: !isWin }, () => {
  const tmpDir = makeTempWorkspace('amr-aud902-');
  try {
    const markerFile = path.join(tmpDir, 'install-called.json');
    const batPath = copyRuBatWithStubInstallJs(tmpDir, markerFile);

    // Create a mock winget.cmd in a stub bin dir on PATH that records any invocation
    const fakeBin = path.join(tmpDir, 'fake-bin');
    fs.mkdirSync(fakeBin, { recursive: true });
    const wingetLog = path.join(tmpDir, 'winget-called.log');
    fs.writeFileSync(
      path.join(fakeBin, 'winget.cmd'),
      `@echo off\r\necho WINGET_CALLED %* >> "${wingetLog}"\r\nexit /b 0\r\n`,
      'utf8'
    );

    const systemRoot = process.env.SystemRoot || 'C:\\Windows';
    const noNodeEnv = {
      PATH: `${fakeBin};${systemRoot}\\System32;${systemRoot}`,
      ProgramFiles: path.join(tmpDir, 'empty-pf'),
      'ProgramFiles(x86)': path.join(tmpDir, 'empty-pf86'),
      LOCALAPPDATA: path.join(tmpDir, 'empty-local'),
      USERPROFILE: path.join(tmpDir, 'empty-profile'),
      NVM_SYMLINK: '',
      VOLTA_HOME: '',
    };

    const nonInstallCases = [
      ['--dry-run', '--silent'],
      ['--status', '--silent'],
      ['status', '--silent'],
      ['--uninstall', '--silent'],
      ['uninstall', '--silent'],
      ['/U', '/S'],
      ['--target', 'C:\\some (x86) & dir', '--dry-run', '--silent'],
    ];

    for (const args of nonInstallCases) {
      if (fs.existsSync(wingetLog)) fs.unlinkSync(wingetLog);
      const res = runRuBat(batPath, args, noNodeEnv);
      assert.equal(res.status, 1, `Expected exit 1 when Node absent for ${args.join(' ')}, got ${res.status}`);
      assert.equal(
        fs.existsSync(wingetLog),
        false,
        `winget MUST NOT be invoked for non-install args: ${args.join(' ')}`
      );
    }

    // Interactive (non-silent) --dry-run must also skip winget prompt completely
    if (fs.existsSync(wingetLog)) fs.unlinkSync(wingetLog);
    const resInteractiveDryRun = runRuBat(batPath, ['--dry-run'], noNodeEnv, { input: 'Y\r\n\r\n' });
    assert.equal(resInteractiveDryRun.status, 1, `Expected exit 1 for interactive --dry-run without Node, got ${resInteractiveDryRun.status}`);
    assert.equal(fs.existsSync(wingetLog), false, 'winget MUST NOT be invoked for interactive --dry-run');

    // Verify normal silent install (including --target status, where 'status' is a value, NOT the status subcommand!) DOES allow winget
    for (const installArgs of [['--silent'], ['--target', 'status', '--silent'], ['--lang', 'uninstall', '--silent']]) {
      if (fs.existsSync(wingetLog)) fs.unlinkSync(wingetLog);
      const res = runRuBat(batPath, installArgs, noNodeEnv);
      assert.equal(res.status, 1, `Expected exit 1 when Node still absent after mock winget for ${installArgs.join(' ')}`);
      assert.equal(
        fs.existsSync(wingetLog),
        true,
        `Expected winget to be invoked for real install args: ${installArgs.join(' ')}`
      );
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
