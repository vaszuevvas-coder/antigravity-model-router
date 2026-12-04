import test from 'node:test';
import assert from 'node:assert/strict';

import {
  canonicalizeJson,
  crushJsonArrayToToon,
  encodeToonTable,
  encodeToonValue,
  flattenNestedConfigToDotPaths,
  isAnomalyRow,
  toPosixRelPath,
} from '../core/toon-formatter.mjs';
import { crushStructuredPayload } from '../core/cpu-log-json-compressor.mjs';

test('AUD-359: encodeToonValue handles objects whose toJSON() returns undefined without throwing', () => {
  const undefToJson = { toJSON() { return undefined; } };
  const fnToJson = { toJSON() { return () => {}; } };
  const nullProtoUndef = Object.assign(Object.create(null), { toJSON() { return undefined; } });

  assert.doesNotThrow(() => encodeToonValue(undefToJson));
  assert.equal(typeof encodeToonValue(undefToJson), 'string');
  assert.doesNotThrow(() => encodeToonValue(fnToJson));
  assert.equal(typeof encodeToonValue(fnToJson), 'string');
  assert.doesNotThrow(() => encodeToonValue(nullProtoUndef));
  assert.equal(typeof encodeToonValue(nullProtoUndef), 'string');

  const arrVal = encodeToonValue([undefToJson, 'ok']);
  assert.equal(typeof arrVal, 'string');
  assert.ok(arrVal.includes('ok'));
  assert.equal(arrVal.includes('undefined'), false);
});

test('AUD-360: encodeToonTable quotes/sanitizes special characters and newlines in header column names', () => {
  const basic = encodeToonTable('t', [{ 'a,b': 1, 'c\nd': 2 }]);
  const lines = basic.toon.split('\n');
  assert.equal(lines.length, 2, `header must stay on a single line, got:\n${basic.toon}`);
  assert.equal(lines[0], 't[1]{"a,b",c d}:');
  assert.equal(lines[1], '  1,2');
  assert.deepEqual(basic.columns, ['a,b', 'c\nd']);

  const complex = encodeToonTable('t', [{ 'x{y}z': 1, 'q"w': 2, 'k:v': 3, 'r\rs': 4, '': 5 }]);
  const cLines = complex.toon.split('\n');
  assert.equal(cLines.length, 2, `complex header must stay on a single line, got:\n${complex.toon}`);
  assert.equal(cLines[0], 't[1]{"x{y}z","q""w","k:v",r s,""}:');
  assert.equal(cLines[1], '  1,2,3,4,5');
});

test('AUD-362: isAnomalyRow detects stringified numeric HTTP 4xx/5xx status codes and preserves them during crushing', () => {
  assert.equal(isAnomalyRow({ status: '502' }), true);
  assert.equal(isAnomalyRow({ status: ' 404 ' }), true);
  assert.equal(isAnomalyRow({ status: '400' }), true);
  assert.equal(isAnomalyRow({ status: '200' }), false);
  assert.equal(isAnomalyRow({ status: '399' }), false);
  assert.equal(isAnomalyRow({ status: '' }), false);
  assert.equal(isAnomalyRow({ status: '   ' }), false);
  assert.equal(isAnomalyRow({ status: 'Infinity' }), false);
  assert.equal(isAnomalyRow({ status: '0x200' }), false);

  const rows = [
    ...Array.from({ length: 12 }, (_, i) => ({ id: i + 1, service: 'api-gateway', status: '200', note: 'healthy-response' })),
    { id: 99, service: 'api-gateway', status: '502', note: 'upstream-bad-gw' },
  ];
  const crushed = crushJsonArrayToToon(rows, { sampleKeep: 2 });
  assert.equal(crushed.ok, true);
  assert.equal(crushed.wasCrushed, true);
  assert.equal(crushed.anomaliesKept, 1);
  assert.match(crushed.toon, /99,api-gateway,502/);

  const structured = crushStructuredPayload(JSON.stringify(rows), { format: 'json', sampleKeep: 2 });
  assert.equal(structured.wasCrushed, true);
  assert.equal(structured.anomaliesKept, 1);
  assert.match(structured.crushed, /"status":"502"/);
});

