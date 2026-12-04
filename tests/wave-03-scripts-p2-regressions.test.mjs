import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { registerSuiteLifecycle } from './helpers/router-test-env.mjs';
import {
  BENCHMARK_CASES,
  SELECTOR_PROFILES,
  auditRulesAndPromptsBias,
  extractPreInvocationSpotLines,
  runPreInvocationSpotChecks,
  runRoutingBenchmark,
  runSelectorMatrixAudit,
} from '../scripts/benchmark-model-routing.mjs';
import { evaluateSelectorMatchForTask } from '../core/model-profile.mjs';
import {
  buildHiggsWeightedWordTimings,
  detectHiggsWavSpeechBoundsMs,
  prepareHiggsTranscript,
  synthesizeHiggsRussianVoiceover,
  synthesizeHiggsV3Segment,
} from '../scripts/lib/higgs-tts-local.mjs';

registerSuiteLifecycle(test);

function makeCustomWav({
  durationMs = 500,
  sampleRate = 24000,
  channels = 1,
  audioFormat = 1,
  bitsPerSample = 16,
  activeStartMs = 50,
  activeEndMs = 400,
  amplitude = 9000,
  order = 'fmt-first',
  omitFmt = false,
  fmtSize = 16,
} = {}) {
  const safeRate = Math.max(1, sampleRate || 24000);
  const safeChannels = Math.max(1, channels || 1);
  const totalFrames = Math.max(1, Math.round((durationMs / 1000) * safeRate));
  const bytesPerSample = Math.max(2, Math.ceil((bitsPerSample || 16) / 8));
  const dataLen = totalFrames * safeChannels * bytesPerSample;

  const dataChunk = Buffer.alloc(8 + dataLen);
  dataChunk.write('data', 0, 'ascii');
  dataChunk.writeUInt32LE(dataLen, 4);

  if (audioFormat === 1 && bitsPerSample === 16) {
    const startFrame = Math.max(0, Math.round((activeStartMs / 1000) * safeRate));
    const endFrame = Math.min(totalFrames, Math.round((activeEndMs / 1000) * safeRate));
    for (let f = startFrame; f < endFrame; f++) {
      const val = Math.round(Math.sin((2 * Math.PI * 220 * f) / safeRate) * amplitude);
      for (let ch = 0; ch < safeChannels; ch++) {
        dataChunk.writeInt16LE(val, 8 + (f * safeChannels + ch) * 2);
      }
    }
  }

  let fmtChunk = Buffer.alloc(0);
  if (!omitFmt) {
    fmtChunk = Buffer.alloc(8 + fmtSize);
    fmtChunk.write('fmt ', 0, 'ascii');
    fmtChunk.writeUInt32LE(fmtSize, 4);
    if (fmtSize >= 16) {
      fmtChunk.writeUInt16LE(audioFormat, 8);
      fmtChunk.writeUInt16LE(channels, 10);
      fmtChunk.writeUInt32LE(sampleRate, 12);
      fmtChunk.writeUInt32LE(sampleRate * channels * 2, 16);
      fmtChunk.writeUInt16LE(channels * 2, 20);
      fmtChunk.writeUInt16LE(bitsPerSample, 22);
    }
  }

  const body = order === 'data-first'
    ? Buffer.concat([dataChunk, fmtChunk])
    : Buffer.concat([fmtChunk, dataChunk]);
  const riff = Buffer.alloc(12);
  riff.write('RIFF', 0, 'ascii');
  riff.writeUInt32LE(4 + body.length, 4);
  riff.write('WAVE', 8, 'ascii');
  return Buffer.concat([riff, body]);
}

// ---------------------------------------------------------------------------
// benchmark-model-routing.mjs regressions (AUD-668, AUD-669, AUD-670, AUD-671, AUD-672)
// ---------------------------------------------------------------------------

