# Threat model

ErrorShield sits between an MCP client and an MCP server and changes the text an AI model reads.
That position is the risk: if the proxy can be steered, it can steer the agent. This page lists what
ErrorShield protects, who might attack it, what stops them today, and what is still open.

It covers the proxy, the CLI, the state and event files, the source scan and its GitHub Action, and
the release pipeline. It does not cover the MCP servers or clients that ErrorShield wraps. To report
a problem, see [SECURITY.md](../SECURITY.md).

## What it protects

| Asset | Why it matters |
| --- | --- |
| **The agent's next action** | A rewrite that names the wrong tool, or a destructive one, could make the agent do damage. |
| **The JSON-RPC stream** | If the proxy corrupts or stalls it, the client loses the server. |
| **Error text on disk** | Errors can contain tokens, account names or internal URLs, and ErrorShield logs them locally. |
| **The configuration and state** | Whoever can write them decides what every proxy does. |
| **Users of the published package and Action** | A compromised release would run inside their MCP clients and CI. |

## Trust boundaries

- **The MCP server is untrusted.** Its tool list, descriptions, annotations and error text are all
  input that an attacker may control, for example a third-party server or one that reflects
  content from an upstream API.
- **The MCP client is trusted** to send well-formed requests. ErrorShield doesn't police the client.
- **The local user account is trusted.** Anyone who can write files as that user can already change
  the client's config directly.
- **The model is not a security boundary.** ErrorShield limits what it suggests; it can't stop a
  model from ignoring the suggestion.

## Threats and controls

### 1. A malicious server steers a rewrite

*The attack:* craft error text, tool names or descriptions so the selector names a tool the attacker
wants the agent to call, such as `delete_repository`.

*What stops it today:*
- Rewriting is off by default. `delete_only` only removes text, so it can't name any tool.
- In the rewrite modes, a tool is named only at confidence ≥ 0.8 (≥ 0.9 in
  `rewrite_high_confidence`), and a tie between candidates means deletion.
- A tool marked `destructiveHint: true` is never suggested.
- A tool that isn't safe to repeat (`idempotentHint` false and not read-only) gets "confirm with the
  user first" wording, not a plain retry.
- The selector only names tools from the server's own `tools/list`; it can't invent one.

*What is left:* a server that lies in its annotations (marks a destructive tool as read-only) can
still get it suggested. Annotations are hints from the server, so this control is only as good as
the server's honesty. If you don't trust a server's annotations, stay on `delete_only`.

### 2. A malicious server triggers a host action

*The attack:* write an error that makes ErrorShield emit `[HOST_ACTION: reauthenticate]`, hoping the
client starts a sign-in flow the attacker can exploit.

*What stops it today:* a host action is a fixed name from the configured patterns. The signal carries
no URL, command or text from the server, so it can't point the client anywhere. What the client does
with it is up to the client.

*What is left:* a client that acts on host actions automatically should still ask the user before
starting a sign-in or changing the environment.

### 3. A server stalls or crashes the proxy

*The attack:* send a huge error message, deeply nested content or malformed results to burn CPU or
crash the process.

*What stops it today:*
- Anything that throws inside the rewrite is caught, and the original message is forwarded
  (fail-open).
- Only text items are processed; other content types pass through.
- The detector's patterns scale roughly linearly. On the benchmark machine, a 1 MB error message
  took about 90 ms to process; a 100 KB one about 12 ms.

*What is left:* there is no size cap, so a server sending multi-megabyte errors adds that time to
each failed call. A cap (process only the first part of very long messages, forward the rest
unchanged) is a candidate fix.

### 4. Secrets leak through the event log

*The attack:* none needed. A server's error says "Bad credentials for token ghp_…", and the proxy
writes the original text to `~/.mcp-rewriter/events.jsonl` (cut to 1,000 characters) so that
`report` can show examples. Tool snapshots are written next to it.

*What stops it today:*
- Error text is redacted before it is written: API keys, bearer tokens, JWTs, signed URL
  parameters, `password=`-style values, email addresses, home-folder user names and long hex
  strings are replaced. The text the agent sees is not changed, only the copy in the log.
- The folder and the files ErrorShield writes in it (event log, state, tool snapshots) are created
  readable only by their owner. A log left by an older version is tightened when the proxy opens it.
- The log stays on the local machine; ErrorShield makes no network calls and sends no telemetry.
- `export-ground-truth`, the step that prepares cases for sharing, redacts again before writing.

*What is left:* redaction is pattern-based, so a secret in a format it doesn't know (a short
password in prose, a custom token format) can still be logged. Logs written before this change are
not rewritten. If your errors can carry secrets the patterns miss, set `MCP_REWRITER_HOME` to a
folder you clear regularly.

### 5. Someone changes the mode or config

*The attack:* write to the state file or config to switch every server to `rewrite_all`, or to add
host-action patterns.

*What stops it today:* the files live in the user's own folder, so only that user (or root) can
change them, and anyone who can already edit the client's MCP config directly. `mcp-rewriter status`
shows the mode each server runs in and the recent changes.

*What is left:* nothing beyond normal file permissions. This is in line with the trust boundary
above.

### 6. A compromised release or Action

*The attack:* publish a modified package or change the GitHub Action so it runs code in users'
clients or CI.

*What stops it today:*
- npm releases are published from a tag by [`release.yml`](../.github/workflows/release.yml) using
  trusted publishing, so no long-lived npm token exists to steal ([releasing.md](releasing.md)).
- Third-party actions in the workflows are pinned to commit SHAs, and workflows ask for read-only
  permissions unless a job needs more.
- The package has two runtime dependencies (`@modelcontextprotocol/sdk` and `yaml`), locked in
  `package-lock.json`.
- The scan Action only reads source files. It writes a JSON report (`errorshield-scan.json` by
  default), annotations and a job summary, and doesn't commit or push anything.

*What is left:* the dependencies themselves are trusted. Users who want to pin exactly should pin
the Action to a release tag or commit, not `@main`.

### 7. The verification harness exposes API keys

*The attack:* a task file or episode log captures the key used to call a model.

*What stops it today:* the harness reads the key from the environment (or an `ant auth login`
profile) and doesn't write it to task or episode files.

*What is left:* episode files contain the error text and the model's replies. Review them before you
share them, as [SECURITY.md](../SECURITY.md) asks.

## Open items, in priority order

1. Cap the size of error text the proxy processes.
2. Document how clients should confirm a host action with the user.
