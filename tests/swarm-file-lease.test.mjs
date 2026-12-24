import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { makeTempDir, registerSuiteLifecycle } from './helpers/router-test-env.mjs';
import {
  DEFAULT_SWARM_LEASE_TTL_MS,
  acquireOrCheckSwarmFileLease,
  canonicalizeLeaseFileKey,
  commitSwarmFileLeaseWrite,
  computeFileSha1Safe,
  listActiveSwarmLeases,
  releaseSwarmOwnerLeases,
  syncSwarmLeaseBaseOnRead,
} from '../core/swarm-file-lease.mjs';
import {
  checkAndRecordRead,
  getLastReadSha1ForConvo,
  refreshOrClearReadSha1ForConvo,
  resetReadDedupState,
} from '../core/read-dedup.mjs';
import { recordErrorFingerprint, resetCircuitBreaker } from '../core/circuit-breaker.mjs';
import {
  handlePostToolUse,
  handlePreToolUse,
  handleStop,
} from '../core/hook-runner.mjs';

registerSuiteLifecycle(test);

function sha1Of(text) {
  return createHash('sha1').update(Buffer.from(text, 'utf8')).digest('hex');
}

function makeLargeSource(tag = 'v1') {
  const lines = [];
  for (let i = 1; i <= 30; i++) {
    lines.push(`export const item_${tag}_${i} = "${tag}_payload_segment_${String(i).padStart(3, '0')}";`);
  }
  return lines.join('\n') + '\n';
}

function withIsolatedCache(fn) {
  const prevCache = process.env.TUNNEL_CACHE_DIR;
  const cacheDir = makeTempDir('amr-swarm-lease-cache-');
  process.env.TUNNEL_CACHE_DIR = cacheDir;
  try {
    return fn(cacheDir);
  } finally {
    if (prevCache === undefined) delete process.env.TUNNEL_CACHE_DIR;
    else process.env.TUNNEL_CACHE_DIR = prevCache;
  }
}

async function withIsolatedCacheAsync(fn) {
  const prevCache = process.env.TUNNEL_CACHE_DIR;
  const cacheDir = makeTempDir('amr-swarm-lease-cache-');
  process.env.TUNNEL_CACHE_DIR = cacheDir;
  try {
    return await fn(cacheDir);
  } finally {
    if (prevCache === undefined) delete process.env.TUNNEL_CACHE_DIR;
    else process.env.TUNNEL_CACHE_DIR = prevCache;
  }
}

function makeWorkerPayload({ conversationId, workspaceRoot, toolName = 'edit_file', args = {}, uiLanguage = 'en' }) {
  return {
    conversationId,
    workspaceRoot,
    workspacePaths: [workspaceRoot],
    systemPrompt: `<swarm_worker name="${conversationId}">\nYour assignment (recorded on the board as #1 for @${conversationId})`,
    toolCall: { name: toolName, args },
    uiLanguage,
  };
}

test('1. Exclusive TTL lease, monotonic fenceToken, expiry auto-eviction, and short-lived PID trap avoidance', async () => {
  await withIsolatedCacheAsync(async (cacheDir) => {
    const ws = makeTempDir('amr-lease-ttl-');
    const file = path.join(ws, 'core.mjs');
    fs.writeFileSync(file, 'export const a = 1;\n', 'utf8');

    assert.equal(DEFAULT_SWARM_LEASE_TTL_MS, 180_000);

    const t0 = Date.now();
    const a1 = acquireOrCheckSwarmFileLease({
      absPath: file,
      ownerId: 'worker-a',
      workerKind: 'author',
      ttlMs: 180_000,
      nowMs: t0,
      cacheDir,
    });
    assert.equal(a1.ok, true);
    assert.equal(a1.fenceToken, 1);
    assert.equal(a1.renewed, false);

    // Wait 80ms (>50ms hook-runner lifetime): default ownerPid=0 MUST NOT falsely expire!
    await new Promise((r) => setTimeout(r, 80));
    const bBlocked = acquireOrCheckSwarmFileLease({
      absPath: file,
      ownerId: 'worker-b',
      workerKind: 'author',
      ttlMs: 180_000,
      nowMs: t0 + 80,
      cacheDir,
    });
    assert.equal(bBlocked.ok, false);
    assert.equal(bBlocked.conflict, 'lease_held');
    assert.equal(bBlocked.holder, 'worker-a');
    assert.equal(bBlocked.fenceToken, 1);
    assert.ok(bBlocked.expiresInSec >= 179 && bBlocked.expiresInSec <= 180);

    // Same owner renewal advances fenceToken monotonically
    const aRenew = acquireOrCheckSwarmFileLease({
      absPath: file,
      ownerId: 'worker-a',
      nowMs: t0 + 1000,
      ttlMs: 180_000,
      cacheDir,
    });
    assert.equal(aRenew.ok, true);
    assert.equal(aRenew.renewed, true);
    assert.equal(aRenew.fenceToken, 2);

    // Active leases listing reflects pid=0 and current fenceToken
    const active = listActiveSwarmLeases({ cacheDir, nowMs: t0 + 1000 });
    assert.equal(active.length, 1);
    assert.equal(active[0].ownerId, 'worker-a');
    assert.equal(active[0].pid, 0);
    assert.equal(active[0].fenceToken, 2);

    // After TTL expiry, worker-b acquires cleanly with monotonic fenceToken=3
    const bAfterTtl = acquireOrCheckSwarmFileLease({
      absPath: file,
      ownerId: 'worker-b',
      nowMs: t0 + 181_001,
      ttlMs: 180_000,
      cacheDir,
    });
    assert.equal(bAfterTtl.ok, true);
    assert.equal(bAfterTtl.renewed, false);
    assert.equal(bAfterTtl.fenceToken, 3);

    // Explicit dead positive PID is auto-evicted while ownerPid=0 is not
    const deadFile = path.join(ws, 'dead-pid.mjs');
    fs.writeFileSync(deadFile, 'export const dead = true;\n', 'utf8');
    const deadAcq = acquireOrCheckSwarmFileLease({
      absPath: deadFile,
      ownerId: 'worker-dead',
      ownerPid: 2_147_483_000,
      nowMs: t0,
      ttlMs: 180_000,
      cacheDir,
    });
    assert.equal(deadAcq.ok, true);
    const liveTakeover = acquireOrCheckSwarmFileLease({
      absPath: deadFile,
      ownerId: 'worker-live',
      nowMs: t0 + 10,
      ttlMs: 180_000,
      cacheDir,
    });
    assert.equal(liveTakeover.ok, true, 'Lease with explicit dead positive PID must auto-evict');
    assert.ok(liveTakeover.fenceToken > deadAcq.fenceToken);
  });
});

