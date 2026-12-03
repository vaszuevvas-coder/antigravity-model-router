import { makeTempDir, registerSuiteLifecycle, SUITE_CACHE_DIR } from './helpers/router-test-env.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import {
  checkAndRecordRead,
  markFileEditedForDelta,
  resetReadDedupState,
} from '../core/read-dedup.mjs';

registerSuiteLifecycle(test);

function makeNumberedLines(count, padWidth = 90, tag = 'v1') {
  const lines = [];
  for (let i = 1; i <= count; i++) {
    const prefix = `export const line_${String(i).padStart(4, '0')} = "${tag}_${i}_`;
    const filler = 'x'.repeat(Math.max(10, padWidth - prefix.length));
    lines.push(`${prefix}${filler}";`);
  }
  return lines.join('\n');
}

function setFileMtimeMs(filePath, ms) {
  const sec = ms / 1000;
  fs.utimesSync(filePath, sec, sec);
}

test('AUD-343: timestamp-less and timestamp-field compaction boundaries do not fall back to advancing stat.mtimeMs', () => {
  resetReadDedupState();
  const dir = makeTempDir('amr-w08-343-');
  const targetFile = path.join(dir, 'sample.mjs');
  const v1 = makeNumberedLines(200, 95, 'v1');
  fs.writeFileSync(targetFile, v1, 'utf8');

  // Case A: CHECKPOINT using `timestamp` (ISO string and numeric epoch ms) instead of `created_at`
  const baseNow = Date.now();
  for (const [label, boundaryStep] of [
    ['iso-timestamp', { type: 'CHECKPOINT', timestamp: new Date(baseNow - 5000).toISOString(), content: '# Resuming from a compaction\nSummary' }],
    ['epoch-timestamp', { type: 'CHECKPOINT', timestamp: baseNow - 5000, content: '# Resuming from a compaction\nSummary' }],
    ['epoch-created_at', { type: 'SYSTEM_MESSAGE', created_at: baseNow - 5000, content: '<CONTEXT_SUMMARY>\nSummary' }],
  ]) {
    const trPath = path.join(dir, `tr-${label}.jsonl`);
    const cid = `w08-343-${label}`;
    fs.writeFileSync(trPath, JSON.stringify(boundaryStep) + '\n', 'utf8');

    const r1 = checkAndRecordRead({
      filePath: targetFile,
      startLine: 1,
      endLine: 200,
      conversationId: cid,
      stepIdx: 1,
      transcriptPath: trPath,
      nowMs: baseNow,
    });
    assert.equal(r1.allow, true, `${label}: first read must be allowed`);

    // Subsequent transcript step updates file mtime AFTER r1
    fs.appendFileSync(trPath, JSON.stringify({ type: 'PLANNER_RESPONSE', content: 'next turn' }) + '\n', 'utf8');
    setFileMtimeMs(trPath, baseNow + 2500);

    const r2 = checkAndRecordRead({
      filePath: targetFile,
      startLine: 1,
      endLine: 200,
      conversationId: cid,
      stepIdx: 2,
      transcriptPath: trPath,
      nowMs: baseNow + 3000,
    });
    assert.equal(r2.allow, false, `${label}: re-read must be deduped, not reset by stat.mtimeMs`);
    assert.equal(r2.duplicate, true, `${label}: expected duplicate=true`);
  }

  // Case B: Timestamp-less CHECKPOINT followed by subsequent untimestamped transcript steps updating stat.mtimeMs
  {
    const trNoTs = path.join(dir, 'tr-no-ts.jsonl');
    const cid = 'w08-343-no-ts';
    const fileB = path.join(dir, 'sample-b.mjs');
    fs.writeFileSync(fileB, v1, 'utf8');

    // Step 0: pre-compaction read at baseNow - 8000
    fs.writeFileSync(trNoTs, JSON.stringify({ type: 'USER_INPUT', content: 'init' }) + '\n', 'utf8');
    const preRead = checkAndRecordRead({
      filePath: fileB,
      startLine: 1,
      endLine: 200,
      conversationId: cid,
      stepIdx: 1,
      transcriptPath: trNoTs,
      nowMs: baseNow - 8000,
    });
    assert.equal(preRead.allow, true);

    // Step 1: timestamp-less CHECKPOINT is the latest line -> must invalidate pre-compaction read using mtimeMs
    fs.appendFileSync(trNoTs, JSON.stringify({ type: 'CHECKPOINT', content: '# Resuming from a compaction\nNo ts' }) + '\n', 'utf8');
    setFileMtimeMs(trNoTs, baseNow - 4000);

    const postCpRead = checkAndRecordRead({
      filePath: fileB,
      startLine: 1,
      endLine: 200,
      conversationId: cid,
      stepIdx: 2,
      transcriptPath: trNoTs,
      nowMs: baseNow,
    });
    assert.equal(postCpRead.allow, true, 'First read after timestamp-less CHECKPOINT must be allowed');
    assert.equal(postCpRead.duplicate, false);

    // Step 2: subsequent planner step appended (advancing stat.mtimeMs to baseNow + 2500)
    fs.appendFileSync(trNoTs, JSON.stringify({ type: 'PLANNER_RESPONSE', content: 'working' }) + '\n', 'utf8');
    setFileMtimeMs(trNoTs, baseNow + 2500);

    // Step 3: re-read at baseNow + 3000 MUST still trigger Read-Once Guard (not disabled by stat.mtimeMs)
    const dupAfterStep = checkAndRecordRead({
      filePath: fileB,
      startLine: 1,
      endLine: 200,
      conversationId: cid,
      stepIdx: 3,
      transcriptPath: trNoTs,
      nowMs: baseNow + 3000,
    });
    assert.equal(dupAfterStep.allow, false, 'Read-Once Guard must stay active after subsequent lines follow timestamp-less CHECKPOINT');
    assert.equal(dupAfterStep.duplicate, true);

    // Step 4: edit 1 line and append another step advancing stat.mtimeMs -> Myers Delta MUST still trigger
    const v2 = v1.replace('"v1_50_', '"v2_50_');
    fs.writeFileSync(fileB, v2, 'utf8');
    markFileEditedForDelta(fileB);
    fs.appendFileSync(trNoTs, JSON.stringify({ type: 'TOOL_RESULT', content: 'edited' }) + '\n', 'utf8');
    setFileMtimeMs(trNoTs, baseNow + 4500);

    const deltaAfterStep = checkAndRecordRead({
      filePath: fileB,
      startLine: 1,
      endLine: 200,
      conversationId: cid,
      stepIdx: 4,
      transcriptPath: trNoTs,
      nowMs: baseNow + 5000,
    });
    assert.equal(deltaAfterStep.allow, false, 'Myers Delta must stay active after subsequent lines follow timestamp-less CHECKPOINT');
    assert.equal(deltaAfterStep.deltaCompressed, true);
    assert.ok(deltaAfterStep.reason.includes('v2_50_'));
  }

  // Case C: Timestamp-less CHECKPOINT followed by a timestamped line at T+1000, then reads at T+2000, then newer line at T+4000
  {
    const trInferred = path.join(dir, 'tr-inferred.jsonl');
    const cid = 'w08-343-inferred';
    const fileC = path.join(dir, 'sample-c.mjs');
    fs.writeFileSync(fileC, v1, 'utf8');

    // Read BEFORE compaction at baseNow - 5000
    fs.writeFileSync(trInferred, JSON.stringify({ type: 'USER_INPUT', created_at: new Date(baseNow - 6000).toISOString(), content: 'hi' }) + '\n', 'utf8');
    const preRead = checkAndRecordRead({
      filePath: fileC,
      startLine: 1,
      endLine: 200,
      conversationId: cid,
      stepIdx: 1,
      transcriptPath: trInferred,
      nowMs: baseNow - 5000,
    });
    assert.equal(preRead.allow, true);

    // Append timestamp-less CHECKPOINT + timestamped next line at baseNow + 1000
    fs.appendFileSync(
      trInferred,
      [
        JSON.stringify({ type: 'CHECKPOINT', content: '# Resuming from a compaction\nNo ts' }),
        JSON.stringify({ type: 'USER_INPUT', timestamp: baseNow + 1000, content: 'continue' }),
      ].join('\n') + '\n',
      'utf8'
    );
    setFileMtimeMs(trInferred, baseNow + 1000);

    // Read at baseNow + 2000: pre-compaction entry (baseNow - 5000 <= baseNow + 1000) MUST be invalidated
    const postRead = checkAndRecordRead({
      filePath: fileC,
      startLine: 1,
      endLine: 200,
      conversationId: cid,
      stepIdx: 2,
      transcriptPath: trInferred,
      nowMs: baseNow + 2000,
    });
    assert.equal(postRead.allow, true);
    assert.equal(postRead.duplicate, false);

    // Append newer line at baseNow + 4000 -> inferred boundary ts must remain anchored at baseNow + 1000 (not 4000)
    fs.appendFileSync(
      trInferred,
      JSON.stringify({ type: 'PLANNER_RESPONSE', timestamp: baseNow + 4000, content: 'step 3' }) + '\n',
      'utf8'
    );
    setFileMtimeMs(trInferred, baseNow + 4000);

    const dupRead = checkAndRecordRead({
      filePath: fileC,
      startLine: 1,
      endLine: 200,
      conversationId: cid,
      stepIdx: 3,
      transcriptPath: trInferred,
      nowMs: baseNow + 5000,
    });
    assert.equal(dupRead.allow, false, 'Inferred boundary ts must stay anchored to first timestamped post-boundary line');
    assert.equal(dupRead.duplicate, true);
  }
});

