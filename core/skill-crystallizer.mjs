import { existsSync, mkdirSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { basename, dirname, join, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { sleepSync, updateJsonAtomicSync, atomicWriteJsonSync, withFileLockSync } from './safe-json.mjs';
import { ensureTunnelCacheDir, resolveTunnelCacheDir } from './cache-dir.mjs';
import { listPitfalls } from './pitfall-ledger.mjs';
import { matchSkillsAi } from './local-gpu-engine.mjs';
import { knowledgeHub } from './sqlite-knowledge-hub.mjs';

export const PLUGIN_ROOT = join(dirname(fileURLToPath(import.meta.url)), '..');
export const CACHE_DIR = resolveTunnelCacheDir(PLUGIN_ROOT);
export const CRYSTALLIZER_STATE_FILE = join(CACHE_DIR, 'skill-crystallizer.json');
export const PLUGIN_SKILLS_DIR = join(PLUGIN_ROOT, 'skills');
export const INSTALLED_PLUGIN_SKILLS_DIR = join(homedir(), '.gemini', 'config', 'plugins', 'antigravity-model-router', 'skills');
export const GLOBAL_SKILLS_DIR = join(homedir(), '.gemini', 'config', 'skills');
export const LEGACY_GLOBAL_SKILLS_DIR = join(homedir(), '.gemini', 'antigravity', 'skills');
export const MAX_BODY_LINES = 80;
export const MAX_LEARNED_PATTERNS = 15;
export const UNSAFE_KEYS = new Set([
  '__proto__',
  'constructor',
  'prototype',
  'tostring',
  'valueof',
  'hasownproperty',
  'isprototypeof',
  'propertyisenumerable',
  'tolocalestring',
  '__definegetter__',
  '__definesetter__',
  '__lookupgetter__',
  '__lookupsetter__',
]);

const SAFE_SCRIPT_NAME_RE = /^[A-Za-z0-9_][A-Za-z0-9._-]{0,127}$/;

function sanitizeSingleLine(value = '') {
  return String(value ?? '').replace(/\r?\n/g, ' ').replace(/\s+/g, ' ').trim();
}

export function normalizePathForCompare(p = '', platform = process.platform) {
  const raw = String(p || '');
  if (!raw) return '';
  if (platform === process.platform) {
    const abs = resolve(raw);
    return platform === 'win32' ? abs.toLowerCase() : abs;
  }
  if (platform === 'win32') {
    const winNorm = raw.replace(/\//g, '\\').replace(/\\+$/, '');
    return (/^[a-zA-Z]:$/.test(winNorm) ? `${winNorm}\\` : winNorm).toLowerCase();
  }
  const posixNorm = raw.replace(/\\/g, '/').replace(/\/+$/, '');
  return posixNorm || '/';
}

export function isSameResolvedPath(a = '', b = '', platform = process.platform) {
  const normA = normalizePathForCompare(a, platform);
  const normB = normalizePathForCompare(b, platform);
  return Boolean(normA) && normA === normB;
}

export function isPathEqualOrInsideDir(targetPath = '', parentDir = '', platform = process.platform) {
  const normTarget = normalizePathForCompare(targetPath, platform);
  const normParent = normalizePathForCompare(parentDir, platform);
  if (!normTarget || !normParent) return false;
  if (normTarget === normParent) return true;
  const dirSep = platform === 'win32' ? '\\' : '/';
  const prefix =
    normParent.endsWith(dirSep) || normParent.endsWith('/') || normParent.endsWith('\\')
      ? normParent
      : `${normParent}${dirSep}`;
  return normTarget.startsWith(prefix);
}

function isDirectoryOrSymlinkDir(parentDir, entry) {
  if (!entry || !entry.name) return false;
  if (entry.isDirectory?.()) return true;
  if (entry.isSymbolicLink?.()) {
    try {
      return statSync(join(parentDir, entry.name)).isDirectory();
    } catch {
      return false;
    }
  }
  return false;
}

function sanitizeSafeScriptName(rawName = '') {
  const raw = String(rawName ?? '').trim();
  if (!raw || raw.includes('\0')) return '';
  const normalized = raw.replace(/\\/g, '/');
  if (normalized.split('/').some((seg) => seg === '..')) return '';
  const base = basename(normalized);
  if (!base || base === '.' || base === '..' || base.endsWith('.')) return '';
  if (/[\\/:*?"<>|\0\r\n]/.test(base)) return '';
  if (!SAFE_SCRIPT_NAME_RE.test(base)) return '';
  return base;
}

function writeTextAtomicUnlocked(targetPath, text) {
  const dir = dirname(targetPath);
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }
  atomicWriteJsonSync(targetPath, String(text ?? ''));
}

function writeTextAtomicLocked(targetPath, text) {
  const dir = dirname(targetPath);
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }
  withFileLockSync(targetPath, () => {
    atomicWriteJsonSync(targetPath, String(text ?? ''));
  });
}

function readTextWithWinRetry(filePath) {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      return { ok: true, content: readFileSync(filePath, 'utf-8') };
    } catch (err) {
      if (err?.code === 'ENOENT') {
        return { ok: false, notFound: true, error: err };
      }
      if ((err?.code === 'EPERM' || err?.code === 'EBUSY' || err?.code === 'EACCES') && attempt < 2) {
        sleepSync(25 * (attempt + 1));
        continue;
      }
      return { ok: false, notFound: false, error: err };
    }
  }
  return { ok: false, notFound: false, error: new Error('read_failed') };
}

function resolveCrystallizerCacheDir() {
  return ensureTunnelCacheDir(resolveTunnelCacheDir(PLUGIN_ROOT));
}

function getCrystallizerStateFile() {
  return join(resolveCrystallizerCacheDir(), 'skill-crystallizer.json');
}

function ensureCacheDir() {
  const dir = resolveCrystallizerCacheDir();
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }
}

function createInitialState() {
  return {
    skills: {},
    totalCrystallized: 0,
    lastUpdated: new Date().toISOString()
  };
}

function tryNormalizeSlug(raw = '') {
  const str = typeof raw === 'string' ? raw : String(raw || '');
  const trimmed = str.trim().toLowerCase();
  if (!trimmed || UNSAFE_KEYS.has(trimmed)) {
    return '';
  }

  const slug = trimmed
    .replace(/[^a-z0-9-]+/g, '-')
    .replace(/-+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 48)
    .replace(/^-+|-+$/g, '');

  if (!slug || UNSAFE_KEYS.has(slug) || slug === 'proto') {
    return '';
  }
  return slug;
}

/**
 * Normalizes skill identifier into a safe kebab-case slug.
 * @param {string} raw
 * @returns {string}
 */
export function sanitizeSlug(raw = '') {
  return tryNormalizeSlug(raw) || 'custom-skill';
}

const OVERLAP_STOPWORDS = new Set([
  // EN stopwords (length >= 3)
  'the', 'and', 'for', 'with', 'from', 'into', 'that', 'this', 'these', 'those',
  'are', 'was', 'were', 'been', 'being', 'have', 'has', 'had', 'not', 'but',
  'can', 'could', 'should', 'would', 'will', 'may', 'might', 'must', 'use',
  'using', 'used', 'when', 'where', 'what', 'which', 'who', 'how', 'why',
  'all', 'any', 'each', 'more', 'most', 'other', 'some', 'such', 'only',
  'own', 'same', 'than', 'too', 'very', 'just', 'also', 'always', 'never',
  'before', 'after', 'over', 'under', 'about', 'between', 'through', 'during',
  'without', 'within', 'per', 'via', 'out', 'off', 'now', 'new', 'one', 'two',
  'your', 'our', 'their', 'its', 'you', 'they', 'them',
  // RU stopwords (length >= 3)
  'для', 'при', 'или', 'как', 'что', 'где', 'когда', 'если', 'это', 'этот',
  'эта', 'эти', 'этого', 'этом', 'без', 'над', 'под', 'про', 'через', 'после',
  'перед', 'между', 'все', 'всё', 'всех', 'всегда', 'никогда', 'только', 'уже',
  'еще', 'ещё', 'так', 'там', 'тут', 'здесь', 'был', 'была', 'были', 'быть',
  'есть', 'нет', 'можно', 'нужно', 'надо', 'чтобы', 'также', 'либо', 'более',
  'менее', 'очень', 'просто', 'наш', 'наша', 'наши', 'ваш', 'ваша', 'ваши',
  'его', 'её', 'их',
]);

