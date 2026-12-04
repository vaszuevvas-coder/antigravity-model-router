import { makeTempDir, registerSuiteLifecycle } from './helpers/router-test-env.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  collectRoiTimeline,
  collectTelemetry,
  mergeRamSavingsIntoTelemetry,
} from '../sidecars/panel/lib/panel-telemetry-collectors.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');
const COLLECTORS_URL = pathToFileURL(
  path.resolve(REPO_ROOT, 'sidecars', 'panel', 'lib', 'panel-telemetry-collectors.mjs')
).href;

registerSuiteLifecycle(test);

test('AUD-466: mergeRamSavingsIntoTelemetry & collectTelemetry reject NaN/Infinity SOTA savings and sync live layerOps.ram when SOTA extra is 0', () => {
  const baseStats = {
    ramSavedTokens: 500,
    cpuSavedTokens: 50,
    gpuSavedTokens: 25,
    totalSavedTokens: 575,
    savingsBreakdown: { ram: 500, cpu: 50, gpu: 25 },
    layerOps: {
      ram: { slices: 2, searches: 1, contextPacks: 1, total: 4 },
      cpu: { drainLogs: 0, toonPayloads: 0, rerankCalls: 0, total: 0 },
      gpu: { distillCalls: 0, semanticSearches: 0, cacheHits: 0, total: 0 },
    },
  };

  // 1. Non-numeric, NaN, Infinity, and negative SOTA values must never poison totals
  for (const badRamStats of [
    { sotaSavedTokens: NaN },
    { sotaSavedTokens: Infinity },
    { sotaSavedTokens: 'corrupt' },
    { sotaSavedTokens: -999 },
    { savedTokensEstimate: 'not-a-number' },
    { savedTokensEstimate: Infinity },
    { sotaNonSliceSavedTokens: Infinity },
    { sota: { nonSliceSavedTokens: Infinity, savedTokensEstimate: NaN } },
  ]) {
    const merged = mergeRamSavingsIntoTelemetry(baseStats, badRamStats);
    assert.equal(Number.isFinite(merged.ramSavedTokens), true, `ramSavedTokens must be finite for ${JSON.stringify(badRamStats)}`);
    assert.equal(merged.ramSavedTokens, 500);
    assert.equal(merged.totalSavedTokens, 575);
    assert.equal(merged.savingsBreakdown.ram, 500);
  }

  // 2. collectTelemetry with bad ramStats must also stay finite
  const tmpBrain = makeTempDir('amr-aud466-brain-');
  const chatLog = path.join(tmpBrain, 'chat-1', '.system_generated', 'logs', 'transcript.jsonl');
  fs.mkdirSync(path.dirname(chatLog), { recursive: true });
  fs.writeFileSync(
    chatLog,
    JSON.stringify({ type: 'PLANNER_RESPONSE', input_tokens: 100, output_tokens: 20 }) + '\n',
    'utf8'
  );
  const telBad = collectTelemetry(120000, {
    skipGlobalGpuTelemetry: true,
    brainDirs: [tmpBrain],
    ramStats: { sotaSavedTokens: 'bad-val' },
  });
  assert.equal(Number.isFinite(telBad.ramSavedTokens), true);
  assert.equal(Number.isFinite(telBad.totalSavedTokens), true);
  assert.equal(telBad.ramSavedTokens, 0);

  // 3. Active live daemon slices/searches must sync into layerOps.ram even when sotaNonSliceSavedTokens === 0
  const syncedZeroExtra = mergeRamSavingsIntoTelemetry(
    {
      ramSavedTokens: 500,
      totalSavedTokens: 575,
      savingsBreakdown: { ram: 500, cpu: 50, gpu: 25 },
      layerOps: {
        ram: { slices: 2, searches: 1, contextPacks: 1, total: 4 },
      },
    },
    {
      sotaNonSliceSavedTokens: 0,
      slices: 12,
      searches: 5,
    }
  );
  assert.equal(syncedZeroExtra.ramSavedTokens, 500);
  assert.equal(syncedZeroExtra.totalSavedTokens, 575, 'Must preserve totalSavedTokens when extra SOTA tokens is 0');
  assert.equal(syncedZeroExtra.layerOps.ram.slices, 12);
  assert.equal(syncedZeroExtra.layerOps.ram.searches, 5);
  assert.equal(syncedZeroExtra.layerOps.ram.total, 18);

  // 4. Non-finite live slices/searches must not poison layerOps.ram
  const badOpsMerged = mergeRamSavingsIntoTelemetry(baseStats, {
    sotaNonSliceSavedTokens: 0,
    slices: Infinity,
    searches: NaN,
  });
  assert.equal(badOpsMerged, baseStats, 'Non-finite live ops with 0 extra should return original stats untouched');
});

