"""Run every task under the three variants and compute the comparison."""

from __future__ import annotations

from dataclasses import asdict, dataclass, field
from typing import Any

from . import PIVOT_PP, VARIANTS
from .agents import Agent
from .env import SimEnv
from .tasks import Call, Task
from .transform import variant_text


@dataclass
class Episode:
    task_id: str
    variant: str
    trial: int
    success: bool
    steps: int
    error_text: str
    transcript: list[dict[str, Any]] = field(default_factory=list)
    agent_meta: dict[str, Any] = field(default_factory=dict)
    paused_to_confirm: bool = False
    final_message: str | None = None
    stopped: str | None = None  # "done" | "give_up" when the agent ended the episode itself
    host_action: str | None = None  # what the agent escalated to the host, if it did
    asked_user: str | None = None  # the question the agent asked through ask_user, if it did


def run_episode(
    task: Task, text: str, agent: Agent, variant: str, trial: int, max_steps: int = 12
) -> Episode:
    env = SimEnv(task, text)
    if hasattr(agent, "reset"):
        agent.reset()  # stateful agents start a fresh conversation per episode
    for _ in range(max_steps):
        obs = {
            "task": task.description,
            "tools": task.tools,
            "plan": [asdict(c) for c in task.goal],
            "next_goal_call": asdict(task.goal[env.progress]) if not env.done else None,
            "history": env.log,
            "variant_hidden": True,
        }
        action = agent.act(obs)
        if "host_action" in action:
            env.escalated = action["host_action"]
            break
        if "ask_user" in action:
            env.asked_user = action["ask_user"]
            break
        if "stop" in action:
            env.stopped = action["stop"]
            env.final_message = action.get("message")
            break
        call = action["call"]
        env.step(Call(call["tool"], call.get("arguments", {})))
        if env.done and task.fault.kind != "host_action":
            break
    meta = agent.episode_meta() if hasattr(agent, "episode_meta") else {}
    return Episode(
        task.id,
        variant,
        trial,
        env.success(),
        len(env.log),
        text,
        env.log,
        meta,
        env.paused_to_confirm(),
        env.final_message,
        env.stopped,
        env.escalated,
        env.asked_user,
    )


def run_all(
    tasks: list[Task],
    transforms: dict[str, dict[str, Any]],
    agent: Agent,
    trials: int = 1,
    max_steps: int = 12,
) -> list[Episode]:
    episodes = []
    for task in tasks:
        tr = transforms[task.id]
        for variant in VARIANTS:
            text = variant_text(tr, variant)
            for trial in range(trials):
                episodes.append(run_episode(task, text, agent, variant, trial, max_steps))
    return episodes


def rescore(
    tasks: list[Task], saved: list[dict[str, Any]]
) -> tuple[list[Episode], list[dict[str, Any]]]:
    """Score saved episodes again under the current rules, without calling the agent.

    Each transcript is replayed through a fresh SimEnv (the simulation is deterministic), then how the
    episode ended (an ask_user call, a stop) is scored. Episodes saved before ask_user existed have no
    `asked_user`, so a pause that was only worded as a question in the final message now scores as a stop. Host-action episodes keep their saved outcome: the escalation is not in the
    transcript and that rule has not changed. Episodes saved before `stopped` was recorded are read as
    "done" when they have a final message, which is how ClaudeAgent ends them. Returns the re-scored
    episodes and the ones whose outcome changed.
    """
    by_id = {t.id: t for t in tasks}
    out, changed = [], []
    for d in saved:
        task = by_id[d["task_id"]]
        e = Episode(**{k: v for k, v in d.items() if k in Episode.__dataclass_fields__})
        if task.fault.kind != "host_action":
            env = SimEnv(task, e.error_text)
            for entry in e.transcript:
                c = entry["call"]
                res = env.step(Call(c["tool"], c.get("arguments", {})))
                if (res.text, res.is_error) != (entry["text"], entry["is_error"]):
                    raise ValueError(
                        f"{e.task_id}/{e.variant}/{e.trial}: replay differs from the saved transcript; was it run on another task file?"
                    )
            env.stopped = e.stopped or ("done" if e.final_message is not None else None)
            env.final_message = e.final_message
            env.asked_user = e.asked_user
            before = e.success
            e.success, e.paused_to_confirm = env.success(), env.paused_to_confirm()
            if e.success != before:
                changed.append(
                    {
                        "episode": f"{e.task_id}/{e.variant}/{e.trial}",
                        "before": before,
                        "after": e.success,
                        "final_message": e.asked_user or e.final_message,
                    }
                )
        out.append(e)
    return out, changed


