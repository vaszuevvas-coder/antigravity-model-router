import test from 'node:test';
import { registerSuiteLifecycle } from './helpers/router-test-env.mjs';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  EXCLUDE,
  getInstallStatus,
  maintainCacheDir,
  parseInstallCliArgs,
  pruneRootOrphans,
  runInstall,
  runUninstall,
  sanitizeMergedState,
} from '../install.js';
import { DEFAULT_PANEL_BLOCK_ORDER, DEFAULT_STATE } from '../sidecars/panel/lib/panel-state-skills.mjs';
import { ROOT_FILES, buildReleasePackages, buildZipBuffer } from '../scripts/pack-release.mjs';
import { buildPanelUi } from '../core/panel-ui-builder.mjs';
import { checkInstalledPluginDrift } from '../core/hook-runner.mjs';

registerSuiteLifecycle(test);

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');
const REPO_ROUTER_STATE_PATH = path.join(ROOT_DIR, 'router-state.json');
const REPO_UI_HTML_PATH = path.join(ROOT_DIR, 'sidecars', 'panel', 'ui.html');

function snapshotFile(filePath) {
  const existed = fs.existsSync(filePath);
  return {
    filePath,
    existed,
    raw: existed ? fs.readFileSync(filePath) : null,
  };
}

function assertFileUnchanged(snap) {
  if (!snap) return;
  if (snap.existed) {
    assert.equal(fs.existsSync(snap.filePath), true, `Expected ${snap.filePath} to remain on disk`);
    assert.equal(fs.readFileSync(snap.filePath).equals(snap.raw), true, `Tests must not mutate ${snap.filePath}`);
  } else {
    assert.equal(fs.existsSync(snap.filePath), false, `Tests must not create ${snap.filePath}`);
  }
}

function parseZipCentralDirectory(zipBuf) {
  let eocdOffset = -1;
  const minOffset = Math.max(0, zipBuf.length - 65557);
  for (let i = zipBuf.length - 22; i >= minOffset; i--) {
    if (zipBuf.readUInt32LE(i) === 0x06054b50) {
      eocdOffset = i;
      break;
    }
  }
  assert.ok(eocdOffset >= 0, 'ZIP EOCD signature not found');

  const totalEntries = zipBuf.readUInt16LE(eocdOffset + 10);
  const centralDirSize = zipBuf.readUInt32LE(eocdOffset + 12);
  const centralDirOffset = zipBuf.readUInt32LE(eocdOffset + 16);
  assert.ok(centralDirOffset + centralDirSize <= eocdOffset, 'Central directory bounds invalid');

  const entries = [];
  let cursor = centralDirOffset;
  for (let i = 0; i < totalEntries; i++) {
    const sig = zipBuf.readUInt32LE(cursor);
    assert.equal(sig, 0x02014b50, `Invalid central directory header signature at ${cursor}`);

    const method = zipBuf.readUInt16LE(cursor + 10);
    const crc32 = zipBuf.readUInt32LE(cursor + 16);
    const compressedSize = zipBuf.readUInt32LE(cursor + 20);
    const uncompressedSize = zipBuf.readUInt32LE(cursor + 24);
    const nameLen = zipBuf.readUInt16LE(cursor + 28);
    const extraLen = zipBuf.readUInt16LE(cursor + 30);
    const commentLen = zipBuf.readUInt16LE(cursor + 32);
    const localHeaderOffset = zipBuf.readUInt32LE(cursor + 42);
    const name = zipBuf.subarray(cursor + 46, cursor + 46 + nameLen).toString('utf8');

    entries.push({
      name,
      method,
      crc32,
      compressedSize,
      uncompressedSize,
      localHeaderOffset,
    });

    cursor += 46 + nameLen + extraLen + commentLen;
  }

  return entries;
}

function readZipEntryBuffer(zipBuf, entry) {
  const off = entry.localHeaderOffset;
  assert.equal(zipBuf.readUInt32LE(off), 0x04034b50, `Invalid local header signature for ${entry.name}`);
  const nameLen = zipBuf.readUInt16LE(off + 26);
  const extraLen = zipBuf.readUInt16LE(off + 28);
  const dataStart = off + 30 + nameLen + extraLen;
  const payload = zipBuf.subarray(dataStart, dataStart + entry.compressedSize);
  if (entry.method === 0) return payload;
  if (entry.method === 8) return zlib.inflateRawSync(payload);
  throw new Error(`Unsupported ZIP compression method ${entry.method} for ${entry.name}`);
}

