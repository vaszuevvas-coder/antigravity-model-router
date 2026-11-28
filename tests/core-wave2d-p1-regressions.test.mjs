import { makeTempDir, registerSuiteLifecycle } from './helpers/router-test-env.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { runSemanticMutationGuard } from '../core/cpu-mutation-guard.mjs';
import { checkAndRecordRead } from '../core/read-dedup.mjs';
import { detectSwarmExecutionRole, parseSwarmStatsFromTranscriptLines } from '../core/swarm-controller.mjs';
import { readOpenSpecDelta, upsertOpenSpecDelta } from '../core/reusable-blocks-specs.mjs';
import { crystallizeSkill, findMatchingExistingSkill } from '../core/skill-crystallizer.mjs';
import { parseShortcutCommentBody, scanShortcutDebt } from '../core/shortcut-debt-ledger.mjs';

registerSuiteLifecycle(test);

test('AUD-317, AUD-316, AUD-314: cpu-mutation-guard prioritizes code/package.json over 1500 support files, rejects bad explicitTestPath, and blocks sandbox recursion', () => {
  const wsDir = makeTempDir('amr-mut-317-');
  fs.writeFileSync(path.join(wsDir, 'package.json'), JSON.stringify({ type: 'module' }), 'utf8');
  const docsDir = path.join(wsDir, 'docs');
  fs.mkdirSync(docsDir, { recursive: true });
  for (let i = 0; i < 1600; i++) {
    fs.writeFileSync(path.join(docsDir, `note-${String(i).padStart(4, '0')}.txt`), `doc ${i}\n`, 'utf8');
  }
  const srcDir = path.join(wsDir, 'zzz-src');
  fs.mkdirSync(srcDir, { recursive: true });
  fs.writeFileSync(path.join(srcDir, 'helper.mjs'), 'export function addOne(x) { return x + 1; }\n', 'utf8');
  fs.writeFileSync(
    path.join(srcDir, 'calc.mjs'),
    "import { addOne } from './helper.mjs';\nexport function calc(x) { return x >= 1 ? addOne(x) : 0; }\n",
    'utf8'
  );
  const testsDir = path.join(wsDir, 'tests');
  fs.mkdirSync(testsDir, { recursive: true });
  fs.writeFileSync(
    path.join(testsDir, 'calc.test.mjs'),
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { calc } from '../zzz-src/calc.mjs';\ntest('calc', () => { assert.equal(calc(1), 2); assert.equal(calc(0), 0); });\n",
    'utf8'
  );

  // AUD-314: inside AMR_MUTATION_SANDBOX=1, guard skips immediately
  const prevSandbox = process.env.AMR_MUTATION_SANDBOX;
  process.env.AMR_MUTATION_SANDBOX = '1';
  try {
    const skipped = runSemanticMutationGuard({ workspaceRoot: wsDir, filePath: 'zzz-src/calc.mjs' });
    assert.equal(skipped.ok, false);
    assert.equal(skipped.skippedInSandbox, true);
  } finally {
    if (prevSandbox === undefined) delete process.env.AMR_MUTATION_SANDBOX;
    else process.env.AMR_MUTATION_SANDBOX = prevSandbox;
  }

  // AUD-316: missing explicit testFilePath must NOT fall back to tests/calc.test.mjs
  const badExplicit = runSemanticMutationGuard({
    workspaceRoot: wsDir,
    filePath: 'zzz-src/calc.mjs',
    testFilePath: 'tests/nonexistent.test.mjs',
  });
  assert.equal(badExplicit.ok, false);
  assert.match(badExplicit.error, /тест|matching test/i);

  // AUD-317: code + package.json must still be copied even with 1600 support files ahead in BFS
  const okRes = runSemanticMutationGuard({
    workspaceRoot: wsDir,
    filePath: 'zzz-src/calc.mjs',
    maxMutants: 1,
    timeoutMs: 10000,
  });
  assert.equal(okRes.ok, true, okRes.error);
  assert.equal(okRes.killed, 1);
});

