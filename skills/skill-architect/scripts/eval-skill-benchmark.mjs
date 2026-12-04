#!/usr/bin/env node
/**
 * @file eval-skill-benchmark.mjs
 * @description Deterministic `agentskills.io` A/B Eval Harness (`evals/evals.json`, `grading.json`, `timing.json`, `benchmark.json`).
 * Supports initializing `evals/evals.json`, grading `with_skill` vs `without_skill` output directories against
 * objective assertions, and aggregating pass-rate & token-delta benchmarks at 0 cloud tokens.
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from 'node:fs';
import { basename, dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const RETRYABLE_FS_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);
const MAX_REGEX_PATTERN_LEN = 512;
const MAX_REGEX_SCAN_CHARS = 256 * 1024;

function stripBom(str) {
  const s = String(str || '');
  return s.charCodeAt(0) === 0xFEFF ? s.slice(1) : s;
}

function atomicWriteFileSync(targetPath, content) {
  const dir = dirname(targetPath);
  mkdirSync(dir, { recursive: true });
  const tmpPath = `${targetPath}.tmp.${process.pid}.${Date.now()}.${Math.random().toString(36).slice(2, 8)}`;
  try {
    writeFileSync(tmpPath, content, 'utf8');
    let lastErr = null;
    for (let attempt = 0; attempt < 6; attempt++) {
      try {
        renameSync(tmpPath, targetPath);
        lastErr = null;
        break;
      } catch (err) {
        lastErr = err;
        if (!RETRYABLE_FS_CODES.has(err?.code) || attempt === 5) break;
        const waitEnd = Date.now() + Math.min(50, 10 * (attempt + 1));
        while (Date.now() < waitEnd) {
          // short bounded retry backoff on Windows transient locks
        }
      }
    }
    if (lastErr) throw lastErr;
  } catch (err) {
    try { if (existsSync(tmpPath)) unlinkSync(tmpPath); } catch {}
    throw err;
  }
}

function isUnsafeRedosPattern(pattern = '') {
  const src = String(pattern || '');
  if (!src || src.length > MAX_REGEX_PATTERN_LEN) return true;
  // Walk pattern respecting escapes and character classes to detect nested quantifiers
  const stack = [{ hasQuantifier: false, hasAlternation: false }];
  let inClass = false;
  let afterGroupOpen = false;
  for (let i = 0; i < src.length; i++) {
    const ch = src[i];
    const isGroupModifier = ch === '?' && afterGroupOpen;
    afterGroupOpen = false;
    if (ch === '\\') {
      i++;
      continue;
    }
    if (inClass) {
      if (ch === ']') inClass = false;
      continue;
    }
    if (ch === '[') {
      inClass = true;
      continue;
    }
    if (ch === '(') {
      stack.push({ hasQuantifier: false, hasAlternation: false });
      afterGroupOpen = true;
      continue;
    }
    if (ch === '|') {
      stack[stack.length - 1].hasAlternation = true;
      continue;
    }
    if (ch === ')') {
      const frame = stack.length > 1 ? stack.pop() : { hasQuantifier: false, hasAlternation: false };
      const next = src[i + 1] || '';
      const isQuantifiedGroup = next === '+' || next === '*' || next === '{';
      if (isQuantifiedGroup) {
        if (frame.hasQuantifier || frame.hasAlternation) return true;
        stack[stack.length - 1].hasQuantifier = true;
      } else {
        if (frame.hasQuantifier) stack[stack.length - 1].hasQuantifier = true;
        if (frame.hasAlternation) stack[stack.length - 1].hasAlternation = true;
      }
      continue;
    }
    if (ch === '+' || ch === '*') {
      stack[stack.length - 1].hasQuantifier = true;
      const next = src[i + 1] || '';
      if (next === '+' || next === '*') return true;
      continue;
    }
    if (ch === '?') {
      if (!isGroupModifier) {
        stack[stack.length - 1].hasQuantifier = true;
        const next = src[i + 1] || '';
        if (next === '+' || next === '*') return true;
      }
      continue;
    }
    if (ch === '{') {
      const m = /^\{(\d+)(,)?(\d*)\}/.exec(src.slice(i));
      if (m) {
        const min = Number(m[1]);
        const hasComma = Boolean(m[2]);
        const max = m[3] ? Number(m[3]) : Infinity;
        if (hasComma && (max === Infinity || max > min)) {
          stack[stack.length - 1].hasQuantifier = true;
        }
        i += m[0].length - 1;
      }
    }
  }
  return false;
}

export function validateEvalsSchema(doc = {}) {
  if (!doc || typeof doc !== 'object' || Array.isArray(doc)) {
    return { ok: false, errors: ['evals.json root must be an object'] };
  }
  const errors = [];
  if (!doc.skill_name || typeof doc.skill_name !== 'string') {
    errors.push('Missing required string field `skill_name`');
  }
  if (!Array.isArray(doc.evals) || doc.evals.length === 0) {
    errors.push('Field `evals` must be a non-empty array of test cases');
  } else {
    doc.evals.forEach((ev, idx) => {
      if (!ev || typeof ev !== 'object') {
        errors.push(`evals[${idx}] must be an object`);
        return;
      }
      if (!ev.prompt || typeof ev.prompt !== 'string') {
        errors.push(`evals[${idx}] missing string \`prompt\``);
      }
      if (!ev.expected_output || typeof ev.expected_output !== 'string') {
        errors.push(`evals[${idx}] missing string \`expected_output\``);
      }
      if (ev.assertions !== undefined && (!Array.isArray(ev.assertions) || !ev.assertions.every((a) => typeof a === 'string'))) {
        errors.push(`evals[${idx}] \`assertions\` must be an array of strings`);
      }
    });
  }
  return { ok: errors.length === 0, errors };
}

export function initSkillEvalsTemplate(skillDir, { overwrite = false } = {}) {
  if (typeof skillDir !== 'string' || !skillDir.trim()) {
    return { ok: false, error: 'Invalid skillDir path' };
  }
  const absDir = resolve(skillDir);
  try {
    if (existsSync(absDir) && !statSync(absDir).isDirectory()) {
      return { ok: false, error: `Not a directory: ${absDir}` };
    }
  } catch (err) {
    return { ok: false, error: err?.message || `Invalid skillDir: ${absDir}` };
  }
  const slug = basename(absDir);
  const evalsDir = join(absDir, 'evals');
  const evalsPath = join(evalsDir, 'evals.json');
  try {
    if (existsSync(evalsDir) && !statSync(evalsDir).isDirectory()) {
      return { ok: false, error: `Cannot create evals directory; path is not a directory: ${evalsDir}` };
    }
    if (existsSync(evalsPath) && !overwrite) {
      return { ok: false, exists: true, evalsPath, reason: 'evals.json already exists' };
    }
    mkdirSync(evalsDir, { recursive: true });
    const template = {
      skill_name: slug,
      evals: [
        {
          id: 1,
          prompt: `Apply ${slug} workflow on a realistic repository input and verify the output.`,
          expected_output: 'Structured, verified output matching the skill specification with zero placeholders.',
          files: [],
          assertions: [
            'file_exists:*',
            'not_contains:TODO',
          ],
        },
      ],
    };
    atomicWriteFileSync(evalsPath, `${JSON.stringify(template, null, 2)}\n`);
    return { ok: true, evalsPath, template };
  } catch (err) {
    return { ok: false, error: err?.message || `Failed to initialize evals template at ${evalsPath}` };
  }
}

const MAX_EVAL_TEXT_BYTES = 10 * 1024 * 1024;
const PRIMARY_KEYWORD_STOPWORDS = new Set(['output', 'includes', 'should', 'must', 'file', 'that', 'with', 'from']);
const SHORT_KEYWORD_STOPWORDS = new Set([
  ...PRIMARY_KEYWORD_STOPWORDS,
  'the', 'and', 'for', 'has', 'use', 'not', 'are', 'was', 'all', 'any', 'can', 'may', 'its', 'out', 'into',
  'have', 'been', 'will', 'does', 'did', 'but', 'nor', 'yet', 'too', 'our', 'you', 'your', 'his', 'her', 'she',
  'who', 'how', 'why', 'be', 'to', 'of', 'in', 'on', 'at', 'by', 'as', 'is', 'it', 'an', 'or', 'if', 'no', 'so',
  'up', 'do', 'we', 'he', 'me', 'my', 'us',
  'для', 'или', 'при', 'без', 'под', 'над', 'про', 'это', 'как', 'что', 'где', 'все', 'есть', 'был',
  'на', 'по', 'из', 'от', 'до', 'за', 'не', 'ни', 'да', 'но', 'то', 'же', 'ли', 'бы', 'во', 'со', 'об', 'ко',
]);

function escapeRegExpLiteral(str) {
  return String(str || '').replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function matchesKeywordTerm(lowerText, term) {
  if (term.length >= 4) return lowerText.includes(term);
  const rx = new RegExp(`(?<![a-zа-яё0-9])${escapeRegExpLiteral(term)}(?![a-zа-яё0-9])`);
  return rx.test(lowerText);
}

function collectOutputFiles(outputsDir, options = {}) {
  const readFile = typeof options?.readFileFn === 'function' ? options.readFileFn : readFileSync;
  if (Array.isArray(outputsDir)) {
    return outputsDir
      .filter((f) => f && typeof f === 'object')
      .map((f, i) => {
        const text = typeof f.text === 'string' ? f.text : '';
        const size = Number.isFinite(Number(f.size)) ? Number(f.size) : Buffer.byteLength(text, 'utf8');
        const readError = typeof f.readError === 'string' && f.readError ? f.readError : '';
        return {
          name: String(f.name || `output-${i}`),
          full: typeof f.full === 'string' ? f.full : '',
          size,
          text,
          truncated: Boolean(f.truncated) || Boolean(readError) || size > MAX_EVAL_TEXT_BYTES,
          readError,
        };
      });
  }
  if (typeof outputsDir !== 'string' || !outputsDir.trim() || !existsSync(outputsDir)) return [];
  let isDir = false;
  try {
    isDir = statSync(outputsDir).isDirectory();
  } catch {}
  if (!isDir) return [];
  const out = [];
  let names = [];
  try {
    names = readdirSync(outputsDir);
  } catch {
    return [];
  }
  for (const name of names) {
    const full = join(outputsDir, name);
    let st = null;
    try {
      st = statSync(full);
    } catch {
      continue;
    }
    if (!st.isFile()) continue;
    if (st.size > MAX_EVAL_TEXT_BYTES) {
      out.push({ name, full, size: st.size, text: '', truncated: true, readError: '' });
      continue;
    }
    try {
      const text = readFile(full, 'utf8');
      out.push({ name, full, size: st.size, text, truncated: false, readError: '' });
    } catch (err) {
      const readError = err?.code || err?.message || 'read_failed';
      out.push({ name, full, size: st.size, text: '', truncated: true, readError });
    }
  }
  return out;
}

/**
 * Grades an `outputs/` directory against programmatic or keyword assertions, producing `agentskills.io` `grading.json`.
 * Supported structured prefixes: `file_exists:<name|*>`, `valid_json:<name>`, `contains:<str>`, `not_contains:<str>`, `regex:<pat>`,
 * plus natural-language fallback keyword matching.
 */
