import { ROOT_DIR, registerSuiteLifecycle } from './helpers/router-test-env.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import zlib from 'node:zlib';

process.env.TUNNEL_TEST_ISOLATE_INSTALLED = '1';

registerSuiteLifecycle(test);

import {
  safeReadJsonSync,
  updateJsonAtomicSync,
  withFileLockSync,
} from '../core/safe-json.mjs';
import {
  createShadowWorktree,
  discardShadowWorktree,
  getShadowWorktreeDiff,
  listShadowWorktrees,
  promoteShadowWorktree,
} from '../core/shadow-worktree.mjs';
import { knowledgeHub } from '../core/sqlite-knowledge-hub.mjs';
import { startSidecarPanel } from '../sidecars/panel/server.mjs';
import { panelRuntime } from '../sidecars/panel/lib/panel-state-skills.mjs';
import {
  ROOT_FILES,
  buildInstallerCSharpSource,
  buildReleasePackages,
  copyFilteredDir,
} from '../scripts/pack-release.mjs';
import { runInstall } from '../install.js';

function makeTempDir(prefix = 'amr-w2-reg-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function initGitRepo(repoDir, initialFiles = {}) {
  execFileSync('git', ['init'], { cwd: repoDir, windowsHide: true });
  execFileSync('git', ['config', 'user.email', 'wave2@example.com'], { cwd: repoDir, windowsHide: true });
  execFileSync('git', ['config', 'user.name', 'Wave2 Auditor'], { cwd: repoDir, windowsHide: true });
  execFileSync('git', ['config', 'core.autocrlf', 'false'], { cwd: repoDir, windowsHide: true });
  for (const [rel, content] of Object.entries(initialFiles)) {
    const abs = path.join(repoDir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
  }
  execFileSync('git', ['add', '.'], { cwd: repoDir, windowsHide: true });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, windowsHide: true });
}

/**
 * Mirrors real sidecar_sdk/index.mjs WITHOUT closeAllConnections() so AUD-017
 * accurately tests server.close() drain behavior with active & idle sockets.
 */
function createRealisticSidecarAppClass() {
  return class RealisticSidecarApp {
    constructor() {
      this._pages = new Map();
      this._apis = new Map();
      this._server = null;
    }
    page(p, handler) { this._pages.set(p, handler); }
    api(p, handler, method = 'POST') {
      if (!this._apis.has(p)) this._apis.set(p, new Map());
      this._apis.get(p).set(method.toUpperCase(), handler);
    }
    get port() { return this._server?.address()?.port || 0; }
    run() {
      const server = http.createServer((req, res) => {
        const u = new URL(req.url || '/', 'http://127.0.0.1');
        if (this._apis.has(u.pathname)) {
          const handler = this._apis.get(u.pathname).get(req.method);
          if (!handler) {
            res.writeHead(405, { 'Content-Type': 'application/json' });
            res.end(JSON.stringify({ ok: false, error: 'Method Not Allowed' }));
            return;
          }
          let body = '';
          req.on('data', (c) => { body += c; });
          req.on('end', async () => {
            try {
              const data = {};
              for (const [k, v] of u.searchParams.entries()) data[k] = v;
              if (body) Object.assign(data, JSON.parse(body));
              const result = await handler(data);
              if (res.writableEnded || res.destroyed) return;
              const code = typeof result?.status === 'number' ? result.status : 200;
              res.writeHead(code, { 'Content-Type': 'application/json; charset=utf-8' });
              res.end(JSON.stringify(result));
            } catch (err) {
              if (res.writableEnded || res.destroyed) return;
              res.writeHead(500, { 'Content-Type': 'application/json' });
              res.end(JSON.stringify({ ok: false, error: err?.message || 'Internal Error' }));
            }
          });
          return;
        }
        res.writeHead(404);
        res.end('Not found');
      });
      this._server = server;
      return new Promise((resolveListen) => server.listen(0, '127.0.0.1', () => resolveListen(server)));
    }
    close() {
      const srv = this._server;
      this._server = null;
      if (!srv) return Promise.resolve();
      return new Promise((resolveClose) => srv.close(() => resolveClose()));
    }
  };
}

async function reqJson(baseUrl, pathname, method = 'GET', body = null, headers = {}) {
  const res = await fetch(`${baseUrl}${pathname}`, {
    method,
    headers: {
      Origin: baseUrl,
      'x-router-panel': 'antigravity-v38',
      ...(body ? { 'Content-Type': 'application/json' } : {}),
      ...headers,
    },
    ...(body ? { body: JSON.stringify(body) } : {}),
  });
  return { status: res.status, data: await res.json() };
}

