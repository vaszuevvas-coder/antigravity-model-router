import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { makeTempDir, registerSuiteLifecycle } from './helpers/router-test-env.mjs';
import {
  buildOverviewSnapshotHtml,
  generateShowroomVisualPreviews,
  isCompletePngBuffer,
  renderOverviewGridPngBuffer,
  renderVariantPreviewPngBuffer,
} from '../skills/ui-ux-design-system/scripts/build-showroom.mjs';
import {
  analyzeNegativeTransfer,
  auditAllSkills,
  auditSkill,
} from '../skills/skill-architect/scripts/audit-skill.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');
const BUILD_SHOWROOM_CLI = path.join(REPO_ROOT, 'skills', 'ui-ux-design-system', 'scripts', 'build-showroom.mjs');
const AUDIT_SKILL_CLI = path.join(REPO_ROOT, 'skills', 'skill-architect', 'scripts', 'audit-skill.mjs');

registerSuiteLifecycle(test);

function readPngDimensions(buf) {
  assert.equal(isCompletePngBuffer(buf, 57), true, 'Buffer must be a valid complete PNG');
  return {
    width: buf.readUInt32BE(16),
    height: buf.readUInt32BE(20),
  };
}

test('AUD-173: renderOverviewGridPngBuffer lays out 4-6 variants in a 2-row grid and headless capture scales height', () => {
  const mkVariant = (idx) => ({
    id: String.fromCharCode(65 + idx),
    label: `Variant ${idx + 1}`,
    subtitle: `Sub ${idx + 1}`,
    stageBg: '#f7f3eb',
    accentColor: '#c85a32',
    html: `<div class="box">V${idx + 1}</div>`,
  });

  const threeVariants = [0, 1, 2].map(mkVariant);
  const fiveVariants = [0, 1, 2, 3, 4].map(mkVariant);
  const sixVariants = [0, 1, 2, 3, 4, 5].map(mkVariant);

  const dims3 = readPngDimensions(renderOverviewGridPngBuffer(threeVariants, 200, 120, 'en'));
  const dims5 = readPngDimensions(renderOverviewGridPngBuffer(fiveVariants, 200, 120, 'en'));
  const dims6 = readPngDimensions(renderOverviewGridPngBuffer(sixVariants, 200, 120, 'en'));

  // pad=16, gap=16 -> 3 cols = 32 + 600 + 32 = 664; 1 row = 32 + 120 = 152; 2 rows = 32 + 240 + 16 = 288
  assert.deepEqual(dims3, { width: 664, height: 152 });
  assert.deepEqual(dims5, { width: 664, height: 288 });
  assert.deepEqual(dims6, { width: 664, height: 288 });

  // Headless overview capture must scale --window-size height for 4-6 variants vs <=3 variants
  const tmpDir = makeTempDir('wave10-aud173-');
  const seenWindowSizes = [];
  const spyRunBrowser = (_exe, args) => {
    const htmlArg = args[args.length - 1] || '';
    const winArg = args.find((a) => a.startsWith('--window-size=')) || '';
    if (htmlArg.includes('snap-overview.html')) {
      seenWindowSizes.push(winArg);
    }
    return { ok: false, status: 1, error: null };
  };

  const res3 = generateShowroomVisualPreviews(
    { title: 'Three', variants: threeVariants },
    path.join(tmpDir, 'out3'),
    { fastPng: false, lang: 'en', browserExe: 'fake-browser', runBrowser: spyRunBrowser }
  );
  const res5 = generateShowroomVisualPreviews(
    { title: 'Five', variants: fiveVariants },
    path.join(tmpDir, 'out5'),
    { fastPng: false, lang: 'en', browserExe: 'fake-browser', runBrowser: spyRunBrowser }
  );

  assert.equal(res3.ok, true);
  assert.equal(res5.ok, true);
  assert.deepEqual(seenWindowSizes, ['--window-size=1440,420', '--window-size=1440,780']);

  const fallbackOverview5 = fs.readFileSync(res5.overviewScreenshot);
  const overviewDims5 = readPngDimensions(fallbackOverview5);
  // Default cardW=560, cardH=340 -> 2 rows: 32 + 2*340 + 16 = 728
  assert.equal(overviewDims5.height, 728);
});

