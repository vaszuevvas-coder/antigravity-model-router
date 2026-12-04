#!/usr/bin/env node
/**
 * @file benchmark-token-roi.mjs
 * @description Offline Token-Economy & Cache-Hit ROI benchmark for The Tunnel v4.0.9.
 * Measures real compression savings across RTK/ObsMasker, Dot-Path Config Flattening,
 * TOON tables, POSIX path normalization, AgentDiet waste pruning, and brain/ transcripts.
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { maskTerminalOutput } from '../core/obs-masker.mjs';
import { crushJsonArrayToToon, flattenNestedConfigToDotPaths, toPosixRelPath } from '../core/toon-formatter.mjs';
import { analyzeAgentDietTrajectoryWaste } from '../core/history-compactor.mjs';
import { resolveTunnelCacheDir } from '../core/cache-dir.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '..');

function readPackageVersion() {
  try {
    const pkg = JSON.parse(readFileSync(join(REPO_ROOT, 'package.json'), 'utf8'));
    if (pkg && typeof pkg.version === 'string' && pkg.version.trim()) {
      return pkg.version.trim();
    }
  } catch {}
  return '4.12.8';
}

export function readLiveGpuTelemetry(opts = {}) {
  const { skipGpuTelemetry = false } = opts && typeof opts === 'object' ? opts : {};
  if (skipGpuTelemetry) return null;
  const cacheOverride = typeof process.env.TUNNEL_CACHE_DIR === 'string' ? process.env.TUNNEL_CACHE_DIR.trim() : '';
  const isolateInstalled = process.env.TUNNEL_TEST_ISOLATE_INSTALLED === '1';
  const candidates = cacheOverride
    ? [join(resolveTunnelCacheDir(REPO_ROOT), 'gpu-telemetry.json')]
    : [
        ...(isolateInstalled
          ? []
          : [join(homedir(), '.gemini', 'config', 'plugins', 'antigravity-model-router', '.cache', 'gpu-telemetry.json')]),
        join(REPO_ROOT, '.cache', 'gpu-telemetry.json'),
      ];
  for (const fp of candidates) {
    if (!existsSync(fp)) continue;
    try {
      const data = JSON.parse(readFileSync(fp, 'utf8'));
      if (data && typeof data === 'object' && !Array.isArray(data)) return data;
    } catch {}
  }
  return null;
}

function estTokens(text = '') {
  return Math.max(0, Math.round(String(text || '').length / 3.8));
}

function collectTranscriptMetrics(maxSessions = 12, brainDirsOverride = null) {
  const rawMax = maxSessions === null || maxSessions === undefined || maxSessions === '' ? 12 : Number(maxSessions);
  const sessionLimit = Number.isFinite(rawMax) ? Math.max(0, Math.floor(rawMax)) : 12;
  if (sessionLimit === 0) {
    return {
      sessionsScanned: 0,
      totalInputTokens: 0,
      totalCacheReadTokens: 0,
      totalOutputTokens: 0,
      cacheHitRatePct: 0,
      ramToolCalls: 0,
      gpuToolCalls: 0,
    };
  }

  const isolateHostBrains = process.env.TUNNEL_TEST_ISOLATE_INSTALLED === '1';
  const geminiRoot = join(homedir(), '.gemini');
  const brainDirs = Array.isArray(brainDirsOverride)
    ? brainDirsOverride.filter((p) => typeof p === 'string' && p && existsSync(p))
    : isolateHostBrains
      ? []
      : ['antigravity', 'antigravity-ide', 'antigravity-cli']
          .map((d) => join(geminiRoot, d, 'brain'))
          .filter((p) => existsSync(p));

  const logs = [];
  for (const bDir of brainDirs) {
    try {
      for (const ent of readdirSync(bDir, { withFileTypes: true })) {
        if (!ent.isDirectory()) continue;
        const logPath = join(bDir, ent.name, '.system_generated', 'logs', 'transcript.jsonl');
        if (!existsSync(logPath)) continue;
        try {
          const st = statSync(logPath);
          if (st.isFile() && st.size > 0 && st.size <= 32 * 1024 * 1024) {
            logs.push({ path: logPath, mtimeMs: st.mtimeMs });
          }
        } catch {}
      }
    } catch {}
  }

  logs.sort((a, b) => b.mtimeMs - a.mtimeMs);
  const picked = logs.slice(0, sessionLimit);

  let sessionsScanned = 0;
  let totalInputTokens = 0;
  let totalCacheReadTokens = 0;
  let totalOutputTokens = 0;
  let ramToolCalls = 0;
  let gpuToolCalls = 0;

  const RAM_TOOL_RE = /(?:^|[^a-z0-9])ram_/i;
  const GPU_TOOL_RE = /(?:^|[^a-z0-9])gpu_/i;

  for (const item of picked) {
    try {
      const raw = readFileSync(item.path, 'utf8');
      const lines = raw.split(/\r?\n/).filter(Boolean);
      for (const line of lines) {
        let obj;
        try {
          obj = JSON.parse(line);
        } catch {
          continue;
        }
        if (!obj || typeof obj !== 'object') continue;
        if (Number.isFinite(obj.input_tokens) && obj.input_tokens > 0) totalInputTokens += obj.input_tokens;
        if (Number.isFinite(obj.cache_read_tokens) && obj.cache_read_tokens > 0) totalCacheReadTokens += obj.cache_read_tokens;
        if (Number.isFinite(obj.output_tokens) && obj.output_tokens > 0) totalOutputTokens += obj.output_tokens;
        if (Array.isArray(obj.tool_calls)) {
          for (const tc of obj.tool_calls) {
            const n = String(tc?.name || '');
            const lazyToolName = String(tc?.args?.ToolName || tc?.arguments?.ToolName || '');
            const isLazy = n.includes('call_mcp_tool');
            if (RAM_TOOL_RE.test(n) || (isLazy && RAM_TOOL_RE.test(lazyToolName))) {
              ramToolCalls++;
            }
            if (GPU_TOOL_RE.test(n) || (isLazy && GPU_TOOL_RE.test(lazyToolName))) {
              gpuToolCalls++;
            }
          }
        }
      }
      sessionsScanned++;
    } catch {}
  }

  const promptSum = totalInputTokens + totalCacheReadTokens;
  const cacheHitRatePct = promptSum > 0
    ? Math.min(100, Math.max(0, Number(((totalCacheReadTokens / promptSum) * 100).toFixed(1))))
    : 0;

  return {
    sessionsScanned,
    totalInputTokens,
    totalCacheReadTokens,
    totalOutputTokens,
    cacheHitRatePct,
    ramToolCalls,
    gpuToolCalls,
  };
}

/**
 * Runs deterministic SOTA token-compression fixtures + real local transcript ROI analysis.
 * @param {{ maxSessions?: number, brainDirs?: string[]|null }} [options={}]
 */
