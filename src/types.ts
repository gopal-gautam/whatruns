/**
 * Core data model for whatruns.
 *
 * A scan produces two things:
 *  - `ExecutionPoint`s: every place where a file in the repository can make some
 *    tool run a command (or load text into an AI agent's context), together with
 *    *when* that happens (the trigger).
 *  - `Finding`s: things about those execution points (or about configuration)
 *    that deserve a human's attention, each with a severity and a rule id.
 */

export const SEVERITIES = ["info", "low", "medium", "high", "critical"] as const;
export type Severity = (typeof SEVERITIES)[number];

export function severityRank(s: Severity): number {
  return SEVERITIES.indexOf(s);
}

export function maxSeverity(...values: Array<Severity | undefined>): Severity {
  let best: Severity = "info";
  for (const v of values) {
    if (v && severityRank(v) > severityRank(best)) best = v;
  }
  return best;
}

export function isSeverity(v: unknown): v is Severity {
  return typeof v === "string" && (SEVERITIES as readonly string[]).includes(v);
}

/**
 * When does an execution point fire? Ordered roughly by how early it fires
 * after `git clone`.
 */
export const TRIGGERS = [
  "on-open",
  "on-container",
  "on-enter",
  "on-session",
  "on-agent-event",
  "on-command",
  "on-install",
  "on-git",
  "on-ci",
  "in-context",
] as const;
export type Trigger = (typeof TRIGGERS)[number];

export const TRIGGER_INFO: Record<Trigger, { label: string; description: string }> = {
  "on-open": {
    label: "ON OPEN",
    description: "runs when the folder is opened (and trusted) in an editor",
  },
  "on-container": {
    label: "ON CONTAINER",
    description: "runs when a dev container is created or started",
  },
  "on-enter": {
    label: "ON ENTER",
    description: "runs when your shell enters the directory",
  },
  "on-session": {
    label: "ON SESSION",
    description: "runs when an AI agent session starts in this repo",
  },
  "on-agent-event": {
    label: "ON AGENT EVENT",
    description: "runs automatically during an agent session (tool calls, prompts, stops)",
  },
  "on-command": {
    label: "ON COMMAND",
    description: "runs when you invoke a repo-defined agent command",
  },
  "on-install": {
    label: "ON INSTALL",
    description: "runs when you install dependencies",
  },
  "on-git": {
    label: "ON GIT",
    description: "runs on git operations (commit, push, checkout)",
  },
  "on-ci": {
    label: "ON CI",
    description: "runs in CI with repository credentials",
  },
  "in-context": {
    label: "IN CONTEXT",
    description: "text loaded into an AI agent's instructions",
  },
};

export type ExecutionKind =
  | "hook"
  | "mcp-server"
  | "task"
  | "lifecycle"
  | "git-hook"
  | "script"
  | "helper"
  | "agent-command"
  | "context"
  | "ci-agent";

export interface ExecutionPoint {
  /** Stable identifier derived from surface, file, event and command. */
  id: string;
  /** Surface id, e.g. `claude-code`. */
  surface: string;
  /** Human readable tool name, e.g. `Claude Code`. */
  tool: string;
  trigger: Trigger;
  kind: ExecutionKind;
  /** Tool-specific event, e.g. `SessionStart`, `folderOpen`, `postCreateCommand`. */
  event?: string;
  /** The command line that would run (or URL for remote MCP servers). */
  command?: string;
  /** Repo-relative path using forward slashes. */
  file: string;
  /** 1-based line number, when known. */
  line?: number;
  /** Extra context shown to humans, e.g. "runs on the host, outside the container". */
  note?: string;
  /** Severity of the execution point itself, before any rule findings. */
  baseSeverity: Severity;
  /** Environment variables passed to the command, if declared. */
  env?: Record<string, string>;
}

export interface Finding {
  ruleId: string;
  severity: Severity;
  message: string;
  file: string;
  line?: number;
  /** The execution point this finding is about, if any. */
  executionId?: string;
  /** Short remediation advice. */
  fix?: string;
}

/** Text content that reaches an agent's context; scanned by content rules. */
export interface ContextDocument {
  file: string;
  text: string;
  executionId: string;
}

export interface SurfaceResult {
  executions: ExecutionPoint[];
  findings: Finding[];
  contexts: ContextDocument[];
}

export interface ScanFile {
  path: string;
  text: string;
}

export interface TreeContext {
  /** Every repo-relative path in the tree (files only, plus `dir/.git` markers). */
  paths: readonly string[];
  read(path: string): string | undefined;
}

/**
 * A surface knows how one tool (Claude Code, VS Code, npm, ...) turns repository
 * files into execution. Adding support for a new tool means adding a surface.
 */
export interface Surface {
  id: string;
  tool: string;
  description: string;
  /** Glob patterns (picomatch, dot files included) of files this surface parses. */
  patterns: string[];
  /** Parse one matching file. */
  scanFile?(file: ScanFile, out: SurfaceEmitter): void;
  /** Inspect the whole tree (for things that are not single files). */
  scanTree?(tree: TreeContext, out: SurfaceEmitter): void;
}

export interface ExecutionInput extends Omit<ExecutionPoint, "id" | "surface" | "tool"> {}

export interface SurfaceEmitter {
  /** Record an execution point; returns its id. */
  execution(input: ExecutionInput): string;
  finding(finding: Finding): void;
  /** Register text that is loaded into an AI agent's context. */
  context(doc: { file: string; text: string; executionId: string }): void;
}

export interface RuleMeta {
  id: string;
  title: string;
  severity: Severity;
  description: string;
  fix: string;
}

export interface RuleHit {
  message: string;
  severity?: Severity;
  line?: number;
}

/** A rule applied to every command an execution point would run. */
export interface CommandRule extends RuleMeta {
  checkCommand(command: string, exec: ExecutionPoint): RuleHit[];
}

/** A rule applied to text that is loaded into an agent's context. */
export interface ContentRule extends RuleMeta {
  checkContent(text: string, doc: ContextDocument): RuleHit[];
}

export interface Suppressed {
  finding: Finding;
  reason: string;
}

export interface ScanReport {
  schemaVersion: 1;
  tool: { name: "whatruns"; version: string };
  root: string;
  source: string;
  filesScanned: number;
  durationMs: number;
  executions: Array<ExecutionPoint & { severity: Severity }>;
  findings: Finding[];
  suppressed: Suppressed[];
  summary: {
    executions: number;
    tools: string[];
    findings: Record<Severity, number>;
    highest: Severity | null;
  };
  /** Present for `whatruns diff`: the report then only contains what head adds. */
  diff?: {
    base: string;
    head: string;
    /** Number of execution points that are new in head. */
    added: number;
    /** Execution points present in base but gone from head. */
    removed: Array<ExecutionPoint & { severity: Severity }>;
  };
}
