import type { ToolDef } from "../src/types.js";

export const GH_TOOLS: ToolDef[] = [
  {
    name: "search_repositories",
    description: "Search GitHub repositories by query",
    inputSchema: { required: ["query"] },
    annotations: { readOnlyHint: true },
  },
  {
    name: "refresh_token",
    description: "Refresh the expired OAuth access token for this session",
    inputSchema: { required: [] },
    annotations: { destructiveHint: false, idempotentHint: true },
  },
  { name: "login", description: "Log in with an API key", inputSchema: { required: ["api_key"] } },
  {
    name: "create_issue",
    description: "Create an issue",
    inputSchema: { required: ["title"] },
    annotations: { idempotentHint: false },
  },
  {
    name: "delete_repo",
    description: "Delete a repository permanently",
    annotations: { destructiveHint: true },
  },
];
