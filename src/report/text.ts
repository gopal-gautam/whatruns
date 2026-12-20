import {
  type ExecutionPoint,
  type Finding,
  type ScanReport,
  type Severity,
  severityRank,
  TRIGGER_INFO,
  TRIGGERS,
} from "../types.ts";

export interface TextOptions {
  color: boolean;
  onlyFindings?: boolean;
  failOn?: Severity | "none";
}

type Paint = (s: string) => string;

function palette(color: boolean) {
  const wrap =
    (open: number, close = 39): Paint =>
    (s) =>
      color ? `\x1b[${open}m${s}\x1b[${close}m` : s;
  return {
    bold: wrap(1, 22),
    dim: wrap(2, 22),
    red: wrap(31),
    yellow: wrap(33),
    blue: wrap(34),
    magenta: wrap(35),
    cyan: wrap(36),
    green: wrap(32),
    gray: wrap(90),
    bgRed: wrap(41, 49),
  };
}

const LABEL: Record<Severity, string> = {
  critical: "CRITICAL",
  high: "HIGH",
  medium: "MEDIUM",
  low: "LOW",
  info: "INFO",
};

export function oneLine(command: string, max = 100): string {
  const lines = command.split(/\r?\n/).filter((l) => l.trim());
  let s = (lines[0] ?? "").trim();
  if (lines.length > 1) s += ` … (+${lines.length - 1} lines)`;
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

export function renderText(report: ScanReport, opts: TextOptions): string {
  const c = palette(opts.color);
  const sev = (s: Severity, text = LABEL[s]): string => {
    const padded = text.padEnd(8);
    switch (s) {
      case "critical":
        return c.bold(c.red(padded));
      case "high":
        return c.red(padded);
      case "medium":
        return c.yellow(padded);
      case "low":
        return c.blue(padded);
      default:
        return c.gray(padded);
    }
  };
  const loc = (file: string, line?: number) => c.cyan(line ? `${file}:${line}` : file);

  const out: string[] = [];
  out.push(
    `${c.bold("whatruns")} ${c.dim(`v${report.tool.version}`)} ${c.dim("·")} ${report.root} ${c.dim(`· ${report.filesScanned} files parsed · ${report.durationMs} ms`)}`,
  );
  if (report.diff) {
    out.push(
      c.dim(`diff ${report.diff.base} → ${report.diff.head}: showing only what the head adds or newly triggers`),
    );
  }

  const byExec = new Map<string, Finding[]>();
  const configFindings: Finding[] = [];
  for (const f of report.findings) {
    if (f.executionId) {
      const list = byExec.get(f.executionId) ?? [];
      list.push(f);
      byExec.set(f.executionId, list);
    } else configFindings.push(f);
  }

  const where = (f: Finding, execFile: string) => {
    if (f.file !== execFile) return c.dim(` (in ${f.file}${f.line ? `:${f.line}` : ""})`);
    return f.line ? c.dim(` (line ${f.line})`) : "";
  };
  const renderFindings = (list: Finding[], indent: string, execFile: string): string[] =>
    list.map(
      (f) =>
        `${indent}${c.red("✖")} ${sev(f.severity, f.severity)} ${c.bold(f.ruleId)} ${f.message}${where(f, execFile)}`,
    );

  let hiddenContexts = 0;
  for (const trigger of TRIGGERS) {
    const execs = report.executions.filter((e) => e.trigger === trigger);
    if (!execs.length) continue;
    const visible = execs.filter((e) => {
      const has = byExec.has(e.id);
      if (e.kind === "context" && !has) {
        hiddenContexts++;
        return false;
      }
      return !opts.onlyFindings || has;
    });
    if (!visible.length) continue;
    const info = TRIGGER_INFO[trigger];
    out.push("");
    out.push(`${c.bold(c.magenta(info.label))} ${c.dim(`— ${info.description}`)}`);
    for (const e of visible) out.push(...renderExecution(e, byExec.get(e.id) ?? []));
  }

  function renderExecution(e: ExecutionPoint & { severity: Severity }, list: Finding[]): string[] {
    const lines: string[] = [];
    const title = `${e.tool}${e.event ? c.dim(` · ${e.event}`) : ""}`;
    lines.push(`  ${sev(e.severity)} ${title}  ${loc(e.file, e.line)}`);
    if (e.command) lines.push(`           ${c.dim("$")} ${oneLine(e.command)}`);
    if (e.note) lines.push(`           ${c.dim(e.note)}`);
    lines.push(...renderFindings(list, "           ", e.file));
    return lines;
  }

  if (configFindings.length) {
    out.push("");
    out.push(
      `${c.bold(c.magenta("CONFIGURATION"))} ${c.dim("— settings that change what agents and tools are allowed to do")}`,
    );
    for (const f of configFindings) {
      out.push(`  ${sev(f.severity)} ${c.bold(f.ruleId)}  ${loc(f.file, f.line)}`);
      out.push(`           ${f.message}`);
    }
  }

  if (report.diff?.removed.length && !opts.onlyFindings) {
    out.push("");
    out.push(`${c.bold(c.magenta("REMOVED"))} ${c.dim("— execution points that no longer exist in the head")}`);
    for (const e of report.diff.removed) {
      out.push(`  ${c.dim("-")} ${e.tool}${e.event ? c.dim(` · ${e.event}`) : ""}  ${loc(e.file, e.line)}`);
    }
  }

  // Summary.
  out.push("");
  const s = report.summary;
  if (report.diff) {
    out.push(
      `${c.bold(String(report.diff.added))} new execution point(s), ${report.diff.removed.length} removed · ` +
        `new findings: ${
          (["critical", "high", "medium", "low", "info"] as const)
            .filter((k) => s.findings[k] > 0)
            .map((k) => `${s.findings[k]} ${k}`)
            .join(", ") || "none"
        }`,
    );
  }
  const counts = (["critical", "high", "medium", "low", "info"] as const)
    .filter((k) => s.findings[k] > 0)
    .map((k) => `${s.findings[k]} ${k}`);
  const contextCount = report.executions.filter((e) => e.kind === "context").length;
  if (!report.diff)
    out.push(
      `${c.bold(String(s.executions))} execution points across ${s.tools.filter((t) => report.executions.some((e) => e.tool === t && e.kind !== "context")).length} tools` +
        `${contextCount ? `, ${contextCount} agent instruction files` : ""}` +
        ` · findings: ${counts.length ? counts.join(", ") : "none"}`,
    );
  if (hiddenContexts && !opts.onlyFindings) {
    out.push(c.dim(`${hiddenContexts} instruction file(s) without findings not shown (see --format json)`));
  }
  if (report.suppressed.length) {
    out.push(
      c.yellow(
        `${report.suppressed.length} finding(s) suppressed by repository config or baseline — scanning someone else's repo? use --no-config`,
      ),
    );
  }
  if (opts.failOn && opts.failOn !== "none") {
    const threshold = severityRank(opts.failOn);
    const failing = report.findings.filter((f) => severityRank(f.severity) >= threshold).length;
    out.push(
      failing
        ? c.red(c.bold(`✖ ${failing} finding(s) at or above "${opts.failOn}" — review before you trust this folder.`))
        : c.green(`✔ nothing at or above "${opts.failOn}".`),
    );
  }
  return `${out.join("\n")}\n`;
}
