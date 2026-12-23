#!/usr/bin/env node
/**
 * Синхронная проверка и обновление версии в package.json и plugin.json.
 * Использование:
 *   node scripts/bump-version.mjs --check
 *   node scripts/bump-version.mjs patch|minor|major|<x.y.z> [--dry-run] [--json]
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_REPO_ROOT = path.resolve(__dirname, '..');

const SEMVER_CORE_RE = /^v?(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z.-]+))?$/;
const SEMVER_PRERELEASE_PART_RE = /^[0-9A-Za-z]+(?:-[0-9A-Za-z]+)*$/;
const SEMVER_VERSION_RE_SRC = '\\d+\\.\\d+(?:\\.\\d+)?(?:-[0-9A-Za-z]+(?:[.-][0-9A-Za-z]+)*)?';
const SEMVER_EXACT_VERSION_RE_SRC = '(?!0\\.0\\.0(?![0-9A-Za-z.-]))\\d+\\.\\d+\\.\\d+(?:-[0-9A-Za-z]+(?:[.-][0-9A-Za-z]+)*)?';
const SEMVER_SETUP_VERSION_RE_SRC = '\\d+\\.\\d+(?:\\.\\d+)?(?:-(?!Setup\\.exe\\b)[0-9A-Za-z]+(?:[.-](?!Setup\\.exe\\b)[0-9A-Za-z]+)*)?';
const reVer = (prefix, suffix = '', flags = '') => new RegExp(`${prefix}${SEMVER_VERSION_RE_SRC}${suffix}`, flags);
const reExactVer = (prefix, suffix = '', flags = '') => new RegExp(`${prefix}${SEMVER_EXACT_VERSION_RE_SRC}${suffix}`, flags);

/**
 * Parses and validates a SemVer string (with optional leading `v`).
 * @param {string} raw
 * @returns {{ major: number, minor: number, patch: number, prerelease: string, version: string }}
 */
export function parseSemver(raw) {
  const str = String(raw ?? '').trim();
  const match = SEMVER_CORE_RE.exec(str);
  if (!match) {
    throw new Error(`Некорректная SemVer-версия: "${str}" (ожидается формат X.Y.Z или X.Y.Z-tag)`);
  }
  const major = Number(match[1]);
  const minor = Number(match[2]);
  const patch = Number(match[3]);
  const prerelease = match[4] || '';
  if (prerelease) {
    const parts = prerelease.split('.');
    if (!parts.every((part) => part.length > 0 && SEMVER_PRERELEASE_PART_RE.test(part))) {
      throw new Error(`Некорректная SemVer-версия: "${str}" (ожидается формат X.Y.Z или X.Y.Z-tag)`);
    }
  }
  const version = prerelease ? `${major}.${minor}.${patch}-${prerelease}` : `${major}.${minor}.${patch}`;
  return { major, minor, patch, prerelease, version };
}

/**
 * Computes the next SemVer version from a bump keyword or explicit version string.
 * @param {string} currentVersion
 * @param {string} target
 * @returns {string}
 */
export function computeNextVersion(currentVersion, target) {
  const cur = parseSemver(currentVersion);
  const cmd = String(target ?? '').trim();
  if (cmd === 'patch') return `${cur.major}.${cur.minor}.${cur.patch + 1}`;
  if (cmd === 'minor') return `${cur.major}.${cur.minor + 1}.0`;
  if (cmd === 'major') return `${cur.major + 1}.0.0`;
  return parseSemver(cmd).version;
}

