/**
 * @file plugin-updater.mjs
 * @description Safe GitHub update checker and 1-click installer for The Tunnel plugin.
 */

import { execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { setDefaultResultOrder } from 'node:dns';
import {
  chmodSync,
  closeSync,
  copyFileSync,
  cpSync,
  existsSync,
  lstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readFileSync,
  readSync,
  readdirSync,
  realpathSync,
  renameSync,
  rmdirSync,
  rmSync,
  statSync,
  unlinkSync,
  writeFileSync,
} from 'node:fs';
import { homedir } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { isPidAlive, resolveTunnelTempDir } from './cache-dir.mjs';
import { normalizeLang } from './i18n.mjs';
import { atomicWriteJsonSync, safeReadJsonSync, sleepSync, withFileLockSync } from './safe-json.mjs';
import { appendDebugLog } from './debug-logger.mjs';

const execFileAsync = promisify(execFile);
const __dirname = dirname(fileURLToPath(import.meta.url));
const DEFAULT_PLUGIN_ROOT = resolve(__dirname, '..');

export const DEFAULT_GITHUB_REPO = 'vaszuevvas-coder/antigravity-model-router';
export const REPO_SLUG_ALIASES = new Set([
  'vaszuevvas-coder/antigravity-model-router',
  'vaszuevvas-coder/the-tunnel',
]);
export const UPDATE_CHECK_CACHE_TTL_MS = 6 * 60 * 60 * 1000;
export const MAX_UPDATE_ARCHIVE_BYTES = 80 * 1024 * 1024;
export const MAX_UPDATE_ARCHIVE_ENTRIES = 5000;
export const MAX_UPDATE_UNCOMPRESSED_BYTES = 256 * 1024 * 1024;
const MAX_CHECKSUM_MANIFEST_BYTES = 256 * 1024;

export const ALLOWED_GITHUB_HOSTS = new Set([
  'github.com',
  'api.github.com',
  'codeload.github.com',
  'raw.githubusercontent.com',
  'objects.githubusercontent.com',
  'release-assets.githubusercontent.com',
]);

export const PRESERVED_ROOT_ENTRIES = new Set([
  'router-state.json',
  '.cache',
  'checkpoints',
  'backups',
  '.git',
  '.shadow',
  'node_modules',
  'scratch',
  '.agents',
]);

const activeJobs = new Map();

function normJobKey(p = '') {
  try {
    const abs = resolve(String(p || ''));
    return process.platform === 'win32' ? abs.toLowerCase() : abs;
  } catch {
    return String(p || '');
  }
}

function resolvePluginRoot(pluginRoot = '') {
  const clean = typeof pluginRoot === 'string' ? pluginRoot.trim() : '';
  return clean ? resolve(clean) : DEFAULT_PLUGIN_ROOT;
}

function getCacheFilePath(pluginRoot = '') {
  return join(resolvePluginRoot(pluginRoot), '.cache', 'plugin-update-check.json');
}

function getStatusFilePath(pluginRoot = '') {
  return join(resolvePluginRoot(pluginRoot), '.cache', 'plugin-update-status.json');
}

function createIdleStatus(pluginRoot = '') {
  return {
    ok: true,
    active: false,
    phase: 'idle',
    percent: 0,
    downloadedBytes: 0,
    totalBytes: 0,
    pluginRoot: resolvePluginRoot(pluginRoot),
    installedTarget: '',
    targetVersion: '',
    needsRestart: false,
    appliedByPid: 0,
    startedAt: 0,
    updatedAt: 0,
    finishedAt: 0,
    statusText: '',
    statusTextRu: '',
    statusTextEn: '',
    error: '',
    dismissed: false,
    checksumVerified: false,
  };
}

/**
 * Parses a SemVer string such as "v3.34.0" or "3.34.0-rc.1".
 * @param {string} rawVersion
 * @returns {{ major: number, minor: number, patch: number, prerelease: string[], version: string } | null}
 */
export function parseSemver(rawVersion = '') {
  if (typeof rawVersion !== 'string') return null;
  const trimmed = rawVersion.trim().replace(/^v/i, '');
  const m = /^(\d+)\.(\d+)\.(\d+)(?:-([0-9A-Za-z.-]+))?(?:\+([0-9A-Za-z.-]+))?$/.exec(trimmed);
  if (!m) return null;
  if (m[4] && (m[4].startsWith('.') || m[4].endsWith('.') || m[4].includes('..'))) return null;
  if (m[5] && (m[5].startsWith('.') || m[5].endsWith('.') || m[5].includes('..'))) return null;
  const major = Number(m[1]);
  const minor = Number(m[2]);
  const patch = Number(m[3]);
  if (!Number.isInteger(major) || !Number.isInteger(minor) || !Number.isInteger(patch)) return null;
  const preRaw = m[4] || '';
  const prerelease = preRaw ? preRaw.split('.') : [];
  const version = `${major}.${minor}.${patch}${preRaw ? `-${preRaw}` : ''}`;
  return { major, minor, patch, prerelease, version };
}

/**
 * Compares two SemVer strings (-1 if a < b, 0 if equal, 1 if a > b).
 * Returns 0 if either version is invalid.
 * @param {string} a
 * @param {string} b
 * @returns {-1 | 0 | 1}
 */
export function compareSemver(a = '', b = '') {
  const pa = parseSemver(String(a || ''));
  const pb = parseSemver(String(b || ''));
  if (!pa || !pb) return 0;

  for (const field of ['major', 'minor', 'patch']) {
    if (pa[field] > pb[field]) return 1;
    if (pa[field] < pb[field]) return -1;
  }

  const aPre = pa.prerelease;
  const bPre = pb.prerelease;
  if (aPre.length === 0 && bPre.length === 0) return 0;
  if (aPre.length === 0) return 1;
  if (bPre.length === 0) return -1;

  const len = Math.max(aPre.length, bPre.length);
  for (let i = 0; i < len; i++) {
    if (i >= aPre.length) return -1;
    if (i >= bPre.length) return 1;
    const x = aPre[i];
    const y = bPre[i];
    if (x === y) continue;
    const xNum = /^\d+$/.test(x);
    const yNum = /^\d+$/.test(y);
    if (xNum && yNum) {
      const xn = Number(x);
      const yn = Number(y);
      if (xn !== yn) return xn > yn ? 1 : -1;
    } else if (xNum !== yNum) {
      // Numeric pre-release identifiers have lower precedence than non-numeric ones per SemVer 2.0.0
      return xNum ? -1 : 1;
    } else {
      return x > y ? 1 : -1;
    }
  }
  return 0;
}

/**
 * Validates that a download or API URL uses HTTPS and belongs to an allowlisted GitHub host.
 * @param {string} rawUrl
 * @returns {boolean}
 */
export function isAllowedGitHubUrl(rawUrl = '') {
  if (typeof rawUrl !== 'string') return false;
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.length > 1024 || /[\r\n\0]/.test(trimmed)) return false;
  try {
    const u = new URL(trimmed);
    if (u.protocol !== 'https:') return false;
    if (u.username || u.password) return false;
    return ALLOWED_GITHUB_HOSTS.has(String(u.hostname || '').toLowerCase());
  } catch {
    return false;
  }
}

function getAcceptedRepoSlugsLower(expectedRepo = DEFAULT_GITHUB_REPO) {
  const repo = parseGitHubRepoSlug(expectedRepo) || DEFAULT_GITHUB_REPO;
  const repoLower = repo.toLowerCase();
  if (REPO_SLUG_ALIASES.has(repoLower)) {
    return REPO_SLUG_ALIASES;
  }
  return new Set([repoLower]);
}

/**
 * Checks whether a candidate GitHub repo slug matches the expected repo (or a trusted official alias).
 * Never relaxes pinning for unrelated or custom third-party repositories.
 * @param {string} candidateRepo
 * @param {string} [expectedRepo]
 * @returns {boolean}
 */
export function isCompatibleRepoSlug(candidateRepo = '', expectedRepo = DEFAULT_GITHUB_REPO) {
  const parsedCandidate = parseGitHubRepoSlug(candidateRepo);
  if (!parsedCandidate) return false;
  return getAcceptedRepoSlugsLower(expectedRepo).has(parsedCandidate.toLowerCase());
}

/**
 * Validates that a plugin download or checksum URL points strictly to the pinned GitHub repository
 * (or its trusted official rename alias during repository migration).
 * Prevents arbitrary third-party GitHub repo downloads while allowing CDN redirects inside downloadUpdateArchive.
 * @param {string} rawUrl
 * @param {string} [expectedRepo]
 * @returns {boolean}
 */
export function isAllowedPluginDownloadUrl(rawUrl = '', expectedRepo = DEFAULT_GITHUB_REPO) {
  if (!isAllowedGitHubUrl(rawUrl)) return false;
  const acceptedRepos = getAcceptedRepoSlugsLower(expectedRepo);
  try {
    const u = new URL(rawUrl.trim());
    const host = String(u.hostname || '').toLowerCase();
    let decodedPath = '';
    try {
      decodedPath = decodeURIComponent(u.pathname || '');
    } catch {
      return false;
    }
    if (!decodedPath || decodedPath.includes('..') || decodedPath.includes('\\') || decodedPath.includes('\0')) {
      return false;
    }
    const pathLower = decodedPath.toLowerCase();
    for (const repoLower of acceptedRepos) {
      if (host === 'github.com') {
        if (pathLower.startsWith(`/${repoLower}/releases/download/`) || pathLower.startsWith(`/${repoLower}/archive/`)) {
          return true;
        }
      } else if (host === 'codeload.github.com') {
        if (pathLower.startsWith(`/${repoLower}/zip/`)) {
          return true;
        }
      } else if (host === 'api.github.com') {
        if (pathLower.startsWith(`/repos/${repoLower}/zipball`)) {
          return true;
        }
      } else if (host === 'raw.githubusercontent.com') {
        if (pathLower.startsWith(`/${repoLower}/`)) {
          return true;
        }
      }
    }
    return false;
  } catch {
    return false;
  }
}

/**
 * Parses a lowercase 64-char SHA-256 hex digest from raw digest or checksum text.
 * @param {string} raw
 * @returns {string}
 */
export function parseSha256Hex(raw = '') {
  if (typeof raw !== 'string') return '';
  const cleaned = raw.trim().replace(/^sha256:/i, '').trim();
  const direct = /^([0-9a-f]{64})$/i.exec(cleaned);
  if (direct) return direct[1].toLowerCase();
  const lineMatch = /^([0-9a-f]{64})\s+\S+/i.exec(cleaned);
  return lineMatch ? lineMatch[1].toLowerCase() : '';
}

function extractChecksumFromManifestText(rawText = '', archiveName = '') {
  if (typeof rawText !== 'string' || !rawText.trim()) return '';
  const lines = rawText.split(/\r?\n/).map((l) => l.trim()).filter(Boolean);
  const targetBase = String(archiveName || '').trim().toLowerCase();
  let firstHex = '';
  let hasNamedColumns = false;
  for (const line of lines) {
    const m = /^(?:sha256:)?([0-9a-f]{64})(?:\s+\*?(.+))?$/i.exec(line);
    if (!m) continue;
    const hex = m[1].toLowerCase();
    if (!firstHex) firstHex = hex;
    const fileCol = String(m[2] || '').trim().toLowerCase();
    if (fileCol) hasNamedColumns = true;
    if (targetBase && fileCol && (fileCol === targetBase || fileCol.endsWith(`/${targetBase}`) || fileCol.endsWith(`\\${targetBase}`))) {
      return hex;
    }
  }
  return lines.length === 1 && !hasNamedColumns ? firstHex : '';
}

function computeFileSha256Hex(filePath) {
  const buf = readFileSync(filePath);
  return createHash('sha256').update(buf).digest('hex').toLowerCase();
}

/**
 * Extracts `owner/repo` slug from a GitHub URL or slug string.
 * @param {string} rawRepo
 * @returns {string}
 */
