import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { lintVideoCompositionContent } from '../skills/programmatic-video-studio/scripts/lint-video-composition.mjs';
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
import { getAllStudioSfxRelPaths, STUDIO_SFX_CATALOG } from '../scripts/lib/studio-sfx-library.mjs';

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
});
