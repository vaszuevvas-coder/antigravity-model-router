import { registerSuiteLifecycle, makeTempDir, ROOT_DIR, SUITE_CACHE_DIR } from './helpers/router-test-env.mjs';
import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import net from 'node:net';
import http from 'node:http';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import {
  handlePostInvocation,
  handlePreToolUse,
  handlePostToolUse,
  queryRamDaemon,
  recordTurnCriticalCheck,
} from '../core/hook-runner.mjs';
import { resolveSwarmIsolationKey } from '../core/swarm-controller.mjs';
import {
  createShadowCheckpoint,
  listCheckpoints,
  resolveEffectiveProjectRoot,
  rollbackCheckpoint,
} from '../core/shadow-guard.mjs';
import {
  getCircuitState,
  recordCleanSuccess,
  recordEditStateHash,
  recordErrorFingerprint,
  resetCircuitBreaker,
} from '../core/circuit-breaker.mjs';
import { resetReadDedupState } from '../core/read-dedup.mjs';

registerSuiteLifecycle(test);

test('HIGH-15: PostInvocation normalizes trailing slashes identically to swarm-controller and honors swarm-roles.json roles + 12h TTL', () => {
  const wsDir = makeTempDir('amr-w2-h15-');
  const targetFile = path.join(wsDir, 'worker-target.mjs');
  fs.writeFileSync(targetFile, 'export const v = 1;\n', 'utf8');

  const rolesFile = path.join(SUITE_CACHE_DIR, 'swarm-roles.json');
  const convoActive = `w2-sw-active-${process.pid}-${Date.now()}`;
  const isoActive = resolveSwarmIsolationKey({ conversationId: convoActive, workspaceRoot: wsDir });

  // Trailing slash variants must hash to the exact same isolation key even in fresh CLI PostInvocation (swarmController unloaded)
  recordTurnCriticalCheck({
    conversationId: isoActive,
    turnKey: 'turn-active-1',
    workspaceRoot: wsDir,
    filePath: targetFile,
    source: 'lsp',
    summary: 'TS2322: Type mismatch',
    ok: false,
  });

  fs.writeFileSync(
    rolesFile,
    JSON.stringify({
      roles: {
        [isoActive]: {
          role: 'swarm_worker',
          subRole: 'author',
          updatedAt: Date.now() - 60_000,
        },
      },
    }),
    'utf8'
  );

  // 1a) Direct handlePostInvocation with trailing backslash / forward slash
  const directSlashRes = handlePostInvocation(
    {
      conversationId: convoActive,
      workspacePaths: [`${wsDir}${path.sep}`],
      turnId: 'turn-active-1',
    },
    { uiLanguage: 'ru' }
  );
  assert.deepEqual(directSlashRes, {}, 'Active swarm_worker in roles map must suppress PostInvocation even with trailing slash');

  // 1b) Subprocess CLI PostInvocation where swarmController is NOT loaded (exercises resolvePostInvocationIsolationKey fallback)
  const cliPayload = JSON.stringify({
    conversationId: convoActive,
    workspacePaths: [`${wsDir.replace(/\\/g, '/')}///`],
    turnId: 'turn-active-1',
  });
  const cliProc = spawnSync(process.execPath, [path.join(ROOT_DIR, 'core', 'hook-runner.mjs'), 'PostInvocation'], {
    cwd: ROOT_DIR,
    input: cliPayload,
    encoding: 'utf8',
    env: { ...process.env, TUNNEL_CACHE_DIR: SUITE_CACHE_DIR },
    timeout: 5000,
  });
  assert.equal(cliProc.status, 0, `CLI exited with ${cliProc.status}: ${cliProc.stderr}`);
  assert.deepEqual(JSON.parse(cliProc.stdout.trim() || '{}'), {}, 'Fallback isolation key must match swarm-controller trailing-slash normalization');

  // 2) Expired swarm_worker (>12h TTL) must NOT suppress PostInvocation force_continue
  const convoExpired = `w2-sw-expired-${process.pid}-${Date.now()}`;
  const isoExpired = resolveSwarmIsolationKey({ conversationId: convoExpired, workspaceRoot: wsDir });
  recordTurnCriticalCheck({
    conversationId: isoExpired,
    turnKey: 'turn-exp-1',
    workspaceRoot: wsDir,
    filePath: targetFile,
    source: 'syntax',
    summary: 'SyntaxError: Unexpected token',
    ok: false,
  });
  fs.writeFileSync(
    rolesFile,
    JSON.stringify({
      roles: {
        [isoExpired]: {
          role: 'swarm_worker',
          subRole: 'author',
          updatedAt: Date.now() - (12 * 60 * 60 * 1000 + 60_000),
        },
      },
    }),
    'utf8'
  );

  const expiredRes = handlePostInvocation(
    {
      conversationId: convoExpired,
      workspacePaths: [`${wsDir}${path.sep}`],
      turnId: 'turn-exp-1',
    },
    { uiLanguage: 'en' }
  );
  assert.equal(expiredRes.terminationBehavior, 'force_continue', 'Expired >12h swarm_worker role must not suppress PostInvocation');

  // 3) Legacy backward compatibility: conversations map without updatedAt, even when roles: {} is also present
  const convoLegacy = `w2-sw-legacy-${process.pid}-${Date.now()}`;
  const isoLegacy = resolveSwarmIsolationKey({ conversationId: convoLegacy, workspaceRoot: wsDir });
  recordTurnCriticalCheck({
    conversationId: isoLegacy,
    turnKey: 'turn-leg-1',
    workspaceRoot: wsDir,
    filePath: targetFile,
    source: 'lsp',
    summary: 'TS2304: Cannot find name x',
    ok: false,
  });
  fs.writeFileSync(
    rolesFile,
    JSON.stringify({
      roles: {},
      conversations: {
        [isoLegacy]: { role: 'swarm_worker' },
      },
    }),
    'utf8'
  );
  const legacyRes = handlePostInvocation(
    {
      conversationId: convoLegacy,
      workspacePaths: [wsDir],
      turnId: 'turn-leg-1',
    },
    { uiLanguage: 'en' }
  );
  assert.deepEqual(legacyRes, {}, 'Legacy conversations schema must remain supported even alongside empty roles: {}');

  // 4) Malformed ("bad"), stale ISO ("2020-01-01T00:00:00Z"), and far-future (+365d) updatedAt must all expire (not suppress guard),
  //    while fresh ISO string updatedAt is honored
  for (const [idx, badTs] of [
    ['bad-str', 'bad'],
    ['empty-str', '   '],
    ['old-iso', '2020-01-01T00:00:00Z'],
    ['future-skew', Date.now() + 365 * 24 * 60 * 60 * 1000],
  ]) {
    const cid = `w2-sw-${idx}-${process.pid}-${Date.now()}`;
    const iso = resolveSwarmIsolationKey({ conversationId: cid, workspaceRoot: wsDir });
    recordTurnCriticalCheck({
      conversationId: iso,
      turnKey: `turn-${idx}`,
      workspaceRoot: wsDir,
      filePath: targetFile,
      source: 'syntax',
      summary: 'SyntaxError: Unexpected end of input',
      ok: false,
    });
    fs.writeFileSync(
      rolesFile,
      JSON.stringify({
        roles: {
          [iso]: { role: 'swarm_worker', updatedAt: badTs },
        },
      }),
      'utf8'
    );
    const r = handlePostInvocation(
      { conversationId: cid, workspacePaths: [wsDir], turnId: `turn-${idx}` },
      { uiLanguage: 'en' }
    );
    assert.equal(r.terminationBehavior, 'force_continue', `Expected updatedAt=${JSON.stringify(badTs)} to be rejected as invalid/expired`);
  }

  const convoFreshIso = `w2-sw-fresh-iso-${process.pid}-${Date.now()}`;
  const isoFresh = resolveSwarmIsolationKey({ conversationId: convoFreshIso, workspaceRoot: wsDir });
  recordTurnCriticalCheck({
    conversationId: isoFresh,
    turnKey: 'turn-fresh-iso',
    workspaceRoot: wsDir,
    filePath: targetFile,
    source: 'lsp',
    summary: 'TS1005: Expected ;',
    ok: false,
  });
  fs.writeFileSync(
    rolesFile,
    JSON.stringify({
      roles: {
        [isoFresh]: { role: 'swarm_worker', updatedAt: new Date(Date.now() - 5000).toISOString() },
      },
    }),
    'utf8'
  );
  assert.deepEqual(
    handlePostInvocation({ conversationId: convoFreshIso, workspacePaths: [wsDir], turnId: 'turn-fresh-iso' }, { uiLanguage: 'en' }),
    {},
    'Fresh ISO updatedAt string within 12h must suppress PostInvocation'
  );
});