export function runTokenRoiBenchmark(opts = {}) {
  const { maxSessions = 12, brainDirs = null, skipGpuTelemetry = false } = opts && typeof opts === 'object' ? opts : {};
  // 1. Terminal test flood + spinners + internal frames
  const tapLines = [
    'Downloading weights... 20%\rDownloading weights... 65%\rDownloading weights... 100%',
    ...Array.from({ length: 80 }, (_, i) => `✔ suite check #${i + 1} verified (${(i + 1) * 0.4}ms)`),
    '✖ broken assertion in parser',
    'AssertionError: expected 1 to equal 2',
    '    at node:internal/test_runner/test:100:5',
    '    at node:internal/process/task_queues:95:5',
    '    at Object.<anonymous> (core/obs-masker.mjs:10:1)',
    'ℹ tests 81 | pass 80 | fail 1',
  ].join('\n');
  const obsRes = maskTerminalOutput(tapLines, 1, { workspaceRoot: REPO_ROOT });

  // 2. Deeply nested JSON config -> Dot-Path Flattening
  const nestedCfg = {
    runtime: {
      mcp: {
        ramMemory: {
          heapLimitMb: 8192,
          limits: { maxFiles: 30000, maxSingleMb: 8, watchDebounceMs: 120 },
        },
      },
      gpu: {
        ollama: {
          endpoint: { url: 'http://127.0.0.1:11434', keepAlive: '15m' },
          vram: { budgetMb: 14336, chatModel: 'gemma4:12b', embedModel: 'qwen3-embedding:4b' },
        },
      },
      cache: {
        prefix: { floorTokens: 4096, compactionThreshold: 120000 },
      },
    },
  };
  const rawCfgPretty = JSON.stringify(nestedCfg, null, 2);
  const dotRes = flattenNestedConfigToDotPaths(nestedCfg);

  // 3. Homogeneous JSON array -> TOON
  const rows = Array.from({ length: 40 }, (_, i) => ({
    id: i + 1,
    module: `core/mod-${i}.mjs`,
    status: i === 17 || i === 33 ? 'error' : 'ok',
    latencyMs: 12 + i,
    dependents: i % 5,
  }));
  const rawArrStr = JSON.stringify(rows, null, 2);
  const toonRes = crushJsonArrayToToon(rows, { tableName: 'modules' });

  // 4. Windows absolute paths -> POSIX relative paths
  const absPaths = Array.from({ length: 25 }, (_, i) =>
    `C:\\Users\\dev\\projects\\antigravity-model-router\\core\\module-${i}.mjs`
  );
  const posixPaths = absPaths.map((p) => toPosixRelPath(p, 'C:/Users/dev/projects/antigravity-model-router'));
  const absJoined = absPaths.join('\n');
  const posixJoined = posixPaths.join('\n');

  // 5. AgentDiet trajectory waste
  const simSteps = [
    { tool_calls: [{ name: 'read_file', args: { Path: 'core/router.mjs' } }], content: 'L1..L200 '.repeat(120) },
    { tool_calls: [{ name: 'read_file', args: { Path: 'core/router.mjs' } }], content: 'L1..L200 '.repeat(120) },
    { content: '✖ test failed\nAssertionError: mismatch\n' + 'stack '.repeat(80) },
    { tool_calls: [{ name: 'edit_file', args: { Path: 'core/router.mjs' } }], content: 'patched' },
    { content: '✔ all tests passed\nℹ fail 0' },
  ];
  const dietRes = analyzeAgentDietTrajectoryWaste(simSteps);
  const dietTotalTok = simSteps.reduce((s, st) => s + estTokens(st.content || ''), 0);

  const pillars = [
    {
      name: 'RTK + ObsMasker v2 (TAP + Frames + Spinners)',
      beforeTok: estTokens(tapLines),
      afterTok: estTokens(obsRes.masked),
    },
    {
      name: 'Dot-Path Config Flattening',
      beforeTok: estTokens(rawCfgPretty),
      afterTok: estTokens(dotRes.text),
    },
    {
      name: 'TOON Table Crusher',
      beforeTok: estTokens(rawArrStr),
      afterTok: estTokens(toonRes.toon),
    },
    {
      name: 'POSIX Relative Path Canonicalization',
      beforeTok: estTokens(absJoined),
      afterTok: estTokens(posixJoined),
    },
    {
      name: 'AgentDiet Superseded Trajectory Pruning',
      beforeTok: dietTotalTok,
      afterTok: Math.max(0, dietTotalTok - dietRes.estimatedPrunedTokens),
    },
  ].map((p) => {
    const savedTok = Math.max(0, p.beforeTok - p.afterTok);
    const reductionPct = p.beforeTok > 0 ? Number(((savedTok / p.beforeTok) * 100).toFixed(1)) : 0;
    return { ...p, savedTok, reductionPct };
  });

  const totalBeforeTok = pillars.reduce((s, p) => s + p.beforeTok, 0);
  const totalAfterTok = pillars.reduce((s, p) => s + p.afterTok, 0);
  const overallSavedPct = totalBeforeTok > 0
    ? Number((((totalBeforeTok - totalAfterTok) / totalBeforeTok) * 100).toFixed(1))
    : 0;

  const liveSessions = collectTranscriptMetrics(maxSessions, brainDirs);
  const gpuTelemetry = readLiveGpuTelemetry({ skipGpuTelemetry });

  return {
    ok: true,
    version: readPackageVersion(),
    pillars,
    overall: {
      beforeTok: totalBeforeTok,
      afterTok: totalAfterTok,
      savedTok: Math.max(0, totalBeforeTok - totalAfterTok),
      reductionPct: overallSavedPct,
    },
    liveSessions,
    gpuTelemetry,
  };
}

