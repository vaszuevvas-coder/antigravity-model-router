---
name: programmatic-video-studio
description: Programmatic HTML/GSAP and React video composition, frame-deterministic timeline choreography, Shorts/Reels retention pacing, TTS voiceover prosody, 3D SFX, and MP4/WebM CLI rendering via HyperFrames and Remotion. Use when creating animated product demos, vertical Shorts/Reels, promo videos, kinetic typography, or Remotion compositions.
---

# Programmatic Video Studio (HyperFrames + Remotion)

Build deterministic, frame-accurate motion graphics, product promos, and UI walkthrough videos from code without non-deterministic render flicker.

## 1. Engine Selection (`HyperFrames` vs `Remotion`)
- **HyperFrames (Default for standalone MP4/WebM promos & UI reels)**: Choose plain HTML/CSS + paused GSAP timelines (`Apache-2.0`) when generating self-contained promos, kinetic typography, or screen captures because headless Chromium + FFmpeg renders seekable web timelines directly without a React bundler setup.
- **Remotion (React / Next.js apps)**: Choose Remotion (`useCurrentFrame`, `useVideoConfig`, `spring`, `interpolate`, `<Sequence>`) when composing data-driven videos inside an existing React codebase or embedding an interactive `<Player>`.
- **Scope Boundary**: For C++ DaVinci Resolve OpenFX plugins, Resolume GLSL/ISF shaders, or Dota 2 live broadcast GSI overlays, switch to `vj-video-fx-studio`.

## 2. Frame-Deterministic Timeline Invariants
- **HyperFrames GSAP Contract**: Initialize `gsap.timeline({ paused: true })`, register it on `window.__timelines[compositionId]` matching `data-composition-id`, and prefer `.fromTo(...)` on `transform`/`opacity` so arbitrary backward/random seeks produce identical frames.
- **Remotion Frame Purity**: Drive every visual state from `useCurrentFrame()` and `spring({ frame, fps })`; omit CSS `transition`, `requestAnimationFrame`, `setInterval`, `Math.random()`, and `Date.now()` because parallel frame workers render out-of-order and will flicker or desync.
- **Compositor-Safe Properties**: Animate `transform` and `opacity` instead of `width`, `height`, `top`, or `left` so Chromium renders smoothly without layout thrash.

## 3. References & Pre-Render Verification Gate
- Consult [references/hyperframes-gsap.md](references/hyperframes-gsap.md) for HyperFrames HTML/GSAP templates, `npx hyperframes` commands, and `Remotion -> HyperFrames` translation.
- Consult [references/remotion-react.md](references/remotion-react.md) for React `<Composition>` / `interpolate(..., { extrapolateRight: 'clamp' })` patterns and `npx remotion` CLI rendering.
- Verify timeline determinism and capture seeked keyframe PNGs before running full MP4 encode:
```bash
node "<skill_dir>/scripts/lint-video-composition.mjs" <file-or-dir> [--snapshot 0,1.5,3 --out-dir <dir>] [--json]
```

## 4. Frame-Accurate Sound Design & Critique (`real-sfx` + `earshot`)
- Extract HyperFrames (`data-start`/GSAP) or Remotion (`<Sequence from={...}>`) cues, synthesize/resolve real WAV effects (`earshot` CLI if installed, otherwise zero-dep PCM synthesis), mix via FFmpeg at `-16 LUFS`, and audit peaks/silence so rendered videos never ship mute or clipped:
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
