import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';

import { makeTempDir, registerSuiteLifecycle, SUITE_CACHE_DIR } from './helpers/router-test-env.mjs';
import {
  MAX_RUNNING_PERCENT,
  UNSCOPED_CHAT_PROJECT_EN,
  UNSCOPED_CHAT_PROJECT_RU,
  advanceTaskProgressOnPreTool,
  computeChecklistProgress,
  finalizeTaskProgressOnStop,
  getTaskProgressSnapshot,
  initTaskProgressFromPrompt,
  recordTaskProgressOnPostTool,
  resetTaskProgress,
  setExplicitTaskProgress,
} from '../core/task-progress.mjs';

registerSuiteLifecycle(test);

const TASK_PROGRESS_FILE = path.join(SUITE_CACHE_DIR, 'task-progress.json');

function readRawTaskProgress() {
  return JSON.parse(fs.readFileSync(TASK_PROGRESS_FILE, 'utf8'));
}

function writeRawTaskProgress(doc) {
  fs.mkdirSync(path.dirname(TASK_PROGRESS_FILE), { recursive: true });
  fs.writeFileSync(TASK_PROGRESS_FILE, JSON.stringify(doc, null, 2), 'utf8');
}

test('AUD-646: computeChecklistProgress caps percent at MAX_RUNNING_PERCENT and never regresses backwards on 14+ step checklists', () => {
  // 20 steps: 19 completed, 1 running -> basePct = 95%, must still cap at MAX_RUNNING_PERCENT (92)
  const steps20Running = Array.from({ length: 20 }, (_, i) => ({
    index: i + 1,
    title: `Step ${i + 1}`,
    status: i < 19 ? 'completed' : 'running',
  }));
  const calc19ZeroOps = computeChecklistProgress(steps20Running, 0);
  const calc19FiveOps = computeChecklistProgress(steps20Running, 5);
  assert.ok(
    calc19ZeroOps.percent <= MAX_RUNNING_PERCENT,
    `Expected <= ${MAX_RUNNING_PERCENT} on 19/20 checklist (0 ops), got ${calc19ZeroOps.percent}`
  );
  assert.ok(
    calc19FiveOps.percent <= MAX_RUNNING_PERCENT,
    `Expected <= ${MAX_RUNNING_PERCENT} on 19/20 checklist (5 ops), got ${calc19FiveOps.percent}`
  );

  // 14 steps: 13 completed, 1 running -> basePct = 92.86% (rounds to 93), must cap at 92
  const steps14Running = Array.from({ length: 14 }, (_, i) => ({
    index: i + 1,
    title: `Step ${i + 1}`,
    status: i < 13 ? 'completed' : 'running',
  }));
  const calc13of14 = computeChecklistProgress(steps14Running, 1);
  assert.ok(
    calc13of14.percent <= MAX_RUNNING_PERCENT,
    `Expected <= ${MAX_RUNNING_PERCENT} on 13/14 checklist, got ${calc13of14.percent}`
  );

  // Completing final step must never regress percent backwards
  const steps20Done = steps20Running.map((s) => ({ ...s, status: 'completed' }));
  const calc20Done = computeChecklistProgress(steps20Done, 0);
  assert.equal(calc20Done.percent, MAX_RUNNING_PERCENT);
  assert.ok(
    calc20Done.percent >= calc19FiveOps.percent,
    `Progress regressed backwards from ${calc19FiveOps.percent}% to ${calc20Done.percent}%`
  );

  // End-to-end PreToolUse / PostToolUse check on 19/20 checklist
  resetTaskProgress();
  const tmpWs = makeTempDir('w07-aud646-ws-');
  const cid = 'aud646-checklist-cap';
  initTaskProgressFromPrompt({
    conversationId: cid,
    workspaceRoot: tmpWs,
    userPrompt: 'Execute 20-step checklist',
    brainDirs: [],
  });
  const snapChecklist = advanceTaskProgressOnPreTool({
    conversationId: cid,
    workspaceRoot: tmpWs,
    toolName: 'update_steps',
    checklistSteps: steps20Running.map((s) => ({
      title: s.title,
      status: s.status === 'completed' ? 'done' : 'in_progress',
    })),
    brainDirs: [],
  });
  assert.ok(snapChecklist.percent <= MAX_RUNNING_PERCENT);

  const snapPre = advanceTaskProgressOnPreTool({
    conversationId: cid,
    workspaceRoot: tmpWs,
    toolName: 'read_file',
    filePath: path.join(tmpWs, 'index.mjs'),
    brainDirs: [],
  });
  assert.ok(
    snapPre.percent <= MAX_RUNNING_PERCENT,
    `PreToolUse follow-up exceeded MAX_RUNNING_PERCENT: ${snapPre.percent}`
  );

  const snapPost = recordTaskProgressOnPostTool({
    conversationId: cid,
    workspaceRoot: tmpWs,
    toolName: 'edit_file',
    filePath: path.join(tmpWs, 'index.mjs'),
    verifyOk: true,
    brainDirs: [],
  });
  assert.ok(
    snapPost.percent <= MAX_RUNNING_PERCENT,
    `PostToolUse exceeded MAX_RUNNING_PERCENT: ${snapPost.percent}`
  );
});

