/**
 * @file skill-registry-bridge.mjs
 * @description Local-first skill discovery & quarantined external import bridge (inspired by vercel-labs/skills `find-skills`).
 * Enforces strict path/slug validation, AgentShield scanning (trojan BiDi, secrets, prompt injection),
 * and Skill-Architect Negative Transfer & sibling collision checks before any SKILL.md lands in `skills/`.
 */

import { copyFileSync, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, renameSync, rmdirSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { scanSkillFile } from './agent-shield.mjs';
import { ensureTunnelCacheDir, resolveTunnelCacheDir } from './cache-dir.mjs';
import { expandRuQueryToEnTerms } from './ru-en-lexicon.mjs';
import { sleepSync, withFileLockSync } from './safe-json.mjs';
import { auditSkill, DEFAULT_SKILLS_ROOT, parseYamlFrontmatter } from '../skills/skill-architect/scripts/audit-skill.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = join(__dirname, '..');

const SKILL_SLUG_RE = /^[a-z0-9][a-z0-9-]{0,62}$/;
const REPO_SLUG_RE = /^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/;
const UNSAFE_KEYS = new Set(['__proto__', 'constructor', 'prototype', 'toString', 'valueOf', 'hasOwnProperty']);
const WIN_RESERVED_SEGMENT_RE = /^(?:con|prn|aux|nul|com[1-9]|lpt[1-9])(?:\.|$)/i;
const INVALID_WIN_PATH_CHARS_RE = /[\x00-\x1f<>:"|?*]/;
const WIN_FS_RETRY_CODES = new Set(['EPERM', 'EBUSY', 'EACCES', 'ENOTEMPTY']);
const INSTALL_TX_DIR_NAME = '.install-staging';
const MAX_QUARANTINE_FILE_BYTES = 512 * 1024;
const MAX_QUARANTINE_FILES = 120;
const MAX_QUARANTINE_DEPTH = 4;
const FORBIDDEN_BINARY_EXT_RE = /\.(?:exe|dll|so|dylib|bat|cmd|ps1|bin|wasm|node|zip|tar|gz)$/i;
const LOCAL_SKILL_MD_CACHE = new Map();
const MAX_SKILL_MD_CACHE = 128;

export function validateSkillSlug(raw = '') {
  const s = typeof raw === 'string' ? raw.trim().toLowerCase() : '';
  if (!s || UNSAFE_KEYS.has(s) || !SKILL_SLUG_RE.test(s) || WIN_RESERVED_SEGMENT_RE.test(s)) return '';
  return s;
}

export function validateRepoSlug(raw = '') {
  const s = typeof raw === 'string' ? raw.trim() : '';
  if (!s || s.includes('..') || !REPO_SLUG_RE.test(s)) return '';
  return s;
}

function tokenizeQuery(query = '') {
  const raw = String(query || '').trim().toLowerCase();
  const ruExp = expandRuQueryToEnTerms(raw, { maxTerms: 20 });
  const baseTokens = raw.split(/[^a-zа-яё0-9-]+/i).filter((t) => t.length >= 2);
  return Array.from(new Set([...baseTokens, ...(ruExp.enTerms || []).map((t) => t.toLowerCase())]));
}

function collectLocalSkills(skillsRoots = []) {
  const entries = [];
  const seen = new Set();

  for (const root of skillsRoots) {
    if (!root || !existsSync(root)) continue;
    let dirs = [];
    try {
      dirs = readdirSync(root, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const d of dirs) {
      if (!d.isDirectory()) continue;
      const slug = validateSkillSlug(d.name);
      if (!slug || seen.has(slug)) continue;
      const mdPath = join(root, d.name, 'SKILL.md');
      if (!existsSync(mdPath)) continue;
      try {
        const st = statSync(mdPath);
        if (!st.isFile()) continue;
        const isQuarantinePath = /(?:^|[\\/])skill-quarantine(?:[\\/]|$)/i.test(mdPath);
        const cached = isQuarantinePath ? null : LOCAL_SKILL_MD_CACHE.get(mdPath);
        let entry = null;
        if (cached && cached.mtimeMs === st.mtimeMs && cached.size === st.size) {
          LOCAL_SKILL_MD_CACHE.delete(mdPath);
          LOCAL_SKILL_MD_CACHE.set(mdPath, cached);
          entry = cached.entry;
        } else {
          const raw = readFileSync(mdPath, 'utf8');
          const fm = parseYamlFrontmatter(raw);
          entry = {
            slug,
            name: fm.name || slug,
            description: fm.description || '',
            skillDir: join(root, d.name),
            source: 'local',
            alreadyInstalled: true,
          };
          if (!isQuarantinePath) {
            if (LOCAL_SKILL_MD_CACHE.has(mdPath)) {
              LOCAL_SKILL_MD_CACHE.delete(mdPath);
            } else if (LOCAL_SKILL_MD_CACHE.size >= MAX_SKILL_MD_CACHE) {
              const oldestKey = LOCAL_SKILL_MD_CACHE.keys().next().value;
              if (oldestKey !== undefined) LOCAL_SKILL_MD_CACHE.delete(oldestKey);
            }
            LOCAL_SKILL_MD_CACHE.set(mdPath, { mtimeMs: st.mtimeMs, size: st.size, entry });
          }
        }
        seen.add(slug);
        entries.push({ ...entry });
      } catch {}
    }
  }
  return entries;
}

/**
 * Searches local skills first (Merge-Over-Create) and optionally queries remote skills.sh / GitHub registries.
 */
export async function searchSkillsCatalog(opts = {}) {
  const {
    query = '',
    workspaceRoot = process.cwd(),
    skillsRoot = DEFAULT_SKILLS_ROOT,
    includeRemote = true,
    fetchImpl = globalThis.fetch,
    timeoutMs = 4500,
    limit = 8,
  } = opts && typeof opts === 'object' && !Array.isArray(opts) ? opts : {};
  const cleanQuery = String(query || '').trim();
  const safeLimit = Math.max(1, Math.min(50, Math.round(Number(limit) || 8)));
  const safeTimeoutMs = Math.max(500, Math.min(30000, Math.round(Number(timeoutMs) || 4500)));
  const effectiveSkillsRoot =
    typeof skillsRoot === 'string' && skillsRoot.trim() ? skillsRoot.trim() : DEFAULT_SKILLS_ROOT;
  const tokens = tokenizeQuery(cleanQuery);
  const searchRoots = [resolve(effectiveSkillsRoot)];
  if (workspaceRoot && existsSync(workspaceRoot)) {
    const seenRoots = new Set([searchRoots[0].toLowerCase()]);
    for (const cand of [
      resolve(workspaceRoot, '.agents', 'skills'),
      resolve(workspaceRoot, '.gemini', 'skills'),
      resolve(workspaceRoot, 'skills'),
    ]) {
      const k = cand.toLowerCase();
      if (!seenRoots.has(k)) {
        seenRoots.add(k);
        searchRoots.push(cand);
      }
    }
  }

  const localSkills = collectLocalSkills(searchRoots);
  const localSlugSet = new Set(localSkills.map((s) => s.slug));

  const scoreText = (text) => {
    const hay = String(text || '').toLowerCase();
    if (!tokens.length) return 1;
    let sc = 0;
    if (cleanQuery && hay.includes(cleanQuery.toLowerCase())) sc += 6;
    for (const tok of tokens) {
      if (hay.includes(tok)) sc += 2;
    }
    return sc;
  };

  const localMatches = localSkills
    .map((sk) => ({ ...sk, score: scoreText(`${sk.slug} ${sk.name} ${sk.description}`) }))
    .filter((sk) => (tokens.length === 0 ? true : sk.score > 0))
    .sort((a, b) => b.score - a.score || a.slug.localeCompare(b.slug))
    .slice(0, safeLimit);

  let remoteMatches = [];
  let remoteError = '';
  let offlineFallback = false;

  if (includeRemote && cleanQuery && typeof fetchImpl === 'function') {
    const url = `https://skills.sh/api/search?q=${encodeURIComponent(cleanQuery)}&limit=${Math.min(20, Math.max(4, safeLimit))}`;
    try {
      const resp = await fetchImpl(url, {
        headers: { Accept: 'application/json', 'User-Agent': 'antigravity-model-router/4.12.8' },
        signal: AbortSignal.timeout(safeTimeoutMs),
      });
      if (!resp.ok) {
        try { await resp?.body?.cancel?.(); } catch {}
        remoteError = `http_${resp.status}`;
      } else {
        const data = await resp.json();
        const rawList = Array.isArray(data) ? data : (Array.isArray(data?.skills) ? data.skills : []);
        remoteMatches = rawList
          .slice(0, safeLimit)
          .map((item) => {
            const slug = validateSkillSlug(item?.slug || item?.skillId || item?.name || '');
            const sourceRepo = validateRepoSlug(item?.source || item?.repo || item?.repository || '');
            const alreadyInstalled = Boolean(slug && localSlugSet.has(slug));
            return {
              slug: slug || String(item?.name || 'unknown').slice(0, 64),
              name: String(item?.name || slug || 'unknown'),
              sourceRepo,
              installs: Number(item?.installs || item?.stars || 0),
              description: String(item?.description || '').slice(0, 260),
              alreadyInstalled,
              mergeRecommended: alreadyInstalled,
              source: 'remote',
            };
          });
      }
    } catch (err) {
      offlineFallback = true;
      remoteError = String(err?.message || 'network_unavailable');
    }
  }

  return {
    ok: true,
    query: cleanQuery,
    localMatches,
    remoteMatches,
    remoteError,
    offlineFallback,
  };
}

function isPathInsideRoot(rootAbs, targetAbs) {
  const rel = relative(rootAbs, targetAbs);
  return Boolean(rel) && rel !== '..' && !rel.startsWith(`..${sep}`) && !rel.startsWith('../') && !isAbsolute(rel);
}

function rmWithWinRetry(targetPath) {
  for (let attempt = 0; attempt < 5; attempt++) {
    try {
      rmSync(targetPath, { recursive: true, force: true });
      return true;
    } catch (err) {
      if (err?.code === 'ENOENT') return true;
      if (attempt < 4 && WIN_FS_RETRY_CODES.has(err?.code)) {
        sleepSync(25 * (attempt + 1));
        continue;
      }
      return false;
    }
  }
  return false;
}

function isOrphanSkillTxEntry(entryName, cleanSlug, allowUnprefixed = false) {
  const name = process.platform === 'win32' ? String(entryName || '').toLowerCase() : String(entryName || '');
  const slug = process.platform === 'win32' ? String(cleanSlug || '').toLowerCase() : String(cleanSlug || '');
  if (!name || !slug) return false;
  if (name.startsWith(`.${slug}.bak-`) || name.startsWith(`.${slug}.stage-`)) return true;
  if (allowUnprefixed && (name.startsWith(`${slug}.bak-`) || name.startsWith(`${slug}.stage-`))) return true;
  return false;
}

function hasOrphanSkillTxDirs(rootAbs, cleanSlug) {
  try {
    if (!existsSync(rootAbs) || !statSync(rootAbs).isDirectory()) return false;
    for (const ent of readdirSync(rootAbs, { withFileTypes: true })) {
      if (isOrphanSkillTxEntry(ent.name, cleanSlug, false)) return true;
    }
    const txRoot = join(rootAbs, INSTALL_TX_DIR_NAME);
    if (existsSync(txRoot) && statSync(txRoot).isDirectory()) {
      for (const ent of readdirSync(txRoot, { withFileTypes: true })) {
        if (isOrphanSkillTxEntry(ent.name, cleanSlug, true)) return true;
      }
    }
  } catch {}
  return false;
}

function sweepOrphanSkillTxDirs(rootAbs, cleanSlug) {
  let removed = 0;
  try {
    if (existsSync(rootAbs) && statSync(rootAbs).isDirectory()) {
      for (const ent of readdirSync(rootAbs, { withFileTypes: true })) {
        if (!isOrphanSkillTxEntry(ent.name, cleanSlug, false)) continue;
        if (rmWithWinRetry(join(rootAbs, ent.name))) removed += 1;
      }
    }
  } catch {}
  const txRoot = join(rootAbs, INSTALL_TX_DIR_NAME);
  try {
    if (existsSync(txRoot) && statSync(txRoot).isDirectory()) {
      for (const ent of readdirSync(txRoot, { withFileTypes: true })) {
        if (!isOrphanSkillTxEntry(ent.name, cleanSlug, true)) continue;
        if (rmWithWinRetry(join(txRoot, ent.name))) removed += 1;
      }
      try {
        rmdirSync(txRoot);
      } catch {}
    }
  } catch {}
  return removed;
}

function sanitizeRelativeSkillPath(relPath = '') {
  const raw = String(relPath || '').replace(/\\/g, '/').replace(/^\/+/, '').trim();
  if (!raw || INVALID_WIN_PATH_CHARS_RE.test(raw)) return '';
  const parts = raw.split('/').filter((seg) => seg && seg !== '.');
  if (parts.length === 0 || parts.includes('..')) return '';
  for (const seg of parts) {
    if (INVALID_WIN_PATH_CHARS_RE.test(seg) || WIN_RESERVED_SEGMENT_RE.test(seg) || /[. ]$/.test(seg)) {
      return '';
    }
  }
  return parts.join('/');
}

function collectFilesRecursive(dirAbs, baseAbs = dirAbs, depth = 0, out = [], opts = {}) {
  const maxDepth = Number.isInteger(opts?.maxDepth) ? opts.maxDepth : MAX_QUARANTINE_DEPTH;
  const maxFiles = Number.isInteger(opts?.maxFiles) ? opts.maxFiles : MAX_QUARANTINE_FILES;
  const meta = opts && typeof opts.meta === 'object' ? opts.meta : null;
  const realRootAbs = typeof opts?.realRootAbs === 'string' && opts.realRootAbs ? opts.realRootAbs : '';
  let dirLst;
  try {
    dirLst = lstatSync(dirAbs);
  } catch {
    return out;
  }
  if (dirLst.isSymbolicLink() || !dirLst.isDirectory()) return out;
  if (realRootAbs) {
    try {
      const realDir = realpathSync(dirAbs);
      if (realDir !== realRootAbs && !isPathInsideRoot(realRootAbs, realDir)) return out;
    } catch {
      return out;
    }
  }
  if (depth > maxDepth) {
    if (meta) {
      meta.truncated = true;
      meta.maxDepthExceeded = true;
    }
    return out;
  }
  let entries = [];
  try {
    entries = readdirSync(dirAbs, { withFileTypes: true });
  } catch (err) {
    if (err?.code !== 'ENOENT' && meta && !meta.readError) {
      meta.readError = {
        relPath: relative(baseAbs, dirAbs).replace(/\\/g, '/') || '.',
        code: err?.code || 'EIO',
        message: String(err?.message || 'read_error'),
      };
    }
    return out;
  }
  for (const ent of entries) {
    if (typeof ent.isSymbolicLink === 'function' && ent.isSymbolicLink()) continue;
    const full = join(dirAbs, ent.name);
    if (ent.isDirectory()) {
      collectFilesRecursive(full, baseAbs, depth + 1, out, opts);
      if (meta?.truncated) break;
    } else if (ent.isFile()) {
      if (out.length >= maxFiles) {
        if (meta) {
          meta.truncated = true;
          meta.maxFilesExceeded = true;
        }
        break;
      }
      if (realRootAbs) {
        try {
          const fLst = lstatSync(full);
          if (fLst.isSymbolicLink() || !fLst.isFile()) continue;
          const realFile = realpathSync(full);
          if (!isPathInsideRoot(realRootAbs, realFile)) continue;
        } catch (err) {
          if (err?.code !== 'ENOENT' && meta && !meta.readError) {
            meta.readError = {
              relPath: relative(baseAbs, full).replace(/\\/g, '/'),
              code: err?.code || 'EIO',
              message: String(err?.message || 'read_error'),
            };
          }
          continue;
        }
      }
      const rel = relative(baseAbs, full).replace(/\\/g, '/');
      if (rel) out.push({ fullPath: full, relPath: rel });
    }
  }
  return out;
}

/**
 * Removes orphan quarantine directories older than `maxAgeMs` (default 30 minutes).
 * @param {string} quarantineRoot
 * @param {number} [maxAgeMs=1800000]
 * @returns {number} Number of removed directories
 */
export function pruneStaleQuarantineDirs(quarantineRoot, maxAgeMs = 30 * 60 * 1000) {
  if (!quarantineRoot || !existsSync(quarantineRoot)) return 0;
  const ttlMs = Number.isFinite(Number(maxAgeMs)) && Number(maxAgeMs) >= 0 ? Number(maxAgeMs) : 30 * 60 * 1000;
  const cutoff = Date.now() - ttlMs;
  let removed = 0;
  let entries = [];
  try {
    entries = readdirSync(quarantineRoot, { withFileTypes: true });
  } catch {
    return 0;
  }
  for (const ent of entries) {
    if (!ent.isDirectory()) continue;
    const full = join(quarantineRoot, ent.name);
    try {
      const st = statSync(full);
      if (st.mtimeMs < cutoff) {
        rmSync(full, { recursive: true, force: true });
        removed += 1;
      }
    } catch {}
  }
  return removed;
}

/**
 * Stages a candidate skill in `.cache/skill-quarantine/` and runs AgentShield + Skill-Architect audits.
 */
export function quarantineAndAuditSkillCandidate(opts = {}) {
  const {
    slug = '',
    skillMarkdown = '',
    extraFiles = {},
    existingSkillsRoot = DEFAULT_SKILLS_ROOT,
    cacheDir = '',
    lang = 'ru',
  } = opts && typeof opts === 'object' && !Array.isArray(opts) ? opts : {};
  const isEn = String(lang || '').trim().toLowerCase() === 'en';
  const cleanSlug = validateSkillSlug(slug);
  if (!cleanSlug) {
    return { ok: false, approved: false, error: 'invalid_skill_slug', reasons: [isEn ? 'Invalid skill slug' : 'Некорректный slug навыка'] };
  }
  const mdText = typeof skillMarkdown === 'string' ? skillMarkdown : '';
  if (!mdText.trim()) {
    return { ok: false, approved: false, error: 'empty_skill_markdown', reasons: [isEn ? 'Empty SKILL.md' : 'Пустой SKILL.md'] };
  }

  const baseCache = ensureTunnelCacheDir(cacheDir ? resolve(cacheDir) : resolveTunnelCacheDir(PLUGIN_ROOT));
  const quarantineRoot = join(baseCache, 'skill-quarantine');
  pruneStaleQuarantineDirs(quarantineRoot);
  const runDir = join(quarantineRoot, `q-${cleanSlug}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`);
  const qDir = join(runDir, cleanSlug);

  try {
    mkdirSync(qDir, { recursive: true });
    const shieldFindings = [];
    const mdBytes = Buffer.byteLength(mdText, 'utf8');
    if (mdBytes > MAX_QUARANTINE_FILE_BYTES || mdText.includes('\0')) {
      shieldFindings.push({
        file: join(qDir, 'SKILL.md'),
        kind: 'skill',
        severity: 'critical',
        ruleId: 'skill_oversized_or_binary',
        message: isEn
          ? `SKILL.md exceeds ${Math.round(MAX_QUARANTINE_FILE_BYTES / 1024)} KB limit or contains binary data`
          : `SKILL.md превышает лимит ${Math.round(MAX_QUARANTINE_FILE_BYTES / 1024)} КБ или содержит бинарные данные`,
        excerpt: '',
      });
    }

    const skillMdPath = join(qDir, 'SKILL.md');
    writeFileSync(skillMdPath, mdText.slice(0, MAX_QUARANTINE_FILE_BYTES), 'utf8');

    let stagedFilesCount = 1; // SKILL.md
    let limitExceeded = false;
    const pushLimitsExceededFinding = (excerpt = '') => {
      if (limitExceeded) return;
      limitExceeded = true;
      shieldFindings.push({
        file: excerpt || qDir,
        kind: 'skill',
        severity: 'critical',
        ruleId: 'skill_package_limits_exceeded',
        message: isEn
          ? `Skill package exceeds safety limits (max ${MAX_QUARANTINE_FILES} files, max depth ${MAX_QUARANTINE_DEPTH})`
          : `Пакет навыка превышает безопасные лимиты (макс. ${MAX_QUARANTINE_FILES} файлов, макс. глубина ${MAX_QUARANTINE_DEPTH})`,
        excerpt: excerpt || '',
      });
    };

    if (extraFiles && typeof extraFiles === 'object' && !Array.isArray(extraFiles)) {
      for (const [rawRel, content] of Object.entries(extraFiles)) {
        const safeRel = sanitizeRelativeSkillPath(rawRel);
        if (!safeRel || safeRel.toUpperCase() === 'SKILL.MD') continue;
        const relDepth = safeRel.split('/').length - 1;
        if (relDepth > MAX_QUARANTINE_DEPTH) {
          pushLimitsExceededFinding(safeRel);
          continue;
        }
        if (stagedFilesCount >= MAX_QUARANTINE_FILES) {
          pushLimitsExceededFinding(safeRel);
          break;
        }
        if (FORBIDDEN_BINARY_EXT_RE.test(safeRel)) {
          shieldFindings.push({
            file: safeRel,
            kind: 'skill',
            severity: 'critical',
            ruleId: 'skill_oversized_or_binary',
            message: isEn
              ? `Forbidden binary or executable attachment: ${safeRel}`
              : `Запрещённое бинарное или исполняемое вложение: ${safeRel}`,
            excerpt: safeRel,
          });
          continue;
        }
        if (content && typeof content === 'object' && !Buffer.isBuffer(content) && content.oversizedOrBinary) {
          shieldFindings.push({
            file: safeRel,
            kind: 'skill',
            severity: 'critical',
            ruleId: 'skill_oversized_or_binary',
            message: isEn
              ? `Attachment exceeds 512 KB or is binary: ${safeRel}`
              : `Вложение превышает 512 КБ или является бинарным: ${safeRel}`,
            excerpt: safeRel,
          });
          continue;
        }
        const isBuf = Buffer.isBuffer(content);
        const rawText = isBuf ? content.toString('utf8') : String(content ?? '');
        const hasNull = isBuf ? content.includes(0) : rawText.includes('\0');
        const byteSize = isBuf ? content.length : Buffer.byteLength(rawText, 'utf8');
        if (hasNull || byteSize > MAX_QUARANTINE_FILE_BYTES) {
          shieldFindings.push({
            file: safeRel,
            kind: 'skill',
            severity: 'critical',
            ruleId: 'skill_oversized_or_binary',
            message: isEn
              ? `Attachment ${safeRel} exceeds 512 KB or contains null bytes`
              : `Вложение ${safeRel} превышает 512 КБ или содержит нулевые байты`,
            excerpt: safeRel,
          });
          continue;
        }
        const dest = resolve(qDir, safeRel);
        if (!isPathInsideRoot(resolve(qDir), dest)) continue;
        mkdirSync(dirname(dest), { recursive: true });
        writeFileSync(dest, rawText, 'utf8');
        stagedFilesCount += 1;
      }
    }

    // Scan ALL quarantined files (SKILL.md + scripts/* + references/* + evals/*), fail closed if limits exceeded
    const scanMeta = { truncated: false, maxDepthExceeded: false, maxFilesExceeded: false };
    const allQuarantinedFiles = collectFilesRecursive(qDir, qDir, 0, [], {
      maxDepth: MAX_QUARANTINE_DEPTH,
      maxFiles: MAX_QUARANTINE_FILES,
      meta: scanMeta,
    });
    if (scanMeta.truncated) {
      pushLimitsExceededFinding();
    }
    for (const qFile of allQuarantinedFiles) {
      shieldFindings.push(...scanSkillFile(qFile.fullPath, { lang: isEn ? 'en' : 'ru' }));
    }
    const shieldBlocking = shieldFindings.filter((f) => f.severity === 'critical' || f.severity === 'high');
    const existingAbs = resolve(existingSkillsRoot || DEFAULT_SKILLS_ROOT);
    const skillAudit = auditSkill(qDir, { skillsRoot: existingAbs });

    const collisions = Array.isArray(skillAudit?.triggerEval?.collisions) ? skillAudit.triggerEval.collisions : [];
    const maxCollision = collisions.reduce((mx, c) => Math.max(mx, Number(c?.similarity || 0)), 0);

    const reasons = [];
    if (shieldBlocking.length > 0) {
      reasons.push(
        isEn
          ? `AgentShield blocked threat: ${Array.from(new Set(shieldBlocking.map((f) => f.ruleId))).join(', ')}`
          : `AgentShield заблокировал угрозу: ${Array.from(new Set(shieldBlocking.map((f) => f.ruleId))).join(', ')}`
      );
    }
    if ((skillAudit?.errorsCount || 0) > 0) {
      const ids = (skillAudit.findings || []).filter((f) => f.severity === 'error').map((f) => f.id).join(', ');
      reasons.push(
        isEn
          ? `Skill-Architect found errors (${skillAudit.errorsCount}): ${ids}`
          : `Skill-Architect обнаружил ошибки (${skillAudit.errorsCount}): ${ids}`
      );
    }
    if (maxCollision >= 0.55) {
      reasons.push(
        isEn
          ? `High trigger collision (>=0.55) with existing skills (${maxCollision})`
          : `Высокая коллизия триггеров (>=0.55) с существующими навыками (${maxCollision})`
      );
    }

    const approved = shieldBlocking.length === 0 && (skillAudit?.errorsCount || 0) === 0 && maxCollision < 0.55;

    return {
      ok: true,
      approved,
      slug: cleanSlug,
      quarantineDir: qDir,
      quarantineRunDir: runDir,
      auditedFiles: allQuarantinedFiles.map((f) => f.relPath),
      shieldFindings,
      shieldBlockingCount: shieldBlocking.length,
      skillAudit,
      maxCollision,
      reasons,
    };
  } catch (err) {
    rmWithWinRetry(runDir);
    throw err;
  }
}

/**
 * Installs a candidate skill only after passing quarantine security & Negative Transfer verification.
 */
export function installQuarantinedSkill(opts = {}) {
  const {
    quarantineDir = '',
    skillMarkdown = '',
    extraFiles = {},
    slug = '',
    targetSkillsDir = DEFAULT_SKILLS_ROOT,
    existingSkillsRoot = '',
    cacheDir = '',
    source = 'external',
    force = false,
    dryRun = false,
    lang = 'ru',
  } = opts && typeof opts === 'object' && !Array.isArray(opts) ? opts : {};
  const cleanSlug = validateSkillSlug(slug);
  if (!cleanSlug) {
    return { ok: false, installed: false, blocked: true, error: 'invalid_skill_slug' };
  }

  const hasSkillQuarantineAncestor = (targetPath) => {
    let cur = resolve(targetPath);
    let parent = dirname(cur);
    while (parent && parent !== cur) {
      if (basename(parent) === 'skill-quarantine') return true;
      cur = parent;
      parent = dirname(cur);
    }
    return false;
  };

  const cleanupQuarantine = (dir) => {
    try {
      if (!dir || typeof dir !== 'string') return;
      const absDir = resolve(dir);
      if (!hasSkillQuarantineAncestor(absDir)) return;
      if (existsSync(absDir)) {
        let realDir = '';
        try {
          realDir = realpathSync(absDir);
        } catch {
          return;
        }
        if (!hasSkillQuarantineAncestor(realDir)) return;
        rmSync(absDir, { recursive: true, force: true });
      }
      const parent = dirname(absDir);
      if (
        basename(parent).startsWith('q-') &&
        basename(dirname(parent)) === 'skill-quarantine' &&
        existsSync(parent)
      ) {
        let realParent = '';
        try {
          realParent = realpathSync(parent);
        } catch {
          return;
        }
        if (hasSkillQuarantineAncestor(realParent)) {
          rmSync(parent, { recursive: true, force: true });
        }
      }
    } catch {}
  };
  const isEn = String(lang || '').trim().toLowerCase() === 'en';
  let audit = null;

  try {
    let md = typeof skillMarkdown === 'string' ? skillMarkdown : '';
    const mergedExtra = Object.create(null);
    if (extraFiles && typeof extraFiles === 'object' && !Array.isArray(extraFiles)) {
      for (const [k, v] of Object.entries(extraFiles)) {
        mergedExtra[k] = v;
      }
    }
    const quarantineMdPath = quarantineDir ? join(quarantineDir, 'SKILL.md') : '';
    if (!md && quarantineMdPath && existsSync(quarantineMdPath)) {
      let realQRoot = '';
      let mdStat = null;
      try {
        realQRoot = realpathSync(quarantineDir);
        mdStat = lstatSync(quarantineMdPath);
      } catch {
        return { ok: false, installed: false, error: 'skill_md_not_a_file' };
      }
      if (mdStat.isSymbolicLink() || !mdStat.isFile()) {
        return { ok: false, installed: false, error: 'skill_md_not_a_file' };
      }
      let realMdPath = '';
      try {
        realMdPath = realpathSync(quarantineMdPath);
      } catch {
        return { ok: false, installed: false, error: 'skill_md_not_a_file' };
      }
      if (!isPathInsideRoot(realQRoot, realMdPath)) {
        return { ok: false, installed: false, blocked: true, securityBlocked: true, error: 'unsafe_symlink_path' };
      }
      if (mdStat.size > MAX_QUARANTINE_FILE_BYTES) {
        return {
          ok: false,
          installed: false,
          blocked: true,
          securityBlocked: true,
          error: 'skill_file_oversized',
          reasons: [
            isEn
              ? `SKILL.md exceeds safe limit ${Math.round(MAX_QUARANTINE_FILE_BYTES / 1024)} KB`
              : `SKILL.md превышает безопасный лимит ${Math.round(MAX_QUARANTINE_FILE_BYTES / 1024)} КБ`,
          ],
        };
      }
      md = readFileSync(quarantineMdPath, 'utf8');
      if (Object.keys(mergedExtra).length === 0) {
        const qMeta = { truncated: false, maxDepthExceeded: false, maxFilesExceeded: false, readError: null };
        const qFiles = collectFilesRecursive(quarantineDir, quarantineDir, 0, [], {
          maxDepth: MAX_QUARANTINE_DEPTH,
          maxFiles: MAX_QUARANTINE_FILES,
          meta: qMeta,
          realRootAbs: realQRoot,
        });
        if (qMeta.truncated) {
          return {
            ok: false,
            installed: false,
            blocked: true,
            securityBlocked: true,
            error: 'skill_package_limits_exceeded',
            reasons: [
              isEn
                ? `Skill package exceeds safety limits (max ${MAX_QUARANTINE_FILES} files, max depth ${MAX_QUARANTINE_DEPTH})`
                : `Пакет навыка превышает безопасные лимиты (макс. ${MAX_QUARANTINE_FILES} файлов, макс. глубина ${MAX_QUARANTINE_DEPTH})`,
            ],
          };
        }
        if (qMeta.readError) {
          return {
            ok: false,
            installed: false,
            blocked: true,
            securityBlocked: true,
            error: 'skill_extra_file_read_error',
            reasons: [
              isEn
                ? `Failed to read quarantined attachment ${qMeta.readError.relPath}: ${qMeta.readError.code}`
                : `Не удалось прочитать вложение в карантине ${qMeta.readError.relPath}: ${qMeta.readError.code}`,
            ],
          };
        }
        for (const f of qFiles) {
          if (f.relPath.toUpperCase() === 'SKILL.MD') continue;
          try {
            const st = lstatSync(f.fullPath);
            if (st.isSymbolicLink() || !st.isFile()) continue;
            const realFile = realpathSync(f.fullPath);
            if (!isPathInsideRoot(realQRoot, realFile)) continue;
            if (FORBIDDEN_BINARY_EXT_RE.test(f.relPath) || st.size > MAX_QUARANTINE_FILE_BYTES) {
              mergedExtra[f.relPath] = { oversizedOrBinary: true };
            } else {
              mergedExtra[f.relPath] = readFileSync(f.fullPath);
            }
          } catch (err) {
            if (err?.code === 'ENOENT') continue;
            return {
              ok: false,
              installed: false,
              blocked: true,
              securityBlocked: true,
              error: 'skill_extra_file_read_error',
              reasons: [
                isEn
                  ? `Failed to read quarantined attachment ${f.relPath}: ${err?.code || err?.message || 'read_error'}`
                  : `Не удалось прочитать вложение в карантине ${f.relPath}: ${err?.code || err?.message || 'read_error'}`,
              ],
            };
          }
        }
      }
    }

    const resolvedTargetSkillsDir =
      typeof targetSkillsDir === 'string' && targetSkillsDir.trim()
        ? targetSkillsDir.trim()
        : DEFAULT_SKILLS_ROOT;

    const rootAbs = resolve(resolvedTargetSkillsDir);
    const destDir = resolve(resolvedTargetSkillsDir, cleanSlug);
    if (!isPathInsideRoot(rootAbs, destDir)) {
      return { ok: false, installed: false, blocked: true, error: 'unsafe_target_path' };
    }

    if (!dryRun && hasOrphanSkillTxDirs(rootAbs, cleanSlug)) {
      try {
        withFileLockSync(destDir, () => {
          sweepOrphanSkillTxDirs(rootAbs, cleanSlug);
        }, { maxWaitMs: 12000 });
      } catch {}
    }

    audit = quarantineAndAuditSkillCandidate({
      slug: cleanSlug,
      skillMarkdown: md,
      extraFiles: mergedExtra,
      existingSkillsRoot: existingSkillsRoot || resolvedTargetSkillsDir,
      cacheDir,
      lang,
    });

    if (!audit.ok) {
      return { ok: false, installed: false, blocked: true, error: audit.error, audit };
    }

    // Security threats from AgentShield are never bypassed, even with force=true.
    if (audit.shieldBlockingCount > 0) {
      return {
        ok: false,
        installed: false,
        blocked: true,
        securityBlocked: true,
        reasons: audit.reasons,
        audit,
      };
    }

    if (!audit.approved && !force) {
      return {
        ok: false,
        installed: false,
        blocked: true,
        reasons: audit.reasons,
        audit,
      };
    }

    if (dryRun) {
      return {
        ok: true,
        dryRun: true,
        installed: false,
        slug: cleanSlug,
        audit,
      };
    }

    const renameWithWinRetry = (src, dst) => {
      const retryCodes = new Set(['EPERM', 'EBUSY', 'EACCES']);
      for (let attempt = 0; attempt < 5; attempt++) {
        try {
          renameSync(src, dst);
          return;
        } catch (err) {
          if (attempt < 4 && retryCodes.has(err?.code)) {
            sleepSync(25 * (attempt + 1));
            continue;
          }
          throw err;
        }
      }
    };

    if (existsSync(rootAbs) && !statSync(rootAbs).isDirectory()) {
      throw new Error(`Target skills path is not a directory: ${rootAbs}`);
    }
    withFileLockSync(destDir, () => {
      mkdirSync(rootAbs, { recursive: true });
      sweepOrphanSkillTxDirs(rootAbs, cleanSlug);
      const txRoot = join(rootAbs, INSTALL_TX_DIR_NAME);
      const suffix = `${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`;
      const stageDir = join(txRoot, `${cleanSlug}.stage-${suffix}`);
      const backupDir = join(txRoot, `${cleanSlug}.bak-${suffix}`);
      const qRootAbs = resolve(audit.quarantineDir);
      const stageDirAbs = resolve(stageDir);
      const auditedFiles = Array.isArray(audit.auditedFiles) ? audit.auditedFiles : [];

      try {
        mkdirSync(stageDirAbs, { recursive: true });
        for (const rel of auditedFiles) {
          const safeRel = sanitizeRelativeSkillPath(rel);
          if (!safeRel) continue;
          const srcPath = resolve(qRootAbs, safeRel);
          const dstPath = resolve(stageDirAbs, safeRel);
          if (!isPathInsideRoot(qRootAbs, srcPath) || !isPathInsideRoot(stageDirAbs, dstPath)) continue;
          const lst = lstatSync(srcPath);
          if (!lst.isFile() || lst.isSymbolicLink()) continue;
          mkdirSync(dirname(dstPath), { recursive: true });
          copyFileSync(srcPath, dstPath);
        }
        writeFileSync(
          join(stageDirAbs, '.user-skill.json'),
          JSON.stringify({ slug: cleanSlug, importedAt: new Date().toISOString(), source: String(source || 'external') }, null, 2),
          'utf8'
        );

        const hadExisting = existsSync(destDir);
        if (hadExisting) {
          renameWithWinRetry(destDir, backupDir);
        }
        try {
          renameWithWinRetry(stageDirAbs, destDir);
        } catch (swapErr) {
          if (hadExisting && existsSync(backupDir) && !existsSync(destDir)) {
            try { renameWithWinRetry(backupDir, destDir); } catch {}
          }
          throw swapErr;
        }
        if (hadExisting && existsSync(backupDir)) {
          rmWithWinRetry(backupDir);
        }
      } catch (innerErr) {
        if (existsSync(stageDirAbs)) {
          rmWithWinRetry(stageDirAbs);
        }
        throw innerErr;
      } finally {
        try {
          if (existsSync(txRoot)) rmdirSync(txRoot);
        } catch {}
      }
    }, { maxWaitMs: 12000 });

    return {
      ok: true,
      installed: true,
      slug: cleanSlug,
      installedDir: destDir,
      audit,
    };
  } finally {
    if (audit?.quarantineDir) {
      cleanupQuarantine(audit.quarantineDir);
    }
    if (!dryRun && quarantineDir && (!audit?.quarantineDir || resolve(quarantineDir) !== resolve(audit.quarantineDir))) {
      cleanupQuarantine(quarantineDir);
    }
  }
}

async function readResponseTextBounded(resp, maxBytes = MAX_QUARANTINE_FILE_BYTES) {
  const rawLen = resp?.headers?.get?.('content-length');
  if (rawLen !== null && rawLen !== undefined && rawLen !== '') {
    const cl = Number(rawLen);
    if (Number.isFinite(cl) && cl > maxBytes) {
      try { await resp?.body?.cancel?.(); } catch {}
      return { ok: false, oversized: true, text: '' };
    }
  }
  if (resp?.body && typeof resp.body.getReader === 'function') {
    const reader = resp.body.getReader();
    const chunks = [];
    let totalBytes = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        const buf = Buffer.isBuffer(value) ? value : Buffer.from(value);
        totalBytes += buf.length;
        if (totalBytes > maxBytes) {
          try { await reader.cancel(); } catch {}
          return { ok: false, oversized: true, text: '' };
        }
        chunks.push(buf);
      }
      return { ok: true, oversized: false, text: Buffer.concat(chunks).toString('utf8') };
    } finally {
      try { reader.releaseLock?.(); } catch {}
    }
  }
  const text = await resp.text();
  if (Buffer.byteLength(String(text || ''), 'utf8') > maxBytes) {
    return { ok: false, oversized: true, text: '' };
  }
  return { ok: true, oversized: false, text: String(text || '') };
}

/**
 * Fetches/reads a skill from a local folder or GitHub repo (`owner/repo`), quarantines, audits, and installs it.
 */
export async function importSkillFromSource(opts = {}) {
  const {
    source = '',
    slug = '',
    targetSkillsDir = DEFAULT_SKILLS_ROOT,
    existingSkillsRoot = '',
    cacheDir = '',
    force = false,
    dryRun = false,
    fetchImpl = globalThis.fetch,
    timeoutMs = 5000,
    lang = 'ru',
  } = opts && typeof opts === 'object' && !Array.isArray(opts) ? opts : {};
  const isEn = String(lang || '').trim().toLowerCase() === 'en';
  const cleanSource = String(source || '').trim();
  const cleanSlug = validateSkillSlug(slug);
  if (!cleanSource || !cleanSlug) {
    return { ok: false, installed: false, error: 'source_and_slug_required' };
  }

  const safeTimeoutMs = Math.max(500, Math.min(30000, Math.round(Number(timeoutMs) || 5000)));
  const localAbs = resolve(cleanSource);
  if (existsSync(localAbs)) {
    const st = statSync(localAbs);
    const isDirImport = st.isDirectory();
    let realLocalRoot = '';
    if (isDirImport) {
      try {
        realLocalRoot = realpathSync(localAbs);
      } catch {
        return { ok: false, installed: false, error: 'local_skill_md_not_found' };
      }
    }
    const skillMdFile = isDirImport ? join(localAbs, 'SKILL.md') : localAbs;
    let mdLst;
    try {
      mdLst = lstatSync(skillMdFile);
    } catch {
      return { ok: false, installed: false, error: 'local_skill_md_not_found' };
    }
    if (mdLst.isSymbolicLink()) {
      return {
        ok: false,
        installed: false,
        blocked: true,
        securityBlocked: true,
        error: 'unsafe_symlink_path',
        reasons: [
          isEn
            ? 'SKILL.md cannot be a symbolic link'
            : 'SKILL.md не может быть символической ссылкой',
        ],
      };
    }
    if (!mdLst.isFile()) {
      return { ok: false, installed: false, error: 'local_skill_md_not_found' };
    }
    if (isDirImport) {
      let realMdPath = '';
      try {
        realMdPath = realpathSync(skillMdFile);
      } catch {
        return { ok: false, installed: false, error: 'local_skill_md_not_found' };
      }
      if (!isPathInsideRoot(realLocalRoot, realMdPath)) {
        return {
          ok: false,
          installed: false,
          blocked: true,
          securityBlocked: true,
          error: 'unsafe_symlink_path',
          reasons: [
            isEn
              ? 'SKILL.md resolves outside the local skill directory'
              : 'SKILL.md указывает за пределы каталога навыка',
          ],
        };
      }
    }
    if (mdLst.size > MAX_QUARANTINE_FILE_BYTES) {
      return {
        ok: false,
        installed: false,
        blocked: true,
        securityBlocked: true,
        error: 'skill_file_oversized',
        reasons: [
          isEn
            ? `SKILL.md exceeds safe limit ${Math.round(MAX_QUARANTINE_FILE_BYTES / 1024)} KB`
            : `SKILL.md превышает безопасный лимит ${Math.round(MAX_QUARANTINE_FILE_BYTES / 1024)} КБ`,
        ],
      };
    }
    const md = readFileSync(skillMdFile, 'utf8');
    const extraFiles = Object.create(null);
    if (isDirImport) {
      const srcMeta = { truncated: false, maxDepthExceeded: false, maxFilesExceeded: false, readError: null };
      const collectedExtra = [];
      for (const sub of ['scripts', 'references', 'evals', 'examples', 'resources']) {
        const subDir = join(localAbs, sub);
        let subLst;
        try {
          subLst = lstatSync(subDir);
        } catch {
          continue;
        }
        if (subLst.isSymbolicLink() || !subLst.isDirectory()) continue;
        let realSubDir = '';
        try {
          realSubDir = realpathSync(subDir);
        } catch {
          continue;
        }
        if (!isPathInsideRoot(realLocalRoot, realSubDir)) continue;
        collectFilesRecursive(subDir, localAbs, 1, collectedExtra, {
          maxDepth: MAX_QUARANTINE_DEPTH,
          maxFiles: MAX_QUARANTINE_FILES - 1,
          meta: srcMeta,
          realRootAbs: realLocalRoot,
        });
        if (srcMeta.truncated) break;
      }
      if (srcMeta.truncated) {
        return {
          ok: false,
          installed: false,
          blocked: true,
          securityBlocked: true,
          error: 'skill_package_limits_exceeded',
          reasons: [
            isEn
              ? `Skill package exceeds safety limits (max ${MAX_QUARANTINE_FILES} files, max depth ${MAX_QUARANTINE_DEPTH})`
              : `Пакет навыка превышает безопасные лимиты (макс. ${MAX_QUARANTINE_FILES} файлов, макс. глубина ${MAX_QUARANTINE_DEPTH})`,
          ],
        };
      }
      if (srcMeta.readError) {
        return {
          ok: false,
          installed: false,
          blocked: true,
          securityBlocked: true,
          error: 'skill_extra_file_read_error',
          reasons: [
            isEn
              ? `Failed to read skill attachment ${srcMeta.readError.relPath}: ${srcMeta.readError.code}`
              : `Не удалось прочитать вложение навыка ${srcMeta.readError.relPath}: ${srcMeta.readError.code}`,
          ],
        };
      }
      for (const f of collectedExtra) {
        try {
          const fst = lstatSync(f.fullPath);
          if (fst.isSymbolicLink() || !fst.isFile()) continue;
          const realFile = realpathSync(f.fullPath);
          if (!isPathInsideRoot(realLocalRoot, realFile)) continue;
          if (FORBIDDEN_BINARY_EXT_RE.test(f.relPath) || fst.size > MAX_QUARANTINE_FILE_BYTES) {
            extraFiles[f.relPath] = { oversizedOrBinary: true };
          } else {
            extraFiles[f.relPath] = readFileSync(f.fullPath);
          }
        } catch (err) {
          if (err?.code === 'ENOENT') continue;
          return {
            ok: false,
            installed: false,
            blocked: true,
            securityBlocked: true,
            error: 'skill_extra_file_read_error',
            reasons: [
              isEn
                ? `Failed to read skill attachment ${f.relPath}: ${err?.code || err?.message || 'read_error'}`
                : `Не удалось прочитать вложение навыка ${f.relPath}: ${err?.code || err?.message || 'read_error'}`,
            ],
          };
        }
      }
    }
    return installQuarantinedSkill({
      skillMarkdown: md,
      extraFiles,
      slug: cleanSlug,
      source: cleanSource,
      targetSkillsDir,
      existingSkillsRoot,
      cacheDir,
      force,
      dryRun,
      lang,
    });
  }

  const repo = validateRepoSlug(cleanSource);
  if (!repo || typeof fetchImpl !== 'function') {
    return { ok: false, installed: false, error: 'invalid_source_repo_or_offline' };
  }

  const candidateUrls = [
    `https://raw.githubusercontent.com/${repo}/main/skills/${cleanSlug}/SKILL.md`,
    `https://raw.githubusercontent.com/${repo}/master/skills/${cleanSlug}/SKILL.md`,
    `https://raw.githubusercontent.com/${repo}/main/SKILL.md`,
  ];

  let fetchedMd = '';
  let fetchedUrl = '';
  let networkOrServerError = '';
  let sawOversized = false;
  for (const url of candidateUrls) {
    try {
      const resp = await fetchImpl(url, {
        headers: { 'User-Agent': 'antigravity-model-router/3.28' },
        signal: AbortSignal.timeout(safeTimeoutMs),
      });
      if (resp.ok) {
        const readRes = await readResponseTextBounded(resp, MAX_QUARANTINE_FILE_BYTES);
        if (!readRes.ok && readRes.oversized) {
          sawOversized = true;
          break;
        }
        const text = readRes.text;
        if (url.endsWith(`/${repo}/main/SKILL.md`)) {
          const repoShort = (repo.split('/')[1] || '').toLowerCase();
          const fmName = String(parseYamlFrontmatter(text)?.name || '').trim().toLowerCase();
          if (repoShort !== cleanSlug && fmName !== cleanSlug) {
            continue;
          }
        }
        fetchedMd = text;
        fetchedUrl = url;
        break;
      }
      try { await resp?.body?.cancel?.(); } catch {}
      if (resp.status !== 404) {
        networkOrServerError = `http_${resp.status}`;
      }
    } catch (err) {
      networkOrServerError = String(err?.message || 'network_unavailable');
    }
  }

  if (sawOversized) {
    return {
      ok: false,
      installed: false,
      blocked: true,
      securityBlocked: true,
      error: 'skill_file_oversized',
      reasons: [
        isEn
          ? `SKILL.md exceeds safe limit ${Math.round(MAX_QUARANTINE_FILE_BYTES / 1024)} KB`
          : `SKILL.md превышает безопасный лимит ${Math.round(MAX_QUARANTINE_FILE_BYTES / 1024)} КБ`,
      ],
      repo,
      slug: cleanSlug,
    };
  }

  if (!fetchedMd.trim()) {
    if (networkOrServerError) {
      return {
        ok: false,
        installed: false,
        offlineFallback: true,
        error: 'remote_fetch_failed',
        details: networkOrServerError,
        repo,
        slug: cleanSlug,
      };
    }
    return { ok: false, installed: false, error: 'remote_skill_not_found', repo, slug: cleanSlug };
  }

  const res = installQuarantinedSkill({
    skillMarkdown: fetchedMd,
    slug: cleanSlug,
    source: repo,
    targetSkillsDir,
    existingSkillsRoot,
    cacheDir,
    force,
    dryRun,
    lang,
  });
  return { ...res, sourceUrl: fetchedUrl };
}
