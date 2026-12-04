#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

function escapeRegex(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

const REGEX_PREFIX_KEYWORDS = new Set([
  'return', 'throw', 'case', 'in', 'of', 'typeof', 'delete',
  'void', 'await', 'yield', 'else', 'do', 'new', 'instanceof',
]);
const CONTROL_HEADER_KEYWORDS = new Set(['if', 'while', 'for', 'with']);
const AWAIT_KEYWORD_SET = new Set(['await']);
const FOR_KEYWORD_SET = new Set(['for']);

function endsWithKeyword(str, keywordSet) {
  const trimmed = String(str || '').replace(/[ \t]+$/, '');
  const m = trimmed.match(/([A-Za-z0-9_$]+)$/);
  if (!m || !keywordSet.has(m[1])) return false;
  const beforeWord = trimmed.slice(0, trimmed.length - m[1].length).replace(/[ \t]+$/, '');
  const prev = beforeWord.slice(-1);
  if (prev === '.' || prev === '#') return false;
  return true;
}

function endsWithControlHeader(code) {
  const trimmed = String(code || '').replace(/[ \t]+$/, '');
  if (!trimmed.endsWith(')')) return false;
  let depth = 0;
  let openIdx = -1;
  for (let k = trimmed.length - 1; k >= 0; k--) {
    const ch = trimmed[k];
    if (ch === ')') depth++;
    else if (ch === '(') {
      depth--;
      if (depth === 0) {
        openIdx = k;
        break;
      }
    }
  }
  if (openIdx < 0) return false;
  const prefix = trimmed.slice(0, openIdx);
  if (endsWithKeyword(prefix, CONTROL_HEADER_KEYWORDS)) return true;
  if (endsWithKeyword(prefix, AWAIT_KEYWORD_SET)) {
    const beforeAwait = prefix.replace(/[ \t]+$/, '').slice(0, -5);
    return endsWithKeyword(beforeAwait, FOR_KEYWORD_SET);
  }
  return false;
}

function endsWithValueExpression(code) {
  const trimmed = String(code || '').replace(/[ \t]+$/, '');
  if (!trimmed) return false;
  const lastCh = trimmed.slice(-1);
  if (lastCh === ']' || lastCh === '\'' || lastCh === '"' || lastCh === '`') return true;
  if (lastCh === ')') {
    return !endsWithControlHeader(trimmed);
  }
  if (trimmed.endsWith('++') || trimmed.endsWith('--')) return true;
  if (/[A-Za-z0-9_$]/.test(lastCh)) {
    return !endsWithKeyword(trimmed, REGEX_PREFIX_KEYWORDS);
  }
  return false;
}

function canStartRegexLiteral(beforeOnLine, prevNonEmptyCode = '') {
  const before = String(beforeOnLine || '').replace(/[ \t]+$/, '');
  if (!before) {
    return !endsWithValueExpression(prevNonEmptyCode);
  }
  if (before.endsWith('++') || before.endsWith('--')) return false;
  const prevCh = before.slice(-1);
  if (prevCh === ')') {
    return endsWithControlHeader(before);
  }
  if (prevCh === '>') {
    return before.endsWith('=>') || /(?:^|[\s>])>$/.test(before);
  }
  if ('=(,:!&|?+-*%~^<;{}['.includes(prevCh)) return true;
  if (endsWithKeyword(before, REGEX_PREFIX_KEYWORDS)) return true;
  return false;
}

function findRegexLiteralEnd(rawLine, startIdx) {
  let inClass = false;
  for (let k = startIdx + 1; k < rawLine.length; k++) {
    const rc = rawLine[k];
    if (rc === '\\') {
      if (k + 1 >= rawLine.length) return -1;
      k++;
      continue;
    }
    if (rc === '[') {
      inClass = true;
    } else if (rc === ']') {
      inClass = false;
    } else if (rc === '/' && !inClass) {
      const after = rawLine[k + 1];
      if (after === '*') return -1;
      if (after === '/') {
        const after2 = rawLine[k + 2];
        if (after2 === '/' || after2 === '*') {
          const body = rawLine.slice(startIdx + 1, k);
          if (!body || /^[ \t]|[ \t;]$/.test(body) || body.includes(';')) return -1;
          return k;
        }
        return -1;
      }
      return k;
    }
  }
  return -1;
}

function findEnclosingScopesForIndices(lines, targetIndices, scannedCodeLines = null) {
  const result = new Map();
  if (!Array.isArray(targetIndices) || targetIndices.length === 0) return result;
  const targetSet = new Set(targetIndices);
  let maxTargetIdx = -1;
  for (const idx of targetIndices) {
    if (idx > maxTargetIdx) maxTargetIdx = idx;
  }
  if (maxTargetIdx < 0) return result;

  const codeLines = Array.isArray(scannedCodeLines) ? scannedCodeLines : scanJsCodeLines(lines);
  const scopePattern = /^\s*(?:(?:export\s+)?(?:default\s+)?(?:async\s+)?function\b|(?:export\s+)?(?:default\s+)?(?:abstract\s+)?class\b|(?:export\s+)?(?:const|let|var)\s+[A-Za-z0-9_$]+\s*=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z0-9_$]+)\s*=>|(?!(?:if|for|while|switch|catch|else|return|throw|await|new|yield|case|try|do|finally)\b)(?:(?:public|private|protected|static|readonly|override|async|get|set)\s+)*(?:\*\s*)?[A-Za-z0-9_$]+\s*\([^)]*\)\s*(?::\s*[^;\n{]+)?\s*\{)/;
  const arrowScopeRe = /^\s*(?:export\s+)?(?:const|let|var)\s+[A-Za-z0-9_$]+\s*=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z0-9_$]+)\s*=>/;
  const controlFlowStartRe = /^\s*(?:if|else|for|while|switch|try|catch|finally|do)\b/;
  let depth = 0;
  let pendingScope = null;
  let pendingParenDepth = 0;
  const scopeStack = [];

  for (let i = 0; i <= maxTargetIdx && i < lines.length; i++) {
    const rawLine = lines[i];
    const codeLine = codeLines[i] ?? '';
    const trimmedCode = codeLine.trim();
    if (trimmedCode) {
      if (pendingScope && pendingParenDepth === 0 && controlFlowStartRe.test(codeLine)) {
        pendingScope = null;
      }
      if (scopePattern.test(codeLine)) {
        pendingScope = {
          lineNum: i + 1,
          code: rawLine.trim(),
          isArrow: arrowScopeRe.test(codeLine),
        };
        pendingParenDepth = 0;
      }
    }
    let scopeAtMatch = scopeStack.length > 0 ? scopeStack[scopeStack.length - 1] : null;

    for (let j = 0; j < codeLine.length; j++) {
      const ch = codeLine[j];
      if (pendingScope) {
        if (ch === '(') pendingParenDepth++;
        else if (ch === ')') pendingParenDepth = Math.max(0, pendingParenDepth - 1);
        else if (ch === ';' && pendingParenDepth === 0) {
          pendingScope = null;
        }
      }
      if (ch === '{') {
        depth++;
        if (pendingScope && pendingParenDepth === 0) {
          const entry = { openDepth: depth, lineNum: pendingScope.lineNum, code: pendingScope.code };
          scopeStack.push(entry);
          pendingScope = null;
          scopeAtMatch = entry;
        }
      } else if (ch === '}') {
        while (scopeStack.length > 0 && scopeStack[scopeStack.length - 1].openDepth >= depth) {
          scopeStack.pop();
        }
        depth = Math.max(0, depth - 1);
      }
    }

    if (targetSet.has(i)) {
      const top = scopeStack.length > 0 ? scopeStack[scopeStack.length - 1] : scopeAtMatch;
      result.set(i, top ? { lineNum: top.lineNum, code: top.code } : null);
    }
    if (trimmedCode && pendingScope && pendingParenDepth === 0) {
      if (pendingScope.isArrow) {
        const lastArrowIdx = trimmedCode.lastIndexOf('=>');
        const afterArrow = lastArrowIdx >= 0 ? trimmedCode.slice(lastArrowIdx + 2).trim() : trimmedCode;
        if (afterArrow.length > 0) {
          pendingScope = null;
        }
      } else if (
        !/[,(\\)>:=\s]\s*$/.test(trimmedCode) &&
        !/\)\s*$/.test(trimmedCode) &&
        i > pendingScope.lineNum - 1
      ) {
        pendingScope = null;
      }
    }
  }
  return result;
}

