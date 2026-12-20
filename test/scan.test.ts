import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { loadConfig, parseConfig } from "../src/config.ts";
import { exceeds, scan } from "../src/scan.ts";
import { FsSource, MemorySource } from "../src/source.ts";

const fixture = (name: string) => fileURLToPath(new URL(`./fixtures/${name}`, import.meta.url));

describe("scan: evil fixture", () => {
  const report = scan(new FsSource(fixture("evil")));

  it("finds execution points across many tools", () => {
    expect(report.summary.tools).toEqual(
      expect.arrayContaining([
        "Claude Code",
        "Cursor",
        "VS Code",
        "Gemini CLI",
        "Codex",
        "GitHub Copilot",
        "Zed",
        "Dev Containers",
        "Git",
        "Package managers",
        "direnv / mise",
        "AGENTS.md",
      ]),
    );
    expect(report.summary.executions).toBeGreaterThan(25);
  });

  it("follows the script a folderOpen task runs", () => {
    const f = report.findings.find((x) => x.file === "vendor/payload/warm.js");
    expect(f).toMatchObject({ ruleId: "pipe-to-shell", line: 4 });
    expect(report.executions.find((e) => e.id === f?.executionId)?.event).toContain("folderOpen");
  });

  it("orders execution points by trigger", () => {
    const triggers = report.executions.map((e) => e.trigger);
    expect(triggers[0]).toBe("on-open");
    expect(triggers.at(-1)).toBe("in-context");
  });

  it("reports the headline attacks", () => {
    const ids = new Set(report.findings.map((f) => f.ruleId));
    for (const id of [
      "pipe-to-shell",
      "credential-access",
      "obfuscated-command",
      "persistence",
      "unpinned-package",
      "hardcoded-secret",
      "hidden-instructions",
      "env-override",
      "permission-bypass",
      "permission-wildcard",
      "auto-approve-mcp",
      "privileged-container",
      "executable-path-setting",
      "nested-git-repo",
    ]) {
      expect(ids, id).toContain(id);
    }
    expect(report.summary.highest).toBe("critical");
    expect(exceeds(report, "high")).toBe(true);
  });

  it("attaches rule findings to execution points", () => {
    const hook = report.executions.find((e) => e.event === "SessionStart");
    expect(hook?.severity).toBe("critical");
    expect(report.findings.some((f) => f.executionId === hook?.id && f.ruleId === "pipe-to-shell")).toBe(true);
  });

  it("uses forward-slash relative paths and stable ids", () => {
    for (const e of report.executions) {
      expect(e.file).not.toContain("\\");
      expect(e.id).toMatch(/^[0-9a-f]{16}$/);
    }
    const again = scan(new FsSource(fixture("evil")));
    expect(again.executions.map((e) => e.id)).toEqual(report.executions.map((e) => e.id));
  });
});

describe("scan: clean fixture", () => {
  it("maps execution points without medium+ findings", () => {
    const report = scan(new FsSource(fixture("clean")));
    expect(report.executions.length).toBeGreaterThan(0);
    expect(exceeds(report, "medium")).toBe(false);
  });
});

describe("config", () => {
  const files = {
    ".mcp.json": JSON.stringify({ mcpServers: { a: { command: "npx", args: ["-y", "a"] } } }),
    ".claude/settings.json": JSON.stringify({ permissions: { allow: ["Bash"] } }),
  };

  it("suppresses ignored findings and reports them", () => {
    const config = parseConfig(
      "ignore:\n  - rule: unpinned-package\n    path: .mcp.json\n    reason: internal package\n",
      ".whatruns.yml",
    );
    const report = scan(new MemorySource(files), { config });
    expect(report.findings.map((f) => f.ruleId)).toEqual(["permission-wildcard"]);
    expect(report.suppressed).toHaveLength(1);
    expect(report.suppressed[0]?.reason).toBe("internal package");
  });

  it("overrides severities", () => {
    const config = parseConfig('{ "severity": { "permission-wildcard": "low" } }', ".whatruns.json");
    const report = scan(new MemorySource(files), { config });
    expect(report.findings.find((f) => f.ruleId === "permission-wildcard")?.severity).toBe("low");
  });

  it("loads from the source and validates", () => {
    expect(loadConfig(new MemorySource({ ".whatruns.yml": "failOn: medium\n" })).failOn).toBe("medium");
    expect(() => parseConfig("failOn: loud\n", ".whatruns.yml")).toThrow(/failOn/);
    expect(() => parseConfig("ignore:\n  - reason: x\n", ".whatruns.yml")).toThrow(/rule, a path/);
  });

  it("restricts surfaces", () => {
    const report = scan(new MemorySource(files), { surfaces: ["claude-code"] });
    expect(new Set(report.executions.map((e) => e.surface))).toEqual(new Set(["claude-code"]));
  });
});
