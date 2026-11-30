---
name: programmatic-video-studio
description: Programmatic HTML/GSAP and React video composition for 16:9 and 9:16 UI demos, virtual camera zoom-ins, pop-out controls, Shorts retention pacing, TTS voiceover prosody, 3D SFX, and MP4/WebM CLI rendering via HyperFrames and Remotion. Use when creating animated product demos, vertical Shorts/Reels, camera zoom walkthroughs, kinetic typography, or Remotion compositions.
---

# Programmatic Video Studio (HyperFrames + GSAP 3 + Remotion)

Build deterministic, frame-accurate 16:9 and 9:16 motion graphics, SaaS UI promos, and skill walkthrough videos from code without non-deterministic render flicker.

## 1. Engine Selection & Two-Tier Stack (`Tier 1` vs `Tier 2`)
- **HyperFrames / HTML + GSAP 3 (Default for standalone 16:9 & 9:16 UI promos)**: Choose plain HTML/CSS + paused GSAP timelines (`Apache-2.0`, with all former bonus plugins `SplitText`, `Flip`, `MotionPathPlugin`, `DrawSVGPlugin`, `MorphSVGPlugin`, `CustomEase` now free) because headless Edge/Chromium + FFmpeg renders seekable DOM timelines directly with zero bundler overhead.
- **Remotion / Motion Canvas / Blender & Manim CLI**: Choose Remotion (`useCurrentFrame`, `spring`, `@remotion/transitions`, `<HtmlInCanvasMotionBlur>`) for React ecosystems, Motion Canvas for TypeScript algorithmic explainers, and headless Blender/Manim CLI (`--probe-media`, [references/blender-manim-cli-pipeline.md](references/blender-manim-cli-pipeline.md)) for 3D/math alpha passes; for C++ DaVinci OpenFX or Resolume GLSL/ISF shaders, switch to `vj-video-fx-studio`.
- **Two-Tier Cost, 16 GB VRAM & Hybrid Alpha**: Default to `$0` deterministic **Tier 1** before escalating to **Tier 2** (`ComfyUI` 16 GB VRAM with Ollama preemption, `Rive` deterministic `stateMachine.advance(dt)`, or cloud `Veo`/`Runway`/`Kling`); consult [references/tier-stack-cost-vram-matrix.md](references/tier-stack-cost-vram-matrix.md), [references/hybrid-broll-compositing.md](references/hybrid-broll-compositing.md) (`alphamerge` -> `libvpx-vp9 -pix_fmt yuva420p -auto-alt-ref 0`), and [references/retention-and-metaphor-rules.md](references/retention-and-metaphor-rules.md).

## 2. Frame-Deterministic Timeline, World-Space Highlights & 12-Principles Physics
- **World-Space Highlights (`#liveStage`) + `getBoundingClientRect()` Cursor Projection**: Place all button highlight borders, click ripples (`#click-ripple`), and `#cursor-anchor-pin` inside World-Space `#camera`, and project only the unscaled `1.0x` Layer 4 cursor via `#cursor-anchor-pin.getBoundingClientRect()` so outline drift stays `0.00 px` under CSS 3D tilts and pull-backs (see [references/cinema-live-motion-playbook.md](references/cinema-live-motion-playbook.md)).
- **Strict Frame Purity & Physics (`motion-rig-kit.mjs`)**: Never use `Math.random()`, `Date.now()`, `performance.now()`, `setTimeout`/`setInterval`, CSS `transition`, `linear`/`ease` on UI/camera, or layout animations (`top`/`left`/`width`/`height`/`margin`). Drive timelines via `gsap.timeline({ paused: true })` + `window.__seekAsync(sec)` or Remotion `useCurrentFrame()` / `spring({ frame, fps })`, using `createSeededRandom`/`seededRandomAt`, `evaluateSpring`, `evaluateAnticipation`, `evaluateOvershoot`, `evaluateStaggerWave`, and `computeVelocityBlurPx`.
- **Anti-Slop WCAG-AA Token Presets**: Default to clean presets (`clean-editorial`, `tactile-light`, `minimal-dark-studio`, `bento-product`; contrast `>= 4.5:1`) with grids/chrome disabled on `16:9` (`cleanCanvas: true`). Use `ai_broll` strictly as atmospheric background — never let generative AI render small text or UI; overlay crisp DOM/SVG layers on top.

