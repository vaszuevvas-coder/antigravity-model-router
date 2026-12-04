import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { makeTempDir, registerSuiteLifecycle } from './helpers/router-test-env.mjs';
import {
  applySwarmWorkerStateOverrides,
  detectSwarmExecutionRole,
  evaluateSwarmRoutingDirective,
  parseSwarmStatsFromTranscriptLines,
  resolveSwarmIsolationKey,
} from '../core/swarm-controller.mjs';

registerSuiteLifecycle(test);

function withTempCache(fn) {
  const prevCache = process.env.TUNNEL_CACHE_DIR;
  const cacheDir = makeTempDir('amr-w06-swarm-cache-');
  process.env.TUNNEL_CACHE_DIR = cacheDir;
  try {
    return fn(cacheDir);
  } finally {
    if (prevCache === undefined) delete process.env.TUNNEL_CACHE_DIR;
    else process.env.TUNNEL_CACHE_DIR = prevCache;
  }
}

test('AUD-354: peekSwarmSignalsFromTranscript reads entire file up to 96 KB without dropping line straddling byte 49,152', () => {
  withTempCache(() => {
    const wsDir = makeTempDir('amr-w06-354-ws-');

    // 1) Worker transcript (~55 KB): line 2 straddles byte offset 49,152
    const workerTx = path.join(wsDir, 'worker-straddle.jsonl');
    const padLine1 = JSON.stringify({
      type: 'SYSTEM_MESSAGE',
      source: 'SYSTEM_SDK',
      content: 'RepoMap ' + 'x'.repeat(48_900),
    });
    const straddleWorkerLine = JSON.stringify({
      type: 'SYSTEM_MESSAGE',
      source: 'SYSTEM',
      content:
        '<swarm_worker name="author-1">\nYour assignment (recorded on the board as #2 for @author-1): fix core/swarm-controller.mjs ' +
        'y'.repeat(600),
    });
    const tailLine = JSON.stringify({
      type: 'ASSISTANT',
      content: 'Starting work on assignment.',
    });
    const workerRaw = `${padLine1}\n${straddleWorkerLine}\n${tailLine}\n`;
    const workerBytes = Buffer.byteLength(workerRaw, 'utf8');
    assert.ok(workerBytes > 49_152 && workerBytes <= 98_304, `Expected 49152 < size <= 98304, got ${workerBytes}`);
    assert.ok(Buffer.byteLength(`${padLine1}\n`, 'utf8') < 49_152);
    assert.ok(Buffer.byteLength(`${padLine1}\n${straddleWorkerLine}\n`, 'utf8') > 49_152);
    fs.writeFileSync(workerTx, workerRaw, 'utf8');

    const workerRes = detectSwarmExecutionRole({
      conversationId: 'w06-354-worker',
      workspaceRoot: wsDir,
      transcriptPath: workerTx,
    });
    assert.equal(workerRes.role, 'swarm_worker');
    assert.equal(workerRes.workerKind, 'author');

    // 2) Coordinator transcript (~60 KB): swarm add tool call straddles byte 49,152
    const coordTx = path.join(wsDir, 'coord-straddle.jsonl');
    const straddleCoordLine = JSON.stringify({
      type: 'PLANNER_RESPONSE',
      content: 'Spawning swarm workers ' + 'z'.repeat(400),
      tool_calls: [{ name: 'swarm', args: { action: 'add', name: 'author-1', model: 'gemini-4-neon-medium' } }],
    });
    const tailPad = JSON.stringify({
      type: 'ASSISTANT',
      content: 'Monitoring workers ' + 'm'.repeat(8_000),
    });
    const coordRaw = `${padLine1}\n${straddleCoordLine}\n${tailPad}\n`;
    const coordBytes = Buffer.byteLength(coordRaw, 'utf8');
    assert.ok(coordBytes > 49_152 && coordBytes <= 98_304, `Expected 49152 < size <= 98304, got ${coordBytes}`);
    fs.writeFileSync(coordTx, coordRaw, 'utf8');

    const coordRes = detectSwarmExecutionRole({
      conversationId: 'w06-354-coord',
      workspaceRoot: wsDir,
      transcriptPath: coordTx,
      lastUserInput: 'Check worker progress',
    });
    assert.equal(coordRes.role, 'coordinator');

    // 3) Exact 98,304-byte boundary reads whole file without splitting
    const exactTx = path.join(wsDir, 'exact-96k.jsonl');
    const prefix96 = `${padLine1}\n${straddleWorkerLine}\n`;
    const baseTailObj = { type: 'ASSISTANT', content: '' };
    const overhead = Buffer.byteLength(`${prefix96}${JSON.stringify(baseTailObj)}\n`, 'utf8');
    const fillLen = 98_304 - overhead;
    assert.ok(fillLen > 0);
    const exactRaw = `${prefix96}${JSON.stringify({ type: 'ASSISTANT', content: 'q'.repeat(fillLen) })}\n`;
    assert.equal(Buffer.byteLength(exactRaw, 'utf8'), 98_304);
    fs.writeFileSync(exactTx, exactRaw, 'utf8');

    const exactRes = detectSwarmExecutionRole({
      conversationId: 'w06-354-exact96k',
      workspaceRoot: wsDir,
      transcriptPath: exactTx,
    });
    assert.equal(exactRes.role, 'swarm_worker');

    // 4) > 98,304-byte transcript still detects head + tail signals within bounded 96 KB budget
    const hugeTx = path.join(wsDir, 'huge-120k.jsonl');
    const headWorkerLine = JSON.stringify({
      type: 'SYSTEM_MESSAGE',
      source: 'SYSTEM',
      content: '<swarm_worker name="author-9">\nYour assignment (recorded on the board as #1 for @author-9): fix tests',
    });
    const middlePad = JSON.stringify({ type: 'ASSISTANT', content: 'p'.repeat(115_000) });
    const hugeTail = JSON.stringify({ type: 'ASSISTANT', content: 'Still running checks.' });
    const hugeRaw = `${headWorkerLine}\n${middlePad}\n${hugeTail}\n`;
    assert.ok(Buffer.byteLength(hugeRaw, 'utf8') > 98_304);
    fs.writeFileSync(hugeTx, hugeRaw, 'utf8');

    const hugeRes = detectSwarmExecutionRole({
      conversationId: 'w06-354-huge',
      workspaceRoot: wsDir,
      transcriptPath: hugeTx,
    });
    assert.equal(hugeRes.role, 'swarm_worker');
    assert.equal(hugeRes.workerKind, 'author');
  });
});

