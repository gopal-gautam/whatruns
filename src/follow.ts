/**
 * Follow the scripts and package.json scripts that an execution point runs, one
 * level deep, so a payload hidden one file away is still checked. Nothing is ever
 * executed: referenced files are only read.
 */
import { tokenize } from "./rules/unpinned.ts";
import { isRecord, lineOf, parseJsonc } from "./util/parse.ts";

/** Do not read referenced files larger than this. */
export const MAX_SCRIPT_BYTES = 256 * 1024;

const INTERPRETERS = new Set([
  "bash",
  "sh",
  "zsh",
  "dash",
  "ksh",
  "fish",
  "source",
  ".",
  "node",
  "nodejs",
  "deno",
  "bun",
  "tsx",
  "ts-node",
  "python",
  "python3",
  "python2",
  "py",
  "ruby",
  "perl",
  "php",
  "pwsh",
  "powershell",
  "powershell.exe",
  "pwsh.exe",
  "cmd",
  "cmd.exe",
]);

const SHELLS = new Set(["bash", "sh", "zsh", "dash", "ksh"]);

/** Sub-commands that come before the script path, e.g. `deno run x.ts`, `bun run x.ts`. */
const INTERPRETER_SUBCOMMANDS = new Set(["run"]);

/** PowerShell / cmd flags whose next token is the script. */
const SCRIPT_FLAGS = new Set(["-file", "-f", "/c", "/k"]);

const PATH_VARS =
  /^(?:\$\{?(?:CLAUDE_PROJECT_DIR|GEMINI_PROJECT_DIR|CURSOR_PROJECT_DIR|PWD|GIT_WORK_TREE)\}?|\$\{(?:workspaceFolder|workspaceRoot|containerWorkspaceFolder|localWorkspaceFolder)\})[\\/]/;

const SCRIPT_EXT = /\.(?:sh|bash|zsh|fish|ps1|psm1|cmd|bat|js|mjs|cjs|ts|mts|cts|py|rb|pl|php)$/i;

export type Reference = { kind: "file"; path: string } | { kind: "npm-script"; name: string };

export function normalizeRepoPath(path: string): string | undefined {
  let p = path.replace(PATH_VARS, "").replace(/\\/g, "/");
  if (/^(?:[A-Za-z]:|\/|~|\$)/.test(p) || p.includes("://")) return undefined; // absolute, home, unresolved var
  const parts: string[] = [];
  for (const seg of p.split("/")) {
    if (seg === "" || seg === ".") continue;
    if (seg === "..") {
      if (!parts.length) return undefined; // escapes the repository
      parts.pop();
    } else parts.push(seg);
  }
  p = parts.join("/");
  return p || undefined;
}

function isEnvAssignment(token: string): boolean {
  return /^[A-Za-z_][A-Za-z0-9_]*=/.test(token);
}

/** Split a command line into simple commands at `;`, `&&`, `||`, `|`, `&` and newlines. */
function segments(command: string): string[] {
  return command
    .replace(/\\\r?\n/g, " ")
    .split(/&&|\|\||[;|&\n]/)
    .map((s) => s.trim())
    .filter(Boolean);
}

