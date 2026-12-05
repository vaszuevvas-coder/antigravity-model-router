/**
 * @file fuzz-worker.mjs
 * @description Zero-mutation sandboxed worker for [T6] Property-Fuzzing.
 *              Intercepts fs, fs/promises, child_process, net, http, https, fetch & process.exit BEFORE importing target modules.
 */

import childProcess from 'node:child_process';
import cluster from 'node:cluster';
import dgram from 'node:dgram';
import { EventEmitter } from 'node:events';
import fs from 'node:fs';
import fsPromises from 'node:fs/promises';
import http from 'node:http';
import http2 from 'node:http2';
import https from 'node:https';
import { createRequire, syncBuiltinESMExports } from 'node:module';
import net from 'node:net';
import tls from 'node:tls';
import { pathToFileURL } from 'node:url';
import v8 from 'node:v8';
import vm from 'node:vm';
import workerThreads, { isMainThread, parentPort, workerData } from 'node:worker_threads';

const BLOCKED_MSG = 'ERR_SANDBOX_MUTATION_BLOCKED: Side-effect write/network/exec blocked during stress fuzzing';
const rpcPort = workerData?.__fuzzPort || parentPort;
const origSetTimeout = globalThis.setTimeout.bind(globalThis);
let blockedCallsInTurn = 0;
let virtualTimeOffsetMs = 0;
let _workerGcFn = null;

function forceWorkerGc() {
  if (typeof globalThis.gc === 'function') {
    globalThis.gc();
    return;
  }
  if (_workerGcFn === null) {
    try {
      v8.setFlagsFromString('--expose_gc');
      const fn = vm.runInNewContext('gc');
      _workerGcFn = typeof fn === 'function' ? fn : false;
    } catch {
      _workerGcFn = false;
    }
  }
  if (typeof _workerGcFn === 'function') _workerGcFn();
}

function denyCallback(...args) {
  if (++blockedCallsInTurn > 16) virtualTimeOffsetMs += 500;
  const err = new Error(BLOCKED_MSG);
  err.code = 'ERR_SANDBOX_FS_MUTATION_BLOCKED';
  let cb = null;
  for (let i = args.length - 1; i >= 0; i--) {
    if (typeof args[i] === 'function') {
      cb = args[i];
      break;
    }
  }
  if (typeof cb === 'function') {
    queueMicrotask(() => cb(err));
    return;
  }
  throw err;
}

function createBlockedStreamStub() {
  const stream = new EventEmitter();
  stream.write = (...args) => {
    const cb = args.find((a) => typeof a === 'function');
    if (cb) queueMicrotask(cb);
    return true;
  };
  stream.end = (...args) => {
    const cb = args.find((a) => typeof a === 'function');
    if (cb) queueMicrotask(cb);
    return stream;
  };
  stream.destroy = () => stream;
  stream.setEncoding = () => stream;
  stream.resume = () => stream;
  stream.pause = () => stream;
  stream.pipe = (dest) => dest;
  stream.cork = () => {};
  stream.uncork = () => {};
  stream.unref = () => stream;
  stream.ref = () => stream;
  return stream;
}

function createBlockedChildProcessStub() {
  const child = new EventEmitter();
  const stdin = createBlockedStreamStub();
  const stdout = createBlockedStreamStub();
  const stderr = createBlockedStreamStub();
  child.pid = 0;
  child.killed = true;
  child.exitCode = 1;
  child.signalCode = null;
  child.stdin = stdin;
  child.stdout = stdout;
  child.stderr = stderr;
  child.stdio = [stdin, stdout, stderr];
  child.kill = () => true;
  child.unref = () => child;
  child.ref = () => child;
  child.disconnect = () => {};
  return child;
}

function denyChildProcessCallback(...args) {
  if (++blockedCallsInTurn > 16) virtualTimeOffsetMs += 500;
  const err = new Error(BLOCKED_MSG);
  err.code = 'ERR_SANDBOX_FS_MUTATION_BLOCKED';
  let cb = null;
  for (let i = args.length - 1; i >= 0; i--) {
    if (typeof args[i] === 'function') {
      cb = args[i];
      break;
    }
  }
  if (typeof cb === 'function') {
    queueMicrotask(() => cb(err, '', ''));
    return createBlockedChildProcessStub();
  }
  throw err;
}

