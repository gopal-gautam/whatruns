import { lstatSync, readdirSync, readFileSync, realpathSync } from "node:fs";
import { isAbsolute, join, relative, resolve, sep } from "node:path";

/** Where a scan reads files from: a directory on disk, a git ref, an in-memory map. */
export interface FileSource {
  /** Human readable description, e.g. a path or `git:main`. */
  readonly label: string;
  /** All repo-relative file paths (forward slashes), plus `dir/.git` markers for nested repos. */
  list(): string[];
  /** File contents as UTF-8, or undefined if missing / too large / binary. */
  read(path: string): string | undefined;
}

/** Directories never descended into. Nested `.git` dirs are still reported as markers. */
export const DEFAULT_SKIP_DIRS = new Set([
  "node_modules",
  ".git",
  ".hg",
  ".svn",
  ".venv",
  "venv",
  "__pycache__",
  ".tox",
  ".next",
  ".nuxt",
  ".turbo",
  ".cache",
  "target",
]);

export const MAX_FILE_BYTES = 2 * 1024 * 1024;
export const MAX_FILES = 200_000;

export function looksBinary(buf: Buffer): boolean {
  const n = Math.min(buf.length, 8000);
  for (let i = 0; i < n; i++) if (buf[i] === 0) return true;
  return false;
}

function isInside(root: string, abs: string): boolean {
  const rel = relative(root, abs);
  return rel !== "" && rel !== ".." && !rel.startsWith(`..${sep}`) && !isAbsolute(rel);
}

export class FsSource implements FileSource {
  readonly root: string;
  readonly label: string;
  private cache: string[] | undefined;
  private realRoot: string | undefined;

  constructor(root: string) {
    this.root = resolve(root);
    this.label = root;
  }

  list(): string[] {
    if (this.cache) return this.cache;
    const out: string[] = [];
    const walk = (abs: string, rel: string) => {
      let entries: import("node:fs").Dirent[];
      try {
        entries = readdirSync(abs, { withFileTypes: true });
      } catch {
        return;
      }
      for (const e of entries) {
        if (out.length >= MAX_FILES) return;
        const childRel = rel ? `${rel}/${e.name}` : e.name;
        if (e.isDirectory()) {
          if (e.name === ".git") {
            // A nested repository (or a submodule checkout). Record a marker; never descend.
            if (rel) out.push(childRel);
            continue;
          }
          if (DEFAULT_SKIP_DIRS.has(e.name)) continue;
          walk(join(abs, e.name), childRel);
        } else if (e.isFile()) {
          out.push(childRel);
        } else if (e.isSymbolicLink()) {
          // Never follow symlinks (they can point outside the repo), but list them.
          out.push(childRel);
        }
      }
    };
    walk(this.root, "");
    out.sort();
    this.cache = out;
    return out;
  }

  /**
   * Paths can come from repository content (an Aider `read:` list, a script a
   * hook runs), so a read never leaves the root: no `..`, no absolute paths,
   * and no symlinked directory on the way to the file.
   */
  read(path: string): string | undefined {
    const abs = resolve(this.root, path);
    if (!isInside(this.root, abs)) return undefined;
    try {
      const st = lstatSync(abs);
      if (!st.isFile() || st.size > MAX_FILE_BYTES) return undefined;
      this.realRoot ??= realpathSync(this.root);
      if (!isInside(this.realRoot, realpathSync(abs))) return undefined;
      const buf = readFileSync(abs);
      if (looksBinary(buf)) return undefined;
      return buf.toString("utf8");
    } catch {
      return undefined;
    }
  }
}

/** In-memory source; handy for tests and for embedding whatruns in other tools. */
export class MemorySource implements FileSource {
  readonly label: string;
  private files: Map<string, string>;

  constructor(files: Record<string, string>, label = "memory") {
    this.files = new Map(Object.entries(files));
    this.label = label;
  }

  list(): string[] {
    return [...this.files.keys()].sort();
  }

  read(path: string): string | undefined {
    return this.files.get(path);
  }
}
