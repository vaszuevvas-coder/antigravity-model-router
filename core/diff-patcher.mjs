/**
 * @file diff-patcher.mjs
 * @description Модуль точечного применения дифф-патчей (SEARCH/REPLACE блоки)
 * и защиты от избыточной перезаписи больших файлов (checkOverwriteGuard).
 * Существенно экономит выходные токены модели, позволяя генерировать только изменяемые фрагменты.
 */

import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { verifyContentSyntax } from './auto-verifier.mjs';
import { extractFileSymbolsWithRanges } from './repo-mapper.mjs';
import { removePathWithRetry, updateJsonAtomicSync, withFileLockSync } from './safe-json.mjs';
import { resolveTunnelCacheDir } from './cache-dir.mjs';
import { healSearchBlockBitapAst } from './cpu-sbfl-healer.mjs';
import { loadCpuConfig, recordCpuCompressionSaving } from './cpu-worker-pool.mjs';

const PLUGIN_ROOT = path.join(path.dirname(fileURLToPath(import.meta.url)), '..');
const getOverwriteGuardFile = () => path.join(resolveTunnelCacheDir(PLUGIN_ROOT), 'overwrite-guard.json');
const OVERWRITE_CONFIRM_TTL_MS = 3 * 60 * 1000;
const SLEEP_SYNC_BUF = typeof SharedArrayBuffer === 'function' ? new Int32Array(new SharedArrayBuffer(4)) : null;

function sleepSyncMs(ms) {
  const waitMs = Math.max(1, Math.min(250, Math.round(Number(ms) || 10)));
  if (SLEEP_SYNC_BUF) {
    try {
      Atomics.wait(SLEEP_SYNC_BUF, 0, 0, waitMs);
      return;
    } catch {}
  }
  const end = Date.now() + waitMs;
  while (Date.now() < end) { /* fallback busy-wait only when Atomics.wait unavailable */ }
}