test('HIGH-16: Relative filePath resolves against workspaceRoot when process.cwd() !== workspaceRoot across shadow-guard, circuit-breaker, and hook-runner', async () => {
  const wsDir = makeTempDir('amr-w2-ws-');
  const otherCwd = makeTempDir('amr-w2-othercwd-');

  fs.writeFileSync(path.join(wsDir, 'package.json'), JSON.stringify({ name: 'real-ws', type: 'module' }), 'utf8');
  fs.mkdirSync(path.join(wsDir, 'src'), { recursive: true });
  fs.mkdirSync(path.join(otherCwd, 'src'), { recursive: true });

  const relFile = path.join('src', 'module-under-test.mjs');
  const realAbsFile = path.resolve(wsDir, relFile);
  const decoyCwdFile = path.resolve(otherCwd, relFile);

  const initialLines = Array.from({ length: 40 }, (_, i) => `export const line_${i} = ${i}; // padding for read-dedup >=600B`).join('\n') + '\n';
  fs.writeFileSync(realAbsFile, initialLines, 'utf8');
  fs.writeFileSync(decoyCwdFile, 'export const decoy = "wrong-cwd-file";\n', 'utf8');

  const origCwd = process.cwd();
  const convoId = `w2-relpath-${process.pid}-${Date.now()}`;
  resetReadDedupState();
  resetCircuitBreaker({ workspaceRoot: wsDir, conversationId: convoId });

  try {
    process.chdir(otherCwd);
    assert.notEqual(process.cwd().toLowerCase(), wsDir.toLowerCase());

    // A) shadow-guard: resolveEffectiveProjectRoot & createShadowCheckpoint & rollbackCheckpoint
    const effRoot = resolveEffectiveProjectRoot(relFile, wsDir);
    assert.equal(
      path.resolve(effRoot).toLowerCase(),
      path.resolve(wsDir).toLowerCase(),
      'resolveEffectiveProjectRoot must resolve relative filePath against workspaceRoot, not process.cwd()'
    );

    const cp = createShadowCheckpoint({
      filePath: relFile,
      workspaceRoot: wsDir,
      conversationId: convoId,
      toolName: 'edit_file',
      turnId: 'turn-sg-1',
    });
    assert.ok(cp, 'Shadow checkpoint should be created');
    assert.equal(cp.filePath.toLowerCase(), realAbsFile.toLowerCase());
    assert.equal(cp.existed, true, 'Must detect existing file in workspaceRoot');
    assert.equal(cp.backedUp, true, 'Must back up existing file from workspaceRoot');

    fs.writeFileSync(realAbsFile, 'export const mutated = true;\n', 'utf8');
    const rb = rollbackCheckpoint(cp.id, wsDir, { lang: 'en' });
    assert.equal(rb.ok, true, `Rollback failed: ${rb.error}`);
    assert.equal(fs.readFileSync(realAbsFile, 'utf8'), initialLines, 'Rollback must restore real workspace file');
    assert.equal(fs.readFileSync(decoyCwdFile, 'utf8'), 'export const decoy = "wrong-cwd-file";\n', 'Decoy file in process.cwd() must remain untouched');

    // B) circuit-breaker: relative + absolute paths share same bucket, hash, targetFile, and clean reset
    const r1 = recordEditStateHash({ filePath: relFile, content: 'same-body', workspaceRoot: wsDir, conversationId: convoId });
    assert.equal(r1.status, 'CLOSED');
    const r2 = recordEditStateHash({ filePath: realAbsFile, content: 'same-body', workspaceRoot: wsDir, conversationId: convoId });
    assert.equal(r2.status, 'WARNING');
    const r3 = recordEditStateHash({ filePath: relFile, content: 'same-body', workspaceRoot: wsDir, conversationId: convoId });
    assert.equal(r3.tripped, true);
    assert.equal(r3.status, 'TRIPPED');

    const cbState = getCircuitState({ filePath: relFile, workspaceRoot: wsDir, conversationId: convoId });
    assert.equal(cbState.status, 'TRIPPED');
    assert.equal(cbState.targetFile.toLowerCase(), realAbsFile.toLowerCase());

    recordCleanSuccess({ filePath: relFile, workspaceRoot: wsDir, conversationId: convoId });
    assert.equal(getCircuitState({ filePath: relFile, workspaceRoot: wsDir, conversationId: convoId }).status, 'CLOSED');

    recordErrorFingerprint({ source: 'syntax', errorText: 'SyntaxError: Unexpected EOF', filePath: relFile, workspaceRoot: wsDir, conversationId: convoId });
    recordErrorFingerprint({ source: 'syntax', errorText: 'SyntaxError: Unexpected EOF', filePath: relFile, workspaceRoot: wsDir, conversationId: convoId });
    const errTrip = recordErrorFingerprint({ source: 'syntax', errorText: 'SyntaxError: Unexpected EOF', filePath: relFile, workspaceRoot: wsDir, conversationId: convoId });
    assert.equal(errTrip.tripped, true);
    assert.equal(
      getCircuitState({ filePath: relFile, workspaceRoot: wsDir, conversationId: convoId }).targetFile.toLowerCase(),
      realAbsFile.toLowerCase()
    );
    recordCleanSuccess({ filePath: relFile, workspaceRoot: wsDir, conversationId: convoId });
    assert.equal(getCircuitState({ filePath: relFile, workspaceRoot: wsDir, conversationId: convoId }).status, 'CLOSED');

    // C) hook-runner PreToolUse (read_file dedup + createShadowCheckpoint) & PostToolUse (edit_file downstream consumers)
    const hookState = {
      uiLanguage: 'en',
      confirmBeforeRun: false,
      securityGuard: true,
      configProtection: false,
      readDedup: true,
      shadowCheckpoints: true,
      selfVerify: true,
      cascadeVerify: true,
      circuitBreaker: true,
      completionGates: true,
      ramCacheEnabled: false,
      testImpactVerify: false,
      sessionHandoff: false,
    };

    const read1 = await handlePreToolUse(
      {
        conversationId: convoId,
        workspacePaths: [wsDir],
        stepIdx: 1,
        toolCall: { name: 'read_file', args: { Path: 'src/module-under-test.mjs', StartLine: 1, EndLine: 40 } },
      },
      hookState
    );
    assert.equal(read1.decision, 'allow');

    const read2 = await handlePreToolUse(
      {
        conversationId: convoId,
        workspacePaths: [wsDir],
        stepIdx: 2,
        toolCall: { name: 'read_file', args: { Path: 'src/module-under-test.mjs', StartLine: 1, EndLine: 40 } },
      },
      hookState
    );
    assert.equal(read2.decision, 'deny', 'Duplicate relative read_file must be blocked when resolved against workspaceRoot');
    assert.match(read2.reason || '', /Read-Once Guard/);

    // PreToolUse edit_file with relative path creates checkpoint on realAbsFile
    const preEdit = await handlePreToolUse(
      {
        conversationId: convoId,
        workspacePaths: [wsDir],
        stepIdx: 3,
        turnId: 'turn-hr-edit',
        toolCall: {
          name: 'edit_file',
          args: {
            Path: 'src/module-under-test.mjs',
            Target: 'export const line_0 = 0;',
            Replacement: 'export const line_0 = 100;',
          },
        },
      },
      hookState
    );
    assert.equal(preEdit.decision, 'allow');
    const wsCheckpoints = listCheckpoints(10, wsDir);
    assert.ok(
      wsCheckpoints.some((c) => c.stepIdx === 3 && !c.restored && c.filePath.toLowerCase() === realAbsFile.toLowerCase() && c.backedUp === true),
      'handlePreToolUse must snapshot workspaceRoot/src/module-under-test.mjs, not process.cwd()'
    );

    // Simulate broken syntax written to realAbsFile (while decoyCwdFile remains valid JS!)
    // PostToolUse must verify realAbsFile (detecting syntax error), NOT decoyCwdFile!
    fs.writeFileSync(realAbsFile, 'export const broken = (\n', 'utf8');
    await handlePostToolUse(
      {
        conversationId: convoId,
        workspacePaths: [wsDir],
        stepIdx: 3,
        turnId: 'turn-hr-broken',
        toolCall: {
          name: 'edit_file',
          args: {
            Path: 'src/module-under-test.mjs',
            Target: 'export const line_0 = 0;',
            Replacement: 'export const broken = (',
          },
        },
      },
      hookState
    );

    const postInvBroken = handlePostInvocation(
      { conversationId: convoId, workspacePaths: [wsDir], turnId: 'turn-hr-broken' },
      { uiLanguage: 'en' }
    );
    assert.equal(
      postInvBroken.terminationBehavior,
      'force_continue',
      'PostToolUse must verify realAbsFile in workspaceRoot and record syntax error even when decoy file in process.cwd() is valid'
    );

    // Fix syntax on realAbsFile, seed a WARNING in circuitBreaker, and run PostToolUse with relative path:
    // Must mark readDedup edited (allowing re-read), clear circuitBreaker via recordCleanSuccess, and clear PostInvocation guard
    recordErrorFingerprint({ source: 'syntax', errorText: 'warn-1', filePath: relFile, workspaceRoot: wsDir, conversationId: resolveSwarmIsolationKey({ conversationId: convoId, workspaceRoot: wsDir }) });
    recordErrorFingerprint({ source: 'syntax', errorText: 'warn-1', filePath: relFile, workspaceRoot: wsDir, conversationId: resolveSwarmIsolationKey({ conversationId: convoId, workspaceRoot: wsDir }) });
    assert.equal(
      getCircuitState({ filePath: relFile, workspaceRoot: wsDir, conversationId: resolveSwarmIsolationKey({ conversationId: convoId, workspaceRoot: wsDir }) }).status,
      'WARNING'
    );

    const updatedValid = initialLines.replace('export const line_0 = 0;', 'export const line_0 = 100;');
    fs.writeFileSync(realAbsFile, updatedValid, 'utf8');
    await handlePostToolUse(
      {
        conversationId: convoId,
        workspacePaths: [wsDir],
        stepIdx: 4,
        turnId: 'turn-hr-broken',
        toolCall: {
          name: 'edit_file',
          args: {
            Path: 'src/module-under-test.mjs',
            Target: 'export const broken = (',
            Replacement: 'export const line_0 = 100;',
          },
        },
      },
      hookState
    );

    assert.equal(
      getCircuitState({ filePath: relFile, workspaceRoot: wsDir, conversationId: resolveSwarmIsolationKey({ conversationId: convoId, workspaceRoot: wsDir }) }).status,
      'CLOSED',
      'Clean syntax verification in PostToolUse must clear Circuit Breaker for relative filePath'
    );

    const readAfterEdit = await handlePreToolUse(
      {
        conversationId: convoId,
        workspacePaths: [wsDir],
        stepIdx: 5,
        toolCall: { name: 'read_file', args: { Path: 'src/module-under-test.mjs', StartLine: 1, EndLine: 40 } },
      },
      hookState
    );
    assert.equal(readAfterEdit.decision, 'allow', 'PostToolUse markFileEditedForDelta must unlock subsequent read_file on relative path');

    // D) Umbrella workspace root (e.g. .../scratch containing nested project subapp/package.json):
    //    Editing relative Path "subapp/src/ok.mjs" must NOT double-prefix to ".../scratch/subapp/subapp/src/ok.mjs"
    const umbrellaBase = makeTempDir('amr-w2-umbrella-');
    const umbrellaRoot = path.join(umbrellaBase, 'scratch');
    const nestedAppRoot = path.join(umbrellaRoot, 'subapp');
    fs.mkdirSync(path.join(nestedAppRoot, 'src'), { recursive: true });
    fs.writeFileSync(path.join(nestedAppRoot, 'package.json'), JSON.stringify({ name: 'subapp', type: 'module' }), 'utf8');
    const nestedOkFile = path.join(nestedAppRoot, 'src', 'ok.mjs');
    fs.writeFileSync(nestedOkFile, 'export const ok = 42;\n', 'utf8');

    const umbrellaConvo = `w2-umbrella-${process.pid}-${Date.now()}`;
    await handlePostToolUse(
      {
        conversationId: umbrellaConvo,
        workspacePaths: [umbrellaRoot],
        stepIdx: 1,
        turnId: 'turn-umbrella-1',
        toolCall: {
          name: 'edit_file',
          args: {
            Path: 'subapp/src/ok.mjs',
            Target: 'export const ok = 1;',
            Replacement: 'export const ok = 42;',
          },
        },
      },
      hookState
    );

    const postInvUmbrella = handlePostInvocation(
      { conversationId: umbrellaConvo, workspacePaths: [umbrellaRoot], turnId: 'turn-umbrella-1' },
      { uiLanguage: 'en' }
    );
    assert.deepEqual(
      postInvUmbrella,
      {},
      'Valid nested subapp file under umbrella workspace must not double-prefix resolvedPostPath or trigger false force_continue'
    );
  } finally {
    process.chdir(origCwd);
    resetReadDedupState();
    resetCircuitBreaker({ workspaceRoot: wsDir, conversationId: convoId });
  }
});