export function parseGitHubRepoSlug(rawRepo = '') {
  if (typeof rawRepo !== 'string') return '';
  const trimmed = rawRepo.trim().replace(/\/+$/, '');
  if (!trimmed) return '';
  if (/^[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+$/.test(trimmed)) {
    return trimmed.replace(/\.git$/i, '');
  }
  try {
    const u = new URL(trimmed);
    if (u.hostname.toLowerCase() !== 'github.com') return '';
    const parts = u.pathname.replace(/^\/+|\/+$/g, '').split('/');
    if (parts.length >= 2 && parts[0] && parts[1]) {
      return `${parts[0]}/${parts[1].replace(/\.git$/i, '')}`;
    }
  } catch {}
  return '';
}

/**
 * Reads plugin metadata (version and GitHub repo) from plugin.json with package.json fallback.
 * @param {string} [pluginRoot]
 */
export function readPluginMeta(pluginRoot = '') {
  const root = resolvePluginRoot(pluginRoot);
  const pluginManifest = safeReadJsonSync(join(root, 'plugin.json'), null, { selfHeal: false });
  const pkgManifest = safeReadJsonSync(join(root, 'package.json'), null, { selfHeal: false });

  const rawVer = (typeof pluginManifest?.version === 'string' && pluginManifest.version.trim())
    || (typeof pkgManifest?.version === 'string' && pkgManifest.version.trim())
    || '4.14.2';
  const version = parseSemver(rawVer)?.version || '4.14.2';

  const rawRepo =
    pluginManifest?.repository?.url
    || pluginManifest?.repository
    || pluginManifest?.homepage
    || pkgManifest?.repository?.url
    || pkgManifest?.repository
    || '';
  const repo = parseGitHubRepoSlug(typeof rawRepo === 'string' ? rawRepo : '') || DEFAULT_GITHUB_REPO;

  return {
    pluginRoot: root,
    version,
    repo,
    homepage: `https://github.com/${repo}`,
  };
}

/**
 * Returns true in automated test contexts so existing tests never make live network calls to GitHub.
 * @returns {boolean}
 */
export function isUpdateCheckDisabledByEnv() {
  if (process.env.TUNNEL_DISABLE_UPDATE_CHECK === '1') return true;
  if (typeof process.env.TUNNEL_TEST_STATE_PATH === 'string' && process.env.TUNNEL_TEST_STATE_PATH.trim()) return true;
  if (process.env.NODE_TEST_CONTEXT) return true;
  return false;
}

function compactUpdateError(err, maxLen = 220) {
  const raw = String(err?.message || err || 'Unknown error').replace(/\s+/g, ' ').trim();
  if (raw.length <= maxLen) return raw;
  return `${raw.slice(0, maxLen - 1)}…`;
}

function formatUpdateError(err, lang = 'ru', maxLen = 220) {
  const raw = compactUpdateError(err, maxLen);
  const isEn = normalizeLang(lang, 'ru') === 'en';
  if (/HTTP\s*403\b|rate\s*limit/i.test(raw)) {
    return isEn ? `GitHub rate limit reached (${raw})` : `Лимит запросов GitHub (${raw})`;
  }
  if (/HTTP\s*404\b/i.test(raw)) {
    return isEn ? `Release archive not found on GitHub (${raw})` : `Архив релиза не найден на GitHub (${raw})`;
  }
  if (/AbortError|TimeoutError|timed out|timeout/i.test(raw)) {
    return isEn ? `Connection timed out (${raw})` : `Превышено время ожидания сети (${raw})`;
  }
  if (/ENOTFOUND|ECONNREFUSED|ECONNRESET|fetch failed|network/i.test(raw)) {
    return isEn ? `Network error connecting to GitHub (${raw})` : `Ошибка сети при подключении к GitHub (${raw})`;
  }
  if (/EBUSY|EPERM|EACCES/i.test(raw)) {
    return isEn ? `Plugin file is locked by another process (${raw})` : `Файл плагина занят другим процессом (${raw})`;
  }
  return raw;
}

let ipv4DnsConfigured = false;
function ensureIpv4FirstDns() {
  if (ipv4DnsConfigured) return;
  ipv4DnsConfigured = true;
  try {
    setDefaultResultOrder('ipv4first');
  } catch {}
}

function isRetryableNetworkError(err) {
  const name = String(err?.name || '');
  const code = String(err?.code || err?.cause?.code || '');
  const msg = String(err?.message || err || '');
  return /AbortError|TimeoutError|timed out|timeout|fetch failed|ECONNRESET|ECONNREFUSED|ENOTFOUND|EAI_AGAIN|ETIMEDOUT|UND_ERR/i.test(
    `${name} ${code} ${msg}`
  );
}

let cachedSystemProxy = { checkedAt: 0, url: '' };
function sanitizeProxyUrl(raw = '') {
  const s = String(raw || '').trim();
  if (!s || /[\s\r\n\0]/.test(s)) return '';
  const withProto = /^[a-z][a-z0-9+.-]*:\/\//i.test(s) ? s : `http://${s}`;
  try {
    const u = new URL(withProto);
    if (!u.hostname || (u.protocol !== 'http:' && u.protocol !== 'https:' && u.protocol !== 'socks5:' && u.protocol !== 'socks5h:')) {
      return '';
    }
    return u.href.replace(/\/+$/, '');
  } catch {
    return '';
  }
}

async function detectSystemProxyUrl() {
  const envRaw = process.env.HTTPS_PROXY || process.env.https_proxy || process.env.HTTP_PROXY || process.env.http_proxy || process.env.ALL_PROXY || process.env.all_proxy || '';
  const envProxy = sanitizeProxyUrl(envRaw);
  if (envProxy) return envProxy;

  if (process.platform !== 'win32') return '';
  const now = Date.now();
  if (now - cachedSystemProxy.checkedAt < 60_000) {
    return cachedSystemProxy.url;
  }

  let detected = '';
  try {
    const { stdout } = await execFileAsync(
      'reg',
      ['query', 'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Internet Settings'],
      { windowsHide: true, timeout: 2500 }
    );
    const enabledMatch = /ProxyEnable\s+REG_DWORD\s+0x([0-9a-f]+)/i.exec(stdout);
    const enabled = enabledMatch ? parseInt(enabledMatch[1], 16) !== 0 : false;
    if (enabled) {
      const serverMatch = /ProxyServer\s+REG_SZ\s+([^\r\n]+)/i.exec(stdout);
      const rawServer = (serverMatch?.[1] || '').trim();
      if (rawServer) {
        let candidate = rawServer;
        if (rawServer.includes('=')) {
          const parts = rawServer.split(';').map((p) => p.trim()).filter(Boolean);
          const httpsPart = parts.find((p) => /^https=/i.test(p));
          const httpPart = parts.find((p) => /^http=/i.test(p));
          const socksPart = parts.find((p) => /^socks=/i.test(p));
          const chosen = httpsPart || httpPart || socksPart || parts[0] || '';
          const eqIdx = chosen.indexOf('=');
          const scheme = eqIdx > 0 ? chosen.slice(0, eqIdx).toLowerCase() : '';
          const hostPort = eqIdx > 0 ? chosen.slice(eqIdx + 1).trim() : chosen;
          candidate = scheme === 'socks' ? `socks5h://${hostPort}` : `http://${hostPort}`;
        }
        detected = sanitizeProxyUrl(candidate);
      }
    }
  } catch {}

  cachedSystemProxy = { checkedAt: now, url: detected };
  return detected;
}

async function defaultFallbackHttpGet(url, { headers = {}, timeoutMs = 15000, followRedirects = true } = {}) {
  if (!isAllowedGitHubUrl(url)) {
    throw new Error('Untrusted GitHub URL');
  }
  const curlBin = process.platform === 'win32' ? 'curl.exe' : 'curl';
  const maxSecs = String(Math.max(2, Math.ceil((Number(timeoutMs) || 15000) / 1000)));
  const proxyUrl = await detectSystemProxyUrl();
  const marker = '__TUNNEL_CURL_META__';
  const args = [
    '-4',
    '-sS',
    '--max-time',
    maxSecs,
    '-w',
    `\n${marker}\n%{http_code}\n%{redirect_url}\n%{url_effective}`,
  ];
  if (followRedirects) {
    args.push('-L', '--max-redirs', '5');
  }
  if (proxyUrl) {
    args.push('--proxy', proxyUrl);
  }
  for (const [k, v] of Object.entries(headers || {})) {
    if (!k || v === undefined || v === null) continue;
    args.push('-H', `${k}: ${String(v)}`);
  }
  args.push(url);

  const { stdout } = await execFileAsync(curlBin, args, {
    windowsHide: true,
    timeout: Math.max(5000, (Number(timeoutMs) || 15000) + 3000),
    maxBuffer: 4 * 1024 * 1024,
  });

  const idx = stdout.lastIndexOf(`\n${marker}\n`);
  if (idx < 0) {
    throw new Error('Malformed curl response');
  }
  const body = stdout.slice(0, idx);
  const metaLines = stdout.slice(idx + marker.length + 2).split(/\r?\n/);
  const status = Number(metaLines[0] || 0);
  const redirectUrl = String(metaLines[1] || '').trim();
  const effectiveUrl = String(metaLines[2] || '').trim() || url;

  if (effectiveUrl && !isAllowedGitHubUrl(effectiveUrl)) {
    throw new Error(`Untrusted redirect target: ${effectiveUrl}`);
  }
  return {
    ok: status >= 200 && status < 300,
    status,
    url: effectiveUrl,
    headers: {
      get: (key) => (String(key || '').toLowerCase() === 'location' ? redirectUrl : ''),
    },
    json: async () => JSON.parse(body),
    text: async () => body,
  };
}

async function defaultFallbackDownloadFile(
  urlStr,
  destZipPath,
  currentVersion,
  { timeoutMs = 45000, onProgress = null } = {}
) {
  if (!isAllowedGitHubUrl(urlStr)) {
    throw new Error('Untrusted download URL');
  }
  const curlBin = process.platform === 'win32' ? 'curl.exe' : 'curl';
  const maxSecs = String(Math.max(5, Math.ceil((Number(timeoutMs) || 45000) / 1000)));
  const proxyUrl = await detectSystemProxyUrl();
  const args = [
    '-4',
    '-sS',
    '-L',
    '--max-redirs',
    '5',
    '--max-time',
    maxSecs,
    '--max-filesize',
    String(MAX_UPDATE_ARCHIVE_BYTES),
    '-A',
    `antigravity-model-router/${currentVersion}`,
    '-o',
    destZipPath,
    '-w',
    '%{http_code}\n%{url_effective}',
  ];
  if (proxyUrl) {
    args.push('--proxy', proxyUrl);
  }
  args.push(urlStr);

  const cleanupDest = () => {
    try {
      if (existsSync(destZipPath)) unlinkSync(destZipPath);
    } catch {}
  };

  let stdout = '';
  try {
    ({ stdout } = await execFileAsync(curlBin, args, {
      windowsHide: true,
      timeout: Math.max(8000, (Number(timeoutMs) || 45000) + 5000),
      maxBuffer: 1024 * 1024,
    }));
  } catch (err) {
    cleanupDest();
    throw err;
  }

  const lines = String(stdout || '').trim().split(/\r?\n/);
  const status = Number(lines[0] || 0);
  const effectiveUrl = String(lines[1] || '').trim();
  if (effectiveUrl && !isAllowedGitHubUrl(effectiveUrl)) {
    cleanupDest();
    throw new Error(`Untrusted redirect target: ${effectiveUrl}`);
  }
  if (!Number.isFinite(status) || status < 200 || status >= 300) {
    cleanupDest();
    throw new Error(`Archive download HTTP ${status || 'unknown'}`);
  }
  if (!existsSync(destZipPath)) {
    throw new Error('Downloaded update archive is empty');
  }
  const size = statSync(destZipPath).size;
  if (size <= 0) {
    cleanupDest();
    throw new Error('Downloaded update archive is empty');
  }
  if (size > MAX_UPDATE_ARCHIVE_BYTES) {
    cleanupDest();
    throw new Error(`Update archive exceeds ${MAX_UPDATE_ARCHIVE_BYTES} bytes`);
  }
  if (typeof onProgress === 'function') {
    try { onProgress(size, size); } catch {}
  }
  return size;
}

function isRestartAlreadyCompleted(status, runtimeCtx = {}) {
  if (!status || status.phase !== 'done' || !status.needsRestart || status.dismissed) {
    return false;
  }
  const ctx = runtimeCtx && typeof runtimeCtx === 'object' ? runtimeCtx : {};
  const curPid = Number.isInteger(ctx.pid) && ctx.pid > 0 ? ctx.pid : 0;
  const appliedPid = Number.isInteger(status.appliedByPid) && status.appliedByPid > 0 ? status.appliedByPid : 0;
  const serverStartedAt = Number.isFinite(Number(ctx.serverStartedAt)) && Number(ctx.serverStartedAt) > 0
    ? Number(ctx.serverStartedAt)
    : 0;
  const finishedAt = Number.isFinite(Number(status.finishedAt)) && Number(status.finishedAt) > 0
    ? Number(status.finishedAt)
    : 0;
  const runningVer = typeof ctx.runningVersion === 'string' ? ctx.runningVersion.trim() : '';
  const targetVer = typeof status.targetVersion === 'string' ? status.targetVersion.trim() : '';

  const isNewProcess = Boolean(
    (curPid && appliedPid && curPid !== appliedPid) ||
    (serverStartedAt > 0 && finishedAt > 0 && serverStartedAt > finishedAt)
  );
  if (!isNewProcess) return false;

  if (targetVer && parseSemver(targetVer)) {
    if (runningVer && parseSemver(runningVer)) {
      return compareSemver(runningVer, targetVer) >= 0;
    }
    return false;
  }
  return true;
}

const UPDATE_LOCK_LEASE_MS = 180_000;

function isLiveActiveLockRecord(record, { excludePid = 0, now = Date.now() } = {}) {
  if (!record || typeof record !== 'object' || Array.isArray(record) || record.active !== true) {
    return false;
  }
  const owningPid = Number(record.appliedByPid);
  const updatedAt = Number(record.updatedAt || 0);
  if (!Number.isInteger(owningPid) || owningPid <= 0) return false;
  if (excludePid > 0 && owningPid === excludePid) return false;
  if (!Number.isFinite(updatedAt) || updatedAt <= 0 || (now - updatedAt) >= UPDATE_LOCK_LEASE_MS) {
    return false;
  }
  return isPidAlive(owningPid);
}

/**
 * Returns the persisted or active update installer status for a plugin root.
 * Automatically clears stale `needsRestart` banners once a restarted process is
 * already running the installed version.
 * @param {string} [pluginRoot]
 * @param {{ pid?: number, serverStartedAt?: number, runningVersion?: string }} [runtimeCtx={}]
 */
export function getPluginUpdateStatus(pluginRoot = '', runtimeCtx = {}) {
  const root = resolvePluginRoot(pluginRoot);
  const mem = activeJobs.get(normJobKey(root));
  if (mem?.active === true && mem?.status) {
    return { ...mem.status };
  }
  const disk = safeReadJsonSync(getStatusFilePath(root), null, { selfHeal: false });
  if (disk && typeof disk === 'object' && !Array.isArray(disk)) {
    const base = createIdleStatus(root);
    const merged = { ...base, ...disk, pluginRoot: root };
    // Clear stale active lock left behind by an earlier process exit
    if (merged.active) {
      if (!isLiveActiveLockRecord(merged, { excludePid: process.pid })) {
        merged.active = false;
        if (merged.phase && merged.phase !== 'done' && merged.phase !== 'error' && merged.phase !== 'idle') {
          merged.phase = 'idle';
        }
      }
    }
    if (isRestartAlreadyCompleted(merged, runtimeCtx)) {
      return clearPluginUpdateStatus(root);
    }
    return merged;
  }
  return createIdleStatus(root);
}

/**
 * Clears any visible update status banner state on disk.
 * Never clobbers an active in-process or live cross-process update lock.
 * @param {string} [pluginRoot]
 */
export function clearPluginUpdateStatus(pluginRoot = '') {
  const root = resolvePluginRoot(pluginRoot);
  const rootKey = normJobKey(root);
  const mem = activeJobs.get(rootKey);
  if (mem?.active === true && mem?.status) {
    return { ...mem.status };
  }

  let safeTarget = '';
  let targetKey = '';
  try {
    safeTarget = resolveSafeInstallTarget(root);
    targetKey = safeTarget ? normJobKey(safeTarget) : '';
  } catch {}

  if (targetKey && targetKey !== rootKey) {
    const targetMem = activeJobs.get(targetKey);
    if (targetMem?.active === true && targetMem?.status) {
      return { ...targetMem.status };
    }
    if (targetMem && !targetMem.active) {
      activeJobs.delete(targetKey);
    }
  }
  if (mem && !mem.active) {
    activeJobs.delete(rootKey);
  }

  const rootStatusPath = getStatusFilePath(root);
  const targetStatusPath = safeTarget ? getStatusFilePath(safeTarget) : rootStatusPath;
  const hasSeparateTarget = Boolean(
    safeTarget &&
    targetKey &&
    targetKey !== rootKey &&
    normJobKey(targetStatusPath) !== normJobKey(rootStatusPath)
  );

  const clearUnderLocks = () => {
    const now = Date.now();
    const rootDisk = safeReadJsonSync(rootStatusPath, null, { selfHeal: false });
    if (isLiveActiveLockRecord(rootDisk, { now })) {
      return { ...createIdleStatus(root), ...rootDisk, pluginRoot: root };
    }
    if (hasSeparateTarget) {
      const targetDisk = safeReadJsonSync(targetStatusPath, null, { selfHeal: false });
      if (isLiveActiveLockRecord(targetDisk, { now })) {
        return { ...createIdleStatus(safeTarget), ...targetDisk, pluginRoot: safeTarget };
      }
    }
    const idle = { ...createIdleStatus(root), dismissed: true, updatedAt: now };
    atomicWriteJsonSync(rootStatusPath, idle);
    if (hasSeparateTarget) {
      atomicWriteJsonSync(targetStatusPath, { ...idle, pluginRoot: safeTarget });
    }
    return idle;
  };

  try {
    if (hasSeparateTarget) {
      return withFileLockSync(targetStatusPath, () =>
        withFileLockSync(rootStatusPath, clearUnderLocks)
      );
    }
    return withFileLockSync(rootStatusPath, clearUnderLocks);
  } catch {
    const fallbackDisk = safeReadJsonSync(rootStatusPath, null, { selfHeal: false });
    if (fallbackDisk && typeof fallbackDisk === 'object' && !Array.isArray(fallbackDisk)) {
      return { ...createIdleStatus(root), ...fallbackDisk, pluginRoot: root };
    }
    return { ...createIdleStatus(root), dismissed: true, updatedAt: Date.now() };
  }
}

function persistUpdateStatus(pluginRoot, nextStatus, expectedAttemptId = '') {
  const statusPath = getStatusFilePath(pluginRoot);
  const attemptId = typeof expectedAttemptId === 'string' && expectedAttemptId
    ? expectedAttemptId
    : (typeof nextStatus?.attemptId === 'string' ? nextStatus.attemptId : '');
  try {
    withFileLockSync(statusPath, () => {
      if (attemptId) {
        const cur = safeReadJsonSync(statusPath, null, { selfHeal: false });
        if (cur && typeof cur === 'object' && !Array.isArray(cur)) {
          const curAttemptId = typeof cur.attemptId === 'string' ? cur.attemptId : '';
          if (curAttemptId && curAttemptId !== attemptId) {
            return;
          }
          if (
            !curAttemptId &&
            isLiveActiveLockRecord(cur, { excludePid: Number(nextStatus?.appliedByPid) || process.pid })
          ) {
            return;
          }
        }
      }
      atomicWriteJsonSync(statusPath, nextStatus);
    });
  } catch {}
}

/**
 * Checks GitHub releases (with IPv4-first DNS, proxy/curl fallback, and release-redirect / main-branch fallbacks)
 * for newer versions. Uses a 6h disk cache unless `force: true` is passed.
 * @param {object} [options={}]
 */
export async function checkForPluginUpdate(options = {}) {
  const {
    pluginRoot = '',
    force = false,
    cacheTtlMs = UPDATE_CHECK_CACHE_TTL_MS,
    fetchFn = null,
    fallbackHttpFn = null,
    timeoutMs = 15000,
    lang = 'ru',
    allowInTests = false,
  } = options && typeof options === 'object' ? options : {};

  const meta = readPluginMeta(pluginRoot);
  const cachePath = getCacheFilePath(meta.pluginRoot);

  if (typeof fetchFn !== 'function' && !allowInTests && isUpdateCheckDisabledByEnv()) {
    return {
      ok: true,
      skipped: true,
      repo: meta.repo,
      currentVersion: meta.version,
      latestVersion: meta.version,
      updateAvailable: false,
      releaseUrl: meta.homepage,
      downloadUrl: '',
      releaseNotes: '',
      publishedAt: '',
      source: 'skipped_test_env',
      checkedAt: Date.now(),
      cached: false,
    };
  }

  if (!force) {
    const cached = safeReadJsonSync(cachePath, null, { selfHeal: false });
    if (
      cached &&
      typeof cached === 'object' &&
      cached.ok === true &&
      cached.repo === meta.repo &&
      cached.currentVersion === meta.version &&
      Number.isFinite(Number(cached.checkedAt)) &&
      (Date.now() - Number(cached.checkedAt)) < Math.max(0, Number(cacheTtlMs) || 0)
    ) {
      const updateAvailable = compareSemver(cached.latestVersion, meta.version) > 0;
      return {
        ...cached,
        updateAvailable,
        cached: true,
      };
    }
  }

  const useRealNetwork = typeof fetchFn !== 'function';
  if (useRealNetwork) {
    ensureIpv4FirstDns();
  }

  const fetchImpl = !useRealNetwork ? fetchFn : globalThis.fetch;
  if (typeof fetchImpl !== 'function') {
    return {
      ok: false,
      skipped: false,
      repo: meta.repo,
      currentVersion: meta.version,
      latestVersion: meta.version,
      updateAvailable: false,
      releaseUrl: meta.homepage,
      downloadUrl: '',
      releaseNotes: '',
      publishedAt: '',
      source: 'error',
      error: 'Fetch API unavailable',
      checkedAt: Date.now(),
      cached: false,
    };
  }

  const reqHeaders = {
    Accept: 'application/vnd.github+json',
    'User-Agent': `antigravity-model-router/${meta.version}`,
  };

  const buildSignal = () => (
    typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
      ? AbortSignal.timeout(Math.max(1000, Number(timeoutMs) || 15000))
      : undefined
  );

  const requestWithFallback = async (url, { followRedirects = true } = {}) => {
    try {
      return await fetchImpl(url, {
        headers: reqHeaders,
        redirect: followRedirects ? 'follow' : 'manual',
        signal: buildSignal(),
      });
    } catch (err) {
      if (isRetryableNetworkError(err)) {
        if (typeof fallbackHttpFn === 'function') {
          return await fallbackHttpFn(url, { headers: reqHeaders, timeoutMs, followRedirects });
        }
        if (useRealNetwork) {
          return await defaultFallbackHttpGet(url, { headers: reqHeaders, timeoutMs, followRedirects });
        }
      }
      throw err;
    }
  };

  const fetchBranchFallback = async () => {
    const rawPluginUrl = `https://raw.githubusercontent.com/${meta.repo}/main/plugin.json`;
    const branchRes = await requestWithFallback(rawPluginUrl);
    if (!branchRes || !branchRes.ok) {
      throw new Error(`GitHub manifest HTTP ${branchRes ? branchRes.status : 'unknown'}`);
    }
    const manifest = await branchRes.json();
    const parsedBranchVer = parseSemver(String(manifest?.version || ''));
    if (!parsedBranchVer) {
      throw new Error('Invalid remote plugin.json version');
    }
    return {
      latestVersion: parsedBranchVer.version,
      releaseUrl: meta.homepage,
      downloadUrl: `https://codeload.github.com/${meta.repo}/zip/refs/heads/main`,
      releaseNotes: '',
      publishedAt: '',
      source: 'branch',
    };
  };

  try {
    const releaseApiUrl = `https://api.github.com/repos/${meta.repo}/releases/latest`;
    let res = null;
    let primaryErr = null;
    try {
      res = await requestWithFallback(releaseApiUrl);
    } catch (err) {
      primaryErr = err;
    }

    let latestVersion = '';
    let releaseUrl = `${meta.homepage}/releases`;
    let downloadUrl = '';
    let releaseExpectedSha256 = '';
    let releaseChecksumUrl = '';
    let releaseNotes = '';
    let publishedAt = '';
    let source = 'release';

    if (res && res.status === 404) {
      ({ latestVersion, releaseUrl, downloadUrl, releaseNotes, publishedAt, source } = await fetchBranchFallback());
    } else if (res && res.ok) {
      const rel = await res.json();
      const rawTag = String(rel?.tag_name || '').trim();
      const parsedRelVer = parseSemver(rawTag) || parseSemver(String(rel?.name || ''));
      if (!parsedRelVer) {
        throw new Error(`Invalid release tag: ${rawTag || '?'}`);
      }
      latestVersion = parsedRelVer.version;
      if (typeof rel?.html_url === 'string' && isAllowedGitHubUrl(rel.html_url)) {
        releaseUrl = rel.html_url.trim();
      }
      const assets = Array.isArray(rel?.assets) ? rel.assets : [];
      const zipAsset = assets.find((a) => (
        typeof a?.browser_download_url === 'string' &&
        /\.zip(?:$|\?)/i.test(a.browser_download_url) &&
        isAllowedPluginDownloadUrl(a.browser_download_url, meta.repo)
      ));
      const checksumAsset = assets.find((a) => (
        typeof a?.browser_download_url === 'string' &&
        /(?:\.sha256|sha256sums(?:\.txt)?|checksums(?:\.txt)?)(?:$|\?)/i.test(a.browser_download_url) &&
        isAllowedPluginDownloadUrl(a.browser_download_url, meta.repo)
      ));
      const tagForUrl = rawTag || `v${latestVersion}`;
      if (zipAsset) {
        downloadUrl = zipAsset.browser_download_url.trim();
        releaseExpectedSha256 = parseSha256Hex(String(zipAsset?.digest || ''));
        releaseChecksumUrl = checksumAsset ? checksumAsset.browser_download_url.trim() : '';
      } else {
        downloadUrl = `https://codeload.github.com/${meta.repo}/zip/refs/tags/${encodeURIComponent(tagForUrl)}`;
      }
      releaseNotes = String(rel?.body || '').trim().slice(0, 600);
      publishedAt = typeof rel?.published_at === 'string' ? rel.published_at.trim() : '';
      source = 'release';
    } else {
      // Fallback 1: github.com/<repo>/releases/latest redirect -> /releases/tag/vX.Y.Z
      try {
        const webLatestUrl = `https://github.com/${meta.repo}/releases/latest`;
        const redirRes = await requestWithFallback(webLatestUrl, { followRedirects: false });
        if (redirRes && ((redirRes.status >= 300 && redirRes.status < 400) || redirRes.ok)) {
          const loc = String(redirRes.headers?.get?.('location') || redirRes.url || '').trim();
          const tagMatch = /\/releases\/tag\/([^/?#]+)/i.exec(loc);
          if (tagMatch && tagMatch[1]) {
            const rawTag = decodeURIComponent(tagMatch[1]);
            const parsedTagVer = parseSemver(rawTag);
            if (parsedTagVer) {
              latestVersion = parsedTagVer.version;
              releaseUrl = `https://github.com/${meta.repo}/releases/tag/${encodeURIComponent(rawTag)}`;
              downloadUrl = `https://codeload.github.com/${meta.repo}/zip/refs/tags/${encodeURIComponent(rawTag)}`;
              source = 'release_redirect';
            }
          }
        }
      } catch {}

      // Fallback 2: raw.githubusercontent.com/<repo>/main/plugin.json
      if (!latestVersion) {
        try {
          ({ latestVersion, releaseUrl, downloadUrl, releaseNotes, publishedAt, source } = await fetchBranchFallback());
        } catch {}
      }

      if (!latestVersion) {
        throw primaryErr || new Error(`GitHub API HTTP ${res ? res.status : 'unknown'}`);
      }
    }

    if (!isAllowedPluginDownloadUrl(downloadUrl, meta.repo)) {
      throw new Error('Untrusted download URL returned by GitHub');
    }

    const updateAvailable = compareSemver(latestVersion, meta.version) > 0;
    const payload = {
      ok: true,
      skipped: false,
      repo: meta.repo,
      currentVersion: meta.version,
      latestVersion,
      updateAvailable,
      releaseUrl,
      downloadUrl,
      expectedSha256: typeof releaseExpectedSha256 === 'string' ? releaseExpectedSha256 : '',
      checksumUrl: typeof releaseChecksumUrl === 'string' ? releaseChecksumUrl : '',
      releaseNotes,
      publishedAt,
      source,
      checkedAt: Date.now(),
      cached: false,
    };
    try {
      atomicWriteJsonSync(cachePath, payload);
    } catch {}
    appendDebugLog({
      level: 'info',
      source: 'plugin-updater',
      event: 'update_check_ok',
      message: `Checked GitHub (${source}): current=${meta.version}, latest=${latestVersion}, updateAvailable=${updateAvailable}`,
    }, { pluginRoot: meta.pluginRoot });
    return payload;
  } catch (err) {
    appendDebugLog({
      level: 'error',
      source: 'plugin-updater',
      event: 'update_check_error',
      message: err?.message || String(err),
      meta: { repo: meta.repo, currentVersion: meta.version },
    }, { pluginRoot: meta.pluginRoot });
    return {
      ok: false,
      skipped: false,
      repo: meta.repo,
      currentVersion: meta.version,
      latestVersion: meta.version,
      updateAvailable: false,
      releaseUrl: meta.homepage,
      downloadUrl: '',
      releaseNotes: '',
      publishedAt: '',
      source: 'error',
      error: formatUpdateError(err, lang),
      checkedAt: Date.now(),
      cached: false,
    };
  }
}

/**
 * Recursively verifies an extracted directory tree contains no symlinks or path-traversal escapes.
 * @param {string} extractDir
 * @returns {{ ok: true, fileCount: number }}
 */
export function validateExtractedTreeSafe(extractDir) {
  const baseAbs = resolve(String(extractDir || ''));
  if (!existsSync(baseAbs)) {
    throw new Error('Extracted directory does not exist');
  }
  const baseReal = realpathSync(baseAbs);
  let fileCount = 0;

  const walk = (curDir) => {
    const entries = readdirSync(curDir, { withFileTypes: true });
    for (const entry of entries) {
      const name = String(entry.name || '');
      if (!name || name === '.' || name === '..' || name.includes('\0')) {
        throw new Error(`Unsafe archive entry name: ${name}`);
      }
      const fullPath = resolve(curDir, name);
      const rel = relative(baseAbs, fullPath);
      if (!rel || rel.startsWith('..') || isAbsolute(rel)) {
        throw new Error(`Archive path escape detected: ${name}`);
      }
      const lst = lstatSync(fullPath);
      if (lst.isSymbolicLink()) {
        throw new Error(`Unsafe symlink in update archive: ${rel}`);
      }
      const entryReal = realpathSync(fullPath);
      if (entryReal !== baseReal && !entryReal.startsWith(baseReal + sep)) {
        throw new Error(`Archive realpath escape detected: ${rel}`);
      }
      if (lst.isDirectory()) {
        walk(fullPath);
      } else {
        fileCount += 1;
      }
    }
  };

  walk(baseAbs);
  return { ok: true, fileCount };
}

/**
 * Resolves the safe installation target. When running from a `.git` dev repo,
 * updates the installed plugin directory instead of clobbering uncommitted source files.
 * @param {string} [pluginRoot]
 * @param {string} [explicitTargetDir]
 * @returns {string}
 */
export function resolveSafeInstallTarget(pluginRoot = '', explicitTargetDir = '') {
  const explicit = typeof explicitTargetDir === 'string' ? explicitTargetDir.trim() : '';
  if (explicit) return resolve(explicit);
  const root = resolvePluginRoot(pluginRoot);
  if (existsSync(join(root, '.git'))) {
    return join(homedir(), '.gemini', 'config', 'plugins', 'antigravity-model-router');
  }
  return root;
}

function findExtractedPluginRoot(extractDir) {
  const base = resolve(extractDir);
  if (existsSync(join(base, 'plugin.json'))) {
    return base;
  }
  const entries = readdirSync(base, { withFileTypes: true }).filter((e) => e.isDirectory());
  for (const dirEntry of entries) {
    const candidate = join(base, dirEntry.name);
    if (existsSync(join(candidate, 'plugin.json'))) {
      return candidate;
    }
  }
  throw new Error('Update archive missing plugin.json');
}

/**
 * Inspects ZIP Central Directory entries before extraction to reject symlink entries and path traversal.
 * @param {string} zipPath
 * @returns {{ ok: boolean, entryCount: number }}
 */
export function validateZipArchivePreExtract(zipPath) {
  if (!zipPath || !existsSync(zipPath)) {
    throw new Error('Update archive does not exist');
  }
  const fileSize = statSync(zipPath).size;
  if (fileSize < 22) {
    throw new Error('Invalid or truncated ZIP archive (too small)');
  }
  const isUnsafeEntryPath = (name) => (
    !name ||
    name.includes('\0') ||
    name.startsWith('/') ||
    name.startsWith('\\') ||
    /^[A-Za-z]:/.test(name) ||
    name.split(/[\\/]/).includes('..')
  );
  const inspectZipExtraFields = (extraBuf, entryName, headerLabel) => {
    let off = 0;
    while (off < extraBuf.length) {
      if (off + 4 > extraBuf.length) {
        throw new Error(`Truncated ZIP ${headerLabel} extra field for entry: ${entryName}`);
      }
      const headerId = extraBuf.readUInt16LE(off);
      const dataSize = extraBuf.readUInt16LE(off + 2);
      const dataStart = off + 4;
      const dataEnd = dataStart + dataSize;
      if (dataEnd > extraBuf.length) {
        throw new Error(`Truncated ZIP ${headerLabel} extra field payload for entry: ${entryName}`);
      }
      // Info-ZIP Unicode Path Extra Field (0x7075): honored over header filenames by POSIX unzip/bsdtar
      if (headerId === 0x7075) {
        if (dataSize < 5) {
          throw new Error(`Malformed ZIP Unicode Path extra field for entry: ${entryName}`);
        }
        const version = extraBuf.readUInt8(dataStart);
        if (version !== 1) {
          throw new Error(`Unsupported ZIP Unicode Path extra field version for entry: ${entryName}`);
        }
        const unicodePath = extraBuf.subarray(dataStart + 5, dataEnd).toString('utf8');
        if (isUnsafeEntryPath(unicodePath) || unicodePath !== entryName) {
          throw new Error(`Unsafe or mismatched ZIP Unicode Path extra field: ${unicodePath}`);
        }
      }
      off = dataEnd;
    }
  };
  const fd = openSync(zipPath, 'r');
  try {
    const tailLen = Math.min(fileSize, 65557);
    const tailOffset = fileSize - tailLen;
    const tailBuf = Buffer.allocUnsafe(tailLen);
    if (readSync(fd, tailBuf, 0, tailLen, tailOffset) !== tailLen) {
      throw new Error('Failed to read ZIP End of Central Directory');
    }

    let eocdPos = -1;
    for (let i = tailLen - 22; i >= 0; i--) {
      if (tailBuf.readUInt32LE(i) === 0x06054b50) {
        const commentLen = tailBuf.readUInt16LE(i + 20);
        if (i + 22 + commentLen === tailLen) {
          eocdPos = i;
          break;
        }
      }
    }
    if (eocdPos === -1) {
      throw new Error('Invalid ZIP archive: missing End of Central Directory');
    }

    const cdSize = tailBuf.readUInt32LE(eocdPos + 12);
    const cdOffset = tailBuf.readUInt32LE(eocdPos + 16);
    if (cdSize === 0xffffffff || cdOffset === 0xffffffff || cdOffset + cdSize > fileSize || cdSize > 32 * 1024 * 1024) {
      throw new Error('Invalid or unsupported ZIP Central Directory bounds');
    }

    const cdBuf = Buffer.allocUnsafe(cdSize);
    if (readSync(fd, cdBuf, 0, cdSize, cdOffset) !== cdSize) {
      throw new Error('Failed to read ZIP Central Directory');
    }
    let pos = 0;
    let entryCount = 0;
    let totalUncompressedBytes = 0;
    const lfhHeaderBuf = Buffer.allocUnsafe(30);
    while (pos < cdBuf.length) {
      if (pos + 46 > cdBuf.length || cdBuf.readUInt32LE(pos) !== 0x02014b50) {
        throw new Error('Corrupted ZIP Central Directory entry');
      }
      const versionMadeBy = cdBuf.readUInt16LE(pos + 4);
      const gpFlags = cdBuf.readUInt16LE(pos + 8);
      const compressedSize = cdBuf.readUInt32LE(pos + 20);
      const uncompressedSize = cdBuf.readUInt32LE(pos + 24);
      const nameLen = cdBuf.readUInt16LE(pos + 28);
      const extraLen = cdBuf.readUInt16LE(pos + 30);
      const commentLen = cdBuf.readUInt16LE(pos + 32);
      const externalAttrs = cdBuf.readUInt32LE(pos + 38);
      const localHeaderOffset = cdBuf.readUInt32LE(pos + 42);
      const recEnd = pos + 46 + nameLen + extraLen + commentLen;
      if (recEnd > cdBuf.length) {
        throw new Error('Truncated ZIP Central Directory entry');
      }

      const encoding = (gpFlags & 0x0800) ? 'utf8' : 'latin1';
      const entryName = cdBuf.subarray(pos + 46, pos + 46 + nameLen).toString(encoding);
      if (isUnsafeEntryPath(entryName)) {
        throw new Error(`Unsafe archive entry path: ${entryName}`);
      }
      if (
        compressedSize === 0xffffffff ||
        uncompressedSize === 0xffffffff ||
        localHeaderOffset === 0xffffffff
      ) {
        throw new Error(`Unsupported ZIP64 entry size or offset for entry: ${entryName}`);
      }
      if (extraLen > 0) {
        const cdExtraBuf = cdBuf.subarray(pos + 46 + nameLen, pos + 46 + nameLen + extraLen);
        inspectZipExtraFields(cdExtraBuf, entryName, 'Central Directory');
      }
      if (localHeaderOffset + 30 > fileSize) {
        throw new Error(`Invalid ZIP Local File Header offset for entry: ${entryName}`);
      }
      if (readSync(fd, lfhHeaderBuf, 0, 30, localHeaderOffset) !== 30) {
        throw new Error(`Failed to read ZIP Local File Header for entry: ${entryName}`);
      }
      if (lfhHeaderBuf.readUInt32LE(0) !== 0x04034b50) {
        throw new Error(`Corrupted ZIP Local File Header signature for entry: ${entryName}`);
      }
      const lfhFlags = lfhHeaderBuf.readUInt16LE(6);
      const lfhCompressedSize = lfhHeaderBuf.readUInt32LE(18);
      const lfhUncompressedSize = lfhHeaderBuf.readUInt32LE(22);
      const lfhNameLen = lfhHeaderBuf.readUInt16LE(26);
      const lfhExtraLen = lfhHeaderBuf.readUInt16LE(28);
      if (lfhCompressedSize === 0xffffffff || lfhUncompressedSize === 0xffffffff) {
        throw new Error(`Unsupported ZIP64 Local File Header size for entry: ${entryName}`);
      }
      if (localHeaderOffset + 30 + lfhNameLen + lfhExtraLen > fileSize) {
        throw new Error(`Truncated ZIP Local File Header metadata for entry: ${entryName}`);
      }
      const lfhNameBuf = Buffer.allocUnsafe(lfhNameLen);
      if (lfhNameLen > 0 && readSync(fd, lfhNameBuf, 0, lfhNameLen, localHeaderOffset + 30) !== lfhNameLen) {
        throw new Error(`Failed to read ZIP Local File Header name for entry: ${entryName}`);
      }
      const lfhName = lfhNameBuf.toString((lfhFlags & 0x0800) ? 'utf8' : 'latin1');
      if (isUnsafeEntryPath(lfhName) || lfhName !== entryName) {
        throw new Error(`Unsafe or mismatched ZIP Local File Header path: ${lfhName}`);
      }
      if (lfhExtraLen > 0) {
        const lfhExtraBuf = Buffer.allocUnsafe(lfhExtraLen);
        if (readSync(fd, lfhExtraBuf, 0, lfhExtraLen, localHeaderOffset + 30 + lfhNameLen) !== lfhExtraLen) {
          throw new Error(`Failed to read ZIP Local File Header extra field for entry: ${entryName}`);
        }
        inspectZipExtraFields(lfhExtraBuf, entryName, 'Local File Header');
      }

      const hostOs = versionMadeBy >>> 8;
      const unixAttrs = externalAttrs >>> 16;
      const unixFileType = unixAttrs & 0o170000;
      if ((hostOs === 3 || hostOs === 19 || unixAttrs !== 0) && unixFileType === 0o120000) {
        throw new Error(`Unsafe symlink in update archive: ${entryName}`);
      }
      entryCount += 1;
      if (entryCount > MAX_UPDATE_ARCHIVE_ENTRIES) {
        throw new Error(`Update archive exceeds maximum entry count (${MAX_UPDATE_ARCHIVE_ENTRIES})`);
      }
      totalUncompressedBytes += Math.max(uncompressedSize, lfhUncompressedSize);
      if (totalUncompressedBytes > MAX_UPDATE_UNCOMPRESSED_BYTES) {
        throw new Error(`Update archive uncompressed size exceeds ${MAX_UPDATE_UNCOMPRESSED_BYTES} bytes`);
      }
      pos = recEnd;
    }
    if (entryCount === 0) {
      throw new Error('Update ZIP archive contains zero entries');
    }
    return { ok: true, entryCount };
  } finally {
    try {
      closeSync(fd);
    } catch {}
  }
}

async function defaultExtractZip(zipPath, destDir, platform = process.platform) {
  validateZipArchivePreExtract(zipPath);
  mkdirSync(destDir, { recursive: true });
  if (platform === 'win32') {
    await execFileAsync(
      'powershell',
      [
        '-NoProfile',
        '-NonInteractive',
        '-Command',
        [
          '$ErrorActionPreference = "Stop";',
          'Add-Type -AssemblyName System.IO.Compression.FileSystem;',
          '$rootFull = [System.IO.Path]::GetFullPath($env:TUNNEL_EXTRACT_DIR).TrimEnd("\\", "/") + "\\";',
          '$zip = [System.IO.Compression.ZipFile]::OpenRead($env:TUNNEL_ZIP_PATH);',
          'try {',
          '  foreach ($entry in $zip.Entries) {',
          '    $rel = ($entry.FullName -replace "/", "\\").TrimStart("\\");',
          '    if (-not $rel) { continue }',
          '    $target = [System.IO.Path]::GetFullPath([System.IO.Path]::Combine($rootFull, $rel));',
          '    if (-not $target.StartsWith($rootFull, [System.StringComparison]::OrdinalIgnoreCase)) { throw "Zip entry escapes destination" }',
          '    if ($entry.FullName.EndsWith("/") -or $entry.FullName.EndsWith("\\")) {',
          '      [void][System.IO.Directory]::CreateDirectory($target);',
          '    } else {',
          '      $parent = [System.IO.Path]::GetDirectoryName($target);',
          '      if ($parent) { [void][System.IO.Directory]::CreateDirectory($parent) }',
          '      [System.IO.Compression.ZipFileExtensions]::ExtractToFile($entry, $target, $true);',
          '    }',
          '  }',
          '} finally { $zip.Dispose() }',
        ].join(' '),
      ],
      {
        windowsHide: true,
        timeout: 60000,
        env: {
          ...process.env,
          TUNNEL_ZIP_PATH: String(zipPath || ''),
          TUNNEL_EXTRACT_DIR: String(destDir || ''),
        },
      }
    );
    return;
  }
  try {
    await execFileAsync('unzip', ['-q', '-o', zipPath, '-d', destDir], { timeout: 60000 });
  } catch (unzipErr) {
    // Fallback to bsdtar/tar if unzip binary is missing on POSIX hosts
    try {
      await execFileAsync('tar', ['-xf', zipPath, '-C', destDir], { timeout: 60000 });
    } catch {
      throw unzipErr;
    }
  }
}

async function downloadUpdateArchive(
  urlStr,
  destZipPath,
  currentVersion,
  { fetchFn = null, fallbackDownloadFn = null, timeoutMs = 45000, onProgress = null } = {}
) {
  if (!isAllowedGitHubUrl(urlStr)) {
    throw new Error('Untrusted download URL');
  }
  const useRealNetwork = typeof fetchFn !== 'function';
  if (useRealNetwork) {
    ensureIpv4FirstDns();
  }
  const fetchImpl = !useRealNetwork ? fetchFn : globalThis.fetch;
  if (typeof fetchImpl !== 'function') {
    throw new Error('Fetch API unavailable');
  }
  const signal = typeof AbortSignal !== 'undefined' && typeof AbortSignal.timeout === 'function'
    ? AbortSignal.timeout(Math.max(2000, Number(timeoutMs) || 45000))
    : undefined;

  const runFallbackDownload = async () => {
    try { if (existsSync(destZipPath)) unlinkSync(destZipPath); } catch {}
    if (typeof fallbackDownloadFn === 'function') {
      return await fallbackDownloadFn(urlStr, destZipPath, currentVersion, { timeoutMs, onProgress });
    }
    if (useRealNetwork) {
      return await defaultFallbackDownloadFile(urlStr, destZipPath, currentVersion, { timeoutMs, onProgress });
    }
    return null;
  };

  let res;
  try {
    res = await fetchImpl(urlStr, {
      headers: { 'User-Agent': `antigravity-model-router/${currentVersion}` },
      redirect: 'follow',
      signal,
    });
  } catch (err) {
    if (isRetryableNetworkError(err)) {
      const fbLen = await runFallbackDownload();
      if (fbLen !== null) return fbLen;
    }
    throw err;
  }

  // Security, HTTP status, and content-length checks are non-retryable and must fail closed
  if (res && typeof res.url === 'string' && res.url && !isAllowedGitHubUrl(res.url)) {
    throw new Error(`Untrusted redirect target: ${res.url}`);
  }
  if (!res || !res.ok) {
    throw new Error(`Archive download HTTP ${res ? res.status : 'unknown'}`);
  }
  const cl = Number(res.headers?.get?.('content-length') || res.headers?.['content-length'] || 0);
  const totalBytes = Number.isFinite(cl) && cl > 0 ? cl : 0;
  if (totalBytes > MAX_UPDATE_ARCHIVE_BYTES) {
    throw new Error(`Update archive exceeds ${MAX_UPDATE_ARCHIVE_BYTES} bytes`);
  }

  const reportProgress = typeof onProgress === 'function' ? onProgress : null;
  let buf;
  let nonRetryableBodyError = false;
  try {
    if (res.body && typeof res.body.getReader === 'function') {
      const reader = res.body.getReader();
      const chunks = [];
      let receivedBytes = 0;
      let lastEmitAt = 0;
      try {
        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (!value || value.byteLength === 0) continue;
          receivedBytes += value.byteLength;
          if (receivedBytes > MAX_UPDATE_ARCHIVE_BYTES) {
            nonRetryableBodyError = true;
            try { await reader.cancel(); } catch {}
            throw new Error(`Update archive exceeds ${MAX_UPDATE_ARCHIVE_BYTES} bytes`);
          }
          chunks.push(Buffer.from(value));
          const now = Date.now();
          if (reportProgress && (now - lastEmitAt >= 120 || (totalBytes > 0 && receivedBytes >= totalBytes))) {
            lastEmitAt = now;
            try { reportProgress(receivedBytes, totalBytes); } catch {}
          }
        }
      } catch (readErr) {
        try { await reader.cancel(); } catch {}
        throw readErr;
      } finally {
        try { reader.releaseLock?.(); } catch {}
      }
      buf = Buffer.concat(chunks);
      if (reportProgress && buf.length > 0) {
        try { reportProgress(buf.length, totalBytes || buf.length); } catch {}
      }
    } else if (typeof res.arrayBuffer === 'function') {
      buf = Buffer.from(await res.arrayBuffer());
      if (reportProgress && buf.length > 0) {
        try { reportProgress(buf.length, totalBytes || buf.length); } catch {}
      }
    } else if (typeof res.text === 'function') {
      buf = Buffer.from(await res.text(), 'binary');
      if (reportProgress && buf.length > 0) {
        try { reportProgress(buf.length, totalBytes || buf.length); } catch {}
      }
    } else {
      nonRetryableBodyError = true;
      throw new Error('Archive response unreadable');
    }
  } catch (err) {
    if (!nonRetryableBodyError && isRetryableNetworkError(err)) {
      const fbLen = await runFallbackDownload();
      if (fbLen !== null) return fbLen;
    }
    throw err;
  }
  if (buf.length === 0) {
    throw new Error('Downloaded update archive is empty');
  }
  if (buf.length > MAX_UPDATE_ARCHIVE_BYTES) {
    throw new Error(`Update archive exceeds ${MAX_UPDATE_ARCHIVE_BYTES} bytes`);
  }
  writeFileSync(destZipPath, buf);
  return buf.length;
}

export const REPLACEABLE_UPDATE_ENTRIES = [
  'core',
  'sidecars',
  'skills',
  'rules',
  'agents',
  'scripts',
  'assets',
  'models-catalog.json',
  'CHANGELOG.md',
  'CHANGELOG.ru.md',
  'plugin.json',
  'package.json',
  'hooks.json',
  'mcp_config.json',
  'install.js',
];

const ROLLBACK_MANIFEST_FILE = '.rollback-manifest.json';
const RETRYABLE_FS_CODES = new Set(['EBUSY', 'EPERM', 'EACCES']);
const IGNORABLE_EMPTY_DIR_LOCK_CODES = new Set(['EBUSY', 'EPERM', 'EACCES', 'ENOTEMPTY']);

function runFsOpWithRetry(fn, { attempts = 3, baseDelayMs = 45, onRetry = null } = {}) {
  let lastErr = null;
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      return { ok: true, value: fn() };
    } catch (err) {
      lastErr = err;
      if (err?.code === 'ENOENT') {
        return { ok: false, error: err, enoent: true };
      }
      if (RETRYABLE_FS_CODES.has(err?.code) && attempt + 1 < attempts) {
        if (typeof onRetry === 'function') {
          try { onRetry(err, attempt); } catch {}
        }
        sleepSync(baseDelayMs * (attempt + 1));
        continue;
      }
      break;
    }
  }
  return { ok: false, error: lastErr, enoent: false };
}

