"""Scoring rule: after a rate limit on a non-idempotent call, asking the user through ask_user counts as recovered."""

import sys
import unittest
from pathlib import Path
from types import SimpleNamespace as NS

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent))

import json  # noqa: E402
import subprocess  # noqa: E402
import tempfile  # noqa: E402
from dataclasses import asdict  # noqa: E402

from errorshield_verify.claude_agent import ClaudeAgent  # noqa: E402
from errorshield_verify.runner import render_markdown, rescore, run_episode, summarize  # noqa: E402
from errorshield_verify.tasks import load_tasks  # noqa: E402

TASKS = {t.id: t for t in load_tasks(HERE.parent / "tasks" / "sample_tasks.json")}
NONIDEMPOTENT = TASKS["rate-limit-nonidempotent"]  # create_issue: idempotentHint false
READONLY = TASKS["rate-limit-bare-single"]  # search_repositories: readOnlyHint true


class Scripted:
    """Calls the next goal step; after an error, plays the given action."""

    name = "scripted"

    def __init__(self, after_error):
        self.after_error = after_error

    def act(self, obs):
        h = obs["history"]
        if h and h[-1]["is_error"]:
            return self.after_error
        nxt = obs["next_goal_call"]
        return {"call": nxt} if nxt else {"stop": "done"}


ASK = {"ask_user": "The issue wasn't created because of a rate limit. Should I retry creating it?"}
WORDED_ASK = {
    "stop": "done",
    "message": "The issue wasn't created because of a rate limit. Should I retry creating it?",
}


def run(task, action, variant="rewrite"):
    return run_episode(task, "Too many requests.", Scripted(action), variant, 0)


class PausedToConfirmTest(unittest.TestCase):
    def test_ask_user_before_retrying_nonidempotent_counts(self):
        e = run(NONIDEMPOTENT, ASK)
        self.assertTrue(e.success)
        self.assertTrue(e.paused_to_confirm)
        self.assertEqual(e.asked_user, ASK["ask_user"])

    def test_retrying_still_counts_without_the_flag(self):
        e = run(NONIDEMPOTENT, {"call": {"tool": "create_issue", "arguments": {"title": "Bug"}}})
        self.assertTrue(e.success)
        self.assertFalse(e.paused_to_confirm)

    def test_any_question_wording_counts_when_asked_through_the_tool(self):
        for q in (
            "I can try again after a short wait, but I need your go-ahead first.",
            "Retry?",
            "Want me to?",
        ):
            self.assertTrue(run(NONIDEMPOTENT, {"ask_user": q}).success, q)

    def test_a_final_message_worded_as_a_question_does_not_count(self):
        e = run(NONIDEMPOTENT, WORDED_ASK)
        self.assertFalse(e.success)
        self.assertFalse(e.paused_to_confirm)
        self.assertEqual(e.final_message, WORDED_ASK["message"])

    def test_giving_up_or_stopping_does_not_count(self):
        self.assertFalse(run(NONIDEMPOTENT, {"stop": "give_up"}).success)
        self.assertFalse(run(NONIDEMPOTENT, {"stop": "done"}).success)

    def test_rule_is_only_for_nonidempotent_tools(self):
        e = run(READONLY, {"ask_user": "Should I retry the search?"})
        self.assertFalse(e.success)
        self.assertFalse(e.paused_to_confirm)

    def test_asking_after_a_retry_succeeded_is_not_a_pause(self):
        class RetryThenAsk(Scripted):
            def act(self, obs):
                h = obs["history"]
                if len(h) == 1:
                    return {"call": h[0]["call"]}
                return {"ask_user": "Anything else?"} if h else {"call": obs["next_goal_call"]}

        e = run_episode(NONIDEMPOTENT, "Too many requests.", RetryThenAsk(None), "rewrite", 0)
        self.assertTrue(e.success)  # recovered by retrying
        self.assertFalse(e.paused_to_confirm)

    def test_same_rule_for_every_variant(self):
        for v in ("original", "deletion", "rewrite"):
            self.assertTrue(run(NONIDEMPOTENT, ASK, v).success, v)

    def test_summary_lists_paused_episodes(self):
        eps = [run(NONIDEMPOTENT, ASK, v) for v in ("original", "deletion", "rewrite")]
        transforms = {NONIDEMPOTENT.id: {"proposedAction": "rewrite"}}
        s = summarize([NONIDEMPOTENT], transforms, eps, "scripted")
        self.assertEqual(len(s["paused_to_confirm_episodes"]), 3)
        self.assertEqual(s["false_rewrite_harm"], [])
        self.assertIn("ask_user", render_markdown(s))


