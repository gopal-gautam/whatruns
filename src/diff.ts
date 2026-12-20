import type { WhatrunsConfig } from "./config.ts";
import { type ScanOptions, scan } from "./scan.ts";
import type { FileSource } from "./source.ts";
import { type Finding, maxSeverity, type ScanReport, SEVERITIES, type Severity } from "./types.ts";

/** Identity of a finding that ignores line numbers, so moved code is not "new". */
function findingIdentity(f: Finding): string {
  return `${f.ruleId}\0${f.file}\0${f.message}\0${f.executionId ?? ""}`;
}

export interface DiffOptions extends Omit<ScanOptions, "config"> {
  /** Config applied to both sides. Callers should load it from the *base* side. */
  config?: WhatrunsConfig;
}

/**
 * Compare two trees and return a report that contains only what `head` adds:
 * new execution points, and new findings (on new or existing execution points).
 * Removed execution points are listed in `report.diff.removed`.
 */
export function diff(base: FileSource, head: FileSource, options: DiffOptions = {}): ScanReport {
  const started = performance.now();
  const before = scan(base, options);
  const after = scan(head, options);

  const baseIds = new Set(before.executions.map((e) => e.id));
  const headIds = new Set(after.executions.map((e) => e.id));
  const baseFindings = new Set(before.findings.map(findingIdentity));
  const baseSuppressed = new Set(before.suppressed.map((s) => findingIdentity(s.finding)));

  const findings = after.findings.filter((f) => !baseFindings.has(findingIdentity(f)));
  const suppressed = after.suppressed.filter((s) => !baseSuppressed.has(findingIdentity(s.finding)));
  const touched = new Set(findings.map((f) => f.executionId).filter(Boolean));
  // Show new execution points, plus existing ones that gained a finding.
  const executions = after.executions.filter((e) => !baseIds.has(e.id) || touched.has(e.id));
  const removed = before.executions.filter((e) => !headIds.has(e.id));

  const counts = Object.fromEntries(SEVERITIES.map((s) => [s, 0])) as Record<Severity, number>;
  for (const f of findings) counts[f.severity]++;

  return {
    ...after,
    root: options.root ?? after.root,
    source: `${base.label}...${head.label}`,
    filesScanned: before.filesScanned + after.filesScanned,
    durationMs: Math.round(performance.now() - started),
    executions,
    findings,
    suppressed,
    summary: {
      executions: executions.filter((e) => e.kind !== "context").length,
      tools: [...new Set(executions.map((e) => e.tool))].sort(),
      findings: counts,
      highest: findings.length ? maxSeverity(...findings.map((f) => f.severity)) : null,
    },
    diff: {
      base: base.label,
      head: head.label,
      added: executions.filter((e) => !baseIds.has(e.id)).length,
      removed,
    },
  };
}