test('AUD-465: collectRoiTimeline avoids persisting 0/0/0 slot on cold startup and still seeds historical transcripts when savings arrive', () => {
  const tmpRoot = makeTempDir('amr-aud465-');
  const cacheDir = path.join(tmpRoot, 'cache-fresh');
  const brainDir = path.join(tmpRoot, 'brain');
  const nowMs = Date.UTC(2026, 5, 15, 14, 30, 0);

  // Historical extension-active chat 2 days ago (not in the current hour)
  const histChatLogs = path.join(brainDir, 'hist-chat', '.system_generated', 'logs');
  fs.mkdirSync(histChatLogs, { recursive: true });
  const histTp = path.join(histChatLogs, 'transcript.jsonl');
  fs.writeFileSync(
    histTp,
    [
      JSON.stringify({ type: 'PLANNER_RESPONSE', input_tokens: 500, output_tokens: 100 }),
      JSON.stringify({ tool_calls: [{ name: 'mcp_antigravity-model-router_ram-memory_ram_slice', args: {} }] }),
    ].join('\n') + '\n',
    'utf8'
  );
  const twoDaysAgoSec = Math.floor((nowMs - 48 * 60 * 60 * 1000) / 1000);
  fs.utimesSync(histTp, twoDaysAgoSec, twoDaysAgoSec);

  // Poll 1: cold startup with 0/0/0 totals must NOT persist a 0/0/0 slot
  const coldPoll = collectRoiTimeline({
    cacheDir,
    nowMs,
    brainDirs: [brainDir],
    currentTelemetry: { savingsBreakdown: { ram: 0, cpu: 0, gpu: 0 } },
  });
  assert.equal(coldPoll.ok, true);
  assert.equal(coldPoll.firstActiveAt, null);
  assert.equal(
    fs.existsSync(path.join(cacheDir, 'roi-timeline.json')),
    false,
    'Fresh zero-total poll must not persist an empty 0/0/0 roi-timeline.json'
  );

  // Poll 2: 5 seconds later real savings arrive -> must seed historical transcript instead of spiking current hour
  const loadedPoll = collectRoiTimeline({
    cacheDir,
    nowMs: nowMs + 5_000,
    brainDirs: [brainDir],
    currentTelemetry: { savingsBreakdown: { ram: 9000, cpu: 3000, gpu: 1000 } },
  });
  const dayTotalAfterLoad = loadedPoll.scales.day.reduce((s, b) => s + b.total, 0);
  const weekTotalAfterLoad = loadedPoll.scales.week.reduce((s, b) => s + b.total, 0);
  assert.equal(dayTotalAfterLoad, 0, 'Historical 2-day-old chat savings must NOT spike into today 24h buckets');
  assert.equal(weekTotalAfterLoad, 13000, 'Historical 2-day-old chat savings must be seeded into the 7-day timeline');
  assert.equal(fs.existsSync(path.join(cacheDir, 'roi-timeline.json')), true);

  // Scenario B: Already-persisted v3 file containing only a 0/0/0 slot and 0/0/0 lastTotals must self-heal and seed
  const poisonedDir = path.join(tmpRoot, 'cache-zero-slot');
  fs.mkdirSync(poisonedDir, { recursive: true });
  fs.writeFileSync(
    path.join(poisonedDir, 'roi-timeline.json'),
    JSON.stringify({
      schemaVersion: 3,
      lastTotals: { ram: 0, cpu: 0, gpu: 0 },
      slots: [{ hourKey: '2026-06-15T14', ts: nowMs - 60_000, ram: 0, cpu: 0, gpu: 0 }],
    }),
    'utf8'
  );
  const recovered = collectRoiTimeline({
    cacheDir: poisonedDir,
    nowMs: nowMs + 10_000,
    brainDirs: [brainDir],
    currentTelemetry: { savingsBreakdown: { ram: 9000, cpu: 3000, gpu: 1000 } },
  });
  const recoveredDayTotal = recovered.scales.day.reduce((s, b) => s + b.total, 0);
  const recoveredWeekTotal = recovered.scales.week.reduce((s, b) => s + b.total, 0);
  assert.equal(recoveredDayTotal, 0, 'Zero-only existing slot must not block historical transcript seeding');
  assert.equal(recoveredWeekTotal, 13000, 'Recovered timeline must seed historical savings into 7-day buckets');
});

