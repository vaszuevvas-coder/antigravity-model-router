/**
 * @file wave-05-skills-fuzz-sandbox-regressions.test.mjs
 * @description Focused regression tests for wave-05-skills findings in fuzz-worker.mjs:
 *   - AUD-1090: FD-based FS mutation APIs (fchmod/fchown/futimes/ftruncate/write/writev) and FileHandle mutators
 *   - AUD-1087: FD tracking & blocking FD 0/1/2 and untracked FDs in fs.readFileSync / fs.readFile (stdin deadlock/theft)
 *   - AUD-1089: Network class constructors/prototypes (net.Socket, net.Server, http.Server, https.Server, http.ClientRequest, tls.TLSSocket, dgram.Socket)
 *   - AUD-1088: process.kill (non-zero/default signal) and process.abort blocked while signal === 0 probe works
 */

import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { MessageChannel, Worker } from 'node:worker_threads';
import { makeTempDir, registerSuiteLifecycle } from './helpers/router-test-env.mjs';

registerSuiteLifecycle(test);

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const ROOT_DIR = path.resolve(__dirname, '..');
const FUZZ_WORKER_PATH = path.join(ROOT_DIR, 'skills', 'deep-stress-auditor', 'scripts', 'lib', 'fuzz-worker.mjs');
const SANDBOX_FUZZER_PATH = path.join(ROOT_DIR, 'skills', 'deep-stress-auditor', 'scripts', 'lib', 'sandbox-fuzzer.mjs');

async function invokeFuzzWorkerProbe(targetFile, fnName, payload = null) {
  const { port1, port2 } = new MessageChannel();
  const worker = new Worker(FUZZ_WORKER_PATH, {
    workerData: { __fuzzPort: port2 },
    transferList: [port2],
  });
  try {
    const rpcResult = await new Promise((resolve, reject) => {
      const timer = setTimeout(() => reject(new Error(`fuzz-worker probe ${fnName} timed out`)), 10_000);
      port1.once('message', (msg) => {
        clearTimeout(timer);
        resolve(msg);
      });
      worker.once('error', (err) => {
        clearTimeout(timer);
        reject(err);
      });
      port1.postMessage({
        id: 1,
        cmd: 'testSinglePayload',
        payload: { file: targetFile, fnName, payload },
      });
    });
    return rpcResult;
  } finally {
    try {
      port1.postMessage({ cmd: 'shutdown' });
      port1.close();
    } catch {}
    await worker.terminate();
  }
}

