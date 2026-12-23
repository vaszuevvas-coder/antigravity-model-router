import { ROOT_DIR, SUITE_CACHE_DIR, makeTempDir, registerSuiteLifecycle } from './helpers/router-test-env.mjs';
import { readPanelServerBundle } from './helpers/source-bundle.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import http from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { atomicWriteJsonSync, withFileLockSync } from '../core/safe-json.mjs';

registerSuiteLifecycle(test);

function cleanupTurnCacheEntries(turnCachePath, matchFn) {
  try {
    if (!fs.existsSync(turnCachePath)) return;
    withFileLockSync(turnCachePath, () => {
      if (!fs.existsSync(turnCachePath)) return;
      const cur = JSON.parse(fs.readFileSync(turnCachePath, 'utf8'));
      if (!cur?.turns || typeof cur.turns !== 'object') return;
      let removed = false;
      for (const k of Object.keys(cur.turns)) {
        if (matchFn(k)) {
          delete cur.turns[k];
          removed = true;
        }
      }
      if (removed) {
        atomicWriteJsonSync(turnCachePath, cur);
      }
    });
  } catch {}
}

import { estimateTaskGradeAndThinkingBudget, detectPromptIntentSignals } from '../core/tool-pruner.mjs';
import { handlePreInvocation, handlePreToolUse } from '../core/hook-runner.mjs';
import {
  generateIdleModuleSymbolCard,
  getMsSinceLastForegroundGpu,
  ollamaHttpJson,
  preemptBackgroundGpuWork,
  registerBackgroundGpuController,
  reviewGitDiffHunkLocally,
} from '../core/local-gpu-engine.mjs';
import {
  BackgroundSentinel,
  extractRelativeImportSpecs,
  readCachedSentinelSnapshot,
} from '../core/background-sentinel.mjs';
import { RamMemoryEngine } from '../core/ram-memory-engine.mjs';

const AGENT_SHIELD_MARKER = true;