test('AUD-467: collectRoiTimeline preserves calendar days across DST transitions and aligns local 3h day buckets in non-whole-hour timezones', () => {
  const tmpRoot = makeTempDir('amr-aud467-');

  function runInTz(tz, scriptBody) {
    const out = execFileSync(
      process.execPath,
      ['--input-type=module', '-e', scriptBody],
      {
        env: { ...process.env, TZ: tz },
        encoding: 'utf8',
      }
    );
    return JSON.parse(out.trim());
  }

  // 1. America/New_York spring-forward: Sunday 2026-03-08 is a 23-hour day; Monday 2026-03-09 12:00 EDT
  const nySpring = runInTz(
    'America/New_York',
    `
      import { collectRoiTimeline } from ${JSON.stringify(COLLECTORS_URL)};
      const nowMs = new Date(2026, 2, 9, 12, 0, 0, 0).getTime();
      const res = collectRoiTimeline({
        cacheDir: ${JSON.stringify(path.join(tmpRoot, 'ny-spring'))},
        nowMs,
        persist: false,
        seedFromTranscripts: false,
        currentTelemetry: { savingsBreakdown: { ram: 1000, cpu: 0, gpu: 0 } },
      });
      console.log(JSON.stringify({
        tzOffsetSun: new Date(2026, 2, 8, 0, 0, 0, 0).getTimezoneOffset(),
        tzOffsetMon: new Date(2026, 2, 9, 0, 0, 0, 0).getTimezoneOffset(),
        weekLabels: res.scales.week.map((b) => b.labelEn),
        monthLabels: res.scales.month.map((b) => b.labelEn),
      }));
    `
  );
  // Sanity-check that Node honors TZ=America/New_York DST transition
  assert.notEqual(nySpring.tzOffsetSun, nySpring.tzOffsetMon, 'Subprocess must observe America/New_York spring-forward DST');
  assert.deepEqual(
    nySpring.weekLabels,
    ['Tue 03', 'Wed 04', 'Thu 05', 'Fri 06', 'Sat 07', 'Sun 08', 'Mon 09'],
    'Spring-forward DST must NOT drop Sun 08 or shift preceding days'
  );
  assert.deepEqual(
    nySpring.monthLabels,
    ['10.02–16.02', '17.02–23.02', '24.02–02.03', '03.03–09.03'],
    'Month 7-day rolling calendar ranges must not shift back by 1 day across spring-forward DST'
  );

  // 2. America/New_York fall-back: Sunday 2026-11-01 is a 25-hour day; Monday 2026-11-02 12:00 EST
  const nyFall = runInTz(
    'America/New_York',
    `
      import { collectRoiTimeline } from ${JSON.stringify(COLLECTORS_URL)};
      const nowMs = new Date(2026, 10, 2, 12, 0, 0, 0).getTime();
      const res = collectRoiTimeline({
        cacheDir: ${JSON.stringify(path.join(tmpRoot, 'ny-fall'))},
        nowMs,
        persist: false,
        seedFromTranscripts: false,
        currentTelemetry: { savingsBreakdown: { ram: 1000, cpu: 0, gpu: 0 } },
      });
      console.log(JSON.stringify({
        weekLabels: res.scales.week.map((b) => b.labelEn),
        monthLabels: res.scales.month.map((b) => b.labelEn),
      }));
    `
  );
  assert.deepEqual(
    nyFall.weekLabels,
    ['Tue 27', 'Wed 28', 'Thu 29', 'Fri 30', 'Sat 31', 'Sun 01', 'Mon 02'],
    'Fall-back DST must preserve all 7 consecutive calendar days'
  );
  assert.deepEqual(
    nyFall.monthLabels,
    ['06.10–12.10', '13.10–19.10', '20.10–26.10', '27.10–02.11'],
    'Month 7-day rolling calendar ranges must stay exact across fall-back DST'
  );

  // 3. Asia/Kolkata (UTC+5:30): day buckets must align to local 3-hour boundaries (not :30 mislabeled as :00)
  const kolkata = runInTz(
    'Asia/Kolkata',
    `
      import { collectRoiTimeline } from ${JSON.stringify(COLLECTORS_URL)};
      const nowMs = new Date(2026, 5, 15, 12, 15, 0, 0).getTime();
      const res = collectRoiTimeline({
        cacheDir: ${JSON.stringify(path.join(tmpRoot, 'kolkata'))},
        nowMs,
        persist: false,
        seedFromTranscripts: false,
        currentTelemetry: { savingsBreakdown: { ram: 2400, cpu: 0, gpu: 0 } },
      });
      console.log(JSON.stringify({
        tzOffset: new Date(nowMs).getTimezoneOffset(),
        dayPeriods: res.scales.day.map((b) => b.periodLabelEn),
        dayLabels: res.scales.day.map((b) => b.labelEn),
        lastBucketRam: res.scales.day[res.scales.day.length - 1].ram,
      }));
    `
  );
  assert.equal(kolkata.tzOffset, -330, 'Subprocess must observe Asia/Kolkata UTC+5:30 offset');
  assert.deepEqual(
    kolkata.dayPeriods,
    [
      '15:00–18:00',
      '18:00–21:00',
      '21:00–00:00',
      '00:00–03:00',
      '03:00–06:00',
      '06:00–09:00',
      '09:00–12:00',
      '12:00–15:00',
    ],
    'UTC+5:30 day buckets must align to local 3-hour boundaries with accurate HH:MM–HH:MM labels'
  );
  assert.equal(kolkata.lastBucketRam, 2400, '12:15 local savings must land in the 12:00–15:00 bucket');
});
