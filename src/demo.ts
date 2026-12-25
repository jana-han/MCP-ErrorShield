/**
 * `mcp-rewriter demo`: send the demo server's errors through the real proxy in each mode and show
 * what the model would see. Nothing to configure; state goes to a temporary folder.
 */
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { Mode } from "./types.js";

export const DEMO_MODES: Mode[] = ["observe", "delete_only", "rewrite_all"];

/** The calls the demo makes, in order. Each argument picks one of the demo server's errors. */
export const DEMO_CALLS: Array<{ tool: string; arguments: Record<string, string>; shows: string }> =
  [
    {
      tool: "search_repositories",
      arguments: { query: "expired" },
      shows: "a terminal command",
    },
    {
      tool: "search_repositories",
      arguments: { query: "ratelimit" },
      shows: "a bare wait, on a read-only tool",
    },
    {
      tool: "create_issue",
      arguments: { title: "ratelimit" },
      shows: "a bare wait, on a tool that is not safe to repeat",
    },
    {
      tool: "search_repositories",
      arguments: { query: "oauth" },
      shows: "a step only the person can do",
    },
    { tool: "search_repositories", arguments: { query: "webpage" }, shows: "a web page" },
    {
      tool: "search_repositories",
      arguments: { query: "notfound" },
      shows: "a plain diagnosis, left alone",
    },
  ];

export interface DemoRow {
  tool: string;
  arguments: Record<string, string>;
  shows: string;
  outputs: Record<string, string>;
}

function textOf(result: unknown): string {
  const content = (result as { content?: Array<{ type: string; text?: string }> }).content ?? [];
  return content
    .filter((c) => c.type === "text")
    .map((c) => c.text ?? "")
    .join("\n");
}

/** Run every demo call through `cli proxy --mode <m> -- cli demo-server`, once per mode. */
export async function runDemo(cliPath: string): Promise<DemoRow[]> {
  const home = mkdtempSync(join(tmpdir(), "errorshield-demo-"));
  const rows: DemoRow[] = DEMO_CALLS.map((c) => ({ ...c, outputs: {} }));
  try {
    for (const mode of DEMO_MODES) {
      const transport = new StdioClientTransport({
        command: process.execPath,
        args: [
          cliPath,
          "proxy",
          "--server-name",
          "demo",
          "--mode",
          mode,
          "--",
          process.execPath,
          cliPath,
          "demo-server",
        ],
        env: { ...(process.env as Record<string, string>), MCP_REWRITER_HOME: home },
        stderr: "ignore",
      });
      const client = new Client({ name: "errorshield-demo", version: "1.0.0" });
      await client.connect(transport);
      try {
        await client.listTools();
        for (const row of rows) {
          const result = await client.callTool({ name: row.tool, arguments: row.arguments });
          row.outputs[mode] = textOf(result);
        }
      } finally {
        await client.close();
      }
    }
  } finally {
    rmSync(home, { recursive: true, force: true });
  }
  return rows;
}

export function renderDemo(rows: DemoRow[], color: boolean): string {
  const dim = (s: string) => (color ? `\x1b[2m${s}\x1b[0m` : s);
  const bold = (s: string) => (color ? `\x1b[1m${s}\x1b[0m` : s);
  const green = (s: string) => (color ? `\x1b[32m${s}\x1b[0m` : s);
  const lines = [
    bold("ErrorShield demo"),
    dim(
      "A sample MCP server whose errors are written for a person. Each line below went through\n" +
        "`mcp-rewriter proxy` over stdio, exactly as your MCP client would receive it.",
    ),
    "",
  ];
  for (const row of rows) {
    const args = Object.entries(row.arguments)
      .map(([k, v]) => `${k}: "${v}"`)
      .join(", ");
    lines.push(`${bold(`${row.tool}(${args})`)}  ${dim(`— ${row.shows}`)}`);
    for (const mode of DEMO_MODES) {
      const out = row.outputs[mode] ?? "";
      const changed = mode !== "observe" && out !== row.outputs.observe;
      lines.push(`  ${dim(mode.padEnd(12))} ${changed ? green(out) : out}`);
    }
    lines.push("");
  }
  lines.push(
    bold("Next"),
    "  Put it in front of your own server, in observe mode first:",
    "    mcp-rewriter proxy --server-name <name> --policy observe -- <your server command>",
    "  Or try this demo server in your MCP client with a real agent:",
    "    mcp-rewriter proxy --server-name demo -- mcp-rewriter demo-server",
    "",
  );
  return lines.join("\n");
}
