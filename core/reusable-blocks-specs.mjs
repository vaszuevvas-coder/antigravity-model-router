/**
 * @file reusable-blocks-specs.mjs
 * @description Lightweight SOTA 2026 persistence primitives:
 *   1. Caveman v4 Rock #4 (`Blocks`): caches verified diagnostic micro-scripts in `.cache/reusable-blocks.json`
 *      so recurring checks cost ~76 tokens instead of regenerating ~400-token ad-hoc shell scripts.
 *   2. OpenSpec (`explore -> propose -> apply -> archive`): stores bounded (`<= 50 KB`) feature delta-specs
 *      in `.cache/specs/` across multi-session `L/XL` tasks without bloating `AGENTS.md`.
 */

import { createHash } from 'node:crypto';
import { existsSync, mkdirSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ensureTunnelCacheDir, resolveTunnelCacheDir } from './cache-dir.mjs';
import { atomicWriteJsonSync, safeReadJsonSync, sleepSync, updateJsonAtomicSync, withFileLockSync } from './safe-json.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = join(__dirname, '..');
const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype']);
const WIN_RESERVED_DEVICE_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
const MAX_WORKSPACES = 32;

export const MAX_OPENSPEC_BYTES = 50 * 1024; // Strict 50 KB OpenSpec cap

function resolveBaseCacheDir(customCacheDir = '', { create = true } = {}) {
  const dir = typeof customCacheDir === 'string' && customCacheDir.trim()
    ? resolve(customCacheDir.trim())
    : resolveTunnelCacheDir(PLUGIN_ROOT);
  return create ? ensureTunnelCacheDir(dir) : dir;
}

function normWsHash(workspaceRoot = '') {
  const s = String(workspaceRoot || process.cwd()).trim();
  const norm = (process.platform === 'win32' ? resolve(s).toLowerCase() : resolve(s)).replace(/\\/g, '/');
  return createHash('sha1').update(norm).digest('hex').slice(0, 12);
}

function sanitizeSpecSlug(raw = '') {
  const clean = String(raw || '')
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 64);
  if (!clean || UNSAFE_KEYS.has(clean) || WIN_RESERVED_DEVICE_RE.test(clean)) return '';
  return clean;
}

function normalizeNowMs(rawNowMs) {
  const parsed = (typeof rawNowMs === 'number' || (typeof rawNowMs === 'string' && rawNowMs.trim() !== ''))
    ? Number(rawNowMs)
    : NaN;
  return Number.isFinite(parsed) && Math.abs(parsed) <= 8.64e15 ? parsed : Date.now();
}

function toFiniteTs(val) {
  if (val === null || val === undefined || val === '') return 0;
  const n = Number(val);
  return Number.isFinite(n) ? n : 0;
}

// ============================================================================
// 1. Caveman v4 Rock #4 — Reusable Diagnostic Code Blocks
// ============================================================================

export function saveReusableBlock(opts = {}) {
  const {
    workspaceRoot = process.cwd(),
    name = '',
    description = '',
    command = '',
    tags = [],
    cacheDir = '',
    nowMs = Date.now(),
  } = opts && typeof opts === 'object' ? opts : {};
  const slug = sanitizeSpecSlug(name);
  const cmd = String(command || '').trim();
  if (!slug || !cmd || cmd.length > 4000) {
    return { ok: false, error: 'invalid_block_name_or_command' };
  }
  const safeNowMs = normalizeNowMs(nowMs);
  const wsHash = normWsHash(workspaceRoot);
  const cleanTags = Array.isArray(tags)
    ? tags.map((t) => String(t || '').trim().toLowerCase()).filter(Boolean).slice(0, 8)
    : [];

  let saved = null;
  try {
    const file = join(resolveBaseCacheDir(cacheDir), 'reusable-blocks.json');
    updateJsonAtomicSync(file, () => ({ workspaces: {} }), (doc) => {
      const workspaces = doc?.workspaces && typeof doc.workspaces === 'object' ? { ...doc.workspaces } : {};
      const bucket = workspaces[wsHash] && typeof workspaces[wsHash] === 'object' ? { ...workspaces[wsHash] } : {};
      const prev = Object.hasOwn(bucket, slug) ? bucket[slug] : null;
      const prevRuns = Number(prev?.runs);
      saved = {
        name: slug,
        description: String(description || '').trim().slice(0, 200),
        command: cmd,
        tags: cleanTags,
        runs: Number.isFinite(prevRuns) && prevRuns >= 0 ? prevRuns : 0,
        updatedAt: safeNowMs,
      };
      bucket[slug] = saved;
      const entries = Object.entries(bucket)
        .sort((a, b) => {
          if (a[0] === slug) return -1;
          if (b[0] === slug) return 1;
          return toFiniteTs(b[1]?.updatedAt) - toFiniteTs(a[1]?.updatedAt);
        })
        .slice(0, 40);
      workspaces[wsHash] = Object.fromEntries(entries);
      const wsEntries = Object.entries(workspaces);
      if (wsEntries.length > MAX_WORKSPACES) {
        const bucketLatestTs = (b) => {
          if (!b || typeof b !== 'object') return 0;
          let maxTs = 0;
          for (const item of Object.values(b)) {
            const ts = toFiniteTs(item?.updatedAt);
            if (ts > maxTs) maxTs = ts;
          }
          return maxTs;
        };
        wsEntries.sort((a, b) => {
          if (a[0] === wsHash) return -1;
          if (b[0] === wsHash) return 1;
          return bucketLatestTs(b[1]) - bucketLatestTs(a[1]);
        });
        return { workspaces: Object.fromEntries(wsEntries.slice(0, MAX_WORKSPACES)) };
      }
      return { workspaces };
    }, { spaces: 2 });
  } catch (err) {
    return { ok: false, error: `block_write_error: ${err?.message || 'unknown'}` };
  }

  return { ok: true, block: saved };
}

