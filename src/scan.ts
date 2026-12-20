import { createHash } from "node:crypto";
import picomatch from "picomatch";
import { type Baseline, baselineMatcher } from "./baseline.ts";
import { emptyConfig, matchIgnore, type WhatrunsConfig } from "./config.ts";
import { referencedScripts, resolveReference } from "./follow.ts";
import { COMMAND_RULES, CONTENT_RULES } from "./rules/index.ts";
import type { FileSource } from "./source.ts";
import { SURFACES } from "./surfaces/index.ts";
import {
  type ContextDocument,
  type ExecutionPoint,
  type Finding,
  maxSeverity,
  type ScanReport,
  SEVERITIES,
  type Severity,
  type Suppressed,
  type Surface,
  type SurfaceEmitter,
  severityRank,
  TRIGGERS,
} from "./types.ts";
import { VERSION } from "./version.ts";

export interface ScanOptions {
  /** Restrict to these surface ids. */
  surfaces?: string[];
  /** Config to apply. Defaults to an empty config (callers load it explicitly). */
  config?: WhatrunsConfig;
  /** Check the scripts and package.json scripts that commands run, one level deep (default: true). */
  followScripts?: boolean;
  /** Known findings to report as suppressed (see `whatruns --write-baseline`). */
  baseline?: Baseline;
  /** Override the surfaces list entirely (for tests / plugins). */
  surfaceList?: Surface[];
  /** Display root for the report. */
  root?: string;
}

export function executionId(surface: string, file: string, event = "", command = ""): string {
  return createHash("sha256").update(`${surface}\0${file}\0${event}\0${command}`).digest("hex").slice(0, 16);
}

function findingKey(f: Finding): string {
  return `${f.ruleId}\0${f.file}\0${f.line ?? ""}\0${f.message}\0${f.executionId ?? ""}`;
}

