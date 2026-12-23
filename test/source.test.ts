import { mkdirSync, mkdtempSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { FsSource } from "../src/source.ts";

const base = mkdtempSync(join(tmpdir(), "whatruns-source-"));
const root = join(base, "repo");
const outside = join(base, "outside");
mkdirSync(join(root, "docs"), { recursive: true });
mkdirSync(outside);
writeFileSync(join(root, "docs", "guide.md"), "inside");
writeFileSync(join(root, "..notes.md"), "dotted name");
writeFileSync(join(base, "secret.md"), "outside the root");
writeFileSync(join(outside, "key.md"), "behind a symlinked directory");
// A junction needs no special rights on Windows and is a plain symlink elsewhere.
symlinkSync(outside, join(root, "linked"), "junction");

afterAll(() => rmSync(base, { recursive: true, force: true }));

describe("FsSource.read", () => {
  const source = new FsSource(root);

  it("reads files inside the root", () => {
    expect(source.read("docs/guide.md")).toBe("inside");
    expect(source.read("./docs/../docs/guide.md")).toBe("inside");
    expect(source.read("..notes.md")).toBe("dotted name");
  });

  it("refuses paths that leave the root", () => {
    expect(source.read("../secret.md")).toBeUndefined();
    expect(source.read("docs/../../secret.md")).toBeUndefined();
    expect(source.read(join(base, "secret.md"))).toBeUndefined();
  });

  it("refuses files behind a symlinked directory", () => {
    expect(source.read("linked/key.md")).toBeUndefined();
    expect(source.list()).toContain("linked");
  });
});
