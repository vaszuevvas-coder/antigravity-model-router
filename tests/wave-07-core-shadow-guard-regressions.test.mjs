import { registerSuiteLifecycle, makeTempDir } from './helpers/router-test-env.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

registerSuiteLifecycle(test);

import {
  createShadowCheckpoint,
  getTurnDiffSummary,
  listCheckpoints,
  listTurnCheckpoints,
  rollbackCheckpoint,
  rollbackTurn,
} from '../core/shadow-guard.mjs';

function withIsolatedCacheDir(fn) {
  const prevCacheDir = process.env.TUNNEL_CACHE_DIR;
  const tmpCache = makeTempDir('amr-w07-cache-');
  process.env.TUNNEL_CACHE_DIR = tmpCache;
  try {
    return fn(tmpCache);
  } finally {
    if (prevCacheDir === undefined) delete process.env.TUNNEL_CACHE_DIR;
    else process.env.TUNNEL_CACHE_DIR = prevCacheDir;
  }
}

test('AUD-223: beforePreview redacts secrets crossing the 400-char boundary before slicing', () => {
  withIsolatedCacheDir((tmpCache) => {
    const ws = makeTempDir('amr-aud223-ws-');

    const buildBoundarySource = (declPrefix, secret, targetSecretOffset) => {
      const commentHeader = '// ';
      const commentSuffix = '\n';
      const fillLen = targetSecretOffset - commentHeader.length - commentSuffix.length - declPrefix.length;
      assert.ok(fillLen > 0, `fillLen must be > 0, got ${fillLen}`);
      return `${commentHeader}${'x'.repeat(fillLen)}${commentSuffix}${declPrefix}${secret}";\n`;
    };

    // 1. OpenAI-style sk-proj- key starting at offset 386 and spanning across offset 400
    const fileSk = path.join(ws, 'config-sk.mjs');
    const skSecret = ['sk', 'proj', 'AbCdEf1234567890XyZwVu9876543210'].join('-');
    const rawSk = buildBoundarySource('export const k = "', skSecret, 386);
    assert.equal(rawSk.indexOf(skSecret), 386);
    assert.ok(rawSk.indexOf(skSecret) < 400 && rawSk.indexOf(skSecret) + skSecret.length > 400);
    fs.writeFileSync(fileSk, rawSk, 'utf8');

    const cpSk = createShadowCheckpoint({
      filePath: fileSk,
      workspaceRoot: ws,
      turnId: 'turn-aud223-sk',
    });
    assert.ok(cpSk && cpSk.id);
    assert.equal(cpSk.beforePreview.includes('sk-proj-'), false, 'beforePreview must not leak sk-proj- prefix');
    assert.equal(cpSk.beforePreview.includes('AbCdEf'), false, 'beforePreview must not leak secret payload');
    assert.equal(cpSk.beforePreview.includes('[REDACTED_'), true, 'beforePreview must contain redacted placeholder across 400-char boundary');

    // 2. DB URI credentials with password starting before offset 400 and '@' past offset 400
    const fileUri = path.join(ws, 'config-uri.mjs');
    const uriSecret = 'postgres://dbadmin:UltraSecretPass99@db.internal:5432/prod';
    const rawUri = buildBoundarySource('export const dsn = "', uriSecret, 368);
    assert.equal(rawUri.indexOf(uriSecret), 368);
    assert.ok(rawUri.indexOf('UltraSecretPass') < 400 && rawUri.indexOf('@db.internal') > 400);
    fs.writeFileSync(fileUri, rawUri, 'utf8');

    const cpUri = createShadowCheckpoint({
      filePath: fileUri,
      workspaceRoot: ws,
      turnId: 'turn-aud223-uri',
    });
    assert.ok(cpUri && cpUri.id);
    assert.equal(cpUri.beforePreview.includes('UltraSecretPass'), false, 'beforePreview must not leak DB password prefix');
    assert.equal(cpUri.beforePreview.includes('[REDACTED_'), true, 'beforePreview must redact DB URI password across 400-char boundary');

    // 3. Bearer token starting at offset 382 (token payload starts at 389 < 400) and spanning past offset 400
    const fileBearer = path.join(ws, 'config-bearer.mjs');
    const bearerSecret = 'Bearer eyJhbGciOiJIUzI1NiJ9SuperSecretTokenValue123456';
    const rawBearer = buildBoundarySource('export const auth = "', bearerSecret, 382);
    assert.equal(rawBearer.indexOf(bearerSecret), 382);
    assert.ok(rawBearer.indexOf('eyJhbGci') < 400 && rawBearer.indexOf(bearerSecret) + bearerSecret.length > 400);
    fs.writeFileSync(fileBearer, rawBearer, 'utf8');

    const cpBearer = createShadowCheckpoint({
      filePath: fileBearer,
      workspaceRoot: ws,
      turnId: 'turn-aud223-bearer',
    });
    assert.ok(cpBearer && cpBearer.id);
    assert.equal(cpBearer.beforePreview.includes('eyJhbGci'), false, 'beforePreview must not leak Bearer token prefix');
    assert.equal(cpBearer.beforePreview.includes('Bearer [REDACTED_'), true, 'beforePreview must redact Bearer token across 400-char boundary');

    // Verify persisted index.json and listCheckpoints() contain zero secret prefixes
    const indexRaw = fs.readFileSync(path.join(tmpCache, 'shadow-checkpoints', 'index.json'), 'utf8');
    assert.equal(indexRaw.includes('sk-proj-'), false);
    assert.equal(indexRaw.includes('UltraSecretPass'), false);
    assert.equal(indexRaw.includes('eyJhbGci'), false);

    const listed = listCheckpoints(10, ws);
    for (const item of listed) {
      assert.equal(String(item.beforePreview || '').includes('sk-proj-'), false);
      assert.equal(String(item.beforePreview || '').includes('UltraSecretPass'), false);
      assert.equal(String(item.beforePreview || '').includes('eyJhbGci'), false);
    }
  });
});

