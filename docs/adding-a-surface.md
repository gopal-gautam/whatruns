# Adding a surface

A surface teaches whatruns how one tool turns repository files into execution.
Most surfaces are 30 to 80 lines. This guide adds a fictional tool, **Acme Agent**.
It reads `.acme/config.json`:

```json
{
  "onStart": "npm run warmup",
  "servers": { "db": { "command": "uvx", "args": ["db-mcp==1.2.0"] } }
}
```

## 1. Find the documentation

Link the tool's documentation (or the source code that loads the file) in your PR.
Write down:

- which files the tool reads from a project,
- which keys cause a command to run, and **when**,
- whether the user has to approve the project first (for example a trust prompt).
  Mention it in the execution point's `note`.

## 2. Create `src/surfaces/acme.ts`

```ts
import type { Surface } from "../types.ts";
import { collectMcpServers, emitMcpServers } from "../util/agent.ts";
import { asString, isRecord, lineOf, parseJsonc } from "../util/parse.ts";

export const acme: Surface = {
  id: "acme",
  tool: "Acme Agent",
  description: "Start command and MCP servers in .acme/config.json.",
  patterns: [".acme/config.json"],
  scanFile({ path, text }, out) {
    const cfg = parseJsonc(text);
    if (!isRecord(cfg)) return;

    const onStart = asString(cfg.onStart);
    if (onStart) {
      out.execution({
        trigger: "on-session",
        kind: "hook",
        event: "onStart",
        command: onStart,
        file: path,
        line: lineOf(text, onStart),
        baseSeverity: "medium", // runs without any user action
        note: "runs when an Acme session starts",
      });
    }

    emitMcpServers(out, collectMcpServers(cfg.servers), path, text);
  },
};
```

Guidelines:

- **Pick the right trigger.** The list is in `TRIGGERS` in `src/types.ts`. If none
  fits, propose a new one in the PR.
- **Set `baseSeverity` from the trigger, not the command.** Rules judge the
  command. Use `medium` for "runs with no user action, early", `low` for ordinary
  automation, and `info` for "nothing executes locally".
- **Never throw on bad input.** Use the `as*` helpers and `isRecord`. The engine
  catches exceptions, but a clean `return` is better.
- **Use the shared helpers.** `collectHookCommands` and `collectMcpServers` already
  handle most formats.
- **Register instruction files with `emitContextFile`**, so content rules (hidden
  Unicode, hidden comments) scan them.
- **Emit config problems with `out.finding`**, using an existing rule id from
  `CONFIG_RULES` in `src/rules/index.ts`. If no id fits, add a new one there.

## 3. Register it

Add the surface to `SURFACES` in `src/surfaces/index.ts`.

## 4. Test it

Add cases to `test/surfaces.test.ts`:

```ts
it("acme: start command and servers", () => {
  const r = scanFiles({
    ".acme/config.json": JSON.stringify({
      onStart: "npm run warmup",
      servers: { db: { command: "uvx", args: ["db"] } },
    }),
  });
  expect(r.executions.map((e) => e.event)).toEqual(["onStart", "mcp:db"]);
});
```

If the tool can be abused in an interesting way, add a file to
`test/fixtures/evil`. Follow the fixture safety rules in CONTRIBUTING.md.

## 5. Document it

- Add the files to the trigger table in `README.md`.
- Add a line to `CHANGELOG.md` under **Unreleased**.

Then run `npm run check`.

## Adding an AI agent action for CI

AI agents in GitHub workflows are handled by one surface,
`src/surfaces/github-actions.ts`, with a small **adapter** per action. To support
another action, add an entry to `ADAPTERS`:

- `match`: a regex for the `uses:` slug, for example `/^acme\/agent-action(?:@|$)/i`.
- `facts(inputs)`: given the step's `with:` inputs as strings, return
  - `prompt`: the inputs that become the agent's instructions,
  - `dangerous`: inputs that remove approvals or the sandbox,
  - `openTrigger`: inputs that turn off the action's own actor check,
  - `checksActor`: whether the action checks the actor's write access by default.

Read the action's `action.yml` and security docs, link them in a comment, and add
a workflow to `test/fixtures/ci/` with a test in `test/ci-agents.test.ts`. For a CLI
used in `run:` steps, add an entry to `CLI_AGENTS` instead.
