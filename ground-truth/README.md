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

1. Pick 5–10 real servers. Capture `tools/list` into `tools/<server>.json`.
2. Collect error texts: `mcp-rewriter scan <server-src>` finds candidates at source. Observe-mode
   logs (`~/.mcp-rewriter/events.jsonl`) give real runtime ones. Start with 30–40 cases.
3. Two annotators label independently into `annotator-a.jsonl` / `annotator-b.jsonl`
   (`{"id": ..., "label": [...] | "NO_TOOL"}` per line).
4. Agreement: `python -m errorshield_verify kappa annotator-a.jsonl annotator-b.jsonl` (from `verifier/`).
   Below 0.8 → discuss disagreements, update the rubric, relabel. Remaining disagreements go to a third annotator.
5. Merge the adjudicated labels into `<name>.jsonl` and evaluate:
   `mcp-rewriter eval-selector ground-truth/<name>.jsonl`.
   This reports precision, coverage, NO_TOOL accuracy, false rewrites and schema-match noise (helped vs hurt flips).
