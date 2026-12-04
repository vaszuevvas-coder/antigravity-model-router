#!/usr/bin/env node
/**
 * Сборщик релиза The Tunnel (antigravity-model-router):
 *  - очищает дистрибутив от кэшей, тестов и персональных путей;
 *  - формирует кроссплатформенный ZIP-архив с поддержкой UTF-8 имён;
 *  - генерирует фирменную иконку .ico и компилирует автономный Setup.exe для Windows (GUI + /S);
 *  - записывает SHA256SUMS.txt и release-manifest.json.
 */
import crypto from 'node:crypto';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import zlib from 'node:zlib';
import { detectOsLocale, normalizeLang } from '../core/i18n.mjs';
import { buildPanelUi } from '../core/panel-ui-builder.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const DEFAULT_REPO_ROOT = path.resolve(__dirname, '..');

const MANAGED_DIRS = ['agents', 'assets', 'core', 'rules', 'sidecars', 'skills'];
export const ROOT_FILES = [
  'plugin.json',
  'package.json',
  'hooks.json',
  'models-catalog.json',
  'README.md',
  'CHANGELOG.md',
  'CHANGELOG.ru.md',
  'LICENSE',
  'install.js',
  'install.bat',
  'install.sh',
  'Установить плагин.bat',
];
const SKIP_DIR_NAMES = new Set([
  '.cache',
  '.git',
  '.agents',
  'tests',
  'docs',
  'scratch',
  'dist',
  'build',
  'releases',
  'node_modules',
  'checkpoints',
  'backups',
  '.shadow',
  'ui-src',
  '--ws',
]);
const SKIP_FILE_NAMES = new Set(['.DS_Store', 'Thumbs.db']);

const UNINSTALL_BAT_CONTENT = [
  '@echo off',
  'chcp 65001 >nul',
  'setlocal EnableExtensions',
  'set "SCRIPT_DIR=%~dp0"',
  'title Удаление The Tunnel',
  'cd /d "%SCRIPT_DIR%"',
  '',
  'set "SILENT_MODE=0"',
  'call :PARSE_ARGS %*',
  '',
  'call :FIND_NODE',
  '',
  'if not defined NODE_EXE (',
  '  echo [ОШИБКА] Node.js v22+ не найден. Запустите Setup.exe с параметром --uninstall или удалите папку плагина вручную.',
  '  if "%SILENT_MODE%"=="0" pause',
  '  exit /b 1',
  ')',
  '',
  '"%NODE_EXE%" "%SCRIPT_DIR%install.js" --uninstall %*',
  'set "EXIT_CODE=%ERRORLEVEL%"',
  'if "%SILENT_MODE%"=="0" pause',
  'exit /b %EXIT_CODE%',
  '',
  ':PARSE_ARGS',
  'if "%~1"=="" (',
  '  if "%~2"=="" goto :EOF',
  '  shift',
  '  goto :PARSE_ARGS',
  ')',
  'if /I "%~1"=="--silent" set "SILENT_MODE=1"',
  'if /I "%~1"=="/S" set "SILENT_MODE=1"',
  'shift',
  'goto :PARSE_ARGS',
  '',
  ':FIND_NODE',
  'set "NODE_EXE="',
  'for /f "delims=" %%P in (\'where node.exe 2^>nul\') do (',
  '  if not defined NODE_EXE call :CHECK_NODE_CANDIDATE "%%~P"',
  ')',
  'if defined NODE_EXE goto :EOF',
  'if defined ProgramFiles call :CHECK_NODE_DIR "%ProgramFiles%\\nodejs"',
  'if defined ProgramFiles(x86) call :CHECK_NODE_DIR "%ProgramFiles(x86)%\\nodejs"',
  'if defined LOCALAPPDATA call :CHECK_NODE_DIR "%LOCALAPPDATA%\\Programs\\nodejs"',
  'if defined NVM_SYMLINK call :CHECK_NODE_DIR "%NVM_SYMLINK%"',
  'if defined VOLTA_HOME call :CHECK_NODE_DIR "%VOLTA_HOME%\\bin"',
  'if defined USERPROFILE call :CHECK_NODE_DIR "%USERPROFILE%\\scoop\\apps\\nodejs\\current"',
  'if defined USERPROFILE call :CHECK_NODE_DIR "%USERPROFILE%\\scoop\\apps\\nodejs-lts\\current"',
  'goto :EOF',
  '',
  ':CHECK_NODE_DIR',
  'if defined NODE_EXE goto :EOF',
  'if "%~1"=="" goto :EOF',
  'call :CHECK_NODE_CANDIDATE "%~1\\node.exe"',
  'goto :EOF',
  '',
  ':CHECK_NODE_CANDIDATE',
  'if defined NODE_EXE goto :EOF',
  'if "%~1"=="" goto :EOF',
  'if not exist "%~1" goto :EOF',
  'set "_NODE_CAND=%~1"',
  'set "_NODE_MAJOR="',
  'for /f "usebackq tokens=1 delims=v." %%V in (`""%%_NODE_CAND%%" -v" 2^>nul`) do set "_NODE_MAJOR=%%V"',
  'set "_NODE_CAND="',
  'if not defined _NODE_MAJOR goto :EOF',
  'setlocal EnableDelayedExpansion',
  'for /f "delims=0123456789" %%X in ("!_NODE_MAJOR!") do (',
  '  endlocal',
  '  set "_NODE_MAJOR="',
  '  goto :EOF',
  ')',
  'if !_NODE_MAJOR! GEQ 22 (',
  '  endlocal',
  '  goto :ACCEPT_NODE_CANDIDATE',
  ')',
  'endlocal',
  'set "_NODE_MAJOR="',
  'goto :EOF',
  '',
  ':ACCEPT_NODE_CANDIDATE',
  'set "NODE_EXE=%~1"',
  'set "_NODE_MAJOR="',
  'goto :EOF',
  '',
].join('\r\n');

const UNINSTALL_BAT_EN_CONTENT = [
  '@echo off',
  'chcp 65001 >nul',
  'setlocal EnableExtensions',
  'set "SCRIPT_DIR=%~dp0"',
  'title Uninstall The Tunnel',
  'cd /d "%SCRIPT_DIR%"',
  '',
  'set "SILENT_MODE=0"',
  'call :PARSE_ARGS %*',
  '',
  'call :FIND_NODE',
  '',
  'if not defined NODE_EXE (',
  '  echo [ERROR] Node.js v22+ was not found. Run Setup.exe --uninstall or delete the plugin folder manually.',
  '  if "%SILENT_MODE%"=="0" pause',
  '  exit /b 1',
  ')',
  '',
  '"%NODE_EXE%" "%SCRIPT_DIR%install.js" --uninstall --lang=en %*',
  'set "EXIT_CODE=%ERRORLEVEL%"',
  'if "%SILENT_MODE%"=="0" pause',
  'exit /b %EXIT_CODE%',
  '',
  ':PARSE_ARGS',
  'if "%~1"=="" (',
  '  if "%~2"=="" goto :EOF',
  '  shift',
  '  goto :PARSE_ARGS',
  ')',
  'if /I "%~1"=="--silent" set "SILENT_MODE=1"',
  'if /I "%~1"=="/S" set "SILENT_MODE=1"',
  'shift',
  'goto :PARSE_ARGS',
  '',
  ':FIND_NODE',
  'set "NODE_EXE="',
  'for /f "delims=" %%P in (\'where node.exe 2^>nul\') do (',
  '  if not defined NODE_EXE call :CHECK_NODE_CANDIDATE "%%~P"',
  ')',
  'if defined NODE_EXE goto :EOF',
  'if defined ProgramFiles call :CHECK_NODE_DIR "%ProgramFiles%\\nodejs"',
  'if defined ProgramFiles(x86) call :CHECK_NODE_DIR "%ProgramFiles(x86)%\\nodejs"',
  'if defined LOCALAPPDATA call :CHECK_NODE_DIR "%LOCALAPPDATA%\\Programs\\nodejs"',
  'if defined NVM_SYMLINK call :CHECK_NODE_DIR "%NVM_SYMLINK%"',
  'if defined VOLTA_HOME call :CHECK_NODE_DIR "%VOLTA_HOME%\\bin"',
  'if defined USERPROFILE call :CHECK_NODE_DIR "%USERPROFILE%\\scoop\\apps\\nodejs\\current"',
  'if defined USERPROFILE call :CHECK_NODE_DIR "%USERPROFILE%\\scoop\\apps\\nodejs-lts\\current"',
  'goto :EOF',
  '',
  ':CHECK_NODE_DIR',
  'if defined NODE_EXE goto :EOF',
  'if "%~1"=="" goto :EOF',
  'call :CHECK_NODE_CANDIDATE "%~1\\node.exe"',
  'goto :EOF',
  '',
  ':CHECK_NODE_CANDIDATE',
  'if defined NODE_EXE goto :EOF',
  'if "%~1"=="" goto :EOF',
  'if not exist "%~1" goto :EOF',
  'set "_NODE_CAND=%~1"',
  'set "_NODE_MAJOR="',
  'for /f "usebackq tokens=1 delims=v." %%V in (`""%%_NODE_CAND%%" -v" 2^>nul`) do set "_NODE_MAJOR=%%V"',
  'set "_NODE_CAND="',
  'if not defined _NODE_MAJOR goto :EOF',
  'setlocal EnableDelayedExpansion',
  'for /f "delims=0123456789" %%X in ("!_NODE_MAJOR!") do (',
  '  endlocal',
  '  set "_NODE_MAJOR="',
  '  goto :EOF',
  ')',
  'if !_NODE_MAJOR! GEQ 22 (',
  '  endlocal',
  '  goto :ACCEPT_NODE_CANDIDATE',
  ')',
  'endlocal',
  'set "_NODE_MAJOR="',
  'goto :EOF',
  '',
  ':ACCEPT_NODE_CANDIDATE',
  'set "NODE_EXE=%~1"',
  'set "_NODE_MAJOR="',
  'goto :EOF',
  '',
].join('\r\n');

/**
 * Приводит router-state.json к чистому состоянию по умолчанию перед упаковкой релиза.
 * @param {object} [rawState]
 * @returns {object}
 */
export function createSanitizedDefaultState(rawState = {}) {
  const base = rawState && typeof rawState === 'object' && !Array.isArray(rawState) ? { ...rawState } : {};
  for (const deprecated of ['recommendTeamwork', 'recommendSkills', 'activeSkillProfiles', 'splitExecution', 'chainOfDraft', 'workerModel']) {
    delete base[deprecated];
  }
  return {
    ...base,
    subscriptionTier: 'pro',
    swarmWorkerTier: 'hydrogen_auto',
    panelTheme: 'glass_teal',
    panelCustomColors: {},
    panelViewMode: 'full',
    panelFullTab: 'cockpit',
    uiLanguage: 'en',
    panelUiScale: 'auto',
    autoSpecMode: 'auto',
    autoSpecOutput: 'thinking',
    debugLogMode: 'errors',
    hardwareProfiled: false,
    onboardingCompleted: false,
    gpuEnabled: false,
    gpuChatModel: 'gemma4:12b',
    gpuEmbedModel: 'qwen3-embedding:0.6b',
    gpuModelsDir: '',
    gpuOllamaDir: '',
    gpuPreferHfMirror: false,
    ramMaxBudgetMb: 4096,
    gpuMaxVramMb: 4096,
    gpuContextTokens: 4096,
    gpuPostEditCritic: true,
    gpuMoeOptIn: false,
    sentinelSleepConsolidator: true,
    cpuMaxThreads: 6,
    lspBridgeEnabled: true,
    sqliteKnowledgeEnabled: true,
    shadowWorktreeEnabled: true,
    runtimeWiretapEnabled: true,
    quotaPacerEnabled: true,
    composerVoiceEnabled: false,
    mutationGuardEnabled: false,
    federatedWorkspaces: [],
    floatingHudEnabled: false,
    skillModes: {},
    panelCollapsedCards: {},
    panelOpenSpoilers: {},
    panelBlockOrder: [
      'agLiveProgressWrap',
      'smartComposerCard',
      'fullGuardRailWrap',
      'unifiedPresetBar',
      'agentModeCard',
      'skillProfilesFieldset',
      'swarmBehaviorCard',
      'swarmTelemetryCard',
      'gpuRamCard',
      'expertRamGpuFieldset',
      'sentinelSectionCard',
      'checkpointsCard',
      'intelligenceBayesianCard',
      'expertCircuitBox',
      'memoryContextCard',
      'expertKnowledgeBox',
      'expertPitfallsBox',
      'skillsSectionCard',
      'expertGuardrailsCard',
      'panelAppearanceCard',
      'expertProfileCard',
    ],
    updatedAt: new Date().toISOString(),
  };
}

