import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { makeTempDir, registerSuiteLifecycle } from './helpers/router-test-env.mjs';
import {
  extractSkillSlugFromPath,
  formatCommandStepLabel,
  formatMcpToolSubtitle,
  inspectTranscriptTurnState,
  inspectWorkflowTaskLogs,
} from '../core/progress/progress-parsers.mjs';

registerSuiteLifecycle(test);

function makeConversationFixture(prefix) {
  const root = makeTempDir(prefix);
  const logsDir = path.join(root, '.system_generated', 'logs');
  const tasksDir = path.join(root, '.system_generated', 'tasks');
  fs.mkdirSync(logsDir, { recursive: true });
  fs.mkdirSync(tasksDir, { recursive: true });
  return {
    root,
    logsDir,
    tasksDir,
    transcriptPath: path.join(logsDir, 'transcript.jsonl'),
  };
}

test('AUD-803: formatCommandStepLabel redacts Bearer/JWT, DB URI credentials, API keys, and toolSummary secrets', () => {
  // Synthetic mock tokens built dynamically so publish guards never treat them as real credentials
  const fakeJwt = `eyJ${'MockHeader12345'}.eyJ${'MockPayload67890'}.${'MockSignature123456'}`;
  const fakeSk = `sk-proj-${'MockTestSecretKey0123456789'}`;
  const fakeDbPass = 'MockDbPass987654';

  const curlRes = formatCommandStepLabel(
    `curl -H "Authorization: Bearer ${fakeJwt}" https://api.example.com/v1/items`,
    '',
    false
  );
  assert.ok(!curlRes.title.includes(fakeJwt), 'Bearer JWT must not leak in title');
  assert.ok(!curlRes.postTitle.includes(fakeJwt), 'Bearer JWT must not leak in postTitle');
  assert.ok(!curlRes.fullTitle.includes(fakeJwt), 'Bearer JWT must not leak in fullTitle');
  assert.match(curlRes.fullTitle, /\[REDACTED_SECRET\]/);

  const psqlRes = formatCommandStepLabel(
    `psql postgres://admin:${fakeDbPass}@db.internal:5432/prod`,
    '',
    false
  );
  assert.ok(!psqlRes.title.includes(fakeDbPass), 'DB password must not leak in title');
  assert.ok(!psqlRes.postTitle.includes(fakeDbPass), 'DB password must not leak in postTitle');
  assert.ok(!psqlRes.fullTitle.includes(fakeDbPass), 'DB password must not leak in fullTitle');
  assert.match(psqlRes.fullTitle, /postgres:\/\/admin:\[REDACTED_SECRET\]@db\.internal:5432\/prod/);

  const cliArgRes = formatCommandStepLabel(`mycli ${fakeSk} --verify`, '', false);
  assert.ok(!cliArgRes.title.includes(fakeSk), 'First-argument API key must not leak in title');
  assert.ok(!cliArgRes.postTitle.includes(fakeSk), 'First-argument API key must not leak in postTitle');
  assert.ok(!cliArgRes.fullTitle.includes(fakeSk), 'First-argument API key must not leak in fullTitle');
  assert.match(cliArgRes.fullTitle, /\[REDACTED_SECRET\]/);

  const summaryRes = formatCommandStepLabel('node deploy.mjs', `Deploy with ${fakeSk}`, false);
  assert.ok(!summaryRes.title.includes(fakeSk), 'toolSummary secret must not leak in title');
  assert.ok(!summaryRes.fullTitle.includes(fakeSk), 'toolSummary secret must not leak in fullTitle');
  assert.match(summaryRes.fullTitle, /\[REDACTED_SECRET\]/);
});

