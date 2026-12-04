import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { makeTempDir, registerSuiteLifecycle } from './helpers/router-test-env.mjs';
import {
  parseSemver,
  syncVersionFiles,
  writeStagedFilesWithRollback,
} from '../scripts/bump-version.mjs';

registerSuiteLifecycle(test);

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

function writeManifests(repoDir, pkgVersion, pluginVersion) {
  fs.writeFileSync(
    path.join(repoDir, 'package.json'),
    JSON.stringify({ name: 'antigravity-model-router', version: pkgVersion }, null, 2) + '\n',
    'utf8'
  );
  fs.writeFileSync(
    path.join(repoDir, 'plugin.json'),
    JSON.stringify({ name: 'antigravity-model-router', version: pluginVersion }, null, 2) + '\n',
    'utf8'
  );
}

test('AUD-819: parseSemver rejects malformed hyphen prereleases and valid prereleases round-trip cleanly', () => {
  for (const invalid of ['4.12.3-rc--1', '4.12.3-beta-', '4.12.3-a.-1', '4.12.3--alpha', '4.12.3-a.b-']) {
    assert.throws(() => parseSemver(invalid), /SemVer/, `Expected parseSemver to reject "${invalid}"`);
  }

  assert.equal(parseSemver('4.12.3-rc.1').version, '4.12.3-rc.1');
  assert.equal(parseSemver('4.12.3-rc-1').version, '4.12.3-rc-1');
  assert.equal(parseSemver('4.12.3-alpha.1-beta.2').version, '4.12.3-alpha.1-beta.2');

  const repo = makeTempDir('amr-aud819-');
  writeManifests(repo, '4.12.2', '4.12.2');
  fs.mkdirSync(path.join(repo, 'core'), { recursive: true });
  fs.mkdirSync(path.join(repo, 'assets'), { recursive: true });

  fs.writeFileSync(
    path.join(repo, 'README.md'),
    [
      '# The Tunnel `v4.12.2`',
      'https://img.shields.io/badge/release-v4.12.2-2dd4bf',
      'Release v4.12.2',
      'https://example.com/releases/download/v4.12.2/The-Tunnel-v4.12.2-Setup.exe',
      'https://example.com/releases/download/v4.12.2/The-Tunnel-v4.12.2.zip',
    ].join('\n') + '\n',
    'utf8'
  );
  fs.writeFileSync(
    path.join(repo, 'core', 'hook-runner.mjs'),
    "const hdr = '# The Tunnel v4.12.2';\n",
    'utf8'
  );
  fs.writeFileSync(
    path.join(repo, 'assets', 'banner.svg'),
    '<svg><tspan fill="#2dd4bf">v4.12.2</tspan></svg>\n',
    'utf8'
  );

  // Valid hyphenated prerelease -> next stable release round-trips with zero leftover fragments
  const preRes = syncVersionFiles({ repoRoot: repo, target: '4.12.3-rc-1' });
  assert.equal(preRes.version, '4.12.3-rc-1');

  const finalRes = syncVersionFiles({ repoRoot: repo, target: '4.12.4' });
  assert.equal(finalRes.version, '4.12.4');

  const readme = fs.readFileSync(path.join(repo, 'README.md'), 'utf8');
  assert.equal(readme.includes('4.12.3-rc-1'), false);
  assert.equal(readme.includes('--1'), false);
  assert.match(readme, /badge\/release-v4\.12\.4-2dd4bf/);
  assert.match(readme, /Release v4\.12\.4/);
  assert.match(readme, /The-Tunnel-v4\.12\.4-Setup\.exe/);
  assert.match(readme, /The-Tunnel-v4\.12\.4\.zip/);

  const hook = fs.readFileSync(path.join(repo, 'core', 'hook-runner.mjs'), 'utf8');
  assert.equal(hook, "const hdr = '# The Tunnel v4.12.4';\n");

  const banner = fs.readFileSync(path.join(repo, 'assets', 'banner.svg'), 'utf8');
  assert.equal(banner, '<svg><tspan fill="#2dd4bf">v4.12.4</tspan></svg>\n');
});

