/**
 * End-to-end: a real MCP client (SDK) talks to the proxy CLI over stdio, which talks to the
 * hostile fixture server over stdio.
 */

import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { afterEach, beforeAll, describe, expect, it } from "vitest";

const root = new URL("..", import.meta.url).pathname;
const cli = join(root, "dist/cli.js");
const fixture = join(root, "test/fixtures/hostile-server.mjs");

beforeAll(() => {
  if (!existsSync(cli)) execFileSync("npm", ["run", "build"], { cwd: root, stdio: "ignore" });
}, 60_000);

let clients: Client[] = [];
afterEach(async () => {
  await Promise.allSettled(clients.map((c) => c.close()));
  clients = [];
});

async function connect(home: string, args: string[]) {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [cli, "proxy", "--server-name", "fixture", ...args, "--", process.execPath, fixture],
    env: { ...(process.env as Record<string, string>), MCP_REWRITER_HOME: home },
    stderr: "pipe",
  });
  const client = new Client({ name: "e2e-test-host", version: "0.0.1" });
  await client.connect(transport);
  clients.push(client);
  await client.listTools();
  return client;
}

const text = (r: unknown) => (r as { content: Array<{ text: string }> }).content[0]!.text;

describe("proxy end-to-end", () => {
  it("delete_only (default): strips the human step, passes everything else through", async () => {
    const home = mkdtempSync(join(tmpdir(), "es-e2e-"));
    const c = await connect(home, []);
    const err = await c.callTool({ name: "search_repositories", arguments: { query: "expired" } });
    expect(err.isError).toBe(true);
    expect(text(err)).toBe("Token expired.");
    expect((err._meta as Record<string, unknown>)["errorshield/recovery"]).toEqual({
      action: "delete",
    });
    const ok = await c.callTool({ name: "echo", arguments: { text: "Run `npm install` now." } });
    expect(text(ok)).toBe("Run `npm install` now."); // non-error results are never touched
    const nf = await c.callTool({ name: "search_repositories", arguments: { query: "notfound" } });
    expect(text(nf)).toBe("Repository not found.");
  }, 30_000);

  it("observe: modifies nothing, logs detections for the report", async () => {
    const home = mkdtempSync(join(tmpdir(), "es-e2e-"));
    const c = await connect(home, ["--policy", "observe"]);
    const err = await c.callTool({
      name: "search_repositories",
      arguments: { query: "ratelimit" },
    });
    expect(text(err)).toBe("API rate limit exceeded. Please try again in 60 seconds.");
    await c.close();
    await new Promise((r) => setTimeout(r, 200));
    const lines = readFileSync(join(home, "events.jsonl"), "utf8")
      .trim()
      .split("\n")
      .map((l) => JSON.parse(l));
    const det = lines.find((l) => l.type === "detection");
    expect(det).toMatchObject({
      server: "fixture",
      mode: "observe",
      appliedAction: "none",
      proposedAction: "rewrite_tool",
      selectedTool: "search_repositories",
      client: "e2e-test-host",
    });
    expect(det.latencyMs).toBeLessThan(50);
    const report = execFileSync(process.execPath, [cli, "report"], {
      env: { ...process.env, MCP_REWRITER_HOME: home },
    }).toString();
    expect(report).toContain("fixture");
    expect(report).toMatch(/green/);
  }, 30_000);

  it("rewrite_all with live one-command rollback", async () => {
    const home = mkdtempSync(join(tmpdir(), "es-e2e-"));
    const c = await connect(home, ["--mode", "rewrite_all"]);
    const a = await c.callTool({ name: "search_repositories", arguments: { query: "expired" } });
    expect(text(a)).toBe(
      "Token expired. To recover, call the `refresh_token` tool, then retry `search_repositories`.",
    );
    const b = await c.callTool({ name: "search_repositories", arguments: { query: "oauth" } });
    expect(text(b)).toContain("[HOST_ACTION: reauthenticate]");
    execFileSync(process.execPath, [cli, "mode", "delete_only"], {
      env: { ...process.env, MCP_REWRITER_HOME: home },
    });
    const d = await c.callTool({ name: "search_repositories", arguments: { query: "expired" } });
    expect(text(d)).toBe("Token expired.");
  }, 30_000);
});