test('AUD-797: inferBgStatusFromLogTail uses last exit code and ignores unanchored prose on running tasks', () => {
  const now = Date.now();
  const ts0 = new Date(now - 5000).toISOString();

  // 1. Step 1 exited with code 0 followed by Command exited with code 1 -> error (not done)
  const fxErr = makeConversationFixture('amr-w23-797-err-');
  fs.writeFileSync(
    fxErr.transcriptPath,
    [
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', created_at: ts0, content: 'Run pipeline' }),
      JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', created_at: ts0, tool_calls: [{ name: 'run_command', args: { CommandLine: 'npm run pipeline' } }] }),
      JSON.stringify({ step_index: 2, type: 'GENERIC', status: 'RUNNING', created_at: ts0, content: 'Tool is running as a background task with task id: bg-pipe-1\nTask Description: npm run pipeline' }),
    ].join('\n') + '\n',
    'utf8'
  );
  fs.writeFileSync(
    path.join(fxErr.tasksDir, 'task-bg-pipe-1.log'),
    [
      'Step 1 exited with code 0',
      'Starting step 2...',
      'Command exited with code 1',
      'Duration: 2.4s',
    ].join('\n') + '\n',
    'utf8'
  );
  const errTurn = inspectTranscriptTurnState(fxErr.transcriptPath, now);
  const errTask = errTurn.backgroundTasks.find((t) => t.taskId === 'bg-pipe-1');
  assert.equal(errTask?.status, 'error', 'Later non-zero exit code must override earlier exit code 0');
  assert.equal(errTurn.hasRunningBackgroundTask, false);

  // 2. Normal stdout prose ("completed", "cancelled", earlier sub-step exit 0) must NOT finish a running task
  const fxRun = makeConversationFixture('amr-w23-797-run-');
  fs.writeFileSync(
    fxRun.transcriptPath,
    [
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', created_at: ts0, content: 'Run tests' }),
      JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', created_at: ts0, tool_calls: [{ name: 'run_command', args: { CommandLine: 'node --test' } }] }),
      JSON.stringify({ step_index: 2, type: 'GENERIC', status: 'RUNNING', created_at: ts0, content: 'Tool is running as a background task with task id: bg-run-1\nTask Description: node --test' }),
      JSON.stringify({ step_index: 3, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: ts0, tool_calls: [], content: 'Waiting for background tests.' }),
    ].join('\n') + '\n',
    'utf8'
  );
  fs.writeFileSync(
    path.join(fxRun.tasksDir, 'task-bg-run-1.log'),
    [
      'Step 1 exited with code 0',
      'Step 1 completed, starting step 2',
      'Subtest cancelled',
      'Running integration tests (50%)',
    ].join('\n') + '\n',
    'utf8'
  );
  const runTurn = inspectTranscriptTurnState(fxRun.transcriptPath, now);
  const runTask = runTurn.backgroundTasks.find((t) => t.taskId === 'bg-run-1');
  assert.equal(runTask?.status, 'running', 'Unanchored prose in stdout must not prematurely finish a running task');
  assert.equal(runTurn.hasRunningBackgroundTask, true);
  assert.equal(runTurn.state, 'running', 'Turn must stay running while background task is active');

  // 3. Even if "Subtest cancelled" is the very last line, it is not an explicit termination footer
  fs.writeFileSync(
    path.join(fxRun.tasksDir, 'task-bg-run-1.log'),
    'Running suite...\nSubtest cancelled\n',
    'utf8'
  );
  const runTurn2 = inspectTranscriptTurnState(fxRun.transcriptPath, now);
  const runTask2 = runTurn2.backgroundTasks.find((t) => t.taskId === 'bg-run-1');
  assert.equal(runTask2?.status, 'running', 'Arbitrary "Subtest cancelled" stdout line must not flip status to cancelled');

  // 4. Explicit trailing exit code 0 / Task cancelled footer still resolves properly
  fs.writeFileSync(
    path.join(fxRun.tasksDir, 'task-bg-run-1.log'),
    'Running suite...\nCommand exited with code 0\n',
    'utf8'
  );
  const doneTurn = inspectTranscriptTurnState(fxRun.transcriptPath, now);
  assert.equal(doneTurn.backgroundTasks.find((t) => t.taskId === 'bg-run-1')?.status, 'done');
});

