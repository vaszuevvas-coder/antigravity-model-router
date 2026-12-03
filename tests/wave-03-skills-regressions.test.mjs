import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { registerSuiteLifecycle } from './helpers/router-test-env.mjs';
import { fileURLToPath } from 'node:url';
import { auditGithubPublish } from '../skills/github-publish-guard/scripts/audit-github-publish.mjs';
import {
  MEDIA_RENDER_HARNESS_PROFILES,
  buildMediaRenderHarnessSpec,
  probeMediaRenderTools,
  validateComfyUiVramPlan,
} from '../skills/cli-anything-harness/scripts/scaffold-cli-harness.mjs';
import { searchOpenMedia } from '../skills/ui-ux-design-system/scripts/fetch-open-media.mjs';

registerSuiteLifecycle(test);

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

function makeTempDir(prefix = 'wave03-skills-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeFiles(rootDir, files = {}) {
  for (const [rel, content] of Object.entries(files)) {
    const abs = path.join(rootDir, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, content, 'utf8');
  }
}

function runGit(args, cwd) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
    windowsHide: true,
  });
}

function initGitRepo(repoDir) {
  runGit(['init'], repoDir);
  runGit(['config', 'user.email', 'test@example.com'], repoDir);
  runGit(['config', 'user.name', 'Test User'], repoDir);
}

// ============================================================================
// AUD-601: Unreadable working-tree / staged blob files must not be swallowed
// ============================================================================
test('AUD-601: working-tree read failure emits unreadable_file error and does not increment scannedFiles', () => {
  const repoDir = makeTempDir('wave03-aud601-wt-');
  const origReadFileSync = fs.readFileSync;
  try {
    writeFiles(repoDir, {
      'LICENSE': 'MIT\n',
      '.gitignore': 'node_modules/\n',
      'README.md': '# Demo\n',
      'src/clean.js': 'export const ok = true;\n',
      'src/locked-secret.js': 'export const secret = "placeholder";\n',
    });

    const lockedTarget = path.resolve(repoDir, 'src', 'locked-secret.js');
    fs.readFileSync = function patchedReadFileSync(targetPath, ...rest) {
      if (typeof targetPath === 'string' && path.resolve(targetPath) === lockedTarget) {
        const err = new Error('EBUSY: resource busy or locked');
        err.code = 'EBUSY';
        throw err;
      }
      return origReadFileSync.call(fs, targetPath, ...rest);
    };

    const res = auditGithubPublish({
      rootDir: repoDir,
      stagedOnly: false,
      currentUsername: 'otheruser',
      currentHostname: 'OTHERHOST',
    });

    assert.equal(res.ok, false, 'Unreadable file must block audit instead of returning ok: true');
    assert.ok(
      res.errors.some((e) => e.ruleId === 'unreadable_file' && e.file === 'src/locked-secret.js'),
      `Expected unreadable_file error for src/locked-secret.js, got: ${JSON.stringify(res.errors)}`,
    );
    // 5 files exist on disk, 1 failed to read -> only 4 actually inspected
    assert.equal(res.scannedFiles, 4);
  } finally {
    fs.readFileSync = origReadFileSync;
    try { fs.rmSync(repoDir, { recursive: true, force: true }); } catch {}
  }
});

test('AUD-601: stagedOnly uses blob OID from ls-files and emits unreadable_file error when staged blob fails to read', () => {
  const repoDir = makeTempDir('wave03-aud601-staged-');
  try {
    writeFiles(repoDir, {
      'README.md': '# Demo\n',
      'src/base.js': 'export const base = 1;\n',
    });
    initGitRepo(repoDir);
    runGit(['add', '.'], repoDir);
    runGit(['commit', '-m', 'init'], repoDir);

    // Stage a new file, find its loose blob object in .git/objects, and remove it to force git cat-file failure
    const stagedRel = 'src/broken-blob.js';
    writeFiles(repoDir, { [stagedRel]: 'export const val = "test";\n' });
    runGit(['add', stagedRel], repoDir);
    const lsOut = runGit(['ls-files', '-s', '--', stagedRel], repoDir).trim();
    const oid = lsOut.split(/\s+/)[1];
    assert.match(oid, /^[0-9a-f]{40,64}$/i);

    const objPath = path.join(repoDir, '.git', 'objects', oid.slice(0, 2), oid.slice(2));
    assert.equal(fs.existsSync(objPath), true);
    fs.chmodSync(objPath, 0o666);
    fs.unlinkSync(objPath);

    const res = auditGithubPublish({
      rootDir: repoDir,
      stagedOnly: true,
      currentUsername: 'otheruser',
      currentHostname: 'OTHERHOST',
    });

    assert.equal(res.ok, false);
    assert.equal(res.scannedFiles, 0, 'Failed staged blob read must not increment scannedFiles');
    assert.ok(
      res.errors.some((e) => e.ruleId === 'unreadable_file' && e.file === stagedRel),
      `Expected unreadable_file error for ${stagedRel}, got: ${JSON.stringify(res.errors)}`,
    );
  } finally {
    try { fs.rmSync(repoDir, { recursive: true, force: true }); } catch {}
  }
});

