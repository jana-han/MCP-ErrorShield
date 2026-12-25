# Examples

| Example | What it shows |
|---|---|
| `mcp-rewriter demo` | Not a file: the fastest look. A sample server's errors go through the real proxy in each mode. |
| [`clients/`](clients) | ErrorShield in front of the demo server and a real one, for Claude Desktop, Cursor, VS Code and Claude Code. |
| [`tasks/starter-tasks.json`](tasks/starter-tasks.json) | Harness tasks to copy for your own server: `mcp-rewriter verify examples/tasks/starter-tasks.json`. |
| [`transform.mjs`](transform.mjs) | ErrorShield as a library: transform error text without the proxy. |
| [`github-workflow.yml`](github-workflow.yml) | The source scan as a check in your MCP server's repository. |

## Client configs

Each file has two servers:

- **`demo`** runs `mcp-rewriter demo-server` in `rewrite_all` mode. It needs no account. Ask the
  agent to search for repositories with the query `expired`, `ratelimit`, `oauth`, `webpage` or
  `notfound` and watch what it does with each error.
- **`github`** wraps the GitHub MCP server in `observe` mode: nothing changes until you read
  `mcp-rewriter report` and turn it on.

| Client | Where the config goes |
|---|---|
| Claude Desktop | `claude_desktop_config.json` (Settings → Developer → Edit Config): [`clients/claude-desktop.json`](clients/claude-desktop.json) |
| Cursor | `.cursor/mcp.json` in a project, or `~/.cursor/mcp.json`: [`clients/cursor.json`](clients/cursor.json) |
| VS Code | `.vscode/mcp.json`: [`clients/vscode.json`](clients/vscode.json). It prompts for the token instead of storing it. |
| Claude Code | Run the commands in [`clients/claude-code.sh`](clients/claude-code.sh). |

If the client can't find `mcp-rewriter`, use the full path that `which mcp-rewriter` prints, in both
places it appears.

Inside this repository, run the examples after `npm ci`, which builds the package:

```bash
node dist/cli.js demo
node examples/transform.mjs
node dist/cli.js verify examples/tasks/starter-tasks.json
```
