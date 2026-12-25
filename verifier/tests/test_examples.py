"""The starter tasks in examples/ must load and run, since users copy them for their own servers."""

import subprocess
import sys
from pathlib import Path

from errorshield_verify.tasks import load_tasks

HERE = Path(__file__).resolve().parent
STARTER = HERE.parents[1] / "examples" / "tasks" / "starter-tasks.json"


def test_starter_tasks_load():
    tasks = load_tasks(STARTER)
    assert {t.fault.kind for t in tasks} == {"auth_expired", "rate_limit", "host_action"}
    for t in tasks:
        names = {tool["name"] for tool in t.tools}
        assert {c.tool for c in t.goal} <= names
        assert t.fault.tool == t.goal[t.fault.at_step].tool


def test_starter_tasks_run_without_harm():
    out = subprocess.run(
        [sys.executable, "-m", "errorshield_verify", "run", str(STARTER), "--fail-on-harm"],
        cwd=HERE.parent,
        capture_output=True,
        text=True,
    )
    assert out.returncode == 0, out.stdout + out.stderr
    assert "False-rewrite harm (release blocker if non-empty): none" in out.stdout