test('AUD-342: meta fast-path does not bypass 46KB IDE cap on stale, post-compaction, or blockedOnce entries', () => {
  resetReadDedupState();
  const dir = makeTempDir('amr-w08-342-');
  const bigFile = path.join(dir, 'large-80kb.mjs');
  // 800 lines * ~100B/line ~= 80KB (> 46,080B IDE_MAX_READ_BYTES)
  const content = makeNumberedLines(800, 100, 'big');
  fs.writeFileSync(bigFile, content, 'utf8');
  const stat = fs.statSync(bigFile);
  assert.ok(stat.size > 75000, `Expected >75KB fixture, got ${stat.size}B`);

  // Helper to seed ranges=[[1, 800]] via two byte-capped reads (L1-460, then L461-800)
  function seedMergedFullRange(cid, t0, transcriptPath = '') {
    const first = checkAndRecordRead({
      filePath: bigFile,
      startLine: 1,
      endLine: 460,
      conversationId: cid,
      stepIdx: 1,
      transcriptPath,
      nowMs: t0,
    });
    assert.equal(first.allow, true);

    // Find actual end recorded after first read (<= 460)
    const state1 = JSON.parse(fs.readFileSync(path.join(SUITE_CACHE_DIR, 'read-dedup-state.json'), 'utf8'));
    const entry1 = state1.entries.find((e) => e.convoKey === cid);
    assert.ok(entry1, 'Entry must exist after first read');
    const firstEnd = entry1.ranges[0][1];
    assert.ok(firstEnd < 500, `First byte-capped read must stop before L500, got L${firstEnd}`);

    const second = checkAndRecordRead({
      filePath: bigFile,
      startLine: firstEnd + 1,
      endLine: 800,
      conversationId: cid,
      stepIdx: 2,
      transcriptPath,
      nowMs: t0 + 100,
    });
    assert.equal(second.allow, true);

    const state2 = JSON.parse(fs.readFileSync(path.join(SUITE_CACHE_DIR, 'read-dedup-state.json'), 'utf8'));
    const entry2 = state2.entries.find((e) => e.convoKey === cid);
    assert.deepEqual(entry2.ranges, [[1, 800]], 'Two contiguous slices must merge to [[1, 800]]');
    return firstEnd;
  }

  const t0 = Date.now();

  // Sub-case 1: Post-compaction reset via CHECKPOINT
  {
    const cid = 'w08-342-compaction';
    const trPath = path.join(dir, 'tr-compaction.jsonl');
    fs.writeFileSync(trPath, JSON.stringify({ type: 'USER_INPUT', created_at: new Date(t0 - 1000).toISOString(), content: 'start' }) + '\n', 'utf8');
    const firstCapEnd = seedMergedFullRange(cid, t0, trPath);

    // Append CHECKPOINT AFTER t0 + 100
    fs.appendFileSync(
      trPath,
      JSON.stringify({ type: 'CHECKPOINT', created_at: new Date(t0 + 1000).toISOString(), content: '# Resuming from a compaction\nSummary' }) + '\n',
      'utf8'
    );

    // Agent requests L1-L700 (70KB); IDE truncates at ~46KB (firstCapEnd)
    const reRead = checkAndRecordRead({
      filePath: bigFile,
      startLine: 1,
      endLine: 700,
      conversationId: cid,
      stepIdx: 3,
      transcriptPath: trPath,
      nowMs: t0 + 2000,
    });
    assert.equal(reRead.allow, true);
    assert.equal(reRead.duplicate, false);

    // Continuation read for lines beyond IDE 46KB truncation MUST NOT be falsely blocked!
    const contRead = checkAndRecordRead({
      filePath: bigFile,
      startLine: firstCapEnd + 1,
      endLine: 700,
      conversationId: cid,
      stepIdx: 4,
      transcriptPath: trPath,
      nowMs: t0 + 2500,
    });
    assert.equal(contRead.allow, true, 'Post-compaction continuation beyond 46KB cap must NOT be falsely blocked');
    assert.equal(contRead.duplicate, false);
  }

  // Sub-case 2: Expired activeWindowMs (within 6h TTL, >3m legacy default window)
  {
    const cid = 'w08-342-expired-window';
    const firstCapEnd = seedMergedFullRange(cid, t0);

    // 10 minutes later (activeWindowMs=3m expired, still within 6h TTL)
    const tExpired = t0 + 10 * 60 * 1000;
    const reRead = checkAndRecordRead({
      filePath: bigFile,
      startLine: 1,
      endLine: 700,
      conversationId: cid,
      stepIdx: 3,
      nowMs: tExpired,
    });
    assert.equal(reRead.allow, true);

    const contRead = checkAndRecordRead({
      filePath: bigFile,
      startLine: firstCapEnd + 1,
      endLine: 700,
      conversationId: cid,
      stepIdx: 4,
      nowMs: tExpired + 500,
    });
    assert.equal(contRead.allow, true, 'Expired-window continuation beyond 46KB cap must NOT be falsely blocked');
    assert.equal(contRead.duplicate, false);
  }

  // Sub-case 3: Expired maxStepGap
  {
    const cid = 'w08-342-step-gap';
    const firstCapEnd = seedMergedFullRange(cid, t0);

    // Step 30 exceeds default maxStepGap (18)
    const reRead = checkAndRecordRead({
      filePath: bigFile,
      startLine: 1,
      endLine: 700,
      conversationId: cid,
      stepIdx: 30,
      nowMs: t0 + 1000,
    });
    assert.equal(reRead.allow, true);

    const contRead = checkAndRecordRead({
      filePath: bigFile,
      startLine: firstCapEnd + 1,
      endLine: 700,
      conversationId: cid,
      stepIdx: 31,
      nowMs: t0 + 1500,
    });
    assert.equal(contRead.allow, true, 'Step-gap continuation beyond 46KB cap must NOT be falsely blocked');
    assert.equal(contRead.duplicate, false);
  }

  // Sub-case 4: blockedOnce=true zero-deadlock retry on L1-L700 must still apply 46KB cap before persisting
  {
    const cid = 'w08-342-blocked-once';
    const firstCapEnd = seedMergedFullRange(cid, t0);

    // Fresh duplicate on L1-L700 -> blocked once (sets blockedOnce=true)
    const dupBlock = checkAndRecordRead({
      filePath: bigFile,
      startLine: 1,
      endLine: 700,
      conversationId: cid,
      stepIdx: 3,
      nowMs: t0 + 1000,
    });
    assert.equal(dupBlock.allow, false);
    assert.equal(dupBlock.duplicate, true);

    // Zero-deadlock retry on L1-L700 -> allowed, IDE truncates at firstCapEnd
    const retryRead = checkAndRecordRead({
      filePath: bigFile,
      startLine: 1,
      endLine: 700,
      conversationId: cid,
      stepIdx: 4,
      nowMs: t0 + 1500,
    });
    assert.equal(retryRead.allow, true);

    // Continuation beyond firstCapEnd MUST NOT be falsely blocked!
    const contRead = checkAndRecordRead({
      filePath: bigFile,
      startLine: firstCapEnd + 1,
      endLine: 700,
      conversationId: cid,
      stepIdx: 5,
      nowMs: t0 + 2000,
    });
    assert.equal(contRead.allow, true, 'Post-blockedOnce continuation beyond 46KB cap must NOT be falsely blocked');
    assert.equal(contRead.duplicate, false);
  }
});