/**
 * Приводит mcp_config.json к портативному виду без локальных путей сборки.
 * @param {object} [rawMcp]
 * @returns {object}
 */
export function createSanitizedMcpConfig(rawMcp = {}) {
  const base = rawMcp && typeof rawMcp === 'object' && !Array.isArray(rawMcp)
    ? JSON.parse(JSON.stringify(rawMcp))
    : { mcpServers: {} };
  if (!base.mcpServers || typeof base.mcpServers !== 'object' || Array.isArray(base.mcpServers)) {
    base.mcpServers = {};
  }
  if (base.mcpServers['ram-memory'] && typeof base.mcpServers['ram-memory'] === 'object') {
    base.mcpServers['ram-memory'].command = 'node';
    base.mcpServers['ram-memory'].args = [
      '--max-old-space-size=4096',
      './core/ram-memory-mcp.mjs',
    ];
  }
  return base;
}

function readJsonStripBom(filePath, label) {
  let raw = '';
  try {
    raw = fs.readFileSync(filePath, 'utf8');
  } catch (err) {
    throw new Error(`Failed to read ${label} (${filePath}): ${err?.message || err}`, { cause: err });
  }
  const clean = raw.replace(/^\uFEFF/, '');
  let parsed = null;
  try {
    parsed = JSON.parse(clean);
  } catch (err) {
    throw new Error(`Invalid JSON in ${label} (${filePath}): ${err?.message || err}`, { cause: err });
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
    throw new Error(`Expected JSON object in ${label} (${filePath})`);
  }
  return parsed;
}

const CRC32_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let i = 0; i < 256; i++) {
    let c = i;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[i] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let crc = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    crc = CRC32_TABLE[(crc ^ buf[i]) & 0xff] ^ (crc >>> 8);
  }
  return (crc ^ 0xffffffff) >>> 0;
}

function toDosDateTime(date = new Date()) {
  const d = date instanceof Date && !Number.isNaN(date.getTime()) ? date : new Date();
  const dosTime =
    ((d.getHours() & 0x1f) << 11) |
    ((d.getMinutes() & 0x3f) << 5) |
    ((d.getSeconds() >> 1) & 0x1f);
  const dosDate =
    (((Math.max(1980, d.getFullYear()) - 1980) & 0x7f) << 9) |
    (((d.getMonth() + 1) & 0x0f) << 5) |
    (d.getDate() & 0x1f);
  return { dosTime, dosDate };
}

/**
 * Собирает стандартный ZIP-буфер на чистом Node.js с UTF-8 флагом имён (0x0800).
 * @param {Array<{ name: string, data: Buffer, mode?: number, mtime?: Date }>} entries
 * @returns {Buffer}
 */
export function buildZipBuffer(entries = []) {
  if (!entries || typeof entries[Symbol.iterator] !== 'function') return Buffer.alloc(0);
  const localParts = [];
  const centralParts = [];
  let offset = 0;

  for (const entry of entries) {
    if (!entry || typeof entry !== 'object') continue;
    const cleanName = String(entry.name || '').replace(/\\/g, '/').replace(/^\/+/, '');
    if (!cleanName) continue;
    const rawData = Buffer.isBuffer(entry.data) ? entry.data : Buffer.from(entry.data || '');
    const nameBuf = Buffer.from(cleanName, 'utf8');
    const crc = crc32(rawData);
    const deflated = zlib.deflateRawSync(rawData, { level: 9 });
    const useDeflate = deflated.length < rawData.length;
    const method = useDeflate ? 8 : 0;
    const payload = useDeflate ? deflated : rawData;
    const { dosTime, dosDate } = toDosDateTime(entry.mtime);
    const flags = 0x0800; // UTF-8 filename flag

    const localHeader = Buffer.alloc(30);
    localHeader.writeUInt32LE(0x04034b50, 0);
    localHeader.writeUInt16LE(20, 4);
    localHeader.writeUInt16LE(flags, 6);
    localHeader.writeUInt16LE(method, 8);
    localHeader.writeUInt16LE(dosTime, 10);
    localHeader.writeUInt16LE(dosDate, 12);
    localHeader.writeUInt32LE(crc, 14);
    localHeader.writeUInt32LE(payload.length, 18);
    localHeader.writeUInt32LE(rawData.length, 22);
    localHeader.writeUInt16LE(nameBuf.length, 26);
    localHeader.writeUInt16LE(0, 28);

    localParts.push(localHeader, nameBuf, payload);

    const unixMode = entry.mode || (cleanName.endsWith('.sh') ? 0o100755 : 0o100644);
    const externalAttrs = (((unixMode & 0xffff) << 16) | 0x20) >>> 0;

    const centralHeader = Buffer.alloc(46);
    centralHeader.writeUInt32LE(0x02014b50, 0);
    centralHeader.writeUInt16LE((3 << 8) | 20, 4);
    centralHeader.writeUInt16LE(20, 6);
    centralHeader.writeUInt16LE(flags, 8);
    centralHeader.writeUInt16LE(method, 10);
    centralHeader.writeUInt16LE(dosTime, 12);
    centralHeader.writeUInt16LE(dosDate, 14);
    centralHeader.writeUInt32LE(crc, 16);
    centralHeader.writeUInt32LE(payload.length, 20);
    centralHeader.writeUInt32LE(rawData.length, 24);
    centralHeader.writeUInt16LE(nameBuf.length, 28);
    centralHeader.writeUInt16LE(0, 30);
    centralHeader.writeUInt16LE(0, 32);
    centralHeader.writeUInt16LE(0, 34);
    centralHeader.writeUInt16LE(0, 36);
    centralHeader.writeUInt32LE(externalAttrs, 38);
    centralHeader.writeUInt32LE(offset, 42);

    centralParts.push(centralHeader, nameBuf);
    offset += localHeader.length + nameBuf.length + payload.length;
  }

  const centralDirBuf = Buffer.concat(centralParts);
  const eocd = Buffer.alloc(22);
  eocd.writeUInt32LE(0x06054b50, 0);
  eocd.writeUInt16LE(0, 4);
  eocd.writeUInt16LE(0, 6);
  eocd.writeUInt16LE(centralParts.length / 2, 8);
  eocd.writeUInt16LE(centralParts.length / 2, 10);
  eocd.writeUInt32LE(centralDirBuf.length, 12);
  eocd.writeUInt32LE(offset, 16);
  eocd.writeUInt16LE(0, 20);

  return Buffer.concat([...localParts, centralDirBuf, eocd]);
}

function distToSegment(px, py, x1, y1, x2, y2) {
  const dx = x2 - x1;
  const dy = y2 - y1;
  const lenSq = dx * dx + dy * dy;
  if (lenSq === 0) return Math.hypot(px - x1, py - y1);
  const t = Math.max(0, Math.min(1, ((px - x1) * dx + (py - y1) * dy) / lenSq));
  return Math.hypot(px - (x1 + t * dx), py - (y1 + t * dy));
}

function renderIconDib(size) {
  const rgba = new Uint8Array(size * size * 4);
  const scale = size / 128;

  const evalSample = (sx, sy) => {
    const u = sx / scale;
    const v = sy / scale;

    // Hardware rounded square (10..118, r=20) matching Crimson Rail assets/logo.svg
    const rx = Math.max(Math.abs(u - 64) - 34, 0);
    const ry = Math.max(Math.abs(v - 64) - 34, 0);
    const sdfBox = Math.hypot(rx, ry) - 20;
    if (sdfBox > 1.2) return [0, 0, 0, 0];

    const tGrad = Math.max(0, Math.min(1, ((u - 10) + (v - 10)) / 216));
    let r = 20 + (9 - 20) * tGrad;
    let g = 22 + (10 - 22) * tGrad;
    let b = 27 + (12 - 27) * tGrad;
    const boxAlpha = Math.max(0, Math.min(1, 0.8 - sdfBox / 1.5)) * 255;

    // Structural border (#2a2d35)
    if (sdfBox > -3.4 && sdfBox < 0.8) {
      const borderA = Math.max(0, Math.min(1, 1 - Math.abs(sdfBox + 1.3) / 2.2));
      r = r * (1 - borderA) + 42 * borderA;
      g = g * (1 - borderA) + 45 * borderA;
      b = b * (1 - borderA) + 53 * borderA;
    }

    // Steel horizontal rails (#9ca3af)
    const dRail = Math.min(
      distToSegment(u, v, 22, 64, 43, 64),
      distToSegment(u, v, 85, 64, 106, 64)
    );
    if (dRail < 3.4) {
      const la = Math.max(0, Math.min(1, (3.4 - dRail) / 1.4));
      r = r * (1 - la) + 156 * la;
      g = g * (1 - la) + 163 * la;
      b = b * (1 - la) + 175 * la;
    }

    // Outer Crimson Diamond fill (#181215) and stroke (#f04848)
    const du = Math.abs(u - 64);
    const dv = Math.abs(v - 64);
    if (du / 26 + dv / 28 <= 1) {
      r = 24;
      g = 18;
      b = 21;
    }
    const dDiamondEdge = Math.min(
      distToSegment(u, v, 64, 36, 90, 64),
      distToSegment(u, v, 90, 64, 64, 92),
      distToSegment(u, v, 64, 92, 38, 64),
      distToSegment(u, v, 38, 64, 64, 36)
    );
    if (dDiamondEdge < 4.0) {
      const da = Math.max(0, Math.min(1, (4.0 - dDiamondEdge) / 1.6));
      r = r * (1 - da) + 240 * da;
      g = g * (1 - da) + 72 * da;
      b = b * (1 - da) + 72 * da;
    }

    // Inner solid crimson diamond (#f04848)
    const innerNorm = du / 11 + dv / 13;
    if (innerNorm < 1.08) {
      const ia = Math.max(0, Math.min(1, (1.08 - innerNorm) / 0.14));
      r = r * (1 - ia) + 240 * ia;
      g = g * (1 - ia) + 72 * ia;
      b = b * (1 - ia) + 72 * ia;
    }

    // Center white spark (#f3f4f6)
    const dDot = Math.hypot(u - 64, v - 64);
    if (dDot < 4.3) {
      const ca = Math.max(0, Math.min(1, (4.3 - dDot) / 1.5));
      r = r * (1 - ca) + 243 * ca;
      g = g * (1 - ca) + 244 * ca;
      b = b * (1 - ca) + 246 * ca;
    }

    return [r, g, b, boxAlpha];
  };

  for (let y = 0; y < size; y++) {
    for (let x = 0; x < size; x++) {
      let sr = 0;
      let sg = 0;
      let sb = 0;
      let sa = 0;
      for (const oy of [0.25, 0.75]) {
        for (const ox of [0.25, 0.75]) {
          const [r, g, b, a] = evalSample(x + ox, y + oy);
          sr += r;
          sg += g;
          sb += b;
          sa += a;
        }
      }
      const idx = (y * size + x) * 4;
      rgba[idx] = Math.round(sb / 4);
      rgba[idx + 1] = Math.round(sg / 4);
      rgba[idx + 2] = Math.round(sr / 4);
      rgba[idx + 3] = Math.round(sa / 4);
    }
  }

  const andStride = Math.ceil(size / 32) * 4;
  const xorBytes = size * size * 4;
  const andBytes = andStride * size;
  const dib = Buffer.alloc(40 + xorBytes + andBytes);

  dib.writeUInt32LE(40, 0);
  dib.writeInt32LE(size, 4);
  dib.writeInt32LE(size * 2, 8);
  dib.writeUInt16LE(1, 12);
  dib.writeUInt16LE(32, 14);
  dib.writeUInt32LE(0, 16);
  dib.writeUInt32LE(xorBytes + andBytes, 20);

  for (let y = 0; y < size; y++) {
    const srcRow = size - 1 - y;
    for (let x = 0; x < size; x++) {
      const sIdx = (srcRow * size + x) * 4;
      const dIdx = 40 + (y * size + x) * 4;
      dib[dIdx] = rgba[sIdx];
      dib[dIdx + 1] = rgba[sIdx + 1];
      dib[dIdx + 2] = rgba[sIdx + 2];
      dib[dIdx + 3] = rgba[sIdx + 3];
      if (rgba[sIdx + 3] < 128) {
        const maskOffset = 40 + xorBytes + y * andStride + (x >> 3);
        dib[maskOffset] |= 0x80 >> (x & 7);
      }
    }
  }
  return dib;
}

