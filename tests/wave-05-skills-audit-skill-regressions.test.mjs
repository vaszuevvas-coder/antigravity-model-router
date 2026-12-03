import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { makeTempDir, registerSuiteLifecycle } from './helpers/router-test-env.mjs';
import { auditSkill, parseYamlFrontmatter } from '../skills/skill-architect/scripts/audit-skill.mjs';

registerSuiteLifecycle(test);

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const AUDIT_SKILL_SCRIPT = path.join(REPO_ROOT, 'skills', 'skill-architect', 'scripts', 'audit-skill.mjs');

function writeSkillMd(skillDir, { name, descriptionLines, extraFrontmatter = [], bodyLines = [] }) {
  fs.mkdirSync(skillDir, { recursive: true });
  const content = [
    '---',
    `name: ${name}`,
    ...descriptionLines,
    ...extraFrontmatter,
    '---',
    `# ${name}`,
    '- Use deterministic verification checks because assumptions drift.',
    'Run `node --test` to verify changes.',
    ...bodyLines,
    '',
  ].join('\n');
  fs.writeFileSync(path.join(skillDir, 'SKILL.md'), content, 'utf8');
  return content;
}

test('AUD-247: parseYamlFrontmatter decodes JSON/single-quoted strings, preserves unmatched quotes, and supports + block and multiline plain scalars', () => {
  const tmpDir = makeTempDir('wave05-aud247-');
  try {
    // 1) JSON-escaped string matching core/skill-crystallizer.mjs JSON.stringify output
    const expectedEscaped = 'Handles "auth": C:\\logs\\app.log — use when debugging auth issues.';
    const jsonEscapedFm = [
      '---',
      'name: json-escaped-skill',
      `description: ${JSON.stringify(expectedEscaped)}`,
      '---',
      '# Body',
    ].join('\n');
    const parsedJson = parseYamlFrontmatter(jsonEscapedFm);
    assert.equal(parsedJson.description, expectedEscaped);

    // 2) Single-quoted YAML string with escaped single quotes
    const singleQuotedFm = [
      '---',
      'name: single-quoted-skill',
      "description: 'Don''t strip \"auth\" quotes — use when auditing auth logs.'",
      '---',
      '# Body',
    ].join('\n');
    const parsedSingle = parseYamlFrontmatter(singleQuotedFm);
    assert.equal(parsedSingle.description, 'Don\'t strip "auth" quotes — use when auditing auth logs.');

    // 3) Unquoted YAML values with unmatched trailing or leading quotes must stay intact
    const trailingQuoteFm = [
      '---',
      'name: trailing-quote-skill',
      'description: Use when auditing "SKILL.md"',
      '---',
      '# Body',
    ].join('\n');
    assert.equal(parseYamlFrontmatter(trailingQuoteFm).description, 'Use when auditing "SKILL.md"');

    const leadingQuoteFm = [
      '---',
      'name: leading-quote-skill',
      'description: "SKILL.md" linter — use when checking skill bundles',
      '---',
      '# Body',
    ].join('\n');
    assert.equal(
      parseYamlFrontmatter(leadingQuoteFm).description,
      '"SKILL.md" linter — use when checking skill bundles'
    );

    // 4) Block scalars with + keep-chomping (>+ and |+)
    const keepChompFm = [
      '---',
      'name: keep-chomp-skill',
      'description: >+',
      '  Use when auditing SKILL.md bundles',
      '  with keep-chomping folded scalars.',
      'compatibility: |+',
      '  Node.js >= 20',
      '  Windows / POSIX',
      '---',
      '# Body',
    ].join('\n');
    const parsedKeep = parseYamlFrontmatter(keepChompFm);
    assert.equal(parsedKeep.description, 'Use when auditing SKILL.md bundles with keep-chomping folded scalars.');
    assert.equal(parsedKeep.compatibility, 'Node.js >= 20\nWindows / POSIX');

    // 5) Multiline plain scalars on known scalar keys (next-line and same-line continuation)
    const multilinePlainFm = [
      '---',
      'name: multiline-plain-skill',
      'description:',
      '  Use when auditing "SKILL.md" files',
      '  across workspace repositories.',
      'compatibility:',
      '  Node.js 20+',
      '  ESM runtime',
      '---',
      '# Body',
    ].join('\n');
    const parsedMultiline = parseYamlFrontmatter(multilinePlainFm);
    assert.equal(parsedMultiline.description, 'Use when auditing "SKILL.md" files across workspace repositories.');
    assert.equal(parsedMultiline.compatibility, 'Node.js 20+ ESM runtime');

    const sameLineContinuationFm = [
      '---',
      'name: same-line-cont-skill',
      'description: Use when auditing SKILL.md',
      '  across workspace repositories.',
      '---',
      '# Body',
    ].join('\n');
    assert.equal(
      parseYamlFrontmatter(sameLineContinuationFm).description,
      'Use when auditing SKILL.md across workspace repositories.'
    );

    // Nested mapping keys / YAML lists under empty scalar keys must not be swallowed
    const nestedKeyFm = [
      '---',
      'name: nested-key-skill',
      'compatibility:',
      '  node: ">=20"',
      'description:',
      '  - item-one',
      '---',
      '# Body',
    ].join('\n');
    const parsedNested = parseYamlFrontmatter(nestedKeyFm);
    assert.equal(parsedNested.compatibility, '');
    assert.equal(parsedNested.description, '');

    // 6) End-to-end auditSkill passes with multiline plain scalar and >+ without false FM_GENERIC_DESC
    const skillKeepDir = path.join(tmpDir, 'keep-chomp-skill');
    writeSkillMd(skillKeepDir, {
      name: 'keep-chomp-skill',
      descriptionLines: [
        'description: >+',
        '  Deterministic validator for keep-chomping skill bundles.',
        '  Use when auditing YAML frontmatter in SKILL.md.',
      ],
    });
    const keepAudit = auditSkill(skillKeepDir, { skillsRoot: tmpDir });
    assert.equal(keepAudit.ok, true);
    assert.equal(keepAudit.findings.some((f) => f.id === 'FM_GENERIC_DESC' || f.id === 'FM_MISSING'), false);

    const skillPlainDir = path.join(tmpDir, 'multiline-plain-skill');
    writeSkillMd(skillPlainDir, {
      name: 'multiline-plain-skill',
      descriptionLines: [
        'description:',
        '  Deterministic validator for multiline plain scalar bundles.',
        '  Use when auditing YAML frontmatter in SKILL.md.',
      ],
    });
    const plainAudit = auditSkill(skillPlainDir, { skillsRoot: tmpDir });
    assert.equal(plainAudit.ok, true);
    assert.equal(plainAudit.findings.some((f) => f.id === 'FM_GENERIC_DESC' || f.id === 'FM_MISSING'), false);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('AUD-248: loadEvalPrompts prioritizes skill-local relative evalFile over CWD, never joins missing absolute paths onto skillDir, and validates JSON root/entries', () => {
  const tmpDir = makeTempDir('wave05-aud248-');
  try {
    const skillsRoot = path.join(tmpDir, 'skills');
    const skillDir = path.join(skillsRoot, 'quantum-flux-auditor');
    writeSkillMd(skillDir, {
      name: 'quantum-flux-auditor',
      descriptionLines: [
        'description: Deterministic quantum flux telemetry calibrator. Use when calibrating quantum flux sensors.',
      ],
    });

    // 1) Skill-local relative evalFile must take precedence over an identically named file in CWD
    // In-process check using repo-root existing 'package.json' name without calling process.chdir()
    fs.writeFileSync(
      path.join(skillDir, 'package.json'),
      JSON.stringify({
        positive: ['calibrate quantum flux sensors'],
        negative: ['bake sourdough pizza dough'],
      }),
      'utf8'
    );
    const localWinsInProcess = auditSkill(skillDir, { skillsRoot, evalFile: 'package.json' });
    assert.equal(localWinsInProcess.ok, true);
    assert.equal(localWinsInProcess.triggerEval.syntheticProbesUsed, false);
    assert.equal(localWinsInProcess.triggerEval.recall, 1);

    // Subprocess CLI check with fake CWD containing a shadowed evals/evals.json (broken JSON)
    const fakeCwd = path.join(tmpDir, 'fake-cwd');
    fs.mkdirSync(path.join(fakeCwd, 'evals'), { recursive: true });
    fs.writeFileSync(path.join(fakeCwd, 'evals', 'evals.json'), '{not-valid-json', 'utf8');
    fs.mkdirSync(path.join(skillDir, 'evals'), { recursive: true });
    fs.writeFileSync(
      path.join(skillDir, 'evals', 'evals.json'),
      JSON.stringify({
        positive: ['calibrate quantum flux telemetry'],
        negative: ['plan summer vacation flights'],
      }),
      'utf8'
    );
    const cliStdout = execFileSync(
      process.execPath,
      [AUDIT_SKILL_SCRIPT, skillDir, '--skills-root', skillsRoot, '--eval', 'evals/evals.json', '--json'],
      { cwd: fakeCwd, encoding: 'utf8' }
    );
    const cliParsed = JSON.parse(cliStdout);
    assert.equal(cliParsed.ok, true);
    assert.equal(cliParsed.triggerEval.syntheticProbesUsed, false);
    assert.equal(cliParsed.findings.some((f) => f.id === 'EVAL_FILE_INVALID'), false);

    // 2) Missing absolute evalFile must NOT fall through to join(skillDir, explicitEvalFile)
    const decoyDir = path.join(skillDir, 'nonexistent-abs-eval-dir');
    fs.mkdirSync(decoyDir, { recursive: true });
    fs.writeFileSync(
      path.join(decoyDir, 'missing.json'),
      JSON.stringify({ positive: ['calibrate quantum flux'], negative: ['pizza'] }),
      'utf8'
    );
    const missingAbsAudit = auditSkill(skillDir, {
      skillsRoot,
      evalFile: '/nonexistent-abs-eval-dir/missing.json',
    });
    assert.equal(missingAbsAudit.ok, false);
    assert.equal(missingAbsAudit.findings.some((f) => f.id === 'EVAL_FILE_INVALID'), true);

    // 3) Non-object JSON roots (null, [], primitive) must report EVAL_FILE_INVALID
    for (const [label, payload] of [
      ['null', 'null'],
      ['array', '["calibrate quantum flux"]'],
      ['string', '"calibrate quantum flux"'],
      ['number', '42'],
    ]) {
      const badEvalPath = path.join(tmpDir, `bad-${label}.json`);
      fs.writeFileSync(badEvalPath, payload, 'utf8');
      const res = auditSkill(skillDir, { skillsRoot, evalFile: badEvalPath });
      assert.equal(res.ok, false, `Expected EVAL_FILE_INVALID for ${label} root`);
      assert.equal(
        res.findings.some((f) => f.id === 'EVAL_FILE_INVALID'),
        true,
        `Missing EVAL_FILE_INVALID for ${label} root`
      );
    }

    // 4) Nullish / non-string / blank prompt entries must be filtered out instead of becoming "null"/"undefined"
    const dirtyEvalPath = path.join(tmpDir, 'dirty-entries.json');
    fs.writeFileSync(
      dirtyEvalPath,
      JSON.stringify({
        positive: [null, '', '   ', 123, { bad: true }, 'calibrate quantum flux sensors'],
        negative: [null, '', '   ', false, 'bake sourdough pizza dough'],
        evals: [
          null,
          { prompt: null },
          { prompt: '   ' },
          { prompt: 999 },
          { prompt: 'quantum flux telemetry check', should_trigger: true },
          { prompt: 'gardening soil moisture', should_trigger: false },
        ],
      }),
      'utf8'
    );
    const dirtyAudit = auditSkill(skillDir, { skillsRoot, evalFile: dirtyEvalPath });
    assert.equal(dirtyAudit.ok, true);
    assert.equal(dirtyAudit.triggerEval.syntheticProbesUsed, false);
    assert.equal(dirtyAudit.triggerEval.falseNegatives.includes('null'), false);
    assert.equal(dirtyAudit.triggerEval.falseNegatives.includes('123'), false);
    assert.equal(dirtyAudit.triggerEval.recall, 1);
    assert.equal(dirtyAudit.triggerEval.specificity, 1);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('AUD-246: auditSkill rejects empty targets and nonexistent explicit paths without falling back to skillsRoot or mangling Windows paths', () => {
  const tmpDir = makeTempDir('wave05-aud246-');
  try {
    const skillsRoot = path.join(tmpDir, 'skills-root');
    const demoSkillDir = path.join(skillsRoot, 'demo-slug');
    writeSkillMd(demoSkillDir, {
      name: 'demo-slug',
      descriptionLines: [
        'description: Deterministic demo slug validator for path resolution checks. Use when testing demo slug audits.',
      ],
    });

    // Control: bare slug inside skillsRoot still resolves cleanly
    const bareOk = auditSkill('demo-slug', { skillsRoot });
    assert.equal(bareOk.ok, true);
    assert.equal(bareOk.slug, 'demo-slug');

    // 1) Nonexistent relative path matching a slug name in skillsRoot must NOT silently audit skillsRoot/demo-slug
    const relMissing = auditSkill('./demo-slug', { skillsRoot });
    assert.equal(relMissing.ok, false);
    assert.equal(relMissing.findings.some((f) => f.id === 'SKILL_NOT_FOUND'), true);
    assert.notEqual(relMissing.skillDir.toLowerCase(), demoSkillDir.toLowerCase());

    // Also test against default built-in skills root ('./skill-architect')
    const relBuiltin = auditSkill('./skill-architect');
    assert.equal(relBuiltin.ok, false);
    assert.equal(relBuiltin.findings.some((f) => f.id === 'SKILL_NOT_FOUND'), true);

    // 2) Nonexistent POSIX-style rooted path matching a slug name must NOT silently audit skillsRoot/demo-slug
    const rootedMissing = auditSkill('/demo-slug', { skillsRoot });
    assert.equal(rootedMissing.ok, false);
    assert.equal(rootedMissing.findings.some((f) => f.id === 'SKILL_NOT_FOUND'), true);
    assert.notEqual(rootedMissing.skillDir.toLowerCase(), demoSkillDir.toLowerCase());

    // 3) Nonexistent absolute path must produce an unmangled skillDir (never joined onto skillsRoot)
    const missingAbsPath = path.join(tmpDir, 'does-not-exist-wave05', 'missing-skill');
    const absMissing = auditSkill(missingAbsPath, { skillsRoot });
    assert.equal(absMissing.ok, false);
    assert.equal(absMissing.findings.some((f) => f.id === 'SKILL_NOT_FOUND'), true);
    assert.equal(absMissing.skillDir.toLowerCase(), path.resolve(missingAbsPath).toLowerCase());
    assert.equal(absMissing.skillDir.includes(skillsRoot), false);
    if (process.platform === 'win32') {
      const driveMatches = absMissing.skillDir.match(/[A-Za-z]:/g) || [];
      assert.equal(driveMatches.length, 1, `Expected single drive prefix, got: ${absMissing.skillDir}`);
    }

    // 4) Empty target must return SKILL_NOT_FOUND immediately even if skillsRoot itself contains SKILL.md
    const rootWithSkillMd = path.join(tmpDir, 'root-is-skill');
    writeSkillMd(rootWithSkillMd, {
      name: 'root-is-skill',
      descriptionLines: [
        'description: Root skill directory used to verify empty target guard. Use when testing empty targets.',
      ],
    });
    const emptyTarget = auditSkill('', { skillsRoot: rootWithSkillMd });
    assert.equal(emptyTarget.ok, false);
    assert.equal(emptyTarget.findings.some((f) => f.id === 'SKILL_NOT_FOUND'), true);
    assert.equal(emptyTarget.skillDir, '');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