## 3. Mandatory Gated Pipeline (Storyboard IR → Lint Gate → QA → Audio Mix → MP4)
- **Single-Pass Ban**: NEVER render MP4 directly from a raw prompt. Always compile `storyboard.json` (`scenes[]`: `id`, `startSec`, `durationSec`, `format`, `visualType`, `cameraMove`, `onScreenText`, `voiceoverText`, `sfxCues[]`) enforcing a `0.0–2.5s` action hook (no slow logo intros), `1.5–2.2s` visual shifts, `>=40%` `live_ui` / `>=35%` `motion_graphic` / `<=25%` `kinetic_type`, and `9:16` safe-zones (`2–4` word captions).
- Consult [references/motion-choreography-camera.md](references/motion-choreography-camera.md), [references/archetypes-catalog.md](references/archetypes-catalog.md), [references/editorial-doc-motion.md](references/editorial-doc-motion.md), [references/data-viz-popups-annotations.md](references/data-viz-popups-annotations.md), [references/webgl-shaders-svg-morph.md](references/webgl-shaders-svg-morph.md), [references/director-storyboard-schema.md](references/director-storyboard-schema.md), and [references/vlm-qa-rubric.md](references/vlm-qa-rubric.md).
- **Exact Pipeline Commands** (`director-storyboard.mjs --strict` → `build-video-preview.mjs` → `lint-video-composition.mjs --strict` → `inspect-video-keyframes.mjs` → `render-video.mjs --pilot` (`-crf 16`) → `render-video.mjs --quality master`):
```bash
node "<skill_dir>/scripts/director-storyboard.mjs" --input ./storyboard.json --out-dir ./build --strict --estimate-cost --json
node "<skill_dir>/scripts/build-video-preview.mjs" --storyboard-dir ./build --out ./build/preview-embed.html --json
node "<skill_dir>/scripts/lint-video-composition.mjs" ./build/16-9.html --strict --json
node "<skill_dir>/scripts/inspect-video-keyframes.mjs" ./build/16-9.html --timestamps 0,0.8,1.6,2.4 --out-dir ./build/qa --vlm-rubric --json
node "<skill_dir>/scripts/render-video.mjs" ./storyboard.json --out ./build/pilot.mp4 --pilot --pilot-sec 12 --scale 0.5 --fps 30 --strict --json
node "<skill_dir>/scripts/render-video.mjs" ./storyboard.json --out ./build/final.mp4 --quality master --fps 60 --voiceover ./vo.wav --music ./bed.wav --sfx-pack ./sfx-pack --strict --json
```
- Standalone scaffold (`cleanCanvas: true` default):
```bash
node "<skill_dir>/scripts/motion-rig-kit.mjs" --scaffold live-ui-capture --format 16:9 --theme minimal-dark-studio --out ./demo.html --sfx-out ./cues.json --json
```

## 4. Frame-Accurate 3-Bus Sound Design & Mastering Audit (`compose-video-sfx.mjs`)
- Resolve timeline SFX via `resolveTimelineCuesRoundRobin` (round-robin CC0 WAVs or 3D stereo procedural PCM + stereo pan, banning consecutive identical SFX files via `auditSfxCueVariety`), mix 3 buses (`--voiceover` + sidechain-ducked `--music` at `-10..-12 dB` + SFX) via FFmpeg (`--preset shorts` -> `-14 LUFS / -1.2 dBTP`, `--preset cinema` -> `-16 LUFS / -1.5 dBTP`), and run `auditMasteredAudioTrack` against silence, clipping, and duration desync:
```bash
node "<skill_dir>/scripts/compose-video-sfx.mjs" --cues ./build/cues.json --out-dir ./sfx [--sfx-pack ./cc0-wav] [--voiceover ./vo.wav] [--music ./bed.wav] [--preset shorts|cinema] [--render <video.mp4>] [--json]
node "<skill_dir>/scripts/compose-video-sfx.mjs" --synth success --stereo --out ./sfx/success.wav --json
node "<skill_dir>/scripts/compose-video-sfx.mjs" --critique ./sfx/success.wav --json
```