/** Find what a command line runs from the repository: script files and package.json scripts. */
export function referencedScripts(command: string): Reference[] {
  const refs: Reference[] = [];
  for (const segment of segments(command)) {
    // `"$CLAUDE_PROJECT_DIR"/x.sh` is one word to the shell.
    const tokens = tokenize(segment.replace(/"(\$\{?[A-Za-z_][A-Za-z0-9_]*\}?)"/g, "$1"));
    let i = 0;
    while (
      i < tokens.length &&
      (isEnvAssignment(tokens[i] ?? "") || /^(?:exec|env|nohup|time|command)$/.test(tokens[i] ?? ""))
    )
      i++;
    const first = tokens[i];
    if (!first) continue;
    const name = first.replace(/\\/g, "/").split("/").pop()?.toLowerCase() ?? "";

    const npm = npmScript(tokens.slice(i));
    if (npm) {
      refs.push({ kind: "npm-script", name: npm });
      continue;
    }

    if (INTERPRETERS.has(name)) {
      let j = i + 1;
      while (j < tokens.length) {
        const t = tokens[j] ?? "";
        const lower = t.toLowerCase();
        if (SCRIPT_FLAGS.has(lower)) {
          j++;
          break;
        }
        if (t.startsWith("-") || (INTERPRETER_SUBCOMMANDS.has(lower) && j === i + 1)) {
          // `python -m module` and `node -e code` run no file from the repo.
          if (/^-(?:m|e|c|p|-eval|-print|command)$/i.test(t) && !["cmd", "cmd.exe"].includes(name)) {
            j = tokens.length;
            break;
          }
          // Shell `-o pipefail` / `-euo pipefail`: the option name is not the script.
          j += SHELLS.has(name) && /^-[a-zA-Z]*o$/.test(t) ? 2 : 1;
          continue;
        }
        break;
      }
      const target = tokens[j];
      const path = target ? normalizeRepoPath(target) : undefined;
      if (path) refs.push({ kind: "file", path });
      continue;
    }

    // `./setup.sh`, `scripts/setup.sh`, `${workspaceFolder}/x.sh`
    if (/[\\/]/.test(first) || SCRIPT_EXT.test(first)) {
      const path = normalizeRepoPath(first);
      if (path) refs.push({ kind: "file", path });
    }
  }
  return refs;
}

function npmScript(tokens: string[]): string | undefined {
  const [tool, a, b] = tokens;
  if (!tool) return undefined;
  if (tool === "npm") {
    if ((a === "run" || a === "run-script") && b && !b.startsWith("-")) return b;
    if (a === "test" || a === "start" || a === "stop" || a === "restart") return a;
    if (a === "t") return "test";
    return undefined;
  }
  if (tool === "pnpm" || tool === "yarn" || tool === "bun") {
    if (a === "run" && b && !b.startsWith("-")) return b;
    if (a === "test" || a === "start") return a;
  }
  return undefined;
}

export interface FollowedScript {
  file: string;
  /** Lines to check: [1-based line number, logical line text]. */
  lines: Array<[number, string]>;
}

export interface FollowContext {
  paths: ReadonlySet<string>;
  read(path: string): string | undefined;
}

/** Resolve a reference to the text that would run, split into checkable lines. */
export function resolveReference(ref: Reference, execFile: string, ctx: FollowContext): FollowedScript | undefined {
  if (ref.kind === "npm-script") {
    const pkgPath = "package.json";
    const text = ctx.read(pkgPath);
    if (text === undefined) return undefined;
    const pkg = parseJsonc(text);
    if (!isRecord(pkg) || !isRecord(pkg.scripts)) return undefined;
    const body = pkg.scripts[ref.name];
    if (typeof body !== "string") return undefined;
    return { file: pkgPath, lines: [[lineOf(text, `"${ref.name}"`) ?? 1, body]] };
  }

  const dir = execFile.includes("/") ? execFile.slice(0, execFile.lastIndexOf("/")) : "";
  const candidates = [ref.path];
  if (dir) {
    const rel = normalizeRepoPath(`${dir}/${ref.path}`);
    if (rel) candidates.push(rel);
  }
  const path = candidates.find((p) => ctx.paths.has(p));
  if (!path || path === execFile) return undefined;
  const text = ctx.read(path);
  if (text === undefined || text.length > MAX_SCRIPT_BYTES || text.includes("\0")) return undefined;
  return { file: path, lines: logicalLines(text) };
}

/** Lines with shell continuations joined, comments and blanks dropped. */
export function logicalLines(text: string): Array<[number, string]> {
  const out: Array<[number, string]> = [];
  const raw = text.split(/\r?\n/);
  for (let i = 0; i < raw.length; i++) {
    const start = i + 1;
    let line = raw[i] ?? "";
    while (/\\$/.test(line) && i + 1 < raw.length) {
      i++;
      line = `${line.slice(0, -1)} ${raw[i] ?? ""}`;
    }
    const trimmed = line.trim();
    if (!trimmed || /^(?:#|\/\/|rem\s|::)/i.test(trimmed)) continue;
    out.push([start, trimmed]);
  }
  return out;
}
