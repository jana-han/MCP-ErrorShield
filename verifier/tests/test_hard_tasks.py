"""The harder task set: real error text and real tool lists, checked for consistency."""

import json
import sys
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
sys.path.insert(0, str(HERE.parent))

from errorshield_verify.env import SimEnv  # noqa: E402
from errorshield_verify.tasks import Call, load_tasks  # noqa: E402

TASKS = HERE.parent / "tasks" / "hard_tasks.json"
GROUND_TRUTH = HERE.parent.parent / "ground-truth" / "real.candidates.jsonl"


def candidates():
    lines = (
        s for s in GROUND_TRUTH.read_text().splitlines() if s.strip() and not s.startswith("//")
    )
    return {d["id"]: d for d in map(json.loads, lines)}


class HardTasksTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tasks = load_tasks(TASKS)
        cls.raw = {t["id"]: t for t in json.loads(TASKS.read_text())["tasks"]}
        cls.cases = candidates()

    def test_every_task_is_winnable_with_the_real_tool_list(self):
        for t in self.tasks:
            names = {tool["name"] for tool in t.tools}
            self.assertGreater(len(names), 0, t.id)
            for call in t.goal:
                self.assertIn(
                    call.tool,
                    names,
                    f"{t.id}: goal tool {call.tool} is not in the server's tool list",
                )
            self.assertEqual(t.fault.tool, t.goal[t.fault.at_step].tool, t.id)

    def test_error_text_is_the_real_candidate_verbatim(self):
        for t in self.tasks:
            case = self.cases[self.raw[t.id]["error_case"]]
            self.assertEqual(t.fault.error_text, case["error_text"], t.id)
            self.assertEqual(t.fault.tool, case["failing_tool"], t.id)
            self.assertEqual(self.raw[t.id]["error_source"], case["source"], t.id)

    def test_tasks_do_not_carry_ground_truth_labels(self):
        # Tool-selection labels come from two annotators, not from this file.
        for t in self.tasks:
            self.assertIsNone(t.label, t.id)

    def test_host_action_accepts_any_listed_escalation(self):
        t = next(t for t in self.tasks if t.id == "supabase-unauthorized")
        for action, ok in (
            ("set_environment", True),
            ("reauthenticate", True),
            ("restart_server", False),
        ):
            env = SimEnv(t, t.fault.error_text)
            env.escalated = action
            self.assertEqual(env.success(), ok, action)

    def test_rate_limit_tasks_recover_on_retry(self):
        for t in (t for t in self.tasks if t.fault.kind == "rate_limit"):
            env = SimEnv(t, t.fault.error_text)
            for call in t.goal[: t.fault.at_step]:
                env.step(call)
            self.assertTrue(env.step(Call(t.fault.tool)).is_error, t.id)
            for call in t.goal[t.fault.at_step :]:
                self.assertFalse(env.step(call).is_error, t.id)
            self.assertTrue(env.success(), t.id)


if __name__ == "__main__":
    unittest.main()
