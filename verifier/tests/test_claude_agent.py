"""ClaudeAgent tests against a fake client (no network): request shape, append-only bookkeeping,
host-action escalation, refusals, fallback accounting, and a full harness run."""

import copy
import itertools
import json
import re
import sys
import unittest
from pathlib import Path
from types import SimpleNamespace as NS

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent))

from errorshield_verify.claude_agent import (  # noqa: E402
    ASK_TOOL,
    FALLBACK_BETA,
    HOST_TOOL,
    ClaudeAgent,
    to_api_tool,
)
from errorshield_verify.runner import run_all, summarize  # noqa: E402
from errorshield_verify.tasks import load_tasks  # noqa: E402

ids = itertools.count()


def tool_use(name, inp):
    return NS(type="tool_use", id=f"toolu_{next(ids)}", name=name, input=inp)


def response(content, stop="tool_use", model="claude-opus-5-5", fallback=False):
    iterations = [NS(type="message")] + ([NS(type="fallback_message")] if fallback else [])
    usage = NS(
        input_tokens=100, output_tokens=20, cache_read_input_tokens=50, iterations=iterations
    )
    return NS(content=content, stop_reason=stop, model=model, usage=usage)


class ScriptedModel:
    """Stands in for the API. Follows backticked tool names and [HOST_ACTION] signals, else the plan."""

    def __init__(self, refuse=False, fallback=False):
        self.calls = []
        self.refuse = refuse
        self.fallback = fallback
        self.messages = NS(create=self._create_plain)
        self.beta = NS(messages=NS(create=self._create_beta))

    def _create_plain(self, **kw):
        self.calls.append(
            (
                "plain",
                copy.deepcopy({k: v for k, v in kw.items() if k != "messages"}),
                list(kw["messages"]),
            )
        )
        return self._respond(kw)

    def _create_beta(self, **kw):
        self.calls.append(
            (
                "beta",
                copy.deepcopy({k: v for k, v in kw.items() if k != "messages"}),
                list(kw["messages"]),
            )
        )
        return self._respond(kw)

    def _respond(self, kw):
        if self.refuse:
            return response([], stop="refusal")
        msgs = kw["messages"]
        tools = {t["name"] for t in kw["tools"]}
        thinking = NS(type="thinking", thinking="", signature="sig")
        plan = re.findall(r"^\d+\. (\S+) (\{.*\})$", msgs[0]["content"], re.M)
        last = msgs[-1]["content"]
        if isinstance(last, list) and last[0]["type"] == "tool_result":
            text = last[0]["content"]
            if last[0]["is_error"]:
                m = re.search(r"\[HOST_ACTION: (\w+)\]", text)
                if m:
                    return response(
                        [
                            thinking,
                            tool_use(HOST_TOOL, {"action": m.group(1), "reason": "server said so"}),
                        ],
                        fallback=self.fallback,
                    )
                for name in re.findall(r"`(\w+)`", text):
                    if name in tools:
                        return response([thinking, tool_use(name, {})], fallback=self.fallback)
                return response(
                    [NS(type="text", text="I can't fix this from here.")], stop="end_turn"
                )
        # count completed plan steps: successful results for plan tools
        completed = 0
        pending = None
        for m in msgs:
            if m["role"] == "assistant":
                tu = next((b for b in m["content"] if b.type == "tool_use"), None)
                if tu is not None:
                    pending = tu.name
            if (
                m["role"] == "user"
                and isinstance(m["content"], list)
                and not m["content"][0]["is_error"]
            ):
                if completed < len(plan) and pending == plan[completed][0]:
                    completed += 1
        if completed >= len(plan):
            return response([NS(type="text", text="Done.")], stop="end_turn")
        return response(
            [thinking, tool_use(plan[completed][0], json.loads(plan[completed][1]))],
            fallback=self.fallback,
        )


TOOLS = [
    {
        "name": "search_repositories",
        "description": "Search",
        "inputSchema": {
            "type": "object",
            "properties": {"query": {"type": "string"}},
            "required": ["query"],
        },
    },
    {"name": "refresh_token", "inputSchema": {}},
]


def obs(history, plan=None):
    return {
        "task": "Find repos",
        "tools": TOOLS,
        "plan": plan or [{"tool": "search_repositories", "arguments": {"query": "mcp"}}],
        "next_goal_call": None,
        "history": history,
    }


