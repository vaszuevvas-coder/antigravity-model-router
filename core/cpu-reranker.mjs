/**
 * @file cpu-reranker.mjs
 * @description Zero-VRAM multi-signal CPU Cross-Reranker (< 15 ms over top-25 candidates).
 * Scores span proximity, camelCase/snake_case AST identifier match, RU/EN morphological roots,
 * export status, and reverse-dependency authority without calling external LLMs or using GPU VRAM.
 */

import { stemWord } from './repo-mapper.mjs';
import { loadCpuConfig, recordCpuInstantWork, recordCpuTelemetryPatch } from './cpu-worker-pool.mjs';
import { expandRuQueryToEnTerms } from './ru-en-lexicon.mjs';

const RU_EN_CONCEPTS = [
  [/(?<![a-zа-яё0-9_])(?:безопас|защит|фаервол|секрет|утеч|токен|env(?![a-zа-яё0-9_]))/i, ['security', 'guard', 'firewall', 'secret', 'redact', 'env']],
  [/(?<![a-zа-яё0-9_])(?:кэш|памят|буфер|рам(?![а-яё])|ram(?![a-zа-яё0-9_])|озу(?![а-яё]))/i, ['cache', 'memory', 'ram', 'buffer', 'evict', 'slice']],
  [/(?<![a-zа-яё0-9_])(?:поток|воркер|ядр|пул|параллел|многопоточ)/i, ['worker', 'thread', 'pool', 'cpu', 'parallel', 'batch']],
  [/(?<![a-zа-яё0-9_])(?:вектор|семант|смысл|эмбед|чанк)/i, ['vector', 'embed', 'semantic', 'chunk', 'int8', 'qwen']],
  [/(?<![a-zа-яё0-9_])(?:тест|проверк|синтакс|линтер|фазз|аудит)/i, ['test', 'verify', 'syntax', 'lint', 'fuzz', 'audit']],
  [/(?<![a-zа-яё0-9_])(?:состояни|настрой|конфиг|сохран|перезап)/i, ['state', 'config', 'save', 'patch', 'diff', 'overwrite']],
  [/(?<![a-zа-яё0-9_])(?:маршрут|модел|байес|довери|откат|хрупк)/i, ['route', 'model', 'bayesian', 'confidence', 'decay', 'fragility']],
  [/(?<![a-zа-яё0-9_])(?:ошибк|сбо[йя]|откат|чекпоинт|снимок|трасс)/i, ['error', 'rollback', 'checkpoint', 'shadow', 'pitfall', 'trace']],
  [/(?<![a-zа-яё0-9_])(?:панел|интерфейс|тем(?:а|ы|у|е|ой|ою|ам|ами|ах)?(?![а-яё])|кнопк|окн)/i, ['panel', 'ui', 'theme', 'server', 'sidecar']],
  [/(?<![a-zа-яё0-9_])(?:поиск|индекс|триграмм|ранжир|реранк|релевант)/i, ['search', 'index', 'trigram', 'bm25', 'rerank', 'rrf']],
  [/(?<![a-zа-яё0-9_])(?:сжати|компакц|дистилл|саммар)/i, ['compact', 'distill', 'summary', 'digest', 'compress']],
  [/(?<![a-zа-яё0-9_])(?:галлюцинац|заземлен|верификац|цитат|выдум)/i, ['hallucination', 'grounding', 'verify', 'audit', 'citation', 'unverified']],
  [/(?<![a-zа-яё0-9_])(?:чат|диалог|ответ|промпт|контекст|манифест)/i, ['chat', 'answer', 'prompt', 'context', 'rag', 'manifest']],
  [/(?<![a-zа-яё0-9_])(?:вероятност|калибровк|бандит|квантил|интервал|дисперс)/i, ['probability', 'calibration', 'bandit', 'quantile', 'lcb', 'posterior', 'variance']],
  [/(?<![a-zа-яё0-9_])(?:схем|формат|json(?![a-zа-яё0-9_])|парс|грамматик)/i, ['schema', 'format', 'json', 'parse', 'grammar']],
  [/(?<![a-zа-яё0-9_])(?:таймер|таймаут|ретрай|повтор|отмен|фоллбэк)/i, ['timeout', 'retry', 'abort', 'signal', 'fallback']],
];

const NON_TEST_QUERY_GUARD = /\b(?:tests?|testing|specs?|fuzz(?:ing|er|ers)?|audits?|auditors?|e2e|benchmarks?|fixtures?|ddmin|verif(?:y|ying|ied|ication))\b|тест|аудит|бенчмарк/i;

