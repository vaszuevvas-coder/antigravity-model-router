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
  gpuStatusPanelCache,
  invalidateGpuStatusPanelCache,
  invalidateRamCacheStatusCache,
  mergeRamSavingsIntoTelemetry,
  repairZeroRamSlotsFromTranscripts,
  resetSidecarOllamaAutoStartForTest,
  safeGetGpuStatus,
  safeGetRamCacheStatus,
} from '../sidecars/panel/lib/panel-telemetry-collectors.mjs';
import { panelRuntime } from '../sidecars/panel/lib/panel-state-skills.mjs';
import { RamMemoryEngine } from '../core/ram-memory-engine.mjs';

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

test('RAM telemetry ledger stays monotonic across chat removal and RAM daemon restarts', () => {
  const tmpRoot = makeTempDir('amr-ram-ledger-');
  const brainDir = path.join(tmpRoot, 'brain');
  const ledgerCacheDir = path.join(tmpRoot, 'cache');

  const chatALogs = path.join(brainDir, 'chat-a', '.system_generated', 'logs');
  const chatBLogs = path.join(brainDir, 'chat-b', '.system_generated', 'logs');
  fs.mkdirSync(chatALogs, { recursive: true });
  fs.mkdirSync(chatBLogs, { recursive: true });

  const chatATp = path.join(chatALogs, 'transcript.jsonl');
  const chatBTp = path.join(chatBLogs, 'transcript.jsonl');
  fs.writeFileSync(
    chatATp,
    [
      JSON.stringify({ type: 'PLANNER_RESPONSE', input_tokens: 400, output_tokens: 100 }),
      JSON.stringify({
        tool_calls: [
          { name: 'mcp_antigravity-model-router_ram-memory_ram_slice', args: {} },
          { name: 'mcp_antigravity-model-router_ram-memory_ram_search', args: {} },
        ],
      }),
    ].join('\n') + '\n',
    'utf8'
  );
  fs.writeFileSync(
    chatBTp,
    [
      JSON.stringify({ type: 'PLANNER_RESPONSE', input_tokens: 500, output_tokens: 100 }),
      JSON.stringify({
        tool_calls: [
          { name: 'mcp_antigravity-model-router_ram-memory_ram_context_pack', args: {} },
        ],
      }),
    ].join('\n') + '\n',
    'utf8'
  );

  // Initial scan captures both chats: 900 + 650 + 1400 = 2950 tokens
  const tel1 = collectTelemetry(120000, {
    skipGlobalGpuTelemetry: true,
    brainDirs: [brainDir],
    ramTelemetryCacheDir: ledgerCacheDir,
  });
  assert.equal(tel1.ramSavedTokens, 2950);
  assert.equal(tel1.layerOps.ram.total, 3);

  // Removing old chat-a must NOT decrease cumulative RAM savings
  fs.rmSync(path.join(brainDir, 'chat-a'), { recursive: true, force: true });
  const tel2 = collectTelemetry(120000, {
    skipGlobalGpuTelemetry: true,
    brainDirs: [brainDir],
    ramTelemetryCacheDir: ledgerCacheDir,
  });
  assert.equal(tel2.ramSavedTokens, 2950, 'Evicted/deleted chat RAM savings must remain preserved in ram-telemetry.json');
  assert.equal(tel2.layerOps.ram.total, 3);

  // Daemon SOTA savings must accumulate monotonically across PID restart & temporary offline null
  const m1 = mergeRamSavingsIntoTelemetry(
    tel2,
    { pid: 1001, sotaNonSliceSavedTokens: 4000 },
    { persistSotaLedger: true, ramTelemetryCacheDir: ledgerCacheDir, nowMs: 1_700_000_000_000 }
  );
  assert.equal(m1.ramSavedTokens, 2950 + 4000);

  // Temporary offline daemon (null / 0) must not drop SOTA savings
  const mOffline = mergeRamSavingsIntoTelemetry(
    tel2,
    null,
    { persistSotaLedger: true, ramTelemetryCacheDir: ledgerCacheDir, nowMs: 1_700_000_040_000 }
  );
  assert.equal(mOffline.ramSavedTokens, 2950 + 4000, 'Offline RAM daemon must keep lifetime SOTA savings');

  // Daemon restarts on new PID 2002 and earns +1500 new SOTA tokens -> lifetime = 5500
  const mRestart = mergeRamSavingsIntoTelemetry(
    tel2,
    { pid: 2002, sotaNonSliceSavedTokens: 1500 },
    { persistSotaLedger: true, ramTelemetryCacheDir: ledgerCacheDir, nowMs: 1_700_000_080_000 }
  );
  assert.equal(mRestart.ramSavedTokens, 2950 + 5500, 'New daemon PID must add on top of prior lifetime SOTA savings');
});

