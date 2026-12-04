import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import { makeTempDir, registerSuiteLifecycle } from './helpers/router-test-env.mjs';
import { loadPluginChangelog, parseChangelogMarkdown } from '../core/changelog-parser.mjs';

registerSuiteLifecycle(test);

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(__dirname, '..');

test('AUD-711: splitLeadAndBody parses bold-only parent bullets and strips trailing colons inside bold markers', () => {
  const md = [
    '# Changelog',
    '',
    '## [4.12.8] — 2026-12-03',
    '### Added',
    '- **Topic Heading (`abc1234`)**:',
    '  - Sub-bullet one',
    '- **Feature:** Description after inner colon',
    '- **Inner Only:**',
    '  - Nested detail',
    '- **Normal Lead**: Normal body',
  ].join('\n');

  const parsed = parseChangelogMarkdown(md, { lang: 'en' });
  assert.equal(parsed.versions.length, 1);
  const items = parsed.versions[0].sections[0].items;
  assert.equal(items.length, 4);

  assert.equal(items[0].lead, 'Topic Heading (`abc1234`)');
  assert.equal(items[0].text, '');
  assert.deepEqual(items[0].subitems, ['Sub-bullet one']);

  assert.equal(items[1].lead, 'Feature');
  assert.equal(items[1].text, 'Description after inner colon');

  assert.equal(items[2].lead, 'Inner Only');
  assert.equal(items[2].text, '');
  assert.deepEqual(items[2].subitems, ['Nested detail']);

  assert.equal(items[3].lead, 'Normal Lead');
  assert.equal(items[3].text, 'Normal body');

  // Verify real repository CHANGELOG.md & CHANGELOG.ru.md do not leak raw bold-colon parent headings into item.text
  for (const lang of ['en', 'ru']) {
    const repoChangelog = loadPluginChangelog({ pluginRoot: REPO_ROOT, lang });
    assert.equal(repoChangelog.ok, true);
    const firstItem = repoChangelog.versions[0].sections[0].items[0];
    assert.ok(firstItem.lead.length > 0, `Top-level bold-only parent bullet in ${lang} changelog must populate lead`);
    assert.equal(firstItem.text.startsWith('**'), false, 'item.text must not retain raw **...**: markup');
    assert.equal(firstItem.lead.endsWith(':'), false, 'item.lead must not retain a trailing colon');
    const leakedBoldParents = repoChangelog.versions
      .flatMap((v) => v.sections)
      .flatMap((s) => s.items)
      .filter((i) => i.text.startsWith('**'));
    assert.equal(leakedBoldParents.length, 0, `No top-level bold parent bullet in ${lang} changelog should leak ** into item.text`);
  }

  // Verify GitHub release notes with colon inside bold markers do not produce double colons
  const tmpRoot = makeTempDir('amr-aud711-remote-');
  fs.writeFileSync(
    path.join(tmpRoot, 'plugin.json'),
    JSON.stringify({ name: 'demo', version: '4.12.0', repository: 'https://github.com/owner/demo' }),
    'utf8'
  );
  fs.writeFileSync(path.join(tmpRoot, 'CHANGELOG.md'), '# Changelog\n\n## [4.12.0]\n### Fixed\n- Base\n', 'utf8');
  const loaded = loadPluginChangelog({
    pluginRoot: tmpRoot,
    lang: 'en',
    currentVersion: '4.12.0',
    remoteRelease: {
      ok: true,
      updateAvailable: true,
      latestVersion: '4.13.0',
      releaseNotes: '### Added\n- **GitHub Feature:** Shipped cleanly\n',
    },
  });
  assert.equal(loaded.versions[0].sections[0].items[0].lead, 'GitHub Feature');
  assert.equal(loaded.versions[0].sections[0].items[0].text, 'Shipped cleanly');

  // Critic regression: multi-bold bullets with punctuation after closing ** must not swallow ** into item.lead
  const multiBoldMd = [
    '# Changelog',
    '',
    '## [4.12.8] — 2026-12-03',
    '### Changed',
    '- **foo**, **bar** baz',
    '- **A**, **B**: desc',
    '- **v1**/**v2**: dual support',
    "- **foo**'s **bar**: baz",
    '- **Cross-Step *ACON* & *RepairKV***:',
    '  - Nested italic-ending bold lead still works',
  ].join('\n');
  const multiBoldParsed = parseChangelogMarkdown(multiBoldMd, { lang: 'en' });
  const mbItems = multiBoldParsed.versions[0].sections[0].items;
  assert.equal(mbItems.length, 5);
  assert.deepEqual(mbItems[0], { lead: '', text: '**foo**, **bar** baz', subitems: [] });
  assert.deepEqual(mbItems[1], { lead: '', text: '**A**, **B**: desc', subitems: [] });
  assert.deepEqual(mbItems[2], { lead: '', text: '**v1**/**v2**: dual support', subitems: [] });
  assert.deepEqual(mbItems[3], { lead: '', text: "**foo**'s **bar**: baz", subitems: [] });
  assert.deepEqual(mbItems[4], {
    lead: 'Cross-Step *ACON* & *RepairKV*',
    text: '',
    subitems: ['Nested italic-ending bold lead still works'],
  });
});

