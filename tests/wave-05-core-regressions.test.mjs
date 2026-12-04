/**
 * @file wave-05-core-regressions.test.mjs
 * @description Regression tests for Autonomous Fix Wave wave-05-core:
 * - AUD-329: clampNum does not coerce null/empty/boolean to 0 (preserves initTimeoutMs & timeoutMs defaults)
 * - AUD-332: LspFrameDecoder bounds buffer memory on unbounded non-LSP stdout noise and recovers cleanly
 * - AUD-323: Stale proc/initPromise exit race does not kill respawned proc2 or strip concurrent shutdown() exit listener
 * - AUD-331: Server-initiated workspace/workspaceFolders and workspace/configuration receive spec-compliant responses
 * - AUD-330: Permanent LSP spawn/init failures return ok:false, available:false, startFailed:true instead of warming:true
 * - AUD-338: validateZipArchivePreExtract inspects 0x7075 extra fields in CD/LFH, rejects ZIP64, and bounds entries/bytes
 * - AUD-340: downloadUpdateArchive triggers retryable fallback on mid-stream reader/body errors
 * - AUD-339: applyPluginUpdate fails closed on malformed expectedSha256, untrusted checksum redirect, and oversized manifest
 * - AUD-345: peekTranscriptCompactionTailTs slices readSync bytesRead safely without uninitialized Buffer.allocUnsafe leaks
 * - AUD-344: TOCTOU race between unlocked preState fast-path and locked updateJsonAtomicSync preserves edits/invalidations
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import path from 'node:path';
import { makeTempDir, registerSuiteLifecycle } from './helpers/router-test-env.mjs';
import {
  LspBridgeManager,
  LspFrameDecoder,
  encodeLspMessage,
} from '../core/lsp-bridge.mjs';
import {
  MAX_UPDATE_ARCHIVE_ENTRIES,
  MAX_UPDATE_UNCOMPRESSED_BYTES,
  applyPluginUpdate,
  validateZipArchivePreExtract,
} from '../core/plugin-updater.mjs';
import {
  checkAndRecordRead,
  invalidateReadCacheForFile,
  markFileEditedForDelta,
  peekTranscriptCompactionTailTs,
  resetReadDedupState,
} from '../core/read-dedup.mjs';

registerSuiteLifecycle(test);

function createMockProc({ onWrite = null } = {}) {
  const proc = new EventEmitter();
  proc.killed = false;
  proc.exitCode = null;
  proc.signalCode = null;
  proc.stdout = new EventEmitter();
  proc.stderr = new EventEmitter();
  proc.stdin = new EventEmitter();
  proc.stdin.destroyed = false;
  proc.stdin.destroy = () => { proc.stdin.destroyed = true; };
  proc.stdout.destroy = () => {};
  proc.stderr.destroy = () => {};
  const decoder = new LspFrameDecoder();
  proc.stdin.write = (chunk) => {
    const msgs = decoder.push(chunk);
    if (typeof onWrite === 'function') {
      for (const msg of msgs) onWrite(msg, proc);
    }
    return true;
  };
  proc.kill = () => {
    proc.killed = true;
    proc.exitCode = 1;
    proc.emit('exit', 1, 'SIGTERM');
  };
  return proc;
}

function buildCustomZipBuffer(entries = []) {
  const localParts = [];
  const cdParts = [];
  let offset = 0;

  for (const item of entries) {
    const nameBuf = Buffer.from(item.name, 'utf8');
    const lfhNameBuf = Buffer.from(item.lfhName ?? item.name, 'utf8');
    const dataBuf = Buffer.isBuffer(item.data) ? item.data : Buffer.from(String(item.data ?? ''), 'utf8');
    const cdExtraBuf = Buffer.isBuffer(item.cdExtra) ? item.cdExtra : Buffer.alloc(0);
    const lfhExtraBuf = Buffer.isBuffer(item.lfhExtra) ? item.lfhExtra : Buffer.alloc(0);
    const compressedSize = item.compressedSize ?? dataBuf.length;
    const uncompressedSize = item.uncompressedSize ?? dataBuf.length;
    const lfhCompressedSize = item.lfhCompressedSize ?? compressedSize;
    const lfhUncompressedSize = item.lfhUncompressedSize ?? uncompressedSize;

    const lfh = Buffer.alloc(30);
    lfh.writeUInt32LE(0x04034b50, 0);
    lfh.writeUInt16LE(20, 4);
    lfh.writeUInt16LE(0x0800, 6); // UTF-8
    lfh.writeUInt16LE(0, 8); // store
    lfh.writeUInt32LE(lfhCompressedSize >>> 0, 18);
    lfh.writeUInt32LE(lfhUncompressedSize >>> 0, 22);
    lfh.writeUInt16LE(lfhNameBuf.length, 26);
    lfh.writeUInt16LE(lfhExtraBuf.length, 28);
    localParts.push(lfh, lfhNameBuf, lfhExtraBuf, dataBuf);

    const cd = Buffer.alloc(46);
    cd.writeUInt32LE(0x02014b50, 0);
    cd.writeUInt16LE(0x0314, 4); // Unix
    cd.writeUInt16LE(20, 6);
    cd.writeUInt16LE(0x0800, 8);
    cd.writeUInt16LE(0, 10);
    cd.writeUInt32LE(compressedSize >>> 0, 20);
    cd.writeUInt32LE(uncompressedSize >>> 0, 24);
    cd.writeUInt16LE(nameBuf.length, 28);
    cd.writeUInt16LE(cdExtraBuf.length, 30);
    cd.writeUInt16LE(0, 32);
    cd.writeUInt32LE(((0o100644) << 16) >>> 0, 38);
    cd.writeUInt32LE(offset >>> 0, 42);
    cdParts.push(cd, nameBuf, cdExtraBuf);

    offset += lfh.length + lfhNameBuf.length + lfhExtraBuf.length + dataBuf.length;
  }

  const cdBuf = Buffer.concat(cdParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(entries.length & 0xffff, 8);
  eocd.writeUInt16LE(entries.length & 0xffff, 10);
  eocd.writeUInt32LE(cdBuf.length >>> 0, 12);
  eocd.writeUInt32LE(offset >>> 0, 16);

  return Buffer.concat([...localParts, cdBuf, eocd]);
}

function makeInfoZipUnicodePathExtra(unicodePath, version = 1) {
  const pathBytes = Buffer.from(unicodePath, 'utf8');
  const data = Buffer.alloc(5 + pathBytes.length);
  data.writeUInt8(version, 0);
  data.writeUInt32LE(0x12345678, 1);
  pathBytes.copy(data, 5);
  const field = Buffer.alloc(4 + data.length);
  field.writeUInt16LE(0x7075, 0);
  field.writeUInt16LE(data.length, 2);
  data.copy(field, 4);
  return field;
}

// =========================================================================
// AUD-329: clampNum null/empty/boolean coercion guard
// =========================================================================
test('AUD-329: LspBridgeManager preserves default initTimeoutMs & timeoutMs when null/empty/boolean is passed', async () => {
  for (const badVal of [null, undefined, '', '   ', false, true, NaN]) {
    const mgr = new LspBridgeManager({ initTimeoutMs: badVal });
    assert.equal(
      mgr.initTimeoutMs,
      10_000,
      `Expected default 10000ms for initTimeoutMs=${JSON.stringify(badVal)}, got ${mgr.initTimeoutMs}`
    );
  }

  const ws = makeTempDir('amr-w05-aud329-');
  const filePath = path.join(ws, 'sample.ts');
  fs.writeFileSync(filePath, 'export const a = 1;\n', 'utf8');

  const bridge = new LspBridgeManager({
    initTimeoutMs: null,
    serverCmdOverride: { default: { command: 'mock-lsp', args: [], serverName: 'mock-ts' } },
    spawnFn: () => createMockProc({
      onWrite: (msg, proc) => {
        if (msg.method === 'initialize') {
          // Delay 35ms: would exceed 15ms/30ms if timeoutMs: null were coerced to 0!
          setTimeout(() => {
            proc.stdout.emit('data', encodeLspMessage({ jsonrpc: '2.0', id: msg.id, result: { capabilities: {} } }));
          }, 35);
        } else if (msg.method === 'textDocument/hover') {
          setTimeout(() => {
            proc.stdout.emit('data', encodeLspMessage({ jsonrpc: '2.0', id: msg.id, result: { contents: 'const a: 1' } }));
          }, 45);
        } else if (msg.method === 'textDocument/references' || msg.method === 'textDocument/definition') {
          setTimeout(() => {
            proc.stdout.emit('data', encodeLspMessage({ jsonrpc: '2.0', id: msg.id, result: [] }));
          }, 45);
        } else if (msg.method === 'shutdown') {
          proc.stdout.emit('data', encodeLspMessage({ jsonrpc: '2.0', id: msg.id, result: null }));
        } else if (msg.method === 'exit') {
          proc.exitCode = 0;
          proc.emit('exit', 0, null);
        }
      },
    }),
  });

  try {
    const refRes = await bridge.queryReferencesAndHover(ws, 'sample.ts', 0, 13, {
      timeoutMs: null,
      initTimeoutMs: null,
    });
    assert.equal(refRes.ok, true, 'timeoutMs:null must use 450ms default instead of clamping to 30ms');
    assert.match(refRes.hover, /const a: 1/);
  } finally {
    await bridge.shutdownAll();
  }
});

// =========================================================================
// AUD-332: LspFrameDecoder bounds non-LSP noise buffer & recovers cleanly
// =========================================================================
test('AUD-332: LspFrameDecoder caps unbounded non-LSP stdout noise and decodes subsequent valid frames', () => {
  const decoder = new LspFrameDecoder();
  const noiseChunk = Buffer.from('single-line-log-output-without-double-newline\n'.repeat(1500), 'utf8'); // ~69KB each

  for (let i = 0; i < 10; i++) {
    const msgs = decoder.push(noiseChunk);
    assert.equal(msgs.length, 0);
    assert.ok(
      decoder.buffer.length <= 256 * 1024,
      `Decoder buffer exceeded 256KB cap on non-LSP noise: ${decoder.buffer.length} bytes`
    );
  }

  // Must still decode a valid frame cleanly afterwards, even split mid-delimiter
  const validFrame = encodeLspMessage({ jsonrpc: '2.0', id: 7, result: { ok: true } });
  const splitIdx = validFrame.indexOf('\r\n\r\n') + 2;
  const part1 = decoder.push(validFrame.subarray(0, splitIdx));
  assert.equal(part1.length, 0);
  const part2 = decoder.push(validFrame.subarray(splitIdx));
  assert.equal(part2.length, 1);
  assert.deepEqual(part2[0], { jsonrpc: '2.0', id: 7, result: { ok: true } });
});

// =========================================================================
// AUD-323: Stale proc/initPromise exit race & concurrent shutdown()
// =========================================================================
test('AUD-323: Stale proc1 exit race does not kill respawned proc2 or strip concurrent shutdown() exit listener', async () => {
  const ws = makeTempDir('amr-w05-aud323-');
  const filePath = path.join(ws, 'app.ts');
  fs.writeFileSync(filePath, 'export const v = 1;\n', 'utf8');

  // Part 1: proc1 exits synchronously while initialize is in-flight; concurrent ensureStarted spawns proc2
  // before proc1's initPromise catch microtask runs. proc2 must survive, session.initPromise must remain
  // intact while proc2 warms, and a 3rd concurrent ensureStarted() must join proc2 without spawning proc3.
  const spawned = [];
  let respawnPromise = null;
  let finishProc2Init = null;
  const mgr1 = new LspBridgeManager({
    serverCmdOverride: { default: { command: 'mock-lsp', args: [], serverName: 'mock-ts' } },
    spawnFn: () => {
      const idx = spawned.length;
      const proc = createMockProc({
        onWrite: (msg, p) => {
          if (msg.method === 'initialize') {
            if (idx === 0) {
              // Synchronously emit exit for proc1 and immediately kick off retry ensureStarted()
              // BEFORE proc1's await rejection microtask runs!
              p.exitCode = 1;
              p.emit('exit', 1, null);
              const session = Array.from(mgr1.sessions.values())[0];
              respawnPromise = session.ensureStarted(1000);
            } else {
              // Hold proc2's initialize response until after proc1's catch microtask & 3rd caller check
              finishProc2Init = () => {
                p.stdout.emit('data', encodeLspMessage({ jsonrpc: '2.0', id: msg.id, result: { capabilities: {} } }));
              };
            }
          } else if (msg.method === 'shutdown') {
            p.stdout.emit('data', encodeLspMessage({ jsonrpc: '2.0', id: msg.id, result: null }));
          } else if (msg.method === 'exit') {
            p.exitCode = 0;
            p.emit('exit', 0, null);
          }
        },
      });
      spawned.push(proc);
      return proc;
    },
  });

  try {
    const session = await mgr1._getOrStartSession(ws, 'tsserver');
    const firstReady = await session.ensureStarted(500);
    assert.equal(firstReady, false);
    assert.ok(respawnPromise, 'Expected concurrent respawn promise');
    assert.ok(finishProc2Init, 'Expected proc2 initialize request to be in-flight');
    // Flush microtasks so proc1's catch has definitely settled while proc2 is still initializing
    await Promise.resolve();
    assert.ok(session.initPromise, 'session.initPromise must stay non-null while proc2 is warming');
    // A 3rd concurrent ensureStarted() must join proc2's initPromise without spawning proc3
    const thirdPromise = session.ensureStarted(1000);
    assert.equal(spawned.length, 2, '3rd concurrent ensureStarted() must join proc2 instead of spawning proc3');
    finishProc2Init();
    const [secondReady, thirdReady] = await Promise.all([respawnPromise, thirdPromise]);
    assert.equal(secondReady, true, 'Stale proc1 catch must not kill newly respawned proc2');
    assert.equal(thirdReady, true, '3rd caller joining proc2 must succeed');
    assert.equal(spawned.length, 2);
    assert.equal(session.proc, spawned[1]);
    assert.equal(spawned[1].killed, false);
  } finally {
    await mgr1.shutdownAll();
  }

  // Part 2: Concurrent shutdown() while initialize is pending must keep its exit listener intact
  let initMsgId = null;
  let activeProc = null;
  const mgr2 = new LspBridgeManager({
    serverCmdOverride: { default: { command: 'mock-lsp', args: [], serverName: 'mock-ts' } },
    spawnFn: () => {
      activeProc = createMockProc({
        onWrite: (msg, p) => {
          if (msg.method === 'initialize') {
            initMsgId = msg.id;
          } else if (msg.method === 'shutdown') {
            // Settle initialize with null while shutdown is running -> old code called _terminateProc -> removeAllListeners()!
            p.stdout.emit('data', encodeLspMessage({ jsonrpc: '2.0', id: initMsgId, result: null }));
            setTimeout(() => {
              p.stdout.emit('data', encodeLspMessage({ jsonrpc: '2.0', id: msg.id, result: null }));
            }, 10);
          } else if (msg.method === 'exit') {
            setTimeout(() => {
              p.exitCode = 0;
              p.emit('exit', 0, null);
            }, 25);
          }
        },
      });
      return activeProc;
    },
  });

  const session2 = await mgr2._getOrStartSession(ws, 'tsserver');
  const startP = session2.ensureStarted(500);
  await new Promise((r) => setTimeout(r, 10));
  const t0 = Date.now();
  await session2.shutdown();
  const elapsed = Date.now() - t0;
  await startP;
  assert.ok(elapsed < 220, `shutdown() should complete promptly on proc exit without 300ms stall (took ${elapsed}ms)`);
});

// =========================================================================
// AUD-331: Server-initiated workspace/workspaceFolders & workspace/configuration
// =========================================================================
test('AUD-331: LspSession answers workspace/workspaceFolders and workspace/configuration per LSP spec', async () => {
  const ws = makeTempDir('amr-w05-aud331-');
  const filePath = path.join(ws, 'main.ts');
  fs.writeFileSync(filePath, 'export const n = 42;\n', 'utf8');

  const clientResponses = new Map();
  const bridge = new LspBridgeManager({
    serverCmdOverride: { default: { command: 'mock-lsp', args: [], serverName: 'mock-ts' } },
    spawnFn: () => createMockProc({
      onWrite: (msg, proc) => {
        if (msg.id !== undefined && Object.hasOwn(msg, 'result') && !msg.method) {
          clientResponses.set(msg.id, msg.result);
          return;
        }
        if (msg.method === 'initialize') {
          proc.stdout.emit('data', encodeLspMessage({ jsonrpc: '2.0', id: msg.id, result: { capabilities: {} } }));
        } else if (msg.method === 'initialized') {
          // Server sends workspace/workspaceFolders, workspace/configuration (2 items & 0 items), and client/registerCapability
          proc.stdout.emit('data', encodeLspMessage({ jsonrpc: '2.0', id: 101, method: 'workspace/workspaceFolders', params: null }));
          proc.stdout.emit('data', encodeLspMessage({
            jsonrpc: '2.0',
            id: 102,
            method: 'workspace/configuration',
            params: { items: [{ section: 'python' }, { section: 'analysis' }] },
          }));
          proc.stdout.emit('data', encodeLspMessage({ jsonrpc: '2.0', id: 103, method: 'workspace/configuration', params: {} }));
          proc.stdout.emit('data', encodeLspMessage({ jsonrpc: '2.0', id: 104, method: 'client/registerCapability', params: { registrations: [] } }));
        } else if (msg.method === 'shutdown') {
          proc.stdout.emit('data', encodeLspMessage({ jsonrpc: '2.0', id: msg.id, result: null }));
        } else if (msg.method === 'exit') {
          proc.exitCode = 0;
          proc.emit('exit', 0, null);
        }
      },
    }),
  });

  try {
    const res = await bridge.checkFileDiagnostics(ws, 'main.ts', 'export const n = 42;\n', { timeoutMs: 300 });
    assert.equal(res.ok, true);
    const session = Array.from(bridge.sessions.values())[0];

    assert.deepEqual(clientResponses.get(101), [{ uri: session.rootUri, name: 'workspace' }]);
    assert.deepEqual(clientResponses.get(102), [null, null]);
    assert.deepEqual(clientResponses.get(103), []);
    assert.equal(clientResponses.get(104), null);
  } finally {
    await bridge.shutdownAll();
  }
});

// =========================================================================
// AUD-330: Permanent LSP spawn/init failures vs cold-start warming
// =========================================================================
test('AUD-330: Permanent LSP spawn/init failures report startFailed (available:false) instead of warming:true', async () => {
  const ws = makeTempDir('amr-w05-aud330-');
  const filePath = path.join(ws, 'broken.ts');
  fs.writeFileSync(filePath, 'export const x = 1;\n', 'utf8');

  // Case A: Synchronous spawn failure (returns null / ENOENT throw)
  const syncFailMgr = new LspBridgeManager({
    serverCmdOverride: { default: { command: 'missing-lsp-bin', args: [], serverName: 'missing-lsp' } },
    spawnFn: () => {
      const err = new Error('spawn missing-lsp-bin ENOENT');
      err.code = 'ENOENT';
      throw err;
    },
  });

  // Case B: Immediate server crash during initialize
  const crashMgr = new LspBridgeManager({
    serverCmdOverride: { default: { command: 'crashing-lsp', args: [], serverName: 'crashing-lsp' } },
    spawnFn: () => createMockProc({
      onWrite: (msg, proc) => {
        if (msg.method === 'initialize') {
          setImmediate(() => {
            proc.exitCode = 1;
            proc.emit('exit', 1, null);
          });
        }
      },
    }),
  });

  // Case C: Legitimate slow cold-start warmup (still pending when short timeout expires)
  const slowMgr = new LspBridgeManager({
    serverCmdOverride: { default: { command: 'slow-lsp', args: [], serverName: 'slow-lsp' } },
    spawnFn: () => createMockProc({
      onWrite: (msg, proc) => {
        if (msg.method === 'initialize') {
          setTimeout(() => {
            proc.stdout.emit('data', encodeLspMessage({ jsonrpc: '2.0', id: msg.id, result: { capabilities: {} } }));
          }, 400);
        } else if (msg.method === 'shutdown') {
          proc.stdout.emit('data', encodeLspMessage({ jsonrpc: '2.0', id: msg.id, result: null }));
        } else if (msg.method === 'exit') {
          proc.exitCode = 0;
          proc.emit('exit', 0, null);
        }
      },
    }),
  });

  try {
    for (const mgr of [syncFailMgr, crashMgr]) {
      const diag = await mgr.checkFileDiagnostics(ws, 'broken.ts', undefined, { timeoutMs: 150 });
      assert.equal(diag.ok, false);
      assert.equal(diag.available, false);
      assert.equal(diag.warming, undefined);
      assert.equal(diag.startFailed, true);

      const refs = await mgr.queryReferencesAndHover(ws, 'broken.ts', 0, 0, { timeoutMs: 150 });
      assert.equal(refs.ok, false);
      assert.equal(refs.available, false);
      assert.equal(refs.warming, undefined);
      assert.equal(refs.startFailed, true);

      const acts = await mgr.requestFastCodeActions(ws, 'broken.ts', { timeoutMs: 150 });
      assert.equal(acts.ok, false);
      assert.equal(acts.available, false);
      assert.equal(acts.warming, undefined);
      assert.equal(acts.startFailed, true);
    }

    // Legitimate warmup must still report warming:true
    const warmDiag = await slowMgr.checkFileDiagnostics(ws, 'broken.ts', undefined, { timeoutMs: 40 });
    assert.equal(warmDiag.ok, true);
    assert.equal(warmDiag.available, true);
    assert.equal(warmDiag.warming, true);
  } finally {
    await syncFailMgr.shutdownAll();
    await crashMgr.shutdownAll();
    await slowMgr.shutdownAll();
  }
});

// =========================================================================
// AUD-338: ZIP 0x7075 extra-field traversal, ZIP64 & decompression-bomb bounds
// =========================================================================
test('AUD-338: validateZipArchivePreExtract rejects 0x7075 Unicode Path escapes, ZIP64 sizes, and decompression bombs', () => {
  const dir = makeTempDir('amr-w05-aud338-');

  // 1. Safe CD/LFH filename with malicious 0x7075 Unicode Path in Central Directory
  const cdEscapeZip = path.join(dir, 'cd-7075-escape.zip');
  fs.writeFileSync(cdEscapeZip, buildCustomZipBuffer([
    {
      name: 'plugin/safe.txt',
      data: 'ok',
      cdExtra: makeInfoZipUnicodePathExtra('../../escape.txt'),
    },
  ]));
  assert.throws(() => validateZipArchivePreExtract(cdEscapeZip), /Unicode Path|Unsafe/i);

  // 2. Safe CD/LFH filename with malicious 0x7075 Unicode Path in Local File Header only
  const lfhEscapeZip = path.join(dir, 'lfh-7075-escape.zip');
  fs.writeFileSync(lfhEscapeZip, buildCustomZipBuffer([
    {
      name: 'plugin/safe.txt',
      data: 'ok',
      lfhExtra: makeInfoZipUnicodePathExtra('../evil.sh'),
    },
  ]));
  assert.throws(() => validateZipArchivePreExtract(lfhEscapeZip), /Unicode Path|Unsafe/i);

  // 3. Matching safe 0x7075 Unicode Path + benign timestamp extra field passes
  const benignExtra = Buffer.alloc(9);
  benignExtra.writeUInt16LE(0x5455, 0); // UT extended timestamp
  benignExtra.writeUInt16LE(5, 2);
  const safeZip = path.join(dir, 'safe-7075.zip');
  fs.writeFileSync(safeZip, buildCustomZipBuffer([
    {
      name: 'plugin/safe.txt',
      data: 'hello',
      cdExtra: Buffer.concat([benignExtra, makeInfoZipUnicodePathExtra('plugin/safe.txt')]),
      lfhExtra: makeInfoZipUnicodePathExtra('plugin/safe.txt'),
    },
  ]));
  assert.deepEqual(validateZipArchivePreExtract(safeZip), { ok: true, entryCount: 1 });

  // 4. ZIP64 sentinel 0xffffffff uncompressedSize rejected
  const zip64Zip = path.join(dir, 'zip64-sentinel.zip');
  fs.writeFileSync(zip64Zip, buildCustomZipBuffer([
    {
      name: 'plugin/big.bin',
      data: 'x',
      uncompressedSize: 0xffffffff,
    },
  ]));
  assert.throws(() => validateZipArchivePreExtract(zip64Zip), /ZIP64/i);

  // 5. Decompression bomb exceeding MAX_UPDATE_UNCOMPRESSED_BYTES rejected
  const bombZip = path.join(dir, 'bomb-size.zip');
  fs.writeFileSync(bombZip, buildCustomZipBuffer([
    {
      name: 'plugin/bomb.txt',
      data: 'a',
      uncompressedSize: MAX_UPDATE_UNCOMPRESSED_BYTES + 1024,
    },
  ]));
  assert.throws(() => validateZipArchivePreExtract(bombZip), /uncompressed size exceeds/i);

  // 6. Entry-count bomb exceeding MAX_UPDATE_ARCHIVE_ENTRIES rejected
  const manyEntries = [];
  for (let i = 0; i <= MAX_UPDATE_ARCHIVE_ENTRIES; i++) {
    manyEntries.push({ name: `p/f${i}.txt`, data: '' });
  }
  const countBombZip = path.join(dir, 'bomb-count.zip');
  fs.writeFileSync(countBombZip, buildCustomZipBuffer(manyEntries));
  assert.throws(() => validateZipArchivePreExtract(countBombZip), /maximum entry count/i);
});

// =========================================================================
// AUD-340: downloadUpdateArchive falls back on mid-stream network/timeout error
// =========================================================================
test('AUD-340: applyPluginUpdate triggers fallbackDownloadFn when mid-stream body read throws retryable error', async () => {
  const root = makeTempDir('amr-w05-aud340-');
  fs.writeFileSync(path.join(root, 'plugin.json'), JSON.stringify({ name: 'antigravity-model-router', version: '4.12.7' }), 'utf8');
  fs.writeFileSync(path.join(root, 'router-state.json'), JSON.stringify({ subscriptionTier: 'pro' }), 'utf8');

  const validZipBytes = buildCustomZipBuffer([
    { name: 'pkg/plugin.json', data: JSON.stringify({ name: 'antigravity-model-router', version: '4.12.8' }) },
  ]);
  const expectedSha = crypto.createHash('sha256').update(validZipBytes).digest('hex');

  let fallbackCalls = 0;
  const res = await applyPluginUpdate({
    pluginRoot: root,
    downloadUrl: 'https://github.com/vaszuevvas-coder/antigravity-model-router/releases/download/v4.12.8/update.zip',
    targetVersion: '4.12.8',
    expectedSha256: expectedSha,
    lang: 'en',
    fetchFn: async () => ({
      ok: true,
      status: 200,
      url: 'https://objects.githubusercontent.com/update.zip',
      headers: { get: () => String(validZipBytes.length) },
      body: {
        getReader() {
          let readCount = 0;
          return {
            async read() {
              readCount += 1;
              if (readCount === 1) {
                return { done: false, value: validZipBytes.subarray(0, 16) };
              }
              const err = new Error('socket hang up');
              err.code = 'ECONNRESET';
              throw err;
            },
            async cancel() {},
            releaseLock() {},
          };
        },
      },
    }),
    fallbackDownloadFn: async (_url, destZipPath) => {
      fallbackCalls += 1;
      fs.writeFileSync(destZipPath, validZipBytes);
      return validZipBytes.length;
    },
    extractZipFn: async (_zipPath, extractDir) => {
      fs.mkdirSync(extractDir, { recursive: true });
      fs.writeFileSync(path.join(extractDir, 'plugin.json'), JSON.stringify({ name: 'antigravity-model-router', version: '4.12.8' }), 'utf8');
    },
    runInstallFn: async ({ targetDir }) => {
      fs.writeFileSync(path.join(targetDir, 'plugin.json'), JSON.stringify({ name: 'antigravity-model-router', version: '4.12.8' }), 'utf8');
    },
  });

  assert.equal(fallbackCalls, 1, 'Mid-stream ECONNRESET must invoke fallbackDownloadFn');
  assert.equal(res.ok, true, `Expected update to succeed via fallback, got error: ${res.error}`);
  assert.equal(res.checksumVerified, true);

  // Security guard: hostile redirect URL containing retryable token ("timeout") must fail closed
  // immediately and NEVER trigger fallbackDownloadFn
  const root2 = makeTempDir('amr-w05-aud340-redir-');
  fs.writeFileSync(path.join(root2, 'plugin.json'), JSON.stringify({ name: 'antigravity-model-router', version: '4.12.7' }), 'utf8');
  let hostileFallbackCalls = 0;
  let hostileExtractCalls = 0;
  const hostileRes = await applyPluginUpdate({
    pluginRoot: root2,
    downloadUrl: 'https://github.com/vaszuevvas-coder/antigravity-model-router/releases/download/v4.12.8/update.zip',
    targetVersion: '4.12.8',
    lang: 'en',
    fetchFn: async () => ({
      ok: true,
      status: 200,
      url: 'https://timeout.evil.example/evil.zip',
      headers: { get: () => String(validZipBytes.length) },
      arrayBuffer: async () => validZipBytes,
    }),
    fallbackDownloadFn: async () => {
      hostileFallbackCalls += 1;
      return validZipBytes.length;
    },
    extractZipFn: async () => {
      hostileExtractCalls += 1;
    },
  });
  assert.equal(hostileRes.ok, false, 'Untrusted redirect containing "timeout" must fail closed');
  assert.match(hostileRes.error, /Untrusted redirect target/i);
  assert.equal(hostileFallbackCalls, 0, 'Untrusted redirect must NEVER invoke fallbackDownloadFn');
  assert.equal(hostileExtractCalls, 0);
});

// =========================================================================
// AUD-339: Fail-closed malformed expectedSha256 & checksumUrl redirect/size guard
// =========================================================================
test('AUD-339: applyPluginUpdate fails closed on malformed expectedSha256, untrusted checksumUrl redirect, and oversized checksum manifest', async () => {
  const validZipBytes = buildCustomZipBuffer([
    { name: 'pkg/plugin.json', data: JSON.stringify({ name: 'antigravity-model-router', version: '4.12.8' }) },
  ]);

  const makePluginRoot = (suffix) => {
    const dir = makeTempDir(`amr-w05-aud339-${suffix}-`);
    fs.writeFileSync(path.join(dir, 'plugin.json'), JSON.stringify({ name: 'antigravity-model-router', version: '4.12.7' }), 'utf8');
    return dir;
  };

  // 1. Malformed / truncated expectedSha256 must fail closed without downloading/extracting
  for (const badSha of ['not-a-sha', 'abcdef1234', 123456]) {
    let fetched = false;
    let extracted = false;
    const res = await applyPluginUpdate({
      pluginRoot: makePluginRoot('badsha'),
      downloadUrl: 'https://github.com/vaszuevvas-coder/antigravity-model-router/releases/download/v4.12.8/update.zip',
      targetVersion: '4.12.8',
      expectedSha256: badSha,
      lang: 'en',
      fetchFn: async () => {
        fetched = true;
        return { ok: true, status: 200, arrayBuffer: async () => validZipBytes };
      },
      extractZipFn: async () => { extracted = true; },
    });
    assert.equal(res.ok, false, `Expected fail-closed for expectedSha256=${JSON.stringify(badSha)}`);
    assert.match(res.error, /SHA-256/i);
    assert.equal(fetched, false);
    assert.equal(extracted, false);
  }

  // 2. checksumUrl redirect to non-GitHub host must fail closed
  let extractedRedirect = false;
  const redirectRes = await applyPluginUpdate({
    pluginRoot: makePluginRoot('redir'),
    downloadUrl: 'https://github.com/vaszuevvas-coder/antigravity-model-router/releases/download/v4.12.8/update.zip',
    checksumUrl: 'https://github.com/vaszuevvas-coder/antigravity-model-router/releases/download/v4.12.8/SHA256SUMS',
    targetVersion: '4.12.8',
    lang: 'en',
    fetchFn: async (url) => {
      if (url.endsWith('SHA256SUMS')) {
        return {
          ok: true,
          status: 200,
          url: 'https://evil.example.com/fake-SHA256SUMS',
          text: async () => `${crypto.createHash('sha256').update(validZipBytes).digest('hex')}  update.zip\n`,
        };
      }
      return {
        ok: true,
        status: 200,
        url: 'https://objects.githubusercontent.com/update.zip',
        arrayBuffer: async () => validZipBytes,
      };
    },
    extractZipFn: async () => { extractedRedirect = true; },
  });
  assert.equal(redirectRes.ok, false);
  assert.match(redirectRes.error, /Untrusted checksum redirect/i);
  assert.equal(extractedRedirect, false);

  // 3. Oversized checksum manifest (>256KB) must fail closed
  let extractedBig = false;
  const bigRes = await applyPluginUpdate({
    pluginRoot: makePluginRoot('bigcs'),
    downloadUrl: 'https://github.com/vaszuevvas-coder/antigravity-model-router/releases/download/v4.12.8/update.zip',
    checksumUrl: 'https://github.com/vaszuevvas-coder/antigravity-model-router/releases/download/v4.12.8/SHA256SUMS',
    targetVersion: '4.12.8',
    lang: 'en',
    fetchFn: async (url) => {
      if (url.endsWith('SHA256SUMS')) {
        return {
          ok: true,
          status: 200,
          url: 'https://objects.githubusercontent.com/SHA256SUMS',
          text: async () => 'a'.repeat(300 * 1024),
        };
      }
      return {
        ok: true,
        status: 200,
        url: 'https://objects.githubusercontent.com/update.zip',
        arrayBuffer: async () => validZipBytes,
      };
    },
    extractZipFn: async () => { extractedBig = true; },
  });
  assert.equal(bigRes.ok, false);
  assert.match(bigRes.error, /exceeds/i);
  assert.equal(extractedBig, false);
});

// =========================================================================
// AUD-345 & AUD-344: read-dedup short readSync safety & TOCTOU fast-path guard
// =========================================================================
test('AUD-345: peekTranscriptCompactionTailTs ignores bytes past short readSync bytesRead and returns 0 on bytesRead <= 0', () => {
  const dir = makeTempDir('amr-w05-aud345-');
  const transcriptPath = path.join(dir, 'transcript.jsonl');

  const staleCompactionLine = `${JSON.stringify({
    type: 'SYSTEM_MESSAGE',
    created_at: 1700000123456,
    content: '<CONTEXT_SUMMARY>stale pool memory</CONTEXT_SUMMARY>',
  })}\n`;
  const benignShortLine = `${JSON.stringify({
    type: 'USER_INPUT',
    created_at: 1700000000001,
    content: 'normal prompt',
  })}\n`;

  // File on disk is large enough so tailBytes >= staleCompactionLine.length + benignShortLine.length
  fs.writeFileSync(transcriptPath, 'x'.repeat(256), 'utf8');

  const makePoisonedBuffer = (size) => {
    const b = Buffer.alloc(size, 0x20);
    // Place valid compaction boundary line past benignShortLine.length (with leading newline)
    // to simulate uninitialized Node Buffer pool memory that would match if bytesRead were ignored
    const staleOffset = Buffer.byteLength(benignShortLine, 'utf8') + 1;
    b.write(`\n${staleCompactionLine}`, staleOffset, 'utf8');
    return b;
  };

  // 1. Short read (bytesRead < tailBytes): must decode only [0..bytesRead) and NOT see stale bytes beyond bytesRead
  const shortReadTs = peekTranscriptCompactionTailTs(transcriptPath, {
    allocBufFn: makePoisonedBuffer,
    readSyncFn: (_fd, buf) => {
      return buf.write(benignShortLine, 0, 'utf8');
    },
  });
  assert.equal(shortReadTs, 0, 'Short readSync must not decode stale buffer bytes past bytesRead');

  // 2. Zero-byte read (e.g. file truncated between statSync and readSync): must return 0
  const zeroReadTs = peekTranscriptCompactionTailTs(transcriptPath, {
    allocBufFn: makePoisonedBuffer,
    readSyncFn: () => 0,
  });
  assert.equal(zeroReadTs, 0, 'Zero-byte readSync must return 0 without decoding buffer contents');

  // 3. Real disk read with valid compaction marker still extracts timestamp accurately
  const realCompactionPath = path.join(dir, 'transcript-real.jsonl');
  fs.writeFileSync(realCompactionPath, `${benignShortLine}${staleCompactionLine}`, 'utf8');
  assert.equal(peekTranscriptCompactionTailTs(realCompactionPath), 1700000123456);
});

test('AUD-344: read-dedup fast-path TOCTOU guard preserves concurrent markFileEditedForDelta and invalidateReadCacheForFile', () => {
  const tmpDir = makeTempDir('amr-w05-aud344-');
  const prevCache = process.env.TUNNEL_CACHE_DIR;
  process.env.TUNNEL_CACHE_DIR = path.join(tmpDir, '.cache');
  const filePath = path.join(tmpDir, 'module.mjs');
  const content = Array.from({ length: 40 }, (_, i) => `export const line_${i} = ${i};`).join('\n') + '\n';
  fs.writeFileSync(filePath, content, 'utf8');

  try {
    resetReadDedupState();
    const convoId = 'convo-aud344';
    const t0 = 1_700_000_000_000;

    // Initial read populates read-dedup-state.json
    const r1 = checkAndRecordRead({
      filePath,
      workspaceRoot: tmpDir,
      startLine: 1,
      endLine: 40,
      conversationId: convoId,
      stepIdx: 1,
      nowMs: t0,
    });
    assert.equal(r1.allow, true);
    assert.equal(r1.duplicate, false);

    // Case A: Concurrent markFileEditedForDelta runs AFTER unlocked preState read and BEFORE locked updateJsonAtomicSync
    const raceOptsA = {
      filePath,
      workspaceRoot: tmpDir,
      startLine: 1,
      endLine: 40,
      conversationId: convoId,
      stepIdx: 2,
    };
    let injectedA = false;
    Object.defineProperty(raceOptsA, 'nowMs', {
      enumerable: true,
      get() {
        if (!injectedA) {
          injectedA = true;
          markFileEditedForDelta(filePath, tmpDir);
        }
        return t0 + 1000;
      },
    });
    const rRaceA = checkAndRecordRead(raceOptsA);
    assert.equal(rRaceA.allow, true, 'Concurrent edit must NOT be blocked as duplicate');
    assert.equal(rRaceA.duplicate, false);

    const stateAfterA = JSON.parse(fs.readFileSync(path.join(tmpDir, '.cache', 'read-dedup-state.json'), 'utf8'));
    assert.equal(stateAfterA.entries.length, 1);
    assert.equal(stateAfterA.entries[0].editedSinceRead, true, 'editedSinceRead must NOT be cleared by stale fast-path');

    // Reset editedSinceRead cleanly via a fresh read so Case B starts from a valid fast-path entry
    resetReadDedupState();
    checkAndRecordRead({
      filePath,
      workspaceRoot: tmpDir,
      startLine: 1,
      endLine: 40,
      conversationId: convoId,
      stepIdx: 1,
      nowMs: t0,
    });

    // Case B: Concurrent invalidateReadCacheForFile deletes entry AFTER unlocked preState read and BEFORE lock
    const raceOptsB = {
      filePath,
      workspaceRoot: tmpDir,
      startLine: 1,
      endLine: 40,
      conversationId: convoId,
      stepIdx: 2,
    };
    let injectedB = false;
    Object.defineProperty(raceOptsB, 'nowMs', {
      enumerable: true,
      get() {
        if (!injectedB) {
          injectedB = true;
          invalidateReadCacheForFile(filePath, tmpDir);
        }
        return t0 + 1000;
      },
    });
    const rRaceB = checkAndRecordRead(raceOptsB);
    assert.equal(rRaceB.allow, true);
    assert.equal(rRaceB.duplicate, false);

    const stateAfterB = JSON.parse(fs.readFileSync(path.join(tmpDir, '.cache', 'read-dedup-state.json'), 'utf8'));
    assert.equal(stateAfterB.entries.length, 0, 'Stale fast-path must NOT resurrect an invalidated entry');
  } finally {
    if (prevCache === undefined) delete process.env.TUNNEL_CACHE_DIR;
    else process.env.TUNNEL_CACHE_DIR = prevCache;
  }
});
