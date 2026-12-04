import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  makeTempDir,
  registerSuiteLifecycle,
} from './helpers/router-test-env.mjs';
import * as skillCrystallizer from '../core/skill-crystallizer.mjs';
import { clearPitfalls, recordPitfall } from '../core/pitfall-ledger.mjs';

const {
  PLUGIN_ROOT,
  appendLearnedPattern,
  countLearnedPatterns,
  crystallizeSkill,
  distillPitfallsIntoSkills,
  distillPitfallsIntoSkillsAi,
  findMatchingExistingSkill,
  listCrystallizedSkills,
  mergeIntoRichSkillMd,
} = skillCrystallizer;

registerSuiteLifecycle(test);

test('AUD-638: buildSkillBundle and capsule merge normalize embedded newlines without dropping lines or truncating Verify', () => {
  const skillsDir = makeTempDir('amr-aud638-skills-');
  const multiInv = 'Keep lock active\nNever drop continuation line\r\nVerify atomic swap';
  const multiStep = 'Run migration\nCheck schema version\nConfirm zero drift';
  const multiTrigger = 'schema drift\nlock safety';
  const multiVerify = 'node --check core/app.mjs\n&& node --test tests/app.test.mjs';

  // 1. Initial capsule creation with multi-line inputs
  const first = crystallizeSkill({
    slug: 'multiline-capsule',
    triggers: [multiTrigger],
    invariants: [multiInv],
    recipeSteps: [multiStep],
    verifyCmd: multiVerify,
    targetDir: skillsDir,
  });
  assert.equal(first.ok, true);
  assert.equal(first.mode, 'capsule');

  const firstMd = fs.readFileSync(first.skillPath, 'utf8');
  assert.ok(firstMd.includes('## 4. Verify Command'), 'Verify Command section must remain present');
  assert.ok(
    firstMd.includes('`node --check core/app.mjs && node --test tests/app.test.mjs`'),
    `verifyCmd must be single-line inside backticks, got:\n${firstMd}`
  );

  // 2. Re-merge via appendLearnedPattern must preserve ALL continuation text from first write
  const second = appendLearnedPattern({
    slug: 'multiline-capsule',
    pattern: 'Second invariant\nwith newline tail',
    category: 'invariant',
    targetDir: skillsDir,
  });
  assert.equal(second.ok, true);
  assert.equal(second.action, 'merged');

  const mergedMd = fs.readFileSync(second.skillPath, 'utf8');
  assert.ok(mergedMd.includes('Never drop continuation line'), 'Re-merge must not drop line 2 of invariant');
  assert.ok(mergedMd.includes('Verify atomic swap'), 'Re-merge must not drop line 3 of invariant');
  assert.ok(mergedMd.includes('Check schema version'), 'Re-merge must not drop line 2 of recipe step');
  assert.ok(mergedMd.includes('Confirm zero drift'), 'Re-merge must not drop line 3 of recipe step');
  assert.ok(mergedMd.includes('lock safety'), 'Re-merge must not drop line 2 of trigger');
  assert.ok(mergedMd.includes('with newline tail'), 'Appended multi-line pattern must remain intact');
  assert.ok(mergedMd.includes('`node --check core/app.mjs && node --test tests/app.test.mjs`'), 'Re-merged verifyCmd must stay single-line');

  // 3. Pathological 90-line embedded newline input must NOT truncate ## 4. Verify Command
  const hugeNewlines = Array.from({ length: 90 }, (_, i) => `part${i + 1}`).join('\n');
  const hugeRes = crystallizeSkill({
    slug: 'huge-multiline-capsule',
    triggers: [hugeNewlines],
    invariants: [hugeNewlines],
    recipeSteps: [hugeNewlines, 'final step'],
    verifyCmd: 'node --test\ntests/ok.test.mjs',
    targetDir: skillsDir,
  });
  assert.equal(hugeRes.ok, true);
  assert.ok(hugeRes.linesCount <= 80, `SKILL.md must stay <= 80 lines, got ${hugeRes.linesCount}`);
  const hugeMd = fs.readFileSync(hugeRes.skillPath, 'utf8');
  assert.ok(hugeMd.includes('## 4. Verify Command'), 'Huge multi-line inputs must not slice off Verify Command');
  assert.ok(hugeMd.includes('`node --test tests/ok.test.mjs`'), 'Verify command must survive intact');
});