test('AUD-669: runSelectorMatrixAudit enforces under-provisioning blind-spot check on hyd_low (not stale flash_med)', () => {
  assert.ok(SELECTOR_PROFILES.some((p) => p.id === 'hyd_low'));
  assert.ok(!SELECTOR_PROFILES.some((p) => p.id === 'flash_med'));

  // Default live audit remains clean
  const liveAudit = runSelectorMatrixAudit();
  assert.equal(liveAudit.violationCount, 0);

  // Inject a regression where Gemini 4 Hydrogen (Low) is wrongly marked optimal on narrow_deep_l & arch_xl
  const regressed = runSelectorMatrixAudit({
    evaluateSelectorMatchImpl(args) {
      if (args.modelProfile?.rawName === 'Gemini 4 Hydrogen (Low)' && (args.grade === 'L' || args.grade === 'XL')) {
        return {
          match: 'optimal',
          recommendedRu: 'Neon · Высокий',
          tipRu: '',
        };
      }
      return evaluateSelectorMatchForTask(args);
    },
  });

  // 2 tensors (narrow_deep_l, arch_xl) * 2 subs (pro, ultra) * 2 strategies (auto_balance, performance) = 8 violations
  assert.equal(regressed.byKind.under_blind_spot_deep_xl, 8);
  assert.equal(
    regressed.violations.filter((v) => v.key.startsWith('hyd_low |')).length,
    8
  );
});

