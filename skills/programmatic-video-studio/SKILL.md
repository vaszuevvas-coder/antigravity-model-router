---
name: programmatic-video-studio
description: Programmatic HTML/GSAP and React video composition for 16:9 and 9:16 UI demos, virtual camera zoom-ins, pop-out controls, Shorts retention pacing, TTS voiceover prosody, 3D SFX, and MP4/WebM CLI rendering via HyperFrames and Remotion. Use when creating animated product demos, vertical Shorts/Reels, camera zoom walkthroughs, kinetic typography, or Remotion compositions.
---

# Programmatic Video Studio (HyperFrames + GSAP 3 + Remotion)

Build deterministic, frame-accurate 16:9 and 9:16 motion graphics, SaaS UI promos, and skill walkthrough videos from code without non-deterministic render flicker.

## 1. Engine Selection (`HyperFrames + GSAP 3` vs `Remotion` vs `Motion Canvas`)
- **HyperFrames / HTML + GSAP 3 (Default for standalone 16:9 & 9:16 UI promos)**: Choose plain HTML/CSS + paused GSAP timelines (`Apache-2.0`, with all former bonus plugins `SplitText`, `Flip`, `MotionPathPlugin`, `DrawSVGPlugin`, `MorphSVGPlugin`, `CustomEase` now free) because headless Edge/Chromium + FFmpeg renders seekable DOM timelines directly with zero bundler overhead.
- **Remotion (React / Next.js apps & studio registries)**: Choose Remotion (`useCurrentFrame`, `spring`, `@remotion/transitions`, `<HtmlInCanvasMotionBlur>`, `remocn` SaaS UI blocks; open-source alternative **Revideo**) when embedding videos in React or needing film-grade motion blur.
- **Motion Canvas (TypeScript explainers)**: Choose Motion Canvas for algorithmic diagrams and node-graph walkthroughs; for C++ DaVinci OpenFX, Resolume GLSL/ISF shaders, or Dota 2 GSI overlays, switch to `vj-video-fx-studio`.

## 2. Frame-Deterministic Timeline & Nested Camera Rig Invariants
- **4-Layer Nested Camera Rig**: Isolate `Stage Frame -> Camera Rig (transform-origin: 0 0; translate3d/scale/rotateX/Y) -> Live UI Stage -> Unscaled HUD (cursor, callout pills, SVG leaders, captions)` so 1.5x–1.85x zoom-ins never distort HUD typography or cursor scale across 16:9 and 9:16.
- **HyperFrames GSAP Contract**: Initialize `gsap.timeline({ paused: true })`, register it on `window.__timelines[compositionId]` matching `data-composition-id`, and prefer `.fromTo(...)` on `transform`/`opacity` (or offline-resilient analytical `seek(sec)` fallback) so arbitrary backward/random seeks produce identical frames.
- **Remotion Frame Purity**: Drive every visual state from `useCurrentFrame()` and `spring({ frame, fps })`; omit CSS `transition`, `requestAnimationFrame`, `setInterval`, `Math.random()`, and `Date.now()` because parallel frame workers render out-of-order and will flicker or desync.
- **Compositor-Safe Properties**: Animate `transform` and `opacity` instead of `width`, `height`, `top`, or `left` so Chromium renders smoothly without subpixel layout jitter.

