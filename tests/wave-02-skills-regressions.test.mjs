import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { registerSuiteLifecycle } from './helpers/router-test-env.mjs';
import {
  auditGithubPublish,
  checkVersionAndDocsParity,
  scanTextForFingerprints,
  scanTextForSecrets,
} from '../skills/github-publish-guard/scripts/audit-github-publish.mjs';

registerSuiteLifecycle(test);

function makeTempDir(prefix = 'wave02-gh-guard-') {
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

test('AUD-603: SECRET_RULES detects Google, OpenAI, and Slack keys ending with hyphen', () => {
  const googleKey = ['AIza', 'SyB1234567890123456789012345678901-'].join('');
  const googleTooLong = ['AIza', 'SyB123456789012345678901234567890123'].join('');
  const openaiKey = ['sk-', '12345678901234567890123-'].join('');
  const slackKey = ['xoxb-', '123456789012345-'].join('');
  const slackIdent = ['xoxb-', '1234567890123456_example'].join('');

  const gHits = scanTextForSecrets(`const k = "${googleKey}";`, 'src/a.js');
  assert.equal(gHits.length, 1);
  assert.equal(gHits[0].ruleId, 'secret_google_api');

  assert.equal(scanTextForSecrets(`const k = "${googleTooLong}";`, 'src/a.js').length, 0);

  const oHits = scanTextForSecrets(`const k = "${openaiKey}";`, 'src/a.js');
  assert.equal(oHits.length, 1);
  assert.equal(oHits[0].ruleId, 'secret_openai_key');

  const sHits = scanTextForSecrets(`const k = "${slackKey}";`, 'src/a.js');
  assert.equal(sHits.length, 1);
  assert.equal(sHits[0].ruleId, 'secret_slack_token');

  assert.equal(scanTextForSecrets(`const id = "${slackIdent}";`, 'src/a.js').length, 0);
});

test('AUD-598: JS/TS regex masking preserves secrets and paths inside block comments, strings, and nested/multiline templates', () => {
  const tok = ['ghp', '_1234567890abcdefghij1234567890'].join('');

  // 1. Apostrophe inside block comment must not invert quote state
  const c1 = `/* user's key */ const s = 'x=/${tok}/v1';`;
  assert.equal(scanTextForSecrets(c1, 'src/a.js').filter((f) => f.ruleId === 'secret_gh_pat').length, 1);

  // 2. Single-line and multi-line block comments containing /secret/
  const c2 = `/* endpoint: /${tok}/v1 */`;
  assert.equal(scanTextForSecrets(c2, 'src/a.js').filter((f) => f.ruleId === 'secret_gh_pat').length, 1);
  const c2Multi = `/*\n  endpoint: /${tok}/v1\n*/`;
  assert.equal(scanTextForSecrets(c2Multi, 'src/a.js').filter((f) => f.ruleId === 'secret_gh_pat').length, 1);

  // 3. Multi-line template literal
  const c3 = `const s = \`\n  url=/${tok}/v1\n\`;`;
  assert.equal(scanTextForSecrets(c3, 'src/a.js').filter((f) => f.ruleId === 'secret_gh_pat').length, 1);

  // 4. Nested template literal and outer template tail after object braces
  const c4 = `const s = \`head \${\`url=/${tok}/v1\`} tail\`;`;
  assert.equal(scanTextForSecrets(c4, 'src/a.js').filter((f) => f.ruleId === 'secret_gh_pat').length, 1);
  const c5 = `const s = \`head \${JSON.stringify({ a: 1 })} tail=/${tok}/v1\`;`;
  assert.equal(scanTextForSecrets(c5, 'src/a.js').filter((f) => f.ruleId === 'secret_gh_pat').length, 1);

  // 5. Fingerprints inside multi-line template and block comment are not masked
  const fpSrc = '/* user\'s path */\nconst tpl = `\n  dir=/Users/realdev_prod/app\n`;\n';
  const fpHits = scanTextForFingerprints(fpSrc, 'src/paths.ts', { currentUsername: 'other' });
  assert.ok(fpHits.some((f) => f.ruleId === 'abs_home_path'));

  // 6. Legitimate JS regex literals remain masked
  const safeRegex = 'const HOME_RE = /\\/Users\\/jdoe_prod\\/secret/i;';
  assert.equal(scanTextForFingerprints(safeRegex, 'src/detector.mjs', { currentUsername: 'other' }).length, 0);
});

test('AUD-600: collectFilesToAudit resolves repoRelPrefix for staged subdirectory accessed via symlink/junction', () => {
  const baseDir = makeTempDir('wave02-aud600-');
  const repoDir = path.join(baseDir, 'repo');
  const subDir = path.join(repoDir, 'packages', 'app');
  const linkDir = path.join(baseDir, 'link-to-app');
  const tok = ['ghp', '_9876543210abcdefghij9876543210'].join('');

  try {
    writeFiles(repoDir, {
      'README.md': '# Monorepo\n',
      'packages/app/index.js': 'export const ok = true;\n',
    });
    runGit(['init'], repoDir);
    runGit(['config', 'user.email', 'test@example.com'], repoDir);
    runGit(['config', 'user.name', 'Test User'], repoDir);
    runGit(['add', '.'], repoDir);
    runGit(['commit', '-m', 'init'], repoDir);

    // Stage a secret inside the subdirectory
    fs.writeFileSync(path.join(subDir, 'leak.js'), `export const k = "${tok}";\n`, 'utf8');
    runGit(['add', 'packages/app/leak.js'], repoDir);

    fs.symlinkSync(subDir, linkDir, process.platform === 'win32' ? 'junction' : 'dir');

    const res = auditGithubPublish({
      rootDir: linkDir,
      stagedOnly: true,
      currentUsername: 'otheruser',
      currentHostname: 'OTHERHOST',
    });
    assert.equal(res.scannedFiles, 1);
    assert.equal(res.ok, false);
    assert.ok(res.errors.some((e) => e.ruleId === 'secret_gh_pat' && e.file === 'leak.js'));
  } finally {
    try { fs.rmSync(linkDir, { recursive: true, force: true }); } catch {}
    try { fs.rmSync(baseDir, { recursive: true, force: true }); } catch {}
  }
});

test('AUD-602: scanTextForSecrets and scanTextForFingerprints avoid false positives at 8192/7936 chunk boundaries', () => {
  const ghExample = ['ghp', '_12345678901234567890_example'].join('');
  const awsOverlong = ['AKIA', '1234567890ABCDEFGH'].join('');
  const awsPrefixed = ['X', 'AKIA', '1234567890ABCDEF'].join('');
  const awsReal = ['AKIA', '1234567890ABCDEF'].join('');

  // End-of-chunk truncation at 8192
  assert.deepEqual(scanTextForSecrets(' '.repeat(8168) + ghExample, 'src/a.js'), []);
  assert.deepEqual(scanTextForSecrets(' '.repeat(8172) + awsOverlong, 'src/a.js'), []);

  // Start-of-chunk synthetic boundary at 7936
  assert.deepEqual(scanTextForSecrets(' '.repeat(7935) + awsPrefixed + ' '.repeat(300), 'src/a.js'), []);
  assert.deepEqual(
    scanTextForFingerprints(' '.repeat(7930) + 'foo.io/Users/jdoe_real/app' + ' '.repeat(300), 'src/a.js', { currentUsername: 'other' }),
    [],
  );
  assert.deepEqual(
    scanTextForFingerprints(' '.repeat(7935) + 'XC:\\Users\\jdoe_real\\app' + ' '.repeat(300), 'src/a.js', { currentUsername: 'other' }),
    [],
  );
  assert.deepEqual(
    scanTextForFingerprints(' '.repeat(7935) + 'v10.1.2.3' + ' '.repeat(300), 'src/a.js', { currentUsername: 'other' }),
    [],
  );

  // Legitimate matches aligned right at offset 7936 after delimiter are still caught once (no duplicate)
  const validAws = scanTextForSecrets(' '.repeat(7936) + awsReal + ' '.repeat(300), 'src/a.js');
  assert.equal(validAws.length, 1);
  assert.equal(validAws[0].ruleId, 'secret_aws_key');

  const validUnix = scanTextForFingerprints(' '.repeat(7936) + '/Users/jdoe_real/app' + ' '.repeat(300), 'src/a.js', { currentUsername: 'other' });
  assert.equal(validUnix.length, 1);
  assert.equal(validUnix[0].ruleId, 'abs_home_path');
});

test('AUD-604: checkVersionAndDocsParity ignores fenced code comments, supports SemVer prerelease/build, and escapes regex chars', () => {
  // 1. README H1 without version + fenced bash comment with v20.0.0 must not trigger readme_version_mismatch
  const dir1 = makeTempDir('wave02-aud604-1-');
  try {
    writeFiles(dir1, {
      'package.json': JSON.stringify({ name: 'demo', version: '1.2.3-rc.1' }),
      'README.md': '# Demo App\n\n```bash\n# Requires Node v20.0.0\nnpm start\n```\n',
      'CHANGELOG.md': '# Changelog\n\n## [1.2.3-rc.1] — 2026-12-03\n- RC release\n',
    });
    const res1 = checkVersionAndDocsParity(dir1);
    assert.equal(res1.findings.some((f) => f.ruleId === 'readme_version_mismatch'), false);
    assert.equal(res1.findings.some((f) => f.ruleId === 'changelog_version_missing'), false);
  } finally {
    fs.rmSync(dir1, { recursive: true, force: true });
  }

  // 2. README H1 with matching prerelease version passes; mismatched prerelease fails
  const dir2 = makeTempDir('wave02-aud604-2-');
  try {
    writeFiles(dir2, {
      'package.json': JSON.stringify({ name: 'demo', version: '1.2.3-rc.1' }),
      'README.md': '# Demo App v1.2.3-rc.1\n',
      'CHANGELOG.md': '# Changelog\n\n## [1.2.3-rc.1]\n',
    });
    assert.equal(checkVersionAndDocsParity(dir2).findings.length, 0);

    fs.writeFileSync(path.join(dir2, 'README.md'), '# Demo App v1.2.3-rc.2\n', 'utf8');
    const mismatch = checkVersionAndDocsParity(dir2);
    assert.ok(mismatch.findings.some((f) => f.ruleId === 'readme_version_mismatch'));
  } finally {
    fs.rmSync(dir2, { recursive: true, force: true });
  }

  // 3. SemVer build metadata (+build.1) and regex metacharacters in canonicalVersion do not break/crash CHANGELOG check
  const dir3 = makeTempDir('wave02-aud604-3-');
  try {
    writeFiles(dir3, {
      'package.json': JSON.stringify({ name: 'demo', version: '1.2.3+build.1' }),
      'README.md': '# Demo App v1.2.3+build.1\n',
      'CHANGELOG.md': '# Changelog\n\n## [1.2.3+build.1]\n- Build metadata test\n',
    });
    const res3 = checkVersionAndDocsParity(dir3);
    assert.equal(res3.findings.some((f) => f.ruleId === 'readme_version_mismatch'), false);
    assert.equal(res3.findings.some((f) => f.ruleId === 'changelog_version_missing'), false);

    // Malformed version with unclosed regex groups must not throw SyntaxError
    fs.writeFileSync(path.join(dir3, 'package.json'), JSON.stringify({ name: 'demo', version: '1.2.3(bad[' }), 'utf8');
    assert.doesNotThrow(() => checkVersionAndDocsParity(dir3));
  } finally {
    fs.rmSync(dir3, { recursive: true, force: true });
  }
});

test('AUD-606: checkRemoteSync redacts embedded git origin credentials while preserving clean SSH/HTTPS origins', () => {
  const dirCreds = makeTempDir('wave02-aud606-creds-');
  const dirClean = makeTempDir('wave02-aud606-clean-');
  const fakeSecret = ['ghp', '_SecretOriginToken1234567890'].join('');

  try {
    writeFiles(dirCreds, {
      'README.md': '# Demo\n',
      LICENSE: 'MIT\n',
      '.gitignore': 'node_modules/\n',
    });
    runGit(['init'], dirCreds);
    runGit(['remote', 'add', 'origin', `https://x-access-token:${fakeSecret}@github.com/org/repo.git`], dirCreds);

    const resCreds = auditGithubPublish({
      rootDir: dirCreds,
      checkRemote: true,
      currentUsername: 'otheruser',
      currentHostname: 'OTHERHOST',
    });
    assert.equal(resCreds.remote?.originUrl, 'https://github.com/org/repo.git');
    assert.equal(JSON.stringify(resCreds).includes(fakeSecret), false);
    assert.equal(JSON.stringify(resCreds).includes('x-access-token'), false);
    assert.ok(resCreds.warnings.some((w) => w.ruleId === 'remote_origin_credentials'));

    writeFiles(dirClean, {
      'README.md': '# Demo\n',
      LICENSE: 'MIT\n',
      '.gitignore': 'node_modules/\n',
    });
    runGit(['init'], dirClean);
    runGit(['remote', 'add', 'origin', 'git@github.com:org/repo.git'], dirClean);

    const resClean = auditGithubPublish({
      rootDir: dirClean,
      checkRemote: true,
      currentUsername: 'otheruser',
      currentHostname: 'OTHERHOST',
    });
    assert.equal(resClean.remote?.originUrl, 'git@github.com:org/repo.git');
    assert.equal(resClean.warnings.some((w) => w.ruleId === 'remote_origin_credentials'), false);
  } finally {
    fs.rmSync(dirCreds, { recursive: true, force: true });
    fs.rmSync(dirClean, { recursive: true, force: true });
  }
});
