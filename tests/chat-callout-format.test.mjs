import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT_DIR = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const CYRILLIC_RE = /[А-Яа-яЁё]/;

import { registerSuiteLifecycle, makeTempDir } from './helpers/router-test-env.mjs';
import { estimateTaskGradeAndThinkingBudget } from '../core/tool-pruner.mjs';
import { normalizeModelProfile } from '../core/model-profile.mjs';
import { handleSessionStart } from '../core/hook-runner.mjs';

registerSuiteLifecycle(test);

test('Variant A Editorial Minimalism callouts: rules/AGENTS.md, SessionStart, and RU/EN triage directives', async () => {
  // 1. rules/AGENTS.md documents all 5 GFM alert tiers + weight scale and stays <= 42 lines
  const rulesText = fs.readFileSync(path.join(ROOT_DIR, 'rules', 'AGENTS.md'), 'utf8');
  const rulesLines = rulesText.trim().split(/\r?\n/);
  assert.ok(rulesLines.length <= 42, `rules/AGENTS.md must stay <= 42 lines, got ${rulesLines.length}`);
  for (const token of ['[!IMPORTANT]', '[!TIP]', '[!NOTE]', '[!WARNING]', '[!CAUTION]', '▮▯▯▯ S', '▮▮▯▯ M', '▮▮▮▯ L', '▮▮▮▮ XL']) {
    assert.ok(rulesText.includes(token), `rules/AGENTS.md must include ${token}`);
  }

  // 2. SessionStart banner points to rules/AGENTS.md (single source of truth) in both EN (zero Cyrillic) and RU
  const tmpWs = makeTempDir('amr-callout-');
  const enSess = await handleSessionStart(
    { workspacePath: tmpWs, conversationId: 'callout-en' },
    { uiLanguage: 'en', repoMap: false, pitfallLedger: false, sessionHandoff: false }
  );
  const enSessText = (enSess?.injectSteps || []).map((s) => s?.systemMessage?.systemMessage || '').join('\n');
  assert.match(enSessText, /Chat Callouts: follow rules\/AGENTS\.md GFM alert contract/);
  assert.doesNotMatch(enSessText, /Chat Callouts \(Editorial Minimalism\)/);
  assert.doesNotMatch(enSessText, CYRILLIC_RE, 'EN SessionStart must not contain Cyrillic');

  const ruSess = await handleSessionStart(
    { workspacePath: tmpWs, conversationId: 'callout-ru' },
    { uiLanguage: 'ru', repoMap: false, pitfallLedger: false, sessionHandoff: false }
  );
  const ruSessText = (ruSess?.injectSteps || []).map((s) => s?.systemMessage?.systemMessage || '').join('\n');
  assert.match(ruSessText, /Chat Callouts: follow rules\/AGENTS\.md GFM alert contract/);

  // 3. Read-Only / Modal Triage includes compact GFM callout instruction
  const modalRes = estimateTaskGradeAndThinkingBudget(
    'Можем ли мы улучшить отображение плашек в нескольких модулях роутера?',
    { uiLanguage: 'ru', confirmBeforeRun: true, confirmThreshold: 'M' },
    { modelProfile: normalizeModelProfile('Gemini 4 Neon (High)') }
  );
  assert.match(modalRes.budgetHint, /preliminary scope \(S\/M\/L\/XL\), affected files, and recommended model/);
  assert.match(modalRes.budgetHint, /> \[!TIP\]/);
  assert.match(modalRes.budgetHint, /> \[!IMPORTANT\]/);

  // 4. Pre-Task Gate + Model-Switch Split-Turn emit callout guidance in both RU and EN (zero Cyrillic in EN)
  const splitEn = estimateTaskGradeAndThinkingBudget(
    'Redesign the entire router architecture, caching contracts, and migration schema across core modules',
    { uiLanguage: 'en', confirmBeforeRun: true, confirmThreshold: 'ALL', orchestratorSmartSynergy: false },
    { modelProfile: normalizeModelProfile('Gemini 4 Hydrogen (Medium)') }
  );
  assert.equal(splitEn.modelSwitchSplitTurn, true);
  assert.match(splitEn.budgetHint, /\[Pre-Task Gate: ON/);
  assert.match(splitEn.budgetHint, /\[Model-Switch Split-Turn \(AGY 2\.35\+\)\]/);
  assert.match(splitEn.budgetHint, /> \[!IMPORTANT\]/);
  assert.doesNotMatch(splitEn.budgetHint, CYRILLIC_RE, 'EN Pre-Task Gate / Split-Turn must not contain Cyrillic');

  const splitRu = estimateTaskGradeAndThinkingBudget(
    'Переделай архитектуру всего роутера, кэширования и контрактов модулей с миграцией схемы',
    { uiLanguage: 'ru', confirmBeforeRun: true, confirmThreshold: 'ALL', orchestratorSmartSynergy: false },
    { modelProfile: normalizeModelProfile('Gemini 4 Hydrogen (Medium)') }
  );
  assert.equal(splitRu.modelSwitchSplitTurn, true);
  assert.match(splitRu.budgetHint, /> \[!IMPORTANT\]/);
  assert.match(splitRu.budgetHint, /▮▯▯▯\.\.▮▮▮▮/);

  // 5. Silent Autopilot Triage Summary (M+) includes GFM callout hint
  const summaryRes = estimateTaskGradeAndThinkingBudget(
    'Добавь фильтрацию и валидацию в модуль парсера',
    { uiLanguage: 'ru', confirmBeforeRun: false },
    { modelProfile: normalizeModelProfile('Gemini 4 Hydrogen (Medium)') }
  );
  assert.match(summaryRes.budgetHint, /\[Triage Summary/);
  assert.match(summaryRes.budgetHint, /> \[!TIP\]/);
  assert.match(summaryRes.budgetHint, /> \[!NOTE\]/);
});