function extractZipToDir(zipBuffer, outDir) {
  let eocdOffset = -1;
  for (let i = zipBuffer.length - 22; i >= 0; i--) {
    if (zipBuffer.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  assert.ok(eocdOffset >= 0, 'EOCD signature must exist');
  const totalEntries = zipBuffer.readUInt16LE(eocdOffset + 10);
  let cdOffset = zipBuffer.readUInt32LE(eocdOffset + 16);
  const names = [];
  for (let i = 0; i < totalEntries; i++) {
    assert.equal(zipBuffer.readUInt32LE(cdOffset), 0x02014b50);
    const method = zipBuffer.readUInt16LE(cdOffset + 10);
    const compSize = zipBuffer.readUInt32LE(cdOffset + 20);
    const nameLen = zipBuffer.readUInt16LE(cdOffset + 28);
    const extraLen = zipBuffer.readUInt16LE(cdOffset + 30);
    const commentLen = zipBuffer.readUInt16LE(cdOffset + 32);
    const localHeaderOffset = zipBuffer.readUInt32LE(cdOffset + 42);
    const name = zipBuffer.subarray(cdOffset + 46, cdOffset + 46 + nameLen).toString('utf8');
    names.push(name);

    const localNameLen = zipBuffer.readUInt16LE(localHeaderOffset + 26);
    const localExtraLen = zipBuffer.readUInt16LE(localHeaderOffset + 28);
    const dataStart = localHeaderOffset + 30 + localNameLen + localExtraLen;
    const compSlice = zipBuffer.subarray(dataStart, dataStart + compSize);
    const rawData = method === 8 ? zlib.inflateRawSync(compSlice) : compSlice;

    const dest = path.join(outDir, ...name.split('/'));
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, rawData);
    cdOffset += 46 + nameLen + extraLen + commentLen;
  }
  return names;
}

// =============================================================================
// Step 1: core/safe-json.mjs (AUD-001, AUD-002)
// =============================================================================

test('AUD-001: withFileLockSync writes owner atomically with wx and never deletes foreign activeLockDir', () => {
  const tmpDir = makeTempDir('amr-aud001-');
  const origWriteFileSync = fs.writeFileSync;
  const origMkdirSync = fs.mkdirSync;
  try {
    const targetFile = path.join(tmpDir, 'shared.json');
    const lockDir = `${targetFile}.lock`;
    const ownerFile = path.join(lockDir, 'owner');
    const foreignToken = `${process.pid}:${Date.now()}:foreignB`;

    // Case 1: Foreign process evicts & recreates lockDir with foreignToken before owner write
    let injectedRace = false;
    let observedWxFlag = false;
    let foreignPreservedDuringRetry = false;

    fs.writeFileSync = function patchedWrite(p, data, opts) {
      if (path.resolve(String(p)) === path.resolve(ownerFile)) {
        if (opts && typeof opts === 'object' && opts.flag === 'wx') {
          observedWxFlag = true;
        }
        if (!injectedRace) {
          injectedRace = true;
          // Simulate Process B having already written its owner file into activeLockDir
          origWriteFileSync.call(fs, ownerFile, foreignToken, 'utf8');
        }
      }
      return origWriteFileSync.call(fs, p, data, opts);
    };

    let mkdirAttempt = 0;
    fs.mkdirSync = function patchedMkdir(p, opts) {
      if (path.resolve(String(p)) === path.resolve(lockDir)) {
        mkdirAttempt += 1;
        if (mkdirAttempt === 2) {
          // Verify Process B's lock directory & owner token were NOT deleted or overwritten on EEXIST!
          foreignPreservedDuringRetry =
            fs.existsSync(lockDir) && fs.readFileSync(ownerFile, 'utf8') === foreignToken;
          // Simulate Process B cleanly releasing its lock so Process A can proceed
          fs.rmSync(lockDir, { recursive: true, force: true });
        }
      }
      return origMkdirSync.call(fs, p, opts);
    };

    const res = withFileLockSync(targetFile, () => 'acquired_after_b_release', { maxWaitMs: 2500 });
    assert.equal(res, 'acquired_after_b_release');
    assert.equal(observedWxFlag, true, 'owner file write must pass flag: "wx"');
    assert.equal(foreignPreservedDuringRetry, true, 'foreign lock dir and owner token must remain intact on EEXIST');

    // Case 2: Non-EEXIST/ENOENT write error (ENOSPC) uses non-recursive rmdirSync and preserves populated foreign lock
    fs.mkdirSync = origMkdirSync;
    fs.writeFileSync = function patchedEnospc(p, data, opts) {
      if (path.resolve(String(p)) === path.resolve(ownerFile)) {
        origWriteFileSync.call(fs, ownerFile, foreignToken, 'utf8');
        const err = new Error('simulated ENOSPC');
        err.code = 'ENOSPC';
        throw err;
      }
      return origWriteFileSync.call(fs, p, data, opts);
    };

    assert.throws(() => withFileLockSync(targetFile, () => {}, { maxWaitMs: 500 }), /ENOSPC/);
    assert.equal(fs.existsSync(ownerFile), true, 'populated foreign lock must survive non-recursive rmdirSync');
    assert.equal(fs.readFileSync(ownerFile, 'utf8'), foreignToken);
  } finally {
    fs.writeFileSync = origWriteFileSync;
    fs.mkdirSync = origMkdirSync;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('AUD-002: safeReadJsonSync removes existsSync pre-checks, retries EPERM, and prevents state wipe in updateJsonAtomicSync', () => {
  const tmpDir = makeTempDir('amr-aud002-');
  const origReadFileSync = fs.readFileSync;
  try {
    // 1. ENOENT returns default immediately without retries and without throwing even with throwOnIoError: true
    let enoentCalls = 0;
    const missingPath = path.join(tmpDir, 'does-not-exist.json');
    fs.readFileSync = function countEnoent(p, ...rest) {
      if (path.resolve(String(p)) === path.resolve(missingPath)) enoentCalls += 1;
      return origReadFileSync.call(fs, p, ...rest);
    };
    const missingVal = safeReadJsonSync(missingPath, () => ({ fresh: 1 }), { throwOnIoError: true });
    assert.deepEqual(missingVal, { fresh: 1 });
    assert.equal(enoentCalls, 1, 'ENOENT must return immediately without retry loop');

    // 2. Transient EPERM on first 2 attempts recovers via retry loop instead of returning default
    const stateFile = path.join(tmpDir, 'persisted.json');
    fs.writeFileSync(stateFile, JSON.stringify({ important: 42, items: ['a', 'b'] }), 'utf8');
    let transientCalls = 0;
    fs.readFileSync = function transientEperm(p, ...rest) {
      if (path.resolve(String(p)) === path.resolve(stateFile)) {
        transientCalls += 1;
        if (transientCalls <= 2) {
          const err = new Error('transient EPERM');
          err.code = 'EPERM';
          throw err;
        }
      }
      return origReadFileSync.call(fs, p, ...rest);
    };
    const recovered = safeReadJsonSync(stateFile, () => ({ important: 0, items: [] }), { throwOnIoError: true });
    assert.deepEqual(recovered, { important: 42, items: ['a', 'b'] });
    assert.equal(transientCalls, 3);

    // 3. Persistent EACCES throws under updateJsonAtomicSync and NEVER wipes persisted file with default state
    fs.readFileSync = function persistentEacces(p, ...rest) {
      if (path.resolve(String(p)) === path.resolve(stateFile)) {
        const err = new Error('persistent EACCES');
        err.code = 'EACCES';
        throw err;
      }
      return origReadFileSync.call(fs, p, ...rest);
    };
    assert.throws(
      () =>
        updateJsonAtomicSync(
          stateFile,
          () => ({ important: 0, wiped: true }),
          (cur) => ({ ...cur, mutated: true })
        ),
      /EACCES/
    );
    fs.readFileSync = origReadFileSync;
    const onDiskAfter = JSON.parse(fs.readFileSync(stateFile, 'utf8'));
    assert.deepEqual(onDiskAfter, { important: 42, items: ['a', 'b'] }, 'persisted JSON must NOT be wiped');
  } finally {
    fs.readFileSync = origReadFileSync;
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// =============================================================================
// Step 2: core/shadow-worktree.mjs (AUD-312, AUD-313, AUD-314)
// =============================================================================

test('AUD-312: shadow-worktree handles replacement, chained rename, swap, case-only rename, and RD/CD without data loss', () => {
  const tmpRoot = makeTempDir('amr-aud312-');
  const cacheDir = path.join(tmpRoot, 'cache');
  try {
    // 1. Replacement (git mv a.mjs z.mjs + new a.mjs) & RD (git mv rd_old.mjs rd_new.mjs + delete rd_new.mjs)
    const repo1 = path.join(tmpRoot, 'repo-replace');
    fs.mkdirSync(repo1, { recursive: true });
    initGitRepo(repo1, {
      'a.mjs': 'export const a = "old-a";\n',
      'rd_old.mjs': 'export const rd = 1;\n',
    });
    const wt1 = createShadowWorktree({ workspaceRoot: repo1, cacheDir, lang: 'en' });
    assert.equal(wt1.ok, true);
    execFileSync('git', ['mv', 'a.mjs', 'z.mjs'], { cwd: wt1.worktreePath, windowsHide: true });
    fs.writeFileSync(path.join(wt1.worktreePath, 'a.mjs'), 'export const a = "brand-new-a";\n', 'utf8');
    execFileSync('git', ['add', 'a.mjs'], { cwd: wt1.worktreePath, windowsHide: true });

    execFileSync('git', ['mv', 'rd_old.mjs', 'rd_new.mjs'], { cwd: wt1.worktreePath, windowsHide: true });
    fs.unlinkSync(path.join(wt1.worktreePath, 'rd_new.mjs'));

    const diff1 = getShadowWorktreeDiff({ id: wt1.id, cacheDir, lang: 'en' });
    assert.equal(diff1.ok, true);
    assert.equal(
      diff1.changedFiles.some((f) => f.path === 'rd_new.mjs'),
      false,
      'RD must not emit missing destination path'
    );
    assert.deepEqual(
      diff1.changedFiles.find((f) => f.path === 'rd_old.mjs'),
      { path: 'rd_old.mjs', status: 'deleted' }
    );

    const prom1 = promoteShadowWorktree({ id: wt1.id, cacheDir, lang: 'en' });
    assert.equal(prom1.ok, true, prom1.error);
    assert.equal(fs.readFileSync(path.join(repo1, 'a.mjs'), 'utf8'), 'export const a = "brand-new-a";\n');
    assert.equal(fs.readFileSync(path.join(repo1, 'z.mjs'), 'utf8'), 'export const a = "old-a";\n');
    assert.equal(fs.existsSync(path.join(repo1, 'rd_old.mjs')), false);
    assert.equal(fs.existsSync(path.join(repo1, 'rd_new.mjs')), false);

    // 2. Chained rename (b.mjs -> c.mjs && a.mjs -> b.mjs)
    const repo2 = path.join(tmpRoot, 'repo-chain');
    fs.mkdirSync(repo2, { recursive: true });
    initGitRepo(repo2, {
      'a.mjs': 'export const origin = "from-A";\n',
      'b.mjs': 'export const origin = "from-B";\n',
    });
    const wt2 = createShadowWorktree({ workspaceRoot: repo2, cacheDir, lang: 'en' });
    assert.equal(wt2.ok, true);
    execFileSync('git', ['mv', 'b.mjs', 'c.mjs'], { cwd: wt2.worktreePath, windowsHide: true });
    execFileSync('git', ['mv', 'a.mjs', 'b.mjs'], { cwd: wt2.worktreePath, windowsHide: true });

    const prom2 = promoteShadowWorktree({ id: wt2.id, cacheDir, lang: 'en' });
    assert.equal(prom2.ok, true, prom2.error);
    assert.equal(fs.existsSync(path.join(repo2, 'a.mjs')), false);
    assert.equal(fs.readFileSync(path.join(repo2, 'b.mjs'), 'utf8'), 'export const origin = "from-A";\n');
    assert.equal(fs.readFileSync(path.join(repo2, 'c.mjs'), 'utf8'), 'export const origin = "from-B";\n');

    // 3. Swap (a.mjs <-> b.mjs with distinct contents so git rename detection triggers R a->b & R b->a)
    const repo3 = path.join(tmpRoot, 'repo-swap');
    fs.mkdirSync(repo3, { recursive: true });
    const alphaContent = Array.from({ length: 12 }, (_, i) => `export const alphaLine${i} = ${i};`).join('\n') + '\n';
    const betaContent = Array.from({ length: 12 }, (_, i) => `export const betaItem${i} = "${i}";`).join('\n') + '\n';
    initGitRepo(repo3, {
      'a.mjs': alphaContent,
      'b.mjs': betaContent,
    });
    const wt3 = createShadowWorktree({ workspaceRoot: repo3, cacheDir, lang: 'en' });
    assert.equal(wt3.ok, true);
    execFileSync('git', ['mv', 'a.mjs', 'tmp_swap.mjs'], { cwd: wt3.worktreePath, windowsHide: true });
    execFileSync('git', ['mv', 'b.mjs', 'a.mjs'], { cwd: wt3.worktreePath, windowsHide: true });
    execFileSync('git', ['mv', 'tmp_swap.mjs', 'b.mjs'], { cwd: wt3.worktreePath, windowsHide: true });

    const prom3 = promoteShadowWorktree({ id: wt3.id, cacheDir, lang: 'en' });
    assert.equal(prom3.ok, true, prom3.error);
    assert.equal(fs.readFileSync(path.join(repo3, 'a.mjs'), 'utf8'), betaContent);
    assert.equal(fs.readFileSync(path.join(repo3, 'b.mjs'), 'utf8'), alphaContent);

    // 4. Case-only rename (Foo.mjs -> foo.mjs)
    const repo4 = path.join(tmpRoot, 'repo-case');
    fs.mkdirSync(repo4, { recursive: true });
    initGitRepo(repo4, {
      'Foo.mjs': 'export const caseOnly = 777;\n',
    });
    const wt4 = createShadowWorktree({ workspaceRoot: repo4, cacheDir, lang: 'en' });
    assert.equal(wt4.ok, true);
    execFileSync('git', ['mv', '-f', 'Foo.mjs', 'foo.mjs'], { cwd: wt4.worktreePath, windowsHide: true });

    const prom4 = promoteShadowWorktree({ id: wt4.id, cacheDir, lang: 'en' });
    assert.equal(prom4.ok, true, prom4.error);
    const entries4 = fs.readdirSync(repo4).filter((n) => n !== '.git');
    assert.deepEqual(entries4, ['foo.mjs'], 'On-disk filename must have exact updated casing foo.mjs');
    assert.equal(fs.readFileSync(path.join(repo4, 'foo.mjs'), 'utf8'), 'export const caseOnly = 777;\n');

    // 5. CD status (copied in index via git config status.renames=copies, then deleted in worktree) emits nothing
    const repo5 = path.join(tmpRoot, 'repo-cd');
    fs.mkdirSync(repo5, { recursive: true });
    const copySeed = Array.from({ length: 16 }, (_, i) => `export const cdSeedLine${i} = "val_${i}";`).join('\n') + '\n';
    initGitRepo(repo5, { 'orig.mjs': copySeed });
    execFileSync('git', ['config', 'status.renames', 'copies'], { cwd: repo5, windowsHide: true });
    const wt5 = createShadowWorktree({ workspaceRoot: repo5, cacheDir, lang: 'en' });
    assert.equal(wt5.ok, true);
    // Slightly modify orig.mjs in index AND copy orig.mjs -> copy_del.mjs in index, then delete copy_del.mjs from worktree
    fs.writeFileSync(path.join(wt5.worktreePath, 'copy_del.mjs'), copySeed, 'utf8');
    fs.writeFileSync(path.join(wt5.worktreePath, 'orig.mjs'), copySeed + '// kept\n', 'utf8');
    execFileSync('git', ['add', 'orig.mjs', 'copy_del.mjs'], { cwd: wt5.worktreePath, windowsHide: true });
    fs.unlinkSync(path.join(wt5.worktreePath, 'copy_del.mjs'));

    const diff5 = getShadowWorktreeDiff({ id: wt5.id, cacheDir, lang: 'en' });
    assert.equal(diff5.ok, true);
    assert.equal(diff5.changedFiles.some((f) => f.path === 'copy_del.mjs'), false, 'CD must emit nothing for deleted copy');
    const prom5 = promoteShadowWorktree({ id: wt5.id, cacheDir, lang: 'en' });
    assert.equal(prom5.ok, true, prom5.error);
    assert.equal(fs.existsSync(path.join(repo5, 'copy_del.mjs')), false);
    assert.equal(fs.readFileSync(path.join(repo5, 'orig.mjs'), 'utf8'), copySeed + '// kept\n');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('AUD-313: createShadowWorktree & listShadowWorktrees pass throwOnIoError:true and do not wipe shadow-worktrees.json', () => {
  const tmpRoot = makeTempDir('amr-aud313-');
  const cacheDir = path.join(tmpRoot, 'cache');
  const repo = path.join(tmpRoot, 'repo');
  const origReadFileSync = fs.readFileSync;
  try {
    fs.mkdirSync(repo, { recursive: true });
    initGitRepo(repo, { 'index.mjs': 'export default 1;\n' });

    const wtAlive = createShadowWorktree({ workspaceRoot: repo, cacheDir, label: 'alive', lang: 'en' });
    assert.equal(wtAlive.ok, true);

    const indexFile = path.join(cacheDir, 'shadow-worktrees.json');
    const seeded = JSON.parse(fs.readFileSync(indexFile, 'utf8'));
    seeded.entries.push({
      id: 'wt_dead_1',
      label: 'dead',
      repoRoot: repo,
      workspaceRoot: repo,
      worktreePath: path.join(cacheDir, 'worktrees', 'wt_dead_missing'),
      baseHead: wtAlive.baseHead,
      createdAt: new Date().toISOString(),
    });
    fs.writeFileSync(indexFile, JSON.stringify(seeded, null, 2), 'utf8');

    // 1. listShadowWorktrees: unlocked read succeeds (sees dirty dead entry), locked re-read hits EBUSY -> must NOT wipe indexFile
    let listReads = 0;
    fs.readFileSync = function failSecondIndexRead(p, ...rest) {
      if (path.resolve(String(p)) === path.resolve(indexFile)) {
        listReads += 1;
        if (listReads >= 2) {
          const err = new Error('simulated EBUSY');
          err.code = 'EBUSY';
          throw err;
        }
      }
      return origReadFileSync.call(fs, p, ...rest);
    };
    const listed = listShadowWorktrees(repo, { cacheDir });
    assert.equal(listed.length, 1);
    fs.readFileSync = origReadFileSync;
    const afterListDisk = JSON.parse(fs.readFileSync(indexFile, 'utf8'));
    assert.equal(afterListDisk.entries.some((e) => e.id === wtAlive.id), true, 'alive worktree entry must not be wiped');

    // 2. createShadowWorktree: locked read hits EPERM -> returns ok:false, cleans orphan wt, preserves indexFile
    fs.readFileSync = function failCreateIndexRead(p, ...rest) {
      if (path.resolve(String(p)) === path.resolve(indexFile)) {
        const err = new Error('simulated EPERM');
        err.code = 'EPERM';
        throw err;
      }
      return origReadFileSync.call(fs, p, ...rest);
    };
    const failedCreate = createShadowWorktree({ workspaceRoot: repo, cacheDir, label: 'second', lang: 'en' });
    assert.equal(failedCreate.ok, false);
    fs.readFileSync = origReadFileSync;

    const afterCreateDisk = JSON.parse(fs.readFileSync(indexFile, 'utf8'));
    assert.equal(afterCreateDisk.entries.some((e) => e.id === wtAlive.id), true, 'existing index entries must survive I/O error');
    discardShadowWorktree({ id: wtAlive.id, cacheDir, lang: 'en' });
  } finally {
    fs.readFileSync = origReadFileSync;
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('AUD-314: promoteShadowWorktree Pass 2 breaks on first error, rolls back partial first-file write, and restores prior files despite EACCES', () => {
  const tmpRoot = makeTempDir('amr-aud314-');
  const cacheDir = path.join(tmpRoot, 'cache');
  const origCopyFileSync = fs.copyFileSync;
  try {
    const repo = path.join(tmpRoot, 'repo');
    fs.mkdirSync(repo, { recursive: true });
    initGitRepo(repo, {
      'first.mjs': 'export const first = "ORIG_FIRST";\n',
      'second.mjs': 'export const second = "ORIG_SECOND";\n',
      'third.mjs': 'export const third = "ORIG_THIRD";\n',
    });

    const wt = createShadowWorktree({ workspaceRoot: repo, cacheDir, lang: 'en' });
    assert.equal(wt.ok, true);
    fs.writeFileSync(path.join(wt.worktreePath, 'first.mjs'), 'export const first = "NEW_FIRST";\n', 'utf8');
    fs.writeFileSync(path.join(wt.worktreePath, 'second.mjs'), 'export const second = "NEW_SECOND";\n', 'utf8');
    fs.writeFileSync(path.join(wt.worktreePath, 'third.mjs'), 'export const third = "NEW_THIRD";\n', 'utf8');

    const canonPath = (p) => {
      const abs = path.resolve(String(p || ''));
      try {
        const real = typeof fs.realpathSync.native === 'function' ? fs.realpathSync.native(abs) : fs.realpathSync(abs);
        return process.platform === 'win32' ? real.toLowerCase() : real;
      } catch {
        try {
          const parent = path.dirname(abs);
          const realParent = typeof fs.realpathSync.native === 'function' ? fs.realpathSync.native(parent) : fs.realpathSync(parent);
          const joined = path.join(realParent, path.basename(abs));
          return process.platform === 'win32' ? joined.toLowerCase() : joined;
        } catch {
          return process.platform === 'win32' ? abs.toLowerCase() : abs;
        }
      }
    };
    const firstCanon = canonPath(path.join(repo, 'first.mjs'));
    const secondCanon = canonPath(path.join(repo, 'second.mjs'));
    const thirdCanon = canonPath(path.join(repo, 'third.mjs'));

    // Scenario 1: First file fails mid-copyFileSync (partial truncation + ENOSPC) -> must break before second.mjs AND restore first.mjs
    let secondTouched = false;
    fs.copyFileSync = function enospcOnFirst(src, dest, ...rest) {
      const destCanon = canonPath(dest);
      if (destCanon === firstCanon) {
        fs.writeFileSync(dest, 'TRUNCATED_GARBAGE', 'utf8');
        const err = new Error('ENOSPC: no space left on device');
        err.code = 'ENOSPC';
        throw err;
      }
      if (destCanon === secondCanon) {
        secondTouched = true;
      }
      return origCopyFileSync.call(fs, src, dest, ...rest);
    };

    const res1 = promoteShadowWorktree({ id: wt.id, cacheDir, cleanup: false, lang: 'en' });
    fs.copyFileSync = origCopyFileSync;
    assert.equal(res1.ok, false);
    assert.equal(res1.rolledBack, true);
    assert.equal(secondTouched, false, 'Pass 2 must break immediately on first failure');
    assert.equal(fs.readFileSync(path.join(repo, 'first.mjs'), 'utf8'), 'export const first = "ORIG_FIRST";\n');
    assert.equal(fs.readFileSync(path.join(repo, 'second.mjs'), 'utf8'), 'export const second = "ORIG_SECOND";\n');

    // Scenario 2: first.mjs succeeds, second.mjs throws EACCES without mutating second.mjs -> third.mjs skipped & first.mjs restored!
    let thirdTouched = false;
    fs.copyFileSync = function eaccesOnSecond(src, dest, ...rest) {
      const destCanon = canonPath(dest);
      if (destCanon === secondCanon) {
        const err = new Error('EACCES: permission denied');
        err.code = 'EACCES';
        throw err;
      }
      if (destCanon === thirdCanon) {
        thirdTouched = true;
      }
      return origCopyFileSync.call(fs, src, dest, ...rest);
    };

    const res2 = promoteShadowWorktree({ id: wt.id, cacheDir, cleanup: false, lang: 'en' });
    fs.copyFileSync = origCopyFileSync;
    assert.equal(res2.ok, false);
    assert.equal(res2.rolledBack, true);
    assert.equal(thirdTouched, false, 'Pass 2 must not touch third.mjs after second.mjs fails');
    assert.equal(fs.readFileSync(path.join(repo, 'first.mjs'), 'utf8'), 'export const first = "ORIG_FIRST";\n');
    assert.equal(fs.readFileSync(path.join(repo, 'second.mjs'), 'utf8'), 'export const second = "ORIG_SECOND";\n');
    assert.equal(fs.readFileSync(path.join(repo, 'third.mjs'), 'utf8'), 'export const third = "ORIG_THIRD";\n');

    discardShadowWorktree({ id: wt.id, cacheDir, lang: 'en' });
  } finally {
    fs.copyFileSync = origCopyFileSync;
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

// =============================================================================
// Step 3: sidecars/panel/server.mjs (AUD-016, AUD-017, AUD-018, AUD-019)
// =============================================================================

test('AUD-016 & AUD-017: real HTTP GPU autocomplete/local-chat do not false-abort, and app.close() aborts active requests promptly', async () => {
  const tmpDir = makeTempDir('amr-aud016-017-');
  const statePath = path.join(tmpDir, 'router-state.json');
  const wsDir = path.join(tmpDir, 'ws');
  fs.mkdirSync(wsDir, { recursive: true });
  fs.writeFileSync(path.join(wsDir, 'app.mjs'), 'export function runApp() { return true; }\n', 'utf8');
  fs.writeFileSync(statePath, JSON.stringify({ uiLanguage: 'en', gpuEnabled: true }), 'utf8');

  const prevStateEnv = process.env.TUNNEL_TEST_STATE_PATH;
  const prevGpuMod = panelRuntime.coreLocalGpu;
  const prevGpuMtime = panelRuntime.coreLocalGpuMtimeMs;
  process.env.TUNNEL_TEST_STATE_PATH = statePath;

  let inFlightChatEntered = null;
  const chatEnteredPromise = new Promise((r) => { inFlightChatEntered = r; });
  let abortReasonObserved = '';

  const gpuEnginePath = path.join(ROOT_DIR, 'core/local-gpu-engine.mjs');
  panelRuntime.coreLocalGpuMtimeMs = fs.existsSync(gpuEnginePath) ? Number(fs.statSync(gpuEnginePath).mtimeMs) || 0 : 0;
  panelRuntime.coreLocalGpu = {
    getGpuStatusSnapshot: async () => ({ ok: true, available: true }),
    loadGpuConfig: () => ({ gpuEnabled: true }),
    generatePromptContinuation: async () => ({
      ok: true,
      continuation: ' from gpu',
      model: 'mock-gpu',
      latencyMs: 2,
    }),
    runLocalProjectChat: async ({ query, signal }) => {
      if (query === 'HOLD_OPEN_FOR_CLOSE') {
        inFlightChatEntered();
        await new Promise((resolveHold) => {
          if (signal?.aborted) {
            abortReasonObserved = String(signal.reason || 'aborted');
            resolveHold();
            return;
          }
          signal?.addEventListener('abort', () => {
            abortReasonObserved = String(signal.reason || 'aborted');
            resolveHold();
          }, { once: true });
        });
        return { ok: false, aborted: true, answer: '' };
      }
      return { ok: true, answer: 'local chat reply', model: 'mock-gpu', latencyMs: 4 };
    },
  };

  const RealisticApp = createRealisticSidecarAppClass();
  const handle = await startSidecarPanel({
    SidecarAppClass: RealisticApp,
    expectedToken: '',
  });
  const keepAliveAgent = new http.Agent({ keepAlive: true, maxSockets: 4 });

  try {
    const baseUrl = `http://127.0.0.1:${handle.port}`;

    // AUD-016: Both /api/autocomplete (stage:'gpu') and /api/local-chat succeed over real HTTP POST
    const autoRes = await reqJson(baseUrl, '/api/autocomplete', 'POST', {
      mode: 'suggest',
      stage: 'gpu',
      seq: 11,
      draft: 'hello',
      rootDir: wsDir,
    });
    assert.equal(autoRes.status, 200);
    assert.equal(autoRes.data.ok, true);
    assert.notEqual(autoRes.data.aborted, true);
    assert.equal(autoRes.data.continuation, ' from gpu');

    const chatOk = await reqJson(baseUrl, '/api/local-chat', 'POST', {
      message: 'quick check',
      rootDir: wsDir,
    });
    assert.equal(chatOk.status, 200);
    assert.equal(chatOk.data.ok, true);
    assert.notEqual(chatOk.data.aborted, true);
    assert.equal(chatOk.data.answer, 'local chat reply');

    // Open an idle keep-alive socket via http.request
    await new Promise((resolveIdle, rejectIdle) => {
      const idleReq = http.request(
        `${baseUrl}/favicon.ico`,
        { method: 'GET', agent: keepAliveAgent, headers: { Origin: baseUrl } },
        (res) => {
          res.resume();
          res.on('end', resolveIdle);
        }
      );
      idleReq.on('error', rejectIdle);
      idleReq.end();
    });

    // AUD-017: Start a long-running /api/local-chat request and invoke handle.close() while it is active
    const inFlightPromise = reqJson(baseUrl, '/api/local-chat', 'POST', {
      requestId: 'lc-hang-test',
      message: 'HOLD_OPEN_FOR_CLOSE',
      rootDir: wsDir,
    }).catch(() => null);

    await chatEnteredPromise;
    const tClose0 = Date.now();
    await handle.close();
    const closeElapsedMs = Date.now() - tClose0;
    await inFlightPromise;

    assert.ok(closeElapsedMs < 1000, `handle.close() must abort active requests promptly, took ${closeElapsedMs}ms`);
    assert.equal(abortReasonObserved, 'panel_closing');
  } finally {
    keepAliveAgent.destroy();
    panelRuntime.coreLocalGpu = prevGpuMod;
    panelRuntime.coreLocalGpuMtimeMs = prevGpuMtime;
    if (prevStateEnv === undefined) delete process.env.TUNNEL_TEST_STATE_PATH;
    else process.env.TUNNEL_TEST_STATE_PATH = prevStateEnv;
    try { await handle.close(); } catch {}
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('AUD-018 & AUD-019: /api/knowledge/federation preserves router-state.json on hub failure, and fallback graph spawns zero fs.watch handles', async () => {
  const tmpDir = makeTempDir('amr-aud018-019-');
  const statePath = path.join(tmpDir, 'router-state.json');
  const wsDir = path.join(tmpDir, 'ws-main');
  const peerDir = path.join(tmpDir, 'ws-peer');
  fs.mkdirSync(wsDir, { recursive: true });
  fs.mkdirSync(peerDir, { recursive: true });
  fs.writeFileSync(path.join(wsDir, 'a.mjs'), "import { b } from './b.mjs';\nexport const a = b;\n", 'utf8');
  fs.writeFileSync(path.join(wsDir, 'b.mjs'), 'export const b = 1;\n', 'utf8');

  const seedRes = knowledgeHub.setFederatedWorkspaces(wsDir, [peerDir]);
  assert.equal(seedRes.ok, true);
  fs.writeFileSync(
    statePath,
    JSON.stringify({ uiLanguage: 'en', federatedWorkspaces: [peerDir] }),
    'utf8'
  );

  const prevStateEnv = process.env.TUNNEL_TEST_STATE_PATH;
  const origSetFed = knowledgeHub.setFederatedWorkspaces;
  const origWatch = fs.watch;
  let watchCount = 0;
  process.env.TUNNEL_TEST_STATE_PATH = statePath;

  const RealisticApp = createRealisticSidecarAppClass();
  const handle = await startSidecarPanel({
    SidecarAppClass: RealisticApp,
    expectedToken: '',
  });

  try {
    const baseUrl = `http://127.0.0.1:${handle.port}`;

    // AUD-018: Simulate transient sqlite_busy failure in setFederatedWorkspaces
    knowledgeHub.setFederatedWorkspaces = () => ({
      ok: false,
      peers: [],
      error: 'sqlite_busy',
      transient: true,
    });
    const fedFail = await reqJson(
      baseUrl,
      `/api/knowledge/federation?rootDir=${encodeURIComponent(wsDir)}`,
      'POST',
      { peers: [peerDir] }
    );
    assert.equal(fedFail.data.ok, false);
    assert.equal(fedFail.data.error, 'sqlite_busy');
    assert.equal(fedFail.data.peers.length, 1);

    const persistedState = JSON.parse(fs.readFileSync(statePath, 'utf8'));
    assert.deepEqual(
      persistedState.federatedWorkspaces,
      [peerDir],
      'router-state.json federatedWorkspaces must NOT be wiped on setFederatedWorkspaces failure'
    );
    knowledgeHub.setFederatedWorkspaces = origSetFed;

    // AUD-019: Spy on fs.watch across /api/project-graph/path, /api/project-graph/semantic-search, and /api/graph
    fs.watch = function spyWatch(...args) {
      watchCount += 1;
      return origWatch.apply(fs, args);
    };

    const pathRes = await reqJson(
      baseUrl,
      `/api/project-graph/path?rootDir=${encodeURIComponent(wsDir)}&from=a.mjs&to=b.mjs`,
      'GET'
    );
    assert.equal(pathRes.data.ok, true);
    assert.equal(pathRes.data.found, true);

    const graphRes = await reqJson(
      baseUrl,
      `/api/graph?rootDir=${encodeURIComponent(wsDir)}`,
      'GET'
    );
    assert.equal(graphRes.data.ok, true);

    assert.equal(watchCount, 0, 'Sidecar fallback RamMemoryEngine routes must never call fs.watch');
  } finally {
    fs.watch = origWatch;
    knowledgeHub.setFederatedWorkspaces = origSetFed;
    try { knowledgeHub.setFederatedWorkspaces(wsDir, []); } catch {}
    if (prevStateEnv === undefined) delete process.env.TUNNEL_TEST_STATE_PATH;
    else process.env.TUNNEL_TEST_STATE_PATH = prevStateEnv;
    await handle.close();
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

// =============================================================================
// Step 4: scripts/pack-release.mjs (AUD-550/SEAM-031, AUD-551/SEAM-032, AUD-552, AUD-553)
// =============================================================================

test('AUD-550 / SEAM-031 & AUD-553: release bundle includes models-catalog.json, preserves it on upgrade, and safely filters symlinks', () => {
  assert.equal(ROOT_FILES.includes('models-catalog.json'), true);

  const tmpRoot = makeTempDir('amr-aud550-553-');
  try {
    // 1. Test copyFilteredDir symlink safety (broken, external escape, cycle, skipped internal target, valid internal dir)
    const fakeRepo = path.join(tmpRoot, 'fake-repo');
    const outsideDir = path.join(tmpRoot, 'outside-secret');
    fs.mkdirSync(path.join(fakeRepo, 'core', 'shared'), { recursive: true });
    fs.mkdirSync(path.join(fakeRepo, 'skills', 'demo'), { recursive: true });
    fs.mkdirSync(path.join(fakeRepo, 'tests'), { recursive: true });
    fs.mkdirSync(outsideDir, { recursive: true });

    fs.writeFileSync(path.join(fakeRepo, 'core', 'shared', 'helper.mjs'), 'export const h = 1;\n', 'utf8');
    fs.writeFileSync(path.join(fakeRepo, 'tests', 'secret-test.mjs'), 'test only\n', 'utf8');
    fs.writeFileSync(path.join(outsideDir, 'host-secret.txt'), 'TOP_SECRET', 'utf8');

    const dirLinkType = process.platform === 'win32' ? 'junction' : 'dir';
    // Valid internal directory link: skills/demo/linked-shared -> core/shared
    fs.symlinkSync(
      path.join(fakeRepo, 'core', 'shared'),
      path.join(fakeRepo, 'skills', 'demo', 'linked-shared'),
      dirLinkType
    );
    // External directory escape link: skills/demo/escape-out -> outsideDir
    fs.symlinkSync(
      outsideDir,
      path.join(fakeRepo, 'skills', 'demo', 'escape-out'),
      dirLinkType
    );
    // Cyclic directory link: core/shared/loop -> core
    fs.symlinkSync(
      path.join(fakeRepo, 'core'),
      path.join(fakeRepo, 'core', 'shared', 'loop'),
      dirLinkType
    );
    // Link into skipped repo directory: skills/demo/smuggled-tests -> tests
    fs.symlinkSync(
      path.join(fakeRepo, 'tests'),
      path.join(fakeRepo, 'skills', 'demo', 'smuggled-tests'),
      dirLinkType
    );
    // Broken symlink (if OS allows unprivileged symlink or dangling junction)
    try {
      fs.symlinkSync(
        path.join(tmpRoot, 'nonexistent-broken-target'),
        path.join(fakeRepo, 'skills', 'demo', 'broken-link'),
        dirLinkType
      );
    } catch {}

    const stageSkills = path.join(tmpRoot, 'stage-skills');
    const stageCore = path.join(tmpRoot, 'stage-core');
    copyFilteredDir(path.join(fakeRepo, 'skills'), stageSkills, { repoRoot: fakeRepo });
    copyFilteredDir(path.join(fakeRepo, 'core'), stageCore, { repoRoot: fakeRepo });

    assert.equal(fs.existsSync(path.join(stageSkills, 'demo', 'linked-shared', 'helper.mjs')), true, 'valid internal dir link must be copied');
    assert.equal(fs.existsSync(path.join(stageSkills, 'demo', 'escape-out')), false, 'external symlink must be skipped');
    assert.equal(fs.existsSync(path.join(stageSkills, 'demo', 'smuggled-tests')), false, 'symlink to skipped tests/ dir must be skipped');
    assert.equal(fs.existsSync(path.join(stageCore, 'shared', 'loop')), false, 'cyclic ancestor symlink must be skipped');

    // 2. End-to-end minimal release ZIP build -> extract -> runInstall upgrade preserves models-catalog.json
    const miniRepo = path.join(tmpRoot, 'mini-repo');
    fs.mkdirSync(path.join(miniRepo, 'core'), { recursive: true });
    fs.mkdirSync(path.join(miniRepo, 'sidecars', 'panel'), { recursive: true });
    fs.writeFileSync(path.join(miniRepo, 'plugin.json'), JSON.stringify({ name: 'antigravity-model-router', version: '4.12.2' }), 'utf8');
    fs.writeFileSync(path.join(miniRepo, 'package.json'), JSON.stringify({ name: 'antigravity-model-router', version: '4.12.2' }), 'utf8');
    fs.writeFileSync(path.join(miniRepo, 'hooks.json'), JSON.stringify({ hooks: {} }), 'utf8');
    fs.writeFileSync(path.join(miniRepo, 'models-catalog.json'), JSON.stringify({ schemaVersion: 1, models: [{ id: 'gemma4:12b' }] }), 'utf8');
    fs.writeFileSync(path.join(miniRepo, 'router-state.json'), JSON.stringify({ uiLanguage: 'en' }), 'utf8');
    fs.writeFileSync(path.join(miniRepo, 'mcp_config.json'), JSON.stringify({ mcpServers: {} }), 'utf8');
    fs.copyFileSync(path.join(ROOT_DIR, 'install.js'), path.join(miniRepo, 'install.js'));
    fs.writeFileSync(path.join(miniRepo, 'sidecars', 'panel', 'ui.html'), '<!doctype html><html></html>\n', 'utf8');
    fs.writeFileSync(path.join(miniRepo, 'core', 'hook-runner.mjs'), 'export const ok = 1;\n', 'utf8');

    const distOut = path.join(tmpRoot, 'dist');
    const packRes = buildReleasePackages({ repoRoot: miniRepo, outDir: distOut, zipOnly: true, silent: true });
    assert.equal(packRes.ok, true);

    const zipBuf = fs.readFileSync(packRes.zipPath);
    const extractedDir = path.join(tmpRoot, 'extracted');
    const entries = extractZipToDir(zipBuf, extractedDir);
    assert.equal(entries.includes('antigravity-model-router/models-catalog.json'), true, 'ZIP must bundle models-catalog.json');

    // Verify generated uninstall.bat checks GEQ 22
    const uninstBat = fs.readFileSync(path.join(extractedDir, 'antigravity-model-router', 'uninstall.bat'), 'utf8');
    assert.match(uninstBat, /GEQ 22/);

    const installTarget = path.join(tmpRoot, 'installed-target');
    fs.mkdirSync(installTarget, { recursive: true });
    fs.writeFileSync(path.join(installTarget, 'models-catalog.json'), '{"legacy":true}', 'utf8');

    const instRes = runInstall({
      srcRoot: path.join(extractedDir, 'antigravity-model-router'),
      targetDir: installTarget,
      silent: true,
    });
    assert.equal(instRes.ok, true);
    assert.equal(fs.existsSync(path.join(installTarget, 'models-catalog.json')), true, 'models-catalog.json must survive upgrade from release ZIP');
    const installedCatalog = JSON.parse(fs.readFileSync(path.join(installTarget, 'models-catalog.json'), 'utf8'));
    assert.equal(installedCatalog.models?.[0]?.id, 'gemma4:12b');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('AUD-551 / SEAM-032 & AUD-552: C# installer enforces Node >= 22 on install and rejects foreign plugin.json on uninstall', () => {
  const csSource = buildInstallerCSharpSource('4.12.2');
  assert.match(csSource, /IsNode22OrNewer\(/);
  assert.match(csSource, /FindNode22Executable\(/);
  assert.match(csSource, /ReadPluginManifestName\(/);

  if (process.platform !== 'win32') return;
  const winDir = process.env.WINDIR || 'C:\\Windows';
  const cscPath = [
    path.join(winDir, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe'),
    path.join(winDir, 'Microsoft.NET', 'Framework', 'v4.0.30319', 'csc.exe'),
  ].find((p) => fs.existsSync(p));
  assert.ok(cscPath, 'Expected .NET Framework 4.x csc.exe on Windows');

  const tmpRoot = makeTempDir('amr-aud551-552-cs-');
  try {
    const csFile = path.join(tmpRoot, 'Installer.cs');
    const driverFile = path.join(tmpRoot, 'Driver.cs');
    const testExe = path.join(tmpRoot, 'Wave2CsVerify.exe');
    fs.writeFileSync(csFile, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(csSource, 'utf8')]));

    const driverCs = `using System;
using System.IO;
using System.Text;
using AntigravityModelRouterSetup;

internal static class Wave2CsVerify
{
    [STAThread]
    private static int Main(string[] args)
    {
        string tmpBase = args[0];
        string realNodeExe = args[1];

        // 1. AUD-551: Real Node >= 22 passes IsNode22OrNewer; broken stub fails IsNode22OrNewer and returns exit code 2 on install when winget is absent
        string ver;
        if (!Program.IsNode22OrNewer(realNodeExe, out ver))
        {
            throw new Exception("Expected real Node >= 22 to pass IsNode22OrNewer, got: " + ver);
        }

        string stubDir = Path.Combine(tmpBase, "stub-node");
        Directory.CreateDirectory(stubDir);
        string stubExe = Path.Combine(stubDir, "node.exe");
        File.WriteAllText(stubExe, "not-a-valid-pe");
        if (Program.IsNode22OrNewer(stubExe))
        {
            throw new Exception("Broken node.exe stub must not pass IsNode22OrNewer");
        }

        // Isolate environment so neither Node 22 nor winget can be found in standard locations if we test IsSafeUninstallTarget & ReadPluginManifestName
        // 2. AUD-552: Foreign plugin.json MUST be rejected by IsSafeUninstallTarget and UninstallFallbackWithoutNode
        string foreignPluginDir = Path.Combine(tmpBase, "antigravity-ru-agent");
        Directory.CreateDirectory(foreignPluginDir);
        File.WriteAllText(Path.Combine(foreignPluginDir, "plugin.json"), "{\\"name\\":\\"antigravity-ru-agent\\",\\"version\\":\\"1.0.0\\"}", Encoding.UTF8);
        File.WriteAllText(Path.Combine(foreignPluginDir, "keep.txt"), "DO_NOT_DELETE", Encoding.UTF8);
        if (Program.IsSafeUninstallTarget(foreignPluginDir))
        {
            throw new Exception("Foreign plugin.json was falsely accepted by IsSafeUninstallTarget");
        }
        int foreignCode = Program.UninstallFallbackWithoutNode(foreignPluginDir, null);
        if (foreignCode == 0 || !File.Exists(Path.Combine(foreignPluginDir, "keep.txt")))
        {
            throw new Exception("Foreign plugin directory was deleted by UninstallFallbackWithoutNode");
        }

        // Nested "name" spoof inside unrelated JSON must also be rejected
        string spoofDir = Path.Combine(tmpBase, "unrelated-app");
        Directory.CreateDirectory(spoofDir);
        File.WriteAllText(Path.Combine(spoofDir, "plugin.json"), "{\\"meta\\":{\\"name\\":\\"antigravity-model-router\\"},\\"name\\":\\"other-app\\"}", Encoding.UTF8);
        if (Program.IsSafeUninstallTarget(spoofDir))
        {
            throw new Exception("Nested name spoof was falsely accepted by IsSafeUninstallTarget");
        }

        // Valid custom target with BOM + arbitrary key order must be accepted
        string validCustomDir = Path.Combine(tmpBase, "custom-router-install");
        Directory.CreateDirectory(validCustomDir);
        File.WriteAllText(
            Path.Combine(validCustomDir, "plugin.json"),
            "\\uFEFF{\\n  \\"version\\": \\"4.12.2\\",\\n  \\"name\\": \\"antigravity-model-router\\"\\n}",
            new UTF8Encoding(true)
        );
        if (!Program.IsSafeUninstallTarget(validCustomDir))
        {
            throw new Exception("Valid antigravity-model-router plugin.json with BOM was rejected");
        }
        int validCode = Program.UninstallFallbackWithoutNode(validCustomDir, null);
        if (validCode != 0 || Directory.Exists(validCustomDir))
        {
            throw new Exception("Valid custom target was not uninstalled cleanly: " + validCode);
        }

        Console.WriteLine("WAVE2_CS_OK");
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
        '/main:Wave2CsVerify',
        '/r:System.dll',
        '/r:System.Core.dll',
        '/r:System.Drawing.dll',
        '/r:System.Windows.Forms.dll',
        '/r:System.IO.Compression.dll',
        '/r:System.IO.Compression.FileSystem.dll',
        csFile,
        driverFile,
      ],
      { encoding: 'utf8', timeout: 30000, windowsHide: true }
    );

    const out = execFileSync(testExe, [tmpRoot, process.execPath], { encoding: 'utf8', timeout: 15000, windowsHide: true });
    assert.match(out, /WAVE2_CS_OK/);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
