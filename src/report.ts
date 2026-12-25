/**
 * Observe report: per-pattern tool-selection confidence, aggregate per-server confidence and a
 * "safe to enable" badge (US-001, AC-007).
 *
 * Badge rules (PRD US-001), applied to the patterns where a tool is "in play" — the proposed action
 * was a tool rewrite, or the best candidate was a near miss (≥ borderline_floor, default 0.7):
 *   green  = every such pattern ≥ 0.9
 *   yellow = some in [0.8, 0.9)
 *   red    = some < 0.8 (a near miss), or an ambiguous tie between confident tools
 * Patterns that resolve to deletion or a host action with no tool in play cannot produce a wrong
 * tool reference, so they do not lower the badge; they are listed separately.
 */
import type { Config } from "./config.js";
import type { DetectionEvent, ShieldEvent, WarningEvent } from "./events.js";
import { SWALLOW_WARNING } from "./events.js";
import type { Mode } from "./types.js";

export type Badge = "green" | "yellow" | "red";

export interface PatternSummary {
  key: string; // category:context
  category: string;
  context: string;
  count: number;
  proposed: Record<string, number>;
  /** Min selection confidence across events where a tool was in play; null if none. */
  confidence: number | null;
  tools: string[];
  ambiguous: number;
  borderline: number;
  example: { original: string; deleted: string; rewritten: string; tool: string };
}

export interface ServerSummary {
  server: string;
  detections: number;
  tools: number;
  patterns: PatternSummary[];
  toolPatterns: number;
  aggregateConfidence: number | null;
  badge: Badge;
  recommendation: Mode;
  recommendationText: string;
  borderlineCases: DetectionEvent[];
  warnings: string[];
  medianLatencyMs: number;
  p95LatencyMs: number;
  firstSeen: string;
  lastSeen: string;
}

function toolInPlay(e: DetectionEvent, cfg: Config): boolean {
  return (
    e.proposedAction === "rewrite_tool" ||
    e.ambiguous ||
    (e.topCandidate !== null && e.confidence >= cfg.tool_selection.borderline_floor)
  );
}

function percentile(xs: number[], p: number): number {
  if (!xs.length) return 0;
  const s = [...xs].sort((a, b) => a - b);
  return s[Math.min(s.length - 1, Math.floor((p / 100) * s.length))]!;
}

export function badgeFor(confidences: number[], ambiguous: boolean, cfg: Config): Badge {
  if (ambiguous) return "red";
  if (confidences.some((c) => c < cfg.tool_selection.min_confidence)) return "red";
  if (confidences.some((c) => c < cfg.tool_selection.high_confidence)) return "yellow";
  return "green";
}

export function summarizeServer(server: string, events: ShieldEvent[], cfg: Config): ServerSummary {
  const det = events.filter(
    (e): e is DetectionEvent => e.type === "detection" && e.server === server,
  );
  const warnings = [
    ...new Set(
      events
        .filter((e): e is WarningEvent => e.type === "warning" && e.server === server)
        .map((w) => `${w.message} (${w.reason}${w.client ? `, client ${w.client}` : ""})`),
    ),
  ];
  const byKey = new Map<string, DetectionEvent[]>();
  for (const e of det) {
    for (const cat of new Set(e.categories)) {
      const key = `${cat}:${e.context ?? "none"}`;
      (byKey.get(key) ?? byKey.set(key, []).get(key)!).push(e);
    }
  }
  const patterns: PatternSummary[] = [...byKey.entries()]
    .map(([key, evs]) => {
      const [category, context] = key.split(":") as [string, string];
      const inPlay = evs.filter((e) => toolInPlay(e, cfg));
      const proposed: Record<string, number> = {};
      for (const e of evs) proposed[e.proposedAction] = (proposed[e.proposedAction] ?? 0) + 1;
      const ex = evs.find((e) => e.proposedAction === "rewrite_tool") ?? evs[0]!;
      return {
        key,
        category,
        context,
        count: evs.length,
        proposed,
        confidence: inPlay.length ? Math.min(...inPlay.map((e) => e.confidence)) : null,
        tools: [
          ...new Set(
            inPlay.map((e) => e.selectedTool ?? e.topCandidate).filter((t): t is string => !!t),
          ),
        ],
        ambiguous: evs.filter((e) => e.ambiguous).length,
        borderline: evs.filter((e) => e.borderline).length,
        example: {
          original: ex.original,
          deleted: ex.deleted,
          rewritten: ex.rewritten,
          tool: ex.tool,
        },
      };
    })
    .sort((a, b) => b.count - a.count);

  const toolConf = patterns.map((p) => p.confidence).filter((c): c is number => c !== null);
  const anyAmbiguous = patterns.some((p) => p.ambiguous > 0);
  const badge = badgeFor(toolConf, anyAmbiguous, cfg);
  const aggregate = toolConf.length
    ? Math.round((toolConf.reduce((a, b) => a + b, 0) / toolConf.length) * 1000) / 1000
    : null;

  let recommendation: Mode;
  let recommendationText: string;
  if (!det.length) {
    recommendation = "observe";
    recommendationText = "No human-oriented error steps observed yet — keep observing.";
  } else if (badge === "green" && toolConf.length) {
    recommendation = "rewrite_high_confidence";
    recommendationText =
      "Safe to enable: every tool reference scored ≥ 0.9. Start with rewrite_high_confidence; delete_only remains the conservative choice until `verify` shows rewrite beats deletion by ≥ 10pp.";
  } else if (badge === "green") {
    recommendation = "delete_only";
    recommendationText =
      "Safe to enable delete_only: no pattern needs a tool reference (deletion / host-action only).";
  } else if (badge === "yellow") {
    recommendation = "delete_only";
    recommendationText =
      "Safe to enable delete_only. rewrite_high_confidence is acceptable: patterns scoring 0.8–0.9 will be deleted rather than rewritten.";
  } else {
    recommendation = "delete_only";
    recommendationText =
      "Enable delete_only only. Tool selection is uncertain for this server (near-miss or ambiguous candidates) — do not enable rewriting.";
  }
  if (warnings.length) recommendationText += ` Warning: ${SWALLOW_WARNING}`;

  const lat = det.map((e) => e.latencyMs);
  const tools = new Set(det.map((e) => e.tool));
  return {
    server,
    detections: det.length,
    tools: tools.size,
    patterns,
    toolPatterns: toolConf.length,
    aggregateConfidence: aggregate,
    badge,
    recommendation,
    recommendationText,
    borderlineCases: det.filter((e) => e.borderline),
    warnings,
    medianLatencyMs: percentile(lat, 50),
    p95LatencyMs: percentile(lat, 95),
    firstSeen: det[0]?.ts ?? "",
    lastSeen: det[det.length - 1]?.ts ?? "",
  };
}