test('AUD-331: read-dedup handles out-of-bounds and fractional startLine without crashing in both paths', () => {
  const wsDir = makeTempDir('amr-dedup-331-');
  const fPath = path.join(wsDir, 'short.mjs');
  fs.writeFileSync(fPath, 'const a = 1;\nconst b = 2;\n', 'utf8');

  // Fractional startLine within range
  const fracRes = checkAndRecordRead({
    filePath: fPath,
    startLine: 1.7,
    endLine: 2.9,
    conversationId: 'conv-331',
    stepIdx: 1,
  });
  assert.equal(fracRes.allow, true);

  // Out-of-bounds on meta fast-path (after previous read populated entry)
  const oobFast = checkAndRecordRead({
    filePath: fPath,
    startLine: 999,
    endLine: 1050,
    conversationId: 'conv-331',
    stepIdx: 2,
  });
  assert.equal(oobFast.allow, true);
  assert.equal(oobFast.duplicate, false);

  // Out-of-bounds on cold full-read path
  const oobCold = checkAndRecordRead({
    filePath: fPath,
    startLine: 500,
    endLine: 600,
    conversationId: 'conv-331-cold',
    stepIdx: 1,
  });
  assert.equal(oobCold.allow, true);
  assert.equal(oobCold.duplicate, false);
});

test('AUD-346, AUD-345, AUD-347: swarm-controller bounds readSync, skips SYSTEM_SDK, and unwraps quoted tool args', () => {
  const tmpDir = makeTempDir('amr-swarm-345-');
  const trPath = path.join(tmpDir, 'transcript.jsonl');
  const lines = [
    JSON.stringify({
      type: 'SYSTEM_MESSAGE',
      source: 'SYSTEM_SDK',
      content: 'Rules quoting <swarm_worker> should never mark coordinator as worker.',
    }),
    JSON.stringify({
      type: 'ASSISTANT',
      tool_calls: [
        { name: 'swarm', args: { action: '"title"', title: '"Release Wave 2D"' } },
        { name: 'swarm', args: { action: '"add"', name: '"author"', n: '"2"', model: '"gemini-4-hydrogen-medium"', workspace: '"share"' } },
        { name: 'swarm', args: { action: '"model"', name: '"author-1"', model: '"gemini-4-neon-high"' } },
        { name: 'swarm', args: { action: '"channel"', op: '"create"', channel: '"dev-sync"' } },
      ],
    }),
  ];
  fs.writeFileSync(trPath, lines.join('\n') + '\n', 'utf8');

  const roleRes = detectSwarmExecutionRole({
    conversationId: 'conv-345-coord',
    workspaceRoot: tmpDir,
    transcriptPath: trPath,
  });
  assert.equal(roleRes.role, 'coordinator');

  const stats = parseSwarmStatsFromTranscriptLines(lines);
  assert.equal(stats.active, true);
  assert.equal(stats.title, 'Release Wave 2D');
  assert.equal(stats.totalSpawned, 2);
  assert.equal(stats.authors, 2);
  assert.equal(stats.modelSwitches, 1);
  assert.equal(stats.channelsCount, 1);
});

test('AUD-335 & AUD-336: reusable-blocks-specs atomically writes OpenSpec deltas and rejects corrupt metadata safely', () => {
  const wsDir = makeTempDir('amr-spec-335-');
  const cacheDir = makeTempDir('amr-spec-cache-');
  const up = upsertOpenSpecDelta({
    workspaceRoot: wsDir,
    cacheDir,
    slug: 'delta-auth',
    title: 'Auth Delta',
    phase: 'propose',
    content: '# Auth Spec\n- Guard tokens\n',
  });
  assert.equal(up.ok, true);
  const okRead = readOpenSpecDelta({ workspaceRoot: wsDir, cacheDir, slug: 'delta-auth' });
  assert.equal(okRead.ok, true);
  assert.equal(okRead.spec.slug, 'delta-auth');

  // Corrupt metadata JSON must return ok:false error instead of ok:true with spec:null
  const metaPath = up.mdPath.replace(/\.md$/, '.meta.json');
  fs.writeFileSync(metaPath, '{broken json', 'utf8');
  const corruptRead = readOpenSpecDelta({ workspaceRoot: wsDir, cacheDir, slug: 'delta-auth' });
  assert.equal(corruptRead.ok, false);
  assert.equal(corruptRead.error, 'corrupt_spec_meta');
});