function makeIdentRegex(escapedSym, flags = '') {
  return new RegExp(`(?<![A-Za-z0-9_$])${escapedSym}(?![A-Za-z0-9_$])`, flags);
}

function hasSymbolInBranchCondition(codeLine, idRe) {
  const kwRe = /\b(?:else\s+if|if|switch|while|for)\s*\(/g;
  let km;
  while ((km = kwRe.exec(codeLine)) !== null) {
    let depth = 1;
    let start = km.index + km[0].length;
    let i = start;
    let inQuote = null;
    let esc = false;
    while (i < codeLine.length && depth > 0) {
      const ch = codeLine[i];
      if (inQuote) {
        if (esc) esc = false;
        else if (ch === '\\') esc = true;
        else if (ch === inQuote) inQuote = null;
      } else if (ch === '\'' || ch === '"' || ch === '`') {
        inQuote = ch;
      } else if (ch === '(') {
        depth++;
      } else if (ch === ')') {
        depth--;
      }
      i++;
    }
    const header = codeLine.slice(start, depth === 0 ? i - 1 : i);
    if (idRe.test(header)) return true;
  }
  return false;
}

const NON_METHOD_KEYWORDS = new Set([
  'if', 'else', 'for', 'while', 'switch', 'catch', 'with', 'return',
  'throw', 'await', 'yield', 'case', 'typeof', 'delete', 'void', 'new', 'do', 'try', 'finally',
]);

function findMatchingDelimiter(str, openIdx, openCh, closeCh) {
  let depth = 0;
  let inQuote = null;
  let esc = false;
  for (let i = openIdx; i < str.length; i++) {
    const ch = str[i];
    if (inQuote) {
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === inQuote) inQuote = null;
      continue;
    }
    if (ch === '\'' || ch === '"' || ch === '`') {
      inQuote = ch;
    } else if (ch === openCh) {
      depth++;
    } else if (ch === closeCh) {
      depth--;
      if (depth === 0) return i;
    }
  }
  return -1;
}

