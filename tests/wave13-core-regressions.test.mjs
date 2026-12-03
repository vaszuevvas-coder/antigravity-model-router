import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { pathToFileURL } from 'node:url';
import { makeTempDir, registerSuiteLifecycle } from './helpers/router-test-env.mjs';
import {
  appendDebugLog,
  buildDiagnosticBundle,
  clearDebugLog,
  DEFAULT_MAX_LOG_BYTES,
  getDebugLogPaths,
  readDebugLogEntries,
  sanitizeDebugPayload,
} from '../core/debug-logger.mjs';
import {
  analyzeUiScreenshotLocally,
  sanitizeGhostContinuation,
} from '../core/gpu/gpu-composer-copilot.mjs';

registerSuiteLifecycle(test);

const ROOT_DIR = path.resolve(path.dirname(new URL(import.meta.url).pathname.replace(/^\/([A-Za-z]:)/, '$1')), '..');

function withIsolatedDebugCache(fn) {
  const prevCacheDir = process.env.TUNNEL_CACHE_DIR;
  const prevDebugEnv = process.env.TUNNEL_DEBUG_LOG;
  const tmpPlugin = makeTempDir('amr-w13-dbg-');
  const cacheDir = path.join(tmpPlugin, '.cache');
  process.env.TUNNEL_CACHE_DIR = cacheDir;
  delete process.env.TUNNEL_DEBUG_LOG;
  const restore = () => {
    if (prevCacheDir === undefined) delete process.env.TUNNEL_CACHE_DIR;
    else process.env.TUNNEL_CACHE_DIR = prevCacheDir;
    if (prevDebugEnv === undefined) delete process.env.TUNNEL_DEBUG_LOG;
    else process.env.TUNNEL_DEBUG_LOG = prevDebugEnv;
  };
  try {
    const res = fn({ tmpPlugin, cacheDir });
    if (res && typeof res.then === 'function') {
      return res.finally(restore);
    }
    restore();
    return res;
  } catch (err) {
    restore();
    throw err;
  }
}

