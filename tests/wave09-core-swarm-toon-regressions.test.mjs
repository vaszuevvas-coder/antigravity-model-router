import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { makeTempDir, registerSuiteLifecycle } from './helpers/router-test-env.mjs';
import {
  detectSwarmExecutionRole,
  evaluateSwarmRoutingDirective,
  pinSwarmRole,
  resolveSwarmIsolationKey,
} from '../core/swarm-controller.mjs';
import { recordComboProviderCooldown } from '../core/quota-pacer.mjs';
import { crushJsonArrayToToon } from '../core/toon-formatter.mjs';
import { crushStructuredPayload } from '../core/cpu-log-json-compressor.mjs';

registerSuiteLifecycle(test);

test('AUD-346: coordinator board notifications and <USER_REQUEST> quoting <swarm_worker> never hijack role to swarm_worker', () => {
  const prevCache = process.env.TUNNEL_CACHE_DIR;
  const cacheDir = makeTempDir('amr-w09-346-cache-');
  const wsDir = makeTempDir('amr-w09-346-ws-');
  process.env.TUNNEL_CACHE_DIR = cacheDir;

  try {
    // 1) Active coordinator receives SYSTEM_MESSAGE board notification when worker posts
    const coordCid = 'coord-live-board-346';
    const coordTx = path.join(wsDir, 'coord-board.jsonl');
    fs.writeFileSync(
      coordTx,
      [
        JSON.stringify({
          type: 'USER_INPUT',
          source: 'USER_EXPLICIT',
          content: '<USER_REQUEST>/swarm run parallel audit</USER_REQUEST>',
        }),
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          tool_calls: [
            { name: 'swarm', args: { action: '"title"', title: '"Audit Wave"' } },
            { name: 'swarm', args: { action: '"add"', name: '"verifier"', model: '"gemini-4-neon-medium"' } },
          ],
        }),
        JSON.stringify({
          type: 'SYSTEM_MESSAGE',
          source: 'SYSTEM',
          content:
            '<SYSTEM_MESSAGE>\n[Message] timestamp=2026-12-02T20:00:00Z sender=w-ver priority=MESSAGE_PRIORITY_HIGH content=[swarm] new board message #5\n</SYSTEM_MESSAGE>',
        }),
      ].join('\n') + '\n',
      'utf8'
    );

    const coordKey = resolveSwarmIsolationKey({ conversationId: coordCid, workspaceRoot: wsDir });
    pinSwarmRole(coordKey, 'coordinator', '');

    const coordRes = detectSwarmExecutionRole({
      conversationId: coordCid,
      workspaceRoot: wsDir,
      transcriptPath: coordTx,
      lastUserInput: 'Check verifier status',
    });
    assert.equal(coordRes.role, 'coordinator');

    // Verify swarm-roles.json was NOT overwritten with swarm_worker
    const rolesDoc = JSON.parse(fs.readFileSync(path.join(cacheDir, 'swarm-roles.json'), 'utf8'));
    assert.equal(rolesDoc.roles?.[coordKey]?.role, 'coordinator');

    // 1b) Pinned coordinator with ONLY board notification in transcript window stays coordinator
    const pinnedOnlyCid = 'coord-pinned-only-346';
    const pinnedOnlyKey = resolveSwarmIsolationKey({ conversationId: pinnedOnlyCid, workspaceRoot: wsDir });
    pinSwarmRole(pinnedOnlyKey, 'coordinator', '');
    const boardOnlyTx = path.join(wsDir, 'board-only.jsonl');
    fs.writeFileSync(
      boardOnlyTx,
      JSON.stringify({
        type: 'SYSTEM_MESSAGE',
        source: 'SYSTEM',
        content: '[Message] sender=w1 content=[swarm] new board message #19',
      }) + '\n',
      'utf8'
    );
    const pinnedOnlyRes = detectSwarmExecutionRole({
      conversationId: pinnedOnlyCid,
      workspaceRoot: wsDir,
      transcriptPath: boardOnlyTx,
    });
    assert.equal(pinnedOnlyRes.role, 'coordinator');

    // 2) Main user chat without source:'USER_EXPLICIT' whose <USER_REQUEST> discusses <swarm_worker> stays standalone
    const userCid = 'main-user-quote-346';
    const userKey = resolveSwarmIsolationKey({ conversationId: userCid, workspaceRoot: wsDir });
    const userTx = path.join(wsDir, 'user-quote.jsonl');
    fs.writeFileSync(
      userTx,
      JSON.stringify({
        type: 'USER_INPUT',
        content: '<USER_REQUEST>Please debug why <swarm_worker name="author-1"> gets detected in main chat</USER_REQUEST>',
      }) + '\n',
      'utf8'
    );
    const userRes = detectSwarmExecutionRole({
      conversationId: userCid,
      workspaceRoot: wsDir,
      transcriptPath: userTx,
      lastUserInput: 'Fix swarm role detection',
    });
    assert.equal(userRes.role, 'standalone');
    const rolesAfterUser = JSON.parse(fs.readFileSync(path.join(cacheDir, 'swarm-roles.json'), 'utf8'));
    assert.equal(Object.hasOwn(rolesAfterUser.roles || {}, userKey), false);

    // 3) Real swarm worker (no USER_EXPLICIT / <USER_REQUEST> / coordinator pin / admin call) still detects board wakeup
    const workerWakeRes = detectSwarmExecutionRole({
      conversationId: 'real-worker-step0-346',
      workspaceRoot: wsDir,
      transcriptPath: boardOnlyTx,
    });
    assert.equal(workerWakeRes.role, 'swarm_worker');

    // 4) Real swarm worker with <swarm_worker> tag spawning a helper stays swarm_worker
    const helperWorkerTx = path.join(wsDir, 'worker-with-helper.jsonl');
    fs.writeFileSync(
      helperWorkerTx,
      [
        JSON.stringify({
          type: 'SYSTEM_MESSAGE',
          source: 'SYSTEM',
          content: '<swarm_worker name="author-1">\nYour assignment (recorded on the board as #2 for @author-1): fix core.',
        }),
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          tool_calls: [{ name: 'swarm', args: { action: '"add"', name: '"helper-1"' } }],
        }),
      ].join('\n') + '\n',
      'utf8'
    );
    const helperWorkerRes = detectSwarmExecutionRole({
      conversationId: 'worker-helper-346',
      workspaceRoot: wsDir,
      transcriptPath: helperWorkerTx,
    });
    assert.equal(helperWorkerRes.role, 'swarm_worker');

    // 5) Real swarm worker whose SYSTEM_MESSAGE brief quotes <USER_REQUEST> still resolves as swarm_worker
    const briefQuotingUserReqTx = path.join(wsDir, 'worker-brief-user-req.jsonl');
    fs.writeFileSync(
      briefQuotingUserReqTx,
      JSON.stringify({
        type: 'SYSTEM_MESSAGE',
        source: 'SYSTEM',
        content:
          '<swarm_worker name="author-2">\nYour assignment (recorded on the board as #7 for @author-2): guard <USER_REQUEST> parsing in core/swarm-controller.mjs.',
      }) + '\n',
      'utf8'
    );
    const briefQuotingUserReqRes = detectSwarmExecutionRole({
      conversationId: 'worker-brief-userreq-346',
      workspaceRoot: wsDir,
      transcriptPath: briefQuotingUserReqTx,
    });
    assert.equal(briefQuotingUserReqRes.role, 'swarm_worker');
    assert.equal(briefQuotingUserReqRes.workerKind, 'author');

    // 6) Step-0 worker whose SYSTEM_SDK SessionStart/Auto-Handoff mentions <USER_REQUEST> still detects board wakeup
    const sdkHandoffWakeTx = path.join(wsDir, 'worker-sdk-handoff-wake.jsonl');
    fs.writeFileSync(
      sdkHandoffWakeTx,
      [
        JSON.stringify({
          type: 'SYSTEM_MESSAGE',
          source: 'SYSTEM_SDK',
          content: '## Auto-Handoff\n- Recent tasks: fix <USER_REQUEST> detection in swarm-controller.mjs',
        }),
        JSON.stringify({
          type: 'SYSTEM_MESSAGE',
          source: 'SYSTEM',
          content: '[Message] sender=coord-1 content=[swarm] new board message #2',
        }),
      ].join('\n') + '\n',
      'utf8'
    );
    const sdkHandoffWakeRes = detectSwarmExecutionRole({
      conversationId: 'worker-sdk-wake-346',
      workspaceRoot: wsDir,
      transcriptPath: sdkHandoffWakeTx,
    });
    assert.equal(sdkHandoffWakeRes.role, 'swarm_worker');
  } finally {
    if (prevCache === undefined) delete process.env.TUNNEL_CACHE_DIR;
    else process.env.TUNNEL_CACHE_DIR = prevCache;
  }
});

