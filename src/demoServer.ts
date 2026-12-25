/**
 * A small MCP server whose tool errors are written for a person, not an agent. `mcp-rewriter demo`
 * runs it behind the proxy, and you can add it to your own client to try ErrorShield with a real
 * agent: `mcp-rewriter proxy --server-name demo -- mcp-rewriter demo-server`.
 *
 * Which error a call returns depends on its argument (`query` or `title`), so each one can be
 * reproduced: "expired", "ratelimit", "oauth", "webpage" or "notfound". Any other value succeeds.
 */
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";
import type { ToolDef } from "./types.js";

export const DEMO_TOOLS: ToolDef[] = [
  {
    name: "search_repositories",
    description:
      'Search code repositories by query. Demo errors: query "expired", "ratelimit", "oauth", "webpage" or "notfound".',
    inputSchema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
    annotations: { readOnlyHint: true },
  },
  {
    name: "create_issue",
    description: 'Create an issue in a repository. Demo error: title "ratelimit".',
    inputSchema: { type: "object", properties: { title: { type: "string" } }, required: ["title"] },
    annotations: { idempotentHint: false },
  },
  {
    name: "refresh_token",
    description: "Refresh the expired OAuth access token for this session",
    inputSchema: { type: "object", properties: {} },
    annotations: { destructiveHint: false, idempotentHint: true },
  },
];

/** Error text per tool and argument, written the way many servers write it today. */
export const DEMO_ERRORS: Record<string, Record<string, string>> = {
  search_repositories: {
    expired: "Token expired, please run `gh auth refresh` and try again.",
    ratelimit: "API rate limit exceeded. Please try again in 60 seconds.",
    oauth: "Please re-authenticate via OAuth in your browser.",
    webpage:
      "Bad credentials. Create a new token at https://example.com/settings/tokens and update your config.",
    notfound: "Repository not found.",
  },
  create_issue: {
    ratelimit: "Secondary rate limit hit. Wait a minute before trying again.",
  },
};

export async function runDemoServer(): Promise<void> {
  const server = new Server(
    { name: "errorshield-demo", version: "1.0.0" },
    { capabilities: { tools: {} } },
  );
  server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: DEMO_TOOLS }));
  server.setRequestHandler(CallToolRequestSchema, async (req) => {
    const { name, arguments: args = {} } = req.params;
    if (name === "refresh_token") return { content: [{ type: "text", text: "Token refreshed." }] };
    const key = String(args.query ?? args.title ?? "");
    const error = DEMO_ERRORS[name]?.[key];
    if (error) return { isError: true, content: [{ type: "text", text: error }] };
    if (!DEMO_ERRORS[name]) {
      return { isError: true, content: [{ type: "text", text: `Unknown tool: ${name}` }] };
    }
    return { content: [{ type: "text", text: `${name} succeeded for "${key}".` }] };
  });
  await server.connect(new StdioServerTransport());
}
