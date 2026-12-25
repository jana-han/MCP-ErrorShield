/**
 * `mcp-rewriter demo` and `demo-server`, and the files in examples/: what a new user runs first
 * has to keep working.
 */
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { beforeAll, describe, expect, it } from "vitest";
import type { DemoRow } from "../src/demo.js";
import { DEMO_ERRORS } from "../src/demoServer.js";

const root = new URL("..", import.meta.url).pathname;
const cli = join(root, "dist/cli.js");

beforeAll(() => {
  if (!existsSync(cli)) execFileSync("npm", ["run", "build"], { cwd: root, stdio: "ignore" });
}, 60_000);

describe("mcp-rewriter demo", () => {
  let rows: DemoRow[];
  const row = (tool: string, arg: string) =>
    rows.find((r) => r.tool === tool && Object.values(r.arguments)[0] === arg)!;

  beforeAll(() => {
    rows = JSON.parse(
      execFileSync(process.execPath, [cli, "demo", "--format", "json"], { encoding: "utf8" }),
    );
  }, 30_000);

  it("observe passes every error through unchanged", () => {
    for (const r of rows) {
      const arg = Object.values(r.arguments)[0]!;
      expect(r.outputs.observe).toBe(DEMO_ERRORS[r.tool]![arg]);
    }
  });

  it("delete_only removes the human step and keeps the diagnosis", () => {
    expect(row("search_repositories", "expired").outputs.delete_only).toBe("Token expired.");
    expect(row("search_repositories", "ratelimit").outputs.delete_only).toBe(
      "API rate limit exceeded.",
    );
    expect(row("search_repositories", "webpage").outputs.delete_only).toBe("Bad credentials.");
  });

  it("rewrite_all names a recovery tool, a safe retry or a host action", () => {
    expect(row("search_repositories", "expired").outputs.rewrite_all).toContain("`refresh_token`");
    expect(row("search_repositories", "ratelimit").outputs.rewrite_all).toContain(
      "Retry by calling `search_repositories`",
    );
    expect(row("create_issue", "ratelimit").outputs.rewrite_all).toContain("confirm with the user");
    expect(row("search_repositories", "oauth").outputs.rewrite_all).toContain(
      "[HOST_ACTION: reauthenticate]",
    );
  });

  it("never leaves a command or link in a changed message, and never touches a plain diagnosis", () => {
    for (const r of rows) {
      for (const mode of ["delete_only", "rewrite_all"]) {
        expect(r.outputs[mode]).not.toMatch(/gh auth|https?:\/\//);
      }
    }
    const nf = row("search_repositories", "notfound").outputs;
    expect(new Set(Object.values(nf))).toEqual(new Set(["Repository not found."]));
  });

  it("prints a readable report by default", () => {
    const text = execFileSync(process.execPath, [cli, "demo"], { encoding: "utf8" });
    expect(text).toContain("ErrorShield demo");
    expect(text).toContain("delete_only  Token expired.");
    expect(text).not.toContain("\x1b["); // no colour codes when not a terminal
  }, 30_000);
});

describe("mcp-rewriter demo-server", () => {
  it("is a working MCP server: lists tools, succeeds and fails on purpose", async () => {
    const client = new Client({ name: "demo-test", version: "0.0.1" });
    await client.connect(
      new StdioClientTransport({
        command: process.execPath,
        args: [cli, "demo-server"],
        stderr: "ignore",
      }),
    );
    try {
      const { tools } = await client.listTools();
      expect(tools.map((t) => t.name)).toEqual([
        "search_repositories",
        "create_issue",
        "refresh_token",
      ]);
      const ok = await client.callTool({
        name: "search_repositories",
        arguments: { query: "mcp" },
      });
      expect(ok.isError).toBeFalsy();
      const err = await client.callTool({
        name: "search_repositories",
        arguments: { query: "oauth" },
      });
      expect(err.isError).toBe(true);
    } finally {
      await client.close();
    }
  }, 30_000);
});

describe("examples", () => {
  it("transform.mjs runs against the built package", () => {
    const out = execFileSync(process.execPath, [join(root, "examples/transform.mjs")], {
      encoding: "utf8",
    });
    expect(out).toContain("delete_only Token expired.");
  });

  it.each(["claude-desktop.json", "cursor.json", "vscode.json"])(
    "clients/%s wraps each server with the proxy",
    (file) => {
      const cfg = JSON.parse(readFileSync(join(root, "examples/clients", file), "utf8"));
      const servers = cfg.mcpServers ?? cfg.servers;
      expect(Object.keys(servers)).toEqual(["demo", "github"]);
      for (const s of Object.values(servers) as Array<{ command: string; args: string[] }>) {
        expect(s.command).toBe("mcp-rewriter");
        expect(s.args[0]).toBe("proxy");
        const sep = s.args.indexOf("--");
        expect(sep).toBeGreaterThan(0);
        expect(s.args.length).toBeGreaterThan(sep + 1); // a server command follows `--`
      }
    },
  );
});
