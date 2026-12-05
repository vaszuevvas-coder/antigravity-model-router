import './helpers/router-test-env.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { EventEmitter } from 'node:events';
import { execFileSync } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { makeTempDir, ROOT_DIR } from './helpers/router-test-env.mjs';
import {
  ensureTunnelCacheDir,
  resolveTunnelCacheDir,
  resolveTunnelTempDir,
} from '../core/cache-dir.mjs';
import {
  defaultGpuTelemetry,
  getGpuTelemetry,
  gpuRuntime,
  parseStrictBackgroundJson,
  probeNvidiaGpu,
  recordGpuTelemetryPatch,
  stopGpuLiveStream,
  stripReasoningTags,
  touchGpuLiveStream,
  _resetGpuLiveStreamForTest,
} from '../core/gpu/gpu-shared-state.mjs';
import {
  detectOsLocale,
  normalizeLang,
  resolveStateLanguage,
} from '../core/i18n.mjs';

test('AUD-069: Windows bare drive-letter paths resolve to drive root instead of process.cwd()', () => {
  const prevCache = process.env.TUNNEL_CACHE_DIR;
  const prevTemp = process.env.TUNNEL_TEMP_DIR;
  try {
    if (process.platform === 'win32') {
      process.env.TUNNEL_CACHE_DIR = 'C:';
      assert.equal(resolveTunnelCacheDir(), 'C:\\');

      delete process.env.TUNNEL_CACHE_DIR;
      assert.equal(resolveTunnelCacheDir('C:'), 'C:\\.cache');

      assert.equal(ensureTunnelCacheDir('C:'), 'C:\\');

      process.env.TUNNEL_TEMP_DIR = 'C:';
      assert.equal(resolveTunnelTempDir(), 'C:\\');
    } else {
      // On non-Windows hosts, verify explicit platform='win32' normalization via resolveTunnelTempDir options
      const seen = [];
      const res = resolveTunnelTempDir({
        platform: 'win32',
        override: 'C:',
        lstatSync: (p) => {
          seen.push(p);
          return { isSymbolicLink: () => false, isDirectory: () => true };
        },
        mkdirSync: () => {},
        chmodSync: () => {},
      });
      assert.ok(seen.length >= 1 && res.endsWith('C:\\'));
    }
  } finally {
    if (prevCache === undefined) delete process.env.TUNNEL_CACHE_DIR;
    else process.env.TUNNEL_CACHE_DIR = prevCache;
    if (prevTemp === undefined) delete process.env.TUNNEL_TEMP_DIR;
    else process.env.TUNNEL_TEMP_DIR = prevTemp;
  }
});