test('AUD-820: --check rejects v-prefixed and whitespace-padded manifest versions and blocks relative bumps', () => {
  const cases = [
    ['v4.12.2', '4.12.2'],
    [' 4.12.2 ', '4.12.2'],
    ['4.12.2', 'v4.12.2'],
    ['v4.12.2', 'v4.12.2'],
  ];

  for (const [pkgVer, pluginVer] of cases) {
    const repo = makeTempDir('amr-aud820-');
    writeManifests(repo, pkgVer, pluginVer);

    const checkRes = syncVersionFiles({ repoRoot: repo, target: 'check' });
    assert.equal(checkRes.ok, false, `Expected check ok=false for (${pkgVer}, ${pluginVer})`);
    assert.equal(checkRes.inSync, false, `Expected check inSync=false for (${pkgVer}, ${pluginVer})`);
    assert.equal(checkRes.version, '');
    assert.equal(checkRes.packageVersion, pkgVer);
    assert.equal(checkRes.pluginVersion, pluginVer);

    assert.throws(
      () => syncVersionFiles({ repoRoot: repo, target: 'patch' }),
      /Рассинхрон версий/
    );

    // Explicit target canonicalizes both manifests and restores inSync=true
    const resynced = syncVersionFiles({ repoRoot: repo, target: '4.12.2' });
    assert.equal(resynced.ok, true);
    assert.equal(resynced.version, '4.12.2');

    const afterCheck = syncVersionFiles({ repoRoot: repo, target: 'check' });
    assert.equal(afterCheck.ok, true);
    assert.equal(afterCheck.inSync, true);
    assert.equal(afterCheck.version, '4.12.2');
    assert.equal(afterCheck.packageVersion, '4.12.2');
    assert.equal(afterCheck.pluginVersion, '4.12.2');
  }
});

test('AUD-821: writeStagedFilesWithRollback retries transient unlink locks and surfaces permanent cleanup errors', () => {
  const tmpDir = makeTempDir('amr-aud821-');
  const fileA = path.join(tmpDir, 'a.txt');
  const fileB = path.join(tmpDir, 'b.txt');
  fs.writeFileSync(fileA, 'orig-a', 'utf8');
  fs.writeFileSync(fileB, 'orig-b', 'utf8');

  // 1. Transient EBUSY on activeTmpPath unlink retries and succeeds without leaving orphan temp files
  let unlinkAttempts = 0;
  assert.throws(
    () =>
      writeStagedFilesWithRollback(
        [
          { rel: 'a.txt', absPath: fileA, orig: 'orig-a', next: 'next-a' },
          { rel: 'b.txt', absPath: fileB, orig: 'orig-b', next: 'next-b' },
        ],
        {
          writeFileSync: fs.writeFileSync,
          maxRenameAttempts: 3,
          baseRetryDelayMs: 1,
          renameSync(src, dst) {
            if (dst === fileB) {
              const err = new Error('fail-b');
              err.code = 'EINVAL';
              throw err;
            }
            return fs.renameSync(src, dst);
          },
          unlinkSync(target) {
            unlinkAttempts += 1;
            if (unlinkAttempts < 3) {
              const err = new Error('temp locked');
              err.code = 'EBUSY';
              throw err;
            }
            return fs.unlinkSync(target);
          },
        }
      ),
    (err) => /fail-b/.test(err.message) && err.cleanupErrors === undefined
  );
  assert.equal(unlinkAttempts, 3);
  assert.equal(fs.readFileSync(fileA, 'utf8'), 'orig-a');
  assert.deepEqual(
    fs.readdirSync(tmpDir).filter((f) => f.includes('.bump-tmp-') || f.includes('.bump-rollback-')),
    []
  );

  // 2. Permanent EPERM on both activeTmpPath and rollbackTmp surfaces cleanupErrors instead of swallowing
  let permUnlinkCalls = 0;
  const origConsoleError = console.error;
  const logged = [];
  console.error = (...args) => logged.push(args.join(' '));
  try {
    assert.throws(
      () =>
        writeStagedFilesWithRollback(
          [
            { rel: 'a.txt', absPath: fileA, orig: 'orig-a', next: 'next-a' },
            { rel: 'b.txt', absPath: fileB, orig: 'orig-b', next: 'next-b' },
          ],
          {
            writeFileSync: fs.writeFileSync,
            maxRenameAttempts: 2,
            maxUnlinkAttempts: 2,
            baseRetryDelayMs: 1,
            renameSync(src, dst) {
              if (dst === fileB) {
                const err = new Error('fail-b-perm');
                err.code = 'EINVAL';
                throw err;
              }
              if (src.includes('.bump-rollback-')) {
                const rbErr = new Error('rollback-fail');
                rbErr.code = 'EINVAL';
                throw rbErr;
              }
              return fs.renameSync(src, dst);
            },
            unlinkSync() {
              permUnlinkCalls += 1;
              const err = new Error('av-locked');
              err.code = 'EPERM';
              throw err;
            },
          }
        ),
      (err) =>
        Array.isArray(err.rollbackErrors) &&
        err.rollbackErrors.length === 1 &&
        Array.isArray(err.cleanupErrors) &&
        err.cleanupErrors.length === 2 &&
        /temp cleanup also failed/.test(err.message)
    );
  } finally {
    console.error = origConsoleError;
  }
  assert.equal(permUnlinkCalls, 4, 'Expected 2 retries for activeTmpPath + 2 retries for rollbackTmp');
  assert.ok(logged.some((line) => line.includes('Temp file cleanup failed')));
  assert.ok(logged.some((line) => line.includes('Rollback temp cleanup failed')));
});

