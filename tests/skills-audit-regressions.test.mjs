import { makeTempDir, registerSuiteLifecycle, SUITE_CACHE_DIR } from './helpers/router-test-env.mjs';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';

registerSuiteLifecycle(test);

import { evaluateComplexityRatchet } from '../skills/deep-stress-auditor/scripts/run-stress-audit.mjs';
import { auditFileItem } from '../skills/deep-stress-auditor/scripts/lib/file-worker-tasks.mjs';
import { analyzeCrossFileAndContracts } from '../skills/deep-stress-auditor/scripts/lib/graph-and-contracts.mjs';
import { runNativeCheckers } from '../skills/deep-stress-auditor/scripts/lib/native-runners.mjs';
import { extractCompactInteractiveRefTree, isAllowedDogfoodUrl, runWebappDogfoodAudit } from '../skills/deep-stress-auditor/scripts/run-webapp-dogfood.mjs';
import { auditGithubPublish, checkMarkdownLinks } from '../skills/github-publish-guard/scripts/audit-github-publish.mjs';
import { runCodemod } from '../skills/ast-codemod-refactor/scripts/run-codemod.mjs';
import { sliceSourceCode } from '../skills/program-slicer-ocd/scripts/slice-variable.mjs';
import { auditSkill, evaluateSkillTriggers, parseYamlFrontmatter } from '../skills/skill-architect/scripts/audit-skill.mjs';
import { aggregateEvalIteration } from '../skills/skill-architect/scripts/eval-skill-benchmark.mjs';
import { lintVideoCompositionContent } from '../skills/programmatic-video-studio/scripts/lint-video-composition.mjs';
import { readResponseBufferLimited, validatePublicRefUrl } from '../skills/ui-ux-design-system/scripts/fetch-web-refs.mjs';
import { normalizeOpenverseResults, searchOpenMedia } from '../skills/ui-ux-design-system/scripts/fetch-open-media.mjs';
import { generateDesignMdFromCode } from '../skills/ui-ux-design-system/scripts/extract-design-md.mjs';
import { auditUiContent, auditUiViewports } from '../skills/ui-ux-design-system/scripts/audit-ui.mjs';
import { generateShowroomHtml } from '../skills/ui-ux-design-system/scripts/build-showroom.mjs';

const makeTmpDir = makeTempDir;

