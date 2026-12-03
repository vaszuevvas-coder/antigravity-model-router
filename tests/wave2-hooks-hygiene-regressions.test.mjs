import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { ROOT_DIR, registerSuiteLifecycle, makeTempDir } from './helpers/router-test-env.mjs';
import {
  buildRoutingDecisionWhy,
  classifyTaskAndPruneTools,
  detectPromptIntentSignals,
  estimateCodebaseScope,
  estimateTaskGradeAndThinkingBudget,
  hasExplicitSkillMention,
  isSkillCompatibleWithProject,
} from '../core/tool-pruner.mjs';
import {
  DYNAMIC_HANDOFF_TTL_MS,
  clearSessionHandoff,
  formatHandoffForSessionStart,
  isInternalAutonomousText,
  recordHandoffAction,
  recordHandoffGoal,
} from '../core/session-handoff.mjs';
import {
  formatBlackboardForSubagent,
  resetExecutionTracker,
  updateTaskBlackboard,
} from '../core/execution-tracker.mjs';
import {
  SESSION_START_MAX_CHARS,
  buildCacheAlignedInjection,
  handlePreInvocation,
  handleSessionStart,
} from '../core/hook-runner.mjs';

registerSuiteLifecycle(test);

test('1. Read-only questions suppress auto confidentSemanticSkills unless explicitly mentioned; domain skills respect projectPassport', () => {
  const genericReadOnly = classifyTaskAndPruneTools(
    'Сколько у меня сейчас есть песочниц и как устроена карта проекта?',
    { toolPruning: true },
    {
      semanticSkills: [
        { slug: 'cli-anything-harness', score: 0.74, deltaVsNone: 0.12, confident: true },
        { slug: 'deep-stress-auditor', score: 0.69, deltaVsNone: 0.1, confident: true },
      ],
      projectPassport: { stack: 'Node.js ESM' },
    }
  );
  assert.deepEqual(genericReadOnly.matchedSkills, [], 'Read-only question must not auto-match semantic skills');
  assert.doesNotMatch(genericReadOnly.allowedHint, /\[Semantic Skill Match:/);

  const explicitReadOnly = classifyTaskAndPruneTools(
    'Расскажи, как работает deep-stress-auditor в этом проекте?',
    { toolPruning: true },
    {
      semanticSkills: [
        { slug: 'deep-stress-auditor', score: 0.72, deltaVsNone: 0.11, confident: true },
      ],
      projectPassport: { stack: 'Node.js ESM' },
    }
  );
  assert.equal(hasExplicitSkillMention('как работает deep-stress-auditor?', 'deep-stress-auditor'), true);
  assert.ok(explicitReadOnly.matchedSkills.includes('deep-stress-auditor'));
  assert.match(explicitReadOnly.allowedHint, /\[Semantic Skill Match: deep-stress-auditor/);

  // Domain skill compatibility check against projectPassport.stack
  assert.equal(
    isSkillCompatibleWithProject('cli-anything-harness', 'Обнови конфигурацию сервера', { stack: 'Node.js ESM' }),
    false
  );
  assert.equal(
    isSkillCompatibleWithProject('cli-anything-harness', 'Сделай --json cli wrapper для Blender', { stack: 'Node.js ESM' }),
    true
  );

  const incompatibleAction = classifyTaskAndPruneTools(
    'Исправь баг с кэшем сессий в core/hook-runner.mjs',
    { toolPruning: true },
    {
      semanticSkills: [
        { slug: 'cli-anything-harness', score: 0.81, deltaVsNone: 0.15, confident: true },
      ],
      projectPassport: { stack: 'Node.js ESM / Antigravity Plugin' },
    }
  );
  assert.equal(incompatibleAction.matchedSkills.includes('cli-anything-harness'), false);
  assert.doesNotMatch(incompatibleAction.allowedHint, /cli-anything-harness/);
});

test('2. SessionStart handoff enforces 30m TTL independently of hasPassport and filters [WAVE_LEASE:...] markers', () => {
  const ws = makeTempDir('amr-w2-handoff-ttl-');
  try {
    fs.writeFileSync(
      path.join(ws, 'package.json'),
      JSON.stringify({ name: 'demo-esm', type: 'module' }),
      'utf8'
    );

    // Autonomous wave-lease prompts must be rejected on write
    assert.equal(isInternalAutonomousText('[WAVE_LEASE:abc123] Autonomous Fix Wave wave-08'), true);
    recordHandoffGoal({
      workspaceRoot: ws,
      conversationId: 'conv-wave-lease',
      userPrompt: '[WAVE_LEASE:d08478949] Autonomous Fix Wave wave-08-sidecars in repo',
      domain: 'algo_refactor',
    });
    const afterLeaseWrite = formatHandoffForSessionStart(ws, 'fresh-chat');
    assert.doesNotMatch(afterLeaseWrite, /WAVE_LEASE|Autonomous Fix Wave/i);

    // Record real goal & touched file, then backdate updatedAt beyond 30m TTL
    recordHandoffGoal({
      workspaceRoot: ws,
      conversationId: 'conv-real-1',
      userPrompt: 'Refactor cache invalidation pipeline in core/router.mjs',
      domain: 'algo_refactor',
    });
    recordHandoffAction({
      workspaceRoot: ws,
      conversationId: 'conv-real-1',
      filePath: path.join(ws, 'core', 'router.mjs'),
      verifyOk: true,
    });

    const freshOut = formatHandoffForSessionStart(ws, 'conv-real-2');
    assert.match(freshOut, /Project Passport:/);
    assert.match(freshOut, /Recent tasks:.*Refactor cache invalidation/);

    // Manually age session-handoff.json past DYNAMIC_HANDOFF_TTL_MS (30 min) and inject legacy WAVE_LEASE
    const handoffFile = path.join(ws, '.agents', 'session-handoff.json');
    const doc = JSON.parse(fs.readFileSync(handoffFile, 'utf8'));
    doc.updatedAt = new Date(Date.now() - DYNAMIC_HANDOFF_TTL_MS - 120_000).toISOString();
    doc.recentGoals.unshift('[WAVE_LEASE:deadbeef] Legacy leaked wave lease');
    fs.writeFileSync(handoffFile, JSON.stringify(doc, null, 2), 'utf8');

    const expiredOut = formatHandoffForSessionStart(ws, 'conv-real-3');
    assert.match(expiredOut, /## Project Passport:/);
    assert.match(expiredOut, /Project Passport: Node\.js ESM/);
    assert.doesNotMatch(expiredOut, /Recent tasks:/, 'Expired dynamic goals must be dropped even when hasPassport=true');
    assert.doesNotMatch(expiredOut, /Touched files:/, 'Expired touched files must be dropped even when hasPassport=true');
    assert.doesNotMatch(expiredOut, /WAVE_LEASE/, 'Legacy WAVE_LEASE markers must be filtered out');
  } finally {
    clearSessionHandoff(ws);
  }
});

test('3. Shared Task Blackboard does not leak into fresh standalone chats, while subagent/swarm_worker still gets it', async () => {
  resetExecutionTracker();
  const ws = makeTempDir('amr-w2-bb-iso-');
  fs.writeFileSync(path.join(ws, 'package.json'), JSON.stringify({ name: 'bb-iso', type: 'module' }), 'utf8');

  // Autonomous marker in blackboard goal must be stripped
  const leaseUpdate = updateTaskBlackboard({
    workspaceRoot: ws,
    conversationId: 'chat-autonomous',
    goal: '[WAVE_LEASE:999] Autonomous Fix Wave wave-03',
  });
  assert.equal(leaseUpdate.goal, '');

  // Active chat A updates its blackboard
  updateTaskBlackboard({
    workspaceRoot: ws,
    conversationId: 'chat-A',
    goal: 'Implement payment webhook signature verification',
    activeContracts: ['verifyWebhookSignature'],
  });

  // Fresh standalone chat B must NOT receive chat A's blackboard
  const standaloneFresh = formatBlackboardForSubagent({
    workspaceRoot: ws,
    conversationId: 'chat-B-fresh',
    role: 'standalone',
  });
  assert.equal(standaloneFresh, '', 'Fresh standalone chat must not receive foreign Shared Task Blackboard');

  // Subagent / swarm_worker in same workspace SHOULD receive chat A's blackboard
  const subagentBb = formatBlackboardForSubagent({
    workspaceRoot: ws,
    conversationId: 'subagent-B-1',
    role: 'subagent',
  });
  assert.match(subagentBb, /Shared Task Blackboard/);
  assert.match(subagentBb, /Implement payment webhook signature verification/);

  // E2E handleSessionStart for fresh standalone chat must not inject chat-A blackboard
  const startInj = await handleSessionStart(
    { workspaceRoot: ws, conversationId: 'chat-C-brand-new' },
    { sessionHandoff: true, repoMap: true, ramCacheEnabled: false, sqliteKnowledgeEnabled: false, pitfallLedger: false }
  );
  const startText = startInj?.injectSteps?.[0]?.systemMessage?.systemMessage || '';
  assert.doesNotMatch(startText, /Shared Task Blackboard/, 'handleSessionStart(standalone) must not inject foreign blackboard');
});

test('4. SessionStart prologue enforces hard total character ceiling with section priority (rules -> passport -> pitfalls -> handoff -> repoMap)', () => {
  const bigPitfalls = '## Pitfall Ledger:\n' + '- Avoid mutable global cache mutation in worker threads.\n'.repeat(40);
  const bigHandoff = [
    '## Auto-Handoff (Previous Chat State):',
    '- Project Passport: Node.js ESM | Entry: core/hook-runner.mjs',
    '- Recent tasks: ' + 'Refactor parser pipeline '.repeat(20),
    '- Touched files: `core/a.mjs` (OK)',
  ].join('\n');
  const bigRepoMap = '### `core/huge.mjs`\n' + '- `fn()` [L1-L50]\n'.repeat(600);

  const tightCap = 3200;
  const inj = buildCacheAlignedInjection({
    isSessionStart: true,
    maxTotalChars: tightCap,
    pitfallsMarkdown: bigPitfalls,
    handoffMarkdown: bigHandoff,
    repoMapMarkdown: bigRepoMap,
    repoMapMaxChars: 8000,
    state: { pitfallLedger: true, sessionHandoff: true, repoMap: true },
  });
  const msg = inj.injectSteps?.[0]?.systemMessage?.systemMessage || '';
  assert.ok(msg.length <= tightCap, `SessionStart length ${msg.length} exceeded hard cap ${tightCap}`);
  assert.match(msg, /Project Passport: Node\.js ESM/, 'Project Passport must be prioritized ahead of repoMap');

  // Default ceiling also strictly caps giant payloads
  const defaultInj = buildCacheAlignedInjection({
    isSessionStart: true,
    pitfallsMarkdown: bigPitfalls.repeat(5),
    handoffMarkdown: bigHandoff.repeat(5),
    repoMapMarkdown: bigRepoMap.repeat(5),
    repoMapMaxChars: 25000,
    state: { pitfallLedger: true, sessionHandoff: true, repoMap: true },
  });
  const defaultMsg = defaultInj.injectSteps?.[0]?.systemMessage?.systemMessage || '';
  assert.ok(
    defaultMsg.length <= SESSION_START_MAX_CHARS,
    `Default SessionStart length ${defaultMsg.length} exceeded SESSION_START_MAX_CHARS (${SESSION_START_MAX_CHARS})`
  );
});

test('5. decisionWhy deterministically explains model selection and surfaces in 3D Triage', () => {
  const why = buildRoutingDecisionWhy({
    scope: {
      matchedFiles: ['core/hook-runner.mjs', 'core/tool-pruner.mjs'],
      maxFileLines: 1509,
      totalReverseDependents: 5,
    },
    matrix3D: { breadth: 'moderate', depth: 'deep', risk: 'critical' },
    recModel: 'Neon · High',
    fragilitySummary: { maxFragilityScore: 75 },
    quotaPacerStatus: 'tight',
    circuitBreakerStatus: true,
  });
  assert.equal(
    why,
    'Why: 2 files, max 1509L (dense), blast=5, fragile 75/100, risk=critical, quota=tight, breaker=tripped -> Neon · High'
  );

  const budgetRes = estimateTaskGradeAndThinkingBudget(
    'Исправь race condition и утечку памяти в core/hook-runner.mjs',
    { uiLanguage: 'ru', subscriptionTier: 'pro', confirmBeforeRun: true },
    {
      fragilitySummary: { maxFragilityScore: 68 },
      fragilityDepthBoost: 1,
      quotaPacerStatus: 'warning',
      circuitBreakerStatus: false,
      precomputedScope: {
        matchedFiles: ['core/hook-runner.mjs'],
        maxFileLines: 1200,
        totalReverseDependents: 4,
        scopeTier: 'CRITICAL',
        scopeHint: '',
        signals: {
          isReadOnlyQuestion: false,
          isFollowUpMultiTarget: false,
          hasMutationVerb: true,
        },
      },
    }
  );
  assert.ok(typeof budgetRes.decisionWhy === 'string' && budgetRes.decisionWhy.startsWith('Why: '));
  assert.match(budgetRes.decisionWhy, /1 file, max 1200L \(dense\), blast=4, fragile 68\/100, risk=.*quota=warning ->/);
  assert.equal(budgetRes.selectorEval.decisionWhy, budgetRes.decisionWhy);
  assert.ok(
    budgetRes.budgetHint.includes(budgetRes.decisionWhy),
    '3D Triage header must surface decisionWhy'
  );
});

test('8. Wave 1: External GitHub URL review classifies as READ_ONLY without local Zero-Turn/Swarm/github-publish-guard noise; rules/AGENTS.md <= 7200 bytes', async () => {
  const reviewPrompt =
    'https://github.com/vaszuevvas-coder/antigravity-model-router Найди этот репозиторий в интернете, посмотри описание, проанализируй его, можешь скачать, просканировать код, скажи мне, насколько это расширение необходимо, и оцени его как профессиональный разработчик.';

  const sig = detectPromptIntentSignals(reviewPrompt);
  assert.equal(sig.isExternalUrlReview, true, 'External GitHub review prompt must set isExternalUrlReview');
  assert.equal(sig.isReadOnlyQuestion, true, 'External GitHub review prompt must be READ_ONLY');
  assert.equal(sig.hasMutationVerb, false);

  // Repo slug containing mutation verbs ("create", "fix") must not poison hasMutationVerb
  const slugSig = detectPromptIntentSignals(
    'https://github.com/org/create-auto-fix-tool посмотри репозиторий и оцени его архитектуру.'
  );
  assert.equal(slugSig.hasMutationVerb, false);
  assert.equal(slugSig.isExternalUrlReview, true);
  assert.equal(slugSig.isReadOnlyQuestion, true);

  // Counterfactual negative cases
  const localhostEdit = detectPromptIntentSignals('http://localhost:3000 почини кнопку в сайдбаре');
  assert.equal(localhostEdit.isExternalUrlReview, false);
  assert.equal(localhostEdit.isReadOnlyQuestion, false);

  const externalPlusLocalEdit = detectPromptIntentSignals(
    'Посмотри https://github.com/org/lib и внедри аналогичный кэш в наш core/hook-runner.mjs'
  );
  assert.equal(externalPlusLocalEdit.isExternalUrlReview, false);
  assert.equal(externalPlusLocalEdit.hasMutationVerb, true);
  assert.equal(externalPlusLocalEdit.isReadOnlyQuestion, false);

  const localAudit = detectPromptIntentSignals('Проведи стресс-аудит нашего репозитория');
  assert.equal(localAudit.isExternalUrlReview, false);
  assert.equal(localAudit.isReadOnlyQuestion, false);

  // Scope & skill suppression
  const scope = estimateCodebaseScope(reviewPrompt, { wsPath: ROOT_DIR });
  assert.equal(scope.scopeTier, 'READ_ONLY');

  const pruned = classifyTaskAndPruneTools(reviewPrompt, { toolPruning: true });
  assert.equal(
    pruned.matchedSkills.includes('github-publish-guard'),
    false,
    'External GitHub URL review must not trigger github-publish-guard'
  );
  assert.doesNotMatch(pruned.allowedHint || '', /github-publish-guard/);

  // Full PreInvocation end-to-end noise check
  const preRes = await handlePreInvocation(
    {
      conversationId: 'wave1-external-url-review',
      workspacePaths: [ROOT_DIR],
      userPrompt: reviewPrompt,
    },
    {
      uiLanguage: 'ru',
      subscriptionTier: 'ultra',
      ramCacheEnabled: true,
      zeroTurnSlices: true,
      thinkingLimiter: true,
      swarmMode: 'auto_xl',
      confirmBeforeRun: true,
      confirmThreshold: 'ALL',
      gpuEnabled: false,
    }
  );
  const injected = (preRes?.injectSteps || [])
    .map((s) => s?.ephemeralMessage || s?.systemMessage?.systemMessage || '')
    .join('\n');
  assert.match(injected, /\[Read-Only\]/);
  assert.doesNotMatch(injected, /Zero-Turn Gold Context|Adaptive Swarm|Auto Tech Spec|github-publish-guard|Critical-Blast/);
  assert.ok(injected.length < 900, `Expected compact <900 char injection for external review, got ${injected.length}`);

  // rules/AGENTS.md size & line budget
  const agentsPath = path.join(ROOT_DIR, 'rules', 'AGENTS.md');
  const agentsBytes = fs.statSync(agentsPath).size;
  const agentsLines = fs.readFileSync(agentsPath, 'utf8').trim().split(/\r?\n/).length;
  assert.ok(agentsBytes <= 7200, `rules/AGENTS.md must stay <= 7200 bytes, got ${agentsBytes}`);
  assert.ok(agentsLines <= 42, `rules/AGENTS.md must stay <= 42 lines, got ${agentsLines}`);
});
