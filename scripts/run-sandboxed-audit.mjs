#!/usr/bin/env node
/**
 * @file run-sandboxed-audit.mjs
 * @description Thin CLI wrapper executing Antigravity auditors (`stress`, `github`)
 *              inside Node.js native `--permission` sandbox with least-privilege FS/process flags.
 */

import { spawnSync } from 'node:child_process';
import { existsSync, realpathSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  DEFAULT_PLUGIN_ROOT,
  buildSandboxedNodeArgs,
  filterPermissionWarningNoise,
  normalizeSandboxPath,
  runSandboxedNodeScript,
} from '../core/sandbox-launcher.mjs';

const __filename = fileURLToPath(import.meta.url);
const PLUGIN_ROOT = DEFAULT_PLUGIN_ROOT;
const RAW_UNSAFE_PATH_RE = /(?:[*]|^file:|^[A-Za-z]:(?![\\/])|^(?:\\\\|\/\\|\\\/|\/\/(?![/])|[\\/]{2}[?.][\\/]))/i;

export const AUDITOR_SCRIPTS = Object.freeze({
  stress: join(PLUGIN_ROOT, 'skills', 'deep-stress-auditor', 'scripts', 'run-stress-audit.mjs'),
  github: join(PLUGIN_ROOT, 'skills', 'github-publish-guard', 'scripts', 'audit-github-publish.mjs'),
});

function isRawUnsafePath(p) {
  return typeof p === 'string' && (RAW_UNSAFE_PATH_RE.test(p) || p.includes('\0') || /[\r\n]/.test(p));
}

function hasFlagValue(argv, index) {
  if (index + 1 >= argv.length || typeof argv[index + 1] !== 'string') return false;
  const next = argv[index + 1];
  return (isRawUnsafePath(next) || next.trim() !== '') && !next.startsWith('-');
}

function extractEqualsFlagValue(arg, prefix) {
  const raw = arg.slice(prefix.length);
  return isRawUnsafePath(raw) ? raw : raw.trim();
}

function resolveArgPath(cwd, rawVal) {
  if (isRawUnsafePath(rawVal)) {
    return rawVal;
  }
  return resolve(cwd, rawVal);
}

function pushWriteTarget(writeRoots, filePath) {
  if (!filePath) return;
  if (isRawUnsafePath(filePath)) {
    writeRoots.push(filePath);
    return;
  }
  const dir = dirname(filePath);
  writeRoots.push(dir);
  // Node 24 treats a non-existent --allow-fs-write target as a file rather than a directory tree,
  // so include the explicit output file path alongside its parent dir when the dir does not yet exist.
  if (!existsSync(dir)) {
    writeRoots.push(filePath);
  }
}

const NATIVE_LINTER_WIN_CANDIDATES = Object.freeze([
  ['oxlint.cmd', 'oxlint.exe'],
  ['biome.cmd', 'biome.exe'],
  ['ruff.exe', 'ruff.cmd'],
]);
const NATIVE_LINTER_POSIX_CANDIDATES = Object.freeze([['oxlint'], ['biome'], ['ruff']]);

function isSafeNativeBinReadDir(rawDir, { platform = process.platform, canonHome = '' } = {}) {
  if (typeof rawDir !== 'string' || !rawDir.trim() || isRawUnsafePath(rawDir)) return '';
  let canonDir = '';
  try {
    const real = typeof realpathSync.native === 'function' ? realpathSync.native(rawDir) : realpathSync(rawDir);
    canonDir = normalizeSandboxPath(real, platform);
  } catch {
    return '';
  }
  // Reject filesystem / drive roots (`/`, `C:\`, etc.) and non-directories
  if (!canonDir || dirname(canonDir) === canonDir) return '';
  try {
    if (!statSync(canonDir).isDirectory()) return '';
  } catch {
    return '';
  }
  // Reject $HOME / os.homedir() and any ancestor of $HOME (e.g. `C:\Users`, `/home`, `/Users`)
  if (canonHome) {
    const normDir = platform === 'win32' ? canonDir.toLowerCase() : canonDir;
    const normHome = platform === 'win32' ? canonHome.toLowerCase() : canonHome;
    if (normDir === normHome) return '';
    const relToHome = relative(normDir, normHome);
    if (relToHome && relToHome !== '..' && !relToHome.startsWith('..\\') && !relToHome.startsWith('../') && !isAbsolute(relToHome)) {
      return '';
    }
  }
  return canonDir;
}

