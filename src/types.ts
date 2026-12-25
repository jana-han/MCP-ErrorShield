/** Shared types for MCP-ErrorShield. */

/** The four human-oriented step categories of AC-001. */
export type PatternCategory = "terminal_command" | "config_change" | "web_page" | "bare_wait";

export const PATTERN_CATEGORIES: readonly PatternCategory[] = [
  "terminal_command",
  "config_change",
  "web_page",
  "bare_wait",
];

/**
 * Operating mode.
 * - observe: log what would happen, never modify (US-001).
 * - delete_only: strip detected human-oriented steps (the default, AC-003).
 * - rewrite_high_confidence: rewrite only when tool confidence >= high_confidence (0.9), else delete.
 * - rewrite_all: rewrite whenever tool confidence >= min_confidence (0.8), else delete.
 */
export type Mode = "observe" | "delete_only" | "rewrite_high_confidence" | "rewrite_all";

export const MODES: readonly Mode[] = [
  "observe",
  "delete_only",
  "rewrite_high_confidence",
  "rewrite_all",
];

/** Recovery context extracted from the error text (Section 6.1). */
export type ErrorContext = "retry" | "credential_set" | "auth_refresh" | "setup";

/** Host actions of Section 6.2. */
export type HostAction =
  | "reauthenticate"
  | "restart_server"
  | "set_environment"
  | "install_dependency"
  | "check_network"
  | "grant_permission";

/** Minimal view of an MCP tool definition (from tools/list). */
export interface ToolDef {
  name: string;
  description?: string;
  inputSchema?: {
    type?: string;
    properties?: Record<string, unknown>;
    required?: string[];
  };
  annotations?: {
    readOnlyHint?: boolean;
    destructiveHint?: boolean;
    idempotentHint?: boolean;
    openWorldHint?: boolean;
    title?: string;
  };
}

/** One detected human-oriented step inside an error message. */
export interface Detection {
  category: PatternCategory;
  /** Binary per AC-001: 1.0 when a high-confidence rule fired, 0.0 otherwise. */
  confidence: number;
  /** The exact span of the error text that holds the step (removed on deletion). */
  span: string;
  /** The rule that fired, for auditability. */
  rule: string;
}

export interface SignalScores {
  name_match: number;
  description_match: number;
  error_context_match: number;
  schema_match: number;
  metadata_match: number;
}

export interface ToolCandidate {
  tool: string;
  confidence: number;
  signals: SignalScores;
  requiredParams: number;
  listIndex: number;
}

export interface Selection {
  context: ErrorContext | null;
  /** Selected tool, or null when no tool is a confident, unambiguous match. */
  tool: string | null;
  confidence: number;
  /** Ranked candidates (best first), for reports and ground-truth analysis. */
  candidates: ToolCandidate[];
  /** Human-readable reasons (AC-002: record selection rationale). */
  rationale: string[];
  /** True when the top two were both >= threshold and could not be separated (tie rule 5). */
  ambiguous: boolean;
}

export type ProposedAction = "none" | "delete" | "rewrite_tool" | "host_action";

export interface TransformResult {
  /** The action that would be applied under rewrite_all (what the proxy proposes). */
  proposedAction: ProposedAction;
  /** The action actually applied under the effective mode. */
  appliedAction: ProposedAction;
  mode: Mode;
  original: string;
  /** Text after transformation (identical to original in observe mode or when nothing detected). */
  output: string;
  /** Text the deletion path would produce (always computed, for three-way comparison). */
  deleted: string;
  /** Text the rewrite path would produce (always computed, for three-way comparison). */
  rewritten: string;
  detections: Detection[];
  selection: Selection | null;
  hostAction: HostAction | null;
  /** Weak tool match (0.7–0.8) colliding with a host-action pattern (Section 6.2). */
  borderline: boolean;
  safety: string[];
}
