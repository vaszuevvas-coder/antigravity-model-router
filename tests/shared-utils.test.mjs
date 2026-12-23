import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  asObj,
  clampIntFloor,
  clampIntRound,
  coerceStr,
  escapeRegExp,
  isPlainObject,
  normWsKeyOrCwd,
  normWsKeyStrict,
  popcnt32,
  sanitizeBoundedStr,
  toPosixRel,
} from '../core/shared-utils.mjs';
import * as cacheDirMod from '../core/cache-dir.mjs';
import * as sharedUtilsMod from '../core/shared-utils.mjs';

function withMockedPlatform(mockPlatform, fn) {
  const origDesc = Object.getOwnPropertyDescriptor(process, 'platform');
  Object.defineProperty(process, 'platform', {
    value: mockPlatform,
    configurable: true,
    enumerable: true,
    writable: false,
  });
  try {
    return fn();
  } finally {
    if (origDesc) Object.defineProperty(process, 'platform', origDesc);
  }
}

test('module export surface matches expected contracts', () => {
  assert.deepEqual(Object.keys(sharedUtilsMod).sort(), [
    'asObj',
    'clampIntFloor',
    'clampIntRound',
    'coerceStr',
    'escapeRegExp',
    'isPlainObject',
    'normWsKeyOrCwd',
    'normWsKeyStrict',
    'popcnt32',
    'sanitizeBoundedStr',
    'toPosixRel',
  ]);

  assert.deepEqual(Object.keys(cacheDirMod).sort(), [
    'createBaseLiveActivityState',
    'ensureCacheDir',
    'ensureTunnelCacheDir',
    'isPidAlive',
    'pruneObjectMapByTimestamp',
    'resolveTunnelCacheDir',
    'resolveTunnelTempDir',
  ]);
});

test('clampIntRound rejects invalid inputs and rounds/clamps finite numbers', () => {
  const rejected = [
    null,
    undefined,
    true,
    false,
    {},
    { valueOf: () => 5 },
    [],
    [5],
    '',
    '   ',
    '\t\n',
    'abc',
    NaN,
    Infinity,
    -Infinity,
    Symbol('x'),
    () => 5,
  ];
  for (const bad of rejected) {
    assert.equal(clampIntRound(bad, 0, 10, 7), 7);
  }

  assert.equal(clampIntRound(0, 0, 10, 7), 0);
  assert.equal(clampIntRound(3.4, 0, 10, 7), 3);
  assert.equal(clampIntRound(3.5, 0, 10, 7), 4);
  assert.equal(clampIntRound(' 8.6 ', 0, 10, 7), 9);
  assert.equal(clampIntRound(-5, 0, 10, 7), 0);
  assert.equal(clampIntRound(999, 0, 10, 7), 10);
  assert.equal(clampIntRound(-2.6, -10, 10, 7), -3);
  assert.equal(clampIntRound(-2.4, -10, 10, 7), -2);
  assert.equal(Object.is(clampIntRound(-0.1, -5, 5, 7), 0), true);
});

test('clampIntFloor rejects invalid inputs and floors/clamps finite numbers', () => {
  const rejected = [
    null,
    undefined,
    true,
    false,
    {},
    [],
    [3],
    '',
    '   ',
    'not-a-num',
    NaN,
    Infinity,
    -Infinity,
    Symbol('y'),
  ];
  for (const bad of rejected) {
    assert.equal(clampIntFloor(bad, 0, 10, 4), 4);
  }

  assert.equal(clampIntFloor(3.9, 0, 10, 4), 3);
  assert.equal(clampIntFloor(' 7.99 ', 0, 10, 4), 7);
  assert.equal(clampIntFloor(-1.2, -10, 10, 4), -2);
  assert.equal(clampIntFloor(-50, 0, 10, 4), 0);
  assert.equal(clampIntFloor(50, 0, 10, 4), 10);
  assert.equal(Object.is(clampIntFloor(-0, -5, 5, 4), 0), true);
});

test('sanitizeBoundedStr strips NUL bytes before slicing and rejects non-strings', () => {
  for (const bad of [null, undefined, 0, 123, true, false, {}, [], Symbol('s')]) {
    assert.equal(sanitizeBoundedStr(bad), '');
  }

  assert.equal(sanitizeBoundedStr('a\0b\0c\0d', 3), 'abc');
  assert.equal(sanitizeBoundedStr('hello\0world'), 'helloworld');
  assert.equal(sanitizeBoundedStr('x'.repeat(2000)).length, 1024);
  assert.equal(sanitizeBoundedStr('abcdef', 0), '');
  assert.equal(sanitizeBoundedStr('abcdef', -4), '');
  assert.equal(sanitizeBoundedStr('x'.repeat(1500), Infinity).length, 1500);
  assert.equal(sanitizeBoundedStr('  keep spaces  ', 32), '  keep spaces  ');
});