test('1. Two-Phase ask_question Gate: prevAskQuestionCalled false vs true vs undefined + E2E PreInvocation', async () => {
  // 1a) Legacy undefined prevAskQuestionCalled preserves immediate Plan Approved Follow-Up (backward compatibility)
  const legacyFollow = estimateTaskGradeAndThinkingBudget(
    'Погнали!',
    { confirmBeforeRun: true, confirmThreshold: 'M' },
    {
      prevTurnGrade: 'XL',
      prevTurnMatrix: { breadth: 'wide', depth: 'deep_arch', riskMode: 'critical_blast', tensorId: 'wide_deep_critical' },
    }
  );
  assert.equal(legacyFollow.isApprovalFollowUp, true);
  assert.equal(legacyFollow.grade, 'XL');
  assert.match(legacyFollow.budgetHint, /\[Plan Approved Follow-Up \(XL\)\]/);

  // 1b) Explicit prevAskQuestionCalled: false after text-only Read-Only turn triggers [Two-Phase Plan Gate]
  const sigMenu = detectPromptIntentSignals('Давай перейдем к меню и запускаем');
  assert.equal(sigMenu.isApprovalFollowUp, true);

  const twoPhase = estimateTaskGradeAndThinkingBudget(
    'Давай перейдем к меню и запускаем',
    { confirmBeforeRun: true, confirmThreshold: 'M' },
    {
      prevTurnGrade: 'S',
      prevWasReadOnly: true,
      prevProposedGrade: 'L',
      prevAskQuestionCalled: false,
    }
  );
  assert.equal(twoPhase.requiresTwoPhaseGate, true);
  assert.equal(twoPhase.isApprovalFollowUp, false);
  assert.equal(twoPhase.grade, 'L');
  assert.match(twoPhase.budgetHint, /\[Two-Phase Plan Gate \(L\)\]/);
  assert.match(twoPhase.budgetHint, /MUST call ask_question NOW/);

  // 1c) Explicit prevAskQuestionCalled: true proceeds immediately with [Plan Approved Follow-Up]
  const approvedAfterPopup = estimateTaskGradeAndThinkingBudget(
    'Запускаем',
    { confirmBeforeRun: true, confirmThreshold: 'M' },
    {
      prevTurnGrade: 'L',
      prevAskQuestionCalled: true,
    }
  );
  assert.equal(approvedAfterPopup.isApprovalFollowUp, true);
  assert.equal(approvedAfterPopup.grade, 'L');
  assert.match(approvedAfterPopup.budgetHint, /\[Plan Approved Follow-Up \(L\)\]/);

  // 1d) Full E2E hook-runner flow: Read-Only -> Short Approval (Two-Phase Gate) -> ask_question -> Short Approval (Execute)
  const convoId = `conv-two-phase-${process.pid}-${Date.now()}`;
  const turnCachePath = path.join(SUITE_CACHE_DIR, 'pre-invocation-turn.json');
  const tmpWs = makeTempDir('amr-twophase-ws-');
  fs.writeFileSync(path.join(tmpWs, 'app.mjs'), 'export const x = 1;\n', 'utf8');
  const getInjectedMsg = (res) =>
    (res?.injectSteps || [])
      .map((s) => s?.ephemeralMessage || s?.systemMessage?.systemMessage || '')
      .join('\n');

  try {
    // Turn 1: Read-only analytical question
    const turn1 = await handlePreInvocation(
      {
        conversationId: convoId,
        workspacePath: tmpWs,
        userInput: 'А если мы например добавим всё? От этого станет хуже?',
      },
      { confirmBeforeRun: true, confirmThreshold: 'M', ramCacheEnabled: false, thinkingLimiter: true }
    );
    assert.match(getInjectedMsg(turn1), /\[Read-Only/);

    // Turn 2: User says "Давай запускаем" without an ask_question popup having occurred in Turn 1
    const turn2 = await handlePreInvocation(
      {
        conversationId: convoId,
        workspacePath: tmpWs,
        userInput: 'Давай запускаем',
      },
      { confirmBeforeRun: true, confirmThreshold: 'M', ramCacheEnabled: false, thinkingLimiter: true }
    );
    assert.match(getInjectedMsg(turn2), /\[Two-Phase Plan Gate/);

    // Agent calls ask_question in Turn 2
    const askRes = await handlePreToolUse(
      {
        conversationId: convoId,
        workspacePath: tmpWs,
        toolName: 'ask_question',
        args: {
          questions: [
            {
              question: 'План автопилота: модули фонового стража. Объём: M. Запускаем?',
              options: [
                '(Recommended) Внедрить фоновый координатор в app.mjs с автотестами (на Hydrogen · Средний)',
                'Минимальный контур: добавить только проверку контрактов в app.mjs без фонового цикла',
                'Только read-only диагностика app.mjs без записи на диск',
              ],
            },
          ],
        },
      },
      { confirmBeforeRun: true, pureCognitiveTriage: true }
    );
    assert.equal(askRes.decision, 'allow');

    // Turn 3: User approves -> now proceeds directly without re-asking!
    const turn3 = await handlePreInvocation(
      {
        conversationId: convoId,
        workspacePath: tmpWs,
        userInput: 'Погнали!',
      },
      { confirmBeforeRun: true, confirmThreshold: 'M', ramCacheEnabled: false, thinkingLimiter: true }
    );
    assert.match(getInjectedMsg(turn3), /\[Plan Approved Follow-Up/);
  } finally {
    try { fs.rmSync(tmpWs, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }); } catch {}
    cleanupTurnCacheEntries(turnCachePath, (k) => k.includes(convoId));
  }
});

test('1b. Short Russian approvals ("Да", "Да!", "Исправляем") + PreToolUse Pre-Task Gate Guard (warn-then-allow & artifact exempt)', async () => {
  for (const phrase of ['Да', 'Да!', 'Исправляем']) {
    const sig = detectPromptIntentSignals(phrase);
    assert.equal(sig.isApprovalFollowUp, true, `"${phrase}" must be recognized as short approval`);
  }

  const twoPhaseBareYes = estimateTaskGradeAndThinkingBudget(
    'Да',
    { confirmBeforeRun: true, confirmThreshold: 'ALL', orchestratorSmartSynergy: false },
    {
      prevTurnGrade: 'S',
      prevWasReadOnly: true,
      prevProposedGrade: 'M',
      prevAskQuestionCalled: false,
    }
  );
  assert.equal(twoPhaseBareYes.requiresTwoPhaseGate, true);
  assert.match(twoPhaseBareYes.budgetHint, /\[Two-Phase Plan Gate/);

  const baseId = `conv-edit-gate-${process.pid}-${Date.now()}`;
  const convo1 = `${baseId}-main`;
  const convo2 = `${baseId}-retry`;
  const convo3 = `${baseId}-worker`;
  const prevCacheDir = process.env.TUNNEL_CACHE_DIR;
  const isoCacheDir = makeTempDir('amr-editgate-cache-');
  process.env.TUNNEL_CACHE_DIR = isoCacheDir;
  const turnCachePath = path.join(isoCacheDir, 'pre-invocation-turn.json');
  const swarmRolesPath = path.join(isoCacheDir, 'swarm-roles.json');
  const tmpWs = makeTempDir('amr-editgate-ws-');
  const appPath = path.join(tmpWs, 'app.mjs');
  fs.writeFileSync(appPath, 'export const x = 1;\n', 'utf8');

  try {
    const pre = await handlePreInvocation(
      {
        hookEventName: 'PreInvocation',
        conversationId: convo1,
        workspacePaths: [tmpWs],
        lastUserInput: 'Исправь функцию x в app.mjs',
        modelName: 'gemini-4-hydrogen-medium',
      },
      {
        showBadge: true,
        confirmBeforeRun: true,
        confirmThreshold: 'ALL',
        orchestratorSmartSynergy: false,
        ramCacheEnabled: false,
        thinkingLimiter: true,
      }
    );
    const hasGateHint = (pre?.injectSteps || []).some(
      (s) => typeof s?.ephemeralMessage === 'string' && s.ephemeralMessage.includes('[Pre-Task Gate: ON')
    );
    const hasCrashBadge = (pre?.injectSteps || []).some(
      (s) => s?.systemMessage && s.systemMessage.metadata && Object.hasOwn(s.systemMessage.metadata, 'user_markdown')
    );
    assert.equal(hasGateHint, true, 'PreInvocation must emit Pre-Task Gate: ON');
    assert.equal(hasCrashBadge, false, 'PreInvocation must not append metadata.user_markdown by default');

    const deniedEdit = await handlePreToolUse(
      {
        conversationId: convo1,
        workspacePaths: [tmpWs],
        toolName: 'edit_file',
        args: { Path: appPath, Target: 'export const x = 1;', Replacement: 'export const x = 2;' },
      },
      { confirmBeforeRun: true, confirmThreshold: 'ALL', orchestratorSmartSynergy: false }
    );
    assert.equal(deniedEdit.decision, 'deny');
    assert.match(deniedEdit.reason, /\[Pre-Task Gate Guard\]/);

    const artifactAllowed = await handlePreToolUse(
      {
        conversationId: convo1,
        workspacePaths: [tmpWs],
        toolName: 'write_file',
        args: {
          Path: path.join(tmpWs, '.gemini', 'antigravity', 'brain', 't1', 'plan.md'),
          Content: '# Plan\n',
          ArtifactMetadata: { Summary: 'Plan', UserFacing: true, RequestFeedback: true },
        },
      },
      { confirmBeforeRun: true, confirmThreshold: 'ALL', orchestratorSmartSynergy: false }
    );
    assert.equal(artifactAllowed.decision, 'allow', 'Artifact writes must bypass Pre-Task Gate Guard');

    const askAllowed = await handlePreToolUse(
      {
        conversationId: convo1,
        workspacePaths: [tmpWs],
        toolName: 'ask_question',
        args: {
          questions: [
            {
              question: 'План автопилота: обновление app.mjs. Объём: S. Рекомендуемая мощность: Hydrogen · Средний. Запускаем?',
              options: [
                '(Recommended) Обновить app.mjs точечно на Hydrogen · Средний с проверкой синтаксиса',
                'Расширенный патч app.mjs с дополнительным модульным тестом',
                'Только read-only проверка app.mjs без записи на диск',
              ],
            },
          ],
        },
      },
      { confirmBeforeRun: true, pureCognitiveTriage: true }
    );
    assert.equal(askAllowed.decision, 'allow');

    const editAfterAsk = await handlePreToolUse(
      {
        conversationId: convo1,
        workspacePaths: [tmpWs],
        toolName: 'edit_file',
        args: { Path: appPath, Target: 'export const x = 1;', Replacement: 'export const x = 2;' },
      },
      { confirmBeforeRun: true, confirmThreshold: 'ALL', orchestratorSmartSynergy: false }
    );
    assert.equal(editAfterAsk.decision, 'allow', 'Edit after ask_question must be allowed');

    // Separate convos verify one-shot warn-then-allow & swarm_worker bypass
    await handlePreInvocation(
      {
        hookEventName: 'PreInvocation',
        conversationId: convo3,
        workspacePaths: [tmpWs],
        systemPrompt: '<swarm_worker> edit app.mjs',
        lastUserInput: 'edit app.mjs',
      },
      { confirmBeforeRun: true, confirmThreshold: 'ALL', orchestratorSmartSynergy: false, ramCacheEnabled: false, thinkingLimiter: true }
    );
    const workerBypass = await handlePreToolUse(
      {
        conversationId: convo3,
        workspacePaths: [tmpWs],
        systemPrompt: '<swarm_worker> edit app.mjs',
        prompt: 'edit app.mjs',
        toolName: 'edit_file',
        args: { Path: appPath, Target: 'export const x = 1;', Replacement: 'export const x = 2;' },
      },
      { confirmBeforeRun: true, confirmThreshold: 'ALL', orchestratorSmartSynergy: false }
    );
    assert.equal(workerBypass.decision, 'allow', 'swarm_worker must bypass interactive Pre-Task Gate Guard');

    await handlePreInvocation(
      {
        hookEventName: 'PreInvocation',
        conversationId: convo2,
        workspacePaths: [tmpWs],
        lastUserInput: 'Исправь функцию x в app.mjs',
      },
      { confirmBeforeRun: true, confirmThreshold: 'ALL', orchestratorSmartSynergy: false, ramCacheEnabled: false, thinkingLimiter: true }
    );
    const firstDeny = await handlePreToolUse(
      {
        conversationId: convo2,
        workspacePaths: [tmpWs],
        toolName: 'edit_file',
        args: { Path: appPath, Target: 'export const x = 1;', Replacement: 'export const x = 2;' },
      },
      { confirmBeforeRun: true, confirmThreshold: 'ALL', orchestratorSmartSynergy: false }
    );
    assert.equal(firstDeny.decision, 'deny');

    const secondDeny = await handlePreToolUse(
      {
        conversationId: convo2,
        workspacePaths: [tmpWs],
        toolName: 'edit_file',
        args: { Path: appPath, Target: 'export const x = 1;', Replacement: 'export const x = 2;' },
      },
      { confirmBeforeRun: true, confirmThreshold: 'ALL', orchestratorSmartSynergy: false }
    );
    assert.equal(secondDeny.decision, 'deny', 'Second edit attempt without ask_question must remain denied');

    await handlePreToolUse(
      {
        conversationId: convo2,
        workspacePaths: [tmpWs],
        toolName: 'ask_question',
        args: { questions: [{ question: 'Подтвердить правку?', options: ['Да'] }] },
      },
      { confirmBeforeRun: true, confirmThreshold: 'ALL', orchestratorSmartSynergy: false }
    );

    const afterAskAllow = await handlePreToolUse(
      {
        conversationId: convo2,
        workspacePaths: [tmpWs],
        toolName: 'edit_file',
        args: { Path: appPath, Target: 'export const x = 1;', Replacement: 'export const x = 2;' },
      },
      { confirmBeforeRun: true, confirmThreshold: 'ALL', orchestratorSmartSynergy: false }
    );
    assert.equal(afterAskAllow.decision, 'allow', 'Edit after ask_question must be allowed');

    const convoOrch = `${baseId}-orch`;
    await handlePreInvocation(
      {
        hookEventName: 'PreInvocation',
        conversationId: convoOrch,
        workspacePaths: [tmpWs],
        lastUserInput: 'Выполни рефакторинг маршрутизатора в нескольких файлах',
        modelName: 'Orchestrator (Neon)',
      },
      { confirmBeforeRun: true, confirmThreshold: 'M', orchestratorSmartSynergy: false, ramCacheEnabled: false }
    );
    const exitPlanDeny = await handlePreToolUse(
      {
        conversationId: convoOrch,
        workspacePaths: [tmpWs],
        toolName: 'exit_plan_mode',
        args: { plan: 'Рефакторинг' },
      },
      { confirmBeforeRun: true, confirmThreshold: 'M', orchestratorSmartSynergy: false }
    );
    assert.equal(exitPlanDeny.decision, 'deny', 'Orchestrator exit_plan_mode before ask_question must be denied');

    await handlePreToolUse(
      {
        conversationId: convoOrch,
        workspacePaths: [tmpWs],
        toolName: 'ask_question',
        args: { questions: [{ question: 'Утвердить план?', options: ['Да'] }] },
      },
      { confirmBeforeRun: true, confirmThreshold: 'M', orchestratorSmartSynergy: false }
    );
    const exitPlanAllow = await handlePreToolUse(
      {
        conversationId: convoOrch,
        workspacePaths: [tmpWs],
        toolName: 'exit_plan_mode',
        args: { plan: 'Рефакторинг' },
      },
      { confirmBeforeRun: true, confirmThreshold: 'M', orchestratorSmartSynergy: false }
    );
    assert.equal(exitPlanAllow.decision, 'allow', 'Orchestrator exit_plan_mode after ask_question must be allowed');
  } finally {
    if (prevCacheDir === undefined) delete process.env.TUNNEL_CACHE_DIR;
    else process.env.TUNNEL_CACHE_DIR = prevCacheDir;
    try { fs.rmSync(isoCacheDir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }); } catch {}
    try { fs.rmSync(tmpWs, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }); } catch {}
  }
});

test('2. P0 AbortController Preemption in local-gpu-engine.mjs (background vs foreground Ollama work)', async () => {
  // Manual controller registration & preemption
  const manualCtrl = new AbortController();
  const unreg = registerBackgroundGpuController(manualCtrl);
  assert.equal(manualCtrl.signal.aborted, false);
  const pRes = preemptBackgroundGpuWork('test_manual_p0');
  assert.equal(pRes.preemptedCount, 1);
  assert.equal(manualCtrl.signal.aborted, true);
  assert.ok(getMsSinceLastForegroundGpu() < 1000);
  unreg();

  // Live HTTP server: slow background /api/chat preempted automatically by fast foreground /api/embed
  const server = http.createServer((req, res) => {
    let body = '';
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const parsed = body ? JSON.parse(body) : {};
      if (parsed.model === 'bg-slow-model') {
        const timer = setTimeout(() => {
          res.writeHead(200, { 'Content-Type': 'application/json', Connection: 'close' });
          res.end(JSON.stringify({ message: { content: '{"ok":true}' } }));
        }, 2500);
        req.on('close', () => clearTimeout(timer));
        return;
      }
      res.writeHead(200, { 'Content-Type': 'application/json', Connection: 'close' });
      res.end(JSON.stringify({ embeddings: [[0.1, 0.2, 0.3]] }));
    });
  });

  await new Promise((r) => server.listen(0, '127.0.0.1', r));
  const port = server.address().port;
  const endpoint = `http://127.0.0.1:${port}`;

  try {
    const t0 = Date.now();
    const bgPromise = ollamaHttpJson(
      'POST',
      '/api/chat',
      { model: 'bg-slow-model', messages: [{ role: 'user', content: 'idle work' }] },
      5000,
      endpoint,
      { priority: 'background' }
    );

    // Wait 40ms for background request to be in-flight, then fire foreground P0 GPU embed
    await new Promise((r) => setTimeout(r, 40));
    const fgRes = await ollamaHttpJson(
      'POST',
      '/api/embed',
      { model: 'qwen3-embedding:0.6b', input: 'foreground query' },
      3000,
      endpoint
    );
    const bgRes = await bgPromise;
    const elapsed = Date.now() - t0;

    assert.equal(fgRes.ok, true);
    assert.equal(bgRes.ok, false);
    assert.equal(bgRes.aborted, true);
    assert.ok(elapsed < 1200, `Background request must abort immediately on P0 foreground work (took ${elapsed}ms)`);

    // Direct helper tests with mock httpJsonFn
    const cardRes = await generateIdleModuleSymbolCard({
      relPath: 'core/auth.mjs',
      codeText: 'export function verifyToken(tok) { return Boolean(tok); }',
      exportedSymbols: ['verifyToken'],
      httpJsonFn: async () => ({
        ok: true,
        data: {
          message: {
            content: '```json\n{"purposeRu":"Проверка JWT токенов.","purposeEn":"Verifies JWT tokens.","keyContracts":"verifyToken(tok)"}\n```',
          },
        },
      }),
    });
    assert.equal(cardRes.ok, true);
    assert.equal(cardRes.card.purposeRu, 'Проверка JWT токенов.');
    assert.equal(cardRes.card.keyContracts, 'verifyToken(tok)');

    const diffRes = await reviewGitDiffHunkLocally({
      relPath: 'core/math.mjs',
      diffText: '@@ -1,2 +1,2 @@\n-return a + b;\n+return a.foo.bar;',
      httpJsonFn: async () => ({
        ok: true,
        data: {
          message: {
            content: JSON.stringify({
              findings: [
                {
                  severity: 'high',
                  lineHint: 'L2',
                  issueRu: 'Возможен TypeError при a.foo === undefined',
                  fixPromptRu: 'Добавь опциональную цепочку a?.foo?.bar в core/math.mjs',
                },
              ],
            }),
          },
        },
      }),
    });
    assert.equal(diffRes.ok, true);
    assert.equal(diffRes.findings.length, 1);
    assert.equal(diffRes.findings[0].severity, 'high');
  } finally {
    await new Promise((r) => { server.close(r); server.closeAllConnections?.(); });
  }
});

