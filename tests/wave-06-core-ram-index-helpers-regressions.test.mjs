/**
 * @file wave-06-core-ram-index-helpers-regressions.test.mjs
 * @description Focused regression tests for wave-06-core findings in core/ram/ram-index-helpers.mjs:
 *   AUD-244, AUD-243, AUD-241, AUD-242, AUD-245, AUD-238.
 */

import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import {
  TEXT_EXTENSIONS,
  INDEXABLE_TEXT_FILENAMES,
  isIndexableTextFile,
  buildFileSearchStructures,
  buildGraphUncertaintyNote,
  buildLineOffsets,
  loadJsAliasRules,
  resolveImportRel,
  extractMarkdownSection,
  extractExplicitFileMatches,
  inferEffectiveSymbolEndLine,
} from '../core/ram/ram-index-helpers.mjs';
import { makeTempDir, registerSuiteLifecycle } from './helpers/router-test-env.mjs';

registerSuiteLifecycle(test);

function makeEntry(ext, code) {
  const buf = Buffer.from(code, 'utf8');
  const lineOffsets = buildLineOffsets(buf);
  return {
    ext,
    buf,
    lineOffsets,
    lineCount: lineOffsets.length,
  };
}

// ============================================================================
// AUD-244: '.env.example' in TEXT_EXTENSIONS / HASH_COMMENT_EXTS & helpers
// ============================================================================
test('AUD-244: .env.example is handled by basename in isIndexableTextFile, buildGraphUncertaintyNote, and buildFileSearchStructures without dead extension entries', () => {
  assert.equal(TEXT_EXTENSIONS.has('.env.example'), false, 'dead multi-dot extension must be removed from TEXT_EXTENSIONS');
  assert.equal(INDEXABLE_TEXT_FILENAMES.has('.env.example'), true);

  // Safe template & special filenames match by basename, while secrets (.env/.env.local) and arbitrary .example do not
  assert.equal(isIndexableTextFile('.env.example'), true);
  assert.equal(isIndexableTextFile('config/.env.example'), true);
  assert.equal(isIndexableTextFile('config\\.env.example'), true);
  assert.equal(isIndexableTextFile('.env.example', '.example'), true);
  assert.equal(isIndexableTextFile('Dockerfile'), true);
  assert.equal(isIndexableTextFile('Makefile'), true);
  assert.equal(isIndexableTextFile('src/app.mjs'), true);
  assert.equal(isIndexableTextFile('.env'), false);
  assert.equal(isIndexableTextFile('.env.local'), false);
  assert.equal(isIndexableTextFile('foo.example'), false);
  assert.equal(isIndexableTextFile('image.png'), false);

  // buildGraphUncertaintyNote must NOT report .env.example as an unindexed .example extension
  const fakeWs = {
    files: new Map([['src/app.mjs', {}]]),
    filesLower: new Map([['src/app.mjs', 'src/app.mjs']]),
  };
  const envNote = buildGraphUncertaintyNote({ mode: 'affected', target: 'config/.env.example', ws: fakeWs, resultCount: 0 });
  assert.equal(envNote.includes('unindexed extension (.example)'), false, `Unexpected unindexed extension note: ${envNote}`);
  assert.ok(envNote.includes('not in the warm RAM index'), `Expected warm index note, got: ${envNote}`);

  // Arbitrary .example still reports unindexed extension
  const otherExampleNote = buildGraphUncertaintyNote({ mode: 'affected', target: 'notes/demo.example', ws: fakeWs, resultCount: 0 });
  assert.ok(otherExampleNote.includes('unindexed extension (.example)'), `Expected unindexed extension note, got: ${otherExampleNote}`);

  // buildFileSearchStructures treats `# ...` in .env.example as doc/comment zone (bit shift 21), not body zone (bit shift 14)
  const structs = buildFileSearchStructures(
    'config/.env.example',
    '.example',
    '# commenttokenonly\nBODY_KEY_ONLY=placeholder\n',
    [],
    [],
    null,
    false
  );
  const commentPacked = structs.fieldPostings.get('commenttokenonly') || 0;
  const commentBodyTf = (commentPacked >>> 14) & 0x7f;
  const commentDocTf = (commentPacked >>> 21) & 0x7f;
  assert.equal(commentBodyTf, 0, '# comment token in .env.example must not land in body zone');
  assert.ok(commentDocTf >= 1, '# comment token in .env.example must land in doc zone');

  const bodyPacked = structs.fieldPostings.get('placeholder') || 0;
  const bodyTf = (bodyPacked >>> 14) & 0x7f;
  assert.ok(bodyTf >= 1, 'env assignment value must remain in body zone');
});

