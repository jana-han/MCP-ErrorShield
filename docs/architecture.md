# Architecture

ErrorShield is a stdio proxy with one job: when an MCP tool call fails, make the error text
something an agent can act on. Everything else passes through untouched.

```mermaid
flowchart LR
  host["MCP client<br/>(Claude, Cursor, ...)"] <-->|stdio JSON-RPC| core
  subgraph proxy ["mcp-rewriter proxy"]
    core["ShieldCore<br/>tracks requests by id"]
    core -->|"tools/call result<br/>with isError: true"| transform
    transform["transform()<br/>detect → select → decide"] --> core
    state[("state.json<br/>mode per server")] -.->|re-read when it changes| core
    core -.->|fire and forget| log[("events.jsonl")]
  end
  core <-->|stdio JSON-RPC| server["MCP server<br/>(unchanged)"]
```

## The request path

1. **Track.** `ShieldCore.fromClient` remembers each `tools/call` and `tools/list` request by its
   JSON-RPC id. Every message is forwarded unchanged.
2. **Learn the tools.** When a `tools/list` result comes back, the proxy keeps the tool list,
   following pagination, so it can suggest a recovery tool later.
3. **Pick out failures.** `ShieldCore.fromServer` looks only at `tools/call` results with
   `isError: true`. Successful results, notifications, server-to-client requests and JSON-RPC
   protocol errors are forwarded as they are.
4. **Transform.** Each text item in the failed result goes through `transform`
   ([`src/rewriter.ts`](../src/rewriter.ts)), a pure function of the error text, the failing tool,
   the tool list, the mode and the config:
   - **Detect** ([`src/detector.ts`](../src/detector.ts)): split the text into clauses and flag the
     ones that are instructions only a person can follow: terminal commands, config edits, web
     pages and bare "wait" messages. Plain diagnostics stay.
   - **Select** ([`src/selector.ts`](../src/selector.ts)): score the server's own tools by name,
     description, the kind of error, input schema and annotations. Same input, same output.
   - **Decide**: a confident, non-destructive match becomes "call this tool"; a step no tool can do
     becomes `[HOST_ACTION: …]` ([`src/hostActions.ts`](../src/hostActions.ts)); anything else is
     deleted. The mode decides which of these is applied.
5. **Record.** A detection event goes to the event log, with the original, deleted and rewritten
   text (likely secrets redacted, cut to 1,000 characters), the scores and the time `transform`
   took. The log and the other files in `~/.mcp-rewriter` are readable only by their owner. `report` and `export-ground-truth` read it later.
6. **Forward.** The changed result goes to the client, with `_meta["errorshield/recovery"]` saying
   what was done, unless `emit_meta` is off.

## Design decisions

| Decision | Why |
| --- | --- |
| **Delete by default, rewrite only when asked.** | A wrong tool suggestion is worse than none. Rewriting has to beat deletion by 10 points on measured recovery before it becomes a default. |
| **Deterministic rules, no model call.** | The proxy is on the path of every call. It must be fast, free, offline and give the same answer twice, so its behaviour can be tested and reviewed. |
| **Fail open.** | If anything inside ErrorShield throws, the original message is forwarded. A bug may leave a bad error in place; it never breaks the session. |
| **Never touch protocol errors or successful results.** | Only tool errors carry prose for the model. Changing anything else risks breaking clients. |
| **Modes live in a state file, read when it changes.** | `mcp-rewriter mode` changes behaviour in running proxies without a restart, and one command rolls every server back. The file is replaced atomically so a proxy never reads half of it. |
| **The event log is written without waiting.** | Logging must never add latency to a tool call. |
| **`transform` is separate from the transports.** | The same function runs in the proxy, the `scan` suggestions, the library export and the harness, and it can be tested without spawning processes. |
| **stdio only, for now.** | It covers local servers in every major client. Streamable HTTP is on the [roadmap](../ROADMAP.md). |

## Other parts

| Part | What it does |
| --- | --- |
| [`src/scan.ts`](../src/scan.ts) | Finds agent-hostile error strings in a server's source code. Also runs as a GitHub Action. |
| [`src/report.ts`](../src/report.ts) | Summarises the event log per server: detections, confidence badge, recommended mode, latency. |
| [`src/exportGroundTruth.ts`](../src/exportGroundTruth.ts) | Turns logged errors into cases to label, with secrets redacted. |
| [`src/evalSelector.ts`](../src/evalSelector.ts) | Measures tool-selection precision against labeled cases. |
| [`verifier/`](../verifier) | Python harness that runs agents on tasks with the original, deleted and rewritten error text, and reports recovery for each. |

## Where the numbers are

- What the proxy costs per call: [benchmarks.md](benchmarks.md).
- What could go wrong, and what stops it: [threat-model.md](threat-model.md).
- How tool selection and host actions are scored: [spec-interpretations.md](spec-interpretations.md).
- How recovery is measured: [verification.md](verification.md).
