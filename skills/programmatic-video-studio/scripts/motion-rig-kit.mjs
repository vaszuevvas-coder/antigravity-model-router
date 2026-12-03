#!/usr/bin/env node
/**
 * @file motion-rig-kit.mjs
 * @description Zero-dependency deterministic motion-rig math & HTML/GSAP scaffold generator
 *   for 16:9 and 9:16 SaaS UI product demos (Nested Camera Rig, spring pop-outs,
 *   Bezier cursor arcs, dual themes, and synchronized 3D SFX cues for compose-video-sfx.mjs).
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  EXTRA_ARCHETYPES,
  buildExtraArchetypeMarkup,
  getExtraArchetypeCss,
  getExtraArchetypeRuntimeJs,
} from './lib/scene-archetypes.mjs';

const __filename = fileURLToPath(import.meta.url);

export const FORMATS = Object.freeze({
  '16:9': Object.freeze({
    id: '16:9',
    alias: 'landscape',
    width: 1920,
    height: 1080,
    safeZone: Object.freeze({ xMin: 80, xMax: 1840, yMin: 72, yMax: 1008 }),
    captionZone: Object.freeze({ xMin: 220, xMax: 1700, yMin: 910, yMax: 1020 }),
    maxRecommendedZoom: 1.85,
  }),
  '9:16': Object.freeze({
    id: '9:16',
    alias: 'portrait',
    width: 1080,
    height: 1920,
    safeZone: Object.freeze({ xMin: 42, xMax: 960, yMin: 150, yMax: 1360 }),
    captionZone: Object.freeze({ xMin: 54, xMax: 930, yMin: 1370, yMax: 1580 }),
    maxRecommendedZoom: 1.65,
  }),
});

export const THEMES = Object.freeze({
  'dark-tech-glass': Object.freeze({
    id: 'dark-tech-glass',
    label: 'Dark Tech Glass',
    bg: '#07111a',
    bgGlow: 'radial-gradient(circle at 22% 18%, rgba(45, 212, 191, 0.20), transparent 52%), radial-gradient(circle at 82% 84%, rgba(245, 158, 11, 0.14), transparent 48%)',
    gridLine: 'rgba(45, 212, 191, 0.08)',
    surface: 'rgba(13, 25, 38, 0.88)',
    surfaceElevated: 'rgba(18, 36, 54, 0.96)',
    border: 'rgba(45, 212, 191, 0.28)',
    text: '#f1f5f9',
    muted: '#94a3b8',
    accent: '#2dd4bf',
    accentAlt: '#f59e0b',
    accentText: '#042f2e',
    scrim: 'rgba(3, 9, 16, 0.62)',
    shadow: '0 32px 90px rgba(0, 0, 0, 0.58)',
    pillBg: 'rgba(8, 18, 30, 0.92)',
    pillText: '#f8fafc',
  }),
  'light-editorial': Object.freeze({
    id: 'light-editorial',
    label: 'Light Editorial SaaS',
    bg: '#f7f5f0',
    bgGlow: 'radial-gradient(circle at 18% 16%, rgba(15, 118, 110, 0.10), transparent 50%), radial-gradient(circle at 86% 80%, rgba(37, 99, 235, 0.09), transparent 46%)',
    gridLine: 'rgba(15, 23, 42, 0.055)',
    surface: 'rgba(255, 255, 255, 0.94)',
    surfaceElevated: '#ffffff',
    border: 'rgba(15, 23, 42, 0.12)',
    text: '#111827',
    muted: '#4b5563',
    accent: '#0f766e',
    accentAlt: '#2563eb',
    accentText: '#ffffff',
    scrim: 'rgba(17, 24, 39, 0.30)',
    shadow: '0 28px 72px rgba(15, 23, 42, 0.14)',
    pillBg: 'rgba(17, 24, 39, 0.92)',
    pillText: '#f9fafb',
  }),
  'tactile-editorial-2026': Object.freeze({
    id: 'tactile-editorial-2026',
    label: 'Tactile Editorial 2026',
    bg: '#121316',
    bgGlow: 'radial-gradient(circle at 20% 20%, rgba(16, 185, 129, 0.16), transparent 52%), radial-gradient(circle at 80% 82%, rgba(217, 119, 6, 0.13), transparent 46%)',
    gridLine: 'rgba(236, 233, 226, 0.06)',
    surface: 'rgba(22, 24, 29, 0.92)',
    surfaceElevated: '#1d2027',
    border: 'rgba(236, 233, 226, 0.16)',
    text: '#ece9e2',
    muted: '#a1a1aa',
    accent: '#10b981',
    accentAlt: '#d97706',
    accentText: '#052e16',
    scrim: 'rgba(10, 11, 14, 0.62)',
    shadow: '0 32px 90px rgba(0, 0, 0, 0.56)',
    pillBg: 'rgba(18, 19, 22, 0.94)',
    pillText: '#ece9e2',
  }),
  'clean-editorial': Object.freeze({
    id: 'clean-editorial',
    label: 'Clean Editorial',
    bg: '#faf8f5',
    bgGlow: 'radial-gradient(circle at 20% 15%, rgba(15, 118, 110, 0.07), transparent 55%)',
    gridLine: 'transparent',
    surface: 'rgba(255, 255, 255, 0.96)',
    surfaceElevated: '#ffffff',
    border: 'rgba(20, 20, 19, 0.12)',
    text: '#141413',
    muted: '#57534e',
    accent: '#0f766e',
    accentAlt: '#b45309',
    accentText: '#ffffff',
    scrim: 'rgba(20, 20, 19, 0.28)',
    shadow: '0 24px 64px rgba(20, 20, 19, 0.10)',
    pillBg: 'rgba(20, 20, 19, 0.92)',
    pillText: '#faf8f5',
    typographyScale: Object.freeze({ heroPx: 62, subPx: 27, bodyPx: 22, captionPx: 30 }),
    radii: Object.freeze({ shellPx: 24, cardPx: 18, pillPx: 999 }),
    spacing: Object.freeze({ padPx: 42, gapPx: 22 }),
  }),
  'tactile-light': Object.freeze({
    id: 'tactile-light',
    label: 'Tactile Light',
    bg: '#f3f4f6',
    bgGlow: 'radial-gradient(circle at 80% 18%, rgba(29, 78, 216, 0.07), transparent 52%)',
    gridLine: 'transparent',
    surface: 'rgba(255, 255, 255, 0.97)',
    surfaceElevated: '#ffffff',
    border: 'rgba(15, 23, 42, 0.11)',
    text: '#0f172a',
    muted: '#475569',
    accent: '#1d4ed8',
    accentAlt: '#047857',
    accentText: '#ffffff',
    scrim: 'rgba(15, 23, 42, 0.26)',
    shadow: '0 22px 58px rgba(15, 23, 42, 0.11)',
    pillBg: 'rgba(15, 23, 42, 0.93)',
    pillText: '#f8fafc',
    typographyScale: Object.freeze({ heroPx: 62, subPx: 27, bodyPx: 22, captionPx: 30 }),
    radii: Object.freeze({ shellPx: 26, cardPx: 18, pillPx: 999 }),
    spacing: Object.freeze({ padPx: 40, gapPx: 22 }),
  }),
  'minimal-dark-studio': Object.freeze({
    id: 'minimal-dark-studio',
    label: 'Minimal Dark Studio',
    bg: '#111214',
    bgGlow: 'radial-gradient(circle at 24% 18%, rgba(16, 185, 129, 0.10), transparent 54%)',
    gridLine: 'transparent',
    surface: 'rgba(24, 26, 31, 0.95)',
    surfaceElevated: '#1f2229',
    border: 'rgba(244, 244, 245, 0.14)',
    text: '#f4f4f5',
    muted: '#a1a1aa',
    accent: '#10b981',
    accentAlt: '#f59e0b',
    accentText: '#052e16',
    scrim: 'rgba(9, 10, 12, 0.60)',
    shadow: '0 28px 80px rgba(0, 0, 0, 0.52)',
    pillBg: 'rgba(24, 26, 31, 0.95)',
    pillText: '#f4f4f5',
    typographyScale: Object.freeze({ heroPx: 64, subPx: 28, bodyPx: 22, captionPx: 30 }),
    radii: Object.freeze({ shellPx: 24, cardPx: 18, pillPx: 999 }),
    spacing: Object.freeze({ padPx: 42, gapPx: 24 }),
  }),
  'bento-product': Object.freeze({
    id: 'bento-product',
    label: 'Bento Product',
    bg: '#141518',
    bgGlow: 'radial-gradient(circle at 78% 20%, rgba(234, 88, 12, 0.11), transparent 50%)',
    gridLine: 'transparent',
    surface: 'rgba(26, 28, 34, 0.95)',
    surfaceElevated: '#22252e',
    border: 'rgba(248, 250, 252, 0.13)',
    text: '#f8fafc',
    muted: '#94a3b8',
    accent: '#ea580c',
    accentAlt: '#0ea5e9',
    accentText: '#ffffff',
    scrim: 'rgba(10, 11, 14, 0.58)',
    shadow: '0 28px 76px rgba(0, 0, 0, 0.50)',
    pillBg: 'rgba(20, 21, 24, 0.95)',
    pillText: '#f8fafc',
    typographyScale: Object.freeze({ heroPx: 62, subPx: 26, bodyPx: 21, captionPx: 30 }),
    radii: Object.freeze({ shellPx: 28, cardPx: 20, pillPx: 999 }),
    spacing: Object.freeze({ padPx: 40, gapPx: 22 }),
  }),
});

export const ARCHETYPES = Object.freeze([
  'ui-spotlight',
  'before-after',
  'feature-tour',
  ...EXTRA_ARCHETYPES,
]);

export const TRANSITION_TYPES = Object.freeze([
  'cut',
  'whip-pan',
  'cross-scale',
  'directional-wipe',
  'depth-zoom',
  'j-cut',
  'l-cut',
  'match-cut',
]);

const MOTION_EVENT_SFX_MAP = Object.freeze({
  scene_impact: { kind: 'sub_drop', gain: 0.78 },
  camera_zoom: { kind: 'whoosh', gain: 0.62 },
  camera_pullback: { kind: 'scan_sweep', gain: 0.56 },
  whip_pan: { kind: 'whoosh', gain: 0.66 },
  pop_out: { kind: 'pop', gain: 0.60 },
  cursor_click: { kind: 'magnetic_snap', gain: 0.64 },
  callout_reveal: { kind: 'glass_ping', gain: 0.52 },
  flip_morph: { kind: 'ui_toggle', gain: 0.60 },
  metric_lock: { kind: 'success', gain: 0.66 },
  card_hover: { kind: 'click', gain: 0.48 },
});

function clamp(val, min, max) {
  return Math.min(max, Math.max(min, val));
}

function round(val, digits = 3) {
  const factor = 10 ** digits;
  return Math.round(val * factor) / factor;
}

export function resolveFormatSpec(raw = '16:9') {
  const key = String(raw || '16:9').trim().toLowerCase();
  if (key === '9:16' || key === 'portrait' || key === 'vertical' || key === 'shorts' || key === 'reels') {
    return FORMATS['9:16'];
  }
  return FORMATS['16:9'];
}

export function resolveThemeSpec(raw = 'minimal-dark-studio') {
  const key = String(raw || 'minimal-dark-studio').trim().toLowerCase();
  if (key === 'clean-editorial' || key === 'clean') {
    return THEMES['clean-editorial'];
  }
  if (key === 'tactile-light') {
    return THEMES['tactile-light'];
  }
  if (key === 'minimal-dark-studio' || key === 'minimal-dark' || key === 'studio') {
    return THEMES['minimal-dark-studio'];
  }
  if (key === 'bento-product' || key === 'bento') {
    return THEMES['bento-product'];
  }
  if (key === 'light-editorial' || key === 'light' || key === 'editorial') {
    return THEMES['light-editorial'];
  }
  if (key === 'tactile-editorial-2026' || key === 'tactile') {
    return THEMES['tactile-editorial-2026'];
  }
  if (key === 'dark-tech-glass') {
    return THEMES['dark-tech-glass'];
  }
  return THEMES['minimal-dark-studio'];
}

function parseHexRgb(hex = '') {
  const clean = String(hex || '').trim().replace(/^#/, '');
  if (/^[0-9a-f]{3}$/i.test(clean)) {
    return [
      parseInt(clean[0] + clean[0], 16),
      parseInt(clean[1] + clean[1], 16),
      parseInt(clean[2] + clean[2], 16),
    ];
  }
  if (/^[0-9a-f]{6}$/i.test(clean)) {
    return [
      parseInt(clean.slice(0, 2), 16),
      parseInt(clean.slice(2, 4), 16),
      parseInt(clean.slice(4, 6), 16),
    ];
  }
  return null;
}

function srgbRelativeLuminance([r, g, b]) {
  const lin = [r, g, b].map((v) => {
    const s = v / 255;
    return s <= 0.03928 ? s / 12.92 : ((s + 0.055) / 1.055) ** 2.4;
  });
  return 0.2126 * lin[0] + 0.7152 * lin[1] + 0.0722 * lin[2];
}

/**
 * Computes WCAG 2.1 contrast ratio between two hex colors (#RGB or #RRGGBB).
 * @param {string} fgHex
 * @param {string} bgHex
 * @returns {number}
 */
