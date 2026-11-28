import { makeTempDir, registerSuiteLifecycle } from './helpers/router-test-env.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { runSemanticMutationGuard } from '../core/cpu-mutation-guard.mjs';
import { checkAndRecordRead } from '../core/read-dedup.mjs';
import { detectSwarmExecutionRole, parseSwarmStatsFromTranscriptLines } from '../core/swarm-controller.mjs';
import { readOpenSpecDelta, upsertOpenSpecDelta } from '../core/reusable-blocks-specs.mjs';

registerSuiteLifecycle(test);

test('AUD-317, AUD-316, AUD-314: cpu-mutation-guard prioritizes code/package.json over 1500 support files, rejects bad explicitTestPath, and blocks sandbox recursion', () => {
  const wsDir = makeTempDir('amr-mut-317-');
  fs.writeFileSync(path.join(wsDir, 'package.json'), JSON.stringify({ type: 'module' }), 'utf8');
  const docsDir = path.join(wsDir, 'docs');
  fs.mkdirSync(docsDir, { recursive: true });
  for (let i = 0; i < 1600; i++) {
    fs.writeFileSync(path.join(docsDir, `note-${String(i).padStart(4, '0')}.txt`), `doc ${i}\n`, 'utf8');
  }
  const srcDir = path.join(wsDir, 'zzz-src');
  fs.mkdirSync(srcDir, { recursive: true });
  fs.writeFileSync(path.join(srcDir, 'helper.mjs'), 'export function addOne(x) { return x + 1; }\n', 'utf8');
  fs.writeFileSync(
    path.join(srcDir, 'calc.mjs'),
    "import { addOne } from './helper.mjs';\nexport function calc(x) { return x >= 1 ? addOne(x) : 0; }\n",
    'utf8'
  );
  const testsDir = path.join(wsDir, 'tests');
  fs.mkdirSync(testsDir, { recursive: true });
  fs.writeFileSync(
    path.join(testsDir, 'calc.test.mjs'),
    "import test from 'node:test';\nimport assert from 'node:assert/strict';\nimport { calc } from '../zzz-src/calc.mjs';\ntest('calc', () => { assert.equal(calc(1), 2); assert.equal(calc(0), 0); });\n",
    'utf8'
  );

  // AUD-314: inside AMR_MUTATION_SANDBOX=1, guard skips immediately
  const prevSandbox = process.env.AMR_MUTATION_SANDBOX;
  process.env.AMR_MUTATION_SANDBOX = '1';
  try {
    const skipped = runSemanticMutationGuard({ workspaceRoot: wsDir, filePath: 'zzz-src/calc.mjs' });
    assert.equal(skipped.ok, false);
    assert.equal(skipped.skippedInSandbox, true);
  } finally {
    if (prevSandbox === undefined) delete process.env.AMR_MUTATION_SANDBOX;
    else process.env.AMR_MUTATION_SANDBOX = prevSandbox;
  }

  // AUD-316: missing explicit testFilePath must NOT fall back to tests/calc.test.mjs
  const badExplicit = runSemanticMutationGuard({
    workspaceRoot: wsDir,
    filePath: 'zzz-src/calc.mjs',
    testFilePath: 'tests/nonexistent.test.mjs',
  });
  assert.equal(badExplicit.ok, false);
  assert.match(badExplicit.error, /тест|matching test/i);

  // AUD-317: code + package.json must still be copied even with 1600 support files ahead in BFS
  const okRes = runSemanticMutationGuard({
    workspaceRoot: wsDir,
    filePath: 'zzz-src/calc.mjs',
    maxMutants: 1,
    timeoutMs: 10000,
  });
  assert.equal(okRes.ok, true, okRes.error);
  assert.equal(okRes.killed, 1);
});