test('buildPanelUi({ checkOnly: true }) reports ui.html in sync with ok: true', () => {
  const res = buildPanelUi({ repoRoot: ROOT_DIR, checkOnly: true });
  assert.equal(res.ok, true);
  assert.equal(res.skipped, false);
  assert.equal(res.inSync, true);
});

test('install.js clean install, status/CLI, dryRun, drift check, state upgrade, and purge uninstall', () => {
  const routerStateSnap = snapshotFile(REPO_ROUTER_STATE_PATH);
  const uiHtmlSnap = snapshotFile(REPO_UI_HTML_PATH);
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'amr-install-life-'));
  const tmpTarget = path.join(tmpRoot, 'antigravity-model-router');

  try {
    // 1. Clean install into isolated os.tmpdir() target
    const installRes = runInstall({ targetDir: tmpTarget, silent: true });
    assert.equal(installRes.ok, true);
    assert.equal(installRes.dryRun, false);
    assert.equal(path.resolve(installRes.targetDir), path.resolve(tmpTarget));

    // Included files
    for (const rel of [
      'core/hook-runner.mjs',
      'sidecars/panel/ui.html',
      'skills/deep-stress-auditor/scripts/run-stress-audit.mjs',
      'rules/AGENTS.md',
      'hooks.json',
      'plugin.json',
      'router-state.json',
    ]) {
      assert.equal(
        fs.existsSync(path.join(tmpTarget, rel)),
        true,
        `Expected installed file to exist: ${rel}`
      );
    }

    // Excluded paths
    for (const excludedRel of [
      'tests',
      'sidecars/panel/ui-src',
      'scripts',
      '.git',
      'jsconfig.json',
      '.oxlintrc.json',
    ]) {
      assert.equal(
        fs.existsSync(path.join(tmpTarget, excludedRel)),
        false,
        `Expected excluded path to be absent: ${excludedRel}`
      );
    }

    // 2. Programmatic getInstallStatus & CLI --status --json
    const statusRes = getInstallStatus({ targetDir: tmpTarget });
    assert.equal(statusRes.installed, true);
    assert.equal(statusRes.hasState, true);
    assert.ok(statusRes.version.length > 0);
    assert.equal(path.resolve(statusRes.targetDir), path.resolve(tmpTarget));

    const cliRaw = execFileSync(
      process.execPath,
      [path.join(ROOT_DIR, 'install.js'), '--status', '--target', tmpTarget, '--json'],
      { cwd: ROOT_DIR, encoding: 'utf8', timeout: 10000 }
    );
    const cliStatus = JSON.parse(cliRaw);
    assert.equal(cliStatus.installed, true);
    assert.equal(cliStatus.hasState, true);
    assert.equal(cliStatus.version, statusRes.version);
    assert.equal(path.resolve(cliStatus.targetDir), path.resolve(tmpTarget));

    // 3. Dry-run install
    const dryRes = runInstall({ targetDir: tmpTarget, dryRun: true, silent: true });
    assert.equal(dryRes.ok, true);
    assert.equal(dryRes.dryRun, true);
    assert.ok(dryRes.state && typeof dryRes.state === 'object');

    // 4. Drift check before and after modifying tmpTarget/rules/AGENTS.md
    const noDrift = checkInstalledPluginDrift({
      repoRoot: ROOT_DIR,
      installedRoot: tmpTarget,
    });
    assert.equal(noDrift.checked, true);
    assert.equal(noDrift.hasDrift, false);
    assert.deepEqual(noDrift.driftedFiles, []);

    const installedAgentsPath = path.join(tmpTarget, 'rules', 'AGENTS.md');
    fs.appendFileSync(installedAgentsPath, '\n<!-- synthetic drift marker -->\n', 'utf8');
    const withDrift = checkInstalledPluginDrift({
      repoRoot: ROOT_DIR,
      installedRoot: tmpTarget,
    });
    assert.equal(withDrift.checked, true);
    assert.equal(withDrift.hasDrift, true);
    assert.ok(
      withDrift.driftedFiles.includes('rules/AGENTS.md'),
      `Expected driftedFiles to contain rules/AGENTS.md, got ${JSON.stringify(withDrift.driftedFiles)}`
    );

    // 5. Upgrade install over customized router-state.json
    const destStatePath = path.join(tmpTarget, 'router-state.json');
    const existingState = JSON.parse(fs.readFileSync(destStatePath, 'utf8'));
    const customizedState = {
      ...existingState,
      onboardingCompleted: true,
      hardwareProfiled: true,
      subscriptionTier: 'ultra',
      panelCollapsedCards: {
        telemetrySwarmSpoiler: true,
        customCollapsedCard: true,
      },
      gpuChatModel: 'gemma3:12b',
      workerModel: 'flash',
    };
    fs.writeFileSync(destStatePath, JSON.stringify(customizedState, null, 2) + '\n', 'utf8');

    const upgradeRes = runInstall({ targetDir: tmpTarget, silent: true });
    assert.equal(upgradeRes.ok, true);

    const upgradedState = JSON.parse(fs.readFileSync(destStatePath, 'utf8'));
    assert.equal(upgradedState.subscriptionTier, 'ultra');
    assert.deepEqual(upgradedState.panelCollapsedCards, {
      telemetrySwarmSpoiler: true,
      customCollapsedCard: true,
    });
    assert.equal(upgradedState.gpuChatModel, 'gemma4:12b');
    assert.equal(Object.hasOwn(upgradedState, 'workerModel'), false);

    // 6. Uninstall with purge: true
    const uninstallRes = runUninstall({ targetDir: tmpTarget, purge: true, silent: true });
    assert.equal(uninstallRes.ok, true);
    assert.equal(uninstallRes.removed, true);
    assert.equal(fs.existsSync(tmpTarget), false);
    assert.equal(getInstallStatus({ targetDir: tmpTarget }).installed, false);
  } finally {
    try {
      assertFileUnchanged(routerStateSnap);
      assertFileUnchanged(uiHtmlSnap);
    } finally {
      try { fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }); } catch {}
    }
  }
});

