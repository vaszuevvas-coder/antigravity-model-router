import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import { makeTempDir, registerSuiteLifecycle } from './helpers/router-test-env.mjs';
import {
  clearSessionHandoff,
  formatHandoffForSessionStart,
  formatPostCompactionLedger,
  getSessionHandoff,
  recordAnchoredLedger,
  recordHandoffAction,
  recordHandoffGoal,
  recordUserDecision,
} from '../core/session-handoff.mjs';
import {
  buildCompactionDigest,
  checkHistoryCompaction,
  extractAnchoredLedgerFromPrompt,
  extractAnchoredLedgerFromSteps,
} from '../core/history-compactor.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');

registerSuiteLifecycle(test);

test('1. Deterministic Anchored Ledger extraction (RU/EN constraints, rejected, open items, secret redaction)', () => {
  const fakeGhToken = ['ghp', '_1234567890abcdef1234567890abcdef1234'].join('');
  const prompt = [
    'Обязательно сохрани обратную совместимость с API v1.',
    'Нельзя ломать KV-кэш на промежуточных ходах.',
    'Отказались от внешней векторной БД Qdrant из-за дублирования SQLite.',
    'Осталось покрыть тестами сценарий повторного CHECKPOINT.',
    `Never use token ${fakeGhToken} in logs.`,
  ].join('\n');

  const ledger = extractAnchoredLedgerFromPrompt(prompt);
  assert.ok(ledger.constraints.some((c) => c.includes('обратную совместимость')));
  assert.ok(ledger.constraints.some((c) => c.includes('KV-кэш')));
  assert.ok(ledger.rejected.some((r) => r.includes('Qdrant')));
  assert.ok(ledger.openItems.some((o) => o.includes('CHECKPOINT')));
  assert.ok(!JSON.stringify(ledger).includes(fakeGhToken));

  const steps = [
    {
      type: 'USER_INPUT',
      content: '<USER_REQUEST>Не трогай router-state.json напрямую. Отклонили запуск второго LLM-сервера.</USER_REQUEST>',
    },
    {
      type: 'PLANNER_RESPONSE',
      content: 'Сделал базовый парсер. TODO: добавить проверку readOnly режима.',
    },
  ];
  const fromSteps = extractAnchoredLedgerFromSteps(steps);
  assert.ok(fromSteps.constraints.some((c) => c.includes('router-state.json')));
  assert.ok(fromSteps.rejected.some((r) => r.includes('второго LLM-сервера')));
  assert.ok(fromSteps.openItems.some((o) => o.includes('readOnly')));
});

