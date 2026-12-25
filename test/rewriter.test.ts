import { describe, expect, it } from "vitest";
import { defaultConfig } from "../src/config.js";
import { transform } from "../src/rewriter.js";
import type { Mode, ToolDef } from "../src/types.js";
import { GH_TOOLS } from "./helpers.js";

const cfg = defaultConfig();
const run = (
  errorText: string,
  mode: Mode,
  tools: ToolDef[] = GH_TOOLS,
  failingTool = "search_repositories",
) => transform({ errorText, failingTool, tools, mode }, cfg);

describe("modes", () => {
  const t = "Token expired, please run `gh auth refresh` and try again.";
  it("observe never modifies (US-001)", () => {
    const r = run(t, "observe");
    expect(r.output).toBe(t);
    expect(r.appliedAction).toBe("none");
    expect(r.proposedAction).toBe("rewrite_tool");
  });
  it("delete_only is the default config mode and strips the step (AC-003)", () => {
    expect(cfg.mode).toBe("delete_only");
    expect(run(t, "delete_only").output).toBe("Token expired.");
  });
  it("rewrite_all names the selected tool", () => {
    expect(run(t, "rewrite_all").output).toBe(
      "Token expired. To recover, call the `refresh_token` tool, then retry `search_repositories`.",
    );
  });
  it("rewrite_high_confidence deletes when 0.8 ≤ confidence < 0.9, rewrite_all rewrites", () => {
    const tools: ToolDef[] = [
      { name: "search_repositories", annotations: { readOnlyHint: true } },
      {
        name: "refresh_token",
        description: "Renew the session token",
        inputSchema: { required: ["refresh_token"] },
      },
    ];
    const hi = run("Token expired. Run `gh auth refresh`.", "rewrite_high_confidence", tools);
    expect(hi.selection!.tool).toBe("refresh_token");
    expect(hi.selection!.confidence).toBeGreaterThanOrEqual(0.8);
    expect(hi.selection!.confidence).toBeLessThan(0.9);
    expect(hi.appliedAction).toBe("delete");
    expect(hi.output).toBe("Token expired.");
    expect(run("Token expired. Run `gh auth refresh`.", "rewrite_all", tools).appliedAction).toBe(
      "rewrite_tool",
    );
  });
  it("text without a detected step is untouched in every mode", () => {
    for (const m of [
      "observe",
      "delete_only",
      "rewrite_high_confidence",
      "rewrite_all",
    ] as Mode[]) {
      expect(run("Repository not found.", m).output).toBe("Repository not found.");
    }
  });
  it("per-category modes apply the most conservative mode", () => {
    const r = transform(
      {
        errorText: t,
        failingTool: "search_repositories",
        tools: GH_TOOLS,
        mode: "rewrite_all",
        categoryModes: { terminal_command: "delete_only" },
      },
      cfg,
    );
    expect(r.mode).toBe("delete_only");
    expect(r.output).toBe("Token expired.");
  });
});

describe("destructive-tool safety (AC-005)", () => {
  it("idempotent/read-only failing tool → plain retry instruction", () => {
    expect(run("Rate limit exceeded. Wait before retrying.", "rewrite_all").output).toBe(
      "Rate limit exceeded. Retry by calling `search_repositories` again with the same arguments.",
    );
  });
  it("non-idempotent failing tool → softened retry language", () => {
    const r = run(
      "Rate limit exceeded. Wait before retrying.",
      "rewrite_all",
      GH_TOOLS,
      "create_issue",
    );
    expect(r.output).toMatch(/Consider retrying `create_issue` after a short delay/);
  });
  it("metadata absent → safer language only", () => {
    const tools: ToolDef[] = [{ name: "send_message" }];
    const r = run(
      "Too many requests. Please try again later.",
      "rewrite_all",
      tools,
      "send_message",
    );
    expect(r.output).toMatch(
      /You may retry `send_message` after a short delay if repeating this call is safe/,
    );
  });
  it("never recommends a destructive tool for recovery", () => {
    const tools: ToolDef[] = [
      { name: "search", annotations: { readOnlyHint: true } },
      {
        name: "reset_credentials",
        description: "Reset invalid credentials and api key (deletes all keys)",
        inputSchema: { required: ["api_key"] },
        annotations: { destructiveHint: true },
      },
      {
        name: "set_credentials",
        description: "Set invalid or missing credentials and api key",
        inputSchema: { required: ["api_key"] },
        annotations: { destructiveHint: true },
      },
    ];
    const r = run(
      "Invalid credentials: missing API key. Set API_KEY in your .env file.",
      "rewrite_all",
      tools,
      "search",
    );
    expect(r.output).not.toMatch(/reset_credentials|set_credentials/);
  });
  it("does not tell the agent to retry a non-idempotent failing call after re-auth", () => {
    const r = run(
      "Token expired, please run `gh auth refresh`.",
      "rewrite_all",
      GH_TOOLS,
      "create_issue",
    );
    expect(r.output).toBe("Token expired. To recover, call the `refresh_token` tool.");
  });
});