/**
 * Генерирует многоразмерный Windows .ico (64x64 и 32x32, совместимый с csc.exe и Explorer).
 * @returns {Buffer}
 */
export function buildIconBuffer() {
  const sizes = [64, 32];
  const dibs = sizes.map((sz) => renderIconDib(sz));
  const header = Buffer.alloc(6 + sizes.length * 16);
  header.writeUInt16LE(0, 0);
  header.writeUInt16LE(1, 2);
  header.writeUInt16LE(sizes.length, 4);

  let offset = header.length;
  for (let i = 0; i < sizes.length; i++) {
    const sz = sizes[i];
    const dib = dibs[i];
    const pos = 6 + i * 16;
    header[pos] = sz >= 256 ? 0 : sz;
    header[pos + 1] = sz >= 256 ? 0 : sz;
    header[pos + 2] = 0;
    header[pos + 3] = 0;
    header.writeUInt16LE(1, pos + 4);
    header.writeUInt16LE(32, pos + 6);
    header.writeUInt32LE(dib.length, pos + 8);
    header.writeUInt32LE(offset, pos + 12);
    offset += dib.length;
  }

  return Buffer.concat([header, ...dibs]);
}

export function copyFilteredDir(srcDir, destDir, options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  let realRepoRoot = '';
  try {
    realRepoRoot = fs.realpathSync(opts.repoRoot || srcDir);
  } catch {
    realRepoRoot = path.resolve(opts.repoRoot || srcDir);
  }
  const visitedRealDirs = opts.visitedRealDirs instanceof Set ? opts.visitedRealDirs : new Set();

  let realSrcDir = '';
  try {
    realSrcDir = fs.realpathSync(srcDir);
  } catch {
    return;
  }
  const normDirKey = (p) => (process.platform === 'win32' ? p.toLowerCase() : p);
  const isInsideRepoRoot = (candidateRealPath) => {
    const rootCmp = normDirKey(realRepoRoot);
    const candCmp = normDirKey(candidateRealPath);
    const rel = path.relative(rootCmp, candCmp);
    return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel));
  };

  if (!isInsideRepoRoot(realSrcDir)) return;
  const srcKey = normDirKey(realSrcDir);
  if (visitedRealDirs.has(srcKey)) return;
  visitedRealDirs.add(srcKey);

  try {
    fs.mkdirSync(destDir, { recursive: true });
    for (const entry of fs.readdirSync(srcDir, { withFileTypes: true })) {
      if (SKIP_DIR_NAMES.has(entry.name) || SKIP_FILE_NAMES.has(entry.name)) continue;
      if (entry.name.endsWith('.log')) continue;
      const srcPath = path.join(srcDir, entry.name);
      const destPath = path.join(destDir, entry.name);

      if (entry.isSymbolicLink()) {
        let realTarget = '';
        let targetStat = null;
        try {
          realTarget = fs.realpathSync(srcPath);
          targetStat = fs.statSync(realTarget);
        } catch {
          continue;
        }
        if (!isInsideRepoRoot(realTarget) || realTarget.endsWith('.log')) continue;
        const relSegments = path.relative(realRepoRoot, realTarget).split(/[\\/]+/).filter(Boolean);
        if (relSegments.some((seg) => SKIP_DIR_NAMES.has(seg) || SKIP_FILE_NAMES.has(seg))) continue;

        if (targetStat.isDirectory()) {
          if (visitedRealDirs.has(normDirKey(realTarget))) continue;
          copyFilteredDir(realTarget, destPath, { repoRoot: realRepoRoot, visitedRealDirs });
        } else if (targetStat.isFile()) {
          fs.copyFileSync(realTarget, destPath);
        }
        continue;
      }

      if (entry.isDirectory()) {
        copyFilteredDir(srcPath, destPath, { repoRoot: realRepoRoot, visitedRealDirs });
      } else if (entry.isFile()) {
        fs.copyFileSync(srcPath, destPath);
      }
    }
  } finally {
    visitedRealDirs.delete(srcKey);
  }
}

function collectFilesForZip(dir, relPrefix = '') {
  const out = [];
  for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
    const full = path.join(dir, entry.name);
    const rel = relPrefix ? `${relPrefix}/${entry.name}` : entry.name;
    if (entry.isDirectory()) {
      out.push(...collectFilesForZip(full, rel));
    } else {
      let data = fs.readFileSync(full);
      const lower = entry.name.toLowerCase();
      if (lower.endsWith('.bat')) {
        const text = data.toString('utf8').replace(/^\uFEFF/, '').replace(/\r?\n/g, '\r\n');
        data = Buffer.from(text, 'utf8');
      } else if (lower.endsWith('.sh')) {
        const text = data.toString('utf8').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n');
        data = Buffer.from(text, 'utf8');
      }
      const st = fs.statSync(full);
      out.push({
        rel,
        data,
        mtime: st.mtime,
        mode: lower.endsWith('.sh') ? 0o100755 : 0o100644,
      });
    }
  }
  out.sort((a, b) => a.rel.localeCompare(b.rel));
  return out;
}

function findCscCompiler() {
  if (process.platform !== 'win32') return '';
  const winDir = process.env.WINDIR || 'C:\\Windows';
  const candidates = [
    path.join(winDir, 'Microsoft.NET', 'Framework64', 'v4.0.30319', 'csc.exe'),
    path.join(winDir, 'Microsoft.NET', 'Framework', 'v4.0.30319', 'csc.exe'),
  ];
  for (const c of candidates) {
    if (fs.existsSync(c)) return c;
  }
  return '';
}

