import { ROOT_DIR, SUITE_CACHE_DIR, makeTempDir, registerSuiteLifecycle } from './helpers/router-test-env.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';

import {
  consolidateMemoryEpisodesLocally,
  releaseForegroundGpuLease,
} from '../core/local-gpu-engine.mjs';
import { BackgroundSentinel } from '../core/background-sentinel.mjs';
import { RamMemoryEngine } from '../core/ram-memory-engine.mjs';
import { SqliteKnowledgeHub } from '../core/sqlite-knowledge-hub.mjs';

registerSuiteLifecycle(test);

function makeNonEphemeralWs(prefix = 'sleep-ws-') {
  const dir = path.join(ROOT_DIR, '.cache', `${prefix}${process.pid}-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`);
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

test('1. Wave 3 Sleep-Time Compute: grounding filter rejects hallucinated files/symbols/chimeras, saves grounded instincts at confidence 0.55, preserves raw memory', async () => {
  const wsDir = makeNonEphemeralWs('sleep-ground-');
  const cacheDir = makeTempDir('amr-sleep-cache1-');
  const hub = new SqliteKnowledgeHub({ dbPath: path.join(cacheDir, 'hub.sqlite') });
  const ram = new RamMemoryEngine({ budgetMb: 512, sqliteKnowledgeEnabled: false, startWatcher: false });

  try {
    fs.mkdirSync(path.join(wsDir, 'core'), { recursive: true });
    fs.writeFileSync(
      path.join(wsDir, 'core', 'auth.mjs'),
      'export function verifySessionToken(tok) {\n  return Boolean(tok && tok.startsWith("v2_"));\n}\n',
      'utf8'
    );
    fs.writeFileSync(
      path.join(wsDir, 'core', 'billing.mjs'),
      'export function settleInvoiceLedger(id) {\n  return { id, ok: true };\n}\n',
      'utf8'
    );
    ram.warmWorkspace(wsDir, { startWatcher: false });

    const t0 = Date.now() - 120_000;
    hub.recordSessionEpisode({
      workspaceRoot: wsDir,
      conversationId: 'c1',
      title: 'Fix verifySessionToken prefix check',
      summary: 'Updated core/auth.mjs verifySessionToken to require v2_ prefix before accepting tokens.',
      decisions: ['Keep verifySessionToken strict on v2_ prefix'],
      touchedFiles: ['core/auth.mjs'],
      nowMs: t0 + 1000,
    });
    hub.recordSessionEpisode({
      workspaceRoot: wsDir,
      conversationId: 'c2',
      title: 'Invoice ledger settlement',
      summary: 'Verified core/billing.mjs settleInvoiceLedger returns structured status object.',
      decisions: ['Keep settleInvoiceLedger idempotent'],
      touchedFiles: ['core/billing.mjs'],
      nowMs: t0 + 2000,
    });

    const mockPitfalls = [
      {
        id: 'pf-1',
        type: 'test_failure',
        fileName: 'core/auth.mjs',
        rule: 'Never accept empty token in verifySessionToken',
        createdAt: new Date(t0 + 3000).toISOString(),
      },
    ];

    let gpuCalls = 0;
    const mockHttp = async (_method, reqPath) => {
      if (reqPath === '/api/show') return { ok: true, data: { capabilities: [] } };
      gpuCalls += 1;
      return {
        ok: true,
        data: {
          message: {
            content: JSON.stringify({
              instincts: [
                {
                  pattern: 'Always validate the v2_ prefix in `verifySessionToken` inside `core/auth.mjs` before granting access.',
                  category: 'invariant',
                  evidence: 'E1, P1',
                },
                {
                  pattern: 'Update `ghostHelperFn` inside `core/nonexistent-ghost.mjs` whenever tokens expire.',
                  category: 'pitfall',
                  evidence: 'hallucinated',
                },
                {
                  pattern: 'Always guard `settleInvoiceLedger` inside `core/auth.mjs` when billing fails.',
                  category: 'pitfall',
                  evidence: 'cross-file chimera',
                },
              ],
            }),
          },
        },
      };
    };

    const s = new BackgroundSentinel({
      cacheDir,
      stateOverride: {
        sentinelEnabled: true,
        sentinelSleepConsolidator: true,
        gpuEnabled: true,
        gpuChatModel: 'gemma4:12b',
      },
    });
    s.lastActivityTs = Date.now() - 90_000;

    const pass1 = await s.runIdleSleepConsolidatorPass(wsDir, ram, {
      httpJsonFn: mockHttp,
      knowledgeHub: hub,
      listPitfallsFn: () => mockPitfalls,
      hwProbeFn: () => ({ available: true, utilPct: 5, tempC: 48, freeVramMb: 12000, totalVramMb: 16384 }),
      idleGpuMsOverride: 90_000,
      now: Date.now(),
    });

    assert.equal(pass1.ok, true);
    assert.equal(gpuCalls, 1);
    assert.equal(pass1.savedCount, 1, 'Only the grounded instinct should be saved');
    assert.equal(pass1.rejectedCount, 2, 'Hallucinated file/symbol and cross-file chimera must be rejected');

    const storedInstincts = hub.listInstincts({ workspaceRoot: wsDir, minConfidence: 0.1 });
    assert.equal(storedInstincts.items.length, 1);
    assert.match(storedInstincts.items[0].pattern, /verifySessionToken/);
    assert.equal(storedInstincts.items[0].confidence, 0.55);

    // Non-destructive guarantee: raw session episodes and mock pitfalls remain untouched
    const episodesAfter = hub.searchSessionEpisodes({ workspaceRoot: wsDir, query: '', limit: 10 });
    assert.equal(episodesAfter.items.length, 2, 'Raw session episodes must never be deleted');
    assert.equal(mockPitfalls.length, 1, 'Pitfall entries must remain intact');

    // Cooldown prevents premature re-run
    const cooldownSkip = await s.runIdleSleepConsolidatorPass(wsDir, ram, {
      httpJsonFn: mockHttp,
      knowledgeHub: hub,
      listPitfallsFn: () => mockPitfalls,
      hwProbeFn: () => ({ available: true, utilPct: 5, tempC: 48 }),
      idleGpuMsOverride: 90_000,
      now: Date.now() + 60_000,
    });
    assert.equal(cooldownSkip.skipped, true);
    assert.equal(cooldownSkip.reason, 'cooldown');
    assert.equal(gpuCalls, 1);

    // After cooldown passes, same items are already cursor-processed -> skipped with 0 GPU calls
    const cursorSkip = await s.runIdleSleepConsolidatorPass(wsDir, ram, {
      httpJsonFn: mockHttp,
      knowledgeHub: hub,
      listPitfallsFn: () => mockPitfalls,
      hwProbeFn: () => ({ available: true, utilPct: 5, tempC: 48 }),
      idleGpuMsOverride: 90_000,
      now: Date.now() + 50 * 60 * 1000,
    });
    assert.equal(cursorSkip.skipped, true);
    assert.equal(cursorSkip.reason, 'insufficient_items');
    assert.equal(gpuCalls, 1);

    // Snapshot reflects persisted sleepConsolidator state
    const snap = s.getStatusSnapshot(wsDir, ram);
    assert.equal(snap.sleepConsolidator.enabled, true);
    assert.equal(snap.sleepConsolidator.savedCount, 1);
    assert.equal(snap.sleepConsolidator.rejectedCount, 2);
  } finally {
    releaseForegroundGpuLease();
    try { ram.close(); } catch {}
    try { hub.close(); } catch {}
    try { fs.rmSync(wsDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }); } catch {}
    try { fs.rmSync(cacheDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }); } catch {}
  }
});

