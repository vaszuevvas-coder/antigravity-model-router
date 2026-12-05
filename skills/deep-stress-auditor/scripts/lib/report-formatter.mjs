/**
 * @file report-formatter.mjs
 * @description Deduplicates, ranks (CRITICAL -> HIGH -> MEDIUM -> INFO) and formats compact JSON/Markdown audit reports.
 */

const SEV_ORDER = Object.freeze(Object.assign(Object.create(null), {
  CRITICAL: 0,
  HIGH: 1,
  MEDIUM: 2,
  INFO: 3,
}));

function getBlockingSeverities(failOn = 'high') {
  const mode = String(failOn || 'high').toLowerCase();
  if (mode === 'none') return new Set();
  if (mode === 'critical') return new Set(['CRITICAL']);
  if (mode === 'medium') return new Set(['CRITICAL', 'HIGH', 'MEDIUM']);
  return new Set(['CRITICAL', 'HIGH']);
}

export function buildAuditReport(opts = {}) {
  const {
    targetDir = '.',
    profile = 'fast',
    elapsedMs = 0,
    scannedFiles = 0,
    truncated = false,
    maxFiles = 5000,
    stack = {},
    blastRadiusHubs = [],
    nativeTools = [],
    rawFindings = [],
    failOn = 'high',
    maxOutputFindings = 80,
  } = opts && typeof opts === 'object' ? opts : {};
  const dedup = new Map();
  for (const f of rawFindings || []) {
    if (!f || !f.ruleId) continue;
    const file = String(f.file || '');
    const hasLine = typeof f.line === 'number' || (typeof f.line === 'string' && f.line.trim() !== '');
    const parsedLine = hasLine ? Number(f.line) : Number.NaN;
    const line = Number.isFinite(parsedLine) && parsedLine >= 1 ? Math.floor(parsedLine) : 1;
    const ruleId = String(f.ruleId);
    const severity = typeof f.severity === 'string' && Object.hasOwn(SEV_ORDER, f.severity) ? f.severity : 'INFO';
    const hasConf = typeof f.confidence === 'number' || (typeof f.confidence === 'string' && f.confidence.trim() !== '');
    const parsedConf = hasConf ? Number(f.confidence) : 0.8;
    const confidence = Number((Number.isFinite(parsedConf) ? parsedConf : 0.8).toFixed(2));
    const message = String(f.message || '').slice(0, 200);
    const evidence = String(f.evidence || '').slice(0, 160);

    const entry = {
      tier: f.tier || 'T1',
      ruleId,
      severity,
      cwe: f.cwe || 'CWE-1006',
      confidence,
      file,
      line,
      message,
      evidence,
    };

    const key = JSON.stringify([file, line, ruleId, message.trim(), evidence.trim()]);
    const existing = dedup.get(key);
    if (!existing) {
      dedup.set(key, entry);
    } else {
      const existingSev = SEV_ORDER[existing.severity] ?? 9;
      const candidateSev = SEV_ORDER[entry.severity] ?? 9;
      if (candidateSev < existingSev || (candidateSev === existingSev && entry.confidence > existing.confidence)) {
        dedup.set(key, entry);
      }
    }
  }

  const sorted = Array.from(dedup.values()).sort((a, b) => {
    const sa = SEV_ORDER[a.severity] ?? 9;
    const sb = SEV_ORDER[b.severity] ?? 9;
    if (sa !== sb) return sa - sb;
    if (b.confidence !== a.confidence) return b.confidence - a.confidence;
    const fileCmp = a.file.localeCompare(b.file);
    if (fileCmp !== 0) return fileCmp;
    if (a.line !== b.line) return a.line - b.line;
    const ruleCmp = a.ruleId.localeCompare(b.ruleId);
    if (ruleCmp !== 0) return ruleCmp;
    const msgCmp = a.message.localeCompare(b.message);
    if (msgCmp !== 0) return msgCmp;
    return a.evidence.localeCompare(b.evidence);
  });

  const summary = { CRITICAL: 0, HIGH: 0, MEDIUM: 0, INFO: 0, total: sorted.length };
  for (const f of sorted) {
    if (Object.hasOwn(summary, f.severity)) summary[f.severity]++;
  }

  const blocking = getBlockingSeverities(failOn);
  const failedFiles = new Set(sorted.filter((f) => blocking.has(f.severity)).map((f) => f.file));
  const blockingCount = sorted.filter((f) => blocking.has(f.severity)).length;
  const passed = blockingCount === 0;

  const hasMaxCap = typeof maxOutputFindings === 'number' || (typeof maxOutputFindings === 'string' && maxOutputFindings.trim() !== '');
  const parsedMaxCap = hasMaxCap ? Number(maxOutputFindings) : Number.NaN;
  const effectiveMaxFindings = Number.isFinite(parsedMaxCap) && parsedMaxCap >= 0
    ? Math.floor(parsedMaxCap)
    : 80;
  const shownFindings = sorted.slice(0, effectiveMaxFindings);
  const truncatedCount = Math.max(0, sorted.length - shownFindings.length);

  return {
    status: passed ? 'PASSED' : 'FAILED',
    target: targetDir,
    profile,
    elapsedMs: Math.round(elapsedMs),
    scanned: scannedFiles,
    truncated: Boolean(truncated),
    maxFiles,
    passed: Math.max(0, scannedFiles - failedFiles.size),
    failed: blockingCount,
    stack,
    summary,
    blastRadiusHubs: (blastRadiusHubs || []).slice(0, 8),
    nativeTools: nativeTools || [],
    findings: shownFindings,
    truncatedCount,
  };
}

