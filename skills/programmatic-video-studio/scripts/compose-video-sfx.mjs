#!/usr/bin/env node
/**
 * @file compose-video-sfx.mjs
 * @description Frame-accurate sound design & acoustic critic for HyperFrames / Remotion / Web Games
 *   (combines Clipwing/real-sfx cue extraction + pure-Node 16-bit PCM WAV synthesis + optional `earshot` CLI bridge + FFmpeg -16 LUFS mix).
 */

import { spawnSync } from 'node:child_process';
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const __filename = fileURLToPath(import.meta.url);
const DEFAULT_SAMPLE_RATE = 48000;
const VALID_KINDS = new Set([
  'click', 'pop', 'whoosh', 'riser', 'hit', 'chime', 'success', 'step',
  'sub_drop', 'glitch_snap', 'tension_tick', 'magnetic_snap', 'glass_ping', 'scan_sweep', 'ui_toggle',
]);
const ROUND_ROBIN_SEMITONES = [0, 1.4, -1.2, 2.3, -0.7, 3.0];

function normalizeCueKind(raw = '') {
  const s = String(raw || '').toLowerCase().trim();
  if (VALID_KINDS.has(s)) return s;
  if (/sub_drop|subdrop/.test(s)) return 'sub_drop';
  if (/glitch_snap|glitch/.test(s)) return 'glitch_snap';
  if (/tension_tick/.test(s)) return 'tension_tick';
  if (/magnetic_snap|magnet/.test(s)) return 'magnetic_snap';
  if (/glass_ping|ping/.test(s)) return 'glass_ping';
  if (/scan_sweep|sweep/.test(s)) return 'scan_sweep';
  if (/ui_toggle|toggle|switch/.test(s)) return 'ui_toggle';
  if (/whoosh|swoosh|slide|swipe|transition|pan/.test(s)) return 'whoosh';
  if (/riser|swell|build|ramp|grow/.test(s)) return 'riser';
  if (/hit|impact|slam|boom|punch|thud|drop/.test(s)) return 'hit';
  if (/success|done|complete|win|confirm|badge|unlock/.test(s)) return 'success';
  if (/chime|bell|sparkle|ding|notify/.test(s)) return 'chime';
  if (/pop|bubble|appear|reveal|card|scale/.test(s)) return 'pop';
  if (/step|foot|walk|tap/.test(s)) return 'step';
  return 'click';
}

/**
 * Extracts sorted timeline audio cues from HyperFrames HTML/GSAP or Remotion TSX compositions.
 * @param {string} [sourceText='']
 * @param {string} [filePath='']
 * @returns {{ fps: number, cues: Array<{ timeSec: number, kind: string, label: string, source: string }> }}
 */
