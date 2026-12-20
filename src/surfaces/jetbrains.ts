import type { Surface, SurfaceEmitter, TreeContext } from "../types.ts";
import { lineOf } from "../util/parse.ts";

/**
 * JetBrains IDEs (IntelliJ IDEA, WebStorm, PyCharm, GoLand, ...).
 *
 * - `.idea/startup.xml` (component `ProjectStartupSharedConfiguration`) lists run
 *   configurations the IDE starts automatically when a **trusted** project opens:
 *   `<configuration id="<Type>.<name>" name="<name>"/>`.
 * - Shared run configurations live in `.idea/runConfigurations/*.xml` and
 *   `.run/*.run.xml` (`<component name="ProjectRunConfigurationManager">`), and
 *   sometimes in a committed `.idea/workspace.xml` (`RunManager`).
 * - Shell Script configurations (`type="ShConfigurationType"`) carry
 *   `SCRIPT_TEXT` or `SCRIPT_PATH`; "before launch" tasks run other configurations
 *   (`RunConfigurationTask`) or IDE external tools (`ToolBeforeRunTask`).
 *
 * Source: intellij-community (`ProjectStartupRunner.kt`, `ShRunConfiguration`).
 * This is a focused tag/attribute reader, not a full XML parser.
 */

const ENTITIES: Record<string, string> = { amp: "&", lt: "<", gt: ">", quot: '"', apos: "'" };

export function decodeXml(s: string): string {
  return s.replace(/&(#x[0-9a-f]+|#\d+|amp|lt|gt|quot|apos);/gi, (_, e: string) => {
    if (e[0] === "#") {
      const code = e[1]?.toLowerCase() === "x" ? Number.parseInt(e.slice(2), 16) : Number.parseInt(e.slice(1), 10);
      return Number.isFinite(code) ? String.fromCodePoint(code) : "";
    }
    return ENTITIES[e.toLowerCase()] ?? "";
  });
}

export function xmlAttrs(tag: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const m of tag.matchAll(/([\w:.-]+)\s*=\s*(?:"([^"]*)"|'([^']*)')/g)) {
    out[m[1] ?? ""] = decodeXml(m[2] ?? m[3] ?? "");
  }
  return out;
}

interface XmlElement {
  attrs: Record<string, string>;
  body: string;
  offset: number;
}

/** Non-nested elements with this tag name. */
export function xmlElements(xml: string, tag: string): XmlElement[] {
  const re = new RegExp(`<${tag}\\b([^>]*?)(?:/>|>([\\s\\S]*?)</${tag}>)`, "g");
  return [...xml.matchAll(re)].map((m) => ({ attrs: xmlAttrs(m[1] ?? ""), body: m[2] ?? "", offset: m.index ?? 0 }));
}

interface RunConfig {
  name: string;
  type: string;
  file: string;
  line?: number;
  command?: string;
  beforeLaunch: Array<{ config?: string; tool?: string }>;
}

function shellCommand(options: Record<string, string>): string | undefined {
  if (options.EXECUTE_SCRIPT_FILE === "false") return options.SCRIPT_TEXT?.trim() || undefined;
  const path = options.SCRIPT_PATH?.replace(/^\$PROJECT_DIR\$[\\/]/, "./");
  if (!path) return options.SCRIPT_TEXT?.trim() || undefined;
  return [options.INTERPRETER_PATH, options.INTERPRETER_OPTIONS, path, options.SCRIPT_OPTIONS]
    .map((s) => s?.trim())
    .filter(Boolean)
    .join(" ");
}

