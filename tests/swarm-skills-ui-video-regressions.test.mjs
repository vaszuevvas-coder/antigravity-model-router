import test from 'node:test';
import { registerSuiteLifecycle } from './helpers/router-test-env.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';

import {
  buildFfmpegMixArgs,
  resolveCueAudioAsset,
} from '../skills/programmatic-video-studio/scripts/compose-video-sfx.mjs';
import {
  captureHtmlTimelineSnapshots,
  lintVideoCompositionContent,
  lintVideoCompositionPath,
} from '../skills/programmatic-video-studio/scripts/lint-video-composition.mjs';
import {
  buildSyncedMotionSfxCues,
  computeCameraTransform,
  generateMotionScaffoldHtml,
} from '../skills/programmatic-video-studio/scripts/motion-rig-kit.mjs';
import {
  auditUiContent,
  auditUiViewports,
  computeWcagContrastRatio,
} from '../skills/ui-ux-design-system/scripts/audit-ui.mjs';
import {
  generateShowroomHtml,
  generateShowroomVisualPreviews,
} from '../skills/ui-ux-design-system/scripts/build-showroom.mjs';
import { searchOpenMedia } from '../skills/ui-ux-design-system/scripts/fetch-open-media.mjs';
import {
  buildSafeHeadlessScreenshotArgs,
  fetchWebReferencesBatch,
  readResponseBufferLimited,
  readResponseJsonLimited,
} from '../skills/ui-ux-design-system/scripts/fetch-web-refs.mjs';

const REPO_ROOT = process.cwd();

function mkTmpDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function runCli(scriptRelPath, args = [], opts = {}) {
  const absScript = path.resolve(REPO_ROOT, scriptRelPath);
  try {
    const stdout = execFileSync(process.execPath, [absScript, ...args], {
      encoding: 'utf8',
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
      timeout: 15000,
      ...opts,
    });
    return { status: 0, stdout, stderr: '' };
  } catch (err) {
    return {
      status: typeof err.status === 'number' ? err.status : 1,
      stdout: String(err.stdout || ''),
      stderr: String(err.stderr || ''),
    };
  }
}