// ============================================================================
// AUD-599: stagedOnly audits Git index for Gate 1b and Gate 3, not working tree
// ============================================================================
test('AUD-599: stagedOnly audits Git index in Gate 1b and Gate 3 (catches staged leaks even if worktree is cleaned, ignores unstaged edits)', () => {
  const repoDir = makeTempDir('wave03-aud599-');
  try {
    const cleanPkg = JSON.stringify({ name: 'demo-plugin', version: '1.0.0' }, null, 2);
    const cleanPlugin = JSON.stringify({ name: 'demo-plugin', version: '1.0.0' }, null, 2);
    const cleanState = JSON.stringify({
      hardwareProfiled: false,
      onboardingCompleted: false,
      gpuEnabled: false,
      gpuModelsDir: '',
      gpuOllamaDir: '',
    }, null, 2);
    const cleanReadme = '# Demo Plugin v1.0.0\n\nIncludes 1 built-in skills and 1 automated test suites.\nSee [Docs](docs/guide.md).\n';
    const cleanChangelog = '# Changelog\n\n## [1.0.0]\n- Init\n';

    writeFiles(repoDir, {
      'LICENSE': 'MIT\n',
      '.gitignore': 'node_modules/\n',
      'package.json': cleanPkg,
      'plugin.json': cleanPlugin,
      'router-state.json': cleanState,
      'README.md': cleanReadme,
      'CHANGELOG.md': cleanChangelog,
      'docs/guide.md': '# Guide\n',
      'skills/alpha/SKILL.md': '# Alpha\n',
      'tests/alpha.test.mjs': 'import test from "node:test";\ntest("ok", () => {});\n',
      'src/app.js': 'export const v = 1;\n',
    });
    initGitRepo(repoDir);
    runGit(['add', '.'], repoDir);
    runGit(['commit', '-m', 'clean baseline'], repoDir);

    // Scenario 1: Unstaged dirty router-state.json, mismatched package.json, broken README,
    // and untracked skill on disk must NOT block an unrelated clean staged commit.
    writeFiles(repoDir, {
      'router-state.json': JSON.stringify({
        hardwareProfiled: true,
        onboardingCompleted: true,
        gpuModelsDir: 'D:\\models',
      }),
      'package.json': JSON.stringify({ name: 'demo-plugin', version: '9.9.9' }),
      'README.md': '# Demo Plugin v0.0.1\nBroken [Link](missing.md)\n',
      'skills/untracked-wip/SKILL.md': '# WIP\n',
      'src/app.js': 'export const v = 2;\n',
    });
    runGit(['add', 'src/app.js'], repoDir);

    const unrelatedRes = auditGithubPublish({
      rootDir: repoDir,
      stagedOnly: true,
      strict: true,
      currentUsername: 'otheruser',
      currentHostname: 'OTHERHOST',
    });
    assert.equal(
      unrelatedRes.ok,
      true,
      `Unstaged disk edits must not block unrelated staged commit: errors=${JSON.stringify(unrelatedRes.errors)} warnings=${JSON.stringify(unrelatedRes.warnings)}`,
    );
    assert.equal(unrelatedRes.metadata.packageVersion, '1.0.0');
    assert.equal(unrelatedRes.metadata.skillsCount, 1);
    assert.equal(unrelatedRes.metadata.testsCount, 1);

    // Scenario 2: Stage dirty router-state.json and mismatched package.json, then clean working tree on disk.
    // stagedOnly MUST still catch both dirty_router_state and version_mismatch from Git index!
    runGit(['add', 'router-state.json', 'package.json'], repoDir);
    writeFiles(repoDir, {
      'router-state.json': cleanState,
      'package.json': cleanPkg,
      'README.md': cleanReadme,
    });

    const stagedDirtyRes = auditGithubPublish({
      rootDir: repoDir,
      stagedOnly: true,
      currentUsername: 'otheruser',
      currentHostname: 'OTHERHOST',
    });
    assert.equal(stagedDirtyRes.ok, false);
    assert.ok(
      stagedDirtyRes.errors.some((e) => e.ruleId === 'dirty_router_state'),
      `Expected dirty_router_state from staged Git index, got: ${JSON.stringify(stagedDirtyRes.errors)}`,
    );
    assert.ok(
      stagedDirtyRes.errors.some((e) => e.ruleId === 'version_mismatch'),
      `Expected version_mismatch from staged Git index, got: ${JSON.stringify(stagedDirtyRes.errors)}`,
    );
  } finally {
    try { fs.rmSync(repoDir, { recursive: true, force: true }); } catch {}
  }
});