function atomicWriteTextSync(resolvedPath, content) {
  const tempPath = `${resolvedPath}.${Date.now()}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  try {
    let origMode = null;
    if (process.platform !== 'win32') {
      try {
        const st = fs.statSync(resolvedPath);
        if (typeof st?.mode === 'number') {
          origMode = st.mode & 0o7777;
        }
      } catch (statErr) {
        if (statErr?.code !== 'ENOENT') throw statErr;
      }
    }
    const writeOpts = origMode !== null ? { encoding: 'utf8', mode: origMode } : 'utf8';
    fs.writeFileSync(tempPath, content, writeOpts);
    if (origMode !== null && process.platform !== 'win32') {
      fs.chmodSync(tempPath, origMode);
    }
    let renamed = false;
    let lastRenameErr = null;
    const maxRetries = process.platform === 'win32' ? 10 : 3;
    for (let attempt = 0; attempt < maxRetries; attempt++) {
      try {
        fs.renameSync(tempPath, resolvedPath);
        renamed = true;
        break;
      } catch (err) {
        lastRenameErr = err;
        const code = err?.code;
        if (code === 'EPERM' || code === 'EBUSY' || code === 'EACCES') {
          sleepSyncMs(10 + attempt * 5);
          continue;
        }
        break;
      }
    }
    if (!renamed) {
      let isSym = false;
      try { isSym = fs.lstatSync(resolvedPath).isSymbolicLink(); } catch {}
      if (isSym && lastRenameErr) throw lastRenameErr;
      fs.copyFileSync(tempPath, resolvedPath);
    }
  } catch (err) {
    throw new Error(`Failed to write ${resolvedPath}: ${err.message}`);
  } finally {
    if (fs.existsSync(tempPath)) {
      removePathWithRetry(tempPath, { recursive: false });
    }
  }
}

function extractToolFilePath(args = {}) {
  if (!args || typeof args !== 'object') return '';
  return String(args.Path || args.TargetFile || args.AbsolutePath || args.TargetPath || args.path || args.filePath || '').trim();
}

function resolveToolTargetPath(rawPath, workspaceRoot = '') {
  const clean = String(rawPath || '').trim();
  if (!clean) return '';
  if (path.isAbsolute(clean)) return path.resolve(clean);
  if (workspaceRoot && typeof workspaceRoot === 'string' && workspaceRoot.trim()) {
    return path.resolve(workspaceRoot.trim(), clean);
  }
  return path.resolve(clean);
}

/**
 * Парсит текст патча и извлекает блоки SEARCH / REPLACE
 * @param {string} patchText Текст патча, содержащий один или несколько блоков <<<<<<< SEARCH ... ======= ... >>>>>>> REPLACE
 * @returns {Array<{ search: string, replace: string }>} Список распарсенных блоков
 */
export function parseSearchReplaceBlocks(patchText) {
  if (!patchText || typeof patchText !== 'string') {
    return [];
  }

  const blocks = [];
  const cleanPatch = patchText.charCodeAt(0) === 0xFEFF ? patchText.slice(1) : patchText;
  const lineParts = cleanPatch.split(/(\r?\n)/);
  const searchMarkerRe = /^<{7}[ \t]*SEARCH[ \t]*$/;
  const sepMarkerRe = /^={7}[ \t]*$/;
  const replaceMarkerRe = /^>{7}[ \t]*REPLACE[ \t]*$/;

  let state = 'IDLE'; // 'IDLE' | 'IN_SEARCH' | 'IN_REPLACE'
  let searchChunks = [];
  let replaceChunks = [];
  let searchLineCount = 0;

  for (let i = 0; i < lineParts.length; i += 2) {
    const line = lineParts[i] ?? '';
    const eol = lineParts[i + 1] ?? '';

    if (searchMarkerRe.test(line)) {
      if (state !== 'IDLE') {
        throw new Error('Malformed SEARCH/REPLACE block: nested SEARCH marker before closing REPLACE');
      }
      state = 'IN_SEARCH';
      searchChunks = [];
      replaceChunks = [];
      searchLineCount = 0;
      continue;
    }

    if (state === 'IDLE') {
      if (replaceMarkerRe.test(line)) {
        throw new Error('Malformed SEARCH/REPLACE block: unexpected >>>>>>> REPLACE marker outside SEARCH block');
      }
      continue;
    }

    if (state === 'IN_SEARCH') {
      if (sepMarkerRe.test(line)) {
        state = 'IN_REPLACE';
        continue;
      }
      if (replaceMarkerRe.test(line)) {
        throw new Error('Malformed SEARCH/REPLACE block: missing ======= separator before REPLACE');
      }
      if (searchLineCount > 0) searchChunks.push(lineParts[i - 1] ?? '\n');
      searchChunks.push(line);
      searchLineCount += 1;
      continue;
    }

    if (state === 'IN_REPLACE') {
      if (replaceMarkerRe.test(line)) {
        blocks.push({
          search: searchChunks.join(''),
          replace: replaceChunks.join(''),
        });
        state = 'IDLE';
        searchChunks = [];
        replaceChunks = [];
        searchLineCount = 0;
        continue;
      }
      if (replaceChunks.length > 0) replaceChunks.push(lineParts[i - 1] ?? '\n');
      replaceChunks.push(line);
    }
  }

  if (state !== 'IDLE') {
    throw new Error('Malformed SEARCH/REPLACE block: unclosed block missing >>>>>>> REPLACE');
  }

  return blocks;
}

/**
 * Применяет SEARCH/REPLACE патч к строковому содержимому в ОЗУ (без записи на диск).
 * @param {string} originalContent Исходное содержимое
 * @param {string} patchText Текст патча с блоками SEARCH/REPLACE
 * @returns {{ nextContent: string, appliedBlocks: number }}
 */
export function computePatchedContent(originalContent, patchText) {
  if (typeof originalContent !== 'string') {
    throw new Error('Original content must be a string');
  }

  const blocks = parseSearchReplaceBlocks(patchText);
  if (blocks.length === 0) {
    throw new Error('No valid SEARCH/REPLACE blocks found');
  }

  // Определяем стиль переносов строк целевого текста
  const isCrlf = originalContent.includes('\r\n');
  const targetEol = isCrlf ? '\r\n' : '\n';

  let currentContent = originalContent;
  let fuzzySnappedBlocks = 0;

  for (let i = 0; i < blocks.length; i++) {
    const block = blocks[i];
    const blockIndex = i + 1;

    if (!block.search || !block.search.trim()) {
      throw new Error(`Block #${blockIndex} SEARCH cannot be empty or whitespace-only`);
    }

    // 1. Попытка точного совпадения с EOL целевого контента
    const searchTargetEol = block.search.replace(/\r\n/g, '\n').replace(/\r/g, '\n').replace(/\n/g, targetEol);
    const replaceTargetEol = block.replace.replace(/\r\n/g, '\n').replace(/\r/g, '\n').replace(/\n/g, targetEol);

    const firstIdx = currentContent.indexOf(searchTargetEol);
    if (firstIdx !== -1) {
      if (searchTargetEol.length > 0 && currentContent.indexOf(searchTargetEol, firstIdx + 1) !== -1) {
        const preview = block.search.slice(0, 80).replace(/\r?\n/g, '↵ ');
        throw new Error(`Block #${blockIndex} SEARCH matches multiple locations (add more context): "${preview}..."`);
      }
      // Functional replacer prevents JS $& / $$ / $` / $' corruption
      currentContent = currentContent.replace(searchTargetEol, () => replaceTargetEol);
      continue;
    }

    // 2. Резервная попытка: сквозная нормализация к LF
    const normalizedContent = currentContent.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    const normalizedSearch = block.search.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
    const normalizedReplace = block.replace.replace(/\r\n/g, '\n').replace(/\r/g, '\n');

    const normIdx = normalizedContent.indexOf(normalizedSearch);
    if (normIdx !== -1) {
      if (normalizedSearch.length > 0 && normalizedContent.indexOf(normalizedSearch, normIdx + 1) !== -1) {
        const preview = block.search.slice(0, 80).replace(/\r?\n/g, '↵ ');
        throw new Error(`Block #${blockIndex} SEARCH matches multiple locations (add more context): "${preview}..."`);
      }
      const updatedNormalized = normalizedContent.replace(normalizedSearch, () => normalizedReplace);
      currentContent = isCrlf ? updatedNormalized.replace(/\r?\n/g, '\r\n') : updatedNormalized;
      continue;
    }

    // 3. Fuzzy Indentation & Trailing-Whitespace Snap (AST/Token-line alignment)
    const contentLines = normalizedContent.split('\n');
    let searchLines = normalizedSearch.split('\n');
    while (searchLines.length > 1 && !searchLines[0].trim()) searchLines.shift();
    while (searchLines.length > 1 && !searchLines[searchLines.length - 1].trim()) searchLines.pop();

    const searchTrimmed = searchLines.map((l) => l.trim());
    const fuzzyHits = [];
    const maxPos = contentLines.length - searchLines.length;
    for (let pos = 0; pos <= maxPos; pos++) {
      let allMatch = true;
      for (let j = 0; j < searchLines.length; j++) {
        if (contentLines[pos + j].trim() !== searchTrimmed[j]) {
          allMatch = false;
          break;
        }
      }
      if (allMatch) {
        fuzzyHits.push(pos);
        if (fuzzyHits.length > 1) break;
      }
    }

    if (fuzzyHits.length > 1) {
      const preview = block.search.slice(0, 80).replace(/\r?\n/g, '↵ ');
      throw new Error(`Block #${blockIndex} SEARCH matches multiple locations (ambiguous indentation match): "${preview}..."`);
    }

    if (fuzzyHits.length === 1) {
      const matchStartIdx = fuzzyHits[0];
      const anchorOffset = Math.max(0, searchLines.findIndex((l) => l.trim().length > 0));
      const targetAnchorLine = contentLines[matchStartIdx + anchorOffset] || '';
      const searchAnchorLine = searchLines[anchorOffset] || '';
      const targetLead = (targetAnchorLine.match(/^[ \t]*/) || [''])[0];
      const searchLead = (searchAnchorLine.match(/^[ \t]*/) || [''])[0];
      const matchedSlice = contentLines.slice(matchStartIdx, matchStartIdx + searchLines.length);
      const matchedHasIndented = matchedSlice.some((l) => l.trim().length > 0 && /^[ \t]/.test(l));
      const usesTabs = targetLead.includes('\t')
        || (matchedHasIndented
          ? matchedSlice.some((l) => l.trim().length > 0 && /^\t/.test(l))
          : contentLines.some((l) => l.trim().length > 0 && /^\t/.test(l)));
      const targetIndentLen = targetLead.replace(/\t/g, '  ').length;
      const searchIndentLen = searchLead.replace(/\t/g, '  ').length;
      const indentDelta = targetIndentLen - searchIndentLen;

      // Detect indent step ratio (e.g. LLM writes 2-space indents for 4-space code)
      let indentScale = 1;
      for (let j = anchorOffset + 1; j < searchLines.length; j++) {
        if (!searchLines[j].trim() || !contentLines[matchStartIdx + j]?.trim()) continue;
        const tLen = ((contentLines[matchStartIdx + j].match(/^[ \t]*/) || [''])[0]).replace(/\t/g, '  ').length;
        const sLen = ((searchLines[j].match(/^[ \t]*/) || [''])[0]).replace(/\t/g, '  ').length;
        const tStep = tLen - targetIndentLen;
        const sStep = sLen - searchIndentLen;
        if (tStep > 0 && sStep > 0) {
          indentScale = tStep / sStep;
          break;
        }
      }

      let replaceLines = [];
      if (normalizedReplace !== '') {
        let rawRepLines = normalizedReplace.split('\n');
        while (rawRepLines.length > 1 && !rawRepLines[0].trim()) rawRepLines.shift();
        while (rawRepLines.length > 1 && !rawRepLines[rawRepLines.length - 1].trim()) rawRepLines.pop();
        replaceLines = rawRepLines.map((rLine) => {
          if (!rLine.trim()) return '';
          const rLead = (rLine.match(/^[ \t]*/) || [''])[0];
          const rBody = rLine.slice(rLead.length);
          const rLen = rLead.replace(/\t/g, '  ').length;
          const newLen = indentScale !== 1
            ? Math.max(0, Math.round(targetIndentLen + (rLen - searchIndentLen) * indentScale))
            : Math.max(0, rLen + indentDelta);
          const newLead = usesTabs
            ? '\t'.repeat(Math.floor(newLen / 2)) + ' '.repeat(newLen % 2)
            : ' '.repeat(newLen);
          return `${newLead}${rBody}`;
        });
      }

      contentLines.splice(matchStartIdx, searchLines.length, ...replaceLines);
      currentContent = contentLines.join(targetEol);
      fuzzySnappedBlocks++;
      continue;
    }

    // 4. Bitap + Blank-Line Elastic AST Heal (SOTA #5)
    try {
      if (loadCpuConfig().cpuSotaEngines !== false) {
        const healed = healSearchBlockBitapAst(normalizedContent, normalizedSearch, normalizedReplace);
        if (healed?.healed && typeof healed.nextContent === 'string') {
          currentContent = isCrlf ? healed.nextContent.replace(/\r?\n/g, '\r\n') : healed.nextContent;
          fuzzySnappedBlocks++;
          try {
            recordCpuCompressionSaving({
              kind: 'bitap_heal',
              savedChars: Math.min(4000, normalizedContent.length),
              latencyMs: 1.5,
            });
          } catch {}
          continue;
        }
      }
    } catch {}

    // Если блок не найден ни в исходном, ни в нормализованном, ни в нечётком виде
    const preview = block.search.slice(0, 120).replace(/\r?\n/g, '↵ ');
    throw new Error(
      `Block #${blockIndex} SEARCH not found: "${preview}..."`
    );
  }

  return {
    nextContent: currentContent,
    appliedBlocks: blocks.length,
    fuzzySnappedBlocks,
  };
}

