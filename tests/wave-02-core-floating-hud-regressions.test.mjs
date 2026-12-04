import { makeTempDir, registerSuiteLifecycle } from './helpers/router-test-env.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';

registerSuiteLifecycle(test);

import {
  buildWpfFloatingHudScript,
  isPidAlive,
  resetFloatingHudPosition,
} from '../core/floating-hud.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');

test('AUD-608: buildWpfFloatingHudScript escapes Unicode smart single quotes and strips control characters', () => {
  const curlySamples = [
    { label: 'ASCII apostrophe', ch: "'" },
    { label: 'U+2018 left single quote', ch: '\u2018' },
    { label: 'U+2019 right single quote', ch: '\u2019' },
    { label: 'U+201A low-9 single quote', ch: '\u201a' },
    { label: 'U+201B high-reversed-9 single quote', ch: '\u201b' },
  ];

  for (const { label, ch } of curlySamples) {
    const rawProgress = `C:\\Users\\O${ch}Brien; Write-Output INJECTED #\r\n\0\\task-progress.json`;
    const rawRuntime = `C:\\Users\\O${ch}Brien\\floating-hud.json`;
    const rawPosition = `C:\\Users\\O${ch}Brien\\hud-position.json`;
    const script = buildWpfFloatingHudScript({
      progressFile: rawProgress,
      runtimeFile: rawRuntime,
      positionFile: rawPosition,
      lang: 'en',
    });

    const lines = script.split(/\r?\n/);
    const progressLine = lines.find((l) => l.startsWith('$ProgressFile = '));
    const runtimeLine = lines.find((l) => l.startsWith('$RuntimeFile  = '));
    const positionLine = lines.find((l) => l.startsWith('$PositionFile = '));
    assert.ok(progressLine, `${label}: $ProgressFile assignment must exist`);
    assert.ok(runtimeLine, `${label}: $RuntimeFile assignment must exist`);
    assert.ok(positionLine, `${label}: $PositionFile assignment must exist`);

    assert.equal(progressLine.includes('\0'), false, `${label}: NUL must be stripped`);
    assert.equal(progressLine.includes(`${ch}${ch}`), true, `${label}: delimiter must be doubled`);
    assert.equal(runtimeLine.includes(`${ch}${ch}`), true, `${label}: runtime delimiter must be doubled`);
    assert.equal(positionLine.includes(`${ch}${ch}`), true, `${label}: position delimiter must be doubled`);

    if (process.platform === 'win32') {
      const psCmd = `${progressLine}\n${runtimeLine}\n${positionLine}\nWrite-Output ("SAFE:" + $ProgressFile.Length + ":" + [int]$ProgressFile[10])`;
      const out = execFileSync('powershell.exe', ['-NoProfile', '-Command', psCmd], {
        encoding: 'utf8',
        timeout: 10_000,
        windowsHide: true,
      }).trim();
      const expectedSanitized = rawProgress.replace(/[\0\r\n]/g, '');
      assert.equal(out.includes('INJECTED'), false, `${label}: PowerShell injection must not execute`);
      assert.equal(
        out,
        `SAFE:${expectedSanitized.length}:${ch.charCodeAt(0)}`,
        `${label}: PowerShell literal must preserve escaped quote character`
      );
    }
  }
});

test('AUD-615: buildWpfFloatingHudScript normalizes BCP-47 and POSIX locale tags in opts.lang', () => {
  const tmpDir = makeTempDir('w02-aud615-');
  const stateFile = path.join(tmpDir, 'router-state.json');
  const prevState = process.env.TUNNEL_TEST_STATE_PATH;
  const prevIsolate = process.env.TUNNEL_TEST_ISOLATE_INSTALLED;

  process.env.TUNNEL_TEST_STATE_PATH = stateFile;
  process.env.TUNNEL_TEST_ISOLATE_INSTALLED = '1';

  try {
    fs.writeFileSync(stateFile, JSON.stringify({ uiLanguage: 'en' }), 'utf8');

    for (const ruTag of ['ru-RU', 'ru_RU', 'ru_RU.UTF-8', 'RU-BY']) {
      const ruScript = buildWpfFloatingHudScript({ lang: ruTag });
      assert.match(ruScript, /Этап 1 из 4/, `Tag ${ruTag} must select Russian HUD text even when state is en`);
      assert.equal(ruScript.includes('$p.formattedTextEn'), false, `Tag ${ruTag} must not prefer formattedTextEn`);
    }

    fs.writeFileSync(stateFile, JSON.stringify({ uiLanguage: 'ru' }), 'utf8');

    for (const enTag of ['en-US', 'en_GB', 'en_US.UTF-8', 'EN-AU']) {
      const enScript = buildWpfFloatingHudScript({ lang: enTag });
      assert.match(enScript, /Step 1 of 4/, `Tag ${enTag} must select English HUD text even when state is ru`);
      assert.match(enScript, /\$p\.formattedTextEn/, `Tag ${enTag} must prefer formattedTextEn`);
    }

    const fallbackRu = buildWpfFloatingHudScript({ lang: 'fr-FR' });
    assert.match(fallbackRu, /Этап 1 из 4/, 'Unrecognized lang tag must fall back to active uiLanguage');
  } finally {
    if (prevState === undefined) delete process.env.TUNNEL_TEST_STATE_PATH;
    else process.env.TUNNEL_TEST_STATE_PATH = prevState;
    if (prevIsolate === undefined) delete process.env.TUNNEL_TEST_ISOLATE_INSTALLED;
    else process.env.TUNNEL_TEST_ISOLATE_INSTALLED = prevIsolate;
  }
});

