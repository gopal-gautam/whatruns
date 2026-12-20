import { existsSync, readFileSync, statSync, writeFileSync } from "node:fs";
import { parseArgs } from "node:util";
import { ConfigError, emptyConfig, loadConfig, parseConfig, type WhatrunsConfig } from "./config.ts";
import { diff } from "./diff.ts";
import { GitError, GitRefSource } from "./git-source.ts";
import { FORMATS, type Format, render } from "./report/index.ts";
import { allRules } from "./rules/index.ts";
import { exceeds, scan } from "./scan.ts";
import { type FileSource, FsSource } from "./source.ts";
import { SURFACES } from "./surfaces/index.ts";
import { isSeverity, type Severity } from "./types.ts";
import { VERSION } from "./version.ts";

const HELP = `whatruns ${VERSION}
Know what executes before you click "Trust this folder".

Usage
  whatruns [path]              Map everything that can execute from this repo (default: .)
  whatruns diff <base> [path]  Only what the working tree (or --head) adds compared to git ref <base>
  whatruns surfaces            List supported tools and the files they read
  whatruns rules               List detection rules

Options
  -f, --format <fmt>       ${FORMATS.join(" | ")} (default: text)
  -o, --output <file>      Write the report to a file instead of stdout
      --fail-on <sev>      Exit 1 if a finding is at or above: info|low|medium|high|critical|none (default: high)
  -s, --surface <ids>      Only scan these surfaces (comma separated, repeatable)
      --only-findings      Text output: hide execution points without findings
      --no-config          Ignore the repository's .whatruns.yml (use for untrusted repos)
      --config <file>      Use this config file instead of the repository's
      --no-color           Disable colors (also honours NO_COLOR)
      --head <ref>         diff: compare against this git ref instead of the working tree
  -h, --help               Show help
  -v, --version            Show version

Exit codes: 0 = ok, 1 = findings at or above --fail-on, 2 = usage or runtime error.
Docs: https://github.com/gopal-gautam/whatruns`;

export interface CliIO {
  stdout: (s: string) => void;
  stderr: (s: string) => void;
  isTTY: boolean;
  env: Record<string, string | undefined>;
}

const defaultIO: CliIO = {
  stdout: (s) => process.stdout.write(s),
  stderr: (s) => process.stderr.write(s),
  isTTY: Boolean(process.stdout.isTTY),
  env: process.env,
};

class UsageError extends Error {}

export function run(argv: string[], io: CliIO = defaultIO): number {
  try {
    return main(argv, io);
  } catch (err) {
    if (err instanceof UsageError || err instanceof ConfigError) {
      io.stderr(`whatruns: ${err.message}\n`);
      if (err instanceof UsageError) io.stderr("Run `whatruns --help` for usage.\n");
      return 2;
    }
    io.stderr(`whatruns: unexpected error: ${(err as Error).stack ?? String(err)}\n`);
    return 2;
  }
}

function main(argv: string[], io: CliIO): number {
  let parsed: ReturnType<typeof parseCli>;
  try {
    parsed = parseCli(argv);
  } catch (err) {
    throw new UsageError((err as Error).message);
  }
  const { values, positionals } = parsed;

  if (values.help) {
    io.stdout(`${HELP}\n`);
    return 0;
  }
  if (values.version) {
    io.stdout(`${VERSION}\n`);
    return 0;
  }

  const format = (values.format ?? "text") as Format;
  if (!(FORMATS as readonly string[]).includes(format)) {
    throw new UsageError(`unknown format "${format}" (expected ${FORMATS.join(", ")})`);
  }
  const color = !values["no-color"] && !io.env.NO_COLOR && io.isTTY && !values.output && format === "text";

  const [first, ...rest] = positionals;
  if (first === "surfaces") return listSurfaces(io, format);
  if (first === "rules") return listRules(io, format);
  if (first === "diff") return runDiff(rest, values, io, format, color);
  if (rest.length) throw new UsageError(`unexpected argument "${rest[0]}"`);
  if (values.head) throw new UsageError("--head is only valid with `whatruns diff`");

  const target = first ?? ".";
  if (!existsSync(target) || !statSync(target).isDirectory()) {
    throw new UsageError(`"${target}" is not a directory`);
  }

  const source = new FsSource(target);
  const config = resolveConfig(values, () => loadConfig(source));
  const failOn = resolveFailOn(values["fail-on"], config);
  const surfaces = resolveSurfaces(values.surface);

  const report = scan(source, { config, surfaces, root: target });
  emit(io, values.output, render(report, format, { color, onlyFindings: values["only-findings"], failOn }));
  return exceeds(report, failOn) ? 1 : 0;
}

