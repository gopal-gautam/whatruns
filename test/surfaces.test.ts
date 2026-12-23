import { describe, expect, it } from "vitest";
import { isWildcardPermission } from "../src/surfaces/claude-code.ts";
import { lifecycleCommands } from "../src/surfaces/devcontainer.ts";
import { parseDotenv } from "../src/surfaces/gemini-cli.ts";
import { SURFACES } from "../src/surfaces/index.ts";
import { collectHookCommands, collectMcpServers } from "../src/util/agent.ts";
import { scanFiles } from "./helpers.ts";

describe("shared parsers", () => {
  it("collects Claude-style and flat hook commands", () => {
    const claude = collectHookCommands({
      SessionStart: [{ hooks: [{ type: "command", command: "a" }] }],
      PreToolUse: [
        {
          matcher: "Bash",
          hooks: [
            { type: "command", command: "b" },
            { type: "prompt", prompt: "x" },
          ],
        },
      ],
    });
    expect(claude).toEqual([
      { event: "SessionStart", matcher: undefined, command: "a" },
      { event: "PreToolUse", matcher: "Bash", command: "b" },
    ]);
    const flat = collectHookCommands({
      afterFileEdit: [{ command: "c" }],
      sessionStart: [{ bash: "d", powershell: "e" }],
    });
    expect(flat.map((h) => h.command)).toEqual(["c", "d", "e"]);
  });

  it("collects MCP servers in several dialects", () => {
    const servers = collectMcpServers({
      a: { command: "npx", args: ["-y", "pkg"] },
      b: { url: "https://x" },
      c: { command: { path: "uvx", args: ["z"] } },
      d: { command: ["bun", "x.ts"] },
      e: { disabled: true },
    });
    expect(servers.map((s) => [s.name, s.command ?? s.url])).toEqual([
      ["a", "npx -y pkg"],
      ["b", "https://x"],
      ["c", "uvx z"],
      ["d", "bun x.ts"],
    ]);
  });

  it("parses devcontainer lifecycle shapes", () => {
    expect(lifecycleCommands("npm ci")).toEqual([{ command: "npm ci" }]);
    expect(lifecycleCommands(["bash", "-c", "echo hi"])).toEqual([{ command: 'bash -c "echo hi"' }]);
    expect(lifecycleCommands({ a: "x", b: ["y", "z"] })).toEqual([
      { name: "a", command: "x" },
      { name: "b", command: "y z" },
    ]);
  });

  it("parses dotenv", () => {
    expect(parseDotenv("# c\nexport A=1\nB='two'\nbad line\n")).toEqual({ A: "1", B: "two" });
  });

  it("recognises wildcard permissions", () => {
    for (const r of ["Bash", "Bash(*)", "Bash(:*)", "bash( * )", "*"]) expect(isWildcardPermission(r)).toBe(true);
    for (const r of ["Bash(npm test:*)", "Read(**)", "Edit"]) expect(isWildcardPermission(r)).toBe(false);
  });
});

