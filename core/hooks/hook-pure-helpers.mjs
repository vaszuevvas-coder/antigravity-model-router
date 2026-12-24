/**
 * @file hook-pure-helpers.mjs
 * @description Lightweight synchronous hook helpers and pure validators re-exported by core/hook-runner.mjs.
 */

import { createHash } from 'node:crypto';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, isAbsolute, join, relative, resolve } from 'node:path';
import { safeReadJsonSync, updateJsonAtomicSync } from '../safe-json.mjs';
import { pruneObjectMapByTimestamp } from '../cache-dir.mjs';
import {
  MAX_TURN_ENTRIES,
  MAX_WORKFLOW_LEASE_TTL_MS,
  MODEL_SWITCH_PAUSE_REPLY_RE,
  PLUGIN_ROOT,
  SAFE_WAVE_LEASE_TOKEN_RE,
  TURN_ENTRY_TTL_MS,
  applyHookProfileOverrides,
  extractWorkspacePath,
  getCacheDir,
  getPostInvocationGuardFile,
  getWorkflowWaveLeaseFile,
  hookDeps,
  isPidAlive,
  resolveToolFilePath,
  resolveUserLanguage,
} from './hook-context.mjs';

export function buildStaticSessionStartHeader(state = {}) {
  const isEn = resolveUserLanguage(state) === 'en';
  const lines = [
    isEn
      ? '# The Tunnel v4.14.0 (EN-Internal / EN-Chat)'
      : '# The Tunnel v4.14.0 (EN-Internal / RU-Chat)',
    isEn
      ? '- User replies/UI/Role/toolSummary: 100% English.'
      : '- User replies/UI/Role/toolSummary: 100% Russian.',
    '- Internal thinking (unthrottled compact EN), subagent prompts/replies (<=6L), code comments: compact English.',
    '- Edits: use edit_file / diff-patcher; never full-overwrite >50L files.',
    '- Chat Callouts: follow rules/AGENTS.md GFM alert contract (compact 2–3L, max 1 at reply end, silent on trivial Q/S).',
  ];
  const lean = typeof state?.leanMode === 'string' ? state.leanMode.trim().toLowerCase() : 'full';
  if (lean && lean !== 'off') {
    if (lean === 'lite') {
      lines.push('- Lean Senior (lite): prefer existing repo helpers -> stdlib -> native platform before writing new helpers.');
    } else {
      const ultraExtra = lean === 'ultra' ? ' Push back on speculative scope before building.' : '';
      lines.push(
        `- Lean Senior (${lean}): Ladder of Laziness: (1) Need to exist? (2) Already in repo? (3) Stdlib/platform? (4) Installed dep? (5) One readable line? (6) Minimum complete diff + 1 test on new branch/loop/parser/security. Mark deliberate deferrals with \`// shortcut: <ceiling>, <when to upgrade>\`; NEVER cut trust-boundary validation, security, or a11y.${ultraExtra}`
      );
    }
  }
  const terse = typeof state?.terseMode === 'string' ? state.terseMode.trim().toLowerCase() : 'off';
  if (terse === 'caveman' || terse === 'ultracave') {
    const cap = terse === 'ultracave' ? 12 : 20;
    lines.push(
      `- Controlled Brevity (${terse} · ASD-STE100): answer-first (\`[target] [action] [reason]\`, <=${cap} words/sentence, zero filler); keep code, paths, negations, numbers, and security warnings 100% exact.`
    );
  }
  const autoSpec = typeof state?.autoSpecMode === 'string' ? state.autoSpecMode.trim().toLowerCase() : 'auto';
  const autoSpecOutput = state?.autoSpecOutput === 'chat' ? 'chat' : 'thinking';
  if (autoSpec === 'auto' || autoSpec === 'always') {
    const scopeLabel = autoSpec === 'always' ? 'all coding tasks' : 'M/L/XL & Deep tasks';
    if (autoSpecOutput === 'chat') {
      lines.push(
        `- Internal Spec-First (${autoSpec} · chat): on ${scopeLabel}, scout target slices first and output a compact detailed execution prompt in chat (FILES+LINES | SYMBOLS & CONTRACTS | BLAST RADIUS | EDGE CASES | VERIFY) before planning or editing.`
      );
    } else {
      lines.push(
        `- Internal Spec-First (${autoSpec}): on ${scopeLabel}, scout target slices first and silently compile an internal execution prompt in <thinking> (FILES+LINES | CONTRACTS | BLAST RADIUS | EDGE CASES | VERIFY) before planning or editing.`
      );
    }
  }
  return lines;
}


export function resolvePostInvocationTurnKey(payload = {}, convoKey = 'default') {
  const explicit = payload?.turnId ?? payload?.turnHash ?? payload?.invocationId;
  if (explicit !== undefined && explicit !== null && String(explicit).trim()) {
    return String(explicit).trim().slice(0, 80);
  }
  try {
    const turnFile = join(getCacheDir(), 'pre-invocation-turn.json');
    if (existsSync(turnFile)) {
      const cached = safeReadJsonSync(turnFile, () => null, { selfHeal: false });
      const entry = cached?.turns && Object.hasOwn(cached.turns, convoKey) ? cached.turns[convoKey] : null;
      if (entry?.hash) return String(entry.hash).slice(0, 80);
    }
  } catch {}
  return 'default';
}

export function normalizeTrackedPath(filePath = '') {
  const raw = String(filePath || '').trim();
  if (!raw) return '';
  const posix = raw.replace(/\\/g, '/');
  return process.platform === 'win32' ? posix.toLowerCase() : posix;
}

/**
 * Records or clears unresolved local verification errors (LSP / Shadow Guard / syntax)
 * for the current conversation turn so synchronous PostInvocation can decide in <20ms.
 */
