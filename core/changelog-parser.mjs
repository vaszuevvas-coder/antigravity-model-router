/**
 * @file changelog-parser.mjs
 * @description Zero-dependency Keep-a-Changelog parser for in-app "What's new" viewer.
 */

import { existsSync, readFileSync, statSync } from 'node:fs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { normalizeLang, pickLang, readActiveUiLanguage } from './i18n.mjs';
import { compareSemver, isAllowedGitHubUrl, parseSemver, readPluginMeta } from './plugin-updater.mjs';

function isSameChangelogVersion(a, b) {
  if (!a || !b) return false;
  if (a === b) return true;
  return Boolean(parseSemver(a) && parseSemver(b)) && compareSemver(a, b) === 0;
}

const _changelogMemCache = new Map();
const MAX_CHANGELOG_CACHE = 8;

const __dirname = dirname(fileURLToPath(import.meta.url));
const DEFAULT_PLUGIN_ROOT = join(__dirname, '..');

const BRACKETED_VERSION_HEADER_RE = /^##\s+\[([^\]]+)\](?:\s*[—–-]\s*(.+))?$/;
const VERSION_HEADER_RE = /^##\s+[vV]?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)(?:\s*[—–-]\s*(.+))?$/;
const LEADING_SEMVER_RE = /^[vV]?(\d+\.\d+\.\d+(?:-[0-9A-Za-z.-]+)?)/;

function parseVersionHeaderLine(trimmed = '') {
  const bracketed = BRACKETED_VERSION_HEADER_RE.exec(trimmed);
  if (bracketed) {
    const inner = bracketed[1].trim();
    const semMatch = LEADING_SEMVER_RE.exec(inner);
    if (!semMatch) return null;
    return {
      version: inner.replace(/^v(?=\d)/i, ''),
      semver: semMatch[1],
      date: bracketed[2] ? cleanChangelogInlineText(bracketed[2]) : '',
    };
  }
  const plain = VERSION_HEADER_RE.exec(trimmed);
  if (plain) {
    return {
      version: plain[1].trim(),
      semver: plain[1].trim(),
      date: plain[2] ? cleanChangelogInlineText(plain[2]) : '',
    };
  }
  return null;
}
const H2_HEADER_RE = /^##\s+/;
const SECTION_HEADER_RE = /^###\s+(.+)$/;
const TOP_BULLET_RE = /^-\s+(.+)$/;
const SUB_BULLET_RE = /^(?:\t|\s{2,})-\s+(.+)$/;
const REF_LINK_DEF_RE = /^\[[^\]]+\]:\s+(?:<[^>\r\n]+>|\S+)(?:\s+(?:"[^"\r\n]*"|'[^'\r\n]*'|\([^)\r\n]*\)))?$/;
const MD_LINK_RE = /\[([^\]]+)\]\(([^)]+)\)/g;

/**
 * Strips Markdown link targets while preserving inline code (`...`) and bold (`**...**`)
 * markers for safe DOM token rendering.
 * @param {string} [raw='']
 * @returns {string}
 */
export function cleanChangelogInlineText(raw = '') {
  if (typeof raw !== 'string' || !raw) return '';
  return raw
    .replace(MD_LINK_RE, '$1')
    .replace(/\s+/g, ' ')
    .trim();
}