function pruneExtraEntryInPlace(targetPath, errors, relLabel) {
  let st = null;
  try {
    st = lstatSync(targetPath);
  } catch (err) {
    if (err?.code === 'ENOENT') return { hasRemainingFiles: false };
    errors.push(`${relLabel}: ${err?.message || err}`);
    return { hasRemainingFiles: true };
  }

  if (st.isDirectory() && !st.isSymbolicLink()) {
    let children = [];
    try {
      children = readdirSync(targetPath, { withFileTypes: true });
    } catch (err) {
      if (err?.code === 'ENOENT') return { hasRemainingFiles: false };
      errors.push(`${relLabel}: ${err?.message || err}`);
      return { hasRemainingFiles: true };
    }

    let hasRemainingFiles = false;
    for (const child of children) {
      const childPath = join(targetPath, child.name);
      const childLabel = relLabel ? `${relLabel}/${child.name}` : child.name;
      const childRes = pruneExtraEntryInPlace(childPath, errors, childLabel);
      if (childRes.hasRemainingFiles) {
        hasRemainingFiles = true;
      }
    }

    if (hasRemainingFiles) {
      return { hasRemainingFiles: true };
    }

    const rmDirRes = runFsOpWithRetry(() => rmdirSync(targetPath), { attempts: 3, baseDelayMs: 35 });
    if (!rmDirRes.ok && rmDirRes.error?.code !== 'ENOENT') {
      const code = rmDirRes.error?.code;
      // Ignore empty directory shell lock when a running process holds cwd inside it
      if (!IGNORABLE_EMPTY_DIR_LOCK_CODES.has(code)) {
        errors.push(`${relLabel}: ${rmDirRes.error?.message || rmDirRes.error}`);
      }
    }
    return { hasRemainingFiles: false };
  }

  const unlinkRes = runFsOpWithRetry(
    () => {
      if (st.isSymbolicLink() && process.platform === 'win32') {
        rmSync(targetPath, { recursive: false, force: true });
      } else {
        unlinkSync(targetPath);
      }
    },
    {
      attempts: 3,
      baseDelayMs: 45,
      onRetry: () => {
        try { chmodSync(targetPath, 0o666); } catch {}
      },
    }
  );
  if (!unlinkRes.ok && unlinkRes.error?.code !== 'ENOENT') {
    errors.push(`${relLabel}: ${unlinkRes.error?.message || unlinkRes.error}`);
    return { hasRemainingFiles: true };
  }
  return { hasRemainingFiles: false };
}