// ============================================================================
// AUD-678: validateComfyUiVramPlan rejects 0, negative, and non-finite inputs
// ============================================================================
test('AUD-678: validateComfyUiVramPlan rejects frames=0/NaN/negative/invalid and guards vramGb/width/height', () => {
  // Omitted frames still defaults to valid 49
  const defRes = validateComfyUiVramPlan({ vramGb: 16 });
  assert.equal(defRes.ok, true);
  assert.equal(defRes.exitCode, 0);
  assert.equal(defRes.frames, 49);

  for (const badFrames of [0, '0', -8, NaN, 'invalid', Infinity, -Infinity, '', null, 49.5]) {
    const res = validateComfyUiVramPlan({ vramGb: 16, frames: badFrames });
    assert.equal(res.ok, false, `Expected frames=${String(badFrames)} to fail`);
    assert.equal(res.exitCode, 3);
    assert.ok(
      res.errors.some((e) => e.code === 'ltx_invalid_frame_modulus'),
      `Expected ltx_invalid_frame_modulus for frames=${String(badFrames)}, got: ${JSON.stringify(res.errors)}`,
    );
  }

  for (const badVram of [0, -4, NaN, 'bad', Infinity]) {
    const res = validateComfyUiVramPlan({ vramGb: badVram, frames: 49 });
    assert.equal(res.ok, false, `Expected vramGb=${String(badVram)} to fail`);
    assert.equal(res.exitCode, 3);
    assert.ok(res.errors.some((e) => e.code === 'insufficient_vram'));
  }

  for (const badDim of [0, -100, NaN, 'wide', Infinity]) {
    const resW = validateComfyUiVramPlan({ vramGb: 16, frames: 49, width: badDim, height: 720 });
    assert.equal(resW.ok, false, `Expected width=${String(badDim)} to fail`);
    assert.equal(resW.exitCode, 3);
    assert.ok(resW.errors.some((e) => e.code === 'invalid_resolution'));

    const resH = validateComfyUiVramPlan({ vramGb: 16, frames: 49, width: 1280, height: badDim });
    assert.equal(resH.ok, false, `Expected height=${String(badDim)} to fail`);
    assert.equal(resH.exitCode, 3);
    assert.ok(resH.errors.some((e) => e.code === 'invalid_resolution'));
  }
});

// ============================================================================
// AUD-676: probeMediaRenderTools resolves binaries directly in custom envPath
// ============================================================================
test('AUD-676: probeMediaRenderTools resolves custom envPath without where/which ENOENT and honors empty envPath', () => {
  const tmpBinDir = makeTempDir('wave03-aud676-bin-');
  try {
    const isWin = process.platform === 'win32';
    const fakeFfmpeg = path.join(tmpBinDir, isWin ? 'ffmpeg.exe' : 'ffmpeg');
    fs.writeFileSync(fakeFfmpeg, isWin ? 'MZ' : '#!/bin/sh\nexit 0\n', 'utf8');
    if (!isWin) {
      fs.chmodSync(fakeFfmpeg, 0o755);
    }
    // Create a directory named like blender binary to ensure directories are not reported as executables
    fs.mkdirSync(path.join(tmpBinDir, isWin ? 'blender.exe' : 'blender'), { recursive: true });

    const customProbe = probeMediaRenderTools({ envPath: tmpBinDir });
    assert.equal(customProbe.ok, true);
    assert.equal(customProbe.tools.ffmpeg.installed, true);
    assert.equal(customProbe.tools.ffmpeg.executablePath, fakeFfmpeg);
    assert.equal(customProbe.tools.blender.installed, false);
    assert.equal(customProbe.tools.manim.installed, false);
    assert.equal(customProbe.tools.latex.installed, false);

    // Explicit empty string envPath must NOT fall back to process.env.PATH
    const emptyProbe = probeMediaRenderTools({ envPath: '' });
    assert.equal(emptyProbe.ok, true);
    assert.equal(emptyProbe.tools.ffmpeg.installed, false);
    assert.equal(emptyProbe.tools.ffmpeg.executablePath, null);
    assert.equal(emptyProbe.tools.blender.installed, false);
    assert.equal(emptyProbe.tools.manim.installed, false);
    assert.equal(emptyProbe.tools.latex.installed, false);
  } finally {
    try { fs.rmSync(tmpBinDir, { recursive: true, force: true }); } catch {}
  }
});

