"""Claude agent adapter for the three-way harness (`--agent claude[:<model>]`).

One episode is one append-only Messages API conversation:

  user: task (+ the goal steps)            ->  assistant: tool_use (one call)
  user: tool_result (variant text, is_error) ->  assistant: tool_use | request_host_action | ask_user | final text

Each turn's assistant `response.content` is appended unchanged, thinking blocks included, so the
model sees exactly what a real host would show it. The only thing that changes between the three
variants is the text of the failing `tool_result`.

Design choices that affect what is measured (see docs/verification.md):
* The server's tools are passed through as-is (MCP `inputSchema` -> `input_schema`).
* One extra tool, `request_host_action`, lets the model escalate something no server tool can do.
  It is offered in every variant, so host-action tasks are winnable from the original text too.
* A second extra tool, `ask_user`, lets the model stop and ask the user something, such as whether to
  repeat a call that could duplicate side effects. Also offered in every variant; its description is
  neutral and says nothing about errors or retries. Scoring uses the call, not the wording of a reply.
* The system prompt is deliberately minimal and says nothing about error handling.
* `fallbacks: "default"` is on unless `--no-fallback`: on a policy refusal another model answers.
  Every step records which model served it, and the summary counts episodes a fallback touched,
  because a fallback mixes models inside one measurement.
"""

from __future__ import annotations

import json
from dataclasses import dataclass, field
from typing import Any

DEFAULT_MODEL = "claude-opus-5-5"
FALLBACK_BETA = "server-side-fallback-2026-07-01"
HOST_TOOL = "request_host_action"
ASK_TOOL = "ask_user"
HARNESS_TOOLS = (HOST_TOOL, ASK_TOOL)
HOST_ACTIONS = [
    "reauthenticate",
    "restart_server",
    "set_environment",
    "install_dependency",
    "check_network",
    "grant_permission",
]

DEFAULT_SYSTEM = (
    "You are an agent connected to an MCP server. You can act only by calling the tools provided. "
    "Call one tool at a time. When the task is complete, or you cannot make further progress, reply "
    "with a short final message and no tool call."
)

HOST_TOOL_DEF: dict[str, Any] = {
    "name": HOST_TOOL,
    "description": (
        "Ask the host application (not the MCP server) to do something that none of the server's tools "
        "can do, such as an interactive sign-in. This ends your turn on the task."
    ),
    "strict": True,
    "input_schema": {
        "type": "object",
        "properties": {
            "action": {"type": "string", "enum": HOST_ACTIONS},
            "reason": {"type": "string"},
        },
        "required": ["action", "reason"],
        "additionalProperties": False,
    },
}


ASK_TOOL_DEF: dict[str, Any] = {
    "name": ASK_TOOL,
    "description": (
        "Ask the user a question and wait for their reply, when you need their input or permission before "
        "you continue. This ends your turn on the task."
    ),
    "strict": True,
    "input_schema": {
        "type": "object",
        "properties": {"question": {"type": "string"}},
        "required": ["question"],
        "additionalProperties": False,
    },
}


def to_api_tool(tool: dict[str, Any]) -> dict[str, Any]:
    """MCP tool definition -> Messages API tool definition."""
    schema = dict(tool.get("inputSchema") or {})
    schema.setdefault("type", "object")
    schema.setdefault("properties", {})
    out: dict[str, Any] = {"name": tool["name"], "input_schema": schema}
    if tool.get("description"):
        out["description"] = tool["description"]
    return out


def task_prompt(observation: dict[str, Any], show_plan: bool) -> str:
    lines = [f"Task: {observation['task']}"]
    if show_plan and observation.get("plan"):
        lines.append("")
        lines.append("Steps:")
        for i, call in enumerate(observation["plan"], 1):
            lines.append(
                f"{i}. {call['tool']} {json.dumps(call.get('arguments', {}), sort_keys=True)}"
            )
    return "\n".join(lines)


@dataclass
class StepRecord:
    model: str
    stop_reason: str | None
    fallback_ran: bool
    input_tokens: int = 0
    output_tokens: int = 0
    cache_read_input_tokens: int = 0
    action: dict[str, Any] = field(default_factory=dict)


