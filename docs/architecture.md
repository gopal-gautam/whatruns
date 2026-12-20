# Architecture

whatruns is a small pipeline with four stages. Each stage is pure data in, data out.

```
FileSource ──► Surfaces ──► Rules ──► Report ──► Renderer
(list/read)    (parse)      (judge)   (merge)    (text/json/…)
```

## 1. FileSource (`src/source.ts`)

A `FileSource` lists repo-relative paths and reads files. Implementations:

- `FsSource` walks a directory.
  - It never follows symlinks.
  - It skips `node_modules`, `.git` and build caches.
  - Files larger than 2 MiB and binary files are skipped.
  - A nested `.git` directory is never entered, but it is recorded as a
    `dir/.git` marker so the git surface can report it.
- `MemorySource` holds files in memory. Tests and embedders use it.

- `GitRefSource` (`src/git-source.ts`) reads files from a commit with `git ls-tree`
  and `git cat-file`, so `diff` can compare base and head without a checkout.
  - It hardens git against untrusted repositories: no pager, no fsmonitor, no
    system config.
  - It rejects refs that look like options.

## Diff mode (`src/diff.ts`)

`diff(base, head)` scans both sides with the same config, then keeps:

- execution points whose id is new in head,
- findings whose identity (rule, file, message, execution id, but **not** line) is
  new in head.

Execution points that disappear go into `report.diff.removed`. The CLI loads the
config from the base ref.

## 2. Surfaces (`src/surfaces/*.ts`)

A **surface** knows how one tool turns files into execution. It declares glob
`patterns`, and the engine calls `scanFile` for each file that matches. A surface
emits three kinds of output:

- **Execution points** (`out.execution`): something that runs or is loaded.
  - It records a `trigger` (when it fires), a `kind`, an `event` (tool-specific,
    such as `SessionStart`), the `command`, and the `file` and `line`.
  - Its `baseSeverity` reflects how exposed the trigger is. For example,
    `initializeCommand` running on the host is `medium`.
- **Findings** (`out.finding`): problems with configuration that are not a single
  command, such as permission bypasses or environment overrides.
- **Context documents** (`out.context`): text that ends up in an agent's
  instructions. Content rules scan these.

Surfaces can also implement `scanTree` for checks that span files, such as
embedded repositories.

Helpers in `src/util/agent.ts` parse the shapes many tools share: Claude-style
hook blocks, `mcpServers` maps and `env` blocks. A new agent surface is often only
a few lines.

## 3. Rules (`src/rules/*.ts`)

- **Command rules** (`checkCommand`) run on every execution point that has a
  command. The engine also runs the `invisible-unicode` check on commands.
  `src/follow.ts` finds the repository scripts a command runs (`./x.sh`,
  `bash x.sh`, `node x.js`, `npm run x`, …), and the engine runs the same command
  rules on each logical line of those files, one level deep. Those findings keep
  the execution point's `executionId` but carry the script's `file` and `line`.
- **Content rules** (`checkContent`) run on every context document.
- **Config rules** are metadata only (id, title, description, fix). Surfaces emit
  them directly, and SARIF and `whatruns rules` list them.

A rule hit can raise or lower its own severity. For example, `credential-access`
becomes `critical` when the same command also contacts the network.

## 4. Report (`src/scan.ts`)

The engine then:

1. Applies severity overrides from config.
2. De-duplicates findings.
3. Moves ignored findings into `suppressed`. They stay visible, because a
   malicious repo could ship its own ignore file.
4. Gives each execution point `severity = max(baseSeverity, its findings)`.
5. Sorts execution points by trigger order, then by severity.

Each execution point's `id` is a hash of `surface`, `file`, `event` and `command`.
The line number is left out on purpose, so ids stay stable when unrelated lines
move. `diff` mode will rely on this.

## 5. Renderers (`src/report/*.ts`)

Renderers turn a `ScanReport` into text or JSON. The JSON shape is versioned with
`schemaVersion` and only changes in a backwards-compatible way within a major
version.

## Design principles

- **Never execute anything.** No `child_process` in the scan path (except `git`
  plumbing in diff mode), no `eval`, no network.
- **Tolerant parsing.** A malformed file must never abort a scan. Parsers accept
  JSONC, trailing commas and unknown keys.
- **Explainable output.** Every finding names a rule id, a file and line, and a
  fix.
- **Order by time.** Grouping by trigger answers "what happens first if I open this
  repo?"
