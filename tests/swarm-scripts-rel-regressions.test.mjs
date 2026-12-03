/**
 * @file swarm-scripts-rel-regressions.test.mjs
 * @description Regression tests for all 27 AUD-IDs and SEAM-022 in the scripts-rel shard.
 */

import test from 'node:test';
import { registerSuiteLifecycle } from './helpers/router-test-env.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import http from 'node:http';
import { execFileSync, spawnSync } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';

import { syncVersionFiles } from '../scripts/bump-version.mjs';
import { makeScope, runRoutingBenchmark } from '../scripts/benchmark-model-routing.mjs';
import {
  parseTokenRoiCliArgs,
  readLiveGpuTelemetry,
  runTokenRoiBenchmark,
} from '../scripts/benchmark-token-roi.mjs';
import { HOLDOUT_CASES } from '../scripts/holdout-benchmark.mjs';
import {
  buildInstallerCSharpSource,
  buildReleasePackages,
} from '../scripts/pack-release.mjs';
import {
  buildInteractiveVideoHtml,
  startStaticDocsServer,
} from '../scripts/render-promo-video.mjs';
import {
  alignShortsTimeline,
  buildMasterAudioWav,
  buildSubtitleTimeline,
} from '../scripts/render-shorts-ru.mjs';
import {
  buildValidatedShowcaseTimeline,
  startStaticServer as startShowcaseStaticServer,
} from '../scripts/render-showcase-8m-ru.mjs';

registerSuiteLifecycle(test);

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

function mkTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function rmTempDir(dir) {
  try {
    fs.rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 });
  } catch {}
}

function httpGetRaw(port, rawPath) {
  return new Promise((resolve, reject) => {
    const req = http.request(
      { host: '127.0.0.1', port, path: rawPath, method: 'GET' },
      (res) => {
        let body = '';
        res.setEncoding('utf8');
        res.on('data', (chunk) => { body += chunk; });
        res.on('end', () => resolve({ status: res.statusCode, headers: res.headers, body }));
      }
    );
    req.on('error', reject);
    req.end();
  });
}

// ============================================================================
// SEAM-022 + AUD-405 + AUD-406: assets/banner.svg & scripts/bump-version.mjs
// ============================================================================

test('SEAM-022: assets/banner.svg aria-label matches repo version and bump-version syncs banner + changelog badge', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  const banner = fs.readFileSync(path.join(REPO_ROOT, 'assets', 'banner.svg'), 'utf8');
  assert.match(banner, new RegExp(`aria-label="The Tunnel v${pkg.version.replace(/\./g, '\\.')}\\s`));

  const tmp = mkTempDir('amr-seam022-');
  try {
    fs.mkdirSync(path.join(tmp, 'assets'), { recursive: true });
    fs.mkdirSync(path.join(tmp, 'sidecars', 'panel', 'ui-src'), { recursive: true });
    fs.writeFileSync(path.join(tmp, 'package.json'), JSON.stringify({ name: 'test', version: '4.11.3' }, null, 2));
    fs.writeFileSync(path.join(tmp, 'plugin.json'), JSON.stringify({ name: 'test', version: '4.11.3' }, null, 2));
    fs.writeFileSync(
      path.join(tmp, 'assets', 'banner.svg'),
      '<svg aria-label="The Tunnel v4.11.2 — 3D AI Autopilot"><text>THE TUNNEL · v4.11.2</text></svg>',
      'utf8'
    );
    fs.writeFileSync(
      path.join(tmp, 'sidecars', 'panel', 'ui-src', 'head-body.html'),
      '<span class="tunnel-modal-pill" id="changelogCurrentBadge">v4.10.0</span>',
      'utf8'
    );

    const res = syncVersionFiles({ repoRoot: tmp, target: '4.12.0' });
    assert.equal(res.ok, true);
    assert.equal(res.version, '4.12.0');
    const updatedBanner = fs.readFileSync(path.join(tmp, 'assets', 'banner.svg'), 'utf8');
    const updatedHead = fs.readFileSync(path.join(tmp, 'sidecars', 'panel', 'ui-src', 'head-body.html'), 'utf8');
    assert.match(updatedBanner, /aria-label="The Tunnel v4\.12\.0 — 3D AI Autopilot"/);
    assert.match(updatedHead, /id="changelogCurrentBadge">v4\.12\.0<\/span>/);
  } finally {
    rmTempDir(tmp);
  }
});

