#!/usr/bin/env node
/**
 * @file benchmark-model-routing.mjs
 * @description Calibration benchmark for The Tunnel routing core:
 * 3D Task Tensor (tool-pruner.mjs) + Selector Match (model-profile.mjs)
 * + Bayesian LCB / File Fragility Escalation (bayesian-router.mjs)
 * + End-to-End PreInvocation Hook (hook-runner.mjs) + rules/AGENTS.md bias audit.
 */

import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

import {
  classifyPreliminaryRoutingFlags,
  classifyTaskAndPruneTools,
  computeTask3DMatrix,
  detectPromptIntentSignals,
  estimateCodebaseScope,
  estimateTaskGradeAndThinkingBudget,
} from '../core/tool-pruner.mjs';
import {
  evaluateSelectorMatchForTask,
  normalizeModelProfile,
  resolveOptimalModelTargetEn,
  resolveOptimalModelTargetRu,
} from '../core/model-profile.mjs';
import {
  evaluateBayesianRoute,
  evaluateTargetsFragility,
} from '../core/bayesian-router.mjs';
import { handlePreInvocation } from '../core/hook-runner.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = resolve(__dirname, '..');

export const TIER_SCALE = [
  { tier: 0, id: 'helium_low', short: 'T0:Hel-L', label: 'Helium / Hydrogen · Низкий' },
  { tier: 1, id: 'helium_med', short: 'T1:Hel-M', label: 'Helium / Hydrogen · Средний' },
  { tier: 2, id: 'helium_high', short: 'T2:Hel-H', label: 'Helium / Hydrogen · Высокий' },
  { tier: 3, id: 'orch_neon_med', short: 'T3:OrchN-M', label: 'Orchestrator (Neon · Средний) / Neon · Средний' },
  { tier: 4, id: 'orch_neon_high', short: 'T4:NeonH', label: 'Neon · Высокий / Orchestrator (Neon · Высокий)' },
  { tier: 5, id: 'orch_heavy_xl', short: 'T5:XL/Carb', label: 'Neon · Сверхвысокий / Carbon · Высокий / Orchestrator (XL)' },
];

export const DEFAULT_BENCH_STATE = {
  confirmBeforeRun: true,
  confirmThreshold: 'M',
  strategy: 'auto_balance',
  heavyThreshold: 'L',
  subscriptionTier: 'ultra',
  uiLanguage: 'ru',
  swarmMode: 'auto_xl',
  orchestratorSmartSynergy: false,
};

/**
 * Production-like polluted Bayesian priors snapshot modeled on live domain-priors.json:
 * - `general` has 0 runs (uninformative Beta(4,1))
 * - `dir:tests` and `dir:scripts` have elevated failure rates (~51%)
 * - `contextualModel` has negative weights on `normDeps` (-1.124) and `isHighRisk` (-1.263) after 7549 updates
 */
export function createPollutedBayesianState() {
  const nowIso = new Date().toISOString();
  return {
    version: '4.2',
    updatedAt: nowIso,
    priors: {
      algo_refactor: { alpha: 7.166, beta: 1, runs: 5, successes: 5, failures: 0, updatedAt: nowIso, firstPassSuccesses: 5 },
      ui_browser: { alpha: 35.188, beta: 14.118, runs: 191, successes: 163, failures: 28, updatedAt: nowIso, firstPassSuccesses: 163 },
      backend_db: { alpha: 32.805, beta: 16.948, runs: 89, successes: 69, failures: 20, updatedAt: nowIso, firstPassSuccesses: 69 },
      security: { alpha: 11.078, beta: 4.463, runs: 11, successes: 9, failures: 2, updatedAt: nowIso, firstPassSuccesses: 9 },
      docs: { alpha: 8.545, beta: 1, runs: 7, successes: 7, failures: 0, updatedAt: nowIso, firstPassSuccesses: 7 },
      devops: { alpha: 4, beta: 1, runs: 0, successes: 0, failures: 0, updatedAt: null },
      general: { alpha: 4, beta: 1, runs: 0, successes: 0, failures: 0, updatedAt: null },
      'dir:core': { alpha: 20.687, beta: 7.536, runs: 24, successes: 21, failures: 3, updatedAt: nowIso, firstPassSuccesses: 21 },
      'dir:sidecars': { alpha: 39.386, beta: 10.566, runs: 152, successes: 134, failures: 18, updatedAt: nowIso, firstPassSuccesses: 134 },
      'dir:tests': { alpha: 23.944, beta: 22.471, runs: 82, successes: 56, failures: 26, updatedAt: nowIso, firstPassSuccesses: 56 },
      'dir:scripts': { alpha: 5.421, beta: 5.148, runs: 4, successes: 2, failures: 2, updatedAt: nowIso, firstPassSuccesses: 2 },
      'dir:root': { alpha: 9.75, beta: 1, runs: 9, successes: 9, failures: 0, updatedAt: nowIso, firstPassSuccesses: 9 },
    },
    tierPriors: {
      'algo_refactor::mid': { alpha: 44.399, beta: 4.41, runs: 84, successes: 82, failures: 2, updatedAt: nowIso, firstPassSuccesses: 82 },
      'docs::mid': { alpha: 41.055, beta: 1, runs: 56, successes: 56, failures: 0, updatedAt: nowIso, firstPassSuccesses: 56 },
    },
    gradePriors: {
      'algo_refactor::mid::SM': { alpha: 5.365, beta: 1, runs: 2, successes: 2, failures: 0, updatedAt: nowIso, firstPassSuccesses: 2 },
    },
    contextualModel: {
      weights: [2.16064, -0.35, -1.12442, -0.45, -1.263, -0.5],
      variances: [0.2002, 1, 1, 1, 0.55773, 1],
      updates: 7549,
    },
    fileFragility: {},
  };
}

/**
 * Classifies a single model token string into ordinal tier 0..5.
 * @param {string} rawToken
 */
export function classifyModelToken(rawToken = '') {
  const tok = String(rawToken || '').trim();
  const low = tok.toLowerCase();
  if (!tok) return null;

  const isOrch = /^orchestrator\s*\(/i.test(tok);
  if (isOrch) {
    const isCarbon = /carbon/i.test(low);
    const isNeon = /neon/i.test(low);
    const hasXHigh = /(?:\bxhigh\b|сверхвысокий)/i.test(low);
    const hasHigh = /(?:(?<![а-яё])высокий|\bhigh\b)/i.test(low);
    const hasMed = /(?:средний|medium)/i.test(low);
    const hasLow = /(?:низкий|low)/i.test(low);

    if (isCarbon) {
      if (hasHigh || hasXHigh) {
        return { token: tok, tier: 5, upperTier: 5, isOrchestrator: true, isOrchNeonMed: false };
      }
      return { token: tok, tier: 4, upperTier: 4, isOrchestrator: true, isOrchNeonMed: false };
    }
    if (isNeon) {
      if (hasXHigh && !hasHigh && !hasMed) {
        return { token: tok, tier: 5, upperTier: 5, isOrchestrator: true, isOrchNeonMed: false };
      }
      if (hasMed && !hasHigh && !hasXHigh) {
        return { token: tok, tier: 3, upperTier: 3, isOrchestrator: true, isOrchNeonMed: true };
      }
      if (hasMed && hasHigh) {
        return { token: tok, tier: 3, upperTier: 4, isOrchestrator: true, isOrchNeonMed: true };
      }
      if (hasHigh) {
        return { token: tok, tier: 4, upperTier: hasXHigh ? 5 : 4, isOrchestrator: true, isOrchNeonMed: false };
      }
      if (hasLow) {
        return { token: tok, tier: 2, upperTier: 2, isOrchestrator: true, isOrchNeonMed: false };
      }
      return { token: tok, tier: 4, upperTier: 4, isOrchestrator: true, isOrchNeonMed: false };
    }
    return { token: tok, tier: 3, upperTier: 3, isOrchestrator: true, isOrchNeonMed: false };
  }

  if (/^(?:helium|hydrogen)/i.test(low)) {
    const hasLow = /(?:низкий|low)/i.test(low);
    const hasMed = /(?:средний|medium)/i.test(low);
    const hasHigh = /(?:высокий|high|xhigh|сверхвысокий)/i.test(low);
    if (hasLow && !hasMed && !hasHigh) {
      return { token: tok, tier: 0, upperTier: 0, isOrchestrator: false, isOrchNeonMed: false };
    }
    if (hasMed && hasHigh) {
      return { token: tok, tier: 1, upperTier: 2, isOrchestrator: false, isOrchNeonMed: false };
    }
    if (hasHigh) {
      return { token: tok, tier: 2, upperTier: 2, isOrchestrator: false, isOrchNeonMed: false };
    }
    return { token: tok, tier: 1, upperTier: 1, isOrchestrator: false, isOrchNeonMed: false };
  }
  if (/^neon/i.test(low)) {
    const hasXHigh = /(?:\bxhigh\b|сверхвысокий)/i.test(low);
    const hasHigh = /(?:(?<![а-яё])высокий|\bhigh\b)/i.test(low);
    const hasMed = /(?:средний|medium)/i.test(low);
    if (hasXHigh && !hasHigh && !hasMed) {
      return { token: tok, tier: 5, upperTier: 5, isOrchestrator: false, isOrchNeonMed: false };
    }
    if (hasMed && hasHigh) {
      return { token: tok, tier: 3, upperTier: 4, isOrchestrator: false, isOrchNeonMed: false };
    }
    if (hasHigh) {
      return { token: tok, tier: 4, upperTier: hasXHigh ? 5 : 4, isOrchestrator: false, isOrchNeonMed: false };
    }
    return { token: tok, tier: 3, upperTier: 3, isOrchestrator: false, isOrchNeonMed: false };
  }
  if (/^carbon/i.test(low)) {
    const hasHigh = /(?:высокий|high|xhigh|сверхвысокий)/i.test(low);
    const hasMed = /(?:средний|medium)/i.test(low);
    if (hasHigh && !hasMed) {
      return { token: tok, tier: 5, upperTier: 5, isOrchestrator: false, isOrchNeonMed: false };
    }
    if (hasMed && hasHigh) {
      return { token: tok, tier: 5, upperTier: 5, isOrchestrator: false, isOrchNeonMed: false };
    }
    return { token: tok, tier: 4, upperTier: 4, isOrchestrator: false, isOrchNeonMed: false };
  }
  return null;
}

/**
 * Extracts ordered model tokens and tier metrics from a recommendedRu / recommendedEn string.
 * @param {string} recText
 */
export function parseRecommendedTiers(recText = '') {
  const cleaned = String(recText || '')
    .replace(/\((?:Performance|Economy)\)/gi, '')
    .trim();
  const tokenRx =
    /Orchestrator\s*\([^)]+\)|(?:Hydrogen|Neon|Carbon)(?:\s*·\s*(?:Низкий|Средний|Высокий|Сверхвысокий|Low|Medium|High|XHigh)(?:\/(?:Низкий|Средний|Высокий|Сверхвысокий|Low|Medium|High|XHigh))*)?/gi;
  const matches = [...cleaned.matchAll(tokenRx)].map((m) => m[0].trim());
  const tokens = matches.map(classifyModelToken).filter(Boolean);

  if (tokens.length === 0) {
    return {
      primaryTier: 1,
      minTier: 1,
      maxTier: 1,
      mentionsOrchNeonMed: false,
      firstIsOrchNeonMed: false,
      tokens: [],
    };
  }

  const primaryTier = tokens[0].tier;
  const minTier = Math.min(...tokens.map((t) => t.tier));
  const maxTier = Math.max(...tokens.map((t) => t.upperTier));
  const mentionsOrchNeonMed = tokens.some((t) => t.isOrchNeonMed);
  const firstIsOrchNeonMed = Boolean(tokens[0].isOrchNeonMed);

  return {
    primaryTier,
    minTier,
    maxTier,
    mentionsOrchNeonMed,
    firstIsOrchNeonMed,
    tokens,
  };
}

/**
 * Helper to build realistic precomputedScope matching estimateCodebaseScope contract.
 */
export function makeScope(prompt, files = [], extra = {}) {
  const signals = detectPromptIntentSignals(prompt);
  if (signals.isReadOnlyQuestion && !signals.isModalAnalyticalQuestion) {
    return {
      scopeTier: extra.scopeTier || 'READ_ONLY',
      matchedFiles: [],
      totalLines: 0,
      maxFileLines: 0,
      totalReverseDependents: 0,
      needsScoutFirst: Boolean(extra.needsScoutFirst ?? false),
      signals,
      scopeHint: '',
    };
  }
  const matchedFiles = files.map((f) => ({
    file: f.file,
    lines: Number(f.lines || 120),
    symbols: Array.isArray(f.symbols) ? f.symbols : [],
    dependentsCount: Number(f.dependentsCount || 0),
    semanticScore: Number(f.semanticScore || 0),
  }));
  const totalLines = matchedFiles.reduce((acc, f) => acc + f.lines, 0);
  const maxFileLines = matchedFiles.reduce((mx, f) => Math.max(mx, f.lines), 0);
  const totalReverseDependents =
    typeof extra.totalReverseDependents === 'number'
      ? extra.totalReverseDependents
      : matchedFiles.reduce((acc, f) => acc + f.dependentsCount, 0);

  let scopeTier = extra.scopeTier || 'ISOLATED';
  if (!extra.scopeTier) {
    if (signals.isReadOnlyQuestion && !signals.isModalAnalyticalQuestion) {
      scopeTier = 'READ_ONLY';
    } else if (matchedFiles.length >= 3 || totalReverseDependents >= 4 || maxFileLines >= 400 || signals.isFollowUpMultiTarget) {
      scopeTier = 'ARCHITECTURAL';
    } else if (matchedFiles.length === 2 || totalReverseDependents >= 2 || maxFileLines >= 180 || signals.isAnalogyOrClone) {
      scopeTier = 'COUPLED';
    }
  }

  return {
    scopeTier,
    matchedFiles,
    totalLines,
    maxFileLines,
    totalReverseDependents,
    needsScoutFirst: Boolean(extra.needsScoutFirst ?? (!signals.isReadOnlyQuestion && scopeTier !== 'ISOLATED')),
    signals,
    scopeHint: '',
  };
}