test('3. Engine A: Shadow Guard broken arity & syntax detection + zero-token clean output', async () => {
  const tmpWs = makeTempDir('amr-sentinel-guard-');
  const tmpCache = makeTempDir('amr-sentinel-cacheA-');

  try {
    const providerFile = path.join(tmpWs, 'provider.mjs');
    const consumerFile = path.join(tmpWs, 'consumer.mjs');

    // Start with broken arity (provider expects 2 required args, consumer passes 1) + broken syntax file
    fs.writeFileSync(
      providerFile,
      'export function computeTotal(price, taxRate) {\n  return price * (1 + taxRate);\n}\n',
      'utf8'
    );
    fs.writeFileSync(
      consumerFile,
      'import { computeTotal } from "./provider.mjs";\nexport const res = computeTotal(100);\n',
      'utf8'
    );
    fs.writeFileSync(path.join(tmpWs, 'broken.json'), '{ "unclosed": true ', 'utf8');

    const ramEng = new RamMemoryEngine({ budgetMb: 32 });
    let ramEngClean = null;
    try {
      await ramEng.warmWorkspaceAsync(tmpWs, { startWatcher: false });

      const guardSentinel = new BackgroundSentinel({ cacheDir: tmpCache });
      const badRes = await guardSentinel.runShadowGuardPass(tmpWs, ramEng);

      assert.equal(badRes.status, 'error');
      assert.ok(badRes.errorCount >= 2);
      assert.ok(badRes.issues.some((i) => i.type === 'arity_mismatch' && i.symbol === 'computeTotal'));
      assert.ok(badRes.issues.some((i) => i.type === 'syntax_error' && i.file === 'broken.json'));

      const promptAlert = guardSentinel.formatSentinelAlertForPrompt(tmpWs);
      assert.match(promptAlert, /^🛡️ \[Shadow Guard\]/);
      assert.ok(promptAlert.split('\n').length <= 3, 'Alert must be <= 3 lines');

      // Fix both issues -> Shadow Guard becomes clean and formatSentinelAlertForPrompt returns '' (zero tokens!)
      fs.writeFileSync(
        consumerFile,
        'import { computeTotal } from "./provider.mjs";\nexport const res = computeTotal(100, 0.2);\n',
        'utf8'
      );
      fs.writeFileSync(path.join(tmpWs, 'broken.json'), '{ "unclosed": false }\n', 'utf8');
      ramEngClean = new RamMemoryEngine({ budgetMb: 32 });
      await ramEngClean.warmWorkspaceAsync(tmpWs, { startWatcher: false });

      const cleanSentinel = new BackgroundSentinel({ cacheDir: tmpCache });
      const cleanRes = await cleanSentinel.runShadowGuardPass(tmpWs, ramEngClean);
      assert.equal(cleanRes.status, 'clean');
      assert.equal(cleanRes.errorCount, 0);
      assert.equal(cleanSentinel.formatSentinelAlertForPrompt(tmpWs), '');
    } finally {
      try { ramEngClean?.close?.(); } catch {}
      try { ramEng.close(); } catch {}
    }
  } finally {
    try { fs.rmSync(tmpWs, { recursive: true, force: true, maxRetries: 10, retryDelay: 60 }); } catch {}
    try { fs.rmSync(tmpCache, { recursive: true, force: true, maxRetries: 10, retryDelay: 60 }); } catch {}
  }
});

test('3b. Engine A: extractRelativeImportSpecs ignores strings, templates, comments, regexes and captures real imports', async () => {
  const sample = [
    '// import { ghost1 } from "./commented.mjs";',
    '/* export * from "./block-commented.mjs"; */',
    'const re = /import\\s+x\\s+from\\s+["\']\\.\\/regex-fake\\.mjs["\']/g;',
    'const strFixture = \'import { computeTotal } from "./provider.mjs";\\nexport const x = 1;\';',
    'const tplFixture = `',
    'import { a } from "./tpl-fake.mjs";',
    'export { b } from "../tpl-reexport.mjs";',
    '`;',
    'const obj = { import: "./obj-key.mjs", export: "./obj-export.mjs" };',
    'obj.import("./method-call.mjs");',
    'const u = import.meta.url;',
    'export const label = "from \'./after-export-const.mjs\'";',
    'import "./side-effect.mjs";',
    'import { alpha, beta as b } from "./real-a.mjs";',
    'import type { MyType } from "../types/shared.js";',
    'import from from "./from-ident.mjs";',
    'export * as ns from "./reexport-ns.mjs";',
    'export type { PublicApi } from "./reexport-type.mjs";',
    'const lazy = import("./dyn.mjs", { with: { type: "json" } });',
    'const tplExpr = `${await import("./tpl-expr-dyn.mjs")}`;',
  ].join('\n');

  const specs = extractRelativeImportSpecs(sample);
  assert.deepEqual(specs, [
    './side-effect.mjs',
    './real-a.mjs',
    '../types/shared.js',
    './from-ident.mjs',
    './reexport-ns.mjs',
    './reexport-type.mjs',
    './dyn.mjs',
    './tpl-expr-dyn.mjs',
  ]);

  const tmpWs = makeTempDir('amr-sentinel-str-imports-');
  const tmpCache = makeTempDir('amr-sentinel-cache3b-');
  try {
    fs.writeFileSync(
      path.join(tmpWs, 'fixture-holder.test.mjs'),
      'const code = \'import { computeTotal } from "./provider.mjs";\\n\';\nexport const len = code.length;\n',
      'utf8'
    );
    const s = new BackgroundSentinel({ cacheDir: tmpCache });
    const res = await s.runShadowGuardPass(tmpWs);
    assert.equal(res.status, 'clean');
    assert.equal(res.errorCount, 0);

    // String/template literals mentioning an imported helper call must NOT trigger arity_mismatch
    fs.writeFileSync(
      path.join(tmpWs, 'safe-json.mjs'),
      'export function withFileLockSync(targetPath, fn, opts = {}) {\n  return fn(targetPath, opts);\n}\n',
      'utf8'
    );
    fs.writeFileSync(
      path.join(tmpWs, 'contract-string-fixture.test.mjs'),
      [
        'import { withFileLockSync } from "./safe-json.mjs";',
        'const hint = "вызов withFileLockSync()";',
        'const tpl = `пример ${hint} и withFileLockSync()`;',
        'export const out = withFileLockSync("a.json", () => tpl);',
      ].join('\n') + '\n',
      'utf8'
    );
    const cleanStringRes = await s.runShadowGuardPass(tmpWs);
    assert.equal(cleanStringRes.status, 'clean', `String literal caused false contract error: ${JSON.stringify(cleanStringRes.issues)}`);

    // Real arity mismatch in code MUST still be caught
    fs.writeFileSync(
      path.join(tmpWs, 'contract-real-bug.mjs'),
      'import { withFileLockSync } from "./safe-json.mjs";\nexport const broken = withFileLockSync();\n',
      'utf8'
    );
    const bugRes = await s.runShadowGuardPass(tmpWs);
    assert.equal(bugRes.status, 'error');
    assert.ok(bugRes.issues.some((i) => i.type === 'arity_mismatch' && i.symbol === 'withFileLockSync' && i.file === 'contract-real-bug.mjs'));
  } finally {
    try { fs.rmSync(tmpWs, { recursive: true, force: true, maxRetries: 10, retryDelay: 60 }); } catch {}
    try { fs.rmSync(tmpCache, { recursive: true, force: true, maxRetries: 10, retryDelay: 60 }); } catch {}
  }
});

test('4. Engine B: Idle Local BugBot git diff audit + SHA-256 deduplication + clear_findings', async () => {
  const tmpWs = makeTempDir('amr-sentinel-bugbot-');
  const tmpCache = makeTempDir('amr-sentinel-cacheB-');

  try {
    execFileSync('git', ['init'], { cwd: tmpWs, windowsHide: true });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: tmpWs, windowsHide: true });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: tmpWs, windowsHide: true });

    const targetFile = path.join(tmpWs, 'wallet.mjs');
    fs.writeFileSync(targetFile, 'export function debit(balance, amount) {\n  return balance - amount;\n}\n', 'utf8');
    execFileSync('git', ['add', '.'], { cwd: tmpWs, windowsHide: true });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: tmpWs, windowsHide: true });

    // Introduce uncommitted diff + lockfile noise (lockfile should be ignored)
    fs.writeFileSync(
      targetFile,
      'export function debit(balance, amount) {\n  return balance.amount.missing - amount;\n}\n',
      'utf8'
    );
    fs.writeFileSync(path.join(tmpWs, 'package-lock.json'), '{"lockfileVersion":3}\n', 'utf8');

    let gpuCalls = 0;
    const mockHttpJson = async (_method, _url, body) => {
      gpuCalls += 1;
      assert.doesNotMatch(JSON.stringify(body), /lockfileVersion/);
      return {
        ok: true,
        data: {
          message: {
            content: JSON.stringify({
              findings: [
                {
                  severity: 'high',
                  lineHint: 'wallet.mjs:2',
                  issueRu: 'Обращение к balance.amount.missing у числового аргумента balance',
                  fixPromptRu: 'Исправь вычитание balance - amount в wallet.mjs',
                },
              ],
            }),
          },
        },
      };
    };

    const s = new BackgroundSentinel({ cacheDir: tmpCache });
    const firstPass = await s.runIdleLocalBugBotPass(tmpWs, null, { httpJsonFn: mockHttpJson });
    assert.equal(firstPass.ok, true);
    assert.equal(gpuCalls, 1);
    assert.equal(firstPass.findingsCount, 1);
    assert.ok(firstPass.reviewedDiffHash.length === 64);

    // Second pass with identical git diff MUST skip GPU via SHA-256 deduplication
    const secondPass = await s.runIdleLocalBugBotPass(tmpWs, null, { httpJsonFn: mockHttpJson });
    assert.equal(secondPass.ok, true);
    assert.equal(secondPass.dedupSkipped, true);
    assert.equal(gpuCalls, 1);

    // Verify cached snapshot reader & clear_findings action
    const cachedSnap = readCachedSentinelSnapshot(tmpWs, null, { cacheDir: tmpCache });
    assert.equal(cachedSnap.bugBot.findingsCount, 1);

    const afterClear = await s.runAction({ action: 'clear_findings', wsPath: tmpWs });
    assert.equal(afterClear.bugBot.findingsCount, 0);
    assert.deepEqual(afterClear.bugBot.findings, []);
  } finally {
    try { fs.rmSync(tmpWs, { recursive: true, force: true, maxRetries: 10, retryDelay: 60 }); } catch {}
    try { fs.rmSync(tmpCache, { recursive: true, force: true, maxRetries: 10, retryDelay: 60 }); } catch {}
  }
});

