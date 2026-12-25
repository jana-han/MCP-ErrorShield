import { describe, expect, it } from "vitest";
import { defaultConfig } from "../src/config.js";
import { transform } from "../src/rewriter.js";
import type { ToolDef } from "../src/types.js";

describe("latency (< 50 ms per tool call)", () => {
  it("transform p99 stays far below 50 ms with 100 tools", () => {
    const cfg = defaultConfig();
    const tools: ToolDef[] = Array.from({ length: 100 }, (_, i) => ({
      name: `tool_${i}_${i % 7 === 0 ? "refresh_token" : "list_items"}`,
      description: `Tool number ${i} that lists items, refreshes tokens or searches the session catalogue`,
      inputSchema: { required: i % 3 ? ["id"] : [] },
    }));
    const msg =
      "OAuth token expired for this session. Please run `gh auth refresh`, then visit https://github.com/settings/tokens and try again later.";
    const times: number[] = [];
    for (let i = 0; i < 300; i++) {
      const t0 = performance.now();
      transform(
        { errorText: msg, failingTool: "tool_1_list_items", tools, mode: "rewrite_all" },
        cfg,
      );
      times.push(performance.now() - t0);
    }
    times.sort((a, b) => a - b);
    expect(times[Math.floor(times.length * 0.99)]!).toBeLessThan(50);
  });
});
