import { makeTempDir, registerSuiteLifecycle } from './helpers/router-test-env.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';

import {
  REPLACEABLE_UPDATE_ENTRIES,
  applyPluginUpdate,
  restoreRollbackTree,
  stageRollbackTree,
} from '../core/plugin-updater.mjs';
import { SqliteKnowledgeHub } from '../core/sqlite-knowledge-hub.mjs';

registerSuiteLifecycle(test);

function spawnDirectoryCwdHolder(targetCwd) {
  return new Promise((resolveHolder, rejectHolder) => {
    const child = spawn(
      process.execPath,
      ['-e', 'process.stdout.write("READY\\n"); setInterval(() => {}, 5000);'],
      {
        cwd: targetCwd,
        windowsHide: true,
        stdio: ['ignore', 'pipe', 'pipe'],
      }
    );
    let settled = false;
    const timer = setTimeout(() => {
      if (!settled) {
        settled = true;
        try { child.kill(); } catch {}
        rejectHolder(new Error(`Timed out waiting for cwd holder in ${targetCwd}`));
      }
    }, 5000);
    child.once('error', (err) => {
      if (!settled) {
        settled = true;
        clearTimeout(timer);
        rejectHolder(err);
      }
    });
    child.stdout.on('data', (chunk) => {
      if (!settled && String(chunk).includes('READY')) {
        settled = true;
        clearTimeout(timer);
        resolveHolder(child);
      }
    });
  });
}

async function stopChildProcess(child) {
  if (!child || child.exitCode !== null) return;
  await new Promise((resolveStop) => {
    const t = setTimeout(resolveStop, 1500);
    child.once('exit', () => {
      clearTimeout(t);
      resolveStop();
    });
    try {
      child.kill();
    } catch {
      clearTimeout(t);
      resolveStop();
    }
  });
}

function makeInstalledPluginFixture(version = '4.12.1') {
  const dir = makeTempDir('amr-wave2-upd-');
  fs.mkdirSync(path.join(dir, 'core'), { recursive: true });
  fs.mkdirSync(path.join(dir, 'sidecars', 'panel'), { recursive: true });
  fs.writeFileSync(
    path.join(dir, 'plugin.json'),
    JSON.stringify({
      name: 'antigravity-model-router',
      version,
      repository: { type: 'git', url: 'https://github.com/vaszuevvas-coder/antigravity-model-router.git' },
    }, null, 2),
    'utf8'
  );
  fs.writeFileSync(
    path.join(dir, 'router-state.json'),
    JSON.stringify({ uiLanguage: 'ru', customCanary: 'intact' }, null, 2),
    'utf8'
  );
  fs.writeFileSync(
    path.join(dir, 'models-catalog.json'),
    JSON.stringify({ schemaVersion: 2, models: [{ name: 'qwen3.5:9b' }] }, null, 2),
    'utf8'
  );
  fs.writeFileSync(
    path.join(dir, 'sidecars', 'panel', 'server.mjs'),
    'export const panelServer = "v1-intact";\n',
    'utf8'
  );
  fs.writeFileSync(
    path.join(dir, 'sidecars', 'panel', 'ui.html'),
    '<!doctype html><title>Panel v1</title>\n',
    'utf8'
  );
  fs.writeFileSync(
    path.join(dir, 'core', 'engine.mjs'),
    'export const engineVersion = 1;\n',
    'utf8'
  );
  return dir;
}

