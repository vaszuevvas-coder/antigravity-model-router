/**
 * @file context-footer-hint.test.mjs
 * @description Unit tests for lightweight text-only context footer hint injected when fill >= 50%.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import { buildContextFillFooterHint } from '../core/hooks/hook-pure-helpers.mjs';

test('buildContextFillFooterHint stays silent below 50% threshold', () => {
  assert.equal(buildContextFillFooterHint({ fillPercent: 0, tokensInEpoch: 0, thresholdTokens: 180000 }), '');
  assert.equal(buildContextFillFooterHint({ fillPercent: 49, tokensInEpoch: 88000, thresholdTokens: 180000 }), '');
});

test('buildContextFillFooterHint renders compact RU line with bar and KV warmth from 50%', () => {
  const hint = buildContextFillFooterHint({
    fillPercent: 56,
    tokensInEpoch: 100800,
    thresholdTokens: 180000,
    kvStatus: 'warm',
    kvRemainingSec: 215,
    lang: 'ru',
  });
  assert.match(hint, /\[Context Footer >=50%\]/);
  assert.match(hint, /> Контекст: 101K\/180K \(56%\)/);
  assert.match(hint, /▰▰▰▰▰▰▱▱▱▱/);
  assert.match(hint, /KV тёплый \(215с\)/);
});

test('buildContextFillFooterHint renders EN line and omits countdown when KV is cold', () => {
  const hint = buildContextFillFooterHint({
    fillPercent: 82,
    tokensInEpoch: 147600,
    thresholdTokens: 180000,
    kvStatus: 'cold',
    kvRemainingSec: 0,
    lang: 'en',
  });
  assert.match(hint, /> Context: 148K\/180K \(82%\)/);
  assert.match(hint, /KV cold$/);
  assert.doesNotMatch(hint, /\(0s\)/);
});