test('AUD-348: swarmEnded unwraps quoted args.n, respects tasks.length precedence, and tracks live member names across duplicate & group kills', () => {
  const prevCache = process.env.TUNNEL_CACHE_DIR;
  const cacheDir = makeTempDir('amr-w09-348-cache-');
  const wsDir = makeTempDir('amr-w09-348-ws-');
  process.env.TUNNEL_CACHE_DIR = cacheDir;

  try {
    // 1) Quoted n: '"2"' -> killing only author-1 must NOT end swarm while author-2 is active
    const partialKillTx = path.join(wsDir, 'partial-kill.jsonl');
    fs.writeFileSync(
      partialKillTx,
      [
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          tool_calls: [{ name: 'swarm', args: { action: '"add"', name: '"author"', n: '"2"' } }],
        }),
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          tool_calls: [{ name: 'swarm', args: { action: '"kill"', name: '"author-1"' } }],
        }),
      ].join('\n') + '\n',
      'utf8'
    );
    const stillActive = detectSwarmExecutionRole({
      conversationId: 'coord-partial-348',
      workspaceRoot: wsDir,
      transcriptPath: partialKillTx,
      lastUserInput: 'Check remaining worker',
    });
    assert.equal(stillActive.role, 'coordinator');

    // 2) Duplicate kill of author-1 must STILL NOT end swarm while author-2 is alive
    const dupKillTx = path.join(wsDir, 'dup-kill.jsonl');
    fs.writeFileSync(
      dupKillTx,
      [
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          tool_calls: [{ name: 'swarm', args: { action: '"add"', name: '"author"', n: '"2"' } }],
        }),
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          tool_calls: [
            { name: 'swarm', args: { action: '"kill"', name: '"author-1"' } },
            { name: 'swarm', args: { action: '"kill"', name: '"author-1"' } },
          ],
        }),
      ].join('\n') + '\n',
      'utf8'
    );
    const afterDupKill = detectSwarmExecutionRole({
      conversationId: 'coord-dup-348',
      workspaceRoot: wsDir,
      transcriptPath: dupKillTx,
      lastUserInput: 'Wait for author-2',
    });
    assert.equal(afterDupKill.role, 'coordinator');

    // 3) Group kill by base name ('"author"') kills both author-1 and author-2 -> swarmEnded=true -> standalone
    const groupKillTx = path.join(wsDir, 'group-kill.jsonl');
    fs.writeFileSync(
      groupKillTx,
      [
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          tool_calls: [{ name: 'swarm', args: { action: '"add"', name: '"author"', n: '"2"' } }],
        }),
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          tool_calls: [{ name: 'swarm', args: { action: '"kill"', name: '"author"' } }],
        }),
      ].join('\n') + '\n',
      'utf8'
    );
    const afterGroupKill = detectSwarmExecutionRole({
      conversationId: 'coord-group-348',
      workspaceRoot: wsDir,
      transcriptPath: groupKillTx,
      lastUserInput: 'Back to normal work',
    });
    assert.equal(afterGroupKill.role, 'standalone');

    // 4) tasks array takes precedence over truthy string n: '"1"'
    const tasksTx = path.join(wsDir, 'tasks-precedence.jsonl');
    fs.writeFileSync(
      tasksTx,
      [
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          tool_calls: [
            { name: 'swarm', args: { action: '"add"', name: '"shard"', n: '"1"', tasks: ['slice-a', 'slice-b'] } },
          ],
        }),
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          tool_calls: [{ name: 'swarm', args: { action: '"kill"', name: '"shard-1"' } }],
        }),
      ].join('\n') + '\n',
      'utf8'
    );
    const tasksStillActive = detectSwarmExecutionRole({
      conversationId: 'coord-tasks-348',
      workspaceRoot: wsDir,
      transcriptPath: tasksTx,
      lastUserInput: 'Check shard-2',
    });
    assert.equal(tasksStillActive.role, 'coordinator');

    fs.appendFileSync(
      tasksTx,
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        tool_calls: [{ name: 'swarm', args: { action: '"kill"', name: '"shard-2"' } }],
      }) + '\n',
      'utf8'
    );
    const tasksEnded = detectSwarmExecutionRole({
      conversationId: 'coord-tasks-348',
      workspaceRoot: wsDir,
      transcriptPath: tasksTx,
      lastUserInput: 'All shards finished, summarize',
    });
    assert.equal(tasksEnded.role, 'standalone');
  } finally {
    if (prevCache === undefined) delete process.env.TUNNEL_CACHE_DIR;
    else process.env.TUNNEL_CACHE_DIR = prevCache;
  }
});

