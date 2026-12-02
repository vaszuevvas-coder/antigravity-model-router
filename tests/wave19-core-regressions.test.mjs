import { makeTempDir, registerSuiteLifecycle } from './helpers/router-test-env.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

registerSuiteLifecycle(test);

import {
  appendLearnedPatternAi,
  crystallizeSkill,
  evolveReadyInstincts,
  findMatchingExistingSkill,
  findMatchingExistingSkillAi,
} from '../core/skill-crystallizer.mjs';

function writeSkill(rootDir, folderName, { name = folderName, description = 'Test skill description', body = '' } = {}) {
  const skillDir = path.join(rootDir, folderName);
  fs.mkdirSync(skillDir, { recursive: true });
  const md = [
    '---',
    `name: ${name}`,
    `description: ${description}`,
    '---',
    body || `# ${name}\n\n## Workflow\n1. Run verification.\n`,
  ].join('\n');
  fs.writeFileSync(path.join(skillDir, 'SKILL.md'), md, 'utf8');
  return path.join(skillDir, 'SKILL.md');
}

test('AUD-635: fallback custom-skill and non-ASCII skill names do not short-circuit semantic or AI matching', async () => {
  const skillsDir = makeTempDir('amr-aud635-skills-');
  writeSkill(skillsDir, 'custom-skill', {
    name: 'custom-skill',
    description: 'Generic fallback custom skill for miscellaneous user recipes.',
  });
  writeSkill(skillsDir, 'ru-helper', {
    name: 'Навык резервного копирования',
    description: 'Помощник для задач архивации и резервного копирования.',
  });
  writeSkill(skillsDir, 'sql-perf-auditor', {
    name: 'sql-perf-auditor',
    description: 'SQL query planner and composite index performance tuning for Postgres databases.',
  });

  // 1. Empty slug + semanticSlug must NOT exact-match custom-skill
  const emptySem = findMatchingExistingSkill('', [], skillsDir, { semanticSlug: 'sql-perf-auditor' });
  assert.equal(emptySem?.matchType, 'semantic');
  assert.equal(emptySem?.skill?.slug, 'sql-perf-auditor');

  // 2. Cyrillic slug + semanticSkills must NOT exact-match custom-skill or unrelated ru-helper
  const cyrSem = findMatchingExistingSkill('кириллица-запрос', [], skillsDir, {
    semanticSkills: [{ slug: 'sql-perf-auditor', score: 0.84, confident: true }],
  });
  assert.equal(cyrSem?.matchType, 'semantic');
  assert.equal(cyrSem?.skill?.slug, 'sql-perf-auditor');

  // 3. Default 'custom-skill' with semanticSlug defers exact match in favor of semantic hit
  const customWithSem = findMatchingExistingSkill('custom-skill', [], skillsDir, { semanticSlug: 'sql-perf-auditor' });
  assert.equal(customWithSem?.matchType, 'semantic');
  assert.equal(customWithSem?.skill?.slug, 'sql-perf-auditor');

  // 4. Explicit 'custom-skill' without semantic hints or AI discovery still exact-matches custom-skill
  const explicitCustom = findMatchingExistingSkill('custom-skill', [], skillsDir);
  assert.equal(explicitCustom?.matchType, 'exact');
  assert.equal(explicitCustom?.skill?.slug, 'custom-skill');

  // 5. Non-ASCII frontmatter name whose sanitizeSlug() falls back to 'custom-skill' must NOT match 'custom-skill' or other Cyrillic slugs
  const onlyRuDir = makeTempDir('amr-aud635-ru-only-');
  writeSkill(onlyRuDir, 'ru-helper', {
    name: 'Навык резервного копирования',
    description: 'Помощник резервного копирования.',
  });
  assert.equal(findMatchingExistingSkill('custom-skill', [], onlyRuDir), null);
  assert.equal(findMatchingExistingSkill('другой-навык', [], onlyRuDir), null);
  assert.equal(findMatchingExistingSkill('', [], onlyRuDir), null);

  // 6. findMatchingExistingSkillAi with default slug 'custom-skill' must invoke AI matching instead of short-circuiting
  let embedQueryCalls = 0;
  const mockEmbedBatch = async (texts) =>
    texts.map((t) => {
      const low = String(t || '').toLowerCase();
      if (low.includes('sql-perf-auditor') || low.includes('postgres')) return [0.96, 0.28, 0, 0];
      if (low.includes('custom-skill')) return [0, 0, 0.96, 0.28];
      return [0, 0, 0.28, 0.96];
    });
  const mockEmbedQuery = async () => {
    embedQueryCalls++;
    return [0.96, 0.28, 0, 0];
  };

  const aiMatch = await findMatchingExistingSkillAi('custom-skill', [], skillsDir, {
    aiQuery: 'Optimize slow SQL composite indexes',
    embedBatchFn: mockEmbedBatch,
    embedQueryFn: mockEmbedQuery,
    allowLlmFallback: false,
  });
  assert.ok(embedQueryCalls >= 1, 'findMatchingExistingSkillAi must invoke AI lookup when slug is default custom-skill');
  assert.equal(aiMatch?.matchType, 'semantic');
  assert.equal(aiMatch?.skill?.slug, 'sql-perf-auditor');

  // 7. appendLearnedPatternAi with default slug 'custom-skill' routes into AI-matched skill, not custom-skill
  const learnedRes = await appendLearnedPatternAi({
    slug: 'custom-skill',
    pattern: 'Add composite index before running heavy JOIN queries in Postgres',
    category: 'invariant',
    targetDir: skillsDir,
    aiOptions: {
      embedBatchFn: mockEmbedBatch,
      embedQueryFn: mockEmbedQuery,
      allowLlmFallback: false,
    },
  });
  assert.equal(learnedRes.ok, true);
  assert.equal(learnedRes.slug, 'sql-perf-auditor');
  assert.equal(learnedRes.action, 'merged');
  const customMdAfter = fs.readFileSync(path.join(skillsDir, 'custom-skill', 'SKILL.md'), 'utf8');
  assert.doesNotMatch(customMdAfter, /composite index/i);

  // 8. crystallizeSkill with empty slug + semanticSlug merges into semantic target, not custom-skill
  const crysSemRes = crystallizeSkill({
    slug: '',
    semanticSlug: 'sql-perf-auditor',
    invariants: ['Run EXPLAIN ANALYZE on slow queries before rewriting SQL'],
    targetDir: skillsDir,
  });
  assert.equal(crysSemRes.ok, true);
  assert.equal(crysSemRes.slug, 'sql-perf-auditor');
  assert.equal(crysSemRes.action, 'merged');
});