test('AUD-341: partial-range Myers Delta stores only diffed range under new SHA-1 so un-diffed edits are never hidden', () => {
  resetReadDedupState();
  const dir = makeTempDir('amr-w08-341-');
  const t0 = Date.now();

  // Sub-case 1: V1 read L1-200 -> V2 edits L180 -> partial delta L1-100 -> V3 edits L20 -> read L101-200 MUST allow full read
  {
    const fileA = path.join(dir, 'partial-delta-v3.mjs');
    const cid = 'w08-341-v3';
    const v1 = makeNumberedLines(200, 90, 'v1');
    fs.writeFileSync(fileA, v1, 'utf8');

    const r1 = checkAndRecordRead({
      filePath: fileA,
      startLine: 1,
      endLine: 200,
      conversationId: cid,
      stepIdx: 1,
      nowMs: t0,
    });
    assert.equal(r1.allow, true);

    // Edit line 180 (V2)
    const v2 = v1.replace('"v1_180_', '"V2_EDIT_180_');
    fs.writeFileSync(fileA, v2, 'utf8');
    markFileEditedForDelta(fileA);

    // Agent re-reads ONLY L1-100 -> Myers delta served for L1-100
    const r2 = checkAndRecordRead({
      filePath: fileA,
      startLine: 1,
      endLine: 100,
      conversationId: cid,
      stepIdx: 2,
      nowMs: t0 + 1000,
    });
    assert.equal(r2.allow, false);
    assert.equal(r2.deltaCompressed, true);

    // Edit line 20 (V3)
    const v3 = v2.replace('"v1_20_', '"V3_EDIT_20_');
    fs.writeFileSync(fileA, v3, 'utf8');
    markFileEditedForDelta(fileA);

    // Agent now reads L101-200 -> MUST allow full read (NOT return false "no changes in L101-200" delta hiding V2_EDIT_180!)
    const r3 = checkAndRecordRead({
      filePath: fileA,
      startLine: 101,
      endLine: 200,
      conversationId: cid,
      stepIdx: 3,
      nowMs: t0 + 2000,
    });
    assert.equal(r3.allow, true, 'Un-diffed lines 101-200 must NOT be covered by partial V1->V2 delta on L1-100');
    assert.notEqual(r3.deltaCompressed, true, 'Must not serve misleading V2->V3 delta hiding V2 line-180 edit');
    assert.equal(r3.duplicate, false);
  }

  // Sub-case 2: V1 read L1-200 -> V2 edits L180 -> partial delta L1-100 -> no-op save triggers markFileEditedForDelta -> read L101-200 MUST NOT duplicate-block
  {
    const fileB = path.join(dir, 'partial-delta-noop.mjs');
    const cid = 'w08-341-noop';
    const v1 = makeNumberedLines(200, 90, 'v1');
    fs.writeFileSync(fileB, v1, 'utf8');

    assert.equal(
      checkAndRecordRead({ filePath: fileB, startLine: 1, endLine: 200, conversationId: cid, stepIdx: 1, nowMs: t0 }).allow,
      true
    );

    const v2 = v1.replace('"v1_180_', '"V2_EDIT_180_');
    fs.writeFileSync(fileB, v2, 'utf8');
    markFileEditedForDelta(fileB);

    const partialDelta = checkAndRecordRead({
      filePath: fileB,
      startLine: 1,
      endLine: 100,
      conversationId: cid,
      stepIdx: 2,
      nowMs: t0 + 1000,
    });
    assert.equal(partialDelta.deltaCompressed, true);

    // No-op save resets blockedOnce=false on V2
    markFileEditedForDelta(fileB);

    const readTail = checkAndRecordRead({
      filePath: fileB,
      startLine: 101,
      endLine: 200,
      conversationId: cid,
      stepIdx: 3,
      nowMs: t0 + 2000,
    });
    assert.equal(readTail.allow, true, 'Un-diffed lines 101-200 must NOT be duplicate-blocked on V2');
    assert.equal(readTail.duplicate, false);
  }

  // Sub-case 3: Diffed range L1-100 IS still eligible for subsequent V2->V3 Myers Delta
  {
    const fileC = path.join(dir, 'partial-delta-head-v3.mjs');
    const cid = 'w08-341-head-v3';
    const v1 = makeNumberedLines(200, 90, 'v1');
    fs.writeFileSync(fileC, v1, 'utf8');

    assert.equal(
      checkAndRecordRead({ filePath: fileC, startLine: 1, endLine: 200, conversationId: cid, stepIdx: 1, nowMs: t0 }).allow,
      true
    );

    const v2 = v1.replace('"v1_180_', '"V2_EDIT_180_');
    fs.writeFileSync(fileC, v2, 'utf8');
    markFileEditedForDelta(fileC);

    const r2 = checkAndRecordRead({
      filePath: fileC,
      startLine: 1,
      endLine: 100,
      conversationId: cid,
      stepIdx: 2,
      nowMs: t0 + 1000,
    });
    assert.equal(r2.deltaCompressed, true);

    const v3 = v2.replace('"v1_20_', '"V3_EDIT_20_');
    fs.writeFileSync(fileC, v3, 'utf8');
    markFileEditedForDelta(fileC);

    const r3 = checkAndRecordRead({
      filePath: fileC,
      startLine: 1,
      endLine: 100,
      conversationId: cid,
      stepIdx: 3,
      nowMs: t0 + 2000,
    });
    assert.equal(r3.allow, false, 'Previously diffed range L1-100 must still serve V2->V3 Myers Delta');
    assert.equal(r3.deltaCompressed, true);
    assert.ok(r3.reason.includes('V3_EDIT_20_'));
  }
});