function tokenizeForOverlap(text = '') {
  return String(text || '')
    .toLowerCase()
    .split(/[^a-zA-Zа-яА-ЯёЁ0-9]+/)
    .filter((w) => w.length >= 3 && !OVERLAP_STOPWORDS.has(w));
}

function parseFrontmatter(content) {
  const cleanContent = String(content || '').replace(/^\uFEFF/, '');
  const match = cleanContent.match(/^---\r?\n([\s\S]*?)\r?\n---/);
  if (!match) return { name: '', description: '' };
  const raw = match[1];
  let name = '';
  let description = '';
  const lines = raw.split(/\r?\n/);
  for (let i = 0; i < lines.length; i++) {
    const kvMatch = lines[i].match(/^([a-zA-Z0-9_-]+):\s*(.*)$/);
    if (!kvMatch) continue;
    const key = kvMatch[1].toLowerCase();
    const rawVal = kvMatch[2].trim();
    let val = '';
    if (/^[>|]-?$/.test(rawVal)) {
      const folded = rawVal.startsWith('>');
      const block = [];
      let j = i + 1;
      while (j < lines.length) {
        if (/^\s+\S/.test(lines[j])) {
          block.push(lines[j].trim());
          j++;
        } else if (!lines[j].trim()) {
          block.push('');
          j++;
        } else {
          break;
        }
      }
      i = j - 1;
      val = folded ? block.filter(Boolean).join(' ').replace(/\s+/g, ' ').trim() : block.join('\n').trim();
    } else if (rawVal.startsWith('"') && rawVal.endsWith('"') && rawVal.length >= 2) {
      try {
        val = String(JSON.parse(rawVal)).trim();
      } catch {
        val = rawVal.slice(1, -1).trim();
      }
    } else if (rawVal.startsWith("'") && rawVal.endsWith("'") && rawVal.length >= 2) {
      val = rawVal.slice(1, -1).replace(/''/g, "'").trim();
    } else {
      val = rawVal.trim();
    }
    if (key === 'name') name = val;
    if (key === 'description') description = val;
  }
  return { name, description };
}

function parseSkillSections(content) {
  const cleanContent = String(content || '').replace(/^\uFEFF/, '');
  const frontmatter = parseFrontmatter(cleanContent);
  const body = cleanContent.replace(/^---\r?\n[\s\S]*?\r?\n---\r?\n?/, '');

  const triggers = [];
  const invariants = [];
  const recipeSteps = [];
  let verifyCmd = '';

  let currentSection = '';
  const lines = body.split(/\r?\n/);

  for (const line of lines) {
    const trimmed = line.trim();
    if (/^##\s*(?:1\.\s*)?triggers/i.test(trimmed)) {
      currentSection = 'triggers';
      continue;
    } else if (/^##\s*(?:2\.\s*)?invariants/i.test(trimmed)) {
      currentSection = 'invariants';
      continue;
    } else if (/^##\s*(?:3\.\s*)?(?:step|recipe)/i.test(trimmed)) {
      currentSection = 'recipe';
      continue;
    } else if (/^##\s*(?:4\.\s*)?verify/i.test(trimmed)) {
      currentSection = 'verify';
      continue;
    } else if (/^##\s+/.test(trimmed)) {
      currentSection = 'other';
      continue;
    }

    if (!trimmed) continue;

    if (currentSection === 'triggers') {
      const m = trimmed.match(/^[-*]\s*(.+)$/);
      if (m) {
        const parts = m[1].split(',').map(p => p.trim()).filter(Boolean);
        triggers.push(...parts);
      }
    } else if (currentSection === 'invariants') {
      const m = trimmed.match(/^[-*]\s*(.+)$/);
      if (m) invariants.push(m[1].trim());
    } else if (currentSection === 'recipe') {
      const m = trimmed.match(/^(?:\d+\.|\*|-)\s*(.+)$/);
      if (m) {
        const stepText = m[1].trim();
        if (!/^Extended invariants & full recipe:\s*\[references\/extended-recipes\.md\]/i.test(stepText)) {
          recipeSteps.push(stepText);
        }
      }
    } else if (currentSection === 'verify') {
      const codeMatch = trimmed.match(/^`{1,3}([^`]+)`{1,3}$/);
      if (codeMatch && !verifyCmd) {
        verifyCmd = codeMatch[1].trim();
      } else if (!verifyCmd && !trimmed.startsWith('```')) {
        verifyCmd = trimmed;
      }
    }
  }

  return { frontmatter, triggers, invariants, recipeSteps, verifyCmd };
}

function parseExtendedRecipes(extContent = '') {
  const invariants = [];
  const recipeSteps = [];
  let currentSection = '';
  for (const line of String(extContent || '').split(/\r?\n/)) {
    const trimmed = line.trim();
    if (/^##\s*Full Invariants/i.test(trimmed)) {
      currentSection = 'invariants';
      continue;
    }
    if (/^##\s*Complete Step-by-Step Recipe/i.test(trimmed)) {
      currentSection = 'recipe';
      continue;
    }
    if (/^##\s+/.test(trimmed)) {
      currentSection = 'other';
      continue;
    }
    if (!trimmed) continue;
    if (currentSection === 'invariants') {
      const m = trimmed.match(/^[-*]\s*(.+)$/);
      if (m) invariants.push(m[1].trim());
    } else if (currentSection === 'recipe') {
      const m = trimmed.match(/^(?:\d+\.|\*|-)\s*(.+)$/);
      if (m) recipeSteps.push(m[1].trim());
    }
  }
  return { invariants, recipeSteps };
}

export function synthesizeTriggerDescription(opts = {}) {
  const {
    slug,
    description = '',
    triggers = [],
    invariants = [],
    recipeSteps = []
  } = opts && typeof opts === 'object' ? opts : {};
  const cleanDesc = String(description || '').replace(/\s+/g, ' ').trim();
  if (cleanDesc && !/^skill capsule for\b/i.test(cleanDesc)) {
    return cleanDesc;
  }
  const humanSlug = String(slug || 'custom-skill').replace(/[-_]+/g, ' ').trim();
  let sampleHint = String(recipeSteps[0] || invariants[0] || '')
    .replace(/\s+/g, ' ')
    .trim();
  if (sampleHint.length > 90) {
    const cut = sampleHint.slice(0, 90);
    const sp = cut.lastIndexOf(' ');
    sampleHint = (sp > 45 ? cut.slice(0, sp) : cut);
  }
  sampleHint = sampleHint.trim().replace(/[,:;.\s-]+$/, '');
  const summaryPart = sampleHint ? `: ${sampleHint}` : '';
  const trigList = (Array.isArray(triggers) ? triggers : [])
    .map(t => String(t || '').replace(/\s+/g, ' ').trim())
    .filter(Boolean)
    .slice(0, 6);
  const trigClause = trigList.length > 0
    ? `Use when tasks involve: ${trigList.join(', ')}.`
    : `Use when tasks require ${humanSlug} workflows and verification.`;
  return `Specialized workflow for ${humanSlug}${summaryPart}. ${trigClause}`;
}