export function recordTurnCriticalCheck(opts = {}) {
  const {
    conversationId = 'default',
    turnKey = '',
    workspaceRoot = '',
    filePath = '',
    source = 'lsp',
    summary = '',
    ok = false,
  } = opts && typeof opts === 'object' ? opts : {};
  const convoKey = String(conversationId || 'default');
  const normFile = normalizeTrackedPath(filePath);
  const fileBase = filePath ? basename(String(filePath)) : '';
  const activeTurn = String(turnKey || '').trim() || 'default';
  const now = Date.now();
  try {
    updateJsonAtomicSync(
      getPostInvocationGuardFile(),
      () => ({ conversations: {} }),
      (cur) => {
        const conversations = pruneObjectMapByTimestamp(
          cur?.conversations && typeof cur.conversations === 'object' ? cur.conversations : {},
          { maxEntries: 48, maxAgeMs: TURN_ENTRY_TTL_MS, now }
        );
        const existing = Object.hasOwn(conversations, convoKey) && conversations[convoKey] && typeof conversations[convoKey] === 'object'
          ? conversations[convoKey]
          : {};
        const sameTurn = existing.turnKey === activeTurn;
        const editedFiles = sameTurn && Array.isArray(existing.editedFiles) ? [...existing.editedFiles] : [];
        if (normFile && !editedFiles.includes(normFile)) {
          editedFiles.push(normFile);
          if (editedFiles.length > 32) editedFiles.shift();
        }
        const hasDir = (p) => typeof p === 'string' && /[\\/]/.test(p);
        const matchesTrackedFile = (err) => {
          if (!err) return false;
          if (normFile && err.filePath === normFile) return true;
          const errHasDir = hasDir(err.filePath);
          const targetHasDir = hasDir(normFile);
          return (!errHasDir || !targetHasDir) && Boolean(fileBase) && err.file === fileBase;
        };
        let criticalErrors = sameTurn && Array.isArray(existing.criticalErrors) ? [...existing.criticalErrors] : [];
        if (ok) {
          criticalErrors = criticalErrors.filter((err) => {
            if (!err) return false;
            const sameFile = matchesTrackedFile(err);
            if (!sameFile) return true;
            if (source && source !== 'all' && err.source !== source) return true;
            return false;
          });
        } else if (normFile || summary) {
          const cleanSource = String(source || 'lsp').trim() || 'lsp';
          const cleanSummary = String(summary || 'Verification error').replace(/\s+/g, ' ').trim().slice(0, 180);
          const idx = criticalErrors.findIndex(
            (e) => e && e.source === cleanSource && matchesTrackedFile(e)
          );
          const entry = {
            file: fileBase || normFile || 'file',
            filePath: normFile,
            source: cleanSource,
            summary: cleanSummary,
            ts: now,
          };
          if (idx >= 0) criticalErrors[idx] = entry;
          else criticalErrors.push(entry);
          if (criticalErrors.length > 8) criticalErrors = criticalErrors.slice(-8);
        }

        const prevCounts = existing.forceContinueByTurn && typeof existing.forceContinueByTurn === 'object'
          ? existing.forceContinueByTurn
          : {};
        const countEntries = Object.entries(prevCounts).slice(-8);
        const forceContinueByTurn = Object.fromEntries(countEntries);

        conversations[convoKey] = {
          turnKey: activeTurn,
          workspaceRoot: workspaceRoot ? String(workspaceRoot) : String(existing.workspaceRoot || ''),
          ts: now,
          editedFiles,
          criticalErrors,
          forceContinueByTurn,
        };
        return { conversations };
      },
      { maxWaitMs: 600, staleLockMs: 2500 }
    );
  } catch {}
}


export function resolveFileInEditedList(issueFile = '', editedFiles = []) {
  const normIssue = normalizeTrackedPath(issueFile);
  if (!normIssue) return false;
  const issueBase = basename(normIssue);
  return editedFiles.some((ef) => ef === normIssue || ef.endsWith(`/${normIssue}`) || basename(ef) === issueBase);
}

export function resolvePostInvocationIsolationKey(conversationId = 'default', workspaceRoot = '') {
  if (hookDeps.swarmController?.resolveSwarmIsolationKey) {
    return hookDeps.swarmController.resolveSwarmIsolationKey({ conversationId, workspaceRoot });
  }
  const rawConvo = String(conversationId || 'default').replace(/[^a-zA-Z0-9_-]/g, '_').slice(0, 48) || 'default';
  if (!workspaceRoot || typeof workspaceRoot !== 'string') {
    return rawConvo;
  }
  const slash = workspaceRoot.replace(/\\/g, '/').trim();
  const normWs = (slash.length > 1 ? slash.replace(/\/+$/, '') : slash).toLowerCase();
  const wsHash = createHash('sha1').update(normWs).digest('hex').slice(0, 8);
  return `${rawConvo}__${wsHash}`;
}

export function isSwarmWorkerForPostInvocation(payload = {}, rawConvoKey = '', isoConvoKey = '') {
  if (payload?.swarmRole === 'swarm_worker' || payload?.isSwarmWorker === true) return true;
  try {
    const rolesFile = join(getCacheDir(), 'swarm-roles.json');
    if (!existsSync(rolesFile)) return false;
    const rolesData = safeReadJsonSync(rolesFile, () => null, { selfHeal: false });
    if (!rolesData || typeof rolesData !== 'object') return false;
    for (const mapCand of [rolesData.roles, rolesData.conversations]) {
      if (!mapCand || typeof mapCand !== 'object' || Array.isArray(mapCand)) continue;
      for (const k of [isoConvoKey, rawConvoKey]) {
        if (!k || !Object.hasOwn(mapCand, k)) continue;
        const entry = mapCand[k];
        if (entry?.role !== 'swarm_worker') continue;
        const rawTs = entry.updatedAt !== undefined && entry.updatedAt !== null ? entry.updatedAt : entry.ts;
        if (rawTs === undefined || rawTs === null) {
          return true;
        }
        const ts = typeof rawTs === 'number'
          ? rawTs
          : (Number.isFinite(Number(rawTs)) && String(rawTs).trim() !== ''
              ? Number(rawTs)
              : Date.parse(String(rawTs)));
        if (Number.isFinite(ts)) {
          const age = Date.now() - ts;
          if (age >= -60_000 && age <= 12 * 60 * 60 * 1000) {
            return true;
          }
        }
      }
    }
  } catch {}
  return false;
}

/**
 * Lightweight synchronous PostInvocation guard (<20ms, <=1 force_continue per conversationId + turn).
 * Fires only when the current turn edited files and has an unresolved critical LSP / Shadow Guard / syntax error.
 */
