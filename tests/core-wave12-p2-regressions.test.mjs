import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { makeTempDir, registerSuiteLifecycle } from './helpers/router-test-env.mjs';
import {
  MAX_TIMELINE_STEPS,
  buildDefaultStepsForGrade,
  buildFormattedProgressText,
  buildFormattedProgressTextEn,
  inspectTranscriptTurnState,
  localizeProgressLabelToEn,
  resolveTranscriptPathForChat,
} from '../core/progress/progress-parsers.mjs';
import { RamMemoryEngine } from '../core/ram-memory-engine.mjs';
import { executeRamBatchQuery } from '../core/ram/ram-batch-query.mjs';

const tempDirs = [];
const engines = [];

registerSuiteLifecycle(test, {
  cleanupFns: [
    () => {
      for (const eng of engines) {
        try { eng.close(); } catch {}
      }
      for (const dir of tempDirs) {
        try { fs.rmSync(dir, { recursive: true, force: true, maxRetries: 6, retryDelay: 50 }); } catch {}
      }
    },
  ],
});

function writeJsonlTranscript(dir, name, entries) {
  const filePath = path.join(dir, name);
  const body = entries.map((e) => JSON.stringify(e)).join('\n') + '\n';
  fs.writeFileSync(filePath, body, 'utf8');
  return filePath;
}

// ---------------------------------------------------------------------------
// core/progress/progress-parsers.mjs (AUD-805, AUD-806, AUD-802, AUD-804, AUD-801, AUD-800)
// ---------------------------------------------------------------------------

test('AUD-805: localizeProgressLabelToEn translates Grade-M RAM-срезов и связей, preserves Этап tail whitespace, and handles Задача <id>', () => {
  const steps = buildDefaultStepsForGrade('M', false, {
    matchedFiles: ['core/app.mjs', 'core/util.mjs'],
    userPrompt: 'Update core/app.mjs and core/util.mjs',
  });
  assert.ok(steps.length >= 1);
  assert.equal(steps[0].fullTitle, 'Чтение RAM-срезов и связей: app.mjs, util.mjs');
  assert.equal(steps[0].fullTitleEn, 'Reading RAM slices: app.mjs, util.mjs');
  assert.doesNotMatch(steps[0].fullTitleEn, /[А-Яа-яЁё]/);

  assert.equal(
    localizeProgressLabelToEn('Чтение RAM-срезов и связей: core/a.mjs'),
    'Reading RAM slices: core/a.mjs'
  );
  assert.equal(
    localizeProgressLabelToEn('Чтение RAM-срезов и символов: core/a.mjs'),
    'Reading RAM slices: core/a.mjs'
  );

  // Preserve leading whitespace before tail in "Этап X из Y..."
  assert.equal(
    localizeProgressLabelToEn('Этап 2 из 4 (check)'),
    'Step 2 of 4 (check)'
  );
  assert.equal(
    localizeProgressLabelToEn('Этап 1 из 3 Чтение app.mjs'),
    'Step 1 of 3 Reading app.mjs'
  );

  // Prefix rule for fallback background task labels "Задача <id>" without breaking exact match
  assert.equal(localizeProgressLabelToEn('Задача abcd1234'), 'Task abcd1234');
  assert.equal(localizeProgressLabelToEn('Задача выполнена'), 'Task completed');
});

test('AUD-806: buildFormattedProgressText(En) rejects NaN/non-numeric inputs and enforces MAX_TIMELINE_STEPS cap', () => {
  const nanRu = buildFormattedProgressText({
    status: 'running',
    currentStep: Number.NaN,
    totalSteps: Number.NaN,
    stepTitle: 'Анализ',
  });
  assert.equal(nanRu, 'В ожидании задач · Анализ');
  assert.doesNotMatch(nanRu, /NaN/);

  const badStrRu = buildFormattedProgressText({
    status: 'running',
    currentStep: 'oops',
    totalSteps: 'bad',
  });
  assert.equal(badStrRu, 'В ожидании задач');

  const nanEn = buildFormattedProgressTextEn({
    status: 'running',
    currentStep: Number.NaN,
    totalSteps: 'bad',
    stepTitleEn: 'Build',
  });
  assert.equal(nanEn, 'Waiting for tasks · Build');
  assert.doesNotMatch(nanEn, /NaN/);

  // Cap totalSteps and currentStep at MAX_TIMELINE_STEPS (30)
  assert.equal(
    buildFormattedProgressText({
      status: 'running',
      currentStep: 40,
      totalSteps: 50,
      stepTitle: 'Сборка',
    }),
    `Этап ${MAX_TIMELINE_STEPS} из ${MAX_TIMELINE_STEPS} · Сборка`
  );
  assert.equal(
    buildFormattedProgressTextEn({
      status: 'running',
      currentStep: 40,
      totalSteps: 50,
      stepTitleEn: 'Build',
    }),
    `Step ${MAX_TIMELINE_STEPS} of ${MAX_TIMELINE_STEPS} · Build`
  );

  // Clamp currentStep <= safeTotal when currentStep > totalSteps
  assert.equal(
    buildFormattedProgressText({
      status: 'running',
      currentStep: 10,
      totalSteps: 4,
      stepTitle: 'Тест',
    }),
    'Этап 4 из 4 · Тест'
  );
});

