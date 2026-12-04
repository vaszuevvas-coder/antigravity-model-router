import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { makeTempDir, registerSuiteLifecycle } from './helpers/router-test-env.mjs';
import {
  EpisodicRepairIndex,
  ObservationWindowMemoizer,
  SharedRamArena,
  orderSlicesPrefixStable,
} from '../core/ram-sota-arena.mjs';
import {
  listReusableBlocks,
  readOpenSpecDelta,
  saveReusableBlock,
  upsertOpenSpecDelta,
} from '../core/reusable-blocks-specs.mjs';

registerSuiteLifecycle(test);

test('AUD-511: SharedRamArena backs 0-byte files with shared 0-byte buffer without slab allocation, leaks, or cross-file slab aliasing', () => {
  const arena = new SharedRamArena({ slabSizeBytes: 4096 });

  const empty1 = arena.writeBuffer('pkg/__init__.py', Buffer.alloc(0));
  assert.equal(empty1.byteLength, 0);
  assert.equal(empty1.byteOffset, 0);
  assert.equal(empty1.slabIndex, -1);
  assert.equal(empty1.sab.byteLength, 0);
  assert.equal(arena.readArenaUtf8(empty1), '');
  assert.equal(Buffer.from(empty1.sab, empty1.byteOffset, empty1.byteLength).byteLength, 0);
  assert.equal(arena.getStats().slabCount, 0);
  assert.equal(arena.getStats().allocatedBytes, 0);

  // Mix non-empty file with 0-byte files, free non-empty file, allocate a new slab in slot 0,
  // then free the 0-byte file and verify it does NOT corrupt or null out the new slab.
  const nonEmpty1 = arena.writeBuffer('src/a.mjs', Buffer.from('export const a = 1;\n', 'utf8'));
  const empty2 = arena.writeBuffer('pkg/empty2.py', '');
  assert.equal(nonEmpty1.slabIndex, 0);
  assert.equal(empty2.slabIndex, -1);
  assert.equal(arena.getStats().slabCount, 1);

  assert.equal(arena.freeFile('src/a.mjs'), true);
  assert.equal(arena.getStats().slabCount, 0);

  // New file reuses slab slot 0
  const freshText = 'export const fresh = 42;\n';
  const freshDesc = arena.writeBuffer('src/fresh.mjs', Buffer.from(freshText, 'utf8'));
  assert.equal(freshDesc.slabIndex, 0);

  // Freeing or overwriting 0-byte files must never touch slab 0
  assert.equal(arena.freeFile('pkg/__init__.py'), true);
  assert.equal(arena.freeFile('pkg/empty2.py'), true);
  assert.ok(arena.slabs[0], 'Slab 0 must remain intact after freeing 0-byte files');
  assert.equal(arena.readArenaUtf8(arena.files.get('src/fresh.mjs')), freshText);

  // Overwriting non-empty file -> 0-byte -> non-empty must leave clean accounting
  const overwrittenEmpty = arena.writeBuffer('src/fresh.mjs', Buffer.alloc(0));
  assert.equal(overwrittenEmpty.slabIndex, -1);
  assert.equal(arena.getStats().slabCount, 0);
  assert.equal(arena.getStats().usedBytes, 0);

  const restoredText = 'export const restored = true;\n';
  const restoredDesc = arena.writeBuffer('src/fresh.mjs', Buffer.from(restoredText, 'utf8'));
  assert.equal(restoredDesc.slabIndex, 0);
  assert.equal(arena.readArenaUtf8(restoredDesc), restoredText);
});