const IS_CASE_INSENSITIVE_FS = process.platform === 'win32' || process.platform === 'darwin';

function normEntryNameKey(name = '') {
  const s = String(name || '');
  return IS_CASE_INSENSITIVE_FS ? s.toLowerCase() : s;
}

function restoreFileInPlace(srcFile, dstFile, errors, relLabel) {
  let dstStat = null;
  try {
    dstStat = lstatSync(dstFile);
  } catch (err) {
    if (err?.code !== 'ENOENT') {
      errors.push(`${relLabel}: ${err?.message || err}`);
      return false;
    }
  }

  if (dstStat && dstStat.isSymbolicLink()) {
    const unlinkRes = runFsOpWithRetry(
      () => {
        if (process.platform === 'win32') {
          rmSync(dstFile, { recursive: false, force: true });
        } else {
          unlinkSync(dstFile);
        }
      },
      { attempts: 3, baseDelayMs: 45 }
    );
    if (!unlinkRes.ok && unlinkRes.error?.code !== 'ENOENT') {
      errors.push(`${relLabel}: ${unlinkRes.error?.message || unlinkRes.error}`);
      return false;
    }
    dstStat = null;
  }

  if (dstStat && dstStat.isDirectory() && !dstStat.isSymbolicLink()) {
    const pruneRes = pruneExtraEntryInPlace(dstFile, errors, relLabel);
    if (pruneRes.hasRemainingFiles) return false;
    if (existsSync(dstFile)) {
      errors.push(`${relLabel}: EBUSY cannot replace locked directory with file`);
      return false;
    }
  }

  const parentDir = dirname(dstFile);
  const mkRes = runFsOpWithRetry(() => mkdirSync(parentDir, { recursive: true }), { attempts: 3, baseDelayMs: 35 });
  if (!mkRes.ok) {
    errors.push(`${relLabel}: ${mkRes.error?.message || mkRes.error}`);
    return false;
  }

  const copyRes = runFsOpWithRetry(
    () => copyFileSync(srcFile, dstFile),
    {
      attempts: 3,
      baseDelayMs: 45,
      onRetry: () => {
        try { chmodSync(dstFile, 0o666); } catch {}
      },
    }
  );
  if (!copyRes.ok) {
    errors.push(`${relLabel}: ${copyRes.error?.message || copyRes.error}`);
    return false;
  }
  return true;
}

