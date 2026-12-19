"""Three-way verification harness for MCP-ErrorShield (PRD v6, Section 6.6 / US-004).

Compares task recovery when an agent sees the ORIGINAL error text, the DELETION output and the
REWRITE output. Applies the pivot rule: rewriting may only become the default if it beats deletion
by >= 10 percentage points; any task where rewriting recovers worse than the original is a
false-rewrite harm (release blocker, AC-004).
"""

VARIANTS = ("original", "deletion", "rewrite")
PIVOT_PP = 10.0