test('AUD-172: sanitizeSnapshotHtml strips paired, nested, and stray closing <object>/<iframe>/<embed> tags', () => {
  const html = buildOverviewSnapshotHtml(
    {
      title: 'Sanitize Test',
      variants: [
        {
          id: 'A',
          label: 'Object Test',
          html: [
            '<div class="safe">KEEP_SAFE_NODE</div>',
            '<object data="evil.swf"><p>FALLBACK_INNER_LEAK</p></object>',
            '<object><object>DEEP_OBJ</object>NESTED_FALLBACK_LEAK</object>',
            '<embed src="evil.swf"></embed>',
            '</iframe></object></embed>',
          ].join(''),
        },
      ],
    },
    null,
    'en'
  );

  assert.equal(html.includes('KEEP_SAFE_NODE'), true);
  assert.equal(html.includes('FALLBACK_INNER_LEAK'), false, 'Inner <object> fallback must be removed');
  assert.equal(html.includes('NESTED_FALLBACK_LEAK'), false, 'Nested <object> fallback must be removed');
  assert.equal(html.includes('DEEP_OBJ'), false);
  assert.equal(/&lt;\s*\/?\s*(?:object|embed)\b|<\/?(?:object|embed)\b/i.test(html), false, 'No opening or stray closing <object>/<embed> tags may remain');
  // The outer showroom legitimately has one <iframe class="stage-frame"> per variant; no stray </iframe> inside srcdoc
  const srcdocMatch = html.match(/srcdoc="([^"]*)"/);
  assert.ok(srcdocMatch, 'Expected variant srcdoc attribute');
  const decodedSrcdoc = srcdocMatch[1].replace(/&quot;/g, '"').replace(/&amp;/g, '&');
  assert.equal(/<\/?iframe\b/i.test(decodedSrcdoc), false, 'No opening or stray closing <iframe> inside variant srcdoc');
});

test('AUD-170 verification: overview snapshot freezes entrance animations inside script-free sandboxed variant iframes', () => {
  const overviewHtml = buildOverviewSnapshotHtml({ title: 'Animation Freeze' }, null, 'en');
  assert.equal(/<script\b/i.test(overviewHtml), false);
  assert.equal(overviewHtml.includes('applyPlaybackRate'), false);
  const srcdocMatches = Array.from(overviewHtml.matchAll(/srcdoc="([^"]*)"/g));
  assert.equal(srcdocMatches.length, 3, 'Default showroom should have 3 variant iframes');
  for (const m of srcdocMatches) {
    const doc = m[1].replace(/&quot;/g, '"').replace(/&amp;/g, '&');
    assert.equal(doc.includes('animation-delay: -60s !important;'), true);
    assert.equal(doc.includes('animation-duration: 0.001s !important;'), true);
    assert.equal(doc.includes('--anim-scale: 0.0001;'), true);
    assert.equal(/<script\b/i.test(doc), false);
  }
});

