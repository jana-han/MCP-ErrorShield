import json
import subprocess
import sys
import unittest
from pathlib import Path

HERE = Path(__file__).resolve().parent
ROOT = HERE.parents[1]
sys.path.insert(0, str(HERE.parent))

from errorshield_verify.agents import MockAgent  # noqa: E402
from errorshield_verify.kappa import cohens_kappa  # noqa: E402
from errorshield_verify.runner import run_all, summarize  # noqa: E402
from errorshield_verify.tasks import load_tasks  # noqa: E402
from errorshield_verify.transform import transform_tasks  # noqa: E402

TASKS = HERE.parent / "tasks" / "sample_tasks.json"


class KappaTest(unittest.TestCase):
    def test_perfect_agreement(self):
        self.assertEqual(cohens_kappa([["a"], "NO_TOOL", ["b"]], [["a"], "NO_TOOL", ["b"]]), 1.0)

    def test_tie_sets_are_order_insensitive(self):
        self.assertEqual(cohens_kappa([["a", "b"], ["c"]], [["b", "a"], ["c"]]), 1.0)

    def test_known_value(self):
        a = ["x", "x", "y", "y", "x", "y", "x", "x", "y", "y"]
        b = ["x", "y", "y", "y", "x", "y", "x", "x", "x", "y"]
        # po = 0.8, pe = 0.5 → kappa = 0.6
        self.assertAlmostEqual(cohens_kappa(a, b), 0.6)

    def test_files_skip_comments_and_unlabeled_cases(self):
        import tempfile

        from errorshield_verify.kappa import kappa_from_files

        d = Path(tempfile.mkdtemp())
        head = "// copied from observed.labels-template.jsonl\n"
        (d / "a.jsonl").write_text(
            head
            + '{"id": "s-001", "label": ["t"]}\n{"id": "s-002", "label": null}\n{"id": "s-003", "label": "NO_TOOL"}\n'
        )
        (d / "b.jsonl").write_text(
            head
            + '{"id": "s-001", "label": ["t"]}\n{"id": "s-002", "label": "NO_TOOL"}\n{"id": "s-003", "label": "NO_TOOL"}\n'
        )
        r = kappa_from_files(d / "a.jsonl", d / "b.jsonl")
        # s-002 is not labeled by annotator a: skipped, never read as NO_TOOL agreement
        self.assertEqual((r["cases"], r["unlabeled"], r["kappa"]), (2, 1, 1.0))

    def test_blank_sheets_give_a_clear_error_not_a_traceback(self):
        import tempfile

        d = Path(tempfile.mkdtemp())
        for name in ("a.jsonl", "b.jsonl"):
            (d / name).write_text(
                '{"id": "s-001", "label": null}\n{"id": "s-002", "label": null}\n'
            )
        r = subprocess.run(
            [
                sys.executable,
                "-m",
                "errorshield_verify",
                "kappa",
                str(d / "a.jsonl"),
                str(d / "b.jsonl"),
            ],
            capture_output=True,
            text=True,
            cwd=Path(__file__).resolve().parents[1],
        )
        self.assertEqual(r.returncode, 2)
        self.assertIn("no case is labeled in both files yet (2 still null", r.stderr)
        self.assertNotIn("Traceback", r.stderr)


@unittest.skipUnless((ROOT / "dist" / "cli.js").exists(), "run `npm run build` first")
class HarnessTest(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        cls.tasks = load_tasks(TASKS)
        cls.transforms = transform_tasks(cls.tasks)

    def test_variants_differ_where_steps_detected(self):
        tr = self.transforms["auth-expired-terminal-single"]
        self.assertEqual(tr["deleted"], "Token expired.")
        self.assertIn("refresh_token", tr["rewritten"])
        self.assertIn(
            "[HOST_ACTION: reauthenticate]", self.transforms["oauth-host-action"]["rewritten"]
        )

    def test_summary_shape_and_pivot_rule(self):
        eps = run_all(self.tasks, self.transforms, MockAgent())
        s = summarize(self.tasks, self.transforms, eps, "mock-literal")
        self.assertEqual(s["episodes"], len(self.tasks) * 3)
        for v in ("original", "deletion", "rewrite"):
            self.assertIsNotNone(s["recovery"][v])
        self.assertIn(s["recommended_default"], ("delete_only", "rewrite_high_confidence"))
        if s["false_rewrite_harm"]:
            self.assertEqual(s["recommended_default"], "delete_only")

    def test_cli_runs(self):
        out = subprocess.run(
            [sys.executable, "-m", "errorshield_verify", "run", str(TASKS), "--format", "json"],
            cwd=HERE.parent,
            capture_output=True,
            text=True,
            check=True,
        )
        self.assertIn("recovery", json.loads(out.stdout))


if __name__ == "__main__":
    unittest.main()