test('AUD-068: resolveTunnelTempDir enforces POSIX mode 0o700, symlink check, and UID fallback', () => {
  const fakeTmp = '/tmp';
  const mkdirCalls = [];
  const chmodCalls = [];
  const stateMap = new Map();

  // 1) Fresh POSIX directory creation uses mode 0o700
  const freshDir = resolveTunnelTempDir({
    platform: 'linux',
    tmpdir: fakeTmp,
    override: '',
    getuid: () => 1000,
    lstatSync: (p) => {
      const entry = stateMap.get(p);
      if (!entry) {
        const err = new Error('ENOENT');
        err.code = 'ENOENT';
        throw err;
      }
      return entry;
    },
    mkdirSync: (p, opts) => {
      mkdirCalls.push({ p, opts });
      stateMap.set(p, {
        isSymbolicLink: () => false,
        isDirectory: () => true,
        uid: 1000,
        mode: opts?.mode ?? 0o700,
      });
    },
    chmodSync: (p, mode) => chmodCalls.push({ p, mode }),
  });
  assert.equal(freshDir, path.join(fakeTmp, 'antigravity-model-router'));
  assert.equal(mkdirCalls.length, 1);
  assert.equal(mkdirCalls[0].opts?.mode, 0o700);
  assert.equal(chmodCalls.length, 0);

  // 2) Pre-existing symlink at shared default path falls back to UID-scoped directory
  const symlinkState = new Map();
  const sharedPath = path.join(fakeTmp, 'antigravity-model-router');
  symlinkState.set(sharedPath, {
    isSymbolicLink: () => true,
    isDirectory: () => false,
    uid: 2000,
    mode: 0o777,
  });
  const fallbackOnSymlink = resolveTunnelTempDir({
    platform: 'linux',
    tmpdir: fakeTmp,
    override: '',
    getuid: () => 1000,
    lstatSync: (p) => {
      const entry = symlinkState.get(p);
      if (!entry) {
        const err = new Error('ENOENT');
        err.code = 'ENOENT';
        throw err;
      }
      return entry;
    },
    mkdirSync: (p, opts) => {
      symlinkState.set(p, {
        isSymbolicLink: () => false,
        isDirectory: () => true,
        uid: 1000,
        mode: opts?.mode ?? 0o700,
      });
    },
    chmodSync: () => {},
  });
  assert.equal(fallbackOnSymlink, path.join(fakeTmp, 'antigravity-model-router-1000'));

  // 3) Pre-existing directory owned by another UID falls back to UID-scoped directory
  const foreignState = new Map();
  foreignState.set(sharedPath, {
    isSymbolicLink: () => false,
    isDirectory: () => true,
    uid: 999,
    mode: 0o755,
  });
  const fallbackOnForeignUid = resolveTunnelTempDir({
    platform: 'linux',
    tmpdir: fakeTmp,
    override: '',
    getuid: () => 1000,
    lstatSync: (p) => {
      const entry = foreignState.get(p);
      if (!entry) {
        const err = new Error('ENOENT');
        err.code = 'ENOENT';
        throw err;
      }
      return entry;
    },
    mkdirSync: (p, opts) => {
      foreignState.set(p, {
        isSymbolicLink: () => false,
        isDirectory: () => true,
        uid: 1000,
        mode: opts?.mode ?? 0o700,
      });
    },
    chmodSync: () => {},
  });
  assert.equal(fallbackOnForeignUid, path.join(fakeTmp, 'antigravity-model-router-1000'));

  // 4) Explicit TUNNEL_TEMP_DIR override pointing to a symlink throws instead of silently accepting
  assert.throws(
    () => resolveTunnelTempDir({
      platform: 'linux',
      tmpdir: fakeTmp,
      override: '/tmp/hijacked-override',
      getuid: () => 1000,
      lstatSync: () => ({
        isSymbolicLink: () => true,
        isDirectory: () => false,
        uid: 1000,
        mode: 0o777,
      }),
      mkdirSync: () => {},
      chmodSync: () => {},
    }),
    /Refusing to use unsafe TUNNEL_TEMP_DIR/
  );
});

test('AUD-093: probeNvidiaGpu does not poison global cache on custom execFn, forwards execFn to probeAnyGpu, and caches non-NVIDIA for 60s', () => {
  const prevCache = gpuRuntime.nvidiaProbeCache;
  try {
    const sentinel = {
      available: true,
      vendor: 'nvidia',
      isDiscrete: true,
      backendHint: 'cuda',
      vramReliable: true,
      name: 'Sentinel GPU',
      totalMb: 16384,
      usedMb: 1024,
      freeMb: 15360,
      tempC: 45,
      utilPct: 12,
    };
    gpuRuntime.nvidiaProbeCache = { ts: Date.now(), data: sentinel };

    // 1) Custom execFn returning NVIDIA CSV must not poison global cache
    const customHit = probeNvidiaGpu(true, () => 'Mocked RTX 5090, 32768, 512, 32256, 40, 1\n');
    assert.equal(customHit.name, 'Mocked RTX 5090');
    assert.equal(gpuRuntime.nvidiaProbeCache.data.name, 'Sentinel GPU');

    // 2) Custom execFn failing on nvidia-smi must forward execFn to probeAnyGpu (no real shell) and not poison cache
    const invokedCommands = [];
    const customMiss = probeNvidiaGpu(true, (cmd) => {
      invokedCommands.push(cmd);
      throw new Error('ENOENT mocked');
    });
    assert.ok(invokedCommands.includes('nvidia-smi'));
    const isAppleSilicon = process.platform === 'darwin' && process.arch === 'arm64';
    if (isAppleSilicon) {
      assert.equal(customMiss.vendor, 'apple');
      assert.equal(customMiss.available, true);
    } else {
      assert.equal(customMiss.vendor, 'none');
      assert.equal(customMiss.available, false);
    }
    assert.equal(gpuRuntime.nvidiaProbeCache.data.name, 'Sentinel GPU');

    // 3) Cached non-NVIDIA probe remains fresh beyond 2s (up to 60s) without re-spawning nvidia-smi
    const nonNvidia = {
      available: false,
      vendor: 'none',
      isDiscrete: false,
      backendHint: 'cpu',
      vramReliable: false,
      name: 'CPU Only',
      totalMb: 0,
      usedMb: 0,
      freeMb: 0,
      tempC: 0,
      utilPct: 0,
    };
    gpuRuntime.nvidiaProbeCache = { ts: Date.now() - 10_000, data: nonNvidia };
    const cachedRes = probeNvidiaGpu(false);
    assert.equal(cachedRes, nonNvidia);
  } finally {
    gpuRuntime.nvidiaProbeCache = prevCache;
  }
});

