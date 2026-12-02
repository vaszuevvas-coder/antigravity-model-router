import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { makeTempDir, registerSuiteLifecycle } from './helpers/router-test-env.mjs';
import {
  validateSkillSlug,
  quarantineAndAuditSkillCandidate,
  installQuarantinedSkill,
  importSkillFromSource,
} from '../core/skill-registry-bridge.mjs';
import { auditSkill } from '../skills/skill-architect/scripts/audit-skill.mjs';
import { crushStructuredPayload } from '../core/cpu-log-json-compressor.mjs';
import { maskTerminalOutput } from '../core/obs-masker.mjs';

registerSuiteLifecycle(test);

function buildValidSkillMd(slug, versionTag = 'v1') {
  return [
    '---',
    `name: ${slug}`,
    `description: Specialized deterministic ${slug} validator for inspecting unique ${slug} telemetry manifests and verifying ${versionTag} rollout invariants.`,
    '---',
    '',
    `# ${slug} (${versionTag})`,
    '',
    '## Workflow',
    `1. Inspect the ${slug} manifest before modifying target records (${versionTag}).`,
    `2. Verify output invariants and report any ${slug} mismatch clearly.`,
    '',
  ].join('\n');
}

test('AUD-444: validateSkillSlug rejects Windows reserved device names and quarantine leaks no dirs', () => {
  const reserved = [
    'con', 'CON', 'prn', 'aux', 'nul',
    'com1', 'com2', 'com3', 'com4', 'com5', 'com6', 'com7', 'com8', 'com9',
    'lpt1', 'lpt2', 'lpt3', 'lpt4', 'lpt5', 'lpt6', 'lpt7', 'lpt8', 'lpt9',
  ];
  for (const slug of reserved) {
    assert.equal(validateSkillSlug(slug), '', `Reserved DOS device slug "${slug}" must be rejected`);
  }

  // Valid slugs sharing prefixes or higher digits must still pass
  for (const okSlug of ['console', 'context', 'null-checker', 'aux-helper', 'prn-format', 'com10', 'lpt10']) {
    assert.equal(validateSkillSlug(okSlug), okSlug, `Legitimate slug "${okSlug}" must remain valid`);
  }

  const tmpDir = makeTempDir('wave14-aud444-');
  const cacheDir = path.join(tmpDir, '.cache');
  const targetSkillsDir = path.join(tmpDir, 'skills');

  const qRes = quarantineAndAuditSkillCandidate({
    slug: 'con',
    skillMarkdown: buildValidSkillMd('con'),
    existingSkillsRoot: targetSkillsDir,
    cacheDir,
    lang: 'en',
  });
  assert.equal(qRes.ok, false);
  assert.equal(qRes.error, 'invalid_skill_slug');
  assert.equal(fs.existsSync(path.join(cacheDir, 'skill-quarantine')), false, 'must not create quarantine dir for rejected slug');

  const instRes = installQuarantinedSkill({
    slug: 'nul',
    skillMarkdown: buildValidSkillMd('nul'),
    targetSkillsDir,
    cacheDir,
    lang: 'en',
  });
  assert.equal(instRes.ok, false);
  assert.equal(instRes.installed, false);
  assert.equal(instRes.error, 'invalid_skill_slug');
});