function runDiff(args: string[], values: Values, io: CliIO, format: Format, color: boolean): number {
  const [baseRef, path = ".", extra] = args;
  if (!baseRef) throw new UsageError("diff needs a base ref, e.g. `whatruns diff origin/main`");
  if (extra) throw new UsageError(`unexpected argument "${extra}"`);
  if (!existsSync(path) || !statSync(path).isDirectory()) throw new UsageError(`"${path}" is not a directory`);

  let base: GitRefSource;
  let head: FileSource;
  try {
    base = new GitRefSource(path, baseRef);
    head = values.head ? new GitRefSource(path, values.head) : new FsSource(path);
  } catch (err) {
    if (err instanceof GitError) throw new UsageError(err.message);
    throw err;
  }
  // Trust the base side's config, never the head's: a PR must not be able to silence itself.
  const config = resolveConfig(values, () => loadConfig(base));
  const failOn = resolveFailOn(values["fail-on"], config);
  const surfaces = resolveSurfaces(values.surface);

  const report = diff(base, head, { config, surfaces, root: path });
  emit(io, values.output, render(report, format, { color, onlyFindings: values["only-findings"], failOn }));
  return exceeds(report, failOn) ? 1 : 0;
}

function parseCli(argv: string[]) {
  return parseArgs({
    args: argv,
    allowPositionals: true,
    strict: true,
    options: {
      format: { type: "string", short: "f" },
      output: { type: "string", short: "o" },
      "fail-on": { type: "string" },
      surface: { type: "string", short: "s", multiple: true },
      "only-findings": { type: "boolean" },
      "no-config": { type: "boolean" },
      config: { type: "string" },
      "no-color": { type: "boolean" },
      head: { type: "string" },
      help: { type: "boolean", short: "h" },
      version: { type: "boolean", short: "v" },
    },
  });
}

type Values = ReturnType<typeof parseCli>["values"];

function resolveConfig(values: Values, loadRepoConfig: () => WhatrunsConfig): WhatrunsConfig {
  if (values.config) {
    if (!existsSync(values.config)) throw new UsageError(`config file "${values.config}" not found`);
    return parseConfig(readFileSync(values.config, "utf8"), values.config);
  }
  if (values["no-config"]) return emptyConfig();
  return loadRepoConfig();
}

function resolveFailOn(flag: string | undefined, config: WhatrunsConfig): Severity | "none" {
  const v = flag ?? config.failOn ?? "high";
  if (v !== "none" && !isSeverity(v)) throw new UsageError(`--fail-on must be info|low|medium|high|critical|none`);
  return v;
}

function resolveSurfaces(flags: string[] | undefined): string[] | undefined {
  if (!flags?.length) return undefined;
  const ids = flags
    .flatMap((f) => f.split(","))
    .map((s) => s.trim())
    .filter(Boolean);
  for (const id of ids) {
    if (!SURFACES.some((s) => s.id === id)) {
      throw new UsageError(`unknown surface "${id}" (run \`whatruns surfaces\`)`);
    }
  }
  return ids;
}

function emit(io: CliIO, output: string | undefined, content: string): void {
  if (output) writeFileSync(output, content);
  else io.stdout(content);
}

function listSurfaces(io: CliIO, format: Format): number {
  if (format === "json") {
    io.stdout(
      `${JSON.stringify(
        SURFACES.map(({ id, tool, description, patterns }) => ({ id, tool, description, patterns })),
        null,
        2,
      )}\n`,
    );
    return 0;
  }
  for (const s of SURFACES) {
    io.stdout(`${s.id.padEnd(14)} ${s.tool}\n${" ".repeat(15)}${s.description}\n`);
  }
  return 0;
}

function listRules(io: CliIO, format: Format): number {
  const rules = allRules();
  if (format === "json") {
    io.stdout(`${JSON.stringify(rules, null, 2)}\n`);
    return 0;
  }
  for (const r of rules) io.stdout(`${r.id.padEnd(24)} ${r.severity.padEnd(9)} ${r.title}\n`);
  return 0;
}