test('AUD-639: countLearnedPatterns and mergeIntoRichSkillMd ignore inline and fenced mentions of learned header', () => {
  const richDoc = [
    '---',
    'name: rich-authorial-guide',
    'description: Comprehensive authorial guide with markdown examples.',
    '---',
    '# Rich Authorial Guide',
    '',
    '## 1. Overview',
    'Auto-learning appends entries under `## Learned Patterns & Verified Recipes` at the bottom of the file.',
    'This important prose paragraph MUST survive intact.',
    '- Unrelated overview bullet A',
    '- Unrelated overview bullet B',
    '',
    '## 2. Example Output',
    '```markdown',
    '## Learned Patterns & Verified Recipes',
    '- **[Invariant]** Fake example inside backtick fence',
    '```',
    '',
    '~~~markdown',
    '## Learned Patterns & Verified Recipes',
    '- **[Recipe]** Fake example inside tilde fence',
    '~~~',
    '',
    '## 3. Verification',
    'Run `node --test` after edits.',
    '',
  ].join('\n');

  assert.equal(
    countLearnedPatterns(richDoc),
    0,
    'Inline and fenced mentions must not be counted as learned patterns'
  );

  const merged1 = mergeIntoRichSkillMd(richDoc, {
    invariants: ['Validate checksum before atomic replace'],
  });

  assert.ok(merged1.includes('This important prose paragraph MUST survive intact.'), 'Prose after inline mention must not be deleted');
  assert.ok(merged1.includes('- Unrelated overview bullet A'), 'Overview bullets must remain in Section 1');
  assert.ok(merged1.includes('- **[Invariant]** Fake example inside backtick fence'), 'Backtick fence example must remain untouched');
  assert.ok(merged1.includes('- **[Recipe]** Fake example inside tilde fence'), 'Tilde fence example must remain untouched');
  assert.ok(merged1.includes('## 3. Verification\nRun `node --test` after edits.'), 'Later sections must remain in place');
  assert.equal(countLearnedPatterns(merged1), 1, 'Exactly one real learned pattern should be counted');

  // Ensure the real section was appended at the end (after ## 3. Verification)
  const verIdx = merged1.indexOf('## 3. Verification');
  const realHeaderIdx = merged1.lastIndexOf('\n## Learned Patterns & Verified Recipes\n');
  assert.ok(realHeaderIdx > verIdx, 'Real learned section must be appended after Section 3');

  // Second merge must update the real learned section without touching earlier inline/fenced mentions
  const merged2 = mergeIntoRichSkillMd(merged1, {
    recipeSteps: ['Run full regression suite after schema update'],
  });
  assert.equal(countLearnedPatterns(merged2), 2, 'Second merge must accumulate into real learned section');
  assert.ok(merged2.includes('This important prose paragraph MUST survive intact.'));
  assert.ok(merged2.includes('- **[Invariant]** Fake example inside backtick fence'));
  assert.ok(merged2.includes('- **[Invariant]** Validate checksum before atomic replace'));
  assert.ok(merged2.includes('- **[Recipe]** Run full regression suite after schema update'));

  // Inline triple backticks on a single line must NOT open a fence and hide a real section below
  const inlineTripleDoc = [
    '# Inline Triple Backticks',
    'Use ```inline code``` safely.',
    '',
    '## Learned Patterns & Verified Recipes',
    '- **[Invariant]** Real pattern after inline triple backticks',
    '',
  ].join('\n');
  assert.equal(countLearnedPatterns(inlineTripleDoc), 1);
});