test('2. session-handoff persists anchoredLedger across updates and formats Frozen-Prefix post-compaction block', () => {
  const wsDir = makeTempDir('amr-ledger-ws-');
  const prevCache = process.env.TUNNEL_CACHE_DIR;
  const cacheDir = makeTempDir('amr-ledger-cache-');
  process.env.TUNNEL_CACHE_DIR = cacheDir;

  try {
    recordHandoffGoal({
      workspaceRoot: wsDir,
      conversationId: 'convo-ledger-1',
      userPrompt: 'Реализовать якорный реестр задачи для длинных чатов',
      domain: 'backend',
    });
    recordUserDecision({
      workspaceRoot: wsDir,
      conversationId: 'convo-ledger-1',
      question: 'Формат хранения памяти?',
      answer: 'SQLite WAL + session-handoff.json',
    });
    recordHandoffAction({
      workspaceRoot: wsDir,
      conversationId: 'convo-ledger-1',
      filePath: path.join(wsDir, 'core', 'history-compactor.mjs'),
      verifyOk: true,
      rationale: 'Keep epoch resets atomic',
      rejectedApproach: 'No extra LLM calls per turn',
    });
    recordAnchoredLedger({
      workspaceRoot: wsDir,
      conversationId: 'convo-ledger-1',
      constraints: ['Строго сохранять Frozen Prefix между эпохами'],
      rejected: ['Отклонили отдельный векторный сервер'],
      openItems: ['Осталось обновить CLI handoff'],
    });

    // Subsequent goal/action update must preserve anchoredLedger
    recordHandoffGoal({
      workspaceRoot: wsDir,
      conversationId: 'convo-ledger-1',
      userPrompt: 'Проверить устойчивость после перезаписи целей',
      domain: 'backend',
    });

    const state = getSessionHandoff(wsDir, { createDir: false });
    assert.deepEqual(state.anchoredLedger.constraints, ['Строго сохранять Frozen Prefix между эпохами']);
    assert.deepEqual(state.anchoredLedger.rejected, ['Отклонили отдельный векторный сервер']);
    assert.deepEqual(state.anchoredLedger.openItems, ['Осталось обновить CLI handoff']);

    const startMd = formatHandoffForSessionStart(wsDir, 'convo-ledger-2');
    assert.ok(startMd.length <= 760, `SessionStart handoff must stay <=760 chars (got ${startMd.length})`);
    assert.match(startMd, /Auto-Handoff/);

    const postMd = formatPostCompactionLedger(wsDir, { lang: 'ru', maxChars: 1100 });
    assert.match(postMd, /Anchored Task Ledger/);
    assert.match(postMd, /Constraints:.*Frozen Prefix/);
    assert.match(postMd, /Decisions:.*SQLite WAL/);
    assert.match(postMd, /Rejected:.*векторный сервер/);
    assert.match(postMd, /Open:.*CLI handoff/);
    assert.match(postMd, /ram_memory_recall/);
    assert.ok(postMd.length <= 1100);

    clearSessionHandoff(wsDir);
    const cleared = getSessionHandoff(wsDir, { createDir: false });
    assert.deepEqual(cleared.anchoredLedger.constraints, []);
  } finally {
    if (prevCache === undefined) delete process.env.TUNNEL_CACHE_DIR;
    else process.env.TUNNEL_CACHE_DIR = prevCache;
  }
});