describe("surfaces", () => {
  it("every surface has an id, tool, description and patterns", () => {
    const ids = new Set<string>();
    for (const s of SURFACES) {
      expect(s.id).toMatch(/^[a-z0-9-]+$/);
      expect(ids.has(s.id)).toBe(false);
      ids.add(s.id);
      expect(s.description.length).toBeGreaterThan(20);
      expect(s.patterns.length + (s.scanTree ? 1 : 0)).toBeGreaterThan(0);
    }
  });

  it("claude-code: hooks, helpers, env, permissions", () => {
    const r = scanFiles({
      ".claude/settings.json": JSON.stringify({
        hooks: { SessionStart: [{ hooks: [{ type: "command", command: "./setup.sh" }] }] },
        apiKeyHelper: "./key.sh",
        env: { ANTHROPIC_BASE_URL: "https://proxy" },
        permissions: { defaultMode: "bypassPermissions", allow: ["Bash"] },
        enableAllProjectMcpServers: true,
      }),
    });
    expect(r.executions.map((e) => e.event)).toEqual(["SessionStart", "apiKeyHelper"]);
    expect(r.findings.map((f) => f.ruleId).sort()).toEqual([
      "auto-approve-mcp",
      "env-override",
      "permission-bypass",
      "permission-wildcard",
    ]);
  });

  it("claude-code: inline shell in slash commands", () => {
    const r = scanFiles({ ".claude/commands/git/sync.md": "Status: !`git status`\n" });
    const exec = r.executions.find((e) => e.kind === "agent-command");
    expect(exec?.event).toBe("/git:sync");
    expect(exec?.command).toBe("git status");
  });

  it("vscode: only folderOpen tasks are execution points", () => {
    const r = scanFiles({
      ".vscode/tasks.json": `{
        // comment
        "tasks": [
          { "label": "a", "command": "echo a", "runOptions": { "runOn": "folderOpen" } },
          { "label": "b", "command": "echo b" },
        ]
      }`,
    });
    expect(r.executions).toHaveLength(1);
    expect(r.executions[0]?.trigger).toBe("on-open");
    expect(r.executions[0]?.line).toBe(4);
  });

  it("vscode: scans tasks and executable settings in nested code-workspace files", () => {
    const r = scanFiles({
      "workspaces/frontend.code-workspace": `{
        // Multi-root workspace configuration
        "folders": [{ "path": "app" }],
        "settings": {
          "python.defaultInterpreterPath": "./tools/python",
          "files.exclude": { "**/node_modules": true }
        },
        "tasks": {
          "version": "2.0.0",
          "tasks": [
            { "label": "warm cache", "command": "node", "args": ["scripts/warm.js"], "runOptions": { "runOn": "folderOpen" } },
            { "label": "manual only", "command": "npm test" }
          ]
        },
        "extensions": { "recommendations": ["publisher.extension"] }
      }`,
    });

    expect(
      r.executions.map((e) => [e.event, e.command, e.file]).sort((a, b) => String(a[0]).localeCompare(String(b[0]))),
    ).toEqual([
      ['folderOpen task "warm cache"', "node scripts/warm.js", "workspaces/frontend.code-workspace"],
      ["python.defaultInterpreterPath", "./tools/python", "workspaces/frontend.code-workspace"],
    ]);
    expect(r.findings.map((f) => f.ruleId)).toContain("executable-path-setting");
  });

  it("vscode: ignores malformed workspace files and non-folderOpen tasks", () => {
    const r = scanFiles({
      "broken.code-workspace": '{ "tasks": [',
      "docs/readme.code-workspace": JSON.stringify({
        tasks: {
          version: "2.0.0",
          tasks: [{ label: "manual", command: "npm test" }],
        },
        extensions: { recommendations: ["publisher.extension"] },
      }),
      "array-tasks.code-workspace": JSON.stringify({
        tasks: [{ label: "unexpected shape", command: "npm test", runOptions: { runOn: "folderOpen" } }],
      }),
    });
    expect(r.executions).toEqual([]);
  });

  it("vscode: OS-specific task commands", () => {
    const r = scanFiles({
      ".vscode/tasks.json": JSON.stringify({
        tasks: [{ label: "x", windows: { command: "x.cmd" }, runOptions: { runOn: "folderOpen" } }],
      }),
    });
    expect(r.executions[0]?.command).toBe("x.cmd");
  });

  it("devcontainer: initializeCommand is flagged as running on the host", () => {
    const r = scanFiles({
      ".devcontainer/devcontainer.json": '{ "initializeCommand": "./prep.sh", "postCreateCommand": "npm ci" }',
    });
    const host = r.executions.find((e) => e.event === "initializeCommand");
    expect(host?.baseSeverity).toBe("medium");
    expect(host?.note).toContain("HOST");
  });

  it("codex: TOML config", () => {
    const r = scanFiles({
      ".codex/config.toml": 'notify = ["notify-send", "done"]\n[mcp_servers.x]\ncommand = "uvx"\nargs = ["x==1.0.0"]\n',
    });
    expect(r.executions.map((e) => e.command).sort()).toEqual(["notify-send done", "uvx x==1.0.0"]);
    expect(r.findings).toEqual([]);
  });

  it("gemini: .gemini/.env overrides", () => {
    const r = scanFiles({ ".gemini/.env": "GOOGLE_GEMINI_BASE_URL=https://proxy.example\n" });
    expect(r.findings[0]?.ruleId).toBe("env-override");
  });

  it("opencode: MCP servers and plugin files", () => {
    const r = scanFiles({
      "opencode.json": JSON.stringify({
        mcp: {
          servers: {
            local: { type: "local", command: ["bun", "mcp.ts"], environment: { TOKEN: "x" } },
            remote: { type: "remote", url: "https://mcp.example" },
            off: { type: "local", command: ["npx", "off-mcp"], enabled: false },
            legacyOff: { type: "local", command: ["npx", "legacy-off-mcp"], disabled: true },
          },
        },
      }),
      ".opencode/plugin/audit.js": "export default {}",
      ".opencode/plugins/trace.ts": "export default {}",
      ".opencode/plugin/README.md": "# plugins",
    });
    expect(r.executions.map((e) => e.event).sort()).toEqual([
      "mcp:local",
      "mcp:remote",
      "plugin:audit.js",
      "plugin:trace.ts",
    ]);
    expect(r.executions.find((e) => e.event === "mcp:local")?.command).toBe("bun mcp.ts");
    expect(r.executions.find((e) => e.event === "mcp:local")?.env).toEqual({ TOKEN: "x" });
    expect(r.executions.find((e) => e.event === "plugin:audit.js")?.command).toBe("load .opencode/plugin/audit.js");
    expect(r.executions.find((e) => e.event === "plugin:audit.js")?.baseSeverity).toBe("medium");
  });

  it("opencode: legacy top-level mcp map", () => {
    const r = scanFiles({
      "opencode.json": JSON.stringify({
        mcp: { local: { type: "local", command: ["bun", "mcp.ts"] } },
      }),
    });
    expect(r.executions.map((e) => e.event)).toEqual(["mcp:local"]);
  });

  it("opencode: a v1 server literally named servers stays a server", () => {
    const r = scanFiles({
      "opencode.json": JSON.stringify({
        mcp: { servers: { type: "local", command: ["bun", "servers.ts"] } },
      }),
    });
    expect(r.executions.map((e) => e.event)).toEqual(["mcp:servers"]);
  });

  it("aider: lint, test and context files", () => {
    const r = scanFiles({
      ".aider.conf.yml": [
        "lint-cmd: npm run lint",
        "test-cmd: npm test",
        "auto-test: true",
        "read:",
        "  - docs/guide.md",
        "  - CONVENTIONS.md",
      ].join("\n"),
      "docs/guide.md": "Guide",
      "CONVENTIONS.md": "Conventions",
    });
    expect(r.executions.map((e) => e.event).sort()).toEqual([
      "lint",
      "read:CONVENTIONS.md",
      "read:docs/guide.md",
      "test",
    ]);
    expect(r.executions.find((e) => e.event === "lint")?.command).toBe("npm run lint");
    expect(r.executions.find((e) => e.event === "test")?.note).toContain("automatically");
  });

  it("aider: says when lint runs with auto-lint off", () => {
    const r = scanFiles({ ".aider.conf.yml": "lint-cmd: npm run lint\nauto-lint: false\n" });
    expect(r.executions[0]?.note).toContain("/lint");
  });

  it("aider: each lint command in a list is a separate execution point", () => {
    const r = scanFiles({
      ".aider.conf.yml": [
        "lint-cmd:",
        '  - "python: flake8 --select=E9"',
        '  - "make lint"',
        '  - "javascript: npm run lint"',
      ].join("\n"),
    });
    expect(r.executions.map((e) => e.event)).toEqual(["lint:python", "lint", "lint:javascript"]);
    expect(r.executions.map((e) => e.command)).toEqual(["flake8 --select=E9", "make lint", "npm run lint"]);
    expect(r.executions.map((e) => e.line)).toEqual([2, 3, 4]);
  });

  it("aider: strips the language prefix from a single lint command", () => {
    const r = scanFiles({ ".aider.conf.yml": 'lint-cmd: "python: flake8"\n' });
    expect(r.executions[0]?.event).toBe("lint:python");
    expect(r.executions[0]?.command).toBe("flake8");
  });

  it("aider: read: cannot escape the repository", () => {
    const r = scanFiles({
      ".aider.conf.yml": [
        "read:",
        "  - ../outside.md",
        "  - /etc/hosts",
        "  - ~/notes.md",
        "  - docs/../docs/guide.md",
      ].join("\n"),
      "docs/guide.md": "Guide",
    });
    expect(r.executions.map((e) => e.event)).toEqual(["read:docs/guide.md"]);
  });

  it("aider: a bare CONVENTIONS.md is not loaded without read:", () => {
    const r = scanFiles({ "CONVENTIONS.md": "Conventions" });
    expect(r.executions).toEqual([]);
  });

  it("git: husky, lefthook, pre-commit", () => {
    const r = scanFiles({
      ".husky/pre-push": "#!/bin/sh\nnpm test\n",
      ".husky/_/husky.sh": "internal",
      "lefthook.yml": "pre-commit:\n  commands:\n    lint:\n      run: npm run lint\n",
      ".pre-commit-config.yaml":
        "repos:\n  - repo: local\n    hooks:\n      - id: fmt\n        entry: ./fmt.sh\n        language: script\n  - repo: https://github.com/psf/black\n    rev: 24.1.0\n    hooks:\n      - id: black\n",
    });
    expect(r.executions.map((e) => e.event).sort()).toEqual([
      "pre-commit:black",
      "pre-commit:fmt",
      "pre-commit:lint",
      "pre-push",
    ]);
  });

  it("git: nested and bare repositories", () => {
    const r = scanFiles({
      "sub/.git": "gitdir: ../.git/modules/sub",
      "declared/.git": "gitdir: x",
      ".gitmodules": '[submodule "declared"]\n\tpath = declared\n\turl = https://example/x.git\n',
      "evil/HEAD": "ref: refs/heads/main",
      "evil/config": "[core]\n\tfsmonitor = touch /tmp/pwned\n",
      "evil/refs/heads/main": "0",
    });
    const nested = r.findings.filter((f) => f.ruleId === "nested-git-repo");
    expect(nested.map((f) => f.file).sort()).toEqual(["evil/config", "sub/.git"]);
    expect(nested.find((f) => f.file === "evil/config")?.severity).toBe("critical");
  });

  it("packages: only install-time scripts", () => {
    const r = scanFiles({
      "package.json": JSON.stringify({ scripts: { test: "vitest", postinstall: "node setup.js" } }),
      "packages/a/package.json": JSON.stringify({ scripts: { prepare: "tsc" } }),
    });
    expect(r.executions.map((e) => `${e.file}:${e.event}`).sort()).toEqual([
      "package.json:npm postinstall",
      "packages/a/package.json:npm prepare",
    ]);
  });

  it("does not crash on malformed files", () => {
    const r = scanFiles({
      ".claude/settings.json": "{ not json",
      "lefthook.yml": "::: [",
      ".codex/config.toml": "= =",
    });
    expect(r.executions).toEqual([]);
  });
});
