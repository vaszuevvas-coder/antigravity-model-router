---
name: deep-stress-auditor
description: Repo-agnostic polyglot static, security, concurrency, fuzzing, and stateful SHA-256 per-file audit engine (scripts/run-stress-audit.mjs, scripts/audit-ledger.mjs). Use for deep code audits, resumable whole-repo bug hunts, CWE scans, or stress tests.
---

# Universal Polyglot Deep Stress Auditor (SOTA 2026)

Zero-config polyglot audit engine (`JS/TS/Node/Browser`, `Python`, `Go`, `Rust`, `C/C++/C#/Java`, `HTML/CSS`, `JSON/YAML/TOML/Env`, `SQL`, `Shell`, `Docker/CI`) combining deterministic static analysis (Contour A) with optional native compilers/linters (Contour B).

## CLI Profiles
```bash
node <pluginRoot>/skills/deep-stress-auditor/scripts/run-stress-audit.mjs [targetDir]              # Fast default scan (<=3s)
node <pluginRoot>/skills/deep-stress-auditor/scripts/run-stress-audit.mjs [targetDir] --deslop     # + Ousterhout structural lint (module-cycle, tangle, shallow-module, layout)
node <pluginRoot>/skills/deep-stress-auditor/scripts/run-stress-audit.mjs [targetDir] --fuzz       # + Sandboxed property fuzzing & ddmin
node <pluginRoot>/skills/deep-stress-auditor/scripts/run-stress-audit.mjs [targetDir] --deep --json # + Contour B native checkers + deslop + fuzz
node <pluginRoot>/scripts/run-sandboxed-audit.mjs stress [targetDir] --fuzz --json                 # Read-only Node --permission sandbox (--no-sandbox to opt out)
node <pluginRoot>/skills/deep-stress-auditor/scripts/run-webapp-dogfood.mjs <url-or-html> [--json] # + Agent-Browser / @eN DOM QA
# Optional flags: --deslop | --allow <path> | --update-allow | --native | --json | --fail-on=critical|high|medium|none
```
Use `--json` or pipe noisy legacy output through `<pluginRoot>/core/obs-masker.mjs --stdin` / `gpu_distill` so huge repositories never bloat context.

## 6-Tier Audit Matrix
- **[T1] Syntax & Manifests**: Checks JS/ESM/CJS/TS/JSON/JSONC/HTML `<script>`/YAML/Env/Dockerfile/braces, `package.json` `main`/`exports`/`bin`, UTF-16/BOM+shebang, Windows backslash imports, and case mismatches.
- **[T2] Architecture & Dead Seams**: Validates cross-file relative imports, `named` vs `default` exports, Tarjan SCC cycles, missing/unused deps, orphan modules, **Blast Radius** hubs (`reverseDeps * log2(2 + cyclomaticComplexity)`), and (`--deslop` / `--deep`) Ousterhout structural checks (`DESLOP_MODULE_CYCLE`, `DESLOP_TANGLE`, `DESLOP_SHALLOW_MODULE`, `DESLOP_WIDE_DIRECTORY`, `DESLOP_LONG_FILE` with `.allow` baseline suppression).
- **[T3] Security, Secrets & ReDoS**: Intra-procedural `Source -> Sink` taint across JS/TS/Python/Go (CWE-78/89/22/918/79/502/95/1321), Shannon-entropy secret scans, `.env.example` drift, and `node:vm`-timed dynamic ReDoS probes (`>40ms`).
- **[T4] Concurrency & Resource Leaks**: Floating promises, `.forEach(async ...)`, `new Promise(async ...)`, TOCTOU `existsSync -> writeFileSync` races, unclosed handles, untracked `setInterval`, and unbounded `while(true)` loops.
- **[T5] UI-API & DOM Contracts**: Matches frontend `fetch`/`axios`/`ipcRenderer` endpoints against Express/Fastify/Hono/Next/FastAPI/Flask/Go routes and `ipcMain` channels, plus `getElementById`/`querySelector('#...')` against HTML IDs.
- **[T6] Sandboxed Fuzzing + `ddmin` (`--fuzz`)**: Executes isolated `node:worker_threads` (`fs`, `child_process`, `net`, `fetch`, `process.exit` blocked — 0 disk mutations) against pure exported parsers/validators with adversarial primitives (`null/NaN/Infinity`, NUL/RTL/surrogates, `../`, `__proto__`, 60-deep objects, 50 KB inputs, 200-step heap retention) and minimizes crashes via `<pluginRoot>/skills/delta-bug-minimizer/scripts/ddmin-runner.mjs`.

## Two-Phase Neuro-Symbolic Protocol
1. **Discover**: Run `run-stress-audit.mjs [targetDir] --fuzz` (or `--deep`) to gather ranked `[CRITICAL / HIGH / MEDIUM / INFO]` candidates with `file:line`, CWE tags, `minimalRepro`, and `Top Blast Radius Hubs`.
2. **Verify & Fix**: Slice flagged `file:line` symbols via `ram_slice` or `<pluginRoot>/skills/program-slicer-ocd/scripts/slice-variable.mjs`, prune upstream-sanitized false positives, check sister hubs from `Top Blast Radius Hubs`, store temporary repros strictly under `<artifactDir>/scratch/`, patch via `edit_file`, and re-run `run-stress-audit.mjs` to confirm `status: PASSED`.

## Stateful Per-File Deep Audit (Resumable)
Check `<skill_dir>/scripts/audit-ledger.mjs status` before starting a whole-repo bug hunt so context compaction or new sessions resume from exact SHA-256 checkpoints instead of re-scanning finished files or fixing unverified `raw` noise:
```bash
node <pluginRoot>/skills/deep-stress-auditor/scripts/audit-ledger.mjs init [targetDir] --json
node <pluginRoot>/skills/deep-stress-auditor/scripts/audit-ledger.mjs status [targetDir] --json
node <pluginRoot>/skills/deep-stress-auditor/scripts/audit-ledger.mjs report [targetDir] [--out report.md]
```
- **Automated fan-out**: Invoke `run_workflow` with `ScriptPath` set to `<skill_dir>/scripts/run-file-audit.py` to scan 1–3 file batches in durable waves, verify all `P0`/`P1`/`P2` findings against real callers (`raw -> verified | false_positive -> fixed -> tested`), and output the grouped report.
- **Full CLI & lifecycle reference**: Read [references/file-audit-protocol.md](references/file-audit-protocol.md) for batch flags, stale-claim recovery, and finding triage commands.
