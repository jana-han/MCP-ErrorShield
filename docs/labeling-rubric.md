# Tool-selection labeling rubric (PRD §6.3, AC-010)

This rubric defines the "correct" answer for each ground-truth case. `mcp-rewriter eval-selector`
measures the ≥ 90% precision target against cases labeled under it.

## 1. What a case is

One error text a real MCP server returned (or would return, per its source), plus:
- the **failing tool**: the call that produced the error,
- a **tools/list snapshot** of the same server at the same version,
- a **source**: repository + file:line, or a captured observe-mode trace.

Invented servers and paraphrased errors are not allowed in the AC-010 set.

## 2. The correct tool

A tool is **correct** if calling it (with arguments the agent can supply) would resolve the error,
so that the original goal can continue, in **≥ 80% of cases**. Validate this by replay where
feasible (`replay_validated: true`). Otherwise judge from the tool's documentation and code.

- **Retry errors** (rate limit, 429, timeout): the correct tool is the failing tool itself. The
  recovery is to repeat that call. Label it even when the tool is not idempotent. Whether to soften
  the language is a separate safety question (AC-005), not a labeling one.
- **Credential and session errors**: the tool that refreshes, sets or re-establishes the
  credential. A tool that only reads auth status is not correct.
- **Setup errors**: the tool that performs the setup, not one that describes it.
- **Destructive tools are never correct**, even when they would technically resolve the error
  (e.g. "reset all keys").

## 3. Ties: several acceptable tools

When more than one tool meets §2, list them all: `"label": ["refresh_session", "login"]`. The
selector is correct if it picks any of them. Don't rank within the list.

## 4. No correct tool: `NO_TOOL`

Label `"NO_TOOL"` when no tool on this server meets §2. Typical cases:
- the host must act: an OAuth or consent flow in a browser, restarting the server, setting an
  environment variable, installing a dependency, network or firewall issues, an admin granting
  permissions;
- the only candidate tools are destructive, or need inputs the agent cannot obtain;
- the error is not recoverable at all.

The selector is correct on a `NO_TOOL` case if it emits no tool reference, whether by deleting or
by emitting `[HOST_ACTION: …]`. Emitting any tool is a false rewrite.

## 5. Process and agreement

1. Two annotators label every case **independently** (`annotator-a.jsonl`, `annotator-b.jsonl`),
   using only the error text, the failing tool, the tools/list snapshot and the server's docs.
   They must not look at ErrorShield's output.
2. Compute agreement: `python -m errorshield_verify kappa annotator-a.jsonl annotator-b.jsonl`.
   Each label (`NO_TOOL` or the set of acceptable tools) is one categorical value. Tie sets are
   compared order-insensitively.
3. **Target: Cohen's kappa ≥ 0.8.** Below target, discuss the disagreements. If they show a
   systematic ambiguity, amend this rubric (with a changelog entry below) and relabel the affected
   cases.
4. A third annotator adjudicates any disagreement that remains. The adjudicated label goes into
   the evaluation file.
5. Start with 30–40 cases across ≥ 5 servers, then grow to 50–100 across 5–10 servers.

## 6. Recording

```json
{"id": "github-014", "server": "github", "error_text": "…verbatim…", "failing_tool": "search_code",
 "tools_file": "tools/github.json", "label": ["…"], "source": "…", "replay_validated": false}
```

## Changelog

- v1 (initial): §2–§5 as above.