export function buildInstallerCSharpSource(version) {
  const safeVersion = String(version || '4.12.8').replace(/[^0-9A-Za-z._-]/g, '');
  // Строго C# 5.0 (без $"" интерполяции, ?., ??=, nameof, auto-property initializers)
  return `using System;
using System.Collections.Generic;
using System.Diagnostics;
using System.Drawing;
using System.Globalization;
using System.IO;
using System.IO.Compression;
using System.Reflection;
using System.Runtime.InteropServices;
using System.Text;
using System.Threading;
using System.Windows.Forms;

namespace AntigravityModelRouterSetup
{
    internal sealed class SetupOptions
    {
        public bool Silent;
        public bool Uninstall;
        public string TargetDir;
        public string Lang;
    }

    internal static class Program
    {
        private const string PluginName = "antigravity-model-router";
        private const string PluginVersion = "${safeVersion}";
        private const string ResourceName = "Antigravity.Payload.zip";
        internal static string UiLang = DetectDefaultLang();

        internal static string DetectDefaultLang()
        {
            string envLang = Environment.GetEnvironmentVariable("TUNNEL_LANG");
            if (!string.IsNullOrEmpty(envLang))
            {
                string low = envLang.Trim().ToLowerInvariant();
                if (low.StartsWith("ru")) return "ru";
                if (low.StartsWith("en")) return "en";
            }
            try
            {
                string iso = CultureInfo.CurrentUICulture.TwoLetterISOLanguageName;
                if (string.Equals(iso, "ru", StringComparison.OrdinalIgnoreCase)) return "ru";
            }
            catch { }
            return "en";
        }

        internal static string T(string ruText, string enText)
        {
            return string.Equals(UiLang, "ru", StringComparison.OrdinalIgnoreCase) ? ruText : enText;
        }

        [DllImport("user32.dll")]
        private static extern bool SetProcessDPIAware();

        [STAThread]
        private static int Main(string[] args)
        {
            SetupOptions opts = ParseArgs(args);
            UiLang = !string.IsNullOrEmpty(opts.Lang) ? opts.Lang : DetectDefaultLang();
            if (opts.Silent)
            {
                return RunSilent(opts);
            }

            try
            {
                SetProcessDPIAware();
            }
            catch { }

            Application.EnableVisualStyles();
            Application.SetCompatibleTextRenderingDefault(false);
            using (SetupForm form = new SetupForm(opts))
            {
                Application.Run(form);
                return form.ExitCode;
            }
        }

        private static bool IsFlagToken(string token)
        {
            if (string.IsNullOrWhiteSpace(token)) return false;
            string t = token.Trim();
            return t.StartsWith("-")
                || string.Equals(t, "/s", StringComparison.OrdinalIgnoreCase)
                || string.Equals(t, "/u", StringComparison.OrdinalIgnoreCase);
        }

        internal static SetupOptions ParseArgs(string[] args)
        {
            SetupOptions opts = new SetupOptions();
            opts.Silent = false;
            opts.Uninstall = false;
            opts.TargetDir = "";
            opts.Lang = DetectDefaultLang();
            if (args == null) return opts;

            for (int i = 0; i < args.Length; i++)
            {
                string a = args[i] != null ? args[i].Trim() : "";
                if (a.Length == 0) continue;
                string lower = a.ToLowerInvariant();
                if (lower == "--silent" || lower == "/s")
                {
                    opts.Silent = true;
                }
                else if (lower == "--uninstall" || lower == "uninstall" || lower == "/u")
                {
                    opts.Uninstall = true;
                }
                else if (lower == "--lang" && i + 1 < args.Length)
                {
                    string nextVal = args[i + 1] != null ? args[i + 1].Trim() : "";
                    if (!string.IsNullOrEmpty(nextVal) && !IsFlagToken(nextVal))
                    {
                        i++;
                        string val = nextVal.ToLowerInvariant();
                        opts.Lang = val.StartsWith("ru") ? "ru" : "en";
                    }
                }
                else if (lower.StartsWith("--lang="))
                {
                    string val = a.Substring("--lang=".Length).Trim().ToLowerInvariant();
                    if (!string.IsNullOrEmpty(val) && !IsFlagToken(val))
                    {
                        opts.Lang = val.StartsWith("ru") ? "ru" : "en";
                    }
                }
                else if (lower == "--target" && i + 1 < args.Length)
                {
                    string nextVal = args[i + 1] != null ? args[i + 1].Trim() : "";
                    if (!string.IsNullOrEmpty(nextVal) && !IsFlagToken(nextVal))
                    {
                        i++;
                        opts.TargetDir = nextVal;
                    }
                }
                else if (lower.StartsWith("--target="))
                {
                    string val = a.Substring("--target=".Length).Trim();
                    if (!string.IsNullOrEmpty(val) && !IsFlagToken(val))
                    {
                        opts.TargetDir = val;
                    }
                }
            }
            return opts;
        }

        internal static string NormalizeTargetPath(string rawPath)
        {
            string full = Path.GetFullPath(rawPath);
            string root = Path.GetPathRoot(full) ?? "";
            if (full.Length > root.Length)
            {
                full = full.TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);
                if (full.Length < root.Length)
                {
                    full = root;
                }
            }
            return full;
        }

        internal static string ResolveTargetDir(string customTarget)
        {
            if (!string.IsNullOrWhiteSpace(customTarget))
            {
                return NormalizeTargetPath(customTarget);
            }
            string home = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
            return NormalizeTargetPath(Path.Combine(home, ".gemini", "config", "plugins", PluginName));
        }

        internal static string CleanEnvPathEntry(string rawEntry)
        {
            if (string.IsNullOrWhiteSpace(rawEntry)) return "";
            return rawEntry.Trim().Trim('"').Trim();
        }

        private static void TryAddNodeCandidate(List<string> candidates, params string[] parts)
        {
            if (candidates == null || parts == null || parts.Length == 0) return;
            try
            {
                for (int i = 0; i < parts.Length; i++)
                {
                    if (string.IsNullOrWhiteSpace(parts[i])) return;
                }
                string combined = parts.Length == 1 ? parts[0] : Path.Combine(parts);
                if (!string.IsNullOrEmpty(combined))
                {
                    candidates.Add(combined);
                }
            }
            catch { }
        }

        internal static int ParseNodeMajorVersion(string rawVersion)
        {
            if (string.IsNullOrWhiteSpace(rawVersion)) return 0;
            string trimmed = rawVersion.Trim();
            if (trimmed.StartsWith("v", StringComparison.OrdinalIgnoreCase))
            {
                trimmed = trimmed.Substring(1);
            }
            int dotIdx = trimmed.IndexOf('.');
            string majorStr = dotIdx > 0 ? trimmed.Substring(0, dotIdx) : trimmed;
            int major;
            return int.TryParse(majorStr, NumberStyles.Integer, CultureInfo.InvariantCulture, out major) && major > 0 ? major : 0;
        }

        internal static string FindNodeExecutable()
        {
            List<string> candidates = new List<string>();
            string pathEnv = Environment.GetEnvironmentVariable("PATH") ?? "";
            string[] pathDirs = pathEnv.Split(new char[] { ';' }, StringSplitOptions.RemoveEmptyEntries);
            foreach (string dir in pathDirs)
            {
                string cleanDir = CleanEnvPathEntry(dir);
                if (!string.IsNullOrEmpty(cleanDir))
                {
                    TryAddNodeCandidate(candidates, cleanDir, "node.exe");
                }
            }
            TryAddNodeCandidate(candidates, Environment.GetFolderPath(Environment.SpecialFolder.ProgramFiles), "nodejs", "node.exe");
            TryAddNodeCandidate(candidates, Environment.GetFolderPath(Environment.SpecialFolder.ProgramFilesX86), "nodejs", "node.exe");
            TryAddNodeCandidate(candidates, Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData), "Programs", "nodejs", "node.exe");
            string nvmSymlink = CleanEnvPathEntry(Environment.GetEnvironmentVariable("NVM_SYMLINK"));
            if (!string.IsNullOrEmpty(nvmSymlink))
            {
                TryAddNodeCandidate(candidates, nvmSymlink, "node.exe");
            }
            string voltaHome = CleanEnvPathEntry(Environment.GetEnvironmentVariable("VOLTA_HOME"));
            if (!string.IsNullOrEmpty(voltaHome))
            {
                TryAddNodeCandidate(candidates, voltaHome, "bin", "node.exe");
            }
            string userProfile = Environment.GetFolderPath(Environment.SpecialFolder.UserProfile);
            TryAddNodeCandidate(candidates, userProfile, "scoop", "apps", "nodejs", "current", "node.exe");
            TryAddNodeCandidate(candidates, userProfile, "scoop", "apps", "nodejs-lts", "current", "node.exe");

            HashSet<string> seen = new HashSet<string>(StringComparer.OrdinalIgnoreCase);
            string fallbackNode = "";
            int fallbackMajor = 0;
            foreach (string c in candidates)
            {
                try
                {
                    if (string.IsNullOrEmpty(c)) continue;
                    string fullPath = Path.GetFullPath(c);
                    if (!seen.Add(fullPath) || !File.Exists(fullPath)) continue;
                    string ver = GetNodeVersion(fullPath);
                    int major = ParseNodeMajorVersion(ver);
                    if (major >= 22)
                    {
                        return fullPath;
                    }
                    if (string.IsNullOrEmpty(fallbackNode) || (fallbackMajor == 0 && major > 0))
                    {
                        fallbackNode = fullPath;
                        fallbackMajor = major;
                    }
                }
                catch { }
            }
            return fallbackNode;
        }

        internal static bool IsNode22OrNewer(string nodeExe, out string detectedVersion)
        {
            detectedVersion = "";
            if (string.IsNullOrEmpty(nodeExe) || !File.Exists(nodeExe)) return false;
            detectedVersion = GetNodeVersion(nodeExe);
            int nodeMajor = ParseNodeMajorVersion(detectedVersion);
            if (!string.IsNullOrEmpty(nodeExe) && nodeMajor >= 22)
            {
                return true;
            }
            return false;
        }

        internal static bool IsNode22OrNewer(string nodeExe)
        {
            string ver;
            return IsNode22OrNewer(nodeExe, out ver);
        }

        internal static string FindNode22Executable()
        {
            string cand = FindNodeExecutable();
            return IsNode22OrNewer(cand) ? cand : "";
        }

        internal static string GetNodeVersion(string nodeExe)
        {
            if (string.IsNullOrEmpty(nodeExe) || !File.Exists(nodeExe)) return "";
            try
            {
                ProcessStartInfo psi = new ProcessStartInfo();
                psi.FileName = nodeExe;
                psi.Arguments = "-v";
                psi.UseShellExecute = false;
                psi.CreateNoWindow = true;
                psi.RedirectStandardOutput = true;
                psi.RedirectStandardError = true;
                psi.StandardOutputEncoding = Encoding.UTF8;
                psi.StandardErrorEncoding = Encoding.UTF8;
                StringBuilder outBuf = new StringBuilder();
                using (Process proc = new Process())
                {
                    proc.StartInfo = psi;
                    proc.OutputDataReceived += (s, e) =>
                    {
                        if (e.Data != null)
                        {
                            lock (outBuf)
                            {
                                if (outBuf.Length > 0) outBuf.Append('\\n');
                                outBuf.Append(e.Data);
                            }
                        }
                    };
                    proc.ErrorDataReceived += (s, e) => { };
                    if (!proc.Start()) return "";
                    proc.BeginOutputReadLine();
                    proc.BeginErrorReadLine();
                    if (!proc.WaitForExit(3000))
                    {
                        try { proc.Kill(); } catch { }
                        return "";
                    }
                    proc.WaitForExit();
                    lock (outBuf)
                    {
                        return outBuf.ToString().Trim();
                    }
                }
            }
            catch
            {
                return "";
            }
        }

        internal static string FindWingetExecutable()
        {
            try
            {
                string localApp = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
                if (!string.IsNullOrWhiteSpace(localApp))
                {
                    string wingetApp = Path.Combine(localApp, "Microsoft", "WindowsApps", "winget.exe");
                    if (File.Exists(wingetApp)) return Path.GetFullPath(wingetApp);
                }
            }
            catch { }
            string pathEnv = Environment.GetEnvironmentVariable("PATH") ?? "";
            string[] dirs = pathEnv.Split(new char[] { ';' }, StringSplitOptions.RemoveEmptyEntries);
            foreach (string d in dirs)
            {
                string cleanDir = CleanEnvPathEntry(d);
                if (string.IsNullOrEmpty(cleanDir)) continue;
                try
                {
                    string candidate = Path.Combine(cleanDir, "winget.exe");
                    if (File.Exists(candidate)) return Path.GetFullPath(candidate);
                }
                catch { }
            }
            return "";
        }

        internal static bool HasWinget()
        {
            return !string.IsNullOrEmpty(FindWingetExecutable());
        }

        internal static string ExtractPayloadToTemp(Action<string> log)
        {
            string tempDir = Path.Combine(Path.GetTempPath(), "ag-router-setup-" + Guid.NewGuid().ToString("N"));
            Directory.CreateDirectory(tempDir);
            try
            {
                Assembly asm = Assembly.GetExecutingAssembly();
                using (Stream stream = asm.GetManifestResourceStream(ResourceName))
                {
                    if (stream == null)
                    {
                        throw new InvalidOperationException(T("Встроенный архив плагина не найден в ресурсах.", "Embedded plugin payload archive was not found in resources."));
                    }
                    using (ZipArchive archive = new ZipArchive(stream, ZipArchiveMode.Read, false, Encoding.UTF8))
                    {
                        string tempDirFull = Path.GetFullPath(tempDir);
                        if (!tempDirFull.EndsWith(Path.DirectorySeparatorChar.ToString()))
                        {
                            tempDirFull += Path.DirectorySeparatorChar;
                        }
                        foreach (ZipArchiveEntry entry in archive.Entries)
                        {
                            string rel = entry.FullName.Replace('/', Path.DirectorySeparatorChar);
                            if (string.IsNullOrEmpty(rel) || rel.EndsWith(Path.DirectorySeparatorChar.ToString()))
                            {
                                continue;
                            }
                            string destPath = Path.GetFullPath(Path.Combine(tempDir, rel));
                            if (!destPath.StartsWith(tempDirFull, StringComparison.OrdinalIgnoreCase))
                            {
                                throw new InvalidOperationException(T("Обнаружен небезопасный путь в архиве: ", "Unsafe archive entry path detected: ") + entry.FullName);
                            }
                            string parent = Path.GetDirectoryName(destPath);
                            if (!string.IsNullOrEmpty(parent))
                            {
                                Directory.CreateDirectory(parent);
                            }
                            entry.ExtractToFile(destPath, true);
                        }
                    }
                }
                if (log != null)
                {
                    log(T("[✓] Файлы плагина v", "[OK] Extracted plugin v") + PluginVersion + T(" распакованы во временную папку.", " files to temporary directory."));
                }
                return tempDir;
            }
            catch
            {
                TryDeleteDirectory(tempDir);
                throw;
            }
        }

        internal static int RunExternalProcess(string fileName, string arguments, string workingDir, Action<string> log)
        {
            return RunExternalProcess(fileName, arguments, workingDir, log, 300000);
        }

        internal static int RunExternalProcess(string fileName, string arguments, string workingDir, Action<string> log, int timeoutMs)
        {
            ProcessStartInfo psi = new ProcessStartInfo();
            psi.FileName = fileName;
            psi.Arguments = arguments;
            if (!string.IsNullOrEmpty(workingDir))
            {
                psi.WorkingDirectory = workingDir;
            }
            psi.UseShellExecute = false;
            psi.CreateNoWindow = true;
            psi.RedirectStandardOutput = true;
            psi.RedirectStandardError = true;
            psi.StandardOutputEncoding = Encoding.UTF8;
            psi.StandardErrorEncoding = Encoding.UTF8;

            using (Process proc = new Process())
            {
                proc.StartInfo = psi;
                proc.OutputDataReceived += (s, e) =>
                {
                    if (e.Data != null && log != null) log(e.Data);
                };
                proc.ErrorDataReceived += (s, e) =>
                {
                    if (e.Data != null && log != null) log("[ERR] " + e.Data);
                };
                proc.Start();
                proc.BeginOutputReadLine();
                proc.BeginErrorReadLine();
                int effectiveTimeout = timeoutMs > 0 ? timeoutMs : 300000;
                if (!proc.WaitForExit(effectiveTimeout))
                {
                    try { proc.Kill(); } catch { }
                    if (log != null) log(T("[ОШИБКА] Превышен таймаут ожидания процесса: ", "[ERROR] Process timed out: ") + fileName);
                    return 124;
                }
                proc.WaitForExit();
                return proc.ExitCode;
            }
        }

        internal static string QuoteArg(string val)
        {
            if (string.IsNullOrEmpty(val)) return "\\"\\"";
            StringBuilder sb = new StringBuilder();
            sb.Append('"');
            int backslashes = 0;
            for (int i = 0; i < val.Length; i++)
            {
                char ch = val[i];
                if (ch == '\\\\')
                {
                    backslashes++;
                }
                else if (ch == '"')
                {
                    sb.Append('\\\\', backslashes * 2 + 1);
                    sb.Append('"');
                    backslashes = 0;
                }
                else
                {
                    if (backslashes > 0)
                    {
                        sb.Append('\\\\', backslashes);
                        backslashes = 0;
                    }
                    sb.Append(ch);
                }
            }
            if (backslashes > 0)
            {
                sb.Append('\\\\', backslashes * 2);
            }
            sb.Append('"');
            return sb.ToString();
        }

        internal static int ExecuteInstallOrUninstall(SetupOptions opts, Action<string> log)
        {
            string targetDir = ResolveTargetDir(opts.TargetDir);
            string cliLang = !string.IsNullOrEmpty(opts.Lang) ? opts.Lang : UiLang;
            string nodeExe = FindNodeExecutable();

            if (opts.Uninstall)
            {
                string nodeVer = "";
                if (IsNode22OrNewer(nodeExe, out nodeVer))
                {
                    string tempDir = "";
                    try
                    {
                        tempDir = ExtractPayloadToTemp(null);
                        string installJs = Path.Combine(tempDir, "install.js");
                        string args = QuoteArg(installJs) + " --uninstall --target " + QuoteArg(targetDir) + " --lang " + QuoteArg(cliLang);
                        if (opts.Silent) args += " --silent";
                        bool nodeVersionRejected = false;
                        int code = RunExternalProcess(nodeExe, args, tempDir, (line) =>
                        {
                            if (!string.IsNullOrEmpty(line) && (line.IndexOf("Node.js >= 22", StringComparison.OrdinalIgnoreCase) >= 0 || line.IndexOf("Node.js v22", StringComparison.OrdinalIgnoreCase) >= 0))
                            {
                                nodeVersionRejected = true;
                            }
                            if (log != null) log(line);
                        });
                        if (code == 0 || !nodeVersionRejected)
                        {
                            return code;
                        }
                    }
                    finally
                    {
                        TryDeleteDirectory(tempDir);
                    }
                }
                else if (!string.IsNullOrEmpty(nodeExe) && log != null)
                {
                    log(T("[i] Обнаружен Node.js ", "[i] Detected Node.js ") + (nodeVer.Length > 0 ? nodeVer : "< v22") + T(" (< v22) — используется встроенный резервный деинсталлятор.", " (< v22) — using built-in uninstaller fallback."));
                }
                return UninstallFallbackWithoutNode(targetDir, log);
            }

            string installNodeVer = "";
            if (!IsNode22OrNewer(nodeExe, out installNodeVer))
            {
                string wingetExe = opts.Silent ? FindWingetExecutable() : "";
                if (!string.IsNullOrEmpty(wingetExe))
                {
                    if (log != null)
                    {
                        if (string.IsNullOrEmpty(nodeExe))
                        {
                            log(T("[i] Node.js не найден. Установка OpenJS.NodeJS.LTS через winget...", "[i] Node.js not found. Installing OpenJS.NodeJS.LTS via winget..."));
                        }
                        else
                        {
                            log(T("[i] Обнаружен Node.js ", "[i] Detected Node.js ") + (installNodeVer.Length > 0 ? installNodeVer : "< v22") + T(" (требуется v22+). Установка OpenJS.NodeJS.LTS через winget...", " (v22+ required). Installing OpenJS.NodeJS.LTS via winget..."));
                        }
                    }
                    RunExternalProcess(wingetExe, "install --id OpenJS.NodeJS.LTS -e --silent --accept-package-agreements --accept-source-agreements", "", log);
                    nodeExe = FindNode22Executable();
                }
                else
                {
                    nodeExe = "";
                }
                if (!IsNode22OrNewer(nodeExe))
                {
                    if (log != null) log(T("[ОШИБКА] Node.js v22+ не найден. Установите Node.js LTS с https://nodejs.org/", "[ERROR] Node.js v22+ was not found. Install Node.js LTS from https://nodejs.org/"));
                    return 2;
                }
            }

            string extractDir = "";
            try
            {
                extractDir = ExtractPayloadToTemp(log);
                string installJsPath = Path.Combine(extractDir, "install.js");
                string nodeArgs = QuoteArg(installJsPath) + " --target " + QuoteArg(targetDir) + " --lang " + QuoteArg(cliLang);
                if (opts.Silent) nodeArgs += " --silent";
                return RunExternalProcess(nodeExe, nodeArgs, extractDir, log);
            }
            finally
            {
                TryDeleteDirectory(extractDir);
            }
        }

        internal static string ReadPluginManifestName(string pluginJsonPath)
        {
            if (string.IsNullOrEmpty(pluginJsonPath) || !File.Exists(pluginJsonPath)) return null;
            try
            {
                FileInfo fi = new FileInfo(pluginJsonPath);
                if (fi.Length <= 0 || fi.Length > 1024 * 1024) return "";
                string raw = File.ReadAllText(pluginJsonPath, Encoding.UTF8);
                if (string.IsNullOrWhiteSpace(raw)) return "";
                raw = raw.TrimStart('\\uFEFF').Trim();
                if (!raw.StartsWith("{") || !raw.EndsWith("}")) return "";

                int i = 0;
                int n = raw.Length;
                int depth = 0;
                while (i < n)
                {
                    char c = raw[i];
                    if (c == '"')
                    {
                        StringBuilder sb = new StringBuilder();
                        i++;
                        bool closed = false;
                        while (i < n)
                        {
                            char sc = raw[i];
                            if (sc == '\\\\')
                            {
                                i++;
                                if (i >= n) return "";
                                char esc = raw[i];
                                if (esc == '"' || esc == '\\\\' || esc == '/') sb.Append(esc);
                                else if (esc == 'n') sb.Append('\\n');
                                else if (esc == 'r') sb.Append('\\r');
                                else if (esc == 't') sb.Append('\\t');
                                else if (esc == 'u' && i + 4 < n)
                                {
                                    int hexVal;
                                    if (int.TryParse(raw.Substring(i + 1, 4), NumberStyles.HexNumber, CultureInfo.InvariantCulture, out hexVal))
                                    {
                                        sb.Append((char)hexVal);
                                        i += 4;
                                    }
                                }
                                else sb.Append(esc);
                            }
                            else if (sc == '"')
                            {
                                closed = true;
                                i++;
                                break;
                            }
                            else
                            {
                                sb.Append(sc);
                            }
                            i++;
                        }
                        if (!closed) return "";
                        if (depth == 1)
                        {
                            int j = i;
                            while (j < n && char.IsWhiteSpace(raw[j])) j++;
                            if (j < n && raw[j] == ':')
                            {
                                string key = sb.ToString();
                                i = j + 1;
                                while (i < n && char.IsWhiteSpace(raw[i])) i++;
                                if (key == "name" && i < n && raw[i] == '"')
                                {
                                    StringBuilder valSb = new StringBuilder();
                                    i++;
                                    while (i < n)
                                    {
                                        char vc = raw[i];
                                        if (vc == '\\\\')
                                        {
                                            i++;
                                            if (i >= n) return "";
                                            char vesc = raw[i];
                                            if (vesc == 'u' && i + 4 < n)
                                            {
                                                int vhex;
                                                if (int.TryParse(raw.Substring(i + 1, 4), NumberStyles.HexNumber, CultureInfo.InvariantCulture, out vhex))
                                                {
                                                    valSb.Append((char)vhex);
                                                    i += 4;
                                                }
                                            }
                                            else
                                            {
                                                valSb.Append(vesc);
                                            }
                                        }
                                        else if (vc == '"')
                                        {
                                            return valSb.ToString();
                                        }
                                        else
                                        {
                                            valSb.Append(vc);
                                        }
                                        i++;
                                    }
                                    return "";
                                }
                                continue;
                            }
                        }
                        continue;
                    }
                    if (c == '{' || c == '[') depth++;
                    else if (c == '}' || c == ']') depth--;
                    i++;
                }
                return "";
            }
            catch
            {
                return "";
            }
        }

        internal static bool IsSafeUninstallTarget(string targetDir)
        {
            if (string.IsNullOrEmpty(targetDir)) return false;
            string full = Path.GetFullPath(targetDir).TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);
            string root = (Path.GetPathRoot(full) ?? "").TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);
            string userProfile = (Environment.GetFolderPath(Environment.SpecialFolder.UserProfile) ?? "").TrimEnd(Path.DirectorySeparatorChar, Path.AltDirectorySeparatorChar);
            if (string.IsNullOrEmpty(full) || string.Equals(full, root, StringComparison.OrdinalIgnoreCase) || (!string.IsNullOrEmpty(userProfile) && string.Equals(full, userProfile, StringComparison.OrdinalIgnoreCase)))
            {
                return false;
            }
            string pluginJsonPath = Path.Combine(full, "plugin.json");
            if (File.Exists(pluginJsonPath))
            {
                string manifestName = ReadPluginManifestName(pluginJsonPath);
                if (string.Equals(manifestName, PluginName, StringComparison.Ordinal))
                {
                    return true;
                }
                if (!string.IsNullOrEmpty(manifestName))
                {
                    return false;
                }
            }
            if (string.Equals(Path.GetFileName(full), PluginName, StringComparison.OrdinalIgnoreCase))
            {
                return File.Exists(Path.Combine(full, "router-state.json"))
                    || File.Exists(Path.Combine(full, "hooks.json"))
                    || File.Exists(Path.Combine(full, "mcp_config.json"))
                    || File.Exists(Path.Combine(full, Path.Combine("core", "hook-runner.mjs")));
            }
            return false;
        }

        internal static void ClearReadOnlyAttributes(string targetPath)
        {
            if (string.IsNullOrEmpty(targetPath)) return;
            try
            {
                if (File.Exists(targetPath))
                {
                    FileAttributes attrs = File.GetAttributes(targetPath);
                    if ((attrs & FileAttributes.ReadOnly) != 0)
                    {
                        File.SetAttributes(targetPath, attrs & ~FileAttributes.ReadOnly);
                    }
                    return;
                }
                if (Directory.Exists(targetPath))
                {
                    DirectoryInfo rootInfo = new DirectoryInfo(targetPath);
                    if ((rootInfo.Attributes & FileAttributes.ReadOnly) != 0)
                    {
                        rootInfo.Attributes = rootInfo.Attributes & ~FileAttributes.ReadOnly;
                    }
                    foreach (FileSystemInfo entry in rootInfo.EnumerateFileSystemInfos("*", SearchOption.AllDirectories))
                    {
                        try
                        {
                            if ((entry.Attributes & FileAttributes.ReadOnly) != 0)
                            {
                                entry.Attributes = entry.Attributes & ~FileAttributes.ReadOnly;
                            }
                        }
                        catch { }
                    }
                }
            }
            catch { }
        }

        internal static void CopyFileWithRetry(string srcPath, string dstPath, int maxAttempts)
        {
            Exception lastErr = null;
            for (int attempt = 1; attempt <= Math.Max(1, maxAttempts); attempt++)
            {
                try
                {
                    ClearReadOnlyAttributes(dstPath);
                    File.Copy(srcPath, dstPath, true);
                    return;
                }
                catch (IOException ex)
                {
                    lastErr = ex;
                    if (attempt >= maxAttempts) throw;
                    Thread.Sleep(200 * attempt);
                }
                catch (UnauthorizedAccessException ex)
                {
                    lastErr = ex;
                    if (attempt >= maxAttempts) throw;
                    Thread.Sleep(200 * attempt);
                }
            }
            if (lastErr != null) throw lastErr;
        }

        internal static void DeleteDirectoryWithRetry(string dir, int maxAttempts)
        {
            Exception lastErr = null;
            for (int attempt = 1; attempt <= Math.Max(1, maxAttempts); attempt++)
            {
                try
                {
                    if (!Directory.Exists(dir)) return;
                    ClearReadOnlyAttributes(dir);
                    Directory.Delete(dir, true);
                    return;
                }
                catch (IOException ex)
                {
                    lastErr = ex;
                    if (attempt >= maxAttempts) throw;
                    Thread.Sleep(200 * attempt);
                }
                catch (UnauthorizedAccessException ex)
                {
                    lastErr = ex;
                    if (attempt >= maxAttempts) throw;
                    Thread.Sleep(200 * attempt);
                }
            }
            if (lastErr != null) throw lastErr;
        }

        internal static int UninstallFallbackWithoutNode(string targetDir, Action<string> log)
        {
            if (string.IsNullOrWhiteSpace(targetDir))
            {
                if (log != null) log(T("[ОШИБКА] Отказ удаления: пустой путь назначения.", "[ERROR] Refusing to remove empty uninstall target."));
                return 1;
            }
            string normalizedTarget = NormalizeTargetPath(targetDir);
            if (!Directory.Exists(normalizedTarget))
            {
                if (log != null) log(T("[i] Плагин не найден в: ", "[i] Plugin was not found at: ") + normalizedTarget);
                return 0;
            }
            if (!IsSafeUninstallTarget(normalizedTarget))
            {
                if (log != null) log(T("[ОШИБКА] Отказ удаления: каталог не распознан как установка плагина: ", "[ERROR] Refusing to remove unsafe uninstall target: ") + normalizedTarget);
                return 1;
            }
            string statePath = Path.Combine(normalizedTarget, "router-state.json");
            if (File.Exists(statePath))
            {
                string parentDir = Path.GetDirectoryName(normalizedTarget);
                if (!string.IsNullOrEmpty(parentDir))
                {
                    string backupPath = Path.Combine(parentDir, PluginName + "-state.backup.json");
                    try
                    {
                        CopyFileWithRetry(statePath, backupPath, 4);
                        if (log != null) log(T("[✓] Резервная копия настроек сохранена: ", "[OK] Settings backup saved: ") + backupPath);
                    }
                    catch (Exception ex)
                    {
                        if (log != null) log(T("[ОШИБКА] Не удалось сохранить резервную копию настроек: ", "[ERROR] Failed to back up settings: ") + ex.Message);
                        return 1;
                    }
                }
            }
            try
            {
                DeleteDirectoryWithRetry(normalizedTarget, 4);
            }
            catch (Exception ex)
            {
                if (log != null) log(T("[ОШИБКА] Не удалось удалить каталог плагина: ", "[ERROR] Failed to remove plugin directory: ") + ex.Message);
                return 1;
            }
            if (log != null) log(T("[✓] Плагин удалён из: ", "[OK] Plugin removed from: ") + normalizedTarget);
            return 0;
        }

        internal static void TryDeleteDirectory(string dir)
        {
            if (string.IsNullOrEmpty(dir)) return;
            try
            {
                if (Directory.Exists(dir))
                {
                    Directory.Delete(dir, true);
                }
            }
            catch { }
        }

        private static int RunSilent(SetupOptions opts)
        {
            try
            {
                return ExecuteInstallOrUninstall(opts, (line) =>
                {
                    try { Console.WriteLine(line); } catch { }
                });
            }
            catch (Exception ex)
            {
                string errLine = T("[ОШИБКА] ", "[ERROR] ") + ex.Message;
                try { Console.Error.WriteLine(errLine); } catch { }
                try { Console.WriteLine(errLine); } catch { }
                return 1;
            }
        }
    }

    internal sealed class SetupForm : Form
    {
        private readonly SetupOptions _opts;
        private readonly string _targetDir;
        private Label _lblPluginStatus;
        private Label _lblNodeStatus;
        private Label _lblAntigravityStatus;
        private Label _lblTargetPath;
        private TextBox _txtLog;
        private Button _btnInstall;
        private Button _btnUninstall;
        private Button _btnOpenDir;
        private Button _btnClose;
        private bool _busy;
        private volatile bool _closing;

        public int ExitCode;

        public SetupForm(SetupOptions opts)
        {
            _opts = opts != null ? opts : new SetupOptions();
            _targetDir = Program.ResolveTargetDir(_opts.TargetDir);
            ExitCode = 0;
            InitializeUi();
            RefreshDiagnostics();
        }

        private void InitializeUi()
        {
            Color bgCanvas = Color.FromArgb(247, 246, 242);
            Color bgCard = Color.White;
            Color borderSubtle = Color.FromArgb(228, 226, 218);
            Color textPrimary = Color.FromArgb(24, 24, 27);
            Color textMuted = Color.FromArgb(82, 82, 91);
            Color accentTeal = Color.FromArgb(15, 118, 110);

            Text = _opts.Uninstall
                ? Program.T("Удаление The Tunnel v", "Uninstall The Tunnel v") + "${safeVersion}"
                : Program.T("Установка The Tunnel v", "Install The Tunnel v") + "${safeVersion}";
            StartPosition = FormStartPosition.CenterScreen;
            FormBorderStyle = FormBorderStyle.FixedDialog;
            MaximizeBox = false;
            MinimizeBox = true;
            ClientSize = new Size(640, 480);
            BackColor = bgCanvas;
            Font = new Font("Segoe UI", 9.5f, FontStyle.Regular);

            try
            {
                Icon exeIcon = Icon.ExtractAssociatedIcon(Application.ExecutablePath);
                if (exeIcon != null) this.Icon = exeIcon;
            }
            catch { }

            Label lblTitle = new Label();
            lblTitle.Text = Program.T("The Tunnel · Диспетчер моделей ИИ", "The Tunnel · AI Model Router");
            lblTitle.Font = new Font("Segoe UI", 14f, FontStyle.Bold);
            lblTitle.ForeColor = textPrimary;
            lblTitle.AutoSize = true;
            lblTitle.Location = new Point(24, 18);
            Controls.Add(lblTitle);

            Label lblSubtitle = new Label();
            lblSubtitle.Text = Program.T("Автоматическая установка и обновление плагина v${safeVersion} (3D-автопилот, RAM-кэш, Ollama GPU)", "Automatic install & update v${safeVersion} (3D autopilot, RAM cache, Ollama GPU)");
            lblSubtitle.ForeColor = textMuted;
            lblSubtitle.AutoSize = true;
            lblSubtitle.Location = new Point(26, 48);
            Controls.Add(lblSubtitle);

            Panel card = new Panel();
            card.BackColor = bgCard;
            card.Location = new Point(24, 80);
            card.Size = new Size(592, 136);
            card.Paint += (s, e) =>
            {
                using (Pen pen = new Pen(borderSubtle, 1f))
                {
                    e.Graphics.DrawRectangle(pen, 0, 0, card.Width - 1, card.Height - 1);
                }
            };
            Controls.Add(card);

            _lblPluginStatus = AddInfoRow(card, Program.T("Статус плагина:", "Plugin status:"), "...", 16);
            _lblNodeStatus = AddInfoRow(card, Program.T("Среда Node.js:", "Node.js runtime:"), "...", 44);
            _lblAntigravityStatus = AddInfoRow(card, "Google Antigravity:", "...", 72);
            _lblTargetPath = AddInfoRow(card, Program.T("Папка установки:", "Install folder:"), _targetDir, 100);

            _txtLog = new TextBox();
            _txtLog.Multiline = true;
            _txtLog.ReadOnly = true;
            _txtLog.ScrollBars = ScrollBars.Vertical;
            _txtLog.BackColor = Color.FromArgb(250, 250, 248);
            _txtLog.ForeColor = textPrimary;
            _txtLog.Font = new Font("Consolas", 9f, FontStyle.Regular);
            _txtLog.BorderStyle = BorderStyle.FixedSingle;
            _txtLog.Location = new Point(24, 228);
            _txtLog.Size = new Size(592, 182);
            _txtLog.Text = _opts.Uninstall
                ? Program.T("Запрошен режим удаления. Подтвердите удаление плагина.", "Uninstall mode requested. Confirm plugin removal.")
                : Program.T("Готово к установке. Нажмите кнопку ниже, чтобы начать.", "Ready to install. Click the button below to begin.");
            Controls.Add(_txtLog);

            _btnInstall = new Button();
            _btnInstall.Text = Program.T("Установить плагин", "Install plugin");
            _btnInstall.BackColor = accentTeal;
            _btnInstall.ForeColor = Color.White;
            _btnInstall.FlatStyle = FlatStyle.Flat;
            _btnInstall.FlatAppearance.BorderSize = 0;
            _btnInstall.Font = new Font("Segoe UI", 9.5f, FontStyle.Bold);
            _btnInstall.Location = new Point(24, 424);
            _btnInstall.Size = new Size(190, 36);
            _btnInstall.Cursor = Cursors.Hand;
            _btnInstall.Click += (s, e) => StartInstallFlow();
            Controls.Add(_btnInstall);

            _btnUninstall = CreateSecondaryButton(Program.T("Удалить", "Uninstall"), new Point(226, 424), new Size(110, 36), bgCard, borderSubtle, textPrimary);
            _btnUninstall.Click += (s, e) => StartUninstallFlow();
            Controls.Add(_btnUninstall);

            _btnOpenDir = CreateSecondaryButton(Program.T("Открыть папку", "Open folder"), new Point(348, 424), new Size(138, 36), bgCard, borderSubtle, textPrimary);
            _btnOpenDir.Click += (s, e) => OpenTargetFolder();
            Controls.Add(_btnOpenDir);

            _btnClose = CreateSecondaryButton(Program.T("Закрыть", "Close"), new Point(498, 424), new Size(118, 36), bgCard, borderSubtle, textPrimary);
            _btnClose.Click += (s, e) => Close();
            Controls.Add(_btnClose);
        }

        private Label AddInfoRow(Panel parent, string caption, string initialValue, int y)
        {
            Label lblCap = new Label();
            lblCap.Text = caption;
            lblCap.ForeColor = Color.FromArgb(82, 82, 91);
            lblCap.Font = new Font("Segoe UI", 9f, FontStyle.Bold);
            lblCap.Location = new Point(16, y);
            lblCap.Size = new Size(134, 22);
            parent.Controls.Add(lblCap);

            Label lblVal = new Label();
            lblVal.Text = initialValue;
            lblVal.ForeColor = Color.FromArgb(24, 24, 27);
            lblVal.Font = new Font("Segoe UI", 9f, FontStyle.Regular);
            lblVal.Location = new Point(154, y);
            lblVal.Size = new Size(424, 22);
            lblVal.AutoEllipsis = true;
            parent.Controls.Add(lblVal);
            return lblVal;
        }

        private Button CreateSecondaryButton(string text, Point loc, Size size, Color back, Color border, Color fore)
        {
            Button btn = new Button();
            btn.Text = text;
            btn.BackColor = back;
            btn.ForeColor = fore;
            btn.FlatStyle = FlatStyle.Flat;
            btn.FlatAppearance.BorderColor = border;
            btn.FlatAppearance.BorderSize = 1;
            btn.Location = loc;
            btn.Size = size;
            btn.Cursor = Cursors.Hand;
            return btn;
        }

        private void RefreshDiagnostics()
        {
            bool installed = File.Exists(Path.Combine(_targetDir, "plugin.json"));
            _lblPluginStatus.Text = installed
                ? Program.T("Установлен (можно обновить с сохранением настроек)", "Installed (can update preserving settings)")
                : Program.T("Не установлен", "Not installed");
            _btnInstall.Text = installed
                ? Program.T("Обновить плагин", "Update plugin")
                : Program.T("Установить плагин", "Install plugin");
            _btnUninstall.Enabled = !_busy && Directory.Exists(_targetDir);

            string nodeExe = Program.FindNodeExecutable();
            string nodeVer = "";
            if (Program.IsNode22OrNewer(nodeExe, out nodeVer))
            {
                _lblNodeStatus.Text = Program.T("Найден (", "Found (") + (nodeVer.Length > 0 ? nodeVer : nodeExe) + ")";
            }
            else if (!string.IsNullOrEmpty(nodeExe))
            {
                string oldLabel = nodeVer.Length > 0 ? nodeVer : "< v22";
                _lblNodeStatus.Text = Program.HasWinget()
                    ? Program.T("Устаревший " + oldLabel + " (требуется v22+, доступно обновление через winget)", "Outdated " + oldLabel + " (v22+ required, winget upgrade available)")
                    : Program.T("Устаревший " + oldLabel + " (требуется Node.js v22+ LTS)", "Outdated " + oldLabel + " (Node.js v22+ LTS required)");
            }
            else
            {
                _lblNodeStatus.Text = Program.HasWinget()
                    ? Program.T("Не найден (доступна автоустановка через winget)", "Not found (auto-install via winget available)")
                    : Program.T("Не найден (требуется Node.js v22+ LTS)", "Not found (Node.js v22+ LTS required)");
            }

            string localApp = Environment.GetFolderPath(Environment.SpecialFolder.LocalApplicationData);
            string agExe = Path.Combine(localApp, "Programs", "antigravity", "Antigravity.exe");
            string geminiDir = Path.Combine(Environment.GetFolderPath(Environment.SpecialFolder.UserProfile), ".gemini");
            if (File.Exists(agExe))
            {
                _lblAntigravityStatus.Text = Program.T("Найден (Antigravity.exe)", "Found (Antigravity.exe)");
            }
            else if (Directory.Exists(geminiDir))
            {
                _lblAntigravityStatus.Text = Program.T("Профиль ~/.gemini обнаружен", "Profile ~/.gemini detected");
            }
            else
            {
                _lblAntigravityStatus.Text = Program.T("Профиль ~/.gemini будет создан автоматически", "Profile ~/.gemini will be created automatically");
            }
            _lblTargetPath.Text = _targetDir;
        }

        private void SetBusy(bool busy)
        {
            _busy = busy;
            _btnInstall.Enabled = !busy;
            _btnOpenDir.Enabled = !busy;
            _btnClose.Enabled = !busy;
            _btnUninstall.Enabled = !busy && Directory.Exists(_targetDir);
        }

        protected override void OnShown(EventArgs e)
        {
            base.OnShown(e);
            if (_opts.Uninstall && !_busy)
            {
                SafeUiInvoke(() => StartUninstallFlow());
            }
        }

        protected override void OnFormClosing(FormClosingEventArgs e)
        {
            if (_busy && e.CloseReason == CloseReason.UserClosing)
            {
                e.Cancel = true;
                return;
            }
            _closing = true;
            base.OnFormClosing(e);
        }

        private void SafeUiInvoke(Action action)
        {
            if (action == null || _closing || IsDisposed || Disposing || !IsHandleCreated) return;
            if (!InvokeRequired)
            {
                action();
                return;
            }
            try
            {
                BeginInvoke((Action)(() =>
                {
                    if (_closing || IsDisposed || Disposing) return;
                    try
                    {
                        action();
                    }
                    catch (ObjectDisposedException) { }
                    catch (InvalidOperationException) { }
                }));
            }
            catch (ObjectDisposedException) { }
            catch (InvalidOperationException) { }
        }

        private void AppendLog(string line)
        {
            SafeUiInvoke(() =>
            {
                if (_txtLog == null || _txtLog.IsDisposed) return;
                if (_txtLog.TextLength > 0)
                {
                    _txtLog.AppendText(Environment.NewLine);
                }
                _txtLog.AppendText(line ?? "");
            });
        }

        private void StartInstallFlow()
        {
            if (_busy) return;
            string nodeExe = Program.FindNodeExecutable();
            string detectedVer = "";
            bool installWingetNode = false;
            string wingetExe = "";
            if (!Program.IsNode22OrNewer(nodeExe, out detectedVer))
            {
                wingetExe = Program.FindWingetExecutable();
                if (string.IsNullOrEmpty(wingetExe))
                {
                    MessageBox.Show(
                        this,
                        Program.T(
                            "Требуется Node.js v22+ LTS" + (detectedVer.Length > 0 ? " (обнаружен " + detectedVer + "). " : ". ") + "Пожалуйста, установите актуальный Node.js LTS с сайта https://nodejs.org/ и повторите запуск.",
                            "Node.js v22+ LTS is required" + (detectedVer.Length > 0 ? " (detected " + detectedVer + "). " : ". ") + "Please install current Node.js LTS from https://nodejs.org/ and retry."
                        ),
                        Program.T("Требуется Node.js v22+", "Node.js v22+ required"),
                        MessageBoxButtons.OK,
                        MessageBoxIcon.Warning
                    );
                    return;
                }
                DialogResult ans = MessageBox.Show(
                    this,
                    Program.T(
                        "Для работы плагина требуется Node.js v22+ LTS" + (detectedVer.Length > 0 ? " (сейчас " + detectedVer + ").\\n" : ".\\n") + "Установить OpenJS.NodeJS.LTS автоматически через winget прямо сейчас?",
                        "Node.js v22+ LTS is required to run this plugin" + (detectedVer.Length > 0 ? " (currently " + detectedVer + ").\\n" : ".\\n") + "Install OpenJS.NodeJS.LTS automatically via winget now?"
                    ),
                    Program.T("Автоустановка Node.js LTS", "Auto-install Node.js LTS"),
                    MessageBoxButtons.YesNo,
                    MessageBoxIcon.Question
                );
                if (ans != DialogResult.Yes) return;
                installWingetNode = true;
            }

            _txtLog.Clear();
            SetBusy(true);
            AppendLog(Program.T("Запуск установки The Tunnel...", "Starting The Tunnel installation..."));

            Thread worker = new Thread(() =>
            {
                int code = 0;
                try
                {
                    if (installWingetNode)
                    {
                        AppendLog(Program.T("[i] Установка OpenJS.NodeJS.LTS через winget...", "[i] Installing OpenJS.NodeJS.LTS via winget..."));
                        int wgCode = Program.RunExternalProcess(
                            wingetExe,
                            "install --id OpenJS.NodeJS.LTS -e --silent --accept-package-agreements --accept-source-agreements",
                            "",
                            AppendLog
                        );
                        if (wgCode != 0)
                        {
                            AppendLog(Program.T("[WARN] winget завершился с кодом ", "[WARN] winget exited with code ") + wgCode + Program.T(". Проверяем наличие Node.js...", ". Checking for Node.js..."));
                        }
                    }
                    SetupOptions runOpts = new SetupOptions();
                    runOpts.Silent = false;
                    runOpts.Uninstall = false;
                    runOpts.TargetDir = _targetDir;
                    runOpts.Lang = Program.UiLang;
                    code = Program.ExecuteInstallOrUninstall(runOpts, AppendLog);
                }
                catch (Exception ex)
                {
                    code = 1;
                    AppendLog(Program.T("[ОШИБКА] ", "[ERROR] ") + ex.Message);
                }
                ExitCode = code;
                SafeUiInvoke(() =>
                {
                    SetBusy(false);
                    RefreshDiagnostics();
                    if (code == 0)
                    {
                        MessageBox.Show(
                            this,
                            Program.T(
                                "Плагин The Tunnel успешно установлен.\\nПерезапустите Google Antigravity для применения изменений.",
                                "The Tunnel plugin has been installed.\\nRestart Google Antigravity to apply changes."
                            ),
                            Program.T("Установка завершена", "Installation complete"),
                            MessageBoxButtons.OK,
                            MessageBoxIcon.Information
                        );
                    }
                    else
                    {
                        MessageBox.Show(
                            this,
                            Program.T("Установка завершилась с ошибкой (код ", "Installation failed (exit code ") + code + Program.T("). Подробности смотрите в журнале.", "). Check the log for details."),
                            Program.T("Ошибка установки", "Installation error"),
                            MessageBoxButtons.OK,
                            MessageBoxIcon.Error
                        );
                    }
                });
            });
            worker.IsBackground = true;
            worker.Start();
        }

        private void StartUninstallFlow()
        {
            if (_busy) return;
            DialogResult confirm = MessageBox.Show(
                this,
                Program.T("Удалить плагин из папки:\\n", "Remove plugin from folder:\\n") + _targetDir + Program.T("\\n\\nРезервная копия настроек router-state.json будет сохранена рядом с папкой плагина.", "\\n\\nA backup of router-state.json will be kept next to the plugin folder."),
                Program.T("Подтверждение удаления", "Confirm removal"),
                MessageBoxButtons.YesNo,
                MessageBoxIcon.Question
            );
            if (confirm != DialogResult.Yes) return;

            _txtLog.Clear();
            SetBusy(true);
            AppendLog(Program.T("Удаление плагина...", "Removing plugin..."));

            Thread worker = new Thread(() =>
            {
                int code = 0;
                try
                {
                    SetupOptions runOpts = new SetupOptions();
                    runOpts.Silent = false;
                    runOpts.Uninstall = true;
                    runOpts.TargetDir = _targetDir;
                    runOpts.Lang = Program.UiLang;
                    code = Program.ExecuteInstallOrUninstall(runOpts, AppendLog);
                }
                catch (Exception ex)
                {
                    code = 1;
                    AppendLog(Program.T("[ОШИБКА] ", "[ERROR] ") + ex.Message);
                }
                ExitCode = code;
                SafeUiInvoke(() =>
                {
                    SetBusy(false);
                    RefreshDiagnostics();
                });
            });
            worker.IsBackground = true;
            worker.Start();
        }

        private void OpenTargetFolder()
        {
            string openPath = Directory.Exists(_targetDir) ? _targetDir : Path.GetDirectoryName(_targetDir);
            if (!string.IsNullOrEmpty(openPath) && Directory.Exists(openPath))
            {
                try
                {
                    using (Process proc = Process.Start("explorer.exe", Program.QuoteArg(openPath)))
                    {
                    }
                }
                catch (Exception ex)
                {
                    MessageBox.Show(
                        this,
                        Program.T("Не удалось открыть папку: ", "Failed to open folder: ") + ex.Message,
                        Program.T("Ошибка", "Error"),
                        MessageBoxButtons.OK,
                        MessageBoxIcon.Error
                    );
                }
            }
            else
            {
                MessageBox.Show(this, Program.T("Папка ещё не создана: ", "Folder does not exist yet: ") + openPath, Program.T("Информация", "Information"), MessageBoxButtons.OK, MessageBoxIcon.Information);
            }
        }
    }
}
`;
}

