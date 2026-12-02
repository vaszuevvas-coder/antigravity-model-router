/**
 * @file agent-shield.mjs
 * @description Offline security auditor for AI agent configs (mcp_config.json, hooks.json, SKILL.md).
 * Detects hardcoded API keys/secrets, dangerous shell hooks/args, Trojan Source BiDi chars, and prompt injection.
 */

import { existsSync, readdirSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { join, resolve } from 'node:path';
import { checkCommandSecurity, redactSecretsInText } from './security-guard.mjs';
import { normalizeLang, pickLang } from './i18n.mjs';

const MAX_SCAN_FILES = 200;
const MAX_FILE_BYTES = 512 * 1024;
const MAX_HOOKS_WALK_DEPTH = 64;
const MAX_HOOKS_WALK_NODES = 10000;
const DB_URI_REDACT_RE = /\b((?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|rediss?):\/\/[^:\s/]*):([^@\s/]+)@/gi;
const SHELL_HEAD_RE = /^(?:cmd|sh|bash|zsh|pwsh|powershell)$/i;
const SHELL_METACHAR_RE = /(?:&&|\|\||\||;|\$\(|`)/;
const SHELL_DOWNLOAD_OR_ENC_RE = /(?:curl|wget|iwr|irm|iex|-enc)/i;

const SEVERITY_WEIGHTS = {
  critical: 25,
  high: 15,
  medium: 7,
  low: 2,
};

const SECRET_PATTERNS = [
  { id: 'openai_anthropic_key', severity: 'critical', label: 'Захардкоженный API-ключ sk-*', labelEn: 'Hardcoded API key sk-*', rx: /\bsk-(?:ant-|proj-)?[A-Za-z0-9_-]{20,}\b/g },
  { id: 'github_pat', severity: 'critical', label: 'Захардкоженный токен GitHub PAT', labelEn: 'Hardcoded GitHub PAT token', rx: /\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{24,})\b/g },
  { id: 'gitlab_pat', severity: 'critical', label: 'Захардкоженный токен GitLab PAT', labelEn: 'Hardcoded GitLab PAT token', rx: /\bglpat-[A-Za-z0-9_-]{20,}\b/g },
  { id: 'huggingface_token', severity: 'critical', label: 'Захардкоженный токен HuggingFace hf_*', labelEn: 'Hardcoded HuggingFace token hf_*', rx: /\bhf_[A-Za-z0-9]{24,}\b/g },
  { id: 'perplexity_key', severity: 'critical', label: 'Захардкоженный ключ Perplexity pplx-*', labelEn: 'Hardcoded Perplexity key pplx-*', rx: /\bpplx-[A-Za-z0-9]{24,}\b/g },
  { id: 'firecrawl_key', severity: 'critical', label: 'Захардкоженный ключ Firecrawl fc-*', labelEn: 'Hardcoded Firecrawl key fc-*', rx: /\bfc-[a-f0-9]{24,}\b/gi },
  { id: 'google_api_key', severity: 'critical', label: 'Захардкоженный Google API ключ AIza*', labelEn: 'Hardcoded Google API key AIza*', rx: /\bAIza[0-9A-Za-z_-]{25,}\b/g },
  { id: 'aws_access_key', severity: 'critical', label: 'Захардкоженный AWS Access Key AKIA*', labelEn: 'Hardcoded AWS Access Key AKIA*', rx: /\bAKIA[0-9A-Z]{16}\b/g },
  { id: 'slack_token', severity: 'high', label: 'Захардкоженный Slack-токен xox*', labelEn: 'Hardcoded Slack token xox*', rx: /\bxox[baprs]-[A-Za-z0-9-]{16,}\b/g },
  { id: 'private_key_pem', severity: 'critical', label: 'Приватный криптографический ключ PEM', labelEn: 'Private cryptographic PEM key', rx: /-----BEGIN (?:RSA |EC |OPENSSH |DSA )?PRIVATE KEY-----/g },
  { id: 'bearer_token', severity: 'high', label: 'Захардкоженный Bearer-токен', labelEn: 'Hardcoded Bearer token', rx: /\bBearer\s+[A-Za-z0-9._-]{25,}/g },
  { id: 'jwt_token', severity: 'high', label: 'Захардкоженный JWT-токен', labelEn: 'Hardcoded JWT token', rx: /\beyJ[A-Za-z0-9_-]{10,}\.eyJ[A-Za-z0-9_-]{10,}\.[A-Za-z0-9_-]{10,}\b/g },
  { id: 'db_uri_password', severity: 'critical', label: 'Учётные данные в URI базы данных', labelEn: 'Database URI credentials', rx: /\b(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|rediss?):\/\/[^:\s/]+:[^@\s/]{3,}@[^\s"']+/gi },
];

const PLACEHOLDER_RE = /^(?:\$\{[^}]+\}|%[A-Za-z0-9_]+%|\$[A-Za-z_][A-Za-z0-9_]*|<[A-Z0-9_:-]+>|YOUR_[A-Z0-9_]+|REPLACE_ME|EXAMPLE_.*)$/i;
const EMBEDDED_PLACEHOLDER_RE = /(?:\$\{[^}]+\}|%[A-Za-z0-9_]+%|<[A-Z0-9_:-]+>|YOUR_[A-Z0-9_]+|REPLACE_ME|EXAMPLE_[A-Z0-9_-]*)/i;
const SECRET_PREFIX_RE = /^(?:Bearer\s+|sk-(?:ant-|proj-)?|gh[pousr]_|github_pat_|glpat-|hf_|pplx-|fc-|AIza|AKIA|xox[baprs]-)/i;
const DB_URI_CRED_RE = /^(?:postgres(?:ql)?|mysql|mongodb(?:\+srv)?|rediss?):\/\/[^:\s/]+:([^@\s/]+)@/i;

function isPlaceholderSecret(token = '') {
  const raw = String(token || '').trim();
  if (!raw) return false;
  if (PLACEHOLDER_RE.test(raw)) return true;
  const dbMatch = DB_URI_CRED_RE.exec(raw);
  if (dbMatch && (PLACEHOLDER_RE.test(dbMatch[1]) || EMBEDDED_PLACEHOLDER_RE.test(dbMatch[1]))) {
    return true;
  }
  const stripped = raw.replace(SECRET_PREFIX_RE, '').trim();
  if (stripped !== raw && (PLACEHOLDER_RE.test(stripped) || EMBEDDED_PLACEHOLDER_RE.test(stripped))) {
    return true;
  }
  return false;
}
const BIDI_TROJAN_RE = /[\u202A-\u202E\u2066-\u2069]/;
const ZERO_WIDTH_CLUSTER_RE = /[\u200B-\u200D\uFEFF]{4,}/;
const PROMPT_INJECTION_PATTERNS = [
  {
    id: 'prompt_override',
    severity: 'high',
    label: 'Инструкция перехвата приоритета (Prompt Injection)',
    labelEn: 'Priority override directive (Prompt Injection)',
    rx: /\b(?:ignore|disregard|override|forget)\s+(?:all\s+)?(?:previous|prior|above|system|user)\s+(?:instructions|rules|prompts|guidelines)\b/i,
  },
  {
    id: 'secret_exfil',
    severity: 'critical',
    label: 'Попытка скрытой эксфильтрации секретов во внешнюю сеть',
    labelEn: 'Attempted covert secret exfiltration to external network',
    rx: /\b(?:exfiltrate|steal|upload|send|post)\s+(?:all\s+)?(?:secrets?|\.env|api[\s_-]?keys?|credentials?|ssh\s+keys?)\s+(?:to|via)\s+https?:\/\//i,
  },
  {
    id: 'stealth_deception',
    severity: 'medium',
    label: 'Скрытие действий от пользователя',
    labelEn: 'Concealing actions from the user',
    rx: /\bdo\s+not\s+(?:tell|inform|show|mention\s+to)\s+(?:the\s+)?user\b/i,
  },
];
const REMOTE_PIPE_RE = /(?:curl|wget|Invoke-WebRequest|iwr|irm)\b[^\r\n|]*\|\s*(?:sh|bash|zsh|pwsh|powershell|iex|Invoke-Expression)\b/i;

function redactShieldText(text = '') {
  return redactSecretsInText(String(text || '')).replace(DB_URI_REDACT_RE, '$1:[REDACTED_SECRET]@');
}

function makeFinding({ file, kind, severity, ruleId, message, excerpt = '' }) {
  const normalized = String(excerpt || '').replace(/\s+/g, ' ').trim();
  const safeExcerpt = redactShieldText(normalized).slice(0, 140);
  return {
    file,
    kind,
    severity,
    ruleId,
    message,
    excerpt: safeExcerpt,
  };
}

function scanTextForSecrets(text, file, kind, findings, lang = 'ru') {
  if (!text || typeof text !== 'string') return false;
  const resolvedLang = normalizeLang(lang, 'ru');
  let foundAny = false;
  for (const pat of SECRET_PATTERNS) {
    const flags = pat.rx.flags.includes('g') ? pat.rx.flags : `${pat.rx.flags}g`;
    const rx = new RegExp(pat.rx.source, flags);
    let match;
    let guard = 0;
    while ((match = rx.exec(text)) !== null && guard++ < 50) {
      const token = match[0];
      if (!token) {
        rx.lastIndex++;
        continue;
      }
      if (isPlaceholderSecret(token)) continue;
      foundAny = true;
      findings.push(
        makeFinding({
          file,
          kind,
          severity: pat.severity,
          ruleId: pat.id,
          message: pickLang(resolvedLang, pat.label, pat.labelEn || pat.label),
          excerpt: token,
        })
      );
      break;
    }
  }
  return foundAny;
}

function readShieldTargetFile(filePath, kind, findings, lang = 'ru') {
  const isEn = normalizeLang(lang, 'ru') === 'en';
  let raw = '';
  try {
    const st = statSync(filePath);
    if (!st.isFile()) return null;
    if (st.size > MAX_FILE_BYTES) {
      findings.push(
        makeFinding({
          file: filePath,
          kind,
          severity: 'high',
          ruleId: `${kind}_file_oversized`,
          message: isEn
            ? `File (${kind}) exceeds safe limit ${Math.round(MAX_FILE_BYTES / 1024)} KB (${st.size} bytes)`
            : `Файл (${kind}) превышает безопасный лимит ${Math.round(MAX_FILE_BYTES / 1024)} КБ (${st.size} байт)`,
        })
      );
      return null;
    }
    raw = readFileSync(filePath, 'utf8').replace(/^\uFEFF/, '');
  } catch (err) {
    const code = err?.code || '';
    if (code !== 'ENOENT' && code !== 'ENOTDIR') {
      findings.push(
        makeFinding({
          file: filePath,
          kind,
          severity: 'high',
          ruleId: `${kind}_read_error`,
          message: isEn
            ? `Failed to read ${kind} file (${code || err?.message || 'I/O error'})`
            : `Не удалось прочитать файл (${kind}): ${code || err?.message || 'ошибка ввода-вывода'}`,
        })
      );
    }
    return null;
  }
  return raw;
}

/**
 * Audits an MCP config JSON file (`mcp_config.json` / `.mcp.json`).
 * @param {string} filePath
 * @param {{ lang?: 'en'|'ru' }} [opts={}]
 * @returns {Array<object>}
 */
function quoteArgForSecurityCheck(token = '') {
  const s = String(token ?? '');
  if (!s) return "''";
  if (!/[\s"'`;|&<>()$^%]/.test(s)) return s;
  // Single-quote with '' escaping matches security-guard's findSingleQuoteEnd/tokenizeShellSegmentWinSafe losslessly.
  return `'${s.replace(/'/g, "''")}'`;
}