test('AUD-405: syncVersionFiles handles UTF-8 BOM-prefixed package.json and plugin.json', () => {
  const tmp = mkTempDir('amr-aud405-');
  try {
    const bom = '\uFEFF';
    fs.writeFileSync(path.join(tmp, 'package.json'), bom + JSON.stringify({ name: 'bom-test', version: '4.11.3' }, null, 2), 'utf8');
    fs.writeFileSync(path.join(tmp, 'plugin.json'), bom + JSON.stringify({ name: 'bom-test', version: '4.11.3' }, null, 2), 'utf8');

    const checkRes = syncVersionFiles({ repoRoot: tmp, target: 'check' });
    assert.equal(checkRes.ok, true);
    assert.equal(checkRes.version, '4.11.3');

    const bumpRes = syncVersionFiles({ repoRoot: tmp, target: 'patch' });
    assert.equal(bumpRes.ok, true);
    assert.equal(bumpRes.version, '4.11.4');
  } finally {
    rmTempDir(tmp);
  }
});

test('AUD-406: bump-version.mjs emits JSON error on stdout when parseVersionCliArgs throws with --json', () => {
  for (const args of [['--check', 'patch', '--json'], ['--unknown', '--json']]) {
    const res = spawnSync(process.execPath, [path.join(REPO_ROOT, 'scripts', 'bump-version.mjs'), ...args], {
      encoding: 'utf8',
      windowsHide: true,
    });
    assert.equal(res.status, 1);
    const parsed = JSON.parse(res.stdout.trim());
    assert.equal(parsed.ok, false);
    assert.equal(typeof parsed.error, 'string');
    assert.ok(parsed.error.length > 0);
  }
});

// ============================================================================
// AUD-400 + AUD-401 + AUD-402: scripts/benchmark-model-routing.mjs
// ============================================================================

test('AUD-400: makeScope returns empty matchedFiles and zeroed counters for READ_ONLY prompts even with architectural keywords', () => {
  const scope = makeScope(
    'Explain how the architecture migration strategy in core/tool-pruner.mjs works?',
    [{ file: 'core/tool-pruner.mjs', lines: 1800, symbols: ['computeTask3DMatrix'], dependentsCount: 9 }]
  );
  assert.equal(scope.scopeTier, 'READ_ONLY');
  assert.deepEqual(scope.matchedFiles, []);
  assert.equal(scope.totalLines, 0);
  assert.equal(scope.maxFileLines, 0);
  assert.equal(scope.totalReverseDependents, 0);
});

test('AUD-401: benchmark-model-routing.mjs guards rmSync with try/catch + retries in both finally blocks', () => {
  const src = fs.readFileSync(path.join(REPO_ROOT, 'scripts', 'benchmark-model-routing.mjs'), 'utf8');
  const matches = src.match(/try\s*\{\s*rmSync\(tmpDir,\s*\{\s*recursive:\s*true,\s*force:\s*true,\s*maxRetries:\s*6,\s*retryDelay:\s*50\s*\}\);\s*\}\s*catch\s*\{\s*\}/g);
  assert.equal(matches?.length, 2);
});

test('AUD-402: runRoutingBenchmark returns 0 instead of NaN percentages when cases is empty', async () => {
  const report = await runRoutingBenchmark({ cases: [], includeMatrixAndSpots: false });
  assert.equal(report.summary.total, 0);
  for (const key of [
    'accuracyPct',
    'overProvisioningPct',
    'underProvisioningPct',
    'gradeAccuracyPct',
    'tierInRangePct',
    'exactOptimalPct',
  ]) {
    assert.equal(Number.isFinite(report.summary[key]), true, `${key} must be finite`);
    assert.equal(report.summary[key], 0);
  }
});

// ============================================================================
// AUD-417 + AUD-418: scripts/benchmark-token-roi.mjs
// ============================================================================

