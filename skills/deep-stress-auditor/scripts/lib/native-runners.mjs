/**
 * @file native-runners.mjs
 * @description Contour B optional native compiler/linter runners (--native or --deep).
 *              Auto-discovers installed tools (oxlint, biome, tsc, python ast, ruff, go vet, cargo check) with short timeouts.
 */

import { execFile } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { delimiter, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

const SAFE_CMD_ARG_RE = /[\r\n\0&|<>^%!"]/;

export function resolveNpmCmdShimNodeEntry(cmdPath) {
  try {
    if (!cmdPath || !existsSync(cmdPath)) return null;
    const st = statSync(cmdPath);
    if (!st.isFile() || st.size > 16384) return null;
    const txt = readFileSync(cmdPath, 'utf8');
    let relEntry = null;
    let nodeFlags = [];
    for (const line of txt.split(/\r?\n/)) {
      const m =
        line.match(/"(?:%_prog%|node(?:\.exe)?)"([ \t]+[^"\r\n]*?)"(?:%dp0%|%~dp0)[\\/]*([^"\r\n]+)"/i) ||
        line.match(/\bnode(?:\.exe)?([ \t]+[^"\r\n]*?)"(?:%dp0%|%~dp0)[\\/]*([^"\r\n]+)"/i);
      if (!m || !m[2] || !/[ \t]$/.test(m[1])) continue;
      if (/^(?:[\\/]{2}|[A-Za-z]:)/.test(m[2])) continue;
      const flags = m[1].trim();
      const flagTokens = flags ? flags.split(/\s+/) : [];
      if (flagTokens.length > 0 && !flagTokens.every((tok) => tok.startsWith('--') && tok.length > 2)) continue;
      relEntry = m[2];
      nodeFlags = flagTokens;
      break;
    }
    if (!relEntry) return null;
    const entry = resolve(dirname(cmdPath), relEntry.replace(/[\\/]+/g, sep));
    if (existsSync(entry) && statSync(entry).isFile()) {
      return { bin: process.execPath, prefixArgs: [...nodeFlags, entry] };
    }
  } catch {}
  return null;
}

function findCmdOnWinPath(cmdName) {
  if (process.platform !== 'win32' || !cmdName || /[\\/]/.test(cmdName)) return '';
  const pathDirs = String(process.env.PATH || process.env.Path || '')
    .split(delimiter)
    .map((dir) => dir.trim().replace(/^"+|"+$/g, '').trim())
    .filter(Boolean);
  for (const dir of pathDirs) {
    const candidate = join(dir, `${cmdName}.cmd`);
    try {
      if (existsSync(candidate) && statSync(candidate).isFile()) return candidate;
    } catch {}
  }
  return '';
}

async function runToolSafe(cmd, args, cwd, timeoutMs = 6000, opts = {}) {
  const safeOpts = opts && typeof opts === 'object' ? opts : {};
  const stdinText = safeOpts.stdinText ?? null;
  const allowNpmCmdShim = Boolean(safeOpts.allowNpmCmdShim);
  const execFileImpl = typeof safeOpts.execFileImpl === 'function' ? safeOpts.execFileImpl : execFile;

  const execOnce = (bin, finalArgs, extraSpawnOpts = {}) =>
    new Promise((resolvePromise, rejectPromise) => {
      let child = null;
      try {
        child = execFileImpl(
          bin,
          finalArgs,
          {
            cwd,
            timeout: timeoutMs,
            encoding: 'utf8',
            windowsHide: true,
            shell: false,
            maxBuffer: 2 * 1024 * 1024,
            ...extraSpawnOpts,
          },
          (err, stdout, stderr) => {
            if (err) {
              err.stdout = stdout ?? err.stdout ?? '';
              err.stderr = stderr ?? err.stderr ?? '';
              rejectPromise(err);
              return;
            }
            resolvePromise({
              available: true,
              code: 0,
              stdout: stdout || '',
              stderr: stderr || '',
              timedOut: false,
              truncated: false,
            });
          }
        );
      } catch (spawnErr) {
        rejectPromise(spawnErr);
        return;
      }
      if (stdinText !== null && child?.stdin) {
        try { child.stdin.on?.('error', () => {}); } catch {}
        try { child.stdin.end(String(stdinText)); } catch {}
      }
    });

  const runDirectOrShim = async (targetCmd) => {
    const isWinBatch = process.platform === 'win32' && /\.(?:cmd|bat)$/i.test(String(targetCmd || ''));
    if (isWinBatch) {
      const nodeShim = resolveNpmCmdShimNodeEntry(targetCmd);
      if (nodeShim) {
        return await execOnce(nodeShim.bin, [...nodeShim.prefixArgs, ...args]);
      }
      if (!allowNpmCmdShim || SAFE_CMD_ARG_RE.test(String(targetCmd)) || args.some((a) => SAFE_CMD_ARG_RE.test(String(a)))) {
        const err = new Error('Unsafe Windows batch invocation');
        err.code = 'EINVAL';
        throw err;
      }
      const quoted = [targetCmd, ...args].map((a) => `"${String(a)}"`).join(' ');
      return await execOnce(process.env.ComSpec || 'cmd.exe', ['/d', '/s', '/c', `"${quoted}"`], {
        windowsVerbatimArguments: true,
      });
    }
    return await execOnce(targetCmd, args);
  };

  try {
    return await runDirectOrShim(cmd);
  } catch (err) {
    let finalErr = err;
    if (
      process.platform === 'win32' &&
      allowNpmCmdShim &&
      finalErr?.code === 'ENOENT' &&
      !/[\\/]/.test(String(cmd || '')) &&
      !/\.[a-z0-9]+$/i.test(String(cmd || ''))
    ) {
      const pathCmd = findCmdOnWinPath(cmd);
      if (pathCmd) {
        try {
          return await runDirectOrShim(pathCmd);
        } catch (retryErr) {
          finalErr = retryErr;
        }
      }
    }
    const timedOut = Boolean(finalErr?.killed || finalErr?.signal === 'SIGTERM' || finalErr?.code === 'ETIMEDOUT');
    const truncated = finalErr?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER';
    if (!timedOut && !truncated && (finalErr?.code === 'ENOENT' || finalErr?.code === 'EINVAL' || finalErr?.code === 'EACCES')) {
      return { available: false, code: -1, stdout: '', stderr: '', timedOut: false, truncated: false };
    }
    const exitCode = typeof finalErr?.code === 'number' ? finalErr.code : 1;
    if (
      !timedOut &&
      !truncated &&
      process.platform === 'win32' &&
      (exitCode === 9009 || exitCode === 49) &&
      !String(finalErr?.stdout || '').trim()
    ) {
      return { available: false, code: -1, stdout: '', stderr: '', timedOut: false, truncated: false };
    }
    return {
      available: true,
      code: exitCode,
      stdout: String(finalErr?.stdout || ''),
      stderr: String(finalErr?.stderr || finalErr?.message || ''),
      timedOut,
      truncated,
    };
  }
}

function stripWinVerbatimPrefix(rawPath) {
  const s = String(rawPath || '');
  if (/^(?:\\\\\?\\|\/\/\?\/)UNC[\\/]/i.test(s)) {
    return `\\\\${s.slice(8)}`;
  }
  if (/^(?:\\\\\?\\|\/\/\?\/)/.test(s)) {
    return s.slice(4);
  }
  return s;
}

function normRel(rootDir, filePath) {
  if (!filePath) return '';
  const str = stripWinVerbatimPrefix(filePath);
  const absRoot = resolve(stripWinVerbatimPrefix(rootDir || '.'));
  if (isAbsolute(str)) {
    const absFile = resolve(str);
    const rel = relative(absRoot, absFile);
    if (rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !rel.startsWith('../') && !isAbsolute(rel))) {
      return rel.replace(/\\/g, '/');
    }
  }
  return str.replace(/\\/g, '/').replace(/^(?:\.\/)+/, '');
}

function resolveDiagPath(rootDir, baseDir, rawFile) {
  if (!rawFile) return '';
  const trimmed = stripWinVerbatimPrefix(String(rawFile).trim()).replace(/\\/g, '/');
  if (isAbsolute(trimmed)) return normRel(rootDir, trimmed);
  const absBase = resolve(stripWinVerbatimPrefix(baseDir || rootDir || '.'));
  return normRel(rootDir, resolve(absBase, trimmed));
}

function uniqueManifestDirs(paths = [], rootDir = '.', maxCount = 6) {
  const seen = new Set();
  const dirs = [];
  for (const p of Array.isArray(paths) ? paths : []) {
    if (!p) continue;
    const absManifest = isAbsolute(String(p)) ? resolve(String(p)) : resolve(rootDir, String(p));
    const d = dirname(absManifest);
    const key = process.platform === 'win32' ? d.toLowerCase() : d;
    if (seen.has(key)) continue;
    seen.add(key);
    dirs.push(d);
    if (dirs.length >= maxCount) break;
  }
  return dirs.length > 0 ? dirs : [resolve(rootDir || '.')];
}

const CARGO_WS_MEMBERS_RE = /^\s*members\s*=\s*\[([\s\S]*?)\]/m;
const CARGO_WS_EXCLUDE_RE = /^\s*exclude\s*=\s*\[([\s\S]*?)\]/m;

function stripTomlComments(text) {
  const s = String(text || '');
  let out = '';
  let i = 0;
  let mode = 0; // 0=code, 1=double, 2=single, 3=triple-double, 4=triple-single
  while (i < s.length) {
    const ch = s[i];
    if (mode === 0) {
      if (ch === '#') {
        while (i < s.length && s[i] !== '\n' && s[i] !== '\r') i++;
        continue;
      }
      if (ch === '"' && s[i + 1] === '"' && s[i + 2] === '"') {
        out += '"""';
        i += 3;
        mode = 3;
        continue;
      }
      if (ch === "'" && s[i + 1] === "'" && s[i + 2] === "'") {
        out += "'''";
        i += 3;
        mode = 4;
        continue;
      }
      if (ch === '"') mode = 1;
      else if (ch === "'") mode = 2;
      out += ch;
      i++;
    } else if (mode === 1) {
      if (ch === '\\' && i + 1 < s.length) {
        out += ch + s[i + 1];
        i += 2;
        continue;
      }
      if (ch === '"' || ch === '\n' || ch === '\r') mode = 0;
      out += ch;
      i++;
    } else if (mode === 2) {
      if (ch === "'" || ch === '\n' || ch === '\r') mode = 0;
      out += ch;
      i++;
    } else if (mode === 3) {
      if (ch === '\\' && i + 1 < s.length) {
        out += ch + s[i + 1];
        i += 2;
        continue;
      }
      if (ch === '"' && s[i + 1] === '"' && s[i + 2] === '"') {
        out += '"""';
        i += 3;
        mode = 0;
        continue;
      }
      out += ch;
      i++;
    } else {
      if (ch === "'" && s[i + 1] === "'" && s[i + 2] === "'") {
        out += "'''";
        i += 3;
        mode = 0;
        continue;
      }
      out += ch;
      i++;
    }
  }
  return out;
}

function parseCargoWorkspaceMeta(cargoTomlPath) {
  try {
    if (!existsSync(cargoTomlPath)) return null;
    const raw = readFileSync(cargoTomlPath, 'utf8');
    const clean = stripTomlComments(raw.charCodeAt(0) === 0xFEFF ? raw.slice(1) : raw);
    const wsMatch = clean.match(/^\s*\[workspace\]\s*$/m);
    if (!wsMatch) return null;
    const hasPackage = /^\s*\[package\]\s*$/m.test(clean);
    const afterWs = clean.slice(wsMatch.index + wsMatch[0].length);
    const nextHeader = afterWs.search(/^\s*\[/m);
    const body = nextHeader >= 0 ? afterWs.slice(0, nextHeader) : afterWs;
    const hasDefaultMembers = /^\s*default-members\s*=/m.test(body);
    const extractStringList = (listRe) => {
      const m = body.match(listRe);
      if (!m) return [];
      const items = [];
      for (const sm of m[1].matchAll(/"([^"]+)"|'([^']+)'/g)) {
        const val = (sm[1] || sm[2] || '').replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
        if (val) items.push(val);
      }
      return items;
    };
    return {
      hasPackage,
      hasDefaultMembers,
      members: extractStringList(CARGO_WS_MEMBERS_RE),
      exclude: extractStringList(CARGO_WS_EXCLUDE_RE),
    };
  } catch {
    return null;
  }
}

function matchCargoWorkspacePattern(relPath, pattern) {
  const norm = (s) => {
    const clean = String(s || '').replace(/\\/g, '/').replace(/^\.\//, '').replace(/\/+$/, '');
    return process.platform === 'win32' ? clean.toLowerCase() : clean;
  };
  const rel = norm(relPath);
  const pat = norm(pattern);
  if (!rel || !pat) return false;
  if (!pat.includes('*')) return rel === pat;
  const relSegs = rel.split('/');
  const patSegs = pat.split('/');
  const segMatch = (s, p) => {
    if (p === '*') return true;
    if (!p.includes('*')) return s === p;
    const parts = p.split('*');
    if (!s.startsWith(parts[0]) || !s.endsWith(parts[parts.length - 1])) return false;
    let pos = parts[0].length;
    for (let i = 1; i < parts.length - 1; i++) {
      const idx = s.indexOf(parts[i], pos);
      if (idx === -1) return false;
      pos = idx + parts[i].length;
    }
    return pos <= s.length - parts[parts.length - 1].length;
  };
  let ri = 0;
  let pi = 0;
  let starPi = -1;
  let starRi = -1;
  while (ri < relSegs.length) {
    if (pi < patSegs.length && patSegs[pi] === '**') {
      starPi = pi++;
      starRi = ri;
    } else if (pi < patSegs.length && segMatch(relSegs[ri], patSegs[pi])) {
      ri++;
      pi++;
    } else if (starPi !== -1) {
      pi = starPi + 1;
      ri = ++starRi;
    } else {
      return false;
    }
  }
  while (pi < patSegs.length && patSegs[pi] === '**') pi++;
  return pi === patSegs.length;
}

function sameDir(a, b) {
  const ra = resolve(a || '.');
  const rb = resolve(b || '.');
  return process.platform === 'win32' ? ra.toLowerCase() === rb.toLowerCase() : ra === rb;
}

function isDirInsideBase(baseDir, candidateDir) {
  const rel = relative(baseDir, candidateDir);
  return rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !rel.startsWith('../') && !isAbsolute(rel));
}

function resolveCargoDiagPath(absRoot, crateDir, rawFile, workspaceDirs = []) {
  if (!rawFile) return '';
  const trimmed = stripWinVerbatimPrefix(String(rawFile).trim());
  if (isAbsolute(trimmed)) return normRel(absRoot, trimmed);
  const absCrate = resolve(crateDir || absRoot);
  if (sameDir(absCrate, absRoot)) return normRel(absRoot, trimmed);

  const crateCandidate = resolve(absCrate, trimmed);
  if (existsSync(crateCandidate)) return normRel(absRoot, crateCandidate);

  // Walk enclosing directories up to absRoot (handles root and nested Cargo workspaces)
  let curDir = dirname(absCrate);
  while (isDirInsideBase(absRoot, curDir)) {
    const ancestorCandidate = resolve(curDir, trimmed);
    if (existsSync(ancestorCandidate)) return normRel(absRoot, ancestorCandidate);
    if (sameDir(curDir, absRoot)) break;
    const parent = dirname(curDir);
    if (parent === curDir) break;
    curDir = parent;
  }

  // Fallback for virtual/non-existent files: avoid doubling prefix when rawFile already carries workspace-relative prefix
  const cleanRaw = trimmed.replace(/\\/g, '/').replace(/^\.\//, '');
  const hasRelPrefix = (relPrefix) => {
    if (!relPrefix || relPrefix.startsWith('..')) return false;
    return process.platform === 'win32'
      ? (cleanRaw.toLowerCase() === relPrefix.toLowerCase() || cleanRaw.toLowerCase().startsWith(`${relPrefix.toLowerCase()}/`))
      : (cleanRaw === relPrefix || cleanRaw.startsWith(`${relPrefix}/`));
  };
  for (const wsDir of workspaceDirs) {
    if (!isDirInsideBase(wsDir, absCrate)) continue;
    const relFromWs = relative(wsDir, absCrate).replace(/\\/g, '/');
    if (hasRelPrefix(relFromWs)) {
      return normRel(absRoot, resolve(wsDir, trimmed));
    }
  }
  const crateRel = normRel(absRoot, absCrate);
  if (hasRelPrefix(crateRel)) {
    return normRel(absRoot, resolve(absRoot, trimmed));
  }
  return normRel(absRoot, crateCandidate);
}

/**
 * Runs detected Contour B native tools matching repository stack.
 */
export async function runNativeCheckers(opts = {}) {
  const {
    rootDir = process.cwd(),
    stack = {},
    manifests = {},
    files = [],
    execFileImpl = execFile,
  } = opts && typeof opts === 'object' ? opts : {};
  const absRoot = resolve(stripWinVerbatimPrefix(rootDir || '.'));
  const safeManifests = manifests && typeof manifests === 'object' ? manifests : {};
  const safeFiles = Array.isArray(files) ? files : [];
  const findings = [];
  const tools = [];
  const langs = new Set(stack?.languages || []);
  const tasks = [];
  const recordToolMeta = (tool, r) => {
    tools.push({
      tool,
      exitCode: r.code,
      ...(r.timedOut ? { timedOut: true } : {}),
      ...(r.truncated ? { truncated: true } : {}),
    });
    if (r.timedOut || r.truncated) {
      findings.push({
        tier: 'NATIVE',
        ruleId: 'NATIVE_RUNNER_INCOMPLETE',
        severity: 'MEDIUM',
        cwe: 'CWE-1006',
        confidence: 0.9,
        file: '.',
        line: 1,
        message: `${tool} ${r.timedOut ? 'timed out' : 'exceeded maxBuffer'} — output may be incomplete`,
        evidence: `${tool}:${r.timedOut ? 'timedOut' : 'truncated'}`,
      });
    }
  };

  // 1. JS/TS: oxlint / biome / tsc
  if (langs.has('javascript') || langs.has('typescript')) {
    tasks.push((async () => {
      const localOxlint = join(absRoot, 'node_modules', '.bin', process.platform === 'win32' ? 'oxlint.cmd' : 'oxlint');
      const bin = existsSync(localOxlint) ? localOxlint : 'oxlint';
      const r = await runToolSafe(bin, ['--quiet', '--format', 'json', '.'], absRoot, 5000, { allowNpmCmdShim: true, execFileImpl });
      if (!r.available) return;
      const rawOxlintOut = String(r.stdout || '').trim();
      if (/^No files found to lint\b/i.test(rawOxlintOut)) return;
      recordToolMeta('oxlint', r);
      if (r.code !== 0 && !rawOxlintOut && !r.timedOut && !r.truncated && String(r.stderr || '').trim()) {
        findings.push({
          tier: 'NATIVE',
          ruleId: 'NATIVE_RUNNER_INCOMPLETE',
          severity: 'MEDIUM',
          cwe: 'CWE-1006',
          confidence: 0.85,
          file: '.',
          line: 1,
          message: `oxlint exited ${r.code} with no JSON output: ${String(r.stderr).trim().slice(0, 100)}`,
          evidence: 'oxlint',
        });
        return;
      }
      try {
        const parsed = JSON.parse(rawOxlintOut || '{}');
        const rawDiags = Array.isArray(parsed?.diagnostics) ? parsed.diagnostics : [];
        const errDiags = rawDiags.filter((d) => d && typeof d === 'object' && (d.severity === 'error' || d.severity === 'deny'));
        for (const d of errDiags.slice(0, 30)) {
          const normCode = String(d.code || 'ERROR')
            .replace(/[^A-Za-z0-9_]+/g, '_')
            .replace(/^_+|_+$/g, '');
          findings.push({
            tier: 'NATIVE',
            ruleId: `OXLINT_${normCode || 'ERROR'}`,
            severity: 'HIGH',
            cwe: 'CWE-1006',
            confidence: 0.95,
            file: normRel(absRoot, d.filename || ''),
            line: Number(d.labels?.[0]?.span?.line || d.line || 1),
            message: String(d.message || 'oxlint error').slice(0, 140),
            evidence: 'oxlint',
          });
        }
      } catch (parseErr) {
        if (!r.timedOut && !r.truncated && String(r.stdout || '').trim()) {
          findings.push({
            tier: 'NATIVE',
            ruleId: 'NATIVE_RUNNER_INCOMPLETE',
            severity: 'MEDIUM',
            cwe: 'CWE-1006',
            confidence: 0.85,
            file: '.',
            line: 1,
            message: `oxlint produced invalid JSON: ${String(parseErr?.message || parseErr).slice(0, 100)}`,
            evidence: 'oxlint',
          });
        }
      }
    })());

    if (safeManifests.biomeJsonPaths?.length > 0) {
      tasks.push((async () => {
        const localBiome = join(absRoot, 'node_modules', '.bin', process.platform === 'win32' ? 'biome.cmd' : 'biome');
        const bin = existsSync(localBiome) ? localBiome : 'biome';
        const r = await runToolSafe(bin, ['check', '--reporter=json', '.'], absRoot, 5000, { allowNpmCmdShim: true, execFileImpl });
        if (!r.available) return;
        recordToolMeta('biome', r);
        try {
          const parsed = JSON.parse(r.stdout || '{}');
          const biomeDiags = Array.isArray(parsed?.diagnostics) ? parsed.diagnostics : [];
          for (const d of biomeDiags.filter((x) => x?.severity === 'error' || x?.severity === 'fatal').slice(0, 25)) {
            findings.push({
              tier: 'NATIVE',
              ruleId: 'BIOME_ERROR',
              severity: 'HIGH',
              cwe: 'CWE-1006',
              confidence: 0.94,
              file: normRel(absRoot, d.location?.path?.file || ''),
              line: 1,
              message: String(d.description || 'Biome diagnostic').slice(0, 140),
              evidence: d.category || 'biome',
            });
          }
        } catch (parseErr) {
          if (!r.timedOut && !r.truncated && String(r.stdout || '').trim()) {
            findings.push({
              tier: 'NATIVE',
              ruleId: 'NATIVE_RUNNER_INCOMPLETE',
              severity: 'MEDIUM',
              cwe: 'CWE-1006',
              confidence: 0.85,
              file: '.',
              line: 1,
              message: `biome produced invalid JSON: ${String(parseErr?.message || parseErr).slice(0, 100)}`,
              evidence: 'biome',
            });
          }
        }
      })());
    }

    if (safeManifests.tsconfigPaths?.length > 0) {
      tasks.push((async () => {
        const tscBinName = process.platform === 'win32' ? 'tsc.cmd' : 'tsc';
        const rootLocalTsc = join(absRoot, 'node_modules', '.bin', tscBinName);
        const configs = safeManifests.tsconfigPaths.slice(0, 6);
        let matchedCount = 0;
        for (const cfgPath of configs) {
          const absCfg = isAbsolute(String(cfgPath)) ? resolve(String(cfgPath)) : resolve(absRoot, String(cfgPath));
          const cfgDir = dirname(absCfg);
          const cfgLocalTsc = !sameDir(cfgDir, absRoot) ? join(cfgDir, 'node_modules', '.bin', tscBinName) : '';
          const bin = (cfgLocalTsc && existsSync(cfgLocalTsc))
            ? cfgLocalTsc
            : (existsSync(rootLocalTsc) ? rootLocalTsc : 'tsc');
          const isRootDefault =
            (process.platform === 'win32'
              ? absCfg.toLowerCase() === resolve(absRoot, 'tsconfig.json').toLowerCase()
              : absCfg === resolve(absRoot, 'tsconfig.json'));
          const tscArgs = isRootDefault
            ? ['--noEmit', '--pretty', 'false']
            : ['--noEmit', '--pretty', 'false', '-p', absCfg];
          const r = await runToolSafe(bin, tscArgs, cfgDir, 7000, { allowNpmCmdShim: true, execFileImpl });
          if (!r.available) return;
          recordToolMeta('tsc', r);
          if (r.code !== 0) {
            for (const line of `${r.stdout}\n${r.stderr}`.split(/\r?\n/)) {
              if (matchedCount >= 25) break;
              const m = line.match(/^(.+?)\((\d+),\d+\):\s*error\s+(TS\d+):\s*(.+)/);
              if (m) {
                matchedCount++;
                findings.push({
                  tier: 'NATIVE',
                  ruleId: `TSC_${m[3]}`,
                  severity: 'HIGH',
                  cwe: 'CWE-1006',
                  confidence: 0.97,
                  file: resolveDiagPath(absRoot, cfgDir, m[1].trim()),
                  line: Number(m[2]),
                  message: m[4].slice(0, 140),
                  evidence: m[3],
                });
              }
            }
          }
          if (matchedCount >= 25) break;
        }
      })());
    }
  }

  // 2. Python: ruff + zero-mutation python ast.parse (writes 0 .pyc files)
  if (langs.has('python')) {
    tasks.push((async () => {
      const r = await runToolSafe('ruff', ['check', '--output-format', 'json', '.'], absRoot, 5000, { execFileImpl });
      if (!r.available) return;
      recordToolMeta('ruff', r);
      try {
        const arr = JSON.parse(r.stdout || '[]');
        if (!Array.isArray(arr)) throw new Error('expected JSON array');
        const valid = arr.filter((d) => d && typeof d === 'object');
        const isHighRuff = (d) => /^[FE]/.test(String(d.code || ''));
        const prioritized = [...valid.filter(isHighRuff), ...valid.filter((d) => !isHighRuff(d))];
        for (const d of prioritized.slice(0, 30)) {
          findings.push({
            tier: 'NATIVE',
            ruleId: `RUFF_${d.code || 'ERR'}`,
            severity: isHighRuff(d) ? 'HIGH' : 'MEDIUM',
            cwe: 'CWE-1006',
            confidence: 0.94,
            file: normRel(absRoot, d.filename || ''),
            line: Number(d.location?.row || 1),
            message: String(d.message || 'ruff lint error').slice(0, 140),
            evidence: d.code || 'ruff',
          });
        }
      } catch (parseErr) {
        if (!r.timedOut && !r.truncated && String(r.stdout || '').trim()) {
          findings.push({
            tier: 'NATIVE',
            ruleId: 'NATIVE_RUNNER_INCOMPLETE',
            severity: 'MEDIUM',
            cwe: 'CWE-1006',
            confidence: 0.85,
            file: '.',
            line: 1,
            message: `ruff produced invalid JSON: ${String(parseErr?.message || parseErr).slice(0, 100)}`,
            evidence: 'ruff',
          });
        }
      }
    })());

    const pyFiles = safeFiles.filter((f) => f.language === 'python' && !f.readError).slice(0, 80).map((f) => f.relPath);
    if (pyFiles.length > 0) {
      tasks.push((async () => {
        const pyScript = [
          'import ast, json, sys',
          'errs = []',
          'raw = sys.stdin.buffer.read().decode("utf-8", "strict")',
          'files = json.loads(raw or "[]")',
          'for p in files:',
          '  try:',
          '    with open(p, "rb") as fh:',
          '      ast.parse(fh.read(), filename=p)',
          '  except SyntaxError as e:',
          '    errs.append({"file": p, "line": e.lineno or 1, "msg": str(e.msg)})',
          '  except (UnicodeDecodeError, ValueError, OSError):',
          '    pass',
          'print(json.dumps(errs))',
        ].join('\n');
        const stdinJson = JSON.stringify(pyFiles);
        let r = await runToolSafe('python', ['-X', 'utf8', '-B', '-c', pyScript], absRoot, 5000, {
          stdinText: stdinJson,
          allowNpmCmdShim: false,
          execFileImpl,
        });
        if (!r.available) {
          r = await runToolSafe('python3', ['-X', 'utf8', '-B', '-c', pyScript], absRoot, 5000, {
            stdinText: stdinJson,
            allowNpmCmdShim: false,
            execFileImpl,
          });
        }
        if (!r.available) return;
        recordToolMeta('python-ast', r);
        try {
          for (const e of JSON.parse(r.stdout || '[]')) {
            findings.push({
              tier: 'T1',
              ruleId: 'PYTHON_SYNTAX_ERROR',
              severity: 'CRITICAL',
              cwe: 'CWE-1006',
              confidence: 0.99,
              file: normRel(absRoot, e.file),
              line: Number(e.line || 1),
              message: `Python SyntaxError: ${e.msg}`,
              evidence: 'python ast.parse',
            });
          }
        } catch (parseErr) {
          if (!r.timedOut && !r.truncated && String(r.stdout || '').trim()) {
            findings.push({
              tier: 'NATIVE',
              ruleId: 'NATIVE_RUNNER_INCOMPLETE',
              severity: 'MEDIUM',
              cwe: 'CWE-1006',
              confidence: 0.85,
              file: '.',
              line: 1,
              message: `python-ast produced invalid JSON: ${String(parseErr?.message || parseErr).slice(0, 100)}`,
              evidence: 'python-ast',
            });
          }
        }
      })());
    }
  }

  // 3. Go: go vet
  if (langs.has('go') && safeManifests.goModPaths?.length > 0) {
    tasks.push((async () => {
      const modDirs = uniqueManifestDirs(safeManifests.goModPaths, absRoot, 6);
      let matchedCount = 0;
      for (const modDir of modDirs) {
        const r = await runToolSafe('go', ['vet', './...'], modDir, 7000, { execFileImpl });
        if (!r.available) return;
        recordToolMeta('go-vet', r);
        if (r.code !== 0) {
          for (const line of `${r.stdout}\n${r.stderr}`.split(/\r?\n/)) {
            if (matchedCount >= 20) break;
            const m = line.match(/^(.+?\.go):(\d+):(?:\d+:)?\s*(.+)/);
            if (m) {
              matchedCount++;
              findings.push({
                tier: 'NATIVE',
                ruleId: 'GO_VET',
                severity: 'HIGH',
                cwe: 'CWE-1006',
                confidence: 0.96,
                file: resolveDiagPath(absRoot, modDir, m[1].trim()),
                line: Number(m[2]),
                message: m[3].slice(0, 140),
                evidence: 'go vet',
              });
            }
          }
        }
        if (matchedCount >= 20) break;
      }
    })());
  }

  // 4. Rust: cargo check
  if (langs.has('rust') && safeManifests.cargoTomlPaths?.length > 0) {
    tasks.push((async () => {
      const allCrateDirs = uniqueManifestDirs(safeManifests.cargoTomlPaths, absRoot, 64);
      const workspaceEntries = [];
      for (const dir of allCrateDirs) {
        const wsMeta = parseCargoWorkspaceMeta(join(dir, 'Cargo.toml'));
        if (wsMeta) workspaceEntries.push({ dir, meta: wsMeta });
      }
      // Deepest workspace first for nested workspace resolution
      workspaceEntries.sort((a, b) => b.dir.length - a.dir.length);
      const workspaceDirs = workspaceEntries.map((e) => e.dir);

      const isCoveredByWorkspace = (crateDir) => {
        for (const { dir: wsDir, meta } of workspaceEntries) {
          if (sameDir(wsDir, crateDir) || !isDirInsideBase(wsDir, crateDir)) continue;
          if (meta.hasPackage || meta.hasDefaultMembers || meta.members.length === 0) continue;
          const relFromWs = relative(wsDir, crateDir).replace(/\\/g, '/');
          if (meta.exclude.some((pat) => matchCargoWorkspacePattern(relFromWs, pat))) continue;
          if (meta.members.some((pat) => matchCargoWorkspacePattern(relFromWs, pat))) return true;
        }
        return false;
      };

      const crateDirs = allCrateDirs.filter((d) => !isCoveredByWorkspace(d)).slice(0, 6);
      const seenCargo = new Set();
      let matchedCount = 0;
      for (const crateDir of crateDirs) {
        if (matchedCount >= 25) break;
        const r = await runToolSafe('cargo', ['check', '--message-format=json', '-q'], crateDir, 8000, { execFileImpl });
        if (!r.available) return;
        recordToolMeta('cargo-check', r);
        for (const line of r.stdout.split(/\r?\n/)) {
          if (matchedCount >= 25) break;
          if (!line.startsWith('{')) continue;
          try {
            const obj = JSON.parse(line);
            if (obj.reason === 'compiler-message' && obj.message?.level === 'error') {
              const msgObj = obj.message;
              const spans = Array.isArray(msgObj.spans) ? msgObj.spans : [];
              const msgText = String(msgObj.message || '').trim();
              // Skip rustc/cargo abort summaries (code === null, spans === [])
              if (
                spans.length === 0 &&
                !msgObj.code?.code &&
                (!msgText || /^(?:aborting due to\b|could not compile\b)/i.test(msgText))
              ) {
                continue;
              }
              const sp = spans.find((s) => s?.is_primary) || spans[0];
              const resolvedFile = resolveCargoDiagPath(
                absRoot,
                crateDir,
                sp?.file_name || obj.manifest_path || 'Cargo.toml',
                workspaceDirs
              );
              const lineNum = Number(sp?.line_start || 1);
              const ruleId = `CARGO_${msgObj.code?.code || 'ERR'}`;
              const message = String(msgObj.message || 'Rust compiler error').slice(0, 140);
              const dedupKey = `${resolvedFile}::${lineNum}::${ruleId}::${message}`;
              if (seenCargo.has(dedupKey)) continue;
              seenCargo.add(dedupKey);
              matchedCount++;
              findings.push({
                tier: 'NATIVE',
                ruleId,
                severity: 'CRITICAL',
                cwe: 'CWE-1006',
                confidence: 0.98,
                file: resolvedFile,
                line: lineNum,
                message,
                evidence: 'cargo check',
              });
            }
          } catch {}
        }
      }
    })());
  }

  await Promise.all(tasks);
  return { tools, findings };
}
