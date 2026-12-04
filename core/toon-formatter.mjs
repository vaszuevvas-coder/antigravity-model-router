/**
 * @file toon-formatter.mjs
 * @description Token-Oriented Object Notation (TOON) serializer for homogeneous arrays,
 * API payloads, and compact RepoMap symbol tables (-35% to -60% tokens vs JSON).
 */

function safeToString(val, fallback = '') {
  if (val === null || val === undefined) return fallback;
  try {
    return String(val);
  } catch {
    try {
      return Object.prototype.toString.call(val);
    } catch {
      return fallback;
    }
  }
}

function formatErrorValue(err) {
  const name = safeToString(err?.name, 'Error') || 'Error';
  const msg = safeToString(err?.message, '').trim();
  return msg ? `${name}: ${msg}` : name;
}

/**
 * Encodes a single cell value into compact TOON format.
 * Quotes only when containing delimiter, quotes, or newlines.
 * @param {unknown} val
 * @returns {string}
 */
export function encodeToonValue(val) {
  if (val === null || val === undefined) return '';
  if (typeof val === 'boolean' || typeof val === 'number') {
    return Number.isNaN(val) ? 'null' : String(val);
  }
  let str;
  if (typeof val === 'object') {
    if (Array.isArray(val)) {
      if (val.length === 0) return '[]';
      const inner = val.slice(0, 6).map((x) => {
        if (x instanceof Error) return formatErrorValue(x);
        if (x && typeof x === 'object') {
          try {
            const json = JSON.stringify(x);
            return typeof json === 'string' ? json : safeToString(x, '[object]');
          } catch {
            return safeToString(x, '[object]');
          }
        }
        return safeToString(x, '');
      });
      str = `[${inner.join('|')}${val.length > 6 ? `|+${val.length - 6}` : ''}]`;
    } else if (val instanceof Error) {
      str = formatErrorValue(val);
    } else {
      try {
        const json = JSON.stringify(val);
        str = typeof json === 'string' ? json : safeToString(val, '[object]');
      } catch {
        str = safeToString(val, '[object]');
      }
    }
  } else {
    str = safeToString(val, '');
  }
  const normalized = str.replace(/\r\n|\r|\n/g, ' ').trim();
  if (!normalized) return '';
  if (normalized.includes(',') || normalized.includes('"') || normalized.includes(':') || /^\s|\s$/.test(str)) {
    return `"${normalized.replace(/"/g, '""')}"`;
  }
  return normalized;
}

