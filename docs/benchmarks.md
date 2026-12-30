# Benchmarks

ErrorShield sits on the path of every tool call, so it has to be cheap. This page shows what it
costs, measured with [`scripts/bench.mjs`](../scripts/bench.mjs). Run it yourself with:

```bash
npm run bench                  # tables
node scripts/bench.mjs --json  # the same numbers as JSON
```

The numbers below come from one run on a 4-core Intel Xeon cloud VM, Node 22.23, Linux x64, with
400 measured calls per row after 50 warm-up calls. Treat them as an order of magnitude: your
machine, Node version and servers will differ. They measure overhead, not whether agents recover.
Recovery is measured separately by [`verify`](verification.md).

## End to end: a tool call through the proxy

A real MCP client calls the [fixture server](../test/fixtures/hostile-server.mjs) over stdio,
either directly or through `mcp-rewriter proxy`. The failed call returns
"Token expired, please run \`gh auth refresh\` and try again." The successful call is `echo`.

| Path | Call | p50 (ms) | p95 (ms) | p99 (ms) |
| --- | --- | ---: | ---: | ---: |
| Direct, no proxy | failed call | 0.103 | 0.139 | 0.239 |
| Direct, no proxy | successful call | 0.084 | 0.131 | 0.412 |
| Proxy, `observe` | failed call | 0.414 | 0.634 | 1.332 |
| Proxy, `observe` | successful call | 0.153 | 0.300 | 0.728 |
| Proxy, `delete_only` | failed call | 0.368 | 0.567 | 0.803 |
| Proxy, `delete_only` | successful call | 0.143 | 0.249 | 0.883 |
| Proxy, `rewrite_all` | failed call | 0.385 | 0.791 | 2.588 |
| Proxy, `rewrite_all` | successful call | 0.126 | 0.188 | 0.550 |

**What it means:** the proxy adds about 0.05 ms to a successful call (one more process hop) and
about 0.3 ms to a failed one (the hop plus detection, tool scoring and the event log). A real server
call usually takes tens to hundreds of milliseconds, so this is well under 1% of a typical call.

## The rewrite on its own

`transform` is the function the proxy runs on each failed call's error text. These rows time it
directly, across five error messages (expired token, rate limit, OAuth sign-in, missing environment
variable and a plain "not found") and tool lists of different sizes.

| Tools on the server | Mode | p50 (ms) | p95 (ms) | p99 (ms) |
| ---: | --- | ---: | ---: | ---: |
| 10 | `delete_only` | 0.012 | 0.185 | 0.262 |
| 10 | `rewrite_all` | 0.010 | 0.158 | 0.228 |
| 100 | `delete_only` | 0.013 | 1.507 | 1.716 |
| 100 | `rewrite_all` | 0.012 | 1.567 | 1.699 |
| 500 | `delete_only` | 0.023 | 7.770 | 8.078 |
| 500 | `rewrite_all` | 0.024 | 7.734 | 8.048 |

**Why p95 grows with the tool list:** most messages finish in microseconds. The expired-token
message is slower because it needs a recovery tool, so every tool on the server is scored. That
costs about 15 µs per tool, or about 1.5 ms for a server with 100 tools. It happens in
`delete_only` too, because the event log and `report` record what a rewrite would have done. The
project's budget is 50 ms per call, and [`test/latency.test.ts`](../test/latency.test.ts) fails the
build if `transform` goes over it with 100 tools.

## What is not measured yet

- Servers with very long error messages or thousands of tools.
- Memory use over long sessions.
- The cost of the first `tools/list`, when the tool snapshot is written to disk.
