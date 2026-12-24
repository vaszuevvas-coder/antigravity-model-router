/**
 * @file sandbox-launcher.mjs
 * @description Cross-version native Node.js `--permission` sandbox launcher for CLI auditors.
 *              Validates and canonicalizes FS roots (Windows 8.3/junction safe, UNC/wildcard denied),
 *              resolves git worktree metadata roots, and filters Node PERM0002/PERM0006 stderr noise.
 */

import { spawn, spawnSync } from 'node:child_process';
import { lstatSync, readFileSync, readlinkSync, realpathSync } from 'node:fs';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { tryWinRealpathNative } from './cache-dir.mjs';
import { detectRemoteUncHost } from './security-guard.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = dirname(__filename);
export const DEFAULT_PLUGIN_ROOT = resolve(__dirname, '..');

const WIN_DRIVE_RELATIVE_RE = /^[A-Za-z]:(?![\\/])/;
const UNC_OR_DEVICE_PREFIX_RE = /^(?:\\\\|\/\\|\\\/|\/\/(?![/])|[\\/]{2}[?.][\\/])/;
const SYMLINK_UNC_OR_DEVICE_RE = /^(?:\\\\(?![?][\\/][A-Za-z]:[\\/])|\/\\|\\\/|\/\/(?![/])|[\\/]{2}[?.][\\/]UNC[\\/]|[\\/]{2}\.[\\/])/i;
const FILE_URI_RE = /^file:/i;
const NODE_SEMVER_RE = /^v?(\d+)(?:\.(\d+))?(?:\.(\d+))?(?:[-+].*)?$/i;
const MAX_ANCESTOR_WALK = 64;
const MAX_GIT_POINTER_BYTES = 64 * 1024;

const PERM_WARNING_CODE_RE = /^\(node:\d+\)\s+\[(?:PERM0002|PERM0006)\]\s+SecurityWarning:/;
const PERM_WARNING_TEXT_RE = /^(?:\(node:\d+\)\s+)?SecurityWarning:\s+The flag --allow-(?:child-process|worker)\b/;
const TRACE_WARNINGS_HINT_RE = /^\(Use `node --trace-warnings \.\.\.` to show where the warning was created\)\s*$/;

/**
 * Detects Node.js native permission model capabilities from a semver string.
 * @param {string} [nodeVersion=process.versions.node]
 * @returns {{ supported: boolean, flag: '--permission' | '--experimental-permission' | '', supportsAllowNet: boolean, major: number }}
 */
export function detectNodePermissionCapabilities(nodeVersion = process.versions.node) {
  if (typeof nodeVersion !== 'string') {
    return { supported: false, flag: '', supportsAllowNet: false, major: 0 };
  }
  const match = NODE_SEMVER_RE.exec(nodeVersion.trim());
  if (!match) {
    return { supported: false, flag: '', supportsAllowNet: false, major: 0 };
  }
  const major = Number(match[1]);
  if (!Number.isSafeInteger(major) || major <= 0) {
    return { supported: false, flag: '', supportsAllowNet: false, major: 0 };
  }
  if (major >= 25) {
    return { supported: true, flag: '--permission', supportsAllowNet: true, major };
  }
  if (major === 24) {
    return { supported: true, flag: '--permission', supportsAllowNet: false, major };
  }
  if (major >= 22) {
    return { supported: true, flag: '--experimental-permission', supportsAllowNet: false, major };
  }
  return { supported: false, flag: '', supportsAllowNet: false, major };
}

function canonicalizeExistingPath(absPath, platform) {
  if (platform === 'win32') {
    return tryWinRealpathNative(absPath, platform);
  }
  try {
    return typeof realpathSync.native === 'function' ? realpathSync.native(absPath) : realpathSync(absPath);
  } catch {
    return absPath;
  }
}