test('AUD-636: whole-token overlap prevents 2-char stopword substring hijack and excludes prose pattern from triggers', async () => {
  const skillsDir = makeTempDir('amr-aud636-skills-');
  const codemodMdPath = writeSkill(skillsDir, 'ast-codemod-refactor', {
    name: 'ast-codemod-refactor',
    description:
      'Deterministic multi-file AST and regex refactoring via scripts/run-codemod.mjs with snapshot backup and syntax rollback. Use when renaming symbols, migrating imports, or rewriting call signatures across 3+ files without looping edit_file.',
  });
  const originalCodemodMd = fs.readFileSync(codemodMdPath, 'utf8');

  // 1. 2-char stopwords ('in', 'on') must NOT substring-match inside 'renaming'/'migrating'/'imports'/'deterministic'
  const noMatch = findMatchingExistingSkill('postgres-backup', ['sql in postgres', 'query on disk'], skillsDir);
  assert.equal(noMatch, null);

  // 2. Single overlapping token inside a 4-token trigger (<50% of trigger tokens) must NOT match (not words.some)
  const weakOverlap = findMatchingExistingSkill(
    'wal-archive-tool',
    ['postgres wal archive snapshot', 'pgbasebackup cluster restore'],
    skillsDir
  );
  assert.equal(weakOverlap, null);

  // 3. crystallizeSkill creates the new skill instead of mutating ast-codemod-refactor
  const created = crystallizeSkill({
    slug: 'postgres-backup',
    triggers: ['sql in postgres', 'query on disk'],
    invariants: ['Verify pg_dump checksum before rotating archive'],
    targetDir: skillsDir,
  });
  assert.equal(created.ok, true);
  assert.equal(created.action, 'created');
  assert.equal(created.slug, 'postgres-backup');
  assert.equal(fs.readFileSync(codemodMdPath, 'utf8'), originalCodemodMd, 'Unrelated built-in skill must remain untouched');

  // 4. appendLearnedPatternAi with 1 trigger + prose pattern must NOT treat pattern as a 2nd overlap trigger
  const noAiMatchEmbed = async (texts) => texts.map(() => [0, 0, 0, 1]);
  const noAiQueryEmbed = async () => [1, 0, 0, 0];
  const learnedNew = await appendLearnedPatternAi({
    slug: 'new-sql-check',
    triggers: ['sql'],
    pattern: 'Always validate in production before deploying schema changes',
    category: 'invariant',
    targetDir: skillsDir,
    aiOptions: {
      allowLlmFallback: false,
      embedBatchFn: noAiMatchEmbed,
      embedQueryFn: noAiQueryEmbed,
    },
  });
  assert.equal(learnedNew.ok, true);
  assert.equal(learnedNew.action, 'created');
  assert.equal(learnedNew.slug, 'new-sql-check');
  assert.equal(fs.readFileSync(codemodMdPath, 'utf8'), originalCodemodMd, 'ast-codemod-refactor must not be hijacked by pattern prose');

  // 5. Genuine whole-token overlap (>=50% of trigger tokens across >=50% of triggers) still matches
  const trueOverlap = findMatchingExistingSkill(
    'bulk-symbol-tool',
    ['renaming symbols', 'migrating imports'],
    skillsDir
  );
  assert.equal(trueOverlap?.matchType, 'overlap');
  assert.equal(trueOverlap?.skill?.slug, 'ast-codemod-refactor');
});