/**
 * Discovers canonicalized, least-privilege read-only parent directories of global native linters
 * (`oxlint`, `biome`, `ruff`) found on PATH. Strictly rejects wildcards, UNC/unsafe paths,
 * filesystem/drive roots, and `$HOME` (or its ancestors).
 * @param {{ env?: NodeJS.ProcessEnv, platform?: string, homeDir?: string }} [opts={}]
 * @returns {string[]}
 */
export function resolveNativeToolReadRoots(opts = {}) {
  const safeOpts = opts && typeof opts === 'object' ? opts : {};
  const env = safeOpts.env !== undefined ? safeOpts.env : process.env;
  const platform = typeof safeOpts.platform === 'string' && safeOpts.platform ? safeOpts.platform : process.platform;
  const homeDir = safeOpts.homeDir !== undefined ? safeOpts.homeDir : homedir();
  const safeEnv = env && typeof env === 'object' ? env : {};
  const rawPath = String(safeEnv.PATH || safeEnv.Path || '');
  if (!rawPath) return [];
  const pathDelim = platform === 'win32' ? ';' : ':';
  const pathDirs = rawPath
    .split(pathDelim)
    .map((entry) => entry.trim().replace(/^"+|"+$/g, '').trim())
    .filter((entry) => Boolean(entry) && !isRawUnsafePath(entry) && isAbsolute(entry));
  if (pathDirs.length === 0) return [];

  let canonHome = '';
  if (typeof homeDir === 'string' && homeDir.trim()) {
    try {
      const realHome = typeof realpathSync.native === 'function' ? realpathSync.native(homeDir) : realpathSync(homeDir);
      canonHome = normalizeSandboxPath(realHome, platform);
    } catch {
      try {
        canonHome = normalizeSandboxPath(homeDir, platform);
      } catch {
        canonHome = '';
      }
    }
  }

  const toolGroups = platform === 'win32' ? NATIVE_LINTER_WIN_CANDIDATES : NATIVE_LINTER_POSIX_CANDIDATES;
  const roots = [];
  const seen = new Set();
  const pushSafeDir = (dirCandidate) => {
    const safeDir = isSafeNativeBinReadDir(dirCandidate, { platform, canonHome });
    if (!safeDir) return;
    const key = platform === 'win32' ? safeDir.toLowerCase() : safeDir;
    if (seen.has(key)) return;
    seen.add(key);
    roots.push(safeDir);
  };

  for (const binNames of toolGroups) {
    let foundTool = false;
    for (const dir of pathDirs) {
      for (const binName of binNames) {
        const candidate = join(dir, binName);
        try {
          if (!existsSync(candidate) || !statSync(candidate).isFile()) continue;
          const realBin = typeof realpathSync.native === 'function' ? realpathSync.native(candidate) : realpathSync(candidate);
          normalizeSandboxPath(realBin, platform);
          pushSafeDir(dirname(candidate));
          pushSafeDir(dirname(realBin));
          foundTool = true;
          break;
        } catch {
          continue;
        }
      }
      if (foundTool) break;
    }
  }

  return roots;
}

/**
 * Parses wrapper CLI arguments and computes least-privilege sandbox options for `stress` or `github`.
 * @param {string[]} [argv=[]]
 * @param {{ cwd?: string, pluginRoot?: string, env?: NodeJS.ProcessEnv, platform?: string, homeDir?: string }} [opts={}]
 */