function formatYamlDescriptionScalar(desc = '') {
  const clean = String(desc || '').replace(/\r?\n/g, ' ').trim();
  if (!clean) return '""';
  return /:\s|["'#\[\]{}]|^[>|*&!%@`]/.test(clean) ? JSON.stringify(clean) : clean;
}

function buildSkillBundle({ slug, description, triggers = [], invariants = [], recipeSteps = [], verifyCmd = '' }) {
  const cleanTriggers = (Array.isArray(triggers) ? triggers : []).map(sanitizeSingleLine).filter(Boolean);
  const cleanInvariants = (Array.isArray(invariants) ? invariants : []).map(sanitizeSingleLine).filter(Boolean);
  const cleanSteps = (Array.isArray(recipeSteps) ? recipeSteps : []).map(sanitizeSingleLine).filter(Boolean);
  const trigList = cleanTriggers.length > 0 ? cleanTriggers : ['manual execution'];
  const fullInvList = cleanInvariants.length > 0 ? cleanInvariants : ['keep changes minimal and backward-compatible'];
  const fullStepList = cleanSteps.length > 0 ? cleanSteps : ['execute task adhering to specification'];
  const vCmd = sanitizeSingleLine(verifyCmd) || 'npm test';

  const render = (invs, steps, overflowLink = '') => {
    const stepLines = steps.map((step, idx) => `${idx + 1}. ${step}`);
    if (overflowLink) {
      stepLines.push(overflowLink);
    }
    return [
      '---',
      `name: ${slug}`,
      `description: ${formatYamlDescriptionScalar(description)}`,
      '---',
      `# ${slug} — Compact EN Execution Capsule`,
      '',
      '## 1. Triggers',
      `- ${trigList.join(', ')}`,
      '',
      '## 2. Invariants & Pitfalls',
      ...invs.map(inv => `- ${inv}`),
      '',
      '## 3. Step-by-Step Recipe',
      ...stepLines,
      '',
      '## 4. Verify Command',
      `\`${vCmd}\``,
      ''
    ].join('\n');
  };

  const fullMd = render(fullInvList, fullStepList);
  if (fullMd.split('\n').length <= MAX_BODY_LINES) {
    return { md: fullMd, overflowMd: '' };
  }

  const refLink = '- Extended invariants & full recipe: [references/extended-recipes.md](./references/extended-recipes.md)';
  const invList = [...fullInvList];
  const stepList = [...fullStepList];
  let md = render(invList, stepList, refLink);

  while (md.split('\n').length > MAX_BODY_LINES && stepList.length > 2) {
    stepList.pop();
    md = render(invList, stepList, refLink);
  }

  while (md.split('\n').length > MAX_BODY_LINES && invList.length > 1) {
    invList.pop();
    md = render(invList, stepList, refLink);
  }

  const lines = md.split('\n');
  if (lines.length > MAX_BODY_LINES) {
    md = lines.slice(0, MAX_BODY_LINES).join('\n');
  }

  const overflowMd = [
    `# ${slug} — Extended Invariants & Recipe Reference`,
    '',
    '## Full Invariants & Pitfalls',
    ...fullInvList.map(inv => `- ${inv}`),
    '',
    '## Complete Step-by-Step Recipe',
    ...fullStepList.map((step, idx) => `${idx + 1}. ${step}`),
    '',
    '## Verify Command',
    `\`${vCmd}\``,
    ''
  ].join('\n');

  return { md, overflowMd };
}

function buildSkillMd(params) {
  return buildSkillBundle(params).md;
}

/**
 * Checks whether a SKILL.md file is an auto-generated compact capsule vs a rich authorial skill.
 * @param {string} [content='']
 * @returns {boolean}
 */
export function isCapsuleSkill(content = '') {
  const trimmed = String(content || '').trim();
  if (!trimmed) return true;
  if (/^#\s+.+—\s*Compact EN Execution Capsule/im.test(trimmed)) {
    return true;
  }
  const hasAllCapsuleHeaders =
    /^##\s*1\.\s*Triggers/im.test(trimmed) &&
    /^##\s*2\.\s*Invariants/im.test(trimmed) &&
    /^##\s*3\.\s*Step-by-Step Recipe/im.test(trimmed) &&
    /^##\s*4\.\s*Verify Command/im.test(trimmed);
  return hasAllCapsuleHeaders;
}

const LEARNED_SECTION_HEADER = '## Learned Patterns & Verified Recipes';

function findLearnedSectionRange(raw = '') {
  const lines = String(raw || '').split(/\r?\n/);
  let inFence = false;
  let fenceChar = '';
  let fenceLen = 0;
  let headerLineIdx = -1;
  let endLineIdx = lines.length;

  for (let i = 0; i < lines.length; i++) {
    const line = lines[i];
    if (!inFence) {
      const openMatch = line.match(/^\s{0,3}(`{3,}|~{3,})(.*)$/);
      if (openMatch) {
        const ch = openMatch[1][0];
        const info = openMatch[2] || '';
        // CommonMark: backtick fence info string cannot contain backticks (excludes inline ```code```)
        if (ch !== '`' || !info.includes('`')) {
          inFence = true;
          fenceChar = ch;
          fenceLen = openMatch[1].length;
          continue;
        }
      }
      if (!/^(?:\t| {4})/.test(line)) {
        const trimmed = line.trim();
        if (headerLineIdx === -1) {
          if (trimmed === LEARNED_SECTION_HEADER) {
            headerLineIdx = i;
          }
        } else if (/^##\s+/.test(trimmed)) {
          endLineIdx = i;
          break;
        }
      }
    } else {
      const closeMatch = line.match(/^\s{0,3}(`{3,}|~{3,})\s*$/);
      if (closeMatch && closeMatch[1][0] === fenceChar && closeMatch[1].length >= fenceLen) {
        inFence = false;
        fenceChar = '';
        fenceLen = 0;
      }
    }
  }

  return { lines, headerLineIdx, endLineIdx };
}

/**
 * Counts how many learned pattern bullets exist in a SKILL.md content string.
 * @param {string} [content='']
 * @returns {number}
 */
export function countLearnedPatterns(content = '') {
  const { lines, headerLineIdx, endLineIdx } = findLearnedSectionRange(content);
  if (headerLineIdx === -1) return 0;
  return lines
    .slice(headerLineIdx + 1, endLineIdx)
    .map(l => l.trim())
    .filter(l => /^[-*]\s+/.test(l)).length;
}

function normalizePatternKey(line = '') {
  return String(line || '')
    .toLowerCase()
    .replace(/^[-*]\s*/, '')
    .replace(/\*\*\[[^\]]+\]\*\*\s*/g, '')
    .replace(/\[(?:invariant|recipe|verify|triggers)\]\s*/gi, '')
    .replace(/[^a-zA-Zа-яА-ЯёЁ0-9]+/g, ' ')
    .trim();
}

function arePatternsNearDuplicate(aKey = '', bKey = '') {
  if (!aKey || !bKey) return false;
  if (aKey === bKey) return true;
  const wordsA = new Set(aKey.split(/\s+/).filter(w => w.length >= 3));
  const wordsB = new Set(bKey.split(/\s+/).filter(w => w.length >= 3));
  if (wordsA.size < 3 || wordsB.size < 3) return false;
  let inter = 0;
  for (const w of wordsA) {
    if (wordsB.has(w)) inter++;
  }
  const union = wordsA.size + wordsB.size - inter;
  return union > 0 && inter / union >= 0.72;
}

/**
 * Non-destructively appends verified invariants and recipe steps into the
 * `## Learned Patterns & Verified Recipes` section at the bottom of a rich authorial SKILL.md,
 * preserving 100% of the core skill instructions and deduplicating near-identical entries.
 * @param {string} existingContent
 * @param {object} params
 * @returns {string}
 */
export function mergeIntoRichSkillMd(
  existingContent = '',
  { triggers = [], invariants = [], recipeSteps = [], verifyCmd = '' } = {}
) {
  const raw = String(existingContent || '');
  const { lines, headerLineIdx, endLineIdx } = findLearnedSectionRange(raw);

  let baseContent = raw.trimEnd();
  const existingBullets = [];

  if (headerLineIdx !== -1) {
    const before = lines.slice(0, headerLineIdx).join('\n').trimEnd();
    const sectionLines = lines.slice(headerLineIdx + 1, endLineIdx);
    const trailingLines = lines.slice(endLineIdx);
    const trailingText = trailingLines.join('\n').trimEnd();
    const trailingSections = trailingText ? `\n\n${trailingText}` : '';

    for (const line of sectionLines) {
      const t = line.trim();
      if (/^[-*]\s+/.test(t)) {
        existingBullets.push(t.replace(/^\*\s+/, '- '));
      }
    }
    baseContent = before ? `${before}${trailingSections}` : trailingText;
  }

  const seenKeys = existingBullets.map(normalizePatternKey).filter(Boolean);
  const mergedBullets = [...existingBullets];

  const addBullet = (prefix, text) => {
    const clean = String(text || '').replace(/\r?\n/g, ' ').trim();
    if (!clean) return;
    const key = normalizePatternKey(clean);
    if (!key || seenKeys.some(existingKey => arePatternsNearDuplicate(existingKey, key))) return;
    seenKeys.push(key);
    mergedBullets.push(`- **[${prefix}]** ${clean}`);
  };

  for (const inv of invariants) {
    addBullet('Invariant', inv);
  }
  for (const step of recipeSteps) {
    addBullet('Recipe', step);
  }
  if (verifyCmd && verifyCmd.trim() && verifyCmd.trim() !== 'node --check') {
    addBullet('Verify', `\`${verifyCmd.trim()}\``);
  }
  if (Array.isArray(triggers) && triggers.length > 0 && invariants.length === 0 && recipeSteps.length === 0) {
    addBullet('Triggers', triggers.join(', '));
  }

  if (mergedBullets.length === 0) {
    return `${baseContent}\n`;
  }

  const cappedBullets = mergedBullets.slice(-MAX_LEARNED_PATTERNS);
  return `${baseContent}\n\n${LEARNED_SECTION_HEADER}\n${cappedBullets.join('\n')}\n`;
}