test('AUD-640: listCrystallizedSkills and findMatchingExistingSkill discover symlinked/junction skill directories', () => {
  const tmpRoot = makeTempDir('amr-aud640-');
  const realStore = path.join(tmpRoot, 'external-skills', 'linked-audit-skill');
  const wsDir = path.join(tmpRoot, 'workspace');
  const wsSkillsDir = path.join(wsDir, '.agents', 'skills');
  fs.mkdirSync(realStore, { recursive: true });
  fs.mkdirSync(wsSkillsDir, { recursive: true });

  fs.writeFileSync(
    path.join(realStore, 'SKILL.md'),
    [
      '---',
      'name: linked-audit-skill',
      'description: Linked skill stored via directory junction or symlink.',
      '---',
      '# Linked Audit Skill',
      '',
      '## Rules',
      '- Keep symlinked targets discoverable.',
      '',
    ].join('\n'),
    'utf8'
  );

  const linkType = process.platform === 'win32' ? 'junction' : 'dir';
  const linkedDir = path.join(wsSkillsDir, 'linked-audit-skill');
  fs.symlinkSync(realStore, linkedDir, linkType);

  // Also add a broken symlink/junction to ensure it is skipped gracefully
  const brokenTarget = path.join(tmpRoot, 'does-not-exist-target');
  fs.mkdirSync(brokenTarget, { recursive: true });
  const brokenLink = path.join(wsSkillsDir, 'broken-link-skill');
  fs.symlinkSync(brokenTarget, brokenLink, linkType);
  fs.rmSync(brokenTarget, { recursive: true, force: true });

  const listedCustom = listCrystallizedSkills(wsSkillsDir);
  assert.ok(
    listedCustom.some((s) => s.slug === 'linked-audit-skill'),
    'listCrystallizedSkills(customRoot) must include symlinked/junction skill dir'
  );
  assert.equal(
    listedCustom.some((s) => s.slug === 'broken-link-skill'),
    false,
    'Broken symlinked skill dir must be skipped cleanly'
  );

  const matched = findMatchingExistingSkill('linked-audit-skill', [], '', { workspaceRoot: wsDir });
  assert.ok(matched, 'findMatchingExistingSkill must resolve symlinked workspace skill');
  assert.equal(matched.matchType, 'exact');
  assert.equal(matched.skill.slug, 'linked-audit-skill');

  // Merging via crystallizeSkill with workspaceRoot must update the symlinked skill in place
  const merged = crystallizeSkill({
    slug: 'linked-audit-skill',
    invariants: ['Symlinked skills merge in place without duplicating'],
    workspaceRoot: wsDir,
  });
  assert.equal(merged.ok, true);
  assert.equal(merged.action, 'merged');
  assert.equal(path.resolve(merged.skillPath), path.resolve(linkedDir, 'SKILL.md'));
  const updatedReal = fs.readFileSync(path.join(realStore, 'SKILL.md'), 'utf8');
  assert.ok(updatedReal.includes('Symlinked skills merge in place without duplicating'));
});

test('AUD-642: crystallizeSkill writes extended-recipes.md before SKILL.md so overflow write failure preserves existing SKILL.md', () => {
  const skillsDir = makeTempDir('amr-aud642-skills-');
  const slug = 'overflow-order-skill';

  const initial = crystallizeSkill({
    slug,
    triggers: ['overflow order'],
    invariants: ['ORIGINAL_INTACT_INVARIANT_MUST_SURVIVE'],
    recipeSteps: ['Initial safe step 1', 'Initial safe step 2'],
    verifyCmd: 'node --test',
    targetDir: skillsDir,
  });
  assert.equal(initial.ok, true);
  const originalContent = fs.readFileSync(initial.skillPath, 'utf8');

  // Block references/ creation by placing a regular file at `references` so reading extended-recipes.md
  // sees ENOENT (does not exist), while writing references/extended-recipes.md fails with EEXIST/ENOTDIR
  const refsAsFile = path.join(skillsDir, slug, 'references');
  fs.writeFileSync(refsAsFile, 'blocking-file', 'utf8');

  const manySteps = Array.from(
    { length: 85 },
    (_, i) => `Verify distinct pipeline stage alpha${i + 100} beta${i + 200} gamma${i + 300}`
  );
  let threw = false;
  let res = null;
  try {
    res = crystallizeSkill({
      slug,
      recipeSteps: manySteps,
      targetDir: skillsDir,
    });
  } catch {
    threw = true;
  }

  assert.ok(threw || (res && res.ok === false), 'Overflow write into blocked extended-recipes.md must fail');

  const afterContent = fs.readFileSync(initial.skillPath, 'utf8');
  assert.equal(
    afterContent,
    originalContent,
    'Existing SKILL.md must remain 100% untouched when writing references/extended-recipes.md fails'
  );
  assert.ok(afterContent.includes('ORIGINAL_INTACT_INVARIANT_MUST_SURVIVE'));
  assert.equal(
    afterContent.includes('references/extended-recipes.md'),
    false,
    'SKILL.md must not contain a dangling overflow link after overflow write failure'
  );
});

