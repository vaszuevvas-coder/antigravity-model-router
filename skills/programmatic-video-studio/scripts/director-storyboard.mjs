#!/usr/bin/env node
/**
 * @file director-storyboard.mjs
 * @description Unified declarative Storyboard / Director JSON validator, Tier 1/2 cost & 16 GB VRAM
 *   estimator, and dual-aspect (16:9 + 9:16) deterministic HTML + SFX compiler.
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  ARCHETYPES,
  FORMATS,
  buildSyncedMotionSfxCues,
  resolveArchetype,
  resolveFormatSpec,
  resolveThemeSpec,
} from './motion-rig-kit.mjs';
import {
  EXTRA_ARCHETYPES,
  buildExtraArchetypeMarkup,
  getExtraArchetypeCss,
} from './lib/scene-archetypes.mjs';

const __filename = fileURLToPath(import.meta.url);

export const FORMAT_ARCHETYPES = Object.freeze([
  'product-demo',
  'viral-shorts',
  'youtube-essay',
  'cinema-promo',
]);

export const VISUAL_TYPES = Object.freeze([
  'live_ui',
  'motion_graphic',
  'kinetic_type',
  'ai_broll',
]);

export const AESTHETIC_PRESETS = Object.freeze([
  'apple_bento',
  'vox_editorial',
  'webgl_rive_3d',
  'hybrid_broll',
]);

export const TIER2_RATE_USD_PER_SEC = Object.freeze({
  'veo-3.1': 0.40,
  'veo-3.1-fast': 0.15,
  'runway-gen4.5': 0.12,
  kling: 0.14,
  'comfyui-ltx': 0,
  rive: 0,
});

const FORMAT_HOLD_LIMIT_SEC = Object.freeze({
  'viral-shorts': 2.5,
  'product-demo': 3.2,
  'youtube-essay': 4.5,
  'cinema-promo': 3.0,
});

function clamp(val, min, max) {
  return Math.min(max, Math.max(min, val));
}

function round(val, digits = 3) {
  const f = 10 ** digits;
  return Math.round(val * f) / f;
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

function sanitizeOptionalScriptSrc(rawSrc = '') {
  const s = String(rawSrc || '').trim();
  if (!s) return '';
  if (/[\u0000-\u001f\u007f]/.test(s)) return '';
  const normalized = s.replace(/[\u0000-\u0020]+/g, '');
  if (/^(?:javascript|data|vbscript|file):/i.test(normalized)) return '';
  if (/^[a-z][a-z0-9+.-]*:/i.test(normalized) && !/^https?:\/\//i.test(normalized)) return '';
  return s;
}

function isLtxFrameCompliant(frames) {
  if (frames < 9) return false;
  return (frames - 1) % 8 === 0;
}

/**
 * Generates a ready-to-compile multi-beat sample Storyboard JSON for any of the 4 formats.
 * @param {string} [formatArchetype='viral-shorts']
 * @returns {object}
 */
export function createSampleStoryboard(formatArchetype = 'viral-shorts') {
  const raw = buildRawSampleStoryboard(formatArchetype);
  const norm = normalizeStoryboardIr(raw);
  return norm.ok && norm.storyboard ? norm.storyboard : raw;
}

function buildRawSampleStoryboard(formatArchetype = 'viral-shorts') {
  const fmtArch = FORMAT_ARCHETYPES.includes(formatArchetype) ? formatArchetype : 'viral-shorts';

  if (fmtArch === 'youtube-essay') {
    return {
      meta: {
        id: 'essay-ram-architecture',
        title: 'Почему 90% контекста ИИ сгорает зря',
        formatArchetype: 'youtube-essay',
        aesthetic: 'vox_editorial',
        theme: 'tactile-editorial-2026',
        fps: 30,
      },
      voiceover: {
        language: 'ru',
        targetWps: 2.2,
        script: 'Каждый запрос без среза тянет тысячи лишних строк. Но граф в памяти выделяет точную функцию за миллисекунду.',
      },
      beats: [
        {
          id: 'hook-contradiction',
          archetype: 'apple-bento-morph',
          durationSec: 2.8,
          title: '90% контекста — шум',
          subtitle: 'Почему большие файлы тормозят агента',
          visualMetaphor: 'Bento-плитка сжимает массивный файл до 1 активного узла',
          targetXNorm: 0.42,
          targetYNorm: 0.48,
          zoom: 1.35,
          rotateX: 4,
          rotateY: -4,
          tier: 'tier1',
          transition: { type: 'j-cut', audioLeadMs: 320, audioTailMs: 0 },
          sfx: [{ offsetSec: 0.05, type: 'scene_impact', label: 'essay_open' }],
          broll: { provider: 'none', durationSec: 0, src: '', prompt: '' },
        },
        {
          id: 'map-trajectory',
          archetype: 'editorial-doc-map',
          durationSec: 3.6,
          title: 'Маршрут через RAM-индекс',
          subtitle: 'BM25F + векторный поиск без диска',
          visualMetaphor: 'Трёхслойная параллакс-карта с прорисовкой маршрута к целевому символу',
          targetXNorm: 0.68,
          targetYNorm: 0.44,
          zoom: 1.48,
          rotateX: 0,
          rotateY: 0,
          tier: 'tier1',
          transition: { type: 'match-cut', audioLeadMs: 0, audioTailMs: 280 },
          sfx: [{ offsetSec: 0.65, type: 'callout_reveal', label: 'map_route_draw' }],
          broll: { provider: 'none', durationSec: 0, src: '', prompt: '' },
        },
        {
          id: 'payoff-metrics',
          archetype: 'before-after',
          durationSec: 3.0,
          title: 'Экономия квоты на деле',
          subtitle: 'Сравнение полного чтения и AST-среза',
          visualMetaphor: 'Сплит-шторка с одометром сокращения токенов',
          targetXNorm: 0.60,
          targetYNorm: 0.56,
          zoom: 1.4,
          rotateX: 2,
          rotateY: -3,
          tier: 'tier1',
          transition: { type: 'l-cut', audioLeadMs: 0, audioTailMs: 300 },
          sfx: [{ offsetSec: 1.1, type: 'metric_lock', label: 'essay_payoff_lock' }],
          broll: { provider: 'none', durationSec: 0, src: '', prompt: '' },
        },
      ],
    };
  }

  if (fmtArch === 'cinema-promo') {
    return {
      meta: {
        id: 'cinema-shader-promo',
        title: 'The Tunnel Studio Engine',
        formatArchetype: 'cinema-promo',
        aesthetic: 'webgl_rive_3d',
        theme: 'minimal-dark-studio',
        fps: 30,
      },
      voiceover: {
        language: 'ru',
        targetWps: 2.1,
        script: 'Процедурный свет, точная физика и гибридный монтаж без единого сдвига.',
      },
      beats: [
        {
          id: 'shader-intro',
          archetype: 'webgl-shader-stage',
          durationSec: 2.4,
          title: 'Свет по кадру',
          subtitle: 'GLSL #version 300 es на таймлайне',
          visualMetaphor: 'Поле процедурной авроры синхронизируется с uTime',
          targetXNorm: 0.5,
          targetYNorm: 0.5,
          zoom: 1.25,
          rotateX: 5,
          rotateY: -6,
          tier: 'tier1',
          transition: { type: 'j-cut', audioLeadMs: 350, audioTailMs: 0 },
          sfx: [{ offsetSec: 0.05, type: 'scene_impact', label: 'cinema_sub_hit' }],
          broll: { provider: 'none', durationSec: 0, src: '', prompt: '' },
        },
        {
          id: 'bento-craft',
          archetype: 'apple-bento-morph',
          durationSec: 2.5,
          title: '12 принципов в коде',
          subtitle: 'Упругость, подготовка и оптический блюр',
          visualMetaphor: 'Бенто-плитки выезжают каскадом с пружинным перелётом',
          targetXNorm: 0.64,
          targetYNorm: 0.55,
          zoom: 1.5,
          rotateX: 3,
          rotateY: -4,
          tier: 'tier1',
          transition: { type: 'whip-pan', audioLeadMs: 0, audioTailMs: 0 },
          sfx: [{ offsetSec: 0.4, type: 'pop_out', label: 'bento_spring_pop' }],
          broll: { provider: 'none', durationSec: 0, src: '', prompt: '' },
        },
        {
          id: 'hybrid-outro',
          archetype: 'hybrid-broll-overlay',
          durationSec: 2.6,
          title: 'Чистый финальный кадр',
          subtitle: 'Векторный HUD поверх видеоподложки',
          visualMetaphor: 'Видеопоток под матовым затемнением с чётким типографическим замком',
          targetXNorm: 0.52,
          targetYNorm: 0.58,
          zoom: 1.32,
          rotateX: 0,
          rotateY: 0,
          tier: 'tier1',
          transition: { type: 'l-cut', audioLeadMs: 0, audioTailMs: 320 },
          sfx: [{ offsetSec: 1.2, type: 'metric_lock', label: 'cinema_lock' }],
          broll: { provider: 'none', durationSec: 0, src: '', prompt: '' },
        },
      ],
    };
  }

  if (fmtArch === 'product-demo') {
    return {
      meta: {
        id: 'product-demo-autopilot',
        title: 'AI Autopilot Live Demo',
        formatArchetype: 'product-demo',
        aesthetic: 'apple_bento',
        theme: 'clean-editorial',
        cleanCanvas: true,
        fps: 30,
      },
      voiceover: {
        language: 'ru',
        targetWps: 2.2,
        script: 'Выбирайте нужную модель до старта правок, фокусируйтесь на живом интерфейсе и экономьте треть квоты.',
      },
      beats: [
        {
          id: 'live-capture-triage',
          archetype: 'live-ui-capture',
          contentType: 'live_ui',
          durationSec: 2.4,
          title: 'Живой 3D-триаж',
          subtitle: 'Оценка охвата и риска до первой правки',
          visualMetaphor: 'Камера плавно наезжает на панель выбора модели в интерфейсе',
          eyebrow: 'Живой интерфейс',
          focusRect: { x: 0.16, y: 0.18, w: 0.62, h: 0.56 },
          targetXNorm: 0.48,
          targetYNorm: 0.48,
          zoom: 1.42,
          rotateX: 2,
          rotateY: -3,
          tier: 'tier1',
          transition: { type: 'j-cut', audioLeadMs: 280, audioTailMs: 0 },
          sfx: [{ offsetSec: 0.05, type: 'scene_impact', label: 'demo_open' }],
          broll: { provider: 'none', durationSec: 0, src: '', prompt: '' },
        },
        {
          id: 'spotlight-cta',
          archetype: 'ui-spotlight',
          contentType: 'live_ui',
          durationSec: 2.4,
          title: 'Запуск в один клик',
          subtitle: 'Подбор модели по сложности кода',
          visualMetaphor: 'Фокус камеры приближает кнопку запуска с пружинным откликом',
          ctaLabel: 'Запустить триаж',
          metrics: [{ label: 'Сокращение токенов', value: '-35%' }],
          targetXNorm: 0.62,
          targetYNorm: 0.56,
          zoom: 1.55,
          rotateX: 5,
          rotateY: -6,
          tier: 'tier1',
          transition: { type: 'cross-scale', audioLeadMs: 0, audioTailMs: 0 },
          sfx: [{ offsetSec: 0.85, type: 'cursor_click', label: 'demo_click' }],
          broll: { provider: 'none', durationSec: 0, src: '', prompt: '' },
        },
        {
          id: 'tour-steps',
          archetype: 'feature-tour',
          contentType: 'motion_graphic',
          durationSec: 2.4,
          title: 'Три шага проверки',
          subtitle: 'Триаж, срез и защита контрактов',
          visualMetaphor: 'Горизонтальный пролёт камеры по карточкам возможностей',
          cards: [
            { value: 'S / M / L', label: 'Точный выбор глубины' },
            { value: '<15 мс', label: 'Поиск символов в RAM' },
            { value: '0 ошибок', label: 'Проверка контрактов' },
          ],
          targetXNorm: 0.5,
          targetYNorm: 0.54,
          zoom: 1.38,
          rotateX: 0,
          rotateY: 0,
          tier: 'tier1',
          transition: { type: 'whip-pan', audioLeadMs: 0, audioTailMs: 0 },
          sfx: [{ offsetSec: 0.85, type: 'whip_pan', label: 'demo_pan' }],
          broll: { provider: 'none', durationSec: 0, src: '', prompt: '' },
        },
        {
          id: 'savings-proof',
          archetype: 'before-after',
          contentType: 'motion_graphic',
          durationSec: 1.8,
          title: 'До и после среза',
          subtitle: 'Минус 35% расхода без потерь',
          visualMetaphor: 'Шторка сравнения с одометром экономии токенов',
          compare: {
            beforeLabel: 'Полные файлы',
            beforeValue: '100%',
            afterLabel: 'Точечный срез',
            afterValue: '-35%',
          },
          targetXNorm: 0.65,
          targetYNorm: 0.55,
          zoom: 1.42,
          rotateX: 0,
          rotateY: 0,
          tier: 'tier1',
          transition: { type: 'directional-wipe', audioLeadMs: 0, audioTailMs: 0 },
          sfx: [{ offsetSec: 0.75, type: 'flip_morph', label: 'demo_wipe' }],
          broll: { provider: 'none', durationSec: 0, src: '', prompt: '' },
        },
        {
          id: 'kinetic-summary',
          archetype: 'frameless-kinetic',
          contentType: 'kinetic_type',
          durationSec: 1.6,
          title: 'Чистый результат',
          subtitle: 'Быстрый пилот без лишних затрат',
          visualMetaphor: 'Крупная типографика фиксирует ключевую метрику',
          metrics: [{ label: 'Экономия квоты', value: '-35%' }],
          targetXNorm: 0.5,
          targetYNorm: 0.5,
          zoom: 1.15,
          rotateX: 0,
          rotateY: 0,
          tier: 'tier1',
          transition: { type: 'l-cut', audioLeadMs: 0, audioTailMs: 300 },
          sfx: [{ offsetSec: 0.55, type: 'metric_lock', label: 'demo_kpi_lock' }],
          broll: { provider: 'none', durationSec: 0, src: '', prompt: '' },
        },
      ],
    };
  }

  // Default: viral-shorts
  return {
    meta: {
      id: 'shorts-hook-loop',
      title: 'Не сжигай квоту вслепую',
      formatArchetype: 'viral-shorts',
      aesthetic: 'apple_bento',
      theme: 'minimal-dark-studio',
      fps: 30,
    },
    voiceover: {
      language: 'ru',
      targetWps: 2.2,
      script: 'Хватит читать весь файл целиком. Точный срез из памяти экономит треть квоты.',
    },
    beats: [
      {
        id: 'hook-01',
        archetype: 'apple-bento-morph',
        durationSec: 2.0,
        title: 'Стоп: лишние 3000 строк',
        subtitle: 'Почему контекст сгорает за 2 минуты',
        visualMetaphor: 'Крупный бенто-блок вспыхивает на контрасте и сжимает лишний код',
        targetXNorm: 0.55,
        targetYNorm: 0.48,
        zoom: 1.48,
        rotateX: 5,
        rotateY: -5,
        tier: 'tier1',
        transition: { type: 'j-cut', audioLeadMs: 280, audioTailMs: 0 },
        sfx: [{ offsetSec: 0.05, type: 'scene_impact', label: 'shorts_hook_hit' }],
        broll: { provider: 'none', durationSec: 0, src: '', prompt: '' },
      },
      {
        id: 'proof-02',
        archetype: 'before-after',
        durationSec: 2.2,
        title: 'Срез за 1 миллисекунду',
        subtitle: 'Только нужная функция в промпте',
        visualMetaphor: 'Шторка делит старый подход и RAM-срез с падением счётчика до -35%',
        targetXNorm: 0.60,
        targetYNorm: 0.52,
        zoom: 1.54,
        rotateX: 0,
        rotateY: 0,
        tier: 'tier1',
        transition: { type: 'match-cut', audioLeadMs: 0, audioTailMs: 0 },
        sfx: [{ offsetSec: 0.75, type: 'flip_morph', label: 'shorts_wipe' }],
        broll: { provider: 'none', durationSec: 0, src: '', prompt: '' },
      },
      {
        id: 'loop-03',
        archetype: 'ui-spotlight',
        durationSec: 2.2,
        title: 'Переключение в один клик',
        subtitle: 'Бесшовный возврат к старту петли',
        visualMetaphor: 'Кнопка автопилота всплывает в спотлайте и плавно возвращает камеру в 0.0s',
        targetXNorm: 0.58,
        targetYNorm: 0.54,
        zoom: 1.45,
        rotateX: 3,
        rotateY: -4,
        tier: 'tier1',
        transition: { type: 'l-cut', audioLeadMs: 0, audioTailMs: 260 },
        sfx: [{ offsetSec: 0.95, type: 'cursor_click', label: 'shorts_cta_click' }],
        broll: { provider: 'none', durationSec: 0, src: '', prompt: '' },
      },
    ],
  };
}