test('AUD-672: auditRulesAndPromptsBias detects both legacy "одиночный" and current "профиль" economy-M bias wording', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'amr-aud672-'));
  try {
    const mockModelProfile = path.join(tmpDir, 'model-profile.mjs');
    fs.writeFileSync(
      mockModelProfile,
      [
        "tipRu: `💰 Стратегия ${strategy}: на рутинной задаче ${grade} профиль ${cur} избыточен — выгоднее переключить на Orchestrator (Neon · Средний).`,",
        "tipRu: `💰 Стратегия ${strategy}: на рутинной задаче ${grade} одиночный ${cur} избыточен — выгоднее переключить на Orchestrator (Neon · Средний).`,",
        "tipRu: `💰 Стратегия ${strategy}: на рутинной задаче ${grade} профиль ${cur} избыточен — выгоднее переключить на Hydrogen · Средний.`,",
      ].join('\n'),
      'utf8'
    );

    const findings = auditRulesAndPromptsBias({ modelProfilePath: mockModelProfile });
    const econFindings = findings.filter((f) => f.kind === 'tip_economy_m_pushes_orch_first');
    assert.equal(econFindings.length, 2, 'Both "профиль" and "одиночный" regressions must be flagged');
    assert.deepEqual(econFindings.map((f) => f.line), [1, 2]);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('AUD-671: concurrent runPreInvocationSpotChecks and runRoutingBenchmark serialize TUNNEL_CACHE_DIR without corruption or deadlock', async () => {
  const prevCache = process.env.TUNNEL_CACHE_DIR;
  const sentinelCache = path.join(os.tmpdir(), `amr-aud671-sentinel-${process.pid}`);
  process.env.TUNNEL_CACHE_DIR = sentinelCache;
  try {
    const [spotsA, spotsB] = await Promise.all([
      runPreInvocationSpotChecks(),
      runPreInvocationSpotChecks(),
    ]);
    assert.equal(spotsA.length, 4);
    assert.equal(spotsB.length, 4);
    assert.equal(
      process.env.TUNNEL_CACHE_DIR,
      sentinelCache,
      'Concurrent runPreInvocationSpotChecks must restore original TUNNEL_CACHE_DIR rather than a deleted temp dir'
    );

    const [benchRes, spotsC] = await Promise.all([
      runRoutingBenchmark({
        cases: BENCHMARK_CASES.slice(0, 3),
        includeMatrixAndSpots: true,
      }),
      runPreInvocationSpotChecks(),
    ]);
    assert.equal(benchRes.summary.total, 3);
    assert.equal(spotsC.length, 4);
    assert.equal(
      process.env.TUNNEL_CACHE_DIR,
      sentinelCache,
      'Concurrent runRoutingBenchmark + runPreInvocationSpotChecks must not deadlock or corrupt TUNNEL_CACHE_DIR'
    );
  } finally {
    if (prevCache === undefined) delete process.env.TUNNEL_CACHE_DIR;
    else process.env.TUNNEL_CACHE_DIR = prevCache;
  }
});

test('AUD-668: extractPreInvocationSpotLines uses Unicode regex so earlier emoji telemetry lines are not mis-captured as triageLine', () => {
  const sampleTriage = [
    '📊 [File Telemetry] core/safe-json.mjs fragile=80/100',
    '🔗 [Blast Radius] reverseDeps=25',
    '🚫 [Disabled Skills] none',
    '📦 [Zero-Turn] ready',
    '🎲 [Bayesian v4] domain=reliability',
    '🧭 [3D Triage: Умеренный охват (~L) | Optimal: Neon · Сверхвысокий]',
    '🎚️ [Совет по режиму] Переключите на прямой Neon · Сверхвысокий',
  ].join('\n');

  const extracted = extractPreInvocationSpotLines(sampleTriage);
  assert.equal(
    extracted.triageLine,
    '🧭 [3D Triage: Умеренный охват (~L) | Optimal: Neon · Сверхвысокий]'
  );
  assert.equal(extracted.scopeLine, '📊 [File Telemetry] core/safe-json.mjs fragile=80/100');
  assert.equal(extracted.bayesLine, '🎲 [Bayesian v4] domain=reliability');
  assert.equal(extracted.selectorLine, '🎚️ [Совет по режиму] Переключите на прямой Neon · Сверхвысокий');

  const sampleReadOnly = [
    '📊 [File Telemetry] info',
    '🔗 [Blast Radius] info',
    '💬 [Read-Only] Консультационный ответ без редактирования',
  ].join('\n');
  const extractedRo = extractPreInvocationSpotLines(sampleReadOnly);
  assert.equal(extractedRo.triageLine, '💬 [Read-Only] Консультационный ответ без редактирования');
  assert.equal(extractedRo.isReadOnlyOut, true);
});

test('AUD-670: OVER checks (missed_approval_followup / bayesian_general_leak) never overwrite an earlier UNDER verdict', async () => {
  const syntheticCases = [
    {
      id: 'syn_false_ro_plus_missed_approval',
      category: 'traps_edge',
      lang: 'ru',
      prompt: 'Покажи статус роутера',
      files: [],
      expectedGrades: ['M'],
      expectedOptimalTier: 1,
      minAllowedTier: 1,
      maxAllowedTier: 2,
      expectReadOnly: false,
      expectApprovalFollowUp: true,
    },
    {
      id: 'syn_missed_two_phase_plus_depth_boost',
      category: 'traps_edge',
      lang: 'ru',
      prompt: 'Поправь опечатку в комментарии README.md',
      files: ['README.md'],
      expectedGrades: ['S'],
      expectedOptimalTier: 1,
      minAllowedTier: 1,
      maxAllowedTier: 1,
      expectReadOnly: false,
      expectTwoPhaseGate: true,
      expectMaxDepthBoost: -1,
    },
  ];

  const report = await runRoutingBenchmark({
    cases: syntheticCases,
    includeMatrixAndSpots: false,
  });

  const byId = Object.fromEntries(report.caseResults.map((r) => [r.id, r]));
  assert.equal(byId.syn_false_ro_plus_missed_approval.verdict, 'UNDER');
  assert.ok(byId.syn_false_ro_plus_missed_approval.causes.includes('false_read_only'));
  assert.ok(byId.syn_false_ro_plus_missed_approval.causes.includes('missed_approval_followup'));

  assert.equal(byId.syn_missed_two_phase_plus_depth_boost.verdict, 'UNDER');
  assert.ok(byId.syn_missed_two_phase_plus_depth_boost.causes.includes('missed_two_phase_gate'));
  assert.ok(byId.syn_missed_two_phase_plus_depth_boost.causes.some((c) => c.startsWith('bayesian_general_leak')));

  assert.equal(report.summary.underCount, 2);
  assert.equal(report.summary.overCount, 0);
});

// ---------------------------------------------------------------------------
// scripts/lib/higgs-tts-local.mjs regressions (AUD-745, AUD-746, AUD-747, AUD-748, AUD-749)
// ---------------------------------------------------------------------------

test('AUD-749: prepareHiggsTranscript preserves self-closing <breath/> and <short pause/> markers as <|prosody:pause|>', () => {
  const prepared = prepareHiggsTranscript(
    'Начало <breath/> середина <breath /> дальше <short pause/> и финал <short pause /> конец.'
  );
  const pauses = prepared.match(/<\|prosody:pause\|>/g) || [];
  assert.equal(pauses.length, 4, `Expected 4 <|prosody:pause|> markers, got: ${prepared}`);
});

test('AUD-745: detectHiggsWavSpeechBoundsMs clamps speechEndMs <= durationMs and validates fmt/data chunks strictly', () => {
  // 1. Short WAV (durationMs = 80 < 120) must not return speechEndMs > durationMs
  const shortWav = makeCustomWav({ durationMs: 80, activeStartMs: 10, activeEndMs: 60 });
  const shortBounds = detectHiggsWavSpeechBoundsMs(shortWav);
  assert.equal(shortBounds.durationMs, 80);
  assert.ok(shortBounds.speechEndMs <= shortBounds.durationMs, `speechEndMs=${shortBounds.speechEndMs} > durationMs=${shortBounds.durationMs}`);
  assert.ok(shortBounds.speechStartMs <= shortBounds.speechEndMs);

  // 2. Late speech starting inside the last 120ms (durationMs = 1000, speechStartMs ~ 920)
  const lateWav = makeCustomWav({ durationMs: 1000, activeStartMs: 920, activeEndMs: 980 });
  const lateBounds = detectHiggsWavSpeechBoundsMs(lateWav);
  assert.equal(lateBounds.durationMs, 1000);
  assert.ok(lateBounds.speechStartMs >= 900);
  assert.ok(lateBounds.speechEndMs <= 1000, `speechEndMs=${lateBounds.speechEndMs} > 1000`);

  // 3. Reordered WAV where data chunk precedes fmt chunk (at 16 kHz, not default 24 kHz)
  const reorderedWav = makeCustomWav({
    durationMs: 600,
    sampleRate: 16000,
    activeStartMs: 100,
    activeEndMs: 500,
    order: 'data-first',
  });
  const reorderedBounds = detectHiggsWavSpeechBoundsMs(reorderedWav);
  assert.equal(reorderedBounds.durationMs, 600);
  assert.ok(reorderedBounds.speechStartMs >= 80 && reorderedBounds.speechStartMs <= 120);
  assert.ok(reorderedBounds.speechEndMs >= 480 && reorderedBounds.speechEndMs <= 600);

  // 4. Missing fmt chunk -> zero bounds
  const noFmtWav = makeCustomWav({ durationMs: 400, omitFmt: true });
  assert.deepEqual(detectHiggsWavSpeechBoundsMs(noFmtWav), { durationMs: 0, speechStartMs: 0, speechEndMs: 0 });

  // 5. Truncated fmt chunk (sz < 16) -> zero bounds
  const truncFmtWav = makeCustomWav({ durationMs: 400, fmtSize: 8 });
  assert.deepEqual(detectHiggsWavSpeechBoundsMs(truncFmtWav), { durationMs: 0, speechStartMs: 0, speechEndMs: 0 });

  // 6. Zero audioFormat or bitsPerSample -> zero bounds (must NOT coerce to PCM16)
  const zeroFmtWav = makeCustomWav({ durationMs: 400, audioFormat: 0 });
  assert.deepEqual(detectHiggsWavSpeechBoundsMs(zeroFmtWav), { durationMs: 0, speechStartMs: 0, speechEndMs: 0 });
  const zeroBitsWav = makeCustomWav({ durationMs: 400, bitsPerSample: 0 });
  assert.deepEqual(detectHiggsWavSpeechBoundsMs(zeroBitsWav), { durationMs: 0, speechStartMs: 0, speechEndMs: 0 });
});

test('AUD-746: buildHiggsWeightedWordTimings stays bounded within speechEndMs on dense and short spans', () => {
  // 10 words inside 450ms (would overflow to 600ms under old 60ms floor)
  const denseText = 'один два три четыре пять шесть семь восемь девять десять';
  const denseWords = buildHiggsWeightedWordTimings(denseText, 0, 450);
  assert.equal(denseWords.length, 10);
  for (const w of denseWords) {
    assert.ok(w.offsetMs + w.durationMs <= 450, `Word "${w.text}" overflowed 450ms: ${w.offsetMs}+${w.durationMs}`);
  }
  const lastDense = denseWords[denseWords.length - 1];
  assert.equal(lastDense.offsetMs + lastDense.durationMs, 450);

  // Short span (< 200ms): 50..150ms
  const shortWords = buildHiggsWeightedWordTimings('альфа бета гамма', 50, 150);
  assert.equal(shortWords.length, 3);
  assert.equal(shortWords[0].offsetMs, 50);
  for (const w of shortWords) {
    assert.ok(w.offsetMs >= 50 && w.offsetMs + w.durationMs <= 150);
  }
  assert.equal(shortWords[2].offsetMs + shortWords[2].durationMs, 150);

  // Extreme dense span (10 words in 5ms) must still never exceed targetEnd
  const extremeWords = buildHiggsWeightedWordTimings(denseText, 100, 105);
  assert.equal(extremeWords.length, 10);
  for (const w of extremeWords) {
    assert.ok(w.offsetMs >= 100 && w.offsetMs + w.durationMs <= 105);
  }
});

test('AUD-747: synthesizeHiggsV3Segment clamps and rounds ffmpegTimeoutMs (0, negative, float, sub-1s)', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'amr-aud747-'));
  const nonCanonicalWav = makeCustomWav({ durationMs: 500, sampleRate: 16000 });
  const canonicalWav = makeCustomWav({ durationMs: 500, sampleRate: 24000 });

  const cases = [
    { input: 0, expected: 30000 },
    { input: -5, expected: 30000 },
    { input: 1500.5, expected: 1501 },
    { input: 400, expected: 1000 },
  ];

  try {
    for (let i = 0; i < cases.length; i++) {
      const { input, expected } = cases[i];
      let seenTimeout = null;
      await synthesizeHiggsV3Segment({
        text: `Проверка таймаута ${i}`,
        outWavPath: path.join(tmpDir, `out-${i}.wav`),
        ffmpegTimeoutMs: input,
        fetchImpl: async () => new Response(nonCanonicalWav, { status: 200 }),
        execFileSyncImpl: (cmd, args, opts) => {
          if (cmd === 'ffmpeg') {
            seenTimeout = opts?.timeout;
            fs.writeFileSync(args[args.length - 1], canonicalWav);
          }
          return '';
        },
      });
      assert.equal(seenTimeout, expected, `ffmpegTimeoutMs=${input} should resolve to ${expected}, got ${seenTimeout}`);
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('AUD-748: rename retries EPERM/EACCES/EBUSY, reads tmpWav before rename, and cleans tmpAudio on write failure', async () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'amr-aud748-'));
  const canonicalWav = makeCustomWav({ durationMs: 600, sampleRate: 24000 });
  const nonCanonicalWav = makeCustomWav({ durationMs: 600, sampleRate: 16000 });

  try {
    // 1. Canonical WAV + meta JSON survive transient EPERM / EBUSY / EACCES retries via synthesizeHiggsRussianVoiceover
    const transientCodes = ['EPERM', 'EBUSY', 'EACCES'];
    const attemptsByDest = new Map();
    const resVoiceover = await synthesizeHiggsRussianVoiceover(
      [{ id: 'seg1', ttsText: 'Проверка ретраев переименования.' }],
      tmpDir,
      {
        quiet: true,
        renameRetryDelayMs: 1,
        fetchImpl: async () => new Response(canonicalWav, { status: 200 }),
        renameSyncImpl: (src, dst) => {
          const n = (attemptsByDest.get(dst) || 0) + 1;
          attemptsByDest.set(dst, n);
          if (n <= 2) {
            const err = new Error(`Simulated transient ${transientCodes[n - 1]}`);
            err.code = transientCodes[n - 1];
            throw err;
          }
          fs.renameSync(src, dst);
        },
      }
    );
    assert.equal(resVoiceover.length, 1);
    assert.ok(fs.existsSync(resVoiceover[0].audioPath));
    // Both .wav and .json were retried 3 times (2 failures + 1 success)
    assert.equal(attemptsByDest.size, 2);
    for (const count of attemptsByDest.values()) {
      assert.equal(count, 3);
    }

    // 2. Non-canonical ffmpeg path reads tmpWav BEFORE renaming to absOutWav and retries EBUSY on final attempt
    const transcodeOut = path.join(tmpDir, 'transcoded.wav');
    const origReadFileSync = fs.readFileSync;
    const events = [];
    let transcodeRenameAttempts = 0;
    fs.readFileSync = function patchedReadFileSync(p, opts) {
      const sp = String(p);
      if (sp.startsWith(transcodeOut)) {
        events.push({ op: 'read', isTmp: sp.includes('.tmp-'), path: sp });
      }
      return origReadFileSync.call(fs, p, opts);
    };
    try {
      const resTranscode = await synthesizeHiggsV3Segment({
        text: 'Проверка чтения tmpWav до rename',
        outWavPath: transcodeOut,
        renameRetryDelayMs: 1,
        fetchImpl: async () => new Response(nonCanonicalWav, { status: 200 }),
        execFileSyncImpl: (cmd, args) => {
          if (cmd === 'ffmpeg') {
            fs.writeFileSync(args[args.length - 1], canonicalWav);
          }
          return '';
        },
        renameSyncImpl: (src, dst) => {
          transcodeRenameAttempts++;
          events.push({ op: 'rename', attempt: transcodeRenameAttempts, src, dst });
          // Fail first 7 attempts (maxAttempts=8) to verify boundary attempt === maxAttempts succeeds
          if (transcodeRenameAttempts < 8) {
            const err = new Error('Simulated EBUSY');
            err.code = 'EBUSY';
            throw err;
          }
          fs.renameSync(src, dst);
        },
      });
      assert.ok(resTranscode.durationSec > 0.5);
      assert.equal(transcodeRenameAttempts, 8);
      const firstReadIdx = events.findIndex((e) => e.op === 'read');
      const firstRenameIdx = events.findIndex((e) => e.op === 'rename');
      assert.ok(firstReadIdx >= 0 && firstRenameIdx > firstReadIdx, 'tmpWav must be read BEFORE renameSync');
      assert.equal(events[firstReadIdx].isTmp, true, 'readFileSync must target tmpWav, not absOutWav');
    } finally {
      fs.readFileSync = origReadFileSync;
    }

    // 3. Partial write failure on tmpAudio (.bin) must still unlink tmpAudio in finally
    const failDir = path.join(tmpDir, 'write-fail');
    fs.mkdirSync(failDir, { recursive: true });
    const origWriteFileSync = fs.writeFileSync;
    fs.writeFileSync = function patchedWriteFileSync(p, data, opts) {
      const sp = String(p);
      if (sp.endsWith('.bin') && sp.startsWith(path.resolve(failDir))) {
        origWriteFileSync.call(fs, p, Buffer.from('partial'));
        const err = new Error('Simulated ENOSPC while writing tmpAudio');
        err.code = 'ENOSPC';
        throw err;
      }
      return origWriteFileSync.call(fs, p, data, opts);
    };
    try {
      await assert.rejects(
        () => synthesizeHiggsV3Segment({
          text: 'Проверка очистки tmpAudio',
          outWavPath: path.join(failDir, 'broken.wav'),
          fetchImpl: async () => new Response(nonCanonicalWav, { status: 200 }),
          execFileSyncImpl: () => '',
        }),
        /ENOSPC/
      );
      const leftoverBins = fs.readdirSync(failDir).filter((f) => f.endsWith('.bin'));
      assert.deepEqual(leftoverBins, [], 'Partial .bin temp file must be cleaned up when writeFileSync throws');
    } finally {
      fs.writeFileSync = origWriteFileSync;
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
