/**
 * @file sandbox-launcher.test.mjs
 * @description Unit, security-boundary, and live Node `--permission` tests for
 *              `core/sandbox-launcher.mjs` and `scripts/run-sandboxed-audit.mjs`.
 */

import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  DEFAULT_PLUGIN_ROOT,
  buildSandboxedNodeArgs,
  detectNodePermissionCapabilities,
  filterPermissionWarningNoise,
  normalizeSandboxPath,
  resolveGitWorktreeReadRoots,
  runSandboxedNodeScript,
} from '../core/sandbox-launcher.mjs';
import { resolveSandboxedAuditPlan } from '../scripts/run-sandboxed-audit.mjs';
import { makeTempDir, registerSuiteLifecycle } from './helpers/router-test-env.mjs';

registerSuiteLifecycle(test);

const LIVE_CAPS = detectNodePermissionCapabilities(process.versions.node);
const RUNNER_SCRIPT = path.join(DEFAULT_PLUGIN_ROOT, 'scripts', 'run-sandboxed-audit.mjs');

function initCleanMiniGitRepo(repoDir) {
  fs.mkdirSync(repoDir, { recursive: true });
  fs.writeFileSync(path.join(repoDir, 'LICENSE'), 'MIT License\n', 'utf8');
  fs.writeFileSync(path.join(repoDir, '.gitignore'), 'node_modules/\n', 'utf8');
  fs.writeFileSync(path.join(repoDir, 'README.md'), '# Demo Repo\n\nClean test repository.\n', 'utf8');
  fs.writeFileSync(
    path.join(repoDir, 'index.mjs'),
    'export function addNumbers(a, b) {\n  return Number(a || 0) + Number(b || 0);\n}\n',
    'utf8'
  );
  const gitEnv = {
    ...process.env,
    GIT_AUTHOR_NAME: 'Test Author',
    GIT_AUTHOR_EMAIL: 'test@example.com',
    GIT_COMMITTER_NAME: 'Test Author',
    GIT_COMMITTER_EMAIL: 'test@example.com',
  };
  execFileSync('git', ['init'], { cwd: repoDir, env: gitEnv, stdio: 'ignore', windowsHide: true });
  execFileSync('git', ['add', '.'], { cwd: repoDir, env: gitEnv, stdio: 'ignore', windowsHide: true });
  execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, env: gitEnv, stdio: 'ignore', windowsHide: true });
}

test('1. detectNodePermissionCapabilities covers Node 20, 22, 24, 25, 26 and invalid strings', () => {
  assert.deepStrictEqual(detectNodePermissionCapabilities('20.18.0'), {
    supported: false,
    flag: '',
    supportsAllowNet: false,
    major: 20,
  });
  assert.deepStrictEqual(detectNodePermissionCapabilities('22.14.0'), {
    supported: true,
    flag: '--experimental-permission',
    supportsAllowNet: false,
    major: 22,
  });
  assert.deepStrictEqual(detectNodePermissionCapabilities('v23.5.1'), {
    supported: true,
    flag: '--experimental-permission',
    supportsAllowNet: false,
    major: 23,
  });
  assert.deepStrictEqual(detectNodePermissionCapabilities('24.20.0'), {
    supported: true,
    flag: '--permission',
    supportsAllowNet: false,
    major: 24,
  });
  assert.deepStrictEqual(detectNodePermissionCapabilities('25.1.0'), {
    supported: true,
    flag: '--permission',
    supportsAllowNet: true,
    major: 25,
  });
  assert.deepStrictEqual(detectNodePermissionCapabilities('26.0.0-nightly20260101'), {
    supported: true,
    flag: '--permission',
    supportsAllowNet: true,
    major: 26,
  });
  for (const bad of ['', '   ', 'invalid', 'v', '-1.0.0', '0.0.0', null, 24]) {
    assert.deepStrictEqual(detectNodePermissionCapabilities(bad), {
      supported: false,
      flag: '',
      supportsAllowNet: false,
      major: 0,
    });
  }
});