test('AUD-822: companion fallback rules preserve unrelated numeric literals while updating version lookups', () => {
  const repo = makeTempDir('amr-aud822-');
  writeManifests(repo, '4.12.2', '4.12.2');
  fs.mkdirSync(path.join(repo, 'scripts'), { recursive: true });
  fs.mkdirSync(path.join(repo, 'core'), { recursive: true });

  fs.writeFileSync(
    path.join(repo, 'scripts', 'benchmark-token-roi.mjs'),
    [
      'function getSchemaVersion() {',
      "  return '1.0';",
      '}',
      'function readPackageVersion() {',
      '  try {',
      '    return pkg.version.trim();',
      '  } catch {}',
      "  return '4.12.2';",
      '}',
      'function getOtherFallback() {',
      "  return '2.3.4';",
      '}',
    ].join('\n') + '\n',
    'utf8'
  );
  fs.writeFileSync(
    path.join(repo, 'core', 'plugin-updater.mjs'),
    [
      "const zeroFallback = item?.minVersion || '0.0.0';",
      "const schemaFallback = cfg?.schema || '1.0';",
      "const unrelatedVer = dep?.version || '2.3.4';",
      "const rawVer = (typeof pluginManifest?.version === 'string' && pluginManifest.version.trim())",
      "  || (typeof pkgManifest?.version === 'string' && pkgManifest.version.trim())",
      "  || '4.12.2';",
      "const version = parseSemver(rawVer)?.version || '4.12.2';",
    ].join('\n') + '\n',
    'utf8'
  );
  fs.writeFileSync(
    path.join(repo, 'core', 'debug-logger.mjs'),
    [
      "const fallbackZero = entry?.version || '0.0.0';",
      "const apiRev = req?.api || '1.0';",
      "const version = (typeof pluginManifest?.version === 'string' && pluginManifest.version.trim())",
      "  || (typeof pkgManifest?.version === 'string' && pkgManifest.version.trim())",
      "  || '4.12.2';",
    ].join('\n') + '\n',
    'utf8'
  );

  const res = syncVersionFiles({ repoRoot: repo, target: '4.12.3' });
  assert.equal(res.version, '4.12.3');

  const roiAfter = fs.readFileSync(path.join(repo, 'scripts', 'benchmark-token-roi.mjs'), 'utf8');
  assert.match(roiAfter, /function getSchemaVersion\(\) \{\n  return '1\.0';/);
  assert.match(roiAfter, /function readPackageVersion\(\)[\s\S]*return '4\.12\.3';/);
  assert.match(roiAfter, /function getOtherFallback\(\) \{\n  return '2\.3\.4';/);

  const updaterAfter = fs.readFileSync(path.join(repo, 'core', 'plugin-updater.mjs'), 'utf8');
  assert.match(updaterAfter, /zeroFallback = item\?\.minVersion \|\| '0\.0\.0';/);
  assert.match(updaterAfter, /schemaFallback = cfg\?\.schema \|\| '1\.0';/);
  assert.match(updaterAfter, /unrelatedVer = dep\?\.version \|\| '2\.3\.4';/);
  assert.match(updaterAfter, /pkgManifest\.version\.trim\(\)\)\n  \|\| '4\.12\.3';/);
  assert.match(updaterAfter, /parseSemver\(rawVer\)\?\.version \|\| '4\.12\.3';/);

  const loggerAfter = fs.readFileSync(path.join(repo, 'core', 'debug-logger.mjs'), 'utf8');
  assert.match(loggerAfter, /fallbackZero = entry\?\.version \|\| '0\.0\.0';/);
  assert.match(loggerAfter, /apiRev = req\?\.api \|\| '1\.0';/);
  assert.match(loggerAfter, /pkgManifest\.version\.trim\(\)\)\n  \|\| '4\.12\.3';/);

  // Real repository dry-run still picks up all three production companion files
  const realDryRun = syncVersionFiles({ repoRoot: REPO_ROOT, target: 'patch', dryRun: true });
  assert.equal(realDryRun.updatedFiles.includes('scripts/benchmark-token-roi.mjs'), true);
  assert.equal(realDryRun.updatedFiles.includes('core/plugin-updater.mjs'), true);
  assert.equal(realDryRun.updatedFiles.includes('core/debug-logger.mjs'), true);
});