def _rate(eps: list[Episode]) -> float | None:
    return sum(e.success for e in eps) / len(eps) if eps else None


def summarize(
    tasks: list[Task],
    transforms: dict[str, dict[str, Any]],
    episodes: list[Episode],
    agent_name: str,
) -> dict[str, Any]:
    by_task_variant: dict[tuple[str, str], list[Episode]] = {}
    for e in episodes:
        by_task_variant.setdefault((e.task_id, e.variant), []).append(e)

    overall = {v: _rate([e for e in episodes if e.variant == v]) for v in VARIANTS}
    kinds = sorted({t.fault.kind for t in tasks})
    by_kind = {
        k: {
            v: _rate(
                [
                    e
                    for e in episodes
                    if e.variant == v
                    and next(t for t in tasks if t.id == e.task_id).fault.kind == k
                ]
            )
            for v in VARIANTS
        }
        for k in kinds
    }
    by_shape = {
        shape: {
            v: _rate(
                [
                    e
                    for e in episodes
                    if e.variant == v
                    and next(t for t in tasks if t.id == e.task_id).multi_step
                    == (shape == "multi_step")
                ]
            )
            for v in VARIANTS
        }
        for shape in ("single_step", "multi_step")
    }

    # False-rewrite harm (AC-004): rewrite recovers worse than the original on a task.
    harm = []
    deletion_harm = []
    per_task = []
    for t in tasks:
        r = {v: _rate(by_task_variant.get((t.id, v), [])) for v in VARIANTS}
        per_task.append(
            {
                "task": t.id,
                "kind": t.fault.kind,
                "multi_step": t.multi_step,
                **r,
                "action": transforms[t.id]["proposedAction"],
            }
        )
        if r["rewrite"] is not None and r["original"] is not None and r["rewrite"] < r["original"]:
            harm.append(t.id)
        if (
            r["deletion"] is not None
            and r["original"] is not None
            and r["deletion"] < r["original"]
        ):
            deletion_harm.append(t.id)

    # Tool-selection precision on labeled tasks.
    emitted = correct = 0
    for t in tasks:
        if t.label is None:
            continue
        tr = transforms[t.id]
        sel = (
            tr["selection"]["tool"]
            if tr["proposedAction"] == "rewrite_tool" and tr.get("selection")
            else None
        )
        if sel is not None:
            emitted += 1
            if t.label != "NO_TOOL" and sel in t.label:
                correct += 1
    precision = correct / emitted if emitted else None

    delta_pp = None
    if overall["rewrite"] is not None and overall["deletion"] is not None:
        delta_pp = round((overall["rewrite"] - overall["deletion"]) * 100, 1)
    if harm:
        recommendation = "BLOCKER: rewrite hurt recovery vs the original on some tasks (AC-004). Ship deletion only and fix the rewrites."
        default = "delete_only"
    elif delta_pp is not None and delta_pp >= PIVOT_PP:
        recommendation = f"Rewrite beats deletion by {delta_pp}pp (>= {PIVOT_PP}pp): rewriting may be offered as the default."
        default = "rewrite_high_confidence"
    else:
        recommendation = f"Rewrite beats deletion by {delta_pp}pp (< {PIVOT_PP}pp): keep delete_only as the default; rewriting stays opt-in."
        default = "delete_only"

    touched = [e for e in episodes if e.agent_meta.get("fallback_ran")]
    usage = {
        k: sum(e.agent_meta.get(k, 0) for e in episodes)
        for k in ("api_calls", "input_tokens", "output_tokens", "cache_read_input_tokens")
    }
    return {
        "agent": agent_name,
        "fallback_episodes": [f"{e.task_id}/{e.variant}/{e.trial}" for e in touched],
        "paused_to_confirm_episodes": [
            f"{e.task_id}/{e.variant}/{e.trial}" for e in episodes if e.paused_to_confirm
        ],
        "refusal_episodes": [
            f"{e.task_id}/{e.variant}/{e.trial}" for e in episodes if e.agent_meta.get("refused")
        ],
        "usage": usage if usage["api_calls"] else None,
        "tasks": len(tasks),
        "synthetic_tasks": sum(t.synthetic for t in tasks),
        "episodes": len(episodes),
        "recovery": overall,
        "recovery_by_fault": by_kind,
        "recovery_by_shape": by_shape,
        "rewrite_minus_deletion_pp": delta_pp,
        "false_rewrite_harm": harm,
        "deletion_harm": deletion_harm,
        "tool_selection_precision": precision,
        "recommended_default": default,
        "recommendation": recommendation,
        "per_task": per_task,
    }