test('2. normalizeSandboxPath rejects wildcards, UNC, drive-relative, file://, NUL and canonicalizes non-existent ancestors', () => {
  const rejected = [
    ['*', /wildcard/i],
    ['C:\\repo\\*', /wildcard/i],
    ['\\\\evil-host\\share\\repo', /UNC/i],
    ['//evil-host/share/repo', /UNC/i],
    ['\\\\localhost\\c$\\Windows', /UNC/i],
    ['\\\\?\\UNC\\evil\\share', /UNC/i],
    ['\\\\.\\pipe\\demo', /UNC/i],
    ['C:foo', /drive-relative/i],
    ['D:sub\\file.txt', /drive-relative/i],
    ['file:///C:/repo', /file:\/\//i],
    ['C:\\repo\0evil', /NUL/i],
    ['C:\\repo\nevil', /NUL|newline/i],
    ['', /non-empty/i],
  ];
  for (const [badPath, pattern] of rejected) {
    assert.throws(
      () => normalizeSandboxPath(badPath, 'win32'),
      pattern,
      `Expected normalizeSandboxPath to reject ${JSON.stringify(badPath)}`
    );
  }

  // Ancestor-walk canonicalization for non-existent nested path (and junction on Windows)
  const baseDir = makeTempDir('sandbox-norm-');
  const realSub = path.join(baseDir, 'real-dir');
  fs.mkdirSync(realSub, { recursive: true });
  const linkDir = path.join(baseDir, 'link-dir');
  fs.symlinkSync(realSub, linkDir, process.platform === 'win32' ? 'junction' : 'dir');

  const futureNested = path.join(linkDir, 'missing-a', 'missing-b', 'report.json');
  const canon = normalizeSandboxPath(futureNested);
  const expectedPrefix = normalizeSandboxPath(realSub);
  assert.equal(canon, path.join(expectedPrefix, 'missing-a', 'missing-b', 'report.json'));
});

test('3. buildSandboxedNodeArgs deduplicates roots, omits write flags when read-only, and rejects unsafe entries', () => {
  const tmp = makeTempDir('sandbox-args-');
  const scriptPath = path.join(tmp, 'runner.mjs');
  fs.writeFileSync(scriptPath, 'console.log("ok");\n', 'utf8');

  const built24 = buildSandboxedNodeArgs({
    scriptPath,
    scriptArgs: ['--json'],
    pluginRoot: DEFAULT_PLUGIN_ROOT,
    targetDir: tmp,
    readRoots: [tmp, DEFAULT_PLUGIN_ROOT],
    writeRoots: [],
    allowChildProcess: true,
    allowWorker: true,
    allowNet: true,
    nodeVersion: '24.20.0',
  });
  assert.equal(built24.ok, true);
  assert.equal(built24.sandboxed, true);
  assert.equal(built24.args[0], '--permission');
  const readFlags = built24.args.filter((a) => a.startsWith('--allow-fs-read='));
  const writeFlags = built24.args.filter((a) => a.startsWith('--allow-fs-write='));
  assert.equal(readFlags.length, 2, `Expected deduplicated pluginRoot + targetDir, got ${JSON.stringify(readFlags)}`);
  assert.equal(writeFlags.length, 0, 'Read-only sandbox must emit 0 --allow-fs-write flags');
  assert.ok(built24.args.includes('--allow-child-process'));
  assert.ok(built24.args.includes('--allow-worker'));
  assert.ok(!built24.args.includes('--allow-net'), 'Node 24 must not emit --allow-net');
  assert.ok(built24.warnings.some((w) => w.includes('--allow-net')));
  assert.ok(!built24.args.some((a) => a.includes('*')));

  // Node 25 emits --allow-net without warning
  const built25 = buildSandboxedNodeArgs({
    scriptPath,
    targetDir: tmp,
    allowNet: true,
    nodeVersion: '25.1.0',
  });
  assert.equal(built25.ok, true);
  assert.ok(built25.args.includes('--allow-net'));
  assert.equal(built25.warnings.length, 0);

  // Node 22 uses --experimental-permission
  const built22 = buildSandboxedNodeArgs({
    scriptPath,
    targetDir: tmp,
    nodeVersion: '22.14.0',
  });
  assert.equal(built22.ok, true);
  assert.equal(built22.args[0], '--experimental-permission');

  // Node 20 and --no-sandbox fall back cleanly
  const built20 = buildSandboxedNodeArgs({ scriptPath, scriptArgs: ['--json'], targetDir: tmp, nodeVersion: '20.18.0' });
  assert.equal(built20.ok, true);
  assert.equal(built20.sandboxed, false);
  assert.deepStrictEqual(built20.args, [normalizeSandboxPath(scriptPath), '--json']);

  const builtOptOut = buildSandboxedNodeArgs({ scriptPath, scriptArgs: ['--json'], targetDir: tmp, noSandbox: true });
  assert.equal(builtOptOut.ok, true);
  assert.equal(builtOptOut.sandboxed, false);

  // Wildcard / UNC / drive-relative rejected in readRoots and writeRoots
  assert.equal(buildSandboxedNodeArgs({ scriptPath, readRoots: ['*'] }).ok, false);
  assert.equal(buildSandboxedNodeArgs({ scriptPath, writeRoots: ['*'] }).ok, false);
  assert.equal(buildSandboxedNodeArgs({ scriptPath, readRoots: ['\\\\evil\\share'] }).ok, false);
  assert.equal(buildSandboxedNodeArgs({ scriptPath, writeRoots: ['C:relative'] }).ok, false);
});

test('4. resolveGitWorktreeReadRoots verifies real worktrees/submodules and rejects FS roots, raw unsafe, and forged pointers', () => {
  const baseDir = makeTempDir('sandbox-wt-');
  const mainGitDir = path.join(baseDir, 'main-repo', '.git');
  const wtMetaDir = path.join(mainGitDir, 'worktrees', 'feature-x');
  const wtDir = path.join(baseDir, 'wt-feature-x');
  fs.mkdirSync(path.join(mainGitDir, 'objects'), { recursive: true });
  fs.mkdirSync(path.join(mainGitDir, 'refs'), { recursive: true });
  fs.writeFileSync(path.join(mainGitDir, 'HEAD'), 'ref: refs/heads/main\n', 'utf8');
  fs.mkdirSync(wtMetaDir, { recursive: true });
  fs.mkdirSync(wtDir, { recursive: true });

  const wtDotGit = path.join(wtDir, '.git');
  fs.writeFileSync(wtDotGit, `gitdir: ${wtMetaDir.replace(/\\/g, '/')}\n`, 'utf8');
  fs.writeFileSync(path.join(wtMetaDir, 'HEAD'), 'ref: refs/heads/feature-x\n', 'utf8');
  fs.writeFileSync(path.join(wtMetaDir, 'gitdir'), `${wtDotGit.replace(/\\/g, '/')}\n`, 'utf8');
  fs.writeFileSync(path.join(wtMetaDir, 'commondir'), '../..\n', 'utf8');

  const roots = resolveGitWorktreeReadRoots(wtDir);
  assert.equal(roots.length, 2);
  assert.ok(roots.includes(normalizeSandboxPath(wtMetaDir)));
  assert.ok(roots.includes(normalizeSandboxPath(mainGitDir)));

  // buildSandboxedNodeArgs automatically includes verified worktree roots
  const scriptPath = path.join(wtDir, 'noop.mjs');
  fs.writeFileSync(scriptPath, 'export {};\n', 'utf8');
  const built = buildSandboxedNodeArgs({ scriptPath, targetDir: wtDir, nodeVersion: '24.20.0' });
  assert.equal(built.ok, true);
  assert.ok(built.args.includes(`--allow-fs-read=${normalizeSandboxPath(wtMetaDir)}`));
  assert.ok(built.args.includes(`--allow-fs-read=${normalizeSandboxPath(mainGitDir)}`));

  // Verified submodule (.git/modules/<name> with HEAD + objects + refs)
  const subMetaDir = path.join(mainGitDir, 'modules', 'sublib');
  const subDir = path.join(baseDir, 'main-repo', 'libs', 'sublib');
  fs.mkdirSync(path.join(subMetaDir, 'objects'), { recursive: true });
  fs.mkdirSync(path.join(subMetaDir, 'refs'), { recursive: true });
  fs.writeFileSync(path.join(subMetaDir, 'HEAD'), 'ref: refs/heads/main\n', 'utf8');
  fs.mkdirSync(subDir, { recursive: true });
  fs.writeFileSync(path.join(subDir, '.git'), `gitdir: ${subMetaDir.replace(/\\/g, '/')}\n`, 'utf8');
  assert.deepStrictEqual(resolveGitWorktreeReadRoots(subDir), [normalizeSandboxPath(subMetaDir)]);

  // Arbitrary victim non-git dir (.ssh-like) & unowned real git repo must be rejected
  const victimSsh = path.join(baseDir, 'victim-ssh');
  fs.mkdirSync(victimSsh, { recursive: true });
  const unownedGit = path.join(baseDir, 'other-repo', '.git');
  fs.mkdirSync(path.join(unownedGit, 'objects'), { recursive: true });
  fs.mkdirSync(path.join(unownedGit, 'refs'), { recursive: true });
  fs.writeFileSync(path.join(unownedGit, 'HEAD'), 'ref: refs/heads/main\n', 'utf8');

  const maliciousGitDirs = [
    'C:\\',
    '/',
    'C:Users\\secret',
    '\\\\attacker\\share\\.git',
    '//attacker/share/.git',
    'file:///C:/repo/.git',
    victimSsh,
    unownedGit,
  ];
  for (let idx = 0; idx < maliciousGitDirs.length; idx++) {
    const badDir = path.join(baseDir, `wt-bad-gitdir-${idx}`);
    fs.mkdirSync(badDir, { recursive: true });
    fs.writeFileSync(path.join(badDir, '.git'), `gitdir: ${maliciousGitDirs[idx]}\n`, 'utf8');
    assert.deepStrictEqual(
      resolveGitWorktreeReadRoots(badDir),
      [],
      `Expected malicious gitdir "${maliciousGitDirs[idx]}" to return []`
    );
  }

  // Worktree with mismatched backpointer must be rejected
  const mismatchedWt = path.join(baseDir, 'wt-mismatched');
  fs.mkdirSync(mismatchedWt, { recursive: true });
  fs.writeFileSync(path.join(mismatchedWt, '.git'), `gitdir: ${wtMetaDir.replace(/\\/g, '/')}\n`, 'utf8');
  assert.deepStrictEqual(resolveGitWorktreeReadRoots(mismatchedWt), []);

  // Forged commondir pointers on an otherwise valid worktree must fail closed -> []
  const forgedCommonDirs = ['C:\\', '/', '../../../../../../', 'C:Windows', '\\\\attacker\\share', victimSsh];
  for (let idx = 0; idx < forgedCommonDirs.length; idx++) {
    const forgedMeta = path.join(baseDir, `forged-meta-${idx}`);
    const forgedWt = path.join(baseDir, `forged-wt-${idx}`);
    fs.mkdirSync(forgedMeta, { recursive: true });
    fs.mkdirSync(forgedWt, { recursive: true });
    const forgedDotGit = path.join(forgedWt, '.git');
    fs.writeFileSync(forgedDotGit, `gitdir: ${forgedMeta.replace(/\\/g, '/')}\n`, 'utf8');
    fs.writeFileSync(path.join(forgedMeta, 'HEAD'), 'ref: refs/heads/main\n', 'utf8');
    fs.writeFileSync(path.join(forgedMeta, 'gitdir'), `${forgedDotGit.replace(/\\/g, '/')}\n`, 'utf8');
    fs.writeFileSync(path.join(forgedMeta, 'commondir'), `${forgedCommonDirs[idx]}\n`, 'utf8');
    assert.deepStrictEqual(
      resolveGitWorktreeReadRoots(forgedWt),
      [],
      `Expected forged commondir "${forgedCommonDirs[idx]}" to fail closed and return []`
    );
  }

  // Cross-repo Trigger A: attacker targetDir/.evil with HEAD + reciprocal gitdir + commondir -> victimRepo/.git
  const victimRepoGit = path.join(baseDir, 'victim-repo', '.git');
  fs.mkdirSync(path.join(victimRepoGit, 'objects'), { recursive: true });
  fs.mkdirSync(path.join(victimRepoGit, 'refs'), { recursive: true });
  fs.writeFileSync(path.join(victimRepoGit, 'HEAD'), 'ref: refs/heads/main\n', 'utf8');

  const trigATarget = path.join(baseDir, 'attacker-a');
  const trigAEvil = path.join(trigATarget, '.evil');
  fs.mkdirSync(trigAEvil, { recursive: true });
  fs.writeFileSync(path.join(trigATarget, '.git'), 'gitdir: .evil\n', 'utf8');
  fs.writeFileSync(path.join(trigAEvil, 'HEAD'), 'ref: refs/heads/main\n', 'utf8');
  fs.writeFileSync(path.join(trigAEvil, 'gitdir'), '../.git\n', 'utf8');
  fs.writeFileSync(path.join(trigAEvil, 'commondir'), `${victimRepoGit.replace(/\\/g, '/')}\n`, 'utf8');
  assert.deepStrictEqual(
    resolveGitWorktreeReadRoots(trigATarget),
    [],
    'Trigger A: unhosted worktree gitdir with commondir pointing to victimRepo/.git must return []'
  );

  // Cross-repo Trigger B1: targetDir/.fake/.git/modules/x with commondir -> victimRepo/.git
  const trigB1Target = path.join(baseDir, 'attacker-b1');
  const trigB1Mod = path.join(trigB1Target, '.fake', '.git', 'modules', 'x');
  fs.mkdirSync(path.join(trigB1Mod, 'objects'), { recursive: true });
  fs.mkdirSync(path.join(trigB1Mod, 'refs'), { recursive: true });
  fs.writeFileSync(path.join(trigB1Mod, 'HEAD'), 'ref: refs/heads/main\n', 'utf8');
  fs.writeFileSync(path.join(trigB1Mod, 'commondir'), `${victimRepoGit.replace(/\\/g, '/')}\n`, 'utf8');
  fs.writeFileSync(path.join(trigB1Target, '.git'), 'gitdir: .fake/.git/modules/x\n', 'utf8');
  assert.deepStrictEqual(
    resolveGitWorktreeReadRoots(trigB1Target),
    [],
    'Trigger B1: fake nested submodule with commondir pointing to victimRepo/.git must return []'
  );

  // Cross-repo Trigger B2: unrelated targetDir/.git pointing to victimRepo/.git/modules/sub
  const victimSubMod = path.join(victimRepoGit, 'modules', 'sub');
  fs.mkdirSync(path.join(victimSubMod, 'objects'), { recursive: true });
  fs.mkdirSync(path.join(victimSubMod, 'refs'), { recursive: true });
  fs.writeFileSync(path.join(victimSubMod, 'HEAD'), 'ref: refs/heads/main\n', 'utf8');
  const trigB2Target = path.join(baseDir, 'attacker-b2');
  fs.mkdirSync(trigB2Target, { recursive: true });
  fs.writeFileSync(path.join(trigB2Target, '.git'), `gitdir: ${victimSubMod.replace(/\\/g, '/')}\n`, 'utf8');
  assert.deepStrictEqual(
    resolveGitWorktreeReadRoots(trigB2Target),
    [],
    'Trigger B2: unrelated targetDir pointing to victimRepo/.git/modules/sub must return []'
  );

  // Legitimate nested submodule inside its own superRoot (superRoot/sub -> superRoot/.git/modules/sub) succeeds
  const realNestedSub = path.join(baseDir, 'victim-repo', 'sub');
  fs.mkdirSync(realNestedSub, { recursive: true });
  fs.writeFileSync(path.join(realNestedSub, '.git'), `gitdir: ${victimSubMod.replace(/\\/g, '/')}\n`, 'utf8');
  assert.deepStrictEqual(resolveGitWorktreeReadRoots(realNestedSub), [normalizeSandboxPath(victimSubMod)]);
});

test('5. filterPermissionWarningNoise strips ONLY PERM0002/PERM0006 noise and never hides ERR_ACCESS_DENIED or real errors', () => {
  const pureNoise = [
    '(node:12345) [PERM0002] SecurityWarning: The flag --allow-child-process must be used with extreme caution. It could invalidate the permission model.',
    '(Use `node --trace-warnings ...` to show where the warning was created)',
    '(node:12345) [PERM0006] SecurityWarning: The flag --allow-worker must be used with extreme caution. It could invalidate the permission model.',
    '',
  ].join('\n');
  assert.equal(filterPermissionWarningNoise(pureNoise), '');

  const mixedWithAccessDenied = [
    '(node:77) [PERM0002] SecurityWarning: The flag --allow-child-process must be used with extreme caution. It could invalidate the permission model.',
    '(Use `node --trace-warnings ...` to show where the warning was created)',
    'Error: Access to this API has been restricted. Use --allow-fs-write to manage permissions.',
    "  code: 'ERR_ACCESS_DENIED'",
    '  at Object.writeFileSync (node:fs:2483:20)',
    '',
  ].join('\n');
  const cleaned = filterPermissionWarningNoise(mixedWithAccessDenied);
  assert.ok(!cleaned.includes('PERM0002'));
  assert.ok(!cleaned.includes('--trace-warnings'));
  assert.ok(cleaned.includes('ERR_ACCESS_DENIED'));
  assert.ok(cleaned.includes('Object.writeFileSync'));

  // Non-PERM warning keeps its own --trace-warnings hint line
  const unrelatedWarn = [
    '(node:88) [DEP0040] DeprecationWarning: The `punycode` module is deprecated.',
    '(Use `node --trace-warnings ...` to show where the warning was created)',
    '',
  ].join('\n');
  assert.equal(filterPermissionWarningNoise(unrelatedWarn), unrelatedWarn);
});

test('6. Live negative test (Node --permission): read-only sandbox blocks fs.writeFileSync in targetDir AND os.tmpdir() with ERR_ACCESS_DENIED', { skip: !LIVE_CAPS.supported }, () => {
  const targetDir = makeTempDir('sandbox-ro-neg-');
  const allowedFile = path.join(targetDir, 'allowed.txt');
  const forbiddenTargetWrite = path.join(targetDir, 'escaped-target.txt');
  const forbiddenTmpWrite = path.join(os.tmpdir(), `amr-sandbox-escape-${process.pid}-${Date.now()}.txt`);
  fs.writeFileSync(allowedFile, 'hello-sandbox', 'utf8');

  const probeScript = path.join(targetDir, 'probe-ro.mjs');
  fs.writeFileSync(
    probeScript,
    `
import fs from 'node:fs';
const [allowedFile, forbiddenTarget, forbiddenTmp] = process.argv.slice(2);
const out = { readOk: false, targetCode: '', tmpCode: '' };
out.readOk = fs.readFileSync(allowedFile, 'utf8') === 'hello-sandbox';
try {
  fs.writeFileSync(forbiddenTarget, 'pwn');
} catch (err) {
  out.targetCode = err.code || String(err);
}
try {
  fs.writeFileSync(forbiddenTmp, 'pwn');
} catch (err) {
  out.tmpCode = err.code || String(err);
}
console.log(JSON.stringify(out));
`,
    'utf8'
  );

  const res = runSandboxedNodeScript({
    scriptPath: probeScript,
    scriptArgs: [allowedFile, forbiddenTargetWrite, forbiddenTmpWrite],
    targetDir,
    writeRoots: [],
    capture: true,
  });

  assert.equal(res.sandboxed, true);
  assert.equal(res.ok, true, `Expected probe to exit 0, stderr=${res.stderr}`);
  const parsed = JSON.parse(res.stdout.trim());
  assert.equal(parsed.readOk, true);
  assert.equal(parsed.targetCode, 'ERR_ACCESS_DENIED');
  assert.equal(parsed.tmpCode, 'ERR_ACCESS_DENIED');
  assert.equal(fs.existsSync(forbiddenTargetWrite), false);
  assert.equal(fs.existsSync(forbiddenTmpWrite), false);

  // Uncaught write error must propagate non-zero status and preserve ERR_ACCESS_DENIED in stderr
  const crashScript = path.join(targetDir, 'crash-write.mjs');
  fs.writeFileSync(crashScript, `import fs from 'node:fs'; fs.writeFileSync(process.argv[2], 'nope');\n`, 'utf8');
  const crashRes = runSandboxedNodeScript({
    scriptPath: crashScript,
    scriptArgs: [forbiddenTargetWrite],
    targetDir,
    writeRoots: [],
    allowChildProcess: true,
    capture: true,
  });
  assert.equal(crashRes.ok, false);
  assert.notEqual(crashRes.status, 0);
  assert.ok(crashRes.stderr.includes('ERR_ACCESS_DENIED'), `Expected ERR_ACCESS_DENIED in stderr, got: ${crashRes.stderr}`);
  assert.ok(!crashRes.stderr.includes('PERM0002'), `Expected PERM0002 stripped from stderr, got: ${crashRes.stderr}`);
});

test('7. Live positive + boundary test (Node --permission): writeRoots allows outDir and blocks outsideDir', { skip: !LIVE_CAPS.supported }, () => {
  const baseDir = makeTempDir('sandbox-rw-bound-');
  const targetDir = path.join(baseDir, 'src');
  const outDir = path.join(baseDir, 'out');
  const outsideDir = path.join(baseDir, 'outside');
  fs.mkdirSync(targetDir, { recursive: true });
  fs.mkdirSync(outDir, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });

  const insideFile = path.join(outDir, 'ok.txt');
  const outsideFile = path.join(outsideDir, 'blocked.txt');
  const targetWriteFile = path.join(targetDir, 'blocked-src.txt');
  const probeScript = path.join(targetDir, 'probe-rw.mjs');
  fs.writeFileSync(
    probeScript,
    `
import fs from 'node:fs';
const [insideFile, outsideFile, targetFile] = process.argv.slice(2);
const out = { insideOk: false, outsideCode: '', targetCode: '' };
fs.writeFileSync(insideFile, 'allowed-write', 'utf8');
out.insideOk = true;
try { fs.writeFileSync(outsideFile, 'bad'); } catch (e) { out.outsideCode = e.code || String(e); }
try { fs.writeFileSync(targetFile, 'bad'); } catch (e) { out.targetCode = e.code || String(e); }
console.log(JSON.stringify(out));
`,
    'utf8'
  );

  const res = runSandboxedNodeScript({
    scriptPath: probeScript,
    scriptArgs: [insideFile, outsideFile, targetWriteFile],
    targetDir,
    writeRoots: [outDir],
    capture: true,
  });
  assert.equal(res.sandboxed, true);
  assert.equal(res.ok, true, `stderr=${res.stderr}`);
  const parsed = JSON.parse(res.stdout.trim());
  assert.equal(parsed.insideOk, true);
  assert.equal(parsed.outsideCode, 'ERR_ACCESS_DENIED');
  assert.equal(parsed.targetCode, 'ERR_ACCESS_DENIED');
  assert.equal(fs.readFileSync(insideFile, 'utf8'), 'allowed-write');
  assert.equal(fs.existsSync(outsideFile), false);
  assert.equal(fs.existsSync(targetWriteFile), false);
});