test('AUD-438: sanitizeDebugPayload sanitizes object keys, hyphen/underscore secret keys, Buffer/TypedArray, and fallback primitives', () => {
  const opts = {
    homedir: 'C:\\Users\\Alice',
    username: 'Alice',
    hostname: 'ALICE-WORKSTATION',
  };

  const hugeKey = `C:\\Users\\Alice\\${'segment_'.repeat(30)}`;
  const secretToken = ['ghp', '1234567890abcdefghijklmnopqrstuvwxyz'].join('_');
  const pemMarker = ['-----BEGIN ', 'PRIVATE KEY-----'].join('');
  const rawPayload = {
    'C:\\Users\\Alice\\my-project': { count: 1 },
    'C:\\Users\\Alice\\secret-repo': { count: 1 },
    '/Users/Alice/private-app': { ok: true },
    'https://alice:superSecretPass99@example.com/api': { status: 200 },
    [hugeKey]: 'long-key-val',
    'x-api-key': 'live-api-secret-1',
    'api-key': 'live-api-secret-2',
    api_key: 'live-api-secret-3',
    private_key: pemMarker,
    'private-key': 'pem-body',
    access_key: 'AKIA-secret-1',
    'access-key': 'AKIA-secret-2',
    accessKey: 'AKIA-secret-3',
    author: 'maintainer',
    compactionTokenThreshold: 120000,
    maxTokens: 4096,
    rawBuf: Buffer.from(`sk-live-${secretToken}`, 'utf8'),
    rawBytes: new Uint8Array([115, 107, 45, 97, 98, 99]),
    rawAb: new ArrayBuffer(12),
    symVal: Symbol(`C:\\Users\\Alice\\${secretToken}`),
    fnVal: function leakSecret() {
      return `C:/Users/Alice/ALICE-WORKSTATION/${'x'.repeat(2500)}/${secretToken}`;
    },
    bigVal: 9007199254740993n,
  };

  const sanitized = sanitizeDebugPayload(rawPayload, opts);
  const serialized = JSON.stringify(sanitized);

  // Path-keyed & credential-URL-keyed maps must not leak username, path, or URL credentials in keys
  assert.equal(serialized.includes('Alice'), false, 'username must not leak in keys or fallback values');
  assert.equal(serialized.includes('superSecretPass99'), false, 'URL credential must not leak in keys');
  assert.equal(serialized.includes('ALICE-WORKSTATION'), false, 'hostname must not leak in fallback values');
  assert.equal(serialized.includes(secretToken), false, 'secret token must not leak in Buffer/Symbol/Function');
  assert.equal(Object.hasOwn(sanitized, 'C:\\Users\\Alice\\my-project'), false);
  assert.equal(sanitized['<HOME>\\my-project']?.count, 1);
  assert.equal(Object.hasOwn(sanitized, 'C:\\Users\\Alice\\secret-repo'), false);
  assert.equal(sanitized['<HOME>\\secret-repo'], '[REDACTED]');

  // Oversized object key must be truncated to <= 160 + suffix
  const truncatedKey = Object.keys(sanitized).find((k) => k.includes('segment_') && k.endsWith('…[truncated]'));
  assert.ok(truncatedKey, 'oversized object key should be truncated');
  assert.ok(truncatedKey.length <= 160 + '…[truncated]'.length);

  // Hyphenated and underscored secret keys must be redacted while preserving author & numeric token counters
  assert.equal(sanitized['x-api-key'], '[REDACTED]');
  assert.equal(sanitized['api-key'], '[REDACTED]');
  assert.equal(sanitized.api_key, '[REDACTED]');
  assert.equal(sanitized.private_key, '[REDACTED]');
  assert.equal(sanitized['private-key'], '[REDACTED]');
  assert.equal(sanitized.access_key, '[REDACTED]');
  assert.equal(sanitized['access-key'], '[REDACTED]');
  assert.equal(sanitized.accessKey, '[REDACTED]');
  assert.equal(sanitized.author, 'maintainer');
  assert.equal(sanitized.compactionTokenThreshold, 120000);
  assert.equal(sanitized.maxTokens, 4096);

  // Buffer / Uint8Array / ArrayBuffer must be redacted summaries, not raw byte index maps
  assert.equal(typeof sanitized.rawBuf, 'string');
  assert.match(sanitized.rawBuf, /^\[Buffer \d+ bytes\]$/);
  assert.equal(sanitized.rawBytes, '[Uint8Array 6 bytes]');
  assert.equal(sanitized.rawAb, '[ArrayBuffer 12 bytes]');

  // Fallback Symbol/Function/BigInt must pass through sanitizeDebugText (redacted + bounded)
  assert.equal(typeof sanitized.symVal, 'string');
  assert.ok(sanitized.symVal.includes('<HOME>'));
  assert.equal(typeof sanitized.fnVal, 'string');
  assert.ok(sanitized.fnVal.includes('<HOME>'));
  assert.ok(sanitized.fnVal.includes('<HOST>'));
  assert.equal(sanitized.bigVal, '9007199254740993');
  const hugeSym = sanitizeDebugPayload(Symbol('z'.repeat(2500)), opts);
  assert.ok(hugeSym.endsWith('…[truncated]'));
  assert.ok(hugeSym.length <= 2000 + '…[truncated]'.length);

  // Unsafe prototype keys (including when raw input already contains them via JSON.parse) must be skipped
  const protoInput = JSON.parse('{"__proto__":{"polluted":true},"constructor":{"bad":1},"prototype":{"bad":2},"safe":1}');
  const protoSan = sanitizeDebugPayload(protoInput, opts);
  assert.equal(Object.hasOwn(protoSan, '__proto__'), false);
  assert.equal(Object.hasOwn(protoSan, 'constructor'), false);
  assert.equal(Object.hasOwn(protoSan, 'prototype'), false);
  assert.equal(protoSan.safe, 1);

  // End-to-end check through appendDebugLog + buildDiagnosticBundle
  withIsolatedDebugCache(({ tmpPlugin }) => {
    fs.writeFileSync(path.join(tmpPlugin, 'plugin.json'), JSON.stringify({ name: 'test', version: '4.12.2' }), 'utf8');
    appendDebugLog(
      {
        level: 'error',
        source: 'audit-test',
        event: 'secret_map',
        message: 'captured',
        meta: {
          'C:\\Users\\Alice\\secret-repo': { count: 2 },
          'x-api-key': 'live-secret-header',
          private_key: 'live-private-key',
          buf: Buffer.from('raw-secret-bytes'),
        },
      },
      { pluginRoot: tmpPlugin, state: { debugLogMode: 'errors' }, ...opts }
    );
    const bundle = buildDiagnosticBundle({ pluginRoot: tmpPlugin, state: { debugLogMode: 'errors' }, ...opts });
    const bundleText = JSON.stringify(bundle);
    assert.equal(bundleText.includes('Alice'), false);
    assert.equal(bundleText.includes('live-secret-header'), false);
    assert.equal(bundleText.includes('live-private-key'), false);
    assert.equal(bundleText.includes('raw-secret-bytes'), false);
  });
});

