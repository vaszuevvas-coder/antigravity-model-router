import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { lintVideoCompositionContent } from '../skills/programmatic-video-studio/scripts/lint-video-composition.mjs';
import { synthesizeProceduralWavBuffer } from '../skills/programmatic-video-studio/scripts/compose-video-sfx.mjs';
import {
  CHAPTERS_SPEC,
  SCENES_SPEC,
  SHOWCASE_META,
  countSpokenWords,
  formatReadableSubtitleText,
} from '../scripts/showcase-8m-data.mjs';
import {
  buildCompactSubtitles,
  buildShowcaseSfxCues,
  buildShowcaseTimeline,
  formatSubtitlesAsSrt,
} from '../scripts/showcase-8m-audio.mjs';
import { buildShowcaseHtml } from '../scripts/showcase-8m-html.mjs';
import {
  ensureStudioSfxPack,
  getAllStudioSfxRelPaths,
  loadStudioSfxSamples,
  resolveStudioSfxRelPath,
  STUDIO_SFX_CATALOG,
} from '../scripts/lib/studio-sfx-library.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const ROOT_DIR = path.resolve(__dirname, '..');

describe('Showcase 8m Video Pipeline', () => {
  it('covers 8 chapters and 24 scenes with mandatory ё and zero CTA spam', () => {
    assert.equal(CHAPTERS_SPEC.length, 8);
    assert.equal(SCENES_SPEC.length, 24);
    const totalWords = SCENES_SPEC.reduce((acc, s) => acc + countSpokenWords(s.ttsText), 0);
    assert.ok(totalWords >= 980 && totalWords <= 1350, `Expected 980..1350 words, got ${totalWords}`);
    for (const sc of SCENES_SPEC) {
      assert.doesNotMatch(sc.ttsText, /ставь(?:те)?\s+лайк|подписывай(?:ся|тесь)/i);
      assert.ok(Array.isArray(sc.cameraKeyframes) && sc.cameraKeyframes.length >= 5, `${sc.id} needs >=5 dynamic camera keyframes`);
      const hasDynamicBeat = (Array.isArray(sc.spotlights) && sc.spotlights.length > 0) || (Array.isArray(sc.viewSwitches) && sc.viewSwitches.length > 0);
      assert.ok(hasDynamicBeat, `${sc.id} needs spotlights or viewSwitches`);
      const subText = formatReadableSubtitleText(sc.ttsText, sc.displayReplacements);
      assert.ok(subText.length > 20, `${sc.id} subtitle empty`);
    }
  });

  it('builds deterministic timeline, SRT, 3D SFX cues, Cinema v4 World-Space HTML with compact subtitles and live clips, and passes lint', () => {
    const fakeSegments = SCENES_SPEC.map((sc) => ({
      id: sc.id,
      engine: 'mock-tts',
      audioPath: `${sc.id}.wav`,
      durationSec: 19.6,
      speechStartMs: 100,
      speechEndMs: 19400,
      words: sc.ttsText.replace(/<[^>]+>/g, '').trim().split(/\s+/).map((w, idx) => ({
        text: w,
        offsetMs: 120 + idx * 380,
        durationMs: 320,
      })),
    }));

    const timeline = buildShowcaseTimeline(fakeSegments);
    assert.ok(timeline.totalDurationSec >= 415 && timeline.totalDurationSec <= 560, `Duration ${timeline.totalDurationSec}`);
    assert.equal(timeline.chapters.length, 8);

    const subs = buildCompactSubtitles(timeline.scenes);
    assert.ok(subs.length >= 120, 'Subtitles must split into compact chunks');
    for (const cue of subs) {
      assert.ok(cue.words.length <= 7, `Subtitle chunk too long: ${cue.text}`);
      assert.ok(cue.startMs < cue.endMs, 'Subtitle bounds valid');
    }

    const srt = formatSubtitlesAsSrt(subs);
    assert.match(srt, /^1\n\d{2}:\d{2}:\d{2},\d{3} --> \d{2}:\d{2}:\d{2},\d{3}\n/);

    const fakeManifest = {
      states: { cockpit_auto_ws: 'states/cockpit_auto_ws.png', map_folders: 'states/map_folders.png' },
      rects: { 'cockpit:btnPanelWorkspace': { x: 240, y: 60, w: 190, h: 24, cx: 335, cy: 72 } },
      codeExcerpts: { 'packages/vite/src/node/config.ts': [{ line: 1, text: "import fs from 'node:fs'" }] },
    };

    const sfx = buildShowcaseSfxCues(timeline, fakeManifest);
    assert.ok(sfx.variety.ok && sfx.cues.length >= 30);
    assert.ok(getAllStudioSfxRelPaths().length >= 30, 'Studio CC0 SFX catalog must contain >= 30 unique WAVs');
    assert.ok(Object.keys(STUDIO_SFX_CATALOG).length >= 12);

    const html = buildShowcaseHtml({ timeline, subtitles: subs, manifest: fakeManifest });
    assert.ok(!html.includes('class="top-bar"') && !html.includes('id="hudClock"'), 'Top bar and timer must be removed');
    assert.ok(html.includes('id="cinemaSubBar"') && html.includes('updateCinemaSubtitle'), 'Compact bottom subtitles must be present');
    assert.ok(html.includes('id="cursorAnchorPin"') && html.includes('getBoundingClientRect()'), 'World-Space zero-drift cursor projection must be used');
    assert.ok(!html.includes('function stageToHud'), 'Legacy 2D stageToHud must be removed');
    assert.ok(!html.includes('cursor-badge') && !html.includes('id="cursorBadge"'), 'Cursor badge text must be removed');
    assert.ok(!html.includes('callout-pill') && !html.includes('id="calloutSvg"'), 'Dotted callout boxes must be removed');
    assert.ok(html.includes('viewColdOpen') && html.includes('viewHeroCockpit') && html.includes('viewAstSlice') && html.includes('viewIsoStack') && html.includes('viewTimeMachine'), 'Cinema v4 views must be present');
    const lint = lintVideoCompositionContent(html, 'docs/demo/showcase-8m-ru.html');
    assert.equal(lint.ok, true, `Lint findings: ${JSON.stringify(lint.findings)}`);
    assert.equal(
      lint.findings.filter((f) => f.rule === 'hud-2d-projection-under-3d-tilt').length,
      0,
      'Must have zero 2D HUD projection warnings under 3D tilt'
    );
    const s08Sub = formatReadableSubtitleText(SCENES_SPEC.find((s) => s.id === 's08').ttsText, SCENES_SPEC.find((s) => s.id === 's08').displayReplacements);
    assert.ok(s08Sub.includes('быстрой модели Hydrogen') && !s08Sub.includes('быстSwarm'), `s08 subtitle corrupted: ${s08Sub}`);
    const s18Sub = formatReadableSubtitleText(SCENES_SPEC.find((s) => s.id === 's18').ttsText, SCENES_SPEC.find((s) => s.id === 's18').displayReplacements);
    assert.ok(s18Sub.includes('3-слойная') && !s18Sub.includes('3слойная'), `s18 subtitle corrupted: ${s18Sub}`);
    const s21Sub = formatReadableSubtitleText(SCENES_SPEC.find((s) => s.id === 's21').ttsText, SCENES_SPEC.find((s) => s.id === 's21').displayReplacements);
    assert.ok(s21Sub.includes('127.0.0.1'), `s21 subtitle should contain 127.0.0.1, got: ${s21Sub}`);
    assert.ok(html.includes("'../../.cache/'") && html.includes("'showcase-8m-frames/'"), 'Interactive HTML player must point to ../../.cache/showcase-8m-frames/');
    assert.ok(!html.includes("'../') + 'showcase-8m-frames/'"), 'Must not point interactive player to missing docs/showcase-8m-frames/');

    // AUD-647: callout zero offsets preserved via ?? instead of ||
    const htmlWithCallouts = buildShowcaseHtml({
      timeline: {
        ...timeline,
        scenes: timeline.scenes.map((s, idx) => (idx === 0 ? { ...s, callouts: [{ offset: { x: 0, y: 0 }, label: 'Zero' }, { offset: {}, label: 'Default' }] } : s)),
      },
      subtitles: subs,
      manifest: fakeManifest,
    });
    assert.match(htmlWithCallouts, /"offset":\{"x":0,"y":0\}/);
    assert.match(htmlWithCallouts, /"offset":\{"x":-200,"y":100\}/);
    const scriptMatch = /<script>([\s\S]*?)<\/script>/.exec(html);
    assert.ok(scriptMatch, 'Generated HTML must include inline script');
    new Function(scriptMatch[1]);
    assert.ok(html.includes(SHOWCASE_META.compositionId));
    assert.ok(fs.existsSync(path.join(ROOT_DIR, 'docs', 'demo', 'showcase-8m-script.md')));
  });

  it('AUD-673: every cursorScript sfx and generated showcase SFX cue uses canonical STUDIO_SFX_CATALOG keys', () => {
    for (const sc of SCENES_SPEC) {
      for (const act of sc.cursorScript || []) {
        if (act.sfx !== undefined) {
          assert.equal(
            Object.hasOwn(STUDIO_SFX_CATALOG, act.sfx),
            true,
            `${sc.id} cursorScript uses non-catalog SFX key "${act.sfx}"`
          );
        }
      }
    }

    const fakeSegments = SCENES_SPEC.map((sc) => ({
      id: sc.id,
      engine: 'mock-tts',
      audioPath: `${sc.id}.wav`,
      durationSec: 18.0,
      speechStartMs: 100,
      speechEndMs: 17800,
      words: [],
    }));
    const timeline = buildShowcaseTimeline(fakeSegments);
    const { cues } = buildShowcaseSfxCues(timeline, { rects: {} });
    assert.ok(cues.length >= 30);
    for (const cue of cues) {
      assert.equal(
        Object.hasOwn(STUDIO_SFX_CATALOG, cue.kind),
        true,
        `Generated SFX cue ${cue.label} has non-catalog kind "${cue.kind}"`
      );
    }
  });

  it('AUD-675: spotlights and cursorScript actions never collide with FULLSCREEN_GRAPHIC_MODES or non-UI cursor modes', () => {
    const FULLSCREEN_GRAPHIC_MODES = new Set([
      'tensor_3d',
      'ast_slice_viz',
      'iso_hw_stack',
      'timemachine_rewind',
      'audience_cards',
      'benefits_matrix',
      'before_after',
      'outro_finale',
    ]);
    const UI_CURSOR_MODES = new Set(['ide_cockpit', 'hero_cockpit', 'project_map', 'hero_ide_storm']);

    const resolveModeAtP = (sc, p) => {
      let mode = sc.stageMode;
      for (const sw of sc.viewSwitches || []) {
        if (p >= sw.atP && sw.stageMode) mode = sw.stageMode;
      }
      return mode;
    };

    for (const sc of SCENES_SPEC) {
      for (const sp of sc.spotlights || []) {
        const samples = [sp.startP, sp.endP];
        for (let p = sp.startP; p <= sp.endP; p = Number((p + 0.005).toFixed(4))) {
          samples.push(p);
        }
        for (const sw of sc.viewSwitches || []) {
          if (sw.atP >= sp.startP && sw.atP <= sp.endP) samples.push(sw.atP);
        }
        for (const p of samples) {
          const mode = resolveModeAtP(sc, p);
          assert.equal(
            FULLSCREEN_GRAPHIC_MODES.has(mode),
            false,
            `${sc.id} spotlight [${sp.startP}..${sp.endP}] collides with fullscreen mode "${mode}" at p=${p}`
          );
        }
      }

      for (const act of sc.cursorScript || []) {
        const samples = [act.startP, act.endP];
        for (let p = act.startP; p <= act.endP; p = Number((p + 0.005).toFixed(4))) {
          samples.push(p);
        }
        for (const sw of sc.viewSwitches || []) {
          if (sw.atP >= act.startP && sw.atP <= act.endP) samples.push(sw.atP);
        }
        for (const p of samples) {
          const mode = resolveModeAtP(sc, p);
          assert.equal(
            UI_CURSOR_MODES.has(mode),
            true,
            `${sc.id} cursorScript [${act.startP}..${act.endP}] hidden in non-UI mode "${mode}" at p=${p}`
          );
        }
      }
    }
  });

  it('AUD-674: enrichSceneSpec viewSwitches preserve prior cursorScript state transitions and never reveal post-click frames early', () => {
    const resolveRenderedState = (sc, p) => {
      let activeMode = sc.stageMode;
      let frameKey = sc.initialFrameKey;
      let lastSwitchAtP = 0;
      for (const sw of sc.viewSwitches || []) {
        if (p >= sw.atP) {
          lastSwitchAtP = sw.atP;
          if (sw.stageMode) activeMode = sw.stageMode;
          if (sw.frameKey) frameKey = sw.frameKey;
        }
      }
      for (const act of sc.cursorScript || []) {
        const nk = act.nextStateKey;
        if (!nk || p < act.endP || act.endP < lastSwitchAtP) continue;
        if (activeMode === 'project_map' && nk.startsWith('map_')) frameKey = nk;
        else if ((activeMode === 'ide_cockpit' || activeMode === 'hero_cockpit') && nk.startsWith('cockpit_')) frameKey = nk;
      }
      return { activeMode, frameKey };
    };

    const byId = (id) => SCENES_SPEC.find((s) => s.id === id);

    // Prior click transitions must NOT be reverted back to initialFrameKey on viewSwitches
    assert.equal(resolveRenderedState(byId('s05'), 0.32).frameKey, 'cockpit_tab_behavior');
    assert.equal(resolveRenderedState(byId('s17'), 0.78).frameKey, 'cockpit_guard_doctor');
    assert.equal(resolveRenderedState(byId('s23'), 0.78).frameKey, 'cockpit_update_toast');

    // Post-click frames must NOT appear before their cursorScript click completes
    assert.equal(resolveRenderedState(byId('s07'), 0.78).frameKey, 'cockpit_composer_ghost');
    assert.equal(resolveRenderedState(byId('s07'), 0.84).frameKey, 'cockpit_composer_grill');

    assert.equal(resolveRenderedState(byId('s11'), 0.68).frameKey, 'map_lens_blast');
    assert.equal(resolveRenderedState(byId('s11'), 0.80).frameKey, 'map_blast_cart');

    assert.equal(resolveRenderedState(byId('s12'), 0.74).frameKey, 'map_lens_hotspots');
    assert.equal(resolveRenderedState(byId('s12'), 0.86).frameKey, 'map_lens_path');

    assert.equal(resolveRenderedState(byId('s15'), 0.76).frameKey, 'cockpit_tab_hardware');
    assert.equal(resolveRenderedState(byId('s15'), 0.90).frameKey, 'cockpit_hw_engines');

    assert.equal(resolveRenderedState(byId('s18'), 0.66).frameKey, 'cockpit_tab_bugs');
    assert.equal(resolveRenderedState(byId('s18'), 0.78).frameKey, 'cockpit_tab_memory');
  });

  it('AUD-832: compose-video-sfx cue kinds map to distinct studio categories and procedural waveforms instead of collapsing to click', () => {
    const expectedCategoryByKind = {
      pop: 'card_in',
      glass_ping: 'data_count',
      chime: 'shimmer',
      success: 'shimmer',
      scan_sweep: 'zoom_out',
      glitch_snap: 'data_drop',
      tension_tick: 'typing',
      hit: 'sub_drop',
      step: 'typing',
    };

    const clickSamples = loadStudioSfxSamples('click', 0, '', 0, 31);
    for (const [kind, expectedCat] of Object.entries(expectedCategoryByKind)) {
      const rel0 = resolveStudioSfxRelPath(kind, 0);
      assert.equal(
        STUDIO_SFX_CATALOG[expectedCat].includes(rel0),
        true,
        `resolveStudioSfxRelPath("${kind}") should map to category "${expectedCat}", got "${rel0}"`
      );
      assert.equal(
        STUDIO_SFX_CATALOG.click.includes(rel0),
        false,
        `resolveStudioSfxRelPath("${kind}") must not collapse to click`
      );

      const procedural = loadStudioSfxSamples(kind, 0, '', 0, 31);
      assert.equal(procedural.source, 'procedural_fallback');
      assert.equal(procedural.relPath, rel0);
      assert.notEqual(
        procedural.left.length,
        clickSamples.left.length,
        `Procedural fallback for "${kind}" must not collapse to click waveform length`
      );
    }

    // 'success' and 'chime' share the shimmer CC0 category but must preserve distinct procedural waveforms
    const chimeProc = loadStudioSfxSamples('chime', 0, '', 0, 31);
    const successProc = loadStudioSfxSamples('success', 0, '', 0, 31);
    assert.notEqual(chimeProc.left.length, successProc.left.length);

    // Prototype keys must not break resolution
    assert.equal(STUDIO_SFX_CATALOG.click.includes(resolveStudioSfxRelPath('toString', 0)), true);
  });

  it('AUD-833: ensureStudioSfxPack validates WAV structure, writes raw/pcm atomically with temp cleanup, and reconverts stale or truncated pcmPath', async () => {
    const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'amr-sfx-aud833-'));
    const allRelPaths = getAllStudioSfxRelPaths();
    const firstRel = allRelPaths[0];
    const firstRaw = path.join(tmpDir, firstRel);
    const firstPcm = path.join(tmpDir, 'pcm48', firstRel);
    const validWavA = synthesizeProceduralWavBuffer('click', { stereo: true, seed: 11, sampleRate: 48000 });
    const validWavB = synthesizeProceduralWavBuffer('pop', { stereo: true, seed: 22, sampleRate: 48000 });
    const truncatedWav = validWavB.subarray(0, 300);
    const emptyHeaderOnlyWav = Buffer.from(validWavB.subarray(0, 44));
    emptyHeaderOnlyWav.writeUInt32LE(36, 4); // RIFF chunkSize for 44-byte empty WAV
    emptyHeaderOnlyWav.writeUInt32LE(0, 40); // data chunkSize = 0
    const unfinalizedWav = Buffer.from(validWavB);
    unfinalizedWav.writeUInt32LE(0xffffffff, 4); // streaming/unfinalized RIFF size

    const toArrayBuffer = (buf) => buf.buffer.slice(buf.byteOffset, buf.byteOffset + buf.byteLength);

    const listTmpFiles = (rootDir) => {
      const found = [];
      if (!fs.existsSync(rootDir)) return found;
      const walk = (dir) => {
        for (const ent of fs.readdirSync(dir, { withFileTypes: true })) {
          const full = path.join(dir, ent.name);
          if (ent.isDirectory()) walk(full);
          else if (ent.name.includes('.tmp')) found.push(full);
        }
      };
      walk(rootDir);
      return found;
    };

    try {
      // 1. Reject HTTP 200 HTML error page (>=256B), truncated WAV (>=256B), 44B empty WAV, and unfinalized WAV
      const htmlErrorBuf = Buffer.from(`<!DOCTYPE html><html><body>${'502 Bad Gateway '.repeat(30)}</body></html>`, 'utf8');
      assert.ok(htmlErrorBuf.length >= 256);
      for (const [label, badPayload] of [
        ['HTML error page', htmlErrorBuf],
        ['truncated >=256B WAV', truncatedWav],
        ['44-byte empty WAV', emptyHeaderOnlyWav],
        ['unfinalized 0xFFFFFFFF RIFF WAV', unfinalizedWav],
      ]) {
        let ffmpegCalls = 0;
        const badRes = await ensureStudioSfxPack(tmpDir, {
          fetchImpl: async () => ({
            ok: true,
            status: 200,
            arrayBuffer: async () => toArrayBuffer(badPayload),
          }),
          execFileSyncImpl: () => {
            ffmpegCalls++;
          },
        });
        assert.equal(badRes.downloaded, 0, `${label} must not count as downloaded`);
        assert.equal(badRes.converted, 0, `${label} must not count as converted`);
        assert.equal(badRes.failures.length, allRelPaths.length, `${label} must fail validation for all entries`);
        assert.equal(ffmpegCalls, 0, `${label} must not invoke ffmpeg`);
        assert.equal(fs.existsSync(firstRaw), false, `${label} must not poison rawPath`);
        assert.equal(fs.existsSync(firstPcm), false, `${label} must not create pcmPath`);
        assert.deepEqual(listTmpFiles(tmpDir), []);
      }

      // 2. Atomic pcm write: failing ffmpeg must NOT corrupt prior valid pcmPath and must clean up temp files
      for (const rel of allRelPaths) {
        const rawP = path.join(tmpDir, rel);
        const pcmP = path.join(tmpDir, 'pcm48', rel);
        fs.mkdirSync(path.dirname(rawP), { recursive: true });
        fs.mkdirSync(path.dirname(pcmP), { recursive: true });
        fs.writeFileSync(rawP, validWavA);
        fs.writeFileSync(pcmP, validWavA);
      }

      const seenOutArgs = [];
      const failFfmpegRes = await ensureStudioSfxPack(tmpDir, {
        forceRefresh: true,
        fetchImpl: async () => ({
          ok: true,
          status: 200,
          arrayBuffer: async () => toArrayBuffer(validWavB),
        }),
        execFileSyncImpl: (_bin, args) => {
          const outArg = args[args.length - 1];
          seenOutArgs.push(outArg);
          // Simulate partial truncated >=256-byte write before ffmpeg aborts
          fs.writeFileSync(outArg, truncatedWav);
          throw new Error('simulated ffmpeg crash');
        },
      });
      assert.equal(failFfmpegRes.downloaded, allRelPaths.length);
      assert.equal(failFfmpegRes.converted, 0);
      assert.equal(failFfmpegRes.failures.length, allRelPaths.length);
      assert.equal(
        seenOutArgs.some((arg) => path.resolve(arg) === path.resolve(firstPcm)),
        false,
        'ffmpeg must write to a unique temp file rather than directly overwriting pcmPath'
      );
      assert.equal(
        Buffer.compare(fs.readFileSync(firstPcm), validWavA),
        0,
        'Prior valid pcmPath must survive a failed ffmpeg reconversion'
      );
      assert.deepEqual(listTmpFiles(tmpDir), [], 'Temporary files must be removed after ffmpeg failure');

      // 3. Cross-run forceRefresh:false retry after failed ffmpeg must reconvert stale pcmPath behind newer rawPath
      let retryConverts = 0;
      let retryFetches = 0;
      const retryAfterFailRes = await ensureStudioSfxPack(tmpDir, {
        forceRefresh: false,
        fetchImpl: async () => {
          retryFetches++;
          return { ok: true, status: 200, arrayBuffer: async () => toArrayBuffer(validWavB) };
        },
        execFileSyncImpl: (_bin, args) => {
          retryConverts++;
          fs.writeFileSync(args[args.length - 1], validWavB);
        },
      });
      assert.equal(retryAfterFailRes.failures.length, 0);
      assert.equal(retryAfterFailRes.downloaded, 0, 'Valid updated rawPath must not be re-downloaded on retry');
      assert.equal(retryFetches, 0);
      assert.equal(retryAfterFailRes.converted, allRelPaths.length, 'All stale pcmPath files must reconvert after prior ffmpeg failure');
      assert.equal(retryConverts, allRelPaths.length);
      assert.equal(Buffer.compare(fs.readFileSync(firstPcm), validWavB), 0);
      assert.deepEqual(listTmpFiles(tmpDir), []);

      // Subsequent forceRefresh:false pass must now be a clean no-op
      const noopRes = await ensureStudioSfxPack(tmpDir, {
        forceRefresh: false,
        fetchImpl: async () => {
          throw new Error('should not fetch when cache is fresh');
        },
        execFileSyncImpl: () => {
          throw new Error('should not convert when cache is fresh');
        },
      });
      assert.equal(noopRes.downloaded, 0);
      assert.equal(noopRes.converted, 0);
      assert.equal(noopRes.failures.length, 0);

      // 4. Same-pass reconversion when poisoned rawPath is refreshed (forceRefresh: false)
      fs.writeFileSync(firstRaw, htmlErrorBuf);
      let reconvertCount = 0;
      const refreshRawRes = await ensureStudioSfxPack(tmpDir, {
        forceRefresh: false,
        fetchImpl: async () => ({
          ok: true,
          status: 200,
          arrayBuffer: async () => toArrayBuffer(validWavA),
        }),
        execFileSyncImpl: (_bin, args) => {
          reconvertCount++;
          fs.writeFileSync(args[args.length - 1], validWavA);
        },
      });
      assert.equal(refreshRawRes.failures.length, 0);
      assert.equal(refreshRawRes.downloaded, 1, 'Only the poisoned rawPath should be re-downloaded');
      assert.equal(refreshRawRes.converted, 1, 'Refreshing rawPath must force pcmPath reconversion in the same pass');
      assert.equal(reconvertCount, 1);
      assert.equal(Buffer.compare(fs.readFileSync(firstRaw), validWavA), 0);
      assert.equal(Buffer.compare(fs.readFileSync(firstPcm), validWavA), 0);
      assert.deepEqual(listTmpFiles(tmpDir), []);

      // 5. Pre-existing truncated >=256B pcmPath and 44B empty WAV are rejected by loadStudioSfxSamples and repaired by ensureStudioSfxPack
      fs.writeFileSync(firstPcm, truncatedWav);
      const fromTruncated = loadStudioSfxSamples('click', 0, tmpDir, 0, 31);
      assert.equal(
        fromTruncated.source,
        'procedural_fallback',
        'loadStudioSfxSamples must reject truncated >=256B pcmPath instead of loading studio_cc0'
      );

      let repairTruncatedCalls = 0;
      const repairTruncatedRes = await ensureStudioSfxPack(tmpDir, {
        forceRefresh: false,
        fetchImpl: async () => {
          throw new Error('rawPath is still valid and should not re-download');
        },
        execFileSyncImpl: (_bin, args) => {
          repairTruncatedCalls++;
          fs.writeFileSync(args[args.length - 1], validWavB);
        },
      });
      assert.equal(repairTruncatedRes.failures.length, 0);
      assert.equal(repairTruncatedRes.downloaded, 0);
      assert.equal(repairTruncatedRes.converted, 1, 'Pre-existing truncated >=256B pcmPath must be reconverted');
      assert.equal(repairTruncatedCalls, 1);

      fs.writeFileSync(firstRaw, emptyHeaderOnlyWav);
      fs.writeFileSync(firstPcm, emptyHeaderOnlyWav);
      const fromEmptyHeader = loadStudioSfxSamples('click', 0, tmpDir, 0, 31);
      assert.equal(
        fromEmptyHeader.source,
        'procedural_fallback',
        'loadStudioSfxSamples must reject 44-byte empty header-only pcmPath'
      );

      const repairEmptyRes = await ensureStudioSfxPack(tmpDir, {
        forceRefresh: false,
        fetchImpl: async () => ({
          ok: true,
          status: 200,
          arrayBuffer: async () => toArrayBuffer(validWavB),
        }),
        execFileSyncImpl: (_bin, args) => {
          fs.writeFileSync(args[args.length - 1], validWavB);
        },
      });
      assert.equal(repairEmptyRes.failures.length, 0);
      assert.equal(repairEmptyRes.downloaded, 1, '44-byte header-only rawPath must be re-downloaded');
      assert.equal(repairEmptyRes.converted, 1, '44-byte header-only pcmPath must be reconverted');

      const fromValidCache = loadStudioSfxSamples('click', 0, tmpDir, 0, 31);
      assert.equal(fromValidCache.source, 'studio_cc0', 'Repaired valid pcmPath must load as studio_cc0');
      assert.deepEqual(listTmpFiles(tmpDir), []);
    } finally {
      fs.rmSync(tmpDir, { recursive: true, force: true });
    }
  });
});
