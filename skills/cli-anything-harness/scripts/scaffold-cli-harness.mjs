#!/usr/bin/env node
/**
 * @file scaffold-cli-harness.mjs
 * @description Zero-dependency prober and contract validator for agent-native CLI harnesses (CLI-Anything protocol).
 */

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { preemptBackgroundGpuWork } from '../../../core/gpu/gpu-shared-state.mjs';

const SKIP_DIRS = new Set(['.git', 'node_modules', 'dist', 'build', '.venv', 'venv', '__pycache__', 'target', '.cache']);

const BACKEND_SIGNALS = [
  { id: 'python_cli', file: 'pyproject.toml', kind: 'Python package/CLI backend' },
  { id: 'node_cli', file: 'package.json', kind: 'Node.js / TypeScript backend' },
  { id: 'rust_cli', file: 'Cargo.toml', kind: 'Rust binary backend' },
  { id: 'go_cli', file: 'go.mod', kind: 'Go binary backend' },
  { id: 'cmake_cpp', file: 'CMakeLists.txt', kind: 'C/C++ native engine' },
];

const DATA_FORMAT_EXTS = new Set(['.json', '.xml', '.svg', '.yaml', '.yml', '.toml', '.sql', '.sqlite', '.blend', '.kra', '.xcf', '.mlt', '.tscn']);

/**
 * Probes a repository or app directory to map backend stack, existing CLI entrypoints, and project data formats.
 * @param {string} targetDir
 */
export function probeAppForCliHarness(targetDir = process.cwd()) {
  const absRoot = path.resolve(targetDir || process.cwd());
  if (!fs.existsSync(absRoot) || !fs.statSync(absRoot).isDirectory()) {
    return { ok: false, exitCode: 2, error: `Directory not found: ${absRoot}` };
  }

  const backends = [];
  const existingCliBins = [];
  const warnings = [];
  for (const sig of BACKEND_SIGNALS) {
    const p = path.join(absRoot, sig.file);
    let isRegFile = false;
    try {
      isRegFile = fs.existsSync(p) && fs.statSync(p).isFile();
    } catch (err) {
      warnings.push(`Failed to stat ${sig.file}: ${err?.message || err}`);
    }
    if (!isRegFile) continue;
    backends.push({ id: sig.id, manifest: sig.file, kind: sig.kind });
    if (sig.file === 'package.json') {
      try {
        const rawPkg = fs.readFileSync(p, 'utf8').replace(/^\uFEFF/, '');
        const pkg = JSON.parse(rawPkg);
        if (typeof pkg.bin === 'string') existingCliBins.push(pkg.bin);
        else if (pkg.bin && typeof pkg.bin === 'object') existingCliBins.push(...Object.keys(pkg.bin));
      } catch (err) {
        warnings.push(`Failed to parse package.json: ${err?.message || err}`);
      }
    }
  }

  const dataFormats = new Set();
  const commandCandidates = [];
  const walk = (dir, depth = 0) => {
    if (depth > 3) return;
    let ents = [];
    try {
      ents = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const ent of ents) {
      if (SKIP_DIRS.has(ent.name)) continue;
      const full = path.join(dir, ent.name);
      const rel = path.relative(absRoot, full).replace(/\\/g, '/');
      if (ent.isDirectory()) {
        if (/(?:^|\/)(?:cli|commands?|bin|scripts|actions?)$/i.test(rel) && commandCandidates.length < 25) {
          commandCandidates.push(rel);
        }
        walk(full, depth + 1);
      } else {
        const ext = path.extname(ent.name).toLowerCase();
        if (DATA_FORMAT_EXTS.has(ext)) dataFormats.add(ext);
        if (/(?:cli|cmd|main|harness|repl)\.(?:py|mjs|js|ts|go|rs)$/i.test(ent.name) && commandCandidates.length < 25) {
          commandCandidates.push(rel);
        }
      }
    }
  };
  walk(absRoot, 0);

  return {
    ok: true,
    exitCode: 0,
    root: absRoot,
    backends,
    existingCliBins,
    warnings,
    dataFormats: Array.from(dataFormats).sort(),
    commandCandidates: commandCandidates.slice(0, 20),
    recommendedStrategy: existingCliBins.length > 0
      ? 'wrap_existing_cli_with_json_contract'
      : backends.length > 0
        ? 'build_7phase_backend_harness'
        : 'inspect_binary_or_file_format_first',
  };
}