export function extractTimelineAudioCues(sourceText = '', filePath = '') {
  const text = typeof sourceText === 'string' ? sourceText : String(sourceText || '');
  const cues = [];
  const fpsMatch = /\bfps\s*[:=]\s*(\d{2,3})\b/i.exec(text);
  const fps = fpsMatch ? Math.max(12, Math.min(120, Number(fpsMatch[1]))) : 30;

  // 1. HyperFrames HTML data-start / data-sfx attributes
  const hfTagRe = /<([a-z0-9-]+)\b([^>]*\bdata-(?:start|sfx)\s*=[^>]*)>/gi;
  let m;
  while ((m = hfTagRe.exec(text)) !== null) {
    const attrs = m[2];
    const startMatch = /\bdata-start\s*=\s*["']?([0-9]+(?:\.[0-9]+)?)["']?/i.exec(attrs);
    const sfxMatch = /\bdata-sfx\s*=\s*["']([^"']{1,60})["']/i.exec(attrs);
    const idMatch = /\b(?:id|data-composition-id|class)\s*=\s*["']([^"']{1,60})["']/i.exec(attrs);
    if (!startMatch && !sfxMatch) continue;
    const timeSec = startMatch ? Number(startMatch[1]) : 0;
    const label = sfxMatch?.[1] || idMatch?.[1] || m[1];
    cues.push({
      timeSec: Number.isFinite(timeSec) ? Number(timeSec.toFixed(3)) : 0,
      kind: normalizeCueKind(sfxMatch?.[1] || label),
      label: String(label).trim(),
      source: 'hyperframes_attr',
    });
  }

  // 2. GSAP timeline calls (.to / .fromTo with explicit numeric position or sequential cursor)
  let gsapCursorSec = 0;
  const gsapRe = /\.(?:fromTo|to|from)\s*\(\s*[^,]{1,80},\s*\{[^}]{1,260}\}\s*(?:,\s*\{[^}]{1,260}\}\s*)?(?:,\s*["']?([0-9]+(?:\.[0-9]+)?)["']?\s*)?\)/g;
  while ((m = gsapRe.exec(text)) !== null) {
    const full = m[0];
    const durMatch = /\bduration\s*:\s*([0-9]+(?:\.[0-9]+)?)/i.exec(full);
    const dur = durMatch ? Number(durMatch[1]) : 0.4;
    const explicitPos = m[1] !== undefined ? Number(m[1]) : gsapCursorSec;
    const timeSec = Number.isFinite(explicitPos) ? explicitPos : gsapCursorSec;
    const hasMotion = /\b(?:x|y|scale|opacity|rotate)\s*:/i.test(full);
    if (hasMotion) {
      const kind = /\b(?:x|y)\s*:/i.test(full) ? 'whoosh' : 'pop';
      cues.push({
        timeSec: Number(timeSec.toFixed(3)),
        kind,
        label: `gsap_${kind}_${cues.length + 1}`,
        source: 'gsap_timeline',
      });
    }
    gsapCursorSec = timeSec + (Number.isFinite(dur) ? dur : 0.4);
  }

  // 3. Remotion <Sequence from={frame} name="...">
  const remotionSeqRe = /<Sequence\b([^>]*)>/gi;
  while ((m = remotionSeqRe.exec(text)) !== null) {
    const attrs = m[1];
    const fromMatch = /\bfrom\s*=\s*\{?\s*(\d+)\s*\}?/i.exec(attrs);
    if (!fromMatch) continue;
    const fromFrame = Number(fromMatch[1]);
    const nameMatch = /\bname\s*=\s*["']([^"']{1,60})["']/i.exec(attrs);
    const label = nameMatch?.[1] || `seq_${fromFrame}`;
    cues.push({
      timeSec: Number((fromFrame / fps).toFixed(3)),
      kind: normalizeCueKind(label),
      label,
      source: 'remotion_sequence',
    });
  }

  // Deduplicate near-identical timestamps (< 40ms apart with same kind) and sort chronologically
  const sorted = cues.sort((a, b) => a.timeSec - b.timeSec);
  const deduped = [];
  for (const cue of sorted) {
    const prev = deduped[deduped.length - 1];
    if (prev && Math.abs(prev.timeSec - cue.timeSec) < 0.04 && prev.kind === cue.kind) {
      continue;
    }
    deduped.push(cue);
  }

  return {
    fps,
    filePath: filePath || '',
    cues: deduped,
  };
}

function createMulberry32(seed = 1) {
  let a = (Number(seed) || 1) >>> 0;
  return function nextRand() {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

function encodeMonoPcm16Wav(samples, sampleRate = DEFAULT_SAMPLE_RATE) {
  const dataBytes = samples.length * 2;
  const buf = Buffer.alloc(44 + dataBytes);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16); // PCM chunk size
  buf.writeUInt16LE(1, 20); // PCM format
  buf.writeUInt16LE(1, 22); // mono
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 2, 28); // byte rate
  buf.writeUInt16LE(2, 32); // block align
  buf.writeUInt16LE(16, 34); // bits per sample
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(dataBytes, 40);

  for (let i = 0; i < samples.length; i++) {
    const clamped = Math.max(-1, Math.min(1, samples[i]));
    const pcm = Math.round(clamped * 32767);
    buf.writeInt16LE(pcm, 44 + i * 2);
  }
  return buf;
}

export function encodeStereoPcm16Wav(leftSamples, rightSamples, sampleRate = DEFAULT_SAMPLE_RATE) {
  const n = Math.min(leftSamples.length, rightSamples.length);
  const dataBytes = n * 4;
  const buf = Buffer.alloc(44 + dataBytes);
  buf.write('RIFF', 0, 'ascii');
  buf.writeUInt32LE(36 + dataBytes, 4);
  buf.write('WAVE', 8, 'ascii');
  buf.write('fmt ', 12, 'ascii');
  buf.writeUInt32LE(16, 16);
  buf.writeUInt16LE(1, 20);
  buf.writeUInt16LE(2, 22);
  buf.writeUInt32LE(sampleRate, 24);
  buf.writeUInt32LE(sampleRate * 4, 28);
  buf.writeUInt16LE(4, 32);
  buf.writeUInt16LE(16, 34);
  buf.write('data', 36, 'ascii');
  buf.writeUInt32LE(dataBytes, 40);

  for (let i = 0; i < n; i++) {
    const l = Math.max(-1, Math.min(1, leftSamples[i]));
    const r = Math.max(-1, Math.min(1, rightSamples[i]));
    buf.writeInt16LE(Math.round(l * 32767), 44 + i * 4);
    buf.writeInt16LE(Math.round(r * 32767), 44 + i * 4 + 2);
  }
  return buf;
}

/**
 * Generates a studio-clean 16-bit 48kHz PCM WAV Buffer (mono by default, optional 3D stereo + round-robin pitch/timbre).
 * Peak normalized to -3 dBFS (amplitude 0.707) with zero clipping.
 */
export function synthesizeProceduralWavBuffer(kind = 'click', options = {}) {
  const {
    durationSec,
    sampleRate = DEFAULT_SAMPLE_RATE,
    seed = 1,
    stereo = false,
    variantIndex = 0,
    pitchSemitones = 0,
    pan = 0,
    haasDelayMs = 0,
  } = options && typeof options === 'object' ? options : {};
  const k = normalizeCueKind(kind);
  const defaultDurs = {
    click: 0.055,
    pop: 0.11,
    whoosh: 0.36,
    riser: 0.75,
    hit: 0.24,
    chime: 0.55,
    success: 0.45,
    step: 0.14,
    sub_drop: 0.42,
    glitch_snap: 0.12,
    tension_tick: 0.08,
    magnetic_snap: 0.16,
    glass_ping: 0.34,
    scan_sweep: 0.45,
    ui_toggle: 0.11,
  };
  const dur = Math.max(0.03, Math.min(4.0, Number(durationSec) || defaultDurs[k] || 0.15));
  const sr = Math.max(8000, Math.min(96000, Number(sampleRate) || DEFAULT_SAMPLE_RATE));
  const n = Math.floor(dur * sr);
  const out = new Float64Array(n);
  const varIdx = Number.isFinite(Number(variantIndex)) ? Math.trunc(Number(variantIndex)) : 0;
  const rrSemis = ROUND_ROBIN_SEMITONES[((varIdx % ROUND_ROBIN_SEMITONES.length) + ROUND_ROBIN_SEMITONES.length) % ROUND_ROBIN_SEMITONES.length];
  const totalSemis = rrSemis + (Number.isFinite(Number(pitchSemitones)) ? Number(pitchSemitones) : 0);
  const pitchMul = Math.pow(2, totalSemis / 12);
  const brightShift = 1 + rrSemis * 0.055;
  const rand = createMulberry32((Number(seed) || 1) + varIdx * 17);

  let phase = 0;
  let phase2 = 0;
  let lpState = 0;

  for (let i = 0; i < n; i++) {
    const t = i / sr;
    const u = i / Math.max(1, n - 1);
    const attack = Math.min(1, t / 0.003);
    let val = 0;

    if (k === 'click') {
      const freq = (1900 * Math.exp(-t * 48) + 420) * pitchMul;
      phase += (2 * Math.PI * freq) / sr;
      phase2 += (2 * Math.PI * 115 * pitchMul) / sr;
      const body = Math.sin(phase2) * Math.exp(-t * 90) * 0.25;
      val = Math.sin(phase) * Math.exp(-t * 68) + (rand() * 2 - 1) * 0.28 * brightShift * Math.exp(-t * 140) + body;
    } else if (k === 'pop') {
      const freq = (260 + 520 * Math.sin(Math.min(1, u * 1.4) * Math.PI)) * pitchMul;
      phase += (2 * Math.PI * freq) / sr;
      val = (Math.sin(phase) * 0.8 + Math.sin(phase * 2) * 0.2) * Math.exp(-t * 28);
    } else if (k === 'whoosh') {
      const white = rand() * 2 - 1;
      const alpha = Math.min(0.45, (0.04 + 0.18 * Math.sin(u * Math.PI)) * brightShift);
      lpState = lpState + alpha * (white - lpState);
      const env = Math.pow(Math.sin(u * Math.PI), 1.4);
      const sweepHz = (90 + 220 * Math.sin(u * Math.PI)) * pitchMul;
      phase += (2 * Math.PI * sweepHz) / sr;
      val = (lpState * 2.1 + Math.sin(phase) * 0.16) * env;
    } else if (k === 'riser') {
      const freq = 130 * Math.pow(6.5, u) * pitchMul;
      phase += (2 * Math.PI * freq) / sr;
      const white = rand() * 2 - 1;
      lpState = lpState + Math.min(0.35, 0.12 * brightShift) * (white - lpState);
      const env = Math.pow(u, 1.35) * (u > 0.94 ? (1 - u) / 0.06 : 1);
      val = (0.65 * Math.sin(phase) + 0.35 * lpState) * env;
    } else if (k === 'hit') {
      const freq = (165 * Math.exp(-t * 22) + 44) * pitchMul;
      phase += (2 * Math.PI * freq) / sr;
      const body = Math.sin(phase) * Math.exp(-t * 11);
      const snap = (rand() * 2 - 1) * 0.45 * brightShift * Math.exp(-t * 75);
      val = body + snap;
    } else if (k === 'chime') {
      const env = Math.exp(-t * 5.8);
      val = (
        0.55 * Math.sin(2 * Math.PI * 523.25 * pitchMul * t) +
        0.30 * Math.sin(2 * Math.PI * 659.25 * pitchMul * t) +
        0.20 * Math.sin(2 * Math.PI * 1046.5 * pitchMul * t)
      ) * env;
    } else if (k === 'success') {
      const split = dur * 0.28;
      if (t < split) {
        const env1 = Math.exp(-t * 12);
        val = (0.7 * Math.sin(2 * Math.PI * 523.25 * pitchMul * t) + 0.25 * Math.sin(2 * Math.PI * 1046.5 * pitchMul * t)) * env1;
      } else {
        const dt = t - split;
        const env2 = Math.exp(-dt * 7.2);
        val = (0.7 * Math.sin(2 * Math.PI * 783.99 * pitchMul * dt) + 0.3 * Math.sin(2 * Math.PI * 1174.66 * pitchMul * dt)) * env2;
      }
    } else if (k === 'sub_drop') {
      const freq = (135 * Math.exp(-t * 9.5) + 38) * Math.pow(2, (totalSemis * 0.35) / 12);
      phase += (2 * Math.PI * freq) / sr;
      const sub = Math.sin(phase) * Math.exp(-t * 4.8);
      const air = (rand() * 2 - 1) * 0.24 * Math.exp(-t * 55);
      val = sub + air;
    } else if (k === 'glitch_snap') {
      const burst = Math.sin(2 * Math.PI * 3400 * pitchMul * t) * Math.exp(-t * 85);
      const bitStep = Math.floor(t * 2200 * pitchMul) % 3 === 0 ? 1 : -1;
      const crackle = (rand() * 2 - 1) * 0.55 * bitStep * Math.exp(-t * 42);
      const thump = Math.sin(2 * Math.PI * 95 * t) * Math.exp(-t * 45) * 0.5;
      val = burst * 0.45 + crackle + thump;
    } else if (k === 'tension_tick') {
      const freq = 1180 * pitchMul;
      phase += (2 * Math.PI * freq) / sr;
      const ping = Math.sin(phase) * Math.exp(-t * 68);
      const rim = (rand() * 2 - 1) * 0.35 * Math.exp(-t * 130);
      val = ping * 0.72 + rim;
    } else if (k === 'magnetic_snap') {
      const freq = (420 + 1350 * Math.exp(-t * 65)) * pitchMul;
      phase += (2 * Math.PI * freq) / sr;
      const lock = Math.sin(phase) * Math.exp(-t * 36);
      const sub = Math.sin(2 * Math.PI * 120 * pitchMul * t) * Math.exp(-t * 28) * 0.55;
      val = lock + sub + (rand() * 2 - 1) * 0.2 * Math.exp(-t * 120);
    } else if (k === 'glass_ping') {
      const env = Math.exp(-t * 8.5);
      val = (
        0.52 * Math.sin(2 * Math.PI * 880 * pitchMul * t) +
        0.34 * Math.sin(2 * Math.PI * 1318.5 * pitchMul * t) +
        0.22 * Math.sin(2 * Math.PI * 2637 * pitchMul * t)
      ) * env;
    } else if (k === 'scan_sweep') {
      const freq = (240 + 1950 * Math.pow(u, 1.5)) * pitchMul;
      phase += (2 * Math.PI * freq) / sr;
      const white = rand() * 2 - 1;
      lpState = lpState + 0.16 * (white - lpState);
      const env = Math.sin(u * Math.PI);
      val = (Math.sin(phase) * 0.55 + lpState * 0.95) * env;
    } else if (k === 'ui_toggle') {
      const split = dur * 0.42;
      if (t < split) {
        val = Math.sin(2 * Math.PI * 640 * pitchMul * t) * Math.exp(-t * 65) * 0.7;
      } else {
        const dt = t - split;
        val = (Math.sin(2 * Math.PI * 960 * pitchMul * dt) * 0.8 + (rand() * 2 - 1) * 0.25) * Math.exp(-dt * 55);
      }
    } else {
      // step
      const white = rand() * 2 - 1;
      lpState = lpState + Math.min(0.42, 0.22 * brightShift) * (white - lpState);
      const thud = Math.sin(2 * Math.PI * 110 * pitchMul * t) * Math.exp(-t * 36);
      val = (lpState * Math.exp(-t * 30) * 0.9) + thud * 0.5;
    }

    // Fade-out tail (5ms) to avoid end-of-buffer pop
    const tail = (n - 1 - i) < sr * 0.005 ? (n - 1 - i) / (sr * 0.005) : 1;
    out[i] = val * attack * tail;
  }

  let peak = 0;
  for (let i = 0; i < n; i++) {
    const a = Math.abs(out[i]);
    if (a > peak) peak = a;
  }
  const targetPeak = 0.707; // -3 dBFS
  if (peak > 1e-6) {
    const gain = targetPeak / peak;
    for (let i = 0; i < n; i++) out[i] *= gain;
  }

  if (!stereo) {
    return encodeMonoPcm16Wav(out, sr);
  }

  const clampedPan = Math.max(-0.85, Math.min(0.85, Number(pan) || 0));
  const effHaasMs = Number(haasDelayMs) > 0 ? Math.min(1.5, Number(haasDelayMs)) : (Math.abs(clampedPan) > 0.02 ? 0.34 : 0.22);
  const haasSamples = Math.max(0, Math.round((effHaasMs / 1000) * sr));
  const panAngle = ((clampedPan + 1) * Math.PI) / 4;
  const gL = Math.cos(panAngle);
  const gR = Math.sin(panAngle);
  const delayLeft = clampedPan > 0 ? haasSamples : 0;
  const delayRight = clampedPan <= 0 ? haasSamples : 0;

  const left = new Float64Array(n);
  const right = new Float64Array(n);
  let stPeak = 0;
  for (let i = 0; i < n; i++) {
    const lSrc = i >= delayLeft ? out[i - delayLeft] : 0;
    const rSrc = i >= delayRight ? out[i - delayRight] : 0;
    const widthAir = (i > 12 ? out[i - 12] - out[i] : 0) * 0.12;
    left[i] = lSrc * gL + widthAir;
    right[i] = rSrc * gR - widthAir;
    const a = Math.max(Math.abs(left[i]), Math.abs(right[i]));
    if (a > stPeak) stPeak = a;
  }
  if (stPeak > 1e-6) {
    const stGain = targetPeak / stPeak;
    for (let i = 0; i < n; i++) {
      left[i] *= stGain;
      right[i] *= stGain;
    }
  }

  return encodeStereoPcm16Wav(left, right, sr);
}

/**
 * Offline acoustic critique for PCM 16-bit WAV files (duration, peak dBFS, RMS/LUFS estimate, clipping, leading silence).
 * @param {Buffer} wavBuffer
 */
export function analyzeWavBufferAcousticMetrics(wavBuffer) {
  if (!Buffer.isBuffer(wavBuffer) || wavBuffer.length < 44) {
    return { ok: false, error: 'invalid_wav_buffer' };
  }
  if (wavBuffer.toString('ascii', 0, 4) !== 'RIFF' || wavBuffer.toString('ascii', 8, 12) !== 'WAVE') {
    return { ok: false, error: 'not_riff_wave' };
  }

  let sampleRate = DEFAULT_SAMPLE_RATE;
  let channels = 1;
  let bitsPerSample = 16;
  let dataOffset = -1;
  let dataLength = 0;

  let pos = 12;
  while (pos + 8 <= wavBuffer.length) {
    const chunkId = wavBuffer.toString('ascii', pos, pos + 4);
    const chunkSize = wavBuffer.readUInt32LE(pos + 4);
    const bodyStart = pos + 8;
    if (chunkId === 'fmt ' && bodyStart + 16 <= wavBuffer.length) {
      channels = wavBuffer.readUInt16LE(bodyStart + 2) || 1;
      sampleRate = wavBuffer.readUInt32LE(bodyStart + 4) || DEFAULT_SAMPLE_RATE;
      bitsPerSample = wavBuffer.readUInt16LE(bodyStart + 14) || 16;
    } else if (chunkId === 'data') {
      dataOffset = bodyStart;
      dataLength = Math.min(chunkSize, wavBuffer.length - bodyStart);
      break;
    }
    pos = bodyStart + chunkSize + (chunkSize % 2);
  }

  if (dataOffset < 0 || dataLength < 2 || bitsPerSample !== 16) {
    return { ok: false, error: 'unsupported_wav_pcm' };
  }

  const totalSamples = Math.floor(dataLength / 2);
  let peakAbs = 0;
  let sumSq = 0;
  let clippingSamples = 0;
  let firstActiveIdx = -1;

  for (let i = 0; i < totalSamples; i++) {
    const s = wavBuffer.readInt16LE(dataOffset + i * 2);
    const norm = s / 32768;
    const absNorm = Math.abs(norm);
    if (absNorm > peakAbs) peakAbs = absNorm;
    if (Math.abs(s) >= 32700) clippingSamples++;
    if (firstActiveIdx < 0 && absNorm >= 0.01) firstActiveIdx = i;
    sumSq += norm * norm;
  }

  const rms = Math.sqrt(sumSq / Math.max(1, totalSamples));
  const peakDb = Number((20 * Math.log10(Math.max(1e-7, peakAbs))).toFixed(2));
  const rmsDb = Number((20 * Math.log10(Math.max(1e-7, rms))).toFixed(2));
  const approxLufs = Number((rmsDb - 0.69).toFixed(2));
  const crestDb = Number((peakDb - rmsDb).toFixed(2));
  const frameRate = sampleRate * channels;
  const durationSec = Number((totalSamples / frameRate).toFixed(3));
  const leadingSilenceMs = firstActiveIdx >= 0 ? Math.round((firstActiveIdx / frameRate) * 1000) : Math.round(durationSec * 1000);

  let stereoCorrelation = 1;
  let stereoWidth = 0;
  if (channels === 2 && totalSamples >= 2) {
    let dot = 0;
    let sumL2 = 0;
    let sumR2 = 0;
    for (let i = 0; i + 1 < totalSamples; i += 2) {
      const l = wavBuffer.readInt16LE(dataOffset + i * 2) / 32768;
      const r = wavBuffer.readInt16LE(dataOffset + (i + 1) * 2) / 32768;
      dot += l * r;
      sumL2 += l * l;
      sumR2 += r * r;
    }
    const denom = Math.sqrt(sumL2 * sumR2);
    if (denom > 1e-9) {
      stereoCorrelation = Number(Math.max(-1, Math.min(1, dot / denom)).toFixed(3));
      stereoWidth = Number(Math.max(0, 1 - Math.max(0, stereoCorrelation)).toFixed(3));
    }
  }

  const issues = [];
  if (clippingSamples > 0 || peakDb > -0.2) issues.push('clipping_detected');
  if (rmsDb < -58) issues.push('too_quiet_or_silent');
  if (leadingSilenceMs > 120) issues.push('excessive_leading_silence');

  return {
    ok: issues.length === 0 && durationSec > 0,
    sampleRate,
    channels,
    durationSec,
    peakDb,
    rmsDb,
    approxLufs,
    crestDb,
    stereoCorrelation,
    stereoWidth,
    clippingSamples,
    leadingSilenceMs,
    issues,
  };
}

/**
 * Audits timeline SFX cues to ensure non-repetitive timbre & variant rotation.
 * @param {Array<{ timeSec?: number, kind?: string, label?: string, variantIndex?: number }>} cues
 */
export function auditSfxCueVariety(cues = []) {
  const list = Array.isArray(cues)
    ? cues
        .filter((c) => c && typeof c === 'object')
        .map((c) => ({
          timeSec: Number(c.timeSec) || 0,
          kind: normalizeCueKind(c.kind || c.label || 'click'),
          variantIndex: Number.isFinite(Number(c.variantIndex)) ? Math.trunc(Number(c.variantIndex)) : 0,
        }))
        .sort((a, b) => a.timeSec - b.timeSec)
    : [];

  const distinctKinds = new Set(list.map((c) => c.kind));
  const duplicateAdjacencies = [];
  for (let i = 1; i < list.length; i++) {
    const prev = list[i - 1];
    const curr = list[i];
    if (curr.timeSec - prev.timeSec <= 0.8 && prev.kind === curr.kind && prev.variantIndex === curr.variantIndex) {
      duplicateAdjacencies.push({
        index: i,
        timeSec: curr.timeSec,
        kind: curr.kind,
        variantIndex: curr.variantIndex,
      });
    }
  }

  const issues = [];
  if (duplicateAdjacencies.length > 0) issues.push('consecutive_identical_cue');
  if (list.length >= 4 && distinctKinds.size < 4) issues.push('insufficient_timbre_variety');

  return {
    ok: issues.length === 0,
    totalCues: list.length,
    distinctKinds: Array.from(distinctKinds),
    duplicateAdjacencies,
    issues,
  };
}

const SAFE_CMD_ARG_RE = /[\r\n\0&|<>^%!"]/;

function findWinBatchOnPath(cmdName) {
  if (process.platform !== 'win32' || !cmdName || /[\\/]/.test(cmdName)) return '';
  for (const dir of String(process.env.PATH || '').split(path.delimiter).filter(Boolean)) {
    for (const ext of ['.cmd', '.bat']) {
      const candidate = path.join(dir, `${cmdName}${ext}`);
      try {
        if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) return candidate;
      } catch {}
    }
  }
  return '';
}

function resolveNodeNpmShim(cmdPath) {
  try {
    const st = fs.statSync(cmdPath);
    if (!st.isFile() || st.size > 16384) return null;
    const txt = fs.readFileSync(cmdPath, 'utf8');
    let relEntry = null;
    for (const line of txt.split(/\r?\n/)) {
      const m =
        line.match(/"(?:%_prog%|node(?:\.exe)?)"([ \t]+[^"\r\n]*?)"(?:%dp0%|%~dp0)[\\/]*([^"\r\n]+)"/i) ||
        line.match(/\bnode(?:\.exe)?([ \t]+[^"\r\n]*?)"(?:%dp0%|%~dp0)[\\/]*([^"\r\n]+)"/i);
      if (!m || !m[2] || !/[ \t]$/.test(m[1])) continue;
      const flags = m[1].trim();
      if (flags && !flags.split(/\s+/).every((tok) => tok.startsWith('--') && tok.length > 2)) continue;
      relEntry = m[2];
      break;
    }
    if (!relEntry) return null;
    const entry = path.resolve(path.dirname(cmdPath), relEntry.replace(/[\\/]+/g, path.sep));
    if (fs.existsSync(entry) && fs.statSync(entry).isFile()) {
      return { bin: process.execPath, prefixArgs: [entry] };
    }
  } catch {}
  return null;
}

/**
 * Resolves a single audio cue either via external `earshot` CLI (if installed) or built-in procedural PCM synthesis.
 */
export function resolveCueAudioAsset(cue = {}, { outDir = process.cwd(), preferEarshot = true, spawnSyncImpl = spawnSync, seed = 1 } = {}) {
  const kind = normalizeCueKind(cue.kind || cue.label || 'click');
  const absOut = path.resolve(outDir);
  fs.mkdirSync(absOut, { recursive: true });
  const safeBase = String(cue.label || kind)
    .toLowerCase()
    .replace(/[^a-z0-9_-]+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 32) || kind;
  const ms = Math.round((Number(cue.timeSec) || 0) * 1000);
  const disambig = crypto
    .createHash('sha1')
    .update(`${String(cue.label || '')}|${kind}|${ms}|${seed}`)
    .digest('hex')
    .slice(0, 6);
  const outWav = path.join(absOut, `${safeBase}-${kind}-${ms}ms-${disambig}.wav`);

  if (cue.file && fs.existsSync(path.resolve(cue.file))) {
    return { ok: true, engine: 'local_file', kind, timeSec: Number(cue.timeSec) || 0, filePath: path.resolve(cue.file) };
  }

  if (preferEarshot && typeof spawnSyncImpl === 'function') {
    try {
      const sanitizedPrompt = String(cue.label || kind)
        .replace(/[^a-zA-Z0-9 _-]+/g, ' ')
        .replace(/[_-]+/g, ' ')
        .replace(/\s+/g, ' ')
        .trim() || kind;
      let runTarget = { bin: 'earshot', prefixArgs: [], verbatimCmd: false };
      let probe = spawnSyncImpl('earshot', ['--version'], { windowsHide: true, timeout: 1500, encoding: 'utf8', shell: false });
      if (process.platform === 'win32' && probe?.error?.code === 'EINVAL') {
        const batchPath = findWinBatchOnPath('earshot');
        if (batchPath) {
          const nodeShim = resolveNodeNpmShim(batchPath);
          if (nodeShim) {
            runTarget = { bin: nodeShim.bin, prefixArgs: nodeShim.prefixArgs, verbatimCmd: false };
            probe = spawnSyncImpl(runTarget.bin, [...runTarget.prefixArgs, '--version'], { windowsHide: true, timeout: 1500, encoding: 'utf8', shell: false });
          } else if (!SAFE_CMD_ARG_RE.test(batchPath) && !SAFE_CMD_ARG_RE.test(sanitizedPrompt) && !SAFE_CMD_ARG_RE.test(outWav)) {
            runTarget = { bin: batchPath, prefixArgs: [], verbatimCmd: true };
            const quotedProbe = `"${batchPath}" --version`;
            probe = spawnSyncImpl(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `"${quotedProbe}"`], {
              windowsHide: true,
              timeout: 1500,
              encoding: 'utf8',
              shell: false,
              windowsVerbatimArguments: true,
            });
          }
        }
      }
      if (probe?.status === 0) {
        let gen;
        if (runTarget.verbatimCmd) {
          if (!SAFE_CMD_ARG_RE.test(runTarget.bin) && !SAFE_CMD_ARG_RE.test(sanitizedPrompt) && !SAFE_CMD_ARG_RE.test(outWav)) {
            const quotedGen = `"${runTarget.bin}" make "${sanitizedPrompt}" -o "${outWav}"`;
            gen = spawnSyncImpl(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `"${quotedGen}"`], {
              windowsHide: true,
              timeout: 15000,
              encoding: 'utf8',
              shell: false,
              windowsVerbatimArguments: true,
            });
          }
        } else {
          gen = spawnSyncImpl(runTarget.bin, [...runTarget.prefixArgs, 'make', sanitizedPrompt, '-o', outWav], {
            windowsHide: true,
            timeout: 15000,
            encoding: 'utf8',
            shell: false,
          });
        }
        if (gen?.status === 0 && fs.existsSync(outWav)) {
          return { ok: true, engine: 'earshot_cli', kind, timeSec: Number(cue.timeSec) || 0, filePath: outWav };
        }
      }
    } catch {}
  }

  const wavBuf = synthesizeProceduralWavBuffer(kind, { seed });
  fs.writeFileSync(outWav, wavBuf);
  const metrics = analyzeWavBufferAcousticMetrics(wavBuf);
  return { ok: true, engine: 'builtin_pcm_synth', kind, timeSec: Number(cue.timeSec) || 0, filePath: outWav, metrics };
}

/**
 * Builds deterministic FFmpeg filtergraph arguments for frame-locked adelay + amix + -16 LUFS loudnorm.
 */
export function buildFfmpegMixArgs(opts = {}) {
  const safe = opts && typeof opts === 'object' && !Array.isArray(opts) ? opts : {};
  const { videoPath = '', cueFiles = [], outputWavPath = 'sfx-track.wav', outputVideoPath = '', targetLufs = -16 } = safe;
  const validCues = Array.isArray(cueFiles) ? cueFiles.filter((c) => c && c.filePath) : [];
  const args = ['-y'];
  if (videoPath) args.push('-i', videoPath);
  for (const c of validCues) {
    args.push('-i', c.filePath);
  }
  const offsetIdx = videoPath ? 1 : 0;
  const filterChains = [];
  const mixLabels = [];
  for (let i = 0; i < validCues.length; i++) {
    const delayMs = Math.max(0, Math.round((Number(validCues[i].timeSec) || 0) * 1000));
    const lbl = `s${i}`;
    filterChains.push(`[${i + offsetIdx}:a]adelay=${delayMs}|${delayMs},aformat=sample_rates=48000:channel_layouts=stereo[${lbl}]`);
    mixLabels.push(`[${lbl}]`);
  }

  if (mixLabels.length > 0) {
    const normLufs = Math.max(-24, Math.min(-10, Number(targetLufs) || -16));
    const isVideoMux = Boolean(videoPath && outputVideoPath);
    const padSuffix = isVideoMux ? ',apad' : '';
    filterChains.push(`${mixLabels.join('')}amix=inputs=${mixLabels.length}:normalize=0,loudnorm=I=${normLufs}:TP=-1.5:LRA=11${padSuffix}[sfxout]`);
    args.push('-filter_complex', filterChains.join(';'));
    if (isVideoMux) {
      args.push('-map', '0:v', '-map', '[sfxout]', '-c:v', 'copy', '-c:a', 'aac', '-shortest', outputVideoPath);
    } else {
      args.push('-map', '[sfxout]', '-ar', '48000', '-c:a', 'pcm_s16le', outputWavPath);
    }
  }
  return { ok: mixLabels.length > 0, args, cueCount: mixLabels.length };
}

const isMain = (() => {
  if (!process.argv[1]) return false;
  const self = path.resolve(__filename);
  const arg = path.resolve(process.argv[1]);
  return process.platform === 'win32' ? self.toLowerCase() === arg.toLowerCase() : self === arg;
})();
if (isMain) {
  const args = process.argv.slice(2);
  if (args.includes('--help') || args.includes('-h')) {
    console.log('Usage: node compose-video-sfx.mjs (--cues <composition> [--out-dir <dir>] [--render <video.mp4>] | --synth <kind> [--out <wav>] | --critique <wav>) [--json]');
    process.exit(0);
  }
  const asJson = args.includes('--json');
  const getArg = (flag) => {
    const eq = args.find((a) => a.startsWith(`${flag}=`));
    if (eq) return eq.slice(flag.length + 1);
    const idx = args.indexOf(flag);
    return idx >= 0 && args[idx + 1] && !args[idx + 1].startsWith('-') ? args[idx + 1] : '';
  };

  const synthKind = getArg('--synth');
  const critiquePath = getArg('--critique');
  const cuesTarget = getArg('--cues');
  const outPath = getArg('--out');
  const outDir = getArg('--out-dir') || path.resolve('sfx-output');
  const renderVideo = getArg('--render');

  let result = { ok: false, error: 'missing_mode' };
  if (synthKind) {
    const wav = synthesizeProceduralWavBuffer(synthKind);
    const dest = path.resolve(outPath || `${normalizeCueKind(synthKind)}.wav`);
    fs.mkdirSync(path.dirname(dest), { recursive: true });
    fs.writeFileSync(dest, wav);
    result = { ok: true, mode: 'synth', kind: normalizeCueKind(synthKind), outPath: dest, metrics: analyzeWavBufferAcousticMetrics(wav) };
  } else if (critiquePath) {
    const absWav = path.resolve(critiquePath);
    let isFile = false;
    try { isFile = fs.existsSync(absWav) && fs.statSync(absWav).isFile(); } catch {}
    if (!isFile) {
      result = { ok: false, mode: 'critique', filePath: absWav, error: 'file_not_found' };
    } else {
      const buf = fs.readFileSync(absWav);
      result = { mode: 'critique', filePath: absWav, ...analyzeWavBufferAcousticMetrics(buf) };
    }
  } else if (cuesTarget) {
    const absSrc = path.resolve(cuesTarget);
    let isFile = false;
    try { isFile = fs.existsSync(absSrc) && fs.statSync(absSrc).isFile(); } catch {}
    if (!isFile) {
      result = { ok: false, mode: 'cues', filePath: absSrc, error: 'file_not_found' };
    } else {
      const srcText = fs.readFileSync(absSrc, 'utf8');
      const parsed = extractTimelineAudioCues(srcText, absSrc);
      const resolvedCues = parsed.cues.map((c, idx) => resolveCueAudioAsset(c, { outDir, seed: idx + 1 }));
      const mixPlan = buildFfmpegMixArgs({
        videoPath: renderVideo ? path.resolve(renderVideo) : '',
        cueFiles: resolvedCues,
        outputWavPath: path.join(path.resolve(outDir), 'sfx-track.wav'),
        outputVideoPath: renderVideo ? path.join(path.resolve(outDir), 'with-sfx.mp4') : '',
      });
      let ffmpegRendered = false;
      let renderError = '';
      if (renderVideo) {
        if (!mixPlan.ok) {
          renderError = 'no_cues_to_render';
        } else {
          try {
            const ff = spawnSync('ffmpeg', mixPlan.args, { windowsHide: true, timeout: 30000, encoding: 'utf8' });
            ffmpegRendered = ff?.status === 0;
            if (!ffmpegRendered) {
              renderError = String(ff?.stderr || ff?.error?.message || 'ffmpeg_failed').trim();
            }
          } catch (err) {
            renderError = String(err?.message || 'ffmpeg_failed').trim();
          }
        }
      }
      const cuesOk = renderVideo ? ffmpegRendered : true;
      result = {
        ok: cuesOk,
        mode: 'cues',
        ...parsed,
        resolvedCues,
        mixPlan,
        ffmpegRendered,
        ...(renderError ? { error: renderError } : {}),
      };
    }
  }

  console.log(asJson ? JSON.stringify(result, null, 2) : `🔊 [VideoSFX] ok=${Boolean(result.ok)} mode=${result.mode || 'none'}${result.error ? ` (${result.error})` : ''}`);
  if (!result.ok) process.exitCode = 1;
}
