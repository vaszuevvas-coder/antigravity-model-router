import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');
const INSTALL_SH_PATH = path.join(ROOT_DIR, 'install.sh');

function resolveBashRuntime() {
  if (process.platform !== 'win32') {
    const probe = spawnSync('bash', ['--version'], { encoding: 'utf8' });
    if (probe.status === 0) {
      return { bashExe: 'bash', env: { ...process.env } };
    }
    return null;
  }

  const candidates = [];
  try {
    const gitLocations = execFileSync('where.exe', ['git'], { encoding: 'utf8', windowsHide: true })
      .trim()
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter(Boolean);
    for (const gitExe of gitLocations) {
      const gitRoot = path.dirname(path.dirname(gitExe));
      candidates.push(path.join(gitRoot, 'usr', 'bin', 'bash.exe'));
      candidates.push(path.join(gitRoot, 'usr', 'bin', 'sh.exe'));
    }
  } catch {
    // Ignore when git is not on PATH; fall through to standard Git for Windows paths.
  }
  candidates.push('C:\\Program Files\\Git\\usr\\bin\\bash.exe');
  candidates.push('C:\\Program Files\\Git\\usr\\bin\\sh.exe');

  for (const candidate of candidates) {
    if (!fs.existsSync(candidate)) continue;
    const usrBin = path.dirname(candidate);
    const env = { ...process.env, PATH: `${usrBin}${path.delimiter}${process.env.PATH || ''}` };
    const probe = spawnSync(candidate, ['--version'], { encoding: 'utf8', env, windowsHide: true });
    if (probe.status === 0 && /GNU bash/i.test(probe.stdout)) {
      return { bashExe: candidate, env };
    }
  }
  return null;
}

function toBashPath(fsPath) {
  return process.platform === 'win32' ? fsPath.replace(/\\/g, '/') : fsPath;
}

function normalizePathForCompare(p) {
  const real = fs.realpathSync(p);
  return process.platform === 'win32' ? real.toLowerCase() : real;
}

test('AUD-908: install.sh preserves LF-only / no-BOM formatting, valid bash syntax, and canonical path guards', () => {
  const shBuf = fs.readFileSync(INSTALL_SH_PATH);
  assert.equal(shBuf[0] === 0xef && shBuf[1] === 0xbb && shBuf[2] === 0xbf, false, 'install.sh must not have UTF-8 BOM');
  assert.equal(shBuf.toString('latin1').includes('\r\n'), false, 'install.sh must remain LF-only');

  const shText = shBuf.toString('utf8');
  assert.match(shText, /while \[ -L "\$source" \]; do/);
  assert.match(shText, /readlink -- "\$source"/);
  assert.match(shText, /CDPATH= cd -P -- "\$\(dirname -- "\$source"\)" >\/dev\/null && pwd -P/);
  assert.match(shText, /SCRIPT_DIR="\$\(_resolve_script_dir "\$\{BASH_SOURCE\[0\]\}"\)"/);

  const bash = resolveBashRuntime();
  assert.ok(bash, 'GNU bash runtime must be available to validate install.sh');
  const syntax = spawnSync(bash.bashExe, ['-n', toBashPath(INSTALL_SH_PATH)], {
    encoding: 'utf8',
    env: bash.env,
    windowsHide: true,
  });
  assert.equal(syntax.status, 0, `install.sh failed bash -n: ${syntax.stderr}`);
});

function mkTmpRoot(prefix) {
  const raw = fs.mkdtempSync(path.join(os.tmpdir(), prefix));
  return process.platform === 'win32' && typeof fs.realpathSync.native === 'function' ? fs.realpathSync.native(raw) : raw;
}

