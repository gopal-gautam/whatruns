import { execFileSync } from "node:child_process";
import { resolve } from "node:path";
import { type FileSource, looksBinary, MAX_FILE_BYTES } from "./source.ts";

/**
 * Hardened git invocation for reading untrusted repositories:
 * no pager, no fsmonitor, no textconv, no optional locks, and no system/global config.
 */
const GIT_ARGS = ["-c", "core.fsmonitor=false", "-c", "core.pager=cat", "--no-optional-locks"];
const GIT_ENV: NodeJS.ProcessEnv = {
  ...process.env,
  GIT_CONFIG_NOSYSTEM: "1",
  GIT_TERMINAL_PROMPT: "0",
  GIT_PAGER: "cat",
  LC_ALL: "C",
};

export class GitError extends Error {}

function git(cwd: string, args: string[], maxBuffer = 64 * 1024 * 1024): Buffer {
  try {
    return execFileSync("git", [...GIT_ARGS, ...args], {
      cwd,
      env: GIT_ENV,
      maxBuffer,
      stdio: ["ignore", "pipe", "pipe"],
      windowsHide: true,
    });
  } catch (err) {
    const e = err as { stderr?: Buffer; message: string; code?: string };
    if (e.code === "ENOENT") throw new GitError("git is not installed or not on PATH");
    throw new GitError((e.stderr?.toString() || e.message).trim());
  }
}

/**
 * Reads files from a git commit (branch, tag or SHA) without checking it out.
 * Paths are relative to `dir`, which may be a subdirectory of the repository.
 */
export class GitRefSource implements FileSource {
  readonly label: string;
  readonly ref: string;
  readonly commit: string;
  private readonly dir: string;
  private cache: string[] | undefined;

  constructor(dir: string, ref: string) {
    if (ref.startsWith("-")) throw new GitError(`invalid ref "${ref}"`);
    this.dir = resolve(dir);
    this.ref = ref;
    this.label = `git:${ref}`;
    this.commit = git(this.dir, ["rev-parse", "--verify", "--quiet", `${ref}^{commit}`])
      .toString()
      .trim();
    if (!/^[0-9a-f]{40,64}$/.test(this.commit)) throw new GitError(`unknown revision "${ref}"`);
  }

  list(): string[] {
    if (this.cache) return this.cache;
    // Without --full-tree, ls-tree lists paths relative to (and limited to) the cwd.
    const out = git(this.dir, ["ls-tree", "-r", "-z", "--name-only", this.commit]).toString("utf8");
    this.cache = out
      .split("\0")
      .filter(Boolean)
      .filter((p) => !p.split("/").includes("node_modules"))
      .sort();
    return this.cache;
  }

  read(path: string): string | undefined {
    try {
      const buf = git(this.dir, ["cat-file", "blob", `${this.commit}:./${path}`], MAX_FILE_BYTES + 1024);
      if (buf.length > MAX_FILE_BYTES || looksBinary(buf)) return undefined;
      return buf.toString("utf8");
    } catch {
      return undefined;
    }
  }
}