export function handlePostInvocation(payload = {}, rawState = {}) {
  if (payload?.continuationActive === true) return {};
  if (rawState?.postInvocationGuard === false) return {};
  const termReason = String(payload?.terminationReason || '').trim();
  if (termReason && /^(?:CANCEL|ABORT|ERROR)/i.test(termReason)) return {};

  const rawConvoKey = String(payload?.conversationId || 'default');
  const wsPath = extractWorkspacePath(payload, '');
  const isoConvoKey = wsPath ? resolvePostInvocationIsolationKey(rawConvoKey, wsPath) : rawConvoKey;
  if (isSwarmWorkerForPostInvocation(payload, rawConvoKey, isoConvoKey)) {
    return {};
  }

  const guardFile = getPostInvocationGuardFile();
  if (!existsSync(guardFile)) return {};

  const guardData = safeReadJsonSync(guardFile, () => null, { selfHeal: false });
  const convMap = guardData?.conversations;
  if (!convMap || typeof convMap !== 'object') return {};

  let effectiveConvoKey = '';
  let rec = null;
  if (Object.hasOwn(convMap, isoConvoKey) && convMap[isoConvoKey]) {
    effectiveConvoKey = isoConvoKey;
    rec = convMap[isoConvoKey];
  } else if (Object.hasOwn(convMap, rawConvoKey) && convMap[rawConvoKey]) {
    effectiveConvoKey = rawConvoKey;
    rec = convMap[rawConvoKey];
  }
  if (!rec || !Array.isArray(rec.editedFiles) || rec.editedFiles.length === 0) {
    return {};
  }

  const hasExplicitTurn =
    (payload?.turnId !== undefined && payload?.turnId !== null && String(payload.turnId).trim() !== '') ||
    (payload?.turnHash !== undefined && payload?.turnHash !== null && String(payload.turnHash).trim() !== '') ||
    (payload?.invocationId !== undefined && payload?.invocationId !== null && String(payload.invocationId).trim() !== '');
  const turnKey = hasExplicitTurn
    ? resolvePostInvocationTurnKey(payload, effectiveConvoKey)
    : (rec.turnKey || resolvePostInvocationTurnKey(payload, effectiveConvoKey));

  if (hasExplicitTurn && rec.turnKey && rec.turnKey !== turnKey) {
    return {};
  }
  if (!hasExplicitTurn && rec.turnKey) {
    try {
      const turnFile = join(getCacheDir(), 'pre-invocation-turn.json');
      if (existsSync(turnFile)) {
        const cached = safeReadJsonSync(turnFile, () => null, { selfHeal: false });
        const preEntry = (cached?.turns && (cached.turns[effectiveConvoKey] || cached.turns[rawConvoKey])) || null;
        if (preEntry?.hash && preEntry.hash !== rec.turnKey && preEntry.ts && rec.ts && preEntry.ts > rec.ts) {
          return {};
        }
      }
    } catch {}
  }

  const alreadyFired = Number(rec.forceContinueByTurn?.[turnKey] || 0);
  if (alreadyFired >= 1) {
    return {};
  }

  let activeErr = rec.turnKey === turnKey && Array.isArray(rec.criticalErrors) && rec.criticalErrors.length > 0
    ? rec.criticalErrors[0]
    : null;

  if (!activeErr && rec.turnKey === turnKey && rec.workspaceRoot) {
    try {
      const healthFile = join(getCacheDir(), 'sentinel-health.json');
      if (existsSync(healthFile)) {
        const healthDoc = safeReadJsonSync(healthFile, () => null, { selfHeal: false });
        const absWs = resolve(rec.workspaceRoot);
        const wsKey = process.platform === 'win32' ? absWs.toLowerCase() : absWs;
        const wsHealth = healthDoc?.workspaces && Object.hasOwn(healthDoc.workspaces, wsKey)
          ? healthDoc.workspaces[wsKey]
          : null;
        if (wsHealth && wsHealth.status === 'error' && Number(wsHealth.errorCount) > 0 && Array.isArray(wsHealth.issues)) {
          const runTs = wsHealth.lastRunAt ? Date.parse(wsHealth.lastRunAt) : 0;
          const isFresh = !runTs || !rec.ts || runTs >= rec.ts - 5000;
          if (isFresh) {
            const matched = wsHealth.issues.find(
              (iss) => iss && iss.severity === 'error' && resolveFileInEditedList(iss.file || '', rec.editedFiles)
            );
            if (matched) {
              activeErr = {
                file: basename(String(matched.file || 'file')),
                source: 'shadow_guard',
                summary: String(matched.detail || matched.type || 'Shadow Guard error').replace(/\s+/g, ' ').trim().slice(0, 180),
              };
            }
          }
        }
      }
    } catch {}
  }

  if (!activeErr) {
    return {};
  }

  let allowedToFire = false;
  try {
    updateJsonAtomicSync(
      guardFile,
      () => ({ conversations: {} }),
      (cur) => {
        const conversations = cur?.conversations && typeof cur.conversations === 'object' ? { ...cur.conversations } : {};
        const curRec = Object.hasOwn(conversations, effectiveConvoKey) && conversations[effectiveConvoKey] ? { ...conversations[effectiveConvoKey] } : null;
        if (!curRec) return { conversations };
        const counts = curRec.forceContinueByTurn && typeof curRec.forceContinueByTurn === 'object'
          ? { ...curRec.forceContinueByTurn }
          : {};
        if (Number(counts[turnKey] || 0) >= 1) {
          return { conversations };
        }
        counts[turnKey] = Number(counts[turnKey] || 0) + 1;
        curRec.forceContinueByTurn = counts;
        conversations[effectiveConvoKey] = curRec;
        allowedToFire = true;
        return { conversations };
      },
      { maxWaitMs: 400, staleLockMs: 2500 }
    );
  } catch {
    return {};
  }

  if (!allowedToFire) {
    return {};
  }

  const isEn = resolveUserLanguage(rawState) === 'en';
  const errFile = String(activeErr.file || 'file');
  const errSrc = String(activeErr.source || 'lsp');
  const errSum = String(activeErr.summary || '').trim();
  return {
    terminationBehavior: 'force_continue',
    systemMessage: isEn
      ? `🛡️ [PostInvocation Guard] Unresolved critical ${errSrc} error in ${errFile}: ${errSum}. Fix before completing.`
      : `🛡️ [PostInvocation Guard] Незакрытая критическая ошибка (${errSrc}) в ${errFile}: ${errSum}. Исправьте перед завершением.`,
  };
}


const LOCAL_SCOUT_REFACTOR_RE = /\b(?:refactor|rename|migrate|contract|signature|interface|symbol|extract|split|decouple)\b|(?:рефактор|переимен|миграц|контракт|сигнатур|интерфейс|вынеси|раздели)/i;
const LOCAL_SCOUT_DEBUG_RE = /\b(?:debug|fix|bug|error|fail|crash|regress|bisect|trace|flaky|broken)\b|(?:отлад|почин|исправ|баг|ошибк|упал|краш|регресс|бисект|падает|сломал)/i;

/**
 * Builds a single-line context-aware One-Shot Local Scout directive for M/L/XL tasks
 * so the cloud model leverages lazy RAM/CPU/LSP tools without bloating static rules or S-grade turns.
 * @param {{ grade?: string, intent?: string, prompt?: string, ramCacheEnabled?: boolean, isReadOnly?: boolean }} [params={}]
 * @returns {string}
 */
export function buildLocalScoutDirective({
  grade = 'M',
  intent = '',
  prompt = '',
  ramCacheEnabled = true,
  isReadOnly = false,
} = {}) {
  if (!ramCacheEnabled || isReadOnly) return '';
  const normGrade = String(grade || '').trim().toUpperCase();
  if (!normGrade || normGrade === 'S') return '';

  const text = `${String(intent || '')} ${String(prompt || '')}`.trim();
  if (LOCAL_SCOUT_REFACTOR_RE.test(text)) {
    return '🧭 [Local Scout] Chain search+slice into 1 ram_batch_query + use lsp_references/lsp_diagnostics before symbol refactors.';
  }
  if (LOCAL_SCOUT_DEBUG_RE.test(text)) {
    return '🧭 [Local Scout] Use ram_graph_query(mode="affected"), git_bisect_auto for regressions, or ram_ccr_retrieve for masked logs.';
  }
  return '🧭 [Local Scout] Batch multi-file recon into 1 ram_batch_query (search->slice->graph) & check ram_graph_query before serial reads.';
}