test('AUD-612: buildWpfFloatingHudScript uses -LiteralPath on all Test-Path, Get-Item, and Get-Content calls', () => {
  const script = buildWpfFloatingHudScript({
    progressFile: 'C:\\Users\\Dev[1]\\cache\\task-progress.json',
    runtimeFile: 'C:\\Users\\Dev[1]\\cache\\floating-hud.json',
    positionFile: 'C:\\Users\\Dev[1]\\cache\\hud-position.json',
    lang: 'en',
  });

  assert.match(script, /Test-Path -LiteralPath \$PositionFile/);
  assert.match(script, /Get-Content -LiteralPath \$PositionFile -Raw -Encoding UTF8/);
  assert.match(script, /Test-Path -LiteralPath \$RuntimeFile/);
  assert.match(script, /Get-Content -LiteralPath \$RuntimeFile -Raw -Encoding UTF8/);
  assert.match(script, /Test-Path -LiteralPath \$ProgressFile/);
  assert.match(script, /Get-Item -LiteralPath \$ProgressFile -ErrorAction SilentlyContinue/);
  assert.match(script, /Get-Content -LiteralPath \$ProgressFile -Raw -Encoding UTF8/);

  assert.equal(/Test-Path\s+\$/.test(script), false, 'Must not call Test-Path without -LiteralPath');
  assert.equal(/Get-Item\s+\$/.test(script), false, 'Must not call Get-Item without -LiteralPath');
  assert.equal(/Get-Content\s+-Path\s+/.test(script), false, 'Must not call Get-Content with wildcard -Path');

  if (process.platform === 'win32') {
    const tmpBase = makeTempDir('w02-aud612-');
    const bracketDir = path.join(tmpBase, 'Dev[1]');
    fs.mkdirSync(bracketDir, { recursive: true });
    const progressFile = path.join(bracketDir, 'task-progress.json');
    fs.writeFileSync(progressFile, JSON.stringify({ percent: 77, status: 'running' }), 'utf8');

    const psCheck = [
      `$ProgressFile = '${progressFile.replace(/'/g, "''")}'`,
      'if (Test-Path -LiteralPath $ProgressFile) {',
      '  $item = Get-Item -LiteralPath $ProgressFile -ErrorAction SilentlyContinue',
      '  $p = Get-Content -LiteralPath $ProgressFile -Raw -Encoding UTF8 | ConvertFrom-Json',
      '  if ($null -ne $item -and $null -ne $p) { Write-Output ("PCT:" + $p.percent) }',
      '}',
    ].join('\n');
    const out = execFileSync('powershell.exe', ['-NoProfile', '-Command', psCheck], {
      encoding: 'utf8',
      timeout: 10_000,
      windowsHide: true,
    }).trim();
    assert.equal(out, 'PCT:77', 'PowerShell -LiteralPath must read JSON from directory with square brackets');
  }
});

test('AUD-611: WPF progress poller advances $script:lastMtime only after Get-Content and ConvertFrom-Json succeed', () => {
  const script = buildWpfFloatingHudScript({ lang: 'en' });
  const mtimeCheckIdx = script.indexOf('if ($null -ne $item -and $item.LastWriteTimeUtc -ne $script:lastMtime)');
  assert.ok(mtimeCheckIdx !== -1, 'Expected mtime comparison guard in generated script');

  const pollSlice = script.slice(mtimeCheckIdx, mtimeCheckIdx + 500);
  const readIdx = pollSlice.indexOf('Get-Content -LiteralPath $ProgressFile -Raw -Encoding UTF8 | ConvertFrom-Json');
  const nullGuardIdx = pollSlice.indexOf('if ($null -ne $p)');
  const assignIdx = pollSlice.indexOf('$script:lastMtime = $item.LastWriteTimeUtc');

  assert.ok(readIdx !== -1, 'Expected Get-Content | ConvertFrom-Json inside poll block');
  assert.ok(nullGuardIdx !== -1, 'Expected $null -ne $p check inside poll block');
  assert.ok(assignIdx !== -1, 'Expected $script:lastMtime assignment inside poll block');
  assert.ok(readIdx < nullGuardIdx, 'JSON read must precede $null -ne $p guard');
  assert.ok(
    nullGuardIdx < assignIdx,
    '$script:lastMtime must only be updated inside if ($null -ne $p) after JSON parse succeeds'
  );
});