function assertNotUncOrUnsafe(candidate, label = 'path') {
  if (detectRemoteUncHost(candidate) || UNC_OR_DEVICE_PREFIX_RE.test(candidate)) {
    throw new Error(`Sandbox ${label} rejected: UNC/device paths are not allowed (${candidate})`);
  }
  if (candidate.includes('*')) {
    throw new Error(`Sandbox ${label} rejected: wildcard '*' is forbidden`);
  }
  if (candidate.includes('\0') || /[\r\n]/.test(candidate)) {
    throw new Error(`Sandbox ${label} rejected: NUL or newline characters are not allowed`);
  }
}

function validateRawSandboxPathInput(rawPath, label = 'path') {
  if (typeof rawPath !== 'string' || !rawPath.trim()) {
    throw new Error(`Sandbox ${label} rejected: path must be a non-empty string`);
  }
  if (rawPath.includes('\0') || /[\r\n]/.test(rawPath)) {
    throw new Error(`Sandbox ${label} rejected: NUL or newline characters are not allowed`);
  }
  const trimmed = rawPath.trim();
  if (trimmed.includes('*')) {
    throw new Error(`Sandbox ${label} rejected: wildcard '*' is forbidden`);
  }
  if (FILE_URI_RE.test(trimmed)) {
    throw new Error(`Sandbox ${label} rejected: file:// URIs are not allowed (${trimmed})`);
  }
  if (detectRemoteUncHost(trimmed) || UNC_OR_DEVICE_PREFIX_RE.test(trimmed)) {
    throw new Error(`Sandbox ${label} rejected: UNC/device paths are not allowed (${trimmed})`);
  }
  if (WIN_DRIVE_RELATIVE_RE.test(trimmed)) {
    throw new Error(`Sandbox ${label} rejected: Windows drive-relative paths are not allowed (${trimmed})`);
  }
  return trimmed;
}

/**
 * Validates and canonicalizes a filesystem path for Node `--allow-fs-read` / `--allow-fs-write`.
 * Rejects UNC/device paths, Windows drive-relative paths (`C:foo`), wildcards (`*`), NUL/newlines,
 * and `file://` URIs. Walks up existing ancestors when the target does not yet exist on disk so
 * Windows 8.3 short paths, symlinks, and junctions are still canonicalized safely.
 * @param {string} rawPath
 * @param {string} [platform=process.platform]
 * @returns {string}
 */
export function normalizeSandboxPath(rawPath, platform = process.platform) {
  const trimmed = validateRawSandboxPathInput(rawPath, 'path');

  const resolved = resolve(trimmed);
  assertNotUncOrUnsafe(resolved, 'resolved path');

  let cur = resolved;
  const tail = [];
  let canonical = resolved;
  for (let i = 0; i < MAX_ANCESTOR_WALK; i++) {
    let st = null;
    try {
      st = lstatSync(cur);
    } catch {
      st = null;
    }
    if (st) {
      if (st.isSymbolicLink()) {
        let rawLink = '';
        try {
          rawLink = readlinkSync(cur);
        } catch {
          rawLink = '';
        }
        if (rawLink) {
          if (detectRemoteUncHost(rawLink) || SYMLINK_UNC_OR_DEVICE_RE.test(rawLink)) {
            throw new Error(`Sandbox symlink target rejected: UNC/device paths are not allowed (${rawLink})`);
          }
          if (rawLink.includes('*') || rawLink.includes('\0') || /[\r\n]/.test(rawLink)) {
            throw new Error('Sandbox symlink target rejected: unsafe characters');
          }
        }
      }
      const realBase = canonicalizeExistingPath(cur, platform);
      canonical = tail.length > 0 ? join(realBase, ...tail.reverse()) : realBase;
      break;
    }
    const parent = dirname(cur);
    if (!parent || parent === cur) break;
    tail.push(basename(cur));
    cur = parent;
  }

  // Re-verify resolved realpath in case a symlink or junction points to a UNC share
  assertNotUncOrUnsafe(canonical, 'canonical path');
  return canonical;
}

function dedupePushPath(list, seen, candidate, platform) {
  const key = platform === 'win32' ? candidate.toLowerCase() : candidate;
  if (seen.has(key)) return;
  seen.add(key);
  list.push(candidate);
}