export function summarizeAll(events: ShieldEvent[], cfg: Config, server?: string): ServerSummary[] {
  const servers = [...new Set(events.map((e) => e.server))]
    .filter((s) => !server || s === server)
    .sort();
  return servers.map((s) => summarizeServer(s, events, cfg));
}

const BADGE_ICON: Record<Badge, string> = { green: "🟢 green", yellow: "🟡 yellow", red: "🔴 red" };

function md(s: string): string {
  return s.replace(/\|/g, "\\|").replace(/\n/g, " ");
}

export function renderMarkdown(summaries: ServerSummary[]): string {
  const lines: string[] = ["# MCP-ErrorShield observe report", ""];
  if (!summaries.length)
    return lines.concat("No events recorded yet. Run the proxy with `--mode observe`.").join("\n");
  lines.push(
    "| Server | Detections | Badge | Aggregate tool confidence | Recommended mode |",
    "|---|---|---|---|---|",
  );
  for (const s of summaries) {
    lines.push(
      `| ${s.server} | ${s.detections} | ${BADGE_ICON[s.badge]} | ${s.aggregateConfidence?.toFixed(2) ?? "n/a (no tool in play)"} | \`${s.recommendation}\` |`,
    );
  }
  for (const s of summaries) {
    lines.push("", `## ${s.server} — ${BADGE_ICON[s.badge]}`, "", s.recommendationText, "");
    lines.push(
      `Latency overhead: median ${s.medianLatencyMs.toFixed(2)} ms, p95 ${s.p95LatencyMs.toFixed(2)} ms.`,
      "",
    );
    for (const w of s.warnings) lines.push(`> ⚠️ ${w}`, "");
    lines.push(
      "| Pattern | Count | Proposed actions | Tool confidence | Tools | Example (original → deleted → rewritten) |",
      "|---|---|---|---|---|---|",
    );
    for (const p of s.patterns) {
      const acts = Object.entries(p.proposed)
        .map(([k, v]) => `${k}×${v}`)
        .join(", ");
      lines.push(
        `| ${p.category} / ${p.context} | ${p.count} | ${acts}${p.ambiguous ? ` (ambiguous×${p.ambiguous})` : ""} | ${p.confidence?.toFixed(2) ?? "—"} | ${p.tools.join(", ") || "—"} | ${md(p.example.original)} → ${md(p.example.deleted)} → ${md(p.example.rewritten)} |`,
      );
    }
    if (s.borderlineCases.length) {
      lines.push("", "### Borderline cases (weak tool match + host-action pattern)", "");
      for (const b of s.borderlineCases.slice(0, 20)) {
        lines.push(
          `- \`${b.tool}\`: tool ${b.topCandidate} @ ${b.confidence.toFixed(2)} vs host action ${b.hostAction} — "${md(b.original)}"`,
        );
      }
    }
  }
  return lines.join("\n");
}
