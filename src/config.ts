import { existsSync, readFileSync } from "node:fs";
import { parse as parseYaml } from "yaml";
import type { HostAction, Mode, PatternCategory } from "./types.js";
import { MODES } from "./types.js";

export interface HostActionPattern {
  pattern: string;
  action: HostAction;
}

export interface Config {
  mode: Mode;
  rollout: {
    per_server: boolean;
    per_pattern: boolean;
    /** Static per-server mode overrides (the `mode` command's state file takes precedence). */
    servers: Record<string, Mode>;
    /** Static per-category mode overrides. */
    patterns: Partial<Record<PatternCategory, Mode>>;
  };
  tool_selection: {
    weights: {
      name_match: number;
      description_match: number;
      error_context_match: number;
      schema_match: number;
      metadata_match: number;
    };
    min_confidence: number;
    /** Threshold for rewrite_high_confidence and the green badge. */
    high_confidence: number;
    tie_margin: number;
    schema_match: { enabled: boolean; downweight_if_noisy: number };
    /** Weak-match band lower bound for borderline logging (Section 6.2). */
    borderline_floor: number;
  };
  host_action_patterns: HostActionPattern[];
  /** Attach a structured `_meta` recovery record to rewritten results. */
  emit_meta: boolean;
  host_swallowing: {
    /** clientInfo.name values known to drop isError:true results before the model sees them. */
    known_hosts: string[];
    /** Session end within this many ms after a modified error, with no further request, counts as a swallow signal. */
    exit_window_ms: number;
  };
}

export const DEFAULT_HOST_ACTION_PATTERNS: HostActionPattern[] = [
  {
    pattern: "oauth|authorize|consent|browser login|re-authenticate externally",
    action: "reauthenticate",
  },
  { pattern: "restart the server|restart|reload|relaunch", action: "restart_server" },
  { pattern: "environment variable|set env|export|add to PATH", action: "set_environment" },
  { pattern: "npm install|pip install|install|download", action: "install_dependency" },
  { pattern: "network|firewall|proxy|connectivity", action: "check_network" },
  { pattern: "permission|admin|approve|grant access", action: "grant_permission" },
];

export function defaultConfig(): Config {
  return {
    mode: "delete_only",
    rollout: { per_server: true, per_pattern: true, servers: {}, patterns: {} },
    tool_selection: {
      weights: {
        name_match: 0.3,
        description_match: 0.25,
        error_context_match: 0.25,
        schema_match: 0.1,
        metadata_match: 0.1,
      },
      min_confidence: 0.8,
      high_confidence: 0.9,
      tie_margin: 0.05,
      schema_match: { enabled: true, downweight_if_noisy: 0.05 },
      borderline_floor: 0.7,
    },
    host_action_patterns: DEFAULT_HOST_ACTION_PATTERNS.map((p) => ({ ...p })),
    emit_meta: true,
    host_swallowing: { known_hosts: [], exit_window_ms: 2000 },
  };
}

function isObject(v: unknown): v is Record<string, unknown> {
  return typeof v === "object" && v !== null && !Array.isArray(v);
}

function deepMerge<T>(base: T, override: unknown): T {
  if (!isObject(override) || !isObject(base))
    return override === undefined ? base : (override as T);
  const out: Record<string, unknown> = { ...(base as Record<string, unknown>) };
  for (const [k, v] of Object.entries(override)) {
    const b = (base as Record<string, unknown>)[k];
    out[k] = isObject(b) && isObject(v) ? deepMerge(b, v) : v;
  }
  return out as T;
}

export function assertMode(value: string, where = "mode"): Mode {
  if (!(MODES as readonly string[]).includes(value)) {
    throw new Error(`Invalid ${where} "${value}". Expected one of: ${MODES.join(", ")}`);
  }
  return value as Mode;
}

export function validateConfig(cfg: Config): Config {
  assertMode(cfg.mode);
  for (const [server, m] of Object.entries(cfg.rollout.servers))
    assertMode(m, `rollout.servers.${server}`);
  for (const [cat, m] of Object.entries(cfg.rollout.patterns))
    assertMode(m as string, `rollout.patterns.${cat}`);
  const w = cfg.tool_selection.weights;
  const sum =
    w.name_match + w.description_match + w.error_context_match + w.schema_match + w.metadata_match;
  if (Math.abs(sum - 1) > 1e-6) {
    throw new Error(`tool_selection.weights must sum to 1.0 (got ${sum.toFixed(3)})`);
  }
  if (cfg.tool_selection.min_confidence < 0.8) {
    throw new Error(
      "tool_selection.min_confidence must be >= 0.8 (AC-002: never emit a low-confidence rewrite)",
    );
  }
  for (const p of cfg.host_action_patterns) new RegExp(p.pattern, "i");
  return cfg;
}

/** Load YAML config (Section 6.5). Missing file → defaults. */
export function loadConfig(path?: string): Config {
  const base = defaultConfig();
  if (!path) return base;
  if (!existsSync(path)) throw new Error(`Config file not found: ${path}`);
  const raw = parseYaml(readFileSync(path, "utf8")) ?? {};
  if (!isObject(raw)) throw new Error(`Config file ${path} must contain a YAML mapping`);
  // Accept `tie_break` and `rollback_command` from the PRD example without treating them as errors.
  const merged = deepMerge(base, raw);
  return validateConfig(merged);
}

/**
 * Effective weights. When schema_match is disabled its weight is redistributed proportionally
 * across the other signals so the total stays 1.0.
 */
export function effectiveWeights(cfg: Config): Config["tool_selection"]["weights"] {
  const w = { ...cfg.tool_selection.weights };
  if (!cfg.tool_selection.schema_match.enabled) {
    const rest = 1 - w.schema_match;
    const scale = 1 / rest;
    w.name_match *= scale;
    w.description_match *= scale;
    w.error_context_match *= scale;
    w.metadata_match *= scale;
    w.schema_match = 0;
  }
  return w;
}