test('AUD-641: Windows path equality and prefix checks are case-insensitive', () => {
  assert.equal(
    typeof skillCrystallizer.isSameResolvedPath,
    'function',
    'isSameResolvedPath helper must be exported for deterministic path comparison'
  );
  assert.equal(
    typeof skillCrystallizer.isPathEqualOrInsideDir,
    'function',
    'isPathEqualOrInsideDir helper must be exported for deterministic prefix comparison'
  );

  // Win32 drive-letter & case insensitivity
  assert.equal(
    skillCrystallizer.isSameResolvedPath('C:\\Users\\Dev\\skills', 'c:\\users\\dev\\skills', 'win32'),
    true
  );
  assert.equal(
    skillCrystallizer.isPathEqualOrInsideDir(
      'c:\\Users\\Dev\\plugin\\skills\\model-router',
      'C:\\Users\\Dev\\plugin\\skills',
      'win32'
    ),
    true
  );
  assert.equal(
    skillCrystallizer.isPathEqualOrInsideDir(
      'c:\\Users\\Dev\\plugin\\skills-extra\\model-router',
      'C:\\Users\\Dev\\plugin\\skills',
      'win32'
    ),
    false,
    'Sibling directory sharing string prefix must not match'
  );

  // Posix remains case-sensitive
  assert.equal(
    skillCrystallizer.isSameResolvedPath('/tmp/Skills', '/tmp/skills', 'linux'),
    false
  );
  assert.equal(
    skillCrystallizer.isPathEqualOrInsideDir('/tmp/Skills/demo', '/tmp/skills', 'linux'),
    false
  );

  // Integration check on Windows: toggled drive-letter case workspaceRoot does not crash or duplicate
  if (process.platform === 'win32' && /^[A-Za-z]:/.test(PLUGIN_ROOT)) {
    const toggledDrive = PLUGIN_ROOT[0] === PLUGIN_ROOT[0].toLowerCase()
      ? PLUGIN_ROOT[0].toUpperCase()
      : PLUGIN_ROOT[0].toLowerCase();
    const toggledRoot = `${toggledDrive}${PLUGIN_ROOT.slice(1)}`;
    const listA = listCrystallizedSkills('', { workspaceRoot: PLUGIN_ROOT });
    const listB = listCrystallizedSkills('', { workspaceRoot: toggledRoot });
    assert.deepEqual(
      listB.map((s) => s.slug).sort(),
      listA.map((s) => s.slug).sort(),
      'Toggled Windows drive-letter case must produce identical skill listing'
    );
  }
});

test('AUD-644: crystallizeSkill rejects unsafe scriptName values (., .., /, NUL, traversal) before touching disk', () => {
  const skillsDir = makeTempDir('amr-aud644-skills-');
  const unsafeNames = ['..', '.', '/', '\\', 'sub/..', '../escape.mjs', 'bad\0name.mjs', 'foo:ads.mjs', '   '];

  for (let i = 0; i < unsafeNames.length; i++) {
    const badName = unsafeNames[i];
    const slug = `unsafe-script-${i}`;
    const skillDir = path.join(skillsDir, slug);

    const res = crystallizeSkill({
      slug,
      invariants: ['Should not write on invalid scriptName'],
      scriptName: badName,
      scriptContent: 'console.log("pwned");\n',
      targetDir: skillsDir,
    });

    assert.equal(res.ok, false, `scriptName=${JSON.stringify(badName)} must be rejected`);
    assert.equal(res.action, 'error');
    assert.equal(
      fs.existsSync(path.join(skillDir, 'scripts')),
      false,
      `scripts/ dir must not be created for invalid scriptName=${JSON.stringify(badName)}`
    );
    assert.equal(
      fs.existsSync(`${skillDir}.lock`),
      false,
      `No stray parent lock file may be created for scriptName=${JSON.stringify(badName)}`
    );
    assert.equal(
      fs.existsSync(path.join(skillDir, 'SKILL.md')),
      false,
      `SKILL.md must not be written when scriptName=${JSON.stringify(badName)} is invalid`
    );
  }

  // Valid scriptName still succeeds and stays inside scripts/
  const goodRes = crystallizeSkill({
    slug: 'safe-script-ok',
    invariants: ['Safe script writes cleanly'],
    scriptName: 'verify-check.mjs',
    scriptContent: 'console.log("ok");\n',
    targetDir: skillsDir,
  });
  assert.equal(goodRes.ok, true);
  assert.equal(
    fs.readFileSync(path.join(skillsDir, 'safe-script-ok', 'scripts', 'verify-check.mjs'), 'utf8'),
    'console.log("ok");\n'
  );
});

