/**
 * @file project-setup-recommender.mjs
 * @description Read-only stack analyzer & automation recommender (inspired by anthropics/claude-code-setup).
 * Reuses `collectAndDetectStack` in <50ms without external dependencies and suggests optimal hookProfile,
 * local skills, project hygiene artifacts, and external MCP integrations.
 */

import { existsSync, readFileSync, statSync } from 'node:fs';
import { homedir } from 'node:os';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { collectAndDetectStack, inspectBufferEncoding } from '../skills/deep-stress-auditor/scripts/lib/stack-detector.mjs';
import { normalizeLang } from './i18n.mjs';

const __dirname = dirname(fileURLToPath(import.meta.url));
const PLUGIN_ROOT = join(__dirname, '..');

function resolveCliScriptPath(...segments) {
  const installedRoot = join(homedir(), '.gemini', 'config', 'plugins', 'antigravity-model-router');
  const installedCand = join(installedRoot, ...segments);
  const localCand = join(PLUGIN_ROOT, ...segments);
  const chosen = existsSync(installedCand) ? installedCand : localCand;
  return /\s/.test(chosen) ? `"${chosen}"` : chosen;
}

function stripBom(raw = '') {
  return typeof raw === 'string' && raw.charCodeAt(0) === 0xfeff ? raw.slice(1) : raw;
}

const IGNORED_MANIFEST_DIR_RE =
  /(?:^|\/)(?:docs?|docs_src|examples?|tutorials?|playground|__fixtures__|test-fixtures|fixtures?|testdata)\//i;
const IGNORED_UI_DIR_RE =
  /(?:^|\/)(?:docs?|docs_src|examples?|tutorials?|playground|__fixtures__|test-fixtures|fixtures?|testdata|coverage|\.github|dist|build)\//i;

function readTextSafe(filePath, maxBytes = 128_000) {
  try {
    if (!filePath || !existsSync(filePath)) return '';
    const st = statSync(filePath);
    if (!st.isFile() || st.size === 0 || st.size > 2 * 1024 * 1024) return '';
    const buf = readFileSync(filePath);
    return stripBom(inspectBufferEncoding(buf).text).slice(0, maxBytes);
  } catch {
    return '';
  }
}

function isIgnoredManifestPath(rootDir, manifestPath) {
  const rel = rootDir
    ? relative(rootDir, manifestPath).replace(/\\/g, '/').toLowerCase()
    : String(manifestPath).replace(/\\/g, '/').toLowerCase();
  return IGNORED_MANIFEST_DIR_RE.test(rel);
}

function isActualTestFile(relPath = '') {
  const norm = String(relPath || '').replace(/\\/g, '/').toLowerCase();
  if (!norm) return false;
  if (/(?:^|\/)(?:playground|__fixtures__|test-fixtures|fixtures?|testdata)\//.test(norm)) {
    return false;
  }
  if (/(?:^|\/)(?:tests?|__tests__|specs?)\//.test(norm)) return true;
  if (/\.(?:test|spec)\.[^./]+$/.test(norm)) return true;
  if (/(?:^|\/)test_[^/]+\.py$/.test(norm)) return true;
  if (/_test\.(?:go|py|rs)$/.test(norm)) return true;
  return false;
}

function stripTomlLineComment(line) {
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  for (let i = 0; i < line.length; i++) {
    const ch = line[i];
    if (inDouble) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inDouble = false;
    } else if (inSingle) {
      if (ch === "'") inSingle = false;
    } else if (ch === '"') {
      inDouble = true;
    } else if (ch === "'") {
      inSingle = true;
    } else if (ch === '#') {
      return line.slice(0, i);
    }
  }
  return line;
}