// ============================================================================
// AUD-243: loadJsAliasRules sort order (exact before wildcard, longer suffix first)
// ============================================================================
test('AUD-243: loadJsAliasRules prioritizes exact aliases and suffix-qualified wildcards over generic wildcards of equal prefix length', () => {
  const wsDir = makeTempDir('w06-aud243-');
  fs.writeFileSync(
    path.join(wsDir, 'tsconfig.json'),
    JSON.stringify({
      compilerOptions: {
        baseUrl: '.',
        paths: {
          '@/*': ['src/*'],
          '@/*.svg': ['assets/*.svg'],
          '@app*': ['src/wildcard-app*'],
          '@app': ['src/exact-app/index.ts'],
        },
      },
    }),
    'utf8'
  );

  const aliases = loadJsAliasRules(wsDir);
  const filesMap = new Map([
    ['src/logo.svg', {}],
    ['assets/logo.svg', {}],
    ['src/utils.ts', {}],
    ['src/wildcard-app.ts', {}],
    ['src/wildcard-app-extra.ts', {}],
    ['src/exact-app/index.ts', {}],
  ]);

  // Suffix-qualified '@/*.svg' must beat generic '@/*'
  assert.equal(
    resolveImportRel('src/main.ts', '@/logo.svg', filesMap, { jsAliases: aliases }),
    'assets/logo.svg'
  );
  // Generic '@/*' still resolves non-.svg imports
  assert.equal(
    resolveImportRel('src/main.ts', '@/utils', filesMap, { jsAliases: aliases }),
    'src/utils.ts'
  );
  // Exact '@app' must beat wildcard '@app*'
  assert.equal(
    resolveImportRel('src/main.ts', '@app', filesMap, { jsAliases: aliases }),
    'src/exact-app/index.ts'
  );
  // Wildcard '@app*' still resolves longer matches
  assert.equal(
    resolveImportRel('src/main.ts', '@app-extra', filesMap, { jsAliases: aliases }),
    'src/wildcard-app-extra.ts'
  );
});

// ============================================================================
// AUD-241: extractMarkdownSection CommonMark fence rules
// ============================================================================
test('AUD-241: extractMarkdownSection respects CommonMark nested fence lengths, closing fence whitespace, and inline triple-backtick spans', () => {
  // 1. Nested 4-backtick fence wrapping a 3-backtick code block with fake heading
  const nestedMd = [
    '# Root',
    '````markdown',
    '```bash',
    '## Fake Heading Inside Nested Fence',
    '```',
    '````',
    '## Real Target',
    'Actual body.',
  ].join('\n');

  const fakeHit = extractMarkdownSection(nestedMd, 'Fake Heading');
  assert.equal(fakeHit.found, false, 'Heading inside nested 4-backtick fence must not leak');
  assert.equal(
    fakeHit.availableHeadings.some((h) => h.title.includes('Fake Heading')),
    false
  );

  const realHit = extractMarkdownSection(nestedMd, 'Real Target');
  assert.equal(realHit.found, true);
  assert.equal(realHit.startLine, 7);
  assert.equal(realHit.endLine, 8);

  // 2. Inline triple-backtick code span at line start must not open a fenced code block
  const inlineSpanMd = [
    '# Top',
    '```foo``` is an inline code span.',
    '## Real Section',
    'Body.',
  ].join('\n');

  const inlineHit = extractMarkdownSection(inlineSpanMd, 'Real Section');
  assert.equal(inlineHit.found, true, 'Inline ```foo``` span must not swallow subsequent headings');
  assert.equal(inlineHit.startLine, 3);
  assert.equal(inlineHit.endLine, 4);

  // 3. Closing fence with trailing non-whitespace text must not prematurely close an open fence
  const trailingTextMd = [
    '# Guide',
    '```js',
    '``` not-a-closing-fence',
    '## Still Inside Fence',
    '```',
    '## After Fence',
    'Done.',
  ].join('\n');

  const insideHit = extractMarkdownSection(trailingTextMd, 'Still Inside Fence');
  assert.equal(insideHit.found, false, 'Closing fence line with trailing text must not close the fence');
  const afterHit = extractMarkdownSection(trailingTextMd, 'After Fence');
  assert.equal(afterHit.found, true);
  assert.equal(afterHit.startLine, 6);
  assert.equal(afterHit.endLine, 7);

  // 4. Tilde fences of length 4 wrapping tilde fence of length 3
  const tildeMd = [
    '# Tilde Guide',
    '~~~~md',
    '~~~txt',
    '## Fake Tilde Heading',
    '~~~',
    '~~~~',
    '## Real Tilde Heading',
    'Content.',
  ].join('\n');

  assert.equal(extractMarkdownSection(tildeMd, 'Fake Tilde Heading').found, false);
  const tildeReal = extractMarkdownSection(tildeMd, 'Real Tilde Heading');
  assert.equal(tildeReal.found, true);
  assert.equal(tildeReal.startLine, 7);
});