test('maintainCacheDir migrates legacy priors/ledgers and purges 0-byte and legacy vector caches', () => {
  const routerStateSnap = snapshotFile(REPO_ROUTER_STATE_PATH);
  const tmpCache = fs.mkdtempSync(path.join(os.tmpdir(), 'amr-cache-maint-'));

  try {
    const priorsPayload = JSON.stringify({ general: { wins: 3 } });
    const pitfallsPayload = JSON.stringify([{ id: 'p1', note: 'avoid' }]);
    fs.writeFileSync(path.join(tmpCache, 'bayesian-priors.json'), priorsPayload, 'utf8');
    fs.writeFileSync(path.join(tmpCache, 'pitfall-ledger.json'), pitfallsPayload, 'utf8');
    fs.writeFileSync(path.join(tmpCache, 'repomap-deadbeef.json'), '', 'utf8');
    fs.writeFileSync(path.join(tmpCache, 'compaction-digest-deadbeef.md'), '', 'utf8');
    fs.writeFileSync(path.join(tmpCache, 'gpu-vectors-deadbeef.json'), '{"vectors":[]}', 'utf8');

    const stats = maintainCacheDir(tmpCache);

    assert.equal(fs.existsSync(path.join(tmpCache, 'bayesian-priors.json')), false);
    assert.equal(fs.existsSync(path.join(tmpCache, 'pitfall-ledger.json')), false);
    assert.equal(fs.readFileSync(path.join(tmpCache, 'domain-priors.json'), 'utf8'), priorsPayload);
    assert.equal(fs.readFileSync(path.join(tmpCache, 'pitfalls-ledger.json'), 'utf8'), pitfallsPayload);

    assert.equal(fs.existsSync(path.join(tmpCache, 'repomap-deadbeef.json')), false);
    assert.equal(fs.existsSync(path.join(tmpCache, 'compaction-digest-deadbeef.md')), false);
    assert.equal(fs.existsSync(path.join(tmpCache, 'gpu-vectors-deadbeef.json')), false);

    assert.ok(stats.legacyRemoved >= 2);
    assert.ok(stats.repomapsRemoved >= 1);
    assert.ok(stats.digestsPruned >= 1);
    assert.ok(stats.vectorsPurged >= 1);
  } finally {
    try {
      assertFileUnchanged(routerStateSnap);
    } finally {
      try { fs.rmSync(tmpCache, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }); } catch {}
    }
  }
});

