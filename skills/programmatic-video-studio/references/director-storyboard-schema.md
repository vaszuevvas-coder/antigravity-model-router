# Unified Storyboard / Director JSON Schema (`16:9` + `9:16`)

`director-storyboard.mjs` compiles one declarative Storyboard IR into both **`16:9` (`1920×1080`)** and **`9:16` (`1080×1920`)** deterministic HTML compositions plus a unified stereo SFX cue manifest compatible with `compose-video-sfx.mjs`.

---

## 1. Canonical JSON Schema

```json
{
  "meta": {
    "id": "tunnel-shorts-demo",
    "title": "The Tunnel Smart Routing",
    "formatArchetype": "viral-shorts",
    "aesthetic": "apple_bento",
    "theme": "dark-tech-glass",
    "fps": 30
  },
  "voiceover": {
    "language": "ru",
    "targetWps": 2.2,
    "script": "Забудьте про слив квоты на чтение огромных файлов..."
  },
  "beats": [
    {
      "id": "hook-01",
      "archetype": "apple-bento-morph",
      "durationSec": 2.2,
      "title": "35% меньше токенов",
      "subtitle": "Мгновенный AST-срез из RAM",
      "visualMetaphor": "Bento-ячейка сжимает 3000 строк в 25-строчный срез",
      "targetXNorm": 0.62,
      "targetYNorm": 0.54,
      "zoom": 1.45,
      "rotateX": 4,
      "rotateY": -5,
      "tier": "tier1",
      "transition": { "type": "j-cut", "audioLeadMs": 320, "audioTailMs": 0 },
      "sfx": [{ "offsetSec": 0.05, "type": "scene_impact", "label": "hook_hit" }],
      "broll": { "provider": "none", "durationSec": 0, "src": "", "prompt": "" }
    }
  ]
}
```

## 2. Field Rules & Guardrails

- **`meta.formatArchetype`:** `'product-demo' | 'viral-shorts' | 'youtube-essay' | 'cinema-promo'`
- **`meta.aesthetic`:** `'apple_bento' | 'vox_editorial' | 'webgl_rive_3d' | 'hybrid_broll'`
- **`beats[].archetype`:** any of the 7 archetypes in `motion-rig-kit.mjs` (`ui-spotlight`, `before-after`, `feature-tour`, `apple-bento-morph`, `editorial-doc-map`, `webgl-shader-stage`, `hybrid-broll-overlay`).
- **`beats[].visualMetaphor`:** mandatory concise description of what visually demonstrates the idea (prevents text-wall slides).
- **`beats[].transition`:** `'cut' | 'j-cut' | 'l-cut' | 'match-cut' | 'whip-pan'`; `j-cut` places an anticipatory SFX cue at `startSec - audioLeadMs / 1000`, while `l-cut` carries a trailing sweep at `endSec + audioTailMs / 1000`.
- **`voiceover`:** validated against total duration so `estimatedAtempo <= 1.02`.
- **`tier` & `broll.provider`:** `'tier1'` (`$0`) or `'tier2'` (`veo-3.1`, `veo-3.1-fast`, `runway-gen4.5`, `kling`, `comfyui-ltx`, `rive`), audited by `--estimate-cost`.

## 3. CLI Usage

```bash
node "<skill_dir>/scripts/director-storyboard.mjs" --sample viral-shorts --out-dir ./build --estimate-cost --json
node "<skill_dir>/scripts/director-storyboard.mjs" --input ./storyboard.json --formats 16:9,9:16 --out-dir ./build --json
```