/**
 * Scans directories for crystallized skills and returns their metadata.
 * @param {string} [customRoot='']
 * @param {object} [options={}]
 * @returns {Array<{ slug: string, name: string, description: string, linesCount: number, hasScripts: boolean, isRichSkill: boolean, learnedPatternsCount: number, path: string, updatedAt: string }>}
 */
export function listCrystallizedSkills(customRoot = '', options = {}) {
  const dirsToScan = [];
  const seenDirs = new Set();
  const pushUniqueDir = (dirPath) => {
    if (!dirPath) return;
    const key = normalizePathForCompare(dirPath);
    if (!key || seenDirs.has(key)) return;
    seenDirs.add(key);
    dirsToScan.push(dirPath);
  };

  if (customRoot) {
    pushUniqueDir(resolve(customRoot));
  } else {
    pushUniqueDir(PLUGIN_SKILLS_DIR);
    if (existsSync(INSTALLED_PLUGIN_SKILLS_DIR)) {
      pushUniqueDir(INSTALLED_PLUGIN_SKILLS_DIR);
    }
    const wsRoot = options?.workspaceRoot ? resolve(options.workspaceRoot) : '';
    if (wsRoot) {
      for (const relWsSkills of [
        join(wsRoot, '.agents', 'skills'),
        join(wsRoot, '.gemini', 'skills'),
        join(wsRoot, 'skills'),
      ]) {
        if (existsSync(relWsSkills)) {
          pushUniqueDir(relWsSkills);
        }
      }
    }
    if (existsSync(GLOBAL_SKILLS_DIR)) {
      pushUniqueDir(GLOBAL_SKILLS_DIR);
    }
    if (existsSync(LEGACY_GLOBAL_SKILLS_DIR)) {
      pushUniqueDir(LEGACY_GLOBAL_SKILLS_DIR);
    }
  }

  const skillsMap = new Map();

  for (const dir of dirsToScan) {
    if (!existsSync(dir)) continue;
    let entries;
    try {
      entries = readdirSync(dir, { withFileTypes: true });
    } catch {
      continue;
    }

    for (const entry of entries) {
      if (!isDirectoryOrSymlinkDir(dir, entry)) continue;
      const subfolder = join(dir, entry.name);
      const skillFile = join(subfolder, 'SKILL.md');
      if (!existsSync(skillFile)) continue;

      const slug = sanitizeSlug(entry.name);
      if (skillsMap.has(slug)) continue;

      let content = '';
      let updatedAt = new Date().toISOString();
      try {
        content = readFileSync(skillFile, 'utf-8');
        const st = statSync(skillFile);
        updatedAt = st.mtime.toISOString();
      } catch {
        continue;
      }

      const fm = parseFrontmatter(content);
      const linesCount = content.split(/\r?\n/).length;
      const isRichSkill = !isCapsuleSkill(content);
      const learnedPatternsCount = countLearnedPatterns(content);

      let hasScripts = false;
      const scriptsDir = join(subfolder, 'scripts');
      if (existsSync(scriptsDir)) {
        try {
          const scriptFiles = readdirSync(scriptsDir);
          hasScripts = scriptFiles.length > 0;
        } catch {
          hasScripts = false;
        }
      }

      skillsMap.set(slug, {
        slug: entry.name,
        name: fm.name || entry.name,
        description: fm.description || '',
        linesCount,
        hasScripts,
        isRichSkill,
        learnedPatternsCount,
        path: subfolder,
        updatedAt
      });
    }
  }

  return Array.from(skillsMap.values());
}

/**
 * Finds matching existing skill by exact slug, semantic vector match, or frontmatter trigger overlap (>= 50%).
 * @param {string} slug
 * @param {string[]} [triggers=[]]
 * @param {string} [customRoot='']
 * @param {object} [options={}]
 * @returns {{ matchType: 'exact'|'semantic'|'overlap', skill: object } | null}
 */
export function findMatchingExistingSkill(slug, triggers = [], customRoot = '', options = {}) {
  const skills = listCrystallizedSkills(customRoot, options);
  const rawSlug = String(slug || '').trim();
  const rawSlugLower = rawSlug.toLowerCase();
  const normSlug = tryNormalizeSlug(rawSlug);
  const hasSemanticHints = Boolean(
    String(options?.semanticSlug || '').trim() ||
    (Array.isArray(options?.semanticSkills) &&
      options.semanticSkills.some((s) => s?.slug && s.confident !== false && (s.score ?? 1) >= 0.46))
  );
  const isAiDiscovery = Boolean(options?.aiDiscovery);

  const matchesSlug = (skillObj, candSlug) => {
    const rawCand = String(candSlug || '').trim().toLowerCase();
    if (!rawCand) return false;
    const sSlugLower = String(skillObj.slug || '').trim().toLowerCase();
    const sNameLower = String(skillObj.name || '').trim().toLowerCase();
    if (sSlugLower === rawCand || sNameLower === rawCand) {
      return true;
    }
    // Only compare normalized ASCII slugs when neither side fell back to default 'custom-skill'
    const normCand = tryNormalizeSlug(candSlug);
    if (!normCand) return false;
    const normSkillSlug = tryNormalizeSlug(skillObj.slug);
    const normSkillName = tryNormalizeSlug(skillObj.name);
    return (
      (Boolean(normSkillSlug) && normSkillSlug === normCand) ||
      (Boolean(normSkillName) && normSkillName === normCand)
    );
  };

  // 1. Exact slug match (skip empty/unsafe slugs, and defer 'custom-skill' when semantic hints or AI discovery are requested)
  const skipExactMatch =
    !rawSlug ||
    UNSAFE_KEYS.has(rawSlugLower) ||
    rawSlugLower === 'proto' ||
    (normSlug === 'custom-skill' && (hasSemanticHints || isAiDiscovery));

  if (!skipExactMatch) {
    const exact = skills.find((s) => matchesSlug(s, rawSlug));
    if (exact) {
      return { matchType: 'exact', skill: exact };
    }
  }

  // 2. Semantic match passed from qwen3-embedding:0.6b / gemma4:12b judge
  const semanticSlug = String(options?.semanticSlug || '').trim().toLowerCase();
  if (semanticSlug) {
    const semMatch = skills.find((s) => matchesSlug(s, semanticSlug));
    if (semMatch) {
      return { matchType: 'semantic', skill: semMatch };
    }
  }
  if (Array.isArray(options?.semanticSkills) && options.semanticSkills.length > 0) {
    const bestCandidate = options.semanticSkills.find(
      s => s?.slug && s.confident !== false && (s.score ?? 1) >= 0.46
    );
    if (bestCandidate) {
      const semMatch = skills.find((s) => matchesSlug(s, bestCandidate.slug));
      if (semMatch) {
        return { matchType: 'semantic', skill: semMatch };
      }
    }
  }

  // 3. Frontmatter self-description overlap when >= 2 explicit triggers are supplied
  const normTriggers = (Array.isArray(triggers) ? triggers : [])
    .map(t => String(t || '').trim().toLowerCase())
    .filter(t => t.length > 0);

  if (normTriggers.length >= 2) {
    const triggerTokenLists = normTriggers.map((t) => Array.from(new Set(tokenizeForOverlap(t))));
    let bestOverlapSkill = null;
    let bestOverlapRatio = 0;
    let bestTokenHits = 0;

    for (const skill of skills) {
      const targetTokens = new Set(tokenizeForOverlap(`${skill.slug} ${skill.name || ''} ${skill.description}`));
      if (targetTokens.size === 0) continue;

      let matchCount = 0;
      let totalMatchedTokens = 0;
      for (const words of triggerTokenLists) {
        if (words.length === 0) continue;
        let matchedWords = 0;
        for (const w of words) {
          if (targetTokens.has(w)) matchedWords++;
        }
        if (matchedWords / words.length >= 0.5) {
          matchCount++;
          totalMatchedTokens += matchedWords;
        }
      }

      const ratio = matchCount / normTriggers.length;
      if (
        ratio >= 0.5 &&
        (ratio > bestOverlapRatio || (ratio === bestOverlapRatio && totalMatchedTokens > bestTokenHits))
      ) {
        bestOverlapRatio = ratio;
        bestTokenHits = totalMatchedTokens;
        bestOverlapSkill = skill;
      }
    }

    if (bestOverlapSkill) {
      return { matchType: 'overlap', skill: bestOverlapSkill };
    }
  }

  return null;
}

/**
 * Асинхронный семантический поиск существующего скилла через qwen3-embedding:0.6b + фоллбэк gemma4:12b.
 * @param {string} slug
 * @param {string[]} [triggers=[]]
 * @param {string} [customRoot='']
 * @param {object} [options={}]
 */