const SHORT_PROSE_STOPWORDS = new Set([
  'in', 'to', 'on', 'of', 'or', 'is', 'at', 'by', 'as', 'an', 'it', 'be', 'am', 'we', 'he', 'me', 'us', 'my', 'so', 'no',
]);

function hasBoundedTerm(textLower, term) {
  let idx = textLower.indexOf(term);
  while (idx !== -1) {
    const beforeOk = idx === 0 || !/[a-zа-яё0-9_]/i.test(textLower[idx - 1]);
    const afterPos = idx + term.length;
    const afterOk = afterPos >= textLower.length || !/[a-zа-яё0-9_]/i.test(textLower[afterPos]);
    if (beforeOk && afterOk) return true;
    idx = textLower.indexOf(term, idx + 1);
  }
  return false;
}

function matchesIdentifierOrPathTerm(textLower, subTokenSet, term) {
  if (!term) return false;
  if (term.length <= 3) {
    return subTokenSet.has(term) || hasBoundedTerm(textLower, term);
  }
  return textLower.includes(term);
}

/**
 * Splits camelCase, PascalCase, snake_case, kebab-case, and paths into lowercase sub-tokens.
 * @param {string} input
 * @returns {string[]}
 */
export function splitIdentifierSubtokens(input = '') {
  if (!input || typeof input !== 'string') return [];
  const normalized = input
    .replace(/([a-z0-9])([A-Z])/g, '$1 $2')
    .replace(/(?<=[A-Z])(?=[A-Z][a-z])/g, ' ')
    .toLowerCase();
  return normalized.match(/[a-zа-яё0-9]{2,}/g) || [];
}

/**
 * Builds normalized query terms, sub-tokens, RU/EN morphological roots, and concept synonyms.
 * @param {string} query
 */
export function expandQueryBilingualStems(query = '') {
  const raw = String(query || '').trim();
  const rawLower = raw.toLowerCase();
  const subTokens = [];
  const seenSub = new Set();
  const stems = [];
  const seenStem = new Set();
  const conceptGroupByTerm = new Map();

  for (const tok of splitIdentifierSubtokens(raw)) {
    if (tok.length > 48) continue;
    const st = stemWord(tok);
    const groupKey = st && st.length >= 3 ? `g:${st}` : `t:${tok}`;
    if (!seenSub.has(tok)) {
      seenSub.add(tok);
      subTokens.push(tok);
      conceptGroupByTerm.set(tok, groupKey);
    }
    if (st && st.length >= 3 && !seenStem.has(st)) {
      seenStem.add(st);
      stems.push(st);
      if (!conceptGroupByTerm.has(st)) {
        conceptGroupByTerm.set(st, groupKey);
      }
    }
  }

  const synonymTerms = [];
  const seenSyn = new Set();
  const pushSynTerm = (rawTerm) => {
    const low = String(rawTerm || '').trim().toLowerCase();
    if (!low || seenSub.has(low) || seenSyn.has(low)) return;
    seenSyn.add(low);
    synonymTerms.push(low);
  };
  for (const [re, enWords] of RU_EN_CONCEPTS) {
    if (re.test(rawLower)) {
      for (const w of enWords) pushSynTerm(w);
    }
  }
  const lexExp = expandRuQueryToEnTerms(rawLower, { maxTerms: 24 });
  for (const w of lexExp.enTerms) {
    pushSynTerm(w);
  }

  // Reserve slots across subTokens, stems, and synonymTerms so long prompts never starve EN synonyms
  const allConcepts = [];
  const conceptGroupIds = [];
  const seenConcept = new Set();
  const groupNumMap = new Map();
  const getGroupId = (term) => {
    const gk = conceptGroupByTerm.get(term) || `c:${term}`;
    let gid = groupNumMap.get(gk);
    if (gid === undefined) {
      gid = groupNumMap.size;
      groupNumMap.set(gk, gid);
    }
    return gid;
  };
  const addCapped = (arr, limit) => {
    let added = 0;
    for (const c of arr) {
      if (allConcepts.length >= 40 || added >= limit) break;
      if (!seenConcept.has(c)) {
        seenConcept.add(c);
        allConcepts.push(c);
        conceptGroupIds.push(getGroupId(c));
        added++;
      }
    }
  };
  addCapped(subTokens, 16);
  addCapped(stems, 10);
  addCapped(synonymTerms, 14);
  for (const group of [subTokens, synonymTerms, stems]) {
    addCapped(group, 40);
  }
  const uniqueConceptGroupCount = new Set(conceptGroupIds).size;

  // Exact identifier-like terms (>= 3 chars) from the raw query; prioritize code identifiers over plain prose words
  const uniqueRawIds = [];
  const rawIdIndex = new Map();
  for (const origTok of raw.match(/[a-zа-яё0-9_]{3,}/gi) || []) {
    const tok = origTok.toLowerCase();
    const isCamelOrPascal = /[a-z][A-Z]|[A-Z]{2,}[a-z]/.test(origTok);
    const prevIdx = rawIdIndex.get(tok);
    if (prevIdx === undefined) {
      rawIdIndex.set(tok, uniqueRawIds.length);
      uniqueRawIds.push({ tok, isCamelOrPascal });
    } else if (isCamelOrPascal) {
      uniqueRawIds[prevIdx].isCamelOrPascal = true;
    }
  }
  const hasCyrillic = /[а-яё]/.test(rawLower);
  const rawIdentifiers = uniqueRawIds.length <= 12
    ? uniqueRawIds.map((x) => x.tok)
    : uniqueRawIds
        .map(({ tok, isCamelOrPascal }, idx) => {
          const isCodeLike = isCamelOrPascal || /_|\d/.test(tok) || (hasCyrillic && /^[a-z0-9_]+$/.test(tok));
          return { tok, idx, prio: (isCodeLike ? 100 : 0) + Math.min(24, tok.length) };
        })
        .sort((a, b) => b.prio - a.prio || a.idx - b.idx)
        .slice(0, 12)
        .map((x) => x.tok);
  return {
    rawLower,
    rawIdentifiers,
    subTokens: subTokens.slice(0, 24),
    stems: stems.slice(0, 24),
    synonymTerms: synonymTerms.slice(0, 28),
    allConcepts,
    conceptGroupIds,
    uniqueConceptGroupCount,
  };
}

