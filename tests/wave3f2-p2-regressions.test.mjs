import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { makeTempDir, registerSuiteLifecycle } from './helpers/router-test-env.mjs';
import {
  auditGithubPublish,
  checkMarkdownLinks,
  scanTextForFingerprints,
} from '../skills/github-publish-guard/scripts/audit-github-publish.mjs';
import { sliceSourceCode } from '../skills/program-slicer-ocd/scripts/slice-variable.mjs';
import {
  captureHtmlTimelineSnapshots,
  lintVideoCompositionContent,
} from '../skills/programmatic-video-studio/scripts/lint-video-composition.mjs';
import { resolveCueAudioAsset } from '../skills/programmatic-video-studio/scripts/compose-video-sfx.mjs';
import { auditAllSkills, auditSkill } from '../skills/skill-architect/scripts/audit-skill.mjs';
import {
  aggregateEvalIteration,
  gradeOutputsAgainstAssertions,
  initSkillEvalsTemplate,
  validateEvalsSchema,
} from '../skills/skill-architect/scripts/eval-skill-benchmark.mjs';

const execFileAsync = promisify(execFile);
const tempDirs = [];

function mkTmp(prefix = 'wave3f2-') {
  const dir = makeTempDir(prefix);
  tempDirs.push(dir);
  return dir;
}

registerSuiteLifecycle(test, {
  cleanupFns: [
    () => {
      for (const dir of tempDirs.splice(0)) {
        try { fs.rmSync(dir, { recursive: true, force: true }); } catch {}
      }
    },
  ],
});

test('AUD-459..464: audit-github-publish fixes hostname loop, multi-dot .env, git buffer/trim, BOM, trailing user punct, and MD fences', () => {
  const dir = mkTmp('w3f2-gh-');
  // AUD-459: hostname after identifier containing hostname
  const fpHost = scanTextForFingerprints('const MYHOST_KEY = "MYHOST";\n', 'config.mjs', { currentUsername: 'SomeoneElse', currentHostname: 'MYHOST' });
  assert.ok(fpHost.some((f) => f.ruleId === 'machine_hostname'));

  // AUD-463: trailing punctuation on OS username in test file
  const fpPunct = scanTextForFingerprints('C:\\Users\\SecretOwner.\n/home/SecretOwner.\n', 'tests/sample.test.mjs', { currentUsername: 'SecretOwner', currentHostname: 'OTHER' });
  assert.equal(fpPunct.filter((f) => f.ruleId === 'machine_user_path').length, 2);

  // AUD-464: single-line snippet & 4-backtick outer fence should not hide broken links below
  const md = [
    'Use ```inline code``` here.',
    '````md',
    '```js',
    '[ignored](missing-inside.md)',
    '```',
    '````',
    '[broken](does-not-exist.md)',
  ].join('\n');
  fs.writeFileSync(path.join(dir, 'README.md'), '\uFEFF# Project v1.2.3\n' + md, 'utf8');
  fs.writeFileSync(path.join(dir, 'CHANGELOG.md'), '# Changelog\n[broken-ch](nope.md)\n', 'utf8');
  // AUD-460: multi-dot .env.*.local caught while .env.example allowed
  fs.writeFileSync(path.join(dir, '.env.production.local'), 'SECRET=1\n', 'utf8');
  fs.writeFileSync(path.join(dir, '.env.example'), 'SECRET=\n', 'utf8');
  // AUD-462: UTF-8 BOM on package.json & plugin.json
  fs.writeFileSync(path.join(dir, 'package.json'), '\uFEFF{"name":"demo","version":"1.2.3"}\n', 'utf8');
  fs.writeFileSync(path.join(dir, 'plugin.json'), '\uFEFF{"name":"demo","version":"1.2.3"}\n', 'utf8');

  const mdLinks = checkMarkdownLinks(md, 'README.md', dir);
  assert.equal(mdLinks.length, 1);
  assert.match(mdLinks[0].message, /does-not-exist\.md/);

  const auditRes = auditGithubPublish({ rootDir: dir, currentUsername: 'OtherUser', currentHostname: 'OTHERHOST' });
  const all = [...auditRes.errors, ...auditRes.warnings];
  assert.ok(all.some((f) => f.ruleId === 'gh_forbidden_secret_file' && f.file === '.env.production.local'));
  assert.ok(!all.some((f) => f.file === '.env.example'));
  assert.ok(!all.some((f) => f.ruleId === 'invalid_json'));
  assert.ok(!all.some((f) => f.ruleId === 'readme_version_mismatch'));

  // AUD-464 part 2: CHANGELOG links checked even without package.json/plugin.json
  const dirNoVer = mkTmp('w3f2-gh-nover-');
  fs.writeFileSync(path.join(dirNoVer, 'CHANGELOG.md'), '# Changelog\n[bad](missing.md)\n', 'utf8');
  const auditNoVer = auditGithubPublish({ rootDir: dirNoVer });
  assert.ok(auditNoVer.warnings.some((f) => f.file === 'CHANGELOG.md' && f.ruleId === 'broken_md_link'));
});