export function computeWcagContrastRatio(fgHex, bgHex) {
  const fg = parseHexRgb(fgHex);
  const bg = parseHexRgb(bgHex);
  if (!fg || !bg) return 1;
  const l1 = srgbRelativeLuminance(fg);
  const l2 = srgbRelativeLuminance(bg);
  const hi = Math.max(l1, l2);
  const lo = Math.min(l1, l2);
  return round((hi + 0.05) / (lo + 0.05), 2);
}

function hashSeedInt(seed = 1) {
  if (typeof seed === 'number' && Number.isFinite(seed)) {
    return (Math.trunc(seed) >>> 0) || 1;
  }
  const str = String(seed ?? '1');
  let h = 2166136261;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 16777619);
  }
  return (h >>> 0) || 1;
}

/**
 * Deterministic 32-bit Mulberry32 PRNG replacing Math.random() in frame renders.
 * @param {number|string} [seed=1]
 * @returns {() => number}
 */
export function createSeededRandom(seed = 1) {
  let state = hashSeedInt(seed);
  return () => {
    state = (state + 0x6d2b79f5) | 0;
    let t = Math.imul(state ^ (state >>> 15), 1 | state);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Stateless pure frame/index seeded PRNG safe for arbitrary frame-seek order.
 * @param {number|string} [seed=1]
 * @param {number} [frameOrIndex=0]
 * @returns {number}
 */
export function seededRandomAt(seed = 1, frameOrIndex = 0) {
  const s = hashSeedInt(seed);
  const idx = Math.trunc(Number(frameOrIndex) || 0) >>> 0;
  let z = (s ^ Math.imul(idx + 1, 0x9e3779b1)) >>> 0;
  z = Math.imul(z ^ (z >>> 16), 0x85ebca6b) >>> 0;
  z = Math.imul(z ^ (z >>> 13), 0xc2b2ae35) >>> 0;
  return ((z ^ (z >>> 16)) >>> 0) / 4294967296;
}

export function resolveArchetype(raw = 'ui-spotlight') {
  const key = String(raw || 'ui-spotlight').trim().toLowerCase();
  if (ARCHETYPES.includes(key)) return key;
  return 'ui-spotlight';
}

/**
 * Deterministic analytical damped spring evaluator (0 -> 1 with optional overshoot).
 * @param {number} tSec Elapsed time in seconds since spring start.
 * @param {{ stiffness?: number, damping?: number, mass?: number }} [config]
 * @returns {number}
 */
export function evaluateSpring(tSec, { stiffness = 220, damping = 16, mass = 1 } = {}) {
  const t = Number(tSec);
  if (!Number.isFinite(t) || t <= 0) return 0;
  if (t >= 8) return 1;

  const k = Math.max(1, Number(stiffness) || 220);
  const c = Math.max(0.5, Number(damping) || 16);
  const m = Math.max(0.05, Number(mass) || 1);

  const w0 = Math.sqrt(k / m);
  const zeta = c / (2 * Math.sqrt(k * m));

  if (zeta < 1 - 1e-6) {
    const wd = w0 * Math.sqrt(1 - zeta * zeta);
    const env = Math.exp(-zeta * w0 * t);
    return 1 - env * (Math.cos(wd * t) + ((zeta * w0) / wd) * Math.sin(wd * t));
  }
  if (Math.abs(zeta - 1) <= 1e-6) {
    const env = Math.exp(-w0 * t);
    return 1 - env * (1 + w0 * t);
  }
  const s = Math.sqrt(zeta * zeta - 1);
  const r1 = -w0 * (zeta - s);
  const r2 = -w0 * (zeta + s);
  const c1 = r2 / (r2 - r1);
  const c2 = -r1 / (r2 - r1);
  return 1 - (c1 * Math.exp(r1 * t) + c2 * Math.exp(r2 * t));
}

/**
 * Deterministic Disney-style anticipation + overshoot curve (0 -> dip -> >1 -> 1).
 * @param {number} tSec Elapsed time in seconds.
 * @param {number} [durationSec=0.55] Total move duration in seconds.
 * @param {{ anticipationPct?: number, anticipationDip?: number, overshoot?: number }} [config]
 * @returns {number}
 */
export function evaluateAnticipationOvershoot(
  tSec,
  durationSec = 0.55,
  { anticipationPct = 0.16, anticipationDip = -0.08, overshoot = 0.06 } = {}
) {
  const dur = Math.max(0.05, Number(durationSec) || 0.55);
  const t = Number(tSec);
  if (!Number.isFinite(t) || t <= 0) return 0;
  if (t >= dur) return 1;

  const p = clamp(t / dur, 0, 1);
  const ant = clamp(Number(anticipationPct) || 0.16, 0.05, 0.35);
  const dip = Number.isFinite(Number(anticipationDip)) ? Number(anticipationDip) : -0.08;
  const over = Math.max(0, Number(overshoot) || 0.06);

  if (p < ant) {
    return round(Math.sin((p / ant) * Math.PI) * dip, 4);
  }
  const u = (p - ant) / (1 - ant);
  const riseEnd = 0.78;
  if (u <= riseEnd) {
    const k = u / riseEnd;
    const eased = 1 - (1 - k) ** 3;
    return round(eased * (1 + over), 4);
  }
  const settleK = (u - riseEnd) / (1 - riseEnd);
  const settleEase = settleK * settleK * (3 - 2 * settleK);
  return round((1 + over) - over * settleEase, 4);
}

/**
 * Standalone deterministic anticipation curve (0 -> negative wind-up dip -> 1).
 * @param {number} tSec
 * @param {number} [durationSec=0.5]
 * @param {{ anticipationPct?: number, dip?: number }} [config]
 * @returns {number}
 */
export function evaluateAnticipation(tSec, durationSec = 0.5, { anticipationPct = 0.18, dip = -0.09 } = {}) {
  const dur = Math.max(0.05, Number(durationSec) || 0.5);
  const t = Number(tSec);
  if (!Number.isFinite(t) || t <= 0) return 0;
  if (t >= dur) return 1;
  const p = clamp(t / dur, 0, 1);
  const ant = clamp(Number(anticipationPct) || 0.18, 0.05, 0.4);
  const d = Number.isFinite(Number(dip)) ? Number(dip) : -0.09;
  if (p < ant) {
    return round(Math.sin((p / ant) * Math.PI) * d, 4);
  }
  const u = (p - ant) / (1 - ant);
  return round(1 - (1 - u) ** 3, 4);
}

/**
 * Standalone deterministic overshoot curve (0 -> >1 peak -> settle to 1).
 * @param {number} tSec
 * @param {number} [durationSec=0.5]
 * @param {{ overshoot?: number, peakPct?: number }} [config]
 * @returns {number}
 */
export function evaluateOvershoot(tSec, durationSec = 0.5, { overshoot = 0.07, peakPct = 0.76 } = {}) {
  const dur = Math.max(0.05, Number(durationSec) || 0.5);
  const t = Number(tSec);
  if (!Number.isFinite(t) || t <= 0) return 0;
  if (t >= dur) return 1;
  const p = clamp(t / dur, 0, 1);
  const peak = clamp(Number(peakPct) || 0.76, 0.4, 0.92);
  const over = Math.max(0, Number(overshoot) || 0.07);
  if (p <= peak) {
    const k = p / peak;
    return round((1 - (1 - k) ** 3) * (1 + over), 4);
  }
  const s = (p - peak) / (1 - peak);
  const smooth = s * s * (3 - 2 * s);
  return round((1 + over) - over * smooth, 4);
}

/**
 * Area-preserving squash & stretch scales from normalized velocity [0..1].
 * @param {number} [velocityNorm=0]
 * @param {{ maxDeform?: number }} [config]
 * @returns {{ scaleX: number, scaleY: number }}
 */
export function evaluateSquashStretch(velocityNorm = 0, { maxDeform = 0.14 } = {}) {
  const v = clamp(Math.abs(Number(velocityNorm) || 0), 0, 1);
  const maxD = clamp(Number(maxDeform) || 0.14, 0, 0.45);
  const stretch = 1 + v * maxD;
  const squash = 1 / stretch;
  return { scaleX: round(stretch, 4), scaleY: round(squash, 4) };
}

/**
 * Deterministic staggered cubic-out wave progress in [0, 1] for element index.
 * @param {number} [index=0]
 * @param {number} [tSec=0]
 * @param {{ stepSec?: number, durationSec?: number }} [config]
 * @returns {number}
 */
export function evaluateStaggerWave(index = 0, tSec = 0, { stepSec = 0.06, durationSec = 0.45 } = {}) {
  const idx = Math.max(0, Math.floor(Number(index) || 0));
  const step = Math.max(0, Number(stepSec) || 0.06);
  const dur = Math.max(0.05, Number(durationSec) || 0.45);
  const localT = (Number(tSec) || 0) - idx * step;
  if (!Number.isFinite(localT) || localT <= 0) return 0;
  if (localT >= dur) return 1;
  const p = clamp(localT / dur, 0, 1);
  return round(1 - (1 - p) ** 3, 4);
}

/**
 * Computes optical velocity-coupled directional blur in pixels between consecutive frames.
 * @param {number} [prevVal=0]
 * @param {number} [nextVal=0]
 * @param {number} [dtSec=1/60]
 * @param {{ pxPerSecThreshold?: number, maxBlurPx?: number, scale?: number }} [config]
 * @returns {number}
 */
export function computeVelocityBlurPx(
  prevVal = 0,
  nextVal = 0,
  dtSec = 1 / 60,
  { pxPerSecThreshold = 600, maxBlurPx = 12, scale = 0.004 } = {}
) {
  const dt = Math.max(1e-4, Number(dtSec) || 1 / 60);
  const speed = Math.abs((Number(nextVal) || 0) - (Number(prevVal) || 0)) / dt;
  const threshold = Math.max(0, Number(pxPerSecThreshold) || 600);
  if (speed <= threshold) return 0;
  const cap = Math.max(0, Number(maxBlurPx) || 12);
  const factor = Math.max(0, Number(scale) || 0.004);
  return round(clamp((speed - threshold) * factor, 0, cap), 2);
}

/**
 * Computes Nested Camera Rig transform (`transform-origin: 0 0`) aligning a stage focal point
 * onto a viewport anchor, plus the projected unscaled HUD coordinate.
 */
export function computeCameraTransform({
  stageWidth = 1920,
  stageHeight = 1080,
  targetX,
  targetY,
  zoom = 1,
  rotateX = 0,
  rotateY = 0,
  anchorX,
  anchorY,
  clampToBounds = true,
  perspectivePx = 1400,
} = {}) {
  const sw = Math.max(1, Number(stageWidth) || 1920);
  const sh = Math.max(1, Number(stageHeight) || 1080);
  const txTarget = targetX !== undefined && targetX !== null && targetX !== '' && Number.isFinite(Number(targetX)) ? Number(targetX) : sw / 2;
  const tyTarget = targetY !== undefined && targetY !== null && targetY !== '' && Number.isFinite(Number(targetY)) ? Number(targetY) : sh / 2;
  const ax = anchorX !== undefined && anchorX !== null && anchorX !== '' && Number.isFinite(Number(anchorX)) ? Number(anchorX) : sw / 2;
  const ay = anchorY !== undefined && anchorY !== null && anchorY !== '' && Number.isFinite(Number(anchorY)) ? Number(anchorY) : sh / 2;
  const scale = clamp(Number(zoom) || 1, 0.25, 4.0);
  const rx = clamp(Number(rotateX) || 0, -45, 45);
  const ry = clamp(Number(rotateY) || 0, -45, 45);

  let tx = ax - txTarget * scale;
  let ty = ay - tyTarget * scale;

  if (clampToBounds && scale >= 1) {
    tx = clamp(tx, sw * (1 - scale), 0);
    ty = clamp(ty, sh * (1 - scale), 0);
  }

  const rTx = round(tx, 2);
  const rTy = round(ty, 2);
  const rScale = round(scale, 4);
  const rRx = round(rx, 2);
  const rRy = round(ry, 2);
  const persp = Math.max(200, Number(perspectivePx) || 1400);

  const tiltPart = rRx !== 0 || rRy !== 0 ? ` perspective(${persp}px) rotateX(${rRx}deg) rotateY(${rRy}deg)` : '';
  const cssTransform = `translate3d(${rTx}px, ${rTy}px, 0) scale(${rScale})${tiltPart}`;

  return {
    tx: rTx,
    ty: rTy,
    scale: rScale,
    rotateX: rRx,
    rotateY: rRy,
    origin: '0 0',
    cssTransform,
    hudTarget: {
      x: round(txTarget * scale + tx, 2),
      y: round(tyTarget * scale + ty, 2),
    },
  };
}

/**
 * Samples a quadratic Bezier cursor arc between `from` and `to` at normalized progress `t` in [0, 1].
 */
export function sampleQuadraticBezierCursor(from = { x: 0, y: 0 }, to = { x: 100, y: 100 }, t = 0, { arcHeight = -80 } = {}) {
  const u = clamp(Number(t) || 0, 0, 1);
  const x0 = Number(from?.x) || 0;
  const y0 = Number(from?.y) || 0;
  const x2 = Number(to?.x) || 0;
  const y2 = Number(to?.y) || 0;

  const cx = (x0 + x2) / 2;
  const cy = (y0 + y2) / 2 + (Number(arcHeight) || 0);

  const inv = 1 - u;
  const x = inv * inv * x0 + 2 * inv * u * cx + u * u * x2;
  const y = inv * inv * y0 + 2 * inv * u * cy + u * u * y2;

  const dx = 2 * inv * (cx - x0) + 2 * u * (x2 - cx);
  const dy = 2 * inv * (cy - y0) + 2 * u * (y2 - cy);
  const angleDeg = dx === 0 && dy === 0 ? 0 : (Math.atan2(dy, dx) * 180) / Math.PI;

  return {
    x: round(x, 2),
    y: round(y, 2),
    angleDeg: round(angleDeg, 2),
  };
}

/**
 * Deterministic subtle camera micro-drift & parallax offset so frames never freeze statically between beats.
 */
export function evaluateCameraDrift(
  t = 0,
  { amplitudeX = 8, amplitudeY = 5, zoomBreath = 0.012, freq = 0.75, phase = 0 } = {}
) {
  const sec = Math.max(0, Number(t) || 0);
  const w = Math.max(0.05, Number(freq) || 0.75) * Math.PI * 2;
  const p = Number(phase) || 0;
  const dx = Math.sin(sec * w * 0.55 + p) * (Number(amplitudeX) || 0);
  const dy = Math.cos(sec * w * 0.42 + p * 0.7) * (Number(amplitudeY) || 0);
  const dz = Math.sin(sec * w * 0.35 + p) * (Number(zoomBreath) || 0);
  return {
    dx: round(dx, 2),
    dy: round(dy, 2),
    dz: round(dz, 4),
    parallaxBgX: round(-dx * 0.45, 2),
    parallaxBgY: round(-dy * 0.45, 2),
  };
}

/**
 * Computes deterministic inter-beat transition geometry (cross-scale, directional-wipe, depth-zoom, whip-pan).
 */
export function evaluateBeatTransition(progress = 1, type = 'cross-scale', { direction = 'left' } = {}) {
  const p = clamp(Number(progress) || 0, 0, 1);
  const ease = 1 - Math.pow(1 - p, 3);
  const kind = String(type || 'cross-scale').toLowerCase();

  if (kind === 'cut') {
    const vis = p > 0 ? 1 : 0;
    return { opacity: vis, scale: 1, translateX: 0, translateY: 0, clipPath: 'none', cssTransform: 'none' };
  }
  if (kind === 'whip-pan') {
    const sign = direction === 'right' ? -1 : 1;
    const tx = round((1 - ease) * 180 * sign, 2);
    return {
      opacity: round(ease, 3),
      scale: 1,
      translateX: tx,
      translateY: 0,
      clipPath: 'none',
      cssTransform: `translate3d(${tx}px, 0, 0)`,
    };
  }
  if (kind === 'directional-wipe') {
    const pct = round((1 - ease) * 100, 2);
    const clipPath = direction === 'right'
      ? `inset(0 0 0 ${pct}%)`
      : direction === 'up'
        ? `inset(${pct}% 0 0 0)`
        : `inset(0 ${pct}% 0 0)`;
    return {
      opacity: 1,
      scale: 1,
      translateX: 0,
      translateY: 0,
      clipPath,
      cssTransform: 'translate3d(0, 0, 0)',
    };
  }
  if (kind === 'depth-zoom') {
    const sc = round(0.88 + 0.12 * ease, 4);
    const ty = round((1 - ease) * 26, 2);
    return {
      opacity: round(ease, 3),
      scale: sc,
      translateX: 0,
      translateY: ty,
      clipPath: 'none',
      cssTransform: `translate3d(0, ${ty}px, 0) scale(${sc})`,
    };
  }
  // cross-scale (default)
  const sc = round(0.95 + 0.05 * ease, 4);
  return {
    opacity: round(ease, 3),
    scale: sc,
    translateX: 0,
    translateY: 0,
    clipPath: 'none',
    cssTransform: `scale(${sc})`,
  };
}

/**
 * Computes camera target & zoom from a focusRect ({ x, y, w, h }, normalized 0..1 or pixels).
 */
export function computeFocusRectTransform(
  focusRect = null,
  stageWidth = 1920,
  stageHeight = 1080,
  { paddingRatio = 0.14, maxZoom = 2.4 } = {}
) {
  const sw = Math.max(1, Number(stageWidth) || 1920);
  const sh = Math.max(1, Number(stageHeight) || 1080);
  if (!focusRect || typeof focusRect !== 'object') {
    return computeCameraTransform({ stageWidth: sw, stageHeight: sh, zoom: 1 });
  }
  const rawX = Number(focusRect.x) || 0;
  const rawY = Number(focusRect.y) || 0;
  const rawW = Number(focusRect.w) || 0;
  const rawH = Number(focusRect.h) || 0;
  const isNorm = rawX >= 0 && rawX <= 1 && rawY >= 0 && rawY <= 1 && rawW > 0 && rawW <= 1 && rawH > 0 && rawH <= 1;
  const x = isNorm ? rawX * sw : rawX;
  const y = isNorm ? rawY * sh : rawY;
  const w = Math.max(24, isNorm ? rawW * sw : rawW || sw * 0.45);
  const h = Math.max(24, isNorm ? rawH * sh : rawH || sh * 0.45);
  const pad = clamp(Number(paddingRatio) || 0.14, 0, 0.4);
  const fitZoom = Math.min((sw * (1 - pad * 2)) / w, (sh * (1 - pad * 2)) / h);
  const zoom = clamp(fitZoom, 1.0, Math.max(1.0, Number(maxZoom) || 2.4));
  return {
    ...computeCameraTransform({
      stageWidth: sw,
      stageHeight: sh,
      targetX: x + w / 2,
      targetY: y + h / 2,
      zoom,
    }),
    targetX: round(x + w / 2, 2),
    targetY: round(y + h / 2, 2),
    zoom: round(zoom, 4),
  };
}

/**
 * Converts choreography motion events into stereo 3D SFX cues compatible with compose-video-sfx.mjs
 * and guaranteed to vary round-robin variantIndex across repeated kinds.
 */
export function buildSyncedMotionSfxCues(events = [], { stageWidth = 1920 } = {}) {
  const sw = Math.max(1, Number(stageWidth) || 1920);
  const normalized = (Array.isArray(events) ? events : [])
    .filter((ev) => ev && typeof ev === 'object')
    .map((ev, idx) => {
      const type = String(ev.type || 'cursor_click').trim().toLowerCase();
      const mapped = Object.hasOwn(MOTION_EVENT_SFX_MAP, type) ? MOTION_EVENT_SFX_MAP[type] : { kind: 'click', gain: 0.52 };
      const kind = String(ev.kind || mapped.kind || 'click');
      const timeSec = Math.max(0, Number(ev.timeSec) || 0);
      const hasX = ev.x !== undefined && ev.x !== null && ev.x !== '' && Number.isFinite(Number(ev.x));
      const x = hasX ? Number(ev.x) : sw / 2;
      const pan = round(clamp(((x / sw) * 2 - 1) * 0.35, -0.35, 0.35), 3);
      const rawGain = ev.gain !== undefined && ev.gain !== null && ev.gain !== '' ? Number(ev.gain) : Number(mapped.gain);
      const safeGain = Number.isFinite(rawGain) && rawGain > 0 ? rawGain : 0.52;
      return {
        timeSec: round(timeSec, 3),
        kind,
        gain: round(clamp(safeGain, 0.1, 1.0), 3),
        pan,
        stereo: true,
        label: String(ev.label || `${type}_${idx + 1}`).slice(0, 60),
      };
    })
    .sort((a, b) => a.timeSec - b.timeSec);

  const kindCounters = new Map();
  const deduped = [];
  for (const cue of normalized) {
    const prev = deduped[deduped.length - 1];
    if (prev && Math.abs(prev.timeSec - cue.timeSec) < 0.04 && prev.kind === cue.kind) {
      continue;
    }
    const count = kindCounters.get(cue.kind) || 0;
    const variantIndex = count % 6;
    kindCounters.set(cue.kind, count + 1);
    deduped.push({ ...cue, variantIndex });
  }
  return deduped;
}

/**
 * Returns default choreography motion events for a given archetype and format.
 */
export function getArchetypePresetEvents(archetype = 'ui-spotlight', format = '16:9') {
  const fmt = resolveFormatSpec(format);
  const arch = resolveArchetype(archetype);
  const w = fmt.width;

  if (arch === 'before-after') {
    return [
      { timeSec: 0.05, type: 'scene_impact', x: w * 0.5, label: 'before_stage_in' },
      { timeSec: 1.05, type: 'camera_zoom', x: w * 0.35, label: 'inspect_legacy_cost' },
      { timeSec: 2.25, type: 'flip_morph', x: w * 0.5, label: 'wipe_to_optimized' },
      { timeSec: 3.15, type: 'pop_out', x: w * 0.68, label: 'savings_badge_pop' },
      { timeSec: 3.85, type: 'metric_lock', x: w * 0.68, label: 'odometer_locked' },
      { timeSec: 4.80, type: 'camera_pullback', x: w * 0.5, label: 'full_compare_reveal' },
    ];
  }

  if (arch === 'feature-tour') {
    return [
      { timeSec: 0.05, type: 'scene_impact', x: w * 0.5, label: 'tour_intro_hit' },
      { timeSec: 0.85, type: 'pop_out', x: w * 0.25, label: 'card_1_pop' },
      { timeSec: 1.75, type: 'whip_pan', x: w * 0.5, label: 'pan_to_card_2' },
      { timeSec: 2.35, type: 'cursor_click', x: w * 0.5, label: 'card_2_click' },
      { timeSec: 3.20, type: 'whip_pan', x: w * 0.75, label: 'pan_to_card_3' },
      { timeSec: 3.85, type: 'callout_reveal', x: w * 0.75, label: 'card_3_callout' },
      { timeSec: 4.75, type: 'camera_pullback', x: w * 0.5, label: 'tour_overview_out' },
    ];
  }

  if (arch === 'apple-bento-morph') {
    return [
      { timeSec: 0.05, type: 'scene_impact', x: w * 0.5, label: 'bento_stage_in' },
      { timeSec: 0.55, type: 'pop_out', x: w * 0.32, label: 'bento_hero_pop' },
      { timeSec: 1.45, type: 'camera_zoom', x: w * 0.68, label: 'bento_focus_zoom' },
      { timeSec: 2.35, type: 'cursor_click', x: w * 0.68, label: 'bento_action_click' },
      { timeSec: 3.30, type: 'metric_lock', x: w * 0.32, label: 'bento_fps_lock' },
      { timeSec: 4.55, type: 'camera_pullback', x: w * 0.5, label: 'bento_pullback' },
    ];
  }

  if (arch === 'editorial-doc-map') {
    return [
      { timeSec: 0.05, type: 'scene_impact', x: w * 0.5, label: 'doc_map_open' },
      { timeSec: 0.85, type: 'whip_pan', x: w * 0.30, label: 'parallax_route_start' },
      { timeSec: 1.85, type: 'camera_zoom', x: w * 0.55, label: 'map_mid_zoom' },
      { timeSec: 2.40, type: 'pop_out', x: w * 0.74, label: 'doc_pin_reveal' },
      { timeSec: 3.40, type: 'callout_reveal', x: w * 0.74, label: 'delta_callout' },
      { timeSec: 4.65, type: 'camera_pullback', x: w * 0.5, label: 'doc_map_pullback' },
    ];
  }

  if (arch === 'webgl-shader-stage') {
    return [
      { timeSec: 0.05, type: 'scene_impact', x: w * 0.5, label: 'shader_impact' },
      { timeSec: 0.90, type: 'pop_out', x: w * 0.35, label: 'shader_title_pop' },
      { timeSec: 1.75, type: 'camera_zoom', x: w * 0.55, label: 'shader_depth_push' },
      { timeSec: 2.75, type: 'callout_reveal', x: w * 0.65, label: 'shader_uniform_callout' },
      { timeSec: 3.70, type: 'metric_lock', x: w * 0.45, label: 'shader_lock' },
      { timeSec: 4.70, type: 'camera_pullback', x: w * 0.5, label: 'shader_pullback' },
    ];
  }

  if (arch === 'hybrid-broll-overlay') {
    return [
      { timeSec: 0.05, type: 'scene_impact', x: w * 0.5, label: 'broll_cut_in' },
      { timeSec: 0.65, type: 'pop_out', x: w * 0.35, label: 'hud_overlay_reveal' },
      { timeSec: 1.55, type: 'camera_zoom', x: w * 0.60, label: 'broll_hud_push' },
      { timeSec: 2.65, type: 'callout_reveal', x: w * 0.65, label: 'alpha_matte_callout' },
      { timeSec: 3.60, type: 'metric_lock', x: w * 0.45, label: 'broll_sync_lock' },
      { timeSec: 4.70, type: 'camera_pullback', x: w * 0.5, label: 'broll_pullback' },
    ];
  }

  if (arch === 'data-chart-morph') {
    return [
      { timeSec: 0.05, type: 'scene_impact', x: w * 0.5, label: 'chart_stage_in' },
      { timeSec: 0.55, type: 'pop_out', x: w * 0.28, label: 'chart_bar_1_pop' },
      { timeSec: 1.15, type: 'card_hover', x: w * 0.52, label: 'chart_trend_sweep' },
      { timeSec: 1.95, type: 'camera_zoom', x: w * 0.72, label: 'chart_peak_zoom' },
      { timeSec: 3.15, type: 'metric_lock', x: w * 0.75, label: 'chart_kpi_lock' },
      { timeSec: 4.65, type: 'camera_pullback', x: w * 0.5, label: 'chart_pullback' },
    ];
  }

  if (arch === 'ui-popup-stack') {
    return [
      { timeSec: 0.05, type: 'scene_impact', x: w * 0.5, label: 'popup_stage_in' },
      { timeSec: 0.50, type: 'pop_out', x: w * 0.36, label: 'popup_card_1_in' },
      { timeSec: 1.25, type: 'callout_reveal', x: w * 0.45, label: 'popup_beam_trace' },
      { timeSec: 2.15, type: 'flip_morph', x: w * 0.58, label: 'popup_card_2_morph' },
      { timeSec: 3.30, type: 'metric_lock', x: w * 0.68, label: 'popup_outcome_lock' },
      { timeSec: 4.65, type: 'camera_pullback', x: w * 0.5, label: 'popup_pullback' },
    ];
  }

  if (arch === 'editorial-callout-board') {
    return [
      { timeSec: 0.05, type: 'scene_impact', x: w * 0.5, label: 'callout_board_in' },
      { timeSec: 0.60, type: 'callout_reveal', x: w * 0.42, label: 'rough_highlight_sweep' },
      { timeSec: 1.50, type: 'camera_zoom', x: w * 0.66, label: 'rough_circle_zoom' },
      { timeSec: 2.35, type: 'pop_out', x: w * 0.66, label: 'rough_underline_draw' },
      { timeSec: 3.45, type: 'metric_lock', x: w * 0.66, label: 'callout_metric_lock' },
      { timeSec: 4.65, type: 'camera_pullback', x: w * 0.5, label: 'callout_pullback' },
    ];
  }

  if (arch === 'live-ui-capture') {
    return [
      { timeSec: 0.05, type: 'scene_impact', x: w * 0.5, label: 'live_capture_in' },
      { timeSec: 0.70, type: 'camera_zoom', x: w * 0.45, label: 'focus_rect_zoom' },
      { timeSec: 1.65, type: 'callout_reveal', x: w * 0.55, label: 'reticle_lock' },
      { timeSec: 2.45, type: 'cursor_click', x: w * 0.58, label: 'live_action_click' },
      { timeSec: 3.55, type: 'metric_lock', x: w * 0.5, label: 'live_state_confirm' },
      { timeSec: 4.65, type: 'camera_pullback', x: w * 0.5, label: 'live_pullback' },
    ];
  }

  if (arch === 'frameless-kinetic') {
    return [
      { timeSec: 0.05, type: 'scene_impact', x: w * 0.5, label: 'kinetic_impact' },
      { timeSec: 0.65, type: 'pop_out', x: w * 0.32, label: 'kinetic_metric_1' },
      { timeSec: 1.45, type: 'whip_pan', x: w * 0.55, label: 'kinetic_shift' },
      { timeSec: 2.35, type: 'callout_reveal', x: w * 0.68, label: 'kinetic_metric_2' },
      { timeSec: 3.45, type: 'metric_lock', x: w * 0.5, label: 'kinetic_lock' },
      { timeSec: 4.60, type: 'camera_pullback', x: w * 0.5, label: 'kinetic_out' },
    ];
  }

  // Default: ui-spotlight
  return [
    { timeSec: 0.05, type: 'scene_impact', x: w * 0.5, label: 'hero_3d_enter' },
    { timeSec: 0.95, type: 'camera_zoom', x: w * 0.62, label: 'push_in_cta' },
    { timeSec: 1.55, type: 'pop_out', x: w * 0.62, label: 'button_pop_out' },
    { timeSec: 2.35, type: 'cursor_click', x: w * 0.62, label: 'cta_click_ripple' },
    { timeSec: 2.85, type: 'callout_reveal', x: w * 0.68, label: 'leader_callout' },
    { timeSec: 3.75, type: 'metric_lock', x: w * 0.62, label: 'telemetry_confirmed' },
    { timeSec: 4.65, type: 'camera_pullback', x: w * 0.5, label: 'pullback_context' },
  ];
}

function escapeHtml(raw = '') {
  return String(raw ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

function safeJsonForScript(obj) {
  return JSON.stringify(obj)
    .replace(/</g, '\\u003c')
    .replace(/>/g, '\\u003e')
    .replace(/&/g, '\\u0026')
    .replace(/\u2028/g, '\\u2028')
    .replace(/\u2029/g, '\\u2029');
}

function sanitizeCompositionId(raw = '') {
  const clean = String(raw || '').trim().toLowerCase().replace(/[^a-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '');
  return clean || 'motion-demo';
}

function sanitizeOptionalScriptSrc(raw = '') {
  const s = String(raw || '').trim();
  if (!s) return '';
  if (/[\u0000-\u001f\u007f]/.test(s)) return '';
  const normalized = s.replace(/[\u0000-\u0020]+/g, '');
  if (/^(?:javascript|data|vbscript|file):/i.test(normalized)) return '';
  if (/^[a-z][a-z0-9+.-]*:/i.test(normalized) && !/^https?:/i.test(normalized)) return '';
  return s;
}

/**
 * Generates an offline-resilient, frame-deterministic 16:9 or 9:16 HTML composition with
 * Nested Camera Rig, spring pop-out UI, Bezier cursor click ripple, and synchronized 3D SFX cues.
 */
export function generateMotionScaffoldHtml({
  archetype = 'ui-spotlight',
  format = '16:9',
  theme = 'minimal-dark-studio',
  formatArchetype = '',
  cleanCanvas = undefined,
  showGrid = false,
  windowChrome = false,
  eyebrow = '',
  cards = null,
  metrics = null,
  ctaLabel = '',
  mediaSrc = '',
  brollSrc = '',
  focusRect = null,
  compare = null,
  chartData = null,
  popups = null,
  annotations = null,
  transitionType = 'cross-scale',
  cameraDrift = true,
  calloutLabel = '',
  showCaption = undefined,
  title = 'The Tunnel · Smart 3D Router',
  subtitle = 'Zero-bloat RAM slicing & instant model routing',
  visualMetaphor = '',
  durationSec = 6.0,
  fps = 30,
  compositionId = '',
  gsapSrc = '',
  showCursor = undefined,
} = {}) {
  const arch = resolveArchetype(archetype);
  const fmt = resolveFormatSpec(format);
  const th = resolveThemeSpec(theme);
  const dur = clamp(Number(durationSec) || 6.0, 2.0, 120.0);
  const safeFps = clamp(Math.round(Number(fps) || 30), 12, 120);
  const compId = sanitizeCompositionId(compositionId || `${arch}-${fmt.alias}`);
  const isPortrait = fmt.id === '9:16';
  const safeGsapSrc = sanitizeOptionalScriptSrc(gsapSrc);
  const cursorEnabled = typeof showCursor === 'boolean' ? showCursor : arch === 'ui-spotlight';
  const cleanCanvasFlag = typeof cleanCanvas === 'boolean'
    ? cleanCanvas
    : (fmt.id === '16:9' || formatArchetype === 'cinema-promo' || formatArchetype === 'product-demo');
  const captionEnabled = typeof showCaption === 'boolean' ? showCaption : !cleanCanvasFlag;

  const rawEvents = getArchetypePresetEvents(arch, fmt.id);
  const timeScale = dur / 6.0;
  const events = rawEvents.map((ev) => ({
    ...ev,
    timeSec: round(clamp((Number(ev.timeSec) || 0) * timeScale, 0, Math.max(0, dur - 0.05)), 3),
  }));
  const sfxCues = buildSyncedMotionSfxCues(events, { stageWidth: fmt.width });

  const stageConfig = {
    compositionId: compId,
    archetype: arch,
    format: fmt.id,
    width: fmt.width,
    height: fmt.height,
    durationSec: dur,
    fps: safeFps,
    isPortrait,
    cleanCanvas: cleanCanvasFlag,
    showCursor: cursorEnabled,
    transitionType: String(transitionType || 'cross-scale').toLowerCase(),
    cameraDrift: Boolean(cameraDrift),
    focusRect: focusRect && typeof focusRect === 'object' ? focusRect : null,
    safeZone: fmt.safeZone,
    captionZone: fmt.captionZone,
  };

  const uiMarkup = buildArchetypeMarkup(arch, {
    title,
    subtitle,
    visualMetaphor,
    isPortrait,
    cleanCanvas: cleanCanvasFlag,
    windowChrome: Boolean(windowChrome),
    eyebrow,
    cards,
    metrics,
    ctaLabel,
    mediaSrc,
    brollSrc,
    focusRect,
    compare,
    chartData,
    popups,
    annotations,
    showCursor: cursorEnabled,
  });

  const optionalGsapTag = safeGsapSrc ? `  <script src="${escapeHtml(safeGsapSrc)}"></script>\n` : '';
  const bgGridCss = (!cleanCanvasFlag || showGrid) && th.gridLine !== 'transparent'
    ? `background-image: var(--bg-glow),
        linear-gradient(to right, var(--grid-line) 1px, transparent 1px),
        linear-gradient(to bottom, var(--grid-line) 1px, transparent 1px);
      background-size: 100% 100%, 64px 64px, 64px 64px;`
    : 'background-image: var(--bg-glow);';
  const typo = th.typographyScale || { heroPx: 64, subPx: 28, bodyPx: 22, captionPx: 30 };
  const radii = th.radii || { shellPx: 28, cardPx: 20, pillPx: 999 };
  const spacing = th.spacing || { padPx: 44, gapPx: 24 };
  const dataSfxTags = sfxCues
    .map((c) => `      <span data-start="${c.timeSec}" data-sfx="${escapeHtml(c.kind)}" data-label="${escapeHtml(c.label)}"></span>`)
    .join('\n');

  const safeCalloutLabel = escapeHtml(calloutLabel || ctaLabel || '');
  const calloutHtml = safeCalloutLabel
    ? `      <svg class="callout-svg" viewBox="0 0 ${fmt.width} ${fmt.height}" fill="none">
        <path id="callout-line" d="M 0 0 L 0 0" stroke="${th.accent}" stroke-width="3" stroke-linecap="round" stroke-dasharray="320" stroke-dashoffset="320" />
      </svg>
      <div id="callout-pill" class="callout-pill">${safeCalloutLabel}</div>\n`
    : '';
  const captionHtml = captionEnabled
    ? `      <div id="caption-pill" class="caption-pill">${escapeHtml(title)}</div>\n`
    : '';

  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=${fmt.width}, initial-scale=1" />
  <title>${escapeHtml(title)} (${fmt.id} · ${arch})</title>
  <style>
    :root {
      --bg: ${th.bg};
      --bg-glow: ${th.bgGlow};
      --grid-line: ${th.gridLine};
      --surface: ${th.surface};
      --surface-elevated: ${th.surfaceElevated};
      --border: ${th.border};
      --text: ${th.text};
      --muted: ${th.muted};
      --accent: ${th.accent};
      --accent-alt: ${th.accentAlt};
      --accent-text: ${th.accentText};
      --scrim: ${th.scrim};
      --shadow: ${th.shadow};
      --pill-bg: ${th.pillBg};
      --pill-text: ${th.pillText};
    }
    * { box-sizing: border-box; }
    html, body {
      margin: 0;
      width: ${fmt.width}px;
      height: ${fmt.height}px;
      overflow: hidden;
      background: var(--bg);
      color: var(--text);
      font-family: "Inter", "Segoe UI", system-ui, -apple-system, sans-serif;
      -webkit-font-smoothing: antialiased;
    }
    .stage-frame {
      position: relative;
      width: ${fmt.width}px;
      height: ${fmt.height}px;
      overflow: hidden;
      background-color: var(--bg);
      ${bgGridCss}
      perspective: 1400px;
    }
    .camera-rig {
      position: absolute;
      inset: 0;
      transform-origin: 0 0;
      will-change: transform;
    }
    .ui-shell {
      position: absolute;
      left: ${isPortrait ? 72 : 210}px;
      top: ${isPortrait ? 310 : 140}px;
      width: ${isPortrait ? 880 : 1500}px;
      height: ${isPortrait ? 920 : 760}px;
      border-radius: ${radii.shellPx}px;
      background: var(--surface);
      border: 1px solid var(--border);
      box-shadow: var(--shadow);
      padding: ${isPortrait ? 34 : spacing.padPx}px;
      display: flex;
      flex-direction: column;
      gap: ${spacing.gapPx}px;
      overflow: hidden;
      will-change: transform, opacity;
    }
    .window-bar {
      display: flex;
      align-items: center;
      justify-content: space-between;
      border-bottom: 1px solid var(--border);
      padding-bottom: 18px;
    }
    .dots { display: flex; gap: 10px; }
    .dot { width: 13px; height: 13px; border-radius: 50%; background: var(--border); }
    .dot.active { background: var(--accent); }
    .badge-chip {
      padding: 8px 16px;
      border-radius: 999px;
      border: 1px solid var(--border);
      font-size: 18px;
      font-weight: 600;
      letter-spacing: 0.02em;
      color: var(--accent);
    }
    .title-mask { overflow: hidden; }
    .hero-title {
      margin: 0;
      font-size: ${isPortrait ? Math.min(48, Math.round(typo.heroPx * 0.78)) : typo.heroPx}px;
      font-weight: 800;
      line-height: 1.1;
      letter-spacing: -0.02em;
      will-change: transform, opacity;
    }
    .hero-sub {
      margin: 8px 0 0;
      font-size: ${isPortrait ? 24 : typo.subPx}px;
      color: var(--muted);
      line-height: 1.35;
    }
    .spotlight-scrim {
      position: absolute;
      inset: 0;
      background: var(--scrim);
      opacity: 0;
      pointer-events: none;
      z-index: 2;
      will-change: opacity;
    }
    .card-grid {
      position: relative;
      display: grid;
      grid-template-columns: ${isPortrait ? '1fr' : '1.15fr 0.85fr'};
      gap: 24px;
      flex: 1;
      z-index: 3;
    }
    .panel-card {
      position: relative;
      border-radius: 22px;
      background: var(--surface-elevated);
      border: 1px solid var(--border);
      padding: 28px;
      display: flex;
      flex-direction: column;
      justify-content: space-between;
      will-change: transform, opacity;
    }
    .kpi-value {
      font-size: ${isPortrait ? 64 : 76}px;
      font-weight: 800;
      letter-spacing: -0.03em;
      color: var(--accent);
      font-variant-numeric: tabular-nums;
    }
    .kpi-label { font-size: 22px; color: var(--muted); font-weight: 600; }
    .pop-btn {
      position: relative;
      overflow: hidden;
      border: none;
      border-radius: 18px;
      padding: 22px 32px;
      font-size: 24px;
      font-weight: 700;
      background: var(--accent);
      color: var(--accent-text);
      box-shadow: 0 18px 40px rgba(0, 0, 0, 0.25);
      transform-origin: center center;
      z-index: 5;
      will-change: transform, opacity;
    }
    .pop-btn-sheen {
      position: absolute;
      inset: 0;
      background: linear-gradient(115deg, transparent 30%, rgba(255, 255, 255, 0.55) 50%, transparent 70%);
      transform: translate3d(-120%, 0, 0);
      will-change: transform;
    }
    .compare-stage {
      position: relative;
      flex: 1;
      border-radius: 22px;
      overflow: hidden;
      border: 1px solid var(--border);
      z-index: 3;
    }
    .compare-layer {
      position: absolute;
      inset: 0;
      padding: 36px;
      display: flex;
      flex-direction: column;
      justify-content: space-between;
    }
    .compare-before { background: rgba(239, 68, 68, 0.12); }
    .compare-after {
      background: var(--surface-elevated);
      clip-path: inset(0 100% 0 0);
      will-change: clip-path;
    }
    .compare-divider {
      position: absolute;
      top: 0;
      bottom: 0;
      left: 0;
      width: 4px;
      background: var(--accent);
      transform: translate3d(0, 0, 0);
      z-index: 5;
      will-change: transform;
    }
    .tour-track {
      display: flex;
      gap: 32px;
      flex: 1;
      align-items: stretch;
      z-index: 3;
      will-change: transform;
    }
    .tour-card {
      flex: 0 0 ${isPortrait ? 780 : 620}px;
      border-radius: 22px;
      background: var(--surface-elevated);
      border: 1px solid var(--border);
      padding: 32px;
      display: flex;
      flex-direction: column;
      justify-content: space-between;
      will-change: transform, opacity;
    }
    .hud-layer {
      position: absolute;
      inset: 0;
      pointer-events: none;
      z-index: 20;
    }
    .callout-svg {
      position: absolute;
      inset: 0;
      width: 100%;
      height: 100%;
    }
    .callout-pill {
      position: absolute;
      left: 0;
      top: 0;
      padding: 12px 22px;
      border-radius: 999px;
      background: var(--pill-bg);
      color: var(--pill-text);
      border: 1px solid var(--accent);
      font-size: 22px;
      font-weight: 700;
      box-shadow: 0 12px 32px rgba(0, 0, 0, 0.32);
      opacity: 0;
      will-change: transform, opacity;
    }
    .cursor-wrap {
      position: absolute;
      left: 0;
      top: 0;
      opacity: 0;
      will-change: transform, opacity;
    }
    .click-ripple {
      position: absolute;
      left: 0;
      top: 0;
      width: 64px;
      height: 64px;
      margin-left: -32px;
      margin-top: -32px;
      border-radius: 50%;
      border: 3px solid var(--accent);
      pointer-events: none;
      z-index: 20;
      opacity: 0;
      will-change: transform, opacity;
    }
    .caption-pill {
      position: absolute;
      left: ${fmt.captionZone.xMin}px;
      top: ${fmt.captionZone.yMin + 24}px;
      max-width: ${fmt.captionZone.xMax - fmt.captionZone.xMin}px;
      padding: 14px 26px;
      border-radius: 16px;
      background: var(--pill-bg);
      color: var(--pill-text);
      font-size: ${isPortrait ? 34 : 30}px;
      font-weight: 800;
      letter-spacing: -0.01em;
      box-shadow: 0 12px 30px rgba(0, 0, 0, 0.28);
      will-change: transform, opacity;
    }
${getExtraArchetypeCss(isPortrait)}
    .sfx-manifest { display: none; }
  </style>
${optionalGsapTag}</head>
<body>
  <div id="root" class="stage-frame" data-composition-id="${escapeHtml(compId)}" data-start="0" data-duration="${dur}" data-width="${fmt.width}" data-height="${fmt.height}" data-fps="${safeFps}" data-clean-canvas="${cleanCanvasFlag ? 'true' : 'false'}">
    <div id="camera" class="camera-rig">
${uiMarkup}
      <div id="click-ripple" class="click-ripple"></div>
      <div id="cursor-anchor-pin" style="position:absolute;left:0;top:0;width:1px;height:1px;pointer-events:none;opacity:0;"></div>
    </div>
    <div id="hud" class="hud-layer">
${calloutHtml}      <div id="cursor" class="cursor-wrap">
        <svg width="38" height="38" viewBox="0 0 38 38" fill="none">
          <path d="M5 4L31 15L19 19L15 31L5 4Z" fill="#ffffff" stroke="#0f172a" stroke-width="2.5" stroke-linejoin="round" />
        </svg>
      </div>
${captionHtml}    </div>
    <div class="sfx-manifest">
${dataSfxTags}
    </div>
  </div>
  <script>
    (() => {
      const CFG = ${safeJsonForScript(stageConfig)};
      const rootEl = document.getElementById('root');
      const cameraEl = document.getElementById('camera');
      const anchorPinEl = document.getElementById('cursor-anchor-pin');
      const shellEl = document.getElementById('ui-shell');
      const titleEl = document.getElementById('hero-title');
      const scrimEl = document.getElementById('spotlight-scrim');
      const ctaEl = document.getElementById('cta-btn');
      const sheenEl = document.getElementById('cta-sheen');
      const kpiEl = document.getElementById('kpi-counter');
      const afterEl = document.getElementById('compare-after');
      const dividerEl = document.getElementById('compare-divider');
      const tourTrackEl = document.getElementById('tour-track');
      const cursorEl = document.getElementById('cursor');
      const rippleEl = document.getElementById('click-ripple');
      const calloutPillEl = document.getElementById('callout-pill');
      const calloutLineEl = document.getElementById('callout-line');
      const captionEl = document.getElementById('caption-pill');

      const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
      const lerp = (a, b, t) => a + (b - a) * t;
      const easeOutCubic = (t) => 1 - Math.pow(1 - clamp(t, 0, 1), 3);
      const easeInOutCubic = (t) => {
        const u = clamp(t, 0, 1);
        return u < 0.5 ? 4 * u * u * u : 1 - Math.pow(-2 * u + 2, 3) / 2;
      };
      const spring = (t, stiffness = 220, damping = 16) => {
        if (t <= 0) return 0;
        if (t >= 6) return 1;
        const w0 = Math.sqrt(stiffness);
        const zeta = damping / (2 * w0);
        const wd = w0 * Math.sqrt(Math.max(0.0001, 1 - zeta * zeta));
        return 1 - Math.exp(-zeta * w0 * t) * (Math.cos(wd * t) + ((zeta * w0) / wd) * Math.sin(wd * t));
      };

      const targetX = CFG.isPortrait ? 540 : 1210;
      const targetY = CFG.isPortrait ? 910 : 610;
      const anchorX = CFG.isPortrait ? 500 : 960;
      const anchorY = CFG.isPortrait ? 760 : 540;
${getExtraArchetypeRuntimeJs()}
      function projectStagePointToHud(sx, sy, z, tx, ty) {
        if (anchorPinEl && rootEl) {
          anchorPinEl.style.transform = \`translate3d(\${sx.toFixed(2)}px, \${sy.toFixed(2)}px, 0)\`;
          const frameRect = rootEl.getBoundingClientRect();
          const pinRect = anchorPinEl.getBoundingClientRect();
          if (frameRect.width > 0 && frameRect.height > 0) {
            const scaleX = rootEl.offsetWidth / frameRect.width;
            const scaleY = rootEl.offsetHeight / frameRect.height;
            return {
              x: (pinRect.left - frameRect.left) * scaleX,
              y: (pinRect.top - frameRect.top) * scaleY,
            };
          }
        }
        return { x: sx * z + tx, y: sy * z + ty };
      }

      function evaluateCameraPoseAt(sec) {
        const clampedSec = clamp(Number(sec) || 0, 0, CFG.durationSec);
        const normT = CFG.durationSec > 0 ? (clampedSec / CFG.durationSec) * 6.0 : 0;
        const enterP = easeOutCubic(normT / 0.75);
        const pushIn = easeInOutCubic((normT - 0.95) / 0.85);
        const pullBack = easeInOutCubic((normT - 4.65) / 0.85);
        const zoomMax = CFG.isPortrait ? 1.52 : 1.72;
        const driftDx = CFG.cameraDrift !== false ? Math.sin(normT * 2.1) * 7 : 0;
        const driftDy = CFG.cameraDrift !== false ? Math.cos(normT * 1.6) * 4 : 0;
        const driftDz = CFG.cameraDrift !== false ? Math.sin(normT * 1.3) * 0.012 : 0;
        const activeZoom = Math.max(1.0, lerp(1, zoomMax, pushIn) - (zoomMax - 1) * pullBack + driftDz);
        const z = clamp(activeZoom, 0.5, 3.0);
        const rx = lerp(3.2, 0, enterP);
        const ry = lerp(-2.5, 0, enterP);
        const tx = clamp(anchorX - targetX * z + driftDx, CFG.width * (1 - z), 0);
        const ty = clamp(anchorY - targetY * z + driftDy, CFG.height * (1 - z), 0);
        return { enterP, pushIn, pullBack, activeZoom, z, rx, ry, tx, ty };
      }

      function applyCamera(zoom, rx, ry, txOverride, tyOverride, realT = 0) {
        const z = clamp(zoom, 0.5, 3.0);
        const tx = txOverride !== undefined ? txOverride : clamp(anchorX - targetX * z, CFG.width * (1 - z), 0);
        const ty = tyOverride !== undefined ? tyOverride : clamp(anchorY - targetY * z, CFG.height * (1 - z), 0);
        const tilt = (rx !== 0 || ry !== 0) ? \` perspective(1600px) rotateX(\${rx.toFixed(2)}deg) rotateY(\${ry.toFixed(2)}deg)\` : '';
        cameraEl.style.transform = \`translate3d(\${tx.toFixed(2)}px, \${ty.toFixed(2)}px, 0) scale(\${z.toFixed(4)})\${tilt}\`;
        const dtFrame = 1 / Math.max(12, CFG.fps || 30);
        const prevSec = Math.max(0, realT - dtFrame);
        const dt = realT - prevSec;
        if (dt > 1e-4) {
          const prevPose = evaluateCameraPoseAt(prevSec);
          const vPx = Math.hypot(tx - prevPose.tx, ty - prevPose.ty) / dt;
          const blurPx = vPx > 650 ? clamp((vPx - 650) * 0.0035, 0, 5.5) : 0;
          cameraEl.style.filter = blurPx > 0.15 ? \`blur(\${blurPx.toFixed(2)}px)\` : 'none';
        } else {
          cameraEl.style.filter = 'none';
        }
        return projectStagePointToHud(targetX, targetY, z, tx, ty);
      }

      function applyFrameAt(rawSec) {
        const realT = clamp(Number(rawSec) || 0, 0, CFG.durationSec);
        const t = CFG.durationSec > 0 ? (realT / CFG.durationSec) * 6.0 : 0;
        const camPose = evaluateCameraPoseAt(realT);
        const enterP = camPose.enterP;
        const titleP = easeOutCubic((t - 0.12) / 0.55);
        if (shellEl) {
          const tr = CFG.transitionType || 'cross-scale';
          if (tr === 'directional-wipe') {
            shellEl.style.opacity = '1';
            shellEl.style.clipPath = \`inset(0 \${((1 - enterP) * 100).toFixed(2)}% 0 0)\`;
            shellEl.style.transform = 'translate3d(0, 0, 0)';
          } else if (tr === 'depth-zoom') {
            shellEl.style.opacity = clamp(0.35 + 0.65 * enterP, 0, 1).toFixed(3);
            shellEl.style.clipPath = 'none';
            shellEl.style.transform = \`translate3d(0, \${((1 - enterP) * 28).toFixed(2)}px, 0) scale(\${(0.92 + 0.08 * enterP).toFixed(4)})\`;
          } else {
            shellEl.style.opacity = clamp(0.35 + 0.65 * enterP, 0, 1).toFixed(3);
            shellEl.style.clipPath = 'none';
            shellEl.style.transform = \`translate3d(0, \${((1 - enterP) * 32).toFixed(2)}px, 0) scale(\${(0.95 + 0.05 * enterP).toFixed(4)})\`;
          }
        }
        if (titleEl) {
          titleEl.style.transform = \`translate3d(0, \${((1 - titleP) * 85).toFixed(2)}%, 0)\`;
          titleEl.style.opacity = clamp(0.25 + 0.75 * titleP, 0, 1).toFixed(3);
        }

        const pushIn = camPose.pushIn;
        const pullBack = camPose.pullBack;
        const activeZoom = camPose.activeZoom;
        const hudPt = applyCamera(activeZoom, camPose.rx, camPose.ry, camPose.tx, camPose.ty, realT);

        if (scrimEl) {
          const scrimAmt = clamp(pushIn - pullBack, 0, 1) * 0.85;
          scrimEl.style.opacity = scrimAmt.toFixed(3);
        }

        if (ctaEl) {
          const popP = spring(t - 1.55, 240, 15);
          const clickPress = t >= 2.35 && t <= 2.58 ? Math.sin(((t - 2.35) / 0.23) * Math.PI) * 0.08 : 0;
          const sc = (0.86 + 0.14 * popP) - clickPress;
          ctaEl.style.opacity = clamp(popP * 1.4, 0, 1).toFixed(3);
          ctaEl.style.transform = \`scale(\${sc.toFixed(4)})\`;
        }
        if (sheenEl) {
          const sheenP = easeOutCubic((t - 1.78) / 0.55);
          sheenEl.style.transform = \`translate3d(\${lerp(-120, 130, sheenP).toFixed(1)}%, 0, 0)\`;
        }

        if (kpiEl && kpiEl.getAttribute('data-animate-pct') === 'true') {
          const countP = easeOutCubic((t - 2.45) / 1.3);
          const targetPct = Number(kpiEl.getAttribute('data-target-pct'));
          if (Number.isFinite(targetPct)) {
            const val = Math.round(lerp(0, targetPct, countP));
            kpiEl.textContent = \`\${val > 0 ? '+' : ''}\${val}%\`;
          }
        }

        if (afterEl && dividerEl) {
          const wipeP = easeInOutCubic((t - 2.25) / 1.05);
          const pct = (1 - wipeP) * 100;
          afterEl.style.clipPath = \`inset(0 \${pct.toFixed(2)}% 0 0)\`;
          const stageW = afterEl.parentElement ? afterEl.parentElement.clientWidth : 900;
          dividerEl.style.transform = \`translate3d(\${(wipeP * stageW).toFixed(2)}px, 0, 0)\`;
        }

        if (tourTrackEl) {
          const maxSteps = Math.max(0, (tourTrackEl.children ? tourTrackEl.children.length : 0) - 1);
          const step1 = easeInOutCubic((t - 1.75) / 0.55);
          const step2 = easeInOutCubic((t - 3.20) / 0.55);
          const steps = Math.min(maxSteps, step1 + step2);
          const stride = CFG.isPortrait ? 812 : 652;
          const shiftX = steps > 0 ? -(steps * stride) : 0;
          tourTrackEl.style.transform = \`translate3d(\${shiftX.toFixed(2)}px, 0, 0)\`;
        }

        // Bezier cursor arc + click ripple on Layer 4 (only for interactive UI scenes with CFG.showCursor)
        if (CFG.showCursor && cursorEl && rippleEl) {
          let clickHudPt = hudPt;
          let rippleStageX = targetX;
          let rippleStageY = targetY;
          if (ctaEl && rootEl) {
            const fRect = rootEl.getBoundingClientRect();
            const bRect = ctaEl.getBoundingClientRect();
            if (fRect.width > 0 && fRect.height > 0 && bRect.width > 0 && bRect.height > 0) {
              clickHudPt = {
                x: (bRect.left + bRect.width * 0.5 - fRect.left) * (rootEl.offsetWidth / fRect.width),
                y: (bRect.top + bRect.height * 0.5 - fRect.top) * (rootEl.offsetHeight / fRect.height),
              };
            }
            const cRect = cameraEl ? cameraEl.getBoundingClientRect() : fRect;
            if (cRect.width > 0 && activeZoom > 0) {
              rippleStageX = (bRect.left + bRect.width * 0.5 - cRect.left) / activeZoom;
              rippleStageY = (bRect.top + bRect.height * 0.5 - cRect.top) / activeZoom;
            }
          }
          if (anchorPinEl) {
            anchorPinEl.style.transform = \`translate3d(\${rippleStageX.toFixed(2)}px, \${rippleStageY.toFixed(2)}px, 0)\`;
          }
          const curMoveP = easeInOutCubic((t - 1.70) / 0.65);
          const curVis = clamp((t - 1.55) / 0.2, 0, 1) * (1 - clamp((t - 4.45) / 0.3, 0, 1));
          const startX = CFG.width * 0.84;
          const startY = CFG.height * 0.72;
          const cx = (startX + clickHudPt.x) / 2;
          const cy = (startY + clickHudPt.y) / 2 - 90;
          const inv = 1 - curMoveP;
          const curX = inv * inv * startX + 2 * inv * curMoveP * cx + curMoveP * curMoveP * clickHudPt.x;
          const curY = inv * inv * startY + 2 * inv * curMoveP * cy + curMoveP * curMoveP * clickHudPt.y;
          const curScale = t >= 2.35 && t <= 2.55 ? 0.88 : 1;
          cursorEl.style.opacity = curVis.toFixed(3);
          cursorEl.style.transform = \`translate3d(\${curX.toFixed(2)}px, \${curY.toFixed(2)}px, 0) scale(\${curScale})\`;

          const ripP = clamp((t - 2.35) / 0.55, 0, 1);
          rippleEl.style.opacity = (ripP > 0 && ripP < 1 ? (1 - ripP) * 0.9 : 0).toFixed(3);
          rippleEl.style.transform = \`translate3d(\${rippleStageX.toFixed(2)}px, \${rippleStageY.toFixed(2)}px, 0) scale(\${lerp(0.3, 2.2, ripP).toFixed(3)})\`;
        } else {
          if (cursorEl) cursorEl.style.opacity = '0';
          if (rippleEl) rippleEl.style.opacity = '0';
        }

        // Floating Callout + SVG leader draw (only when calloutLabel is explicitly provided)
        if (calloutPillEl && calloutLineEl) {
          const callP = easeOutCubic((t - 2.85) / 0.45) * (1 - easeOutCubic((t - 4.55) / 0.3));
          const pillX = clamp(hudPt.x - (CFG.isPortrait ? 180 : 120), CFG.safeZone.xMin, CFG.safeZone.xMax - 300);
          const pillY = clamp(hudPt.y - 160, CFG.safeZone.yMin, CFG.safeZone.yMax - 80);
          calloutPillEl.style.opacity = callP.toFixed(3);
          calloutPillEl.style.transform = \`translate3d(\${pillX.toFixed(2)}px, \${(pillY + (1 - callP) * 18).toFixed(2)}px, 0) scale(\${(0.92 + 0.08 * callP).toFixed(4)})\`;
          calloutLineEl.setAttribute('d', \`M \${hudPt.x.toFixed(1)} \${hudPt.y.toFixed(1)} L \${(pillX + 120).toFixed(1)} \${(pillY + 46).toFixed(1)}\`);
          calloutLineEl.style.strokeDashoffset = (320 * (1 - callP)).toFixed(1);
        }

        if (captionEl) {
          const capP = easeOutCubic(t / 0.45);
          captionEl.style.opacity = capP.toFixed(3);
          captionEl.style.transform = \`translate3d(0, \${((1 - capP) * 20).toFixed(2)}px, 0)\`;
        }

        if (typeof applyExtraArchetypeFrame === 'function') {
          applyExtraArchetypeFrame(t, CFG.archetype, { clamp, lerp, easeOutCubic, easeInOutCubic });
        }
      }

      const controller = {
        _time: 0,
        duration: () => CFG.durationSec,
        time(sec) {
          if (sec === undefined) return this._time;
          this._time = clamp(Number(sec) || 0, 0, CFG.durationSec);
          applyFrameAt(this._time);
          return this;
        },
        seek(sec) {
          return this.time(sec);
        },
        progress(p) {
          if (p === undefined) return this._time / CFG.durationSec;
          return this.time(clamp(Number(p) || 0, 0, 1) * CFG.durationSec);
        },
      };

      // Optional GSAP bridge when gsap is loaded, while keeping deterministic offline fallback
      let registered = controller;
      if (window.gsap && typeof window.gsap.timeline === 'function') {
        let proxyT = 0;
        let lastProxyRenderT = NaN;
        const proxy = {
          get t() {
            return proxyT;
          },
          set t(v) {
            proxyT = Number(v) || 0;
            lastProxyRenderT = proxyT;
            applyFrameAt(proxyT);
          },
        };
        const tl = window.gsap.timeline({ paused: true });
        tl.fromTo(
          proxy,
          { t: 0 },
          {
            t: CFG.durationSec,
            duration: CFG.durationSec,
            ease: 'none',
            onUpdate: () => {
              if (lastProxyRenderT !== proxyT) {
                lastProxyRenderT = proxyT;
                applyFrameAt(proxyT);
              }
            },
          },
          0
        );
        registered = tl;
      }

      window.__timelines = window.__timelines || {};
      window.__timelines[CFG.compositionId] = registered;
      window.__seekAsync = async (sec) => {
        if (typeof registered.seek === 'function') registered.seek(sec, false);
        if (typeof syncBrollVideo === 'function') await syncBrollVideo(sec);
      };
      applyFrameAt(0);
    })();
  </script>
</body>
</html>
`;

  return {
    ok: true,
    compositionId: compId,
    archetype: arch,
    format: fmt.id,
    width: fmt.width,
    height: fmt.height,
    theme: th.id,
    cleanCanvas: cleanCanvasFlag,
    durationSec: dur,
    fps: safeFps,
    sfxCues,
    html,
  };
}

function renderScaffoldChrome({ cleanCanvas = true, windowChrome = false, eyebrow = '' } = {}) {
  const safeEyebrow = escapeHtml(eyebrow || '');
  if (!cleanCanvas && windowChrome) {
    const chipHtml = safeEyebrow ? `\n          <span class="badge-chip">${safeEyebrow}</span>` : '';
    return `        <div class="window-bar">
          <div class="dots"><span class="dot active"></span><span class="dot"></span><span class="dot"></span></div>${chipHtml}
        </div>\n`;
  }
  return safeEyebrow ? `        <div class="eyebrow-label">${safeEyebrow}</div>\n` : '';
}

function buildArchetypeMarkup(
  arch,
  {
    title = '',
    subtitle = '',
    visualMetaphor = '',
    cleanCanvas = true,
    windowChrome = false,
    eyebrow = '',
    cards = null,
    metrics = null,
    ctaLabel = '',
    mediaSrc = '',
    brollSrc = '',
    focusRect = null,
    compare = null,
    chartData = null,
    popups = null,
    annotations = null,
    showCursor = false,
  } = {}
) {
  const safeTitle = escapeHtml(title);
  const safeSubtitle = escapeHtml(subtitle);
  const safeVisualMetaphor = escapeHtml(visualMetaphor);

  if (EXTRA_ARCHETYPES.includes(arch)) {
    const hasPopups = Array.isArray(popups) && popups.length > 0;
    const hasCards = Array.isArray(cards) && cards.length > 0;
    // scene-archetypes.mjs re-escapes ui-popup-stack fallback entries, so supply raw strings once
    const effectivePopups = arch === 'ui-popup-stack' && !hasPopups && !hasCards
      ? [{
          badge: eyebrow || '',
          title: String(title ?? ''),
          meta: String(visualMetaphor ?? '') || String(subtitle ?? ''),
          accent: true,
        }]
      : popups;
    return buildExtraArchetypeMarkup(arch, {
      title: safeTitle,
      subtitle: safeSubtitle,
      visualMetaphor: safeVisualMetaphor,
      cleanCanvas,
      windowChrome,
      eyebrow,
      cards,
      metrics,
      ctaLabel,
      mediaSrc,
      brollSrc,
      focusRect,
      compare,
      chartData,
      popups: effectivePopups,
      annotations,
      showCursor,
    });
  }

  const topChrome = renderScaffoldChrome({ cleanCanvas, windowChrome, eyebrow });
  const metricList = Array.isArray(metrics) ? metrics : [];
  const cardList = Array.isArray(cards) ? cards : [];

  if (arch === 'before-after') {
    const cmp = compare && typeof compare === 'object' ? compare : {};
    const mBefore = metricList[0] || {};
    const mAfter = metricList[1] || {};
    const beforeLabel = escapeHtml(cmp.beforeLabel || mBefore.label || '');
    const beforeValue = escapeHtml(cmp.beforeValue ?? mBefore.value ?? '');
    const beforeDesc = escapeHtml(cmp.beforeDesc || '') || safeVisualMetaphor;
    const afterLabel = escapeHtml(cmp.afterLabel || mAfter.label || '');
    const afterValue = escapeHtml(cmp.afterValue ?? mAfter.value ?? '');
    const afterDesc = escapeHtml(cmp.afterDesc || '') || safeSubtitle;
    return `      <section id="ui-shell" class="ui-shell">
${topChrome}        <div class="title-mask"><h1 id="hero-title" class="hero-title">${safeTitle}</h1></div>
        ${safeSubtitle ? `<p class="hero-sub">${safeSubtitle}</p>` : ''}
        <div class="compare-stage">
          <div class="compare-layer compare-before">
            ${beforeLabel ? `<span class="badge-chip">${beforeLabel}</span>` : ''}
            ${beforeValue ? `<div class="kpi-value" style="color: #ef4444;">${beforeValue}</div>` : ''}
            ${beforeDesc ? `<div class="kpi-label">${beforeDesc}</div>` : ''}
          </div>
          <div id="compare-after" class="compare-layer compare-after">
            ${afterLabel ? `<span class="badge-chip">${afterLabel}</span>` : ''}
            ${afterValue ? `<div id="kpi-counter" class="kpi-value">${afterValue}</div>` : ''}
            ${afterDesc ? `<div class="kpi-label">${afterDesc}</div>` : ''}
          </div>
          <div id="compare-divider" class="compare-divider"></div>
        </div>
      </section>`;
  }

  if (arch === 'feature-tour') {
    const tourItems = cardList.length > 0
      ? cardList.slice(0, 4).map((c) => ({
          badge: escapeHtml(c?.eyebrow || c?.badge || ''),
          value: escapeHtml(c?.value ?? c?.title ?? ''),
          label: escapeHtml(c?.label || ''),
        }))
      : (metricList.length > 0
          ? metricList.slice(0, 4).map((m) => ({
              badge: '',
              value: escapeHtml(m?.value ?? ''),
              label: escapeHtml(m?.label || ''),
            }))
          : [{ badge: '', value: safeTitle, label: safeVisualMetaphor || safeSubtitle || '' }]);
    const tourHtml = tourItems
      .map((item, idx) => {
        const kpiId = idx === tourItems.length - 1 ? ' id="kpi-counter"' : '';
        return `          <article class="tour-card">
            ${item.badge ? `<span class="badge-chip" data-steps="true">${item.badge}</span>` : ''}
            ${item.value ? `<div${kpiId} class="kpi-value">${item.value}</div>` : ''}
            ${item.label ? `<div class="kpi-label">${item.label}</div>` : ''}
          </article>`;
      })
      .join('\n');
    return `      <section id="ui-shell" class="ui-shell">
${topChrome}        <div class="title-mask"><h1 id="hero-title" class="hero-title">${safeTitle}</h1></div>
        ${safeSubtitle ? `<p class="hero-sub">${safeSubtitle}</p>` : ''}
        <div id="tour-track" class="tour-track">
${tourHtml}
        </div>
      </section>`;
  }

  // Default: ui-spotlight
  const m0 = metricList[0] || cardList[0] || {};
  const primaryBadge = escapeHtml(m0?.eyebrow || m0?.badge || '');
  const primaryVal = escapeHtml(m0?.value ?? '');
  const primaryLabel = escapeHtml(m0?.label || '') || safeVisualMetaphor || safeSubtitle;
  const actionCard = cardList[1] || {};
  const actionBadge = escapeHtml(actionCard?.eyebrow || actionCard?.badge || '');
  const actionLabel = escapeHtml(actionCard?.label || '');
  const safeCta = escapeHtml(ctaLabel || actionCard?.ctaLabel || '') || safeTitle;
  return `      <section id="ui-shell" class="ui-shell">
        <div id="spotlight-scrim" class="spotlight-scrim"></div>
${topChrome}        <div class="title-mask"><h1 id="hero-title" class="hero-title">${safeTitle}</h1></div>
        ${safeSubtitle ? `<p class="hero-sub">${safeSubtitle}</p>` : ''}
        <div class="card-grid">
          <div class="panel-card">
            ${primaryBadge ? `<span class="badge-chip">${primaryBadge}</span>` : ''}
            ${primaryVal ? `<div id="kpi-counter" class="kpi-value">${primaryVal}</div>` : ''}
            ${primaryLabel ? `<div class="kpi-label">${primaryLabel}</div>` : ''}
          </div>
          <div class="panel-card">
            ${actionBadge ? `<span class="badge-chip">${actionBadge}</span>` : ''}
            ${actionLabel ? `<div class="kpi-label">${actionLabel}</div>` : ''}
            <button id="cta-btn" class="pop-btn" type="button">
              <span>${safeCta}</span>
              <span id="cta-sheen" class="pop-btn-sheen"></span>
            </button>
          </div>
        </div>
      </section>`;
}

function isMainEntry() {
  if (!process.argv[1]) return false;
  const selfPath = path.resolve(__filename);
  const entryPath = path.resolve(process.argv[1]);
  return process.platform === 'win32'
    ? selfPath.toLowerCase() === entryPath.toLowerCase()
    : selfPath === entryPath;
}

if (isMainEntry()) {
  const args = process.argv.slice(2);
  if (args.length === 0 || args.includes('--help') || args.includes('-h')) {
    console.log(
      'Usage: node motion-rig-kit.mjs (--presets | --scaffold <ui-spotlight|before-after|feature-tour|apple-bento-morph|editorial-doc-map|webgl-shader-stage|hybrid-broll-overlay>) ' +
      '[--format 16:9|9:16] [--theme dark-tech-glass|light-editorial|tactile-editorial-2026] [--title "..."] [--subtitle "..."] ' +
      '[--duration 6] [--fps 30] [--out file.html] [--sfx-out cues.json] [--gsap-src path] [--json]'
    );
    process.exit(0);
  }

  const asJson = args.includes('--json');
  const getArg = (flag) => {
    const eq = args.find((a) => a.startsWith(`${flag}=`));
    if (eq) return eq.slice(flag.length + 1);
    const idx = args.indexOf(flag);
    return idx >= 0 && args[idx + 1] && !args[idx + 1].startsWith('--') ? args[idx + 1] : null;
  };

  if (args.includes('--presets')) {
    const payload = {
      ok: true,
      archetypes: ARCHETYPES,
      formats: FORMATS,
      themes: Object.keys(THEMES),
    };
    console.log(JSON.stringify(payload, null, 2));
    process.exit(0);
  }

  const scaffoldArg = getArg('--scaffold') || 'ui-spotlight';
  const res = generateMotionScaffoldHtml({
    archetype: scaffoldArg,
    format: getArg('--format') || '16:9',
    theme: getArg('--theme') || 'dark-tech-glass',
    title: getArg('--title') || 'The Tunnel · Smart 3D Router',
    subtitle: getArg('--subtitle') || 'Zero-bloat RAM slicing & instant model routing',
    durationSec: Number(getArg('--duration') || 6.0),
    fps: Number(getArg('--fps') || 30),
    compositionId: getArg('--id') || '',
    gsapSrc: getArg('--gsap-src') || '',
  });

  const outPath = getArg('--out');
  const sfxOutPath = getArg('--sfx-out');
  if (outPath) {
    const absOut = path.resolve(outPath);
    fs.mkdirSync(path.dirname(absOut), { recursive: true });
    fs.writeFileSync(absOut, res.html, 'utf8');
  }
  if (sfxOutPath) {
    const absSfx = path.resolve(sfxOutPath);
    fs.mkdirSync(path.dirname(absSfx), { recursive: true });
    fs.writeFileSync(absSfx, JSON.stringify({ compositionId: res.compositionId, fps: res.fps, cues: res.sfxCues }, null, 2), 'utf8');
  }

  const summary = {
    ok: res.ok,
    compositionId: res.compositionId,
    archetype: res.archetype,
    format: res.format,
    width: res.width,
    height: res.height,
    theme: res.theme,
    durationSec: res.durationSec,
    fps: res.fps,
    outPath: outPath ? path.resolve(outPath) : null,
    sfxOutPath: sfxOutPath ? path.resolve(sfxOutPath) : null,
    sfxCueCount: res.sfxCues.length,
    sfxCues: res.sfxCues,
  };

  if (asJson) {
    console.log(JSON.stringify(summary, null, 2));
  } else {
    console.log(`Generated ${res.archetype} (${res.format}, ${res.theme}) -> ${summary.outPath || 'stdout'} | SFX cues: ${res.sfxCues.length}`);
    if (!outPath) console.log(res.html);
  }
}
