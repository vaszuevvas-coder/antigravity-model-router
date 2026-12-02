#!/usr/bin/env node
/**
 * @file lint-video-composition.mjs
 * @description Deterministic offline linter & seek-snapshot helper for HyperFrames (HTML/GSAP)
 *   and Remotion (React/TSX) programmatic video compositions.
 */

import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { collectFilesByExt, findHeadlessBrowserExecutable, runHeadlessBrowserSync } from '../../ui-ux-design-system/scripts/build-showroom.mjs';
import { auditUiContent } from '../../ui-ux-design-system/scripts/audit-ui.mjs';

const __filename = fileURLToPath(import.meta.url);
const VIDEO_EXT_RE = /\.(?:html?|tsx?|jsx?|mjs)$/i;
const IGNORE_DIRS = new Set(['node_modules', '.git', '.cache', 'dist', 'build', 'coverage', '.next', '.nuxt', 'out', 'snapshots']);

function findLineNumber(text, index) {
  if (index <= 0) return 1;
  let line = 1;
  for (let i = 0; i < index && i < text.length; i++) {
    if (text.charCodeAt(i) === 10) line += 1;
  }
  return line;
}

export function detectCompositionMode(code = '', filePath = '') {
  const lower = String(filePath || '').toLowerCase();
  const isRemotion =
    /from\s+['"]remotion['"]|\buseCurrentFrame\s*\(|\buseVideoConfig\s*\(|<Composition\b/i.test(code) ||
    ((lower.endsWith('.tsx') || lower.endsWith('.jsx')) && /AbsoluteFill|Sequence/.test(code));
  if (isRemotion) return 'remotion';

  const isHyperFrames =
    /data-composition-id|window\.__timelines|gsap\.timeline\s*\(/i.test(code) ||
    lower.endsWith('.html') ||
    lower.endsWith('.htm');
  if (isHyperFrames) return 'hyperframes';

  return 'unknown';
}

function stripCommentsPreservingLines(src = '') {
  const s = String(src || '');
  const out = [];
  let i = 0;
  let inQuote = null;
  let escaped = false;
  let inTemplate = false;
  const templateBraceDepths = [];
  let braceDepth = 0;

  while (i < s.length) {
    const ch = s[i];
    const next = s[i + 1];

    if (inTemplate) {
      out.push(ch);
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === '$' && next === '{') {
        out.push(next);
        templateBraceDepths.push(braceDepth);
        braceDepth++;
        inTemplate = false;
        i += 2;
        continue;
      } else if (ch === '`') {
        inTemplate = false;
      }
      i++;
      continue;
    }

    if (inQuote) {
      out.push(ch);
      if (escaped) {
        escaped = false;
      } else if (ch === '\\') {
        escaped = true;
      } else if (ch === inQuote || ch === '\n') {
        inQuote = null;
      }
      i++;
      continue;
    }

    // HTML comment <!-- ... -->
    if (ch === '<' && s.slice(i, i + 4) === '<!--') {
      const end = s.indexOf('-->', i + 4);
      const stop = end === -1 ? s.length : end + 3;
      while (i < stop) {
        out.push(s[i] === '\n' ? '\n' : ' ');
        i++;
      }
      continue;
    }

    // JS/CSS block comment /* ... */
    if (ch === '/' && next === '*') {
      const end = s.indexOf('*/', i + 2);
      const stop = end === -1 ? s.length : end + 2;
      while (i < stop) {
        out.push(s[i] === '\n' ? '\n' : ' ');
        i++;
      }
      continue;
    }

    // JS single-line comment // ... (skip protocol-relative or http:// preceded by ':')
    if (ch === '/' && next === '/') {
      const prev = i > 0 ? s[i - 1] : '';
      if (prev !== ':') {
        while (i < s.length && s[i] !== '\n') {
          out.push(' ');
          i++;
        }
        continue;
      }
    }

    // Regex literal /.../ (skip JSX self-closing '/>')
    if (ch === '/' && next !== '>') {
      const before = s.slice(Math.max(0, i - 48), i).replace(/[ \t]+$/, '');
      const prevCh = before.slice(-1);
      if (
        !prevCh ||
        '=(,:!&|?+~^;{}['.includes(prevCh) ||
        /\b(?:return|throw|case|in|of|typeof|delete|void|await|yield|else)\s*$/.test(before)
      ) {
        out.push(ch);
        i++;
        let inClass = false;
        while (i < s.length) {
          const rc = s[i];
          out.push(rc);
          if (rc === '\\' && i + 1 < s.length) {
            i++;
            out.push(s[i]);
            i++;
            continue;
          }
          if (rc === '\n') {
            i++;
            break;
          }
          if (rc === '[') inClass = true;
          else if (rc === ']') inClass = false;
          else if (rc === '/' && !inClass) {
            i++;
            break;
          }
          i++;
        }
        continue;
      }
    }

    if (ch === '`') {
      inTemplate = true;
      out.push(ch);
      i++;
      continue;
    }

    if (ch === '\'' || ch === '"') {
      inQuote = ch;
      out.push(ch);
      i++;
      continue;
    }

    if (ch === '{') {
      braceDepth++;
    } else if (ch === '}') {
      if (
        templateBraceDepths.length > 0 &&
        braceDepth - 1 === templateBraceDepths[templateBraceDepths.length - 1]
      ) {
        templateBraceDepths.pop();
        braceDepth = Math.max(0, braceDepth - 1);
        inTemplate = true;
        out.push(ch);
        i++;
        continue;
      }
      braceDepth = Math.max(0, braceDepth - 1);
    }

    out.push(ch);
    i++;
  }

  return out.join('');
}

/**
 * Audits a single HyperFrames or Remotion composition for frame-determinism hazards.
 * @param {string} content
 * @param {string} [filePath='composition.html']
 */
export function lintVideoCompositionContent(content = '', filePath = 'composition.html', options = {}) {
  const rawText = typeof content === 'string' ? content : String(content || '');
  const text = stripCommentsPreservingLines(rawText);
  const mode = detectCompositionMode(text, filePath);
  const findings = [];
  const opts = options && typeof options === 'object' ? options : {};
  const strictMode = Boolean(opts.strict || opts.preRenderGate);

  const add = (severity, ruleId, index, message) => {
    findings.push({
      severity,
      ruleId,
      line: findLineNumber(text, index),
      file: filePath,
      message,
    });
  };

  // Shared non-determinism checks
  const mathRandom = /\bMath\.random\s*\(/.exec(text);
  if (mathRandom) {
    add('high', 'nondeterministic-random', mathRandom.index, 'Math.random() causes frame-to-frame flicker during seek/parallel render; use createSeededRandom() or Remotion random(seed).');
  }
  const dateNow = /\b(?:Date\.now\s*\(|new\s+Date\s*\(\s*\))/.exec(text);
  if (dateNow) {
    add(strictMode ? 'high' : 'medium', 'nondeterministic-clock', dateNow.index, 'Wall-clock Date.now()/new Date() breaks repeatable frame rendering; derive time from timeline seconds or frame index.');
  }
  const perfNow = /\bperformance\.now\s*\(/.exec(text);
  if (perfNow) {
    add('high', 'nondeterministic-clock', perfNow.index, 'performance.now() breaks frame-to-frame determinism; derive motion strictly from timeline seconds or frame index.');
  }
  const setIntervalHit = /\bsetInterval\s*\(/.exec(text);
  if (setIntervalHit) {
    add('high', mode === 'remotion' ? 'remotion-async-timer' : 'async-timer-in-render', setIntervalHit.index, 'setInterval() desyncs headless frame stepping; drive all state from seek(t) or useCurrentFrame().');
  } else {
    const setTimeoutRe = /\bsetTimeout\s*\(/g;
    let stm;
    while ((stm = setTimeoutRe.exec(text)) !== null) {
      const ctx = text.slice(Math.max(0, stm.index - 120), Math.min(text.length, stm.index + 320));
      const isMediaSeekGuard = /removeEventListener\s*\(\s*['"](?:seeked|loadeddata|canplay)['"]/.test(ctx);
      if (!isMediaSeekGuard) {
        add('high', mode === 'remotion' ? 'remotion-async-timer' : 'async-timer-in-render', stm.index, 'setTimeout() desyncs headless frame stepping; drive all state from seek(t) or useCurrentFrame().');
        break;
      }
    }
  }
  const cssTransRe = /(?<![-\w])transition\s*:\s*([^;}\n]+)/gi;
  let ctm;
  while ((ctm = cssTransRe.exec(text)) !== null) {
    const val = String(ctm[1] || '').trim().toLowerCase();
    if (val && val !== 'none' && !/^none\s*!important$/i.test(val) && mode !== 'remotion') {
      add('high', 'unmanaged-css-transition', ctm.index, 'Unmanaged CSS transition breaks frame-accurate seek capture; animate via paused GSAP timeline or seek(t) math.');
      break;
    }
  }
  const inlineLayoutStyle = /\.style\.(?:top|left|right|bottom|width|height|margin)\s*=/.exec(text);
  if (inlineLayoutStyle) {
    add(strictMode ? 'high' : 'medium', 'layout-property-animation', inlineLayoutStyle.index, 'Mutating style.top/left/width/height/margin during animation triggers layout reflow jitter; use transform: translate3d/scale.');
  }
  const kfHeaderRe = /@keyframes\s+[A-Za-z0-9_-]+\s*\{/gi;
  let kfMatch;
  while ((kfMatch = kfHeaderRe.exec(text)) !== null) {
    let depth = 1;
    let i = kfMatch.index + kfMatch[0].length;
    while (i < text.length && depth > 0) {
      if (text[i] === '{') depth++;
      else if (text[i] === '}') depth--;
      i++;
    }
    const blockBody = text.slice(kfMatch.index + kfMatch[0].length, Math.max(kfMatch.index + kfMatch[0].length, i - 1));
    const propHit = /(?<![-\w])(?:width|height|top|left|margin|padding)\s*:/i.exec(blockBody);
    if (propHit) {
      add(strictMode ? 'high' : 'medium', 'layout-keyframe-animation', kfMatch.index + kfMatch[0].length + propHit.index, 'Animating layout properties (width/height/top/left) causes jitter; animate transform and opacity.');
      break;
    }
  }

  if (mode === 'hyperframes') {
    const tlRe = /\bgsap\.timeline\s*\(/g;
    let tlm;
    while ((tlm = tlRe.exec(text)) !== null) {
      let depth = 1;
      let idx = tlm.index + tlm[0].length;
      let inStr = null;
      let esc = false;
      while (idx < text.length && depth > 0) {
        const ch = text[idx];
        if (inStr) {
          if (esc) esc = false;
          else if (ch === '\\') esc = true;
          else if (ch === inStr) inStr = null;
        } else if (ch === '\'' || ch === '"' || ch === '`') {
          inStr = ch;
        } else if (ch === '(') {
          depth += 1;
        } else if (ch === ')') {
          depth -= 1;
        }
        idx += 1;
      }
      const callArgs = text.slice(tlm.index + tlm[0].length, Math.max(tlm.index + tlm[0].length, idx - 1));
      if (!/\bpaused\s*:\s*true\b/.test(callArgs)) {
        add('high', 'hyperframes-unpaused-timeline', tlm.index, 'HyperFrames requires gsap.timeline({ paused: true }) so the renderer controls exact seek time.');
        break;
      }
    }
    if (/gsap\.(?:timeline|to|from|fromTo)\s*\(/.test(text) && !/window\.__timelines\b/.test(text)) {
      add('high', 'hyperframes-missing-registry', 0, 'Register your GSAP timeline on window.__timelines[compositionId] for HyperFrames frame stepping.');
    }
    if (/gsap\.timeline/.test(text) && !/data-composition-id\s*=/.test(text)) {
      add('medium', 'hyperframes-missing-composition-id', 0, 'Root element lacks data-composition-id / data-duration attributes.');
    }
    // Soft check: warn when GSAP tweens animate layout geometry instead of compositor-safe x/y/scale
    const nonGsapFromReceivers = new Set([
      'Array',
      'Buffer',
      'Object',
      'Set',
      'Map',
      'Int8Array',
      'Uint8Array',
      'Uint8ClampedArray',
      'Int16Array',
      'Uint16Array',
      'Int32Array',
      'Uint32Array',
      'Float16Array',
      'Float32Array',
      'Float64Array',
      'BigInt64Array',
      'BigUint64Array',
    ]);
    const gsapTweenRe = /(?:(?<![\w$])([a-zA-Z_$][\w$]*)|\))\s*\.(to|from|fromTo)\s*\(/g;
    let reportedLayout = false;
    let gtm;
    while ((gtm = gsapTweenRe.exec(text)) !== null) {
      const receiver = gtm[1] || '';
      const methodName = gtm[2] || '';
      if (methodName === 'from' && receiver && nonGsapFromReceivers.has(receiver)) {
        continue;
      }
      let depth = 1;
      let idx = gtm.index + gtm[0].length;
      let inStr = null;
      let esc = false;
      while (idx < text.length && depth > 0) {
        const ch = text[idx];
        if (inStr) {
          if (esc) esc = false;
          else if (ch === '\\') esc = true;
          else if (ch === inStr) inStr = null;
        } else if (ch === '\'' || ch === '"' || ch === '`') {
          inStr = ch;
        } else if (ch === '(') {
          depth += 1;
        } else if (ch === ')') {
          depth -= 1;
        }
        idx += 1;
      }
      const tweenBody = text.slice(gtm.index + gtm[0].length, Math.max(gtm.index + gtm[0].length, idx - 1));
      const emptyTargetMatch = /^(\s*\{\s*\}\s*,\s*)(\{[\s\S]*)$/.exec(tweenBody);
      const braceStart = tweenBody.indexOf('{');
      if (braceStart >= 0) {
        const targetArg = emptyTargetMatch ? '{}' : tweenBody.slice(0, braceStart);
        const objOffset = emptyTargetMatch ? emptyTargetMatch[1].length : braceStart;
        const objSlice = emptyTargetMatch ? emptyTargetMatch[2] : tweenBody.slice(braceStart);
        const layoutHit = /(?<![-\w])(?:top|left|right|bottom|width|height|margin|padding)\s*:/i.exec(objSlice);
        if (layoutHit && !reportedLayout) {
          reportedLayout = true;
          add(
            strictMode ? 'high' : 'medium',
            'gsap-layout-property',
            gtm.index + gtm[0].length + objOffset + layoutHit.index,
            'Animating layout properties (top/left/width/height/margin/padding) in GSAP causes subpixel jitter; animate x, y, and scale.'
          );
        }
        const linearEaseHit = /\bease\s*:\s*['"](?:none|linear|ease)['"]/i.exec(objSlice);
        if (
          linearEaseHit &&
          /(?:hero|camera|card|btn|button|title|stage|panel|modal)/i.test(targetArg) &&
          !/(?:progress|bar|scrub|marquee|ticker|spin|rotate|proxy)/i.test(targetArg)
        ) {
          add(
            strictMode ? 'high' : 'low',
            'video-linear-hero-ease',
            gtm.index + gtm[0].length + objOffset + linearEaseHit.index,
            'Linear/none/default ease on hero UI or camera motion feels robotic; use spring, cubic-out, or anticipation-overshoot.'
          );
        }
        if (
          linearEaseHit &&
          !/\bonUpdate\s*:/i.test(objSlice) &&
          !/(?:progress|bar|scrub|marquee|ticker|spin|rotate|proxy)/i.test(targetArg)
        ) {
          add(
            strictMode ? 'high' : 'medium',
            'repetitive-easing-or-static-hold',
            gtm.index + gtm[0].length + objOffset + linearEaseHit.index,
            'Linear/none easing on UI/scene tween looks mechanical; use easeOutCubic, power3.out, or spring.'
          );
        }
        if (emptyTargetMatch) {
          const holdDur = /\bduration\s*:\s*(\d+(?:\.\d+)?)/.exec(emptyTargetMatch[2]);
          if (holdDur && Number(holdDur[1]) > 2.5) {
            add(
              strictMode ? 'high' : 'medium',
              'repetitive-easing-or-static-hold',
              gtm.index + gtm[0].length + emptyTargetMatch[1].length + holdDur.index,
              `Static empty tween hold (${holdDur[1]}s > 2.5s) stalls retention; add micro-drift or cut to next beat.`
            );
          }
        }
        const posRelHit = /['"]\+=(\d+(?:\.\d+)?)['"]/.exec(tweenBody);
        if (posRelHit && Number(posRelHit[1]) > 2.5) {
          add(
            strictMode ? 'high' : 'medium',
            'repetitive-easing-or-static-hold',
            gtm.index + gtm[0].length + posRelHit.index,
            `Timeline gap (+=${posRelHit[1]}s > 2.5s) leaves scene frozen too long; keep visual shifts under 2.5s.`
          );
        }
      }
    }
  } else if (mode === 'remotion') {
    const cssTrans = /\btransition\s*:\s*[^;}\n]+/i.exec(text);
    if (cssTrans) {
      add('high', 'remotion-css-transition', cssTrans.index, 'CSS transition breaks Remotion frame-by-frame capture; compute values from useCurrentFrame() / spring().');
    }
    const rafOrTimer = /\b(?:requestAnimationFrame|setInterval|setTimeout)\s*\(/.exec(text);
    if (rafOrTimer) {
      add('high', 'remotion-async-timer', rafOrTimer.index, 'requestAnimationFrame/setInterval/setTimeout desyncs Remotion parallel renders; use frame-driven math.');
    }
    const interpRe = /\binterpolate\s*\(/g;
    let im;
    while ((im = interpRe.exec(text)) !== null) {
      let depth = 1;
      let idx = im.index + im[0].length;
      let inStr = null;
      let esc = false;
      while (idx < text.length && depth > 0) {
        const ch = text[idx];
        if (inStr) {
          if (esc) esc = false;
          else if (ch === '\\') esc = true;
          else if (ch === inStr) inStr = null;
        } else if (ch === '\'' || ch === '"' || ch === '`') {
          inStr = ch;
        } else if (ch === '(') {
          depth += 1;
        } else if (ch === ')') {
          depth -= 1;
        }
        idx += 1;
      }
      const callBody = text.slice(im.index, idx);
      if (!/extrapolate(?:Left|Right)/.test(callBody)) {
        add('low', 'remotion-unclamped-interpolate', im.index, 'Consider extrapolateLeft/Right: "clamp" on interpolate() to prevent out-of-range overshoot.');
        break;
      }
    }
  }

  // Soft check: camera/stage zoom (> 1.15x) should declare explicit transform-origin for 16:9/9:16 alignment
  if (mode === 'hyperframes' || mode === 'remotion') {
    const zoomMatch = /\bscale\s*(?:\(\s*|\s*:\s*)(?:1\.[2-9]\d*|[2-9](?:\.\d+)?)\b/.exec(text);
    if (zoomMatch && !/\btransform-origin\b|\btransformOrigin\b/.test(text)) {
      add(
        'low',
        'camera-missing-transform-origin',
        zoomMatch.index,
        'Camera/stage zoom (>1.15x) lacks explicit transform-origin/transformOrigin; set "0 0" or an explicit focal pivot so 16:9 and 9:16 zoom targets stay aligned.'
      );
    }

    // Cinema Live-Motion & Zero-Drift advisory checks (severity: 'low')
    const tilt3dMatch = /\brotate[XY]\s*\(/i.exec(text);
    const hud2dProjMatch = /\b(?:stageToHud|hudX\s*=\s*\w+\s*\*\s*(?:Z|cam\.zoom)|sx\s*\*\s*cam\.zoom\s*\+\s*cam\.tx)\b/.exec(text);
    if (tilt3dMatch && hud2dProjMatch && !/\bgetBoundingClientRect\s*\(/.test(text)) {
      add(
        'low',
        'hud-2d-projection-under-3d-tilt',
        hud2dProjMatch.index,
        'Naive 2D HUD projection (stageToHud / * cam.zoom + cam.tx) drifts under 3D rotateX/rotateY and pull-backs; place highlights inside #liveStage World-Space and project the cursor via anchorPin.getBoundingClientRect().'
      );
    }

    const cursorBadgeMatch = /cursor-badge|id\s*=\s*["']cursorBadge["']/.exec(text);
    if (cursorBadgeMatch) {
      add(
        'low',
        'cursor-badge-clutter',
        cursorBadgeMatch.index,
        'Avoid floating click-text badges (.cursor-badge) beside the pointer; rely on clean bloom highlight + ripple in World-Space.'
      );
    }

    const hasStaticImg = /<img\b/i.test(text);
    const hasLiveMotionMedia = /<(?:video|canvas|svg)\b/i.test(text);
    if (hasStaticImg && !hasLiveMotionMedia) {
      add(
        'low',
        'static-screenshot-only-stage',
        text.search(/<img\b/i),
        'Stage relies solely on static <img> captures without <video>, <canvas>, or animated <svg>; record live interactive UI/WebGL2 clips or add bespoke motion graphics.'
      );
    }

    const webglHit = /(?:getContext\s*\(\s*['"]webgl2?['"]\s*\)|\bTHREE\.WebGLRenderer\b)/.exec(text);
    if (webglHit && !/\b(?:uTime|uFrame|__seekAsync)\b/.test(text)) {
      add(
        'medium',
        'webgl-missing-seek-uniform',
        webglHit.index,
        'WebGL/Three.js stage lacks deterministic uTime/uFrame or window.__seekAsync(t) binding for frame-accurate rendering.'
      );
    }
    if (webglHit) {
      const rafHit = /\brequestAnimationFrame\s*\(/.exec(text);
      if (rafHit) {
        const rafCtx = text.slice(Math.max(0, rafHit.index - 240), Math.min(text.length, rafHit.index + 240));
        if (!/(?:\b(?:__seekMode|seekOnly|isSeekMode|isPreview|__paused)\b|if\s*\([^)]*\bpaused\b)/.test(rafCtx)) {
          add(
            'medium',
            'webgl-unconditional-raf',
            rafHit.index,
            'WebGL/Three.js stage calls requestAnimationFrame() without a seek-mode guard; drive rendering from window.__seekAsync(t) / uTime for frame-accurate capture.'
          );
        }
      }
    }

    const staticHoldAttr = /data-static-hold-sec\s*=\s*["'](\d+(?:\.\d+)?)["']/i.exec(text);
    if (staticHoldAttr && Number(staticHoldAttr[1]) > 2.5) {
      add(
        strictMode ? 'high' : 'medium',
        'repetitive-easing-or-static-hold',
        staticHoldAttr.index,
        `Static hold (${staticHoldAttr[1]}s > 2.5s) stalls visual pacing; keep camera drift or motion active.`
      );
    }

    const neonGlowHit = /box-shadow\s*:[^;}\n]*(?:0\s+0\s+(?:[3-9]\d|\d{3,})px[^;}\n]*#00f2fe|#00f2fe[^;}\n]*0\s+0\s+(?:[3-9]\d|\d{3,})px)/i.exec(text);
    if (neonGlowHit) {
      add(
        'high',
        'ai-slop-neon-glow',
        neonGlowHit.index,
        'Acid #00f2fe neon box-shadow glow is a banned AI-slop cliché; use clean editorial surface elevation.'
      );
    }

    const placeholderHit =
      /(?:APPLE BENTO\s*·\s*TACTILE RIG|\bPrimary Core\b|\bZero Drift\b|\bInspect Motion\b|\bLorem ipsum\b|\bTODO\b(?:\s*[:\-])?)/.exec(text);
    if (placeholderHit) {
      add(
        'high',
        'template-placeholder-leak',
        placeholderHit.index,
        `Template placeholder leaked into composition ("${placeholderHit[0]}"); replace with real beat data.`
      );
    }

    const cleanCanvasActive = typeof opts.cleanCanvas === 'boolean'
      ? opts.cleanCanvas
      : /\bdata-clean-canvas\s*=\s*["']true["']/i.test(text);
    if (cleanCanvasActive) {
      const markupNoStyle = text.replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, (m) => ' '.repeat(m.length));
      const dirtyChromeHit =
        /(?:class\s*=\s*["'][^"']*\b(?:window-bar|cursor-badge|click-badge|overlay-timer|hud-timer|timecode-hud)\b|id\s*=\s*["']cursorBadge["']|data-role\s*=\s*["']timer-overlay["'])/i.exec(
          markupNoStyle
        );
      if (dirtyChromeHit) {
        add(
          'high',
          'dirty-cinema-chrome',
          dirtyChromeHit.index,
          `Clean cinema frame forbids decorative chrome/timers/click-badges ("${dirtyChromeHit[0].slice(0, 48)}").`
        );
      }
    }

    // Scene text overload & 9:16 safe-zone static gate
    const isPortraitComp =
      /data-width\s*=\s*["']1080["'][^>]*data-height\s*=\s*["']1920["']|\bwidth\s*:\s*1080px\s*;[^}]*\bheight\s*:\s*1920px|\bdata-portrait\s*=\s*["']1["']/i.test(text);
    const bodyWithoutScriptStyle = text
      .replace(/<script\b[^>]*>[\s\S]*?<\/script>/gi, (m) => m.replace(/[^\n]/g, ' '))
      .replace(/<style\b[^>]*>[\s\S]*?<\/style>/gi, (m) => m.replace(/[^\n]/g, ' '));
    const isCodeModuleFile = /\.(?:[cm]?[jt]sx?)$/i.test(String(filePath || ''));
    const isHtmlMarkupTarget =
      mode === 'hyperframes' &&
      !isCodeModuleFile &&
      (/\.html?$/i.test(String(filePath || '')) || /<(?:!doctype|html|body|div|section|main|article)\b/i.test(bodyWithoutScriptStyle));
    if (isHtmlMarkupTarget) {
      const beatBlocks = bodyWithoutScriptStyle.match(/<div\b[^>]*class\s*=\s*["'][^"']*\bbeat-layer\b[^"']*["'][^>]*>[\s\S]*?(?=<div\b[^>]*class\s*=\s*["'][^"']*\bbeat-layer\b|<div\b[^>]*id\s*=\s*["']click-ripple["']|<\/body>|$)/gi) || [];
      const multiViewBlocks = beatBlocks.length > 0
        ? beatBlocks
        : (bodyWithoutScriptStyle.match(/<(?:section|div)\b[^>]*(?:class\s*=\s*["'][^"']*\b(?:ui-shell|stage-view|scene-view)\b|id\s*=\s*["']view[A-Z]\w*)[^>]*>[\s\S]*?<\/(?:section|div)>/gi) || []);
      const isMultiSceneCustom = /\bSCENES\s*=\s*\[|\bdata-scene\b/i.test(text);
      const textTargets = multiViewBlocks.length > 0
        ? multiViewBlocks
        : (isMultiSceneCustom && !strictMode ? [] : [bodyWithoutScriptStyle]);
      const wordCap = isPortraitComp ? 55 : 85;
      for (const blk of textTargets) {
        const plainWords = blk.replace(/<[^>]+>/g, ' ').trim().split(/\s+/).filter(Boolean);
        if (plainWords.length > wordCap) {
          add(
            'high',
            'scene-text-overload',
            Math.max(0, text.indexOf(blk.slice(0, 32))),
            `Scene exceeds word budget (${plainWords.length} > ${wordCap} words for ${isPortraitComp ? '9:16' : '16:9'}); trim copy to avoid container overflow.`
          );
          break;
        }
      }
    }

    if (isPortraitComp) {
      const shellMatch = /\.(?:ui-shell|hero-card|safe-panel)\s*\{([^}]*)\}/i.exec(text);
      const inlineShell = /<section\b[^>]*class\s*=\s*["'][^"']*\bui-shell\b[^"']*["'][^>]*style\s*=\s*["']([^"']+)["']/i.exec(bodyWithoutScriptStyle);
      const shellCandidates = [];
      if (shellMatch) shellCandidates.push({ css: shellMatch[1], index: shellMatch.index });
      if (inlineShell) shellCandidates.push({ css: inlineShell[1], index: inlineShell.index });
      for (const cand of shellCandidates) {
        const topPx = /(?<![-\w])top\s*:\s*(-?\d+(?:\.\d+)?)px/i.exec(cand.css);
        const leftPx = /(?<![-\w])left\s*:\s*(-?\d+(?:\.\d+)?)px/i.exec(cand.css);
        const widthPx = /(?<![-\w])width\s*:\s*(-?\d+(?:\.\d+)?)px/i.exec(cand.css);
        const topVal = topPx ? Number(topPx[1]) : 250;
        const leftVal = leftPx ? Number(leftPx[1]) : 64;
        const widthVal = widthPx ? Number(widthPx[1]) : 880;
        if (topVal < 130 || topVal > 1360 || leftVal < 24 || widthVal < 0 || leftVal + widthVal > 970) {
          add(
            'high',
            'safe-zone-9x16-violation',
            cand.index,
            `9:16 primary container (left=${leftVal}px, top=${topVal}px, width=${widthVal}px) overlaps Shorts/Reels UI overlays (must stay within x:24..970, y:130..1360).`
          );
          break;
        }
      }
    }

    if (strictMode && opts.mute !== true && !opts.hasExternalAudio) {
      const hasInlineCues = /data-sfx\s*=|data-audio-cue\s*=|<Sequence\b/i.test(text) || (Array.isArray(opts.sfxCues) && opts.sfxCues.length > 0);
      if (!hasInlineCues) {
        add(
          'high',
          'missing-sfx-cues',
          0,
          'Sound cue map (sfxCues / data-sfx) is empty and --mute was not specified; silent renders are blocked by Pre-Render Gate.'
        );
      }
    }

    // Cross-skill anti-AI-slop bridge from ui-ux-design-system
    const uiAudit = auditUiContent(rawText, filePath);
    const seenAntiSlop = new Set();
    for (const f of uiAudit?.findings || []) {
      if (f?.dimension !== 'antiSlop' || seenAntiSlop.has(f.ruleId)) continue;
      seenAntiSlop.add(f.ruleId);
      findings.push({
        severity: (f.ruleId === 'legacy-preset-clone' || strictMode) && f.severity === 'high' ? 'high' : (f.ruleId === 'legacy-preset-clone' ? 'high' : (f.severity === 'high' ? 'medium' : (f.severity || 'low'))),
        ruleId: f.ruleId,
        line: f.line || 1,
        file: filePath,
        message: f.message,
      });
    }
  }

  const errors = findings.filter((f) => f.severity === 'high');
  const warnings = findings.filter((f) => f.severity !== 'high');

  return {
    ok: errors.length === 0,
    mode,
    file: filePath,
    errors,
    warnings,
    findings,
  };
}

/**
 * Strict Pre-Render Gate wrapper blocking nondeterminism, layout animations, static holds,
 * text overload, 9:16 safe-zone violations, and silent tracks without --mute.
 */
export function lintPreRenderGate(content = '', filePath = 'composition.html', options = {}) {
  return lintVideoCompositionContent(content, filePath, {
    ...options,
    strict: true,
    preRenderGate: true,
  });
}

function collectVideoCompositionFiles(targetAbs, maxMatches = 200, acc = [], depth = 0, state = { truncated: false }) {
  if (depth > 5) return acc;
  let st;
  try {
    st = fs.statSync(targetAbs);
  } catch {
    return acc;
  }
  if (st.isFile()) {
    if (VIDEO_EXT_RE.test(targetAbs)) {
      if (acc.length >= maxMatches) {
        state.truncated = true;
        return acc;
      }
      try {
        const content = fs.readFileSync(targetAbs, 'utf8');
        acc.push({ filePath: targetAbs, content, mode: detectCompositionMode(content, targetAbs), isSingle: true });
      } catch {}
    }
    return acc;
  }
  let entries = [];
  try {
    entries = fs.readdirSync(targetAbs, { withFileTypes: true });
  } catch {
    return acc;
  }
  for (const entry of entries) {
    if (IGNORE_DIRS.has(entry.name)) continue;
    const full = path.join(targetAbs, entry.name);
    if (entry.isDirectory()) {
      collectVideoCompositionFiles(full, maxMatches, acc, depth + 1, state);
      if (state.truncated) break;
    } else if (entry.isFile() && VIDEO_EXT_RE.test(entry.name)) {
      try {
        const content = fs.readFileSync(full, 'utf8');
        const mode = detectCompositionMode(content, full);
        if (mode !== 'unknown') {
          if (acc.length >= maxMatches) {
            state.truncated = true;
            break;
          }
          acc.push({ filePath: full, content, mode, isSingle: false });
        }
      } catch {}
    }
  }
  return acc;
}

export function lintVideoCompositionPath(targetPath = process.cwd(), options = {}) {
  const safeOpts = options && typeof options === 'object' ? options : {};
  if (typeof targetPath !== 'string' || !targetPath.trim()) {
    return { ok: false, error: 'path_not_found', target: '', filesScanned: 0, results: [], errors: [], warnings: [], findings: [] };
  }
  const abs = path.resolve(targetPath);
  if (!fs.existsSync(abs)) {
    return { ok: false, error: 'path_not_found', target: abs, filesScanned: 0, results: [], errors: [], warnings: [], findings: [] };
  }
  const maxFiles = Math.max(1, Math.min(2000, Number(safeOpts.maxFiles) || 200));
  const scanState = { truncated: false };
  const files = collectVideoCompositionFiles(abs, maxFiles, [], 0, scanState);
  const results = files
    .map((item) => lintVideoCompositionContent(item.content, path.relative(abs, item.filePath) || path.basename(item.filePath), safeOpts))
    .filter((r) => r.mode !== 'unknown' || files.length === 1);
  const findings = results.flatMap((r) => r.findings);
  if (scanState.truncated) {
    findings.push({
      severity: 'low',
      ruleId: 'scan-truncated',
      line: 1,
      file: abs,
      message: `Composition scan reached maxFiles limit (${maxFiles}); some video composition files were skipped.`,
    });
  }
  const errors = findings.filter((f) => f.severity === 'high');
  const warnings = findings.filter((f) => f.severity !== 'high');
  return {
    ok: errors.length === 0,
    target: abs,
    filesScanned: results.length,
    ...(scanState.truncated ? { truncated: true } : {}),
    results,
    errors,
    warnings,
    findings,
  };
}

/**
 * Builds WebGL2-safe headless Chromium CLI arguments (SwiftShader enabled, no --disable-gpu).
 * @param {{ outPng: string, snapHtml: string, width?: number, height?: number, profileDir?: string }} opts
 * @returns {string[]}
 */
export function buildHeadlessChromiumArgs({
  outPng,
  snapHtml,
  width = 1280,
  height = 720,
  profileDir = '',
} = {}) {
  return [
    '--headless=new',
    '--use-angle=swiftshader',
    '--enable-unsafe-swiftshader',
    '--enable-webgl',
    '--hide-scrollbars',
    '--no-first-run',
    '--no-default-browser-check',
    `--user-data-dir=${profileDir}`,
    `--window-size=${Math.max(320, Number(width) || 1280)},${Math.max(240, Number(height) || 720)}`,
    `--screenshot=${outPng}`,
    pathToFileURL(snapHtml).href,
  ];
}

/**
 * Captures seeked PNG frames of a HyperFrames HTML composition at specified timestamps using local headless Chrome/Edge.
 */
export function captureHtmlTimelineSnapshots(htmlPath, options = {}) {
  const safeOpts = options && typeof options === 'object' ? options : {};
  const {
    timestampsSec = [0, 1],
    outDir = '',
    width = 1280,
    height = 720,
    browserExe = findHeadlessBrowserExecutable(),
    runBrowserFn = null,
  } = safeOpts;
  if (typeof htmlPath !== 'string' || !htmlPath.trim()) {
    return { ok: false, error: 'html_not_found', snapshots: [] };
  }
  const absHtml = path.resolve(htmlPath);
  if (!isFileSync(absHtml)) {
    return { ok: false, error: 'html_not_found', snapshots: [] };
  }
  if (!browserExe) {
    return { ok: true, skipped: true, reason: 'no_headless_browser', snapshots: [] };
  }

  const targetOutDir = resolveOutDir(absHtml, outDir);
  fs.mkdirSync(targetOutDir, { recursive: true });
  const rawHtml = fs.readFileSync(absHtml, 'utf8');
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'hf-snap-'));
  const snapshots = [];
  const errors = [];

  try {
    const rawTimes = Array.isArray(timestampsSec) && timestampsSec.length > 0 ? timestampsSec : [0];
    const times = Array.from(
      new Set(
        rawTimes.map((n) => Math.max(0, Number(n) || 0))
      )
    ).slice(0, 6);

    for (let i = 0; i < times.length; i++) {
      const t = times[i];
      const baseHref = new URL('./', pathToFileURL(absHtml)).href;
      const baseTag = `<base href="${baseHref}">`;
      const withBaseHtml = /<head(?:\s[^>]*)?>/i.test(rawHtml)
        ? rawHtml.replace(/<head(?:\s[^>]*)?>/i, (m) => `${m}${baseTag}`)
        : `${baseTag}\n${rawHtml}`;
      const inject = `<script>window.addEventListener('DOMContentLoaded',function(){try{if(typeof window.__seekAsync==='function'){Promise.resolve(window.__seekAsync(${t})).catch(function(){});}var map=window.__timelines||{};for(var k in map){var tl=map[k];if(tl&&typeof tl.seek==='function'){try{if(typeof tl.pause==='function')tl.pause(${t});tl.seek(${t});}catch(_e){}}}}catch(e){}});</script>`;
      const bodyCloseIdx = withBaseHtml.toLowerCase().lastIndexOf('</body>');
      const injectedHtml = bodyCloseIdx !== -1
        ? `${withBaseHtml.slice(0, bodyCloseIdx)}${inject}${withBaseHtml.slice(bodyCloseIdx)}`
        : `${withBaseHtml}\n${inject}`;
      const snapHtml = path.join(tmpRoot, `frame-${i}.html`);
      fs.writeFileSync(snapHtml, injectedHtml, 'utf8');
      const outPng = path.join(targetOutDir, `frame-${String(t).replace('.', '_')}s.png`);

      try {
        if (fs.existsSync(outPng)) {
          try {
            fs.unlinkSync(outPng);
          } catch (unlinkErr) {
            if (unlinkErr?.code !== 'ENOENT') {
              errors.push({
                t,
                message: `snapshot_cleanup_failed: ${unlinkErr?.code || unlinkErr?.message || 'unlink_failed'}`,
              });
              continue;
            }
          }
        }
        const browserArgs = buildHeadlessChromiumArgs({
          outPng,
          snapHtml,
          width,
          height,
          profileDir: path.join(tmpRoot, `prof-${i}`),
        });
        const runRes = typeof runBrowserFn === 'function'
          ? runBrowserFn(browserExe, browserArgs, 8000)
          : runHeadlessBrowserSync(browserExe, browserArgs, 8000);
        const runOk = Boolean(runRes && (runRes.ok === true || runRes.status === 0));
        if (runOk && isFileSync(outPng) && fs.statSync(outPng).size > 100) {
          snapshots.push({ t, path: outPng });
        } else {
          errors.push({
            t,
            message: !runOk
              ? (runRes?.status === 124 ? 'snapshot_capture_timeout' : 'snapshot_browser_failed')
              : 'snapshot_output_missing_or_empty',
          });
        }
      } catch (err) {
        errors.push({ t, message: err?.message || 'snapshot_capture_failed' });
      }
    }
  } finally {
    try {
      fs.rmSync(tmpRoot, { recursive: true, force: true, maxRetries: 5, retryDelay: 120 });
    } catch {}
  }

  return {
    ok: errors.length === 0 && snapshots.length > 0,
    skipped: false,
    snapshots,
    ...(errors.length > 0 ? { errors } : {}),
  };
}

function isFileSync(p) {
  try {
    return fs.existsSync(p) && fs.statSync(p).isFile();
  } catch {
    return false;
  }
}

function resolveOutDir(absHtml, outDir) {
  return outDir ? path.resolve(outDir) : path.join(path.dirname(absHtml), 'snapshots');
}

function resolveHtmlTarget(absTarget) {
  if (/\.html?$/i.test(absTarget) && isFileSync(absTarget)) {
    return absTarget;
  }
  try {
    if (fs.existsSync(absTarget) && fs.statSync(absTarget).isDirectory()) {
      const indexCand = path.join(absTarget, 'index.html');
      if (isFileSync(indexCand)) return indexCand;
      const htmlFiles = collectFilesByExt(absTarget, /\.html?$/i, IGNORE_DIRS);
      if (htmlFiles[0] && isFileSync(htmlFiles[0])) return htmlFiles[0];
    }
  } catch {}
  return '';
}

/**
 * Runs Level A keyframe inspection + Level B VLM rubric packet builder via lazy import
 * to avoid circular static dependencies with inspect-video-keyframes.mjs.
 */
export async function runVlmRubricAudit(htmlPath, options = {}) {
  const { inspectVideoKeyframes, buildVlmRubricPacket } = await import('./inspect-video-keyframes.mjs');
  const inspection = await inspectVideoKeyframes(htmlPath, {
    ...options,
    savePngs: options.savePngs !== undefined ? Boolean(options.savePngs) : true,
  });
  const cleanInspection = {
    ...inspection,
    frames: (inspection.frames || []).map(({ pngBuffer, ...rest }) => rest),
    uniqueFrames: (inspection.uniqueFrames || []).map(({ pngBuffer, ...rest }) => rest),
    duplicateFrames: (inspection.duplicateFrames || []).map(({ pngBuffer, ...rest }) => rest),
  };
  return {
    inspection: cleanInspection,
    vlmRubric: buildVlmRubricPacket(cleanInspection, options),
  };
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
    console.log('Usage: node lint-video-composition.mjs <file-or-dir> [--strict|--gate] [--mute] [--snapshot 0,1.5,3] [--vlm-rubric] [--out-dir <dir>] [--json]');
    process.exit(0);
  }
  let asJson = false;
  let useVlmRubric = false;
  let strict = false;
  let mute = false;
  let target = '';
  let snapRaw = '';
  let outDir = '';
  for (let i = 0; i < args.length; i++) {
    const a = args[i];
    if (a === '--json') asJson = true;
    else if (a === '--vlm-rubric') useVlmRubric = true;
    else if (a === '--strict' || a === '--gate') strict = true;
    else if (a === '--mute') mute = true;
    else if (a.startsWith('--snapshot=')) snapRaw = a.slice('--snapshot='.length);
    else if (a === '--snapshot' && i + 1 < args.length && !args[i + 1].startsWith('-')) snapRaw = args[++i];
    else if (a.startsWith('--out-dir=')) outDir = a.slice('--out-dir='.length);
    else if (a === '--out-dir' && i + 1 < args.length && !args[i + 1].startsWith('-')) outDir = args[++i];
    else if (!a.startsWith('-') && !target) target = a;
  }
  const effectiveTarget = target || process.cwd();
  const report = lintVideoCompositionPath(effectiveTarget, { strict, preRenderGate: strict, mute });
  const absTarget = path.resolve(effectiveTarget);
  const htmlTarget = (snapRaw || useVlmRubric) && effectiveTarget ? resolveHtmlTarget(absTarget) : '';
  const parsedTimes = snapRaw
    ? snapRaw.split(',').map((s) => Number(s.trim())).filter((n) => Number.isFinite(n) && n >= 0)
    : [];

  let snapRes = null;
  if (snapRaw && htmlTarget && !useVlmRubric) {
    snapRes = captureHtmlTimelineSnapshots(htmlTarget, { timestampsSec: parsedTimes.length ? parsedTimes : [0, 1], outDir });
  }

  let rubricAudit = null;
  if (useVlmRubric && htmlTarget) {
    rubricAudit = await runVlmRubricAudit(htmlTarget, {
      timestampsSec: parsedTimes.length ? parsedTimes : [0, 0.75, 1.5, 2.5, 3.5],
      outDir,
    });
  }

  const payload = {
    ...report,
    ...(snapRes ? { snapshots: snapRes } : {}),
    ...(rubricAudit ? { keyframeInspection: rubricAudit.inspection, vlmRubric: rubricAudit.vlmRubric } : {}),
  };
  if (asJson) {
    console.log(JSON.stringify(payload, null, 2));
  } else {
    console.log(`🎬 [Video Composition Lint] Files: ${report.filesScanned} | Status: ${report.ok ? 'PASS' : 'NEEDS FIX'}`);
    for (const f of report.findings) {
      console.log(`  - [${f.severity.toUpperCase()} · ${f.ruleId}] ${f.file}:L${f.line} — ${f.message}`);
    }
    if (snapRes) {
      console.log(`  📸 Snapshots: ${snapRes.skipped ? `skipped (${snapRes.reason})` : `${snapRes.snapshots.length} captured`}`);
      if (Array.isArray(snapRes.errors) && snapRes.errors.length > 0) {
        for (const err of snapRes.errors) {
          console.log(`    - [SNAPSHOT ERROR] t=${err.t}s — ${err.message}`);
        }
      } else if (snapRes.error) {
        console.log(`    - [SNAPSHOT ERROR] ${snapRes.error}`);
      }
    }
    if (rubricAudit) {
      const ins = rubricAudit.inspection;
      console.log(
        `  🧪 VLM Rubric QA: ${ins.skipped ? `skipped (${ins.reason})` : `unique=${ins.uniqueCount}/${ins.totalFrames}, levelAFindings=${ins.findings.length}, rubric=${rubricAudit.vlmRubric.rubricRef}`}`
      );
    }
  }
  const hasSnapshotFailures = Boolean(snapRes && !snapRes.skipped && !snapRes.ok);
  const hasKeyframeFailures = Boolean(rubricAudit && !rubricAudit.inspection.skipped && !rubricAudit.inspection.ok);
  if (!report.ok || hasSnapshotFailures || hasKeyframeFailures) process.exit(1);
}