// ============================================================================
// AUD-242: resolveImportRel `$` segments in wildcard expansion & `#fragment`
// ============================================================================
test('AUD-242: resolveImportRel preserves $ replacement patterns in wildcard expansion and strips trailing #fragment on alias/baseUrl imports', () => {
  const jsAliases = {
    baseUrl: 'src',
    rules: [
      { prefix: '@/', suffix: '', wildcard: true, targets: ['src/*'] },
      { prefix: '#utils/', suffix: '', wildcard: true, targets: ['src/utils/*'] },
    ],
  };
  const filesMap = new Map([
    ['src/routes/$&/page.ts', {}],
    ['src/routes/$$id/page.ts', {}],
    ['src/routes/$1/page.ts', {}],
    ['src/api.ts', {}],
    ['src/utils/format.ts', {}],
  ]);

  // Special String.prototype.replace `$` tokens must be inserted literally
  assert.equal(
    resolveImportRel('src/app.ts', '@/routes/$&/page', filesMap, { jsAliases }),
    'src/routes/$&/page.ts'
  );
  assert.equal(
    resolveImportRel('src/app.ts', '@/routes/$$id/page', filesMap, { jsAliases }),
    'src/routes/$$id/page.ts'
  );
  assert.equal(
    resolveImportRel('src/app.ts', '@/routes/$1/page', filesMap, { jsAliases }),
    'src/routes/$1/page.ts'
  );

  // Trailing #fragment must be stripped on alias and baseUrl imports while keeping leading # for package.json #imports
  assert.equal(
    resolveImportRel('src/app.ts', '@/api#hash', filesMap, { jsAliases }),
    'src/api.ts'
  );
  assert.equal(
    resolveImportRel('src/app.ts', 'api#section', filesMap, { jsAliases }),
    'src/api.ts'
  );
  assert.equal(
    resolveImportRel('src/app.ts', '#utils/format', filesMap, { jsAliases }),
    'src/utils/format.ts'
  );
});

// ============================================================================
// AUD-245: extractExplicitFileMatches matches absolute Windows & POSIX paths
// ============================================================================
test('AUD-245: extractExplicitFileMatches resolves absolute Windows and POSIX workspace paths and prefers longest multi-segment suffix', () => {
  const filesMap = new Map([
    ['core/ram/ram-index-helpers.mjs', {}],
    ['ram/ram-index-helpers.mjs', {}],
    ['src/app.mjs', {}],
    ['app.mjs', {}],
  ]);

  // Absolute Windows path with backslashes
  const winMatched = extractExplicitFileMatches(
    'Audit C:\\Users\\Me\\repo\\core\\ram\\ram-index-helpers.mjs please',
    filesMap
  );
  assert.deepEqual(Array.from(winMatched), ['core/ram/ram-index-helpers.mjs']);

  // Absolute Windows path with forward slashes (file:/// or stacktrace style)
  const winFwdMatched = extractExplicitFileMatches(
    'Error at file:///C:/Users/Me/repo/src/app.mjs:42:10',
    filesMap
  );
  assert.deepEqual(Array.from(winFwdMatched), ['src/app.mjs']);

  // Absolute POSIX path
  const posixMatched = extractExplicitFileMatches(
    'Traceback in /home/me/repo/src/app.mjs line 12',
    filesMap
  );
  assert.deepEqual(Array.from(posixMatched), ['src/app.mjs']);

  // Unrelated absolute path must NOT falsely match root basename `app.mjs`
  const unrelatedMatched = extractExplicitFileMatches(
    'Stack frame /usr/lib/other-project/app.mjs:9',
    filesMap
  );
  assert.deepEqual(Array.from(unrelatedMatched), []);

  // Existing relative & bare filename matching remains intact
  const relMatched = extractExplicitFileMatches('Inspect core\\ram\\ram-index-helpers.mjs', filesMap);
  assert.deepEqual(Array.from(relMatched), ['core/ram/ram-index-helpers.mjs']);
});