export function listReusableBlocks(opts = {}) {
  const { workspaceRoot = process.cwd(), query = '', cacheDir = '' } = opts && typeof opts === 'object' ? opts : {};
  const wsHash = normWsHash(workspaceRoot);
  const file = join(resolveBaseCacheDir(cacheDir, { create: false }), 'reusable-blocks.json');
  if (!existsSync(file)) return [];
  const doc = safeReadJsonSync(file, () => ({ workspaces: {} }), { selfHeal: false });
  const bucket = doc?.workspaces?.[wsHash];
  if (!bucket || typeof bucket !== 'object') return [];
  const q = String(query || '').trim().toLowerCase();
  const all = Object.values(bucket).filter((b) => b && b.name && b.command);
  if (!q) return all.sort((a, b) => toFiniteTs(b.updatedAt) - toFiniteTs(a.updatedAt));
  const rawTokens = q.split(/\s+/).filter(Boolean);
  const longTokens = rawTokens.filter((t) => t.length >= 2);
  const tokens = longTokens.length > 0 ? longTokens : rawTokens;
  return all
    .filter((b) => {
      const tagsStr = Array.isArray(b.tags) ? b.tags.join(' ') : '';
      const hay = `${b.name} ${b.description || ''} ${tagsStr} ${b.command}`.toLowerCase();
      return tokens.some((t) => hay.includes(t));
    })
    .sort((a, b) => toFiniteTs(b.updatedAt) - toFiniteTs(a.updatedAt));
}

// ============================================================================
// 2. OpenSpec Lightweight Delta-Spec Ledger (`explore -> propose -> apply -> archive`)
// ============================================================================

const VALID_SPEC_PHASES = new Set(['explore', 'propose', 'apply', 'archive']);

function resolveSpecsDir(workspaceRoot = process.cwd(), customCacheDir = '', { create = true } = {}) {
  const dir = join(resolveBaseCacheDir(customCacheDir, { create }), 'specs', normWsHash(workspaceRoot));
  if (create && !existsSync(dir)) mkdirSync(dir, { recursive: true });
  return dir;
}

export function upsertOpenSpecDelta(opts = {}) {
  const {
    workspaceRoot = process.cwd(),
    slug: rawSlug = '',
    title = '',
    phase = 'propose',
    content = '',
    cacheDir = '',
    nowMs = Date.now(),
  } = opts && typeof opts === 'object' ? opts : {};
  const cleanRawSlug = String(rawSlug || '').trim();
  const cleanTitle = String(title || '').trim();
  const slug = sanitizeSpecSlug(cleanRawSlug || cleanTitle);
  if (!slug) {
    return { ok: false, error: 'invalid_spec_slug' };
  }
  const cleanPhase = VALID_SPEC_PHASES.has(String(phase).toLowerCase()) ? String(phase).toLowerCase() : 'propose';
  const body = String(content || '').trim();
  const filePayload = `${body}\n`;
  const byteLength = Buffer.byteLength(filePayload, 'utf8');
  if (byteLength > MAX_OPENSPEC_BYTES) {
    return {
      ok: false,
      error: `spec_exceeds_50kb_cap (${byteLength} > ${MAX_OPENSPEC_BYTES} bytes)`,
      byteLength,
    };
  }

  const safeNowMs = normalizeNowMs(nowMs);
  let savedMeta = null;
  let mdPath = '';
  try {
    const dir = resolveSpecsDir(workspaceRoot, cacheDir, { create: true });
    const metaPath = join(dir, `${slug}.meta.json`);
    mdPath = join(dir, `${slug}.md`);
    withFileLockSync(metaPath, () => {
      const existingMeta = existsSync(metaPath)
        ? safeReadJsonSync(metaPath, () => null, { selfHeal: false })
        : null;
      savedMeta = {
        slug,
        title: (cleanTitle || String(existingMeta?.title || '').trim() || slug).slice(0, 140),
        phase: cleanPhase,
        byteLength,
        updatedAt: new Date(safeNowMs).toISOString(),
        updatedAtMs: safeNowMs,
      };
      let hadPrevMd = false;
      let prevMdBuf = null;
      try {
        prevMdBuf = readFileSync(mdPath);
        hadPrevMd = true;
      } catch (readErr) {
        if (readErr?.code !== 'ENOENT') throw readErr;
      }
      atomicWriteJsonSync(mdPath, filePayload, { raw: true });
      try {
        atomicWriteJsonSync(metaPath, savedMeta);
      } catch (metaErr) {
        try {
          if (hadPrevMd) {
            try {
              atomicWriteJsonSync(mdPath, prevMdBuf.toString('utf8'), { raw: true });
            } catch {
              writeFileSync(mdPath, prevMdBuf);
            }
          } else {
            rmSync(mdPath, { force: true });
          }
        } catch {}
        throw metaErr;
      }
    });
  } catch (err) {
    return { ok: false, error: `spec_write_error: ${err?.message || 'unknown'}` };
  }

  return { ok: true, spec: savedMeta, mdPath };
}

