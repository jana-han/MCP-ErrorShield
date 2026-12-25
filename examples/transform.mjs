// Use ErrorShield as a library: transform one tool error without running the proxy.
//
//   npm run build && node examples/transform.mjs
//
// Inside this repository the package imports itself by name. In your own project, install it and
// keep the same import.
import { defaultConfig, transform } from "mcp-errorshield";

const tools = [
  {
    name: "refresh_token",
    description: "Refresh the GitHub token when it has expired.",
    inputSchema: { type: "object", properties: {} },
  },
  {
    name: "search_repositories",
    description: "Search GitHub repositories.",
    inputSchema: { type: "object", properties: { query: { type: "string" } } },
    annotations: { readOnlyHint: true },
  },
];

const errors = [
  "Bad credentials. Run `gh auth login` to re-authenticate.",
  "Token expired, please run `gh auth refresh` and try again.",
  "API rate limit exceeded. Please try again in 60 seconds.",
];

const cfg = defaultConfig();
for (const errorText of errors) {
  for (const mode of ["delete_only", "rewrite_all"]) {
    const r = transform({ errorText, failingTool: "search_repositories", tools, mode }, cfg);
    console.log(`${mode.padEnd(11)} ${r.output}`);
  }
  console.log();
}