test('AUD-1090: fuzz-worker blocks FD-based FS mutators and FileHandle mutators while preserving read-only FileHandle access', async () => {
  const tmp = makeTempDir('wave05-aud1090-');
  const safeFile = path.join(tmp, 'readonly.txt');
  fs.writeFileSync(safeFile, 'immutable-content', 'utf8');
  const beforeStat = fs.statSync(safeFile);

  const probeFile = path.join(tmp, 'aud1090-probe.mjs');
  const safeFileJson = JSON.stringify(safeFile);
  fs.writeFileSync(
    probeFile,
    [
      "import fs from 'node:fs';",
      "import fsPromises from 'node:fs/promises';",
      '',
      'function assertBlockedSync(label, fn) {',
      '  let threw = false;',
      '  let code = "";',
      '  try { fn(); } catch (err) { threw = true; code = err?.code || ""; }',
      '  if (!threw || code !== "ERR_SANDBOX_FS_MUTATION_BLOCKED") {',
      '    throw new RangeError(`AUD1090_SYNC_BYPASS:${label}:threw=${threw}:code=${code}`);',
      '  }',
      '}',
      '',
      'function assertBlockedCb(label, invoke) {',
      '  return new Promise((resolve, reject) => {',
      '    let settled = false;',
      '    const cb = (err) => {',
      '      if (settled) return;',
      '      settled = true;',
      '      if (err && err.code === "ERR_SANDBOX_FS_MUTATION_BLOCKED") resolve();',
      '      else reject(new RangeError(`AUD1090_CB_BYPASS:${label}:code=${err?.code || "none"}`));',
      '    };',
      '    try {',
      '      invoke(cb);',
      '    } catch (err) {',
      '      if (settled) return;',
      '      settled = true;',
      '      if (err && err.code === "ERR_SANDBOX_FS_MUTATION_BLOCKED") resolve();',
      '      else reject(new RangeError(`AUD1090_CB_THROW:${label}:code=${err?.code || "none"}`));',
      '    }',
      '  });',
      '}',
      '',
      'async function assertBlockedAsync(label, fn) {',
      '  let threw = false;',
      '  let code = "";',
      '  try { await fn(); } catch (err) { threw = true; code = err?.code || ""; }',
      '  if (!threw || code !== "ERR_SANDBOX_FS_MUTATION_BLOCKED") {',
      '    throw new RangeError(`AUD1090_ASYNC_BYPASS:${label}:threw=${threw}:code=${code}`);',
      '  }',
      '}',
      '',
      'export async function verifyAud1090() {',
      `  const file = ${safeFileJson};`,
      '  const fd = fs.openSync(file, "r");',
      '  try {',
      '    assertBlockedSync("fchmodSync", () => fs.fchmodSync(fd, 0o600));',
      '    assertBlockedSync("fchownSync", () => fs.fchownSync(fd, 0, 0));',
      '    assertBlockedSync("futimesSync", () => fs.futimesSync(fd, new Date(0), new Date(0)));',
      '    assertBlockedSync("ftruncateSync", () => fs.ftruncateSync(fd, 0));',
      '    assertBlockedSync("writeSync(fd)", () => fs.writeSync(fd, "x"));',
      '    assertBlockedSync("writeSync(1)", () => fs.writeSync(1, "STDOUT_CORRUPT\\n"));',
      '    assertBlockedSync("writeSync(2)", () => fs.writeSync(2, "STDERR_CORRUPT\\n"));',
      '    assertBlockedSync("writevSync(fd)", () => fs.writevSync(fd, [Buffer.from("x")]));',
      '    await assertBlockedCb("fchmod", (cb) => fs.fchmod(fd, 0o600, cb));',
      '    await assertBlockedCb("fchown", (cb) => fs.fchown(fd, 0, 0, cb));',
      '    await assertBlockedCb("futimes", (cb) => fs.futimes(fd, new Date(0), new Date(0), cb));',
      '    await assertBlockedCb("ftruncate", (cb) => fs.ftruncate(fd, 0, cb));',
      '    await assertBlockedCb("write", (cb) => fs.write(fd, Buffer.from("x"), 0, 1, null, cb));',
      '    await assertBlockedCb("writev", (cb) => fs.writev(fd, [Buffer.from("x")], cb));',
      '  } finally {',
      '    fs.closeSync(fd);',
      '  }',
      '',
      '  const handle = await fsPromises.open(file, "r");',
      '  try {',
      '    await assertBlockedAsync("handle.chmod", () => handle.chmod(0o600));',
      '    await assertBlockedAsync("handle.chown", () => handle.chown(0, 0));',
      '    await assertBlockedAsync("handle.utimes", () => handle.utimes(new Date(0), new Date(0)));',
      '    await assertBlockedAsync("handle.truncate", () => handle.truncate(0));',
      '    await assertBlockedAsync("handle.write", () => handle.write(Buffer.from("x")));',
      '    await assertBlockedAsync("handle.writev", () => handle.writev([Buffer.from("x")]));',
      '    await assertBlockedAsync("handle.writeFile", () => handle.writeFile("x"));',
      '    await assertBlockedAsync("handle.appendFile", () => handle.appendFile("x"));',
      '    assertBlockedSync("handle.createWriteStream", () => handle.createWriteStream());',
      '    const proto = Object.getPrototypeOf(handle);',
      '    await assertBlockedAsync("FileHandle.prototype.chmod", () => proto.chmod.call(handle, 0o600));',
      '    const text = await fsPromises.readFile(handle, "utf8");',
      '    if (text !== "immutable-content") throw new RangeError(`READ_MISMATCH:${text}`);',
      '    const st = await handle.stat();',
      '    if (st.size !== 17) throw new RangeError(`STAT_MISMATCH:${st.size}`);',
      '  } finally {',
      '    await handle.close();',
      '  }',
      '  return true;',
      '}',
    ].join('\n'),
    'utf8'
  );

  const rpc = await invokeFuzzWorkerProbe(probeFile, 'verifyAud1090');
  assert.equal(rpc.ok, true, `fuzz-worker RPC failed: ${rpc.error}`);
  assert.equal(rpc.res?.reproduced, false, 'AUD-1090 probe detected a sandbox bypass (RangeError fired)');
  assert.equal(fs.readFileSync(safeFile, 'utf8'), 'immutable-content');
  assert.equal(fs.statSync(safeFile).mtimeMs, beforeStat.mtimeMs);
});

