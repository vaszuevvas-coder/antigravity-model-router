/**
 * @file wave-05-core-compactor-quota-regressions.test.mjs
 * @description Focused regression tests for wave-05-core findings in
 *   core/history-compactor.mjs (AUD-216, AUD-214, AUD-211, AUD-212, AUD-215, AUD-213)
 *   and core/quota-pacer.mjs (AUD-219, AUD-218).
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import {
  analyzeAgentDietTrajectoryWaste,
  buildCompactionDigest,
  checkHistoryCompaction,
  enrichCompactionDigestWithGpu,
  fastPeekTranscriptTail,
  postCompactionArchiveBestEffort,
} from '../core/history-compactor.mjs';
import {
  classifyAntigravity429,
  computeQuotaBurnForecast,
} from '../core/quota-pacer.mjs';
import {
  closeServerSafely,
  makeTempDir,
  registerSuiteLifecycle,
} from './helpers/router-test-env.mjs';

registerSuiteLifecycle(test);

function writeJsonl(filePath, lines) {
  fs.writeFileSync(filePath, lines.join('\n') + '\n', 'utf8');
}

// =============================================================================
// AUD-216: checkHistoryCompaction({ readOnly: true }) must not create cache dir
//          or self-heal/rewrite compaction-state.json on disk
// =============================================================================
test('AUD-216: checkHistoryCompaction(readOnly: true) does not create cache dir or self-heal corrupt state file', async () => {
  const tmpParent = makeTempDir('amr-w05-216-');
  const transcriptPath = path.join(tmpParent, 'transcript.jsonl');
  writeJsonl(transcriptPath, [
    JSON.stringify({ type: 'USER_INPUT', content: 'Check readOnly contract', input_tokens: 15000, step_index: 0 }),
  ]);

  const prevCache = process.env.TUNNEL_CACHE_DIR;
  try {
    // 1) Non-existent cache directory must NOT be created in readOnly mode
    const nonExistentCache = path.join(tmpParent, 'nested-cache-never-created', 'sub');
    process.env.TUNNEL_CACHE_DIR = nonExistentCache;

    const resMissing = await checkHistoryCompaction({
      conversationId: 'aud216-missing',
      transcriptPath,
      thresholdTokens: 120000,
      readOnly: true,
      skipThresholdAutoScale: true,
    });
    assert.equal(resMissing.lastPromptTokens, 15000);
    assert.equal(fs.existsSync(nonExistentCache), false, 'readOnly mode must not mkdir cache directory');
    assert.equal(fs.existsSync(path.dirname(nonExistentCache)), false, 'readOnly mode must not create parent cache dir');

    // 2) Existing corrupt compaction-state.json must NOT be self-healed/rewritten on disk in readOnly mode
    const existingCache = path.join(tmpParent, 'existing-cache');
    fs.mkdirSync(existingCache, { recursive: true });
    const stateFile = path.join(existingCache, 'compaction-state.json');
    const corruptRaw = '{corrupt-json-do-not-rewrite';
    fs.writeFileSync(stateFile, corruptRaw, 'utf8');
    process.env.TUNNEL_CACHE_DIR = existingCache;

    const resCorrupt = await checkHistoryCompaction({
      conversationId: 'aud216-corrupt',
      transcriptPath,
      thresholdTokens: 120000,
      readOnly: true,
      skipThresholdAutoScale: true,
    });
    assert.equal(resCorrupt.lastPromptTokens, 15000);
    assert.equal(
      fs.readFileSync(stateFile, 'utf8'),
      corruptRaw,
      'readOnly mode must not self-heal or overwrite corrupt compaction-state.json'
    );
  } finally {
    if (prevCache === undefined) delete process.env.TUNNEL_CACHE_DIR;
    else process.env.TUNNEL_CACHE_DIR = prevCache;
  }
});

// =============================================================================
// AUD-214: fastPeekTranscriptTail honors readSync bytesRead on short read / truncation
// =============================================================================
test('AUD-214: fastPeekTranscriptTail slices buffer by bytesRead, handles bytesRead<=0, and extrapolates with bytesRead', () => {
  const tmpDir = makeTempDir('amr-w05-214-');
  const dummyPath = path.join(tmpDir, 'transcript.jsonl');
  fs.writeFileSync(dummyPath, JSON.stringify({ input_tokens: 1, step_index: 0 }) + '\n', 'utf8');

  // 1) Short read (simulated truncation between statSync and readSync):
  //    newest line has NO trailing newline, so unread NUL bytes in buffer would break JSON.parse
  const line1 = JSON.stringify({ type: 'USER_INPUT', content: 'older', input_tokens: 11111, step_index: 1 });
  const line2 = JSON.stringify({ type: 'PLANNER_RESPONSE', content: 'newest', input_tokens: 54321, step_index: 2 });
  const shortPayload = Buffer.from(`${line1}\n${line2}`, 'utf8');

  const shortReadRes = fastPeekTranscriptTail(dummyPath, 4096, {
    existsSync: () => true,
    statSync: () => ({ size: shortPayload.length + 120 }),
    openSync: () => 42,
    readSync: (_fd, buf, offset) => {
      shortPayload.copy(buf, offset);
      return shortPayload.length;
    },
    closeSync: () => {},
  });
  assert.equal(
    shortReadRes.lastStepPromptTokens,
    54321,
    'newest JSONL line must not be corrupted by trailing NUL bytes on short read'
  );
  assert.equal(shortReadRes.hasExplicitTokens, true);
  assert.equal(shortReadRes.approxSteps, 3);

  // 2) Zero bytesRead (file truncated below read position): must return zeroed defaults, not fileSize/4
  const zeroReadRes = fastPeekTranscriptTail(dummyPath, 4096, {
    existsSync: () => true,
    statSync: () => ({ size: 8000 }),
    openSync: () => 43,
    readSync: () => 0,
    closeSync: () => {},
  });
  assert.equal(zeroReadRes.lastStepPromptTokens, 0);
  assert.equal(zeroReadRes.approxSteps, 0);
  assert.equal(zeroReadRes.fileSize, 0);

  // 3) Extrapolation denominator must use bytesRead (not bytesToRead) when fileSize > tailBytes
  const contentLine = JSON.stringify({ type: 'USER_INPUT', content: 'a'.repeat(40) }); // ~10 tokens
  const partialTail = Buffer.from(`truncated_prefix\n${contentLine}\n${contentLine}\n`, 'utf8');
  const extrapRes = fastPeekTranscriptTail(dummyPath, 1000, {
    existsSync: () => true,
    statSync: () => ({ size: 4000 }),
    openSync: () => 44,
    readSync: (_fd, buf, offset) => {
      partialTail.copy(buf, offset);
      return partialTail.length;
    },
    closeSync: () => {},
  });
  // With bytesRead = partialTail.length (~141B) and 2 parsed steps (20 tok total),
  // using bytesRead yields ~Math.round((20 / 141) * 4000) ~= 567 tokens (whereas bytesToRead=1000 yields 80).
  const expectedTokens = Math.round((20 / partialTail.length) * 4000);
  const expectedSteps = Math.round((2 / partialTail.length) * 4000);
  assert.equal(extrapRes.lastStepPromptTokens, expectedTokens);
  assert.equal(extrapRes.approxSteps, expectedSteps);
});

// =============================================================================
// AUD-211: parseTranscript & buildCompactionDigest ignore non-object JSONL lines
//          and null/non-object tool_calls entries
// =============================================================================
test('AUD-211: parseTranscript and buildCompactionDigest handle null/primitive JSONL lines and null tool_calls safely', () => {
  const tmpDir = makeTempDir('amr-w05-211-');
  const prevCache = process.env.TUNNEL_CACHE_DIR;
  process.env.TUNNEL_CACHE_DIR = path.join(tmpDir, 'cache');

  try {
    // 1) No explicit input_tokens: previously steps.reduce threw TypeError on null step and discarded all steps
    const noTokPath = path.join(tmpDir, 'transcript-no-tok.jsonl');
    const noTokLines = [
      'null',
      '42',
      '"raw-string"',
      '[1, 2, 3]',
      JSON.stringify({
        type: 'USER_INPUT',
        content: 'Fix non-object transcript step crash in compactor',
        tool_calls: [null, 'bad-tc', { name: 'edit_file', args: { Path: 'core/alpha.mjs' } }],
      }),
      ...Array.from({ length: 14 }, (_, idx) =>
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          content: `Completed step ${idx} without explicit token metadata in transcript.`,
        })
      ),
    ];
    writeJsonl(noTokPath, noTokLines);

    const noTokDigest = buildCompactionDigest(noTokPath, 'aud211-no-tok', tmpDir);
    assert.ok(noTokDigest.compressedSteps >= 3, 'valid steps must not be discarded when null lines appear');
    assert.ok(noTokDigest.filesList.includes('alpha.mjs'), 'valid tool_calls must survive alongside null entries');
    assert.ok(
      noTokDigest.queriesList.some((q) => q.includes('Fix non-object transcript step crash')),
      'user query must be preserved'
    );

    // 2) Explicit input_tokens > 0: previously null propagated into buildCompactionDigest causing uncaught TypeError
    const withTokPath = path.join(tmpDir, 'transcript-with-tok.jsonl');
    const withTokLines = [
      JSON.stringify({
        type: 'USER_INPUT',
        content: 'Audit compactor resilience with explicit token counts',
        input_tokens: 12000,
        tool_calls: [null, 123, { name: 'read_file', args: null }, { name: 'read_file', args: { path: 'core/beta.mjs' } }],
      }),
      'null',
      'true',
      '[]',
      ...Array.from({ length: 14 }, (_, idx) =>
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          content: `Response step ${idx} with explicit token counts.`,
          input_tokens: 12000 + idx * 100,
        })
      ),
    ];
    writeJsonl(withTokPath, withTokLines);

    const withTokDigest = buildCompactionDigest(withTokPath, 'aud211-with-tok', tmpDir);
    assert.ok(withTokDigest.compressedSteps >= 3);
    assert.ok(withTokDigest.filesList.includes('beta.mjs'));
  } finally {
    if (prevCache === undefined) delete process.env.TUNNEL_CACHE_DIR;
    else process.env.TUNNEL_CACHE_DIR = prevCache;
  }
});

// =============================================================================
// AUD-212: postCompactionArchiveBestEffort never rejects on bad port/token or res error
// =============================================================================
test('AUD-212: postCompactionArchiveBestEffort validates port/token, catches sync errors, and handles response stream errors', async () => {
  const tmpDir = makeTempDir('amr-w05-212-');
  const cacheDir = path.join(tmpDir, 'cache');
  fs.mkdirSync(cacheDir, { recursive: true });
  const daemonFile = path.join(cacheDir, 'ram-daemon.json');

  const unhandled = [];
  const onUnhandled = (reason) => unhandled.push(reason);
  process.on('unhandledRejection', onUnhandled);

  const prevCache = process.env.TUNNEL_CACHE_DIR;
  process.env.TUNNEL_CACHE_DIR = cacheDir;

  let brokenServer = null;
  try {
    // 1) Out-of-range port (> 65535)
    fs.writeFileSync(
      daemonFile,
      JSON.stringify({ pid: process.pid, port: 99999, token: 'valid-token' }),
      'utf8'
    );
    const outOfRange = await postCompactionArchiveBestEffort({ convoId: 'c1', rawText: 'digest body', timeoutMs: 80 });
    assert.equal(outOfRange, false);

    // 2) NaN port
    fs.writeFileSync(
      daemonFile,
      JSON.stringify({ pid: process.pid, port: 'not-a-number', token: 'valid-token' }),
      'utf8'
    );
    const nanPort = await postCompactionArchiveBestEffort({ convoId: 'c2', rawText: 'digest body', timeoutMs: 80 });
    assert.equal(nanPort, false);

    // 3) Invalid HTTP header characters in token (CRLF injection)
    fs.writeFileSync(
      daemonFile,
      JSON.stringify({ pid: process.pid, port: 45123, token: 'bad-token\r\nX-Evil: 1' }),
      'utf8'
    );
    const badToken = await postCompactionArchiveBestEffort({ convoId: 'c3', rawText: 'digest body', timeoutMs: 80 });
    assert.equal(badToken, false);

    // 4) Fire-and-forget via buildCompactionDigest must not emit UnhandledPromiseRejection
    const transcriptPath = path.join(tmpDir, 'transcript.jsonl');
    writeJsonl(transcriptPath, [
      JSON.stringify({ type: 'USER_INPUT', content: 'Test void archive call' }),
    ]);
    buildCompactionDigest(transcriptPath, 'aud212-fire', tmpDir);
    await new Promise((r) => setTimeout(r, 30));
    assert.equal(unhandled.length, 0, 'fire-and-forget postCompactionArchiveBestEffort must not emit unhandledRejection');

    // 5) Server resets connection mid-response (res error/aborted)
    brokenServer = http.createServer((req, res) => {
      req.resume();
      res.writeHead(200, { 'Content-Type': 'application/json', 'Content-Length': '500' });
      res.write('partial');
      setTimeout(() => {
        res.socket?.destroy();
      }, 10);
    });
    await new Promise((resolve) => brokenServer.listen(0, '127.0.0.1', resolve));
    const brokenPort = brokenServer.address().port;
    fs.writeFileSync(
      daemonFile,
      JSON.stringify({ pid: process.pid, port: brokenPort, token: 'valid-token' }),
      'utf8'
    );
    const resetRes = await postCompactionArchiveBestEffort({ convoId: 'c4', rawText: 'digest body', timeoutMs: 500 });
    assert.equal(resetRes, false);
    assert.equal(unhandled.length, 0);
  } finally {
    process.off('unhandledRejection', onUnhandled);
    if (brokenServer) await closeServerSafely(brokenServer);
    if (prevCache === undefined) delete process.env.TUNNEL_CACHE_DIR;
    else process.env.TUNNEL_CACHE_DIR = prevCache;
  }
});

// =============================================================================
// AUD-215: analyzeAgentDietTrajectoryWaste must not mark batched same-step calls
//          as self-superseded
// =============================================================================
test('AUD-215: analyzeAgentDietTrajectoryWaste does not mark a step as self-superseded on batched same-file calls', () => {
  // 1) Multiple parallel read_file / ram_slice calls to the same file in ONE step
  const batchedReads = [
    {
      type: 'PLANNER_RESPONSE',
      content: 'Reading two slices of core/foo.mjs in parallel',
      tool_calls: [
        { name: 'ram_slice', args: { filePath: 'core/foo.mjs', startLine: 1, endLine: 80 } },
        { name: 'ram_slice', args: { filePath: 'core/foo.mjs', startLine: 200, endLine: 280 } },
        { name: 'read_file', args: { Path: 'core/foo.mjs', StartLine: 300, EndLine: 360 } },
      ],
    },
  ];
  const resReads = analyzeAgentDietTrajectoryWaste(batchedReads);
  assert.equal(resReads.supersededStepCount, 0);
  assert.equal(resReads.estimatedPrunedTokens, 0);

  // 2) read_file + edit_file on the same file in ONE step
  const readAndEditSameTurn = [
    {
      type: 'PLANNER_RESPONSE',
      content: 'Inspecting and editing core/bar.mjs in a single turn',
      tool_calls: [
        { name: 'read_file', args: { Path: 'core/bar.mjs' } },
        { name: 'edit_file', args: { Path: 'core/bar.mjs' } },
      ],
    },
  ];
  const resReadEdit = analyzeAgentDietTrajectoryWaste(readAndEditSameTurn);
  assert.equal(resReadEdit.supersededStepCount, 0);
  assert.equal(resReadEdit.estimatedPrunedTokens, 0);

  // 3) Step 0 read IS superseded by Step 1 batched read+read+edit, while Step 1 itself is NOT superseded
  const twoSteps = [
    {
      type: 'PLANNER_RESPONSE',
      content: 'Initial read of core/baz.mjs',
      tool_calls: [{ name: 'read_file', args: { Path: 'core/baz.mjs' } }],
    },
    {
      type: 'PLANNER_RESPONSE',
      content: 'Batched follow-up reads and edit of core/baz.mjs',
      tool_calls: [
        { name: 'ram_slice', args: { filePath: 'core/baz.mjs', startLine: 1, endLine: 40 } },
        { name: 'ram_slice', args: { filePath: 'core/baz.mjs', startLine: 50, endLine: 90 } },
        { name: 'edit_file', args: { Path: 'core/baz.mjs' } },
      ],
    },
  ];
  const resTwo = analyzeAgentDietTrajectoryWaste(twoSteps);
  assert.equal(resTwo.supersededStepCount, 1, 'only prior step 0 should be marked superseded');
  assert.ok(resTwo.estimatedPrunedTokens > 0);
});

// =============================================================================
// AUD-213: enrichCompactionDigestWithGpu must not overwrite digestPath after timeout
//          and must subtract dynamic import latency from distillText timeoutMs
// =============================================================================
test('AUD-213: enrichCompactionDigestWithGpu skips disk write after timeout and subtracts import elapsed time', async () => {
  const tmpDir = makeTempDir('amr-w05-213-');
  const digestPath = path.join(tmpDir, 'compaction-digest-race.md');
  const initialMd = '# History Digest\nInitial content';
  fs.writeFileSync(digestPath, initialMd, 'utf8');

  const longRawSummary = 'X'.repeat(1000);
  const digestRes = {
    digestPath,
    compressedSteps: 12,
    digestMarkdown: initialMd,
    rawEarlySummaryText: longRawSummary,
  };

  // 1) Timeout fires before distillText resolves -> late completion must NOT overwrite digestPath
  let resolveLateDistill;
  const lateDistillPromise = new Promise((r) => {
    resolveLateDistill = r;
  });

  const timedOutRes = await enrichCompactionDigestWithGpu(digestRes, {
    timeoutMs: 100,
    _loadGpuEngine: async () => ({
      loadGpuConfig: () => ({ gpuEnabled: true, gpuAutoDistillLogs: true }),
      distillText: async () => lateDistillPromise,
    }),
  });
  assert.equal(timedOutRes.gpuSummary, undefined, 'timed-out call must return un-enriched digest');

  // Simulate a subsequent compaction writing a newer digest before the late GPU promise settles
  const newerMd = '# History Digest\nNewer compaction must stay intact';
  fs.writeFileSync(digestPath, newerMd, 'utf8');

  resolveLateDistill({ ok: true, model: 'mock-gpu', summary: 'STALE LATE SUMMARY' });
  await new Promise((r) => setTimeout(r, 40));

  assert.equal(
    fs.readFileSync(digestPath, 'utf8'),
    newerMd,
    'late distillText completion after timeout must NOT clobber digestPath'
  );

  // 2) Dynamic import elapsed time must be subtracted from timeoutMs passed to distillText
  let capturedTimeoutMs = null;
  const okDigestPath = path.join(tmpDir, 'compaction-digest-ok.md');
  fs.writeFileSync(okDigestPath, initialMd, 'utf8');
  const okRes = await enrichCompactionDigestWithGpu(
    { ...digestRes, digestPath: okDigestPath },
    {
      timeoutMs: 400,
      _loadGpuEngine: async () => {
        await new Promise((r) => setTimeout(r, 90));
        return {
          loadGpuConfig: () => ({ gpuEnabled: true, gpuAutoDistillLogs: true }),
          distillText: async (opts) => {
            capturedTimeoutMs = opts.timeoutMs;
            return { ok: true, model: 'mock-gpu', summary: 'Concise GPU summary' };
          },
        };
      },
    }
  );
  assert.equal(okRes.gpuSummary, 'Concise GPU summary');
  assert.ok(
    typeof capturedTimeoutMs === 'number' && capturedTimeoutMs <= 340 && capturedTimeoutMs > 0,
    `expected distillText timeoutMs to subtract import delay (~90ms from 400ms), got ${capturedTimeoutMs}`
  );
});

// =============================================================================
// AUD-219: computeQuotaBurnForecast reports estimatedMinutesLeft === 0 when 5h budget is 0
// =============================================================================
test('AUD-219: computeQuotaBurnForecast returns estimatedMinutesLeft=0 when remaining 5h budget is exhausted', () => {
  const nowMs = 1_800_000_000_000;

  // 1) Heavy turns >60m ago (burnRatePerHour === 0) exhausting Pro 5h ceiling (75):
  //    22 carbon turns * 3.5 = 77 >= 75
  const oldExhaustingSamples = Array.from({ length: 22 }, (_, i) => ({
    ts: nowMs - (90 * 60_000) - i * 1000,
    tier: 'carbon',
    tokens: 5000,
  }));
  const forecastOld = computeQuotaBurnForecast(oldExhaustingSamples, {
    nowMs,
    subscriptionTier: 'pro',
  });
  assert.equal(forecastOld.remainingWeight, 0);
  assert.equal(forecastOld.utilizationPct, 100);
  assert.equal(forecastOld.safeTurnsRemaining, 0);
  assert.equal(forecastOld.burnRatePerHour, 0);
  assert.equal(forecastOld.status, 'critical');
  assert.equal(
    forecastOld.estimatedMinutesLeft,
    0,
    'exhausted 5h budget with 0 recent burn rate must report 0 minutes left, not 300'
  );

  // 2) Recent heavy turns (burnRatePerHour > 0) exhausting Pro 5h ceiling:
  const recentExhaustingSamples = Array.from({ length: 22 }, (_, i) => ({
    ts: nowMs - (10 * 60_000) - i * 1000,
    tier: 'carbon',
    tokens: 5000,
  }));
  const forecastRecent = computeQuotaBurnForecast(recentExhaustingSamples, {
    nowMs,
    subscriptionTier: 'pro',
  });
  assert.equal(forecastRecent.remainingWeight, 0);
  assert.equal(forecastRecent.utilizationPct, 100);
  assert.equal(forecastRecent.safeTurnsRemaining, 0);
  assert.ok(forecastRecent.burnRatePerHour > 0);
  assert.equal(
    forecastRecent.estimatedMinutesLeft,
    0,
    'exhausted 5h budget with active burn rate must report 0 minutes left, not clamped 5'
  );
});

// =============================================================================
// AUD-218: parseRetryAfterMsFromText handles milliseconds and trailing word boundaries
// =============================================================================
test('AUD-218: classifyAntigravity429 parses milliseconds accurately and does not misparse following words as units', () => {
  // Millisecond unit variants (previously 'milliseconds' matched 'm' -> 600_000ms)
  assert.equal(classifyAntigravity429('429 Retry-After: 10 milliseconds').cooldownMs, 10);
  assert.equal(classifyAntigravity429('429 Retry-After: 25 millisecond').cooldownMs, 25);
  assert.equal(classifyAntigravity429('429 Retry-After: 50 msecs').cooldownMs, 50);
  assert.equal(classifyAntigravity429('429 try again in 75 msec').cooldownMs, 75);
  assert.equal(classifyAntigravity429('429 Retry-After: 500ms').cooldownMs, 500);

  // Bare-second Retry-After followed by normal words starting with ms/m/h/s
  assert.equal(classifyAntigravity429('429 Retry-After: 30 msg=rate_limit').cooldownMs, 30_000);
  assert.equal(classifyAntigravity429('429 Retry-After: 30 model=neon').cooldownMs, 30_000);
  assert.equal(classifyAntigravity429('429 Retry-After: 15 HTTP 429').cooldownMs, 15_000);
  assert.equal(classifyAntigravity429('429 Retry-After: 20 status=429').cooldownMs, 20_000);
  assert.equal(classifyAntigravity429('429 try again in 12 moments').cooldownMs, 12_000);

  // Standard longer unit spellings still work accurately
  assert.equal(classifyAntigravity429('429 Retry-After: 45 secs').cooldownMs, 45_000);
  assert.equal(classifyAntigravity429('429 Retry-After: 1 second').cooldownMs, 1_000);
  assert.equal(classifyAntigravity429('429 try again in 3 mins').cooldownMs, 180_000);
  assert.equal(classifyAntigravity429('429 try again in 2 hrs').cooldownMs, 7_200_000);
  assert.equal(classifyAntigravity429('429 Retry-After: 1 hour').cooldownMs, 3_600_000);
});