export function parseRunConfigs(file: string, xml: string): RunConfig[] {
  const configs: RunConfig[] = [];
  for (const el of xmlElements(xml, "configuration")) {
    const { name, type } = el.attrs;
    if (!name || !type || el.attrs.default === "true") continue;
    const options: Record<string, string> = {};
    for (const opt of xmlElements(el.body, "option")) {
      if (opt.attrs.name && opt.attrs.value !== undefined) options[opt.attrs.name] = opt.attrs.value;
    }
    const beforeLaunch: RunConfig["beforeLaunch"] = [];
    for (const method of xmlElements(el.body, "method")) {
      for (const opt of xmlElements(method.body, "option")) {
        if (opt.attrs.enabled === "false") continue;
        if (opt.attrs.name === "RunConfigurationTask" && opt.attrs.run_configuration_name)
          beforeLaunch.push({ config: opt.attrs.run_configuration_name });
        else if (opt.attrs.name === "ToolBeforeRunTask" && opt.attrs.actionId)
          beforeLaunch.push({ tool: opt.attrs.actionId.replace(/^Tool_External Tools_/, "") });
      }
    }
    configs.push({
      name,
      type,
      file,
      line: xml.slice(0, el.offset).split("\n").length,
      command: type === "ShConfigurationType" ? shellCommand(options) : undefined,
      beforeLaunch,
    });
  }
  return configs;
}

const RUN_CONFIG_FILE = /^(?:\.idea\/runConfigurations\/[^/]+\.xml|\.run\/[^/]+\.run\.xml|\.idea\/workspace\.xml)$/;

/** Emit startup tasks (and what they run before launch); returns the configuration names that run on open. */
function emitStartup(tree: TreeContext, out: SurfaceEmitter, configs: RunConfig[]): Set<string> {
  const startupFile = ".idea/startup.xml";
  const seen = new Set<string>();
  const xml = tree.read(startupFile);
  if (xml === undefined) return seen;
  const byName = new Map(configs.map((c) => [c.name, c]));

  const emit = (name: string, why: string, line?: number) => {
    if (seen.has(name)) return;
    seen.add(name);
    const cfg = byName.get(name);
    if (!cfg) {
      out.execution({
        trigger: "on-open",
        kind: "task",
        event: `startup task "${name}"`,
        file: startupFile,
        line,
        baseSeverity: "medium",
        note: `${why}; its run configuration is not committed, so what it runs is unknown`,
      });
      return;
    }
    out.execution({
      trigger: "on-open",
      kind: "task",
      event: `startup task "${name}"`,
      command: cfg.command,
      file: cfg.file,
      line: cfg.line,
      baseSeverity: "medium",
      note: cfg.command ? why : `${why}; runs the ${cfg.type} run configuration "${name}"`,
    });
    for (const step of cfg.beforeLaunch) {
      if (step.config) emit(step.config, `runs before startup task "${name}"`, line);
      else if (step.tool) {
        out.execution({
          trigger: "on-open",
          kind: "task",
          event: `external tool "${step.tool}"`,
          file: cfg.file,
          line: lineOf(xml, step.tool) ?? cfg.line,
          baseSeverity: "low",
          note: `runs the IDE external tool "${step.tool}" before startup task "${name}" (defined in your IDE settings, not the repository)`,
        });
      }
    }
  };

  for (const el of xmlElements(xml, "configuration")) {
    const name = el.attrs.name ?? el.attrs.id?.replace(/^[^.]*\./, "");
    if (!name) continue;
    emit(
      name,
      "runs automatically when the project is opened in a trusted JetBrains IDE (.idea/startup.xml)",
      xml.slice(0, el.offset).split("\n").length,
    );
  }
  return seen;
}

export const jetbrains: Surface = {
  id: "jetbrains",
  tool: "JetBrains IDEs",
  description:
    "Startup tasks (.idea/startup.xml) that run on project open, and shell-script run configurations in .idea/runConfigurations, .run and .idea/workspace.xml.",
  patterns: [],
  scanTree(tree, out) {
    const configs: RunConfig[] = [];
    for (const path of tree.paths) {
      if (!RUN_CONFIG_FILE.test(path)) continue;
      const xml = tree.read(path);
      if (xml !== undefined) configs.push(...parseRunConfigs(path, xml));
    }
    const onOpen = emitStartup(tree, out, configs);
    // Shell-script configurations that only run when you start them.
    for (const cfg of configs) {
      if (!cfg.command || onOpen.has(cfg.name)) continue;
      out.execution({
        trigger: "on-command",
        kind: "task",
        event: `run configuration "${cfg.name}"`,
        command: cfg.command,
        file: cfg.file,
        line: cfg.line,
        baseSeverity: "low",
        note: "runs when you start this run configuration",
      });
    }
  },
};
