// Sample MCP server source with agent-hostile error messages. Used by the GitHub Action self-test in CI.
export function fail(code: string): never {
  if (code === "auth") throw new Error("Token expired. Please run `gh auth login` and try again.");
  if (code === "key")
    throw new Error("Missing API key. Add NOTES_API_KEY to your claude_desktop_config.json.");
  if (code === "rate") throw new Error("Rate limit exceeded. Please wait before retrying.");
  throw new Error("Not found");
}