test('5. Engine C & D: Symbol Cards SHA-256 persistence + bilingual search + Speculative Context hit', async () => {
  const tmpWs = makeTempDir('amr-sentinel-cards-');
  const tmpCache = makeTempDir('amr-sentinel-cacheCD-');

  try {
    fs.writeFileSync(
      path.join(tmpWs, 'sessionVault.mjs'),
      'export function rotateAuthSessionToken(userId) {\n  return `tok_${userId}`;\n}\n',
      'utf8'
    );
    fs.writeFileSync(
      path.join(tmpWs, 'billingCalc.mjs'),
      'export function calculateInvoiceVat(amount) {\n  return amount * 0.2;\n}\n',
      'utf8'
    );

    const ramEng = new RamMemoryEngine({ budgetMb: 32 });
    try {
      await ramEng.warmWorkspaceAsync(tmpWs, { startWatcher: false });

      let cardGpuCalls = 0;
      const mockCardHttp = async (_m, _u, body) => {
        cardGpuCalls += 1;
        const content = body?.messages?.[1]?.content || '';
        if (content.includes('sessionVault.mjs')) {
          return {
            ok: true,
            data: {
              message: {
                content: JSON.stringify({
                  purposeRu: 'Ротация токенов авторизации и защита сессий пользователя.',
                  purposeEn: 'Rotates authentication session tokens and guards user sessions.',
                  keyContracts: 'rotateAuthSessionToken(userId)',
                }),
              },
            },
          };
        }
        return {
          ok: true,
          data: {
            message: {
              content: JSON.stringify({
                purposeRu: 'Расчёт НДС и итоговой суммы счёта.',
                purposeEn: 'Calculates VAT tax for billing invoices.',
                keyContracts: 'calculateInvoiceVat(amount)',
              }),
            },
          },
        };
      };

      const s = new BackgroundSentinel({ cacheDir: tmpCache });
      const pass1 = await s.runIdleSymbolCardsPass(tmpWs, ramEng, { maxFiles: 5, httpJsonFn: mockCardHttp });
      assert.equal(pass1.ok, true);
      assert.equal(pass1.indexedNow, 2);
      assert.equal(cardGpuCalls, 2);

      // Re-running without file mutations skips all LLM calls via SHA-256 match
      const pass2 = await s.runIdleSymbolCardsPass(tmpWs, ramEng, { maxFiles: 5, httpJsonFn: mockCardHttp });
      assert.equal(pass2.ok, true);
      assert.equal(pass2.indexedNow, 0);
      assert.equal(cardGpuCalls, 2);

      // Bilingual RU search hits sessionVault.mjs via Russian description & lexicon stems
      const ruHits = s.searchSymbolCardsLexical(tmpWs, 'ротация токенов авторизации сессий', { topK: 3 });
      assert.ok(ruHits.length >= 1);
      assert.equal(ruHits[0].file, 'sessionVault.mjs');

      // Engine D: Speculative Warm (debounced) + Jaccard >= 0.65 consumption
      await s.scheduleSpeculativeWarm(tmpWs, 'обнови rotateAuthSessionToken в sessionVault.mjs', ramEng, { delayMs: 30 });

      const specHit = s.consumeSpeculativeContext(tmpWs, 'обнови rotateAuthSessionToken в sessionVault.mjs сейчас');
      assert.equal(specHit.hit, true);
      assert.match(specHit.goldContextHint, /sessionVault\.mjs/);

      const snap = s.getStatusSnapshot(tmpWs, ramEng);
      assert.equal(snap.speculativeHits, 1);
      assert.equal(snap.symbolCards.indexedFiles, 2);
      assert.equal(snap.symbolCards.coveragePct, 100);
    } finally {
      try { ramEng.close(); } catch {}
    }
  } finally {
    try { fs.rmSync(tmpWs, { recursive: true, force: true, maxRetries: 10, retryDelay: 60 }); } catch {}
    try { fs.rmSync(tmpCache, { recursive: true, force: true, maxRetries: 10, retryDelay: 60 }); } catch {}
  }
});

test('6. Engine E: Opt-in Shadow Micro-Tests default-off guard + instant P0 child preemption', async () => {
  const tmpWs = makeTempDir('amr-sentinel-tests-');
  const tmpCache = makeTempDir('amr-sentinel-cacheE-');

  try {
    const testsDir = path.join(tmpWs, 'tests');
    fs.mkdirSync(testsDir, { recursive: true });
    const slowTestFile = path.join(testsDir, 'slow-worker.test.mjs');
    fs.writeFileSync(
      slowTestFile,
      'import test from "node:test";\ntest("slow", async () => { await new Promise((r) => setTimeout(r, 4000)); });\n',
      'utf8'
    );

    // 1) Default sentinelShadowTests: false MUST NOT run tests
    const defaultSentinel = new BackgroundSentinel({
      cacheDir: tmpCache,
      stateOverride: { sentinelEnabled: true, sentinelShadowTests: false },
    });
    const skipped = await defaultSentinel.runIdleShadowMicroTests(tmpWs);
    assert.equal(skipped.skipped, true);
    assert.equal(skipped.enabled, false);

    // 2) Opt-in sentinelShadowTests: true spawns child runner and preempt() kills it immediately
    const optInSentinel = new BackgroundSentinel({
      cacheDir: tmpCache,
      stateOverride: { sentinelEnabled: true, sentinelShadowTests: true },
    });

    const t0 = Date.now();
    const runPromise = optInSentinel.runIdleShadowMicroTests(tmpWs, {
      testFiles: [slowTestFile],
      timeoutMs: 6000,
    });

    await new Promise((r) => setTimeout(r, 120));
    const preemptRes = optInSentinel.preempt('user_prompt_p0');
    const finalRun = await runPromise;
    const elapsed = Date.now() - t0;

    assert.equal(preemptRes.preempted, true);
    assert.equal(finalRun.aborted, true);
    assert.equal(finalRun.lastStatus, 'preempted');
    assert.ok(elapsed < 1800, `Preempted test child must terminate quickly (took ${elapsed}ms)`);

    const snap = optInSentinel.getStatusSnapshot(tmpWs);
    assert.equal(snap.state, 'preempted');
    assert.ok(snap.preemptedCount >= 1);
  } finally {
    try { fs.rmSync(tmpWs, { recursive: true, force: true, maxRetries: 10, retryDelay: 60 }); } catch {}
    try { fs.rmSync(tmpCache, { recursive: true, force: true, maxRetries: 10, retryDelay: 60 }); } catch {}
  }
});

test('7. Cross-module UI/Server/Sentinel contracts: force re-run after clear_findings & UI finding normalizer fields', async () => {
  const tmpWs = makeTempDir('amr-sentinel-contracts-');
  const tmpCache = makeTempDir('amr-sentinel-cache7-');

  try {
    execFileSync('git', ['init'], { cwd: tmpWs, windowsHide: true });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: tmpWs, windowsHide: true });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: tmpWs, windowsHide: true });

    const targetFile = path.join(tmpWs, 'calc.mjs');
    fs.writeFileSync(targetFile, 'export const add = (a, b) => a + b;\n', 'utf8');
    execFileSync('git', ['add', '.'], { cwd: tmpWs, windowsHide: true });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: tmpWs, windowsHide: true });
    fs.writeFileSync(targetFile, 'export const add = (a, b) => a.missing + b;\n', 'utf8');

    let bugBotCalls = 0;
    const mockHttpJson = async () => {
      bugBotCalls += 1;
      return {
        ok: true,
        data: {
          message: {
            content: JSON.stringify({
              findings: [
                {
                  severity: 'high',
                  lineHint: 'L1',
                  issueRu: 'Разыменование a.missing в функции add',
                  fixPromptRu: 'Исправь a.missing на числовой аргумент a в calc.mjs',
                },
              ],
            }),
          },
        },
      };
    };

    const s = new BackgroundSentinel({ cacheDir: tmpCache });
    const first = await s.runAction({
      action: 'run_now',
      mode: 'all',
      force: true,
      wsPath: tmpWs,
      httpJsonFn: mockHttpJson,
      cfgOverride: { gpuEnabled: true, sentinelLocalBugBot: true, sentinelSymbolCards: false, sentinelShadowTests: false },
    });
    assert.equal(first.bugBot.findingsCount, 1);
    assert.equal(bugBotCalls, 1);

    const cleared = await s.runAction({ action: 'clear_findings', wsPath: tmpWs });
    assert.equal(cleared.bugBot.findingsCount, 0);
    assert.equal(cleared.bugBot.reviewedDiffHash, '');

    const rerunAfterClear = await s.runAction({
      action: 'run_now',
      mode: 'all',
      force: true,
      wsPath: tmpWs,
      httpJsonFn: mockHttpJson,
      cfgOverride: { gpuEnabled: true, sentinelLocalBugBot: true, sentinelSymbolCards: false, sentinelShadowTests: false },
    });
    assert.equal(rerunAfterClear.bugBot.findingsCount, 1);
    assert.equal(bugBotCalls, 2);

    const uiHtml = fs.readFileSync(path.join(ROOT_DIR, 'sidecars', 'panel', 'ui.html'), 'utf8');
    assert.match(uiHtml, /rawItem\.issueRu/);
    assert.match(uiHtml, /rawItem\.detailRu/);
    assert.match(uiHtml, /rawItem\.fixPromptRu/);
    assert.match(uiHtml, /rawItem\.partnerFile/);
    assert.match(uiHtml, /rawItem\.lineHint/);

    const serverJs = readPanelServerBundle(ROOT_DIR);
    assert.match(serverJs, /ALLOWED_SENTINEL_ACTIONS/);
    assert.match(serverJs, /sentinelMod\.sentinel\.runAction\(actionPayload\)/);
  } finally {
    try { fs.rmSync(tmpWs, { recursive: true, force: true, maxRetries: 10, retryDelay: 60 }); } catch {}
    try { fs.rmSync(tmpCache, { recursive: true, force: true, maxRetries: 10, retryDelay: 60 }); } catch {}
  }
});