function deltaBracketBalance(str) {
  let inSingle = false;
  let inDouble = false;
  let escaped = false;
  let delta = 0;
  for (let i = 0; i < str.length; i++) {
    const ch = str[i];
    if (inDouble) {
      if (escaped) escaped = false;
      else if (ch === '\\') escaped = true;
      else if (ch === '"') inDouble = false;
    } else if (inSingle) {
      if (ch === "'") inSingle = false;
    } else if (ch === '"') {
      inDouble = true;
    } else if (ch === "'") {
      inSingle = true;
    } else if (ch === '[' || ch === '{') {
      delta++;
    } else if (ch === ']' || ch === '}') {
      delta--;
    }
  }
  return delta;
}

function extractTomlDependencyText(rawText) {
  const out = [];
  let inDepSection = false;
  let depValueBalance = 0;
  let tripleQuote = '';
  for (const rawLine of String(rawText || '').split(/\r?\n/)) {
    if (tripleQuote) {
      if (rawLine.includes(tripleQuote)) tripleQuote = '';
      continue;
    }
    const line = stripTomlLineComment(rawLine).trim();
    if (!line) continue;
    const tqMatch = line.match(/("""|''')/);
    if (tqMatch) {
      const delim = tqMatch[1];
      const firstIdx = line.indexOf(delim);
      if (line.indexOf(delim, firstIdx + 3) === -1) {
        tripleQuote = delim;
        continue;
      }
    }
    const secMatch = line.match(/^\[{1,2}\s*([^\]]+?)\s*\]{1,2}$/);
    if (secMatch) {
      depValueBalance = 0;
      const secName = secMatch[1].trim().toLowerCase();
      inDepSection =
        secName === 'dependency-groups' ||
        /(?:^|\.)(?:dev-|build-|optional-|extra-)?dependencies$/.test(secName);
      const subPkgMatch = secName.match(/(?:^|\.)(?:dev-|build-|optional-|extra-)?dependencies\.([^.\]]+)$/);
      if (subPkgMatch) {
        inDepSection = true;
        out.push(subPkgMatch[1].replace(/^["']|["']$/g, ''));
      }
      continue;
    }
    if (inDepSection) {
      out.push(line);
      continue;
    }
    if (depValueBalance > 0) {
      out.push(line);
      depValueBalance = Math.max(0, depValueBalance + deltaBracketBalance(line));
      continue;
    }
    const depKeyMatch = line.match(/^(?:dependencies|dev-dependencies|optional-dependencies|extra-dependencies)\s*=\s*(.*)$/i);
    if (depKeyMatch) {
      const rhs = depKeyMatch[1];
      out.push(rhs);
      depValueBalance = Math.max(0, deltaBracketBalance(rhs));
    }
  }
  return out.join('\n');
}

function extractRequirementsText(rawText) {
  const out = [];
  for (const rawLine of String(rawText || '').split(/\r?\n/)) {
    const noComment = rawLine.includes('://')
      ? rawLine.replace(/(?:^|\s)#.*$/, '')
      : rawLine.replace(/#.*$/, '');
    const line = noComment.trim();
    if (!line) continue;
    if (/^-(?:-?[rc]|-?(?:index-url|extra-index-url|find-links|trusted-host|constraint|requirement))\b/i.test(line)) {
      continue;
    }
    out.push(line);
  }
  return out.join('\n');
}

function extractGoModDependencyText(rawText) {
  const out = [];
  let inRequireBlock = false;
  for (const rawLine of String(rawText || '').split(/\r?\n/)) {
    const line = rawLine.replace(/\/\/.*$/, '').trim();
    if (!line) continue;
    if (!inRequireBlock) {
      const blockStart = line.match(/^require\s*\((.*)$/);
      if (blockStart) {
        const rest = blockStart[1];
        const closeIdx = rest.indexOf(')');
        if (closeIdx >= 0) {
          const inner = rest.slice(0, closeIdx).trim();
          if (inner) out.push(inner);
        } else {
          if (rest.trim()) out.push(rest.trim());
          inRequireBlock = true;
        }
        continue;
      }
      const singleReq = line.match(/^require\s+(.+)$/);
      if (singleReq) out.push(singleReq[1].trim());
    } else {
      const closeIdx = line.indexOf(')');
      if (closeIdx >= 0) {
        const before = line.slice(0, closeIdx).trim();
        if (before) out.push(before);
        inRequireBlock = false;
      } else {
        out.push(line);
      }
    }
  }
  return out.join('\n');
}

function collectDependencySignals(stackRes) {
  const deps = new Set();
  const addPkgDeps = (pkg) => {
    if (!pkg || typeof pkg !== 'object') return;
    for (const group of [pkg.dependencies, pkg.devDependencies, pkg.peerDependencies]) {
      if (group && typeof group === 'object') {
        for (const key of Object.keys(group)) {
          deps.add(key.toLowerCase());
        }
      }
    }
  };
  addPkgDeps(stackRes?.rootPkg);
  const manifests = stackRes?.manifests || {};
  let subChecked = 0;
  for (const pkgPath of manifests.packageJsonPaths || []) {
    if (subChecked >= 25) break;
    if (stackRes?.rootDir && resolve(pkgPath) === join(stackRes.rootDir, 'package.json')) continue;
    if (isIgnoredManifestPath(stackRes?.rootDir, pkgPath)) continue;
    subChecked++;
    try {
      if (statSync(pkgPath).size > 2 * 1024 * 1024) continue;
      const txt = stripBom(inspectBufferEncoding(readFileSync(pkgPath)).text);
      if (txt) addPkgDeps(JSON.parse(txt));
    } catch {}
  }
  const nonJsTokens = ['playwright', 'posthog', 'pytest', 'fastapi', 'django', 'flask', 'sqlalchemy', 'prisma', 'supabase'];
  const nonJsGroups = [
    { paths: manifests.pyprojectPaths || [], kind: 'toml' },
    { paths: manifests.cargoTomlPaths || [], kind: 'toml' },
    { paths: manifests.requirementsPaths || [], kind: 'requirements' },
    { paths: manifests.goModPaths || [], kind: 'gomod' },
  ];
  for (const group of nonJsGroups) {
    let checked = 0;
    for (const p of group.paths) {
      if (checked >= 25) break;
      if (isIgnoredManifestPath(stackRes?.rootDir, p)) continue;
      checked++;
      const raw = readTextSafe(p, 64_000);
      if (!raw) continue;
      const scoped = (
        group.kind === 'toml'
          ? extractTomlDependencyText(raw)
          : group.kind === 'gomod'
            ? extractGoModDependencyText(raw)
            : extractRequirementsText(raw)
      ).toLowerCase();
      if (!scoped) continue;
      const prefixClass = group.kind === 'gomod' ? '[\\s"\',=\\[<\\/]' : '[\\s"\',=\\[<]';
      for (const token of nonJsTokens) {
        if (new RegExp(`(?:^|${prefixClass})${token}\\b`).test(scoped)) deps.add(token);
      }
    }
  }
  return deps;
}

/**
 * Analyzes a workspace read-only and returns tailored automation recommendations.
 * @param {{ workspaceRoot?: string, currentState?: object|null, maxFiles?: number, env?: object }} [options={}]
 */
export function recommendProjectSetup(opts = {}) {
  const {
    workspaceRoot = process.cwd(),
    currentState = null,
    maxFiles = 1200,
    env = process.env,
    lang: explicitLang = '',
  } = opts && typeof opts === 'object' && !Array.isArray(opts) ? opts : {};
  const resolvedLang = normalizeLang(explicitLang || currentState?.uiLanguage, 'ru');
  const isEnSetup = resolvedLang === 'en';
  const absRoot = resolve(workspaceRoot || process.cwd());
  if (!existsSync(absRoot)) {
    return { ok: false, error: 'workspace_not_found', workspaceRoot: absRoot };
  }
  try {
    if (!statSync(absRoot).isDirectory()) {
      return { ok: false, error: 'workspace_not_directory', workspaceRoot: absRoot };
    }
  } catch {
    return { ok: false, error: 'workspace_not_found', workspaceRoot: absRoot };
  }

  const scan = collectAndDetectStack(absRoot, {
    maxDepth: 6,
    maxFiles: Math.max(50, Number(maxFiles) || 1200),
    maxBytesPerFile: 512_000,
    skipFileText: true,
  });

  const stack = scan.stack || { languages: [], traits: [], frameworks: [], totalFiles: 0 };
  const files = Array.isArray(scan.files) ? scan.files : [];
  const deps = collectDependencySignals(scan);
  const langSet = new Set(stack.languages || []);
  const fwSet = new Set(stack.frameworks || []);
  const traitSet = new Set(stack.traits || []);

  const rawTestScript = typeof scan.rootPkg?.scripts?.test === 'string' ? scan.rootPkg.scripts.test.trim() : '';
  const hasRealTestScript = Boolean(rawTestScript) && !/no test specified/i.test(rawTestScript);
  const hasTests = files.some((f) => isActualTestFile(f.relPath)) || hasRealTestScript || deps.has('pytest');
  const nonDocUiFiles = files.filter(
    (f) =>
      /\.(?:css|scss|html?|jsx|tsx|vue|svelte)$/i.test(f.relPath || '') &&
      !IGNORED_UI_DIR_RE.test(f.relPath || '')
  );
  const backendFilesCount = files.filter((f) => /\.(?:go|py|rs|java|c|cpp|h|hpp)$/i.test(f.relPath || '')).length;
  const hasExplicitUiFramework =
    nonDocUiFiles.some((f) => /\.[jt]sx$/i.test(f.relPath || '')) ||
    fwSet.has('react') ||
    fwSet.has('next') ||
    fwSet.has('vue') ||
    fwSet.has('svelte') ||
    deps.has('tailwindcss') ||
    deps.has('vite') ||
    Boolean(scan.rootPkg?.dependencies?.react || scan.rootPkg?.dependencies?.vue || scan.rootPkg?.dependencies?.svelte);
  const hasFrontend =
    hasExplicitUiFramework ||
    (nonDocUiFiles.length >= 2 && (backendFilesCount < 50 || nonDocUiFiles.length * 10 >= files.length)) ||
    (traitSet.has('browser') && nonDocUiFiles.length >= 1 && backendFilesCount < 40);

  const hasTypedOrSystemsLang =
    langSet.has('typescript') || langSet.has('rust') || langSet.has('go') || langSet.has('c_cpp') || langSet.has('java');
  const hasEnvFiles =
    files.some(
      (f) =>
        /(?:^|\/)\.env(?:\.|$)/i.test(f.relPath || '') &&
        !/(?:^|\/)\.env\.(?:example|sample|template|dist)$/i.test(f.relPath || '')
    ) ||
    existsSync(join(absRoot, '.env')) ||
    existsSync(join(absRoot, '.env.local'));

  const hasDesignMd = existsSync(join(absRoot, 'DESIGN.md'));
  const hasGatesMd = existsSync(join(absRoot, 'GATES.md'));
  const hasAgentIgnore = existsSync(join(absRoot, '.agentignore'));
  const hasSonar = existsSync(join(absRoot, 'sonar-project.properties'));

  let recommendedHookProfile = 'standard';
  let hookProfileReasonRu = 'Сбалансированный профиль для повседневной разработки и проверок после правок.';
  let hookProfileReasonEn = 'Balanced profile for daily development and post-edit verification.';
  if (stack.totalFiles <= 8 && !hasTests && !hasTypedOrSystemsLang) {
    recommendedHookProfile = 'minimal';
    hookProfileReasonRu = 'Небольшой проект или набор скриптов без тяжёлых связей — достаточно лёгких защитных хуков.';
    hookProfileReasonEn = 'Small script/project with few dependencies — lightweight guard hooks are sufficient.';
  } else if (hasTypedOrSystemsLang || (hasTests && stack.totalFiles >= 45) || langSet.has('ci_container')) {
    recommendedHookProfile = 'strict';
    hookProfileReasonRu = 'Типизированный или крупный проект с тестами — строгий профиль гарантирует LSP, каскад-проверку и защиту конфигов.';
    hookProfileReasonEn = 'Typed or large tested codebase — strict profile enforces LSP checks, cascade audits, and config protection.';
  }

  const recommendedToggles = {
    lspBridgeEnabled: langSet.has('typescript') || langSet.has('javascript') || langSet.has('python') || langSet.has('go') || langSet.has('rust'),
    testImpactVerify: hasTests,
    uiDesignPreviewGate: hasFrontend,
    configProtection: (scan.manifests?.tsconfigPaths?.length || 0) > 0 || (scan.manifests?.biomeJsonPaths?.length || 0) > 0 || existsSync(join(absRoot, '.eslintrc.json')),
    completionGates: stack.totalFiles >= 5,
  };

  const recommendedLocalSkills = [];
  const addSkill = (slug, reasonRu, reasonEn) => {
    if (!recommendedLocalSkills.some((s) => s.slug === slug)) {
      recommendedLocalSkills.push({ slug, reasonRu, reasonEn: reasonEn || reasonRu });
    }
  };

  if (hasFrontend) {
    addSkill(
      'ui-ux-design-system',
      'Обнаружен веб-интерфейс/CSS/JSX — пригодится DESIGN.md, матрица палитр и проверка UI audit-ui.',
      'Web UI/CSS/JSX detected — DESIGN.md tokens, palette matrix, and audit-ui checks are recommended.'
    );
  }
  if (deps.has('playwright') || deps.has('@playwright/test')) {
    addSkill(
      'playwright-cli',
      'Обнаружен Playwright — доступен CLI-запуск браузерных E2E-тестов и сетевых моков.',
      'Playwright detected — CLI-driven browser E2E testing and route mocking are available.'
    );
  }
  if (stack.totalFiles >= 12) {
    addSkill(
      'deep-stress-auditor',
      'Многомодульный проект — полезен периодический прогон стресс-аудита и Blast Radius.',
      'Multi-module repository — periodic stress audit and Blast Radius checks are recommended.'
    );
  }
  if (stack.totalFiles >= 20 && (langSet.has('javascript') || langSet.has('typescript') || langSet.has('python'))) {
    addSkill(
      'ast-codemod-refactor',
      'Крупная кодовая база — массовое переименование безопаснее выполнять через run-codemod с откатом.',
      'Large codebase — run bulk renames safely via run-codemod with rollback snapshots.'
    );
  }

  const projectHygieneSuggestions = [];
  if (hasEnvFiles && !hasAgentIgnore) {
    projectHygieneSuggestions.push({
      kind: 'agentignore',
      titleRu: 'Добавьте .agentignore для дополнительной изоляции .env и локальных секретов',
      titleEn: 'Add .agentignore to isolate .env and local secret files',
      command: `node -e "require('fs').writeFileSync('.agentignore','.env*\\nsecrets/\\n','utf8')"`,
    });
  }
  if (hasFrontend && !hasDesignMd) {
    const extractScript = resolveCliScriptPath('skills', 'ui-ux-design-system', 'scripts', 'extract-design-md.mjs');
    projectHygieneSuggestions.push({
      kind: 'design_md',
      titleRu: 'Сгенерируйте DESIGN.md прямо из существующего CSS/токенов проекта',
      titleEn: 'Generate DESIGN.md directly from existing CSS variables/tokens',
      command: `node ${extractScript} . --write`,
    });
  }
  if (stack.totalFiles >= 25 && !hasGatesMd) {
    const cliScript = resolveCliScriptPath('core', 'router-cli.mjs');
    projectHygieneSuggestions.push({
      kind: 'gates_md',
      titleRu: 'Для крупных задач можно создать журнал приёмки GATES.md (unlazy)',
      titleEn: 'Create a GATES.md acceptance gate checklist for large tasks',
      command: `node ${cliScript} gates init .`,
    });
  }
  if (currentState?.hookProfile && currentState.hookProfile !== recommendedHookProfile) {
    projectHygieneSuggestions.push({
      kind: 'hook_profile',
      titleRu: `Текущий профиль хуков (${currentState.hookProfile}) отличается от рекомендованного (${recommendedHookProfile})`,
      titleEn: `Current hook profile (${currentState.hookProfile}) differs from recommended (${recommendedHookProfile})`,
      command: '',
    });
  }

  const externalIntegrations = [];
  if (deps.has('playwright') || deps.has('@playwright/test')) {
    externalIntegrations.push({
      id: 'playwright',
      kind: 'cli_or_mcp',
      name: 'Playwright / Chrome DevTools',
      nameEn: 'Playwright / Chrome DevTools',
      reasonRu: 'В проекте найден Playwright — удобно гонять E2E и accessibility-снимки без раздувания контекста.',
      reasonEn: 'Playwright found in dependencies — great for E2E and accessibility snapshots without bloating context.',
      command: 'npx playwright test',
    });
  }
  if (deps.has('posthog') || deps.has('posthog-js') || deps.has('posthog-node')) {
    externalIntegrations.push({
      id: 'posthog',
      kind: 'mcp_or_plugin',
      name: 'PostHog AI Plugin / MCP',
      nameEn: 'PostHog AI Plugin / MCP',
      reasonRu: 'В зависимостях найден PostHog — можно подключить просмотр фиче-флагов и ошибок прямо из агента.',
      reasonEn: 'PostHog found in dependencies — inspect feature flags and error telemetry directly from the agent.',
      command: 'npx @posthog/wizard mcp add',
    });
  }
  if (
    fwSet.has('react') ||
    fwSet.has('next') ||
    deps.has('prisma') ||
    deps.has('@prisma/client') ||
    deps.has('@supabase/supabase-js') ||
    deps.has('supabase') ||
    deps.has('fastapi') ||
    deps.has('django') ||
    deps.has('flask') ||
    deps.has('sqlalchemy')
  ) {
    externalIntegrations.push({
      id: 'context7',
      kind: 'installed_mcp',
      name: 'Context7 MCP (уже установлен)',
      nameEn: 'Context7 MCP (already installed)',
      reasonRu: 'Найдены внешние фреймворки/ORM — проверяйте свежие API через Context7 перед написанием кода.',
      reasonEn: 'External frameworks/ORMs detected — verify up-to-date APIs via Context7 before coding.',
      command: '',
    });
  }
  if (hasSonar) {
    externalIntegrations.push({
      id: 'sonarqube',
      kind: 'installed_skill',
      name: 'SonarQube Skills (уже установлен)',
      nameEn: 'SonarQube Skills (already installed)',
      reasonRu: 'Найден sonar-project.properties — доступен авто-анализ Quality Gate и уязвимостей.',
      reasonEn: 'sonar-project.properties detected — Quality Gate and vulnerability analysis ready.',
      command: '',
    });
  }
  if (deps.has('@google/genai')) {
    externalIntegrations.push({
      id: 'gemini-api',
      kind: 'installed_skill',
      name: 'Gemini API Dev Skill (уже установлен)',
      nameEn: 'Gemini API Dev Skill (already installed)',
      reasonRu: 'Найден @google/genai — используйте актуальный Interactions API вместо устаревшего SDK.',
      reasonEn: '@google/genai detected — use the current Interactions API rather than legacy SDK patterns.',
      command: '',
    });
  }
  if (env?.FIRECRAWL_API_KEY) {
    externalIntegrations.push({
      id: 'firecrawl',
      kind: 'env_detected',
      name: 'Firecrawl API (ключ обнаружен)',
      nameEn: 'Firecrawl API (key detected)',
      reasonRu: 'Обнаружен FIRECRAWL_API_KEY — доступен импорт документации в чистый Markdown.',
      reasonEn: 'FIRECRAWL_API_KEY detected — documentation import to clean Markdown is available.',
      command: '',
    });
  }
  if (env?.PERPLEXITY_API_KEY) {
    externalIntegrations.push({
      id: 'perplexity',
      kind: 'env_detected',
      name: 'Perplexity MCP (ключ обнаружен)',
      nameEn: 'Perplexity MCP (key detected)',
      reasonRu: 'Обнаружен PERPLEXITY_API_KEY — доступен глубокий поиск с источниками через внешний MCP.',
      reasonEn: 'PERPLEXITY_API_KEY detected — grounded deep search is available via external MCP.',
      command: '',
    });
  }

  return {
    ok: true,
    workspaceRoot: absRoot,
    stack: {
      languages: stack.languages || [],
      frameworks: stack.frameworks || [],
      traits: stack.traits || [],
      totalFiles: stack.totalFiles || 0,
      hasTests,
      hasFrontend,
    },
    artifacts: {
      designMd: hasDesignMd,
      gatesMd: hasGatesMd,
      agentIgnore: hasAgentIgnore,
      sonarProps: hasSonar,
    },
    recommendedHookProfile,
    hookProfileReasonRu,
    hookProfileReasonEn,
    recommendedToggles,
    recommendedLocalSkills,
    projectHygieneSuggestions,
    externalIntegrations,
  };
}

/**
 * Formats project setup recommendation report into English or Russian CLI output.
 * @param {object} [report={}]
 * @param {'en'|'ru'} [lang='en']
 */
export function formatProjectSetupReport(report = {}, lang = 'en') {
  const isRu = normalizeLang(lang, 'en') === 'ru';
  if (!report || !report.ok) {
    return isRu
      ? `❌ [Setup Doctor] Не удалось проанализировать проект: ${report?.error || 'unknown_error'}`
      : `❌ [Setup Doctor] Failed to analyze project: ${report?.error || 'unknown_error'}`;
  }
  const st = report.stack || {};
  const lines = isRu
    ? [
        `🩺 [Setup Doctor] Проект: ${report.workspaceRoot}`,
        `   Стек: ${(st.languages || []).join(', ') || 'text'} | Фреймворки: ${(st.frameworks || []).join(', ') || 'нет'} | Файлов: ${st.totalFiles || 0}`,
        `   Профиль хуков: ${report.recommendedHookProfile} — ${report.hookProfileReasonRu}`,
      ]
    : [
        `🩺 [Setup Doctor] Project: ${report.workspaceRoot}`,
        `   Stack: ${(st.languages || []).join(', ') || 'text'} | Frameworks: ${(st.frameworks || []).join(', ') || 'none'} | Files: ${st.totalFiles || 0}`,
        `   Hook profile: ${report.recommendedHookProfile} — ${report.hookProfileReasonEn || report.hookProfileReasonRu}`,
      ];
  if (report.recommendedLocalSkills?.length) {
    lines.push(isRu ? '   Рекомендованные локальные навыки:' : '   Recommended local skills:');
    for (const sk of report.recommendedLocalSkills) {
      lines.push(`     • ${sk.slug} — ${isRu ? sk.reasonRu : (sk.reasonEn || sk.reasonRu)}`);
    }
  }
  if (report.projectHygieneSuggestions?.length) {
    lines.push(isRu ? '   Улучшения гигиены проекта:' : '   Project hygiene improvements:');
    for (const h of report.projectHygieneSuggestions) {
      const title = isRu ? h.titleRu : (h.titleEn || h.titleRu);
      lines.push(`     • ${title}${h.command ? ` (${h.command})` : ''}`);
    }
  }
  if (report.externalIntegrations?.length) {
    lines.push(isRu ? '   Подключения под обнаруженные зависимости:' : '   Integrations for detected dependencies:');
    for (const ext of report.externalIntegrations) {
      const name = isRu ? ext.name : (ext.nameEn || ext.name);
      const reason = isRu ? ext.reasonRu : (ext.reasonEn || ext.reasonRu);
      lines.push(`     • ${name}: ${reason}`);
    }
  }
  return lines.join('\n');
}

/**
 * Formats project setup recommendation report into concise CLI output (RU default for backwards compat).
 * @param {object} [report={}]
 * @param {'en'|'ru'} [lang='ru']
 */
export function formatProjectSetupReportRu(report = {}, lang = 'ru') {
  return formatProjectSetupReport(report, lang);
}