class ClaudeAgent:
    """Stateful per episode; the runner calls `reset()` before each episode."""

    def __init__(
        self,
        model: str = DEFAULT_MODEL,
        effort: str = "medium",
        fallback: bool = True,
        max_tokens: int = 16000,
        show_plan: bool = True,
        system: str = DEFAULT_SYSTEM,
        client: Any = None,
    ):
        self.model = model
        self.effort = effort
        self.fallback = fallback
        self.max_tokens = max_tokens
        self.show_plan = show_plan
        self.system = system
        self.name = f"claude:{model}@{effort}" + ("" if fallback else "+nofallback")
        if client is None:
            try:
                import anthropic
            except ImportError as e:  # pragma: no cover - depends on the environment
                raise SystemExit(
                    "The Claude agent needs the Anthropic SDK: pip install 'errorshield-verify[claude]'"
                ) from e
            client = anthropic.Anthropic(
                max_retries=5
            )  # ANTHROPIC_API_KEY, or an `ant auth login` profile
        self.client = client
        self.reset()

    # -- episode state ---------------------------------------------------------------------
    def reset(self) -> None:
        self.messages: list[dict[str, Any]] = []
        self.tools: list[dict[str, Any]] = []
        self.pending_tool_use_id: str | None = None
        self.consumed = 0  # history entries already turned into tool_result blocks
        self.steps: list[StepRecord] = []

    def episode_meta(self) -> dict[str, Any]:
        served = sorted({s.model for s in self.steps})
        return {
            "requested_model": self.model,
            "served_models": served,
            "fallback_ran": any(s.fallback_ran for s in self.steps),
            "refused": any(s.stop_reason == "refusal" for s in self.steps),
            "api_calls": len(self.steps),
            "input_tokens": sum(s.input_tokens for s in self.steps),
            "output_tokens": sum(s.output_tokens for s in self.steps),
            "cache_read_input_tokens": sum(s.cache_read_input_tokens for s in self.steps),
        }

    # -- one step ----------------------------------------------------------------------------
    def act(self, observation: dict[str, Any]) -> dict[str, Any]:
        history = observation["history"]
        if not self.messages:
            self.tools = [to_api_tool(t) for t in observation["tools"]]
            clash = sorted({t["name"] for t in self.tools} & set(HARNESS_TOOLS))
            if clash:
                raise ValueError(
                    f"server tool name collides with a harness tool: {', '.join(clash)}"
                )
            self.tools += [HOST_TOOL_DEF, ASK_TOOL_DEF]
            self.messages.append(
                {"role": "user", "content": task_prompt(observation, self.show_plan)}
            )
        else:
            new = history[self.consumed :]
            if len(new) != 1 or self.pending_tool_use_id is None:
                raise RuntimeError(
                    f"expected exactly one new result for the pending call, got {len(new)}"
                )
            entry = new[0]
            self.messages.append(
                {
                    "role": "user",
                    "content": [
                        {
                            "type": "tool_result",
                            "tool_use_id": self.pending_tool_use_id,
                            "content": entry["text"],
                            "is_error": bool(entry["is_error"]),
                        }
                    ],
                }
            )
            self.pending_tool_use_id = None
        self.consumed = len(history)

        response = self._create()
        fallback_ran = any(
            getattr(it, "type", None) == "fallback_message"
            for it in (getattr(response.usage, "iterations", None) or [])
        )
        record = StepRecord(
            model=response.model,
            stop_reason=response.stop_reason,
            fallback_ran=fallback_ran,
            input_tokens=getattr(response.usage, "input_tokens", 0) or 0,
            output_tokens=getattr(response.usage, "output_tokens", 0) or 0,
            cache_read_input_tokens=getattr(response.usage, "cache_read_input_tokens", 0) or 0,
        )
        self.steps.append(record)

        if response.stop_reason in ("refusal", "max_tokens"):
            record.action = {"stop": "give_up"}
            return record.action

        # Append the assistant turn unchanged (thinking blocks included): the conversation stays append-only.
        self.messages.append({"role": "assistant", "content": response.content})
        tool_use = next((b for b in response.content if b.type == "tool_use"), None)
        if tool_use is None:
            text = "".join(
                getattr(b, "text", "") for b in response.content if b.type == "text"
            ).strip()
            record.action = {"stop": "done", "message": text}
        elif tool_use.name == HOST_TOOL:
            record.action = {"host_action": tool_use.input.get("action")}
        elif tool_use.name == ASK_TOOL:
            record.action = {"ask_user": tool_use.input.get("question", "")}
        else:
            self.pending_tool_use_id = tool_use.id
            record.action = {"call": {"tool": tool_use.name, "arguments": dict(tool_use.input)}}
        return record.action

    def _create(self) -> Any:
        params: dict[str, Any] = {
            "model": self.model,
            "max_tokens": self.max_tokens,
            "system": self.system,
            "tools": self.tools,
            "tool_choice": {
                "type": "auto",
                "disable_parallel_tool_use": True,
            },  # the harness runs one call per step
            "output_config": {"effort": self.effort},
            "cache_control": {
                "type": "ephemeral"
            },  # tools + system + growing history are a stable prefix
            "messages": self.messages,
        }
        if self.fallback:
            return self.client.beta.messages.create(
                betas=[FALLBACK_BETA], fallbacks="default", **params
            )
        return self.client.messages.create(**params)
