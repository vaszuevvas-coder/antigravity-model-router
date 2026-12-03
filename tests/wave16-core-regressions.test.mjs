import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { makeTempDir, registerSuiteLifecycle } from './helpers/router-test-env.mjs';
import {
  readOpenSpecDelta,
  saveReusableBlock,
  upsertOpenSpecDelta,
} from '../core/reusable-blocks-specs.mjs';
import {
  backupRouterProfile,
  restoreRouterProfile,
} from '../core/router-cli.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const CLI_PATH = path.join(ROOT_DIR, 'core', 'router-cli.mjs');

registerSuiteLifecycle(test);

function wsHashFor(wsDir) {
  const norm = (process.platform === 'win32' ? path.resolve(wsDir).toLowerCase() : path.resolve(wsDir)).replace(/\\/g, '/');
  return createHash('sha1').update(norm).digest('hex').slice(0, 12);
}

test('AUD-517: saveReusableBlock returns { ok: false, error } on unwritable cacheDir or I/O failure without throwing', () => {
  const tmpDir = makeTempDir('wave16-aud517-');
  const wsDir = path.join(tmpDir, 'ws');
  fs.mkdirSync(wsDir, { recursive: true });

  // Case 1: cacheDir points to an existing regular file (mkdirSync ENOTDIR/EEXIST)
  const fileAsCacheDir = path.join(tmpDir, 'not-a-dir');
  fs.writeFileSync(fileAsCacheDir, 'blocker', 'utf8');
  const resFileCache = saveReusableBlock({
    workspaceRoot: wsDir,
    name: 'lint-check',
    command: 'npm run lint',
    cacheDir: fileAsCacheDir,
  });
  assert.equal(resFileCache.ok, false);
  assert.match(String(resFileCache.error || ''), /^block_write_error:/);

  // Case 2: reusable-blocks.json path is a directory (updateJsonAtomicSync EISDIR)
  const badBlocksCache = path.join(tmpDir, 'bad-cache');
  fs.mkdirSync(path.join(badBlocksCache, 'reusable-blocks.json'), { recursive: true });
  const resDirTarget = saveReusableBlock({
    workspaceRoot: wsDir,
    name: 'test-check',
    command: 'npm test',
    cacheDir: badBlocksCache,
  });
  assert.equal(resDirTarget.ok, false);
  assert.match(String(resDirTarget.error || ''), /^block_write_error:/);

  // Case 3: CLI `blocks save` exits 1 and prints structured JSON error instead of crashing
  const cliRun = spawnSync(process.execPath, [CLI_PATH, 'blocks', 'save', 'lint-check', 'npm run lint'], {
    cwd: wsDir,
    env: { ...process.env, TUNNEL_CACHE_DIR: fileAsCacheDir },
    encoding: 'utf8',
  });
  assert.equal(cliRun.status, 1);
  const parsed = JSON.parse(cliRun.stdout);
  assert.equal(parsed.ok, false);
  assert.match(String(parsed.error || ''), /^block_write_error:/);
});

