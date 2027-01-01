#!/usr/bin/env node
/**
 * @file ag-cli.mjs
 * @description Universal Terminal AI Toolkit (Gemini 4 Hydrogen / Neon / Carbon + Orchestrator Edition).
 * Exposes all Gen-3 SOTA token-saving & self-healing mechanisms via a single CLI
 * for terminal coding agents, scripts, and Batch API workflows.
 */

import fs from 'node:fs';
import * as nodeModule from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import * as repoMapper from './repo-mapper.mjs';
import {
  getCompactRankedRepoMap,
  extractGoldContextSlices,
  findReverseImporters,
  verifyImportContracts,
  findSymbolUsagesAcrossRepo,
  diffRepoChronos,
  findDeadExports,
  buildArchitectPlanDossier
} from './repo-mapper.mjs';
import { applySearchReplace, applySymbolReplacement, computePatchedContent, computeSymbolReplacement } from './diff-patcher.mjs';
import { maskTerminalOutput, maskTerminalOutputSmart } from './obs-masker.mjs';
import { verifyContentSyntax, verifyFileSyntax, runImpactedMicroTests } from './auto-verifier.mjs';
import { createShadowCheckpoint, rollbackCheckpoint, listCheckpoints } from './shadow-guard.mjs';
import { formatPitfallsForSessionStart, recordPitfall } from './pitfall-ledger.mjs';
import { formatHandoffForSessionStart, recordHandoffAction } from './session-handoff.mjs';
import { estimateTaskGradeAndThinkingBudget, compileUserIntentToTechSpec } from './tool-pruner.mjs';
import { recordModelOutcome, getBayesianSummary } from './bayesian-router.mjs';
import { resolveComboFailoverTarget } from './quota-pacer.mjs';
import { checkCommandSecurity, checkFileSecurity, redactSecretsInText } from './security-guard.mjs';
import { resolveTunnelCacheDir } from './cache-dir.mjs';
import { recordErrorFingerprint, recordCleanSuccess, getCircuitState } from './circuit-breaker.mjs';
import { getRouterStatusSummary } from './router-cli.mjs';
import {
  distillLocalFile,
  distillText,
  ensureEmbedModelWarm,
  getGpuStatusSnapshot,
  indexWorkspaceVectors,
  isGpuChatEnabled,
  isGpuEmbedEnabled,
  isGpuModelDisabled,
  loadGpuConfig,
  runLocalProjectChat,
  unloadAllModels,
} from './local-gpu-engine.mjs';
import { RamMemoryEngine } from './ram-memory-engine.mjs';
import { formatSemanticSearchHeader } from './ram-memory-mcp.mjs';
import { ingestRuntimeFault } from './runtime-wiretap.mjs';
import { extractVariableSlice } from '../skills/program-slicer-ocd/scripts/slice-variable.mjs';
import { runCodemod } from '../skills/ast-codemod-refactor/scripts/run-codemod.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = path.join(__dirname, '..');

try {
  if (!process.env.NODE_TEST_CONTEXT && process.env.TUNNEL_DISABLE_COMPILE_CACHE !== '1' && typeof nodeModule.enableCompileCache === 'function') {
    nodeModule.enableCompileCache(path.join(resolveTunnelCacheDir(PLUGIN_ROOT), 'v8-compile-cache'));
  }
} catch {}

function loadCliRouterState() {
  const installedStateFile = path.join(os.homedir(), '.gemini', 'config', 'plugins', 'antigravity-model-router', 'router-state.json');
  const localStateFile = path.join(__dirname, '..', 'router-state.json');
  const envState = typeof process.env.TUNNEL_TEST_STATE_PATH === 'string' && process.env.TUNNEL_TEST_STATE_PATH.trim()
    ? path.resolve(process.env.TUNNEL_TEST_STATE_PATH.trim())
    : '';
  const isolateInstalled = process.env.TUNNEL_TEST_ISOLATE_INSTALLED === '1';
  const candidates = envState
    ? [envState]
    : (isolateInstalled ? [localStateFile] : [installedStateFile, localStateFile]);

  let fallbackState = {};
  for (const stateFile of candidates) {
    try {
      if (!fs.existsSync(stateFile)) continue;
      const st = JSON.parse(fs.readFileSync(stateFile, 'utf8').replace(/^\uFEFF/, ''));
      if (st && typeof st === 'object' && !Array.isArray(st)) {
        if (st.onboardingCompleted !== false || st.hardwareProfiled !== false || envState || isolateInstalled) {
          return st;
        }
        fallbackState = st;
      }
    } catch {}
  }
  return fallbackState;
}

function mapModelToGemini4Route(grade, recommendedModel = '', { batch = false, subscriptionTier = 'pro' } = {}) {
  const isUltra = subscriptionTier === 'ultra';
  const batchNote = batch
    ? ' | Batch API (-50%): $0.75/$3.75 (Helium/Hydrogen), $1.50/$7.50 (Neon)'
    : ' | Implicit Cache >=4096 tok prefix & >=2050 tok turn delta';
  if (grade === 'L' || grade === 'XL' || recommendedModel === 'pro') {
    return {
      primary: isUltra
        ? 'Orchestrator (Neon · High/XHigh) / Orchestrator (Carbon · High) / gemini-4-neon (XHigh)'
        : 'Orchestrator (Neon · High/XHigh) / gemini-4-neon (XHigh)',
      scout: 'gemini-flash-lite (scout) / gemini-helium (Medium/High) or gemini-4-neon (Medium) (workers)',
      mode: isUltra
        ? `Planner (Neon · High / Carbon · High) + Executor (Helium · Medium/High)${batch ? ' [Batch Mode]' : ''}`
        : `Planner (Neon · High) + Executor (Helium · Medium/High)${batch ? ' [Batch Mode]' : ''}`,
      thinkingBudget: `Unthrottled Compact EN Thinking (set max_output_tokens >= 32768; preserve thoughtSignature)${batchNote}`,
    };
  }
  if (grade === 'M') {
    return {
      primary: 'gemini-helium (Medium/High) at $1.50/$7.50 (-40% output tokens vs Hydrogen; escalate to Neon · High $3/$15 only on Deep/Blast)',
      scout: 'gemini-flash-lite',
      mode: `Direct Helium Editor + CLI Guardrails${batch ? ' [Batch Mode]' : ''}`,
      thinkingBudget: `Compact EN Thinking (medium/high default; preserve thoughtSignature)${batchNote}`,
    };
  }
  return {
    primary: 'gemini-helium (Medium)',
    scout: 'none (Zero-Turn CLI)',
    mode: `Single-Shot Fast Helium${batch ? ' [Batch Mode]' : ''}`,
    thinkingBudget: `Minimal/Medium EN Thinking${batchNote}`,
  };
}

function resolveRepoRootForFile(targetPath, fallbackDir = process.cwd()) {
  const absTarget = path.resolve(targetPath);
  let cur = path.dirname(absTarget);
  for (let i = 0; i < 16; i++) {
    if (fs.existsSync(path.join(cur, '.git')) || fs.existsSync(path.join(cur, 'package.json'))) {
      return cur;
    }
    const parent = path.dirname(cur);
    if (!parent || parent === cur) break;
    cur = parent;
  }
  const absFallback = path.resolve(fallbackDir);
  const rel = path.relative(absFallback, absTarget);
  if (rel && !rel.startsWith('..') && !path.isAbsolute(rel)) {
    return absFallback;
  }
  return path.dirname(absTarget);
}

function resolveTargetAgainstRoot(targetFile, rootDir) {
  if (path.isAbsolute(targetFile)) return path.resolve(targetFile);
  const candidate = path.resolve(rootDir, targetFile);
  return fs.existsSync(candidate) ? candidate : path.resolve(targetFile);
}