function inferBeatContentType(beat = {}) {
  const explicit = String(beat?.visualType || beat?.contentType || '').trim().toLowerCase();
  if (explicit === 'live_ui' || explicit === 'motion_graphic' || explicit === 'kinetic_type' || explicit === 'ai_broll') {
    return explicit;
  }
  if (beat?.broll?.provider && beat.broll.provider !== 'none') {
    return 'ai_broll';
  }
  const arch = resolveArchetype(beat?.archetype || 'ui-spotlight');
  if (arch === 'live-ui-capture' || arch === 'ui-spotlight' || String(beat?.mediaSrc || '').trim()) {
    return 'live_ui';
  }
  if (arch === 'frameless-kinetic' || arch === 'editorial-callout-board') {
    return 'kinetic_type';
  }
  return 'motion_graphic';
}

function inferDefaultCameraMove(beat = {}) {
  const raw = String(beat?.cameraMove || '').trim();
  if (raw) return raw;
  const z = Number(beat?.zoom);
  const rx = Number(beat?.rotateX) || 0;
  const ry = Number(beat?.rotateY) || 0;
  const tr = String(beat?.transition?.type || '').toLowerCase();
  if (tr === 'whip-pan') return 'whip_pan';
  if (rx !== 0 || ry !== 0) return 'tilt_3d';
  if (Number.isFinite(z) && z > 1.05) return 'focus_zoom';
  if (beat?.focusRect) return 'focus_zoom';
  return 'drift';
}

/**
 * Splits voiceover or caption text into short 2-4 word phrases for 9:16 readability.
 * @param {string} text
 * @param {{ maxWords?: number }} [options]
 * @returns {string[]}
 */
export function chunkShortSubtitles(text = '', { maxWords = 4 } = {}) {
  const cap = clamp(Math.round(Number(maxWords) || 4), 2, 4);
  const words = String(text || '').trim().split(/\s+/).filter(Boolean);
  if (words.length === 0) return [];
  if (words.length <= cap) return [words.join(' ')];

  const chunks = [];
  let i = 0;
  while (i < words.length) {
    const remaining = words.length - i;
    let take = Math.min(cap, remaining);
    if (remaining > cap && remaining - cap === 1) {
      take = Math.max(2, cap - 1);
    }
    chunks.push(words.slice(i, i + take).join(' '));
    i += take;
  }
  return chunks;
}

/**
 * Normalizes a storyboard object with either canonical `scenes[]` or legacy `beats[]`
 * into a unified Storyboard IR containing synchronized `scenes[]` and `beats[]`.
 * @param {object} storyboard
 */
