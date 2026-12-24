#!/usr/bin/env node
/**
 * @file run-sandboxed-audit.mjs
 * @description Thin CLI wrapper executing Antigravity auditors (`stress`, `github`)
 *              inside Node.js native `--permission` sandbox with least-privilege FS/process flags.
 */

import { existsSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { DEFAULT_PLUGIN_ROOT, runSandboxedNodeScript } from '../core/sandbox-launcher.mjs';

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

/**
 * Parses wrapper CLI arguments and computes least-privilege sandbox options for `stress` or `github`.
 * @param {string[]} [argv=[]]
 * @param {{ cwd?: string, pluginRoot?: string }} [opts={}]
 */
export function resolveSandboxedAuditPlan(argv = [], { cwd = process.cwd(), pluginRoot = PLUGIN_ROOT } = {}) {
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

  const readRoots = [];
  if (allowPath) readRoots.push(isRawUnsafePath(allowPath) ? allowPath : dirname(allowPath));
  if (ratchetPath) readRoots.push(isRawUnsafePath(ratchetPath) ? ratchetPath : dirname(ratchetPath));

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
  const self = resolve(__filename);
  const arg = resolve(process.argv[1]);
  return process.platform === 'win32' ? self.toLowerCase() === arg.toLowerCase() : self === arg;
})();

function buildSandboxedStressEnv(baseEnv = process.env) {
  const env = { ...baseEnv, TUNNEL_TEST_ISOLATE_INSTALLED: '1' };
  delete env.TUNNEL_CACHE_DIR;
  delete env.TUNNEL_TEST_STATE_PATH;
  return env;
}

if (isMain) {
  const plan = resolveSandboxedAuditPlan(process.argv.slice(2));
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
    const res = runSandboxedNodeScript({
      ...plan.launchOpts,
      cwd: process.cwd(),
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