test('AUD-351: author transcript mentioning "for @verifier" stays author, while anchored verifier assignment stays verifier', () => {
  withTempCache((cacheDir) => {
    const wsDir = makeTempDir('amr-w06-351-ws-');

    // 1) Author brief + follow-up mentioning "for @verifier" must remain author
    const authorTx = path.join(wsDir, 'author-mentions-verifier.jsonl');
    fs.writeFileSync(
      authorTx,
      [
        JSON.stringify({
          type: 'SYSTEM_MESSAGE',
          source: 'SYSTEM',
          content:
            '<swarm_worker name="author-1">\nYour assignment (recorded on the board as #2 for @author-1): fix parser and leave summary for @verifier',
        }),
        JSON.stringify({
          type: 'USER_INPUT',
          content: 'Diff ready for @verifier once tests pass.',
        }),
      ].join('\n') + '\n',
      'utf8'
    );

    const authorRes = detectSwarmExecutionRole({
      conversationId: 'w06-351-author',
      workspaceRoot: wsDir,
      transcriptPath: authorTx,
    });
    assert.equal(authorRes.role, 'swarm_worker');
    assert.equal(authorRes.workerKind, 'author');

    const authorDir = evaluateSwarmRoutingDirective({
      state: { swarmMode: 'auto_xl' },
      swarmCtx: authorRes,
      cacheDir,
    });
    assert.match(authorDir.directiveEn, /\[Swarm Author Guard\]/);
    assert.doesNotMatch(authorDir.directiveEn, /\[Swarm Verifier Guard\]/);

    // 2) Anchored board assignment for @verifier / @verifier-1 / @qa-2 must still classify as verifier
    for (const [cid, handle] of [
      ['w06-351-ver0', '@verifier'],
      ['w06-351-ver1', '@verifier-1'],
      ['w06-351-qa2', '@qa-2'],
    ]) {
      const verTx = path.join(wsDir, `${cid}.jsonl`);
      fs.writeFileSync(
        verTx,
        JSON.stringify({
          type: 'SYSTEM_MESSAGE',
          source: 'SYSTEM',
          content: `<swarm_worker name="${handle.slice(1)}">\nYour assignment (recorded on the board as #5 for ${handle}): inspect diffs and run test suite.`,
        }) + '\n',
        'utf8'
      );
      const verRes = detectSwarmExecutionRole({
        conversationId: cid,
        workspaceRoot: wsDir,
        transcriptPath: verTx,
      });
      assert.equal(verRes.role, 'swarm_worker');
      assert.equal(verRes.workerKind, 'verifier', `Expected verifier for ${handle}`);
    }
  });
});