/**
 * Собирает релизные пакеты (ZIP + автономный Setup.exe на Windows + SHA256SUMS.txt).
 * @param {{ repoRoot?: string, outDir?: string, zipOnly?: boolean, silent?: boolean }} [options]
 */
export function buildReleasePackages(rawOpts = {}) {
  const options = rawOpts && typeof rawOpts === 'object' ? rawOpts : {};
  const isRuPack = normalizeLang(options.lang || detectOsLocale(), 'en') === 'ru';
  const repoRoot = path.resolve(options.repoRoot || DEFAULT_REPO_ROOT);
  const outDir = path.resolve(options.outDir || path.join(repoRoot, 'dist'));
  const zipOnly = Boolean(options.zipOnly);
  const log = options.silent ? () => {} : (...args) => console.log(...args);

  const pluginJsonPath = path.join(repoRoot, 'plugin.json');
  const pkgJsonPath = path.join(repoRoot, 'package.json');
  if (!fs.existsSync(pluginJsonPath) || !fs.existsSync(pkgJsonPath)) {
    throw new Error(isRuPack ? 'Отсутствуют plugin.json или package.json в корне репозитория' : 'Missing plugin.json or package.json in repository root');
  }
  const pluginJson = readJsonStripBom(pluginJsonPath, 'plugin.json');
  const pkgJson = readJsonStripBom(pkgJsonPath, 'package.json');
  const version = String(pluginJson.version || pkgJson.version || '4.12.8');
  if (pluginJson.version && pkgJson.version && pluginJson.version !== pkgJson.version) {
    throw new Error(isRuPack ? `Несовпадение версий: plugin.json=${pluginJson.version}, package.json=${pkgJson.version}` : `Version mismatch: plugin.json=${pluginJson.version}, package.json=${pkgJson.version}`);
  }

  buildPanelUi({ repoRoot });

  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'amr-pack-'));
  try {
    const stageDir = path.join(tmpRoot, 'antigravity-model-router');
    fs.mkdirSync(stageDir, { recursive: true });

    for (const fileName of ROOT_FILES) {
      const srcFile = path.join(repoRoot, fileName);
      if (fs.existsSync(srcFile)) {
        fs.copyFileSync(srcFile, path.join(stageDir, fileName));
      }
    }
    for (const dirName of MANAGED_DIRS) {
      const srcSub = path.join(repoRoot, dirName);
      if (fs.existsSync(srcSub)) {
        copyFilteredDir(srcSub, path.join(stageDir, dirName), { repoRoot });
      }
    }

    // Санитизация конфигов внутри дистрибутива (без изменения рабочих файлов репозитория)
    const rawState = readJsonStripBom(path.join(repoRoot, 'router-state.json'), 'router-state.json');
    fs.writeFileSync(
      path.join(stageDir, 'router-state.json'),
      JSON.stringify(createSanitizedDefaultState(rawState), null, 2) + '\n',
      'utf8'
    );

    const rawMcp = readJsonStripBom(path.join(repoRoot, 'mcp_config.json'), 'mcp_config.json');
    fs.writeFileSync(
      path.join(stageDir, 'mcp_config.json'),
      JSON.stringify(createSanitizedMcpConfig(rawMcp), null, 2) + '\n',
      'utf8'
    );

    fs.writeFileSync(path.join(stageDir, 'Удалить плагин.bat'), UNINSTALL_BAT_CONTENT, 'utf8');
    fs.writeFileSync(path.join(stageDir, 'uninstall.bat'), UNINSTALL_BAT_EN_CONTENT, 'utf8');

    const stagedFiles = collectFilesForZip(stageDir);
    fs.mkdirSync(outDir, { recursive: true });

    const cscPath = !zipOnly ? findCscCompiler() : '';
    const expectedZipName = `The-Tunnel-v${version}.zip`;
    const expectedExeName = `The-Tunnel-v${version}-Setup.exe`;
    for (const entryName of fs.readdirSync(outDir)) {
      if (!/^(?:The-Tunnel|Antigravity-Model-Router)-v.+\.(?:zip|exe)$/i.test(entryName)) continue;
      const keepCurrentExe = !zipOnly && Boolean(cscPath) && entryName === expectedExeName;
      if (entryName !== expectedZipName && !keepCurrentExe) {
        try {
          fs.unlinkSync(path.join(outDir, entryName));
        } catch {}
      }
    }

    const zipFileName = expectedZipName;
    const zipOutPath = path.join(outDir, zipFileName);
    const portableZipEntries = stagedFiles.map((item) => ({
      name: `antigravity-model-router/${item.rel}`,
      data: item.data,
      mtime: item.mtime,
      mode: item.mode,
    }));
    const zipBuffer = buildZipBuffer(portableZipEntries);
    fs.writeFileSync(zipOutPath, zipBuffer);
    log(isRuPack ? `[✓] Собран портативный архив: ${zipOutPath} (${(zipBuffer.length / 1024).toFixed(1)} КБ)` : `[OK] Built portable archive: ${zipOutPath} (${(zipBuffer.length / 1024).toFixed(1)} KB)`);

    const retryWinFsOp = (fn) => {
      const retryCodes = new Set(['EPERM', 'EBUSY', 'EACCES']);
      const sleepArr = new Int32Array(new SharedArrayBuffer(4));
      for (let attempt = 0; attempt < 60; attempt++) {
        try {
          return fn();
        } catch (err) {
          if (!retryCodes.has(err?.code) || attempt === 59) throw err;
          Atomics.wait(sleepArr, 0, 0, Math.min(750, 150 + attempt * 50));
        }
      }
      return fn();
    };

    let exeOutPath = '';
    if (!zipOnly && cscPath) {
      const payloadZipPath = path.join(tmpRoot, 'payload.zip');
      const payloadEntries = stagedFiles.map((item) => ({
        name: item.rel,
        data: item.data,
        mtime: item.mtime,
        mode: item.mode,
      }));
      fs.writeFileSync(payloadZipPath, buildZipBuffer(payloadEntries));

      const iconPath = path.join(tmpRoot, 'app.ico');
      fs.writeFileSync(iconPath, buildIconBuffer());

      const csPath = path.join(tmpRoot, 'Installer.cs');
      const csSource = buildInstallerCSharpSource(version);
      // UTF-8 BOM обязателен, чтобы csc.exe корректно читал кириллицу
      fs.writeFileSync(csPath, Buffer.concat([Buffer.from([0xef, 0xbb, 0xbf]), Buffer.from(csSource, 'utf8')]));

      const exeFileName = `The-Tunnel-v${version}-Setup.exe`;
      exeOutPath = path.join(outDir, exeFileName);
      execFileSync(
        cscPath,
        [
          '/nologo',
          '/optimize+',
          '/target:winexe',
          `/out:${exeOutPath}`,
          `/win32icon:${iconPath}`,
          `/resource:${payloadZipPath},Antigravity.Payload.zip`,
          '/r:System.dll',
          '/r:System.Core.dll',
          '/r:System.Drawing.dll',
          '/r:System.Windows.Forms.dll',
          '/r:System.IO.Compression.dll',
          '/r:System.IO.Compression.FileSystem.dll',
          csPath,
        ],
        { encoding: 'utf8', timeout: 30000 }
      );
      const exeStat = retryWinFsOp(() => fs.statSync(exeOutPath));
      log(isRuPack ? `[✓] Собран автономный установщик: ${exeOutPath} (${(exeStat.size / 1024).toFixed(1)} КБ)` : `[OK] Built standalone installer: ${exeOutPath} (${(exeStat.size / 1024).toFixed(1)} KB)`);
    } else if (!zipOnly) {
      const staleExePath = path.join(outDir, expectedExeName);
      if (fs.existsSync(staleExePath)) {
        try { fs.unlinkSync(staleExePath); } catch {}
      }
      if (process.platform === 'win32') {
        log(isRuPack ? '[WARN] csc.exe (.NET Framework 4.x) не найден — сборка .exe пропущена, создан только ZIP.' : '[WARN] csc.exe (.NET Framework 4.x) not found — skipped .exe build, created ZIP only.');
      }
    }

    const artifacts = [];
    for (const filePath of [exeOutPath, zipOutPath].filter(Boolean)) {
      const buf = retryWinFsOp(() => fs.readFileSync(filePath));
      const sha256 = crypto.createHash('sha256').update(buf).digest('hex');
      artifacts.push({
        fileName: path.basename(filePath),
        path: path.basename(filePath),
        bytes: buf.length,
        kb: Number((buf.length / 1024).toFixed(1)),
        sha256,
      });
    }

    const sumsPath = path.join(outDir, 'SHA256SUMS.txt');
    fs.writeFileSync(
      sumsPath,
      artifacts.map((a) => `${a.sha256}  ${a.fileName}`).join('\n') + '\n',
      'utf8'
    );

    const manifestPath = path.join(outDir, 'release-manifest.json');
    const manifest = {
      name: pluginJson.name || 'antigravity-model-router',
      version,
      builtAt: new Date().toISOString(),
      stagedFileCount: stagedFiles.length,
      artifacts,
    };
    fs.writeFileSync(manifestPath, JSON.stringify(manifest, null, 2) + '\n', 'utf8');
    log(isRuPack ? `[✓] Контрольные суммы записаны: ${sumsPath}` : `[OK] Checksums saved: ${sumsPath}`);

    return {
      ok: true,
      version,
      outDir,
      zipPath: zipOutPath,
      exePath: exeOutPath,
      sumsPath,
      manifestPath,
      stagedFileCount: stagedFiles.length,
      artifacts,
    };
  } finally {
    try {
      fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    } catch {}
  }
}

