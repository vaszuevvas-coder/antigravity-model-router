import { makeTempDir, registerSuiteLifecycle } from './helpers/router-test-env.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

registerSuiteLifecycle(test);

import { backupRouterProfile, restoreRouterProfile } from '../core/router-cli.mjs';
import {
  formatFaultForComposer,
  ingestRuntimeFault,
  runAutomatedGitBisect,
} from '../core/runtime-wiretap.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const ROUTER_CLI = path.join(ROOT_DIR, 'core', 'router-cli.mjs');

function runRouterCli(args = [], { cwd = ROOT_DIR, env = {} } = {}) {
  return spawnSync(process.execPath, [ROUTER_CLI, ...args], {
    cwd,
    env: {
      ...process.env,
      TUNNEL_TEST_ISOLATE_INSTALLED: '1',
      ...env,
    },
    encoding: 'utf8',
    timeout: 15_000,
    windowsHide: true,
  });
}

function initGitRepo(dir) {
  execFileSync('git', ['init'], { cwd: dir, windowsHide: true, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: dir, windowsHide: true, stdio: 'ignore' });
  execFileSync('git', ['config', 'user.name', 'Test User'], { cwd: dir, windowsHide: true, stdio: 'ignore' });
}

function gitHead(dir) {
  return String(execFileSync('git', ['rev-parse', 'HEAD'], { cwd: dir, encoding: 'utf8', windowsHide: true })).trim();
}