test('AUD-353: pinSwarmRole updates stale author workerKind when brief promotes worker to verifier, narrator, or monitor', () => {
  withTempCache((cacheDir) => {
    const wsDir = makeTempDir('amr-w06-353-ws-');

    // 1) Verifier promotion persisted across subsequent bare hooks
    const verCid = 'w06-353-verifier';
    const turn1 = detectSwarmExecutionRole({
      conversationId: verCid,
      workspaceRoot: wsDir,
      systemPrompt: '<swarm_worker name="verifier-1"/>',
      lastUserInput: '',
    });
    assert.equal(turn1.role, 'swarm_worker');
    assert.equal(turn1.workerKind, 'author');

    const turn2 = detectSwarmExecutionRole({
      conversationId: verCid,
      workspaceRoot: wsDir,
      systemPrompt: '',
      lastUserInput: 'You are the verifier for this swarm. Only job is to check diffs.',
    });
    assert.equal(turn2.role, 'swarm_worker');
    assert.equal(turn2.workerKind, 'verifier');

    // Subsequent hook (e.g. PreToolUse) without brief in payload must keep 'verifier' from updated pin
    const turn3 = detectSwarmExecutionRole({
      conversationId: verCid,
      workspaceRoot: wsDir,
      toolName: 'read_file',
    });
    assert.equal(turn3.role, 'swarm_worker');
    assert.equal(turn3.workerKind, 'verifier');

    const rolesDoc = JSON.parse(fs.readFileSync(path.join(cacheDir, 'swarm-roles.json'), 'utf8'));
    const verKey = resolveSwarmIsolationKey({ conversationId: verCid, workspaceRoot: wsDir });
    assert.equal(rolesDoc.roles?.[verKey]?.workerKind, 'verifier');

    // 2) Narrator & monitor promotions persist and retain context-offload overrides on follow-up hooks
    for (const [cid, sysMsg, expectedKind] of [
      ['w06-353-narrator', "You are this swarm's narrator. Load the swarm_narrator skill.", 'narrator'],
      ['w06-353-monitor', "You are this swarm's stall monitor. Load the swarm_monitor skill.", 'monitor'],
    ]) {
      detectSwarmExecutionRole({
        conversationId: cid,
        workspaceRoot: wsDir,
        systemPrompt: `<swarm_worker name="${expectedKind}"/>`,
      });
      const promoted = detectSwarmExecutionRole({
        conversationId: cid,
        workspaceRoot: wsDir,
        systemPrompt: sysMsg,
      });
      assert.equal(promoted.workerKind, expectedKind);

      const followUp = detectSwarmExecutionRole({
        conversationId: cid,
        workspaceRoot: wsDir,
        toolName: 'read_board',
      });
      assert.equal(followUp.role, 'swarm_worker');
      assert.equal(followUp.workerKind, expectedKind);

      const overridden = applySwarmWorkerStateOverrides({ repoMap: true, blastRadius: true }, followUp);
      assert.equal(overridden.repoMap, false);
      assert.equal(overridden.blastRadius, false);
    }
  });
});

