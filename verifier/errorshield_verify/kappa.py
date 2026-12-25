"""Cohen's kappa for the labeling rubric (docs/labeling-rubric.md, target >= 0.8)."""

from __future__ import annotations

import json
from collections import Counter
from pathlib import Path


def _norm(label: object) -> str:
    """A case's label as one categorical value: 'NO_TOOL' or the sorted acceptable-tool set."""
    if label == "NO_TOOL":
        return "NO_TOOL"
    if label is None:
        raise ValueError("unlabeled case (label is null)")
    if isinstance(label, str):
        return label
    return "|".join(sorted(str(x) for x in label))  # type: ignore[union-attr]


def cohens_kappa(a: list[object], b: list[object]) -> float:
    if len(a) != len(b) or not a:
        raise ValueError("annotations must be non-empty and the same length")
    a2, b2 = [_norm(x) for x in a], [_norm(x) for x in b]
    n = len(a2)
    po = sum(x == y for x, y in zip(a2, b2)) / n
    ca, cb = Counter(a2), Counter(b2)
    pe = sum(ca[k] * cb.get(k, 0) for k in ca) / (n * n)
    if pe == 1:
        return 1.0
    return (po - pe) / (1 - pe)


def kappa_from_files(path_a: str | Path, path_b: str | Path) -> dict[str, object]:
    """Each file: JSONL of {"id": ..., "label": [...] | "NO_TOOL"}; lines starting with // are comments.
    Only ids labeled in both files are compared. A null label means "not labeled yet": it is skipped and
    counted, never read as NO_TOOL, which would inflate agreement."""

    def load(p: str | Path) -> dict[str, object]:
        lines = (
            s
            for s in Path(p).read_text().splitlines()
            if s.strip() and not s.strip().startswith("//")
        )
        return {d["id"]: d["label"] for d in (json.loads(s) for s in lines)}

    la, lb = load(path_a), load(path_b)
    both = set(la) & set(lb)
    ids = sorted(i for i in both if la[i] is not None and lb[i] is not None)
    unlabeled = len(both) - len(ids)
    if not ids:
        raise ValueError(
            f"no case is labeled in both files yet ({unlabeled} still null in one or both): nothing to compare"
        )
    k = cohens_kappa([la[i] for i in ids], [lb[i] for i in ids])
    disagreements = [i for i in ids if _norm(la[i]) != _norm(lb[i])]
    return {
        "cases": len(ids),
        "unlabeled": unlabeled,
        "kappa": round(k, 4),
        "meets_target": k >= 0.8,
        "disagreements": disagreements,
    }
