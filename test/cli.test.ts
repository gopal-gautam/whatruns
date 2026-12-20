import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterAll, describe, expect, it } from "vitest";
import { run } from "../src/cli.ts";

const evil = fileURLToPath(new URL("./fixtures/evil", import.meta.url));
const clean = fileURLToPath(new URL("./fixtures/clean", import.meta.url));

function cli(...args: string[]) {
  let stdout = "";
  let stderr = "";
  const code = run(args, {
    stdout: (s) => {
      stdout += s;
    },
    stderr: (s) => {
      stderr += s;
    },
    isTTY: false,
    env: {},
  });
  return { code, stdout, stderr };
}

const tmp = mkdtempSync(join(tmpdir(), "whatruns-"));
afterAll(() => rmSync(tmp, { recursive: true, force: true }));

describe("cli", () => {
  it("prints help and version", () => {
    expect(cli("--help").stdout).toContain("Usage");
    expect(cli("--version").stdout).toMatch(/^\d+\.\d+\.\d+/);
  });

  it("exits 1 when findings exceed --fail-on", () => {
    const r = cli(evil);
    expect(r.code).toBe(1);
    expect(r.stdout).toContain("ON SESSION");
    expect(r.stdout).toContain("pipe-to-shell");
    expect(r.stdout).not.toContain("\x1b["); // no colors when not a TTY
  });

  it("exits 0 for a clean repo and with --fail-on none", () => {
    expect(cli(clean).code).toBe(0);
    expect(cli(evil, "--fail-on", "none").code).toBe(0);
  });

  it("emits valid JSON", () => {
    const r = cli(evil, "--format", "json");
    const report = JSON.parse(r.stdout);
    expect(report.schemaVersion).toBe(1);
    expect(report.findings.length).toBeGreaterThan(10);
  });

  it("emits SARIF and Markdown", () => {
    expect(JSON.parse(cli(evil, "-f", "sarif").stdout).version).toBe("2.1.0");
    expect(cli(evil, "-f", "markdown").stdout).toContain("### whatruns:");
  });

  it("writes to --output", () => {
    const out = join(tmp, "report.json");
    cli(evil, "-f", "json", "-o", out, "--fail-on", "none");
    expect(JSON.parse(readFileSync(out, "utf8")).tool.name).toBe("whatruns");
  });

  it("filters surfaces", () => {
    const report = JSON.parse(cli(evil, "-f", "json", "-s", "vscode,devcontainer").stdout);
    expect(new Set(report.executions.map((e: { surface: string }) => e.surface))).toEqual(
      new Set(["vscode", "devcontainer"]),
    );
  });

  it("honours --no-config and --config", () => {
    const cfg = join(tmp, "cfg.yml");
    writeFileSync(cfg, "ignore:\n  - path: '**'\n    reason: everything\n");
    const suppressed = cli(evil, "--config", cfg);
    expect(suppressed.code).toBe(0);
    expect(suppressed.stdout).toContain("suppressed by repository config");
    expect(cli(evil, "--config", cfg, "--no-config").code).toBe(0); // explicit --config wins
  });

  it("lists surfaces and rules", () => {
    expect(cli("surfaces").stdout).toContain("claude-code");
    expect(JSON.parse(cli("rules", "-f", "json").stdout).length).toBeGreaterThan(10);
  });

  it("reports usage errors with exit 2", () => {
    expect(cli("--format", "xml").code).toBe(2);
    expect(cli("--bogus").code).toBe(2);
    expect(cli(join(tmp, "missing")).code).toBe(2);
    expect(cli(evil, "--fail-on", "loud").code).toBe(2);
    expect(cli(evil, "-s", "nope").code).toBe(2);
  });
});
