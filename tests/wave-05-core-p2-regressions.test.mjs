import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { makeTempDir, registerSuiteLifecycle } from './helpers/router-test-env.mjs';
import {
  dispatchIpcRoute,
  executeMcpTool,
  registerDaemonWorkspace,
  scheduleBackgroundGpuWarm,
  scheduleDebouncedFileReindex,
} from '../core/ram-memory-mcp.mjs';
import { RamMemoryEngine } from '../core/ram-memory-engine.mjs';
import {
  buildAdaptive3DOptionsBlueprint,
  compileUserIntentToTechSpec,
  estimateTaskGradeAndThinkingBudget,
  resolveAutoSpecMode,
  resolveAutoSpecOutput,
} from '../core/tool-pruner.mjs';
import {
  LEGACY_DEFAULT_COMPACTION_THRESHOLD,
  LEGACY_READ_DEDUP_STEP_GAP,
  LEGACY_READ_DEDUP_WINDOW_MS,
  LEGACY_REPOMAP_MAX_CHARS,
  evaluateSelectorMatchForTask,
  normalizeModelProfile,
  resolveAdaptiveRepoMapMaxChars,
  resolveEffectiveCompactionThreshold,
  resolveReadDedupPolicy,
  resolveRepoMapMaxChars,
} from '../core/model-profile.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

registerSuiteLifecycle(test);

function normWsKeyLocal(p) {
  const abs = path.resolve(p);
  return process.platform === 'win32' ? abs.toLowerCase() : abs;
}

async function waitFor(predicate, timeoutMs = 800, intervalMs = 15) {
  const start = Date.now();
  while (Date.now() - start < timeoutMs) {
    if (predicate()) return true;
    await new Promise((r) => setTimeout(r, intervalMs));
  }
  return Boolean(predicate());
}

test('AUD-081: scheduleBackgroundGpuWarm passes wsAbsRoot to indexSkillVectors for workspace-scoped skills', async () => {
  const tmpWs = makeTempDir('amr-aud081-');
  const absRoot = path.resolve(tmpWs);
  registerDaemonWorkspace(absRoot, { allowEphemeralTest: true });

  const capturedSkillCalls = [];
  const gpuCfg = { gpuEnabled: true, gpuSemanticSearch: true, gpuEmbedModel: 'qwen3-embedding:4b' };

  scheduleBackgroundGpuWarm(absRoot, 10, {
    bypassCooldown: true,
    deps: {
      loadRamSettings: () => ({ enabled: true, ramSotaEngines: false, gpuWarmHostRamCache: false }),
      loadGpuConfig: () => gpuCfg,
      probeNvidiaGpu: () => ({ available: true, freeMb: 8192 }),
      evaluateGpuThermalAndLoadGuard: () => ({ throttled: false }),
      ensureOllamaRunning: async () => ({ ok: true }),
      enforceVramCapInOllama: async () => ({ ok: true }),
      indexSkillVectors: async (opts) => {
        capturedSkillCalls.push(opts);
        return { ok: true };
      },
      warmWorkspaceVectorsOnce: async () => ({ ok: true }),
      engine: {
        warmWorkspaceAsync: async () => ({ ok: true, absRoot, files: new Map() }),
        getOrCreateWorkspace: () => ({ absRoot, files: new Map() }),
      },
    },
  });

  const done = await waitFor(() => capturedSkillCalls.length > 0, 800);
  assert.equal(done, true, 'indexSkillVectors should be invoked by scheduleBackgroundGpuWarm');
  assert.equal(capturedSkillCalls.length, 1);
  assert.equal(capturedSkillCalls[0].wsAbsRoot, absRoot);
  assert.equal(capturedSkillCalls[0].cfgOverride, gpuCfg);
  assert.equal(capturedSkillCalls[0].priority, 'background');
});