export function resolveSandboxedAuditPlan(
  argv = [],
  { cwd = process.cwd(), pluginRoot = PLUGIN_ROOT, env = process.env, platform = process.platform, homeDir = homedir() } = {}
) {
  const rawArgs = Array.isArray(argv) ? argv.map((a) => String(a)) : [];
  let auditor = '';
  let noSandbox = false;
  let wrapperHelp = false;
  const forwarded = [];

  for (let i = 0; i < rawArgs.length; i++) {
    const arg = rawArgs[i];
    if (arg === '--no-sandbox') {
      noSandbox = true;
      continue;
    }
    if (!auditor && (arg === '--help' || arg === '-h')) {
      wrapperHelp = true;
      continue;
    }
    if (!auditor && !arg.startsWith('-')) {
      auditor = arg.toLowerCase();
      continue;
    }
    forwarded.push(arg);
  }

  const hasJsonFlag = rawArgs.includes('--json');

  if (wrapperHelp) {
    return { ok: true, help: true, auditor: '', noSandbox, hasJsonFlag, forwarded: [], launchOpts: null };
  }
  if (!auditor || !Object.hasOwn(AUDITOR_SCRIPTS, auditor)) {
    return {
      ok: false,
      help: false,
      auditor,
      noSandbox,
      hasJsonFlag,
      forwarded,
      error: auditor
        ? `Unknown auditor "${auditor}". Expected "stress" or "github".`
        : 'Missing auditor subcommand. Expected "stress" or "github".',
      launchOpts: null,
    };
  }

  const scriptPath = AUDITOR_SCRIPTS[auditor];

  if (auditor === 'github') {
    let targetDir = cwd;
    let hasRemoteFlag = false;
    for (let i = 0; i < forwarded.length; i++) {
      const a = forwarded[i];
      if (a.startsWith('--root=')) {
        const val = extractEqualsFlagValue(a, '--root=');
        if (val) targetDir = resolveArgPath(cwd, val);
      } else if (a === '--root' && hasFlagValue(forwarded, i)) {
        targetDir = resolveArgPath(cwd, forwarded[++i]);
      } else if (a === '--remote') {
        hasRemoteFlag = true;
      }
    }
    return {
      ok: true,
      help: false,
      auditor,
      noSandbox,
      hasJsonFlag,
      forwarded,
      launchOpts: {
        scriptPath,
        scriptArgs: forwarded,
        pluginRoot,
        targetDir,
        readRoots: [],
        writeRoots: [],
        allowChildProcess: true,
        allowWorker: false,
        allowNet: hasRemoteFlag,
        noSandbox,
      },
    };
  }

  // stress auditor
  let targetDir = cwd;
  let dirSet = false;
  let outputPath = '';
  let allowPath = '';
  let updateAllow = false;
  let ratchetPath = '';
  let updateRatchet = false;

  for (let i = 0; i < forwarded.length; i++) {
    const a = forwarded[i];
    if (a === '--update-allow') {
      updateAllow = true;
    } else if (a === '--update-ratchet') {
      updateRatchet = true;
    } else if (a.startsWith('--output=')) {
      const val = extractEqualsFlagValue(a, '--output=');
      if (val) outputPath = resolveArgPath(cwd, val);
    } else if ((a === '--output' || a === '-o') && hasFlagValue(forwarded, i)) {
      outputPath = resolveArgPath(cwd, forwarded[++i]);
    } else if (a.startsWith('--allow=')) {
      const val = extractEqualsFlagValue(a, '--allow=');
      if (val) allowPath = resolveArgPath(cwd, val);
    } else if (a === '--allow' && hasFlagValue(forwarded, i)) {
      allowPath = resolveArgPath(cwd, forwarded[++i]);
    } else if (a.startsWith('--ratchet=')) {
      const val = extractEqualsFlagValue(a, '--ratchet=');
      if (val) ratchetPath = resolveArgPath(cwd, val);
    } else if (a === '--ratchet' && hasFlagValue(forwarded, i)) {
      ratchetPath = resolveArgPath(cwd, forwarded[++i]);
    } else if ((a === '--fail-on' || a === '--max-files') && hasFlagValue(forwarded, i)) {
      i += 1;
    } else if (!a.startsWith('-') && !dirSet) {
      targetDir = resolveArgPath(cwd, a);
      dirSet = true;
    }
  }

  const hasNativeTools = forwarded.includes('--native') || forwarded.includes('--deep');
  const readRoots = [];
  if (allowPath) readRoots.push(isRawUnsafePath(allowPath) ? allowPath : dirname(allowPath));
  if (ratchetPath) readRoots.push(isRawUnsafePath(ratchetPath) ? ratchetPath : dirname(ratchetPath));
  if (hasNativeTools) {
    const seenReadRoots = new Set(readRoots.map((r) => (platform === 'win32' ? r.toLowerCase() : r)));
    for (const toolRoot of resolveNativeToolReadRoots({ env, platform, homeDir })) {
      const key = platform === 'win32' ? toolRoot.toLowerCase() : toolRoot;
      if (seenReadRoots.has(key)) continue;
      seenReadRoots.add(key);
      readRoots.push(toolRoot);
    }
  }

  const writeRoots = [];
  if (outputPath) pushWriteTarget(writeRoots, outputPath);
  if (updateAllow) {
    const effectiveAllow = allowPath || join(targetDir, '.deslop.allow');
    pushWriteTarget(writeRoots, effectiveAllow);
  }
  if (updateRatchet) {
    const effectiveRatchet = ratchetPath || join(targetDir, '.complexity-ratchet.json');
    pushWriteTarget(writeRoots, effectiveRatchet);
  }

  return {
    ok: true,
    help: false,
    auditor,
    noSandbox,
    hasJsonFlag,
    forwarded,
    launchOpts: {
      scriptPath,
      scriptArgs: forwarded,
      pluginRoot,
      targetDir,
      readRoots,
      writeRoots,
      allowChildProcess: true,
      allowWorker: true,
      allowNet: false,
      allowAddons: hasNativeTools,
      noSandbox,
    },
  };
}