test('AUD-513: ObservationWindowMemoizer.invalidateFile invalidates relative targetKey and fileDeps from absolute paths without false positives', () => {
  const memo = new ObservationWindowMemoizer();

  memo.recordMemo({
    convoId: 'c1',
    epoch: 0,
    toolName: 'ram_slice',
    targetKey: 'core/Engine.mjs:1-80',
    contentSha1: 'sha-engine',
    charLen: 1200,
    stepIdx: 1,
    fileDeps: ['core/Helper.mjs'],
  });
  memo.recordMemo({
    convoId: 'c1',
    epoch: 0,
    toolName: 'ram_slice',
    targetKey: 'core/Other.mjs#L12',
    contentSha1: 'sha-other',
    charLen: 900,
    stepIdx: 2,
    fileDeps: ['core/Helper.mjs'],
  });
  memo.recordMemo({
    convoId: 'c1',
    epoch: 0,
    toolName: 'ram_slice',
    targetKey: 'C:/other-repo/core/Engine.mjs:1-80',
    contentSha1: 'sha-foreign-abs',
    charLen: 800,
    stepIdx: 3,
  });
  memo.recordMemo({
    convoId: 'c1',
    epoch: 0,
    toolName: 'ram_slice',
    targetKey: 'core/Unrelated.mjs:1-20',
    contentSha1: 'sha-unrelated',
    charLen: 500,
    stepIdx: 4,
  });

  // Absolute Windows path must invalidate relative targetKey 'core/Engine.mjs:1-80'
  // without invalidating a different absolute root 'C:/other-repo/core/Engine.mjs:1-80'
  const removedEngine = memo.invalidateFile('C:\\repo\\core\\Engine.mjs');
  assert.equal(removedEngine, 1, 'Absolute path must invalidate matching relative targetKey only');

  // Segment boundary check: '/repo/mycore/Other.mjs' must NOT match 'core/Other.mjs'
  assert.equal(memo.invalidateFile('/repo/mycore/Other.mjs'), 0);

  // Absolute POSIX path must invalidate relative fileDeps 'core/Helper.mjs' (hits core/Other.mjs#L12)
  const removedHelper = memo.invalidateFile('/repo/core/Helper.mjs');
  assert.equal(removedHelper, 1, 'Absolute POSIX path must invalidate entry via relative fileDeps');

  // Foreign absolute entry and unrelated entry must still be present
  assert.equal(memo.getStats().entries, 2);
});

test('AUD-512: EpisodicRepairIndex.recallFacts avoids self-concatenation on empty-normalizing wsPath and deduplicates across exact and generic buckets', () => {
  const repair = new EpisodicRepairIndex();
  const sharedFact = 'TypeError in parseInvoiceHeader at core/invoiceParser.mjs fixed by guarding null payload.';
  const secondFact = 'Decision: parseInvoiceHeader in core/invoiceParser.mjs must keep strict UTF-8 decoding.';

  // Archive into generic bucket (wsPath: '')
  repair.archiveFacts({
    convoId: 'conv-dedup',
    wsPath: '',
    rawText: sharedFact,
  });

  // Recall with truthy wsPath values that normalize to empty must not duplicate the bucket
  for (const trickyWs of ['/', '\\', './', '   ']) {
    const res = repair.recallFacts({
      convoId: 'conv-dedup',
      wsPath: trickyWs,
      query: 'parseInvoiceHeader TypeError core/invoiceParser.mjs',
      topK: 5,
    });
    assert.equal(res.recalled.length, 1, `wsPath=${JSON.stringify(trickyWs)} must not duplicate generic bucket`);
    assert.equal(res.recalled[0].text, sharedFact);
  }

  // Archive same fact + second fact into workspace-specific bucket and verify deduplication
  repair.archiveFacts({
    convoId: 'conv-dedup',
    wsPath: 'C:\\repo\\billing',
    rawText: `${sharedFact}\n${secondFact}`,
  });

  const exactItems = repair.buckets.get(repair._bucketKey('conv-dedup', 'C:\\repo\\billing'));
  const exactSharedId = exactItems.find((i) => i.text === sharedFact)?.id;
  assert.ok(exactSharedId);

  const merged = repair.recallFacts({
    convoId: 'conv-dedup',
    wsPath: 'C:\\repo\\billing',
    query: 'parseInvoiceHeader core/invoiceParser.mjs TypeError',
    topK: 5,
  });

  const texts = merged.recalled.map((r) => r.text);
  assert.equal(new Set(texts).size, texts.length, 'Recalled facts must contain no duplicate texts');
  assert.equal(merged.recalled.length, 2, 'Both unique facts should occupy topK slots without duplicate shadowing');
  const sharedRecalled = merged.recalled.find((r) => r.text === sharedFact);
  assert.equal(sharedRecalled?.id, exactSharedId, 'Deduplication should prefer the exact workspace bucket record');
});

