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
});

export const ARCHETYPES = Object.freeze([
  'ui-spotlight',
  'before-after',
  'feature-tour',
  ...EXTRA_ARCHETYPES,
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

export function resolveThemeSpec(raw = 'dark-tech-glass') {
  const key = String(raw || 'dark-tech-glass').trim().toLowerCase();
  if (key === 'light-editorial' || key === 'light' || key === 'editorial') {
    return THEMES['light-editorial'];
  }
  if (key === 'tactile-editorial-2026' || key === 'tactile') {
    return THEMES['tactile-editorial-2026'];
  }
  return THEMES['dark-tech-glass'];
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
  targetX = stageWidth / 2,
  targetY = stageHeight / 2,
  zoom = 1,
  rotateX = 0,
  rotateY = 0,
  anchorX = stageWidth / 2,
  anchorY = stageHeight / 2,
  clampToBounds = true,
  perspectivePx = 1400,
} = {}) {
  const sw = Math.max(1, Number(stageWidth) || 1920);
  const sh = Math.max(1, Number(stageHeight) || 1080);
  const scale = clamp(Number(zoom) || 1, 0.25, 4.0);
  const rx = clamp(Number(rotateX) || 0, -45, 45);
  const ry = clamp(Number(rotateY) || 0, -45, 45);

  let tx = anchorX - targetX * scale;
  let ty = anchorY - targetY * scale;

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
      x: round(targetX * scale + tx, 2),
      y: round(targetY * scale + ty, 2),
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
 * Converts choreography motion events into stereo 3D SFX cues compatible with compose-video-sfx.mjs
 * and guaranteed to vary round-robin variantIndex across repeated kinds.
 */
export function buildSyncedMotionSfxCues(events = [], { stageWidth = 1920 } = {}) {
  const sw = Math.max(1, Number(stageWidth) || 1920);
  const normalized = (Array.isArray(events) ? events : [])
    .filter((ev) => ev && typeof ev === 'object')
    .map((ev, idx) => {
      const type = String(ev.type || 'cursor_click').trim().toLowerCase();
      const mapped = MOTION_EVENT_SFX_MAP[type] || { kind: 'click', gain: 0.52 };
      const kind = String(ev.kind || mapped.kind);
      const timeSec = Math.max(0, Number(ev.timeSec) || 0);
      const x = Number.isFinite(Number(ev.x)) ? Number(ev.x) : sw / 2;
      const pan = round(clamp(((x / sw) * 2 - 1) * 0.35, -0.35, 0.35), 3);
      return {
        timeSec: round(timeSec, 3),
        kind,
        gain: round(clamp(Number(ev.gain) || mapped.gain, 0.1, 1.0), 3),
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
  if (/^(?:javascript|data|vbscript):/i.test(s)) return '';
  return s;
}

/**
 * Generates an offline-resilient, frame-deterministic 16:9 or 9:16 HTML composition with
 * Nested Camera Rig, spring pop-out UI, Bezier cursor click ripple, and synchronized 3D SFX cues.
 */
export function generateMotionScaffoldHtml({
  archetype = 'ui-spotlight',
  format = '16:9',
  theme = 'dark-tech-glass',
  title = 'The Tunnel · Smart 3D Router',
  subtitle = 'Zero-bloat RAM slicing & instant model routing',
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

  const events = getArchetypePresetEvents(arch, fmt.id);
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
    showCursor: cursorEnabled,
    safeZone: fmt.safeZone,
    captionZone: fmt.captionZone,
  };

  const uiMarkup = buildArchetypeMarkup(arch, {
    title: escapeHtml(title),
    subtitle: escapeHtml(subtitle),
    isPortrait,
  });

  const optionalGsapTag = safeGsapSrc ? `  <script src="${escapeHtml(safeGsapSrc)}"></script>\n` : '';
  const dataSfxTags = sfxCues
    .map((c) => `      <span data-start="${c.timeSec}" data-sfx="${escapeHtml(c.kind)}" data-label="${escapeHtml(c.label)}"></span>`)
    .join('\n');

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
      background-image: var(--bg-glow),
        linear-gradient(to right, var(--grid-line) 1px, transparent 1px),
        linear-gradient(to bottom, var(--grid-line) 1px, transparent 1px);
      background-size: 100% 100%, 64px 64px, 64px 64px;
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
      width: ${isPortrait ? 936 : 1500}px;
      height: ${isPortrait ? 920 : 760}px;
      border-radius: 28px;
      background: var(--surface);
      border: 1px solid var(--border);
      box-shadow: var(--shadow);
      padding: ${isPortrait ? 36 : 44}px;
      display: flex;
      flex-direction: column;
      gap: 24px;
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
      font-size: ${isPortrait ? 48 : 54}px;
      font-weight: 800;
      line-height: 1.1;
      letter-spacing: -0.02em;
      will-change: transform, opacity;
    }
    .hero-sub {
      margin: 8px 0 0;
      font-size: ${isPortrait ? 24 : 26}px;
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
  <div id="root" class="stage-frame" data-composition-id="${escapeHtml(compId)}" data-start="0" data-duration="${dur}" data-width="${fmt.width}" data-height="${fmt.height}" data-fps="${safeFps}">
    <div id="camera" class="camera-rig">
${uiMarkup}
      <div id="click-ripple" class="click-ripple"></div>
      <div id="cursor-anchor-pin" style="position:absolute;left:0;top:0;width:1px;height:1px;pointer-events:none;opacity:0;"></div>
    </div>
    <div id="hud" class="hud-layer">
      <svg class="callout-svg" viewBox="0 0 ${fmt.width} ${fmt.height}" fill="none">
        <path id="callout-line" d="M 0 0 L 0 0" stroke="${th.accent}" stroke-width="3" stroke-linecap="round" stroke-dasharray="320" stroke-dashoffset="320" />
      </svg>
      <div id="callout-pill" class="callout-pill">Instant 3D Routing</div>
      <div id="cursor" class="cursor-wrap">
        <svg width="38" height="38" viewBox="0 0 38 38" fill="none">
          <path d="M5 4L31 15L19 19L15 31L5 4Z" fill="#ffffff" stroke="#0f172a" stroke-width="2.5" stroke-linejoin="round" />
        </svg>
      </div>
      <div id="caption-pill" class="caption-pill">${escapeHtml(title)}</div>
    </div>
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

      function applyCamera(zoom, rx, ry, txOverride, tyOverride) {
        const z = clamp(zoom, 0.5, 3.0);
        let tx = txOverride !== undefined ? txOverride : clamp(anchorX - targetX * z, CFG.width * (1 - z), 0);
        let ty = tyOverride !== undefined ? tyOverride : clamp(anchorY - targetY * z, CFG.height * (1 - z), 0);
        const tilt = (rx !== 0 || ry !== 0) ? \` perspective(1400px) rotateX(\${rx.toFixed(2)}deg) rotateY(\${ry.toFixed(2)}deg)\` : '';
        cameraEl.style.transform = \`translate3d(\${tx.toFixed(2)}px, \${ty.toFixed(2)}px, 0) scale(\${z.toFixed(4)})\${tilt}\`;
        return projectStagePointToHud(targetX, targetY, z, tx, ty);
      }

      function applyFrameAt(rawSec) {
        const t = clamp(Number(rawSec) || 0, 0, CFG.durationSec);
        const enterP = easeOutCubic(t / 0.75);
        const titleP = easeOutCubic((t - 0.12) / 0.55);
        if (shellEl) {
          shellEl.style.opacity = enterP.toFixed(3);
          shellEl.style.transform = \`translate3d(0, \${((1 - enterP) * 44).toFixed(2)}px, 0) scale(\${(0.94 + 0.06 * enterP).toFixed(4)})\`;
        }
        if (titleEl) {
          titleEl.style.transform = \`translate3d(0, \${((1 - titleP) * 105).toFixed(2)}%, 0)\`;
          titleEl.style.opacity = titleP.toFixed(3);
        }

        const pushIn = easeInOutCubic((t - 0.95) / 0.85);
        const pullBack = easeInOutCubic((t - 4.65) / 0.85);
        const zoomMax = CFG.isPortrait ? 1.52 : 1.72;
        const activeZoom = lerp(1, zoomMax, pushIn) - (zoomMax - 1) * pullBack;
        const rx = lerp(8, 0, enterP);
        const ry = lerp(-9, 0, enterP);

        const hudPt = applyCamera(activeZoom, rx, ry);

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

        if (kpiEl) {
          const countP = easeOutCubic((t - 2.45) / 1.3);
          const val = Math.round(lerp(0, 35, countP));
          kpiEl.textContent = \`-\${val}%\`;
        }

        if (afterEl && dividerEl) {
          const wipeP = easeInOutCubic((t - 2.25) / 1.05);
          const pct = (1 - wipeP) * 100;
          afterEl.style.clipPath = \`inset(0 \${pct.toFixed(2)}% 0 0)\`;
          const stageW = afterEl.parentElement ? afterEl.parentElement.clientWidth : 900;
          dividerEl.style.transform = \`translate3d(\${(wipeP * stageW).toFixed(2)}px, 0, 0)\`;
        }

        if (tourTrackEl) {
          const step1 = easeInOutCubic((t - 1.75) / 0.55);
          const step2 = easeInOutCubic((t - 3.20) / 0.55);
          const stride = CFG.isPortrait ? 812 : 652;
          const shiftX = -(step1 + step2) * stride;
          tourTrackEl.style.transform = \`translate3d(\${shiftX.toFixed(2)}px, 0, 0)\`;
        }

        // Bezier cursor arc + click ripple on Layer 4 (only for interactive UI scenes with CFG.showCursor)
        if (CFG.showCursor) {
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
            rippleStageX = ctaEl.offsetLeft + ctaEl.offsetWidth * 0.5;
            rippleStageY = ctaEl.offsetTop + ctaEl.offsetHeight * 0.5;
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
          cursorEl.style.opacity = '0';
          rippleEl.style.opacity = '0';
        }

        // Floating Callout + SVG leader draw
        const callP = easeOutCubic((t - 2.85) / 0.45) * (1 - easeOutCubic((t - 4.55) / 0.3));
        const pillX = clamp(hudPt.x - (CFG.isPortrait ? 180 : 120), CFG.safeZone.xMin, CFG.safeZone.xMax - 300);
        const pillY = clamp(hudPt.y - 160, CFG.safeZone.yMin, CFG.safeZone.yMax - 80);
        calloutPillEl.style.opacity = callP.toFixed(3);
        calloutPillEl.style.transform = \`translate3d(\${pillX.toFixed(2)}px, \${(pillY + (1 - callP) * 18).toFixed(2)}px, 0) scale(\${(0.92 + 0.08 * callP).toFixed(4)})\`;
        calloutLineEl.setAttribute('d', \`M \${hudPt.x.toFixed(1)} \${hudPt.y.toFixed(1)} L \${(pillX + 120).toFixed(1)} \${(pillY + 46).toFixed(1)}\`);
        calloutLineEl.style.strokeDashoffset = (320 * (1 - callP)).toFixed(1);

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
        const proxy = { t: 0 };
        const tl = window.gsap.timeline({ paused: true });
        tl.fromTo(proxy, { t: 0 }, { t: CFG.durationSec, duration: CFG.durationSec, ease: 'none', onUpdate: () => applyFrameAt(proxy.t) }, 0);
        registered = tl;
      }

      window.__timelines = window.__timelines || {};
      window.__timelines[CFG.compositionId] = registered;
      window.__seekAsync = async (sec) => {
        if (typeof registered.seek === 'function') registered.seek(sec);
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
    durationSec: dur,
    fps: safeFps,
    sfxCues,
    html,
  };
}

function buildArchetypeMarkup(arch, { title, subtitle }) {
  if (arch === 'before-after') {
    return `      <section id="ui-shell" class="ui-shell">
        <div class="window-bar">
          <div class="dots"><span class="dot active"></span><span class="dot"></span><span class="dot"></span></div>
          <span class="badge-chip">BEFORE / AFTER</span>
        </div>
        <div class="title-mask"><h1 id="hero-title" class="hero-title">${title}</h1></div>
        <p class="hero-sub">${subtitle}</p>
        <div class="compare-stage">
          <div class="compare-layer compare-before">
            <span class="badge-chip">Legacy Full-File Prompting</span>
            <div class="kpi-value" style="color: #ef4444;">100%</div>
            <div class="kpi-label">Quota burned on heavy context reads</div>
          </div>
          <div id="compare-after" class="compare-layer compare-after">
            <span class="badge-chip">RAM Slice + 3D Router</span>
            <div id="kpi-counter" class="kpi-value">-35%</div>
            <div class="kpi-label">Verified token & quota savings</div>
          </div>
          <div id="compare-divider" class="compare-divider"></div>
        </div>
      </section>`;
  }

  if (arch === 'feature-tour') {
    return `      <section id="ui-shell" class="ui-shell">
        <div class="window-bar">
          <div class="dots"><span class="dot active"></span><span class="dot"></span><span class="dot"></span></div>
          <span class="badge-chip">FEATURE TOUR · WHIP-PAN</span>
        </div>
        <div class="title-mask"><h1 id="hero-title" class="hero-title">${title}</h1></div>
        <p class="hero-sub">${subtitle}</p>
        <div id="tour-track" class="tour-track">
          <article class="tour-card">
            <span class="badge-chip" data-steps="true">01 · 3D Triage</span>
            <div class="kpi-value">S / M / L</div>
            <div class="kpi-label">Automatic depth & model matching</div>
          </article>
          <article class="tour-card">
            <span class="badge-chip" data-steps="true">02 · RAM Slicer</span>
            <div class="kpi-value">&lt;15 ms</div>
            <div class="kpi-label">Zero-disk AST symbol & slice retrieval</div>
          </article>
          <article class="tour-card">
            <span class="badge-chip" data-steps="true">03 · Guardrails</span>
            <div id="kpi-counter" class="kpi-value">-35%</div>
            <div class="kpi-label">Blast-radius protection & quota economy</div>
          </article>
        </div>
      </section>`;
  }

  if (EXTRA_ARCHETYPES.includes(arch)) {
    return buildExtraArchetypeMarkup(arch, { title, subtitle });
  }

  // Default: ui-spotlight
  return `      <section id="ui-shell" class="ui-shell">
        <div id="spotlight-scrim" class="spotlight-scrim"></div>
        <div class="window-bar">
          <div class="dots"><span class="dot active"></span><span class="dot"></span><span class="dot"></span></div>
          <span class="badge-chip">UI SPOTLIGHT · 3D RIG</span>
        </div>
        <div class="title-mask"><h1 id="hero-title" class="hero-title">${title}</h1></div>
        <p class="hero-sub">${subtitle}</p>
        <div class="card-grid">
          <div class="panel-card">
            <span class="badge-chip">Live Telemetry</span>
            <div id="kpi-counter" class="kpi-value">-35%</div>
            <div class="kpi-label">Cloud token & quota reduction</div>
          </div>
          <div class="panel-card">
            <span class="badge-chip">One-Click Action</span>
            <div class="kpi-label">Spring Pop-Out Control</div>
            <button id="cta-btn" class="pop-btn" type="button">
              <span>Enable Autopilot</span>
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
