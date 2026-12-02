import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { makeTempDir, registerSuiteLifecycle } from './helpers/router-test-env.mjs';
import { BackgroundSentinel } from '../core/background-sentinel.mjs';

registerSuiteLifecycle(test);

// =============================================================================
// AUD-414: runShadowGuardPass ESM budget & syntaxSha1Cache isolation on non-JS
// =============================================================================
test('AUD-414: non-JS files do not consume coldEsmSubprocChecks budget or thrash syntaxSha1Cache', async () => {
  const tmpCache = makeTempDir('w11-414-cache-');
  const tmpWs = makeTempDir('w11-414-ws-');
  const sentinel = new BackgroundSentinel({ cacheDir: tmpCache });

  const filesMap = new Map();
  // Seed 60 non-JS files (.ts/.tsx/.py/.md) containing import/export/await BEFORE .mjs/.js files
  for (let i = 0; i < 60; i++) {
    const ext = i % 4 === 0 ? '.ts' : (i % 4 === 1 ? '.tsx' : (i % 4 === 2 ? '.py' : '.md'));
    const rel = `nonjs/mod-${i}${ext}`;
    const text = ext === '.py'
      ? `import os\nasync def fn_${i}():\n    return await task_${i}()\n`
      : ext === '.md'
        ? `# Doc ${i}\nExample: import x from './y'; export const a = await run();\n`
        : `import { helper } from './mod-${Math.max(0, i - 1)}';\nexport async function run${i}(x: number): Promise<number> { return await Promise.resolve(x + ${i}); }\n`;
    const abs = path.join(tmpWs, rel);
    fs.mkdirSync(path.dirname(abs), { recursive: true });
    fs.writeFileSync(abs, text, 'utf8');
    filesMap.set(rel, { ext, text });
  }

  // Add one .ts file with a genuinely broken relative import (must still be detected)
  const brokenImportTs = 'import { missing } from "./does-not-exist.ts";\nexport const v = missing;\n';
  fs.writeFileSync(path.join(tmpWs, 'nonjs/broken-import.ts'), brokenImportTs, 'utf8');
  filesMap.set('nonjs/broken-import.ts', { ext: '.ts', text: brokenImportTs });

  // Place non-dirty broken .mjs and ESM .js files AFTER the 60 non-JS files
  const brokenMjs = 'export const brokenMjs = ;\n';
  const brokenEsmJs = 'import x from "./ok.mjs";\nexport const brokenJs = ;\n';
  const okMjs = 'export const ok = 1;\n';
  fs.writeFileSync(path.join(tmpWs, 'src-ok.mjs'), okMjs, 'utf8');
  fs.writeFileSync(path.join(tmpWs, 'src-broken.mjs'), brokenMjs, 'utf8');
  fs.writeFileSync(path.join(tmpWs, 'src-broken.js'), brokenEsmJs, 'utf8');
  filesMap.set('src-ok.mjs', { ext: '.mjs', text: okMjs });
  filesMap.set('src-broken.mjs', { ext: '.mjs', text: brokenMjs });
  filesMap.set('src-broken.js', { ext: '.js', text: brokenEsmJs });

  const mockRam = { getOrCreateWorkspace: () => ({ files: filesMap, reverseDeps: new Map() }) };
  const res = await sentinel.runShadowGuardPass(tmpWs, mockRam);

  const syntaxIssues = res.issues.filter((iss) => iss.type === 'syntax_error');
  const syntaxFiles = new Set(syntaxIssues.map((iss) => iss.file));
  assert.equal(syntaxFiles.has('src-broken.mjs'), true, 'broken .mjs after 60 non-JS files must be syntax-checked');
  assert.equal(syntaxFiles.has('src-broken.js'), true, 'broken ESM .js after 60 non-JS files must be syntax-checked');

  const brokenImports = res.issues.filter((iss) => iss.type === 'broken_import' && iss.file === 'nonjs/broken-import.ts');
  assert.equal(brokenImports.length, 1, 'broken relative import in .ts must still be reported');

  // Cache must only hold the 3 JS/MJS files, NOT the 61 non-JS files
  assert.equal(
    sentinel.syntaxSha1Cache.size,
    3,
    `syntaxSha1Cache must not store non-JS files (got ${sentinel.syntaxSha1Cache.size})`
  );
});