function readSmallUtf8File(filePath) {
  let st;
  try {
    st = lstatSync(filePath);
  } catch {
    return '';
  }
  if (!st.isFile() || st.size > MAX_GIT_POINTER_BYTES) return '';
  try {
    const raw = readFileSync(filePath, 'utf8');
    return raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
  } catch {
    return '';
  }
}

function isFilesystemRoot(p) {
  return typeof p !== 'string' || !p || dirname(p) === p;
}

function isRealDirectory(p) {
  try {
    return lstatSync(p).isDirectory();
  } catch {
    return false;
  }
}

function isRegularFile(p) {
  try {
    return lstatSync(p).isFile();
  } catch {
    return false;
  }
}

function sameCanonicalPath(a, b, platform) {
  return platform === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b;
}

function isStrictlyInsideDir(parentDir, childDir, platform) {
  const normParent = platform === 'win32' ? parentDir.toLowerCase() : parentDir;
  const normChild = platform === 'win32' ? childDir.toLowerCase() : childDir;
  const rel = relative(normParent, normChild);
  return Boolean(rel) && rel !== '..' && !rel.startsWith('../') && !rel.startsWith('..\\') && !isAbsolute(rel);
}

function isVerifiedSubmoduleGitDir(canonGitDir, canonTarget, platform) {
  const posixPath = canonGitDir.replace(/\\/g, '/');
  const match = /^(.*?)\/\.git\/modules\/.+$/i.exec(posixPath);
  if (!match || !match[1]) return false;
  let superRoot;
  try {
    superRoot = normalizeSandboxPath(match[1], platform);
  } catch {
    return false;
  }
  if (isFilesystemRoot(superRoot) || !isRealDirectory(superRoot)) return false;
  if (!isStrictlyInsideDir(superRoot, canonTarget, platform)) return false;
  return isRealDirectory(join(canonGitDir, 'objects')) && isRealDirectory(join(canonGitDir, 'refs'));
}

function isVerifiedGitCommonDir(canonCommonDir) {
  if (isFilesystemRoot(canonCommonDir) || !isRealDirectory(canonCommonDir)) return false;
  return (
    isRegularFile(join(canonCommonDir, 'HEAD')) &&
    isRealDirectory(join(canonCommonDir, 'objects')) &&
    isRealDirectory(join(canonCommonDir, 'refs'))
  );
}

/**
 * Resolves extra read roots required when `targetDir` is a verified Git worktree or submodule
 * (`.git` is a regular pointer file). Strictly rejects filesystem roots, raw unsafe pointers,
 * non-Git directories, unverified worktree targets without matching backpointer, cross-repo
 * submodules outside their superproject root, and forged/unhosted `commondir` pointers.
 * @param {string} targetDir
 * @param {string} [platform=process.platform]
 * @returns {string[]}
 */
