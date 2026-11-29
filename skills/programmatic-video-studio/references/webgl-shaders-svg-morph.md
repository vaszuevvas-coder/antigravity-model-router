# Seek-Deterministic WebGL2 Shaders (`#version 300 es`) & SVG-to-3D (`IB-1`)

Every procedural shader, particle field, and Three.js canvas in `programmatic-video-studio` MUST be **100% frame-deterministic** so multi-threaded CDP frame capture, scrubbers, and `inspect-video-keyframes.mjs` produce identical output on any worker at any timestamp `t`.

---

## 1. Hard Determinism Contract

1. **Zero `requestAnimationFrame` loops during render:** Drive uniform `uTime` (seconds) and `uFrame` strictly from `window.__seekAsync(t)` / `applyFrameAt(t)`. Any unconditional `requestAnimationFrame(...)` in a WebGL/Three.js stage triggers `webgl-unconditional-raf` in `lint-video-composition.mjs`.
2. **Deterministic Hash / PRNG (`uSeed`):** Replace `Math.random()` with `hash21(vec2)` / integer Mulberry32 seeded by a fixed `uSeed`.
3. **NaN / Zero-Division Guard (`vj-video-fx-studio` Parity):** Always clamp `uResolution` and UV denominators (`max(uResolution, vec2(1.0))`, `max(d, 1e-4)`), and expose normalized control uniforms in `0.0..1.0` (`uIntensity`, `uMotion`, `uHueShift`) so presets map directly to Resolume/ISF modules in `vj-video-fx-studio`.
4. **Windows Headless WebGL2 Flags:** Chromium 130+ on Windows renders blank canvases under `--disable-gpu`. Always launch with:
   `--headless=new --use-angle=swiftshader --enable-unsafe-swiftshader --enable-webgl` (`buildHeadlessChromiumArgs`).

---

## 2. Recipe 1 — Aurora / Liquid Glass (`#version 300 es`)

```glsl
#version 300 es
precision highp float;
in vec2 vUv;
out vec4 fragColor;

uniform float uTime;
uniform float uIntensity; // 0.0..1.0 normalized (vj-video-fx-studio parity)
uniform vec2 uResolution;

float hash21(vec2 p) {
  p = fract(p * vec2(123.34, 456.21));
  p += dot(p, p + 45.32);
  return fract(p.x * p.y);
}

float noise(vec2 p) {
  vec2 i = floor(p), f = fract(p);
  f = f * f * (3.0 - 2.0 * f);
  return mix(
    mix(hash21(i), hash21(i + vec2(1.0, 0.0)), f.x),
    mix(hash21(i + vec2(0.0, 1.0)), hash21(i + vec2(1.0, 1.0)), f.x),
    f.y
  );
}

void main() {
  vec2 res = max(uResolution, vec2(1.0));
  vec2 uv = (gl_FragCoord.xy - 0.5 * res) / min(res.x, res.y);
  float w1 = noise(uv * 2.4 + vec2(uTime * 0.25, -uTime * 0.18));
  float w2 = noise(uv * 4.8 + vec2(-uTime * 0.2, w1 * 1.4));
  float ribbon = smoothstep(0.15, 0.92, w1 * 0.55 + w2 * 0.45);
  vec3 base = vec3(0.03, 0.05, 0.09);
  vec3 glow = mix(vec3(0.05, 0.48, 0.58), vec3(0.32, 0.85, 0.72), ribbon) * clamp(uIntensity, 0.1, 1.0);
  fragColor = vec4(base + glow * (0.45 + 0.55 * ribbon), 1.0);
}
```

---

## 3. Recipe 2 — SDF Metaballs (`smin` Smooth Union + Rim Specular)

```glsl
float smin(float a, float b, float k) {
  float h = clamp(0.5 + 0.5 * (b - a) / max(k, 1e-4), 0.0, 1.0);
  return mix(b, a, h) - k * h * (1.0 - h);
}

float metaballField(vec2 p, float t) {
  vec2 c1 = vec2(sin(t * 0.9) * 0.28, cos(t * 0.7) * 0.18);
  vec2 c2 = vec2(cos(t * 0.6) * 0.32, sin(t * 1.1) * 0.22);
  float d1 = length(p - c1) - 0.22;
  float d2 = length(p - c2) - 0.19;
  return smin(d1, d2, 0.16);
}
```

---

## 4. Recipe 3 — SVG Path-to-3D Ribbon & Instanced Particles (`THREE.InstancedMesh`)

Convert crisp SVG vector logos/routes into 3D instanced depth without random drift:
1. Sample `N` equidistant points along an `<svg><path>` via `pathEl.getPointAtLength((i / N) * totalLen)`.
2. Store normalized `(x, y)` coordinates + deterministic Mulberry32 Z-jitter inside a static typed buffer (`Float32Array`).
3. Inside `renderFrame(tSec)`: update each instance matrix deterministically using `sin(tSec * 1.4 + i * 0.12)` + curl displacement and call `mesh.instanceMatrix.needsUpdate = true; renderer.render(scene, camera)`.

---

## 5. Recipe 4 — Chromatic `whip-pan` Directional Transition

```glsl
vec3 chromaticWhipPan(sampler2D tex, vec2 uv, float progress) {
  // Peak chromatic split at mid-transition (progress = 0.5)
  float amt = sin(clamp(progress, 0.0, 1.0) * 3.14159265) * 0.022;
  float r = texture(tex, clamp(uv + vec2(amt, 0.0), 0.001, 0.999)).r;
  float g = texture(tex, clamp(uv, 0.001, 0.999)).g;
  float b = texture(tex, clamp(uv - vec2(amt, 0.0), 0.001, 0.999)).b;
  return vec3(r, g, b);
}
```