function splitLeadAndBody(cleanText = '') {
  const s = String(cleanText || '').trim();
  if (!s) return { lead: '', text: '' };
  const m = /^\*\*((?:[^*]|\*(?!\*)|\*(?=\*\*(?:\s*:|\s|$)))+)\*\*\s*:\s*(.*)$/.exec(s);
  if (m) {
    const lead = cleanChangelogInlineText(m[1]).replace(/:\s*$/, '').trim();
    if (lead) {
      return {
        lead,
        text: cleanChangelogInlineText(m[2]),
      };
    }
  }
  const mNoColon = /^\*\*((?:[^*]|\*(?!\*)|\*(?=\*\*(?:\s*:|\s|$)))+)\*\*\s+(.+)$/.exec(s);
  if (mNoColon) {
    const lead = cleanChangelogInlineText(mNoColon[1]).replace(/:\s*$/, '').trim();
    if (lead) {
      return {
        lead,
        text: cleanChangelogInlineText(mNoColon[2]),
      };
    }
  }
  const mBoldColonOnly = /^\*\*((?:[^*]|\*(?!\*)|\*(?=\*\*(?:\s*:|\s|$)))+):\s*\*\*$/.exec(s);
  if (mBoldColonOnly) {
    const lead = cleanChangelogInlineText(mBoldColonOnly[1]).replace(/:\s*$/, '').trim();
    if (lead) {
      return { lead, text: '' };
    }
  }
  return { lead: '', text: s };
}

function cloneChangelogVersion(ver) {
  return {
    ...ver,
    sections: Array.isArray(ver?.sections)
      ? ver.sections.map((sec) => ({
          ...sec,
          items: Array.isArray(sec?.items)
            ? sec.items.map((it) => ({
                ...it,
                subitems: Array.isArray(it?.subitems) ? [...it.subitems] : [],
              }))
            : [],
        }))
      : [],
  };
}

function isPinnedGitHubReleaseUrl(rawUrl = '', expectedRepo = '') {
  if (!isAllowedGitHubUrl(rawUrl)) return false;
  const repoLower = typeof expectedRepo === 'string'
    ? expectedRepo.trim().replace(/^\/+|\/+$/g, '').toLowerCase()
    : '';
  if (!repoLower || !/^[a-z0-9_.-]+\/[a-z0-9_.-]+$/.test(repoLower)) return false;
  try {
    const u = new URL(rawUrl.trim());
    if (u.protocol !== 'https:' || u.username || u.password || u.port) return false;
    if (String(u.hostname || '').toLowerCase() !== 'github.com') return false;
    let decodedPath = '';
    try {
      decodedPath = decodeURIComponent(u.pathname || '');
    } catch {
      return false;
    }
    if (!decodedPath || decodedPath.includes('..') || decodedPath.includes('\\') || /[\x00-\x1f\x7f]/.test(decodedPath)) {
      return false;
    }
    const expectedPrefix = `/${repoLower}/releases/`;
    return (
      String(u.pathname || '').toLowerCase().startsWith(expectedPrefix) &&
      decodedPath.toLowerCase().startsWith(expectedPrefix)
    );
  } catch {
    return false;
  }
}

function parseReleaseNotesBody(notesText = '', fallbackTitle = 'Changes') {
  const rawLines = String(notesText || '').replace(/\r\n/g, '\n').split('\n');
  const sections = [];
  let curSection = null;

  const ensureSection = (title) => {
    if (!curSection) {
      curSection = { title: title || fallbackTitle, items: [] };
      sections.push(curSection);
    }
    return curSection;
  };

  for (const rawLine of rawLines) {
    const trimmed = rawLine.trim();
    if (!trimmed || trimmed === '---' || REF_LINK_DEF_RE.test(trimmed)) continue;
    const hMatch = /^#{2,4}\s+(.+)$/.exec(trimmed);
    if (hMatch) {
      curSection = { title: cleanChangelogInlineText(hMatch[1]), items: [] };
      sections.push(curSection);
      continue;
    }
    const bMatch = /^(?:[-*+]|•|\d+\.)\s+(.+)$/.exec(trimmed);
    if (bMatch) {
      const sec = ensureSection(fallbackTitle);
      const parsed = splitLeadAndBody(cleanChangelogInlineText(bMatch[1]));
      if (parsed.lead || parsed.text) {
        sec.items.push({ lead: parsed.lead, text: parsed.text, subitems: [] });
      }
      continue;
    }
    const sec = ensureSection(fallbackTitle);
    const cleaned = cleanChangelogInlineText(trimmed);
    if (cleaned) {
      sec.items.push({ lead: '', text: cleaned, subitems: [] });
    }
  }

  return sections.filter((s) => s.items.length > 0);
}

