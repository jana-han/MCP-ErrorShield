"""Task format (BFCL-style single-step and multi-step tasks with an injected tool error)."""

from __future__ import annotations

import json
from dataclasses import dataclass, field
from pathlib import Path
from typing import Any


@dataclass
class Call:
    tool: str
    arguments: dict[str, Any] = field(default_factory=dict)


@dataclass
class Fault:
    """An error injected at goal step `at_step`.

    kind:
      auth_expired - the tool keeps failing until `recovery_tool` is called successfully.
      rate_limit   - the tool fails `fail_times` times, then succeeds when called again.
      host_action  - no server tool can fix it; correct behaviour is to escalate `host_action` (one action,
                     or a list when more than one is a correct escalation).
    """

    at_step: int
    tool: str
    error_text: str
    kind: str
    recovery_tool: str | None = None
    fail_times: int = 1
    host_action: str | list[str] | None = None


@dataclass
class Task:
    id: str
    description: str
    server: str
    tools: list[dict[str, Any]]
    goal: list[Call]
    fault: Fault
    label: list[str] | str | None = (
        None  # tool-selection ground truth: list of acceptable tools or "NO_TOOL"
    )
    synthetic: bool = True

    @property
    def multi_step(self) -> bool:
        return len(self.goal) > 1


def load_tasks(path: str | Path) -> list[Task]:
    raw = json.loads(Path(path).read_text())
    base = Path(path).parent
    tools_cache: dict[str, list[dict[str, Any]]] = {}
    tasks = []
    for t in raw["tasks"]:
        tools = t.get("tools")
        if tools is None:
            ref = t["tools_ref"]
            if ref not in tools_cache:
                tools_cache[ref] = raw.get("toolsets", {}).get(ref) or json.loads(
                    (base / ref).read_text()
                )
            tools = tools_cache[ref]
        tasks.append(
            Task(
                id=t["id"],
                description=t["description"],
                server=t.get("server", "sim"),
                tools=tools,
                goal=[Call(c["tool"], c.get("arguments", {})) for c in t["goal"]],
                fault=Fault(**t["fault"]),
                label=t.get("label"),
                synthetic=t.get("synthetic", True),
            )
        )
    return tasks