test('AUD-637: evolveReadyInstincts propagates listInstincts failures and per-instinct promotion failures', () => {
  const wsDir = makeTempDir('amr-aud637-ws-');
  const skillsDir = makeTempDir('amr-aud637-skills-');

  // 1. Transient SQLite busy failure from hub.listInstincts propagates in both normal and dryRun modes
  const busyHub = {
    listInstincts: () => ({ ok: false, error: 'sqlite_busy', transient: true, items: [] }),
  };
  for (const dryRun of [false, true]) {
    const busyRes = evolveReadyInstincts({ workspaceRoot: wsDir, targetDir: skillsDir, dryRun, hub: busyHub });
    assert.equal(busyRes.ok, false);
    assert.equal(busyRes.error, 'sqlite_busy');
    assert.equal(busyRes.transient, true);
    assert.equal(busyRes.dryRun, dryRun);
    assert.equal(busyRes.candidatesCount, 0);
    assert.deepEqual(busyRes.promoted, []);
    assert.deepEqual(busyRes.failed, []);
  }

  // 2. Partial failure when markInstinctPromoted fails on 2nd instinct returns ok:false + failed array
  const instincts = [
    { id: 'inst-1', pattern: 'Keep atomic writes under lock', category: 'invariant', effectiveConfidence: 0.9, evidenceCount: 4, promotedSkill: '' },
    { id: 'inst-2', pattern: 'Check SQLite return status', category: 'invariant', effectiveConfidence: 0.85, evidenceCount: 3, promotedSkill: '' },
  ];
  const partialFailHub = {
    listInstincts: () => ({ ok: true, items: instincts }),
    getInstinctById: (id) => instincts.find((i) => i.id === id) || null,
    markInstinctPromoted: ({ id }) =>
      id === 'inst-2' ? { ok: false, error: 'sqlite_busy', transient: true } : { ok: true },
  };
  const partialRes = evolveReadyInstincts({
    workspaceRoot: wsDir,
    targetDir: skillsDir,
    skillSlug: 'partial-evolve-skill',
    hub: partialFailHub,
  });
  assert.equal(partialRes.ok, false);
  assert.equal(partialRes.error, 'sqlite_busy');
  assert.equal(partialRes.transient, true);
  assert.equal(partialRes.candidatesCount, 2);
  assert.equal(partialRes.promoted.length, 1);
  assert.equal(partialRes.promoted[0].instinctId, 'inst-1');
  assert.equal(partialRes.failed.length, 1);
  assert.equal(partialRes.failed[0].instinctId, 'inst-2');
  assert.equal(partialRes.failed[0].error, 'sqlite_busy');

  // 3. SKILL.md read failure (EISDIR) during promotion is captured in failed and sets ok:false
  const brokenSkillsDir = makeTempDir('amr-aud637-broken-');
  fs.mkdirSync(path.join(brokenSkillsDir, 'broken-evolve-skill', 'SKILL.md'), { recursive: true });
  const ioFailHub = {
    listInstincts: () => ({ ok: true, items: [instincts[0]] }),
    getInstinctById: () => instincts[0],
    markInstinctPromoted: () => ({ ok: true }),
  };
  const ioFailRes = evolveReadyInstincts({
    workspaceRoot: wsDir,
    targetDir: brokenSkillsDir,
    skillSlug: 'broken-evolve-skill',
    hub: ioFailHub,
  });
  assert.equal(ioFailRes.ok, false);
  assert.ok(ioFailRes.error);
  assert.equal(ioFailRes.promoted.length, 0);
  assert.equal(ioFailRes.failed.length, 1);
  assert.equal(ioFailRes.failed[0].instinctId, 'inst-1');

  // 4. Full success returns ok:true and empty failed array
  const okHub = {
    listInstincts: () => ({ ok: true, items: [instincts[0]] }),
    getInstinctById: () => instincts[0],
    markInstinctPromoted: () => ({ ok: true }),
  };
  const okRes = evolveReadyInstincts({
    workspaceRoot: wsDir,
    targetDir: skillsDir,
    skillSlug: 'ok-evolve-skill',
    hub: okHub,
  });
  assert.equal(okRes.ok, true);
  assert.equal(okRes.candidatesCount, 1);
  assert.equal(okRes.promoted.length, 1);
  assert.deepEqual(okRes.failed, []);
});
