import { makeTempDir, registerSuiteLifecycle } from './helpers/router-test-env.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import {
  buildComposerAtSuggestions,
  dispatchChatMessageFromSidecar,
  getAutocompleteCtxRefreshQueue,
  getAutocompleteWorkspaceContext,
  invalidateAutocompleteContextCache,
  prioritizeContextForDraft,
  resolveProjectIdForWorkspace,
} from '../sidecars/panel/lib/panel-composer-engine.mjs';
import {
  fetchSentinelPanelStatus,
  invalidateSentinelPanelCache,
  normalizeSentinelSnapshotPayload,
  sentinelPanelCache,
  writeSentinelPanelCache,
} from '../sidecars/panel/lib/panel-sentinel-adapter.mjs';

registerSuiteLifecycle(test);

test('AUD-842: buildComposerAtSuggestions rejects null/empty/boolean limits, honors cap 50, and guards nullish wiretapFaults', () => {
  const manyFiles = Array.from({ length: 60 }, (_, idx) => `src/file-${idx + 1}.mjs`);

  for (const badLimit of [null, undefined, '', '   ', false, true, [], {}, NaN, Infinity, 'abc']) {
    const res = buildComposerAtSuggestions({ limit: badLimit, files: manyFiles });
    assert.equal(res.ok, true);
    assert.equal(res.items.length, 10, `Expected default limit 10 for ${JSON.stringify(badLimit)}`);
  }

  // Cap aligned with server.mjs (1..50)
  const cap35 = buildComposerAtSuggestions({ limit: 35, files: manyFiles });
  assert.equal(cap35.items.length, 35);
  const capOver = buildComposerAtSuggestions({ limit: 200, files: manyFiles });
  assert.equal(capOver.items.length, 50);
  const capMin = buildComposerAtSuggestions({ limit: 0, files: manyFiles });
  assert.equal(capMin.items.length, 1);

  // Nullish / primitive wiretapFaults entries must not throw
  const nullFaults = buildComposerAtSuggestions({ wiretapFaults: [null, undefined, 'bad'], lang: 'en' });
  assert.equal(nullFaults.ok, true);
  const errItemFallback = nullFaults.items.find((i) => i.token === '@error:last');
  assert.ok(errItemFallback);
  assert.match(errItemFallback.detail, /Wiretap/i);

  const mixedFaults = buildComposerAtSuggestions({
    wiretapFaults: [null, { file: 'auth.mjs', summary: 'Token expired' }],
    lang: 'en',
  });
  const errItemReal = mixedFaults.items.find((i) => i.token === '@error:last');
  assert.ok(errItemReal);
  assert.equal(errItemReal.detail, 'auth.mjs: Token expired');
});

test('AUD-841: prioritizeContextForDraft safely handles Object.prototype filenames in plain symbolsByFile objects', () => {
  for (const protoName of ['constructor', 'toString', 'valueOf', 'hasOwnProperty']) {
    const out = prioritizeContextForDraft('fix bug', {
      touchedFiles: [protoName, 'src/app.mjs'],
      repoFiles: [protoName, 'src/app.mjs'],
      symbols: ['safeSymbol'],
      symbolsByFile: {},
      cascadeAlert: { file: protoName, checker: 'syntax', error: 'Unexpected token' },
    });
    assert.ok(Array.isArray(out.symbols));
    assert.deepEqual(out.symbols, ['safeSymbol']);
    assert.equal(out.touchedFiles[0], protoName);
  }

  // Own-property array entries and non-array own entries are handled safely
  const withOwn = prioritizeContextForDraft('check src module', {
    touchedFiles: ['src/constructor', 'src/broken.mjs'],
    repoFiles: ['src/constructor', 'src/broken.mjs'],
    symbols: ['baseSym'],
    symbolsByFile: {
      'src/constructor': ['ctorHelper'],
      'src/broken.mjs': 'not-an-array',
    },
    cascadeAlert: { file: 'constructor', checker: 'tsc', error: 'err' },
  });
  assert.deepEqual(withOwn.symbols, ['ctorHelper', 'baseSym']);
});