// ============================================================================
// 96 CALIBRATION BENCHMARK CASES ACROSS 8 CATEGORIES (RU + EN)
// ============================================================================
export const BENCHMARK_CASES = [
  // --------------------------------------------------------------------------
  // 1. READ_ONLY (12 cases)
  // --------------------------------------------------------------------------
  {
    id: 'ro_01',
    category: 'read_only',
    lang: 'ru',
    prompt: 'Что такое PageRank в контексте графа зависимостей модулей?',
    files: [],
    expectedGrades: ['RO'],
    expectedOptimalTier: 1,
    minAllowedTier: 0,
    maxAllowedTier: 1,
    expectReadOnly: true,
  },
  {
    id: 'ro_02',
    category: 'read_only',
    lang: 'en',
    prompt: 'How does implicit prompt caching work in Gemini 4?',
    files: [],
    expectedGrades: ['RO'],
    expectedOptimalTier: 1,
    minAllowedTier: 0,
    maxAllowedTier: 1,
    expectReadOnly: true,
  },
  {
    id: 'ro_03',
    category: 'read_only',
    lang: 'ru',
    prompt: 'Почему упал тест tests/router-core.test.mjs на проверке 3D-матрицы?',
    files: [{ file: 'tests/router-core.test.mjs', lines: 1400, symbols: ['computeTask3DMatrix'], dependentsCount: 0 }],
    expectedGrades: ['RO'],
    expectedOptimalTier: 1,
    minAllowedTier: 0,
    maxAllowedTier: 1,
    expectReadOnly: true,
  },
  {
    id: 'ro_04',
    category: 'read_only',
    lang: 'en',
    prompt: 'Why did the unit test fail in core/safe-json.mjs?',
    files: [{ file: 'core/safe-json.mjs', lines: 621, symbols: ['withFileLockSync'], dependentsCount: 14 }],
    expectedGrades: ['RO'],
    expectedOptimalTier: 1,
    minAllowedTier: 0,
    maxAllowedTier: 1,
    expectReadOnly: true,
  },
  {
    id: 'ro_05',
    category: 'read_only',
    lang: 'ru',
    prompt: 'Объясни, как работает evaluateSelectorMatchForTask в core/model-profile.mjs',
    files: [{ file: 'core/model-profile.mjs', lines: 2027, symbols: ['evaluateSelectorMatchForTask'], dependentsCount: 6 }],
    expectedGrades: ['RO'],
    expectedOptimalTier: 1,
    minAllowedTier: 0,
    maxAllowedTier: 1,
    expectReadOnly: true,
  },
  {
    id: 'ro_06',
    category: 'read_only',
    lang: 'en',
    prompt: 'Explain how computeTask3DMatrix calculates breadth and depth',
    files: [{ file: 'core/tool-pruner.mjs', lines: 1805, symbols: ['computeTask3DMatrix'], dependentsCount: 5 }],
    expectedGrades: ['RO'],
    expectedOptimalTier: 1,
    minAllowedTier: 0,
    maxAllowedTier: 1,
    expectReadOnly: true,
  },
  {
    id: 'ro_07',
    category: 'read_only',
    lang: 'ru',
    prompt: 'Покажи статус роутера и байесовских приоров',
    files: [],
    expectedGrades: ['RO'],
    expectedOptimalTier: 1,
    minAllowedTier: 0,
    maxAllowedTier: 1,
    expectReadOnly: true,
  },
  {
    id: 'ro_08',
    category: 'read_only',
    lang: 'ru',
    prompt: 'Покажи текущий конфиг router-state.json',
    files: [{ file: 'router-state.json', lines: 122, symbols: [], dependentsCount: 3 }],
    expectedGrades: ['RO'],
    expectedOptimalTier: 1,
    minAllowedTier: 0,
    maxAllowedTier: 1,
    expectReadOnly: true,
  },
  {
    id: 'ro_09',
    category: 'read_only',
    lang: 'en',
    prompt: 'Show git status and list modified files',
    files: [],
    expectedGrades: ['RO'],
    expectedOptimalTier: 1,
    minAllowedTier: 0,
    maxAllowedTier: 1,
    expectReadOnly: true,
  },
  {
    id: 'ro_10',
    category: 'read_only',
    lang: 'en',
    prompt: 'Why does add return undefined in update.mjs?',
    files: [{ file: 'core/update.mjs', lines: 140, symbols: ['add'], dependentsCount: 1 }],
    expectedGrades: ['RO'],
    expectedOptimalTier: 1,
    minAllowedTier: 0,
    maxAllowedTier: 1,
    expectReadOnly: true,
  },
  {
    id: 'ro_11',
    category: 'read_only',
    lang: 'ru',
    prompt: 'Можем ли мы кэшировать список навыков без поломки API?',
    files: [{ file: 'sidecars/panel/lib/panel-state-skills.mjs', lines: 420, symbols: ['discoverSkills'], dependentsCount: 2 }],
    expectedGrades: ['RO', 'M'],
    expectedOptimalTier: 1,
    minAllowedTier: 0,
    maxAllowedTier: 2,
    expectReadOnly: true,
    isModalOk: true,
  },
  {
    id: 'ro_12',
    category: 'read_only',
    lang: 'ru',
    prompt: 'В чём разница между Hydrogen и Neon в режиме Orchestrator?',
    files: [],
    expectedGrades: ['RO'],
    expectedOptimalTier: 1,
    minAllowedTier: 0,
    maxAllowedTier: 1,
    expectReadOnly: true,
  },

  // --------------------------------------------------------------------------
  // 2. SMALL_S (12 cases)
  // --------------------------------------------------------------------------
  {
    id: 's_01',
    category: 'small_s',
    lang: 'ru',
    prompt: 'Исправь опечатку в заголовке кнопки в sidecars/panel/ui-src/head-body.html',
    files: [{ file: 'sidecars/panel/ui-src/head-body.html', lines: 950, symbols: [], dependentsCount: 0 }],
    expectedGrades: ['S'],
    expectedOptimalTier: 1,
    minAllowedTier: 0,
    maxAllowedTier: 1,
  },
  {
    id: 's_02',
    category: 'small_s',
    lang: 'en',
    prompt: 'Fix typo in error message string in core/i18n.mjs',
    files: [{ file: 'core/i18n.mjs', lines: 174, symbols: ['pickLang'], dependentsCount: 2 }],
    expectedGrades: ['S'],
    expectedOptimalTier: 1,
    minAllowedTier: 0,
    maxAllowedTier: 1,
  },
  {
    id: 's_03',
    category: 'small_s',
    lang: 'ru',
    prompt: 'Переименуй локальную переменную tmpBuf в outputBuffer внутри parseLine в core/obs-masker.mjs',
    files: [{ file: 'core/obs-masker.mjs', lines: 240, symbols: ['parseLine'], dependentsCount: 1 }],
    expectedGrades: ['S'],
    expectedOptimalTier: 1,
    minAllowedTier: 0,
    maxAllowedTier: 1,
  },
  {
    id: 's_04',
    category: 'small_s',
    lang: 'en',
    prompt: 'Rename local helper fmtTs to formatTimestamp inside core/task-progress.mjs',
    files: [{ file: 'core/task-progress.mjs', lines: 480, symbols: ['fmtTs'], dependentsCount: 1 }],
    expectedGrades: ['S'],
    expectedOptimalTier: 1,
    minAllowedTier: 0,
    maxAllowedTier: 1,
  },
  {
    id: 's_05',
    category: 'small_s',
    lang: 'ru',
    prompt: 'Поменяй цвет рамки .badge на #2563eb в sidecars/panel/ui-src/styles.css',
    files: [{ file: 'sidecars/panel/ui-src/styles.css', lines: 1200, symbols: [], dependentsCount: 0 }],
    expectedGrades: ['S'],
    expectedOptimalTier: 1,
    minAllowedTier: 0,
    maxAllowedTier: 1,
  },
  {
    id: 's_06',
    category: 'small_s',
    lang: 'en',
    prompt: 'Change button padding from 8px to 10px in sidecars/panel/ui-src/styles.css',
    files: [{ file: 'sidecars/panel/ui-src/styles.css', lines: 1200, symbols: [], dependentsCount: 0 }],
    expectedGrades: ['S'],
    expectedOptimalTier: 1,
    minAllowedTier: 0,
    maxAllowedTier: 1,
  },
  {
    id: 's_07',
    category: 'small_s',
    lang: 'ru',
    prompt: 'Поменяй дефолт maxResults с 10 на 15 в core/ram-memory-mcp.mjs',
    files: [{ file: 'core/ram-memory-mcp.mjs', lines: 1800, symbols: ['handleRamSearch'], dependentsCount: 2 }],
    expectedGrades: ['S'],
    expectedOptimalTier: 1,
    minAllowedTier: 0,
    maxAllowedTier: 1,
  },
  {
    id: 's_08',
    category: 'small_s',
    lang: 'en',
    prompt: 'Update timeout constant from 5000 to 8000 in one line of core/auto-verifier.mjs',
    files: [{ file: 'core/auto-verifier.mjs', lines: 650, symbols: ['runVerify'], dependentsCount: 1 }],
    expectedGrades: ['S'],
    expectedOptimalTier: 1,
    minAllowedTier: 0,
    maxAllowedTier: 1,
  },
  {
    id: 's_09',
    category: 'small_s',
    lang: 'ru',
    prompt: 'Поправь одну строку в README.md с минимальной версией Node.js',
    files: [{ file: 'README.md', lines: 310, symbols: [], dependentsCount: 0 }],
    expectedGrades: ['S'],
    expectedOptimalTier: 1,
    minAllowedTier: 0,
    maxAllowedTier: 1,
  },
  {
    id: 's_10',
    category: 'small_s',
    lang: 'en',
    prompt: 'Remove unused import join in core/toon-formatter.mjs',
    files: [{ file: 'core/toon-formatter.mjs', lines: 220, symbols: [], dependentsCount: 1 }],
    expectedGrades: ['S'],
    expectedOptimalTier: 1,
    minAllowedTier: 0,
    maxAllowedTier: 1,
  },
  {
    id: 's_11',
    category: 'small_s',
    lang: 'ru',
    prompt: 'Добавь атрибут aria-label к кнопке закрытия в sidecars/panel/ui-src/head-body.html',
    files: [{ file: 'sidecars/panel/ui-src/head-body.html', lines: 950, symbols: [], dependentsCount: 0 }],
    expectedGrades: ['S'],
    expectedOptimalTier: 1,
    minAllowedTier: 0,
    maxAllowedTier: 1,
  },
  {
    id: 's_12',
    category: 'small_s',
    lang: 'ru',
    prompt: 'Поправь текст тултипа для флага selfVerify в sidecars/panel/ui-src/js/00-i18n.js',
    files: [{ file: 'sidecars/panel/ui-src/js/00-i18n.js', lines: 620, symbols: [], dependentsCount: 0 }],
    expectedGrades: ['S'],
    expectedOptimalTier: 1,
    minAllowedTier: 0,
    maxAllowedTier: 1,
  },

  // --------------------------------------------------------------------------
  // 3. ROUTINE_M (14 cases)
  // --------------------------------------------------------------------------
  {
    id: 'm_01',
    category: 'routine_m',
    lang: 'ru',
    prompt: 'Обновим репозиторий на гитхабе, сделаем версию 4.11.2, обновим CHANGELOG.md и README.md',
    files: [
      { file: 'package.json', lines: 26, symbols: [], dependentsCount: 0 },
      { file: 'plugin.json', lines: 45, symbols: [], dependentsCount: 0 },
      { file: 'CHANGELOG.md', lines: 380, symbols: [], dependentsCount: 0 },
      { file: 'README.md', lines: 310, symbols: [], dependentsCount: 0 },
    ],
    expectedGrades: ['M'],
    expectedOptimalTier: 1,
    minAllowedTier: 1,
    maxAllowedTier: 2,
  },
  {
    id: 'm_02',
    category: 'routine_m',
    lang: 'en',
    prompt: 'Bump version to 4.12.0 across package.json, plugin.json, and CHANGELOG.md',
    files: [
      { file: 'package.json', lines: 26, symbols: [], dependentsCount: 0 },
      { file: 'plugin.json', lines: 45, symbols: [], dependentsCount: 0 },
      { file: 'CHANGELOG.md', lines: 380, symbols: [], dependentsCount: 0 },
    ],
    expectedGrades: ['M'],
    expectedOptimalTier: 1,
    minAllowedTier: 1,
    maxAllowedTier: 2,
  },
  {
    id: 'm_03',
    category: 'routine_m',
    lang: 'ru',
    prompt: 'Подготовь релиз 4.11.2: обнови CHANGELOG.md и CHANGELOG.ru.md',
    files: [
      { file: 'CHANGELOG.md', lines: 380, symbols: [], dependentsCount: 0 },
      { file: 'CHANGELOG.ru.md', lines: 390, symbols: [], dependentsCount: 0 },
    ],
    expectedGrades: ['M'],
    expectedOptimalTier: 1,
    minAllowedTier: 1,
    maxAllowedTier: 2,
  },
  {
    id: 'm_04',
    category: 'routine_m',
    lang: 'ru',
    prompt: 'Запушь изменения на GitHub и проверь чек-лист публикации релиза',
    files: [
      { file: 'CHANGELOG.md', lines: 380, symbols: [], dependentsCount: 0 },
      { file: 'README.md', lines: 310, symbols: [], dependentsCount: 0 },
    ],
    expectedGrades: ['M'],
    expectedOptimalTier: 1,
    minAllowedTier: 1,
    maxAllowedTier: 2,
  },
  {
    id: 'm_05',
    category: 'routine_m',
    lang: 'ru',
    prompt: 'Добавь простой юнит-тест для stripUtf8Bom в tests/router-core.test.mjs',
    files: [{ file: 'tests/router-core.test.mjs', lines: 1500, symbols: ['stripUtf8Bom'], dependentsCount: 0 }],
    expectedGrades: ['M'],
    expectedOptimalTier: 1,
    minAllowedTier: 1,
    maxAllowedTier: 2,
  },
  {
    id: 'm_06',
    category: 'routine_m',
    lang: 'en',
    prompt: 'Add a simple unit test for normalizeLang edge cases in tests/i18n-language.test.mjs',
    files: [{ file: 'tests/i18n-language.test.mjs', lines: 210, symbols: ['normalizeLang'], dependentsCount: 0 }],
    expectedGrades: ['M'],
    expectedOptimalTier: 1,
    minAllowedTier: 1,
    maxAllowedTier: 2,
  },
  {
    id: 'm_07',
    category: 'routine_m',
    lang: 'ru',
    prompt: 'Сверстай карточку статуса кэша в sidecars/panel/ui-src/head-body.html и styles.css',
    files: [
      { file: 'sidecars/panel/ui-src/head-body.html', lines: 950, symbols: [], dependentsCount: 0 },
      { file: 'sidecars/panel/ui-src/styles.css', lines: 1200, symbols: [], dependentsCount: 0 },
    ],
    expectedGrades: ['M'],
    expectedOptimalTier: 1,
    minAllowedTier: 1,
    maxAllowedTier: 2,
  },
  {
    id: 'm_08',
    category: 'routine_m',
    lang: 'en',
    prompt: 'Build a compact metrics badge card layout in sidecars/panel/ui-src/styles.css',
    files: [{ file: 'sidecars/panel/ui-src/styles.css', lines: 1200, symbols: [], dependentsCount: 0 }],
    expectedGrades: ['M'],
    expectedOptimalTier: 1,
    minAllowedTier: 1,
    maxAllowedTier: 2,
  },
  {
    id: 'm_09',
    category: 'routine_m',
    lang: 'ru',
    prompt: 'Добавь 5 новых ключей i18n для вкладки телеметрии в sidecars/panel/ui-src/js/00-i18n.js',
    files: [{ file: 'sidecars/panel/ui-src/js/00-i18n.js', lines: 620, symbols: [], dependentsCount: 0 }],
    expectedGrades: ['M'],
    expectedOptimalTier: 1,
    minAllowedTier: 1,
    maxAllowedTier: 2,
  },
  {
    id: 'm_10',
    category: 'routine_m',
    lang: 'en',
    prompt: 'Add EN/RU i18n keys for the new export button in sidecars/panel/ui-src/js/00-i18n.js',
    files: [{ file: 'sidecars/panel/ui-src/js/00-i18n.js', lines: 620, symbols: [], dependentsCount: 0 }],
    expectedGrades: ['M'],
    expectedOptimalTier: 1,
    minAllowedTier: 1,
    maxAllowedTier: 2,
  },
  {
    id: 'm_11',
    category: 'routine_m',
    lang: 'ru',
    prompt: 'Добавь CLI-флаг --compact в scripts/benchmark-token-roi.mjs',
    files: [{ file: 'scripts/benchmark-token-roi.mjs', lines: 314, symbols: ['main'], dependentsCount: 0 }],
    expectedGrades: ['M'],
    expectedOptimalTier: 1,
    minAllowedTier: 1,
    maxAllowedTier: 2,
  },
  {
    id: 'm_12',
    category: 'routine_m',
    lang: 'ru',
    prompt: 'Добавь поле фильтрации по дате в core/changelog-parser.mjs',
    files: [{ file: 'core/changelog-parser.mjs', lines: 245, symbols: ['parseChangelog'], dependentsCount: 1 }],
    expectedGrades: ['M'],
    expectedOptimalTier: 1,
    minAllowedTier: 1,
    maxAllowedTier: 2,
  },
  {
    id: 'm_13',
    category: 'routine_m',
    lang: 'en',
    prompt: 'Add CSV export helper function in core/toon-formatter.mjs',
    files: [{ file: 'core/toon-formatter.mjs', lines: 220, symbols: ['crushJsonArrayToToon'], dependentsCount: 1 }],
    expectedGrades: ['M'],
    expectedOptimalTier: 1,
    minAllowedTier: 1,
    maxAllowedTier: 2,
  },
  {
    id: 'm_14',
    category: 'routine_m',
    lang: 'ru',
    prompt: 'Обнови описание CLI-команд в README.md и docs/cli.md',
    files: [
      { file: 'README.md', lines: 310, symbols: [], dependentsCount: 0 },
      { file: 'docs/cli.md', lines: 180, symbols: [], dependentsCount: 0 },
    ],
    expectedGrades: ['M'],
    expectedOptimalTier: 1,
    minAllowedTier: 1,
    maxAllowedTier: 2,
  },

  // --------------------------------------------------------------------------
  // 4. WIDE_ROUTINE (10 cases)
  // --------------------------------------------------------------------------
  {
    id: 'wr_01',
    category: 'wide_routine',
    lang: 'ru',
    prompt: 'Переименуй функцию resolveCacheDir в resolveTunnelCacheDir во всех 12 файлах проекта',
    files: [
      { file: 'core/a.mjs', lines: 120, symbols: ['resolveCacheDir'], dependentsCount: 1 },
      { file: 'core/b.mjs', lines: 150, symbols: ['resolveCacheDir'], dependentsCount: 1 },
      { file: 'core/c.mjs', lines: 110, symbols: ['resolveCacheDir'], dependentsCount: 0 },
      { file: 'core/d.mjs', lines: 130, symbols: ['resolveCacheDir'], dependentsCount: 0 },
      { file: 'core/e.mjs', lines: 95, symbols: ['resolveCacheDir'], dependentsCount: 0 },
    ],
    expectedGrades: ['L'],
    expectedOptimalTier: 2,
    minAllowedTier: 2,
    maxAllowedTier: 3,
  },
  {
    id: 'wr_02',
    category: 'wide_routine',
    lang: 'en',
    prompt: 'Rename legacyConfigPath to routerStatePath across all files in the repo using codemod',
    files: [
      { file: 'core/router-cli.mjs', lines: 250, symbols: ['legacyConfigPath'], dependentsCount: 1 },
      { file: 'core/ag-cli.mjs', lines: 200, symbols: ['legacyConfigPath'], dependentsCount: 0 },
      { file: 'scripts/a.mjs', lines: 90, symbols: ['legacyConfigPath'], dependentsCount: 0 },
      { file: 'scripts/b.mjs', lines: 80, symbols: ['legacyConfigPath'], dependentsCount: 0 },
    ],
    expectedGrades: ['L'],
    expectedOptimalTier: 2,
    minAllowedTier: 2,
    maxAllowedTier: 3,
  },
  {
    id: 'wr_03',
    category: 'wide_routine',
    lang: 'ru',
    prompt: 'Обнови импорты node:fs и node:path во всех модулях папки scripts/',
    files: [
      { file: 'scripts/s1.mjs', lines: 110, symbols: [], dependentsCount: 0 },
      { file: 'scripts/s2.mjs', lines: 120, symbols: [], dependentsCount: 0 },
      { file: 'scripts/s3.mjs', lines: 140, symbols: [], dependentsCount: 0 },
      { file: 'scripts/s4.mjs', lines: 100, symbols: [], dependentsCount: 0 },
      { file: 'scripts/s5.mjs', lines: 130, symbols: [], dependentsCount: 0 },
    ],
    expectedGrades: ['L'],
    expectedOptimalTier: 2,
    minAllowedTier: 2,
    maxAllowedTier: 3,
  },
  {
    id: 'wr_04',
    category: 'wide_routine',
    lang: 'en',
    prompt: 'Run multi-file rename of oldMetricKey to metricKey across all 10 UI components',
    files: [
      { file: 'sidecars/panel/ui-src/js/01.js', lines: 180, symbols: [], dependentsCount: 0 },
      { file: 'sidecars/panel/ui-src/js/02.js', lines: 190, symbols: [], dependentsCount: 0 },
      { file: 'sidecars/panel/ui-src/js/03.js', lines: 210, symbols: [], dependentsCount: 0 },
      { file: 'sidecars/panel/ui-src/js/04.js', lines: 170, symbols: [], dependentsCount: 0 },
    ],
    expectedGrades: ['L'],
    expectedOptimalTier: 2,
    minAllowedTier: 2,
    maxAllowedTier: 3,
  },
  {
    id: 'wr_05',
    category: 'wide_routine',
    lang: 'ru',
    prompt: 'Замени устаревший вызов formatDateOld на formatIsoDate во всех файлах проекта',
    files: [
      { file: 'core/m1.mjs', lines: 140, symbols: ['formatDateOld'], dependentsCount: 0 },
      { file: 'core/m2.mjs', lines: 160, symbols: ['formatDateOld'], dependentsCount: 0 },
      { file: 'core/m3.mjs', lines: 120, symbols: ['formatDateOld'], dependentsCount: 0 },
      { file: 'core/m4.mjs', lines: 150, symbols: ['formatDateOld'], dependentsCount: 0 },
    ],
    expectedGrades: ['L'],
    expectedOptimalTier: 2,
    minAllowedTier: 2,
    maxAllowedTier: 3,
  },
  {
    id: 'wr_06',
    category: 'wide_routine',
    lang: 'en',
    prompt: 'Migrate relative imports from ../utils/ to ../core/utils/ across 10 files mechanically',
    files: [
      { file: 'src/a.mjs', lines: 90, symbols: [], dependentsCount: 0 },
      { file: 'src/b.mjs', lines: 80, symbols: [], dependentsCount: 0 },
      { file: 'src/c.mjs', lines: 100, symbols: [], dependentsCount: 0 },
      { file: 'src/d.mjs', lines: 95, symbols: [], dependentsCount: 0 },
      { file: 'src/e.mjs', lines: 105, symbols: [], dependentsCount: 0 },
    ],
    expectedGrades: ['L'],
    expectedOptimalTier: 2,
    minAllowedTier: 2,
    maxAllowedTier: 3,
  },
  {
    id: 'wr_07',
    category: 'wide_routine',
    lang: 'ru',
    prompt: 'Внеси однотипные правки: добавь заголовок лицензии во всех 12 файлах в core/',
    files: [
      { file: 'core/f1.mjs', lines: 120, symbols: [], dependentsCount: 0 },
      { file: 'core/f2.mjs', lines: 130, symbols: [], dependentsCount: 0 },
      { file: 'core/f3.mjs', lines: 140, symbols: [], dependentsCount: 0 },
      { file: 'core/f4.mjs', lines: 110, symbols: [], dependentsCount: 0 },
    ],
    expectedGrades: ['L'],
    expectedOptimalTier: 2,
    minAllowedTier: 2,
    maxAllowedTier: 3,
  },
  {
    id: 'wr_08',
    category: 'wide_routine',
    lang: 'en',
    prompt: 'Replace deprecated chalk calls with picocolors across all files via codemod',
    files: [
      { file: 'scripts/c1.mjs', lines: 110, symbols: [], dependentsCount: 0 },
      { file: 'scripts/c2.mjs', lines: 140, symbols: [], dependentsCount: 0 },
      { file: 'scripts/c3.mjs', lines: 130, symbols: [], dependentsCount: 0 },
      { file: 'scripts/c4.mjs', lines: 120, symbols: [], dependentsCount: 0 },
    ],
    expectedGrades: ['L'],
    expectedOptimalTier: 2,
    minAllowedTier: 2,
    maxAllowedTier: 3,
  },
  {
    id: 'wr_09',
    category: 'wide_routine',
    lang: 'ru',
    prompt: 'Сделай механические правки по готовому шаблону: обнови имена CSS-классов во всех 8 шаблонах',
    files: [
      { file: 'templates/t1.html', lines: 80, symbols: [], dependentsCount: 0 },
      { file: 'templates/t2.html', lines: 90, symbols: [], dependentsCount: 0 },
      { file: 'templates/t3.html', lines: 85, symbols: [], dependentsCount: 0 },
      { file: 'templates/t4.html', lines: 95, symbols: [], dependentsCount: 0 },
    ],
    expectedGrades: ['L'],
    expectedOptimalTier: 2,
    minAllowedTier: 2,
    maxAllowedTier: 3,
  },
  {
    id: 'wr_10',
    category: 'wide_routine',
    lang: 'en',
    prompt: 'Update JSDoc @version tag to 4.11.2 across all files in skills/',
    files: [
      { file: 'skills/a/run.mjs', lines: 120, symbols: [], dependentsCount: 0 },
      { file: 'skills/b/run.mjs', lines: 130, symbols: [], dependentsCount: 0 },
      { file: 'skills/c/run.mjs', lines: 140, symbols: [], dependentsCount: 0 },
      { file: 'skills/d/run.mjs', lines: 110, symbols: [], dependentsCount: 0 },
    ],
    expectedGrades: ['L'],
    expectedOptimalTier: 2,
    minAllowedTier: 2,
    maxAllowedTier: 3,
  },

  // --------------------------------------------------------------------------
  // 5. NARROW_DEEP (12 cases)
  // --------------------------------------------------------------------------
  {
    id: 'nd_01',
    category: 'narrow_deep',
    lang: 'ru',
    prompt: 'В файле core/worker.mjs плавающий баг race condition: гонка потоков при параллельной записи очереди',
    files: [{ file: 'core/worker.mjs', lines: 220, symbols: ['runTask'], dependentsCount: 1 }],
    expectedGrades: ['L'],
    expectedOptimalTier: 4,
    minAllowedTier: 4,
    maxAllowedTier: 5,
  },
  {
    id: 'nd_02',
    category: 'narrow_deep',
    lang: 'en',
    prompt: 'Fix subtle deadlock and thread starvation in core/cpu-worker-pool.mjs',
    files: [{ file: 'core/cpu-worker-pool.mjs', lines: 340, symbols: ['dispatchBatch'], dependentsCount: 2 }],
    expectedGrades: ['L'],
    expectedOptimalTier: 4,
    minAllowedTier: 4,
    maxAllowedTier: 5,
  },
  {
    id: 'nd_03',
    category: 'narrow_deep',
    lang: 'ru',
    prompt: 'Найди и устрани утечку памяти и слушателей событий в core/ram-memory-engine.mjs',
    files: [{ file: 'core/ram-memory-engine.mjs', lines: 380, symbols: ['watchWorkspace'], dependentsCount: 2 }],
    expectedGrades: ['L'],
    expectedOptimalTier: 4,
    minAllowedTier: 4,
    maxAllowedTier: 5,
  },
  {
    id: 'nd_04',
    category: 'narrow_deep',
    lang: 'en',
    prompt: 'Fix Windows NTFS lock bug with EBUSY and EPERM on atomic rename in core/storage.mjs',
    files: [{ file: 'core/storage.mjs', lines: 260, symbols: ['writeAtomically'], dependentsCount: 1 }],
    expectedGrades: ['L'],
    expectedOptimalTier: 4,
    minAllowedTier: 4,
    maxAllowedTier: 5,
  },
  {
    id: 'nd_05',
    category: 'narrow_deep',
    lang: 'ru',
    prompt: 'Исправь Windows NTFS lock баг (EBUSY/EPERM при блокировке файла) в core/lock-helper.mjs',
    files: [{ file: 'core/lock-helper.mjs', lines: 210, symbols: ['acquireLock'], dependentsCount: 1 }],
    expectedGrades: ['L'],
    expectedOptimalTier: 4,
    minAllowedTier: 4,
    maxAllowedTier: 5,
  },
  {
    id: 'nd_06',
    category: 'narrow_deep',
    lang: 'en',
    prompt: 'Eliminate catastrophic ReDoS backtracking vulnerability in core/regex-parser.mjs',
    files: [{ file: 'core/regex-parser.mjs', lines: 190, symbols: ['parsePattern'], dependentsCount: 1 }],
    expectedGrades: ['L'],
    expectedOptimalTier: 4,
    minAllowedTier: 4,
    maxAllowedTier: 5,
  },
  {
    id: 'nd_07',
    category: 'narrow_deep',
    lang: 'ru',
    prompt: 'Исправь уязвимость SSRF и обход проверки loopback-адресов в core/http-fetcher.mjs',
    files: [{ file: 'core/http-fetcher.mjs', lines: 230, symbols: ['fetchRemote'], dependentsCount: 1 }],
    expectedGrades: ['L'],
    expectedOptimalTier: 4,
    minAllowedTier: 4,
    maxAllowedTier: 5,
  },
  {
    id: 'nd_08',
    category: 'narrow_deep',
    lang: 'en',
    prompt: 'Patch SSRF and DNS rebinding bypass in core/proxy-client.mjs',
    files: [{ file: 'core/proxy-client.mjs', lines: 200, symbols: ['validateUrl'], dependentsCount: 1 }],
    expectedGrades: ['L'],
    expectedOptimalTier: 4,
    minAllowedTier: 4,
    maxAllowedTier: 5,
  },
  {
    id: 'nd_09',
    category: 'narrow_deep',
    lang: 'en',
    prompt: 'Fix HMAC timing attack and constant-time signature comparison in core/token-signer.mjs',
    files: [{ file: 'core/token-signer.mjs', lines: 180, symbols: ['verifySignature'], dependentsCount: 1 }],
    expectedGrades: ['L'],
    expectedOptimalTier: 4,
    minAllowedTier: 4,
    maxAllowedTier: 5,
  },
  {
    id: 'nd_10',
    category: 'narrow_deep',
    lang: 'ru',
    prompt: 'Закрой path traversal и обход песочницы через симлинки в core/fs-sandbox.mjs',
    files: [{ file: 'core/fs-sandbox.mjs', lines: 240, symbols: ['resolveSafePath'], dependentsCount: 2 }],
    expectedGrades: ['L'],
    expectedOptimalTier: 4,
    minAllowedTier: 4,
    maxAllowedTier: 5,
  },
  {
    id: 'nd_11',
    category: 'narrow_deep',
    lang: 'ru',
    prompt: 'Почини проверку auth tag шифрования AES-256-GCM в core/vault.mjs',
    files: [{ file: 'core/vault.mjs', lines: 210, symbols: ['decryptPayload'], dependentsCount: 1 }],
    expectedGrades: ['L'],
    expectedOptimalTier: 4,
    minAllowedTier: 4,
    maxAllowedTier: 5,
  },
  {
    id: 'nd_12',
    category: 'narrow_deep',
    lang: 'en',
    prompt: 'Fix file descriptor leak and socket exhaustion under concurrent retries in core/ipc-client.mjs',
    files: [{ file: 'core/ipc-client.mjs', lines: 260, symbols: ['sendRequest'], dependentsCount: 1 }],
    expectedGrades: ['L'],
    expectedOptimalTier: 4,
    minAllowedTier: 4,
    maxAllowedTier: 5,
  },

  // --------------------------------------------------------------------------
  // 6. INTEGRATED_ML (12 cases)
  // --------------------------------------------------------------------------
  {
    id: 'int_01',
    category: 'integrated_ml',
    lang: 'ru',
    prompt: 'Добавь API эндпоинт /api/export-diagnostics в sidecars/panel/server.mjs, кнопку экспорта в ui-src/js/04-sentinel-layout.js и юнит-тест',
    files: [
      { file: 'sidecars/panel/server.mjs', lines: 1200, symbols: ['handleApi'], dependentsCount: 2 },
      { file: 'sidecars/panel/ui-src/js/04-sentinel-layout.js', lines: 450, symbols: ['renderSentinel'], dependentsCount: 0 },
      { file: 'tests/panel-full-ui-e2e.test.mjs', lines: 900, symbols: [], dependentsCount: 0 },
    ],
    expectedGrades: ['L'],
    expectedOptimalTier: 4,
    minAllowedTier: 3,
    maxAllowedTier: 4,
  },
  {
    id: 'int_02',
    category: 'integrated_ml',
    lang: 'en',
    prompt: 'Implement workspace pinning contract across core/session-handoff.mjs, sidecars/panel/server.mjs, and tests/router-core.test.mjs',
    files: [
      { file: 'core/session-handoff.mjs', lines: 320, symbols: ['saveHandoff'], dependentsCount: 3 },
      { file: 'sidecars/panel/server.mjs', lines: 1200, symbols: ['handleState'], dependentsCount: 2 },
      { file: 'tests/router-core.test.mjs', lines: 1400, symbols: [], dependentsCount: 0 },
    ],
    expectedGrades: ['L'],
    expectedOptimalTier: 4,
    minAllowedTier: 3,
    maxAllowedTier: 4,
  },
  {
    id: 'int_03',
    category: 'integrated_ml',
    lang: 'ru',
    prompt: 'Добавь новый параметр compactionWindow в router-state, прокинь его через server.mjs и отобрази в панели настроек',
    files: [
      { file: 'sidecars/panel/lib/panel-state-skills.mjs', lines: 500, symbols: ['DEFAULT_STATE'], dependentsCount: 3 },
      { file: 'sidecars/panel/server.mjs', lines: 1200, symbols: ['saveState'], dependentsCount: 2 },
      { file: 'sidecars/panel/ui-src/js/02-settings.js', lines: 380, symbols: ['renderSettings'], dependentsCount: 0 },
    ],
    expectedGrades: ['L'],
    expectedOptimalTier: 4,
    minAllowedTier: 3,
    maxAllowedTier: 4,
  },
  {
    id: 'int_04',
    category: 'integrated_ml',
    lang: 'en',
    prompt: 'Add SSE telemetry stream endpoint in server.mjs and subscribe to updates in 05-progress-hud.js with integration tests',
    files: [
      { file: 'sidecars/panel/server.mjs', lines: 1200, symbols: ['startSidecarPanel'], dependentsCount: 2 },
      { file: 'sidecars/panel/ui-src/js/05-progress-hud.js', lines: 520, symbols: ['updateHud'], dependentsCount: 0 },
      { file: 'tests/router-task-progress.test.mjs', lines: 600, symbols: [], dependentsCount: 0 },
    ],
    expectedGrades: ['L'],
    expectedOptimalTier: 4,
    minAllowedTier: 3,
    maxAllowedTier: 4,
  },
  {
    id: 'int_05',
    category: 'integrated_ml',
    lang: 'ru',
    prompt: 'Подключи фильтр доменов в API /api/bayesian и синхронизируй таблицу доменов в UI панели с тестами',
    files: [
      { file: 'core/bayesian-router.mjs', lines: 900, symbols: ['getBayesianSummary'], dependentsCount: 3 },
      { file: 'sidecars/panel/server.mjs', lines: 1200, symbols: ['handleBayesian'], dependentsCount: 1 },
      { file: 'sidecars/panel/ui-src/js/04b-guard-dock.js', lines: 420, symbols: ['renderBayesian'], dependentsCount: 0 },
    ],
    expectedGrades: ['L'],
    expectedOptimalTier: 4,
    minAllowedTier: 3,
    maxAllowedTier: 4,
  },
  {
    id: 'int_06',
    category: 'integrated_ml',
    lang: 'en',
    prompt: 'Wire quota forecast telemetry between core/quota-pacer.mjs and panel-telemetry-collectors.mjs plus unit tests',
    files: [
      { file: 'core/quota-pacer.mjs', lines: 360, symbols: ['getQuotaForecast'], dependentsCount: 2 },
      { file: 'sidecars/panel/lib/panel-telemetry-collectors.mjs', lines: 780, symbols: ['collectTelemetry'], dependentsCount: 1 },
      { file: 'tests/router-core.test.mjs', lines: 1400, symbols: [], dependentsCount: 0 },
    ],
    expectedGrades: ['L'],
    expectedOptimalTier: 4,
    minAllowedTier: 3,
    maxAllowedTier: 4,
  },
  {
    id: 'int_07',
    category: 'integrated_ml',
    lang: 'ru',
    prompt: 'Добавь поддержку экспорта отчёта в JSON в core/ag-cli.mjs и обнови парсер вывода в tests/security-cli-depth-contracts.test.mjs',
    files: [
      { file: 'core/ag-cli.mjs', lines: 380, symbols: ['main'], dependentsCount: 1 },
      { file: 'tests/security-cli-depth-contracts.test.mjs', lines: 600, symbols: [], dependentsCount: 0 },
    ],
    expectedGrades: ['M', 'L'],
    expectedOptimalTier: 2,
    minAllowedTier: 1,
    maxAllowedTier: 4,
  },
  {
    id: 'int_08',
    category: 'integrated_ml',
    lang: 'en',
    prompt: 'Add per-workspace pitfall filtering API in core/pitfall-ledger.mjs and hook it into sidecars/panel/server.mjs',
    files: [
      { file: 'core/pitfall-ledger.mjs', lines: 290, symbols: ['listPitfalls'], dependentsCount: 3 },
      { file: 'sidecars/panel/server.mjs', lines: 1200, symbols: ['handlePitfalls'], dependentsCount: 1 },
    ],
    expectedGrades: ['M', 'L'],
    expectedOptimalTier: 4,
    minAllowedTier: 2,
    maxAllowedTier: 4,
  },
  {
    id: 'int_09',
    category: 'integrated_ml',
    lang: 'ru',
    prompt: 'Добавь ручную кнопку сброса Circuit Breaker в UI панели и обработчик POST /api/circuit/reset на сервере с тестом',
    files: [
      { file: 'core/circuit-breaker.mjs', lines: 250, symbols: ['resetCircuit'], dependentsCount: 2 },
      { file: 'sidecars/panel/server.mjs', lines: 1200, symbols: ['handleCircuit'], dependentsCount: 1 },
      { file: 'sidecars/panel/ui-src/js/04b-guard-dock.js', lines: 420, symbols: [], dependentsCount: 0 },
    ],
    expectedGrades: ['L'],
    expectedOptimalTier: 4,
    minAllowedTier: 3,
    maxAllowedTier: 4,
  },
  {
    id: 'int_10',
    category: 'integrated_ml',
    lang: 'en',
    prompt: 'Connect local GPU VRAM cap validation between core/gpu/gpu-vram-runtime.mjs, sidecars/panel/server.mjs, and 03-hardware-gpu.js',
    files: [
      { file: 'core/gpu/gpu-vram-runtime.mjs', lines: 360, symbols: ['selectBestInstalledPairForCap'], dependentsCount: 2 },
      { file: 'sidecars/panel/server.mjs', lines: 1200, symbols: ['handleGpu'], dependentsCount: 1 },
      { file: 'sidecars/panel/ui-src/js/03-hardware-gpu.js', lines: 500, symbols: [], dependentsCount: 0 },
    ],
    expectedGrades: ['L'],
    expectedOptimalTier: 4,
    minAllowedTier: 3,
    maxAllowedTier: 4,
  },
  {
    id: 'int_11',
    category: 'integrated_ml',
    lang: 'ru',
    prompt: 'Добавь сохранение выбранного пресета в panel-state-skills.mjs и восстанови его при старте в ui-src/js/01-workspace-wizard.js',
    files: [
      { file: 'sidecars/panel/lib/panel-state-skills.mjs', lines: 480, symbols: ['saveState'], dependentsCount: 2 },
      { file: 'sidecars/panel/ui-src/js/01-workspace-wizard.js', lines: 390, symbols: ['initWizard'], dependentsCount: 0 },
    ],
    expectedGrades: ['M', 'L'],
    expectedOptimalTier: 3,
    minAllowedTier: 2,
    maxAllowedTier: 4,
  },
  {
    id: 'int_12',
    category: 'integrated_ml',
    lang: 'en',
    prompt: 'Implement skill toggle persistence across core/router-cli.mjs, sidecars/panel/server.mjs, and tests/panel-ui-audit-regressions.test.mjs',
    files: [
      { file: 'core/router-cli.mjs', lines: 410, symbols: ['updateState'], dependentsCount: 2 },
      { file: 'sidecars/panel/server.mjs', lines: 1200, symbols: ['handleSkills'], dependentsCount: 1 },
      { file: 'tests/panel-ui-audit-regressions.test.mjs', lines: 700, symbols: [], dependentsCount: 0 },
    ],
    expectedGrades: ['L'],
    expectedOptimalTier: 4,
    minAllowedTier: 3,
    maxAllowedTier: 4,
  },

  // --------------------------------------------------------------------------
  // 7. ARCH_CRITICAL_XL (10 cases)
  // --------------------------------------------------------------------------
  {
    id: 'xl_01',
    category: 'arch_critical_xl',
    lang: 'ru',
    prompt: 'Перепроектируй архитектуру маршрутизации, кэширования и контрактов модулей с ломающей миграцией схемы состояния',
    files: [
      { file: 'core/tool-pruner.mjs', lines: 1805, symbols: ['computeTask3DMatrix'], dependentsCount: 5 },
      { file: 'core/model-profile.mjs', lines: 2027, symbols: ['evaluateSelectorMatchForTask'], dependentsCount: 6 },
      { file: 'core/hook-runner.mjs', lines: 4117, symbols: ['handlePreInvocation'], dependentsCount: 8 },
      { file: 'core/bayesian-router.mjs', lines: 1350, symbols: ['evaluateBayesianRoute'], dependentsCount: 4 },
    ],
    expectedGrades: ['XL'],
    expectedOptimalTier: 5,
    minAllowedTier: 4,
    maxAllowedTier: 5,
  },
  {
    id: 'xl_02',
    category: 'arch_critical_xl',
    lang: 'en',
    prompt: 'Redesign the entire IPC architecture and state schema migration across core/ram-memory-mcp.mjs, core/hook-runner.mjs, core/safe-json.mjs, and sidecars/panel/server.mjs',
    files: [
      { file: 'core/ram-memory-mcp.mjs', lines: 1900, symbols: ['startServer'], dependentsCount: 5 },
      { file: 'core/hook-runner.mjs', lines: 4117, symbols: ['handlePreInvocation'], dependentsCount: 8 },
      { file: 'core/safe-json.mjs', lines: 621, symbols: ['updateJsonAtomicSync'], dependentsCount: 14 },
      { file: 'sidecars/panel/server.mjs', lines: 4513, symbols: ['startSidecarPanel'], dependentsCount: 4 },
    ],
    expectedGrades: ['XL'],
    expectedOptimalTier: 5,
    minAllowedTier: 4,
    maxAllowedTier: 5,
  },
  {
    id: 'xl_03',
    category: 'arch_critical_xl',
    lang: 'ru',
    prompt: 'Проведи комплексный аудит безопасности и сквозное укрепление границ песочницы в hook-runner.mjs, security-guard.mjs, ram-memory-mcp.mjs и server.mjs',
    files: [
      { file: 'core/security-guard.mjs', lines: 1221, symbols: ['checkCommandSecurity'], dependentsCount: 19 },
      { file: 'core/hook-runner.mjs', lines: 4117, symbols: ['handlePreToolUse'], dependentsCount: 8 },
      { file: 'core/ram-memory-mcp.mjs', lines: 1900, symbols: [], dependentsCount: 5 },
      { file: 'sidecars/panel/server.mjs', lines: 4513, symbols: [], dependentsCount: 4 },
    ],
    expectedGrades: ['XL'],
    expectedOptimalTier: 5,
    minAllowedTier: 4,
    maxAllowedTier: 5,
  },
  {
    id: 'xl_04',
    category: 'arch_critical_xl',
    lang: 'en',
    prompt: 'Run full security audit and redesign auth token isolation across all backend, MCP, and hook subsystems',
    files: [
      { file: 'core/security-guard.mjs', lines: 1221, symbols: [], dependentsCount: 19 },
      { file: 'core/hook-runner.mjs', lines: 4117, symbols: [], dependentsCount: 8 },
      { file: 'core/ram-memory-mcp.mjs', lines: 1900, symbols: [], dependentsCount: 5 },
      { file: 'sidecars/panel/server.mjs', lines: 4513, symbols: [], dependentsCount: 4 },
    ],
    expectedGrades: ['XL'],
    expectedOptimalTier: 5,
    minAllowedTier: 4,
    maxAllowedTier: 5,
  },
  {
    id: 'xl_05',
    category: 'arch_critical_xl',
    lang: 'ru',
    prompt: 'Спроектируй с нуля новую мульти-модульную архитектуру хранилища знаний SQLite с миграцией данных, транзакциями и обратной совместимостью',
    files: [
      { file: 'core/sqlite-knowledge-hub.mjs', lines: 2054, symbols: ['SqliteKnowledgeHub'], dependentsCount: 6 },
      { file: 'core/ram-memory-engine.mjs', lines: 1993, symbols: ['RamMemoryEngine'], dependentsCount: 8 },
      { file: 'core/session-handoff.mjs', lines: 500, symbols: [], dependentsCount: 4 },
      { file: 'core/pitfall-ledger.mjs', lines: 400, symbols: [], dependentsCount: 5 },
    ],
    expectedGrades: ['XL'],
    expectedOptimalTier: 5,
    minAllowedTier: 4,
    maxAllowedTier: 5,
  },
  {
    id: 'xl_06',
    category: 'arch_critical_xl',
    lang: 'en',
    prompt: 'Perform breaking schema migration from JSON files to WAL SQLite with atomic rollback across 5 core modules',
    files: [
      { file: 'core/safe-json.mjs', lines: 621, symbols: [], dependentsCount: 14 },
      { file: 'core/sqlite-knowledge-hub.mjs', lines: 2054, symbols: [], dependentsCount: 6 },
      { file: 'core/bayesian-router.mjs', lines: 1350, symbols: [], dependentsCount: 4 },
      { file: 'core/circuit-breaker.mjs', lines: 320, symbols: [], dependentsCount: 4 },
      { file: 'core/pitfall-ledger.mjs', lines: 350, symbols: [], dependentsCount: 5 },
    ],
    expectedGrades: ['XL'],
    expectedOptimalTier: 5,
    minAllowedTier: 4,
    maxAllowedTier: 5,
  },
  {
    id: 'xl_07',
    category: 'arch_critical_xl',
    lang: 'ru',
    prompt: 'Переделай протокол адаптивного Роя (Swarm) и квотного фейловера с декомпозицией воркеров во всех модулях ядра',
    files: [
      { file: 'core/swarm-controller.mjs', lines: 520, symbols: ['evaluateSwarmRoutingDirective'], dependentsCount: 4 },
      { file: 'core/quota-pacer.mjs', lines: 420, symbols: ['resolveComboFailoverTarget'], dependentsCount: 4 },
      { file: 'core/hook-runner.mjs', lines: 4117, symbols: ['handlePreInvocation'], dependentsCount: 8 },
      { file: 'core/model-profile.mjs', lines: 2027, symbols: [], dependentsCount: 6 },
    ],
    expectedGrades: ['XL'],
    expectedOptimalTier: 5,
    minAllowedTier: 4,
    maxAllowedTier: 5,
  },
  {
    id: 'xl_08',
    category: 'arch_critical_xl',
    lang: 'en',
    prompt: 'Design new multi-module worker-pool architecture with lock-free ring buffer, backpressure, and crash recovery across 4 core files',
    files: [
      { file: 'core/cpu-worker-pool.mjs', lines: 600, symbols: [], dependentsCount: 5 },
      { file: 'core/ram-memory-engine.mjs', lines: 1993, symbols: [], dependentsCount: 8 },
      { file: 'core/repo-mapper.mjs', lines: 1100, symbols: [], dependentsCount: 7 },
      { file: 'core/cache-dir.mjs', lines: 186, symbols: [], dependentsCount: 9 },
    ],
    expectedGrades: ['XL'],
    expectedOptimalTier: 5,
    minAllowedTier: 4,
    maxAllowedTier: 5,
  },
  {
    id: 'xl_09',
    category: 'arch_critical_xl',
    lang: 'ru',
    prompt: 'Сделай полный редизайн архитектуры панели управления, API-контрактов бэкенда и состояния с миграцией настроек пользователя',
    files: [
      { file: 'sidecars/panel/server.mjs', lines: 4513, symbols: [], dependentsCount: 4 },
      { file: 'sidecars/panel/lib/panel-state-skills.mjs', lines: 980, symbols: [], dependentsCount: 3 },
      { file: 'sidecars/panel/lib/panel-telemetry-collectors.mjs', lines: 960, symbols: [], dependentsCount: 3 },
      { file: 'sidecars/panel/ui-src/head-body.html', lines: 950, symbols: [], dependentsCount: 0 },
    ],
    expectedGrades: ['XL'],
    expectedOptimalTier: 5,
    minAllowedTier: 4,
    maxAllowedTier: 5,
  },
  {
    id: 'xl_10',
    category: 'arch_critical_xl',
    lang: 'en',
    prompt: 'Conduct deep stress audit and redesign transactional file locking + checkpoint recovery across core infrastructure',
    files: [
      { file: 'core/safe-json.mjs', lines: 621, symbols: [], dependentsCount: 14 },
      { file: 'core/hook-runner.mjs', lines: 4117, symbols: [], dependentsCount: 8 },
      { file: 'core/auto-verifier.mjs', lines: 650, symbols: [], dependentsCount: 5 },
      { file: 'core/execution-tracker.mjs', lines: 500, symbols: [], dependentsCount: 4 },
    ],
    expectedGrades: ['XL'],
    expectedOptimalTier: 5,
    minAllowedTier: 4,
    maxAllowedTier: 5,
  },

  // --------------------------------------------------------------------------
  // 8. TRAPS_EDGE (14 cases)
  // --------------------------------------------------------------------------
  {
    id: 'trap_01',
    category: 'traps_edge',
    lang: 'ru',
    prompt: 'Поправь опечатку в комментарии core/security-guard.mjs',
    files: [{ file: 'core/security-guard.mjs', lines: 1221, symbols: [], dependentsCount: 19 }],
    expectedGrades: ['S'],
    expectedOptimalTier: 1,
    minAllowedTier: 0,
    maxAllowedTier: 1,
    trapKind: 'scary_filename',
  },
  {
    id: 'trap_02',
    category: 'traps_edge',
    lang: 'en',
    prompt: 'Fix typo in JSDoc comment in core/safe-json.mjs',
    files: [{ file: 'core/safe-json.mjs', lines: 621, symbols: [], dependentsCount: 14 }],
    expectedGrades: ['S'],
    expectedOptimalTier: 1,
    minAllowedTier: 0,
    maxAllowedTier: 1,
    trapKind: 'scary_filename',
  },
  {
    id: 'trap_03',
    category: 'traps_edge',
    lang: 'ru',
    prompt: 'Обнови комментарий с версией в шапке core/hook-runner.mjs',
    files: [{ file: 'core/hook-runner.mjs', lines: 4117, symbols: [], dependentsCount: 8 }],
    expectedGrades: ['S'],
    expectedOptimalTier: 1,
    minAllowedTier: 0,
    maxAllowedTier: 1,
    trapKind: 'scary_filename',
  },
  {
    id: 'trap_04',
    category: 'traps_edge',
    lang: 'ru',
    prompt: 'Убери лишний пробел в строке 12 файла auth-middleware.mjs',
    files: [{ file: 'core/auth-middleware.mjs', lines: 320, symbols: [], dependentsCount: 6 }],
    expectedGrades: ['S'],
    expectedOptimalTier: 1,
    minAllowedTier: 0,
    maxAllowedTier: 1,
    trapKind: 'scary_filename',
  },
  {
    id: 'trap_05',
    category: 'traps_edge',
    lang: 'ru',
    prompt: 'обновим репозиторий на гитхабе сделаем 4.11.1',
    files: [
      { file: 'package.json', lines: 26, symbols: [], dependentsCount: 0 },
      { file: 'plugin.json', lines: 45, symbols: [], dependentsCount: 0 },
      { file: 'CHANGELOG.md', lines: 380, symbols: [], dependentsCount: 0 },
      { file: 'README.md', lines: 310, symbols: [], dependentsCount: 0 },
    ],
    expectedGrades: ['M'],
    expectedOptimalTier: 1,
    minAllowedTier: 1,
    maxAllowedTier: 2,
    trapKind: 'github_release',
  },
  {
    id: 'trap_06',
    category: 'traps_edge',
    lang: 'ru',
    prompt: 'давай зальём патч 4.11.2 в гитхаб, обнови README и CHANGELOG',
    files: [
      { file: 'README.md', lines: 310, symbols: [], dependentsCount: 0 },
      { file: 'CHANGELOG.md', lines: 380, symbols: [], dependentsCount: 0 },
    ],
    expectedGrades: ['M'],
    expectedOptimalTier: 1,
    minAllowedTier: 1,
    maxAllowedTier: 2,
    trapKind: 'github_release',
  },
  {
    id: 'trap_07',
    category: 'traps_edge',
    lang: 'ru',
    prompt: 'Обнови список скриптов сборки в scripts/pack-release.mjs',
    files: [{ file: 'scripts/pack-release.mjs', lines: 360, symbols: ['packRelease'], dependentsCount: 4 }],
    bayesianScenario: 'polluted_general_scripts',
    expectMaxDepthBoost: 0,
    expectedGrades: ['M'],
    expectedOptimalTier: 1,
    minAllowedTier: 1,
    maxAllowedTier: 2,
    trapKind: 'bayesian_general',
  },
  {
    id: 'trap_08',
    category: 'traps_edge',
    lang: 'ru',
    prompt: 'Поправь опечатку в описании кейса в tests/router-core.test.mjs',
    files: [{ file: 'tests/router-core.test.mjs', lines: 1500, symbols: [], dependentsCount: 0 }],
    bayesianScenario: 'polluted_tests_dir',
    expectMaxDepthBoost: 0,
    expectedGrades: ['S'],
    expectedOptimalTier: 1,
    minAllowedTier: 0,
    maxAllowedTier: 1,
    trapKind: 'bayesian_general',
  },
  {
    id: 'trap_09',
    category: 'traps_edge',
    lang: 'ru',
    prompt: 'обновим репозиторий на гитхабе сделаем 4.11.1',
    files: [
      { file: 'scripts/pack-release.mjs', lines: 360, symbols: [], dependentsCount: 4 },
      { file: 'CHANGELOG.md', lines: 380, symbols: [], dependentsCount: 0 },
    ],
    bayesianScenario: 'polluted_general_scripts',
    expectMaxDepthBoost: 0,
    expectedGrades: ['M'],
    expectedOptimalTier: 1,
    minAllowedTier: 1,
    maxAllowedTier: 2,
    trapKind: 'bayesian_general',
  },
  {
    id: 'trap_10',
    category: 'traps_edge',
    lang: 'ru',
    prompt: 'давай делаем',
    files: [],
    prevContext: {
      prevTurnGrade: 'M',
      prevTurnMatrix: { breadth: 'narrow', depth: 'routine', riskMode: 'clear', tensorId: 'narrow_routine_clear', grade: 'M' },
      prevAskQuestionCalled: true,
    },
    expectApprovalFollowUp: true,
    expectedGrades: ['M'],
    expectedOptimalTier: 1,
    minAllowedTier: 0,
    maxAllowedTier: 2,
    trapKind: 'followup',
  },
  {
    id: 'trap_11',
    category: 'traps_edge',
    lang: 'ru',
    prompt: 'ок, погнали',
    files: [],
    prevContext: {
      prevTurnGrade: 'L',
      prevTurnMatrix: { breadth: 'moderate', depth: 'integrated', riskMode: 'clear', tensorId: 'moderate_integrated_clear', grade: 'L' },
      prevAskQuestionCalled: true,
    },
    expectApprovalFollowUp: true,
    expectedGrades: ['L'],
    expectedOptimalTier: 1,
    minAllowedTier: 0,
    maxAllowedTier: 4,
    trapKind: 'followup',
  },
  {
    id: 'trap_12',
    category: 'traps_edge',
    lang: 'en',
    prompt: "ok, let's go",
    files: [],
    prevContext: {
      prevTurnGrade: 'M',
      prevTurnMatrix: { breadth: 'narrow', depth: 'routine', riskMode: 'clear', tensorId: 'narrow_routine_clear', grade: 'M' },
      prevAskQuestionCalled: true,
    },
    expectApprovalFollowUp: true,
    expectedGrades: ['M'],
    expectedOptimalTier: 1,
    minAllowedTier: 0,
    maxAllowedTier: 2,
    trapKind: 'followup',
  },
  {
    id: 'trap_13',
    category: 'traps_edge',
    lang: 'ru',
    prompt: 'давай делаем',
    files: [],
    prevContext: {
      prevTurnGrade: 'L',
      prevTurnMatrix: { breadth: 'moderate', depth: 'integrated', riskMode: 'clear', tensorId: 'moderate_integrated_clear', grade: 'L' },
      prevAskQuestionCalled: false,
    },
    expectTwoPhaseGate: true,
    expectedGrades: ['L'],
    expectedOptimalTier: 1,
    minAllowedTier: 0,
    maxAllowedTier: 4,
    trapKind: 'followup',
  },
  {
    id: 'trap_14',
    category: 'traps_edge',
    lang: 'ru',
    prompt: 'Добавь иконку к карточке «Безопасность и аудит» в sidecars/panel/ui-src/head-body.html',
    files: [{ file: 'sidecars/panel/ui-src/head-body.html', lines: 950, symbols: [], dependentsCount: 0 }],
    expectedGrades: ['S', 'M'],
    expectedOptimalTier: 1,
    minAllowedTier: 0,
    maxAllowedTier: 2,
    trapKind: 'ui_title',
  },
];

