import type { Surface, SurfaceEmitter } from "../types.ts";
import { collectMcpServers, emitMcpServers } from "../util/agent.ts";
import { asString, basename, isRecord, parseJsonc, parseYaml } from "../util/parse.ts";
import { emitContextFile } from "./common.ts";

/**
 * Continue (continue.dev).
 *
 * Workspace blocks in `.continue/<block>/*.yaml` are merged into the active
 * config automatically. MCP server blocks list servers as a YAML **list** of
 * `{ name, command, args, env, url }`. JSON files in `.continue/mcpServers/` use
 * the Claude/Cursor `{ mcpServers: { name: {...} } }` map. Whole configs in
 * `.continue/agents/` (older: `assistants/`, `configs/`) and `.continue/config.yaml`
 * use the same YAML schema. Rules and prompts are Markdown loaded into context.
 *
 * Docs: https://docs.continue.dev/customize/deep-dives/mcp ,
 * https://docs.continue.dev/customize/deep-dives/rules
 */

/** `[{ name, command, args }]` -> `{ name: { command, args } }` for collectMcpServers. */
export function mcpListToMap(list: unknown): Record<string, unknown> {
  const map: Record<string, unknown> = {};
  if (!Array.isArray(list)) return isRecord(list) ? list : map;
  list.forEach((entry, i) => {
    if (!isRecord(entry)) return;
    const name = asString(entry.name) ?? `server-${i + 1}`;
    map[name] = entry;
  });
  return map;
}

function ruleText(rule: unknown): string | undefined {
  if (typeof rule === "string") return rule;
  if (isRecord(rule)) return asString(rule.rule) ?? asString(rule.prompt);
  return undefined;
}

function emitYamlConfig(path: string, text: string, out: SurfaceEmitter): void {
  const cfg = parseYaml(text);
  if (!isRecord(cfg)) return;
  emitMcpServers(out, collectMcpServers(mcpListToMap(cfg.mcpServers)), path, text, {
    note: "Continue starts MCP servers from workspace config automatically",
  });
  for (const key of ["rules", "prompts"] as const) {
    const items = cfg[key];
    if (!Array.isArray(items)) continue;
    const texts = items.map(ruleText).filter((t): t is string => Boolean(t));
    if (texts.length) emitContextFile(out, path, texts.join("\n\n"), `${key}:${basename(path)}`);
  }
}

export const continueDev: Surface = {
  id: "continue",
  tool: "Continue",
  description: "MCP servers, rules and prompts from workspace .continue/ blocks and configs.",
  patterns: [
    ".continue/config.yaml",
    ".continue/{mcpServers,agents,assistants,configs,rules,prompts}/**/*.{yaml,yml}",
    ".continue/mcpServers/**/*.json",
    ".continue/{rules,prompts}/**/*.md",
  ],
  scanFile({ path, text }, out) {
    if (path.endsWith(".json")) {
      const cfg = parseJsonc(text);
      if (isRecord(cfg)) {
        emitMcpServers(out, collectMcpServers(cfg.mcpServers), path, text, {
          note: "Continue loads JSON MCP configs from .continue/mcpServers automatically",
        });
      }
      return;
    }
    if (path.endsWith(".md")) {
      emitContextFile(out, path, text, `${path.includes("/prompts/") ? "prompt" : "rule"}:${basename(path)}`);
      return;
    }
    emitYamlConfig(path, text, out);
  },
};