test('AUD-414: _checkSyntaxCached short-circuits unsupported extensions without evicting cached JS entries', () => {
  const tmpCache = makeTempDir('w11-414-direct-');
  const sentinel = new BackgroundSentinel({ cacheDir: tmpCache });

  const jsCode = 'export const stable = 42;\n';
  const initial = sentinel._checkSyntaxCached('core/stable.mjs', '.mjs', jsCode);
  assert.equal(initial.valid, true);
  assert.equal(sentinel.syntaxSha1Cache.size, 1);

  // Feed 300 distinct non-JS files (>256 cache limit)
  for (let i = 0; i < 300; i++) {
    const ext = i % 3 === 0 ? '.ts' : (i % 3 === 1 ? '.py' : '.md');
    const r = sentinel._checkSyntaxCached(`docs/file-${i}${ext}`, ext, `import x${i}\nexport const v = ${i}\n`);
    assert.equal(r.valid, true);
    assert.equal(r.error, '');
  }

  assert.equal(sentinel.syntaxSha1Cache.size, 1, 'non-JS calls must not add entries or evict real JS entries');

  // Confirm cached .mjs entry is still a warm hit without spawning node --check
  let spawned = false;
  sentinel._execFileSync = () => {
    spawned = true;
    return '';
  };
  const second = sentinel._checkSyntaxCached('core/stable.mjs', '.mjs', jsCode);
  assert.equal(second.valid, true);
  assert.equal(spawned, false, 'cached .mjs entry must remain in syntaxSha1Cache');
});

// =============================================================================
// AUD-415: GPU backoff, accurate ok:false on total card failure & per-file cooldown
// =============================================================================
test('AUD-415: runIdleSymbolCardsPass returns ok:false, breaks early on infra failure, and applies exponential backoff', async () => {
  const tmpCache = makeTempDir('w11-415-cards-cache-');
  const tmpWs = makeTempDir('w11-415-cards-ws-');
  fs.writeFileSync(path.join(tmpWs, 'a.mjs'), 'export function alpha() { return 1; }\n', 'utf8');
  fs.writeFileSync(path.join(tmpWs, 'b.mjs'), 'export function beta() { return 2; }\n', 'utf8');

  const sentinel = new BackgroundSentinel({
    cacheDir: tmpCache,
    stateOverride: { sentinelEnabled: true, sentinelSymbolCards: true, gpuEnabled: true },
  });
  const wsState = sentinel._getOrCreateWsState(tmpWs);

  // 1) Infra failure ('Ollama not reachable') -> ok: false, breaks after 1st file, sets backoff, no empty cards file
  let httpCalls = 0;
  const fail1 = await sentinel.runIdleSymbolCardsPass(tmpWs, null, {
    maxFiles: 2,
    httpJsonFn: async () => {
      httpCalls += 1;
      return { ok: false, error: 'Ollama not reachable (ECONNREFUSED)' };
    },
  });

  assert.equal(fail1.ok, false, 'total batch failure must return ok: false');
  assert.equal(fail1.indexedNow, 0);
  assert.equal(fail1.failedCount, 1);
  assert.match(String(fail1.error || ''), /not reachable/i);
  assert.equal(httpCalls, 1, 'infra failure must break batch early instead of timing out on every file');
  assert.equal(wsState.symbolCardsDirty, true);
  assert.equal(wsState.gpuConsecutiveFailures, 1);
  const backoff1 = wsState.gpuBackoffUntilTs - Date.now();
  assert.ok(backoff1 >= 25_000 && backoff1 <= 35_000, `expected ~30s initial backoff, got ${backoff1}ms`);

  const cardsDir = path.join(tmpCache, 'symbol-cards');
  const persistedFiles = fs.existsSync(cardsDir) ? fs.readdirSync(cardsDir) : [];
  assert.equal(persistedFiles.length, 0, 'failed first pass must not persist an empty symbol-cards JSON file');

  // 2) Second consecutive failure -> exponential backoff (~60s)
  const fail2 = await sentinel.runIdleSymbolCardsPass(tmpWs, null, {
    maxFiles: 2,
    httpJsonFn: async () => ({ ok: false, error: 'Ollama not reachable' }),
  });
  assert.equal(fail2.ok, false);
  assert.equal(wsState.gpuConsecutiveFailures, 2);
  const backoff2 = wsState.gpuBackoffUntilTs - Date.now();
  assert.ok(backoff2 >= 55_000 && backoff2 <= 65_000, `expected ~60s 2nd backoff, got ${backoff2}ms`);

  // 3) skippedGpuDisabled inside card generation -> ok: false, skippedGpuDisabled: true, >=60s backoff
  wsState.gpuBackoffUntilTs = 0;
  wsState.gpuConsecutiveFailures = 0;
  const disabledRes = await sentinel.runIdleSymbolCardsPass(tmpWs, null, {
    force: true,
    maxFiles: 2,
    cfgOverride: { gpuEnabled: false },
    httpJsonFn: async () => ({ ok: true, data: {} }),
  });
  assert.equal(disabledRes.ok, false);
  assert.equal(disabledRes.skippedGpuDisabled, true);
  assert.ok(wsState.gpuBackoffUntilTs - Date.now() >= 55_000, 'skippedGpuDisabled must set >=60s backoff');

  // 4) Subsequent healthy pass resets gpuConsecutiveFailures and gpuBackoffUntilTs
  const okRes = await sentinel.runIdleSymbolCardsPass(tmpWs, null, {
    maxFiles: 2,
    httpJsonFn: async () => ({
      ok: true,
      data: {
        message: {
          content: JSON.stringify({
            purposeRu: 'Тестовый модуль.',
            purposeEn: 'Test module.',
            keyContracts: 'alpha, beta',
          }),
        },
      },
    }),
  });
  assert.equal(okRes.ok, true);
  assert.equal(okRes.indexedNow, 2);
  assert.equal(wsState.gpuConsecutiveFailures, 0);
  assert.equal(wsState.gpuBackoffUntilTs, 0);
  assert.equal(wsState.symbolCardsDirty, false);
});