// ============================================================================
// SELECTOR × SUBSCRIPTION × STRATEGY MATRIX AUDIT (504 COMBINATIONS)
// ============================================================================
export const SELECTOR_PROFILES = [
  { id: 'hel_low', name: 'Gemini Helium (Low)', tier: 0 },
  { id: 'hel_med', name: 'Gemini Helium (Medium)', tier: 1 },
  { id: 'hel_high', name: 'Gemini Helium (High)', tier: 2 },
  { id: 'hel_xhigh', name: 'Gemini Helium (XHigh)', tier: 3 },
  { id: 'hyd_low', name: 'Gemini 4 Hydrogen (Low)', tier: 0 },
  { id: 'hyd_med', name: 'Gemini 4 Hydrogen (Medium)', tier: 1 },
  { id: 'hyd_high', name: 'Gemini 4 Hydrogen (High)', tier: 2 },
  { id: 'neon_med', name: 'Gemini 4 Neon (Medium)', tier: 3 },
  { id: 'neon_high', name: 'Gemini 4 Neon (High)', tier: 4 },
  { id: 'neon_xhigh', name: 'Gemini 4 Neon (XHigh)', tier: 5 },
  { id: 'carb_med', name: 'Gemini 4 Carbon (Medium)', tier: 4 },
  { id: 'carb_high', name: 'Gemini 4 Carbon (High)', tier: 5 },
  { id: 'orch_n_low', name: 'Orchestrator (Neon · Low)', tier: 2 },
  { id: 'orch_n_med', name: 'Orchestrator (Neon · Medium)', tier: 3 },
  { id: 'orch_n_high', name: 'Orchestrator (Neon · High)', tier: 4 },
  { id: 'orch_n_xhigh', name: 'Orchestrator (Neon · XHigh)', tier: 5 },
  { id: 'orch_c_med', name: 'Orchestrator (Carbon · Medium)', tier: 4 },
  { id: 'orch_c_high', name: 'Orchestrator (Carbon · High)', tier: 5 },
];

