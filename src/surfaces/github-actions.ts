import type { Severity, Surface, SurfaceEmitter } from "../types.ts";
import { asString, isRecord, lineOf, parseJsonc, parseYaml } from "../util/parse.ts";

/**
 * AI agents in GitHub Actions workflows.
 *
 * A workflow is dangerous when (1) outsiders can trigger it, (2) their text or
 * their checked-out code reaches the agent, and (3) the agent can act (shell
 * without approval, write token, secrets). This surface reports every AI agent
 * step as an `on-ci` execution point and emits the `ci-*` config findings.
 *
 * To support another agent action, add an adapter to `ADAPTERS`.
 */

/** Events an outsider (any GitHub user) can cause. */
const OUTSIDER_EVENTS = new Set([
  "pull_request_target",
  "workflow_run",
  "issues",
  "issue_comment",
  "pull_request_review",
  "pull_request_review_comment",
  "discussion",
  "discussion_comment",
]);
/** Events that run with secrets and a (possibly) write-scoped token, but on PR-controlled input. */
const PRIVILEGED_PR_EVENTS = new Set([
  "pull_request_target",
  "workflow_run",
  "issue_comment",
  "pull_request_review",
  "pull_request_review_comment",
]);

/** Attacker-controlled fields of the event payload (after zizmor's "arbitrary" contexts). */
const UNTRUSTED_FIELDS = [
  String.raw`github\.event\.(?:issue|pull_request|discussion)\.(?:title|body)`,
  String.raw`github\.event\.(?:comment|review|review_comment|answer)\.body`,
  String.raw`github\.event\.pull_request\.head\.(?:ref|label|repo\.default_branch)`,
  String.raw`github\.event\.pull_request\.labels\.[^}]*?\.name`,
  String.raw`github\.event\.head_commit\.(?:message|author\.(?:name|email))`,
  String.raw`github\.event\.commits\.[^}]*?\.(?:message|author\.(?:name|email))`,
  String.raw`github\.event\.pages\.[^}]*?\.page_name`,
  String.raw`github\.event\.workflow_run\.(?:head_branch|head_commit\.message|display_title)`,
  String.raw`github\.event\.release\.(?:name|body)`,
  String.raw`github\.head_ref`,
  // whole objects: toJSON(github.event), github.event.issue, ...
  String.raw`toJSON\(\s*github\.event[^)]*\)`,
  String.raw`github\.event\.(?:issue|comment|pull_request|review|discussion)\s*(?=\}\})`,
];
const UNTRUSTED_EXPR = new RegExp(String.raw`\$\{\{[^}]*?(${UNTRUSTED_FIELDS.join("|")})[^}]*\}\}`, "g");

/** Refs that point at PR-controlled code. */
const PR_HEAD_REF =
  /pull_request\.head\.(?:sha|ref)|github\.head_ref|refs\/pull\/|workflow_run\.head_(?:sha|branch)|github\.event\.issue\.number|github\.event\.number/;

const ACTOR_GATE = /author_association|github\.(?:triggering_)?actor\b|sender\.login|\.permission\b/;

/** What an adapter learned about one step. */
interface AgentFacts {
  /** Text the agent receives as instructions (may be empty in "tag mode"). */
  prompt: string;
  /** Unrestricted capabilities, e.g. "--dangerously-skip-permissions". */
  dangerous: string[];
  /** Reasons the action's own actor check is bypassed. */
  openTrigger: string[];
  /** Does the action check that the triggering actor has write access by default? */
  checksActor: boolean;
  /** Does the action restore agent config files from the base branch on PRs? */
  restoresConfig?: boolean;
}

type Inputs = Record<string, string>;

interface Adapter {
  name: string;
  match: RegExp;
  facts(inputs: Inputs): AgentFacts;
}

const isTrue = (v: string | undefined) => v !== undefined && /^(?:true|yes|1)$/i.test(v.trim());
const isStar = (v: string | undefined) => v !== undefined && /(?:^|[\s,])\*(?:$|[\s,])/.test(v.trim());