export async function findMatchingExistingSkillAi(slug, triggers = [], customRoot = '', options = {}) {
  const discoveryOptions = { ...options, aiDiscovery: true };
  const direct = findMatchingExistingSkill(slug, triggers, customRoot, discoveryOptions);
  if (direct && (direct.matchType === 'exact' || direct.matchType === 'semantic')) {
    return direct;
  }
  const rawSlug = String(slug || '').trim();
  const normSlug = tryNormalizeSlug(rawSlug);
  const triggerList = (Array.isArray(triggers) ? triggers : []).map(t => String(t || '').trim()).filter(Boolean);
  const aiQuery = String(options?.aiQuery || '').trim();
  const queryParts = [];
  if (rawSlug && normSlug !== 'custom-skill') {
    queryParts.push(rawSlug);
  }
  if (triggerList.length > 0) {
    queryParts.push(triggerList.join(', '));
  }
  if (aiQuery && !triggerList.includes(aiQuery)) {
    queryParts.push(aiQuery);
  }
  const queryText = queryParts.join(': ').trim() || rawSlug;
  if (!queryText) return direct;

  try {
    const wsAbsRoot = options.wsAbsRoot || options.workspaceRoot || '';
    const aiRes = await matchSkillsAi(queryText, {
      customRoot,
      allowLlmFallback: options.allowLlmFallback !== false,
      ...options,
      ...(wsAbsRoot ? { wsAbsRoot } : {}),
    });
    if (aiRes?.bestSlug) {
      const semMatch = findMatchingExistingSkill(slug, triggers, customRoot, {
        ...discoveryOptions,
        semanticSlug: aiRes.bestSlug,
      });
      if (semMatch) return semMatch;
    }
  } catch {}
  return direct;
}

/**
 * Packages or updates reusable patterns into a SKILL.md.
 * - For rich authorial skills (`!isCapsuleSkill`), preserves 100% of core content and appends to `## Learned Patterns & Verified Recipes`.
 * - For compact capsule skills, merges the 4 structured sections under <=80 lines.
 * @param {object} params
 * @returns {{ ok: boolean, action: 'created'|'merged', mode: 'rich_append'|'capsule', slug: string, skillPath: string, linesCount: number, learnedPatternsCount: number }}
 */
export function crystallizeSkill({
  slug,
  description = '',
  triggers = [],
  invariants = [],
  recipeSteps = [],
  verifyCmd = '',
  scriptName = '',
  scriptContent = '',
  targetDir = '',
  workspaceRoot = '',
  forceCapsule = false,
  semanticSlug = '',
  semanticSkills = []
} = {}) {
  const sanitizedSlug = sanitizeSlug(slug);
  const isIsolatedTarget = Boolean(targetDir && String(targetDir).trim());
  const match = findMatchingExistingSkill(slug, triggers, targetDir, { semanticSlug, semanticSkills, workspaceRoot });

  const rawEffectiveSlug = match ? match.skill.slug : sanitizedSlug;
  const effectiveSlug = UNSAFE_KEYS.has(String(rawEffectiveSlug || '').trim().toLowerCase())
    ? sanitizedSlug
    : rawEffectiveSlug;
  const skillDir = isIsolatedTarget
    ? join(resolve(targetDir), effectiveSlug)
    : (match ? match.skill.path : join(GLOBAL_SKILLS_DIR, effectiveSlug));
  const skillPath = join(skillDir, 'SKILL.md');

  const wantsScriptWrite = Boolean(scriptName && scriptContent);
  const safeScriptName = wantsScriptWrite ? sanitizeSafeScriptName(scriptName) : '';
  if (wantsScriptWrite && !safeScriptName) {
    return {
      ok: false,
      action: 'error',
      mode: 'capsule',
      slug: effectiveSlug,
      skillPath,
      error: 'Invalid scriptName: must be a safe filename inside scripts/',
    };
  }

  if (!existsSync(skillDir)) {
    mkdirSync(skillDir, { recursive: true });
  }

  let content = '';
  let overflowMd = '';
  let mergeMode = 'capsule';
  let readFailure = null;

  withFileLockSync(skillPath, () => {
    let existingContent = '';
    let resolvedExtDir = skillDir;
    const primaryExists = existsSync(skillPath);
    if (primaryExists) {
      const readRes = readTextWithWinRetry(skillPath);
      if (!readRes.ok && !readRes.notFound) {
        readFailure = readRes.error || new Error('Failed to read existing SKILL.md');
        return;
      }
      if (readRes.ok) existingContent = readRes.content;
    } else if (match?.skill?.path) {
      const altSkillPath = join(match.skill.path, 'SKILL.md');
      if (existsSync(altSkillPath)) {
        const altRes = readTextWithWinRetry(altSkillPath);
        if (!altRes.ok && !altRes.notFound) {
          readFailure = altRes.error || new Error('Failed to read matched SKILL.md');
          return;
        }
        if (altRes.ok) {
          existingContent = altRes.content;
          resolvedExtDir = match.skill.path;
        }
      }
    }

    if (!forceCapsule && existingContent && !isCapsuleSkill(existingContent)) {
      mergeMode = 'rich_append';
      content = mergeIntoRichSkillMd(existingContent, {
        triggers,
        invariants,
        recipeSteps,
        verifyCmd
      });
    } else if (existingContent) {
      const parsed = parseSkillSections(existingContent);
      const extPath = join(resolvedExtDir, 'references', 'extended-recipes.md');
      if (existsSync(extPath)) {
        const extRes = readTextWithWinRetry(extPath);
        if (!extRes.ok && !extRes.notFound) {
          readFailure = extRes.error || new Error('Failed to read extended-recipes.md');
          return;
        }
        if (extRes.ok && extRes.content) {
          const extParsed = parseExtendedRecipes(extRes.content);
          for (const inv of extParsed.invariants) {
            if (inv && !parsed.invariants.some((x) => x.toLowerCase() === inv.toLowerCase())) {
              parsed.invariants.push(inv);
            }
          }
          for (const st of extParsed.recipeSteps) {
            if (st && !parsed.recipeSteps.some((x) => x.toLowerCase() === st.toLowerCase())) {
              parsed.recipeSteps.push(st);
            }
          }
        }
      }

      const mergedTriggers = parsed.triggers.map(sanitizeSingleLine).filter(Boolean);
      for (const t of Array.isArray(triggers) ? triggers : []) {
        const norm = sanitizeSingleLine(t);
        if (norm && !mergedTriggers.some(x => x.toLowerCase() === norm.toLowerCase())) {
          mergedTriggers.push(norm);
        }
      }

      const mergedInvariants = parsed.invariants.map(sanitizeSingleLine).filter(Boolean);
      const invKeys = mergedInvariants.map(normalizePatternKey).filter(Boolean);
      for (const inv of Array.isArray(invariants) ? invariants : []) {
        const norm = sanitizeSingleLine(inv);
        const key = normalizePatternKey(norm);
        if (norm && !mergedInvariants.some(x => x.toLowerCase() === norm.toLowerCase()) && (!key || !invKeys.some(k => arePatternsNearDuplicate(k, key)))) {
          mergedInvariants.push(norm);
          if (key) invKeys.push(key);
        }
      }

      const mergedSteps = parsed.recipeSteps.map(sanitizeSingleLine).filter(Boolean);
      const stepKeys = mergedSteps.map(normalizePatternKey).filter(Boolean);
      for (const step of Array.isArray(recipeSteps) ? recipeSteps : []) {
        const norm = sanitizeSingleLine(step);
        const key = normalizePatternKey(norm);
        if (norm && !mergedSteps.some(x => x.toLowerCase() === norm.toLowerCase()) && (!key || !stepKeys.some(k => arePatternsNearDuplicate(k, key)))) {
          mergedSteps.push(norm);
          if (key) stepKeys.push(key);
        }
      }

      const finalDesc = synthesizeTriggerDescription({
        slug: effectiveSlug,
        description: (description && description.trim()) || parsed.frontmatter.description || match?.skill?.description || '',
        triggers: mergedTriggers,
        invariants: mergedInvariants,
        recipeSteps: mergedSteps
      });
      const finalVerify = sanitizeSingleLine(verifyCmd) || sanitizeSingleLine(parsed.verifyCmd) || 'npm test';

      const bundle = buildSkillBundle({
        slug: effectiveSlug,
        description: finalDesc,
        triggers: mergedTriggers,
        invariants: mergedInvariants,
        recipeSteps: mergedSteps,
        verifyCmd: finalVerify
      });
      content = bundle.md;
      overflowMd = bundle.overflowMd;
    } else {
      const finalDesc = synthesizeTriggerDescription({
        slug: effectiveSlug,
        description,
        triggers,
        invariants,
        recipeSteps
      });
      const bundle = buildSkillBundle({
        slug: effectiveSlug,
        description: finalDesc,
        triggers,
        invariants,
        recipeSteps,
        verifyCmd
      });
      content = bundle.md;
      overflowMd = bundle.overflowMd;
    }

    // Write overflow reference BEFORE SKILL.md so any write failure leaves previous intact SKILL.md untouched
    if (overflowMd) {
      writeTextAtomicLocked(join(skillDir, 'references', 'extended-recipes.md'), overflowMd);
    }
    writeTextAtomicUnlocked(skillPath, content);
  });

  if (readFailure) {
    return {
      ok: false,
      action: 'error',
      mode: mergeMode,
      slug: effectiveSlug,
      skillPath,
      error: `Failed to read existing skill: ${readFailure.message || 'IO error'}`,
    };
  }

  const isCorePluginSkill =
    !isIsolatedTarget &&
    isPathEqualOrInsideDir(skillDir, PLUGIN_SKILLS_DIR);
  const shouldMirrorCoreSkill =
    isCorePluginSkill &&
    Boolean(INSTALLED_PLUGIN_SKILLS_DIR) &&
    !isSameResolvedPath(INSTALLED_PLUGIN_SKILLS_DIR, PLUGIN_SKILLS_DIR) &&
    existsSync(dirname(INSTALLED_PLUGIN_SKILLS_DIR));

  // Mirror core plugin skills only to INSTALLED_PLUGIN_SKILLS_DIR when targetDir is not isolated
  if (shouldMirrorCoreSkill) {
    try {
      const installedDir = join(INSTALLED_PLUGIN_SKILLS_DIR, effectiveSlug);
      if (overflowMd) {
        writeTextAtomicLocked(join(installedDir, 'references', 'extended-recipes.md'), overflowMd);
      }
      writeTextAtomicLocked(join(installedDir, 'SKILL.md'), content);
    } catch {}
  }

  // Write optional script atomically under per-file lock (mirror only for core plugin skills)
  if (wantsScriptWrite && safeScriptName) {
    const scriptsDir = join(skillDir, 'scripts');
    const scriptTargetPath = join(scriptsDir, safeScriptName);
    if (!isPathEqualOrInsideDir(scriptTargetPath, scriptsDir) || isSameResolvedPath(scriptTargetPath, scriptsDir)) {
      return {
        ok: false,
        action: 'error',
        mode: mergeMode,
        slug: effectiveSlug,
        skillPath,
        error: 'Invalid scriptName: resolved target escapes scripts/',
      };
    }
    writeTextAtomicLocked(scriptTargetPath, scriptContent);

    if (shouldMirrorCoreSkill) {
      try {
        const installedScriptsDir = join(INSTALLED_PLUGIN_SKILLS_DIR, effectiveSlug, 'scripts');
        const installedScriptPath = join(installedScriptsDir, safeScriptName);
        if (isPathEqualOrInsideDir(installedScriptPath, installedScriptsDir) && !isSameResolvedPath(installedScriptPath, installedScriptsDir)) {
          writeTextAtomicLocked(installedScriptPath, scriptContent);
        }
      } catch {}
    }
  }

  const linesCount = content.split(/\r?\n/).length;
  const learnedPatternsCount = countLearnedPatterns(content);

  // Update crystallizer state (skip global state tracking for isolated test targetDir)
  if (!isIsolatedTarget) {
    try {
      ensureCacheDir();
      updateJsonAtomicSync(getCrystallizerStateFile(), createInitialState, (state) => {
        const current = state && typeof state === 'object' ? state : createInitialState();
        if (!current.skills || typeof current.skills !== 'object') {
          current.skills = {};
        }
        const stateKey = UNSAFE_KEYS.has(String(effectiveSlug).toLowerCase()) ? sanitizedSlug : effectiveSlug;
        current.skills[stateKey] = {
          slug: effectiveSlug,
          action: match ? 'merged' : 'created',
          mode: mergeMode,
          updatedAt: new Date().toISOString(),
          linesCount,
          learnedPatternsCount
        };
        current.totalCrystallized = (Number(current.totalCrystallized) || 0) + 1;
        current.lastUpdated = new Date().toISOString();
        return current;
      });
    } catch {}
  }

  return {
    ok: true,
    action: match ? 'merged' : 'created',
    mode: mergeMode,
    slug: effectiveSlug,
    skillPath,
    linesCount,
    learnedPatternsCount,
    hasOverflowReferences: Boolean(overflowMd)
  };
}