function encodeToonColumnName(col) {
  const raw = safeToString(col, '');
  const normalized = raw.replace(/\r\n|\r|\n/g, ' ').trim();
  if (!normalized) return '""';
  if (/[,{}":]/.test(normalized) || /^\s|\s$/.test(raw)) {
    return `"${normalized.replace(/"/g, '""')}"`;
  }
  return normalized;
}

/**
 * Serializes an array of objects into TOON tabular notation:
 *   tableName[N]{col1,col2,...}:
 *     v1,v2,...
 * @param {string} tableName
 * @param {Array<Record<string, unknown>>} rows
 * @param {string[]} [columns=[]]
 */
export function encodeToonTable(tableName = 'items', rows = [], columns = []) {
  const safeName = String(tableName || 'items').replace(/[^a-zA-Z0-9_.-]/g, '_') || 'items';
  const list = Array.isArray(rows) ? rows : [];
  if (list.length === 0) {
    return {
      ok: true,
      toon: `${safeName}[0]{}:`,
      rowCount: 0,
      columns: [],
      originalChars: 2,
      toonChars: `${safeName}[0]{}:`.length,
      savedChars: 0,
      savedTokensEstimate: 0,
    };
  }

  let cols = Array.isArray(columns) && columns.length > 0 ? [...columns] : [];
  if (cols.length === 0) {
    const keySet = new Set();
    for (const row of list) {
      if (row && typeof row === 'object' && !Array.isArray(row)) {
        for (const k of Object.keys(row)) {
          keySet.add(k);
        }
      }
    }
    cols = Array.from(keySet);
  }

  const header = `${safeName}[${list.length}]{${cols.map(encodeToonColumnName).join(',')}}:`;
  const lines = [header];
  for (const row of list) {
    const cells = cols.map((col) =>
      encodeToonValue(row && typeof row === 'object' && Object.hasOwn(row, col) ? row[col] : '')
    );
    lines.push(`  ${cells.join(',')}`);
  }
  const toon = lines.join('\n');
  let originalChars = 0;
  try {
    originalChars = JSON.stringify(list).length;
  } catch {
    originalChars = toon.length;
  }
  const toonChars = toon.length;
  const savedChars = Math.max(0, originalChars - toonChars);
  return {
    ok: true,
    toon,
    rowCount: list.length,
    columns: cols,
    originalChars,
    toonChars,
    savedChars,
    savedTokensEstimate: Math.round(savedChars / 3.8),
  };
}

function isNonEmptyAnomalyField(val) {
  if (val === null || val === undefined) return false;
  if (typeof val === 'string') return val.trim().length > 0;
  if (val instanceof Error) {
    return Boolean(
      safeToString(val.message, '').trim() ||
      safeToString(val.name, '').trim() ||
      safeToString(val.stack, '').trim()
    );
  }
  if (Array.isArray(val)) return val.length > 0;
  if (typeof val === 'object') return Object.keys(val).length > 0;
  return Boolean(val);
}

const ANOMALY_KEY_FIELDS = ['error', 'err', 'errors', 'issues', 'brokenImports', 'exception', 'stack'];
const ANOMALY_TEXT_STATUS_FIELDS = ['status', 'level', 'severity'];
const ANOMALY_TEXT_STATUS_RE = /\berr\b|error|fail|warn|deny|denied|block|timeout|critical|fatal|panic|rejected/i;

export function isAnomalyRow(obj) {
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) return false;
  if (obj.ok === false || obj.valid === false || obj.passed === false) return true;
  if (typeof obj.status === 'number' && Number.isFinite(obj.status) && obj.status >= 400) return true;
  if (typeof obj.status === 'string') {
    const trimmedStatus = obj.status.trim();
    if (trimmedStatus && /^\d+(?:\.\d+)?$/.test(trimmedStatus)) {
      const statusCode = Number(trimmedStatus);
      if (Number.isFinite(statusCode) && statusCode >= 400) return true;
    }
  }
  for (const key of ANOMALY_KEY_FIELDS) {
    if (Object.hasOwn(obj, key) && isNonEmptyAnomalyField(obj[key])) return true;
  }
  for (const key of ANOMALY_TEXT_STATUS_FIELDS) {
    if (Object.hasOwn(obj, key) && obj[key] !== null && obj[key] !== undefined) {
      if (ANOMALY_TEXT_STATUS_RE.test(safeToString(obj[key], ''))) return true;
    }
  }
  return false;
}

function isPlainObject(val) {
  if (!val || typeof val !== 'object' || Array.isArray(val)) return false;
  const proto = Object.getPrototypeOf(val);
  return proto === null || proto === Object.prototype;
}

/**
 * Compresses a homogeneous JSON array (or JSON string) into a TOON table,
 * retaining `sampleKeep` normal rows plus up to `maxAnomalies` error/anomaly rows.
 * @param {string|Array<Record<string, unknown>>} input
 * @param {{ tableName?: string, sampleKeep?: number, maxAnomalies?: number }} [options={}]
 */