test('buildReleasePackages({ zipOnly: true }) emits verified ZIP, SHA256SUMS.txt, release-manifest.json, and sanitized state', () => {
  const routerStateSnap = snapshotFile(REPO_ROUTER_STATE_PATH);
  const uiHtmlSnap = snapshotFile(REPO_UI_HTML_PATH);
  const tmpOut = fs.mkdtempSync(path.join(os.tmpdir(), 'amr-pack-life-'));

  try {
    const packRes = buildReleasePackages({
      repoRoot: ROOT_DIR,
      outDir: tmpOut,
      zipOnly: true,
      silent: true,
    });

    assert.equal(packRes.ok, true);
    assert.equal(fs.existsSync(packRes.zipPath), true);
    assert.equal(fs.existsSync(packRes.sumsPath), true);
    assert.equal(fs.existsSync(packRes.manifestPath), true);

    const zipBuf = fs.readFileSync(packRes.zipPath);
    const actualSha256 = crypto.createHash('sha256').update(zipBuf).digest('hex');

    const sumsText = fs.readFileSync(packRes.sumsPath, 'utf8');
    const zipFileName = path.basename(packRes.zipPath);
    const sumLines = sumsText.trim().split(/\r?\n/);
    const matchingSumLine = sumLines.find((line) => line.endsWith(`  ${zipFileName}`));
    assert.ok(matchingSumLine, `SHA256SUMS.txt missing entry for ${zipFileName}`);
    assert.equal(matchingSumLine.split(/\s+/)[0], actualSha256);

    const manifest = JSON.parse(fs.readFileSync(packRes.manifestPath, 'utf8'));
    const zipArtifact = manifest.artifacts?.find((a) => a.fileName === zipFileName);
    assert.ok(zipArtifact, 'release-manifest.json missing zip artifact entry');
    assert.equal(path.isAbsolute(String(zipArtifact.path || '')), false, 'release-manifest.json must not leak local absolute paths');
    assert.equal(zipArtifact.sha256, actualSha256);
    assert.equal(zipArtifact.bytes, zipBuf.length);

    // Parse ZIP central directory and validate contents
    const entries = parseZipCentralDirectory(zipBuf);
    assert.ok(entries.length > 10, 'Expected release ZIP to contain plugin files');

    for (const entry of entries) {
      const normalized = entry.name.replace(/\\/g, '/');
      assert.equal(
        /(?:^|\/)tests\//.test(normalized),
        false,
        `Archive must not contain tests/ entry: ${normalized}`
      );
      assert.equal(
        /(?:^|\/)\.cache\//.test(normalized),
        false,
        `Archive must not contain .cache/ entry: ${normalized}`
      );
      assert.equal(
        /(?:^|\/)ui-src\//.test(normalized),
        false,
        `Archive must not contain ui-src/ entry: ${normalized}`
      );
      assert.equal(
        /(?:^|\/)(?:jsconfig\.json|\.oxlintrc\.json)$/.test(normalized),
        false,
        `Archive must not contain dev config entry: ${normalized}`
      );
    }

    const stateEntry = entries.find((e) => e.name === 'antigravity-model-router/router-state.json');
    assert.ok(stateEntry, 'Expected antigravity-model-router/router-state.json inside release ZIP');

    const packagedState = JSON.parse(readZipEntryBuffer(zipBuf, stateEntry).toString('utf8'));
    assert.equal(packagedState.onboardingCompleted, false);
    assert.equal(packagedState.gpuEnabled, false);
    assert.equal(packagedState.gpuModelsDir, '');
  } finally {
    try {
      assertFileUnchanged(routerStateSnap);
      assertFileUnchanged(uiHtmlSnap);
    } finally {
      try { fs.rmSync(tmpOut, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }); } catch {}
    }
  }
});