test('AUD-908: invoking install.sh through a symlinked directory passes canonical physical path so install.js isMain executes', () => {
  const bash = resolveBashRuntime();
  assert.ok(bash, 'GNU bash runtime must be available for AUD-908 regression test');

  const tmpRoot = mkTmpRoot('amr-aud908-dirlink-');
  try {
    const linkedRepo = path.join(tmpRoot, 'linked-repo');
    fs.symlinkSync(ROOT_DIR, linkedRepo, process.platform === 'win32' ? 'junction' : 'dir');

    const res = spawnSync(
      bash.bashExe,
      [toBashPath(path.join(linkedRepo, 'install.sh')), '--help', '--lang', 'en'],
      {
        encoding: 'utf8',
        env: bash.env,
        windowsHide: true,
      }
    );

    assert.equal(res.status, 0, `Expected exit 0, got ${res.status}: ${res.stderr}`);
    assert.match(
      res.stdout,
      /antigravity-model-router installer:/,
      'install.js must execute as main instead of silently exiting 0 when reached via symlinked directory'
    );
    assert.match(res.stdout, /node install\.js \[--target <dir>\]/);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('AUD-908: exported CDPATH does not corrupt SCRIPT_DIR or hijack relative repo/install.sh invocation', () => {
  const bash = resolveBashRuntime();
  assert.ok(bash, 'GNU bash runtime must be available for AUD-908 CDPATH regression test');

  const tmpRoot = mkTmpRoot('amr-aud908-cdpath-');
  try {
    const realRepo = path.join(tmpRoot, 'repo');
    const decoyParent = path.join(tmpRoot, 'decoy');
    const decoyRepo = path.join(decoyParent, 'repo');
    fs.mkdirSync(realRepo, { recursive: true });
    fs.mkdirSync(decoyRepo, { recursive: true });

    fs.copyFileSync(INSTALL_SH_PATH, path.join(realRepo, 'install.sh'));
    fs.writeFileSync(
      path.join(realRepo, 'install.js'),
      'console.log("REAL_INSTALL_JS:" + process.argv[1]);\n',
      'utf8'
    );
    fs.writeFileSync(
      path.join(decoyRepo, 'install.js'),
      'console.error("HIJACKED_BY_CDPATH"); process.exit(9);\n',
      'utf8'
    );

    const resDot = spawnSync(bash.bashExe, ['repo/install.sh', '--dry-run'], {
      cwd: tmpRoot,
      encoding: 'utf8',
      env: { ...bash.env, CDPATH: '.' },
      windowsHide: true,
    });
    assert.equal(resDot.status, 0, `CDPATH=. broke install.sh: ${resDot.stderr}`);
    assert.ok(
      resDot.stdout.startsWith('REAL_INSTALL_JS:'),
      `Expected REAL_INSTALL_JS output, got stdout=${JSON.stringify(resDot.stdout)}`
    );
    const passedPath = resDot.stdout.trim().slice('REAL_INSTALL_JS:'.length);
    assert.equal(passedPath.includes('\n') || passedPath.includes('\r'), false, 'SCRIPT_DIR must not contain newlines');
    assert.equal(
      normalizePathForCompare(passedPath),
      normalizePathForCompare(path.join(realRepo, 'install.js'))
    );

    const decoyPosix = spawnSync(bash.bashExe, ['-c', `cd -- "${toBashPath(decoyParent)}" && pwd -P`], {
      encoding: 'utf8',
      env: bash.env,
      windowsHide: true,
    }).stdout.trim();

    const resDecoy = spawnSync(bash.bashExe, ['repo/install.sh', '--dry-run'], {
      cwd: tmpRoot,
      encoding: 'utf8',
      env: { ...bash.env, CDPATH: `${decoyPosix}:.` },
      windowsHide: true,
    });
    assert.equal(resDecoy.status, 0, `CDPATH=<decoy>:. broke install.sh: ${resDecoy.stderr}`);
    assert.ok(
      resDecoy.stdout.startsWith('REAL_INSTALL_JS:'),
      `CDPATH must not hijack SCRIPT_DIR into decoy dir, got stdout=${JSON.stringify(resDecoy.stdout)} stderr=${JSON.stringify(resDecoy.stderr)}`
    );
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('AUD-908: _resolve_script_dir follows relative, chained, and absolute symlinks and rejects symlink loops', () => {
  const bash = resolveBashRuntime();
  assert.ok(bash, 'GNU bash runtime must be available for AUD-908 symlink loop test');

  const tmpRoot = mkTmpRoot('amr-aud908-symlink-');
  try {
    const realRepo = path.join(tmpRoot, 'real-repo');
    const binDir = path.join(tmpRoot, 'bin');
    const nestedDir = path.join(tmpRoot, 'nested', 'sub');
    fs.mkdirSync(realRepo, { recursive: true });
    fs.mkdirSync(binDir, { recursive: true });
    fs.mkdirSync(nestedDir, { recursive: true });

    const realInstallSh = path.join(realRepo, 'install.sh');
    fs.copyFileSync(INSTALL_SH_PATH, realInstallSh);
    fs.writeFileSync(
      path.join(realRepo, 'install.js'),
      'console.log("SYMLINK_RESOLVED:" + process.argv[1]);\n',
      'utf8'
    );

    // 1. Test real OS file symlinks whenever the OS permits creating them (always on Linux/macOS).
    let fileSymlinksSupported = false;
    const relLink = path.join(binDir, 'run-install.sh');
    try {
      fs.symlinkSync('../real-repo/install.sh', relLink, 'file');
      fileSymlinksSupported = true;
    } catch (err) {
      if (process.platform !== 'win32' || (err?.code !== 'EPERM' && err?.code !== 'EACCES')) {
        throw err;
      }
    }

    if (fileSymlinksSupported) {
      const chainedLink = path.join(nestedDir, 'chained.sh');
      fs.symlinkSync('../../bin/run-install.sh', chainedLink, 'file');

      const resChained = spawnSync(bash.bashExe, [toBashPath(chainedLink)], {
        encoding: 'utf8',
        env: bash.env,
        windowsHide: true,
      });
      assert.equal(resChained.status, 0, `Chained symlink failed: ${resChained.stderr}`);
      const resolvedArg = resChained.stdout.trim().replace(/^SYMLINK_RESOLVED:/, '');
      assert.equal(
        normalizePathForCompare(resolvedArg),
        normalizePathForCompare(path.join(realRepo, 'install.js'))
      );

      const loopA = path.join(binDir, 'loop-a.sh');
      const loopB = path.join(binDir, 'loop-b.sh');
      fs.symlinkSync('loop-b.sh', loopA, 'file');
      fs.symlinkSync('loop-a.sh', loopB, 'file');
      const resLoop = spawnSync(bash.bashExe, [toBashPath(loopA)], {
        encoding: 'utf8',
        env: bash.env,
        windowsHide: true,
      });
      assert.notEqual(resLoop.status, 0, 'Circular symlink must fail instead of hanging');
    }

    // 2. Always verify the verbatim _resolve_script_dir implementation in bash for chained relative/absolute symlinks and loop bound.
    const shSrc = fs.readFileSync(INSTALL_SH_PATH, 'utf8');
    const fnMatch = shSrc.match(/_resolve_script_dir\(\)\s*\{[\s\S]*?\n\}/);
    assert.ok(fnMatch, 'install.sh must define _resolve_script_dir()');

    const tmpPosix = spawnSync(bash.bashExe, ['-c', `cd -- "${toBashPath(tmpRoot)}" && pwd -P`], {
      encoding: 'utf8',
      env: bash.env,
      windowsHide: true,
    }).stdout.trim();
    const realRepoPosix = `${tmpPosix}/real-repo`;

    const harnessScript = `
set -euo pipefail
${fnMatch[0]}
[() {
  if [[ "\${1:-}" = "-L" ]]; then
    case "\${2:-}" in
      */hop1|*/hop2|*/abs-link|*/loop1|*/loop2)
        return 0
        ;;
      *)
        return 1
        ;;
    esac
  fi
  builtin [ "$@"
}
readlink() {
  if [[ "\${1:-}" = "--" ]]; then shift; fi
  case "$1" in
    */hop1) echo "../nested/sub/hop2" ;;
    */hop2) echo "../../real-repo/install.sh" ;;
    */abs-link) echo "${realRepoPosix}/install.sh" ;;
    */loop1) echo "loop2" ;;
    */loop2) echo "loop1" ;;
    *) return 1 ;;
  esac
}
printf 'CHAINED=%s\\n' "$(_resolve_script_dir "${tmpPosix}/bin/hop1")"
printf 'ABSOLUTE=%s\\n' "$(_resolve_script_dir "${tmpPosix}/bin/abs-link")"
if _resolve_script_dir "${tmpPosix}/bin/loop1" >/dev/null 2>&1; then
  echo "LOOP=UNEXPECTED_OK"
  exit 1
else
  echo "LOOP=REJECTED"
fi
`;
    const harnessRes = spawnSync(bash.bashExe, ['-c', harnessScript], {
      encoding: 'utf8',
      env: bash.env,
      windowsHide: true,
    });
    assert.equal(harnessRes.status, 0, `Bash symlink harness failed: ${harnessRes.stderr}`);
    assert.match(harnessRes.stdout, new RegExp(`CHAINED=${realRepoPosix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\r?\\n`));
    assert.match(harnessRes.stdout, new RegExp(`ABSOLUTE=${realRepoPosix.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}\\r?\\n`));
    assert.match(harnessRes.stdout, /LOOP=REJECTED/);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