test('AUD-798: workflow log scanning preserves head agent markers past >150KB tail and detects markers past multi-KB preamble', () => {
  const now = Date.now();
  const ts0 = new Date(now - 5000).toISOString();
  const runningCid = '1111aaaa-2222-4333-8444-555566667777';
  const finishedCid = '2222bbbb-3333-4444-8555-666677778888';

  // 1. Head running agent + >150KB of finished worker JSON containing "completed" and "aborted"
  const fxBig = makeConversationFixture('amr-w23-798-big-');
  fs.writeFileSync(
    fxBig.transcriptPath,
    [
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', created_at: ts0, content: 'Run audit workflow' }),
      JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', created_at: ts0, tool_calls: [{ name: 'run_workflow', args: { Description: 'Deep Audit Wave' } }] }),
      JSON.stringify({ step_index: 2, type: 'GENERIC', status: 'RUNNING', created_at: ts0, content: 'Tool is running as a background task with task id: wf-big-1\nTask Description: Deep Audit Wave' }),
    ].join('\n') + '\n',
    'utf8'
  );
  const noisyChunk = JSON.stringify({ status: 'completed', note: 'worker phase aborted earlier', pad: 'x'.repeat(2000) });
  const bigNoiseLines = Array.from({ length: 80 }, () => noisyChunk); // ~165 KB
  fs.writeFileSync(
    path.join(fxBig.tasksDir, 'task-wf-big-1.log'),
    [
      '[phase] Wave 1: fan-out',
      `- [agent:self] Audit core: running (${runningCid})`,
      `- [agent:research] Scan docs: running (${finishedCid})`,
      ...bigNoiseLines,
      `- [agent:research] Scan docs: done (${finishedCid})`,
    ].join('\n') + '\n',
    'utf8'
  );

  const bigTurn = inspectTranscriptTurnState(fxBig.transcriptPath, now);
  assert.equal(bigTurn.spawnedSubagentRoles[runningCid], 'Audit core', 'Head running agent must survive >150KB tail');
  assert.equal(bigTurn.spawnedSubagentRoles[finishedCid], 'Scan docs');
  const wfBg = bigTurn.backgroundTasks.find((t) => t.taskId === 'wf-big-1');
  assert.equal(wfBg?.status, 'running', 'Workflow with head running agent must remain running');
  assert.equal(bigTurn.hasRunningBackgroundTask, true);

  const wfStandalone = inspectWorkflowTaskLogs(fxBig.transcriptPath);
  assert.equal(wfStandalone.hasWorkflowLogs, true);
  assert.equal(wfStandalone.rolesByCid[runningCid], 'Audit core');
  assert.ok(wfStandalone.runningCids.includes(runningCid));
  assert.ok(!wfStandalone.runningCids.includes(finishedCid), 'Tail done marker must override head running marker');

  // 2. Preamble >6KB before first marker in a run_workflow-launched task log (plus unforced cache pre-check)
  const fxPreamble = makeConversationFixture('amr-w23-798-pre-');
  const lateCid = '3333cccc-4444-4555-8666-777788889999';
  fs.writeFileSync(
    fxPreamble.transcriptPath,
    [
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', created_at: ts0, content: 'Run preamble workflow' }),
      JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', created_at: ts0, tool_calls: [{ name: 'run_workflow', args: { Description: 'Preamble Workflow' } }] }),
      JSON.stringify({ step_index: 2, type: 'GENERIC', status: 'RUNNING', created_at: ts0, content: 'Tool is running as a background task with task id: wf-pre-1\nTask Description: Preamble Workflow' }),
    ].join('\n') + '\n',
    'utf8'
  );
  const preambleLines = Array.from({ length: 70 }, (_, idx) => `setup log line ${idx}: ${'p'.repeat(90)}`); // ~7 KB
  const tailNoiseLines = Array.from({ length: 40 }, () => noisyChunk); // ~82 KB
  fs.writeFileSync(
    path.join(fxPreamble.tasksDir, 'task-wf-pre-1.log'),
    [
      ...preambleLines,
      '[phase] Late phase start',
      `- [agent:self] Late Worker: running (${lateCid})`,
      ...tailNoiseLines,
    ].join('\n') + '\n',
    'utf8'
  );

  // Calling inspectWorkflowTaskLogs first must NOT poison cache for forced workflow scan
  inspectWorkflowTaskLogs(fxPreamble.transcriptPath);
  const preTurn = inspectTranscriptTurnState(fxPreamble.transcriptPath, now);
  assert.equal(preTurn.spawnedSubagentRoles[lateCid], 'Late Worker', 'run_workflow task must force-scan markers past multi-KB preamble');
  assert.equal(preTurn.backgroundTasks.find((t) => t.taskId === 'wf-pre-1')?.status, 'running');
});