/**
 * Convenience helper to non-destructively append a single verified pattern or guardrail into an existing or new skill.
 * @param {object} params
 * @returns {{ ok: boolean, action: 'created'|'merged', mode: 'rich_append'|'capsule', slug: string, skillPath: string, linesCount: number, learnedPatternsCount: number }}
 */
export function appendLearnedPattern({
  slug,
  pattern = '',
  category = 'recipe',
  triggers = [],
  verifyCmd = '',
  targetDir = '',
  workspaceRoot = '',
  semanticSlug = '',
  semanticSkills = []
} = {}) {
  const cleanPattern = String(pattern || '').trim();
  const isInvariant = /^(?:invariant|pitfall|guardrail)$/i.test(String(category || '').trim());
  return crystallizeSkill({
    slug,
    triggers,
    invariants: isInvariant && cleanPattern ? [cleanPattern] : [],
    recipeSteps: !isInvariant && cleanPattern ? [cleanPattern] : [],
    verifyCmd,
    targetDir,
    workspaceRoot,
    semanticSlug,
    semanticSkills
  });
}

/**
 * Семантический вариант appendLearnedPattern с автоподбором существующего скилла через qwen3-embedding:0.6b / gemma4:12b.
 * @param {object} params
 */
export async function appendLearnedPatternAi({
  slug,
  pattern = '',
  category = 'recipe',
  triggers = [],
  verifyCmd = '',
  targetDir = '',
  workspaceRoot = '',
  aiOptions = {}
} = {}) {
  const wsAbsRoot = aiOptions?.wsAbsRoot || workspaceRoot || '';
  const cleanPattern = String(pattern || '').trim();
  const match = await findMatchingExistingSkillAi(
    slug,
    triggers,
    targetDir,
    {
      ...aiOptions,
      ...(cleanPattern ? { aiQuery: cleanPattern } : {}),
      ...(workspaceRoot ? { workspaceRoot } : {}),
      ...(wsAbsRoot ? { wsAbsRoot } : {}),
    }
  );
  return appendLearnedPattern({
    slug,
    pattern,
    category,
    triggers,
    verifyCmd,
    targetDir,
    workspaceRoot,
    semanticSlug: match?.skill?.slug || ''
  });
}

/**
 * Resolves pre-computed semantic skill match synchronously (zero keyword dictionary).
 * @param {string} [userPrompt='']
 * @param {string[]} [editedFiles=[]]
 * @param {object} [options={}]
 * @returns {string} Matched skill slug or empty string
 */
export function inferTargetSkillFromContext(userPrompt = '', editedFiles = [], options = {}) {
  const top = Array.isArray(options?.semanticSkills) ? options.semanticSkills[0] : null;
  if (top?.slug && top.confident !== false && (top.score ?? 1) >= 0.46) {
    return String(top.slug);
  }
  return '';
}

/**
 * Асинхронный семантический подбор целевого скилла по промпту и списку изменённых файлов
 * через векторный индекс qwen3-embedding:0.6b с фоллбэком на gemma4:12b.
 * @param {string} [userPrompt='']
 * @param {string[]} [editedFiles=[]]
 * @param {object} [options={}]
 * @returns {Promise<string>}
 */
export async function inferTargetSkillFromContextAi(userPrompt = '', editedFiles = [], options = {}) {
  const precomputed = inferTargetSkillFromContext(userPrompt, editedFiles, options);
  if (precomputed) return precomputed;

  const filesList = Array.isArray(editedFiles) ? editedFiles.filter(Boolean) : [];
  const queryParts = [String(userPrompt || '').trim()];
  if (filesList.length > 0) {
    queryParts.push(`Files: ${filesList.slice(0, 8).join(', ')}`);
  }
  const combinedQuery = queryParts.filter(Boolean).join('\n');
  if (!combinedQuery) return '';

  try {
    const wsAbsRoot = options.wsAbsRoot || options.workspaceRoot || '';
    const res = await matchSkillsAi(combinedQuery, {
      customRoot: options.customRoot || '',
      allowLlmFallback: options.allowLlmFallback !== false,
      ...options,
      ...(wsAbsRoot ? { wsAbsRoot } : {}),
    });
    return res?.bestSlug || '';
  } catch {
    return '';
  }
}