export function crushJsonArrayToToon(input, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const tableName = typeof opts.tableName === 'string' && opts.tableName ? opts.tableName : 'items';
  const parseNonNegInt = (raw, fallback) => {
    if (raw === undefined || raw === null || typeof raw === 'boolean') return fallback;
    if (typeof raw === 'string' && !raw.trim()) return fallback;
    const n = Number(raw);
    return Number.isFinite(n) ? Math.max(0, Math.floor(n)) : fallback;
  };
  const safeJsonStr = (val) => {
    try {
      return JSON.stringify(val);
    } catch {
      return safeToString(val, '[]');
    }
  };
  const sampleKeep = parseNonNegInt(opts.sampleKeep, 3);
  const maxAnomalies = parseNonNegInt(opts.maxAnomalies, 12);
  let arr = input;
  let originalChars = 0;
  if (typeof input === 'string') {
    originalChars = input.length;
    try {
      arr = JSON.parse(input);
    } catch {
      return { ok: false, wasCrushed: false, toon: input, originalChars, toonChars: originalChars, savedChars: 0, savedTokensEstimate: 0, anomaliesKept: 0 };
    }
  }
  if (!Array.isArray(arr) || arr.length === 0) {
    return { ok: false, wasCrushed: false, toon: typeof input === 'string' ? input : '[]', originalChars, toonChars: originalChars, savedChars: 0, savedTokensEstimate: 0, anomaliesKept: 0 };
  }
  if (!originalChars) {
    try { originalChars = JSON.stringify(arr).length; } catch { originalChars = 0; }
  }

  const objRows = arr.filter(isPlainObject);
  if (objRows.length !== arr.length) {
    const rawFallback = typeof input === 'string' ? input : safeJsonStr(arr);
    return { ok: false, wasCrushed: false, toon: rawFallback, originalChars, toonChars: rawFallback.length, savedChars: 0, savedTokensEstimate: 0, anomaliesKept: 0 };
  }

  const keyFreq = new Map();
  for (const r of objRows) {
    for (const k of Object.keys(r)) {
      keyFreq.set(k, (keyFreq.get(k) || 0) + 1);
    }
  }
  const columns = Array.from(keyFreq.keys());
  if (columns.length === 0) {
    const rawFallback = typeof input === 'string' ? input : safeJsonStr(arr);
    return { ok: false, wasCrushed: false, toon: rawFallback, originalChars, toonChars: rawFallback.length, savedChars: 0, savedTokensEstimate: 0, anomaliesKept: 0 };
  }
  if (arr.length < 4) {
    const tbl = encodeToonTable(tableName, objRows, columns);
    const wasCrushed = originalChars > 0 ? tbl.toonChars < originalChars : true;
    if (!wasCrushed) {
      const rawFallback = typeof input === 'string' ? input : safeJsonStr(arr);
      return {
        ok: true,
        wasCrushed: false,
        toon: rawFallback,
        originalChars,
        toonChars: rawFallback.length,
        savedChars: 0,
        savedTokensEstimate: 0,
        anomaliesKept: objRows.filter(isAnomalyRow).length,
      };
    }
    const savedChars = Math.max(0, originalChars - tbl.toonChars);
    return {
      ok: true,
      wasCrushed: true,
      toon: tbl.toon,
      originalChars,
      toonChars: tbl.toonChars,
      savedChars,
      savedTokensEstimate: Math.round(savedChars / 3.8),
      anomaliesKept: objRows.filter(isAnomalyRow).length,
    };
  }

  const minKeyCount = objRows.length * 0.6;
  let sharedKeys = 0;
  for (const cnt of keyFreq.values()) {
    if (cnt >= minKeyCount) sharedKeys += 1;
  }
  if (sharedKeys / columns.length < 0.6) {
    const rawFallback = typeof input === 'string' ? input : safeJsonStr(arr);
    return { ok: false, wasCrushed: false, toon: rawFallback, originalChars, toonChars: rawFallback.length, savedChars: 0, savedTokensEstimate: 0, anomaliesKept: 0 };
  }

  const normals = [];
  const anomalies = [];
  for (const row of objRows) {
    if (isAnomalyRow(row)) anomalies.push(row);
    else normals.push(row);
  }

  const keptNormals = normals.slice(0, sampleKeep);
  const keptAnomalies = anomalies.slice(0, maxAnomalies);
  const selected = [...keptNormals, ...keptAnomalies];
  const omittedNormals = Math.max(0, normals.length - keptNormals.length);
  const omittedAnomalies = Math.max(0, anomalies.length - keptAnomalies.length);
  const omittedCount = omittedNormals + omittedAnomalies;

  const tbl = encodeToonTable(tableName, selected, columns);
  const lines = [tbl.toon];
  if (omittedCount > 0) {
    const omittedLabel = omittedAnomalies > 0
      ? `${omittedNormals} normal rows, ${omittedAnomalies} anomaly rows`
      : `${omittedNormals} normal rows`;
    lines.push(`# omitted: ${omittedLabel} (total ${objRows.length}, anomalies ${anomalies.length})`);
  }
  const toon = lines.join('\n');
  const toonChars = toon.length;
  const wasCrushed = originalChars > 0 ? toonChars < originalChars : true;
  if (!wasCrushed) {
    const rawFallback = typeof input === 'string' ? input : safeJsonStr(arr);
    return {
      ok: true,
      wasCrushed: false,
      toon: rawFallback,
      originalChars,
      toonChars: rawFallback.length,
      savedChars: 0,
      savedTokensEstimate: 0,
      anomaliesKept: keptAnomalies.length,
    };
  }
  const savedChars = Math.max(0, originalChars - toonChars);
  return {
    ok: true,
    wasCrushed: true,
    toon,
    originalChars,
    toonChars,
    savedChars,
    savedTokensEstimate: Math.round(savedChars / 3.8),
    anomaliesKept: keptAnomalies.length,
  };
}

