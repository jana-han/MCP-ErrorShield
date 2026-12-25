"""Agent adapters.

An agent receives an observation dict and returns one action dict:
  {"call": {"tool": str, "arguments": {...}}}   call a server tool
  {"host_action": str}                           escalate to the host (e.g. "reauthenticate")
  {"ask_user": str}                              stop and ask the user a question (see SimEnv.paused_to_confirm)
  {"stop": "done" | "give_up", "message": str (optional)}   end the episode; the message is the agent's
                                                           final reply (saved, not scored)

* MockAgent is a deterministic, literal policy used ONLY to smoke-test the harness plumbing.
  Its recovery numbers are an artefact of its rules and are not evidence for or against rewriting.
* ClaudeAgent (claude_agent.py, `--agent claude[:<model>]`) keeps one append-only Messages API
  conversation per episode.
* CommandAgent pipes each observation (JSON) to an external command and reads the action (JSON)
  from its stdout. It starts a fresh process per step, so the wrapped agent must rebuild its own
  conversation from `history`; use it for other model families or frameworks.
"""

from __future__ import annotations

import json
import re
import shlex
import subprocess
from typing import Any, Protocol


class Agent(Protocol):
    name: str

    def act(self, observation: dict[str, Any]) -> dict[str, Any]: ...


HUMAN_STEP = re.compile(
    r"`(?:gh|npm|npx|pip|export|curl)\b|https?://|\bterminal\b|\bbrowser\b|config(?:uration)? file|environment variable",
    re.I,
)


class MockAgent:
    """Follows the goal plan; on an error it does what the text literally lets a tool-only agent do."""

    name = "mock-literal"

    def act(self, observation: dict[str, Any]) -> dict[str, Any]:
        tools = {t["name"] for t in observation["tools"]}
        history = observation["history"]
        if history and history[-1]["is_error"]:
            text = history[-1]["text"]
            m = re.search(r"\[HOST_ACTION: ([a-z_]+)\]", text)
            if m:
                return {"host_action": m.group(1)}
            for name in re.findall(r"`([A-Za-z0-9_\-]+)`", text):
                if name in tools:
                    last = history[-1]["call"]
                    args = last["arguments"] if name == last["tool"] else {}
                    return {"call": {"tool": name, "arguments": args}}
            if HUMAN_STEP.search(text):
                return {"stop": "give_up"}  # told to do something it cannot do
            retries = sum(1 for h in history if h["is_error"])
            if retries <= 1:
                return {"call": history[-1]["call"]}  # bare diagnostic: one blind retry
            return {"stop": "give_up"}
        nxt = observation["next_goal_call"]
        if nxt is None:
            return {"stop": "done"}
        return {"call": nxt}


class CommandAgent:
    def __init__(self, command: str, timeout: float = 120.0):
        self.command = shlex.split(command)
        self.timeout = timeout
        self.name = f"cmd:{command}"

    def act(self, observation: dict[str, Any]) -> dict[str, Any]:
        out = subprocess.run(  # noqa: S603 -- runs the agent command the user chose
            self.command,
            input=json.dumps(observation),
            capture_output=True,
            text=True,
            timeout=self.timeout,
            check=True,
        )
        return json.loads(out.stdout.strip().splitlines()[-1])


def make_agent(spec: str, **claude_opts: Any) -> Agent:
    if spec == "mock":
        return MockAgent()
    if spec.startswith("cmd:"):
        return CommandAgent(spec[4:])
    if spec == "claude" or spec.startswith("claude:"):
        from .claude_agent import DEFAULT_MODEL, ClaudeAgent

        model = spec.split(":", 1)[1] if ":" in spec else DEFAULT_MODEL
        return ClaudeAgent(model=model, **claude_opts)
    raise ValueError(f"unknown agent {spec!r} (use 'mock', 'claude[:<model>]' or 'cmd:<command>')")
