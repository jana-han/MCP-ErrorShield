/**
 * Rewriter: applies observe / delete / rewrite / host-action to a single error text.
 *
 * Decision order (rewrite modes):
 *   1. No high-confidence detection → leave untouched.
 *   2. Tool selected with confidence ≥ threshold, not destructive, not ambiguous → tool reference,
 *      unless it is only a retry of the failing call that the message makes conditional on a human step
 *      a host must take ("open this URL in your browser … then retry"): repeating the call cannot do
 *      that step, so the host action wins.
 *   3. Host-action pattern present → [HOST_ACTION: <action>].
 *   4. Otherwise → deletion.
 * Deletion is the default mode (AC-003). Observe never modifies anything (US-001).
 */
import type { Config } from "./config.js";
import { detect } from "./detector.js";
import { hostActionSignal, matchHostAction } from "./hostActions.js";
import { selectTool } from "./selector.js";
import type {
  Mode,
  PatternCategory,
  ProposedAction,
  Selection,
  ToolDef,
  TransformResult,
} from "./types.js";

const MODE_RANK: Record<Mode, number> = {
  observe: 0,
  delete_only: 1,
  rewrite_high_confidence: 2,
  rewrite_all: 3,
};

export interface TransformInput {
  errorText: string;
  failingTool?: string;
  tools: ToolDef[];
  /** Mode for this server (already resolved from state/config). */
  mode: Mode;
  /** Optional per-category modes; the most conservative mode among detected categories applies. */
  categoryModes?: Partial<Record<PatternCategory, Mode>>;
}

function extractDelay(text: string): string | null {
  const m = text.match(
    /\b(\d+(?:\.\d+)?)\s*(ms|milliseconds?|s|secs?|seconds?|m|mins?|minutes?)\b/i,
  );
  return m ? `${m[1]} ${m[2]}` : null;
}

function retrySentence(
  tool: ToolDef | undefined,
  name: string,
  delay: string | null,
): { text: string; safety: string } {
  const a = tool?.annotations;
  const wait = delay ? ` The server suggested waiting ${delay}.` : "";
  if (a?.readOnlyHint === true || a?.idempotentHint === true) {
    return {
      text: `Retry by calling \`${name}\` again with the same arguments.${wait}`,
      safety: "idempotent/read-only → retry instruction",
    };
  }
  if (a && (a.idempotentHint === false || a.destructiveHint === true)) {
    return {
      text: `Consider retrying \`${name}\` after a short delay; it is not marked idempotent, so confirm with the user first if repeating it could duplicate side effects.${wait}`,
      safety: "non-idempotent → softened retry language",
    };
  }
  return {
    text: `You may retry \`${name}\` after a short delay if repeating this call is safe.${wait}`,
    safety: "metadata absent → safer retry language only",
  };
}

function isSafeToRepeat(tool: ToolDef | undefined): boolean {
  return tool?.annotations?.readOnlyHint === true || tool?.annotations?.idempotentHint === true;
}

export function transform(input: TransformInput, cfg: Config): TransformResult {
  const { errorText, failingTool, tools } = input;
  const toolNames = tools.map((t) => t.name);
  const { detections, remainder } = detect(errorText, { toolNames });
  const safety: string[] = [];

  const base = (mode: Mode): TransformResult => ({
    proposedAction: "none",
    appliedAction: "none",
    mode,
    original: errorText,
    output: errorText,
    deleted: errorText,
    rewritten: errorText,
    detections,
    selection: null,
    hostAction: null,
    borderline: false,
    safety,
  });

  const confident = detections.filter((d) => d.confidence >= 0.8);
  if (!confident.length) return base(input.mode);

  // Effective mode: the most conservative across server mode and detected categories' modes.
  let mode = input.mode;
  for (const d of confident) {
    const m = input.categoryModes?.[d.category];
    if (m && MODE_RANK[m] < MODE_RANK[mode]) mode = m;
  }

  const deleted =
    remainder || (failingTool ? `The call to \`${failingTool}\` failed.` : "The tool call failed.");

  const contextHints = confident.some((d) => d.category === "bare_wait")
    ? { retry: ["<bare-wait step>"] }
    : {};
  let selection: Selection = selectTool({ errorText, failingTool, tools, contextHints }, cfg);
  const selectedDef = selection.tool ? tools.find((t) => t.name === selection.tool) : undefined;
  if (selectedDef?.annotations?.destructiveHint === true && selection.context !== "retry") {
    safety.push(`selected tool ${selectedDef.name} is destructive → excluded from rewrite`);
    selection = {
      ...selection,
      tool: null,
      rationale: [...selection.rationale, "destructive tool excluded (AC-005)"],
    };
  }

  const host = matchHostAction(errorText, cfg);
  // A retry of the same call can't perform a step only the host can (sign in, set a variable, run a
  // command). When the message pairs such a step with the retry, the host action goes first.
  const humanStep = confident.some((d) => d.category !== "bare_wait");
  if (
    host &&
    humanStep &&
    selection.tool &&
    selection.context === "retry" &&
    selection.tool === failingTool
  ) {
    safety.push(
      `retrying \`${failingTool}\` cannot do the human step the message asks for → host action ${host.action}`,
    );
    selection = {
      ...selection,
      tool: null,
      rationale: [...selection.rationale, `plain retry superseded by host action ${host.action}`],
    };
  }
  const min = cfg.tool_selection.min_confidence;
  const borderline =
    !!host &&
    selection.confidence >= cfg.tool_selection.borderline_floor &&
    selection.confidence < min;

  let proposed: ProposedAction;
  let rewritten: string;
  if (selection.tool) {
    proposed = "rewrite_tool";
    const def = tools.find((t) => t.name === selection.tool);
    if (selection.context === "retry") {
      const r = retrySentence(def, selection.tool, extractDelay(errorText));
      safety.push(r.safety);
      rewritten = `${deleted} ${r.text}`;
    } else {
      const failingDef = failingTool ? tools.find((t) => t.name === failingTool) : undefined;
      const then =
        failingTool && failingTool !== selection.tool && isSafeToRepeat(failingDef)
          ? `, then retry \`${failingTool}\``
          : "";
      rewritten = `${deleted} To recover, call the \`${selection.tool}\` tool${then}.`;
    }
  } else if (host) {
    proposed = "host_action";
    rewritten = `${deleted} ${hostActionSignal(host.action)}`;
  } else {
    proposed = "delete";
    rewritten = deleted;
  }

  let applied: ProposedAction;
  let output: string;
  switch (mode) {
    case "observe":
      applied = "none";
      output = errorText;
      break;
    case "delete_only":
      applied = "delete";
      output = deleted;
      break;
    case "rewrite_high_confidence":
      if (
        proposed === "rewrite_tool" &&
        selection.confidence < cfg.tool_selection.high_confidence
      ) {
        applied = "delete";
        output = deleted;
        safety.push(
          `confidence ${selection.confidence.toFixed(2)} < high_confidence ${cfg.tool_selection.high_confidence} → deleted`,
        );
      } else {
        applied = proposed;
        output = rewritten;
      }
      break;
    case "rewrite_all":
      applied = proposed;
      output = rewritten;
      break;
  }

  return {
    proposedAction: proposed,
    appliedAction: applied,
    mode,
    original: errorText,
    output,
    deleted,
    rewritten,
    detections,
    selection,
    hostAction: host?.action ?? null,
    borderline,
    safety,
  };
}
