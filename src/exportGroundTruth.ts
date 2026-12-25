/**
 * Turn observe-mode logs into unlabeled ground-truth cases (ground-truth/template.jsonl format), so real
 * errors can be labeled by two annotators and scored with `eval-selector --labels`.
 *
 * - One case per distinct error: the same server, tool and text (numbers and ids normalised) is merged
 *   and counted.
 * - Each case points at the tools/list snapshot the proxy scored it against, copied next to the cases.
 * - Obvious secrets and personal data are redacted by default. This is a safety net, not a guarantee:
 *   read the file before committing or sharing it.
 * - ErrorShield's own choice is NOT written into the cases, so annotators label without seeing it.
 * - Re-running appends only new errors and keeps existing ids, so the file can grow over weeks.
 */
import { copyFileSync, existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { DetectionEvent, ShieldEvent } from "./events.js";
import { safeName } from "./toolsSnapshot.js";

export interface ExportOptions {
  outDir: string;
  /** Base file name: `<name>.unlabeled.jsonl` and `<name>.labels-template.jsonl`. */
  name: string;
  /** Directory holding the proxy's tools/list snapshots. */
  snapshotDir: string;
  server?: string;
  since?: string;
  redact?: boolean;
}

export interface ExportedCase {
  id: string;
  server: string;
  error_text: string;
  failing_tool: string;
  tools_file?: string;
  label: null;
  source: string;
  occurrences: number;
  first_seen: string;
  last_seen: string;
  truncated?: boolean;
  redactions?: number;
  replay_validated: false;
}

export interface ExportResult {
  casesPath: string;
  labelsPath: string;
  added: ExportedCase[];
  existing: number;
  seen: number;
  missingTools: number;
  truncated: number;
  redactions: number;
}

const SECRET_RULES: Array<[RegExp, string]> = [
  [/\b(Bearer|Basic|token|Token)\s+[A-Za-z0-9._~+/-]{12,}=*/g, "$1 <redacted>"],
  [/\b(?:sk|pk|rk)-[A-Za-z0-9_-]{16,}\b/g, "<redacted-key>"],
  [/\b(?:gh[pousr]_[A-Za-z0-9]{20,}|github_pat_[A-Za-z0-9_]{20,})\b/g, "<redacted-key>"],
  [/\bxox[abprs]-[A-Za-z0-9-]{10,}\b/g, "<redacted-key>"],
  [/\b(?:AKIA|ASIA)[A-Z0-9]{16}\b/g, "<redacted-key>"],
  [/\beyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}/g, "<redacted-jwt>"],
  [
    /([?&](?:token|access_token|key|api_key|apikey|sig|signature|secret|password|code)=)[^&\s"'`)]+/gi,
    "$1<redacted>",
  ],
  [
    /\b((?:api[_-]?key|secret|password|passwd|token)\s*[:=]\s*)["']?[^\s"',;)]{6,}["']?/gi,
    "$1<redacted>",
  ],
  [/[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g, "<email>"],
  [/(\/(?:Users|home)\/)[^/\s"'`]+/g, "$1<user>"],
  [/([A-Za-z]:\\Users\\)[^\\\s"'`]+/g, "$1<user>"],
  [/\b[A-Fa-f0-9]{32,}\b/g, "<redacted-hex>"],
];

/** Replace likely secrets and personal data. Returns the text and how many replacements were made. */
export function redact(text: string): { text: string; count: number } {
  let count = 0;
  let out = text;
  for (const [re, rep] of SECRET_RULES) {
    out = out.replace(re, (...args: unknown[]) => {
      count++;
      const groups = args.slice(1, -2) as Array<string | undefined>;
      return rep.replace(/\$(\d)/g, (_, n: string) => groups[Number(n) - 1] ?? "");
    });
  }
  return { text: out, count };
}

/** Dedup key: ids, numbers and timestamps vary between occurrences of the same error. */
export function normalise(text: string): string {
  return text
    .replace(/\b[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}\b/gi, "<uuid>")
    .replace(/\b\d{4}-\d\d-\d\dT[\d:.]+Z?\b/g, "<time>")
    .replace(/\b[0-9a-f]{12,}\b/gi, "<hex>")
    .replace(/\d+/g, "#")
    .replace(/\s+/g, " ")
    .trim()
    .toLowerCase();
}

function readCases(path: string): ExportedCase[] {
  if (!existsSync(path)) return [];
  return readFileSync(path, "utf8")
    .split("\n")
    .filter((l) => l.trim() && !l.trim().startsWith("//"))
    .map((l) => JSON.parse(l) as ExportedCase);
}

function keyOf(server: string, tool: string, text: string): string {
  return `${server}\u0000${tool}\u0000${normalise(text)}`;
}

export function exportGroundTruth(events: ShieldEvent[], opts: ExportOptions): ExportResult {
  const redactOn = opts.redact ?? true;
  const casesPath = join(opts.outDir, `${opts.name}.unlabeled.jsonl`);
  const labelsPath = join(opts.outDir, `${opts.name}.labels-template.jsonl`);
  const existing = readCases(casesPath);
  // Existing cases are matched by their stored (already redacted) text; redaction is deterministic, so a
  // re-export of the same raw error lands on the same key.
  const known = new Set(existing.map((c) => keyOf(c.server, c.failing_tool, c.error_text)));
  const nextNum = new Map<string, number>();
  for (const c of existing) {
    const m = /-(\d+)$/.exec(c.id);
    const base = safeName(c.server);
    if (m) nextNum.set(base, Math.max(nextNum.get(base) ?? 0, Number(m[1])));
  }

  const detections = events.filter(
    (e): e is DetectionEvent =>
      e.type === "detection" &&
      (!opts.server || e.server === opts.server) &&
      (!opts.since || e.ts >= opts.since),
  );
  const fresh = new Map<string, ExportedCase & { snapshot?: string }>();
  let redactions = 0;
  for (const e of detections) {
    const truncated = e.original.endsWith("…") && e.original.length > 1000;
    const r = redactOn ? redact(e.original) : { text: e.original, count: 0 };
    const key = keyOf(e.server, e.tool, r.text);
    if (known.has(key)) continue;
    const prev = fresh.get(key);
    if (prev) {
      prev.occurrences++;
      prev.last_seen = e.ts;
      if (e.toolsSnapshot) prev.snapshot = e.toolsSnapshot; // the newest tool list for this error
      continue;
    }
    redactions += r.count;
    fresh.set(key, {
      id: "",
      server: e.server,
      error_text: r.text,
      failing_tool: e.tool,
      label: null,
      source: `observe:${e.ts}`,
      occurrences: 1,
      first_seen: e.ts,
      last_seen: e.ts,
      ...(truncated ? { truncated: true } : {}),
      ...(r.count ? { redactions: r.count } : {}),
      replay_validated: false,
      snapshot: e.toolsSnapshot,
    });
  }

  mkdirSync(join(opts.outDir, "tools"), { recursive: true });
  const added: ExportedCase[] = [];
  let missingTools = 0;
  for (const c of [...fresh.values()].sort((a, b) => a.first_seen.localeCompare(b.first_seen))) {
    const base = safeName(c.server);
    const n = (nextNum.get(base) ?? 0) + 1;
    nextNum.set(base, n);
    const { snapshot, ...rest } = c;
    const out: ExportedCase = { ...rest, id: `${base}-${String(n).padStart(3, "0")}` };
    const src = snapshot ? join(opts.snapshotDir, snapshot) : undefined;
    if (snapshot && src && existsSync(src)) {
      const dest = join(opts.outDir, "tools", snapshot);
      if (!existsSync(dest)) copyFileSync(src, dest);
      out.tools_file = `tools/${snapshot}`;
    } else {
      missingTools++;
    }
    added.push(out);
  }

  const all = [...existing, ...added];
  const header =
    "// Unlabeled cases from observe mode. Label with docs/labeling-rubric.md; keep this file as exported.\n";
  writeFileSync(
    casesPath,
    header + all.map((c) => JSON.stringify(c)).join("\n") + (all.length ? "\n" : ""),
  );
  const labelHeader =
    '// Copy to annotator-a.jsonl and annotator-b.jsonl; each annotator replaces null with a tool list or "NO_TOOL", alone.\n';
  writeFileSync(
    labelsPath,
    labelHeader +
      all.map((c) => JSON.stringify({ id: c.id, label: null })).join("\n") +
      (all.length ? "\n" : ""),
  );
  return {
    casesPath,
    labelsPath,
    added,
    existing: existing.length,
    seen: detections.length,
    missingTools,
    truncated: added.filter((c) => c.truncated).length,
    redactions,
  };
}