test('AUD-515: readOpenSpecDelta catches lock timeouts, avoids recreating deleted dirs, and reports metaPath I/O errors as spec_read_error', () => {
  const tmpDir = makeTempDir('wave16-aud515-');
  const wsDir = path.join(tmpDir, 'ws');
  const cacheDir = path.join(tmpDir, 'cache');
  fs.mkdirSync(wsDir, { recursive: true });
  fs.mkdirSync(cacheDir, { recursive: true });

  const up = upsertOpenSpecDelta({
    workspaceRoot: wsDir,
    cacheDir,
    slug: 'delta-io',
    title: 'Delta I/O Test',
    phase: 'propose',
    content: '# Spec content',
  });
  assert.equal(up.ok, true);

  const specsDir = path.join(cacheDir, 'specs', wsHashFor(wsDir));
  const metaPath = path.join(specsDir, 'delta-io.meta.json');

  // Case 1: metaPath replaced by a directory -> OS EISDIR must return spec_read_error, NOT corrupt_spec_meta
  fs.unlinkSync(metaPath);
  fs.mkdirSync(metaPath, { recursive: true });
  const eisdirRes = readOpenSpecDelta({ workspaceRoot: wsDir, cacheDir, slug: 'delta-io' });
  assert.equal(eisdirRes.ok, false);
  assert.match(String(eisdirRes.error || ''), /^spec_read_error:/);
  fs.rmSync(metaPath, { recursive: true, force: true });

  // Case 2: truly corrupt JSON in metaPath still returns corrupt_spec_meta
  fs.writeFileSync(metaPath, '{broken json', 'utf8');
  const corruptRes = readOpenSpecDelta({ workspaceRoot: wsDir, cacheDir, slug: 'delta-io' });
  assert.equal(corruptRes.ok, false);
  assert.equal(corruptRes.error, 'corrupt_spec_meta');

  // Restore valid meta and test Case 3: live lock timeout is caught and returned as spec_read_error
  const up2 = upsertOpenSpecDelta({
    workspaceRoot: wsDir,
    cacheDir,
    slug: 'delta-io',
    title: 'Delta I/O Test',
    phase: 'propose',
    content: '# Spec content',
  });
  assert.equal(up2.ok, true);

  const lockDir = `${metaPath}.lock`;
  fs.mkdirSync(lockDir, { recursive: true });
  fs.writeFileSync(path.join(lockDir, 'owner'), `${process.pid}:${Date.now()}:held`, 'utf8');
  try {
    const timeoutRes = readOpenSpecDelta({ workspaceRoot: wsDir, cacheDir, slug: 'delta-io' });
    assert.equal(timeoutRes.ok, false);
    assert.match(String(timeoutRes.error || ''), /^spec_read_error:.*Lock acquisition timeout/i);
  } finally {
    fs.rmSync(lockDir, { recursive: true, force: true });
  }

  // Case 4: read-only call on deleted specsDir never recreates it
  fs.rmSync(specsDir, { recursive: true, force: true });
  const missingRes = readOpenSpecDelta({ workspaceRoot: wsDir, cacheDir, slug: 'delta-io' });
  assert.deepEqual(missingRes, { ok: false, error: 'spec_not_found' });
  assert.equal(fs.existsSync(specsDir), false);
});

