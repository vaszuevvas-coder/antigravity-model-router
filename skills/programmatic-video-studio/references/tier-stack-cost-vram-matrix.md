# Two-Tier Production Stack Matrix (`Tier 1` Deterministic Core vs `Tier 2` Pro Tools)

Default to **Tier 1 (`$0`, deterministic)** for all UI demos, kinetic typography, charts, 2D/3D explainers, and TTS/SFX. Escalate to **Tier 2** only for photoreal B-roll or complex character state machines, and always check VRAM or API cost before rendering.

---

## 1. Tier 1 — Deterministic Zero-Friction Core (Default)

| Engine / Tool | Best For | Cost & Hardware | Determinism & Notes |
| :--- | :--- | :--- | :--- |
| **HyperFrames / HTML + GSAP 3** | SaaS UI promos, Bento morphs, `editorial-doc-map`, Shorts | `$0`, `0 VRAM` | 100% frame-accurate via `window.__timelines` + `window.__seekAsync(t)`; free GSAP bonus plugins |
| **Three.js / WebGL2 (`#version 300 es`)** | Procedural shaders, particles, 3D maps, SVG-to-3D | `$0`, SwiftShader or GPU | Bind all shaders to `uTime`/`uFrame` (no `rAF`); Windows headless requires `--use-angle=swiftshader` |
| **Remotion / Motion Canvas** | React UI ecosystems, `<HtmlInCanvasMotionBlur>`, algorithmic graphs | `$0` personal / MIT (`Motion Canvas`) | Remotion requires company license for >3 seats; Motion Canvas uses Vite dev server by default |
| **Blender Python CLI (`-b -P`)** | 3D product shots, clay/depth/alpha passes (`film_transparent=True`) | `$0`, CPU or `4–8 GB VRAM` | Deterministic camera matrix export for 2D HUD overlays |
| **Manim Community CLI (`-t`)** | Mathematical curves, vector proofs, transparent WebM/PNG | `$0`, CPU | On Windows without MiKTeX, prefer `Text()` / SVG over `MathTex()` to avoid DVI errors |
| **Gemini Media Stack** | B-roll (`gemini-omni-1.2-flash`), Imagen, `gemini-3.8-flash-tts`, `lyria-3.5` | Google Gemini API (`0 VRAM`) | Single-take Russian TTS (`atempo <= 1.02`), stereo 3D SFX via `compose-video-sfx.mjs` |

---

## 2. Tier 2 — Optional Pro Extensions (Explicit Budget & 16 GB VRAM Guardrails)

| Tool / API | Best For | Cost / Speed Benchmark (2026-11) | Hard Constraints & Failure Modes |
| :--- | :--- | :--- | :--- |
| **ComfyUI (Local `16 GB VRAM`)** | `LTX-Video / LTX-2.x` FP8, `Wan 2.1` FP8/GGUF, `HunyuanVideo` FP8 + VAE Tiling | `$0`, ~`0.7–1.8 s/frame` (`720p` LTX) | **Preempt Ollama VRAM first** (`core/gpu/gpu-shared-state.mjs` / `preemptBackgroundGpuWork`) to prevent OOM; LTX-2.x frame counts MUST obey `(N * 8) + 1` (`25, 49, 73, 97, 121`) |
| **Rive State Machines** | Reactive vector characters & stateful UI icons | Free runtime / paid team IDE | Disable internal `rAF`; step deterministically via `stateMachine.advance(dt)` |
| **Google Veo 3.1 / Fast** | High-realism cinematic B-roll | `~$0.40/s` (`Veo 3.1`), `~$0.15/s` (`Fast`) | Expensive for iterative trial-and-error; lock storyboard beat timing before generation |
| **Runway Gen-4.5 / Kling** | Stylized camera B-roll, human motion | `~$0.12/s` (`Gen-4.5`), `~$0.09–0.20+/s` (`Kling`) | Style drift across cuts; composite under crisp Tier 1 vector/UI overlays (`RGB + Matte -> yuva420p`) |

---

## 3. Routing Checklist & `AGENTS.md` Non-Goals

1. **UI, text, metrics, maps, diagrams** → ALWAYS **Tier 1** (`HTML/GSAP`, `SVG`, `WebGL2`, `Manim`); never spend cloud video API budget on unreadable rasterized text.
2. **Local 16 GB GPU contention** → Never run a second local LLM server alongside Ollama; unload Ollama chat/embed models before launching ComfyUI video diffusion.
3. **Windows execution safety** → Invoke external CLIs (`ffmpeg`, `blender`, `manim`) with `execFileSync(..., { windowsHide: true })` and unquoted array arguments (no `shell: true`, no PowerShell `CommandLine` rewriting).
