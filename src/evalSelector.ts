/**
 * `eval-selector`: tool-selection precision against a labeled ground-truth set (AC-010, AC-002),
 * plus schema-match noise tracking (Section 6.1: "track its contribution to correct vs. incorrect
 * selections").
 *
 * Case format (JSONL, one per line):
 *   { "id": "gh-001", "server": "github", "error_text": "...", "failing_tool": "search_code",
 *     "tools": [...] | "tools_file": "tools/github.json",
 *     "label": ["refresh_token"] | "NO_TOOL" }
 * A list label means every listed tool is acceptable (rubric §ties).
 */
import { readFileSync } from "node:fs";
import { dirname, resolve } from "node:path";
import type { Config } from "./config.js";
import { transform } from "./rewriter.js";
import type { ToolDef } from "./types.js";

export interface GroundTruthCase {
  id: string;
  server?: string;
  error_text: string;
  failing_tool?: string;
  tools?: ToolDef[];
  tools_file?: string;
  label: string[] | "NO_TOOL";
}

export type Outcome =
  "correct_tool" | "wrong_tool" | "abstained" | "correct_no_tool" | "false_tool" | "not_detected";

export interface CaseResult {
  id: string;
  server?: string;
  label: string[] | "NO_TOOL";
  selected: string | null;
  action: string;
  confidence: number;
  outcome: Outcome;
  schemaScore: number | null;
  outcomeWithoutSchema: Outcome;
  borderline: boolean;
}

export interface EvalResult {
  cases: CaseResult[];
  /** correct tool selections / all tool selections (target ≥ 0.90). */
  precision: number | null;
  /** tool-labeled cases where the selector emitted a correct tool. */
  coverage: number | null;
  noToolAccuracy: number | null;
  falseRewrites: number;
  counts: Record<Outcome, number>;
  schema: {
    meanOnCorrect: number | null;
    meanOnIncorrect: number | null;
    helped: number;
    hurt: number;
    recommendation: string;
  };
}

function readJsonl<T>(path: string): Array<{ value: T; line: number }> {
  return readFileSync(path, "utf8")
    .split("\n")
    .map((l, i) => ({ l: l.trim(), line: i + 1 }))
    .filter(({ l }) => l && !l.startsWith("//"))
    .map(({ l, line }) => ({ value: JSON.parse(l) as T, line }));
}

/**
 * Load cases. With `labelsPath` (adjudicated `{"id","label"}` lines, e.g. after two annotators agreed),
 * labels come from that file instead, so exported cases stay exactly as exported. Cases without a label
 * there are skipped and counted in `unlabeled`.
 */
export function loadGroundTruth(
  path: string,
  labelsPath?: string,
): GroundTruthCase[] & { unlabeled?: number } {
  const base = dirname(path);
  const labels = labelsPath
    ? new Map(
        readJsonl<{ id: string; label: GroundTruthCase["label"] | null }>(labelsPath).map(
          ({ value }) => [value.id, value.label],
        ),
      )
    : undefined;
  let unlabeled = 0;
  const cases = readJsonl<GroundTruthCase>(path)
    .filter(({ value }) => {
      if (!labels) return true;
      const l = labels.get(value.id);
      if (l === undefined || l === null) {
        unlabeled++;
        return false;
      }
      value.label = l;
      return true;
    })
    .map(({ value: c, line }) => {
      if (!c.id || !c.error_text || !c.label)
        throw new Error(`${path}:${line}: case needs id, error_text and label`);
      if (!c.tools && c.tools_file)
        c.tools = JSON.parse(readFileSync(resolve(base, c.tools_file), "utf8")) as ToolDef[];
      const t = c.tools as unknown;
      if (
        t &&
        !Array.isArray(t) &&
        typeof t === "object" &&
        Array.isArray((t as { tools?: unknown }).tools)
      ) {
        c.tools = (t as { tools: ToolDef[] }).tools; // accept a raw tools/list result
      }
      return c;
    });
  return Object.assign(cases, labels ? { unlabeled } : {});
}