test('AUD-650: buildPublicChatView emits startedAt so multi-project ordering stays stable across tool updates', () => {
  resetTaskProgress();
  const now = Date.now();
  const wsAlpha = makeTempDir('w07-alpha-');
  const wsBeta = makeTempDir('w07-beta-');
  const projAlpha = path.basename(wsAlpha);
  const projBeta = path.basename(wsBeta);

  const alphaStarted = now - 120_000;
  const betaStarted = now - 60_000;

  writeRawTaskProgress({
    version: '4.12.8',
    chats: {
      'cid-alpha': {
        conversationId: 'cid-alpha',
        chatNumber: 1,
        projectName: projAlpha,
        workspaceRoot: wsAlpha,
        status: 'running',
        currentStep: 1,
        totalSteps: 3,
        percent: 30,
        steps: [{ index: 1, title: 'A1', status: 'running' }],
        startedAt: alphaStarted,
        updatedAt: now - 5_000,
      },
      'cid-beta': {
        conversationId: 'cid-beta',
        chatNumber: 1,
        projectName: projBeta,
        workspaceRoot: wsBeta,
        status: 'running',
        currentStep: 1,
        totalSteps: 3,
        percent: 40,
        steps: [{ index: 1, title: 'B1', status: 'running' }],
        startedAt: betaStarted,
        updatedAt: now - 20_000,
      },
    },
    chatRegistry: {},
  });

  // alpha started earlier (alphaStarted < betaStarted), even though alpha has a newer updatedAt than beta!
  const snap1 = getTaskProgressSnapshot({ brainDirs: [], now });
  assert.equal(snap1.activeChats.length, 2);
  assert.equal(snap1.activeChats[0].startedAt, alphaStarted, 'public chat view must expose startedAt');
  assert.equal(snap1.activeChats[1].startedAt, betaStarted, 'public chat view must expose startedAt');
  assert.equal(
    snap1.activeChats[0].projectName,
    projAlpha,
    `Expected earlier-started project ${projAlpha} first, got ${snap1.activeChats.map((c) => c.projectName).join(', ')}`
  );
  assert.equal(snap1.activeChats[1].projectName, projBeta);

  // Now update beta's updatedAt to be older/newer — order by startedAt must remain identical
  const raw = readRawTaskProgress();
  raw.chats['cid-beta'].updatedAt = now - 1_000;
  raw.chats['cid-alpha'].updatedAt = now - 500;
  writeRawTaskProgress(raw);

  const snap2 = getTaskProgressSnapshot({ brainDirs: [], now });
  assert.deepEqual(
    snap2.activeChats.map((c) => c.projectName),
    [projAlpha, projBeta],
    'Multi-project order must stay stable by earliest startedAt despite updatedAt changes'
  );
});