## 3. Motion Choreography, Dual-Format Scaffolding & Verification Gate
- Consult [references/motion-choreography-camera.md](references/motion-choreography-camera.md) for the 8 SaaS UI motion moves (3D tilt push-in, spotlight pop-out button, Bezier cursor click ripple, DrawSVG callouts, whip-pan match cuts, before/after Flip morph, odometer counters, dual-format 16:9/9:16 safe zones).
- Consult [references/hyperframes-gsap.md](references/hyperframes-gsap.md) for free GSAP 3 bonus plugins and HyperFrames templates, and [references/remotion-react.md](references/remotion-react.md) for React `<Composition>`, `@remotion/transitions`, and `<HtmlInCanvasMotionBlur>`.
- Scaffold an offline-resilient 16:9 or 9:16 composition (`ui-spotlight` | `before-after` | `feature-tour`, theme `dark-tech-glass` | `light-editorial`) with synchronized 3D SFX cues, then lint & capture seeked keyframe PNGs before full MP4 encode:
```bash
node "<skill_dir>/scripts/motion-rig-kit.mjs" --scaffold ui-spotlight --format 16:9 --theme dark-tech-glass --out ./demo.html --sfx-out ./cues.json --json
node "<skill_dir>/scripts/lint-video-composition.mjs" ./demo.html [--snapshot 0,1.5,3 --out-dir <dir>] [--json]
```

## 4. Frame-Accurate Sound Design & Critique (`real-sfx` + `earshot`)
- Extract HyperFrames (`data-start`/GSAP) or Remotion (`<Sequence from={...}>`) cues (or use cues emitted by `motion-rig-kit.mjs`), synthesize/resolve real WAV effects (`earshot` CLI if installed, otherwise zero-dep PCM synthesis), mix via FFmpeg at `-16 LUFS`, and audit peaks/silence so rendered videos never ship mute or clipped:
```bash
node "<skill_dir>/scripts/compose-video-sfx.mjs" --cues <composition> --out-dir ./sfx [--render <video.mp4>] [--json]
node "<skill_dir>/scripts/compose-video-sfx.mjs" --synth success --out ./sfx/success.wav --json
node "<skill_dir>/scripts/compose-video-sfx.mjs" --critique ./sfx/success.wav --json
```

## 5. Vertical Shorts Retention, Voiceover Prosody & 3D Sound Design
- **20s PAS + Seamless Loop**: Open mid-action at `0.0s` with a stark problem hook (`0–2.5s`), isolate one concrete pain (`2.5–6.8s`), prove the solution on live UI/telemetry with visual shifts every `1.5–2.2s` (`6.8–16.7s`), and loop the final clause seamlessly back into `0.0s` without verbal CTAs (`"Ставь лайк"`) so viewers replay instead of swiping away. Keep primary graphics in `y: 150..1360` and 2–4 word subtitles in `x: 54..930, y: 1370..1580` to clear Shorts UI overlays.
- **Studio Single-Take Voiceover (`gemini-3.8-flash-tts`, Zero `atempo` Speed-Up)**: Budget 20s Russian scripts to `~36–44` words (`17–19s` natural speech) so `tempoRatio` locks at **`1.000`** (never exceed `1.02` WSOLA time-stretch). Generate **one continuous single-take WAV** (`synthesizeSingleTakeRussianMonologue`) using a native `ru-RU` voice (`ru-ru-concierge-1` / `ru-ru-podcaster-1`) or Paid-tier Voice Remixing (`POST /v1beta/voices` `prompted.base_voice`), concise 3–5 word `speech_metadata.style` + inline `<breath>`, mandatory `ё`, aligned word captions via `gemini-3.5-transcribe`, and warm de-harsh podcast EQ (`-1.8 dB @ 3.35 kHz`, `+1.6 dB @ 160 Hz`).
- **Music & Non-Repetitive 3D Stereo SFX (`lyria-3.5` + `compose-video-sfx.mjs`)**: Generate 3-act instrumental beds via `lyria-3.5` (`Api-Revision: 2026-05-20`, Paid tier) with automatic fallback to an evolving 3-act stereo arrangement (never a static 1-bar loop), sidechain-duck `-10..12 dB` under speech, rotate `variantIndex` + `stereo: true` Haas micro-delay, verify `auditSfxCueVariety(cues)`, and master Shorts to `-14 LUFS` / `-1.2 dBTP`.
- Consult [references/shorts-retention-vo-sfx.md](references/shorts-retention-vo-sfx.md) for safe-zone coordinates, prosody presets, and 3-layer foley recipes.
