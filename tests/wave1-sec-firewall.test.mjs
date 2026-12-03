import test from 'node:test';
import { registerSuiteLifecycle } from './helpers/router-test-env.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { MessageChannel, Worker } from 'node:worker_threads';

import { checkCommandSecurity } from '../core/security-guard.mjs';
import {
  createShadowWorktree,
  discardShadowWorktree,
  runInShadowWorktree,
} from '../core/shadow-worktree.mjs';

registerSuiteLifecycle(test);

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

function makeTempDir(prefix) {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

test('CRIT-01: checkCommandSecurity inspects $(...) and unescaped backticks in git commit/tag and search tools while allowing escaped backticks and single-quoted literals', () => {
  const ws = makeTempDir('amr-wave1-crit01-');
  try {
    const blockedCmds = [
      'git commit -m "$(cat .env)"',
      'git commit -m "fix `git reset --hard` docs"',
      'git commit -m "don\'t run `cat .env`"',
      'git tag -m "$(rm -rf /)" v1.0.0',
      'git tag -m "`git clean -fd`" v1.0.0',
      'rg "$(cat .env)" core/',
      'rg "`cat .env`" core/',
      'grep "$(rm -rf /)" file.txt',
      'egrep "`cat .env`" file.txt',
      'fgrep "$(git reset --hard)" file.txt',
      'findstr "$(cat .env)" file.txt',
      'Select-String "$(cat .env)" file.txt',
      'sls "`cat .env`" file.txt',
      'sed "s/a/$(cat .env)/" file.txt',
      'sed "s/a/`rm -rf /`/" file.txt',
      'echo "\\\\`cat .env`"',
      'rg "`echo a; rm -rf /`" core/',
      'git commit -m "`echo a; rm -rf /`" file.txt',
      'git commit -m "`echo ok\ncat .env`"',
      'rg "`echo a\nrm -rf /`" core/',
      'git commit -m "`""cat .env`"',
      'git commit -m "`"cat" .env`"',
      'git commit -m "`\\"cat\\" .env`"',
      'git commit -m "$(git reset \\\n--hard)"',
      'git commit -m "`git reset \\\n--hard`"',
      'git commit -m "$(git reset \\\r\n--hard)"',
      'git commit -m "$(gi\\\nt reset --hard)"',
    ];
    for (const cmd of blockedCmds) {
      const res = checkCommandSecurity(cmd, ws);
      assert.equal(res.allow, false, `CRIT-01 must block: ${cmd}`);
    }

    const allowedCmds = [
      'git commit -m "fix \\`git reset --hard\\` docs"',
      "git commit -m 'fix `git reset --hard` and $(cat .env) docs'",
      'git commit -m "fix \\$(cat .env) docs"',
      'git tag -m "release \\`v1.0.0\\`" v1.0.0',
      'rg "git reset --hard" core/',
      "rg 'pattern $(cat .env) and `rm -rf /`' core/",
      'rg "\\$(cat .env)" core/',
      'rg "\\`git reset --hard\\`" core/',
      'Write-Host "hello `"git reset --hard`""',
      'powershell -Command "Write-Host `"hello world`""',
      'pwsh -c "Write-Output \'git reset --hard\'"',
    ];
    for (const cmd of allowedCmds) {
      const res = checkCommandSecurity(cmd, ws);
      assert.equal(res.allow, true, `CRIT-01 must allow safe command: ${cmd} (got: ${res.reason})`);
    }
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('HIGH-01: extractNestedShellInfo catches bundled/chained node and python eval flags while allowing safe scripts', () => {
  const ws = makeTempDir('amr-wave1-high01-');
  try {
    const blockedCmds = [
      'node -pe "require(\'fs\').readFileSync(\'.env\',\'utf8\')"',
      'node -p -e "require(\'fs\').readFileSync(\'.env\',\'utf8\')"',
      'node -p --no-warnings -e "require(\'fs\').readFileSync(\'.env\',\'utf8\')"',
      'node --print -e "require(\'child_process\').execSync(\'git reset --hard\')"',
      'node -p --eval="require(\'fs\').readFileSync(\'.env\',\'utf8\')"',
      'node -ie "require(\'fs\').readFileSync(\'.env\',\'utf8\')"',
      'node -ip "require(\'fs\').readFileSync(\'.env\',\'utf8\')"',
      'node -ipe "require(\'child_process\').execSync(\'rm -rf /\')"',
      'node -pe"require(\'fs\').readFileSync(\'.env\',\'utf8\')"',
      'nodejs -p -e "require(\'child_process\').execSync(\'git clean -fd\')"',
      'python -uc "import os; os.system(\'rm -rf /\')"',
      'python3 -Bc"open(\'.env\').read()"',
      'py -3c "import shutil; shutil.rmtree(\'/\')"',
      'python2 -sBc "open(\'.env\').read()"',
      'python -IBc "import os; os.system(\'git reset --hard\')"',
    ];
    for (const cmd of blockedCmds) {
      const res = checkCommandSecurity(cmd, ws);
      assert.equal(res.allow, false, `HIGH-01 must block: ${cmd}`);
    }

    const allowedCmds = [
      'node -pe "1 + 1"',
      'node -p -e "JSON.stringify({ ok: true })"',
      'node -ie "console.log(\'ok\')"',
      'node -c core/security-guard.mjs',
      'node --test tests/wave1-sec-firewall.test.mjs',
      'python -uc "print(1 + 2)"',
      'py -3c "print(\'ok\')"',
      'python -u script.py',
      'python -m pytest',
    ];
    for (const cmd of allowedCmds) {
      const res = checkCommandSecurity(cmd, ws);
      assert.equal(res.allow, true, `HIGH-01 must allow safe command: ${cmd} (got: ${res.reason})`);
    }
  } finally {
    fs.rmSync(ws, { recursive: true, force: true });
  }
});

test('HIGH-02: runInShadowWorktree quotes tokens for checkCommandSecurity and inspects rawCmd for multi-token interpreter payloads', () => {
  const tmp = makeTempDir('amr-wave1-high02-');
  const repoDir = path.join(tmp, 'repo');
  const cacheDir = path.join(tmp, 'cache');
  fs.mkdirSync(repoDir, { recursive: true });
  fs.mkdirSync(cacheDir, { recursive: true });

  let wtId = '';
  try {
    execFileSync('git', ['init'], { cwd: repoDir, windowsHide: true });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir, windowsHide: true });
    execFileSync('git', ['config', 'user.name', 'Tester'], { cwd: repoDir, windowsHide: true });
    fs.writeFileSync(path.join(repoDir, 'index.mjs'), 'export const ok = true;\n', 'utf8');
    execFileSync('git', ['add', 'index.mjs'], { cwd: repoDir, windowsHide: true });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: repoDir, windowsHide: true });

    const wt = createShadowWorktree({ workspaceRoot: repoDir, cacheDir, label: 'high02' });
    assert.equal(wt.ok, true, `createShadowWorktree failed: ${wt.error}`);
    wtId = wt.id;

    // Multi-statement explicit args with spaces & semicolons must be quoted and blocked
    const blockedArgs1 = runInShadowWorktree({
      id: wtId,
      workspaceRoot: repoDir,
      cacheDir,
      command: 'node',
      args: ['-e', "const fs=require('fs'); console.log(fs.readFileSync('.env','utf8'))"],
      lang: 'en',
    });
    assert.equal(blockedArgs1.ok, false, 'Must block multi-token node -e reading .env via explicit args');

    // Explicit args with embedded double quotes
    const blockedArgs2 = runInShadowWorktree({
      id: wtId,
      workspaceRoot: repoDir,
      cacheDir,
      command: 'node',
      args: ['-e', 'require("fs").readFileSync(".env","utf8")'],
      lang: 'en',
    });
    assert.equal(blockedArgs2.ok, false, 'Must block node -e with double quotes reading .env');

    // Bundled flag via explicit args
    const blockedArgs3 = runInShadowWorktree({
      id: wtId,
      workspaceRoot: repoDir,
      cacheDir,
      command: 'node',
      args: ['-pe', "require('child_process').execSync('git reset --hard')"],
      lang: 'en',
    });
    assert.equal(blockedArgs3.ok, false, 'Must block node -pe execSync via explicit args');

    // Single-string command (!hasExplicitArgs) with multi-token node -e / python -c payload
    const blockedRaw1 = runInShadowWorktree({
      id: wtId,
      workspaceRoot: repoDir,
      cacheDir,
      command: 'node -e "const fs=require(\'fs\'); console.log(fs.readFileSync(\'.env\',\'utf8\'))"',
      lang: 'en',
    });
    assert.equal(blockedRaw1.ok, false, 'Must block single-string multi-token node -e reading .env');

    const blockedRaw2 = runInShadowWorktree({
      id: wtId,
      workspaceRoot: repoDir,
      cacheDir,
      command: 'python -c "import os; os.system(\'rm -rf /\')"',
      lang: 'en',
    });
    assert.equal(blockedRaw2.ok, false, 'Must block single-string python -c destructive payload');

    // Safe multi-token commands must continue to succeed
    const safeArgs = runInShadowWorktree({
      id: wtId,
      workspaceRoot: repoDir,
      cacheDir,
      command: 'node',
      args: ['-e', 'console.log("hello world")'],
      lang: 'en',
    });
    assert.equal(safeArgs.ok, true, `Safe node -e with explicit args must pass: ${safeArgs.error}`);
    assert.match(safeArgs.stdout, /hello world/);

    const safeRaw = runInShadowWorktree({
      id: wtId,
      workspaceRoot: repoDir,
      cacheDir,
      command: 'node -e "console.log(2 + 2)"',
      lang: 'en',
    });
    assert.equal(safeRaw.ok, true, `Safe single-string node -e must pass: ${safeRaw.error}`);
    assert.match(safeRaw.stdout, /4/);
  } finally {
    if (wtId) {
      try {
        discardShadowWorktree({ id: wtId, workspaceRoot: repoDir, cacheDir });
      } catch {}
    }
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 });
  }
});