// ---------------------------------------------------------------------------
// 1. compose-video-sfx.mjs (AUD-293, AUD-292)
// ---------------------------------------------------------------------------
test('AUD-293 & AUD-292: resolveCueAudioAsset rejects directory/non-string cue.file; buildFfmpegMixArgs sets -ar 48000 on video-mux AAC', () => {
  const tmp = mkTmpDir('swarm-sfx-');
  try {
    const dirRes = resolveCueAudioAsset(
      { kind: 'click', timeSec: 0.5, file: tmp },
      { outDir: tmp, preferEarshot: false }
    );
    assert.equal(dirRes.ok, true);
    assert.notEqual(dirRes.engine, 'local_file', 'directory path must not be treated as local_file');
    assert.equal(fs.statSync(dirRes.filePath).isFile(), true);

    const nonStrRes = resolveCueAudioAsset(
      { kind: 'pop', timeSec: 1.0, file: 12345 },
      { outDir: tmp, preferEarshot: false }
    );
    assert.equal(nonStrRes.ok, true);
    assert.notEqual(nonStrRes.engine, 'local_file');

    const mux = buildFfmpegMixArgs({
      videoPath: 'in.mp4',
      outputVideoPath: 'out.mp4',
      cueFiles: [{ filePath: dirRes.filePath, timeSec: 0.5 }],
    });
    assert.equal(mux.ok, true);
    const arIdx = mux.args.indexOf('-ar');
    assert.notEqual(arIdx, -1, 'video-mux AAC branch must include -ar');
    assert.equal(mux.args[arIdx + 1], '48000', 'video-mux AAC branch must resample loudnorm output to 48000 Hz');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 2. lint-video-composition.mjs (AUD-226, AUD-772, AUD-225, AUD-421, AUD-422, AUD-423)
// ---------------------------------------------------------------------------
test('AUD-226 & AUD-772: JSX self-closing /> comment stripping and string-aware interpolate() paren scanner', () => {
  const jsxWithComment = `
import { AbsoluteFill, Sequence, interpolate, useCurrentFrame } from 'remotion';

registerSuiteLifecycle(test);
export const Demo = () => {
  const frame = useCurrentFrame();
  const op = interpolate(frame, [0, 30], [0, 1], { extrapolateLeft: 'clamp', extrapolateRight: 'clamp' });
  const label = interpolate(frame, [0, 10], [0, 1], { easing: (t) => (")") ? t : t, extrapolateRight: 'clamp' });
  return (
    <AbsoluteFill style={{ opacity: op }}>
      <Sequence from={0} /> // Math.random() should be stripped
      <Sequence from={10} /> /* Math.random() block comment should be stripped */
    </AbsoluteFill>
  );
};
`;
  const report = lintVideoCompositionContent(jsxWithComment, 'Demo.tsx');
  assert.equal(report.mode, 'remotion');
  assert.equal(
    report.findings.some((f) => f.ruleId === 'nondeterministic-random'),
    false,
    'Comments after JSX self-closing /> must be stripped without triggering false-positive Math.random()'
  );
  assert.equal(
    report.findings.some((f) => f.ruleId === 'remotion-unclamped-interpolate'),
    false,
    'Parentheses inside string literals inside interpolate() must not truncate paren scanning'
  );
});

test('AUD-225, AUD-421, AUD-422, AUD-423: truncation reporting, directory/null guards, and snapshot failure status', () => {
  const tmp = mkTmpDir('swarm-lint-');
  try {
    // AUD-422 & AUD-225: directory named demo.html, null options, undefined htmlPath
    const dirNamedHtml = path.join(tmp, 'demo.html');
    fs.mkdirSync(dirNamedHtml);
    assert.deepEqual(captureHtmlTimelineSnapshots(dirNamedHtml, null), {
      ok: false,
      error: 'html_not_found',
      snapshots: [],
    });
    assert.deepEqual(captureHtmlTimelineSnapshots(undefined, {}), {
      ok: false,
      error: 'html_not_found',
      snapshots: [],
    });
    assert.deepEqual(captureHtmlTimelineSnapshots(null, null), {
      ok: false,
      error: 'html_not_found',
      snapshots: [],
    });
    assert.equal(lintVideoCompositionPath(null).ok, false);
    assert.equal(lintVideoCompositionPath('').error, 'path_not_found');

    // AUD-421: scan truncation warning when maxFiles is exceeded + higher default limit
    const scanDir = path.join(tmp, 'scan');
    fs.mkdirSync(scanDir);
    for (let i = 0; i < 4; i++) {
      fs.writeFileSync(
        path.join(scanDir, `comp-${i}.html`),
        '<!doctype html><html><body><div data-composition-id="c">Hi</div></body></html>',
        'utf8'
      );
    }
    const capped = lintVideoCompositionPath(scanDir, { maxFiles: 2 });
    assert.equal(capped.filesScanned, 2);
    assert.equal(capped.truncated, true);
    assert.equal(
      capped.warnings.some((w) => w.ruleId === 'scan-truncated'),
      true,
      'must emit scan-truncated warning when maxFiles is reached'
    );

    // AUD-423 & AUD-225: captureHtmlTimelineSnapshots returns ok:false + errors when browser fails
    const validHtml = path.join(tmp, 'valid.html');
    fs.writeFileSync(
      validHtml,
      '<!doctype html><html><body><div data-composition-id="demo">OK</div></body></html>',
      'utf8'
    );
    const failedSnap = captureHtmlTimelineSnapshots(validHtml, {
      timestampsSec: [0, 1],
      outDir: path.join(tmp, 'snaps'),
      browserExe: path.join(tmp, 'nonexistent-browser-bin'),
    });
    assert.equal(failedSnap.ok, false);
    assert.equal(failedSnap.snapshots.length, 0);
    assert.ok(Array.isArray(failedSnap.errors) && failedSnap.errors.length === 2);

    // Verify CLI source exits non-zero when snapRes && !snapRes.ok (AUD-423)
    const cliSrc = fs.readFileSync(
      path.resolve(REPO_ROOT, 'skills/programmatic-video-studio/scripts/lint-video-composition.mjs'),
      'utf8'
    );
    assert.match(cliSrc, /hasSnapshotFailures\s*=\s*Boolean\(snapRes\s*&&\s*!snapRes\.skipped\s*&&\s*!snapRes\.ok\)/);
    assert.match(cliSrc, /\[SNAPSHOT ERROR\]/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 3. motion-rig-kit.mjs (AUD-434, AUD-432, AUD-431, AUD-433)
// ---------------------------------------------------------------------------
test('AUD-434, AUD-432, AUD-431, AUD-433: camera defaults, prototype-safe SFX map, script src control-char filter, duration scaling', () => {
  // AUD-434
  const camZero = computeCameraTransform({ stageWidth: 0, stageHeight: 0, zoom: 1.5 });
  assert.equal(Number.isFinite(camZero.tx), true);
  assert.equal(Number.isFinite(camZero.ty), true);
  assert.equal(camZero.cssTransform.includes('NaN'), false);
  assert.equal(camZero.hudTarget.x, 960);
  assert.equal(camZero.hudTarget.y, 540);

  const camBad = computeCameraTransform({ stageWidth: 'bad', stageHeight: 'bad', zoom: 1.2 });
  assert.equal(camBad.cssTransform.includes('NaN'), false);
  assert.equal(camBad.hudTarget.x, 960);
  assert.equal(camBad.hudTarget.y, 540);

  // AUD-432
  const cues = buildSyncedMotionSfxCues([
    { type: 'constructor', timeSec: 0.5, x: '' },
    { type: '__proto__', timeSec: 1.2, x: null },
  ]);
  assert.equal(cues.length, 2);
  for (const c of cues) {
    assert.equal(c.kind, 'click');
    assert.equal(Number.isFinite(c.gain), true);
    assert.equal(c.pan, 0, 'empty/null x must default to stage center (pan=0)');
  }

  // AUD-431
  const ctrlBypass = generateMotionScaffoldHtml({
    gsapSrc: '\x01data:text/javascript,alert(1)',
  });
  assert.equal(ctrlBypass.html.includes('<script src='), false, 'leading C0 control char must be blocked');

  const tabBypass = generateMotionScaffoldHtml({
    gsapSrc: 'da\tta:text/javascript,alert(1)',
  });
  assert.equal(tabBypass.html.includes('<script src='), false, 'embedded tab in data: URI must be blocked');

  const validGsap = generateMotionScaffoldHtml({
    gsapSrc: 'https://cdn.example/gsap.min.js',
  });
  assert.equal(validGsap.html.includes('<script src="https://cdn.example/gsap.min.js"></script>'), true);

  // AUD-433
  const shortComp = generateMotionScaffoldHtml({ durationSec: 3.0 });
  assert.equal(shortComp.durationSec, 3.0);
  assert.ok(shortComp.sfxCues.length > 0);
  for (const cue of shortComp.sfxCues) {
    assert.ok(cue.timeSec >= 0 && cue.timeSec <= 3.0, `short duration cue ${cue.timeSec} must be <= 3.0`);
  }
  assert.match(shortComp.html, /\(realT\s*\/\s*CFG\.durationSec\)\s*\*\s*6\.0/);

  const longComp = generateMotionScaffoldHtml({ durationSec: 12.0 });
  const maxLongCue = Math.max(...longComp.sfxCues.map((c) => c.timeSec));
  assert.ok(maxLongCue > 6.0 && maxLongCue <= 12.0, `long duration cues should scale past 6s (got max=${maxLongCue})`);
});

// ---------------------------------------------------------------------------
// 4. audit-ui.mjs (AUD-231, AUD-232, AUD-233, AUD-230)
// ---------------------------------------------------------------------------
test('AUD-231 & AUD-232: transparent hex alpha, multi-:root contrast/drift, and scrubbed scripts/comments', () => {
  // AUD-231: transparent 4/8-digit hex returns null
  assert.equal(computeWcagContrastRatio('#00000000', '#ffffff'), null);
  assert.equal(computeWcagContrastRatio('#0000', '#ffffff'), null);
  assert.ok(computeWcagContrastRatio('#000000ff', '#ffffff') >= 20);

  const multiRootCss = `
:root { --bg-canvas: #00000000; --a1: #111111; --a2: #222222; --a3: #333333; --a4: #444444; --a5: #555555; }
:root { --bg-canvas: #eeeeee; --text-primary: #dddddd; --b1: #666666; --b2: #777777; --b3: #888888; --b4: #999999; --b5: #aaaaaa; }
body { background: var(--bg-canvas); color: var(--text-primary); }
`;
  const rootAudit = auditUiContent(multiRootCss, 'tokens.css');
  assert.equal(
    rootAudit.findings.some((f) => f.ruleId === 'low-root-contrast'),
    true,
    'second :root block low contrast must be detected'
  );
  assert.equal(
    rootAudit.findings.some((f) => f.ruleId === 'untokenized-hardcoded-colors' || f.ruleId === 'excess-raw-hex-drift'),
    false,
    'hexes inside second :root block must not be counted as raw hex drift'
  );

  // AUD-232: script blocks & comments with apostrophes must not trigger false positives
  const htmlWithScriptAndComment = `<!doctype html>
<html>
<head>
  <style>
    /* transition: all; #0d1117 #00f2fe */
    :root { --bg: #ffffff; --text: #111111; }
    body { background: var(--bg); color: var(--text); }
  </style>
</head>
<body>
  <!-- <div title="don't break" onclick="x()">commented out -->
  <button type="button">Clean CTA</button>
  <script>
    const legacy = "#0d1117 #00f2fe";
    const snippet = '<div onclick="run()">not markup</div>';
  </script>
</body>
</html>`;
  const cleanAudit = auditUiContent(htmlWithScriptAndComment, 'index.html');
  assert.equal(cleanAudit.findings.some((f) => f.ruleId === 'legacy-preset-clone'), false);
  assert.equal(cleanAudit.findings.some((f) => f.ruleId === 'clickable-non-semantic'), false);
  assert.equal(cleanAudit.findings.some((f) => f.ruleId === 'transition-all'), false);
});

test('AUD-233 & AUD-230: auditUiViewports SSRF/URL validation and CLI file:// --viewports handling', async () => {
  // AUD-233
  const badUrl = await auditUiViewports('http://[::1');
  assert.equal(badUrl.ok, false);
  assert.equal(badUrl.error, 'invalid_url');

  for (const metaUrl of [
    'http://169.254.169.254/latest/meta-data/',
    'http://metadata.google.internal/computeMetadata/v1/',
    'http://[fd00:ec2::254]/latest/meta-data/',
    'http://100.100.100.200/latest/meta-data/',
  ]) {
    const res = await auditUiViewports(metaUrl);
    assert.equal(res.ok, false, `must block ${metaUrl}`);
    assert.equal(res.error, 'blocked_metadata_url');
  }

  // AUD-230: CLI file:// URL converted via fileURLToPath for auditUiPath
  const tmp = mkTmpDir('swarm-audit-fileurl-');
  try {
    const htmlFile = path.join(tmp, 'index.html');
    fs.writeFileSync(
      htmlFile,
      '<!doctype html><html><head><style>:root{--bg:#fff;--text:#111}body{background:var(--bg);color:var(--text)}</style></head><body><main><h1>Hello</h1></main></body></html>',
      'utf8'
    );
    const fileUrl = pathToFileURL(htmlFile).href;
    const cli = runCli('skills/ui-ux-design-system/scripts/audit-ui.mjs', [fileUrl, '--json']);
    assert.equal(cli.status, 0);
    const parsed = JSON.parse(cli.stdout);
    assert.equal(parsed.filesScanned, 1);
    assert.notEqual(parsed.error, 'path_not_found');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 5. build-showroom.mjs (AUD-164, AUD-165)
// ---------------------------------------------------------------------------
test('AUD-164 & AUD-165: UNC referenceImage blocked, empty CLI flags rejected, relative outputDir normalized', () => {
  // AUD-164
  const uncWin = generateShowroomHtml({
    variants: [
      { id: 'A', label: 'WinUNC', referenceImage: '\\\\attacker.example\\share\\probe.png' },
      { id: 'B', label: 'PosixUNC', referenceImage: '//attacker.example/share/probe.png' },
    ],
  });
  assert.equal(uncWin.ok, true);
  assert.equal(uncWin.html.includes('attacker.example'), false, 'UNC paths must be rejected');

  // AUD-165: empty --artifact-dir= and --lang= exit 1
  const emptyArtifactCli = runCli('skills/ui-ux-design-system/scripts/build-showroom.mjs', ['--artifact-dir=']);
  assert.equal(emptyArtifactCli.status, 1);
  assert.equal(JSON.parse(emptyArtifactCli.stderr).ok, false);

  const emptyLangCli = runCli('skills/ui-ux-design-system/scripts/build-showroom.mjs', ['--lang=']);
  assert.equal(emptyLangCli.status, 1);
  assert.equal(JSON.parse(emptyLangCli.stderr).ok, false);

  // AUD-165: generateShowroomVisualPreviews rejects empty outputDir and normalizes relative outputDir
  assert.equal(generateShowroomVisualPreviews({}, '').ok, false);
  assert.equal(generateShowroomVisualPreviews({}, null).ok, false);

  const tmp = mkTmpDir('swarm-showroom-rel-');
  const prevCwd = process.cwd();
  try {
    process.chdir(tmp);
    const relOut = path.join('rel', 'out');
    const prev = generateShowroomVisualPreviews(
      { variants: [{ id: 'A', label: 'VarA' }] },
      relOut,
      { fastPng: true, lang: 'en' }
    );
    assert.equal(prev.ok, true);
    assert.equal(path.isAbsolute(prev.overviewScreenshot), true);
    assert.equal(path.isAbsolute(prev.screenshots[0]), true);
    assert.equal(prev.carouselMarkdown.includes('(/rel/out/'), false, 'carouselMarkdown must not emit unnormalized root-relative (/rel/out/...) links');
    assert.equal(prev.carouselMarkdown.includes(tmp.replace(/\\/g, '/')), true, 'carouselMarkdown must include resolved absolute tmp path');
  } finally {
    process.chdir(prevCwd);
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 6. fetch-open-media.mjs (AUD-351, AUD-352, AUD-350)
// ---------------------------------------------------------------------------
test('AUD-351, AUD-352, AUD-350: audio ext inference, Wikimedia license filtering, and downloadErrors reporting', async () => {
  const tmp = mkTmpDir('swarm-media-');
  try {
    // AUD-351: audio/mp4 -> .m4a, audio/aac -> .aac, .webm + octet-stream -> .webm
    const audioFetch = async (url) => {
      if (url.startsWith('https://api.openverse.org/')) {
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          async text() {
            return JSON.stringify({
              results: [
                { id: '1', title: 'Clip MP4', creator: 'A', license: 'cc0', url: 'https://cdn.example.org/audio/1' },
                { id: '2', title: 'Clip AAC', creator: 'B', license: 'cc0', url: 'https://cdn.example.org/audio/2' },
                { id: '3', title: 'Clip WebM', creator: 'C', license: 'cc0', url: 'https://cdn.example.org/audio/clip.webm' },
              ],
            });
          },
        };
      }
      if (url.endsWith('/audio/1')) {
        return { ok: true, status: 200, headers: new Headers({ 'content-type': 'audio/mp4' }), async arrayBuffer() { return Buffer.from('mp4bytes'); } };
      }
      if (url.endsWith('/audio/2')) {
        return { ok: true, status: 200, headers: new Headers({ 'content-type': 'audio/aac' }), async arrayBuffer() { return Buffer.from('aacbytes'); } };
      }
      return { ok: true, status: 200, headers: new Headers({ 'content-type': 'application/octet-stream' }), async arrayBuffer() { return Buffer.from('webmbytes'); } };
    };

    const audioOut = path.join(tmp, 'audio');
    const audioRes = await searchOpenMedia({
      query: 'whoosh',
      mediaType: 'audio',
      download: true,
      outDir: audioOut,
      fetchImpl: audioFetch,
    });
    assert.equal(audioRes.ok, true);
    assert.equal(audioRes.downloadedFiles.length, 3);
    assert.equal(audioRes.downloadedFiles[0].endsWith('.m4a'), true);
    assert.equal(audioRes.downloadedFiles[1].endsWith('.aac'), true);
    assert.equal(audioRes.downloadedFiles[2].endsWith('.webm'), true);

    // AUD-352: Wikimedia fallback filters out CC BY-SA, CC BY-NC-ND, GFDL, Fair use, unspecified CC
    const wikiFetch = async (url) => {
      if (url.startsWith('https://api.openverse.org/')) {
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          async text() { return JSON.stringify({ results: [] }); },
        };
      }
      return {
        ok: true,
        status: 200,
        headers: new Headers({ 'content-type': 'application/json' }),
        async text() {
          return JSON.stringify({
            query: {
              pages: {
                1: { pageid: 1, title: 'File:OkBy.jpg', imageinfo: [{ url: 'https://upload.wikimedia.org/ok-by.jpg', mime: 'image/jpeg', extmetadata: { LicenseShortName: { value: 'CC BY 4.0' } } }] },
                2: { pageid: 2, title: 'File:OkCc0.jpg', imageinfo: [{ url: 'https://upload.wikimedia.org/ok-cc0.jpg', mime: 'image/jpeg', extmetadata: { LicenseShortName: { value: 'CC0' } } }] },
                3: { pageid: 3, title: 'File:BadSa.jpg', imageinfo: [{ url: 'https://upload.wikimedia.org/bad-sa.jpg', mime: 'image/jpeg', extmetadata: { LicenseShortName: { value: 'CC BY-SA 4.0' } } }] },
                4: { pageid: 4, title: 'File:BadNcNd.jpg', imageinfo: [{ url: 'https://upload.wikimedia.org/bad-ncnd.jpg', mime: 'image/jpeg', extmetadata: { LicenseShortName: { value: 'CC BY-NC-ND 4.0' } } }] },
                5: { pageid: 5, title: 'File:BadGfdl.jpg', imageinfo: [{ url: 'https://upload.wikimedia.org/bad-gfdl.jpg', mime: 'image/jpeg', extmetadata: { LicenseShortName: { value: 'GFDL' } } }] },
                6: { pageid: 6, title: 'File:BadFair.jpg', imageinfo: [{ url: 'https://upload.wikimedia.org/bad-fair.jpg', mime: 'image/jpeg', extmetadata: { LicenseShortName: { value: 'Fair use' } } }] },
                7: { pageid: 7, title: 'File:BadUnknown.jpg', imageinfo: [{ url: 'https://upload.wikimedia.org/bad-cc.jpg', mime: 'image/jpeg', extmetadata: {} }] },
              },
            },
          });
        },
      };
    };

    const wikiRes = await searchOpenMedia({ query: 'cafe', fetchImpl: wikiFetch });
    assert.equal(wikiRes.ok, true);
    assert.equal(wikiRes.source, 'wikimedia_commons');
    assert.equal(wikiRes.items.length, 2);
    assert.deepEqual(
      wikiRes.items.map((x) => x.license).sort(),
      ['CC BY 4.0', 'CC0']
    );

    // AUD-350: downloadErrors recorded when downloads fail
    const failFetch = async (url) => {
      if (url.startsWith('https://api.openverse.org/')) {
        return {
          ok: true,
          status: 200,
          headers: new Headers({ 'content-type': 'application/json' }),
          async text() {
            return JSON.stringify({
              results: [
                { id: '1', title: 'BadMime', creator: 'A', license: 'cc0', url: 'https://cdn.example.org/img/1.png' },
                { id: '2', title: 'ThrowStream', creator: 'B', license: 'cc0', url: 'https://cdn.example.org/img/2.png' },
              ],
            });
          },
        };
      }
      if (url.endsWith('/1.png')) {
        return { ok: true, status: 200, headers: new Headers({ 'content-type': 'text/html' }), async arrayBuffer() { return Buffer.from('<html/>'); } };
      }
      return { ok: true, status: 200, headers: new Headers({ 'content-type': 'image/png' }), async arrayBuffer() { throw new Error('disk_stream_boom'); } };
    };
    const failRes = await searchOpenMedia({
      query: 'sky',
      download: true,
      outDir: path.join(tmp, 'fail'),
      fetchImpl: failFetch,
    });
    assert.equal(failRes.ok, false);
    assert.equal(failRes.error, 'all_downloads_failed');
    assert.ok(Array.isArray(failRes.downloadErrors) && failRes.downloadErrors.length === 2);
    assert.match(failRes.downloadErrors[0].reason, /disallowed_content_type/);
    assert.match(failRes.downloadErrors[1].reason, /disk_stream_boom/);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 7. fetch-web-refs.mjs (AUD-300, AUD-301, AUD-302, AUD-303, AUD-304)
// ---------------------------------------------------------------------------
test('AUD-300 & AUD-301: non-finite/overflow timeoutMs and text()-only response fallback', async () => {
  const delayedTextRes = {
    async text() {
      await new Promise((r) => setTimeout(r, 25));
      return JSON.stringify({ ok: true, value: 'hello' });
    },
  };
  const jsonInf = await readResponseJsonLimited(delayedTextRes, 1024, { timeoutMs: Infinity });
  assert.deepEqual(jsonInf, { ok: true, value: 'hello' });

  const jsonOverflow = await readResponseJsonLimited(delayedTextRes, 1024, { timeoutMs: 3_000_000_000 });
  assert.deepEqual(jsonOverflow, { ok: true, value: 'hello' });

  const bufTextOnly = await readResponseBufferLimited(
    { async text() { return 'abcdef123456'; } },
    6,
    { timeoutMs: Infinity }
  );
  assert.equal(bufTextOnly.toString('utf8'), 'abcdef');
});

test('AUD-302, AUD-303, AUD-304: IPv6 host-resolver bracketing, atomic cache + pruning, and gpuDistill guard/lang', async () => {
  // AUD-302: IPv6 bracket formatting in buildSafeHeadlessScreenshotArgs
  const ipv6Args = buildSafeHeadlessScreenshotArgs({
    hostname: 'example.com',
    resolvedIp: '2001:db8::1',
    tmpProfileDir: '/tmp/prof',
    outPngPath: '/tmp/out.png',
    targetUrl: 'https://example.com/',
  });
  assert.ok(
    ipv6Args.includes('--host-resolver-rules=MAP example.com [2001:db8::1], MAP * ~NOTFOUND'),
    'IPv6 resolvedIp must be bracketed in --host-resolver-rules'
  );

  // AUD-303 & AUD-304: atomic cache + expired entry pruning + gpuDistill empty-metadata guard & lang forwarding
  const tmp = mkTmpDir('swarm-webrefs-');
  try {
    const cacheDir = path.join(tmp, 'cache');
    const artifactDir = path.join(tmp, 'art');
    fs.mkdirSync(cacheDir, { recursive: true });
    // Seed an expired cache entry to verify pruning
    fs.writeFileSync(
      path.join(cacheDir, 'expired00000000.json'),
      JSON.stringify({ cachedAt: 1, cachedImageFile: 'expired00000000.png' }),
      'utf8'
    );
    fs.writeFileSync(path.join(cacheDir, 'expired00000000.png'), Buffer.from('old'));

    const distillCalls = [];
    const mockGpuMod = {
      async distillText(req) {
        distillCalls.push(req);
        return { ok: true, digest: 'Distilled summary' };
      },
    };

    const htmlFetchEmpty = async () => ({
      ok: true,
      status: 200,
      url: 'https://empty.example.org/',
      headers: new Headers({ 'content-type': 'text/html' }),
      async text() { return '<!doctype html><html><head></head><body></body></html>'; },
    });

    await fetchWebReferencesBatch(['https://empty.example.org/'], {
      artifactDir,
      cacheDir,
      cacheTtlMs: 60_000,
      fastPng: true,
      gpuDistill: true,
      lang: 'ru',
      fetchImpl: htmlFetchEmpty,
      gpuModImpl: mockGpuMod,
    });
    assert.equal(distillCalls.length, 0, 'gpuDistill must not call distillText on empty metadata/cssVars');
    assert.equal(fs.existsSync(path.join(cacheDir, 'expired00000000.json')), false, 'expired cache JSON must be pruned');
    assert.equal(fs.existsSync(path.join(cacheDir, 'expired00000000.png')), false, 'expired cache PNG must be pruned');
    assert.equal(
      fs.readdirSync(cacheDir).some((f) => f.endsWith('.tmp')),
      false,
      'atomic cache write must not leave .tmp files behind'
    );

    const htmlFetchWithMeta = async () => ({
      ok: true,
      status: 200,
      url: 'https://meta.example.org/',
      headers: new Headers({ 'content-type': 'text/html' }),
      async text() {
        return '<!doctype html><html><head><title>Studio Grid</title><meta name="description" content="Editorial grid layout"></head><body></body></html>';
      },
    });
    const resMeta = await fetchWebReferencesBatch(['https://meta.example.org/'], {
      artifactDir: path.join(tmp, 'art2'),
      cacheDir,
      noCache: true,
      fastPng: true,
      gpuDistill: true,
      lang: 'ru',
      timeoutMs: 4000,
      fetchImpl: htmlFetchWithMeta,
      gpuModImpl: mockGpuMod,
    });
    assert.equal(resMeta.ok, true);
    assert.equal(distillCalls.length, 1, 'gpuDistill should run when metadata is non-empty and notesSummary is empty');
    assert.equal(distillCalls[0].lang, 'ru', 'gpuDistill must forward batchLang');
    assert.equal(distillCalls[0].timeoutMs, 4000);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 8. query-ux-matrix.mjs (AUD-307)
// ---------------------------------------------------------------------------
test('AUD-307: CLI --init-design-md without directory argument exits 1 with explicit error', () => {
  const res1 = runCli('skills/ui-ux-design-system/scripts/query-ux-matrix.mjs', ['--init-design-md', '--overwrite']);
  assert.equal(res1.status, 1);
  assert.equal(JSON.parse(res1.stderr).error, 'missing_init_dir');

  const res2 = runCli('skills/ui-ux-design-system/scripts/query-ux-matrix.mjs', ['--init-design-md=']);
  assert.equal(res2.status, 1);
  assert.equal(JSON.parse(res2.stderr).error, 'missing_init_dir');
});