## 5. Vertical Shorts Retention, Voiceover Prosody & 3D Sound Design
- **20s PAS + Seamless Loop**: Open mid-action at `0.0s` with a stark problem hook (`0–2.5s`), isolate one concrete pain (`2.5–6.8s`), prove the solution on live UI/telemetry with visual shifts every `1.5–2.2s` (`6.8–16.7s`), and loop the final clause seamlessly back into `0.0s` without verbal CTAs (`"Ставь лайк"`) so viewers replay instead of swiping away. Keep primary graphics in `y: 150..1360` and 2–4 word subtitles in `x: 54..930, y: 1370..1580` to clear Shorts UI overlays.
- **Studio Single-Take Voiceover (`gemini-3.8-flash-tts`, Zero `atempo` Speed-Up)**: Budget 20s Russian scripts to `~36–44` words (`17–19s` natural speech) so `tempoRatio` locks at **`1.000`** (never exceed `1.02` WSOLA time-stretch). Generate **one continuous single-take WAV** (`synthesizeSingleTakeRussianMonologue`) using a native `ru-RU` voice (`ru-ru-concierge-1` / `ru-ru-podcaster-1`) or Paid-tier Voice Remixing (`POST /v1beta/voices` `prompted.base_voice`), concise 3–5 word `speech_metadata.style` + inline `<breath>`, mandatory `ё`, aligned word captions via `gemini-3.5-transcribe`, and warm de-harsh podcast EQ (`-1.8 dB @ 3.35 kHz`, `+1.6 dB @ 160 Hz`).
- **Music & Non-Repetitive 3D Stereo SFX (`lyria-3.5` + `compose-video-sfx.mjs`)**: Generate 3-act instrumental beds via `lyria-3.5` (`Api-Revision: 2026-05-20`, Paid tier) with automatic fallback to an evolving 3-act stereo arrangement (never a static 1-bar loop), sidechain-duck `-10..12 dB` under speech, rotate `variantIndex` + `stereo: true` Haas micro-delay, verify `auditSfxCueVariety(cues)`, and master Shorts to `-14 LUFS` / `-1.2 dBTP`.
- Consult [references/shorts-retention-vo-sfx.md](references/shorts-retention-vo-sfx.md) for safe-zone coordinates, prosody presets, and 3-layer foley recipes.

## 6. Live UI Video, Bespoke Motion Graphics & Clean 16:9 Cinema Frame
- **Live Recording Over Static Screenshot Slideshows (`40 / 35 / 25` Balance)**: Capture real `30/60 fps` Playwright/CDP video clips (synced via `currentTime` + `seeked`) or `deviceScaleFactor: 2` Retina + animated DOM for interactive UI/WebGL2 maps, allocating `>= 40%` runtime to live interaction, `>= 35%` to bespoke explanatory motion graphics (8 patterns in [references/cinema-live-motion-playbook.md](references/cinema-live-motion-playbook.md)), and `<= 25%` to kinetic typography so demos never feel wooden.
- **Clean 16:9 Cinema Canvas**: Omit top status bars, chapter progress rails, running timers, burnt-in 16:9 subtitles (unless requested), `.cursor-badge` click text labels, and dotted callout boxes so viewers focus on full-screen product craft.
- **CC0 Foley & Mandatory Mid-Action / Mid-Pullback Pilot QA**: Pair speech (`atempo = 1.000`) with minimalist Dark-Tech sub-bass + round-robin CC0 SFX (`wyzowl/sfx-kit`), then inspect `>= 8` PNG frames from a `20–40 s` lossless pilot (`-crf 16`) specifically at mid-click, mid-3D-tilt, and mid-pullback to prove `0 px` outline drift before full render.
