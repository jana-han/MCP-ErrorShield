"""Produce the deletion and rewrite variants by calling the TypeScript rewriter (`mcp-rewriter transform`)."""

from __future__ import annotations

import json
import os
import subprocess
from pathlib import Path
from typing import Any

from .tasks import Task

REPO_ROOT = Path(__file__).resolve().parents[2]
DEFAULT_CLI = REPO_ROOT / "dist" / "cli.js"


def transform_tasks(
    tasks: list[Task], cli: str | os.PathLike[str] | None = None, config: str | None = None
) -> dict[str, dict[str, Any]]:
    """Return {task_id: TransformResult} computed in one batch call (mode rewrite_all → `rewritten` is the rewrite path)."""
    cli_path = Path(cli) if cli else DEFAULT_CLI
    if not cli_path.exists():
        raise FileNotFoundError(f"{cli_path} not found — run `npm run build` in {REPO_ROOT}")
    payload = [
        {
            "errorText": t.fault.error_text,
            "failingTool": t.fault.tool,
            "tools": t.tools,
            "mode": "rewrite_all",
        }
        for t in tasks
    ]
    cmd = ["node", str(cli_path), "transform"] + (["--config", config] if config else [])
    out = subprocess.run(cmd, input=json.dumps(payload), capture_output=True, text=True, check=True)  # noqa: S603 -- our own CLI, args as a list
    results = json.loads(out.stdout)
    return {t.id: r for t, r in zip(tasks, results)}


def variant_text(result: dict[str, Any], variant: str) -> str:
    if variant == "original":
        return result["original"]
    if variant == "deletion":
        return result["deleted"]
    if variant == "rewrite":
        return result["rewritten"]
    raise ValueError(variant)