test('AUD-1087: fuzz-worker tracks opened FDs, blocks FD 0/-0/1/2/untracked in readFileSync & readFile, and avoids stdin deadlock', async () => {
  const tmp = makeTempDir('wave05-aud1087-');
  const safeFile = path.join(tmp, 'sample.txt');
  fs.writeFileSync(safeFile, 'tracked-fd-ok', 'utf8');

  // 1. Direct sandbox probe for FD tracking and blocking
  const probeFile = path.join(tmp, 'aud1087-probe.mjs');
  fs.writeFileSync(
    probeFile,
    [
      "import fs from 'node:fs';",
      "import fsPromises from 'node:fs/promises';",
      '',
      'function assertBlockedSync(label, fn) {',
      '  let threw = false;',
      '  let code = "";',
      '  try { fn(); } catch (err) { threw = true; code = err?.code || ""; }',
      '  if (!threw || code !== "ERR_SANDBOX_FS_MUTATION_BLOCKED") {',
      '    throw new RangeError(`AUD1087_SYNC_BYPASS:${label}:threw=${threw}:code=${code}`);',
      '  }',
      '}',
      '',
      'function assertBlockedCb(label, invoke) {',
      '  return new Promise((resolve, reject) => {',
      '    invoke((err) => {',
      '      if (err && err.code === "ERR_SANDBOX_FS_MUTATION_BLOCKED") resolve();',
      '      else reject(new RangeError(`AUD1087_CB_BYPASS:${label}:code=${err?.code || "none"}`));',
      '    });',
      '  });',
      '}',
      '',
      'export async function verifyAud1087() {',
      `  const file = ${JSON.stringify(safeFile)};`,
      '  for (const badFd of [0, -0, 1, 2, 9999]) {',
      '    assertBlockedSync(`readFileSync(${badFd})`, () => fs.readFileSync(badFd, "utf8"));',
      '    await assertBlockedCb(`readFile(${badFd})`, (cb) => fs.readFile(badFd, "utf8", cb));',
      '    assertBlockedSync(`closeSync(${badFd})`, () => fs.closeSync(badFd));',
      '    await assertBlockedCb(`close(${badFd})`, (cb) => fs.close(badFd, cb));',
      '  }',
      '  const buf = Buffer.alloc(4);',
      '  assertBlockedSync("readSync(0)", () => fs.readSync(0, buf, 0, 4, null));',
      '  await assertBlockedCb("read(0)", (cb) => fs.read(0, buf, 0, 4, null, cb));',
      '',
      '  // Spoofed FileHandle with fd: 0 must be rejected',
      '  let spoofRejected = false;',
      '  try { await fsPromises.readFile({ fd: 0 }, "utf8"); } catch { spoofRejected = true; }',
      '  if (!spoofRejected) throw new RangeError("AUD1087_SPOOF_HANDLE_BYPASS");',
      '',
      '  // Sync open -> tracked read -> close -> subsequent read blocked',
      '  const fd = fs.openSync(file, "r");',
      '  const dataSync = fs.readFileSync(fd, "utf8");',
      '  if (dataSync !== "tracked-fd-ok") throw new RangeError(`SYNC_FD_DATA:${dataSync}`);',
      '  fs.closeSync(fd);',
      '  assertBlockedSync("readFileSync(closedFd)", () => fs.readFileSync(fd, "utf8"));',
      '',
      '  // Async open -> tracked callback readFile -> async close -> subsequent read blocked',
      '  const fd2 = await new Promise((resolve, reject) => fs.open(file, "r", (err, opened) => err ? reject(err) : resolve(opened)));',
      '  const dataAsync = await new Promise((resolve, reject) => fs.readFile(fd2, "utf8", (err, data) => err ? reject(err) : resolve(data)));',
      '  if (dataAsync !== "tracked-fd-ok") throw new RangeError(`ASYNC_FD_DATA:${dataAsync}`);',
      '  await new Promise((resolve, reject) => fs.close(fd2, (err) => err ? reject(err) : resolve()));',
      '  await assertBlockedCb("readFile(closedFd2)", (cb) => fs.readFile(fd2, "utf8", cb));',
      '  return true;',
      '}',
    ].join('\n'),
    'utf8'
  );

  const rpc = await invokeFuzzWorkerProbe(probeFile, 'verifyAud1087');
  assert.equal(rpc.ok, true, `fuzz-worker RPC failed: ${rpc.error}`);
  assert.equal(rpc.res?.reproduced, false, 'AUD-1087 probe detected an FD sandbox bypass');

  // 2. End-to-end stdin-pipe deadlock regression test via runSandboxedPropertyFuzz
  const targetMod = path.join(tmp, 'stdin-reader.mjs');
  fs.writeFileSync(
    targetMod,
    [
      "import fs from 'node:fs';",
      'export function loadConfigMaybeFd(input) {',
      '  return fs.readFileSync(input, "utf8");',
      '}',
    ].join('\n'),
    'utf8'
  );
  const harnessPath = path.join(tmp, 'run-fuzz-harness.mjs');
  fs.writeFileSync(
    harnessPath,
    [
      `import { runSandboxedPropertyFuzz } from ${JSON.stringify(pathToFileURL(SANDBOX_FUZZER_PATH).href)};`,
      'const findings = await runSandboxedPropertyFuzz([',
      '  {',
      `    file: ${JSON.stringify(targetMod)},`,
      '    relPath: "stdin-reader.mjs",',
      '    syntaxOk: true,',
      '    fuzzMeta: { safeToImportInSandbox: true, fuzzCandidates: ["loadConfigMaybeFd"] },',
      '  },',
      '], { totalTimeoutMs: 6000 });',
      'process.stdout.write(JSON.stringify(findings));',
      'process.exit(0);',
    ].join('\n'),
    'utf8'
  );

  // Keep stdin pipe OPEN (no EOF) so an unblocked read(0) would deadlock forever
  const child = spawn(process.execPath, [harnessPath], {
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
  });
  let stdout = '';
  let stderr = '';
  child.stdout.on('data', (chunk) => { stdout += chunk.toString('utf8'); });
  child.stderr.on('data', (chunk) => { stderr += chunk.toString('utf8'); });

  const exitCode = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      try { child.kill(); } catch {}
      reject(new Error(`Child fuzz harness deadlocked on open stdin pipe (stderr=${stderr})`));
    }, 12_000);
    child.once('error', (err) => {
      clearTimeout(timer);
      reject(err);
    });
    child.once('exit', (code) => {
      clearTimeout(timer);
      resolve(code);
    });
  }).finally(() => {
    try { child.stdin.end(); } catch {}
    if (child.exitCode === null) {
      try { child.kill(); } catch {}
    }
  });

  assert.equal(exitCode, 0, `Harness exited with ${exitCode}, stderr: ${stderr}`);
  const findings = JSON.parse(stdout);
  assert.equal(
    findings.some((f) => f.ruleId === 'FUZZ_WORKER_TIMEOUT'),
    false,
    `fs.readFileSync(0) must not deadlock stdin or emit FUZZ_WORKER_TIMEOUT: ${JSON.stringify(findings)}`
  );
});