test('AUD-347: ended coordinator with board tool calls returns to standalone instead of swarm_worker', () => {
  const prevCache = process.env.TUNNEL_CACHE_DIR;
  const cacheDir = makeTempDir('amr-w09-347-cache-');
  const wsDir = makeTempDir('amr-w09-347-ws-');
  process.env.TUNNEL_CACHE_DIR = cacheDir;

  try {
    const cid = 'coord-board-ended-347';
    const key = resolveSwarmIsolationKey({ conversationId: cid, workspaceRoot: wsDir });
    pinSwarmRole(key, 'coordinator', '');

    const endedWithBoardTx = path.join(wsDir, 'ended-coord-board.jsonl');
    fs.writeFileSync(
      endedWithBoardTx,
      [
        JSON.stringify({
          type: 'USER_INPUT',
          source: 'USER_EXPLICIT',
          content: '<USER_REQUEST>/swarm run fix wave</USER_REQUEST>',
        }),
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          tool_calls: [
            { name: 'swarm', args: { action: 'add', name: 'author-1' } },
            { name: 'post_message', args: { message: 'Check status' } },
            { name: 'read_board', args: {} },
            { name: 'swarm_wait', args: {} },
          ],
        }),
        JSON.stringify({
          type: 'SYSTEM_MESSAGE',
          source: 'SYSTEM',
          content: '[Message] sender=author-1 content=[swarm] new board message #4',
        }),
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          tool_calls: [{ name: 'swarm', args: { action: 'kill', name: 'author-1' } }],
        }),
      ].join('\n') + '\n',
      'utf8'
    );

    const nextTurn = detectSwarmExecutionRole({
      conversationId: cid,
      workspaceRoot: wsDir,
      transcriptPath: endedWithBoardTx,
      lastUserInput: 'Now update README documentation',
    });
    assert.equal(nextTurn.role, 'standalone');
    assert.equal(nextTurn.workerKind, '');

    // Verify coordinator pin was cleared and NOT replaced with swarm_worker
    const rolesPath = path.join(cacheDir, 'swarm-roles.json');
    if (fs.existsSync(rolesPath)) {
      const rolesDoc = JSON.parse(fs.readFileSync(rolesPath, 'utf8'));
      assert.equal(Object.hasOwn(rolesDoc.roles || {}, key), false);
    }

    // Real worker without swarm admin calls using board tools still resolves to swarm_worker
    const workerBoardTx = path.join(wsDir, 'worker-board-only.jsonl');
    fs.writeFileSync(
      workerBoardTx,
      JSON.stringify({
        type: 'PLANNER_RESPONSE',
        tool_calls: [{ name: 'post_message', args: { message: '@verifier ready' } }],
      }) + '\n',
      'utf8'
    );
    const workerRes = detectSwarmExecutionRole({
      conversationId: 'worker-board-347',
      workspaceRoot: wsDir,
      transcriptPath: workerBoardTx,
    });
    assert.equal(workerRes.role, 'swarm_worker');
  } finally {
    if (prevCache === undefined) delete process.env.TUNNEL_CACHE_DIR;
    else process.env.TUNNEL_CACHE_DIR = prevCache;
  }
});