test('AUD-643: distillPitfallsIntoSkills* propagates crystallizeSkill failures as ok:false and guards resolvedSkillsMap prototype lookup', async () => {
  const wsDir = makeTempDir('amr-aud643-ws-');
  const skillsDir = makeTempDir('amr-aud643-skills-');
  const cacheDir = makeTempDir('amr-aud643-cache-');
  const prevCache = process.env.TUNNEL_CACHE_DIR;
  process.env.TUNNEL_CACHE_DIR = cacheDir;

  try {
    clearPitfalls(wsDir);
    recordPitfall({
      type: 'test_failure',
      fileName: 'toString',
      summary: 'Avoid prototype key lookup collision on toString',
      workspaceRoot: wsDir,
    });
    recordPitfall({
      type: 'test_failure',
      fileName: 'constructor',
      summary: 'Avoid prototype key lookup collision on constructor',
      workspaceRoot: wsDir,
    });
    recordPitfall({
      type: 'test_failure',
      fileName: 'push',
      summary: 'Avoid prototype key lookup collision on array push',
      workspaceRoot: wsDir,
    });

    // 1. Prototype lookup guard with plain object and array resolvedSkillsMap
    const protoObjRes = distillPitfallsIntoSkills({
      workspaceRoot: wsDir,
      targetDir: skillsDir,
      dryRun: true,
      resolvedSkillsMap: {},
    });
    assert.equal(protoObjRes.ok, true);
    assert.ok(protoObjRes.evolvedSkills.length > 0);
    for (const s of protoObjRes.evolvedSkills) {
      assert.equal(
        s.slug,
        'project-guardrails',
        `Expected fallback project-guardrails instead of prototype garbage slug, got ${s.slug}`
      );
    }

    const protoArrRes = distillPitfallsIntoSkills({
      workspaceRoot: wsDir,
      targetDir: skillsDir,
      dryRun: true,
      resolvedSkillsMap: [],
    });
    assert.equal(protoArrRes.ok, true);
    for (const s of protoArrRes.evolvedSkills) {
      assert.equal(
        s.slug,
        'project-guardrails',
        `Array resolvedSkillsMap must not resolve inherited push/toString, got ${s.slug}`
      );
    }

    // 2. Non-string own property in resolvedSkillsMap must also be ignored
    const nonStringOwnRes = distillPitfallsIntoSkills({
      workspaceRoot: wsDir,
      targetDir: skillsDir,
      dryRun: true,
      resolvedSkillsMap: { toString: () => 'bad', constructor: 42 },
    });
    assert.equal(nonStringOwnRes.ok, true);
    for (const s of nonStringOwnRes.evolvedSkills) {
      assert.equal(s.slug, 'project-guardrails');
    }

    // 3. I/O read failure in crystallizeSkill must propagate ok:false in BOTH sync and async distillers
    const brokenSkillMdAsDir = path.join(skillsDir, 'project-guardrails', 'SKILL.md');
    fs.mkdirSync(brokenSkillMdAsDir, { recursive: true });

    const syncFail = distillPitfallsIntoSkills({
      workspaceRoot: wsDir,
      targetDir: skillsDir,
      dryRun: false,
    });
    assert.equal(syncFail.ok, false, 'distillPitfallsIntoSkills must return ok:false when a skill update fails');
    assert.ok(typeof syncFail.error === 'string' && syncFail.error.length > 0, 'Failure must include error summary');
    assert.ok(syncFail.evolvedSkills.some((s) => s && s.ok === false));

    const aiFail = await distillPitfallsIntoSkillsAi({
      workspaceRoot: wsDir,
      targetDir: skillsDir,
      dryRun: false,
      aiOptions: { allowLlmFallback: false, embedQueryFn: async () => null },
    });
    assert.equal(aiFail.ok, false, 'distillPitfallsIntoSkillsAi must return ok:false when a skill update fails');
    assert.ok(typeof aiFail.error === 'string' && aiFail.error.length > 0, 'Async failure must include error summary');
    assert.ok(aiFail.evolvedSkills.some((s) => s && s.ok === false));
  } finally {
    clearPitfalls(wsDir);
    if (prevCache === undefined) {
      delete process.env.TUNNEL_CACHE_DIR;
    } else {
      process.env.TUNNEL_CACHE_DIR = prevCache;
    }
  }
});