const RUN_SECURITY_META_RE = /[\s"'`\u2018\u2019\u201A\u201B;|&<>(){}$*?#%!^\r\n]/;
const PS_SINGLE_QUOTE_RE = /['\u2018\u2019\u201A\u201B]/g;

export function quoteRunTokenForSecurity(tok) {
  const s = String(tok ?? '');
  if (!s) return "''";
  if (!RUN_SECURITY_META_RE.test(s)) return s;
  return `'${s.replace(/'/g, "''")}'`;
}

export function buildRunShellCommand(cmdTokens = [], { isWin = process.platform === 'win32' } = {}) {
  const tokens = Array.isArray(cmdTokens) ? cmdTokens.map((t) => String(t ?? '')) : [];
  if (tokens.length === 0) return '';
  if (tokens.length === 1) return tokens[0];
  const quoted = tokens.map((s) => (
    isWin
      ? `'${s.replace(PS_SINGLE_QUOTE_RE, '$&$&')}'`
      : `'${s.replace(/'/g, "'\\''")}'`
  ));
  return isWin ? `& ${quoted.join(' ')}` : quoted.join(' ');
}

export function parseRunCliArgs(runArgs = [], { fileExistsFn = (p) => fs.existsSync(p) } = {}) {
  const list = Array.isArray(runArgs) ? runArgs.map((a) => String(a ?? '')) : [];
  let noGpu = false;
  let timeoutMs = 120_000;
  let sawDoubleDash = false;
  let idx = 0;

  const parseTimeoutValue = (raw) => {
    const parsed = Number(raw);
    return Number.isFinite(parsed) && parsed > 0
      ? Math.max(50, Math.min(600_000, Math.round(parsed)))
      : null;
  };

  // Parse leading ag-cli flags before the command starts (or up to `--`)
  while (idx < list.length) {
    const a = list[idx];
    if (a === '--') {
      sawDoubleDash = true;
      idx += 1;
      break;
    }
    if (a === '--gpu') {
      noGpu = false;
      idx += 1;
      continue;
    }
    if (a === '--no-gpu') {
      noGpu = true;
      idx += 1;
      continue;
    }
    if (a === '--timeout' && idx + 1 < list.length) {
      const clamped = parseTimeoutValue(list[idx + 1]);
      if (clamped !== null) timeoutMs = clamped;
      idx += 2;
      continue;
    }
    if (a.startsWith('--timeout=')) {
      const clamped = parseTimeoutValue(a.slice('--timeout='.length));
      if (clamped !== null) timeoutMs = clamped;
      idx += 1;
      continue;
    }
    break;
  }

  const cmdTokens = list.slice(idx);

  // Preserve compatibility with `run "<quoted shell cmd>" --no-gpu --timeout <ms>`
  // only when the first token is a quoted multi-word command string (not an existing executable path)
  // and every trailing argument is strictly an ag-cli run flag.
  if (!sawDoubleDash && cmdTokens.length > 1) {
    const firstTok = cmdTokens[0];
    let isExistingPath = false;
    try {
      isExistingPath = Boolean(firstTok && fileExistsFn(firstTok));
    } catch {
      isExistingPath = false;
    }
    if (/\s/.test(firstTok) && !isExistingPath) {
      let trailingNoGpu = noGpu;
      let trailingTimeoutMs = timeoutMs;
      let allTrailingAreRunFlags = true;
      for (let j = 1; j < cmdTokens.length; j++) {
        const tok = cmdTokens[j];
        if (tok === '--gpu') {
          trailingNoGpu = false;
          continue;
        }
        if (tok === '--no-gpu') {
          trailingNoGpu = true;
          continue;
        }
        if (tok === '--timeout' && j + 1 < cmdTokens.length) {
          const clamped = parseTimeoutValue(cmdTokens[j + 1]);
          if (clamped === null) {
            allTrailingAreRunFlags = false;
            break;
          }
          trailingTimeoutMs = clamped;
          j += 1;
          continue;
        }
        if (tok.startsWith('--timeout=')) {
          const clamped = parseTimeoutValue(tok.slice('--timeout='.length));
          if (clamped === null) {
            allTrailingAreRunFlags = false;
            break;
          }
          trailingTimeoutMs = clamped;
          continue;
        }
        allTrailingAreRunFlags = false;
        break;
      }
      if (allTrailingAreRunFlags) {
        return { noGpu: trailingNoGpu, timeoutMs: trailingTimeoutMs, cmdTokens: [firstTok] };
      }
    }
  }

  return { noGpu, timeoutMs, cmdTokens };
}

function assertCliFileAllowed(rawFilePath, { toolName = 'read_file', configProtection = false, enforceWorkspaceBoundary = false, newContent = '' } = {}) {
  const cwdRoot = path.resolve(process.cwd());
  const preSec = checkFileSecurity({
    filePath: rawFilePath,
    workspaceRoot: cwdRoot,
    toolName,
    configProtection,
    enforceWorkspaceBoundary,
    newContent,
  });
  if (!preSec || preSec.allow === false) {
    console.error(preSec?.reason || `🔒 [Security Guard] Access denied for '${rawFilePath}'.`);
    process.exit(1);
  }
  const resolved = path.resolve(rawFilePath);
  const repoRoot = resolveRepoRootForFile(resolved, cwdRoot);
  if (repoRoot && path.resolve(repoRoot).toLowerCase() !== cwdRoot.toLowerCase()) {
    const repoSec = checkFileSecurity({
      filePath: resolved,
      workspaceRoot: repoRoot,
      toolName,
      configProtection,
      enforceWorkspaceBoundary,
      newContent,
    });
    if (!repoSec || repoSec.allow === false) {
      console.error(repoSec?.reason || `🔒 [Security Guard] Access denied for '${rawFilePath}'.`);
      process.exit(1);
    }
  }
  return { resolved, repoRoot };
}

function printHelp() {
  console.log(`
╔════════════════════════════════════════════════════════════════════════════╗
║  🚀 THE TUNNEL v4.14.5 — GEMINI 4 + 12GB RAM + LOCAL GPU CLI               ║
╚════════════════════════════════════════════════════════════════════════════╝

Usage: node ag-cli.mjs <command> [arguments]

🧠 CONTEXT & ROUTING (Zero-Turn Token Savers):
  context "<prompt>" [dir] [--batch] [--gateway <url>]
                                  Build Zero-Turn Prompt Package:
                                  Grade (S/M/L/XL), Gemini 4 route, Batch API rates,
                                  Combo Failover target (supports OMNIROUTE_BASE_URL),
                                  Tech Spec, Gold Slices, RepoMap & Pitfalls.
  repomap [dir] [maxChars]        PageRank-sorted repository map (default 4000 chars).
  gold "<query>" [dir]            Extract Zero-Turn Gold Context function slices + X-Ray.
  dossier "<prompt>" [dir]        Build 5-Phase Architect Dossier for Gemini 4 Neon / Carbon / Orchestrator.
  slice <file> <symbol> [line]    Program Slicer OCD: extract only lines mutating/using symbol.
  usages <symbol> [dir]           Find all usages of an exported symbol across the repo.
  blast <file> [dir]              Blast Radius: reverse importers & contract dependencies.
  chronos [dir] [--reset]         Repo Chronos: AST symbol diff since last snapshot.
  dead-exports [dir]              Find unused exported functions/classes across repo.

🛠️ SAFE EDITING & SELF-HEALING EXECUTION:
  patch <file> [patchFile|-]      Apply <<<<<<< SEARCH ... >>>>>>> REPLACE block with:
                                  1) Shadow Checkpoint, 2) In-RAM Syntax Check, 3) Contract Check.
  patch-symbol <file> <symbol> [patchFile|-]
                                  Replace a named AST symbol cleanly with checkpoint & verification.
  verify <file> [dir]             Run Syntax Check + Import Contract Check + Impacted Micro-Tests.
  run "<command>" [--gpu]         Execute shell command via Security Guard + Observation Masker
                                  (add --gpu to distill huge logs on local RTX GPU).
  watch <command...>              Live Runtime Wiretap: stream output & auto-capture crashes into UI.
  gpu <status|warm|search|distill|chat|unload>
                                  Manage local RTX GPU / Ollama (12 GB VRAM cap):
                                    status, warm [dir], search "<q>" [dir],
                                    distill "<q>" [file|-], chat "<q>" [dir], unload.
  codemod --find <A> --replace <B> [--word] [--regex] [--dry-run] [dir] [--no-gpu]
                                  Multi-file deterministic refactor with syntax rollback.
  rollback [latest|<id>]          Restore file from Shadow Checkpoint (or 'list' checkpoints).

📊 TELEMETRY & MEMORY:
  status [dir]                    Router status, Bayesian domain priors & Circuit Breaker.
  pitfalls [dir]                  Show or record project Pitfall Ledger (anti-repeat memory).
  handoff [dir]                   Show cross-session Handoff & Project Passport.
`);
}

async function main() {
  const args = process.argv.slice(2);
  const cmd = (args[0] || 'help').toLowerCase();

  if (cmd === 'help' || cmd === '--help' || cmd === '-h') {
    printHelp();
    process.exit(0);
  }

  if (cmd === 'context') {
    const isBatch = args.includes('--batch');
    let wsFlagDir = '';
    let gatewayFlag = '';
    const cleanArgs = [];
    for (let i = 1; i < args.length; i++) {
      const a = args[i];
      if (a === '--batch') continue;
      if (a === '--ws' && i + 1 < args.length) {
        wsFlagDir = args[++i];
        continue;
      }
      if (a.startsWith('--ws=')) {
        wsFlagDir = a.slice(5);
        continue;
      }
      if (a === '--gateway' && i + 1 < args.length) {
        gatewayFlag = args[++i];
        continue;
      }
      if (a.startsWith('--gateway=')) {
        gatewayFlag = a.slice(10);
        continue;
      }
      if (a.startsWith('-')) continue;
      cleanArgs.push(a);
    }
    const prompt = cleanArgs[0] || '';
    const rootDir = path.resolve(wsFlagDir || cleanArgs[1] || process.cwd());
    if (!prompt) {
      console.error('Error: Provide a task prompt. Example: node ag-cli.mjs context "Fix auth token refresh bug"');
      process.exit(1);
    }

    const loadedState = loadCliRouterState();
    const localGpuAvailable = Boolean(loadedState?.gpuEnabled && !isGpuModelDisabled(loadedState?.gpuChatModel));
    const subscriptionTier = loadedState?.subscriptionTier === 'ultra' ? 'ultra' : 'pro';
    const triageState = { heavyThreshold: 'L', ...loadedState, subscriptionTier };

    const gradeInfo = estimateTaskGradeAndThinkingBudget(prompt, triageState, { wsPath: rootDir, repoMapper });
    const shouldEscalatePro = Boolean(
      gradeInfo.matrix3D?.isDeepAuditOrArch ||
      gradeInfo.matrix3D?.depth === 'deep_arch' ||
      gradeInfo.matrix3D?.isHighBlast ||
      gradeInfo.matrix3D?.riskMode === 'critical_blast'
    );
    const route = mapModelToGemini4Route(gradeInfo.grade, shouldEscalatePro ? 'pro' : '', {
      batch: isBatch,
      subscriptionTier,
    });
    const comboName = gradeInfo.grade === 'XL' || gradeInfo.grade === 'L' ? 'deep_architect' : (gradeInfo.grade === 'S' ? 'budget_fast' : 'daily_coding');
    const comboPick = resolveComboFailoverTarget({ combo: comboName, subscriptionTier, localGpuAvailable });
    const rawGateway = (gatewayFlag || process.env.OMNIROUTE_BASE_URL || '').trim();
    const safeGateway = /^https?:\/\/[^\s]+$/i.test(rawGateway) ? rawGateway : '';
    const techSpec = (gradeInfo.compiledSpec && (gradeInfo.compiledSpec.formattedSpec || gradeInfo.compiledSpec.formatted))
      ? gradeInfo.compiledSpec
      : compileUserIntentToTechSpec(prompt, { wsPath: rootDir, repoMapper });
    const gold = extractGoldContextSlices(rootDir, prompt, { maxSlices: 3, maxTotalChars: 3200 });
    const repoMap = getCompactRankedRepoMap(rootDir, 2500);
    const pitfalls = formatPitfallsForSessionStart(rootDir);
    const handoff = formatHandoffForSessionStart(rootDir);

    const complexityReason = gradeInfo.matrix3D?.tensorId || gradeInfo.selectorEval?.optimalLabel || gradeInfo.scope?.reason || 'heuristic + scope';
    console.log(`# 🎯 Gemini 4 Route & Zero-Turn Context${isBatch ? ' (Batch API -50%)' : ''}`);
    console.log(`- **Task Complexity**: ${gradeInfo.grade} (${complexityReason})`);
    console.log(`- **Recommended Model**: ${route.primary}`);
    console.log(`- **Failover Combo (${comboPick.combo})**: ${comboPick.selected} (chain: ${comboPick.chain.join(' -> ')})`);
    if (safeGateway) {
      console.log(`- **External AI Gateway**: ${safeGateway}`);
    }
    console.log(`- **Scout / Worker**: ${route.scout}`);
    console.log(`- **Execution Mode**: ${route.mode}`);
    console.log(`- **Thinking Protocol**: ${route.thinkingBudget}`);
    const specText = techSpec?.formattedSpec || techSpec?.formatted || '';
    if (specText) {
      console.log(`\n${specText}`);
    }
    if (pitfalls) {
      console.log(`\n${pitfalls}`);
    }
    if (handoff) {
      console.log(`\n${handoff}`);
    }
    const goldText = gold?.formattedHint || gold?.formatted || '';
    if (goldText) {
      console.log(`\n## ⚡ Zero-Turn Gold Context Slices (Read-Once — Do Not Re-Read Full Files)\n${goldText}`);
    }
    if (repoMap && (repoMap.markdown || typeof repoMap === 'string')) {
      console.log(`\n## 🗺️ PageRank RepoMap\n${repoMap.markdown || repoMap}`);
    }
    return;
  }

  if (cmd === 'repomap') {
    const rootDir = path.resolve(args[1] || process.cwd());
    const parsedMaxChars = args[2] ? Number(args[2]) : 4000;
    const maxChars = Number.isFinite(parsedMaxChars) && parsedMaxChars > 0 ? Math.floor(parsedMaxChars) : 4000;
    const rm = getCompactRankedRepoMap(rootDir, maxChars);
    console.log(rm.markdown || rm);
    return;
  }

  if (cmd === 'gold') {
    const query = args[1] || '';
    const rootDir = path.resolve(args[2] || process.cwd());
    if (!query) {
      console.error('Usage: node ag-cli.mjs gold "<search query or prompt>" [dir]');
      process.exit(1);
    }
    const res = extractGoldContextSlices(rootDir, query, { maxSlices: 4, maxTotalChars: 4500 });
    console.log(typeof res === 'string' ? res : (res?.formattedHint || res?.formatted || 'No matching slices found.'));
    return;
  }

  if (cmd === 'dossier') {
    const prompt = args[1] || '';
    const rootDir = path.resolve(args[2] || process.cwd());
    const res = buildArchitectPlanDossier(rootDir, prompt, 5);
    console.log(typeof res === 'string' ? res : (res?.formatted || JSON.stringify(res, null, 2)));
    return;
  }

  if (cmd === 'slice') {
    const file = args[1];
    const symbol = args[2];
    const parsedFocusLine = args[3] ? Number(args[3]) : 0;
    const focusLine = Number.isFinite(parsedFocusLine) && parsedFocusLine > 0 ? Math.floor(parsedFocusLine) : 0;
    if (!file || !symbol) {
      console.error('Usage: node ag-cli.mjs slice <file> <symbol> [focusLine]');
      process.exit(1);
    }
    const { resolved } = assertCliFileAllowed(file, { toolName: 'read_file' });
    const res = extractVariableSlice(resolved, symbol, { focusLine });
    if (!res?.ok) {
      console.error(redactSecretsInText(res?.error || res?.summary || 'Failed to extract variable slice'));
      process.exit(1);
    }
    console.log(redactSecretsInText(res.formatted || res.summary || JSON.stringify(res, null, 2)));
    return;
  }

  if (cmd === 'usages') {
    const symbol = args[1];
    const rootDir = path.resolve(args[2] || process.cwd());
    if (!symbol) {
      console.error('Usage: node ag-cli.mjs usages <symbol> [dir]');
      process.exit(1);
    }
    const res = findSymbolUsagesAcrossRepo(rootDir, symbol);
    console.log(typeof res === 'string' ? res : (res?.formatted || JSON.stringify(res, null, 2)));
    return;
  }

  if (cmd === 'blast') {
    const file = args[1];
    const rootDir = path.resolve(args[2] || process.cwd());
    if (!file) {
      console.error('Usage: node ag-cli.mjs blast <file> [dir]');
      process.exit(1);
    }
    const resolvedTarget = resolveTargetAgainstRoot(file, rootDir);
    const rev = findReverseImporters(rootDir, resolvedTarget, 12);
    const contracts = verifyImportContracts(rootDir, resolvedTarget);
    console.log(`💥 [Blast Radius] Target: ${file}`);
    console.log(`Reverse dependents (${rev.dependents?.length || 0}):`);
    for (const d of rev.dependents || []) {
      const syms = (d.signatures || d.importedSymbols || []).join(', ') || '*';
      console.log(`  - ${d.file || d.relPath} (imports: ${syms})`);
    }
    const brokenList = (contracts.brokenImports || [])
      .map((b) => `${b.dependentFile}: missing ${(b.missingSymbols || []).join(', ')}`)
      .join('; ');
    console.log(`Contract check: ${contracts.valid ? '✅ OK' : '❌ BROKEN -> ' + brokenList}`);
    return;
  }

  if (cmd === 'chronos') {
    const resetBaseline = args.includes('--reset');
    const dir = args.slice(1).find(a => !a.startsWith('--')) || process.cwd();
    const res = diffRepoChronos(path.resolve(dir), { resetBaseline });
    console.log(res.formatted || JSON.stringify(res, null, 2));
    return;
  }

  if (cmd === 'dead-exports') {
    const dir = path.resolve(args[1] || process.cwd());
    const res = findDeadExports(dir);
    console.log(res.formatted || JSON.stringify(res, null, 2));
    return;
  }

  if (cmd === 'patch') {
    const targetFile = args[1];
    const patchSource = args[2] || '-';
    if (!targetFile) {
      console.error('Usage: node ag-cli.mjs patch <targetFile> [patchFile | - for stdin]');
      process.exit(1);
    }
    const { resolved: resolvedTarget, repoRoot: targetWsRoot } = assertCliFileAllowed(targetFile, {
      toolName: 'edit_file',
      configProtection: true,
    });
    let patchText = '';
    if (patchSource === '-') {
      patchText = fs.readFileSync(0, 'utf8');
    } else {
      const { resolved: resolvedPatch } = assertCliFileAllowed(patchSource, { toolName: 'read_file' });
      patchText = fs.readFileSync(resolvedPatch, 'utf8');
    }
    if (path.basename(resolvedTarget).toLowerCase() === 'package.json') {
      assertCliFileAllowed(resolvedTarget, {
        toolName: 'edit_file',
        configProtection: true,
        newContent: patchText,
      });
    }

    try {
      // 1. Validate target existence, SEARCH/REPLACE match, and syntax in RAM before creating Shadow Checkpoint
      if (!fs.existsSync(resolvedTarget)) {
        throw new Error(`Target file not found: ${resolvedTarget}`);
      }
      const originalContent = fs.readFileSync(resolvedTarget, 'utf8');
      const { nextContent } = computePatchedContent(originalContent, patchText);
      const preSyntax = verifyContentSyntax(nextContent, resolvedTarget);
      if (!preSyntax.valid) {
        throw new Error(`[Transactional Patch Aborted] Syntax error (${preSyntax.checker}) before disk write: ${preSyntax.error}`);
      }

      // 2. Create Shadow Checkpoint only after patch validation succeeds
      const cp = createShadowCheckpoint({ filePath: resolvedTarget, workspaceRoot: targetWsRoot, toolName: 'ag-cli:patch' });

      // 3. Apply transactional SEARCH/REPLACE (includes in-RAM syntax check)
      const res = applySearchReplace(resolvedTarget, patchText);
      // 4. Verify import contracts against the target file's repository root
      const contracts = verifyImportContracts(targetWsRoot, resolvedTarget);
      if (contracts.valid) {
        recordCleanSuccess({ filePath: resolvedTarget, workspaceRoot: targetWsRoot });
      } else {
        const brokenSummary = (contracts.brokenImports || [])
          .map((b) => `${b.dependentFile} expects ${(b.missingSymbols || []).join(', ')}`)
          .join('; ');
        recordErrorFingerprint({
          source: 'edit',
          errorText: `Broken import contracts: ${brokenSummary || 'contract mismatch'}`,
          filePath: resolvedTarget,
          workspaceRoot: targetWsRoot,
        });
      }
      recordHandoffAction({
        workspaceRoot: targetWsRoot,
        filePath: resolvedTarget,
        toolName: 'ag-cli:patch',
        verifyOk: Boolean(contracts.valid),
      });
      console.log(`✅ [Transactional Patch OK] Applied ${res.appliedBlocks} block(s) to ${ path.basename(resolvedTarget) } (saved ${res.savedOutputChars} chars).`);
      if (cp?.id) {
        console.log(`🛡️ [Shadow Checkpoint] ID: ${cp.id} (rollback with: node ag-cli.mjs rollback ${cp.id})`);
      }
      if (!contracts.valid) {
        console.warn(
          `⚠️ [Contract Warning] Broken imports detected:\n` +
          (contracts.brokenImports || []).map((b) => `  - ${b.dependentFile} expects ${(b.missingSymbols || []).join(', ')}`).join('\n')
        );
        process.exit(1);
      }
    } catch (err) {
      recordErrorFingerprint({
        source: 'edit',
        errorText: err.message,
        filePath: resolvedTarget,
        workspaceRoot: targetWsRoot,
      });
      console.error(`❌ [Patch Aborted] ${err.message}`);
      process.exit(1);
    }
    return;
  }

  if (cmd === 'patch-symbol') {
    const targetFile = args[1];
    const symbolName = args[2];
    const repSource = args[3] || '-';
    if (!targetFile || !symbolName) {
      console.error('Usage: node ag-cli.mjs patch-symbol <targetFile> <symbol> [replacementFile | - for stdin]');
      process.exit(1);
    }
    const { resolved: resolvedTarget, repoRoot: targetWsRoot } = assertCliFileAllowed(targetFile, {
      toolName: 'edit_file',
      configProtection: true,
    });
    let replacementCode = '';
    if (repSource === '-') {
      replacementCode = fs.readFileSync(0, 'utf8');
    } else {
      const { resolved: resolvedRep } = assertCliFileAllowed(repSource, { toolName: 'read_file' });
      replacementCode = fs.readFileSync(resolvedRep, 'utf8');
    }
    try {
      if (!fs.existsSync(resolvedTarget)) {
        throw new Error(`Target file not found: ${resolvedTarget}`);
      }
      const originalContent = fs.readFileSync(resolvedTarget, 'utf8');
      const { nextContent } = computeSymbolReplacement(originalContent, symbolName, replacementCode, resolvedTarget);
      const preSyntax = verifyContentSyntax(nextContent, resolvedTarget);
      if (!preSyntax.valid) {
        throw new Error(`[Symbol Patch Aborted] Syntax error (${preSyntax.checker}) before disk write: ${preSyntax.error}`);
      }

      const cp = createShadowCheckpoint({ filePath: resolvedTarget, workspaceRoot: targetWsRoot, toolName: 'ag-cli:patch-symbol' });
      const res = applySymbolReplacement(resolvedTarget, symbolName, replacementCode);
      const contracts = verifyImportContracts(targetWsRoot, resolvedTarget);
      if (contracts.valid) {
        recordCleanSuccess({ filePath: resolvedTarget, workspaceRoot: targetWsRoot });
      } else {
        const brokenSummary = (contracts.brokenImports || [])
          .map((b) => `${b.dependentFile} expects ${(b.missingSymbols || []).join(', ')}`)
          .join('; ');
        recordErrorFingerprint({
          source: 'edit',
          errorText: `Broken import contracts: ${brokenSummary || 'contract mismatch'}`,
          filePath: resolvedTarget,
          workspaceRoot: targetWsRoot,
        });
      }
      recordHandoffAction({
        workspaceRoot: targetWsRoot,
        filePath: resolvedTarget,
        toolName: 'ag-cli:patch-symbol',
        verifyOk: Boolean(contracts.valid),
      });
      console.log(`✅ [Symbol Patch OK] Replaced ${res.symbol} [L${res.startLine}-${res.endLine}] in ${path.basename(resolvedTarget)} (${res.oldBytes}->${res.newBytes}B).`);
      if (cp?.id) {
        console.log(`🛡️ [Shadow Checkpoint] ID: ${cp.id}`);
      }
      if (!contracts.valid) {
        console.warn(`⚠️ [Contract Warning] Broken imports: ${(contracts.brokenImports || []).length}`);
        process.exit(1);
      }
    } catch (err) {
      recordErrorFingerprint({
        source: 'edit',
        errorText: err.message,
        filePath: resolvedTarget,
        workspaceRoot: targetWsRoot,
      });
      console.error(`❌ [Symbol Patch Aborted] ${err.message}`);
      process.exit(1);
    }
    return;
  }

  if (cmd === 'verify') {
    const targetFile = args[1];
    const rootDir = path.resolve(args[2] || process.cwd());
    if (!targetFile) {
      console.error('Usage: node ag-cli.mjs verify <file> [dir]');
      process.exit(1);
    }
    const resolvedTarget = resolveTargetAgainstRoot(targetFile, rootDir);
    const syn = verifyFileSyntax(resolvedTarget);
    const contracts = verifyImportContracts(rootDir, resolvedTarget);
    const tests = await runImpactedMicroTests({ rootDir, filePath: resolvedTarget, timeoutMs: 4000 });

    console.log(`🔍 [Self-Verify] ${path.basename(resolvedTarget)}:`);
    console.log(`  1. Syntax (${syn.checker}): ${syn.valid ? '✅ OK' : '❌ FAIL: ' + syn.error}`);
    console.log(`  2. Import Contracts: ${contracts.valid ? '✅ OK' : '❌ BROKEN (' + (contracts.brokenImports?.length || 0) + ')'}`);
    if (tests.ran) {
      console.log(`  3. Impacted Micro-Tests (${(tests.testFiles || []).map(f => path.basename(f)).join(', ')}): ${tests.valid ? '✅ PASS' : '❌ FAIL'}`);
      if (!tests.valid && tests.error) {
        console.log(`     Failure: ${tests.error}`);
        recordPitfall({
          type: 'test_fail',
          fileName: path.basename(resolvedTarget),
          summary: String(tests.error).slice(0, 120),
          workspaceRoot: rootDir
        });
      }
    } else {
      console.log(`  3. Impacted Micro-Tests: ⏭️ None coupled`);
    }

    const allOk = Boolean(syn.valid && contracts.valid && (!tests.ran || tests.valid));
    recordModelOutcome({
      domain: 'algo_refactor',
      filePath: resolvedTarget,
      workspaceRoot: rootDir,
      success: allOk
    });
    if (!allOk) process.exit(1);
    return;
  }

  if (cmd === 'run') {
    const { noGpu, timeoutMs, cmdTokens } = parseRunCliArgs(args.slice(1));

    const isWin = process.platform === 'win32';
    const isMultiToken = cmdTokens.length > 1;
    const rawCmd = isMultiToken
      ? cmdTokens.map(quoteRunTokenForSecurity).join(' ')
      : String(cmdTokens[0] || '');
    const shellCmd = buildRunShellCommand(cmdTokens, { isWin });
    if (!rawCmd.trim() || (isMultiToken && !String(cmdTokens[0] || '').trim())) {
      console.error('Usage: node ag-cli.mjs run [--gpu|--no-gpu] [--timeout <ms>] [--] <command...>');
      process.exit(1);
    }
    const sec = checkCommandSecurity({ commandLine: rawCmd, workspaceRoot: process.cwd() });
    if (!sec.allow) {
      console.error(`🛑 [Security Guard Blocked] ${sec.reason}`);
      process.exit(2);
    }

    const spawnOpts = {
      encoding: 'utf8',
      maxBuffer: 10 * 1024 * 1024,
      timeout: timeoutMs,
      windowsHide: true,
    };
    const runViaShell = () => {
      const shell = isWin ? 'powershell.exe' : '/bin/sh';
      const winUtf8Prefix = '[Console]::OutputEncoding = [System.Text.Encoding]::UTF8; $OutputEncoding = [System.Text.Encoding]::UTF8; ';
      const shellArgs = isWin ? ['-NoProfile', '-Command', `${winUtf8Prefix}${shellCmd}`] : ['-c', shellCmd];
      return spawnSync(shell, shellArgs, spawnOpts);
    };

    let child;
    if (isMultiToken) {
      child = spawnSync(cmdTokens[0], cmdTokens.slice(1), { ...spawnOpts, shell: false });
      if (child.error && (child.error.code === 'ENOENT' || (isWin && child.error.code === 'EINVAL'))) {
        child = runViaShell();
      }
    } else {
      child = runViaShell();
    }

    const spawnErrText = child.error
      ? `[spawn ${child.error.code || 'ERROR'}] ${child.error.message || String(child.error)}`
      : '';
    const combined = `${child.stdout || ''}\n${child.stderr || ''}${spawnErrText ? `\n${spawnErrText}` : ''}`.trim();
    const isTimedOut = child.error?.code === 'ETIMEDOUT' || child.signal === 'SIGTERM';
    const exitCode = child.error
      ? (isTimedOut ? 124 : (child.status || 1))
      : (child.status ?? 1);
    const cleaned = redactSecretsInText(combined);
    const masked = noGpu
      ? maskTerminalOutput(cleaned, exitCode, { recordToBreaker: false, enableCcr: true, workspaceRoot: process.cwd(), commandLine: rawCmd })
      : await maskTerminalOutputSmart(cleaned, exitCode, { recordToBreaker: false, enableCcr: true, workspaceRoot: process.cwd(), commandLine: rawCmd, query: rawCmd.slice(0, 160) });

    if (exitCode !== 0) {
      const cb = recordErrorFingerprint({ source: 'cmd', errorText: masked.masked, workspaceRoot: process.cwd() });
      if (cb.tripped) {
        console.error(`\n⚡ [CIRCUIT BREAKER TRIPPED] ${cb.reason || 'Repeated command failure'}`);
        console.error(`👉 Escalate to Gemini 4 Neon / Carbon / Orchestrator and change architectural approach!`);
      }
    } else {
      recordCleanSuccess({ workspaceRoot: process.cwd() });
    }

    console.log(masked.masked);
    process.exit(exitCode);
  }

  if (cmd === 'codemod') {
    let rootDir = process.cwd();
    let rootDirSet = false;
    let find = '';
    let replace = '';
    let isRegex = false;
    let wordBoundary = false;
    let dryRun = false;
    let extensions;

    const failCodemod = (msg) => {
      console.log(JSON.stringify({ ok: false, error: msg }, null, 2));
      process.exit(1);
    };

    const codemodArgs = args.slice(1);
    for (let i = 0; i < codemodArgs.length; i++) {
      const a = codemodArgs[i];
      if (a === '--help' || a === '-h') {
        console.log('Usage: node ag-cli.mjs codemod [rootDir] --find <pattern> --replace <replacement> [--regex] [--word] [--ext <.js,.mjs,...>] [--dry-run]');
        return;
      } else if (a.startsWith('--find=')) {
        find = a.slice('--find='.length);
      } else if (a === '--find') {
        if (i + 1 >= codemodArgs.length) failCodemod('Missing value for --find');
        find = codemodArgs[++i];
      } else if (a.startsWith('--replace=')) {
        replace = a.slice('--replace='.length);
      } else if (a === '--replace') {
        if (i + 1 >= codemodArgs.length) failCodemod('Missing value for --replace');
        replace = codemodArgs[++i];
      } else if (a.startsWith('--ext=')) {
        extensions = a.slice('--ext='.length).split(',').map((s) => s.trim()).filter(Boolean);
      } else if (a === '--ext') {
        if (i + 1 >= codemodArgs.length) failCodemod('Missing value for --ext');
        extensions = codemodArgs[++i].split(',').map((s) => s.trim()).filter(Boolean);
      } else if (a === '--word') {
        wordBoundary = true;
      } else if (a === '--regex') {
        isRegex = true;
      } else if (a === '--dry-run') {
        dryRun = true;
      } else if (a === '--no-gpu') {
        // Accepted as documented no-op flag
      } else if (a.startsWith('-')) {
        failCodemod(`Unknown flag: ${a}`);
      } else {
        if (rootDirSet) failCodemod(`Unexpected positional argument: ${a}`);
        rootDir = a;
        rootDirSet = true;
      }
    }
    const res = runCodemod({
      rootDir: path.resolve(rootDir),
      find,
      replace,
      isRegex,
      wordBoundary,
      dryRun,
      ...(extensions ? { extensions } : {}),
    });
    console.log(JSON.stringify(res, null, 2));
    if (!res || res.ok === false) process.exit(1);
    return;
  }

  if (cmd === 'rollback') {
    const target = args[1] || 'latest';
    if (target === 'list') {
      const list = listCheckpoints(15);
      console.log(JSON.stringify(list, null, 2));
      return;
    }
    const res = rollbackCheckpoint(target, process.cwd());
    console.log(res?.formatted || JSON.stringify(res, null, 2));
    if (!res || res.ok === false) process.exit(1);
    return;
  }

  if (cmd === 'pitfalls') {
    const dir = path.resolve(args[1] || process.cwd());
    console.log(formatPitfallsForSessionStart(dir) || 'No pitfalls recorded yet.');
    return;
  }

  if (cmd === 'handoff') {
    const dir = path.resolve(args[1] || process.cwd());
    console.log(formatHandoffForSessionStart(dir) || 'No session handoff recorded yet.');
    return;
  }

  if (cmd === 'gpu') {
    const sub = (args[1] || 'status').toLowerCase();
    if (sub === 'status') {
      const snap = await getGpuStatusSnapshot();
      console.log(JSON.stringify(snap, null, 2));
      return;
    }
    if (sub === 'unload') {
      const u = await unloadAllModels();
      console.log(JSON.stringify(u, null, 2));
      return;
    }
    if (sub === 'warm') {
      const dir = path.resolve(args[2] || process.cwd());
      const ram = new RamMemoryEngine({ startWatcher: false });
      try {
        const ws = ram.ensureWarm(dir);
        if (!ws) {
          console.error(`Invalid workspace: ${dir}`);
          process.exitCode = 1;
          return;
        }
        const gpuCfg = loadGpuConfig();
        if (!isGpuEmbedEnabled(gpuCfg)) {
          const disabled = isGpuModelDisabled(gpuCfg.gpuEmbedModel);
          console.log(JSON.stringify({ ok: false, disabled, error: disabled ? 'GPU embedding model is disabled in settings' : 'GPU semantic search is disabled in settings' }, null, 2));
          process.exitCode = 1;
          return;
        }
        const res = await indexWorkspaceVectors(ws.absRoot, new Map(ws.files), { maxNewFiles: 500 });
        if (res?.ok && res.cached) {
          await ensureEmbedModelWarm();
        }
        console.log(JSON.stringify(res, null, 2));
        if (!res || res.ok === false) {
          process.exitCode = 1;
        }
      } finally {
        ram.close();
      }
      return;
    }
    if (sub === 'search') {
      const query = args[2] || '';
      const dir = path.resolve(args[3] || process.cwd());
      if (!query) {
        console.error('Usage: node ag-cli.mjs gpu search "<query>" [dir]');
        process.exit(1);
      }
      const ram = new RamMemoryEngine({ startWatcher: false });
      try {
        const ws = ram.ensureWarm(dir);
        if (!ws) {
          console.error(`Invalid workspace: ${dir}`);
          process.exitCode = 1;
          return;
        }
        const gpuCfg = loadGpuConfig();
        if (isGpuEmbedEnabled(gpuCfg)) {
          await indexWorkspaceVectors(ws.absRoot, new Map(ws.files), { maxNewFiles: 20 }).catch(() => null);
        }
        const res = await ram.searchSemantic(dir, query, {
          maxResults: 6,
          contextLines: 2,
          reindexMissing: false,
        });
        const header = res.ok ? formatSemanticSearchHeader(res) : '';
        console.log(res.formatted ? `${header}${res.formatted}` : JSON.stringify(res, null, 2));
      } finally {
        ram.close();
      }
      return;
    }
    if (sub === 'distill') {
      const gpuCfg = loadGpuConfig();
      if (!isGpuChatEnabled(gpuCfg)) {
        console.log(
          isGpuModelDisabled(gpuCfg.gpuChatModel)
            ? 'ERROR: Local GPU chat/distill model is disabled in settings.'
            : 'ERROR: Local GPU engine is disabled in settings.'
        );
        process.exit(1);
      }
      const query = args[2] || '';
      const src = args[3] || '-';
      let res;
      if (src === '-') {
        const text = fs.readFileSync(0, 'utf8');
        res = await distillText({ text, query, mode: 'general' });
      } else {
        const preSec = checkFileSecurity({
          filePath: src,
          workspaceRoot: process.cwd(),
          toolName: 'gpu_distill',
          enforceWorkspaceBoundary: true,
        });
        if (!preSec || preSec.allow === false) {
          console.error(`ERROR: ${preSec?.reason || 'Access denied by Security Guard'}`);
          process.exit(1);
        }
        res = await distillLocalFile({
          filePath: src,
          workspaceRoot: process.cwd(),
          query,
          mode: 'general',
        });
      }
      console.log(res.ok ? res.summary : `ERROR: ${res.error}`);
      if (!res.ok) process.exit(1);
      return;
    }
    if (sub === 'chat') {
      const query = args[2] || '';
      const dir = path.resolve(args[3] || process.cwd());
      if (!query) {
        console.error('Usage: node ag-cli.mjs gpu chat "<query>" [dir]');
        process.exit(1);
      }
      const ram = new RamMemoryEngine({ startWatcher: false });
      try {
        const ws = ram.ensureWarm(dir);
        if (!ws) {
          console.error(`Invalid workspace: ${dir}`);
          process.exitCode = 1;
          return;
        }
        const chatGpuCfg = loadGpuConfig();
        if (!isGpuChatEnabled(chatGpuCfg)) {
          console.error(
            isGpuModelDisabled(chatGpuCfg.gpuChatModel)
              ? 'ERROR: Local GPU chat model is disabled in settings.'
              : 'ERROR: Local GPU engine is disabled in settings.'
          );
          process.exitCode = 1;
          return;
        }
        if (isGpuEmbedEnabled(chatGpuCfg)) {
          await indexWorkspaceVectors(ws.absRoot, new Map(ws.files), { maxNewFiles: 20 }).catch(() => null);
        }
        const sem = await ram.searchSemantic(dir, query, {
          maxResults: 6,
          contextLines: 3,
          reindexMissing: false,
        });
        const hits = Array.isArray(sem?.results) ? sem.results : [];
        const pack = typeof ram.buildGroundedChatPack === 'function'
          ? ram.buildGroundedChatPack(dir, query, {
              maxChars: 8400,
              warmSemanticHits: hits,
            })
          : ram.getContextPack(dir, query, {
              maxChars: 6800,
              warmSemanticHits: hits,
              toon: true,
            });
        const ragSources = [];
        const seenSrc = new Set();
        for (const h of [...(Array.isArray(pack?.sources) ? pack.sources : []), ...hits]) {
          const rel = String(h?.file || h?.relPath || '').trim();
          if (!rel) continue;
          const startLine = Number(h?.startLine || h?.line || 1);
          const endLine = Number(h?.endLine || startLine);
          const sKey = `${rel}:${startLine}-${endLine}`;
          if (seenSrc.has(sKey)) continue;
          seenSrc.add(sKey);
          ragSources.push({
            file: rel,
            startLine,
            endLine,
            score: Number(h?.rerankScore ?? h?.hybridScore ?? h?.similarity ?? h?.score ?? 0),
          });
          if (ragSources.length >= 6) break;
        }
        const chatRes = await runLocalProjectChat({
          query,
          ragContext: pack?.formatted || sem?.formatted || '',
          ragSources,
          verifiedManifest: pack?.verifiedManifest || '',
          repoFiles: Array.isArray(pack?.repoFiles) ? pack.repoFiles : [],
          repoSymbols: Array.isArray(pack?.repoSymbols) ? pack.repoSymbols : [],
          symbolsByFile: pack?.symbolsByFile && typeof pack.symbolsByFile === 'object' ? pack.symbolsByFile : {},
          fetchExtraSlicesFn: typeof ram.findSymbolSlicesFast === 'function'
            ? (syms) => ram.findSymbolSlicesFast(ws.absRoot, syms, { maxSlices: 3, maxLinesPerSlice: 38 })
            : null,
          workspaceName: path.basename(ws.absRoot),
        });
        if (!chatRes.ok) {
          console.error(`ERROR: ${chatRes.error || 'Local RAG chat failed'}`);
          process.exitCode = 1;
          return;
        }
        console.log(`[${chatRes.model} | ${chatRes.contextTokensEst} tok | ${chatRes.latencyMs}ms | 0 cloud quota]\n`);
        console.log(chatRes.answer);
        if (Array.isArray(chatRes.sources) && chatRes.sources.length > 0) {
          console.log(
            `\nИсточники: ${chatRes.sources.map((s) => `${s.file}:L${s.startLine}-${s.endLine}`).join(', ')}`
          );
        }
      } finally {
        ram.close();
      }
      return;
    }
    console.error(`Unknown gpu subcommand: ${sub}`);
    process.exit(1);
  }

  if (cmd === 'watch') {
    const watchArgs = args.slice(1).map((s) => String(s ?? ''));
    if (watchArgs.length === 0 || !watchArgs[0].trim()) {
      console.error('Usage: node ag-cli.mjs watch <command...>');
      process.exit(1);
    }
    const rawCmdParts = watchArgs.length === 1 ? [watchArgs[0].trim()] : watchArgs;
    const rawCmdStr = rawCmdParts.length === 1
      ? rawCmdParts[0]
      : rawCmdParts.map(quoteRunTokenForSecurity).join(' ');
    const sec = checkCommandSecurity(rawCmdStr, process.cwd());
    if (sec && (sec.allowed === false || sec.allow === false)) {
      console.error(`Security Guard blocked watch command: ${sec.reason}`);
      process.exit(1);
    }
    const parseWatchCommandTokens = (input) => {
      const s = String(input || '').trim();
      const out = [];
      let cur = '';
      let quote = null;
      let hasToken = false;
      for (let i = 0; i < s.length; i++) {
        const ch = s[i];
        if (!quote && /\s/.test(ch)) {
          if (hasToken) {
            out.push(cur);
            cur = '';
            hasToken = false;
          }
          continue;
        }
        if (!quote && (ch === '"' || ch === "'")) {
          quote = ch;
          hasToken = true;
          continue;
        }
        if (quote && ch === quote) {
          quote = null;
          continue;
        }
        if (quote === '"' && ch === '\\' && s[i + 1] === '"') {
          cur += '"';
          hasToken = true;
          i++;
          continue;
        }
        cur += ch;
        hasToken = true;
      }
      if (hasToken) out.push(cur);
      return out;
    };
    const tokens = rawCmdParts.length === 1 ? parseWatchCommandTokens(rawCmdParts[0]) : rawCmdParts;
    let bin = String(tokens[0] || '').trim();
    if (!bin) {
      console.error('Usage: node ag-cli.mjs watch <command...>');
      process.exit(1);
    }
    if (/^node(?:\.exe)?$/i.test(bin)) {
      bin = process.execPath;
    } else if (process.platform === 'win32' && !/\.(?:exe|com)$/i.test(bin)) {
      const tryExeCandidates = (base) => {
        for (const ext of ['.exe', '.com']) {
          const cand = `${base}${ext}`;
          try {
            if (fs.statSync(cand).isFile()) return cand;
          } catch {}
        }
        return '';
      };
      if (/[/\\]/.test(bin)) {
        const resolved = tryExeCandidates(path.resolve(bin));
        if (resolved) bin = resolved;
      } else {
        const pathDirs = String(process.env.PATH || '').split(path.delimiter).filter(Boolean);
        for (const dir of pathDirs) {
          const resolved = tryExeCandidates(path.join(dir, bin));
          if (resolved) {
            bin = resolved;
            break;
          }
        }
      }
    }
    const childArgs = tokens.slice(1);
    let capturedErr = '';
    const faultRx = /(?:Error|Exception|AssertionError|TypeError|ReferenceError|SyntaxError|Unhandled|FATAL|panic:)/i;
    let watchExitCode = 0;
    let faultRecorded = false;
    const recordFaultOnce = (errText, code) => {
      if (faultRecorded || !String(errText || '').trim()) return;
      faultRecorded = true;
      try {
        ingestRuntimeFault({
          workspaceRoot: process.cwd(),
          source: 'ag-watch',
          command: rawCmdStr,
          rawError: errText,
          exitCode: code || 1,
        });
      } catch {}
    };

    const useWinComSpec =
      process.platform === 'win32' &&
      bin !== process.execPath &&
      !/\.(?:exe|com)$/i.test(bin);
    if (useWinComSpec && [bin, ...childArgs].some((arg) => /[&|;<>^%!`\r\n"]|\\$/.test(String(arg)))) {
      console.error('Security Guard blocked unsafe shell metacharacters in watch command.');
      process.exit(1);
    }

    await new Promise((resolveWatch) => {
      let settledWatch = false;
      const finishWatch = () => {
        if (settledWatch) return;
        settledWatch = true;
        resolveWatch();
      };
      const quoteWinCmdArg = (val, isBin = false) => {
        const s = String(val ?? '');
        if (!s) return '""';
        if (!/[\s"]/.test(s)) return s;
        const escaped = isBin ? s.replace(/"/g, '') : s.replace(/"/g, '""');
        return `"${escaped}"`;
      };
      const spawnBin = useWinComSpec ? (process.env.ComSpec || 'cmd.exe') : bin;
      const spawnArgs = useWinComSpec
        ? [
            '/d',
            '/s',
            '/c',
            `"${[quoteWinCmdArg(bin, true), ...childArgs.map((a) => quoteWinCmdArg(a, false))].join(' ')}"`,
          ]
        : childArgs;
      const child = spawn(spawnBin, spawnArgs, {
        cwd: process.cwd(),
        stdio: ['inherit', 'pipe', 'pipe'],
        windowsHide: false,
        shell: false,
        windowsVerbatimArguments: useWinComSpec,
      });
      child.stdout?.on('data', (chunk) => {
        const txt = chunk.toString('utf8');
        process.stdout.write(txt);
        if (faultRx.test(txt)) {
          capturedErr = `${capturedErr}\n${txt}`.slice(-8000);
        }
      });
      child.stderr?.on('data', (chunk) => {
        const txt = chunk.toString('utf8');
        process.stderr.write(txt);
        capturedErr = `${capturedErr}\n${txt}`.slice(-8000);
      });
      child.on('close', (code) => {
        if (settledWatch) return;
        watchExitCode = typeof code === 'number' ? code : 1;
        if (watchExitCode !== 0 && capturedErr.trim()) {
          recordFaultOnce(capturedErr, watchExitCode);
        }
        finishWatch();
      });
      child.on('error', (err) => {
        if (settledWatch) return;
        watchExitCode = 1;
        recordFaultOnce(err?.stack || err?.message || String(err), 1);
        console.error(err?.message || err);
        finishWatch();
      });
    });
    if (watchExitCode !== 0) {
      process.exit(watchExitCode);
    }
    return;
  }

  if (cmd === 'status') {
    const dir = path.resolve(args[1] || process.cwd());
    const cliState = loadCliRouterState();
    const status = getRouterStatusSummary(dir);
    const bayes = getBayesianSummary(dir, { subscriptionTier: cliState?.subscriptionTier });
    const cb = getCircuitState({ workspaceRoot: dir });
    console.log(status.formatted);
    console.log(`🤖 [Gemini 4 Profile] Fast Executor: Helium ($1.50/$7.50, Index 55, -40% out tok) | Legacy: Hydrogen | Coding Sweet-Spot: Neon ($3/$15, Index 61) | Architect: Orchestrator (Neon/Carbon, -24% quota)`);
    console.log(`💾 [Gemini 4 Cache Rules] Prefix floor: >=4,096 tokens | Multi-turn delta: >=2,050 tokens | Interactions API: store:true preserves thoughtSignature`);
    const localPluginRoot = path.resolve(__dirname, '..');
    const installedPluginRoot = path.join(os.homedir(), '.gemini', 'config', 'plugins', 'antigravity-model-router');
    const configuredRamBudgetMb = Number(cliState?.ramMaxBudgetMb) > 0 ? Number(cliState.ramMaxBudgetMb) : 4096;

    const checkPidAlive = (pidVal) => {
      const pidNum = Number(pidVal);
      if (!Number.isInteger(pidNum) || pidNum <= 0) return false;
      try {
        process.kill(pidNum, 0);
        return true;
      } catch (err) {
        return err?.code === 'EPERM';
      }
    };

    const daemonCandidates = Array.from(new Set([
      path.join(resolveTunnelCacheDir(localPluginRoot), 'ram-daemon.json'),
      ...(process.env.TUNNEL_TEST_ISOLATE_INSTALLED === '1'
        ? []
        : [path.join(resolveTunnelCacheDir(installedPluginRoot), 'ram-daemon.json')]),
    ]));
    let ramStatus = `Standby (starts via MCP ram-memory, budget ${configuredRamBudgetMb} MB)`;
    for (const dFile of daemonCandidates) {
      try {
        if (!fs.existsSync(dFile)) continue;
        const d = JSON.parse(fs.readFileSync(dFile, 'utf8').replace(/^\uFEFF/, ''));
        const entries = [
          d,
          ...(d?.instances && typeof d.instances === 'object' ? Object.values(d.instances) : []),
        ];
        const liveInst = entries.find((inst) => inst?.port && checkPidAlive(inst.pid));
        if (liveInst) {
          const activeBudgetMb = Number(liveInst.budgetMb) > 0 ? Number(liveInst.budgetMb) : configuredRamBudgetMb;
          ramStatus = `Active PID ${Number(liveInst.pid)} on 127.0.0.1:${liveInst.port} (budget ${activeBudgetMb} MB)`;
          break;
        }
      } catch {}
    }
    console.log(`🧠 [In-RAM Memory] ${ramStatus}`);
    try {
      const gpuSnap = await getGpuStatusSnapshot();
      const hwText = gpuSnap.hardware?.available
        ? `${gpuSnap.hardware.name} (${gpuSnap.hardware.freeMb}/${gpuSnap.hardware.totalMb} MB free)`
        : 'No supported GPU detected';
      const ollText = gpuSnap.ollama?.running
        ? `Ollama ON (${gpuSnap.ollama.downloadedModels.length} downloaded, ${gpuSnap.ollama.loadedVramMb} MB VRAM loaded)`
        : `Ollama ${gpuSnap.ollama?.installed ? 'Installed/Standby' : 'Not installed'}`;
      console.log(`🎮 [Local GPU <=${gpuSnap.config.gpuMaxVramMb}MB] ${hwText} | ${ollText} | Saved: ~${gpuSnap.telemetry?.savedTokensEstimate || 0} tok`);
    } catch (err) {
      console.log(`🎮 [Local GPU] Unavailable (${err?.message || 'status check failed'})`);
    }
    const cbStatusLabel = cb?.status === 'TRIPPED'
      ? 'TRIPPED'
      : (cb?.status === 'WARNING' ? 'WARNING' : 'OK');
    const domainCount = Array.isArray(bayes.domains)
      ? bayes.domains.length
      : Object.keys(bayes.domains || {}).length;
    console.log(`🔌 [Circuit Breaker] Status: ${cbStatusLabel} | Repeat Count: ${cb?.repeatCount || 0}`);
    console.log(`📊 [Bayesian Domains] Tracked domains: ${domainCount}`);
    return;
  }

  console.error(`Unknown command: ${cmd}. Run 'node ag-cli.mjs help' for usage.`);
  process.exit(1);
}

const isAgCliMain = (() => {
  if (!process.argv[1]) return false;
  const canonical = (p) => {
    try {
      return fs.realpathSync(p);
    } catch {
      return path.resolve(p);
    }
  };
  const selfPath = canonical(fileURLToPath(import.meta.url));
  const argPath = canonical(process.argv[1]);
  return process.platform === 'win32'
    ? selfPath.toLowerCase() === argPath.toLowerCase()
    : selfPath === argPath;
})();

if (isAgCliMain) {
  main().catch(err => {
    console.error(`Fatal CLI Error: ${err.message}`);
    process.exit(1);
  });
}