test('AUD-437: readDebugLogEntries serializes with concurrent rotation lock, falls back on timeout, strips __proto__/arrays, and bounds huge files', async () => {
  await withIsolatedDebugCache(async ({ tmpPlugin, cacheDir }) => {
    const { activePath, prevPath } = getDebugLogPaths(tmpPlugin);
    fs.mkdirSync(cacheDir, { recursive: true });

    // Part 1: Concurrent rotation race — child holds activePath lock, rotates active -> prev, writes fresh active entry
    const preEntries = [
      JSON.stringify({ ts: 1001, iso: '2026-01-01T00:00:01.000Z', level: 'error', source: 'w13', event: 'pre_1', message: 'before rotation 1' }),
      JSON.stringify({ ts: 1002, iso: '2026-01-01T00:00:02.000Z', level: 'warn', source: 'w13', event: 'pre_2', message: 'before rotation 2' }),
    ].join('\n') + '\n';
    fs.writeFileSync(activePath, preEntries, 'utf8');

    const safeJsonUrl = pathToFileURL(path.join(ROOT_DIR, 'core', 'safe-json.mjs')).href;
    const workerScript = `
      import fs from 'node:fs';
      import { withFileLockSync, sleepSync } from ${JSON.stringify(safeJsonUrl)};
      const activePath = process.argv[1];
      const prevPath = process.argv[2];
      withFileLockSync(activePath, () => {
        process.stdout.write('LOCKED\\n');
        sleepSync(90);
        fs.renameSync(activePath, prevPath);
        const fresh = JSON.stringify({ ts: 1003, iso: '2026-01-01T00:00:03.000Z', level: 'error', source: 'w13', event: 'post_1', message: 'after rotation' }) + '\\n';
        fs.writeFileSync(activePath, fresh, 'utf8');
      }, { maxWaitMs: 2000, staleLockMs: 5000 });
    `;
    const child = spawn(process.execPath, ['--input-type=module', '-e', workerScript, activePath, prevPath], {
      stdio: ['ignore', 'pipe', 'pipe'],
      windowsHide: true,
    });
    await new Promise((resolveReady, rejectReady) => {
      let out = '';
      let errOut = '';
      child.stdout.on('data', (chunk) => {
        out += chunk.toString('utf8');
        if (out.includes('LOCKED')) resolveReady();
      });
      child.stderr.on('data', (chunk) => { errOut += chunk.toString('utf8'); });
      child.once('error', rejectReady);
      child.once('exit', (code) => {
        if (!out.includes('LOCKED')) rejectReady(new Error(`Worker exited early (${code}): ${errOut}`));
      });
    });

    // Parent reads while child holds the lock and rotates mid-flight: must wait for lock and see ALL 3 entries
    const syncedRead = readDebugLogEntries({ pluginRoot: tmpPlugin, limit: 50 });
    if (child.exitCode === null && child.signalCode === null) {
      await new Promise((resolveExit) => {
        const t = setTimeout(resolveExit, 4000);
        t.unref?.();
        child.once('exit', () => {
          clearTimeout(t);
          resolveExit();
        });
      });
    }
    assert.equal(syncedRead.totalEntries, 3, 'locked snapshot must include both rotated prevPath and new activePath entries');
    assert.deepEqual(
      syncedRead.entries.map((e) => e.event),
      ['pre_1', 'pre_2', 'post_1']
    );

    // Part 2: Lock timeout graceful fallback — live lock held beyond 250ms must still read entries instead of returning 0
    const lockDir = `${activePath}.lock`;
    fs.mkdirSync(lockDir);
    fs.writeFileSync(path.join(lockDir, 'owner'), `${process.pid}:${Date.now()}:held`, 'utf8');
    try {
      const fallbackRead = readDebugLogEntries({ pluginRoot: tmpPlugin, limit: 50 });
      assert.equal(fallbackRead.totalEntries, 3, 'timeout fallback must still return readable entries');
    } finally {
      fs.rmSync(lockDir, { recursive: true, force: true });
    }

    // Part 3: Proto-safe parsing & non-plain-object filtering
    const protoLines = [
      '{"__proto__":{"w13Polluted":true},"ts":2001,"level":"error","source":"p","event":"raw_proto","message":"ok1"}',
      '{"\\u005f\\u005fproto\\u005f\\u005f":{"w13Polluted":true},"ts":2002,"level":"warn","source":"p","event":"esc_proto","message":"ok2"}',
      '[1,2,3]',
      '"just-a-string"',
      '42',
      'null',
    ].join('\n') + '\n';
    fs.rmSync(prevPath, { force: true });
    fs.writeFileSync(activePath, protoLines, 'utf8');

    const protoRead = readDebugLogEntries({ pluginRoot: tmpPlugin, limit: 50 });
    assert.equal(({}).w13Polluted, undefined, 'Object.prototype must never be polluted');
    assert.equal(protoRead.totalEntries, 2, 'arrays and primitives must be filtered out');
    assert.equal(Object.hasOwn(protoRead.entries[0], '__proto__'), false);
    assert.equal(Object.hasOwn(protoRead.entries[1], '__proto__'), false);
    assert.deepEqual(protoRead.entries.map((e) => e.event), ['raw_proto', 'esc_proto']);

    // Part 4: Oversized file guard (> 4 * DEFAULT_MAX_LOG_BYTES = 8 MB) reads bounded tail safely
    const headEntry = JSON.stringify({ ts: 3000, level: 'info', source: 'big', event: 'very_old_head', message: 'head' }) + '\n';
    const fillerLine = JSON.stringify({ ts: 3001, level: 'info', source: 'big', event: 'pad', message: 'x'.repeat(1000) }) + '\n';
    const tailEntry = JSON.stringify({ ts: 3999, level: 'error', source: 'big', event: 'fresh_tail', message: 'tail' }) + '\n';
    const targetBytes = DEFAULT_MAX_LOG_BYTES * 4 + 256 * 1024;
    const fillerCount = Math.ceil((targetBytes - headEntry.length - tailEntry.length) / fillerLine.length);
    const fd = fs.openSync(activePath, 'w');
    try {
      fs.writeSync(fd, headEntry);
      const chunk = fillerLine.repeat(64);
      let remaining = fillerCount;
      while (remaining > 0) {
        const batch = Math.min(64, remaining);
        fs.writeSync(fd, batch === 64 ? chunk : fillerLine.repeat(batch));
        remaining -= batch;
      }
      fs.writeSync(fd, tailEntry);
    } finally {
      fs.closeSync(fd);
    }
    const statBig = fs.statSync(activePath);
    assert.ok(statBig.size > DEFAULT_MAX_LOG_BYTES * 4);

    const bigRead = readDebugLogEntries({ pluginRoot: tmpPlugin, limit: 10 });
    assert.equal(bigRead.fileSizeBytes, statBig.size, 'fileSizeBytes must reflect true file size');
    assert.equal(bigRead.entries.at(-1)?.event, 'fresh_tail', 'tail entries must be preserved intact');
    assert.equal(bigRead.entries.some((e) => e.event === 'very_old_head'), false, 'entries outside bounded tail window must be skipped');
  });
});