test('AUD-171: generateShowroomVisualPreviews stages headless PNGs in temp dir, validates complete PNG + exit status, and rejects stale/truncated files', () => {
  const tmpDir = makeTempDir('wave10-aud171-');
  const validVariantPng = renderVariantPreviewPngBuffer({ id: 'A', label: 'ValidBrowser' }, 0, 600, 340, 'en');
  const validOverviewPng = renderOverviewGridPngBuffer([{ id: 'A', label: 'ValidBrowser' }], 560, 340, 'en');
  assert.equal(isCompletePngBuffer(validVariantPng, 500), true);
  assert.equal(isCompletePngBuffer(validVariantPng.subarray(0, validVariantPng.length - 4), 500), false);
  assert.equal(isCompletePngBuffer(Buffer.alloc(2048, 0x41), 500), false);

  const spec = {
    title: 'Preview Validation',
    variants: [{ id: 'A', label: 'Variant A', html: '<div>Hello</div>' }],
  };

  // Case 1: Pre-existing stale file + browser timeout (124) writing truncated >1500B file -> must fall back cleanly
  const outTimeout = path.join(tmpDir, 'out-timeout');
  fs.mkdirSync(outTimeout, { recursive: true });
  const staleMarker = Buffer.concat([Buffer.from('STALE_MARKER_'), Buffer.alloc(2048, 0x58)]);
  fs.writeFileSync(path.join(outTimeout, 'variant-A.png'), staleMarker);
  fs.writeFileSync(path.join(outTimeout, 'showroom-overview.png'), staleMarker);

  const screenshotArgs = [];
  const resTimeout = generateShowroomVisualPreviews(spec, outTimeout, {
    fastPng: false,
    lang: 'en',
    browserExe: 'fake-browser',
    runBrowser: (_exe, args) => {
      const shotArg = args.find((a) => a.startsWith('--screenshot=')) || '';
      const shotPath = shotArg.slice('--screenshot='.length);
      screenshotArgs.push(shotPath);
      // Simulate Chromium killed mid-write on timeout (124)
      fs.writeFileSync(shotPath, validOverviewPng.subarray(0, Math.max(1200, validOverviewPng.length - 20)));
      return { ok: false, status: 124, error: null };
    },
  });

  assert.equal(resTimeout.ok, true);
  assert.equal(screenshotArgs.length, 2);
  for (const shotPath of screenshotArgs) {
    assert.equal(shotPath.startsWith(outTimeout), false, 'Headless browser must write to a temp path, not directly to outputDir');
  }
  const outVar1 = fs.readFileSync(path.join(outTimeout, 'variant-A.png'));
  const outOv1 = fs.readFileSync(path.join(outTimeout, 'showroom-overview.png'));
  assert.equal(isCompletePngBuffer(outVar1, 500), true);
  assert.equal(isCompletePngBuffer(outOv1, 1000), true);
  assert.equal(outVar1.equals(staleMarker), false);
  assert.equal(outOv1.equals(staleMarker), false);

  // Case 2: Browser returns ok:true (exit 0) but file is truncated/missing IEND -> must reject and fall back
  const outTrunc = path.join(tmpDir, 'out-trunc');
  const resTrunc = generateShowroomVisualPreviews(spec, outTrunc, {
    fastPng: false,
    lang: 'en',
    browserExe: 'fake-browser',
    runBrowser: (_exe, args) => {
      const shotPath = (args.find((a) => a.startsWith('--screenshot=')) || '').slice('--screenshot='.length);
      fs.writeFileSync(shotPath, validVariantPng.subarray(0, validVariantPng.length - 12));
      return { ok: true, status: 0, error: null };
    },
  });
  assert.equal(resTrunc.ok, true);
  assert.equal(isCompletePngBuffer(fs.readFileSync(resTrunc.screenshots[0]), 500), true);
  assert.equal(isCompletePngBuffer(fs.readFileSync(resTrunc.overviewScreenshot), 1000), true);

  // Case 3: Browser returns ok:true with valid complete PNG -> must copy browser PNG to destination
  const outGood = path.join(tmpDir, 'out-good');
  const customBrowserVariant = renderVariantPreviewPngBuffer({ id: 'Z', label: 'BrowserCapturedVariant', stageBg: '#102030', accentColor: '#ff00aa' }, 2, 600, 340, 'en');
  const customBrowserOverview = renderOverviewGridPngBuffer([{ id: 'Z', label: 'BrowserCapturedOverview', stageBg: '#102030', accentColor: '#ff00aa' }], 560, 340, 'en');
  const resGood = generateShowroomVisualPreviews(spec, outGood, {
    fastPng: false,
    lang: 'en',
    browserExe: 'fake-browser',
    runBrowser: (_exe, args) => {
      const shotPath = (args.find((a) => a.startsWith('--screenshot=')) || '').slice('--screenshot='.length);
      const isOverview = shotPath.includes('overview');
      fs.writeFileSync(shotPath, isOverview ? customBrowserOverview : customBrowserVariant);
      return { ok: true, status: 0, error: null };
    },
  });
  assert.equal(resGood.ok, true);
  assert.equal(fs.readFileSync(resGood.screenshots[0]).equals(customBrowserVariant), true);
  assert.equal(fs.readFileSync(resGood.overviewScreenshot).equals(customBrowserOverview), true);
});