test('AUD-520: backupRouterProfile aborts without overwriting valid backups when router-state.json is corrupt, non-object, or unreadable', () => {
  const tmpDir = makeTempDir('wave16-aud520-');
  const cacheDir = path.join(tmpDir, 'cache');
  const fakeHome = path.join(tmpDir, 'home');
  const stateFile = path.join(tmpDir, 'router-state.json');
  fs.mkdirSync(cacheDir, { recursive: true });
  fs.mkdirSync(path.join(fakeHome, '.gemini'), { recursive: true });

  const localBackupPath = path.join(cacheDir, 'router-profile-backup.json');
  const homeBackupPath = path.join(fakeHome, '.gemini', 'router-profile-backup.json');
  const validSnapshot = {
    version: '4.12.2',
    state: { subscriptionTier: 'ultra', uiLanguage: 'ru', sentinel: 'keep-valid-backup' },
    cacheFiles: {},
  };
  fs.writeFileSync(localBackupPath, JSON.stringify(validSnapshot, null, 2), 'utf8');
  fs.writeFileSync(homeBackupPath, JSON.stringify(validSnapshot, null, 2), 'utf8');

  const prevCache = process.env.TUNNEL_CACHE_DIR;
  const prevState = process.env.TUNNEL_TEST_STATE_PATH;
  const prevUserProfile = process.env.USERPROFILE;
  const prevHome = process.env.HOME;
  const prevIsolate = process.env.TUNNEL_TEST_ISOLATE_INSTALLED;

  process.env.TUNNEL_CACHE_DIR = cacheDir;
  process.env.TUNNEL_TEST_STATE_PATH = stateFile;
  process.env.USERPROFILE = fakeHome;
  process.env.HOME = fakeHome;
  delete process.env.TUNNEL_TEST_ISOLATE_INSTALLED;

  try {
    // Case 1: corrupt JSON in router-state.json
    fs.writeFileSync(stateFile, '{corrupt json', 'utf8');
    const corruptRes = backupRouterProfile('');
    assert.equal(corruptRes.ok, false);
    assert.equal(JSON.parse(fs.readFileSync(localBackupPath, 'utf8')).state.sentinel, 'keep-valid-backup');
    assert.equal(JSON.parse(fs.readFileSync(homeBackupPath, 'utf8')).state.sentinel, 'keep-valid-backup');

    // Case 2: non-plain-object JSON (array) in router-state.json
    fs.writeFileSync(stateFile, '["not", "an", "object"]', 'utf8');
    const arrayRes = backupRouterProfile('');
    assert.equal(arrayRes.ok, false);
    assert.equal(JSON.parse(fs.readFileSync(localBackupPath, 'utf8')).state.sentinel, 'keep-valid-backup');
    assert.equal(JSON.parse(fs.readFileSync(homeBackupPath, 'utf8')).state.sentinel, 'keep-valid-backup');

    // Case 3: unreadable stateFile (EISDIR)
    fs.unlinkSync(stateFile);
    fs.mkdirSync(stateFile, { recursive: true });
    const ioErrRes = backupRouterProfile('');
    assert.equal(ioErrRes.ok, false);
    assert.equal(JSON.parse(fs.readFileSync(localBackupPath, 'utf8')).state.sentinel, 'keep-valid-backup');
    assert.equal(JSON.parse(fs.readFileSync(homeBackupPath, 'utf8')).state.sentinel, 'keep-valid-backup');
    fs.rmSync(stateFile, { recursive: true, force: true });

    // Case 4: valid stateFile succeeds and updates both backups
    fs.writeFileSync(stateFile, JSON.stringify({ subscriptionTier: 'pro', uiLanguage: 'en' }), 'utf8');
    const okRes = backupRouterProfile('');
    assert.equal(okRes.ok, true);
    assert.equal(JSON.parse(fs.readFileSync(localBackupPath, 'utf8')).state.subscriptionTier, 'pro');
    assert.equal(JSON.parse(fs.readFileSync(homeBackupPath, 'utf8')).state.subscriptionTier, 'pro');
  } finally {
    if (prevCache === undefined) delete process.env.TUNNEL_CACHE_DIR;
    else process.env.TUNNEL_CACHE_DIR = prevCache;
    if (prevState === undefined) delete process.env.TUNNEL_TEST_STATE_PATH;
    else process.env.TUNNEL_TEST_STATE_PATH = prevState;
    if (prevUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = prevUserProfile;
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    if (prevIsolate === undefined) delete process.env.TUNNEL_TEST_ISOLATE_INSTALLED;
    else process.env.TUNNEL_TEST_ISOLATE_INSTALLED = prevIsolate;
  }
});

test('AUD-522: restoreRouterProfile rejects JSON arrays, empty snapshots, and corrupt non-object state/cacheFiles without mutating state', () => {
  const tmpDir = makeTempDir('wave16-aud522-');
  const cacheDir = path.join(tmpDir, 'cache');
  const stateFile = path.join(tmpDir, 'router-state.json');
  fs.mkdirSync(cacheDir, { recursive: true });
  fs.writeFileSync(stateFile, JSON.stringify({ subscriptionTier: 'pro', uiLanguage: 'ru' }, null, 2), 'utf8');

  const prevCache = process.env.TUNNEL_CACHE_DIR;
  const prevState = process.env.TUNNEL_TEST_STATE_PATH;
  process.env.TUNNEL_CACHE_DIR = cacheDir;
  process.env.TUNNEL_TEST_STATE_PATH = stateFile;

  try {
    const malformedCases = [
      { name: 'json-array', payload: [] },
      { name: 'empty-object', payload: {} },
      { name: 'unrelated-object', payload: { version: '4.12.2', createdAt: '2026-01-01T00:00:00.000Z' } },
      { name: 'empty-cacheFiles-only', payload: { cacheFiles: {} } },
      { name: 'corrupt-state-string', payload: { state: 'corrupt' } },
      { name: 'corrupt-state-array', payload: { state: ['a'] } },
      { name: 'corrupt-state-null', payload: { state: null } },
      { name: 'corrupt-cacheFiles-string', payload: { state: { subscriptionTier: 'ultra' }, cacheFiles: 'corrupt' } },
      { name: 'corrupt-cacheFiles-array', payload: { state: { subscriptionTier: 'ultra' }, cacheFiles: [] } },
      { name: 'corrupt-cacheFiles-null', payload: { state: { subscriptionTier: 'ultra' }, cacheFiles: null } },
    ];

    for (const tc of malformedCases) {
      const snapPath = path.join(tmpDir, `${tc.name}.json`);
      fs.writeFileSync(snapPath, JSON.stringify(tc.payload), 'utf8');
      const res = restoreRouterProfile(snapPath, { allowArbitraryPath: true });
      assert.equal(res.ok, false, `Expected restoreRouterProfile to reject ${tc.name}`);
      const liveState = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
      assert.equal(liveState.subscriptionTier, 'pro', `router-state.json must not be mutated for ${tc.name}`);
      assert.equal(liveState.uiLanguage, 'ru', `uiLanguage must remain intact for ${tc.name}`);
    }
  } finally {
    if (prevCache === undefined) delete process.env.TUNNEL_CACHE_DIR;
    else process.env.TUNNEL_CACHE_DIR = prevCache;
    if (prevState === undefined) delete process.env.TUNNEL_TEST_STATE_PATH;
    else process.env.TUNNEL_TEST_STATE_PATH = prevState;
  }
});

test('AUD-523: restoreRouterProfile removes newly created files on mid-restore rollback and surfaces rollback errors', () => {
  const tmpDir = makeTempDir('wave16-aud523-');
  const cacheDir = path.join(tmpDir, 'cache');
  const stateFile = path.join(tmpDir, 'router-state.json');
  fs.mkdirSync(cacheDir, { recursive: true });
  fs.writeFileSync(stateFile, JSON.stringify({ strategy: 'flash_dispatcher', uiLanguage: 'ru' }, null, 2), 'utf8');

  // session-handoff.json is a colliding directory -> triggers failure AFTER stateFile and newly created domain-priors.json are written
  const collidingSessionDir = path.join(cacheDir, 'session-handoff.json');
  fs.mkdirSync(collidingSessionDir, { recursive: true });
  const priorsPath = path.join(cacheDir, 'domain-priors.json');
  assert.equal(fs.existsSync(priorsPath), false);

  const backupFile = path.join(tmpDir, 'backup.json');
  fs.writeFileSync(
    backupFile,
    JSON.stringify({
      version: '4.12.2',
      state: { strategy: 'pro_architect', uiLanguage: 'en' },
      cacheFiles: {
        'domain-priors.json': { code_generation: { alpha: 3, beta: 1 } },
        'session-handoff.json': { summary: 'will fail on colliding dir' },
      },
    }),
    'utf8',
  );

  const prevCache = process.env.TUNNEL_CACHE_DIR;
  const prevState = process.env.TUNNEL_TEST_STATE_PATH;
  process.env.TUNNEL_CACHE_DIR = cacheDir;
  process.env.TUNNEL_TEST_STATE_PATH = stateFile;

  try {
    // Case 1: clean rollback restores router-state.json and deletes newly created domain-priors.json
    const res1 = restoreRouterProfile(backupFile, { allowArbitraryPath: true });
    assert.equal(res1.ok, false);
    assert.equal(fs.existsSync(priorsPath), false, 'newly created domain-priors.json must be removed on rollback');
    const stateAfter1 = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    assert.equal(stateAfter1.strategy, 'flash_dispatcher');
    assert.equal(stateAfter1.uiLanguage, 'ru');

    // Case 2: if rollback fails (e.g., lock acquisition failure during rollback), error is surfaced instead of swallowed
    const origMkdirSync = fs.mkdirSync;
    let stateLockCount = 0;
    const stateLockDir = `${stateFile}.lock`;
    fs.mkdirSync = function patchedMkdirSync(target, opts) {
      if (String(target) === stateLockDir) {
        stateLockCount++;
        if (stateLockCount === 2) {
          const err = new Error('Simulated rollback lock failure');
          err.code = 'EROFS';
          throw err;
        }
      }
      return origMkdirSync.call(this, target, opts);
    };
    try {
      const res2 = restoreRouterProfile(backupFile, { allowArbitraryPath: true });
      assert.equal(res2.ok, false);
      assert.match(String(res2.error || ''), /rollback failures:/i);
      assert.match(String(res2.error || ''), /Simulated rollback lock failure/);
    } finally {
      fs.mkdirSync = origMkdirSync;
    }
  } finally {
    if (prevCache === undefined) delete process.env.TUNNEL_CACHE_DIR;
    else process.env.TUNNEL_CACHE_DIR = prevCache;
    if (prevState === undefined) delete process.env.TUNNEL_TEST_STATE_PATH;
    else process.env.TUNNEL_TEST_STATE_PATH = prevState;
  }
});

test('AUD-524: router-cli spec aborts with exit 1 on corrupt .meta.json without overwriting .md and exits 1 on spec errors', () => {
  const tmpDir = makeTempDir('wave16-aud524-');
  const wsDir = path.join(tmpDir, 'ws');
  const cacheDir = path.join(tmpDir, 'cache');
  fs.mkdirSync(wsDir, { recursive: true });
  fs.mkdirSync(cacheDir, { recursive: true });

  const env = { ...process.env, TUNNEL_CACHE_DIR: cacheDir };

  // Case 1: spec show on missing slug exits 1
  const showMissing = spawnSync(process.execPath, [CLI_PATH, 'spec', 'show', 'missing-slug'], {
    cwd: wsDir,
    env,
    encoding: 'utf8',
  });
  assert.equal(showMissing.status, 1);
  assert.equal(JSON.parse(showMissing.stdout).ok, false);
  assert.equal(JSON.parse(showMissing.stdout).error, 'spec_not_found');

  // Case 2: spec apply/archive without args[3] on missing slug exits 1 and does NOT synthesize stub
  for (const sub of ['apply', 'archive']) {
    const missingMut = spawnSync(process.execPath, [CLI_PATH, 'spec', sub, 'nonexistent-spec'], {
      cwd: wsDir,
      env,
      encoding: 'utf8',
    });
    assert.equal(missingMut.status, 1, `spec ${sub} on missing slug must exit 1`);
    assert.equal(JSON.parse(missingMut.stdout).ok, false);
    assert.equal(JSON.parse(missingMut.stdout).error, 'spec_not_found');
  }

  // Case 3: intact .md with corrupt .meta.json -> spec apply & spec archive abort with exit 1 and preserve .md
  const originalBody = '# Architecture Spec\nCritical invariants that must never be clobbered.';
  const seeded = upsertOpenSpecDelta({
    workspaceRoot: wsDir,
    cacheDir,
    slug: 'keep-intact',
    title: 'Keep Intact',
    phase: 'propose',
    content: originalBody,
  });
  assert.equal(seeded.ok, true);

  const specsDir = path.join(cacheDir, 'specs', wsHashFor(wsDir));
  const metaPath = path.join(specsDir, 'keep-intact.meta.json');
  const mdPath = path.join(specsDir, 'keep-intact.md');
  fs.writeFileSync(metaPath, '{broken meta json', 'utf8');

  for (const sub of ['apply', 'archive']) {
    const corruptRun = spawnSync(process.execPath, [CLI_PATH, 'spec', sub, 'keep-intact'], {
      cwd: wsDir,
      env,
      encoding: 'utf8',
    });
    assert.equal(corruptRun.status, 1, `spec ${sub} on corrupt meta must exit 1`);
    const parsed = JSON.parse(corruptRun.stdout);
    assert.equal(parsed.ok, false);
    assert.equal(parsed.error, 'corrupt_spec_meta');
    assert.equal(fs.readFileSync(mdPath, 'utf8').trim(), originalBody, `spec ${sub} must NOT overwrite intact .md`);
  }

  // Case 4: spec propose exceeding 50KB UTF-8 cap exits 1 (uses 3-byte UTF-8 chars to stay within Win32 argv limit)
  const hugePayload = '漢'.repeat(18 * 1024);
  const hugeRun = spawnSync(process.execPath, [CLI_PATH, 'spec', 'propose', 'too-big', hugePayload], {
    cwd: wsDir,
    env,
    encoding: 'utf8',
  });
  assert.equal(hugeRun.error, undefined);
  assert.equal(hugeRun.status, 1);
  const hugeParsed = JSON.parse(hugeRun.stdout);
  assert.equal(hugeParsed.ok, false);
  assert.match(String(hugeParsed.error || ''), /spec_exceeds_50kb_cap/);

  // Case 5: normal spec propose -> show -> apply -> archive lifecycle still exits 0
  const propOk = spawnSync(process.execPath, [CLI_PATH, 'spec', 'propose', 'happy-path', '# Happy Spec'], {
    cwd: wsDir,
    env,
    encoding: 'utf8',
  });
  assert.equal(propOk.status, 0);
  assert.equal(JSON.parse(propOk.stdout).ok, true);

  const applyOk = spawnSync(process.execPath, [CLI_PATH, 'spec', 'apply', 'happy-path'], {
    cwd: wsDir,
    env,
    encoding: 'utf8',
  });
  assert.equal(applyOk.status, 0);
  assert.equal(JSON.parse(applyOk.stdout).spec.phase, 'apply');
});