test('10. Orchestrator Synergy Persistence: Carbon Medium M/L/XL selector tips & multi-step Post-Scout retention until ask_question', async () => {
  const { evaluateSelectorMatchForTask, normalizeModelProfile } = await import('../core/model-profile.mjs');

  const carbonMed = normalizeModelProfile('Gemini 4 Carbon (Medium)');
  const orchNeon = normalizeModelProfile('Orchestrator (Neon)');
  const orchCarbon = normalizeModelProfile('Orchestrator (Carbon)');

  // 1) Standalone Carbon Medium surfaces Orchestrator recommendation across M (auto_balance & flash_dispatcher), L, and XL
  const mAuto = evaluateSelectorMatchForTask({
    modelProfile: carbonMed,
    grade: 'M',
    matrix2D: { breadth: 'moderate', depth: 'integrated', riskMode: 'clear' },
    state: { strategy: 'auto_balance' },
  });
  assert.equal(mAuto.match, 'overprovisioned');
  assert.match(mAuto.tipRu, /Orchestrator \(Neon · Средний\/Высокий\)/);

  const mEcon = evaluateSelectorMatchForTask({
    modelProfile: carbonMed,
    grade: 'M',
    matrix2D: { breadth: 'moderate', depth: 'routine', riskMode: 'clear' },
    state: { strategy: 'flash_dispatcher' },
  });
  assert.equal(mEcon.match, 'overprovisioned');
  assert.match(mEcon.recommendedRu, /Helium · Средний/);
  assert.match(mEcon.tipRu, /Helium · Средний/);

  for (const matrix2D of [
    { breadth: 'moderate', depth: 'integrated', riskMode: 'clear' },
    { breadth: 'wide', depth: 'integrated', riskMode: 'clear' },
    { breadth: 'moderate', depth: 'integrated', riskMode: 'critical_blast', isHighBlast: true },
    { breadth: 'moderate', depth: 'deep_arch', riskMode: 'clear' },
  ]) {
    const lCarbon = evaluateSelectorMatchForTask({
      modelProfile: carbonMed,
      grade: 'L',
      matrix2D,
      state: { strategy: 'auto_balance', subscriptionTier: 'ultra' },
    });
    assert.match(lCarbon.tipRu, /Neon · Высокий/, `Expected Carbon Medium dead-zone tip advising Neon High on L for ${JSON.stringify(matrix2D)}`);
    assert.match(lCarbon.tipRu, /65\.2%/, `Expected Terminal-Bench comparison in Carbon Medium tip for ${JSON.stringify(matrix2D)}`);

    const lOrch = evaluateSelectorMatchForTask({
      modelProfile: orchNeon,
      grade: 'L',
      matrix2D,
      state: { strategy: 'auto_balance', subscriptionTier: 'ultra' },
    });
    assert.equal(lOrch.match, 'optimal');
    assert.equal(lOrch.tipRu, '');
  }

  const xlOrchCarbon = evaluateSelectorMatchForTask({
    modelProfile: orchCarbon,
    grade: 'XL',
    isDeepAuditOrArch: true,
    matrix2D: { breadth: 'wide', depth: 'deep_arch', riskMode: 'critical_blast', isHighBlast: true },
    state: { strategy: 'auto_balance', subscriptionTier: 'ultra' },
  });
  assert.equal(xlOrchCarbon.match, 'optimal');
  assert.equal(xlOrchCarbon.tipRu, '');

  // 2) Multi-step PreInvocation retains Post-Scout Orchestrator reminder across 3+ scout steps until ask_question is called
  const tmpWs = makeTempDir('amr-orch-carry-');
  const convoId = `conv-orch-carry-${process.pid}-${Date.now()}`;
  const turnCachePath = path.join(SUITE_CACHE_DIR, 'pre-invocation-turn.json');
  fs.writeFileSync(path.join(tmpWs, 'modA.mjs'), 'export const a = 1;\n', 'utf8');
  fs.writeFileSync(path.join(tmpWs, 'modB.mjs'), 'export const b = 2;\n', 'utf8');

  const routerCfg = {
    uiLanguage: 'ru',
    strategy: 'auto_balance',
    confirmBeforeRun: true,
    confirmThreshold: 'ALL',
    orchestratorSmartSynergy: false,
    ramCacheEnabled: false,
    thinkingLimiter: true,
  };
  const prompt = 'Перестрой взаимодействие modA.mjs и modB.mjs с сохранением контрактов';

  try {
    // Step 1: initial user prompt
    await handlePreInvocation(
      { hookEventName: 'PreInvocation', conversationId: convoId, workspacePaths: [tmpWs], lastUserInput: prompt, modelName: 'gemini-4-carbon-medium' },
      routerCfg
    );

    // Step 2 & Step 4: intermediate scout turns with same lastUserInput BEFORE ask_question
    const step2 = await handlePreInvocation(
      { hookEventName: 'PreInvocation', conversationId: convoId, workspacePaths: [tmpWs], lastUserInput: prompt, modelName: 'gemini-4-carbon-medium' },
      routerCfg
    );
    const step4 = await handlePreInvocation(
      { hookEventName: 'PreInvocation', conversationId: convoId, workspacePaths: [tmpWs], lastUserInput: prompt, modelName: 'gemini-4-carbon-medium' },
      routerCfg
    );

    const step2Eph = (step2?.injectSteps || []).map((s) => s.ephemeralMessage || '').join('\n');
    const step4Eph = (step4?.injectSteps || []).map((s) => s.ephemeralMessage || '').join('\n');
    assert.match(step2Eph, /\[Post-Scout AI Triage \| Active Selector: Carbon · Средний\]/);
    assert.match(step4Eph, /\[Post-Scout AI Triage \| Active Selector: Carbon · Средний\]/, 'Post-Scout reminder must survive past step 2');
    assert.match(step4Eph, /прямой Neon · Высокий.*Orchestrator \(Neon · Средний\/Высокий\)/);

    // Call ask_question -> clears Post-Scout reminder on subsequent execution steps
    await handlePreToolUse(
      {
        conversationId: convoId,
        workspacePaths: [tmpWs],
        toolName: 'ask_question',
        modelName: 'gemini-4-carbon-medium',
        args: {
          questions: [
            {
              question: 'План автопилота: обновить modA.mjs и modB.mjs. Объём: M. Рекомендуемая мощность: Orchestrator (Neon · Средний/Высокий). Запускаем?',
              options: [
                '(Recommended) Обновить modA.mjs и modB.mjs + тесты (Orchestrator (Neon · Средний/Высокий))',
                'Обновить только modA.mjs без modB.mjs',
                'Только read-only аудит импортов',
              ],
            },
          ],
        },
      },
      routerCfg
    );

    const postAskStep = await handlePreInvocation(
      { hookEventName: 'PreInvocation', conversationId: convoId, workspacePaths: [tmpWs], lastUserInput: prompt, modelName: 'gemini-4-carbon-medium' },
      routerCfg
    );
    const postAskEph = (postAskStep?.injectSteps || []).map((s) => s.ephemeralMessage || '').join('\n');
    assert.doesNotMatch(postAskEph, /\[Post-Scout AI Triage/);
  } finally {
    try { fs.rmSync(tmpWs, { recursive: true, force: true, maxRetries: 10, retryDelay: 60 }); } catch {}
    cleanupTurnCacheEntries(turnCachePath, (k) => k.startsWith(convoId));
  }
});

test('11. Shadow Guard surfaces structured clonePairs details for SimHash duplicates and panel UI normalizes them', async () => {
  const tmpWs = makeTempDir('amr-sentinel-clones-');
  const tmpCache = makeTempDir('amr-sentinel-clones-cache-');
  try {
    const fnA = [
      'export function acquireLockSafe(targetPath, maxWait) {',
      '  const startTs = Date.now();',
      '  let retries = 0;',
      '  while (Date.now() - startTs < maxWait) {',
      '    if (!targetPath) {',
      '      return { ok: false, reason: "empty" };',
      '    }',
      '    retries += 1;',
      '    if (retries > 3) break;',
      '  }',
      '  return { ok: true, retries };',
      '}',
    ].join('\n');
    const fnB = [
      'export function grabMutexWrapper(lockFile, timeoutLimit) {',
      '  const startedAt = Date.now();',
      '  let attempts = 0;',
      '  while (Date.now() - startedAt < timeoutLimit) {',
      '    if (!lockFile) {',
      '      return { ok: false, reason: "missing" };',
      '    }',
      '    attempts += 1;',
      '    if (attempts > 3) break;',
      '  }',
      '  return { ok: true, retries: attempts };',
      '}',
    ].join('\n');
    fs.writeFileSync(path.join(tmpWs, 'a-lock.mjs'), fnA, 'utf8');
    fs.writeFileSync(path.join(tmpWs, 'b-lock.mjs'), fnB, 'utf8');

    const ramEng = new RamMemoryEngine({ budgetMb: 32 });
    try {
      await ramEng.warmWorkspaceAsync(tmpWs, { startWatcher: false });
      const sentinel = new BackgroundSentinel({ cacheDir: tmpCache });
      const res = await sentinel.runShadowGuardPass(tmpWs, ramEng);
      assert.equal(res.cloneCount, 1);
      assert.equal(Array.isArray(res.clonePairs), true);
      assert.equal(res.clonePairs.length, 1);
      assert.ok(res.clonePairs[0].similarityPct >= 88);
      assert.match(res.clonePairs[0].detailRu, /Дубликат SimHash/);

      const uiHtml = fs.readFileSync(path.join(ROOT_DIR, 'sidecars', 'panel', 'ui.html'), 'utf8');
      assert.match(uiHtml, /sg\.clonePairs/);
      assert.match(uiHtml, /category === 'clone'/);
    } finally {
      try { ramEng.close(); } catch {}
    }
  } finally {
    try { fs.rmSync(tmpWs, { recursive: true, force: true, maxRetries: 10, retryDelay: 60 }); } catch {}
    try { fs.rmSync(tmpCache, { recursive: true, force: true, maxRetries: 10, retryDelay: 60 }); } catch {}
  }
});

test('12. Engine A: Co-Change alerts fire only for uncommitted git files and stay clean after commit', async () => {
  const tmpWs = makeTempDir('amr-sentinel-cochange-');
  const tmpCache = makeTempDir('amr-sentinel-cochange-cache-');
  let s = null;

  try {
    execFileSync('git', ['init'], { cwd: tmpWs, windowsHide: true });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: tmpWs, windowsHide: true });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: tmpWs, windowsHide: true });

    const fileA = path.join(tmpWs, 'module-a.mjs');
    const fileB = path.join(tmpWs, 'module-b.mjs');
    for (let i = 1; i <= 3; i += 1) {
      fs.writeFileSync(fileA, `export const verA = ${i};\n`, 'utf8');
      fs.writeFileSync(fileB, `export const verB = ${i};\n`, 'utf8');
      execFileSync('git', ['add', '.'], { cwd: tmpWs, windowsHide: true });
      execFileSync('git', ['commit', '-m', `pair commit ${i}`], { cwd: tmpWs, windowsHide: true });
    }

    // Uncommitted edit to module-a.mjs without module-b.mjs MUST trigger a Co-Change alert
    fs.writeFileSync(fileA, 'export const verA = 4;\n', 'utf8');
    s = new BackgroundSentinel({ cacheDir: tmpCache });
    s.notifyFileChanged(tmpWs, 'module-a.mjs');
    const dirtyRes = await s.runShadowGuardPass(tmpWs);
    assert.equal(dirtyRes.coChangeAlerts.length, 1);
    assert.equal(dirtyRes.coChangeAlerts[0].file, 'module-a.mjs');
    assert.equal(dirtyRes.coChangeAlerts[0].partnerFile, 'module-b.mjs');

    // Once both files are committed cleanly, even a stale notifyFileChanged MUST NOT produce false Co-Change alerts
    fs.writeFileSync(fileB, 'export const verB = 4;\n', 'utf8');
    execFileSync('git', ['add', '.'], { cwd: tmpWs, windowsHide: true });
    execFileSync('git', ['commit', '-m', 'pair commit 4'], { cwd: tmpWs, windowsHide: true });

    s.notifyFileChanged(tmpWs, 'module-a.mjs');
    const cleanRes = await s.runShadowGuardPass(tmpWs);
    assert.equal(cleanRes.coChangeAlerts.length, 0);
    assert.equal(cleanRes.warnCount, 0);
    assert.equal(cleanRes.status, 'clean');
  } finally {
    try { s?.stopDaemonLoop?.(); } catch {}
    try { fs.rmSync(tmpWs, { recursive: true, force: true, maxRetries: 10, retryDelay: 60 }); } catch {}
    try { fs.rmSync(tmpCache, { recursive: true, force: true, maxRetries: 10, retryDelay: 60 }); } catch {}
  }
});

