# Contributing to MCP-ErrorShield

Thanks for helping. Bug reports, error messages from real MCP servers, labeled ground-truth cases and
code are all welcome.

## Ground rules

- **Deletion stays the default.** Rewriting becomes a default only if it beats deletion by at least
  10 percentage points in the three-way harness, with no false-rewrite harm. A change that makes
  rewriting more aggressive needs harness numbers, not just examples.
- **The selector never guesses.** When no tool is a confident, unambiguous match (≥ 0.8), ErrorShield
  deletes. Keep it deterministic: no embeddings and no LLM calls in the proxy path.
- **Synthetic data says so.** Mark synthetic tasks and cases as synthetic, and don't copy or attribute
  error text to a real server unless it came from that server.

## Set up

You need Node 20.19+ or 22.12+ (the test tools require it; ErrorShield itself runs on any Node 20) and
Python 3.10+.

```bash
npm ci
npm run build
python3 -m venv .venv && source .venv/bin/activate
pip install -e 'verifier[claude]' pytest   # [claude] only if you will run the live Claude agent
```

## Run the checks

These are what CI runs on every push and pull request:

```bash
npm test                                   # TypeScript tests (builds first)
npm run test:verifier                      # Python harness tests, no network
cd verifier && python -m errorshield_verify run tasks/sample_tasks.json --fail-on-harm
```

`npm run typecheck` checks types without writing `dist/`.

If `npm test` fails with "Cannot find native binding", your Node is older than 20.19: npm warns
`EBADENGINE` during install and skips the test bundler's native build. Upgrade Node and run `npm ci`
again.

### Live harness runs (optional, costs money)

`node dist/cli.js verify verifier/tasks/sample_tasks.json --agent claude` calls the Anthropic API.
Sign in with `ant auth login` or set `ANTHROPIC_API_KEY` in your own shell; never commit a key or
paste one into an issue. Episode files (`runs*.jsonl`) are git-ignored. If you change a scoring rule
after a run, re-score the saved episodes with `rescore` and report both numbers.

## Sending a change

1. Open an issue first for anything larger than a small fix, so we can agree on the approach.
2. Branch from `main`, keep the change focused, and add or update tests.
3. Make sure the checks above pass.
4. Open a pull request that says what changed, why, and how you tested it. For changes to detection,
   selection or scoring, include the harness report before and after.

## Reporting bugs

Open an issue with the ErrorShield version, the MCP server, the original error text (with any
secrets removed), what ErrorShield produced and what you expected. For security problems, follow
[SECURITY.md](SECURITY.md) instead of opening a public issue.

## License

By contributing, you agree that your contributions are licensed under the Apache License 2.0, the
same license as the project (see [LICENSE](LICENSE)).