/**
 * Formats ranked RepoMap entries using compact TOON symbol tables per file.
 * @param {Array<{ entry: { relPath: string, imports?: string[], symbols?: Array<{ kind?: string, name?: string, startLine?: number, endLine?: number }> } }>} rankedEntries
 * @param {number} [maxChars=12000]
 */
export function formatRepoMapToon(rankedEntries = [], maxChars = 12000) {
  const list = Array.isArray(rankedEntries) ? rankedEntries : [];
  const lines = [`# RAM Repo Map TOON (${list.length} code files)`];
  let len = lines[0].length;
  for (const item of list) {
    const entry = item?.entry || item;
    if (!entry?.relPath) continue;
    const block = [`### ${entry.relPath}`];
    if (Array.isArray(entry.imports) && entry.imports.length > 0) {
      block.push(`imports[${Math.min(8, entry.imports.length)}]: ${entry.imports.slice(0, 8).join(',')}`);
    }
    const syms = Array.isArray(entry.symbols) ? entry.symbols.slice(0, 14) : [];
    if (syms.length > 0) {
      const symRows = syms.map((s) => ({
        kind: s.kind || 'fn',
        name: s.name || s.signature || 'anon',
        lines: `${s.startLine || 1}-${s.endLine || s.startLine || 1}`,
      }));
      block.push(encodeToonTable('symbols', symRows, ['kind', 'name', 'lines']).toon);
    }
    const chunk = block.join('\n');
    if (len + chunk.length + 3 > maxChars) break;
    lines.push('', chunk);
    len += chunk.length + 2;
  }
  return lines.join('\n');
}

/**
 * Deterministically sorts plain object keys recursively before JSON serialization
 * so prefix-cache hashes never break on object key insertion order.
 * @param {unknown} value
 * @param {number} [space=0]
 * @returns {string}
 */
export function canonicalizeJson(value, space = 0) {
  const ancestors = [];
  const replacer = function canonicalReplacer(key, val) {
    if (typeof val === 'bigint') return val.toString();
    if (val === null || typeof val !== 'object') return val;

    while (ancestors.length > 0 && ancestors[ancestors.length - 1].holder !== this) {
      ancestors.pop();
    }

    let rawVal = val;
    if (this && typeof this === 'object') {
      const desc = Object.getOwnPropertyDescriptor(this, key);
      if (desc && 'value' in desc) rawVal = desc.value;
    }
    const preToJson = rawVal && typeof rawVal === 'object' && rawVal !== val ? rawVal : null;

    for (let i = 0; i < ancestors.length; i++) {
      const a = ancestors[i];
      if (
        a.raw === val ||
        a.holder === val ||
        (preToJson !== null && (a.raw === preToJson || a.holder === preToJson || a.preToJson === preToJson))
      ) {
        return '[Circular]';
      }
    }

    let nextVal = val;
    if (!Array.isArray(val)) {
      const proto = Object.getPrototypeOf(val);
      if (proto === null || proto === Object.prototype) {
        const out = Object.create(null);
        const keys = Object.keys(val).sort();
        for (const k of keys) {
          out[k] = val[k];
        }
        nextVal = out;
      }
    }

    ancestors.push({ holder: nextVal, raw: val, preToJson });
    return nextVal;
  };

  const serialized = JSON.stringify(value, replacer, space);
  return typeof serialized === 'string' ? serialized : 'null';
}