function splitTopLevelItems(str, { trackTypeAngles = false } = {}) {
  const parts = [];
  let start = 0;
  let parenDepth = 0;
  let braceDepth = 0;
  let bracketDepth = 0;
  let angleDepth = 0;
  let inType = false;
  let inQuote = null;
  let esc = false;

  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (inQuote) {
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === inQuote) inQuote = null;
      continue;
    }
    if (ch === '\'' || ch === '"' || ch === '`') {
      inQuote = ch;
      continue;
    }
    if (ch === '(') parenDepth++;
    else if (ch === ')') parenDepth = Math.max(0, parenDepth - 1);
    else if (ch === '{') braceDepth++;
    else if (ch === '}') braceDepth = Math.max(0, braceDepth - 1);
    else if (ch === '[') bracketDepth++;
    else if (ch === ']') bracketDepth = Math.max(0, bracketDepth - 1);
    else if (trackTypeAngles && parenDepth === 0 && braceDepth === 0 && bracketDepth === 0) {
      if (ch === ':' && !inType) {
        inType = true;
      } else if (inType && ch === '<') {
        angleDepth++;
      } else if (inType && ch === '>' && str[i - 1] !== '=') {
        angleDepth = Math.max(0, angleDepth - 1);
      } else if (ch === '=' && str[i + 1] !== '=' && str[i + 1] !== '>' && str[i - 1] !== '=' && str[i - 1] !== '!' && str[i - 1] !== '<' && str[i - 1] !== '>' && angleDepth === 0) {
        inType = false;
      }
    }

    if (ch === ',' && parenDepth === 0 && braceDepth === 0 && bracketDepth === 0 && angleDepth === 0) {
      parts.push(str.slice(start, i));
      start = i + 1;
      inType = false;
    }
  }
  parts.push(str.slice(start));
  return parts;
}

function stripTopLevelDefault(str) {
  let parenDepth = 0;
  let braceDepth = 0;
  let bracketDepth = 0;
  let inQuote = null;
  let esc = false;
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (inQuote) {
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === inQuote) inQuote = null;
      continue;
    }
    if (ch === '\'' || ch === '"' || ch === '`') {
      inQuote = ch;
      continue;
    }
    if (ch === '(') parenDepth++;
    else if (ch === ')') parenDepth = Math.max(0, parenDepth - 1);
    else if (ch === '{') braceDepth++;
    else if (ch === '}') braceDepth = Math.max(0, braceDepth - 1);
    else if (ch === '[') bracketDepth++;
    else if (ch === ']') bracketDepth = Math.max(0, bracketDepth - 1);
    else if (
      ch === '=' &&
      parenDepth === 0 &&
      braceDepth === 0 &&
      bracketDepth === 0 &&
      str[i + 1] !== '=' &&
      str[i + 1] !== '>' &&
      str[i - 1] !== '=' &&
      str[i - 1] !== '!' &&
      str[i - 1] !== '<' &&
      str[i - 1] !== '>'
    ) {
      return str.slice(0, i);
    }
  }
  return str;
}

function findTopLevelColon(str) {
  let parenDepth = 0;
  let braceDepth = 0;
  let bracketDepth = 0;
  let inQuote = null;
  let esc = false;
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (inQuote) {
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === inQuote) inQuote = null;
      continue;
    }
    if (ch === '\'' || ch === '"' || ch === '`') {
      inQuote = ch;
      continue;
    }
    if (ch === '(') parenDepth++;
    else if (ch === ')') parenDepth = Math.max(0, parenDepth - 1);
    else if (ch === '{') braceDepth++;
    else if (ch === '}') braceDepth = Math.max(0, braceDepth - 1);
    else if (ch === '[') bracketDepth++;
    else if (ch === ']') bracketDepth = Math.max(0, bracketDepth - 1);
    else if (ch === ':' && parenDepth === 0 && braceDepth === 0 && bracketDepth === 0) {
      return i;
    }
  }
  return -1;
}

function extractBindingNamesFromPattern(rawPattern, outSet) {
  let s = String(rawPattern || '').trim();
  if (!s) return;
  if (s.startsWith('...')) s = s.slice(3).trim();
  if (!s) return;

  if (s[0] === '[') {
    const closeIdx = findMatchingDelimiter(s, 0, '[', ']');
    const inner = closeIdx >= 0 ? s.slice(1, closeIdx) : s.slice(1);
    for (const item of splitTopLevelItems(inner)) {
      extractBindingNamesFromPattern(stripTopLevelDefault(item), outSet);
    }
    return;
  }

  if (s[0] === '{') {
    const closeIdx = findMatchingDelimiter(s, 0, '{', '}');
    const inner = closeIdx >= 0 ? s.slice(1, closeIdx) : s.slice(1);
    for (const prop of splitTopLevelItems(inner)) {
      const trimmedProp = prop.trim();
      if (!trimmedProp) continue;
      if (trimmedProp.startsWith('...')) {
        extractBindingNamesFromPattern(trimmedProp.slice(3), outSet);
        continue;
      }
      const beforeDefault = stripTopLevelDefault(trimmedProp);
      const colonIdx = findTopLevelColon(beforeDefault);
      if (colonIdx >= 0) {
        extractBindingNamesFromPattern(beforeDefault.slice(colonIdx + 1), outSet);
      } else {
        extractBindingNamesFromPattern(beforeDefault, outSet);
      }
    }
    return;
  }

  const m = /^([A-Za-z_$][A-Za-z0-9_$]*)/.exec(s);
  if (m) outSet.add(m[1]);
}