// ============================================================================
// AUD-238: inferEffectiveSymbolEndLine multi-line Python signatures
// ============================================================================
test('AUD-238: inferEffectiveSymbolEndLine tracks Python header brackets/strings and does not truncate multi-line typed/dict/URL defs', () => {
  // 1. Multi-line typed parameter with closing `):` at declIndent
  const pyTyped = [
    'def greet(name: str,',
    '):',
    '    msg = f"hi {name}"',
    '    return msg',
    'def after():',
    '    return 1',
  ].join('\n');
  const typedEntry = makeEntry('.py', pyTyped);
  const typedSyms = [
    { name: 'greet', kind: 'function', startLine: 1, endLine: 1 },
    { name: 'after', kind: 'function', startLine: 5, endLine: 5 },
  ];
  assert.equal(inferEffectiveSymbolEndLine(typedEntry, typedSyms, 1, 1, 0, 55), 4);

  // 2. Dict default and URL string on line 1
  const pyDictUrl = [
    'def fetch(cfg={"k": 1}, url="https://example.com:8080",',
    '          timeout: int = 10) -> dict[str, int]:',
    '    res = cfg.get("k", 0)',
    '    return {"v": res}',
    'def next_fn():',
    '    return 0',
  ].join('\n');
  const dictEntry = makeEntry('.py', pyDictUrl);
  const dictSyms = [
    { name: 'fetch', kind: 'function', startLine: 1, endLine: 1 },
    { name: 'next_fn', kind: 'function', startLine: 5, endLine: 5 },
  ];
  assert.equal(inferEffectiveSymbolEndLine(dictEntry, dictSyms, 1, 1, 0, 55), 4);

  // 3. Multi-line triple-quoted string inside default arg containing `):`
  const pyTriple = [
    'def doc_fn(tpl="""header:',
    'fake):',
    '""",',
    '):',
    '    return tpl.strip()',
  ].join('\n');
  const tripleEntry = makeEntry('.py', pyTriple);
  const tripleSyms = [{ name: 'doc_fn', kind: 'function', startLine: 1, endLine: 1 }];
  assert.equal(inferEffectiveSymbolEndLine(tripleEntry, tripleSyms, 1, 1, 0, 55), 5);

  // 4. Genuine single-line inline Python body still returns symStart
  const pyInline = [
    'def add(a: int, b: int) -> int: return a + b',
    'def other():',
    '    return 2',
  ].join('\n');
  const inlineEntry = makeEntry('.py', pyInline);
  const inlineSyms = [
    { name: 'add', kind: 'function', startLine: 1, endLine: 1 },
    { name: 'other', kind: 'function', startLine: 2, endLine: 2 },
  ];
  assert.equal(inferEffectiveSymbolEndLine(inlineEntry, inlineSyms, 1, 1, 0, 55), 1);

  // 5. Trailing comment with colon after outer header colon is NOT treated as inline body
  const pyCommentAfterColon = [
    'def run(x: int) -> int:  # note: returns doubled',
    '    y = x * 2',
    '    return y',
  ].join('\n');
  const commentEntry = makeEntry('.py', pyCommentAfterColon);
  const commentSyms = [{ name: 'run', kind: 'function', startLine: 1, endLine: 1 }];
  assert.equal(inferEffectiveSymbolEndLine(commentEntry, commentSyms, 1, 1, 0, 55), 3);
});