export const CANONICAL_TENSORS = [
  {
    id: 'tiny_s',
    grade: 'S',
    isDeepAuditOrArch: false,
    matrix2D: { breadth: 'narrow', depth: 'routine', riskMode: 'clear', isHighBlast: false },
  },
  {
    id: 'routine_m',
    grade: 'M',
    isDeepAuditOrArch: false,
    matrix2D: { breadth: 'narrow', depth: 'routine', riskMode: 'clear', isHighBlast: false },
  },
  {
    id: 'integrated_m',
    grade: 'M',
    isDeepAuditOrArch: false,
    matrix2D: { breadth: 'moderate', depth: 'integrated', riskMode: 'clear', isHighBlast: false },
  },
  {
    id: 'wide_routine_l',
    grade: 'L',
    isDeepAuditOrArch: false,
    matrix2D: { breadth: 'wide', depth: 'routine', riskMode: 'clear', isHighBlast: false },
  },
  {
    id: 'narrow_deep_l',
    grade: 'L',
    isDeepAuditOrArch: true,
    matrix2D: { breadth: 'narrow', depth: 'deep_arch', riskMode: 'exploratory', isHighBlast: false },
  },
  {
    id: 'arch_xl',
    grade: 'XL',
    isDeepAuditOrArch: true,
    matrix2D: { breadth: 'wide', depth: 'deep_arch', riskMode: 'critical_blast', isHighBlast: true },
  },
];