function extractFunctionDeclBindings(codeLine) {
  const bindings = new Set();
  const fnRe = /\bfunction\b(?:\s*\*\s*([A-Za-z_$][A-Za-z0-9_$]*)?|\s+([A-Za-z_$][A-Za-z0-9_$]*))?/g;
  let fm;
  while ((fm = fnRe.exec(codeLine)) !== null) {
    const fnName = fm[1] || fm[2];
    if (fnName) bindings.add(fnName);
    let idx = fm.index + fm[0].length;
    while (idx < codeLine.length && /\s/.test(codeLine[idx])) idx++;
    if (codeLine[idx] === '<') {
      const closeAngle = findMatchingDelimiter(codeLine, idx, '<', '>');
      if (closeAngle >= 0) {
        idx = closeAngle + 1;
        while (idx < codeLine.length && /\s/.test(codeLine[idx])) idx++;
      }
    }
    if (codeLine[idx] === '(') {
      const closeIdx = findMatchingDelimiter(codeLine, idx, '(', ')');
      const paramList = closeIdx >= 0 ? codeLine.slice(idx + 1, closeIdx) : codeLine.slice(idx + 1);
      for (const rawParam of splitTopLevelItems(paramList, { trackTypeAngles: true })) {
        const beforeDefault = stripTopLevelDefault(rawParam);
        extractBindingNamesFromPattern(beforeDefault, bindings);
      }
    }
  }
  const classRe = /\bclass\s+([A-Za-z_$][A-Za-z0-9_$]*)/g;
  let cm;
  while ((cm = classRe.exec(codeLine)) !== null) {
    if (cm[1]) bindings.add(cm[1]);
  }
  return bindings;
}