/**
 * Resolves the best-matching changelog file path for the requested UI language.
 * @param {string} pluginRoot
 * @param {'en'|'ru'} lang
 * @returns {{ path: string, fileName: string, lang: 'en'|'ru' }}
 */
export function resolveChangelogFilePath(pluginRoot, lang = 'en') {
  const targetLang = normalizeLang(lang, 'en');
  const candidates = targetLang === 'ru'
    ? [
        { fileName: 'CHANGELOG.ru.md', lang: 'ru' },
        { fileName: 'CHANGELOG.md', lang: 'en' },
      ]
    : [
        { fileName: 'CHANGELOG.md', lang: 'en' },
        { fileName: 'CHANGELOG.en.md', lang: 'en' },
        { fileName: 'CHANGELOG.ru.md', lang: 'ru' },
      ];
  for (const item of candidates) {
    const abs = join(pluginRoot, item.fileName);
    if (existsSync(abs)) {
      return { path: abs, fileName: item.fileName, lang: item.lang };
    }
  }
  return { path: '', fileName: '', lang: targetLang };
}

/**
 * Parses Keep-a-Changelog Markdown into structured versions, sections, and items.
 * @param {string} [markdownText='']
 * @param {{ lang?: 'en'|'ru' }} [options={}]
 * @returns {{ title: string, intro: string, versions: Array<object> }}
 */