function printUsage() {
  console.log(
    [
      'Usage: node scripts/run-sandboxed-audit.mjs <stress|github> [auditor-args...] [--no-sandbox]',
      '',
      'Examples:',
      '  node scripts/run-sandboxed-audit.mjs stress [targetDir] --fuzz --json',
      '  node scripts/run-sandboxed-audit.mjs github --root <repoDir> --json',
      '  node scripts/run-sandboxed-audit.mjs github --root <repoDir> --remote --strict',
    ].join('\n')
  );
}

const isMain = (() => {
  if (!process.argv[1]) return false;
  const canonical = (p) => {
    try {
      return typeof realpathSync.native === 'function' ? realpathSync.native(p) : realpathSync(p);
    } catch {
      return resolve(p);
    }
  };
  const self = canonical(__filename);
  const arg = canonical(process.argv[1]);
  return process.platform === 'win32' ? self.toLowerCase() === arg.toLowerCase() : self === arg;
})();

function buildSandboxedStressEnv(baseEnv = process.env) {
  const env = { ...baseEnv, TUNNEL_TEST_ISOLATE_INSTALLED: '1' };
  delete env.TUNNEL_CACHE_DIR;
  delete env.TUNNEL_TEST_STATE_PATH;
  return env;
}

function filterNativeAddonPermNoise(stderrText = '') {
  const base = filterPermissionWarningNoise(stderrText);
  if (!base) return '';
  const hasTrailingNewline = /\r?\n$/.test(base);
  const body = hasTrailingNewline ? base.replace(/\r?\n$/, '') : base;
  const lines = body.split(/\r?\n/);
  const kept = [];
  let prevFilteredAddonWarn = false;
  for (const line of lines) {
    const trimmed = line.trim();
    const isAddonWarn =
      !trimmed.includes('ERR_ACCESS_DENIED') &&
      (/^\(node:\d+\)\s+\[PERM0001\]\s+SecurityWarning:/.test(trimmed) ||
        /^(?:\(node:\d+\)\s+)?SecurityWarning:\s+The flag --allow-addons\b/.test(trimmed));
    if (isAddonWarn) {
      prevFilteredAddonWarn = true;
      continue;
    }
    if (prevFilteredAddonWarn && /^\(Use `node --trace-warnings \.\.\.` to show where the warning was created\)\s*$/.test(trimmed)) {
      prevFilteredAddonWarn = false;
      continue;
    }
    prevFilteredAddonWarn = false;
    kept.push(line);
  }
  if (kept.length === 0 || kept.every((l) => l === '')) return '';
  return kept.join('\n') + (hasTrailingNewline ? '\n' : '');
}

