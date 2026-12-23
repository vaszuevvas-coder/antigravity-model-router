/**
 * @file model-profile.mjs
 * @description Детектор активной модели сессии Antigravity (Gemini Carbon / Neon / Helium / Hydrogen,
 * Claude Opus / Sonnet 5.5 и режимы Orchestrator Carbon / Neon) и адаптивных порогов контекстного окна 1M (Implicit Cache -95%).
 */

import { closeSync, existsSync, openSync, readFileSync, readSync, readdirSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join } from 'node:path';

export const LEGACY_DEFAULT_COMPACTION_THRESHOLD = 120_000;
export const GEMINI4_DEFAULT_COMPACTION_THRESHOLD = 250_000;
export const GEMINI4_IMPLICIT_CACHE_MIN_TOKENS = 4_096;
export const GEMINI4_MULTI_TURN_DELTA_TOKENS = 2_050;

export const LEGACY_REPOMAP_MAX_CHARS = 4_000;
export const GEMINI4_REPOMAP_MAX_CHARS = 12_000; // ~3k токенов -> вместе с правилами пробивает порог 4096 токенов Implicit Cache (-95% на Helium/Hydrogen/Neon/Carbon)
export const GEMINI4_MAX_ADAPTIVE_REPOMAP_CHARS = 18_000; // Потолок добора карты на старте, если handoff/pitfalls короткие

export const GEMINI4_PRICING_META = {
  promoEndIso: '2026-12-01T00:00:00Z',
  helium: {
    inputPer1M: 1.5,
    outputPer1M: 7.5,
    batchInputPer1M: 0.75,
    batchOutputPer1M: 3.75,
    cachedInputPer1M: 0.075,
    indexHigh: 54,
    indexXHigh: 55,
    outputTokenSavingsVsHydrogen: 0.4,
    speedFactorVsHydrogen: 2.0,
    cai: 55,
  },
  hydrogen: { inputPer1M: 1.5, outputPer1M: 7.5, batchInputPer1M: 0.75, batchOutputPer1M: 3.75, cachedInputPer1M: 0.075, indexHigh: 51, indexXHigh: 54, cai: 52 },
  neon: { inputPer1M: 3.0, outputPer1M: 15.0, batchInputPer1M: 1.5, batchOutputPer1M: 7.5, cachedInputPer1M: 0.15, indexHigh: 60, indexXHigh: 61, cai: 58.6 },
  carbon: { promoInputPer1M: 2.0, promoOutputPer1M: 10.0, postInputPer1M: 4.0, postOutputPer1M: 20.0, indexV5: 59, cai: 55 },
};

export const LEGACY_READ_DEDUP_WINDOW_MS = 3 * 60 * 1000;
export const GEMINI4_READ_DEDUP_WINDOW_MS = 25 * 60 * 1000; // 25 минут под окно 1M (Carbon / Neon / Helium / Hydrogen)
export const ORCHESTRATOR_READ_DEDUP_WINDOW_MS = 30 * 60 * 1000; // 30 минут под двусторонние переходы Планировщик <-> Helium/Hydrogen
export const LEGACY_READ_DEDUP_STEP_GAP = 18;
export const GEMINI4_READ_DEDUP_STEP_GAP = 45;
export const ORCHESTRATOR_READ_DEDUP_STEP_GAP = 55;

const THINKING_LEVEL_RU_MAP = {
  xhigh: 'Сверхвысокий',
  high: 'Высокий',
  medium: 'Средний',
  low: 'Низкий',
};

const THINKING_LEVEL_EN_MAP = {
  xhigh: 'XHigh',
  high: 'High',
  medium: 'Medium',
  low: 'Low',
};

function formatThinkingSuffixEn(thinkingLevel) {
  if (!thinkingLevel) return '';
  if (thinkingLevel === 'xhigh') return ' (XHigh)';
  return ` (${thinkingLevel[0].toUpperCase()}${thinkingLevel.slice(1)})`;
}

/**
 * Распознаёт уровень мышления из английских/русских названий и внутренних slug-идентификаторов (включая XHigh).
 * @param {string} lower
 * @returns {'xhigh'|'high'|'medium'|'low'|null}
 */
function parseThinkingLevel(lower = '') {
  if (!lower) return null;
  if (
    /(?:^|[^a-zа-яё])(xhigh|x-high|extra[\s_-]*high|extra|max|сверхвысокий|максимальный)(?=$|[^a-zа-яё])/i.test(lower)
  ) {
    return 'xhigh';
  }
  if (/(?:^|[^a-zа-яё])(high|высокий)(?=$|[^a-zа-яё])/i.test(lower)) {
    return 'high';
  }
  if (/(?:^|[^a-zа-яё])(medium|средний)(?=$|[^a-zа-яё])/i.test(lower)) {
    return 'medium';
  }
  if (/(?:^|[^a-zа-яё])(low|minimal|низкий|минимальный)(?=$|[^a-zа-яё])/i.test(lower)) {
    return 'low';
  }
  return null;
}

/**
 * Нормализует сырое имя модели (например, "Gemini 4 Neon (High)", "Orchestrator (Neon)",
 * "Оркестратор Gemini 4 Neon Сверхвысокий", "Orchestrator Gemini 4 Carbon High") в структурный профиль.
 * @param {string} [rawModelName='']
 */
export function normalizeModelProfile(rawModelName = '') {
  const raw = String(rawModelName || '').trim();
  const lower = raw.toLowerCase();

  const thinkingLevel = parseThinkingLevel(lower);
  const thinkingLevelRu = thinkingLevel ? THINKING_LEVEL_RU_MAP[thinkingLevel] || null : null;
  const thinkingLevelEn = thinkingLevel ? THINKING_LEVEL_EN_MAP[thinkingLevel] || null : null;
  const suffix = formatThinkingSuffixEn(thinkingLevel);
  const suffixRu = thinkingLevelRu ? ` · ${thinkingLevelRu}` : '';
  const suffixEn = thinkingLevelEn ? ` · ${thinkingLevelEn}` : '';

  // 1. Штатные мульти-модельные режимы Antigravity Orchestrator (Планировщик Neon/Carbon с выбором глубины <-> Исполнитель Helium / Hydrogen)
  if (lower.includes('orchestrator') || lower.includes('оркестратор')) {
    const isNeonOrch = lower.includes('neon') || lower.includes('неон');
    const plannerName = isNeonOrch ? 'Neon' : 'Carbon';
    const orchLevelEn = thinkingLevel
      ? (thinkingLevel === 'xhigh' ? 'XHigh' : `${thinkingLevel[0].toUpperCase()}${thinkingLevel.slice(1)}`)
      : '';
    return {
      id: isNeonOrch ? 'gemini-orchestrator-neon' : 'gemini-orchestrator-carbon',
      rawName: raw,
      label: orchLevelEn ? `Orchestrator (${plannerName} · ${orchLevelEn})` : `Orchestrator (${plannerName})`,
      shortLabel: orchLevelEn ? `Orch (${plannerName} · ${orchLevelEn})` : `Orch (${plannerName})`,
      displayRu: thinkingLevelRu ? `Оркестратор · ${plannerName} · ${thinkingLevelRu}` : `Оркестратор · ${plannerName}`,
      displayEn: thinkingLevelEn ? `Orchestrator · ${plannerName} · ${thinkingLevelEn}` : `Orchestrator · ${plannerName}`,
      tier: isNeonOrch ? 'orchestrator_neon' : 'orchestrator_carbon',
      plannerTier: isNeonOrch ? 'neon' : 'carbon',
      executorTier: 'helium',
      thinkingLevel,
      thinkingLevelRu: thinkingLevelRu || 'Авто',
      thinkingLevelEn: thinkingLevelEn || 'Auto',
      isOrchestrator: true,
      isCarbon: false,
      isHelium: false,
      isHydrogen: false,
      isNeon: false,
      isClaude: false,
      isGemini4: true,
      isFlash: false,
      contextWindowTokens: 1_000_000,
      defaultCompactionThreshold: GEMINI4_DEFAULT_COMPACTION_THRESHOLD,
    };
  }

  // 2. Gemini Helium — быстрый высокоэффективный движок 1M (Low / Medium / High / XHigh, -40% output tokens vs Hydrogen, Index 55)
  if (lower.includes('helium') || lower.includes('гелий')) {
    return {
      id: 'gemini-helium',
      rawName: raw,
      label: `Gemini Helium${suffix}`,
      shortLabel: `Helium${suffix}`,
      displayRu: `Helium${suffixRu}`,
      displayEn: `Helium${suffixEn}`,
      tier: 'helium',
      plannerTier: null,
      executorTier: 'helium',
      thinkingLevel,
      thinkingLevelRu,
      thinkingLevelEn,
      isOrchestrator: false,
      isCarbon: false,
      isHelium: true,
      isHydrogen: false,
      isNeon: false,
      isClaude: false,
      isGemini4: true,
      isFlash: false,
      contextWindowTokens: 1_000_000,
      defaultCompactionThreshold: GEMINI4_DEFAULT_COMPACTION_THRESHOLD,
    };
  }

  // 3. Gemini 4 Hydrogen — совместимый быстрый исполнительный движок 1M (Low / Medium / High / XHigh)
  if (lower.includes('hydrogen') || lower.includes('водород')) {
    return {
      id: 'gemini-4-hydrogen',
      rawName: raw,
      label: `Gemini 4 Hydrogen${suffix}`,
      shortLabel: `Hydrogen${suffix}`,
      displayRu: `Hydrogen${suffixRu}`,
      displayEn: `Hydrogen${suffixEn}`,
      tier: 'hydrogen',
      plannerTier: null,
      executorTier: 'hydrogen',
      thinkingLevel,
      thinkingLevelRu,
      thinkingLevelEn,
      isOrchestrator: false,
      isCarbon: false,
      isHelium: false,
      isHydrogen: true,
      isNeon: false,
      isClaude: false,
      isGemini4: true,
      isFlash: false,
      contextWindowTokens: 1_000_000,
      defaultCompactionThreshold: GEMINI4_DEFAULT_COMPACTION_THRESHOLD,
    };
  }

  // 4. Gemini 4 Neon — сбалансированная frontier-модель для кодинга и агентов 1M (Low / Medium / High / XHigh)
  if (lower.includes('neon') || lower.includes('неон')) {
    return {
      id: 'gemini-4-neon',
      rawName: raw,
      label: `Gemini 4 Neon${suffix}`,
      shortLabel: `Neon${suffix}`,
      displayRu: `Neon${suffixRu}`,
      displayEn: `Neon${suffixEn}`,
      tier: 'neon',
      plannerTier: 'neon',
      executorTier: 'neon',
      thinkingLevel,
      thinkingLevelRu,
      thinkingLevelEn,
      isOrchestrator: false,
      isCarbon: false,
      isHelium: false,
      isHydrogen: false,
      isNeon: true,
      isClaude: false,
      isGemini4: true,
      isFlash: false,
      contextWindowTokens: 1_000_000,
      defaultCompactionThreshold: GEMINI4_DEFAULT_COMPACTION_THRESHOLD,
    };
  }

  // 5. Gemini 4 Carbon — флагманский глубокий архитектор и аудитор 1M (Low / Medium / High)
  if (lower.includes('carbon') || lower.includes('карбон')) {
    return {
      id: 'gemini-4-carbon',
      rawName: raw,
      label: `Gemini 4 Carbon${suffix}`,
      shortLabel: `Carbon${suffix}`,
      displayRu: `Carbon${suffixRu}`,
      displayEn: `Carbon${suffixEn}`,
      tier: 'carbon',
      plannerTier: 'carbon',
      executorTier: null,
      thinkingLevel,
      thinkingLevelRu,
      thinkingLevelEn,
      isOrchestrator: false,
      isCarbon: true,
      isHelium: false,
      isHydrogen: false,
      isNeon: false,
      isClaude: false,
      isGemini4: true,
      isFlash: false,
      contextWindowTokens: 1_000_000,
      defaultCompactionThreshold: GEMINI4_DEFAULT_COMPACTION_THRESHOLD,
    };
  }

  // 5a. Partner frontier models: Claude Opus / Sonnet (e.g. Claude Opus 5.5, Claude Sonnet 5.5)
  if (lower.includes('claude')) {
    const isOpus = lower.includes('opus');
    const isSonnet = lower.includes('sonnet');
    const verMatch = lower.match(/\b(\d+(?:[._-]\d+)?)\b/);
    const ver = verMatch ? verMatch[1].replace(/[_-]/g, '.') : '';
    const familyTitle = isOpus
      ? `Claude Opus${ver ? ` ${ver}` : ''}`
      : (isSonnet ? `Claude Sonnet${ver ? ` ${ver}` : ''}` : `Claude${ver ? ` ${ver}` : ''}`);
    const slugVer = ver ? `-${ver.replace(/\./g, '-')}` : '';
    const id = isOpus ? `claude-opus${slugVer}` : (isSonnet ? `claude-sonnet${slugVer}` : `claude${slugVer}`);
    return {
      id,
      rawName: raw,
      label: `${familyTitle}${suffix}`,
      shortLabel: `${familyTitle}${suffix}`,
      displayRu: `${familyTitle}${suffixRu}`,
      displayEn: `${familyTitle}${suffixEn}`,
      tier: isOpus ? 'claude_opus' : (isSonnet ? 'claude_sonnet' : 'pro'),
      plannerTier: isOpus ? 'claude_opus' : 'pro',
      executorTier: isSonnet ? 'claude_sonnet' : null,
      thinkingLevel,
      thinkingLevelRu,
      thinkingLevelEn,
      isOrchestrator: false,
      isCarbon: false,
      isHelium: false,
      isHydrogen: false,
      isNeon: false,
      isClaude: true,
      isGemini4: false,
      isFlash: false,
      contextWindowTokens: 200_000,
      defaultCompactionThreshold: LEGACY_DEFAULT_COMPACTION_THRESHOLD,
    };
  }

  // 6. Gemini Flash-Lite (внутренний subagent-уровень для разведки и быстрых чтений)
  if (lower.includes('flash_lite') || lower.includes('flash-lite') || lower.includes('flash lite')) {
    return {
      id: 'gemini-flash-lite',
      rawName: raw,
      label: 'Gemini Flash-Lite',
      shortLabel: 'Flash-Lite',
      displayRu: 'Flash-Lite',
      displayEn: 'Flash-Lite',
      tier: 'flash_lite',
      plannerTier: null,
      executorTier: 'flash_lite',
      thinkingLevel,
      thinkingLevelRu,
      thinkingLevelEn,
      isOrchestrator: false,
      isCarbon: false,
      isHelium: false,
      isHydrogen: false,
      isNeon: false,
      isClaude: false,
      isGemini4: lower.includes('4'),
      isFlash: true,
      contextWindowTokens: 1_000_000,
      defaultCompactionThreshold: LEGACY_DEFAULT_COMPACTION_THRESHOLD,
    };
  }

  // 6b. Gemini Flash (non-lite Flash models, e.g. Gemini 2.5/3.8/4 Flash)
  if (/(?:^|[^a-z])flash(?=$|[^a-z])/i.test(lower)) {
    const isG4 = lower.includes('gemini 4') || lower.includes('gemini-4');
    return {
      id: lower.replace(/[^a-z0-9._-]+/g, '-').replace(/^-|-$/g, '') || 'gemini-flash',
      rawName: raw,
      label: raw.slice(0, 40),
      shortLabel: raw.slice(0, 22),
      displayRu: raw.slice(0, 26),
      displayEn: raw.slice(0, 26),
      tier: 'flash',
      plannerTier: null,
      executorTier: 'flash',
      thinkingLevel,
      thinkingLevelRu,
      thinkingLevelEn,
      isOrchestrator: false,
      isCarbon: false,
      isHelium: false,
      isHydrogen: false,
      isNeon: false,
      isClaude: false,
      isGemini4: isG4,
      isFlash: true,
      contextWindowTokens: 1_000_000,
      defaultCompactionThreshold: LEGACY_DEFAULT_COMPACTION_THRESHOLD,
    };
  }

  if (raw && lower !== 'none' && lower !== 'inherit' && lower !== 'auto') {
    const isG4 = lower.includes('gemini 4') || lower.includes('gemini-4');
    const isGemini = isG4 || lower.includes('gemini');
    return {
      id: lower.replace(/[^a-z0-9._-]+/g, '-').replace(/^-|-$/g, '') || 'pro',
      rawName: raw,
      label: raw.slice(0, 40),
      shortLabel: raw.slice(0, 22),
      displayRu: raw.slice(0, 26),
      displayEn: raw.slice(0, 26),
      tier: 'pro',
      plannerTier: 'pro',
      executorTier: null,
      thinkingLevel,
      thinkingLevelRu,
      thinkingLevelEn,
      isOrchestrator: false,
      isCarbon: false,
      isHelium: false,
      isHydrogen: false,
      isNeon: false,
      isClaude: false,
      isGemini4: isG4,
      isFlash: false,
      contextWindowTokens: isGemini ? 1_000_000 : 200_000,
      defaultCompactionThreshold: isG4 ? GEMINI4_DEFAULT_COMPACTION_THRESHOLD : LEGACY_DEFAULT_COMPACTION_THRESHOLD,
    };
  }

  return {
    id: 'unknown',
    rawName: '',
    label: '',
    shortLabel: '',
    displayRu: '',
    displayEn: '',
    tier: 'unknown',
    plannerTier: null,
    executorTier: null,
    thinkingLevel: null,
    thinkingLevelRu: null,
    thinkingLevelEn: null,
    isOrchestrator: false,
    isCarbon: false,
    isHelium: false,
    isHydrogen: false,
    isNeon: false,
    isClaude: false,
    isGemini4: false,
    isFlash: false,
    contextWindowTokens: 1_000_000,
    defaultCompactionThreshold: LEGACY_DEFAULT_COMPACTION_THRESHOLD,
  };
}

