import { describe, expect, it } from "vitest";
import { defaultConfig } from "../src/config.js";
import { extractContext, nameMatch, selectTool } from "../src/selector.js";
import type { ToolDef } from "../src/types.js";
import { GH_TOOLS } from "./helpers.js";

const cfg = defaultConfig();

describe("error-context extraction (rule-based)", () => {
  it.each([
    ["API rate limit exceeded", "retry"],
    ["429 Too Many Requests", "retry"],
    ["Token expired", "auth_refresh"],
    ["Session expired, please renew", "auth_refresh"],
    ["Invalid API key", "credential_set"],
    ["Invalid token", "credential_set"], // tie 1–1 → credential_set precedes auth_refresh
    ["Server is not configured", "setup"],
    ["Repository not found", null],
  ])("%s → %s", (text, ctx) => {
    expect(extractContext(text).context).toBe(ctx);
  });
});

describe("name match (Section 6.1 scale)", () => {
  it.each([
    ["refresh_token", ["refresh_token"], 1],
    ["github_refresh_token", ["refresh_token"], 0.8],
    ["signIn", ["login"], 0.7],
    ["renew_token", ["refresh_token"], 0.7],
    ["oauth_login_start", ["login"], 0.5],
    ["list_issues", ["login"], 0],
  ])("%s vs %j = %d", (name, targets, score) => {
    expect(nameMatch(name, targets).score).toBe(score);
  });
});

describe("selectTool", () => {
  it("selects the refresh tool for an expired token with recorded rationale", () => {
    const s = selectTool(
      {
        errorText: "Token expired, please run `gh auth refresh`.",
        failingTool: "search_repositories",
        tools: GH_TOOLS,
      },
      cfg,
    );
    expect(s.context).toBe("auth_refresh");
    expect(s.tool).toBe("refresh_token");
    expect(s.confidence).toBeGreaterThanOrEqual(0.8);
    expect(s.rationale.join("\n")).toMatch(/selected refresh_token/);
  });

  it("names the failing tool as the call to repeat on rate limits", () => {
    const s = selectTool(
      {
        errorText: "API rate limit exceeded.",
        failingTool: "search_repositories",
        tools: GH_TOOLS,
      },
      cfg,
    );
    expect(s.context).toBe("retry");
    expect(s.tool).toBe("search_repositories");
    expect(s.confidence).toBe(1);
  });

  it("falls back (tool=null) when the best candidate is below 0.8", () => {
    const s = selectTool(
      { errorText: "Bad credentials.", failingTool: "search_repositories", tools: GH_TOOLS },
      cfg,
    );
    expect(s.tool).toBeNull();
    expect(s.confidence).toBeLessThan(0.8);
    expect(s.rationale.join("\n")).toMatch(/fall back to deletion/);
  });

  it("returns no tool without a context or without tools", () => {
    expect(
      selectTool({ errorText: "Repository not found.", tools: GH_TOOLS }, cfg).tool,
    ).toBeNull();
    expect(selectTool({ errorText: "Token expired.", tools: [] }, cfg).tool).toBeNull();
  });

  it("tie rule 5: two indistinguishable confident tools → ambiguous, no tool", () => {
    const twins: ToolDef[] = [
      { name: "refresh_token", description: "Refresh the expired token for this session" },
      { name: "refresh_token_v2", description: "Refresh the expired token for this session" },
    ];
    // make them indistinguishable on ctx/name/params: give both exact canonical names
    twins[1]!.name = "refresh";
    const s = selectTool({ errorText: "Session token expired.", tools: twins }, cfg);
    expect(s.candidates[0]!.confidence).toBeGreaterThanOrEqual(0.8);
    expect(s.candidates[1]!.confidence).toBeGreaterThanOrEqual(0.8);
    expect(s.ambiguous).toBe(true);
    expect(s.tool).toBeNull();
  });

  it("tie rule 3: fewer required parameters wins inside the tie margin", () => {
    const tools: ToolDef[] = [
      {
        name: "refresh_token",
        description: "Refresh the expired token for this session",
        inputSchema: { required: ["token"] },
      },
      {
        name: "refresh",
        description: "Refresh the expired token for this session",
        inputSchema: { required: [] },
      },
    ];
    const s = selectTool({ errorText: "Session token expired.", tools }, cfg);
    expect(s.candidates[0]!.tool).toBe("refresh");
    expect(s.ambiguous).toBe(false);
  });

  it("is deterministic and independent of call count", () => {
    const input = {
      errorText: "Token expired.",
      failingTool: "search_repositories",
      tools: GH_TOOLS,
    };
    expect(selectTool(input, cfg)).toEqual(selectTool(input, cfg));
  });

  it("disabling schema_match redistributes its weight", () => {
    const off = defaultConfig();
    off.tool_selection.schema_match.enabled = false;
    const s = selectTool(
      { errorText: "Token expired.", failingTool: "search_repositories", tools: GH_TOOLS },
      off,
    );
    expect(s.candidates[0]!.signals.schema_match).toBe(0);
    expect(s.tool).toBe("refresh_token");
  });
});
