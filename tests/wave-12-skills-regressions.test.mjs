import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { registerSuiteLifecycle } from './helpers/router-test-env.mjs';
import { gradeOutputsAgainstAssertions } from '../skills/skill-architect/scripts/eval-skill-benchmark.mjs';

registerSuiteLifecycle(test);

test('AUD-482: unreadable output files are preserved with readError and fail safe on not_contains and valid_json', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'wave12-aud482-'));
  try {
    const okTxt = path.join(tmpDir, 'ok.txt');
    const validJson = path.join(tmpDir, 'valid.json');
    const lockedJson = path.join(tmpDir, 'locked.json');
    fs.writeFileSync(okTxt, 'clean output\n', 'utf8');
    fs.writeFileSync(validJson, '{"ok":true}\n', 'utf8');
    fs.writeFileSync(lockedJson, '{"ok":true}\n', 'utf8');

    const readFileFn = (filePath, encoding) => {
      if (path.resolve(filePath) === path.resolve(lockedJson)) {
        const err = new Error('EBUSY: resource busy or locked');
        err.code = 'EBUSY';
        throw err;
      }
      return fs.readFileSync(filePath, encoding);
    };

    const graded = gradeOutputsAgainstAssertions(
      tmpDir,
      [
        'file_exists:locked.json',
        'not_contains:TODO',
        'valid_json:*',
        'valid_json:locked.json',
        'Output must be valid json',
      ],
      { readFileFn },
    );

    assert.equal(graded.assertion_results[0].passed, true, 'file_exists must still detect unreadable file');
    assert.match(graded.assertion_results[0].evidence, /Found locked\.json/);

    assert.equal(graded.assertion_results[1].passed, false, 'not_contains must fail safe on unreadable file');
    assert.match(graded.assertion_results[1].evidence, /locked\.json.*EBUSY|EBUSY/i);

    assert.equal(graded.assertion_results[2].passed, false, 'valid_json:* must fail safe on unreadable .json file');
    assert.match(graded.assertion_results[2].evidence, /locked\.json.*EBUSY|EBUSY/i);

    assert.equal(graded.assertion_results[3].passed, false, 'valid_json:<name> must fail safe on unreadable .json file');
    assert.match(graded.assertion_results[3].evidence, /locked\.json.*EBUSY|EBUSY/i);

    assert.equal(graded.assertion_results[4].passed, false, 'natural-language valid json must fail safe on unreadable .json file');
    assert.match(graded.assertion_results[4].evidence, /locked\.json.*EBUSY|EBUSY/i);

    // In-memory array representation with readError also fails safe
    const memGraded = gradeOutputsAgainstAssertions(
      [
        { name: 'ok.json', text: '{"ok":true}', size: 11 },
        { name: 'locked.json', text: '', size: 12, readError: 'EACCES' },
      ],
      ['file_exists:locked.json', 'not_contains:TODO', 'valid_json:*'],
    );
    assert.equal(memGraded.assertion_results[0].passed, true);
    assert.equal(memGraded.assertion_results[1].passed, false);
    assert.match(memGraded.assertion_results[1].evidence, /EACCES/);
    assert.equal(memGraded.assertion_results[2].passed, false);
    assert.match(memGraded.assertion_results[2].evidence, /EACCES/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('AUD-481: negation guard excludes "non-valid json" and "non valid json" from .json file validation branch', () => {
  const outputs = [
    {
      name: 'out.txt',
      text: 'reject non-valid json cleanly; handle non valid json, not valid json, and no valid json errors',
      size: 94,
    },
  ];
  const graded = gradeOutputsAgainstAssertions(outputs, [
    'reject non-valid json',
    'handle non valid json',
    'not valid json',
    'no valid json',
    'Output must be valid json',
  ]);

  for (let i = 0; i < 4; i++) {
    assert.equal(graded.assertion_results[i].passed, true, `Assertion "${graded.assertion_results[i].text}" should pass via keywords`);
    assert.match(graded.assertion_results[i].evidence, /key terms/i);
  }
  assert.equal(graded.assertion_results[4].passed, false, 'Positive "valid json" must still require a .json file');
  assert.equal(graded.assertion_results[4].evidence, 'No .json file in outputs');
});

test('AUD-483: natural-language assertions with short (<4 char) terms do not silently pass as 0/0 key terms', () => {
  const wrongOutputs = [
    {
      name: 'out.txt',
      text: '500 Internal Server Error broken token rapid capital',
      size: 52,
    },
  ];
  const wrongGraded = gradeOutputsAgainstAssertions(wrongOutputs, [
    'Output includes SQL',
    '200 OK',
    'File must use API',
    'Output has CSV',
    'Output must with',
    '!!!',
  ]);

  assert.equal(wrongGraded.pass_rate, 0, 'Contradicting and unmatchable assertions must all fail');
  for (const r of wrongGraded.assertion_results) {
    assert.equal(r.passed, false, `Assertion "${r.text}" must not silently pass, got: ${r.evidence}`);
  }
  assert.match(wrongGraded.assertion_results[4].evidence, /no matchable key terms|unmatchable/i);
  assert.match(wrongGraded.assertion_results[5].evidence, /no matchable key terms|unmatchable/i);

  const matchingOutputs = [
    {
      name: 'out.txt',
      text: 'HTTP/1.1 200 OK\nREST API exported CSV from SQL query',
      size: 52,
    },
  ];
  const rightGraded = gradeOutputsAgainstAssertions(matchingOutputs, [
    'Output includes SQL',
    '200 OK',
    'File must use API',
    'Output has CSV',
  ]);

  assert.equal(rightGraded.pass_rate, 1, 'Matching short-term assertions must pass');
  for (const r of rightGraded.assertion_results) {
    assert.equal(r.passed, true, `Assertion "${r.text}" should pass, got: ${r.evidence}`);
    assert.match(r.evidence, /Matched [12]\/[12] key terms/i);
  }
});