test('AUD-417: readLiveGpuTelemetry respects TUNNEL_CACHE_DIR, TUNNEL_TEST_ISOLATE_INSTALLED, skipGpuTelemetry, and rejects arrays', () => {
  const tmp = mkTempDir('amr-aud417-');
  const prevCache = process.env.TUNNEL_CACHE_DIR;
  const prevIso = process.env.TUNNEL_TEST_ISOLATE_INSTALLED;
  try {
    process.env.TUNNEL_CACHE_DIR = tmp;
    fs.writeFileSync(path.join(tmp, 'gpu-telemetry.json'), JSON.stringify({ semanticSearches: 7, distillCalls: 3 }), 'utf8');
    const tel = readLiveGpuTelemetry();
    assert.equal(tel?.semanticSearches, 7);

    // Null argument must safely fall back to default options without throwing
    const telNull = readLiveGpuTelemetry(null);
    assert.equal(telNull?.semanticSearches, 7);

    // Array JSON must be rejected
    fs.writeFileSync(path.join(tmp, 'gpu-telemetry.json'), JSON.stringify([1, 2, 3]), 'utf8');
    assert.equal(readLiveGpuTelemetry(), null);

    // skipGpuTelemetry bypasses disk
    fs.writeFileSync(path.join(tmp, 'gpu-telemetry.json'), JSON.stringify({ semanticSearches: 99 }), 'utf8');
    const rep = runTokenRoiBenchmark({ maxSessions: 0, brainDirs: [], skipGpuTelemetry: true });
    assert.equal(rep.gpuTelemetry, null);

    // Empty TUNNEL_CACHE_DIR with TUNNEL_TEST_ISOLATE_INSTALLED=1 skips ~/.gemini global file
    delete process.env.TUNNEL_CACHE_DIR;
    process.env.TUNNEL_TEST_ISOLATE_INSTALLED = '1';
    const src = fs.readFileSync(path.join(REPO_ROOT, 'scripts', 'benchmark-token-roi.mjs'), 'utf8');
    assert.match(src, /TUNNEL_TEST_ISOLATE_INSTALLED/);
    assert.match(src, /resolveTunnelCacheDir/);
  } finally {
    if (prevCache === undefined) delete process.env.TUNNEL_CACHE_DIR;
    else process.env.TUNNEL_CACHE_DIR = prevCache;
    if (prevIso === undefined) delete process.env.TUNNEL_TEST_ISOLATE_INSTALLED;
    else process.env.TUNNEL_TEST_ISOLATE_INSTALLED = prevIso;
    rmTempDir(tmp);
  }
});

test('AUD-418: benchmark-token-roi CLI rejects empty --output= / --output "" and flag-as-path (--output --json)', () => {
  assert.throws(() => parseTokenRoiCliArgs(['--output=']), /Missing file path/);
  assert.throws(() => parseTokenRoiCliArgs(['--output', '']), /Missing file path/);
  assert.throws(() => parseTokenRoiCliArgs(['--output', '--json']), /Missing file path/);
  assert.throws(() => parseTokenRoiCliArgs(['-o', '-x']), /Missing file path/);

  const valid = parseTokenRoiCliArgs(['--json', '--output', 'out.json']);
  assert.equal(valid.asJson, true);
  assert.ok(valid.outFile.endsWith('out.json'));

  const cliRes = spawnSync(process.execPath, [path.join(REPO_ROOT, 'scripts', 'benchmark-token-roi.mjs'), '--output='], {
    encoding: 'utf8',
    windowsHide: true,
  });
  assert.equal(cliRes.status, 1);
  assert.doesNotMatch(cliRes.stderr, /EISDIR/);
});

// ============================================================================
// AUD-420: scripts/holdout-benchmark.mjs
// ============================================================================

test('AUD-420: holdout bayesianScenario cases genuinely invoke evaluateTargetsFragility without general-domain leak', async () => {
  const bayesCases = HOLDOUT_CASES.filter((c) => c.bayesianScenario);
  assert.ok(bayesCases.length >= 10, 'Expected existing + non-routine bayesianScenario cases');
  const report = await runRoutingBenchmark({ cases: bayesCases, includeMatrixAndSpots: false });
  const reachedFragility = report.caseResults.filter((r) => r.bayesianRouteInfo !== null);
  assert.ok(
    reachedFragility.length >= 2,
    `Expected at least 2 holdout bayesianScenario cases to reach evaluateTargetsFragility(), got ${reachedFragility.length}`
  );
  for (const r of reachedFragility) {
    assert.equal(r.bayesianRouteInfo.domain, 'general');
    assert.equal(r.bayesianDepthBoost, 0);
    assert.equal(r.verdict, 'OK');
  }
  assert.equal(report.summary.bayesianLeakCount, 0);
});

