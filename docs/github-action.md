# GitHub Action

The action builds whatruns, runs it, and then:

- prints the report to the log,
- writes a Markdown report to the job summary,
- writes a SARIF file you can upload to GitHub code scanning,
- fails the step when findings reach `fail-on`.

On `pull_request` events it runs in **diff mode** by default. It reports only what
the PR adds, using the config from the base branch.

## Quick start

```yaml
# .github/workflows/whatruns.yml
name: whatruns
on:
  pull_request:
  push:
    branches: [main]

permissions:
  contents: read

jobs:
  whatruns:
    runs-on: ubuntu-latest
    permissions:
      contents: read
      security-events: write # only needed for the SARIF upload
    steps:
      - uses: actions/checkout@v7
        with:
          persist-credentials: false
      - id: whatruns
        uses: gopal-gautam/whatruns@v0 # or pin a release commit SHA
      - if: always() && steps.whatruns.outputs.sarif-file != ''
        uses: github/codeql-action/upload-sarif@v4
        with:
          sarif_file: ${{ steps.whatruns.outputs.sarif-file }}
          category: whatruns
```

## Inputs

| Input     | Default                | Description                                                        |
| --------- | ---------------------- | ------------------------------------------------------------------ |
| `path`    | `.`                    | Directory to scan                                                  |
| `mode`    | `auto`                 | `scan`, `diff`, or `auto` (diff on `pull_request`, scan otherwise) |
| `base`    | `origin/<base branch>` | Base ref for diff mode; fetched automatically on PRs               |
| `fail-on` | `high`                 | `info`, `low`, `medium`, `high`, `critical` or `none`              |
| `sarif`   | `whatruns.sarif`       | Where to write SARIF; empty string to skip                         |
| `summary` | `true`                 | Write the Markdown report to the job summary                       |
| `args`    |                        | Extra CLI arguments, e.g. `--surface claude-code,vscode`           |

## Outputs

| Output       | Description                                           |
| ------------ | ----------------------------------------------------- |
| `sarif-file` | Path of the SARIF file, if one was written            |
| `exit-code`  | `0` ok, `1` findings at or above `fail-on`, `2` error |

## Notes

- **Never run it on `pull_request_target` with the PR head checked out.** whatruns
  itself never executes repository content. The workflow around it might.
- When the step fails because of findings, later steps are skipped unless they use
  `if: always()`. That is why the SARIF upload above has `if: always()`.
- Findings you ignore in `.whatruns.yml` or record in a baseline are left out of
  the SARIF file, because code scanning ignores SARIF `suppressions` and would
  open alerts for them. The SARIF run's `suppressedFindings` property counts them,
  and `--format json` lists them.
- SARIF upload from fork PRs needs `security-events: write`, which GitHub withholds
  from forks. The job summary and the step result still work.
- The action needs Node.js 22 or newer. If the runner has an older version, the
  action installs Node 24.
