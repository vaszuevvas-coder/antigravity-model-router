import { describe, it } from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';

import {
  scanTextForFingerprints,
  scanTextForSecrets,
} from '../skills/github-publish-guard/scripts/audit-github-publish.mjs';
import {
  gradeOutputsAgainstAssertions,
} from '../skills/skill-architect/scripts/eval-skill-benchmark.mjs';
import {
  buildExtraArchetypeMarkup,
} from '../skills/programmatic-video-studio/scripts/lib/scene-archetypes.mjs';
import {
  generateMotionScaffoldHtml,
} from '../skills/programmatic-video-studio/scripts/motion-rig-kit.mjs';
import {
  compileStoryboardToTargets,
  createSampleStoryboard,
} from '../skills/programmatic-video-studio/scripts/director-storyboard.mjs';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, '..');

describe('Wave 1 Skills & Scripts Security Regressions (HIGH-10..HIGH-13)', () => {
  describe('HIGH-10: github-publish-guard regex masking & Unix path leak detection', () => {
    it('detects Unix home path leaks in non-JS files (.env, .yaml, .md, .sh, .py)', () => {
      const cases = [
        ['config/.env.example', 'DATA_DIR=/Users/jdoe_prod/app/data'],
        ['deploy/values.yaml', 'mountPath: /home/jdoe_prod/work'],
        ['docs/setup.md', 'Run from /Users/jdoe_prod/project/bin'],
        ['scripts/run.sh', 'export ROOT=/home/jdoe_prod/repo'],
        ['tools/check.py', 'BASE = /Users/jdoe_prod/cache'],
      ];
      for (const [relPath, content] of cases) {
        const findings = scanTextForFingerprints(content, relPath, {
          currentUsername: 'otheruser',
          currentHostname: 'localhost',
        });
        assert.ok(
          findings.some((f) => f.ruleId === 'abs_home_path'),
          `Expected abs_home_path finding for ${relPath}: ${content}`,
        );
      }
    });

    it('detects secrets enclosed by slashes in non-JS files (.env, .yaml, .sh, .py)', () => {
      const ghToken = `ghp_${'A1b2C3d4E5f6G7h8I9j0K1l2M3n4O5'}`;
      const cases = [
        ['config/.env.example', `URL=/prefix/${ghToken}/suffix`],
        ['deploy/app.yaml', `endpoint: /api/${ghToken}/v1`],
        ['scripts/deploy.sh', `curl https://example.com/${ghToken}/hook`],
        ['tools/client.py', `path = /v1/${ghToken}/status`],
      ];
      for (const [relPath, content] of cases) {
        const findings = scanTextForSecrets(content, relPath);
        assert.ok(
          findings.some((f) => f.ruleId === 'secret_gh_pat'),
          `Expected secret_gh_pat finding for ${relPath}`,
        );
      }
    });

    it('does NOT mask Unix filesystem paths (/Users, /home, /var, /etc, /opt, /private, /root) in JS/TS files', () => {
      const jsCases = [
        ['src/config.mjs', 'const p = /Users/jdoe_prod/project/app;'],
        ['src/config.ts', 'const p = /Users/vasili_dev/project/app;'],
        ['src/paths.js', 'const h = /home/ivan_ops/data;'],
      ];
      for (const [relPath, content] of jsCases) {
        const findings = scanTextForFingerprints(content, relPath, {
          currentUsername: 'otheruser',
          currentHostname: 'localhost',
        });
        assert.ok(
          findings.some((f) => f.ruleId === 'abs_home_path'),
          `Expected abs_home_path finding in JS/TS for ${relPath}: ${content}`,
        );
      }

      const ghToken = `ghp_${'Z9y8X7w6V5u4T3s2R1q0P9o8N7m6L5'}`;
      for (const prefix of ['Users', 'home', 'private', 'var', 'etc', 'opt', 'root']) {
        const findings = scanTextForSecrets(`const p = /${prefix}/${ghToken}/file;`, 'src/app.mjs');
        assert.ok(
          findings.some((f) => f.ruleId === 'secret_gh_pat'),
          `Expected secret_gh_pat finding for /${prefix}/... in JS`,
        );
      }
    });

    it('still masks legitimate JS regex literals containing detection patterns', () => {
      const jsRegexLine = 'const HOME_RE = /\\/Users\\/jdoe_prod\\/secret/i;';
      const findings = scanTextForFingerprints(jsRegexLine, 'src/detector.mjs', {
        currentUsername: 'otheruser',
        currentHostname: 'localhost',
      });
      assert.equal(findings.length, 0, `Legitimate JS regex literal should remain masked: ${JSON.stringify(findings)}`);
    });
  });

  describe('HIGH-11: eval-skill-benchmark ReDoS detection for ? quantifiers and nested alternations', () => {
    it('rejects nested alternation ((a|aa))+$ and optional-quantifier (a?a)+$ patterns', () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wave1-redos-'));
      try {
        fs.writeFileSync(path.join(tmpDir, 'out.txt'), 'foo\naaaa\nbar\n', 'utf8');
        const unsafePatterns = [
          '((a|aa))+$',
          '(a?a)+$',
          '((a|b))+',
          '(a?)+',
          '((a?))+$',
          'a?+',
          'a?*',
        ];
        const graded = gradeOutputsAgainstAssertions(
          tmpDir,
          unsafePatterns.map((p) => `regex:${p}`),
        );
        assert.equal(graded.assertion_results.length, unsafePatterns.length);
        for (let i = 0; i < unsafePatterns.length; i++) {
          const r = graded.assertion_results[i];
          assert.equal(r.passed, false, `Pattern ${unsafePatterns[i]} must fail`);
          assert.match(
            r.evidence,
            /Rejected potentially unsafe ReDoS/i,
            `Pattern ${unsafePatterns[i]} must be rejected as ReDoS, got: ${r.evidence}`,
          );
        }
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });

    it('allows safe non-nested patterns like ^(foo|bar)$, a?b+, and group modifiers (?:foo|bar)', () => {
      const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wave1-redos-safe-'));
      try {
        fs.writeFileSync(path.join(tmpDir, 'out.txt'), 'foo\nabb\nbar\n', 'utf8');
        const safePatterns = [
          '^(foo|bar)$',
          'a?b+',
          '(?:foo|bar)',
          '(?=foo)foo',
          '(?:a)+',
        ];
        const graded = gradeOutputsAgainstAssertions(
          tmpDir,
          safePatterns.map((p) => `regex:${p}`),
        );
        assert.equal(graded.assertion_results.length, safePatterns.length);
        for (let i = 0; i < safePatterns.length; i++) {
          const r = graded.assertion_results[i];
          assert.equal(r.passed, true, `Safe pattern ${safePatterns[i]} should pass, got: ${r.evidence}`);
        }
      } finally {
        fs.rmSync(tmpDir, { recursive: true, force: true });
      }
    });
  });

  describe('HIGH-12: programmatic-video-studio XSS & double-escaping fixes', () => {
    it('escapes brollSrc in hybrid-broll-overlay to prevent attribute breakout XSS', () => {
      const xssPayload = 'clip.mp4" onerror="alert(1)" data-x="';
      const markup = buildExtraArchetypeMarkup('hybrid-broll-overlay', {
        title: 'Demo',
        brollSrc: xssPayload,
      });
      assert.ok(!markup.includes('onerror="alert(1)"'), 'Raw XSS attribute must not appear in markup');
      assert.ok(
        markup.includes('src="clip.mp4&quot; onerror=&quot;alert(1)&quot; data-x=&quot;"'),
        'brollSrc must be HTML-escaped in src attribute',
      );

      const { html: scaffoldHtml } = generateMotionScaffoldHtml({
        archetype: 'hybrid-broll-overlay',
        title: 'Demo',
        brollSrc: xssPayload,
      });
      assert.ok(!scaffoldHtml.includes('onerror="alert(1)"'), 'Scaffold HTML must escape brollSrc');
    });

    it('does not double-escape title in bento-grid CTA fallback when title contains & or "', () => {
      const { html } = generateMotionScaffoldHtml({
        archetype: 'bento-grid',
        title: 'Fast & "Smart" Router',
        metrics: [{ label: 'Latency', value: '12ms' }],
        ctaLabel: '',
        showCursor: true,
      });
      assert.ok(html.includes('<span>Fast &amp; &quot;Smart&quot; Router</span>'), 'Title fallback CTA should be escaped once');
      assert.ok(!html.includes('&amp;amp;'), 'Title fallback CTA must not be double-escaped (&amp;amp;)');
      assert.ok(!html.includes('&amp;quot;'), 'Title fallback CTA must not be double-escaped (&amp;quot;)');

      const { html: htmlNoMetrics } = generateMotionScaffoldHtml({
        archetype: 'bento-grid',
        title: 'A & B',
        ctaLabel: '',
        showCursor: true,
      });
      assert.ok(htmlNoMetrics.includes('<span>A &amp; B</span>'));
      assert.ok(!htmlNoMetrics.includes('&amp;amp;'));
    });

    it('does not double-escape broll.src in director-storyboard for hybrid-broll-overlay and live-ui-capture', () => {
      const sb = createSampleStoryboard('product-demo');
      const customBeats = [
        {
          id: 'beat-1',
          archetype: 'hybrid-broll-overlay',
          title: 'Hero & "Clip"',
          visualMetaphor: 'cinematic broll',
          durationSec: 3,
          broll: { src: 'https://cdn.example.com/clip.mp4?a=1&b=2"x' },
        },
        {
          id: 'beat-2',
          archetype: 'live-ui-capture',
          title: 'Capture',
          visualMetaphor: 'live ui walkthrough',
          durationSec: 3,
          broll: { src: 'https://cdn.example.com/ui.mp4?k=1&v=2' },
        },
      ];
      sb.scenes = customBeats;
      sb.beats = customBeats;
      const compiled = compileStoryboardToTargets(sb, { formats: ['16:9'], strict: false });
      assert.equal(compiled.ok, true, `Expected compileStoryboardToTargets ok, validation: ${JSON.stringify(compiled.validation)}`);
      const html = compiled.targets['16:9'].html;
      assert.ok(
        html.includes('src="https://cdn.example.com/clip.mp4?a=1&amp;b=2&quot;x"'),
        'hybrid-broll-overlay broll.src should be single-escaped',
      );
      assert.ok(
        html.includes('src="https://cdn.example.com/ui.mp4?k=1&amp;v=2"'),
        'live-ui-capture broll.src should be single-escaped',
      );
      assert.ok(!html.includes('&amp;amp;'), 'Compiled storyboard HTML must not contain double-escaped &amp;amp;');
    });
  });

  describe('HIGH-13: install-higgs-v3-studio.ps1 Resolve-SafeAssetPath path traversal guard', () => {
    it('defines Resolve-SafeAssetPath and uses it for both engine and model package_files', () => {
      const ps1Path = path.join(REPO_ROOT, 'scripts', 'install-higgs-v3-studio.ps1');
      const src = fs.readFileSync(ps1Path, 'utf8');
      assert.match(src, /function\s+Resolve-SafeAssetPath\b/);
      assert.match(src, /Resolve-SafeAssetPath\s+-BaseDir\s+\$EngineDir\s+-RelName\s+\$f\.filename/);
      assert.match(src, /Resolve-SafeAssetPath\s+-BaseDir\s+\$TargetModelDir\s+-RelName\s+\$f\.filename/);
    });

    it('accepts valid relative asset paths and rejects traversal, rooted, ADS, UNC, and empty names', { skip: process.platform !== 'win32' }, () => {
      const ps1Path = path.join(REPO_ROOT, 'scripts', 'install-higgs-v3-studio.ps1');
      const src = fs.readFileSync(ps1Path, 'utf8');
      const fnMatch = src.match(/function Resolve-SafeAssetPath\s*\{[\s\S]*?\n\}/);
      assert.ok(fnMatch, 'Could not extract Resolve-SafeAssetPath function from ps1');

      const baseDir = path.join(os.tmpdir(), 'higgs-safe-base');
      const psHarness = `
$ErrorActionPreference = 'Stop'
${fnMatch[0]}
$base = ${JSON.stringify(baseDir)}
$valid = @(
  (Resolve-SafeAssetPath -BaseDir $base -RelName 'cudart64_13.dll'),
  (Resolve-SafeAssetPath -BaseDir $base -RelName 'sub\\weights.gguf'),
  (Resolve-SafeAssetPath -BaseDir $base -RelName 'sub/nested/model.bin')
)
$badInputs = @(
  '',
  '   ',
  '..\\evil.dll',
  'sub\\..\\..\\evil.dll',
  '..',
  'C:\\Windows\\System32\\evil.dll',
  '\\rooted\\evil.dll',
  '/etc/passwd',
  '\\\\evil-host\\share\\evil.dll',
  '//evil-host/share/evil.dll',
  'model.gguf:ads_stream'
)
$rejected = @()
foreach ($b in $badInputs) {
  try {
    $null = Resolve-SafeAssetPath -BaseDir $base -RelName $b
    throw "UNEXPECTED_ACCEPT:$b"
  } catch {
    if ($_.Exception.Message -like 'UNEXPECTED_ACCEPT:*') { throw }
    $rejected += $b
  }
}
[PSCustomObject]@{ valid = $valid; rejectedCount = $rejected.Count; expectedCount = $badInputs.Count } | ConvertTo-Json -Compress
`;
      const out = execFileSync(
        'powershell',
        ['-NoProfile', '-NonInteractive', '-Command', psHarness],
        { encoding: 'utf8', timeout: 15000 },
      ).trim();
      const parsed = JSON.parse(out);
      assert.equal(parsed.rejectedCount, parsed.expectedCount);
      assert.equal(parsed.valid.length, 3);
      for (const resolved of parsed.valid) {
        assert.ok(
          resolved.toLowerCase().startsWith(baseDir.toLowerCase() + path.sep),
          `Expected resolved path "${resolved}" to be inside "${baseDir}"`,
        );
      }
    });
  });
});