test('2. Wave 3 Sleep-Time Compute gates: ephemeral workspace skip, GPU util>=20% throttle, <3 items skip, and instant P0 preemption abort', async () => {
  const ephemeralWs = makeTempDir('amr-sleep-ephemeral-');
  const wsDir = makeNonEphemeralWs('sleep-gates-');
  const cacheDir = makeTempDir('amr-sleep-cache2-');
  const hub = new SqliteKnowledgeHub({ dbPath: path.join(cacheDir, 'hub2.sqlite') });

  try {
    const s = new BackgroundSentinel({
      cacheDir,
      stateOverride: {
        sentinelEnabled: true,
        sentinelSleepConsolidator: true,
        gpuEnabled: true,
      },
    });
    s.lastActivityTs = Date.now() - 120_000;

    // 1) Ephemeral tmpdir workspace is skipped
    const ephRes = await s.runIdleSleepConsolidatorPass(ephemeralWs, null, {
      knowledgeHub: hub,
      idleGpuMsOverride: 120_000,
    });
    assert.equal(ephRes.skipped, true);
    assert.equal(ephRes.reason, 'ephemeral_workspace');

    // 2) GPU utilization >= 20% throttles
    const busyRes = await s.runIdleSleepConsolidatorPass(wsDir, null, {
      knowledgeHub: hub,
      hwProbeFn: () => ({ available: true, utilPct: 28, tempC: 55 }),
      idleGpuMsOverride: 120_000,
    });
    assert.equal(busyRes.skipped, true);
    assert.equal(busyRes.throttled, true);

    // 3) < 3 new items skips without calling GPU
    hub.recordSessionEpisode({
      workspaceRoot: wsDir,
      title: 'Single episode',
      summary: 'Only one item so far.',
      nowMs: Date.now() - 10_000,
    });
    let called = 0;
    const fewRes = await s.runIdleSleepConsolidatorPass(wsDir, null, {
      knowledgeHub: hub,
      listPitfallsFn: () => [],
      hwProbeFn: () => ({ available: true, utilPct: 4, tempC: 45 }),
      idleGpuMsOverride: 120_000,
      httpJsonFn: async () => {
        called += 1;
        return { ok: true, data: { message: { content: '{"instincts":[]}' } } };
      },
    });
    assert.equal(fewRes.skipped, true);
    assert.equal(fewRes.reason, 'insufficient_items');
    assert.equal(called, 0);

    // 4) Instant P0 preemption aborts in-flight consolidation
    hub.recordSessionEpisode({ workspaceRoot: wsDir, title: 'Ep 2', summary: 'Second episode.', nowMs: Date.now() - 9000 });
    hub.recordSessionEpisode({ workspaceRoot: wsDir, title: 'Ep 3', summary: 'Third episode.', nowMs: Date.now() - 8000 });

    const slowHttp = (_method, reqPath, _body, _timeout, _ep, reqOpts) => {
      if (reqPath === '/api/show') return Promise.resolve({ ok: true, data: { capabilities: [] } });
      return new Promise((resolvePromise) => {
        const sig = reqOpts?.signal;
        if (sig?.aborted) {
          resolvePromise({ ok: false, aborted: true, error: 'aborted' });
          return;
        }
        const onAbort = () => resolvePromise({ ok: false, aborted: true, error: 'aborted' });
        sig?.addEventListener?.('abort', onAbort, { once: true });
      });
    };

    const inFlight = s.runIdleSleepConsolidatorPass(wsDir, null, {
      knowledgeHub: hub,
      listPitfallsFn: () => [],
      hwProbeFn: () => ({ available: true, utilPct: 2, tempC: 42 }),
      idleGpuMsOverride: 120_000,
      httpJsonFn: slowHttp,
      groundingIndexOverride: { repoFiles: ['core/app.mjs'], symbols: ['runApp'] },
    });

    await new Promise((r) => setTimeout(r, 25));
    const tPreempt = Date.now();
    s.preempt('p0_user_turn', { leaseMs: 3000 });
    const abortedRes = await inFlight;
    const abortLatencyMs = Date.now() - tPreempt;

    assert.equal(abortedRes.aborted, true, 'In-flight sleep consolidation must abort on P0 preempt');
    assert.ok(abortLatencyMs < 500, `Abort must be immediate, got ${abortLatencyMs}ms`);

    // 5) Direct consolidateMemoryEpisodesLocally deduplicates against existing instincts and redacts secrets
    const fakeSkToken = ['sk', '1234567890abcdefghijklmno'].join('-');
    const directRes = await consolidateMemoryEpisodesLocally({
      episodes: [{ title: 'Secret safety', summary: 'Avoid leaking tokens in logs.' }],
      existingInstincts: ['Always validate session tokens before logging requests.'],
      groundingIndex: { repoFiles: ['core/app.mjs'], symbols: ['handleReq'] },
      httpJsonFn: async (_m, p) => {
        if (p === '/api/show') return { ok: true, data: { capabilities: [] } };
        return {
          ok: true,
          data: {
            message: {
              content: JSON.stringify({
                instincts: [
                  { pattern: 'Always validate session tokens before logging requests.', category: 'invariant' },
                  { pattern: `Never log token ${fakeSkToken} in core/app.mjs handleReq.`, category: 'pitfall' },
                ],
              }),
            },
          },
        };
      },
    });
    assert.equal(directRes.ok, true);
    assert.equal(directRes.candidates.length, 1);
    assert.equal(directRes.rejected.some((r) => r.reason === 'duplicate'), true);
    assert.equal(directRes.candidates[0].pattern.includes(fakeSkToken), false, 'Secrets must be redacted');
  } finally {
    releaseForegroundGpuLease();
    try { hub.close(); } catch {}
    try { fs.rmSync(wsDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }); } catch {}
    try { fs.rmSync(ephemeralWs, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }); } catch {}
    try { fs.rmSync(cacheDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }); } catch {}
  }
});