export function listOpenSpecDeltas(opts = {}) {
  const { workspaceRoot = process.cwd(), includeArchived = false, cacheDir = '' } = opts && typeof opts === 'object' ? opts : {};
  const dir = resolveSpecsDir(workspaceRoot, cacheDir, { create: false });
  if (!existsSync(dir)) return [];
  let files = [];
  try {
    files = readdirSync(dir).filter((f) => f.endsWith('.meta.json'));
  } catch {
    return [];
  }
  const specs = [];
  for (const f of files) {
    const meta = safeReadJsonSync(join(dir, f), () => null, { selfHeal: false });
    if (!meta || !meta.slug) continue;
    if (!includeArchived && meta.phase === 'archive') continue;
    specs.push(meta);
  }
  return specs.sort((a, b) => Number(b.updatedAtMs || 0) - Number(a.updatedAtMs || 0));
}

export function readOpenSpecDelta(opts = {}) {
  const { workspaceRoot = process.cwd(), slug: rawSlug = '', cacheDir = '' } = opts && typeof opts === 'object' ? opts : {};
  const slug = sanitizeSpecSlug(rawSlug);
  if (!slug) return { ok: false, error: 'invalid_spec_slug' };
  const dir = resolveSpecsDir(workspaceRoot, cacheDir, { create: false });
  if (!existsSync(dir)) return { ok: false, error: 'spec_not_found' };
  const metaPath = join(dir, `${slug}.meta.json`);
  const mdPath = join(dir, `${slug}.md`);
  if (!existsSync(metaPath) || !existsSync(mdPath)) {
    return { ok: false, error: 'spec_not_found' };
  }
  try {
    return withFileLockSync(metaPath, () => {
      if (!existsSync(metaPath) || !existsSync(mdPath)) {
        return { ok: false, error: 'spec_not_found' };
      }
      const meta = safeReadJsonSync(metaPath, () => null, { selfHeal: false, throwOnIoError: true });
      if (!meta || typeof meta !== 'object' || Array.isArray(meta) || !meta.slug) {
        if (!existsSync(metaPath)) return { ok: false, error: 'spec_not_found' };
        return { ok: false, error: 'corrupt_spec_meta' };
      }
      for (let attempt = 0; attempt < 3; attempt++) {
        try {
          const content = readFileSync(mdPath, 'utf8');
          return { ok: true, spec: meta, content };
        } catch (err) {
          if ((err?.code === 'EPERM' || err?.code === 'EBUSY' || err?.code === 'EACCES') && attempt < 2) {
            sleepSync(25 * (attempt + 1));
            continue;
          }
          return {
            ok: false,
            error: err?.code === 'ENOENT' ? 'spec_not_found' : `spec_read_error: ${err?.message || 'unknown'}`,
          };
        }
      }
      return { ok: false, error: 'spec_read_error' };
    }, { createDir: false });
  } catch (err) {
    if (err?.code === 'ENOENT') {
      return { ok: false, error: 'spec_not_found' };
    }
    return { ok: false, error: `spec_read_error: ${err?.message || 'unknown'}` };
  }
}

export function formatActiveSpecsForHandoff(workspaceRoot = process.cwd(), opts = {}) {
  const { cacheDir = '' } = opts && typeof opts === 'object' ? opts : {};
  const active = listOpenSpecDeltas({ workspaceRoot, includeArchived: false, cacheDir }).slice(0, 4);
  if (active.length === 0) return '';
  const items = active.map((s) => `\`${s.slug}\` [${s.phase}, ${Math.max(1, Math.round((s.byteLength || 0) / 1024))}KB]`).join(', ');
  return `- Active OpenSpec Deltas: ${items}`;
}