export function restoreDirInPlace(srcDir, dstDir, errors = [], relLabel = '') {
  let dstStat = null;
  try {
    dstStat = lstatSync(dstDir);
  } catch (err) {
    if (err?.code !== 'ENOENT') {
      errors.push(`${relLabel || dstDir}: ${err?.message || err}`);
      return { ok: false, errors };
    }
  }

  if (dstStat && (!dstStat.isDirectory() || dstStat.isSymbolicLink())) {
    const unlinkRes = runFsOpWithRetry(
      () => {
        if (dstStat.isSymbolicLink() && process.platform === 'win32') {
          rmSync(dstDir, { recursive: false, force: true });
        } else {
          unlinkSync(dstDir);
        }
      },
      {
        attempts: 3,
        baseDelayMs: 45,
        onRetry: () => {
          try { chmodSync(dstDir, 0o666); } catch {}
        },
      }
    );
    if (!unlinkRes.ok && unlinkRes.error?.code !== 'ENOENT') {
      errors.push(`${relLabel || dstDir}: ${unlinkRes.error?.message || unlinkRes.error}`);
      return { ok: false, errors };
    }
    dstStat = null;
  }

  if (!dstStat) {
    const mkRes = runFsOpWithRetry(() => mkdirSync(dstDir, { recursive: true }), { attempts: 3, baseDelayMs: 35 });
    if (!mkRes.ok) {
      errors.push(`${relLabel || dstDir}: ${mkRes.error?.message || mkRes.error}`);
      return { ok: false, errors };
    }
  }

  let srcEntries = [];
  try {
    srcEntries = readdirSync(srcDir, { withFileTypes: true });
  } catch (err) {
    errors.push(`${relLabel || srcDir}: ${err?.message || err}`);
    return { ok: false, errors };
  }

  const srcExactNames = new Set();
  const srcNameByLower = new Map();
  for (const sEntry of srcEntries) {
    srcExactNames.add(sEntry.name);
    if (IS_CASE_INSENSITIVE_FS) {
      srcNameByLower.set(sEntry.name.toLowerCase(), sEntry.name);
    }
    const childSrc = join(srcDir, sEntry.name);
    const childDst = join(dstDir, sEntry.name);
    const childLabel = relLabel ? `${relLabel}/${sEntry.name}` : sEntry.name;
    if (sEntry.isDirectory() && !sEntry.isSymbolicLink()) {
      restoreDirInPlace(childSrc, childDst, errors, childLabel);
    } else {
      restoreFileInPlace(childSrc, childDst, errors, childLabel);
    }
  }

  let dstEntries = [];
  try {
    dstEntries = readdirSync(dstDir, { withFileTypes: true });
  } catch (err) {
    errors.push(`${relLabel || dstDir}: ${err?.message || err}`);
    return { ok: false, errors };
  }

  const dstExactNames = new Set(dstEntries.map((d) => d.name));
  for (const dEntry of dstEntries) {
    if (srcExactNames.has(dEntry.name)) continue;
    if (IS_CASE_INSENSITIVE_FS) {
      const expectedName = srcNameByLower.get(dEntry.name.toLowerCase());
      if (expectedName && !dstExactNames.has(expectedName)) {
        // Restore original casing best-effort on case-insensitive FS without pruning the restored entry
        try {
          renameSync(join(dstDir, dEntry.name), join(dstDir, expectedName));
        } catch {}
        continue;
      }
    }
    const extraDst = join(dstDir, dEntry.name);
    const extraLabel = relLabel ? `${relLabel}/${dEntry.name}` : dEntry.name;
    pruneExtraEntryInPlace(extraDst, errors, extraLabel);
  }

  return { ok: errors.length === 0, errors };
}

