/**
 * @file studio-sfx-library.mjs
 * @description Каталог и менеджер кэша 36 студийных CC0-звуков из `wyzowl/sfx-kit`
 *   (48 kHz 16-bit PCM stereo WAV + multi-sample round-robin без повторов подряд).
 */

import { execFileSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { synthesizeProceduralWavBuffer } from '../../skills/programmatic-video-studio/scripts/compose-video-sfx.mjs';

const RAW_BASE_URL = 'https://raw.githubusercontent.com/wyzowl/sfx-kit/main/sounds';

/**
 * 36 проверенных CC0-звуков `wyzowl/sfx-kit`, распределённых по 14 семантическим категориям.
 */
export const STUDIO_SFX_CATALOG = Object.freeze({
  click: [
    'interface/click-button-soft.wav',
    'interface/click-button-medium.wav',
    'interface/click-clip-soft.wav',
  ],
  ui_toggle: [
    'mechanical/mechanical-latch-light.wav',
    'mechanical/mechanical-lock-light.wav',
    'foley/foley-glass-touch.wav',
  ],
  magnetic_snap: [
    'mechanical/mechanical-shutter-light.wav',
    'interface/click-button-firm.wav',
  ],
  whoosh: [
    'whooshes/whoosh-fast-soft.wav',
    'whooshes/whoosh-fast-medium.wav',
    'swishes-and-zips/swish-medium.wav',
  ],
  swipe: [
    'swipes/swipe-fast-soft.wav',
    'swipes/swipe-fast-firm.wav',
    'foley/foley-card-slide.wav',
  ],
  zoom_in: [
    'bounce-spin-zoom/move-zoom-in.wav',
    'swishes-and-zips/zip-in-medium.wav',
  ],
  zoom_out: [
    'bounce-spin-zoom/move-zoom-out.wav',
    'swishes-and-zips/zip-out-medium.wav',
  ],
  riser: [
    'risers-and-fallers/riser-1s-soft.wav',
    'reverse-whooshes/reverse-whoosh-short-strong.wav',
  ],
  sub_drop: [
    'booms-and-bass/bass-sub-drop-short.wav',
    'impacts/impact-deep-firm.wav',
    'cinematic-hits/cinematic-drum-big.wav',
  ],
  card_in: [
    'appear-and-vanish/appear-materialise.wav',
    'appear-and-vanish/appear-flip-quick.wav',
    'pops/pop-medium-in.wav',
  ],
  data_count: [
    'data/data-countup-short.wav',
    'data/data-bar-grow.wav',
    'data/data-chart-reveal.wav',
  ],
  data_drop: [
    'data/data-decrease-medium.wav',
    'digital/digital-glitch-subtle.wav',
    'notifications/notification-error-soft.wav',
  ],
  shimmer: [
    'shimmers/shimmer-short-soft.wav',
    'logo-stings/sting-minimal-short.wav',
    'digital/digital-decrypt.wav',
  ],
  typing: [
    'keyboard/keyboard-letter-soft.wav',
    'keyboard/keyboard-return-soft.wav',
  ],
});

const CATEGORY_TO_PROCEDURAL_FALLBACK = Object.freeze({
  click: 'click',
  ui_toggle: 'ui_toggle',
  magnetic_snap: 'magnetic_snap',
  whoosh: 'whoosh',
  swipe: 'whoosh',
  zoom_in: 'whoosh',
  zoom_out: 'scan_sweep',
  riser: 'riser',
  sub_drop: 'sub_drop',
  card_in: 'pop',
  data_count: 'glass_ping',
  data_drop: 'glitch_snap',
  shimmer: 'chime',
  typing: 'tension_tick',
});

// Explicit aliases from compose-video-sfx.mjs procedural cue kinds to canonical CC0 catalog categories.
const CUE_KIND_TO_CATALOG_CATEGORY = Object.freeze({
  pop: 'card_in',
  glass_ping: 'data_count',
  chime: 'shimmer',
  success: 'shimmer',
  scan_sweep: 'zoom_out',
  glitch_snap: 'data_drop',
  tension_tick: 'typing',
  hit: 'sub_drop',
  step: 'typing',
});

const RECOGNIZED_PROCEDURAL_KINDS = Object.freeze(new Set([
  'click',
  'pop',
  'whoosh',
  'riser',
  'hit',
  'chime',
  'success',
  'step',
  'sub_drop',
  'glitch_snap',
  'tension_tick',
  'magnetic_snap',
  'glass_ping',
  'scan_sweep',
  'ui_toggle',
]));

function normalizeKindKey(kind = 'click') {
  return typeof kind === 'string' ? kind.trim().toLowerCase() : '';
}

function resolveCatalogCategory(kind = 'click') {
  const key = normalizeKindKey(kind);
  if (Object.hasOwn(STUDIO_SFX_CATALOG, key)) return key;
  if (Object.hasOwn(CUE_KIND_TO_CATALOG_CATEGORY, key)) return CUE_KIND_TO_CATALOG_CATEGORY[key];
  return 'click';
}

const MIN_RIFF_WAV_SIZE = 38; // 4 ('WAVE') + 24 ('fmt ' header+16B) + 8 ('data' header) + >=2B PCM sample

function isValidWavBuffer(buf) {
  if (!Buffer.isBuffer(buf) || buf.length <= 44) return false;
  if (buf.toString('ascii', 0, 4) !== 'RIFF' || buf.toString('ascii', 8, 12) !== 'WAVE') {
    return false;
  }
  const riffSize = buf.readUInt32LE(4);
  if (riffSize < MIN_RIFF_WAV_SIZE || riffSize === 0xffffffff || riffSize + 8 > buf.length) {
    return false;
  }
  const riffEnd = riffSize + 8;
  let pos = 12;
  let hasFmt = false;
  let fmtBlockAlign = 0;
  let hasData = false;
  let dataSize = 0;

  while (pos + 8 <= riffEnd) {
    const id = buf.toString('ascii', pos, pos + 4);
    const sz = buf.readUInt32LE(pos + 4);
    const payloadStart = pos + 8;
    const payloadEnd = payloadStart + sz;
    if (payloadEnd > riffEnd) return false;

    if (id === 'fmt ') {
      if (sz < 16) return false;
      const channels = buf.readUInt16LE(payloadStart + 2);
      const sampleRate = buf.readUInt32LE(payloadStart + 4);
      const blockAlign = buf.readUInt16LE(payloadStart + 12);
      const bitsPerSample = buf.readUInt16LE(payloadStart + 14);
      if (channels < 1 || sampleRate < 1 || blockAlign < 1 || bitsPerSample < 8) return false;
      hasFmt = true;
      fmtBlockAlign = blockAlign;
    } else if (id === 'data') {
      if (sz > 0) {
        hasData = true;
        dataSize = sz;
      }
    }

    pos = payloadEnd + (sz % 2);
  }

  return hasFmt && hasData && dataSize > 0 && dataSize >= fmtBlockAlign;
}

function isValidWavFile(filePath) {
  let fd = null;
  try {
    const st = fs.statSync(filePath);
    if (!st.isFile() || st.size <= 44) return false;
    const header = Buffer.alloc(12);
    fd = fs.openSync(filePath, 'r');
    if (fs.readSync(fd, header, 0, 12, 0) < 12) return false;
    if (header.toString('ascii', 0, 4) !== 'RIFF' || header.toString('ascii', 8, 12) !== 'WAVE') {
      return false;
    }
    const riffSize = header.readUInt32LE(4);
    if (riffSize < MIN_RIFF_WAV_SIZE || riffSize === 0xffffffff || riffSize + 8 > st.size) {
      return false;
    }
    const riffEnd = riffSize + 8;
    const chunkHead = Buffer.alloc(8);
    const fmtBuf = Buffer.alloc(16);
    let pos = 12;
    let hasFmt = false;
    let fmtBlockAlign = 0;
    let hasData = false;
    let dataSize = 0;

    while (pos + 8 <= riffEnd) {
      if (fs.readSync(fd, chunkHead, 0, 8, pos) < 8) return false;
      const id = chunkHead.toString('ascii', 0, 4);
      const sz = chunkHead.readUInt32LE(4);
      const payloadStart = pos + 8;
      const payloadEnd = payloadStart + sz;
      if (payloadEnd > riffEnd) return false;

      if (id === 'fmt ') {
        if (sz < 16) return false;
        if (fs.readSync(fd, fmtBuf, 0, 16, payloadStart) < 16) return false;
        const channels = fmtBuf.readUInt16LE(2);
        const sampleRate = fmtBuf.readUInt32LE(4);
        const blockAlign = fmtBuf.readUInt16LE(12);
        const bitsPerSample = fmtBuf.readUInt16LE(14);
        if (channels < 1 || sampleRate < 1 || blockAlign < 1 || bitsPerSample < 8) return false;
        hasFmt = true;
        fmtBlockAlign = blockAlign;
      } else if (id === 'data') {
        if (sz > 0) {
          hasData = true;
          dataSize = sz;
        }
      }

      pos = payloadEnd + (sz % 2);
    }

    return hasFmt && hasData && dataSize > 0 && dataSize >= fmtBlockAlign;
  } catch {
    return false;
  } finally {
    if (fd !== null) {
      try { fs.closeSync(fd); } catch {}
    }
  }
}

function isPcmStaleRelativeToRaw(rawPath, pcmPath) {
  try {
    const rawStat = fs.statSync(rawPath);
    const pcmStat = fs.statSync(pcmPath);
    return rawStat.mtimeMs > pcmStat.mtimeMs;
  } catch {
    return true;
  }
}

function ensureNewerMtimeThan(targetPath, referencePath, deltaMs = 10) {
  try {
    if (!fs.existsSync(referencePath)) return;
    const targetStat = fs.statSync(targetPath);
    const refStat = fs.statSync(referencePath);
    if (targetStat.mtimeMs <= refStat.mtimeMs) {
      const nextTime = new Date(Math.max(Date.now(), refStat.mtimeMs + deltaMs));
      fs.utimesSync(targetPath, nextTime, nextTime);
    }
  } catch {}
}

function ensureMtimeAtLeast(targetPath, referencePath) {
  try {
    if (!fs.existsSync(referencePath)) return;
    const targetStat = fs.statSync(targetPath);
    const refStat = fs.statSync(referencePath);
    if (targetStat.mtimeMs < refStat.mtimeMs) {
      const nextTime = new Date(Math.max(Date.now(), refStat.mtimeMs));
      fs.utimesSync(targetPath, nextTime, nextTime);
    }
  } catch {}
}

function makeUniqueTempPath(targetPath) {
  const token = `${process.pid}.${Date.now()}.${crypto.randomBytes(6).toString('hex')}`;
  return `${targetPath}.${token}.tmp.wav`;
}

function safeUnlink(filePath) {
  if (!filePath) return;
  try { fs.rmSync(filePath, { force: true }); } catch {}
}

export function getAllStudioSfxRelPaths() {
  const unique = new Set();
  for (const list of Object.values(STUDIO_SFX_CATALOG)) {
    for (const rel of list) unique.add(rel);
  }
  return Array.from(unique);
}

export function resolveStudioSfxRelPath(kind = 'click', variantIndex = 0) {
  const category = resolveCatalogCategory(kind);
  const list = STUDIO_SFX_CATALOG[category] || STUDIO_SFX_CATALOG.click;
  const idx = Math.abs(Math.trunc(Number(variantIndex) || 0)) % list.length;
  return list[idx];
}

function pcm48CachePath(cacheDir, relPath) {
  return path.join(cacheDir, 'pcm48', relPath);
}

function decodeStereoPcmWav(wavBuf) {
  let pos = 12;
  let channels = 2;
  let dataOffset = 44;
  let dataLength = Math.max(0, wavBuf.length - 44);
  while (pos + 8 <= wavBuf.length) {
    const id = wavBuf.toString('ascii', pos, pos + 4);
    const sz = wavBuf.readUInt32LE(pos + 4);
    if (id === 'fmt ' && pos + 24 <= wavBuf.length) {
      channels = wavBuf.readUInt16LE(pos + 10) || 2;
    } else if (id === 'data') {
      dataOffset = pos + 8;
      dataLength = Math.min(sz, wavBuf.length - dataOffset);
      break;
    }
    pos += 8 + sz + (sz % 2);
  }
  const frameCount = Math.floor(dataLength / (2 * channels));
  const left = new Float32Array(frameCount);
  const right = new Float32Array(frameCount);
  for (let i = 0; i < frameCount; i++) {
    const l = wavBuf.readInt16LE(dataOffset + i * channels * 2) / 32768;
    const r = channels >= 2 ? wavBuf.readInt16LE(dataOffset + (i * channels + 1) * 2) / 32768 : l;
    left[i] = l;
    right[i] = r;
  }
  return { left, right };
}

/**
 * Параллельно скачивает недостающие CC0 WAV-файлы из `wyzowl/sfx-kit` в `cacheDir`
 * и конвертирует их в 48 kHz 16-bit PCM stereo WAV в `cacheDir/pcm48/`.
 */
export async function ensureStudioSfxPack(
  cacheDir,
  { fetchImpl = fetch, forceRefresh = false, execFileSyncImpl = execFileSync } = {}
) {
  const files = getAllStudioSfxRelPaths();
  fs.mkdirSync(cacheDir, { recursive: true });
  let downloaded = 0;
  let converted = 0;
  const failures = [];

  const concurrency = 6;
  let cursor = 0;
  const workers = Array.from({ length: concurrency }, async () => {
    while (true) {
      const idx = cursor++;
      if (idx >= files.length) break;
      const relPath = files[idx];
      const rawPath = path.join(cacheDir, relPath);
      const pcmPath = pcm48CachePath(cacheDir, relPath);

      try {
        let rawUpdated = false;
        if (forceRefresh || !isValidWavFile(rawPath)) {
          fs.mkdirSync(path.dirname(rawPath), { recursive: true });
          const url = `${RAW_BASE_URL}/${relPath}`;
          const res = await fetchImpl(url, { headers: { 'User-Agent': 'the-tunnel-showcase/4.11.3' } });
          if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
          const arrBuf = await res.arrayBuffer();
          const rawBuf = Buffer.from(arrBuf);
          if (!isValidWavBuffer(rawBuf)) {
            throw new Error(`Invalid WAV response for ${url} (${rawBuf.length} bytes)`);
          }
          const rawTmpPath = makeUniqueTempPath(rawPath);
          let renamedRaw = false;
          try {
            fs.writeFileSync(rawTmpPath, rawBuf);
            fs.renameSync(rawTmpPath, rawPath);
            renamedRaw = true;
          } finally {
            if (!renamedRaw) safeUnlink(rawTmpPath);
          }
          // Guarantee rawPath mtime advances past any pre-existing pcmPath even within the same FS clock tick
          ensureNewerMtimeThan(rawPath, pcmPath);
          rawUpdated = true;
          downloaded++;
        }

        if (forceRefresh || rawUpdated || !isValidWavFile(pcmPath) || isPcmStaleRelativeToRaw(rawPath, pcmPath)) {
          fs.mkdirSync(path.dirname(pcmPath), { recursive: true });
          const pcmTmpPath = makeUniqueTempPath(pcmPath);
          let renamedPcm = false;
          try {
            execFileSyncImpl('ffmpeg', [
              '-y', '-v', 'error', '-i', rawPath,
              '-ac', '2', '-ar', '48000', '-c:a', 'pcm_s16le',
              '-f', 'wav', pcmTmpPath,
            ], { stdio: 'ignore', windowsHide: true });
            if (!isValidWavFile(pcmTmpPath)) {
              throw new Error(`Invalid converted WAV output for ${relPath}`);
            }
            fs.renameSync(pcmTmpPath, pcmPath);
            renamedPcm = true;
          } finally {
            if (!renamedPcm) safeUnlink(pcmTmpPath);
          }
          ensureMtimeAtLeast(pcmPath, rawPath);
          converted++;
        }
      } catch (err) {
        failures.push({ relPath, error: err?.message || String(err) });
      }
    }
  });

  await Promise.all(workers);
  return { total: files.length, downloaded, converted, failures };
}

/**
 * Загружает 48 kHz стерео-сэмплы с раунд-робином и мягким панорамированием;
 * при отсутствии файла в кэше (например, в офлайн unit-тестах) даёт процедурный fallback.
 */
export function loadStudioSfxSamples(kind = 'click', variantIndex = 0, cacheDir = '', pan = 0, seed = 31) {
  const relPath = resolveStudioSfxRelPath(kind, variantIndex);
  if (cacheDir) {
    const pcmPath = pcm48CachePath(cacheDir, relPath);
    if (isValidWavFile(pcmPath)) {
      const wavBuf = fs.readFileSync(pcmPath);
      if (isValidWavBuffer(wavBuf)) {
        const decoded = decodeStereoPcmWav(wavBuf);
        const clPan = Math.max(-0.6, Math.min(0.6, Number(pan) || 0));
        if (Math.abs(clPan) > 0.02) {
          const lGain = clPan > 0 ? 1 - clPan * 0.45 : 1;
          const rGain = clPan < 0 ? 1 + clPan * 0.45 : 1;
          for (let i = 0; i < decoded.left.length; i++) {
            decoded.left[i] *= lGain;
            decoded.right[i] *= rGain;
          }
        }
        return { source: 'studio_cc0', relPath, ...decoded };
      }
    }
  }

  const normalizedKind = normalizeKindKey(kind);
  const fallbackKind = Object.hasOwn(CATEGORY_TO_PROCEDURAL_FALLBACK, normalizedKind)
    ? CATEGORY_TO_PROCEDURAL_FALLBACK[normalizedKind]
    : (RECOGNIZED_PROCEDURAL_KINDS.has(normalizedKind) ? normalizedKind : 'click');
  const wavBuf = synthesizeProceduralWavBuffer(fallbackKind, {
    seed,
    sampleRate: 48000,
    stereo: true,
    variantIndex,
    pan,
    haasDelayMs: 0.34,
  });
  return { source: 'procedural_fallback', relPath, ...decodeStereoPcmWav(wavBuf) };
}