test('13. AUD-196/197/198: partialLazyLoad triggers full warm, concurrent passes/preempt stay isolated, and prepare_commit drops stale BugBot blockers', async () => {
  const tmpWs = makeTempDir('amr-sentinel-2c-');
  const tmpCache = makeTempDir('amr-sentinel-2c-cache-');

  try {
    execFileSync('git', ['init'], { cwd: tmpWs, windowsHide: true });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: tmpWs, windowsHide: true });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: tmpWs, windowsHide: true });
    fs.writeFileSync(path.join(tmpWs, 'a.mjs'), 'export function fnA() { return 1; }\n', 'utf8');
    fs.writeFileSync(path.join(tmpWs, 'b.mjs'), 'export function fnB() { return 2; }\n', 'utf8');
    execFileSync('git', ['add', '.'], { cwd: tmpWs, windowsHide: true });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: tmpWs, windowsHide: true });

    // AUD-196: partialLazyLoad workspace must trigger warmWorkspaceAsync instead of exposing 1-file partial map
    const ramEng = new RamMemoryEngine({ budgetMb: 32 });
    try {
      const wsObj = ramEng.getOrCreateWorkspace(tmpWs);
      wsObj.partialLazyLoad = true;
      wsObj.files.set('a.mjs', { relPath: 'a.mjs', symbols: [], lines: 1, ext: '.mjs' });

      const sentinel = new BackgroundSentinel({ cacheDir: tmpCache });
      const snapBefore = sentinel.getStatusSnapshot(tmpWs, ramEng);
      assert.equal(snapBefore.symbolCards.totalEligibleFiles, 0, 'getStatusSnapshot must ignore partialLazyLoad 1-file map');

      const resolved = await sentinel._resolveWorkspaceFiles(tmpWs, ramEng);
      assert.equal(resolved.filesMap.has('b.mjs'), true, '_resolveWorkspaceFiles must warm full workspace when partialLazyLoad=true');

      // AUD-198: concurrent _beginWorking controllers stay abortable by preempt() & early exit keeps state='working' until both finish
      const ac1 = new AbortController();
      const ac2 = new AbortController();
      sentinel._beginWorking('Task 1', ac1);
      sentinel._beginWorking('Task 2', ac2);
      sentinel._endWorking(ac2);
      assert.equal(sentinel.currentState, 'working', 'First task still active so state must remain working');
      const pRes = sentinel.preempt('test_p0');
      assert.equal(pRes.preempted, true);
      assert.equal(ac1.signal.aborted, true, 'Remaining controller must be aborted by preempt()');

      // AUD-197: stale high BugBot finding in sentinel-bugbot.json must NOT block prepare_commit when diffSlice is empty or BugBot disabled
      const bugBotFile = path.join(tmpCache, 'sentinel-bugbot.json');
      const wsKey = process.platform === 'win32' ? path.resolve(tmpWs).toLowerCase() : path.resolve(tmpWs);
      fs.writeFileSync(
        bugBotFile,
        JSON.stringify({
          workspaces: {
            [wsKey]: {
              reviewedDiffHash: 'stale_hash_123',
              findingsCount: 1,
              findings: [{ severity: 'high', file: 'a.mjs', issueEn: 'Stale blocker' }],
              lastRunAt: new Date().toISOString(),
            },
          },
        }),
        'utf8'
      );

      // Case 1: clean git diff (empty diffSlice)
      const prepClean = await sentinel.runAction({
        action: 'prepare_commit',
        wsPath: tmpWs,
        cfgOverride: { sentinelEnabled: true, sentinelLocalBugBot: true },
        lang: 'en',
      });
      assert.equal(prepClean.preCommit.readyToCommit, true);
      assert.equal(prepClean.preCommit.blockers.some((b) => b.includes('Stale blocker')), false);

      // Case 2: non-empty diff, but BugBot disabled
      fs.writeFileSync(path.join(tmpWs, 'a.mjs'), 'export function fnA() { return 42; }\n', 'utf8');
      const prepDisabled = await sentinel.runAction({
        action: 'prepare_commit',
        wsPath: tmpWs,
        cfgOverride: { sentinelEnabled: true, sentinelLocalBugBot: false },
        lang: 'en',
      });
      assert.equal(prepDisabled.preCommit.readyToCommit, true);
      assert.equal(prepDisabled.preCommit.blockers.some((b) => b.includes('Stale blocker')), false);
    } finally {
      try { ramEng.close(); } catch {}
    }
  } finally {
    try { fs.rmSync(tmpWs, { recursive: true, force: true, maxRetries: 10, retryDelay: 60 }); } catch {}
    try { fs.rmSync(tmpCache, { recursive: true, force: true, maxRetries: 10, retryDelay: 60 }); } catch {}
  }
});

