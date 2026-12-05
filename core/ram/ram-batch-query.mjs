/**
 * @file ram-batch-query.mjs
 * @description Declarative read-only batch query executor (`ram_batch_query`) over In-RAM Project Memory.
 * Zero eval / zero node:vm; enforces .agentignore, workspace boundaries, secret redaction, and hard char caps.
 */

import path from 'node:path';
import { checkFileSecurity, redactSecretsInText } from '../security-guard.mjs';

const MAX_BATCH_STEPS = 6;
const DEFAULT_MAX_TOTAL_CHARS = 6000;
const HARD_MAX_TOTAL_CHARS = 16000;
const MIN_TOTAL_CHARS = 256;
const ALLOWED_OPS = new Set(['search', 'slice', 'graph', 'symbols']);

function clampInt(val, min, max, fallback) {
  if (
    val === undefined ||
    val === null ||
    val === '' ||
    typeof val === 'boolean' ||
    (typeof val === 'string' && !val.trim())
  ) {
    return fallback;
  }
  const n = Number(val);
  if (!Number.isFinite(n)) return fallback;
  return Math.max(min, Math.min(max, Math.trunc(n)));
}

function isTargetAllowed(wsRoot, targetPath) {
  if (!targetPath || typeof targetPath !== 'string') return false;
  const trimmed = targetPath.trim();
  if (!trimmed) return false;
  if (/^(?:file:|\\\\|\/\/)/i.test(trimmed) || /^[A-Za-z]:(?![\\/])/.test(trimmed)) {
    return false;
  }
  const abs = path.isAbsolute(trimmed) ? path.resolve(trimmed) : path.resolve(wsRoot, trimmed);
  const res = checkFileSecurity({
    filePath: abs,
    workspaceRoot: wsRoot,
    toolName: 'ram_batch_query',
    enforceWorkspaceBoundary: true,
  });
  return Boolean(res?.allow);
}

function splitGraphEndpoint(rawVal = '') {
  const s = String(rawVal || '').trim();
  if (!s) return { filePart: '', symPart: '', hasHash: false };
  const hashIdx = s.indexOf('#');
  if (hashIdx < 0) {
    return { filePart: s, symPart: '', hasHash: false };
  }
  return {
    filePart: s.slice(0, hashIdx).trim(),
    symPart: s.slice(hashIdx + 1).trim(),
    hasHash: true,
  };
}

function stripGraphSymbolFragment(rawVal = '') {
  return splitGraphEndpoint(rawVal).filePart;
}