test('AUD-839: getAutocompleteCtxRefreshQueue recreates disposed queue so context refresh recovers', async () => {
  const tmpWs = makeTempDir('amr-aud839-');
  fs.mkdirSync(path.join(tmpWs, 'src'), { recursive: true });
  fs.writeFileSync(path.join(tmpWs, 'src', 'engine.mjs'), 'export const ok = true;\n', 'utf8');
  fs.mkdirSync(path.join(tmpWs, '.agents'), { recursive: true });
  fs.writeFileSync(
    path.join(tmpWs, '.agents', 'session-handoff.json'),
    JSON.stringify({ touchedFiles: ['src/engine.mjs'], recentGoals: ['Fix queue recovery'] }),
    'utf8'
  );

  invalidateAutocompleteContextCache();
  const qBefore = getAutocompleteCtxRefreshQueue();
  qBefore.dispose();
  assert.equal(qBefore.isDisposed, true);

  const qAfter = getAutocompleteCtxRefreshQueue();
  assert.notEqual(qAfter, qBefore);
  assert.equal(qAfter.isDisposed, false);

  const ctx = await getAutocompleteWorkspaceContext(tmpWs);
  assert.ok(ctx.touchedFiles.includes('src/engine.mjs'), 'Context refresh must recover after queue disposal');
  assert.ok(ctx.chips.length > 0);
  invalidateAutocompleteContextCache();
});