test('AUD-802: resolveTranscriptPathForChat honors explicit empty customBrainDirs: [] without probing host brain dirs', () => {
  const fakeBrain = makeTempDir('amr-wave12-brain-');
  const fakeHome = makeTempDir('amr-wave12-home-');
  tempDirs.push(fakeBrain, fakeHome);

  const fakeCid = 'wave12-cid-001';
  const fakeLogDir = path.join(fakeBrain, fakeCid, '.system_generated', 'logs');
  fs.mkdirSync(fakeLogDir, { recursive: true });
  const fakeTranscript = path.join(fakeLogDir, 'transcript.jsonl');
  fs.writeFileSync(fakeTranscript, '{}\n', 'utf8');

  const hostCid = 'wave12-host-cid-002';
  const hostLogDir = path.join(fakeHome, '.gemini', 'antigravity', 'brain', hostCid, '.system_generated', 'logs');
  fs.mkdirSync(hostLogDir, { recursive: true });
  const hostTranscript = path.join(hostLogDir, 'transcript.jsonl');
  fs.writeFileSync(hostTranscript, '{}\n', 'utf8');

  const prevHome = process.env.HOME;
  const prevUserProfile = process.env.USERPROFILE;
  try {
    process.env.HOME = fakeHome;
    process.env.USERPROFILE = fakeHome;
    assert.equal(os.homedir(), fakeHome);

    // Explicit customBrainDirs array resolves only from provided dirs
    assert.equal(resolveTranscriptPathForChat(fakeCid, '', [fakeBrain]), fakeTranscript);
    // Default null/undefined probes host ~/.gemini/*/brain
    assert.equal(resolveTranscriptPathForChat(hostCid, '', null), hostTranscript);
    assert.equal(resolveTranscriptPathForChat(hostCid, '', undefined), hostTranscript);
    // Explicit empty [] MUST disable host brain-directory probing unconditionally
    assert.equal(resolveTranscriptPathForChat(hostCid, '', []), '');
    assert.equal(resolveTranscriptPathForChat(fakeCid, '', []), '');
  } finally {
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    if (prevUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = prevUserProfile;
  }
});

test('AUD-804: background task ID regexes strip quotes and trailing punctuation to match active tasks', () => {
  const dir = makeTempDir('amr-wave12-bgid-');
  tempDirs.push(dir);
  const now = Date.now();
  const tp = writeJsonlTranscript(dir, 'transcript.jsonl', [
    { type: 'USER_INPUT', created_at: now - 5000, content: 'run background tasks' },
    {
      type: 'GENERIC',
      status: 'RUNNING',
      created_at: now - 4000,
      content: 'Tool is running as a background task with task id: bg-1.\nTask Description: Unit tests',
    },
    {
      source: 'SYSTEM',
      created_at: now - 3500,
      content: '<Message sender="bg-1"> finished with result: Command exited with code 0',
    },
    {
      type: 'GENERIC',
      status: 'RUNNING',
      created_at: now - 3000,
      content: 'Tool is running as a background task with task id: bg-2\nTask Description: Long build',
    },
    {
      type: 'GENERIC',
      status: 'DONE',
      created_at: now - 2500,
      content: 'Killed task bg-2.',
    },
    {
      source: 'SYSTEM',
      created_at: now - 2000,
      content: '<Notice sender="bg-3"> Background command is still running after 10s: npm test',
    },
    {
      type: 'GENERIC',
      status: 'DONE',
      created_at: now - 1500,
      content: 'Task: bg-3. Status: FAILED',
    },
    { type: 'PLANNER_RESPONSE', status: 'DONE', created_at: now - 1000, tool_calls: [], content: 'All done' },
  ]);

  const info = inspectTranscriptTurnState(tp, now);
  assert.equal(info.exists, true);
  assert.equal(info.hasRunningBackgroundTask, false);
  const byId = new Map(info.backgroundTasks.map((t) => [t.taskId, t]));
  assert.deepEqual([...byId.keys()].sort(), ['bg-1', 'bg-2', 'bg-3']);
  assert.equal(byId.get('bg-1')?.status, 'done');
  assert.equal(byId.get('bg-2')?.status, 'cancelled');
  assert.equal(byId.get('bg-3')?.status, 'error');
});

test('AUD-801: unmatched background task with non-empty description does not steal unrelated daemon pendingRunCommands', () => {
  const dir = makeTempDir('amr-wave12-bgpair-');
  tempDirs.push(dir);
  const now = Date.now();
  const tp = writeJsonlTranscript(dir, 'transcript.jsonl', [
    { type: 'USER_INPUT', created_at: now - 5000, content: 'start workflow' },
    {
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: now - 4500,
      tool_calls: [
        {
          name: 'run_command',
          args: { CommandLine: 'npm run dev', toolSummary: 'Dev server', IsDaemon: true },
        },
      ],
    },
    {
      type: 'GENERIC',
      status: 'DONE',
      created_at: now - 4200,
      content: 'Command denied by user policy',
    },
    {
      type: 'GENERIC',
      status: 'RUNNING',
      created_at: now - 3000,
      content: 'Tool is running as a background task with task id: timer-99\nTask Description: Periodic health check timer',
    },
  ]);

  const info = inspectTranscriptTurnState(tp, now);
  assert.equal(info.exists, true);
  const timerTask = info.backgroundTasks.find((t) => t.taskId === 'timer-99');
  assert.ok(timerTask, 'timer-99 must be tracked');
  assert.equal(timerTask.isDaemon, false);
  assert.equal(timerTask.label, 'Periodic health check timer');
  assert.doesNotMatch(timerTask.commandPreview, /npm run dev/);
});

test('AUD-800: lone ask_question transitions to cancelled after server restart SYSTEM notice', () => {
  const dir = makeTempDir('amr-wave12-askq-');
  tempDirs.push(dir);
  const now = Date.now();

  const restartedPath = writeJsonlTranscript(dir, 'restarted.jsonl', [
    { type: 'USER_INPUT', created_at: now - 3000, content: 'help me choose' },
    {
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: now - 2000,
      tool_calls: [{ name: 'ask_question', args: { questions: [] } }],
    },
    {
      source: 'SYSTEM',
      created_at: now - 1000,
      content: 'All your subagents and background tasks have been stopped due to server restart.',
    },
  ]);
  const restarted = inspectTranscriptTurnState(restartedPath, now);
  assert.equal(restarted.state, 'cancelled');

  // Without restart notice, lone ask_question must still report waiting_user
  const activePath = writeJsonlTranscript(dir, 'active.jsonl', [
    { type: 'USER_INPUT', created_at: now - 3000, content: 'help me choose' },
    {
      type: 'PLANNER_RESPONSE',
      status: 'DONE',
      created_at: now - 2000,
      tool_calls: [{ name: 'ask_question', args: { questions: [] } }],
    },
  ]);
  const active = inspectTranscriptTurnState(activePath, now);
  assert.equal(active.state, 'waiting_user');
});

// ---------------------------------------------------------------------------
// core/ram/ram-batch-query.mjs (AUD-812, AUD-810, AUD-811)
// ---------------------------------------------------------------------------

async function createBatchTestWorkspace() {
  const wsDir = makeTempDir('amr-wave12-batch-');
  tempDirs.push(wsDir);
  fs.mkdirSync(path.join(wsDir, 'src'), { recursive: true });

  fs.writeFileSync(
    path.join(wsDir, 'src', 'auth.mjs'),
    [
      'export function verifySession(tokenId) {',
      '  return typeof tokenId === "string" && tokenId.startsWith("sess_");',
      '}',
      '',
    ].join('\n'),
    'utf8'
  );
  fs.writeFileSync(
    path.join(wsDir, 'src', 'app.mjs'),
    [
      "import { verifySession } from './auth.mjs';",
      'export function handleRequest(tok) {',
      '  return verifySession(tok);',
      '}',
      '',
    ].join('\n'),
    'utf8'
  );

  // 360-line file with a unique target at line 300 for AUD-811
  const longLines = [];
  for (let i = 1; i <= 360; i++) {
    if (i === 300) {
      longLines.push('export function targetAtLine300() { return "FOUND_LINE_300"; }');
    } else {
      longLines.push(`// filler line ${i}`);
    }
  }
  fs.writeFileSync(path.join(wsDir, 'src', 'long.mjs'), longLines.join('\n') + '\n', 'utf8');

  const engine = new RamMemoryEngine({ budgetMb: 32, startWatcher: false, sqliteKnowledgeEnabled: false });
  engines.push(engine);
  await engine.warmWorkspaceAsync(wsDir, { startWatcher: false });
  return { wsDir, engine };
}

test('AUD-812: op graph chains outFiles for absolute workspace targets and mode affected with from', async () => {
  const { wsDir, engine } = await createBatchTestWorkspace();

  // 1) Absolute workspace target in mode: 'explain' -> chained slice
  const absApp = path.join(wsDir, 'src', 'app.mjs');
  const explainRes = executeRamBatchQuery(engine, wsDir, {
    steps: [
      { op: 'graph', mode: 'explain', target: absApp },
      { op: 'slice', fromStep: 0 },
    ],
  });
  assert.equal(explainRes.isError, false);
  assert.equal(explainRes.hasValidationError, false);
  assert.doesNotMatch(explainRes.text, /No target files resolved\./);
  assert.match(explainRes.text, /Step 1 \(slice\)[\s\S]*handleRequest/);

  // 2) mode: 'affected' with relative `from` -> chained slice
  const affRelRes = executeRamBatchQuery(engine, wsDir, {
    steps: [
      { op: 'graph', mode: 'affected', from: 'src/auth.mjs' },
      { op: 'slice', fromStep: 0 },
    ],
  });
  assert.equal(affRelRes.isError, false);
  assert.equal(affRelRes.hasValidationError, false);
  assert.doesNotMatch(affRelRes.text, /No target files resolved\./);
  assert.match(affRelRes.text, /Step 1 \(slice\)[\s\S]*verifySession/);

  // 3) mode: 'affected' with absolute `from` -> chained slice
  const absAuth = path.join(wsDir, 'src', 'auth.mjs');
  const affAbsRes = executeRamBatchQuery(engine, wsDir, {
    steps: [
      { op: 'graph', mode: 'affected', from: absAuth },
      { op: 'slice', fromStep: 0 },
    ],
  });
  assert.equal(affAbsRes.isError, false);
  assert.doesNotMatch(affAbsRes.text, /No target files resolved\./);
  assert.match(affAbsRes.text, /Step 1 \(slice\)[\s\S]*verifySession/);
});

test('AUD-810: fromStep treats whitespace-only strings as unset and rejects booleans and arrays/objects', async () => {
  const { wsDir, engine } = await createBatchTestWorkspace();

  // Whitespace-only fromStep -> unset (default graph mode stays 'summary', no validation error)
  const wsRes = executeRamBatchQuery(engine, wsDir, {
    steps: [
      { op: 'search', query: 'verifySession' },
      { op: 'graph', fromStep: '   ' },
    ],
  });
  assert.equal(wsRes.hasValidationError, false);
  assert.match(wsRes.text, /## Step 1 \(graph: summary\)/);

  // Boolean false -> rejected (must not coerce to step 0)
  const falseRes = executeRamBatchQuery(engine, wsDir, {
    steps: [
      { op: 'search', query: 'verifySession' },
      { op: 'graph', fromStep: false },
    ],
  });
  assert.equal(falseRes.hasValidationError, true);
  assert.match(falseRes.text, /Invalid fromStep=false/);

  // Empty array [] -> rejected (must not coerce to step 0)
  const arrRes = executeRamBatchQuery(engine, wsDir, {
    steps: [
      { op: 'search', query: 'verifySession' },
      { op: 'slice', fromStep: [] },
    ],
  });
  assert.equal(arrRes.hasValidationError, true);
  assert.match(arrRes.text, /Invalid fromStep=/);

  // Boolean true -> rejected (must not coerce to step 1)
  const trueRes = executeRamBatchQuery(engine, wsDir, {
    steps: [
      { op: 'search', query: 'verifySession' },
      { op: 'search', query: 'handleRequest' },
      { op: 'slice', fromStep: true },
    ],
  });
  assert.equal(trueRes.hasValidationError, true);
  assert.match(trueRes.text, /Invalid fromStep=true/);
});

test('AUD-811: op slice preserves fromStep match-line centering when startLine/endLine are null, empty, or boolean', async () => {
  const { wsDir, engine } = await createBatchTestWorkspace();

  for (const [startLine, endLine] of [
    [null, null],
    ['', '   '],
    [false, false],
  ]) {
    const res = executeRamBatchQuery(engine, wsDir, {
      steps: [
        { op: 'search', query: 'targetAtLine300' },
        { op: 'slice', fromStep: 0, startLine, endLine },
      ],
    });
    assert.equal(res.hasValidationError, false);
    const step1 = res.text.split('## Step 1 (slice)')[1] || '';
    assert.match(step1, /FOUND_LINE_300/, `Expected match-line centering for startLine=${String(startLine)}, endLine=${String(endLine)}`);
  }

  // Explicit numeric range still respected
  const explicitRes = executeRamBatchQuery(engine, wsDir, {
    steps: [
      { op: 'search', query: 'targetAtLine300' },
      { op: 'slice', fromStep: 0, startLine: 1, endLine: 10 },
    ],
  });
  const explicitStep1 = explicitRes.text.split('## Step 1 (slice)')[1] || '';
  assert.match(explicitStep1, /filler line 1/);
  assert.doesNotMatch(explicitStep1, /FOUND_LINE_300/);
});