test('collectRoiTimeline heals sustained moderate baseline drops (<1.5x) without fake spikes and repairs zero-RAM gaps', () => {
  const tmpRoot = makeTempDir('amr-roi-dip-heal-');
  const cacheDir = path.join(tmpRoot, 'cache');
  fs.mkdirSync(cacheDir, { recursive: true });
  const nowMs = Date.UTC(2026, 11, 7, 9, 0, 0);

  // Simulate stuck timeline: lastTotals.ram = 28.6M while curRam dropped to 20.16M (1.42x < 1.5x)
  fs.writeFileSync(
    path.join(cacheDir, 'roi-timeline.json'),
    JSON.stringify({
      schemaVersion: 3,
      lastTotals: { ram: 28_615_300, cpu: 42_968_040, gpu: 1_797_430 },
      slots: [
        { hourKey: '2026-12-07T08', ts: nowMs - 3600_000, ram: 0, cpu: 300_000, gpu: 20_000 },
      ],
    }),
    'utf8'
  );

  // Poll 1: dip starts -> 0 delta (grace window protects against transient dips)
  const p1 = collectRoiTimeline({
    cacheDir,
    nowMs,
    seedFromTranscripts: false,
    currentTelemetry: { savingsBreakdown: { ram: 20_160_000, cpu: 42_968_040, gpu: 1_797_430 } },
  });
  const dayRam1 = p1.scales.day.reduce((s, b) => s + b.ram, 0);
  assert.equal(dayRam1, 0, 'First dip poll must not emit a fake spike');

  // Poll 2 (+2 min, still inside 5-min grace): remains 0
  const p2 = collectRoiTimeline({
    cacheDir,
    nowMs: nowMs + 2 * 60_000,
    seedFromTranscripts: false,
    currentTelemetry: { savingsBreakdown: { ram: 20_165_000, cpu: 42_968_040, gpu: 1_797_430 } },
  });
  assert.equal(p2.scales.day.reduce((s, b) => s + b.ram, 0), 0);

  // Poll 3 (+6 min, sustained dip confirmed): heals baseline to 20_160_000 and records ONLY genuine +25_000 growth
  const p3 = collectRoiTimeline({
    cacheDir,
    nowMs: nowMs + 6 * 60_000,
    seedFromTranscripts: false,
    currentTelemetry: { savingsBreakdown: { ram: 20_185_000, cpu: 42_968_040, gpu: 1_797_430 } },
  });
  assert.equal(p3.scales.day.reduce((s, b) => s + b.ram, 0), 25_000, 'Sustained dip must heal and record only genuine delta');
  const savedAfterHeal = JSON.parse(fs.readFileSync(path.join(cacheDir, 'roi-timeline.json'), 'utf8'));
  assert.equal(savedAfterHeal.lastTotals.ram, 20_185_000, 'Healed baseline must be persisted to disk (not overwritten by stale high-water mark)');

  // Poll 4 (+8 min): subsequent RAM growth flows normally into hourly buckets
  const p4 = collectRoiTimeline({
    cacheDir,
    nowMs: nowMs + 8 * 60_000,
    seedFromTranscripts: false,
    currentTelemetry: { savingsBreakdown: { ram: 20_215_000, cpu: 42_968_040, gpu: 1_797_430 } },
  });
  assert.equal(p4.scales.day.reduce((s, b) => s + b.ram, 0), 55_000);

  // Scenario B: repairZeroRamSlotsFromTranscripts restores missing zero-RAM slots without altering CPU/GPU or non-zero RAM
  const repairCache = path.join(tmpRoot, 'repair-cache');
  const repairBrain = path.join(tmpRoot, 'repair-brain');
  fs.mkdirSync(repairCache, { recursive: true });
  const recentChatLogs = path.join(repairBrain, 'recent-chat', '.system_generated', 'logs');
  fs.mkdirSync(recentChatLogs, { recursive: true });
  const recentTp = path.join(recentChatLogs, 'transcript.jsonl');
  fs.writeFileSync(
    recentTp,
    [
      JSON.stringify({ type: 'PLANNER_RESPONSE', input_tokens: 500, output_tokens: 100 }),
      JSON.stringify({
        tool_calls: [
          { name: 'mcp_antigravity-model-router_ram-memory_ram_slice', args: {} },
          { name: 'mcp_antigravity-model-router_ram-memory_ram_slice', args: {} },
          { name: 'mcp_antigravity-model-router_ram-memory_ram_search', args: {} },
        ],
      }),
    ].join('\n') + '\n',
    'utf8'
  );
  const slotTs = nowMs - 2 * 3600_000;
  const slotDate = new Date(slotTs);
  const pad2 = (n) => String(n).padStart(2, '0');
  const slotHourKey = `${slotDate.getFullYear()}-${pad2(slotDate.getMonth() + 1)}-${pad2(slotDate.getDate())}T${pad2(slotDate.getHours())}`;
  fs.utimesSync(recentTp, Math.floor(slotTs / 1000), Math.floor(slotTs / 1000));

  fs.writeFileSync(
    path.join(repairCache, 'roi-timeline.json'),
    JSON.stringify({
      schemaVersion: 3,
      lastTotals: { ram: 28_615_300, cpu: 100_000, gpu: 50_000 },
      slots: [
        { hourKey: '2026-12-01T09', ts: nowMs - 6 * 86400_000, ram: 86_750, cpu: 80_000, gpu: 0 },
        { hourKey: slotHourKey, ts: slotTs, ram: 0, cpu: 15_000, gpu: 5_000 },
      ],
    }),
    'utf8'
  );

  const rep = repairZeroRamSlotsFromTranscripts({
    cacheDir: repairCache,
    brainDirs: [repairBrain],
    nowMs,
    currentRamTotal: 20_160_000,
  });
  assert.equal(rep.ok, true);
  assert.equal(rep.repairedSlots, 1);
  assert.equal(rep.addedRamTokens, 2450); // 2*900 + 650
  assert.equal(rep.nextLastRam, 20_160_000);

  const repairedDoc = JSON.parse(fs.readFileSync(path.join(repairCache, 'roi-timeline.json'), 'utf8'));
  const targetSlot = repairedDoc.slots.find((s) => s.hourKey === slotHourKey);
  assert.equal(targetSlot.ram, 2450);
  assert.equal(targetSlot.cpu, 15_000, 'CPU slot must stay untouched');
  assert.equal(targetSlot.gpu, 5_000, 'GPU slot must stay untouched');
  const oldSlot = repairedDoc.slots.find((s) => s.hourKey === '2026-12-01T09');
  assert.equal(oldSlot.ram, 86_750, 'Already non-zero RAM slot must stay untouched');

  // Scenario C: one-time overflow ledger bootstrap jump must advance lastTotals.ram without spiking current hour
  const bootRes = collectRoiTimeline({
    cacheDir: repairCache,
    nowMs: nowMs + 120_000,
    seedFromTranscripts: false,
    currentTelemetry: {
      ramBootstrapDeltaTokens: 15_000_000,
      savingsBreakdown: { ram: 35_160_000, cpu: 100_000, gpu: 50_000 },
    },
  });
  assert.equal(
    bootRes.scales.day.reduce((s, b) => s + b.ram, 0),
    2450,
    'Historical overflow bootstrap tokens must NOT spike into today 24h bucket'
  );
  const afterBootDoc = JSON.parse(fs.readFileSync(path.join(repairCache, 'roi-timeline.json'), 'utf8'));
  assert.equal(afterBootDoc.lastTotals.ram, 35_160_000, 'lastTotals.ram must absorb bootstrap jump cleanly');
});