test('AUD-092: stale child exit/error in gpuLiveStream does not trigger 15s cooldown on newer stream', () => {
  _resetGpuLiveStreamForTest();
  const prevCache = gpuRuntime.nvidiaProbeCache;
  try {
    const child1 = new EventEmitter();
    child1.stdout = new EventEmitter();
    child1.kill = () => {};
    // Preserve error/exit listeners across stopGpuLiveStream to simulate deferred async event delivery from old child
    const savedExitListeners = [];
    const savedErrorListeners = [];
    const origOn = child1.on.bind(child1);
    child1.on = (ev, fn) => {
      if (ev === 'exit') savedExitListeners.push(fn);
      if (ev === 'error') savedErrorListeners.push(fn);
      return origOn(ev, fn);
    };

    touchGpuLiveStream(4500, 250, { spawnFn: () => child1 });
    stopGpuLiveStream();

    let spawnCalls = 0;
    const child2 = new EventEmitter();
    child2.stdout = new EventEmitter();
    child2.kill = () => {};

    touchGpuLiveStream(4500, 250, {
      spawnFn: () => {
        spawnCalls += 1;
        return child2;
      },
    });
    assert.equal(spawnCalls, 1);

    // Fire stale child1 handlers while child2 is active
    for (const fn of savedErrorListeners) fn(new Error('late stale error'));
    for (const fn of savedExitListeners) fn(1);

    // Stopping child2 and immediately starting child3 must succeed (no bogus 15s cooldown!)
    stopGpuLiveStream();
    const child3 = new EventEmitter();
    child3.stdout = new EventEmitter();
    child3.kill = () => {};
    touchGpuLiveStream(4500, 250, {
      spawnFn: () => {
        spawnCalls += 1;
        return child3;
      },
    });
    assert.equal(spawnCalls, 2, 'Stale child1 failure must not set cooldown blocking child3');
  } finally {
    stopGpuLiveStream();
    _resetGpuLiveStreamForTest();
    gpuRuntime.nvidiaProbeCache = prevCache;
  }
});

