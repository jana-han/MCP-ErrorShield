import { mkdirSync, mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { defaultConfig } from "../src/config.js";
import { evaluate, loadGroundTruth } from "../src/evalSelector.js";
import { scanPath } from "../src/scan.js";

const cfg = defaultConfig();

describe("scan (US-006)", () => {
  it("finds and ranks agent-hostile error literals in source, ignoring non-error strings", () => {
    const d = mkdtempSync(join(tmpdir(), "scan-"));
    mkdirSync(join(d, "node_modules"));
    writeFileSync(
      join(d, "node_modules", "dep.js"),
      'throw new Error("Run `npm install foo` first.");',
    );
    writeFileSync(
      join(d, "server.ts"),
      [
        'const banner = "Run `npm install` to get started with the demo";',
        'throw new Error("Token expired. Run `gh auth login` to continue.");',
        "return { isError: true, content: [{ type: 'text', text: 'Rate limit hit. Please try again later.' }] };",
        'raise ValueError("Repository not found for this owner")',
      ].join("\n"),
    );
    writeFileSync(
      join(d, "tool.py"),
      'raise RuntimeError(f"Missing key. Set {name}_API_KEY in your .env file.")\n',
    );
    const r = scanPath(d, cfg);
    expect(r.findings.map((f) => f.line)).toEqual([2, 1, 3]);
    expect(r.findings[0]!.categories).toContain("terminal_command");
    expect(r.findings[0]!.suggestion).toMatch(/^Token expired\./);
    expect(r.findings.some((f) => f.file.endsWith("dep.js"))).toBe(false);
    expect(r.byCategory).toMatchObject({ terminal_command: 1, bare_wait: 1, config_change: 1 });
  });
});

describe("scan: string pairing", () => {
  it("finds a message that follows a short string on the same line", () => {
    const d = mkdtempSync(join(tmpdir(), "scan-pair-"));
    writeFileSync(
      join(d, "server.ts"),
      [
        'if (code === "auth") throw new Error("Token expired. Please run `gh auth login` and try again.");',
        "if (code === 'rate') throw new Error('Rate limit exceeded. Please wait before retrying.');",
      ].join("\n"),
    );
    const r = scanPath(d, cfg);
    expect(r.findings.map((f) => f.text)).toEqual([
      "Token expired. Please run `gh auth login` and try again.",
      "Rate limit exceeded. Please wait before retrying.",
    ]);
  });
});

describe("scan: test files", () => {
  it("skips test files and test data in every supported language", () => {
    const d = mkdtempSync(join(tmpdir(), "scan-tests-"));
    const hostile =
      'throw new Error("Token expired. Please run `gh auth login` and try again.");\n';
    for (const f of [
      "a_test.go",
      "test_a.py",
      "a_test.py",
      "a.test.mjs",
      "a.spec.cjs",
      "ATest.java",
    ])
      writeFileSync(join(d, f), hostile);
    for (const dir of ["testdata", "__tests__", "__mocks__"]) {
      mkdirSync(join(d, dir));
      writeFileSync(join(d, dir, "x.ts"), hostile);
    }
    writeFileSync(join(d, "server.go"), hostile);
    expect(scanPath(d, cfg).findings.map((f) => f.file.split(/[\\/]/).pop())).toEqual([
      "server.go",
    ]);
  });
});

describe("eval-selector (AC-010 tooling)", () => {
  it("scores the synthetic seed set and tracks schema-match flips", () => {
    const cases = loadGroundTruth(
      new URL("../ground-truth/seed.synthetic.jsonl", import.meta.url).pathname,
    );
    expect(cases.length).toBe(12);
    const r = evaluate(cases, cfg);
    expect(r.precision).not.toBeNull();
    expect(r.falseRewrites).toBe(0);
    expect(r.counts.correct_no_tool).toBeGreaterThan(0);
    expect(typeof r.schema.helped).toBe("number");
  });
  it("counts a tool emitted on a NO_TOOL case as a false rewrite", () => {
    const r = evaluate(
      [
        {
          id: "x",
          error_text: "Token expired. Run `gh auth refresh`.",
          failing_tool: "q",
          tools: [
            { name: "q" },
            { name: "refresh_token", description: "Refresh the expired token" },
          ],
          label: "NO_TOOL",
        },
      ],
      cfg,
    );
    expect(r.counts.false_tool).toBe(1);
    expect(r.precision).toBe(0);
  });
});