function parseJsonObjectRaw(raw, label) {
  const cleaned = String(raw ?? '').replace(/^\uFEFF/, '');
  const parsed = JSON.parse(cleaned);
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Некорректный JSON-объект в ${label}`);
  }
  return parsed;
}

function readJsonObject(filePath, label) {
  if (!fs.existsSync(filePath)) {
    throw new Error(`Файл не найден: ${label} (${filePath})`);
  }
  return parseJsonObjectRaw(fs.readFileSync(filePath, 'utf8'), label);
}

/**
 * Optional companion-file version synchronization rules (runs only when files exist).
 * Keeps model names (e.g. `Flash 3.8`) and auth headers intact.
 */
const PANEL_UI_VERSION_PATTERNS = [
  [reVer('(<title>[^<]*?The Tunnel[^<]*?\\bv)', '([^<]*<\\/title>)'), (v) => `$1${v}$2`],
  [reVer('(The Tunnel\\s*·\\s*Мастер\\s+v)', '', 'g'), (v) => `$1${v}`],
  [reVer('(The Tunnel(?:\\s*·\\s*Liquid Glass)?\\s+v)', '', 'g'), (v) => `$1${v}`],
  [reVer('(Обновлён режим The Tunnel\\s+v)', '(:)', 'g'), (v) => `$1${v}$2`],
  [reVer('(id="changelogCurrentBadge"[^>]*>v)', '(<\\/span>)', 'g'), (v) => `$1${v}$2`],
];

const COMPANION_VERSION_RULES = [
  {
    rel: 'sidecars/panel/ui.html',
    patterns: PANEL_UI_VERSION_PATTERNS,
  },
  {
    rel: 'sidecars/panel/ui-src/head-body.html',
    patterns: PANEL_UI_VERSION_PATTERNS,
  },
  {
    rel: 'sidecars/panel/ui-src/js/01-workspace-wizard.js',
    patterns: PANEL_UI_VERSION_PATTERNS,
  },
  {
    rel: 'sidecars/panel/server.mjs',
    patterns: [
      [reVer("(function getPluginVersion\\(\\)[\\s\\S]*?return\\s+')", "(')"), (v) => `$1${v}$2`],
    ],
  },
  {
    rel: 'sidecars/panel/lib/panel-route-context.mjs',
    patterns: [
      [reVer("(panelLoadedVersion\\s*=\\s*')", "(')"), (v) => `$1${v}$2`],
    ],
  },
  {
    rel: 'sidecars/panel/routes/state-telemetry.mjs',
    patterns: [
      [reVer("(panelLoadedVersion\\s*=\\s*')", "(')", 'g'), (v) => `$1${v}$2`],
      [reVer("(return\\s+panelLoadedVersion\\s*\\|\\|\\s*')", "(')"), (v) => `$1${v}$2`],
    ],
  },
  {
    rel: 'sidecars/panel/sidecar.json',
    patterns: [[reVer('((?:пульт управления(?:\\s+Liquid Glass)?|control panel(?:\\s+Liquid Glass)?)\\s+v)', '', 'i'), (v) => `$1${v}`]],
  },
  {
    rel: 'Установить плагин.bat',
    patterns: [[reVer('^(title\\s+Установка\\s+The Tunnel\\s+v)', '', 'm'), (v) => `$1${v}`]],
  },
  {
    rel: 'core/hook-runner.mjs',
    patterns: [
      [reVer('(# The Tunnel\\s+v)', '', 'g'), (v) => `$1${v}`],
      [reVer("(['`](?:Автопилот|Autopilot)\\s+v)", '', 'g'), (v) => `$1${v}`],
      [reVer('(Когнитивный ИИ-Автопилот\\s+v)'), (v) => `$1${v}`],
    ],
  },
  {
    rel: 'core/hooks/hook-pure-helpers.mjs',
    patterns: [
      [reVer('(# The Tunnel\\s+v)', '', 'g'), (v) => `$1${v}`],
      [reVer("(['`](?:Автопилот|Autopilot)\\s+v)", '', 'g'), (v) => `$1${v}`],
      [reVer('(Когнитивный ИИ-Автопилот\\s+v)'), (v) => `$1${v}`],
    ],
  },
  {
    rel: 'core/hooks/pre-invocation.mjs',
    patterns: [
      [reVer('((?:# |for )The Tunnel\\s+v)', '', 'g'), (v) => `$1${v}`],
      [reVer("(['`](?:Автопилот|Autopilot)\\s+v)", '', 'g'), (v) => `$1${v}`],
      [reVer('((?:Когнитивный ИИ-Автопилот|Cognitive AI Autopilot)\\s+v)', '', 'g'), (v) => `$1${v}`],
    ],
  },
  {
    rel: 'core/ag-cli.mjs',
    patterns: [
      [
        reVer('^║(  🚀 THE TUNNEL v)', '( — GEMINI 4 \\+ 12GB RAM \\+ LOCAL GPU CLI)\\s*║(\\r?)$', 'm'),
        (v) => (_m, p1, p2, cr = '') => '║' + `${p1}${v}${p2}`.padEnd(76, ' ') + '║' + cr,
      ],
    ],
  },
  {
    rel: 'core/router-cli.mjs',
    patterns: [
      [reVer('(@description Единый интерфейс командной строки \\(CLI\\) для The Tunnel\\s+v)', '(\\.)'), (v) => `$1${v}$2`],
      [reVer("(pluginMeta\\?\\.version \\|\\|\\s*')", "(')", 'g'), (v) => `$1${v}$2`],
    ],
  },
  {
    rel: 'core/task-progress.mjs',
    patterns: [[reVer("(^\\s*version:\\s*')", "(',)", 'm'), (v) => `$1${v}$2`]],
  },
  {
    rel: 'core/progress/progress-core.mjs',
    patterns: [[reVer("(^\\s*version:\\s*')", "(',)", 'm'), (v) => `$1${v}$2`]],
  },
  {
    rel: 'core/tool-pruner.mjs',
    patterns: [[reVer('(3D Cognitive Router\\s+v)'), (v) => `$1${v}`]],
  },
  {
    rel: 'install.js',
    patterns: [
      [reVer("(srcManifest\\?\\.version \\? String\\(srcManifest\\.version\\) :\\s*')", "(')"), (v) => `$1${v}$2`],
      [reVer('(The Tunnel\\s+v)', '(:|\\s+maintenance:)', 'g'), (v) => `$1${v}$2`],
    ],
  },
  {
    rel: 'scripts/pack-release.mjs',
    patterns: [[reVer("(String\\((?:pluginJson\\.version \\|\\| pkgJson\\.version \\|\\| |version \\|\\| )')", "(')", 'g'), (v) => `$1${v}$2`]],
  },
  {
    rel: 'scripts/run-mega-diagnostic.mjs',
    patterns: [[reVer('(@description Unified 6-contour 360-degree Mega-Diagnostic CLI for The Tunnel\\s+v)', '(:)'), (v) => `$1${v}$2`]],
  },
  {
    rel: 'rules/AGENTS.md',
    patterns: [
      [reVer('^(# The Tunnel\\s+v)', '', 'm'), (v) => `$1${v}`],
      [reVer('^(## 3\\. Cache Hygiene & Guardrails \\(v)', '(\\))', 'm'), (v) => `$1${v}$2`],
    ],
  },
  {
    rel: 'agents/router-verifier.md',
    patterns: [[reVer('((?:для|in) The Tunnel\\s+v)', '(\\.)'), (v) => `$1${v}$2`]],
  },
  {
    rel: 'skills/model-router/SKILL.md',
    patterns: [
      [reVer('((?:Стратегия маршрутизации моделей|Control protocol for) The Tunnel\\s+v)'), (v) => `$1${v}`],
      [reVer('^(# The Tunnel\\s+v)', '', 'm'), (v) => `$1${v}`],
      [reVer('(^\\s*-\\s*\\*\\*v)', '(\\s+3D Task Tensor)', 'm'), (v) => `$1${v}$2`],
      [reVer('(## 2\\. (?:Autopilot Guardrails|Guardrails & Coprocessors) \\(v2\\.0 -> v)', '(\\))', 'm'), (v) => `$1${v}$2`],
      [reVer('(3\\. \\*\\*v3\\.0–v)', '(\\s+SOTA\\*\\*:)', 'm'), (v) => `$1${v}$2`],
    ],
  },
  {
    rel: 'skills/context-fork/SKILL.md',
    patterns: [
      [reVer('((?:Протоколы экономии токенов и оркестрации|protocol for) The Tunnel\\s+v)'), (v) => `$1${v}`],
      [reVer('^(# Context Fork & Token Economy(?: Runbook)? \\(v)', '', 'm'), (v) => `$1${v}`],
    ],
  },
  {
    rel: 'README.md',
    patterns: [
      [reVer('^(# The Tunnel\\s+`v)', '(`)', 'm'), (v) => `$1${v}$2`],
      [reVer('^(## Ключевые возможности\\s+v)', '', 'm'), (v) => `$1${v}`],
      [reVer('(Пульт(?: управления)?(?:\\s+The Tunnel(?:\\s*·)?)?(?:\\s+Liquid Glass)?\\s+`?v)', '(`?)', 'g'), (v) => `$1${v}$2`],
      [reVer('(Манифест плагина The Tunnel \\(v)', '(\\))'), (v) => `$1${v}$2`],
      [reVer('(Plugin manifest \\(The Tunnel v)', '(\\))'), (v) => `$1${v}$2`],
      [reVer('(alt="The Tunnel v)', '(\\s+—)', 'g'), (v) => `$1${v}$2`],
      [reVer('(Полная история изменений \\(v1\\.0\\.0 — v)', '(\\))'), (v) => `$1${v}$2`],
      [new RegExp(`(The-Tunnel-v)${SEMVER_SETUP_VERSION_RE_SRC}(-Setup\\.exe|\\.zip)`, 'g'), (v) => `$1${v}$2`],
      [reVer('(releases\\/download\\/v)', '(\\/)', 'g'), (v) => `$1${v}$2`],
      [reVer('(badge\\/release-v)', '(-)', 'g'), (v) => `$1${v}$2`],
      [reVer('(Release v)', '', 'g'), (v) => `$1${v}`],
    ],
  },
  {
    rel: 'assets/banner.svg',
    patterns: [
      [reVer('(Диспетчер моделей ИИ \\((?:Liquid Glass\\s+)?v)', '(\\))', 'g'), (v) => `$1${v}$2`],
      [reVer('(панели The Tunnel \\((?:Liquid Glass\\s+)?v)', '(\\))', 'g'), (v) => `$1${v}$2`],
      [reVer('(THE TUNNEL\\s+·\\s+v)', '', 'g'), (v) => `$1${v}`],
      [reVer('(<tspan fill="(?:#38bdf8|#f04848|#2dd4bf)">v)', '(<\\/tspan>)', 'g'), (v) => `$1${v}$2`],
      [reVer('(aria-label="The Tunnel v)', '(\\s|")', 'g'), (v) => `$1${v}$2`],
    ],
  },
  {
    rel: 'scripts/benchmark-token-roi.mjs',
    patterns: [
      [
        reExactVer("(function\\s+readPackageVersion\\(\\)(?:(?!\\r?\\n(?:export\\s+)?function\\b)[\\s\\S])*?\\breturn\\s+')", "(';)"),
        (v) => `$1${v}$2`,
      ],
    ],
  },
  {
    rel: 'core/skill-registry-bridge.mjs',
    patterns: [[reVer("('User-Agent':\\s*'antigravity-model-router\\/)", "(')"), (v) => `$1${v}$2`]],
  },
  {
    rel: 'core/plugin-updater.mjs',
    patterns: [
      [
        reExactVer("((?:(?:pluginManifest|pkgManifest|pkg|meta|parseSemver\\(rawVer\\))\\??\\.version(?:\\.trim\\(\\)\\))?)\\s*\\|\\|\\s*')", "(')", 'g'),
        (v) => `$1${v}$2`,
      ],
    ],
  },
  {
    rel: 'core/debug-logger.mjs',
    patterns: [
      [
        reExactVer("((?:(?:pluginManifest|pkgManifest|pkg|meta|parseSemver\\(rawVer\\))\\??\\.version(?:\\.trim\\(\\)\\))?)\\s*\\|\\|\\s*')", "(')", 'g'),
        (v) => `$1${v}$2`,
      ],
    ],
  },
  {
    rel: '.github/ISSUE_TEMPLATE/bug_report.md',
    patterns: [[reVer('(\\[e\\.g\\.,\\s*v)', '(\\])'), (v) => `$1${v}$2`]],
  },
];

