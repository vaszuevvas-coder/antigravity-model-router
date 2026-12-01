/**
 * @file native-runners.mjs
 * @description Contour B optional native compiler/linter runners (--native or --deep).
 *              Auto-discovers installed tools (oxlint, biome, tsc, python ast, ruff, go vet, cargo check) with short timeouts.
 */

import { execFile } from 'node:child_process';
import { existsSync, readFileSync, statSync } from 'node:fs';
import { delimiter, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path';

const SAFE_CMD_ARG_RE = /[\r\n\0&|<>^%!"]/;

function resolveNpmCmdShimNodeEntry(cmdPath) {
  try {
    if (!cmdPath || !existsSync(cmdPath)) return null;
    const st = statSync(cmdPath);
    if (!st.isFile() || st.size > 16384) return null;
    const txt = readFileSync(cmdPath, 'utf8');
    let relEntry = null;
    for (const line of txt.split(/\r?\n/)) {
      const m =
        line.match(/"(?:%_prog%|node(?:\.exe)?)"([ \t]+[^"\r\n]*?)"(?:%dp0%|%~dp0)[\\/]*([^"\r\n]+)"/i) ||
        line.match(/\bnode(?:\.exe)?([ \t]+[^"\r\n]*?)"(?:%dp0%|%~dp0)[\\/]*([^"\r\n]+)"/i);
      if (!m || !m[2] || !/[ \t]$/.test(m[1])) continue;
      const flags = m[1].trim();
      if (flags && !flags.split(/\s+/).every((tok) => tok.startsWith('--') && tok.length > 2)) continue;
      relEntry = m[2];
      break;
    }
    if (!relEntry) return null;
    const entry = resolve(dirname(cmdPath), relEntry.replace(/[\\/]+/g, sep));
    if (existsSync(entry) && statSync(entry).isFile()) {
      return { bin: process.execPath, prefixArgs: [entry] };
    }
  } catch {}
  return null;
}

function findCmdOnWinPath(cmdName) {
  if (process.platform !== 'win32' || !cmdName || /[\\/]/.test(cmdName)) return '';
  const pathDirs = String(process.env.PATH || '').split(delimiter).filter(Boolean);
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
    if (
      process.platform === 'win32' &&
      allowNpmCmdShim &&
      err?.code === 'ENOENT' &&
      !/[\\/]/.test(String(cmd || '')) &&
      !/\.[a-z0-9]+$/i.test(String(cmd || ''))
    ) {
      const pathCmd = findCmdOnWinPath(cmd);
      if (pathCmd) {
        try {
          return await runDirectOrShim(pathCmd);
        } catch (retryErr) {
          err = retryErr;
        }
      }
    }
    const timedOut = Boolean(err?.killed || err?.signal === 'SIGTERM' || err?.code === 'ETIMEDOUT');
    const truncated = err?.code === 'ERR_CHILD_PROCESS_STDIO_MAXBUFFER';
    if (!timedOut && !truncated && (err?.code === 'ENOENT' || err?.code === 'EINVAL' || err?.code === 'EACCES')) {
      return { available: false, code: -1, stdout: '', stderr: '', timedOut: false, truncated: false };
    }
    const exitCode = typeof err?.code === 'number' ? err.code : 1;
    if (
      !timedOut &&
      !truncated &&
      process.platform === 'win32' &&
      (exitCode === 9009 || exitCode === 49) &&
      !String(err?.stdout || '').trim()
    ) {
      return { available: false, code: -1, stdout: '', stderr: '', timedOut: false, truncated: false };
    }
    return {
      available: true,
      code: exitCode,
      stdout: String(err?.stdout || ''),
      stderr: String(err?.stderr || err?.message || ''),
      timedOut,
      truncated,
    };
  }
}

function normRel(rootDir, filePath) {
  if (!filePath) return '';
  const str = String(filePath);
  const absRoot = resolve(rootDir || '.');
  if (isAbsolute(str)) {
    const absFile = resolve(str);
    const rel = relative(absRoot, absFile);
    if (rel === '' || (rel !== '..' && !rel.startsWith(`..${sep}`) && !rel.startsWith('../') && !isAbsolute(rel))) {
      return rel.replace(/\\/g, '/');
    }
  }
  return str.replace(/\\/g, '/');
}

function resolveDiagPath(rootDir, baseDir, rawFile) {
  if (!rawFile) return '';
  const trimmed = String(rawFile).trim();
  if (isAbsolute(trimmed)) return normRel(rootDir, trimmed);
  const absBase = resolve(baseDir || rootDir || '.');
  const absRoot = resolve(rootDir || '.');
  if (absBase === absRoot) return normRel(rootDir, trimmed);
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
        evidence: r.timedOut ? 'timedOut' : 'truncated',
      });
    }
  };

  // 1. JS/TS: oxlint / biome / tsc
  if (langs.has('javascript') || langs.has('typescript')) {
    tasks.push((async () => {
      const localOxlint = join(rootDir, 'node_modules', '.bin', process.platform === 'win32' ? 'oxlint.cmd' : 'oxlint');
      const bin = existsSync(localOxlint) ? localOxlint : 'oxlint';
      const r = await runToolSafe(bin, ['--format', 'json', '.'], rootDir, 5000, { allowNpmCmdShim: true, execFileImpl });
      if (!r.available) return;
      recordToolMeta('oxlint', r);
      try {
        const parsed = JSON.parse(r.stdout || '{}');
        const errDiags = (parsed.diagnostics || []).filter((d) => d?.severity === 'error' || d?.severity === 'deny');
        for (const d of errDiags.slice(0, 30)) {
          findings.push({
            tier: 'NATIVE',
            ruleId: `OXLINT_${String(d.code || 'ERROR').replace(/[^A-Za-z0-9_]/g, '_')}`,
            severity: 'HIGH',
            cwe: 'CWE-1006',
            confidence: 0.95,
            file: normRel(rootDir, d.filename || ''),
            line: Number(d.labels?.[0]?.span?.line || 1),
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
        const localBiome = join(rootDir, 'node_modules', '.bin', process.platform === 'win32' ? 'biome.cmd' : 'biome');
        const bin = existsSync(localBiome) ? localBiome : 'biome';
        const r = await runToolSafe(bin, ['check', '--reporter=json', '.'], rootDir, 5000, { allowNpmCmdShim: true, execFileImpl });
        if (!r.available) return;
        recordToolMeta('biome', r);
        try {
          const parsed = JSON.parse(r.stdout || '{}');
          for (const d of (parsed.diagnostics || []).filter((x) => x.severity === 'error').slice(0, 25)) {
            findings.push({
              tier: 'NATIVE',
              ruleId: 'BIOME_ERROR',
              severity: 'HIGH',
              cwe: 'CWE-1006',
              confidence: 0.94,
              file: normRel(rootDir, d.location?.path?.file || ''),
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
        const localTsc = join(rootDir, 'node_modules', '.bin', process.platform === 'win32' ? 'tsc.cmd' : 'tsc');
        const bin = existsSync(localTsc) ? localTsc : 'tsc';
        const absRoot = resolve(rootDir || '.');
        const configs = safeManifests.tsconfigPaths.slice(0, 6);
        let matchedCount = 0;
        for (const cfgPath of configs) {
          const absCfg = isAbsolute(String(cfgPath)) ? resolve(String(cfgPath)) : resolve(absRoot, String(cfgPath));
          const isRootDefault =
            (process.platform === 'win32'
              ? absCfg.toLowerCase() === resolve(absRoot, 'tsconfig.json').toLowerCase()
              : absCfg === resolve(absRoot, 'tsconfig.json'));
          const tscArgs = isRootDefault
            ? ['--noEmit', '--pretty', 'false']
            : ['--noEmit', '--pretty', 'false', '-p', absCfg];
          const r = await runToolSafe(bin, tscArgs, rootDir, 7000, { allowNpmCmdShim: true, execFileImpl });
          if (!r.available) return;
          recordToolMeta('tsc', r);
          if (r.code !== 0) {
            const cfgDir = dirname(absCfg);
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
                  file: resolveDiagPath(rootDir, cfgDir, m[1].trim()),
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
      const r = await runToolSafe('ruff', ['check', '--output-format', 'json', '.'], rootDir, 5000, { execFileImpl });
      if (!r.available) return;
      recordToolMeta('ruff', r);
      try {
        const arr = JSON.parse(r.stdout || '[]');
        for (const d of arr.slice(0, 30)) {
          findings.push({
            tier: 'NATIVE',
            ruleId: `RUFF_${d.code || 'ERR'}`,
            severity: /^[FE]/.test(String(d.code || '')) ? 'HIGH' : 'MEDIUM',
            cwe: 'CWE-1006',
            confidence: 0.94,
            file: normRel(rootDir, d.filename || ''),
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
        let r = await runToolSafe('python', ['-X', 'utf8', '-B', '-c', pyScript], rootDir, 5000, {
          stdinText: stdinJson,
          allowNpmCmdShim: false,
          execFileImpl,
        });
        if (!r.available) {
          r = await runToolSafe('python3', ['-X', 'utf8', '-B', '-c', pyScript], rootDir, 5000, {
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
              file: normRel(rootDir, e.file),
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
      const modDirs = uniqueManifestDirs(safeManifests.goModPaths, rootDir, 6);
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
                file: resolveDiagPath(rootDir, modDir, m[1].trim()),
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
      const crateDirs = uniqueManifestDirs(safeManifests.cargoTomlPaths, rootDir, 6);
      for (const crateDir of crateDirs) {
        const r = await runToolSafe('cargo', ['check', '--message-format=json', '-q'], crateDir, 8000, { execFileImpl });
        if (!r.available) return;
        recordToolMeta('cargo-check', r);
        for (const line of r.stdout.split(/\r?\n/)) {
          if (!line.startsWith('{')) continue;
          try {
            const obj = JSON.parse(line);
            if (obj.reason === 'compiler-message' && obj.message?.level === 'error') {
              const sp = obj.message.spans?.[0];
              findings.push({
                tier: 'NATIVE',
                ruleId: `CARGO_${obj.message.code?.code || 'ERR'}`,
                severity: 'CRITICAL',
                cwe: 'CWE-1006',
                confidence: 0.98,
                file: resolveDiagPath(rootDir, crateDir, sp?.file_name || 'Cargo.toml'),
                line: Number(sp?.line_start || 1),
                message: String(obj.message.message || 'Rust compiler error').slice(0, 140),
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