test('Regression: safeGetGpuStatus preserves loaded VRAM across transient /api/ps timeouts but drops immediately on ECONNREFUSED or VRAM collapse', async () => {
  const prevGpu = panelRuntime.coreLocalGpu;
  const prevGpuMtime = panelRuntime.coreLocalGpuMtimeMs;
  invalidateGpuStatusPanelCache();
  resetSidecarOllamaAutoStartForTest();

  let snapToReturn = null;
  let autoStartCalls = 0;

  try {
    panelRuntime.coreLocalGpuMtimeMs = Number(fs.statSync(path.resolve(REPO_ROOT, 'core/local-gpu-engine.mjs')).mtimeMs) || 0;
    panelRuntime.coreLocalGpu = {
      getGpuStatusSnapshot: async () => snapToReturn,
      ensureOllamaRunning: async () => {
        autoStartCalls += 1;
        return { ok: false, running: false };
      },
      probeNvidiaGpu: () => snapToReturn?.hardware || null,
      getGpuLiveActivity: () => null,
    };

    // 1. Healthy baseline snapshot with loaded model
    snapToReturn = {
      config: { gpuEnabled: true, gpuAutoStart: true, gpuMaxVramMb: 16384 },
      hardware: { available: true, vramReliable: true, usedMb: 14500, freeMb: 1876, totalMb: 16376 },
      ollama: {
        installed: true,
        running: true,
        tagsProbeOk: true,
        psProbeOk: true,
        probeConnRefused: false,
        downloadedModels: [{ name: 'gemma4:12b', sizeGb: 7.47 }],
        loadedModels: [{ name: 'gemma4:12b', vramMb: 9800 }],
        loadedVramMb: 9800,
      },
    };
    const healthy = await safeGetGpuStatus({ force: false });
    assert.equal(healthy.ollama.running, true);
    assert.equal(healthy.ollama.loadedVramMb, 9800);

    // Expire panel TTL (2.5s) while keeping healthy grace active
    gpuStatusPanelCache.ts = Date.now() - 5000;

    // 2. Partial timeout: /api/tags OK, /api/ps timed out while GPU VRAM still 14.5 GB
    snapToReturn = {
      config: { gpuEnabled: true, gpuAutoStart: true, gpuMaxVramMb: 16384 },
      hardware: { available: true, vramReliable: true, usedMb: 14500, freeMb: 1876, totalMb: 16376 },
      ollama: {
        installed: true,
        running: true,
        tagsProbeOk: true,
        psProbeOk: false,
        probeConnRefused: false,
        downloadedModels: [{ name: 'gemma4:12b', sizeGb: 7.47 }],
        loadedModels: [],
        loadedVramMb: 0,
      },
    };
    const partialTimeout = await safeGetGpuStatus({ force: false });
    assert.equal(partialTimeout.ollama.running, true);
    assert.equal(partialTimeout.ollama.loadedVramMb, 9800, 'Partial /api/ps timeout must preserve loadedVramMb');
    assert.equal(partialTimeout.ollama.loadedModels.length, 1);
    assert.equal(partialTimeout.ollama.probeGraceApplied, true);

    // 3. Full timeout (both /api/tags and /api/ps timed out, NOT ECONNREFUSED) -> keep running & skip redundant auto-start
    gpuStatusPanelCache.ts = Date.now() - 5000;
    snapToReturn = {
      config: { gpuEnabled: true, gpuAutoStart: true, gpuMaxVramMb: 16384 },
      hardware: { available: true, vramReliable: true, usedMb: 14400, freeMb: 1976, totalMb: 16376 },
      ollama: {
        installed: true,
        running: false,
        tagsProbeOk: false,
        psProbeOk: false,
        probeConnRefused: false,
        downloadedModels: [],
        loadedModels: [],
        loadedVramMb: 0,
      },
    };
    const fullTimeout = await safeGetGpuStatus({ force: false, autoStartIfOffline: true, allowAutoStartInTests: true });
    assert.equal(fullTimeout.ollama.running, true, 'Transient full timeout must keep running=true within grace');
    assert.equal(fullTimeout.ollama.loadedVramMb, 9800);
    assert.equal(autoStartCalls, 0, 'Transient timeout within grace must not spawn redundant ollama serve');

    // 4. VRAM collapse (usedMb=120 MB) -> do NOT fake loaded models
    gpuStatusPanelCache.ts = Date.now() - 5000;
    snapToReturn = {
      config: { gpuEnabled: true, gpuAutoStart: false, gpuMaxVramMb: 16384 },
      hardware: { available: true, vramReliable: true, usedMb: 120, freeMb: 16256, totalMb: 16376 },
      ollama: {
        installed: true,
        running: true,
        tagsProbeOk: true,
        psProbeOk: false,
        probeConnRefused: false,
        downloadedModels: [{ name: 'gemma4:12b', sizeGb: 7.47 }],
        loadedModels: [],
        loadedVramMb: 0,
      },
    };
    const collapsed = await safeGetGpuStatus({ force: false });
    assert.equal(collapsed.ollama.loadedVramMb, 0, 'Collapsed hardware VRAM must not be masked by stale loadedModels');

    // 5. Hard ECONNREFUSED -> immediately offline & clears grace
    gpuStatusPanelCache.ts = Date.now() - 5000;
    snapToReturn = {
      config: { gpuEnabled: true, gpuAutoStart: true, gpuMaxVramMb: 16384 },
      hardware: { available: true, vramReliable: true, usedMb: 14400, freeMb: 1976, totalMb: 16376 },
      ollama: {
        installed: true,
        running: false,
        tagsProbeOk: false,
        psProbeOk: false,
        probeConnRefused: true,
        downloadedModels: [],
        loadedModels: [],
        loadedVramMb: 0,
      },
    };
    const refused = await safeGetGpuStatus({ force: false, autoStartIfOffline: true, allowAutoStartInTests: true });
    assert.equal(refused.ollama.running, false, 'ECONNREFUSED must immediately report Ollama offline');
    assert.equal(refused.ollama.loadedVramMb, 0);
    assert.equal(autoStartCalls, 1, 'ECONNREFUSED must trigger auto-start when configured');
  } finally {
    panelRuntime.coreLocalGpu = prevGpu;
    panelRuntime.coreLocalGpuMtimeMs = prevGpuMtime;
    invalidateGpuStatusPanelCache();
    resetSidecarOllamaAutoStartForTest();
  }
});