test('2. OCC SHA-1 drift detection, own back-to-back edits via commitSwarmFileLeaseWrite, and re-read recovery', () => {
  withIsolatedCache((cacheDir) => {
    resetReadDedupState();
    const ws = makeTempDir('amr-lease-occ-');
    const file = path.join(ws, 'service.mjs');
    const v1 = makeLargeSource('v1');
    fs.writeFileSync(file, v1, 'utf8');
    const shaV1 = sha1Of(v1);

    // Worker reads v1 via read-dedup
    const t0 = Date.now();
    const r1 = checkAndRecordRead({
      filePath: file,
      workspaceRoot: ws,
      startLine: 1,
      endLine: 100,
      conversationId: 'worker-occ',
      stepIdx: 1,
      nowMs: t0,
    });
    assert.equal(r1.allow, true);

    // getLastReadSha1ForConvo matches full, relative, and mixed-case paths, and respects TTL
    assert.equal(getLastReadSha1ForConvo({ filePath: file, workspaceRoot: ws, conversationId: 'worker-occ', nowMs: t0 + 1000 }), shaV1);
    assert.equal(getLastReadSha1ForConvo({ filePath: 'service.mjs', workspaceRoot: ws, conversationId: 'worker-occ', nowMs: t0 + 1000 }), shaV1);
    if (process.platform === 'win32') {
      assert.equal(getLastReadSha1ForConvo({ filePath: file.toUpperCase().replace(/\\/g, '/'), workspaceRoot: ws, conversationId: 'worker-occ', nowMs: t0 + 1000 }), shaV1);
    }
    assert.equal(getLastReadSha1ForConvo({ filePath: file, workspaceRoot: ws, conversationId: 'worker-occ', nowMs: t0 + 7 * 60 * 60 * 1000 }), null);

    // Unchanged disk -> OCC allows
    const acq1 = acquireOrCheckSwarmFileLease({
      absPath: file,
      ownerId: 'worker-occ',
      expectedBaseSha1: shaV1,
      nowMs: t0 + 1000,
      cacheDir,
    });
    assert.equal(acq1.ok, true);

    // Worker writes v2 and commits write -> back-to-back edit allowed even though read-dedup still holds v1!
    const v2 = makeLargeSource('v2');
    fs.writeFileSync(file, v2, 'utf8');
    const commit1 = commitSwarmFileLeaseWrite({
      absPath: file,
      ownerId: 'worker-occ',
      nowMs: t0 + 1200,
      cacheDir,
    });
    assert.equal(commit1.ok, true);
    assert.equal(commit1.lastWriteSha1, sha1Of(v2));

    const acqBackToBack = acquireOrCheckSwarmFileLease({
      absPath: file,
      ownerId: 'worker-occ',
      expectedBaseSha1: shaV1,
      nowMs: t0 + 1500,
      cacheDir,
    });
    assert.equal(acqBackToBack.ok, true, 'Own back-to-back edit after commitSwarmFileLeaseWrite must succeed');

    // External modification changes disk to v3 -> OCC MUST deny even during active lease!
    const v3 = makeLargeSource('v3');
    fs.writeFileSync(file, v3, 'utf8');
    const shaV3 = sha1Of(v3);

    const acqDrift = acquireOrCheckSwarmFileLease({
      absPath: file,
      ownerId: 'worker-occ',
      expectedBaseSha1: shaV1,
      nowMs: t0 + 2000,
      cacheDir,
    });
    assert.equal(acqDrift.ok, false);
    assert.equal(acqDrift.conflict, 'occ_sha1_mismatch');
    assert.equal(acqDrift.expectedSha1, sha1Of(v2));
    assert.equal(acqDrift.actualSha1, shaV3);

    // Worker re-reads v3 -> read-dedup & lease base sync to shaV3 -> retry succeeds!
    checkAndRecordRead({
      filePath: file,
      workspaceRoot: ws,
      startLine: 1,
      endLine: 100,
      conversationId: 'worker-occ',
      stepIdx: 2,
      nowMs: t0 + 2500,
    });
    const syncV3 = syncSwarmLeaseBaseOnRead({
      absPath: file,
      ownerId: 'worker-occ',
      nowMs: t0 + 2550,
      cacheDir,
    });
    assert.equal(syncV3.ok, true);
    assert.equal(syncV3.refreshed, true);
    const refreshedSha = getLastReadSha1ForConvo({
      filePath: file,
      workspaceRoot: ws,
      conversationId: 'worker-occ',
      nowMs: t0 + 2600,
    });
    assert.equal(refreshedSha, shaV3);

    const acqAfterReread = acquireOrCheckSwarmFileLease({
      absPath: file,
      ownerId: 'worker-occ',
      expectedBaseSha1: refreshedSha,
      nowMs: t0 + 2700,
      cacheDir,
    });
    assert.equal(acqAfterReread.ok, true, 'Edit after re-reading updated disk version must succeed');
  });
});

test('3. New file creation skips OCC mismatch while enforcing exclusive lease_held across workers', () => {
  withIsolatedCache((cacheDir) => {
    const ws = makeTempDir('amr-lease-newfile-');
    const newPath = path.join(ws, 'nested', 'brand-new.mjs');

    assert.deepEqual(computeFileSha1Safe(newPath), { exists: false, sha1: '' });
    assert.deepEqual(computeFileSha1Safe(ws), { exists: false, sha1: '' });

    const w1 = acquireOrCheckSwarmFileLease({
      absPath: newPath,
      ownerId: 'worker-1',
      expectedBaseSha1: null,
      cacheDir,
    });
    assert.equal(w1.ok, true);
    assert.equal(w1.baseSha1, '');

    // Second worker targeting the exact same not-yet-created path MUST be blocked with lease_held
    const w2 = acquireOrCheckSwarmFileLease({
      absPath: newPath,
      ownerId: 'worker-2',
      expectedBaseSha1: null,
      cacheDir,
    });
    assert.equal(w2.ok, false);
    assert.equal(w2.conflict, 'lease_held');
    assert.equal(w2.holder, 'worker-1');
  });
});