export function parseChangelogMarkdown(markdownText = '', options = {}) {
  const lang = normalizeLang(options?.lang, 'en');
  const lines = String(markdownText || '').replace(/^\uFEFF/, '').replace(/\r\n/g, '\n').split('\n');
  let title = 'The Tunnel';
  const introParts = [];
  const versions = [];
  let curVersion = null;
  let curSection = null;
  let lastItem = null;
  let inIgnoredH2 = false;

  const finalizeItemCount = (ver) => {
    if (!ver) return;
    ver.sections = ver.sections.filter((sec) => Array.isArray(sec.items) && sec.items.length > 0);
    ver.itemCount = ver.sections.reduce(
      (sum, sec) => sum + sec.items.reduce((s2, it) => s2 + 1 + (Array.isArray(it.subitems) ? it.subitems.length : 0), 0),
      0
    );
  };

  for (const rawLine of lines) {
    const line = rawLine.replace(/\s+$/, '');
    const trimmed = line.trim();
    if (!trimmed || trimmed === '---' || REF_LINK_DEF_RE.test(trimmed)) continue;

    if (!curVersion && !inIgnoredH2 && versions.length === 0 && /^#\s+/.test(trimmed)) {
      title = cleanChangelogInlineText(trimmed.replace(/^#\s+/, ''));
      continue;
    }

    const verHeader = parseVersionHeaderLine(trimmed);
    if (verHeader) {
      finalizeItemCount(curVersion);
      inIgnoredH2 = false;
      curVersion = {
        version: verHeader.version,
        semver: verHeader.semver,
        date: verHeader.date,
        sections: [],
        itemCount: 0,
      };
      versions.push(curVersion);
      curSection = null;
      lastItem = null;
      continue;
    }

    if (H2_HEADER_RE.test(trimmed)) {
      finalizeItemCount(curVersion);
      curVersion = null;
      curSection = null;
      lastItem = null;
      inIgnoredH2 = true;
      continue;
    }

    if (!curVersion) {
      if (!inIgnoredH2) {
        const cleanedIntro = cleanChangelogInlineText(trimmed.replace(/^>\s*/, ''));
        if (cleanedIntro) introParts.push(cleanedIntro);
      }
      continue;
    }

    const secMatch = SECTION_HEADER_RE.exec(trimmed);
    if (secMatch) {
      curSection = {
        title: cleanChangelogInlineText(secMatch[1]),
        items: [],
      };
      curVersion.sections.push(curSection);
      lastItem = null;
      continue;
    }

    const subMatch = SUB_BULLET_RE.exec(line);
    if (subMatch && lastItem) {
      const subText = cleanChangelogInlineText(subMatch[1]);
      if (subText) lastItem.subitems.push(subText);
      continue;
    }

    const topMatch = TOP_BULLET_RE.exec(trimmed);
    if (topMatch) {
      if (!curSection) {
        curSection = { title: pickLang(lang, 'Изменения', 'Changes'), items: [] };
        curVersion.sections.push(curSection);
      }
      const parsed = splitLeadAndBody(cleanChangelogInlineText(topMatch[1]));
      lastItem = {
        lead: parsed.lead,
        text: parsed.text,
        subitems: [],
      };
      curSection.items.push(lastItem);
      continue;
    }

    const contText = cleanChangelogInlineText(trimmed);
    if (contText) {
      if (lastItem) {
        if (lastItem.subitems.length > 0) {
          const idx = lastItem.subitems.length - 1;
          lastItem.subitems[idx] = `${lastItem.subitems[idx]} ${contText}`.trim();
        } else {
          lastItem.text = lastItem.text ? `${lastItem.text} ${contText}` : contText;
        }
      } else if (curSection) {
        const parsed = splitLeadAndBody(contText);
        if (parsed.lead || parsed.text) {
          lastItem = {
            lead: parsed.lead,
            text: parsed.text,
            subitems: [],
          };
          curSection.items.push(lastItem);
        }
      }
    }
  }

  finalizeItemCount(curVersion);

  return {
    title,
    intro: introParts.join(' ').trim(),
    versions,
  };
}

/**
 * Loads localized CHANGELOG (`CHANGELOG.ru.md` or `CHANGELOG.md`) and optionally prepends an un-installed newer remote release.
 * @param {{ pluginRoot?: string, currentVersion?: string, remoteRelease?: object | null, lang?: string }} [options={}]
 */
export function loadPluginChangelog(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const root = resolve(
    typeof opts.pluginRoot === 'string' && opts.pluginRoot.trim()
      ? opts.pluginRoot.trim()
      : DEFAULT_PLUGIN_ROOT
  );
  const lang = normalizeLang(
    typeof opts.lang === 'string' && opts.lang.trim() ? opts.lang : readActiveUiLanguage(root),
    'en'
  );
  const meta = readPluginMeta(root);
  const resolvedCurrent = typeof opts.currentVersion === 'string' && opts.currentVersion.trim()
    ? opts.currentVersion.trim().replace(/^v/i, '')
    : meta.version;

  const resolvedFile = resolveChangelogFilePath(root, lang);
  if (!resolvedFile.path) {
    return {
      ok: true,
      lang,
      sourceFile: '',
      currentVersion: resolvedCurrent,
      repo: meta.repo,
      releaseUrl: `${meta.homepage}/releases`,
      totalVersions: 0,
      missingFile: true,
      versions: [],
    };
  }

  let rawMd = '';
  let parsed = null;
  let versions = null;
  try {
    const st = statSync(resolvedFile.path);
    const cacheKey = `${resolvedFile.path}|${lang}|${resolvedCurrent}|${meta.homepage}|${st.mtimeMs}|${st.size}`;
    const hit = _changelogMemCache.get(cacheKey);
    if (hit) {
      parsed = { title: hit.title, intro: hit.intro };
      versions = hit.versions.map(cloneChangelogVersion);
    } else {
      rawMd = readFileSync(resolvedFile.path, 'utf8');
      parsed = parseChangelogMarkdown(rawMd, { lang });
      versions = parsed.versions.map((v) => {
        const tagVer = v.semver || v.version;
        return {
          ...v,
          isCurrent: isSameChangelogVersion(tagVer, resolvedCurrent),
          isRemotePending: false,
          releaseUrl: `${meta.homepage}/releases/tag/v${tagVer}`,
        };
      });
      if (_changelogMemCache.size >= MAX_CHANGELOG_CACHE) {
        const firstKey = _changelogMemCache.keys().next().value;
        if (firstKey !== undefined) _changelogMemCache.delete(firstKey);
      }
      _changelogMemCache.set(cacheKey, {
        title: parsed.title,
        intro: parsed.intro,
        versions: versions.map(cloneChangelogVersion),
      });
    }
  } catch {
    try {
      rawMd = readFileSync(resolvedFile.path, 'utf8');
      parsed = parseChangelogMarkdown(rawMd, { lang });
      versions = parsed.versions.map((v) => {
        const tagVer = v.semver || v.version;
        return {
          ...v,
          isCurrent: isSameChangelogVersion(tagVer, resolvedCurrent),
          isRemotePending: false,
          releaseUrl: `${meta.homepage}/releases/tag/v${tagVer}`,
        };
      });
    } catch (readErr) {
      return {
        ok: false,
        lang,
        sourceFile: resolvedFile.fileName,
        currentVersion: resolvedCurrent,
        repo: meta.repo,
        releaseUrl: `${meta.homepage}/releases`,
        totalVersions: 0,
        missingFile: readErr?.code === 'ENOENT',
        error: readErr?.message || 'changelog_read_error',
        versions: [],
      };
    }
  }

  const remote = opts.remoteRelease && typeof opts.remoteRelease === 'object' ? opts.remoteRelease : null;
  const remoteVer = typeof remote?.latestVersion === 'string' ? remote.latestVersion.trim().replace(/^v/i, '') : '';
  const remoteSemver = remoteVer ? parseSemver(remoteVer) : null;
  const currentSemver = parseSemver(resolvedCurrent);
  const topLocalVer = versions[0]?.semver || versions[0]?.version || '0.0.0';
  const isEligibleRemoteUpdate = Boolean(
    remote &&
    remote.ok !== false &&
    remote.skipped !== true &&
    remote.updateAvailable !== false &&
    remoteSemver &&
    compareSemver(remoteVer, topLocalVer) > 0 &&
    (!currentSemver || compareSemver(remoteVer, resolvedCurrent) > 0)
  );
  if (isEligibleRemoteUpdate) {
    const parsedRemoteSections = parseReleaseNotesBody(
      remote.releaseNotes || '',
      pickLang(lang, 'Изменения', 'Changes')
    );
    const sections = parsedRemoteSections.length > 0
      ? parsedRemoteSections
      : [{
          title: pickLang(lang, 'Доступно обновление на GitHub', 'GitHub Update Available'),
          items: [{
            lead: pickLang(lang, `Версия v${remoteVer}`, `Version v${remoteVer}`),
            text: pickLang(
              lang,
              'Нажмите «Да, обновить» в верхнем баннере, чтобы установить новый релиз с сохранением настроек.',
              'Click "Yes, update" in the top banner to install the new release while keeping your settings.'
            ),
            subitems: [],
          }],
        }];
    const itemCount = sections.reduce((sum, sec) => sum + sec.items.length, 0);
    const publishedDate = typeof remote.publishedAt === 'string' && remote.publishedAt.trim()
      ? remote.publishedAt.trim().slice(0, 10)
      : '';
    const isCurrent = isSameChangelogVersion(remoteVer, resolvedCurrent);
    versions.unshift({
      version: remoteVer,
      semver: remoteSemver.version || remoteVer,
      date: publishedDate,
      sections,
      itemCount,
      isCurrent,
      isRemotePending: !isCurrent,
      releaseUrl: typeof remote.releaseUrl === 'string' && isPinnedGitHubReleaseUrl(remote.releaseUrl, meta.repo)
        ? remote.releaseUrl.trim()
        : `${meta.homepage}/releases/tag/v${remoteVer}`,
    });
  }

  return {
    ok: true,
    lang,
    sourceFile: resolvedFile.fileName,
    title: parsed.title,
    intro: parsed.intro,
    currentVersion: resolvedCurrent,
    repo: meta.repo,
    releaseUrl: `${meta.homepage}/releases`,
    totalVersions: versions.length,
    missingFile: false,
    versions,
  };
}