function canonicalizeCwd(cwd = process.cwd()) {
  try {
    return typeof realpathSync.native === 'function' ? realpathSync.native(cwd) : realpathSync(cwd);
  } catch {
    return resolve(cwd);
  }
}

function runSandboxedWithOptionalAddons(opts) {
  if (!opts.allowAddons || opts.noSandbox) {
    return runSandboxedNodeScript(opts);
  }
  const built = buildSandboxedNodeArgs(opts);
  if (!built.ok) {
    return { ok: false, status: 1, error: built.error };
  }
  const args = built.sandboxed ? [built.args[0], '--allow-addons', ...built.args.slice(1)] : built.args;
  const res = spawnSync(process.execPath, args, {
    cwd: opts.cwd || process.cwd(),
    env: opts.env || process.env,
    encoding: 'utf8',
    windowsHide: true,
    maxBuffer: 64 * 1024 * 1024,
    stdio: ['inherit', 'pipe', 'pipe'],
  });
  const rawStdout = typeof res.stdout === 'string' ? res.stdout : '';
  const rawStderr = typeof res.stderr === 'string' ? res.stderr : '';
  const stderr = filterNativeAddonPermNoise(rawStderr);
  if (rawStdout) process.stdout.write(rawStdout);
  if (stderr) process.stderr.write(stderr);
  if (res.error) {
    return { ok: false, status: 1, error: res.error.message || String(res.error) };
  }
  const status = typeof res.status === 'number' ? res.status : (res.signal ? 1 : 0);
  return { ok: status === 0 && !res.signal, status };
}

if (isMain) {
  const effectiveCwd = canonicalizeCwd(process.cwd());
  const plan = resolveSandboxedAuditPlan(process.argv.slice(2), { cwd: effectiveCwd });
  if (plan.help) {
    printUsage();
    process.exitCode = 0;
  } else if (!plan.ok || !plan.launchOpts) {
    const errMsg = plan.error || 'Invalid arguments';
    if (plan.hasJsonFlag) {
      console.log(JSON.stringify({ ok: false, status: 'FAILED', error: errMsg }, null, 2));
    } else {
      console.error(errMsg);
      printUsage();
    }
    process.exitCode = 1;
  } else {
    const env = plan.auditor === 'stress' && !plan.noSandbox
      ? buildSandboxedStressEnv(process.env)
      : process.env;
    const res = runSandboxedWithOptionalAddons({
      ...plan.launchOpts,
      cwd: effectiveCwd,
      env,
      inheritOutput: true,
      filterStderr: true,
    });
    if (!res.ok && res.error) {
      if (plan.hasJsonFlag) {
        console.log(JSON.stringify({ ok: false, status: 'FAILED', error: res.error }, null, 2));
      } else {
        console.error(`[run-sandboxed-audit] ${res.error}`);
      }
    }
    process.exitCode = typeof res.status === 'number' ? res.status : (res.ok ? 0 : 1);
  }
}
