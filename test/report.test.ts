import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";
import { parseConfig } from "../src/config.ts";
import { cell, renderMarkdown } from "../src/report/markdown.ts";
import { renderSarif, sarifLevel } from "../src/report/sarif.ts";
import { scan } from "../src/scan.ts";
import { FsSource } from "../src/source.ts";

const evil = fileURLToPath(new URL("./fixtures/evil", import.meta.url));

describe("sarif", () => {
  const report = scan(new FsSource(evil));
  const sarif = JSON.parse(renderSarif(report));
  const run = sarif.runs[0];

  it("is SARIF 2.1.0 with a rule catalog", () => {
    expect(sarif.version).toBe("2.1.0");
    expect(run.tool.driver.name).toBe("whatruns");
    const ids = run.tool.driver.rules.map((r: { id: string }) => r.id);
    expect(ids).toContain("pipe-to-shell");
    expect(new Set(ids).size).toBe(ids.length);
  });

  it("emits one result per finding with valid rule indexes and locations", () => {
    expect(run.results).toHaveLength(report.findings.length);
    for (const r of run.results) {
      expect(run.tool.driver.rules[r.ruleIndex].id).toBe(r.ruleId);
      const loc = r.locations[0].physicalLocation;
      expect(loc.artifactLocation.uri).not.toContain("\\");
      expect(loc.region.startLine).toBeGreaterThanOrEqual(1);
      expect(r.partialFingerprints["whatrunsFinding/v1"]).toMatch(/^[0-9a-f]{32}$/);
    }
  });

  it("maps severities to levels and security-severity", () => {
    expect(sarifLevel("critical")).toBe("error");
    expect(sarifLevel("medium")).toBe("warning");
    expect(sarifLevel("low")).toBe("note");
    const critical = run.results.find(
      (r: { properties: { severity: string } }) => r.properties.severity === "critical",
    );
    expect(critical.properties["security-severity"]).toBe("9.5");
  });

  it("leaves suppressed findings out so code scanning does not open alerts for them", () => {
    const config = parseConfig("ignore:\n  - rule: unpinned-package\n    reason: reviewed\n", ".whatruns.yml");
    const suppressedReport = scan(new FsSource(evil), { config });
    expect(suppressedReport.suppressed.length).toBeGreaterThan(0);
    const r = JSON.parse(renderSarif(suppressedReport)).runs[0];
    expect(r.results.some((x: { ruleId: string }) => x.ruleId === "unpinned-package")).toBe(false);
    expect(r.results.some((x: { suppressions?: unknown[] }) => x.suppressions)).toBe(false);
    expect(r.properties.suppressedFindings).toBe(suppressedReport.suppressed.length);
  });

  it("can include suppressed findings with a justification", () => {
    const config = parseConfig("ignore:\n  - rule: unpinned-package\n    reason: reviewed\n", ".whatruns.yml");
    const r = JSON.parse(renderSarif(scan(new FsSource(evil), { config }), { includeSuppressed: true })).runs[0];
    const suppressed = r.results.filter((x: { suppressions?: unknown[] }) => x.suppressions);
    expect(suppressed.length).toBeGreaterThan(0);
    expect(suppressed[0].suppressions[0].justification).toBe("reviewed");
  });
});

describe("markdown", () => {
  it("escapes table cells", () => {
    expect(cell("a | b\nc")).toBe("a \\| b c");
  });

  it("renders a findings table and an execution point list", () => {
    const md = renderMarkdown(scan(new FsSource(evil)));
    expect(md).toMatch(/^### whatruns: /);
    expect(md).toContain("| `pipe-to-shell` |");
    expect(md).toContain("<details><summary>All");
    // every table row has the same number of unescaped cell separators as its header
    for (const line of md.split("\n").filter((l) => l.startsWith("| 🟥 | `"))) {
      expect(line.replace(/\\\|/g, "").split("|").length).toBe(7);
    }
  });
});