test('AUD-713: parseChangelogMarkdown handles reference links, non-semver H2, uppercase V, tab sub-bullets, and section prose/empty sections', () => {
  const md = [
    '# Changelog',
    '',
    'Intro summary line.',
    '',
    '## [Unreleased]',
    '### Added',
    '- Unreleased draft item',
    '',
    '## [V4.12.2] — 2026-12-01',
    '### Security',
    'Upgraded dependencies to mitigate CVE-2026-1234.',
    '### Empty Section',
    '### Fixed',
    '- **Parser**: fixed edge cases',
    '\t- Tab-indented sub-bullet',
    '',
    '## Migration Notes',
    '### Manual Steps',
    '- Unrelated migration bullet that must not merge into 4.12.2',
    '',
    '## V4.12.1 - 2026-11-30',
    '### Changed',
    '- Last item in file',
    '',
    '[unreleased]: https://github.com/example/repo/compare/v4.12.2...HEAD',
    '[4.12.2]: https://github.com/example/repo/compare/v4.12.1...v4.12.2',
    '[4.12.1]: https://github.com/example/repo/releases/tag/v4.12.1',
  ].join('\n');

  const parsed = parseChangelogMarkdown(md, { lang: 'en' });

  assert.equal(parsed.intro, 'Intro summary line.');
  assert.equal(parsed.versions.length, 2, 'Only semver H2 headings should become versions');

  const v4122 = parsed.versions[0];
  assert.equal(v4122.version, '4.12.2');
  assert.equal(v4122.semver, '4.12.2');
  assert.equal(v4122.date, '2026-12-01');
  assert.deepEqual(
    v4122.sections.map((s) => s.title),
    ['Security', 'Fixed'],
    'Prose section must be preserved and empty section must be filtered out'
  );
  assert.equal(v4122.sections[0].items.length, 1);
  assert.equal(v4122.sections[0].items[0].text, 'Upgraded dependencies to mitigate CVE-2026-1234.');
  assert.equal(v4122.sections[1].items.length, 1, 'Migration Notes bullets must not merge into 4.12.2');
  assert.equal(v4122.sections[1].items[0].lead, 'Parser');
  assert.equal(v4122.sections[1].items[0].text, 'fixed edge cases');
  assert.deepEqual(v4122.sections[1].items[0].subitems, ['Tab-indented sub-bullet']);
  assert.equal(v4122.itemCount, 3);

  const v4121 = parsed.versions[1];
  assert.equal(v4121.version, '4.12.1');
  assert.equal(v4121.semver, '4.12.1');
  assert.equal(v4121.date, '2026-11-30');
  assert.equal(v4121.sections.length, 1);
  assert.equal(v4121.sections[0].items.length, 1);
  assert.equal(
    v4121.sections[0].items[0].text,
    'Last item in file',
    'Reference-link definitions must not be concatenated onto the last version item'
  );

  // Critic regression: [Tag]: multi-word prose must NOT be dropped as a reference-link definition,
  // while CommonMark reference-link definitions (with optional quoted/paren title or <url>) ARE skipped.
  const proseTagMd = [
    '# Changelog',
    '',
    '## [4.12.3] — 2026-12-02',
    '### Security',
    '[Security]: Upgraded dependencies to mitigate CVE-2026-1234.',
    '### Notes',
    '[Note]: Restart required after upgrading.',
    '',
    '[4.12.3]: https://github.com/example/repo/releases/tag/v4.12.3 "Release v4.12.3"',
    '[docs]: <https://example.com/docs/v4> (Docs)',
  ].join('\n');
  const proseTagParsed = parseChangelogMarkdown(proseTagMd, { lang: 'en' });
  assert.equal(proseTagParsed.versions.length, 1);
  assert.deepEqual(
    proseTagParsed.versions[0].sections.map((s) => s.title),
    ['Security', 'Notes']
  );
  assert.equal(
    proseTagParsed.versions[0].sections[0].items[0].text,
    '[Security]: Upgraded dependencies to mitigate CVE-2026-1234.'
  );
  assert.equal(
    proseTagParsed.versions[0].sections[1].items[0].text,
    '[Note]: Restart required after upgrading.'
  );

  // Also verify [Tag]: multi-word prose is preserved in parseReleaseNotesBody (via remoteRelease)
  const notesRoot = makeTempDir('amr-aud713-notes-');
  fs.writeFileSync(
    path.join(notesRoot, 'plugin.json'),
    JSON.stringify({ name: 'demo', version: '4.12.0', repository: 'https://github.com/owner/demo' }),
    'utf8'
  );
  fs.writeFileSync(path.join(notesRoot, 'CHANGELOG.md'), '# Changelog\n\n## [4.12.0]\n### Fixed\n- Base\n', 'utf8');
  const remoteProse = loadPluginChangelog({
    pluginRoot: notesRoot,
    lang: 'en',
    currentVersion: '4.12.0',
    remoteRelease: {
      ok: true,
      updateAvailable: true,
      latestVersion: '4.13.0',
      releaseNotes: [
        '### Security',
        '[Note]: Restart required after update.',
        '[4.13.0]: https://github.com/owner/demo/releases/tag/v4.13.0',
      ].join('\n'),
    },
  });
  assert.equal(remoteProse.versions[0].sections[0].items.length, 1);
  assert.equal(remoteProse.versions[0].sections[0].items[0].text, '[Note]: Restart required after update.');
});