test('install.js safety guards: uninstall refuses unmarked dir, install blocks subpath target, nested exclusions pruned, CLI args validated, corrupted cache healed', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'amr-install-guards-'));
  try {
    // 1. runUninstall refuses to delete an unmarked directory
    const unrelatedDir = path.join(tmpRoot, 'important-user-folder');
    fs.mkdirSync(unrelatedDir, { recursive: true });
    fs.writeFileSync(path.join(unrelatedDir, 'notes.txt'), 'keep me', 'utf8');
    const badUninstall = runUninstall({ targetDir: unrelatedDir, silent: true, lang: 'en' });
    assert.equal(badUninstall.ok, false);
    assert.equal(badUninstall.removed, false);
    assert.equal(fs.existsSync(path.join(unrelatedDir, 'notes.txt')), true);

    // 2. runInstall refuses when targetDir is inside srcRoot
    const srcRoot = path.join(tmpRoot, 'src-repo');
    fs.mkdirSync(path.join(srcRoot, 'sidecars', 'panel'), { recursive: true });
    fs.mkdirSync(path.join(srcRoot, 'skills', 'bundled'), { recursive: true });
    fs.writeFileSync(path.join(srcRoot, 'plugin.json'), JSON.stringify({ name: 'antigravity-model-router', version: '4.0.5' }), 'utf8');
    fs.writeFileSync(path.join(srcRoot, 'router-state.json'), JSON.stringify({ uiLanguage: 'en' }), 'utf8');
    fs.writeFileSync(path.join(srcRoot, 'sidecars', 'panel', 'ui.html'), '<html></html>', 'utf8');
    fs.writeFileSync(path.join(srcRoot, 'skills', 'bundled', 'SKILL.md'), '---\nname: bundled\ndescription: bundled\n---\n', 'utf8');

    const subpathRes = runInstall({
      srcRoot,
      targetDir: path.join(srcRoot, 'nested-out'),
      silent: true,
      lang: 'en',
    });
    assert.equal(subpathRes.ok, false);
    assert.equal(fs.existsSync(path.join(srcRoot, 'nested-out')), false);

    // 3. Stale NESTED_EXCLUDE directories (e.g. ui-src) are pruned on upgrade while preserving project-* skills
    const destRoot = path.join(tmpRoot, 'dest-plugin');
    fs.mkdirSync(path.join(destRoot, 'sidecars', 'panel', 'ui-src'), { recursive: true });
    fs.writeFileSync(path.join(destRoot, 'sidecars', 'panel', 'ui-src', 'stale.js'), '// stale', 'utf8');
    fs.mkdirSync(path.join(destRoot, 'skills', 'project-local'), { recursive: true });
    fs.writeFileSync(path.join(destRoot, 'skills', 'project-local', 'SKILL.md'), '---\nname: project-local\ndescription: local\n---\n', 'utf8');

    const installRes = runInstall({ srcRoot, targetDir: destRoot, silent: true, lang: 'en' });
    assert.equal(installRes.ok, true);
    assert.equal(fs.existsSync(path.join(destRoot, 'sidecars', 'panel', 'ui-src')), false);
    assert.equal(fs.existsSync(path.join(destRoot, 'skills', 'project-local', 'SKILL.md')), true);

    // 4. parseInstallCliArgs catches missing flag values and unknown arguments, and CLI exits non-zero
    const missingTarget = parseInstallCliArgs(['--target', '--silent']);
    assert.equal(missingTarget.targetDir, '');
    assert.equal(missingTarget.silent, true);
    assert.ok(missingTarget.errors.length > 0);

    const missingLang = parseInstallCliArgs(['--lang', '--dry-run']);
    assert.equal(missingLang.lang, '');
    assert.ok(missingLang.errors.length > 0);

    const unknownArg = parseInstallCliArgs(['--taget', path.join(tmpRoot, 'x')]);
    assert.deepEqual(unknownArg.unknownArgs, ['--taget', path.join(tmpRoot, 'x')]);
    assert.ok(unknownArg.errors.length > 0);

    assert.throws(
      () => {
        execFileSync(process.execPath, [path.join(ROOT_DIR, 'install.js'), '--lang=en', '--taget', destRoot], {
          cwd: ROOT_DIR,
          encoding: 'utf8',
          stdio: 'pipe',
          timeout: 10000,
        });
      },
      (err) => err?.status === 1 && /Unknown argument:\s*--taget/.test(String(err?.stderr || ''))
    );

    // 5. maintainCacheDir self-heals corrupted JSON caches
    const cacheDir = path.join(tmpRoot, 'corrupt-cache');
    fs.mkdirSync(cacheDir, { recursive: true });
    fs.writeFileSync(path.join(cacheDir, 'circuit-breaker.json'), '{broken json', 'utf8');
    fs.writeFileSync(path.join(cacheDir, 'compaction-state.json'), '{broken json', 'utf8');
    const maintRes = maintainCacheDir(cacheDir);
    assert.equal(fs.existsSync(path.join(cacheDir, 'circuit-breaker.json')), false);
    assert.equal(fs.existsSync(path.join(cacheDir, 'compaction-state.json')), false);
    assert.ok(maintRes.legacyRemoved >= 2);

    // 6. install.sh avoids double 'v$(node -v)'
    const installSh = fs.readFileSync(path.join(ROOT_DIR, 'install.sh'), 'utf8');
    assert.equal(installSh.includes('v$(node -v)'), false);
    assert.match(installSh, /\[\[ "\$NODE_MAJOR" =~ \^\[0-9\]\+\$ \]\]/);
    assert.match(installSh, /case "\$INSTALL_LANG" in/);

    // 7. Batch 6 regressions: null guards in install/pack-release
    assert.doesNotThrow(() => getInstallStatus(null));
    assert.doesNotThrow(() => maintainCacheDir(null));
    assert.equal(pruneRootOrphans(null, null), 0);
    assert.equal(buildZipBuffer([null]).length, 22);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('Batch 6 regressions: edge-tts-v2 NaN guard & media script isMain guards', async () => {
  const { generateSecMsGecV2, buildWinRtTtsPowerShellScript } = await import('../scripts/lib/edge-tts-v2.mjs');
  assert.match(generateSecMsGecV2(NaN), /^[0-9A-F]{16}-[0-9A-F]{64}$/);
  await assert.doesNotReject(import('../scripts/capture-live-media.mjs'));

  // AUD-490: WinRT DataReader.LoadAsync must be wrapped via AsTask<uint32>
  const psScript = buildWinRtTtsPowerShellScript("C:\\tmp\\o'clock.tmp.txt", "C:\\tmp\\o'clock.tmp.wav");
  assert.match(psScript, /\$asTask\.MakeGenericMethod\(\[uint32\]\)\.Invoke\(\$null, @\(\$loadOp\)\)/);
  assert.equal(psScript.includes('.LoadAsync([uint32]$stream.Size).GetAwaiter()'), false);
  assert.ok(psScript.includes("C:\\tmp\\o''clock.tmp.txt"));
  assert.ok(psScript.includes("C:\\tmp\\o''clock.tmp.wav"));

  if (process.platform === 'win32') {
    const tmpTts = fs.mkdtempSync(path.join(os.tmpdir(), 'amr-aud490-'));
    try {
      const txtPath = path.join(tmpTts, "sample o'clock.tmp.txt");
      const wavPath = path.join(tmpTts, "sample o'clock.tmp.wav");
      fs.writeFileSync(txtPath, 'Тест синтеза речи', 'utf8');
      const livePs = buildWinRtTtsPowerShellScript(txtPath, wavPath);
      execFileSync('powershell', ['-NoProfile', '-Command', livePs], {
        windowsHide: true,
        encoding: 'utf8',
        timeout: 15000,
      });
      const wavBuf = fs.readFileSync(wavPath);
      assert.ok(wavBuf.length > 44, 'WinRT synthesis must produce non-empty WAV');
      assert.equal(wavBuf.subarray(0, 4).toString('ascii'), 'RIFF');
    } finally {
      fs.rmSync(tmpTts, { recursive: true, force: true });
    }
  }
});

test('AUD-234 regression: runInstall and pruneRootOrphans reject fsRoot, homedir, and ancestor targets without deleting files', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'amr-aud234-'));
  try {
    const parentDir = path.join(tmpRoot, 'parent');
    const srcRoot = path.join(parentDir, 'src');
    const siblingDir = path.join(parentDir, 'sibling-dir');
    const keepFile = path.join(parentDir, 'keep.txt');
    const siblingFile = path.join(siblingDir, 'data.txt');

    fs.mkdirSync(srcRoot, { recursive: true });
    fs.mkdirSync(siblingDir, { recursive: true });
    fs.writeFileSync(path.join(srcRoot, 'plugin.json'), JSON.stringify({ name: 'antigravity-model-router', version: '4.10.0' }), 'utf8');
    fs.writeFileSync(path.join(srcRoot, 'router-state.json'), JSON.stringify({ uiLanguage: 'ru' }), 'utf8');
    fs.writeFileSync(keepFile, 'keep-me', 'utf8');
    fs.writeFileSync(siblingFile, 'sibling-data', 'utf8');

    const ancestorRes = runInstall({ srcRoot, targetDir: parentDir, silent: true });
    assert.equal(ancestorRes.ok, false);
    assert.equal(fs.existsSync(srcRoot), true);
    assert.equal(fs.readFileSync(keepFile, 'utf8'), 'keep-me');
    assert.equal(fs.readFileSync(siblingFile, 'utf8'), 'sibling-data');

    const dryAncestorRes = runInstall({ srcRoot, targetDir: parentDir, dryRun: true, silent: true });
    assert.equal(dryAncestorRes.ok, false);

    const homeRes = runInstall({ srcRoot, targetDir: os.homedir(), silent: true });
    assert.equal(homeRes.ok, false);

    const rootRes = runInstall({ srcRoot, targetDir: path.parse(tmpRoot).root, silent: true });
    assert.equal(rootRes.ok, false);

    assert.equal(pruneRootOrphans(srcRoot, parentDir), 0);
    assert.equal(pruneRootOrphans(srcRoot, os.homedir()), 0);
    assert.equal(pruneRootOrphans(srcRoot, path.parse(tmpRoot).root), 0);
    assert.equal(fs.existsSync(srcRoot), true);
    assert.equal(fs.readFileSync(keepFile, 'utf8'), 'keep-me');
    assert.equal(fs.readFileSync(siblingFile, 'utf8'), 'sibling-data');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('SEAM-017 & SEAM-018: router-state.json matches DEFAULT_STATE keys/defaults and sanitizeMergedState migrates legacy fields', () => {
  const repoState = JSON.parse(fs.readFileSync(REPO_ROUTER_STATE_PATH, 'utf8'));
  const expectedKeys = Object.keys(DEFAULT_STATE).sort();
  const actualKeys = Object.keys(repoState).sort();
  assert.deepEqual(actualKeys, expectedKeys);
  assert.equal(repoState.subscriptionTier, 'pro');
  assert.equal(repoState.gpuEnabled, false);
  assert.equal(repoState.uiLanguage, 'en');
  assert.deepEqual(repoState.panelBlockOrder, DEFAULT_PANEL_BLOCK_ORDER);
  assert.deepEqual(repoState.panelCollapsedCards, {});

  const migrated = sanitizeMergedState({
    domains: { legacy: true },
    panelTheme: 'amber_hive',
    panelFullTab: 'core',
    panelViewMode: 'legacy_bad',
    panelUiScale: 115,
    panelBlockOrder: ['smartProjectBanner', 'telemetrySwarmSpoiler'],
    panelOpenSpoilers: { deadSpoiler: true, __proto__: true },
    skillModes: { my_skill: 'off', pinned_skill: 'pinned', __proto__: 'off' },
  });
  assert.equal(Object.hasOwn(migrated, 'domains'), false);
  assert.equal(migrated.panelTheme, 'glass_teal');
  assert.equal(migrated.panelFullTab, 'settings');
  assert.equal(migrated.panelViewMode, 'full');
  assert.equal(migrated.panelUiScale, '115');
  assert.equal(migrated.panelBlockOrder[0], 'agLiveProgressWrap');
  assert.equal(migrated.panelBlockOrder.includes('swarmTelemetryCard'), true);
  assert.deepEqual(migrated.panelOpenSpoilers, {});
  assert.deepEqual(migrated.skillModes, { my_skill: 'off' });
});

test('AUD-190 & AUD-193: install recovers corrupt/0-byte state from backup and non-purge uninstall aborts on backup failure', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'amr-aud190-193-'));
  try {
    const destRoot = path.join(tmpRoot, 'antigravity-model-router');
    const first = runInstall({ targetDir: destRoot, silent: true });
    assert.equal(first.ok, true);

    const destStatePath = path.join(destRoot, 'router-state.json');
    const customState = {
      ...JSON.parse(fs.readFileSync(destStatePath, 'utf8')),
      subscriptionTier: 'ultra',
      uiLanguage: 'ru',
      onboardingCompleted: true,
      hardwareProfiled: true,
    };
    fs.writeFileSync(destStatePath, JSON.stringify(customState, null, 2) + '\n', 'utf8');
    // Seed internal backup and then corrupt dest router-state.json
    const seedRes = runInstall({ targetDir: destRoot, silent: true });
    assert.equal(seedRes.ok, true);
    fs.writeFileSync(destStatePath, '{corrupted-json', 'utf8');

    const recoveredFromInternal = runInstall({ targetDir: destRoot, silent: true });
    assert.equal(recoveredFromInternal.ok, true);
    assert.equal(recoveredFromInternal.restoredFromBackup, true);
    const afterInternal = JSON.parse(fs.readFileSync(destStatePath, 'utf8'));
    assert.equal(afterInternal.subscriptionTier, 'ultra');
    assert.equal(afterInternal.uiLanguage, 'ru');

    // Now write external backup, remove internal backup, make router-state.json 0-byte, and verify external backup recovery
    const extBackup = path.join(tmpRoot, 'antigravity-model-router-state.backup.json');
    fs.writeFileSync(extBackup, JSON.stringify(customState, null, 2) + '\n', 'utf8');
    fs.rmSync(path.join(destRoot, '.cache', 'router-state.backup.json'), { force: true });
    fs.writeFileSync(destStatePath, '', 'utf8');

    const dryRecover = runInstall({ targetDir: destRoot, dryRun: true, silent: true });
    assert.equal(dryRecover.ok, true);
    assert.equal(dryRecover.restoredFromBackup, true);
    const recoveredFromExternal = runInstall({ targetDir: destRoot, silent: true });
    assert.equal(recoveredFromExternal.ok, true);
    assert.equal(recoveredFromExternal.restoredFromBackup, true);
    assert.equal(JSON.parse(fs.readFileSync(destStatePath, 'utf8')).subscriptionTier, 'ultra');

    // AUD-193: Make externalBackup an existing directory so writing backup fails -> non-purge uninstall MUST abort without deleting destRoot
    fs.rmSync(extBackup, { recursive: true, force: true });
    fs.mkdirSync(extBackup, { recursive: true });
    const abortUninstall = runUninstall({ targetDir: destRoot, purge: false, silent: true });
    assert.equal(abortUninstall.ok, false);
    assert.equal(abortUninstall.removed, false);
    assert.equal(fs.existsSync(destStatePath), true, 'Aborting uninstall must preserve router-state.json');
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});