function formatRoiReport(res) {
  const version = res.version || readPackageVersion();
  const gpuTel = res.gpuTelemetry;
  const gpuOpsSuffix = gpuTel
    ? ` | GPU engine ops: ${(Number(gpuTel.semanticSearches) || 0) + (Number(gpuTel.distillCalls) || 0)} (saved ~${Number(gpuTel.savedTokensEstimate) || 0} tok)`
    : '';
  const lines = [
    `⚡ [The Tunnel v${version} — Token-Economy ROI Benchmark]`,
    ...res.pillars.map(
      (p) => `  • ${p.name}: ${p.beforeTok} -> ${p.afterTok} tok (-${p.reductionPct}%, saved ${p.savedTok} tok)`
    ),
    `  => Composite Fixture Compression: ${res.overall.beforeTok} -> ${res.overall.afterTok} tok (-${res.overall.reductionPct}%)`,
    `  => Live Brain Transcripts (${res.liveSessions.sessionsScanned} chats): Cache Hit ${res.liveSessions.cacheHitRatePct}% | RAM calls: ${res.liveSessions.ramToolCalls} | GPU calls: ${res.liveSessions.gpuToolCalls}${gpuOpsSuffix}`,
  ];
  return lines.join('\n');
}

const isMain = (() => {
  if (!process.argv[1]) return false;
  const self = resolve(fileURLToPath(import.meta.url));
  const arg = resolve(process.argv[1]);
  return process.platform === 'win32' ? self.toLowerCase() === arg.toLowerCase() : self === arg;
})();