test('AUD-094: recordGpuTelemetryPatch normalizes non-object/partial JSON and uses defaultGpuTelemetry without recursion', () => {
  const prevCacheDir = process.env.TUNNEL_CACHE_DIR;
  const tmpCache = makeTempDir('amr-gpu-tel-');
  try {
    process.env.TUNNEL_CACHE_DIR = tmpCache;
    const telPath = path.join(tmpCache, 'gpu-telemetry.json');

    // 1) Valid non-object JSON (array) must be normalized to defaultGpuTelemetry before mutator runs
    fs.writeFileSync(telPath, '[]', 'utf8');
    recordGpuTelemetryPatch((cur) => {
      assert.equal(Array.isArray(cur), false);
      assert.equal(cur.distillCalls, 0);
      assert.equal(cur.savedTokensEstimate, 0);
      return { ...cur, distillCalls: cur.distillCalls + 3, savedTokensEstimate: 420 };
    });
    const saved = JSON.parse(fs.readFileSync(telPath, 'utf8'));
    assert.equal(Array.isArray(saved), false);
    assert.equal(saved.distillCalls, 3);
    assert.equal(saved.savedTokensEstimate, 420);
    assert.equal(saved.semanticSearches, 0);

    // 2) Partial/legacy JSON missing newly added fields gets filled with defaults
    fs.writeFileSync(telPath, JSON.stringify({ distillCalls: 7 }), 'utf8');
    recordGpuTelemetryPatch((cur) => ({ ...cur, distillCacheHits: cur.distillCacheHits + 2 }));
    const merged = JSON.parse(fs.readFileSync(telPath, 'utf8'));
    assert.equal(merged.distillCalls, 7);
    assert.equal(merged.distillCacheHits, 2);
    for (const key of Object.keys(defaultGpuTelemetry())) {
      assert.ok(Object.hasOwn(merged, key), `Missing default telemetry key: ${key}`);
    }

    // 3) getGpuTelemetry also handles array JSON cleanly
    fs.writeFileSync(telPath, '[1, 2, 3]', 'utf8');
    const readBack = getGpuTelemetry();
    assert.equal(Array.isArray(readBack), false);
    assert.equal(readBack.distillCalls, 0);
  } finally {
    if (prevCacheDir === undefined) delete process.env.TUNNEL_CACHE_DIR;
    else process.env.TUNNEL_CACHE_DIR = prevCacheDir;
  }
});

test('AUD-095: stripReasoningTags strips Gemma 4 <|channel>thought blocks and parseStrictBackgroundJson rejects arrays', () => {
  const gemmaRaw = '<|channel>thought\nLet me consider {"draft": true} before answering.\n<channel|>{"verdict":"ok","score":9}';
  assert.equal(stripReasoningTags(gemmaRaw), '{"verdict":"ok","score":9}');
  assert.deepEqual(parseStrictBackgroundJson(gemmaRaw), { verdict: 'ok', score: 9 });

  // Truncated unclosed Gemma 4 thought block
  assert.equal(stripReasoningTags('Prefix <|channel>thought\nstill thinking...'), 'Prefix');

  // Arrays and primitives must be rejected by parseStrictBackgroundJson
  assert.equal(parseStrictBackgroundJson('[1, 2, 3]'), null);
  assert.equal(parseStrictBackgroundJson('[{"verdict":"ok"}]'), null);
  assert.equal(parseStrictBackgroundJson('"just a string"'), null);
  assert.equal(parseStrictBackgroundJson('42'), null);
});

test('AUD-070 & AUD-071: detectOsLocale uses last-flag-wins, case-insensitive --lang, and strict tag boundaries', () => {
  // Last-flag-wins when launcher prepends --lang=en and user appends --lang=ru
  assert.equal(detectOsLocale({}, ['node', 'cli.mjs', '--lang=en', '--lang=ru']), 'ru');
  assert.equal(detectOsLocale({}, ['node', 'cli.mjs', '--lang=ru', '--lang', 'en']), 'en');

  // Case-insensitive --LANG with space-separated value
  assert.equal(detectOsLocale({}, ['node', 'cli.mjs', '--LANG', 'ru']), 'ru');
  assert.equal(detectOsLocale({}, ['node', 'cli.mjs', '--Lang', 'en-US']), 'en');

  // Flag token after bare --lang is not consumed as value
  assert.equal(detectOsLocale({}, ['node', 'cli.mjs', '--lang', '--lang=ru']), 'ru');

  // Non-Russian ISO 639-2/3 locales starting with 'ru' must NOT misclassify as 'ru'
  assert.equal(detectOsLocale({ LANG: 'rum_RO.UTF-8' }, []), 'en');
  assert.equal(detectOsLocale({ LANG: 'rue_SK.UTF-8' }, []), 'en');
  assert.equal(detectOsLocale({ LANG: 'rup_MK.UTF-8' }, []), 'en');
  assert.equal(detectOsLocale({ LANG: 'run_BI.UTF-8' }, []), 'en');
  assert.equal(detectOsLocale({ LANG: 'ru_RU.UTF-8' }, []), 'ru');
  assert.equal(detectOsLocale({ LC_ALL: 'C', LANG: 'ru.UTF-8' }, []), 'ru');

  // Consistency between normalizeLang and detectOsLocale on non-BCP47 words like 'russian'
  assert.equal(normalizeLang('russian', 'en'), 'en');
  assert.equal(detectOsLocale({ TUNNEL_LANG: 'russian', LANG: 'en_US.UTF-8' }, []), 'en');
  assert.equal(detectOsLocale({ TUNNEL_LANG: 'ru-RU' }, []), 'ru');
  assert.equal(normalizeLang('ru_RU.UTF-8', 'en'), 'ru');
  assert.equal(normalizeLang('rum_RO.UTF-8', 'en'), 'en');
});

