import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import http from 'node:http';
import path from 'node:path';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { ROOT_DIR, makeTempDir, registerSuiteLifecycle } from './helpers/router-test-env.mjs';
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
import {
  auditUiContent,
  auditUiViewports,
  formatUiAuditReport,
} from '../skills/ui-ux-design-system/scripts/audit-ui.mjs';
import {
  extractDesignTokensFromHtmlAndCss,
  fetchWebReferencesBatch,
  safeFetchWithRedirectGuard,
} from '../skills/ui-ux-design-system/scripts/fetch-web-refs.mjs';
import {
  initDesignMd,
  queryUxMatrix,
} from '../skills/ui-ux-design-system/scripts/query-ux-matrix.mjs';
import { generateShowroomVisualPreviews } from '../skills/ui-ux-design-system/scripts/build-showroom.mjs';
import { extractDesignTokensFromWorkspace } from '../skills/ui-ux-design-system/scripts/extract-design-md.mjs';
import {
  buildOpenverseSearchUrl,
  searchOpenMedia,
} from '../skills/ui-ux-design-system/scripts/fetch-open-media.mjs';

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
  const skippedRes = captureHtmlTimelineSnapshots(vidHtml, { timestampsSec: [0, -1, 0], outDir: vidDir, browserExe: '' });
  assert.equal(skippedRes.ok, true);
  assert.equal(skippedRes.skipped, true);
  assert.equal(skippedRes.reason, 'no_headless_browser');
  assert.deepEqual(skippedRes.snapshots, []);
  const failRes = captureHtmlTimelineSnapshots(vidHtml, {
    timestampsSec: [0],
    outDir: vidDir,
    browserExe: path.join(vidDir, 'missing-browser-exe.exe'),
  });
  assert.equal(failRes.ok, false);
  assert.equal(failRes.skipped, false);
  assert.ok(Array.isArray(failRes.errors) && failRes.errors.length > 0);
  const rawVidHtml = fs.readFileSync(vidHtml, 'utf8');
  assert.equal(rawVidHtml.includes('<header>Top</header>'), true);
  assert.equal(/<head(?:\s[^>]*)?>/i.test(rawVidHtml), false, '<header> must not match <head> injection regex');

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