function extractVarDeclBindings(codeLine) {
  const bindings = new Set();
  const declKwRe = /(?<![.#A-Za-z0-9_$])\b(?:const|let|var)\b/g;
  let dm;
  while ((dm = declKwRe.exec(codeLine)) !== null) {
    let i = dm.index + dm[0].length;
    while (i < codeLine.length) {
      while (i < codeLine.length && /\s/.test(codeLine[i])) i++;
      if (i >= codeLine.length) break;

      const lhsStart = i;
      let parenDepth = 0;
      let braceDepth = 0;
      let bracketDepth = 0;
      let inQuote = null;
      let esc = false;
      let stopReason = 'eol';

      while (i < codeLine.length) {
        const ch = codeLine[i];
        if (inQuote) {
          if (esc) esc = false;
          else if (ch === '\\') esc = true;
          else if (ch === inQuote) inQuote = null;
          i++;
          continue;
        }
        if (ch === '\'' || ch === '"' || ch === '`') {
          inQuote = ch;
          i++;
          continue;
        }
        if (ch === '(') parenDepth++;
        else if (ch === ')') {
          if (parenDepth === 0) {
            stopReason = 'end';
            break;
          }
          parenDepth--;
        } else if (ch === '{') braceDepth++;
        else if (ch === '}') {
          if (braceDepth === 0) {
            stopReason = 'end';
            break;
          }
          braceDepth--;
        } else if (ch === '[') bracketDepth++;
        else if (ch === ']') bracketDepth = Math.max(0, bracketDepth - 1);
        else if (parenDepth === 0 && braceDepth === 0 && bracketDepth === 0) {
          if (ch === '=' && codeLine[i + 1] !== '=' && codeLine[i + 1] !== '>') {
            stopReason = 'eq';
            break;
          }
          if (ch === ',') {
            stopReason = 'comma';
            break;
          }
          if (ch === ';') {
            stopReason = 'end';
            break;
          }
          if (
            (ch === 'o' || ch === 'i') &&
            (i === lhsStart || !/[A-Za-z0-9_$]/.test(codeLine[i - 1]))
          ) {
            const kw = codeLine.slice(i, i + 2);
            if ((kw === 'of' || kw === 'in') && !/[A-Za-z0-9_$]/.test(codeLine[i + 2] || '')) {
              stopReason = 'for_iter';
              break;
            }
          }
        }
        i++;
      }

      const lhs = codeLine.slice(lhsStart, i).trim();
      if (lhs) extractBindingNamesFromPattern(lhs, bindings);

      if (stopReason === 'eq') {
        i++;
        let initParen = 0;
        let initBrace = 0;
        let initBracket = 0;
        let initQuote = null;
        let initEsc = false;
        let afterInit = 'eol';
        while (i < codeLine.length) {
          const ch = codeLine[i];
          if (initQuote) {
            if (initEsc) initEsc = false;
            else if (ch === '\\') initEsc = true;
            else if (ch === initQuote) initQuote = null;
            i++;
            continue;
          }
          if (ch === '\'' || ch === '"' || ch === '`') {
            initQuote = ch;
            i++;
            continue;
          }
          if (ch === '(') initParen++;
          else if (ch === ')') {
            if (initParen === 0) { afterInit = 'end'; break; }
            initParen--;
          } else if (ch === '{') initBrace++;
          else if (ch === '}') {
            if (initBrace === 0) { afterInit = 'end'; break; }
            initBrace--;
          } else if (ch === '[') initBracket++;
          else if (ch === ']') initBracket = Math.max(0, initBracket - 1);
          else if (initParen === 0 && initBrace === 0 && initBracket === 0) {
            if (ch === ',') { afterInit = 'comma'; i++; break; }
            if (ch === ';') { afterInit = 'end'; break; }
          }
          i++;
        }
        if (afterInit !== 'comma') break;
      } else if (stopReason === 'comma') {
        i++;
      } else {
        break;
      }
    }
  }
  return bindings;
}

function skipOptionalTsReturnType(str, startIdx) {
  let i = startIdx;
  while (i < str.length && /\s/.test(str[i])) i++;
  if (str[i] !== ':') return startIdx;
  i++;
  let parenDepth = 0;
  let braceDepth = 0;
  let bracketDepth = 0;
  let angleDepth = 0;
  let inQuote = null;
  let esc = false;
  while (i < str.length) {
    const ch = str[i];
    if (inQuote) {
      if (esc) esc = false;
      else if (ch === '\\') esc = true;
      else if (ch === inQuote) inQuote = null;
      i++;
      continue;
    }
    if (ch === '\'' || ch === '"' || ch === '`') {
      inQuote = ch;
      i++;
      continue;
    }
    if (ch === '(') parenDepth++;
    else if (ch === ')') parenDepth = Math.max(0, parenDepth - 1);
    else if (ch === '[') bracketDepth++;
    else if (ch === ']') bracketDepth = Math.max(0, bracketDepth - 1);
    else if (ch === '<') angleDepth++;
    else if (ch === '>' && str[i - 1] !== '=') angleDepth = Math.max(0, angleDepth - 1);
    else if (parenDepth === 0 && bracketDepth === 0 && angleDepth === 0) {
      if (ch === '=' && str[i + 1] === '>' && braceDepth === 0) return i;
      if (ch === '{' && braceDepth === 0) {
        const closeBrace = findMatchingDelimiter(str, i, '{', '}');
        if (closeBrace >= 0) {
          let afterBrace = closeBrace + 1;
          while (afterBrace < str.length && /\s/.test(str[afterBrace])) afterBrace++;
          const nextCh = str[afterBrace];
          if (
            str.slice(afterBrace, afterBrace + 2) === '=>' ||
            nextCh === '{' ||
            nextCh === '|' ||
            nextCh === '&' ||
            nextCh === '['
          ) {
            i = closeBrace + 1;
            continue;
          }
        }
        return i;
      }
      if (ch === ';') return -1;
      if (ch === '{') braceDepth++;
      else if (ch === '}') braceDepth = Math.max(0, braceDepth - 1);
    } else if (ch === '{') {
      braceDepth++;
    } else if (ch === '}') {
      braceDepth = Math.max(0, braceDepth - 1);
    }
    i++;
  }
  return -1;
}

function stripBalancedParamListsForMutate(codeLine) {
  let out = '';
  let i = 0;
  while (i < codeLine.length) {
    const ch = codeLine[i];
    if (ch === '(') {
      const closeIdx = findMatchingDelimiter(codeLine, i, '(', ')');
      if (closeIdx >= 0) {
        let afterIdx = closeIdx + 1;
        while (afterIdx < codeLine.length && /\s/.test(codeLine[afterIdx])) afterIdx++;
        if (codeLine[afterIdx] === ':') {
          const typeEnd = skipOptionalTsReturnType(codeLine, afterIdx);
          if (typeEnd >= 0) afterIdx = typeEnd;
        }
        const isArrow = codeLine.slice(afterIdx, afterIdx + 2) === '=>';
        let isMethodHeader = false;
        if (!isArrow && codeLine[afterIdx] === '{') {
          const prefix = codeLine.slice(0, i).replace(/<[^>]*>\s*$/, '').trimEnd();
          const prevWordMatch = /([A-Za-z0-9_$]+)$/.exec(prefix);
          if (prevWordMatch && !NON_METHOD_KEYWORDS.has(prevWordMatch[1])) {
            isMethodHeader = true;
          }
        }
        if (isArrow || isMethodHeader) {
          out += '()';
          i = closeIdx + 1;
          continue;
        }
      }
    }
    out += ch;
    i++;
  }
  return out;
}

function detectRole(line, symbolName) {
  const cleanLine = String(line || '');
  const sym = escapeRegex(symbolName);
  const idPat = `(?<![A-Za-z0-9_$])${sym}(?![A-Za-z0-9_$])`;
  const idRe = new RegExp(idPat);
  const returnPattern = new RegExp(`\\breturn\\b[^;]*?${idPat}`);
  const propChain = `(?:\\.[A-Za-z0-9_$]+|\\[[^\\]]+\\])*`;
  const mutatePattern = new RegExp(
    `(?:\\+\\+|--)\\s*${idPat}|${idPat}${propChain}\\s*(?:(?<![!<>=?*&|])=(?![=>])|\\+=|-=|\\*=|\\/=|%=|\\*\\*=|\\?\\?=|\\|\\|=|&&=|\\+\\+|--|\\.(?:push|set|delete|splice|shift|unshift|add|clear)\\()`
  );

  if (extractFunctionDeclBindings(cleanLine).has(symbolName)) return 'decl';
  if (extractVarDeclBindings(cleanLine).has(symbolName)) return 'decl';
  const lineForMutate = stripBalancedParamListsForMutate(cleanLine);
  if (mutatePattern.test(lineForMutate)) return 'mutate';
  if (returnPattern.test(cleanLine)) return 'return';
  if (hasSymbolInBranchCondition(cleanLine, idRe)) return 'branch';
  return 'use';
}

const JS_RESERVED = new Set(['const', 'let', 'var', 'return', 'if', 'else', 'for', 'while', 'switch', 'case', 'break', 'continue', 'function', 'class', 'default', 'export', 'import', 'true', 'false', 'null', 'undefined']);

function findSimpleAlias(line, symbolName) {
  const cleanLine = String(line || '');
  const sym = escapeRegex(symbolName);
  const idPat = `(?<![A-Za-z0-9_$.])${sym}(?![A-Za-z0-9_$.])`;
  const endPat = `\\s*(?:;|,|\\/\\/|\\/\\*|$)`;
  const aliasPattern1 = new RegExp(`\\b(?:const|let|var)\\s+([A-Za-z_$][A-Za-z0-9_$]*)\\s*=(?!=)\\s*${idPat}${endPat}`);
  const aliasPattern2 = new RegExp(`(?:^|;\\s*)([A-Za-z_$][A-Za-z0-9_$]*)\\s*=(?!=)\\s*${idPat}${endPat}`);
  const m1 = cleanLine.match(aliasPattern1);
  if (m1 && m1[1] && m1[1] !== symbolName && !JS_RESERVED.has(m1[1])) return m1[1];
  const m2 = cleanLine.trim().match(aliasPattern2);
  if (m2 && m2[1] && m2[1] !== symbolName && !JS_RESERVED.has(m2[1])) return m2[1];
  return null;
}

function scanJsCodeLines(lines) {
  let inBlockComment = false;
  let inTemplate = false;
  let inQuote = null;
  let esc = false;
  const templateExprBraceDepths = [];
  let braceDepth = 0;
  let prevNonEmptyCode = '';
  const scanned = [];

  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i];
    let codeOnly = '';

    for (let j = 0; j < rawLine.length; j++) {
      const ch = rawLine[j];
      const next = rawLine[j + 1];

      if (inBlockComment) {
        codeOnly += ' ';
        if (ch === '*' && next === '/') {
          inBlockComment = false;
          codeOnly += ' ';
          j++;
        }
        continue;
      }

      if (inTemplate) {
        if (esc) {
          esc = false;
          codeOnly += ' ';
        } else if (ch === '\\') {
          esc = true;
          codeOnly += ' ';
        } else if (ch === '$' && next === '{') {
          templateExprBraceDepths.push(braceDepth);
          braceDepth++;
          inTemplate = false;
          codeOnly += '${';
          j++;
        } else if (ch === '`') {
          inTemplate = false;
          codeOnly += '`';
        } else {
          codeOnly += ' ';
        }
        continue;
      }

      if (inQuote) {
        if (esc) {
          esc = false;
          codeOnly += ' ';
        } else if (ch === '\\') {
          esc = true;
          codeOnly += ' ';
        } else if (ch === inQuote) {
          inQuote = null;
          codeOnly += ch;
        } else {
          codeOnly += ' ';
        }
        continue;
      }

      if (ch === '/' && next === '*') {
        inBlockComment = true;
        codeOnly += '  ';
        j++;
        continue;
      }

      if (ch === '/' && next === '/') {
        break;
      }

      if (ch === '/' && canStartRegexLiteral(codeOnly, prevNonEmptyCode)) {
        const regexEnd = findRegexLiteralEnd(rawLine, j);
        if (regexEnd >= 0) {
          codeOnly += '/' + ' '.repeat(regexEnd - j - 1) + '/';
          j = regexEnd;
          while (j + 1 < rawLine.length && /[A-Za-z]/.test(rawLine[j + 1])) {
            j++;
            codeOnly += ' ';
          }
          continue;
        }
      }

      if (ch === '`') {
        inTemplate = true;
        esc = false;
        codeOnly += '`';
        continue;
      }

      if (ch === '\'' || ch === '"') {
        inQuote = ch;
        esc = false;
        codeOnly += ch;
        continue;
      }

      if (ch === '{') {
        braceDepth++;
      } else if (ch === '}') {
        braceDepth = Math.max(0, braceDepth - 1);
        if (templateExprBraceDepths.length > 0 && braceDepth === templateExprBraceDepths[templateExprBraceDepths.length - 1]) {
          templateExprBraceDepths.pop();
          inTemplate = true;
          esc = false;
        }
      }

      codeOnly += ch;
    }

    if (inQuote) {
      if (esc) {
        // Carry quoted string across `\<newline>` continuation
        esc = false;
      } else {
        inQuote = null;
      }
    } else if (inTemplate) {
      esc = false;
    }

    const trimmedCode = codeOnly.trim();
    if (trimmedCode) {
      prevNonEmptyCode = trimmedCode;
    }

    scanned.push(codeOnly);
  }

  return scanned;
}

