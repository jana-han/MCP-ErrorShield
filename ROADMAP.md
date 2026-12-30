# Roadmap

The order is a plan, not a promise, and there are no dates. If you need something here, or something
that is missing, [open an issue](https://github.com/jana-han/MCP-ErrorShield/issues) that describes
your use case. Real use decides what moves up.

ErrorShield is meant to be a transitional layer. It succeeds when servers write errors an agent can
act on, and the proxy is no longer needed.

## Now: find out whether rewriting helps

- **Live-model results on real errors.** Run the three-way harness with real models on tasks built
  from real servers' error text, often enough to publish the numbers. Rewriting becomes a recommended
  default only if it beats deletion by at least 10 percentage points, with no false-rewrite harm.
- **Labeled real-server cases.** Two people label the collected cases on their own, reach a kappa of at
  least 0.8, and the selector's precision is measured on real data instead of synthetic examples.
- **Publish to npm**, so installing doesn't need a build from GitHub.
- **Keep secrets out of the event log.** Redact error text before it is written, and create
  ErrorShield's files readable only by their owner. See the [threat model](docs/threat-model.md).

## Next: wider and more accurate

- **More real error text.** Collect cases from more servers with observe mode and
  `export-ground-truth`, and turn the hard ones into harness tasks.
- **Sharper host-action matching.** The default patterns map any "download" to
  `install_dependency`, which is too broad.
- **Remote servers.** The proxy only wraps stdio servers today. Support for Streamable HTTP would
  cover hosted MCP servers.
- **Cap the size of error text** the proxy processes, so a server sending huge errors can't slow
  every failed call.
- **Fix at the source.** Make `scan` output easy to turn into pull requests on the servers that need
  them.

## Later: 1.0

- A stable config file, CLI, event log format and library API, with a written upgrade policy.

## Under consideration

- A standard way for clients to act on `[HOST_ACTION: …]`, worked out with client authors.