test('AUD-350: standalone prompts mentioning quota terms never poison combo-cooldowns.json or emit Swarm Quota Failover on auto_all / XL', () => {
  withTempCache((cacheDir) => {
    const cooldownPath = path.join(cacheDir, 'combo-cooldowns.json');
    const scenarios = [
      {
        label: 'auto_all + M',
        state: { swarmMode: 'auto_all', swarmQuotaFailover: true },
        grade: 'M',
        matchedFilesCount: 2,
        subsystemHits: 1,
      },
      {
        label: 'auto_xl + XL',
        state: { swarmMode: 'auto_xl', swarmQuotaFailover: true },
        grade: 'XL',
        matchedFilesCount: 6,
        subsystemHits: 3,
      },
      {
        label: 'always_ask + L',
        state: { swarmMode: 'always_ask', swarmQuotaFailover: true },
        grade: 'L',
        matchedFilesCount: 4,
        subsystemHits: 2,
      },
      {
        label: 'aggressive_l + L',
        state: { swarmMode: 'aggressive_l', swarmQuotaFailover: true },
        grade: 'L',
        matchedFilesCount: 4,
        subsystemHits: 2,
      },
    ];

    for (const sc of scenarios) {
      const swarmCtx = detectSwarmExecutionRole({
        conversationId: `w06-350-${sc.label.replace(/\W+/g, '-')}`,
        workspaceRoot: cacheDir,
        lastUserInput: 'Refactor core/quota-pacer.mjs to handle quota limit, quota_exhausted, and resource_exhausted errors cleanly',
      });
      assert.equal(swarmCtx.role, 'standalone', sc.label);
      assert.equal(swarmCtx.hasQuotaSignal, true, sc.label);

      const res = evaluateSwarmRoutingDirective({
        state: sc.state,
        grade: sc.grade,
        matchedFilesCount: sc.matchedFilesCount,
        subsystemHits: sc.subsystemHits,
        isReadOnlyQuestion: false,
        swarmCtx,
        cacheDir,
      });
      assert.equal(res.shouldActivateSwarm, true, `${sc.label} still suggests swarm protocol`);
      assert.doesNotMatch(res.directiveEn, /\[Swarm Quota Failover Active\]/, `${sc.label} must not emit failover directive`);
      assert.equal(fs.existsSync(cooldownPath), false, `${sc.label} must not write combo-cooldowns.json`);
    }

    // Active coordinator MUST still record cooldown and emit failover directive
    const coordRes = evaluateSwarmRoutingDirective({
      state: { swarmMode: 'auto_xl', swarmQuotaFailover: true },
      grade: 'XL',
      matchedFilesCount: 5,
      subsystemHits: 3,
      isReadOnlyQuestion: false,
      swarmCtx: { role: 'coordinator', hasQuotaSignal: true },
      cacheDir,
    });
    assert.match(coordRes.directiveEn, /\[Swarm Quota Failover Active\]/);
    assert.equal(fs.existsSync(cooldownPath), true);
  });
});

test('AUD-352: parseSwarmStatsFromTranscriptLines keeps authors mentioning @verifier classified as authors', () => {
  const stats = parseSwarmStatsFromTranscriptLines([
    JSON.stringify({
      type: 'PLANNER_RESPONSE',
      tool_calls: [
        {
          name: 'swarm',
          args: {
            action: 'add',
            name: 'author-1',
            model: 'gemini-4-neon-medium',
            workspace: 'share',
            brief: 'Edit parser.mjs and @mention @verifier when done.',
          },
        },
        {
          name: 'swarm',
          args: {
            action: 'add',
            name: 'core-worker',
            model: 'gemini-4-hydrogen-medium',
            workspace: 'share',
            brief: 'Fix cache bug and leave a handoff note for @verifier.',
          },
        },
        {
          name: 'swarm',
          args: {
            action: 'add',
            name: 'verifier-1',
            model: 'gemini-4-neon-high',
            workspace: 'inherit',
            brief: 'Inspect diffs from @author-1 and @core-worker.',
          },
        },
        {
          name: 'swarm',
          args: {
            action: 'add',
            name: 'w-custom-check',
            model: 'gemini-4-neon-high',
            workspace: 'inherit',
            brief: 'You are the verifier for this swarm. Only job is to check diffs.',
          },
        },
      ],
    }),
  ]);

  assert.equal(stats.active, true);
  assert.equal(stats.totalSpawned, 4);
  assert.equal(stats.authors, 2);
  assert.equal(stats.verifiers, 2);
  assert.equal(stats.members.find((m) => m.name === 'author-1')?.role, 'author');
  assert.equal(stats.members.find((m) => m.name === 'core-worker')?.role, 'author');
  assert.equal(stats.members.find((m) => m.name === 'verifier-1')?.role, 'verifier');
  assert.equal(stats.members.find((m) => m.name === 'w-custom-check')?.role, 'verifier');
});