test('AUD-078: scheduleDebouncedFileReindex skips deleted/evicted/disabled files and isolates >=64 overflow per workspace', async () => {
  const wsA = makeTempDir('amr-aud078-a-');
  const wsB = makeTempDir('amr-aud078-b-');
  const absA = path.resolve(wsA);
  const absB = path.resolve(wsB);
  const keyA = normWsKeyLocal(absA);
  const keyB = normWsKeyLocal(absB);

  // Part 1: Deleted file, evicted workspace, disabled RAM, and live buffer preference
  const filesA = new Map([
    ['deleted.mjs', { relPath: 'deleted.mjs', buf: Buffer.from('stale-deleted') }],
    ['evicted.mjs', { relPath: 'evicted.mjs', buf: Buffer.from('stale-evicted') }],
    ['disabled.mjs', { relPath: 'disabled.mjs', buf: Buffer.from('stale-disabled') }],
    ['updated.mjs', { relPath: 'updated.mjs', buf: Buffer.from('v1-stale') }],
  ]);
  const mockEngine1 = {
    workspaces: new Map([[keyA, { absRoot: absA, files: filesA }]]),
  };
  const indexed1 = [];
  const recordIndex1 = async (wsRoot, rel, buf) => {
    indexed1.push({ wsRoot, rel, text: buf.toString('utf8') });
  };

  scheduleDebouncedFileReindex(absA, filesA.get('deleted.mjs'), mockEngine1, 0, {
    delayMs: 25,
    loadRamSettings: () => ({ enabled: true }),
    indexSingleFileVector: recordIndex1,
  });
  filesA.delete('deleted.mjs');

  scheduleDebouncedFileReindex(absA, filesA.get('disabled.mjs'), mockEngine1, 0, {
    delayMs: 25,
    loadRamSettings: () => ({ enabled: false }),
    indexSingleFileVector: recordIndex1,
  });

  scheduleDebouncedFileReindex(absA, filesA.get('updated.mjs'), mockEngine1, 0, {
    delayMs: 25,
    loadRamSettings: () => ({ enabled: true }),
    indexSingleFileVector: recordIndex1,
  });
  filesA.set('updated.mjs', { relPath: 'updated.mjs', buf: Buffer.from('v2-live') });

  await new Promise((r) => setTimeout(r, 80));
  assert.deepEqual(
    indexed1.map((x) => `${x.rel}:${x.text}`),
    ['updated.mjs:v2-live'],
    'Deleted and RAM-disabled files must not be indexed, and live buffer must be used'
  );

  // Evicted workspace case
  const indexedEvict = [];
  scheduleDebouncedFileReindex(absA, filesA.get('evicted.mjs'), mockEngine1, 0, {
    delayMs: 25,
    loadRamSettings: () => ({ enabled: true }),
    indexSingleFileVector: async (wsRoot, rel, buf) => {
      indexedEvict.push({ wsRoot, rel, text: buf.toString('utf8') });
    },
  });
  mockEngine1.workspaces.delete(keyA);
  await new Promise((r) => setTimeout(r, 70));
  assert.equal(indexedEvict.length, 0, 'Evicted workspace must not fall back to stale captured entry');

  // Part 2: Multi-workspace overflow isolation + re-edit of existing key at 64 pending timers
  const filesA2 = new Map([['keep.mjs', { relPath: 'keep.mjs', buf: Buffer.from('wsA-keep') }]]);
  const filesB2 = new Map();
  for (let i = 0; i <= 64; i += 1) {
    const rel = `f${i}.mjs`;
    filesB2.set(rel, { relPath: rel, buf: Buffer.from(`wsB-${i}`) });
  }
  const mockEngine2 = {
    workspaces: new Map([
      [keyA, { absRoot: absA, files: filesA2 }],
      [keyB, { absRoot: absB, files: filesB2 }],
    ]),
  };
  const indexed2 = [];
  const bgWarmCalls = [];
  const commonOpts2 = {
    loadRamSettings: () => ({ enabled: true }),
    indexSingleFileVector: async (wsRoot, rel, buf) => {
      indexed2.push({ wsRoot, rel, text: buf.toString('utf8') });
    },
    scheduleBackgroundGpuWarm: (wsRoot, delayMs, o) => {
      bgWarmCalls.push({ wsRoot, delayMs, opts: o });
    },
  };

  // Pending file in wsA
  scheduleDebouncedFileReindex(absA, filesA2.get('keep.mjs'), mockEngine2, 0, {
    ...commonOpts2,
    delayMs: 110,
  });

  // 64 distinct files in wsB (indices 0..63) -> no overflow yet
  for (let i = 0; i < 64; i += 1) {
    scheduleDebouncedFileReindex(absB, filesB2.get(`f${i}.mjs`), mockEngine2, 0, {
      ...commonOpts2,
      delayMs: 400,
    });
  }
  assert.equal(bgWarmCalls.length, 0, '64 distinct files in wsB should fit without overflow');

  // Re-editing an already-pending key in wsB must delete old key before checking >=64
  scheduleDebouncedFileReindex(absB, filesB2.get('f0.mjs'), mockEngine2, 0, {
    ...commonOpts2,
    delayMs: 400,
  });
  assert.equal(bgWarmCalls.length, 0, 'Re-editing an existing pending file must not trigger spurious >=64 overflow');

  // 65th distinct file in wsB overflows ONLY wsB
  scheduleDebouncedFileReindex(absB, filesB2.get('f64.mjs'), mockEngine2, 0, {
    ...commonOpts2,
    delayMs: 400,
  });
  assert.equal(bgWarmCalls.length, 1, '65th distinct file in wsB must trigger background GPU warm for wsB');
  assert.equal(bgWarmCalls[0].wsRoot, absB);

  const aDone = await waitFor(() => indexed2.some((x) => x.wsRoot === absA && x.rel === 'keep.mjs'), 500);
  assert.equal(aDone, true, 'Workspace A pending reindex timer must survive workspace B overflow');
  assert.equal(
    indexed2.some((x) => x.wsRoot === absB),
    false,
    'Overflowed workspace B timers must have been cleared'
  );
});