test('AUD-174: build-showroom CLI rejects whitespace-only --artifact-dir and --lang separate args without writing to CWD', () => {
  const emptyCwd = makeTempDir('wave10-aud174-cwd-');
  const validDir = makeTempDir('wave10-aud174-out-');

  const r1 = spawnSync(
    process.execPath,
    [BUILD_SHOWROOM_CLI, '--artifact-dir', '   ', '--demo', '--fast-png'],
    { cwd: emptyCwd, encoding: 'utf8' }
  );
  assert.equal(r1.status, 1, 'Whitespace-only --artifact-dir must exit 1');
  assert.match(r1.stderr, /Missing value for --artifact-dir/);
  assert.deepEqual(fs.readdirSync(emptyCwd), [], 'Nothing may be written into CWD when --artifact-dir is whitespace');

  const r2 = spawnSync(
    process.execPath,
    [BUILD_SHOWROOM_CLI, '--lang', '   ', '--artifact-dir', validDir, '--demo', '--fast-png'],
    { cwd: emptyCwd, encoding: 'utf8' }
  );
  assert.equal(r2.status, 1, 'Whitespace-only --lang must exit 1');
  assert.match(r2.stderr, /Missing value for --lang/);
});

test('AUD-250: stripFencedCodeBlocks supports ~~~ tilde fences and CommonMark backtick info strings; loadSkillMeta ignores # comments inside fences', () => {
  const bigTildeLines = Array.from({ length: 48 }, (_, i) => `# line ${i + 1}\n- ALWAYS run cmd ${i}`).join('\n');
  const tildeSkillMd = [
    '---',
    'name: tilde-demo',
    'description: Audits tilde fenced code blocks in skills. Use when checking markdown fences.',
    '---',
    '',
    '## Real Heading',
    '',
    '~~~bash',
    '# FAKE_TILDE_HEADING_TOKEN',
    '- ALWAYS do rigid thing without rationale',
    '- NEVER do another rigid thing',
    '- STRICTLY follow ungrounded rule',
    'write clean code',
    bigTildeLines,
    '~~~',
    '',
    'Verify with `node --test`.',
  ].join('\n');

  const nt = analyzeNegativeTransfer(tildeSkillMd);
  assert.equal(nt.findings.some((f) => f.id === 'PD_INLINE_CODE_DUMP'), true, '50+ line tilde fence must trigger PD_INLINE_CODE_DUMP');
  assert.equal(nt.findings.some((f) => f.id === 'NT_UNEXPLAINED_RIGID_CAPS'), false, 'Rigid lines inside ~~~ fence must not be scanned as prose');
  assert.equal(nt.findings.some((f) => f.id === 'NT_GENERIC_FILLER'), false, 'Generic filler inside ~~~ fence must not be scanned as prose');

  // CommonMark: backtick fence info string cannot contain backticks -> treated as prose, not opening a fence
  const backtickInfoMd = [
    '---',
    'name: info-check',
    'description: Checks backtick info strings. Use when validating CommonMark rules.',
    '---',
    '',
    '```js`bad',
    'write clean code',
    'Verify with `node --test`.',
  ].join('\n');
  const ntInfo = analyzeNegativeTransfer(backtickInfoMd);
  assert.equal(ntInfo.findings.some((f) => f.id === 'NT_GENERIC_FILLER'), true, 'Line with backtick in opening info string must not swallow following prose');

  // loadSkillMeta must NOT extract # comments from fenced code blocks into headings
  const tmpRoot = makeTempDir('wave10-aud250-');
  const skillDir = path.join(tmpRoot, 'comment-guard');
  fs.mkdirSync(skillDir, { recursive: true });
  fs.writeFileSync(
    path.join(skillDir, 'SKILL.md'),
    [
      '---',
      'name: comment-guard',
      'description: Validates database migrations safely. Use when auditing SQL schema migrations.',
      '---',
      '',
      '## Migration Workflow',
      '',
      '```bash',
      '# ZEBRA_QUANTUM_FENCE_COMMENT',
      'echo "ok"',
      '```',
      '',
      '~~~yaml',
      '## PLATYPUS_TILDE_FENCE_COMMENT',
      'key: value',
      '~~~',
      '',
      'Verify with `node --test`.',
    ].join('\n'),
    'utf8'
  );
  const evalFile = path.join(skillDir, 'evals.json');
  fs.writeFileSync(
    evalFile,
    JSON.stringify({
      positive: ['Validate SQL schema migrations'],
      negative: ['ZEBRA_QUANTUM_FENCE_COMMENT PLATYPUS_TILDE_FENCE_COMMENT'],
    }),
    'utf8'
  );
  const auditRes = auditSkill(skillDir, { skillsRoot: tmpRoot, evalFile });
  assert.equal(auditRes.ok, true);
  assert.deepEqual(
    auditRes.triggerEval.falsePositives,
    [],
    'Comments inside ``` or ~~~ fences must not pollute skill.headings or cause false positive triggers'
  );
});

