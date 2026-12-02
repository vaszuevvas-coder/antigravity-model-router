import assert from 'node:assert/strict';
import test from 'node:test';

import { sliceSourceCode } from '../skills/program-slicer-ocd/scripts/slice-variable.mjs';

test('AUD-292: sliceSourceCode preserves code lines starting with * (generator methods, multi-line multiplication/exponentiation, pointer dereference)', () => {
  const genAndMulSrc = [
    'class Stream {',
    '  *emit(target) {',
    '    const total = base',
    '      * target;',
    '    const squared = base',
    '      ** target;',
    '    yield total + squared;',
    '  }',
    '}',
  ].join('\n');

  const res = sliceSourceCode(genAndMulSrc, 'target');
  assert.equal(res.ok, true);
  assert.equal(res.matchedCount, 3);
  const hitLines = res.sliceLines.filter((l) => l.role !== 'scope').map((l) => l.line);
  assert.deepEqual(hitLines, [2, 4, 6]);

  // C/C++/Rust/Go pointer dereference and alias starting with *
  const ptrSrc = [
    'void bump(int* target) {',
    '  int* alias;',
    '  alias = target;',
    '  *target = 1;',
    '  *alias = 2;',
    '}',
  ].join('\n');

  const ptrRes = sliceSourceCode(ptrSrc, 'target');
  assert.equal(ptrRes.ok, true);
  assert.deepEqual(ptrRes.aliases, ['alias']);
  assert.equal(ptrRes.sliceLines.some((l) => l.line === 4 && l.role === 'mutate'), true);
  assert.equal(ptrRes.sliceLines.some((l) => l.line === 5 && l.role === 'mutate'), true);

  // JSDoc block-comment lines starting with * remain stripped
  const jsdocSrc = [
    '/**',
    ' * @param target ignored in comment',
    ' */',
    'function run(target) {',
    '  return target;',
    '}',
  ].join('\n');

  const jsdocRes = sliceSourceCode(jsdocSrc, 'target');
  assert.equal(jsdocRes.ok, true);
  assert.equal(jsdocRes.matchedCount, 2);
  assert.equal(jsdocRes.sliceLines.some((l) => l.line === 2), false);

  // Generator method itself is recognized as enclosing [scope] when target appears only on `* target;`
  const genScopeSrc = [
    'class Stream {',
    '  *emit(base) {',
    '    const total = base',
    '      * target;',
    '    yield total;',
    '  }',
    '}',
  ].join('\n');

  const genScopeRes = sliceSourceCode(genScopeSrc, 'target');
  assert.equal(genScopeRes.ok, true);
  assert.equal(genScopeRes.matchedCount, 1);
  assert.equal(genScopeRes.sliceLines.some((l) => l.role === 'scope' && l.code.includes('*emit(base)')), true);
});

test('AUD-291: scanJsCodeLines masks quoted strings/regexes, preserves multiline string continuations, and avoids alias corruption', () => {
  // 1) Strings and regex literals containing target must not create false hits or wrong roles
  const literalNoiseSrc = [
    'function audit(target) {',
    '  console.log("target = 1");',
    '  console.log(\'const target = 2\');',
    '  const rx = /target = 3/g;',
    '  console.log("target = 4", target);',
    '  console.log("const target = 5", target);',
    '  return target;',
    '}',
  ].join('\n');

  const res = sliceSourceCode(literalNoiseSrc, 'target');
  assert.equal(res.ok, true);
  assert.equal(res.matchedCount, 4);
  assert.deepEqual(
    res.sliceLines.map((l) => [l.line, l.role]),
    [
      [1, 'decl'],
      [5, 'use'],
      [6, 'use'],
      [7, 'return'],
    ]
  );

  // 2) Apostrophe inside double-quoted string before single-quoted string must NOT unquote fake alias
  const apostropheSrc = [
    'const target = 10;',
    'const a = "don\'t"; const b = \'const fake = target;\';',
    'const useFake = fake + 1;',
    'return target;',
  ].join('\n');

  const apoRes = sliceSourceCode(apostropheSrc, 'target');
  assert.equal(apoRes.ok, true);
  assert.deepEqual(apoRes.aliases, []);
  assert.equal(apoRes.sliceLines.some((l) => l.line === 2), false);
  assert.equal(apoRes.sliceLines.some((l) => l.line === 3), false);

  // 3) Closing a multi-line template literal before a real alias and another template must preserve realAlias
  const multiTplSrc = [
    'const target = 1;',
    'const banner = `hello',
    'world`; const realAlias = target; const other = `ok`;',
    'const out = realAlias + 2;',
  ].join('\n');

  const tplRes = sliceSourceCode(multiTplSrc, 'target');
  assert.equal(tplRes.ok, true);
  assert.deepEqual(tplRes.aliases, ['realAlias']);
  assert.equal(tplRes.sliceLines.some((l) => l.line === 3), true);
  assert.equal(tplRes.sliceLines.some((l) => l.line === 4), true);

  // 4) Backslash-escaped multi-line string continuation masks target on continuation line
  const continuedStrSrc = [
    'const target = 1;',
    'const msg = "line one \\',
    'target = 999";',
    'return target;',
  ].join('\n');

  const contRes = sliceSourceCode(continuedStrSrc, 'target');
  assert.equal(contRes.ok, true);
  assert.equal(contRes.matchedCount, 2);
  assert.equal(contRes.sliceLines.some((l) => l.line === 3), false);
});