export function normalizeStoryboardIr(storyboard = {}) {
  if (!storyboard || typeof storyboard !== 'object' || Array.isArray(storyboard)) {
    return {
      ok: false,
      error: 'raw_prompt_single_pass_forbidden',
      storyboard: null,
    };
  }
  const hasRawPromptOnly =
    Boolean(String(storyboard.prompt || storyboard.rawPrompt || '').trim()) &&
    (!Array.isArray(storyboard.scenes) || storyboard.scenes.length === 0) &&
    (!Array.isArray(storyboard.beats) || storyboard.beats.length === 0);
  if (hasRawPromptOnly) {
    return {
      ok: false,
      error: 'raw_prompt_single_pass_forbidden',
      storyboard: null,
    };
  }

  const meta = storyboard.meta && typeof storyboard.meta === 'object' ? { ...storyboard.meta } : {};
  const defaultFmt = meta.format && FORMATS[meta.format]
    ? meta.format
    : (meta.formatArchetype === 'viral-shorts' ? '9:16' : '16:9');
  const rawList = Array.isArray(storyboard.scenes) && storyboard.scenes.length > 0
    ? storyboard.scenes
    : (Array.isArray(storyboard.beats) ? storyboard.beats : []);

  let cursor = 0;
  const normalizedScenes = rawList.map((item, idx) => {
    const s = item && typeof item === 'object' ? { ...item } : {};
    const dur = Number(s.durationSec);
    const safeDur = Number.isFinite(dur) && dur > 0 ? round(dur, 3) : 2.0;
    const explicitStart = Number(s.startSec);
    const startSec = Number.isFinite(explicitStart) && explicitStart >= 0 ? round(explicitStart, 3) : round(cursor, 3);
    cursor = Math.max(cursor + safeDur, startSec + safeDur);

    const visualTypeRaw = String(s.visualType || s.contentType || '').trim().toLowerCase();
    const visualType = visualTypeRaw || inferBeatContentType(s);
    const fmt = s.format && FORMATS[s.format] ? s.format : defaultFmt;
    const rawSfx = Array.isArray(s.sfxCues) && s.sfxCues.length > 0
      ? s.sfxCues
      : (Array.isArray(s.sfx) ? s.sfx : []);
    const sfxCues = rawSfx.map((cue, cIdx) => {
      if (typeof cue === 'string') {
        return { offsetSec: round(cIdx * 0.4, 3), type: cue, kind: cue, label: `${s.id || `scene-${idx}`}_${cIdx}` };
      }
      const hasOffset = cue?.offsetSec !== undefined && cue?.offsetSec !== null && cue?.offsetSec !== '' && Number.isFinite(Number(cue.offsetSec));
      const hasTime = cue?.timeSec !== undefined && cue?.timeSec !== null && cue?.timeSec !== '' && Number.isFinite(Number(cue.timeSec));
      return {
        offsetSec: hasOffset
          ? Math.max(0, Number(cue.offsetSec))
          : (hasTime ? round(Math.max(0, Number(cue.timeSec) - startSec), 3) : 0),
        type: String(cue?.type || cue?.kind || 'pop_out'),
        kind: cue?.kind ? String(cue.kind) : undefined,
        label: String(cue?.label || `${s.id || `scene-${idx}`}_${cIdx}`),
      };
    });

    const onScreenText = String(s.onScreenText ?? s.title ?? '').trim();
    const voiceoverText = String(s.voiceoverText ?? '').trim();
    const cameraMove = inferDefaultCameraMove(s);
    const defaultArch = visualType === 'ai_broll'
      ? 'hybrid-broll-overlay'
      : (visualType === 'kinetic_type' ? 'frameless-kinetic' : (visualType === 'live_ui' ? 'live-ui-capture' : 'apple-bento-morph'));

    return {
      ...s,
      id: String(s.id || `scene-${idx + 1}`),
      startSec,
      durationSec: Number.isFinite(dur) ? dur : safeDur,
      format: fmt,
      visualType,
      contentType: s.contentType || (visualType === 'ai_broll' ? 'motion_graphic' : visualType),
      archetype: s.archetype || defaultArch,
      cameraMove,
      onScreenText,
      title: String(s.title ?? onScreenText),
      voiceoverText,
      sfxCues,
      sfx: sfxCues,
    };
  });

  return {
    ok: true,
    storyboard: {
      ...storyboard,
      meta: {
        ...meta,
        format: defaultFmt,
      },
      scenes: normalizedScenes,
      beats: normalizedScenes,
    },
  };
}

/**
 * Validates Storyboard JSON structure, visual metaphors, retention beat budgets, and VO atempo <= 1.02.
 * @param {object} storyboard
 * @param {{ strict?: boolean }} [options]
 */