function resolveGraphFileCandidatesInWs(ws, rawFilePart = '') {
  let clean = String(rawFilePart || '').trim();
  if (/^module:/i.test(clean)) clean = clean.slice(7).trim();
  if (!clean || !ws?.files || ws.files.size === 0) {
    return { kind: 'none', candidates: [] };
  }
  let candidate = clean.replace(/\\/g, '/').replace(/^\.\//, '');
  if (path.isAbsolute(clean) && ws.absRoot) {
    const rel = path.relative(ws.absRoot, path.resolve(clean)).replace(/\\/g, '/');
    if (!rel || rel === '..' || rel.startsWith('../') || path.isAbsolute(rel)) {
      return { kind: 'none', candidates: [] };
    }
    candidate = rel;
  }
  const low = candidate.toLowerCase();
  const exactMatches = [];
  const suffixMatches = [];
  const baseMatches = [];
  for (const k of ws.files.keys()) {
    const kLow = k.toLowerCase();
    if (kLow === low) {
      exactMatches.push(k);
    } else if (kLow.endsWith(`/${low}`)) {
      suffixMatches.push(k);
    } else if (path.posix.basename(kLow) === low) {
      baseMatches.push(k);
    }
  }
  if (exactMatches.length > 0) {
    return { kind: 'exact', candidates: exactMatches };
  }
  const byDeterministicOrder = (a, b) => a.length - b.length || a.localeCompare(b);
  if (suffixMatches.length > 0) {
    suffixMatches.sort(byDeterministicOrder);
    return { kind: 'suffix', candidates: suffixMatches };
  }
  if (baseMatches.length > 0) {
    baseMatches.sort(byDeterministicOrder);
    return { kind: 'base', candidates: baseMatches };
  }
  return { kind: 'none', candidates: [] };
}

function collectSymbolDefFilesInWs(ws, rawSym = '') {
  const symClean = String(rawSym || '').trim().replace(/\(\)$/, '');
  if (!symClean || !ws) return [];
  const symLow = symClean.toLowerCase();
  const defFiles = new Set();

  // Only inspect actual definition sources (NEVER callersOf / calleesOf, which hold caller files).
  const definedSymbols = ws.symbolGraph?.definedSymbols;
  if (definedSymbols instanceof Map) {
    const exactDefs = definedSymbols.get(symClean);
    if (Array.isArray(exactDefs)) {
      for (const d of exactDefs) {
        if (d?.file) defFiles.add(String(d.file));
      }
    }
    const lowerNames = ws.symbolGraph?.symbolNamesLower?.get(symLow);
    if (lowerNames) {
      for (const name of lowerNames) {
        const defs = definedSymbols.get(name);
        if (Array.isArray(defs)) {
          for (const d of defs) {
            if (d?.file) defFiles.add(String(d.file));
          }
        }
      }
    }
  }

  if (ws.files instanceof Map) {
    for (const [rel, entry] of ws.files.entries()) {
      if (!entry || typeof entry !== 'object') continue;
      const lists = [
        Array.isArray(entry.symbols) ? entry.symbols : null,
        Array.isArray(entry.symbolsWithRanges) ? entry.symbolsWithRanges : null,
        Array.isArray(entry.exportedSymbols) ? entry.exportedSymbols : null,
      ];
      let matched = false;
      for (const list of lists) {
        if (!list) continue;
        for (const s of list) {
          const name = typeof s === 'string' ? s : s?.name;
          if (!name) continue;
          const nLow = String(name).trim().toLowerCase();
          if (nLow === symLow) {
            matched = true;
            break;
          }
          const dotIdx = nLow.lastIndexOf('.');
          if (dotIdx > 0 && nLow.slice(dotIdx + 1) === symLow) {
            matched = true;
            break;
          }
        }
        if (matched) break;
      }
      if (matched) defFiles.add(rel);
    }
  }

  return Array.from(defFiles);
}

function isGraphEndpointAllowed(wsRoot, ws, rawVal = '') {
  const { filePart, symPart, hasHash } = splitGraphEndpoint(rawVal);
  if (!filePart) {
    if (!symPart) return true;
    const defFiles = collectSymbolDefFilesInWs(ws, symPart);
    if (defFiles.length > 0 && defFiles.every((f) => !isTargetAllowed(wsRoot, f))) {
      return false;
    }
    return true;
  }

  if (!isTargetAllowed(wsRoot, filePart)) return false;
  if (/^module:/i.test(filePart)) {
    const modTarget = filePart.slice(7).trim();
    if (modTarget && !isTargetAllowed(wsRoot, modTarget)) return false;
  }

  const fileMatch = resolveGraphFileCandidatesInWs(ws, filePart);
  if (fileMatch.kind === 'exact') {
    if (fileMatch.candidates.some((rel) => !isTargetAllowed(wsRoot, rel))) {
      return false;
    }
  } else if (fileMatch.candidates.length > 0) {
    if (!isTargetAllowed(wsRoot, fileMatch.candidates[0])) {
      return false;
    }
  } else if (!hasHash) {
    const defFiles = collectSymbolDefFilesInWs(ws, filePart);
    if (defFiles.length > 0 && defFiles.every((f) => !isTargetAllowed(wsRoot, f))) {
      return false;
    }
  }
  return true;
}

function getDisallowedGraphResultRef(wsRoot, ws, engine, gRes) {
  if (!gRes || typeof gRes !== 'object') return '';
  if (gRes.seedFile && !isTargetAllowed(wsRoot, gRes.seedFile)) {
    return String(gRes.seedFile);
  }
  if (gRes.target) {
    const tgtStr = String(gRes.target).trim();
    const { filePart, symPart } = splitGraphEndpoint(tgtStr);
    const resolvedTgt =
      resolveIndexedFileInWs(ws, engine, tgtStr) ||
      resolveGraphFileCandidatesInWs(ws, filePart).candidates[0] ||
      '';
    if (resolvedTgt && !isTargetAllowed(wsRoot, resolvedTgt)) {
      return resolvedTgt;
    }
    if (gRes.mode === 'explain' && gRes.found && !resolvedTgt) {
      const symCandidate = symPart || filePart;
      const defFiles = collectSymbolDefFilesInWs(ws, symCandidate);
      if (defFiles.length > 0 && defFiles.every((f) => !isTargetAllowed(wsRoot, f))) {
        return defFiles[0];
      }
    }
  }
  if (Array.isArray(gRes.path)) {
    for (const node of gRes.path) {
      if (node?.file && !isTargetAllowed(wsRoot, node.file)) {
        return String(node.file);
      }
    }
  }
  return '';
}

function resolveIndexedFileInWs(ws, engine, rawRef = '') {
  const filePart = stripGraphSymbolFragment(rawRef);
  if (!filePart || !ws?.files) return '';
  if (typeof engine?.resolveWorkspaceEntry === 'function') {
    const entry = engine.resolveWorkspaceEntry(ws, filePart);
    if (entry?.relPath && ws.files.has(entry.relPath)) return entry.relPath;
  }
  let candidate = filePart;
  if (path.isAbsolute(filePart) && ws.absRoot) {
    const rel = path.relative(ws.absRoot, path.resolve(filePart)).replace(/\\/g, '/');
    if (!rel || rel === '..' || rel.startsWith('../') || path.isAbsolute(rel)) return '';
    candidate = rel;
  }
  const cleaned = candidate.replace(/\\/g, '/').replace(/^\.\//, '');
  if (ws.files.has(cleaned)) return cleaned;
  if (typeof engine?._resolveCanonicalRel === 'function') {
    const canon = engine._resolveCanonicalRel(ws, cleaned);
    if (canon && ws.files.has(canon)) return canon;
  }
  return '';
}

function isUnsetFromStep(raw) {
  return (
    raw === undefined ||
    raw === null ||
    raw === '' ||
    (typeof raw === 'string' && !raw.trim())
  );
}

function parseOptionalLineNumber(val) {
  if (
    val === undefined ||
    val === null ||
    val === '' ||
    typeof val === 'boolean' ||
    typeof val === 'object' ||
    typeof val === 'symbol' ||
    (typeof val === 'string' && !val.trim())
  ) {
    return undefined;
  }
  const n = Number(val);
  if (!Number.isFinite(n)) return undefined;
  return Math.max(1, Math.trunc(n));
}

function resolveFromStepFiles(stepOutputs, fromStepRaw, topN, wsRoot) {
  if (isUnsetFromStep(fromStepRaw)) {
    return { ok: true, files: [], matchesByFile: new Map() };
  }
  if (typeof fromStepRaw !== 'number' && typeof fromStepRaw !== 'string') {
    return {
      ok: false,
      error: `Invalid fromStep=${String(fromStepRaw)} (must reference an earlier step 0..${Math.max(0, stepOutputs.length - 1)}).`,
      files: [],
      matchesByFile: new Map(),
    };
  }
  const idx = Number(fromStepRaw);
  if (!Number.isInteger(idx) || idx < 0 || idx >= stepOutputs.length) {
    return {
      ok: false,
      error: `Invalid fromStep=${String(fromStepRaw)} (must reference an earlier step 0..${Math.max(0, stepOutputs.length - 1)}).`,
      files: [],
      matchesByFile: new Map(),
    };
  }
  const prev = stepOutputs[idx];
  const allowed = [];
  for (const f of prev?.files || []) {
    if (isTargetAllowed(wsRoot, f) && !allowed.includes(f)) {
      allowed.push(f);
      if (allowed.length >= topN) break;
    }
  }
  return {
    ok: true,
    files: allowed,
    matchesByFile: prev?.matchesByFile || new Map(),
  };
}

function formatSymbolsForEntry(entry, filterQuery = '') {
  const list = Array.isArray(entry?.symbolsWithRanges) && entry.symbolsWithRanges.length > 0
    ? entry.symbolsWithRanges
    : (Array.isArray(entry?.symbols) ? entry.symbols : []);
  const qLower = String(filterQuery || '').trim().toLowerCase();
  const filtered = qLower
    ? list.filter((s) => String(s?.name || s || '').toLowerCase().includes(qLower))
    : list;
  const rows = [];
  for (const sym of filtered.slice(0, 40)) {
    if (!sym) continue;
    const name = String(sym.name || sym).trim();
    if (!name) continue;
    const kind = sym.kind ? `${sym.kind} ` : '';
    const sL = Number(sym.startLine || sym.line || 0);
    const eL = Number(sym.endLine || sL || 0);
    const range = sL > 0 ? (eL > sL ? ` [L${sL}-L${eL}]` : ` [L${sL}]`) : '';
    rows.push(`- ${kind}${name}${range}`);
  }
  return rows;
}

/**
 * Executes up to 6 declarative read-only RAM steps (`search`, `slice`, `graph`, `symbols`) in one call.
 * @param {import('../ram-memory-engine.mjs').RamMemoryEngine} engine
 * @param {string} wsRoot
 * @param {object} [args={}]
 * @param {{ startWatcher?: boolean }} [opts={}]
 * @returns {{ ok: boolean, isError: boolean, text: string, stepCount: number, truncated: boolean }}
 */
export function executeRamBatchQuery(engine, wsRoot, args = {}, opts = {}) {
  if (!engine || !wsRoot) {
    return {
      ok: false,
      isError: true,
      text: 'ram_batch_query error: workspaceRoot and engine are required.',
      stepCount: 0,
      truncated: false,
    };
  }
  const safeArgs = args && typeof args === 'object' && !Array.isArray(args) ? args : {};
  const steps = Array.isArray(safeArgs.steps) ? safeArgs.steps : [];
  if (steps.length === 0 || steps.length > MAX_BATCH_STEPS) {
    return {
      ok: false,
      isError: true,
      text: `ram_batch_query error: steps must be an array of 1 to ${MAX_BATCH_STEPS} operations.`,
      stepCount: steps.length,
      truncated: false,
    };
  }

  const maxTotalChars = clampInt(
    safeArgs.maxTotalChars,
    MIN_TOTAL_CHARS,
    HARD_MAX_TOTAL_CHARS,
    DEFAULT_MAX_TOTAL_CHARS
  );

  const startWatcher = opts.startWatcher ?? false;
  const ws = engine.hasWarmWorkspace?.(wsRoot)
    ? engine.getOrCreateWorkspace(wsRoot)
    : engine.ensureWarm(wsRoot, { startWatcher });
  if (!ws) {
    return {
      ok: false,
      isError: true,
      text: `ram_batch_query error: workspace "${wsRoot}" not found or could not be warmed.`,
      stepCount: 0,
      truncated: false,
    };
  }

  const stepOutputs = [];
  const sections = [];
  let hasStepValidationError = false;

  for (let i = 0; i < steps.length; i++) {
    const step = steps[i] && typeof steps[i] === 'object' ? steps[i] : {};
    const op = String(step.op || step.type || '').trim().toLowerCase();
    const topN = clampInt(step.topN, 1, 5, 2);

    if (!ALLOWED_OPS.has(op)) {
      hasStepValidationError = true;
      stepOutputs.push({ op, files: [], matchesByFile: new Map() });
      sections.push(`## Step ${i} (${op || 'unknown'})\nError: unsupported op "${op}". Allowed: search, slice, graph, symbols.`);
      continue;
    }

    if (op === 'search') {
      const q = String(step.query || '').trim();
      if (!q) {
        hasStepValidationError = true;
        stepOutputs.push({ op, files: [], matchesByFile: new Map() });
        sections.push(`## Step ${i} (search)\nError: query is required for search step.`);
        continue;
      }
      const maxResults = clampInt(step.maxResults, 1, 12, 5);
      const contextLines = clampInt(step.contextLines, 0, 6, 2);
      const res = engine.search(wsRoot, q, { maxResults, contextLines, startWatcher });
      const files = [];
      const matchesByFile = new Map();
      const blocks = [];
      for (const r of res?.results || []) {
        if (!r?.file || !isTargetAllowed(wsRoot, r.file)) continue;
        if (!files.includes(r.file)) {
          files.push(r.file);
          matchesByFile.set(r.file, Number(r.line || r.startLine || 1) || 1);
        }
        const sL = Number(r.startLine || r.line || 1) || 1;
        const eL = Number(r.endLine || sL) || sL;
        const snippet = redactSecretsInText(String(r.snippet || ''));
        blocks.push(`### \`${r.file}\` [L${sL}-L${eL}]\n\`\`\`\n${snippet}\n\`\`\``);
      }
      stepOutputs.push({ op, files, matchesByFile });
      const body = blocks.length > 0 ? blocks.join('\n\n') : `No allowed matches for "${q}".`;
      sections.push(`## Step ${i} (search: ${q})\n${body}`);
      continue;
    }

    if (op === 'slice') {
      const chained = resolveFromStepFiles(stepOutputs, step.fromStep, topN, wsRoot);
      if (!chained.ok) {
        hasStepValidationError = true;
        stepOutputs.push({ op, files: [], matchesByFile: new Map() });
        sections.push(`## Step ${i} (slice)\nError: ${chained.error}`);
        continue;
      }
      const targets = step.filePath ? [String(step.filePath)] : chained.files;
      if (targets.length === 0) {
        stepOutputs.push({ op, files: [], matchesByFile: new Map() });
        sections.push(`## Step ${i} (slice)\nNo target files resolved.`);
        continue;
      }
      const outFiles = [];
      const blocks = [];
      for (const target of targets) {
        if (!isTargetAllowed(wsRoot, target)) {
          blocks.push(`[blocked by security/.agentignore: ${target}]`);
          continue;
        }
        const explicitStart = parseOptionalLineNumber(step.startLine);
        const explicitEnd = parseOptionalLineNumber(step.endLine);
        const hasExplicitRange =
          explicitStart !== undefined ||
          explicitEnd !== undefined ||
          Boolean(step.symbol) ||
          Boolean(step.section) ||
          Boolean(step.skeleton);
        const matchLine = chained.matchesByFile.get(target) || 1;
        const startLine = hasExplicitRange ? (explicitStart ?? 1) : Math.max(1, matchLine - 15);
        const endLine = hasExplicitRange ? explicitEnd : (matchLine + 35);
        const sliceOpts = {
          symbol: step.symbol ? String(step.symbol) : '',
          section: step.section ? String(step.section) : '',
          startLine,
          endLine,
          skeleton: Boolean(step.skeleton),
          callGraph: Boolean(step.callGraph),
          query: step.query ? String(step.query) : '',
          maxChars: clampInt(step.maxChars, 256, 4000, 2000),
          startWatcher,
        };
        let sliceRes;
        const canSuppressDefaultWatcher =
          !startWatcher &&
          engine.defaultStartWatcher === true &&
          Object.getOwnPropertyDescriptor(engine, 'defaultStartWatcher')?.writable !== false;
        if (canSuppressDefaultWatcher) {
          engine.defaultStartWatcher = false;
          try {
            sliceRes = engine.slice(wsRoot, target, sliceOpts);
          } finally {
            engine.defaultStartWatcher = true;
          }
        } else {
          sliceRes = engine.slice(wsRoot, target, sliceOpts);
        }
        if (sliceRes?.ok && sliceRes.file) outFiles.push(sliceRes.file);
        blocks.push(redactSecretsInText(String(sliceRes?.formatted || '')));
      }
      stepOutputs.push({ op, files: outFiles, matchesByFile: new Map() });
      sections.push(`## Step ${i} (slice)\n${blocks.join('\n\n')}`);
      continue;
    }

    if (op === 'graph') {
      const chained = resolveFromStepFiles(stepOutputs, step.fromStep, topN, wsRoot);
      if (!chained.ok) {
        hasStepValidationError = true;
        stepOutputs.push({ op, files: [], matchesByFile: new Map() });
        sections.push(`## Step ${i} (graph)\nError: ${chained.error}`);
        continue;
      }
      const hasFromStep = !isUnsetFromStep(step.fromStep);
      const mode = String(step.mode || (hasFromStep ? 'explain' : 'summary')).trim().toLowerCase();
      const blocks = [];
      const outFiles = [];

      if (hasFromStep && !step.target) {
        const rawFrom = step.from ? String(step.from) : '';
        const rawTo = step.to ? String(step.to) : '';
        if (rawFrom && !isGraphEndpointAllowed(wsRoot, ws, rawFrom)) {
          blocks.push(`[blocked by security/.agentignore: ${rawFrom}]`);
        } else if (rawTo && !isGraphEndpointAllowed(wsRoot, ws, rawTo)) {
          blocks.push(`[blocked by security/.agentignore: ${rawTo}]`);
        } else if (chained.files.length === 0) {
          blocks.push('No target files resolved from previous step.');
        } else {
          for (const targetFile of chained.files) {
            if (!isGraphEndpointAllowed(wsRoot, ws, targetFile)) {
              blocks.push(`[blocked by security/.agentignore: ${targetFile}]`);
              continue;
            }
            const queryFrom = mode === 'path' ? (rawFrom || targetFile) : rawFrom;
            const queryTo = mode === 'path' ? (rawTo || (rawFrom ? targetFile : '')) : rawTo;
            const gRes = engine.queryKnowledgeGraph(wsRoot, {
              mode,
              from: queryFrom,
              to: queryTo,
              target: targetFile,
              maxDepth: clampInt(step.maxDepth, 1, 8, 5),
              direction: step.direction ? String(step.direction) : 'both',
              maxClusters: step.maxClusters,
              maxGodNodes: step.maxGodNodes,
              startWatcher,
            });
            const blockedResultRef = getDisallowedGraphResultRef(wsRoot, ws, engine, gRes);
            if (blockedResultRef) {
              blocks.push(`[blocked by security/.agentignore: ${blockedResultRef}]`);
              continue;
            }
            const indexedFile =
              resolveIndexedFileInWs(ws, engine, gRes?.target) ||
              resolveIndexedFileInWs(ws, engine, gRes?.seedFile) ||
              resolveIndexedFileInWs(ws, engine, targetFile);
            if (gRes?.ok && indexedFile && isTargetAllowed(wsRoot, indexedFile)) {
              outFiles.push(indexedFile);
            }
            blocks.push(redactSecretsInText(String(gRes?.formatted || '')));
          }
        }
      } else {
        const rawTarget = step.target ? String(step.target) : '';
        const rawFrom = step.from ? String(step.from) : '';
        const rawTo = step.to ? String(step.to) : '';
        const blockedRef =
          (rawTarget && !isGraphEndpointAllowed(wsRoot, ws, rawTarget) ? rawTarget : '') ||
          (rawFrom && !isGraphEndpointAllowed(wsRoot, ws, rawFrom) ? rawFrom : '') ||
          (rawTo && !isGraphEndpointAllowed(wsRoot, ws, rawTo) ? rawTo : '');
        if (blockedRef) {
          blocks.push(`[blocked by security/.agentignore: ${blockedRef}]`);
        } else {
          const gRes = engine.queryKnowledgeGraph(wsRoot, {
            mode,
            from: rawFrom,
            to: rawTo,
            target: rawTarget,
            maxDepth: clampInt(step.maxDepth, 1, 8, 5),
            direction: step.direction ? String(step.direction) : 'both',
            maxClusters: step.maxClusters,
            maxGodNodes: step.maxGodNodes,
            startWatcher,
          });
          const blockedResultRef = getDisallowedGraphResultRef(wsRoot, ws, engine, gRes);
          if (blockedResultRef) {
            blocks.push(`[blocked by security/.agentignore: ${blockedResultRef}]`);
          } else {
            const indexedTarget =
              resolveIndexedFileInWs(ws, engine, gRes?.target) ||
              resolveIndexedFileInWs(ws, engine, gRes?.seedFile) ||
              resolveIndexedFileInWs(ws, engine, rawTarget) ||
              resolveIndexedFileInWs(ws, engine, rawFrom);
            if (gRes?.ok && indexedTarget && isTargetAllowed(wsRoot, indexedTarget)) {
              outFiles.push(indexedTarget);
            }
            blocks.push(redactSecretsInText(String(gRes?.formatted || '')));
          }
        }
      }

      stepOutputs.push({ op, files: outFiles, matchesByFile: new Map() });
      sections.push(`## Step ${i} (graph: ${mode})\n${blocks.join('\n\n')}`);
      continue;
    }

    if (op === 'symbols') {
      const chained = resolveFromStepFiles(stepOutputs, step.fromStep, topN, wsRoot);
      if (!chained.ok) {
        hasStepValidationError = true;
        stepOutputs.push({ op, files: [], matchesByFile: new Map() });
        sections.push(`## Step ${i} (symbols)\nError: ${chained.error}`);
        continue;
      }
      let targets = step.filePath ? [String(step.filePath)] : chained.files;
      if (targets.length === 0 && step.query) {
        const sRes = engine.search(wsRoot, String(step.query), { maxResults: topN, contextLines: 0, startWatcher });
        targets = (sRes?.results || []).map((r) => r.file).filter((f) => f && isTargetAllowed(wsRoot, f));
      }
      if (targets.length === 0) {
        stepOutputs.push({ op, files: [], matchesByFile: new Map() });
        sections.push(`## Step ${i} (symbols)\nNo target files resolved.`);
        continue;
      }
      const outFiles = [];
      const blocks = [];
      for (const target of targets) {
        if (!isTargetAllowed(wsRoot, target)) {
          blocks.push(`[blocked by security/.agentignore: ${target}]`);
          continue;
        }
        const loaded = engine._resolveAndLoadEntry(wsRoot, target, 'ram_batch_query');
        if (!loaded?.ok || !loaded.entry) {
          blocks.push(`${target}: not indexed or unavailable.`);
          continue;
        }
        const rel = loaded.entry.relPath || target;
        outFiles.push(rel);
        const symRows = formatSymbolsForEntry(loaded.entry, step.query || '');
        blocks.push(
          symRows.length > 0
            ? `### \`${rel}\` (${symRows.length} symbols)\n${redactSecretsInText(symRows.join('\n'))}`
            : `### \`${rel}\`\n(no matching symbols)`
        );
      }
      stepOutputs.push({ op, files: outFiles, matchesByFile: new Map() });
      sections.push(`## Step ${i} (symbols)\n${blocks.join('\n\n')}`);
    }
  }

  let finalText = redactSecretsInText(sections.join('\n\n'));
  let truncated = false;
  if (finalText.length > maxTotalChars) {
    const suffix = `\n...[truncated to maxTotalChars=${maxTotalChars}]`;
    const headLen = Math.max(0, maxTotalChars - suffix.length);
    finalText = headLen > 0 ? `${finalText.slice(0, headLen)}${suffix}` : finalText.slice(0, maxTotalChars);
    truncated = true;
  }

  return {
    ok: true,
    isError: false,
    hasValidationError: hasStepValidationError,
    text: finalText,
    stepCount: steps.length,
    truncated,
  };
}