// ============================================================================
// AUD-677: buildMediaRenderHarnessSpec blocks Object.prototype key bypass
// ============================================================================
test('AUD-677: buildMediaRenderHarnessSpec rejects Object.prototype keys via API and CLI', () => {
  assert.equal(Object.getPrototypeOf(MEDIA_RENDER_HARNESS_PROFILES), null);

  for (const protoKey of ['constructor', 'toString', 'valueOf', '__proto__', 'hasOwnProperty', 'CONSTRUCTOR']) {
    const res = buildMediaRenderHarnessSpec(protoKey);
    assert.equal(res.ok, false, `Expected "${protoKey}" to be rejected`);
    assert.equal(res.exitCode, 2);
    assert.equal(res.profile, undefined);
    assert.match(String(res.error || ''), /Unknown media profile/i);
  }

  const cliScript = path.join(REPO_ROOT, 'skills', 'cli-anything-harness', 'scripts', 'scaffold-cli-harness.mjs');
  const cliRes = spawnSync(process.execPath, [cliScript, '--media-profile', 'constructor', '--json'], {
    encoding: 'utf8',
    windowsHide: true,
  });
  assert.equal(cliRes.status, 2);
  const parsed = JSON.parse(cliRes.stdout);
  assert.equal(parsed.ok, false);
  assert.equal(parsed.exitCode, 2);
});

// ============================================================================
// AUD-696: Empty requested license still filters Wikimedia non-free/copyrighted media
// ============================================================================
test('AUD-696: searchOpenMedia with empty/blank license still rejects Wikimedia non-free, GFDL, copyrighted, and missing-license files', async () => {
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
              2: { pageid: 2, title: 'File:OkBySa.jpg', imageinfo: [{ url: 'https://upload.wikimedia.org/ok-bysa.jpg', mime: 'image/jpeg', extmetadata: { LicenseShortName: { value: 'CC BY-SA 4.0' } } }] },
              3: { pageid: 3, title: 'File:OkCc0.jpg', imageinfo: [{ url: 'https://upload.wikimedia.org/ok-cc0.jpg', mime: 'image/jpeg', extmetadata: { LicenseShortName: { value: 'CC0' } } }] },
              4: { pageid: 4, title: 'File:OkPd.jpg', imageinfo: [{ url: 'https://upload.wikimedia.org/ok-pd.jpg', mime: 'image/jpeg', extmetadata: { LicenseShortName: { value: 'Public domain' } } }] },
              5: { pageid: 5, title: 'File:BadFairUse.jpg', imageinfo: [{ url: 'https://upload.wikimedia.org/bad-fair.jpg', mime: 'image/jpeg', extmetadata: { LicenseShortName: { value: 'Fair use' } } }] },
              6: { pageid: 6, title: 'File:BadNonFree.jpg', imageinfo: [{ url: 'https://upload.wikimedia.org/bad-nonfree.jpg', mime: 'image/jpeg', extmetadata: { LicenseShortName: { value: 'Non-free logo' } } }] },
              7: { pageid: 7, title: 'File:BadCopyright.jpg', imageinfo: [{ url: 'https://upload.wikimedia.org/bad-copy.jpg', mime: 'image/jpeg', extmetadata: { LicenseShortName: { value: 'Copyrighted free use' } } }] },
              8: { pageid: 8, title: 'File:BadAllRights.jpg', imageinfo: [{ url: 'https://upload.wikimedia.org/bad-arr.jpg', mime: 'image/jpeg', extmetadata: { LicenseShortName: { value: 'All rights reserved' } } }] },
              9: { pageid: 9, title: 'File:BadGfdl.jpg', imageinfo: [{ url: 'https://upload.wikimedia.org/bad-gfdl.jpg', mime: 'image/jpeg', extmetadata: { LicenseShortName: { value: 'GFDL' } } }] },
              10: { pageid: 10, title: 'File:BadMissing.jpg', imageinfo: [{ url: 'https://upload.wikimedia.org/bad-missing.jpg', mime: 'image/jpeg', extmetadata: {} }] },
              11: { pageid: 11, title: 'File:BadProprietary.jpg', imageinfo: [{ url: 'https://upload.wikimedia.org/bad-prop.jpg', mime: 'image/jpeg', extmetadata: { LicenseShortName: { value: 'Custom Commercial License' } } }] },
            },
          },
        });
      },
    };
  };

  for (const emptyLicense of ['', '   ', ',']) {
    const res = await searchOpenMedia({ query: 'cafe', license: emptyLicense, fetchImpl: wikiFetch });
    assert.equal(res.ok, true);
    assert.equal(res.source, 'wikimedia_commons');
    assert.deepEqual(
      res.items.map((x) => x.license).sort(),
      ['CC BY 4.0', 'CC BY-SA 4.0', 'CC0', 'Public domain'],
      `Expected only recognized open licenses for license=${JSON.stringify(emptyLicense)}, got: ${JSON.stringify(res.items.map((x) => x.license))}`,
    );
  }
});
