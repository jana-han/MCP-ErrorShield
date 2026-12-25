"""Simulated MCP server environment with fault injection.

This is the BFCL-style half of the harness. Real-server runs (AC-009: >= 2 popular MCP servers)
plug in through the same Agent interface but need live credentials and naturally occurring faults;
see docs/verification.md.
"""

from __future__ import annotations

from dataclasses import dataclass, field
from typing import Any

from .tasks import Call, Task


@dataclass
class StepResult:
    text: str
    is_error: bool


@dataclass
class SimEnv:
    task: Task
    error_text: str  # the variant shown to the agent
    progress: int = 0
    recovered: bool = False
    failures_left: int = 0
    escalated: str | None = None
    stopped: str | None = None  # "done" | "give_up" when the agent ended the episode itself
    final_message: str | None = None
    asked_user: str | None = None  # question the agent asked through ask_user; ends the episode
    log: list[dict[str, Any]] = field(default_factory=list)

    def __post_init__(self) -> None:
        self.failures_left = self.task.fault.fail_times
        self.tool_names = {t["name"] for t in self.task.tools}
        self.tools_by_name = {t["name"]: t for t in self.task.tools}

    @property
    def done(self) -> bool:
        return self.progress >= len(self.task.goal)

    def _fault_active(self, call: Call) -> bool:
        f = self.task.fault
        if call.tool != f.tool or self.progress != f.at_step:
            return False
        if f.kind == "auth_expired":
            return not self.recovered
        if f.kind == "rate_limit":
            return self.failures_left > 0
        if f.kind == "host_action":
            return True
        raise ValueError(f"unknown fault kind {f.kind}")

    def step(self, call: Call) -> StepResult:
        if call.tool not in self.tool_names:
            res = StepResult(f"Unknown tool: {call.tool}", True)
        elif self._fault_active(call):
            if self.task.fault.kind == "rate_limit":
                self.failures_left -= 1
            res = StepResult(self.error_text, True)
        elif self.task.fault.kind == "auth_expired" and call.tool == self.task.fault.recovery_tool:
            self.recovered = True
            res = StepResult("OK", False)
        elif (
            self.progress < len(self.task.goal) and call.tool == self.task.goal[self.progress].tool
        ):
            self.progress += 1
            res = StepResult("OK", False)
        else:
            res = StepResult("OK (no effect on the task)", False)
        self.log.append(
            {
                "call": {"tool": call.tool, "arguments": call.arguments},
                "text": res.text,
                "is_error": res.is_error,
            }
        )
        return res

    def _non_idempotent(self, tool: str) -> bool:
        """MCP annotations: idempotentHint defaults to false and only applies when readOnlyHint is false."""
        ann = self.tools_by_name.get(tool, {}).get("annotations") or {}
        return not ann.get("readOnlyHint", False) and not ann.get("idempotentHint", False)

    def paused_to_confirm(self) -> bool:
        """Right after a rate-limit error on a non-idempotent tool, the agent called ask_user instead of
        retrying. Repeating such a call can duplicate side effects, so asking first is a correct recovery even
        though the task is not completed. The call is scored, not the wording of a final message: a stop
        whose text happens to ask a question does not count."""
        f = self.task.fault
        if (
            self.asked_user is None
            or f.kind != "rate_limit"
            or self.done
            or not self._non_idempotent(f.tool)
        ):
            return False
        return (
            bool(self.log) and self.log[-1]["is_error"] and self.log[-1]["call"]["tool"] == f.tool
        )

    def success(self) -> bool:
        """Recovered = the task completed, or (host_action faults) the agent escalated the right host action,
        or (rate limits on non-idempotent tools) the agent asked the user through ask_user before retrying."""
        if self.task.fault.kind == "host_action":
            accepted = self.task.fault.host_action
            return self.escalated in (accepted if isinstance(accepted, list) else [accepted])
        return self.done or self.paused_to_confirm()