test('AUD-436: clearDebugLog reports ok:false with error and failedPaths on lock timeout or unlink failure', () => {
  withIsolatedDebugCache(({ tmpPlugin, cacheDir }) => {
    const { activePath, prevPath } = getDebugLogPaths(tmpPlugin);
    fs.mkdirSync(cacheDir, { recursive: true });
    fs.writeFileSync(activePath, '{"level":"error","message":"active"}\n', 'utf8');
    fs.writeFileSync(prevPath, '{"level":"warn","message":"prev"}\n', 'utf8');

    // Case 1: Lock timeout (live lock held by current PID)
    const lockDir = `${activePath}.lock`;
    fs.mkdirSync(lockDir);
    fs.writeFileSync(path.join(lockDir, 'owner'), `${process.pid}:${Date.now()}:busy`, 'utf8');
    let lockRes;
    try {
      lockRes = clearDebugLog({ pluginRoot: tmpPlugin });
    } finally {
      fs.rmSync(lockDir, { recursive: true, force: true });
    }
    assert.equal(lockRes.ok, false, 'clearDebugLog must return ok:false on lock timeout');
    assert.equal(lockRes.clearedFiles, 0);
    assert.equal(typeof lockRes.error, 'string');
    assert.ok(lockRes.error.length > 0);
    assert.ok(Array.isArray(lockRes.failedPaths) && lockRes.failedPaths.includes(activePath));
    assert.equal(fs.existsSync(activePath), true, 'active log must remain on disk when lock times out');

    // Case 2: Unlink failure (non-empty directory at activePath prevents unlinkSync while prevPath succeeds)
    fs.rmSync(activePath, { force: true });
    fs.mkdirSync(activePath);
    fs.writeFileSync(path.join(activePath, 'blocker.txt'), 'locked', 'utf8');
    let unlinkRes;
    try {
      unlinkRes = clearDebugLog({ pluginRoot: tmpPlugin });
    } finally {
      fs.rmSync(activePath, { recursive: true, force: true });
    }
    assert.equal(unlinkRes.ok, false, 'clearDebugLog must return ok:false when unlinkSync fails');
    assert.equal(unlinkRes.clearedFiles, 1, 'prevPath should still be cleared and counted');
    assert.equal(typeof unlinkRes.error, 'string');
    assert.ok(unlinkRes.error.length > 0);
    assert.deepEqual(unlinkRes.failedPaths, [activePath]);
    assert.equal(fs.existsSync(prevPath), false);

    // Case 3: Normal clear succeeds with ok:true
    fs.writeFileSync(activePath, '{"level":"info","message":"ok"}\n', 'utf8');
    const okRes = clearDebugLog({ pluginRoot: tmpPlugin });
    assert.equal(okRes.ok, true);
    assert.equal(okRes.clearedFiles, 1);
    assert.equal(fs.existsSync(activePath), false);
  });
});