describe("host actions (US-005, AC-006, Section 6.2)", () => {
  it("emits [HOST_ACTION: reauthenticate] and never a tool reference when no tool is confident", () => {
    const r = run("Please re-authenticate via OAuth in your browser.", "rewrite_all", [
      { name: "search_repositories" },
    ]);
    expect(r.output).toContain("[HOST_ACTION: reauthenticate]");
    expect(r.output).not.toMatch(/call the `/);
  });
  it("set_environment for env var instructions", () => {
    const r = run(
      "GITHUB_TOKEN environment variable is not set. Set GITHUB_TOKEN in your claude_desktop_config.json.",
      "rewrite_all",
    );
    expect(r.output).toBe(
      "GITHUB_TOKEN environment variable is not set. [HOST_ACTION: set_environment]",
    );
  });
  it("the host action mentioned first wins", () => {
    const r = run(
      "Workspace not configured. Set the NOTES_WORKSPACE environment variable and restart the server.",
      "rewrite_all",
      [{ name: "list_notes" }],
      "list_notes",
    );
    expect(r.hostAction).toBe("set_environment");
  });
  it("a confident tool beats a host-action pattern", () => {
    const r = run("OAuth token expired. Please authorize again in your browser.", "rewrite_all");
    expect(r.hostAction).toBe("reauthenticate");
    expect(r.proposedAction).toBe("rewrite_tool");
  });
  it("a retry of the failing call yields to the host action when the message asks a human to act first", () => {
    // GitHub MCP Server's OAuth prompt (ground-truth github-001): retrying get_me cannot sign anyone in.
    const text =
      "To authorize the GitHub MCP Server, open this URL in your browser:\n\nhttps://github.com/login/oauth/authorize?client_id=Iv1.example&state=xyz\n\nAfter authorizing, retry your request.";
    const tools: ToolDef[] = [
      { name: "get_me", annotations: { readOnlyHint: true } },
      { name: "list_issues", annotations: { readOnlyHint: true } },
    ];
    const r = run(text, "rewrite_all", tools, "get_me");
    expect(r.proposedAction).toBe("host_action");
    expect(r.output).toContain("[HOST_ACTION: reauthenticate]");
    expect(r.output).not.toContain("Retry by calling");
    expect(r.safety.join(" ")).toMatch(/cannot do the human step/);
  });
  it("a plain retry with no human step stays a retry, even when a host pattern matches a word", () => {
    // Sentry's empty-attachment error (sentry-002): "download" matches a host pattern, but only a retry is asked for.
    const text =
      "The download returned no data even though the attachment metadata reports 20480 bytes. This usually indicates a failed or truncated download; try again.";
    const r = run(
      text,
      "rewrite_all",
      [{ name: "get_event_attachment", annotations: { readOnlyHint: true } }],
      "get_event_attachment",
    );
    expect(r.proposedAction).toBe("rewrite_tool");
    expect(r.output).toContain("Retry by calling `get_event_attachment` again");
  });
  it("logs borderline: weak tool (0.7–0.8) + host-action pattern", () => {
    const r = run("Bad credentials. Please authorize via OAuth in your browser.", "rewrite_all");
    expect(r.selection!.confidence).toBeGreaterThanOrEqual(0.7);
    expect(r.selection!.confidence).toBeLessThan(0.8);
    expect(r.borderline).toBe(true);
    expect(r.proposedAction).toBe("host_action");
  });
  it("host actions are not emitted in delete_only mode", () => {
    expect(
      run("Please re-authenticate via OAuth in your browser.", "delete_only").output,
    ).not.toContain("HOST_ACTION");
  });
});

describe("whole-message steps", () => {
  it("never returns empty text", () => {
    const r = run("Wait before retrying.", "delete_only");
    expect(r.output).toBe("The call to `search_repositories` failed.");
  });
});