export function parseTokenRoiCliArgs(args = []) {
  const list = Array.isArray(args) ? args : [];
  let asJson = false;
  let outFile = '';
  for (let i = 0; i < list.length; i++) {
    const a = String(list[i] ?? '');
    if (a === '--json') {
      asJson = true;
    } else if (a.startsWith('--output=')) {
      const val = a.slice('--output='.length).trim();
      if (!val) {
        throw new Error('Missing file path for --output=');
      }
      outFile = resolve(val);
    } else if (a === '--output' || a === '-o') {
      const next = i + 1 < list.length ? String(list[i + 1] ?? '').trim() : '';
      if (!next || next.startsWith('-')) {
        throw new Error(`Missing file path for ${a}`);
      }
      outFile = resolve(next);
      i++;
    }
  }
  return { asJson, outFile };
}

if (isMain) {
  let cli;
  try {
    cli = parseTokenRoiCliArgs(process.argv.slice(2));
  } catch (err) {
    console.error(`Usage error: ${err.message}`);
    process.exit(1);
  }
  const report = runTokenRoiBenchmark();
  const rendered = cli.asJson ? JSON.stringify(report, null, 2) : formatRoiReport(report);
  if (cli.outFile) {
    try {
      if (existsSync(cli.outFile) && statSync(cli.outFile).isDirectory()) {
        console.error(`Output error: target path is a directory: ${cli.outFile}`);
        process.exit(1);
      }
      mkdirSync(dirname(cli.outFile), { recursive: true });
      writeFileSync(cli.outFile, rendered + '\n', 'utf8');
    } catch (err) {
      console.error(`Output error: failed to write "${cli.outFile}": ${err?.message || err}`);
      process.exit(1);
    }
  } else {
    console.log(rendered);
  }
}