test('AUD-415: per-file cooldown skips repeated Invalid Symbol Card JSON files until edited', async () => {
  const tmpCache = makeTempDir('w11-415-cooldown-cache-');
  const tmpWs = makeTempDir('w11-415-cooldown-ws-');
  const badFile = path.join(tmpWs, 'a-bad.mjs');
  const goodFile = path.join(tmpWs, 'b-good.mjs');
  fs.writeFileSync(badFile, 'export function badCard() { return 1; }\n', 'utf8');
  fs.writeFileSync(goodFile, 'export function goodCard() { return 2; }\n', 'utf8');

  const sentinel = new BackgroundSentinel({
    cacheDir: tmpCache,
    stateOverride: { sentinelEnabled: true, sentinelSymbolCards: true, gpuEnabled: true },
  });
  const wsState = sentinel._getOrCreateWsState(tmpWs);

  const seenFiles = [];
  const mockHttp = async (_method, _path, body) => {
    const content = String(body?.messages?.[1]?.content || '');
    const m = /FILE:\s*([^\s\n]+)/.exec(content);
    const rel = m ? m[1] : '';
    seenFiles.push(rel);
    if (rel === 'a-bad.mjs') {
      return { ok: true, data: { message: { content: 'NOT VALID JSON {{{' } } };
    }
    return {
      ok: true,
      data: {
        message: {
          content: JSON.stringify({
            purposeRu: 'Хороший модуль.',
            purposeEn: 'Good module.',
            keyContracts: 'goodCard',
          }),
        },
      },
    };
  };

  // Pass 1: a-bad.mjs fails invalid JSON (cooldown recorded), b-good.mjs still succeeds
  const pass1 = await sentinel.runIdleSymbolCardsPass(tmpWs, null, { maxFiles: 2, httpJsonFn: mockHttp });
  assert.equal(pass1.ok, true, 'partial batch with >=1 indexed card remains ok: true');
  assert.equal(pass1.indexedNow, 1);
  assert.equal(pass1.failedCount, 1);
  assert.equal(wsState.symbolCardFailCooldowns.has('a-bad.mjs'), true);
  assert.equal(wsState.symbolCardsDirty, true);

  // Pass 2: a-bad.mjs is in cooldown -> skipped with 0 GPU calls and symbolCardsCooldownUntilTs set
  seenFiles.length = 0;
  const pass2 = await sentinel.runIdleSymbolCardsPass(tmpWs, null, { maxFiles: 2, httpJsonFn: mockHttp });
  assert.equal(pass2.skipped, true);
  assert.equal(pass2.reason, 'cooldown');
  assert.equal(pass2.deferredFiles, 1);
  assert.equal(seenFiles.length, 0, 'cooling-down file must not be re-sent to Ollama');
  assert.ok(wsState.symbolCardsCooldownUntilTs > Date.now());

  // Pass 3: once a-bad.mjs content changes (new SHA-256), cooldown clears automatically and indexing succeeds
  fs.writeFileSync(badFile, 'export function badCardFixed() { return 42; }\n', 'utf8');
  const pass3 = await sentinel.runIdleSymbolCardsPass(tmpWs, null, {
    maxFiles: 2,
    httpJsonFn: async () => ({
      ok: true,
      data: {
        message: {
          content: JSON.stringify({
            purposeRu: 'Исправленный модуль.',
            purposeEn: 'Fixed module.',
            keyContracts: 'badCardFixed',
          }),
        },
      },
    }),
  });
  assert.equal(pass3.ok, true);
  assert.equal(pass3.indexedNow, 1);
  assert.equal(wsState.symbolCardFailCooldowns.has('a-bad.mjs'), false);
  assert.equal(wsState.symbolCardsDirty, false);
});