test('AUD-655: hydrateStateWithPrimary primary-chat comparator obeys strict weak ordering across all input permutations', () => {
  const now = Date.now();
  const wsP1 = makeTempDir('w07-p1-');
  const wsP2 = makeTempDir('w07-p2-');
  const projP1 = path.basename(wsP1);
  const projP2 = path.basename(wsP2);

  // Classic non-transitive cycle under buggy comparator:
  // A(P1, #1, updatedAt=100) < B(P1, #2, updatedAt=300) < C(P2, #1, updatedAt=200) < A
  const chatA = {
    conversationId: 'cid-a',
    chatNumber: 1,
    projectName: projP1,
    workspaceRoot: wsP1,
    status: 'running',
    currentStep: 1,
    totalSteps: 3,
    percent: 20,
    steps: [{ index: 1, title: 'A', status: 'running' }],
    startedAt: now - 50_000,
    updatedAt: now - 30_000,
  };
  const chatB = {
    conversationId: 'cid-b',
    chatNumber: 2,
    projectName: projP1,
    workspaceRoot: wsP1,
    status: 'running',
    currentStep: 1,
    totalSteps: 3,
    percent: 40,
    steps: [{ index: 1, title: 'B', status: 'running' }],
    startedAt: now - 40_000,
    updatedAt: now - 10_000,
  };
  const chatC = {
    conversationId: 'cid-c',
    chatNumber: 1,
    projectName: projP2,
    workspaceRoot: wsP2,
    status: 'running',
    currentStep: 1,
    totalSteps: 3,
    percent: 30,
    steps: [{ index: 1, title: 'C', status: 'running' }],
    startedAt: now - 45_000,
    updatedAt: now - 20_000,
  };

  const permutations = [
    [chatA, chatB, chatC],
    [chatA, chatC, chatB],
    [chatB, chatA, chatC],
    [chatB, chatC, chatA],
    [chatC, chatA, chatB],
    [chatC, chatB, chatA],
  ];

  const primaryIds = new Set();
  for (const perm of permutations) {
    resetTaskProgress();
    const chatsObj = {};
    for (const c of perm) chatsObj[c.conversationId] = { ...c };
    writeRawTaskProgress({
      version: '4.12.8',
      chats: chatsObj,
      chatRegistry: {},
    });
    const snap = getTaskProgressSnapshot({ brainDirs: [], now });
    primaryIds.add(snap.activeConversationId);
  }

  assert.equal(
    primaryIds.size,
    1,
    `Primary chat selection depended on input order (strict weak ordering violated): ${Array.from(primaryIds).join(', ')}`
  );
  // Project P1 has the freshest running update (B at now-10_000 > C at now-20_000), and within P1 chat #1 (cid-a) is primary
  assert.equal(Array.from(primaryIds)[0], 'cid-a');
});

test('AUD-652: initTaskProgressFromPrompt filters brain/temp/plugin workspaceRoot before fallback chain', () => {
  resetTaskProgress();
  const tmpWs = makeTempDir('w07-aud652-real-');
  const expectedProj = path.basename(tmpWs);
  const cid = 'aud652-fallback-ws';

  // First establish a valid scoped chat
  initTaskProgressFromPrompt({
    conversationId: cid,
    workspaceRoot: tmpWs,
    userPrompt: 'Inspect router logic',
    brainDirs: [],
  });

  const poisonedPaths = [
    'C:/Users/Test/.gemini/antigravity/brain/11111111-2222-3333-4444-555555555555',
    'C:/Users/Test/.gemini/antigravity/brain/11111111-2222-3333-4444-555555555555/.system_generated/steps/1',
    'C:/Users/Test/.gemini/config/plugins/antigravity-model-router',
  ];

  for (const badWs of poisonedPaths) {
    const snap = initTaskProgressFromPrompt({
      conversationId: cid,
      workspaceRoot: badWs,
      userPrompt: 'Follow-up turn with poisoned workspaceRoot',
      brainDirs: [],
    });
    const card = snap.activeChats.find((c) => c.conversationId === cid);
    assert.ok(card, `Chat card missing after init with ${badWs}`);
    assert.equal(
      card.workspaceRoot,
      tmpWs,
      `Brain/temp path "${badWs}" shadowed valid existingChat.workspaceRoot`
    );
    assert.equal(card.projectName, expectedProj);
    assert.notEqual(card.isUnscopedChat, true, `Chat falsely demoted to unscoped on "${badWs}"`);
  }
});