test('HIGH-14 (1): restoreRollbackTree restores sidecars/panel/server.mjs & models-catalog.json in-place when cwd holds sidecars/panel (Windows EBUSY)', async () => {
  assert.equal(
    REPLACEABLE_UPDATE_ENTRIES.includes('models-catalog.json'),
    true,
    'models-catalog.json must be included in REPLACEABLE_UPDATE_ENTRIES'
  );

  const installedRoot = makeInstalledPluginFixture('4.12.1');
  const panelDir = path.join(installedRoot, 'sidecars', 'panel');
  const origCatalog = fs.readFileSync(path.join(installedRoot, 'models-catalog.json'), 'utf8');
  const origServer = fs.readFileSync(path.join(panelDir, 'server.mjs'), 'utf8');
  const origUi = fs.readFileSync(path.join(panelDir, 'ui.html'), 'utf8');
  const fakeZip = Buffer.from('PK\x03\x04wave2-high14-zip');

  let panelCwdHolder = null;
  let extraDirCwdHolder = null;
  try {
    panelCwdHolder = await spawnDirectoryCwdHolder(panelDir);

    const res = await applyPluginUpdate({
      pluginRoot: installedRoot,
      downloadUrl: 'https://codeload.github.com/vaszuevvas-coder/antigravity-model-router/zip/refs/tags/v4.12.2',
      targetVersion: '4.12.2',
      forceApply: true,
      lang: 'en',
      fetchFn: async () => ({
        ok: true,
        status: 200,
        url: 'https://codeload.github.com/vaszuevvas-coder/antigravity-model-router/zip/refs/tags/v4.12.2',
        headers: { get: () => String(fakeZip.length) },
        arrayBuffer: async () => fakeZip.buffer.slice(fakeZip.byteOffset, fakeZip.byteOffset + fakeZip.byteLength),
      }),
      extractZipFn: async (_zipPath, destDir) => {
        const inner = path.join(destDir, 'antigravity-model-router-4.12.2');
        fs.mkdirSync(inner, { recursive: true });
        fs.writeFileSync(
          path.join(inner, 'plugin.json'),
          JSON.stringify({
            name: 'antigravity-model-router',
            version: '4.12.2',
            repository: { type: 'git', url: 'https://github.com/vaszuevvas-coder/antigravity-model-router.git' },
          }),
          'utf8'
        );
      },
      runInstallFn: async ({ targetDir }) => {
        // Simulate partial destructive install before crash while server.mjs holds cwd in sidecars/panel
        fs.writeFileSync(path.join(targetDir, 'sidecars', 'panel', 'server.mjs'), 'CORRUPTED_PARTIAL_SERVER', 'utf8');
        fs.unlinkSync(path.join(targetDir, 'sidecars', 'panel', 'ui.html'));
        fs.writeFileSync(path.join(targetDir, 'sidecars', 'panel', 'orphan-extra.mjs'), 'export const junk = true;\n', 'utf8');

        const extraSubDir = path.join(targetDir, 'sidecars', 'panel', 'extra-cwd-locked');
        fs.mkdirSync(extraSubDir, { recursive: true });
        fs.writeFileSync(path.join(extraSubDir, 'junk.txt'), 'remove-me', 'utf8');
        extraDirCwdHolder = await spawnDirectoryCwdHolder(extraSubDir);

        fs.writeFileSync(path.join(targetDir, 'models-catalog.json'), '{"corrupted":true}', 'utf8');
        fs.mkdirSync(path.join(targetDir, 'assets'), { recursive: true });
        fs.writeFileSync(path.join(targetDir, 'assets', 'new-file.txt'), 'unwanted-new-dir', 'utf8');
        fs.unlinkSync(path.join(targetDir, 'router-state.json'));

        throw new Error('Simulated installer failure with active panel cwd');
      },
    });

    assert.equal(res.ok, false);
    assert.equal(res.phase, 'error');
    assert.doesNotMatch(res.error, /rollback failed/i, `Rollback must succeed cleanly without EBUSY wipe, got: ${res.error}`);

    assert.equal(fs.readFileSync(path.join(panelDir, 'server.mjs'), 'utf8'), origServer);
    assert.equal(fs.readFileSync(path.join(panelDir, 'ui.html'), 'utf8'), origUi);
    assert.equal(fs.existsSync(path.join(panelDir, 'orphan-extra.mjs')), false);
    assert.equal(fs.existsSync(path.join(panelDir, 'extra-cwd-locked', 'junk.txt')), false);
    assert.equal(fs.readFileSync(path.join(installedRoot, 'models-catalog.json'), 'utf8'), origCatalog);
    assert.equal(fs.existsSync(path.join(installedRoot, 'assets')), false, 'Newly created entry absent before update must be pruned on rollback');
    assert.equal(JSON.parse(fs.readFileSync(path.join(installedRoot, 'router-state.json'), 'utf8')).customCanary, 'intact');
  } finally {
    await stopChildProcess(extraDirCwdHolder);
    await stopChildProcess(panelCwdHolder);
    try { fs.rmSync(installedRoot, { recursive: true, force: true, maxRetries: 8, retryDelay: 60 }); } catch {}
  }
});