test('1. Complexity Ratchet reads `cyclomatic` from auditFileItem without field mismatch', () => {
  const item = auditFileItem({
    relPath: 'src/calc.mjs',
    file: 'C:/fake/src/calc.mjs',
    ext: '.mjs',
    language: 'javascript',
    text: 'export function calc(a, b) { if (a > 0 && b > 0) return a + b; return 0; }\n',
  });
  const tmpDir = makeTmpDir('skills-ratchet-');
  try {
    const baseline = path.join(tmpDir, 'ratchet.json');
    const init = evaluateComplexityRatchet([item], baseline, { updateBaseline: true });
    assert.equal(init.trackedFiles, 1);
    const saved = JSON.parse(fs.readFileSync(baseline, 'utf8'));
    assert.ok(saved.files['src/calc.mjs'] >= 2);
    const reg = evaluateComplexityRatchet([{ relPath: 'src/calc.mjs', cyclomatic: saved.files['src/calc.mjs'] + 3 }], baseline);
    assert.equal(reg.ok, false);
    assert.equal(reg.findings[0].ruleId, 'COMPLEXITY_RATCHET_REGRESSION');
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('2. checkJsTsSyntax emits relPath (not abs path) and catches TS annotations inside .mjs', async () => {
  const nodeMod = await import('node:module');
  const hasStripTs = typeof nodeMod.stripTypeScriptTypes === 'function';
  const res = auditFileItem({
    relPath: 'src/bad.mjs',
    file: path.resolve('src/bad.mjs'),
    ext: '.mjs',
    language: 'javascript',
    text: 'export const x: number = 1;\n',
  });
  if (hasStripTs) {
    assert.equal(res.syntaxOk, false);
    assert.equal(res.findings[0].ruleId, 'SYNTAX_ERROR');
    assert.equal(res.findings[0].file, 'src/bad.mjs');
  } else {
    assert.equal(res.syntaxOk, true);
    assert.equal(res.needsSubprocessCheck, true);
  }
});

test('3. computeTransitiveExports handles diamond re-exports without false BROKEN_NAMED_EXPORT', () => {
  const tmpDir = makeTmpDir('skills-diamond-');
  try {
    const files = {
      'leaf.mjs': 'export const sharedVal = 42;\n',
      'shared.mjs': "export * from './leaf.mjs';\n",
      'a.mjs': "export * from './shared.mjs';\n",
      'b.mjs': "export * from './shared.mjs';\n",
      'barrel.mjs': "export * from './a.mjs';\nexport * from './b.mjs';\n",
      'consumer.mjs': "import { sharedVal } from './barrel.mjs';\nexport const out = sharedVal;\n",
    };
    const fileResults = [];
    for (const [rel, text] of Object.entries(files)) {
      const abs = path.join(tmpDir, rel);
      fs.writeFileSync(abs, text, 'utf8');
      fileResults.push(auditFileItem({ relPath: rel, file: abs, ext: '.mjs', language: 'javascript', text }));
    }
    const cross = analyzeCrossFileAndContracts({
      rootDir: tmpDir,
      dirEntriesCache: new Map(),
      manifests: { packageJsonPaths: [], tsconfigPaths: [], envExamplePaths: [] },
      rootPkg: null,
      fileResults,
    });
    const broken = cross.findings.filter((f) => f.ruleId === 'BROKEN_NAMED_EXPORT');
    assert.equal(broken.length, 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('4. runNativeCheckers handles missing manifests/files safely', async () => {
  const tmpDir = makeTmpDir('skills-native-null-');
  try {
    const res = await runNativeCheckers({
      rootDir: tmpDir,
      stack: { languages: ['javascript', 'typescript', 'python', 'go', 'rust'] },
      manifests: null,
      files: null,
    });
    assert.deepEqual(res.findings, []);
    assert.deepEqual(res.tools, []);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('5. run-webapp-dogfood preserves class="is-hidden" controls and blocks SSRF redirects', async () => {
  const tree = extractCompactInteractiveRefTree('<button class="is-hidden" id="okBtn">Save</button><button hidden id="hidBtn">Hide</button>');
  assert.equal(tree.interactiveCount, 1);
  assert.equal(tree.refs[0].id, 'okBtn');

  const ssrfRes = await runWebappDogfoodAudit({
    target: 'https://example.com/start',
    useAgentBrowser: false,
    fetchImpl: async () => ({
      ok: false,
      status: 302,
      headers: { get: (k) => (k.toLowerCase() === 'location' ? 'http://169.254.169.254/latest/meta-data/' : '') },
      body: { cancel: async () => {} },
    }),
  });
  assert.equal(ssrfRes.ok, false);
  assert.equal(ssrfRes.error, 'blocked_target_url');
});

test('6. audit-github-publish handles malformed % in MD links and nested cache dirs', () => {
  const tmpDir = makeTmpDir('skills-gh-');
  try {
    fs.writeFileSync(path.join(tmpDir, 'LICENSE'), 'MIT', 'utf8');
    fs.writeFileSync(path.join(tmpDir, '.gitignore'), 'dist/\n', 'utf8');
    fs.writeFileSync(path.join(tmpDir, 'README.md'), '[bad](docs/100%-guide.md)\n', 'utf8');
    fs.mkdirSync(path.join(tmpDir, 'packages', 'sub', 'scratch'), { recursive: true });
    fs.writeFileSync(path.join(tmpDir, 'packages', 'sub', 'scratch', 'dep.js'), 'export default 1;\n', 'utf8');

    const mdIssues = checkMarkdownLinks('[bad](docs/100%-guide.md)', 'README.md', tmpDir);
    assert.equal(mdIssues.length, 1);
    assert.equal(mdIssues[0].ruleId, 'broken_md_link');

    const audit = auditGithubPublish({ rootDir: tmpDir });
    assert.equal(audit.ok, false);
    assert.ok(audit.errors.some((e) => e.ruleId === 'gh_forbidden_cache_dir' && e.file.includes('packages/sub/scratch/')));
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('7. ddmin-runner cleans up tmp files on exit 1 and accepts quoted "{FILE}"', () => {
  const tmpDir = makeTmpDir('skills-ddmin-clean-');
  const ddminTmp = path.join(tmpDir, 'ddmin-tmp');
  fs.mkdirSync(ddminTmp, { recursive: true });
  try {
    const inp = path.join(tmpDir, 'in.txt');
    fs.writeFileSync(inp, 'ok_line\n', 'utf8');
    let exitCode = 0;
    let errStderr = '';
    try {
      const oracleCmd = `"${process.execPath}" -e "const fs=require('fs');const s=fs.readFileSync(process.argv[1],'utf8');process.exit(s.includes('ok_line')?0:2);" "{FILE}"`;
      execFileSync(
        process.execPath,
        [path.resolve('skills/delta-bug-minimizer/scripts/ddmin-runner.mjs'), '--input', inp, '--cmd', oracleCmd],
        {
          encoding: 'utf8',
          stdio: 'pipe',
          windowsHide: true,
          env: {
            ...process.env,
            TMP: ddminTmp,
            TEMP: ddminTmp,
            TMPDIR: ddminTmp,
            TUNNEL_CACHE_DIR: SUITE_CACHE_DIR,
            TUNNEL_TEST_ISOLATE_INSTALLED: '1',
          },
        }
      );
    } catch (err) {
      exitCode = err.status ?? 1;
      errStderr = String(err.stderr || '');
    }
    assert.equal(exitCode, 1);
    assert.match(errStderr, /did not reproduce failure/i);
    const afterFiles = fs.readdirSync(ddminTmp).filter((f) => f.startsWith('ddmin-'));
    assert.equal(afterFiles.length, 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('8. runCodemod preserves RegExp flags and writes backup for single-file rootDir', () => {
  const tmpDir = makeTmpDir('skills-codemod-');
  try {
    const file = path.join(tmpDir, 'sample.mjs');
    fs.writeFileSync(file, 'export const a = "FOO";\nexport const b = "foo";\n', 'utf8');
    const res = runCodemod({ rootDir: file, find: /foo/i, replace: 'bar' });
    assert.equal(res.ok, true);
    assert.equal(res.modifiedFiles.length, 1);
    assert.ok(fs.existsSync(path.join(tmpDir, '.cache', 'codemod-backup.json')));
    const updated = fs.readFileSync(file, 'utf8');
    assert.match(updated, /export const a = "bar";/);
    assert.match(updated, /export const b = "bar";/);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('9. sliceSourceCode handles regex quotes and keeps focusLine hits near bottom', () => {
  const lines = [
    'export function topFn() {',
    "  const re = /'/;",
    '  let target = 1;',
  ];
  for (let i = 0; i < 15; i++) lines.push(`  target += ${i};`);
  lines.push('}', 'export function bottomFn() {', '  let target = 99;', '  return target;', '}');
  const res = sliceSourceCode(lines.join('\n'), 'target', { focusLine: lines.length - 1, maxLines: 4 });
  assert.equal(res.ok, true);
  assert.ok(res.sliceLines.some((s) => s.line === lines.length - 1));
  assert.ok(res.sliceLines.some((s) => s.code.includes('bottomFn')));
});

test('10. audit-skill handles BOM/nullish inputs and eval-skill-benchmark avoids NaN', () => {
  const fm = parseYamlFrontmatter('\uFEFF---\nname: demo-skill\ndescription: Use when testing BOM handling in skills.\n---\nBody\n');
  assert.equal(fm.hasFrontmatter, true);
  assert.equal(fm.name, 'demo-skill');

  const trig = evaluateSkillTriggers({ targetSkill: null, siblingSkills: [null], positivePrompts: ['test'] });
  assert.equal(trig.recall, 0);

  const tmpDir = makeTmpDir('skills-bench-');
  try {
    const iterDir = path.join(tmpDir, 'iter-1');
    fs.mkdirSync(path.join(iterDir, 'c1', 'with_skill'), { recursive: true });
    fs.mkdirSync(path.join(iterDir, 'c1', 'without_skill'), { recursive: true });
    fs.writeFileSync(path.join(iterDir, 'c1', 'with_skill', 'timing.json'), JSON.stringify({ total_tokens: 'N/A', duration_ms: 'bad' }));
    fs.writeFileSync(path.join(iterDir, 'c1', 'without_skill', 'timing.json'), JSON.stringify({ total_tokens: 100, duration_ms: 50 }));
    const bench = aggregateEvalIteration(iterDir, { writeBenchmark: false });
    assert.equal(bench.with_skill_total_tokens, 0);
    assert.equal(Number.isFinite(bench.token_delta_pct), true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('11. lintVideoCompositionContent detects second unclamped interpolate() in semicolon-free JSX', () => {
  const code = `
    import { interpolate, useCurrentFrame } from 'remotion';
    export const Demo = () => {
      const f = useCurrentFrame();
      const a = interpolate(f, [0, 10], [0, 1], { extrapolateRight: 'clamp' })
      const b = interpolate(f, [10, 20], [0, 100])
      return <div>{a + b}</div>
    }
  `;
  const res = lintVideoCompositionContent(code, 'Demo.tsx');
  assert.ok(res.findings.some((f) => f.ruleId === 'remotion-unclamped-interpolate'));
});

test('12. fetch-web-refs streaming cap, fetch-open-media SSRF redirect & licenseUrl, and extract-design-md single file', async () => {
  let cancelled = false;
  const stream = new ReadableStream({
    pull(controller) {
      controller.enqueue(new Uint8Array(1024));
    },
    cancel() {
      cancelled = true;
    },
  });
  const buf = await readResponseBufferLimited({ body: stream }, 1500);
  assert.equal(buf.length, 1500);
  assert.equal(cancelled, true);

  const norm = normalizeOpenverseResults({
    results: [{ id: '1', title: 'Pic', creator: 'A', license: 'cc0', license_url: 'javascript:alert(1)', url: 'https://example.com/a.png' }],
  });
  assert.equal(norm[0].licenseUrl, '');

  const tmpDir = makeTmpDir('skills-media-');
  try {
    const mediaRes = await searchOpenMedia({
      query: 'sky',
      download: true,
      outDir: tmpDir,
      fetchImpl: async (url) => {
        if (String(url).includes('api.openverse.org')) {
          return {
            ok: true,
            status: 200,
            json: async () => ({ results: [{ id: '1', title: 'Sky', creator: 'A', license: 'cc0', url: 'https://example.com/sky.png' }] }),
          };
        }
        return {
          ok: false,
          status: 302,
          headers: { get: () => 'http://127.0.0.1/secret.png' },
          body: { cancel: async () => {} },
        };
      },
    });
    assert.equal(mediaRes.downloadedFiles.length, 0);

    const cssFile = path.join(tmpDir, 'styles.css');
    fs.writeFileSync(cssFile, ':root { --bg-canvas: #ffffff; --text-primary: #111111; }', 'utf8');
    const md = generateDesignMdFromCode(cssFile, { write: true, overwrite: true });
    assert.equal(md.ok, true);
    assert.equal(md.outPath, path.join(tmpDir, 'DESIGN.md'));
    assert.equal(fs.existsSync(md.outPath), true);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('13. Windows CLI entrypoints execute even with lowercase drive letter in argv[1]', () => {
  if (process.platform !== 'win32') return;
  const absScript = path.resolve('skills/skill-architect/scripts/audit-skill.mjs');
  const lowerDrive = absScript[0].toLowerCase() + absScript.slice(1);
  const out = execFileSync(process.execPath, [lowerDrive, 'skill-architect', '--json'], {
    encoding: 'utf8',
    windowsHide: true,
    env: { ...process.env, TUNNEL_CACHE_DIR: SUITE_CACHE_DIR, TUNNEL_TEST_ISOLATE_INSTALLED: '1' },
  });
  const parsed = JSON.parse(out);
  assert.equal(parsed.slug, 'skill-architect');
  assert.equal(parsed.ok, true);
});

test('14. Batch 7A fixes: dogfood nested DOM & SSRF, video comment masking, slicer arrow-fn/alias, auditSkill eval path & codemod flag guard', async () => {
  const nestedTree = extractCompactInteractiveRefTree('<div class="toolbar"><button id="saveBtn">Save</button><span><a href="/home">Home</a></span></div>');
  assert.equal(nestedTree.interactiveCount, 2);
  assert.deepEqual(nestedTree.refs.map((r) => r.id), ['saveBtn', '']);

  const blockedImds = await runWebappDogfoodAudit({ target: 'http://[fd00:ec2::254]/latest/meta-data/', useAgentBrowser: false });
  assert.equal(blockedImds.ok, false);
  assert.equal(blockedImds.error, 'blocked_target_url');

  const lintClean = lintVideoCompositionContent('// Avoid Math.random() and setTimeout() inside Remotion\nimport { useCurrentFrame } from "remotion";\nconst x = useCurrentFrame();\n', 'Comp.tsx');
  assert.equal(lintClean.ok, true);
  assert.equal(lintClean.findings.length, 0);

  const slicedArrow = sliceSourceCode([
    'const order = getOrder();',
    'return items.map(order => order.id);',
    'const fn = order => order.id;',
    'fn.extra = 1;',
    'const alias = order;',
    'alias.total = 42;',
    'return alias;',
  ].join('\n'), 'order');
  assert.equal(slicedArrow.sliceLines.find((l) => l.line === 2)?.role, 'return');
  assert.equal(slicedArrow.sliceLines.some((l) => l.line === 4), false);
  assert.equal(slicedArrow.sliceLines.find((l) => l.line === 6)?.role, 'mutate');
  assert.equal(slicedArrow.sliceLines.find((l) => l.line === 7)?.role, 'return');

  const tmpSkill = makeTmpDir('skill-eval-fn-');
  try {
    fs.mkdirSync(path.join(tmpSkill, 'evals'), { recursive: true });
    fs.writeFileSync(path.join(tmpSkill, 'SKILL.md'), '---\nname: alpha-demo\ndescription: Deterministic widget inspector for telemetry traces. Use when inspecting widget traces.\n---\n\n# Alpha\n', 'utf8');
    fs.writeFileSync(path.join(tmpSkill, 'evals', 'evals.json'), JSON.stringify({
      positive: ['unrelated quantum astrophysics simulation'],
      negative: ['widget traces telemetry'],
    }), 'utf8');
    const audited = auditSkill(tmpSkill, { evalFile: 'evals/evals.json' });
    assert.ok(audited.findings.some((f) => f.id === 'TRIG_FALSE_NEGATIVE'));
    assert.ok(audited.findings.some((f) => f.id === 'TRIG_FALSE_POSITIVE'));
  } finally {
    fs.rmSync(tmpSkill, { recursive: true, force: true });
  }

  for (const [args, rx] of [
    [['--find'], /Missing value for --find/],
    [['--find', 'foo', '--replace'], /Missing value for --replace/],
    [['--find', 'foo', '--replace', 'bar', '--ext'], /Missing value for --ext/],
  ]) {
    let cliCode = 0;
    let cliOut = '';
    try {
      execFileSync(process.execPath, [path.resolve('skills/ast-codemod-refactor/scripts/run-codemod.mjs'), ...args], {
        encoding: 'utf8',
        stdio: 'pipe',
        windowsHide: true,
        env: { ...process.env, TUNNEL_CACHE_DIR: SUITE_CACHE_DIR, TUNNEL_TEST_ISOLATE_INSTALLED: '1' },
      });
    } catch (err) {
      cliCode = err.status ?? 0;
      cliOut = String(err.stdout || '');
    }
    assert.equal(cliCode, 1);
    const parsedErr = JSON.parse(cliOut);
    assert.equal(parsedErr.ok, false);
    assert.match(parsedErr.error, rx);
  }
});

test('15. Batch 7B fixes: SSRF IP/trailing-dot hardening, responsive min-width & viewport non-HTML skip, showroom null/scheme safety & media limit clamp', async () => {
  for (const badUrl of [
    'http://localhost.:11434/api/tags',
    'http://[::127.0.0.1]/admin',
    'http://[fe81::1]/link',
    'http://224.0.0.1/mcast',
  ]) {
    const v = validatePublicRefUrl(badUrl);
    assert.equal(v.ok, false, `Expected SSRF block for ${badUrl}`);
    assert.equal(v.reason, 'ssrf_private_host');
  }

  const uiRes = auditUiContent('@media (min-width: 1024px) { .card { padding: 24px; } }\n:root { --bg: #ffffff; --text: #111111; }', 'app.css');
  assert.equal(uiRes.findings.some((f) => f.ruleId === 'fixed-wide-px-width'), false);

  const tmpDir = makeTmpDir('skills-ui-b7b-');
  try {
    const cssPath = path.join(tmpDir, 'style.css');
    fs.writeFileSync(cssPath, 'body { color: #111; }', 'utf8');
    const vpSkip = await auditUiViewports(cssPath, null);
    assert.equal(vpSkip.ok, true);
    assert.equal(vpSkip.skipped, true);
    assert.equal(vpSkip.reason, 'non_html_target');

    const showroom = generateShowroomHtml({
      title: 'Test',
      variants: [null, { id: 'A', referenceImage: 'data:text/html,<script>1</script>', css: '</style><script>2</script>' }],
    }, null);
    assert.equal(showroom.ok, true);
    assert.equal(showroom.html.includes('data:text/html'), false);
    assert.equal(showroom.html.includes('</style><script>2</script>'), false);
    assert.equal(showroom.html.includes('<\\/style>'), true);

    const mediaBad = await searchOpenMedia({ query: 'test', limit: -1, fetchImpl: async () => ({ ok: true, status: 200, json: async () => ({ results: Array.from({ length: 10 }, (_, i) => ({ id: String(i), url: `https://example.com/${i}.png` })) }) }) });
    assert.equal(mediaBad.items.length, 1);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('16. AUD-453 regression: native-runners never uses shell:true or .cmd retry for python and passes pyFiles via stdin JSON', async () => {
  const calls = [];
  const maliciousFile = 'evil&calc|whoami%PATH%.py';
  const mockExecFile = (bin, args, opts, cb) => {
    let stdinData = '';
    const child = {
      stdin: {
        on() {},
        end(chunk) { stdinData += String(chunk || ''); },
      },
    };
    calls.push({ bin, args, shell: opts?.shell, getStdin: () => stdinData });
    queueMicrotask(() => {
      if (bin === 'python' || bin === 'ruff') {
        const err = new Error('ENOENT');
        err.code = 'ENOENT';
        cb(err, '', '');
      } else if (bin === 'python3') {
        cb(null, JSON.stringify([{ file: maliciousFile, line: 2, msg: 'invalid syntax' }]), '');
      } else {
        cb(null, '', '');
      }
    });
    return child;
  };

  const res = await runNativeCheckers({
    rootDir: process.cwd(),
    stack: { languages: ['python'] },
    files: [{ relPath: maliciousFile, language: 'python', readError: false }],
    execFileImpl: mockExecFile,
  });

  assert.ok(calls.length >= 2);
  for (const c of calls) {
    assert.equal(c.shell, false, `Must never use shell:true for ${c.bin}`);
    assert.equal(c.bin.endsWith('.cmd'), false, `Must never retry .cmd shim for ${c.bin}`);
    assert.equal(c.args.some((a) => String(a).includes(maliciousFile)), false, 'Repo filename must not be passed in argv');
  }
  const py3Call = calls.find((c) => c.bin === 'python3');
  assert.ok(py3Call);
  assert.deepEqual(JSON.parse(py3Call.getStdin()), [maliciousFile]);
  assert.equal(res.findings.length, 1);
  assert.equal(res.findings[0].ruleId, 'PYTHON_SYNTAX_ERROR');
  assert.equal(res.findings[0].file, maliciousFile);

  // Live Python integration check with spaces & shell metacharacters in filename (when python is installed)
  const tmpPy = makeTmpDir('amr-aud453-py-');
  try {
    const badName = 'bad & syntax.py';
    const goodName = 'safe & space.py';
    fs.writeFileSync(path.join(tmpPy, badName), 'def broken(:\n  pass\n', 'utf8');
    fs.writeFileSync(path.join(tmpPy, goodName), 'def ok():\n  return 1\n', 'utf8');
    const liveRes = await runNativeCheckers({
      rootDir: tmpPy,
      stack: { languages: ['python'] },
      files: [
        { relPath: goodName, language: 'python', readError: false },
        { relPath: badName, language: 'python', readError: false },
      ],
    });
    if (liveRes.tools.some((t) => t.tool === 'python-ast' && t.exitCode === 0)) {
      assert.ok(liveRes.findings.some((f) => f.ruleId === 'PYTHON_SYNTAX_ERROR' && f.file === badName));
      assert.equal(liveRes.findings.some((f) => f.file === goodName), false);
    }
  } finally {
    fs.rmSync(tmpPy, { recursive: true, force: true });
  }
});

test('17. AUD-387 & AUD-388 regressions: run-webapp-dogfood forbids shell:true fallback and blocks trailing-dot/IPv6 metadata SSRF', async () => {
  // AUD-387: never fall back to shell:true on ENOENT/EINVAL and keep shell:false when invoking agent-browser
  const enoentCalls = [];
  await runWebappDogfoodAudit({
    target: 'https://example.com/?a=1&calc',
    useAgentBrowser: true,
    spawnSyncImpl: (cmd, args, opts) => {
      enoentCalls.push({ cmd, args, shell: opts?.shell });
      return { error: Object.assign(new Error('ENOENT'), { code: 'ENOENT' }), status: null, stdout: '', stderr: '' };
    },
    fetchImpl: async () => ({ ok: true, status: 200, text: async () => '<button id="ok">Go</button>' }),
  });
  assert.equal(enoentCalls.length, 1);
  assert.equal(enoentCalls[0].shell, false);

  const openCalls = [];
  const abRes = await runWebappDogfoodAudit({
    target: 'https://example.com/?a=1&calc',
    useAgentBrowser: true,
    spawnSyncImpl: (cmd, args, opts) => {
      openCalls.push({ cmd, args, shell: opts?.shell });
      if (args[0] === '--version') return { status: 0, stdout: '1.0.0', stderr: '' };
      if (args.includes('snapshot')) return { status: 0, stdout: JSON.stringify({ refs: [{ ref: '@e1', role: 'button', name: 'Go' }] }), stderr: '' };
      return { status: 0, stdout: '', stderr: '' };
    },
    fetchImpl: async () => ({ ok: true, status: 200, body: { cancel: async () => {} } }),
  });
  assert.equal(abRes.ok, true);
  assert.equal(abRes.engine, 'agent-browser');
  for (const c of openCalls) {
    assert.equal(c.shell, false, 'agent-browser must always run with shell:false');
  }
  const openCall = openCalls.find((c) => c.args.includes('open'));
  assert.ok(openCall && openCall.args[openCall.args.length - 1] === 'https://example.com/?a=1&calc');

  // AUD-388: block trailing dots, IPv4-compatible/NAT64/link-local IPv6, and SSRF redirects before agent-browser
  for (const ssrfUrl of [
    'http://metadata.google.internal./',
    'http://metadata.goog./',
    'http://[::169.254.169.254]/',
    'http://[::a9fe:a9fe]/',
    'http://[::ffff:169.254.169.254]/',
    'http://[64:ff9b::169.254.169.254]/',
    'http://[fe80::1]/',
    'http://0.0.0.0/',
    'http://[fd00:ec2::254]/',
    'http://100.100.100.200/',
  ]) {
    assert.equal(isAllowedDogfoodUrl(ssrfUrl), false, `Must block metadata SSRF URL: ${ssrfUrl}`);
    const blocked = await runWebappDogfoodAudit({ target: ssrfUrl, useAgentBrowser: false });
    assert.equal(blocked.ok, false);
    assert.equal(blocked.error, 'blocked_target_url');
  }

  for (const safeUrl of [
    'http://127.0.0.1:3000/',
    'http://localhost:8080/app',
    'http://[::1]:5173/',
    'http://192.168.1.10:3000/',
    'https://example.com/?a=1&b=2',
  ]) {
    assert.equal(isAllowedDogfoodUrl(safeUrl), true, `Must allow QA URL: ${safeUrl}`);
  }

  const browserSpawnOnRedirect = [];
  const redirectBlock = await runWebappDogfoodAudit({
    target: 'https://example.com/start',
    useAgentBrowser: true,
    spawnSyncImpl: (_cmd, args) => {
      browserSpawnOnRedirect.push(args);
      return { status: 0, stdout: '1.0.0', stderr: '' };
    },
    fetchImpl: async () => ({
      ok: false,
      status: 302,
      headers: { get: (k) => (k.toLowerCase() === 'location' ? 'http://metadata.google.internal./computeMetadata/v1/' : '') },
      body: { cancel: async () => {} },
    }),
  });
  assert.equal(redirectBlock.ok, false);
  assert.equal(redirectBlock.error, 'blocked_target_url');
  assert.equal(browserSpawnOnRedirect.some((a) => a.includes('open')), false, 'agent-browser open must never run on SSRF redirect');
});

test('14. AUD-288: skill-registry-bridge stages quarantine in nested slug dir without self-collision or FM_NAME_DIR_MISMATCH', async () => {
  const { quarantineAndAuditSkillCandidate, installQuarantinedSkill } = await import('../core/skill-registry-bridge.mjs');
  const tmpDir = makeTmpDir('skills-reg-288-');
  const cacheDir = path.join(tmpDir, '.cache');
  const targetSkillsDir = path.join(tmpDir, 'skills');
  const slug = 'schema-checker';
  const skillMd = [
    '---',
    `name: ${slug}`,
    'description: Validates OpenAPI and JSON schema payloads against local workspace contract fixtures. Use when checking API schemas.',
    '---',
    '# Schema Checker',
    '',
    '## Steps',
    '1. Read schema files from the active workspace.',
    '2. Validate required keys and emit structured diagnostics.',
  ].join('\n');

  try {
    fs.mkdirSync(path.join(targetSkillsDir, slug), { recursive: true });
    fs.writeFileSync(path.join(targetSkillsDir, slug, 'SKILL.md'), skillMd, 'utf8');

    const qa = quarantineAndAuditSkillCandidate({
      slug,
      skillMarkdown: skillMd,
      existingSkillsRoot: targetSkillsDir,
      cacheDir,
      lang: 'en',
    });
    assert.equal(qa.ok, true);
    assert.equal(qa.approved, true);
    assert.equal(path.basename(qa.quarantineDir), slug);
    assert.equal(qa.skillAudit?.findings?.some((f) => f.id === 'FM_NAME_DIR_MISMATCH'), false);
    assert.ok(qa.maxCollision < 0.55);

    const inst = installQuarantinedSkill({
      quarantineDir: qa.quarantineDir,
      slug,
      targetSkillsDir,
      existingSkillsRoot: targetSkillsDir,
      cacheDir,
      force: false,
      lang: 'en',
    });
    assert.equal(inst.ok, true);
    assert.equal(inst.installed, true);
    const qRoot = path.join(cacheDir, 'skill-quarantine');
    const leftover = fs.existsSync(qRoot) ? fs.readdirSync(qRoot) : [];
    assert.equal(leftover.length, 0);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});
