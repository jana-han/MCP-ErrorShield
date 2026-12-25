# GitHub Action: scan an MCP server for agent-hostile errors

The action runs `mcp-rewriter scan` on your server's source in CI. It finds error messages that tell
the caller to do something an agent can't (run a command, edit a config file, open a web page, wait),
and for each one:

- adds a **warning on the exact line** in the pull request's "Files changed" view,
- lists it in the **job summary** with a suggested fix at the source,
- writes everything to a **JSON report** you can upload as an artifact.

By default it only reports. Set `fail-on-findings: "true"` to make it a required check.

## Add it to your server's repo

Create `.github/workflows/errorshield.yml`:

```yaml
name: MCP ErrorShield

on:
  pull_request:
  push:
    branches: [main]

jobs:
  scan:
    runs-on: ubuntu-latest
    steps:
      - uses: actions/checkout@v4

      - name: Scan for agent-hostile error messages
        id: errorshield
        uses: jana-han/MCP-ErrorShield@v0.1.0
        with:
          path: src                 # where your server's source lives
          fail-on-findings: "false" # "true" to fail the check when anything is found

      - name: Upload the report
        if: always()
        uses: actions/upload-artifact@v4
        with:
          name: errorshield-scan
          path: errorshield-scan.json
```

Your server doesn't need to be built or started: the scan reads source files (TypeScript, JavaScript,
Python, Go, Rust and more) and skips dependencies and test files.

## Inputs

| Input | Default | What it does |
|---|---|---|
| `path` | `.` | Folder or file to scan, relative to the repository root. |
| `tools` | | A `tools/list` JSON file. With it, suggestions can name one of your recovery tools instead of only deleting the instruction. |
| `config` | | An `errorshield.yaml` config file. |
| `fail-on-findings` | `"false"` | `"true"` fails the step when anything is found. |
| `report-path` | `errorshield-scan.json` | Where the JSON report is written. |
| `node-version` | `22` | Node.js version used to run the scanner. |

## Outputs

| Output | What it is |
|---|---|
| `findings` | How many agent-hostile messages were found. |
| `report-path` | Path to the JSON report. |

Example: only comment when something was found.

```yaml
      - if: steps.errorshield.outputs.findings != '0'
        run: echo "ErrorShield found ${{ steps.errorshield.outputs.findings }} message(s) to fix."
```

## What it can't see

The scan reads string literals in your source. Messages your server builds at runtime, or passes
through from an upstream API, won't show up. For those, run your server behind the ErrorShield
proxy in `observe` mode and read `mcp-rewriter report` (see the [README](../README.md)).

## Versions

Pin a release tag such as `@v0.1.0`, so a change here can't break your CI unexpectedly. The tags are
listed under [Releases](https://github.com/jana-han/MCP-ErrorShield/releases). `@main` runs the
latest code, and may change at any time.
