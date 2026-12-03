import test from 'node:test';
import { registerSuiteLifecycle } from './helpers/router-test-env.mjs';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { gradeOutputsAgainstAssertions } from '../skills/skill-architect/scripts/eval-skill-benchmark.mjs';

registerSuiteLifecycle(test);

test('AUD-480: isUnsafeRedosPattern rejects variable {0,1}/{1,2}/{2,3} nested quantifiers while allowing safe patterns', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wave09-redos-'));
  try {
    // 28 chars stays fast if unguarded (~30ms) while still proving rejection via evidence check;
    // when fixed, returns instantaneously in <5ms regardless of input length.
    fs.writeFileSync(path.join(tmpDir, 'out.txt'), `${'a'.repeat(28)}!\nv12.34\nabb\nabcd\n`, 'utf8');

    const unsafePatterns = [
      '(a{1,2})+$',
      '(a{0,1}a)+$',
      '([a-z]{1,2})+$',
      '(a{1,2}){1,30}$',
      '((a{2,3}))+$',
    ];

    const t0 = performance.now();
    const unsafeGraded = gradeOutputsAgainstAssertions(
      tmpDir,
      unsafePatterns.map((p) => `regex:${p}`),
    );
    const elapsedMs = performance.now() - t0;

    assert.ok(elapsedMs < 250, `ReDoS guard should reject immediately, took ${elapsedMs.toFixed(1)}ms`);
    assert.equal(unsafeGraded.assertion_results.length, unsafePatterns.length);
    for (let i = 0; i < unsafePatterns.length; i++) {
      const r = unsafeGraded.assertion_results[i];
      assert.equal(r.passed, false, `Pattern ${unsafePatterns[i]} must fail`);
      assert.match(
        r.evidence,
        /Rejected potentially unsafe ReDoS/i,
        `Pattern ${unsafePatterns[i]} must be rejected as ReDoS, got: ${r.evidence}`,
      );
    }

    // Safe patterns: non-nested {0,1}/{1,2} and exact-width {2}/{2,2} inside quantified groups
    const safePatterns = [
      '^v\\d{1,2}\\.\\d{1,2}$',
      '^a{0,1}b{1,2}$',
      '^([a-z]{2})+$',
      '^(a{2,2})+$',
    ];
    fs.writeFileSync(path.join(tmpDir, 'safe.txt'), 'v12.34\nabb\nabcd\naaaa\n', 'utf8');
    const safeGraded = gradeOutputsAgainstAssertions(
      tmpDir,
      safePatterns.map((p) => `regex:${p}`),
    );
    assert.equal(safeGraded.assertion_results.length, safePatterns.length);
    for (let i = 0; i < safePatterns.length; i++) {
      const r = safeGraded.assertion_results[i];
      assert.equal(r.passed, true, `Safe pattern ${safePatterns[i]} should pass, got: ${r.evidence}`);
    }
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