test('AUD-514: orderSlicesPrefixStable normalizes pinnedFiles with trim/win32-case and uses deterministic code-point sorting', () => {
  const slices = [
    { file: 'ui/volatile.mjs', startLine: 1 },
    { file: 'core/zFile.mjs', startLine: 10 },
    { file: 'core/Alpha.mjs', startLine: 20 },
    { file: 'core/alpha.mjs', startLine: 5 },
    { file: '  ./core/baseHelper.mjs  ', startLine: 1 },
  ];

  // Whitespace-padded pinnedFiles & win32 case-insensitive pinned matching
  const pinnedQuery = process.platform === 'win32'
    ? ['  Core\\BaseHelper.mjs  ', 'CORE/ZFILE.MJS', '   ']
    : ['  core/baseHelper.mjs  ', 'core/zFile.mjs', '   '];

  const ordered = orderSlicesPrefixStable(slices, {
    pinnedFiles: [...pinnedQuery, 'core/Alpha.mjs', 'core/alpha.mjs'],
  });

  // All 4 pinned files must come before ui/volatile.mjs
  assert.equal(ordered[ordered.length - 1].file, 'ui/volatile.mjs');

  // Code-point sorting puts uppercase 'A' (0x41) deterministically before lowercase 'a' (0x61)
  const stableFiles = ordered.slice(0, 4).map((s) => s.file.trim().replace(/^\.\//, ''));
  assert.deepEqual(stableFiles, [
    'core/Alpha.mjs',
    'core/alpha.mjs',
    'core/baseHelper.mjs',
    'core/zFile.mjs',
  ]);
});

test('AUD-519: reusable-blocks-specs rejects Windows reserved DOS device names cleanly across OpenSpec and reusable blocks', () => {
  const tmpCache = makeTempDir('amr-w14-dos-cache-');
  const tmpWs = makeTempDir('amr-w14-dos-ws-');

  const reservedNames = [
    'CON',
    'nul',
    'Aux',
    'PRN',
    'COM1',
    'com9',
    'LPT1',
    'lpt9',
    '  ***NUL***  ',
  ];

  for (const name of reservedNames) {
    const upsertRes = upsertOpenSpecDelta({
      workspaceRoot: tmpWs,
      slug: name,
      title: 'Safe Title',
      content: 'body',
      cacheDir: tmpCache,
    });
    assert.equal(upsertRes.ok, false, `upsertOpenSpecDelta must reject reserved name ${JSON.stringify(name)}`);
    assert.equal(upsertRes.error, 'invalid_spec_slug');

    const titleFallbackRes = upsertOpenSpecDelta({
      workspaceRoot: tmpWs,
      title: name,
      content: 'body',
      cacheDir: tmpCache,
    });
    assert.equal(titleFallbackRes.ok, false, `upsertOpenSpecDelta title fallback must reject ${JSON.stringify(name)}`);
    assert.equal(titleFallbackRes.error, 'invalid_spec_slug');

    const readRes = readOpenSpecDelta({
      workspaceRoot: tmpWs,
      slug: name,
      cacheDir: tmpCache,
    });
    assert.equal(readRes.ok, false, `readOpenSpecDelta must reject reserved name ${JSON.stringify(name)}`);
    assert.equal(readRes.error, 'invalid_spec_slug');

    const blockRes = saveReusableBlock({
      workspaceRoot: tmpWs,
      name,
      command: 'node -v',
      cacheDir: tmpCache,
    });
    assert.equal(blockRes.ok, false, `saveReusableBlock must reject reserved name ${JSON.stringify(name)}`);
    assert.equal(blockRes.error, 'invalid_block_name_or_command');
  }

  // Non-reserved lookalikes must remain valid
  for (const validSlug of ['con-config', 'com10', 'nullable']) {
    const okRes = upsertOpenSpecDelta({
      workspaceRoot: tmpWs,
      slug: validSlug,
      content: `spec ${validSlug}`,
      cacheDir: tmpCache,
    });
    assert.equal(okRes.ok, true, `Non-reserved slug ${validSlug} should remain valid`);
  }
});

test('AUD-516: saveReusableBlock validates nowMs and pins the saved slug during 40-entry eviction', () => {
  const tmpCache = makeTempDir('amr-w14-block-cache-');
  const tmpWs = makeTempDir('amr-w14-block-ws-');

  // Seed 40 blocks with newer future timestamps
  const baseFuture = Date.now() + 10_000_000;
  for (let i = 1; i <= 40; i++) {
    const res = saveReusableBlock({
      workspaceRoot: tmpWs,
      name: `block-${String(i).padStart(2, '0')}`,
      command: `echo ${i}`,
      cacheDir: tmpCache,
      nowMs: baseFuture + i * 1000,
    });
    assert.equal(res.ok, true);
  }

  // Save a 41st block with a backdated nowMs; it must be pinned and NOT evicted
  const backdated = saveReusableBlock({
    workspaceRoot: tmpWs,
    name: 'pinned-backdated',
    command: 'echo pinned',
    cacheDir: tmpCache,
    nowMs: 1_000,
  });
  assert.equal(backdated.ok, true);
  assert.equal(backdated.block.updatedAt, 1_000);

  let listed = listReusableBlocks({ workspaceRoot: tmpWs, cacheDir: tmpCache });
  assert.equal(listed.length, 40);
  assert.ok(
    listed.some((b) => b.name === 'pinned-backdated'),
    'Newly saved backdated block must be pinned against 40-entry eviction'
  );
  assert.equal(
    listed.some((b) => b.name === 'block-01'),
    false,
    'Oldest non-pinned block must be evicted instead'
  );

  // Non-finite / invalid nowMs inputs must fall back to finite timestamps and persist
  for (const [idx, badNow] of [NaN, null, Infinity, -Infinity, 'bad', ''].entries()) {
    const slug = `valid-ts-${idx}`;
    const before = Date.now();
    const res = saveReusableBlock({
      workspaceRoot: tmpWs,
      name: slug,
      command: `echo ${idx}`,
      cacheDir: tmpCache,
      nowMs: badNow,
    });
    const after = Date.now();
    assert.equal(res.ok, true);
    assert.equal(typeof res.block.updatedAt, 'number');
    assert.equal(Number.isFinite(res.block.updatedAt), true);
    assert.ok(
      res.block.updatedAt >= before && res.block.updatedAt <= after,
      `Invalid nowMs=${String(badNow)} must fall back to Date.now()`
    );
  }

  listed = listReusableBlocks({ workspaceRoot: tmpWs, cacheDir: tmpCache });
  assert.equal(listed.length, 40);
  assert.ok(listed.some((b) => b.name === 'valid-ts-5'));
});

test('AUD-518: upsertOpenSpecDelta catches mkdirSync errors and rolls back mdPath on metaPath write failure', () => {
  const tmpRoot = makeTempDir('amr-w14-spec-err-');
  const tmpWs = makeTempDir('amr-w14-spec-ws-');

  // 1) mkdirSync failure when cacheDir points to an existing regular file must return { ok: false } instead of throwing
  const fileAsCacheDir = path.join(tmpRoot, 'blocker-file');
  fs.writeFileSync(fileAsCacheDir, 'not a directory', 'utf8');

  let threw = false;
  let mkdirRes = null;
  try {
    mkdirRes = upsertOpenSpecDelta({
      workspaceRoot: tmpWs,
      slug: 'cant-mkdir',
      content: 'hello',
      cacheDir: fileAsCacheDir,
    });
  } catch {
    threw = true;
  }
  assert.equal(threw, false, 'upsertOpenSpecDelta must not throw uncaught mkdirSync error');
  assert.equal(mkdirRes?.ok, false);
  assert.match(mkdirRes?.error || '', /^spec_write_error:/);

  // 2) Partial write failure on NEW spec: metaPath is an existing directory -> mdPath must be unlinked (no orphan)
  const tmpCache = makeTempDir('amr-w14-spec-rollback-');
  const seed = upsertOpenSpecDelta({
    workspaceRoot: tmpWs,
    slug: 'seed-spec',
    title: 'Seed',
    content: 'seed body',
    cacheDir: tmpCache,
  });
  assert.equal(seed.ok, true);
  const specsDir = path.dirname(seed.mdPath);

  const newMetaDir = path.join(specsDir, 'new-fail-spec.meta.json');
  const newMdPath = path.join(specsDir, 'new-fail-spec.md');
  fs.mkdirSync(newMetaDir);

  const failNewRes = upsertOpenSpecDelta({
    workspaceRoot: tmpWs,
    slug: 'new-fail-spec',
    title: 'Should Fail',
    content: 'orphan body that must be rolled back',
    cacheDir: tmpCache,
  });
  assert.equal(failNewRes.ok, false);
  assert.match(failNewRes.error, /^spec_write_error:/);
  assert.equal(fs.existsSync(newMdPath), false, 'Newly created .md must be rolled back when metaPath write fails');

  // 3) Partial write failure on EXISTING spec: metaPath write fails -> existing mdPath content must be restored
  const existingMdPath = path.join(specsDir, 'existing-fail-spec.md');
  const existingMetaDir = path.join(specsDir, 'existing-fail-spec.meta.json');
  fs.writeFileSync(existingMdPath, 'original markdown body\n', 'utf8');
  fs.mkdirSync(existingMetaDir);

  const failExistingRes = upsertOpenSpecDelta({
    workspaceRoot: tmpWs,
    slug: 'existing-fail-spec',
    title: 'Updated',
    phase: 'apply',
    content: 'mutated markdown body',
    cacheDir: tmpCache,
  });
  assert.equal(failExistingRes.ok, false);
  assert.match(failExistingRes.error, /^spec_write_error:/);
  assert.equal(
    fs.readFileSync(existingMdPath, 'utf8'),
    'original markdown body\n',
    'Existing .md must be restored to prior bytes when metaPath write fails'
  );
});