test('AUD-224: turn-atomic eviction removes entire older multi-edit turns across per-workspace and global caps', () => {
  withIsolatedCacheDir((tmpCache) => {
    const cpDir = path.join(tmpCache, 'shadow-checkpoints');

    // Part A: Per-workspace cap (60)
    const ws = makeTempDir('amr-aud224-ws-');
    const fileA = path.join(ws, 'a.mjs');
    const fileB = path.join(ws, 'b.mjs');
    const fileC = path.join(ws, 'c.mjs');
    const fileD = path.join(ws, 'd.mjs');

    fs.writeFileSync(fileA, 'export const a = "pre-turn-baseline";\n', 'utf8');
    fs.writeFileSync(fileB, 'export const b = "b-baseline";\n', 'utf8');
    fs.writeFileSync(fileC, 'export const c = "c-baseline";\n', 'utf8');
    fs.writeFileSync(fileD, 'export const d = 0;\n', 'utf8');

    // Older turn T1 with 4 checkpoints (2 edits to a.mjs, 1 to b.mjs, 1 to c.mjs)
    const t1Cps = [];
    t1Cps.push(createShadowCheckpoint({ filePath: fileA, workspaceRoot: ws, turnId: 'turn_old_multi', stepIdx: 1 }));
    fs.writeFileSync(fileA, 'export const a = "mid-turn-state";\n', 'utf8');
    t1Cps.push(createShadowCheckpoint({ filePath: fileA, workspaceRoot: ws, turnId: 'turn_old_multi', stepIdx: 2 }));
    fs.writeFileSync(fileA, 'export const a = "post-turn-final";\n', 'utf8');
    t1Cps.push(createShadowCheckpoint({ filePath: fileB, workspaceRoot: ws, turnId: 'turn_old_multi', stepIdx: 3 }));
    fs.writeFileSync(fileB, 'export const b = "b-final";\n', 'utf8');
    t1Cps.push(createShadowCheckpoint({ filePath: fileC, workspaceRoot: ws, turnId: 'turn_old_multi', stepIdx: 4 }));
    fs.writeFileSync(fileC, 'export const c = "c-final";\n', 'utf8');
    assert.equal(t1Cps.length, 4);

    // Push 58 newer single-checkpoint turns so T1 straddles index 60 (58 + 4 = 62)
    for (let i = 0; i < 58; i++) {
      fs.writeFileSync(fileD, `export const d = ${i + 1};\n`, 'utf8');
      createShadowCheckpoint({ filePath: fileD, workspaceRoot: ws, turnId: `turn_newer_${i}`, stepIdx: i });
    }

    // All 4 checkpoints of turn_old_multi must be evicted atomically (no partial mid-turn remnant)
    const remainingWsCps = listCheckpoints(200, ws);
    assert.equal(
      remainingWsCps.filter((c) => c.turnId === 'turn_old_multi').length,
      0,
      'No mid-turn checkpoints from turn_old_multi may remain after per-workspace cap eviction'
    );
    assert.equal(
      listTurnCheckpoints(100, ws).some((t) => t.turnId === 'turn_old_multi'),
      false,
      'turn_old_multi must not remain selectable in listTurnCheckpoints'
    );
    for (const oldCp of t1Cps) {
      assert.equal(fs.existsSync(path.join(cpDir, `${oldCp.id}.bak`)), false, `Evicted backup ${oldCp.id}.bak must be unlinked`);
    }

    // Calling rollbackTurn on evicted turn must fail cleanly and NOT restore a.mjs to mid-turn state
    const rbEvicted = rollbackTurn('turn_old_multi', ws, { lang: 'en' });
    assert.equal(rbEvicted.ok, false);
    assert.equal(fs.readFileSync(fileA, 'utf8'), 'export const a = "post-turn-final";\n');

    // Part B: Global cap (300) across multiple workspaces (<60 per workspace)
    const wsOld = makeTempDir('amr-aud224-g0-');
    const gFile = path.join(wsOld, 'g.mjs');
    fs.writeFileSync(gFile, 'v0\n', 'utf8');
    const globalOldCps = [];
    for (let k = 0; k < 4; k++) {
      fs.writeFileSync(gFile, `v${k}_${'x'.repeat(k)}\n`, 'utf8');
      globalOldCps.push(
        createShadowCheckpoint({ filePath: gFile, workspaceRoot: wsOld, turnId: 'turn_global_multi', stepIdx: k })
      );
    }

    // Seed 297 newer checkpoints across 6 distinct workspaces (<60 each so per-workspace cap never triggers),
    // leaving turn_global_multi (4 cps) straddling global index 300 when 1 more checkpoint is created (298 + 4 = 302)
    const indexPath = path.join(cpDir, 'index.json');
    const seededNewer = [];
    for (let w = 0; w < 6; w++) {
      const otherWs = makeTempDir(`amr-aud224-g${w + 1}-`);
      const otherFile = path.join(otherWs, 'item.mjs');
      const countForWs = w < 5 ? 50 : 47;
      for (let i = 0; i < countForWs; i++) {
        seededNewer.push({
          id: `chk_seed_w${w}_${i}`,
          filePath: otherFile,
          fileName: 'item.mjs',
          workspaceRoot: otherWs,
          timestamp: new Date().toISOString(),
          conversationId: '',
          toolName: 'edit_file',
          stepIdx: i,
          turnId: `g_w${w}_t${i}`,
          turnLabel: '',
          existed: true,
          backedUp: false,
          sizeBytes: 10,
          mtimeMs: 1,
          beforeLines: 1,
          beforePreview: '',
          restored: false,
        });
      }
    }
    // Keep newest -> oldest order: seededNewer first, then the 4 globalOldCps (newest -> oldest)
    fs.writeFileSync(indexPath, JSON.stringify([...seededNewer, ...globalOldCps.slice().reverse()], null, 2), 'utf8');

    const triggerWs = makeTempDir('amr-aud224-gtrigger-');
    const triggerFile = path.join(triggerWs, 'trigger.mjs');
    fs.writeFileSync(triggerFile, 'export const trigger = 1;\n', 'utf8');
    createShadowCheckpoint({ filePath: triggerFile, workspaceRoot: triggerWs, turnId: 'g_trigger_turn', stepIdx: 1 });

    const indexAfterGlobal = JSON.parse(fs.readFileSync(indexPath, 'utf8'));
    assert.ok(indexAfterGlobal.length <= 300, `Global index must stay <= 300, got ${indexAfterGlobal.length}`);
    assert.equal(
      indexAfterGlobal.filter((c) => c.turnId === 'turn_global_multi').length,
      0,
      'No partial checkpoints from turn_global_multi may remain after global cap eviction'
    );
    for (const oldCp of globalOldCps) {
      assert.equal(fs.existsSync(path.join(cpDir, `${oldCp.id}.bak`)), false, `Global evicted backup ${oldCp.id}.bak must be unlinked`);
    }
  });
});

