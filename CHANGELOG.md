# Changelog

All notable changes to this project are documented here. The format follows
[Keep a Changelog](https://keepachangelog.com/en/1.1.0/), and the project uses
[Semantic Versioning](https://semver.org/).

## [Unreleased]

### Added

- Detect VS Code folder-open tasks and executable settings in `*.code-workspace` files.
- `jetbrains` surface: startup tasks in `.idea/startup.xml` run when a trusted
  project opens (`on-open`), resolved against shared run configurations in
  `.idea/runConfigurations/`, `.run/*.run.xml` and a committed
  `.idea/workspace.xml`, including what they run before launch. Shell Script run
  configurations are `on-command`.
- The `uses-sudo` rule flags commands that elevate privileges with `sudo`,
  `doas`, `pkexec`, `run0`, `gsudo`, `su`, `runas` or
  `Start-Process -Verb RunAs`. It only matches in command position, so
  `grep sudo` or `echo "use sudo"` do not fire.
- `github-actions` surface: AI agents in GitHub workflows become `on-ci`
  execution points (kind `ci-agent`). Adapters cover
  `anthropics/claude-code-action`, `claude-code-base-action`,
  `google-github-actions/run-gemini-cli`, `openai/codex-action`, the opencode
  action and `mirrajabi/aider-github-action`, plus AI CLIs in `run:` steps. New
  rules:
  - `ci-untrusted-prompt`
  - `ci-pr-head-config-injection`
  - `ci-agent-untrusted-actor`
  - `ci-agent-excessive-permissions`
- New surfaces:
  - `kiro`: agent hooks in `.kiro/hooks/*.json` (Kiro 1.0) and `*.kiro.hook`
    (0.x), steering files, and `.kiro/settings/mcp.json` (flags
    `autoApprove: ["*"]`).
  - `continue`: MCP servers from workspace `.continue/` YAML blocks (a list) and
    JSON files, configs in `.continue/agents/`, rules and prompts.
  - `cline`: `.clinerules` (file or directory), `.cline/rules`, workflows, and
    hooks in `.clinerules/hooks/` / `.cline/hooks/` named after their event.
  - `roo`: `.roo/mcp.json` (flags `alwaysAllow: ["*"]`), `.roo/rules*`,
    `.roorules*` and `.roomodes`.
- Nix `shellHook` in `flake.nix` / `shell.nix` (and `default.nix` for
  `use nix`): `on-enter` when `.envrc` has `use flake` / `use nix`, otherwise
  `on-command` (`nix develop` / `nix-shell`).
- Command rules now follow the scripts an execution point runs, one level deep:
  `./setup.sh`, `bash x.sh`, `node hooks/x.js`, `pwsh -File x.ps1`,
  `"$CLAUDE_PROJECT_DIR"/x.sh`, and `npm|pnpm|yarn|bun run <script>` via
  `package.json`. Findings point at the script's file and line and raise the
  severity of the execution point that runs it. Files are only read (capped at
  256 KiB), never executed. Library users can turn this off with
  `followScripts: false`.
- Baselines for gradual adoption: `--write-baseline <file>` records the current
  findings, and later scans report them as suppressed. `.whatruns-baseline.json` is
  loaded automatically (or pass `--baseline <file>`). It matches without line
  numbers, is ignored with `--no-config`, and `diff` reads it from the base ref.

### Fixed

- SARIF output no longer includes findings suppressed by `.whatruns.yml` or a
  baseline. GitHub code scanning ignores SARIF `suppressions` and opened an alert
  for each one. The run's `suppressedFindings` property counts them, and
  `renderSarif(report, { includeSuppressed: true })` restores the old output.

### Security

- Scans never read files outside the scanned directory. Paths that come from
  repository content and leave the root through `..`, an absolute path or a
  symlinked directory are ignored.

## [0.1.0] - 2026-12-20

First public release.

### Added

- A composite GitHub Action (`action.yml`).
  - It runs diff mode on pull requests and a full scan otherwise.
  - It writes SARIF for code scanning and a Markdown job summary, and gates on
    `fail-on`.
  - Inputs reach the shell only through environment variables.
- The repository scans itself with the action (`.github/workflows/whatruns.yml`).
- `whatruns diff <base> [path] [--head <ref>]` reports only new execution points
  and new findings compared to a git ref.
  - It reads git objects directly, with no checkout, using hardened git flags.
  - It ignores line moves.
  - It loads the config from the base ref, so a PR cannot suppress its own
    findings.
- `GitRefSource` and `diff()` are exported in the library API.
- `--format sarif`: SARIF 2.1.0 for GitHub code scanning. It includes a rule
  catalog with `security-severity`, stable `partialFingerprints`, and suppressed
  findings marked with their justification.
- `--format markdown`: a compact findings table plus a collapsible list of all
  execution points, for PR comments and `$GITHUB_STEP_SUMMARY`.
- The execution map: every place a repository can make a tool run a command,
  grouped by trigger (`on-open`, `on-container`, `on-enter`, `on-session`,
  `on-agent-event`, `on-command`, `on-install`, `on-git`, `in-context`).
- Surfaces:
  - Claude Code
  - Cursor
  - VS Code
  - Gemini CLI
  - Codex
  - GitHub Copilot
  - Windsurf
  - Zed
  - AGENTS.md
  - Dev Containers
  - direnv / mise
  - package managers
  - git hooks and embedded repositories
- Command rules:
  - `pipe-to-shell`
  - `credential-access`
  - `obfuscated-command`
  - `destructive-command`
  - `persistence`
  - `network-access`
  - `unpinned-package`
  - `hardcoded-secret`
- Content rules: `invisible-unicode` (decodes Unicode tag characters) and
  `hidden-instructions`.
- Configuration rules:
  - `env-override`
  - `permission-bypass`
  - `permission-wildcard`
  - `auto-approve-mcp`
  - `privileged-container`
  - `executable-path-setting`
  - `nested-git-repo`
- `.whatruns.yml` configuration with ignores, severity overrides, `failOn` and a
  surface allow-list. The report always shows suppressed findings, and
  `--no-config` turns the repository config off.
- Text and JSON (`schemaVersion: 1`) output, `--fail-on` exit codes, and the
  `whatruns surfaces` / `whatruns rules` commands.

[Unreleased]: https://github.com/gopal-gautam/whatruns/compare/v0.1.0...HEAD
[0.1.0]: https://github.com/gopal-gautam/whatruns/releases/tag/v0.1.0