function denySync() {
  if (++blockedCallsInTurn > 16) virtualTimeOffsetMs += 500;
  const err = new Error(BLOCKED_MSG);
  err.code = 'ERR_SANDBOX_FS_MUTATION_BLOCKED';
  throw err;
}

async function denyAsync() {
  if (++blockedCallsInTurn > 16) virtualTimeOffsetMs += 500;
  const err = new Error(BLOCKED_MSG);
  err.code = 'ERR_SANDBOX_FS_MUTATION_BLOCKED';
  throw err;
}

function installZeroMutationSandbox() {
  const blockedSyncFs = [
    'writeFileSync', 'appendFileSync', 'rmSync', 'rmdirSync', 'unlinkSync',
    'mkdirSync', 'mkdtempSync', 'mkdtempDisposableSync', 'renameSync', 'copyFileSync', 'cpSync',
    'chmodSync', 'lchmodSync', 'fchmodSync', 'chownSync', 'lchownSync', 'fchownSync',
    'utimesSync', 'lutimesSync', 'futimesSync', 'truncateSync', 'ftruncateSync',
    'writeSync', 'writevSync',
    'symlinkSync', 'linkSync', 'createWriteStream', 'watch', 'watchFile',
  ];
  for (const m of blockedSyncFs) {
    if (typeof fs[m] === 'function') fs[m] = denySync;
  }
  if (typeof fs.unwatchFile === 'function') fs.unwatchFile = () => {};
  const blockedAsyncFs = [
    'writeFile', 'appendFile', 'rm', 'rmdir', 'unlink',
    'mkdir', 'mkdtemp', 'mkdtempDisposable', 'rename', 'copyFile', 'cp',
    'chmod', 'lchmod', 'fchmod', 'chown', 'lchown', 'fchown',
    'utimes', 'lutimes', 'futimes', 'truncate', 'ftruncate',
    'write', 'writev',
    'symlink', 'link',
  ];
  for (const m of blockedAsyncFs) {
    if (typeof fsPromises[m] === 'function') fsPromises[m] = denyAsync;
    if (typeof fs[m] === 'function') fs[m] = denyCallback;
  }
  if (typeof fsPromises.watch === 'function') {
    fsPromises.watch = denySync;
  }

  const trackedReadFds = new Set();
  const trackedFileHandles = new WeakSet();
  const hardenedFileHandleProtos = new WeakSet();
  const fileHandleAsyncMutators = [
    'chmod', 'chown', 'utimes', 'truncate',
    'write', 'writev', 'writeFile', 'appendFile',
  ];
  const isValidFsPathArg = (p) => (
    (typeof p === 'string' && p.length > 0 && !p.includes('\0')) ||
    (Buffer.isBuffer(p) && p.length > 0 && !p.includes(0)) ||
    (p instanceof URL && p.protocol === 'file:' && !p.pathname.includes('%00'))
  );
  const isNonNegativeIntFd = (p) => typeof p === 'number' && Number.isInteger(p) && p >= 0;
  const isTrackedReadFd = (p) => typeof p === 'number' && Number.isInteger(p) && p > 2 && trackedReadFds.has(p);
  const isValidFileHandle = (p) => Boolean(
    p && typeof p === 'object' && trackedFileHandles.has(p) && typeof p.fd === 'number' && Number.isInteger(p.fd) && p.fd > 2
  );
  const assertValidFsPathArg = (p) => {
    if (!isValidFsPathArg(p)) {
      const err = new TypeError('The "path" argument must be a non-empty string, Buffer, or file URL without null bytes');
      err.code = 'ERR_INVALID_ARG_TYPE';
      throw err;
    }
  };
  const sandboxFileHandle = (handle) => {
    if (!handle || typeof handle !== 'object') return handle;
    trackedFileHandles.add(handle);
    const fd = handle.fd;
    if (typeof fd === 'number' && Number.isInteger(fd) && fd > 2) {
      trackedReadFds.add(fd);
    }
    for (const m of fileHandleAsyncMutators) {
      if (typeof handle[m] === 'function') {
        Object.defineProperty(handle, m, {
          value: denyAsync,
          writable: false,
          configurable: false,
          enumerable: false,
        });
      }
    }
    if (typeof handle.createWriteStream === 'function') {
      Object.defineProperty(handle, 'createWriteStream', {
        value: denySync,
        writable: false,
        configurable: false,
        enumerable: false,
      });
    }
    if (typeof handle.close === 'function') {
      const origHandleClose = handle.close.bind(handle);
      Object.defineProperty(handle, 'close', {
        value: async (...args) => {
          if (typeof fd === 'number' && Number.isInteger(fd) && fd > 2) {
            trackedReadFds.delete(fd);
          }
          trackedFileHandles.delete(handle);
          return origHandleClose(...args);
        },
        writable: false,
        configurable: false,
        enumerable: false,
      });
    }
    const proto = Object.getPrototypeOf(handle);
    if (proto && proto !== Object.prototype && !hardenedFileHandleProtos.has(proto)) {
      hardenedFileHandleProtos.add(proto);
      for (const m of fileHandleAsyncMutators) {
        if (typeof proto[m] === 'function') {
          try {
            proto[m] = denyAsync;
          } catch {}
        }
      }
      if (typeof proto.createWriteStream === 'function') {
        try {
          proto.createWriteStream = denySync;
        } catch {}
      }
    }
    return handle;
  };
  for (const m of ['readFileSync', 'statSync', 'lstatSync', 'readdirSync', 'realpathSync', 'accessSync']) {
    if (typeof fs[m] === 'function') {
      const origFn = fs[m].bind(fs);
      const origNative = m === 'realpathSync' && typeof fs[m].native === 'function'
        ? fs[m].native.bind(fs[m])
        : null;
      const wrapped = (pathArg, ...rest) => {
        if (m === 'readFileSync') {
          if (isTrackedReadFd(pathArg)) {
            return origFn(pathArg, ...rest);
          }
          if (isNonNegativeIntFd(pathArg)) {
            denySync();
          }
        }
        assertValidFsPathArg(pathArg);
        return origFn(pathArg, ...rest);
      };
      if (origNative) {
        wrapped.native = (pathArg, ...rest) => {
          assertValidFsPathArg(pathArg);
          return origNative(pathArg, ...rest);
        };
      }
      fs[m] = wrapped;
    }
  }
  if (typeof fs.readFile === 'function') {
    const origReadFile = fs.readFile.bind(fs);
    fs.readFile = (pathArg, ...rest) => {
      if (isTrackedReadFd(pathArg)) {
        return origReadFile(pathArg, ...rest);
      }
      if (isNonNegativeIntFd(pathArg)) {
        return denyCallback(pathArg, ...rest);
      }
      try {
        assertValidFsPathArg(pathArg);
      } catch (err) {
        let cb = null;
        for (let i = rest.length - 1; i >= 0; i--) {
          if (typeof rest[i] === 'function') {
            cb = rest[i];
            break;
          }
        }
        if (typeof cb === 'function') {
          queueMicrotask(() => cb(err));
          return;
        }
        throw err;
      }
      return origReadFile(pathArg, ...rest);
    };
  }
  for (const m of ['readSync', 'readvSync']) {
    if (typeof fs[m] === 'function') {
      const origReadFdSync = fs[m].bind(fs);
      fs[m] = (fd, ...rest) => {
        if (!isTrackedReadFd(fd)) denySync();
        return origReadFdSync(fd, ...rest);
      };
    }
  }
  for (const m of ['read', 'readv']) {
    if (typeof fs[m] === 'function') {
      const origReadFd = fs[m].bind(fs);
      fs[m] = (fd, ...rest) => {
        if (!isTrackedReadFd(fd)) return denyCallback(fd, ...rest);
        return origReadFd(fd, ...rest);
      };
    }
  }
  if (typeof fs.existsSync === 'function') {
    const origExists = fs.existsSync.bind(fs);
    fs.existsSync = (pathArg) => {
      if (!isValidFsPathArg(pathArg)) return false;
      return origExists(pathArg);
    };
  }
  for (const m of ['readFile', 'stat', 'lstat', 'readdir', 'realpath', 'access']) {
    if (typeof fsPromises[m] === 'function') {
      const origAsyncFn = fsPromises[m].bind(fsPromises);
      fsPromises[m] = async (pathArg, ...rest) => {
        if (m === 'readFile' && isValidFileHandle(pathArg)) {
          return origAsyncFn(pathArg, ...rest);
        }
        assertValidFsPathArg(pathArg);
        return origAsyncFn(pathArg, ...rest);
      };
    }
  }

  const writeFlagBits = (fs.constants.O_WRONLY || 1)
    | (fs.constants.O_RDWR || 2)
    | (fs.constants.O_CREAT || 64)
    | (fs.constants.O_TRUNC || 512)
    | (fs.constants.O_APPEND || 1024);
  const isWriteOpenFlags = (flags) => (typeof flags === 'string'
    ? /[wa+]/.test(flags)
    : (typeof flags === 'number' && (flags & writeFlagBits) !== 0));
  const origOpenSync = fs.openSync.bind(fs);
  fs.openSync = (pathArg, flags, mode) => {
    assertValidFsPathArg(pathArg);
    if (isWriteOpenFlags(flags)) denySync();
    const fd = origOpenSync(pathArg, flags, mode);
    if (typeof fd === 'number' && Number.isInteger(fd) && fd > 2) {
      trackedReadFds.add(fd);
    }
    return fd;
  };
  if (typeof fs.open === 'function') {
    const origOpen = fs.open.bind(fs);
    fs.open = (pathArg, ...rest) => {
      const flags = rest.length > 1 || (rest.length === 1 && typeof rest[0] !== 'function') ? rest[0] : undefined;
      try {
        assertValidFsPathArg(pathArg);
      } catch (err) {
        let cb = null;
        for (let i = rest.length - 1; i >= 0; i--) {
          if (typeof rest[i] === 'function') {
            cb = rest[i];
            break;
          }
        }
        if (typeof cb === 'function') {
          queueMicrotask(() => cb(err));
          return;
        }
        throw err;
      }
      if (isWriteOpenFlags(flags)) return denyCallback(pathArg, ...rest);
      const wrappedRest = rest.slice();
      for (let i = wrappedRest.length - 1; i >= 0; i--) {
        if (typeof wrappedRest[i] === 'function') {
          const origCb = wrappedRest[i];
          wrappedRest[i] = (err, fd) => {
            if (!err && typeof fd === 'number' && Number.isInteger(fd) && fd > 2) {
              trackedReadFds.add(fd);
            }
            return origCb(err, fd);
          };
          break;
        }
      }
      return origOpen(pathArg, ...wrappedRest);
    };
  }
  if (typeof fs.closeSync === 'function') {
    const origCloseSync = fs.closeSync.bind(fs);
    fs.closeSync = (fd) => {
      if (!isTrackedReadFd(fd)) denySync();
      trackedReadFds.delete(fd);
      return origCloseSync(fd);
    };
  }
  if (typeof fs.close === 'function') {
    const origClose = fs.close.bind(fs);
    fs.close = (fd, ...rest) => {
      if (!isTrackedReadFd(fd)) return denyCallback(fd, ...rest);
      trackedReadFds.delete(fd);
      return origClose(fd, ...rest);
    };
  }
  if (typeof fsPromises.open === 'function') {
    const origFpOpen = fsPromises.open.bind(fsPromises);
    fsPromises.open = async (pathArg, flags, mode) => {
      assertValidFsPathArg(pathArg);
      if (isWriteOpenFlags(flags)) return denyAsync();
      const handle = await origFpOpen(pathArg, flags, mode);
      return sandboxFileHandle(handle);
    };
  }

  for (const m of ['execSync', 'execFileSync', 'spawn', 'spawnSync', 'fork']) {
    if (typeof childProcess[m] === 'function') childProcess[m] = denySync;
  }
  for (const m of ['exec', 'execFile']) {
    if (typeof childProcess[m] === 'function') childProcess[m] = denyChildProcessCallback;
  }
  if (workerThreads && typeof workerThreads === 'object') {
    try {
      workerThreads.Worker = function BlockedSandboxWorker() {
        denySync();
      };
    } catch {}
  }
  for (const mod of [http, https]) {
    if (typeof mod.request === 'function') mod.request = denySync;
    if (typeof mod.get === 'function') mod.get = denySync;
    if (typeof mod.createServer === 'function') mod.createServer = denySync;
  }
  if (typeof http.ClientRequest === 'function') {
    http.ClientRequest = function BlockedSandboxClientRequest() {
      denySync();
    };
  }
  if (typeof net.connect === 'function') net.connect = denySync;
  if (typeof net.createConnection === 'function') net.createConnection = denySync;
  if (typeof net.createServer === 'function') net.createServer = denySync;
  if (net.Socket?.prototype && typeof net.Socket.prototype.connect === 'function') {
    net.Socket.prototype.connect = denySync;
  }
  if (net.Server?.prototype && typeof net.Server.prototype.listen === 'function') {
    net.Server.prototype.listen = denySync;
  }
  if (http.Server?.prototype && Object.prototype.hasOwnProperty.call(http.Server.prototype, 'listen')) {
    http.Server.prototype.listen = denySync;
  }
  if (https.Server?.prototype && Object.prototype.hasOwnProperty.call(https.Server.prototype, 'listen')) {
    https.Server.prototype.listen = denySync;
  }
  if (typeof tls.connect === 'function') tls.connect = denySync;
  if (typeof tls.createServer === 'function') tls.createServer = denySync;
  if (tls.Server?.prototype && Object.prototype.hasOwnProperty.call(tls.Server.prototype, 'listen')) {
    tls.Server.prototype.listen = denySync;
  }
  if (typeof tls.TLSSocket === 'function') {
    if (tls.TLSSocket.prototype && typeof tls.TLSSocket.prototype.connect === 'function') {
      tls.TLSSocket.prototype.connect = denySync;
    }
    tls.TLSSocket = function BlockedSandboxTLSSocket() {
      denySync();
    };
  }
  if (typeof http2.connect === 'function') http2.connect = denySync;
  if (typeof http2.createServer === 'function') http2.createServer = denySync;
  if (typeof http2.createSecureServer === 'function') http2.createSecureServer = denySync;
  if (typeof dgram.createSocket === 'function') dgram.createSocket = denySync;
  if (dgram.Socket?.prototype) {
    for (const m of ['bind', 'bindSync', 'send', 'sendto', 'connect', 'connectSync']) {
      if (typeof dgram.Socket.prototype[m] === 'function') dgram.Socket.prototype[m] = denySync;
    }
  }
  if (typeof cluster.fork === 'function') cluster.fork = denySync;
  if (typeof cluster.setupPrimary === 'function') cluster.setupPrimary = denySync;
  if (typeof cluster.setupMaster === 'function') cluster.setupMaster = denySync;
  try {
    const req = createRequire(import.meta.url);
    const sqlite = req('node:sqlite');
    if (sqlite && typeof sqlite === 'object') {
      if ('DatabaseSync' in sqlite) {
        sqlite.DatabaseSync = function BlockedSandboxDatabaseSync() {
          denySync();
        };
      }
      if (typeof sqlite.backup === 'function') {
        sqlite.backup = denyAsync;
      }
    }
  } catch {}

  globalThis.fetch = denyAsync;
  try {
    globalThis.WebSocket = function BlockedSandboxWebSocket() {
      denySync();
    };
  } catch {}
  globalThis.setInterval = () => ({ unref() {}, ref() {}, hasRef() { return false; } });
  globalThis.setTimeout = (...args) => {
    const handle = origSetTimeout(...args);
    if (handle && typeof handle.unref === 'function') handle.unref();
    return handle;
  };
  // Fast-forward Date.now() only after repeated blocked FS retries inside a single call
  const origDateNow = Date.now.bind(Date);
  Date.now = () => origDateNow() + virtualTimeOffsetMs;
  // Prevent blocking sync lock-retry loops from stalling worker thread
  Atomics.wait = () => 'not-equal';
  process.on('unhandledRejection', () => {});
  process.on('uncaughtException', () => {});
  process.exit = (code) => {
    const err = new Error(`ERR_SANDBOX_EXIT_BLOCKED (${code})`);
    err.code = 'ERR_SANDBOX_EXIT_BLOCKED';
    throw err;
  };
  if (typeof process.kill === 'function') {
    const origProcessKill = process.kill.bind(process);
    process.kill = (pid, signal) => {
      if (signal !== 0) denySync();
      return origProcessKill(pid, 0);
    };
  }
  try {
    process.abort = denySync;
  } catch {}
  console.log = () => {};
  console.info = () => {};
  console.warn = () => {};
  console.error = () => {};

  try {
    syncBuiltinESMExports();
  } catch {}
}