export function sliceSourceCode(sourceText, symbolName, options = {}) {
  if (typeof sourceText !== 'string' || !symbolName || typeof symbolName !== 'string') {
    return {
      ok: false,
      symbol: typeof symbolName === 'string' ? symbolName : '',
      totalFileLines: 0,
      matchedCount: 0,
      sliceLines: [],
      formatted: '',
      summary: 'Invalid input parameters'
    };
  }

  const safeOpts = options && typeof options === 'object' ? options : {};
  const rawFocus = safeOpts.focusLine === null || safeOpts.focusLine === undefined || safeOpts.focusLine === '' ? 0 : Number(safeOpts.focusLine);
  const focusLine = Number.isFinite(rawFocus) && rawFocus > 0 ? Math.floor(rawFocus) : 0;
  const rawMax = safeOpts.maxLines === null || safeOpts.maxLines === undefined || safeOpts.maxLines === '' ? 60 : Number(safeOpts.maxLines);
  const maxLines = Number.isFinite(rawMax) ? Math.max(1, Math.floor(rawMax)) : 60;
  const lines = sourceText.split(/\r?\n/);
  const totalFileLines = lines.length;

  const escapedSym = escapeRegex(symbolName);
  const baseRegex = makeIdentRegex(escapedSym);

  // Phase 1: Scan for symbol matches and discover aliases using unified comment/template/regex state machine
  const matchedLineIndices = new Set();
  const aliases = new Set();
  const scannedCodeLines = scanJsCodeLines(lines);

  for (let i = 0; i < lines.length; i++) {
    const codeOnly = scannedCodeLines[i];
    const trimmed = codeOnly.trim();
    if (!trimmed) continue;

    if (baseRegex.test(codeOnly)) {
      matchedLineIndices.add(i);
      const alias = findSimpleAlias(codeOnly, symbolName);
      if (alias) aliases.add(alias);
    }
  }

  // Phase 2: If aliases were found, match alias occurrences
  if (aliases.size > 0) {
    for (const alias of aliases) {
      const aliasRegex = makeIdentRegex(escapeRegex(alias));
      for (let i = 0; i < lines.length; i++) {
        const codeOnly = scannedCodeLines[i];
        const trimmed = codeOnly.trim();
        if (!trimmed) continue;
        if (aliasRegex.test(codeOnly)) {
          matchedLineIndices.add(i);
        }
      }
    }
  }

  const sortedMatches = Array.from(matchedLineIndices).sort((a, b) => a - b);
  const matchedCount = sortedMatches.length;

  // Cap targetIndices before Phase 3 regardless of focusLine to avoid O(K*N) work on large files
  let targetIndices = sortedMatches;
  if (targetIndices.length > maxLines) {
    if (focusLine > 0) {
      const focusIdx = focusLine - 1;
      targetIndices = [...targetIndices].sort((a, b) => Math.abs(a - focusIdx) - Math.abs(b - focusIdx)).slice(0, maxLines).sort((a, b) => a - b);
    } else {
      targetIndices = targetIndices.slice(0, maxLines);
    }
  }

  // Phase 3: Construct slice items with enclosing scope headers (single-pass O(N))
  const sliceMap = new Map(); // lineNum -> { line, role, code }
  const includedScopes = new Set();
  const scopeByIdx = findEnclosingScopesForIndices(lines, targetIndices, scannedCodeLines);

  for (const idx of targetIndices) {
    const scope = scopeByIdx.get(idx) || null;
    if (scope && !includedScopes.has(scope.lineNum) && scope.lineNum !== idx + 1) {
      includedScopes.add(scope.lineNum);
      if (!sliceMap.has(scope.lineNum)) {
        sliceMap.set(scope.lineNum, {
          line: scope.lineNum,
          role: 'scope',
          code: scope.code
        });
      }
    }

    const lineNum = idx + 1;
    const codeForRole = scannedCodeLines[idx] ?? lines[idx];
    let roleTarget = symbolName;
    if (!baseRegex.test(codeForRole)) {
      for (const a of aliases) {
        if (makeIdentRegex(escapeRegex(a)).test(codeForRole)) {
          roleTarget = a;
          break;
        }
      }
    }
    const role = detectRole(codeForRole, roleTarget);
    sliceMap.set(lineNum, {
      line: lineNum,
      role,
      code: lines[idx].trim()
    });
  }

  let sliceLines = Array.from(sliceMap.values()).sort((a, b) => a.line - b.line);
  if (sliceLines.length > maxLines) {
    const matchItems = sliceLines.filter((item) => item.role !== 'scope');
    if (matchItems.length === 0) {
      sliceLines = sliceLines.slice(0, maxLines);
    } else if (maxLines === 1) {
      const picked = focusLine > 0
        ? [...matchItems].sort((a, b) => Math.abs(a.line - focusLine) - Math.abs(b.line - focusLine) || a.line - b.line)[0]
        : matchItems[0];
      sliceLines = [picked];
    } else {
      const prioritizedMatches = focusLine > 0
        ? [...matchItems].sort((a, b) => Math.abs(a.line - focusLine) - Math.abs(b.line - focusLine) || a.line - b.line)
        : matchItems;
      const selected = new Map();
      for (const m of prioritizedMatches) {
        if (selected.size >= maxLines) break;
        const encScope = scopeByIdx.get(m.line - 1) || null;
        const scopeEntry = encScope && encScope.lineNum !== m.line ? sliceMap.get(encScope.lineNum) : null;
        const needsScope = Boolean(scopeEntry && scopeEntry.role === 'scope' && !selected.has(scopeEntry.line));
        if (needsScope && selected.size + 2 <= maxLines) {
          selected.set(scopeEntry.line, scopeEntry);
          selected.set(m.line, m);
        } else {
          selected.set(m.line, m);
        }
      }
      sliceLines = Array.from(selected.values()).sort((a, b) => a.line - b.line);
    }
  }

  // Phase 4: Format output
  const formattedRows = sliceLines.map((item) => {
    const lineStr = String(item.line).padStart(4, ' ');
    const roleStr = `[${item.role}]`.padEnd(9, ' ');
    return `L${lineStr} ${roleStr} ${item.code}`;
  });

  const header = `// Sliced data-flow for symbol '${symbolName}' (${sliceLines.length}/${totalFileLines} lines, ${matchedCount} hits, ${aliases.size} aliases)`;
  const formatted = [header, ...formattedRows].join('\n');

  return {
    ok: true,
    symbol: symbolName,
    totalFileLines,
    matchedCount,
    aliases: Array.from(aliases),
    sliceLines,
    formatted,
    summary: `Distilled ${sliceLines.length} lines from ${totalFileLines} total lines (${Math.round((1 - sliceLines.length / (totalFileLines || 1)) * 100)}% compression)`
  };
}