test('4. ram_slice-only flow (expectedBaseSha1=null) allows first edit, detects external drift on second, recovers on read', () => {
  withIsolatedCache((cacheDir) => {
    const ws = makeTempDir('amr-lease-ramslice-');
    const file = path.join(ws, 'tiny.mjs');
    fs.writeFileSync(file, 'export const v = 1;\n', 'utf8');

    const e1 = acquireOrCheckSwarmFileLease({
      absPath: file,
      ownerId: 'worker-ram',
      expectedBaseSha1: null,
      cacheDir,
    });
    assert.equal(e1.ok, true);

    fs.writeFileSync(file, 'export const v = 2;\n', 'utf8');
    commitSwarmFileLeaseWrite({ absPath: file, ownerId: 'worker-ram', cacheDir });

    // Second edit with no external change succeeds
    const e2 = acquireOrCheckSwarmFileLease({
      absPath: file,
      ownerId: 'worker-ram',
      expectedBaseSha1: null,
      cacheDir,
    });
    assert.equal(e2.ok, true);

    // External edit happens while worker holds lease
    fs.writeFileSync(file, 'export const v = 999;\n', 'utf8');
    const e3 = acquireOrCheckSwarmFileLease({
      absPath: file,
      ownerId: 'worker-ram',
      expectedBaseSha1: null,
      cacheDir,
    });
    assert.equal(e3.ok, false);
    assert.equal(e3.conflict, 'occ_sha1_mismatch');

    // Re-read refreshes owner's lease baseSha1 so small-file recovery never deadlocks
    const syncRes = syncSwarmLeaseBaseOnRead({ absPath: file, ownerId: 'worker-ram', cacheDir });
    assert.equal(syncRes.ok, true);
    assert.equal(syncRes.refreshed, true);

    const e4 = acquireOrCheckSwarmFileLease({
      absPath: file,
      ownerId: 'worker-ram',
      expectedBaseSha1: null,
      cacheDir,
    });
    assert.equal(e4.ok, true);
  });
});

test('5. Two isolated workspace:"share" worktrees with identical relPath (src/app.mjs) NEVER block each other', () => {
  withIsolatedCache((cacheDir) => {
    const wt1 = makeTempDir('amr-lease-wt1-');
    const wt2 = makeTempDir('amr-lease-wt2-');
    fs.mkdirSync(path.join(wt1, 'src'), { recursive: true });
    fs.mkdirSync(path.join(wt2, 'src'), { recursive: true });
    const app1 = path.join(wt1, 'src', 'app.mjs');
    const app2 = path.join(wt2, 'src', 'app.mjs');
    fs.writeFileSync(app1, 'export const wt = 1;\n', 'utf8');
    fs.writeFileSync(app2, 'export const wt = 2;\n', 'utf8');

    assert.notEqual(canonicalizeLeaseFileKey(app1), canonicalizeLeaseFileKey(app2));

    const l1 = acquireOrCheckSwarmFileLease({ absPath: app1, ownerId: 'worker-wt1', cacheDir });
    const l2 = acquireOrCheckSwarmFileLease({ absPath: app2, ownerId: 'worker-wt2', cacheDir });
    assert.equal(l1.ok, true);
    assert.equal(l2.ok, true);
    assert.equal(listActiveSwarmLeases({ cacheDir }).length, 2);
  });
});

test('6. Path canonicalization: win32 casing/separators, non-existent child realpath, UNC & prototype-pollution rejection', () => {
  // Win32 separator & case normalization
  const winA = canonicalizeLeaseFileKey('C:/Project/Src/App.mjs', 'win32');
  const winB = canonicalizeLeaseFileKey('c:\\project\\src\\..\\src\\APP.MJS', 'win32');
  assert.equal(winA, 'c:\\project\\src\\app.mjs');
  assert.equal(winA, winB);

  // POSIX case-sensitivity preserved when platform='linux'
  const linA = canonicalizeLeaseFileKey('/tmp/Repo/App.mjs', 'linux');
  const linB = canonicalizeLeaseFileKey('/tmp/Repo/app.mjs', 'linux');
  assert.equal(linA, '/tmp/Repo/App.mjs');
  assert.notEqual(linA, linB);

  // Non-existent child under real directory resolves identically with mixed case/slashes
  const dir = makeTempDir('amr-lease-canon-');
  const childA = path.join(dir, 'sub', 'NewFile.mjs');
  const childB = path.join(dir, 'sub', 'newfile.mjs').replace(/\\/g, '/');
  if (process.platform === 'win32') {
    assert.equal(canonicalizeLeaseFileKey(childA), canonicalizeLeaseFileKey(childB));
  }

  // Reject empty, UNC, drive-relative, URI, NUL, and prototype-polluting keys
  for (const bad of [
    '',
    '   ',
    '\\\\server\\share\\file.mjs',
    '//server/share/file.mjs',
    '\\\\?\\UNC\\server\\share\\file.mjs',
    'file://evil.host/share/file.mjs',
    'C:relative.mjs',
    '__proto__',
    'constructor',
    'prototype',
    'C:\\foo\\bar\0.mjs',
  ]) {
    assert.equal(canonicalizeLeaseFileKey(bad), '', `Expected rejection for: ${JSON.stringify(bad)}`);
  }

  withIsolatedCache((cacheDir) => {
    const ws = makeTempDir('amr-lease-proto-');
    const f = path.join(ws, 'safe.mjs');
    fs.writeFileSync(f, 'export const ok = 1;\n', 'utf8');
    assert.equal(acquireOrCheckSwarmFileLease({ absPath: f, ownerId: '__proto__', cacheDir }).ok, false);
    assert.equal(acquireOrCheckSwarmFileLease({ absPath: f, ownerId: 'constructor', cacheDir }).ok, false);
    assert.equal(releaseSwarmOwnerLeases({ ownerId: '__proto__', cacheDir }).released, 0);
  });
});