test('coerceStr preserves strings, falls back on null/undefined, and stringifies other values', () => {
  assert.equal(coerceStr('hello'), 'hello');
  assert.equal(coerceStr('  spaced  '), '  spaced  ');
  assert.equal(coerceStr(''), '');
  assert.equal(coerceStr(null), '');
  assert.equal(coerceStr(undefined), '');
  assert.equal(coerceStr(null, 'fb'), 'fb');
  assert.equal(coerceStr(undefined, 'fb'), 'fb');
  assert.equal(coerceStr(0, 'fb'), '0');
  assert.equal(coerceStr(false, 'fb'), 'false');
  assert.equal(coerceStr(42), '42');
  assert.equal(coerceStr([1, 2]), '1,2');
  assert.equal(coerceStr(Symbol('tag')), 'Symbol(tag)');
  assert.equal(coerceStr(Object.create(null), 'safe-fb'), 'safe-fb');
});

test('asObj returns non-array objects as-is and empty plain object otherwise', () => {
  const plain = { a: 1 };
  assert.equal(asObj(plain), plain);

  const nullProto = Object.create(null);
  assert.equal(asObj(nullProto), nullProto);

  const d = new Date(0);
  assert.equal(asObj(d), d);

  for (const bad of [null, undefined, [], [1, 2], 'str', 123, true, false, () => {}]) {
    assert.deepEqual(asObj(bad), {});
  }
});

test('isPlainObject accepts only Object.prototype and null-prototype objects', () => {
  assert.equal(isPlainObject({}), true);
  assert.equal(isPlainObject({ a: 1 }), true);
  assert.equal(isPlainObject(Object.create(null)), true);

  class Custom {}
  const rejected = [
    null,
    undefined,
    true,
    false,
    0,
    'str',
    Symbol('p'),
    () => {},
    [],
    [1],
    new Date(),
    /re/,
    new Map(),
    new Set(),
    Buffer.from('abc'),
    new Uint8Array([1, 2]),
    new DataView(new ArrayBuffer(4)),
    new Custom(),
  ];
  for (const bad of rejected) {
    assert.equal(isPlainObject(bad), false);
  }
});

test('toPosixRel normalizes slashes, strips leading ./, and handles optional absRoot', () => {
  assert.equal(toPosixRel(''), '');
  assert.equal(toPosixRel(null), '');
  assert.equal(toPosixRel(undefined), '');
  assert.equal(toPosixRel(123), '');

  assert.equal(toPosixRel('core\\gpu\\gpu-distill.mjs'), 'core/gpu/gpu-distill.mjs');
  assert.equal(toPosixRel('.\\core\\shared-utils.mjs'), 'core/shared-utils.mjs');
  assert.equal(toPosixRel('./core/shared-utils.mjs'), 'core/shared-utils.mjs');
  assert.equal(toPosixRel('../sibling/file.mjs'), '../sibling/file.mjs');
  assert.equal(toPosixRel('core/shared-utils.mjs'), 'core/shared-utils.mjs');

  const root = path.resolve('repo-root-fixture');
  const nested = path.join(root, 'core', 'shared-utils.mjs');
  assert.equal(toPosixRel(nested, root), 'core/shared-utils.mjs');
  assert.equal(toPosixRel('rel\\path.mjs', root), 'rel/path.mjs');
});

test('popcnt32 computes exact unsigned 32-bit Hamming weights', () => {
  assert.equal(popcnt32(0), 0);
  assert.equal(popcnt32(1), 1);
  assert.equal(popcnt32(0xffffffff), 32);
  assert.equal(popcnt32(-1), 32);
  assert.equal(popcnt32(0x80000000), 1);
  assert.equal(popcnt32(-2147483648), 1);
  assert.equal(popcnt32(0x55555555), 16);
  assert.equal(popcnt32(0xaaaaaaaa), 16);
  assert.equal(popcnt32(0x0f0f0f0f), 16);
  assert.equal(popcnt32(0x12345678), 13);
  assert.equal(popcnt32(NaN), 0);
  assert.equal(popcnt32(undefined), 0);
  assert.equal(popcnt32(null), 0);

  for (let bit = 0; bit < 32; bit++) {
    assert.equal(popcnt32((1 << bit) >>> 0), 1);
  }
});