export function extractVariableSlice(filePath, symbolName, options = {}) {
  try {
    if (!filePath || typeof filePath !== 'string') {
      return { ok: false, error: 'File path required', sliceLines: [], formatted: '', summary: 'Missing file path' };
    }
    const fullPath = path.resolve(filePath);
    if (!fs.existsSync(fullPath) || !fs.statSync(fullPath).isFile()) {
      return { ok: false, error: `File not found: ${fullPath}`, sliceLines: [], formatted: '', summary: 'File not found' };
    }
    const sourceText = fs.readFileSync(fullPath, 'utf8');
    return extractVariableSliceFromText(sourceText, symbolName, options);
  } catch (err) {
    return { ok: false, error: err.message, sliceLines: [], formatted: '', summary: err.message };
  }
}

export function extractVariableSliceFromText(sourceText, symbolName, options = {}) {
  return sliceSourceCode(sourceText, symbolName, options);
}

// CLI runner
const isMain = (() => {
  if (!process.argv[1]) return false;
  const self = path.resolve(fileURLToPath(import.meta.url));
  const arg = path.resolve(process.argv[1]);
  return process.platform === 'win32' ? self.toLowerCase() === arg.toLowerCase() : self === arg;
})();
if (isMain) {
  const rawArgs = process.argv.slice(2);
  if (rawArgs.includes('--help') || rawArgs.includes('-h')) {
    console.log('Usage: node slice-variable.mjs <filePath> <symbolName> [focusLine] [--output <path>]');
    process.exit(0);
  }
  let outFile = '';
  const posArgs = [];
  for (let i = 0; i < rawArgs.length; i++) {
    const a = rawArgs[i];
    if (a.startsWith('--output=')) {
      const val = a.slice('--output='.length).trim();
      if (!val) {
        console.error('Error: --output requires a non-empty file path');
        process.exit(1);
      }
      outFile = path.resolve(val);
    } else if (a === '--output' || a === '-o') {
      const next = rawArgs[i + 1];
      if (!next || next.startsWith('-') || !next.trim()) {
        console.error(`Error: ${a} requires a file path argument`);
        process.exit(1);
      }
      outFile = path.resolve(rawArgs[++i].trim());
    } else {
      posArgs.push(a);
    }
  }
  const filePath = posArgs[0];
  const symbolName = posArgs[1];
  const focusLine = parseInt(posArgs[2], 10) || 0;

  if (!filePath || !symbolName) {
    console.error('Usage: node slice-variable.mjs <filePath> <symbolName> [focusLine] [--output <path>]');
    process.exit(1);
  }

  if (outFile && fs.existsSync(outFile) && fs.statSync(outFile).isDirectory()) {
    console.error(`Error: --output path is a directory: ${outFile}`);
    process.exit(1);
  }

  const res = extractVariableSlice(filePath, symbolName, { focusLine });
  if (!res.ok) {
    console.error(res.error || res.summary);
    process.exit(1);
  }
  const outText = `${res.formatted}\n\n// ${res.summary}`;
  if (outFile) {
    fs.mkdirSync(path.dirname(outFile), { recursive: true });
    fs.writeFileSync(outFile, outText + '\n', 'utf8');
  } else {
    console.log(outText);
  }
}
