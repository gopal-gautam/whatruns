import { readFileSync } from "node:fs";
import { describe, expect, it } from "vitest";
import { scanFiles } from "./helpers.ts";

const fixture = (name: string) => readFileSync(new URL(`./fixtures/ci/${name}`, import.meta.url), "utf8");
const scanWorkflow = (name: string, text = fixture(name)) =>
  scanFiles({ [`.github/workflows/${name}`]: text }, ["github-actions"]);
const rules = (r: ReturnType<typeof scanFiles>) => r.findings.map((f) => `${f.ruleId}:${f.severity}`).sort();

describe("github-actions: AI agents in CI", () => {
  it("issue text in a --yolo Gemini prompt", () => {
    const r = scanWorkflow("issue-triage-injection.yml");
    expect(r.executions).toHaveLength(1);
    expect(r.executions[0]).toMatchObject({ trigger: "on-ci", kind: "ci-agent", line: 13 });
    expect(rules(r)).toEqual([
      "ci-agent-excessive-permissions:high",
      "ci-agent-untrusted-actor:high",
      "ci-untrusted-prompt:critical",
    ]);
    const prompt = r.findings.find((f) => f.ruleId === "ci-untrusted-prompt");
    expect(prompt?.message).toContain("github.event.issue.title");
    expect(prompt?.message).toContain("github.event.issue.body");
  });

  it("PR head checked out before the agent on pull_request_target", () => {
    const r = scanWorkflow("pr-target-review.yml");
    const f = r.findings.find((x) => x.ruleId === "ci-pr-head-config-injection");
    expect(f?.line).toBe(12);
    expect(f?.message).toContain("pull_request.head.sha");
    expect(r.findings.map((x) => x.ruleId)).not.toContain("ci-untrusted-prompt");
  });

  it("open trigger, skipped permissions and env indirection", () => {
    const r = scanWorkflow("comment-bot-open.yml");
    expect(r.executions.map((e) => e.event)).toEqual([
      "claude: anthropics/claude-code-action@v1",
      "claude: Ask Claude directly",
    ]);
    const [action, cli] = r.executions;
    const of = (id?: string) =>
      r.findings
        .filter((f) => f.executionId === id)
        .map((f) => `${f.ruleId}:${f.severity}`)
        .sort();
    expect(of(action?.id)).toEqual([
      "ci-agent-excessive-permissions:high",
      "ci-agent-untrusted-actor:high",
      "ci-untrusted-prompt:critical",
    ]);
    expect(
      r.findings.find((f) => f.executionId === action?.id && f.ruleId === "ci-untrusted-prompt")?.message,
    ).toContain("$REQUEST");
    expect(of(cli?.id)).toContain("ci-untrusted-prompt:critical");
    expect(r.findings.find((f) => f.ruleId === "ci-agent-untrusted-actor")?.message).toContain(
      "allowed_non_write_users: '*'",
    );
  });

  it("the recommended mention-bot setup has no findings", () => {
    const r = scanWorkflow("safe-mention-bot.yml");
    expect(r.executions).toHaveLength(1);
    expect(r.findings).toEqual([]);
  });

  it("an author gate counts as an actor check", () => {
    const gated = fixture("issue-triage-injection.yml").replace(
      "    runs-on: ubuntu-latest",
      "    if: github.event.issue.author_association == 'OWNER'\n    runs-on: ubuntu-latest",
    );
    const ids = scanWorkflow("gated.yml", gated).findings.map((f) => `${f.ruleId}:${f.severity}`);
    expect(ids).not.toContain("ci-agent-untrusted-actor:high");
    expect(ids).toContain("ci-untrusted-prompt:high");
  });

  it("ignores insider-only events and non-agent workflows", () => {
    const codex = [
      "on: pull_request",
      "jobs:",
      "  fix:",
      "    runs-on: ubuntu-latest",
      "    steps:",
      "      - uses: openai/codex-action@v1",
      "        with:",
      "          sandbox: danger-full-access",
      "          prompt: Fix the failing tests",
    ].join("\n");
    const r = scanWorkflow("codex.yml", codex);
    expect(r.executions).toHaveLength(1);
    expect(r.findings).toEqual([]);

    const plain = "on: push\njobs:\n  t:\n    runs-on: ubuntu-latest\n    steps:\n      - run: npm test\n";
    expect(scanWorkflow("ci.yml", plain).executions).toEqual([]);
  });

  it("does not treat fixed event fields as untrusted", () => {
    // `$\{` keeps the lint rule for accidental template placeholders quiet; the string is `${{ … }}`.
    const expr = (field: string) => `$\{{ github.event.issue.${field} }}`;
    const wf = fixture("issue-triage-injection.yml")
      .replace(expr("title"), expr("number"))
      .replace(expr("body"), expr("html_url"));
    expect(scanWorkflow("x.yml", wf).findings.map((f) => f.ruleId)).not.toContain("ci-untrusted-prompt");
  });
});
