import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  maintainCacheDir,
  pruneRootOrphans,
  runInstall,
  runUninstall,
} from '../install.js';
import { makeTempDir, registerSuiteLifecycle } from './helpers/router-test-env.mjs';

registerSuiteLifecycle(test);

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');
const isWin = process.platform === 'win32';

function safeRmDir(dirPath) {
  try {
    fs.rmSync(dirPath, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  } catch {}
}

function stageBatWithStubInstallJs(tmpDir, markerFile) {
  const batDst = path.join(tmpDir, 'install.bat');
  fs.copyFileSync(path.join(ROOT_DIR, 'install.bat'), batDst);
  const stub = `
import fs from 'node:fs';
fs.writeFileSync(${JSON.stringify(markerFile)}, JSON.stringify({ argv: process.argv.slice(2), execPath: process.execPath }));
`;
  fs.writeFileSync(path.join(tmpDir, 'install.js'), stub, 'utf8');
  return batDst;
}

function makeIsolatedNoNodeEnv(tmpRoot, extraPathDirs = []) {
  const sys32 = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32');
  const pathVal = [...extraPathDirs, sys32].join(';');
  return {
    SystemRoot: process.env.SystemRoot || 'C:\\Windows',
    ComSpec: process.env.ComSpec || 'C:\\Windows\\System32\\cmd.exe',
    TEMP: tmpRoot,
    TMP: tmpRoot,
    PATH: pathVal,
    Path: pathVal,
    ProgramFiles: path.join(tmpRoot, 'empty-pf'),
    'ProgramFiles(x86)': path.join(tmpRoot, 'empty-pf86'),
    LOCALAPPDATA: path.join(tmpRoot, 'empty-local'),
    NVM_SYMLINK: path.join(tmpRoot, 'empty-nvm'),
    VOLTA_HOME: path.join(tmpRoot, 'empty-volta'),
    USERPROFILE: path.join(tmpRoot, 'empty-user'),
  };
}

function createMinimalPluginSource(srcRoot) {
  fs.mkdirSync(srcRoot, { recursive: true });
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
}

// =========================================================================
// AUD-494: maintainCacheDir must preserve reinjectedCheckpoints & activityTimestamps
// =========================================================================
test('AUD-494: maintainCacheDir preserves reinjectedCheckpoints (including reinjected-only keys) and activityTimestamps', () => {
  const tmpRoot = makeTempDir('amr-aud494-');
  try {
    const cacheDir = path.join(tmpRoot, '.cache');
    fs.mkdirSync(cacheDir, { recursive: true });

    const compFile = path.join(cacheDir, 'compaction-state.json');
    const now = Date.now();
    const initial = {
      epochs: {
        'convo-shared': 2,
      },
      resetTimestamps: {
        'convo-shared': now - 1000,
      },
      strategicNotifiedEpochs: {
        'convo-shared': 1,
      },
      reinjectedCheckpoints: {
        'convo-shared': 2,
        'convo-reinjected-only': 3,
      },
      activityTimestamps: {
        'convo-shared': now - 500,
        'convo-reinjected-only': now,
      },
      totalCompactions: 5,
    };
    // Also inject prototype-polluting keys in raw JSON to ensure they are stripped
    const rawWithProto = JSON.stringify(initial).replace(
      '"convo-reinjected-only":3',
      '"__proto__":99,"constructor":88,"prototype":77,"convo-reinjected-only":3'
    );
    fs.writeFileSync(compFile, rawWithProto, 'utf8');

    maintainCacheDir(cacheDir);

    const rawAfter = fs.readFileSync(compFile, 'utf8');
    assert.equal(rawAfter.includes('"__proto__"'), false, '__proto__ must be stripped');
    assert.equal(rawAfter.includes('"constructor"'), false, 'constructor must be stripped');
    assert.equal(rawAfter.includes('"prototype"'), false, 'prototype must be stripped');

    const after = JSON.parse(rawAfter);
    assert.deepEqual(after.reinjectedCheckpoints, {
      'convo-shared': 2,
      'convo-reinjected-only': 3,
    });
    assert.deepEqual(after.activityTimestamps, {
      'convo-shared': now - 500,
      'convo-reinjected-only': now,
    });
    assert.equal(after.epochs['convo-shared'], 2);
    assert.equal(after.resetTimestamps['convo-shared'], now - 1000);
    assert.equal(after.strategicNotifiedEpochs['convo-shared'], 1);
    assert.equal(after.totalCompactions, 5);

    // Verify 64-entry cap keeps the newest reinjectedCheckpoints by recency (max(activityTimestamps, resetTimestamps))
    const manyReinjected = {};
    const manyActivity = {};
    for (let i = 0; i < 70; i++) {
      const key = `convo-${String(i).padStart(2, '0')}`;
      manyReinjected[key] = i + 1;
      manyActivity[key] = now + i * 1000;
    }
    fs.writeFileSync(
      compFile,
      JSON.stringify({
        epochs: {},
        resetTimestamps: {},
        strategicNotifiedEpochs: {},
        reinjectedCheckpoints: manyReinjected,
        activityTimestamps: manyActivity,
        totalCompactions: 70,
      }),
      'utf8'
    );

    maintainCacheDir(cacheDir);
    const capped = JSON.parse(fs.readFileSync(compFile, 'utf8'));
    assert.equal(Object.keys(capped.reinjectedCheckpoints).length, 64);
    assert.equal(capped.reinjectedCheckpoints['convo-69'], 70, 'Most recent reinjected checkpoint must be kept');
    assert.equal(Object.hasOwn(capped.reinjectedCheckpoints, 'convo-00'), false, 'Oldest entry beyond 64 must be pruned');
  } finally {
    safeRmDir(tmpRoot);
  }
});

// =========================================================================
// AUD-497: isSubPath & isInsideSrcRoot must handle ".."-prefixed directory names
// =========================================================================
test('AUD-497: runInstall, pruneRootOrphans, and copyRecursive handle ".."-prefixed directory names accurately', () => {
  const tmpRoot = makeTempDir('amr-aud497-');
  try {
    // Case 1: targetDir inside srcRoot under a ".."-prefixed folder (srcRoot/..out) must be rejected
    const srcNormal = path.join(tmpRoot, 'src-normal');
    createMinimalPluginSource(srcNormal);
    const destInsideDotDot = path.join(srcNormal, '..out');
    const resInside = runInstall({ srcRoot: srcNormal, targetDir: destInsideDotDot, silent: true, lang: 'en' });
    assert.equal(resInside.ok, false, 'Install into srcRoot/..out must be refused');
    assert.match(resInside.error || '', /inside source directory/i);
    assert.equal(fs.existsSync(destInsideDotDot), false, 'Refused targetDir srcRoot/..out must not be created');

    // Case 2: srcRoot inside a ".."-prefixed subfolder (work/..repo) with targetDir=work (ancestor of srcRoot) must be rejected
    const workDir = path.join(tmpRoot, 'work');
    const srcDotDotRepo = path.join(workDir, '..repo');
    const siblingKeep = path.join(workDir, 'keep-sibling.txt');
    createMinimalPluginSource(srcDotDotRepo);
    fs.writeFileSync(siblingKeep, 'do-not-delete', 'utf8');

    const resAncestor = runInstall({ srcRoot: srcDotDotRepo, targetDir: workDir, silent: true, lang: 'en' });
    assert.equal(resAncestor.ok, false, 'Install into ancestor of work/..repo must be refused');
    assert.match(resAncestor.error || '', /unsafe target directory|ancestor/i);

    // Case 3: pruneRootOrphans must refuse to prune when destRoot is an ancestor of srcRoot at work/..repo
    const prunedCount = pruneRootOrphans(srcDotDotRepo, workDir);
    assert.equal(prunedCount, 0, 'pruneRootOrphans must refuse when destRoot is an ancestor of ..repo');
    assert.equal(fs.existsSync(srcDotDotRepo), true, 'work/..repo must not be deleted by pruneRootOrphans');
    assert.equal(fs.existsSync(siblingKeep), true, 'Sibling files in ancestor dir must not be deleted');

    // Case 4: copyRecursive in-tree symlink pointing inside srcRoot/..assets must be recognized as inside srcRoot
    const srcWithSym = path.join(tmpRoot, 'src-sym');
    const destFromSym = path.join(tmpRoot, 'dest-sym');
    createMinimalPluginSource(srcWithSym);
    const dotDotAssets = path.join(srcWithSym, '..assets');
    fs.mkdirSync(dotDotAssets, { recursive: true });
    fs.writeFileSync(path.join(dotDotAssets, 'in-tree.txt'), 'inside-dotdot-ok', 'utf8');

    const outsideSecret = path.join(tmpRoot, 'outside-secret.txt');
    fs.writeFileSync(outsideSecret, 'must-not-copy', 'utf8');

    let symlinksCreated = false;
    try {
      // Use a directory junction on Windows (works without admin privileges) for in-tree "..assets" symlink
      fs.symlinkSync(dotDotAssets, path.join(srcWithSym, 'linked-assets'), isWin ? 'junction' : 'dir');
      const outsideDir = path.join(tmpRoot, 'outside-dir');
      fs.mkdirSync(outsideDir, { recursive: true });
      fs.writeFileSync(path.join(outsideDir, 'escape.txt'), 'must-not-copy', 'utf8');
      fs.symlinkSync(outsideDir, path.join(srcWithSym, 'escaped-assets'), isWin ? 'junction' : 'dir');
      symlinksCreated = true;
    } catch {
      symlinksCreated = false;
    }

    if (symlinksCreated) {
      const symRes = runInstall({ srcRoot: srcWithSym, targetDir: destFromSym, silent: true, lang: 'en' });
      assert.equal(symRes.ok, true, `Expected symlink install to succeed, got: ${symRes.error}`);
      assert.equal(
        fs.readFileSync(path.join(destFromSym, 'linked-assets', 'in-tree.txt'), 'utf8'),
        'inside-dotdot-ok',
        'In-tree symlink targeting srcRoot/..assets must be copied'
      );
      assert.equal(
        fs.existsSync(path.join(destFromSym, 'escaped-assets')),
        false,
        'Out-of-tree symlink must still be skipped'
      );
    }
  } finally {
    safeRmDir(tmpRoot);
  }
});

// =========================================================================
// AUD-495: OS I/O errors reading router-state.json must abort install/uninstall cleanly
// =========================================================================
test('AUD-495: transient EBUSY reading existing router-state.json aborts runInstall and runUninstall without data loss', () => {
  const tmpRoot = makeTempDir('amr-aud495-');
  const origReadFileSync = fs.readFileSync;
  try {
    const srcRoot = path.join(tmpRoot, 'src');
    const destRoot = path.join(tmpRoot, 'antigravity-model-router');
    createMinimalPluginSource(srcRoot);

    // Seed a valid installed plugin with custom user state
    const seedRes = runInstall({ srcRoot, targetDir: destRoot, silent: true, lang: 'en' });
    assert.equal(seedRes.ok, true);

    const destStatePath = path.join(destRoot, 'router-state.json');
    const customState = {
      ...JSON.parse(fs.readFileSync(destStatePath, 'utf8')),
      subscriptionTier: 'ultra',
      onboardingCompleted: true,
      hardwareProfiled: true,
      ramMaxBudgetMb: 6144,
    };
    const customStateRaw = JSON.stringify(customState, null, 2) + '\n';
    fs.writeFileSync(destStatePath, customStateRaw, 'utf8');

    const normDestState = path.resolve(destStatePath).toLowerCase();
    const makeEbusyErr = (p) => {
      const err = new Error(`EBUSY: resource busy or locked, open '${p}'`);
      err.code = 'EBUSY';
      return err;
    };

    // 1. Live upgrade install with locked destStatePath -> must abort and NOT overwrite user state
    fs.readFileSync = function patchedRead(p, ...rest) {
      if (typeof p === 'string' && path.resolve(p).toLowerCase() === normDestState) {
        throw makeEbusyErr(p);
      }
      return origReadFileSync.call(this, p, ...rest);
    };

    const upgradeLocked = runInstall({ srcRoot, targetDir: destRoot, silent: true, lang: 'en' });
    assert.equal(upgradeLocked.ok, false, 'Upgrade must fail when router-state.json raises EBUSY');
    assert.match(upgradeLocked.error || '', /EBUSY|locked|read existing settings/i);

    const dryRunLocked = runInstall({ srcRoot, targetDir: destRoot, dryRun: true, silent: true, lang: 'en' });
    assert.equal(dryRunLocked.ok, false, 'Dry-run must fail when router-state.json raises EBUSY');

    const inPlaceLocked = runInstall({ srcRoot: destRoot, targetDir: destRoot, silent: true, lang: 'en' });
    assert.equal(inPlaceLocked.ok, false, 'In-place install must fail when router-state.json raises EBUSY');

    // 2. Non-purge uninstall with locked destStatePath -> must abort and NOT delete destRoot
    const uninstallLocked = runUninstall({ targetDir: destRoot, purge: false, silent: true, lang: 'en' });
    assert.equal(uninstallLocked.ok, false, 'Non-purge uninstall must abort when router-state.json raises EBUSY');
    assert.equal(uninstallLocked.removed, false, 'destRoot must not be removed on EBUSY');
    assert.equal(fs.existsSync(destRoot), true, 'Plugin directory must still exist on disk');

    // Restore readFileSync and verify user router-state.json was untouched
    fs.readFileSync = origReadFileSync;
    assert.equal(fs.readFileSync(destStatePath, 'utf8'), customStateRaw, 'User router-state.json must remain intact');

    // 3. Mid-upgrade lock (first pre-check succeeds, lock hits during calibrateOrMergeState inside copyRecursive)
    let destReadCount = 0;
    fs.readFileSync = function patchedMidLock(p, ...rest) {
      if (typeof p === 'string' && path.resolve(p).toLowerCase() === normDestState) {
        destReadCount++;
        // Allow initial check (1) and createStateBackup (2), fail during copyRecursive/computeMergedState (>=3)
        if (destReadCount >= 3) {
          throw makeEbusyErr(p);
        }
      }
      return origReadFileSync.call(this, p, ...rest);
    };
    const midLockRes = runInstall({ srcRoot, targetDir: destRoot, silent: true, lang: 'en' });
    assert.equal(midLockRes.ok, false, 'Mid-upgrade EBUSY inside computeMergedState must abort install');
    fs.readFileSync = origReadFileSync;
    assert.equal(fs.readFileSync(destStatePath, 'utf8'), customStateRaw, 'User state must not be overwritten after mid-upgrade EBUSY');

    // 4. Counterfactual (AUD-190 preservation): corrupt JSON (not OS I/O error) must still recover from backup
    const internalBackupPath = path.join(destRoot, '.cache', 'router-state.backup.json');
    fs.mkdirSync(path.dirname(internalBackupPath), { recursive: true });
    fs.writeFileSync(internalBackupPath, customStateRaw, 'utf8');
    fs.writeFileSync(destStatePath, '{corrupted', 'utf8');

    const recoverRes = runInstall({ srcRoot, targetDir: destRoot, silent: true, lang: 'en' });
    assert.equal(recoverRes.ok, true, `Corrupt JSON should recover from backup, got error: ${recoverRes.error}`);
    assert.equal(recoverRes.restoredFromBackup, true);
    const recovered = JSON.parse(fs.readFileSync(destStatePath, 'utf8'));
    assert.equal(recovered.subscriptionTier, 'ultra');
    assert.equal(recovered.onboardingCompleted, true);

    // 5. Counterfactual: stale directory at destRoot/router-state.json (EISDIR) must be healed by removeIncompatibleTargetSync
    fs.unlinkSync(destStatePath);
    fs.mkdirSync(destStatePath, { recursive: true });
    const healDirRes = runInstall({ srcRoot, targetDir: destRoot, silent: true, lang: 'en' });
    assert.equal(healDirRes.ok, true, `Stale directory at router-state.json should be replaced cleanly, got: ${healDirRes.error}`);
    assert.equal(fs.statSync(destStatePath).isFile(), true, 'router-state.json must be restored as a regular file');
    const healedState = JSON.parse(fs.readFileSync(destStatePath, 'utf8'));
    assert.equal(healedState.subscriptionTier, 'ultra', 'Recovered state from backup after replacing stale dir');

    // 6. Counterfactual (POSIX ENOTDIR): stale file at destRoot or destRoot/.cache must not abort runInstall/runUninstall
    const staleFileTarget = path.join(tmpRoot, 'stale-dest-file');
    fs.writeFileSync(staleFileTarget, 'stale-regular-file', 'utf8');
    const staleDestStateNorm = path.resolve(path.join(staleFileTarget, 'router-state.json')).toLowerCase();
    fs.readFileSync = function patchedEnotdirInstall(p, ...rest) {
      if (typeof p === 'string' && path.resolve(p).toLowerCase() === staleDestStateNorm && fs.existsSync(staleFileTarget) && fs.statSync(staleFileTarget).isFile()) {
        const err = new Error(`ENOTDIR: not a directory, open '${p}'`);
        err.code = 'ENOTDIR';
        throw err;
      }
      return origReadFileSync.call(this, p, ...rest);
    };
    const healFileTargetRes = runInstall({ srcRoot, targetDir: staleFileTarget, silent: true, lang: 'en' });
    fs.readFileSync = origReadFileSync;
    assert.equal(healFileTargetRes.ok, true, `ENOTDIR on stale regular file at destRoot must be healed, got: ${healFileTargetRes.error}`);
    assert.equal(fs.statSync(staleFileTarget).isDirectory(), true, 'Stale regular file at destRoot must be replaced with directory');

    // Non-purge uninstall when router-state.json is absent and .cache is a stale regular file (ENOTDIR on POSIX)
    const staleCachePlugin = path.join(tmpRoot, 'antigravity-model-router-enotdir-uninst');
    const seedUninstRes = runInstall({ srcRoot, targetDir: staleCachePlugin, silent: true, lang: 'en' });
    assert.equal(seedUninstRes.ok, true);
    fs.unlinkSync(path.join(staleCachePlugin, 'router-state.json'));
    fs.rmSync(path.join(staleCachePlugin, '.cache'), { recursive: true, force: true });
    fs.writeFileSync(path.join(staleCachePlugin, '.cache'), 'stale-cache-file', 'utf8');
    const staleBackupNorm = path.resolve(path.join(staleCachePlugin, '.cache', 'router-state.backup.json')).toLowerCase();
    fs.readFileSync = function patchedEnotdirUninstall(p, ...rest) {
      if (typeof p === 'string' && path.resolve(p).toLowerCase() === staleBackupNorm) {
        const err = new Error(`ENOTDIR: not a directory, open '${p}'`);
        err.code = 'ENOTDIR';
        throw err;
      }
      return origReadFileSync.call(this, p, ...rest);
    };
    const uninstEnotdirRes = runUninstall({ targetDir: staleCachePlugin, purge: false, silent: true, lang: 'en' });
    fs.readFileSync = origReadFileSync;
    assert.equal(uninstEnotdirRes.ok, true, `Non-purge uninstall must tolerate ENOTDIR on stale .cache file, got: ${uninstEnotdirRes.error}`);
    assert.equal(uninstEnotdirRes.removed, true);
    assert.equal(fs.existsSync(staleCachePlugin), false);
  } finally {
    fs.readFileSync = origReadFileSync;
    safeRmDir(tmpRoot);
  }
});

// =========================================================================
// AUD-904: :CHECK_NODE_CANDIDATE must survive node.exe paths with ")", "&", "!"
// =========================================================================
test('AUD-904: install.bat detects node.exe in paths containing ")", "&", or "!" without cmd.exe syntax errors', () => {
  const batBuf = fs.readFileSync(path.join(ROOT_DIR, 'install.bat'));
  assert.equal(batBuf[0] === 0xef && batBuf[1] === 0xbb && batBuf[2] === 0xbf, false, 'install.bat must have no UTF-8 BOM');
  assert.equal(/(?<!\r)\n/.test(batBuf.toString('latin1')), false, 'install.bat must remain CRLF-only');

  if (!isWin) return;

  const tmpRoot = makeTempDir('amr-aud904-');
  try {
    const workDir = path.join(tmpRoot, 'work');
    fs.mkdirSync(workDir, { recursive: true });
    const markerFile = path.join(tmpRoot, 'ran.json');
    stageBatWithStubInstallJs(workDir, markerFile);
    const realNodeDir = path.dirname(process.execPath);

    // Stage directory junctions to node's directory under paths with "(x86)", "&", and "!" (zero 75MB binary copies)
    const cases = [
      { label: 'ProgramFiles(x86)', dirRel: path.join('Program Files (x86)', 'nodejs'), via: 'pf86' },
      { label: 'PATH with (x86)', dirRel: path.join('Tools (x86)', 'node'), via: 'path' },
      { label: 'NVM_SYMLINK with &', dirRel: path.join('A & B', 'nodejs'), via: 'nvm' },
      { label: 'NVM_SYMLINK with !', dirRel: path.join('Bang!Dir', 'nodejs'), via: 'nvm' },
    ];

    for (const c of cases) {
      if (fs.existsSync(markerFile)) fs.unlinkSync(markerFile);
      const nodeDir = path.join(tmpRoot, c.dirRel);
      fs.mkdirSync(path.dirname(nodeDir), { recursive: true });
      fs.symlinkSync(realNodeDir, nodeDir, 'junction');
      const stagedNode = path.join(nodeDir, 'node.exe');

      const env = makeIsolatedNoNodeEnv(tmpRoot, c.via === 'path' ? [nodeDir] : []);
      if (c.via === 'pf86') {
        env['ProgramFiles(x86)'] = path.dirname(nodeDir);
      } else if (c.via === 'nvm') {
        env.NVM_SYMLINK = nodeDir;
      }

      const res = spawnSync('cmd.exe', ['/d', '/c', '""install.bat" --status --silent"'], {
        cwd: workDir,
        env,
        encoding: 'utf8',
        windowsVerbatimArguments: true,
        windowsHide: true,
        timeout: 15000,
      });
      assert.equal(res.status, 0, `[${c.label}] expected exit 0, got ${res.status}; stderr=${res.stderr}; stdout=${res.stdout}`);
      assert.equal(fs.existsSync(markerFile), true, `[${c.label}] stub install.js must have executed`);
      const payload = JSON.parse(fs.readFileSync(markerFile, 'utf8'));
      assert.equal(path.resolve(payload.execPath).toLowerCase(), path.resolve(stagedNode).toLowerCase(), `[${c.label}] must run staged node.exe`);
      assert.deepEqual(payload.argv, ['--status', '--silent']);
    }

    // Fallback test: a benign non-Node PE binary (System32\where.exe) placed at Old (x86)\nodejs\node.exe
    // does not output v22+ and must NOT abort install.bat — execution must fall back cleanly to NVM_SYMLINK.
    if (fs.existsSync(markerFile)) fs.unlinkSync(markerFile);
    const nonNodePf86 = path.join(tmpRoot, 'Old (x86)');
    const nonNodeDir = path.join(nonNodePf86, 'nodejs');
    fs.mkdirSync(nonNodeDir, { recursive: true });
    const benignExeSrc = path.join(process.env.SystemRoot || 'C:\\Windows', 'System32', 'where.exe');
    fs.copyFileSync(benignExeSrc, path.join(nonNodeDir, 'node.exe'));

    const fallbackNodeDir = path.join(tmpRoot, 'valid-node');
    fs.symlinkSync(realNodeDir, fallbackNodeDir, 'junction');
    const fallbackNode = path.join(fallbackNodeDir, 'node.exe');

    const fallbackEnv = makeIsolatedNoNodeEnv(tmpRoot);
    fallbackEnv['ProgramFiles(x86)'] = nonNodePf86;
    fallbackEnv.NVM_SYMLINK = fallbackNodeDir;

    const fallbackRes = spawnSync('cmd.exe', ['/d', '/c', '""install.bat" --status --silent"'], {
      cwd: workDir,
      env: fallbackEnv,
      encoding: 'utf8',
      windowsVerbatimArguments: true,
      windowsHide: true,
      timeout: 15000,
    });
    assert.equal(fallbackRes.status, 0, `Fallback failed: stderr=${fallbackRes.stderr}`);
    assert.equal(fs.existsSync(markerFile), true, 'Must fall back to valid node.exe after non-v22 (x86) candidate');
    const fbPayload = JSON.parse(fs.readFileSync(markerFile, 'utf8'));
    assert.equal(path.resolve(fbPayload.execPath).toLowerCase(), path.resolve(fallbackNode).toLowerCase());
  } finally {
    safeRmDir(tmpRoot);
  }
});

// =========================================================================
// AUD-905 & AUD-906: Regression lock-ins for already-guarded install.bat behaviors
// =========================================================================
test('AUD-905 & AUD-906: --status/--uninstall never invoke winget when Node is missing, and caret-escaped metacharacters never execute', () => {
  if (!isWin) return;

  const tmpRoot = makeTempDir('amr-aud905-906-');
  try {
    const workDir = path.join(tmpRoot, 'work');
    const fakeBin = path.join(tmpRoot, 'fake-bin');
    fs.mkdirSync(workDir, { recursive: true });
    fs.mkdirSync(fakeBin, { recursive: true });

    const markerFile = path.join(tmpRoot, 'argv.json');
    stageBatWithStubInstallJs(workDir, markerFile);

    const wingetMarker = path.join(tmpRoot, 'winget-invoked.txt');
    fs.writeFileSync(
      path.join(fakeBin, 'winget.cmd'),
      `@echo off\r\necho WINGET_CALLED > "${wingetMarker}"\r\nexit /b 0\r\n`,
      'utf8'
    );

    // AUD-905: --status and --uninstall (with or without --silent) must NEVER invoke winget
    const envNoNode = makeIsolatedNoNodeEnv(tmpRoot, [fakeBin]);
    for (const args of ['--status --silent', '--uninstall --silent', '--dry-run --silent', '--status', '--uninstall']) {
      if (fs.existsSync(wingetMarker)) fs.unlinkSync(wingetMarker);
      const res = spawnSync('cmd.exe', ['/d', '/c', `""install.bat" ${args}"`], {
        cwd: workDir,
        env: envNoNode,
        input: '\r\n',
        encoding: 'utf8',
        windowsVerbatimArguments: true,
        windowsHide: true,
        timeout: 15000,
      });
      assert.equal(res.status, 1, `[${args}] should exit 1 when Node.js is absent`);
      assert.equal(fs.existsSync(wingetMarker), false, `[${args}] must NEVER call winget`);
      assert.equal(res.stdout.includes('Node.js v22+ LTS is required to install The Tunnel'), false, `[${args}] must not enter winget install prompt`);
    }

    // AUD-906: caret-escaped metacharacters (&, |, >) with --target=... must never execute commands
    const envWithNode = {
      ...makeIsolatedNoNodeEnv(tmpRoot),
      NVM_SYMLINK: path.dirname(process.execPath),
    };
    for (const [label, rawArg, expectedArg] of [
      ['ampersand', '--target=C:\\tmp\\a^&echo.AUD906_INJECTED', 'C:\\tmp\\a&echo.AUD906_INJECTED'],
      ['pipe', '--target=C:\\tmp\\a^|echo.AUD906_INJECTED', 'C:\\tmp\\a|echo.AUD906_INJECTED'],
      ['redirect', '--target=C:\\tmp\\a^>nul', 'C:\\tmp\\a>nul'],
    ]) {
      if (fs.existsSync(markerFile)) fs.unlinkSync(markerFile);
      const res = spawnSync(
        'cmd.exe',
        ['/d', '/c', `""install.bat" --status --json ${rawArg}"`],
        {
          cwd: workDir,
          env: envWithNode,
          encoding: 'utf8',
          windowsVerbatimArguments: true,
          windowsHide: true,
          timeout: 15000,
        }
      );
      assert.equal(res.status, 0, `[${label}] expected exit 0, got ${res.status}; stderr=${res.stderr}`);
      assert.equal(res.stdout.includes('AUD906_INJECTED'), false, `[${label}] command injection executed: ${res.stdout}`);
      const payload = JSON.parse(fs.readFileSync(markerFile, 'utf8'));
      assert.deepEqual(payload.argv, ['--status', '--json', '--target', expectedArg]);
    }
  } finally {
    safeRmDir(tmpRoot);
  }
});