test('AUD-072: resolveStateLanguage accepts BCP-47 regional tags consistent with normalizeLang', () => {
  assert.equal(resolveStateLanguage({ uiLanguage: 'en-US' }, 'ru'), 'en');
  assert.equal(resolveStateLanguage({ uiLanguage: 'en_GB' }, 'ru'), 'en');
  assert.equal(resolveStateLanguage({ uiLanguage: 'ru-RU' }, 'en'), 'ru');
  assert.equal(resolveStateLanguage({ uiLanguage: 'ru_BY.UTF-8' }, 'en'), 'ru');
  assert.equal(resolveStateLanguage({ uiLanguage: '' }, 'ru'), 'ru');
  assert.equal(resolveStateLanguage({ uiLanguage: 'auto' }, 'en-US'), 'en');
  assert.equal(resolveStateLanguage(null), 'ru');
});

test('AUD-073: readActiveUiLanguage ignores blank or unrecognized installed uiLanguage and preserves valid local uiLanguage', () => {
  const sandboxRoot = makeTempDir('amr-i18n-installed-');
  const pluginDir = path.join(sandboxRoot, 'plugin');
  const fakeHome = path.join(sandboxRoot, 'home');
  const installedDir = path.join(fakeHome, '.gemini', 'config', 'plugins', 'antigravity-model-router');

  fs.mkdirSync(path.join(pluginDir, 'core'), { recursive: true });
  fs.mkdirSync(installedDir, { recursive: true });
  fs.copyFileSync(path.join(ROOT_DIR, 'core', 'i18n.mjs'), path.join(pluginDir, 'core', 'i18n.mjs'));
  fs.copyFileSync(path.join(ROOT_DIR, 'core', 'safe-json.mjs'), path.join(pluginDir, 'core', 'safe-json.mjs'));

  // Local unprofiled router-state.json has valid uiLanguage: 'ru'
  fs.writeFileSync(
    path.join(pluginDir, 'router-state.json'),
    JSON.stringify({ uiLanguage: 'ru', onboardingCompleted: false, hardwareProfiled: false }),
    'utf8'
  );

  const i18nUrl = pathToFileURL(path.join(pluginDir, 'core', 'i18n.mjs')).href;
  const runProbe = (installedUiLanguage) => {
    fs.writeFileSync(
      path.join(installedDir, 'router-state.json'),
      JSON.stringify({ uiLanguage: installedUiLanguage }),
      'utf8'
    );
    const childEnv = {
      ...process.env,
      HOME: fakeHome,
      USERPROFILE: fakeHome,
      TUNNEL_TEST_ISOLATE_INSTALLED: '0',
    };
    delete childEnv.TUNNEL_TEST_STATE_PATH;
    return execFileSync(
      process.execPath,
      ['--input-type=module', '-e', `import { readActiveUiLanguage } from ${JSON.stringify(i18nUrl)}; process.stdout.write(readActiveUiLanguage());`],
      { encoding: 'utf8', env: childEnv, windowsHide: true }
    ).trim();
  };

  assert.equal(runProbe(''), 'ru', 'Blank installed uiLanguage must not shadow valid local ru');
  assert.equal(runProbe('auto'), 'ru', 'Unrecognized installed uiLanguage must not shadow valid local ru');
  assert.equal(runProbe('en-US'), 'en', 'Valid installed BCP-47 tag en-US must take precedence');
});
