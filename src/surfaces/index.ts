import type { Surface } from "../types.ts";
import { agentsMd } from "./agents-md.ts";
import { aider } from "./aider.ts";
import { claudeCode } from "./claude-code.ts";
import { cline, roo } from "./cline.ts";
import { codex } from "./codex.ts";
import { continueDev } from "./continue.ts";
import { copilot } from "./copilot.ts";
import { cursor } from "./cursor.ts";
import { devcontainer } from "./devcontainer.ts";
import { geminiCli } from "./gemini-cli.ts";
import { git } from "./git.ts";
import { githubActions } from "./github-actions.ts";
import { jetbrains } from "./jetbrains.ts";
import { kiro } from "./kiro.ts";
import { opencode } from "./opencode.ts";
import { packages } from "./packages.ts";
import { shellEnv } from "./shell-env.ts";
import { vscode } from "./vscode.ts";
import { windsurf } from "./windsurf.ts";
import { zed } from "./zed.ts";

/**
 * Every supported surface. To add a tool, create `src/surfaces/<tool>.ts`,
 * export a `Surface`, and add it here. See docs/adding-a-surface.md.
 */
export const SURFACES: Surface[] = [
  claudeCode,
  cursor,
  vscode,
  geminiCli,
  codex,
  copilot,
  windsurf,
  zed,
  jetbrains,
  kiro,
  continueDev,
  cline,
  roo,
  aider,
  agentsMd,
  devcontainer,
  shellEnv,
  packages,
  git,
  githubActions,
  opencode,
];

export function surfaceById(id: string): Surface | undefined {
  return SURFACES.find((s) => s.id === id);
}