export function resolveGitWorktreeReadRoots(targetDir, platform = process.platform) {
  if (typeof targetDir !== 'string' || !targetDir.trim()) return [];
  let canonTarget;
  try {
    canonTarget = normalizeSandboxPath(targetDir, platform);
  } catch {
    return [];
  }
  if (isFilesystemRoot(canonTarget) || !isRealDirectory(canonTarget)) return [];

  const dotGitPath = join(canonTarget, '.git');
  const dotGitText = readSmallUtf8File(dotGitPath);
  if (!dotGitText) return [];
  const match = /^\s*gitdir:\s*(.+?)\s*$/mi.exec(dotGitText);
  if (!match || !match[1]) return [];

  let canonGitDir = '';
  try {
    const rawGitDir = validateRawSandboxPathInput(match[1], 'gitdir pointer');
    canonGitDir = normalizeSandboxPath(resolve(canonTarget, rawGitDir), platform);
  } catch {
    return [];
  }

  // Must be an existing non-root Git metadata directory with a real HEAD file (not a symlink)
  if (isFilesystemRoot(canonGitDir) || !isRealDirectory(canonGitDir) || !isRegularFile(join(canonGitDir, 'HEAD'))) {
    return [];
  }

  // Prove ownership: worktree must carry a reciprocal `<gitdir>/gitdir` backpointer to `<targetDir>/.git`;
  // otherwise only verified `.git/modules/<name>` submodule metadata dirs whose superRoot contains targetDir.
  let isWorktreeVerified = false;
  const backPtrPath = join(canonGitDir, 'gitdir');
  if (isRegularFile(backPtrPath)) {
    const backPtrText = readSmallUtf8File(backPtrPath);
    const backPtrLine = backPtrText.split(/\r?\n/).map((l) => l.trim()).find(Boolean) || '';
    if (!backPtrLine) return [];
    try {
      const rawBackPtr = validateRawSandboxPathInput(backPtrLine, 'worktree backpointer');
      const canonBackPtr = normalizeSandboxPath(resolve(canonGitDir, rawBackPtr), platform);
      const expectedDotGit = normalizeSandboxPath(dotGitPath, platform);
      if (!sameCanonicalPath(canonBackPtr, expectedDotGit, platform)) {
        return [];
      }
      isWorktreeVerified = true;
    } catch {
      return [];
    }
  } else if (!isVerifiedSubmoduleGitDir(canonGitDir, canonTarget, platform)) {
    return [];
  }

  const extras = [];
  const seen = new Set();
  dedupePushPath(extras, seen, canonGitDir, platform);

  const commonDirFile = join(canonGitDir, 'commondir');
  let commonStat = null;
  try {
    commonStat = lstatSync(commonDirFile);
  } catch {
    commonStat = null;
  }
  if (commonStat) {
    // Only verified worktrees hosted directly under `<canonCommon>/worktrees/<name>` may grant `commondir`
    if (!isWorktreeVerified || !commonStat.isFile()) return [];
    const commonText = readSmallUtf8File(commonDirFile);
    const firstLine = commonText.split(/\r?\n/).map((l) => l.trim()).find(Boolean) || '';
    if (!firstLine) return [];
    try {
      const rawCommon = validateRawSandboxPathInput(firstLine, 'commondir pointer');
      const canonCommon = normalizeSandboxPath(resolve(canonGitDir, rawCommon), platform);
      if (!isVerifiedGitCommonDir(canonCommon)) return [];
      const worktreesParent = dirname(canonGitDir);
      if (
        basename(worktreesParent).toLowerCase() !== 'worktrees' ||
        !sameCanonicalPath(dirname(worktreesParent), canonCommon, platform)
      ) {
        return [];
      }
      dedupePushPath(extras, seen, canonCommon, platform);
    } catch {
      return [];
    }
  }

  return extras;
}

/**
 * Filters ONLY known Node.js permission SecurityWarning noise (`[PERM0002]` / `[PERM0006]` and
 * their immediately following `--trace-warnings` hint line). Preserves `ERR_ACCESS_DENIED` and
 * every other warning, error, or stack trace verbatim.
 * @param {string} [stderrText='']
 * @returns {string}
 */
export function filterPermissionWarningNoise(stderrText = '') {
  if (typeof stderrText !== 'string' || !stderrText) return '';
  const hasTrailingNewline = /\r?\n$/.test(stderrText);
  const body = hasTrailingNewline ? stderrText.replace(/\r?\n$/, '') : stderrText;
  const lines = body.split(/\r?\n/);
  const kept = [];
  let prevFilteredPerm = false;

  for (const line of lines) {
    const trimmed = line.trim();
    const isPermNoise =
      !trimmed.includes('ERR_ACCESS_DENIED') &&
      (PERM_WARNING_CODE_RE.test(trimmed) || PERM_WARNING_TEXT_RE.test(trimmed));
    if (isPermNoise) {
      prevFilteredPerm = true;
      continue;
    }
    if (prevFilteredPerm && TRACE_WARNINGS_HINT_RE.test(trimmed)) {
      prevFilteredPerm = false;
      continue;
    }
    prevFilteredPerm = false;
    kept.push(line);
  }

  if (kept.length === 0 || kept.every((l) => l === '')) return '';
  return kept.join('\n') + (hasTrailingNewline ? '\n' : '');
}

