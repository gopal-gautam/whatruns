import type { CommandRule } from "../types.ts";

/** Where a new command starts: line start, after a separator, or inside a subshell. */
const CMD_START = String.raw`(?:^|[;&|(\x60\n]|\$\()\s*`;
/** Optional `VAR=value` assignments and pass-through wrappers before the command. */
const PREFIX = String.raw`(?:[A-Za-z_][A-Za-z0-9_]*=\S*\s+)*(?:(?:exec|env|nohup|time|command|xargs(?:\s+-\S+)*)\s+)*`;

/** Elevation programs, matched only in command position so `grep sudo` or `echo "use sudo"` don't fire. */
const ELEVATORS: Array<{ re: RegExp; message: (m: RegExpExecArray) => string }> = [
  {
    re: new RegExp(`${CMD_START}${PREFIX}(sudo|doas|pkexec|gsudo|run0)(?=\\s|$)`, "m"),
    message: (m) => `runs the command with elevated privileges using ${(m[1] ?? "sudo").toLowerCase()}`,
  },
  {
    re: new RegExp(`${CMD_START}${PREFIX}su(?:\\s+-[a-z]*)*\\s+(?:-c\\b|root\\b|-\\s|-$)`, "m"),
    message: () => "switches to another user with su",
  },
  {
    re: new RegExp(`${CMD_START}${PREFIX}runas(?:\\.exe)?\\s+\\/`, "im"),
    message: () => "starts the command as another user with runas",
  },
  {
    re: /\bstart-process\b[^\n]*?-verb\s+["']?runas\b/i,
    message: () => "starts an elevated process with Start-Process -Verb RunAs",
  },
];

export const elevatedCommand: CommandRule = {
  id: "uses-sudo",
  title: "Runs with elevated privileges",
  severity: "medium",
  description: "The command elevates to root or another user, so anything it runs can change the whole machine.",
  fix: "Repository automation should not need elevation. Remove the command, or document why it is required.",
  checkCommand(command) {
    for (const { re, message } of ELEVATORS) {
      const m = re.exec(command);
      if (m) return [{ message: message(m) }];
    }
    return [];
  },
};