export function scan(source: FileSource, options: ScanOptions = {}): ScanReport {
  const started = performance.now();
  const config = options.config ?? emptyConfig();
  const wanted = options.surfaces ?? config.surfaces;
  const surfaces = (options.surfaceList ?? SURFACES).filter((s) => !wanted || wanted.includes(s.id));

  const paths = source.list();
  const executions: ExecutionPoint[] = [];
  const findings: Finding[] = [];
  const contexts: ContextDocument[] = [];
  const ids = new Set<string>();

  const readCache = new Map<string, string | undefined>();
  const read = (p: string) => {
    if (!readCache.has(p)) readCache.set(p, source.read(p));
    return readCache.get(p);
  };

  const emitterFor = (surface: Surface): SurfaceEmitter => ({
    execution(input) {
      let id = executionId(surface.id, input.file, input.event, input.command);
      for (let n = 2; ids.has(id); n++) id = executionId(surface.id, input.file, `${input.event}#${n}`, input.command);
      ids.add(id);
      executions.push({ id, surface: surface.id, tool: surface.tool, ...input });
      return id;
    },
    finding(f) {
      findings.push(f);
    },
    context(doc) {
      contexts.push(doc);
    },
  });

  let filesScanned = 0;
  for (const surface of surfaces) {
    const emit = emitterFor(surface);
    if (surface.scanFile && surface.patterns.length) {
      const isMatch = picomatch(surface.patterns, { dot: true });
      for (const path of paths) {
        if (!isMatch(path)) continue;
        const text = read(path);
        if (text === undefined) continue;
        filesScanned++;
        try {
          surface.scanFile({ path, text }, emit);
        } catch (err) {
          // A malformed file must never abort the scan.
          findings.push({
            ruleId: "parse-error",
            severity: "info",
            message: `${surface.tool} could not parse this file: ${(err as Error).message}`,
            file: path,
          });
        }
      }
    }
    surface.scanTree?.({ paths, read }, emit);
  }

  // Command rules, on the command itself and on the scripts it runs (one level deep).
  const invisible = CONTENT_RULES.find((r) => r.id === "invisible-unicode");
  const checkCommand = (text: string, exec: ExecutionPoint, file: string, line: number | undefined): Finding[] => {
    const out: Finding[] = [];
    for (const rule of COMMAND_RULES) {
      for (const hit of rule.checkCommand(text, exec)) {
        out.push({
          ruleId: rule.id,
          severity: hit.severity ?? rule.severity,
          message: hit.message,
          file,
          line,
          executionId: exec.id,
          fix: rule.fix,
        });
      }
    }
    if (invisible) {
      for (const hit of invisible.checkContent(text, { file, text, executionId: exec.id })) {
        out.push({
          ruleId: invisible.id,
          severity: hit.severity ?? invisible.severity,
          message: `command contains ${hit.message}`,
          file,
          line,
          executionId: exec.id,
          fix: invisible.fix,
        });
      }
    }
    return out;
  };
  const followCtx = { paths: new Set(paths), read };
  for (const exec of executions) {
    if (!exec.command || exec.kind === "context") continue;
    findings.push(...checkCommand(exec.command, exec, exec.file, exec.line));
    if (options.followScripts === false) continue;
    const followed = new Set<string>();
    for (const ref of referencedScripts(exec.command)) {
      const script = resolveReference(ref, exec.file, followCtx);
      if (!script) continue;
      // Report each problem once per script (at its first line), not once per matching line.
      for (const [line, text] of script.lines) {
        for (const f of checkCommand(text, exec, script.file, line)) {
          const key = `${f.file}\0${f.ruleId}\0${f.message}`;
          if (followed.has(key)) continue;
          followed.add(key);
          findings.push(f);
        }
      }
    }
  }

  // Content rules.
  for (const doc of contexts) {
    for (const rule of CONTENT_RULES) {
      for (const hit of rule.checkContent(doc.text, doc)) {
        findings.push({
          ruleId: rule.id,
          severity: hit.severity ?? rule.severity,
          message: hit.message,
          file: doc.file,
          line: hit.line,
          executionId: doc.executionId,
          fix: rule.fix,
        });
      }
    }
  }

  // Severity overrides, de-duplication and suppression.
  const seen = new Set<string>();
  const kept: Finding[] = [];
  const suppressed: Suppressed[] = [];
  const inBaseline = options.baseline ? baselineMatcher(options.baseline) : () => false;
  const baselineReason = `in baseline (${options.baseline?.file ?? "baseline"})`;
  for (const f of findings) {
    const override = config.severity[f.ruleId];
    if (override) f.severity = override;
    const key = findingKey(f);
    if (seen.has(key)) continue;
    seen.add(key);
    const ignore = matchIgnore(config, f);
    if (ignore) suppressed.push({ finding: f, reason: ignore.reason ?? `ignored in ${config.file ?? "config"}` });
    else if (inBaseline(f)) suppressed.push({ finding: f, reason: baselineReason });
    else kept.push(f);
  }
  kept.sort(
    (a, b) =>
      severityRank(b.severity) - severityRank(a.severity) ||
      a.file.localeCompare(b.file) ||
      (a.line ?? 0) - (b.line ?? 0),
  );

  const severityOf = new Map<string, Severity>();
  for (const f of kept) {
    if (f.executionId) severityOf.set(f.executionId, maxSeverity(severityOf.get(f.executionId), f.severity));
  }
  const withSeverity = executions
    .map((e) => ({ ...e, severity: maxSeverity(e.baseSeverity, severityOf.get(e.id)) }))
    .sort(
      (a, b) =>
        TRIGGERS.indexOf(a.trigger) - TRIGGERS.indexOf(b.trigger) ||
        severityRank(b.severity) - severityRank(a.severity) ||
        a.file.localeCompare(b.file) ||
        (a.line ?? 0) - (b.line ?? 0),
    );

  const counts = Object.fromEntries(SEVERITIES.map((s) => [s, 0])) as Record<Severity, number>;
  for (const f of kept) counts[f.severity]++;
  const highest = kept.length ? maxSeverity(...kept.map((f) => f.severity)) : null;

  return {
    schemaVersion: 1,
    tool: { name: "whatruns", version: VERSION },
    root: options.root ?? source.label,
    source: source.label,
    filesScanned,
    durationMs: Math.round(performance.now() - started),
    executions: withSeverity,
    findings: kept,
    suppressed,
    summary: {
      executions: withSeverity.filter((e) => e.kind !== "context").length,
      tools: [...new Set(withSeverity.map((e) => e.tool))].sort(),
      findings: counts,
      highest,
    },
  };
}

/** Does the report contain a finding at or above `threshold`? */
export function exceeds(report: ScanReport, threshold: Severity | "none"): boolean {
  if (threshold === "none") return false;
  return report.findings.some((f) => severityRank(f.severity) >= severityRank(threshold));
}