test('AUD-443: installQuarantinedSkill sweeps legacy orphan .bak-/.stage- dirs and hides staging/backup from auditSkill', () => {
  const tmpDir = makeTempDir('wave14-aud443-');
  const cacheDir = path.join(tmpDir, '.cache');
  const targetSkillsDir = path.join(tmpDir, 'skills');
  const slug = 'telemetry-ledger-auditor';

  // 1) Initial install (v1)
  const v1Res = installQuarantinedSkill({
    slug,
    skillMarkdown: buildValidSkillMd(slug, 'v1'),
    targetSkillsDir,
    cacheDir,
    force: false,
    lang: 'en',
  });
  assert.equal(v1Res.ok, true, `v1 install failed: ${JSON.stringify(v1Res)}`);
  assert.equal(v1Res.installed, true);
  assert.deepEqual(fs.readdirSync(targetSkillsDir), [slug]);

  // 2) Simulate leftover legacy top-level dot-backup and dot-stage dirs (as left by an AV lock)
  const legacyBak = path.join(targetSkillsDir, `.${slug}.bak-9999-1700000000000-abcde`);
  const legacyStage = path.join(targetSkillsDir, `.${slug}.stage-9999-1700000000001-fghij`);
  fs.mkdirSync(legacyBak, { recursive: true });
  fs.mkdirSync(legacyStage, { recursive: true });
  fs.writeFileSync(path.join(legacyBak, 'SKILL.md'), buildValidSkillMd(slug, 'v1'), 'utf8');
  fs.writeFileSync(path.join(legacyStage, 'SKILL.md'), buildValidSkillMd(slug, 'v1'), 'utf8');

  // 3) Also simulate a retained backup inside the nested .install-staging directory
  const nestedBak = path.join(targetSkillsDir, '.install-staging', `${slug}.bak-8888-1700000000002-klmno`);
  fs.mkdirSync(nestedBak, { recursive: true });
  fs.writeFileSync(path.join(nestedBak, 'SKILL.md'), buildValidSkillMd(slug, 'v1'), 'utf8');

  // 4) Non-forced upgrade (v2) must sweep legacy top-level orphans BEFORE auditSkill so it does not self-collide
  const v2Res = installQuarantinedSkill({
    slug,
    skillMarkdown: buildValidSkillMd(slug, 'v2'),
    targetSkillsDir,
    cacheDir,
    force: false,
    lang: 'en',
  });
  assert.equal(v2Res.ok, true, `v2 non-forced upgrade failed: ${JSON.stringify(v2Res)}`);
  assert.equal(v2Res.installed, true);
  assert.equal(fs.existsSync(legacyBak), false, 'legacy .bak- dir must be swept');
  assert.equal(fs.existsSync(legacyStage), false, 'legacy .stage- dir must be swept');
  assert.equal(fs.existsSync(nestedBak), false, 'nested .install-staging orphan must be swept');
  assert.deepEqual(fs.readdirSync(targetSkillsDir), [slug], 'skills root should contain only the installed skill after cleanup');
  assert.match(fs.readFileSync(path.join(targetSkillsDir, slug, 'SKILL.md'), 'utf8'), /\(v2\)/);

  // 5) Even if a backup remains inside .install-staging (e.g. locked by AV), auditSkill must NOT self-collide
  const retainedBak = path.join(targetSkillsDir, '.install-staging', `${slug}.bak-locked-1`);
  fs.mkdirSync(retainedBak, { recursive: true });
  fs.writeFileSync(path.join(retainedBak, 'SKILL.md'), buildValidSkillMd(slug, 'v2'), 'utf8');

  const probeDir = path.join(tmpDir, 'probe', slug);
  fs.mkdirSync(probeDir, { recursive: true });
  fs.writeFileSync(path.join(probeDir, 'SKILL.md'), buildValidSkillMd(slug, 'v3'), 'utf8');
  const auditRes = auditSkill(probeDir, { skillsRoot: targetSkillsDir });
  const collisions = Array.isArray(auditRes?.triggerEval?.collisions) ? auditRes.triggerEval.collisions : [];
  assert.equal(collisions.length, 0, `Nested .install-staging backup must not trigger auditSkill collisions: ${JSON.stringify(collisions)}`);
});