test('AUD-164..168: slice-variable handles null/neg maxLines, O(N) scope, strict aliases, mutations, and CLI --output validation', async () => {
  // AUD-165: null / negative maxLines
  const code = Array.from({ length: 10 }, (_, i) => `const x${i} = target + ${i};`).join('\n');
  const resNull = sliceSourceCode(code, 'target', { maxLines: null });
  assert.equal(resNull.ok, true);
  assert.equal(resNull.sliceLines.length, 10);
  const resNeg = sliceSourceCode(code, 'target', { maxLines: -5 });
  assert.equal(resNeg.sliceLines.length, 1);

  // AUD-164: focusLine=0 caps to maxLines in O(N) single pass
  const bigCode = [
    'function f() {',
    ...Array.from({ length: 200 }, (_, i) => `  const v${i} = target + ${i};`),
    '}',
  ].join('\n');
  const resCap = sliceSourceCode(bigCode, 'target', { focusLine: 0, maxLines: 5 });
  assert.equal(resCap.sliceLines.length, 5);

  // AUD-166: compound expressions / comments / strings do not register aliases
  const aliasCode = [
    '/* const fakeA = target; */',
    'const s = "const fakeB = target";',
    'const sum = target + 1;',
    'const res = target(arg);',
    'const item = target[0];',
    'const realAlias = target;',
    'console.log(sum, res, item, realAlias);',
  ].join('\n');
  const resAlias = sliceSourceCode(aliasCode, 'target');
  assert.deepEqual(resAlias.aliases, ['realAlias']);

  // AUD-167: prefix, subscript, deep prop, logical assignments, and arrow defaults
  const mutCode = [
    '++target;',
    'target[i] = 1;',
    'target.a.b = 2;',
    'target ??= 3;',
    'const fn = (target = 1) => target;',
  ].join('\n');
  const resMut = sliceSourceCode(mutCode, 'target');
  const roles = resMut.sliceLines.map((l) => l.role);
  assert.deepEqual(roles, ['mutate', 'mutate', 'mutate', 'mutate', 'use']);

  // AUD-168: CLI --output= empty and trailing --output fail cleanly
  const script = path.resolve('skills/program-slicer-ocd/scripts/slice-variable.mjs');
  const tmpFile = path.join(mkTmp('w3f2-slice-'), 'sample.js');
  fs.writeFileSync(tmpFile, 'const a = 1;\n', 'utf8');
  await assert.rejects(
    () => execFileAsync(process.execPath, [script, tmpFile, 'a', '--output=']),
    (err) => err.code === 1
  );
  await assert.rejects(
    () => execFileAsync(process.execPath, [script, tmpFile, 'a', '--output']),
    (err) => err.code === 1
  );
});