test('AUD-795: inspectTranscriptTurnState expands tail window past 64KB and avoids unhandled state active on >1MB lines', () => {
  const now = Date.now();
  const ts0 = new Date(now - 4000).toISOString();
  const ts1 = new Date(now - 1000).toISOString();

  // 1. Trailing PLANNER_RESPONSE > 64KB (~90KB) -> expands to 256KB and transitions to completed
  const fx90k = makeConversationFixture('amr-w23-795-90k-');
  fs.writeFileSync(
    fx90k.transcriptPath,
    [
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', created_at: ts0, content: 'Summarize large module' }),
      JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', status: 'DONE', created_at: ts1, tool_calls: [], content: 'Summary: ' + 'A'.repeat(90_000) }),
    ].join('\n') + '\n',
    'utf8'
  );
  const res90k = inspectTranscriptTurnState(fx90k.transcriptPath, now);
  assert.equal(res90k.state, 'completed', 'Trailing ~90KB PLANNER_RESPONSE must be parsed via expanded tail window');
  assert.ok(res90k.stepKey.includes('PLANNER_RESPONSE'));

  // 2. Trailing GENERIC line > 256KB (~340KB) -> expands to 1MB window
  const fx340k = makeConversationFixture('amr-w23-795-340k-');
  fs.writeFileSync(
    fx340k.transcriptPath,
    [
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', created_at: ts0, content: 'Read big file' }),
      JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', created_at: ts0, tool_calls: [{ name: 'read_file', args: { Path: 'big.json' } }] }),
      JSON.stringify({ step_index: 2, type: 'GENERIC', status: 'DONE', created_at: ts1, content: 'Showing lines 1-500:\n' + 'B'.repeat(340_000) }),
    ].join('\n') + '\n',
    'utf8'
  );
  const res340k = inspectTranscriptTurnState(fx340k.transcriptPath, now);
  assert.equal(res340k.state, 'running');
  assert.ok(res340k.stepKey.includes('GENERIC'));

  // 3. Trailing single line > 1MB -> falls back to contract-valid 'running' (never 'active') AND still scans task-*.log
  const fxHuge = makeConversationFixture('amr-w23-795-huge-');
  const bgCid = '4444dddd-5555-4666-8777-888899990000';
  fs.writeFileSync(
    fxHuge.transcriptPath,
    [
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', created_at: ts0, content: 'Huge dump' }),
      JSON.stringify({ step_index: 1, type: 'GENERIC', status: 'DONE', created_at: ts1, content: 'C'.repeat(1_150_000) }),
    ].join('\n') + '\n',
    'utf8'
  );
  fs.writeFileSync(
    path.join(fxHuge.tasksDir, 'task-huge-bg.log'),
    `[phase] Active\n- [agent:self] Huge Worker: running (${bgCid})\n`,
    'utf8'
  );
  const resHuge = inspectTranscriptTurnState(fxHuge.transcriptPath, now);
  assert.equal(resHuge.state, 'running', 'Unparseable >1MB tail must return contract-valid running, never active');
  assert.equal(resHuge.hasRunningBackgroundTask, true, 'Background task logs must still be scanned on >1MB tail');
  assert.equal(resHuge.spawnedSubagentRoles[bgCid], 'Huge Worker');
});

test('AUD-799: run_workflow resets allSubagentsStoppedByRestart and killedAllSubagents flags', () => {
  const now = Date.now();
  const ts0 = new Date(now - 5000).toISOString();

  // 1. Server restart notice followed by run_workflow
  const fxRestart = makeConversationFixture('amr-w23-799-restart-');
  fs.writeFileSync(
    fxRestart.transcriptPath,
    [
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', created_at: ts0, content: 'Start wave' }),
      JSON.stringify({ step_index: 1, type: 'SYSTEM_MESSAGE', source: 'SYSTEM', created_at: ts0, content: 'All your subagents and background tasks have been stopped due to server restart.' }),
      JSON.stringify({ step_index: 2, type: 'PLANNER_RESPONSE', created_at: ts0, tool_calls: [{ name: 'run_workflow', args: { Description: 'Fresh workflow wave' } }] }),
    ].join('\n') + '\n',
    'utf8'
  );
  const resRestart = inspectTranscriptTurnState(fxRestart.transcriptPath, now);
  assert.equal(resRestart.allSubagentsStoppedByRestart, false, 'run_workflow must clear allSubagentsStoppedByRestart');
  assert.equal(resRestart.killedAllSubagents, false);

  // 2. manage_subagents(kill_all) followed by run_workflow
  const fxKillAll = makeConversationFixture('amr-w23-799-killall-');
  fs.writeFileSync(
    fxKillAll.transcriptPath,
    [
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', created_at: ts0, content: 'Reset and run workflow' }),
      JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', created_at: ts0, tool_calls: [{ name: 'manage_subagents', args: { Action: '"kill_all"' } }] }),
      JSON.stringify({ step_index: 2, type: 'PLANNER_RESPONSE', created_at: ts0, tool_calls: [{ name: 'run_workflow', args: { Description: '"Post-kill workflow"' } }] }),
    ].join('\n') + '\n',
    'utf8'
  );
  const resKillAll = inspectTranscriptTurnState(fxKillAll.transcriptPath, now);
  assert.equal(resKillAll.killedAllSubagents, false, 'run_workflow must clear killedAllSubagents');
  assert.equal(resKillAll.allSubagentsStoppedByRestart, false);

  // 3. Subsequent manage_subagents(kill_all) AFTER run_workflow still sets killedAllSubagents = true
  const fxKillAfter = makeConversationFixture('amr-w23-799-killafter-');
  fs.writeFileSync(
    fxKillAfter.transcriptPath,
    [
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', created_at: ts0, content: 'Run then stop' }),
      JSON.stringify({ step_index: 1, type: 'PLANNER_RESPONSE', created_at: ts0, tool_calls: [{ name: 'run_workflow', args: { Description: 'Wave A' } }] }),
      JSON.stringify({ step_index: 2, type: 'PLANNER_RESPONSE', created_at: ts0, tool_calls: [{ name: 'manage_subagents', args: { Action: 'kill_all' } }] }),
    ].join('\n') + '\n',
    'utf8'
  );
  const resKillAfter = inspectTranscriptTurnState(fxKillAfter.transcriptPath, now);
  assert.equal(resKillAfter.killedAllSubagents, true);
});