/**
 * Формирует cache-aligned инъекцию инструкций и метаданных.
 * @param {object} params Параметры сборки инъекции.
 * @param {boolean} [params.isSessionStart=false] Событие SessionStart или PreInvocation.
 * @param {string} [params.repoMapMarkdown] Markdown карта репозитория.
 * @param {string} [params.pitfallsMarkdown] Markdown реестр предостережений.
 * @param {object} [params.pruningResult] Результат прунинга инструментов.
 * @param {object} [params.cascadeAlert] Активный алерт синтаксиса для эскалации.
 * @param {string} [params.blastRadiusHint] Предостережение об импортах (Blast Radius).
 * @param {string} [params.circuitAlert] Сигнал аварийного отключения Circuit Breaker.
 * @param {string} [params.compactionNotice] Уведомление об эпохе сжатия контекста.
 * @param {string} [params.thinkingBudgetHint] Рекомендованный бюджет мышления.
 * @param {string} [params.goldContextHint] Нарезка релевантного кода (Zero-Turn Gold Context).
 * @param {string} [params.bayesianHint] Рекомендация Байесовского маршрутизатора доверия.
 * @param {object} [params.state] Текущее состояние роутера.
 * @returns {object} Структура { injectSteps: [...] } или {}.
 */
export const SESSION_START_MAX_CHARS = 18000;

export function splitPassportFromHandoff(handoffText = '') {
  const clean = String(handoffText || '').replace(/\r\n/g, '\n').trim();
  if (!clean) return { passportBlock: '', dynamicHandoffBlock: '' };
  const lines = clean.split('\n');
  const passportLines = [];
  const otherLines = [];
  for (const line of lines) {
    if (/^\s*-\s*Project Passport:/i.test(line)) {
      passportLines.push(line);
    } else {
      otherLines.push(line);
    }
  }
  if (passportLines.length === 0) {
    return { passportBlock: '', dynamicHandoffBlock: clean };
  }
  const hasDynamicContent = otherLines.some((l) => {
    const t = l.trim();
    return t && !/^##\s*(?:Auto-Handoff|Project Passport)/i.test(t) && !/^Resume seamlessly/i.test(t);
  });
  const passportBlock = `## Project Passport:\n${passportLines.join('\n')}`;
  const dynamicHandoffBlock = hasDynamicContent ? otherLines.join('\n').trim() : '';
  return { passportBlock, dynamicHandoffBlock };
}

export function buildContextFillFooterHint({
  fillPercent = 0,
  tokensInEpoch = 0,
  thresholdTokens = 0,
  kvStatus = '',
  kvRemainingSec = 0,
  lang = 'ru',
  minPercent = 50,
} = {}) {
  const pct = Math.max(0, Math.min(100, Math.round(Number(fillPercent) || 0)));
  if (pct < minPercent) return '';
  const fmtK = (n) => {
    const v = Math.max(0, Number(n) || 0);
    return v >= 1000 ? `${Math.round(v / 1000)}K` : `${Math.round(v)}`;
  };
  const totalSlots = 10;
  const filledSlots = Math.max(0, Math.min(totalSlots, Math.round((pct / 100) * totalSlots)));
  const bar = '▰'.repeat(filledSlots) + '▱'.repeat(totalSlots - filledSlots);
  const isRu = lang !== 'en';
  const ratio = thresholdTokens > 0 ? `${fmtK(tokensInEpoch)}/${fmtK(thresholdTokens)} (${pct}%)` : `${pct}%`;
  const kvLabels = isRu
    ? { warm: 'KV тёплый', cooling: 'KV остывает', cold: 'KV холодный' }
    : { warm: 'KV warm', cooling: 'KV cooling', cold: 'KV cold' };
  const safeRem = Math.max(0, Math.round(Number(kvRemainingSec) || 0));
  const kvText = kvLabels[kvStatus]
    ? ` · ${kvLabels[kvStatus]}${safeRem > 0 && kvStatus !== 'cold' ? ` (${safeRem}${isRu ? 'с' : 's'})` : ''}`
    : '';
  const line = isRu
    ? `> Контекст: ${ratio} · ${bar}${kvText}`
    : `> Context: ${ratio} · ${bar}${kvText}`;
  return `[Context Footer >=${minPercent}%] End your final reply with this exact single line (no extra tool calls):\n${line}`;
}