test('14. AUD-237, AUD-238, AUD-239, AUD-528 & AUD-609: prepare_commit multi-line BugBot blocker, gpuEnabled:false idle no-churn, debounce _withPassLock & test isolation', async () => {
  const { pathToFileURL } = await import('node:url');
  const tmpWs = makeTempDir('amr-sentinel-2b2-ws-');
  const tmpCache = makeTempDir('amr-sentinel-2b2-cache-');

  try {
    // 1) AUD-237: multi-line file with >3 lines around hunk must keep matching diff hash between prepare_commit (-U2) and runIdleLocalBugBotPass (-U2)
    execFileSync('git', ['init'], { cwd: tmpWs, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: tmpWs, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: tmpWs, stdio: 'ignore' });
    const targetFile = path.join(tmpWs, 'service.mjs');
    fs.writeFileSync(
      targetFile,
      [
        'export function step1() { return 1; }',
        'export function step2() { return 2; }',
        'export function step3() { return 3; }',
        'export function step4() { return 4; }',
        'export function targetFn(x) { return x; }',
        'export function tail1() { return 5; }',
        'export function tail2() { return 6; }',
        'export function tail3() { return 7; }',
        'export function tail4() { return 8; }',
      ].join('\n') + '\n',
      'utf8'
    );
    execFileSync('git', ['add', '.'], { cwd: tmpWs, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: tmpWs, stdio: 'ignore' });
    fs.writeFileSync(
      targetFile,
      [
        'export function step1() { return 1; }',
        'export function step2() { return 2; }',
        'export function step3() { return 3; }',
        'export function step4() { return 4; }',
        'export function targetFn(x) { return x.missingProp(); }',
        'export function tail1() { return 5; }',
        'export function tail2() { return 6; }',
        'export function tail3() { return 7; }',
        'export function tail4() { return 8; }',
      ].join('\n') + '\n',
      'utf8'
    );

    const sentinel = new BackgroundSentinel({
      cacheDir: tmpCache,
      stateOverride: { sentinelEnabled: true, sentinelShadowGuard: true, sentinelLocalBugBot: true, sentinelSymbolCards: true },
    });

    const prep = await sentinel.runAction({
      action: 'prepare_commit',
      wsPath: tmpWs,
      force: true,
      lang: 'en',
      cfgOverride: { sentinelEnabled: true, sentinelLocalBugBot: true, gpuEnabled: true },
      httpJsonFn: async () => ({
        ok: true,
        data: {
          message: {
            content: JSON.stringify({
              findings: [{ severity: 'high', lineHint: 'L5', issueRu: 'Null deref', fixPromptRu: 'Guard x' }],
            }),
          },
        },
      }),
    });
    assert.equal(prep.preCommit.readyToCommit, false, 'AUD-237: high BugBot finding on multi-line diff must block prepare_commit');
    assert.ok(prep.preCommit.blockers.some((b) => b.includes('BugBot:')), 'Expected BugBot blocker in prepare_commit');

    // 2) AUD-238: gpuEnabled:false skips GPU passes before _beginWorking and avoids writing symbol-cards / sentinel-runtime working flicker
    const cleanCache = makeTempDir('amr-sentinel-2b2-nogpu-');
    try {
      const noGpuSentinel = new BackgroundSentinel({
        cacheDir: cleanCache,
        stateOverride: { sentinelEnabled: true, sentinelLocalBugBot: true, sentinelSymbolCards: true, gpuEnabled: false },
      });
      let workingStarted = 0;
      const origBegin = noGpuSentinel._beginWorking.bind(noGpuSentinel);
      noGpuSentinel._beginWorking = (...args) => {
        workingStarted += 1;
        return origBegin(...args);
      };
      const cardsRes = await noGpuSentinel.runIdleSymbolCardsPass(tmpWs, null, { cfgOverride: { gpuEnabled: false } });
      const bbRes = await noGpuSentinel.runIdleLocalBugBotPass(tmpWs, null, { cfgOverride: { gpuEnabled: false } });
      assert.equal(cardsRes.skippedGpuDisabled, true);
      assert.equal(bbRes.skippedGpuDisabled, true);
      assert.equal(workingStarted, 0, 'AUD-238: _beginWorking must not fire when gpuEnabled is false');
      const cardsDir = path.join(cleanCache, 'symbol-cards');
      const cardFiles = fs.existsSync(cardsDir) ? fs.readdirSync(cardsDir) : [];
      assert.equal(cardFiles.length, 0, 'AUD-238: symbol-cards JSON must not be written when gpuEnabled is false');
    } finally {
      try { fs.rmSync(cleanCache, { recursive: true, force: true }); } catch {}
    }

    // 3) AUD-239: notifyFileChanged debounce timer serializes through _withPassLock
    let passLockOverlap = false;
    let lockBusy = false;
    const origPassLock = sentinel._withPassLock.bind(sentinel);
    let sawDebounceRun = false;
    sentinel._withPassLock = async (fn) => origPassLock(async () => {
      if (lockBusy) passLockOverlap = true;
      lockBusy = true;
      try {
        return await fn();
      } finally {
        lockBusy = false;
      }
    });
    const origShadowGuard = sentinel.runShadowGuardPass.bind(sentinel);
    sentinel.runShadowGuardPass = async (...args) => {
      sawDebounceRun = true;
      return origShadowGuard(...args);
    };
    sentinel.notifyFileChanged(tmpWs, 'service.mjs');
    await new Promise((r) => setTimeout(r, 2350));
    assert.equal(sawDebounceRun, true);
    assert.equal(passLockOverlap, false, 'AUD-239: debounce Shadow Guard must serialize via _withPassLock');

    // 4) AUD-528 & AUD-609: TUNNEL_TEST_ISOLATE_INSTALLED='1' prevents reading installed ~/.gemini/.../router-state.json
    const fakeHome = makeTempDir('amr-sentinel-home-');
    try {
      const installedDir = path.join(fakeHome, '.gemini', 'config', 'plugins', 'antigravity-model-router');
      fs.mkdirSync(installedDir, { recursive: true });
      const installedState = path.join(installedDir, 'router-state.json');
      fs.writeFileSync(installedState, JSON.stringify({ sentinelEnabled: false, hookProfile: 'minimal' }), 'utf8');
      const futureTime = new Date(Date.now() + 60_000);
      fs.utimesSync(installedState, futureTime, futureTime);

      const sentinelModUrl = pathToFileURL(path.join(ROOT_DIR, 'core', 'background-sentinel.mjs')).href;
      const probeScript = `
        import { loadSentinelConfig } from ${JSON.stringify(sentinelModUrl)};
        console.log(JSON.stringify(loadSentinelConfig()));
      `;
      const baseChildEnv = { ...process.env, HOME: fakeHome, USERPROFILE: fakeHome };
      delete baseChildEnv.TUNNEL_TEST_STATE_PATH;

      const isoOut = execFileSync(process.execPath, ['--input-type=module', '-e', probeScript], {
        cwd: ROOT_DIR,
        env: { ...baseChildEnv, TUNNEL_TEST_ISOLATE_INSTALLED: '1' },
        encoding: 'utf8',
      });
      assert.equal(JSON.parse(isoOut).sentinelEnabled, true, 'TUNNEL_TEST_ISOLATE_INSTALLED=1 must ignore installed state');

      const liveOut = execFileSync(process.execPath, ['--input-type=module', '-e', probeScript], {
        cwd: ROOT_DIR,
        env: { ...baseChildEnv, TUNNEL_TEST_ISOLATE_INSTALLED: '0' },
        encoding: 'utf8',
      });
      assert.equal(JSON.parse(liveOut).sentinelEnabled, false, 'TUNNEL_TEST_ISOLATE_INSTALLED=0 reads newer installed state');
    } finally {
      try { fs.rmSync(fakeHome, { recursive: true, force: true }); } catch {}
    }
  } finally {
    try { fs.rmSync(tmpWs, { recursive: true, force: true, maxRetries: 10, retryDelay: 60 }); } catch {}
    try { fs.rmSync(tmpCache, { recursive: true, force: true, maxRetries: 10, retryDelay: 60 }); } catch {}
  }
});

test('15. Wave A (#2): BackgroundSentinel P0 lease protects GPU passes during PreInvocation window', async () => {
  const { isForegroundGpuLeaseActive, releaseForegroundGpuLease } = await import('../core/local-gpu-engine.mjs');
  const tmpWs = makeTempDir('amr-sentinel-p0lease-ws-');
  const tmpCache = makeTempDir('amr-sentinel-p0lease-cache-');
  try {
    fs.writeFileSync(path.join(tmpWs, 'mod.mjs'), 'export const ping = () => 1;\n', 'utf8');
    const s = new BackgroundSentinel({
      cacheDir: tmpCache,
      stateOverride: { sentinelEnabled: true, sentinelSymbolCards: true, sentinelLocalBugBot: true, gpuEnabled: true },
    });

    const preRes = s.preempt('pre_invocation', { leaseMs: 3000 });
    assert.equal(preRes.ok, true);
    assert.ok(preRes.leaseUntilTs > Date.now() + 1500, 'Expected active P0 lease window (~3s)');
    assert.equal(s.isP0LeaseActive(), true);
    assert.equal(isForegroundGpuLeaseActive(), true);

    let gpuCalls = 0;
    const mockHttp = async () => {
      gpuCalls += 1;
      return { ok: true, data: { message: { content: '{}' } } };
    };
    const cardsRes = await s.runIdleSymbolCardsPass(tmpWs, null, { httpJsonFn: mockHttp });
    const bbRes = await s.runIdleLocalBugBotPass(tmpWs, null, { httpJsonFn: mockHttp });
    assert.equal(cardsRes.skippedP0Lease, true);
    assert.equal(bbRes.skippedP0Lease, true);
    assert.equal(gpuCalls, 0, 'Background GPU passes must yield while P0 lease is active');
  } finally {
    releaseForegroundGpuLease();
    try { fs.rmSync(tmpWs, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }); } catch {}
    try { fs.rmSync(tmpCache, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }); } catch {}
  }
});

