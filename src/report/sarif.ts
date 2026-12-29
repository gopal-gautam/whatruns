import { createHash } from "node:crypto";
import { allRules } from "../rules/index.ts";
import type { ExecutionPoint, Finding, RuleMeta, ScanReport, Severity } from "../types.ts";

/** SARIF `level` for a severity. */
export function sarifLevel(s: Severity): "error" | "warning" | "note" {
  if (s === "critical" || s === "high") return "error";
  if (s === "medium") return "warning";
  return "note";
}

/** GitHub code scanning reads `security-severity` (0.0–10.0) to rank alerts. */
const SECURITY_SEVERITY: Record<Severity, string> = {
  critical: "9.5",
  high: "8.0",
  medium: "5.5",
  low: "3.0",
  info: "1.0",
};

const PARSE_ERROR_RULE: RuleMeta = {
  id: "parse-error",
  title: "Could not parse a tool config file",
  severity: "info",
  description:
    "A file that a surface understands could not be parsed. Its execution points may be missing from the report.",
  fix: "Check that the file is valid for the tool that reads it.",
};

function pascal(id: string): string {
  return id.replace(/(^|-)([a-z])/g, (_, __, c: string) => c.toUpperCase());
}

function fingerprint(f: Finding): string {
  return createHash("sha256")
    .update(`${f.ruleId}\0${f.file}\0${f.message}\0${f.executionId ?? ""}`)
    .digest("hex")
    .slice(0, 32);
}

const HELP_URI = "https://github.com/gopal-gautam/whatruns#rules";

export interface SarifOptions {
  /** Also emit suppressed findings, marked with SARIF `suppressions`. */
  includeSuppressed?: boolean;
}

export function renderSarif(report: ScanReport, options: SarifOptions = {}): string {
  const rules = [...allRules(), PARSE_ERROR_RULE];
  const index = new Map(rules.map((r, i) => [r.id, i]));
  const execs = new Map<string, ExecutionPoint>(report.executions.map((e) => [e.id, e]));

  const result = (f: Finding, suppression?: string) => {
    const exec = f.executionId ? execs.get(f.executionId) : undefined;
    const context = exec
      ? ` [${exec.tool}${exec.event ? ` ${exec.event}` : ""}, ${exec.trigger}${exec.command ? `: ${exec.command.split("\n")[0]}` : ""}]`
      : "";
    return {
      ruleId: f.ruleId,
      ruleIndex: index.get(f.ruleId) ?? -1,
      level: sarifLevel(f.severity),
      message: { text: `${f.message}${context}` },
      locations: [
        {
          physicalLocation: {
            artifactLocation: { uri: f.file, uriBaseId: "%SRCROOT%" },
            region: { startLine: f.line ?? 1 },
          },
        },
      ],
      partialFingerprints: { "whatrunsFinding/v1": fingerprint(f) },
      properties: {
        severity: f.severity,
        "security-severity": SECURITY_SEVERITY[f.severity],
        ...(exec ? { trigger: exec.trigger, tool: exec.tool, event: exec.event, command: exec.command } : {}),
      },
      ...(suppression ? { suppressions: [{ kind: "external", justification: suppression }] } : {}),
    };
  };

  const sarif = {
    $schema: "https://json.schemastore.org/sarif-2.1.0.json",
    version: "2.1.0",
    runs: [
      {
        tool: {
          driver: {
            name: "whatruns",
            semanticVersion: report.tool.version,
            informationUri: "https://github.com/gopal-gautam/whatruns",
            rules: rules.map((r) => ({
              id: r.id,
              name: pascal(r.id),
              shortDescription: { text: r.title },
              fullDescription: { text: r.description },
              help: { text: r.fix, markdown: `**${r.title}**\n\n${r.description}\n\n**Fix:** ${r.fix}` },
              helpUri: HELP_URI,
              defaultConfiguration: { level: sarifLevel(r.severity) },
              properties: {
                tags: ["security"],
                precision: "medium",
                "security-severity": SECURITY_SEVERITY[r.severity],
              },
            })),
          },
        },
        invocations: [{ executionSuccessful: true }],
        // Findings suppressed by config or baseline are left out unless asked for:
        // GitHub code scanning ignores SARIF `suppressions` and would open an alert
        // for each one. The JSON report always lists them.
        results: [
          ...report.findings.map((f) => result(f)),
          ...(options.includeSuppressed ? report.suppressed.map((s) => result(s.finding, s.reason)) : []),
        ],
        properties: {
          suppressedFindings: report.suppressed.length,
          executionPoints: report.summary.executions,
          tools: report.summary.tools,
        },
      },
    ],
  };
  return `${JSON.stringify(sarif, null, 2)}\n`;
}