test('AUD-249: symlinked/junctioned skill directories are discovered by auditAllSkills, loadSiblingSkills, and CLI batch mode', () => {
  const tmpDir = makeTempDir('wave10-aud249-');
  const externalDir = path.join(tmpDir, 'external');
  const skillsRoot = path.join(tmpDir, 'skills-root');
  fs.mkdirSync(path.join(externalDir, 'linked-alpha'), { recursive: true });
  fs.mkdirSync(path.join(externalDir, 'linked-beta'), { recursive: true });
  fs.mkdirSync(skillsRoot, { recursive: true });

  const sharedDesc = 'Generates deterministic API schema contracts and validates JSON payloads. Use when auditing REST schema contracts.';
  const mkMd = (name) =>
    [
      '---',
      `name: ${name}`,
      `description: ${sharedDesc}`,
      '---',
      '',
      '## Steps',
      'Verify with `node --test`.',
    ].join('\n');

  fs.writeFileSync(path.join(externalDir, 'linked-alpha', 'SKILL.md'), mkMd('linked-alpha'), 'utf8');
  fs.writeFileSync(path.join(externalDir, 'linked-beta', 'SKILL.md'), mkMd('linked-beta'), 'utf8');

  const linkType = process.platform === 'win32' ? 'junction' : 'dir';
  fs.symlinkSync(path.join(externalDir, 'linked-alpha'), path.join(skillsRoot, 'linked-alpha'), linkType);
  fs.symlinkSync(path.join(externalDir, 'linked-beta'), path.join(skillsRoot, 'linked-beta'), linkType);
  // Add a broken symlink to ensure isDirectoryEntry handles ENOENT safely without throwing
  fs.symlinkSync(path.join(externalDir, 'does-not-exist'), path.join(skillsRoot, 'broken-link'), linkType);

  const allRes = auditAllSkills(skillsRoot);
  assert.equal(allRes.total, 2, 'auditAllSkills must discover both symlinked/junctioned skills and ignore broken symlink');
  assert.deepEqual(
    allRes.results.map((r) => r.slug).sort(),
    ['linked-alpha', 'linked-beta']
  );

  // loadSiblingSkills must include symlinked sibling and report TRIG_SIBLING_COLLISION
  const singleRes = auditSkill('linked-alpha', { skillsRoot });
  assert.equal(
    singleRes.findings.some((f) => f.id === 'TRIG_SIBLING_COLLISION'),
    true,
    'loadSiblingSkills must load symlinked/junctioned sibling skills for collision detection'
  );

  // CLI batch detection must recognize a directory containing only symlinked/junctioned skills
  const cliRes = spawnSync(
    process.execPath,
    [AUDIT_SKILL_CLI, skillsRoot, '--json'],
    { cwd: tmpDir, encoding: 'utf8' }
  );
  assert.equal(cliRes.status, 0, `Expected exit 0, stderr: ${cliRes.stderr}`);
  const parsed = JSON.parse(cliRes.stdout);
  assert.equal(parsed.total, 2, 'CLI batch mode must audit symlinked/junctioned skills');
});