test('AUD-415: runIdleLocalBugBotPass and startDaemonLoop back off on non-throttled GPU failures', async () => {
  const tmpCache = makeTempDir('w11-415-daemon-cache-');
  const tmpWs = makeTempDir('w11-415-daemon-ws-');
  fs.writeFileSync(path.join(tmpWs, 'mod.mjs'), 'export const x = 1;\n', 'utf8');

  const sentinel = new BackgroundSentinel({
    cacheDir: tmpCache,
    stateOverride: {
      sentinelEnabled: true,
      sentinelLocalBugBot: true,
      sentinelSymbolCards: true,
      sentinelShadowGuard: false,
      sentinelSpeculativeWarm: false,
      sentinelSleepConsolidator: false,
      sentinelShadowTests: false,
      gpuEnabled: true,
      gpuSemanticSearch: false,
    },
  });
  const wsState = sentinel._getOrCreateWsState(tmpWs);

  try {
    // 1) BugBot non-throttled error sets exponential backoff
    const bbFail1 = await sentinel.runIdleLocalBugBotPass(tmpWs, null, {
      diffTextOverride: 'diff --git a/mod.mjs b/mod.mjs\n--- a/mod.mjs\n+++ b/mod.mjs\n@@ -1 +1 @@\n-export const x = 1;\n+export const x = 2;\n',
      httpJsonFn: async () => ({ ok: false, error: 'Ollama not reachable' }),
    });
    assert.equal(bbFail1.ok, false);
    assert.equal(wsState.gpuConsecutiveFailures, 1);
    assert.ok(wsState.gpuBackoffUntilTs - Date.now() >= 25_000, 'BugBot general failure must set gpuBackoffUntilTs');

    const bbFail2 = await sentinel.runIdleLocalBugBotPass(tmpWs, null, {
      diffTextOverride: 'diff --git a/mod.mjs b/mod.mjs\n--- a/mod.mjs\n+++ b/mod.mjs\n@@ -1 +1 @@\n-export const x = 1;\n+export const x = 2;\n',
      httpJsonFn: async () => ({ ok: false, error: 'Ollama timeout' }),
    });
    assert.equal(bbFail2.ok, false);
    assert.equal(wsState.gpuConsecutiveFailures, 2);
    assert.ok(wsState.gpuBackoffUntilTs - Date.now() >= 55_000, 'Consecutive BugBot failures must escalate backoff');

    // 2) startDaemonLoop must NOT spin every tick when GPU passes fail with non-throttled errors
    wsState.gpuBackoffUntilTs = 0;
    wsState.gpuConsecutiveFailures = 0;
    wsState.symbolCardsDirty = true;
    wsState.bugBotDirty = true;
    sentinel.lastActivityTs = Date.now() - 30_000;

    let cardTickCalls = 0;
    let bugBotTickCalls = 0;
    sentinel.runIdleSymbolCardsPass = async () => {
      cardTickCalls += 1;
      return { ok: false, aborted: false, indexedNow: 0, error: 'Ollama not reachable' };
    };
    sentinel.runIdleLocalBugBotPass = async () => {
      bugBotTickCalls += 1;
      return { ok: false, aborted: false, findings: [], error: 'Ollama not reachable' };
    };

    sentinel.startDaemonLoop(null, { intervalMs: 500 });
    await new Promise((r) => setTimeout(r, 1250));
    sentinel.stopDaemonLoop({ preempt: false });

    assert.equal(cardTickCalls, 1, 'daemon loop must back off after 1st failing symbol cards pass instead of spinning');
    assert.equal(bugBotTickCalls, 0, 'BugBot in the same tick must also respect newly set gpuBackoffUntilTs');
    assert.ok(wsState.gpuBackoffUntilTs > Date.now(), 'daemon loop must populate gpuBackoffUntilTs on ok:false');
  } finally {
    sentinel.stopDaemonLoop({ preempt: false });
  }
});

