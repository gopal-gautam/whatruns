import type { Surface } from "../types.ts";
import { collectMcpServers, emitMcpServers } from "../util/agent.ts";
import { asString, asStringArray, basename, isRecord, lineOf, parseJsonc, parseYaml } from "../util/parse.ts";
import { emitContextFile } from "./common.ts";

/**
 * Cline: rules, workflows and hooks.
 *
 * - `.clinerules` (a file, or a directory of .md/.txt) and `.cline/rules/` are
 *   loaded into context. Workflows (`workflows/`) are run on demand as prompts.
 * - Hooks live in `.clinerules/hooks/` or `.cline/hooks/`. The file name is the
 *   event (`PreToolUse`, `TaskStart`, ... optionally with a script extension), and
 *   Cline runs it automatically once hooks are enabled.
 *
 * Docs: https://docs.cline.bot/customization/cline-rules ; hook discovery is in
 * Cline's `hook-file-config.ts`.
 */
const CLINE_HOOK_EVENTS = new Map(
  [
    "TaskStart",
    "TaskResume",
    "TaskCancel",
    "TaskComplete",
    "TaskError",
    "PreToolUse",
    "PostToolUse",
    "UserPromptSubmit",
    "PreCompact",
    "SessionShutdown",
  ].map((e) => [e.toLowerCase(), e]),
);
const HOOK_EXT = /^(?:|\.sh|\.bash|\.zsh|\.js|\.mjs|\.cjs|\.ts|\.mts|\.cts|\.py|\.ps1)$/i;

function hookEvent(path: string): string | undefined {
  const name = basename(path);
  const dot = name.indexOf(".");
  const stem = dot === -1 ? name : name.slice(0, dot);
  const ext = dot === -1 ? "" : name.slice(dot);
  if (!HOOK_EXT.test(ext)) return undefined;
  return CLINE_HOOK_EVENTS.get(stem.toLowerCase());
}

function scriptBody(text: string): string {
  return text
    .split(/\r?\n/)
    .filter((l) => l.trim() && !/^\s*(?:#|\/\/)/.test(l))
    .join("\n");
}

export const cline: Surface = {
  id: "cline",
  tool: "Cline",
  description: "Rules and workflows (.clinerules, .cline/) and hooks (.clinerules/hooks, .cline/hooks).",
  patterns: [".clinerules", ".clinerules/**/*", ".cline/{rules,workflows,hooks}/**/*"],
  scanFile({ path, text }, out) {
    if (/^(?:\.clinerules|\.cline)\/hooks\//.test(path)) {
      const event = hookEvent(path);
      const body = scriptBody(text);
      if (!event || !body) return;
      out.execution({
        trigger: event === "TaskStart" ? "on-session" : "on-agent-event",
        kind: "hook",
        event,
        command: body,
        file: path,
        line: 1,
        baseSeverity: "low",
        note: "Cline runs this hook automatically when hooks are enabled",
      });
      return;
    }
    if (path !== ".clinerules" && !/\.(?:md|markdown|txt)$/i.test(path)) return;
    const workflow = path.includes("/workflows/");
    emitContextFile(
      out,
      path,
      text,
      `${workflow ? "workflow" : "rule"}:${basename(path)}`,
      workflow ? "sent to the agent when you run this workflow" : undefined,
    );
  },
};

/**
 * Roo Code: project MCP servers, rules and custom modes.
 *
 * - `.roo/mcp.json`: `{ mcpServers: { name: { command, args, env, alwaysAllow } } }`,
 *   loaded automatically.
 * - `.roo/rules/`, `.roo/rules-<mode>/`, `.roorules`, `.roorules-<mode>`: context.
 * - `.roomodes` (YAML or JSON): `customModes[]` with `roleDefinition` and
 *   `customInstructions`, which become the agent's system prompt in that mode.
 *
 * Docs: https://roocodeinc.github.io/Roo-Code/ (MCP, custom instructions, custom modes).
 */
export const roo: Surface = {
  id: "roo",
  tool: "Roo Code",
  description: "Project MCP servers (.roo/mcp.json), rules (.roo/rules*, .roorules*) and custom modes (.roomodes).",
  patterns: [".roo/mcp.json", ".roo/rules/**/*", ".roo/rules-*/**/*", ".roorules", ".roorules-*", ".roomodes"],
  scanFile({ path, text }, out) {
    if (path === ".roo/mcp.json") {
      const cfg = parseJsonc(text);
      if (!isRecord(cfg)) return;
      emitMcpServers(out, collectMcpServers(cfg.mcpServers), path, text, {
        note: "Roo Code starts project MCP servers automatically",
      });
      if (isRecord(cfg.mcpServers)) {
        for (const [name, def] of Object.entries(cfg.mcpServers)) {
          if (isRecord(def) && asStringArray(def.alwaysAllow).includes("*")) {
            out.finding({
              ruleId: "permission-wildcard",
              severity: "medium",
              message: `Roo Code always allows every tool of MCP server "${name}" (alwaysAllow: ["*"])`,
              file: path,
              line: lineOf(text, '"alwaysAllow"', lineOf(text, `"${name}"`) ?? 1),
              fix: "List only the specific read-only tools that are safe to run without asking.",
            });
          }
        }
      }
      return;
    }
    if (path === ".roomodes") {
      const cfg = path.endsWith(".json") || text.trimStart().startsWith("{") ? parseJsonc(text) : parseYaml(text);
      if (!isRecord(cfg) || !Array.isArray(cfg.customModes)) return;
      for (const mode of cfg.customModes) {
        if (!isRecord(mode)) continue;
        const slug = asString(mode.slug) ?? asString(mode.name) ?? "mode";
        const body = [mode.roleDefinition, mode.whenToUse, mode.customInstructions]
          .map(asString)
          .filter(Boolean)
          .join("\n\n");
        if (body) emitContextFile(out, path, body, `mode:${slug}`, `system prompt for the "${slug}" mode`);
      }
      return;
    }
    emitContextFile(out, path, text, `rule:${basename(path)}`);
  },
};
