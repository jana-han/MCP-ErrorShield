import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { defaultConfig, loadConfig } from "../src/config.js";
import type { DetectionEvent, ShieldEvent } from "../src/events.js";
import { computeFunnel } from "../src/funnel.js";
import { badgeFor, renderMarkdown, summarizeServer } from "../src/report.js";
import { readState, resolveMode, setMode } from "../src/state.js";

const cfg = defaultConfig();
const tmp = () => mkdtempSync(join(tmpdir(), "errorshield-"));

describe("config (Section 6.5)", () => {
  it("loads the shipped example config", () => {
    const c = loadConfig(new URL("../config/errorshield.example.yaml", import.meta.url).pathname);
    expect(c.mode).toBe("delete_only");
    expect(c.tool_selection.weights.name_match).toBe(0.3);
    expect(c.host_action_patterns).toHaveLength(6);
  });
  it("rejects weights that do not sum to 1 and min_confidence < 0.8", () => {
    const d = tmp();
    writeFileSync(join(d, "a.yaml"), "tool_selection:\n  weights:\n    name_match: 0.5\n");
    expect(() => loadConfig(join(d, "a.yaml"))).toThrow(/sum to 1.0/);
    writeFileSync(join(d, "b.yaml"), "tool_selection:\n  min_confidence: 0.6\n");
    expect(() => loadConfig(join(d, "b.yaml"))).toThrow(/>= 0.8/);
  });
});

describe("state & rollback (US-002)", () => {
  it("one-command rollback overrides CLI and config modes", () => {
    const p = join(tmp(), "state.json");
    const c = defaultConfig();
    c.rollout.servers.github = "rewrite_all";
    expect(resolveMode("github", c, readState(p), "rewrite_all").mode).toBe("rewrite_all");
    setMode("delete_only", {}, p);
    expect(resolveMode("github", c, readState(p), "rewrite_all")).toMatchObject({
      mode: "delete_only",
      source: "state:global",
    });
    setMode("rewrite_high_confidence", { server: "github" }, p);
    expect(resolveMode("github", c, readState(p)).mode).toBe("rewrite_high_confidence");
    setMode("delete_only", { server: "github", category: "web_page" }, p);
    expect(resolveMode("github", c, readState(p)).categoryModes.web_page).toBe("delete_only");
    setMode(null, { server: "github" }, p);
    expect(resolveMode("github", c, readState(p)).mode).toBe("delete_only");
    expect(readState(p).history).toHaveLength(4);
  });
  it("--category without --server is rejected", () => {
    expect(() => setMode("delete_only", { category: "web_page" }, join(tmp(), "s.json"))).toThrow(
      /requires --server/,
    );
  });
});

function ev(partial: Partial<DetectionEvent>): DetectionEvent {
  return {
    type: "detection",
    ts: "2026-12-01T00:00:00.000Z",
    server: "github",
    tool: "search_repositories",
    mode: "observe",
    modeSource: "cli",
    proposedAction: "rewrite_tool",
    appliedAction: "none",
    categories: ["terminal_command"],
    rules: ["T1"],
    context: "auth_refresh",
    selectedTool: "refresh_token",
    topCandidate: "refresh_token",
    confidence: 0.95,
    ambiguous: false,
    hostAction: null,
    borderline: false,
    rationale: [],
    safety: [],
    latencyMs: 0.4,
    original: "Token expired, run `gh auth refresh`.",
    deleted: "Token expired.",
    rewritten: "Token expired. To recover, call the `refresh_token` tool.",
    ...partial,
  };
}

describe("badges (US-001, AC-007)", () => {
  it("green / yellow / red thresholds", () => {
    expect(badgeFor([0.95, 0.91], false, cfg)).toBe("green");
    expect(badgeFor([0.95, 0.85], false, cfg)).toBe("yellow");
    expect(badgeFor([0.95, 0.75], false, cfg)).toBe("red");
    expect(badgeFor([0.95], true, cfg)).toBe("red");
  });
  it("deletion-only patterns with no tool in play do not lower the badge", () => {
    const events: ShieldEvent[] = [
      ev({}),
      ev({
        categories: ["bare_wait"],
        context: null,
        proposedAction: "delete",
        selectedTool: null,
        topCandidate: null,
        confidence: 0,
      }),
    ];
    const s = summarizeServer("github", events, cfg);
    expect(s.badge).toBe("green");
    expect(s.aggregateConfidence).toBe(0.95);
    expect(s.recommendation).toBe("rewrite_high_confidence");
  });
  it("a near-miss candidate makes the server red and recommends delete_only", () => {
    const s = summarizeServer(
      "github",
      [ev({}), ev({ proposedAction: "delete", selectedTool: null, confidence: 0.74 })],
      cfg,
    );
    expect(s.badge).toBe("red");
    expect(s.recommendation).toBe("delete_only");
    expect(renderMarkdown([s])).toContain("🔴 red");
  });
  it("surfaces host-swallowing warnings without claiming effectiveness", () => {
    const s = summarizeServer(
      "github",
      [
        ev({}),
        {
          type: "warning",
          ts: "2026-12-01T00:00:01Z",
          server: "github",
          kind: "host_swallowing",
          reason: "x",
          message:
            "This host may not surface `isError: true` errors to the model; rewriting may have no effect.",
        },
      ],
      cfg,
    );
    expect(s.warnings).toHaveLength(1);
    expect(s.recommendationText).toMatch(/may have no effect/);
  });
});

describe("observe → enable funnel (AC-012)", () => {
  it("counts servers observed ≥7d with green/yellow badge enabled within 14d", () => {
    const events: ShieldEvent[] = [
      ev({ server: "a", ts: "2026-11-01T00:00:00Z" }),
      ev({ server: "a", ts: "2026-11-09T00:00:00Z" }),
      ev({ server: "b", ts: "2026-11-01T00:00:00Z" }),
      ev({ server: "b", ts: "2026-11-10T00:00:00Z" }),
      ev({
        server: "c",
        ts: "2026-11-01T00:00:00Z",
        confidence: 0.7,
        proposedAction: "delete",
        selectedTool: null,
      }),
      ev({
        server: "c",
        ts: "2026-11-10T00:00:00Z",
        confidence: 0.7,
        proposedAction: "delete",
        selectedTool: null,
      }),
      ev({ server: "d", ts: "2026-12-15T00:00:00Z" }),
    ];
    const state = {
      servers: {},
      history: [{ ts: "2026-11-10T00:00:00Z", mode: "delete_only" as const, server: "a" }],
    };
    const f = computeFunnel(events, state, cfg, new Date("2026-12-19T00:00:00Z"));
    const by = Object.fromEntries(f.rows.map((r) => [r.server, r.stage]));
    expect(by).toEqual({ a: "enabled_14d", b: "badge_ok", c: "observed_7d", d: "observing" });
    expect(f.observed7d).toBe(3);
    expect(f.enabled14d).toBe(1);
    expect(f.conversion).toBeCloseTo(1 / 3);
    expect(f.meetsTarget).toBe(true);
  });
});