export function stageRollbackTree(installTarget, rollbackDir) {
  mkdirSync(rollbackDir, { recursive: true });
  const absentEntries = [];
  for (const name of REPLACEABLE_UPDATE_ENTRIES) {
    const src = join(installTarget, name);
    if (!existsSync(src)) {
      absentEntries.push(name);
      continue;
    }
    cpSync(src, join(rollbackDir, name), { recursive: true, force: true });
  }
  writeFileSync(
    join(rollbackDir, ROLLBACK_MANIFEST_FILE),
    JSON.stringify({ absentEntries }, null, 2),
    'utf8'
  );
}

export function restoreRollbackTree(rollbackDir, installTarget) {
  if (!rollbackDir || !existsSync(rollbackDir)) return { ok: true, errors: [] };
  let entries = [];
  try {
    entries = readdirSync(rollbackDir, { withFileTypes: true });
  } catch (err) {
    return { ok: false, errors: [`readdir: ${err?.message || err}`] };
  }
  mkdirSync(installTarget, { recursive: true });
  const errors = [];

  let absentEntries = [];
  const manifestPath = join(rollbackDir, ROLLBACK_MANIFEST_FILE);
  if (existsSync(manifestPath)) {
    const manifest = safeReadJsonSync(manifestPath, null, { selfHeal: false });
    if (Array.isArray(manifest?.absentEntries)) {
      absentEntries = manifest.absentEntries.filter(
        (name) => typeof name === 'string' && REPLACEABLE_UPDATE_ENTRIES.includes(name)
      );
    }
  }

  const stagedNames = new Set();
  for (const entry of entries) {
    if (entry.name === ROLLBACK_MANIFEST_FILE) continue;
    stagedNames.add(normEntryNameKey(entry.name));
    const src = join(rollbackDir, entry.name);
    const dst = join(installTarget, entry.name);
    if (entry.isDirectory() && !entry.isSymbolicLink()) {
      restoreDirInPlace(src, dst, errors, entry.name);
    } else {
      restoreFileInPlace(src, dst, errors, entry.name);
    }
  }

  for (const absentName of absentEntries) {
    if (stagedNames.has(normEntryNameKey(absentName))) continue;
    const dst = join(installTarget, absentName);
    if (!existsSync(dst)) {
      try {
        lstatSync(dst);
      } catch {
        continue;
      }
    }
    pruneExtraEntryInPlace(dst, errors, absentName);
  }

  return { ok: errors.length === 0, errors };
}

function copyFilteredTreeFallback(sourceDir, installTarget, depth = 0) {
  mkdirSync(installTarget, { recursive: true });
  const skipNames = depth === 0 ? PRESERVED_ROOT_ENTRIES : new Set(['.git', '.cache', 'node_modules', 'tests', '.shadow']);
  for (const entry of readdirSync(sourceDir, { withFileTypes: true })) {
    if (skipNames.has(entry.name)) continue;
    const srcPath = join(sourceDir, entry.name);
    const dstPath = join(installTarget, entry.name);
    if (entry.isDirectory()) {
      copyFilteredTreeFallback(srcPath, dstPath, depth + 1);
    } else {
      copyFileSync(srcPath, dstPath);
    }
  }
}

/**
 * Downloads, verifies, extracts, and installs a newer version of the plugin from GitHub
 * while preserving user router-state.json, .cache, checkpoints, and backups.
 * @param {object} [options={}]
 */