test('AUD-251: auditAllSkills validates skillsRoot safely; CLI rejects unknown flags and avoids CWD batch hijack of bare slugs', () => {
  for (const badRoot of [null, 123, '', '   ', {}]) {
    const res = auditAllSkills(badRoot);
    assert.deepEqual(res, { ok: false, total: 0, averageScore: 0, results: [] });
  }

  const tmpDir = makeTempDir('wave10-aud251-');

  // Unknown flags must fail with exit code 1 instead of being silently ignored
  const typoRootRes = spawnSync(
    process.execPath,
    [AUDIT_SKILL_CLI, '--all', '--skill-root', tmpDir],
    { cwd: tmpDir, encoding: 'utf8' }
  );
  assert.equal(typoRootRes.status, 1, 'Unknown flag --skill-root must exit 1');
  assert.match(typoRootRes.stderr, /Unknown flag/);

  const typoStrictRes = spawnSync(
    process.execPath,
    [AUDIT_SKILL_CLI, '--strct', 'my-skill'],
    { cwd: tmpDir, encoding: 'utf8' }
  );
  assert.equal(typoStrictRes.status, 1, 'Unknown flag --strct must exit 1');
  assert.match(typoStrictRes.stderr, /Unknown flag/);

  // Bare slug present in --skills-root must NOT be hijacked into batch mode by a same-named CWD folder
  const fakeCwd = path.join(tmpDir, 'cwd');
  const customRoot = path.join(tmpDir, 'custom-root');
  fs.mkdirSync(path.join(fakeCwd, 'my-skill', 'nested-batch-child'), { recursive: true });
  fs.mkdirSync(path.join(customRoot, 'my-skill'), { recursive: true });

  fs.writeFileSync(
    path.join(fakeCwd, 'my-skill', 'nested-batch-child', 'SKILL.md'),
    [
      '---',
      'name: nested-batch-child',
      'description: Decoy batch child in CWD. Use when testing CWD batch hijack prevention.',
      '---',
      'Verify with `node --test`.',
    ].join('\n'),
    'utf8'
  );
  fs.writeFileSync(
    path.join(customRoot, 'my-skill', 'SKILL.md'),
    [
      '---',
      'name: my-skill',
      'description: Target skill inside custom skills root. Use when testing bare slug resolution.',
      '---',
      'Verify with `node --test`.',
    ].join('\n'),
    'utf8'
  );

  const bareRes = spawnSync(
    process.execPath,
    [AUDIT_SKILL_CLI, 'my-skill', '--skills-root', customRoot, '--json'],
    { cwd: fakeCwd, encoding: 'utf8' }
  );
  assert.equal(bareRes.status, 0, `Expected exit 0, stderr: ${bareRes.stderr}`);
  const bareJson = JSON.parse(bareRes.stdout);
  assert.equal(bareJson.slug, 'my-skill', 'Bare slug existing in --skills-root must audit that single skill');
  assert.equal(Array.isArray(bareJson.results), false, 'Must not be hijacked into batch output from CWD');
});