function claudeArgsDanger(args: string): string[] {
  const out: string[] = [];
  if (/--dangerously-skip-permissions\b/.test(args)) out.push("--dangerously-skip-permissions");
  if (/--permission-mode[\s=]+["']?bypassPermissions/.test(args)) out.push("--permission-mode bypassPermissions");
  return out;
}

/** Adapters for AI agent actions. Input names verified against each action's action.yml. */
export const ADAPTERS: Adapter[] = [
  {
    // https://github.com/anthropics/claude-code-action (docs/security.md)
    name: "Claude Code Action",
    match: /^anthropics\/claude-code-action(?:@|$)/i,
    facts(i) {
      const dangerous = claudeArgsDanger(i.claude_args ?? "");
      if (/bypassPermissions/.test(i.settings ?? "")) dangerous.push("settings: bypassPermissions");
      const openTrigger: string[] = [];
      if (isStar(i.allowed_non_write_users)) openTrigger.push("allowed_non_write_users: '*'");
      if (isStar(i.allowed_bots)) openTrigger.push("allowed_bots: '*'");
      if (isTrue(i.allow_fork_prs)) openTrigger.push("allow_fork_prs: true");
      if (i.restrict_untrusted_prs !== undefined && !isTrue(i.restrict_untrusted_prs))
        openTrigger.push("restrict_untrusted_prs: false");
      return { prompt: i.prompt ?? "", dangerous, openTrigger, checksActor: true, restoresConfig: true };
    },
  },
  {
    // https://github.com/anthropics/claude-code-base-action: no actor check by design.
    name: "Claude Code Base Action",
    match: /^anthropics\/claude-code-base-action(?:@|$)/i,
    facts(i) {
      const dangerous = claudeArgsDanger(i.claude_args ?? "");
      if (/bypassPermissions/.test(i.settings ?? "")) dangerous.push("settings: bypassPermissions");
      return { prompt: i.prompt ?? "", dangerous, openTrigger: [], checksActor: false };
    },
  },
  {
    // https://github.com/google-github-actions/run-gemini-cli: always runs `gemini --yolo`.
    name: "Gemini CLI Action",
    match: /^google-github-actions\/run-gemini-cli(?:@|$)/i,
    facts(i) {
      const dangerous: string[] = [];
      const settings = parseJsonc(i.settings ?? "");
      const tools = isRecord(settings) && isRecord(settings.tools) ? settings.tools : undefined;
      const core = tools && Array.isArray(tools.core) ? tools.core.map(String) : undefined;
      const yoloOff = isRecord(settings) && isRecord(settings.security) && settings.security.disableYoloMode === true;
      if (!yoloOff) {
        if (!core) dangerous.push("--yolo with no tools.core allow-list");
        else if (core.some((t) => t === "run_shell_command" || t === "ShellTool"))
          dangerous.push("--yolo with unrestricted run_shell_command");
      }
      return { prompt: i.prompt ?? "", dangerous, openTrigger: [], checksActor: false };
    },
  },
  {
    // https://github.com/openai/codex-action
    name: "Codex Action",
    match: /^openai\/codex-action(?:@|$)/i,
    facts(i) {
      const dangerous: string[] = [];
      if (/danger-full-access/.test(i.sandbox ?? "")) dangerous.push("sandbox: danger-full-access");
      if (/^unsafe$/i.test((i["safety-strategy"] ?? "").trim())) dangerous.push("safety-strategy: unsafe");
      if (/--dangerously-bypass-approvals-and-sandbox|danger-full-access/.test(i["codex-args"] ?? ""))
        dangerous.push("codex-args bypass the sandbox");
      const openTrigger: string[] = [];
      if (isStar(i["allow-users"])) openTrigger.push("allow-users: '*'");
      if (isTrue(i["allow-bots"])) openTrigger.push("allow-bots: true");
      const prompt = i.prompt ?? (i["prompt-file"] ? `(prompt-file: ${i["prompt-file"]})` : "");
      return { prompt, dangerous, openTrigger, checksActor: true };
    },
  },
  {
    // sst/opencode/github (now anomalyco/opencode/github; removed upstream in 2026-10 but still referenced).
    name: "opencode GitHub Action",
    match: /^(?:sst|anomalyco)\/opencode\/github(?:@|$)/i,
    facts(i) {
      return { prompt: i.prompt ?? "", dangerous: [], openTrigger: [], checksActor: true };
    },
  },
  {
    // https://github.com/mirrajabi/aider-github-action: prompt via --message in aider_args.
    name: "Aider Action",
    match: /^mirrajabi\/aider-github-action(?:@|$)/i,
    facts(i) {
      const args = i.aider_args ?? "";
      const dangerous = /--yes(?:-always)?\b/.test(args) ? ["--yes-always (no confirmation)"] : [];
      return { prompt: args, dangerous, openTrigger: [], checksActor: false };
    },
  },
];

/** AI CLIs invoked directly in `run:` steps, and flags that remove their safety checks. */
const CLI_AGENTS: Array<{ name: string; re: RegExp; danger: RegExp }> = [
  {
    name: "Claude Code CLI",
    re: /(?:^|[\s;&|(])claude\s+(?:[^\n]*\s)?(?:-p|--print)\b/,
    danger: /--dangerously-skip-permissions|--permission-mode[\s=]+["']?bypassPermissions/,
  },
  {
    name: "Gemini CLI",
    re: /(?:^|[\s;&|(])gemini\s+(?:[^\n]*\s)?(?:-p|--prompt|-y|--yolo)\b/,
    danger: /(?:^|\s)(?:-y|--yolo)\b|--approval-mode[\s=]+["']?yolo/,
  },
  {
    name: "Codex CLI",
    re: /(?:^|[\s;&|(])codex\s+exec\b/,
    danger: /--dangerously-bypass-approvals-and-sandbox|danger-full-access/,
  },
  { name: "Aider", re: /(?:^|[\s;&|(])aider\s+[^\n]*--message\b/, danger: /--yes(?:-always)?\b/ },
  { name: "opencode", re: /(?:^|[\s;&|(])opencode\s+run\b/, danger: /$^/ },
  { name: "Copilot CLI", re: /(?:^|[\s;&|(])copilot\s+(?:[^\n]*\s)?-p\b/, danger: /--allow-all-tools|--yolo\b/ },
  { name: "Cursor CLI", re: /(?:^|[\s;&|(])cursor-agent\b/, danger: /(?:^|\s)(?:-f|--force)\b/ },
];

function triggersOf(on: unknown): string[] {
  if (typeof on === "string") return [on];
  if (Array.isArray(on)) return on.map(String);
  if (isRecord(on)) return Object.keys(on);
  return [];
}

function stringInputs(withBlock: unknown): Inputs {
  const out: Inputs = {};
  if (!isRecord(withBlock)) return out;
  for (const [k, v] of Object.entries(withBlock)) {
    if (v === null || v === undefined) continue;
    out[k] = typeof v === "string" ? v : JSON.stringify(v);
  }
  return out;
}

function writeScopes(perms: unknown): string[] | undefined {
  if (perms === undefined) return undefined;
  if (typeof perms === "string") return /write-all/.test(perms) ? ["write-all"] : [];
  if (!isRecord(perms)) return [];
  return Object.entries(perms)
    .filter(([, v]) => v === "write")
    .map(([k]) => `${k}: write`);
}

function untrustedIn(text: string): string[] {
  const found = new Set<string>();
  for (const m of text.matchAll(UNTRUSTED_EXPR)) found.add((m[1] ?? "").replace(/\s+/g, " "));
  return [...found];
}

/** `env:` entries whose value is attacker-controlled, so `$NAME` / `env.NAME` in a prompt counts too. */
function untrustedEnv(...envs: unknown[]): Map<string, string[]> {
  const map = new Map<string, string[]>();
  for (const env of envs) {
    if (!isRecord(env)) continue;
    for (const [k, v] of Object.entries(env)) {
      const hits = typeof v === "string" ? untrustedIn(v) : [];
      if (hits.length) map.set(k, hits);
    }
  }
  return map;
}

function referencesEnv(text: string, name: string): boolean {
  return new RegExp(String.raw`\$\{?${name}\b|env\.${name}\b`).test(text);
}

function scanWorkflow(path: string, text: string, out: SurfaceEmitter): void {
  const wf = parseYaml(text);
  if (!isRecord(wf) || !isRecord(wf.jobs)) return;
  const events = triggersOf(wf.on);
  const outsider = events.filter((e) => OUTSIDER_EVENTS.has(e));
  const privileged = events.filter((e) => PRIVILEGED_PR_EVENTS.has(e));

  for (const [jobId, job] of Object.entries(wf.jobs)) {
    if (!isRecord(job) || !Array.isArray(job.steps)) continue;
    const jobLine = lineOf(text, `${jobId}:`) ?? 1;
    const writes = writeScopes(job.permissions ?? wf.permissions);
    const jobGated = ACTOR_GATE.test(asString(job.if) ?? "");
    let headCheckout: { line?: number; how: string } | undefined;
    let searchFrom = jobLine;

    for (const step of job.steps) {
      if (!isRecord(step)) continue;
      const uses = asString(step.uses);
      const run = asString(step.run);
      const inputs = stringInputs(step.with);
      const stepLine =
        (uses && lineOf(text, uses, searchFrom)) || (run && lineOf(text, run.split("\n")[0], searchFrom));
      if (stepLine) searchFrom = stepLine;

      // Remember a checkout of PR-controlled code in a privileged workflow.
      if (uses && /^actions\/checkout@/i.test(uses) && PR_HEAD_REF.test(inputs.ref ?? "")) {
        headCheckout = { line: stepLine || undefined, how: `actions/checkout with ref: ${inputs.ref}` };
      } else if (run && /\bgh\s+pr\s+checkout\b|git\s+fetch[^\n]*refs\/pull\//.test(run)) {
        headCheckout = { line: stepLine || undefined, how: "a `gh pr checkout` / `git fetch refs/pull` step" };
      }

      const adapter = uses ? ADAPTERS.find((a) => a.match.test(uses)) : undefined;
      const cli = !adapter && run ? CLI_AGENTS.find((c) => c.re.test(run)) : undefined;
      if (!adapter && !cli) continue;

      const toolName = adapter?.name ?? cli?.name ?? "AI agent";
      const facts: AgentFacts = adapter
        ? adapter.facts(inputs)
        : {
            prompt: run ?? "",
            dangerous: run && cli ? [run.match(cli.danger)?.[0]?.trim()].filter((x): x is string => Boolean(x)) : [],
            openTrigger: [],
            checksActor: false,
          };
      const gated = jobGated || ACTOR_GATE.test(asString(step.if) ?? "");
      // Only trusted actors can start it: an `if:` gate, or the action's own (intact) write-access check.
      const trustedOnly = gated || (facts.checksActor && !facts.openTrigger.length);
      const line = stepLine || jobLine;
      const stepName = asString(step.name) ?? asString(step.id) ?? uses ?? cli?.name ?? "step";
      const capabilities = [...facts.dangerous];
      if (writes === undefined) capabilities.push("default GITHUB_TOKEN permissions");
      else capabilities.push(...writes);

      const execId = out.execution({
        trigger: "on-ci",
        kind: "ci-agent",
        event: `${jobId}: ${stepName}`,
        command: adapter ? uses : run,
        file: path,
        line,
        baseSeverity: outsider.length ? "low" : "info",
        note:
          `${toolName} on ${events.join(", ") || "(no triggers)"}` +
          (writes === undefined
            ? "; token permissions not set"
            : writes.length
              ? `; ${writes.join(", ")}`
              : "; read-only token"),
      });
      if (facts.prompt && adapter) out.context({ file: path, text: facts.prompt, executionId: execId });

      // 1. Untrusted text in the prompt (directly or through env).
      const direct = untrustedIn(adapter ? Object.values(inputs).join("\n") : (run ?? ""));
      const viaEnv: string[] = [];
      for (const [name, hits] of untrustedEnv(wf.env, job.env, step.env)) {
        if (referencesEnv(facts.prompt, name)) viaEnv.push(`$${name} (${hits.join(", ")})`);
      }
      const untrusted = [...direct, ...viaEnv];
      if (untrusted.length) {
        const powerful = facts.dangerous.length > 0 || writes === undefined || writes.length > 0;
        const severity: Severity = powerful && !trustedOnly ? "critical" : "high";
        out.finding({
          ruleId: "ci-untrusted-prompt",
          severity,
          message: `${toolName} prompt includes attacker-controlled ${untrusted.join(", ")}`,
          file: path,
          line,
          executionId: execId,
          fix: "Pass event text to the agent as data it reads with read-only tools, never inside the prompt, and gate the job on trusted authors.",
        });
      }

      // 2. PR-controlled checkout before the agent in a privileged workflow.
      if (headCheckout && privileged.length) {
        out.finding({
          ruleId: "ci-pr-head-config-injection",
          severity: "high",
          message: facts.restoresConfig
            ? `${toolName} runs after ${headCheckout.how} on ${privileged.join(", ")}: the action restores CLAUDE.md, .claude/ and .mcp.json from the base branch, but the agent still works in PR-controlled code with secrets in reach`
            : `${toolName} runs after ${headCheckout.how} on ${privileged.join(", ")}: the PR controls the agent's instruction files, settings and MCP config`,
          file: path,
          line: headCheckout.line ?? line,
          executionId: execId,
          fix: "Check out the base branch for the agent, or put the PR code in a subdirectory the agent does not load config from.",
        });
      }

      // 3. Anyone can trigger it.
      if (outsider.length) {
        const reasons = [...facts.openTrigger];
        if (!facts.checksActor && !gated)
          reasons.push(`${toolName} has no built-in actor check and the job has no author gate`);
        if (reasons.length) {
          out.finding({
            ruleId: "ci-agent-untrusted-actor",
            severity: "high",
            message: `anyone can trigger ${toolName} on ${outsider.join(", ")}: ${reasons.join("; ")}`,
            file: path,
            line,
            executionId: execId,
            fix: "Remove the wildcard, or add `if:` on github.event.*.author_association (OWNER, MEMBER, COLLABORATOR).",
          });
        }
      }

      // 4. Broad powers on outsider-triggered events.
      if (outsider.length && capabilities.length && (facts.dangerous.length || !trustedOnly)) {
        out.finding({
          ruleId: "ci-agent-excessive-permissions",
          severity: facts.dangerous.length ? "high" : "medium",
          message: `${toolName} on ${outsider.join(", ")} runs with ${capabilities.join(", ")}`,
          file: path,
          line,
          executionId: execId,
          fix: "Set least-privilege `permissions:` on the job and keep the agent's approvals and sandbox on.",
        });
      }
    }
  }
}

export const githubActions: Surface = {
  id: "github-actions",
  tool: "GitHub Actions",
  description:
    "AI agents in GitHub workflows (Claude Code, Gemini CLI, Codex, opencode, Aider actions and CLIs): untrusted prompts, PR-head checkouts, open triggers and broad permissions.",
  patterns: [".github/workflows/*.{yml,yaml}"],
  scanFile({ path, text }, out) {
    scanWorkflow(path, text, out);
  },
};