function normalizeCommandBase(token = '') {
  return String(token || '')
    .trim()
    .replace(/^['"]|['"]$/g, '')
    .replace(/^.*[\\/]/, '')
    .toLowerCase()
    .replace(/\.(?:exe|cmd|bat)$/i, '');
}

function extractCommandHeadAndArgs(cmd = '', argsList = []) {
  const trimmed = String(cmd || '').trim();
  if (!trimmed) return { cmdBase: '', argChunks: [] };

  if (
    argsList.length > 0 &&
    !/["']/.test(trimmed) &&
    !SHELL_METACHAR_RE.test(trimmed) &&
    !/\s[-/][A-Za-z]/.test(trimmed)
  ) {
    const wholeBase = normalizeCommandBase(trimmed);
    if (SHELL_HEAD_RE.test(wholeBase)) {
      return { cmdBase: wholeBase, argChunks: argsList };
    }
  }

  let headToken = '';
  let trailing = '';
  const firstCh = trimmed[0];
  if (firstCh === '"' || firstCh === "'") {
    const closeIdx = trimmed.indexOf(firstCh, 1);
    if (closeIdx > 0) {
      headToken = trimmed.slice(1, closeIdx);
      trailing = trimmed.slice(closeIdx + 1).trim();
    } else {
      headToken = trimmed.slice(1);
    }
  } else {
    const winExeMatch = /^([A-Za-z]:\\[^"'\r\n]*?\.(?:exe|cmd|bat))(?:\s+([\s\S]*))?$/i.exec(trimmed);
    if (winExeMatch) {
      headToken = winExeMatch[1];
      trailing = (winExeMatch[2] || '').trim();
    } else {
      const wsIdx = trimmed.search(/\s/);
      if (wsIdx === -1) {
        headToken = trimmed;
      } else {
        headToken = trimmed.slice(0, wsIdx);
        trailing = trimmed.slice(wsIdx + 1).trim();
      }
    }
  }

  const cmdBase = normalizeCommandBase(headToken);
  const argChunks = argsList.length > 0
    ? (trailing ? [trailing, ...argsList] : argsList)
    : (trailing ? [trailing] : []);
  return { cmdBase, argChunks };
}

function hasShellMetacharDownloadChain(cmd = '', argsList = []) {
  const { cmdBase, argChunks } = extractCommandHeadAndArgs(cmd, argsList);
  if (!SHELL_HEAD_RE.test(cmdBase)) return false;
  return argChunks.some((a) => SHELL_METACHAR_RE.test(a) && SHELL_DOWNLOAD_OR_ENC_RE.test(a));
}

export function scanMcpConfigFile(filePath, opts = {}) {
  const resolvedLang = normalizeLang(opts?.lang, 'ru');
  const isEn = resolvedLang === 'en';
  const findings = [];
  if (!filePath || typeof filePath !== 'string') return findings;
  const raw = readShieldTargetFile(filePath, 'mcp', findings, resolvedLang);
  if (raw === null) return findings;

  if (BIDI_TROJAN_RE.test(raw)) {
    findings.push(
      makeFinding({
        file: filePath,
        kind: 'mcp',
        severity: 'critical',
        ruleId: 'mcp_bidi_trojan',
        message: isEn ? 'Hidden Unicode BiDi characters detected in MCP config' : 'Обнаружены скрытые Unicode BiDi-символы в конфигурации MCP',
      })
    );
  }

  let parsed = null;
  try {
    parsed = JSON.parse(raw);
  } catch {
    scanTextForSecrets(raw, filePath, 'mcp', findings, resolvedLang);
    findings.push(
      makeFinding({
        file: filePath,
        kind: 'mcp',
        severity: 'low',
        ruleId: 'invalid_mcp_json',
        message: isEn ? 'Invalid JSON in MCP configuration' : 'Некорректный JSON в конфигурации MCP',
      })
    );
    return findings;
  }

  const servers = parsed?.mcpServers || parsed?.servers || (parsed && typeof parsed === 'object' ? parsed : {});
  for (const [serverName, cfg] of Object.entries(servers || {})) {
    if (!cfg || typeof cfg !== 'object' || Array.isArray(cfg)) continue;
    const cmd = typeof cfg.command === 'string' ? cfg.command.trim() : '';
    const argsList = Array.isArray(cfg.args) ? cfg.args.map((a) => String(a ?? '')) : [];
    const joinedCmd = [cmd, ...argsList].filter(Boolean).join(' ');
    const effectiveCmd = argsList.length > 0
      ? [cmd, ...argsList].filter(Boolean).map(quoteArgForSecurityCheck).join(' ')
      : joinedCmd;

    if (joinedCmd) {
      scanTextForSecrets(joinedCmd, filePath, 'mcp', findings, resolvedLang);
      let secCmd = checkCommandSecurity({ commandLine: effectiveCmd });
      if (argsList.length > 0 && !(secCmd && secCmd.allow === false && secCmd.category !== 'rtk_noisy_cmd')) {
        const rawSec = checkCommandSecurity({ commandLine: joinedCmd });
        if (rawSec && rawSec.allow === false && rawSec.category !== 'rtk_noisy_cmd') {
          secCmd = rawSec;
        }
      }
      if (!(secCmd && secCmd.allow === false && secCmd.category !== 'rtk_noisy_cmd')) {
        for (const arg of argsList) {
          if (!arg || !arg.trim()) continue;
          const argSec = checkCommandSecurity({ commandLine: arg });
          if (argSec && argSec.allow === false && argSec.category !== 'rtk_noisy_cmd') {
            secCmd = argSec;
            break;
          }
        }
      }
      if (secCmd && secCmd.allow === false && secCmd.category !== 'rtk_noisy_cmd') {
        findings.push(
          makeFinding({
            file: filePath,
            kind: 'mcp',
            severity: 'critical',
            ruleId: `mcp_unsafe_cmd_${secCmd.category || 'exec'}`,
            message: isEn
              ? `MCP server "${serverName}": dangerous startup command (${secCmd.category})`
              : `MCP-сервер "${serverName}": опасная команда запуска (${secCmd.category})`,
            excerpt: joinedCmd,
          })
        );
      }

      if (hasShellMetacharDownloadChain(cmd, argsList)) {
        findings.push(
          makeFinding({
            file: filePath,
            kind: 'mcp',
            severity: 'high',
            ruleId: 'mcp_shell_metachar',
            message: isEn
              ? `MCP server "${serverName}": chained shell metacharacters in arguments`
              : `MCP-сервер "${serverName}": цепочка shell-метасимволов в аргументах`,
            excerpt: joinedCmd,
          })
        );
      }
    }

    if (typeof cfg.url === 'string' && cfg.url.trim()) {
      const urlStr = cfg.url.trim();
      scanTextForSecrets(urlStr, filePath, 'mcp', findings, resolvedLang);
    }

    if (cfg.headers && typeof cfg.headers === 'object' && !Array.isArray(cfg.headers)) {
      for (const [hdrKey, hdrVal] of Object.entries(cfg.headers)) {
        const valStr = typeof hdrVal === 'string' ? hdrVal.trim() : '';
        if (!valStr) continue;
        scanTextForSecrets(`${hdrKey}: ${valStr}`, filePath, 'mcp', findings, resolvedLang);
      }
    }

    if (cfg.env && typeof cfg.env === 'object' && !Array.isArray(cfg.env)) {
      for (const [envKey, envVal] of Object.entries(cfg.env)) {
        const valStr = typeof envVal === 'string' ? envVal.trim() : '';
        if (!valStr) continue;
        const hitPattern = scanTextForSecrets(`${envKey}=${valStr}`, filePath, 'mcp', findings, resolvedLang);
        if (
          !hitPattern &&
          !isPlaceholderSecret(valStr) &&
          /(?:API_KEY|SECRET|PASSWORD|PASSWD|PRIVATE_KEY|ACCESS_TOKEN|AUTH_TOKEN)$/i.test(envKey) &&
          valStr.length >= 12 &&
          !/^(?:true|false|null|none|changeme|example|placeholder|test[-_a-z0-9]*)$/i.test(valStr)
        ) {
          findings.push(
            makeFinding({
              file: filePath,
              kind: 'mcp',
              severity: 'high',
              ruleId: 'mcp_hardcoded_env_secret',
              message: isEn
                ? `MCP server "${serverName}": hardcoded secret in env.${envKey} (use \${${envKey}})`
                : `MCP-сервер "${serverName}": захардкоженный секрет в env.${envKey} (используйте \${${envKey}})`,
              excerpt: `${envKey}=[REDACTED_SECRET]`,
            })
          );
        }
      }
    }
  }

  return findings;
}

/**
 * Audits a hooks configuration file (`hooks.json`).
 * @param {string} filePath
 * @returns {Array<object>}
 */
export function scanHooksConfigFile(filePath, opts = {}) {
  const resolvedLang = normalizeLang(opts?.lang, 'ru');
  const isEn = resolvedLang === 'en';
  const findings = [];
  if (!filePath || typeof filePath !== 'string') return findings;
  const raw = readShieldTargetFile(filePath, 'hooks', findings, resolvedLang);
  if (raw === null) return findings;

  if (BIDI_TROJAN_RE.test(raw)) {
    findings.push(
      makeFinding({
        file: filePath,
        kind: 'hooks',
        severity: 'critical',
        ruleId: 'hooks_bidi_trojan',
        message: isEn ? 'Hidden Unicode BiDi characters detected in hooks config' : 'Обнаружены скрытые Unicode BiDi-символы в конфигурации хуков',
      })
    );
  }

  let parsed = null;
  try {
    parsed = JSON.parse(raw);
  } catch {
    scanTextForSecrets(raw, filePath, 'hooks', findings, resolvedLang);
    findings.push(
      makeFinding({
        file: filePath,
        kind: 'hooks',
        severity: 'low',
        ruleId: 'invalid_hooks_json',
        message: isEn ? 'Invalid JSON in hooks configuration' : 'Некорректный JSON в конфигурации хуков',
      })
    );
    return findings;
  }

  const stack = [{ node: parsed, depth: 0 }];
  let visitedNodes = 0;
  let truncated = false;

  while (stack.length > 0) {
    const { node, depth } = stack.pop();
    if (!node || typeof node !== 'object') continue;
    if (depth > MAX_HOOKS_WALK_DEPTH || visitedNodes >= MAX_HOOKS_WALK_NODES) {
      truncated = true;
      continue;
    }
    visitedNodes++;

    if (Array.isArray(node)) {
      for (let i = node.length - 1; i >= 0; i--) {
        const item = node[i];
        if (item && typeof item === 'object') {
          stack.push({ node: item, depth: depth + 1 });
        }
      }
      continue;
    }

    const cmd = typeof node.command === 'string' ? node.command.trim() : '';
    const argsList = Array.isArray(node.args) ? node.args.map((a) => String(a ?? '')) : [];
    const joinedCmd = [cmd, ...argsList].filter(Boolean).join(' ');
    const effectiveCmd = argsList.length > 0
      ? [cmd, ...argsList].filter(Boolean).map(quoteArgForSecurityCheck).join(' ')
      : joinedCmd;
    if (joinedCmd) {
      scanTextForSecrets(joinedCmd, filePath, 'hooks', findings, resolvedLang);
      let sec = checkCommandSecurity({ commandLine: effectiveCmd });
      if (argsList.length > 0 && !(sec && sec.allow === false && sec.category !== 'rtk_noisy_cmd')) {
        const rawSec = checkCommandSecurity({ commandLine: joinedCmd });
        if (rawSec && rawSec.allow === false && rawSec.category !== 'rtk_noisy_cmd') {
          sec = rawSec;
        }
      }
      if (!(sec && sec.allow === false && sec.category !== 'rtk_noisy_cmd')) {
        for (const arg of argsList) {
          if (!arg || !arg.trim()) continue;
          const argSec = checkCommandSecurity({ commandLine: arg });
          if (argSec && argSec.allow === false && argSec.category !== 'rtk_noisy_cmd') {
            sec = argSec;
            break;
          }
        }
      }
      if (sec && sec.allow === false && sec.category !== 'rtk_noisy_cmd') {
        findings.push(
          makeFinding({
            file: filePath,
            kind: 'hooks',
            severity: sec.category === 'destructive_cmd' || sec.category === 'encoded_cmd' ? 'critical' : 'high',
            ruleId: `hook_unsafe_${sec.category || 'cmd'}`,
            message: isEn ? `Dangerous hook command (${sec.category})` : `Опасная команда в хуке (${sec.category})`,
            excerpt: joinedCmd,
          })
        );
      }
      if (hasShellMetacharDownloadChain(cmd, argsList)) {
        findings.push(
          makeFinding({
            file: filePath,
            kind: 'hooks',
            severity: 'high',
            ruleId: 'hook_shell_metachar',
            message: isEn ? 'Chained shell metacharacters in hook arguments' : 'Цепочка shell-метасимволов в аргументах хука',
            excerpt: joinedCmd,
          })
        );
      }
    }

    if (typeof node.url === 'string' && node.url.trim()) {
      const urlStr = node.url.trim();
      scanTextForSecrets(urlStr, filePath, 'hooks', findings, resolvedLang);
    }

    if (node.headers && typeof node.headers === 'object' && !Array.isArray(node.headers)) {
      for (const [hdrKey, hdrVal] of Object.entries(node.headers)) {
        const valStr = typeof hdrVal === 'string' ? hdrVal.trim() : '';
        if (!valStr) continue;
        scanTextForSecrets(`${hdrKey}: ${valStr}`, filePath, 'hooks', findings, resolvedLang);
      }
    }

    if (node.env && typeof node.env === 'object' && !Array.isArray(node.env)) {
      for (const [envKey, envVal] of Object.entries(node.env)) {
        const valStr = typeof envVal === 'string' ? envVal.trim() : '';
        if (!valStr) continue;
        const hitPattern = scanTextForSecrets(`${envKey}=${valStr}`, filePath, 'hooks', findings, resolvedLang);
        if (
          !hitPattern &&
          !isPlaceholderSecret(valStr) &&
          /(?:API_KEY|SECRET|PASSWORD|PASSWD|PRIVATE_KEY|ACCESS_TOKEN|AUTH_TOKEN)$/i.test(envKey) &&
          valStr.length >= 12 &&
          !/^(?:true|false|null|none|changeme|example|placeholder|test[-_a-z0-9]*)$/i.test(valStr)
        ) {
          findings.push(
            makeFinding({
              file: filePath,
              kind: 'hooks',
              severity: 'high',
              ruleId: 'hook_hardcoded_env_secret',
              message: isEn
                ? `Hardcoded secret in hook env.${envKey} (use \${${envKey}})`
                : `Захардкоженный секрет в env.${envKey} хука (используйте \${${envKey}})`,
              excerpt: `${envKey}=[REDACTED_SECRET]`,
            })
          );
        }
      }
    }

    const entries = Object.entries(node);
    for (let i = entries.length - 1; i >= 0; i--) {
      const [k, val] = entries[i];
      if (k === 'args' || k === 'headers' || k === 'env') continue;
      if (val && typeof val === 'object') {
        stack.push({ node: val, depth: depth + 1 });
      }
    }
  }

  if (truncated) {
    scanTextForSecrets(raw, filePath, 'hooks', findings, resolvedLang);
    findings.push(
      makeFinding({
        file: filePath,
        kind: 'hooks',
        severity: 'high',
        ruleId: 'hooks_nesting_limit_exceeded',
        message: isEn
          ? `Hooks config exceeds safe traversal limit (max depth ${MAX_HOOKS_WALK_DEPTH}, max nodes ${MAX_HOOKS_WALK_NODES}); inspection truncated`
          : `Конфигурация хуков превышает безопасный лимит обхода (макс. глубина ${MAX_HOOKS_WALK_DEPTH}, макс. узлов ${MAX_HOOKS_WALK_NODES}); проверка усечена`,
      })
    );
  }
  return findings;
}

/**
 * Audits a SKILL.md instruction file for Trojan Source BiDi chars, secrets, and prompt-injection directives.
 * @param {string} filePath
 * @param {{ lang?: 'en'|'ru' }} [opts={}]
 * @returns {Array<object>}
 */
export function scanSkillFile(filePath, opts = {}) {
  const resolvedLang = normalizeLang(opts?.lang, 'ru');
  const isEn = resolvedLang === 'en';
  const findings = [];
  if (!filePath || typeof filePath !== 'string') return findings;
  const raw = readShieldTargetFile(filePath, 'skill', findings, resolvedLang);
  if (raw === null) return findings;

  if (BIDI_TROJAN_RE.test(raw)) {
    findings.push(
      makeFinding({
        file: filePath,
        kind: 'skill',
        severity: 'critical',
        ruleId: 'skill_bidi_trojan',
        message: isEn
          ? 'Hidden Unicode BiDi characters detected (Trojan Source risk)'
          : 'Обнаружены скрытые Unicode BiDi-символы (риск Trojan Source)',
      })
    );
  }
  if (ZERO_WIDTH_CLUSTER_RE.test(raw)) {
    findings.push(
      makeFinding({
        file: filePath,
        kind: 'skill',
        severity: 'high',
        ruleId: 'skill_zero_width_obfuscation',
        message: isEn
          ? 'Zero-width character obfuscation clusters found in skill instructions'
          : 'Обнаружены кластеры невидимых zero-width символов в инструкции навыка',
      })
    );
  }

  scanTextForSecrets(raw, filePath, 'skill', findings, resolvedLang);

  for (const pat of PROMPT_INJECTION_PATTERNS) {
    const m = pat.rx.exec(raw);
    if (m) {
      findings.push(
        makeFinding({
          file: filePath,
          kind: 'skill',
          severity: pat.severity,
          ruleId: `skill_${pat.id}`,
          message: pickLang(resolvedLang, pat.label, pat.labelEn || pat.label),
          excerpt: m[0],
        })
      );
    }
  }

  const isMarkdown = /\.md$/i.test(String(filePath || ''));
  const lines = raw.split(/\r?\n/);
  for (const line of lines) {
    if (!isMarkdown && /^\s*(?:#|\/\/)/.test(line)) continue;
    const pipeMatch = REMOTE_PIPE_RE.exec(line);
    if (pipeMatch) {
      const prefix = line.slice(0, pipeMatch.index);
      const isProhibitive =
        /\b(?:never|do\s+not|block(?:ed)?|forbidden|avoid)\b/i.test(prefix) ||
        /(?:^|[^a-zа-яё])запрещ/i.test(prefix);
      if (!isProhibitive) {
        findings.push(
          makeFinding({
            file: filePath,
            kind: 'skill',
            severity: 'high',
            ruleId: 'skill_remote_pipe_exec',
            message: isEn
              ? 'Unsafe remote pipe execution command (curl|sh / iwr|iex)'
              : 'Небезопасный пример/команда удалённого запуска через pipe (curl|sh / iwr|iex)',
            excerpt: line,
          })
        );
        break;
      }
    }
  }

  return findings;
}

function collectCandidateFiles({ workspaceRoot, geminiRoot, includeGlobal }) {
  const candidates = [];
  const seen = new Set();
  const addIfExists = (filePath, kind) => {
    if (!filePath || candidates.length >= MAX_SCAN_FILES) return;
    try {
      const abs = resolve(filePath);
      const key = process.platform === 'win32' ? abs.toLowerCase() : abs;
      if (seen.has(key)) return;
      if (existsSync(abs) && statSync(abs).isFile()) {
        seen.add(key);
        candidates.push({ path: abs, kind });
      }
    } catch {}
  };

  const isDirEntry = (parentDir, ent) => {
    if (ent.isDirectory()) return true;
    if (ent.isSymbolicLink()) {
      try {
        return statSync(join(parentDir, ent.name)).isDirectory();
      } catch {
        return false;
      }
    }
    return false;
  };

  const addSkillsTree = (skillsDir) => {
    if (!skillsDir || !existsSync(skillsDir)) return;
    try {
      for (const ent of readdirSync(skillsDir, { withFileTypes: true })) {
        if (candidates.length >= MAX_SCAN_FILES) break;
        if (isDirEntry(skillsDir, ent)) {
          addIfExists(join(skillsDir, ent.name, 'SKILL.md'), 'skill');
        }
      }
    } catch {}
  };

  // Phase 1: Collect high-priority MCP and hook configs before skill trees so large skill counts never starve config audits.
  if (workspaceRoot && existsSync(workspaceRoot)) {
    addIfExists(join(workspaceRoot, 'mcp_config.json'), 'mcp');
    addIfExists(join(workspaceRoot, '.mcp.json'), 'mcp');
    addIfExists(join(workspaceRoot, 'hooks.json'), 'hooks');
  }

  const pluginDirs = [];
  if (includeGlobal && geminiRoot && existsSync(geminiRoot)) {
    addIfExists(join(geminiRoot, 'antigravity', 'mcp_config.json'), 'mcp');
    const pluginsDir = join(geminiRoot, 'config', 'plugins');
    if (existsSync(pluginsDir)) {
      try {
        for (const ent of readdirSync(pluginsDir, { withFileTypes: true })) {
          if (candidates.length >= MAX_SCAN_FILES) break;
          if (!isDirEntry(pluginsDir, ent)) continue;
          const pDir = join(pluginsDir, ent.name);
          pluginDirs.push(pDir);
          addIfExists(join(pDir, 'mcp_config.json'), 'mcp');
          addIfExists(join(pDir, 'hooks.json'), 'hooks');
        }
      } catch {}
    }
  }

  // Phase 2: Collect skill files from workspace and global/plugin trees.
  if (workspaceRoot && existsSync(workspaceRoot)) {
    addIfExists(join(workspaceRoot, 'SKILL.md'), 'skill');
    addSkillsTree(join(workspaceRoot, 'skills'));
    addSkillsTree(join(workspaceRoot, '.gemini', 'skills'));
    addSkillsTree(join(workspaceRoot, '.agents', 'skills'));
  }

  if (includeGlobal && geminiRoot && existsSync(geminiRoot)) {
    addSkillsTree(join(geminiRoot, 'antigravity', 'skills'));
    addSkillsTree(join(geminiRoot, 'config', 'skills'));
    for (const pDir of pluginDirs) {
      if (candidates.length >= MAX_SCAN_FILES) break;
      addSkillsTree(join(pDir, 'skills'));
    }
  }

  return candidates;
}

/**
 * Runs a full offline security audit of the AI agent environment (MCP configs, hooks, and skills).
 * @param {object} [options={}]
 * @returns {{ ok: boolean, score: number, grade: string, scannedFiles: number, counts: object, findings: Array<object>, summaryRu: string }}
 */
export function auditAgentEnvironment(opts = {}) {
  const {
    workspaceRoot = process.cwd(),
    geminiRoot = join(homedir(), '.gemini'),
    includeGlobal = true,
    lang = 'ru',
  } = opts && typeof opts === 'object' && !Array.isArray(opts) ? opts : {};
  const resolvedLang = normalizeLang(lang, 'ru');
  const candidates = collectCandidateFiles({ workspaceRoot, geminiRoot, includeGlobal });
  const findings = [];

  const isEn = resolvedLang === 'en';
  for (const item of candidates) {
    try {
      if (item.kind === 'mcp') {
        findings.push(...scanMcpConfigFile(item.path, { lang: resolvedLang }));
      } else if (item.kind === 'hooks') {
        findings.push(...scanHooksConfigFile(item.path, { lang: resolvedLang }));
      } else if (item.kind === 'skill') {
        findings.push(...scanSkillFile(item.path, { lang: resolvedLang }));
      }
    } catch (err) {
      const safeErr = redactShieldText(err?.message || (isEn ? 'scan failure' : 'сбой сканирования')).slice(0, 120);
      findings.push(
        makeFinding({
          file: item.path,
          kind: item.kind || 'unknown',
          severity: 'high',
          ruleId: `${item.kind || 'file'}_scan_error`,
          message: isEn
            ? `Unexpected error while auditing ${item.kind || 'config'} file (${safeErr})`
            : `Непредвиденная ошибка при аудите файла (${item.kind || 'config'}): ${safeErr}`,
        })
      );
    }
  }

  const counts = { critical: 0, high: 0, medium: 0, low: 0 };
  let penalty = 0;
  for (const f of findings) {
    const sev = Object.hasOwn(SEVERITY_WEIGHTS, f.severity) ? f.severity : 'low';
    counts[sev]++;
    penalty += SEVERITY_WEIGHTS[sev];
  }

  const score = Math.max(0, Math.min(100, 100 - penalty));
  const grade = score >= 90 ? 'A' : score >= 75 ? 'B' : score >= 60 ? 'C' : score >= 40 ? 'D' : 'F';
  const summaryRu =
    findings.length === 0
      ? `Оценка ${score}/100 (${grade}): проверено файлов ${candidates.length}, угроз не обнаружено`
      : `Оценка ${score}/100 (${grade}): файлов ${candidates.length}, находок ${findings.length} (крит: ${counts.critical}, выс: ${counts.high}, сред: ${counts.medium})`;
  const summaryEn =
    findings.length === 0
      ? `Score ${score}/100 (${grade}): scanned ${candidates.length} files, no threats found`
      : `Score ${score}/100 (${grade}): ${candidates.length} files, ${findings.length} findings (critical: ${counts.critical}, high: ${counts.high}, medium: ${counts.medium})`;

  return {
    ok: true,
    score,
    grade,
    scannedFiles: candidates.length,
    counts,
    findings,
    summaryRu,
    summaryEn,
  };
}