const EXPLICIT_CRYSTALLIZE_RE = /(?:создай\s+скилл|упакуй\s+в\s+скилл|сохрани\s+как\s+скилл|дополни\s+скилл|обнови\s+скилл|crystallize\s+skill|\/learn\b)/i;

function formatCrystallizerGateResult({ explicit, suggestedSkill = '', lastBarrierSummary = '' }) {
  const targetHint = suggestedSkill
    ? `Target existing skill "${suggestedSkill}" (rich append-only)`
    : 'Use Merge-Over-Create into matching skill';
  const barrierNote = lastBarrierSummary ? ` (${String(lastBarrierSummary).slice(0, 70)})` : '';
  return {
    shouldCrystallize: true,
    mode: explicit ? 'explicit' : 'barrier_overcome',
    suggestedSkill,
    formattedHint: `💎 [Skill-Crystallizer] Non-trivial solution verified${barrierNote}. ${targetHint} via core/skill-crystallizer.mjs or \`node core/router-cli.mjs learn --skill ${suggestedSkill || '<slug>'} --pattern "<verified fix>"\` (verify via \`node core/router-cli.mjs audit-skill ${suggestedSkill || '<slug>'}\`).`
  };
}

/**
 * Evaluates whether crystallization gate is triggered (sync path using precomputed semanticSkills).
 * @param {object} params
 * @returns {{ shouldCrystallize: boolean, mode: 'explicit'|'barrier_overcome'|'none', suggestedSkill: string, formattedHint: string }}
 */
export function evaluateCrystallizationGate({
  userPrompt = '',
  conversationId = 'default',
  overcameBarrier = false,
  verifiedFilesCount = 0,
  recoveredFilesCount = 0,
  editedFiles = [],
  lastBarrierSummary = '',
  semanticSkills = []
} = {}) {
  const promptText = typeof userPrompt === 'string' ? userPrompt : String(userPrompt || '');
  const explicit = EXPLICIT_CRYSTALLIZE_RE.test(promptText);
  const barrierCondition =
    Boolean(overcameBarrier) &&
    (Number(verifiedFilesCount) >= 2 || Number(recoveredFilesCount) >= 1);

  if (explicit || barrierCondition) {
    const suggestedSkill = inferTargetSkillFromContext(promptText, editedFiles, { semanticSkills });
    return formatCrystallizerGateResult({ explicit, suggestedSkill, lastBarrierSummary });
  }

  return {
    shouldCrystallize: false,
    mode: 'none',
    suggestedSkill: '',
    formattedHint: ''
  };
}

/**
 * Асинхронные ворота кристаллизации: при срабатывании подбирает скилл через векторы или gemma4:12b.
 * @param {object} [params={}]
 */
export async function evaluateCrystallizationGateAi({
  userPrompt = '',
  conversationId = 'default',
  overcameBarrier = false,
  verifiedFilesCount = 0,
  recoveredFilesCount = 0,
  editedFiles = [],
  lastBarrierSummary = '',
  semanticSkills = [],
  targetDir = '',
  customRoot = '',
  workspaceRoot = '',
  timeoutMs = 2200,
  aiOptions = {}
} = {}) {
  const promptText = typeof userPrompt === 'string' ? userPrompt : String(userPrompt || '');
  const explicit = EXPLICIT_CRYSTALLIZE_RE.test(promptText);
  const barrierCondition =
    Boolean(overcameBarrier) &&
    (Number(verifiedFilesCount) >= 2 || Number(recoveredFilesCount) >= 1);

  if (!explicit && !barrierCondition) {
    return {
      shouldCrystallize: false,
      mode: 'none',
      suggestedSkill: '',
      formattedHint: ''
    };
  }

  const budgetMs = Math.max(400, Number(timeoutMs) || 2200);
  const embedTimeoutMs = Number(aiOptions?.embedTimeoutMs) > 0
    ? Number(aiOptions.embedTimeoutMs)
    : Math.min(1200, Math.max(400, Math.floor(budgetMs * 0.5)));
  const llmTimeoutMs = Number(aiOptions?.llmTimeoutMs) > 0
    ? Number(aiOptions.llmTimeoutMs)
    : Math.max(400, budgetMs - Math.floor(embedTimeoutMs * 0.5));
  const wsAbsRoot = aiOptions?.wsAbsRoot || workspaceRoot || '';

  let timer;
  const aiLookupPromise = inferTargetSkillFromContextAi(promptText, editedFiles, {
    semanticSkills,
    customRoot: customRoot || targetDir || '',
    workspaceRoot,
    ...(wsAbsRoot ? { wsAbsRoot } : {}),
    embedTimeoutMs,
    llmTimeoutMs,
    ...aiOptions
  });
  const timeoutPromise = new Promise((resolveTimeout) => {
    timer = setTimeout(() => resolveTimeout(''), budgetMs);
    if (typeof timer.unref === 'function') timer.unref();
  });

  const suggestedSkill = await Promise.race([aiLookupPromise, timeoutPromise])
    .catch(() => '')
    .finally(() => {
      if (timer) clearTimeout(timer);
    });
  return formatCrystallizerGateResult({ explicit, suggestedSkill, lastBarrierSummary });
}

function appendPitfallToGroup(grouped, p, targetSlug) {
  if (!targetSlug) return;
  const cleanRule = String(p.rule).replace(/\s+/g, ' ').trim();
  const scopeLabel = p.fileName || p.type || 'guardrail';
  const causalLine = `Guardrail (${scopeLabel}): ${cleanRule} — prevents repeat ${p.type || 'regression'} regression.`;
  if (!grouped.has(targetSlug)) {
    grouped.set(targetSlug, []);
  }
  const list = grouped.get(targetSlug);
  if (!list.includes(causalLine)) {
    list.push(causalLine);
  }
}

function lookupResolvedSkillSlug(resolvedSkillsMap, index, fileName) {
  if (!resolvedSkillsMap || typeof resolvedSkillsMap !== 'object') return '';
  if (resolvedSkillsMap instanceof Map) {
    const byIdx = resolvedSkillsMap.get(index);
    if (typeof byIdx === 'string' && byIdx.trim()) return byIdx.trim();
    if (typeof fileName === 'string' && fileName) {
      const byFile = resolvedSkillsMap.get(fileName);
      if (typeof byFile === 'string' && byFile.trim()) return byFile.trim();
    }
    return '';
  }
  if (Object.hasOwn(resolvedSkillsMap, index)) {
    const byIdx = resolvedSkillsMap[index];
    if (typeof byIdx === 'string' && byIdx.trim()) return byIdx.trim();
  }
  if (typeof fileName === 'string' && fileName && Object.hasOwn(resolvedSkillsMap, fileName)) {
    const byFile = resolvedSkillsMap[fileName];
    if (typeof byFile === 'string' && byFile.trim()) return byFile.trim();
  }
  return '';
}

function summarizeDistillResult(evolvedSkills, { dryRun, scannedPitfalls }) {
  const failedSkills = evolvedSkills.filter((s) => s && s.ok === false);
  const ok = failedSkills.length === 0;
  return {
    ok,
    ...(ok
      ? {}
      : {
          error: failedSkills
            .map((s) => `${s.slug || 'skill'}: ${s.error || 'crystallize_failed'}`)
            .join('; '),
        }),
    dryRun: Boolean(dryRun),
    scannedPitfalls,
    evolvedSkills
  };
}

function applyDistilledPitfallGroups(grouped, { dryRun = false, targetDir = '', workspaceRoot = '' } = {}) {
  const evolvedSkills = [];
  for (const [slug, invariants] of grouped.entries()) {
    if (dryRun) {
      evolvedSkills.push({
        slug,
        action: 'preview',
        invariantsCount: invariants.length,
        invariants
      });
    } else {
      try {
        const res = crystallizeSkill({
          slug,
          invariants,
          targetDir,
          workspaceRoot
        });
        evolvedSkills.push({
          ...res,
          invariantsCount: invariants.length
        });
      } catch (err) {
        evolvedSkills.push({
          ok: false,
          action: 'error',
          slug,
          error: err?.message || String(err || 'crystallize_failed'),
          invariantsCount: invariants.length
        });
      }
    }
  }
  return evolvedSkills;
}