/**
 * Извлекает последнее переключение `Model Selection` из блока `<USER_SETTINGS_CHANGE>` в тексте или JSONL.
 * Корректно сохраняет точки и уровни мышления внутри названий моделей (например, `Gemini 4 Neon (High)`).
 * @param {string} [text='']
 * @returns {string} Найденное название модели или пустая строка.
 */
export function extractModelSelectionFromText(text = '') {
  if (!text || typeof text !== 'string') return '';
  if (!text.includes('Model Selection') && !text.includes('USER_SETTINGS_CHANGE')) return '';

  const pattern =
    /changed setting\s+`?Model Selection`?\s+from\s+.+?\s+to\s+([^\r\n<]+?)(?:\.\s+No need|\.\s*<\/USER_SETTINGS_CHANGE>|<\/USER_SETTINGS_CHANGE>|\r|\n|$)/gi;
  let lastModel = '';
  let match;
  while ((match = pattern.exec(text)) !== null) {
    const candidate = String(match[1] || '')
      .replace(/\\n/g, '')
      .replace(/`/g, '')
      .replace(/\.\s*$/, '')
      .trim();
    if (candidate && candidate.toLowerCase() !== 'none') {
      lastModel = candidate;
    }
  }
  return lastModel;
}

/**
 * Сверхбыстро (< 0.3 мс) проверяет начало и хвост transcript.jsonl на наличие активной модели.
 * Не загружает большие транскрипты целиком в память.
 * @param {string} [transcriptPath='']
 * @param {string} [conversationId='']
 * @returns {ReturnType<typeof normalizeModelProfile>}
 */
const transcriptProfileCache = new Map();
const TRANSCRIPT_PROFILE_CACHE_MAX = 32;
const MAX_MODEL_TAIL_SCAN_BYTES = 512 * 1024;
const MAX_MODEL_HEAD_FALLBACK_BYTES = 64 * 1024;

function setTranscriptProfileCache(cacheKey, st, profile, annPlanExecute = null) {
  if (!cacheKey || !st) return profile;
  if (transcriptProfileCache.has(cacheKey)) {
    transcriptProfileCache.delete(cacheKey);
  } else if (transcriptProfileCache.size >= TRANSCRIPT_PROFILE_CACHE_MAX) {
    const oldestKey = transcriptProfileCache.keys().next().value;
    if (oldestKey !== undefined) transcriptProfileCache.delete(oldestKey);
  }
  transcriptProfileCache.set(cacheKey, {
    size: st.size,
    mtimeMs: st.mtimeMs,
    annPlanExecute,
    profile: { ...profile },
  });
  return profile;
}

const subagentMetaCache = new Map();
const SUBAGENT_META_CACHE_MAX = 128;
const MAX_SUBAGENT_HEAD_BYTES = 64 * 1024;

function setSubagentMetaCache(cacheKey, entry) {
  if (!cacheKey) return entry;
  if (subagentMetaCache.has(cacheKey)) {
    subagentMetaCache.delete(cacheKey);
  } else if (subagentMetaCache.size >= SUBAGENT_META_CACHE_MAX) {
    const oldestKey = subagentMetaCache.keys().next().value;
    if (oldestKey !== undefined) subagentMetaCache.delete(oldestKey);
  }
  subagentMetaCache.set(cacheKey, entry);
  return entry;
}

function extractShortHintFromSubagentMessage(content = '') {
  const msgIdx = content.indexOf('content=');
  const body = msgIdx >= 0 ? content.slice(msgIdx + 8) : content;
  const clean = body
    .replace(/<\/?[A-Z_]+>/g, ' ')
    .replace(/\[Message\][^\n]*?\bcontent=/i, ' ')
    .replace(/\s+/g, ' ')
    .trim();
  if (!clean) return '';
  const backtickFile = clean.match(/`([^`\n]{2,48}\.[a-z0-9]{1,6})`/i);
  if (backtickFile) {
    const base = backtickFile[1].split(/[\\/]/).pop();
    if (base) return base;
  }
  return '';
}

/**
 * Inspects up to 64 KB of a transcript header (skipping large SessionStart Repo Maps)
 * to determine whether the conversation is a subagent or Swarm worker and extract its parent conversationId.
 * @param {string} filePath
 * @returns {{ isSubagent: boolean, parentConversationId: string, agentKind: ''|'subagent'|'swarm_worker', agentHint: string }}
 */
export function inspectSubagentTranscriptMeta(filePath) {
  const empty = { isSubagent: false, parentConversationId: '', agentKind: '', agentHint: '' };
  if (!filePath || typeof filePath !== 'string' || !existsSync(filePath)) return empty;
  let fd = null;
  try {
    const st = statSync(filePath);
    if (!st.isFile() || st.size === 0) return empty;

    const stableKey = `${filePath}::${Math.round(st.birthtimeMs || 0)}::${st.size < 8192 ? Math.round(st.mtimeMs || 0) : 'head'}`;
    const cached = subagentMetaCache.get(stableKey);
    if (cached && cached.conclusive && st.size >= cached.size) {
      return cached.value;
    }

    fd = openSync(filePath, 'r');
    const len = Math.min(MAX_SUBAGENT_HEAD_BYTES, st.size);
    const buf = Buffer.allocUnsafe(len);
    const bytesRead = readSync(fd, buf, 0, len, 0);
    if (bytesRead <= 0) return empty;
    const head = buf.subarray(0, bytesRead).toString('utf8');

    const lines = head.split('\n');
    const maxLineIdx = st.size > len ? Math.max(1, lines.length - 1) : lines.length;
    let parsedCount = 0;

    let fallbackSubagent = null;
    let pendingSwarmParent = '';
    let detectedSwarmRes = null;

    for (let i = 0; i < maxLineIdx && parsedCount < 10; i++) {
      const trimmed = lines[i].trim();
      if (!trimmed.startsWith('{')) continue;
      let obj = null;
      try {
        obj = JSON.parse(trimmed);
      } catch {
        continue;
      }
      parsedCount += 1;
      const src = String(obj?.source || '');
      const typ = String(obj?.type || '');
      const text = typeof obj?.content === 'string' ? obj.content : '';

      if (src === 'USER_EXPLICIT') {
        if (detectedSwarmRes || pendingSwarmParent || fallbackSubagent) break;
        const res = { ...empty };
        setSubagentMetaCache(stableKey, { size: st.size, conclusive: true, value: res });
        return res;
      }

      if (typ === 'USER_INPUT' && text.includes('<USER_REQUEST>')) {
        if (detectedSwarmRes || pendingSwarmParent || fallbackSubagent) break;
        const res = { ...empty };
        setSubagentMetaCache(stableKey, { size: st.size, conclusive: true, value: res });
        return res;
      }

      // Skip SessionStart/system SDK injections so quoted rules/handoff text cannot falsely classify a main chat
      if (src === 'SYSTEM_SDK') {
        continue;
      }

      const senderMatch = text.includes('[Message]')
        ? text.match(/\[Message\][\s\S]*?\bsender\s*=\s*["']?([a-zA-Z0-9_-]{1,128})["']?/)
        : null;
      const senderCid = senderMatch && senderMatch[1] && senderMatch[1].toLowerCase() !== 'system'
        ? senderMatch[1]
        : '';

      // 1. Native Swarm worker assignment brief ("recorded on the board as #N for @name")
      const boardBriefMatch = text.match(
        /Your assignment\s*\(recorded on the board as #\d+\s+for\s+@([a-zA-Z0-9_-]{1,48})\)/i
      );
      if (boardBriefMatch && !detectedSwarmRes) {
        detectedSwarmRes = {
          isSubagent: true,
          parentConversationId: senderCid || pendingSwarmParent,
          agentKind: 'swarm_worker',
          agentHint: boardBriefMatch[1],
        };
        continue;
      }

      // 2. Explicit <swarm_worker> tag or narrator/monitor prompt
      if ((/<swarm_worker\b/.test(text) || /(?:^|\n)You are this swarm's (?:narrator|stall monitor)/m.test(text)) && !detectedSwarmRes) {
        const nameMatch = text.match(/<swarm_worker\b[^>]*?\bname=["']?([a-zA-Z0-9_-]{1,48})["']?/i)
          || text.match(/@([a-zA-Z0-9_-]{2,36})\b/);
        const workerHint = /(?:^|\n)You are this swarm's narrator/m.test(text)
          ? 'narrator'
          : (/(?:^|\n)You are this swarm's stall monitor/m.test(text) ? 'monitor' : (nameMatch ? nameMatch[1] : ''));
        detectedSwarmRes = {
          isSubagent: true,
          parentConversationId: senderCid || pendingSwarmParent,
          agentKind: 'swarm_worker',
          agentHint: workerHint,
        };
        continue;
      }

      // 3. Initial Swarm board wakeup ("[swarm] new board message #N"): keep scanning next step for @name & coordinator sender
      if (/\bcontent=\[swarm\]\s+new board message\b/i.test(text) || /^\[board\]\s+the latest message is #\d+/m.test(text)) {
        if (!pendingSwarmParent && senderCid) {
          pendingSwarmParent = senderCid;
          if (detectedSwarmRes && !detectedSwarmRes.parentConversationId) {
            detectedSwarmRes.parentConversationId = senderCid;
          }
        }
        continue;
      }

      // 4. Standard subagent [Message] from parent conversation
      if (senderCid && !fallbackSubagent) {
        fallbackSubagent = {
          isSubagent: true,
          parentConversationId: senderCid,
          agentKind: 'subagent',
          agentHint: extractShortHintFromSubagentMessage(text),
        };
      }
    }

    if (detectedSwarmRes) {
      if (!detectedSwarmRes.parentConversationId && pendingSwarmParent) {
        detectedSwarmRes.parentConversationId = pendingSwarmParent;
      }
      setSubagentMetaCache(stableKey, { size: st.size, conclusive: true, value: detectedSwarmRes });
      return detectedSwarmRes;
    }

    if (pendingSwarmParent) {
      const res = {
        isSubagent: true,
        parentConversationId: pendingSwarmParent,
        agentKind: 'swarm_worker',
        agentHint: '',
      };
      setSubagentMetaCache(stableKey, { size: st.size, conclusive: parsedCount >= 4, value: res });
      return res;
    }

    if (fallbackSubagent) {
      setSubagentMetaCache(stableKey, { size: st.size, conclusive: true, value: fallbackSubagent });
      return fallbackSubagent;
    }

    // Raw head/tail fallback when a step exceeds 64 KB without newline boundary
    const isTruncatedTail = st.size > len && lines.length > 1;
    const rawTarget = isTruncatedTail ? lines[lines.length - 1] : head;
    const allowRawFallback = isTruncatedTail
      ? (!rawTarget.includes('"USER_EXPLICIT"') && !rawTarget.includes('<USER_REQUEST>') && !rawTarget.includes('"SYSTEM_SDK"'))
      : (parsedCount === 0 && !head.includes('"USER_EXPLICIT"') && !head.includes('<USER_REQUEST>') && !head.includes('"SYSTEM_SDK"'));
    if (allowRawFallback) {
      const boardBriefRaw = rawTarget.match(/Your assignment\s*\(recorded on the board as #\d+\s+for\s+@([a-zA-Z0-9_-]{1,48})\)/i);
      if (boardBriefRaw) {
        const res = {
          isSubagent: true,
          parentConversationId: pendingSwarmParent,
          agentKind: 'swarm_worker',
          agentHint: boardBriefRaw[1],
        };
        setSubagentMetaCache(stableKey, { size: st.size, conclusive: true, value: res });
        return res;
      }
      const rawSender = rawTarget.match(/\[Message\][\s\S]*?\bsender\s*=\s*(?:\\?["'])?([a-zA-Z0-9_-]{1,128})/);
      if (rawSender && rawSender[1] && rawSender[1].toLowerCase() !== 'system') {
        const res = {
          isSubagent: true,
          parentConversationId: rawSender[1],
          agentKind: 'subagent',
          agentHint: '',
        };
        setSubagentMetaCache(stableKey, { size: st.size, conclusive: true, value: res });
        return res;
      }
      if (/<swarm_worker\b/.test(rawTarget)) {
        const res = {
          isSubagent: true,
          parentConversationId: pendingSwarmParent,
          agentKind: 'swarm_worker',
          agentHint: '',
        };
        setSubagentMetaCache(stableKey, { size: st.size, conclusive: true, value: res });
        return res;
      }
    }

    return empty;
  } catch {
    return empty;
  } finally {
    if (fd !== null) {
      try { closeSync(fd); } catch {}
    }
  }
}

export function isSubagentTranscriptFile(filePath) {
  return inspectSubagentTranscriptMeta(filePath).isSubagent;
}

/**
 * Reads Antigravity's per-conversation annotation (.pbtxt) to check `plan_execute:true` (Orchestrator mode).
 * @param {string} [transcriptPath='']
 * @param {string} [conversationId='']
 * @returns {{ exists: boolean, planExecute: boolean|null }}
 */
export function peekOrchestratorAnnotationState(transcriptPath = '', conversationId = '') {
  const cleanTranscript = typeof transcriptPath === 'string' ? transcriptPath.trim() : '';
  const cleanConv = typeof conversationId === 'string' ? conversationId.trim() : '';
  const safeConvId = /^[a-zA-Z0-9_-]{8,128}$/.test(cleanConv) ? cleanConv : '';
  const brainMatch = cleanTranscript
    ? cleanTranscript.match(/^(.*?)[\\/]brain[\\/]([a-zA-Z0-9_-]{8,128})(?:[\\/]|$)/i)
    : null;
  const convId = safeConvId || (brainMatch ? brainMatch[2] : '');
  if (!convId) {
    return { exists: false, planExecute: null };
  }

  const candidates = [];
  if (brainMatch) {
    const baseRoot = brainMatch[1] || (cleanTranscript.startsWith('/') ? '/' : dirname('.'));
    candidates.push(join(baseRoot, 'annotations', `${convId}.pbtxt`));
  } else if (!cleanTranscript) {
    const geminiRoot = join(homedir(), '.gemini');
    for (const d of ['antigravity', 'antigravity-ide', 'antigravity-cli']) {
      candidates.push(join(geminiRoot, d, 'annotations', `${convId}.pbtxt`));
    }
  }

  for (const p of candidates) {
    if (!existsSync(p)) continue;
    try {
      const raw = readFileSync(p, 'utf8').slice(0, 16_384);
      return { exists: true, planExecute: /\bplan_execute\s*:\s*true\b/i.test(raw) };
    } catch {
      return { exists: false, planExecute: null };
    }
  }

  return { exists: false, planExecute: null };
}

function scanTranscriptModelState(lines, scanState) {
  if (scanState.stoppedAtPriorStandaloneSwitch) return;
  for (let i = lines.length - 1; i >= 0; i--) {
    const line = lines[i].trim();
    if (!line) continue;
    if (
      /"name"\s*:\s*"exit_plan_mode"/.test(line) ||
      (/\[plan review(?:\s+due)?\]/i.test(line) &&
        (line.includes('"SYSTEM_MESSAGE"') || line.includes('"USER_INPUT"') || line.includes('"EPHEMERAL_MESSAGE"')))
    ) {
      scanState.sawPlanExecuteMarker = true;
    }
    if (line.includes('"PLANNER_RESPONSE"')) {
      try {
        const step = JSON.parse(line);
        if (step?.type === 'PLANNER_RESPONSE' && typeof step.model === 'string') {
          const trimmedModel = step.model.trim();
          if (trimmedModel && !scanState.latestAnyPlannerModelRaw) {
            scanState.latestAnyPlannerModelRaw = trimmedModel;
          }
          if (/(?:gemini-4-hydrogen|gemini-(?:4-)?helium)/i.test(step.model)) {
            scanState.pendingHydrogenStep = true;
          } else if (!scanState.latestPlannerModelRaw && trimmedModel) {
            scanState.latestPlannerModelRaw = trimmedModel;
          }
        }
      } catch {}
      continue;
    }
    if (!line.includes('"USER_INPUT"') || !line.includes('USER_SETTINGS_CHANGE')) {
      continue;
    }
    try {
      const step = JSON.parse(line);
      if (
        step?.type !== 'USER_INPUT' ||
        typeof step.content !== 'string' ||
        !step.content.includes('USER_SETTINGS_CHANGE')
      ) {
        continue;
      }
      const found = extractModelSelectionFromText(step.content);
      if (found) {
        const parsed = normalizeModelProfile(found);
        const hadLatest = Boolean(scanState.latestParsed);
        if (!hadLatest) {
          scanState.latestSelectionRaw = found;
          scanState.latestParsed = parsed;
        }
        if (scanState.pendingHydrogenStep) {
          if (parsed.isNeon || parsed.isCarbon || parsed.isOrchestrator) {
            scanState.sawHydrogenUnderPlanner = true;
          }
          scanState.pendingHydrogenStep = false;
        }
        if (hadLatest && !parsed.isOrchestrator && (parsed.isHelium || parsed.isHydrogen || parsed.isFlash)) {
          scanState.pendingHydrogenStep = false;
          scanState.stoppedAtPriorStandaloneSwitch = true;
          break;
        }
      }
    } catch {}
  }
}

export function peekActiveModelFromTranscript(transcriptPath = '', conversationId = '') {
  const hasExplicitTranscript = typeof transcriptPath === 'string' && transcriptPath.trim().length > 0;
  const hasExplicitConv = typeof conversationId === 'string' && conversationId.trim().length > 0;
  const explicitProvided = hasExplicitTranscript || hasExplicitConv;

  let targetPath = hasExplicitTranscript ? transcriptPath.trim() : '';

  const geminiRoot = join(homedir(), '.gemini');
  const brainRoots = ['antigravity', 'antigravity-ide', 'antigravity-cli'].map((d) => join(geminiRoot, d, 'brain'));

  if ((!targetPath || !existsSync(targetPath)) && hasExplicitConv) {
    const safeConvId = conversationId.trim();
    if (/^[a-zA-Z0-9_-]{1,128}$/.test(safeConvId)) {
      for (const bRoot of brainRoots) {
        const direct = join(bRoot, safeConvId, '.system_generated', 'logs', 'transcript.jsonl');
        if (existsSync(direct)) {
          targetPath = direct;
          break;
        }
      }
    }
  }

  // Never fall back to unrelated brain/* sessions when caller supplied explicit transcript/conversation id
  if (!explicitProvided && (!targetPath || !existsSync(targetPath))) {
    let latestMainMtime = 0;
    let latestMainPath = '';
    let latestAnyMtime = 0;
    let latestAnyPath = '';
    for (const brainDir of brainRoots) {
      if (!existsSync(brainDir)) continue;
      try {
        for (const d of readdirSync(brainDir, { withFileTypes: true })) {
          if (!d.isDirectory()) continue;
          const p = join(brainDir, d.name, '.system_generated', 'logs', 'transcript.jsonl');
          if (!existsSync(p)) continue;
          try {
            const st = statSync(p);
            if (st.mtimeMs > latestAnyMtime) {
              latestAnyMtime = st.mtimeMs;
              latestAnyPath = p;
            }
            if (!isSubagentTranscriptFile(p) && st.mtimeMs > latestMainMtime) {
              latestMainMtime = st.mtimeMs;
              latestMainPath = p;
            }
          } catch {}
        }
      } catch {}
    }
    targetPath = latestMainPath || latestAnyPath;
  }

  if (!targetPath || !existsSync(targetPath)) {
    return normalizeModelProfile('');
  }

  let fd = null;
  try {
    const st = statSync(targetPath);
    if (!st.isFile() || st.size === 0) return normalizeModelProfile('');

    const annState = peekOrchestratorAnnotationState(targetPath, conversationId);
    const cacheKey = process.platform === 'win32' ? targetPath.toLowerCase() : targetPath;
    const cached = transcriptProfileCache.get(cacheKey);
    if (
      cached &&
      cached.size === st.size &&
      cached.mtimeMs === st.mtimeMs &&
      cached.annPlanExecute === annState.planExecute
    ) {
      // Refresh LRU position
      transcriptProfileCache.delete(cacheKey);
      transcriptProfileCache.set(cacheKey, cached);
      return { ...cached.profile };
    }

    const chunkSize = 131_072;
    const floorPos = Math.max(0, st.size - MAX_MODEL_TAIL_SCAN_BYTES);
    fd = openSync(targetPath, 'r');

    let pos = st.size;
    let carryBuf = Buffer.alloc(0);
    const scanState = {
      latestSelectionRaw: '',
      latestParsed: null,
      latestPlannerModelRaw: '',
      latestAnyPlannerModelRaw: '',
      sawPlanExecuteMarker: false,
      pendingHydrogenStep: false,
      sawHydrogenUnderPlanner: false,
      stoppedAtPriorStandaloneSwitch: false,
    };
    const shouldStopEarly = () =>
      Boolean(
        scanState.latestParsed &&
          (annState.exists ||
            scanState.latestParsed.isOrchestrator ||
            !(scanState.latestParsed.isNeon || scanState.latestParsed.isCarbon) ||
            scanState.sawPlanExecuteMarker ||
            scanState.sawHydrogenUnderPlanner ||
            scanState.stoppedAtPriorStandaloneSwitch)
      );

    // Bounded reverse tail scan (<= 512KB) + 64KB head fallback for very long sessions
    while (pos > floorPos) {
      const readLen = Math.min(chunkSize, pos - floorPos);
      pos -= readLen;

      const chunkBuf = Buffer.allocUnsafe(readLen);
      const bytesRead = readSync(fd, chunkBuf, 0, readLen, pos);
      if (bytesRead <= 0) {
        carryBuf = Buffer.alloc(0);
        break;
      }
      const validChunk = bytesRead < readLen ? chunkBuf.subarray(0, bytesRead) : chunkBuf;
      const buf = carryBuf.length > 0 ? Buffer.concat([validChunk, carryBuf]) : validChunk;

      let sliceStr = '';
      if (pos > floorPos) {
        const firstNl = buf.indexOf(0x0a);
        if (firstNl === -1) {
          carryBuf = buf.length <= MAX_MODEL_TAIL_SCAN_BYTES ? buf : Buffer.alloc(0);
          continue;
        }
        carryBuf = buf.subarray(0, firstNl);
        sliceStr = buf.subarray(firstNl + 1).toString('utf-8');
      } else {
        carryBuf = Buffer.alloc(0);
        sliceStr = buf.toString('utf-8');
      }

      scanTranscriptModelState(sliceStr.split('\n'), scanState);
      if (shouldStopEarly()) {
        break;
      }
    }

    if (floorPos > 0 && !shouldStopEarly()) {
      const hasUnscannedGap = floorPos > MAX_MODEL_HEAD_FALLBACK_BYTES;
      const hadTailSelection = Boolean(scanState.latestParsed);
      const tailAnyPlannerRaw = scanState.latestAnyPlannerModelRaw;
      const tailLatestPlannerRaw = scanState.latestPlannerModelRaw;
      const tailSawHydrogenUnderPlanner = scanState.sawHydrogenUnderPlanner;
      const headLen = Math.min(MAX_MODEL_HEAD_FALLBACK_BYTES, st.size);
      const headBuf = Buffer.allocUnsafe(headLen);
      const bytesRead = readSync(fd, headBuf, 0, headLen, 0);
      if (bytesRead > 0) {
        let headSlice = headBuf.subarray(0, bytesRead);
        if (floorPos < bytesRead) {
          if (headSlice[floorPos - 1] === 0x0a) {
            headSlice = headSlice.subarray(0, floorPos);
          } else {
            const nlAfterFloor = headSlice.indexOf(0x0a, floorPos);
            if (nlAfterFloor !== -1) {
              headSlice = headSlice.subarray(0, nlAfterFloor);
            }
          }
        }
        if (hasUnscannedGap) {
          // Do not couple tail Hydrogen steps with pre-gap turn-0 selections across an unscanned middle gap
          scanState.pendingHydrogenStep = false;
        }
        const headLines = headSlice.toString('utf-8').split('\n');
        scanTranscriptModelState(headLines, scanState);
        if (hasUnscannedGap && !hadTailSelection && tailAnyPlannerRaw) {
          const tailProfile = normalizeModelProfile(tailAnyPlannerRaw);
          const confirmedOrch = annState.exists
            ? annState.planExecute === true
            : Boolean(scanState.sawPlanExecuteMarker);
          const tailFamily = tailProfile.isOrchestrator ? tailProfile.plannerTier : tailProfile.tier;
          const headFamily = scanState.latestParsed
            ? (scanState.latestParsed.isOrchestrator ? scanState.latestParsed.plannerTier : scanState.latestParsed.tier)
            : '';
          if (tailProfile.tier !== 'unknown' && !confirmedOrch && headFamily && headFamily !== tailFamily) {
            scanState.latestParsed = null;
            scanState.latestSelectionRaw = '';
            scanState.latestPlannerModelRaw = tailLatestPlannerRaw;
            scanState.sawHydrogenUnderPlanner = tailSawHydrogenUnderPlanner;
          }
        }
      }
    }

    const isOrchSession = annState.exists
      ? annState.planExecute === true
      : Boolean(scanState.sawPlanExecuteMarker || scanState.sawHydrogenUnderPlanner);

    let resolvedProfile = normalizeModelProfile('');
    if (scanState.latestParsed) {
      if (
        isOrchSession &&
        !scanState.latestParsed.isOrchestrator &&
        (scanState.latestParsed.isNeon || scanState.latestParsed.isCarbon)
      ) {
        resolvedProfile = normalizeModelProfile(`Orchestrator ${scanState.latestSelectionRaw}`);
      } else {
        resolvedProfile = scanState.latestParsed;
      }
    } else if (isOrchSession && (scanState.latestPlannerModelRaw || scanState.latestAnyPlannerModelRaw)) {
      const rawCand = scanState.latestPlannerModelRaw || scanState.latestAnyPlannerModelRaw;
      const fallback = normalizeModelProfile(rawCand);
      if (fallback.isNeon || fallback.isCarbon) {
        resolvedProfile = normalizeModelProfile(`Orchestrator ${rawCand}`);
      } else if (fallback.tier !== 'unknown') {
        resolvedProfile = fallback;
      }
    } else if (scanState.latestAnyPlannerModelRaw || scanState.latestPlannerModelRaw) {
      const rawCand = scanState.latestAnyPlannerModelRaw || scanState.latestPlannerModelRaw;
      const fallback = normalizeModelProfile(rawCand);
      if (fallback.tier !== 'unknown') {
        resolvedProfile = fallback;
      }
    }

    return setTranscriptProfileCache(cacheKey, st, resolvedProfile, annState.planExecute);
  } catch {
    // Отказоустойчивое молчание
  } finally {
    if (fd !== null) {
      try {
        closeSync(fd);
      } catch {}
    }
  }

  return normalizeModelProfile('');
}

/**
 * Единая точка определения активного профиля модели по payload хука и транскрипту.
 * @param {object} [params={}]
 * @param {string} [params.modelName='']
 * @param {string} [params.userInput='']
 * @param {string} [params.transcriptPath='']
 * @param {string} [params.conversationId='']
 * @returns {ReturnType<typeof normalizeModelProfile>}
 */
export function resolveActiveModelProfile(rawOpts = {}) {
  const {
    modelName = '',
    userInput = '',
    transcriptPath = '',
    conversationId = '',
  } = (rawOpts && typeof rawOpts === 'object' ? rawOpts : {});
  const annState =
    transcriptPath || conversationId
      ? peekOrchestratorAnnotationState(transcriptPath, conversationId)
      : { exists: false, planExecute: null };
  let cachedTranscriptProfile = null;
  const getTranscriptProfile = () => {
    if (!cachedTranscriptProfile) {
      cachedTranscriptProfile = peekActiveModelFromTranscript(transcriptPath, conversationId);
    }
    return cachedTranscriptProfile;
  };
  const inputModelLabel = (userInput && typeof userInput === 'string') ? extractModelSelectionFromText(userInput) : '';
  const inputModelProfile = inputModelLabel ? normalizeModelProfile(inputModelLabel) : null;
  const explicitStandaloneFast = Boolean(
    inputModelProfile && (inputModelProfile.isHelium || inputModelProfile.isHydrogen) && !inputModelProfile.isOrchestrator
  );
  const promoteIfOrchestratorActive = (profile, rawLabel = '') => {
    if (!profile || profile.isOrchestrator) return profile;
    if (profile.isNeon || profile.isCarbon) {
      if (annState.exists) {
        return annState.planExecute === true
          ? normalizeModelProfile(`Orchestrator ${rawLabel || profile.rawName}`)
          : profile;
      }
      if (transcriptPath || conversationId) {
        const fromTr = getTranscriptProfile();
        if (fromTr.isOrchestrator) {
          return normalizeModelProfile(`Orchestrator ${rawLabel || profile.rawName}`);
        }
      }
      return profile;
    }
    if (
      (profile.isHelium || profile.isHydrogen) &&
      !explicitStandaloneFast &&
      !(annState.exists && annState.planExecute === false) &&
      (transcriptPath || conversationId)
    ) {
      const fromTr = getTranscriptProfile();
      if (fromTr.isOrchestrator) return fromTr;
    }
    return profile;
  };

  if (modelName && String(modelName).trim()) {
    const direct = normalizeModelProfile(modelName);
    if (direct.tier !== 'unknown') {
      if (direct.thinkingLevel || direct.tier === 'flash_lite') {
        return promoteIfOrchestratorActive(direct, direct.rawName);
      }
      // Если modelName передан без суффикса уровня (например, "gemini-4-carbon", "gemini-4-hydrogen" или "gemini-pro-orchestrator-neon"),
      // дотягиваем точный уровень (Low / Medium / High / XHigh) из <USER_SETTINGS_CHANGE> или транскрипта той же модели/оркестратора
      const matchesDirectFamily = (cand) =>
        Boolean(
          cand &&
          cand.thinkingLevel &&
          (cand.id === direct.id ||
            (cand.isOrchestrator && cand.plannerTier === direct.tier) ||
            (direct.isOrchestrator && direct.plannerTier === cand.tier))
        );
      const finalizeEnriched = (cand, candRaw) => {
        if (direct.isOrchestrator && !cand.isOrchestrator) {
          return normalizeModelProfile(`Orchestrator ${candRaw || cand.rawName}`);
        }
        return promoteIfOrchestratorActive(cand, candRaw);
      };
      if (userInput && typeof userInput === 'string') {
        const fromInput = extractModelSelectionFromText(userInput);
        if (fromInput) {
          const parsed = normalizeModelProfile(fromInput);
          if (matchesDirectFamily(parsed)) {
            return finalizeEnriched(parsed, fromInput);
          }
        }
      }
      if (transcriptPath || conversationId) {
        const fromTranscript = getTranscriptProfile();
        if (matchesDirectFamily(fromTranscript)) {
          return finalizeEnriched(fromTranscript, fromTranscript.rawName || modelName);
        }
      }
      if (!transcriptPath && !conversationId && !process.env.NODE_TEST_CONTEXT) {
        const fromLatest = peekActiveModelFromTranscript('', '');
        if (matchesDirectFamily(fromLatest)) {
          return finalizeEnriched(fromLatest, fromLatest.rawName || modelName);
        }
      }
      return promoteIfOrchestratorActive(direct, modelName);
    }
  }

  if (userInput && typeof userInput === 'string') {
    const fromInput = extractModelSelectionFromText(userInput);
    if (fromInput) {
      const parsed = normalizeModelProfile(fromInput);
      if (parsed.tier !== 'unknown') {
        return promoteIfOrchestratorActive(parsed, fromInput);
      }
    }
  }

  return getTranscriptProfile();
}

/**
 * Resolves the effective context compaction epoch threshold.
 * Auto-scales to 250k on Gemini 4 (Carbon / Neon / Hydrogen) only when threshold is unset (null/undefined/0),
 * strictly honoring explicit user selections including 120k.
 * @param {number|null|undefined} [configuredThreshold=null]
 * @param {ReturnType<typeof normalizeModelProfile>|null} [modelProfile=null]
 * @returns {number}
 */
export function resolveEffectiveCompactionThreshold(configuredThreshold = null, modelProfile = null) {
  const num = configuredThreshold === null || configuredThreshold === undefined || configuredThreshold === ''
    ? 0
    : Number(configuredThreshold);
  const isUnset = !Number.isFinite(num) || num <= 0;
  if (isUnset) {
    if (modelProfile?.isGemini4 && !modelProfile?.isFlash) {
      return GEMINI4_DEFAULT_COMPACTION_THRESHOLD;
    }
    return LEGACY_DEFAULT_COMPACTION_THRESHOLD;
  }
  return Math.max(20_000, Math.round(num));
}

/**
 * Определяет оптимальный лимит символов статического RepoMap для SessionStart.
 * На моделях Gemini 4 (Carbon / Neon / Hydrogen) расширяет карту с 4k до 12k символов (~3k токенов),
 * чтобы вместе с системными правилами преодолеть порог 4 096 токенов Implicit Caching (-95% скидка)
 * и дать модели полный граф сигнатур проекта с 1-го хода.
 * @param {ReturnType<typeof normalizeModelProfile>|null} [modelProfile=null]
 * @returns {number}
 */
export function resolveRepoMapMaxChars(modelProfile = null) {
  if (modelProfile?.isGemini4 && !modelProfile?.isFlash) {
    return GEMINI4_REPOMAP_MAX_CHARS;
  }
  return LEGACY_REPOMAP_MAX_CHARS;
}

/**
 * Адаптивно расширяет лимит RepoMap на старте сессии Gemini 4 (до 18k символов),
 * если handoff/pitfalls короткие, чтобы суммарный статический префикс гарантированно
 * превысил порог 4 096 токенов Implicit Caching (~16.5k символов с учётом системных правил).
 * @param {ReturnType<typeof normalizeModelProfile>|null} [modelProfile=null]
 * @param {number} [existingPrefixChars=0]
 * @returns {number}
 */
export function resolveAdaptiveRepoMapMaxChars(modelProfile = null, existingPrefixChars = 0) {
  if (!modelProfile?.isGemini4 || modelProfile?.isFlash) {
    return LEGACY_REPOMAP_MAX_CHARS;
  }
  const SYSTEM_RULES_ESTIMATE_CHARS = 4_000;
  const TARGET_PREFIX_CHARS = GEMINI4_IMPLICIT_CACHE_MIN_TOKENS * 4 + 600; // ~17k символов (>4096 токенов с запасом)
  const deficit = Math.max(0, TARGET_PREFIX_CHARS - (SYSTEM_RULES_ESTIMATE_CHARS + Math.max(0, Number(existingPrefixChars || 0))));
  if (deficit > GEMINI4_REPOMAP_MAX_CHARS) {
    return Math.min(GEMINI4_MAX_ADAPTIVE_REPOMAP_CHARS, deficit);
  }
  return GEMINI4_REPOMAP_MAX_CHARS;
}

/**
 * Проверяет, вступило ли удвоение тарифа Carbon ($2/$10 -> $4/$20 с 1 декабря 2026).
 * @param {Date} [now=new Date()]
 * @returns {boolean}
 */
export function isPostPromoRateActive(now = new Date()) {
  return now.getTime() >= Date.parse(GEMINI4_PRICING_META.promoEndIso);
}

/**
 * Возвращает текущий ценовой режим линейки Gemini 4 (промо до 1 декабря 2026 или стандартный тариф).
 * @param {Date|number|string} [now=new Date()]
 * @returns {{
 *   phase: 'promo'|'standard',
 *   isPostPromo: boolean,
 *   promoEndIso: string,
 *   daysRemaining: number,
 *   labelRu: string,
 *   ratesPer1M: {
 *     hydrogen: { input: number, output: number, cachedInput: number },
 *     neon: { input: number, output: number, cachedInput: number },
 *     carbon: { input: number, output: number },
 *   }
 * }}
 */
export function getPricingPhaseStatus(now = new Date()) {
  const curDate = now instanceof Date ? now : new Date(now);
  const nowMs = Number.isFinite(curDate.getTime()) ? curDate.getTime() : Date.now();
  const promoEndMs = Date.parse(GEMINI4_PRICING_META.promoEndIso);
  const postPromo = nowMs >= promoEndMs;
  const daysRemaining = postPromo ? 0 : Math.max(0, Math.ceil((promoEndMs - nowMs) / 86_400_000));
  const carbonIn = postPromo ? GEMINI4_PRICING_META.carbon.postInputPer1M : GEMINI4_PRICING_META.carbon.promoInputPer1M;
  const carbonOut = postPromo ? GEMINI4_PRICING_META.carbon.postOutputPer1M : GEMINI4_PRICING_META.carbon.promoOutputPer1M;
  return {
    phase: postPromo ? 'standard' : 'promo',
    isPostPromo: postPromo,
    promoEndIso: GEMINI4_PRICING_META.promoEndIso,
    daysRemaining,
    labelRu: postPromo
      ? `Стандартный тариф Carbon ($${carbonIn}/$${carbonOut} за 1M) · Neon ($3/$15)`
      : `Промо-тариф Gemini 4 ($${carbonIn}/$${carbonOut} за 1M, осталось ${daysRemaining} дн. до 01.12.2026) · Neon ($3/$15)`,
    labelEn: postPromo
      ? `Standard Carbon rate ($${carbonIn}/$${carbonOut} per 1M) · Neon ($3/$15)`
      : `Gemini 4 Promo rate ($${carbonIn}/$${carbonOut} per 1M, ${daysRemaining}d left until Dec 1, 2026) · Neon ($3/$15)`,
    ratesPer1M: {
      helium: {
        input: GEMINI4_PRICING_META.helium.inputPer1M,
        output: GEMINI4_PRICING_META.helium.outputPer1M,
        cachedInput: GEMINI4_PRICING_META.helium.cachedInputPer1M,
      },
      hydrogen: {
        input: GEMINI4_PRICING_META.hydrogen.inputPer1M,
        output: GEMINI4_PRICING_META.hydrogen.outputPer1M,
        cachedInput: GEMINI4_PRICING_META.hydrogen.cachedInputPer1M,
      },
      neon: {
        input: GEMINI4_PRICING_META.neon.inputPer1M,
        output: GEMINI4_PRICING_META.neon.outputPer1M,
        cachedInput: GEMINI4_PRICING_META.neon.cachedInputPer1M,
      },
      carbon: { input: carbonIn, output: carbonOut },
    },
  };
}

/**
 * Определяет политику удержания контекста Read-Once Guard (read-dedup.mjs).
 * Учитывает окно 1M моделей Gemini 4 (Carbon / Neon / Hydrogen — 25 мин и 45 шагов)
 * и двусторонние переходы Планировщик <-> Hydrogen в режимах Orchestrator (30 мин и 55 шагов).
 * @param {ReturnType<typeof normalizeModelProfile>|null} [modelProfile=null]
 * @returns {{ activeWindowMs: number, maxStepGap: number }}
 */
export function resolveReadDedupPolicy(modelProfile = null) {
  if (modelProfile?.isOrchestrator) {
    return {
      activeWindowMs: ORCHESTRATOR_READ_DEDUP_WINDOW_MS,
      maxStepGap: ORCHESTRATOR_READ_DEDUP_STEP_GAP,
    };
  }
  if (modelProfile?.isGemini4 && !modelProfile?.isFlash) {
    return {
      activeWindowMs: GEMINI4_READ_DEDUP_WINDOW_MS,
      maxStepGap: GEMINI4_READ_DEDUP_STEP_GAP,
    };
  }
  return {
    activeWindowMs: LEGACY_READ_DEDUP_WINDOW_MS,
    maxStepGap: LEGACY_READ_DEDUP_STEP_GAP,
  };
}

/**
 * Вычисляет эффективную политику предварительного опроса (Pre-Task Gate) с учётом режимов Orchestrator.
 * При активном Orchestrator и включённом `orchestratorSmartSynergy` (по умолчанию true) задачи S и M
 * не останавливаются опросами по выбору модели — штатный Orchestrator сам исполняет их через Hydrogen,
 * а подтверждение запрашивается только начиная с крупных задач L/XL (или для A/B/C превью UI-дизайна).
 * @param {object} [params={}]
 * @param {object} [params.state={}]
 * @param {ReturnType<typeof normalizeModelProfile>|null} [params.modelProfile=null]
 * @param {'S'|'M'|'L'|'XL'} [params.grade='M']
 */
export function resolveEffectivePreTaskGatePolicy({
  state = {},
  modelProfile = null,
  grade = 'M',
} = {}) {
  if (state.confirmBeforeRun === false) {
    return {
      shouldAskModelGate: false,
      effectiveThreshold: 'OFF',
      orchestratorBypassSM: false,
    };
  }

  const rawThr = String(state.confirmThreshold || 'M').toUpperCase();
  if (rawThr === 'OFF') {
    return {
      shouldAskModelGate: false,
      effectiveThreshold: 'OFF',
      orchestratorBypassSM: false,
    };
  }
  const gradeRank = { S: 1, M: 2, L: 3, XL: 4 };
  const thrRankMap = { ALL: 1, S: 1, M: 2, L: 3, XL: 4 };

  const lvl = String(modelProfile?.thinkingLevel || '').trim().toLowerCase();
  const isSynergyDepth = !lvl || lvl === 'medium' || lvl === 'high';
  const isOrchSynergy = Boolean(
    (modelProfile?.isOrchestrator || modelProfile?.isHelium || modelProfile?.isHydrogen) &&
    isSynergyDepth &&
    state.orchestratorSmartSynergy !== false
  );
  const effectiveThreshold = isOrchSynergy && (rawThr === 'S' || rawThr === 'M')
    ? 'L'
    : rawThr;

  const curRank = gradeRank[grade] || 2;
  const reqRank = thrRankMap[effectiveThreshold] || 2;

  return {
    shouldAskModelGate: curRank >= reqRank,
    effectiveThreshold,
    orchestratorBypassSM: isOrchSynergy && rawThr !== 'ALL' && curRank < 3,
  };
}

/**
 * Анализирует расход выходных токенов (включая thinking) относительно профиля модели (FinOps-индикатор).
 * Учитывает специфику Carbon, Neon, Hydrogen (включая Сверхвысокий / XHigh) и автоматических режимов Orchestrator.
 * @param {object} [params={}]
 * @param {ReturnType<typeof normalizeModelProfile>|null} [params.modelProfile=null]
 * @param {number} [params.steps=0]
 * @param {number} [params.outputTokens=0]
 * @param {{ pro?: number, flash?: number, total?: number }} [params.subagents={}]
 * @returns {{ status: 'optimal'|'overprovisioned_high'|'heavy_reasoning', outputPerStep: number, advisoryRu: string }}
 */
export function evaluateThinkingBurnAdvisory({
  modelProfile = null,
  steps = 0,
  outputTokens = 0,
  subagents = {},
} = {}) {
  const stepCount = Math.max(0, Number(steps || 0));
  const outTotal = Math.max(0, Number(outputTokens || 0));
  const outputPerStep = stepCount > 0 ? Math.round(outTotal / stepCount) : 0;

  if (!modelProfile || stepCount < 3) {
    return { status: 'optimal', outputPerStep, advisoryRu: '', advisoryEn: '' };
  }

  const flashSubs = Number(subagents?.flash || 0);
  const modelDisplay = modelProfile.displayRu || modelProfile.shortLabel || 'Gemini 4';
  const modelDisplayEn = modelProfile.displayEn || modelProfile.shortLabel || 'Gemini 4';

  // Режимы Orchestrator распределяют фазы Планировщик <-> Helium/Hydrogen (-24% квоты), но учитывают выбранную глубину планировщика
  if (modelProfile.isOrchestrator) {
    if (
      (modelProfile.thinkingLevel === 'xhigh' ||
        (modelProfile.plannerTier === 'carbon' && modelProfile.thinkingLevel === 'high')) &&
      stepCount >= 5 &&
      outputPerStep > 0 &&
      outputPerStep < 420 &&
      flashSubs === 0
    ) {
      return {
        status: 'overprovisioned_high',
        outputPerStep,
        advisoryRu: `Профиль ${modelDisplay} избыточен на коротких шагах — снизьте глубину планировщика Оркестратора до Средний/Высокий или включите Helium · Средний`,
        advisoryEn: `${modelDisplayEn} is overkill for short steps — lower Orchestrator planner depth to Medium/High or switch to Helium · Medium`,
      };
    }
    if (outputPerStep >= 2200) {
      return {
        status: 'heavy_reasoning',
        outputPerStep,
        advisoryRu: 'Плотная фаза планирования Оркестратора — для шумного чтения 20+ файлов подключайте субагента research (flash_lite)',
        advisoryEn: 'Heavy Orchestrator planning burn — offload noisy 20+ file scans to a research subagent (flash_lite)',
      };
    }
    return { status: 'optimal', outputPerStep, advisoryRu: '', advisoryEn: '' };
  }

  // Gemini Helium: на 40%+ меньше output-токенов; XHigh жизнеспособен (55 II), предупреждаем лишь на тривиальных коротких шагах
  if (modelProfile.isHelium) {
    if (modelProfile.thinkingLevel === 'xhigh' && stepCount >= 5 && outputPerStep > 0 && outputPerStep < 340) {
      return {
        status: 'overprovisioned_high',
        outputPerStep,
        advisoryRu: 'Профиль Helium · Сверхвысокий избыточен для коротких шагов — на рутине S/M быстрее и экономнее Helium · Средний/Высокий',
        advisoryEn: 'Helium · XHigh is excessive for short steps — Helium · Medium/High is faster and leaner on S/M routine tasks',
      };
    }
    if (modelProfile.thinkingLevel === 'xhigh' && outputPerStep >= 2100) {
      return {
        status: 'heavy_reasoning',
        outputPerStep,
        advisoryRu: 'Высокий расход thinking-токенов на Helium · Сверхвысокий — для глубокой архитектуры выгоднее Neon · Высокий или Orchestrator (Neon · Высокий)',
        advisoryEn: 'High thinking burn on Helium · XHigh — for deep architecture prefer Neon · High or Orchestrator (Neon · High)',
      };
    }
    return { status: 'optimal', outputPerStep, advisoryRu: '', advisoryEn: '' };
  }

  // Gemini 4 Hydrogen: контроль избыточного уровня Сверхвысокий (XHigh) на коротких шагах
  if (modelProfile.isHydrogen) {
    if (modelProfile.thinkingLevel === 'xhigh' && stepCount >= 5 && outputPerStep > 0 && outputPerStep < 420) {
      return {
        status: 'overprovisioned_high',
        outputPerStep,
        advisoryRu: 'Профиль Hydrogen · Сверхвысокий избыточен для коротких шагов — на рутине S/M быстрее и экономнее Helium · Средний (или Hydrogen · Средний)',
        advisoryEn: 'Hydrogen · XHigh is excessive for short steps — Helium · Medium (or Hydrogen · Medium) is faster and cheaper on S/M routine tasks',
      };
    }
    if (modelProfile.thinkingLevel === 'xhigh' && outputPerStep >= 1850) {
      return {
        status: 'heavy_reasoning',
        outputPerStep,
        advisoryRu: 'Высокий расход thinking-токенов на Hydrogen · Сверхвысокий — для тяжёлой архитектуры выгоднее Orchestrator (Neon · Высокий/Сверхвысокий) или Orchestrator (Carbon · Высокий)',
        advisoryEn: 'High thinking burn on Hydrogen · XHigh — for heavy architecture prefer Orchestrator (Neon · High/XHigh) or Orchestrator (Carbon · High)',
      };
    }
    return { status: 'optimal', outputPerStep, advisoryRu: '', advisoryEn: '' };
  }

  // Gemini 4 Neon: контроль высокой болтливости thinking ($15/1M output) и коротких шагов
  if (modelProfile.isNeon) {
    if (
      (modelProfile.thinkingLevel === 'high' || modelProfile.thinkingLevel === 'xhigh') &&
      stepCount >= 5 &&
      outputPerStep > 0 &&
      outputPerStep < 450 &&
      flashSubs === 0
    ) {
      return {
        status: 'overprovisioned_high',
        outputPerStep,
        advisoryRu: `Профиль ${modelDisplay} избыточен на коротких шагах — для рутины выгоднее Helium · Средний или Orchestrator (Neon · Средний)`,
        advisoryEn: `${modelDisplayEn} is overkill for short steps — Helium · Medium or Orchestrator (Neon · Medium) is cheaper for routine work`,
      };
    }
    if (outputPerStep >= 2000) {
      return {
        status: 'heavy_reasoning',
        outputPerStep,
        advisoryRu: `Высокий расход thinking-токенов ${modelDisplay} ($15/1M) — включите Orchestrator (Neon · Высокий) для авто-передачи правок на Helium (-24% квоты) или делегируйте разведку на flash_lite`,
        advisoryEn: `High thinking spend on ${modelDisplayEn} ($15/1M) — switch to Orchestrator (Neon · High) for Helium edits (-24% quota) or delegate research to flash_lite`,
      };
    }
    return { status: 'optimal', outputPerStep, advisoryRu: '', advisoryEn: '' };
  }

  if (!modelProfile.isCarbon) {
    return { status: 'optimal', outputPerStep, advisoryRu: '', advisoryEn: '' };
  }

  if (modelProfile.thinkingLevel === 'high' && stepCount >= 5 && outputPerStep > 0 && outputPerStep < 480 && flashSubs === 0) {
    return {
      status: 'overprovisioned_high',
      outputPerStep,
      advisoryRu: `Профиль ${modelDisplay} тратится на короткие шаги — для активной разработки выгоднее Helium · Средний или Orchestrator (Neon · Средний)`,
      advisoryEn: `${modelDisplayEn} is spent on short steps — Helium · Medium or Orchestrator (Neon · Medium) fits active iteration better`,
    };
  }

  if (modelProfile.isCarbon && outputPerStep >= 1900) {
    return {
      status: 'heavy_reasoning',
      outputPerStep,
      advisoryRu: 'Высокий расход thinking-токенов Carbon — включите Orchestrator (Carbon · Высокий) для авто-передачи правок на Helium или делегируйте разведку на flash_lite',
      advisoryEn: 'High Carbon thinking spend — switch to Orchestrator (Carbon · High) to offload edits to Helium or delegate scanning to flash_lite',
    };
  }

  return { status: 'optimal', outputPerStep, advisoryRu: '', advisoryEn: '' };
}

export const SUBSCRIPTION_TIER_CAPABILITIES = {
  pro: {
    tier: 'pro',
    supportsCarbon: false,
    allowedModels: ['helium', 'hydrogen', 'neon'],
    allowedOrchestratorPlanners: ['neon'],
    allowedSwarmWorkerTiers: ['helium_auto', 'hydrogen_auto', 'neon_auto', 'inherit'],
    allowedSwarmModes: ['auto_xl', 'aggressive_l', 'auto_all', 'always_ask', 'manual_only', 'off'],
    maxModelLabelRu: 'Orchestrator (Neon · Высокий/Сверхвысокий) / Neon · Сверхвысокий',
    maxModelLabelEn: 'Orchestrator (Neon · High/XHigh) / Neon · XHigh',
  },
  ultra: {
    tier: 'ultra',
    supportsCarbon: true,
    allowedModels: ['helium', 'hydrogen', 'neon', 'carbon'],
    allowedOrchestratorPlanners: ['neon', 'carbon'],
    allowedSwarmWorkerTiers: ['helium_auto', 'hydrogen_auto', 'neon_auto', 'carbon_auto', 'inherit'],
    allowedSwarmModes: ['auto_xl', 'aggressive_l', 'auto_all', 'always_ask', 'manual_only', 'off'],
    maxModelLabelRu: 'Orchestrator (Carbon · Высокий) / Carbon · Высокий',
    maxModelLabelEn: 'Orchestrator (Carbon · High) / Carbon · High',
  },
};

const VALID_SWARM_TIERS_SET = new Set(['helium_auto', 'hydrogen_auto', 'neon_auto', 'carbon_auto', 'inherit']);

export function normalizeSubscriptionTier(rawTier = 'pro') {
  return String(rawTier || '').trim().toLowerCase() === 'ultra' ? 'ultra' : 'pro';
}

export function getSubscriptionCapabilities(rawTier = 'pro') {
  const tier = normalizeSubscriptionTier(rawTier);
  return SUBSCRIPTION_TIER_CAPABILITIES[tier];
}

export function sanitizeSwarmWorkerTierForSubscription(rawTier = 'pro', workerTier = 'helium_auto') {
  const cleanSub = normalizeSubscriptionTier(rawTier);
  const rawWorker = String(workerTier || '').trim().toLowerCase();
  const validWorker = VALID_SWARM_TIERS_SET.has(rawWorker) ? rawWorker : 'helium_auto';
  if (cleanSub === 'pro' && validWorker === 'carbon_auto') {
    return 'neon_auto';
  }
  return validWorker;
}

/**
 * Оценивает соответствие выбранной в UI модели (Carbon / Neon / Hydrogen / Orchestrator
 * и уровней Низкий / Средний / Высокий / Сверхвысокий) реальному масштабу текущей задачи.
 * Выдаёт ненавязчивый совет ТОЛЬКО при явном перекосе.
 * @param {object} [params={}]
 * @param {ReturnType<typeof normalizeModelProfile>|null} [params.modelProfile=null]
 * @param {'S'|'M'|'L'|'XL'} [params.grade='M']
 * @param {boolean} [params.isDeepAuditOrArch=false]
 * @returns {{ match: 'optimal'|'underprovisioned'|'overprovisioned', currentDisplayRu: string, recommendedRu: string, tipRu: string }}
 */
export function evaluateSelectorMatchForTask({
  modelProfile = null,
  grade = 'M',
  isDeepAuditOrArch = false,
  matrix2D = null,
  state = {},
} = {}) {
  const rawSub = String(state?.subscriptionTier || '').trim().toLowerCase();
  const subscriptionTier = rawSub === 'pro' ? 'pro' : (rawSub === 'ultra' ? 'ultra' : null);
  const isProSub = subscriptionTier === 'pro';
  const res = evaluateSelectorMatchBase({ modelProfile, grade, isDeepAuditOrArch, matrix2D, subscriptionTier });
  if (!modelProfile || modelProfile.tier === 'unknown') return res;

  const strategy = state?.strategy || 'flash_dispatcher';
  const threshold = state?.heavyThreshold || 'L';
  const cur = modelProfile.displayRu || modelProfile.shortLabel || modelProfile.label;
  const curEn = modelProfile.displayEn || modelProfile.shortLabel || modelProfile.label;
  const lvl = modelProfile.thinkingLevel;
  const { depth, riskMode, isHighBlast, isDenseTarget, preferDirectExecution } = resolveMatrixExecutionFlags(matrix2D);
  const GRADE_RANK = { S: 1, M: 2, L: 3, XL: 4 };
  const THRESH_RANK = { S: 1, M: 2, L: 3, XL: 4, OFF: 99 };
  const gradeRank = GRADE_RANK[grade] || 2;
  const threshRank = THRESH_RANK[threshold] ?? 4;
  const meetsHeavyThreshold = gradeRank >= threshRank;

  const isPerf = strategy === 'performance' || strategy === 'pro_architect';
  const isEcon = strategy === 'economy' || strategy === 'flash_dispatcher';

  if (isPerf) {
    if (res.match === 'overprovisioned' && grade !== 'S') {
      return { ...res, match: 'optimal', tipRu: '', tipEn: '' };
    }
    if ((meetsHeavyThreshold || (grade === 'M' && depth !== 'routine')) && modelProfile.isFlash) {
      const perfTarget = isProSub
        ? 'Orchestrator (Neon · Высокий) / Neon · Высокий'
        : 'Orchestrator (Neon · Высокий) / Neon · Высокий или Carbon · Высокий';
      const perfTargetEn = isProSub
        ? 'Orchestrator (Neon · High) / Neon · High'
        : 'Orchestrator (Neon · High) / Neon · High or Carbon · High';
      return {
        match: 'underprovisioned',
        currentDisplayRu: cur,
        currentDisplayEn: curEn,
        recommendedRu: `${perfTarget} (Performance)`,
        recommendedEn: `${perfTargetEn} (Performance)`,
        tipRu: `⚡ Стратегия ${strategy} (порог ${threshold}): выбран ${cur}, для максимального качества на ${grade} рекомендуется ${perfTarget}.`,
        tipEn: `⚡ Strategy ${strategy} (threshold ${threshold}): currently on ${curEn} — switch to ${perfTargetEn} for peak quality on ${grade}.`,
      };
    }
    return res;
  }

  if (isEcon) {
    if (
      grade === 'M' &&
      !isDeepAuditOrArch &&
      depth !== 'deep_arch' &&
      depth !== 'integrated' &&
      riskMode !== 'exploratory' &&
      !isHighBlast &&
      !isDenseTarget &&
      !preferDirectExecution &&
      (modelProfile.isCarbon ||
        (modelProfile.isClaude && modelProfile.tier === 'claude_opus') ||
        (modelProfile.isNeon && (lvl === 'high' || lvl === 'xhigh')) ||
        (modelProfile.isOrchestrator &&
          ((modelProfile.plannerTier === 'carbon' && lvl !== 'low') ||
            (modelProfile.plannerTier === 'neon' && (lvl === 'high' || lvl === 'xhigh')))))
    ) {
      return {
        match: 'overprovisioned',
        currentDisplayRu: cur,
        currentDisplayEn: curEn,
        recommendedRu: 'Helium · Средний (Economy)',
        recommendedEn: 'Helium · Medium (Economy)',
        tipRu: `💰 Стратегия ${strategy}: на рутинной задаче ${grade} профиль ${cur} избыточен — выгоднее переключить на Helium · Средний.`,
        tipEn: `💰 Strategy ${strategy}: ${curEn} is overkill for routine ${grade} — switch to Helium · Medium.`,
      };
    }
  }

  if (meetsHeavyThreshold && threshold !== 'XL' && threshold !== 'OFF' && res.match === 'optimal') {
    if (modelProfile.isFlash || ((modelProfile.isHelium || modelProfile.isHydrogen) && lvl === 'low')) {
      const { preferDirectExecution } = resolveMatrixExecutionFlags(matrix2D);
      const thrRec = preferDirectExecution
        ? 'Neon · Высокий'
        : 'Orchestrator (Neon · Высокий) / Neon · Высокий';
      const thrRecEn = preferDirectExecution
        ? 'Neon · High'
        : 'Orchestrator (Neon · High) / Neon · High';
      const thrTipTarget = preferDirectExecution
        ? 'Neon · Высокий'
        : 'Orchestrator (Neon · Высокий) / Neon · Высокий';
      const thrTipTargetEn = preferDirectExecution
        ? 'Neon · High'
        : 'Orchestrator (Neon · High) / Neon · High';
      return {
        match: 'underprovisioned',
        currentDisplayRu: cur,
        currentDisplayEn: curEn,
        recommendedRu: thrRec,
        recommendedEn: thrRecEn,
        tipRu: `⚠️ Порог тяжёлых задач ${threshold}: для ${grade} с текущим ${cur} лучше повысить модель до ${thrTipTarget}.`,
        tipEn: `⚠️ Heavy-task threshold ${threshold}: upgrade from ${curEn} to ${thrTipTargetEn} for grade ${grade}.`,
      };
    }
  }

  return res;
}

function resolveMatrixExecutionFlags(matrix2D = null) {
  const breadth = matrix2D?.breadth || null;
  const depth = matrix2D?.depth || null;
  const riskMode = matrix2D?.riskMode || null;
  const isHighBlast = Boolean(matrix2D?.isHighBlast || riskMode === 'critical_blast');
  const isDenseTarget = Boolean(matrix2D?.isDenseTarget);
  const derivedPreferDirect = Boolean(
    (depth === 'deep_arch' && (breadth === 'narrow' || breadth === 'moderate')) ||
    ((breadth === 'narrow' || breadth === 'moderate') && depth === 'integrated' && (isHighBlast || isDenseTarget)) ||
    (breadth === 'wide' && depth !== 'routine' && isHighBlast)
  );
  const preferDirectExecution = typeof matrix2D?.preferDirectExecution === 'boolean'
    ? matrix2D.preferDirectExecution
    : derivedPreferDirect;
  return { breadth, depth, riskMode, isHighBlast, isDenseTarget, preferDirectExecution };
}

export function resolveOptimalModelTargetRu({ grade = 'M', isDeepAuditOrArch = false, matrix2D = null, subscriptionTier = null } = {}) {
  const { breadth, depth, isHighBlast, isDenseTarget, preferDirectExecution } = resolveMatrixExecutionFlags(matrix2D);
  const isProSub = String(subscriptionTier || '').trim().toLowerCase() === 'pro';

  // 5. Narrow/Moderate (1-3F) x Deep -> Direct Neon High (Clear/Exploratory) or Neon XHigh / Carbon High (Critical-Blast)
  if (depth === 'deep_arch' && (breadth === 'narrow' || breadth === 'moderate')) {
    if (isHighBlast) {
      return isProSub
        ? 'Neon · Высокий/Сверхвысокий'
        : 'Neon · Сверхвысокий или Carbon · Высокий';
    }
    return 'Neon · Высокий';
  }

  // 2. Wide (4+F) x Routine -> Helium High or Orchestrator (Neon Medium/High)
  if (breadth === 'wide' && depth === 'routine') {
    return 'Helium · Высокий или Orchestrator (Neon · Средний/Высокий)';
  }

  // 4. Narrow/Moderate x Integrated x (Critical-Blast | Dense/Fragile >=450L) -> Direct Neon High (Pro & Ultra)
  if (preferDirectExecution && depth === 'integrated' && (breadth === 'narrow' || breadth === 'moderate')) {
    return 'Neon · Высокий';
  }

  // 7. Wide x Deep/Integrated x Critical-Blast -> Direct Neon XHigh / Carbon High (Ultra) or Direct Neon High/XHigh / Orch Neon XHigh (Pro)
  if (breadth === 'wide' && depth !== 'routine' && isHighBlast) {
    return isProSub
      ? 'Neon · Высокий/Сверхвысокий или Orchestrator (Neon · Сверхвысокий)'
      : 'Neon · Сверхвысокий или Carbon · Высокий';
  }

  // 3. Wide x Integrated x Clear (ordinary files <450L, no high blast) -> Orchestrator (Neon High), NO Carbon
  if (breadth === 'wide' && depth === 'integrated' && !isDeepAuditOrArch) {
    return 'Orchestrator (Neon · Высокий)';
  }

  // 6. Wide x Deep x Clear/Exploratory or XL architecture -> Orchestrator (Neon XHigh) [or Orchestrator (Carbon High) on Ultra]
  if (grade === 'XL' || isDeepAuditOrArch || (breadth === 'wide' && depth === 'deep_arch')) {
    if (preferDirectExecution) {
      return isProSub
        ? 'Neon · Высокий/Сверхвысокий или Orchestrator (Neon · Сверхвысокий)'
        : 'Neon · Сверхвысокий или Carbon · Высокий';
    }
    return isProSub
      ? 'Orchestrator (Neon · Сверхвысокий)'
      : 'Orchestrator (Neon · Сверхвысокий) или Orchestrator (Carbon · Высокий)';
  }

  // 3. Ordinary L (Moderate x Integrated x Clear, non-dense) -> Orchestrator (Neon High) or Helium High (NO Carbon)
  if (grade === 'L') {
    if (preferDirectExecution || isHighBlast || isDenseTarget) {
      return 'Neon · Высокий';
    }
    return 'Orchestrator (Neon · Высокий) или Helium · Высокий';
  }

  // 3 & 1. Grade M -> Integrated vs Routine
  if (grade === 'M') {
    if (depth === 'integrated') {
      if (isDenseTarget || preferDirectExecution) {
        return 'Neon · Средний/Высокий';
      }
      return 'Helium · Высокий или Orchestrator (Neon · Средний/Высокий)';
    }
    return 'Helium · Средний/Высокий';
  }

  // 1. Grade S -> Helium Medium
  return 'Helium · Средний';
}

export function resolveOptimalModelTargetEn({ grade = 'M', isDeepAuditOrArch = false, matrix2D = null, subscriptionTier = null } = {}) {
  const { breadth, depth, isHighBlast, isDenseTarget, preferDirectExecution } = resolveMatrixExecutionFlags(matrix2D);
  const isProSub = String(subscriptionTier || '').trim().toLowerCase() === 'pro';

  if (depth === 'deep_arch' && (breadth === 'narrow' || breadth === 'moderate')) {
    if (isHighBlast) {
      return isProSub
        ? 'Neon · High/XHigh'
        : 'Neon · XHigh or Carbon · High';
    }
    return 'Neon · High';
  }

  if (breadth === 'wide' && depth === 'routine') {
    return 'Helium · High or Orchestrator (Neon · Medium/High)';
  }

  if (preferDirectExecution && depth === 'integrated' && (breadth === 'narrow' || breadth === 'moderate')) {
    return 'Neon · High';
  }

  if (breadth === 'wide' && depth !== 'routine' && isHighBlast) {
    return isProSub
      ? 'Neon · High/XHigh or Orchestrator (Neon · XHigh)'
      : 'Neon · XHigh or Carbon · High';
  }

  if (breadth === 'wide' && depth === 'integrated' && !isDeepAuditOrArch) {
    return 'Orchestrator (Neon · High)';
  }

  if (grade === 'XL' || isDeepAuditOrArch || (breadth === 'wide' && depth === 'deep_arch')) {
    if (preferDirectExecution) {
      return isProSub
        ? 'Neon · High/XHigh or Orchestrator (Neon · XHigh)'
        : 'Neon · XHigh or Carbon · High';
    }
    return isProSub
      ? 'Orchestrator (Neon · XHigh)'
      : 'Orchestrator (Neon · XHigh) or Orchestrator (Carbon · High)';
  }

  if (grade === 'L') {
    if (preferDirectExecution || isHighBlast || isDenseTarget) {
      return 'Neon · High';
    }
    return 'Orchestrator (Neon · High) or Helium · High';
  }

  if (grade === 'M') {
    if (depth === 'integrated') {
      if (isDenseTarget || preferDirectExecution) {
        return 'Neon · Medium/High';
      }
      return 'Helium · High or Orchestrator (Neon · Medium/High)';
    }
    return 'Helium · Medium/High';
  }

  return 'Helium · Medium';
}

export function formatModelDisplay(profile = null, lang = 'en') {
  if (!profile) return '';
  const isRu = String(lang || '').trim().toLowerCase() === 'ru';
  return isRu
    ? (profile.displayRu || profile.shortLabel || profile.label || '')
    : (profile.displayEn || profile.shortLabel || profile.label || '');
}

export function getEvalTip(evalRes = null, lang = 'en') {
  if (!evalRes) return '';
  const isRu = String(lang || '').trim().toLowerCase() === 'ru';
  return isRu
    ? (evalRes.tipRu || evalRes.tipEn || '')
    : (evalRes.tipEn || evalRes.tipRu || '');
}

function evaluateSelectorMatchBase({
  modelProfile = null,
  grade = 'M',
  isDeepAuditOrArch = false,
  matrix2D = null,
  subscriptionTier = null,
} = {}) {
  const recTarget = resolveOptimalModelTargetRu({ grade, isDeepAuditOrArch, matrix2D, subscriptionTier });
  const recTargetEn = resolveOptimalModelTargetEn({ grade, isDeepAuditOrArch, matrix2D, subscriptionTier });
  if (!modelProfile || modelProfile.tier === 'unknown') {
    return {
      match: 'optimal',
      currentDisplayRu: '',
      currentDisplayEn: '',
      recommendedRu: recTarget,
      recommendedEn: recTargetEn,
      tipRu: '',
      tipEn: '',
    };
  }

  const cur = modelProfile.displayRu || modelProfile.shortLabel || modelProfile.label;
  const curEn = modelProfile.displayEn || modelProfile.shortLabel || modelProfile.label;
  const lvl = modelProfile.thinkingLevel; // 'low' | 'medium' | 'high' | 'xhigh' | null
  const isProSub = String(subscriptionTier || '').trim().toLowerCase() === 'pro';
  const { breadth, depth, riskMode, isHighBlast, isDenseTarget, preferDirectExecution } = resolveMatrixExecutionFlags(matrix2D);
  const isStrongOrchBase = modelProfile.isOrchestrator && (modelProfile.plannerTier === 'carbon' || modelProfile.plannerTier === 'neon');
  const isStrongOrch = isStrongOrchBase && lvl !== 'low';
  const isOrchLow = isStrongOrchBase && lvl === 'low';
  const isOrchCarbonMed = modelProfile.isOrchestrator && modelProfile.plannerTier === 'carbon' && lvl === 'medium';
  const isNeonLow = modelProfile.isNeon && lvl === 'low';
  const isCarbonMed = modelProfile.isCarbon && lvl === 'medium';
  const isFastGemini4 = Boolean(modelProfile.isHelium || modelProfile.isHydrogen);
  const isClaudeOpus = Boolean(modelProfile.isClaude && modelProfile.tier === 'claude_opus');
  const isClaudeSonnet = Boolean(modelProfile.isClaude && modelProfile.tier === 'claude_sonnet');
  const orchDepthTargetRu = modelProfile.plannerTier === 'neon' ? 'Высокий / Сверхвысокий' : 'Высокий';
  const orchDepthTargetEn = modelProfile.plannerTier === 'neon' ? 'High / XHigh' : 'High';

  const buildOrchCarbonMedPrecisionTip = (isXlTask = false) => {
    const targetRu = isXlTask
      ? (isProSub ? 'Neon · Высокий/Сверхвысокий' : 'Carbon · Высокий или Neon · Сверхвысокий')
      : 'Neon · Высокий';
    const targetEn = isXlTask
      ? (isProSub ? 'Neon · High/XHigh' : 'Carbon · High or Neon · XHigh')
      : 'Neon · High';
    return {
      tipRu: `💡 Совет по точности (precision): сейчас выбран ${cur} — на плотном/критичном коде ослабленный планировщик с исполнителем Helium/Hydrogen теряет детали; лучше переключиться на прямой ${targetRu}.`,
      tipEn: `💡 Precision tip: currently on ${curEn} — on dense/critical code, a weakened planner with Helium/Hydrogen executor loses details; switch to direct ${targetEn}.`,
    };
  };

  const buildCarbonMedDeadZoneTip = (isXlTask = false) => {
    if (isProSub) {
      return {
        tipRu: `💡 Совет по режиму: для задачи ${isXlTask ? 'XL' : 'L'} на Pro используйте ${recTarget}.`,
        tipEn: `💡 Mode tip: on Pro tier, use ${recTargetEn} for grade ${isXlTask ? 'XL' : 'L'}.`,
      };
    }
    return {
      tipRu: `💡 Совет по режиму (мёртвая зона): в логе IDE указан ${cur} (если это одиночная модель, а не Оркестратор; 60.6% Terminal-Bench) — лучше переключиться на прямой Neon · Высокий (65.2% TB, в 2× быстрее) или Carbon · Высокий (на XL/security/1M-горизонте).`,
      tipEn: `💡 Mode tip (dead zone): IDE log shows ${curEn} (if standalone rather than Orchestrator; 60.6% Terminal-Bench) — switch to direct Neon · High (65.2% TB, 2x faster) or Carbon · High (for XL/security/1M horizon).`,
    };
  };

  // Dead-zone guard: Neon · Низкий on M+ (44 II, 32.8% TB — weaker than Helium High 54 II / Hydrogen High 51 II at 2x token cost)
  if (isNeonLow && grade !== 'S') {
    const isRoutineTask = depth === 'routine' || (grade === 'M' && depth !== 'integrated' && !isHighBlast && !preferDirectExecution);
    const deadRecRu = isRoutineTask ? 'Helium · Высокий' : recTarget;
    const deadRecEn = isRoutineTask ? 'Helium · High' : recTargetEn;
    return {
      match: 'underprovisioned',
      currentDisplayRu: cur,
      currentDisplayEn: curEn,
      recommendedRu: deadRecRu,
      recommendedEn: deadRecEn,
      tipRu: isRoutineTask
        ? `💡 Совет по режиму (мёртвая зона): сейчас выбран ${cur} (44 II, 32.8% TB — слабее Helium · Высокий 54 II при двойной цене) — для рутинной задачи переключитесь на Helium · Высокий.`
        : `💡 Совет по режиму (мёртвая зона): сейчас выбран ${cur} (44 II, 32.8% TB — слабее Helium · Высокий 54 II при двойной цене) — переключитесь на Neon · Средний/Высокий (рекомендуемо: ${recTarget}).`,
      tipEn: isRoutineTask
        ? `💡 Mode tip (dead zone): currently on ${curEn} (44 II, 32.8% TB — weaker than Helium · High 54 II at 2x cost) — switch to Helium · High for routine tasks.`
        : `💡 Mode tip (dead zone): currently on ${curEn} (44 II, 32.8% TB — weaker than Helium · High 54 II at 2x cost) — switch to Neon · Medium/High (recommended: ${recTargetEn}).`,
    };
  }

  // 0. 3D-ветка A: Узкая или средняя по числу файлов (1–3F), ВЫСОКАЯ когнитивная глубина (Deep -> Direct Neon High/XHigh)
  if (depth === 'deep_arch' && (breadth === 'narrow' || breadth === 'moderate')) {
    if ((modelProfile.isNeon && (lvl === 'high' || lvl === 'xhigh')) || (modelProfile.isCarbon && (lvl === 'high' || !lvl)) || isClaudeOpus) {
      return {
        match: 'optimal',
        currentDisplayRu: cur,
        currentDisplayEn: curEn,
        recommendedRu: recTarget,
        recommendedEn: recTargetEn,
        tipRu: '',
        tipEn: '',
      };
    }
    if (isOrchCarbonMed) {
      const pTip = buildOrchCarbonMedPrecisionTip(false);
      return {
        match: 'optimal',
        currentDisplayRu: cur,
        currentDisplayEn: curEn,
        recommendedRu: recTarget,
        recommendedEn: recTargetEn,
        tipRu: pTip.tipRu,
        tipEn: pTip.tipEn,
      };
    }
    if (isCarbonMed) {
      const cTip = buildCarbonMedDeadZoneTip(false);
      return {
        match: 'optimal',
        currentDisplayRu: cur,
        currentDisplayEn: curEn,
        recommendedRu: recTarget,
        recommendedEn: recTargetEn,
        tipRu: cTip.tipRu,
        tipEn: cTip.tipEn,
      };
    }
    if (isStrongOrch || (modelProfile.isNeon && lvl === 'medium')) {
      return {
        match: 'optimal',
        currentDisplayRu: cur,
        currentDisplayEn: curEn,
        recommendedRu: recTarget,
        recommendedEn: recTargetEn,
        tipRu: '',
        tipEn: '',
      };
    }
    return {
      match: 'underprovisioned',
      currentDisplayRu: cur,
      currentDisplayEn: curEn,
      recommendedRu: recTarget,
      recommendedEn: recTargetEn,
      tipRu: `💡 Совет по режиму (3D: узкий охват × глубокая логика): сейчас выбран ${cur} — хотя файлов немного, задача требует глубокого анализа (гонки/баг/алгоритм), поэтому лучше переключить на прямой ${recTarget}.`,
      tipEn: `💡 Mode tip (3D: Narrow × Deep logic): currently on ${curEn} — even with few files, this task requires deep reasoning (race/bug/algorithm); switch to direct ${recTargetEn}.`,
    };
  }

  // 0. 3D-ветка B: Широкая по числу файлов (4+), но ТИПОВАЯ / рутинная логика (Wide × Routine -> Helium High)
  if (breadth === 'wide' && depth === 'routine') {
    if (
      isStrongOrch ||
      isClaudeSonnet ||
      (isFastGemini4 && (lvl === 'high' || lvl === 'xhigh' || lvl === 'medium'))
    ) {
      return {
        match: 'optimal',
        currentDisplayRu: cur,
        currentDisplayEn: curEn,
        recommendedRu: 'Helium · Высокий или Orchestrator (Neon · Средний/Высокий)',
        recommendedEn: 'Helium · High or Orchestrator (Neon · Medium/High)',
        tipRu: '',
        tipEn: '',
      };
    }
    if (modelProfile.isCarbon || modelProfile.isNeon || isClaudeOpus) {
      if (isHighBlast) {
        return {
          match: 'optimal',
          currentDisplayRu: cur,
          currentDisplayEn: curEn,
          recommendedRu: 'Helium · Высокий или Orchestrator (Neon · Средний/Высокий)',
          recommendedEn: 'Helium · High or Orchestrator (Neon · Medium/High)',
          tipRu: `💡 Совет по режиму: в логе IDE указан ${cur} (если это одиночная модель, а не Оркестратор) — для широкой правки с обратными зависимостями быстрее и выгоднее включить Orchestrator (Neon · Средний/Высокий) или Helium · Высокий.`,
          tipEn: `💡 Mode tip: IDE log shows ${curEn} — for wide edits with reverse dependencies, Orchestrator (Neon · Medium/High) or Helium · High is faster and more quota-efficient.`,
        };
      }
      return {
        match: 'overprovisioned',
        currentDisplayRu: cur,
        currentDisplayEn: curEn,
        recommendedRu: 'Helium · Высокий',
        recommendedEn: 'Helium · High',
        tipRu: `💡 Совет по квоте (3D: широкий охват × типовая логика): сейчас выбран ${cur} — правки затрагивают много файлов без сложной архитектуры, поэтому быстрее и в 2–3 раза экономнее прогнать их на Helium · Высокий.`,
        tipEn: `💡 Quota tip (3D: Wide × Routine): currently on ${curEn} — edits span many files without complex architecture, so Helium · High runs faster and uses 2–3x less quota.`,
      };
    }
    return {
      match: 'underprovisioned',
      currentDisplayRu: cur,
      currentDisplayEn: curEn,
      recommendedRu: 'Helium · Высокий',
      recommendedEn: 'Helium · High',
      tipRu: `💡 Совет по режиму: сейчас выбран ${cur} — для широкой мульти-файловой правки лучше переключить на Helium · Высокий.`,
      tipEn: `💡 Mode tip: currently on ${curEn} — switch to Helium · High for wide multi-file edits.`,
    };
  }

  // 0. 3D-ветка D: Плотные/хрупкие файлы (>=450L / fragility) или критическое ядро (Critical-Blast) в 1–3 файлах -> Direct Neon High
  if (preferDirectExecution && depth === 'integrated' && (breadth === 'narrow' || breadth === 'moderate')) {
    if ((modelProfile.isNeon && (lvl === 'high' || lvl === 'xhigh')) || (modelProfile.isCarbon && (lvl === 'high' || !lvl)) || isClaudeOpus) {
      return {
        match: 'optimal',
        currentDisplayRu: cur,
        currentDisplayEn: curEn,
        recommendedRu: recTarget,
        recommendedEn: recTargetEn,
        tipRu: '',
        tipEn: '',
      };
    }
    if (isOrchCarbonMed) {
      const pTip = buildOrchCarbonMedPrecisionTip(false);
      return {
        match: 'optimal',
        currentDisplayRu: cur,
        currentDisplayEn: curEn,
        recommendedRu: recTarget,
        recommendedEn: recTargetEn,
        tipRu: pTip.tipRu,
        tipEn: pTip.tipEn,
      };
    }
    if (isCarbonMed) {
      const cTip = buildCarbonMedDeadZoneTip(false);
      return {
        match: 'optimal',
        currentDisplayRu: cur,
        currentDisplayEn: curEn,
        recommendedRu: recTarget,
        recommendedEn: recTargetEn,
        tipRu: cTip.tipRu,
        tipEn: cTip.tipEn,
      };
    }
    if (
      isStrongOrch ||
      isClaudeSonnet ||
      (modelProfile.isNeon && lvl === 'medium') ||
      (isFastGemini4 && (lvl === 'high' || lvl === 'xhigh'))
    ) {
      return {
        match: 'optimal',
        currentDisplayRu: cur,
        currentDisplayEn: curEn,
        recommendedRu: recTarget,
        recommendedEn: recTargetEn,
        tipRu: '',
        tipEn: '',
      };
    }
    return {
      match: 'underprovisioned',
      currentDisplayRu: cur,
      currentDisplayEn: curEn,
      recommendedRu: recTarget,
      recommendedEn: recTargetEn,
      tipRu: isHighBlast
        ? `💡 Совет по режиму (3D: высокий радиус поражения ядра): сейчас выбран ${cur} — правка затрагивает связующий модуль с обратными зависимостями, лучше включить прямой ${recTarget}.`
        : `💡 Совет по режиму (3D: плотный/хрупкий файл): сейчас выбран ${cur} — для точной правки плотного кода с множеством инвариантов лучше включить прямой ${recTarget}.`,
      tipEn: isHighBlast
        ? `💡 Mode tip (3D: High-Blast Core): currently on ${curEn} — edit touches core reverse-dependent modules; switch to direct ${recTargetEn}.`
        : `💡 Mode tip (3D: Dense/Fragile Target): currently on ${curEn} — switch to direct ${recTargetEn} for high-precision edits on dense stateful code.`,
    };
  }

  // 0. 3D-ветка C: Широкая интеграция средней глубины без критического ядра (Wide × Integrated × Clear -> Orchestrator Neon High)
  if (breadth === 'wide' && depth === 'integrated' && !isDeepAuditOrArch && !isHighBlast) {
    if (isStrongOrch || isClaudeSonnet || (isFastGemini4 && (lvl === 'high' || lvl === 'xhigh'))) {
      return {
        match: 'optimal',
        currentDisplayRu: cur,
        currentDisplayEn: curEn,
        recommendedRu: recTarget,
        recommendedEn: recTargetEn,
        tipRu: '',
        tipEn: '',
      };
    }
    if (isCarbonMed) {
      const cTip = buildCarbonMedDeadZoneTip(false);
      return {
        match: 'optimal',
        currentDisplayRu: cur,
        currentDisplayEn: curEn,
        recommendedRu: recTarget,
        recommendedEn: recTargetEn,
        tipRu: cTip.tipRu,
        tipEn: cTip.tipEn,
      };
    }
    if ((modelProfile.isCarbon && (lvl === 'high' || !lvl)) || (modelProfile.isNeon && lvl !== 'low') || isClaudeOpus) {
      return {
        match: 'optimal',
        currentDisplayRu: cur,
        currentDisplayEn: curEn,
        recommendedRu: recTarget,
        recommendedEn: recTargetEn,
        tipRu: `💡 Совет по режиму: в логе IDE указан ${cur} (если это одиночная модель, а не Оркестратор) — для обычной широкой интеграции без критического ядра выгоднее сэкономить квоту через Orchestrator (Neon · Высокий) (план + быстрые правки на Helium со скидкой -24%).`,
        tipEn: `💡 Mode tip: IDE log shows ${curEn} — for non-critical wide cross-module integration, Orchestrator (Neon · High) saves -24% quota via Helium edits.`,
      };
    }
    return {
      match: 'underprovisioned',
      currentDisplayRu: cur,
      currentDisplayEn: curEn,
      recommendedRu: recTarget,
      recommendedEn: recTargetEn,
      tipRu: `💡 Совет по режиму (3D: широкая интеграция): сейчас выбран ${cur} — для надёжной связки нескольких модулей лучше включить ${recTarget}.`,
      tipEn: `💡 Mode tip (3D: Wide Integration): currently on ${curEn} — switch to ${recTargetEn} for reliable multi-module wiring.`,
    };
  }

  // 1. Сверхсложная архитектура, широкие мульти-подсистемные перестройки, критическое ядро XL (Wide × Deep / Wide × Critical-Blast)
  if (
    grade === 'XL' ||
    isDeepAuditOrArch ||
    (breadth === 'wide' && depth === 'deep_arch') ||
    (breadth === 'wide' && depth === 'integrated' && isHighBlast)
  ) {
    if (
      (modelProfile.isCarbon && (lvl === 'high' || !lvl)) ||
      isClaudeOpus ||
      (modelProfile.isNeon && (lvl === 'xhigh' || (lvl === 'high' && (isProSub || preferDirectExecution))))
    ) {
      const orchTip = !preferDirectExecution
        ? `💡 Совет по режиму: в логе IDE указан ${cur} (если это одиночная модель, а не Оркестратор) — для широкой архитектуры XL без критического стейта ядра выгоднее Orchestrator (${modelProfile.isCarbon ? 'Carbon · Высокий' : 'Neon · Сверхвысокий'}) (план + быстрые правки кода на Helium со скидкой -24%).`
        : '';
      const orchTipEn = !preferDirectExecution
        ? `💡 Mode tip: IDE log shows ${curEn} — for broad non-critical XL architecture, Orchestrator (${modelProfile.isCarbon ? 'Carbon · High' : 'Neon · XHigh'}) pairs deep planning with Helium edits (-24% quota).`
        : '';
      return {
        match: 'optimal',
        currentDisplayRu: cur,
        currentDisplayEn: curEn,
        recommendedRu: recTarget,
        recommendedEn: recTargetEn,
        tipRu: orchTip,
        tipEn: orchTipEn,
      };
    }
    if (isStrongOrch && lvl !== 'medium') {
      return {
        match: 'optimal',
        currentDisplayRu: cur,
        currentDisplayEn: curEn,
        recommendedRu: recTarget,
        recommendedEn: recTargetEn,
        tipRu: '',
        tipEn: '',
      };
    }
    if (isOrchCarbonMed) {
      if (preferDirectExecution) {
        const pTip = buildOrchCarbonMedPrecisionTip(true);
        return {
          match: 'underprovisioned',
          currentDisplayRu: cur,
          currentDisplayEn: curEn,
          recommendedRu: recTarget,
          recommendedEn: recTargetEn,
          tipRu: pTip.tipRu,
          tipEn: pTip.tipEn,
        };
      }
      return {
        match: 'underprovisioned',
        currentDisplayRu: cur,
        currentDisplayEn: curEn,
        recommendedRu: recTarget,
        recommendedEn: recTargetEn,
        tipRu: `💡 Совет по глубине планировщика: сейчас выбран ${cur} — для масштабной архитектуры XL лучше поднять глубину планировщика до ${orchDepthTargetRu} или переключиться на ${recTarget}.`,
        tipEn: `💡 Planner depth tip: currently on ${curEn} — raise Orchestrator planner depth to ${orchDepthTargetEn} or switch to ${recTargetEn} for XL architecture work.`,
      };
    }
    if ((isStrongOrch && lvl === 'medium') || isOrchLow) {
      return {
        match: 'underprovisioned',
        currentDisplayRu: cur,
        currentDisplayEn: curEn,
        recommendedRu: recTarget,
        recommendedEn: recTargetEn,
        tipRu: `💡 Совет по глубине планировщика: сейчас выбран ${cur} — для масштабной архитектуры XL лучше поднять глубину планировщика в меню Оркестратора до ${orchDepthTargetRu}.`,
        tipEn: `💡 Planner depth tip: currently on ${curEn} — raise Orchestrator planner depth to ${orchDepthTargetEn} for XL architecture work.`,
      };
    }
    if (isCarbonMed) {
      const cTip = buildCarbonMedDeadZoneTip(true);
      return {
        match: 'underprovisioned',
        currentDisplayRu: cur,
        currentDisplayEn: curEn,
        recommendedRu: recTarget,
        recommendedEn: recTargetEn,
        tipRu: cTip.tipRu,
        tipEn: cTip.tipEn,
      };
    }
    return {
      match: 'underprovisioned',
      currentDisplayRu: cur,
      currentDisplayEn: curEn,
      recommendedRu: recTarget,
      recommendedEn: recTargetEn,
      tipRu: `💡 Совет по режиму: сейчас выбран ${cur} — для сложной архитектуры XL лучше переключить селектор на ${recTarget}.`,
      tipEn: `💡 Mode tip: currently on ${curEn} — switch selector to ${recTargetEn} for complex XL architecture.`,
    };
  }

  // 2. Крупная мульти-файловая задача (L: Moderate × Integrated × Clear, без плотного/критичного ядра)
  if (grade === 'L') {
    if (isOrchCarbonMed && preferDirectExecution) {
      const pTip = buildOrchCarbonMedPrecisionTip(false);
      return {
        match: 'optimal',
        currentDisplayRu: cur,
        currentDisplayEn: curEn,
        recommendedRu: recTarget,
        recommendedEn: recTargetEn,
        tipRu: pTip.tipRu,
        tipEn: pTip.tipEn,
      };
    }
    if (isCarbonMed) {
      const cTip = buildCarbonMedDeadZoneTip(false);
      return {
        match: 'optimal',
        currentDisplayRu: cur,
        currentDisplayEn: curEn,
        recommendedRu: recTarget,
        recommendedEn: recTargetEn,
        tipRu: cTip.tipRu,
        tipEn: cTip.tipEn,
      };
    }
    if ((modelProfile.isCarbon && (lvl === 'high' || !lvl)) || (modelProfile.isNeon && lvl !== 'low') || isClaudeOpus) {
      const orchTip = !preferDirectExecution
        ? `💡 Совет по режиму: в логе IDE указан ${cur} (если это одиночная модель, а не Оркестратор) — для обычной мульти-файловой задачи L быстрее и на 24% экономнее по квоте включить Orchestrator (Neon · Высокий).`
        : '';
      const orchTipEn = !preferDirectExecution
        ? `💡 Mode tip: IDE log shows ${curEn} — for ordinary multi-file grade L, Orchestrator (Neon · High) is faster and saves 24% quota.`
        : '';
      return {
        match: 'optimal',
        currentDisplayRu: cur,
        currentDisplayEn: curEn,
        recommendedRu: recTarget,
        recommendedEn: recTargetEn,
        tipRu: orchTip,
        tipEn: orchTipEn,
      };
    }
    if (isStrongOrch || isClaudeSonnet || (isFastGemini4 && (lvl === 'high' || lvl === 'xhigh'))) {
      return {
        match: 'optimal',
        currentDisplayRu: cur,
        currentDisplayEn: curEn,
        recommendedRu: recTarget,
        recommendedEn: recTargetEn,
        tipRu: '',
        tipEn: '',
      };
    }
    return {
      match: 'underprovisioned',
      currentDisplayRu: cur,
      currentDisplayEn: curEn,
      recommendedRu: recTarget,
      recommendedEn: recTargetEn,
      tipRu: isOrchLow
        ? `💡 Совет по глубине планировщика: сейчас выбран ${cur} — для мульти-файловой задачи L повысьте глубину планировщика в меню Оркестратора до ${orchDepthTargetRu}.`
        : `💡 Совет по режиму: сейчас выбран ${cur} — для мульти-файловой задачи L надёжнее и выгоднее включить ${recTarget}.`,
      tipEn: isOrchLow
        ? `💡 Planner depth tip: currently on ${curEn} — raise Orchestrator planner depth to ${orchDepthTargetEn} for multi-file grade L.`
        : `💡 Mode tip: currently on ${curEn} — switch to ${recTargetEn} for reliable multi-file grade L execution.`,
    };
  }

  // 3. Средняя рабочая задача (M — 1–2 файла, стандартные фичи и UI)
  if (grade === 'M') {
    const isRoutineM = depth !== 'integrated' && !isHighBlast && riskMode !== 'exploratory' && !preferDirectExecution;
    const isDenseLocalM = depth === 'integrated' && (isDenseTarget || preferDirectExecution);
    const mRecRu = isRoutineM
      ? 'Helium · Средний/Высокий'
      : (isDenseLocalM ? 'Neon · Средний/Высокий' : 'Helium · Высокий или Orchestrator (Neon · Средний/Высокий)');
    const mRecEn = isRoutineM
      ? 'Helium · Medium/High'
      : (isDenseLocalM ? 'Neon · Medium/High' : 'Helium · High or Orchestrator (Neon · Medium/High)');
    if (
      (modelProfile.isCarbon ||
        isClaudeOpus ||
        ((lvl === 'high' || lvl === 'xhigh') && modelProfile.isNeon) ||
        (lvl === 'xhigh' && modelProfile.isHydrogen) ||
        (lvl === 'xhigh' && modelProfile.isHelium && isRoutineM) ||
        (isStrongOrchBase && (lvl === 'xhigh' || (modelProfile.plannerTier === 'carbon' && lvl === 'high')))) &&
      riskMode !== 'exploratory' &&
      !isHighBlast &&
      !isDenseLocalM
    ) {
      return {
        match: 'overprovisioned',
        currentDisplayRu: cur,
        currentDisplayEn: curEn,
        recommendedRu: mRecRu,
        recommendedEn: mRecEn,
        tipRu: isRoutineM
          ? `💡 Совет по квоте: сейчас включён ${cur} — для рутинной задачи M быстрее и экономнее Helium · Средний/Высокий.`
          : `💡 Совет по квоте: сейчас включён ${cur} — для задачи M быстрее и экономнее Helium · Высокий или Orchestrator (Neon · Средний/Высокий) (-24% квоты + правки на Helium).`,
        tipEn: isRoutineM
          ? `💡 Quota tip: currently on ${curEn} — Helium · Medium/High is faster and leaner for routine grade M.`
          : `💡 Quota tip: currently on ${curEn} — Helium · High or Orchestrator (Neon · Medium/High) (-24% quota + Helium edits) is faster and leaner for grade M.`,
      };
    }
    if (lvl === 'low') {
      return {
        match: 'underprovisioned',
        currentDisplayRu: cur,
        currentDisplayEn: curEn,
        recommendedRu: mRecRu,
        recommendedEn: mRecEn,
        tipRu: isRoutineM
          ? `💡 Совет по режиму: сейчас стоит ${cur} — для задачи M лучше поставить Helium · Средний/Высокий.`
          : `💡 Совет по режиму: сейчас стоит ${cur} — для задачи M лучше поставить ${mRecRu}.`,
        tipEn: isRoutineM
          ? `💡 Mode tip: currently on ${curEn} — use Helium · Medium/High for grade M.`
          : `💡 Mode tip: currently on ${curEn} — use ${mRecEn} for grade M.`,
      };
    }
    return {
      match: 'optimal',
      currentDisplayRu: cur,
      currentDisplayEn: curEn,
      recommendedRu: mRecRu,
      recommendedEn: mRecEn,
      tipRu: '',
      tipEn: '',
    };
  }

  // 4. Мелкая быстрая правка (S)
  if (
    modelProfile.isCarbon ||
    modelProfile.isNeon ||
    isClaudeOpus ||
    isClaudeSonnet ||
    (lvl === 'xhigh' && isFastGemini4) ||
    (isStrongOrchBase && (lvl === 'high' || lvl === 'xhigh' || modelProfile.plannerTier === 'carbon'))
  ) {
    return {
      match: 'overprovisioned',
      currentDisplayRu: cur,
      currentDisplayEn: curEn,
      recommendedRu: 'Helium · Средний',
      recommendedEn: 'Helium · Medium',
      tipRu: `💡 Совет по квоте: выбран ${cur} — на мелких правках S мгновенно и экономно работает Helium · Средний.`,
      tipEn: `💡 Quota tip: currently on ${curEn} — Helium · Medium handles small S fixes rapidly with minimal quota.`,
    };
  }

  return {
    match: 'optimal',
    currentDisplayRu: cur,
    currentDisplayEn: curEn,
    recommendedRu: 'Helium · Средний',
    recommendedEn: 'Helium · Medium',
    tipRu: '',
    tipEn: '',
  };
}

/**
 * Формирует компактный паспорт текущей выбранной модели для промпт-инъекции PreInvocation,
 * чтобы ИИ-Автопилот точно знал текущий селектор окна и нюансы Hydrogen / Orchestrator.
 * @param {ReturnType<typeof normalizeModelProfile>|null} [modelProfile=null]
 * @param {'en'|'ru'} [lang='ru']
 * @returns {string}
 */
export function formatSelectorSnapshotForPrompt(modelProfile = null, lang = 'ru') {
  if (!modelProfile || modelProfile.tier === 'unknown') return '';
  const isEn = String(lang || '').trim().toLowerCase() === 'en';
  const disp = isEn
    ? (modelProfile.displayEn || modelProfile.shortLabel || modelProfile.label)
    : (modelProfile.displayRu || modelProfile.shortLabel || modelProfile.label);
  if (!modelProfile.isOrchestrator && modelProfile.tier !== 'flash_lite' && !modelProfile.thinkingLevel) {
    return isEn ? `[Active Selector: ${disp} · Auto]` : `[Active Selector: ${disp} · Авто]`;
  }
  return `[Active Selector: ${disp}]`;
}
