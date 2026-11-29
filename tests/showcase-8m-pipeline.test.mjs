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

  it('builds deterministic timeline, SRT, 3D SFX cues, clean frameless dynamic HTML without top-bar or subtitles, and passes lint', () => {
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
    assert.ok(!html.includes('class="subtitle-band"') && !html.includes('id="subPill"'), 'On-screen subtitles must be removed');
    assert.ok(!html.includes('cursor-badge') && !html.includes('id="cursorBadge"'), 'Cursor badge text must be removed');
    assert.ok(!html.includes('callout-pill') && !html.includes('id="calloutSvg"'), 'Dotted callout boxes must be removed');
    assert.ok(html.includes('viewColdOpen') && html.includes('viewHeroCockpit'), 'Cinema v3 views must be present');
    const lint = lintVideoCompositionContent(html, 'docs/demo/showcase-8m-ru.html');
    assert.equal(lint.ok, true, `Lint findings: ${JSON.stringify(lint.findings)}`);
    const scriptMatch = /<script>([\s\S]*?)<\/script>/.exec(html);
    assert.ok(scriptMatch, 'Generated HTML must include inline script');
    new Function(scriptMatch[1]);
    assert.ok(html.includes(SHOWCASE_META.compositionId));
    assert.ok(fs.existsSync(path.join(ROOT_DIR, 'docs', 'demo', 'showcase-8m-script.md')));
  });
});