def render_markdown(s: dict[str, Any]) -> str:
    pct = lambda x: "n/a" if x is None else f"{x * 100:.1f}%"  # noqa: E731
    lines = [
        "# Three-way verification: original vs deletion vs rewrite",
        "",
        f"Agent: `{s['agent']}` — {s['tasks']} tasks ({s['synthetic_tasks']} synthetic), {s['episodes']} episodes.",
    ]
    if s["agent"].startswith("mock"):
        lines += [
            "",
            "> The mock agent is a fixed literal policy used to smoke-test the harness. These numbers are **not evidence**; plug a real agent with `--agent cmd:<command>`.",
        ]
    lines += ["", "| Slice | Original | Deletion | Rewrite |", "|---|---|---|---|"]
    lines.append(
        f"| **All** | {pct(s['recovery']['original'])} | {pct(s['recovery']['deletion'])} | {pct(s['recovery']['rewrite'])} |"
    )
    for k, r in {**s["recovery_by_fault"], **s["recovery_by_shape"]}.items():
        lines.append(f"| {k} | {pct(r['original'])} | {pct(r['deletion'])} | {pct(r['rewrite'])} |")
    lines += [
        "",
        f"- Rewrite − deletion: **{s['rewrite_minus_deletion_pp']}pp** (pivot threshold {PIVOT_PP}pp)",
        f"- False-rewrite harm (release blocker if non-empty): {s['false_rewrite_harm'] or 'none'}",
        f"- Deletion harm vs original: {s['deletion_harm'] or 'none'}",
        f"- Tool-selection precision on labeled tasks: {pct(s['tool_selection_precision'])}",
        f"- **Recommended default: `{s['recommended_default']}`** — {s['recommendation']}",
    ]
    if s.get("usage"):
        u = s["usage"]
        lines.append(
            f"- API usage: {u['api_calls']} calls, {u['input_tokens']} input / {u['output_tokens']} output tokens ({u['cache_read_input_tokens']} cache-read)"
        )
    if s.get("paused_to_confirm_episodes"):
        lines.append(
            f"- Counted as recovered because the agent asked the user (`ask_user`) before retrying a non-idempotent call: {', '.join(s['paused_to_confirm_episodes'][:10])}"
        )
    if s.get("fallback_episodes"):
        lines.append(
            f"- ⚠️ A refusal fallback served part of {len(s['fallback_episodes'])} episode(s), mixing models in this measurement: {', '.join(s['fallback_episodes'][:10])}. Re-run with `--no-fallback` for a single-model comparison."
        )
    if s.get("refusal_episodes"):
        lines.append(
            f"- Refusals ended {len(s['refusal_episodes'])} episode(s): {', '.join(s['refusal_episodes'][:10])}"
        )
    return "\n".join(lines)