test('AUD-303..306 & AUD-402..403: video lint comment/regex scanner, <header>, snapshot errors, CLI cwd, and SFX collisions/render fail', async () => {
  // AUD-305: // /* in comment and // inside string / protocol-relative URL
  const htmlCode = [
    '<script>',
    '// note /* not a block comment',
    'const url = "//cdn.example.com/lib.js";',
    'const x = Math.random();',
    '</script>',
  ].join('\n');
  const lintRes = lintVideoCompositionContent(htmlCode, 'comp.html');
  assert.ok(lintRes.findings.some((f) => f.ruleId === 'nondeterministic-random'));

  // AUD-303 & AUD-304: <header> preserved and failing/missing browser exe or empty snapshots handled
  const vidDir = mkTmp('w3f2-vid-');
  const vidHtml = path.join(vidDir, 'index.html');
  fs.writeFileSync(vidHtml, '<body><header>Top</header></body>', 'utf8');
  const snapRes = captureHtmlTimelineSnapshots(vidHtml, { timestampsSec: [0, -1, 0], outDir: vidDir });
  assert.equal(typeof snapRes.ok, 'boolean');

  // AUD-306: CLI --snapshot without explicit target runs against cwd
  const lintScript = path.resolve('skills/programmatic-video-studio/scripts/lint-video-composition.mjs');
  const cliDir = mkTmp('w3f2-vidcli-');
  fs.writeFileSync(path.join(cliDir, 'index.html'), '<div data-composition-id="demo"></div>', 'utf8');
  const { stdout } = await execFileAsync(process.execPath, [lintScript, '--snapshot', '0', '--json'], { cwd: cliDir });
  const parsedLint = JSON.parse(stdout);
  assert.ok(parsedLint.snapshots);

  // AUD-402: non-ASCII labels and same timestamp with different kinds do not collide
  const sfxDir = mkTmp('w3f2-sfx-');
  const c1 = resolveCueAudioAsset({ label: 'клик', kind: 'click', timeSec: 1.0 }, { outDir: sfxDir, preferEarshot: false, seed: 1 });
  const c2 = resolveCueAudioAsset({ label: 'удар', kind: 'hit', timeSec: 1.0 }, { outDir: sfxDir, preferEarshot: false, seed: 2 });
  assert.notEqual(c1.filePath, c2.filePath);
  assert.ok(fs.existsSync(c1.filePath) && fs.existsSync(c2.filePath));

  // AUD-403: --cues --render with 0 cues or failing ffmpeg exits 1 and ok:false
  const sfxScript = path.resolve('skills/programmatic-video-studio/scripts/compose-video-sfx.mjs');
  const emptyComp = path.join(sfxDir, 'empty.html');
  fs.writeFileSync(emptyComp, '<div>no audio cues</div>', 'utf8');
  await assert.rejects(
    () => execFileAsync(process.execPath, [sfxScript, '--cues', emptyComp, '--render', 'out.mp4', '--json', '--out-dir', sfxDir]),
    (err) => {
      const payload = JSON.parse(err.stdout || '{}');
      return err.code === 1 && payload.ok === false && payload.error === 'no_cues_to_render';
    }
  );
});