function planCompanionVersionUpdates(root, nextVersion) {
  const planned = [];
  for (const spec of COMPANION_VERSION_RULES) {
    const absPath = path.join(root, spec.rel);
    if (!fs.existsSync(absPath)) continue;
    const orig = fs.readFileSync(absPath, 'utf8');
    let next = orig;
    for (const [re, repl] of spec.patterns) {
      const replacement = repl(nextVersion);
      next = next.replace(re, replacement);
    }
    if (next !== orig) {
      planned.push({ rel: spec.rel, absPath, orig, next });
    }
  }
  return planned;
}

const RETRYABLE_FS_CODES = new Set(['EPERM', 'EBUSY', 'EACCES']);

function sleepSync(ms) {
  const duration = Math.max(1, Number(ms) || 1);
  try {
    const sab = new SharedArrayBuffer(4);
    Atomics.wait(new Int32Array(sab), 0, 0, duration);
  } catch {
    const deadline = Date.now() + duration;
    while (Date.now() < deadline) {
      // Busy-wait fallback when Atomics.wait is unavailable
    }
  }
}

function renameWithRetrySync(srcPath, destPath, {
  maxAttempts = 6,
  baseDelayMs = 40,
  renameSync = fs.renameSync,
} = {}) {
  const attempts = Math.max(1, Number(maxAttempts) || 1);
  let lastErr = null;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      renameSync(srcPath, destPath);
      return;
    } catch (err) {
      lastErr = err;
      if (!RETRYABLE_FS_CODES.has(err?.code) || attempt >= attempts) {
        throw err;
      }
      sleepSync(baseDelayMs * attempt);
    }
  }
  throw lastErr;
}