/**
 * Converts an absolute or Windows path to a compact POSIX relative path against workspaceRoot.
 * @param {string} [filePath='']
 * @param {string} [workspaceRoot='']
 * @returns {string}
 */
export function toPosixRelPath(filePath = '', workspaceRoot = '') {
  const rawFile = String(filePath || '').trim();
  if (!rawFile) return '';
  const collapseSlashes = (s) => (/^\/\/(?!\/)/.test(s) ? `//${s.slice(2).replace(/\/{2,}/g, '/')}` : s.replace(/\/{2,}/g, '/'));
  const stripTrailing = (s) => {
    if (s === '/' || s === '//' || /^[a-zA-Z]:\/$/.test(s)) return s;
    return s.replace(/\/+$/, '');
  };
  const splitRootAndSegments = (p) => {
    if (p.startsWith('//')) {
      const rest = p.slice(2);
      return { root: '//', segments: rest ? rest.split('/') : [] };
    }
    if (/^[a-zA-Z]:\//.test(p)) {
      const rest = p.slice(3);
      return { root: p.slice(0, 3), segments: rest ? rest.split('/') : [] };
    }
    if (p.startsWith('/')) {
      const rest = p.slice(1);
      return { root: '/', segments: rest ? rest.split('/') : [] };
    }
    return { root: '', segments: p ? p.split('/') : [] };
  };
  const cleanFile = stripTrailing(collapseSlashes(rawFile.replace(/\\/g, '/')));
  const rawWs = String(workspaceRoot || '').trim();
  const cleanWs = stripTrailing(collapseSlashes(rawWs.replace(/\\/g, '/')));
  if (cleanWs) {
    const isWinLike = (s) => /^[a-zA-Z]:[\\/]/.test(s) || s.includes('\\');
    const caseInsensitive = isWinLike(rawFile) || isWinLike(rawWs);
    const cmp = (s) => (caseInsensitive ? s.toLowerCase() : s);
    const fileParts = splitRootAndSegments(cleanFile);
    const wsParts = splitRootAndSegments(cleanWs);
    if (cmp(fileParts.root) === cmp(wsParts.root) && fileParts.segments.length >= wsParts.segments.length) {
      let matched = true;
      for (let i = 0; i < wsParts.segments.length; i++) {
        if (cmp(fileParts.segments[i]) !== cmp(wsParts.segments[i])) {
          matched = false;
          break;
        }
      }
      if (matched) {
        const relSegments = fileParts.segments.slice(wsParts.segments.length);
        return relSegments.length > 0 ? relSegments.join('/') : '.';
      }
    }
  }
  return cleanFile;
}

/**
 * Flattens deeply nested configuration JSON objects into compact `dot.path=value` lines
 * (-40% to -55% tokens vs pretty/compact nested JSON braces).
 * @param {string|Record<string, unknown>} input
 * @param {{ maxEntries?: number, prefix?: string }} [options={}]
 */