test('AUD-415: Ollama deadline, startup, and transport errors break early without poisoning symbolCardFailCooldowns', async () => {
  const tmpCache = makeTempDir('w11-415-infra-cache-');
  const tmpWs = makeTempDir('w11-415-infra-ws-');
  fs.writeFileSync(path.join(tmpWs, 'a.mjs'), 'export const a = 1;\n', 'utf8');
  fs.writeFileSync(path.join(tmpWs, 'b.mjs'), 'export const b = 2;\n', 'utf8');
  fs.writeFileSync(path.join(tmpWs, 'c.mjs'), 'export const c = 3;\n', 'utf8');

  const sentinel = new BackgroundSentinel({
    cacheDir: tmpCache,
    stateOverride: { sentinelEnabled: true, sentinelSymbolCards: true, gpuEnabled: true },
  });
  const wsState = sentinel._getOrCreateWsState(tmpWs);

  const globalErrors = [
    'Ollama request deadline (9000ms)',
    'Ollama binary not found',
    'Ollama did not become ready within 4.2s',
    'Ollama response closed prematurely',
    'HTTP 500: model not found',
  ];

  for (const errMsg of globalErrors) {
    wsState.gpuBackoffUntilTs = 0;
    wsState.gpuConsecutiveFailures = 0;
    let calls = 0;
    const res = await sentinel.runIdleSymbolCardsPass(tmpWs, null, {
      maxFiles: 3,
      httpJsonFn: async () => {
        calls += 1;
        return { ok: false, error: errMsg };
      },
    });
    assert.equal(res.ok, false, `"${errMsg}" must return ok: false`);
    assert.equal(calls, 1, `"${errMsg}" must break early after 1st file`);
    assert.equal(
      wsState.symbolCardFailCooldowns.size,
      0,
      `"${errMsg}" must NOT poison symbolCardFailCooldowns on healthy files`
    );
    assert.ok(wsState.gpuBackoffUntilTs > Date.now(), `"${errMsg}" must set gpuBackoffUntilTs`);
  }

  // Mid-batch global failure: 1st file succeeds, 2nd hits deadline -> 3rd skipped, 2nd not poisoned, backoff set
  wsState.gpuBackoffUntilTs = 0;
  wsState.gpuConsecutiveFailures = 0;
  let midCalls = 0;
  const midRes = await sentinel.runIdleSymbolCardsPass(tmpWs, null, {
    maxFiles: 3,
    httpJsonFn: async () => {
      midCalls += 1;
      if (midCalls === 1) {
        return {
          ok: true,
          data: {
            message: {
              content: JSON.stringify({
                purposeRu: 'Модуль A.',
                purposeEn: 'Module A.',
                keyContracts: 'a',
              }),
            },
          },
        };
      }
      return { ok: false, error: 'Ollama request deadline (9000ms)' };
    },
  });
  assert.equal(midRes.ok, true);
  assert.equal(midRes.indexedNow, 1);
  assert.equal(midCalls, 2, 'mid-batch global deadline error must break before 3rd file');
  assert.equal(wsState.symbolCardFailCooldowns.size, 0, 'mid-batch deadline error must not poison 2nd file cooldown');
  assert.ok(wsState.gpuBackoffUntilTs > Date.now(), 'mid-batch global error must still apply gpuBackoffUntilTs');

  // After Ollama recovers, remaining healthy files (b.mjs, c.mjs) index immediately without cooldown suppression
  const recoverRes = await sentinel.runIdleSymbolCardsPass(tmpWs, null, {
    maxFiles: 3,
    httpJsonFn: async () => ({
      ok: true,
      data: {
        message: {
          content: JSON.stringify({
            purposeRu: 'Здоровый модуль.',
            purposeEn: 'Healthy module.',
            keyContracts: 'b, c',
          }),
        },
      },
    }),
  });
  assert.equal(recoverRes.ok, true);
  assert.equal(recoverRes.indexedNow, 2, 'healthy files must index immediately after Ollama recovers');
});

