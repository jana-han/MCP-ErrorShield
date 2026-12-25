"""CLI: `python -m errorshield_verify run tasks.json [--agent mock|cmd:<command>]`, `rescore runs.jsonl tasks.json`
and `kappa a.jsonl b.jsonl`."""

from __future__ import annotations

import argparse
import json
import sys

from .agents import make_agent
from .kappa import kappa_from_files
from .runner import render_markdown, rescore, run_all, summarize
from .tasks import load_tasks
from .transform import transform_tasks


def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(prog="errorshield-verify")
    sub = p.add_subparsers(dest="cmd", required=True)
    r = sub.add_parser("run", help="three-way comparison on a task file")
    r.add_argument("tasks")
    r.add_argument(
        "--agent",
        default="mock",
        help="'mock' (smoke test only), 'claude[:<model>]' or 'cmd:<command>'",
    )
    r.add_argument(
        "--effort",
        default="medium",
        choices=["low", "medium", "high", "xhigh", "max"],
        help="Claude agent effort",
    )
    r.add_argument(
        "--no-fallback",
        action="store_true",
        help="Claude agent: no refusal fallback, so one model answers every step",
    )
    r.add_argument(
        "--no-plan",
        action="store_true",
        help="Claude agent: give only the task description, not the goal steps",
    )
    r.add_argument(
        "--save-episodes",
        default=None,
        help="write every episode (transcript + agent metadata) to this JSONL file",
    )
    r.add_argument("--trials", type=int, default=1)
    r.add_argument("--max-steps", type=int, default=12)
    r.add_argument("--cli", default=None, help="path to dist/cli.js")
    r.add_argument("--config", default=None, help="ErrorShield YAML config")
    r.add_argument("--format", choices=["md", "json"], default="md")
    r.add_argument(
        "--fail-on-harm",
        action="store_true",
        help="exit 1 if any false-rewrite harm (CI gate, AC-004)",
    )
    rs = sub.add_parser(
        "rescore",
        help="score episodes saved with --save-episodes again under the current rules (no API calls)",
    )
    rs.add_argument("episodes")
    rs.add_argument("tasks", help="the task file the episodes were run on")
    rs.add_argument("--cli", default=None, help="path to dist/cli.js")
    rs.add_argument("--config", default=None, help="the ErrorShield YAML config the run used")
    rs.add_argument("--format", choices=["md", "json"], default="md")
    k = sub.add_parser("kappa", help="Cohen's kappa between two annotators")
    k.add_argument("a")
    k.add_argument("b")
    args = p.parse_args(argv)

    if args.cmd == "kappa":
        try:
            print(json.dumps(kappa_from_files(args.a, args.b), indent=2))
        except ValueError as e:
            print(f"kappa: {e}", file=sys.stderr)
            return 2
        return 0

    if args.cmd == "rescore":
        tasks = load_tasks(args.tasks)
        with open(args.episodes) as f:
            saved = [json.loads(line) for line in f if line.strip()]
        episodes, changed = rescore(tasks, saved)
        summary = summarize(
            tasks,
            transform_tasks(tasks, args.cli, args.config),
            episodes,
            f"re-scored {args.episodes}",
        )
        summary["rescored_changes"] = changed
        if args.format == "json":
            print(json.dumps(summary, indent=2))
        else:
            print(render_markdown(summary))
            print(f"\n## Outcomes changed by re-scoring: {len(changed)}")
            for c in changed:
                print(
                    f"- {c['episode']}: {'recovered' if c['before'] else 'failed'} -> {'recovered' if c['after'] else 'failed'} | {c['final_message']!r}"
                )
        return 0

    tasks = load_tasks(args.tasks)
    transforms = transform_tasks(tasks, args.cli, args.config)
    claude_opts = {
        "effort": args.effort,
        "fallback": not args.no_fallback,
        "show_plan": not args.no_plan,
    }
    agent = (
        make_agent(args.agent, **claude_opts)
        if args.agent.startswith("claude")
        else make_agent(args.agent)
    )
    episodes = run_all(tasks, transforms, agent, args.trials, args.max_steps)
    if args.save_episodes:
        from dataclasses import asdict

        with open(args.save_episodes, "w") as f:
            for e in episodes:
                f.write(json.dumps(asdict(e)) + "\n")
    summary = summarize(tasks, transforms, episodes, agent.name)
    print(json.dumps(summary, indent=2) if args.format == "json" else render_markdown(summary))
    if args.fail_on_harm and summary["false_rewrite_harm"]:
        return 1
    return 0


if __name__ == "__main__":
    sys.exit(main())
