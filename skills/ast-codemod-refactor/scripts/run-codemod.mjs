#!/usr/bin/env node
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { verifyContentSyntax } from '../../../core/auto-verifier.mjs';
import { atomicWriteJsonSync } from '../../../core/safe-json.mjs';

const DEFAULT_EXTS = ['.mjs', '.js', '.ts', '.tsx', '.jsx', '.json', '.md'];
const IGNORED_DIRS = new Set([
  'node_modules',
  '.git',
  '.cache',
  '.agents',
  'scratch',
  'checkpoints',
  'backups',
  '.shadow',
  'dist',
  'build',
  'coverage',
  '.antigravity'
]);

function escapeRegex(str) {
  return String(str).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

function collectFiles(dirOrFile, extensions, acc = []) {
  try {
    const stat = fs.lstatSync(dirOrFile);
    if (stat.isSymbolicLink()) {
      return acc;
    }
    if (stat.isFile()) {
      const ext = path.extname(dirOrFile).toLowerCase();
      if (extensions.includes(ext)) {
        acc.push(dirOrFile);
      }
      return acc;
    }
    const entries = fs.readdirSync(dirOrFile, { withFileTypes: true });
    for (const entry of entries) {
      if (IGNORED_DIRS.has(entry.name)) continue;
      const fullPath = path.join(dirOrFile, entry.name);
      if (entry.isDirectory()) {
        collectFiles(fullPath, extensions, acc);
      } else if (entry.isFile()) {
        const ext = path.extname(entry.name).toLowerCase();
        if (extensions.includes(ext)) {
          acc.push(fullPath);
        }
      }
    }
  } catch {
    // Ignore unreadable dirs/files
  }
  return acc;
}

function atomicWriteTextWithModeSync(filePath, content, originalMode, { platform = process.platform, fsImpl = null } = {}) {
  const isCustomFs = Boolean(fsImpl && fsImpl !== fs);
  const io = isCustomFs ? { ...fs, ...fsImpl } : fs;
  const preservePosixMode = platform !== 'win32' && Number.isInteger(originalMode) && originalMode >= 0;

  if (!preservePosixMode && !isCustomFs) {
    atomicWriteJsonSync(filePath, content, { raw: true });
    return;
  }

  const targetMode = preservePosixMode ? (originalMode & 0o7777) : null;
  const createMode = preservePosixMode ? (targetMode & 0o777) : undefined;
  const tmpPath = `${filePath}.${process.pid}.${crypto.randomBytes(6).toString('hex')}.tmp`;

  let existConflict = false;
  let renamed = false;
  try {
    const writeOpts = createMode !== undefined
      ? { encoding: 'utf8', mode: createMode, flag: 'wx' }
      : { encoding: 'utf8', flag: 'wx' };
    try {
      io.writeFileSync(tmpPath, content, writeOpts);
    } catch (err) {
      if (err?.code === 'EEXIST') existConflict = true;
      throw err;
    }
    if (preservePosixMode) {
      io.chmodSync(tmpPath, targetMode);
    }
    io.renameSync(tmpPath, filePath);
    renamed = true;
  } finally {
    if (!renamed && !existConflict) {
      try {
        if (io.existsSync(tmpPath)) {
          io.unlinkSync(tmpPath);
        }
      } catch {
        // Best-effort temp cleanup on failed write/chmod/rename
      }
    }
  }
}

export function runCodemod(options = {}) {
  try {
    if (!options || typeof options !== 'object') {
      return { ok: false, error: 'Invalid options', scannedFiles: 0, modifiedFiles: [], syntaxVerified: 0, rolledBack: [] };
    }

    const {
      find = '',
      replace = '',
      isRegex = false,
      dryRun = false,
      wordBoundary = false,
      fsImpl = null,
      platform = process.platform
    } = options;

    if (!find || typeof find !== 'string' && !(find instanceof RegExp)) {
      return { ok: false, error: 'Target pattern (find) is required', scannedFiles: 0, modifiedFiles: [], syntaxVerified: 0, rolledBack: [] };
    }

    const hasExplicitRootDir = options.rootDir !== undefined;
    if (hasExplicitRootDir && (typeof options.rootDir !== 'string' || !options.rootDir.trim())) {
      return { ok: false, error: 'Invalid rootDir', scannedFiles: 0, modifiedFiles: [], syntaxVerified: 0, rolledBack: [] };
    }
    const targetDir = hasExplicitRootDir ? path.resolve(options.rootDir) : process.cwd();
    if (!fs.existsSync(targetDir)) {
      return { ok: false, error: `Directory not found: ${targetDir}`, scannedFiles: 0, modifiedFiles: [], syntaxVerified: 0, rolledBack: [] };
    }

    const hasExplicitExtensions = options.extensions !== undefined;
    const validExts = hasExplicitExtensions
      ? (Array.isArray(options.extensions)
        ? Array.from(new Set(
          options.extensions
            .map((e) => (typeof e === 'string' ? e.trim().toLowerCase() : ''))
            .map((e) => (e ? (e.startsWith('.') ? e : `.${e}`) : ''))
            .filter((e) => e.length > 1 && !/^\.+$/.test(e))
        ))
        : [])
      : DEFAULT_EXTS;
    if (hasExplicitExtensions && validExts.length === 0) {
      return { ok: false, error: 'At least one valid extension is required', scannedFiles: 0, modifiedFiles: [], syntaxVerified: 0, rolledBack: [] };
    }

    let searchPattern;
    try {
      const rawFind = find instanceof RegExp ? find.source : String(find);
      const extraFlags = find instanceof RegExp ? find.flags.replace(/[gy]/g, '') : '';
      if (isRegex || find instanceof RegExp) {
        const patternStr = wordBoundary ? `(?<![A-Za-z0-9_$])(?:${rawFind})(?![A-Za-z0-9_$])` : rawFind;
        searchPattern = new RegExp(patternStr, `g${extraFlags}`);
      } else {
        const escaped = escapeRegex(rawFind);
        const patternStr = wordBoundary ? `(?<![A-Za-z0-9_$])${escaped}(?![A-Za-z0-9_$])` : escaped;
        searchPattern = new RegExp(patternStr, 'g');
      }
    } catch (err) {
      return { ok: false, error: `Regex compilation failed: ${err.message}`, scannedFiles: 0, modifiedFiles: [], syntaxVerified: 0, rolledBack: [] };
    }

    const readFs = fsImpl && fsImpl !== fs ? { ...fs, ...fsImpl } : fs;
    const allFiles = collectFiles(targetDir, validExts);
    const modifiedFiles = [];
    const rolledBack = [];
    const rollbackFailed = [];
    const backupSnapshot = {};
    const backupModes = {};
    const pendingWrites = [];
    let syntaxVerified = 0;

    // Pass 1: compute replacements and verify syntax in memory before touching disk
    for (const filePath of allFiles) {
      let content;
      let originalMode = null;
      try {
        content = readFs.readFileSync(filePath, 'utf8');
        const stat = readFs.statSync(filePath);
        if (Number.isInteger(stat?.mode)) {
          originalMode = stat.mode & 0o7777;
        }
      } catch {
        continue;
      }

      if (!searchPattern.test(content)) {
        continue;
      }
      searchPattern.lastIndex = 0;

      const replaceStr = String(replace ?? '');
      const newContent = (isRegex || find instanceof RegExp)
        ? content.replace(searchPattern, replaceStr)
        : content.replace(searchPattern, () => replaceStr);
      if (newContent === content) continue;

      if (dryRun) {
        modifiedFiles.push({ path: filePath, originalSize: content.length, newSize: newContent.length });
        continue;
      }

      const verdict = verifyContentSyntax(newContent, filePath);
      if (verdict && !verdict.valid) {
        rolledBack.push({ path: filePath, reason: (verdict.error || 'Syntax check failed').trim() });
        continue;
      }

      backupSnapshot[filePath] = content;
      backupModes[filePath] = originalMode;
      pendingWrites.push({
        filePath,
        content,
        newContent,
        mode: originalMode,
        verified: Boolean(verdict?.checked),
      });
    }

    // Persist backup snapshot BEFORE mutating any target files on disk
    if (!dryRun && pendingWrites.length > 0) {
      try {
        const baseBackupDir = fs.lstatSync(targetDir).isFile() ? path.dirname(targetDir) : targetDir;
        const cacheDir = path.join(baseBackupDir, '.cache');
        fs.mkdirSync(cacheDir, { recursive: true });
        atomicWriteJsonSync(path.join(cacheDir, 'codemod-backup.json'), backupSnapshot);
      } catch {
        // Non-fatal backup persistence
      }
    }

    // Pass 2: write pre-verified edits to disk atomically; roll back all written files on any write failure
    const writeIo = { platform, fsImpl };
    let writeError = null;
    for (const entry of pendingWrites) {
      const { filePath, content, newContent, mode, verified } = entry;
      try {
        atomicWriteTextWithModeSync(filePath, newContent, mode, writeIo);
      } catch (writeErr) {
        writeError = writeErr;
        rolledBack.push({ path: filePath, reason: `Write failure: ${writeErr.message}` });
        for (const written of modifiedFiles) {
          const orig = backupSnapshot[written.path];
          if (typeof orig !== 'string') continue;
          try {
            atomicWriteTextWithModeSync(written.path, orig, backupModes[written.path], writeIo);
            rolledBack.push({ path: written.path, reason: 'Rolled back after Pass 2 write failure' });
          } catch (rbErr) {
            rollbackFailed.push({ path: written.path, reason: `Rollback failure: ${rbErr.message}` });
          }
        }
        modifiedFiles.length = 0;
        syntaxVerified = 0;
        break;
      }
      if (verified) syntaxVerified++;
      modifiedFiles.push({ path: filePath, originalSize: content.length, newSize: newContent.length });
    }

    return {
      ok: !writeError && rollbackFailed.length === 0,
      ...(writeError ? { error: `Write failure: ${writeError.message}` } : {}),
      scannedFiles: allFiles.length,
      modifiedFiles,
      syntaxVerified,
      rolledBack,
      ...(rollbackFailed.length > 0 ? { rollbackFailed } : {}),
    };
  } catch (err) {
    return {
      ok: false,
      error: err.message,
      scannedFiles: 0,
      modifiedFiles: [],
      syntaxVerified: 0,
      rolledBack: []
    };
  }
}

// CLI runner
const isMain = (() => {
  if (!process.argv[1]) return false;
  const self = path.resolve(fileURLToPath(import.meta.url));
  const arg = path.resolve(process.argv[1]);
  return process.platform === 'win32' ? self.toLowerCase() === arg.toLowerCase() : self === arg;
})();
if (isMain) {
  const args = process.argv.slice(2);
  let rootDir = process.cwd();
  let rootDirSet = false;
  let find = '';
  let replace = '';
  let replaceSet = false;
  let isRegex = false;
  let wordBoundary = false;
  let dryRun = false;
  let extensions = DEFAULT_EXTS;
  let extensionsSet = false;

  for (let i = 0; i < args.length; i++) {
    const arg = args[i];
    if (arg === '--help' || arg === '-h') {
      console.log(
        'Usage: node run-codemod.mjs [rootDir] --find <pattern> --replace <replacement> [--regex] [--word] [--ext <.js,.mjs,...>] [--dry-run]'
      );
      process.exit(0);
    } else if (arg.startsWith('--find=')) {
      find = arg.slice('--find='.length);
    } else if (arg === '--find') {
      if (i + 1 >= args.length) {
        console.log(JSON.stringify({ ok: false, error: 'Missing value for --find' }, null, 2));
        process.exit(1);
      }
      find = args[++i];
    } else if (arg.startsWith('--replace=')) {
      replace = arg.slice('--replace='.length);
      replaceSet = true;
    } else if (arg === '--replace') {
      if (i + 1 >= args.length) {
        console.log(JSON.stringify({ ok: false, error: 'Missing value for --replace' }, null, 2));
        process.exit(1);
      }
      replace = args[++i];
      replaceSet = true;
    } else if (arg === '--regex') {
      isRegex = true;
    } else if (arg === '--word') {
      wordBoundary = true;
    } else if (arg === '--dry-run') {
      dryRun = true;
    } else if (arg.startsWith('--ext=')) {
      extensions = arg.slice('--ext='.length).split(',').map((s) => s.trim()).filter(Boolean);
      extensionsSet = true;
    } else if (arg === '--ext') {
      if (i + 1 >= args.length) {
        console.log(JSON.stringify({ ok: false, error: 'Missing value for --ext' }, null, 2));
        process.exit(1);
      }
      extensions = args[++i].split(',').map((s) => s.trim()).filter(Boolean);
      extensionsSet = true;
    } else if (arg.startsWith('-')) {
      console.log(JSON.stringify({ ok: false, error: `Unknown flag: ${arg}` }, null, 2));
      process.exit(1);
    } else {
      if (rootDirSet) {
        console.log(JSON.stringify({ ok: false, error: `Unexpected positional argument: ${arg}` }, null, 2));
        process.exit(1);
      }
      rootDir = arg;
      rootDirSet = true;
    }
  }

  if (!replaceSet) {
    console.log(JSON.stringify({ ok: false, error: 'Missing required flag: --replace' }, null, 2));
    process.exit(1);
  }

  const result = runCodemod({
    rootDir,
    find,
    replace,
    isRegex,
    ...(extensionsSet ? { extensions } : {}),
    dryRun,
    wordBoundary,
  });
  console.log(JSON.stringify(result, null, 2));
  process.exit(result.ok ? 0 : 1);
}