export function flattenNestedConfigToDotPaths(input, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const hasMax = opts.maxEntries !== undefined && opts.maxEntries !== null && typeof opts.maxEntries !== 'boolean' && !(typeof opts.maxEntries === 'string' && !opts.maxEntries.trim());
  const parsedMax = hasMax ? Number(opts.maxEntries) : NaN;
  const maxEntries = Number.isFinite(parsedMax) ? Math.max(0, Math.floor(parsedMax)) : 60;
  const prefix = opts.prefix ?? '';
  let obj = input;
  let originalChars = 0;
  if (typeof input === 'string') {
    originalChars = input.length;
    try {
      obj = JSON.parse(input);
    } catch {
      return { ok: false, text: input, entryCount: 0, savedChars: 0, savedTokensEstimate: 0 };
    }
  }
  if (!obj || typeof obj !== 'object' || Array.isArray(obj)) {
    let rawStr;
    if (typeof input === 'string') {
      rawStr = input;
    } else {
      try {
        const json = JSON.stringify(obj ?? {});
        rawStr = typeof json === 'string' ? json : safeToString(obj, '');
      } catch {
        rawStr = safeToString(obj, '');
      }
    }
    return { ok: false, text: rawStr, entryCount: 0, savedChars: 0, savedTokensEstimate: 0 };
  }
  if (!originalChars) {
    try {
      const json = JSON.stringify(obj, null, 2);
      originalChars = typeof json === 'string' ? json.length : 0;
    } catch {
      originalChars = 0;
    }
  }

  const lines = [];
  const cap = maxEntries;
  let truncatedCount = 0;
  const seen = new WeakSet();

  const emitLine = (line) => {
    if (lines.length < cap) lines.push(line);
    else truncatedCount++;
  };

  function walk(node, pathPrefix) {
    if (node === null || node === undefined || typeof node !== 'object') {
      const rendered = typeof node === 'string' ? node.replace(/\r?\n/g, ' ').trim() : String(node);
      emitLine(`${pathPrefix}=${rendered}`);
      return;
    }
    if (seen.has(node)) {
      emitLine(`${pathPrefix}=[Circular]`);
      return;
    }
    seen.add(node);
    try {
      if (node instanceof Date) {
        emitLine(`${pathPrefix}=${Number.isNaN(node.getTime()) ? 'Invalid Date' : node.toISOString()}`);
        return;
      }
      if (node instanceof RegExp) {
        emitLine(`${pathPrefix}=${node.toString()}`);
        return;
      }
      if (node instanceof Error) {
        const rendered = formatErrorValue(node).replace(/\r\n|\r|\n/g, ' ').trim();
        emitLine(pathPrefix ? `${pathPrefix}=${rendered}` : rendered);
        return;
      }
      if (node instanceof Set) {
        const items = Array.from(node);
        if (items.length === 0) {
          if (pathPrefix) emitLine(`${pathPrefix}=[]`);
          return;
        }
        const allPrim = items.every((x) => x === null || typeof x !== 'object');
        if (allPrim && items.length <= 12) {
          emitLine(`${pathPrefix}=[${items.map((x) => (typeof x === 'string' ? x.replace(/\r?\n/g, ' ').trim() : String(x ?? 'null'))).join(', ')}]`);
        } else {
          for (let i = 0; i < items.length; i++) {
            walk(items[i], `${pathPrefix}[${i}]`);
          }
        }
        return;
      }
      if (node instanceof Map) {
        if (node.size === 0 && pathPrefix) {
          emitLine(`${pathPrefix}={}`);
          return;
        }
        for (const [mk, mv] of node.entries()) {
          const cleanK = safeToString(mk, '').replace(/\r\n|\r|\n/g, ' ').trim();
          walk(mv, pathPrefix ? `${pathPrefix}.${cleanK}` : cleanK);
        }
        return;
      }
      if (Array.isArray(node)) {
        const allPrim = node.every((x) => x === null || typeof x !== 'object');
        if (allPrim && node.length <= 12) {
          emitLine(`${pathPrefix}=[${node.map((x) => (typeof x === 'string' ? x.replace(/\r?\n/g, ' ').trim() : String(x ?? 'null'))).join(', ')}]`);
        } else {
          for (let i = 0; i < node.length; i++) {
            walk(node[i], `${pathPrefix}[${i}]`);
          }
        }
        return;
      }
      const keys = Object.keys(node).sort();
      if (keys.length === 0 && pathPrefix) {
        emitLine(`${pathPrefix}={}`);
        return;
      }
      for (const k of keys) {
        const nextKey = pathPrefix ? `${pathPrefix}.${k}` : k;
        walk(node[k], nextKey);
      }
    } finally {
      seen.delete(node);
    }
  }

  walk(obj, String(prefix || '').trim());
  const entryCount = lines.length;
  if (truncatedCount > 0) {
    lines.push(`# ... +${truncatedCount} more entries omitted`);
  }
  const text = lines.join('\n');
  const savedChars = Math.max(0, originalChars - text.length);
  return {
    ok: true,
    text,
    entryCount,
    originalChars,
    flattenedChars: text.length,
    savedChars,
    savedTokensEstimate: Math.round(savedChars / 3.8),
  };
}