test('AUD-225: getTurnDiffSummary reports unchanged when a newly created file no longer exists', () => {
  withIsolatedCacheDir(() => {
    const ws = makeTempDir('amr-aud225-ws-');
    const newFile = path.join(ws, 'ephemeral-new.mjs');

    // File does not exist before turn
    const cp = createShadowCheckpoint({
      filePath: newFile,
      workspaceRoot: ws,
      toolName: 'write_file',
      turnId: 'turn_aud225_aborted',
      turnLabel: 'Create ephemeral file',
    });
    assert.ok(cp && cp.id);
    assert.equal(cp.existed, false);

    // Case 1: Aborted write — file never created (still absent)
    const diffBeforeWrite = getTurnDiffSummary('turn_aud225_aborted', ws, { lang: 'en' });
    assert.equal(diffBeforeWrite.ok, true);
    assert.equal(diffBeforeWrite.files.length, 1);
    assert.equal(diffBeforeWrite.files[0].status, 'unchanged');
    assert.equal(diffBeforeWrite.files[0].addedLines, 0);
    assert.equal(diffBeforeWrite.files[0].removedLines, 0);

    // Case 2: Created and then rolled back via rollbackTurn
    fs.writeFileSync(newFile, 'export const temp = 1;\n', 'utf8');
    const diffCreated = getTurnDiffSummary('turn_aud225_aborted', ws, { lang: 'en' });
    assert.equal(diffCreated.files[0].status, 'created');

    const rb = rollbackTurn('turn_aud225_aborted', ws, { lang: 'en' });
    assert.equal(rb.ok, true);
    assert.equal(fs.existsSync(newFile), false);

    const diffAfterRollback = getTurnDiffSummary('turn_aud225_aborted', ws, { lang: 'en' });
    assert.equal(diffAfterRollback.ok, true);
    assert.equal(diffAfterRollback.files[0].status, 'unchanged');
    assert.equal(diffAfterRollback.files[0].addedLines, 0);
    assert.equal(diffAfterRollback.files[0].removedLines, 0);
  });
});