test('AUD-349: swarm quota failover never emits local_ollama when all cloud buckets are cooling and gpuEnabled is true', () => {
  const cacheDir = makeTempDir('amr-w09-349-cache-');
  const now = Date.now();
  for (const model of ['gemini-helium-medium', 'gemini-helium-high', 'gemini-4-neon-medium', 'gemini-4-hydrogen-medium', 'gemini-4-hydrogen-high']) {
    recordComboProviderCooldown({
      modelOrTier: model,
      reason: 'quota_429',
      cooldownMs: 120_000,
      cacheDir,
      nowMs: now,
    });
  }

  const workerFailover = evaluateSwarmRoutingDirective({
    state: { swarmMode: 'auto_xl', swarmQuotaFailover: true, gpuEnabled: true, subscriptionTier: 'ultra' },
    grade: 'XL',
    matchedFilesCount: 5,
    swarmCtx: { role: 'swarm_worker', workerKind: 'author', hasQuotaSignal: true },
    cacheDir,
  });
  assert.equal(workerFailover.shouldActivateSwarm, true);
  assert.doesNotMatch(workerFailover.directiveEn, /local_ollama/i);
  assert.match(workerFailover.directiveEn, /swarm\{action:"model",\s*model:"gemini-(?:helium|4-(?:hydrogen|neon))-(?:medium|high)"\}/);
  assert.match(workerFailover.directiveEn, /cooling down/i);

  const coordFailover = evaluateSwarmRoutingDirective({
    state: { swarmMode: 'auto_xl', swarmQuotaFailover: true, gpuEnabled: true, subscriptionTier: 'ultra' },
    grade: 'XL',
    matchedFilesCount: 5,
    swarmCtx: { role: 'coordinator', hasQuotaSignal: true },
    cacheDir,
  });
  assert.equal(coordFailover.shouldActivateSwarm, true);
  assert.doesNotMatch(coordFailover.directiveEn, /local_ollama/i);
  assert.match(coordFailover.directiveEn, /swarm\{action:"model",\s*name:"<worker>",\s*model:"gemini-(?:helium|4-(?:hydrogen|neon))-(?:medium|high)"\}/);
  assert.match(coordFailover.directiveEn, /cooling down/i);
});