test('escapeRegExp escapes all regex metacharacters via native RegExp.escape and fallback', () => {
  const special = 'a.b*c+d?e^f$g{1,2}(h)|i[j]\\k';
  const rx = new RegExp(`^${escapeRegExp(special)}$`);
  assert.equal(rx.test(special), true);
  assert.equal(rx.test('axb*c+d?e^f$g{1,2}(h)|i[j]\\k'), false);

  assert.equal(escapeRegExp(''), '');
  assert.equal(escapeRegExp(null), '');
  assert.equal(escapeRegExp(undefined), '');
  assert.equal(new RegExp(`^${escapeRegExp(42.5)}$`).test('42.5'), true);
  assert.equal(new RegExp(`^${escapeRegExp(42.5)}$`).test('42x5'), false);

  if (typeof RegExp.escape === 'function') {
    assert.equal(escapeRegExp(special), RegExp.escape(special));
  }

  // Also verify regex fallback when RegExp.escape is absent
  const origDesc = Object.getOwnPropertyDescriptor(RegExp, 'escape');
  try {
    Object.defineProperty(RegExp, 'escape', {
      value: undefined,
      configurable: true,
      writable: true,
    });
    const fallbackEscaped = escapeRegExp(special);
    assert.equal(fallbackEscaped, 'a\\.b\\*c\\+d\\?e\\^f\\$g\\{1,2\\}\\(h\\)\\|i\\[j\\]\\\\k');
    assert.equal(new RegExp(`^${fallbackEscaped}$`).test(special), true);
    assert.equal(new RegExp(`^${fallbackEscaped}$`).test('axb*c+d?e^f$g{1,2}(h)|i[j]\\k'), false);
  } finally {
    if (origDesc) Object.defineProperty(RegExp, 'escape', origDesc);
    else delete RegExp.escape;
  }
});

test('normWsKeyStrict rejects invalid/unsafe keys and respects win32 vs posix casing', () => {
  const invalid = [
    null,
    undefined,
    123,
    {},
    [],
    '',
    '   ',
    '\0',
    '  \0  ',
    '__proto__',
    'constructor',
    'prototype',
    'toString',
    'valueOf',
    'hasOwnProperty',
    'isPrototypeOf',
    'propertyIsEnumerable',
    'toLocaleString',
    '__defineGetter__',
    '__defineSetter__',
    '__lookupGetter__',
    '__lookupSetter__',
    '__proto__\0',
  ];
  for (const bad of invalid) {
    assert.equal(normWsKeyStrict(bad), '');
  }

  const sampleRel = 'MixedCaseDir/SubDir';
  const expectedResolved = path.resolve(sampleRel);

  withMockedPlatform('win32', () => {
    assert.equal(normWsKeyStrict(`  ${sampleRel}  `), expectedResolved.toLowerCase());
    assert.equal(normWsKeyStrict(`${sampleRel}\0`), expectedResolved.toLowerCase());
  });

  withMockedPlatform('linux', () => {
    assert.equal(normWsKeyStrict(`  ${sampleRel}  `), expectedResolved);
  });
});

test('normWsKeyOrCwd resolves valid paths and falls back to cwd for invalid/unsafe inputs', () => {
  const cwdResolved = path.resolve(process.cwd());
  const sampleRel = 'AnotherMixedCase';
  const sampleResolved = path.resolve(sampleRel);

  withMockedPlatform('win32', () => {
    assert.equal(normWsKeyOrCwd(sampleRel), sampleResolved.toLowerCase());
    for (const bad of ['', '   ', null, undefined, 42, {}, '__proto__', 'constructor', 'prototype', 'toString']) {
      assert.equal(normWsKeyOrCwd(bad), cwdResolved.toLowerCase());
    }
  });

  withMockedPlatform('linux', () => {
    assert.equal(normWsKeyOrCwd(sampleRel), sampleResolved);
    for (const bad of ['', '   ', null, undefined, '__proto__', 'constructor']) {
      assert.equal(normWsKeyOrCwd(bad), cwdResolved);
    }
  });
});

test('ensureCacheDir alias matches ensureTunnelCacheDir semantics', () => {
  const tmpRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'shared-utils-cache-dir-'));
  try {
    assert.equal(cacheDirMod.ensureCacheDir(null), '');
    assert.equal(cacheDirMod.ensureCacheDir('   '), '');

    const nested = path.join(tmpRoot, 'nested', 'cache');
    assert.equal(cacheDirMod.ensureCacheDir(`  ${nested}  `), nested);
    assert.equal(fs.statSync(nested).isDirectory(), true);
    // Idempotent when directory already exists
    assert.equal(cacheDirMod.ensureCacheDir(nested), nested);

    const fileBlocker = path.join(tmpRoot, 'blocker');
    fs.writeFileSync(fileBlocker, 'not-a-dir', 'utf8');
    assert.throws(() => cacheDirMod.ensureCacheDir(fileBlocker));
  } finally {
    fs.rmSync(tmpRoot, { recursive: true, force: true });
  }
});