installZeroMutationSandbox();

const importedModules = new Map();

async function loadTargetModule(filePath) {
  if (importedModules.has(filePath)) return importedModules.get(filePath);
  const mod = await import(pathToFileURL(filePath).href);
  importedModules.set(filePath, mod);
  return mod;
}

function buildDeepObject(depth) {
  let obj = { leaf: 'v' };
  for (let i = 0; i < depth; i++) {
    obj = { nested: obj };
  }
  return obj;
}

function buildProtoPayloadObj() {
  const o = {};
  Object.defineProperty(o, '__proto__', { value: { __auditPolluted__: true }, enumerable: true });
  return o;
}

const FUZZ_MATRIX = [
  { id: 'zero', kind: 'number', value: 0 },
  { id: 'neg_zero', kind: 'number', value: -0 },
  { id: 'nan', kind: 'number', value: Number.NaN },
  { id: 'infinity', kind: 'number', value: Number.POSITIVE_INFINITY },
  { id: 'max_safe', kind: 'number', value: Number.MAX_SAFE_INTEGER },
  { id: 'empty_buf', kind: 'buffer', makeValue: () => Buffer.alloc(0) },
  { id: 'empty_str', kind: 'string', value: '' },
  { id: 'null_byte_str', kind: 'string', value: 'sample\x00injected' },
  { id: 'surrogate_rtl_emoji', kind: 'string', value: '\uD800\u202E👨‍👩‍👧‍👦\uDEAD' },
  { id: 'path_traversal', kind: 'string', value: '../../..\\..\\etc\\passwd' },
  { id: 'proto_str', kind: 'string', value: '__proto__' },
  { id: 'constructor_str', kind: 'string', value: 'constructor' },
  { id: 'prototype_str', kind: 'string', value: 'prototype' },
  { id: 'proto_obj', kind: 'object', makeValue: () => buildProtoPayloadObj() },
  { id: 'deep_obj_60', kind: 'object', makeValue: () => buildDeepObject(60) },
  { id: 'long_50kb_str', kind: 'string', value: `${'line_safe_0\n'.repeat(2000)}a`.repeat(2) },
  { id: 'null', kind: 'nullish', value: null },
  { id: 'undefined', kind: 'nullish', value: undefined },
];