test('HIGH-14 (2): applyPluginUpdate preserves rollbackDir on disk (cleaning sibling temp files) and reports rollbackDir when rollback fails', async () => {
  const installedRoot = makeInstalledPluginFixture('4.12.1');
  const origCatalog = fs.readFileSync(path.join(installedRoot, 'models-catalog.json'), 'utf8');
  const origEngine = fs.readFileSync(path.join(installedRoot, 'core', 'engine.mjs'), 'utf8');
  const fakeZip = Buffer.from('PK\x03\x04wave2-rb-fail-zip');

  let lockHolder = null;
  let lockedParentForPosix = '';
  let preservedRollbackDir = '';
  try {
    const failRes = await applyPluginUpdate({
      pluginRoot: installedRoot,
      downloadUrl: 'https://codeload.github.com/vaszuevvas-coder/antigravity-model-router/zip/refs/tags/v4.12.2',
      targetVersion: '4.12.2',
      forceApply: true,
      lang: 'en',
      fetchFn: async () => ({
        ok: true,
        status: 200,
        url: 'https://codeload.github.com/vaszuevvas-coder/antigravity-model-router/zip/refs/tags/v4.12.2',
        headers: { get: () => String(fakeZip.length) },
        arrayBuffer: async () => fakeZip.buffer.slice(fakeZip.byteOffset, fakeZip.byteOffset + fakeZip.byteLength),
      }),
      extractZipFn: async (_zipPath, destDir) => {
        const inner = path.join(destDir, 'antigravity-model-router-4.12.2');
        fs.mkdirSync(inner, { recursive: true });
        fs.writeFileSync(
          path.join(inner, 'plugin.json'),
          JSON.stringify({
            name: 'antigravity-model-router',
            version: '4.12.2',
            repository: { type: 'git', url: 'https://github.com/vaszuevvas-coder/antigravity-model-router.git' },
          }),
          'utf8'
        );
      },
      runInstallFn: async ({ targetDir }) => {
        const engineFile = path.join(targetDir, 'core', 'engine.mjs');
        fs.unlinkSync(engineFile);
        if (process.platform === 'win32') {
          // Replace engine.mjs file with a cwd-locked directory so file restore genuinely fails with EBUSY
          fs.mkdirSync(engineFile, { recursive: true });
          lockHolder = await spawnDirectoryCwdHolder(engineFile);
        } else {
          lockedParentForPosix = path.join(targetDir, 'core');
          fs.chmodSync(lockedParentForPosix, 0o500);
        }
        throw new Error('Simulated install crash with unrecoverable rollback lock');
      },
    });

    preservedRollbackDir = String(failRes.rollbackDir || '');
    assert.equal(failRes.ok, false);
    assert.equal(failRes.phase, 'error');
    assert.ok(preservedRollbackDir.length > 0, 'Failed rollback status must expose rollbackDir');
    assert.match(failRes.error, /rollback failed/i);
    assert.equal(failRes.error.includes(preservedRollbackDir), true, 'Error message must include preserved rollbackDir path');

    assert.equal(fs.existsSync(preservedRollbackDir), true, 'rollbackDir must be preserved on disk when rollback fails');
    assert.equal(fs.readFileSync(path.join(preservedRollbackDir, 'core', 'engine.mjs'), 'utf8'), origEngine);
    assert.equal(fs.readFileSync(path.join(preservedRollbackDir, 'models-catalog.json'), 'utf8'), origCatalog);

    // Sibling temp artifacts (update.zip, extracted/) must still be cleaned up
    const parentTempWorkDir = path.dirname(preservedRollbackDir);
    assert.equal(fs.existsSync(path.join(parentTempWorkDir, 'update.zip')), false);
    assert.equal(fs.existsSync(path.join(parentTempWorkDir, 'extracted')), false);

    // Direct unit check on stageRollbackTree + restoreRollbackTree once lock is released
    await stopChildProcess(lockHolder);
    lockHolder = null;
    if (lockedParentForPosix) {
      fs.chmodSync(lockedParentForPosix, 0o755);
      lockedParentForPosix = '';
    }
    const manualRecovery = restoreRollbackTree(preservedRollbackDir, installedRoot);
    assert.equal(manualRecovery.ok, true);
    assert.equal(fs.readFileSync(path.join(installedRoot, 'core', 'engine.mjs'), 'utf8'), origEngine);
  } finally {
    await stopChildProcess(lockHolder);
    if (lockedParentForPosix) {
      try { fs.chmodSync(lockedParentForPosix, 0o755); } catch {}
    }
    if (preservedRollbackDir) {
      try { fs.rmSync(path.dirname(preservedRollbackDir), { recursive: true, force: true, maxRetries: 8, retryDelay: 60 }); } catch {}
    }
    try { fs.rmSync(installedRoot, { recursive: true, force: true, maxRetries: 8, retryDelay: 60 }); } catch {}
  }
});