test('HIGH-09: fuzz-worker zero-mutation sandbox blocks mkdtempDisposableSync, WebSocket, tls, http2, dgram, cluster, and node:sqlite', async () => {
  const tmp = makeTempDir('amr-wave1-high09-');
  const fuzzWorkerPath = path.join(ROOT_DIR, 'skills', 'deep-stress-auditor', 'scripts', 'lib', 'fuzz-worker.mjs');
  const probeDir = path.join(tmp, 'scratch');
  const safeFile = path.join(tmp, 'readonly.txt');
  fs.mkdirSync(probeDir, { recursive: true });
  fs.writeFileSync(safeFile, 'safe-read-content', 'utf8');

  const targetFile = path.join(tmp, 'sandbox-probes.mjs');
  const probeDirEsc = probeDir.replace(/\\/g, '/');
  const safeFileEsc = safeFile.replace(/\\/g, '/');
  fs.writeFileSync(
    targetFile,
    [
      "import fs from 'node:fs';",
      "import tls from 'node:tls';",
      "import http2 from 'node:http2';",
      "import dgram from 'node:dgram';",
      "import cluster from 'node:cluster';",
      "import { createRequire } from 'node:module';",
      '',
      'function assertBlocked(label, fn) {',
      '  let threw = false;',
      '  let errCode = "";',
      '  try {',
      '    fn();',
      '  } catch (err) {',
      '    threw = true;',
      '    errCode = err?.code || "";',
      '  }',
      '  if (!threw || errCode !== "ERR_SANDBOX_FS_MUTATION_BLOCKED") {',
      '    throw new RangeError(`SANDBOX_BYPASS:${label}:threw=${threw}:code=${errCode}`);',
      '  }',
      '}',
      '',
      'export async function verifyAllBlocked() {',
      `  if (typeof fs.mkdtempDisposableSync === 'function') {`,
      `    assertBlocked('fs.mkdtempDisposableSync', () => fs.mkdtempDisposableSync('${probeDirEsc}/disp-'));`,
      '  }',
      `  assertBlocked('globalThis.WebSocket', () => new globalThis.WebSocket('ws://127.0.0.1:9'));`,
      `  assertBlocked('tls.connect', () => tls.connect({ host: '127.0.0.1', port: 9 }));`,
      `  assertBlocked('tls.createServer', () => tls.createServer());`,
      `  assertBlocked('http2.connect', () => http2.connect('http://127.0.0.1:9'));`,
      `  assertBlocked('http2.createServer', () => http2.createServer());`,
      `  assertBlocked('http2.createSecureServer', () => http2.createSecureServer());`,
      `  assertBlocked('dgram.createSocket', () => dgram.createSocket('udp4'));`,
      `  assertBlocked('cluster.fork', () => cluster.fork());`,
      `  assertBlocked('cluster.setupPrimary', () => cluster.setupPrimary());`,
      `  assertBlocked('cluster.setupMaster', () => cluster.setupMaster());`,
      '  let sqliteEsm = null;',
      "  try { sqliteEsm = await import('node:sqlite'); } catch {}",
      '  if (sqliteEsm && sqliteEsm.DatabaseSync) {',
      `    assertBlocked('esm:node:sqlite.DatabaseSync', () => new sqliteEsm.DatabaseSync('${probeDirEsc}/esm.db'));`,
      '  }',
      '  let sqliteCjs = null;',
      "  try { sqliteCjs = createRequire(import.meta.url)('node:sqlite'); } catch {}",
      '  if (sqliteCjs && sqliteCjs.DatabaseSync) {',
      `    assertBlocked('cjs:node:sqlite.DatabaseSync', () => new sqliteCjs.DatabaseSync('${probeDirEsc}/cjs.db'));`,
      '  }',
      '  // Verify legitimate read-only access still works inside the sandbox',
      `  const content = fs.readFileSync('${safeFileEsc}', 'utf8');`,
      "  if (content !== 'safe-read-content') {",
      "    throw new RangeError('SANDBOX_BROKEN_READ');",
      '  }',
      '  return true;',
      '}',
    ].join('\n'),
    'utf8'
  );

  const { port1, port2 } = new MessageChannel();
  const worker = new Worker(fuzzWorkerPath, {
    workerData: { __fuzzPort: port2 },
    transferList: [port2],
  });

  try {
    const rpcResult = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error('fuzz-worker RPC timed out')), 10_000);
      port1.once('message', (msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
      worker.once('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
      port1.postMessage({
        id: 1,
        cmd: 'testSinglePayload',
        payload: { file: targetFile, fnName: 'verifyAllBlocked', payload: null },
      });
    });

    assert.equal(rpcResult.ok, true, `fuzz-worker RPC failed: ${rpcResult.error}`);
    assert.equal(
      rpcResult.res?.reproduced,
      false,
      'Every blocked API must throw ERR_SANDBOX_FS_MUTATION_BLOCKED (reproduced=true means a SANDBOX_BYPASS RangeError fired)'
    );
    assert.deepEqual(fs.readdirSync(probeDir), [], 'Sandbox must leave zero files or temp dirs on disk');
  } finally {
    try {
      port1.postMessage({ cmd: 'shutdown' });
      port1.close();
    } catch {}
    await worker.terminate();
    fs.rmSync(tmp, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 });
  }
});
