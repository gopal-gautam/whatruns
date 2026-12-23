import { normalizeRepoPath } from "../follow.ts";
import type { Surface } from "../types.ts";
import { asString, asStringArray, isRecord, lineOf, parseYaml } from "../util/parse.ts";
import { emitContextFile } from "./common.ts";

const CONFIG_FILES = new Set([".aider.conf.yml"]);

type LintCommand = { command: string; language?: string };

/** `lint-cmd` is repeatable: each item is a separate command, often with a
 *  language prefix such as "python: flake8". `test-cmd` is a single string. */
function commandsOf(value: unknown): LintCommand[] {
  const single = asString(value);
  const values = single ? [single] : asStringArray(value);
  const out: LintCommand[] = [];
  for (const raw of values) {
    const text = raw.trim();
    if (!text) continue;
    const prefixed = /^([a-z]+):\s*(.+)$/.exec(text);
    out.push(prefixed ? { language: prefixed[1], command: prefixed[2] ?? text } : { command: text });
  }
  return out;
}

function commandOf(value: unknown): string | undefined {
  return commandsOf(value)[0]?.command;
}

/** Files the config adds to the chat: one path or a list. */
function readPaths(value: unknown): string[] {
  const single = asString(value);
  if (single) return [single];
  return asStringArray(value);
}

export const aider: Surface = {
  id: "aider",
  tool: "Aider",
  description: "Lint and test commands plus context files in .aider.conf.yml.",
  patterns: [".aider.conf.yml"],
  scanFile({ path, text }, out) {
    const cfg = parseYaml(text);
    if (!isRecord(cfg)) return;

    for (const lint of commandsOf(cfg["lint-cmd"])) {
      out.execution({
        trigger: "on-agent-event",
        kind: "hook",
        event: lint.language ? `lint:${lint.language}` : "lint",
        command: lint.command,
        file: path,
        line: lineOf(text, lint.command),
        baseSeverity: "low",
        note:
          cfg["auto-lint"] === false
            ? "runs only when you use /lint (auto-lint is off)"
            : "runs automatically after Aider edits files, because auto-lint is on by default",
      });
    }

    const test = commandOf(cfg["test-cmd"]);
    if (test) {
      out.execution({
        trigger: "on-agent-event",
        kind: "hook",
        event: "test",
        command: test,
        file: path,
        line: lineOf(text, test),
        baseSeverity: "low",
        note:
          cfg["auto-test"] === true
            ? "runs automatically after Aider edits files, because auto-test is on"
            : "runs when you ask Aider to test, or when auto-test is on",
      });
    }
  },
  scanTree(tree, out) {
    const emitted = new Set<string>();
    const paths = new Set(tree.paths);
    const configPath = tree.paths.find((p) => CONFIG_FILES.has(p));
    if (configPath) {
      const cfg = parseYaml(tree.read(configPath) ?? "");
      if (isRecord(cfg)) {
        for (const file of readPaths(cfg.read)) {
          // `read:` comes from the scanned repository. Keep it inside the tree: a path that is
          // absolute, starts at `~`, or climbs out with `..` must never be read.
          const rel = normalizeRepoPath(file);
          if (!rel || !paths.has(rel) || emitted.has(rel)) continue;
          const text = tree.read(rel);
          if (text === undefined) continue;
          emitted.add(rel);
          emitContextFile(out, rel, text, `read:${rel}`);
        }
      }
    }
  },
};