/**
 * EvoSkill failure-driven distillation (sync): converts recent Pitfall Ledger regressions into
 * causal "Why"-invariants inside pre-resolved skills or `project-guardrails` in isolated `targetDir`.
 * @param {object} [options={}]
 * @returns {{ ok: boolean, error?: string, dryRun: boolean, scannedPitfalls: number, evolvedSkills: Array<object> }}
 */
export function distillPitfallsIntoSkills({
  workspaceRoot = '',
  targetDir = '',
  limit = 20,
  dryRun = false,
  semanticSkills = [],
  resolvedSkillsMap = null
} = {}) {
  const pitfalls = listPitfalls(limit, workspaceRoot);
  const grouped = new Map();

  for (let i = 0; i < pitfalls.length; i++) {
    const p = pitfalls[i];
    if (!p || !p.rule) continue;
    const preResolved = lookupResolvedSkillSlug(resolvedSkillsMap, i, p.fileName);
    const targetSlug =
      preResolved ||
      inferTargetSkillFromContext(`${p.fileName || ''} ${p.rule}`, p.fileName ? [p.fileName] : [], { semanticSkills }) ||
      (targetDir ? 'project-guardrails' : '');
    appendPitfallToGroup(grouped, p, targetSlug);
  }

  const evolvedSkills = applyDistilledPitfallGroups(grouped, { dryRun, targetDir, workspaceRoot });

  return summarizeDistillResult(evolvedSkills, { dryRun, scannedPitfalls: pitfalls.length });
}

/**
 * Асинхронная EvoSkill-дистилляция ошибок из Pitfall Ledger в релевантные скиллы
 * с AI-маршрутизацией через qwen3-embedding:0.6b + фоллбэк gemma4:12b.
 * @param {object} [options={}]
 */
export async function distillPitfallsIntoSkillsAi({
  workspaceRoot = '',
  targetDir = '',
  limit = 20,
  dryRun = false,
  aiOptions = {}
} = {}) {
  const pitfalls = listPitfalls(limit, workspaceRoot);
  const grouped = new Map();
  const wsAbsRoot = aiOptions?.wsAbsRoot || workspaceRoot || '';

  for (const p of pitfalls) {
    if (!p || !p.rule) continue;
    const matchedSlug = await inferTargetSkillFromContextAi(
      `${p.fileName || ''} ${p.rule}`,
      p.fileName ? [p.fileName] : [],
      {
        customRoot: targetDir,
        workspaceRoot,
        ...(wsAbsRoot ? { wsAbsRoot } : {}),
        ...aiOptions,
      }
    );
    const targetSlug = matchedSlug || (targetDir ? 'project-guardrails' : '');
    appendPitfallToGroup(grouped, p, targetSlug);
  }

  const evolvedSkills = applyDistilledPitfallGroups(grouped, { dryRun, targetDir, workspaceRoot });

  return summarizeDistillResult(evolvedSkills, { dryRun, scannedPitfalls: pitfalls.length });
}

/**
 * Promotes a single high-confidence project instinct into a reusable SKILL.md entry.
 * @param {object} [options={}]
 * @returns {{ ok: boolean, error?: string, instinctId?: string, skillSlug?: string, result?: object }}
 */
export function promoteInstinctToSkill({
  instinctId = '',
  workspaceRoot = '',
  skillSlug = '',
  targetDir = '',
  hub = knowledgeHub,
} = {}) {
  if (!instinctId || !hub || typeof hub.getInstinctById !== 'function') {
    return { ok: false, error: 'invalid_instinct_promote_args' };
  }
  const instinct = hub.getInstinctById(instinctId, workspaceRoot);
  if (!instinct) {
    return { ok: false, error: 'instinct_not_found' };
  }

  const wsFallbackSlug = workspaceRoot ? `project-${basename(resolve(workspaceRoot))}` : 'project-guardrails';
  const targetSlug = sanitizeSlug(skillSlug || instinct.promotedSkill || wsFallbackSlug || 'project-guardrails');
  const effectiveTargetDir =
    targetDir && String(targetDir).trim()
      ? targetDir
      : workspaceRoot && String(workspaceRoot).trim()
        ? join(resolve(workspaceRoot), '.agents', 'skills')
        : '';
  const res = appendLearnedPattern({
    slug: targetSlug,
    pattern: instinct.pattern,
    category: instinct.category,
    targetDir: effectiveTargetDir,
  });
  if (res?.ok && res.skillPath) {
    try {
      const markerPath = join(dirname(res.skillPath), '.user-skill.json');
      if (!existsSync(markerPath)) {
        writeTextAtomicLocked(markerPath, JSON.stringify({ source: 'instinct', slug: res.slug || targetSlug, createdAt: new Date().toISOString() }, null, 2));
      }
    } catch {}
  }

  if (!res || res.ok === false) {
    return { ok: false, error: res?.error || 'crystallize_failed', instinctId, skillSlug: targetSlug };
  }

  const markRes = hub.markInstinctPromoted({ id: instinct.id, skillSlug: res.slug || targetSlug, workspaceRoot });
  if (!markRes?.ok) {
    return {
      ok: false,
      error: markRes?.error || 'mark_promoted_failed',
      ...(markRes?.transient ? { transient: true } : {}),
      instinctId: instinct.id,
      skillSlug: res.slug || targetSlug,
    };
  }
  return {
    ok: true,
    instinctId: instinct.id,
    skillSlug: res.slug || targetSlug,
    pattern: instinct.pattern,
    result: res,
  };
}

/**
 * Evolves all unpromoted project instincts meeting confidence & evidence thresholds into skills.
 * @param {object} [options={}]
 * @returns {{ ok: boolean, error?: string, transient?: boolean, dryRun: boolean, candidatesCount: number, promoted: Array<object>, failed: Array<object> }}
 */
export function evolveReadyInstincts({
  workspaceRoot = '',
  minConfidence = 0.75,
  minEvidence = 3,
  skillSlug = '',
  dryRun = false,
  targetDir = '',
  hub = knowledgeHub,
} = {}) {
  if (!hub || typeof hub.listInstincts !== 'function') {
    return { ok: false, error: 'hub_unavailable', dryRun: Boolean(dryRun), candidatesCount: 0, promoted: [], failed: [] };
  }
  const listed = hub.listInstincts({
    workspaceRoot,
    minConfidence,
    includePromoted: false,
    limit: 50,
  });
  if (!listed || listed.ok === false) {
    return {
      ok: false,
      error: listed?.error || 'list_instincts_failed',
      transient: Boolean(listed?.transient),
      dryRun: Boolean(dryRun),
      candidatesCount: 0,
      promoted: [],
      failed: [],
    };
  }
  const candidates = (listed.items || []).filter(
    (it) => !it.promotedSkill && Number(it.effectiveConfidence || 0) >= minConfidence && Number(it.evidenceCount || 0) >= minEvidence
  );

  if (dryRun) {
    return {
      ok: true,
      dryRun: true,
      candidatesCount: candidates.length,
      promoted: candidates.map((c) => ({
        instinctId: c.id,
        pattern: c.pattern,
        confidence: c.effectiveConfidence,
        evidenceCount: c.evidenceCount,
        action: 'preview',
      })),
      failed: [],
    };
  }

  const promoted = [];
  const failed = [];
  for (const c of candidates) {
    const pRes = promoteInstinctToSkill({
      instinctId: c.id,
      workspaceRoot,
      skillSlug,
      targetDir,
      hub,
    });
    if (pRes?.ok) {
      promoted.push(pRes);
    } else {
      failed.push({
        instinctId: c.id,
        pattern: c.pattern,
        error: pRes?.error || 'promote_instinct_failed',
        ...(pRes?.skillSlug ? { skillSlug: pRes.skillSlug } : {}),
        ...(pRes?.transient ? { transient: true } : {}),
      });
    }
  }
  const ok = failed.length === 0;
  return {
    ok,
    ...(ok ? {} : { error: failed[0]?.error || 'promote_instinct_failed' }),
    ...(failed.some((f) => f.transient) ? { transient: true } : {}),
    dryRun: false,
    candidatesCount: candidates.length,
    promoted,
    failed,
  };
}

export {
  detectUserCorrectionFriction,
  detectEditChurnFriction,
  detectCliFailRecoveryFriction,
  recordFrictionObservation,
} from './friction-observer.mjs';

/**
 * Resets skill crystallizer state file.
 * @returns {object}
 */
export function resetSkillCrystallizerState() {
  ensureCacheDir();
  const initial = createInitialState();
  updateJsonAtomicSync(getCrystallizerStateFile(), createInitialState, () => initial);
  return initial;
}