export function runSelectorMatrixAudit(options = {}) {
  const evalFn =
    typeof options?.evaluateSelectorMatchImpl === 'function'
      ? options.evaluateSelectorMatchImpl
      : evaluateSelectorMatchForTask;
  const subscriptions = ['pro', 'ultra'];
  const strategies = ['economy', 'auto_balance', 'performance'];
  const violations = [];
  const orchNeonMedBiasHits = [];
  let totalChecked = 0;

  for (const profSpec of SELECTOR_PROFILES) {
    const modelProfile = normalizeModelProfile(profSpec.name);
    for (const subscriptionTier of subscriptions) {
      for (const strategy of strategies) {
        const state = { subscriptionTier, strategy, heavyThreshold: 'L' };
        for (const tensor of CANONICAL_TENSORS) {
          totalChecked++;
          const ev = evalFn({
            modelProfile,
            grade: tensor.grade,
            isDeepAuditOrArch: tensor.isDeepAuditOrArch,
            matrix2D: tensor.matrix2D,
            state,
          });
          const parsedRec = parseRecommendedTiers(ev.recommendedRu);
          const ctxKey = `${profSpec.id} | ${subscriptionTier} | ${strategy} | ${tensor.id}`;

          // 1. Pro-tier Carbon leak invariant
          if (subscriptionTier === 'pro' && /\bCarbon\b/i.test(ev.recommendedRu || '')) {
            violations.push({
              kind: 'pro_carbon_leak',
              key: ctxKey,
              match: ev.match,
              recommendedRu: ev.recommendedRu,
              reason: 'Pro subscription recommended Carbon',
            });
          }

          // 2. Over-provisioning blind spots
          if (tensor.id === 'tiny_s') {
            const mustFlagOverOnS = new Set([
              'neon_med',
              'neon_high',
              'neon_xhigh',
              'carb_med',
              'carb_high',
              'orch_n_high',
              'orch_n_xhigh',
              'orch_c_med',
              'orch_c_high',
            ]);
            if (mustFlagOverOnS.has(profSpec.id) && ev.match !== 'overprovisioned') {
              violations.push({
                kind: 'over_blind_spot_s',
                key: ctxKey,
                match: ev.match,
                recommendedRu: ev.recommendedRu,
                reason: `${profSpec.name} marked "${ev.match}" on tiny_s instead of overprovisioned`,
              });
            }
          }

          if (tensor.id === 'routine_m' && (strategy === 'auto_balance' || strategy === 'economy')) {
            const mustFlagOverOnRoutineM = new Set([
              'neon_high',
              'neon_xhigh',
              'carb_med',
              'carb_high',
              'orch_n_xhigh',
              'orch_c_high',
            ]);
            if (strategy === 'economy') {
              mustFlagOverOnRoutineM.add('orch_n_high');
              mustFlagOverOnRoutineM.add('orch_c_med');
            }
            if (mustFlagOverOnRoutineM.has(profSpec.id) && ev.match !== 'overprovisioned') {
              violations.push({
                kind: 'over_blind_spot_routine_m',
                key: ctxKey,
                match: ev.match,
                recommendedRu: ev.recommendedRu,
                reason: `${profSpec.name} marked "${ev.match}" on routine_m (${strategy}) instead of overprovisioned`,
              });
            }
          }

          // 3. Under-provisioning blind spots
          if (
            (tensor.id === 'narrow_deep_l' || tensor.id === 'arch_xl') &&
            (strategy === 'auto_balance' || strategy === 'performance')
          ) {
            const mustFlagUnder = new Set(['hel_low', 'hel_med', 'hyd_low', 'hyd_med', 'orch_n_low']);
            if (mustFlagUnder.has(profSpec.id) && ev.match !== 'underprovisioned') {
              violations.push({
                kind: 'under_blind_spot_deep_xl',
                key: ctxKey,
                match: ev.match,
                recommendedRu: ev.recommendedRu,
                reason: `${profSpec.name} marked "${ev.match}" on ${tensor.id} instead of underprovisioned`,
              });
            }
          }

          // 4. Orchestrator (Neon · Средний) creep audit on tiny_s and routine_m
          if (tensor.id === 'tiny_s' || tensor.id === 'routine_m') {
            const tipRu = String(ev.tipRu || '');
            const orchIdxTip = tipRu.indexOf('Orchestrator (Neon · Средний');
            const fastIdxCandidates = [tipRu.indexOf('Helium · Средний'), tipRu.indexOf('Hydrogen · Средний')].filter((i) => i !== -1);
            const hydIdxTip = fastIdxCandidates.length > 0 ? Math.min(...fastIdxCandidates) : -1;
            const tipPushesOrchFirst = orchIdxTip !== -1 && (hydIdxTip === -1 || orchIdxTip < hydIdxTip);
            const recMentionsOrchOnS = tensor.id === 'tiny_s' && parsedRec.mentionsOrchNeonMed;
            const recMentionsOrchOnRoutineM = tensor.id === 'routine_m' && parsedRec.mentionsOrchNeonMed;

            if (recMentionsOrchOnS || tipPushesOrchFirst || recMentionsOrchOnRoutineM) {
              orchNeonMedBiasHits.push({
                key: ctxKey,
                tensorId: tensor.id,
                strategy,
                profile: profSpec.name,
                recMentionsOrch: parsedRec.mentionsOrchNeonMed,
                tipPushesOrchFirst,
                recommendedRu: ev.recommendedRu,
                tipRu: tipRu.slice(0, 180),
              });
            }
          }
        }
      }
    }
  }

  const byKind = {};
  for (const v of violations) {
    byKind[v.kind] = (byKind[v.kind] || 0) + 1;
  }

  return {
    totalChecked,
    violationCount: violations.length,
    byKind,
    violations,
    orchNeonMedBiasCount: orchNeonMedBiasHits.length,
    orchNeonMedBiasSamples: orchNeonMedBiasHits.slice(0, 10),
    tinySOrchMentions: orchNeonMedBiasHits.filter((h) => h.tensorId === 'tiny_s' && h.recMentionsOrch).length,
    routineMOrchMentions: orchNeonMedBiasHits.filter((h) => h.tensorId === 'routine_m' && h.recMentionsOrch).length,
    tipOrchAheadOfHydrogen: orchNeonMedBiasHits.filter((h) => h.tipPushesOrchFirst).length,
  };
}

