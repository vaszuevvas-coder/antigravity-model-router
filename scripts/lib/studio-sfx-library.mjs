/**
 * @file studio-sfx-library.mjs
 * @description Каталог и менеджер кэша 36 студийных CC0-звуков из `wyzowl/sfx-kit`
 *   (48 kHz 16-bit PCM stereo WAV + multi-sample round-robin без повторов подряд).
 */

import { execFileSync } from 'node:child_process';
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

export function getAllStudioSfxRelPaths() {
  const unique = new Set();
  for (const list of Object.values(STUDIO_SFX_CATALOG)) {
    for (const rel of list) unique.add(rel);
  }
  return Array.from(unique);
}

export function resolveStudioSfxRelPath(kind = 'click', variantIndex = 0) {
  const list = STUDIO_SFX_CATALOG[kind] || STUDIO_SFX_CATALOG.click;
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
export async function ensureStudioSfxPack(cacheDir, { fetchImpl = fetch, forceRefresh = false } = {}) {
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
        if (forceRefresh || !fs.existsSync(rawPath) || fs.statSync(rawPath).size < 256) {
          fs.mkdirSync(path.dirname(rawPath), { recursive: true });
          const url = `${RAW_BASE_URL}/${relPath}`;
          const res = await fetchImpl(url, { headers: { 'User-Agent': 'the-tunnel-showcase/4.11.3' } });
          if (!res.ok) throw new Error(`HTTP ${res.status} for ${url}`);
          const arrBuf = await res.arrayBuffer();
          fs.writeFileSync(rawPath, Buffer.from(arrBuf));
          downloaded++;
        }

        if (forceRefresh || !fs.existsSync(pcmPath) || fs.statSync(pcmPath).size < 256) {
          fs.mkdirSync(path.dirname(pcmPath), { recursive: true });
          execFileSync('ffmpeg', [
            '-y', '-v', 'error', '-i', rawPath,
            '-ac', '2', '-ar', '48000', '-c:a', 'pcm_s16le',
            pcmPath,
          ], { stdio: 'ignore', windowsHide: true });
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
    if (fs.existsSync(pcmPath) && fs.statSync(pcmPath).size > 44) {
      const decoded = decodeStereoPcmWav(fs.readFileSync(pcmPath));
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

  const fallbackKind = CATEGORY_TO_PROCEDURAL_FALLBACK[kind] || 'click';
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