test('16. Wave B (#7): Embedder residency watchdog (idle/P0/utilPct<35%/cooldown/backoff) & dead/ephemeral workspace pruning', async () => {
  const { isEphemeralSentinelWorkspacePath, pruneSentinelWorkspacesMap } = await import('../core/background-sentinel.mjs');
  const { releaseForegroundGpuLease } = await import('../core/local-gpu-engine.mjs');
  const tmpWs = makeTempDir('amr-sentinel-b7-ws-');
  const tmpCache = makeTempDir('amr-sentinel-b7-cache-');

  try {
    fs.writeFileSync(path.join(tmpWs, 'ok.mjs'), 'export const x = 1;\n', 'utf8');
    const s = new BackgroundSentinel({
      cacheDir: tmpCache,
      stateOverride: {
        sentinelEnabled: true,
        sentinelShadowGuard: true,
        gpuEnabled: true,
        gpuSemanticSearch: true,
        gpuEmbedModel: 'qwen3-embedding:4b',
      },
    });

    // 1) Watchdog guards: not_idle (<30s), utilPct >= 35%, P0 lease, warm recovery, 5m cooldown & error backoff
    let warmCalls = 0;
    const baseNow = Date.now();
    s.lastActivityTs = baseNow - 10_000;
    const notIdle = await s.runIdleEmbedResidencyWatchdog({
      now: baseNow,
      idleGpuMsOverride: 60_000,
      hwProbeFn: () => ({ available: true, vendor: 'nvidia', tempC: 42, utilPct: 5 }),
      ensureEmbedWarmFn: async () => { warmCalls++; return { ok: true }; },
    });
    assert.equal(notIdle.skipped, true);
    assert.equal(notIdle.reason, 'not_idle');
    assert.equal(warmCalls, 0);

    // Idle >= 30s, but external GPU busy (utilPct = 42% >= 35%) -> must skip!
    s.lastActivityTs = baseNow - 45_000;
    const busyGpu = await s.runIdleEmbedResidencyWatchdog({
      now: baseNow,
      idleGpuMsOverride: 45_000,
      gpuCfgOverride: { gpuEnabled: true, gpuSemanticSearch: true, gpuEmbedModel: 'qwen3-embedding:4b' },
      hwProbeFn: () => ({ available: true, vendor: 'nvidia', tempC: 55, utilPct: 42 }),
      ensureEmbedWarmFn: async () => { warmCalls++; return { ok: true }; },
    });
    assert.equal(busyGpu.skipped, true);
    assert.equal(busyGpu.reason, 'external_gpu_busy');
    assert.equal(warmCalls, 0);

    // Clear backoff, test P0 lease guard
    s.embedWatchdogBackoffUntilTs = 0;
    s.preempt('pre_invocation', { leaseMs: 4000 });
    const p0Skip = await s.runIdleEmbedResidencyWatchdog({
      now: Date.now(),
      idleGpuMsOverride: 45_000,
      hwProbeFn: () => ({ available: true, vendor: 'nvidia', tempC: 40, utilPct: 5 }),
      ensureEmbedWarmFn: async () => { warmCalls++; return { ok: true }; },
    });
    assert.equal(p0Skip.skipped, true);
    assert.equal(p0Skip.reason, 'p0_lease');
    releaseForegroundGpuLease();
    s.p0LeaseUntilTs = 0;

    // Idle >= 30s, utilPct = 12% (< 35%), tempC = 38°C -> warms evicted embedder!
    const tWarm = baseNow + 120_000;
    s.lastActivityTs = tWarm - 45_000;
    const warmOk = await s.runIdleEmbedResidencyWatchdog({
      now: tWarm,
      idleGpuMsOverride: 45_000,
      gpuCfgOverride: { gpuEnabled: true, gpuSemanticSearch: true, gpuEmbedModel: 'qwen3-embedding:4b' },
      hwProbeFn: () => ({ available: true, vendor: 'nvidia', tempC: 38, utilPct: 12 }),
      ensureEmbedWarmFn: async () => { warmCalls++; return { ok: true, alreadyWarm: false, model: 'qwen3-embedding:4b' }; },
    });
    assert.equal(warmOk.ok, true);
    assert.equal(warmCalls, 1);

    // Cooldown (< 5 min) skips duplicate warmup
    const cooldownSkip = await s.runIdleEmbedResidencyWatchdog({
      now: tWarm + 60_000,
      idleGpuMsOverride: 105_000,
      gpuCfgOverride: { gpuEnabled: true, gpuSemanticSearch: true, gpuEmbedModel: 'qwen3-embedding:4b' },
      hwProbeFn: () => ({ available: true, vendor: 'nvidia', tempC: 38, utilPct: 10 }),
      ensureEmbedWarmFn: async () => { warmCalls++; return { ok: true }; },
    });
    assert.equal(cooldownSkip.skipped, true);
    assert.equal(cooldownSkip.reason, 'cooldown');
    assert.equal(warmCalls, 1);

    // After 5 min cooldown, failure triggers backoff
    const tAfterCooldown = tWarm + 305_000;
    const warmFail = await s.runIdleEmbedResidencyWatchdog({
      now: tAfterCooldown,
      idleGpuMsOverride: 350_000,
      gpuCfgOverride: { gpuEnabled: true, gpuSemanticSearch: true, gpuEmbedModel: 'qwen3-embedding:4b' },
      hwProbeFn: () => ({ available: true, vendor: 'nvidia', tempC: 38, utilPct: 8 }),
      ensureEmbedWarmFn: async () => ({ ok: false, error: 'Ollama offline' }),
    });
    assert.equal(warmFail.ok, false);
    assert.ok(warmFail.backoffMs >= 60_000);
    assert.ok(s.embedWatchdogBackoffUntilTs > tAfterCooldown);

    // 2) Ephemeral & non-existent workspace pruning across sentinel-health.json, sentinel-bugbot.json, sentinel-runtime.json
    const brainScratchKey = 'c:/users/vasili/.gemini/antigravity/brain/e98ab423-2b61-419f-acbe-4b3d80d08309/scratch';
    const vanishedWsKey = path.join(tmpCache, 'vanished-project-dir').toLowerCase();
    const expiredTmpWs = makeTempDir('amr-expired-tmp-ws-');
    const expiredTmpKey = process.platform === 'win32' ? path.resolve(expiredTmpWs).toLowerCase() : path.resolve(expiredTmpWs);
    const activeKey = process.platform === 'win32' ? path.resolve(tmpWs).toLowerCase() : path.resolve(tmpWs);

    assert.equal(isEphemeralSentinelWorkspacePath(brainScratchKey), true);
    assert.equal(isEphemeralSentinelWorkspacePath(expiredTmpKey), true);
    assert.equal(isEphemeralSentinelWorkspacePath('C:/Projects/antigravity-model-router'), false);

    try {
      const oldIso = new Date(Date.now() - 60 * 60 * 1000).toISOString();
      const prunedDirect = pruneSentinelWorkspacesMap(
        {
          [brainScratchKey]: { status: 'clean', lastRunAt: new Date().toISOString() },
          [vanishedWsKey]: { status: 'clean', lastRunAt: new Date().toISOString() },
          [expiredTmpKey]: { status: 'clean', lastRunAt: oldIso },
          [activeKey]: { status: 'clean', lastRunAt: oldIso },
        },
        { activeWsKey: activeKey, ephemeralTtlMs: 15 * 60 * 1000 }
      );
      assert.deepEqual(Object.keys(prunedDirect), [activeKey], 'Dead, brain/scratch, and expired tmpdir workspaces must be pruned');

      // Seed stale entries in sentinel-health.json, sentinel-bugbot.json, sentinel-runtime.json and verify persistence prunes them
      const healthFile = path.join(tmpCache, 'sentinel-health.json');
      const bugBotFile = path.join(tmpCache, 'sentinel-bugbot.json');
      const runtimeFile = path.join(tmpCache, 'sentinel-runtime.json');
      const seedMap = {
        [brainScratchKey]: { status: 'clean', lastRunAt: oldIso },
        [vanishedWsKey]: { status: 'clean', lastRunAt: new Date().toISOString() },
        [expiredTmpKey]: { status: 'clean', lastRunAt: oldIso },
      };
      fs.writeFileSync(healthFile, JSON.stringify({ workspaces: seedMap }), 'utf8');
      fs.writeFileSync(bugBotFile, JSON.stringify({ workspaces: seedMap }), 'utf8');
      fs.writeFileSync(runtimeFile, JSON.stringify({ state: 'idle', workspaces: seedMap }), 'utf8');

      await s.runShadowGuardPass(tmpWs, null);
      await s.runAction({ action: 'clear_findings', wsPath: tmpWs });
      s._saveShadowTestsState(activeKey, { enabled: false, lastStatus: 'idle', lastSummaryRu: '', lastRunAt: new Date().toISOString() });

      const savedHealth = JSON.parse(fs.readFileSync(healthFile, 'utf8'));
      const savedBugBot = JSON.parse(fs.readFileSync(bugBotFile, 'utf8'));
      const savedRuntime = JSON.parse(fs.readFileSync(runtimeFile, 'utf8'));
      assert.deepEqual(Object.keys(savedHealth.workspaces), [activeKey]);
      assert.deepEqual(Object.keys(savedBugBot.workspaces), [activeKey]);
      assert.deepEqual(Object.keys(savedRuntime.workspaces), [activeKey]);
    } finally {
      try { fs.rmSync(expiredTmpWs, { recursive: true, force: true }); } catch {}
    }
  } finally {
    releaseForegroundGpuLease();
    try { fs.rmSync(tmpWs, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }); } catch {}
    try { fs.rmSync(tmpCache, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }); } catch {}
  }
});

test('17. Wave 4 Trajectory RAM Prefetch in Sentinel: budget-scaled LRU (16/64/128/256), 12 MB ceiling & idle git diff prefetch', async () => {
  const { resolveSpeculativeMaxEntries } = await import('../core/background-sentinel.mjs');
  assert.equal(resolveSpeculativeMaxEntries(1024), 16);
  assert.equal(resolveSpeculativeMaxEntries(4096), 64);
  assert.equal(resolveSpeculativeMaxEntries(8192), 128);
  assert.equal(resolveSpeculativeMaxEntries(16384), 256);

  const tmpWs = makeTempDir('amr-sentinel-traj-ws-');
  const tmpCache = makeTempDir('amr-sentinel-traj-cache-');
  const ramEng = new RamMemoryEngine({ budgetMb: 8192, sqliteKnowledgeEnabled: false, startWatcher: false });

  try {
    execFileSync('git', ['init'], { cwd: tmpWs, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.email', 'test@example.com'], { cwd: tmpWs, stdio: 'ignore' });
    execFileSync('git', ['config', 'user.name', 'Test'], { cwd: tmpWs, stdio: 'ignore' });
    fs.writeFileSync(path.join(tmpWs, 'base.mjs'), 'export function baseFn() { return 1; }\n', 'utf8');
    fs.writeFileSync(path.join(tmpWs, 'consumer.mjs'), 'import { baseFn } from "./base.mjs";\nexport function useBase() { return baseFn() + 1; }\n', 'utf8');
    execFileSync('git', ['add', '.'], { cwd: tmpWs, stdio: 'ignore' });
    execFileSync('git', ['commit', '-m', 'init'], { cwd: tmpWs, stdio: 'ignore' });

    // Modify base.mjs so git diff --name-only reports it
    fs.writeFileSync(path.join(tmpWs, 'base.mjs'), 'export function baseFn() { return 2; }\n', 'utf8');
    ramEng.warmWorkspace(tmpWs, { startWatcher: false });

    const s = new BackgroundSentinel({
      cacheDir: tmpCache,
      stateOverride: { sentinelEnabled: true, sentinelSpeculativeWarm: true, ramMaxBudgetMb: 8192 },
    });

    const pass1 = await s.runIdleTrajectoryPrefetchPass(tmpWs, ramEng, { debounceMs: 15 });
    assert.equal(pass1.ok, true);
    assert.equal(pass1.scheduled, true);
    assert.ok(pass1.anchors.includes('base.mjs'));

    const ws = ramEng.getOrCreateWorkspace(tmpWs);
    const deadline = Date.now() + 1500;
    while (Date.now() < deadline && !ws.speculativeSkeletonCache.has('consumer.mjs')) {
      await new Promise((r) => setTimeout(r, 15));
    }
    assert.equal(ws.speculativeSkeletonCache.has('consumer.mjs'), true, 'Idle git diff prefetch must warm neighbor skeleton');

    // Second pass with unchanged git diff is deduplicated
    const pass2 = await s.runIdleTrajectoryPrefetchPass(tmpWs, ramEng, { debounceMs: 15 });
    assert.equal(pass2.ok, true);
    assert.equal(pass2.dedupSkipped, true);

    // Budget-scaled LRU holds > 16 entries on 8192 MB budget and tracks speculativeLruBytes <= 12 MB
    for (let i = 0; i < 24; i++) {
      s.warmSpeculativeContextNow(tmpWs, `baseFn consumer query token_${i}`, ramEng);
    }
    assert.ok(s.speculativeLru.size > 16, `Expected >16 entries at 8192 MB budget, got ${s.speculativeLru.size}`);
    assert.ok(s.speculativeLruBytes > 0 && s.speculativeLruBytes <= 12 * 1024 * 1024);
  } finally {
    try { ramEng.close(); } catch {}
    try { fs.rmSync(tmpWs, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }); } catch {}
    try { fs.rmSync(tmpCache, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }); } catch {}
  }
});