test('7. Full hook E2E: PreToolUse / PostToolUse / Stop enforce OCC leases for swarm_worker while NEVER blocking standalone', async () => {
  await withIsolatedCacheAsync(async (cacheDir) => {
    resetReadDedupState();
    const ws = makeTempDir('amr-lease-e2e-');
    const sharedFile = path.join(ws, 'shared.mjs');
    const v1 = makeLargeSource('v1');
    fs.writeFileSync(sharedFile, v1, 'utf8');

    const hookState = {
      uiLanguage: 'en',
      confirmBeforeRun: false,
      securityGuard: true,
      readDedup: true,
      circuitBreaker: false,
      transactionalPatch: false,
      shadowCheckpoints: false,
      selfVerify: false,
      blastRadius: false,
      ramCacheEnabled: false,
      sqliteKnowledgeEnabled: false,
      sessionHandoff: false,
      completionGates: false,
    };

    // 1. Worker A reads shared.mjs via PreToolUse(read_file)
    const readA = await handlePreToolUse(
      makeWorkerPayload({
        conversationId: 'worker-e2e-a',
        workspaceRoot: ws,
        toolName: 'read_file',
        args: { Path: sharedFile, StartLine: 1, EndLine: 100 },
      }),
      hookState
    );
    assert.equal(readA.decision, 'allow');

    // 2. Worker A acquires lease via PreToolUse(edit_file)
    const editA1 = await handlePreToolUse(
      makeWorkerPayload({
        conversationId: 'worker-e2e-a',
        workspaceRoot: ws,
        toolName: 'edit_file',
        args: { Path: sharedFile, Target: 'v1_payload_segment_001', Replacement: 'v2_payload_segment_001' },
      }),
      hookState
    );
    assert.equal(editA1.decision, 'allow');

    // 3. Competing Worker B targeting the same file in the same workspace MUST be denied (lease_held)
    const editBBlocked = await handlePreToolUse(
      makeWorkerPayload({
        conversationId: 'worker-e2e-b',
        workspaceRoot: ws,
        toolName: 'edit_file',
        args: { Path: sharedFile, Target: 'v1_payload_segment_002', Replacement: 'b_payload_segment_002' },
      }),
      hookState
    );
    assert.equal(editBBlocked.decision, 'deny');
    assert.match(editBBlocked.reason, /Swarm OCC Lease/i);
    assert.match(editBBlocked.reason, /fence #/i);
    assert.match(editBBlocked.reason, /post_message/i);

    // 4. Standalone agent MUST NEVER be blocked even while Worker A holds the lease!
    const standaloneEdit = await handlePreToolUse(
      {
        conversationId: 'standalone-chat-1',
        workspaceRoot: ws,
        workspacePaths: [ws],
        toolCall: {
          name: 'edit_file',
          args: { Path: sharedFile, Target: 'v1_payload_segment_003', Replacement: 'solo_003' },
        },
      },
      hookState
    );
    assert.equal(standaloneEdit.decision, 'allow', 'Standalone chat must NEVER be blocked by Swarm leases');

    // 5. Worker A completes write -> PostToolUse commits new SHA-1 -> Worker A back-to-back edit succeeds
    const v2 = v1.replace('v1_payload_segment_001', 'v2_payload_segment_001');
    fs.writeFileSync(sharedFile, v2, 'utf8');
    await handlePostToolUse(
      makeWorkerPayload({
        conversationId: 'worker-e2e-a',
        workspaceRoot: ws,
        toolName: 'edit_file',
        args: { Path: sharedFile, Target: 'v1_payload_segment_001', Replacement: 'v2_payload_segment_001' },
      }),
      hookState
    );
    const editA2 = await handlePreToolUse(
      makeWorkerPayload({
        conversationId: 'worker-e2e-a',
        workspaceRoot: ws,
        toolName: 'edit_file',
        args: { Path: sharedFile, Target: 'v1_payload_segment_004', Replacement: 'v2_payload_segment_004' },
      }),
      hookState
    );
    assert.equal(editA2.decision, 'allow', 'Worker A back-to-back edit after PostToolUse commit must succeed');

    // 6. External drift while Worker A still holds lease -> PreToolUse denies with occ_sha1_mismatch
    const v3 = v2.replace('v1_payload_segment_005', 'ext_drift_005');
    fs.writeFileSync(sharedFile, v3, 'utf8');
    const editADrift = await handlePreToolUse(
      makeWorkerPayload({
        conversationId: 'worker-e2e-a',
        workspaceRoot: ws,
        toolName: 'edit_file',
        args: { Path: sharedFile, Target: 'v1_payload_segment_006', Replacement: 'v2_payload_segment_006' },
      }),
      hookState
    );
    assert.equal(editADrift.decision, 'deny');
    assert.match(editADrift.reason, /OCC SHA-1 Mismatch/i);
    assert.match(editADrift.reason, /read_file/i);
    assert.doesNotMatch(editADrift.reason, /ram_slice/i);

    // 7. Stop hook for Worker A immediately releases all its leases -> Worker B can acquire immediately!
    await handleStop(
      makeWorkerPayload({
        conversationId: 'worker-e2e-a',
        workspaceRoot: ws,
      }),
      hookState
    );
    assert.equal(listActiveSwarmLeases({ cacheDir }).length, 0, 'Stop hook must immediately release worker leases');

    const editBAfterStop = await handlePreToolUse(
      makeWorkerPayload({
        conversationId: 'worker-e2e-b',
        workspaceRoot: ws,
        toolName: 'edit_file',
        args: { Path: sharedFile, Target: 'v1_payload_segment_007', Replacement: 'b_007' },
      }),
      hookState
    );
    assert.equal(editBAfterStop.decision, 'allow', 'Worker B must acquire file immediately after Worker A Stop');
  });
});

test('8. [Defect #1] I/O error reading swarm-file-leases.json propagates from all 4 locked mutators without wiping state, and PreToolUse fails open', async () => {
  await withIsolatedCacheAsync(async (cacheDir) => {
    const ws = makeTempDir('amr-lease-ioerr-');
    const file = path.join(ws, 'target.mjs');
    fs.writeFileSync(file, 'export const io = 1;\n', 'utf8');

    // Replace swarm-file-leases.json with a directory -> triggers EISDIR inside safeReadJsonSync(throwOnIoError: true)
    const leasePath = path.join(cacheDir, 'swarm-file-leases.json');
    fs.mkdirSync(leasePath, { recursive: true });

    assert.throws(
      () => acquireOrCheckSwarmFileLease({ absPath: file, ownerId: 'w-io', cacheDir }),
      (err) => Boolean(err && (err.code === 'EISDIR' || /EISDIR|I\/O/i.test(String(err.message)))),
      'acquireOrCheckSwarmFileLease must throw on I/O read failure instead of wiping leases'
    );
    assert.throws(
      () => commitSwarmFileLeaseWrite({ absPath: file, ownerId: 'w-io', cacheDir }),
      (err) => Boolean(err && (err.code === 'EISDIR' || /EISDIR|I\/O/i.test(String(err.message)))),
      'commitSwarmFileLeaseWrite must throw on I/O read failure'
    );
    assert.throws(
      () => syncSwarmLeaseBaseOnRead({ absPath: file, ownerId: 'w-io', cacheDir }),
      (err) => Boolean(err && (err.code === 'EISDIR' || /EISDIR|I\/O/i.test(String(err.message)))),
      'syncSwarmLeaseBaseOnRead must throw on I/O read failure'
    );
    assert.throws(
      () => releaseSwarmOwnerLeases({ ownerId: 'w-io', cacheDir }),
      (err) => Boolean(err && (err.code === 'EISDIR' || /EISDIR|I\/O/i.test(String(err.message)))),
      'releaseSwarmOwnerLeases must throw on I/O read failure'
    );
    assert.equal(fs.lstatSync(leasePath).isDirectory(), true, 'Unreadable lease store must remain untouched');

    // Hook layer catches I/O errors fail-open instead of crashing PreToolUse
    const hookRes = await handlePreToolUse(
      makeWorkerPayload({
        conversationId: 'w-io-hook',
        workspaceRoot: ws,
        toolName: 'edit_file',
        args: { Path: file, Target: 'io = 1', Replacement: 'io = 2' },
      }),
      {
        uiLanguage: 'en',
        confirmBeforeRun: false,
        securityGuard: true,
        circuitBreaker: false,
        transactionalPatch: false,
        shadowCheckpoints: false,
      }
    );
    assert.equal(hookRes.decision, 'allow', 'PreToolUse must fail open on unexpected lease store I/O error');
  });
});

test('9. [Defect #2] PreToolUse never acquires a lease when denied by Transactional Patch, Overwrite Guard, or Circuit Breaker', async () => {
  await withIsolatedCacheAsync(async (cacheDir) => {
    resetReadDedupState();
    resetCircuitBreaker();
    const ws = makeTempDir('amr-lease-guards-');
    const file = path.join(ws, 'big.mjs');
    const sixtyLines = Array.from({ length: 65 }, (_, i) => `export const line_${i + 1} = ${i + 1};`).join('\n') + '\n';
    fs.writeFileSync(file, sixtyLines, 'utf8');

    const baseState = {
      uiLanguage: 'en',
      confirmBeforeRun: false,
      securityGuard: true,
      readDedup: false,
      shadowCheckpoints: false,
      circuitBreaker: true,
      transactionalPatch: true,
    };

    // checkOnly: true never persists a lease or bumps fenceToken
    const dryCheck = acquireOrCheckSwarmFileLease({ absPath: file, ownerId: 'w-dry', checkOnly: true, cacheDir });
    assert.equal(dryCheck.ok, true);
    assert.equal(dryCheck.checkOnly, true);
    assert.equal(listActiveSwarmLeases({ cacheDir }).length, 0);

    // 1) Transactional Patch syntax deny -> ZERO lease persisted -> Worker B can edit immediately
    const badSyntax = await handlePreToolUse(
      makeWorkerPayload({
        conversationId: 'w-bad-syntax',
        workspaceRoot: ws,
        toolName: 'edit_file',
        args: { Path: file, Target: 'export const line_1 = 1;', Replacement: 'export const line_1 = {{{;' },
      }),
      baseState
    );
    assert.equal(badSyntax.decision, 'deny');
    assert.match(badSyntax.reason, /Transactional Patch/i);
    assert.equal(listActiveSwarmLeases({ cacheDir }).length, 0, 'Syntax-denied edit must NOT leave a 180s lease');

    // 2) Overwrite Guard deny (>50L full write_file) -> ZERO lease persisted
    const overwriteDenied = await handlePreToolUse(
      makeWorkerPayload({
        conversationId: 'w-overwrite',
        workspaceRoot: ws,
        toolName: 'write_file',
        args: { Path: file, Content: sixtyLines + 'export const extra = 99;\n', Overwrite: true },
      }),
      { ...baseState, transactionalPatch: false, circuitBreaker: false }
    );
    assert.equal(overwriteDenied.decision, 'deny');
    assert.equal(listActiveSwarmLeases({ cacheDir }).length, 0, 'Overwrite-denied write_file must NOT persist a lease');

    // 3) Circuit Breaker TRIPPED deny -> ZERO lease persisted
    const tripPayload = makeWorkerPayload({
      conversationId: 'w-cb-tripped',
      workspaceRoot: ws,
      toolName: 'edit_file',
      args: { Path: file, Target: 'export const line_2 = 2;', Replacement: 'export const line_2 = 22;' },
    });
    const cbIsoKey = (await import('../core/swarm-controller.mjs')).resolveSwarmIsolationKey({
      conversationId: 'w-cb-tripped',
      workspaceRoot: ws,
    });
    for (let i = 0; i < 3; i++) {
      recordErrorFingerprint({
        source: 'syntax',
        errorText: 'SyntaxError: Unexpected token',
        filePath: file,
        workspaceRoot: ws,
        conversationId: cbIsoKey,
      });
    }
    const cbDenied = await handlePreToolUse(tripPayload, { ...baseState, transactionalPatch: false });
    assert.equal(cbDenied.decision, 'deny');
    assert.match(cbDenied.reason, /Circuit Breaker/i);
    assert.equal(listActiveSwarmLeases({ cacheDir }).length, 0, 'Circuit-Breaker-denied edit must NOT persist a lease');

    // Worker B can immediately edit without waiting 180s!
    const workerB = await handlePreToolUse(
      makeWorkerPayload({
        conversationId: 'w-b-clean',
        workspaceRoot: ws,
        toolName: 'edit_file',
        args: { Path: file, Target: 'export const line_3 = 3;', Replacement: 'export const line_3 = 33;' },
      }),
      { ...baseState, transactionalPatch: false, circuitBreaker: false }
    );
    assert.equal(workerB.decision, 'allow');
    assert.equal(listActiveSwarmLeases({ cacheDir }).length, 1);
  });
});

test('10. [Defect #3] Shrinking file <600B, growing >5MB, ByteOffset>0, or readDedup=false never causes a 6h OCC deadlock', async () => {
  await withIsolatedCacheAsync(async () => {
    resetReadDedupState();
    const ws = makeTempDir('amr-lease-shrink-');
    const file = path.join(ws, 'dynamic-size.mjs');
    const bigV1 = makeLargeSource('v1');
    fs.writeFileSync(file, bigV1, 'utf8');

    const hookState = {
      uiLanguage: 'en',
      confirmBeforeRun: false,
      securityGuard: true,
      readDedup: true,
      circuitBreaker: false,
      transactionalPatch: false,
      shadowCheckpoints: false,
    };

    // Worker reads >600B file (records shaV1 in read-dedup-state.json; NO lease exists yet)
    const r1 = await handlePreToolUse(
      makeWorkerPayload({
        conversationId: 'w-shrink',
        workspaceRoot: ws,
        toolName: 'read_file',
        args: { Path: file, StartLine: 1, EndLine: 100 },
      }),
      hookState
    );
    assert.equal(r1.decision, 'allow');

    // External process shrinks file to <600 bytes (24 bytes) before any lease is acquired!
    const tinyV2 = 'export const small = 2;\n';
    fs.writeFileSync(file, tinyV2, 'utf8');

    // Worker tries edit -> properly blocked by OCC mismatch
    const blocked = await handlePreToolUse(
      makeWorkerPayload({
        conversationId: 'w-shrink',
        workspaceRoot: ws,
        toolName: 'edit_file',
        args: { Path: file, Target: 'small = 2', Replacement: 'small = 3' },
      }),
      hookState
    );
    assert.equal(blocked.decision, 'deny');
    assert.match(blocked.reason, /OCC SHA-1 Mismatch/i);

    // Worker follows instructions and calls read_file on the now-<600B file -> MUST refresh stale shaV1!
    const rereadSmall = await handlePreToolUse(
      makeWorkerPayload({
        conversationId: 'w-shrink',
        workspaceRoot: ws,
        toolName: 'read_file',
        args: { Path: file, StartLine: 1, EndLine: 50 },
      }),
      hookState
    );
    assert.equal(rereadSmall.decision, 'allow');

    // Worker retries edit -> MUST succeed (no 6-hour deadlock!)
    const editAfterShrink = await handlePreToolUse(
      makeWorkerPayload({
        conversationId: 'w-shrink',
        workspaceRoot: ws,
        toolName: 'edit_file',
        args: { Path: file, Target: 'small = 2', Replacement: 'small = 3' },
      }),
      hookState
    );
    assert.equal(editAfterShrink.decision, 'allow', 'Re-reading shrunk <600B file must clear OCC deadlock');

    // Now test state.readDedup=false recovery after external drift
    const fileOff = path.join(ws, 'dedup-off.mjs');
    fs.writeFileSync(fileOff, bigV1, 'utf8');
    await handlePreToolUse(
      makeWorkerPayload({
        conversationId: 'w-dedup-off',
        workspaceRoot: ws,
        toolName: 'read_file',
        args: { Path: fileOff, StartLine: 1, EndLine: 100 },
      }),
      hookState
    );
    fs.writeFileSync(fileOff, makeLargeSource('v2'), 'utf8');
    const denyOff = await handlePreToolUse(
      makeWorkerPayload({
        conversationId: 'w-dedup-off',
        workspaceRoot: ws,
        toolName: 'edit_file',
        args: { Path: fileOff, Target: 'v2_payload', Replacement: 'v3_payload' },
      }),
      { ...hookState, readDedup: false }
    );
    assert.equal(denyOff.decision, 'deny');
    // Re-read with readDedup: false MUST still refresh stale entry
    await handlePreToolUse(
      makeWorkerPayload({
        conversationId: 'w-dedup-off',
        workspaceRoot: ws,
        toolName: 'read_file',
        args: { Path: fileOff, StartLine: 1, EndLine: 100 },
      }),
      { ...hookState, readDedup: false }
    );
    const allowOff = await handlePreToolUse(
      makeWorkerPayload({
        conversationId: 'w-dedup-off',
        workspaceRoot: ws,
        toolName: 'edit_file',
        args: { Path: fileOff, Target: 'v2_payload', Replacement: 'v3_payload' },
      }),
      { ...hookState, readDedup: false }
    );
    assert.equal(allowOff.decision, 'allow', 'read_file with readDedup=false must clear stale read-dedup OCC');

    // Also test >5MB growth removes stale entry cleanly (never leaves stale shaV1)
    const bigFile = path.join(ws, 'grew-huge.mjs');
    fs.writeFileSync(bigFile, bigV1, 'utf8');
    checkAndRecordRead({ filePath: bigFile, workspaceRoot: ws, conversationId: 'w-huge', stepIdx: 1 });
    assert.ok(getLastReadSha1ForConvo({ filePath: bigFile, workspaceRoot: ws, conversationId: 'w-huge' }));
    fs.writeFileSync(bigFile, Buffer.alloc(5 * 1024 * 1024 + 128, 0x61));
    checkAndRecordRead({ filePath: bigFile, workspaceRoot: ws, conversationId: 'w-huge', stepIdx: 2 });
    assert.equal(
      getLastReadSha1ForConvo({ filePath: bigFile, workspaceRoot: ws, conversationId: 'w-huge' }),
      null,
      'Growing >5MB must evict stale read-dedup entry so OCC never deadlocks'
    );
    // Tiny never-seen file stays a zero-write no-op in refreshOrClearReadSha1ForConvo
    const neverSeen = path.join(ws, 'never-seen.mjs');
    fs.writeFileSync(neverSeen, 'export const z = 1;\n', 'utf8');
    const noop = refreshOrClearReadSha1ForConvo({ filePath: neverSeen, workspaceRoot: ws, conversationId: 'w-never' });
    assert.deepEqual(noop, { updated: false, removed: false });
  });
});

test('11. [Defect #4] OCC mismatch deny reason instructs read_file (never ram_slice) in both EN and RU', async () => {
  await withIsolatedCacheAsync(async () => {
    resetReadDedupState();
    const ws = makeTempDir('amr-lease-hint-');
    const file = path.join(ws, 'hint.mjs');
    fs.writeFileSync(file, makeLargeSource('v1'), 'utf8');

    for (const lang of ['en', 'ru']) {
      const cid = `w-hint-${lang}`;
      const st = {
        uiLanguage: lang,
        confirmBeforeRun: false,
        securityGuard: true,
        readDedup: true,
        circuitBreaker: false,
        transactionalPatch: false,
        shadowCheckpoints: false,
      };
      await handlePreToolUse(
        makeWorkerPayload({ conversationId: cid, workspaceRoot: ws, toolName: 'read_file', args: { Path: file } }),
        st
      );
      fs.writeFileSync(file, makeLargeSource(`drift_${lang}`), 'utf8');
      const denied = await handlePreToolUse(
        makeWorkerPayload({
          conversationId: cid,
          workspaceRoot: ws,
          toolName: 'edit_file',
          args: { Path: file, Target: 'x', Replacement: 'y' },
        }),
        st
      );
      assert.equal(denied.decision, 'deny');
      assert.match(denied.reason, /read_file/);
      assert.doesNotMatch(denied.reason, /ram_slice/);
    }
  });
});

test('12. [Defect #5] Non-UTF-8 files (UTF-16LE and CP1251) produce identical SHA-1 across read-dedup and swarm-file-lease', async () => {
  await withIsolatedCacheAsync(async () => {
    resetReadDedupState();
    const ws = makeTempDir('amr-lease-enc-');

    // 1) UTF-16LE with BOM (>600 bytes)
    const utf16File = path.join(ws, 'config-utf16.txt');
    const utf16Body = Buffer.concat([
      Buffer.from([0xff, 0xfe]),
      Buffer.from('setting=value\r\n'.repeat(40), 'utf16le'),
    ]);
    fs.writeFileSync(utf16File, utf16Body);

    // 2) CP1251 Cyrillic raw bytes (>600 bytes, invalid UTF-8 sequences!)
    const cp1251File = path.join(ws, 'legacy-cp1251.txt');
    const cp1251Chunk = Buffer.from([0xcf, 0xf0, 0xe8, 0xe2, 0xe5, 0xf2, 0x20, 0xec, 0xe8, 0xf0, 0x0a]); // "Привет мир\n" in CP1251
    const cp1251Body = Buffer.concat(Array.from({ length: 70 }, () => cp1251Chunk));
    fs.writeFileSync(cp1251File, cp1251Body);

    const hookState = {
      uiLanguage: 'en',
      confirmBeforeRun: false,
      securityGuard: true,
      readDedup: true,
      circuitBreaker: false,
      transactionalPatch: false,
      shadowCheckpoints: false,
    };

    for (const [label, target] of [['utf16le', utf16File], ['cp1251', cp1251File]]) {
      const cid = `w-enc-${label}`;
      const diskSha = computeFileSha1Safe(target).sha1;
      assert.ok(diskSha.length === 40);

      const rd = await handlePreToolUse(
        makeWorkerPayload({ conversationId: cid, workspaceRoot: ws, toolName: 'read_file', args: { Path: target } }),
        hookState
      );
      assert.equal(rd.decision, 'allow');

      const isoKey = (await import('../core/swarm-controller.mjs')).resolveSwarmIsolationKey({
        conversationId: cid,
        workspaceRoot: ws,
      });
      assert.equal(
        getLastReadSha1ForConvo({ filePath: target, workspaceRoot: ws, conversationId: isoKey }),
        diskSha,
        `${label}: read-dedup SHA-1 must match computeFileSha1Safe byte-for-byte`
      );

      const ed = await handlePreToolUse(
        makeWorkerPayload({
          conversationId: cid,
          workspaceRoot: ws,
          toolName: 'edit_file',
          args: { Path: target, Target: 'a', Replacement: 'b' },
        }),
        hookState
      );
      assert.equal(ed.decision, 'allow', `${label}: must NOT trigger false-positive occ_sha1_mismatch`);
    }
  });
});

test('13. [Defect #6] External ABA rollback (v1 -> v2 -> v1) is caught by OCC and cleanly unblocked via read_file (and Delta-on-Reread)', async () => {
  await withIsolatedCacheAsync(async () => {
    resetReadDedupState();
    const ws = makeTempDir('amr-lease-aba-');
    const file = path.join(ws, 'aba.mjs');
    const v1 = makeLargeSource('v1');
    const v2 = v1.replace('v1_payload_segment_001', 'v2_payload_segment_001');
    const v3 = v2.replace('v1_payload_segment_002', 'v3_payload_segment_002');
    fs.writeFileSync(file, v1, 'utf8');

    const hookState = {
      uiLanguage: 'en',
      confirmBeforeRun: false,
      securityGuard: true,
      readDedup: true,
      circuitBreaker: false,
      transactionalPatch: false,
      shadowCheckpoints: false,
      selfVerify: false,
      blastRadius: false,
      ramCacheEnabled: false,
      sqliteKnowledgeEnabled: false,
      sessionHandoff: false,
      completionGates: false,
    };

    // 1) Worker reads v1 -> edits v1 -> v2 -> PostToolUse commits lastWriteSha1=shaV2
    await handlePreToolUse(
      makeWorkerPayload({ conversationId: 'w-aba', workspaceRoot: ws, toolName: 'read_file', args: { Path: file, StartLine: 1, EndLine: 100 } }),
      hookState
    );
    const e1 = await handlePreToolUse(
      makeWorkerPayload({ conversationId: 'w-aba', workspaceRoot: ws, toolName: 'edit_file', args: { Path: file, Target: 'v1_payload_segment_001', Replacement: 'v2_payload_segment_001' } }),
      hookState
    );
    assert.equal(e1.decision, 'allow');
    fs.writeFileSync(file, v2, 'utf8');
    await handlePostToolUse(
      makeWorkerPayload({ conversationId: 'w-aba', workspaceRoot: ws, toolName: 'edit_file', args: { Path: file, Target: 'v1_payload_segment_001', Replacement: 'v2_payload_segment_001' } }),
      hookState
    );

    // 2) External ABA rollback reverts disk back to v1 (same SHA-1 as stale read-dedup entry!)
    fs.writeFileSync(file, v1, 'utf8');

    // 3) Worker attempts edit #2 -> MUST BE DENIED (OCC catches ABA rollback v1->v2->v1!)
    const abaBlocked = await handlePreToolUse(
      makeWorkerPayload({ conversationId: 'w-aba', workspaceRoot: ws, toolName: 'edit_file', args: { Path: file, Target: 'v1_payload_segment_003', Replacement: 'v2_payload_segment_003' } }),
      hookState
    );
    assert.equal(abaBlocked.decision, 'deny', 'External ABA rollback v1->v2->v1 must NOT bypass OCC');
    assert.match(abaBlocked.reason, /OCC SHA-1 Mismatch/i);

    // 4) Worker calls read_file -> MUST be allowed (NOT blocked as "unchanged" by Read-Once Guard) and sync lease!
    const abaReread = await handlePreToolUse(
      makeWorkerPayload({ conversationId: 'w-aba', workspaceRoot: ws, toolName: 'read_file', args: { Path: file, StartLine: 1, EndLine: 100 } }),
      hookState
    );
    assert.equal(abaReread.decision, 'allow', 'ABA recovery read_file must not be falsely blocked by Read-Once Guard');

    // 5) Worker retries edit #2 -> MUST succeed!
    const afterAbaReread = await handlePreToolUse(
      makeWorkerPayload({ conversationId: 'w-aba', workspaceRoot: ws, toolName: 'edit_file', args: { Path: file, Target: 'v1_payload_segment_003', Replacement: 'v2_payload_segment_003' } }),
      hookState
    );
    assert.equal(afterAbaReread.decision, 'allow', 'Edit after ABA re-read must succeed');

    // 6) Verify Delta-on-Reread (v1 -> v3 on 80-line file) also refreshes lease baseSha1/lastWriteSha1
    const bigDeltaFile = path.join(ws, 'delta-sync.mjs');
    const d1 = Array.from({ length: 80 }, (_, i) => `export const d_${i + 1} = "delta_v1_${String(i + 1).padStart(3, '0')}_padding_text";`).join('\n') + '\n';
    const d2 = d1.replace('delta_v1_010', 'delta_v2_010');
    const d3 = d2.replace('delta_v1_020', 'delta_v3_020');
    fs.writeFileSync(bigDeltaFile, d1, 'utf8');

    await handlePreToolUse(
      makeWorkerPayload({ conversationId: 'w-delta', workspaceRoot: ws, toolName: 'read_file', args: { Path: bigDeltaFile, StartLine: 1, EndLine: 100 } }),
      hookState
    );
    assert.equal(
      (await handlePreToolUse(
        makeWorkerPayload({ conversationId: 'w-delta', workspaceRoot: ws, toolName: 'edit_file', args: { Path: bigDeltaFile, Target: 'delta_v1_010', Replacement: 'delta_v2_010' } }),
        hookState
      )).decision,
      'allow'
    );
    fs.writeFileSync(bigDeltaFile, d2, 'utf8');
    await handlePostToolUse(
      makeWorkerPayload({ conversationId: 'w-delta', workspaceRoot: ws, toolName: 'edit_file', args: { Path: bigDeltaFile, Target: 'delta_v1_010', Replacement: 'delta_v2_010' } }),
      hookState
    );
    // External drift to d3 -> worker calls read_file -> Myers Delta-on-Reread serves diff AND syncs lease!
    fs.writeFileSync(bigDeltaFile, d3, 'utf8');
    const deltaRead = await handlePreToolUse(
      makeWorkerPayload({ conversationId: 'w-delta', workspaceRoot: ws, toolName: 'read_file', args: { Path: bigDeltaFile, StartLine: 1, EndLine: 100 } }),
      hookState
    );
    assert.equal(deltaRead.decision, 'deny');
    assert.match(deltaRead.reason, /Delta-on-Reread/i);
    // Next edit MUST succeed immediately because Delta-on-Reread synced lease!
    const editAfterDelta = await handlePreToolUse(
      makeWorkerPayload({ conversationId: 'w-delta', workspaceRoot: ws, toolName: 'edit_file', args: { Path: bigDeltaFile, Target: 'delta_v1_030', Replacement: 'delta_v4_030' } }),
      hookState
    );
    assert.equal(editAfterDelta.decision, 'allow', 'Edit immediately after Delta-on-Reread must succeed');
  });
});

test('14. [Defect #7] Stop hook without workspaceRoot/workspacePaths/cwd releases worker leases via matchPrefix without affecting other workers', async () => {
  await withIsolatedCacheAsync(async (cacheDir) => {
    const ws = makeTempDir('amr-lease-stop-nows-');
    const fileA = path.join(ws, 'a.mjs');
    const fileB = path.join(ws, 'b.mjs');
    fs.writeFileSync(fileA, 'export const a = 1;\n', 'utf8');
    fs.writeFileSync(fileB, 'export const b = 1;\n', 'utf8');

    const hookState = {
      uiLanguage: 'en',
      confirmBeforeRun: false,
      securityGuard: true,
      readDedup: false,
      circuitBreaker: false,
      transactionalPatch: false,
      shadowCheckpoints: false,
      completionGates: false,
      sessionHandoff: false,
      sqliteKnowledgeEnabled: false,
    };

    // Worker A and Worker B both acquire workspace-suffixed leases (<convoId>__<wsHash>)
    assert.equal(
      (await handlePreToolUse(
        makeWorkerPayload({ conversationId: 'worker-stop-a', workspaceRoot: ws, toolName: 'edit_file', args: { Path: fileA, Target: 'a = 1', Replacement: 'a = 2' } }),
        hookState
      )).decision,
      'allow'
    );
    assert.equal(
      (await handlePreToolUse(
        makeWorkerPayload({ conversationId: 'worker-stop-b', workspaceRoot: ws, toolName: 'edit_file', args: { Path: fileB, Target: 'b = 1', Replacement: 'b = 2' } }),
        hookState
      )).decision,
      'allow'
    );
    assert.equal(listActiveSwarmLeases({ cacheDir }).length, 2);

    // Stop payload for Worker A OMITS workspaceRoot/workspacePaths/cwd AND systemPrompt!
    await handleStop({ conversationId: 'worker-stop-a' }, hookState);

    // Worker A's lease MUST be released while Worker B's lease stays intact!
    const remaining = listActiveSwarmLeases({ cacheDir });
    assert.equal(remaining.length, 1, 'Missing-workspace Stop must release worker-stop-a__<hash> lease');
    assert.ok(remaining[0].ownerId.startsWith('worker-stop-b__'), 'Other worker lease must remain untouched');

    // Guard: matchPrefix on 'default' must NEVER wildcard-release 'default__...' leases
    const fileDef = path.join(ws, 'def.mjs');
    fs.writeFileSync(fileDef, 'export const d = 1;\n', 'utf8');
    acquireOrCheckSwarmFileLease({ absPath: fileDef, ownerId: 'default__1234abcd', cacheDir });
    const defRel = releaseSwarmOwnerLeases({ ownerId: 'default', matchPrefix: true, cacheDir });
    assert.equal(defRel.released, 0, 'matchPrefix must refuse wildcard release for default');
  });
});