test('AUD-823: writeStagedFilesWithRollback preserves original POSIX file mode on forward write and rollback', () => {
  const tmpDir = makeTempDir('amr-aud823-');
  const scriptA = path.join(tmpDir, 'cli-a.mjs');
  const scriptB = path.join(tmpDir, 'cli-b.mjs');
  fs.writeFileSync(scriptA, '#!/usr/bin/env node\n// v1\n', 'utf8');
  fs.writeFileSync(scriptB, '#!/usr/bin/env node\n// v1\n', 'utf8');

  const writeCalls = [];
  const chmodCalls = [];

  // 1. Forward write passes original 0o755 mode via writeFileSync options and chmodSync
  writeStagedFilesWithRollback(
    [{ rel: 'cli-a.mjs', absPath: scriptA, orig: '#!/usr/bin/env node\n// v1\n', next: '#!/usr/bin/env node\n// v2\n' }],
    {
      statSync: () => ({ mode: 0o100755 }),
      writeFileSync(p, data, opts) {
        writeCalls.push({ path: p, opts });
        return fs.writeFileSync(p, data, opts);
      },
      chmodSync(p, mode) {
        chmodCalls.push({ path: p, mode });
      },
      renameSync: fs.renameSync,
      unlinkSync: fs.unlinkSync,
    }
  );
  assert.equal(writeCalls.length, 1);
  assert.deepEqual(writeCalls[0].opts, { encoding: 'utf8', mode: 0o755 });
  assert.equal(chmodCalls.length, 1);
  assert.equal(chmodCalls[0].mode, 0o755);

  // 2. Rollback also preserves original 0o755 mode when a subsequent file fails
  const rbWriteCalls = [];
  const rbChmodCalls = [];
  assert.throws(
    () =>
      writeStagedFilesWithRollback(
        [
          { rel: 'cli-a.mjs', absPath: scriptA, orig: '#!/usr/bin/env node\n// orig-a\n', next: '#!/usr/bin/env node\n// next-a\n' },
          { rel: 'cli-b.mjs', absPath: scriptB, orig: '#!/usr/bin/env node\n// orig-b\n', next: '#!/usr/bin/env node\n// next-b\n' },
        ],
        {
          statSync(p) {
            return { mode: p === scriptA ? 0o100755 : 0o100644 };
          },
          writeFileSync(p, data, opts) {
            rbWriteCalls.push({ path: p, opts });
            return fs.writeFileSync(p, data, opts);
          },
          chmodSync(p, mode) {
            rbChmodCalls.push({ path: p, mode });
          },
          renameSync(src, dst) {
            if (dst === scriptB) {
              const err = new Error('fail-script-b');
              err.code = 'EINVAL';
              throw err;
            }
            return fs.renameSync(src, dst);
          },
          unlinkSync: fs.unlinkSync,
          maxRenameAttempts: 1,
          baseRetryDelayMs: 1,
        }
      ),
    /fail-script-b/
  );

  const rollbackWrite = rbWriteCalls.find((c) => c.path.includes('.bump-rollback-'));
  const rollbackChmod = rbChmodCalls.find((c) => c.path.includes('.bump-rollback-'));
  assert.ok(rollbackWrite, 'Expected rollback write call');
  assert.deepEqual(rollbackWrite.opts, { encoding: 'utf8', mode: 0o755 });
  assert.ok(rollbackChmod, 'Expected rollback chmod call');
  assert.equal(rollbackChmod.mode, 0o755);
  assert.equal(fs.readFileSync(scriptA, 'utf8'), '#!/usr/bin/env node\n// orig-a\n');

  if (process.platform !== 'win32') {
    const posixScript = path.join(tmpDir, 'exec.mjs');
    fs.writeFileSync(posixScript, '#!/usr/bin/env node\n', 'utf8');
    fs.chmodSync(posixScript, 0o755);
    writeStagedFilesWithRollback([
      { rel: 'exec.mjs', absPath: posixScript, orig: '#!/usr/bin/env node\n', next: '#!/usr/bin/env node\n// updated\n' },
    ]);
    assert.equal(fs.statSync(posixScript).mode & 0o777, 0o755);
  }
});