/**
 * Применяет SEARCH/REPLACE патч к целевому файлу с поддержкой нормализации CRLF/LF
 * @param {string} filePath Путь к изменяемому файлу
 * @param {string} patchText Текст патча с блоками
 * @returns {{ ok: boolean, appliedBlocks: number, oldBytes: number, newBytes: number, savedOutputChars: number }}
 */
export function applySearchReplace(filePath, patchText) {
  const resolvedPath = path.resolve(filePath);
  if (!fs.existsSync(resolvedPath)) {
    throw new Error(`Target file not found: ${resolvedPath}`);
  }

  return withFileLockSync(resolvedPath, () => {
    const originalContent = fs.readFileSync(resolvedPath, 'utf8');
    const oldBytes = Buffer.byteLength(originalContent, 'utf8');

    const { nextContent: currentContent, appliedBlocks } = computePatchedContent(originalContent, patchText);

    // ПЕРЕД созданием tempPath и записью на диск вызываем проверку синтаксиса в ОЗУ
    const v = verifyContentSyntax(currentContent, resolvedPath);
    if (!v.valid) {
      throw new Error(`[Transactional Patch Aborted] Syntax error (${v.checker}) before disk write: ${v.error}`);
    }

    const newBytes = Buffer.byteLength(currentContent, 'utf8');
    const patchBytes = Buffer.byteLength(patchText, 'utf8');
    const savedOutputChars = Math.max(0, newBytes - patchBytes);

    // Атомарная запись через временный файл с ретраями на Windows-блокировках
    atomicWriteTextSync(resolvedPath, currentContent);

    return {
      ok: true,
      appliedBlocks,
      oldBytes,
      newBytes,
      savedOutputChars
    };
  });
}