export function gradeOutputsAgainstAssertions(outputsDir, assertions = [], options = {}) {
  const files = collectOutputFiles(outputsDir, options);
  const combinedText = files.map((f) => f.text).join('\n');
  const combinedTextLower = combinedText.toLowerCase();
  const hasTruncatedFiles = files.some((f) => f.truncated);
  const unreadableFiles = files.filter((f) => Boolean(f.readError));
  const results = [];
  const safeAssertions = Array.isArray(assertions) ? assertions : [];

  for (const rawRule of safeAssertions) {
    const rule = String(rawRule || '').trim();
    if (!rule) continue;
    let passed = false;
    let evidence = '';

    if (rule.startsWith('file_exists:')) {
      const target = rule.slice('file_exists:'.length).trim();
      const hit = target === '*' ? files[0] : files.find((f) => f.name === target);
      passed = Boolean(hit);
      evidence = hit ? `Found ${hit.name} (${hit.size}B)` : `Missing output file "${target}"`;
    } else if (rule.startsWith('valid_json:')) {
      const target = rule.slice('valid_json:'.length).trim();
      const targets = target === '*'
        ? files.filter((f) => f.name.endsWith('.json'))
        : files.filter((f) => f.name === target);
      if (targets.length === 0) {
        passed = false;
        evidence = `JSON file "${target}" not found`;
      } else {
        let allValid = true;
        let failMsg = '';
        for (const hit of targets) {
          if (hit.readError) {
            allValid = false;
            failMsg = `Failed to read JSON file "${hit.name}" (${hit.readError})`;
            break;
          }
          if (hit.truncated) {
            allValid = false;
            failMsg = `JSON file "${hit.name}" exceeds 10MB cap (${hit.size}B)`;
            break;
          }
          try {
            JSON.parse(stripBom(hit.text));
          } catch (err) {
            allValid = false;
            failMsg = `Invalid JSON in ${hit.name}: ${err.message}`;
            break;
          }
        }
        passed = allValid;
        evidence = allValid
          ? (targets.length === 1 ? `Parsed valid JSON in ${targets[0].name} (${targets[0].size}B)` : `Parsed valid JSON in ${targets.length} file(s)`)
          : failMsg;
      }
    } else if (rule.startsWith('contains:')) {
      const needle = rule.slice('contains:'.length);
      if (!needle) {
        passed = false;
        evidence = 'Empty contains needle';
      } else if (files.length === 0) {
        passed = false;
        evidence = 'No output files generated';
      } else {
        passed = combinedText.includes(needle);
        evidence = passed ? `Matched "${needle}" in outputs` : `Substring "${needle}" absent from outputs`;
      }
    } else if (rule.startsWith('not_contains:')) {
      const needle = rule.slice('not_contains:'.length);
      if (files.length === 0) {
        passed = false;
        evidence = 'No output files generated';
      } else if (!needle) {
        passed = false;
        evidence = 'Empty not_contains needle';
      } else if (combinedText.includes(needle)) {
        passed = false;
        evidence = `Forbidden "${needle}" present`;
      } else if (unreadableFiles.length > 0) {
        passed = false;
        evidence = `Unreadable output file "${unreadableFiles[0].name}" (${unreadableFiles[0].readError}); cannot verify absence`;
      } else if (hasTruncatedFiles) {
        passed = false;
        evidence = 'Output exceeds 10MB cap; cannot verify absence';
      } else {
        passed = true;
        evidence = `Verified "${needle}" absent`;
      }
    } else if (rule.startsWith('regex:')) {
      const pattern = rule.slice('regex:'.length);
      if (!pattern) {
        passed = false;
        evidence = 'Empty regex pattern';
      } else if (isUnsafeRedosPattern(pattern)) {
        passed = false;
        evidence = 'Rejected potentially unsafe ReDoS regex pattern (nested quantifiers or length > 512)';
      } else {
        try {
          const rx = new RegExp(pattern, 'im');
          if (files.length === 0) {
            passed = false;
            evidence = 'No output files generated';
          } else {
            const boundedText = combinedText.length > MAX_REGEX_SCAN_CHARS
              ? combinedText.slice(0, MAX_REGEX_SCAN_CHARS)
              : combinedText;
            const m = rx.exec(boundedText);
            passed = Boolean(m);
            evidence = m ? `Matched /${rx.source}/: "${String(m[0]).slice(0, 60)}"` : `Regex /${rx.source}/ did not match`;
          }
        } catch (rxErr) {
          passed = false;
          evidence = `Invalid regex pattern: ${rxErr.message}`;
        }
      }
    } else {
      if (/\bvalid\s+json\b/i.test(rule) && !/\b(?:(?:not|no)\s+|non[-\s]+)valid\s+json\b/i.test(rule)) {
        const jsonFiles = files.filter((f) => f.name.endsWith('.json'));
        if (jsonFiles.length === 0) {
          evidence = 'No .json file in outputs';
        } else {
          let allValid = true;
          let failMsg = '';
          for (const jf of jsonFiles) {
            if (jf.readError) {
              allValid = false;
              failMsg = `Failed to read JSON file "${jf.name}" (${jf.readError})`;
              break;
            }
            if (jf.truncated) {
              allValid = false;
              failMsg = `JSON file "${jf.name}" exceeds 10MB cap (${jf.size}B)`;
              break;
            }
            try {
              JSON.parse(stripBom(jf.text));
            } catch {
              allValid = false;
              failMsg = `Malformed JSON in ${jf.name}`;
              break;
            }
          }
          passed = allValid;
          evidence = allValid
            ? (jsonFiles.length === 1 ? `Validated JSON in ${jsonFiles[0].name}` : `Validated JSON in ${jsonFiles.length} file(s)`)
            : failMsg;
        }
      } else {
        const lowerRule = rule.toLowerCase();
        let kws = Array.from(new Set((lowerRule.match(/[a-zа-яё0-9_-]{4,}/g) || [])
          .filter((w) => !PRIMARY_KEYWORD_STOPWORDS.has(w))));
        if (kws.length === 0) {
          kws = Array.from(new Set((lowerRule.match(/[a-zа-яё0-9_-]{2,}/g) || [])
            .filter((w) => !SHORT_KEYWORD_STOPWORDS.has(w))));
        }
        if (kws.length === 0) {
          passed = false;
          evidence = 'Unmatchable assertion: no matchable key terms extracted';
        } else {
          const hits = kws.filter((w) => matchesKeywordTerm(combinedTextLower, w));
          passed = files.length > 0 && hits.length >= Math.ceil(kws.length * 0.5);
          evidence = passed
            ? `Matched ${hits.length}/${kws.length} key terms (${hits.slice(0, 4).join(', ')})`
            : `Matched only ${hits.length}/${kws.length} key terms`;
        }
      }
    }

    results.push({ text: rule, passed, evidence });
  }

  const passedCount = results.filter((r) => r.passed).length;
  const passRate = results.length > 0 ? Number((passedCount / results.length).toFixed(3)) : 1;

  return {
    assertion_results: results,
    passed_count: passedCount,
    total_count: results.length,
    pass_rate: passRate,
  };
}

