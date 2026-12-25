/**
 * `scan`: static scan of an MCP server's source for agent-hostile error messages (US-006).
 *
 * Extracts string literals that sit in an error context (throw/raise/Error(/isError/…), runs the
 * same detector the proxy uses, and ranks the findings with a suggested fix at source.
 */
import { readdirSync, readFileSync, type Stats, statSync } from "node:fs";
import { extname, join, relative } from "node:path";
import type { Config } from "./config.js";
import { transform } from "./rewriter.js";
import type { PatternCategory, ToolDef, TransformResult } from "./types.js";

const EXTS = new Set([
  ".ts",
  ".tsx",
  ".js",
  ".mjs",
  ".cjs",
  ".py",
  ".go",
  ".rs",
  ".java",
  ".kt",
  ".rb",
  ".cs",
  ".php",
  ".swift",
]);
const SKIP_DIRS = new Set([
  "node_modules",
  ".git",
  "dist",
  "build",
  "out",
  "vendor",
  "target",
  "__pycache__",
  ".venv",
  "venv",
  "coverage",
  ".next",
  "testdata",
  "__tests__",
  "__mocks__",
]);
// Test files in any supported language: foo.test.ts, foo.spec.mjs, foo.d.ts, foo_test.go, test_foo.py, foo_test.py, FooTest.java
const TEST_FILE =
  /(?:\.(?:test|spec)\.[cm]?[jt]sx?|\.d\.[cm]?ts|_test\.(?:go|py|rb)|_spec\.rb|(?:Test|Tests)\.(?:java|kt|cs|swift))$|^test_[^/]*\.py$/;
const ERROR_CONTEXT =
  /\b(?:throw|raise|reject|panic|bail!?|anyhow!?|errors?\.New|fmt\.Errorf|Error|Exception|isError|is_error|McpError|ToolError|err(?:or)?Message|error_message|fail(?:ed|ure)?|abort)\b/i;
// Match every string literal, short ones too, so quotes pair up correctly: with a minimum length here,
// `if (c === "auth") throw new Error("…")` would match `") throw new Error("` instead of the message.
// Literals shorter than MIN_LITERAL are dropped after matching.
const STRING_RE = /(?:[rbuf]{0,2})("(?:[^"\\\n]|\\.)*"|'(?:[^'\\\n]|\\.)*'|`(?:[^`\\]|\\.)*`)/g;
const MIN_LITERAL = 12;

export interface ScanFinding {
  file: string;
  line: number;
  text: string;
  categories: PatternCategory[];
  rules: string[];
  suggestion: string;
  action: TransformResult["proposedAction"];
  hostAction: string | null;
  confidence: number;
  score: number;
}

export interface ScanResult {
  root: string;
  filesScanned: number;
  literalsExamined: number;
  findings: ScanFinding[];
  byCategory: Record<string, number>;
}

const CATEGORY_WEIGHT: Record<PatternCategory, number> = {
  terminal_command: 3,
  config_change: 3,
  web_page: 2,
  bare_wait: 2,
};

function* walk(dir: string): Generator<string> {
  let entries: string[];
  try {
    entries = readdirSync(dir);
  } catch {
    return;
  }
  for (const name of entries.sort()) {
    if (SKIP_DIRS.has(name) || name.startsWith(".")) continue;
    const p = join(dir, name);
    let st: Stats;
    try {
      st = statSync(p);
    } catch {
      continue;
    }
    if (st.isDirectory()) yield* walk(p);
    else if (EXTS.has(extname(name)) && st.size < 2_000_000 && !TEST_FILE.test(name)) yield p;
  }
}

function unquote(lit: string): string {
  const body = lit.slice(1, -1);
  return body
    .replace(/\$\{[^}]*\}/g, "{x}")
    .replace(/\\n/g, " ")
    .replace(/\\t/g, " ")
    .replace(/\\(["'`\\])/g, "$1");
}

export function scanPath(root: string, cfg: Config, tools: ToolDef[] = []): ScanResult {
  const files = statSync(root).isDirectory() ? [...walk(root)] : [root];
  const findings: ScanFinding[] = [];
  let literals = 0;
  for (const file of files) {
    const lines = readFileSync(file, "utf8").split("\n");
    lines.forEach((line, i) => {
      const window = lines.slice(Math.max(0, i - 2), i + 1).join("\n");
      if (!ERROR_CONTEXT.test(window)) return;
      for (const m of line.matchAll(STRING_RE)) {
        if (m[1]!.length - 2 < MIN_LITERAL) continue;
        const text = unquote(m[1]!);
        if (!/\s/.test(text)) continue;
        literals++;
        const r = transform({ errorText: text, tools, mode: "rewrite_all" }, cfg);
        if (!r.detections.length) continue;
        const cats = r.detections.map((d) => d.category);
        const suggestion =
          r.proposedAction === "rewrite_tool"
            ? r.rewritten
            : r.proposedAction === "host_action"
              ? `${r.deleted}  (host must act: ${r.hostAction}; name a server tool instead if one exists)`
              : `${r.deleted}${tools.length ? "" : "  (pass --tools to get tool-call suggestions)"}`;
        findings.push({
          file: relative(process.cwd(), file) || file,
          line: i + 1,
          text,
          categories: cats,
          rules: r.detections.map((d) => d.rule),
          suggestion,
          action: r.proposedAction,
          hostAction: r.hostAction,
          confidence: r.selection?.confidence ?? 0,
          score: cats.reduce((a, c) => a + CATEGORY_WEIGHT[c], 0),
        });
      }
    });
  }
  findings.sort((a, b) => b.score - a.score || a.file.localeCompare(b.file) || a.line - b.line);
  const byCategory: Record<string, number> = {};
  for (const f of findings)
    for (const c of new Set(f.categories)) byCategory[c] = (byCategory[c] ?? 0) + 1;
  return { root, filesScanned: files.length, literalsExamined: literals, findings, byCategory };
}

export function renderScanMarkdown(r: ScanResult): string {
  const out = [
    `# Agent-hostile error messages in ${r.root}`,
    "",
    `Scanned ${r.filesScanned} files, ${r.literalsExamined} error-context string literals; **${r.findings.length} tell the caller to do something an agent cannot do.**`,
    "",
    Object.entries(r.byCategory)
      .map(([k, v]) => `- ${k}: ${v}`)
      .join("\n"),
    "",
    "| # | Location | Category | Message | Suggested fix at source |",
    "|---|---|---|---|---|",
  ];
  const esc = (s: string) => s.replace(/\|/g, "\\|");
  r.findings.forEach((f, i) => {
    out.push(
      `| ${i + 1} | \`${f.file}:${f.line}\` | ${[...new Set(f.categories)].join(", ")} | ${esc(f.text)} | ${esc(f.suggestion)} |`,
    );
  });
  return out.join("\n");
}