test('AUD-331: read-dedup handles out-of-bounds and fractional startLine without crashing in both paths', () => {
  const wsDir = makeTempDir('amr-dedup-331-');
  const fPath = path.join(wsDir, 'short.mjs');
  fs.writeFileSync(fPath, 'const a = 1;\nconst b = 2;\n', 'utf8');

  // Fractional startLine within range
  const fracRes = checkAndRecordRead({
    filePath: fPath,
    startLine: 1.7,
    endLine: 2.9,
    conversationId: 'conv-331',
    stepIdx: 1,
  });
  assert.equal(fracRes.allow, true);

  // Out-of-bounds on meta fast-path (after previous read populated entry)
  const oobFast = checkAndRecordRead({
    filePath: fPath,
    startLine: 999,
    endLine: 1050,
    conversationId: 'conv-331',
    stepIdx: 2,
  });
  assert.equal(oobFast.allow, true);
  assert.equal(oobFast.duplicate, false);

  // Out-of-bounds on cold full-read path
  const oobCold = checkAndRecordRead({
    filePath: fPath,
    startLine: 500,
    endLine: 600,
    conversationId: 'conv-331-cold',
    stepIdx: 1,
  });
  assert.equal(oobCold.allow, true);
  assert.equal(oobCold.duplicate, false);
});

test('AUD-346, AUD-345, AUD-347: swarm-controller bounds readSync, skips SYSTEM_SDK, and unwraps quoted tool args', () => {
  const tmpDir = makeTempDir('amr-swarm-345-');
  const trPath = path.join(tmpDir, 'transcript.jsonl');
  const lines = [
    JSON.stringify({
      type: 'SYSTEM_MESSAGE',
      source: 'SYSTEM_SDK',
      content: 'Rules quoting <swarm_worker> should never mark coordinator as worker.',
    }),
    JSON.stringify({
      type: 'ASSISTANT',
      tool_calls: [
        { name: 'swarm', args: { action: '"title"', title: '"Release Wave 2D"' } },
        { name: 'swarm', args: { action: '"add"', name: '"author"', n: '"2"', model: '"gemini-4-hydrogen-medium"', workspace: '"share"' } },
        { name: 'swarm', args: { action: '"model"', name: '"author-1"', model: '"gemini-4-neon-high"' } },
        { name: 'swarm', args: { action: '"channel"', op: '"create"', channel: '"dev-sync"' } },
      ],
    }),
  ];
  fs.writeFileSync(trPath, lines.join('\n') + '\n', 'utf8');

  const roleRes = detectSwarmExecutionRole({
    conversationId: 'conv-345-coord',
    workspaceRoot: tmpDir,
    transcriptPath: trPath,
  });
  assert.equal(roleRes.role, 'coordinator');

  const stats = parseSwarmStatsFromTranscriptLines(lines);
  assert.equal(stats.active, true);
  assert.equal(stats.title, 'Release Wave 2D');
  assert.equal(stats.totalSpawned, 2);
  assert.equal(stats.authors, 2);
  assert.equal(stats.modelSwitches, 1);
  assert.equal(stats.channelsCount, 1);
});

test('AUD-335 & AUD-336: reusable-blocks-specs atomically writes OpenSpec deltas and rejects corrupt metadata safely', () => {
  const wsDir = makeTempDir('amr-spec-335-');
  const cacheDir = makeTempDir('amr-spec-cache-');
  const up = upsertOpenSpecDelta({
    workspaceRoot: wsDir,
    cacheDir,
    slug: 'delta-auth',
    title: 'Auth Delta',
    phase: 'propose',
    content: '# Auth Spec\n- Guard tokens\n',
  });
  assert.equal(up.ok, true);
  const okRead = readOpenSpecDelta({ workspaceRoot: wsDir, cacheDir, slug: 'delta-auth' });
  assert.equal(okRead.ok, true);
  assert.equal(okRead.spec.slug, 'delta-auth');

  // Corrupt metadata JSON must return ok:false error instead of ok:true with spec:null
  const metaPath = up.mdPath.replace(/\.md$/, '.meta.json');
  fs.writeFileSync(metaPath, '{broken json', 'utf8');
  const corruptRead = readOpenSpecDelta({ workspaceRoot: wsDir, cacheDir, slug: 'delta-auth' });
  assert.equal(corruptRead.ok, false);
  assert.equal(corruptRead.error, 'corrupt_spec_meta');
});