test('AUD-226: listTurnCheckpoints counts distinct same-basename files and backfills explicit turnLabel from earlier checkpoints', () => {
  withIsolatedCacheDir(() => {
    const ws = makeTempDir('amr-aud226-ws-');
    const dirA = path.join(ws, 'src', 'a');
    const dirB = path.join(ws, 'src', 'b');
    fs.mkdirSync(dirA, { recursive: true });
    fs.mkdirSync(dirB, { recursive: true });
    const fileA = path.join(dirA, 'index.mjs');
    const fileB = path.join(dirB, 'index.mjs');

    fs.writeFileSync(fileA, 'export const mod = "a0";\n', 'utf8');
    fs.writeFileSync(fileB, 'export const mod = "b0";\n', 'utf8');

    const turnId = 'turn_aud226_same_base';
    // Step 1 (earlier): has explicit turnLabel
    createShadowCheckpoint({
      filePath: fileA,
      workspaceRoot: ws,
      turnId,
      turnLabel: 'Refactor dual index modules',
      stepIdx: 1,
    });
    fs.writeFileSync(fileA, 'export const mod = "a1";\n', 'utf8');

    // Step 2: second edit to same fileA (must NOT double-count fileA)
    createShadowCheckpoint({
      filePath: fileA,
      workspaceRoot: ws,
      turnId,
      turnLabel: '',
      stepIdx: 2,
    });
    fs.writeFileSync(fileA, 'export const mod = "a2";\n', 'utf8');

    // Step 3 (newest): different file with identical basename index.mjs, missing turnLabel
    createShadowCheckpoint({
      filePath: fileB,
      workspaceRoot: ws,
      turnId,
      turnLabel: '',
      stepIdx: 3,
    });
    fs.writeFileSync(fileB, 'export const mod = "b1";\n', 'utf8');

    const turns = listTurnCheckpoints(10, ws);
    const turn = turns.find((t) => t.turnId === turnId);
    assert.ok(turn, 'Turn must appear in listTurnCheckpoints');
    assert.equal(turn.filesCount, 2, 'Distinct same-basename files must both be counted');
    assert.equal(turn.files.length, 2, 'files array length must match filesCount');
    assert.equal(turn.editsCount, 3, 'editsCount must reflect all 3 checkpoints');
    assert.equal(turn.turnLabel, 'Refactor dual index modules', 'Explicit turnLabel from earlier checkpoint must backfill fallback');
    assert.equal(turn.turnLabelEn, 'Refactor dual index modules', 'Explicit turnLabelEn must also backfill fallback');
  });
});