export function buildCacheAlignedInjection(opts = {}) {
  const {
    isSessionStart = false,
    repoMapMarkdown = '',
    repoMapMaxChars = 4000,
    maxTotalChars = SESSION_START_MAX_CHARS,
    pitfallsMarkdown = '',
    handoffMarkdown = '',
    pruningResult = null,
    cascadeAlert = null,
    blastRadiusHint = '',
    circuitAlert = '',
    compactionNotice = '',
    thinkingBudgetHint = '',
    goldContextHint = '',
    bayesianHint = '',
    modelProfile = null,
    state = {},
  } = opts && typeof opts === 'object' ? opts : {};
  // 1. Статический блок начала сессии: фиксируется один раз, формируя префикс KV-кэша модели (>4096 tok для Gemini 4 Implicit Cache -95%)
  // Приоритет секций при жёстком потолке символов: правила -> паспорт -> pitfalls -> свежий handoff -> repoMap
  if (isSessionStart) {
    const totalCeiling = Math.max(1200, Number(maxTotalChars) || SESSION_START_MAX_CHARS);
    const staticBlocks = buildStaticSessionStartHeader(state);
    let currentLen = staticBlocks.join('\n').length;

    const appendBoundedSection = (sectionText, minUsefulChars = 120) => {
      const clean = String(sectionText || '').replace(/\r\n/g, '\n').trim();
      if (!clean) return;
      const sepLen = 2; // "\n\n"
      const remaining = totalCeiling - currentLen - sepLen;
      if (remaining < minUsefulChars) return;
      if (clean.length <= remaining) {
        staticBlocks.push('', clean);
        currentLen += sepLen + clean.length;
      } else {
        const suffix = '\n*(truncated to fit SessionStart budget)*';
        const sliceCap = Math.max(40, remaining - suffix.length);
        const clipped = clean.slice(0, sliceCap).trimEnd() + suffix;
        staticBlocks.push('', clipped);
        currentLen += sepLen + clipped.length;
      }
    };

    const { passportBlock, dynamicHandoffBlock } =
      state.sessionHandoff !== false && typeof handoffMarkdown === 'string'
        ? splitPassportFromHandoff(handoffMarkdown)
        : { passportBlock: '', dynamicHandoffBlock: '' };

    // Priority 2: Permanent Project Passport
    if (passportBlock) {
      appendBoundedSection(passportBlock, 80);
    }

    // Priority 3: Active Pitfalls
    if (state.pitfallLedger !== false && pitfallsMarkdown && typeof pitfallsMarkdown === 'string') {
      appendBoundedSection(pitfallsMarkdown, 100);
    }

    // Priority 4: Fresh dynamic Handoff
    if (dynamicHandoffBlock) {
      appendBoundedSection(dynamicHandoffBlock, 100);
    }

    // Priority 5: Repo Map (trimmed to fit remaining SessionStart budget)
    if (state.repoMap !== false && repoMapMarkdown && typeof repoMapMarkdown === 'string') {
      const cleanMap = repoMapMarkdown.replace(/\r\n/g, '\n').trim();
      let capChars = Math.max(2000, Number(repoMapMaxChars) || 4000);
      const staticPrefixChars = currentLen;
      if (
        modelProfile?.isGemini4 &&
        !modelProfile?.isFlash &&
        staticPrefixChars + Math.min(cleanMap.length, capChars) < 14500 &&
        cleanMap.length > capChars
      ) {
        capChars = Math.max(capChars, 15000);
      }
      const headerStr = '## Repo Map:\n';
      const truncNotice = '\n\n*(RepoMap truncated)*';
      const remainingForMap = totalCeiling - currentLen - 2 - headerStr.length;
      if (cleanMap.length > 0 && remainingForMap >= 160) {
        const effectiveMapCap = Math.min(capChars, remainingForMap);
        let trimmedMap;
        if (cleanMap.length <= effectiveMapCap) {
          trimmedMap = cleanMap;
        } else {
          const notice = `\n\n*(RepoMap truncated to ${effectiveMapCap} chars)*`;
          const allowedBody = Math.max(80, Math.min(effectiveMapCap, remainingForMap - notice.length));
          trimmedMap = cleanMap.slice(0, allowedBody) + (allowedBody < effectiveMapCap ? truncNotice : notice);
        }
        staticBlocks.push('', '## Repo Map:', trimmedMap);
        currentLen = staticBlocks.join('\n').length;
      }
    }

    let finalMessage = staticBlocks.join('\n');
    if (finalMessage.length > totalCeiling) {
      finalMessage = finalMessage.slice(0, totalCeiling);
    }

    return {
      injectSteps: [
        {
          systemMessage: {
            systemMessage: finalMessage,
          },
        },
      ],
    };
  }

  // 2. Динамический блок шага инвокации (PreInvocation): Inverted Evidence Pyramid для Gemini 4 Carbon.
  // Слой А (СВЕРХУ): Сырые факты, дайджест эпохи, срезы кода (Gold Context), граф связей (Blast Radius) и телеметрия.
  // Слой Б (ВНИЗУ, вплотную к точке входа в thinking): Аварийные сигналы, якорь верификации и целевая директива автопилота.
  const dynamicLines = [];

  // --- Слой А: Доказательная база и контекст кода (Evidence First) ---
  if (compactionNotice && typeof compactionNotice === 'string' && compactionNotice.trim()) {
    dynamicLines.push(compactionNotice.trim());
  }

  if (goldContextHint && typeof goldContextHint === 'string' && goldContextHint.trim()) {
    dynamicLines.push(goldContextHint.trim());
  }

  if (blastRadiusHint && typeof blastRadiusHint === 'string' && blastRadiusHint.trim()) {
    dynamicLines.push(blastRadiusHint.trim());
  }

  if (bayesianHint && typeof bayesianHint === 'string' && bayesianHint.trim()) {
    dynamicLines.push(bayesianHint.trim());
  }

  if (pruningResult && pruningResult.allowedHint) {
    dynamicLines.push(pruningResult.allowedHint);
  }

  // --- Слой Б: Критические стоп-сигналы, якорь верификации и целевая директива (Directive Last) ---
  if (circuitAlert && typeof circuitAlert === 'string' && circuitAlert.trim()) {
    dynamicLines.push(circuitAlert.trim());
  }

  if (cascadeAlert) {
    const escLabel = modelProfile?.isOrchestrator ? 'Cascade->Planner' : 'Cascade->Pro';
    const escAction = modelProfile?.isOrchestrator
      ? 'Fix directly on Helium/Hydrogen if trivial, or hand back to Orchestrator planner if contract/plan needs revision.'
      : 'Fix or escalate to Model:"pro".';
    if (typeof cascadeAlert === 'string' && cascadeAlert.trim()) {
      dynamicLines.push(`⚠️ [${escLabel}] ${cascadeAlert.trim()}`);
    } else if (typeof cascadeAlert === 'object' && cascadeAlert.filePath) {
      dynamicLines.push(
        `⚠️ [${escLabel}] Syntax/test error in \`${cascadeAlert.filePath}\` (${cascadeAlert.checker || 'syntax'}): ${cascadeAlert.error}. ${escAction}`
      );
    }
    if (state.diffOnly !== false) {
      dynamicLines.push('⚓ [Diff-Only] Use edit_file / diff-patcher (>50L); never full-overwrite.');
    }
  }

  // Целевая директива мышления и автопилота — строго последней строкой перед фазой thinking
  if (thinkingBudgetHint && typeof thinkingBudgetHint === 'string' && thinkingBudgetHint.trim()) {
    dynamicLines.push(thinkingBudgetHint.trim());
  }

  if (dynamicLines.length === 0) {
    return {};
  }

  return {
    injectSteps: [
      {
        ephemeralMessage: dynamicLines.join('\n'),
      },
    ],
  };
}

const DOMAIN_LABELS_RU = {
  algo_refactor: 'код и рефакторинг',
  ui_browser: 'UI и фронтенд',
  backend_db: 'бэкенд и БД',
  devops: 'инфра и CLI',
  docs: 'документация',
  general: 'общий профиль',
};

const DOMAIN_LABELS_EN = {
  algo_refactor: 'code & refactoring',
  ui_browser: 'UI & frontend',
  backend_db: 'backend & DB',
  devops: 'infra & CLI',
  docs: 'documentation',
  general: 'general profile',
};

/**
 * Собирает нуль-токенную карточку режима через metadata.user_markdown (Antigravity 2.0):
 * строка отображается пользователю в интерфейсе чата и не расходует контекст модели.
 * @param {object} [params]
 * @returns {object|null}
 */