test('AUD-840: rebuildAutocompleteWorkspaceContext does not coalesce across changed stateSig and supersedes stale pending refresh', async () => {
  const tmpWs = makeTempDir('amr-aud840-');
  fs.mkdirSync(path.join(tmpWs, 'src'), { recursive: true });
  fs.writeFileSync(path.join(tmpWs, 'src', 'first.mjs'), 'export const a = 1;\n', 'utf8');
  fs.writeFileSync(path.join(tmpWs, 'src', 'second.mjs'), 'export const b = 2;\n', 'utf8');
  const handoffPath = path.join(tmpWs, '.agents', 'session-handoff.json');
  fs.mkdirSync(path.dirname(handoffPath), { recursive: true });

  const t1 = new Date(Date.now() - 10_000);
  const t2 = new Date(Date.now() - 2_000);
  fs.writeFileSync(handoffPath, JSON.stringify({ touchedFiles: ['src/first.mjs'], recentGoals: ['Goal 1'] }), 'utf8');
  fs.utimesSync(handoffPath, t1, t1);

  invalidateAutocompleteContextCache();
  const q = getAutocompleteCtxRefreshQueue();

  // Occupy the queue's active processNext() slot so S1 remains queued while S2 arrives
  let releaseBlocker;
  let blockerStarted = false;
  const pBlock = q.enqueue(() => new Promise((res) => {
    blockerStarted = true;
    releaseBlocker = res;
  }), { label: 'blocker-1', groupKey: 'blocker-test' });

  // Wait for blocker to enter active execution
  for (let i = 0; i < 40 && !blockerStarted; i += 1) {
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.equal(blockerStarted, true);

  const supersededBefore = q.getStats().droppedSuperseded;
  const reqS1 = getAutocompleteWorkspaceContext(tmpWs);
  // Wait one tick so getAutocompleteWorkspaceContext resolves wsRoot and enqueues S1
  await new Promise((r) => setTimeout(r, 15));

  // Update handoff file and mtime so liveSig changes from S1 -> S2 while S1 is still queued
  fs.writeFileSync(handoffPath, JSON.stringify({ touchedFiles: ['src/second.mjs'], recentGoals: ['Goal 2'] }), 'utf8');
  fs.utimesSync(handoffPath, t2, t2);

  const reqS2 = getAutocompleteWorkspaceContext(tmpWs);
  // Allow enqueue microtasks to run before releasing blocker
  await new Promise((r) => setTimeout(r, 15));

  releaseBlocker('done');
  await pBlock;

  const [res1, res2] = await Promise.all([reqS1, reqS2]);
  assert.ok(
    q.getStats().droppedSuperseded > supersededBefore,
    'S2 request with newer stateSig must supersede stale pending S1 refresh instead of coalescing onto it'
  );
  assert.ok(res2.touchedFiles.includes('src/second.mjs'), 'S2 must return fresh touchedFiles');
  assert.ok(res1 && typeof res1 === 'object');
  invalidateAutocompleteContextCache();
});

test('AUD-843: resolveProjectIdForWorkspace matches snake_case workspace_uris and workspace_folder_absolute_uri/git_root_absolute_uri', () => {
  const evDir = makeTempDir('amr-aud843-events-');
  const wsA = makeTempDir('amr-aud843-wsa-');
  const wsB = makeTempDir('amr-aud843-wsb-');
  const wsC = makeTempDir('amr-aud843-wsc-');

  fs.writeFileSync(
    path.join(evDir, '2026-12-04T22-00-03.json'),
    JSON.stringify({
      payload: {
        conversation_metadata: {
          metadata: {
            project_id: 'proj-unrelated-999',
            workspace_uris: ['file:///nonexistent/unrelated/workspace'],
          },
        },
      },
    }),
    'utf8'
  );
  fs.writeFileSync(
    path.join(evDir, '2026-12-04T22-00-02.json'),
    JSON.stringify({
      payload: {
        conversation_metadata: {
          metadata: {
            project_id: 'proj-snake-uris-111',
            workspace_uris: [pathToFileURL(wsA).href],
          },
        },
      },
    }),
    'utf8'
  );
  fs.writeFileSync(
    path.join(evDir, '2026-12-04T22-00-01.json'),
    JSON.stringify({
      response: {
        conversation_metadata: {
          metadata: {
            project_id: 'proj-snake-ws-222',
            workspaces: [
              {
                workspace_folder_absolute_uri: pathToFileURL(wsB).href,
                git_root_absolute_uri: pathToFileURL(wsC).href,
              },
            ],
          },
        },
      },
    }),
    'utf8'
  );

  const envFallback = { ANTIGRAVITY_PROJECT_ID: 'proj-env-wrong-000' };
  assert.equal(
    resolveProjectIdForWorkspace({ rootDir: wsA, eventsDir: evDir, env: envFallback }),
    'proj-snake-uris-111'
  );
  assert.equal(
    resolveProjectIdForWorkspace({ rootDir: wsB, eventsDir: evDir, env: envFallback }),
    'proj-snake-ws-222'
  );
  assert.equal(
    resolveProjectIdForWorkspace({ rootDir: wsC, eventsDir: evDir, env: envFallback }),
    'proj-snake-ws-222'
  );
});

test('AUD-845: detectNewlyCreatedBrainConversationId skips transient statSync errors without aborting brain scan', async () => {
  const tmpRoot = makeTempDir('amr-aud845-');
  const execDataDir = path.join(tmpRoot, 'sidecar_data', 'panel', 'data');
  const brainDir = path.join(tmpRoot, 'brain');
  fs.mkdirSync(execDataDir, { recursive: true });
  fs.mkdirSync(brainDir, { recursive: true });

  // Create a broken symlink/junction with an alphabetically-first UUID so statSync throws ENOENT
  const brokenUuid = '00000000-0000-4000-8000-000000000001';
  const validUuid = '11111111-1111-4111-8111-111111111111';
  const brokenLinkPath = path.join(brainDir, brokenUuid);
  if (process.platform === 'win32') {
    const tempTarget = path.join(tmpRoot, 'deleted-target');
    fs.mkdirSync(tempTarget, { recursive: true });
    fs.symlinkSync(tempTarget, brokenLinkPath, 'junction');
    fs.rmdirSync(tempTarget);
  } else {
    fs.symlinkSync(path.join(tmpRoot, 'nonexistent-target'), brokenLinkPath);
  }

  // Verify precondition: statSync actually throws on the dangling entry
  assert.throws(() => fs.statSync(brokenLinkPath));

  const res = await dispatchChatMessageFromSidecar({
    message: 'start fresh chat',
    lang: 'en',
    env: {
      ANTIGRAVITY_EXECUTABLE_DATA_DIR: execDataDir,
    },
    execAgentApiFn: async (args) => {
      assert.equal(args[0], 'new-conversation');
      fs.mkdirSync(path.join(brainDir, validUuid), { recursive: true });
      return { ok: true, parsed: {} };
    },
  });

  assert.equal(res.ok, true);
  assert.equal(res.mode, 'new_conversation');
  assert.equal(res.conversationId, validUuid);
});

test('AUD-838: dispatchChatMessageFromSidecar strips NUL bytes from message and catches synchronous execFile throws', async () => {
  // 1. NUL-only message is rejected as EMPTY_MESSAGE
  const emptyNul = await dispatchChatMessageFromSidecar({
    message: '\0\0   \0',
    lang: 'en',
    execAgentApiFn: async () => {
      throw new Error('should not invoke runner');
    },
  });
  assert.equal(emptyNul.ok, false);
  assert.equal(emptyNul.code, 'EMPTY_MESSAGE');

  // 2. Embedded NUL bytes are stripped before reaching CLI args
  let seenArgs = null;
  const sanitized = await dispatchChatMessageFromSidecar({
    message: 'hello\0world\0!',
    lang: 'en',
    execAgentApiFn: async (args) => {
      seenArgs = args;
      return { ok: true, parsed: { conversationId: 'conv-nul-sanitized-1' } };
    },
  });
  assert.equal(sanitized.ok, true);
  assert.equal(seenArgs[1], 'helloworld!');
  assert.equal(seenArgs[1].includes('\0'), false);

  // 3. Synchronous execFile TypeError (e.g. NUL byte in env value) resolves cleanly instead of rejecting
  const syncThrowRes = await dispatchChatMessageFromSidecar({
    message: 'trigger sync execFile validation',
    lang: 'en',
    env: {
      ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:1',
      ANTIGRAVITY_CSRF_TOKEN: 'test-csrf',
      BAD_NUL_ENV_VAR: 'bad\0value',
    },
  });
  assert.equal(syncThrowRes.ok, false);
  assert.equal(syncThrowRes.code, 'NEW_CONVERSATION_FAILED');
  assert.ok(syncThrowRes.error.length > 0);
});

test('AUD-844: runAgentApiCliAsync parses object-shaped parsed.error payloads on exit 0 and non-zero exits', async () => {
  const tmpDir = makeTempDir('amr-aud844-');
  const preloadScript = path.join(tmpDir, 'mock-agentapi.mjs');
  fs.writeFileSync(
    preloadScript,
    [
      'const subcmd = process.argv[2] || "";',
      'const mode = process.env.MOCK_AGENTAPI_MODE || "exit0_fallback";',
      'if (subcmd === "send-message") {',
      '  process.stdout.write(JSON.stringify({ error: { code: 5, message: "trajectory not found" } }));',
      '  process.exit(mode === "exit1_no_stderr" ? 1 : 0);',
      '}',
      'if (subcmd === "new-conversation") {',
      '  process.stdout.write(JSON.stringify({ conversationId: "conv-fallback-844" }));',
      '  process.exit(0);',
      '}',
      'process.exit(0);',
    ].join('\n'),
    'utf8'
  );

  const baseEnv = {
    PATH: process.env.PATH,
    SystemRoot: process.env.SystemRoot,
    ANTIGRAVITY_LS_ADDRESS: '127.0.0.1:1',
    ANTIGRAVITY_CSRF_TOKEN: 'test-csrf',
    ANTIGRAVITY_AGENTAPI_EXE: process.execPath,
    NODE_OPTIONS: `--import=${pathToFileURL(preloadScript).href}`,
  };

  // Case A: exit 0 with object-shaped error must NOT falsely succeed; must extract message & fall back to new-conversation
  const resFallback = await dispatchChatMessageFromSidecar({
    message: 'continue work',
    conversationId: 'conv-missing-844',
    allowNewConversation: true,
    lang: 'en',
    env: { ...baseEnv, MOCK_AGENTAPI_MODE: 'exit0_fallback' },
  });
  assert.equal(resFallback.ok, true);
  assert.equal(resFallback.mode, 'new_conversation');
  assert.equal(resFallback.conversationId, 'conv-fallback-844');

  // Case B: non-zero exit with empty stderr preserves structured parsed.error.message
  const resNoFallback = await dispatchChatMessageFromSidecar({
    message: 'continue work',
    conversationId: 'conv-missing-844',
    allowNewConversation: false,
    lang: 'en',
    env: { ...baseEnv, MOCK_AGENTAPI_MODE: 'exit1_no_stderr' },
  });
  assert.equal(resNoFallback.ok, false);
  assert.equal(resNoFallback.code, 'SEND_FAILED');
  assert.equal(resNoFallback.error, 'trajectory not found');
});

test('AUD-848: normalizeSentinelSnapshotPayload aligns idle currentTaskEn and preserves empty tasks for working/preempted and disabled labels', () => {
  // 1. Default idle snapshot uses 'Waiting for idle' matching UI check
  const defIdle = normalizeSentinelSnapshotPayload(null, {});
  assert.equal(defIdle.state, 'idle');
  assert.equal(defIdle.currentTaskRu, 'Ожидание простоя');
  assert.equal(defIdle.currentTaskEn, 'Waiting for idle');

  // 2. Working state with empty task strings must NOT backfill idle strings
  const workingEmpty = normalizeSentinelSnapshotPayload(
    { ok: true, enabled: true, state: 'working', currentTaskRu: '', currentTaskEn: '' },
    { sentinelEnabled: true }
  );
  assert.equal(workingEmpty.state, 'working');
  assert.equal(workingEmpty.currentTaskRu, '');
  assert.equal(workingEmpty.currentTaskEn, '');

  // 3. Preempted state with empty task strings must NOT overwrite tooltip with idle strings
  const preemptedEmpty = normalizeSentinelSnapshotPayload(
    { ok: true, enabled: true, state: 'preempted', currentTaskRu: '', currentTaskEn: '' },
    {}
  );
  assert.equal(preemptedEmpty.state, 'preempted');
  assert.equal(preemptedEmpty.currentTaskRu, '');
  assert.equal(preemptedEmpty.currentTaskEn, '');

  // 4. Disabled snapshot with omitted currentState gets disabled labels, not idle labels
  const disabledFromSrc = normalizeSentinelSnapshotPayload(
    { ok: true, enabled: false, state: 'disabled', currentTaskRu: '', currentTaskEn: '' },
    {}
  );
  assert.equal(disabledFromSrc.enabled, false);
  assert.equal(disabledFromSrc.state, 'disabled');
  assert.equal(disabledFromSrc.currentTaskRu, 'Выключен');
  assert.equal(disabledFromSrc.currentTaskEn, 'Disabled');

  // 5. Explicit sentinelEnabled:true overrides stale disabled snapshot to idle with 'Waiting for idle'
  const reEnabled = normalizeSentinelSnapshotPayload(
    { ok: true, enabled: false, state: 'disabled', currentTaskRu: 'Выключен', currentTaskEn: 'Disabled' },
    { sentinelEnabled: true }
  );
  assert.equal(reEnabled.enabled, true);
  assert.equal(reEnabled.state, 'idle');
  assert.equal(reEnabled.currentTaskRu, 'Ожидание простоя');
  assert.equal(reEnabled.currentTaskEn, 'Waiting for idle');
});

test('AUD-847: sentinelPanelCache preserves tri-state sentinelEnabled/sentinelShadowTests overrides and prevents false cache hits', async () => {
  const prevIsolate = process.env.TUNNEL_TEST_ISOLATE_INSTALLED;
  const prevCacheDir = process.env.TUNNEL_CACHE_DIR;
  process.env.TUNNEL_TEST_ISOLATE_INSTALLED = '1';
  delete process.env.TUNNEL_CACHE_DIR;
  invalidateSentinelPanelCache();

  try {
    const ws = makeTempDir('amr-aud847-');
    const disabledDiskSnap = {
      ok: true,
      enabled: false,
      state: 'disabled',
      currentTaskRu: 'Выключен',
      currentTaskEn: 'Disabled',
      shadowTests: { enabled: true },
      marker: 'omitted-state-cached',
    };

    // Write cache under omitted overrides ({}) -> must store null, null (not true, false)
    writeSentinelPanelCache(ws, {}, disabledDiskSnap);
    assert.equal(sentinelPanelCache.enabled, null);
    assert.equal(sentinelPanelCache.shadowTests, null);

    // Same omitted override hits cache
    const sameHit = await fetchSentinelPanelStatus(ws, {});
    assert.equal(sameHit.marker, 'omitted-state-cached');

    // Explicit { sentinelEnabled: true, sentinelShadowTests: false } MUST NOT hit omitted-state cache entry
    const explicitRes = await fetchSentinelPanelStatus(ws, {
      sentinelEnabled: true,
      sentinelShadowTests: false,
    });
    assert.notEqual(explicitRes.marker, 'omitted-state-cached');
    assert.equal(explicitRes.enabled, true);
    assert.notEqual(explicitRes.state, 'disabled');
    assert.equal(explicitRes.shadowTests.enabled, false);
    assert.equal(sentinelPanelCache.enabled, true);
    assert.equal(sentinelPanelCache.shadowTests, false);
  } finally {
    invalidateSentinelPanelCache();
    if (prevIsolate === undefined) delete process.env.TUNNEL_TEST_ISOLATE_INSTALLED;
    else process.env.TUNNEL_TEST_ISOLATE_INSTALLED = prevIsolate;
    if (prevCacheDir === undefined) delete process.env.TUNNEL_CACHE_DIR;
    else process.env.TUNNEL_CACHE_DIR = prevCacheDir;
  }
});