/**
 * Validates a generated CLI harness directory against the agent-native CLI-Anything contract.
 * Checks: entry script with --json & --help support, test presence, and consumer SKILL.md.
 * @param {string} harnessDir
 */
export function validateCliHarness(harnessDir = process.cwd()) {
  const absDir = path.resolve(harnessDir || process.cwd());
  if (!fs.existsSync(absDir) || !fs.statSync(absDir).isDirectory()) {
    return { ok: false, exitCode: 2, error: `Harness directory not found: ${absDir}`, checks: [], gaps: ['directory_missing'] };
  }

  let hasJsonFlag = false;
  let hasHelpFlag = false;
  let hasTests = false;
  let hasSkillMd = false;
  const scannedCode = [];
  const codeCandidates = [];
  const TEST_CODE_EXT_RE = /\.(?:py|mjs|cjs|mts|cts|js|ts|jsx|tsx|go|rs|sh|bats)$/i;
  const CODE_FILE_EXT_RE = /\.(?:py|mjs|cjs|mts|cts|js|ts|go|rs)$/i;
  const CLI_ENTRY_NAME_RE = /(?:^|[-_.])(?:cli|cmd|main|harness|repl|bin|entry|index)\./i;
  const CLI_ENTRY_DIR_RE = /(?:^|\/)(?:bin|cli|commands?|scripts)\//i;
  const JSON_CONTRACT_RE = /(?:--json\b|\bjson_output\b|\basJson\b|format\s*===?\s*['"]json['"]|['"]--json['"])/i;
  const HELP_CONTRACT_RE = /(?:--help\b|\busage:|(?:import\s+argparse|from\s+argparse\s+import|\bargparse\.ArgumentParser\b)|(?:import\s+click|from\s+click\s+import|@click\.)|(?:from\s+['"]commander['"]|require\(\s*['"]commander['"]\s*\))|(?:from\s+['"]yargs['"]|require\(\s*['"]yargs['"]\s*\))|(?:import\s+typer|from\s+typer\s+import|@typer\.)|\bparseArgs\b)/i;

  const walk = (dir, depth = 0) => {
    if (depth > 4) return;
    let ents = [];
    try {
      ents = fs.readdirSync(dir, { withFileTypes: true });
    } catch {
      return;
    }
    ents.sort((a, b) => a.name.localeCompare(b.name));
    for (const ent of ents) {
      if (SKIP_DIRS.has(ent.name)) continue;
      const full = path.join(dir, ent.name);
      const rel = path.relative(absDir, full).replace(/\\/g, '/');
      if (ent.isDirectory()) {
        walk(full, depth + 1);
      } else {
        if (/^SKILL\.md$/i.test(ent.name)) hasSkillMd = true;
        const isTestFile = TEST_CODE_EXT_RE.test(ent.name) && (
          /(?:\.test\.|\.spec\.|_test\.|^test_)/i.test(ent.name) ||
          /(?:^|\/)(?:tests?|__tests__)\//i.test(rel)
        );
        if (isTestFile) hasTests = true;
        if (!isTestFile && CODE_FILE_EXT_RE.test(ent.name)) {
          codeCandidates.push({ full, rel, name: ent.name, depth });
        }
      }
    }
  };
  walk(absDir, 0);

  codeCandidates.sort((a, b) => {
    const rankA = (CLI_ENTRY_NAME_RE.test(a.name) || CLI_ENTRY_DIR_RE.test(a.rel)) ? 0 : 1;
    const rankB = (CLI_ENTRY_NAME_RE.test(b.name) || CLI_ENTRY_DIR_RE.test(b.rel)) ? 0 : 1;
    if (rankA !== rankB) return rankA - rankB;
    if (a.depth !== b.depth) return a.depth - b.depth;
    return a.rel.localeCompare(b.rel);
  });

  for (const cand of codeCandidates) {
    if (scannedCode.length >= 40) break;
    try {
      const st = fs.statSync(cand.full);
      if (!st.isFile() || st.size > 2 * 1024 * 1024) continue;
      const raw = fs.readFileSync(cand.full, 'utf8');
      scannedCode.push(cand.rel);
      if (JSON_CONTRACT_RE.test(raw)) hasJsonFlag = true;
      if (HELP_CONTRACT_RE.test(raw)) hasHelpFlag = true;
    } catch {}
  }

  const checks = [
    { id: 'json_contract', passed: hasJsonFlag, detail: '--json machine-readable output support' },
    { id: 'self_describing_help', passed: hasHelpFlag, detail: '--help / usage documentation' },
    { id: 'automated_tests', passed: hasTests, detail: 'Automated unit/E2E tests' },
    { id: 'consumer_skill_md', passed: hasSkillMd, detail: 'Consumer SKILL.md guide' },
  ];
  const gaps = checks.filter((c) => !c.passed).map((c) => c.id);
  const ok = gaps.length === 0;

  return {
    ok,
    exitCode: ok ? 0 : 3,
    root: absDir,
    scannedCodeFiles: scannedCode.length,
    checks,
    gaps,
  };
}

export const MEDIA_RENDER_HARNESS_PROFILES = Object.freeze(Object.assign(Object.create(null), {
  blender: Object.freeze({
    id: 'blender',
    binary: 'blender',
    defaultArgs: Object.freeze(['-b', '{sceneBlend}', '--python-exit-code', '1', '-P', '{renderScript}', '--', '--out', '{outPattern}', '--camera-json', '{cameraJson}']),
    outputFormats: Object.freeze(['png_rgba_sequence', 'webm_vp9_alpha', 'json_camera_matrix']),
    fallbackTier1: 'webgl-shader-stage (Three.js / WebGL2 deterministic uTime)',
    vramRequirements: { minVramGb: 4, recommendedVramGb: 8, supportsCpuFallback: true },
    windowsNotes: 'Invoke via execFileSync("blender", args, { windowsHide: true }) with shell: false; enable scene.render.film_transparent = True and convert RGBA PNGs via libvpx-vp9 -pix_fmt yuva420p -auto-alt-ref 0.',
    jsonContractCommands: Object.freeze(['probe --json', 'render --scene <file.blend> --out <dir> --json', 'camera-export --json']),
  }),
  manim: Object.freeze({
    id: 'manim',
    binary: 'manim',
    defaultArgs: Object.freeze(['render', '-qh', '--transparent', '--format=webm', '{scriptPath}', '{sceneName}']),
    outputFormats: Object.freeze(['webm_vp9_alpha', 'png_rgba_sequence', 'mov_prores_4444']),
    fallbackTier1: 'editorial-doc-map (inline SVG + DrawSVG + deterministic GSAP math labels)',
    vramRequirements: { minVramGb: 0, recommendedVramGb: 2, supportsCpuFallback: true },
    windowsNotes: 'MathTex/Tex requires MiKTeX or TeX Live on PATH on Windows; prefer Pango Text()/MarkupText() or SVG fallback if latex is absent.',
    jsonContractCommands: Object.freeze(['probe --json', 'render --script <scene.py> --scene <Name> --transparent --json']),
  }),
  comfyui: Object.freeze({
    id: 'comfyui',
    binary: 'comfyui-api',
    defaultArgs: Object.freeze(['POST http://127.0.0.1:8188/prompt', 'WS ws://127.0.0.1:8188/ws']),
    outputFormats: Object.freeze(['mp4_h264_720p', 'png_matte_pair', 'webm_vp9_alpha']),
    fallbackTier1: 'hybrid-broll-overlay (procedural canvas/shader backdrop + crisp vector HUD)',
    vramRequirements: { minVramGb: 12, recommendedVramGb: 16, maxSafeHeightOn16Gb: 720, ollamaPreemptionRequired: true },
    windowsNotes: '16 GB VRAM hosts MUST unload Ollama (preemptBackgroundGpuWork + keep_alive: 0) before LTX-2.x/Wan 2.1 FP8; LTX frames MUST satisfy (N * 8) + 1.',
    jsonContractCommands: Object.freeze(['preflight --vram 16 --frames 49 --json', 'queue --workflow <workflow.json> --preempt-ollama --json']),
  }),
}));

function normalizePlainOptions(raw) {
  return raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
}

function parseStrictFiniteNumber(val) {
  if (typeof val === 'boolean' || val === null) return NaN;
  if (typeof val === 'string' && val.trim() === '') return NaN;
  const n = Number(val);
  return Number.isFinite(n) ? n : NaN;
}

function normalizeEvenFfmpegDim(raw, fallback) {
  const parsed = parseStrictFiniteNumber(raw);
  const base = Number.isFinite(parsed) && parsed > 0 ? Math.round(parsed) : fallback;
  const clamped = Math.max(64, base);
  return clamped - (clamped % 2);
}

/**
 * Builds shell-free FFmpeg arguments to merge RGB + luminance Matte into Windows Chromium-compatible WebM VP9 Alpha.
 */
export function buildFfmpegAlphaMergeArgs(rawOptions = {}) {
  const {
    rgbInput = 'rgb.mp4',
    matteInput = 'matte.mp4',
    outputPath = 'overlay-alpha.webm',
    fps = 30,
    width = 1920,
    height = 1080,
    crf = 18,
  } = normalizePlainOptions(rawOptions);
  const safeW = normalizeEvenFfmpegDim(width, 1920);
  const safeH = normalizeEvenFfmpegDim(height, 1080);
  const rawFps = parseStrictFiniteNumber(fps);
  const safeFps = Number.isFinite(rawFps) && rawFps > 0 ? Math.max(12, Math.min(120, Math.round(rawFps))) : 30;
  const rawCrf = parseStrictFiniteNumber(crf);
  const safeCrf = Number.isFinite(rawCrf) && rawCrf > 0 ? Math.max(4, Math.min(40, Math.round(rawCrf))) : 18;
  const norm = `scale=${safeW}:${safeH}:force_original_aspect_ratio=increase,crop=${safeW}:${safeH},fps=${safeFps},setsar=1`;
  const filterComplex = `[0:v]${norm},format=rgba[c];[1:v]${norm},format=gray[m];[c][m]alphamerge,format=yuva420p[v]`;

  return [
    '-y',
    '-i', String(rgbInput || 'rgb.mp4'),
    '-i', String(matteInput || 'matte.mp4'),
    '-filter_complex', filterComplex,
    '-map', '[v]',
    '-c:v', 'libvpx-vp9',
    '-pix_fmt', 'yuva420p',
    '-auto-alt-ref', '0',
    '-b:v', '0',
    '-crf', String(safeCrf),
    String(outputPath || 'overlay-alpha.webm'),
  ];
}

/**
 * Builds shell-free FFmpeg arguments that pre-normalize every stream (scale/crop/fps/setsar=1) before chaining xfade.
 */
export function buildFfmpegXfadeNormalizeArgs(rawOptions = {}) {
  const {
    inputs = ['clip1.mp4', 'clip2.mp4'],
    outputPath = 'merged.mp4',
    transition = 'fade',
    transitionDurationSec = 0.4,
    clipDurationsSec = [],
    width = 1920,
    height = 1080,
    fps = 30,
  } = normalizePlainOptions(rawOptions);
  const list = Array.isArray(inputs) && inputs.length > 0 ? inputs.map(String) : ['clip1.mp4'];
  const safeW = normalizeEvenFfmpegDim(width, 1920);
  const safeH = normalizeEvenFfmpegDim(height, 1080);
  const rawFps = parseStrictFiniteNumber(fps);
  const safeFps = Number.isFinite(rawFps) && rawFps > 0 ? Math.max(12, Math.min(120, Math.round(rawFps))) : 30;
  const rawTrans = parseStrictFiniteNumber(transitionDurationSec);
  const transDur = Number.isFinite(rawTrans) && rawTrans > 0 ? Math.max(0.05, Number(rawTrans.toFixed(3))) : 0.4;
  const safeTrans = String(transition || 'fade').replace(/[^a-z0-9_]/gi, '') || 'fade';

  const args = ['-y'];
  for (const inp of list) {
    args.push('-i', inp);
  }

  const filterParts = list.map(
    (_, idx) => `[${idx}:v]scale=${safeW}:${safeH}:force_original_aspect_ratio=increase,crop=${safeW}:${safeH},fps=${safeFps},setsar=1,format=yuv420p[v${idx}]`
  );

  let outLabel = '[v0]';
  if (list.length > 1) {
    const durations = Array.isArray(clipDurationsSec) ? clipDurationsSec : [];
    const parseClipDuration = (raw) => {
      const parsed = parseStrictFiniteNumber(raw);
      return Number.isFinite(parsed) && parsed > 0 ? parsed : 4.0;
    };
    let timelineSec = parseClipDuration(durations[0]);
    for (let i = 1; i < list.length; i++) {
      const clipDur = parseClipDuration(durations[i]);
      const stageTrans = Number(Math.max(0.001, Math.min(transDur, timelineSec, clipDur)).toFixed(3));
      const offsetSec = Math.max(0, Number((timelineSec - stageTrans).toFixed(3)));
      const nextLabel = i === list.length - 1 ? '[vout]' : `[vx${i}]`;
      filterParts.push(`${outLabel}[v${i}]xfade=transition=${safeTrans}:duration=${stageTrans}:offset=${offsetSec}${nextLabel}`);
      outLabel = nextLabel;
      timelineSec = Number((offsetSec + clipDur).toFixed(3));
    }
  } else {
    outLabel = '[v0]';
  }

  args.push('-filter_complex', filterParts.join(';'), '-map', outLabel, '-pix_fmt', 'yuv420p', String(outputPath || 'merged.mp4'));
  return args;
}

/**
 * Validates ComfyUI LTX-2.x / Wan 2.1 video diffusion plans against 16 GB VRAM limits,
 * (N * 8) + 1 frame rules, and optional Ollama VRAM preemption via core/gpu/gpu-shared-state.mjs.
 */
export function validateComfyUiVramPlan(rawOptions = {}) {
  const {
    vramGb = 16,
    frames = 49,
    width = 1280,
    height = 720,
    ollamaActive = false,
    preemptOllama = false,
  } = normalizePlainOptions(rawOptions);

  const rawVram = parseStrictFiniteNumber(vramGb);
  const safeVram = Number.isFinite(rawVram) && rawVram >= 0 ? rawVram : 0;
  const rawFrames = parseStrictFiniteNumber(frames);
  const hasFiniteFrames = Number.isFinite(rawFrames);
  const safeFrames = hasFiniteFrames ? rawFrames : null;
  const rawWidth = parseStrictFiniteNumber(width);
  const rawHeight = parseStrictFiniteNumber(height);
  const hasValidResolution = Number.isFinite(rawWidth) && rawWidth >= 64 && Number.isFinite(rawHeight) && rawHeight >= 64;
  const safeWidth = Number.isFinite(rawWidth) ? Math.round(rawWidth) : null;
  const safeHeight = Number.isFinite(rawHeight) ? Math.round(rawHeight) : null;

  const errors = [];
  const warnings = [];
  const validLtxModulus = hasFiniteFrames && Number.isInteger(rawFrames) && rawFrames >= 9 && (rawFrames - 1) % 8 === 0;
  const nearestValidFrames = !hasFiniteFrames || rawFrames < 9
    ? 9
    : Math.max(9, Math.round((rawFrames - 1) / 8) * 8 + 1);
  if (!validLtxModulus) {
    errors.push({
      code: 'ltx_invalid_frame_modulus',
      frames: safeFrames,
      nearestValidFrames,
      message: `LTX-2.x frame count ${hasFiniteFrames ? safeFrames : String(frames)} must satisfy (N * 8) + 1 (nearest valid: ${nearestValidFrames}).`,
    });
  }

  if (!hasValidResolution) {
    errors.push({
      code: 'invalid_resolution',
      width: safeWidth,
      height: safeHeight,
      message: `ComfyUI resolution ${String(width)}x${String(height)} must be finite numbers >= 64x64.`,
    });
  }

  if (safeVram < 12) {
    errors.push({
      code: 'insufficient_vram',
      vramGb: safeVram,
      message: `ComfyUI FP8 video diffusion requires >= 12 GB VRAM (detected ${safeVram} GB); fall back to Tier 1.`,
    });
  } else if (safeVram <= 16 && hasValidResolution && (safeHeight > 720 || safeWidth > 1280)) {
    warnings.push({
      code: 'resolution_oom_risk_16gb',
      width: safeWidth,
      height: safeHeight,
      message: `${safeWidth}x${safeHeight} exceeds safe 720p ceiling on 16 GB VRAM; enable VAE tiling or downscale to 1280x720.`,
    });
  }

  let preemption = null;
  if (ollamaActive) {
    if (!preemptOllama) {
      errors.push({
        code: 'ollama_vram_contention',
        message: 'Ollama model is resident in 16 GB VRAM; pass preemptOllama: true and unload via http://127.0.0.1:11434 before launching ComfyUI.',
      });
    } else if (errors.length === 0) {
      preemption = preemptBackgroundGpuWork('comfyui_video_render');
    }
  }

  return {
    ok: errors.length === 0,
    exitCode: errors.length === 0 ? 0 : 3,
    vramGb: safeVram,
    frames: safeFrames,
    nearestValidFrames,
    width: safeWidth,
    height: safeHeight,
    ollamaActive: Boolean(ollamaActive),
    ollamaUnloadRequired: Boolean(ollamaActive),
    ollamaEndpoint: 'http://127.0.0.1:11434',
    preempted: preemption,
    errors,
    warnings,
  };
}

/**
 * Softly probes local media binaries (blender, manim, ffmpeg, latex) without shell: true or throwing when absent.
 */
export function probeMediaRenderTools(rawOptions = {}) {
  const { envPath } = normalizePlainOptions(rawOptions);
  const rawPath = envPath !== undefined && envPath !== null
    ? String(envPath)
    : (process.env.PATH ?? process.env.Path ?? '');
  const dirs = rawPath
    .split(path.delimiter)
    .map((entry) => entry.trim().replace(/^"+|"+$/g, ''))
    .filter(Boolean);
  const isWin = process.platform === 'win32';
  const winExts = isWin
    ? Array.from(new Set(
        String(process.env.PATHEXT || '.COM;.EXE;.BAT;.CMD')
          .split(';')
          .map((ext) => ext.trim().toLowerCase())
          .filter(Boolean)
          .map((ext) => (ext.startsWith('.') ? ext : `.${ext}`))
      ))
    : [];

  const resolveBin = (binName) => {
    if (dirs.length === 0) return null;
    const hasWinExt = isWin && winExts.includes(path.extname(binName).toLowerCase());
    for (const dir of dirs) {
      if (isWin) {
        const candidates = hasWinExt
          ? [path.join(dir, binName)]
          : winExts.map((ext) => path.join(dir, `${binName}${ext}`));
        for (const cand of candidates) {
          try {
            if (fs.statSync(cand).isFile()) return cand;
          } catch {}
        }
      } else {
        const cand = path.join(dir, binName);
        try {
          if (fs.statSync(cand).isFile()) {
            fs.accessSync(cand, fs.constants.X_OK);
            return cand;
          }
        } catch {}
      }
    }
    return null;
  };

  const checkBin = (binName, fallbackTier1) => {
    const resolved = resolveBin(binName);
    return { binary: binName, installed: Boolean(resolved), executablePath: resolved, fallbackTier1 };
  };

  const blender = checkBin('blender', MEDIA_RENDER_HARNESS_PROFILES.blender.fallbackTier1);
  const manim = checkBin('manim', MEDIA_RENDER_HARNESS_PROFILES.manim.fallbackTier1);
  const ffmpeg = checkBin('ffmpeg', 'Node WAV PCM + pure-HTML interactive preview');
  const latex = checkBin('latex', 'Manim Pango Text()/MarkupText() or inline SVG');

  return {
    ok: true,
    exitCode: 0,
    platform: process.platform,
    tools: { blender, manim, ffmpeg, latex },
    manimLatexReady: latex.installed,
    windowsMiktexWarning: process.platform === 'win32' && !latex.installed
      ? 'MiKTeX/TeX Live not detected on PATH: avoid Manim MathTex()/Tex() and use Text() or SVG fallback.'
      : null,
  };
}

/**
 * Returns a complete agent-native --json media harness specification for blender, manim, comfyui, or all.
 */
export function buildMediaRenderHarnessSpec(profileId = 'blender', opts = {}) {
  const safeOpts = normalizePlainOptions(opts);
  const key = String(profileId || 'blender').toLowerCase().trim();
  if (key === 'all') {
    const profiles = {
      blender: buildMediaRenderHarnessSpec('blender', safeOpts),
      manim: buildMediaRenderHarnessSpec('manim', safeOpts),
      comfyui: buildMediaRenderHarnessSpec('comfyui', safeOpts),
    };
    const failedProfile = Object.values(profiles).find((p) => !p.ok);
    return {
      ok: !failedProfile,
      exitCode: failedProfile ? (failedProfile.exitCode || 3) : 0,
      profiles,
    };
  }

  const profile = Object.hasOwn(MEDIA_RENDER_HARNESS_PROFILES, key)
    ? MEDIA_RENDER_HARNESS_PROFILES[key]
    : null;
  if (!profile) {
    return {
      ok: false,
      exitCode: 2,
      error: `Unknown media profile "${profileId}". Expected blender, manim, comfyui, or all.`,
    };
  }

  const ffmpegAlphaMergeArgs = buildFfmpegAlphaMergeArgs({
    rgbInput: safeOpts.rgbInput || 'rgb.mp4',
    matteInput: safeOpts.matteInput || 'matte.mp4',
    outputPath: safeOpts.alphaOutput || `${key}-alpha.webm`,
    fps: safeOpts.fps || 30,
    width: safeOpts.width || 1920,
    height: safeOpts.height || 1080,
  });

  const ffmpegXfadeArgs = buildFfmpegXfadeNormalizeArgs({
    inputs: safeOpts.inputs || ['clip1.mp4', 'clip2.mp4'],
    outputPath: safeOpts.mergedOutput || `${key}-merged.mp4`,
    fps: safeOpts.fps || 30,
    width: safeOpts.width || 1920,
    height: safeOpts.height || 1080,
  });

  const vramPlan = key === 'comfyui'
    ? validateComfyUiVramPlan({
        vramGb: safeOpts.vramGb ?? 16,
        frames: safeOpts.frames ?? 49,
        width: safeOpts.width ?? 1280,
        height: safeOpts.height ?? 720,
        ollamaActive: Boolean(safeOpts.ollamaActive),
        preemptOllama: Boolean(safeOpts.preemptOllama),
      })
    : null;

  return {
    ok: vramPlan ? vramPlan.ok : true,
    exitCode: vramPlan ? vramPlan.exitCode : 0,
    profile,
    shellFreeExecContract: { runner: 'execFileSync', shell: false, windowsHide: true },
    exitCodes: { 0: 'ok', 1: 'runtime_error', 2: 'usage_error', 3: 'missing_binary_or_vram_preflight_gap' },
    ffmpegAlphaMergeArgs,
    ffmpegXfadeArgs,
    ...(vramPlan ? { vramPlan } : {}),
  };
}

const isMain = (() => {
  if (!process.argv[1]) return false;
  const self = path.resolve(fileURLToPath(import.meta.url));
  const arg = path.resolve(process.argv[1]);
  return process.platform === 'win32' ? self.toLowerCase() === arg.toLowerCase() : self === arg;
})();

if (isMain) {
  const args = process.argv.slice(2);
  if (args.includes('--help') || args.includes('-h') || args.length === 0) {
    console.log('Usage: node scaffold-cli-harness.mjs (--probe <dir> | --validate <harnessDir> | --probe-media | --media-profile <blender|manim|comfyui|all>) [--json]');
    process.exit(0);
  }
  const asJson = args.includes('--json');
  const getValArg = (flag) => {
    const eq = args.find((a) => a.startsWith(`${flag}=`));
    if (eq) return eq.slice(flag.length + 1);
    const idx = args.indexOf(flag);
    return idx !== -1 && args[idx + 1] && !args[idx + 1].startsWith('-') ? args[idx + 1] : '';
  };
  const probeTarget = getValArg('--probe');
  const valTarget = getValArg('--validate');
  const mediaProfile = getValArg('--media-profile');
  const probeMedia = args.includes('--probe-media');
  let res;
  if (probeTarget) {
    res = probeAppForCliHarness(probeTarget);
  } else if (valTarget) {
    res = validateCliHarness(valTarget);
  } else if (probeMedia) {
    res = probeMediaRenderTools();
  } else if (mediaProfile) {
    res = buildMediaRenderHarnessSpec(mediaProfile);
  } else {
    res = { ok: false, exitCode: 2, error: 'Specify --probe <dir>, --validate <harnessDir>, --probe-media, or --media-profile <id>' };
  }
  if (asJson) {
    console.log(JSON.stringify(res, null, 2));
  } else {
    console.log(res.ok ? `OK: ${res.root || res.profile?.id || 'media'}` : `GAPS/ERROR (${res.exitCode}): ${res.error || (res.gaps || []).join(', ')}`);
  }
  process.exit(res.exitCode ?? (res.ok ? 0 : 1));
}