test('AUD-450: sanitizeGhostContinuation strips prefilled </think>/</thought> prefixes and whitespace-prefixed fenced code blocks', () => {
  // Prefilled <think> (no opening tag) + preserved leading space
  const prefilledThinkSpaced = sanitizeGhostContinuation(
    'Проверь обработку',
    'Сначала подумаю про контекст задачи.\nНужно продолжить фразу.</think> ошибок в парсере'
  );
  assert.equal(prefilledThinkSpaced, ' ошибок в парсере');

  // Prefilled </thought> with newline before suffix
  const prefilledThought = sanitizeGhostContinuation(
    'Check the cache ',
    'internal step 1\nstep 2</thought>\ninvalidation logic'
  );
  assert.equal(prefilledThought, 'invalidation logic');

  // <think>...</think> followed by newline + fenced code block
  const thinkPlusFence = sanitizeGhostContinuation(
    'Add a regression test ',
    '<think>let me think</think>\n```text\nfor log rotation\n```'
  );
  assert.equal(thinkPlusFence, 'for log rotation');

  // <think>...</think> + fenced block preserving post-fence leading space when draft has no trailing space
  const thinkPlusFenceSpaced = sanitizeGhostContinuation(
    'Add a regression test',
    '<think>reasoning</think>\n```text\n for log rotation\n```  \n'
  );
  assert.equal(thinkPlusFenceSpaced, ' for log rotation');

  // Leading whitespace before fenced block
  const leadingSpaceFence = sanitizeGhostContinuation(
    'Обнови ',
    '  ```markdown\nдокументацию по кэшу\n```  '
  );
  assert.equal(leadingSpaceFence, 'документацию по кэшу');

  // Empty fenced block after reasoning returns empty string
  const emptyFence = sanitizeGhostContinuation(
    'Обнови ',
    '<think>hmm</think>\n```text\n```\n'
  );
  assert.equal(emptyFence, '');

  // Single backtick inline code in continuation still works
  const inlineBacktick = sanitizeGhostContinuation(
    'Проверь пожалуйста ',
    'модуль `core/debug-logger.mjs` на ошибки'
  );
  assert.ok(inlineBacktick.includes('core/debug-logger.mjs'));
});

