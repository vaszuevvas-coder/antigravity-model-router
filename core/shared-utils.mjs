/**
 * @file shared-utils.mjs
 * @description Zero-cycle shared primitive, string, path, bit-math, and workspace-key helpers for `core/`.
 */

import { isAbsolute, relative, resolve } from 'node:path';

const UNSAFE_KEYS = new Set([
  '__proto__',
  'constructor',
  'prototype',
  'toString',
  'valueOf',
  'hasOwnProperty',
  'isPrototypeOf',
  'propertyIsEnumerable',
  'toLocaleString',
  '__defineGetter__',
  '__defineSetter__',
  '__lookupGetter__',
  '__lookupSetter__',
]);

function parseClampCandidate(val) {
  if (
    val === null ||
    val === undefined ||
    typeof val === 'boolean' ||
    typeof val === 'object' ||
    typeof val === 'symbol' ||
    (typeof val === 'string' && !val.trim())
  ) {
    return null;
  }
  const n = Number(val);
  return Number.isFinite(n) ? n : null;
}

/**
 * Parses a numeric value, rounds to the nearest integer, and clamps to `[min, max]`.
 * Rejects `null`, `undefined`, booleans, objects, symbols, blank strings, and non-finite numbers.
 * @param {unknown} val
 * @param {number} min
 * @param {number} max
 * @param {number} fallback
 * @returns {number}
 */
export function clampIntRound(val, min, max, fallback) {
  const n = parseClampCandidate(val);
  if (n === null) return fallback;
  const clamped = Math.max(min, Math.min(max, Math.round(n)));
  return clamped === 0 ? 0 : clamped;
}

/**
 * Parses a numeric value, floors to an integer, and clamps to `[min, max]`.
 * Rejects `null`, `undefined`, booleans, objects, symbols, blank strings, and non-finite numbers.
 * @param {unknown} val
 * @param {number} min
 * @param {number} max
 * @param {number} fallback
 * @returns {number}
 */
export function clampIntFloor(val, min, max, fallback) {
  const n = parseClampCandidate(val);
  if (n === null) return fallback;
  const clamped = Math.max(min, Math.min(max, Math.floor(n)));
  return clamped === 0 ? 0 : clamped;
}

/**
 * Returns a NUL-stripped, length-bounded string, or `''` for non-string inputs.
 * @param {unknown} val
 * @param {number} [maxLen=1024]
 * @returns {string}
 */
export function sanitizeBoundedStr(val, maxLen = 1024) {
  if (typeof val !== 'string') return '';
  const cleaned = val.replace(/\0/g, '');
  if (maxLen === Infinity) return cleaned;
  const limit = typeof maxLen === 'number' && Number.isFinite(maxLen) ? Math.max(0, Math.floor(maxLen)) : 1024;
  return cleaned.slice(0, limit);
}

/**
 * Coerces a value to a string, returning `fallback` for `null` or `undefined`.
 * @param {unknown} val
 * @param {string} [fallback='']
 * @returns {string}
 */
export function coerceStr(val, fallback = '') {
  if (typeof val === 'string') return val;
  if (val === null || val === undefined) return fallback;
  try {
    return String(val);
  } catch {
    return fallback;
  }
}

/**
 * Returns `val` if it is a non-null, non-array object; otherwise returns `{}`.
 * @param {unknown} val
 * @returns {Record<string, unknown>}
 */
export function asObj(val) {
  return val && typeof val === 'object' && !Array.isArray(val) ? val : {};
}

/**
 * Checks whether `val` is a plain object (`Object.prototype` or `null` prototype),
 * rejecting arrays, typed arrays/Buffers, and class instances.
 * @param {unknown} val
 * @returns {boolean}
 */
export function isPlainObject(val) {
  if (!val || typeof val !== 'object' || Array.isArray(val) || ArrayBuffer.isView(val)) return false;
  const proto = Object.getPrototypeOf(val);
  return proto === Object.prototype || proto === null;
}

/**
 * Normalizes a path to POSIX forward slashes and strips a single leading `./`.
 * When `absRoot` is provided and `p` is absolute, converts `p` relative to `absRoot` first.
 * @param {string} [p='']
 * @param {string} [absRoot='']
 * @returns {string}
 */
export function toPosixRel(p = '', absRoot = '') {
  if (!p || typeof p !== 'string') return '';
  let rel = p;
  if (absRoot && typeof absRoot === 'string' && isAbsolute(p)) {
    rel = relative(absRoot, p);
  }
  return rel.replace(/\\/g, '/').replace(/^\.\//, '');
}

/**
 * Unsigned 32-bit SWAR Hamming weight (population count).
 * @param {number} n
 * @returns {number}
 */
export function popcnt32(n) {
  let v = n >>> 0;
  v = v - ((v >>> 1) & 0x55555555);
  v = (v & 0x33333333) + ((v >>> 2) & 0x33333333);
  return (((v + (v >>> 4)) & 0x0f0f0f0f) * 0x01010101) >>> 24;
}

/**
 * Escapes a literal string for safe inclusion inside `new RegExp(...)`.
 * Uses native `RegExp.escape` when available (ES2025 / Node 24+) with a regex fallback.
 * @param {unknown} [str='']
 * @returns {string}
 */
export function escapeRegExp(str = '') {
  const s = String(str ?? '');
  return typeof RegExp.escape === 'function'
    ? RegExp.escape(s)
    : s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * Normalizes a workspace path into a canonical map key, or `''` if invalid, empty, or unsafe.
 * Resolves via `path.resolve` and lowercases on `win32`.
 * @param {unknown} [ws='']
 * @returns {string}
 */
export function normWsKeyStrict(ws = '') {
  if (typeof ws !== 'string') return '';
  const clean = ws.replace(/\0/g, '').trim();
  if (!clean || UNSAFE_KEYS.has(clean)) return '';
  try {
    const abs = resolve(clean);
    return process.platform === 'win32' ? abs.toLowerCase() : abs;
  } catch {
    return '';
  }
}

/**
 * Normalizes a workspace path into a canonical map key, falling back to `process.cwd()`
 * when `ws` is invalid, empty, or an unsafe object key. Lowercases on `win32`.
 * @param {unknown} [ws='']
 * @returns {string}
 */
export function normWsKeyOrCwd(ws = '') {
  const strict = normWsKeyStrict(ws);
  if (strict) return strict;
  const abs = resolve(process.cwd());
  return process.platform === 'win32' ? abs.toLowerCase() : abs;
}