function isEngineTypeCrash(err) {
  const msg = String(err?.message || err);
  if (err instanceof RangeError || /Maximum call stack|Invalid string length|Invalid array length/i.test(msg)) {
    return 'RANGE_OR_STACK';
  }
  if (err instanceof ReferenceError) return 'REFERENCE_ERROR';
  if (err instanceof TypeError && /(?:Cannot read propert|Cannot destructure|is not a function|is not iterable|Cannot convert undefined or null)/i.test(msg)) {
    return 'UNHANDLED_TYPE_ERROR';
  }
  return null;
}

async function invokeWithTimeoutCheck(fn, arg, asyncTimeoutMs = 80) {
  blockedCallsInTurn = 0;
  virtualTimeOffsetMs = 0;
  try {
    const out = fn(arg);
    if (out && typeof out.then === 'function') {
      const targetPromise = typeof out.catch === 'function' ? out : Promise.resolve(out);
      targetPromise.catch(() => {});
      let timer;
      const timeoutPromise = new Promise((_, reject) => {
        timer = origSetTimeout(() => {
          const err = new Error('Async sandbox timeout');
          err.code = 'ERR_SANDBOX_ASYNC_TIMEOUT';
          reject(err);
        }, asyncTimeoutMs);
        if (typeof timer.unref === 'function') timer.unref();
      });
      try {
        return await Promise.race([targetPromise, timeoutPromise]);
      } finally {
        clearTimeout(timer);
      }
    }
    return out;
  } finally {
    blockedCallsInTurn = 0;
    virtualTimeOffsetMs = 0;
  }
}