export async function applyPluginUpdate(options = {}) {
  const {
    pluginRoot = '',
    targetDir = '',
    downloadUrl = '',
    targetVersion = '',
    expectedSha256 = '',
    checksumUrl = '',
    forceApply = false,
    fetchFn = null,
    fallbackHttpFn = null,
    fallbackDownloadFn = null,
    extractZipFn = null,
    runInstallFn = null,
    lang = 'ru',
    timeoutMs = 45000,
    awaitCompletion = true,
    appliedByPid = process.pid,
  } = options && typeof options === 'object' ? options : {};

  const effectiveAppliedByPid = Number.isInteger(appliedByPid) && appliedByPid > 0 ? appliedByPid : process.pid;

  const root = resolvePluginRoot(pluginRoot);
  const installTarget = resolveSafeInstallTarget(root, targetDir);
  const rootKey = normJobKey(root);
  const targetKey = normJobKey(installTarget);
  const existingJob = activeJobs.get(rootKey) || activeJobs.get(targetKey);
  if (existingJob?.active) {
    return { ...existingJob.status, alreadyRunning: true };
  }

  const cleanLang = normalizeLang(lang, 'ru');
  const isEn = cleanLang === 'en';
  const meta = readPluginMeta(root);

  let effectiveDownloadUrl = typeof downloadUrl === 'string' ? downloadUrl.trim() : '';
  let effectiveVersion = typeof targetVersion === 'string' ? (parseSemver(targetVersion)?.version || targetVersion.trim()) : '';
  const hasProvidedExpectedSha256 =
    expectedSha256 !== '' &&
    expectedSha256 !== null &&
    expectedSha256 !== undefined &&
    (typeof expectedSha256 !== 'string' || expectedSha256.trim() !== '');
  let effectiveExpectedSha256 = parseSha256Hex(typeof expectedSha256 === 'string' ? expectedSha256 : '');
  const hasInvalidExpectedSha256 = hasProvidedExpectedSha256 && !effectiveExpectedSha256;
  let effectiveChecksumUrl = typeof checksumUrl === 'string' ? checksumUrl.trim() : '';

  const now = Date.now();
  const attemptId = `upd_${now}_${Math.random().toString(36).slice(2, 8)}`;
  const job = {
    active: true,
    status: {
      ...createIdleStatus(root),
      ok: true,
      active: true,
      phase: 'downloading',
      percent: 10,
      attemptId,
      installedTarget: installTarget,
      targetVersion: effectiveVersion || meta.version,
      appliedByPid: effectiveAppliedByPid,
      startedAt: now,
      updatedAt: now,
      statusText: isEn ? 'Checking and downloading update...' : 'Проверка и загрузка обновления...',
      statusTextRu: 'Проверка и загрузка обновления...',
      statusTextEn: 'Checking and downloading update...',
      dismissed: false,
    },
  };
  activeJobs.set(rootKey, job);
  if (targetKey !== rootKey) {
    activeJobs.set(targetKey, job);
  }
  const releaseJobKeys = () => {
    if (activeJobs.get(rootKey) === job) activeJobs.delete(rootKey);
    if (activeJobs.get(targetKey) === job) activeJobs.delete(targetKey);
  };

  const normStatusKey = (p) => (process.platform === 'win32' ? resolve(p).toLowerCase() : resolve(p));
  const targetStatusPath = getStatusFilePath(installTarget);
  const rootStatusPath = getStatusFilePath(root);
  const hasSeparateTargetStatus = normStatusKey(targetStatusPath) !== normStatusKey(rootStatusPath);
  const statusPathsToClaim = hasSeparateTargetStatus ? [targetStatusPath, rootStatusPath] : [targetStatusPath];

  const claimedLocks = [];
  let lockConflict = null;
  let lockFailureConflict = null;
  const rollbackClaimedLocks = () => {
    for (const prev of claimedLocks) {
      try {
        withFileLockSync(prev.statusPath, () => {
          const cur = safeReadJsonSync(prev.statusPath, null, { selfHeal: false });
          if (cur && typeof cur === 'object' && cur.attemptId === attemptId) {
            atomicWriteJsonSync(prev.statusPath, prev.prevSnapshot || createIdleStatus(root));
          }
        });
      } catch {}
    }
    job.active = false;
    releaseJobKeys();
  };
  for (const statusPath of statusPathsToClaim) {
    let prevSnapshot = null;
    let claimed = false;
    try {
      withFileLockSync(statusPath, () => {
        const cur = safeReadJsonSync(statusPath, () => createIdleStatus(root), {
          selfHeal: true,
          throwOnIoError: true,
        });
        prevSnapshot = cur && typeof cur === 'object' ? { ...cur } : null;
        if (isLiveActiveLockRecord(cur, { excludePid: effectiveAppliedByPid, now: Date.now() })) {
          lockConflict = { ...cur };
          return;
        }
        claimed = true;
        atomicWriteJsonSync(statusPath, { ...job.status });
      });
    } catch (lockErr) {
      claimed = false;
      if (!lockFailureConflict) {
        const existing = safeReadJsonSync(statusPath, () => null, { selfHeal: false });
        lockFailureConflict = (existing && typeof existing === 'object')
          ? { ...existing }
          : { ...createIdleStatus(root), active: true, error: lockErr?.message || 'Update status lock busy' };
      }
    }
    if (lockConflict) {
      rollbackClaimedLocks();
      return { ...lockConflict, alreadyRunning: true };
    }
    if (claimed) {
      claimedLocks.push({ statusPath, prevSnapshot });
    }
  }
  if (lockFailureConflict) {
    rollbackClaimedLocks();
    return { ...lockFailureConflict, alreadyRunning: true };
  }

  const persistAllStatus = (nextStatus) => {
    persistUpdateStatus(root, nextStatus, attemptId);
    if (hasSeparateTargetStatus) {
      persistUpdateStatus(installTarget, nextStatus, attemptId);
    }
  };
  const setStatus = (patch) => {
    Object.assign(job.status, patch, { updatedAt: Date.now() });
    persistAllStatus(job.status);
  };
  if (claimedLocks.length === 0) {
    persistAllStatus(job.status);
  }

  const runUpdate = async () => {
    let tempWorkDir = '';
    let rollbackDir = '';
    let keepRollbackDir = false;
    try {
      if (hasInvalidExpectedSha256) {
        throw new Error(
          isEn
            ? 'Invalid expected SHA-256 checksum format'
            : 'Некорректный формат ожидаемой контрольной суммы SHA-256'
        );
      }
      if (!effectiveDownloadUrl) {
        const checkRes = await checkForPluginUpdate({
          pluginRoot: root,
          force: true,
          fetchFn,
          fallbackHttpFn,
          lang: cleanLang,
          timeoutMs: Math.min(timeoutMs, 15000),
          allowInTests: Boolean(fetchFn || forceApply),
        });
        if (!checkRes.ok) {
          throw new Error(checkRes.error || (isEn ? 'Failed to check GitHub for updates' : 'Не удалось проверить обновления на GitHub'));
        }
        if (!checkRes.updateAvailable && !forceApply) {
          setStatus({
            ok: true,
            active: false,
            phase: 'done',
            percent: 100,
            finishedAt: Date.now(),
            targetVersion: checkRes.currentVersion,
            needsRestart: false,
            error: '',
            statusText: isEn ? `Already up to date (v${checkRes.currentVersion})` : `Установлена актуальная версия (v${checkRes.currentVersion})`,
            statusTextRu: `Установлена актуальная версия (v${checkRes.currentVersion})`,
            statusTextEn: `Already up to date (v${checkRes.currentVersion})`,
          });
          return { ...job.status, upToDate: true };
        }
        effectiveDownloadUrl = checkRes.downloadUrl;
        effectiveVersion = checkRes.latestVersion || effectiveVersion;
        if (!effectiveExpectedSha256 && checkRes.expectedSha256) {
          const parsedCheckSha = parseSha256Hex(checkRes.expectedSha256);
          if (!parsedCheckSha) {
            throw new Error(
              isEn
                ? 'Invalid expected SHA-256 checksum from release metadata'
                : 'Некорректная контрольная сумма SHA-256 в метаданных релиза'
            );
          }
          effectiveExpectedSha256 = parsedCheckSha;
        }
        if (!effectiveChecksumUrl && checkRes.checksumUrl) {
          effectiveChecksumUrl = checkRes.checksumUrl;
        }
      }

      if (!isAllowedPluginDownloadUrl(effectiveDownloadUrl, meta.repo)) {
        throw new Error(isEn ? 'Blocked non-repository update download URL' : 'Отклонён недоверенный URL загрузки обновления');
      }

      const verLabel = effectiveVersion ? `v${effectiveVersion}` : (isEn ? 'update' : 'обновление');
      setStatus({
        phase: 'downloading',
        percent: 15,
        downloadedBytes: 0,
        totalBytes: 0,
        targetVersion: effectiveVersion || meta.version,
        statusText: isEn ? `Downloading ${verLabel} from GitHub...` : `Скачивание ${verLabel} с GitHub...`,
        statusTextRu: `Скачивание ${verLabel} с GitHub...`,
        statusTextEn: `Downloading ${verLabel} from GitHub...`,
      });

      tempWorkDir = mkdtempSync(join(resolveTunnelTempDir(), 'tunnel-update-'));
      const zipPath = join(tempWorkDir, 'update.zip');
      const extractDir = join(tempWorkDir, 'extracted');

      const formatMb = (bytes) => (Number(bytes || 0) / (1024 * 1024)).toFixed(1);
      await downloadUpdateArchive(effectiveDownloadUrl, zipPath, meta.version, {
        fetchFn,
        fallbackDownloadFn,
        timeoutMs,
        onProgress: (downloadedBytes, totalBytes) => {
          let pct;
          if (totalBytes > 0) {
            const ratio = Math.max(0, Math.min(1, downloadedBytes / totalBytes));
            pct = Math.min(60, Math.max(15, 15 + Math.round(ratio * 45)));
          } else {
            pct = Math.min(55, Math.max(18, 18 + Math.round(downloadedBytes / (256 * 1024))));
          }
          const ruText = totalBytes > 0
            ? `Скачивание ${verLabel} (${formatMb(downloadedBytes)} / ${formatMb(totalBytes)} МБ)...`
            : `Скачивание ${verLabel} (${formatMb(downloadedBytes)} МБ)...`;
          const enText = totalBytes > 0
            ? `Downloading ${verLabel} (${formatMb(downloadedBytes)} / ${formatMb(totalBytes)} MB)...`
            : `Downloading ${verLabel} (${formatMb(downloadedBytes)} MB)...`;
          setStatus({
            phase: 'downloading',
            percent: pct,
            downloadedBytes,
            totalBytes,
            statusText: isEn ? enText : ruText,
            statusTextRu: ruText,
            statusTextEn: enText,
          });
        },
      });

      let checksumVerified = false;
      if (!effectiveExpectedSha256 && effectiveChecksumUrl) {
        if (!isAllowedPluginDownloadUrl(effectiveChecksumUrl, meta.repo)) {
          try { if (existsSync(zipPath)) unlinkSync(zipPath); } catch {}
          throw new Error(
            isEn
              ? 'Blocked untrusted checksum manifest URL'
              : 'Отклонён недоверенный URL манифеста контрольной суммы'
          );
        }
        const csFetchImpl = typeof fetchFn === 'function' ? fetchFn : globalThis.fetch;
        if (typeof csFetchImpl !== 'function') {
          try { if (existsSync(zipPath)) unlinkSync(zipPath); } catch {}
          throw new Error(
            isEn
              ? 'Fetch API unavailable for SHA-256 checksum verification'
              : 'Fetch API недоступен для проверки контрольной суммы SHA-256'
          );
        }
        let csRes = null;
        let csFetchErr = null;
        try {
          csRes = await csFetchImpl(effectiveChecksumUrl, {
            headers: { 'User-Agent': `antigravity-model-router/${meta.version}` },
            redirect: 'follow',
            signal: AbortSignal.timeout(12000),
          });
        } catch (csErr) {
          csFetchErr = csErr;
          if (isRetryableNetworkError(csErr)) {
            try {
              if (typeof fallbackHttpFn === 'function') {
                csRes = await fallbackHttpFn(effectiveChecksumUrl, { headers: { 'User-Agent': `antigravity-model-router/${meta.version}` }, timeoutMs: 12000, followRedirects: true });
              } else if (typeof fetchFn !== 'function') {
                csRes = await defaultFallbackHttpGet(effectiveChecksumUrl, { headers: { 'User-Agent': `antigravity-model-router/${meta.version}` }, timeoutMs: 12000, followRedirects: true });
              }
            } catch (fbErr) {
              csFetchErr = fbErr;
            }
          }
        }
        if (csRes && typeof csRes.url === 'string' && csRes.url && !isAllowedGitHubUrl(csRes.url)) {
          try { if (existsSync(zipPath)) unlinkSync(zipPath); } catch {}
          throw new Error(
            isEn
              ? `Untrusted checksum redirect target: ${csRes.url}`
              : `Отклонён недоверенный редирект манифеста контрольной суммы: ${csRes.url}`
          );
        }
        const canStreamCs = Boolean(csRes?.body && typeof csRes.body.getReader === 'function');
        if (!csRes || !csRes.ok || (!canStreamCs && typeof csRes.text !== 'function')) {
          try { if (existsSync(zipPath)) unlinkSync(zipPath); } catch {}
          const csReason = csRes ? `HTTP ${csRes.status}` : compactUpdateError(csFetchErr || 'network error');
          throw new Error(
            isEn
              ? `Failed to fetch SHA-256 checksum manifest (${csReason})`
              : `Не удалось загрузить манифест контрольной суммы SHA-256 (${csReason})`
          );
        }
        const csContentLen = Number(csRes.headers?.get?.('content-length') || csRes.headers?.['content-length'] || 0);
        if (Number.isFinite(csContentLen) && csContentLen > MAX_CHECKSUM_MANIFEST_BYTES) {
          try { if (existsSync(zipPath)) unlinkSync(zipPath); } catch {}
          throw new Error(
            isEn
              ? `Checksum manifest exceeds ${MAX_CHECKSUM_MANIFEST_BYTES} bytes`
              : `Размер манифеста контрольных сумм превышает ${MAX_CHECKSUM_MANIFEST_BYTES} байт`
          );
        }
        const archiveName = (() => {
          try {
            return decodeURIComponent(new URL(effectiveDownloadUrl).pathname.split('/').pop() || '');
          } catch {
            return '';
          }
        })();
        let manifestText = '';
        if (canStreamCs) {
          const csReader = csRes.body.getReader();
          const csChunks = [];
          let csReceived = 0;
          try {
            while (true) {
              const { done, value } = await csReader.read();
              if (done) break;
              if (!value || value.byteLength === 0) continue;
              csReceived += value.byteLength;
              if (csReceived > MAX_CHECKSUM_MANIFEST_BYTES) {
                try { await csReader.cancel(); } catch {}
                try { if (existsSync(zipPath)) unlinkSync(zipPath); } catch {}
                throw new Error(
                  isEn
                    ? `Checksum manifest exceeds ${MAX_CHECKSUM_MANIFEST_BYTES} bytes`
                    : `Размер манифеста контрольных сумм превышает ${MAX_CHECKSUM_MANIFEST_BYTES} байт`
                );
              }
              csChunks.push(Buffer.from(value));
            }
          } finally {
            try { csReader.releaseLock?.(); } catch {}
          }
          manifestText = Buffer.concat(csChunks).toString('utf8');
        } else {
          manifestText = await csRes.text();
          if (Buffer.byteLength(manifestText, 'utf8') > MAX_CHECKSUM_MANIFEST_BYTES) {
            try { if (existsSync(zipPath)) unlinkSync(zipPath); } catch {}
            throw new Error(
              isEn
                ? `Checksum manifest exceeds ${MAX_CHECKSUM_MANIFEST_BYTES} bytes`
                : `Размер манифеста контрольных сумм превышает ${MAX_CHECKSUM_MANIFEST_BYTES} байт`
            );
          }
        }
        effectiveExpectedSha256 = extractChecksumFromManifestText(manifestText, archiveName);
        if (!effectiveExpectedSha256) {
          try { if (existsSync(zipPath)) unlinkSync(zipPath); } catch {}
          throw new Error(
            isEn
              ? 'Checksum manifest did not contain a valid SHA-256 digest for the update archive'
              : 'Манифест контрольных сумм не содержит корректный SHA-256 дайджест для архива обновления'
          );
        }
      }

      if (effectiveExpectedSha256) {
        const actualSha256 = computeFileSha256Hex(zipPath);
        if (actualSha256 !== effectiveExpectedSha256) {
          try { if (existsSync(zipPath)) unlinkSync(zipPath); } catch {}
          throw new Error(
            isEn
              ? `Update archive SHA-256 mismatch (expected ${effectiveExpectedSha256.slice(0, 12)}…, got ${actualSha256.slice(0, 12)}…)`
              : `Контрольная сумма SHA-256 архива обновления не совпала (${actualSha256.slice(0, 12)}… ≠ ${effectiveExpectedSha256.slice(0, 12)}…)`
          );
        }
        checksumVerified = true;
      }

      setStatus({
        phase: 'extracting',
        percent: 65,
        checksumVerified,
        statusText: isEn ? 'Verifying and extracting update archive...' : 'Проверка и распаковка архива обновления...',
        statusTextRu: 'Проверка и распаковка архива обновления...',
        statusTextEn: 'Verifying and extracting update archive...',
      });

      if (typeof extractZipFn === 'function') {
        await extractZipFn(zipPath, extractDir);
      } else {
        await defaultExtractZip(zipPath, extractDir);
      }
      validateExtractedTreeSafe(extractDir);
      const sourceDir = findExtractedPluginRoot(extractDir);
      const extractedManifest = safeReadJsonSync(join(sourceDir, 'plugin.json'), null, { selfHeal: false });
      if (!extractedManifest || typeof extractedManifest !== 'object' || Array.isArray(extractedManifest)) {
        throw new Error(isEn ? 'Invalid or missing plugin.json in update archive' : 'Некорректный или отсутствующий plugin.json в архиве обновления');
      }
      const localManifest = safeReadJsonSync(join(root, 'plugin.json'), null, { selfHeal: false });
      const localPkg = safeReadJsonSync(join(root, 'package.json'), null, { selfHeal: false });
      const expectedPluginName = typeof localManifest?.name === 'string' && localManifest.name.trim()
        ? localManifest.name.trim()
        : 'antigravity-model-router';
      const extractedName = typeof extractedManifest?.name === 'string' ? extractedManifest.name.trim() : '';
      if (!extractedName || extractedName !== expectedPluginName) {
        throw new Error(isEn ? `Unexpected plugin name in archive: ${extractedName || '(missing)'}` : `Неожиданное имя плагина в архиве: ${extractedName || '(отсутствует)'}`);
      }
      const extractedPkg = safeReadJsonSync(join(sourceDir, 'package.json'), null, { selfHeal: false });
      const rawExtractedRepo =
        extractedManifest?.repository?.url
        || extractedManifest?.repository
        || extractedManifest?.homepage
        || extractedPkg?.repository?.url
        || extractedPkg?.repository
        || '';
      const localHasExplicitRepo = Boolean(
        localManifest?.repository?.url
        || localManifest?.repository
        || localManifest?.homepage
        || localPkg?.repository?.url
        || localPkg?.repository
      );
      if (typeof rawExtractedRepo === 'string' && rawExtractedRepo.trim()) {
        const parsedExtractedRepo = parseGitHubRepoSlug(rawExtractedRepo);
        if (!parsedExtractedRepo || !isCompatibleRepoSlug(parsedExtractedRepo, meta.repo)) {
          throw new Error(isEn ? `Archive repository mismatch: ${parsedExtractedRepo || rawExtractedRepo}` : `Репозиторий в архиве не совпадает с плагином: ${parsedExtractedRepo || rawExtractedRepo}`);
        }
      } else if (rawExtractedRepo && typeof rawExtractedRepo === 'object') {
        throw new Error(isEn ? 'Invalid repository metadata in archive plugin.json' : 'Некорректное поле repository в plugin.json архива');
      } else if (localHasExplicitRepo || !isCompatibleRepoSlug(meta.repo, DEFAULT_GITHUB_REPO)) {
        throw new Error(isEn ? 'Archive plugin.json is missing repository metadata' : 'В plugin.json архива отсутствует информация о репозитории');
      }
      const extractedMeta = readPluginMeta(sourceDir);
      if (extractedMeta.version && !effectiveVersion) {
        effectiveVersion = extractedMeta.version;
      }

      // Preserve existing user router-state.json in memory as an extra safeguard
      const targetStatePath = join(installTarget, 'router-state.json');
      let stateBackupRaw = null;
      if (existsSync(targetStatePath)) {
        try {
          stateBackupRaw = readFileSync(targetStatePath, 'utf8');
        } catch {}
      }

      setStatus({
        phase: 'installing',
        percent: 80,
        targetVersion: effectiveVersion || extractedMeta.version || meta.version,
        statusText: isEn ? `Installing ${verLabel} into plugin folder...` : `Установка ${verLabel} в папку плагина...`,
        statusTextRu: `Установка ${verLabel} в папку плагина...`,
        statusTextEn: `Installing ${verLabel} into plugin folder...`,
      });

      rollbackDir = join(tempWorkDir, 'rollback');
      stageRollbackTree(installTarget, rollbackDir);

      const restoreRouterStateIfNeeded = () => {
        if (stateBackupRaw === null) return;
        const existingParsed = existsSync(targetStatePath)
          ? safeReadJsonSync(targetStatePath, null, { selfHeal: false })
          : null;
        const stateIntact = Boolean(
          existsSync(targetStatePath) &&
          existingParsed &&
          typeof existingParsed === 'object' &&
          !Array.isArray(existingParsed)
        );
        if (!stateIntact) {
          atomicWriteJsonSync(targetStatePath, stateBackupRaw);
        }
      };

      const installerScript = join(sourceDir, 'install.js');
      try {
        if (typeof runInstallFn === 'function') {
          await runInstallFn({
            sourceDir,
            targetDir: installTarget,
            targetVersion: effectiveVersion || extractedMeta.version,
            silent: true,
          });
        } else if (existsSync(installerScript)) {
          await execFileAsync(
            process.execPath,
            [installerScript, '--target', installTarget, '--silent', '--lang', cleanLang],
            { cwd: sourceDir, windowsHide: true, timeout: 60000 }
          );
        } else {
          copyFilteredTreeFallback(sourceDir, installTarget);
        }
      } catch (installErr) {
        const rbRes = restoreRollbackTree(rollbackDir, installTarget);
        try {
          restoreRouterStateIfNeeded();
        } catch {}
        if (!rbRes.ok) {
          keepRollbackDir = true;
          const rbMsg = rbRes.errors.join('; ');
          appendDebugLog({
            level: 'error',
            source: 'plugin-updater',
            event: 'update_rollback_failed',
            message: `${rbMsg} (rollbackDir: ${rollbackDir})`,
            meta: { targetVersion: effectiveVersion || meta.version, rollbackDir },
          }, { pluginRoot: root });
          throw new Error(`${installErr?.message || installErr} (rollback failed [rollbackDir: ${rollbackDir}]: ${rbMsg})`);
        }
        throw installErr;
      }

      restoreRouterStateIfNeeded();

      // Clear stale update-check caches so UI reflects installed version accurately
      for (const cacheCandidate of [getCacheFilePath(root), getCacheFilePath(installTarget)]) {
        try {
          if (existsSync(cacheCandidate)) unlinkSync(cacheCandidate);
        } catch {}
      }

      const doneVer = effectiveVersion || extractedMeta.version || meta.version;
      appendDebugLog({
        level: 'info',
        source: 'plugin-updater',
        event: 'update_apply_done',
        message: `Updated plugin to v${doneVer}`,
        meta: { targetVersion: doneVer },
      }, { pluginRoot: root });
      setStatus({
        ok: true,
        active: false,
        phase: 'done',
        percent: 100,
        finishedAt: Date.now(),
        targetVersion: doneVer,
        installedTarget: installTarget,
        needsRestart: true,
        checksumVerified,
        appliedByPid: effectiveAppliedByPid,
        error: '',
        statusText: isEn
          ? `Updated to v${doneVer} ✓ Restart Google Antigravity to apply.`
          : `Обновлено до v${doneVer} ✓ Перезапустите Google Antigravity.`,
        statusTextRu: `Обновлено до v${doneVer} ✓ Перезапустите Google Antigravity.`,
        statusTextEn: `Updated to v${doneVer} ✓ Restart Google Antigravity to apply.`,
      });
      return { ...job.status };
    } catch (err) {
      const errMaxLen = keepRollbackDir ? 420 : 220;
      const msg = compactUpdateError(err, errMaxLen);
      appendDebugLog({
        level: 'error',
        source: 'plugin-updater',
        event: 'update_apply_error',
        message: msg,
        meta: {
          targetVersion: effectiveVersion || meta.version,
          name: err?.name || 'Error',
          ...(keepRollbackDir && rollbackDir ? { rollbackDir } : {}),
        },
      }, { pluginRoot: root });
      const ruErr = formatUpdateError(err, 'ru', errMaxLen);
      const enErr = formatUpdateError(err, 'en', errMaxLen);
      setStatus({
        ok: false,
        active: false,
        phase: 'error',
        finishedAt: Date.now(),
        needsRestart: false,
        error: msg,
        ...(keepRollbackDir && rollbackDir ? { rollbackDir } : {}),
        statusText: isEn ? enErr : ruErr,
        statusTextRu: ruErr,
        statusTextEn: enErr,
      });
      return { ...job.status };
    } finally {
      job.active = false;
      releaseJobKeys();
      if (tempWorkDir) {
        if (keepRollbackDir && rollbackDir) {
          try {
            for (const entryName of readdirSync(tempWorkDir)) {
              const childPath = join(tempWorkDir, entryName);
              if (normJobKey(childPath) === normJobKey(rollbackDir)) continue;
              try {
                rmSync(childPath, { recursive: true, force: true });
              } catch {}
            }
          } catch {}
        } else {
          try {
            rmSync(tempWorkDir, { recursive: true, force: true });
          } catch {}
        }
      }
    }
  };

  const promise = runUpdate();
  if (awaitCompletion) {
    return await promise;
  }
  promise.catch(() => {});
  return { ...job.status };
}