function unlinkWithRetrySync(targetPath, {
  maxAttempts = 6,
  baseDelayMs = 40,
  unlinkSync = fs.unlinkSync,
} = {}) {
  if (!targetPath) return true;
  const attempts = Math.max(1, Number(maxAttempts) || 1);
  let lastErr = null;
  for (let attempt = 1; attempt <= attempts; attempt++) {
    try {
      unlinkSync(targetPath);
      return true;
    } catch (err) {
      if (err?.code === 'ENOENT') return true;
      lastErr = err;
      if (!RETRYABLE_FS_CODES.has(err?.code) || attempt >= attempts) {
        throw err;
      }
      sleepSync(baseDelayMs * attempt);
    }
  }
  throw lastErr;
}

function readExistingFileMode(absPath, statSync) {
  if (typeof statSync !== 'function') return null;
  try {
    const st = statSync(absPath);
    return st && Number.isInteger(st.mode) ? (st.mode & 0o777) : null;
  } catch (err) {
    if (err?.code === 'ENOENT') return null;
    throw err;
  }
}

export function writeStagedFilesWithRollback(stagedEntries, fsOps = fs) {
  const writeFileSync = fsOps?.writeFileSync || fs.writeFileSync;
  const renameSync = fsOps?.renameSync || fs.renameSync;
  const unlinkSync = fsOps?.unlinkSync || fs.unlinkSync;
  const usesRealWrite = fsOps === fs || !fsOps?.writeFileSync || fsOps.writeFileSync === fs.writeFileSync;
  const statSync = fsOps?.statSync ?? (usesRealWrite ? fs.statSync : null);
  const chmodSync = fsOps?.chmodSync ?? (usesRealWrite ? fs.chmodSync : null);
  const shouldExplicitChmod = typeof chmodSync === 'function' && (process.platform !== 'win32' || typeof fsOps?.chmodSync === 'function');
  const maxAttempts = fsOps?.maxRenameAttempts ?? 6;
  const maxUnlinkAttempts = fsOps?.maxUnlinkAttempts ?? maxAttempts;
  const baseDelayMs = fsOps?.baseRetryDelayMs ?? 40;

  const written = [];
  let activeTmpPath = '';
  try {
    for (let i = 0; i < stagedEntries.length; i++) {
      const entry = stagedEntries[i];
      const origMode = readExistingFileMode(entry.absPath, statSync);
      activeTmpPath = `${entry.absPath}.bump-tmp-${process.pid}-${i}`;
      const writeOpts = origMode !== null ? { encoding: 'utf8', mode: origMode } : 'utf8';
      writeFileSync(activeTmpPath, entry.next, writeOpts);
      if (origMode !== null && shouldExplicitChmod) {
        chmodSync(activeTmpPath, origMode);
      }
      renameWithRetrySync(activeTmpPath, entry.absPath, {
        maxAttempts,
        baseDelayMs,
        renameSync,
      });
      activeTmpPath = '';
      written.push({ entry, mode: origMode });
    }
  } catch (err) {
    const cleanupErrors = [];
    if (activeTmpPath) {
      try {
        unlinkWithRetrySync(activeTmpPath, {
          maxAttempts: maxUnlinkAttempts,
          baseDelayMs,
          unlinkSync,
        });
      } catch (cleanupErr) {
        const normalizedCleanupErr = cleanupErr instanceof Error ? cleanupErr : new Error(String(cleanupErr));
        console.error(`[bump-version] Temp file cleanup failed for "${activeTmpPath}": ${normalizedCleanupErr.message}`);
        cleanupErrors.push({
          file: activeTmpPath,
          error: normalizedCleanupErr,
        });
      }
    }
    const rollbackErrors = [];
    for (let i = written.length - 1; i >= 0; i--) {
      const { entry, mode } = written[i];
      const rollbackTmp = `${entry.absPath}.bump-rollback-${process.pid}-${i}`;
      try {
        const rbWriteOpts = mode !== null ? { encoding: 'utf8', mode } : 'utf8';
        writeFileSync(rollbackTmp, entry.orig, rbWriteOpts);
        if (mode !== null && shouldExplicitChmod) {
          chmodSync(rollbackTmp, mode);
        }
        renameWithRetrySync(rollbackTmp, entry.absPath, {
          maxAttempts,
          baseDelayMs,
          renameSync,
        });
      } catch (rbErr) {
        try {
          unlinkWithRetrySync(rollbackTmp, {
            maxAttempts: maxUnlinkAttempts,
            baseDelayMs,
            unlinkSync,
          });
        } catch (cleanupErr) {
          const normalizedCleanupErr = cleanupErr instanceof Error ? cleanupErr : new Error(String(cleanupErr));
          console.error(`[bump-version] Rollback temp cleanup failed for "${rollbackTmp}": ${normalizedCleanupErr.message}`);
          cleanupErrors.push({
            file: rollbackTmp,
            error: normalizedCleanupErr,
          });
        }
        rollbackErrors.push({
          file: entry.rel || entry.absPath,
          error: rbErr instanceof Error ? rbErr : new Error(String(rbErr)),
        });
      }
    }
    if (rollbackErrors.length > 0) {
      const details = rollbackErrors
        .map((r) => `${r.file}: ${r.error.message}`)
        .join('; ');
      const cleanupSuffix = cleanupErrors.length > 0
        ? `; temp cleanup also failed for ${cleanupErrors.length} file(s): ${cleanupErrors.map((c) => `${c.file}: ${c.error.message}`).join('; ')}`
        : '';
      console.error(`[bump-version] Rollback failed after "${err?.message || err}": ${details}${cleanupSuffix}`);
      const combined = new Error(
        `Version bump failed (${err?.message || err}) and rollback also failed for ${rollbackErrors.length} file(s): ${details}${cleanupSuffix}`,
        { cause: err }
      );
      combined.rollbackErrors = rollbackErrors;
      if (cleanupErrors.length > 0) {
        combined.cleanupErrors = cleanupErrors;
      }
      throw combined;
    }
    if (cleanupErrors.length > 0 && err && typeof err === 'object') {
      err.cleanupErrors = cleanupErrors;
    }
    throw err;
  }
}