function classify(
  c: GroundTruthCase,
  cfg: Config,
): {
  outcome: Outcome;
  selected: string | null;
  action: string;
  confidence: number;
  schema: number | null;
  borderline: boolean;
} {
  const r = transform(
    {
      errorText: c.error_text,
      failingTool: c.failing_tool,
      tools: c.tools ?? [],
      mode: "rewrite_all",
    },
    cfg,
  );
  const selected = r.proposedAction === "rewrite_tool" ? (r.selection?.tool ?? null) : null;
  const top = r.selection?.candidates.find(
    (x) => x.tool === (selected ?? r.selection?.candidates[0]?.tool),
  );
  const schema = top ? top.signals.schema_match : null;
  let outcome: Outcome;
  if (!r.detections.length) outcome = "not_detected";
  else if (c.label === "NO_TOOL") outcome = selected ? "false_tool" : "correct_no_tool";
  else if (!selected) outcome = "abstained";
  else outcome = c.label.includes(selected) ? "correct_tool" : "wrong_tool";
  return {
    outcome,
    selected,
    action: r.proposedAction,
    confidence: r.selection?.confidence ?? 0,
    schema,
    borderline: r.borderline,
  };
}

const mean = (xs: number[]) =>
  xs.length ? Math.round((xs.reduce((a, b) => a + b, 0) / xs.length) * 1000) / 1000 : null;

export function evaluate(cases: GroundTruthCase[], cfg: Config): EvalResult {
  const noSchema: Config = {
    ...cfg,
    tool_selection: {
      ...cfg.tool_selection,
      schema_match: { ...cfg.tool_selection.schema_match, enabled: false },
    },
  };
  const results: CaseResult[] = cases.map((c) => {
    const a = classify(c, cfg);
    const b = classify(c, noSchema);
    return {
      id: c.id,
      server: c.server,
      label: c.label,
      selected: a.selected,
      action: a.action,
      confidence: a.confidence,
      outcome: a.outcome,
      schemaScore: a.schema,
      outcomeWithoutSchema: b.outcome,
      borderline: a.borderline,
    };
  });
  const counts = {
    correct_tool: 0,
    wrong_tool: 0,
    abstained: 0,
    correct_no_tool: 0,
    false_tool: 0,
    not_detected: 0,
  } as Record<Outcome, number>;
  for (const r of results) counts[r.outcome]++;
  const emitted = counts.correct_tool + counts.wrong_tool + counts.false_tool;
  const toolLabeled = results.filter(
    (r) => r.label !== "NO_TOOL" && r.outcome !== "not_detected",
  ).length;
  const noToolLabeled = results.filter(
    (r) => r.label === "NO_TOOL" && r.outcome !== "not_detected",
  ).length;
  const good = (o: Outcome) => o === "correct_tool" || o === "correct_no_tool" || o === "abstained";
  const bad = (o: Outcome) => o === "wrong_tool" || o === "false_tool";
  const helped = results.filter((r) => good(r.outcome) && bad(r.outcomeWithoutSchema)).length;
  const hurt = results.filter((r) => bad(r.outcome) && good(r.outcomeWithoutSchema)).length;
  const onCorrect = mean(
    results
      .filter((r) => r.outcome === "correct_tool" && r.schemaScore !== null)
      .map((r) => r.schemaScore!),
  );
  const onIncorrect = mean(
    results.filter((r) => bad(r.outcome) && r.schemaScore !== null).map((r) => r.schemaScore!),
  );
  let recommendation = "keep schema_match at its current weight";
  if (hurt > helped)
    recommendation = `schema_match flipped ${hurt} selections to wrong vs ${helped} to right: down-weight to ${cfg.tool_selection.schema_match.downweight_if_noisy} or set schema_match.enabled: false`;
  else if (onIncorrect !== null && onCorrect !== null && onIncorrect > onCorrect)
    recommendation =
      "schema_match scores higher on incorrect selections than correct ones: watch it, consider down-weighting";
  return {
    cases: results,
    precision: emitted ? counts.correct_tool / emitted : null,
    coverage: toolLabeled ? counts.correct_tool / toolLabeled : null,
    noToolAccuracy: noToolLabeled ? counts.correct_no_tool / noToolLabeled : null,
    falseRewrites: counts.wrong_tool + counts.false_tool,
    counts,
    schema: {
      meanOnCorrect: onCorrect,
      meanOnIncorrect: onIncorrect,
      helped,
      hurt,
      recommendation,
    },
  };
}