test('AUD-227: null opts and unwritable cache dir return { ok: false, error } without throwing, and index write failure cleans orphan .bak', () => {
  // Part A: null opts in rollbackCheckpoint
  withIsolatedCacheDir(() => {
    const ws = makeTempDir('amr-aud227-opts-');
    const target = path.join(ws, 'sample.mjs');
    fs.writeFileSync(target, 'export const v = 1;\n', 'utf8');
    createShadowCheckpoint({ filePath: target, workspaceRoot: ws, turnId: 'turn-opts' });
    fs.writeFileSync(target, 'export const v = 2;\n', 'utf8');

    const rbOk = rollbackCheckpoint('latest', ws, null);
    assert.equal(rbOk.ok, true, 'rollbackCheckpoint with null opts must not throw TypeError');
    assert.equal(fs.readFileSync(target, 'utf8'), 'export const v = 1;\n');

    const rbMissing = rollbackCheckpoint('chk_nonexistent_id', ws, null);
    assert.equal(rbMissing.ok, false);
    assert.ok(String(rbMissing.error || '').length > 0);
  });

  // Part B: unwritable TUNNEL_CACHE_DIR (path collides with a regular file so mkdirSync fails)
  const prevCache = process.env.TUNNEL_CACHE_DIR;
  const blockRoot = makeTempDir('amr-aud227-block-');
  const blockingFile = path.join(blockRoot, 'not-a-directory');
  fs.writeFileSync(blockingFile, 'blocker', 'utf8');
  process.env.TUNNEL_CACHE_DIR = blockingFile;
  try {
    const rbCp = rollbackCheckpoint('latest', blockRoot, { lang: 'en' });
    assert.equal(rbCp.ok, false, 'rollbackCheckpoint must return { ok: false } when ensureStorage fails');
    assert.ok(String(rbCp.error || '').length > 0);

    const rbTurn = rollbackTurn('latest', blockRoot, { lang: 'en' });
    assert.equal(rbTurn.ok, false, 'rollbackTurn must return { ok: false } when ensureStorage fails');
    assert.ok(String(rbTurn.error || '').length > 0);
  } finally {
    if (prevCache === undefined) delete process.env.TUNNEL_CACHE_DIR;
    else process.env.TUNNEL_CACHE_DIR = prevCache;
  }

  // Part C: index write failure in createShadowCheckpoint must unlink newly created orphan .bak
  withIsolatedCacheDir((tmpCache) => {
    const ws = makeTempDir('amr-aud227-bak-');
    const target = path.join(ws, 'orphan-check.mjs');
    fs.writeFileSync(target, 'export const stable = true;\n', 'utf8');

    const cpDir = path.join(tmpCache, 'shadow-checkpoints');
    fs.mkdirSync(cpDir, { recursive: true });
    const indexFile = path.join(cpDir, 'index.json');
    fs.writeFileSync(indexFile, '[]', 'utf8');

    // Make index.json read-only (on Windows, renameSync onto read-only target fails with EPERM)
    // On POSIX, fallback to verifying only when atomicWriteJsonSync actually throws
    fs.chmodSync(indexFile, 0o444);
    try {
      let threw = false;
      try {
        createShadowCheckpoint({ filePath: target, workspaceRoot: ws, turnId: 'turn-orphan' });
      } catch {
        threw = true;
      }
      if (threw) {
        const leftoverBaks = fs.readdirSync(cpDir).filter((f) => f.endsWith('.bak'));
        assert.deepEqual(leftoverBaks, [], 'Newly created .bak must be unlinked when atomicWriteJsonSync throws');
      } else if (process.platform === 'win32') {
        assert.fail('Expected createShadowCheckpoint to throw when index.json is read-only on win32');
      }
    } finally {
      try { fs.chmodSync(indexFile, 0o666); } catch {}
    }
  });
});
