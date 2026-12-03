import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { registerSuiteLifecycle } from './helpers/router-test-env.mjs';

import {
  applyPluginUpdate,
  clearPluginUpdateStatus,
  getPluginUpdateStatus,
  restoreDirInPlace,
  restoreRollbackTree,
} from '../core/plugin-updater.mjs';
import { atomicWriteJsonSync } from '../core/safe-json.mjs';

registerSuiteLifecycle(test);

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function makeFakePluginRoot(version = '4.0.0') {
  const dir = makeTempDir('amr-w07-root-');
  fs.mkdirSync(path.join(dir, 'core'), { recursive: true });
  fs.mkdirSync(path.join(dir, '.cache'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'plugin.json'),
    JSON.stringify({ name: 'antigravity-model-router', version }, null, 2),
    'utf8'
  );
  fs.writeFileSync(
    path.join(dir, 'package.json'),
    JSON.stringify({ name: 'antigravity-model-router', version }, null, 2),
    'utf8'
  );
  fs.writeFileSync(path.join(dir, 'core', 'hello.mjs'), 'export const ver = "old";\n', 'utf8');
  return dir;
}

function crc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc ^= buf[i];
    for (let j = 0; j < 8; j++) {
      crc = (crc >>> 1) ^ (0xedb88320 & -(crc & 1));
    }
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function buildStoredZipBuffer(entries) {
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const entry of entries) {
    const nameBuf = Buffer.from(entry.name, 'utf8');
    const dataBuf = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(String(entry.data || ''), 'utf8');
    const crc = crc32(dataBuf);

    const lfh = Buffer.alloc(30 + nameBuf.length);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt16LE(0, 6);
    lfh.writeUInt16LE(0, 8);
    lfh.writeUInt16LE(0, 10);
    lfh.writeUInt16LE(0, 12);
    lfh.writeUInt32LE(crc, 14);
    lfh.writeUInt32LE(dataBuf.length, 18);
    lfh.writeUInt32LE(dataBuf.length, 22);
    lfh.writeUInt16LE(nameBuf.length, 26);
    lfh.writeUInt16LE(0, 28);
    nameBuf.copy(lfh, 30);

    const cdh = Buffer.alloc(46 + nameBuf.length);
    cdh.writeUInt32LE(0x02014b50, 0);
    cdh.writeUInt16LE(20, 4);
    cdh.writeUInt16LE(20, 6);
    cdh.writeUInt16LE(0, 8);
    cdh.writeUInt16LE(0, 10);
    cdh.writeUInt16LE(0, 12);
    cdh.writeUInt16LE(0, 14);
    cdh.writeUInt32LE(crc, 16);
    cdh.writeUInt32LE(dataBuf.length, 20);
    cdh.writeUInt32LE(dataBuf.length, 24);
    cdh.writeUInt16LE(nameBuf.length, 28);
    cdh.writeUInt16LE(0, 30);
    cdh.writeUInt16LE(0, 32);
    cdh.writeUInt16LE(0, 34);
    cdh.writeUInt16LE(0, 36);
    cdh.writeUInt32LE(0, 38);
    cdh.writeUInt32LE(offset, 42);
    nameBuf.copy(cdh, 46);

    localParts.push(lfh, dataBuf);
    centralParts.push(cdh);
    offset += lfh.length + dataBuf.length;
  }

  const centralSize = centralParts.reduce((acc, b) => acc + b.length, 0);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(entries.length, 8);
  eocd.writeUInt16LE(entries.length, 10);
  eocd.writeUInt32LE(centralSize, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, ...centralParts, eocd]);
}

function spawnSleeper(ms = 15000) {
  return spawn(process.execPath, ['-e', `setTimeout(() => {}, ${ms})`], {
    stdio: 'ignore',
    windowsHide: true,
  });
}

async function killChildAndWait(child) {
  if (!child || child.exitCode !== null) return;
  const exited = new Promise((resolve) => child.once('exit', resolve));
  try {
    child.kill('SIGTERM');
  } catch {}
  await Promise.race([exited, new Promise((resolve) => setTimeout(resolve, 2000))]);
}