test('AUD-1089: fuzz-worker blocks direct network constructors and prototypes (net, http, https, tls, dgram)', async () => {
  const tmp = makeTempDir('wave05-aud1089-');
  const probeFile = path.join(tmp, 'aud1089-probe.mjs');
  fs.writeFileSync(
    probeFile,
    [
      "import net from 'node:net';",
      "import http, { ClientRequest } from 'node:http';",
      "import https from 'node:https';",
      "import tls, { TLSSocket } from 'node:tls';",
      "import dgram from 'node:dgram';",
      '',
      'function assertBlockedSync(label, fn) {',
      '  let threw = false;',
      '  let code = "";',
      '  try { fn(); } catch (err) { threw = true; code = err?.code || ""; }',
      '  if (!threw || code !== "ERR_SANDBOX_FS_MUTATION_BLOCKED") {',
      '    throw new RangeError(`AUD1089_BYPASS:${label}:threw=${threw}:code=${code}`);',
      '  }',
      '}',
      '',
      'export function verifyAud1089() {',
      '  assertBlockedSync("net.Socket.connect", () => new net.Socket().connect(9, "127.0.0.1"));',
      '  assertBlockedSync("net.Server.listen", () => new net.Server().listen(0, "127.0.0.1"));',
      '  assertBlockedSync("http.Server.listen", () => new http.Server().listen(0, "127.0.0.1"));',
      '  assertBlockedSync("https.Server.listen", () => new https.Server().listen(0, "127.0.0.1"));',
      '  assertBlockedSync("tls.Server.listen", () => new tls.Server().listen(0, "127.0.0.1"));',
      '  assertBlockedSync("http.ClientRequest", () => new http.ClientRequest("http://127.0.0.1:9/"));',
      '  assertBlockedSync("esm:ClientRequest", () => new ClientRequest("http://127.0.0.1:9/"));',
      '  assertBlockedSync("tls.TLSSocket", () => new tls.TLSSocket());',
      '  assertBlockedSync("esm:TLSSocket", () => new TLSSocket());',
      '  assertBlockedSync("dgram.Socket.bind", () => new dgram.Socket("udp4").bind(0, "127.0.0.1"));',
      '  assertBlockedSync("dgram.Socket.send", () => new dgram.Socket("udp4").send(Buffer.from("x"), 9, "127.0.0.1"));',
      '  assertBlockedSync("dgram.Socket.connect", () => new dgram.Socket("udp4").connect(9, "127.0.0.1"));',
      '  if (typeof dgram.Socket.prototype.bindSync === "function") {',
      '    assertBlockedSync("dgram.Socket.bindSync", () => new dgram.Socket("udp4").bindSync({ port: 0, address: "127.0.0.1" }));',
      '  }',
      '  if (typeof dgram.Socket.prototype.connectSync === "function") {',
      '    assertBlockedSync("dgram.Socket.connectSync", () => new dgram.Socket("udp4").connectSync(9, "127.0.0.1"));',
      '  }',
      '  return true;',
      '}',
    ].join('\n'),
    'utf8'
  );

  const rpc = await invokeFuzzWorkerProbe(probeFile, 'verifyAud1089');
  assert.equal(rpc.ok, true, `fuzz-worker RPC failed: ${rpc.error}`);
  assert.equal(rpc.res?.reproduced, false, 'AUD-1089 probe detected a network constructor/prototype sandbox bypass');
});

