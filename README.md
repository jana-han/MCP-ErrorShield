# MCP-ErrorShield

[![CI](https://github.com/jana-han/MCP-ErrorShield/actions/workflows/ci.yml/badge.svg)](https://github.com/jana-han/MCP-ErrorShield/actions/workflows/ci.yml)
[![License: Apache-2.0](https://img.shields.io/badge/license-Apache--2.0-blue.svg)](LICENSE)

![Demo: two MCP tool errors before and after ErrorShield](docs/demo.gif)

*Shown in `rewrite_all` mode, which is opt-in. The default mode only removes the human-only step.*

**Make MCP tool errors something an agent can act on.**

Many MCP servers return errors written for a human: "run `gh auth login`", "edit your config file",
"open this page", "wait before retrying". An agent can't do any of that. It can only call tools, so
it stalls, retries blindly or gives up.

ErrorShield is a small stdio proxy that sits between your MCP client and a server. When a tool call
fails, it either **removes** the human-only instruction (the default) or **rewrites** it into a next
step the agent can actually take (opt-in).

```
Bad credentials. Run `gh auth login` to re-authenticate.        ← original
Bad credentials.                                                 ← delete_only (default)

Token expired, please run `gh auth refresh` and try again.       ← original
Token expired. To recover, call the `refresh_token` tool, then retry `search_repositories`.   ← rewrite

API rate limit exceeded. Please try again in 60 seconds.          ← original
API rate limit exceeded. Retry by calling `search_repositories` again with the same arguments.
The server suggested waiting 60 seconds.                          ← rewrite (read-only tool)

Please re-authenticate via OAuth in your browser.                 ← original
The call to `search_repositories` failed. [HOST_ACTION: reauthenticate]                        ← rewrite
```

- Works with any MCP server that speaks stdio. No changes to the server or the client.
- Deterministic rules: no LLM calls, no network, no telemetry. Everything stays on your machine.
- Fail-open: if anything goes wrong inside ErrorShield, the original message passes through.
- Start in `observe` mode, read the report, then turn it on per server. One command rolls back.

## Quick start

You need **Node 20+**.

### 1. Install

```bash
npm install -g github:jana-han/MCP-ErrorShield
```

This builds the package and puts the `mcp-rewriter` command on your PATH. Check it with
`mcp-rewriter --help`.

### 2. Put it in front of a server

Wrap the server's normal command with `mcp-rewriter proxy … --`. Start in `observe` mode: nothing
changes yet, ErrorShield only records what it *would* do.

**Claude Desktop** (`claude_desktop_config.json`), **Cursor** (`.cursor/mcp.json`) and most other
clients use the same shape:

```json
{
  "mcpServers": {
    "github": {
      "command": "mcp-rewriter",
      "args": ["proxy", "--server-name", "github", "--policy", "observe",
               "--", "npx", "-y", "@modelcontextprotocol/server-github"]
    }
  }
}
```

Everything after `--` is the command you already had. Restart the client and use it as normal.

If the client can't find `mcp-rewriter` (desktop apps often don't see your shell's PATH), use the
full path from `which mcp-rewriter` as the `"command"`.

### 3. Read the report, then turn it on

```bash
mcp-rewriter report                          # what it saw per server, with a badge and a recommendation
mcp-rewriter mode delete_only --server github
mcp-rewriter status                          # the mode each server is in now
```

Changes are picked up live; no restart needed. To undo everything at once:

```bash
mcp-rewriter mode delete_only                # back to the safe default on every server
```

### Check a server's source before you run it

```bash
mcp-rewriter scan path/to/your-mcp-server    # ranks agent-hostile error messages, with suggested fixes
```

If you maintain an MCP server, this is the fastest way to find error text worth fixing at the source.

### Run the scan in CI (GitHub Action)

```yaml
- uses: actions/checkout@v4
- uses: jana-han/MCP-ErrorShield@v0.1.0   # or a newer release tag
  with:
    path: src                    # your server's source
    fail-on-findings: "false"    # "true" to make it a required check
```

Each finding shows up as a warning on the exact line in the pull request, with a suggested fix in the
job summary. Full options: [docs/github-action.md](docs/github-action.md).

## Modes

| Mode | What reaches the model |
|---|---|
| `observe` | The original text, unchanged. ErrorShield only logs what it would have done. |
| `delete_only` *(default)* | Human-only steps removed. The diagnosis is kept, and the message is never empty. |
| `rewrite_high_confidence` | A named recovery tool only when ErrorShield is very sure (confidence ≥ 0.9). Otherwise a host action or deletion. |
| `rewrite_all` | A named recovery tool when confidence ≥ 0.8. Otherwise a host action or deletion. |

You can set a mode globally, per server, or per kind of error (`--category`), for example rewriting
only "wait and retry" messages. The most specific setting wins, and a category setting can only make
things more conservative. See [`config/errorshield.example.yaml`](config/errorshield.example.yaml)
for every option (`mcp-rewriter init-config` writes a copy).

## How it works

1. **Detect.** ErrorShield looks only at failed tool calls (`isError: true`) and flags four kinds of
   human-only instructions: terminal commands, config changes, web pages and bare "wait" messages.
   A clause is flagged only when it is an instruction ("Run…", "Please visit…", "To fix this…").
   Plain diagnostics such as `GITHUB_TOKEN is not set` are left alone.
2. **Pick a recovery tool** (rewrite modes only). It scores the server's own tools by name,
   description, the kind of error, input schema and annotations. Same input, same output, every time.
3. **Decide.** A confident, non-destructive tool match becomes "call this tool". Something no tool
   can fix, like an OAuth sign-in, becomes a structured `[HOST_ACTION: …]` for the client. Anything
   else is deleted. **It never guesses:** below the confidence threshold, it deletes.
4. **Stay safe.** Read-only and idempotent tools get a plain retry instruction. Tools that aren't
   safe to repeat get "confirm with the user first" wording. Destructive tools are never suggested.
   Successful results and protocol-level errors are never touched.

Details: [tool selection and host actions](docs/spec-interpretations.md).

### Use it as a library

The detector, tool selector and rewriter are exported, so you can transform error text in your own
client or gateway without running the proxy:

```js
import { defaultConfig, transform } from "mcp-errorshield";

const r = transform({ errorText, failingTool, tools, mode: "delete_only" }, defaultConfig());
r.output; // the text to show the model
```

`tools` is the server's `tools/list` result. A runnable version is in
[`examples/transform.mjs`](examples/transform.mjs).

## Commands

| Command | What it does |
|---|---|
| `proxy -- <cmd…>` | Run a server behind ErrorShield (`--server-name`, `--policy observe`, `--mode`, `--config`). |
| `report` | Per-server report: what was detected, confidence, a 🟢/🟡/🔴 badge, the recommended mode, and latency. |
| `mode <mode\|clear>` | Set or clear a mode (`--server`, `--category`). |
| `status` | The mode each server is running in, and recent changes. |
| `scan <path>` | Find agent-hostile error strings in a server's source code (`--tools tools.json` adds tool suggestions). |
| `init-config` | Write an `errorshield.yaml` you can edit. |
| `verify <tasks.json>` | Measure recovery with the original, deleted and rewritten error text ([how](docs/verification.md)). |
| `export-ground-truth` | Turn the errors observe mode saw into unlabeled cases for two people to label (`--out`, `--server`, `--since`). Likely secrets are redacted; read the file before you share it. |
| `eval-selector <gt.jsonl>` | Check tool-selection precision against labeled examples (`--labels adjudicated.jsonl` takes labels from a separate file). |

State lives in `~/.mcp-rewriter` (or `$MCP_REWRITER_HOME`). The event log keeps error text, cut to
1,000 characters, so the report can show examples, and `tools/` keeps each server's tool list so a
logged error can be checked against the tools it was scored with. Delete the folder to reset.

**Badges:** 🟢 every suggested tool scored ≥ 0.9; 🟡 some scored 0.8–0.9; 🔴 some scored below 0.8 or
tied. Errors that resolve to deletion can't suggest a wrong tool, so they don't lower the badge.

## Does rewriting actually help?

That's the open question this project is built to answer honestly, which is why **deletion is the
default**. Rewriting only becomes a recommended default if it beats deletion by at least 10
percentage points on recovery, with no case where a rewrite does worse than the original error.

`verify` runs that comparison: the same tasks, with the original, deleted and rewritten error text.
So far it has only run on 9 synthetic tasks, where a current Claude model recovers in every variant,
so there's no evidence yet either way. A harder set built from real servers' error text and tool
lists (`verifier/tasks/hard_tasks.json`) is ready to run. Results on real servers are the next step,
and contributions of real error messages are very welcome. See [docs/verification.md](docs/verification.md).

## Known limitations

- **Some clients drop the error before the model sees it.** If a client ends the turn as soon as a
  tool fails, no rewrite can help. ErrorShield detects this and warns in the report; it doesn't work
  around it.
- **`scan` only sees string literals.** Servers that pass through messages from an upstream API at
  runtime need `observe` mode instead.
- **Tool selection is rule-based.** It only suggests tools it recognises with high confidence, so it
  will sometimes delete where a well-named tool existed. That's deliberate.

## Develop

The test tools need Node 20.19+ or 22.12+.

```bash
git clone https://github.com/jana-han/MCP-ErrorShield.git && cd MCP-ErrorShield
npm ci                  # also builds
npm run check           # types, lint and format (Biome)
npm test                # TypeScript tests
npm run test:verifier   # Python harness tests, no network
```

More, including the Python lint, in [CONTRIBUTING.md](CONTRIBUTING.md).

```
src/            proxy, detector, tool selector, rewriter, report, scan, CLI (TypeScript)
test/           unit and end-to-end tests, with a fixture MCP server
verifier/       Python harness behind `verify`, plus synthetic sample tasks
ground-truth/   format and tooling for labeled tool-selection examples
docs/           design notes, labeling rubric, verification guide, releasing
examples/       using ErrorShield as a library
config/         example configuration
```

## Contributing

Issues and pull requests are welcome, especially **real error messages from MCP servers** that
ErrorShield handles badly. Start with [CONTRIBUTING.md](CONTRIBUTING.md). What's planned is in
[ROADMAP.md](ROADMAP.md) and what changed in [CHANGELOG.md](CHANGELOG.md). To report a security
problem privately, see [SECURITY.md](SECURITY.md).

## License

[Apache-2.0](LICENSE). The proxy, both modes, the tool selector, host-action signals and rules are
open source and will stay that way. Text that ErrorShield generates or rewrites belongs to you.
