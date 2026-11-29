# Media Render CLI Harnesses (`blender`, `manim`, `comfyui`) & 16 GB VRAM Preemption

`scaffold-cli-harness.mjs` provides `--json` machine-readable specifications, Windows-safe `execFileSync` argument builders, and VRAM preflight guards for external media renderers while preserving `$0` `Tier 1` fallbacks (`Three.js` / `SVG` / `HyperFrames`).

---

## 1. CLI Discovery & Profile Commands

```bash
# Soft-check which local media binaries exist on PATH (never throws if absent)
node "<skill_dir>/scripts/scaffold-cli-harness.mjs" --probe-media --json

# Inspect full JSON contract, FFmpeg alpha/xfade args, and constraints per engine
node "<skill_dir>/scripts/scaffold-cli-harness.mjs" --media-profile blender --json
node "<skill_dir>/scripts/scaffold-cli-harness.mjs" --media-profile manim --json
node "<skill_dir>/scripts/scaffold-cli-harness.mjs" --media-profile comfyui --json
```

All generated command specs obey the `CLI-Anything` contract (`--json` stdout, exit codes `0` ok / `1` runtime error / `2` invalid usage / `3` missing binary or VRAM preflight gap) and avoid `shell: true` so Windows paths with spaces never split or inject.

---

## 2. Engine Profiles & Windows Constraints

| Profile | Binary / API | Alpha / Output Contract | Windows Notes & Fallback |
| :--- | :--- | :--- | :--- |
| **`blender`** | `blender -b --python-exit-code 1 -P script.py -- ...` | `film_transparent=True`, RGBA PNG -> `libvpx-vp9 -pix_fmt yuva420p -auto-alt-ref 0` | Fallback: `Tier 1` `Three.js` / `webgl-shader-stage` |
| **`manim`** | `manim render -qh --transparent --format=webm scene.py SceneName` | Native WebM VP9 alpha / PNG sequence | `MathTex` requires **MiKTeX** / TeX Live in `PATH`; use Pango `Text()` or SVG `DrawSVG` fallback otherwise |
| **`comfyui`** | Local HTTP `POST /prompt` + WebSocket `/ws` (`127.0.0.1:8188`) | `LTX-2.x` / `Wan 2.1` FP8 (`720p` max on 16 GB VRAM) + FFmpeg pre-`xfade` normalization | Must satisfy **16 GB VRAM Ollama Preemption** & `(N * 8) + 1` frame count |

---

## 3. ComfyUI 16 GB VRAM Preemption (`IB-2`)

Running `LTX-2.x` or `Wan 2.1` FP8 in ComfyUI while Ollama holds `gemma4:12b` or `qwen3.5:9b` resident causes immediate CUDA OOM on 16 GB GPUs.

`validateComfyUiVramPlan(...)` in `scaffold-cli-harness.mjs` enforces:
1. **LTX-2.x Frame Modulus:** `frames >= 9 && (frames - 1) % 8 === 0` (`25, 49, 73, 97, 121`). Non-compliant counts fail fast and report `nearestValidFrames`.
2. **Resolution Guard:** Prompts above `720p` on `<= 16 GB` VRAM emit an OOM warning (`enable VAE tiling / cap height <= 720`).
3. **Ollama Preemption Hook:** When `ollamaActive` is true, `preemptOllama: true` invokes `preemptBackgroundGpuWork('comfyui_video_render')` from `core/gpu/gpu-shared-state.mjs` and instructs the caller to unload resident Ollama weights (`POST http://127.0.0.1:11434/api/generate` with `keep_alive: 0`) before queueing `POST /prompt`.