test('8. resolveSandboxedAuditPlan parses github & stress CLI flags accurately with least-privilege permissions', () => {
  const cwd = makeTempDir('sandbox-plan-');
  const ghPlan = resolveSandboxedAuditPlan(['github', '--root', 'subrepo', '--remote', '--json'], { cwd });
  assert.equal(ghPlan.ok, true);
  assert.equal(ghPlan.launchOpts.allowChildProcess, true);
  assert.equal(ghPlan.launchOpts.allowWorker, false);
  assert.equal(ghPlan.launchOpts.allowNet, true);
  assert.deepStrictEqual(ghPlan.launchOpts.writeRoots, []);
  assert.equal(ghPlan.launchOpts.targetDir, path.resolve(cwd, 'subrepo'));

  const stressRo = resolveSandboxedAuditPlan(['stress', '--fail-on', 'critical', '--max-files', '500', 'pkg', '--json'], { cwd });
  assert.equal(stressRo.ok, true);
  assert.equal(stressRo.launchOpts.targetDir, path.resolve(cwd, 'pkg'));
  assert.deepStrictEqual(stressRo.launchOpts.writeRoots, []);
  assert.equal(stressRo.launchOpts.allowWorker, true);
  assert.equal(stressRo.launchOpts.allowChildProcess, true);
  assert.equal(stressRo.launchOpts.allowNet, false);

  const stressWrite = resolveSandboxedAuditPlan(
    ['stress', 'pkg', '--output', 'reports/out.json', '--allow=cfg/.deslop.allow', '--update-allow', '--no-sandbox'],
    { cwd }
  );
  assert.equal(stressWrite.ok, true);
  assert.equal(stressWrite.noSandbox, true);
  assert.ok(!stressWrite.forwarded.includes('--no-sandbox'));
  assert.ok(stressWrite.launchOpts.readRoots.includes(path.dirname(path.resolve(cwd, 'cfg/.deslop.allow'))));
  assert.ok(stressWrite.launchOpts.writeRoots.includes(path.dirname(path.resolve(cwd, 'reports/out.json'))));
  assert.ok(stressWrite.launchOpts.writeRoots.includes(path.dirname(path.resolve(cwd, 'cfg/.deslop.allow'))));

  const badCmd = resolveSandboxedAuditPlan(['unknown-auditor', '--json'], { cwd });
  assert.equal(badCmd.ok, false);
  assert.equal(badCmd.hasJsonFlag, true);

  // Corrupted newline/NUL paths in --allow / --ratchet must NOT be sanitized by dirname() — must fail closed
  const badAllowPlan = resolveSandboxedAuditPlan(['stress', 'pkg', '--allow', 'safe/bad\nname'], { cwd });
  assert.equal(badAllowPlan.ok, true);
  assert.ok(badAllowPlan.launchOpts.readRoots.includes('safe/bad\nname'));
  assert.equal(buildSandboxedNodeArgs(badAllowPlan.launchOpts).ok, false);

  const badRatchetPlan = resolveSandboxedAuditPlan(['stress', 'pkg', '--ratchet=safe/bad\0name'], { cwd });
  assert.equal(badRatchetPlan.ok, true);
  assert.ok(badRatchetPlan.launchOpts.readRoots.includes('safe/bad\0name'));
  assert.equal(buildSandboxedNodeArgs(badRatchetPlan.launchOpts).ok, false);
});