test('AUD-521: resolveSafeBackupPath blocks symlinks/junctions escaping .cache and ~/.gemini, plus null bytes and whitespace', () => {
  const tmpRoot = makeTempDir('w01-aud521-');
  const cacheDir = path.join(tmpRoot, 'cache');
  const fakeHome = path.join(tmpRoot, 'home');
  const geminiDir = path.join(fakeHome, '.gemini');
  const outsideDir = path.join(tmpRoot, 'outside');
  const stateFile = path.join(tmpRoot, 'router-state.json');

  fs.mkdirSync(cacheDir, { recursive: true });
  fs.mkdirSync(geminiDir, { recursive: true });
  fs.mkdirSync(outsideDir, { recursive: true });
  fs.writeFileSync(stateFile, JSON.stringify({ subscriptionTier: 'pro', uiLanguage: 'en' }), 'utf8');
  fs.writeFileSync(
    path.join(outsideDir, 'secret.json'),
    JSON.stringify({ version: '4.12.8', state: { hijacked: true }, cacheFiles: {} }),
    'utf8'
  );

  const linkInCache = path.join(cacheDir, 'escape-link');
  const linkInGemini = path.join(geminiDir, 'escape-gemini');
  const linkType = process.platform === 'win32' ? 'junction' : 'dir';
  fs.symlinkSync(outsideDir, linkInCache, linkType);
  fs.symlinkSync(outsideDir, linkInGemini, linkType);

  const prevCache = process.env.TUNNEL_CACHE_DIR;
  const prevState = process.env.TUNNEL_TEST_STATE_PATH;
  const prevUserProfile = process.env.USERPROFILE;
  const prevHome = process.env.HOME;
  const prevIsolate = process.env.TUNNEL_TEST_ISOLATE_INSTALLED;

  process.env.TUNNEL_CACHE_DIR = cacheDir;
  process.env.TUNNEL_TEST_STATE_PATH = stateFile;
  process.env.USERPROFILE = fakeHome;
  process.env.HOME = fakeHome;
  process.env.TUNNEL_TEST_ISOLATE_INSTALLED = '1';

  try {
    // 1. Symlink/junction inside .cache/ escaping to outsideDir must be blocked on backup & restore
    const pwnOut = path.join(linkInCache, 'pwn.json');
    const bEsc = backupRouterProfile(pwnOut, { statePath: stateFile });
    assert.equal(bEsc.ok, false, 'Backup through symlink/junction in .cache must be blocked');
    assert.equal(fs.existsSync(path.join(outsideDir, 'pwn.json')), false, 'External file must not be written');

    const rEsc = restoreRouterProfile(path.join(linkInCache, 'secret.json'), { statePath: stateFile });
    assert.equal(rEsc.ok, false, 'Restore through symlink/junction in .cache must be blocked');

    // 2. Symlink/junction inside ~/.gemini/ escaping to outsideDir must also be blocked
    const bGemEsc = backupRouterProfile(path.join(linkInGemini, 'pwn2.json'), { statePath: stateFile });
    assert.equal(bGemEsc.ok, false, 'Backup through symlink/junction in ~/.gemini must be blocked');
    assert.equal(fs.existsSync(path.join(outsideDir, 'pwn2.json')), false);

    // 3. Nested nonexistent path beneath escaping junction (including >64 deep segments) must also be blocked
    const bNestedEsc = backupRouterProfile(path.join(linkInCache, 'nonexistent-sub', 'deep.json'), { statePath: stateFile });
    assert.equal(bNestedEsc.ok, false, 'Nested path under escaping symlink/junction must be blocked');

    const deepEscapePath = path.join(linkInCache, ...Array(70).fill('a'), 'pwn.json');
    const bDeepEsc = backupRouterProfile(deepEscapePath, { statePath: stateFile });
    assert.equal(bDeepEsc.ok, false, 'Deep (>64 segments) path under escaping symlink/junction must be blocked');
    assert.equal(fs.existsSync(path.join(outsideDir, 'a')), false, 'Deep escape must not create dirs outside allowed roots');

    const ultraDeepPath = path.join(cacheDir, ...Array(520).fill('b'), 'pwn.json');
    const bUltraDeep = backupRouterProfile(ultraDeepPath, { statePath: stateFile });
    assert.equal(bUltraDeep.ok, false, 'Unresolved path exceeding ancestor ascent cap must fail closed');

    // 4. Null bytes and whitespace-only paths must be rejected consistently
    assert.equal(backupRouterProfile(path.join(cacheDir, 'bad\0.json'), { statePath: stateFile }).ok, false);
    assert.equal(restoreRouterProfile(path.join(cacheDir, 'bad\0.json'), { statePath: stateFile }).ok, false);
    assert.equal(backupRouterProfile('   ', { statePath: stateFile }).ok, false);
    assert.equal(restoreRouterProfile('   ', { statePath: stateFile }).ok, false);
    assert.equal(backupRouterProfile('   ', { allowArbitraryPath: true, statePath: stateFile }).ok, false);
    assert.equal(backupRouterProfile(path.join(cacheDir, 'bad\0.json'), { allowArbitraryPath: true, statePath: stateFile }).ok, false);

    // 5. Legitimate path inside .cache/ succeeds
    const legitPath = path.join(cacheDir, 'legit-backup.json');
    const bOk = backupRouterProfile(legitPath, { statePath: stateFile });
    assert.equal(bOk.ok, true, `Expected legit backup to succeed: ${bOk.error || ''}`);
    assert.equal(fs.existsSync(legitPath), true);
    const rOk = restoreRouterProfile(legitPath, { statePath: stateFile });
    assert.equal(rOk.ok, true, `Expected legit restore to succeed: ${rOk.error || ''}`);
  } finally {
    if (prevCache === undefined) delete process.env.TUNNEL_CACHE_DIR;
    else process.env.TUNNEL_CACHE_DIR = prevCache;
    if (prevState === undefined) delete process.env.TUNNEL_TEST_STATE_PATH;
    else process.env.TUNNEL_TEST_STATE_PATH = prevState;
    if (prevUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = prevUserProfile;
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    if (prevIsolate === undefined) delete process.env.TUNNEL_TEST_ISOLATE_INSTALLED;
    else process.env.TUNNEL_TEST_ISOLATE_INSTALLED = prevIsolate;
  }
});

test('AUD-527: code-analysis CLI commands (debt, slice, usages, chronos, dead-exports) exit 1 and emit stderr on ok: false', () => {
  const tmpDir = makeTempDir('w01-aud527-');
  const missingDir = path.join(tmpDir, 'does-not-exist-dir');
  const missingFile = path.join(tmpDir, 'does-not-exist-file.mjs');
  const validFile = path.join(tmpDir, 'sample.mjs');
  fs.writeFileSync(validFile, 'export function calc(x) {\n  const y = x + 1;\n  return y;\n}\n', 'utf8');

  // debt on missing dir (text mode)
  const debtText = runRouterCli(['debt', missingDir, '--lang=en'], { cwd: tmpDir });
  assert.equal(debtText.status, 1, `Expected debt on missing dir to exit 1, got ${debtText.status}`);
  assert.equal((debtText.stdout || '').trim(), '', 'Failed debt text mode must not print empty/garbled stdout');
  assert.match(debtText.stderr || '', /Directory not found|Shortcut Debt Failed/i);

  // debt on missing dir (--json mode)
  const debtJson = runRouterCli(['debt', missingDir, '--json'], { cwd: tmpDir });
  assert.equal(debtJson.status, 1, `Expected debt --json on missing dir to exit 1, got ${debtJson.status}`);
  assert.equal(JSON.parse(debtJson.stdout).ok, false);

  // slice on missing file
  const sliceFail = runRouterCli(['slice', missingFile, 'y'], { cwd: tmpDir });
  assert.equal(sliceFail.status, 1, `Expected slice on missing file to exit 1, got ${sliceFail.status}`);
  assert.equal((sliceFail.stdout || '').trim(), '');
  assert.match(sliceFail.stderr || '', /File not found/i);

  // usages with whitespace-only symbol (findSymbolUsagesAcrossRepo returns ok: false)
  const usagesFail = runRouterCli(['usages', '   ', tmpDir], { cwd: tmpDir });
  assert.equal(usagesFail.status, 1, `Expected usages with blank symbol to exit 1, got ${usagesFail.status}`);
  assert.match(usagesFail.stderr || '', /Usages Failed/i);

  // Sanity: valid debt & slice still exit 0
  const debtOk = runRouterCli(['debt', tmpDir, '--lang=en'], { cwd: tmpDir });
  assert.equal(debtOk.status, 0);
  const sliceOk = runRouterCli(['slice', validFile, 'y'], { cwd: tmpDir });
  assert.equal(sliceOk.status, 0);
});

test('AUD-526: blocks CLI enforces subcommand validation and exits 1 on missing args, unknown subcommand, or failed save', () => {
  const wsDir = makeTempDir('w01-aud526-ws-');
  const cacheDir = makeTempDir('w01-aud526-cache-');
  const env = { TUNNEL_CACHE_DIR: cacheDir };

  // Incomplete `blocks save` must exit 1 (not fall through to list)
  const saveNoArgs = runRouterCli(['blocks', 'save'], { cwd: wsDir, env });
  assert.equal(saveNoArgs.status, 1);
  assert.match(saveNoArgs.stderr || '', /Usage:/i);
  assert.equal((saveNoArgs.stdout || '').trim(), '');

  const saveMissingCmd = runRouterCli(['blocks', 'save', 'lint'], { cwd: wsDir, env });
  assert.equal(saveMissingCmd.status, 1);
  assert.match(saveMissingCmd.stderr || '', /Usage:/i);

  // Unknown subcommand must exit 1
  const unknownSub = runRouterCli(['blocks', 'delete', 'foo'], { cwd: wsDir, env });
  assert.equal(unknownSub.status, 1);
  assert.match(unknownSub.stderr || '', /Unknown blocks subcommand: delete/i);

  // Invalid block name (constructor) and oversized command (>4000 chars) must print ok: false and exit 1
  const badName = runRouterCli(['blocks', 'save', 'constructor', 'echo bad'], { cwd: wsDir, env });
  assert.equal(badName.status, 1);
  assert.equal(JSON.parse(badName.stdout).ok, false);

  const hugeCmd = runRouterCli(['blocks', 'save', 'too-long', 'a'.repeat(4005)], { cwd: wsDir, env });
  assert.equal(hugeCmd.status, 1);
  assert.equal(JSON.parse(hugeCmd.stdout).ok, false);

  // Valid save and explicit/default list succeed
  const okSave = runRouterCli(['blocks', 'save', 'unit-check', 'node --test'], { cwd: wsDir, env });
  assert.equal(okSave.status, 0);
  assert.equal(JSON.parse(okSave.stdout).ok, true);

  const okList = runRouterCli(['blocks', 'list'], { cwd: wsDir, env });
  assert.equal(okList.status, 0);
  const listed = JSON.parse(okList.stdout);
  assert.equal(listed.ok, true);
  assert.ok(listed.blocks.some((b) => b.name === 'unit-check'));

  const defaultList = runRouterCli(['blocks'], { cwd: wsDir, env });
  assert.equal(defaultList.status, 0);
  assert.equal(JSON.parse(defaultList.stdout).ok, true);
});

test('AUD-528: instincts and memory CLI commands report knowledgeHub errors to stderr and exit 1 in both text and JSON modes', async () => {
  const wsDir = makeTempDir('w01-aud528-ws-');
  const cacheDir = makeTempDir('w01-aud528-cache-');
  const env = { TUNNEL_CACHE_DIR: cacheDir };

  // 1. memory --timeline with nonexistent anchor fails in text mode
  const memText = runRouterCli(['memory', '--timeline', 'nonexistent_anchor_999', '--dir', wsDir, '--lang=en'], { cwd: wsDir, env });
  assert.equal(memText.status, 1, `Expected memory --timeline nonexistent to exit 1, got ${memText.status}`);
  assert.match(memText.stderr || '', /anchor_not_found/i);

  // 2. memory --timeline with nonexistent anchor fails in --json mode
  const memJson = runRouterCli(['memory', '--timeline', 'nonexistent_anchor_999', '--dir', wsDir, '--json'], { cwd: wsDir, env });
  assert.equal(memJson.status, 1, `Expected memory --timeline --json nonexistent to exit 1, got ${memJson.status}`);
  const parsedMem = JSON.parse(memJson.stdout);
  assert.equal(parsedMem.ok, false);
  assert.equal(parsedMem.error, 'anchor_not_found');

  // 3. instincts during SQLite lock contention fails in both text and --json modes
  let DatabaseSync = null;
  try {
    ({ DatabaseSync } = await import('node:sqlite'));
  } catch {
    DatabaseSync = null;
  }
  if (DatabaseSync) {
    const lockCacheDir = makeTempDir('w01-aud528-lock-');
    const lockEnv = { TUNNEL_CACHE_DIR: lockCacheDir };
    const dbPath = path.join(lockCacheDir, 'tunnel-knowledge.sqlite');
    const lockDb = new DatabaseSync(dbPath);
    try {
      lockDb.exec('PRAGMA locking_mode = EXCLUSIVE;');
      lockDb.exec('CREATE TABLE IF NOT EXISTS _lock_probe (id INTEGER PRIMARY KEY);');
      lockDb.exec('BEGIN EXCLUSIVE;');
      lockDb.exec('INSERT INTO _lock_probe (id) VALUES (1);');

      const instText = runRouterCli(['instincts', '--dir', wsDir, '--lang=en'], { cwd: wsDir, env: lockEnv });
      assert.equal(instText.status, 1, `Expected instincts under SQLite lock to exit 1, got ${instText.status}`);
      assert.match(instText.stderr || '', /sqlite_busy/i);

      const instJson = runRouterCli(['instincts', '--dir', wsDir, '--json'], { cwd: wsDir, env: lockEnv });
      assert.equal(instJson.status, 1, `Expected instincts --json under SQLite lock to exit 1, got ${instJson.status}`);
      const parsedInst = JSON.parse(instJson.stdout);
      assert.equal(parsedInst.ok, false);
      assert.equal(parsedInst.error, 'sqlite_busy');
    } finally {
      try { lockDb.exec('ROLLBACK;'); } catch {}
      try { lockDb.close(); } catch {}
    }
  }
});

test('AUD-525: gates init forwards cliLang to initAcceptanceGatesMarkdown and exits 1 in --json mode on failure', () => {
  const wsDir = makeTempDir('w01-aud525-');

  // 1. First init with --lang=ru creates Russian GATES.md
  const initRu = runRouterCli(['gates', 'init', wsDir, '--lang=ru'], { cwd: wsDir });
  assert.equal(initRu.status, 0, `Expected gates init --lang=ru to succeed: ${initRu.stderr}`);
  const gatesContent = fs.readFileSync(path.join(wsDir, 'GATES.md'), 'utf8');
  assert.match(gatesContent, /Ворота приёмки/);

  // 2. Second init with --lang=ru (text mode) exits 1 with Russian reason
  const dupText = runRouterCli(['gates', 'init', wsDir, '--lang=ru'], { cwd: wsDir });
  assert.equal(dupText.status, 1);
  assert.match(dupText.stderr || '', /GATES\.md уже существует/);

  // 3. Second init with --lang=ru --json exits 1 and outputs localized JSON error
  const dupJson = runRouterCli(['gates', 'init', wsDir, '--lang=ru', '--json'], { cwd: wsDir });
  assert.equal(dupJson.status, 1, `Expected gates init --json on existing GATES.md to exit 1, got ${dupJson.status}`);
  const parsed = JSON.parse(dupJson.stdout);
  assert.equal(parsed.ok, false);
  assert.equal(parsed.exists, true);
  assert.match(parsed.reason || '', /GATES\.md уже существует/);
});

test('AUD-532: SimHash64 deduplication updates fault.line and normHash alongside codeFrame', () => {
  const tmpWs = makeTempDir('w01-aud532-ws-');
  const tmpCache = makeTempDir('w01-aud532-cache-');
  const targetFile = path.join(tmpWs, 'auth.mjs');

  fs.writeFileSync(
    targetFile,
    [
      'export function parseAuth(hdr) {',
      '  const clean = String(hdr || "").trim();',
      '  if (!clean) throw new Error("Missing token");',
      '  const parts = clean.split(" ");',
      '  return parts[1].toUpperCase();',
      '}',
    ].join('\n'),
    'utf8'
  );

  const res1 = ingestRuntimeFault({
    workspaceRoot: tmpWs,
    rawError: `TypeError: Cannot read properties of undefined (reading 'toUpperCase')\n    at parseAuth (${targetFile}:5:18)`,
    exitCode: 1,
    cacheDir: tmpCache,
  });
  assert.equal(res1.ok, true);
  assert.equal(res1.deduplicated, false);
  assert.equal(res1.fault.line, 5);
  assert.match(res1.fault.codeFrame, />    5 \|/);

  // Shift code down by 10 lines so the same crash now happens at line 15
  fs.writeFileSync(
    targetFile,
    [
      ...Array.from({ length: 10 }, (_, idx) => `// header comment ${idx + 1}`),
      'export function parseAuth(hdr) {',
      '  const clean = String(hdr || "").trim();',
      '  if (!clean) throw new Error("Missing token");',
      '  const parts = clean.split(" ");',
      '  return parts[1].toUpperCase();',
      '}',
    ].join('\n'),
    'utf8'
  );

  const res2 = ingestRuntimeFault({
    workspaceRoot: tmpWs,
    rawError: `TypeError: Cannot read properties of undefined (reading 'toUpperCase')\n    at parseAuth (${targetFile}:15:18)`,
    exitCode: 1,
    cacheDir: tmpCache,
  });
  assert.equal(res2.ok, true);
  assert.equal(res2.deduplicated, true);
  assert.equal(res2.fault.occurrences, 2);
  assert.equal(res2.fault.line, 15, 'Deduplicated fault must update line to match refreshed codeFrame');
  assert.notEqual(res2.fault.normHash, res1.fault.normHash, 'Deduplicated fault must refresh normHash for updated line');
  assert.match(res2.fault.codeFrame, />   15 \|/);

  const prompt = formatFaultForComposer(res2.fault, { lang: 'en' });
  assert.match(prompt, /auth\.mjs:15/);
});

test('AUD-534: parseCommandTokens preserves escaped double-quotes and empty quoted arguments in runAutomatedGitBisect', () => {
  const tmpRepo = makeTempDir('w01-aud534-repo-');
  const tmpCache = makeTempDir('w01-aud534-cache-');
  initGitRepo(tmpRepo);

  const stateFile = path.join(tmpRepo, 'val.txt');
  const checkArgsScript = path.join(tmpRepo, 'check-args.mjs');
  fs.writeFileSync(
    checkArgsScript,
    [
      'import fs from "node:fs";',
      'if (process.argv[2] !== "" || process.argv[3] !== "--flag") {',
      '  console.error("BAD_ARGS", JSON.stringify(process.argv.slice(2)));',
      '  process.exit(1);',
      '}',
      'if (fs.readFileSync("val.txt", "utf8").includes("BROKEN")) process.exit(1);',
    ].join('\n'),
    'utf8'
  );

  const commits = [];
  for (const [label, content] of [
    ['c1-good', 'OK_1\n'],
    ['c2-good', 'OK_2\n'],
    ['c3-bad', 'BROKEN_3\n'],
    ['c4-bad', 'BROKEN_4\n'],
  ]) {
    fs.writeFileSync(stateFile, content, 'utf8');
    execFileSync('git', ['add', '.'], { cwd: tmpRepo, windowsHide: true, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', label], { cwd: tmpRepo, windowsHide: true, stdio: 'ignore' });
    commits.push(gitHead(tmpRepo));
  }

  // 1. Escaped double quotes inside double-quoted -e payload
  const escapedRes = runAutomatedGitBisect({
    workspaceRoot: tmpRepo,
    goodRef: commits[0],
    badRef: commits[3],
    testCommand: 'node -e "const fs=require(\\"fs\\"); if (fs.readFileSync(\\"val.txt\\", \\"utf8\\").includes(\\"BROKEN\\")) { console.log(\\"fail\\"); process.exit(1); }"',
    cacheDir: tmpCache,
    lang: 'en',
  });
  assert.equal(escapedRes.ok, true, `Bisect with escaped quotes failed: ${escapedRes.error || ''}`);
  assert.equal(escapedRes.culpritCommit, commits[2], 'Must blame c3-bad rather than failing on SyntaxError in c1-good');

  // 2. Empty quoted argument "" must be preserved before --flag
  const emptyArgRes = runAutomatedGitBisect({
    workspaceRoot: tmpRepo,
    goodRef: commits[0],
    badRef: commits[3],
    testCommand: 'node check-args.mjs "" --flag',
    cacheDir: tmpCache,
    lang: 'en',
  });
  assert.equal(emptyArgRes.ok, true, `Bisect with empty quoted arg failed: ${emptyArgRes.error || ''}`);
  assert.equal(emptyArgRes.culpritCommit, commits[2], 'Empty quoted argument must not be dropped');
});

test('AUD-535: runAutomatedGitBisect populates changedFiles when culprit commit is a merge commit', () => {
  const tmpRepo = makeTempDir('w01-aud535-repo-');
  const tmpCache = makeTempDir('w01-aud535-cache-');
  initGitRepo(tmpRepo);

  const appFile = path.join(tmpRepo, 'app.mjs');
  const testFile = path.join(tmpRepo, 'verify.mjs');
  fs.writeFileSync(appFile, 'export const ok = true;\n', 'utf8');
  fs.writeFileSync(testFile, 'import { ok } from "./app.mjs";\nif (!ok) process.exit(1);\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: tmpRepo, windowsHide: true, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'base-good'], { cwd: tmpRepo, windowsHide: true, stdio: 'ignore' });
  const baseSha = gitHead(tmpRepo);

  // Create feature branch with a good change
  execFileSync('git', ['checkout', '-b', 'feature'], { cwd: tmpRepo, windowsHide: true, stdio: 'ignore' });
  fs.writeFileSync(appFile, 'export const ok = true; // feature\n', 'utf8');
  fs.writeFileSync(path.join(tmpRepo, 'feature.mjs'), 'export const f = 1;\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: tmpRepo, windowsHide: true, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'feature-good'], { cwd: tmpRepo, windowsHide: true, stdio: 'ignore' });

  // Return to initial branch and make a diverging good change
  execFileSync('git', ['checkout', '-'], { cwd: tmpRepo, windowsHide: true, stdio: 'ignore' });
  fs.writeFileSync(appFile, 'export const ok = true; // main\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: tmpRepo, windowsHide: true, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'main-good'], { cwd: tmpRepo, windowsHide: true, stdio: 'ignore' });

  // Merge feature with an evil conflict resolution that breaks ok
  spawnSync('git', ['merge', '--no-commit', '--no-ff', 'feature'], { cwd: tmpRepo, windowsHide: true, stdio: 'ignore' });
  fs.writeFileSync(appFile, 'export const ok = false; // bad merge resolution\n', 'utf8');
  execFileSync('git', ['add', '.'], { cwd: tmpRepo, windowsHide: true, stdio: 'ignore' });
  execFileSync('git', ['commit', '-m', 'merge-bad'], { cwd: tmpRepo, windowsHide: true, stdio: 'ignore' });
  const mergeSha = gitHead(tmpRepo);

  const res = runAutomatedGitBisect({
    workspaceRoot: tmpRepo,
    goodRef: baseSha,
    badRef: mergeSha,
    testCommand: 'node verify.mjs',
    cacheDir: tmpCache,
    lang: 'en',
  });
  assert.equal(res.ok, true, `Merge bisect failed: ${res.error || ''}`);
  assert.equal(res.culpritCommit, mergeSha, 'Must isolate merge commit as culprit');
  assert.ok(res.changedFiles.includes('app.mjs'), `Expected changedFiles to include app.mjs, got ${JSON.stringify(res.changedFiles)}`);
});

test('AUD-533: runAutomatedGitBisect finally guard never resets an enclosing parent Git repository bisect state', () => {
  const parentRepo = makeTempDir('w01-aud533-parent-');
  const targetRepo = makeTempDir('w01-aud533-target-');
  initGitRepo(parentRepo);
  initGitRepo(targetRepo);

  const parentBisectFile = path.join(parentRepo, '.git', 'BISECT_START');
  try {
    // Build 2 commits in parentRepo and start an active bisect on parentRepo
    fs.writeFileSync(path.join(parentRepo, 'p.txt'), 'v1\n', 'utf8');
    execFileSync('git', ['add', '.'], { cwd: parentRepo, windowsHide: true, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'p1'], { cwd: parentRepo, windowsHide: true, stdio: 'ignore' });
    const p1 = gitHead(parentRepo);

    fs.writeFileSync(path.join(parentRepo, 'p.txt'), 'v2\n', 'utf8');
    execFileSync('git', ['add', '.'], { cwd: parentRepo, windowsHide: true, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'p2'], { cwd: parentRepo, windowsHide: true, stdio: 'ignore' });
    const p2 = gitHead(parentRepo);

    execFileSync('git', ['bisect', 'start', p2, p1], { cwd: parentRepo, windowsHide: true, stdio: 'ignore' });
    assert.equal(fs.existsSync(parentBisectFile), true, 'Parent repo should have active BISECT_START');

    // Build 2 commits in targetRepo and force `git worktree add` to fail with an existing
    // non-empty wtDir (containing NO .git) inside parentRepo/.cache.
    fs.writeFileSync(path.join(targetRepo, 't.txt'), 't1\n', 'utf8');
    execFileSync('git', ['add', '.'], { cwd: targetRepo, windowsHide: true, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 't1'], { cwd: targetRepo, windowsHide: true, stdio: 'ignore' });
    const t1 = gitHead(targetRepo);

    fs.writeFileSync(path.join(targetRepo, 't.txt'), 't2\n', 'utf8');
    execFileSync('git', ['add', '.'], { cwd: targetRepo, windowsHide: true, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 't2'], { cwd: targetRepo, windowsHide: true, stdio: 'ignore' });
    const t2 = gitHead(targetRepo);

    const nestedCache = path.join(parentRepo, '.cache');
    const fixedTs = 1700000000000;
    const fixedRand = 0.123456789;
    const expectedWtDir = path.join(nestedCache, `bisect-wt-${fixedTs}-${fixedRand.toString(36).slice(2, 6)}`);
    fs.mkdirSync(expectedWtDir, { recursive: true });
    fs.writeFileSync(path.join(expectedWtDir, 'occupied.txt'), 'blocks git worktree add', 'utf8');
    assert.equal(fs.existsSync(path.join(expectedWtDir, '.git')), false, 'Pre-created wtDir must not have .git');

    const origDateNow = Date.now;
    const origMathRandom = Math.random;
    let res;
    try {
      Date.now = () => fixedTs;
      Math.random = () => fixedRand;
      res = runAutomatedGitBisect({
        workspaceRoot: targetRepo,
        goodRef: t1,
        badRef: t2,
        testCommand: 'node -e "process.exit(0)"',
        cacheDir: nestedCache,
        lang: 'en',
      });
    } finally {
      Date.now = origDateNow;
      Math.random = origMathRandom;
    }

    assert.equal(res.ok, false, 'Bisect must fail when git worktree add cannot create wtDir');
    assert.match(String(res.error || ''), /already exists|worktree/i);
    assert.equal(
      fs.existsSync(parentBisectFile),
      true,
      'Parent repo BISECT_START must remain intact when git worktree add fails before creating wtDir/.git'
    );
    assert.equal(
      fs.existsSync(expectedWtDir),
      false,
      'Failed wtDir should still be cleaned up in finally without resetting parent repo'
    );
  } finally {
    try {
      execFileSync('git', ['bisect', 'reset'], { cwd: parentRepo, windowsHide: true, stdio: 'ignore' });
    } catch {}
  }
});