test('3. checkHistoryCompaction fires one-shot post-CHECKPOINT reinject without mutating on readOnly or breaking needsCompaction', async () => {
  const wsDir = makeTempDir('amr-cp-ws-');
  const cacheDir = makeTempDir('amr-cp-cache-');
  const prevCache = process.env.TUNNEL_CACHE_DIR;
  process.env.TUNNEL_CACHE_DIR = cacheDir;

  try {
    const trPath = path.join(cacheDir, 'transcript.jsonl');
    const convoId = 'convo-cp-oneshot';

    recordHandoffGoal({
      workspaceRoot: wsDir,
      conversationId: convoId,
      userPrompt: 'Стабилизировать память при сжатии длинного чата',
      domain: 'backend',
    });
    recordAnchoredLedger({
      workspaceRoot: wsDir,
      conversationId: convoId,
      constraints: ['Нельзя менять существующий контракт needsCompaction'],
      rejected: ['Отклонили пересказ на каждом шаге'],
      openItems: ['Осталось прогнать регрессионный сьют'],
    });

    const cp1Ts = '2026-12-01T04:10:00.000Z';
    fs.writeFileSync(
      trPath,
      [
        JSON.stringify({
          type: 'USER_INPUT',
          content: '<USER_REQUEST>Обязательно сохрани обратную совместимость.</USER_REQUEST>',
        }),
        JSON.stringify({
          type: 'CHECKPOINT',
          created_at: cp1Ts,
          content: '# Resuming from a compaction\nSummary...',
          input_tokens: 3500,
          cache_read_tokens: 185000,
        }),
        JSON.stringify({
          type: 'PLANNER_RESPONSE',
          input_tokens: 12000,
          cache_read_tokens: 0,
        }),
      ].join('\n') + '\n',
      'utf8'
    );

    // 1) readOnly probe must NOT consume the one-shot flag
    const roRes = await checkHistoryCompaction({
      conversationId: convoId,
      transcriptPath: trPath,
      workspaceRoot: wsDir,
      thresholdTokens: 130000,
      readOnly: true,
    });
    assert.equal(roRes.postCompactionReinject, true);
    assert.equal(roRes.needsCompaction, false);

    // 2) First real call after CHECKPOINT emits postCompactionLedgerNotice exactly once
    const firstReal = await checkHistoryCompaction({
      conversationId: convoId,
      transcriptPath: trPath,
      workspaceRoot: wsDir,
      thresholdTokens: 130000,
    });
    assert.equal(firstReal.needsCompaction, false);
    assert.equal(firstReal.compactionNotice, null);
    assert.equal(firstReal.postCompactionReinject, true);
    assert.ok(typeof firstReal.postCompactionLedgerNotice === 'string');
    assert.match(firstReal.postCompactionLedgerNotice, /Anchored Task Ledger/);
    assert.match(firstReal.postCompactionLedgerNotice, /needsCompaction/);
    assert.match(firstReal.postCompactionLedgerNotice, /обратную совместимость/);

    // 3) Next turn on the same CHECKPOINT must NOT reinject (Frozen Prefix KV hygiene)
    fs.appendFileSync(
      trPath,
      JSON.stringify({ type: 'PLANNER_RESPONSE', input_tokens: 24000, cache_read_tokens: 0 }) + '\n',
      'utf8'
    );
    const secondReal = await checkHistoryCompaction({
      conversationId: convoId,
      transcriptPath: trPath,
      workspaceRoot: wsDir,
      thresholdTokens: 130000,
    });
    assert.equal(secondReal.postCompactionReinject, false);
    assert.equal(secondReal.postCompactionLedgerNotice, null);

    // 4) A brand new CHECKPOINT triggers a fresh one-shot reinject
    fs.appendFileSync(
      trPath,
      JSON.stringify({
        type: 'CHECKPOINT',
        created_at: '2026-12-01T04:45:00.000Z',
        content: '# Resuming from a compaction\nSecond summary...',
        input_tokens: 4000,
        cache_read_tokens: 140000,
      }) + '\n',
      'utf8'
    );
    const nextCpRes = await checkHistoryCompaction({
      conversationId: convoId,
      transcriptPath: trPath,
      workspaceRoot: wsDir,
      thresholdTokens: 130000,
    });
    assert.equal(nextCpRes.postCompactionReinject, true);
    assert.ok(typeof nextCpRes.postCompactionLedgerNotice === 'string');

    // 5) buildCompactionDigest writes Anchored Ledger section into markdown
    const digest = buildCompactionDigest(trPath, convoId, wsDir);
    assert.match(digest.digestMarkdown, /### Anchored Ledger:/);
    assert.ok(digest.anchoredLedger.constraints.some((c) => c.includes('обратную совместимость')));
  } finally {
    if (prevCache === undefined) delete process.env.TUNNEL_CACHE_DIR;
    else process.env.TUNNEL_CACHE_DIR = prevCache;
  }
});

test('4. CLI handoff & memory --json expose Anchored Task Ledger cleanly', () => {
  const wsDir = makeTempDir('amr-cli-ledger-ws-');
  const cacheDir = makeTempDir('amr-cli-ledger-cache-');
  const prevCache = process.env.TUNNEL_CACHE_DIR;
  process.env.TUNNEL_CACHE_DIR = cacheDir;

  try {
    recordAnchoredLedger({
      workspaceRoot: wsDir,
      conversationId: 'cli-ledger-1',
      constraints: ['Strictly keep CLI JSON output valid'],
      rejected: ['Avoid spawning external vector DB'],
      openItems: ['Next step: run install.js'],
    });

    const cliPath = path.join(ROOT_DIR, 'core', 'router-cli.mjs');
    const out = execFileSync(process.execPath, [cliPath, 'handoff', '--dir', wsDir, '--json'], {
      encoding: 'utf8',
      env: { ...process.env, TUNNEL_CACHE_DIR: cacheDir },
    });
    const parsed = JSON.parse(out);
    assert.equal(parsed.ok, true);
    assert.deepEqual(parsed.handoff.anchoredLedger.constraints, ['Strictly keep CLI JSON output valid']);
    assert.match(parsed.ledgerMarkdown, /Anchored Task Ledger/);
  } finally {
    if (prevCache === undefined) delete process.env.TUNNEL_CACHE_DIR;
    else process.env.TUNNEL_CACHE_DIR = prevCache;
  }
});