export function validateStoryboard(storyboard = {}, options = {}) {
  const strict = Boolean(options && typeof options === 'object' && options.strict);
  const errors = [];
  const warnings = [];
  const pushRuleIssue = (issue) => {
    if (strict) errors.push(issue);
    else warnings.push(issue);
  };

  const normRes = normalizeStoryboardIr(storyboard);
  if (!normRes.ok || !normRes.storyboard) {
    return {
      ok: false,
      strict,
      errors: [{
        code: normRes.error || 'invalid_storyboard',
        message: 'Single-pass render from a raw prompt is forbidden; provide structured storyboard.json with scenes[]/beats[].',
      }],
      warnings,
      metrics: { totalDurationSec: 0, beatCount: 0, sceneCount: 0, wordCount: 0, estimatedWps: 0, estimatedAtempo: 1 },
    };
  }

  const normBoard = normRes.storyboard;
  const meta = normBoard.meta && typeof normBoard.meta === 'object' ? normBoard.meta : {};
  const formatArchetype = FORMAT_ARCHETYPES.includes(meta.formatArchetype) ? meta.formatArchetype : 'product-demo';
  if (!String(meta.id || '').trim()) {
    errors.push({ code: 'missing_meta_id', message: 'meta.id is required.' });
  }

  const beats = Array.isArray(normBoard.scenes) ? normBoard.scenes : [];
  if (beats.length === 0) {
    errors.push({ code: 'empty_beats', message: 'scenes[] / beats[] must contain at least one scene.' });
  }

  const holdLimit = FORMAT_HOLD_LIMIT_SEC[formatArchetype] || 3.2;
  let totalDurationSec = 0;
  const contentDurations = { live_ui: 0, motion_graphic: 0, kinetic_type: 0, ai_broll: 0 };
  let prevSig = '';
  let stagnationStreak = 0;
  let stagnationReported = false;
  let staticSlideshowBeats = 0;

  beats.forEach((beat, idx) => {
    const dur = Number(beat?.durationSec);
    if (!Number.isFinite(dur) || dur <= 0) {
      errors.push({ code: 'invalid_beat_duration', beatIndex: idx, message: `Beat #${idx} must have positive durationSec.` });
      return;
    }
    totalDurationSec += dur;
    const vType = inferBeatContentType(beat);
    contentDurations[vType] = (contentDurations[vType] || 0) + dur;

    const beatArch = resolveArchetype(beat?.archetype || 'ui-spotlight');
    const camMove = String(beat?.cameraMove || '').toLowerCase();
    const hasStaticMedia = /\.(?:png|jpe?g|webp|bmp)(?:[?#].*)?$/i.test(String(beat?.mediaSrc || beat?.broll?.src || ''));

    // Reject slow logo splashes or passive hooks in 0.0-2.5s
    if (idx === 0) {
      const hookSig = `${String(beat?.id || '')} ${camMove} ${String(beat?.visualType || '')}`;
      if (beat?.introLogoSplash === true || beat?.visualType === 'logo_intro' || /^(?:logo[-_\s]?(?:intro|splash)|slow[-_\s]?intro)$/i.test(hookSig.trim())) {
        errors.push({
          code: 'opening-hook-missing',
          beatIndex: 0,
          beatId: beat?.id || 'scene-1',
          message: 'Scene 0.0-2.5s must open mid-action with a hook; slow logo intros/splash screens are forbidden.',
        });
      } else if (camMove === 'none' && Number(beat?.zoom ?? 1.0) <= 1.02 && !Number(beat?.rotateX) && !Number(beat?.rotateY)) {
        pushRuleIssue({
          code: 'opening-hook-missing',
          beatIndex: 0,
          beatId: beat?.id || 'scene-1',
          message: 'Opening scene (0.0-2.5s) lacks active camera motion or hook.',
        });
      }
    }

    // Reject static screenshot slideshows
    if (beat?.visualType === 'static_slideshow') {
      errors.push({
        code: 'static-screenshot-slideshow',
        beatIndex: idx,
        beatId: beat?.id || `scene-${idx + 1}`,
        message: 'Static screenshot slideshows are forbidden; use live_ui interactions or bespoke motion_graphic.',
      });
    } else if (hasStaticMedia && camMove === 'none' && Number(beat?.zoom ?? 1.0) <= 1.02) {
      staticSlideshowBeats += 1;
    }

    // Visual accent cadence (1.5-2.2s): long scenes without camera motion or internal accents fail
    const accents = Array.isArray(beat?.accentTimestampsSec) ? beat.accentTimestampsSec : [];
    const sfxOffsets = Array.isArray(beat?.sfxCues) ? beat.sfxCues : [];
    const isPassiveCam = camMove === 'none' || (Number(beat?.zoom ?? 1.2) <= 1.02 && !Number(beat?.rotateX) && !Number(beat?.rotateY) && !beat?.focusRect);
    if (dur > 2.2 && isPassiveCam && accents.length === 0 && sfxOffsets.length < 2) {
      pushRuleIssue({
        code: 'visual-accent-cadence-violation',
        beatIndex: idx,
        beatId: beat?.id || `scene-${idx + 1}`,
        message: `Scene #${idx + 1} (${dur}s) exceeds 2.2s visual accent cadence without camera motion or internal accents.`,
      });
    }

    // Generative AI B-roll guardrail: background-only, never render small UI or text via T2V/I2V
    const hasAiBroll = vType === 'ai_broll' || (beat?.broll?.provider && beat.broll.provider !== 'none');
    if (hasAiBroll) {
      const bPrompt = String(beat?.broll?.prompt || '');
      if (beat?.broll?.renderUiText === true || /\b(?:render\s+text|small\s+text|ui\s+screenshot|dashboard\s+text|subtitles|typography)\b/i.test(bPrompt)) {
        errors.push({
          code: 'ai-broll-ui-text-forbidden',
          beatIndex: idx,
          beatId: beat?.id || `scene-${idx + 1}`,
          message: 'Never trust generative AI video (ai_broll) to render small text or UI; keep AI clips background-only and overlay DOM/SVG text.',
        });
      }
    }

    // 9:16 Safe-Zone & 2-4 word subtitle chunk checks
    const beatFmt = beat?.format || (formatArchetype === 'viral-shorts' ? '9:16' : '16:9');
    if (beatFmt === '9:16') {
      if (beat?.layoutBox && typeof beat.layoutBox === 'object') {
        const bx = Number(beat.layoutBox.x) || 0;
        const by = Number(beat.layoutBox.y) || 0;
        const bw = Number(beat.layoutBox.width) || 0;
        const bh = Number(beat.layoutBox.height) || 0;
        const sz = FORMATS['9:16'].safeZone;
        if (bx < sz.xMin || by < sz.yMin || bx + bw > sz.xMax || by + bh > sz.yMax) {
          errors.push({
            code: 'safe-zone-9x16-violation',
            beatIndex: idx,
            beatId: beat?.id || `scene-${idx + 1}`,
            message: `9:16 scene #${idx + 1} layoutBox (${bx},${by},${bw}x${bh}) violates safeZone (${sz.xMin}..${sz.xMax}, ${sz.yMin}..${sz.yMax}).`,
          });
        }
      }
      if (Array.isArray(beat?.subtitleChunks)) {
        const longChunk = beat.subtitleChunks.find((c) => String(c || '').trim().split(/\s+/).filter(Boolean).length > 4);
        if (longChunk) {
          pushRuleIssue({
            code: 'shorts-subtitle-word-limit',
            beatIndex: idx,
            beatId: beat?.id || `scene-${idx + 1}`,
            message: `9:16 subtitle phrase exceeds 4 words ("${longChunk}"); split into 2-4 word phrases.`,
          });
        }
      }
    }

    const camSig = [
      beatArch,
      Number(beat?.zoom ?? 1.35).toFixed(2),
      Number(beat?.rotateX ?? 0).toFixed(1),
      Number(beat?.rotateY ?? 0).toFixed(1),
      String(beat?.transition?.type || 'cut').toLowerCase(),
      JSON.stringify(beat?.focusRect || null),
    ].join('|');
    if (camSig === prevSig) {
      stagnationStreak += 1;
      if (stagnationStreak >= 3 && !stagnationReported) {
        stagnationReported = true;
        pushRuleIssue({
          code: 'slideshow-stagnation',
          beatIndex: idx,
          beatId: beat?.id || `beat-${idx}`,
          message: `3+ consecutive beats share identical archetype & camera motion (${beatArch}); vary archetype or camera trajectory.`,
        });
      }
    } else {
      prevSig = camSig;
      stagnationStreak = 1;
    }

    if (!String(beat?.visualMetaphor || '').trim() && !String(beat?.cameraMove || '').trim()) {
      warnings.push({
        code: 'missing-visual-metaphor',
        beatIndex: idx,
        beatId: beat?.id || `beat-${idx}`,
        message: `Beat #${idx} lacks visualMetaphor; add a visual mechanism instead of text-wall slides.`,
      });
    } else if (!String(beat?.visualMetaphor || '').trim() && !Array.isArray(storyboard?.scenes)) {
      warnings.push({
        code: 'missing-visual-metaphor',
        beatIndex: idx,
        beatId: beat?.id || `beat-${idx}`,
        message: `Beat #${idx} lacks visualMetaphor; add a visual mechanism instead of text-wall slides.`,
      });
    }

    if (dur > holdLimit) {
      pushRuleIssue({
        code: 'retention-beat-too-long',
        beatIndex: idx,
        beatId: beat?.id || `beat-${idx}`,
        message: `Beat #${idx} (${dur}s) exceeds ${formatArchetype} hold budget (${holdLimit}s); split beat or add internal camera moves.`,
      });
    }
  });

  if (staticSlideshowBeats >= 2 || (beats.length > 0 && staticSlideshowBeats === beats.length)) {
    pushRuleIssue({
      code: 'static-screenshot-slideshow',
      message: 'Composition relies on static screenshots without motion; use live UI interaction or dynamic motion graphics.',
    });
  }

  const contentMix = totalDurationSec > 0
    ? {
        live_ui: round(contentDurations.live_ui / totalDurationSec, 3),
        motion_graphic: round((contentDurations.motion_graphic + (contentDurations.ai_broll || 0)) / totalDurationSec, 3),
        kinetic_type: round(contentDurations.kinetic_type / totalDurationSec, 3),
      }
    : { live_ui: 0, motion_graphic: 0, kinetic_type: 0 };

  if (formatArchetype === 'product-demo' && beats.length >= 3 && totalDurationSec > 0) {
    if (contentMix.live_ui < 0.4 || contentMix.motion_graphic < 0.35 || contentMix.kinetic_type > 0.25) {
      pushRuleIssue({
        code: 'product-demo-balance-violation',
        message:
          `product-demo mix (${Math.round(contentMix.live_ui * 100)}% live_ui / ${Math.round(contentMix.motion_graphic * 100)}% motion_graphic / ${Math.round(contentMix.kinetic_type * 100)}% kinetic_type) ` +
          'violates >=40% live_ui, >=35% motion_graphic, <=25% kinetic_type balance.',
      });
    }
  }

  const vo = normBoard.voiceover && typeof normBoard.voiceover === 'object' ? normBoard.voiceover : {};
  const sceneVoiceScript = beats.map((b) => b.voiceoverText).filter(Boolean).join(' ');
  const scriptText = String(vo.script || sceneVoiceScript || '').trim();
  const words = scriptText ? scriptText.split(/\s+/).filter(Boolean) : [];
  const wordCount = words.length;
  const targetWps = clamp(Number(vo.targetWps) || 2.2, 1.2, 3.6);
  const naturalSpeechSec = wordCount > 0 ? wordCount / targetWps : 0;
  const estimatedWps = totalDurationSec > 0 && wordCount > 0 ? round(wordCount / totalDurationSec, 3) : 0;
  const estimatedAtempo = totalDurationSec > 0 && naturalSpeechSec > 0
    ? round(naturalSpeechSec / totalDurationSec, 3)
    : 1.0;

  if (wordCount > 0 && estimatedAtempo > 1.02) {
    pushRuleIssue({
      code: 'vo-atempo-exceeded',
      message: `Voiceover needs atempo=${estimatedAtempo} (>1.02 WSOLA limit); trim ~${Math.ceil(wordCount - totalDurationSec * targetWps)} words or extend beat duration.`,
    });
  }

  return {
    ok: errors.length === 0,
    strict,
    errors,
    warnings,
    metrics: {
      totalDurationSec: round(totalDurationSec, 3),
      beatCount: beats.length,
      sceneCount: beats.length,
      wordCount,
      estimatedWps,
      estimatedAtempo,
      contentMix,
    },
  };
}

/**
 * Estimates Tier 1 vs Tier 2 cloud USD cost and local 16 GB VRAM constraints for a storyboard.
 * @param {object} storyboard
 */
export function estimateStoryboardCostAndVram(storyboard = {}) {
  const meta = storyboard?.meta && typeof storyboard.meta === 'object' ? storyboard.meta : {};
  const fps = clamp(Math.round(Number(meta.fps) || 30), 12, 120);
  const beats = Array.isArray(storyboard?.scenes) && storyboard.scenes.length > 0
    ? storyboard.scenes
    : (Array.isArray(storyboard?.beats) ? storyboard.beats : []);

  let tier1BeatCount = 0;
  let tier2BeatCount = 0;
  let estimatedCloudUsd = 0;
  let peakLocalVramGb = 0;
  let ollamaPreemptionRequired = false;
  const warnings = [];
  const breakdown = [];

  beats.forEach((beat, idx) => {
    const provider = String(beat?.broll?.provider || 'none').trim().toLowerCase();
    const isTier2 = beat?.tier === 'tier2' || (provider && provider !== 'none');
    if (!isTier2) {
      tier1BeatCount += 1;
      breakdown.push({ beatId: beat?.id || `beat-${idx}`, tier: 'tier1', provider: 'deterministic', usd: 0 });
      return;
    }

    tier2BeatCount += 1;
    const dur = Math.max(0, Number(beat?.broll?.durationSec ?? beat?.durationSec) || 0);
    const rate = TIER2_RATE_USD_PER_SEC[provider] ?? 0;
    const usd = round(dur * rate, 3);
    estimatedCloudUsd = round(estimatedCloudUsd + usd, 3);

    if (provider.includes('comfyui')) {
      peakLocalVramGb = Math.max(peakLocalVramGb, 16);
      ollamaPreemptionRequired = true;
      const frames = Math.round(dur * fps);
      if (!isLtxFrameCompliant(frames)) {
        warnings.push({
          code: 'comfyui-ltx-frame-modulus',
          beatIndex: idx,
          message: `ComfyUI LTX beat #${idx} has ${frames} frames; must obey (N * 8) + 1 (e.g. 25, 49, 73, 97, 121) to prevent 3D VAE OOM on 16 GB VRAM.`,
        });
      }
      warnings.push({
        code: 'ollama-vram-preemption-required',
        beatIndex: idx,
        message: 'Preempt Ollama VRAM via core/gpu/gpu-shared-state.mjs before local ComfyUI video diffusion.',
      });
    }

    breakdown.push({
      beatId: beat?.id || `beat-${idx}`,
      tier: 'tier2',
      provider: provider || 'custom',
      durationSec: dur,
      usd,
    });
  });

  return {
    ok: true,
    tier1BeatCount,
    tier2BeatCount,
    estimatedCloudUsd,
    peakLocalVramGb,
    ollamaPreemptionRequired,
    warnings,
    breakdown,
  };
}

function renderBeatChrome({ cleanCanvas = true, windowChrome = false, eyebrow = '' } = {}) {
  const safeEyebrow = escapeHtml(eyebrow || '');
  if (!cleanCanvas && windowChrome) {
    const chipHtml = safeEyebrow ? `\n          <span class="badge-chip">${safeEyebrow}</span>` : '';
    return `        <div class="window-bar">
          <div class="dots"><span class="dot active"></span><span class="dot"></span><span class="dot"></span></div>${chipHtml}
        </div>\n`;
  }
  return safeEyebrow ? `        <div class="eyebrow-label">${safeEyebrow}</div>\n` : '';
}

function buildStoryboardBeatMarkup(beat, beatIdx, isPortrait, cleanCanvas = true, startSec = 0) {
  const arch = resolveArchetype(beat?.archetype || 'ui-spotlight');
  const title = escapeHtml(beat?.title || '');
  const subtitle = escapeHtml(beat?.subtitle || '');
  const metaphor = escapeHtml(beat?.visualMetaphor || '');
  const brollSrc = beat?.broll?.src || '';
  const beatClean = typeof beat?.cleanCanvas === 'boolean' ? beat.cleanCanvas : cleanCanvas;
  const windowChrome = Boolean(beat?.windowChrome);
  const showCursor = typeof beat?.cursor === 'boolean' ? beat.cursor : arch === 'ui-spotlight';
  const metricList = Array.isArray(beat?.metrics) ? beat.metrics : [];
  const cardList = Array.isArray(beat?.cards) ? beat.cards : [];
  const topChrome = renderBeatChrome({ cleanCanvas: beatClean, windowChrome, eyebrow: beat?.eyebrow || '' });

  let innerHtml = '';
  if (EXTRA_ARCHETYPES.includes(arch)) {
    innerHtml = buildExtraArchetypeMarkup(arch, {
      title,
      subtitle,
      visualMetaphor: metaphor,
      brollSrc,
      mediaSrc: beat?.mediaSrc || '',
      cleanCanvas: beatClean,
      windowChrome,
      eyebrow: beat?.eyebrow || '',
      ctaLabel: beat?.ctaLabel || '',
      showCursor,
      focusRect: beat?.focusRect || null,
      cards: beat?.cards || null,
      metrics: beat?.metrics || null,
      compare: beat?.compare || null,
      chartData: beat?.chartData,
      popups: beat?.popups,
      annotations: beat?.annotations,
    });
  } else if (arch === 'before-after') {
    const cmp = beat?.compare && typeof beat.compare === 'object' ? beat.compare : {};
    const mBefore = metricList[0] || {};
    const mAfter = metricList[1] || {};
    const beforeLabel = escapeHtml(cmp.beforeLabel || mBefore.label || '');
    const beforeValue = escapeHtml(cmp.beforeValue ?? mBefore.value ?? '');
    const beforeDesc = escapeHtml(cmp.beforeDesc || '') || metaphor;
    const afterLabel = escapeHtml(cmp.afterLabel || mAfter.label || '');
    const afterValue = escapeHtml(cmp.afterValue ?? mAfter.value ?? '');
    const afterDesc = escapeHtml(cmp.afterDesc || '') || subtitle;
    innerHtml = `      <section id="ui-shell" class="ui-shell">
${topChrome}        <div class="title-mask"><h1 id="hero-title" class="hero-title">${title}</h1></div>
        ${subtitle ? `<p class="hero-sub">${subtitle}</p>` : ''}
        <div class="compare-stage">
          <div class="compare-layer compare-before">
            ${beforeLabel ? `<span class="badge-chip">${beforeLabel}</span>` : ''}
            ${beforeValue ? `<div class="kpi-value" style="color:#ef4444;">${beforeValue}</div>` : ''}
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
  } else if (arch === 'feature-tour') {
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
          : [{ badge: '', value: title, label: metaphor || subtitle || '' }]);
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
    innerHtml = `      <section id="ui-shell" class="ui-shell">
${topChrome}        <div class="title-mask"><h1 id="hero-title" class="hero-title">${title}</h1></div>
        ${subtitle ? `<p class="hero-sub">${subtitle}</p>` : ''}
        <div id="tour-track" class="tour-track">
${tourHtml}
        </div>
      </section>`;
  } else {
    const m0 = metricList[0] || cardList[0] || {};
    const primaryBadge = escapeHtml(m0?.eyebrow || m0?.badge || '');
    const primaryVal = escapeHtml(m0?.value ?? '');
    const primaryLabel = escapeHtml(m0?.label || '') || metaphor || subtitle;
    const actionCard = cardList[1] || {};
    const actionBadge = escapeHtml(actionCard?.eyebrow || actionCard?.badge || '');
    const actionLabel = escapeHtml(actionCard?.label || '');
    const safeCta = escapeHtml(beat?.ctaLabel || actionCard?.ctaLabel || '') || title;
    innerHtml = `      <section id="ui-shell" class="ui-shell">
        <div id="spotlight-scrim" class="spotlight-scrim"></div>
${topChrome}        <div class="title-mask"><h1 id="hero-title" class="hero-title">${title}</h1></div>
        ${subtitle ? `<p class="hero-sub">${subtitle}</p>` : ''}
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

  // Scope element IDs to data-role attributes so multi-beat documents avoid duplicate IDs
  const scoped = innerHtml.replace(/\bid="([\w-]+)"/g, (_, idVal) => `id="b${beatIdx}-${idVal}" data-role="${idVal}"`);
  return `      <div class="beat-layer" id="beat-layer-${beatIdx}" data-beat-idx="${beatIdx}" data-beat-start="${startSec}" data-archetype="${arch}" data-portrait="${isPortrait ? '1' : '0'}">
${scoped}
      </div>`;
}

function buildSingleTargetHtml(storyboard, formatKey, gsapSrc, sfxCues) {
  const fmt = resolveFormatSpec(formatKey);
  const isPortrait = fmt.id === '9:16';
  const meta = storyboard.meta || {};
  const th = resolveThemeSpec(meta.theme || 'minimal-dark-studio');
  const fps = clamp(Math.round(Number(meta.fps) || 30), 12, 120);
  const safeGsapSrc = sanitizeOptionalScriptSrc(gsapSrc);
  const compId = `${String(meta.id || 'storyboard').replace(/[^a-zA-Z0-9_-]+/g, '-').toLowerCase()}-${isPortrait ? '9x16' : '16x9'}`;
  const defaultCleanCanvas = fmt.id === '16:9' || meta.formatArchetype === 'cinema-promo' || meta.formatArchetype === 'product-demo';
  const cleanCanvas = typeof meta.cleanCanvas === 'boolean' ? meta.cleanCanvas : defaultCleanCanvas;
  const showCaptions = typeof meta.showCaptions === 'boolean' ? meta.showCaptions : !cleanCanvas;
  const showGrid = Boolean(meta.showGrid);
  const bgGridCss = (!cleanCanvas || showGrid) && th.gridLine !== 'transparent'
    ? `background-image: var(--bg-glow),
        linear-gradient(to right, var(--grid-line) 1px, transparent 1px),
        linear-gradient(to bottom, var(--grid-line) 1px, transparent 1px);
      background-size: 100% 100%, 64px 64px, 64px 64px;`
    : 'background-image: var(--bg-glow);';

  let cursorSec = 0;
  const captionCues = [];
  const compiledBeats = (storyboard.beats || []).map((b, idx) => {
    const dur = Math.max(0.2, Number(b?.durationSec) || 2.0);
    const startSec = round(cursorSec, 3);
    cursorSec += dur;
    const txNorm = clamp(Number(b?.targetXNorm ?? 0.56), 0.15, 0.85);
    const tyNorm = clamp(Number(b?.targetYNorm ?? 0.52), 0.18, 0.82);
    const targetX = round(fmt.safeZone.xMin + (fmt.safeZone.xMax - fmt.safeZone.xMin) * txNorm, 1);
    const targetY = round(fmt.safeZone.yMin + (fmt.safeZone.yMax - fmt.safeZone.yMin) * tyNorm, 1);
    const maxZoom = clamp(Number(b?.zoom) || 1.35, 1.0, fmt.maxRecommendedZoom);
    const beatArch = resolveArchetype(b?.archetype || 'ui-spotlight');
    const showCursor = typeof b?.cursor === 'boolean' ? b.cursor : beatArch === 'ui-spotlight';

    const rawCapSrc = String(b?.voiceoverText || b?.onScreenText || b?.title || '').trim();
    const phrases = Array.isArray(b?.subtitleChunks) && b.subtitleChunks.length > 0
      ? b.subtitleChunks.map((p) => String(p || '').trim()).filter(Boolean)
      : chunkShortSubtitles(rawCapSrc, { maxWords: isPortrait ? 4 : 6 });
    if (phrases.length > 0) {
      const sliceDur = dur / phrases.length;
      phrases.forEach((phrase, pIdx) => {
        captionCues.push({
          startSec: round(startSec + pIdx * sliceDur, 3),
          endSec: round(startSec + (pIdx + 1) * sliceDur, 3),
          text: phrase,
        });
      });
    }

    return {
      idx,
      id: String(b?.id || `beat-${idx}`),
      archetype: beatArch,
      showCursor,
      title: String(b?.onScreenText || b?.title || ''),
      startSec,
      durationSec: round(dur, 3),
      endSec: round(cursorSec, 3),
      targetX,
      targetY,
      maxZoom: round(maxZoom, 3),
      rotateX: clamp(Number(b?.rotateX) || 0, -15, 15),
      rotateY: clamp(Number(b?.rotateY) || 0, -15, 15),
      focusRect: b?.focusRect && typeof b.focusRect === 'object' ? b.focusRect : null,
      transitionType: String(b?.transition?.type || 'cross-scale').toLowerCase(),
    };
  });

  const totalDur = round(Math.max(0.5, cursorSec), 3);
  const beatMarkup = (storyboard.beats || [])
    .map((b, idx) => buildStoryboardBeatMarkup(b, idx, isPortrait, cleanCanvas, compiledBeats[idx]?.startSec || 0))
    .join('\n');
  const dataSfxTags = sfxCues
    .map((c) => `      <span data-start="${c.timeSec}" data-sfx="${escapeHtml(c.kind)}" data-label="${escapeHtml(c.label)}"></span>`)
    .join('\n');

  const cfgPayload = {
    compositionId: compId,
    format: fmt.id,
    width: fmt.width,
    height: fmt.height,
    durationSec: totalDur,
    fps,
    isPortrait,
    cleanCanvas,
    safeZone: fmt.safeZone,
    beats: compiledBeats,
    captionCues,
  };

  const initCaptionText = captionCues[0]?.text || compiledBeats[0]?.title || meta.title || compId;
  const captionMarkup = showCaptions
    ? `      <div id="caption-pill" class="caption-pill">${escapeHtml(initCaptionText)}</div>\n`
    : '';

  const optionalGsapTag = safeGsapSrc ? `  <script src="${escapeHtml(safeGsapSrc)}"></script>\n` : '';
  const hasWebglBeat = compiledBeats.some((b) => b.archetype === 'webgl-shader-stage');

  const html = `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <meta name="viewport" content="width=${fmt.width}, initial-scale=1" />
  <title>${escapeHtml(meta.title || compId)} (${fmt.id})</title>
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
    .beat-layer {
      position: absolute;
      inset: 0;
      opacity: 0;
      pointer-events: none;
      will-change: transform, opacity;
    }
    .ui-shell {
      position: absolute;
      left: ${isPortrait ? 64 : 180}px;
      top: ${isPortrait ? 250 : 120}px;
      width: ${isPortrait ? 880 : 1560}px;
      height: ${isPortrait ? 1040 : 800}px;
      border-radius: 28px;
      background: var(--surface);
      border: 1px solid var(--border);
      box-shadow: var(--shadow);
      padding: ${isPortrait ? 34 : 42}px;
      display: flex;
      flex-direction: column;
      gap: 22px;
      overflow: hidden;
    }
    .window-bar {
      display: flex;
      align-items: center;
      justify-content: space-between;
      border-bottom: 1px solid var(--border);
      padding-bottom: 16px;
    }
    .dots { display: flex; gap: 10px; }
    .dot { width: 13px; height: 13px; border-radius: 50%; background: var(--border); }
    .dot.active { background: var(--accent); }
    .badge-chip {
      padding: 8px 16px;
      border-radius: 999px;
      border: 1px solid var(--border);
      background: rgba(255, 255, 255, 0.04);
      font-size: 15px;
      font-weight: 600;
      color: var(--accent);
      display: inline-flex;
      width: fit-content;
    }
    .title-mask { overflow: hidden; }
    .hero-title {
      margin: 0;
      font-size: ${isPortrait ? 56 : 64}px;
      line-height: 1.08;
      font-weight: 800;
      letter-spacing: -0.025em;
    }
    .hero-sub {
      margin: 0;
      font-size: ${isPortrait ? 26 : 28}px;
      color: var(--muted);
    }
    .card-grid {
      display: grid;
      grid-template-columns: ${isPortrait ? '1fr' : '1.15fr 1fr'};
      gap: 24px;
      flex: 1;
    }
    .panel-card {
      border-radius: 20px;
      background: var(--surface-elevated);
      border: 1px solid var(--border);
      padding: 28px;
      display: flex;
      flex-direction: column;
      justify-content: space-between;
    }
    .kpi-value {
      font-size: ${isPortrait ? 60 : 72}px;
      font-weight: 800;
      letter-spacing: -0.03em;
      color: var(--accent);
      font-variant-numeric: tabular-nums;
    }
    .kpi-label { font-size: 21px; color: var(--muted); font-weight: 600; }
    .pop-btn {
      position: relative;
      overflow: hidden;
      border: none;
      border-radius: 18px;
      padding: 20px 30px;
      font-size: 24px;
      font-weight: 700;
      background: var(--accent);
      color: var(--accent-text);
      width: fit-content;
    }
    .pop-btn-sheen {
      position: absolute;
      inset: 0;
      background: linear-gradient(115deg, transparent 30%, rgba(255, 255, 255, 0.52) 50%, transparent 70%);
      transform: translate3d(-120%, 0, 0);
    }
    .spotlight-scrim { position: absolute; inset: 0; background: var(--scrim); opacity: 0; pointer-events: none; z-index: 2; }
    .compare-stage { position: relative; flex: 1; border-radius: 22px; overflow: hidden; border: 1px solid var(--border); }
    .compare-layer { position: absolute; inset: 0; padding: 34px; display: flex; flex-direction: column; justify-content: space-between; }
    .compare-before { background: rgba(239, 68, 68, 0.12); }
    .compare-after { background: var(--surface-elevated); clip-path: inset(0 100% 0 0); }
    .compare-divider { position: absolute; top: 0; bottom: 0; left: 0; width: 4px; background: var(--accent); }
    .tour-track { display: flex; gap: 28px; flex: 1; align-items: stretch; }
    .tour-card { flex: 0 0 ${isPortrait ? 760 : 580}px; border-radius: 22px; background: var(--surface-elevated); border: 1px solid var(--border); padding: 28px; display: flex; flex-direction: column; justify-content: space-between; }
    .click-ripple { position: absolute; left: 0; top: 0; width: 64px; height: 64px; margin: -32px 0 0 -32px; border-radius: 50%; border: 3px solid var(--accent); pointer-events: none; z-index: 20; opacity: 0; }
    .hud-layer { position: absolute; inset: 0; pointer-events: none; z-index: 25; }
    .cursor-wrap { position: absolute; left: 0; top: 0; opacity: 0; will-change: transform, opacity; }
    .caption-pill { position: absolute; left: ${fmt.captionZone.xMin}px; top: ${fmt.captionZone.yMin + 24}px; max-width: ${fmt.captionZone.xMax - fmt.captionZone.xMin}px; padding: 14px 26px; border-radius: 16px; background: var(--pill-bg); color: var(--pill-text); font-size: ${isPortrait ? 34 : 28}px; font-weight: 800; }
${getExtraArchetypeCss(isPortrait)}
    .sfx-manifest { display: none; }
  </style>
${optionalGsapTag}</head>
<body>
  <div id="root" class="stage-frame" data-composition-id="${escapeHtml(compId)}" data-start="0" data-duration="${totalDur}" data-width="${fmt.width}" data-height="${fmt.height}" data-fps="${fps}" data-clean-canvas="${cleanCanvas ? 'true' : 'false'}">
    <div id="camera" class="camera-rig">
${beatMarkup}
      <div id="click-ripple" class="click-ripple"></div>
      <div id="cursor-anchor-pin" style="position:absolute;left:0;top:0;width:1px;height:1px;pointer-events:none;opacity:0;"></div>
    </div>
    <div id="hud" class="hud-layer">
      <div id="cursor" class="cursor-wrap">
        <svg width="38" height="38" viewBox="0 0 38 38" fill="none">
          <path d="M5 4L31 15L19 19L15 31L5 4Z" fill="#ffffff" stroke="#0f172a" stroke-width="2.5" stroke-linejoin="round" />
        </svg>
      </div>
${captionMarkup}    </div>
    <div class="sfx-manifest">
${dataSfxTags}
    </div>
  </div>
  <script>
    (() => {
      const CFG = ${safeJsonForScript(cfgPayload)};
      const rootEl = document.getElementById('root');
      const cameraEl = document.getElementById('camera');
      const anchorPinEl = document.getElementById('cursor-anchor-pin');
      const cursorEl = document.getElementById('cursor');
      const rippleEl = document.getElementById('click-ripple');
      const captionEl = document.getElementById('caption-pill');
      const beatEls = Array.from(document.querySelectorAll('.beat-layer'));

      const clamp = (v, lo, hi) => Math.min(hi, Math.max(lo, v));
      const lerp = (a, b, t) => a + (b - a) * t;
      const easeOutCubic = (t) => 1 - Math.pow(1 - clamp(t, 0, 1), 3);
      const easeInOutCubic = (t) => {
        const u = clamp(t, 0, 1);
        return u < 0.5 ? 4 * u * u * u : 1 - Math.pow(-2 * u + 2, 3) / 2;
      };
      const anchorX = CFG.isPortrait ? 500 : 960;
      const anchorY = CFG.isPortrait ? 760 : 540;
      const shaderStates = new Map();

      function evaluateCameraPoseAt(beat, sec) {
        const localP = clamp((sec - beat.startSec) / Math.max(0.1, beat.durationSec), 0, 1);
        const driftDx = Math.sin(sec * 2.1) * 6;
        const driftDy = Math.cos(sec * 1.6) * 4;
        const driftDz = Math.sin(sec * 1.3) * 0.01;
        const z = Math.max(1.0, lerp(1.0, beat.maxZoom, easeInOutCubic(clamp(localP / 0.65, 0, 1))) + driftDz);
        const tx = clamp(anchorX - beat.targetX * z + driftDx, CFG.width * (1 - z), 0);
        const ty = clamp(anchorY - beat.targetY * z + driftDy, CFG.height * (1 - z), 0);
        const rx = lerp(beat.rotateX, 0, easeOutCubic(localP));
        const ry = lerp(beat.rotateY, 0, easeOutCubic(localP));
        return { localP, z, tx, ty, rx, ry };
      }

      function projectStagePointToHud(sx, sy, z, tx, ty) {
        if (anchorPinEl && rootEl) {
          anchorPinEl.style.transform = \`translate3d(\${sx.toFixed(2)}px, \${sy.toFixed(2)}px, 0)\`;
          const frameRect = rootEl.getBoundingClientRect();
          const pinRect = anchorPinEl.getBoundingClientRect();
          if (frameRect.width > 0 && frameRect.height > 0) {
            return {
              x: (pinRect.left - frameRect.left) * (rootEl.offsetWidth / frameRect.width),
              y: (pinRect.top - frameRect.top) * (rootEl.offsetHeight / frameRect.height),
            };
          }
        }
        return { x: sx * z + tx, y: sy * z + ty };
      }

      function renderShaderCanvas(canvas, localT) {
        if (!canvas) return;
        let st = shaderStates.get(canvas);
        if (!st) {
          const gl = canvas.getContext('webgl2', { preserveDrawingBuffer: true });
          if (gl) {
            const vsSrc = '#version 300 es\\nin vec2 aPos;\\nout vec2 vUv;\\nvoid main(){vUv=aPos*0.5+0.5;gl_Position=vec4(aPos,0.0,1.0);}';
            const fsSrc = '#version 300 es\\nprecision highp float;\\nin vec2 vUv;\\nuniform float uTime;\\nout vec4 outColor;\\nvoid main(){vec2 uv=vUv;float w=0.5+0.5*sin(uv.x*5.0+uTime*1.5)*cos(uv.y*4.0-uTime*1.2);outColor=vec4(mix(vec3(0.03,0.08,0.13),vec3(0.10,0.62,0.54),smoothstep(0.15,0.85,w)),1.0);}';
            const compile = (type, src) => { const sh = gl.createShader(type); gl.shaderSource(sh, src); gl.compileShader(sh); return sh; };
            const prog = gl.createProgram();
            gl.attachShader(prog, compile(gl.VERTEX_SHADER, vsSrc));
            gl.attachShader(prog, compile(gl.FRAGMENT_SHADER, fsSrc));
            gl.linkProgram(prog);
            const buf = gl.createBuffer();
            gl.bindBuffer(gl.ARRAY_BUFFER, buf);
            gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-1,-1, 1,-1, -1,1, 1,1]), gl.STATIC_DRAW);
            const loc = gl.getAttribLocation(prog, 'aPos');
            gl.enableVertexAttribArray(loc);
            gl.vertexAttribPointer(loc, 2, gl.FLOAT, false, 0, 0);
            st = { mode: 'webgl2', gl, prog, uTimeLoc: gl.getUniformLocation(prog, 'uTime') };
          } else {
            st = { mode: '2d', ctx: canvas.getContext('2d') };
          }
          shaderStates.set(canvas, st);
        }
        if (st.mode === 'webgl2') {
          st.gl.viewport(0, 0, canvas.width, canvas.height);
          st.gl.useProgram(st.prog);
          st.gl.uniform1f(st.uTimeLoc, localT);
          st.gl.drawArrays(st.gl.TRIANGLE_STRIP, 0, 4);
        } else if (st.ctx) {
          const g = st.ctx.createLinearGradient(0, 0, canvas.width, canvas.height);
          g.addColorStop(0, '#07111a');
          g.addColorStop(1, \`hsl(\${((175 + localT * 30) % 360).toFixed(1)}, 66%, 35%)\`);
          st.ctx.fillStyle = g;
          st.ctx.fillRect(0, 0, canvas.width, canvas.height);
        }
      }

      function applyBeatInternal(beatEl, beat, localT) {
        const p = clamp(localT / Math.max(0.1, beat.durationSec), 0, 1);
        const cells = beatEl.querySelectorAll('.bento-cell');
        cells.forEach((cell, idx) => {
          const cp = easeOutCubic((localT - idx * 0.12) / 0.45);
          cell.style.opacity = clamp(cp * 1.25, 0, 1).toFixed(3);
          cell.style.transform = \`translate3d(0, \${((1 - cp) * 24).toFixed(2)}px, 0)\`;
        });
        const docRoute = beatEl.querySelector('[data-role="doc-route"]');
        if (docRoute) {
          docRoute.style.strokeDashoffset = (920 * (1 - easeInOutCubic(p))).toFixed(1);
        }
        const compareAfter = beatEl.querySelector('[data-role="compare-after"]');
        const compareDiv = beatEl.querySelector('[data-role="compare-divider"]');
        if (compareAfter && compareDiv) {
          const wp = easeInOutCubic(clamp((p - 0.18) / 0.6, 0, 1));
          compareAfter.style.clipPath = \`inset(0 \${((1 - wp) * 100).toFixed(2)}% 0 0)\`;
          compareDiv.style.transform = \`translate3d(\${(wp * (compareAfter.parentElement?.clientWidth || 900)).toFixed(2)}px, 0, 0)\`;
        }
        const tourTrack = beatEl.querySelector('[data-role="tour-track"]');
        if (tourTrack) {
          const stride = CFG.isPortrait ? 788 : 608;
          tourTrack.style.transform = \`translate3d(\${(-(easeInOutCubic(p) * stride)).toFixed(2)}px, 0, 0)\`;
        }
        const shaderCanvas = beatEl.querySelector('[data-role="shader-canvas"]');
        if (shaderCanvas) renderShaderCanvas(shaderCanvas, localT);
        const chartBars = beatEl.querySelectorAll('[data-role="chart-bar"]');
        if (chartBars.length > 0) {
          chartBars.forEach((bar, idx) => {
            const bp = easeOutCubic((localT - (0.18 + idx * 0.14)) / 0.55);
            bar.style.opacity = clamp(bp * 1.4, 0, 1).toFixed(3);
            bar.style.transform = \`scaleY(\${(0.05 + 0.95 * bp).toFixed(4)})\`;
          });
          const chartLine = beatEl.querySelector('[data-role="chart-line"]');
          if (chartLine) {
            const lp = easeInOutCubic((localT - 0.55) / Math.max(0.4, beat.durationSec * 0.55));
            chartLine.style.strokeDashoffset = (1100 * (1 - lp)).toFixed(1);
          }
        }
        const popupCards = beatEl.querySelectorAll('[data-role="popup-card"]');
        if (popupCards.length > 0) {
          popupCards.forEach((card, idx) => {
            const cp = easeOutCubic((localT - (0.15 + idx * 0.24)) / 0.48);
            const sc = 0.92 + 0.08 * cp;
            card.style.opacity = clamp(cp * 1.3, 0, 1).toFixed(3);
            card.style.transform = \`translate3d(\${((1 - cp) * 30).toFixed(2)}px, 0, 0) scale(\${sc.toFixed(4)})\`;
          });
          const popupBeam = beatEl.querySelector('[data-role="popup-beam"]');
          if (popupBeam) {
            const bp = easeInOutCubic((localT - 0.25) / Math.max(0.4, beat.durationSec * 0.6));
            popupBeam.style.strokeDashoffset = (520 * (1 - bp)).toFixed(1);
          }
        }
        const roughHl = beatEl.querySelector('[data-role="rough-highlight"]');
        if (roughHl) {
          const hp = easeOutCubic((localT - 0.2) / 0.55);
          roughHl.style.opacity = clamp(hp * 1.4, 0, 1).toFixed(3);
          roughHl.style.transform = \`scaleX(\${(0.05 + 0.95 * hp).toFixed(4)})\`;
        }
        const roughCircle = beatEl.querySelector('[data-role="rough-circle"]');
        if (roughCircle) {
          const cp = easeInOutCubic((localT - 0.65) / 0.75);
          roughCircle.style.strokeDashoffset = (620 * (1 - cp)).toFixed(1);
        }
        const roughUl = beatEl.querySelector('[data-role="rough-underline"]');
        if (roughUl) {
          const up = easeInOutCubic((localT - 1.15) / 0.7);
          roughUl.style.strokeDashoffset = (520 * (1 - up)).toFixed(1);
        }
        const mediaStage = beatEl.querySelector('[data-role="live-media-stage"]');
        if (mediaStage) {
          const mediaEl = mediaStage.querySelector('.live-media-el');
          const focusBox = mediaStage.querySelector('[data-role="live-focus-box"]');
          if (mediaEl) {
            const zoomP = easeInOutCubic(clamp((p - 0.1) / 0.65, 0, 1));
            const fr = beat.focusRect;
            if (fr && Number.isFinite(Number(fr.w)) && Number(fr.w) > 0) {
              const stageW = mediaStage.clientWidth || 1280;
              const stageH = mediaStage.clientHeight || 720;
              const fx = Number(fr.x) <= 1 && Number(fr.w) <= 1 ? Number(fr.x) * stageW : Number(fr.x);
              const fy = Number(fr.y) <= 1 && Number(fr.h) <= 1 ? Number(fr.y) * stageH : Number(fr.y);
              const fw = Number(fr.w) <= 1 ? Number(fr.w) * stageW : Number(fr.w);
              const fh = Number(fr.h) <= 1 ? Number(fr.h) * stageH : Number(fr.h);
              const zTarget = clamp(Math.min((stageW * 0.72) / Math.max(40, fw), (stageH * 0.72) / Math.max(40, fh)), 1.0, 2.2);
              const z = lerp(1.0, zTarget, zoomP);
              const txM = clamp(stageW * 0.5 - (fx + fw * 0.5) * z, stageW * (1 - z), 0);
              const tyM = clamp(stageH * 0.5 - (fy + fh * 0.5) * z, stageH * (1 - z), 0);
              mediaEl.style.transform = \`translate3d(\${txM.toFixed(2)}px, \${tyM.toFixed(2)}px, 0) scale(\${z.toFixed(4)})\`;
            } else {
              mediaEl.style.transform = \`scale(\${lerp(1.0, 1.06, zoomP).toFixed(4)})\`;
            }
          }
          if (focusBox) {
            const fp = easeOutCubic(clamp(localT / 0.75, 0, 1));
            focusBox.style.strokeDashoffset = (1600 * (1 - fp)).toFixed(1);
          }
        }
        const kineticItems = beatEl.querySelectorAll('[data-role="kinetic-item"]');
        if (kineticItems.length > 0) {
          kineticItems.forEach((item, idx) => {
            const kp = easeOutCubic((localT - idx * 0.16) / 0.45);
            item.style.opacity = clamp(kp * 1.3, 0, 1).toFixed(3);
            item.style.transform = \`translate3d(0, \${((1 - kp) * 24).toFixed(2)}px, 0) scale(\${(0.95 + 0.05 * kp).toFixed(4)})\`;
          });
        }
      }

      function applyFrameAt(rawSec) {
        const t = clamp(Number(rawSec) || 0, 0, CFG.durationSec);
        let activeBeat = CFG.beats[0];
        for (const b of CFG.beats) {
          if (t >= b.startSec && (t < b.endSec || b === CFG.beats[CFG.beats.length - 1])) {
            activeBeat = b;
            break;
          }
        }
        const activeLocalT = clamp(t - activeBeat.startSec, 0, activeBeat.durationSec);
        const activeTr = activeBeat.transitionType || 'cross-scale';
        const transitionDur = Math.min(0.25, Math.max(0.05, activeBeat.durationSec));
        const inTransitionWindow = activeBeat.idx > 0 && activeTr !== 'cut' && activeLocalT < transitionDur;
        const activeRawFade = easeOutCubic(activeLocalT / transitionDur);

        beatEls.forEach((el, idx) => {
          const b = CFG.beats[idx];
          if (!b) return;
          const isActive = idx === activeBeat.idx;
          const isOutgoing = inTransitionWindow && idx === activeBeat.idx - 1;
          if (!isActive && !isOutgoing) {
            el.style.opacity = '0';
            el.style.clipPath = 'none';
            el.style.zIndex = '0';
            return;
          }
          if (isOutgoing) {
            const outOpacity = activeTr === 'directional-wipe' ? 1 : clamp(1 - activeRawFade, 0, 1);
            el.style.opacity = outOpacity.toFixed(3);
            el.style.clipPath = 'none';
            el.style.transform = 'translate3d(0, 0, 0)';
            el.style.zIndex = '1';
            applyBeatInternal(el, b, b.durationSec);
            return;
          }
          const localT = clamp(t - b.startSec, 0, b.durationSec);
          const rawFade = easeOutCubic(localT / transitionDur);
          const fadeIn = idx === 0 ? clamp(0.4 + 0.6 * rawFade, 0, 1) : rawFade;
          const tr = b.transitionType || 'cross-scale';
          el.style.zIndex = '2';
          if (tr === 'whip-pan') {
            el.style.opacity = fadeIn.toFixed(3);
            el.style.clipPath = 'none';
            el.style.transform = \`translate3d(\${((1 - fadeIn) * 180).toFixed(2)}px, 0, 0)\`;
          } else if (tr === 'directional-wipe') {
            el.style.opacity = '1';
            el.style.clipPath = \`inset(0 \${((1 - fadeIn) * 100).toFixed(2)}% 0 0)\`;
            el.style.transform = 'translate3d(0, 0, 0)';
          } else if (tr === 'depth-zoom') {
            el.style.opacity = fadeIn.toFixed(3);
            el.style.clipPath = 'none';
            el.style.transform = \`translate3d(0, \${((1 - fadeIn) * 24).toFixed(2)}px, 0) scale(\${(0.88 + 0.12 * fadeIn).toFixed(4)})\`;
          } else if (tr === 'cut') {
            el.style.opacity = '1';
            el.style.clipPath = 'none';
            el.style.transform = 'translate3d(0, 0, 0)';
          } else {
            el.style.opacity = fadeIn.toFixed(3);
            el.style.clipPath = 'none';
            el.style.transform = \`scale(\${(0.95 + 0.05 * fadeIn).toFixed(4)})\`;
          }
          applyBeatInternal(el, b, localT);
        });

        const { localP, z, tx, ty, rx, ry } = evaluateCameraPoseAt(activeBeat, t);
        const tilt = (rx !== 0 || ry !== 0) ? \` perspective(1400px) rotateX(\${rx.toFixed(2)}deg) rotateY(\${ry.toFixed(2)}deg)\` : '';
        cameraEl.style.transform = \`translate3d(\${tx.toFixed(2)}px, \${ty.toFixed(2)}px, 0) scale(\${z.toFixed(4)})\${tilt}\`;
        const dtFrame = 1 / Math.max(12, CFG.fps || 30);
        const prevSec = t - dtFrame;
        if (prevSec >= activeBeat.startSec - 1e-6) {
          const clampedPrev = Math.max(activeBeat.startSec, prevSec);
          const dt = t - clampedPrev;
          if (dt > 1e-4) {
            const prevPose = evaluateCameraPoseAt(activeBeat, clampedPrev);
            const vPx = Math.hypot(tx - prevPose.tx, ty - prevPose.ty) / dt;
            const blurPx = vPx > 1400 ? clamp((vPx - 1400) * 0.0025, 0, 2.5) : 0;
            cameraEl.style.filter = blurPx > 0.2 ? \`blur(\${blurPx.toFixed(2)}px)\` : 'none';
          } else {
            cameraEl.style.filter = 'none';
          }
        } else {
          cameraEl.style.filter = 'none';
        }

        if (activeBeat.showCursor) {
          const activeBeatEl = beatEls[activeBeat.idx];
          const ctaBtn = activeBeatEl?.querySelector('[data-role="cta-btn"]');
          let rippleStageX = activeBeat.targetX;
          let rippleStageY = activeBeat.targetY;
          if (ctaBtn) {
            let sx = ctaBtn.offsetWidth * 0.5;
            let sy = ctaBtn.offsetHeight * 0.5;
            let node = ctaBtn;
            while (node && node !== cameraEl) {
              sx += node.offsetLeft || 0;
              sy += node.offsetTop || 0;
              node = node.offsetParent;
            }
            rippleStageX = sx;
            rippleStageY = sy;
          }
          let hudPt = projectStagePointToHud(rippleStageX, rippleStageY, z, tx, ty);
          if (ctaBtn && rootEl) {
            const fRect = rootEl.getBoundingClientRect();
            const bRect = ctaBtn.getBoundingClientRect();
            if (fRect.width > 0 && fRect.height > 0 && bRect.width > 0 && bRect.height > 0) {
              hudPt = {
                x: (bRect.left + bRect.width * 0.5 - fRect.left) * (rootEl.offsetWidth / fRect.width),
                y: (bRect.top + bRect.height * 0.5 - fRect.top) * (rootEl.offsetHeight / fRect.height),
              };
            }
          }
          const curMove = easeInOutCubic(clamp((localP - 0.15) / 0.45, 0, 1));
          const curX = lerp(CFG.width * 0.82, hudPt.x, curMove);
          const curY = lerp(CFG.height * 0.74, hudPt.y, curMove);
          cursorEl.style.opacity = localP > 0.12 && localP < 0.9 ? '1' : '0';
          cursorEl.style.transform = \`translate3d(\${curX.toFixed(2)}px, \${curY.toFixed(2)}px, 0)\`;

          const ripP = clamp((localP - 0.55) / 0.3, 0, 1);
          rippleEl.style.opacity = (ripP > 0 && ripP < 1 ? (1 - ripP) * 0.85 : 0).toFixed(3);
          rippleEl.style.transform = \`translate3d(\${rippleStageX.toFixed(2)}px, \${rippleStageY.toFixed(2)}px, 0) scale(\${lerp(0.3, 2.1, ripP).toFixed(3)})\`;
        } else {
          cursorEl.style.opacity = '0';
          rippleEl.style.opacity = '0';
        }

        if (captionEl) {
          let cueText = '';
          if (Array.isArray(CFG.captionCues) && CFG.captionCues.length > 0) {
            for (const c of CFG.captionCues) {
              if (t >= c.startSec && t <= c.endSec + 0.001) {
                cueText = c.text;
                break;
              }
            }
            if (!cueText) cueText = CFG.captionCues[CFG.captionCues.length - 1].text;
          }
          captionEl.textContent = cueText || activeBeat.title || CFG.compositionId;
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
        seek(sec) { return this.time(sec); },
        progress(p) {
          if (p === undefined) return this._time / CFG.durationSec;
          return this.time(clamp(Number(p) || 0, 0, 1) * CFG.durationSec);
        },
      };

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
        const videos = document.querySelectorAll('video');
        for (const vid of videos) {
          if (!vid || vid.error || !Number.isFinite(vid.duration) || vid.duration <= 0) continue;
          const beatLayer = typeof vid.closest === 'function' ? vid.closest('[data-beat-start]') : null;
          if (beatLayer && (beatLayer.hidden || (beatLayer.style && (beatLayer.style.display === 'none' || String(beatLayer.style.zIndex) === '0')))) continue;
          const beatStart = beatLayer ? (Number(beatLayer.getAttribute('data-beat-start')) || 0) : 0;
          const localSec = Math.max(0, (Number(sec) || 0) - beatStart);
          const target = Math.max(0, Math.min(vid.duration - 0.04, localSec));
          if (Math.abs(vid.currentTime - target) > 0.015) {
            await new Promise((resolve) => {
              let done = false;
              let timerId = null;
              timerId = typeof setTimeout === 'function' ? setTimeout(finish, 300) : null;
              function finish() {
                if (done) return;
                done = true;
                vid.removeEventListener('seeked', finish);
                vid.removeEventListener('error', finish);
                vid.removeEventListener('abort', finish);
                if (timerId !== null && typeof clearTimeout === 'function') clearTimeout(timerId);
                resolve();
              }
              if (done) return;
              vid.addEventListener('seeked', finish, { once: true });
              vid.addEventListener('error', finish, { once: true });
              vid.addEventListener('abort', finish, { once: true });
              try {
                vid.currentTime = target;
              } catch {
                finish();
                return;
              }
              if (!done && vid.readyState < 2 && typeof requestAnimationFrame === 'function') {
                requestAnimationFrame(() => requestAnimationFrame(finish));
              }
            });
          }
        }
      };
      // Deterministic WebGL2 shader bind: ${hasWebglBeat ? 'uTime active' : 'standby'}
      applyFrameAt(0);
    })();
  </script>
</body>
</html>
`;

  return {
    compositionId: compId,
    format: fmt.id,
    width: fmt.width,
    height: fmt.height,
    durationSec: totalDur,
    fps,
    beatCount: compiledBeats.length,
    html,
  };
}

/**
 * Compiles one declarative Storyboard JSON into dual-aspect (16:9 + 9:16) compositions + unified stereo SFX cues.
 * @param {object} storyboard
 * @param {{ formats?: string[], gsapSrc?: string, strict?: boolean }} [options]
 */
export function compileStoryboardToTargets(storyboard = {}, { formats = ['16:9', '9:16'], gsapSrc = '', strict = false } = {}) {
  const normRes = normalizeStoryboardIr(storyboard);
  const validation = validateStoryboard(storyboard, { strict });
  const normalizedBoard = normRes.ok && normRes.storyboard ? normRes.storyboard : storyboard;
  const costEstimate = estimateStoryboardCostAndVram(normalizedBoard);
  if (!validation.ok) {
    return { ok: false, validation, costEstimate, targets: {}, sfxCues: [] };
  }

  const requestedFormats = Array.from(
    new Set((Array.isArray(formats) && formats.length ? formats : ['16:9', '9:16']).map((f) => resolveFormatSpec(f).id))
  );

  const rawEvents = [];
  let cursorSec = 0;
  (normalizedBoard.beats || []).forEach((beat, idx) => {
    const startSec = cursorSec;
    const dur = Math.max(0.2, Number(beat?.durationSec) || 2.0);
    const endSec = startSec + dur;
    cursorSec = endSec;
    const txNorm = clamp(Number(beat?.targetXNorm ?? 0.56), 0.15, 0.85);
    const stageX = round(1920 * txNorm, 1);

    const trType = String(beat?.transition?.type || 'cut').toLowerCase();
    const leadMs = Math.max(0, Number(beat?.transition?.audioLeadMs) || 0);
    const tailMs = Math.max(0, Number(beat?.transition?.audioTailMs) || 0);

    if (trType === 'j-cut' && leadMs > 0) {
      rawEvents.push({
        timeSec: round(Math.max(0.02, startSec - leadMs / 1000), 3),
        type: 'whip_pan',
        kind: 'riser',
        x: stageX,
        label: `jcut_${beat?.id || idx}`,
      });
    }

    const beatSfx = Array.isArray(beat?.sfxCues) && beat.sfxCues.length
      ? beat.sfxCues
      : (Array.isArray(beat?.sfx) && beat.sfx.length
        ? beat.sfx
        : [{ offsetSec: 0.05, type: idx === 0 ? 'scene_impact' : 'pop_out', label: `beat_${idx}` }]);
    for (const s of beatSfx) {
      rawEvents.push({
        timeSec: round(startSec + Math.max(0, Number(s?.offsetSec) || 0), 3),
        type: String(s?.type || 'pop_out'),
        kind: s?.kind,
        x: stageX,
        label: String(s?.label || `beat_${idx}`),
      });
    }

    if (trType === 'l-cut' && tailMs > 0) {
      rawEvents.push({
        timeSec: round(endSec + tailMs / 1000, 3),
        type: 'camera_pullback',
        kind: 'scan_sweep',
        x: stageX,
        label: `lcut_${beat?.id || idx}`,
      });
    }
  });

  const sfxCues = buildSyncedMotionSfxCues(rawEvents, { stageWidth: 1920 });
  const targets = {};
  for (const fmtId of requestedFormats) {
    targets[fmtId] = buildSingleTargetHtml(normalizedBoard, fmtId, gsapSrc, sfxCues);
  }

  return {
    ok: true,
    validation,
    costEstimate,
    targets,
    sfxCues,
  };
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
      'Usage: node director-storyboard.mjs (--input <storyboard.json> | --sample <product-demo|viral-shorts|youtube-essay|cinema-promo>) ' +
      '[--formats 16:9,9:16] [--out-dir <dir>] [--strict] [--estimate-cost] [--json]'
    );
    process.exit(0);
  }

  const asJson = args.includes('--json');
  const strict = args.includes('--strict');
  const getArg = (flag) => {
    const eq = args.find((a) => a.startsWith(`${flag}=`));
    if (eq) return eq.slice(flag.length + 1);
    const idx = args.indexOf(flag);
    return idx >= 0 && args[idx + 1] && !args[idx + 1].startsWith('--') ? args[idx + 1] : null;
  };

  const inputPath = getArg('--input');
  const sampleFormat = getArg('--sample') || 'viral-shorts';
  const storyboard = inputPath
    ? JSON.parse(fs.readFileSync(path.resolve(inputPath), 'utf8'))
    : createSampleStoryboard(sampleFormat);

  const formatsArg = getArg('--formats');
  const formats = formatsArg
    ? formatsArg.split(',').map((s) => s.trim()).filter(Boolean)
    : ['16:9', '9:16'];

  const compiled = compileStoryboardToTargets(storyboard, { formats, strict });
  const outDir = getArg('--out-dir');
  const writtenFiles = [];

  if (compiled.ok && outDir) {
    const absDir = path.resolve(outDir);
    fs.mkdirSync(absDir, { recursive: true });
    for (const [fmtId, target] of Object.entries(compiled.targets)) {
      const fname = `${fmtId.replace(':', '-')}.html`;
      const outPath = path.join(absDir, fname);
      fs.writeFileSync(outPath, target.html, 'utf8');
      writtenFiles.push(outPath);
    }
    const cuesPath = path.join(absDir, 'cues.json');
    fs.writeFileSync(
      cuesPath,
      JSON.stringify({ id: storyboard.meta?.id || 'storyboard', cues: compiled.sfxCues }, null, 2),
      'utf8'
    );
    writtenFiles.push(cuesPath);
  }

  const summary = {
    ok: compiled.ok,
    validation: compiled.validation,
    ...(args.includes('--estimate-cost') ? { costEstimate: compiled.costEstimate } : {}),
    formats: Object.keys(compiled.targets),
    sfxCueCount: compiled.sfxCues.length,
    writtenFiles,
  };

  if (asJson) {
    console.log(JSON.stringify(summary, null, 2));
  } else {
    console.log(`Compiled storyboard (${summary.formats.join(', ')}) | ok=${summary.ok} | cues=${summary.sfxCueCount}`);
    for (const f of writtenFiles) console.log(`  -> ${f}`);
  }
  if (!compiled.ok) process.exit(1);
}
