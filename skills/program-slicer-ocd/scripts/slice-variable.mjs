#!/usr/bin/env node
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

function escapeRegex(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function isCommentOnlyLine(trimmed) {
  return trimmed.startsWith('//') || trimmed.startsWith('/*') || trimmed.startsWith('*') || trimmed.startsWith('*/');
}

function findEnclosingScopesForIndices(lines, targetIndices) {
  const result = new Map();
  if (!Array.isArray(targetIndices) || targetIndices.length === 0) return result;
  const targetSet = new Set(targetIndices);
  let maxTargetIdx = -1;
  for (const idx of targetIndices) {
    if (idx > maxTargetIdx) maxTargetIdx = idx;
  }
  if (maxTargetIdx < 0) return result;

  const scopePattern = /^\s*(?:(?:export\s+)?(?:default\s+)?(?:async\s+)?function\b|(?:export\s+)?(?:abstract\s+)?class\b|(?:export\s+)?(?:const|let|var)\s+[A-Za-z0-9_$]+\s*=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z0-9_$]+)\s*=>|(?!(?:if|for|while|switch|catch|else|return|throw|await|new|yield|case|try|do|finally)\b)(?:(?:public|private|protected|static|readonly|override|async|get|set)\s+)*[A-Za-z0-9_$]+\s*\([^)]*\)\s*(?::\s*[^;\n{]+)?\s*\{)/;
  const controlFlowStartRe = /^\s*(?:if|else|for|while|switch|try|catch|finally|do)\b/;
  let depth = 0;
  let inBlockComment = false;
  let inTemplate = false;
  const templateExprBraceDepths = [];
  let pendingScope = null;
  let pendingParenDepth = 0;
  const scopeStack = [];

  for (let i = 0; i <= maxTargetIdx && i < lines.length; i++) {
    const rawLine = lines[i];
    if (!inBlockComment && !inTemplate) {
      if (pendingScope && pendingParenDepth === 0 && controlFlowStartRe.test(rawLine)) {
        pendingScope = null;
      }
      if (scopePattern.test(rawLine)) {
        pendingScope = { lineNum: i + 1, code: rawLine.trim() };
        pendingParenDepth = 0;
      }
    }
    let scopeAtMatch = scopeStack.length > 0 ? scopeStack[scopeStack.length - 1] : null;
    let inQuote = null;
    let escaped = false;

    for (let j = 0; j < rawLine.length; j++) {
      const ch = rawLine[j];
      const next = rawLine[j + 1];
      if (inBlockComment) {
        if (ch === '*' && next === '/') {
          inBlockComment = false;
          j++;
        }
        continue;
      }
      if (inTemplate) {
        if (escaped) {
          escaped = false;
        } else if (ch === '\\') {
          escaped = true;
        } else if (ch === '$' && next === '{') {
          templateExprBraceDepths.push(depth);
          depth++;
          inTemplate = false;
          j++;
        } else if (ch === '`') {
          inTemplate = false;
        }
        continue;
      }
      if (inQuote) {
        if (escaped) {
          escaped = false;
        } else if (ch === '\\') {
          escaped = true;
        } else if (ch === inQuote) {
          inQuote = null;
        }
        continue;
      }
      if (ch === '/' && next === '*') {
        inBlockComment = true;
        j++;
        continue;
      }
      if (ch === '/' && next === '/') {
        break;
      }
      if (ch === '/') {
        const before = rawLine.slice(0, j).replace(/[ \t]+$/, '');
        const prevCh = before.slice(-1);
        if (!prevCh || '=(,:!&|?+~^;{}['.includes(prevCh) || /\b(?:return|throw|case|in|of|typeof|delete|void|await|yield|else)\s*$/.test(before)) {
          j++;
          let inClass = false;
          while (j < rawLine.length) {
            const rc = rawLine[j];
            if (rc === '\\' && j + 1 < rawLine.length) {
              j += 2;
              continue;
            }
            if (rc === '[') inClass = true;
            else if (rc === ']') inClass = false;
            else if (rc === '/' && !inClass) break;
            j++;
          }
          continue;
        }
      }
      if (ch === '`') {
        inTemplate = true;
        continue;
      }
      if (ch === '\'' || ch === '"') {
        inQuote = ch;
        continue;
      }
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
        if (templateExprBraceDepths.length > 0 && depth - 1 === templateExprBraceDepths[templateExprBraceDepths.length - 1]) {
          templateExprBraceDepths.pop();
          depth = Math.max(0, depth - 1);
          inTemplate = true;
          continue;
        }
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
    if (
      pendingScope &&
      pendingParenDepth === 0 &&
      !/[,(\\)>:=\s]\s*$/.test(rawLine.trim()) &&
      !/\)\s*$/.test(rawLine.trim()) &&
      i > pendingScope.lineNum - 1
    ) {
      pendingScope = null;
    }
  }
  return result;
}

function makeIdentRegex(escapedSym, flags = '') {
  return new RegExp(`(?<![A-Za-z0-9_$])${escapedSym}(?![A-Za-z0-9_$])`, flags);
}

