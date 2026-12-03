import test from 'node:test';
import { registerSuiteLifecycle } from './helpers/router-test-env.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import {
  FORMAT_ARCHETYPES,
  compileStoryboardToTargets,
  createSampleStoryboard,
  estimateStoryboardCostAndVram,
  validateStoryboard,
} from '../skills/programmatic-video-studio/scripts/director-storyboard.mjs';
import { FORMATS } from '../skills/programmatic-video-studio/scripts/motion-rig-kit.mjs';
import { lintVideoCompositionContent } from '../skills/programmatic-video-studio/scripts/lint-video-composition.mjs';
import { auditSfxCueVariety, extractTimelineAudioCues } from '../skills/programmatic-video-studio/scripts/compose-video-sfx.mjs';

registerSuiteLifecycle(test);

test('createSampleStoryboard covers all 4 format archetypes and passes validation', () => {
  for (const fmtArch of FORMAT_ARCHETYPES) {
    const sb = createSampleStoryboard(fmtArch);
    const val = validateStoryboard(sb);
    assert.equal(val.ok, true, `Expected valid sample for ${fmtArch}: ${JSON.stringify(val.errors)}`);
    assert.equal(val.warnings.length, 0, `Expected 0 warnings for ${fmtArch}, got ${JSON.stringify(val.warnings)}`);
    assert.ok(val.metrics.estimatedAtempo <= 1.02, `Expected atempo <= 1.02 for ${fmtArch}`);
  }
});

test('validateStoryboard catches missing visualMetaphor, vo atempo > 1.02, and long static beat', () => {
  const bad = {
    meta: { id: 'bad-board', formatArchetype: 'viral-shorts' },
    voiceover: {
      targetWps: 2.2,
      script: 'Это слишком длинный текст для короткого видео который точно не поместится в две секунды без ускорения речи',
    },
    beats: [
      { id: 'b1', archetype: 'ui-spotlight', durationSec: 3.6, title: 'Too long' },
    ],
  };
  const val = validateStoryboard(bad);
  assert.equal(val.ok, true);
  assert.ok(val.warnings.some((w) => w.code === 'missing-visual-metaphor'));
  assert.ok(val.warnings.some((w) => w.code === 'retention-beat-too-long'));
  assert.ok(val.warnings.some((w) => w.code === 'vo-atempo-exceeded'));
});

test('estimateStoryboardCostAndVram separates Tier 1 $0 from Tier 2 cloud USD and ComfyUI 16GB VRAM rules', () => {
  const sb = createSampleStoryboard('cinema-promo');
  const tier1Only = estimateStoryboardCostAndVram(sb);
  assert.equal(tier1Only.estimatedCloudUsd, 0);
  assert.equal(tier1Only.tier2BeatCount, 0);
  assert.equal(tier1Only.ollamaPreemptionRequired, false);

  sb.beats[0].tier = 'tier2';
  sb.beats[0].broll = { provider: 'veo-3.1-fast', durationSec: 4 };
  sb.beats[1].tier = 'tier2';
  sb.beats[1].broll = { provider: 'comfyui-ltx', durationSec: 2 }; // 60 frames != (N*8)+1

  const hybrid = estimateStoryboardCostAndVram(sb);
  assert.equal(hybrid.tier2BeatCount, 2);
  assert.equal(hybrid.estimatedCloudUsd, 0.6);
  assert.equal(hybrid.peakLocalVramGb, 16);
  assert.equal(hybrid.ollamaPreemptionRequired, true);
  assert.ok(hybrid.warnings.some((w) => w.code === 'comfyui-ltx-frame-modulus'));
  assert.ok(hybrid.warnings.some((w) => w.code === 'ollama-vram-preemption-required'));
});

test('compileStoryboardToTargets produces lint-clean 16:9 and 9:16 targets with J/L-cut SFX variety', () => {
  for (const fmtArch of FORMAT_ARCHETYPES) {
    const sb = createSampleStoryboard(fmtArch);
    const res = compileStoryboardToTargets(sb, { formats: ['16:9', '9:16'] });
    assert.equal(res.ok, true);
    assert.ok(res.targets['16:9']);
    assert.ok(res.targets['9:16']);

    for (const fmtKey of ['16:9', '9:16']) {
      const target = res.targets[fmtKey];
      assert.equal(target.width, FORMATS[fmtKey].width);
      assert.equal(target.height, FORMATS[fmtKey].height);
      assert.match(target.html, /window\.__timelines/);
      assert.match(target.html, /window\.__seekAsync\s*=/);
      assert.match(target.html, /getBoundingClientRect\s*\(\)/);

      const lint = lintVideoCompositionContent(target.html, `${fmtArch}-${fmtKey}.html`);
      assert.equal(lint.ok, true, `Lint failed for ${fmtArch}/${fmtKey}: ${JSON.stringify(lint.findings)}`);
      assert.equal(lint.findings.length, 0, `Expected 0 findings for ${fmtArch}/${fmtKey}, got ${JSON.stringify(lint.findings)}`);

      const extracted = extractTimelineAudioCues(target.html, `${fmtArch}.html`);
      assert.ok(extracted.cues.length >= 3);
    }

    const sfxAudit = auditSfxCueVariety(res.sfxCues);
    assert.equal(sfxAudit.ok, true, `SFX audit failed for ${fmtArch}: ${JSON.stringify(sfxAudit)}`);
  }
});

