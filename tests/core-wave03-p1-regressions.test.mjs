import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { makeTempDir, registerSuiteLifecycle } from './helpers/router-test-env.mjs';
import {
  computeStructuralComplexity,
  detectGrillMeSignals,
  detectPromptIntentSignals,
  estimateCodebaseScope,
  estimateTaskGradeAndThinkingBudget,
} from '../core/tool-pruner.mjs';
import {
  evaluateSelectorMatchForTask,
  inspectSubagentTranscriptMeta,
  normalizeModelProfile,
  peekActiveModelFromTranscript,
  resolveActiveModelProfile,
  resolveEffectivePreTaskGatePolicy,
} from '../core/model-profile.mjs';
import {
  extractTopFaultCodePin,
  maskTerminalOutput,
} from '../core/obs-masker.mjs';

const cleanupFns = [];
registerSuiteLifecycle(test, { cleanupFns });

test('AUD-084: A2 non-Grill-Me Yes/Да does not hijack into Grill-Me, A2 pause/cancel blocks approval, and explicit structured Grill-Me suppresses duplicate Pre-Task Gate', () => {
  const yesTestsReply = [
    'A1: (Recommended) Update core/safe-json.mjs with lock retry',
    'A2: (Recommended) Yes, also add regression tests',
  ].join('\n');

  const sigYes = detectPromptIntentSignals(yesTestsReply);
  assert.equal(sigYes.isApprovalFollowUp, true);

  const grillOff = detectGrillMeSignals(yesTestsReply, { grade: 'M', isExploratory: false }, { grillMode: 'off' });
  assert.equal(grillOff.active, false);
  assert.equal(grillOff.mode, 'off');

  const estYes = estimateTaskGradeAndThinkingBudget(
    yesTestsReply,
    { confirmBeforeRun: true, confirmThreshold: 'M', grillMode: 'off', uiLanguage: 'en' },
    { prevTurnGrade: 'M', prevAskQuestionCalled: true }
  );
  assert.equal(estYes.isApprovalFollowUp, true);
  assert.doesNotMatch(estYes.budgetHint, /Grill-Me Design-Tree Frontier: ACTIVE/);
  assert.doesNotMatch(estYes.budgetHint, /\[Pre-Task Gate: ON/);

  const a2PauseReply = [
    'A1: (Recommended) Update core/safe-json.mjs with lock retry',
    'A2: ⏸ End turn so I can switch model to Neon · High',
  ].join('\n');
  assert.equal(detectPromptIntentSignals(a2PauseReply).isApprovalFollowUp, false);

  const a2CancelReply = [
    'A1: (Recommended) Update core/safe-json.mjs with lock retry',
    'A2: Cancel',
  ].join('\n');
  assert.equal(detectPromptIntentSignals(a2CancelReply).isApprovalFollowUp, false);

  const a2SkipGrill = [
    'A1: (Recommended) Update core/safe-json.mjs with lock retry',
    'A2: (Recommended) No, skip Grill-Me interview',
  ].join('\n');
  assert.equal(detectPromptIntentSignals(a2SkipGrill).isApprovalFollowUp, true);
  assert.notEqual(detectGrillMeSignals(a2SkipGrill, { grade: 'M' }, { grillMode: 'off' }).mode, 'explicit');

  const a2ExplicitGrill = [
    'A1: (Recommended) Update core/safe-json.mjs with lock retry',
    'A2: Да, блиц-опрос (1 раунд по главным спорным развилкам)',
  ].join('\n');
  assert.equal(detectPromptIntentSignals(a2ExplicitGrill).isApprovalFollowUp, false);
  const estGrill = estimateTaskGradeAndThinkingBudget(
    a2ExplicitGrill,
    { confirmBeforeRun: true, confirmThreshold: 'M', grillMode: 'auto', uiLanguage: 'ru' },
    { prevTurnGrade: 'L', prevAskQuestionCalled: true }
  );
  assert.equal(estGrill.isApprovalFollowUp, false);
  assert.equal(estGrill.grillMe?.mode, 'explicit');
  assert.match(estGrill.budgetHint, /\[Grill-Me Design-Tree Frontier: ACTIVE \(explicit\)\]/);
  assert.doesNotMatch(estGrill.budgetHint, /\[Pre-Task Gate: ON/);
});

test('AUD-085 & AUD-086: path-qualified explicit file matching prevents basename fan-out and preserves non-indexed .html/.css semantic or fallback lexical matches', () => {
  const indexRepoMapper = {
    rankRepoByPageRank: () => ({
      rankedFiles: [
        { file: 'index.ts', score: 0.95, seedHits: 1, directScore: 6, isUtilityHub: false, matchedSymbols: [] },
        { file: 'auth/index.ts', score: 0.91, seedHits: 1, directScore: 6, isUtilityHub: false, matchedSymbols: [] },
        { file: 'src/auth/index.ts', score: 0.9, seedHits: 1, directScore: 6, isUtilityHub: false, matchedSymbols: [] },
        { file: 'src/billing/index.ts', score: 0.85, seedHits: 1, directScore: 6, isUtilityHub: false, matchedSymbols: [] },
        { file: 'src/ui/index.ts', score: 0.8, seedHits: 1, directScore: 6, isUtilityHub: false, matchedSymbols: [] },
        { file: 'src/db/index.ts', score: 0.75, seedHits: 1, directScore: 6, isUtilityHub: false, matchedSymbols: [] },
        { file: 'src/auth/auth-helper.ts', score: 0.7, seedHits: 1, directScore: 6, isUtilityHub: false, matchedSymbols: [] },
      ],
    }),
    getCachedRepoMap: () => ({
      filesIndex: [
        { file: 'index.ts', symbolsWithRanges: [{ endLine: 220 }], imports: [] },
        { file: 'auth/index.ts', symbolsWithRanges: [{ endLine: 60 }], imports: [] },
        { file: 'src/auth/index.ts', symbolsWithRanges: [{ endLine: 45 }], imports: [] },
        { file: 'src/billing/index.ts', symbolsWithRanges: [{ endLine: 50 }], imports: [] },
        { file: 'src/ui/index.ts', symbolsWithRanges: [{ endLine: 40 }], imports: [] },
        { file: 'src/db/index.ts', symbolsWithRanges: [{ endLine: 55 }], imports: [] },
        { file: 'src/auth/auth-helper.ts', symbolsWithRanges: [{ endLine: 30 }], imports: [] },
      ],
    }),
  };

  // AUD-085: path-qualified mention matches only src/auth/index.ts — not root index.ts, auth/index.ts, or sibling index.ts files
  const scopedAuth = estimateCodebaseScope('Fix typo in src/auth/index.ts', {
    wsPath: 'C:/fake-ws',
    repoMapper: indexRepoMapper,
  });
  assert.equal(scopedAuth.matchedFiles.length, 1);
  assert.equal(scopedAuth.matchedFiles[0].file, 'src/auth/index.ts');
  assert.equal(scopedAuth.scopeTier, 'ISOLATED');

  // AUD-085: Windows absolute workspace path strips wsPath prefix and matches exact file without pulling root index.ts
  const scopedWinAbs = estimateCodebaseScope('Fix typo in C:/fake-ws/src/auth/index.ts', {
    wsPath: 'C:/fake-ws',
    repoMapper: indexRepoMapper,
  });
  assert.equal(scopedWinAbs.matchedFiles.length, 1);
  assert.equal(scopedWinAbs.matchedFiles[0].file, 'src/auth/index.ts');

  const scopedWinAbsRoot = estimateCodebaseScope('Fix typo in C:/fake-ws/index.ts', {
    wsPath: 'C:/fake-ws',
    repoMapper: indexRepoMapper,
  });
  assert.equal(scopedWinAbsRoot.matchedFiles.length, 1);
  assert.equal(scopedWinAbsRoot.matchedFiles[0].file, 'index.ts');

  // Bare filename without directory separator still matches by basename
  const scopedBare = estimateCodebaseScope('Fix typo in auth-helper.ts', {
    wsPath: 'C:/fake-ws',
    repoMapper: indexRepoMapper,
  });
  assert.equal(scopedBare.matchedFiles.length, 1);
  assert.equal(scopedBare.matchedFiles[0].file, 'src/auth/auth-helper.ts');

  // AUD-086: non-indexed .html file with warm GPU semantic match preserves ui.html even when filesIndex only has .mjs
  const htmlRepoMapper = {
    rankRepoByPageRank: () => ({
      rankedFiles: [
        { file: 'core/panel-ui-builder.mjs', score: 0.88, seedHits: 2, directScore: 8, isUtilityHub: false, matchedSymbols: ['buildPanelUi'] },
      ],
    }),
    getCachedRepoMap: () => ({
      filesIndex: [
        { file: 'core/panel-ui-builder.mjs', symbolsWithRanges: [{ endLine: 180 }], imports: [] },
      ],
    }),
  };

  const scopedHtmlWarm = estimateCodebaseScope(
    'Update card layout in sidecars/panel/ui.html rendered by buildPanelUi',
    {
      wsPath: 'C:/fake-ws',
      repoMapper: htmlRepoMapper,
      semanticFiles: [{ file: 'sidecars/panel/ui.html', score: 0.92 }],
    }
  );
  assert.ok(
    scopedHtmlWarm.matchedFiles.some((f) => f.file === 'sidecars/panel/ui.html'),
    `Expected sidecars/panel/ui.html in matchedFiles, got ${JSON.stringify(scopedHtmlWarm.matchedFiles)}`
  );
  assert.notEqual(scopedHtmlWarm.scopeTier, 'UNKNOWN_NEEDS_SCOUT');

  // AUD-086 fallback: when GPU semanticFiles is empty, non-indexed explicit file does not wipe lexical candidates to []
  const scopedHtmlCold = estimateCodebaseScope(
    'Update card layout in sidecars/panel/ui.html rendered by buildPanelUi',
    {
      wsPath: 'C:/fake-ws',
      repoMapper: htmlRepoMapper,
      semanticFiles: [],
    }
  );
  assert.equal(scopedHtmlCold.matchedFiles.length, 1);
  assert.equal(scopedHtmlCold.matchedFiles[0].file, 'core/panel-ui-builder.mjs');
});

test('AUD-082: pure read-only consultation mentioning architect/migration nouns stays read_only without L/Carbon/Grill-Me escalation', () => {
  const prompt = 'Explain how the migration architecture works without editing any files';
  const est = estimateTaskGradeAndThinkingBudget(
    prompt,
    { subscriptionTier: 'ultra', confirmBeforeRun: true, grillMode: 'auto', uiLanguage: 'en' },
    {}
  );
  assert.equal(est.isReadOnlyQuestion, true);
  assert.equal(est.matrix3D?.matrixId, 'read_only');
  assert.equal(est.matrix3D?.isDeepAuditOrArch, false);
  assert.equal(est.matrix3D?.riskMode, 'clear');
  assert.ok(est.grade === 'S' || est.grade === 'M', `Expected grade S or M, got ${est.grade}`);
  assert.equal(est.grillMe?.active, false);
  assert.doesNotMatch(est.selectorEval?.recommendedEn || '', /Carbon|XHigh/i);

  const comp = computeStructuralComplexity({
    scope: { matchedFiles: [{ file: 'core/migration.mjs', lines: 500 }], maxFileLines: 500 },
    subsystemHits: 1,
    signals: { isReadOnlyQuestion: true, isModalAnalyticalQuestion: false },
    hasExplicitArchitectKeyword: true,
  });
  assert.equal(comp.grade, 'S');
  assert.equal(comp.phase, 'standard');

  const directGrill = detectGrillMeSignals(prompt, { grade: 'L', isExploratory: true }, { grillMode: 'auto' });
  assert.equal(directGrill.active, false);
});

test('AUD-097: inspectSubagentTranscriptMeta preserves earlier subagent/swarm detection when later steps have USER_EXPLICIT or <USER_REQUEST>', () => {
  const tmpDir = makeTempDir('amr-w03-sub-');
  cleanupFns.push(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  const subPath = path.join(tmpDir, 'subagent-follow.jsonl');
  const subLines = [
    JSON.stringify({ source: 'SYSTEM_SDK', type: 'SYSTEM_MESSAGE', content: 'padding '.repeat(1200) }),
    JSON.stringify({
      source: 'SYSTEM',
      type: 'SYSTEM_MESSAGE',
      content: '[Message] sender=parent-conv-97 content=Inspect `core/tool-pruner.mjs`',
    }),
    JSON.stringify({
      source: 'USER_EXPLICIT',
      type: 'USER_INPUT',
      content: '<USER_REQUEST>Manual follow-up inside subagent</USER_REQUEST>',
    }),
  ];
  fs.writeFileSync(subPath, subLines.join('\n') + '\n', 'utf8');

  const subMeta1 = inspectSubagentTranscriptMeta(subPath);
  assert.equal(subMeta1.isSubagent, true);
  assert.equal(subMeta1.parentConversationId, 'parent-conv-97');
  assert.equal(subMeta1.agentKind, 'subagent');
  // Second call hits ::head cache and must stay conclusive true
  const subMeta2 = inspectSubagentTranscriptMeta(subPath);
  assert.equal(subMeta2.isSubagent, true);
  assert.equal(subMeta2.parentConversationId, 'parent-conv-97');

  const swarmPath = path.join(tmpDir, 'swarm-worker-follow.jsonl');
  const swarmLines = [
    JSON.stringify({
      source: 'SYSTEM',
      type: 'SYSTEM_MESSAGE',
      content: '[Message] sender=coord-conv-97 content=Your assignment (recorded on the board as #3 for @worker-a)',
    }),
    JSON.stringify({
      source: 'SYSTEM',
      type: 'USER_INPUT',
      content: '<USER_REQUEST>Execute assigned slice</USER_REQUEST>',
    }),
  ];
  fs.writeFileSync(swarmPath, swarmLines.join('\n') + '\n', 'utf8');

  const swarmMeta = inspectSubagentTranscriptMeta(swarmPath);
  assert.equal(swarmMeta.isSubagent, true);
  assert.equal(swarmMeta.agentKind, 'swarm_worker');
  assert.equal(swarmMeta.agentHint, 'worker-a');
  assert.equal(swarmMeta.parentConversationId, 'coord-conv-97');
});

test('AUD-098: peekActiveModelFromTranscript handles straddling floorPos line and isolates unscanned gap from stale pre-gap settings', () => {
  const tmpDir = makeTempDir('amr-w03-peek-');
  cleanupFns.push(() => fs.rmSync(tmpDir, { recursive: true, force: true }));

  // Part A: 400-byte USER_SETTINGS_CHANGE on line 0 straddling floorPos (= st.size - 524288)
  const trStraddle = path.join(tmpDir, 'straddle.jsonl');
  const line0 = JSON.stringify({
    type: 'USER_INPUT',
    content: '<USER_SETTINGS_CHANGE>The user changed setting `Model Selection` from None to Gemini 4 Carbon (High).</USER_SETTINGS_CHANGE>' + ' '.repeat(220),
  });
  assert.ok(Buffer.byteLength(line0, 'utf8') > 350);
  const fillerLine = JSON.stringify({ type: 'PLANNER_RESPONSE', text: 'x'.repeat(1000) });
  // Build tail so floorPos lands inside line0 (around byte 200)
  const targetTailBytes = 524_288 - (Buffer.byteLength(line0, 'utf8') - 200);
  const fillerCount = Math.ceil(targetTailBytes / (Buffer.byteLength(fillerLine, 'utf8') + 1));
  const tailText = Array.from({ length: fillerCount }, () => fillerLine).join('\n');
  fs.writeFileSync(trStraddle, `${line0}\n${tailText}\n`, 'utf8');
  const stStraddle = fs.statSync(trStraddle);
  const floorPos = stStraddle.size - 524_288;
  assert.ok(floorPos > 0 && floorPos < Buffer.byteLength(line0, 'utf8'), `Expected floorPos inside line0, got ${floorPos}`);

  const straddleProf = peekActiveModelFromTranscript(trStraddle, 'conv-98-straddle');
  assert.equal(straddleProf.isCarbon, true);
  assert.equal(straddleProf.thinkingLevel, 'high');

  // Part B: ~700KB transcript with unscanned middle gap: turn-0 Neon -> gap Hydrogen switch -> 520KB Hydrogen steps
  const trGap = path.join(tmpDir, 'gap-standalone.jsonl');
  const turn0Neon = JSON.stringify({
    type: 'USER_INPUT',
    content: '<USER_SETTINGS_CHANGE>The user changed setting `Model Selection` from None to Gemini 4 Neon (High).</USER_SETTINGS_CHANGE>',
  });
  const pad70k = Array.from({ length: 70 }, () => JSON.stringify({ type: 'SYSTEM_MESSAGE', content: 'p'.repeat(1000) })).join('\n');
  const gapSwitchHydrogen = JSON.stringify({
    type: 'USER_INPUT',
    content: '<USER_SETTINGS_CHANGE>The user changed setting `Model Selection` from Gemini 4 Neon (High) to Gemini 4 Hydrogen (Medium).</USER_SETTINGS_CHANGE>',
  });
  const tailHydrogenStep = JSON.stringify({
    type: 'PLANNER_RESPONSE',
    model: 'gemini-4-hydrogen-medium',
    text: 'h'.repeat(1000),
  });
  const tailHydrogenBlock = Array.from({ length: 540 }, () => tailHydrogenStep).join('\n');
  fs.writeFileSync(trGap, `${turn0Neon}\n${pad70k}\n${gapSwitchHydrogen}\n${tailHydrogenBlock}\n`, 'utf8');
  assert.ok(fs.statSync(trGap).size > 650_000);

  const gapProf = peekActiveModelFromTranscript(trGap, 'conv-98-gap-standalone');
  assert.equal(gapProf.isOrchestrator, false);
  assert.equal(gapProf.isHydrogen, true);
  assert.equal(gapProf.thinkingLevel, 'medium');

  // Part C: Same ~700KB layout WITH .pbtxt plan_execute:true keeps Orchestrator (Neon · High)
  const fakeRoot = path.join(tmpDir, 'agy-root');
  const convOrch = 'conv-98-gap-orch-1234';
  const trOrchDir = path.join(fakeRoot, 'brain', convOrch, '.system_generated', 'logs');
  const annDir = path.join(fakeRoot, 'annotations');
  fs.mkdirSync(trOrchDir, { recursive: true });
  fs.mkdirSync(annDir, { recursive: true });
  const trOrch = path.join(trOrchDir, 'transcript.jsonl');
  fs.writeFileSync(trOrch, `${turn0Neon}\n${pad70k}\n${tailHydrogenBlock}\n`, 'utf8');
  fs.writeFileSync(path.join(annDir, `${convOrch}.pbtxt`), 'plan_execute: true\n', 'utf8');

  const orchProf = peekActiveModelFromTranscript(trOrch, convOrch);
  assert.equal(orchProf.isOrchestrator, true);
  assert.equal(orchProf.plannerTier, 'neon');
  assert.equal(orchProf.thinkingLevel, 'high');
});

test('AUD-099: resolveActiveModelProfile inherits thinkingLevel for bare Orchestrator modelName from bare IDE settings and triggers dead-zone/gate guards', () => {
  const orchNeonLow = resolveActiveModelProfile({
    modelName: 'gemini-pro-orchestrator-neon',
    userInput: '<USER_SETTINGS_CHANGE>The user changed setting `Model Selection` from None to Gemini 4 Neon (Low).</USER_SETTINGS_CHANGE>',
  });
  assert.equal(orchNeonLow.isOrchestrator, true);
  assert.equal(orchNeonLow.plannerTier, 'neon');
  assert.equal(orchNeonLow.thinkingLevel, 'low');

  const xlEval = evaluateSelectorMatchForTask({
    modelProfile: orchNeonLow,
    grade: 'XL',
    state: { subscriptionTier: 'ultra' },
  });
  assert.equal(xlEval.match, 'underprovisioned');

  const gatePol = resolveEffectivePreTaskGatePolicy({
    state: { confirmBeforeRun: true, confirmThreshold: 'M', orchestratorSmartSynergy: true },
    modelProfile: orchNeonLow,
    grade: 'M',
  });
  assert.equal(gatePol.shouldAskModelGate, true);
  assert.equal(gatePol.orchestratorBypassSM, false);

  const tmpDir = makeTempDir('amr-w03-orch-');
  cleanupFns.push(() => fs.rmSync(tmpDir, { recursive: true, force: true }));
  const trCarbonMed = path.join(tmpDir, 'carbon-med.jsonl');
  fs.writeFileSync(
    trCarbonMed,
    JSON.stringify({
      type: 'USER_INPUT',
      content: '<USER_SETTINGS_CHANGE>The user changed setting `Model Selection` from None to Gemini 4 Carbon (Medium).</USER_SETTINGS_CHANGE>',
    }) + '\n',
    'utf8'
  );
  const orchCarbonMed = resolveActiveModelProfile({
    modelName: 'gemini-pro-orchestrator-carbon',
    transcriptPath: trCarbonMed,
    conversationId: 'conv-99-carbon-med',
  });
  assert.equal(orchCarbonMed.isOrchestrator, true);
  assert.equal(orchCarbonMed.plannerTier, 'carbon');
  assert.equal(orchCarbonMed.thinkingLevel, 'medium');
});

test('AUD-096: default flash_dispatcher/economy strategy does not ping-pong dense Grade M Neon High back to Hydrogen Medium', () => {
  const denseMatrix = {
    breadth: 'narrow',
    depth: 'integrated',
    riskMode: 'clear',
    isHighBlast: false,
    isDenseTarget: true,
    preferDirectExecution: true,
  };
  const hydrogenMed = normalizeModelProfile('Gemini 4 Hydrogen (Medium)');
  const neonHigh = normalizeModelProfile('Gemini 4 Neon (High)');

  const onHydrogen = evaluateSelectorMatchForTask({
    modelProfile: hydrogenMed,
    grade: 'M',
    matrix2D: denseMatrix,
    state: {},
  });
  assert.equal(onHydrogen.match, 'underprovisioned');
  assert.match(onHydrogen.recommendedEn, /Neon · High/);

  for (const state of [{}, { strategy: 'flash_dispatcher' }, { strategy: 'economy' }]) {
    const onNeon = evaluateSelectorMatchForTask({
      modelProfile: neonHigh,
      grade: 'M',
      matrix2D: denseMatrix,
      state,
    });
    assert.equal(onNeon.match, 'optimal', `Expected Neon High optimal on dense Grade M under ${JSON.stringify(state)}`);
    assert.equal(onNeon.tipEn, '');
  }

  // Routine non-dense Grade M still receives Economy override under flash_dispatcher
  const routineEval = evaluateSelectorMatchForTask({
    modelProfile: neonHigh,
    grade: 'M',
    matrix2D: { breadth: 'moderate', depth: 'routine', riskMode: 'clear', isDenseTarget: false, preferDirectExecution: false },
    state: { strategy: 'flash_dispatcher' },
  });
  assert.equal(routineEval.match, 'overprovisioned');
  assert.match(routineEval.recommendedEn, /Hydrogen · Medium \(Economy\)/);
});

test('AUD-115: extractTopFaultCodePin matches Windows file:///C:/... ESM stack frames while rejecting file://// UNC URLs', () => {
  const ws = makeTempDir('amr-w03-pin-');
  cleanupFns.push(() => fs.rmSync(ws, { recursive: true, force: true }));
  const srcDir = path.join(ws, 'src');
  fs.mkdirSync(srcDir, { recursive: true });
  const appFile = path.join(srcDir, 'app.mjs');
  fs.writeFileSync(appFile, 'const ok = true;\nthrow new Error("win_esm_pin_marker");\n', 'utf8');

  const esmUrl = pathToFileURL(appFile).href;
  const wrappedStack = `Error: boom\n    at Object.<anonymous> (${esmUrl}:2:10)\n`;
  const bareStack = `Error: boom\n    at ${esmUrl}:2:10\n`;

  assert.match(extractTopFaultCodePin(wrappedStack, ws), /win_esm_pin_marker/);
  assert.match(extractTopFaultCodePin(bareStack, ws), /win_esm_pin_marker/);

  const uncStack = 'Error: unc\n    at fn (file:////evil-host/share/app.mjs:2:10)\n';
  assert.equal(extractTopFaultCodePin(uncStack, ws), '');
});

test('AUD-116: maskTerminalOutput preserves error headlines mentioning node_modules/node:internal and restores lines when all lines are folded', () => {
  const modNotFoundLog = [
    "Error: Cannot find module 'C:/project/node_modules/missing-pkg/index.js'",
    '    at Module._resolveFilename (node:internal/modules/cjs/loader:1145:15)',
    '    at Module._load (node:internal/modules/cjs/loader:986:27)',
    '    at executeUserEntryPoint (node:internal/modules/run_main:174:12)',
  ].join('\n');

  const res = maskTerminalOutput(modNotFoundLog, 1);
  assert.ok(
    res.masked.includes("Error: Cannot find module 'C:/project/node_modules/missing-pkg/index.js'"),
    `Expected error headline preserved, got:\n${res.masked}`
  );
  assert.match(res.masked, /\[\.\.\. 3 internal frames folded\]/);

  // When every single line is an internal stack frame, keptRealLines===0 fallback restores the original lines
  const allInternalLog = [
    '    at Module._resolveFilename (node:internal/modules/cjs/loader:1145:15)',
    '    at Module._load (node:internal/modules/cjs/loader:986:27)',
  ].join('\n');
  const fallbackRes = maskTerminalOutput(allInternalLog, 1);
  assert.ok(fallbackRes.masked.includes('Module._resolveFilename'));
  assert.doesNotMatch(fallbackRes.masked, /internal frames folded/);
});
