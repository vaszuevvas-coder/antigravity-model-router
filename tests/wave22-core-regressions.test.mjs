import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { spawn } from 'node:child_process';
import { makeTempDir, registerSuiteLifecycle } from './helpers/router-test-env.mjs';
import {
  consumeTaskExecutionHint,
  extractFaultFrame,
  formatBlackboardForSubagent,
  getEditedFilesForConversation,
  getTaskCrystallizationSignals,
  recordTaskStep,
  resetExecutionTracker,
  updateTaskBlackboard,
} from '../core/execution-tracker.mjs';
import { applyHealthDoctorFix } from '../core/health-doctor.mjs';

registerSuiteLifecycle(test);

function runNodeChild(script, args = []) {
  const child = spawn(process.execPath, ['--input-type=module', '-e', script, ...args], {
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => { stdout += chunk.toString('utf8'); });
  child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8'); });
  const done = new Promise((resolveDone) => {
    child.on('close', (code) => resolveDone({ code, stdout, stderr }));
  });
  return { child, done };
}

test('AUD-780 (guarded verification): extractFaultFrame blocks credentials.json, .tfstate, .git-credentials, id_ecdsa, and .agentignore files', () => {
  const ws = makeTempDir('amr-w22-780-');
  fs.writeFileSync(path.join(ws, '.agentignore'), 'private-data.json\nsecret-dir/**\n', 'utf8');
  fs.mkdirSync(path.join(ws, 'secret-dir'), { recursive: true });

  const blocked = [
    path.join(ws, 'credentials.json'),
    path.join(ws, 'terraform.tfstate'),
    path.join(ws, '.git-credentials'),
    path.join(ws, 'id_ecdsa'),
    path.join(ws, 'vault.kdbx'),
    path.join(ws, 'private-data.json'),
    path.join(ws, 'secret-dir', 'config.mjs'),
  ];
  for (const file of blocked) {
    fs.writeFileSync(file, '{"client_secret":"super_secret_value_780"}\n', 'utf8');
    assert.equal(
      extractFaultFrame(`File "${file}", line 1`, ws),
      '',
      `Expected security-guard to block ${path.basename(file)}`
    );
  }
});

test('AUD-781: extractFaultFrame redacts multi-line PEM private keys spanning outside the ±5 line fault window', () => {
  const ws = makeTempDir('amr-w22-781-');
  const fixturePath = path.join(ws, 'fixture-key.mjs');

  const keyBodyLines = Array.from(
    { length: 28 },
    (_, i) => `MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjAgEAAoIBAQC${String(i).padStart(2, '0')}SECRETKEYBODY`
  );
  const pemBeginRsa = ['-----BEGIN ', 'RSA PRIVATE KEY-----'].join('');
  const pemEndRsa = ['-----END ', 'RSA PRIVATE KEY-----'].join('');
  const pemBeginPriv = ['-----BEGIN ', 'PRIVATE KEY-----'].join('');
  const pemEndPriv = ['-----END ', 'PRIVATE KEY-----'].join('');
  const fileLines = [
    'export const meta = "before";',
    'export const pem = `',
    pemBeginRsa,
    ...keyBodyLines,
    pemEndRsa,
    '`;',
    'export function afterKey() {',
    '  throw new Error("after_key_marker");',
    '}',
  ];
  fs.writeFileSync(fixturePath, fileLines.join('\n') + '\n', 'utf8');

  // 1. Fault in the middle of the 30-line PEM block (neither BEGIN nor END inside ±5 window)
  const midLine = 17;
  const midFrame = extractFaultFrame(`SyntaxError: bad token\n    at (${fixturePath}:${midLine}:1)`, ws);
  assert.ok(midFrame.includes('fixture-key.mjs'), 'Expected fault frame header');
  assert.ok(midFrame.includes('[REDACTED_SECRET]'), 'Expected PEM body lines to be redacted');
  assert.ok(!midFrame.includes('SECRETKEYBODY'), `Raw base64 PEM body leaked into mid-block frame:\n${midFrame}`);
  assert.ok(!midFrame.includes('MIIEvQIBADAN'), `Raw base64 PEM header leaked into mid-block frame:\n${midFrame}`);

  // 2. Fault near BEGIN (BEGIN inside ±5 window, END outside ±5 window)
  const nearBeginFrame = extractFaultFrame(`SyntaxError: bad token\n    at (${fixturePath}:5:1)`, ws);
  assert.ok(nearBeginFrame.includes('[REDACTED_SECRET]'));
  assert.ok(!nearBeginFrame.includes('SECRETKEYBODY'), `Raw base64 PEM body leaked near BEGIN:\n${nearBeginFrame}`);

  // 3. Fault near END (END inside ±5 window, BEGIN outside ±5 window)
  const nearEndFrame = extractFaultFrame(`SyntaxError: bad token\n    at (${fixturePath}:30:1)`, ws);
  assert.ok(nearEndFrame.includes('[REDACTED_SECRET]'));
  assert.ok(!nearEndFrame.includes('SECRETKEYBODY'), `Raw base64 PEM body leaked near END:\n${nearEndFrame}`);

  // 4. Fault after the PEM block preserves normal code & accurate line numbers
  const afterLine = fileLines.length - 1;
  const afterFrame = extractFaultFrame(`Error: after_key_marker\n    at afterKey (${fixturePath}:${afterLine}:3)`, ws);
  assert.ok(afterFrame.includes(`>L${afterLine}:`), `Expected exact line marker >L${afterLine} in:\n${afterFrame}`);
  assert.ok(afterFrame.includes('after_key_marker'), 'Normal code after PEM block must remain visible');
  assert.ok(!afterFrame.includes('SECRETKEYBODY'), 'No PEM body may leak into adjacent frame');

  // 5. Unclosed/truncated PEM block still redacts base64 body lines without redacting unrelated normal code
  const truncatedPath = path.join(ws, 'truncated-pem.mjs');
  fs.writeFileSync(
    truncatedPath,
    [
      `const header = "${pemBeginPriv}";`,
      'MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjTRUNCATEDSECRET',
      'MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjTRUNCATEDBODY02',
      'const safeCode = "normal_code_visible";',
      'throw new Error("after_truncated");',
    ].join('\n') + '\n',
    'utf8'
  );
  const truncFrame = extractFaultFrame(`Error: boom\n    at (${truncatedPath}:2:1)`, ws);
  assert.ok(!truncFrame.includes('TRUNCATEDSECRET'), `Unclosed PEM body leaked:\n${truncFrame}`);
  assert.ok(!truncFrame.includes('TRUNCATEDBODY02'), `Unclosed PEM body line 2 leaked:\n${truncFrame}`);
  assert.ok(truncFrame.includes('normal_code_visible'), 'Normal JS code after unclosed PEM must stay visible');

  // 6. Linear O(N) performance on 50KB whitespace-padded line after unclosed PEM + no over-redaction on END+BEGIN on lastEndIdx
  const edgePath = path.join(ws, 'pem-edge-redos.mjs');
  const wsPadLine = ' '.repeat(50000) + '!';
  fs.writeFileSync(
    edgePath,
    [
      `const k1 = \`${pemBeginPriv}`,
      'MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjFIRSTKEYBODY',
      `${pemEndPriv} ${pemBeginPriv}`,
      'MIIEvQIBADANBgkqhkiG9w0BAQEFAASCBKcwggSjSECONDKEYBODY',
      wsPadLine,
      'export const stillVisible = "post_end_begin_marker";',
      'throw new Error("post_end_begin_marker");',
    ].join('\n') + '\n',
    'utf8'
  );
  const t0 = Date.now();
  const edgeFrame = extractFaultFrame(`Error: post_end_begin_marker\n    at (${edgePath}:7:1)`, ws);
  const elapsedMs = Date.now() - t0;
  assert.ok(elapsedMs < 300, `PEM redaction must stay linear without ReDoS (took ${elapsedMs}ms)`);
  assert.ok(!edgeFrame.includes('FIRSTKEYBODY'), 'First PEM body must be redacted');
  assert.ok(!edgeFrame.includes('SECONDKEYBODY'), 'Unclosed second PEM body must be redacted');
  assert.ok(edgeFrame.includes('post_end_begin_marker'), 'Normal code after END+unclosed-BEGIN on lastEndIdx must remain visible');
});

test('AUD-782: updateTaskBlackboard and formatBlackboardForSubagent redact secrets and collapse raw newlines', () => {
  resetExecutionTracker();
  const ws = makeTempDir('amr-w22-782-');
  const trackerFile = path.join(process.env.TUNNEL_CACHE_DIR, 'execution-tracker.json');

  const fakeGh = 'ghp_' + 'A1b2C3d4E5f6G7h8I9j0K1l2';
  const fakeBearer = 'Bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abc123def456ghi789';
  const fakeDbUri = 'postgres://admin:SuperSecretPass99@db.internal:5432/prod';
  const fakeSk = 'sk-proj-' + 'AbCdEfGhIjKlMnOpQrStUvWxYz1234';

  const updated = updateTaskBlackboard({
    workspaceRoot: ws,
    conversationId: 'cid-782',
    goal: `Debug 401 with ${fakeBearer}\n- Injected bullet using ${fakeDbUri}`,
    activeContracts: [`authToken(${fakeGh})\nmultilineContract`],
    invariants: [`never leak ${fakeSk}\nsecond line invariant`],
  });

  // 1. Persisted state in execution-tracker.json must be redacted and single-line
  const persistedRaw = fs.readFileSync(trackerFile, 'utf8');
  assert.ok(!persistedRaw.includes(fakeGh), 'GitHub PAT must not be persisted to execution-tracker.json');
  assert.ok(!persistedRaw.includes('eyJhbGciOiJIUzI1NiIs'), 'Bearer JWT must not be persisted to execution-tracker.json');
  assert.ok(!persistedRaw.includes('SuperSecretPass99'), 'DB password must not be persisted to execution-tracker.json');
  assert.ok(!persistedRaw.includes(fakeSk), 'API key must not be persisted to execution-tracker.json');

  assert.ok(!updated.goal.includes('\n') && !updated.goal.includes('\r'), 'Goal must collapse raw newlines');
  assert.ok(updated.goal.includes('[REDACTED_SECRET]'), 'Goal must carry redaction marker');
  assert.ok(updated.activeContracts.every((c) => !c.includes('\n') && !c.includes('\r')), 'Contracts must collapse raw newlines');
  assert.ok(updated.invariants.every((inv) => !inv.includes('\n') && !inv.includes('\r')), 'Invariants must collapse raw newlines');

  // 2. Formatted blackboard must remain single-line per bullet and redacted
  const formatted = formatBlackboardForSubagent({ workspaceRoot: ws, conversationId: 'cid-782' });
  assert.ok(formatted.includes('- Goal: '), 'Expected Goal bullet');
  assert.ok(!formatted.includes('\n- Injected bullet'), 'Newline in goal must not break out into a new markdown bullet');
  assert.ok(!formatted.includes('SuperSecretPass99'));
  assert.ok(!formatted.includes(fakeGh));
  assert.ok(!formatted.includes(fakeSk));

  // 3. Defense-in-depth: pre-existing unredacted legacy entries on disk are still redacted on format
  const rawDoc = JSON.parse(persistedRaw);
  rawDoc.tasks['cid-782'].goal = `Legacy prompt\n- Fake bullet with ${fakeGh}`;
  rawDoc.tasks['cid-782'].invariants = [`Legacy db ${fakeDbUri}\nnewline`];
  fs.writeFileSync(trackerFile, JSON.stringify(rawDoc), 'utf8');

  const legacyFormatted = formatBlackboardForSubagent({ workspaceRoot: ws, conversationId: 'cid-782' });
  assert.ok(!legacyFormatted.includes(fakeGh), 'formatBlackboardForSubagent must redact legacy goal secrets');
  assert.ok(!legacyFormatted.includes('SuperSecretPass99'), 'formatBlackboardForSubagent must redact legacy invariant secrets');
  assert.ok(!legacyFormatted.includes('\n- Fake bullet'), 'formatBlackboardForSubagent must collapse legacy newlines');
});

test('AUD-783: fileless run_command failure sets barrierActive and prevents premature overcameBarrier=true and crysSignaled consumption', () => {
  resetExecutionTracker();
  const ws = makeTempDir('amr-w22-783-');
  const cid = 'cid-783-fileless';

  // Edit 2 syntax-valid files
  recordTaskStep({ workspaceRoot: ws, conversationId: cid, filePath: path.join(ws, 'a.mjs'), verifyOk: true });
  recordTaskStep({ workspaceRoot: ws, conversationId: cid, filePath: path.join(ws, 'b.mjs'), verifyOk: true });

  // Fileless run_command test failure (no filePath)
  recordTaskStep({
    workspaceRoot: ws,
    conversationId: cid,
    verifyOk: false,
    errorText: 'AssertionError: expected 1 to equal 2',
  });

  // Immediate PreInvocation check MUST NOT report overcameBarrier=true or consume crysSignaled
  const duringFailure = getTaskCrystallizationSignals({ workspaceRoot: ws, conversationId: cid, consume: true });
  assert.equal(duringFailure.overcameBarrier, false, 'Failing run_command must NOT trigger overcameBarrier=true');

  // After fixing a.mjs cleanly, barrierActive clears and overcameBarrier fires ONCE
  recordTaskStep({ workspaceRoot: ws, conversationId: cid, filePath: path.join(ws, 'a.mjs'), verifyOk: true });
  const afterFix = getTaskCrystallizationSignals({ workspaceRoot: ws, conversationId: cid, consume: true });
  assert.equal(afterFix.overcameBarrier, true, 'Real recovery after barrier must trigger overcameBarrier=true');
  assert.equal(afterFix.verifiedFilesCount, 2);

  // Consumed signal does not re-fire
  const afterConsume = getTaskCrystallizationSignals({ workspaceRoot: ws, conversationId: cid, consume: true });
  assert.equal(afterConsume.overcameBarrier, false);

  // Also test filePath passed with verifyOk:true + non-empty errorText
  const cid2 = 'cid-783-errtext';
  recordTaskStep({ workspaceRoot: ws, conversationId: cid2, filePath: path.join(ws, 'c.mjs'), verifyOk: true });
  recordTaskStep({
    workspaceRoot: ws,
    conversationId: cid2,
    filePath: path.join(ws, 'd.mjs'),
    verifyOk: true,
    errorText: 'TypeError: runtime failure',
  });
  const errWithOk = getTaskCrystallizationSignals({ workspaceRoot: ws, conversationId: cid2, consume: true });
  assert.equal(errWithOk.overcameBarrier, false, 'Non-empty errorText with verifyOk:true must NOT trigger overcameBarrier');
  assert.equal(errWithOk.verifiedFilesCount, 1, 'File with errorText must not be marked verifyOk:true');

  recordTaskStep({ workspaceRoot: ws, conversationId: cid2, filePath: path.join(ws, 'd.mjs'), verifyOk: true });
  const recovered2 = getTaskCrystallizationSignals({ workspaceRoot: ws, conversationId: cid2, consume: true });
  assert.equal(recovered2.overcameBarrier, true);
  assert.equal(recovered2.recoveredFilesCount, 1);
});

test('AUD-784: cross-workspace steps sharing conversationId or unsafe keys isolate state and never overwrite task.workspaceRoot', () => {
  resetExecutionTracker();
  const repoA = makeTempDir('amr-w22-784-a-');
  const repoB = makeTempDir('amr-w22-784-b-');
  const cid = 'shared-conv-784';

  // Step & blackboard in repoA
  updateTaskBlackboard({ workspaceRoot: repoA, conversationId: cid, goal: 'Goal for repoA' });
  recordTaskStep({ workspaceRoot: repoA, conversationId: cid, filePath: path.join(repoA, 'alpha.mjs'), verifyOk: false, errorText: 'errA' });
  recordTaskStep({ workspaceRoot: repoA, conversationId: cid, filePath: path.join(repoA, 'alpha.mjs'), verifyOk: true });
  recordTaskStep({ workspaceRoot: repoA, conversationId: cid, filePath: path.join(repoA, 'alpha2.mjs'), verifyOk: true });

  // Secondary edit & blackboard in repoB under the SAME conversationId
  updateTaskBlackboard({ workspaceRoot: repoB, conversationId: cid, goal: 'Goal for repoB' });
  recordTaskStep({ workspaceRoot: repoB, conversationId: cid, filePath: path.join(repoB, 'beta.mjs'), verifyOk: true });

  // repoA must retain its own files, hints, blackboard, and crystallization signals (not overwritten by repoB!)
  assert.deepEqual(getEditedFilesForConversation({ workspaceRoot: repoA, conversationId: cid }).sort(), ['alpha.mjs', 'alpha2.mjs']);
  assert.deepEqual(getEditedFilesForConversation({ workspaceRoot: repoB, conversationId: cid }), ['beta.mjs']);

  const bbA = formatBlackboardForSubagent({ workspaceRoot: repoA, conversationId: cid });
  const bbB = formatBlackboardForSubagent({ workspaceRoot: repoB, conversationId: cid });
  assert.match(bbA, /Goal for repoA/);
  assert.doesNotMatch(bbA, /beta\.mjs|Goal for repoB/);
  assert.match(bbB, /Goal for repoB/);
  assert.doesNotMatch(bbB, /alpha\.mjs|Goal for repoA/);

  const hintA = consumeTaskExecutionHint({ workspaceRoot: repoA, conversationId: cid });
  const hintB = consumeTaskExecutionHint({ workspaceRoot: repoB, conversationId: cid });
  assert.match(hintA, /alpha\.mjs/);
  assert.doesNotMatch(hintA, /beta\.mjs/);
  assert.match(hintB, /beta\.mjs/);
  assert.doesNotMatch(hintB, /alpha\.mjs/);

  const crysA = getTaskCrystallizationSignals({ workspaceRoot: repoA, conversationId: cid, consume: true });
  assert.equal(crysA.overcameBarrier, true, 'repoA crystallization signal must not be dropped after repoB write');
  const crysB = getTaskCrystallizationSignals({ workspaceRoot: repoB, conversationId: cid, consume: true });
  assert.equal(crysB.overcameBarrier, false);

  // Unsafe conversationIds ('toString', 'constructor', '__proto__') must NOT collide across workspaces or on 'default'
  recordTaskStep({ workspaceRoot: repoA, conversationId: 'toString', filePath: path.join(repoA, 'uA.mjs'), verifyOk: true });
  recordTaskStep({ workspaceRoot: repoB, conversationId: 'toString', filePath: path.join(repoB, 'uB.mjs'), verifyOk: true });
  recordTaskStep({ workspaceRoot: repoA, conversationId: 'constructor', filePath: path.join(repoA, 'cA.mjs'), verifyOk: true });

  assert.deepEqual(getEditedFilesForConversation({ workspaceRoot: repoA, conversationId: 'toString' }), ['uA.mjs']);
  assert.deepEqual(getEditedFilesForConversation({ workspaceRoot: repoB, conversationId: 'toString' }), ['uB.mjs']);
  assert.deepEqual(getEditedFilesForConversation({ workspaceRoot: repoA, conversationId: 'constructor' }), ['cA.mjs']);
  assert.equal(typeof ({}).toString, 'function');
});

test('AUD-790: clean_stale_locks re-verifies staleness/owner/type and atomically claims locks so live re-acquired locks are never deleted', async () => {
  const cacheDir = makeTempDir('amr-w22-790-cache-');
  const oldTime = new Date(Date.now() - 15 * 60 * 1000);

  // Create enough stale lock dirs before the targets so clean_stale_locks stays in its removal loop
  // long enough for the child process to deterministically replace both target paths mid-loop.
  const padCount = 120;
  for (let i = 0; i < padCount; i++) {
    const padDir = path.join(cacheDir, `${String(i).padStart(3, '0')}-pad.json.lock`);
    fs.mkdirSync(padDir, { recursive: true });
    for (let j = 0; j < 8; j++) {
      fs.writeFileSync(path.join(padDir, `f${j}.txt`), 'x', 'utf8');
    }
    fs.utimesSync(padDir, oldTime, oldTime);
  }

  // Target 1: stale lock directory (dead PID) that gets re-acquired by a live process mid-loop
  const targetDirLock = path.join(cacheDir, 'zzz-target-dir.json.lock');
  fs.mkdirSync(targetDirLock, { recursive: true });
  fs.writeFileSync(path.join(targetDirLock, 'owner'), '999999:1:dead', 'utf8');
  fs.utimesSync(targetDirLock, oldTime, oldTime);

  // Target 2: stale regular .lock file that gets replaced by a live .lock directory mid-loop
  const targetFileToDirLock = path.join(cacheDir, 'zzz-target-file.json.lock');
  fs.writeFileSync(targetFileToDirLock, '999999', 'utf8');
  fs.utimesSync(targetFileToDirLock, oldTime, oldTime);

  // Target 3: genuine stale lock directory that must still be evicted and deleted
  const genuineStaleLock = path.join(cacheDir, 'zzz-genuine-stale.json.lock');
  fs.mkdirSync(genuineStaleLock, { recursive: true });
  fs.writeFileSync(path.join(genuineStaleLock, 'owner'), '999999:1:dead', 'utf8');
  fs.utimesSync(genuineStaleLock, oldTime, oldTime);

  const triggerDir = path.join(cacheDir, '005-pad.json.lock');
  const armedFile = path.join(cacheDir, 'child-armed.flag');
  const swappedFile = path.join(cacheDir, 'child-swapped.flag');
  const stopFile = path.join(cacheDir, 'child-stop.flag');

  const { done: childDone } = runNodeChild(
    `
      import fs from 'node:fs';
      import path from 'node:path';
      const [triggerDir, targetDirLock, targetFileToDirLock, armedFile, swappedFile, stopFile] = process.argv.slice(1);
      fs.writeFileSync(armedFile, String(process.pid), 'utf8');
      const deadline = Date.now() + 10000;
      while (fs.existsSync(triggerDir) && Date.now() < deadline) {
        // spin until clean_stale_locks has scanned stale list and started deleting early pad entries
      }
      if (!fs.existsSync(triggerDir)) {
        // Evict stale dir and re-acquire as fresh live lock owned by this running child PID
        fs.rmSync(targetDirLock, { recursive: true, force: true });
        fs.mkdirSync(targetDirLock);
        fs.writeFileSync(path.join(targetDirLock, 'owner'), \`\${process.pid}:\${Date.now()}:live-reacquired\`, 'utf8');

        // Replace stale file lock with fresh live directory lock owned by this running child PID
        fs.rmSync(targetFileToDirLock, { recursive: true, force: true });
        fs.mkdirSync(targetFileToDirLock);
        fs.writeFileSync(path.join(targetFileToDirLock, 'owner'), \`\${process.pid}:\${Date.now()}:live-dir-upgrade\`, 'utf8');

        fs.writeFileSync(swappedFile, String(process.pid), 'utf8');
      }
      const stopDeadline = Date.now() + 10000;
      while (!fs.existsSync(stopFile) && Date.now() < stopDeadline) {
        await new Promise((r) => setTimeout(r, 15));
      }
    `,
    [triggerDir, targetDirLock, targetFileToDirLock, armedFile, swappedFile, stopFile]
  );

  // Wait until child is armed
  const armDeadline = Date.now() + 5000;
  while (!fs.existsSync(armedFile) && Date.now() < armDeadline) {
    await new Promise((r) => setTimeout(r, 10));
  }
  assert.equal(fs.existsSync(armedFile), true, 'Child process should arm before clean_stale_locks starts');

  try {
    const fixRes = await applyHealthDoctorFix({
      fixAction: 'clean_stale_locks',
      cacheDir,
    });
    assert.equal(fixRes.ok, true);
    assert.equal(fs.existsSync(swappedFile), true, 'Child must have completed TOCTOU swap mid-loop');
    assert.equal(fs.existsSync(genuineStaleLock), false, 'Genuine stale lock directory must still be deleted');
    assert.equal(fs.existsSync(targetDirLock), true, 'Live re-acquired .lock directory must NOT be deleted by clean_stale_locks');
    assert.equal(fs.existsSync(targetFileToDirLock), true, 'Live .lock directory replacing stale .lock file must NOT be deleted');
    assert.match(fs.readFileSync(path.join(targetDirLock, 'owner'), 'utf8'), /live-reacquired/);
    assert.match(fs.readFileSync(path.join(targetFileToDirLock, 'owner'), 'utf8'), /live-dir-upgrade/);
  } finally {
    fs.writeFileSync(stopFile, '1', 'utf8');
    const childRes = await childDone;
    assert.equal(childRes.code, 0, childRes.stderr);
  }
});
