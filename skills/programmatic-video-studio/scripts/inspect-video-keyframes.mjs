#!/usr/bin/env node
/**
 * @file inspect-video-keyframes.mjs
 * @description Two-stage visual QA inspector for programmatic HTML/GSAP/WebGL2 video compositions:
 *   - Level A ($0, single-session headless Chromium CDP): seeks via window.__seekAsync(t),
 *     validates DOM safeZone/captionZone/HUD collisions/anchor drift/canvas variance, and
 *     deduplicates static PNG frames via pure-Node node:zlib PNG decoding (all 5 PNG filters).
 *   - Level B (VLM rubric packet): packs unique PNG frames + Level A findings + normalized BIRCH
 *     [ymin, xmin, ymax, xmax] anchors for critique by the leading multimodal agent (no local VLM daemon).
 */

import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import zlib from 'node:zlib';
import { execFileSync, spawn } from 'node:child_process';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { findHeadlessBrowserExecutable } from '../../ui-ux-design-system/scripts/build-showroom.mjs';
import { sendCdpCommand } from '../../ui-ux-design-system/scripts/audit-ui.mjs';
import { buildHeadlessChromiumArgs } from './lint-video-composition.mjs';
import { FORMATS } from './motion-rig-kit.mjs';

const __filename = fileURLToPath(import.meta.url);
const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a]);

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(buf) {
  let c = 0xffffffff;
  for (let i = 0; i < buf.length; i++) {
    c = CRC_TABLE[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function makePngChunk(type, data) {
  const typeBuf = Buffer.from(type, 'ascii');
  const payload = Buffer.isBuffer(data) ? data : Buffer.from(data || []);
  const out = Buffer.allocUnsafe(12 + payload.length);
  out.writeUInt32BE(payload.length, 0);
  typeBuf.copy(out, 4);
  if (payload.length > 0) payload.copy(out, 8);
  const crcInput = out.subarray(4, 8 + payload.length);
  out.writeUInt32BE(crc32(crcInput), 8 + payload.length);
  return out;
}

function paethPredictor(a, b, c) {
  const p = a + b - c;
  const pa = Math.abs(p - a);
  const pb = Math.abs(p - b);
  const pc = Math.abs(p - c);
  if (pa <= pb && pa <= pc) return a;
  if (pb <= pc) return b;
  return c;
}

/**
 * Pure-Node PNG decoder built on node:zlib supporting all 5 PNG scanline filters
 * (0=None, 1=Sub, 2=Up, 3=Average, 4=Paeth) and color types 0/2/3/4/6 (8-bit, non-interlaced).
 * @param {Buffer|Uint8Array} pngInput
 * @returns {{ width: number, height: number, colorType: number, bitDepth: number, rgba: Uint8Array }}
 */
export function decodePngRgba(pngInput) {
  const buf = Buffer.isBuffer(pngInput) ? pngInput : Buffer.from(pngInput || []);
  if (buf.length < 33 || !buf.subarray(0, 8).equals(PNG_SIGNATURE)) {
    throw new Error('Invalid PNG signature');
  }

  let offset = 8;
  let width = 0;
  let height = 0;
  let bitDepth = 0;
  let colorType = 0;
  let interlace = 0;
  let plte = null;
  let trns = null;
  const idatChunks = [];
  let seenIhdr = false;

  while (offset + 12 <= buf.length) {
    const length = buf.readUInt32BE(offset);
    const type = buf.subarray(offset + 4, offset + 8).toString('ascii');
    const dataStart = offset + 8;
    const dataEnd = dataStart + length;
    if (dataEnd + 4 > buf.length) {
      throw new Error(`Truncated PNG chunk: ${type}`);
    }
    const data = buf.subarray(dataStart, dataEnd);

    if (type === 'IHDR') {
      if (length < 13) throw new Error('Invalid IHDR chunk length');
      width = data.readUInt32BE(0);
      height = data.readUInt32BE(4);
      bitDepth = data[8];
      colorType = data[9];
      const compression = data[10];
      const filterMethod = data[11];
      interlace = data[12];
      if (compression !== 0 || filterMethod !== 0) {
        throw new Error(`Unsupported PNG compression/filter method: ${compression}/${filterMethod}`);
      }
      if (bitDepth !== 8) {
        throw new Error(`Unsupported PNG bitDepth=${bitDepth} (only 8-bit supported)`);
      }
      if (interlace !== 0) {
        throw new Error('Interlaced PNG is not supported');
      }
      seenIhdr = true;
    } else if (type === 'PLTE') {
      plte = data;
    } else if (type === 'tRNS') {
      trns = data;
    } else if (type === 'IDAT') {
      idatChunks.push(data);
    } else if (type === 'IEND') {
      break;
    }

    offset = dataEnd + 4;
  }

  if (!seenIhdr || width <= 0 || height <= 0 || idatChunks.length === 0) {
    throw new Error('Missing required PNG IHDR or IDAT chunks');
  }

  const channelsByType = { 0: 1, 2: 3, 3: 1, 4: 2, 6: 4 };
  const channels = channelsByType[colorType];
  if (!channels) {
    throw new Error(`Unsupported PNG colorType=${colorType}`);
  }
  if (colorType === 3 && !plte) {
    throw new Error('Indexed PNG missing PLTE chunk');
  }

  const raw = zlib.inflateSync(Buffer.concat(idatChunks));
  const stride = width * channels;
  const expectedBytes = (stride + 1) * height;
  if (raw.length < expectedBytes) {
    throw new Error(`Inflated PNG length ${raw.length} < expected ${expectedBytes}`);
  }

  const reconstructed = new Uint8Array(width * height * channels);
  for (let y = 0; y < height; y++) {
    const rowInStart = y * (stride + 1);
    const filterType = raw[rowInStart];
    const rowOutStart = y * stride;
    const prevRowOutStart = (y - 1) * stride;

    for (let x = 0; x < stride; x++) {
      const val = raw[rowInStart + 1 + x];
      const left = x >= channels ? reconstructed[rowOutStart + x - channels] : 0;
      const up = y > 0 ? reconstructed[prevRowOutStart + x] : 0;
      const upLeft = (x >= channels && y > 0) ? reconstructed[prevRowOutStart + x - channels] : 0;

      let recon;
      if (filterType === 0) recon = val;
      else if (filterType === 1) recon = (val + left) & 0xff;
      else if (filterType === 2) recon = (val + up) & 0xff;
      else if (filterType === 3) recon = (val + ((left + up) >> 1)) & 0xff;
      else if (filterType === 4) recon = (val + paethPredictor(left, up, upLeft)) & 0xff;
      else throw new Error(`Unsupported PNG scanline filter=${filterType}`);

      reconstructed[rowOutStart + x] = recon;
    }
  }

  const rgba = new Uint8Array(width * height * 4);
  if (colorType === 6) {
    rgba.set(reconstructed);
  } else if (colorType === 2) {
    for (let i = 0, j = 0; i < reconstructed.length; i += 3, j += 4) {
      rgba[j] = reconstructed[i];
      rgba[j + 1] = reconstructed[i + 1];
      rgba[j + 2] = reconstructed[i + 2];
      rgba[j + 3] = 255;
    }
  } else if (colorType === 0) {
    for (let i = 0, j = 0; i < reconstructed.length; i += 1, j += 4) {
      const g = reconstructed[i];
      rgba[j] = g;
      rgba[j + 1] = g;
      rgba[j + 2] = g;
      rgba[j + 3] = 255;
    }
  } else if (colorType === 4) {
    for (let i = 0, j = 0; i < reconstructed.length; i += 2, j += 4) {
      const g = reconstructed[i];
      rgba[j] = g;
      rgba[j + 1] = g;
      rgba[j + 2] = g;
      rgba[j + 3] = reconstructed[i + 1];
    }
  } else if (colorType === 3) {
    for (let i = 0, j = 0; i < reconstructed.length; i += 1, j += 4) {
      const idx = reconstructed[i];
      const pOff = idx * 3;
      rgba[j] = pOff + 2 < plte.length ? plte[pOff] : 0;
      rgba[j + 1] = pOff + 2 < plte.length ? plte[pOff + 1] : 0;
      rgba[j + 2] = pOff + 2 < plte.length ? plte[pOff + 2] : 0;
      rgba[j + 3] = trns && idx < trns.length ? trns[idx] : 255;
    }
  }

  return { width, height, colorType, bitDepth, rgba };
}

/**
 * Pure-Node RGBA PNG encoder supporting explicit scanline filter selection (0..4) for testing & fixtures.
 * @param {number} width
 * @param {number} height
 * @param {Uint8Array|Buffer} rgba
 * @param {{ filterType?: number }} [options={}]
 * @returns {Buffer}
 */
export function encodePngRgba(width, height, rgba, { filterType = 0 } = {}) {
  const w = Math.max(1, Math.floor(Number(width) || 0));
  const h = Math.max(1, Math.floor(Number(height) || 0));
  const fType = Math.max(0, Math.min(4, Math.floor(Number(filterType) || 0)));
  const src = rgba instanceof Uint8Array ? rgba : new Uint8Array(rgba || []);
  const stride = w * 4;
  if (src.length < stride * h) {
    throw new Error(`RGBA buffer too short: ${src.length} < ${stride * h}`);
  }

  const raw = Buffer.allocUnsafe((stride + 1) * h);
  for (let y = 0; y < h; y++) {
    const rowIn = y * stride;
    const prevIn = (y - 1) * stride;
    const rowOut = y * (stride + 1);
    raw[rowOut] = fType;
    for (let x = 0; x < stride; x++) {
      const cur = src[rowIn + x];
      const left = x >= 4 ? src[rowIn + x - 4] : 0;
      const up = y > 0 ? src[prevIn + x] : 0;
      const upLeft = (x >= 4 && y > 0) ? src[prevIn + x - 4] : 0;

      let filtered;
      if (fType === 0) filtered = cur;
      else if (fType === 1) filtered = (cur - left) & 0xff;
      else if (fType === 2) filtered = (cur - up) & 0xff;
      else if (fType === 3) filtered = (cur - ((left + up) >> 1)) & 0xff;
      else filtered = (cur - paethPredictor(left, up, upLeft)) & 0xff;

      raw[rowOut + 1 + x] = filtered;
    }
  }

  const ihdr = Buffer.allocUnsafe(13);
  ihdr.writeUInt32BE(w, 0);
  ihdr.writeUInt32BE(h, 4);
  ihdr[8] = 8; // bit depth
  ihdr[9] = 6; // RGBA
  ihdr[10] = 0;
  ihdr[11] = 0;
  ihdr[12] = 0;

  const compressed = zlib.deflateSync(raw);
  return Buffer.concat([
    PNG_SIGNATURE,
    makePngChunk('IHDR', ihdr),
    makePngChunk('IDAT', compressed),
    makePngChunk('IEND', Buffer.alloc(0)),
  ]);
}

/**
 * Compares two PNG buffers pixel-by-pixel after decoding via pure-Node node:zlib.
 */
export function comparePngBuffers(
  bufA,
  bufB,
  { channelTolerance = 4, pixelStep = 1, diffThreshold = 0.004 } = {}
) {
  const a = decodePngRgba(bufA);
  const b = decodePngRgba(bufB);
  if (a.width !== b.width || a.height !== b.height) {
    return {
      sameDimensions: false,
      widthA: a.width,
      heightA: a.height,
      widthB: b.width,
      heightB: b.height,
      changedPixels: -1,
      sampledPixels: 0,
      diffRatio: 1,
      meanAbsDiff: 255,
      isDuplicate: false,
    };
  }

  const step = Math.max(1, Math.floor(Number(pixelStep) || 1));
  const tol = Math.max(0, Number(channelTolerance) || 0);
  const totalPixels = a.width * a.height;
  let sampledPixels = 0;
  let changedPixels = 0;
  let totalAbsDiff = 0;

  for (let p = 0; p < totalPixels; p += step) {
    const off = p * 4;
    const dr = Math.abs(a.rgba[off] - b.rgba[off]);
    const dg = Math.abs(a.rgba[off + 1] - b.rgba[off + 1]);
    const db = Math.abs(a.rgba[off + 2] - b.rgba[off + 2]);
    const da = Math.abs(a.rgba[off + 3] - b.rgba[off + 3]);
    sampledPixels += 1;
    totalAbsDiff += (dr + dg + db + da) / 4;
    if (dr > tol || dg > tol || db > tol || da > tol) {
      changedPixels += 1;
    }
  }

  const diffRatio = sampledPixels > 0 ? Number((changedPixels / sampledPixels).toFixed(6)) : 0;
  const meanAbsDiff = sampledPixels > 0 ? Number((totalAbsDiff / sampledPixels).toFixed(3)) : 0;
  return {
    sameDimensions: true,
    width: a.width,
    height: a.height,
    changedPixels,
    sampledPixels,
    diffRatio,
    meanAbsDiff,
    isDuplicate: diffRatio <= diffThreshold,
  };
}

/**
 * Deduplicates consecutive static keyframes using pure-Node PNG pixel diff.
 */
export function deduplicateKeyframes(
  frames = [],
  { diffThreshold = 0.004, channelTolerance = 4, pixelStep = 1 } = {}
) {
  const list = Array.isArray(frames) ? frames : [];
  const enriched = [];
  const uniqueFrames = [];
  const duplicateFrames = [];
  let lastUniqueBuf = null;
  let lastUniqueT = null;

  for (let i = 0; i < list.length; i++) {
    const item = list[i] && typeof list[i] === 'object' ? list[i] : {};
    let pngBuf = Buffer.isBuffer(item.pngBuffer) ? item.pngBuffer : null;
    if ((!pngBuf || pngBuf.length === 0) && item.path && fs.existsSync(item.path)) {
      try {
        pngBuf = fs.readFileSync(item.path);
      } catch {
        pngBuf = null;
      }
    }

    if (!Buffer.isBuffer(pngBuf) || pngBuf.length < 33) {
      const hasInvalidInput = Buffer.isBuffer(item.pngBuffer) || Boolean(item.path);
      const fallback = {
        ...item,
        ...(Buffer.isBuffer(pngBuf) ? { pngBuffer: pngBuf } : {}),
        isDuplicate: false,
        diffRatioFromPrev: 1,
        ...(hasInvalidInput
          ? { pngError: (Buffer.isBuffer(pngBuf) && pngBuf.length > 0) ? 'invalid_png_buffer' : 'empty_png_buffer' }
          : {}),
      };
      enriched.push(fallback);
      uniqueFrames.push(fallback);
      continue;
    }

    if (!lastUniqueBuf) {
      try {
        decodePngRgba(pngBuf);
      } catch (err) {
        const invalidEntry = {
          ...item,
          pngBuffer: pngBuf,
          isDuplicate: false,
          diffRatioFromPrev: 1,
          pngError: err?.message || 'invalid_png_buffer',
        };
        enriched.push(invalidEntry);
        uniqueFrames.push(invalidEntry);
        continue;
      }
      const first = { ...item, pngBuffer: pngBuf, isDuplicate: false, diffRatioFromPrev: 1 };
      enriched.push(first);
      uniqueFrames.push(first);
      lastUniqueBuf = pngBuf;
      lastUniqueT = item.t ?? i;
      continue;
    }

    let cmp;
    try {
      cmp = comparePngBuffers(lastUniqueBuf, pngBuf, {
        channelTolerance,
        pixelStep,
        diffThreshold,
      });
    } catch (err) {
      const invalidEntry = {
        ...item,
        pngBuffer: pngBuf,
        isDuplicate: false,
        diffRatioFromPrev: 1,
        pngError: err?.message || 'invalid_png_buffer',
      };
      enriched.push(invalidEntry);
      uniqueFrames.push(invalidEntry);
      continue;
    }
    const entry = {
      ...item,
      pngBuffer: pngBuf,
      isDuplicate: cmp.isDuplicate,
      diffRatioFromPrev: cmp.diffRatio,
      meanAbsDiffFromPrev: cmp.meanAbsDiff,
      ...(cmp.isDuplicate ? { duplicateOfT: lastUniqueT } : {}),
    };
    enriched.push(entry);
    if (cmp.isDuplicate) {
      duplicateFrames.push(entry);
    } else {
      uniqueFrames.push(entry);
      lastUniqueBuf = pngBuf;
      lastUniqueT = item.t ?? i;
    }
  }

  return {
    totalFrames: enriched.length,
    uniqueCount: uniqueFrames.length,
    dedupedCount: duplicateFrames.length,
    uniqueFrames,
    duplicateFrames,
    frames: enriched,
  };
}

function clamp(v, lo, hi) {
  return Math.min(hi, Math.max(lo, v));
}

function normalizeRect(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const x = Number.isFinite(Number(raw.x)) ? Number(raw.x) : Number(raw.left);
  const y = Number.isFinite(Number(raw.y)) ? Number(raw.y) : Number(raw.top);
  const width = Number.isFinite(Number(raw.width))
    ? Number(raw.width)
    : (Number.isFinite(Number(raw.right)) && Number.isFinite(x) ? Number(raw.right) - x : NaN);
  const height = Number.isFinite(Number(raw.height))
    ? Number(raw.height)
    : (Number.isFinite(Number(raw.bottom)) && Number.isFinite(y) ? Number(raw.bottom) - y : NaN);
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(width) || !Number.isFinite(height)) {
    return null;
  }
  const right = x + width;
  const bottom = y + height;
  return {
    x,
    y,
    width,
    height,
    left: x,
    top: y,
    right,
    bottom,
    cx: x + width / 2,
    cy: y + height / 2,
    opacity: raw.opacity === undefined ? 1 : Number(raw.opacity),
    visible: raw.visible === undefined ? true : Boolean(raw.visible),
    scrollWidth: Number.isFinite(Number(raw.scrollWidth)) ? Number(raw.scrollWidth) : width,
    scrollHeight: Number.isFinite(Number(raw.scrollHeight)) ? Number(raw.scrollHeight) : height,
    clientWidth: Number.isFinite(Number(raw.clientWidth)) ? Number(raw.clientWidth) : width,
    clientHeight: Number.isFinite(Number(raw.clientHeight)) ? Number(raw.clientHeight) : height,
    overflowX: String(raw.overflowX || ''),
    overflowY: String(raw.overflowY || ''),
    present: raw.present === undefined ? true : Boolean(raw.present),
  };
}

/**
 * Inspects decoded PNG RGBA buffer to detect completely black or empty/uniform frames.
 * @param {Buffer} pngBuffer
 */
export function analyzePngFrameIntegrity(pngBuffer) {
  if (!Buffer.isBuffer(pngBuffer) || pngBuffer.length === 0) {
    return { ok: false, isBlackOrBlank: true, meanLuma: 0, maxLuma: 0, lumaStdDev: 0, reason: 'empty_png_buffer' };
  }
  if (pngBuffer.length < 33) {
    return { ok: false, isBlackOrBlank: true, meanLuma: 0, maxLuma: 0, lumaStdDev: 0, reason: 'invalid_png_buffer' };
  }
  let decoded;
  try {
    decoded = decodePngRgba(pngBuffer);
  } catch (err) {
    return {
      ok: false,
      isBlackOrBlank: true,
      meanLuma: 0,
      maxLuma: 0,
      lumaStdDev: 0,
      reason: 'invalid_png_buffer',
      error: err?.message || 'invalid_png_buffer',
    };
  }
  const { width, height, rgba } = decoded;
  const step = Math.max(1, Math.floor((width * height) / 4096));
  let sum = 0;
  let sumSq = 0;
  let maxLuma = 0;
  let count = 0;
  for (let p = 0; p < width * height; p += step) {
    const idx = p * 4;
    const lum = 0.299 * rgba[idx] + 0.587 * rgba[idx + 1] + 0.114 * rgba[idx + 2];
    if (lum > maxLuma) maxLuma = lum;
    sum += lum;
    sumSq += lum * lum;
    count += 1;
  }
  const meanLuma = count > 0 ? sum / count : 0;
  const variance = count > 0 ? Math.max(0, sumSq / count - meanLuma * meanLuma) : 0;
  const lumaStdDev = Math.sqrt(variance);
  const isBlack = maxLuma < 4;
  const isUniformBlank = lumaStdDev < 0.6;
  return {
    ok: !isBlack && !isUniformBlank,
    isBlackOrBlank: isBlack || isUniformBlank,
    meanLuma: Number(meanLuma.toFixed(2)),
    maxLuma: Number(maxLuma.toFixed(2)),
    lumaStdDev: Number(lumaStdDev.toFixed(2)),
    reason: isBlack ? 'solid_black_frame' : (isUniformBlank ? 'uniform_blank_frame' : ''),
  };
}

function isElementVisible(el) {
  if (!el) return false;
  if (el.visible === false) return false;
  if (Number.isFinite(el.opacity) && el.opacity <= 0.02) return false;
  if (el.width <= 0.5 && el.height <= 0.5) return false;
  return true;
}

/**
 * Normalizes a pixel rectangle into BIRCH [ymin, xmin, ymax, xmax] coordinates in 0..1000.
 */
export function normalizeRectToBirchBox(rect, stageWidth = 1920, stageHeight = 1080) {
  const n = normalizeRect(rect);
  const sw = Math.max(1, Number(stageWidth) || 1920);
  const sh = Math.max(1, Number(stageHeight) || 1080);
  if (!n) return [0, 0, 0, 0];
  const ymin = clamp(Math.round((n.top / sh) * 1000), 0, 1000);
  const xmin = clamp(Math.round((n.left / sw) * 1000), 0, 1000);
  const ymax = clamp(Math.round((n.bottom / sh) * 1000), ymin, 1000);
  const xmax = clamp(Math.round((n.right / sw) * 1000), xmin, 1000);
  return [ymin, xmin, ymax, xmax];
}

function checkOutsideZone(rect, zone, tol = 2) {
  const overflow = {
    left: Math.max(0, zone.xMin - rect.left),
    right: Math.max(0, rect.right - zone.xMax),
    top: Math.max(0, zone.yMin - rect.top),
    bottom: Math.max(0, rect.bottom - zone.yMax),
  };
  const maxOverflowPx = Math.max(overflow.left, overflow.right, overflow.top, overflow.bottom);
  return { outside: maxOverflowPx > tol, maxOverflowPx: Number(maxOverflowPx.toFixed(2)), overflow };
}

/**
 * Deterministic Level A evaluator for DOM geometry, safeZone/captionZone bounds,
 * HUD element collisions, #cursor-anchor-pin vs #click-ripple drift, and blank canvases.
 */
export function evaluateStageDomMetrics(snapshot = {}, options = {}) {
  const safeSnap = snapshot && typeof snapshot === 'object' ? snapshot : {};
  const width = Math.max(1, Number(safeSnap.width) || Number(options.width) || 1920);
  const height = Math.max(1, Number(safeSnap.height) || Number(options.height) || 1080);
  const format = safeSnap.format && FORMATS[safeSnap.format]
    ? safeSnap.format
    : (height > width ? '9:16' : '16:9');
  const fmtSpec = FORMATS[format];
  const safeZone = safeSnap.safeZone || options.safeZone || fmtSpec.safeZone;
  const captionZone = safeSnap.captionZone || options.captionZone || fmtSpec.captionZone;
  const tol = Number.isFinite(Number(options.tolerancePx)) ? Number(options.tolerancePx) : 2;
  const maxDriftPx = Number.isFinite(Number(options.maxDriftPx)) ? Number(options.maxDriftPx) : 2.5;

  const rawEls = safeSnap.elements && typeof safeSnap.elements === 'object' ? safeSnap.elements : {};
  const heroTitle = normalizeRect(rawEls.heroTitle || rawEls['#hero-title']);
  const uiShell = normalizeRect(rawEls.uiShell || rawEls['#ui-shell']);
  const ctaBtn = normalizeRect(rawEls.ctaBtn || rawEls['#cta-btn']);
  const calloutPill = normalizeRect(rawEls.calloutPill || rawEls['#callout-pill']);
  const captionPill = normalizeRect(rawEls.captionPill || rawEls['#caption-pill']);
  const anchorPin = normalizeRect(rawEls.cursorAnchorPin || rawEls['#cursor-anchor-pin']);
  const clickRipple = normalizeRect(rawEls.clickRipple || rawEls['#click-ripple']);
  const cursorEl = normalizeRect(rawEls.cursor || rawEls['#cursor']);

  const findings = [];
  const anchors = [];

  const hasVisibleCanvas = Array.isArray(safeSnap.canvases) && safeSnap.canvases.some((c) => c && c.visible !== false && (Number(c.width) || 0) > 0);
  const frameT = Number(safeSnap.t ?? options.t ?? 0);
  const shellHidden = uiShell && uiShell.opacity <= 0.01;
  const heroHidden = heroTitle && heroTitle.opacity <= 0.01;
  if (
    rawEls.activeBeatVisible === false ||
    (safeSnap.expectVisibleStage === true && shellHidden && !hasVisibleCanvas) ||
    (safeSnap.expectVisibleStage === true && !uiShell && heroHidden && !hasVisibleCanvas) ||
    (safeSnap.expectVisibleStage === true && frameT >= 0.45 && heroHidden && !hasVisibleCanvas)
  ) {
    findings.push({
      severity: 'high',
      ruleId: 'zero-opacity-key-element',
      elementId: rawEls.activeBeatVisible === false ? '.beat-layer' : (shellHidden ? '#ui-shell' : '#hero-title'),
      message: 'Active stage or key hero element has zero opacity (invisible frame content).',
    });
  }

  const registerAnchor = (id, role, rect) => {
    if (!rect) return;
    anchors.push({
      id,
      role,
      box2d: normalizeRectToBirchBox(rect, width, height),
      rect: {
        x: Number(rect.x.toFixed(1)),
        y: Number(rect.y.toFixed(1)),
        width: Number(rect.width.toFixed(1)),
        height: Number(rect.height.toFixed(1)),
      },
    });
  };

  const cameraZoom = Number(safeSnap.cameraZoom || options.cameraZoom || 1);
  const safeZoneTargets = [
    { id: '#hero-title', role: 'hero_title', rect: heroTitle, worldSpaceZoomed: cameraZoom > 1.12 },
    { id: '#callout-pill', role: 'callout_pill', rect: calloutPill, worldSpaceZoomed: false },
  ];
  for (const item of safeZoneTargets) {
    if (!isElementVisible(item.rect)) continue;
    registerAnchor(item.id, item.role, item.rect);
    const check = checkOutsideZone(item.rect, safeZone, tol);
    if (check.outside && !item.worldSpaceZoomed) {
      findings.push({
        severity: 'high',
        ruleId: 'safe-zone-overflow',
        elementId: item.id,
        overflowPx: check.maxOverflowPx,
        box2d: normalizeRectToBirchBox(item.rect, width, height),
        message: `${item.id} overflows ${format} safeZone by ${check.maxOverflowPx}px.`,
      });
    }
    if (item.rect.clientWidth > 0 && item.rect.scrollWidth > item.rect.clientWidth + Math.max(4, tol)) {
      findings.push({
        severity: 'high',
        ruleId: 'text-container-overflow',
        elementId: item.id,
        overflowPx: Number((item.rect.scrollWidth - item.rect.clientWidth).toFixed(1)),
        box2d: normalizeRectToBirchBox(item.rect, width, height),
        message: `${item.id} text overflows container horizontally (${item.rect.scrollWidth}px > ${item.rect.clientWidth}px).`,
      });
    }
    if (item.rect.clientHeight > 0 && item.rect.overflowY === 'hidden' && item.rect.scrollHeight > item.rect.clientHeight + 6) {
      findings.push({
        severity: 'high',
        ruleId: 'text-container-overflow',
        elementId: item.id,
        overflowPx: Number((item.rect.scrollHeight - item.rect.clientHeight).toFixed(1)),
        box2d: normalizeRectToBirchBox(item.rect, width, height),
        message: `${item.id} text clipped vertically (${item.rect.scrollHeight}px > ${item.rect.clientHeight}px).`,
      });
    }
  }

  if (isElementVisible(captionPill)) {
    registerAnchor('#caption-pill', 'caption_pill', captionPill);
    const capCheck = checkOutsideZone(captionPill, captionZone, tol);
    if (capCheck.outside) {
      findings.push({
        severity: 'high',
        ruleId: 'caption-zone-overflow',
        elementId: '#caption-pill',
        overflowPx: capCheck.maxOverflowPx,
        box2d: normalizeRectToBirchBox(captionPill, width, height),
        message: `#caption-pill overflows ${format} captionZone by ${capCheck.maxOverflowPx}px.`,
      });
    }
    if (captionPill.clientWidth > 0 && captionPill.scrollWidth > captionPill.clientWidth + Math.max(4, tol)) {
      findings.push({
        severity: 'high',
        ruleId: 'text-container-overflow',
        elementId: '#caption-pill',
        overflowPx: Number((captionPill.scrollWidth - captionPill.clientWidth).toFixed(1)),
        box2d: normalizeRectToBirchBox(captionPill, width, height),
        message: `#caption-pill text overflows container horizontally (${captionPill.scrollWidth}px > ${captionPill.clientWidth}px).`,
      });
    }
  }

  const collidable = [
    { id: '#hero-title', rect: heroTitle },
    { id: '#callout-pill', rect: calloutPill },
    { id: '#caption-pill', rect: captionPill },
  ].filter((item) => isElementVisible(item.rect));

  let collisionCount = 0;
  for (let i = 0; i < collidable.length; i++) {
    for (let j = i + 1; j < collidable.length; j++) {
      const a = collidable[i];
      const b = collidable[j];
      const overlapW = Math.min(a.rect.right, b.rect.right) - Math.max(a.rect.left, b.rect.left);
      const overlapH = Math.min(a.rect.bottom, b.rect.bottom) - Math.max(a.rect.top, b.rect.top);
      if (overlapW > tol && overlapH > tol) {
        collisionCount += 1;
        const unionRect = {
          x: Math.min(a.rect.left, b.rect.left),
          y: Math.min(a.rect.top, b.rect.top),
          width: Math.max(a.rect.right, b.rect.right) - Math.min(a.rect.left, b.rect.left),
          height: Math.max(a.rect.bottom, b.rect.bottom) - Math.min(a.rect.top, b.rect.top),
        };
        findings.push({
          severity: 'high',
          ruleId: 'hud-element-collision',
          elements: [a.id, b.id],
          overlapPx: { w: Number(overlapW.toFixed(1)), h: Number(overlapH.toFixed(1)) },
          box2d: normalizeRectToBirchBox(unionRect, width, height),
          message: `HUD collision between ${a.id} and ${b.id} (${overlapW.toFixed(1)}x${overlapH.toFixed(1)}px).`,
        });
      }
    }
  }

  let driftPx = 0;
  const rippleVisible = clickRipple && clickRipple.visible !== false && clickRipple.opacity > 0.02;
  if (anchorPin && clickRipple && (rippleVisible || options.checkDriftAlways === true)) {
    driftPx = Number(Math.hypot(anchorPin.cx - clickRipple.cx, anchorPin.cy - clickRipple.cy).toFixed(2));
    registerAnchor('#cursor-anchor-pin', 'world_anchor_pin', {
      x: anchorPin.cx - 8,
      y: anchorPin.cy - 8,
      width: 16,
      height: 16,
    });
    if (driftPx > maxDriftPx) {
      findings.push({
        severity: 'high',
        ruleId: 'cursor-anchor-drift',
        elements: ['#cursor-anchor-pin', '#click-ripple'],
        driftPx,
        box2d: normalizeRectToBirchBox(
          { x: clickRipple.cx - 24, y: clickRipple.cy - 24, width: 48, height: 48 },
          width,
          height
        ),
        message: `World-space anchor drift between #cursor-anchor-pin and #click-ripple is ${driftPx}px (> ${maxDriftPx}px).`,
      });
    }
  }

  if (isElementVisible(cursorEl)) {
    registerAnchor('#cursor', 'cursor', cursorEl);
    if (rippleVisible) {
      const tipX = cursorEl.left + 5;
      const tipY = cursorEl.top + 4;
      const maxCursorDist = Number.isFinite(Number(options.maxCursorTargetDistPx)) ? Number(options.maxCursorTargetDistPx) : 32;
      if (ctaBtn && isElementVisible(ctaBtn)) {
        const dxBtn = tipX < ctaBtn.left ? ctaBtn.left - tipX : (tipX > ctaBtn.right ? tipX - ctaBtn.right : 0);
        const dyBtn = tipY < ctaBtn.top ? ctaBtn.top - tipY : (tipY > ctaBtn.bottom ? tipY - ctaBtn.bottom : 0);
        const btnDist = Number(Math.hypot(dxBtn, dyBtn).toFixed(2));
        if (btnDist > maxCursorDist) {
          findings.push({
            severity: 'high',
            ruleId: 'cursor-target-misaligned',
            elements: ['#cursor', '[data-role="cta-btn"]'],
            driftPx: btnDist,
            message: `Cursor pointer tip is ${btnDist}px outside target CTA button at click moment (> ${maxCursorDist}px).`,
          });
        }
      } else if (anchorPin) {
        const pinDist = Number(Math.hypot(tipX - anchorPin.cx, tipY - anchorPin.cy).toFixed(2));
        if (pinDist > maxCursorDist) {
          findings.push({
            severity: 'high',
            ruleId: 'cursor-target-misaligned',
            elements: ['#cursor', '#cursor-anchor-pin'],
            driftPx: pinDist,
            message: `Cursor pointer tip is ${pinDist}px away from #cursor-anchor-pin at click moment (> ${maxCursorDist}px).`,
          });
        }
      }
    }
  }

  const canvases = Array.isArray(safeSnap.canvases) ? safeSnap.canvases : [];
  let blankCanvasCount = 0;
  for (let i = 0; i < canvases.length; i++) {
    const c = canvases[i];
    if (!c || c.visible === false || (Number(c.width) || 0) <= 0 || (Number(c.height) || 0) <= 0) continue;
    const cid = c.id ? `#${String(c.id).replace(/^#/, '')}` : `canvas[${i}]`;
    const cRect = normalizeRect(c.rect) || { x: 0, y: 0, width: Number(c.width), height: Number(c.height) };
    registerAnchor(cid, 'canvas_stage', cRect);

    const hasUniqueColors =
      c.uniqueColorCount !== null &&
      c.uniqueColorCount !== undefined &&
      c.uniqueColorCount !== '' &&
      typeof c.uniqueColorCount !== 'boolean' &&
      Number.isFinite(Number(c.uniqueColorCount));
    const hasVariance =
      c.variance !== null &&
      c.variance !== undefined &&
      c.variance !== '' &&
      typeof c.variance !== 'boolean' &&
      Number.isFinite(Number(c.variance));
    const lowColors = hasUniqueColors && Number(c.uniqueColorCount) <= 1;
    const lowVar = hasVariance && Number(c.variance) <= 0.5;
    const metricsBlank = hasUniqueColors && hasVariance
      ? (lowColors && lowVar)
      : (hasUniqueColors ? lowColors : (hasVariance ? lowVar : false));
    if (c.isBlank === true || metricsBlank) {
      blankCanvasCount += 1;
      findings.push({
        severity: 'high',
        ruleId: 'blank-webgl-canvas',
        elementId: cid,
        box2d: normalizeRectToBirchBox(cRect, width, height),
        message: `Canvas ${cid} rendered blank/uniform (uniqueColorCount=${c.uniqueColorCount ?? 'n/a'}, variance=${c.variance ?? 'n/a'}).`,
      });
    }
  }

  return {
    ok: findings.every((f) => f.severity !== 'high'),
    findings,
    anchors,
    metrics: {
      format,
      width,
      height,
      safeZone,
      captionZone,
      driftPx,
      collisionCount,
      blankCanvasCount,
    },
  };
}

/**
 * Builds single-session CDP Chromium launch arguments reusing SwiftShader WebGL2 flags
 * from lint-video-composition.mjs without --disable-gpu or single-frame --screenshot.
 */
export function buildCdpChromiumArgs({
  targetUrl,
  width = 1280,
  height = 720,
  profileDir = '',
} = {}) {
  const baseArgs = buildHeadlessChromiumArgs({
    outPng: '__cdp_unused__.png',
    snapHtml: __filename,
    width,
    height,
    profileDir,
  }).filter((arg) => !arg.startsWith('--screenshot=') && !arg.startsWith('file://'));

  return [
    ...baseArgs,
    '--remote-debugging-port=0',
    String(targetUrl || ''),
  ];
}

function inferHtmlDimensions(rawHtml = '', explicitFormat = '', explicitW = 0, explicitH = 0) {
  const fmtHint = String(explicitFormat || '').trim();
  const isPortraitHint =
    fmtHint === '9:16' ||
    /data-format\s*=\s*["']9:16["']/i.test(rawHtml) ||
    /\bwidth\s*:\s*1080px\s*;[^}]*\bheight\s*:\s*1920px/i.test(rawHtml);
  const format = fmtHint && FORMATS[fmtHint] ? fmtHint : (isPortraitHint ? '9:16' : '16:9');
  const spec = FORMATS[format];
  return {
    format,
    width: Math.max(320, Number(explicitW) || spec.width),
    height: Math.max(240, Number(explicitH) || spec.height),
  };
}

export function buildDomProbeExpression() {
  return `(() => {
    const getTreeVisibility = (node) => {
      let cur = node;
      let effOpacity = 1;
      let displayVisible = true;
      while (cur && cur.nodeType === 1) {
        const s = getComputedStyle(cur);
        if (s.display === 'none' || s.visibility === 'hidden') {
          displayVisible = false;
        }
        const rawOp = s.opacity;
        const op = (rawOp === '' || rawOp === undefined || rawOp === null) ? 1 : parseFloat(String(rawOp));
        if (Number.isFinite(op)) {
          effOpacity *= Math.max(0, Math.min(1, op));
        }
        cur = cur.parentElement;
      }
      return {
        displayVisible,
        opacity: Number(effOpacity.toFixed(4)),
        visible: displayVisible && effOpacity > 0.02,
      };
    };
    const isTreeVisible = (node) => getTreeVisibility(node).visible;

    const beatLayers = Array.from(document.querySelectorAll('.beat-layer'));
    const hasBeatLayers = beatLayers.length > 0;
    let activeScope = hasBeatLayers ? null : document;
    let activeBeatVisible = true;
    if (hasBeatLayers) {
      let bestLayer = null;
      let bestOp = 0;
      for (const bl of beatLayers) {
        const vis = getTreeVisibility(bl);
        const op = vis.displayVisible ? vis.opacity : 0;
        if (op > bestOp) {
          bestOp = op;
          bestLayer = bl;
        }
      }
      if (bestLayer && bestOp > 0.05) {
        activeScope = bestLayer;
        activeBeatVisible = true;
      } else {
        activeScope = null;
        activeBeatVisible = false;
      }
    }
    const readEl = (sel, scope = document) => {
      if (!scope || typeof scope.querySelector !== 'function') return null;
      const el = scope.querySelector(sel);
      if (!el) return null;
      const r = el.getBoundingClientRect();
      const cs = getComputedStyle(el);
      const treeVis = getTreeVisibility(el);
      return {
        x: r.left,
        y: r.top,
        width: r.width,
        height: r.height,
        scrollWidth: el.scrollWidth || r.width,
        scrollHeight: el.scrollHeight || r.height,
        clientWidth: el.clientWidth || r.width,
        clientHeight: el.clientHeight || r.height,
        overflowX: cs.overflowX || '',
        overflowY: cs.overflowY || '',
        opacity: treeVis.opacity,
        visible: treeVis.visible,
        present: true,
      };
    };
    const rootEl = document.getElementById('root') || document.body;
    const rootRect = rootEl ? rootEl.getBoundingClientRect() : { width: window.innerWidth, height: window.innerHeight };
    const camEl = document.getElementById('camera');
    let cameraZoom = 1;
    if (camEl) {
      const m = getComputedStyle(camEl).transform;
      if (m && m !== 'none') {
        const nums = m.replace(/^matrix3d\\(|^matrix\\(|\\)$/g, '').split(',').map(Number);
        if (nums.length >= 4 && Number.isFinite(nums[0]) && Number.isFinite(nums[1])) {
          cameraZoom = Number(Math.hypot(nums[0], nums[1]).toFixed(3)) || 1;
        }
      }
    }
    const canvases = Array.from(document.querySelectorAll('canvas')).map((c, idx) => {
      const r = c.getBoundingClientRect();
      const visible = isTreeVisible(c);
      let isBlank = false;
      let uniqueColorCount = null;
      let variance = null;
      try {
        if (c.width > 0 && c.height > 0 && visible) {
          const colors = new Set();
          let sum = 0;
          let sumSq = 0;
          let count = 0;
          const ctx2d = c.getContext('2d');
          if (ctx2d) {
            const img = ctx2d.getImageData(0, 0, Math.min(c.width, 64), Math.min(c.height, 64)).data;
            for (let i = 0; i < img.length; i += 16) {
              const lum = 0.299 * img[i] + 0.587 * img[i + 1] + 0.114 * img[i + 2];
              colors.add((img[i] >> 4) + ':' + (img[i + 1] >> 4) + ':' + (img[i + 2] >> 4));
              sum += lum; sumSq += lum * lum; count += 1;
            }
          } else {
            const gl = c.getContext('webgl2') || c.getContext('webgl');
            if (gl) {
              const px = new Uint8Array(4);
              const gw = gl.drawingBufferWidth || c.width;
              const gh = gl.drawingBufferHeight || c.height;
              for (let gy = 1; gy <= 4; gy++) {
                for (let gx = 1; gx <= 4; gx++) {
                  const sx = Math.min(gw - 1, Math.floor((gx / 5) * gw));
                  const sy = Math.min(gh - 1, Math.floor((gy / 5) * gh));
                  gl.readPixels(sx, sy, 1, 1, gl.RGBA, gl.UNSIGNED_BYTE, px);
                  const lum = 0.299 * px[0] + 0.587 * px[1] + 0.114 * px[2];
                  colors.add((px[0] >> 4) + ':' + (px[1] >> 4) + ':' + (px[2] >> 4));
                  sum += lum; sumSq += lum * lum; count += 1;
                }
              }
            }
          }
          if (count > 0) {
            const mean = sum / count;
            variance = Number(((sumSq / count) - mean * mean).toFixed(2));
            uniqueColorCount = colors.size;
            isBlank = uniqueColorCount <= 1 && variance <= 0.5;
          }
        }
      } catch {}
      return {
        id: c.id || ('canvas-' + idx),
        width: c.width,
        height: c.height,
        visible,
        isBlank,
        uniqueColorCount,
        variance,
        rect: { x: r.left, y: r.top, width: r.width, height: r.height },
      };
    });
    return {
      width: rootRect.width || window.innerWidth,
      height: rootRect.height || window.innerHeight,
      cameraZoom,
      expectVisibleStage: true,
      elements: {
        activeBeatVisible,
        heroTitle: readEl('#hero-title, .hero-title', activeScope),
        uiShell: readEl('#ui-shell, .ui-shell', activeScope),
        ctaBtn: readEl('[data-role="cta-btn"], #cta-btn', activeScope),
        calloutPill: readEl('#callout-pill, [data-role="callout-pill"]', activeScope),
        captionPill: readEl('#caption-pill', document),
        cursorAnchorPin: readEl('#cursor-anchor-pin', document),
        clickRipple: readEl('#click-ripple', document),
        cursor: readEl('#cursor', document),
      },
      canvases,
    };
  })()`;
}

function formatCdpExceptionDetails(exceptionDetails) {
  if (!exceptionDetails || typeof exceptionDetails !== 'object') return '';
  const desc = exceptionDetails.exception?.description
    || exceptionDetails.exception?.value
    || exceptionDetails.text
    || 'Uncaught runtime exception';
  const firstLine = String(desc).split(/\r?\n/)[0].trim();
  const loc = Number.isInteger(exceptionDetails.lineNumber)
    ? ` (line ${exceptionDetails.lineNumber + 1}${Number.isInteger(exceptionDetails.columnNumber) ? `:${exceptionDetails.columnNumber + 1}` : ''})`
    : '';
  return `${firstLine}${loc}`;
}

/**
 * Level A single-session CDP keyframe inspector with SwiftShader WebGL2,
 * DOM geometry checks, and node:zlib PNG deduplication.
 */
export async function inspectVideoKeyframes(htmlPath, rawOptions = {}) {
  const opts = rawOptions && typeof rawOptions === 'object' ? rawOptions : {};
  const absHtml = path.resolve(String(htmlPath || ''));
  if (!absHtml || !fs.existsSync(absHtml)) {
    return {
      ok: false,
      skipped: false,
      error: 'html_not_found',
      htmlPath: absHtml,
      frames: [],
      uniqueFrames: [],
      duplicateFrames: [],
      findings: [],
    };
  }

  const browserExe = opts.browserExe !== undefined ? opts.browserExe : findHeadlessBrowserExecutable();
  if (!browserExe || typeof globalThis.WebSocket !== 'function') {
    return {
      ok: true,
      skipped: true,
      reason: 'no_headless_browser',
      htmlPath: absHtml,
      frames: [],
      uniqueFrames: [],
      duplicateFrames: [],
      findings: [],
    };
  }

  const times = Array.from(
    new Set(
      (Array.isArray(opts.timestampsSec) && opts.timestampsSec.length ? opts.timestampsSec : [0, 0.75, 1.5, 2.5, 3.5])
        .map((n) => Math.max(0, Number(n) || 0))
    )
  ).sort((a, b) => a - b);

  const timeoutMs = Math.max(4000, Number(opts.timeoutMs) || 15000);
  const cmdTimeoutMs = timeoutMs;
  const savePngs = opts.savePngs !== undefined ? Boolean(opts.savePngs) : Boolean(opts.outDir);
  const resolvedOutDir = savePngs
    ? path.resolve(opts.outDir || path.join(path.dirname(absHtml), 'qa-keyframes'))
    : '';

  const targetUrl = pathToFileURL(absHtml).href;
  let tmpProfile = '';
  let proc = null;
  let ws = null;

  try {
    const rawHtml = fs.readFileSync(absHtml, 'utf8');
    const dims = inferHtmlDimensions(rawHtml, opts.format, opts.width, opts.height);
    if (resolvedOutDir) fs.mkdirSync(resolvedOutDir, { recursive: true });
    tmpProfile = fs.mkdtempSync(path.join(os.tmpdir(), 'pvs-cdp-qa-'));

    proc = spawn(
      browserExe,
      buildCdpChromiumArgs({
        targetUrl,
        width: dims.width,
        height: dims.height,
        profileDir: tmpProfile,
      }),
      { detached: false, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe'] }
    );

    const wsBaseUrl = await new Promise((resolveUrl, rejectUrl) => {
      let buf = '';
      let settled = false;
      const cleanupProc = () => {
        clearTimeout(t);
        proc.stderr?.off('data', onData);
        proc.stderr?.resume();
        proc.off('exit', onExit);
        proc.off('error', onErr);
      };
      const t = setTimeout(() => {
        if (settled) return;
        settled = true;
        cleanupProc();
        rejectUrl(new Error('devtools_listen_timeout'));
      }, Math.min(10000, timeoutMs));
      const onData = (chunk) => {
        if (settled) return;
        buf += chunk.toString('utf8');
        if (buf.length > 65536) buf = buf.slice(-16384);
        const m = /DevTools listening on (ws:\/\/[^\s]+)/i.exec(buf);
        if (m) {
          settled = true;
          cleanupProc();
          resolveUrl(m[1]);
        }
      };
      const onExit = (code) => {
        if (settled) return;
        settled = true;
        cleanupProc();
        rejectUrl(new Error(`browser_exited_${code}`));
      };
      const onErr = (err) => {
        if (settled) return;
        settled = true;
        cleanupProc();
        rejectUrl(err || new Error('browser_spawn_error'));
      };
      proc.stderr?.on('data', onData);
      proc.once('exit', onExit);
      proc.once('error', onErr);
    });
    proc.on('error', () => {});

    const httpBase = wsBaseUrl.replace(/^ws:/i, 'http:').replace(/\/devtools\/browser\/.*$/, '');
    let pageTarget = null;
    const targetDeadline = Date.now() + Math.min(4000, timeoutMs);
    while (Date.now() <= targetDeadline) {
      try {
        const res = await fetch(`${httpBase}/json/list`, { signal: AbortSignal.timeout(1500) });
        const targets = await res.json();
        pageTarget = (Array.isArray(targets) ? targets : []).find((t) => t.type === 'page' && t.webSocketDebuggerUrl) || null;
        if (pageTarget) break;
      } catch {}
      if (proc.exitCode !== null || proc.signalCode !== null) break;
      await new Promise((r) => setTimeout(r, 80));
    }
    if (!pageTarget) {
      return {
        ok: false,
        skipped: false,
        error: 'no_page_target',
        htmlPath: absHtml,
        frames: [],
        uniqueFrames: [],
        duplicateFrames: [],
        findings: [],
      };
    }

    ws = new globalThis.WebSocket(pageTarget.webSocketDebuggerUrl);
    await new Promise((res, rej) => {
      const t = setTimeout(() => rej(new Error('ws_open_timeout')), Math.min(10000, timeoutMs));
      ws.addEventListener('open', () => { clearTimeout(t); res(); }, { once: true });
      ws.addEventListener('error', (e) => { clearTimeout(t); rej(e?.error || new Error('ws_error')); }, { once: true });
    });

    let seq = 1;
    await sendCdpCommand(ws, seq++, 'Page.enable', {}, cmdTimeoutMs);
    await sendCdpCommand(ws, seq++, 'Runtime.enable', {}, cmdTimeoutMs);
    await sendCdpCommand(ws, seq++, 'Emulation.setDeviceMetricsOverride', {
      width: dims.width,
      height: dims.height,
      deviceScaleFactor: 1,
      mobile: false,
    }, cmdTimeoutMs);

    const loadDeadline = Date.now() + Math.min(4000, timeoutMs);
    while (Date.now() <= loadDeadline) {
      try {
        const ready = await sendCdpCommand(ws, seq++, 'Runtime.evaluate', {
          returnByValue: true,
          expression: `document.readyState === 'complete'`,
        }, cmdTimeoutMs);
        if (ready?.result?.value === true) break;
      } catch (err) {
        if (ws.readyState !== 1 || proc.exitCode !== null || proc.signalCode !== null) throw err;
      }
      await new Promise((r) => setTimeout(r, 80));
    }

    const rawFrames = [];
    for (let i = 0; i < times.length; i++) {
      const t = times[i];
      const runtimeFindings = [];
      const seekRes = await sendCdpCommand(ws, seq++, 'Runtime.evaluate', {
        awaitPromise: true,
        returnByValue: true,
        expression: `(async () => {
          const sec = ${JSON.stringify(t)};
          if (typeof window.__seekAsync === 'function') {
            await window.__seekAsync(sec);
          } else if (window.__timelines) {
            const tls = Object.values(window.__timelines);
            for (const tl of tls) {
              if (tl && typeof tl.seek === 'function') tl.seek(sec);
            }
          }
          await new Promise((r) => requestAnimationFrame(() => requestAnimationFrame(r)));
          return true;
        })()`,
      }, cmdTimeoutMs);
      if (seekRes?.exceptionDetails) {
        runtimeFindings.push({
          severity: 'high',
          ruleId: 'runtime-seek-exception',
          message: `Uncaught JS exception while seeking to t=${t}s: ${formatCdpExceptionDetails(seekRes.exceptionDetails)}`,
        });
      }

      const probeRes = await sendCdpCommand(ws, seq++, 'Runtime.evaluate', {
        returnByValue: true,
        expression: buildDomProbeExpression(),
      }, cmdTimeoutMs);
      if (probeRes?.exceptionDetails) {
        runtimeFindings.push({
          severity: 'high',
          ruleId: 'dom-probe-exception',
          message: `Uncaught JS exception in DOM probe at t=${t}s: ${formatCdpExceptionDetails(probeRes.exceptionDetails)}`,
        });
      }
      const domSnap = (probeRes?.result?.value && typeof probeRes.result.value === 'object')
        ? probeRes.result.value
        : { width: dims.width, height: dims.height, expectVisibleStage: true, elements: {}, canvases: [] };
      const domEval = evaluateStageDomMetrics(
        { ...domSnap, t, format: dims.format, width: dims.width, height: dims.height },
        { maxDriftPx: opts.maxDriftPx, t }
      );
      if (runtimeFindings.length > 0) {
        domEval.findings.unshift(...runtimeFindings);
      }

      const shotRes = await sendCdpCommand(ws, seq++, 'Page.captureScreenshot', { format: 'png' }, cmdTimeoutMs);
      const pngBuffer = Buffer.from(String(shotRes?.data || ''), 'base64');
      const pngCheck = analyzePngFrameIntegrity(pngBuffer);
      if (!pngCheck.ok) {
        domEval.findings.push({
          severity: 'high',
          ruleId: 'blank-or-black-frame',
          message: `Keyframe at t=${t}s failed PNG integrity (${pngCheck.reason}, maxLuma=${pngCheck.maxLuma}, stdDev=${pngCheck.lumaStdDev}).`,
        });
      }
      let outPngPath = '';
      if (resolvedOutDir && pngBuffer.length > 0) {
        outPngPath = path.join(resolvedOutDir, `keyframe-${String(i).padStart(2, '0')}-${String(t).replace('.', '_')}s.png`);
        fs.writeFileSync(outPngPath, pngBuffer);
      }

      rawFrames.push({
        t,
        path: outPngPath,
        pngBuffer,
        pngIntegrity: pngCheck,
        findings: domEval.findings.map((f) => ({ ...f, t })),
        birchAnchors: domEval.anchors,
        metrics: domEval.metrics,
      });
    }

    const dedup = deduplicateKeyframes(rawFrames, {
      diffThreshold: opts.diffThreshold ?? 0.004,
      channelTolerance: opts.channelTolerance ?? 4,
      pixelStep: opts.pixelStep ?? 2,
    });
    const allFindings = dedup.frames.flatMap((f) => f.findings || []);

    return {
      ok: allFindings.every((f) => f.severity !== 'high'),
      skipped: false,
      htmlPath: absHtml,
      format: dims.format,
      width: dims.width,
      height: dims.height,
      totalFrames: dedup.totalFrames,
      uniqueCount: dedup.uniqueCount,
      dedupedCount: dedup.dedupedCount,
      frames: dedup.frames,
      uniqueFrames: dedup.uniqueFrames,
      duplicateFrames: dedup.duplicateFrames,
      findings: allFindings,
    };
  } catch (err) {
    return {
      ok: false,
      skipped: false,
      error: err?.message || 'cdp_probe_error',
      htmlPath: absHtml,
      frames: [],
      uniqueFrames: [],
      duplicateFrames: [],
      findings: [],
    };
  } finally {
    if (ws && ws.readyState === 1) {
      try {
        await Promise.race([
          sendCdpCommand(ws, 9999, 'Browser.close', {}, 300),
          new Promise((r) => setTimeout(r, 300)),
        ]);
      } catch {}
    }
    try { ws?.close(); } catch {}
    if (proc && proc.exitCode === null && proc.signalCode === null) {
      if (process.platform === 'win32' && proc.pid) {
        try {
          execFileSync('taskkill', ['/PID', String(proc.pid), '/T', '/F'], {
            stdio: 'ignore',
            windowsHide: true,
            timeout: 3000,
          });
        } catch {}
      }
      try { if (proc.exitCode === null && proc.signalCode === null) proc.kill(); } catch {}
      await new Promise((res) => {
        if (proc.exitCode !== null || proc.signalCode !== null) {
          res();
          return;
        }
        const timer = setTimeout(res, 400);
        proc.once('exit', () => {
          clearTimeout(timer);
          res();
        });
      });
      if (process.platform === 'win32' && proc.pid && proc.exitCode === null && proc.signalCode === null) {
        try {
          execFileSync('taskkill', ['/PID', String(proc.pid), '/T', '/F'], {
            stdio: 'ignore',
            windowsHide: true,
            timeout: 2000,
          });
        } catch {}
      }
    }
    if (tmpProfile) {
      try { fs.rmSync(tmpProfile, { recursive: true, force: true, maxRetries: 5, retryDelay: 80 }); } catch {}
    }
  }
}

export const VLM_RUBRIC_CRITERIA = Object.freeze([
  Object.freeze({
    id: 'composition_and_safe_zones',
    maxScore: 4,
    question: 'Are focal UI cards, hero titles, and captions cleanly inside safeZone/captionZone without overlaps or clipped edges?',
  }),
  Object.freeze({
    id: 'contrast_and_legibility',
    maxScore: 4,
    question: 'Is typography crisp and legible across scrims and backgrounds with no washed-out or overlapping labels?',
  }),
  Object.freeze({
    id: 'motion_physics_and_pacing',
    maxScore: 4,
    question: 'Do keyframes show clear temporal progression (no frozen duplicates) with natural anticipation/overshoot and focal zoom?',
  }),
  Object.freeze({
    id: 'world_space_zero_drift',
    maxScore: 4,
    question: 'Do #click-ripple and #cursor-anchor-pin stay aligned (0 px drift) during 3D camera tilts and pull-backs?',
  }),
  Object.freeze({
    id: 'anti_ai_slop_and_craft',
    maxScore: 4,
    question: 'Is the frame free of generic AI-slop gradients, floating .cursor-badge clutter, and blank WebGL canvases?',
  }),
]);

/**
 * Level B: builds a structured VLM QA rubric packet from Level A inspection results
 * for the leading multimodal agent (strictly zero secondary local VLM/LLM daemon).
 */
export function buildVlmRubricPacket(inspectionReport = {}, options = {}) {
  const rep = inspectionReport && typeof inspectionReport === 'object' ? inspectionReport : {};
  const rawUnique = Array.isArray(rep.uniqueFrames) && rep.uniqueFrames.length > 0
    ? rep.uniqueFrames
    : (Array.isArray(rep.frames) ? rep.frames.filter((f) => !f?.isDuplicate) : []);

  const uniqueFrames = rawUnique.map((frame, idx) => ({
    index: idx,
    t: Number(frame.t ?? 0),
    path: String(frame.path || ''),
    diffRatioFromPrev: Number(frame.diffRatioFromPrev ?? 1),
    birchAnchors: Array.isArray(frame.birchAnchors) ? frame.birchAnchors : [],
    findings: Array.isArray(frame.findings) ? frame.findings : [],
  }));

  const allFindings = Array.isArray(rep.findings) ? rep.findings : [];
  const highSeverityCount = allFindings.filter((f) => f?.severity === 'high').length;
  const birchAnchors = [];
  for (const frame of uniqueFrames) {
    for (const anchor of frame.birchAnchors) {
      birchAnchors.push({ t: frame.t, ...anchor });
    }
  }

  const totalFrames = Number(rep.totalFrames ?? (Array.isArray(rep.frames) ? rep.frames.length : uniqueFrames.length));
  const dedupedCount = Number(rep.dedupedCount ?? Math.max(0, totalFrames - uniqueFrames.length));

  const levelASummary = {
    ok: rep.ok !== false && highSeverityCount === 0,
    skipped: Boolean(rep.skipped),
    ...(rep.reason ? { reason: rep.reason } : {}),
    format: rep.format || '16:9',
    width: Number(rep.width || 1920),
    height: Number(rep.height || 1080),
    totalFrames,
    uniqueFrameCount: uniqueFrames.length,
    dedupedCount,
    findingCount: allFindings.length,
    highSeverityCount,
    findings: allFindings,
  };

  const agentPrompt = [
    'Review the unique PNG keyframes via read_file against BIRCH normalized boxes [ymin, xmin, ymax, xmax] (0..1000) and Level A findings.',
    'Score each of the 5 rubric axes from 0 to 4 (ship gate: >= 16/20 and 0 high-severity Level A findings).',
    'If any defect is found, patch the composition HTML/CSS/timeline directly and re-run inspect-video-keyframes.mjs before MP4 encode.',
    options.focus ? `Focus note: ${String(options.focus)}` : '',
  ].filter(Boolean).join(' ');

  return {
    schemaVersion: 'vlm-qa-rubric/v1',
    noLocalVlmDaemon: true,
    rubricRef: 'references/vlm-qa-rubric.md',
    htmlPath: String(rep.htmlPath || ''),
    levelASummary,
    uniqueFrames,
    birchAnchors,
    rubricCriteria: VLM_RUBRIC_CRITERIA,
    agentPrompt,
  };
}

const VLM_AXIS_REMEDIATIONS = Object.freeze({
  composition_and_safe_zones: 'Adjust layoutBox / .ui-shell bounds and font sizes so hero titles and captions fit strictly inside safeZone/captionZone without clipping.',
  contrast_and_legibility: 'Switch to a WCAG AA >= 4.5:1 theme preset (clean-editorial, tactile-light, minimal-dark-studio, bento-product) or darken scrim opacity.',
  motion_physics_and_pacing: 'Eliminate static intervals > 2.2s, add spring/anticipation/overshoot curves, and verify camera focus transitions.',
  world_space_zero_drift: 'Keep #click-ripple and #cursor-anchor-pin inside World-Space #camera and project #cursor via getBoundingClientRect().',
  anti_ai_slop_and_craft: 'Remove acid #00f2fe neon glow, decorative grids, .window-bar chrome, or blank WebGL canvases.',
});

/**
 * Evaluates multimodal VLM rubric axis scores (0..4 each, max 20) against threshold
 * and returns concrete remediation fixes when below threshold before final MP4 export.
 */
export function evaluateVlmQaScorecard(scorecard = {}, { minTotalScore = 16, minAxisScore = 2 } = {}) {
  const raw = scorecard && typeof scorecard === 'object' ? scorecard : {};
  const scores = raw.scores && typeof raw.scores === 'object' ? raw.scores : raw;
  let totalScore = 0;
  const failedAxes = [];
  const remediationFixes = [];

  for (const crit of VLM_RUBRIC_CRITERIA) {
    const val = Math.max(0, Math.min(crit.maxScore, Number(scores[crit.id]) || 0));
    totalScore += val;
    if (val < minAxisScore) {
      failedAxes.push({ id: crit.id, score: val, maxScore: crit.maxScore });
      remediationFixes.push({
        axis: crit.id,
        score: val,
        fix: VLM_AXIS_REMEDIATIONS[crit.id] || crit.question,
      });
    }
  }

  if (totalScore < minTotalScore && remediationFixes.length === 0) {
    remediationFixes.push({
      axis: 'overall',
      score: totalScore,
      fix: 'Overall VLM rubric score is below ship threshold; refine spacing, contrast, and motion cadence before MP4 encode.',
    });
  }

  return {
    ok: totalScore >= minTotalScore && failedAxes.length === 0,
    totalScore,
    maxScore: 20,
    minTotalScore,
    failedAxes,
    remediationFixes,
  };
}

function isMainEntry() {
  if (!process.argv[1]) return false;
  const self = path.resolve(__filename);
  const arg = path.resolve(process.argv[1]);
  return process.platform === 'win32' ? self.toLowerCase() === arg.toLowerCase() : self === arg;
}

if (isMainEntry()) {
  const args = process.argv.slice(2);
  if (args.length === 0 || args.includes('--help') || args.includes('-h')) {
    console.log('Usage: node inspect-video-keyframes.mjs <file.html> [--timestamps 0,0.75,1.5,2.5,3.5] [--out-dir <dir>] [--format 16:9|9:16] [--vlm-rubric] [--json]');
    process.exit(0);
  }

  let target = '';
  let tsRaw = '';
  let outDir = '';
  let format = '';
  const asJson = args.includes('--json');
  const includeRubric = args.includes('--vlm-rubric');

  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a.startsWith('--timestamps=')) tsRaw = a.slice('--timestamps='.length);
    else if (a === '--timestamps' && args[i + 1] && !args[i + 1].startsWith('-')) tsRaw = args[++i];
    else if (a.startsWith('--out-dir=')) outDir = a.slice('--out-dir='.length);
    else if (a === '--out-dir' && args[i + 1] && !args[i + 1].startsWith('-')) outDir = args[++i];
    else if (a.startsWith('--format=')) format = a.slice('--format='.length);
    else if (a === '--format' && args[i + 1] && !args[i + 1].startsWith('-')) format = args[++i];
    else if (!a.startsWith('-') && !target) target = a;
  }

  const timestampsSec = tsRaw
    ? tsRaw.split(',').map((s) => Number(s.trim())).filter((n) => Number.isFinite(n) && n >= 0)
    : undefined;

  const inspection = await inspectVideoKeyframes(target, {
    timestampsSec,
    outDir,
    format,
    savePngs: Boolean(outDir || includeRubric),
  });

  const cleanInspection = {
    ...inspection,
    frames: (inspection.frames || []).map(({ pngBuffer, ...rest }) => rest),
    uniqueFrames: (inspection.uniqueFrames || []).map(({ pngBuffer, ...rest }) => rest),
    duplicateFrames: (inspection.duplicateFrames || []).map(({ pngBuffer, ...rest }) => rest),
  };

  const payload = includeRubric
    ? { inspection: cleanInspection, vlmRubric: buildVlmRubricPacket(cleanInspection) }
    : cleanInspection;

  if (asJson) {
    console.log(JSON.stringify(payload, null, 2));
  } else {
    console.log(
      `🔍 [Keyframe QA] ${cleanInspection.skipped
        ? `skipped (${cleanInspection.reason})`
        : (cleanInspection.error
          ? `error (${cleanInspection.error}), ok=${cleanInspection.ok}`
          : `unique=${cleanInspection.uniqueCount}/${cleanInspection.totalFrames}, findings=${cleanInspection.findings.length}, ok=${cleanInspection.ok}`)}`
    );
    for (const f of cleanInspection.findings) {
      console.log(`  - [${String(f.severity).toUpperCase()} · ${f.ruleId}] t=${f.t ?? 0}s — ${f.message}`);
    }
  }
  if (!cleanInspection.ok) process.exit(1);
}