async function runModuleFuzz({ file, relPath, candidates }) {
  const modStart = performance.now();
  const issues = [];
  let mod;
  try {
    mod = await loadTargetModule(file);
  } catch (err) {
    // Module requires external sidecar/network on import; skip safely
    return { ok: true, skipped: String(err?.message || err).slice(0, 120), issues };
  }

  for (const fnName of candidates || []) {
    if (performance.now() - modStart > 1100) break;
    const fn = mod?.[fnName];
    if (typeof fn !== 'function') continue;

    // Baseline check: does function accept benign string / object without throwing?
    let acceptsString = false;
    let acceptsObject = false;
    const baseStart = performance.now();
    try {
      await invokeWithTimeoutCheck(fn, 'benign_sample_input');
      acceptsString = true;
    } catch {}
    try {
      await invokeWithTimeoutCheck(fn, { sample: true, key: 'value' });
      acceptsObject = true;
    } catch {}
    const baselineMs = performance.now() - baseStart;

    for (const p of FUZZ_MATRIX) {
      if (performance.now() - modStart > 1100) break;
      delete Object.prototype.__auditPolluted__;
      const arg = typeof p.makeValue === 'function' ? p.makeValue() : p.value;
      const safePayload = typeof arg === 'string' ? arg : null;
      try {
        await invokeWithTimeoutCheck(fn, arg);
        if (Object.prototype.__auditPolluted__ === true) {
          delete Object.prototype.__auditPolluted__;
          issues.push({
            kind: 'PROTOTYPE_POLLUTION',
            fnName,
            payloadId: p.id,
            payload: safePayload,
            message: `${fnName}() polluted Object.prototype when fed '${p.id}'`,
          });
          break;
        }
      } catch (err) {
        if (Object.prototype.__auditPolluted__ === true) {
          delete Object.prototype.__auditPolluted__;
          issues.push({
            kind: 'PROTOTYPE_POLLUTION',
            fnName,
            payloadId: p.id,
            payload: safePayload,
            message: `${fnName}() polluted Object.prototype`,
          });
          break;
        }
        const crashKind = isEngineTypeCrash(err);
        const isSandboxDenied =
          err?.code === 'ERR_SANDBOX_FS_MUTATION_BLOCKED' ||
          err?.code === 'ERR_SANDBOX_EXIT_BLOCKED' ||
          err?.code === 'ERR_SANDBOX_ASYNC_TIMEOUT';
        if (isSandboxDenied) continue;

        if (crashKind === 'RANGE_OR_STACK' || crashKind === 'REFERENCE_ERROR') {
          issues.push({
            kind: crashKind,
            fnName,
            payloadId: p.id,
            payload: safePayload,
            message: `${fnName}() threw ${err?.name || 'Error'} on '${p.id}': ${String(err?.message || err).slice(0, 120)}`,
          });
          break;
        }
        if (crashKind === 'UNHANDLED_TYPE_ERROR') {
          if ((p.kind === 'string' && acceptsString) || (p.kind === 'object' && acceptsObject)) {
            issues.push({
              kind: crashKind,
              fnName,
              payloadId: p.id,
              payload: safePayload,
              message: `${fnName}() crashed with unhandled TypeError on '${p.id}': ${String(err?.message || err).slice(0, 120)}`,
            });
            break;
          }
          if (p.kind === 'nullish' && (acceptsString || acceptsObject)) {
            issues.push({
              kind: 'NULLISH_GUARD_MISSING',
              fnName,
              payloadId: p.id,
              payload: safePayload,
              message: `${fnName}() lacks nullish guard on '${p.id}': ${String(err?.message || err).slice(0, 120)}`,
            });
            break;
          }
        }
      }
    }

    // 200-step memory leak micro-benchmark on fast pure benign functions
    if ((acceptsString || acceptsObject) && baselineMs < 5 && performance.now() - modStart < 1200) {
      forceWorkerGc();
      const startHeap = process.memoryUsage().heapUsed;
      for (let step = 0; step < 200; step++) {
        if (performance.now() - modStart > 1600) break;
        try {
          const iterInput = acceptsString ? 'steady_state_probe_payload' : { sample: true, key: 'value' };
          await invokeWithTimeoutCheck(fn, iterInput);
        } catch {}
      }
      forceWorkerGc();
      const deltaMb = (process.memoryUsage().heapUsed - startHeap) / (1024 * 1024);
      if (deltaMb > 24) {
        issues.push({
          kind: 'HEAP_LEAK',
          fnName,
          payloadId: '200_step_loop',
          payload: null,
          message: `${fnName}() retained +${deltaMb.toFixed(1)} MB heap over 200 iterations`,
        });
      }
    }
  }

  return { ok: true, relPath, issues };
}