test('AUD-310..313: audit-ui handles JSX => clickable tags, subsequent non-semantic elements, and --viewports on https:// URL', async () => {
  // AUD-312: JSX arrow handler with role="button" tabIndex={0} is valid; later non-semantic div still flagged
  const jsxValid = '<div onClick={() => doClick()} role="button" tabIndex={0}>OK</div>';
  assert.ok(!auditUiContent(jsxValid, 'Ok.jsx').findings.some((f) => f.ruleId === 'clickable-non-semantic'));

  const jsxMixed = [
    '<div role="button" tabIndex={0} onClick={() => a()}>First</div>',
    '<div onClick={() => b()}>Second</div>',
  ].join('\n');
  const mixedRes = auditUiContent(jsxMixed, 'Mixed.jsx');
  const clickFinding = mixedRes.findings.find((f) => f.ruleId === 'clickable-non-semantic');
  assert.ok(clickFinding);
  assert.equal(clickFinding.line, 2);

  // AUD-313 / AUD-695: CLI --viewports with local ephemeral HTTP fixture avoids live external network dependency
  const auditScript = path.join(ROOT_DIR, 'skills', 'ui-ux-design-system', 'scripts', 'audit-ui.mjs');
  const fixtureSrv = http.createServer((_req, res) => {
    res.writeHead(200, { 'Content-Type': 'text/html; charset=utf-8' });
    res.end('<!doctype html><html><head><title>Fixture</title></head><body><main><h1>OK</h1><button type="button">Go</button></main></body></html>');
  });
  await new Promise((resolve) => fixtureSrv.listen(0, '127.0.0.1', resolve));
  try {
    const fixtureUrl = `http://127.0.0.1:${fixtureSrv.address().port}/`;
    const { stdout } = await execFileAsync(process.execPath, [auditScript, fixtureUrl, '--viewports', '--json']);
    const rep = JSON.parse(stdout);
    assert.equal(rep.error, undefined);
    assert.ok(rep.viewports);
    assert.notEqual(rep.viewports.error, 'target_not_found');
    if (!rep.viewports.skipped && !rep.viewports.error) {
      assert.ok(Array.isArray(rep.viewports.results) && rep.viewports.results.length > 0);
    }
  } finally {
    await new Promise((resolve) => { fixtureSrv.close(resolve); fixtureSrv.closeAllConnections?.(); });
  }

  // AUD-310 & AUD-311: formatUiAuditReport renders viewport error and sendCdpCommand try/catch present
  const formatted = formatUiAuditReport({
    ok: false,
    filesScanned: 0,
    averageScore: 20,
    findings: [],
    viewports: {
      skipped: false,
      ok: false,
      results: [{ width: 390, overflowPx: 0, brokenImages: 0, emptySections: 0, ok: false, error: 'csp_blocked' }],
    },
  });
  assert.match(formatted, /error=csp_blocked/);
  const src = fs.readFileSync(auditScript, 'utf8');
  assert.match(src, /try\s*\{\s*ws\.send\(/);
  assert.equal(typeof auditUiViewports, 'function');
});

test('AUD-416..418 & AUD-420: fetch-web-refs lang cache, ttl=0, image fallback chain, canonical dedup, limit/timeout clamping, extraCss & alpha hex', async () => {
  // AUD-420: transparent 4/8-digit hex rejected, extraCss not truncated by huge <style>
  const hugeInline = 'a { color: #112233; }\n' + '/* ' + 'x'.repeat(350_000) + ' */';
  const html = `<html><head><style>${hugeInline}</style></head><body><div style="color:#0000;background:#00000000"></div></body></html>`;
  const tokens = extractDesignTokensFromHtmlAndCss(html, ':root { --brand-accent: #e11d48; } body { color: #e11d48; }');
  assert.ok(!tokens.tokens.palette.includes('#000000'));
  assert.ok(tokens.tokens.palette.includes('#e11d48'));

  // AUD-416, 417, 418: language-scoped cache, ttl=0, fallback from 404 directImageUrl to og:image, canonical dedup & finite clamping
  const validPng = Buffer.from([
    0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a,
    0x00, 0x00, 0x00, 0x0d, 0x49, 0x48, 0x44, 0x52,
    0x00, 0x00, 0x00, 0x01, 0x00, 0x00, 0x00, 0x01,
    0x08, 0x06, 0x00, 0x00, 0x00, 0x1f, 0x15, 0xc4, 0x89,
  ]);
  let imgHits = 0;
  const fakeFetch = async (url) => {
    const u = String(url);
    if (u.includes('/api/oembed')) {
      return { ok: false, status: 404, body: { cancel: async () => {} } };
    }
    if (u.includes('/image/large.png')) {
      return { ok: false, status: 404, body: { cancel: async () => {} } };
    }
    if (u.includes('/og.png')) {
      imgHits++;
      return {
        ok: true,
        status: 200,
        arrayBuffer: async () => validPng.buffer.slice(validPng.byteOffset, validPng.byteOffset + validPng.byteLength),
      };
    }
    const htmlStr = '<html><head><title>Pen Demo</title><meta property="og:image" content="https://codepen.io/og.png"></head><body></body></html>';
    const htmlBuf = Buffer.from(htmlStr, 'utf8');
    return {
      ok: true,
      status: 200,
      arrayBuffer: async () => htmlBuf.buffer.slice(htmlBuf.byteOffset, htmlBuf.byteOffset + htmlBuf.byteLength),
      text: async () => htmlStr,
    };
  };

  const outArt = mkTmp('w3f2-refs-art-');
  const cacheDir = mkTmp('w3f2-refs-cache-');
  const ruBatch = await fetchWebReferencesBatch(
    ['https://codepen.io/user/pen/abc', 'HTTPS://CODEPEN.IO/user/pen/abc'],
    { artifactDir: outArt, cacheDir, lang: 'ru', limit: 2.5, timeoutMs: Infinity, fastPng: true, fetchImpl: fakeFetch }
  );
  assert.equal(ruBatch.count, 1);
  assert.equal(imgHits, 1);
  assert.match(ruBatch.markdownPreview, /Источник/);

  const rootDedup = await fetchWebReferencesBatch(
    ['https://example.com', 'https://example.com/', 'HTTPS://EXAMPLE.COM'],
    { artifactDir: outArt, cacheDir, noCache: true, fastPng: true, fetchImpl: fakeFetch }
  );
  assert.equal(rootDedup.count, 1);

  // Different lang must NOT get cached Russian notes/markdown cache hit
  const enBatch = await fetchWebReferencesBatch(
    ['https://codepen.io/user/pen/abc'],
    { artifactDir: outArt, cacheDir, lang: 'en', fastPng: true, fetchImpl: fakeFetch }
  );
  assert.equal(enBatch.cacheHits, 0);
  assert.match(enBatch.markdownPreview, /Source/);

  // ttlMs: 0 invalidates immediately
  const ttlZero = await fetchWebReferencesBatch(
    ['https://codepen.io/user/pen/abc'],
    { artifactDir: outArt, cacheDir, lang: 'en', cacheTtlMs: 0, fetchImpl: fakeFetch }
  );
  assert.equal(ttlZero.cacheHits, 0);

  // Infinity timeoutMs clamped safely in safeFetchWithRedirectGuard
  const fastGuard = await safeFetchWithRedirectGuard('https://codepen.io/user/pen/abc', {
    timeoutMs: Infinity,
    fetchImpl: async () => ({ ok: true, status: 200 }),
  });
  fastGuard.clearDeadline?.();
  assert.equal(fastGuard.ok, true);
});

test('AUD-422..424, AUD-194..195, AUD-411..412, AUD-468..469: matrix scoring/init, showroom badges/CLI, extract-design-md vars/exit, open-media errors/clamps', async () => {
  // AUD-422 & AUD-424: Russian query "цвет" does not match keys blindly; "кошелёк" normalizes ё->е; domain phrase keeps +6 bonus
  const uxWallet = queryUxMatrix({ domain: 'кошелёк', stack: 'react' });
  assert.ok(uxWallet.expandedTerms.includes('fintech'));

  const uxColor = queryUxMatrix({ domain: 'цвет' });
  assert.ok(uxColor.palettes.length > 0);

  // AUD-423: initDesignMd & CLI --init-design-md infer persuade for landing page without forcing operate
  const mdDir = mkTmp('w3f2-md-');
  const initRes = initDesignMd(mdDir, { domain: 'Marketing Landing Page' });
  assert.equal(initRes.ok, true);
  assert.equal(initRes.surfaceMode, 'persuade');

  const uxScript = path.resolve('skills/ui-ux-design-system/scripts/query-ux-matrix.mjs');
  const mdCliDir = mkTmp('w3f2-mdcli-');
  const histPath = path.join(mdCliDir, 'hist.json');
  await execFileAsync(process.execPath, [uxScript, 'Marketing Landing Page', '--init-design-md', mdCliDir, '--history', histPath, '--stack', 'react']);
  assert.ok(fs.existsSync(histPath));
  assert.match(fs.readFileSync(path.join(mdCliDir, 'DESIGN.md'), 'utf8'), /Persuade/i);

  // AUD-194: colliding showroom variant badges do not overwrite PNGs
  const showDir = mkTmp('w3f2-show-');
  const prevRes = generateShowroomVisualPreviews(
    {
      title: 'Collision Test',
      variants: [
        { id: 'Вариант 1', label: 'First' },
        { id: '1', label: 'Second' },
      ],
    },
    showDir,
    { fastPng: true }
  );
  assert.equal(prevRes.ok, true);
  assert.equal(prevRes.screenshots.length, 2);
  assert.notEqual(prevRes.screenshots[0], prevRes.screenshots[1]);

  // AUD-195: build-showroom CLI can overwrite existing preview.html on 2nd run and rejects null JSON spec
  const showScript = path.resolve('skills/ui-ux-design-system/scripts/build-showroom.mjs');
  const outHtml = path.join(showDir, 'preview.html');
  await execFileAsync(process.execPath, [showScript, outHtml, '--demo', '--fast-png']);
  await execFileAsync(process.execPath, [showScript, outHtml, '--demo', '--fast-png']);
  const nullSpec = path.join(showDir, 'null-spec.json');
  fs.writeFileSync(nullSpec, 'null\n', 'utf8');
  await assert.rejects(
    () => execFileAsync(process.execPath, [showScript, nullSpec, '--fast-png']),
    (err) => err.code === 1
  );

  // AUD-411 & AUD-412: extract-design-md searches beyond 40 vars and exits 1 in --json on failure
  const cssDir = mkTmp('w3f2-css-');
  const vars45 = Array.from({ length: 42 }, (_, i) => `--sp-${i}: ${i}px;`).join('\n');
  fs.writeFileSync(path.join(cssDir, 'tokens.css'), `:root {\n${vars45}\n--bg-canvas: #f5efe6;\n--accent-primary: #c2410c;\n}\n`, 'utf8');
  const extractedCss = extractDesignTokensFromWorkspace(cssDir);
  assert.equal(extractedCss.summary.bgCanvas, '#f5efe6');
  assert.equal(extractedCss.summary.accentPrimary, '#c2410c');

  const extractScript = path.resolve('skills/ui-ux-design-system/scripts/extract-design-md.mjs');
  await assert.rejects(
    () => execFileAsync(process.execPath, [extractScript, path.join(cssDir, 'missing-dir'), '--json']),
    (err) => err.code === 1
  );

  // AUD-468 & AUD-469: fetch-open-media clamps 0/float/timeout, surfaces errors, skips CREDITS.md & returns ok:false if all downloads fail
  const zeroUrl = buildOpenverseSearchUrl({ query: 'sky', pageSize: 0 });
  const floatUrl = buildOpenverseSearchUrl({ query: 'sky', pageSize: 3.5 });
  assert.match(zeroUrl, /page_size=1\b/);
  assert.match(floatUrl, /page_size=3\b/);

  const failMedia = await searchOpenMedia({
    query: 'sky',
    limit: 0,
    timeoutMs: 0,
    fetchImpl: async () => ({ ok: false, status: 429, body: { cancel: async () => {} } }),
  });
  assert.equal(failMedia.ok, false);
  assert.match(failMedia.error || '', /429/);

  const dlFailDir = mkTmp('w3f2-dlfail-');
  const dlFailRes = await searchOpenMedia({
    query: 'sky',
    download: true,
    outDir: dlFailDir,
    fetchImpl: async (u) => {
      if (String(u).includes('api.openverse.org')) {
        return {
          ok: true,
          status: 200,
          json: async () => ({ results: [{ id: '1', title: 'Sky', creator: 'A', license: 'cc0', url: 'https://example.com/sky.png' }] }),
        };
      }
      return { ok: false, status: 404, body: { cancel: async () => {} } };
    },
  });
  assert.equal(dlFailRes.ok, false);
  assert.equal(dlFailRes.error, 'all_downloads_failed');
  assert.equal(fs.existsSync(path.join(dlFailDir, 'CREDITS.md')), false);
});