test('AUD-654: waiting_user snapshot and prompt resume preserve authoritative update_steps checklists', () => {
  resetTaskProgress();
  const tmpWs = makeTempDir('w07-aud654-ws-');
  const tmpBrain = makeTempDir('w07-aud654-brain-');
  const cid = 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee';
  const convDir = path.join(tmpBrain, cid, '.system_generated', 'logs');
  fs.mkdirSync(convDir, { recursive: true });
  const transcriptPath = path.join(convDir, 'transcript.jsonl');

  const now = Date.now();
  // Write initial user prompt in real Antigravity transcript format
  fs.writeFileSync(
    transcriptPath,
    `${JSON.stringify({
      step_index: 0,
      type: 'USER_INPUT',
      source: 'USER_EXPLICIT',
      created_at: new Date(now - 5000).toISOString(),
      content: 'Refactor auth flow',
    })}\n`,
    'utf8'
  );

  initTaskProgressFromPrompt({
    conversationId: cid,
    workspaceRoot: tmpWs,
    transcriptPath,
    userPrompt: 'Refactor auth flow',
    brainDirs: [tmpBrain],
  });

  // Authoritative update_steps checklist: step 1 running, steps 2-3 pending
  advanceTaskProgressOnPreTool({
    conversationId: cid,
    workspaceRoot: tmpWs,
    transcriptPath,
    toolName: 'update_steps',
    checklistSteps: [
      { title: 'Audit auth tokens', status: 'in_progress' },
      { title: 'Patch refresh guard', status: 'pending' },
      { title: 'Run auth tests', status: 'pending' },
    ],
    brainDirs: [tmpBrain],
  });

  const beforeWaitRaw = readRawTaskProgress().chats[cid];
  assert.equal(beforeWaitRaw.checklistStepsApplied, true);
  assert.equal(beforeWaitRaw.steps.length, 3);
  const expectedWaitCalc = computeChecklistProgress(beforeWaitRaw.steps, beforeWaitRaw.checklistStepOps || 0);

  // Append an unanswered ask_question tool call to transcript so getTaskProgressSnapshot enters waiting_user
  fs.appendFileSync(
    transcriptPath,
    `${JSON.stringify({
      step_index: 1,
      type: 'PLANNER_RESPONSE',
      source: 'MODEL',
      status: 'DONE',
      created_at: new Date(now - 1000).toISOString(),
      tool_calls: [
        {
          id: 'tc-ask-1',
          name: 'ask_question',
          args: {
            questions: [{ question: 'Proceed with token rotation?', options: ['Yes', 'No'] }],
          },
        },
      ],
    })}\n`,
    'utf8'
  );

  const waitSnap = getTaskProgressSnapshot({
    workspaceRoot: tmpWs,
    brainDirs: [tmpBrain],
    now: now + 500,
  });
  const waitCard = waitSnap.activeChats.find((c) => c.conversationId === cid);
  assert.ok(waitCard);
  assert.equal(waitCard.status, 'waiting_user');
  assert.equal(waitCard.totalSteps, 3, 'waiting_user must not append synthetic steps to update_steps checklist');
  assert.equal(waitCard.steps.length, 3);
  assert.equal(waitCard.currentStep, 1);
  assert.equal(
    waitCard.percent,
    expectedWaitCalc.percent,
    `waiting_user overwrote checklist percent (${expectedWaitCalc.percent}%) with ${waitCard.percent}%`
  );
  assert.deepEqual(
    waitCard.steps.map((s) => s.status),
    ['running', 'pending', 'pending'],
    'waiting_user must preserve authoritative checklist step statuses'
  );
  assert.notEqual(waitCard.steps[0].kind, 'question', 'waiting_user must not mutate checklist step kind');

  // Now user replies -> initTaskProgressFromPrompt resumes waiting_user
  const resumedSnap = initTaskProgressFromPrompt({
    conversationId: cid,
    workspaceRoot: tmpWs,
    transcriptPath,
    userPrompt: 'Yes, proceed',
    resumeIfWaiting: true,
    brainDirs: [tmpBrain],
  });
  const resumedCard = resumedSnap.activeChats.find((c) => c.conversationId === cid);
  assert.ok(resumedCard);
  assert.equal(resumedCard.status, 'running');
  assert.equal(resumedCard.totalSteps, 3, 'prompt resume must not append synthetic steps to update_steps checklist');
  assert.equal(resumedCard.steps.length, 3);
  assert.equal(
    resumedCard.currentStep,
    1,
    `prompt resume falsely advanced checklist currentStep to ${resumedCard.currentStep}`
  );
  assert.deepEqual(
    resumedCard.steps.map((s) => s.status),
    ['running', 'pending', 'pending'],
    'prompt resume falsely marked unfinished checklist step 1 as completed'
  );
  assert.equal(resumedCard.percent, expectedWaitCalc.percent);
});