function readJsonOrNull(p) {
  try {
    if (!existsSync(p)) return null;
    return JSON.parse(stripBom(readFileSync(p, 'utf8')));
  } catch {
    return null;
  }
}

/**
 * Aggregates an `iteration-N/` workspace comparing `with_skill/` vs `without_skill/` (or `old_skill/`),
 * writing `benchmark.json` with quality gain and token/latency deltas.
 */
export function aggregateEvalIteration(iterationDir, { writeBenchmark = true } = {}) {
  if (typeof iterationDir !== 'string' || !iterationDir.trim()) {
    return { ok: false, error: 'Invalid iterationDir path' };
  }
  const absIter = resolve(iterationDir);
  let isDir = false;
  try {
    isDir = existsSync(absIter) && statSync(absIter).isDirectory();
  } catch {}
  if (!isDir) {
    return { ok: false, error: `Iteration directory not found: ${absIter}` };
  }
  let subdirs = [];
  try {
    subdirs = readdirSync(absIter, { withFileTypes: true })
      .filter((d) => d.isDirectory())
      .map((d) => d.name);
  } catch (err) {
    return { ok: false, error: err?.message || `Failed to read iteration directory: ${absIter}` };
  }

  const cases = [];
  let withPassSum = 0;
  let basePassSum = 0;
  let withTokSum = 0;
  let baseTokSum = 0;
  let withMsSum = 0;
  let baseMsSum = 0;
  let pairedCount = 0;

  for (const caseName of subdirs) {
    const caseDir = join(absIter, caseName);
    const withDir = join(caseDir, 'with_skill');
    const baseDir = existsSync(join(caseDir, 'without_skill'))
      ? join(caseDir, 'without_skill')
      : join(caseDir, 'old_skill');
    if (!existsSync(withDir) && !existsSync(baseDir)) continue;

    const withGrading = readJsonOrNull(join(withDir, 'grading.json'));
    const baseGrading = readJsonOrNull(join(baseDir, 'grading.json'));
    const withTiming = readJsonOrNull(join(withDir, 'timing.json'));
    const baseTiming = readJsonOrNull(join(baseDir, 'timing.json'));

    const calcRate = (g) => {
      if (!g || !Array.isArray(g.assertion_results) || g.assertion_results.length === 0) return null;
      const p = g.assertion_results.filter((r) => Boolean(r?.passed)).length;
      return Number((p / g.assertion_results.length).toFixed(3));
    };

    const toNonNegFiniteOrNull = (v) => {
      if (v === null || v === undefined || typeof v === 'boolean' || typeof v === 'object') return null;
      if (typeof v === 'string' && v.trim() === '') return null;
      const n = Number(v);
      return Number.isFinite(n) && n >= 0 ? n : null;
    };
    const wRate = calcRate(withGrading);
    const bRate = calcRate(baseGrading);
    const wTok = toNonNegFiniteOrNull(withTiming?.total_tokens);
    const bTok = toNonNegFiniteOrNull(baseTiming?.total_tokens);
    const wMs = toNonNegFiniteOrNull(withTiming?.duration_ms);
    const bMs = toNonNegFiniteOrNull(baseTiming?.duration_ms);

    if (wRate !== null && bRate !== null) {
      pairedCount++;
      withPassSum += wRate;
      basePassSum += bRate;
    }
    if (wTok !== null && bTok !== null) {
      withTokSum += wTok;
      baseTokSum += bTok;
    }
    if (wMs !== null && bMs !== null) {
      withMsSum += wMs;
      baseMsSum += bMs;
    }

    cases.push({
      case: caseName,
      with_skill: { pass_rate: wRate, total_tokens: wTok ?? 0, duration_ms: wMs ?? 0 },
      baseline: { pass_rate: bRate, total_tokens: bTok ?? 0, duration_ms: bMs ?? 0 },
    });
  }

  const benchmark = {
    ok: true,
    cases_count: cases.length,
    paired_graded_count: pairedCount,
    with_skill_avg_pass_rate: pairedCount > 0 ? Number((withPassSum / pairedCount).toFixed(3)) : null,
    baseline_avg_pass_rate: pairedCount > 0 ? Number((basePassSum / pairedCount).toFixed(3)) : null,
    pass_rate_delta: pairedCount > 0 ? Number(((withPassSum - basePassSum) / pairedCount).toFixed(3)) : 0,
    with_skill_total_tokens: withTokSum,
    baseline_total_tokens: baseTokSum,
    token_delta_pct: baseTokSum > 0 ? Number((((withTokSum - baseTokSum) / baseTokSum) * 100).toFixed(1)) : 0,
    duration_delta_pct: baseMsSum > 0 ? Number((((withMsSum - baseMsSum) / baseMsSum) * 100).toFixed(1)) : 0,
    cases,
  };

  if (writeBenchmark) {
    try {
      atomicWriteFileSync(join(absIter, 'benchmark.json'), `${JSON.stringify(benchmark, null, 2)}\n`);
    } catch (err) {
      return { ok: false, error: err?.message || `Failed to write benchmark.json in ${absIter}` };
    }
  }
  return benchmark;
}

const isMain = (() => {
  if (!process.argv[1]) return false;
  const self = resolve(fileURLToPath(import.meta.url));
  const arg = resolve(process.argv[1]);
  return process.platform === 'win32' ? self.toLowerCase() === arg.toLowerCase() : self === arg;
})();
if (isMain) {
  const args = process.argv.slice(2);
  if (args.includes('--help') || args.includes('-h')) {
    console.log('Usage: node eval-skill-benchmark.mjs (--init <skillDir> | --aggregate <iterationDir>)');
    process.exit(0);
  }
  const mode = args[0] || '';
  const target = args[1] || '';
  if (mode === '--init' && target) {
    const res = initSkillEvalsTemplate(target);
    console.log(JSON.stringify(res, null, 2));
    if (!res?.ok) process.exit(1);
  } else if (mode === '--aggregate' && target) {
    const res = aggregateEvalIteration(target);
    console.log(JSON.stringify(res, null, 2));
    if (!res?.ok) process.exit(1);
  } else {
    console.error('Usage: node eval-skill-benchmark.mjs (--init <skillDir> | --aggregate <iterationDir>)');
    process.exit(1);
  }
}