test('AUD-335: clearPluginUpdateStatus never clobbers active in-process or live cross-process update locks', async () => {
  const root = makeFakePluginRoot('4.0.0');
  const statusPath = path.join(root, '.cache', 'plugin-update-status.json');
  const sleeper = spawnSleeper();

  try {
    // 1) Cross-process active lock owned by a live PID within 180s lease must not be clobbered
    const liveDiskStatus = {
      ok: true,
      active: true,
      phase: 'installing',
      percent: 70,
      attemptId: 'upd_live_cross_proc',
      appliedByPid: sleeper.pid,
      updatedAt: Date.now(),
      dismissed: false,
    };
    atomicWriteJsonSync(statusPath, liveDiskStatus);

    const dismissDuringCrossProc = clearPluginUpdateStatus(root);
    assert.equal(dismissDuringCrossProc.active, true);
    assert.equal(dismissDuringCrossProc.attemptId, 'upd_live_cross_proc');

    const diskAfterDismiss = JSON.parse(fs.readFileSync(statusPath, 'utf8'));
    assert.equal(diskAfterDismiss.active, true);
    assert.equal(diskAfterDismiss.phase, 'installing');
    assert.equal(diskAfterDismiss.attemptId, 'upd_live_cross_proc');

    // Once the owning process exits, clearPluginUpdateStatus clears the dead lock cleanly
    await killChildAndWait(sleeper);
    const clearedAfterExit = clearPluginUpdateStatus(root);
    assert.equal(clearedAfterExit.active, false);
    assert.equal(clearedAfterExit.phase, 'idle');
    assert.equal(clearedAfterExit.dismissed, true);

    // 2) Active in-process update job must not be clobbered on disk by clearPluginUpdateStatus
    let releaseFetch;
    const fetchGate = new Promise((resolve) => {
      releaseFetch = resolve;
    });
    const zipBuf = buildStoredZipBuffer([
      { name: 'antigravity-model-router-4.0.1/plugin.json', data: JSON.stringify({ name: 'antigravity-model-router', version: '4.0.1' }) },
      { name: 'antigravity-model-router-4.0.1/core/hello.mjs', data: 'export const ver = "4.0.1";\n' },
    ]);

    const applyPromise = applyPluginUpdate({
      pluginRoot: root,
      downloadUrl: 'https://codeload.github.com/vaszuevvas-coder/antigravity-model-router/zip/refs/tags/v4.0.1',
      targetVersion: '4.0.1',
      awaitCompletion: true,
      fetchFn: async () => {
        await fetchGate;
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-length': String(zipBuf.length) }),
          arrayBuffer: async () => zipBuf,
        };
      },
      extractZipFn: async (_zipPath, destDir) => {
        const extractedRoot = path.join(destDir, 'antigravity-model-router-4.0.1');
        fs.mkdirSync(path.join(extractedRoot, 'core'), { recursive: true });
        fs.writeFileSync(path.join(extractedRoot, 'plugin.json'), JSON.stringify({ name: 'antigravity-model-router', version: '4.0.1' }), 'utf8');
        fs.writeFileSync(path.join(extractedRoot, 'core', 'hello.mjs'), 'export const ver = "4.0.1";\n', 'utf8');
      },
      runInstallFn: async ({ targetDir }) => {
        fs.writeFileSync(path.join(targetDir, 'core', 'hello.mjs'), 'export const ver = "4.0.1";\n', 'utf8');
      },
    });

    // Wait a tick so applyPluginUpdate claims disk lock and enters fetchFn
    await new Promise((resolve) => setTimeout(resolve, 30));

    const dismissInFlight = clearPluginUpdateStatus(root);
    assert.equal(dismissInFlight.active, true);

    const diskInFlight = JSON.parse(fs.readFileSync(statusPath, 'utf8'));
    assert.equal(diskInFlight.active, true);
    assert.equal(diskInFlight.dismissed, false);

    releaseFetch();
    const finalRes = await applyPromise;
    assert.equal(finalRes.ok, true);
    assert.equal(finalRes.phase, 'done');

    // After completion, clearPluginUpdateStatus dismisses cleanly
    const dismissedDone = clearPluginUpdateStatus(root);
    assert.equal(dismissedDone.active, false);
    assert.equal(dismissedDone.phase, 'idle');
    assert.equal(dismissedDone.dismissed, true);
  } finally {
    await killChildAndWait(sleeper);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('AUD-334: lock conflict does not rewrite status file and persistUpdateStatus respects attemptId ownership', async () => {
  const root = makeFakePluginRoot('4.0.0');
  const statusPath = path.join(root, '.cache', 'plugin-update-status.json');
  const sleeper = spawnSleeper();

  try {
    // 1) Read-only lockConflict path must NOT rewrite plugin-update-status.json on disk
    atomicWriteJsonSync(statusPath, {
      ok: true,
      active: true,
      phase: 'downloading',
      attemptId: 'upd_owner_a',
      appliedByPid: sleeper.pid,
      updatedAt: Date.now(),
      dismissed: false,
    });

    const pastTime = new Date(Date.now() - 60_000);
    fs.utimesSync(statusPath, pastTime, pastTime);
    const mtimeBefore = fs.statSync(statusPath).mtimeMs;

    const conflictRes = await applyPluginUpdate({
      pluginRoot: root,
      appliedByPid: process.pid,
      downloadUrl: 'https://codeload.github.com/vaszuevvas-coder/antigravity-model-router/zip/refs/tags/v4.0.2',
      targetVersion: '4.0.2',
    });

    assert.equal(conflictRes.alreadyRunning, true);
    assert.equal(conflictRes.attemptId, 'upd_owner_a');

    const mtimeAfter = fs.statSync(statusPath).mtimeMs;
    assert.equal(mtimeAfter, mtimeBefore, 'lockConflict must return without rewriting plugin-update-status.json');

    await killChildAndWait(sleeper);
    clearPluginUpdateStatus(root);

    // 2) persistUpdateStatus must not clobber a status file owned by a newer attemptId
    const zipBuf = buildStoredZipBuffer([
      { name: 'antigravity-model-router-4.0.2/plugin.json', data: JSON.stringify({ name: 'antigravity-model-router', version: '4.0.2' }) },
      { name: 'antigravity-model-router-4.0.2/core/hello.mjs', data: 'export const ver = "4.0.2";\n' },
    ]);

    const res = await applyPluginUpdate({
      pluginRoot: root,
      downloadUrl: 'https://codeload.github.com/vaszuevvas-coder/antigravity-model-router/zip/refs/tags/v4.0.2',
      targetVersion: '4.0.2',
      fetchFn: async () => ({
        ok: true,
        status: 200,
        headers: new Headers({ 'content-length': String(zipBuf.length) }),
        arrayBuffer: async () => zipBuf,
      }),
      extractZipFn: async (_zipPath, destDir) => {
        const extractedRoot = path.join(destDir, 'antigravity-model-router-4.0.2');
        fs.mkdirSync(path.join(extractedRoot, 'core'), { recursive: true });
        fs.writeFileSync(path.join(extractedRoot, 'plugin.json'), JSON.stringify({ name: 'antigravity-model-router', version: '4.0.2' }), 'utf8');
        fs.writeFileSync(path.join(extractedRoot, 'core', 'hello.mjs'), 'export const ver = "4.0.2";\n', 'utf8');
      },
      runInstallFn: async () => {
        // Simulate another process superseding ownership on disk before this attempt writes terminal status
        atomicWriteJsonSync(statusPath, {
          ok: true,
          active: false,
          phase: 'done',
          attemptId: 'upd_newer_owner',
          targetVersion: '4.0.9',
          needsRestart: true,
          appliedByPid: process.pid + 5555,
          finishedAt: Date.now(),
          updatedAt: Date.now(),
          dismissed: false,
        });
      },
    });

    assert.equal(res.ok, true);
    const persisted = JSON.parse(fs.readFileSync(statusPath, 'utf8'));
    assert.equal(persisted.attemptId, 'upd_newer_owner');
    assert.equal(persisted.targetVersion, '4.0.9');
    assert.equal(getPluginUpdateStatus(root).targetVersion, '4.0.9');
  } finally {
    await killChildAndWait(sleeper);
    fs.rmSync(root, { recursive: true, force: true });
  }
});

test('AUD-336: defaultExtractZip extracts safely with Unicode smart quotes and injection tokens in temp path', async () => {
  const root = makeFakePluginRoot('4.0.0');
  const outerTemp = makeTempDir('amr-aud336-');
  const pwnFile = path.join(outerTemp, 'pwned.txt');
  // Contains U+2019 (’) smart quotes and PowerShell command separators; valid NTFS dir name
  const evilTempDir = path.join(outerTemp, 'user’s;New-Item pwned.txt;’dir');
  fs.mkdirSync(evilTempDir, { recursive: true });

  const prevTunnelTemp = process.env.TUNNEL_TEMP_DIR;
  process.env.TUNNEL_TEMP_DIR = evilTempDir;

  try {
    const zipBuf = buildStoredZipBuffer([
      { name: 'antigravity-model-router-4.0.3/plugin.json', data: JSON.stringify({ name: 'antigravity-model-router', version: '4.0.3' }) },
      { name: 'antigravity-model-router-4.0.3/core/hello.mjs', data: 'export const ver = "smart-quote-ok";\n' },
    ]);

    let extractedHello = '';
    const res = await applyPluginUpdate({
      pluginRoot: root,
      downloadUrl: 'https://codeload.github.com/vaszuevvas-coder/antigravity-model-router/zip/refs/tags/v4.0.3',
      targetVersion: '4.0.3',
      fetchFn: async () => ({
        ok: true,
        status: 200,
        headers: new Headers({ 'content-length': String(zipBuf.length) }),
        arrayBuffer: async () => zipBuf,
      }),
      // Intentionally omit extractZipFn so real defaultExtractZip runs
      runInstallFn: async ({ sourceDir }) => {
        extractedHello = fs.readFileSync(path.join(sourceDir, 'core', 'hello.mjs'), 'utf8');
      },
    });

    assert.equal(res.ok, true, `Expected extraction to succeed with smart-quote path, got error: ${res.error}`);
    assert.equal(res.phase, 'done');
    assert.equal(extractedHello, 'export const ver = "smart-quote-ok";\n');
    assert.equal(fs.existsSync(pwnFile), false, 'PowerShell command injection must not occur');
    assert.equal(fs.existsSync(path.join(evilTempDir, 'pwned.txt')), false);
  } finally {
    if (prevTunnelTemp === undefined) {
      delete process.env.TUNNEL_TEMP_DIR;
    } else {
      process.env.TUNNEL_TEMP_DIR = prevTunnelTemp;
    }
    fs.rmSync(root, { recursive: true, force: true });
    fs.rmSync(outerTemp, { recursive: true, force: true });
  }
});

test('AUD-337: restoreFileInPlace unlinks destination symlinks and junctions before copyFileSync', () => {
  const tmp = makeTempDir('amr-aud337-');
  const srcDir = path.join(tmp, 'src');
  const dstDir = path.join(tmp, 'dst');
  const outsideDir = path.join(tmp, 'outside');
  fs.mkdirSync(srcDir, { recursive: true });
  fs.mkdirSync(dstDir, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });

  try {
    const outsideKeep = path.join(outsideDir, 'keep.txt');
    const outsideSecret = path.join(outsideDir, 'secret.txt');
    fs.writeFileSync(outsideKeep, 'do-not-delete', 'utf8');
    fs.writeFileSync(outsideSecret, 'original-outside-secret', 'utf8');

    // 1) Destination replaced by a directory junction (Windows) or directory symlink (POSIX)
    fs.writeFileSync(path.join(srcDir, 'junc-file.mjs'), 'restored-file-content', 'utf8');
    const dstJuncPath = path.join(dstDir, 'junc-file.mjs');
    fs.symlinkSync(outsideDir, dstJuncPath, process.platform === 'win32' ? 'junction' : 'dir');
    assert.equal(fs.lstatSync(dstJuncPath).isSymbolicLink(), true);

    // 2) Destination replaced by a file symlink (when supported by OS permissions)
    let fileSymlinkCreated = false;
    const dstFileLinkPath = path.join(dstDir, 'linked-file.mjs');
    fs.writeFileSync(path.join(srcDir, 'linked-file.mjs'), 'restored-linked-content', 'utf8');
    try {
      fs.symlinkSync(outsideSecret, dstFileLinkPath, 'file');
      fileSymlinkCreated = true;
    } catch (err) {
      if (process.platform !== 'win32' || (err?.code !== 'EPERM' && err?.code !== 'EACCES')) {
        throw err;
      }
    }

    const res = restoreDirInPlace(srcDir, dstDir);
    assert.equal(res.ok, true, `Expected rollback to succeed, got errors: ${res.errors.join('; ')}`);

    assert.equal(fs.lstatSync(dstJuncPath).isSymbolicLink(), false);
    assert.equal(fs.readFileSync(dstJuncPath, 'utf8'), 'restored-file-content');
    assert.equal(fs.readFileSync(outsideKeep, 'utf8'), 'do-not-delete');

    if (fileSymlinkCreated) {
      assert.equal(fs.lstatSync(dstFileLinkPath).isSymbolicLink(), false);
      assert.equal(fs.readFileSync(dstFileLinkPath, 'utf8'), 'restored-linked-content');
      assert.equal(
        fs.readFileSync(outsideSecret, 'utf8'),
        'original-outside-secret',
        'restoreFileInPlace must never follow file symlink and overwrite external target'
      );
    }
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

test('AUD-333: rollback pruning does not delete restored files/dirs when casing changed on case-insensitive FS', () => {
  const tmp = makeTempDir('amr-aud333-');
  const srcDir = path.join(tmp, 'src');
  const dstDir = path.join(tmp, 'dst');
  const rollbackDir = path.join(tmp, 'rb');
  const installTarget = path.join(tmp, 'target');

  try {
    // Prepare rollback source with mixed-case file and subdirectory
    fs.mkdirSync(path.join(srcDir, 'SubDir'), { recursive: true });
    fs.writeFileSync(path.join(srcDir, 'Foo.mjs'), 'v1-foo', 'utf8');
    fs.writeFileSync(path.join(srcDir, 'SubDir', 'Nested.mjs'), 'v1-nested', 'utf8');

    // Simulate failed installer replacing them with lowercase variants + extra files
    fs.mkdirSync(path.join(dstDir, 'subdir'), { recursive: true });
    fs.writeFileSync(path.join(dstDir, 'foo.mjs'), 'broken-v2-foo', 'utf8');
    fs.writeFileSync(path.join(dstDir, 'extra.mjs'), 'should-be-pruned', 'utf8');
    fs.writeFileSync(path.join(dstDir, 'subdir', 'nested.mjs'), 'broken-v2-nested', 'utf8');
    fs.writeFileSync(path.join(dstDir, 'subdir', 'junk.mjs'), 'should-be-pruned', 'utf8');

    const dirRes = restoreDirInPlace(srcDir, dstDir);
    assert.equal(dirRes.ok, true, `restoreDirInPlace failed: ${dirRes.errors.join('; ')}`);

    assert.equal(fs.existsSync(path.join(dstDir, 'Foo.mjs')), true, 'Restored Foo.mjs must not be pruned');
    assert.equal(fs.readFileSync(path.join(dstDir, 'Foo.mjs'), 'utf8'), 'v1-foo');
    assert.equal(fs.existsSync(path.join(dstDir, 'extra.mjs')), false, 'Unrelated extra.mjs must still be pruned');

    assert.equal(fs.existsSync(path.join(dstDir, 'SubDir', 'Nested.mjs')), true, 'Restored SubDir/Nested.mjs must not be pruned');
    assert.equal(fs.readFileSync(path.join(dstDir, 'SubDir', 'Nested.mjs'), 'utf8'), 'v1-nested');
    assert.equal(fs.existsSync(path.join(dstDir, 'SubDir', 'junk.mjs')), false, 'Extra subdir/junk.mjs must be pruned');

    if (process.platform === 'win32' || process.platform === 'darwin') {
      const topNames = fs.readdirSync(dstDir);
      assert.ok(topNames.includes('Foo.mjs'), `Expected restored exact casing Foo.mjs, got: ${topNames.join(', ')}`);
      assert.ok(topNames.includes('SubDir'), `Expected restored exact casing SubDir, got: ${topNames.join(', ')}`);
    }

    // Verify restoreRollbackTree stagedNames case-insensitivity against absentEntries
    const stagedCoreDir = process.platform === 'win32' || process.platform === 'darwin' ? 'CORE' : 'core';
    fs.mkdirSync(path.join(rollbackDir, stagedCoreDir), { recursive: true });
    fs.writeFileSync(path.join(rollbackDir, stagedCoreDir, 'app.mjs'), 'v1-core', 'utf8');
    fs.writeFileSync(
      path.join(rollbackDir, '.rollback-manifest.json'),
      JSON.stringify({ absentEntries: ['core', 'scripts'] }, null, 2),
      'utf8'
    );
    fs.mkdirSync(path.join(installTarget, 'core'), { recursive: true });
    fs.mkdirSync(path.join(installTarget, 'scripts'), { recursive: true });
    fs.writeFileSync(path.join(installTarget, 'scripts', 'new.mjs'), 'remove-me', 'utf8');

    const treeRes = restoreRollbackTree(rollbackDir, installTarget);
    assert.equal(treeRes.ok, true, `restoreRollbackTree failed: ${treeRes.errors.join('; ')}`);
    assert.equal(fs.readFileSync(path.join(installTarget, 'core', 'app.mjs'), 'utf8'), 'v1-core');
    assert.equal(fs.existsSync(path.join(installTarget, 'scripts')), false);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});