export function buildZeroTokenUserBadgeStep(rawOpts = {}) {
  const {
    grade = 'M',
    modelProfile = null,
    pruningResult = null,
    state = {},
    isPreReadEstimate = false,
  } = rawOpts && typeof rawOpts === 'object' ? rawOpts : {};
  if (state?.showBadge === false) return null;
  const isEn = resolveUserLanguage(state) === 'en';
  const cleanGrade = String(grade || 'M').toUpperCase();
  const strat = state?.strategy || state?.routingMode || '';
  const subSuffix = state?.subscriptionTier === 'ultra' ? ' · Ultra' : '';
  const modeLabel = isEn
    ? (strat === 'pro_architect' || strat === 'performance'
        ? `Pro Architect${subSuffix}`
        : strat === 'flash_dispatcher' || strat === 'economy'
          ? `Flash Dispatcher${subSuffix}`
          : `Autopilot v4.14.0${subSuffix}`)
    : (strat === 'pro_architect' || strat === 'performance'
        ? `Pro-Архитектор${subSuffix}`
        : strat === 'flash_dispatcher' || strat === 'economy'
          ? `Flash-Диспетчер${subSuffix}`
          : `Автопилот v4.14.0${subSuffix}`);
  const executor = isEn
    ? (modelProfile?.displayEn || modelProfile?.shortLabel || modelProfile?.displayRu || modelProfile?.displayNameRu || 'Current executor')
    : (modelProfile?.displayRu || modelProfile?.displayNameRu || modelProfile?.shortLabel || 'Текущий исполнитель');
  const domainKey = String(pruningResult?.domain || 'general').trim();
  const domainLabel = isEn
    ? (DOMAIN_LABELS_EN[domainKey] || domainKey)
    : (DOMAIN_LABELS_RU[domainKey] || domainKey);
  const gradeSegment = isEn
    ? (isPreReadEstimate
        ? `**Est. Scope:** ~${cleanGrade} (AI refines from code)`
        : `**Scope:** ${cleanGrade}`)
    : (isPreReadEstimate
        ? `**Пред-оценка:** ~${cleanGrade} (уточнит ИИ по коду)`
        : `**Сложность:** ${cleanGrade}`);
  const md = isEn
    ? `> 🎯 **Mode:** ${modeLabel} | ${gradeSegment} | **Executor:** ${executor} | **Profile:** ${domainLabel} · [The Tunnel](sidecar://antigravity-model-router/panel/)`
    : `> 🎯 **Режим:** ${modeLabel} | ${gradeSegment} | **Исполнитель:** ${executor} | **Профиль:** ${domainLabel} · [The Tunnel](sidecar://antigravity-model-router/panel/)`;
  return {
    systemMessage: {
      systemMessage: '',
      metadata: {
        user_markdown: md,
      },
    },
  };
}

const DRIFT_CHECK_FILES = [
  'plugin.json',
  'hooks.json',
  'rules/AGENTS.md',
  'core/hook-runner.mjs',
  'core/hooks/hook-context.mjs',
  'core/hooks/hook-pure-helpers.mjs',
  'core/hooks/session-lifecycle.mjs',
  'core/hooks/pre-invocation.mjs',
  'core/hooks/pre-tool.mjs',
  'core/hooks/post-tool.mjs',
  'core/tool-pruner.mjs',
  'core/auto-verifier.mjs',
  'core/task-progress.mjs',
  'core/progress/progress-core.mjs',
  'core/progress/progress-snapshot.mjs',
  'core/progress/progress-transitions.mjs',
  'core/ram-memory-mcp.mjs',
  'core/ram/ram-lazy-deps.mjs',
  'core/ram/ram-ipc-router.mjs',
  'core/ram/ram-mcp-tools.mjs',
  'sidecars/panel/server.mjs',
  'sidecars/panel/lib/panel-route-context.mjs',
  'sidecars/panel/routes/state-telemetry.mjs',
  'sidecars/panel/routes/checkpoints-guard.mjs',
  'sidecars/panel/routes/knowledge-skills.mjs',
  'sidecars/panel/routes/project-graph.mjs',
  'sidecars/panel/routes/gpu-hardware.mjs',
  'sidecars/panel/routes/composer-plugin-debug.mjs',
  'sidecars/panel/ui.html',
];

/**
 * Проверяет расхождение (drift) ключевых файлов между dev-репозиторием antigravity-model-router
 * и установленным плагином в ~/.gemini/config/plugins/antigravity-model-router.
 * @param {object} [params]
 * @param {string} [params.repoRoot]
 * @param {string} [params.installedRoot]
 * @returns {{ checked: boolean, hasDrift: boolean, driftedFiles: string[], repoRoot?: string, installedRoot?: string }}
 */
export function checkInstalledPluginDrift(rawOpts = {}) {
  const { repoRoot = '', installedRoot = '' } = rawOpts && typeof rawOpts === 'object' ? rawOpts : {};
  if (!repoRoot) {
    return { checked: false, hasDrift: false, driftedFiles: [] };
  }
  const resolvedRepo = resolve(String(repoRoot));
  const resolvedInstalled = installedRoot
    ? resolve(String(installedRoot))
    : join(homedir(), '.gemini', 'config', 'plugins', 'antigravity-model-router');

  const normRepo = process.platform === 'win32' ? resolvedRepo.toLowerCase() : resolvedRepo;
  const normInst = process.platform === 'win32' ? resolvedInstalled.toLowerCase() : resolvedInstalled;
  if (normRepo === normInst) {
    return { checked: false, hasDrift: false, driftedFiles: [] };
  }
  if (!existsSync(resolvedRepo) || !existsSync(resolvedInstalled)) {
    return { checked: false, hasDrift: false, driftedFiles: [] };
  }

  const looksLikeRouterRepo =
    basename(resolvedRepo).toLowerCase() === 'antigravity-model-router' ||
    (existsSync(join(resolvedRepo, 'hooks.json')) && existsSync(join(resolvedRepo, 'core', 'hook-runner.mjs')));
  if (!looksLikeRouterRepo) {
    return { checked: false, hasDrift: false, driftedFiles: [] };
  }

  const sha1File = (filePath) => {
    const normContent = readFileSync(filePath, 'utf8').replace(/\r\n/g, '\n');
    return createHash('sha1').update(normContent, 'utf8').digest('hex');
  };
  const driftedFiles = [];
  for (const rel of DRIFT_CHECK_FILES) {
    const repoFile = join(resolvedRepo, rel);
    const instFile = join(resolvedInstalled, rel);
    const hasRepo = existsSync(repoFile);
    const hasInst = existsSync(instFile);
    if (!hasRepo && !hasInst) continue;
    try {
      if (hasRepo !== hasInst || sha1File(repoFile) !== sha1File(instFile)) {
        driftedFiles.push(rel);
      }
    } catch {
      driftedFiles.push(rel);
    }
  }

  return {
    checked: true,
    hasDrift: driftedFiles.length > 0,
    driftedFiles,
    repoRoot: resolvedRepo,
    installedRoot: resolvedInstalled,
  };
}


export const STATIC_CLICHE_PATTERNS = [
  /запустить:\s*(?:архитектор\s*\+\s*быстрый\s+контур|быстрый\s+режим\s*\+\s*профильные\s+скиллы)/i,
  /запустить\s+в\s+связке\s+оркестратора\s*\(планировщик[^)]*\)\s*\+\s*профильные\s+скиллы\s*$/i,
  /^максимальная\s+мощность:\s*параллельн(?:ые\s+субагенты|ый\s+рой\s+воркеров)\s*\([^)]*\)\s*$/i,
  /^(?:быстрый\s+режим\s*\(одной\s+моделью\s+без\s+субагентов\)|точечный\s+пошаговый\s+режим\s*\(без\s+фоновых\s+субагентов\)|усиленный\s+режим:\s*глубокая\s+проверка\s+архитектором|запустить\s+параллельных\s+субагентов\s*\(teamwork\))\s*$/i,
];