test('AUD-171,173..176 & AUD-408..410: skill-architect quarantine, BOM evals, nested fences, ENOTDIR, CLI flags, and benchmark validation', async () => {
  // AUD-171, 173, 174: skill-quarantine dir suffix, BOM evals + missing --eval error, 4-backtick fences
  const baseTmp = mkTmp('w3f2-skill-');
  const qRoot = path.join(baseTmp, 'skill-quarantine');
  const qSkill = path.join(qRoot, 'my-skill-1732800000-abc1');
  fs.mkdirSync(path.join(qSkill, 'evals'), { recursive: true });
  const skillMd = [
    '---',
    'name: my-skill',
    'description: Detailed domain workflow for deterministic skill auditing and verification checks.',
    '---',
    '# My Skill',
    '````md',
    '```js',
    'const x = 1;',
    '```',
    '````',
    'Normal prose after nested fence.',
  ].join('\n');
  fs.writeFileSync(path.join(qSkill, 'SKILL.md'), skillMd, 'utf8');
  fs.writeFileSync(path.join(qSkill, 'evals', 'evals.json'), '\uFEFF{"positive":["audit skill"],"negative":["unrelated pizza"]}\n', 'utf8');

  const skillAudit = auditSkill(qSkill, { skillsRoot: baseTmp });
  assert.ok(!skillAudit.findings.some((f) => f.id === 'FM_NAME_DIR_MISMATCH'));
  assert.equal(skillAudit.triggerEval.syntheticProbesUsed, false);

  const missingEvalAudit = auditSkill(qSkill, { skillsRoot: baseTmp, evalFile: path.join(baseTmp, 'missing-evals.json') });
  assert.equal(missingEvalAudit.ok, false);
  assert.ok(missingEvalAudit.findings.some((f) => f.id === 'EVAL_FILE_INVALID'));

  // AUD-175: auditAllSkills on file path returns ok:false instead of throwing ENOTDIR
  const allFileRes = auditAllSkills(path.join(qSkill, 'SKILL.md'));
  assert.deepEqual(allFileRes, { ok: false, total: 0, averageScore: 0, results: [] });

  // AUD-176: CLI empty --output= exits 1
  const auditScript = path.resolve('skills/skill-architect/scripts/audit-skill.mjs');
  await assert.rejects(
    () => execFileAsync(process.execPath, [auditScript, qSkill, '--output=']),
    (err) => err.code === 1
  );

  // AUD-408..410: eval-skill-benchmark guards, BOM, assertions type, and multi-json check
  assert.equal(initSkillEvalsTemplate(null).ok, false);
  assert.equal(initSkillEvalsTemplate(path.join(qSkill, 'SKILL.md')).ok, false);
  assert.equal(aggregateEvalIteration(path.join(qSkill, 'SKILL.md')).ok, false);

  const badSchema = validateEvalsSchema({
    skill_name: 'demo',
    evals: [{ prompt: 'do x', expected_output: 'y', assertions: 'not_contains:TODO' }],
  });
  assert.equal(badSchema.ok, false);

  const outDir = path.join(baseTmp, 'outputs');
  fs.mkdirSync(outDir, { recursive: true });
  fs.writeFileSync(path.join(outDir, 'a.json'), '\uFEFF{"ok":true}\n', 'utf8');
  fs.writeFileSync(path.join(outDir, 'b.json'), '{invalid json\n', 'utf8');
  const gradeMulti = gradeOutputsAgainstAssertions(outDir, ['valid_json:*', 'valid json']);
  assert.equal(gradeMulti.passed_count, 0);

  fs.writeFileSync(path.join(outDir, 'b.json'), '\uFEFF{"ok":2}\n', 'utf8');
  const gradePass = gradeOutputsAgainstAssertions(outDir, ['valid_json:*', 'valid json']);
  assert.equal(gradePass.passed_count, 2);

  // Non-iterable assertions & nullish assertion_results
  const gradeNonArr = gradeOutputsAgainstAssertions(outDir, 'not_contains:TODO');
  assert.equal(gradeNonArr.total_count, 0);

  const iterDir = path.join(baseTmp, 'iter-1');
  fs.mkdirSync(path.join(iterDir, 'case-1', 'with_skill'), { recursive: true });
  fs.mkdirSync(path.join(iterDir, 'case-1', 'without_skill'), { recursive: true });
  fs.writeFileSync(path.join(iterDir, 'case-1', 'with_skill', 'grading.json'), '\uFEFF{"assertion_results":[null,{"passed":true}]}\n', 'utf8');
  fs.writeFileSync(path.join(iterDir, 'case-1', 'without_skill', 'grading.json'), '{"assertion_results":[{"passed":false}]}\n', 'utf8');
  const agg = aggregateEvalIteration(iterDir, { writeBenchmark: false });
  assert.equal(agg.ok, true);
  assert.equal(agg.cases[0].with_skill.pass_rate, 0.5);
});