test('AUD-355: crushJsonArrayToToon rejects non-plain objects, 0-column arrays, and heterogeneous object arrays without data loss', () => {
  // 1) Non-plain objects (Date, Map, Set, RegExp, Error) must fail closed
  const nonPlainArrays = [
    Array.from({ length: 6 }, (_, i) => new Date(Date.UTC(2026, 0, i + 1))),
    Array.from({ length: 5 }, (_, i) => new Map([[`k${i}`, i]])),
    Array.from({ length: 5 }, (_, i) => new Set([i, i + 1])),
    Array.from({ length: 5 }, (_, i) => new RegExp(`pat_${i}`, 'i')),
    Array.from({ length: 5 }, (_, i) => new Error(`boom_${i}`)),
  ];
  for (const arr of nonPlainArrays) {
    const res = crushJsonArrayToToon(arr);
    assert.equal(res.ok, false);
    assert.equal(res.wasCrushed, false);
  }

  // 2) Empty plain objects (columns.length === 0) must not produce a 0-column TOON table
  const emptyObjs = Array.from({ length: 6 }, () => ({}));
  const emptyRes = crushJsonArrayToToon(emptyObjs);
  assert.equal(emptyRes.ok, false);
  assert.equal(emptyRes.wasCrushed, false);

  // 3) Heterogeneous array of >=4 plain objects must NOT silently drop distinct-schema rows
  const hetero = Array.from({ length: 12 }, (_, i) => ({
    [`uniqueKey_${i}`]: `value_${i}_payload_data`,
    [`extraField_${i}`]: i * 100,
  }));
  const heteroToon = crushJsonArrayToToon(hetero);
  assert.equal(heteroToon.ok, false);
  assert.equal(heteroToon.wasCrushed, false);

  const rawHetero = JSON.stringify(hetero);
  const autoCrush = crushStructuredPayload(rawHetero, { format: 'auto' });
  const toonCrush = crushStructuredPayload(rawHetero, { format: 'toon' });
  assert.equal(autoCrush.wasCrushed, false);
  assert.equal(toonCrush.wasCrushed, false);
  assert.notEqual(toonCrush.format, 'toon');
  for (let i = 0; i < 12; i++) {
    assert.ok(toonCrush.crushed.includes(`uniqueKey_${i}`), `distinct key uniqueKey_${i} must not be dropped`);
  }

  // 4) Homogeneous plain objects (including null-prototype) still crush cleanly and preserve anomalies
  const homo = Array.from({ length: 10 }, (_, i) => {
    const row = Object.create(null);
    row.id = i + 1;
    row.service = `svc-${i % 3}`;
    row.status = i === 7 ? 503 : 200;
    row.ok = i !== 7;
    if (i === 7) row.error = 'Service Unavailable';
    return row;
  });
  const homoRes = crushJsonArrayToToon(homo, { sampleKeep: 2 });
  assert.equal(homoRes.ok, true);
  assert.equal(homoRes.wasCrushed, true);
  assert.equal(homoRes.anomaliesKept, 1);
  assert.match(homoRes.toon, /Service Unavailable/);
});
