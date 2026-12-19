# Verification harness (PRD §6.6, US-004, AC-009)

`mcp-rewriter verify <tasks.json>` (or `python -m errorshield_verify run …` from `verifier/`) runs
each task three times with different error text shown to the agent:

| Variant | Text the agent sees |
|---|---|
| original | the server's error text |
| deletion | `delete_only` output |
| rewrite | rewrite-path output (tool reference or `[HOST_ACTION: …]`) |

It reports recovery per variant, per fault kind and per single-step vs multi-step task, plus:
- **rewrite − deletion (pp)** and the **pivot decision**: rewriting may become the default only at
  ≥ 10pp,
- **false-rewrite harm**: tasks where rewrite recovers worse than the original. Any is a release
  blocker (AC-004), and `--fail-on-harm` exits 1 for CI,
- tool-selection precision on tasks that carry a `label`.

## Tasks

`verifier/tasks/sample_tasks.json` holds 9 **synthetic** tasks (auth expired, rate limit, host
action; single- and multi-step). Faults are injected by a simulated server:
- `auth_expired`: the tool fails until `recovery_tool` succeeds,
- `rate_limit`: the tool fails `fail_times` times, then works. If the failing tool is not idempotent
  (MCP annotations: neither `readOnlyHint` nor `idempotentHint`), calling the harness tool
  `ask_user` right after the error, instead of retrying, also counts as recovered, because a retry
  could duplicate side effects. The call is scored, not the wording: a final message that only
  reads as a question ("Should I retry?") is a stop. Text matching was tried first and kept missing
  real pauses ("I can try again after a short wait, but I need your go-ahead first"), so it was
  replaced. `ask_user` is offered in every variant with a neutral description that mentions no
  errors or retries. The report lists those episodes,
- `host_action`: unrecoverable by tools; success means the agent escalates the right host action.

Observations include the goal plan, so the harness measures **recovery**, not planning.

## Agents

- `--agent mock`: a fixed literal policy. It follows backticked tool names and host-action signals,
  gives up on human steps, and blindly retries once on bare diagnostics. **It smoke-tests the
  plumbing only. Its numbers say nothing about real agents.**
- `--agent claude` (or `claude:<model>`, default `claude-opus-5-5`): a real model through the
  Anthropic SDK. See below.
- `--agent "cmd:python my_agent.py"`: each step's observation JSON goes to the command's stdin. The
  command answers on stdout with `{"call": {"tool", "arguments"}}`, `{"host_action": "…"}` or
  `{"stop": "done" | "give_up"}`. The harness starts a fresh process per step, so the wrapped
  agent has to rebuild its conversation from `history`. Use this route for other model families.

### Claude agent

```bash
pip install -e 'verifier[claude]'
ant auth login        # or set ANTHROPIC_API_KEY
mcp-rewriter verify verifier/tasks/sample_tasks.json --agent claude --trials 5 --save-episodes runs.jsonl
```

How an episode works:
- **One append-only conversation per episode.** The task (and goal steps, unless `--no-plan`) is
  the first user turn. Each tool call the model makes is executed by the simulated server. Its text
  comes back as a `tool_result`, with `is_error: true` on failures. Assistant turns are re-sent
  unchanged, thinking blocks included. **Across the three variants only the failing
  `tool_result` text differs.**
- **Tools**: the server's tools as published, plus two harness tools: `request_host_action`
  (strict schema, the six §6.2 actions) and `ask_user` (strict schema, one `question`). Both are
  offered in every variant, so a host-action task can be won from the original text too, and a
  pause to ask before a risky retry is possible under any error text. That keeps the comparison
  about the error text, not about the tool set.
- **System prompt**: three neutral sentences that say nothing about errors, terminal commands or
  recovery.
- **Request settings**: adaptive thinking (always on for Opus 5.5), `effort` from `--effort`
  (default `medium`, the model's own default), `tool_choice: auto` with parallel calls disabled
  (the harness runs one call per step), and prompt caching on the stable prefix.
- **Refusals**: by default `fallbacks: "default"` lets Anthropic's recommended fallback model answer
  a declined request. That mixes models inside one measurement, so every step records the model
  that served it. The report lists any episode a fallback touched. Use `--no-fallback` for a strict
  single-model comparison; a refusal then ends the episode as a failure and is listed too.
- `--save-episodes runs.jsonl` keeps every transcript with per-episode token usage and served
  models, for auditing a result.
- `python -m errorshield_verify rescore runs.jsonl tasks/sample_tasks.json` (from `verifier/`)
  scores saved episodes again under the current rules, with no API calls, and lists every outcome
  that changed. Fix a scoring rule before looking at the result it decides where you can; when a
  rule is changed after seeing a run, re-score the whole run once, report the numbers under both
  rules, and treat a result that crosses the pivot only because of the change as not settled.

Rough cost: on the 9 synthetic tasks, one trial (27 episodes, ~80 calls) at `medium` effort comes to
about $1–3 on Claude Opus 5.5. This is an estimate; the report prints the actual token counts.

## Not done yet (needed before any claim)

1. **Real agents**: run `--agent claude --trials ≥ 5`, plus at least one other model family through
   `cmd:` (the PRD's evidence spans several families).
2. **Real servers** (AC-009): ≥ 2 popular servers with real credentials, real expired tokens and
   rate limits, the proxy in the loop, and tasks recorded in the same format. This needs live
   accounts and is not automated here.
3. **More tasks**: dozens per fault kind, drawn from the labeled ground-truth servers.
