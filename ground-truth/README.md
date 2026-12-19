# Tool-selection ground truth (AC-010)

The precision claim (≥ 90%) is only credible with a labeled set of **50–100 cases across 5–10
real MCP servers**, labeled under [`docs/labeling-rubric.md`](../docs/labeling-rubric.md) with
**Cohen's kappa ≥ 0.8** between two independent annotators.

**Status: candidates collected, not yet labeled.** There is no precision result yet.

| File | What it is |
|---|---|
| `template.jsonl` | Case format: verbatim error text, failing tool, tools/list snapshot, label, source |
| `real.candidates.jsonl` | 31 **unlabeled** cases from 5 public MCP servers (below). `label` is `null` until two annotators have labeled them |
| `labeling/annotator-{a,b}.jsonl` | Blank labeling sheets, one per annotator, one line per candidate |
| `tools/*.json` | tools/list snapshots, one per server |
| `seed.synthetic.jsonl` | 12 **synthetic** cases on invented servers, labeled by one annotator. They exercise the evaluator and show the format. **Do not cite their precision.** |

## Real-server candidates

Read from each server's source at the commit below. Nothing was installed or run.

The excerpts stay under each project's own license, not this repository's: see [`THIRD_PARTY.md`](THIRD_PARTY.md).

| Server | Commit | License | Cases | Tools |
|---|---|---|---|---|
| [github/github-mcp-server](https://github.com/github/github-mcp-server) | `f93e28a` | MIT | 9 | 139 |
| [modelcontextprotocol/servers](https://github.com/modelcontextprotocol/servers) (fetch) | `27190e1` | MIT / Apache-2.0 | 1 | 1 |
| [cloudflare/mcp-server-cloudflare](https://github.com/cloudflare/mcp-server-cloudflare) (sandbox, docs) | `a21972e` | Apache-2.0 | 2 | 9 |
| [supabase-community/supabase-mcp](https://github.com/supabase-community/supabase-mcp) | `33e00c9` | Apache-2.0 | 6 | 45 |
| [getsentry/sentry-mcp](https://github.com/getsentry/sentry-mcp) | `67f414c` | FSL-1.1-Apache-2.0 | 13 | 86 |

How the cases were chosen:

- `found_by: "scan"` came from `mcp-rewriter scan`; `"manual"` came from reading the server's
  error handling, to add plain errors (a missing parameter, read-only mode, an HTTP 404) that the scan does not flag.
  Without them the set would only hold messages the detector already fires on.
- Only errors a tool call returns to the agent. Startup errors, CLI and build scripts, web-app routes and tests are left out.
- `error_text` is the message as the agent receives it, including the server's wrapper text. Run-time values
  (URLs, wait times, counts) are filled in by example; each case's `fill` field says which.
- Each `source` links to the exact line at the pinned commit.

Before you evaluate:

- **The tool snapshots are drafts.** They were read from source, so they have names, descriptions and
  annotations but no `inputSchema`, and two Supabase descriptions are built at run time. Replace each
  with a real `tools/list` capture before you cite results.
- **Too few cases, and unevenly spread.** 31 cases, 13 of them from Sentry. Add more from other servers and from
  observe-mode logs to reach 50–100.
- **Nothing is `replay_validated` yet.**

## Workflow

1. **Collect real errors with observe mode.** Run your servers behind
   `mcp-rewriter proxy --policy observe -- <server…>` for a week or so of normal use. Nothing the model
   sees changes. The proxy logs each tool error that contains a human-oriented step, and keeps each
   server's `tools/list` so every error can be scored against the tools offered at the time. For
   servers you don't run, `mcp-rewriter scan <server-src>` finds candidates in the source; capture
   their `tools/list` into `tools/<server>.json` by hand.
2. **Export.** `mcp-rewriter export-ground-truth` writes:
   - `observed.unlabeled.jsonl`: one case per distinct error (same server, tool and text with numbers
     and ids ignored), with how often it happened and a `tools_file`,
   - `tools/<server>-<hash>.json`: the tool lists those cases point at,
   - `observed.labels-template.jsonl`: `{"id", "label": null}` per case.

   Re-running it later appends only new errors and keeps ids stable. ErrorShield's own choice is
   deliberately **not** in the file, so annotators can't anchor on it. Likely secrets, emails and home
   paths are redacted (`--no-redact` turns that off), but redaction is a safety net: **read every case
   before committing or sharing it.** Cases flagged `truncated` were cut at 1,000 characters in the
   log; cases without `tools_file` were logged before the proxy kept tool lists and can't be scored
   fairly until you add one.
3. **Label, alone.** Copy the template to `annotator-a.jsonl` and `annotator-b.jsonl`. Each annotator
   replaces `null` with the acceptable tools or `"NO_TOOL"` under
   [`docs/labeling-rubric.md`](../docs/labeling-rubric.md), without seeing the other's file.
4. **Agreement.** `python -m errorshield_verify kappa annotator-a.jsonl annotator-b.jsonl` (from
   `verifier/`). Cases still `null` in either file are skipped and counted, never read as agreement.
   Below 0.8 → discuss disagreements, update the rubric, relabel. Remaining disagreements go to a third
   annotator.
5. **Evaluate.** Write the agreed labels to `adjudicated.jsonl` (same `{"id", "label"}` lines) and run
   `mcp-rewriter eval-selector ground-truth/observed.unlabeled.jsonl --labels ground-truth/adjudicated.jsonl`.
   The cases file stays exactly as exported. This reports precision, coverage, NO_TOOL accuracy, false
   rewrites and schema-match noise (helped vs hurt flips).

Aim for 50–100 cases across 5–10 servers before citing any precision number. Errors from your own
setup are a start, not a sample of MCP servers in general: say which servers they came from.