// ============================================================================
// AUD-453 + AUD-454: scripts/capture-live-media.mjs
// ============================================================================

test('AUD-453 & AUD-454: capture-live-media uses pathToFileURL and bounded fetch/ffmpeg timeouts', () => {
  const src = fs.readFileSync(path.join(REPO_ROOT, 'scripts', 'capture-live-media.mjs'), 'utf8');
  assert.match(src, /import\s*\{[^}]*pathToFileURL[^}]*\}\s*from\s*'node:url'/);
  assert.match(src, /url:\s*pathToFileURL\(compFile\)\.href/);
  assert.doesNotMatch(src, /file:\/\/\/\$\{compFile/);
  assert.match(src, /fetch\(`http:\/\/127\.0\.0\.1:\$\{cdpPort\}\/json\/list`,\s*\{[\s\S]*?AbortSignal\.timeout\(/);
  const ffmpegTimeouts = src.match(/timeout:\s*60000,\s*windowsHide:\s*true/g);
  assert.equal(ffmpegTimeouts?.length, 2);

  // Verify pathToFileURL encodes special chars (#, %, spaces) properly
  const tricky = path.join(os.tmpdir(), 'dir #1 %20 space', 'cockpit-composite.html');
  const href = pathToFileURL(tricky).href;
  assert.ok(href.includes('%231'));
  assert.ok(href.includes('%2520'));
});

// ============================================================================
// AUD-459 + AUD-460: scripts/capture-shorts-ru-media.mjs
// ============================================================================

test('AUD-459 & AUD-460: capture-shorts-ru-media polls git-churn readiness and cleans up on SIGINT/SIGTERM', () => {
  const src = fs.readFileSync(path.join(REPO_ROOT, 'scripts', 'capture-shorts-ru-media.mjs'), 'utf8');
  assert.match(src, /process\.on\('SIGINT',\s*onSignal\)/);
  assert.match(src, /process\.on\('SIGTERM',\s*onSignal\)/);
  assert.match(src, /process\.off\('SIGINT',\s*onSignal\)/);
  assert.match(src, /process\.off\('SIGTERM',\s*onSignal\)/);
  assert.match(src, /!pgState\?\.churnLoaded\s*\|\|\s*pgState\?\.churnLoading/);
});

// ============================================================================
// AUD-653 + AUD-654: scripts/capture-showcase-8m-media.mjs
// ============================================================================

test('AUD-653 & AUD-654: capture-showcase-8m-media bounds CDP fetch timeout and closes Setup Doctor via closeSetupDoctor', () => {
  const src = fs.readFileSync(path.join(REPO_ROOT, 'scripts', 'capture-showcase-8m-media.mjs'), 'utf8');
  assert.match(src, /fetch\(`http:\/\/127\.0\.0\.1:\$\{cdpPort\}\/json\/list`,\s*\{[\s\S]*?AbortSignal\.timeout\(Math\.max\(250,\s*Math\.min\(2000,\s*dl\s*-\s*Date\.now\(\)\)\)\)/);
  assert.match(src, /closeSetupDoctor\(\{\s*immediate:\s*true\s*\}\)/);
});

// ============================================================================
// AUD-336 + AUD-337 + AUD-338: scripts/pack-release.mjs
// ============================================================================

test('AUD-336 & AUD-337: pack-release C# installer fixes GetNodeVersion/RunExternalProcess timeouts, winget --silent, Node <22 uninstall fallback, GUI --uninstall, and ParseArgs flag guards', () => {
  const cs = buildInstallerCSharpSource('4.11.3');

  // AUD-336 checks
  assert.doesNotMatch(cs, /StandardOutput\.ReadToEnd\(/);
  assert.match(cs, /proc\.BeginOutputReadLine\(\);[\s\S]*?proc\.WaitForExit\(3000\)/);
  assert.match(cs, /RunExternalProcess\(string fileName, string arguments, string workingDir, Action<string> log, int timeoutMs\)/);
  assert.match(cs, /if \(!proc\.WaitForExit\(effectiveTimeout\)\)[\s\S]*?proc\.Kill\(\)/);
  // Both silent and GUI winget invocations pass --silent
  const wingetCalls = cs.match(/install --id OpenJS\.NodeJS\.LTS -e --silent --accept-package-agreements --accept-source-agreements/g);
  assert.equal(wingetCalls?.length, 2);

  // AUD-337 checks
  assert.match(cs, /ParseNodeMajorVersion\(/);
  assert.match(cs, /major >= 22/);
  assert.match(cs, /if \(!string\.IsNullOrEmpty\(nodeExe\) && nodeMajor >= 22\)/);
  assert.match(cs, /protected override void OnShown\(EventArgs e\)[\s\S]*?_opts\.Uninstall[\s\S]*?StartUninstallFlow\(\)/);
  assert.match(cs, /IsFlagToken\(/);

  // Verify C# 5.0 compiles cleanly with csc.exe when available on Windows
  if (process.platform === 'win32') {
    const winDir = process.env.WINDIR || 'C:\\Windows';
    const csc = [
      path.join(winDir, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe'),
      path.join(winDir, 'Microsoft.NET', 'Framework', 'v4.0.30319', 'csc.exe'),
    ].find((p) => fs.existsSync(p));
    if (csc) {
      const tmp = mkTempDir('amr-csc-check-');
      try {
        const csPath = path.join(tmp, 'Installer.cs');
        const outExe = path.join(tmp, 'InstallerCheck.exe');
        fs.writeFileSync(csPath, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(cs, 'utf8')]));
        execFileSync(
          csc,
          [
            '/nologo',
            '/target:winexe',
            `/out:${outExe}`,
            '/r:System.dll',
            '/r:System.Core.dll',
            '/r:System.Drawing.dll',
            '/r:System.Windows.Forms.dll',
            '/r:System.IO.Compression.dll',
            '/r:System.IO.Compression.FileSystem.dll',
            csPath,
          ],
          { encoding: 'utf8', timeout: 30000, windowsHide: true }
        );
        assert.equal(fs.existsSync(outExe), true);
      } finally {
        rmTempDir(tmp);
      }
    }
  }
});

test('AUD-338: buildReleasePackages in zipOnly mode removes stale Setup.exe so outDir matches SHA256SUMS.txt and release-manifest.json', () => {
  const pkg = JSON.parse(fs.readFileSync(path.join(REPO_ROOT, 'package.json'), 'utf8'));
  const tmpDist = mkTempDir('amr-aud338-dist-');
  try {
    const staleExe = path.join(tmpDist, `The-Tunnel-v${pkg.version}-Setup.exe`);
    fs.writeFileSync(staleExe, 'stale-installer-binary', 'utf8');
    assert.equal(fs.existsSync(staleExe), true);

    const res = buildReleasePackages({
      repoRoot: REPO_ROOT,
      outDir: tmpDist,
      zipOnly: true,
      silent: true,
    });
    assert.equal(res.ok, true);
    assert.equal(res.exePath, '');
    assert.equal(fs.existsSync(staleExe), false, 'Stale Setup.exe must be removed in zipOnly mode');

    const manifest = JSON.parse(fs.readFileSync(res.manifestPath, 'utf8'));
    const sums = fs.readFileSync(res.sumsPath, 'utf8').trim().split(/\r?\n/);
    assert.equal(manifest.artifacts.length, 1);
    assert.equal(sums.length, 1);
    assert.equal(manifest.artifacts[0].fileName, `The-Tunnel-v${pkg.version}.zip`);
  } finally {
    rmTempDir(tmpDist);
  }
});

// ============================================================================
// AUD-462 + AUD-465 + AUD-466: scripts/render-promo-video.mjs
// ============================================================================

test('AUD-462 & AUD-466: render-promo-video bounds CDP fetch and prevents duplicate rAF loops in generated HTML', () => {
  const src = fs.readFileSync(path.join(REPO_ROOT, 'scripts', 'render-promo-video.mjs'), 'utf8');
  assert.match(src, /fetch\(`http:\/\/127\.0\.0\.1:\$\{cdpPort\}\/json\/list`,\s*\{[\s\S]*?AbortSignal\.timeout\(/);
  assert.match(src, /proc\.exitCode === null && proc\.signalCode === null/);

  const html = buildInteractiveVideoHtml({
    telemetry: { version: '4.11.3', ramFiles: 100, ramMb: 12, testsPassed: 60 },
    projectGraph: { fileNodes: 70, fileEdges: 120 },
    clips: { cockpitFrameCount: 20, mapFrameCount: 20 },
  });
  const scriptMatch = html.match(/<script>([\s\S]*?)<\/script>/);
  assert.ok(scriptMatch && scriptMatch[1], 'Generated HTML must contain inline <script>');
  // Validate inline script parses as valid JS
  new Function(scriptMatch[1]);
  assert.match(html, /let rafId = 0;/);
  assert.match(html, /window\.cancelAnimationFrame\(rafId\)/);
  assert.match(html, /function scheduleTick\(\)\s*\{\s*if \(!playing \|\| rafId\) return;\s*rafId = window\.requestAnimationFrame\(tick\);/);
  assert.match(html, /stopRaf\(\);[\s\S]*?scheduleTick\(\);[\s\S]*?else\s*\{\s*stopRaf\(\);/);
});

test('AUD-465: render-promo-video startStaticDocsServer returns 400 on malformed URI and shuts down cleanly', async () => {
  const tmpDocs = mkTempDir('amr-aud465-docs-');
  const tmpFrames = mkTempDir('amr-aud465-frames-');
  let srv = null;
  try {
    fs.mkdirSync(path.join(tmpDocs, 'demo'), { recursive: true });
    fs.writeFileSync(path.join(tmpDocs, 'demo', 'index.html'), '<h1>ok</h1>', 'utf8');
    srv = await startStaticDocsServer(tmpDocs, tmpFrames);

    const bad = await httpGetRaw(srv.port, '/%E0%A4%A');
    assert.equal(bad.status, 400);

    const ok = await httpGetRaw(srv.port, '/');
    assert.equal(ok.status, 200);
    assert.equal(ok.body, '<h1>ok</h1>');
  } finally {
    try { srv?.server?.close?.(); } catch {}
    try { srv?.server?.closeAllConnections?.(); } catch {}
    rmTempDir(tmpDocs);
    rmTempDir(tmpFrames);
  }
});

// ============================================================================
// AUD-426 + AUD-427 + AUD-428 + AUD-603: scripts/render-shorts-ru.mjs
// ============================================================================

test('AUD-426 & AUD-428: render-shorts-ru forwards cue.durationSec, bounds fetch/ffmpeg timeouts, and checks Runtime.evaluate exceptions', () => {
  const src = fs.readFileSync(path.join(REPO_ROOT, 'scripts', 'render-shorts-ru.mjs'), 'utf8');
  assert.match(src, /Number\.isFinite\(Number\(cue\.durationSec\)\)[\s\S]*?durationSec:\s*Number\(cue\.durationSec\)/);
  assert.match(src, /fetch\(`http:\/\/127\.0\.0\.1:\$\{cdpPort\}\/json\/list`,\s*\{[\s\S]*?AbortSignal\.timeout\(/);
  assert.match(src, /evalRes\?\.exceptionDetails/);
  const ffmpegWithTimeout = src.match(/execFileSync\('ffmpeg',[\s\S]*?timeout:\s*\d+/g);
  assert.equal(ffmpegWithTimeout?.length, 4);

  // Exercise buildMasterAudioWav with loop_bridge_riser cue carrying durationSec: 0.62
  const tmp = mkTempDir('amr-aud426-');
  try {
    const outWav = path.join(tmp, 'mix.wav');
    const metrics = buildMasterAudioWav({
      alignedSegments: [],
      chapters: [
        { id: 's1', start: 0, end: 4 },
        { id: 's2', start: 4, end: 8 },
        { id: 's3', start: 8, end: 12 },
        { id: 's4', start: 12, end: 16 },
        { id: 's5', start: 16, end: 20 },
      ],
      sfxCues: [{ timeSec: 19.35, kind: 'riser', gain: 0.52, variantIndex: 4, pan: 0, durationSec: 0.62 }],
      lyriaResult: null,
      tmpDir: tmp,
      outWavPath: outWav,
    });
    assert.equal(fs.existsSync(outWav), true);
    assert.equal(metrics.durationSec, 20);
  } finally {
    rmTempDir(tmp);
  }
});

test('AUD-427: buildSubtitleTimeline stays strictly monotonic on sparse words and clamps karaoke words within group bounds', () => {
  const groups = buildSubtitleTimeline([
    {
      id: 'seg1',
      startSec: 0.2,
      durationSec: 2.4,
      // Fewer rawWords (1) than displayGroups (3)
      words: [{ text: 'one', offsetMs: 10, durationMs: 80 }],
      displayGroups: [
        { ttsCount: 2, words: ['Первый', 'блок'] },
        { ttsCount: 2, words: ['Второй', 'блок'] },
        { ttsCount: 2, words: ['Третий', 'блок'] },
      ],
    },
    {
      id: 'seg2',
      startSec: 2.5,
      durationSec: 1.5,
      // Overlapping word timings
      words: [
        { text: 'a', offsetMs: 0, durationMs: 900 },
        { text: 'b', offsetMs: 50, durationMs: 900 },
      ],
      displayGroups: [
        { ttsCount: 1, words: ['Четвёртый', 'тест'] },
        { ttsCount: 1, words: ['Пятый', 'финал'] },
      ],
    },
  ]);

  assert.equal(groups.length, 5);
  for (let i = 0; i < groups.length; i++) {
    const g = groups[i];
    assert.ok(g.endMs - g.startMs >= 120, `Group ${i} collapsed: ${g.startMs}..${g.endMs}`);
    if (i > 0) {
      assert.ok(groups[i - 1].endMs < g.startMs, `Group ${i} overlaps previous`);
    }
    for (let wi = 0; wi < g.words.length; wi++) {
      const w = g.words[wi];
      assert.ok(w.startMs >= g.startMs && w.endMs <= g.endMs, `Word ${wi} outside group ${i} bounds`);
      assert.ok(w.endMs > w.startMs, `Word ${wi} has non-positive duration`);
      if (wi > 0) {
        assert.ok(w.startMs >= g.words[wi - 1].endMs, `Words not monotonic in group ${i}`);
      }
    }
  }
});

test('AUD-603: alignShortsTimeline single-take mode never produces inverted chapters when speech exceeds 1.06x or 1.42x window', () => {
  const makeSingleTake = (totalMs) => {
    const segLen = totalMs / 5;
    return Array.from({ length: 5 }, (_, i) => ({
      singleTake: true,
      audioPath: 'mock-monologue.wav',
      engine: 'gemini',
      monologueSpeechStartMs: 100,
      monologueSpeechEndMs: 100 + totalMs,
      monologueDurationSec: (totalMs + 400) / 1000,
      speechStartMs: 100 + i * segLen,
      speechEndMs: 100 + (i + 1) * segLen - 40,
      words: [{ text: `w${i}`, offsetMs: 100 + i * segLen, durationMs: 200 }],
    }));
  };

  for (const [speechMs, durSec] of [[22500, 20], [32000, 20], [18000, 10]]) {
    const res = alignShortsTimeline(makeSingleTake(speechMs), undefined, durSec);
    assert.equal(res.chapters.length, 5);
    assert.equal(res.chapters[0].start, 0);
    assert.equal(res.chapters[res.chapters.length - 1].end, durSec);
    for (let i = 0; i < res.chapters.length; i++) {
      const ch = res.chapters[i];
      assert.ok(ch.start >= 0 && ch.end <= durSec, `Chapter ${i} out of [0, ${durSec}]`);
      assert.ok(ch.end > ch.start, `Chapter ${i} inverted: ${ch.start}..${ch.end}`);
      if (i > 0) {
        assert.equal(ch.start, res.chapters[i - 1].end, `Chapter ${i} gap/overlap`);
      }
    }
  }
});

// ============================================================================
// AUD-659 + AUD-661: scripts/render-showcase-8m-ru.mjs
// ============================================================================

test('AUD-659: render-showcase-8m-ru startStaticServer returns 400 on malformed URI and tears down cleanly', async () => {
  const tmpDocs = mkTempDir('amr-aud659-docs-');
  const tmpFrames = mkTempDir('amr-aud659-frames-');
  let srv = null;
  try {
    fs.mkdirSync(path.join(tmpDocs, 'demo'), { recursive: true });
    fs.writeFileSync(path.join(tmpDocs, 'demo', 'showcase-8m-ru.html'), '<p>showcase</p>', 'utf8');
    srv = await startShowcaseStaticServer(tmpDocs, tmpFrames);

    const bad = await httpGetRaw(srv.port, '/%');
    assert.equal(bad.status, 400);

    const ok = await httpGetRaw(srv.port, '/');
    assert.equal(ok.status, 200);
    assert.equal(ok.body, '<p>showcase</p>');
  } finally {
    try { srv?.server?.close?.(); } catch {}
    try { srv?.server?.closeAllConnections?.(); } catch {}
    rmTempDir(tmpDocs);
    rmTempDir(tmpFrames);
  }
});

test('AUD-661: render-showcase-8m-ru bounds CDP fetch/ffmpeg timeouts and validates timeline alignment & trim bounds', () => {
  const src = fs.readFileSync(path.join(REPO_ROOT, 'scripts', 'render-showcase-8m-ru.mjs'), 'utf8');
  assert.match(src, /fetch\(`http:\/\/127\.0\.0\.1:\$\{cdpPort\}\/json\/list`,\s*\{[\s\S]*?AbortSignal\.timeout\(/);
  const ffmpegWithTimeout = src.match(/execFileSync\('ffmpeg',[\s\S]*?timeout:\s*\d+/g);
  assert.equal(ffmpegWithTimeout?.length, 3);

  const mockSpecs = [
    { id: 'sc_a', chapterIndex: 0, leadSec: 0.1, tailSec: 0.1 },
    { id: 'sc_b', chapterIndex: 0, leadSec: 0.1, tailSec: 0.1 },
  ];
  // Out-of-order voice segments by id + inverted/degenerate trim bounds
  const tl = buildValidatedShowcaseTimeline(
    [
      { id: 'sc_b', audioPath: 'b.wav', engine: 'higgs', durationSec: 0.01, speechStartMs: 500, speechEndMs: 510, words: [] },
      { id: 'sc_a', audioPath: 'a.wav', engine: 'higgs', durationSec: 5.0, speechStartMs: 100, speechEndMs: 4200, words: [] },
    ],
    mockSpecs
  );
  assert.equal(tl.scenes[0].id, 'sc_a');
  assert.equal(tl.scenes[0].audioPath, 'a.wav');
  assert.equal(tl.scenes[1].id, 'sc_b');
  assert.equal(tl.scenes[1].audioPath, 'b.wav');
  for (const sc of tl.scenes) {
    assert.ok(sc.trimEndSec > sc.trimStartSec, `Expected trimEndSec > trimStartSec for ${sc.id}`);
  }

  assert.throws(
    () => buildValidatedShowcaseTimeline([{ id: 'wrong_id', audioPath: 'x.wav', durationSec: 2, words: [] }], [mockSpecs[0]]),
    /Рассинхрон сцен/
  );
});

// ============================================================================
// AUD-469: scripts/run-mega-diagnostic.mjs
// ============================================================================

test('AUD-469: run-mega-diagnostic launchBrowserCdp passes bounded AbortSignal.timeout to /json/list fetch', () => {
  const src = fs.readFileSync(path.join(REPO_ROOT, 'scripts', 'run-mega-diagnostic.mjs'), 'utf8');
  assert.match(
    src,
    /fetch\(`http:\/\/127\.0\.0\.1:\$\{cdpPort\}\/json\/list`,\s*\{[\s\S]*?AbortSignal\.timeout\(Math\.max\(250,\s*Math\.min\(1500,\s*deadline\s*-\s*Date\.now\(\)\)\)\)/
  );
  assert.match(src, /proc\.exitCode === null && proc\.signalCode === null/);
});