test('AUD-290: arrow regexes (=> /.../), binary-op regexes, and multi-line leading / division preserve lexer and scope state', () => {
  // 1) Arrow function returning regex with backtick must NOT enter permanent template mode
  const arrowBacktickSrc = [
    'function check(items, target) {',
    '  const hasTick = items.some(l => /`/.test(l));',
    '  if (hasTick) target += 1;',
    '  return target;',
    '}',
  ].join('\n');

  const tickRes = sliceSourceCode(arrowBacktickSrc, 'target');
  assert.equal(tickRes.ok, true);
  assert.equal(tickRes.matchedCount, 3);
  assert.deepEqual(
    tickRes.sliceLines.map((l) => [l.line, l.role]),
    [
      [1, 'decl'],
      [3, 'mutate'],
      [4, 'return'],
    ]
  );

  // 2) Arrow function returning regex with closing brace must NOT pop enclosing function scope
  const arrowBraceSrc = [
    'function outerScope(lines) {',
    '  const hasClose = lines.some(l => /}/.test(l));',
    '  const x = hasClose ? 1 : 0;',
    '  return target + x;',
    '}',
  ].join('\n');

  const braceRes = sliceSourceCode(arrowBraceSrc, 'target');
  assert.equal(braceRes.ok, true);
  assert.equal(braceRes.sliceLines.some((l) => l.role === 'scope' && l.code.includes('function outerScope')), true);
  assert.equal(braceRes.sliceLines.some((l) => l.line === 4 && l.role === 'return'), true);

  // 3) Binary operators (-, *, %, <) before regexes mask backticks/braces/target inside regex
  const binOpRegexSrc = [
    'function calc(a) {',
    '  const v = a - /`/.source.length;',
    '  const w = a * /target/.source.length;',
    '  const z = a % /}/.source.length;',
    '  const q = a < /target/.source.length;',
    '  return target + v + w + z + q;',
    '}',
  ].join('\n');

  const binRes = sliceSourceCode(binOpRegexSrc, 'target');
  assert.equal(binRes.ok, true);
  assert.equal(binRes.matchedCount, 1);
  assert.equal(binRes.sliceLines.some((l) => l.role === 'scope' && l.code.includes('function calc')), true);
  assert.equal(binRes.sliceLines.some((l) => l.line === 6 && l.role === 'return'), true);

  // 4) Multi-line leading `/` division followed by `//` or `/*` must NOT consume comment slashes as regex
  const multiDivSrc = [
    'function divide(total, denom) {',
    '  const r1 = total',
    '    / denom; // target = 1',
    '  const r2 = (total + 1)',
    '    / denom; /* start block comment',
    '    target = 2;',
    '    */',
    '  const r3 = total',
    '    / target / denom;',
    '  return r1 + r2 + r3;',
    '}',
  ].join('\n');

  const divRes = sliceSourceCode(multiDivSrc, 'target');
  assert.equal(divRes.ok, true);
  assert.equal(divRes.matchedCount, 1);
  assert.equal(divRes.sliceLines.some((l) => l.line === 3), false);
  assert.equal(divRes.sliceLines.some((l) => l.line === 6), false);
  assert.equal(divRes.sliceLines.some((l) => l.line === 9 && l.role === 'use'), true);
  assert.equal(divRes.sliceLines.some((l) => l.role === 'scope' && l.code.includes('function divide')), true);

  // 5) Postfix ++ / -- before / is division, not regex
  const postfixDivSrc = [
    'let n = 10;',
    'const x = n++ / target;',
    'const y = n-- / target;',
  ].join('\n');

  const postRes = sliceSourceCode(postfixDivSrc, 'target');
  assert.equal(postRes.ok, true);
  assert.equal(postRes.matchedCount, 2);
  assert.deepEqual(postRes.sliceLines.map((l) => l.line), [2, 3]);

  // 6) Multi-line division after intervening comment / bracket / literal / call AND unclosed `/` before `//` or `/*` on line 1
  const edgeDivSrc = [
    '  / denom; // target = 1',
    '  / denom; /* start',
    '  target = 2;',
    '  */',
    'const a = arr[0]',
    '  // intermediate comment',
    '  / denom; // target = 3',
    'const b = getVal()',
    '  / denom; /* target = 4 */',
    'const c = /target/ // comment',
    'const d = target;',
  ].join('\n');

  const edgeDivRes = sliceSourceCode(edgeDivSrc, 'target');
  assert.equal(edgeDivRes.ok, true);
  assert.equal(edgeDivRes.matchedCount, 1);
  assert.deepEqual(edgeDivRes.sliceLines.map((l) => [l.line, l.role]), [[11, 'use']]);

  // 7) Property accesses (.new, .in, ?.new, . new, #new) and $-prefixed identifiers ($in, $new) before / are division, not regex
  const propKeywordDivSrc = [
    'const r1 = stats.new / target / 2;',
    'const r2 = bytes.in / target / 1024;',
    'const r3 = stats?.new / target / 2;',
    'const r4 = stats. new / target / 2;',
    'const r5 = $in / target / 2;',
    'const r6 = $new / target / 2;',
    'const r7 = this.#in / target / 2;',
    'const r8 = stats.new',
    '  / target / 2;',
  ].join('\n');

  const propDivRes = sliceSourceCode(propKeywordDivSrc, 'target');
  assert.equal(propDivRes.ok, true);
  assert.equal(propDivRes.matchedCount, 8);
  assert.deepEqual(propDivRes.sliceLines.map((l) => l.line), [1, 2, 3, 4, 5, 6, 7, 9]);

  // 8) Single-line control headers (if/while/for/with/for await, including inside braces) before regex preserve lexer & scope
  const singleLineControlRegexSrc = [
    'function singleControl(cond, x) {',
    '  if (cond) /`/.test(x);',
    '  if (cond) /}/.test(x);',
    '  while (cond) /`/.test(x);',
    '  { if (cond) /`/.test(x); }',
    '  for (let i = 0; i < 1; i++) /}/.test(x);',
    '  const a = obj.if(cond) / target / 2;',
    '  const b = $if(cond) / target / 2;',
    '  return target + a + b;',
    '}',
  ].join('\n');

  const ctrlRes = sliceSourceCode(singleLineControlRegexSrc, 'target');
  assert.equal(ctrlRes.ok, true);
  assert.equal(ctrlRes.matchedCount, 3);
  assert.equal(ctrlRes.sliceLines.some((l) => l.role === 'scope' && l.code.includes('function singleControl')), true);
  assert.deepEqual(
    ctrlRes.sliceLines.filter((l) => l.role !== 'scope').map((l) => [l.line, l.role]),
    [
      [7, 'use'],
      [8, 'use'],
      [9, 'return'],
    ]
  );

  // 9) Multi-line control header before regex vs call after if header before division
  const multiLineControlSrc = [
    'function multiControl(cond, x) {',
    '  if (cond)',
    '    /`/.test(x);',
    '  if (cond) foo(x)',
    '    / target / 2;',
    '  return target;',
    '}',
  ].join('\n');

  const multiCtrlRes = sliceSourceCode(multiLineControlSrc, 'target');
  assert.equal(multiCtrlRes.ok, true);
  assert.equal(multiCtrlRes.matchedCount, 2);
  assert.equal(multiCtrlRes.sliceLines.some((l) => l.role === 'scope' && l.code.includes('function multiControl')), true);
  assert.deepEqual(
    multiCtrlRes.sliceLines.filter((l) => l.role !== 'scope').map((l) => [l.line, l.role]),
    [
      [5, 'use'],
      [6, 'return'],
    ]
  );
});