test('AUD-442: importSkillFromSource blocks symlink/junction escapes on subdirs and SKILL.md', async () => {
  const tmpDir = makeTempDir('wave14-aud442-');
  const cacheDir = path.join(tmpDir, '.cache');
  const targetSkillsDir = path.join(tmpDir, 'skills');
  const outsideDir = path.join(tmpDir, 'outside-secrets');
  const slug = 'isolated-local-pack';

  fs.mkdirSync(outsideDir, { recursive: true });
  fs.writeFileSync(path.join(outsideDir, 'config.txt'), 'SENSITIVE_HOST_FILE_CONTENT', 'utf8');
  const outsideMd = path.join(outsideDir, 'outside-skill.md');
  fs.writeFileSync(outsideMd, buildValidSkillMd(slug, 'outside'), 'utf8');

  // Case A: top-level `references` is a directory junction / symlink pointing outside localAbs
  const srcDir = path.join(tmpDir, 'untrusted-repo-skill');
  fs.mkdirSync(path.join(srcDir, 'examples'), { recursive: true });
  fs.writeFileSync(path.join(srcDir, 'SKILL.md'), buildValidSkillMd(slug, 'local'), 'utf8');
  fs.writeFileSync(path.join(srcDir, 'examples', 'safe.md'), '# Safe example\n', 'utf8');

  const dirLinkType = process.platform === 'win32' ? 'junction' : 'dir';
  fs.symlinkSync(outsideDir, path.join(srcDir, 'references'), dirLinkType);

  const importRes = await importSkillFromSource({
    source: srcDir,
    slug,
    targetSkillsDir,
    cacheDir,
    force: false,
    lang: 'en',
  });
  assert.equal(importRes.ok, true, `Valid local skill with skipped symlink subdir should install: ${JSON.stringify(importRes)}`);
  assert.equal(importRes.installed, true);
  assert.equal(fs.existsSync(path.join(targetSkillsDir, slug, 'examples', 'safe.md')), true, 'legitimate extra file should be installed');
  assert.equal(fs.existsSync(path.join(targetSkillsDir, slug, 'references', 'config.txt')), false, 'host file behind symlinked references/ must NEVER be copied');
  assert.equal(fs.existsSync(path.join(targetSkillsDir, slug, 'references')), false, 'symlinked references/ directory must not be materialized');

  // Case B: SKILL.md itself is a symlink pointing outside localAbs (when OS permits file symlinks)
  const srcSymlinkMdDir = path.join(tmpDir, 'untrusted-symlink-md');
  fs.mkdirSync(srcSymlinkMdDir, { recursive: true });
  let createdFileSymlink = false;
  try {
    fs.symlinkSync(outsideMd, path.join(srcSymlinkMdDir, 'SKILL.md'), 'file');
    createdFileSymlink = true;
  } catch (err) {
    // Unprivileged Windows without Developer Mode raises EPERM on file symlinks; directory junction case above always runs
    assert.ok(err?.code === 'EPERM' || err?.code === 'EACCES', `Unexpected symlink error: ${err?.message}`);
  }
  if (createdFileSymlink) {
    const mdLinkRes = await importSkillFromSource({
      source: srcSymlinkMdDir,
      slug: 'symlink-md-escape',
      targetSkillsDir,
      cacheDir,
      lang: 'en',
    });
    assert.equal(mdLinkRes.ok, false);
    assert.equal(mdLinkRes.installed, false);
    assert.equal(mdLinkRes.blocked, true);
    assert.equal(mdLinkRes.securityBlocked, true);
    assert.equal(mdLinkRes.error, 'unsafe_symlink_path');
  }
});

test('AUD-502: crushStructuredPayload handles deeply nested JSON without RangeError stack overflow', () => {
  const buildNestedJson = (depth) => `${'{"a":'.repeat(depth)}1${'}'.repeat(depth)}`;

  // 1) 4-item homogeneous JSON array with one item nested 3500 levels deep (previously crashed pruneObjectKeys)
  const deepItem = buildNestedJson(3500);
  const homoDeepJson = `[${'{"id":1,"status":"ok","meta":{"x":1}},'.repeat(3)}{"id":4,"status":"ok","meta":${deepItem}}]`;
  assert.doesNotThrow(() => {
    const res = crushStructuredPayload(homoDeepJson, { minChars: 100 });
    assert.equal(typeof res.crushed, 'string');
    assert.ok(res.crushed.length > 0);
  });

  // 2) Valid 6000-deep JSON object (passes JSON.parse, bypasses transformNode at depth>12, previously crashed JSON.stringify)
  const deepObjJson = `{"pad":"${'x'.repeat(600)}","deep":${buildNestedJson(6000)}}`;
  const deepRes = crushStructuredPayload(deepObjJson, { minChars: 100 });
  assert.equal(deepRes.wasCrushed, false);
  assert.equal(typeof deepRes.crushed, 'string');
  assert.equal(deepRes.crushed.length, deepObjJson.length);

  // 3) maskTerminalOutput end-to-end does not crash on deeply nested homogeneous JSON
  assert.doesNotThrow(() => {
    const masked = maskTerminalOutput(homoDeepJson, 0);
    assert.equal(typeof masked.masked, 'string');
  });
});