test('AUD-796: JSON-quoted tool_calls[].args are unwrapped for plans, skills, commands, subtitles, and subagent roles', () => {
  const now = Date.now();
  const ts0 = new Date(now - 3000).toISOString();
  const subCid = '5555eeee-6666-4777-8888-999900001111';

  const fx = makeConversationFixture('amr-w23-796-');
  fs.writeFileSync(
    fx.transcriptPath,
    [
      JSON.stringify({ step_index: 0, type: 'USER_INPUT', source: 'USER_EXPLICIT', created_at: ts0, content: 'Audit and test' }),
      JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        created_at: ts0,
        tool_calls: [
          { name: 'invoke_subagent', args: { Role: JSON.stringify('Code Reviewer') } },
          { name: 'read_file', args: { Path: JSON.stringify('C:\\Users\\dev\\.gemini\\skills\\model-router\\SKILL.md') } },
          { name: 'ram_search', args: { query: JSON.stringify('extractStepsFromPlanText') } },
          {
            name: 'exit_plan_mode',
            args: {
              plan: JSON.stringify('1. Audit parser helpers\n2. Add wave23 regression tests'),
            },
          },
          {
            name: 'run_command',
            args: {
              CommandLine: JSON.stringify('node --test tests/sample.test.mjs'),
              toolSummary: JSON.stringify('Run sample test'),
            },
          },
        ],
      }),
      JSON.stringify({
        step_index: 2,
        type: 'GENERIC',
        source: 'SYSTEM',
        status: 'DONE',
        created_at: ts0,
        content: `Subagent started conversationId="${subCid}"`,
      }),
    ].join('\n') + '\n',
    'utf8'
  );

  const info = inspectTranscriptTurnState(fx.transcriptPath, now);
  assert.equal(info.spawnedSubagentRoles[subCid], 'Code Reviewer', 'Role must be unwrapped without outer quotes');
  assert.ok(info.activeSkills.includes('model-router'), 'Quoted SKILL.md path must be detected in activeSkills');
  assert.ok(info.inspectedFiles.includes('SKILL.md'));
  assert.ok(info.searchQueries.includes('extractStepsFromPlanText'), 'Quoted ram_search query must be unwrapped');
  assert.equal(info.extractedPlanSteps.length, 2, 'JSON-quoted multiline exit_plan_mode plan must extract steps');
  assert.match(info.ranTestLabel, /sample\.test\.mjs/, 'Quoted run_command CommandLine must detect test runner');
  assert.match(info.latestToolSubtitle, /sample\.test\.mjs/);

  // Direct formatMcpToolSubtitle & extractSkillSlugFromPath checks with JSON-quoted args
  assert.equal(
    formatMcpToolSubtitle('run_command', { CommandLine: JSON.stringify('git status') }),
    'CLI: git status'
  );
  assert.equal(
    formatMcpToolSubtitle('read_file', { Path: JSON.stringify('C:\\repo\\core\\app.mjs') }),
    'Чтение app.mjs'
  );
  assert.equal(
    formatMcpToolSubtitle('ram_search', { query: JSON.stringify('parsePlan') }),
    'RAM-поиск: parsePlan'
  );
  assert.equal(
    extractSkillSlugFromPath(JSON.stringify('C:\\Users\\dev\\.gemini\\skills\\deep-stress-auditor\\SKILL.md')),
    'deep-stress-auditor'
  );

  // Plain unquoted command containing balanced internal quotes must NOT have its trailing quote stripped
  const plainQuotedCmd = formatCommandStepLabel('git commit -m "fix bug"', '', false);
  assert.equal(plainQuotedCmd.fullTitle, 'Терминал: git commit -m "fix bug"');
});