test('AUD-451: analyzeUiScreenshotLocally rejects empty/envelope-only responses, strips <think> on fallback, and preserves defectsEn', async () => {
  const sampleB64 = Buffer.from('fake-png-bytes').toString('base64');
  const baseCfg = { gpuEnabled: true, gpuChatModel: 'gemma4:12b' };

  // 1. Ollama metadata envelope without string message.content/response must return ok:false (never leak protocol JSON)
  const envRes = await analyzeUiScreenshotLocally({
    imageBase64: sampleB64,
    lang: 'en',
    cfgOverride: baseCfg,
    httpJsonFn: async () => ({
      ok: true,
      data: { model: 'gemma4:12b', done: true, message: { role: 'assistant' } },
    }),
  });
  assert.equal(envRes.ok, false, 'envelope without string content must fail instead of returning protocol JSON');
  assert.equal(envRes.analysisRu, undefined);
  assert.equal(envRes.promptPatchRu, undefined);

  // 2. Reasoning-only reply (<think>...</think> or prefilled </think>) must return ok:false
  const thinkOnlyRes = await analyzeUiScreenshotLocally({
    imageBase64: sampleB64,
    lang: 'en',
    cfgOverride: baseCfg,
    httpJsonFn: async () => ({
      ok: true,
      data: { message: { content: '<think>examining screenshot contrast</think>   ' } },
    }),
  });
  assert.equal(thinkOnlyRes.ok, false, 'reasoning-only response must return ok:false');

  // 3. Reasoning + plain-text fallback must strip <think> tags and include defectsEn: []
  const plainFallbackRes = await analyzeUiScreenshotLocally({
    imageBase64: sampleB64,
    lang: 'en',
    cfgOverride: baseCfg,
    httpJsonFn: async () => ({
      ok: true,
      data: { message: { content: '<think>internal reasoning</think>\nIncrease contrast on primary CTA button' } },
    }),
  });
  assert.equal(plainFallbackRes.ok, true);
  assert.equal(plainFallbackRes.analysisEn, 'Increase contrast on primary CTA button');
  assert.equal(plainFallbackRes.promptPatchEn, 'Increase contrast on primary CTA button');
  assert.equal(plainFallbackRes.analysisRu.includes('<think>'), false);
  assert.deepEqual(plainFallbackRes.defectsEn, []);
  assert.deepEqual(plainFallbackRes.defectsRu, []);

  // 4. English JSON response with defectsEn must return defectsEn (and cross-fallback defectsRu)
  const enJsonRes = await analyzeUiScreenshotLocally({
    imageBase64: sampleB64,
    lang: 'en',
    cfgOverride: baseCfg,
    httpJsonFn: async () => ({
      ok: true,
      data: {
        message: {
          content: JSON.stringify({
            analysisEn: 'Sidebar spacing is uneven',
            defectsEn: ['Low badge contrast', 'Clipped header subtitle'],
            promptPatchEn: 'Increase badge contrast and fix header overflow',
          }),
        },
      },
    }),
  });
  assert.equal(enJsonRes.ok, true);
  assert.deepEqual(enJsonRes.defectsEn, ['Low badge contrast', 'Clipped header subtitle']);
  assert.deepEqual(enJsonRes.defectsRu, ['Low badge contrast', 'Clipped header subtitle']);

  // 5. Bilingual JSON preserves defectsRu and defectsEn independently
  const bilingualRes = await analyzeUiScreenshotLocally({
    imageBase64: sampleB64,
    lang: 'en',
    cfgOverride: baseCfg,
    httpJsonFn: async () => ({
      ok: true,
      data: {
        message: {
          content: JSON.stringify({
            analysisRu: 'Низкий контраст',
            analysisEn: 'Low contrast',
            defectsRu: ['Бледный текст кнопки'],
            defectsEn: ['Faint button text'],
            promptPatchRu: 'Усилить контраст',
            promptPatchEn: 'Boost contrast',
          }),
        },
      },
    }),
  });
  assert.equal(bilingualRes.ok, true);
  assert.deepEqual(bilingualRes.defectsRu, ['Бледный текст кнопки']);
  assert.deepEqual(bilingualRes.defectsEn, ['Faint button text']);
});