test('AUD-614: resetFloatingHudPosition preserves { ok: true, reset: true } with alive PID on win32 and non-win32', () => {
  const tmpCache = makeTempDir('w02-aud614-');
  const prevCache = process.env.TUNNEL_CACHE_DIR;
  const origPlatformDesc = Object.getOwnPropertyDescriptor(process, 'platform');
  process.env.TUNNEL_CACHE_DIR = tmpCache;

  const child = spawn(process.execPath, ['-e', 'setTimeout(() => {}, 30000)'], {
    stdio: 'ignore',
    windowsHide: true,
  });

  try {
    assert.ok(child.pid && child.pid > 0);
    assert.equal(isPidAlive(child.pid), true);

    const runtimeFile = path.join(tmpCache, 'floating-hud.json');
    const positionFile = path.join(tmpCache, 'hud-position.json');

    // 1) Active platform (Windows): alive non-HUD PID in floating-hud.json must still return ok:true & reset:true
    fs.writeFileSync(positionFile, JSON.stringify({ left: 250, top: 400 }), 'utf8');
    fs.writeFileSync(
      runtimeFile,
      JSON.stringify({ enabled: true, stopRequested: false, pid: child.pid, updatedAt: Date.now() }),
      'utf8'
    );

    const winRes = resetFloatingHudPosition();
    assert.equal(winRes.ok, true);
    assert.equal(winRes.reset, true, 'resetFloatingHudPosition must always include reset: true');
    const posAfterWin = JSON.parse(fs.readFileSync(positionFile, 'utf8'));
    assert.equal(posAfterWin.left, null);
    assert.equal(posAfterWin.top, null);
    assert.equal(isPidAlive(child.pid), true, 'Unrelated alive process must not be killed');

    if (process.platform === 'win32') {
      assert.equal(winRes.running, false);
      assert.equal(winRes.stoppedPid, 0);
      const rtAfterWin = JSON.parse(fs.readFileSync(runtimeFile, 'utf8'));
      assert.equal(rtAfterWin.pid, 0);
      assert.equal(rtAfterWin.stopRequested, true);
    }

    // 2) Non-Windows platform: alive PID in floating-hud.json must never return ok:false or drop reset:true
    fs.writeFileSync(positionFile, JSON.stringify({ left: 120, top: 180 }), 'utf8');
    fs.writeFileSync(
      runtimeFile,
      JSON.stringify({ enabled: true, stopRequested: false, pid: child.pid, updatedAt: Date.now() }),
      'utf8'
    );
    Object.defineProperty(process, 'platform', { value: 'linux', configurable: true });
    const posixRes = resetFloatingHudPosition();
    assert.equal(posixRes.ok, true);
    assert.equal(posixRes.reset, true);
    const posAfterPosix = JSON.parse(fs.readFileSync(positionFile, 'utf8'));
    assert.equal(posAfterPosix.left, null);
    assert.equal(posAfterPosix.top, null);
  } finally {
    if (origPlatformDesc) Object.defineProperty(process, 'platform', origPlatformDesc);
    if (prevCache === undefined) delete process.env.TUNNEL_CACHE_DIR;
    else process.env.TUNNEL_CACHE_DIR = prevCache;
    try {
      child.kill();
    } catch {}
  }
});

test('AUD-613: runFloatingHudDemo isolates I/O errors in async setTimeout callbacks without crashing host process', () => {
  const tmpRoot = makeTempDir('w02-aud613-');
  const initialCache = path.join(tmpRoot, 'cache-ok');
  const blockerFile = path.join(tmpRoot, 'not-a-directory');
  fs.mkdirSync(initialCache, { recursive: true });
  fs.writeFileSync(blockerFile, 'file-blocking-cache-dir', 'utf8');

  const hudModuleUrl = pathToFileURL(path.join(ROOT_DIR, 'core', 'floating-hud.mjs')).href;
  const childCode = `
    import { runFloatingHudDemo } from ${JSON.stringify(hudModuleUrl)};
    process.on('uncaughtException', (err) => {
      console.error('UNCAUGHT:', err && err.message ? err.message : String(err));
      process.exit(42);
    });
    runFloatingHudDemo({ stepIntervalMs: 50, lang: 'en' });
    // Break TUNNEL_CACHE_DIR before step 2 fires so setExplicitTaskProgress throws synchronously in setTimeout
    process.env.TUNNEL_CACHE_DIR = ${JSON.stringify(blockerFile)};
    setTimeout(() => {
      console.log('DEMO_SURVIVED');
      process.exit(0);
    }, 260);
  `;

  const res = spawnSync(process.execPath, ['--input-type=module', '-e', childCode], {
    env: {
      ...process.env,
      TUNNEL_CACHE_DIR: initialCache,
      TUNNEL_TEST_ISOLATE_INSTALLED: '1',
    },
    encoding: 'utf8',
    timeout: 10_000,
    windowsHide: true,
  });

  assert.equal(
    res.status,
    0,
    `Host process must survive demo timer I/O errors (status=${res.status}, stderr=${res.stderr})`
  );
  assert.match(res.stdout, /DEMO_SURVIVED/);
});