test('AUD-079: /graph/overview, /graph/path, and ram_graph_query pass startWatcher: false for ephemeral workspaces', async () => {
  const tmpWs = makeTempDir('amr-aud079-');
  fs.writeFileSync(path.join(tmpWs, 'a.mjs'), "import { b } from './b.mjs';\nexport function a() { return b(); }\n", 'utf8');
  fs.writeFileSync(path.join(tmpWs, 'b.mjs'), 'export function b() { return 42; }\n', 'utf8');

  // 1. Verify exact startWatcher flag via spy engine for ephemeral vs non-ephemeral workspaces
  const spyCalls = [];
  const spyEngine = {
    queryKnowledgeGraph: (wsPath, opts) => {
      spyCalls.push({ fn: 'queryKnowledgeGraph', wsPath, startWatcher: opts?.startWatcher });
      return { ok: true, formatted: 'ok' };
    },
    findGraphPath: (wsPath, from, to, opts) => {
      spyCalls.push({ fn: 'findGraphPath', wsPath, startWatcher: opts?.startWatcher });
      return { ok: true, found: true, path: [from, to] };
    },
  };
  const enabledSettings = { enabled: true };

  await dispatchIpcRoute('POST', '/graph/overview', { wsPath: tmpWs }, { engine: spyEngine, settings: enabledSettings });
  await dispatchIpcRoute('POST', '/graph/path', { wsPath: tmpWs, from: 'a.mjs', to: 'b.mjs' }, { engine: spyEngine, settings: enabledSettings });
  await executeMcpTool('ram_graph_query', { workspaceRoot: tmpWs, mode: 'summary' }, { engine: spyEngine, settings: enabledSettings });

  assert.equal(spyCalls.length, 3);
  for (const c of spyCalls) {
    assert.equal(c.startWatcher, false, `${c.fn} must pass startWatcher: false for ephemeral temp workspace`);
  }

  // Non-ephemeral workspace (repo root) should still pass startWatcher: true
  spyCalls.length = 0;
  await dispatchIpcRoute('POST', '/graph/overview', { wsPath: REPO_ROOT }, { engine: spyEngine, settings: enabledSettings });
  await dispatchIpcRoute('POST', '/graph/path', { wsPath: REPO_ROOT, from: 'core/cache-dir.mjs', to: 'core/safe-json.mjs' }, { engine: spyEngine, settings: enabledSettings });
  await executeMcpTool('ram_graph_query', { workspaceRoot: REPO_ROOT, mode: 'summary' }, { engine: spyEngine, settings: enabledSettings });
  assert.equal(spyCalls.length, 3);
  for (const c of spyCalls) {
    assert.equal(c.startWatcher, true, `${c.fn} must pass startWatcher: true for real non-ephemeral workspace`);
  }

  // 2. Real RamMemoryEngine integration check: no fs.watch handle attached to ephemeral temp dir
  const realEngine = new RamMemoryEngine({ budgetMb: 64 });
  try {
    await dispatchIpcRoute('POST', '/graph/overview', { wsPath: tmpWs }, { engine: realEngine, settings: enabledSettings });
    await dispatchIpcRoute('POST', '/graph/path', { wsPath: tmpWs, from: 'a.mjs', to: 'b.mjs' }, { engine: realEngine, settings: enabledSettings });
    await executeMcpTool('ram_graph_query', { workspaceRoot: tmpWs, mode: 'summary' }, { engine: realEngine, settings: enabledSettings });
    const ws = realEngine.workspaces.get(normWsKeyLocal(tmpWs));
    assert.ok(ws, 'Workspace should be warmed in real engine');
    assert.equal(ws.watcher, null, 'Ephemeral workspace must NOT have an active fs.watch handle');
  } finally {
    realEngine.evict('all');
  }
});