test('AUD-415: runIdleSleepConsolidatorPass early hard-skip branches escalate backoff and never shorten longer backoff', async () => {
  const tmpCache = makeTempDir('w11-415-sleep-cache-');
  const tmpWs = makeTempDir('w11-415-sleep-ws-');
  const sentinel = new BackgroundSentinel({
    cacheDir: tmpCache,
    stateOverride: { sentinelEnabled: true, sentinelSleepConsolidator: true, gpuEnabled: true },
  });
  const wsState = sentinel._getOrCreateWsState(tmpWs);

  // Use a non-ephemeral synthetic path for wsState key via a local workspace subfolder check?
  // Note: makeTempDir is under tmpdir, so pass a real non-ephemeral existing directory (process.cwd())
  // without mutating it, since early hard-skip returns before touching disk.
  const nonEphWs = path.resolve(process.cwd());
  const nonEphState = sentinel._getOrCreateWsState(nonEphWs);
  const now = Date.now();
  sentinel.lastActivityTs = now - 120_000;

  // 1) First throttled early skip -> 60s backoff
  const t1 = await sentinel.runIdleSleepConsolidatorPass(nonEphWs, null, {
    now,
    idleGpuMsOverride: 120_000,
    hwProbeFn: () => ({ available: true, utilPct: 50, tempC: 60 }),
  });
  assert.equal(t1.throttled, true);
  assert.equal(nonEphState.gpuConsecutiveFailures, 1);
  assert.equal(nonEphState.gpuBackoffUntilTs, now + 60_000);

  // 2) Second throttled early skip -> escalates to 120s (not overwritten back to flat 60s)
  const t2 = await sentinel.runIdleSleepConsolidatorPass(nonEphWs, null, {
    now,
    idleGpuMsOverride: 120_000,
    hwProbeFn: () => ({ available: true, utilPct: 50, tempC: 60 }),
  });
  assert.equal(t2.throttled, true);
  assert.equal(nonEphState.gpuConsecutiveFailures, 2);
  assert.equal(nonEphState.gpuBackoffUntilTs, now + 120_000);

  // 3) Pre-existing longer backoff (e.g. 10 min) must NOT be shortened by skippedGpuDisabled early skip
  const longUntil = now + 600_000;
  nonEphState.gpuBackoffUntilTs = longUntil;
  nonEphState.gpuConsecutiveFailures = 0;
  const gDisabled = await sentinel.runIdleSleepConsolidatorPass(nonEphWs, null, {
    now,
    idleGpuMsOverride: 120_000,
    cfgOverride: { gpuEnabled: false },
  });
  assert.equal(gDisabled.skippedGpuDisabled, true);
  assert.equal(nonEphState.gpuBackoffUntilTs, longUntil, 'early hard-skip must never shorten an existing longer backoff');
  assert.ok(wsState.wsKey.length > 0);
});