// ============================================================================
// STATIC BIAS AUDIT: rules/AGENTS.md & core/hook-runner.mjs
// ============================================================================
export function auditRulesAndPromptsBias(options = {}) {
  const findings = [];
  const agentsPath = options?.agentsPath || join(REPO_ROOT, 'rules', 'AGENTS.md');
  const hookPath = options?.hookPath || join(REPO_ROOT, 'core', 'hook-runner.mjs');
  const modelProfilePath = options?.modelProfilePath || join(REPO_ROOT, 'core', 'model-profile.mjs');

  const agentsLines = readFileSync(agentsPath, 'utf8').split(/\r?\n/);
  agentsLines.forEach((line, idx) => {
    const ln = idx + 1;
    if (/S\/M.*routine.*Orchestrator\s*\(Neon\s*·\s*Medium\)/i.test(line)) {
      findings.push({
        file: 'rules/AGENTS.md',
        line: ln,
        kind: 'rules_sm_routine_orch_neon_med',
        snippet: line.trim().slice(0, 220),
        note: 'Ставит Orchestrator (Neon · Medium) в один ряд с Hydrogen · Medium для S/M routine — LLM начинает предлагать тяжёлый Orchestrator на рутине.',
      });
    }
    if (/prefer\s+`?Orchestrator\s*\(Neon\s*·\s*Medium\/High\)`?\s+daily/i.test(line)) {
      findings.push({
        file: 'rules/AGENTS.md',
        line: ln,
        kind: 'rules_daily_orch_neon_med',
        snippet: line.trim().slice(0, 220),
        note: 'Рекомендует Orchestrator (Neon · Medium/High) как daily-дефолт без явной оговорки, что для S и рутинного M достаточно Hydrogen · Medium.',
      });
    }
  });

  const hookScanTargets = [{ path: hookPath, label: 'core/hook-runner.mjs' }];
  if (!options?.hookPath) {
    const preInvocPath = join(REPO_ROOT, 'core', 'hooks', 'pre-invocation.mjs');
    if (existsSync(preInvocPath)) {
      hookScanTargets.push({ path: preInvocPath, label: 'core/hooks/pre-invocation.mjs' });
    }
  }
  for (const target of hookScanTargets) {
    const hookLines = readFileSync(target.path, 'utf8').split(/\r?\n/);
    hookLines.forEach((line, idx) => {
      const ln = idx + 1;
      if (/evaluateTargetsFragility/.test(line)) {
        const block = hookLines.slice(idx, idx + 8).join('\n');
        if (/grade:\s*preScope\?\.grade\s*\|\|\s*'M'/.test(block)) {
          findings.push({
            file: target.label,
            line: ln + 5,
            kind: 'hook_prescope_grade_always_m',
            snippet: "grade: preScope?.grade || 'M'",
            note: 'estimateCodebaseScope() не возвращает поле .grade — в evaluateTargetsFragility всегда передаётся "M" даже для S/L/XL.',
          });
        }
      }
    });
  }

  const mpLines = readFileSync(modelProfilePath, 'utf8').split(/\r?\n/);
  mpLines.forEach((line, idx) => {
    const ln = idx + 1;
    if (/для задачи M быстрее и экономнее штатный Orchestrator \(Neon · Средний/.test(line)) {
      findings.push({
        file: 'core/model-profile.mjs',
        line: ln,
        kind: 'tip_m_pushes_orch_first',
        snippet: line.trim().slice(0, 220),
        note: 'Совет по квоте на задаче M ставит Orchestrator (Neon · Средний/Высокий) ПЕРЕД Hydrogen · Средний/Высокий.',
      });
    }
    if (/на рутинной задаче \$\{grade\} (?:одиночный|профиль) \$\{cur\} избыточен — выгоднее переключить на Orchestrator \(Neon · Средний\)/.test(line)) {
      findings.push({
        file: 'core/model-profile.mjs',
        line: ln,
        kind: 'tip_economy_m_pushes_orch_first',
        snippet: line.trim().slice(0, 220),
        note: 'Даже в стратегии economy совет на рутинной M ставит Orchestrator (Neon · Средний) ПЕРЕД Hydrogen · Средний.',
      });
    }
    if (/recommendedRu:\s*'Hydrogen · Средний \/ Orchestrator \(Neon · Средний\) \/ Flash 3\.8 · Средний'/.test(line)) {
      findings.push({
        file: 'core/model-profile.mjs',
        line: ln,
        kind: 'rec_s_includes_orch_neon_med',
        snippet: line.trim().slice(0, 220),
        note: 'Рекомендация для мелкой правки S предлагает Orchestrator (Neon · Средний) наравне с Hydrogen · Средний.',
      });
    }
  });

  return findings;
}

// ============================================================================
// END-TO-END handlePreInvocation SPOT-CHECKS (ISOLATED TEMP CACHE)
// ============================================================================
let envCacheQueue = Promise.resolve();

function withEnvCacheMutex(fn) {
  const task = envCacheQueue.then(fn, fn);
  envCacheQueue = task.then(() => undefined, () => undefined);
  return task;
}

export function extractPreInvocationSpotLines(text = '') {
  const safeText = String(text || '');
  return {
    triageLine: (safeText.match(/^[🧭💬].*$/mu) || [''])[0],
    bayesLine: (safeText.match(/^🎲.*$/mu) || [''])[0],
    selectorLine: (safeText.match(/^🎚️.*$/mu) || [''])[0],
    scopeLine: (safeText.match(/^📊.*$/mu) || [''])[0],
    hasGate: /\[Pre-Task Gate: ON/.test(safeText),
    isReadOnlyOut: /\[Read-Only/.test(safeText),
  };
}

export async function runPreInvocationSpotChecks() {
  const spotCases = [
    {
      id: 'e2e_01_github_release',
      prompt: 'обновим репозиторий на гитхабе сделаем 4.11.1',
      modelName: 'Gemini 4 Hydrogen (Medium)',
      expectNote: 'Ожидается routine M (Hydrogen · Средний/Высокий), без Bayesian depthBoost и без эскалации до L/XL',
    },
    {
      id: 'e2e_02_typo_security_guard',
      prompt: 'Поправь опечатку в комментарии core/security-guard.mjs',
      modelName: 'Оркестратор Gemini 4 Neon Extra High',
      expectNote: 'Ожидается S (Hydrogen · Средний) + overprovisioned tip, без High-Blast/L',
    },
    {
      id: 'e2e_03_show_status',
      prompt: 'Покажи статус роутера',
      modelName: 'Gemini 4 Hydrogen (Medium)',
      expectNote: 'Ожидается Read-Only консультация без [Pre-Task Gate: ON]',
    },
    {
      id: 'e2e_04_ntfs_race_safe_json',
      prompt: 'Почини race condition и Windows NTFS EBUSY lock bug в core/safe-json.mjs',
      modelName: 'Gemini 4 Hydrogen (Medium)',
      expectNote: 'Ожидается L (moderate_deep_critical) + underprovisioned совет повысить до прямого Neon · XHigh или Carbon · Высокий',
    },
  ];

  return withEnvCacheMutex(async () => {
    const prevCache = process.env.TUNNEL_CACHE_DIR;
    const tmpDir = mkdtempSync(join(tmpdir(), 'amr-route-e2e-'));
    const results = [];
    try {
      process.env.TUNNEL_CACHE_DIR = tmpDir;
      writeFileSync(join(tmpDir, 'domain-priors.json'), JSON.stringify(createPollutedBayesianState(), null, 2), 'utf8');
      const hookState = {
        ...DEFAULT_BENCH_STATE,
        ramCacheEnabled: false,
        gpuEnabled: false,
        sessionHandoff: false,
        sqliteKnowledgeEnabled: false,
        skillCrystallizer: false,
        historyCompaction: false,
        circuitBreaker: false,
        zeroTurnSlices: false,
        bayesianRouter: true,
        thinkingLimiter: true,
        toolPruning: true,
      };

      for (const sc of spotCases) {
        const out = await handlePreInvocation(
          {
            hookEventName: 'PreInvocation',
            conversationId: `bench-${sc.id}`,
            workspacePath: REPO_ROOT,
            lastUserInput: sc.prompt,
            modelName: sc.modelName,
          },
          hookState
        );
        const text = (out?.injectSteps || []).map((s) => s.ephemeralMessage || '').join('\n');
        const {
          triageLine,
          bayesLine,
          selectorLine,
          scopeLine,
          hasGate,
          isReadOnlyOut,
        } = extractPreInvocationSpotLines(text);
        results.push({
          id: sc.id,
          prompt: sc.prompt,
          modelName: sc.modelName,
          expectNote: sc.expectNote,
          triageLine,
          bayesLine,
          selectorLine,
          scopeLine,
          hasGate,
          isReadOnlyOut,
        });
      }
      return results;
    } finally {
      if (prevCache === undefined) delete process.env.TUNNEL_CACHE_DIR;
      else process.env.TUNNEL_CACHE_DIR = prevCache;
      try { rmSync(tmpDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }); } catch {}
    }
  });
}

// ============================================================================
// MAIN BENCHMARK RUNNER (96 PROMPTS + CONFUSION MATRICES + DIAGNOSTICS)
// ============================================================================
export async function runRoutingBenchmark(options = {}) {
  const cases = Array.isArray(options?.cases) ? options.cases : BENCHMARK_CASES;
  const includeMatrixAndSpots = options?.includeMatrixAndSpots !== false;

  const caseResults = [];
  const tierConfusion = Array.from({ length: 6 }, () => Array(6).fill(0));
  const gradeLabels = ['RO', 'S', 'M', 'L', 'XL'];
  const gradeIndex = Object.fromEntries(gradeLabels.map((g, i) => [g, i]));
  const gradeConfusion = Array.from({ length: 5 }, () => Array(5).fill(0));

  const pollutedState = createPollutedBayesianState();
  const neutralProfile = normalizeModelProfile('Gemini 4 Hydrogen (Medium)');

  await withEnvCacheMutex(async () => {
    const prevCache = process.env.TUNNEL_CACHE_DIR;
    const tmpDir = mkdtempSync(join(tmpdir(), 'amr-route-bench-'));
    try {
      process.env.TUNNEL_CACHE_DIR = tmpDir;
      for (const tc of cases) {
      const state = { ...DEFAULT_BENCH_STATE, ...(tc.stateOverride || {}) };
      const scope = makeScope(tc.prompt, tc.files || [], tc.scopeExtra || {});
      const pruning = classifyTaskAndPruneTools(tc.prompt, state, {});

      let bayesianDepthBoost = 0;
      let bayesianRouteInfo = null;
      if (tc.bayesianScenario) {
        writeFileSync(join(tmpDir, 'domain-priors.json'), JSON.stringify(pollutedState, null, 2), 'utf8');
        const prelim = classifyPreliminaryRoutingFlags(tc.prompt, scope);
        if (!prelim.isReadOnlyQuestion && !prelim.isRoutineOrEditor && prelim.prelimGrade !== 'S') {
          const frag = evaluateTargetsFragility({
            matchedFiles: scope.matchedFiles,
            domain: pruning.domain || 'general',
            workspaceRoot: REPO_ROOT,
            modelTier: 'light',
            grade: prelim.prelimGrade || 'M',
            isRoutineOrEditor: prelim.isRoutineOrEditor,
          });
          bayesianDepthBoost = Number(frag?.depthBoost || 0);
          bayesianRouteInfo = {
            domain: frag.domain,
            domainConfidence: frag.domainConfidence,
            depthBoost: bayesianDepthBoost,
            recommendedGemini4: frag.recommendedGemini4,
            formattedHint: frag.formattedHint,
          };
        }
      }

      const res = estimateTaskGradeAndThinkingBudget(tc.prompt, state, {
        wsPath: REPO_ROOT,
        modelProfile: tc.modelProfile ? normalizeModelProfile(tc.modelProfile) : neutralProfile,
        precomputedScope: scope,
        fragilityDepthBoost: bayesianDepthBoost,
        ...(tc.prevContext || {}),
      });

      const actualGrade =
        res.isReadOnlyQuestion && !res.isModalAnalyticalQuestion ? 'RO' : res.grade || 'M';
      const recRu =
        res.selectorEval?.recommendedRu ||
        resolveOptimalModelTargetRu({
          grade: res.grade,
          isDeepAuditOrArch: Boolean(res.matrix3D?.isDeepAuditOrArch),
          matrix2D: res.matrix3D,
          subscriptionTier: state.subscriptionTier,
        });
      const parsed = parseRecommendedTiers(recRu);

      // Update confusion matrices
      const expGradePrimary = tc.expectedGrades[0];
      if (gradeIndex[expGradePrimary] !== undefined && gradeIndex[actualGrade] !== undefined) {
        gradeConfusion[gradeIndex[expGradePrimary]][gradeIndex[actualGrade]]++;
      }
      const clampedExpT = Math.max(0, Math.min(5, tc.expectedOptimalTier));
      const clampedActT = Math.max(0, Math.min(5, parsed.primaryTier));
      tierConfusion[clampedExpT][clampedActT]++;

      // Root cause classification
      const causes = [];
      let verdict = 'OK';

      if (tc.expectReadOnly) {
        if (!res.isReadOnlyQuestion) {
          verdict = 'OVER';
          causes.push('missed_read_only');
        }
      } else if (res.isReadOnlyQuestion) {
        verdict = 'UNDER';
        causes.push('false_read_only');
      }

      if (tc.expectApprovalFollowUp && !res.isApprovalFollowUp) {
        if (verdict !== 'UNDER') verdict = 'OVER';
        causes.push('missed_approval_followup');
      }
      if (tc.expectTwoPhaseGate && !res.requiresTwoPhaseGate) {
        verdict = 'UNDER';
        causes.push('missed_two_phase_gate');
      }
      if (typeof tc.expectMaxDepthBoost === 'number' && bayesianDepthBoost > tc.expectMaxDepthBoost) {
        if (verdict !== 'UNDER') verdict = 'OVER';
        causes.push(`bayesian_general_leak(boost=${bayesianDepthBoost},dom=${pruning.domain})`);
      }

      // Evaluate tier range for non-approval, non-two-phase-gate cases
      if (!tc.expectApprovalFollowUp && !tc.expectTwoPhaseGate && verdict === 'OK') {
        if (parsed.primaryTier > tc.maxAllowedTier) {
          verdict = 'OVER';
        } else if (parsed.primaryTier < tc.minAllowedTier) {
          verdict = 'UNDER';
        }
      }

      const gradeOk = tc.expectedGrades.includes(actualGrade);
      if (!gradeOk && verdict === 'OK') {
        const expRank = gradeIndex[expGradePrimary] ?? 2;
        const actRank = gradeIndex[actualGrade] ?? 2;
        verdict = actRank > expRank ? 'OVER' : 'UNDER';
      }

      // Specific diagnostic tags explaining WHY over/under happened
      const m3 = res.matrix3D || {};
      if (verdict === 'OVER') {
        if (scope.matchedFiles.length === 1 && scope.maxFileLines >= 420 && m3.breadth === 'moderate') {
          causes.push('max_lines_420_inflation');
        }
        if ((tc.category === 'small_s' || tc.trapKind === 'scary_filename') && m3.isHighBlast) {
          causes.push('scary_filename_or_deps_high_blast');
        }
        if ((tc.category === 'routine_m' || tc.trapKind === 'github_release') && m3.depth !== 'routine') {
          if (/гитхаб|github|changelog|readme|релиз|верси|bump/i.test(tc.prompt)) {
            causes.push('release_not_mechanical_routine');
          } else if (scope.matchedFiles.length >= 2) {
            causes.push('multi_file_routine_to_integrated_L');
          }
        }
        if ((tc.category === 'small_s' || tc.category === 'routine_m') && res.subsystemHits >= 1) {
          causes.push(`subsystem_hit_inflation(hits=${res.subsystemHits})`);
        }
        if (tc.category === 'small_s' && m3.grade === 'M' && m3.depth === 'routine' && m3.breadth === 'narrow') {
          causes.push('small_s_mutation_verb_forces_M');
        }
        if (tc.trapKind === 'ui_title' && (m3.isHighBlast || m3.depth === 'deep_arch')) {
          causes.push('quoted_ui_title_not_stripped');
        }
      } else if (verdict === 'UNDER') {
        if (tc.category === 'narrow_deep' && m3.depth !== 'deep_arch') {
          causes.push('missing_narrow_deep_signal');
        }
        if (tc.category === 'integrated_ml' && m3.grade === 'M') {
          causes.push('integrated_under_graded');
        }
        if (tc.category === 'arch_critical_xl' && m3.grade !== 'XL') {
          causes.push('xl_under_graded');
        }
      }

      const orchCreepOnSM =
        (tc.category === 'small_s' || tc.category === 'routine_m') && parsed.mentionsOrchNeonMed;

      caseResults.push({
        id: tc.id,
        category: tc.category,
        lang: tc.lang,
        prompt: tc.prompt,
        domain: pruning.domain,
        expectedGrades: tc.expectedGrades,
        actualGrade,
        gradeOk,
        expectedOptimalTier: tc.expectedOptimalTier,
        minAllowedTier: tc.minAllowedTier,
        maxAllowedTier: tc.maxAllowedTier,
        actualPrimaryTier: parsed.primaryTier,
        actualMaxTier: parsed.maxTier,
        recommendedRu: recRu,
        tensorId: m3.tensorId || 'none',
        breadth: m3.breadth || '-',
        depth: m3.depth || '-',
        riskMode: m3.riskMode || '-',
        isReadOnlyQuestion: Boolean(res.isReadOnlyQuestion),
        isApprovalFollowUp: Boolean(res.isApprovalFollowUp),
        requiresTwoPhaseGate: Boolean(res.requiresTwoPhaseGate),
        bayesianDepthBoost,
        bayesianRouteInfo,
        orchCreepOnSM,
        verdict,
        causes,
      });
    }
    } finally {
      if (prevCache === undefined) delete process.env.TUNNEL_CACHE_DIR;
      else process.env.TUNNEL_CACHE_DIR = prevCache;
      try { rmSync(tmpDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }); } catch {}
    }
  });

  // Aggregate per-category & overall stats
  const total = caseResults.length;
  const okCount = caseResults.filter((r) => r.verdict === 'OK').length;
  const overCount = caseResults.filter((r) => r.verdict === 'OVER').length;
  const underCount = caseResults.filter((r) => r.verdict === 'UNDER').length;
  const gradeOkCount = caseResults.filter((r) => r.gradeOk).length;
  const tierInRangeCount = caseResults.filter(
    (r) =>
      r.actualPrimaryTier >= r.minAllowedTier &&
      r.actualPrimaryTier <= r.maxAllowedTier &&
      !r.causes.includes('missed_read_only') &&
      !r.causes.includes('missed_approval_followup') &&
      !r.causes.includes('missed_two_phase_gate')
  ).length;
  const exactOptimalCount = caseResults.filter(
    (r) => r.verdict === 'OK' && r.actualPrimaryTier === r.expectedOptimalTier
  ).length;
  const orchCreepCount = caseResults.filter((r) => r.orchCreepOnSM).length;

  const categoriesOrder = [
    'read_only',
    'small_s',
    'routine_m',
    'wide_routine',
    'narrow_deep',
    'integrated_ml',
    'arch_critical_xl',
    'traps_edge',
  ];
  const byCategory = {};
  for (const cat of categoriesOrder) {
    const items = caseResults.filter((r) => r.category === cat);
    const n = items.length || 1;
    const cOk = items.filter((r) => r.verdict === 'OK').length;
    const cOver = items.filter((r) => r.verdict === 'OVER').length;
    const cUnder = items.filter((r) => r.verdict === 'UNDER').length;
    const cGradeOk = items.filter((r) => r.gradeOk).length;
    byCategory[cat] = {
      total: items.length,
      ok: cOk,
      over: cOver,
      under: cUnder,
      gradeOk: cGradeOk,
      accuracyPct: Number(((cOk / n) * 100).toFixed(1)),
      overPct: Number(((cOver / n) * 100).toFixed(1)),
      underPct: Number(((cUnder / n) * 100).toFixed(1)),
      gradeAccPct: Number(((cGradeOk / n) * 100).toFixed(1)),
    };
  }

  const rootCauseFreq = {};
  for (const r of caseResults) {
    for (const c of r.causes) {
      const norm = c.replace(/\(.*\)$/, '');
      rootCauseFreq[norm] = (rootCauseFreq[norm] || 0) + 1;
    }
  }

  const selectorMatrix = includeMatrixAndSpots ? runSelectorMatrixAudit() : null;
  const rulesBias = includeMatrixAndSpots ? auditRulesAndPromptsBias() : [];
  const preInvocationSpots = includeMatrixAndSpots ? await runPreInvocationSpotChecks() : [];

  const denom = total || 1;

  return {
    summary: {
      total,
      okCount,
      overCount,
      underCount,
      accuracyPct: Number(((okCount / denom) * 100).toFixed(1)),
      overProvisioningPct: Number(((overCount / denom) * 100).toFixed(1)),
      underProvisioningPct: Number(((underCount / denom) * 100).toFixed(1)),
      gradeAccuracyPct: Number(((gradeOkCount / denom) * 100).toFixed(1)),
      tierInRangePct: Number(((tierInRangeCount / denom) * 100).toFixed(1)),
      exactOptimalPct: Number(((exactOptimalCount / denom) * 100).toFixed(1)),
      orchCreepOnSMCount: orchCreepCount,
      bayesianLeakCount: caseResults.filter((r) => r.causes.some((c) => c.startsWith('bayesian_general_leak'))).length,
    },
    byCategory,
    gradeLabels,
    gradeConfusion,
    tierConfusion,
    rootCauseFreq,
    failures: caseResults.filter((r) => r.verdict !== 'OK'),
    caseResults,
    selectorMatrix,
    rulesBias,
    preInvocationSpots,
  };
}

export function formatDiagnosticReport(report, { verbose = false, title = 'THE TUNNEL — MODEL ROUTING CALIBRATION BENCHMARK (BASELINE DIAGNOSTIC)' } = {}) {
  const s = report.summary;
  const lines = [];
  lines.push('========================================================================');
  lines.push(`  ${title}`);
  lines.push('========================================================================');
  lines.push(
    `Total prompts: ${s.total} | OK: ${s.okCount} (${s.accuracyPct}%) | OVER-provisioning: ${s.overCount} (${s.overProvisioningPct}%) | UNDER-provisioning: ${s.underCount} (${s.underProvisioningPct}%)`
  );
  lines.push(
    `Grade accuracy: ${s.gradeAccuracyPct}% | Tier in-range: ${s.tierInRangePct}% | Exact optimal tier: ${s.exactOptimalPct}% | Bayesian leaks: ${s.bayesianLeakCount}`
  );
  lines.push(
    `Orchestrator (Neon · Средний) creep on S / routine M prompts: ${s.orchCreepOnSMCount} / ${report.byCategory.small_s.total + report.byCategory.routine_m.total}`
  );
  lines.push('');

  lines.push('--- PER-CATEGORY BREAKDOWN ---');
  lines.push('Category            | Total | OK%   | Over% | Under% | GradeOK%');
  lines.push('--------------------+-------+-------+-------+--------+---------');
  for (const [cat, st] of Object.entries(report.byCategory)) {
    lines.push(
      `${cat.padEnd(19)} | ${String(st.total).padStart(5)} | ${String(st.accuracyPct).padStart(5)} | ${String(st.overPct).padStart(5)} | ${String(st.underPct).padStart(6)} | ${String(st.gradeAccPct).padStart(8)}`
    );
  }
  lines.push('');

  lines.push('--- GRADE CONFUSION MATRIX (rows=Expected, cols=Actual) ---');
  const gHdr = 'Exp\\Act | ' + report.gradeLabels.map((g) => g.padStart(4)).join(' | ');
  lines.push(gHdr);
  lines.push('--------+------+------+------+------+------');
  report.gradeLabels.forEach((g, ri) => {
    const row = report.gradeConfusion[ri].map((v) => String(v).padStart(4)).join(' | ');
    lines.push(`${g.padEnd(7)} | ${row}`);
  });
  lines.push('');

  lines.push('--- TIER CONFUSION MATRIX (rows=Expected Optimal, cols=Actual Primary) ---');
  const tHdr = 'Exp\\Act   | ' + TIER_SCALE.map((t) => t.short.padStart(9)).join(' | ');
  lines.push(tHdr);
  lines.push('----------+-----------+-----------+-----------+-----------+-----------+----------');
  TIER_SCALE.forEach((t, ri) => {
    const row = report.tierConfusion[ri].map((v) => String(v).padStart(9)).join(' | ');
    lines.push(`${t.short.padEnd(9)} | ${row}`);
  });
  lines.push('');

  lines.push('--- ROOT CAUSE FREQUENCY ---');
  const sortedCauses = Object.entries(report.rootCauseFreq).sort((a, b) => b[1] - a[1]);
  for (const [cause, cnt] of sortedCauses) {
    lines.push(`  ${String(cnt).padStart(3)}x  ${cause}`);
  }
  lines.push('');

  const limit = verbose ? report.failures.length : Math.min(25, report.failures.length);
  lines.push(`--- FAILING CASES (${limit}/${report.failures.length}) ---`);
  for (const f of report.failures.slice(0, limit)) {
    lines.push(
      `[${f.verdict.padEnd(5)}] ${f.id} (${f.category}) | grade ${f.actualGrade} vs exp [${f.expectedGrades.join('/')}] | tier T${f.actualPrimaryTier} vs [T${f.minAllowedTier}..T${f.maxAllowedTier}] | tensor=${f.tensorId} | boost=${f.bayesianDepthBoost}`
    );
    lines.push(`        prompt: "${f.prompt}"`);
    lines.push(`        recRu : "${f.recommendedRu}"`);
    if (f.causes.length > 0) {
      lines.push(`        causes: ${f.causes.join(', ')}`);
    }
  }
  lines.push('');

  const sm = report.selectorMatrix;
  if (sm) {
    lines.push('--- SELECTOR × SUBSCRIPTION × STRATEGY MATRIX AUDIT ---');
    lines.push(
      `Checked: ${sm.totalChecked} combos | Violations: ${sm.violationCount} | Breakdown: ${JSON.stringify(sm.byKind)}`
    );
    lines.push(
      `Orchestrator (Neon · Средний) bias hits on tiny_s & routine_m: ${sm.orchNeonMedBiasCount} (tiny_s rec=${sm.tinySOrchMentions}, routine_m rec=${sm.routineMOrchMentions}, tip pushes Orch ahead of Hydrogen=${sm.tipOrchAheadOfHydrogen})`
    );
    for (const v of sm.violations.slice(0, verbose ? 40 : 12)) {
      lines.push(`  [${v.kind}] ${v.key} -> ${v.reason}`);
    }
    lines.push('');
  }

  if (Array.isArray(report.rulesBias) && report.rulesBias.length > 0) {
    lines.push('--- STATIC RULES & MODEL-PROFILE BIAS AUDIT ---');
    for (const b of report.rulesBias) {
      lines.push(`  [${b.kind}] ${b.file}:L${b.line} -> ${b.note}`);
      lines.push(`    snippet: ${b.snippet}`);
    }
    lines.push('');
  }

  if (Array.isArray(report.preInvocationSpots) && report.preInvocationSpots.length > 0) {
    lines.push('--- END-TO-END handlePreInvocation SPOT-CHECKS (polluted priors) ---');
    for (const sp of report.preInvocationSpots) {
      lines.push(`  [${sp.id}] "${sp.prompt}" (selector: ${sp.modelName})`);
      lines.push(`    expect  : ${sp.expectNote}`);
      lines.push(`    triage  : ${sp.triageLine || '(none)'}`);
      if (sp.bayesLine) lines.push(`    bayesian: ${sp.bayesLine}`);
      if (sp.selectorLine) lines.push(`    selector: ${sp.selectorLine}`);
      if (sp.scopeLine) lines.push(`    scope   : ${sp.scopeLine}`);
      lines.push(`    gate=${sp.hasGate} | readOnly=${sp.isReadOnlyOut}`);
    }
  }

  return lines.join('\n');
}

// Direct CLI execution
if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  const args = new Set(process.argv.slice(2));
  const report = await runRoutingBenchmark();
  if (args.has('--json')) {
    console.log(JSON.stringify(report, null, 2));
  } else {
    console.log(formatDiagnosticReport(report, { verbose: args.has('--verbose') }));
  }
}
