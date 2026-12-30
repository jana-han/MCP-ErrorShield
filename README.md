# MCP-ErrorShield

[![CI](https://github.com/jana-han/MCP-ErrorShield/actions/workflows/ci.yml/badge.svg)](https://github.com/jana-han/MCP-ErrorShield/actions/workflows/ci.yml)
[![npm](https://img.shields.io/npm/v/mcp-errorshield.svg)](https://www.npmjs.com/package/mcp-errorshield)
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

**Contents:** [Try it](#try-it-in-a-minute) · [Use it with your servers](#use-it-with-your-servers) ·
[Modes](#modes) · [How it works](#how-it-works) · [More ways to use it](#more-ways-to-use-it) ·
[Commands](#commands) · [Troubleshooting](#troubleshooting) ·
[Does rewriting help?](#does-rewriting-actually-help) · [Develop](#develop)

## Try it in a minute

You need **Node 20+**.

```bash
npm install -g mcp-errorshield   # adds the `mcp-rewriter` command
mcp-rewriter demo
```

Or run it once without installing anything: `npx -y mcp-errorshield demo`.

`demo` starts a sample MCP server whose errors are written for a person, sends each one through the
real proxy in three modes, and prints what your client would receive. It needs no config and leaves
nothing behind:

```text
search_repositories(query: "expired")  — a terminal command
  observe      Token expired, please run `gh auth refresh` and try again.
  delete_only  Token expired.
  rewrite_all  Token expired. To recover, call the `refresh_token` tool, then retry `search_repositories`.

search_repositories(query: "oauth")  — a step only the person can do
  observe      Please re-authenticate via OAuth in your browser.
  delete_only  The call to `search_repositories` failed.
  rewrite_all  The call to `search_repositories` failed. [HOST_ACTION: reauthenticate]
```

To watch a real agent handle these errors, add the sample server to your client, wrapped by
ErrorShield. In Claude Code:

```bash
claude mcp add demo -- mcp-rewriter proxy --server-name demo --mode rewrite_all -- mcp-rewriter demo-server
```

Then ask the agent to search for repositories with the query `expired`, `ratelimit`, `oauth`,
`webpage` or `notfound`. Configs for Claude Desktop, Cursor and VS Code are in
[`examples/clients/`](examples/clients).

## Use it with your servers

### 1. Put it in front of a server

Wrap the server's normal command with `mcp-rewriter proxy … --`. Everything after `--` is the command
you already had. Start in `observe` mode: nothing changes yet, ErrorShield only records what it
*would* do.

**Claude Desktop** (`claude_desktop_config.json`) and **Cursor** (`.cursor/mcp.json`):

```json
{
  "mcpServers": {
    "github": {
      "command": "mcp-rewriter",
      "args": ["proxy", "--server-name", "github", "--policy", "observe",
               "--", "npx", "-y", "@modelcontextprotocol/server-github"],
      "env": { "GITHUB_PERSONAL_ACCESS_TOKEN": "<your token>" }
    }
  }
}
```

**Without a global install**, let `npx` fetch it. This also avoids the `PATH` problem in desktop apps:

```json
"command": "npx",
"args": ["-y", "mcp-errorshield", "proxy", "--server-name", "github", "--policy", "observe",
         "--", "npx", "-y", "@modelcontextprotocol/server-github"]
```

**Claude Code:**

```bash
claude mcp add github -e GITHUB_PERSONAL_ACCESS_TOKEN="$GITHUB_PERSONAL_ACCESS_TOKEN" \
  -- mcp-rewriter proxy --server-name github --policy observe -- npx -y @modelcontextprotocol/server-github
```

**VS Code** uses `servers` instead of `mcpServers` and can prompt for the token:
[`examples/clients/vscode.json`](examples/clients/vscode.json).

Restart the client and use it as normal.

### 2. Read the report

```bash
mcp-rewriter report     # per server: what it saw, confidence, a 🟢/🟡/🔴 badge and a recommended mode
```

### 3. Turn it on, and roll back with one command

```bash
mcp-rewriter mode delete_only --server github   # the safe default
mcp-rewriter status                             # the mode each server is in now
mcp-rewriter mode delete_only                   # undo everything: every server back to the default
```

Changes are picked up live, with no restart.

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

Details: [tool selection and host actions](docs/spec-interpretations.md), and how the pieces fit
together in [docs/architecture.md](docs/architecture.md).

**What it costs.** On a 4-core cloud VM, the proxy adds about 0.05 ms to a successful tool call and
about 0.3 ms to a failed one. Run `npm run bench` to measure it on your machine; the numbers and
method are in [docs/benchmarks.md](docs/benchmarks.md).

**What could go wrong.** A server you don't trust can try to steer a rewrite or stall the proxy, and
error text can contain secrets. [docs/threat-model.md](docs/threat-model.md) lists each risk, what
stops it today and what is still open.

## More ways to use it

### Check a server's source before you run it

```bash
mcp-rewriter scan path/to/your-mcp-server    # ranks agent-hostile error messages, with suggested fixes
```

If you maintain an MCP server, this is the fastest way to find error text worth fixing at the
source. That is the real fix; ErrorShield is meant to be a transitional layer.

### Run the scan in CI (GitHub Action)

```yaml
- uses: actions/checkout@v4
- uses: jana-han/MCP-ErrorShield@v0.1.0   # or a newer release tag
  with:
    path: src                    # your server's source
    fail-on-findings: "false"    # "true" to make it a required check
```

Each finding shows up as a warning on the exact line in the pull request, with a suggested fix in
the job summary. A complete workflow is in [`examples/github-workflow.yml`](examples/github-workflow.yml),
and every option in [docs/github-action.md](docs/github-action.md).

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

### Measure it on your own server's errors

`verify` runs the same tasks three times, with the original, deleted and rewritten error text, and
reports which one agents recover from. Copy
[`examples/tasks/starter-tasks.json`](examples/tasks/starter-tasks.json), put in your server's tools
and the errors it really returns, and run:

```bash
mcp-rewriter verify my-tasks.json                  # mock agent: checks the file loads and faults fire
mcp-rewriter verify my-tasks.json --agent claude   # a real agent (needs an Anthropic API key; costs money)
```

The task fields are explained in [docs/verification.md](docs/verification.md#write-tasks-for-your-own-server).

## Commands

| Command | What it does |
|---|---|
| `demo` | Send a sample server's errors through the proxy in each mode and print what the model would see. |
| `demo-server` | Run that sample server, to try ErrorShield in your own client. |
| `proxy -- <cmd…>` | Run a server behind ErrorShield (`--server-name`, `--policy observe`, `--mode`, `--config`). |
| `report` | Per-server report: what was detected, confidence, a 🟢/🟡/🔴 badge, the recommended mode, and latency. |
| `mode <mode\|clear>` | Set or clear a mode (`--server`, `--category`). |
| `status` | The mode each server is running in, and recent changes. |
| `scan <path>` | Find agent-hostile error strings in a server's source code (`--tools tools.json` adds tool suggestions). |
| `init-config` | Write an `errorshield.yaml` you can edit. |
| `verify <tasks.json>` | Measure recovery with the original, deleted and rewritten error text ([how](docs/verification.md)). |
| `export-ground-truth` | Turn the errors observe mode saw into unlabeled cases for two people to label (`--out`, `--server`, `--since`). Likely secrets are redacted; read the file before you share it. |
| `eval-selector <gt.jsonl>` | Check tool-selection precision against labeled examples (`--labels adjudicated.jsonl` takes labels from a separate file). |

State lives in `~/.mcp-rewriter` (or `$MCP_REWRITER_HOME`). The event log keeps error text, with likely
secrets such as API keys, tokens and email addresses redacted and cut to 1,000 characters, so the
report can show examples. `tools/` keeps each server's tool list so a logged error can be checked
against the tools it was scored with. The folder and its files are readable only by you. Redaction
is a safety net, not a guarantee. Delete the folder to reset.

**Badges:** 🟢 every suggested tool scored ≥ 0.9; 🟡 some scored 0.8–0.9; 🔴 some scored below 0.8 or
tied. Errors that resolve to deletion can't suggest a wrong tool, so they don't lower the badge.

## Configuration

Defaults work without a config file. To change thresholds, rollout or host-action patterns, run
`mcp-rewriter init-config` and edit the `errorshield.yaml` it writes. ErrorShield reads `--config`,
then `$MCP_REWRITER_CONFIG`, then `errorshield.yaml` in the current folder. Every option is described in
[`config/errorshield.example.yaml`](config/errorshield.example.yaml).

## Troubleshooting

**The client can't find `mcp-rewriter`.** Desktop apps often don't see your shell's `PATH`. Use
`npx -y mcp-errorshield …` as shown above, or the full path that `which mcp-rewriter` prints, as the
`command` and after `--` if you run the demo server.

**The report is empty.** ErrorShield only records failed tool calls (`isError: true`), under the
`--server-name` you gave it. Check that the client really started the server through
`mcp-rewriter proxy`: it logs `[errorshield] <name>: mode=…` to stderr on start, which most clients
show in their MCP logs.

**The agent never saw the error.** Some clients end the turn as soon as a tool fails. The report
warns when it looks like that; no rewrite can help there.

**I want to see exactly what it would do to one message.** `transform` reads one error as JSON and
prints the full result; `output` is the text the model would see:

```bash
echo '{"errorText": "Token expired, please run `gh auth refresh` and try again.", "tools": [], "mode": "delete_only"}' \
  | mcp-rewriter transform
```

Add the server's `tools/list` result as `tools` and use `"mode": "rewrite_all"` to see rewrites.

**Start over.** State lives in `~/.mcp-rewriter` (or `$MCP_REWRITER_HOME`). Delete the folder to
reset modes, logs and saved tool lists.

**Does it send anything anywhere?** No. It makes no network calls and has no telemetry. Only
`verify --agent claude` calls an API, and only when you run it.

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

You need Node 20.19+ or 22.12+ (`.nvmrc` says 22) and Python 3.10+.

```bash
git clone https://github.com/jana-han/MCP-ErrorShield.git && cd MCP-ErrorShield
npm ci                  # installs and builds
npm run demo            # see it work
npm run test:all        # everything CI checks: types, lint, format, TypeScript and Python tests
npm run bench           # latency of transform() and of tool calls through the proxy
```

`npm run test:all` needs `pytest` and `ruff` (`pip install pytest ruff`). `npm run format` fixes
formatting in both languages. More in [CONTRIBUTING.md](CONTRIBUTING.md).

```
src/            proxy, detector, tool selector, rewriter, report, scan, demo, CLI (TypeScript)
test/           unit and end-to-end tests, with a fixture MCP server
verifier/       Python harness behind `verify`, with sample and real-server tasks
ground-truth/   labeled tool-selection examples and their tooling
examples/       client configs, starter tasks, library use, CI workflow
docs/           architecture, threat model, benchmarks, design notes, labeling rubric,
                verification guide, releasing
config/         example configuration
```

## Contributing

Issues and pull requests are welcome, especially **real error messages from MCP servers** that
ErrorShield handles badly: there is an issue form for exactly that. Start with
[CONTRIBUTING.md](CONTRIBUTING.md). What's planned is in [ROADMAP.md](ROADMAP.md) and what changed in
[CHANGELOG.md](CHANGELOG.md). To report a security problem privately, see [SECURITY.md](SECURITY.md).

## License

[Apache-2.0](LICENSE). The proxy, both modes, the tool selector, host-action signals and rules are
open source and will stay that way. Text that ErrorShield generates or rewrites belongs to you.