test('AUD-712: _changelogMemCache keys by meta.homepage and deep-clones nested sections/items/subitems', () => {
  const root = makeTempDir('amr-aud712-cache-');
  const pluginJsonPath = path.join(root, 'plugin.json');
  const changelogPath = path.join(root, 'CHANGELOG.md');

  fs.writeFileSync(
    pluginJsonPath,
    JSON.stringify({
      name: 'demo-plugin',
      version: '1.0.0',
      repository: 'https://github.com/org-one/repo-alpha',
    }),
    'utf8'
  );
  fs.writeFileSync(
    changelogPath,
    '# Changelog\n\n## [1.0.0] — 2026-12-01\n### Added\n- **Core**: initial release\n  - Detail A\n',
    'utf8'
  );

  const first = loadPluginChangelog({ pluginRoot: root, lang: 'en', currentVersion: '1.0.0' });
  assert.equal(first.ok, true);
  assert.equal(first.versions[0].releaseUrl, 'https://github.com/org-one/repo-alpha/releases/tag/v1.0.0');

  // Mutate returned nested structures aggressively to test cache isolation
  first.versions[0].sections[0].title = 'MUTATED_SECTION';
  first.versions[0].sections[0].items[0].lead = 'MUTATED_LEAD';
  first.versions[0].sections[0].items[0].subitems.push('MUTATED_SUBITEM');
  first.versions[0].sections.push({ title: 'INJECTED', items: [] });

  const second = loadPluginChangelog({ pluginRoot: root, lang: 'en', currentVersion: '1.0.0' });
  assert.equal(second.versions[0].sections.length, 1);
  assert.equal(second.versions[0].sections[0].title, 'Added');
  assert.equal(second.versions[0].sections[0].items[0].lead, 'Core');
  assert.deepEqual(second.versions[0].sections[0].items[0].subitems, ['Detail A']);

  // Now change repository URL in plugin.json WITHOUT touching CHANGELOG.md
  fs.writeFileSync(
    pluginJsonPath,
    JSON.stringify({
      name: 'demo-plugin',
      version: '1.0.0',
      repository: 'https://github.com/org-two/repo-beta',
    }),
    'utf8'
  );

  const afterRepoChange = loadPluginChangelog({ pluginRoot: root, lang: 'en', currentVersion: '1.0.0' });
  assert.equal(afterRepoChange.repo, 'org-two/repo-beta');
  assert.equal(afterRepoChange.releaseUrl, 'https://github.com/org-two/repo-beta/releases');
  assert.equal(
    afterRepoChange.versions[0].releaseUrl,
    'https://github.com/org-two/repo-beta/releases/tag/v1.0.0',
    'Per-version releaseUrl must reflect updated meta.homepage even when CHANGELOG.md is unchanged'
  );
});

