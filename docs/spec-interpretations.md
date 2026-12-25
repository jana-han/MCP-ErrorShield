# Spec interpretations

Where PRD v6 left room for interpretation, this is what the code does and why. Each item can be
revisited once ground-truth or harness data exists.

## AC-001 Detection

- **A directive is required for every category.** For example, "Command `npm install` failed" is a
  report, not a step. Bare URLs ("Documentation: https://…") are left untouched as ambiguous.
- A wait/retry step that names a server tool anywhere in its sentence is **not** "bare".
- Steps are removed per clause, not per sentence: "Token expired, please run `x`" → "Token expired."
  A leading conditional ("If this persists, visit …") goes with its step.
- If deletion would leave nothing, the output is "The call to `<tool>` failed." It is never empty.

## 6.1 Tool selector

- **Context extraction** uses the PRD keyword lists (plus inflections). Ties between contexts break
  in the order retry → credential_set → auth_refresh → setup, so "invalid token" counts as a
  credential problem. A detected bare-wait step counts as one `retry` match, so GitHub's bare
  "Wait before retrying." still names the call to repeat.
- **Name match** targets: tool names the error text mentions, plus canonical recovery names per
  context (`refresh_token`, `login`, `set_api_key`, `setup`, …). In retry context the target is the
  failing tool. Scale as in the PRD: exact 1.0, prefix/suffix 0.8, synonym 0.7, substring 0.5.
- **Description match**: distinct description tokens that also occur in the error text,
  `min(1, hits/2)`, multiplied by `min(1, √(30/len))` so long descriptions don't win by volume.
- **Error-context match**: recovery keywords of the extracted context found in the tool's
  description and name, `min(1, hits/2)`. In retry context the failing tool scores 1.0 on name,
  description, context and schema, because by definition it performs the failed operation. Every
  other tool scores 0.
- **Schema match**: all required params implied by the context or the error text → 1.0; some →
  0.5; none → 0.0. A tool with **no required params scores 0.5** (nothing contradicted). This is
  the noisiest signal, as the PRD expects. `eval-selector` reruns every case with schema match off
  and reports how many selections it helped and how many it hurt.
- **Metadata match**: destructive → 0. For retry, a read-only or idempotent failing tool → 1.0 and
  unknown → 0.5. For re-auth and setup, annotated non-destructive → 1.0 and unknown → 0.5.
- **Tie rule 5 vs rule 4.** Read literally, rule 4 (list order) always breaks a tie, so rule 5
  could never fire. The implementation applies rules 1–3. If the top two are then still tied and
  both ≥ 0.8, it falls back to deletion (rule 5). Rule 4 orders the remaining candidates for
  reporting only.
- `rewrite_high_confidence` vs `rewrite_all`: both enforce the 0.8 floor. `rewrite_high_confidence`
  also requires ≥ 0.9 (the green-badge level) for a tool reference.
- A selected tool with `destructiveHint: true` is dropped (AC-005), and the message falls through
  to host action or deletion.

## 6.2 Host actions

- Host-action patterns are evaluated only for messages with a detected step. AC-001's
  four-category scope wins over §6.2's "any of these patterns": messages like "Check your network
  connection" are not touched.
- When several patterns match, the action mentioned **first in the text** wins, with config order
  as the tiebreaker. So "Set the X environment variable and restart the server" →
  `set_environment`.
- A confident tool normally beats a host-action pattern. The exception is a plain retry of the
  failing call (retry context, selected tool = failing tool) in a message that also has a human
  step other than a wait (a web page, a config change or a command) and a host-action pattern:
  "open this URL in your browser … After authorizing, retry your request". Repeating the call cannot
  do the human step, so the host action is emitted instead. A retry with no human step ("try again")
  stays a retry even if a word such as "download" matches a host pattern.
- Host actions are emitted only in rewrite modes. `delete_only` just deletes.
- Borderline means a host-action pattern plus a best tool in [0.7, 0.8). These cases are flagged in
  events, on stderr and in the report.

## US-001 / AC-007 Badge

- Only patterns with a tool in play count toward the badge (see README). Without this rule, every
  server with a "no tool exists" error would be red, even though deletion is safe there.
- Recommendation: green with tool patterns → `rewrite_high_confidence`; green with none, or yellow
  → `delete_only` (yellow also notes that `rewrite_high_confidence` is acceptable); red →
  `delete_only` only.

## AC-008 Host swallowing

- Heuristic: the host closes stdin within `exit_window_ms` (2 s) of an `isError` result without
  sending another request, or `clientInfo.name` is listed in `host_swallowing.known_hosts`. Both
  produce a warning event and stderr line, and tag later detection events. Effectiveness is never
  claimed.

## AC-012 Funnel

- `observed_7d`: the server's observe activity spans ≥ 7 days (until enable, or until now).
  `badge_ok`: its current badge is green or yellow. `enabled_14d`: a server-scoped or global switch
  to `delete_only` or `rewrite_*` happened within 14 days of the first observe event. Conversion =
  `enabled_14d / observed_7d`. This is computed locally from the event log and state history.