/**
 * Builds validated `node` CLI arguments for running a script under the native permission model.
 * @param {object} [opts={}]
 * @returns {{ ok: boolean, args: string[], sandboxed: boolean, warnings: string[], error?: string }}
 */
export function buildSandboxedNodeArgs({
  scriptPath,
  scriptArgs = [],
  readRoots = [],
  writeRoots = [],
  allowChildProcess = false,
  allowWorker = false,
  allowNet = false,
  pluginRoot = DEFAULT_PLUGIN_ROOT,
  targetDir = '',
  noSandbox = false,
  nodeVersion = process.versions.node,
  platform = process.platform,
} = {}) {
  if (!Array.isArray(scriptArgs)) {
    return { ok: false, args: [], sandboxed: false, warnings: [], error: 'scriptArgs must be an array' };
  }
  if (!Array.isArray(readRoots) || !Array.isArray(writeRoots)) {
    return { ok: false, args: [], sandboxed: false, warnings: [], error: 'readRoots and writeRoots must be arrays' };
  }

  let canonScript;
  try {
    canonScript = normalizeSandboxPath(scriptPath, platform);
  } catch (err) {
    return { ok: false, args: [], sandboxed: false, warnings: [], error: `Invalid scriptPath: ${err.message}` };
  }

  const safeScriptArgs = [];
  for (const arg of scriptArgs) {
    const str = String(arg);
    if (str.includes('\0')) {
      return { ok: false, args: [], sandboxed: false, warnings: [], error: 'scriptArgs contains forbidden NUL byte' };
    }
    safeScriptArgs.push(str);
  }

  const warnings = [];
  if (noSandbox) {
    warnings.push('Native Node sandbox disabled via --no-sandbox');
    return { ok: true, args: [canonScript, ...safeScriptArgs], sandboxed: false, warnings };
  }

  const caps = detectNodePermissionCapabilities(nodeVersion);
  if (!caps.supported) {
    warnings.push(`Node.js ${nodeVersion || 'unknown'} does not support native --permission (requires >=22); running unsandboxed`);
    return { ok: true, args: [canonScript, ...safeScriptArgs], sandboxed: false, warnings };
  }

  const canonReads = [];
  const seenReads = new Set();
  const addRoot = (targetList, seenSet, raw, label) => {
    const canon = normalizeSandboxPath(raw, platform);
    dedupePushPath(targetList, seenSet, canon, platform);
  };

  try {
    if (typeof pluginRoot === 'string' && pluginRoot.trim()) {
      addRoot(canonReads, seenReads, pluginRoot, 'pluginRoot');
    }
    addRoot(canonReads, seenReads, dirname(canonScript), 'scriptDir');
    if (typeof targetDir === 'string' && targetDir.trim()) {
      addRoot(canonReads, seenReads, targetDir, 'targetDir');
      for (const wtRoot of resolveGitWorktreeReadRoots(targetDir, platform)) {
        dedupePushPath(canonReads, seenReads, wtRoot, platform);
      }
    }
    for (const r of readRoots) {
      addRoot(canonReads, seenReads, r, 'readRoot');
    }
  } catch (err) {
    return { ok: false, args: [], sandboxed: false, warnings: [], error: `Invalid read root: ${err.message}` };
  }

  const canonWrites = [];
  const seenWrites = new Set();
  try {
    for (const w of writeRoots) {
      addRoot(canonWrites, seenWrites, w, 'writeRoot');
    }
  } catch (err) {
    return { ok: false, args: [], sandboxed: false, warnings: [], error: `Invalid write root: ${err.message}` };
  }

  const args = [caps.flag];
  for (const r of canonReads) {
    args.push(`--allow-fs-read=${r}`);
  }
  for (const w of canonWrites) {
    args.push(`--allow-fs-write=${w}`);
  }
  if (allowChildProcess) args.push('--allow-child-process');
  if (allowWorker) args.push('--allow-worker');
  if (allowNet) {
    if (caps.supportsAllowNet) {
      args.push('--allow-net');
    } else {
      warnings.push(`--allow-net requires Node.js >=25; Node.js ${nodeVersion} allows network under ${caps.flag}`);
    }
  }
  args.push(canonScript, ...safeScriptArgs);

  return { ok: true, args, sandboxed: true, warnings };
}