/**
 * Detects legacy hardcoded boilerplate preset options in ask_question that lack task-specific files or trade-offs.
 * @param {string[]} [options=[]]
 * @param {string} [qText='']
 * @returns {boolean}
 */
export function isGenericBoilerplateAskOptions(options = [], qText = '') {
  if (!Array.isArray(options) || options.length < 2) return false;
  const combined = `${qText} ${options.join(' ')}`;
  if (/(?:витрин[аеыу]|референс|прототип[аы]\s+a\/b\/c|целевой\s+стиль|визуальн[а-яё]*\s+направлен|showroom|reference|a\/b\/c|target\s+style|visual\s+direction)/i.test(combined)) {
    return false;
  }

  let clicheHits = 0;
  for (const rawOpt of options) {
    const cleaned = String(rawOpt || '').replace(/^\(Recommended\)\s*/i, '').trim();
    if (!cleaned) continue;
    if (STATIC_CLICHE_PATTERNS.some((rx) => rx.test(cleaned))) {
      clicheHits += 1;
    }
  }
  if (clicheHits < 2) return false;

  const joinedOpts = options.join(' ');
  const hasConcreteContext =
    /\b[\w.-]+\.(?:m?js|cjs|tsx?|jsx?|html|css|json|py|md|sh|bat)\b/i.test(joinedOpts) ||
    /\b(?:ast-codemod|ddmin|stress-auditor|slicer|dry-run|read-only|sse|polling|cache|migration|compatibility|regression|contract)\b|(?:кэш|миграц|совместимост|регрессион|контракт)/i.test(joinedOpts) ||
    /`[^`]{2,}`/.test(joinedOpts);

  return !hasConcreteContext;
}


export function isExemptPreTaskGateEditTarget(filePath = '', wsPath = '', args = {}) {
  if (args && args.ArtifactMetadata) return true;
  if (!filePath || typeof filePath !== 'string') return true;
  const normPath = filePath.replace(/\\/g, '/');
  if (/(?:^|\/)(?:\.cache|\.system_generated)(?:\/|$)/i.test(normPath)) return true;
  if (/(?:^|\/)(?:\.gemini\/)?antigravity(?:-ide|-cli)?\/brain\//i.test(normPath)) return true;
  if (/^(?:\.\/)?scratch(?:\/|$)/i.test(normPath)) return true;
  if (wsPath && typeof wsPath === 'string') {
    try {
      const resolvedTarget = resolveToolFilePath(filePath, wsPath);
      const rel = relative(resolve(wsPath), resolve(resolvedTarget || filePath)).replace(/\\/g, '/');
      if (rel === 'scratch' || rel.startsWith('scratch/')) return true;
    } catch {}
  }
  return false;
}

export function normalizeComparePath(p = '') {
  const norm = resolve(String(p || '')).replace(/\\/g, '/').replace(/\/+$/, '');
  return process.platform === 'win32' ? norm.toLowerCase() : norm;
}

export function normalizeLeaseRelPath(raw = '') {
  const cleaned = String(raw || '').trim().replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
  if (!cleaned || cleaned === '.' || cleaned.startsWith('/') || cleaned.includes('\0')) return '';
  const parts = cleaned.split('/');
  if (parts.some((seg) => seg === '..' || seg === '')) return '';
  return cleaned;
}

/**
 * Validates an active file-backed workflow wave lease (PID + TTL + workspace + nonce token).
 * Fail-closed: returns null on missing, expired, dead-PID, or mismatched workspace/token leases.
 * @param {object} [params={}]
 * @returns {object|null}
 */
export function resolveActiveWorkflowWaveLease({
  wsPath = '',
  expectedToken = '',
  nowMs = Date.now(),
  pidCheck = isPidAlive,
} = {}) {
  const leaseFile = getWorkflowWaveLeaseFile();
  if (!existsSync(leaseFile)) return null;
  const raw = safeReadJsonSync(leaseFile, () => null, { selfHeal: false });
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;

  const token = typeof raw.token === 'string' ? raw.token.trim() : '';
  const leaseId = typeof raw.leaseId === 'string' ? raw.leaseId.trim() : '';
  if (!leaseId || !SAFE_WAVE_LEASE_TOKEN_RE.test(token)) return null;
  if (expectedToken && String(expectedToken).trim().toLowerCase() !== token.toLowerCase()) return null;

  const createdAt = Number(raw.createdAt);
  const expiresAt = Number(raw.expiresAt);
  if (!Number.isFinite(createdAt) || !Number.isFinite(expiresAt)) return null;
  if (expiresAt <= nowMs || expiresAt - createdAt <= 0 || expiresAt - createdAt > MAX_WORKFLOW_LEASE_TTL_MS) {
    return null;
  }

  const pid = Number(raw.pid);
  if (!Number.isInteger(pid) || pid <= 0) return null;
  try {
    if (!pidCheck(pid)) return null;
  } catch {
    return null;
  }

  const leaseWs = typeof raw.workspaceRoot === 'string' ? raw.workspaceRoot.trim() : '';
  if (!leaseWs) return null;
  if (wsPath && normalizeComparePath(leaseWs) !== normalizeComparePath(wsPath)) {
    return null;
  }

  const allowedFiles = Array.isArray(raw.allowedFiles)
    ? [...new Set(raw.allowedFiles.map(normalizeLeaseRelPath).filter(Boolean))]
    : [];
  if (allowedFiles.length === 0) return null;

  return {
    leaseId,
    token,
    pid,
    workspaceRoot: resolve(leaseWs),
    allowedFiles,
    allowTests: raw.allowTests !== false,
    createdAt,
    expiresAt,
  };
}

/**
 * Checks whether an edit target stays strictly inside an active workflow wave lease scope
 * (target wave files, workspace test files when allowTests !== false, or exempt scratch/artifact paths).
 * @param {object} lease
 * @param {string} [filePath='']
 * @param {string} [wsPath='']
 * @param {object} [args={}]
 * @returns {boolean}
 */
export function isPathAllowedByWorkflowLease(lease, filePath = '', wsPath = '', args = {}) {
  if (!lease || typeof lease !== 'object') return false;
  if (isExemptPreTaskGateEditTarget(filePath, wsPath || lease.workspaceRoot, args)) return true;
  if (!filePath || typeof filePath !== 'string') return false;

  const baseRoot = resolve(lease.workspaceRoot || wsPath || process.cwd());
  const resolvedTarget = resolveToolFilePath(filePath, baseRoot);
  if (!resolvedTarget) return false;
  const relRaw = relative(baseRoot, resolve(resolvedTarget)).replace(/\\/g, '/');
  if (!relRaw || relRaw === '.' || relRaw === '..' || relRaw.startsWith('../') || isAbsolute(relRaw)) {
    return false;
  }

  const normRel = process.platform === 'win32' ? relRaw.toLowerCase() : relRaw;
  const allowedSet = new Set(
    (lease.allowedFiles || []).map((f) => (process.platform === 'win32' ? f.toLowerCase() : f))
  );
  if (allowedSet.has(normRel)) return true;

  if (lease.allowTests !== false) {
    if (
      normRel.startsWith('tests/') ||
      normRel.startsWith('test/') ||
      /(?:^|\/)[^/]+\.(?:test|spec)\.[a-z0-9]+$/i.test(normRel)
    ) {
      return true;
    }
  }
  return false;
}


export const TEST_RUNNER_CMD_RE = /\b(?:node\s+--test\b|node\s+[^\s;|&]*\.(?:test|spec)\.[cm]?[jt]sx?|pytest|vitest|jest|npm\s+test|pnpm\s+test|yarn\s+test)\b/i;
export const EXPLICIT_TEST_FILE_RE = /(?:^|[\s"'`\\/])([A-Za-z0-9_.-]+\.(?:test|spec)\.[cm]?[jt]sx?|test_[A-Za-z0-9_.-]+\.py|[A-Za-z0-9_.-]+_test\.py)(?=$|[\s"'`])/gi;
export const TEST_OUTPUT_FAIL_RE = /^\s*[✖✗]\s|\bnot ok\b|\b(?:fail|cancelled)\s+[1-9]\d*|\b[1-9]\d*\s+failed\b|(?:^|\n)\s*(?:AssertionError|ReferenceError|SyntaxError|TypeError)\b/im;
export const TEST_OUTPUT_PASS_RE = /\bfail\s+0\b|\b0\s+failed\b|\b\d+\s+passed\b/i;

export function filterPassingTestOutputLines(rawOutput = '') {
  return String(rawOutput || '')
    .split(/\r?\n/)
    .filter((line) => {
      if (/^\s*(?:[✔✓]|>\s*[✔✓])/.test(line)) return false;
      if (/^\s*ℹ/.test(line)) {
        return /\b(?:fail|failed|cancelled)\s+[1-9]\d*\b/i.test(line);
      }
      return true;
    })
    .join('\n');
}

export function extractFailedTestBasenames(filteredOut = '') {
  const failed = new Set();
  const patterns = [
    /(?:test at\s+|file:\/\/\/[^\r\n]*[\\/]|at\s+[^\r\n]*[\\/]|FAIL\s+[^\r\n]*[\\/])([A-Za-z0-9_.-]+\.(?:test|spec)\.[cm]?[jt]sx?)\b/gi,
    /(?:FAILED\s+[^\r\n]*[\\/])(test_[A-Za-z0-9_.-]+\.py|[A-Za-z0-9_.-]+_test\.py)\b/gi,
  ];
  for (const re of patterns) {
    for (const m of String(filteredOut || '').matchAll(re)) {
      if (m[1]) failed.add(m[1].toLowerCase());
    }
  }
  return failed;
}

/**
 * Resolves test_failure/test_fail pitfalls after a passing test runner command.
 * Supports diagnostic pipes/redirections and partial clearing on multi-file suites.
 * @param {object} [params={}]
 * @returns {{ resolved: number, targets: string[] }}
 */
export function resolveTestPitfallsFromCommand({
  commandLine = '',
  output = '',
  workspaceRoot = '',
  pitfallLedgerMod = null,
} = {}) {
  const cmd = String(commandLine || '').trim();
  if (!cmd || !TEST_RUNNER_CMD_RE.test(cmd) || !pitfallLedgerMod?.resolvePitfallsForFile) {
    return { resolved: 0, targets: [] };
  }
  const out = String(output || '');
  const filteredOut = filterPassingTestOutputLines(out);
  const hasFailures = Boolean(filteredOut && TEST_OUTPUT_FAIL_RE.test(filteredOut));
  const failedBasenames = hasFailures ? extractFailedTestBasenames(filteredOut) : new Set();

  const globMatch = cmd.match(/\*(\.(?:test|spec)\.[cm]?[jt]sx?)\b/i);
  const isFullSuite = /\b(?:npm|pnpm|yarn)\s+test\b|\bpytest\b(?!\s+\S+\.py)/i.test(cmd);
  const canPartialClear = hasFailures && (Boolean(globMatch) || isFullSuite) && failedBasenames.size > 0;

  if (hasFailures && !canPartialClear) {
    return { resolved: 0, targets: [] };
  }

  const cmdWithoutDiagRedir = cmd
    .replace(/\d*>&\d+/g, ' ')
    .replace(/\d*>>?\s*(?:"[^"]*"|'[^']*'|\S+)/g, ' ')
    .replace(/\|\s*(?:Out-Null|Select-Object\b[^|;]*|Measure-Object\b[^|;]*|Tee-Object\b[^|;]*|node\s+[^\n|;]*obs-masker\.mjs[^\n|;]*)/gi, ' ')
    .trim();
  const hasChaining = /[;|&]/.test(cmdWithoutDiagRedir);
  if (hasChaining && (!out || !TEST_OUTPUT_PASS_RE.test(out))) {
    return { resolved: 0, targets: [] };
  }

  const targets = new Set();
  for (const m of cmd.matchAll(EXPLICIT_TEST_FILE_RE)) {
    if (m[1] && !m[1].includes('*')) {
      if (!failedBasenames.has(m[1].toLowerCase())) {
        targets.add(m[1]);
      }
    }
  }

  // Handle wildcard globs (e.g. tests/*.test.mjs) or full suite commands (npm test / pytest)
  if (targets.size === 0 && typeof pitfallLedgerMod.listPitfalls === 'function') {
    if (globMatch || isFullSuite) {
      const suffix = globMatch ? globMatch[1].toLowerCase() : '';
      const existing = pitfallLedgerMod.listPitfalls(15, workspaceRoot);
      for (const item of Array.isArray(existing) ? existing : []) {
        if (item?.type !== 'test_failure' && item?.type !== 'test_fail') continue;
        const fn = String(item.fileName || '');
        const mRule = String(item.rule || '').match(/\(([^)]+)\)/);
        const ruleTest = mRule ? mRule[1] : '';
        if (failedBasenames.has(fn.toLowerCase()) || failedBasenames.has(ruleTest.toLowerCase())) {
          continue;
        }
        if (!suffix) {
          if (fn) targets.add(fn);
          if (ruleTest) targets.add(ruleTest);
        } else if (ruleTest.toLowerCase().endsWith(suffix)) {
          targets.add(ruleTest);
          if (fn) targets.add(fn);
        } else if (fn.toLowerCase().endsWith(suffix)) {
          targets.add(fn);
          if (ruleTest) targets.add(ruleTest);
        }
      }
    }
  }

  let resolved = 0;
  for (const fileName of targets) {
    const res = pitfallLedgerMod.resolvePitfallsForFile({
      fileName,
      workspaceRoot,
      types: ['test_failure', 'test_fail'],
    });
    resolved += Number(res?.removed || 0);
  }
  return { resolved, targets: Array.from(targets) };
}

