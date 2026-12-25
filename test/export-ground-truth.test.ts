import { execFileSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { beforeAll, describe, expect, it } from "vitest";
import { defaultConfig } from "../src/config.js";
import { evaluate, loadGroundTruth } from "../src/evalSelector.js";
import type { DetectionEvent } from "../src/events.js";
import { exportGroundTruth, normalise, redact } from "../src/exportGroundTruth.js";
import { snapshotName } from "../src/toolsSnapshot.js";
import { GH_TOOLS } from "./helpers.js";

const root = new URL("..", import.meta.url).pathname;
const cli = join(root, "dist/cli.js");
const fixture = join(root, "test/fixtures/hostile-server.mjs");

beforeAll(() => {
  if (!existsSync(cli)) execFileSync("npm", ["run", "build"], { cwd: root, stdio: "ignore" });
}, 60_000);

function ev(original: string, over: Partial<DetectionEvent> = {}): DetectionEvent {
  return {
    type: "detection",
    ts: "2026-12-01T10:00:00.000Z",
    server: "gh",
    tool: "search_repositories",
    mode: "observe",
    modeSource: "cli",
    proposedAction: "rewrite_tool",
    appliedAction: "observe" as never,
    categories: ["terminal_command"],
    rules: [],
    context: null,
    selectedTool: "refresh_token",
    topCandidate: "refresh_token",
    confidence: 0.95,
    ambiguous: false,
    hostAction: null,
    borderline: false,
    rationale: [],
    safety: [],
    latencyMs: 1,
    original,
    deleted: "",
    rewritten: "",
    ...over,
  };
}

const lines = (p: string) =>
  readFileSync(p, "utf8")
    .split("\n")
    .filter((l) => l.trim() && !l.startsWith("//"))
    .map((l) => JSON.parse(l));

function setup() {
  const dir = mkdtempSync(join(tmpdir(), "es-gt-"));
  const snaps = join(dir, "home", "tools");
  mkdirSync(snaps, { recursive: true });
  const snap = snapshotName("gh", GH_TOOLS);
  writeFileSync(join(snaps, snap), JSON.stringify(GH_TOOLS));
  return { out: join(dir, "gt"), snaps, snap };
}

describe("redact", () => {
  it("removes likely secrets and personal data", () => {
    const { text, count } = redact(
      "Bad token ghp_abcdefghijklmnopqrstuvwxyz0123 for jane.doe@example.com at /Users/jane/app; " +
        "see https://x.test/cb?code=abc123&state=1 and Authorization: Bearer abcdefghijklmnop123",
    );
    expect(text).not.toMatch(/ghp_|jane|abc123|abcdefghijklmnop123/);
    expect(text).toContain("/Users/<user>/app");
    expect(text).toContain("?code=<redacted>&state=1");
    expect(count).toBeGreaterThanOrEqual(5);
  });

  it("leaves ordinary error text alone", () => {
    const s = "Token expired. Run `gh auth login` to re-authenticate, then retry.";
    expect(redact(s)).toEqual({ text: s, count: 0 });
  });
});

describe("exportGroundTruth", () => {
  it("one case per distinct error, with its tools snapshot and no ErrorShield verdict", () => {
    const { out, snaps, snap } = setup();
    const r = exportGroundTruth(
      [
        ev("Request 123 failed. Run `gh auth login`.", { toolsSnapshot: snap }),
        ev("Request 456 failed. Run `gh auth login`.", {
          toolsSnapshot: snap,
          ts: "2026-12-02T10:00:00.000Z",
        }),
        ev("Rate limited. Wait a minute.", { tool: "create_issue", toolsSnapshot: snap }),
        { type: "session", ts: "2026-12-01T09:00:00.000Z", server: "gh", mode: "observe" },
      ],
      { outDir: out, name: "observed", snapshotDir: snaps },
    );
    expect(r.added.map((c) => c.id)).toEqual(["gh-001", "gh-002"]);
    const cases = lines(r.casesPath);
    expect(cases[0]).toMatchObject({
      server: "gh",
      failing_tool: "search_repositories",
      label: null,
      occurrences: 2,
      last_seen: "2026-12-02T10:00:00.000Z",
      tools_file: `tools/${snap}`,
    });
    for (const c of cases)
      expect(Object.keys(c)).not.toEqual(
        expect.arrayContaining(["selectedTool", "proposedAction", "confidence", "rewritten"]),
      );
    expect(existsSync(join(out, "tools", snap))).toBe(true);
    expect(lines(r.labelsPath)).toEqual([
      { id: "gh-001", label: null },
      { id: "gh-002", label: null },
    ]);
  });

  it("re-running appends only new errors and keeps ids stable", () => {
    const { out, snaps, snap } = setup();
    const first = ev("Run `gh auth login`.", { toolsSnapshot: snap });
    exportGroundTruth([first], { outDir: out, name: "observed", snapshotDir: snaps });
    const r = exportGroundTruth(
      [first, ev("Set GH_TOKEN in your .env file.", { toolsSnapshot: snap })],
      { outDir: out, name: "observed", snapshotDir: snaps },
    );
    expect(r.existing).toBe(1);
    expect(r.added.map((c) => c.id)).toEqual(["gh-002"]);
    expect(lines(r.casesPath).map((c) => c.id)).toEqual(["gh-001", "gh-002"]);
  });

  it("flags cases without a snapshot and filters by server and date", () => {
    const { out, snaps } = setup();
    const r = exportGroundTruth(
      [
        ev("Run `gh auth login`."),
        ev("Run `x login`.", { server: "other" }),
        ev("Run `y login`.", { ts: "2026-11-01T00:00:00Z" }),
      ],
      { outDir: out, name: "observed", snapshotDir: snaps, server: "gh", since: "2026-11-15" },
    );
    expect(r.added).toHaveLength(1);
    expect(r.missingTools).toBe(1);
    expect(r.added[0]!.tools_file).toBeUndefined();
  });

  it("normalise merges ids, numbers and timestamps", () => {
    expect(
      normalise("Job 42 at 2026-12-01T10:00:00Z (id 3f2a9c1b-0000-4000-8000-123456789abc)"),
    ).toBe(normalise("Job 7 at 2026-12-03T11:22:33Z (id 11111111-2222-4333-8444-555555555555)"));
  });
});

describe("observe → export → label → eval-selector (end to end)", () => {
  it("cases exported from a real observe session score with adjudicated labels", async () => {
    const home = mkdtempSync(join(tmpdir(), "es-gt-e2e-"));
    const env = { ...(process.env as Record<string, string>), MCP_REWRITER_HOME: home };
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [
        cli,
        "proxy",
        "--server-name",
        "fixture",
        "--policy",
        "observe",
        "--",
        process.execPath,
        fixture,
      ],
      env,
      stderr: "pipe",
    });
    const client = new Client({ name: "gt-e2e-host", version: "0.0.1" });
    await client.connect(transport);
    await client.listTools();
    await client.callTool({ name: "search_repositories", arguments: { query: "expired" } });
    await client.callTool({ name: "search_repositories", arguments: { query: "expired" } });
    await client.callTool({ name: "create_issue", arguments: { query: "ratelimit" } });
    await client.close();
    await new Promise((r) => setTimeout(r, 200)); // the event log is written asynchronously

    const out = join(home, "gt");
    const stdout = execFileSync(process.execPath, [cli, "export-ground-truth", "--out", out], {
      env,
      encoding: "utf8",
    });
    expect(stdout).toContain("new distinct errors: **2**");
    const cases = lines(join(out, "observed.unlabeled.jsonl"));
    expect(cases).toHaveLength(2);
    expect(cases.every((c) => c.tools_file && existsSync(join(out, c.tools_file)))).toBe(true);
    expect(cases[0]).toMatchObject({ server: "fixture", occurrences: 2, label: null });

    const labels = join(out, "adjudicated.jsonl");
    writeFileSync(labels, `${JSON.stringify({ id: cases[0].id, label: ["refresh_token"] })}\n`); // second case left unlabeled
    const loaded = loadGroundTruth(join(out, "observed.unlabeled.jsonl"), labels);
    expect(loaded).toHaveLength(1);
    expect(loaded.unlabeled).toBe(1);
    expect(loaded[0]!.tools?.some((t) => t.name === "refresh_token")).toBe(true);
    const r = evaluate(loaded, defaultConfig());
    expect(r.cases[0]!.outcome).toBe("correct_tool");
  }, 30_000);
});