test('director-storyboard CLI compiles dual HTML targets, cues.json, and cost estimate cleanly', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'director-sb-'));
  try {
    const scriptPath = path.resolve('skills/programmatic-video-studio/scripts/director-storyboard.mjs');
    const stdout = execFileSync(
      process.execPath,
      [scriptPath, '--sample', 'viral-shorts', '--out-dir', tmpDir, '--estimate-cost', '--json'],
      { encoding: 'utf8', windowsHide: true }
    );
    const parsed = JSON.parse(stdout);
    assert.equal(parsed.ok, true);
    assert.deepEqual(parsed.formats, ['16:9', '9:16']);
    assert.equal(parsed.costEstimate.estimatedCloudUsd, 0);
    assert.equal(fs.existsSync(path.join(tmpDir, '16-9.html')), true);
    assert.equal(fs.existsSync(path.join(tmpDir, '9-16.html')), true);
    assert.equal(fs.existsSync(path.join(tmpDir, 'cues.json')), true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('compileStoryboardToTargets disables pointer on non-UI beats unless beat.cursor is explicitly true', () => {
  const sb = {
    meta: { id: 'cursor-discipline', title: 'Cursor Discipline', formatArchetype: 'youtube-essay', fps: 30 },
    beats: [
      { id: 'map-beat', archetype: 'editorial-doc-map', durationSec: 3.0, title: 'Map', visualMetaphor: 'Route' },
      { id: 'gl-beat', archetype: 'webgl-shader-stage', durationSec: 3.0, title: 'GL', visualMetaphor: 'Aurora' },
      { id: 'ui-beat', archetype: 'ui-spotlight', durationSec: 3.0, title: 'UI', visualMetaphor: 'Click' },
      { id: 'forced-beat', archetype: 'apple-bento-morph', durationSec: 3.0, title: 'Bento', visualMetaphor: 'Cards', cursor: true },
    ],
  };
  const res = compileStoryboardToTargets(sb, { formats: ['16:9'] });
  assert.equal(res.ok, true);
  const html = res.targets['16:9'].html;
  assert.match(html, /"id":"map-beat"[^}]*"showCursor":false/);
  assert.match(html, /"id":"gl-beat"[^}]*"showCursor":false/);
  assert.match(html, /"id":"ui-beat"[^}]*"showCursor":true/);
  assert.match(html, /"id":"forced-beat"[^}]*"showCursor":true/);
  assert.match(html, /querySelector\('\[data-role="cta-btn"\]'\)/);
});

test('compileStoryboardToTargets renders custom chartData, popups, and annotations safely with 0 lint findings', () => {
  const sb = {
    meta: { id: 'data-viz-popups', title: 'Data & Callouts', formatArchetype: 'youtube-essay', fps: 30 },
    beats: [
      {
        id: 'chart-beat',
        archetype: 'data-chart-morph',
        durationSec: 3.0,
        title: 'Growth Trajectory',
        visualMetaphor: 'Quarterly bars + trendline',
        chartData: [
          { label: 'Q1 <raw>', value: 30, display: '30%' },
          { label: 'Q2', value: 65, display: '65%' },
          { label: 'Q3', value: 98, display: '98%', highlight: true },
        ],
      },
      {
        id: 'popup-beat',
        archetype: 'ui-popup-stack',
        durationSec: 3.0,
        title: 'Notification Flow',
        visualMetaphor: 'Animated Beam Stack',
        popups: [
          { badge: 'Step', title: 'Hook <script>', meta: 'Safe escaped metadata' },
          { badge: 'Done', title: 'Export Ready', meta: '16:9 & 9:16 verified', accent: true },
        ],
      },
      {
        id: 'callout-beat',
        archetype: 'editorial-callout-board',
        durationSec: 3.0,
        title: 'Editorial Takeaway',
        visualMetaphor: 'Rough SVG markers',
        annotations: {
          lead: 'Zero flicker',
          highlight: '60 fps lock',
          metricLabel: 'Drift',
          metricValue: '0.00 px',
          takeaway: 'Fixed geometry beats random seeds',
        },
      },
    ],
  };

  const res = compileStoryboardToTargets(sb, { formats: ['16:9', '9:16'] });
  assert.equal(res.ok, true);
  for (const fmtKey of ['16:9', '9:16']) {
    const html = res.targets[fmtKey].html;
    assert.match(html, /Q1 &lt;raw&gt;/);
    assert.match(html, /Hook &lt;script&gt;/);
    assert.match(html, /60 fps lock/);
    assert.doesNotMatch(html, /<script>Safe escaped/);
    const lint = lintVideoCompositionContent(html, `viz-${fmtKey}.html`);
    assert.equal(lint.findings.length, 0, `Expected 0 lint findings for ${fmtKey}: ${JSON.stringify(lint.findings)}`);
  }
  const sfxAudit = auditSfxCueVariety(res.sfxCues);
  assert.equal(sfxAudit.ok, true, `SFX audit failed: ${JSON.stringify(sfxAudit)}`);
});