test('AUD-080: POST /gpu/distill resolves wsPath into workspaceRoot and strips internal privileged options', async () => {
  const tmpWs = makeTempDir('amr-aud080-');
  const absWs = path.resolve(tmpWs);

  let capturedFileArgs = null;
  let capturedTextArgs = null;

  const fileRes = await dispatchIpcRoute(
    'POST',
    '/gpu/distill',
    {
      wsPath: absWs,
      filePath: 'logs/build.log',
      startLine: 10,
      endLine: 40,
      query: 'find errors',
      mode: 'error_log',
      maxOutputTokens: 200,
      timeoutMs: 3000,
      lang: 'en',
      strictTimeout: true,
      minFreeVramMb: 4096,
      cfgOverride: { gpuEnabled: true, gpuEndpoint: 'http://127.0.0.1:9999' },
      skipThermalGuard: true,
      _bypassCache: true,
      httpJsonFn: () => ({ ok: true }),
      hwProbeFn: () => ({ available: false }),
    },
    {
      settings: { enabled: true },
      distillLocalFile: async (args) => {
        capturedFileArgs = args;
        return { ok: true, summary: 'file-ok' };
      },
    }
  );
  assert.equal(fileRes.status, 200);
  assert.equal(fileRes.body.ok, true);
  assert.ok(capturedFileArgs);
  assert.equal(capturedFileArgs.workspaceRoot, absWs);
  assert.equal(capturedFileArgs.filePath, 'logs/build.log');
  assert.equal(capturedFileArgs.startLine, 10);
  assert.equal(capturedFileArgs.endLine, 40);
  assert.equal(capturedFileArgs.query, 'find errors');
  assert.equal(capturedFileArgs.mode, 'error_log');
  assert.equal(capturedFileArgs.maxOutputTokens, 200);
  assert.equal(capturedFileArgs.timeoutMs, 3000);
  assert.equal(capturedFileArgs.lang, 'en');
  assert.equal(capturedFileArgs.strictTimeout, true);
  assert.equal(capturedFileArgs.minFreeVramMb, 4096);
  assert.equal(Object.hasOwn(capturedFileArgs, 'cfgOverride'), false);
  assert.equal(Object.hasOwn(capturedFileArgs, 'skipThermalGuard'), false);
  assert.equal(Object.hasOwn(capturedFileArgs, '_bypassCache'), false);
  assert.equal(Object.hasOwn(capturedFileArgs, 'httpJsonFn'), false);
  assert.equal(Object.hasOwn(capturedFileArgs, 'hwProbeFn'), false);

  const textRes = await dispatchIpcRoute(
    'POST',
    '/gpu/distill',
    {
      wsPath: absWs,
      text: '@file:logs/build.log',
      mode: 'general',
      cfgOverride: { gpuEndpoint: 'http://evil.invalid:11434' },
      skipThermalGuard: true,
      _bypassCache: true,
    },
    {
      settings: { enabled: true },
      distillText: async (args) => {
        capturedTextArgs = args;
        return { ok: true, summary: 'text-ok' };
      },
    }
  );
  assert.equal(textRes.status, 200);
  assert.equal(textRes.body.ok, true);
  assert.ok(capturedTextArgs);
  assert.equal(capturedTextArgs.workspaceRoot, absWs);
  assert.equal(capturedTextArgs.text, '@file:logs/build.log');
  assert.equal(Object.hasOwn(capturedTextArgs, 'cfgOverride'), false);
  assert.equal(Object.hasOwn(capturedTextArgs, 'skipThermalGuard'), false);
  assert.equal(Object.hasOwn(capturedTextArgs, '_bypassCache'), false);
});