test('Regression: safeGetRamCacheStatus holds grace snapshot on transient locked ram-daemon.json & UI/engine protect RAM telemetry', async () => {
  const http = await import('node:http');
  const tmpCache = makeTempDir('amr-ram-grace-cache-');
  const prevCacheOverride = process.env.TUNNEL_CACHE_DIR;
  let srv = null;

  try {
    process.env.TUNNEL_CACHE_DIR = tmpCache;
    invalidateRamCacheStatusCache();

    const token = 'test-ram-grace-token';
    srv = http.createServer((req, res) => {
      if (req.url === '/health' && req.headers['x-ram-token'] === token) {
        res.writeHead(200, { 'Content-Type': 'application/json' });
        res.end(
          JSON.stringify({
            ok: true,
            pid: process.pid,
            stats: {
              budgetMb: 24576,
              cacheUsedMb: 420.5,
              hits: 42,
              slices: 18,
              searches: 12,
              buckets: Array.from({ length: 32 }, (_, idx) => ({ idx, mb: idx === 0 ? 12.5 : 0, files: idx === 0 ? 8 : 0, topDir: idx === 0 ? 'core' : '' })),
              workspaces: [{ workspace: tmpCache, files: 8, cacheMb: 420.5 }],
            },
          })
        );
        return;
      }
      res.writeHead(404);
      res.end();
    });
    await new Promise((resolve) => srv.listen(0, '127.0.0.1', resolve));
    const port = srv.address().port;

    const daemonFile = path.join(tmpCache, 'ram-daemon.json');
    fs.writeFileSync(daemonFile, JSON.stringify({ pid: process.pid, port, token }), 'utf8');

    const liveSnap = await safeGetRamCacheStatus({ ramCacheEnabled: true, ramMaxBudgetMb: 24576 });
    assert.equal(liveSnap.active, true);
    assert.equal(liveSnap.cacheUsedMb, 420.5);
    assert.equal(liveSnap.buckets.length, 32);

    // Simulate transient mid-write / truncated JSON while daemon PID is still alive
    fs.writeFileSync(daemonFile, '{truncated', 'utf8');
    const graceSnap = await safeGetRamCacheStatus({ ramCacheEnabled: true, ramMaxBudgetMb: 24576 });
    assert.equal(graceSnap.active, true, 'Transient corrupt/locked ram-daemon.json must preserve active RAM grace snapshot while PID is alive');
    assert.equal(graceSnap.cacheUsedMb, 420.5);
    assert.equal(graceSnap.buckets.length, 32);

    // Verify UI applyHwLiveFastPayload preserves populated buckets across transient active:false ticks
    const uiSrc = fs.readFileSync(path.join(REPO_ROOT, 'sidecars', 'panel', 'ui-src', 'js', '03-hardware-gpu.js'), 'utf8');
    assert.match(uiSrc, /hasPopulatedPrevBuckets/, 'UI must guard populated RAM buckets against transient empty [] live ticks');

    // Verify RamMemoryEngine sets per-workspace co-change backoff when git log fails in a broken .git dir
    const brokenGitWs = makeTempDir('amr-broken-git-');
    fs.mkdirSync(path.join(brokenGitWs, '.git'), { recursive: true });
    fs.writeFileSync(path.join(brokenGitWs, 'a.mjs'), 'export const a = 1;\n', 'utf8');
    const engine = new RamMemoryEngine({ budgetMb: 128, sqliteKnowledgeEnabled: false });
    try {
      engine.warmWorkspace(brokenGitWs, { startWatcher: false });
      const ws = engine.getOrCreateWorkspace(brokenGitWs);
      engine._collectTrajectoryNeighbors(ws, ['a.mjs'], { includeCoChange: true });
      assert.ok(Number(ws.coChangeFailUntilTs || 0) > Date.now(), 'Failed git co-change must activate per-workspace backoff');
    } finally {
      engine.close();
    }
  } finally {
    if (srv) await new Promise((resolve) => srv.close(resolve));
    if (prevCacheOverride === undefined) delete process.env.TUNNEL_CACHE_DIR;
    else process.env.TUNNEL_CACHE_DIR = prevCacheOverride;
    invalidateRamCacheStatusCache();
  }
});