test('HIGH-32: transient SQLITE_BUSY under BEGIN EXCLUSIVE returns sqlite_busy without creating .fallback.json and recovers cleanly after COMMIT', async () => {
  const { DatabaseSync } = await import('node:sqlite');
  const tmpDir = makeTempDir('amr-wave2-sqlbusy-');
  const wsDir = path.join(tmpDir, 'workspace');
  fs.mkdirSync(wsDir, { recursive: true });

  const coldDbPath = path.join(tmpDir, 'cold-hub.sqlite');
  const warmDbPath = path.join(tmpDir, 'warm-hub.sqlite');
  const coldHub = new SqliteKnowledgeHub({ dbPath: coldDbPath });
  const warmHub = new SqliteKnowledgeHub({ dbPath: warmDbPath });
  let holderCold = null;
  let holderWarm = null;

  try {
    // 1. Cold hub: BEGIN EXCLUSIVE held before _ensureDb() initializes schema
    holderCold = new DatabaseSync(coldDbPath);
    holderCold.exec('PRAGMA journal_mode = DELETE;');
    holderCold.exec('BEGIN EXCLUSIVE; CREATE TABLE ext_hold (id INTEGER);');

    const tCold0 = Date.now();
    const coldCcr = coldHub.storeCcrBlob({ text: 'line1\nline2\n', workspaceRoot: wsDir });
    const coldElapsedMs = Date.now() - tCold0;
    assert.equal(coldCcr.ok, false);
    assert.equal(coldCcr.error, 'sqlite_busy');
    assert.equal(coldCcr.transient, true);
    assert.ok(coldElapsedMs >= 1400, `Expected 3 busy_timeout=750ms retries in _ensureDb(), took ${coldElapsedMs}ms`);

    // Simulate subsequent calls while still locked without waiting another 3x750ms each time
    const origEnsure = coldHub._ensureDb.bind(coldHub);
    coldHub._ensureDb = () => {
      coldHub.backend = 'sqlite_wal';
      return null;
    };
    const coldVr = coldHub.recordVictoryRecipe({
      workspaceRoot: wsDir,
      errorExcerpt: 'TypeError: busy test',
      fixSummary: 'Retry after lock',
    });
    assert.deepEqual(coldVr, { ok: false, error: 'sqlite_busy', transient: true });

    const coldDel = coldHub.deleteInstinct({ id: 'inst_123', workspaceRoot: wsDir });
    assert.deepEqual(coldDel, { ok: false, deleted: false, id: 'inst_123', error: 'sqlite_busy', transient: true });

    const coldReadCcr = coldHub.retrieveCcrBlob({ hash: 'a'.repeat(16) });
    assert.deepEqual(coldReadCcr, { ok: false, error: 'sqlite_busy', transient: true });

    assert.deepEqual(coldHub.listVictoryRecipes(wsDir), []);
    assert.equal(coldHub.getInstinctById('inst_123', wsDir), null);
    const coldStats = coldHub.getStats(wsDir);
    assert.equal(coldStats.ok, false);
    assert.equal(coldStats.backend, 'sqlite_wal');
    assert.equal(coldStats.error, 'sqlite_busy');
    assert.equal(coldStats.transient, true);
    assert.equal(fs.existsSync(coldHub.jsonFallbackPath), false, 'Cold SQLITE_BUSY must NEVER create .fallback.json');

    coldHub._ensureDb = origEnsure;
    holderCold.exec('COMMIT;');
    holderCold.close();
    holderCold = null;

    // After COMMIT, coldHub recovers cleanly into SQLite WAL with zero split-brain
    const recCcr = coldHub.storeCcrBlob({ text: 'recovered line 1\nrecovered line 2', workspaceRoot: wsDir });
    assert.equal(recCcr.ok, true);
    const recVr = coldHub.recordVictoryRecipe({
      workspaceRoot: wsDir,
      errorExcerpt: 'ReferenceError: recovered',
      fixSummary: 'Use initialized binding',
    });
    assert.equal(recVr.ok, true);
    assert.equal(coldHub.backend, 'sqlite_wal');
    assert.equal(fs.existsSync(coldHub.jsonFallbackPath), false, 'Recovered SQLite hub must keep zero .fallback.json');

    // 2. Warm hub: already initialized in WAL mode with existing data, then locked by external BEGIN EXCLUSIVE
    const seededInst = warmHub.recordInstinct({
      workspaceRoot: wsDir,
      pattern: 'Always verify WAL recovery after exclusive lock',
      category: 'invariant',
    });
    assert.equal(seededInst.ok, true);
    const seededBlob = warmHub.storeCcrBlob({ text: 'warm seeded output\n', workspaceRoot: wsDir });
    assert.equal(seededBlob.ok, true);

    warmHub.db.exec('PRAGMA busy_timeout = 120;');
    holderWarm = new DatabaseSync(warmDbPath);
    holderWarm.exec('PRAGMA busy_timeout = 0;');
    holderWarm.exec('BEGIN EXCLUSIVE;');

    const warmBusyBlob = warmHub.storeCcrBlob({ text: 'blocked write\n', workspaceRoot: wsDir });
    assert.deepEqual(warmBusyBlob, { ok: false, error: 'sqlite_busy', transient: true });

    const warmBusyVr = warmHub.recordVictoryRecipe({
      workspaceRoot: wsDir,
      errorExcerpt: 'Error: blocked recipe',
      fixSummary: 'Do not split-brain to JSON',
    });
    assert.deepEqual(warmBusyVr, { ok: false, error: 'sqlite_busy', transient: true });

    const warmBusyDel = warmHub.deleteInstinct({ id: seededInst.id, workspaceRoot: wsDir });
    assert.deepEqual(warmBusyDel, {
      ok: false,
      deleted: false,
      id: seededInst.id,
      error: 'sqlite_busy',
      transient: true,
    });
    assert.equal(fs.existsSync(warmHub.jsonFallbackPath), false, 'Warm SQLITE_BUSY must NEVER create .fallback.json');

    holderWarm.exec('COMMIT;');
    holderWarm.close();
    holderWarm = null;

    // Seeded instinct and CCR blob remain intact, and subsequent deleteInstinct succeeds cleanly
    const readAfterUnlock = warmHub.retrieveCcrBlob({ hash: seededBlob.hash });
    assert.equal(readAfterUnlock.ok, true);
    assert.match(readAfterUnlock.text, /warm seeded output/);

    const delAfterUnlock = warmHub.deleteInstinct({ id: seededInst.id, workspaceRoot: wsDir });
    assert.equal(delAfterUnlock.ok, true);
    assert.equal(delAfterUnlock.deleted, true);
    assert.equal(fs.existsSync(warmHub.jsonFallbackPath), false);

    // 3. Explicit json_fallback (both forceFallback and monkeypatched backend='json_fallback') still works identically
    const fbHub = new SqliteKnowledgeHub({ dbPath: path.join(tmpDir, 'explicit-fb.sqlite'), forceFallback: true });
    const fbBlob = fbHub.storeCcrBlob({ text: 'fallback still works\n', workspaceRoot: wsDir });
    assert.equal(fbBlob.ok, true);
    assert.equal(fs.existsSync(fbHub.jsonFallbackPath), true);
    assert.equal(fbHub.retrieveCcrBlob({ hash: fbBlob.hash }).ok, true);
    fbHub.close();
  } finally {
    if (holderCold) {
      try { holderCold.exec('ROLLBACK;'); } catch {}
      try { holderCold.close(); } catch {}
    }
    if (holderWarm) {
      try { holderWarm.exec('ROLLBACK;'); } catch {}
      try { holderWarm.close(); } catch {}
    }
    coldHub.close();
    warmHub.close();
    try { fs.rmSync(tmpDir, { recursive: true, force: true, maxRetries: 8, retryDelay: 60 }); } catch {}
  }
});
