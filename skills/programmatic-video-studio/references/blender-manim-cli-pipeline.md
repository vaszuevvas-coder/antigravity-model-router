# Headless Blender & Manim CLI Pipeline (`CA-3`)

Use optional local **Blender** and **Manim** CLI engines for true 3D/math alpha passes composited onto `Tier 1` HTML/GSAP scenes—with soft preflight fallback to `Three.js` / `SVG` whenever those binaries are absent.

---

## 1. Soft Preflight Discovery (`probeMediaRenderTools`)

Always probe availability first (`execFileSync` without `shell: true`) so pipelines never crash on clean machines:

```bash
node "<cli-anything-harness>/scripts/scaffold-cli-harness.mjs" --probe-media --json
```

If `blender` or `manim` reports `installed: false`, seamlessly fall back to `Tier 1` (`webgl-shader-stage` / `Three.js InstancedMesh` / `editorial-doc-map` SVG parallax).

---

## 2. Headless Blender Python CLI (`--python-exit-code 1`)

### Render Command Contract
Always pass `-b` (background) and `--python-exit-code 1` (so Python exceptions propagate non-zero exit codes cleanly) via an argument array (`execFileSync`, no `shell: true`):

```bash
blender -b scene.blend --python-exit-code 1 -P render_pass.py -- \
  --out ./renders/pass_ --camera-json ./renders/camera.json --fps 30
```

### Transparent Film & 2D-HUD Camera Projection JSON
Inside `render_pass.py`, enable transparent alpha film and export per-frame `modelview_projection` matrices + projected 2D normalized `[0..1]` anchor coordinates so Layer 4 DOM callouts lock with `0.00 px` drift:

```python
import bpy, json
from bpy_extras.object_utils import world_to_camera_view

scene = bpy.context.scene
scene.render.film_transparent = True
scene.render.image_settings.file_format = 'PNG'
scene.render.image_settings.color_mode = 'RGBA'

# Per frame: project anchor empty onto camera NDC [0..1]
co_ndc = world_to_camera_view(scene, scene.camera, anchor_obj.matrix_world.translation)
frame_anchor = {
  "frame": scene.frame_current,
  "xNorm": float(co_ndc.x),
  "yNorm": float(1.0 - co_ndc.y),
  "mvp": [list(row) for row in (scene.camera.calc_matrix_camera(bpy.context.evaluated_depsgraph_get()) @ scene.camera.matrix_world.inverted())]
}
```

Convert transparent RGBA sequences to Windows-safe WebM VP9 alpha with:
```bash
ffmpeg -y -framerate 30 -i ./renders/pass_%04d.png \
  -c:v libvpx-vp9 -pix_fmt yuva420p -auto-alt-ref 0 -b:v 0 -crf 18 ./renders/pass-alpha.webm
```

---

## 3. Headless Manim CLI (`-t` Alpha & Windows MiKTeX Caveat)

### Transparent Render Command
Use Manim Community CLI in transparent mode (`-t` / `--transparent`):

```bash
manim render -qh --transparent --format=webm scene.py TheoremScene
```

Invoke via `execFileSync('manim', ['render', '-qh', '--transparent', '--format=webm', scriptPath, sceneName], { windowsHide: true })` (never `shell: true`, protecting Windows paths with spaces).

### Windows MiKTeX / TeX Live Warning
- `MathTex` and `Tex` nodes spawn `latex` / `dvisvgm` under the hood. On Windows without **MiKTeX** or **TeX Live** in `PATH`, Manim throws `FileNotFoundError` during LaTeX compilation.
- **Mitigation:** In preflight or code-only scenes, prefer Pango-based `Text(...)` / `MarkupText(...)` (zero LaTeX dependency), or verify `latex --version` before scheduling `MathTex` scenes; fall back to crisp inline SVG + `DrawSVG` / `GSAP` math typography when TeX is unavailable.