/**
 * Checks or synchronously updates `version` across package.json, plugin.json, and existing companion files.
 * @param {{ repoRoot?: string, target?: string, dryRun?: boolean }} [options]
 */
export function syncVersionFiles(options = {}) {
  const { repoRoot = DEFAULT_REPO_ROOT, target = 'check', dryRun = false } =
    options && typeof options === 'object' && !Array.isArray(options) ? options : {};
  const root = path.resolve(repoRoot);
  const pkgPath = path.join(root, 'package.json');
  const pluginPath = path.join(root, 'plugin.json');

  if (!fs.existsSync(pkgPath)) {
    throw new Error(`Файл не найден: package.json (${pkgPath})`);
  }
  if (!fs.existsSync(pluginPath)) {
    throw new Error(`Файл не найден: plugin.json (${pluginPath})`);
  }
  const origPkgRaw = fs.readFileSync(pkgPath, 'utf8');
  const origPluginRaw = fs.readFileSync(pluginPath, 'utf8');
  const pkgJson = parseJsonObjectRaw(origPkgRaw, 'package.json');
  const pluginJson = parseJsonObjectRaw(origPluginRaw, 'plugin.json');

  const pkgVersion = parseSemver(pkgJson.version).version;
  const pluginVersion = parseSemver(pluginJson.version).version;
  const rawPkgVersion = typeof pkgJson.version === 'string' ? pkgJson.version : String(pkgJson.version ?? '');
  const rawPluginVersion = typeof pluginJson.version === 'string' ? pluginJson.version : String(pluginJson.version ?? '');
  const pkgCanonical = rawPkgVersion === pkgVersion;
  const pluginCanonical = rawPluginVersion === pluginVersion;
  const inSync = pkgVersion === pluginVersion && pkgCanonical && pluginCanonical;

  const normalizedTarget = String(target || 'check').trim();
  if (normalizedTarget === 'check') {
    return {
      ok: inSync,
      action: 'check',
      inSync,
      packageVersion: rawPkgVersion,
      pluginVersion: rawPluginVersion,
      version: inSync ? pkgVersion : '',
    };
  }

  const isRelativeBump = normalizedTarget === 'patch' || normalizedTarget === 'minor' || normalizedTarget === 'major';
  if (isRelativeBump && !inSync) {
    throw new Error(
      `Рассинхрон версий (package.json=${rawPkgVersion}, plugin.json=${rawPluginVersion}). Укажите явную версию X.Y.Z для синхронизации.`
    );
  }

  const nextVersion = computeNextVersion(pkgVersion, normalizedTarget);
  const companionPlanned = planCompanionVersionUpdates(root, nextVersion);
  const updatedFiles = ['package.json', 'plugin.json', ...companionPlanned.map((c) => c.rel)];

  if (!dryRun) {
    pkgJson.version = nextVersion;
    if (typeof pkgJson.description === 'string') {
      pkgJson.description = pkgJson.description.replace(reVer('((?:диспетчер моделей(?: ИИ)?|model router)\\s+)v', '', 'i'), `$1v${nextVersion}`);
    }
    pluginJson.version = nextVersion;
    if (typeof pluginJson.description === 'string') {
      pluginJson.description = pluginJson.description.replace(reVer('(The Tunnel\\s+)v'), `$1v${nextVersion}`);
    }
    const stagedEntries = [
      { rel: 'package.json', absPath: pkgPath, orig: origPkgRaw, next: JSON.stringify(pkgJson, null, 2) + '\n' },
      { rel: 'plugin.json', absPath: pluginPath, orig: origPluginRaw, next: JSON.stringify(pluginJson, null, 2) + '\n' },
      ...companionPlanned,
    ];
    writeStagedFilesWithRollback(stagedEntries);
  }

  return {
    ok: true,
    action: 'bump',
    inSync: true,
    previousPackageVersion: pkgVersion,
    previousPluginVersion: pluginVersion,
    version: nextVersion,
    updatedFiles,
    dryRun: Boolean(dryRun),
  };
}