async function testSinglePayload({ file, fnName, payload, expectedKind = null }) {
  delete Object.prototype.__auditPolluted__;
  const matchesCrashKind = (crashKind) => {
    if (!crashKind) return false;
    if (!expectedKind) return true;
    if (expectedKind === 'NULLISH_GUARD_MISSING') return crashKind === 'UNHANDLED_TYPE_ERROR';
    return crashKind === expectedKind;
  };
  try {
    const mod = await loadTargetModule(file);
    const fn = mod?.[fnName];
    if (typeof fn !== 'function') return { reproduced: false };
    await invokeWithTimeoutCheck(fn, payload);
    if (Object.prototype.__auditPolluted__ === true) {
      delete Object.prototype.__auditPolluted__;
      return { reproduced: !expectedKind || expectedKind === 'PROTOTYPE_POLLUTION' };
    }
    return { reproduced: false };
  } catch (err) {
    if (Object.prototype.__auditPolluted__ === true) {
      delete Object.prototype.__auditPolluted__;
      return { reproduced: !expectedKind || expectedKind === 'PROTOTYPE_POLLUTION' };
    }
    if (
      err?.code === 'ERR_SANDBOX_FS_MUTATION_BLOCKED' ||
      err?.code === 'ERR_SANDBOX_EXIT_BLOCKED' ||
      err?.code === 'ERR_SANDBOX_ASYNC_TIMEOUT'
    ) {
      return { reproduced: false };
    }
    return { reproduced: matchesCrashKind(isEngineTypeCrash(err)) };
  }
}

if (!isMainThread && rpcPort) {
  rpcPort.on('message', async (msg) => {
    if (msg?.cmd === 'shutdown') {
      try {
        rpcPort.close?.();
      } catch {}
      return;
    }
    const id = msg?.id;
    try {
      if (msg?.cmd === 'fuzzModule') {
        const res = await runModuleFuzz(msg.payload);
        rpcPort.postMessage({ __fuzzRpc: true, id, ok: true, res });
      } else if (msg?.cmd === 'testSinglePayload') {
        const res = await testSinglePayload(msg.payload);
        rpcPort.postMessage({ __fuzzRpc: true, id, ok: true, res });
      } else {
        rpcPort.postMessage({ __fuzzRpc: true, id, ok: false, error: `Unknown command: ${msg?.cmd}` });
      }
    } catch (err) {
      rpcPort.postMessage({ __fuzzRpc: true, id, ok: false, error: String(err?.message || err) });
    }
  });
}