function extractGoReceiverTypeName(signature = '') {
  const m = String(signature || '').match(/^func\s*\(([^)]+)\)\s*[A-Za-z0-9_]+\s*(?:\[[^\]]*\]\s*)?\(/);
  if (!m) return '';
  const recvClause = m[1].trim();
  const withoutGenerics = recvClause.replace(/\[[\s\S]*\]\s*$/, '').trim();
  const parts = withoutGenerics.split(/\s+/).filter(Boolean);
  if (parts.length === 0) return '';
  const rawType = parts[parts.length - 1].replace(/^\*+/, '').trim();
  const segs = rawType.split('.');
  return segs[segs.length - 1] || '';
}

function skipRustAngleBlock(str, startIdx) {
  if (str[startIdx] !== '<') return startIdx;
  let depth = 0;
  for (let i = startIdx; i < str.length; i++) {
    const ch = str[i];
    if (ch === '<') {
      depth += 1;
    } else if (ch === '>') {
      const prev = i > startIdx ? str[i - 1] : '';
      if (prev === '-' || prev === '=') continue;
      depth -= 1;
      if (depth === 0) return i + 1;
    }
  }
  return str.length;
}

function findTopLevelRustKeyword(str, keyword) {
  let angleDepth = 0;
  let parenDepth = 0;
  let bracketDepth = 0;
  const kwLen = keyword.length;
  const isIdent = (c) => Boolean(c) && /[A-Za-z0-9_]/.test(c);
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (ch === '<') {
      angleDepth += 1;
      continue;
    }
    if (ch === '>') {
      const prev = i > 0 ? str[i - 1] : '';
      if (prev !== '-' && prev !== '=' && angleDepth > 0) angleDepth -= 1;
      continue;
    }
    if (ch === '(') { parenDepth += 1; continue; }
    if (ch === ')') { if (parenDepth > 0) parenDepth -= 1; continue; }
    if (ch === '[') { bracketDepth += 1; continue; }
    if (ch === ']') { if (bracketDepth > 0) bracketDepth -= 1; continue; }
    if (
      angleDepth === 0 &&
      parenDepth === 0 &&
      bracketDepth === 0 &&
      str.startsWith(keyword, i) &&
      !isIdent(str[i - 1]) &&
      !isIdent(str[i + kwLen])
    ) {
      return i;
    }
  }
  return -1;
}