function stripInlineCommentsFromLine(line) {
  const src = String(line || '');
  let out = '';
  let inQuote = null;
  let esc = false;
  for (let j = 0; j < src.length; j++) {
    const ch = src[j];
    const next = src[j + 1];
    if (inQuote) {
      out += ch;
      if (esc) {
        esc = false;
      } else if (ch === '\\') {
        esc = true;
      } else if (ch === inQuote) {
        inQuote = null;
      }
      continue;
    }
    if (ch === '/' && next === '/') {
      break;
    }
    if (ch === '/' && next === '*') {
      j += 2;
      while (j < src.length) {
        if (src[j] === '*' && src[j + 1] === '/') {
          j++;
          break;
        }
        j++;
      }
      out += ' ';
      continue;
    }
    if (ch === '/') {
      const before = out.replace(/[ \t]+$/, '');
      const prevCh = before.slice(-1);
      if (!prevCh || '=(,:!&|?+~^;{}['.includes(prevCh) || /\b(?:return|throw|case|in|of|typeof|delete|void|await|yield|else)\s*$/.test(before)) {
        out += ch;
        j++;
        let inClass = false;
        while (j < src.length) {
          const rc = src[j];
          out += rc;
          if (rc === '\\' && j + 1 < src.length) {
            j++;
            out += src[j];
            j++;
            continue;
          }
          if (rc === '[') inClass = true;
          else if (rc === ']') inClass = false;
          else if (rc === '/' && !inClass) break;
          j++;
        }
        continue;
      }
    }
    if (ch === '\'' || ch === '"' || ch === '`') {
      inQuote = ch;
      out += ch;
      continue;
    }
    out += ch;
  }
  return out;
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

function detectRole(line, symbolName) {
  const cleanLine = stripInlineCommentsFromLine(line);
  const sym = escapeRegex(symbolName);
  const idPat = `(?<![A-Za-z0-9_$])${sym}(?![A-Za-z0-9_$])`;
  const idRe = new RegExp(idPat);
  const fnDeclPattern = new RegExp(`(?:\\bfunction\\s*\\*?\\s*${idPat}|\\bfunction\\s*\\*?\\s*\\w*\\s*\\([^)]*?${idPat}|\\bclass\\s+${idPat})`);
  const returnPattern = new RegExp(`\\breturn\\b[^;]*?${idPat}`);
  const propChain = `(?:\\.[A-Za-z0-9_$]+|\\[[^\\]]+\\])*`;
  const mutatePattern = new RegExp(
    `(?:\\+\\+|--)\\s*${idPat}|${idPat}${propChain}\\s*(?:(?<![!<>=?*&|])=(?![=>])|\\+=|-=|\\*=|\\/=|%=|\\*\\*=|\\?\\?=|\\|\\|=|&&=|\\+\\+|--|\\.(?:push|set|delete|splice|shift|unshift|add|clear)\\()`
  );

  if (fnDeclPattern.test(cleanLine)) return 'decl';
  const varDeclRe = /\b(?:const|let|var)\s+([^=;]+?)(?:\s*=|;|$)/g;
  let vm;
  while ((vm = varDeclRe.exec(cleanLine)) !== null) {
    if (idRe.test(vm[1])) return 'decl';
  }
  const lineForMutate = cleanLine.replace(/\(([^()]*)\)\s*=>/g, '() =>');
  if (mutatePattern.test(lineForMutate)) return 'mutate';
  if (returnPattern.test(cleanLine)) return 'return';
  if (hasSymbolInBranchCondition(cleanLine, idRe)) return 'branch';
  return 'use';
}

const JS_RESERVED = new Set(['const', 'let', 'var', 'return', 'if', 'else', 'for', 'while', 'switch', 'case', 'break', 'continue', 'function', 'class', 'default', 'export', 'import', 'true', 'false', 'null', 'undefined']);

function stripQuotedStringsForAlias(line) {
  return stripInlineCommentsFromLine(line)
    .replace(/'(?:\\.|[^'\\])*'/g, "''")
    .replace(/"(?:\\.|[^"\\])*"/g, '""')
    .replace(/`(?:\\.|[^`\\])*`/g, '``');
}

function findSimpleAlias(line, symbolName) {
  const cleanLine = stripQuotedStringsForAlias(line);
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
  const templateExprBraceDepths = [];
  let braceDepth = 0;
  const scanned = [];

  for (let i = 0; i < lines.length; i++) {
    const rawLine = lines[i];
    let inQuote = null;
    let esc = false;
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
        codeOnly += ch;
        if (esc) {
          esc = false;
        } else if (ch === '\\') {
          esc = true;
        } else if (ch === inQuote) {
          inQuote = null;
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

      if (ch === '/') {
        const before = codeOnly.replace(/[ \t]+$/, '');
        const prevCh = before.slice(-1);
        if (!prevCh || '=(,:!&|?+~^;{}['.includes(prevCh) || /\b(?:return|throw|case|in|of|typeof|delete|void|await|yield|else)\s*$/.test(before)) {
          codeOnly += ch;
          j++;
          let inClass = false;
          while (j < rawLine.length) {
            const rc = rawLine[j];
            codeOnly += rc;
            if (rc === '\\' && j + 1 < rawLine.length) {
              j++;
              codeOnly += rawLine[j];
              j++;
              continue;
            }
            if (rc === '[') inClass = true;
            else if (rc === ']') inClass = false;
            else if (rc === '/' && !inClass) break;
            j++;
          }
          continue;
        }
      }

      if (ch === '`') {
        inTemplate = true;
        codeOnly += '`';
        continue;
      }

      if (ch === '\'' || ch === '"') {
        inQuote = ch;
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
        }
      }

      codeOnly += ch;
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
    if (!trimmed || isCommentOnlyLine(trimmed)) continue;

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
        if (!trimmed || isCommentOnlyLine(trimmed)) continue;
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
  const scopeByIdx = findEnclosingScopesForIndices(lines, targetIndices);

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
    if (focusLine > 0) {
      sliceLines = [...sliceLines]
        .sort((a, b) => Math.abs(a.line - focusLine) - Math.abs(b.line - focusLine))
        .slice(0, maxLines)
        .sort((a, b) => a.line - b.line);
    } else {
      sliceLines = sliceLines.slice(0, maxLines);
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