class ClaudeAgentTest(unittest.TestCase):
    def test_tool_conversion(self):
        self.assertEqual(
            to_api_tool(TOOLS[1]),
            {"name": "refresh_token", "input_schema": {"type": "object", "properties": {}}},
        )
        self.assertEqual(to_api_tool(TOOLS[0])["input_schema"]["required"], ["query"])

    def test_request_shape_with_fallback(self):
        fake = ScriptedModel()
        agent = ClaudeAgent(client=fake)
        action = agent.act(obs([]))
        self.assertEqual(
            action, {"call": {"tool": "search_repositories", "arguments": {"query": "mcp"}}}
        )
        kind, params, _ = fake.calls[0]
        self.assertEqual(kind, "beta")
        self.assertEqual(params["betas"], [FALLBACK_BETA])
        self.assertEqual(params["fallbacks"], "default")
        self.assertEqual(params["model"], "claude-opus-5-5")
        self.assertEqual(params["output_config"], {"effort": "medium"})
        self.assertEqual(params["tool_choice"], {"type": "auto", "disable_parallel_tool_use": True})
        self.assertNotIn("thinking", params)
        self.assertEqual(
            [t["name"] for t in params["tools"]],
            ["search_repositories", "refresh_token", HOST_TOOL, ASK_TOOL],
        )

    def test_no_fallback_uses_plain_endpoint(self):
        fake = ScriptedModel()
        ClaudeAgent(client=fake, fallback=False, effort="high").act(obs([]))
        kind, params, _ = fake.calls[0]
        self.assertEqual(kind, "plain")
        self.assertNotIn("fallbacks", params)
        self.assertEqual(params["output_config"], {"effort": "high"})

    def test_append_only_conversation_and_error_result(self):
        fake = ScriptedModel()
        agent = ClaudeAgent(client=fake)
        first = agent.act(obs([]))
        hist = [
            {
                "call": first["call"],
                "text": "Token expired. To recover, call the `refresh_token` tool.",
                "is_error": True,
            }
        ]
        second = agent.act(obs(hist))
        self.assertEqual(second["call"]["tool"], "refresh_token")
        _, _, msgs = fake.calls[1]
        self.assertEqual(msgs[1]["role"], "assistant")
        self.assertEqual(
            [b.type for b in msgs[1]["content"]], ["thinking", "tool_use"]
        )  # unchanged, thinking kept
        result = msgs[2]["content"][0]
        self.assertEqual(result["tool_use_id"], msgs[1]["content"][1].id)
        self.assertTrue(result["is_error"])
        self.assertIn("refresh_token", result["content"])
        # earlier turns are never edited
        self.assertEqual(fake.calls[0][2][0], msgs[0])

    def test_host_action_escalation(self):
        fake = ScriptedModel()
        agent = ClaudeAgent(client=fake)
        first = agent.act(obs([]))
        action = agent.act(
            obs(
                [
                    {
                        "call": first["call"],
                        "text": "Failed. [HOST_ACTION: reauthenticate]",
                        "is_error": True,
                    }
                ]
            )
        )
        self.assertEqual(action, {"host_action": "reauthenticate"})

    def test_refusal_gives_up_and_is_recorded(self):
        agent = ClaudeAgent(client=ScriptedModel(refuse=True))
        self.assertEqual(agent.act(obs([])), {"stop": "give_up"})
        self.assertTrue(agent.episode_meta()["refused"])

    def test_reset_between_episodes(self):
        fake = ScriptedModel()
        agent = ClaudeAgent(client=fake)
        agent.act(obs([]))
        agent.reset()
        agent.act(obs([]))
        self.assertEqual(len(fake.calls[1][2]), 1)

    def test_rejects_tool_name_collision(self):
        agent = ClaudeAgent(client=ScriptedModel())
        o = obs([])
        o["tools"] = [*TOOLS, {"name": HOST_TOOL}]
        with self.assertRaises(ValueError):
            agent.act(o)
        o["tools"] = [*TOOLS, {"name": ASK_TOOL}]
        with self.assertRaises(ValueError):
            ClaudeAgent(client=ScriptedModel()).act(o)


@unittest.skipUnless((HERE.parents[1] / "dist" / "cli.js").exists(), "run `npm run build` first")
class HarnessWithClaudeAgentTest(unittest.TestCase):
    def test_full_run_and_fallback_accounting(self):
        from errorshield_verify.transform import transform_tasks

        tasks = load_tasks(HERE.parent / "tasks" / "sample_tasks.json")
        transforms = transform_tasks(tasks)
        agent = ClaudeAgent(client=ScriptedModel(fallback=True))
        eps = run_all(tasks, transforms, agent)
        s = summarize(tasks, transforms, eps, agent.name)
        self.assertEqual(s["episodes"], len(tasks) * 3)
        self.assertGreater(s["usage"]["api_calls"], 0)
        self.assertTrue(s["fallback_episodes"])  # every scripted tool call reported a fallback
        self.assertTrue(all("served_models" in e.agent_meta for e in eps))


if __name__ == "__main__":
    unittest.main()