/**
 * Parses CLI arguments for bump-version.mjs.
 * @param {string[]} [argv]
 */
export function parseVersionCliArgs(argv = process.argv.slice(2)) {
  const opts = {
    target: '',
    check: false,
    dryRun: false,
    json: false,
    help: false,
  };

  for (const rawArg of Array.isArray(argv) ? argv : []) {
    const arg = String(rawArg || '').trim();
    if (!arg) continue;
    if (arg === '--help' || arg === '-h') {
      opts.help = true;
    } else if (arg === '--check') {
      opts.check = true;
    } else if (arg === '--dry-run') {
      opts.dryRun = true;
    } else if (arg === '--json') {
      opts.json = true;
    } else if (arg.startsWith('-')) {
      throw new Error(`Неизвестный флаг: ${arg}`);
    } else if (opts.target) {
      throw new Error(`Лишний аргумент: ${arg} (уже задана цель "${opts.target}")`);
    } else {
      opts.target = arg;
    }
  }

  if (opts.check && opts.target) {
    throw new Error('Нельзя одновременно указывать --check и новую версию');
  }
  if (!opts.target) {
    opts.target = 'check';
  }
  return opts;
}

function printHelp() {
  console.log(
    [
      'Использование:',
      '  node scripts/bump-version.mjs [--check] [--json]',
      '  node scripts/bump-version.mjs <patch|minor|major|X.Y.Z> [--dry-run] [--json]',
    ].join('\n')
  );
}

