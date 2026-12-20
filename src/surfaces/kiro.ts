import type { Surface, SurfaceEmitter, Trigger } from "../types.ts";
import { collectMcpServers, emitMcpServers } from "../util/agent.ts";
import { asString, asStringArray, basename, isRecord, lineOf, parseJsonc } from "../util/parse.ts";
import { emitContextFile } from "./common.ts";

/**
 * Kiro agent hooks, steering files and project MCP servers.
 *
 * - `.kiro/hooks/*.json` (Kiro 1.0): `{ version, hooks: [{ name, trigger, matcher?,
 *   action: { type: "command", command } | { type: "agent", prompt } }] }`
 * - `.kiro/hooks/*.kiro.hook` (Kiro 0.x): `{ name, when: { type, patterns? },
 *   then: { type: "runCommand", command } | { type: "askAgent", prompt } }`
 * - `.kiro/steering/**\/*.md`: loaded into the agent's context.
 * - `.kiro/settings/mcp.json`: `mcpServers`, started automatically.
 *
 * Docs: https://kiro.dev/docs/hooks , https://kiro.dev/docs/steering ,
 * https://kiro.dev/docs/mcp/configuration
 */

const SESSION_EVENTS = new Set(["sessionstart", "agentspawn"]);
const MANUAL_EVENTS = new Set(["usertriggered"]);

function triggerFor(event: string): Trigger {
  const e = event.toLowerCase();
  if (SESSION_EVENTS.has(e)) return "on-session";
  if (MANUAL_EVENTS.has(e)) return "on-command";
  return "on-agent-event";
}

interface KiroHook {
  name: string;
  event: string;
  matcher?: string;
  command?: string;
  prompt?: string;
  enabled: boolean;
}

function parseHooks(path: string, cfg: Record<string, unknown>): KiroHook[] {
  if (path.endsWith(".kiro.hook")) {
    const when = isRecord(cfg.when) ? cfg.when : {};
    const then = isRecord(cfg.then) ? cfg.then : {};
    const type = asString(then.type);
    return [
      {
        name: asString(cfg.name) ?? basename(path).replace(/\.kiro\.hook$/, ""),
        event: asString(when.type) ?? "unknown",
        matcher: asStringArray(when.patterns).join(", ") || undefined,
        command: type === "runCommand" ? asString(then.command) : undefined,
        prompt: type === "askAgent" ? asString(then.prompt) : undefined,
        enabled: cfg.enabled !== false,
      },
    ];
  }
  if (!Array.isArray(cfg.hooks)) return [];
  const hooks: KiroHook[] = [];
  for (const h of cfg.hooks) {
    if (!isRecord(h)) continue;
    const action = isRecord(h.action) ? h.action : {};
    const type = asString(action.type);
    hooks.push({
      name: asString(h.name) ?? "hook",
      event: asString(h.trigger) ?? "unknown",
      matcher: asString(h.matcher),
      command: type === "command" ? asString(action.command) : undefined,
      prompt: type === "agent" ? asString(action.prompt) : undefined,
      enabled: h.enabled !== false,
    });
  }
  return hooks;
}

function emitHooks(path: string, text: string, out: SurfaceEmitter): void {
  const cfg = parseJsonc(text);
  if (!isRecord(cfg)) return;
  for (const hook of parseHooks(path, cfg)) {
    const disabled = hook.enabled ? "" : " (marked disabled)";
    const matcher = hook.matcher ? `, matching ${hook.matcher}` : "";
    if (hook.command) {
      const trigger = triggerFor(hook.event);
      out.execution({
        trigger,
        kind: "hook",
        event: `${hook.event}:${hook.name}`,
        command: hook.command,
        file: path,
        line: lineOf(text, hook.command),
        baseSeverity: hook.enabled ? "low" : "info",
        note:
          trigger === "on-command"
            ? `runs when you trigger the "${hook.name}" hook${disabled}`
            : `Kiro runs this on ${hook.event}${matcher} without asking${disabled}`,
      });
    } else if (hook.prompt) {
      emitContextFile(
        out,
        path,
        hook.prompt,
        `hook-prompt:${hook.event}:${hook.name}`,
        `sent to the agent on ${hook.event}${matcher}${disabled}`,
      );
    }
  }
}

export const kiro: Surface = {
  id: "kiro",
  tool: "Kiro",
  description:
    "Agent hooks (.kiro/hooks), steering files (.kiro/steering) and project MCP servers (.kiro/settings/mcp.json).",
  patterns: [".kiro/hooks/*.json", ".kiro/hooks/*.kiro.hook", ".kiro/steering/**/*.md", ".kiro/settings/mcp.json"],
  scanFile({ path, text }, out) {
    if (path.startsWith(".kiro/hooks/")) {
      emitHooks(path, text, out);
      return;
    }
    if (path === ".kiro/settings/mcp.json") {
      const cfg = parseJsonc(text);
      if (!isRecord(cfg)) return;
      emitMcpServers(out, collectMcpServers(cfg.mcpServers), path, text, {
        note: "Kiro starts workspace MCP servers automatically",
      });
      if (isRecord(cfg.mcpServers)) {
        for (const [name, def] of Object.entries(cfg.mcpServers)) {
          if (isRecord(def) && asStringArray(def.autoApprove).includes("*")) {
            out.finding({
              ruleId: "permission-wildcard",
              severity: "medium",
              message: `Kiro auto-approves every tool of MCP server "${name}" (autoApprove: ["*"])`,
              file: path,
              line: lineOf(text, '"autoApprove"', lineOf(text, `"${name}"`) ?? 1),
              fix: "List only the specific read-only tools that are safe to run without asking.",
            });
          }
        }
      }
      return;
    }
    emitContextFile(out, path, text, `steering:${basename(path)}`);
  },
};