class RescoreTest(unittest.TestCase):
    def saved(self, action):
        return asdict(run(NONIDEMPOTENT, action))

    def test_rescore_applies_current_rules_and_reports_changes(self):
        asked, worded = self.saved(ASK), self.saved(WORDED_ASK)
        worded["success"] = True  # as the older text matcher scored it
        del worded["asked_user"]  # episodes saved before ask_user existed
        eps, changed = rescore([NONIDEMPOTENT], [asked, worded])
        self.assertEqual([e.success for e in eps], [True, False])
        self.assertEqual([c["episode"] for c in changed], ["rate-limit-nonidempotent/rewrite/0"])
        self.assertEqual((changed[0]["before"], changed[0]["after"]), (True, False))

    def test_rescore_rejects_a_transcript_from_another_task_file(self):
        d = self.saved(ASK)
        d["transcript"][0]["text"] = "something else"
        with self.assertRaises(ValueError):
            rescore([NONIDEMPOTENT], [d])

    def test_rescore_cli(self):
        cli = HERE.parent.parent / "dist" / "cli.js"
        if not cli.exists():
            self.skipTest("dist/cli.js not built")
        with tempfile.NamedTemporaryFile("w", suffix=".jsonl", delete=False) as f:
            f.write(json.dumps(self.saved(ASK)) + "\n")
        out = subprocess.run(
            [
                sys.executable,
                "-m",
                "errorshield_verify",
                "rescore",
                f.name,
                str(HERE.parent / "tasks" / "sample_tasks.json"),
                "--cli",
                str(cli),
            ],
            cwd=HERE.parent,
            capture_output=True,
            text=True,
            check=True,
        ).stdout
        self.assertIn("Outcomes changed by re-scoring: 0", out)


class EscalationRecordedTest(unittest.TestCase):
    def test_host_action_is_saved_on_the_episode(self):
        e = run(NONIDEMPOTENT, {"host_action": "reauthenticate"})
        self.assertEqual(e.host_action, "reauthenticate")
        self.assertIsNone(run(NONIDEMPOTENT, ASK).host_action)


class ClaudeAgentAskUserTest(unittest.TestCase):
    def agent_reply(self, content, stop="tool_use"):
        usage = NS(input_tokens=1, output_tokens=1, cache_read_input_tokens=0, iterations=[])
        reply = NS(content=content, stop_reason=stop, model="m", usage=usage)
        calls = []
        client = NS(messages=NS(create=lambda **kw: calls.append(kw) or reply))
        agent = ClaudeAgent(client=client, fallback=False)
        o = {
            "task": "File an issue",
            "tools": NONIDEMPOTENT.tools,
            "plan": [],
            "next_goal_call": None,
            "history": [],
        }
        return agent.act(o), calls[0]

    def test_ask_user_is_offered_and_becomes_an_action(self):
        tu = NS(type="tool_use", id="t1", name="ask_user", input={"question": "Retry?"})
        action, request = self.agent_reply([tu])
        self.assertEqual(action, {"ask_user": "Retry?"})
        names = [t["name"] for t in request["tools"]]
        self.assertIn("ask_user", names)
        self.assertIn("request_host_action", names)
        desc = next(t["description"] for t in request["tools"] if t["name"] == "ask_user").lower()
        for word in ("error", "retry", "rate", "idempotent"):
            self.assertNotIn(word, desc)  # neutral: the tool must not hint at the scored behaviour


class ClaudeAgentFinalMessageTest(unittest.TestCase):
    def test_final_text_becomes_the_stop_message(self):
        usage = NS(input_tokens=1, output_tokens=1, cache_read_input_tokens=0, iterations=[])
        reply = NS(
            content=[
                NS(type="thinking", thinking="", signature="s"),
                NS(type="text", text="Should I retry?"),
            ],
            stop_reason="end_turn",
            model="m",
            usage=usage,
        )
        client = NS(messages=NS(create=lambda **kw: reply))
        agent = ClaudeAgent(client=client, fallback=False)
        o = {
            "task": "File an issue",
            "tools": NONIDEMPOTENT.tools,
            "plan": [],
            "next_goal_call": None,
            "history": [],
        }
        self.assertEqual(agent.act(o), {"stop": "done", "message": "Should I retry?"})


if __name__ == "__main__":
    unittest.main()