test('AUD-653: acquiring a real workspaceRoot clears stale isUnscopedChat and projectNameEn across Stop, explicit set, and dedupe', () => {
  const tmpWs = makeTempDir('w07-aud653-scoped-');
  const tmpBrain = makeTempDir('w07-aud653-brain-');
  const expectedProj = path.basename(tmpWs);

  const seedUnscoped = (cid, extra = {}) => {
    resetTaskProgress();
    const now = Date.now();
    writeRawTaskProgress({
      version: '4.12.8',
      chats: {
        [cid]: {
          conversationId: cid,
          chatNumber: 1,
          projectName: UNSCOPED_CHAT_PROJECT_RU,
          projectNameEn: UNSCOPED_CHAT_PROJECT_EN,
          isUnscopedChat: true,
          workspaceRoot: '',
          status: 'running',
          currentStep: 1,
          totalSteps: 3,
          percent: 30,
          steps: [{ index: 1, title: 'Init', status: 'running' }],
          startedAt: now - 5000,
          updatedAt: now - 1000,
          ...extra,
        },
      },
      chatRegistry: {},
    });
  };

  // (a1) finalizeTaskProgressOnStop normal completion
  seedUnscoped('aud653-stop-normal');
  const snapStop = finalizeTaskProgressOnStop({
    conversationId: 'aud653-stop-normal',
    workspaceRoot: tmpWs,
    terminationReason: 'END_TURN',
    brainDirs: [],
  });
  const rawStop = readRawTaskProgress().chats['aud653-stop-normal'];
  assert.equal(rawStop.isUnscopedChat, undefined, 'normal Stop must delete stale isUnscopedChat');
  assert.equal(rawStop.projectName, expectedProj);
  assert.equal(rawStop.projectNameEn, expectedProj);
  assert.equal(snapStop.workspaceRoot, tmpWs, 'hydrateStateWithPrimary must not wipe workspaceRoot');

  // (a2) finalizeTaskProgressOnStop terminal handoff
  seedUnscoped('aud653-stop-handoff');
  const snapHandoff = finalizeTaskProgressOnStop({
    conversationId: 'aud653-stop-handoff',
    workspaceRoot: tmpWs,
    terminationReason: 'TERMINAL_STEP_TYPE',
    fullyIdle: false,
    brainDirs: [],
  });
  const rawHandoff = readRawTaskProgress().chats['aud653-stop-handoff'];
  assert.equal(rawHandoff.isUnscopedChat, undefined, 'terminal handoff Stop must delete stale isUnscopedChat');
  assert.equal(rawHandoff.projectNameEn, expectedProj);
  assert.equal(snapHandoff.workspaceRoot, tmpWs);

  // (a3) finalizeTaskProgressOnStop canceled
  seedUnscoped('aud653-stop-cancel');
  finalizeTaskProgressOnStop({
    conversationId: 'aud653-stop-cancel',
    workspaceRoot: tmpWs,
    terminationReason: 'USER_CANCELED',
    brainDirs: [],
  });
  const rawCancel = readRawTaskProgress().chats['aud653-stop-cancel'];
  assert.equal(rawCancel.isUnscopedChat, undefined, 'canceled Stop must delete stale isUnscopedChat');
  assert.equal(rawCancel.projectNameEn, expectedProj);

  // (a4) finalizeTaskProgressOnStop hasBgRunning
  const bgCid = '12121212-3434-4555-8666-787878787878';
  const bgDir = path.join(tmpBrain, bgCid, '.system_generated', 'logs');
  fs.mkdirSync(bgDir, { recursive: true });
  const bgTranscript = path.join(bgDir, 'transcript.jsonl');
  fs.writeFileSync(
    bgTranscript,
    [
      JSON.stringify({
        step_index: 0,
        type: 'USER_INPUT',
        source: 'USER_EXPLICIT',
        created_at: new Date(Date.now() - 3000).toISOString(),
        content: 'Run long build',
      }),
      JSON.stringify({
        step_index: 1,
        type: 'PLANNER_RESPONSE',
        source: 'MODEL',
        created_at: new Date(Date.now() - 2000).toISOString(),
        tool_calls: [{ name: 'run_command', args: { CommandLine: 'npm run build' } }],
      }),
      JSON.stringify({
        step_index: 2,
        type: 'GENERIC',
        status: 'RUNNING',
        created_at: new Date(Date.now() - 1500).toISOString(),
        content: 'Tool is running as a background task with task id: bg-task-1\nTask Description: npm run build',
      }),
    ].join('\n') + '\n',
    'utf8'
  );
  seedUnscoped(bgCid, { transcriptPath: bgTranscript });
  const snapBg = finalizeTaskProgressOnStop({
    conversationId: bgCid,
    workspaceRoot: tmpWs,
    transcriptPath: bgTranscript,
    terminationReason: 'END_TURN',
    brainDirs: [tmpBrain],
  });
  const rawBg = readRawTaskProgress().chats[bgCid];
  assert.equal(rawBg.isUnscopedChat, undefined, 'hasBgRunning Stop must delete stale isUnscopedChat');
  assert.equal(rawBg.projectNameEn, expectedProj);
  assert.equal(snapBg.workspaceRoot, tmpWs);

  // (b) setExplicitTaskProgress with real workspaceRoot
  seedUnscoped('aud653-explicit');
  const snapExplicit = setExplicitTaskProgress({
    conversationId: 'aud653-explicit',
    workspaceRoot: tmpWs,
    currentStep: 2,
    totalSteps: 3,
    percent: 60,
    stepTitle: 'Editing',
    status: 'running',
  });
  const rawExplicit = readRawTaskProgress().chats['aud653-explicit'];
  assert.equal(rawExplicit.isUnscopedChat, undefined, 'setExplicitTaskProgress must delete stale isUnscopedChat');
  assert.equal(rawExplicit.projectName, expectedProj);
  assert.equal(rawExplicit.projectNameEn, expectedProj);
  assert.equal(snapExplicit.workspaceRoot, tmpWs);
  assert.equal(snapExplicit.activeProjects[0]?.projectNameEn, expectedProj);

  // (c) dedupeAndNormalizeChatsMap healing stale projectNameEn='No project' on scoped chat
  resetTaskProgress();
  const now = Date.now();
  writeRawTaskProgress({
    version: '4.12.8',
    chats: {
      'aud653-dedupe': {
        conversationId: 'aud653-dedupe',
        chatNumber: 1,
        projectName: UNSCOPED_CHAT_PROJECT_RU,
        projectNameEn: UNSCOPED_CHAT_PROJECT_EN,
        isUnscopedChat: true,
        workspaceRoot: tmpWs,
        status: 'running',
        currentStep: 1,
        totalSteps: 3,
        percent: 30,
        steps: [{ index: 1, title: 'Work', status: 'running' }],
        startedAt: now - 5000,
        updatedAt: now - 1000,
      },
    },
    chatRegistry: {},
  });
  const snapDedupe = getTaskProgressSnapshot({ workspaceRoot: tmpWs, brainDirs: [], now });
  const cardDedupe = snapDedupe.activeChats.find((c) => c.conversationId === 'aud653-dedupe');
  assert.ok(cardDedupe);
  assert.notEqual(cardDedupe.isUnscopedChat, true);
  assert.equal(cardDedupe.projectName, expectedProj);
  assert.equal(cardDedupe.projectNameEn, expectedProj, 'dedupe must not retain stale "No project" when scoped');
  assert.equal(snapDedupe.activeProjects[0]?.projectNameEn, expectedProj);
});