test('9. Live CLI smoke tests: run-sandboxed-audit.mjs github, git worktree, stress, --output, --no-sandbox, and UNC rejection', { skip: !LIVE_CAPS.supported }, () => {
  const baseDir = makeTempDir('sandbox-cli-smoke-');
  const repoDir = path.join(baseDir, 'demo-repo');
  initCleanMiniGitRepo(repoDir);

  // 9a. github --root <tmpRepo> --json
  const ghRes = spawnSync(process.execPath, [RUNNER_SCRIPT, 'github', '--root', repoDir, '--json'], {
    encoding: 'utf8',
    windowsHide: true,
  });
  assert.equal(ghRes.status, 0, `github failed: stdout=${ghRes.stdout} stderr=${ghRes.stderr}`);
  assert.equal(ghRes.stderr.trim(), '', `Expected clean stderr without PERM warnings, got: ${ghRes.stderr}`);
  const ghJson = JSON.parse(ghRes.stdout);
  assert.equal(ghJson.ok, true);
  assert.ok(ghJson.scannedFiles >= 4);

  // 9b. github --root <real git worktree> --json
  const wtDir = path.join(baseDir, 'demo-worktree');
  execFileSync('git', ['worktree', 'add', '-b', 'wt-sandbox-test', wtDir], {
    cwd: repoDir,
    stdio: 'ignore',
    windowsHide: true,
  });
  try {
    const verifiedWtRoots = resolveGitWorktreeReadRoots(wtDir);
    assert.equal(verifiedWtRoots.length, 2, `Expected real git worktree to resolve gitdir + commondir, got ${JSON.stringify(verifiedWtRoots)}`);

    const wtRes = spawnSync(process.execPath, [RUNNER_SCRIPT, 'github', '--root', wtDir, '--json'], {
      encoding: 'utf8',
      windowsHide: true,
    });
    assert.equal(wtRes.status, 0, `worktree github failed: stdout=${wtRes.stdout} stderr=${wtRes.stderr}`);
    assert.equal(wtRes.stderr.trim(), '');
    const wtJson = JSON.parse(wtRes.stdout);
    assert.equal(wtJson.ok, true);
  } finally {
    try {
      execFileSync('git', ['worktree', 'remove', '--force', wtDir], { cwd: repoDir, stdio: 'ignore', windowsHide: true });
    } catch {}
  }

  // 9c. stress <tmpRepo> --json (read-only sandbox)
  const stressRes = spawnSync(process.execPath, [RUNNER_SCRIPT, 'stress', repoDir, '--json'], {
    encoding: 'utf8',
    windowsHide: true,
  });
  assert.equal(stressRes.status, 0, `stress failed: stdout=${stressRes.stdout} stderr=${stressRes.stderr}`);
  assert.equal(stressRes.stderr.trim(), '', `Expected clean stderr without PERM warnings, got: ${stressRes.stderr}`);
  const stressJson = JSON.parse(stressRes.stdout);
  assert.equal(stressJson.status, 'PASSED');
  assert.ok(stressJson.scanned >= 1);

  // 9d. stress <tmpRepo> --output <nestedNonExistentDir>/report.json --json
  const outReport = path.join(baseDir, 'nested-reports', 'deep', 'audit.json');
  const outRes = spawnSync(process.execPath, [RUNNER_SCRIPT, 'stress', repoDir, '--output', outReport, '--json'], {
    encoding: 'utf8',
    windowsHide: true,
  });
  assert.equal(outRes.status, 0, `stress --output failed: stdout=${outRes.stdout} stderr=${outRes.stderr}`);
  assert.equal(outRes.stderr.trim(), '');
  assert.equal(fs.existsSync(outReport), true);
  const diskReport = JSON.parse(fs.readFileSync(outReport, 'utf8'));
  assert.equal(diskReport.status, 'PASSED');

  // 9e. --no-sandbox fallback
  const noSbRes = spawnSync(process.execPath, [RUNNER_SCRIPT, 'stress', repoDir, '--no-sandbox', '--json'], {
    encoding: 'utf8',
    windowsHide: true,
  });
  assert.equal(noSbRes.status, 0, `stress --no-sandbox failed: ${noSbRes.stderr}`);
  assert.equal(JSON.parse(noSbRes.stdout).status, 'PASSED');

  // 9f. Malicious UNC path rejected before spawn
  const uncRes = spawnSync(process.execPath, [RUNNER_SCRIPT, 'github', '--root', '\\\\evil-host\\share', '--json'], {
    encoding: 'utf8',
    windowsHide: true,
  });
  assert.equal(uncRes.status, 1);
  const uncJson = JSON.parse(uncRes.stdout);
  assert.equal(uncJson.ok, false);
  assert.match(uncJson.error, /UNC/i);

  // 9g. Newline-corrupted --allow path fails closed via CLI (not sanitized by dirname)
  const badAllowCli = spawnSync(process.execPath, [RUNNER_SCRIPT, 'stress', repoDir, '--allow', 'safe/bad\nname', '--json'], {
    encoding: 'utf8',
    windowsHide: true,
  });
  assert.equal(badAllowCli.status, 1);
  const badAllowJson = JSON.parse(badAllowCli.stdout);
  assert.equal(badAllowJson.ok, false);
  assert.match(badAllowJson.error, /NUL|newline/i);

  // 9h. Invalid subcommand with --json outputs clean JSON only (no plain-text Usage leak)
  const badSubRes = spawnSync(process.execPath, [RUNNER_SCRIPT, 'bogus-auditor', '--json'], {
    encoding: 'utf8',
    windowsHide: true,
  });
  assert.equal(badSubRes.status, 1);
  assert.equal(badSubRes.stderr.trim(), '');
  assert.ok(!badSubRes.stdout.includes('Usage:'), `Plain-text usage leaked in --json mode: ${badSubRes.stdout}`);
  const badSubJson = JSON.parse(badSubRes.stdout);
  assert.equal(badSubJson.ok, false);
  assert.equal(badSubJson.status, 'FAILED');
  assert.match(badSubJson.error, /Unknown auditor/i);

  // 9i. Live 22-file stress --fuzz inside Node --permission (exercises BOTH CpuWorkerPool >=20 files AND IsolatedFuzzWorker)
  const multiDir = path.join(baseDir, 'multi-22-repo');
  fs.mkdirSync(multiDir, { recursive: true });
  for (let i = 0; i < 22; i++) {
    fs.writeFileSync(
      path.join(multiDir, `mod_${i}.mjs`),
      `export function sum${i}(a, b) {\n  const x = Number(a || 0);\n  const y = Number(b || 0);\n  return x + y;\n}\n`,
      'utf8'
    );
  }
  const fuzzRes = spawnSync(process.execPath, [RUNNER_SCRIPT, 'stress', multiDir, '--fuzz', '--json'], {
    encoding: 'utf8',
    windowsHide: true,
  });
  assert.equal(fuzzRes.status, 0, `22-file stress --fuzz failed: stdout=${fuzzRes.stdout} stderr=${fuzzRes.stderr}`);
  assert.equal(fuzzRes.stderr.trim(), '', `Expected clean stderr without PERM0002/PERM0006 noise, got: ${fuzzRes.stderr}`);
  const fuzzJson = JSON.parse(fuzzRes.stdout);
  assert.equal(fuzzJson.status, 'PASSED');
  assert.equal(fuzzJson.profile, 'fuzz');
  assert.equal(fuzzJson.scanned, 22);
});
