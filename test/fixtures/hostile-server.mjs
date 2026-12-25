#!/usr/bin/env node
// Fixture MCP server whose tool errors are written for humans (terminal commands, config edits,
// web pages, bare waits). Used by the end-to-end proxy tests and the verifier smoke run.
import { Server } from "@modelcontextprotocol/sdk/server/index.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CallToolRequestSchema, ListToolsRequestSchema } from "@modelcontextprotocol/sdk/types.js";

const TOOLS = [
  {
    name: "search_repositories",
    description: "Search GitHub repositories by query",
    inputSchema: { type: "object", properties: { query: { type: "string" } }, required: ["query"] },
    annotations: { readOnlyHint: true },
  },
  {
    name: "refresh_token",
    description: "Refresh the expired OAuth access token for this session",
    inputSchema: { type: "object", properties: {} },
    annotations: { destructiveHint: false, idempotentHint: true },
  },
  {
    name: "create_issue",
    description: "Create an issue in a repository",
    inputSchema: { type: "object", properties: { title: { type: "string" } }, required: ["title"] },
    annotations: { idempotentHint: false },
  },
  {
    name: "echo",
    description: "Echo text back",
    inputSchema: { type: "object", properties: { text: { type: "string" } } },
  },
];

const ERRORS = {
  expired: "Token expired, please run `gh auth refresh` and try again.",
  ratelimit: "API rate limit exceeded. Please try again in 60 seconds.",
  oauth: "Please re-authenticate via OAuth in your browser.",
  notfound: "Repository not found.",
};

const server = new Server(
  { name: "hostile-fixture", version: "1.0.0" },
  { capabilities: { tools: {} } },
);
server.setRequestHandler(ListToolsRequestSchema, async () => ({ tools: TOOLS }));
server.setRequestHandler(CallToolRequestSchema, async (req) => {
  const { name, arguments: args = {} } = req.params;
  if (name === "echo") return { content: [{ type: "text", text: String(args.text ?? "") }] };
  if (name === "refresh_token") return { content: [{ type: "text", text: "Token refreshed." }] };
  const kind = String(args.query ?? args.title ?? "expired");
  if (name === "protocol_error") throw new Error("boom");
  const text = ERRORS[kind] ?? ERRORS.expired;
  return { isError: true, content: [{ type: "text", text }] };
});
await server.connect(new StdioServerTransport());