export function formatCliMarkdownReport(rawReport) {
  const report = rawReport && typeof rawReport === 'object' ? rawReport : {};
  const summary = report.summary && typeof report.summary === 'object' ? report.summary : {};
  const findings = Array.isArray(report.findings) ? report.findings : [];
  const nativeTools = Array.isArray(report.nativeTools) ? report.nativeTools : [];
  const blastRadiusHubs = Array.isArray(report.blastRadiusHubs) ? report.blastRadiusHubs : [];
  const parsedTruncated = Number(report.truncatedCount);
  const truncatedCount = Number.isFinite(parsedTruncated) && parsedTruncated > 0 ? Math.floor(parsedTruncated) : 0;
  const crit = Number(summary.CRITICAL) || 0;
  const high = Number(summary.HIGH) || 0;
  const med = Number(summary.MEDIUM) || 0;
  const info = Number(summary.INFO) || 0;
  const parsedSummaryTotal = Number(summary.total);
  const summaryTotal = Number.isFinite(parsedSummaryTotal) && parsedSummaryTotal > 0
    ? Math.floor(parsedSummaryTotal)
    : (crit + high + med + info);

  const lines = [];
  const langs = Array.isArray(report.stack?.languages) && report.stack.languages.length > 0
    ? report.stack.languages.join(', ')
    : 'none';
  const fws = Array.isArray(report.stack?.frameworks) && report.stack.frameworks.length > 0
    ? ` | frameworks: ${report.stack.frameworks.join(', ')}`
    : '';
  lines.push(`# Deep Stress Audit: ${report.status ?? 'UNKNOWN'} (${report.profile ?? 'fast'}, ${report.elapsedMs ?? 0}ms)`);
  lines.push(`Target: ${report.target ?? '.'}`);
  lines.push(`Stack: [${langs}]${fws} | Files: ${report.scanned ?? 0}${report.truncated ? ` (capped at ${report.maxFiles ?? 0})` : ''}`);
  lines.push(
    `Summary: CRITICAL=${crit} HIGH=${high} MEDIUM=${med} INFO=${info}`
  );

  if (nativeTools.length > 0) {
    lines.push(`Native Contour B: ${nativeTools.map((t) => `${t?.tool ?? 'unknown'}(exit=${t?.exitCode ?? 'n/a'})`).join(', ')}`);
  }

  if (blastRadiusHubs.length > 0) {
    lines.push('\n## Top Blast Radius Hubs');
    for (const h of blastRadiusHubs.slice(0, 5)) {
      if (!h || typeof h !== 'object') continue;
      lines.push(`- ${h.file} (revDeps=${h.reverseDeps}, CC=${h.cyclomaticComplexity}, lines=${h.linesCount}, score=${h.hubScore})`);
    }
  }

  if (findings.length > 0) {
    lines.push('\n## Findings (Ranked)');
    for (const f of findings) {
      if (!f || typeof f !== 'object') continue;
      const ev = f.evidence ? ` | ${f.evidence}` : '';
      lines.push(`[${f.severity} | ${f.tier} ${f.ruleId} | ${f.cwe} | conf:${f.confidence}] ${f.file}:${f.line} — ${f.message}${ev}`);
    }
    if (truncatedCount > 0) {
      lines.push(`... (${truncatedCount} lower-priority findings omitted)`);
    }
  } else if (truncatedCount > 0 || summaryTotal > 0) {
    const omitted = truncatedCount > 0 ? truncatedCount : summaryTotal;
    lines.push('\n## Findings (Ranked)');
    lines.push(`... (${omitted} findings omitted)`);
  } else {
    lines.push('\nNo issues detected.');
  }
  return lines.join('\n');
}
