import type { Surface } from "../types.ts";
import { asString, basename, isRecord, lineOf, safeToml } from "../util/parse.ts";

const MISE_HOOKS = ["enter", "leave", "cd", "preinstall", "postinstall"];

const USES_NIX = /^\s*use\s+(flake|nix)\b/m;

export interface ShellHook {
  body: string;
  line: number;
}

/**
 * Extract `shellHook = ''…'';` / `shellHook = "…";` bodies from a Nix file. A
 * string scan, not a Nix evaluator: it handles the `'''`, `''$` and `''\`
 * escapes of indented strings and `\"` in double-quoted ones.
 */
export function extractShellHooks(text: string): ShellHook[] {
  const hooks: ShellHook[] = [];
  const re = /\bshellHook\s*=\s*(''|")/g;
  for (let m = re.exec(text); m; m = re.exec(text)) {
    const start = m.index + m[0].length;
    let i = start;
    let body = "";
    let closed = false;
    if (m[1] === "''") {
      while (i < text.length) {
        if (text.startsWith("''", i)) {
          const next = text[i + 2];
          if (next === "'" || next === "$" || next === "\\") {
            // ''' -> '' ; ''$ -> $ ; ''\x -> x
            body += next === "'" ? "''" : next === "$" ? "$" : (text[i + 3] ?? "");
            i += next === "\\" ? 4 : 3;
            continue;
          }
          closed = true;
          break;
        }
        body += text[i];
        i++;
      }
    } else {
      while (i < text.length) {
        const ch = text[i];
        if (ch === "\\") {
          body += text[i + 1] ?? "";
          i += 2;
          continue;
        }
        if (ch === '"') {
          closed = true;
          break;
        }
        body += ch;
        i++;
      }
    }
    if (!closed) break;
    re.lastIndex = i;
    const trimmed = dedent(body).trim();
    if (trimmed) hooks.push({ body: trimmed, line: text.slice(0, m.index).split("\n").length });
  }
  return hooks;
}

function dedent(s: string): string {
  const lines = s.split(/\r?\n/);
  const indents = lines.filter((l) => l.trim()).map((l) => l.match(/^ */)?.[0].length ?? 0);
  const min = indents.length ? Math.min(...indents) : 0;
  return lines.map((l) => l.slice(min)).join("\n");
}

function dirOf(path: string): string {
  return path.includes("/") ? path.slice(0, path.lastIndexOf("/") + 1) : "";
}

export const shellEnv: Surface = {
  id: "shell-env",
  tool: "direnv / mise",
  description:
    "Scripts that run when your shell enters the directory: direnv .envrc, Nix shellHook (via `use flake` / `use nix`), and mise hooks / env sources.",
  patterns: ["**/.envrc", "{mise,.mise,mise.local,.mise.local}.toml", ".config/mise.toml", ".config/mise/config.toml"],
  scanTree(tree, out) {
    // Nix dev shells: `use flake` / `use nix` in .envrc evaluates the shell and runs its shellHook on cd.
    const direnvNix = new Map<string, string>();
    for (const p of tree.paths) {
      if (basename(p) !== ".envrc") continue;
      const use = USES_NIX.exec(tree.read(p) ?? "")?.[1];
      if (use) direnvNix.set(dirOf(p), use);
    }
    for (const p of tree.paths) {
      const name = basename(p);
      if (name !== "flake.nix" && name !== "shell.nix" && name !== "default.nix") continue;
      const dir = dirOf(p);
      const use = direnvNix.get(dir);
      // `use nix` reads shell.nix, falling back to default.nix; `use flake` reads flake.nix.
      const viaDirenv =
        (use === "flake" && name === "flake.nix") ||
        (use === "nix" &&
          (name === "shell.nix" || (name === "default.nix" && !tree.paths.includes(`${dir}shell.nix`))));
      if (name === "default.nix" && !viaDirenv) continue;
      const text = tree.read(p);
      if (!text?.includes("shellHook")) continue;
      for (const hook of extractShellHooks(text)) {
        out.execution({
          trigger: viaDirenv ? "on-enter" : "on-command",
          kind: "script",
          event: "nix shellHook",
          command: hook.body,
          file: p,
          line: hook.line,
          baseSeverity: "low",
          note: viaDirenv
            ? `runs every time you cd into ${dir || "the repository"} (direnv \`use ${use}\`), after \`direnv allow\``
            : `runs when you enter the dev shell with \`${name === "flake.nix" ? "nix develop" : "nix-shell"}\``,
        });
      }
    }
  },
  scanFile({ path, text }, out) {
    if (basename(path) === ".envrc") {
      const body = text
        .split(/\r?\n/)
        .filter((l) => l.trim() && !l.trim().startsWith("#"))
        .join("\n");
      if (!body) return;
      out.execution({
        trigger: "on-enter",
        kind: "script",
        event: "direnv",
        command: body,
        file: path,
        line: 1,
        baseSeverity: "low",
        note: "runs every time you cd into the directory, after `direnv allow`",
      });
      return;
    }
    const cfg = safeToml(text);
    if (!isRecord(cfg)) return;
    if (isRecord(cfg.hooks)) {
      for (const hook of MISE_HOOKS) {
        const v = cfg.hooks[hook];
        const commands =
          typeof v === "string"
            ? [v]
            : Array.isArray(v)
              ? v.filter((x) => typeof x === "string")
              : isRecord(v) && asString(v.script)
                ? [asString(v.script) as string]
                : [];
        for (const command of commands) {
          out.execution({
            trigger: hook.endsWith("install") ? "on-install" : "on-enter",
            kind: "script",
            event: `mise hooks.${hook}`,
            command,
            file: path,
            line: lineOf(text, command),
            baseSeverity: "low",
            note: "runs after `mise trust`",
          });
        }
      }
    }
    if (isRecord(cfg.env) && isRecord(cfg.env._)) {
      const src = cfg.env._.source;
      const sources =
        typeof src === "string" ? [src] : Array.isArray(src) ? src.filter((x) => typeof x === "string") : [];
      for (const s of sources) {
        out.execution({
          trigger: "on-enter",
          kind: "script",
          event: "mise env._.source",
          command: `source ${s}`,
          file: path,
          line: lineOf(text, s),
          baseSeverity: "low",
          note: "mise sources this script to build the environment",
        });
      }
    }
  },
};
