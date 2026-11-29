# HyperFrames HTML + GSAP 3 Timeline Reference

## 1. Free GSAP 3 Bonus Plugins (Zero License Cost)
All former Club GSAP plugins are now **100% free** in standard `gsap` npm / jsDelivr CDN builds:
- **`SplitText`**: Line/word/character masked headline reveals (`overflow: hidden` line wrappers).
- **`Flip`**: Seamless layout morphs (Before/After card reshuffling, modal expansions, tab transitions).
- **`MotionPathPlugin`**: Curved Bezier cursor trajectories and floating badge orbits.
- **`DrawSVGPlugin`**: Progressive stroke drawing for callout leader arrows and diagram paths.
- **`MorphSVGPlugin`**: Smooth icon/badge vector shape morphing.
- **`CustomEase` / `CustomBounce`**: Studio spring-like zoom curves (`CustomEase.create('cam', 'M0,0 C0.16,1 0.3,1 1,1')`).

Register them once before constructing the paused timeline:
```js
gsap.registerPlugin(SplitText, Flip, MotionPathPlugin, DrawSVGPlugin, CustomEase);
```

## 2. Deterministic Nested Camera Rig Template (Offline-Resilient)
Use the 4-layer Nested Camera Rig (`Stage Frame -> Camera Rig -> Live UI -> Unscaled HUD`) so zoom-ins never blur or blow up cursor/callouts. Keep an analytical fallback inside `window.__timelines[id]` so headless Edge/Chrome renders deterministically even without internet/CDN access:

```html
<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8" />
  <style>
    html, body { margin: 0; width: 1920px; height: 1080px; overflow: hidden; background: #07111a; }
    .stage { position: relative; width: 1920px; height: 1080px; overflow: hidden; perspective: 1400px; }
    .camera-rig { position: absolute; inset: 0; transform-origin: 0 0; will-change: transform; }
    .hud-layer { position: absolute; inset: 0; pointer-events: none; }
    .cta-btn { opacity: 0; transform: translate3d(0, 24px, 0) scale(0.88); will-change: transform, opacity; }
  </style>
</head>
<body>
  <div id="root" class="stage" data-composition-id="promo-intro" data-start="0" data-duration="6" data-width="1920" data-height="1080">
    <div id="camera" class="camera-rig">
      <button id="cta" class="cta-btn" data-start="1.1" data-sfx="pop">Activate Router</button>
    </div>
    <div id="hud" class="hud-layer"></div>
  </div>
  <script>
    const tl = gsap.timeline({ paused: true });
    tl.fromTo('#camera', { scale: 1, x: 0, y: 0 }, { scale: 1.65, x: -480, y: -260, duration: 0.9, ease: 'power3.inOut' }, 0.8);
    tl.fromTo('#cta', { opacity: 0, y: 24, scale: 0.88 }, { opacity: 1, y: 0, scale: 1, duration: 0.45, ease: 'back.out(1.6)' }, 1.1);
    window.__timelines = window.__timelines || {};
    window.__timelines['promo-intro'] = tl;
  </script>
</body>
</html>
```

## 3. Instant Scaffold CLI (`motion-rig-kit.mjs`) & HyperFrames Workflow
Generate a production-ready, offline-resilient `16:9` or `9:16` HTML composition (`ui-spotlight` | `before-after` | `feature-tour`) in `dark-tech-glass` or `light-editorial` theme plus synchronized 3D SFX cues:
```bash
node "<skill_dir>/scripts/motion-rig-kit.mjs" --scaffold ui-spotlight --format 16:9 --theme dark-tech-glass --out ./demo-16x9.html --sfx-out ./cues.json --json
node "<skill_dir>/scripts/motion-rig-kit.mjs" --scaffold feature-tour --format 9:16 --theme light-editorial --out ./short-9x16.html --sfx-out ./short-cues.json --json
```
- Lint structure, compositor safety & seek safety: `node "<skill_dir>/scripts/lint-video-composition.mjs" ./demo-16x9.html --snapshot 0,1.5,3 --json`
- HyperFrames CLI alternative (if installed): `npx hyperframes lint` -> `npx hyperframes snapshot --at 0,1.5,3` -> `npx hyperframes render --output out.mp4 --fps 30`

## 4. Remotion -> HyperFrames Translation Map
| Remotion Concept | HyperFrames Equivalent |
| :--- | :--- |
| `<Composition id="..." durationInFrames fps>` | `data-composition-id`, `data-start`, `data-duration`, `data-width`, `data-height` |
| `<Sequence from={30} durationInFrames={90}>` | `data-start="1" data-duration="3"` + `tl.fromTo(..., positionSeconds)` |
| `interpolate(frame, [0, 30], [0, 1], clamp)` | `tl.fromTo(el, { opacity: 0 }, { opacity: 1, duration: 1 }, 0)` |
| `spring({ frame, fps, config })` | `gsap` ease (`back.out`, `CustomEase`) or `evaluateSpring()` in `motion-rig-kit.mjs` |