test('install.js EXCLUDE and pack-release.mjs omit jsconfig.json and .oxlintrc.json dev configs', () => {
  assert.equal(EXCLUDE.has('jsconfig.json'), true);
  assert.equal(EXCLUDE.has('.oxlintrc.json'), true);
  assert.equal(ROOT_FILES.includes('jsconfig.json'), false);
  assert.equal(ROOT_FILES.includes('.oxlintrc.json'), false);

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'amr-devcfg-excl-'));
  try {
    const srcRoot = path.join(tmpRoot, 'src-repo');
    const destClean = path.join(tmpRoot, 'dest-clean');
    const destStale = path.join(tmpRoot, 'dest-stale');
    const packOut = path.join(tmpRoot, 'pack-out');

    fs.mkdirSync(path.join(srcRoot, 'sidecars', 'panel'), { recursive: true });
    fs.writeFileSync(path.join(srcRoot, 'plugin.json'), JSON.stringify({ name: 'antigravity-model-router', version: '4.14.4' }), 'utf8');
    fs.writeFileSync(path.join(srcRoot, 'package.json'), JSON.stringify({ name: 'antigravity-model-router', version: '4.14.4' }), 'utf8');
    fs.writeFileSync(path.join(srcRoot, 'router-state.json'), JSON.stringify({ uiLanguage: 'en' }), 'utf8');
    fs.writeFileSync(path.join(srcRoot, 'mcp_config.json'), JSON.stringify({ mcpServers: {} }), 'utf8');
    fs.writeFileSync(path.join(srcRoot, 'sidecars', 'panel', 'ui.html'), '<html></html>', 'utf8');
    fs.writeFileSync(path.join(srcRoot, 'jsconfig.json'), JSON.stringify({ compilerOptions: { checkJs: true } }), 'utf8');
    fs.writeFileSync(path.join(srcRoot, '.oxlintrc.json'), JSON.stringify({ rules: {} }), 'utf8');

    // Clean install omits dev configs present in srcRoot
    const cleanRes = runInstall({ srcRoot, targetDir: destClean, silent: true, lang: 'en' });
    assert.equal(cleanRes.ok, true);
    assert.equal(fs.existsSync(path.join(destClean, 'plugin.json')), true);
    assert.equal(fs.existsSync(path.join(destClean, 'jsconfig.json')), false);
    assert.equal(fs.existsSync(path.join(destClean, '.oxlintrc.json')), false);

    // Upgrade install prunes pre-existing stale dev configs from target plugin dir
    fs.mkdirSync(destStale, { recursive: true });
    fs.writeFileSync(path.join(destStale, 'jsconfig.json'), '{"stale":true}', 'utf8');
    fs.writeFileSync(path.join(destStale, '.oxlintrc.json'), '{"stale":true}', 'utf8');
    const upgradeRes = runInstall({ srcRoot, targetDir: destStale, silent: true, lang: 'en' });
    assert.equal(upgradeRes.ok, true);
    assert.equal(fs.existsSync(path.join(destStale, 'jsconfig.json')), false);
    assert.equal(fs.existsSync(path.join(destStale, '.oxlintrc.json')), false);

    // Release bundle ZIP omits dev configs present in repoRoot
    const packRes = buildReleasePackages({ repoRoot: srcRoot, outDir: packOut, zipOnly: true, silent: true });
    assert.equal(packRes.ok, true);
    const zipEntries = parseZipCentralDirectory(fs.readFileSync(packRes.zipPath));
    const entryNames = zipEntries.map((e) => e.name.replace(/\\/g, '/'));
    assert.equal(entryNames.includes('antigravity-model-router/plugin.json'), true);
    assert.equal(entryNames.some((n) => /(?:^|\/)jsconfig\.json$/.test(n)), false);
    assert.equal(entryNames.some((n) => /(?:^|\/)\.oxlintrc\.json$/.test(n)), false);
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 });
  }
});