test('AUD-430, AUD-432, AUD-431: skill-crystallizer preserves overflow recipes, normalizes slugs, and locks read-modify-write', () => {
  const skillsDir = makeTempDir('amr-crys-430-');
  // Create >80-line capsule so overflow moves to references/extended-recipes.md
  const manyInvs = Array.from({ length: 30 }, (_, i) => `Invariant rule alpha-${i}: validate token boundary ${i} strictly`);
  const manySteps = Array.from({ length: 55 }, (_, i) => `Step operation beta-${i}: execute check ${i} before proceeding`);
  const first = crystallizeSkill({
    slug: 'overflow-capsule',
    description: 'Capsule with many steps',
    triggers: ['overflow check'],
    invariants: manyInvs,
    recipeSteps: manySteps,
    targetDir: skillsDir,
    forceCapsule: true,
  });
  assert.equal(first.ok, true);
  const extPath = path.join(skillsDir, 'overflow-capsule', 'references', 'extended-recipes.md');
  assert.equal(fs.existsSync(extPath), true);

  // Second merge must preserve all prior overflowed invariants/steps and NOT ingest the overflow link as a step
  const second = crystallizeSkill({
    slug: 'overflow-capsule',
    triggers: ['overflow check'],
    invariants: ['Invariant rule gamma-final: keep boundary intact'],
    recipeSteps: ['Step operation gamma-final: run verify'],
    targetDir: skillsDir,
    forceCapsule: true,
  });
  assert.equal(second.ok, true);
  const extAfter = fs.readFileSync(extPath, 'utf8');
  assert.match(extAfter, /Step operation beta-54/);
  assert.match(extAfter, /Step operation gamma-final/);
  assert.doesNotMatch(extAfter, /Extended invariants & full recipe:/);

  // AUD-432: non-kebab folder name with underscore/mixed case matches normalized slug & semanticSlug
  const underscoreDir = path.join(skillsDir, 'My_Custom_Skill');
  fs.mkdirSync(underscoreDir, { recursive: true });
  fs.writeFileSync(
    path.join(underscoreDir, 'SKILL.md'),
    '---\nname: my-custom-skill\ndescription: Custom skill\n---\n# Rich content\n',
    'utf8'
  );
  const exactMatch = findMatchingExistingSkill('my-custom-skill', [], skillsDir);
  assert.equal(exactMatch?.matchType, 'exact');
  assert.equal(exactMatch?.skill?.slug, 'My_Custom_Skill');

  const semMatch = findMatchingExistingSkill('unrelated', [], skillsDir, { semanticSlug: 'my-custom-skill' });
  assert.equal(semMatch?.matchType, 'semantic');
  assert.equal(semMatch?.skill?.slug, 'My_Custom_Skill');

  // AUD-431: rich skill append under lock preserves rich sections
  const richAppend = crystallizeSkill({
    slug: 'my-custom-skill',
    triggers: ['custom trigger'],
    invariants: ['Preserve authorial content'],
    recipeSteps: ['Run custom check'],
    targetDir: skillsDir,
  });
  assert.equal(richAppend.ok, true);
  assert.equal(richAppend.mode, 'rich_append');
  const richContent = fs.readFileSync(path.join(underscoreDir, 'SKILL.md'), 'utf8');
  assert.match(richContent, /# Rich content/);
  assert.match(richContent, /Preserve authorial content/);
});

test('AUD-427 & AUD-426: shortcut-debt-ledger detects Cyrillic triggers and enforces .agentignore via checkFileSecurity', () => {
  const r1 = parseShortcutCommentBody('временный кэш, заменить на SQLite');
  assert.equal(r1.hasTrigger, true);
  const r2 = parseShortcutCommentBody('линейный обход, когда элементов станет много');
  assert.equal(r2.hasTrigger, true);
  const r3 = parseShortcutCommentBody('вручную; использовать AST');
  assert.equal(r3.hasTrigger, true);

  const wsDir = makeTempDir('amr-debt-426-');
  fs.writeFileSync(path.join(wsDir, '.agentignore'), 'ignored_dir/\n*.secret.js\n', 'utf8');
  fs.mkdirSync(path.join(wsDir, 'ignored_dir'), { recursive: true });
  fs.writeFileSync(path.join(wsDir, 'ignored_dir', 'skip.js'), '// shortcut: limit 10, expand later\n', 'utf8');
  fs.writeFileSync(path.join(wsDir, 'app.secret.js'), '// shortcut: limit 10, expand later\n', 'utf8');
  fs.writeFileSync(path.join(wsDir, 'visible.js'), '// shortcut: cap 50, заменить на индекс\n', 'utf8');

  const scan = scanShortcutDebt(wsDir);
  assert.equal(scan.ok, true);
  assert.equal(scan.totalMarkers, 1);
  assert.equal(scan.items[0].file, 'visible.js');
  assert.equal(scan.noTriggerCount, 0);
});