function extractRustImplTypeName(headerText = '') {
  let rest = String(headerText || '').replace(/\s+/g, ' ').trim();
  if (!rest) return '';
  if (rest.startsWith('<')) {
    rest = rest.slice(skipRustAngleBlock(rest, 0)).trim();
  }
  const whereIdx = findTopLevelRustKeyword(rest, 'where');
  if (whereIdx >= 0) {
    rest = rest.slice(0, whereIdx).trim();
  }
  const forIdx = findTopLevelRustKeyword(rest, 'for');
  if (forIdx >= 0) {
    rest = rest.slice(forIdx + 3).trim();
  }
  rest = rest.replace(/^(?:&\s*(?:'[A-Za-z_][A-Za-z0-9_]*\s+)?(?:mut\s+)?|\*(?:const|mut)\s+|dyn\s+)+/, '').trim();
  const ltIdx = rest.indexOf('<');
  if (ltIdx !== -1) {
    rest = rest.slice(0, ltIdx).trim();
  }
  const segs = rest.split('::').map((s) => s.trim()).filter(Boolean);
  const last = segs[segs.length - 1] || '';
  const idMatch = last.match(/^([A-Za-z_][A-Za-z0-9_]*)/);
  return idMatch ? idMatch[1] : '';
}

function findRustImplBlocks(content = '') {
  const src = String(content || '');
  const len = src.length;
  const blocks = [];
  const openImpls = [];
  let line = 1;
  let braceDepth = 0;
  let parenDepth = 0;
  let blockCommentDepth = 0;
  let inLineComment = false;
  let inString = false;
  let rawHashes = -1;
  let pendingImpl = null;
  let prevNonWs = '';
  let prevWord = '';
  let prevWordAtItemBoundary = true;
  const isIdent = (c) => Boolean(c) && /[A-Za-z0-9_]/.test(c);
  const isItemBoundaryChar = (c) => c === '' || c === '{' || c === '}' || c === ';' || c === ']';

  for (let i = 0; i < len; i++) {
    const ch = src[i];
    const next = i + 1 < len ? src[i + 1] : '';

    if (ch === '\n') {
      line += 1;
      inLineComment = false;
      if (pendingImpl) pendingImpl.headerChunks.push(' ');
      continue;
    }

    if (inLineComment) continue;

    if (blockCommentDepth > 0) {
      if (ch === '/' && next === '*') {
        blockCommentDepth += 1;
        i += 1;
      } else if (ch === '*' && next === '/') {
        blockCommentDepth -= 1;
        i += 1;
      }
      continue;
    }

    if (rawHashes >= 0) {
      if (ch === '"') {
        let hashes = 0;
        while (hashes < rawHashes && src[i + 1 + hashes] === '#') hashes += 1;
        if (hashes === rawHashes) {
          rawHashes = -1;
          i += hashes;
        }
      }
      continue;
    }

    if (inString) {
      if (ch === '\\') {
        i += 1;
      } else if (ch === '"') {
        inString = false;
      }
      continue;
    }

    // Comments
    if (ch === '/' && next === '/') {
      inLineComment = true;
      i += 1;
      continue;
    }
    if (ch === '/' && next === '*') {
      blockCommentDepth = 1;
      i += 1;
      continue;
    }

    // Raw string literals: r"...", r#"..."#, br#"..."#, cr#"..."#
    if (
      (ch === 'r' && !isIdent(src[i - 1])) ||
      ((ch === 'b' || ch === 'c') && next === 'r' && !isIdent(src[i - 1]))
    ) {
      const rPos = ch === 'r' ? i : i + 1;
      let j = rPos + 1;
      while (j < len && src[j] === '#') j += 1;
      if (src[j] === '"') {
        rawHashes = j - (rPos + 1);
        i = j;
        prevNonWs = '"';
        prevWord = '';
        continue;
      }
    }

    // Normal string literal
    if (ch === '"') {
      inString = true;
      prevNonWs = '"';
      prevWord = '';
      continue;
    }

    // Char literal vs lifetime ('a)
    if (ch === "'") {
      if (next === '\\') {
        let j = i + 2;
        while (j < len && j < i + 14 && src[j] !== "'" && src[j] !== '\n') j += 1;
        if (src[j] === "'") {
          i = j;
          prevNonWs = "'";
          prevWord = '';
          continue;
        }
      } else if (i + 2 < len && src[i + 2] === "'" && next !== '\n' && next !== '\r') {
        i += 2;
        prevNonWs = "'";
        prevWord = '';
        continue;
      }
    }

    if (pendingImpl) {
      if (ch === '{' && braceDepth === pendingImpl.baseDepth) {
        const typeName = extractRustImplTypeName(pendingImpl.headerChunks.join(''));
        if (typeName) {
          openImpls.push({ typeName, startLine: pendingImpl.startLine, openDepth: braceDepth });
        }
        pendingImpl = null;
        braceDepth += 1;
        prevNonWs = '{';
        prevWord = '';
        continue;
      }
      if (ch === ';' && braceDepth === pendingImpl.baseDepth) {
        pendingImpl = null;
        prevNonWs = ';';
        prevWord = '';
        continue;
      }
      pendingImpl.headerChunks.push(ch);
    }

    if (ch === '(') {
      parenDepth += 1;
      prevNonWs = '(';
      prevWord = '';
      continue;
    }
    if (ch === ')') {
      if (parenDepth > 0) parenDepth -= 1;
      prevNonWs = ')';
      prevWord = '';
      continue;
    }
    if (ch === '{') {
      braceDepth += 1;
      prevNonWs = '{';
      prevWord = '';
      continue;
    }
    if (ch === '}') {
      if (braceDepth > 0) braceDepth -= 1;
      if (openImpls.length > 0 && openImpls[openImpls.length - 1].openDepth === braceDepth) {
        const closed = openImpls.pop();
        blocks.push({ typeName: closed.typeName, startLine: closed.startLine, endLine: line });
      }
      prevNonWs = '}';
      prevWord = '';
      continue;
    }

    if (/[A-Za-z_]/.test(ch)) {
      let j = i + 1;
      while (j < len && isIdent(src[j])) j += 1;
      const word = src.slice(i, j);
      if (pendingImpl) {
        pendingImpl.headerChunks.push(src.slice(i + 1, j));
      } else if (
        word === 'impl' &&
        parenDepth === 0 &&
        (isItemBoundaryChar(prevNonWs) || ((prevWord === 'unsafe' || prevWord === 'default') && prevWordAtItemBoundary))
      ) {
        let k = j;
        while (k < len && (src[k] === ' ' || src[k] === '\t' || src[k] === '\r' || src[k] === '\n')) k += 1;
        if (k < len && (src[k] === '<' || /[A-Za-z_(&*]/.test(src[k]))) {
          pendingImpl = { startLine: line, baseDepth: braceDepth, headerChunks: [] };
        }
      }
      prevWordAtItemBoundary = isItemBoundaryChar(prevNonWs);
      prevWord = word;
      prevNonWs = src[j - 1];
      i = j - 1;
      continue;
    }

    if (ch !== ' ' && ch !== '\t' && ch !== '\r') {
      prevNonWs = ch;
      prevWord = '';
    }
  }

  return blocks;
}

/**
 * Replaces an AST-delimited symbol body (function, method, or class) in memory.
 * Supports `fnName` or `ClassName.methodName` selectors.
 * @param {string} originalContent
 * @param {string} symbolName
 * @param {string} replacementCode
 * @param {string} [filePath='file.mjs']
 * @returns {{ nextContent: string, symbol: string, startLine: number, endLine: number }}
 */
export function computeSymbolReplacement(originalContent, symbolName, replacementCode, filePath = 'file.mjs') {
  if (typeof originalContent !== 'string') {
    throw new Error('Original content must be a string');
  }
  const needle = String(symbolName || '').trim();
  if (!needle) {
    throw new Error('Symbol name cannot be empty');
  }
  if (typeof replacementCode !== 'string' || !replacementCode.trim()) {
    throw new Error('Replacement code cannot be empty');
  }

  const ext = path.extname(String(filePath || 'file.mjs')).toLowerCase() || '.mjs';
  const totalLines = originalContent.split(/\r?\n/).length;
  const syms = extractFileSymbolsWithRanges(ext, originalContent, { maxBlockLines: totalLines }) || [];
  let candidates = [];

  if (needle.includes('.')) {
    const [clsName, methName] = needle.split('.', 2);
    const cls = syms.find((s) => s.kind === 'class' && s.name === clsName);
    if (cls) {
      candidates = syms.filter(
        (s) => s.name === methName && s.startLine > cls.startLine && s.endLine <= cls.endLine
      );
    } else if (ext === '.go') {
      candidates = syms.filter(
        (s) => s.name === methName && extractGoReceiverTypeName(s.signature) === clsName
      );
    } else if (ext === '.rs') {
      const implBlocks = findRustImplBlocks(originalContent);
      candidates = syms.filter((s) => {
        if (s.kind !== 'function' || s.name !== methName) return false;
        let innermost = null;
        for (const blk of implBlocks) {
          if (blk.startLine <= s.startLine && s.endLine <= blk.endLine) {
            if (!innermost || (blk.endLine - blk.startLine) < (innermost.endLine - innermost.startLine)) {
              innermost = blk;
            }
          }
        }
        return Boolean(innermost && innermost.typeName === clsName);
      });
    }
  } else {
    candidates = syms.filter((s) => s.name === needle);
  }

  if (candidates.length === 0) {
    throw new Error(`Symbol "${needle}" not found in ${path.basename(filePath || 'file')}`);
  }
  if (candidates.length > 1) {
    throw new Error(`Symbol "${needle}" is ambiguous (${candidates.length} matches); use ClassName.methodName`);
  }

  const targetSym = candidates[0];
  const targetEol = originalContent.includes('\r\n') ? '\r\n' : '\n';
  const lines = originalContent.split(/\r?\n/);
  const sIdx = Math.max(0, Number(targetSym.startLine) - 1);
  const eIdx = Math.min(lines.length - 1, Math.max(sIdx, Number(targetSym.endLine) - 1));
  const repLines = replacementCode.replace(/\r\n/g, '\n').replace(/\r/g, '\n').replace(/\n+$/, '').split('\n');
  const nextLines = [...lines.slice(0, sIdx), ...repLines, ...lines.slice(eIdx + 1)];
  return {
    nextContent: nextLines.join(targetEol),
    symbol: targetSym.name,
    startLine: targetSym.startLine,
    endLine: targetSym.endLine,
  };
}

/**
 * Atomically replaces a symbol body by AST boundaries after in-RAM syntax verification.
 * @param {string} targetPath
 * @param {string} symbolName
 * @param {string} replacementCode
 * @returns {{ ok: boolean, symbol: string, startLine: number, endLine: number, oldBytes: number, newBytes: number }}
 */
export function applySymbolReplacement(targetPath, symbolName, replacementCode) {
  const resolvedPath = path.resolve(targetPath);
  if (!fs.existsSync(resolvedPath)) {
    throw new Error(`Target file not found: ${resolvedPath}`);
  }

  return withFileLockSync(resolvedPath, () => {
    const originalContent = fs.readFileSync(resolvedPath, 'utf8');
    const oldBytes = Buffer.byteLength(originalContent, 'utf8');
    const { nextContent, symbol, startLine, endLine } = computeSymbolReplacement(
      originalContent,
      symbolName,
      replacementCode,
      resolvedPath
    );

    const v = verifyContentSyntax(nextContent, resolvedPath);
    if (!v.valid) {
      throw new Error(`[Symbol Patch Aborted] Syntax error (${v.checker}) before disk write: ${v.error}`);
    }

    const newBytes = Buffer.byteLength(nextContent, 'utf8');
    atomicWriteTextSync(resolvedPath, nextContent);

    return { ok: true, symbol, startLine, endLine, oldBytes, newBytes };
  });
}

/**
 * Моделирует применение правок инструментов edit_file или write_file исключительно в ОЗУ
 * и проверяет валидность синтаксиса до фактической записи на диск.
 * @param {string} toolName Имя вызываемого инструмента ('edit_file' | 'write_file')
 * @param {object} [args={}] Аргументы инструмента
 * @returns {{ valid: boolean, checked: boolean, checker?: string, error?: string|null, simulatedContent: string|null }}
 */
function isSystemCacheOrBrainPath(filePath, { allowBrainScratchCheck = false } = {}) {
  const normPath = String(filePath || '').replace(/\\/g, '/');
  if (/(?:^|\/)(?:\.cache|\.system_generated)(?:\/|$)/i.test(normPath)) {
    return true;
  }
  const isBrainArtifact = /(?:^|\/)(?:\.gemini\/)?antigravity(?:-ide|-cli)?\/brain\//i.test(normPath);
  if (!isBrainArtifact) return false;
  if (allowBrainScratchCheck && /\/brain\/[^/]+\/scratch\//i.test(normPath)) {
    return false;
  }
  return true;
}

function isProjectScratchPath(filePath, workspaceRoot = '') {
  const baseRoot = (workspaceRoot && typeof workspaceRoot === 'string' && workspaceRoot.trim())
    ? path.resolve(workspaceRoot.trim())
    : process.cwd();
  const absTarget = resolveToolTargetPath(filePath, baseRoot);
  if (!absTarget) return false;
  const rel = path.relative(baseRoot, absTarget).replace(/\\/g, '/').toLowerCase();
  return rel === 'scratch' || rel.startsWith('scratch/');
}

export function simulateToolEditInMemory(toolName, args = {}, opts = {}) {
  if (!args || typeof args !== 'object') {
    return { valid: true, checked: false, checker: 'none', error: null, simulatedContent: null };
  }

  const filePath = extractToolFilePath(args);
  if (typeof filePath !== 'string' || !filePath || filePath.includes('\0')) {
    return { valid: true, checked: false, checker: 'none', error: null, simulatedContent: null };
  }
  const wsRoot = opts?.workspaceRoot || args.WorkspaceRoot || args.workspaceRoot || '';
  const resolvedPath = resolveToolTargetPath(filePath, wsRoot);
  if (isSystemCacheOrBrainPath(resolvedPath, { allowBrainScratchCheck: true })) {
    return { valid: true, checked: false, checker: 'none', error: null, simulatedContent: null };
  }

  // Если edit_file и заданы Path, Target, Replacement
  if (toolName === 'edit_file' && filePath && args.Target !== undefined && args.Replacement !== undefined) {
    const targetStr = String(args.Target);
    if (!targetStr) {
      return { valid: true, checked: false, checker: 'none', error: null, simulatedContent: null };
    }
    if (fs.existsSync(resolvedPath)) {
      try {
        const current = fs.readFileSync(resolvedPath, 'utf8');
        const isCrlf = current.includes('\r\n');
        const normCurrent = current.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
        const normTarget = targetStr.replace(/\r\n/g, '\n').replace(/\r/g, '\n');
        const normRepl = String(args.Replacement).replace(/\r\n/g, '\n').replace(/\r/g, '\n');
        const rawStart = args.StartLine ?? args.startLine;
        const rawEnd = args.EndLine ?? args.endLine;
        const startLine = Number.isFinite(Number(rawStart)) && Number(rawStart) >= 1 ? Math.floor(Number(rawStart)) : null;
        const endLine = Number.isFinite(Number(rawEnd)) && Number(rawEnd) >= 1 ? Math.floor(Number(rawEnd)) : null;
        const allowMultiple = args.AllowMultiple === true || args.allowMultiple === true;
        let simulatedContent = null;

        if (startLine !== null || endLine !== null) {
          const lineStarts = [0];
          for (let i = 0; i < normCurrent.length; i++) {
            if (normCurrent.charCodeAt(i) === 10) lineStarts.push(i + 1);
          }
          const totalLines = lineStarts.length;
          const validBounds =
            (startLine === null || startLine <= totalLines) &&
            (startLine === null || endLine === null || endLine >= startLine);
          if (validBounds) {
            const sLine = startLine !== null ? startLine : 1;
            const eLine = endLine !== null ? Math.min(totalLines, endLine) : totalLines;
            const winStart = lineStarts[sLine - 1];
            const winEnd = eLine < totalLines ? lineStarts[eLine] : normCurrent.length;
            const windowSlice = normCurrent.slice(winStart, winEnd);
            const firstRel = windowSlice.indexOf(normTarget);
            if (firstRel !== -1) {
              const secondRel = windowSlice.indexOf(normTarget, firstRel + 1);
              if (secondRel === -1) {
                const absIdx = winStart + firstRel;
                const replaced = normCurrent.slice(0, absIdx) + normRepl + normCurrent.slice(absIdx + normTarget.length);
                simulatedContent = isCrlf ? replaced.replace(/\n/g, '\r\n') : replaced;
              } else if (allowMultiple) {
                const replacedWindow = windowSlice.split(normTarget).join(normRepl);
                const replaced = normCurrent.slice(0, winStart) + replacedWindow + normCurrent.slice(winEnd);
                simulatedContent = isCrlf ? replaced.replace(/\n/g, '\r\n') : replaced;
              }
            }
          }
        } else {
          const firstIdx = normCurrent.indexOf(normTarget);
          if (firstIdx !== -1) {
            const secondIdx = normCurrent.indexOf(normTarget, firstIdx + 1);
            if (secondIdx === -1) {
              const replaced = normCurrent.slice(0, firstIdx) + normRepl + normCurrent.slice(firstIdx + normTarget.length);
              simulatedContent = isCrlf ? replaced.replace(/\n/g, '\r\n') : replaced;
            } else if (allowMultiple) {
              const replaced = normCurrent.split(normTarget).join(normRepl);
              simulatedContent = isCrlf ? replaced.replace(/\n/g, '\r\n') : replaced;
            }
          }
        }
        if (simulatedContent !== null) {
          const verdict = verifyContentSyntax(simulatedContent, resolvedPath);
          return {
            ...verdict,
            simulatedContent
          };
        }
      } catch (err) {
        return {
          valid: false,
          checked: true,
          checker: 'simulateToolEdit-fs',
          error: err.message,
          simulatedContent: null
        };
      }
    }
  }

  // Если write_file и заданы Path и Content (включая Append: true)
  if (toolName === 'write_file' && filePath && args.Content !== undefined) {
    let contentStr = String(args.Content);
    if (args.Append === true && fs.existsSync(resolvedPath)) {
      try {
        const existingContent = fs.readFileSync(resolvedPath, 'utf8');
        contentStr = existingContent + contentStr;
      } catch (err) {
        return {
          valid: false,
          checked: true,
          checker: 'simulateToolEdit-fs',
          error: err.message,
          simulatedContent: null
        };
      }
    }
    const verdict = verifyContentSyntax(contentStr, resolvedPath);
    return {
      ...verdict,
      simulatedContent: contentStr
    };
  }

  return { valid: true, checked: false, checker: 'none', error: null, simulatedContent: null };
}

/**
 * Проверяет операцию перезаписи инструмента write_file на превышение лимита строк
 * @param {string} toolName Имя вызываемого инструмента
 * @param {object} [args={}] Аргументы инструмента
 * @param {object} [state={}] Состояние маршрутизатора
 * @returns {{ decision: string, warning?: string, overLimit?: boolean, lineCount?: number }}
 */
export function checkOverwriteGuard(toolName, args = {}, state = {}) {
  if (state?.diffOnly === false) {
    return { decision: 'allow' };
  }

  const rawPath = extractToolFilePath(args);
  const isOverwrite = Boolean(args && typeof args === 'object' && (args.Overwrite === true || args.overwrite === true));
  if (toolName === 'write_file' && isOverwrite && rawPath) {
    const wsRoot = state?.workspaceRoot || args.WorkspaceRoot || args.workspaceRoot || '';
    const resolvedPath = resolveToolTargetPath(rawPath, wsRoot);
    const normPath = resolvedPath.replace(/\\/g, '/');

    // Пропускаем системные артефакты brain, кэш и локальный scratch/ текущего воркспейса
    if (isSystemCacheOrBrainPath(normPath, { allowBrainScratchCheck: false }) || isProjectScratchPath(resolvedPath, wsRoot)) {
      return { decision: 'allow', overLimit: false };
    }

    const maxLines = Math.max(20, Number(state?.diffOnlyMaxLines) || 50);

    try {
      if (fs.existsSync(resolvedPath)) {
        const content = fs.readFileSync(resolvedPath, 'utf8');
        const lineCount = content.split(/\r?\n/).length;

        if (lineCount > maxLines) {
          const resolvedKey = process.platform === 'win32' ? resolvedPath.toLowerCase() : resolvedPath;
          const now = Date.now();
          let confirmedRetry = false;
          try {
            updateJsonAtomicSync(getOverwriteGuardFile(), () => ({ warned: {} }), (st) => {
              const warned = (st && typeof st.warned === 'object' && !Array.isArray(st.warned)) ? { ...st.warned } : {};
              for (const [k, ts] of Object.entries(warned)) {
                if (!Number.isFinite(ts) || now - ts > OVERWRITE_CONFIRM_TTL_MS) {
                  delete warned[k];
                }
              }
              const prevTs = Object.hasOwn(warned, resolvedKey) ? Number(warned[resolvedKey]) : 0;
              if (prevTs > 0 && now - prevTs <= OVERWRITE_CONFIRM_TTL_MS) {
                confirmedRetry = true;
                delete warned[resolvedKey];
              } else {
                warned[resolvedKey] = now;
              }
              return { warned };
            });
          } catch {
            confirmedRetry = false;
          }

          if (!confirmedRetry) {
            return {
              decision: 'deny',
              overLimit: true,
              lineCount,
              reason: `⚠️ [Diff-Only Guard] File ${path.basename(rawPath)} has ${lineCount}L (>${maxLines}L). Use edit_file / diff-patcher instead of full write_file(Overwrite:true), or retry write_file once within 3 min to confirm full replacement.`,
            };
          }

          return {
            decision: 'allow',
            warning: `File >${maxLines}L (${lineCount}L) full-overwritten after confirmation; use edit_file or diff-patcher.`,
            overLimit: true,
            lineCount,
          };
        }
      }
    } catch {
      // Игнорируем ошибки чтения отсутствующих файлов
    }
  }

  return { decision: 'allow', overLimit: false };
}

// Запуск напрямую из командной строки: node core/diff-patcher.mjs <targetFile> <patchFile>
if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const targetFile = process.argv[2];
  const patchFile = process.argv[3];

  if (!targetFile || !patchFile) {
    console.error('Usage: node core/diff-patcher.mjs <targetFile> <patchFile>');
    process.exit(1);
  }

  try {
    const patchContent = fs.readFileSync(patchFile, 'utf8');
    const result = applySearchReplace(targetFile, patchContent);
    console.log(`[OK] Applied ${result.appliedBlocks} blocks to ${targetFile} (${result.oldBytes}->${result.newBytes}B)`);
  } catch (err) {
    console.error(`[ERR] Failed to apply patch: ${err.message}`);
    process.exit(1);
  }
}