test('AUD-358: canonicalizeJson guards circular non-plain objects, BigInt, shared DAG refs, Date, and undefined outputs', () => {
  const err = new Error('boom');
  err.cause = err;
  const errJson = canonicalizeJson({ err });
  assert.equal(typeof errJson, 'string');
  assert.match(errJson, /\[Circular\]/);
  assert.doesNotThrow(() => JSON.parse(errJson));

  class Box {
    constructor(name) {
      this.name = name;
    }
  }
  const box = new Box('b1');
  box.self = box;
  const boxJson = canonicalizeJson({ box });
  assert.equal(typeof boxJson, 'string');
  assert.match(boxJson, /\[Circular\]/);
  assert.doesNotThrow(() => JSON.parse(boxJson));

  const root = {};
  const backBox = new Box('back');
  backBox.parent = root;
  root.box = backBox;
  const backJson = canonicalizeJson(root);
  assert.equal(backJson, '{"box":{"name":"back","parent":"[Circular]"}}');

  const selfToJson = {
    toJSON() {
      return { self: selfToJson };
    },
  };
  assert.doesNotThrow(() => canonicalizeJson(selfToJson));
  assert.match(canonicalizeJson(selfToJson), /\[Circular\]/);

  assert.equal(canonicalizeJson({ b: 2n, a: 1n }), '{"a":"1","b":"2"}');
  assert.equal(canonicalizeJson(42n), '"42"');

  const shared = { b: 2, a: 1 };
  assert.equal(canonicalizeJson({ y: shared, x: shared }), '{"x":{"a":1,"b":2},"y":{"a":1,"b":2}}');

  assert.equal(canonicalizeJson({ d: new Date('2026-01-02T03:04:05.000Z') }), '{"d":"2026-01-02T03:04:05.000Z"}');

  assert.equal(canonicalizeJson(undefined), 'null');
  assert.equal(canonicalizeJson(Symbol('sym')), 'null');
  assert.equal(canonicalizeJson(() => {}), 'null');
  assert.equal(canonicalizeJson({ toJSON() { return undefined; } }), 'null');
});

test('AUD-356 & AUD-357: toPosixRelPath relativizes Windows drive roots, UNC root, and Unicode case-expanding paths', () => {
  // AUD-356: Windows drive roots & UNC root
  assert.equal(toPosixRelPath('C:\\Users\\app.js', 'C:\\'), 'Users/app.js');
  assert.equal(toPosixRelPath('C:/Users/app.js', 'C:/'), 'Users/app.js');
  assert.equal(toPosixRelPath('C:/Users/app.js', 'c:/'), 'Users/app.js');
  assert.equal(toPosixRelPath('C:\\', 'C:\\'), '.');
  assert.equal(toPosixRelPath('//server/share/a.js', '//'), 'server/share/a.js');
  assert.equal(toPosixRelPath('/src/app.js', '/'), 'src/app.js');
  assert.equal(toPosixRelPath('D:/Users/app.js', 'C:/'), 'D:/Users/app.js');
  assert.equal(toPosixRelPath('//server/share/a.js', '/'), '//server/share/a.js');

  // AUD-357: Unicode case-expanding character U+0130 ('İ' -> 'i\u0307')
  assert.equal(
    toPosixRelPath('C:\\Users\\İstanbul\\repo\\core\\app.mjs', 'C:\\Users\\İstanbul\\repo'),
    'core/app.mjs'
  );
  assert.equal(
    toPosixRelPath('C:\\Users\\İstanbul\\repo\\Core\\App.mjs', 'c:\\users\\i\u0307stanbul\\repo'),
    'Core/App.mjs'
  );
});

test('AUD-361: flattenNestedConfigToDotPaths formats Errors, handles null-proto Map keys, empty root Set, and Symbol/function inputs', () => {
  // 1) Error details preserved
  const errFlat = flattenNestedConfigToDotPaths({ err: new Error('db down') });
  assert.equal(errFlat.ok, true);
  assert.equal(errFlat.text, 'err=Error: db down');

  const multiLineErr = flattenNestedConfigToDotPaths({ err: new TypeError('line1\nline2') });
  assert.equal(multiLineErr.ok, true);
  assert.equal(multiLineErr.text, 'err=TypeError: line1 line2');

  // 2) Null-prototype Map keys do not throw
  const nullProtoKey = Object.create(null);
  const mapFlat = flattenNestedConfigToDotPaths({ m: new Map([[nullProtoKey, 'ok']]) });
  assert.equal(mapFlat.ok, true);
  assert.ok(mapFlat.text.includes('=ok'));

  // 3) Empty root Set does not emit malformed '=[]'
  const emptyRootSet = flattenNestedConfigToDotPaths(new Set());
  assert.equal(emptyRootSet.ok, true);
  assert.equal(emptyRootSet.text, '');
  assert.equal(emptyRootSet.entryCount, 0);

  // Empty nested Set still emits key=[]
  const emptyNestedSet = flattenNestedConfigToDotPaths({ tags: new Set() });
  assert.equal(emptyNestedSet.ok, true);
  assert.equal(emptyNestedSet.text, 'tags=[]');
  assert.equal(emptyNestedSet.entryCount, 1);

  // 4) Symbol & function inputs return string text (never undefined)
  const symFlat = flattenNestedConfigToDotPaths(Symbol('x'));
  assert.equal(symFlat.ok, false);
  assert.equal(typeof symFlat.text, 'string');
  assert.equal(symFlat.text, 'Symbol(x)');
  assert.equal(symFlat.entryCount, 0);

  const fnFlat = flattenNestedConfigToDotPaths(function sampleFn() {});
  assert.equal(fnFlat.ok, false);
  assert.equal(typeof fnFlat.text, 'string');
  assert.match(fnFlat.text, /sampleFn/);
  assert.equal(fnFlat.entryCount, 0);
});