const isMain = (() => {
  if (!process.argv[1]) return false;
  const self = path.resolve(__filename);
  const arg = path.resolve(process.argv[1]);
  return process.platform === 'win32' ? self.toLowerCase() === arg.toLowerCase() : self === arg;
})();

if (isMain) {
  let cli;
  try {
    cli = parseVersionCliArgs(process.argv.slice(2));
  } catch (err) {
    if (process.argv.slice(2).includes('--json')) {
      console.log(JSON.stringify({ ok: false, error: err.message }, null, 2));
    } else {
      console.error(`Ошибка аргументов: ${err.message}`);
    }
    process.exit(1);
  }

  if (cli.help) {
    printHelp();
    process.exit(0);
  }

  try {
    const res = syncVersionFiles({
      repoRoot: DEFAULT_REPO_ROOT,
      target: cli.target,
      dryRun: cli.dryRun,
    });
    if (cli.json) {
      console.log(JSON.stringify(res, null, 2));
    } else if (res.action === 'check') {
      if (res.inSync) {
        console.log(`Версии синхронизированы: ${res.version} (package.json + plugin.json)`);
      } else {
        console.error(`Рассинхрон версий: package.json=${res.packageVersion}, plugin.json=${res.pluginVersion}`);
      }
    } else {
      const prefix = res.dryRun ? '[dry-run] ' : '';
      console.log(
        `${prefix}Версия обновлена: ${res.previousPackageVersion} -> ${res.version} (${res.updatedFiles.join(', ')})`
      );
    }
    if (!res.ok) process.exit(1);
  } catch (err) {
    if (cli.json) {
      console.log(JSON.stringify({ ok: false, error: err.message }, null, 2));
    } else {
      console.error(`Ошибка: ${err.message}`);
    }
    process.exit(1);
  }
}