test('HIGH-17: queryRamDaemon resolves null without hanging when daemon socket destroys mid-body or stalls after HTTP 200 headers', async () => {
  const wsDir = makeTempDir('amr-w2-h17-');
  const ramDaemonFile = path.join(SUITE_CACHE_DIR, 'ram-daemon.json');

  // 1) Raw TCP server that sends HTTP 200 headers + partial body, then destroys socket mid-body
  const abortServer = net.createServer((socket) => {
    socket.once('data', () => {
      socket.write(
        'HTTP/1.1 200 OK\r\n' +
        'Content-Type: application/json\r\n' +
        'Content-Length: 200\r\n' +
        'Connection: keep-alive\r\n\r\n' +
        '{"ok":true,"partial":'
      );
      setTimeout(() => {
        socket.destroy();
      }, 10);
    });
  });

  await new Promise((resolve) => abortServer.listen(0, '127.0.0.1', resolve));
  const abortPort = abortServer.address().port;

  // 2) HTTP server that flushes 200 headers + partial chunk and hangs forever (tests hardTimer)
  const openSockets = new Set();
  const hangServer = http.createServer((req, res) => {
    openSockets.add(req.socket);
    res.writeHead(200, { 'Content-Type': 'application/json' });
    res.write('{"ok":');
    // Intentionally never call res.end()
  });
  await new Promise((resolve) => hangServer.listen(0, '127.0.0.1', resolve));
  const hangPort = hangServer.address().port;

  // 3) Healthy HTTP server returning complete JSON
  const okServer = http.createServer((req, res) => {
    let body = '';
    req.setEncoding('utf8');
    req.on('data', (c) => { body += c; });
    req.on('end', () => {
      const payload = JSON.stringify({ ok: true, updated: true, echoedLen: body.length });
      res.writeHead(200, {
        'Content-Type': 'application/json',
        'Content-Length': Buffer.byteLength(payload),
      });
      res.end(payload);
    });
  });
  await new Promise((resolve) => okServer.listen(0, '127.0.0.1', resolve));
  const okPort = okServer.address().port;

  try {
    // Case A: Mid-body socket.destroy()
    fs.writeFileSync(
      ramDaemonFile,
      JSON.stringify({
        pid: process.pid,
        port: abortPort,
        token: 'tok-abort',
        startedAt: new Date().toISOString(),
        workspaces: [wsDir],
      }),
      'utf8'
    );

    const t0 = performance.now();
    const resAbort = await Promise.race([
      queryRamDaemon('/hook/post-edit', { wsPath: wsDir, filePath: 'a.mjs' }, 500),
      new Promise((_, reject) => setTimeout(() => reject(new Error('queryRamDaemon hung on mid-body socket.destroy()')), 1500)),
    ]);
    const abortMs = performance.now() - t0;
    assert.equal(resAbort, null, 'Mid-body socket destroy must resolve to null');
    assert.ok(abortMs < 450, `Expected fast resolution on socket destroy, took ${abortMs.toFixed(1)}ms`);

    // Case B: Hang after headers + partial chunk -> bounded by hardTimer
    fs.writeFileSync(
      ramDaemonFile,
      JSON.stringify({
        pid: process.pid,
        port: hangPort,
        token: 'tok-hang',
        startedAt: new Date().toISOString(),
        workspaces: [wsDir],
      }),
      'utf8'
    );

    const t1 = performance.now();
    const resHang = await Promise.race([
      queryRamDaemon('/hook/post-edit', { wsPath: wsDir, filePath: 'a.mjs' }, 80),
      new Promise((_, reject) => setTimeout(() => reject(new Error('queryRamDaemon hung past hardTimer')), 1500)),
    ]);
    const hangMs = performance.now() - t1;
    assert.equal(resHang, null, 'Stalled mid-body response must time out via hardTimer and resolve null');
    assert.ok(hangMs < 600, `Expected hardTimer resolution around 80ms, took ${hangMs.toFixed(1)}ms`);

    // Case C: Healthy daemon response still succeeds
    fs.writeFileSync(
      ramDaemonFile,
      JSON.stringify({
        pid: process.pid,
        port: okPort,
        token: 'tok-ok',
        startedAt: new Date().toISOString(),
        workspaces: [wsDir],
      }),
      'utf8'
    );

    const resOk = await queryRamDaemon('/hook/post-edit', { wsPath: wsDir, filePath: 'a.mjs' }, 500);
    assert.equal(resOk?.ok, true);
    assert.equal(resOk?.updated, true);
  } finally {
    try { fs.rmSync(ramDaemonFile, { force: true }); } catch {}
    for (const s of openSockets) {
      try { s.destroy(); } catch {}
    }
    await Promise.all([
      new Promise((resolve) => abortServer.close(() => resolve())),
      new Promise((resolve) => hangServer.close(() => resolve())),
      new Promise((resolve) => okServer.close(() => resolve())),
    ]);
  }
});
