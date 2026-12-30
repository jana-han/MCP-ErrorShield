# Changelog

## Unreleased

- **Published to npm** as `mcp-errorshield`. Install with `npm install -g mcp-errorshield`, or
  run it without installing: `npx -y mcp-errorshield proxy …`. The README shows both.
- **`npm run bench`** measures what ErrorShield costs: `transform` on its own, and full tool-call
  round trips through the proxy in each mode against a direct connection. Results and method are in
  `docs/benchmarks.md`.
- `docs/architecture.md` explains the request path and the design decisions behind it.
- `docs/threat-model.md` lists what could go wrong, what stops it today and what is still open.
- **Secrets are redacted before error text reaches the event log.** API keys, bearer tokens, JWTs,
  signed URL parameters, email addresses and home-folder user names are replaced in the logged
  original, deleted and rewritten text. What the agent sees is unchanged. Logs written by earlier
  versions are not rewritten.
- **ErrorShield's files are readable only by their owner.** `~/.mcp-rewriter` is created with mode
  700, and the event log, state file and tool snapshots with mode 600. An existing event log is
  tightened when a proxy opens it.
- `redact` is exported from the package, and running it twice no longer changes the text again.
- **`mcp-rewriter demo`** shows ErrorShield working in a few seconds: a sample server's errors go
  through the real proxy in each mode, with no config. **`mcp-rewriter demo-server`** runs that
  sample server, so you can try ErrorShield with a real agent in your own client.
- `examples/` now has configs for Claude Desktop, Cursor, VS Code and Claude Code, starter harness
  tasks to copy for your own server, and a CI workflow for the source scan. It ships in the package.
- The README is reorganised around trying it, setting it up per client, and troubleshooting.
  `docs/verification.md` explains every task field.
- For contributors: `npm run demo`, `npm run test:all`, `.nvmrc` and `.editorconfig`.
- **A retry that needs a human step first now gets a host action.** When the error asks for
  something only a person can do, such as signing in again with OAuth, and the only tool match is
  retrying the failing tool, the rewrite emits `[HOST_ACTION: …]` instead of "retry". A plain
  "wait and try again" still gets a retry.
- `verifier/tasks/hard_tasks.json`: 16 harness tasks built from real servers' error text and tool
  lists (GitHub, fetch, Cloudflare, Supabase, Sentry). They run from a clone of this repository,
  because they read `ground-truth/`.
- **Breaking for deep imports.** The package now has an `exports` field, so only `mcp-errorshield`
  itself can be imported. Imports of files under `dist/` stop working. Everything public is exported
  from the root.
- `examples/transform.mjs` shows how to call `transform` as a library, without the proxy.
- The GitHub Action pins `actions/setup-node` to a commit and no longer turns on npm caching in
  your repository.
- A demo GIF in the README.
- For contributors: Biome and Ruff lint and format checks (`npm run check`, `npm run check:verifier`),
  CI on Node 20, 22 and 24 and Python 3.10 to 3.14, a check that the packed tarball installs and runs,
  and a release workflow that publishes to npm from a tag.

## 0.1.0 (2026-12-25)

First release.

- A stdio proxy for MCP tool errors that tell an agent to do something it can't. It removes
  human-only instructions by default (`delete_only`), or rewrites them into a tool call
  (`rewrite_high_confidence`, `rewrite_all`, opt-in).
- A deterministic tool selector (confidence ≥ 0.8, ties delete) and `[HOST_ACTION: …]` signals for
  steps that need the client, such as signing in again.
- `observe` mode and a per-server report with confidence badges and a recommended mode.
- Modes per server and per kind of error, picked up live, and one command to roll every server back.
- A warning when the client seems to drop tool errors before the model sees them.
- `scan`, which finds agent-hostile error strings in a server's source, also as a GitHub Action.
- `verify`, a three-way harness (original, deleted and rewritten text) with mock, command and Claude
  agents. It reports false-rewrite harm as a release blocker.
- Ground-truth tooling: a labeling rubric, Cohen's kappa, `eval-selector` and `export-ground-truth`.

Not yet shown: that rewriting beats deleting. So far it has only been tested on synthetic tasks.