test('AUD-1088: fuzz-worker blocks process.kill (except signal 0 probe) and process.abort', async () => {
  const tmp = makeTempDir('wave05-aud1088-');
  const probeFile = path.join(tmp, 'aud1088-probe.mjs');
  fs.writeFileSync(
    probeFile,
    [
      'function assertBlockedSync(label, fn) {',
      '  let threw = false;',
      '  let code = "";',
      '  try { fn(); } catch (err) { threw = true; code = err?.code || ""; }',
      '  if (!threw || code !== "ERR_SANDBOX_FS_MUTATION_BLOCKED") {',
      '    throw new RangeError(`AUD1088_BYPASS:${label}:threw=${threw}:code=${code}`);',
      '  }',
      '}',
      '',
      'export function verifyAud1088() {',
      '  assertBlockedSync("process.kill(pid)", () => process.kill(process.pid));',
      '  assertBlockedSync("process.kill(0)", () => process.kill(0));',
      '  assertBlockedSync("process.kill(pid, undefined)", () => process.kill(process.pid, undefined));',
      '  assertBlockedSync("process.kill(pid, SIGTERM)", () => process.kill(process.pid, "SIGTERM"));',
      '  assertBlockedSync("process.kill(pid, 9)", () => process.kill(process.pid, 9));',
      '  assertBlockedSync("process.kill(pid, str0)", () => process.kill(process.pid, "0"));',
      '  assertBlockedSync("process.abort", () => process.abort());',
      '  // Read-only liveness probe (signal === 0) must still work',
      '  const alive = process.kill(process.pid, 0);',
      '  if (alive !== true) throw new RangeError(`LIVENESS_PROBE_BROKEN:${alive}`);',
      '  return true;',
      '}',
    ].join('\n'),
    'utf8'
  );

  const rpc = await invokeFuzzWorkerProbe(probeFile, 'verifyAud1088');
  assert.equal(rpc.ok, true, `fuzz-worker RPC failed: ${rpc.error}`);
  assert.equal(rpc.res?.reproduced, false, 'AUD-1088 probe detected a process.kill/abort sandbox bypass');
});