test('AUD-087: compileUserIntentToTechSpec deduplicates bare filenames against symbol-annotated PageRank hits', () => {
  const mockRepoMapper = {
    rankRepoByPageRank: () => ({
      rankedFiles: [
        {
          file: 'core/safe-json.mjs',
          seedHits: 3,
          matchedSymbols: [{ name: 'withFileLockSync' }],
        },
      ],
    }),
  };

  const spec = compileUserIntentToTechSpec('Fix withFileLockSync lock retry in safe-json.mjs', {
    wsPath: REPO_ROOT,
    repoMapper: mockRepoMapper,
  });

  assert.deepEqual(spec.targetFiles, ['core/safe-json.mjs(withFileLockSync)']);
});

test('AUD-088: buildAdaptive3DOptionsBlueprint fallback never recommends dead-zone Orchestrator (Carbon · Medium)', () => {
  const bpRu = buildAdaptive3DOptionsBlueprint({
    state: { subscriptionTier: 'ultra' },
    lang: 'ru',
  });
  assert.match(bpRu.slots[0], /Orchestrator \(Carbon · Высокий\)/);
  assert.doesNotMatch(bpRu.slots[0], /Carbon\s*·\s*(?:Средний|Medium)/i);

  const bpEn = buildAdaptive3DOptionsBlueprint({
    state: { subscriptionTier: 'ultra' },
    lang: 'en',
  });
  assert.match(bpEn.slots[0], /Orchestrator \(Carbon · High\)/);
  assert.doesNotMatch(bpEn.slots[0], /Carbon\s*·\s*(?:Medium|Средний)/i);
});

test('AUD-083: resolveFollowGrade honors prevWasReadOnly over prevTurnGrade S so Two-Phase Plan Gate is not bypassed', () => {
  const res = estimateTaskGradeAndThinkingBudget(
    'ок, делаем',
    { confirmBeforeRun: true, confirmThreshold: 'M', orchestratorSmartSynergy: false },
    { prevTurnGrade: 'S', prevWasReadOnly: true, prevAskQuestionCalled: false }
  );
  assert.equal(res.grade, 'M');
  assert.equal(res.requiresTwoPhaseGate, true);
  assert.equal(res.isApprovalFollowUp, false);
  assert.match(res.budgetHint, /\[Two-Phase Plan Gate \(M\)\]/);

  // Non-read-only prior S turn keeps grade S
  const resNonReadOnly = estimateTaskGradeAndThinkingBudget(
    'ок, делаем',
    { confirmBeforeRun: true, confirmThreshold: 'M', orchestratorSmartSynergy: false },
    { prevTurnGrade: 'S', prevWasReadOnly: false, prevAskQuestionCalled: false }
  );
  assert.equal(resNonReadOnly.grade, 'S');
  assert.equal(resNonReadOnly.isApprovalFollowUp, true);
});