export function parsePackCliArgs(argv = process.argv.slice(2)) {
  const safeArgv = Array.isArray(argv) ? argv : [];
  const opts = { zipOnly: false, outDir: '', silent: false };
  for (let i = 0; i < safeArgv.length; i++) {
    const a = String(safeArgv[i] || '').trim();
    if (!a) continue;
    if (a === '--zip-only') {
      opts.zipOnly = true;
    } else if (a === '--silent') {
      opts.silent = true;
    } else if (a === '--out') {
      const nextVal = i + 1 < safeArgv.length ? String(safeArgv[i + 1] || '').trim() : '';
      if (!nextVal || nextVal.startsWith('-')) {
        throw new Error('Missing or invalid value for --out');
      }
      opts.outDir = nextVal;
      i++;
    } else if (a.startsWith('--out=')) {
      const val = a.slice('--out='.length).trim();
      if (!val || val.startsWith('-')) {
        throw new Error('Missing or invalid value for --out=');
      }
      opts.outDir = val;
    }
  }
  return opts;
}

const isMain = (() => {
  if (!process.argv[1]) return false;
  const self = path.resolve(__filename);
  const arg = path.resolve(process.argv[1]);
  return process.platform === 'win32' ? self.toLowerCase() === arg.toLowerCase() : self === arg;
})();

if (isMain) {
  try {
    const cli = parsePackCliArgs(process.argv.slice(2));
    buildReleasePackages({
      zipOnly: cli.zipOnly,
      outDir: cli.outDir || undefined,
      silent: cli.silent,
    });
  } catch (err) {
    console.error(`[ERR] ${err?.message || err}`);
    process.exit(1);
  }
}