/**
 * Synchronously executes a Node.js script under the native permission sandbox.
 * Preserves real exit codes and `ERR_ACCESS_DENIED` errors while stripping PERM0002/PERM0006 noise.
 * @param {object} [opts={}]
 * @returns {{ ok: boolean, status: number, signal: string | null, stdout: string, stderr: string, sandboxed: boolean, args: string[], warnings: string[], error?: string }}
 */
export function runSandboxedNodeScript(opts = {}) {
  const built = buildSandboxedNodeArgs(opts);
  if (!built.ok) {
    return {
      ok: false,
      status: 1,
      signal: null,
      stdout: '',
      stderr: '',
      sandboxed: false,
      args: [],
      warnings: built.warnings,
      error: built.error,
    };
  }

  const execPath = typeof opts.execPath === 'string' && opts.execPath ? opts.execPath : process.execPath;
  const capture = opts.capture === true;
  const filterStderr = opts.filterStderr !== false;
  const inheritOutput = typeof opts.inheritOutput === 'boolean' ? opts.inheritOutput : !capture;
  const useDirectInherit = inheritOutput && !capture && !filterStderr;
  const maxBuffer = Number.isFinite(Number(opts.maxBuffer)) && Number(opts.maxBuffer) > 0
    ? Number(opts.maxBuffer)
    : 64 * 1024 * 1024;
  const timeout = Number.isFinite(Number(opts.timeout)) && Number(opts.timeout) > 0
    ? Number(opts.timeout)
    : undefined;

  const res = spawnSync(execPath, built.args, {
    cwd: opts.cwd || process.cwd(),
    env: opts.env || process.env,
    encoding: 'utf8',
    windowsHide: true,
    maxBuffer,
    ...(timeout !== undefined ? { timeout } : {}),
    stdio: useDirectInherit ? 'inherit' : [capture ? 'ignore' : 'inherit', 'pipe', 'pipe'],
  });

  const rawStdout = typeof res.stdout === 'string' ? res.stdout : '';
  const rawStderr = typeof res.stderr === 'string' ? res.stderr : '';
  const stderr = filterStderr ? filterPermissionWarningNoise(rawStderr) : rawStderr;

  if (inheritOutput && !useDirectInherit) {
    if (rawStdout) process.stdout.write(rawStdout);
    if (stderr) process.stderr.write(stderr);
  }

  if (res.error) {
    return {
      ok: false,
      status: 1,
      signal: res.signal || null,
      stdout: rawStdout,
      stderr,
      sandboxed: built.sandboxed,
      args: built.args,
      warnings: built.warnings,
      error: res.error.message || String(res.error),
    };
  }

  const status = typeof res.status === 'number' ? res.status : (res.signal ? 1 : 0);
  return {
    ok: status === 0 && !res.signal,
    status,
    signal: res.signal || null,
    stdout: rawStdout,
    stderr,
    sandboxed: built.sandboxed,
    args: built.args,
    warnings: built.warnings,
  };
}

/**
 * Spawns a Node.js script asynchronously under the native permission sandbox.
 * @param {object} [opts={}]
 * @returns {{ ok: boolean, child: import('node:child_process').ChildProcess | null, sandboxed: boolean, args: string[], warnings: string[], error?: string }}
 */
export function spawnSandboxedNodeScript(opts = {}) {
  const built = buildSandboxedNodeArgs(opts);
  if (!built.ok) {
    return { ok: false, child: null, sandboxed: false, args: [], warnings: built.warnings, error: built.error };
  }
  const execPath = typeof opts.execPath === 'string' && opts.execPath ? opts.execPath : process.execPath;
  const child = spawn(execPath, built.args, {
    cwd: opts.cwd || process.cwd(),
    env: opts.env || process.env,
    windowsHide: true,
    stdio: opts.stdio || 'pipe',
  });
  return { ok: true, child, sandboxed: built.sandboxed, args: built.args, warnings: built.warnings };
}
