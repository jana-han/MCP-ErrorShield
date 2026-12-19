# Tool-selection ground truth (AC-010)

The precision claim (≥ 90%) is only credible with a labeled set of **50–100 cases across 5–10
real MCP servers**, labeled under [`docs/labeling-rubric.md`](../docs/labeling-rubric.md) with
**Cohen's kappa ≥ 0.8** between two independent annotators.

**Status: not yet labeled.** This directory has the tooling and format for it, and nothing else:

| File | What it is |
|---|---|
| `template.jsonl` | Case format: verbatim error text, failing tool, tools/list snapshot, label, source |
| `tools/*.json` | tools/list snapshots (one per server, captured with the proxy or the server's `tools/list`) |
| `seed.synthetic.jsonl` | 12 **synthetic** cases on invented servers, labeled by one annotator. They exercise the evaluator and show the format. **Do not cite their precision.** |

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