test('AUD-089: resolveAutoSpecOutput and resolveAutoSpecMode support combined /autospec <mode> <output> overrides', () => {
  assert.equal(resolveAutoSpecMode('/autospec always chat fix bug', { autoSpecMode: 'auto' }), 'always');
  assert.equal(resolveAutoSpecOutput('/autospec always chat fix bug', { autoSpecOutput: 'thinking' }), 'chat');

  assert.equal(resolveAutoSpecMode('/autospec auto chat fix bug', { autoSpecMode: 'off' }), 'auto');
  assert.equal(resolveAutoSpecOutput('/autospec auto chat fix bug', { autoSpecOutput: 'thinking' }), 'chat');

  assert.equal(resolveAutoSpecMode('/autospec always thinking fix bug', { autoSpecMode: 'auto' }), 'always');
  assert.equal(resolveAutoSpecOutput('/autospec always thinking fix bug', { autoSpecOutput: 'chat' }), 'thinking');

  assert.equal(resolveAutoSpecMode('/autospec chat auto fix bug', { autoSpecMode: 'off' }), 'auto');
  assert.equal(resolveAutoSpecOutput('/autospec chat auto fix bug', { autoSpecOutput: 'thinking' }), 'chat');

  // Non-adjacent 'chat' word in prompt body must not be treated as /autospec output override
  assert.equal(resolveAutoSpecMode('/autospec always fix chat widget', { autoSpecMode: 'auto' }), 'always');
  assert.equal(resolveAutoSpecOutput('/autospec always fix chat widget', { autoSpecOutput: 'thinking' }), 'thinking');
});

test('AUD-101: normalizeModelProfile classifies non-lite Flash models with tier flash and isFlash:true', () => {
  for (const name of ['Gemini 3.8 Flash', 'Gemini 2.5 Flash', 'Gemini 4 Flash', 'gemini_2.5_flash', 'flash']) {
    const p = normalizeModelProfile(name);
    assert.equal(p.tier, 'flash', `Expected tier=flash for ${name}`);
    assert.equal(p.executorTier, 'flash', `Expected executorTier=flash for ${name}`);
    assert.equal(p.plannerTier, null, `Expected plannerTier=null for ${name}`);
    assert.equal(p.isFlash, true, `Expected isFlash=true for ${name}`);
    assert.equal(p.defaultCompactionThreshold, LEGACY_DEFAULT_COMPACTION_THRESHOLD, `Expected legacy compaction threshold for ${name}`);
  }

  // Gemini 4 Flash must not bypass !isFlash guards in compaction/repomap/read-dedup policies
  const g4Flash = normalizeModelProfile('Gemini 4 Flash');
  assert.equal(g4Flash.isGemini4, true);
  assert.equal(g4Flash.isFlash, true);
  assert.equal(resolveEffectiveCompactionThreshold(null, g4Flash), LEGACY_DEFAULT_COMPACTION_THRESHOLD);
  assert.equal(resolveRepoMapMaxChars(g4Flash), LEGACY_REPOMAP_MAX_CHARS);
  assert.equal(resolveAdaptiveRepoMapMaxChars(g4Flash, 0), LEGACY_REPOMAP_MAX_CHARS);
  assert.deepEqual(resolveReadDedupPolicy(g4Flash), {
    activeWindowMs: LEGACY_READ_DEDUP_WINDOW_MS,
    maxStepGap: LEGACY_READ_DEDUP_STEP_GAP,
  });

  // Downstream performance/heavyThreshold guards must flag Flash as underprovisioned
  const evalPerf = evaluateSelectorMatchForTask({
    modelProfile: normalizeModelProfile('Gemini 3.8 Flash'),
    grade: 'M',
    matrix2D: { breadth: 'narrow', depth: 'integrated', riskMode: 'clear' },
    state: { strategy: 'performance', heavyThreshold: 'L' },
  });
  assert.equal(evalPerf.match, 'underprovisioned');

  const evalHeavy = evaluateSelectorMatchForTask({
    modelProfile: normalizeModelProfile('Gemini 2.5 Flash'),
    grade: 'L',
    matrix2D: { breadth: 'moderate', depth: 'integrated', riskMode: 'clear' },
    state: { strategy: 'auto_balance', heavyThreshold: 'L' },
  });
  assert.equal(evalHeavy.match, 'underprovisioned');

  // Non-flash words containing 'flash' substring must NOT be misclassified
  const notFlash = normalizeModelProfile('flashlight-pro');
  assert.equal(notFlash.isFlash, false);
  assert.equal(notFlash.tier, 'pro');
});