test('AUD-714: loadPluginChangelog pins remote.releaseUrl to github.com/<meta.repo>/releases/ and rejects spoofed or traversal URLs', () => {
  const root = makeTempDir('amr-aud714-url-');
  fs.writeFileSync(
    path.join(root, 'plugin.json'),
    JSON.stringify({
      name: 'pinned-plugin',
      version: '4.12.0',
      repository: 'https://github.com/trusted-org/trusted-repo',
    }),
    'utf8'
  );
  fs.writeFileSync(
    path.join(root, 'CHANGELOG.md'),
    '# Changelog\n\n## [4.12.0] — 2026-12-01\n### Fixed\n- Baseline\n',
    'utf8'
  );

  const expectedFallback = 'https://github.com/trusted-org/trusted-repo/releases/tag/v9.9.9';
  const badUrls = [
    'https://github.com/attacker/evil/releases/tag/v9.9.9',
    'https://raw.githubusercontent.com/attacker/evil/main/payload',
    'https://raw.githubusercontent.com/trusted-org/trusted-repo/releases/tag/v9.9.9',
    'https://github.com/trusted-org/trusted-repo-evil/releases/tag/v9.9.9',
    'https://github.com/trusted-org/trusted-repo/releases/tag/../../attacker/evil',
    'https://github.com/trusted-org/trusted-repo/releases/tag/%2e%2e/%2e%2e/attacker/evil',
    'https://user:pass@github.com/trusted-org/trusted-repo/releases/tag/v9.9.9',
    'https://github.com:8443/trusted-org/trusted-repo/releases/tag/v9.9.9',
    'http://github.com/trusted-org/trusted-repo/releases/tag/v9.9.9',
    'https://github.com/trusted-org/trusted-repo/blob/main/README.md',
  ];

  for (const badUrl of badUrls) {
    const res = loadPluginChangelog({
      pluginRoot: root,
      lang: 'en',
      currentVersion: '4.12.0',
      remoteRelease: {
        ok: true,
        updateAvailable: true,
        latestVersion: '9.9.9',
        releaseUrl: badUrl,
        releaseNotes: '### Added\n- Remote update\n',
      },
    });
    assert.equal(
      res.versions[0].releaseUrl,
      expectedFallback,
      `Unpinned or malicious releaseUrl must fall back to pinned repo tag URL: ${badUrl}`
    );
  }

  // Legitimate pinned GitHub release URL (including case-insensitive host/slug) must be accepted
  const validUrl = 'https://GITHUB.COM/Trusted-Org/Trusted-Repo/releases/tag/v9.9.9-rc.1';
  const goodRes = loadPluginChangelog({
    pluginRoot: root,
    lang: 'en',
    currentVersion: '4.12.0',
    remoteRelease: {
      ok: true,
      updateAvailable: true,
      latestVersion: '9.9.9',
      releaseUrl: validUrl,
      releaseNotes: '### Added\n- Remote update\n',
    },
  });
  assert.equal(goodRes.versions[0].releaseUrl, validUrl);
});
