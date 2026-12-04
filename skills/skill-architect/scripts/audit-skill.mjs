#!/usr/bin/env node
/**
 * @file audit-skill.mjs
 * @description SOTA 2026 Deterministic Skill Auditor & Local Trigger Evaluator.
 * Evaluates SKILL.md bundles for Negative Transfer anti-patterns (SkillsBench/SkillGenBench),
 * Progressive Disclosure compliance, broken script references, and zero-token local
 * BM25F + trigram Trigger & Sibling Collision metrics.
 */

import { existsSync, mkdirSync, readdirSync, readFileSync, realpathSync, statSync, writeFileSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const __dirname = dirname(fileURLToPath(import.meta.url));
export const DEFAULT_SKILLS_ROOT = resolve(__dirname, '..', '..');

const RIGID_DIRECTIVE_RE = /\b(?:ALWAYS|NEVER|STRICTLY|MUST\s+ALWAYS|MUST\s+NEVER)\b|(?:СТРОГО\s+ЗАПРЕЩЕНО|НИКОГДА\s+НЕ|ВСЕГДА\s+ОБЯЗАТЕЛЬНО)/;
const CAUSAL_MARKER_RE = /\b(?:because|since|so\s+that|otherwise|prevents|to\s+prevent|avoids|to\s+avoid|causes|leads\s+to|risks|breaks|wastes)\b|(?:потому\s+что|так\s+как|иначе|чтобы|во\s+избежание|приводит\s+к|защищает\s+от|—|->|→)/i;
const GENERIC_FILLER_RE = /\b(?:write\s+clean\s+code|use\s+meaningful\s+variable\s+names|follow\s+general\s+best\s+practices|add\s+proper\s+comments\s+everywhere)\b|(?:пиши\s+чистый\s+код|используй\s+понятные\s+имена\s+переменных|следуй\s+лучшим\s+практикам)/i;
const TRIGGER_CLAUSE_RE = /(?:use\s+when|use\s+this|use\s+for|activate|trigger|используй|включается|применяй|когда\s+нужно|при\s+)/i;
const VERIFY_MENTION_RE = /(?:verify|validation|--check|--dry-run|--test|npm\s+test|node\s+|проверк|верификац|тест)/i;

const KNOWN_FRONTMATTER_SCALAR_KEYS = new Set([
  'name',
  'description',
  'license',
  'compatibility',
  'allowed-tools',
  'allowed_tools',
]);

function decodeYamlInlineScalar(rawVal = '') {
  if (rawVal.startsWith('"') && rawVal.endsWith('"') && rawVal.length >= 2) {
    try {
      return String(JSON.parse(rawVal)).trim();
    } catch {
      return rawVal.slice(1, -1).trim();
    }
  }
  if (rawVal.startsWith("'") && rawVal.endsWith("'") && rawVal.length >= 2) {
    return rawVal.slice(1, -1).replace(/''/g, "'").trim();
  }
  return rawVal.trim();
}

function isPlainScalarContinuationLine(line = '') {
  return /^\s+\S/.test(line) && !/^\s+[a-zA-Z0-9_-]+:(?:\s|$)/.test(line) && !/^\s+-\s/.test(line);
}

/**
 * Parses YAML frontmatter including inline scalars, multiline plain scalars, and block scalars (`>-`, `>`, `>+`, `|`, `|-`, `|+`).
 * @param {string} [content='']
 * @returns {{ hasFrontmatter: boolean, name: string, description: string, body: string, bodyLinesCount: number, totalLinesCount: number }}
 */
export function parseYamlFrontmatter(content = '') {
  const text = String(content || '').replace(/^\uFEFF/, '');
  const totalLinesCount = text ? text.split(/\r?\n/).length : 0;
  const fmMatch = text.match(/^---\r?\n([\s\S]*?)\r?\n---(?:\r?\n|$)/);
  if (!fmMatch) {
    return {
      hasFrontmatter: false,
      name: '',
      description: '',
      license: '',
      compatibility: '',
      allowedTools: '',
      body: text,
      bodyLinesCount: totalLinesCount,
      totalLinesCount,
    };
  }

  const rawFm = fmMatch[1];
  const body = text.slice(fmMatch[0].length);
  const bodyLinesCount = body.trim() ? body.split(/\r?\n/).length : 0;

  let name = '';
  let description = '';
  let license = '';
  let compatibility = '';
  let allowedTools = '';
  const fmLines = rawFm.split(/\r?\n/);

  for (let i = 0; i < fmLines.length; i++) {
    const line = fmLines[i];
    const kvMatch = line.match(/^([a-zA-Z0-9_-]+):\s*(.*)$/);
    if (!kvMatch) continue;

    const key = kvMatch[1].toLowerCase();
    const rawVal = kvMatch[2].trim();

    let resolvedVal = '';
    if (/^[>|][+-]?$/.test(rawVal)) {
      const folded = rawVal.startsWith('>');
      const blockLines = [];
      let j = i + 1;
      while (j < fmLines.length) {
        const sub = fmLines[j];
        if (/^\s+\S/.test(sub)) {
          blockLines.push(sub.trim());
          j++;
        } else if (!sub.trim()) {
          blockLines.push('');
          j++;
        } else {
          break;
        }
      }
      i = j - 1;
      resolvedVal = folded
        ? blockLines.filter(Boolean).join(' ').replace(/\s+/g, ' ').trim()
        : blockLines.join('\n').trim();
    } else if (rawVal === '' && KNOWN_FRONTMATTER_SCALAR_KEYS.has(key)) {
      const plainLines = [];
      let j = i + 1;
      while (j < fmLines.length) {
        const sub = fmLines[j];
        if (!sub.trim()) {
          plainLines.push('');
          j++;
        } else if (isPlainScalarContinuationLine(sub)) {
          plainLines.push(sub.trim());
          j++;
        } else {
          break;
        }
      }
      if (plainLines.some(Boolean)) {
        i = j - 1;
        resolvedVal = decodeYamlInlineScalar(plainLines.filter(Boolean).join(' ').replace(/\s+/g, ' ').trim());
      }
    } else {
      const isQuoted =
        (rawVal.startsWith('"') && rawVal.endsWith('"') && rawVal.length >= 2) ||
        (rawVal.startsWith("'") && rawVal.endsWith("'") && rawVal.length >= 2);
      if (!isQuoted && KNOWN_FRONTMATTER_SCALAR_KEYS.has(key)) {
        const plainLines = [rawVal];
        let j = i + 1;
        while (j < fmLines.length) {
          const sub = fmLines[j];
          if (!sub.trim()) {
            let lookahead = j + 1;
            while (lookahead < fmLines.length && !fmLines[lookahead].trim()) lookahead++;
            if (lookahead < fmLines.length && isPlainScalarContinuationLine(fmLines[lookahead])) {
              j++;
              continue;
            }
            break;
          } else if (isPlainScalarContinuationLine(sub)) {
            plainLines.push(sub.trim());
            j++;
          } else {
            break;
          }
        }
        i = j - 1;
        resolvedVal = plainLines.join(' ').replace(/\s+/g, ' ').trim();
      } else {
        resolvedVal = decodeYamlInlineScalar(rawVal);
      }
    }

    if (key === 'name') name = resolvedVal;
    if (key === 'description') description = resolvedVal;
    if (key === 'license') license = resolvedVal;
    if (key === 'compatibility') compatibility = resolvedVal;
    if (key === 'allowed-tools' || key === 'allowed_tools') allowedTools = resolvedVal;
  }

  return {
    hasFrontmatter: true,
    name,
    description,
    license,
    compatibility,
    allowedTools,
    body,
    bodyLinesCount,
    totalLinesCount,
  };
}

function stripFencedCodeBlocks(body = '') {
  const lines = String(body || '').split(/\r?\n/);
  const proseLines = [];
  const blockLengths = [];
  let fenceChar = '';
  let fenceWidth = 0;
  let fenceLen = 0;

  for (const line of lines) {
    const trimmed = line.trim();
    if (fenceWidth === 0) {
      const openMatch = /^(`{3,}|~{3,})(.*)$/.exec(trimmed);
      if (openMatch) {
        const fenceSeq = openMatch[1];
        const ch = fenceSeq[0];
        const rest = openMatch[2] || '';
        // CommonMark: backtick fence info strings cannot contain any backtick (also guards inline ```code```).
        // For tilde fences, avoid treating single-line ~~~text~~~ spans as unclosed blocks.
        const invalidOpening = ch === '`' ? rest.includes('`') : rest.includes(fenceSeq);
        if (!invalidOpening) {
          fenceChar = ch;
          fenceWidth = fenceSeq.length;
          fenceLen = 0;
        } else {
          proseLines.push(line);
        }
        continue;
      }
      proseLines.push(line);
    } else {
      const closeMatch = fenceChar === '~' ? /^(~{3,})\s*$/.exec(trimmed) : /^(`{3,})\s*$/.exec(trimmed);
      if (closeMatch && closeMatch[1].length >= fenceWidth) {
        fenceChar = '';
        fenceWidth = 0;
        blockLengths.push(fenceLen);
      } else {
        fenceLen++;
      }
    }
  }
  if (fenceWidth > 0) {
    blockLengths.push(fenceLen);
  }
  return { prose: proseLines.join('\n'), proseLines, blockLengths };
}

function extractRelativeScriptRefs(body = '') {
  const refs = new Set();
  const re = /(?:^|[\s"'`(\[])((?:<skill_dir>\/|\.\/)?scripts\/([a-zA-Z0-9_.-]+\.(?:mjs|cjs|js|py|sh|ps1)))/g;
  let match;
  while ((match = re.exec(body)) !== null) {
    const fileName = match[2];
    if (fileName && !fileName.includes('<') && !fileName.includes('{')) {
      refs.add(fileName);
    }
  }
  return Array.from(refs);
}

/**
 * Evaluates a SKILL.md string for Negative Transfer anti-patterns and Progressive Disclosure health.
 * @param {string} [content='']
 * @param {string} [skillDir='']
 * @returns {{ score: number, grade: 'A'|'B'|'C'|'D', metrics: object, findings: Array<{ id: string, severity: 'error'|'warn', penalty: number, message: string }> }}
 */
export function analyzeNegativeTransfer(content = '', skillDir = '') {
  const parsed = parseYamlFrontmatter(content);
  const { prose, proseLines, blockLengths } = stripFencedCodeBlocks(parsed.body);
  const findings = [];
  let score = 100;

  const pushFinding = (id, severity, penalty, message) => {
    score -= penalty;
    findings.push({ id, severity, penalty, message });
  };

  if (!parsed.hasFrontmatter || !parsed.name || !parsed.description) {
    pushFinding(
      'FM_MISSING',
      'error',
      35,
      'Missing YAML frontmatter or required `name` / `description` fields for progressive disclosure.'
    );
  } else {
    // agentskills.io v1 specification checks (`name`, `description`, `compatibility`)
    if (
      parsed.name.length > 64 ||
      !/^[a-z0-9-]+$/.test(parsed.name) ||
      parsed.name.startsWith('-') ||
      parsed.name.endsWith('-') ||
      parsed.name.includes('--')
    ) {
      pushFinding(
        'FM_SPEC_NAME_INVALID',
        'error',
        20,
        `Frontmatter \`name\` ("${parsed.name}") violates agentskills.io spec (must be 1..64 chars, lowercase a-z0-9-, no leading/trailing '-' or '--').`
      );
    } else if (skillDir) {
      const absSkillDir = resolve(skillDir);
      const dirBase = basename(absSkillDir);
      const parentBase = basename(dirname(absSkillDir));
      const isTempFixtureDir = /^(?:amr-|tmp-|skill-test-|quarantine-)/i.test(dirBase);
      const effectiveDirBase = parentBase.toLowerCase() === 'skill-quarantine'
        ? dirBase.replace(/-\d+-[a-z0-9]+$/i, '')
        : dirBase;
      if (!isTempFixtureDir && effectiveDirBase !== parsed.name) {
        pushFinding(
          'FM_NAME_DIR_MISMATCH',
          'warn',
          6,
          `Frontmatter \`name\` ("${parsed.name}") should match parent directory name ("${dirBase}") per agentskills.io spec.`
        );
      }
    }
    if (parsed.compatibility && parsed.compatibility.length > 500) {
      pushFinding(
        'FM_SPEC_COMPAT_OVERFLOW',
        'error',
        15,
        `Frontmatter \`compatibility\` is ${parsed.compatibility.length} chars (agentskills.io max is 500).`
      );
    }
    if (parsed.description.length > 1024) {
      pushFinding(
        'FM_SPEC_DESC_OVERFLOW',
        'error',
        20,
        `Frontmatter \`description\` is ${parsed.description.length} chars (agentskills.io max is 1024).`
      );
    }
    if (parsed.description.length < 35 || /^skill capsule for\b/i.test(parsed.description)) {
      pushFinding(
        'FM_GENERIC_DESC',
        'error',
        25,
        'Frontmatter `description` is a generic placeholder or too short (<35 chars); model cannot reliably route intent.'
      );
    }
    if (!TRIGGER_CLAUSE_RE.test(parsed.description)) {
      pushFinding(
        'FM_NO_TRIGGER_CLAUSE',
        'warn',
        10,
        'Frontmatter `description` lacks an explicit trigger clause ("Use when..." / "Используй, когда...").'
      );
    }
    if (parsed.description.length > 450) {
      pushFinding(
        'FM_OVERLONG_DESC',
        'warn',
        8,
        `Frontmatter description is ${parsed.description.length} chars (>450); keep startup catalog concise.`
      );
    }
  }

  let rigidCount = 0;
  let unexplainedRigidCount = 0;
  for (const line of proseLines) {
    if (!/^\s*(?:[-*]|\d+\.)\s+/.test(line)) continue;
    if (RIGID_DIRECTIVE_RE.test(line)) {
      rigidCount++;
      if (!CAUSAL_MARKER_RE.test(line)) {
        unexplainedRigidCount++;
      }
    }
  }
  if (unexplainedRigidCount >= 3 && unexplainedRigidCount / Math.max(1, rigidCount) > 0.5) {
    pushFinding(
      'NT_UNEXPLAINED_RIGID_CAPS',
      'warn',
      12,
      `Found ${unexplainedRigidCount}/${rigidCount} rigid uppercase rules without causal "Why" rationale (risk of Negative Transfer).`
    );
  }

  if (GENERIC_FILLER_RE.test(prose)) {
    pushFinding(
      'NT_GENERIC_FILLER',
      'warn',
      10,
      'Contains generic textbook coding advice the model already knows; keep only repository/workflow delta.'
    );
  }

  const hasReferencesDir = Boolean(skillDir && existsSync(join(skillDir, 'references')));
  if (parsed.bodyLinesCount > 320) {
    pushFinding(
      'PD_BODY_BLOAT',
      'error',
      20,
      `SKILL.md body is ${parsed.bodyLinesCount} lines (>320); offload heavy docs to \`references/\`.`
    );
  } else if (parsed.bodyLinesCount > 160 && !hasReferencesDir) {
    pushFinding(
      'PD_BODY_BLOAT',
      'warn',
      10,
      `SKILL.md body is ${parsed.bodyLinesCount} lines (>160) without \`references/\` folder for progressive disclosure.`
    );
  }

  const maxCodeBlockLines = blockLengths.length > 0 ? Math.max(...blockLengths) : 0;
  if (maxCodeBlockLines > 45) {
    pushFinding(
      'PD_INLINE_CODE_DUMP',
      'warn',
      8,
      `Inline fenced code block spans ${maxCodeBlockLines} lines (>45); extract deterministic logic into \`scripts/\`.`
    );
  }

  const scriptRefs = extractRelativeScriptRefs(parsed.body);
  if (skillDir && existsSync(skillDir) && scriptRefs.length > 0) {
    const missingScripts = scriptRefs.filter((fileName) => !existsSync(join(skillDir, 'scripts', fileName)));
    if (missingScripts.length > 0) {
      pushFinding(
        'PD_BROKEN_SCRIPT_REF',
        'error',
        25,
        `Referenced scripts missing under scripts/: ${missingScripts.join(', ')}`
      );
    }
  }

  if (!VERIFY_MENTION_RE.test(parsed.body)) {
    pushFinding(
      'PD_MISSING_VERIFY',
      'warn',
      8,
      'No verification step or check command detected in SKILL.md.'
    );
  }

  const clampedScore = Math.max(0, Math.min(100, score));
  const grade = clampedScore >= 90 ? 'A' : clampedScore >= 75 ? 'B' : clampedScore >= 60 ? 'C' : 'D';

  return {
    score: clampedScore,
    grade,
    metrics: {
      totalLines: parsed.totalLinesCount,
      bodyLines: parsed.bodyLinesCount,
      descriptionChars: parsed.description.length,
      rigidDirectives: rigidCount,
      unexplainedRigidDirectives: unexplainedRigidCount,
      maxCodeBlockLines,
      scriptRefsCount: scriptRefs.length,
      hasReferencesDir,
    },
    findings,
  };
}

function canonicalizeDirPath(dir) {
  if (!dir) return '';
  const abs = resolve(dir);
  if (process.platform === 'win32' && existsSync(abs)) {
    try {
      return typeof realpathSync.native === 'function' ? realpathSync.native(abs) : realpathSync(abs);
    } catch {}
  }
  return abs;
}

function tokenizeBilingual(text = '') {
  const rawTokens = String(text || '')
    .toLowerCase()
    .match(/[a-zа-яё0-9_-]{2,}/g);
  if (!rawTokens) return [];
  const out = new Set();
  for (const rawTok of rawTokens) {
    const clean = rawTok.replace(/^[-_]+|[-_]+$/g, '');
    if (!clean || !/[a-zа-яё0-9]/.test(clean)) continue;
    const parts = clean.split(/[-_]+/).filter((p) => p.length >= 2);
    for (const part of parts) {
      out.add(part);
      if (part.length >= 6) {
        out.add(part.slice(0, 5));
      }
    }
    if (parts.length > 1) {
      out.add(clean);
    }
  }
  return Array.from(out);
}

function charTrigrams(text = '') {
  const norm = String(text || '').toLowerCase().replace(/\s+/g, ' ').trim();
  const grams = new Set();
  if (norm.length < 3) {
    if (norm) grams.add(norm);
    return grams;
  }
  for (let i = 0; i <= norm.length - 3; i++) {
    grams.add(norm.slice(i, i + 3));
  }
  return grams;
}

function jaccardSets(aSet, bSet) {
  if (!aSet.size || !bSet.size) return 0;
  let inter = 0;
  for (const item of aSet) {
    if (bSet.has(item)) inter++;
  }
  const union = aSet.size + bSet.size - inter;
  return union > 0 ? inter / union : 0;
}

function computeBm25fSkillScore(query, skill) {
  const qTokens = tokenizeBilingual(query);
  if (qTokens.length === 0) return 0;

  const nameSet = new Set(tokenizeBilingual(`${skill.slug || ''} ${skill.name || ''}`));
  const descSet = new Set(tokenizeBilingual(skill.description || ''));
  const headSet = new Set(tokenizeBilingual(skill.headings || ''));

  let weightedHits = 0;
  for (const tok of qTokens) {
    let tf = 0;
    if (nameSet.has(tok)) tf += 2.5;
    if (descSet.has(tok)) tf += 2.0;
    if (headSet.has(tok)) tf += 1.0;
    if (tf > 0) {
      weightedHits += tf / (tf + 1.2);
    }
  }

  const lexScore = weightedHits / Math.max(1, Math.min(qTokens.length, 8));
  const triScore = jaccardSets(charTrigrams(query), charTrigrams(`${skill.name || ''} ${skill.description || ''}`));
  return Number((lexScore + 0.35 * triScore).toFixed(4));
}

function buildSyntheticProbes(targetSkill) {
  const desc = String(targetSkill.description || '').trim();
  const cleanHeadings = String(targetSkill.headings || '')
    .split(/\s+/)
    .filter((w) => w.length >= 4)
    .slice(0, 6)
    .join(' ');
  const probes = [];
  if (desc) {
    probes.push(desc.slice(0, 140));
    const triggerSplit = desc.split(/(?:use\s+when|используй,?\s+когда|при\s+)/i);
    if (triggerSplit.length > 1 && triggerSplit[1].trim().length >= 12) {
      probes.push(triggerSplit[1].trim().slice(0, 120));
    }
  }
  const humanSlug = String(targetSkill.slug || targetSkill.name || '').replace(/-/g, ' ').trim();
  if (humanSlug || cleanHeadings) {
    probes.push(`${humanSlug} ${cleanHeadings}`.trim());
  }
  return Array.from(new Set(probes.filter(Boolean))).slice(0, 3);
}

/**
 * Evaluates local BM25F + trigram trigger precision/recall and sibling collisions at 0 cloud tokens.
 * @param {object} params
 * @returns {{ recall: number, specificity: number, falseNegatives: string[], falsePositives: string[], collisions: Array<{ slug: string, similarity: number }>, syntheticProbesUsed: boolean }}
 */
function isSameSkillIdentity(a, b) {
  const rawA = String(a?.slug || a?.name || '').trim();
  const rawB = String(b?.slug || b?.name || '').trim();
  if (!rawA || !rawB) return false;
  return process.platform === 'win32' ? rawA.toLowerCase() === rawB.toLowerCase() : rawA === rawB;
}

export function evaluateSkillTriggers({
  targetSkill,
  siblingSkills = [],
  positivePrompts = [],
  negativePrompts = [],
} = {}) {
  const safeTarget = targetSkill && typeof targetSkill === 'object' ? targetSkill : {};
  const safeSiblings = Array.isArray(siblingSkills) ? siblingSkills.filter(Boolean) : [];
  const targetDescTokens = new Set(tokenizeBilingual(`${safeTarget.name || ''} ${safeTarget.description || ''}`));
  const targetTrigrams = charTrigrams(safeTarget.description || '');

  const collisions = [];
  for (const sib of safeSiblings) {
    if (isSameSkillIdentity(sib, safeTarget)) continue;
    const sibTokens = new Set(tokenizeBilingual(`${sib.name || ''} ${sib.description || ''}`));
    const sibTrigrams = charTrigrams(sib.description || '');
    const sim = Number((0.6 * jaccardSets(targetDescTokens, sibTokens) + 0.4 * jaccardSets(targetTrigrams, sibTrigrams)).toFixed(3));
    if (sim >= 0.55) {
      collisions.push({ slug: sib.slug || sib.name || '', similarity: sim });
    }
  }
  collisions.sort((a, b) => b.similarity - a.similarity);

  const syntheticProbesUsed = !Array.isArray(positivePrompts) || positivePrompts.length === 0;
  const posList = syntheticProbesUsed ? buildSyntheticProbes(safeTarget) : positivePrompts;
  const negList = Array.isArray(negativePrompts) ? negativePrompts : [];

  const falseNegatives = [];
  for (const prompt of posList) {
    const targetScore = computeBm25fSkillScore(prompt, safeTarget);
    let topSibScore = 0;
    for (const sib of safeSiblings) {
      if (isSameSkillIdentity(sib, safeTarget)) continue;
      const s = computeBm25fSkillScore(prompt, sib);
      if (s > topSibScore) topSibScore = s;
    }
    if (!(targetScore > 0 && targetScore >= topSibScore * 0.85)) {
      falseNegatives.push(prompt);
    }
  }

  const falsePositives = [];
  for (const prompt of negList) {
    const targetScore = computeBm25fSkillScore(prompt, safeTarget);
    let topSibScore = 0;
    for (const sib of safeSiblings) {
      if (isSameSkillIdentity(sib, safeTarget)) continue;
      const s = computeBm25fSkillScore(prompt, sib);
      if (s > topSibScore) topSibScore = s;
    }
    if (targetScore > topSibScore && targetScore >= 0.35) {
      falsePositives.push(prompt);
    }
  }

  const recall = posList.length > 0 ? Number(((posList.length - falseNegatives.length) / posList.length).toFixed(3)) : 1;
  const specificity = negList.length > 0 ? Number(((negList.length - falsePositives.length) / negList.length).toFixed(3)) : 1;

  return {
    recall,
    specificity,
    falseNegatives,
    falsePositives,
    collisions,
    syntheticProbesUsed,
  };
}

function isDirectoryEntry(parentDir, entry) {
  if (!entry) return false;
  if (entry.isDirectory()) return true;
  if (entry.isSymbolicLink()) {
    try {
      return statSync(join(parentDir, entry.name)).isDirectory();
    } catch {
      return false;
    }
  }
  return false;
}

function loadSkillMeta(rawSkillDir) {
  const skillDir = canonicalizeDirPath(rawSkillDir);
  const skillMdPath = join(skillDir, 'SKILL.md');
  let content = '';
  try {
    if (!existsSync(skillMdPath) || !statSync(skillMdPath).isFile()) return null;
    content = readFileSync(skillMdPath, 'utf-8');
  } catch {
    return null;
  }
  const parsed = parseYamlFrontmatter(content);
  const { proseLines } = stripFencedCodeBlocks(parsed.body);
  const headings = proseLines
    .filter((l) => /^#{1,3}\s+/.test(l))
    .map((l) => l.replace(/^#{1,3}\s+/, '').trim())
    .join(' ');
  const slug = basename(skillDir);
  return {
    slug,
    name: parsed.name || slug,
    description: parsed.description || '',
    headings,
    content,
    skillDir,
  };
}

function loadSiblingSkills(skillsRoot, excludeSlug = '') {
  if (!skillsRoot || !existsSync(skillsRoot)) return [];
  const list = [];
  const normExcl = process.platform === 'win32' ? String(excludeSlug || '').toLowerCase() : String(excludeSlug || '');
  let entries = [];
  try {
    entries = readdirSync(skillsRoot, { withFileTypes: true });
  } catch {
    return list;
  }
  for (const entry of entries) {
    if (!isDirectoryEntry(skillsRoot, entry)) continue;
    const entryName = process.platform === 'win32' ? entry.name.toLowerCase() : entry.name;
    if (normExcl && entryName === normExcl) continue;
    try {
      const meta = loadSkillMeta(join(skillsRoot, entry.name));
      if (meta) list.push(meta);
    } catch {}
  }
  return list;
}

function loadEvalPrompts(skillDir, explicitEvalFile = '') {
  const rawEvalFile = String(explicitEvalFile || '').trim();
  const candidates = rawEvalFile
    ? isAbsolute(rawEvalFile)
      ? [resolve(rawEvalFile)]
      : Array.from(new Set([join(skillDir, rawEvalFile), resolve(rawEvalFile)]))
    : [join(skillDir, 'evals', 'evals.json')];
  const toNonEmptyPrompts = (arr) =>
    Array.isArray(arr)
      ? arr
          .filter((item) => typeof item === 'string' && item.trim().length > 0)
          .map((item) => item.trim())
      : [];
  let foundExisting = false;
  let lastParseError = '';
  for (const cand of candidates) {
    if (!existsSync(cand)) continue;
    try {
      if (!statSync(cand).isFile()) continue;
    } catch {
      continue;
    }
    foundExisting = true;
    try {
      const raw = readFileSync(cand, 'utf-8').replace(/^\uFEFF/, '');
      const parsed = JSON.parse(raw);
      if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
        lastParseError = `Invalid eval file schema (${cand}): root JSON value must be an object`;
        if (rawEvalFile) {
          return { positive: [], negative: [], error: lastParseError };
        }
        continue;
      }
      const positive = toNonEmptyPrompts(parsed.positive);
      const negative = toNonEmptyPrompts(parsed.negative);
      if (Array.isArray(parsed.evals)) {
        for (const item of parsed.evals) {
          if (!item || typeof item !== 'object' || typeof item.prompt !== 'string') continue;
          const prompt = item.prompt.trim();
          if (!prompt) continue;
          if (item.should_trigger === false) negative.push(prompt);
          else positive.push(prompt);
        }
      }
      return { positive, negative, error: '' };
    } catch (err) {
      lastParseError = `Invalid JSON in eval file (${cand}): ${err.message}`;
      if (rawEvalFile) {
        return { positive: [], negative: [], error: lastParseError };
      }
    }
  }
  if (rawEvalFile) {
    return {
      positive: [],
      negative: [],
      error: foundExisting ? (lastParseError || `Failed to read eval file: ${rawEvalFile}`) : `Eval file not found: ${rawEvalFile}`,
    };
  }
  if (foundExisting && lastParseError) {
    return { positive: [], negative: [], error: lastParseError };
  }
  return { positive: [], negative: [], error: '' };
}

/**
 * Audits a single skill folder or slug inside `skillsRoot`.
 * @param {string} targetPathOrSlug
 * @param {object} [options={}]
 * @returns {object}
 */
export function auditSkill(targetPathOrSlug, { skillsRoot = DEFAULT_SKILLS_ROOT, evalFile = '' } = {}) {
  const rawTarget = String(targetPathOrSlug || '').trim();
  const buildNotFoundResult = (missingDir) => ({
    ok: false,
    slug: rawTarget || 'unknown',
    name: rawTarget || 'unknown',
    skillDir: missingDir,
    score: 0,
    grade: 'D',
    errorsCount: 1,
    warningsCount: 0,
    findings: [{
      id: 'SKILL_NOT_FOUND',
      severity: 'error',
      penalty: 100,
      message: missingDir ? `SKILL.md not found in ${missingDir}` : 'SKILL.md not found: empty skill target path',
    }],
    triggerEval: { recall: 0, specificity: 1, falseNegatives: [], falsePositives: [], collisions: [], syntheticProbesUsed: true },
    metrics: {},
  });

  if (!rawTarget) {
    return buildNotFoundResult('');
  }

  const isBareSlug = !isAbsolute(rawTarget) && !/[\\/]|^[a-zA-Z]:/.test(rawTarget) && rawTarget !== '.' && rawTarget !== '..';
  const rootCandidate = isBareSlug ? join(resolve(skillsRoot), rawTarget) : '';
  const directCandidate = resolve(rawTarget);
  let skillDir = '';

  if (rootCandidate && existsSync(join(rootCandidate, 'SKILL.md'))) {
    skillDir = canonicalizeDirPath(rootCandidate);
  } else if (directCandidate && existsSync(join(directCandidate, 'SKILL.md'))) {
    skillDir = canonicalizeDirPath(directCandidate);
  } else if (directCandidate && basename(directCandidate).toUpperCase() === 'SKILL.MD' && existsSync(directCandidate)) {
    skillDir = canonicalizeDirPath(dirname(directCandidate));
  } else {
    skillDir = isBareSlug ? canonicalizeDirPath(rootCandidate) : canonicalizeDirPath(directCandidate);
  }

  const meta = loadSkillMeta(skillDir);
  if (!meta) {
    return buildNotFoundResult(skillDir);
  }

  const nt = analyzeNegativeTransfer(meta.content, skillDir);
  const siblingsRoot = existsSync(skillsRoot) ? resolve(skillsRoot) : dirname(skillDir);
  const siblings = loadSiblingSkills(siblingsRoot, meta.slug);
  const evals = loadEvalPrompts(skillDir, evalFile);
  const triggerEval = evaluateSkillTriggers({
    targetSkill: meta,
    siblingSkills: siblings,
    positivePrompts: evals.positive,
    negativePrompts: evals.negative,
  });

  const findings = [...nt.findings];
  let score = nt.score;
  if (evals.error) {
    score = Math.max(0, score - 20);
    findings.push({
      id: 'EVAL_FILE_INVALID',
      severity: 'error',
      penalty: 20,
      message: evals.error,
    });
  }
  if (triggerEval.collisions.length > 0) {
    score = Math.max(0, score - 8);
    findings.push({
      id: 'TRIG_SIBLING_COLLISION',
      severity: 'warn',
      penalty: 8,
      message: `High trigger similarity (>=0.55) with sibling skill(s): ${triggerEval.collisions.map((c) => `${c.slug} (${c.similarity})`).join(', ')}`,
    });
  }
  if (triggerEval.falsePositives.length > 0) {
    score = Math.max(0, score - 10);
    findings.push({
      id: 'TRIG_FALSE_POSITIVE',
      severity: 'warn',
      penalty: 10,
      message: `False positive triggers on ${triggerEval.falsePositives.length} negative prompt(s).`,
    });
  }
  if (!triggerEval.syntheticProbesUsed && triggerEval.falseNegatives.length > 0) {
    score = Math.max(0, score - 8);
    findings.push({
      id: 'TRIG_FALSE_NEGATIVE',
      severity: 'warn',
      penalty: 8,
      message: `Missed ${triggerEval.falseNegatives.length} positive prompt(s) in evals.`,
    });
  }

  const grade = score >= 90 ? 'A' : score >= 75 ? 'B' : score >= 60 ? 'C' : 'D';
  const errorsCount = findings.filter((f) => f.severity === 'error').length;
  const warningsCount = findings.filter((f) => f.severity === 'warn').length;

  return {
    ok: errorsCount === 0,
    slug: meta.slug,
    name: meta.name,
    skillDir,
    score,
    grade,
    errorsCount,
    warningsCount,
    findings,
    triggerEval,
    metrics: nt.metrics,
  };
}

/**
 * Audits all skills in a skills root directory.
 * @param {string} [skillsRoot=DEFAULT_SKILLS_ROOT]
 * @returns {{ ok: boolean, total: number, averageScore: number, results: object[] }}
 */
export function auditAllSkills(skillsRoot = DEFAULT_SKILLS_ROOT) {
  if (typeof skillsRoot !== 'string' || !skillsRoot.trim()) {
    return { ok: false, total: 0, averageScore: 0, results: [] };
  }
  const root = resolve(skillsRoot.trim());
  let entries = [];
  try {
    if (!existsSync(root) || !statSync(root).isDirectory()) {
      return { ok: false, total: 0, averageScore: 0, results: [] };
    }
    entries = readdirSync(root, { withFileTypes: true });
  } catch {
    return { ok: false, total: 0, averageScore: 0, results: [] };
  }
  const slugs = entries
    .filter((d) => isDirectoryEntry(root, d) && existsSync(join(root, d.name, 'SKILL.md')))
    .map((d) => d.name)
    .sort();

  const results = slugs.map((slug) => auditSkill(join(root, slug), { skillsRoot: root }));
  const total = results.length;
  const averageScore = total > 0 ? Math.round(results.reduce((sum, r) => sum + r.score, 0) / total) : 0;
  const ok = results.every((r) => r.ok);

  return { ok, total, averageScore, results };
}

function isExecutedDirectly() {
  try {
    if (!process.argv[1]) return false;
    const self = resolve(fileURLToPath(import.meta.url));
    const arg = resolve(process.argv[1]);
    return process.platform === 'win32' ? self.toLowerCase() === arg.toLowerCase() : self === arg;
  } catch {
    return false;
  }
}

if (isExecutedDirectly()) {
  const args = process.argv.slice(2);
  let runAll = false;
  let asJson = false;
  let strict = false;
  let skillsRoot = DEFAULT_SKILLS_ROOT;
  let evalFile = '';
  let target = '';
  let outFile = '';

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--help' || a === '-h') {
      console.log('Usage: node audit-skill.mjs (<slugOrDir> | --all) [--skills-root <dir>] [--eval <evals.json>] [--json] [--strict] [--output <path>]');
      process.exit(0);
    }
    const readFlagValue = (flagName) => {
      const next = args[i + 1];
      if (!next || next.startsWith('-') || !next.trim()) {
        console.error(`Error: ${flagName} requires a non-empty value`);
        process.exit(1);
      }
      i++;
      return next.trim();
    };
    if (a === '--all') runAll = true;
    else if (a === '--json') asJson = true;
    else if (a === '--strict') strict = true;
    else if (a.startsWith('--skills-root=')) {
      const v = a.slice('--skills-root='.length).trim();
      if (!v) {
        console.error('Error: --skills-root requires a non-empty directory path');
        process.exit(1);
      }
      skillsRoot = v;
    } else if (a === '--skills-root') skillsRoot = readFlagValue('--skills-root');
    else if (a.startsWith('--eval=')) {
      const v = a.slice('--eval='.length).trim();
      if (!v) {
        console.error('Error: --eval requires a non-empty file path');
        process.exit(1);
      }
      evalFile = v;
    } else if (a === '--eval') evalFile = readFlagValue('--eval');
    else if (a.startsWith('--output=')) {
      const v = a.slice('--output='.length).trim();
      if (!v) {
        console.error('Error: --output requires a non-empty file path');
        process.exit(1);
      }
      outFile = resolve(v);
    } else if (a === '--output' || a === '-o') outFile = resolve(readFlagValue(a));
    else if (a.startsWith('-')) {
      console.error(`Error: Unknown flag "${a}"`);
      process.exit(1);
    } else if (!target) target = a;
  }

  if (outFile) {
    let outIsDir = false;
    try {
      outIsDir = existsSync(outFile) && statSync(outFile).isDirectory();
    } catch (err) {
      console.error(`Error: Cannot access --output path "${outFile}": ${err.message}`);
      process.exit(1);
    }
    if (outIsDir) {
      console.error(`Error: --output path is a directory: ${outFile}`);
      process.exit(1);
    }
  }

  if (!runAll && !target) {
    console.error('Usage: node audit-skill.mjs (<slugOrDir> | --all) [--skills-root <dir>] [--eval <evals.json>] [--json] [--strict] [--output <path>]');
    process.exit(1);
  }

  const isBareSlugTarget =
    Boolean(target) &&
    !isAbsolute(target) &&
    !/[\\/]|^[a-zA-Z]:/.test(target) &&
    target !== '.' &&
    target !== '..';
  const existsAsBareSlugInRoot =
    isBareSlugTarget &&
    typeof skillsRoot === 'string' &&
    Boolean(skillsRoot.trim()) &&
    existsSync(join(resolve(skillsRoot.trim()), target, 'SKILL.md'));

  const resolvedTargetDir = target ? resolve(process.cwd(), target) : '';
  let isSkillsBatchDir = false;
  if (!runAll && Boolean(resolvedTargetDir) && !existsAsBareSlugInRoot) {
    try {
      if (
        existsSync(resolvedTargetDir) &&
        statSync(resolvedTargetDir).isDirectory() &&
        !existsSync(join(resolvedTargetDir, 'SKILL.md'))
      ) {
        isSkillsBatchDir = readdirSync(resolvedTargetDir, { withFileTypes: true }).some(
          (entry) => isDirectoryEntry(resolvedTargetDir, entry) && existsSync(join(resolvedTargetDir, entry.name, 'SKILL.md'))
        );
      }
    } catch {
      isSkillsBatchDir = false;
    }
  }

  const output = runAll
    ? auditAllSkills(skillsRoot)
    : isSkillsBatchDir
      ? auditAllSkills(resolvedTargetDir)
      : auditSkill(target, { skillsRoot, evalFile });

  const outLines = [];
  if (asJson) {
    outLines.push(JSON.stringify(output, null, 2));
  } else if (runAll || isSkillsBatchDir) {
    outLines.push(`🏗️ [Skill-Architect Audit] Skills: ${output.total} | Avg Score: ${output.averageScore}/100`);
    for (const r of output.results) {
      const status = r.ok ? '✅' : '❌';
      outLines.push(`  ${status} ${r.slug}: ${r.score}/100 (${r.grade}) | err:${r.errorsCount} warn:${r.warningsCount} | recall:${r.triggerEval.recall}`);
      for (const f of r.findings) {
        outLines.push(`     - [${f.severity.toUpperCase()} ${f.id}] ${f.message}`);
      }
    }
  } else {
    const status = output.ok ? '✅' : '❌';
    outLines.push(`${status} [Skill-Architect] ${output.slug}: ${output.score}/100 (Grade ${output.grade}) | Recall: ${output.triggerEval.recall} | Specificity: ${output.triggerEval.specificity}`);
    for (const f of output.findings) {
      outLines.push(`  - [${f.severity.toUpperCase()} ${f.id}] ${f.message}`);
    }
  }
  const renderedOut = outLines.join('\n');
  if (outFile) {
    try {
      mkdirSync(dirname(outFile), { recursive: true });
      writeFileSync(outFile, renderedOut + '\n', 'utf8');
    } catch (err) {
      console.error(`Error: Failed to write --output file "${outFile}": ${err.message}`);
      process.exit(1);
    }
  } else {
    console.log(renderedOut);
  }

  const isBatchMode = runAll || isSkillsBatchDir;
  const failed = !output.ok || (strict && (isBatchMode ? output.results.some((r) => r.warningsCount > 0) : output.warningsCount > 0));
  if (failed) process.exit(1);
}