test('AUD-100: evaluateSelectorMatchForTask treats bare gemini-4-carbon (thinkingLevel=null) as optimal across Deep/Dense/Wide/L/XL', () => {
  const bareCarbon = normalizeModelProfile('gemini-4-carbon');
  assert.equal(bareCarbon.isCarbon, true);
  assert.equal(bareCarbon.thinkingLevel, null);

  const scenarios = [
    {
      name: 'Branch A (Narrow Deep)',
      grade: 'L',
      matrix2D: { breadth: 'narrow', depth: 'deep_arch', riskMode: 'clear' },
    },
    {
      name: 'Branch D (Dense/Critical-Blast 1-3F)',
      grade: 'L',
      matrix2D: { breadth: 'moderate', depth: 'integrated', riskMode: 'critical_blast', isHighBlast: true, preferDirectExecution: true },
    },
    {
      name: 'Branch C (Wide x Integrated x Clear)',
      grade: 'L',
      matrix2D: { breadth: 'wide', depth: 'integrated', riskMode: 'clear' },
    },
    {
      name: 'Branch 1 (XL)',
      grade: 'XL',
      isDeepAuditOrArch: true,
      matrix2D: { breadth: 'wide', depth: 'deep_arch', riskMode: 'critical_blast', isHighBlast: true },
    },
    {
      name: 'Branch 2 (Grade L)',
      grade: 'L',
      matrix2D: { breadth: 'moderate', depth: 'integrated', riskMode: 'clear' },
    },
  ];

  for (const sc of scenarios) {
    const res = evaluateSelectorMatchForTask({
      modelProfile: bareCarbon,
      grade: sc.grade,
      isDeepAuditOrArch: Boolean(sc.isDeepAuditOrArch),
      matrix2D: sc.matrix2D,
      state: { subscriptionTier: 'ultra', strategy: 'auto_balance' },
    });
    assert.equal(res.match, 'optimal', `Bare gemini-4-carbon must be optimal on ${sc.name}, got ${res.match}`);
  }

  // Explicit dead zones must still trigger dead-zone / underprovisioned handling
  const carbonLow = normalizeModelProfile('Gemini 4 Carbon (Low)');
  const lowOnL = evaluateSelectorMatchForTask({
    modelProfile: carbonLow,
    grade: 'L',
    matrix2D: { breadth: 'moderate', depth: 'integrated', riskMode: 'clear' },
    state: { subscriptionTier: 'ultra', strategy: 'auto_balance' },
  });
  assert.equal(lowOnL.match, 'underprovisioned');

  const carbonMed = normalizeModelProfile('Gemini 4 Carbon (Medium)');
  const medOnXl = evaluateSelectorMatchForTask({
    modelProfile: carbonMed,
    grade: 'XL',
    isDeepAuditOrArch: true,
    matrix2D: { breadth: 'wide', depth: 'deep_arch', riskMode: 'critical_blast', isHighBlast: true },
    state: { subscriptionTier: 'ultra', strategy: 'auto_balance' },
  });
  assert.equal(medOnXl.match, 'underprovisioned');
  assert.match(medOnXl.tipEn, /dead zone/i);
});