test('AUD-651: finalizeTaskProgressOnStop does not reuse stale completedAt from earlier turns and preserves completion hold', () => {
  resetTaskProgress();
  const tmpWs = makeTempDir('w07-aud651-ws-');
  const cid = 'aud651-completed-at';
  const now = Date.now();
  const oldCompletedAt = now - 60_000;

  // Path 1: Chat completed at T1, then expires to idle -> completedAt must be reset to 0
  writeRawTaskProgress({
    version: '4.12.8',
    chats: {
      [cid]: {
        conversationId: cid,
        chatNumber: 1,
        projectName: path.basename(tmpWs),
        workspaceRoot: tmpWs,
        status: 'completed',
        currentStep: 3,
        totalSteps: 3,
        percent: 100,
        steps: [{ index: 1, title: 'Done', status: 'completed' }],
        completedAt: oldCompletedAt,
        startedAt: oldCompletedAt - 5000,
        updatedAt: oldCompletedAt,
      },
    },
    chatRegistry: {},
  });

  const expiredSnap = getTaskProgressSnapshot({
    workspaceRoot: tmpWs,
    completedHoldMs: 5000,
    brainDirs: [],
    now,
  });
  assert.equal(expiredSnap.status, 'idle');
  assert.equal(
    readRawTaskProgress().chats[cid].completedAt,
    0,
    'Expiring completed chat to idle must reset completedAt to 0'
  );

  // Path 2: Chat resumes via PostToolUse while stale completedAt exists on disk -> must clear completedAt and honor hold on Stop
  const raw2 = readRawTaskProgress();
  raw2.chats[cid].status = 'running';
  raw2.chats[cid].completedAt = oldCompletedAt;
  raw2.chats[cid].updatedAt = now - 1000;
  writeRawTaskProgress(raw2);

  recordTaskProgressOnPostTool({
    conversationId: cid,
    workspaceRoot: tmpWs,
    toolName: 'edit_file',
    filePath: path.join(tmpWs, 'app.mjs'),
    verifyOk: true,
    brainDirs: [],
  });
  assert.equal(
    readRawTaskProgress().chats[cid].completedAt,
    0,
    'recordTaskProgressOnPostTool transitioning to running must reset completedAt to 0'
  );

  // Path 3: Even if a running chat still carries a stale completedAt on disk when Stop fires, Stop must stamp fresh `now`
  const raw3 = readRawTaskProgress();
  raw3.chats[cid].status = 'running';
  raw3.chats[cid].completedAt = oldCompletedAt;
  raw3.chats[cid].updatedAt = now - 500;
  writeRawTaskProgress(raw3);

  const stopBeforeMs = Date.now();
  finalizeTaskProgressOnStop({
    conversationId: cid,
    workspaceRoot: tmpWs,
    terminationReason: 'END_TURN',
    brainDirs: [],
  });
  const afterStopRaw = readRawTaskProgress().chats[cid];
  assert.ok(
    afterStopRaw.completedAt >= stopBeforeMs,
    `finalizeTaskProgressOnStop reused stale completedAt (${afterStopRaw.completedAt} < ${stopBeforeMs})`
  );

  // Immediate snapshot read within completion hold window MUST stay 'completed', not expire to 'idle'
  const holdSnap = getTaskProgressSnapshot({
    workspaceRoot: tmpWs,
    completedHoldMs: 5000,
    brainDirs: [],
    now: afterStopRaw.completedAt + 200,
  });
  assert.equal(holdSnap.status, 'completed', 'Freshly completed turn must honor completion hold window');

  // Path 4: Terminal handoff transitioning out of completed must also reset completedAt to 0
  finalizeTaskProgressOnStop({
    conversationId: cid,
    workspaceRoot: tmpWs,
    terminationReason: 'TERMINAL_STEP_TYPE',
    fullyIdle: false,
    brainDirs: [],
  });
  assert.equal(
    readRawTaskProgress().chats[cid].completedAt,
    0,
    'isTerminalHandoff transitioning out of completed must reset completedAt to 0'
  );
});