function normalizeSymbolLabel(sym) {
  if (!sym) return '';
  if (typeof sym === 'string') return sym;
  return `${sym.name || ''} ${sym.signature || ''}`.trim();
}

/**
 * Re-ranks top hybrid search candidates purely on CPU using AST, proximity, and structural signals.
 * @param {string} query
 * @param {Array<object>} candidates
 * @param {{ topK?: number, maxCandidates?: number, skipTelemetry?: boolean }} [options={}]
 */
export function rerankCandidates(query = '', candidates = [], options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const topK = Math.max(1, Math.min(100, Math.floor(Number(opts.topK) || 6)));
  const maxCandidates = opts.maxCandidates ?? 25;
  const skipTelemetry = Boolean(opts.skipTelemetry);
  const t0 = performance.now();
  const validCandidates = Array.isArray(candidates) ? candidates.filter((c) => c && typeof c === 'object') : [];
  if (validCandidates.length === 0) {
    return { ok: true, results: [], elapsedMs: 0, rerankedCount: 0, vramUsedMb: 0 };
  }

  const slice = validCandidates.slice(0, Math.max(1, Math.min(40, Number(maxCandidates) || 25)));
  const qInfo = expandQueryBilingualStems(query);
  const queryWantsTests = NON_TEST_QUERY_GUARD.test(query);

  const finiteNonNeg = (v) => {
    const n = Number(v);
    return Number.isFinite(n) && n > 0 ? n : 0;
  };
  const finiteUnit = (v) => {
    const n = Number(v);
    return Number.isFinite(n) ? Math.max(0, Math.min(1, n)) : 0;
  };

  let maxRrf = 0;
  let maxBm25 = 0;
  for (const c of slice) {
    const rrfCand = finiteNonNeg(c.rrfScore !== undefined ? c.rrfScore : c.hybridScore);
    const bm25Cand = finiteNonNeg(c.bm25fScore);
    if (rrfCand > maxRrf) maxRrf = rrfCand;
    if (bm25Cand > maxBm25) maxBm25 = bm25Cand;
  }

  const scored = slice.map((c) => {
    const relPath = String(c.relPath || c.file || '');
    const normalizedForPenalty = relPath
      .replace(/\\/g, '/')
      .replace(/^.*?\/\.gemini\/antigravity(?:-ide|-cli)?\/scratch\/[^/]+\//i, '');
    const pathLower = relPath.toLowerCase();
    const relLower = normalizedForPenalty.toLowerCase();
    const snippet = String(c.snippetText || '');
    const snippetLines = snippet ? snippet.split(/\r?\n/).slice(0, 90) : [];
    const snippetLower = snippetLines.join('\n').toLowerCase();

    // 1. First-stage fused base score (0 .. 0.35)
    const rawRrf = finiteNonNeg(c.rrfScore !== undefined ? c.rrfScore : c.hybridScore);
    const rrfNorm = maxRrf > 0 ? (rawRrf / maxRrf) : 0;
    const simNorm = finiteUnit(c.similarity);
    const rawBm25 = finiteNonNeg(c.bm25fScore);
    const bmNorm = maxBm25 > 0 ? (rawBm25 / maxBm25) : 0;
    const baseSignal = (rrfNorm * 0.16) + (simNorm * 0.11) + (bmNorm * 0.08);

    // 2. Span proximity & exact phrase density across candidate snippet lines (0 .. 0.28)
    const conceptPositions = new Map();
    const matchedGroups = new Set();
    const groupIds = Array.isArray(qInfo.conceptGroupIds) ? qInfo.conceptGroupIds : [];
    for (let li = 0; li < snippetLines.length; li++) {
      const lineLower = snippetLines[li].toLowerCase();
      for (let ci = 0; ci < qInfo.allConcepts.length; ci++) {
        const concept = qInfo.allConcepts[ci];
        const gid = groupIds[ci] ?? ci;
        let matched = false;
        if (concept.length <= 3) {
          matched = hasBoundedTerm(lineLower, concept);
        } else {
          matched = lineLower.includes(concept);
        }
        if (matched) {
          matchedGroups.add(gid);
          if (!conceptPositions.has(gid)) conceptPositions.set(gid, []);
          conceptPositions.get(gid).push(li);
        }
      }
    }

    let minSpan = 999;
    const activeArrays = Array.from(conceptPositions.values());
    if (activeArrays.length >= 2) {
      for (let a = 0; a < Math.min(activeArrays.length, 6); a++) {
        for (const posA of activeArrays[a]) {
          for (let b = a + 1; b < Math.min(activeArrays.length, 6); b++) {
            for (const posB of activeArrays[b]) {
              const span = Math.abs(posA - posB);
              if (span < minSpan) minSpan = span;
              if (minSpan === 0) break;
            }
            if (minSpan === 0) break;
          }
        }
      }
    }
    const proximityRatio = activeArrays.length >= 2
      ? (1 / (1 + Math.max(0, minSpan)))
      : (activeArrays.length === 1 ? 0.25 : 0);
    const exactPhraseBonus = (qInfo.rawLower.length >= 4 && snippetLower.includes(qInfo.rawLower)) ? 0.10 : 0;
    const proximitySignal = Math.min(0.28, (proximityRatio * 0.18) + exactPhraseBonus);

    // 3. AST Signature & Path Match (0 .. 0.25)
    const startLine = Number(c.startLine) || 1;
    const endLine = Number(c.endLine) || 999999;
    const syms = Array.isArray(c.symbols) ? c.symbols : [];
    const localSyms = syms.filter((s) => {
      if (typeof s === 'object' && s && Number.isFinite(s.startLine)) {
        return (s.endLine || s.startLine) >= startLine - 5 && s.startLine <= endLine + 5;
      }
      return true;
    });
    const symLabelsRaw = localSyms.map(normalizeSymbolLabel).join(' ');
    const symLabels = symLabelsRaw.toLowerCase();
    const symSubTokens = new Set(splitIdentifierSubtokens(symLabelsRaw));
    const pathSubTokens = new Set(splitIdentifierSubtokens(normalizedForPenalty));

    let astScore = 0;
    let exactIdMatched = false;
    for (const rawId of qInfo.rawIdentifiers) {
      if (
        matchesIdentifierOrPathTerm(symLabels, symSubTokens, rawId) ||
        matchesIdentifierOrPathTerm(relLower, pathSubTokens, rawId)
      ) {
        exactIdMatched = true;
        break;
      }
    }
    if (exactIdMatched) astScore += 0.14;

    const matchedAstGroups = new Set();
    for (let ci = 0; ci < qInfo.allConcepts.length; ci++) {
      const sub = qInfo.allConcepts[ci];
      const gid = groupIds[ci] ?? ci;
      if (!SHORT_PROSE_STOPWORDS.has(sub) && (symSubTokens.has(sub) || pathSubTokens.has(sub))) {
        matchedAstGroups.add(gid);
      }
    }
    const groupPoolCount = qInfo.uniqueConceptGroupCount || qInfo.allConcepts.length;
    if (groupPoolCount > 0 && matchedAstGroups.size > 0) {
      astScore += Math.min(0.11, (matchedAstGroups.size / Math.min(groupPoolCount, 4)) * 0.11);
    }
    astScore = Math.min(0.25, astScore);

    // 4. Morphological root & bilingual concept coverage (0 .. 0.18)
    const coveragePool = qInfo.allConcepts.length > 0 ? qInfo.allConcepts : [];
    for (let ci = 0; ci < coveragePool.length; ci++) {
      const sub = coveragePool[ci];
      const gid = groupIds[ci] ?? ci;
      if (
        !matchedGroups.has(gid) &&
        !SHORT_PROSE_STOPWORDS.has(sub) &&
        (matchesIdentifierOrPathTerm(relLower, pathSubTokens, sub) ||
          matchesIdentifierOrPathTerm(symLabels, symSubTokens, sub))
      ) {
        matchedGroups.add(gid);
      }
    }
    const coverageRatio = groupPoolCount > 0
      ? Math.min(1, matchedGroups.size / Math.min(groupPoolCount, 6))
      : 0;
    const morphSignal = coverageRatio * 0.18;

    // 5. Export & Reverse-Deps Graph Authority (-0.04 .. +0.14)
    const exportedList = Array.isArray(c.exportedSymbols) ? c.exportedSymbols : [];
    const exportedEntries = exportedList.map((e) => {
      const rawEx = String(e || '');
      return {
        lower: rawEx.toLowerCase(),
        subTokens: new Set(splitIdentifierSubtokens(rawEx)),
      };
    });
    const hasExportMatch = exportedEntries.some(({ lower, subTokens }) =>
      qInfo.rawIdentifiers.some((id) => matchesIdentifierOrPathTerm(lower, subTokens, id)) ||
      qInfo.subTokens.some((sub) => !SHORT_PROSE_STOPWORDS.has(sub) && matchesIdentifierOrPathTerm(lower, subTokens, sub))
    );
    const revCount = finiteNonNeg(c.reverseDepsCount);
    const graphBonus = (hasExportMatch ? 0.06 : 0) + Math.min(0.08, Math.log1p(revCount) * 0.025);
    const isTestOrScratch = /(?:^|\/)(?:scratch|test|tests|__tests__|fixtures)\/|\.(?:test|spec)\./i.test(relLower);
    const testPenalty = (!queryWantsTests && isTestOrScratch) ? -0.04 : 0;

    // 6. Optional Interaction Trace Feedback boost (0 .. 0.08, strictly capped)
    const rawTraceBoost = finiteNonNeg(c.traceBoost);
    const traceNorm = rawTraceBoost > 0
      ? (Number.isFinite(Number(c.traceNorm)) && Number(c.traceNorm) > 0
          ? finiteUnit(c.traceNorm)
          : finiteUnit(rawTraceBoost))
      : 0;
    const traceSignal = rawTraceBoost > 0 ? Math.min(0.08, traceNorm * 0.08) : 0;

    const rawTotal = baseSignal + proximitySignal + astScore + morphSignal + graphBonus + testPenalty + traceSignal;
    const totalScore = Number.isFinite(rawTotal) ? Math.max(0, rawTotal) : 0;

    return {
      ...c,
      rerankScore: Number(totalScore.toFixed(5)),
    };
  });

  scored.sort((a, b) =>
    (b.rerankScore - a.rerankScore)
    || (finiteNonNeg(b.hybridScore) - finiteNonNeg(a.hybridScore))
    || String(a.relPath || a.file || '').localeCompare(String(b.relPath || b.file || ''))
  );

  const elapsedMs = Number((performance.now() - t0).toFixed(2));
  if (!skipTelemetry && loadCpuConfig().cpuCrossRerank) {
    recordCpuTelemetryPatch((cur) => ({
      ...cur,
      rerankCalls: (cur.rerankCalls || 0) + 1,
      lastRerankMs: elapsedMs,
      lastAt: new Date().toISOString(),
    }));
    recordCpuInstantWork({
      op: 'cross_rerank',
      workers: 1,
      items: slice.length,
      detail: `Cross-Reranker · ${slice.length} канд.`,
      detailEn: `Cross-Reranker · ${slice.length} cand.`,
      latencyMs: elapsedMs,
    });
  }

  return {
    ok: true,
    results: scored.slice(0, topK),
    elapsedMs,
    rerankedCount: slice.length,
    vramUsedMb: 0,
  };
}
