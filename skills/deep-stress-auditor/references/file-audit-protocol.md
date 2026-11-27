# Stateful Per-File Deep Audit Protocol

Use this workflow when conducting a deep, multi-turn or whole-repository bug hunt where chat context compaction or session restarts would otherwise erase progress.

## Ledger Location & Defaults
- **Ledger path**: `~/.cache/deep-stress-auditor/ledgers/<sha256(absTarget).slice(0,12)>.json` (keeps target git working tree clean; override via `--ledger <path>` or `AUDIT_LEDGER_DIR`).
- **Default scope**: All source files **including tests** (`excludeTests: false`). Pass `--exclude-tests` to skip tests or `--all-files` to include JSON/Markdown/config files.
- **Batch sizing & priority**: Defaults to `batchSize: 1` (1 file per agent for maximum depth) ordered by `blastScore` descending (highest-impact hubs first). Pass `--batch-size 3` to group small files in the same directory.

## CLI Reference (`scripts/audit-ledger.mjs`)
```bash
# 1. Initialize or incrementally refresh queue (SHA-256 skips unchanged scanned files)
node <skillRoot>/scripts/audit-ledger.mjs init [targetDir] [--exclude-tests] [--include src,lib] [--json]

# 2. Inspect current progress and recommended next action
node <skillRoot>/scripts/audit-ledger.mjs status [targetDir] --json

# 3. Claim next N batches (marks files in_progress with 30m stale-claim TTL)
node <skillRoot>/scripts/audit-ledger.mjs next [targetDir] --count 5 --claim --json

# 4. Record scan completion + raw findings via stdin JSON
node <skillRoot>/scripts/audit-ledger.mjs record [targetDir] --stdin --json

# 5. Triage findings (raw -> verified | false_positive -> fixed -> tested)
node <skillRoot>/scripts/audit-ledger.mjs triage [targetDir] --id AUD-001 --status verified --note "Confirmed caller X passes null" --json
node <skillRoot>/scripts/audit-ledger.mjs triage [targetDir] --stdin --json

# 6. List filtered findings or export grouped Markdown report
node <skillRoot>/scripts/audit-ledger.mjs list [targetDir] --status verified --priority P0,P1 --json
node <skillRoot>/scripts/audit-ledger.mjs report [targetDir] [--out report.md] [--include-fp]

# 7. Reclaim stale in-progress claims or wipe ledger for a clean restart
node <skillRoot>/scripts/audit-ledger.mjs reset [targetDir] --pending-only
```

## Automated `run_workflow` Orchestration (`scripts/run-file-audit.py`)
Invoke `run_workflow` with `ScriptPath` pointing to `<skillRoot>/scripts/run-file-audit.py` and optional `Args`:
- `target_dir` (string): Repository root (defaults to active workspace).
- `concurrency` (int, default `5`): Parallel agents per wave; every wave writes checkpoints to disk immediately.
- `max_batches` (int, default `0`): Cap batches per run (`0` = scan all remaining batches).
- `verify_raw` (bool, default `true`): Runs caller-verification agents across `P0`, `P1`, and `P2` findings.
- `exclude_tests` (bool, default `false`): Skip test files when `true`.
- `report_out` (string, optional): Output path for the final Markdown report.

## Priority & Anti-Nitpick Rubric
- **P0**: Crash, silent data loss/corruption, security vulnerability, deadlock, or permanently broken core path.
- **P1**: Real logic error, race condition, resource/timer/handle leak, swallowed exception, or cross-module contract mismatch.
- **P2**: Reproducible edge-case failure or flaky/broken test assertion.
- Exclude style preferences, speculative refactors, and scenarios prevented by upstream validation.