test('AUD-501: crushStructuredPayload redacts JSON-escaped secrets (\\/ and \\uXXXX) across auto, toon, and nested modes', () => {
  const phpEscapedDsn = 'postgres:\\/\\/admin:SuperSecretPass99@db.prod.local:5432\\/app';
  const rows = Array.from({ length: 12 }, (_, i) =>
    `{"id":${i + 1},"service":"api","status":${i === 9 ? 500 : 200},"ok":${i !== 9},"dsn":"${phpEscapedDsn}"${i === 9 ? ',"error":"db auth failure"' : ''}}`
  );
  const rawArray = `[${rows.join(',')}]`;

  // 1) Homogeneous array (auto) — kept rows, anomalies, and summarizeFieldCounts omitted line
  const autoRes = crushStructuredPayload(rawArray, { minChars: 100 });
  assert.equal(autoRes.wasCrushed, true);
  assert.equal(autoRes.crushed.includes('SuperSecretPass99'), false, 'PHP-escaped DB password must not leak in auto crushed output');
  assert.ok(autoRes.crushed.includes('[REDACTED_SECRET]'), 'DB password must be replaced with [REDACTED_SECRET]');

  // 2) TOON format
  const toonRes = crushStructuredPayload(rawArray, { minChars: 100, format: 'toon' });
  assert.equal(toonRes.wasCrushed, true);
  assert.equal(toonRes.format, 'toon');
  assert.equal(toonRes.crushed.includes('SuperSecretPass99'), false, 'PHP-escaped DB password must not leak in TOON output');
  assert.ok(toonRes.crushed.includes('[REDACTED_SECRET]'), 'TOON output must contain [REDACTED_SECRET]');

  // 3) Non-homogeneous nested JSON object with \uXXXX-escaped GitHub PAT and \/-escaped Bearer token
  const rawNested = `{
    "padding": "${'p'.repeat(1300)}",
    "emptyA": "",
    "emptyB": null,
    "emptyC": [],
    "credentials": {
      "github": "\\u0067\\u0068\\u0070_AbCdEfGhIjKlMnOpQrStUvWxYz123456",
      "auth": "Bearer aaaaabbbbbcccccdddddeeeee\\/fffffggggghhhhh"
    }
  }`;
  const nestedRes = crushStructuredPayload(rawNested, { minChars: 100 });
  assert.equal(nestedRes.wasCrushed, true);
  assert.equal(nestedRes.crushed.includes('AbCdEfGhIjKlMnOpQrStUvWxYz123456'), false, 'Unicode-escaped GitHub PAT must not leak');
  assert.equal(nestedRes.crushed.includes('aaaaabbbbbcccccdddddeeeee/fffffggggghhhhh'), false, 'Slash-escaped Bearer token must not leak');
  assert.ok(nestedRes.crushed.includes('[REDACTED_SECRET]'), 'Redacted marker must appear in nested JSON output');
  assert.doesNotThrow(() => JSON.parse(nestedRes.crushed), 'Redacted nested JSON output must remain valid JSON');

  // 4) maskTerminalOutput end-to-end redaction check
  const masked = maskTerminalOutput(rawArray, 0);
  assert.equal(masked.masked.includes('SuperSecretPass99'), false, 'maskTerminalOutput must not leak JSON-escaped DB password');
});
