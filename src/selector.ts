/**
 * Tool selector — Section 6.1 of the PRD.
 *
 * Deterministic, rule-based, no embeddings, no LLM calls. Given the same error text, failing tool
 * and tools/list, it always produces the same result.
 *
 * confidence = Σ(signal_score × weight); threshold ≥ min_confidence (0.8) to rewrite.
 */
import type { Config } from "./config.js";
import { effectiveWeights } from "./config.js";
import type { ErrorContext, Selection, SignalScores, ToolCandidate, ToolDef } from "./types.js";

// ---------------------------------------------------------------------------
// Error-context extraction (rule-based keyword lists, Section 6.1)
// ---------------------------------------------------------------------------

/** Order doubles as the tie-break when two contexts match the same number of keywords. */
export const CONTEXT_KEYWORDS: Array<[ErrorContext, RegExp[]]> = [
  [
    "retry",
    [
      /\brate[\s_-]?limit(?:ed|s|ing)?\b/,
      /\b429\b/,
      /\btoo many requests\b/,
      /\btime[\s_-]?out\b|\btimed out\b/,
    ],
  ],
  ["credential_set", [/\binvalid\b/, /\bmissing\b/, /\bcredentials?\b/, /\bapi[\s_-]?key\b/]],
  [
    "auth_refresh",
    [/\bexpir(?:ed|es|y|ation)\b/, /\btokens?\b/, /\bsessions?\b/, /\brenew(?:al|ed)?\b/],
  ],
  [
    "setup",
    [
      /\bconfig\b|\bconfigured\b|\bconfiguration\b/,
      /\bconfigure\b/,
      /\bset[\s_-]?up\b/,
      /\binitiali[sz](?:e|ed|ation)\b/,
    ],
  ],
];

/**
 * @param hints extra matched keywords per context from the detector — a detected bare-wait step
 *   ("Wait before retrying.") counts as one `retry` match.
 */
export function extractContext(
  errorText: string,
  hints: Partial<Record<ErrorContext, string[]>> = {},
): { context: ErrorContext | null; matched: string[] } {
  const t = errorText.toLowerCase();
  let best: { context: ErrorContext | null; matched: string[] } = { context: null, matched: [] };
  for (const [ctx, patterns] of CONTEXT_KEYWORDS) {
    const matched = [
      ...patterns.map((p) => t.match(p)?.[0]).filter((m): m is string => !!m),
      ...(hints[ctx] ?? []),
    ];
    if (matched.length > best.matched.length) best = { context: ctx, matched };
  }
  return best;
}

/** Keywords that describe a tool able to perform the recovery for each context. */
const RECOVERY_KEYWORDS: Record<Exclude<ErrorContext, "retry">, string[]> = {
  auth_refresh: [
    "refresh",
    "renew",
    "reauthenticate",
    "re-authenticate",
    "token",
    "session",
    "login",
    "log in",
    "sign in",
    "authenticate",
  ],
  credential_set: [
    "credential",
    "credentials",
    "api key",
    "key",
    "token",
    "login",
    "log in",
    "sign in",
    "authenticate",
    "auth",
  ],
  setup: ["setup", "set up", "configure", "configuration", "initialize", "init", "install"],
};

/** Canonical recovery tool names per context (name-match targets). */
const CANONICAL_NAMES: Record<Exclude<ErrorContext, "retry">, string[]> = {
  auth_refresh: [
    "refresh_token",
    "refresh",
    "refresh_auth",
    "refresh_session",
    "renew_token",
    "reauthenticate",
  ],
  credential_set: ["set_credentials", "set_api_key", "set_token", "authenticate", "login"],
  setup: ["setup", "configure", "initialize", "init"],
};

/** Parameter names each context implies (schema-match targets). */
const IMPLIED_PARAMS: Record<Exclude<ErrorContext, "retry">, string[]> = {
  auth_refresh: ["refresh_token", "token", "session", "session_id"],
  credential_set: [
    "api_key",
    "apikey",
    "key",
    "token",
    "credentials",
    "credential",
    "username",
    "password",
    "client_id",
    "client_secret",
    "secret",
  ],
  setup: ["config", "configuration", "settings", "path", "workspace", "project"],
};

/** Synonym groups for name matching (login↔signin, refresh↔renew, …). */
const SYNONYM_GROUPS: string[][] = [
  ["login", "signin", "logon", "authenticate", "auth", "authorize"],
  ["refresh", "renew", "reauthenticate", "reauth", "rotate"],
  ["setup", "configure", "config", "init", "initialize", "bootstrap"],
  ["credentials", "credential", "creds", "apikey", "api_key", "key", "token", "secret"],
  ["start", "begin", "create", "new"],
];

const STOPWORDS = new Set(
  "a an the to of for in on at by with and or is are was were be been it this that your you please from as not no can could should would will may might must have has had do does did if then than but so into via".split(
    " ",
  ),
);

function normalizeName(name: string): string {
  return name
    .replace(/([a-z0-9])([A-Z])/g, "$1_$2")
    .toLowerCase()
    .replace(/sign[_-]?in/g, "signin")
    .replace(/log[_-]?in/g, "login")
    .replace(/log[_-]?on/g, "logon")
    .replace(/api[_-]?key/g, "apikey")
    .replace(/re[_-]auth/g, "reauth")
    .replace(/set[_-]up/g, "setup")
    .replace(/[^a-z0-9]+/g, "_")
    .replace(/^_+|_+$/g, "");
}

function synonymKey(token: string): string {
  for (let i = 0; i < SYNONYM_GROUPS.length; i++)
    if (SYNONYM_GROUPS[i]!.includes(token)) return `#${i}`;
  return token;
}

function tokens(text: string): string[] {
  return text
    .toLowerCase()
    .replace(/[^a-z0-9\s_-]/g, " ")
    .split(/[\s_-]+/)
    .filter((w) => w.length > 1 && !STOPWORDS.has(w));
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

// ---------------------------------------------------------------------------
// Signals
// ---------------------------------------------------------------------------

interface NameMatch {
  score: number;
  why: string;
}

export function nameMatch(toolName: string, targets: string[]): NameMatch {
  const n = normalizeName(toolName);
  const nTokens = n.split("_");
  const nSyn = nTokens.map(synonymKey).join("_");
  let best: NameMatch = { score: 0, why: "no match" };
  const consider = (score: number, why: string) => {
    if (score > best.score) best = { score, why };
  };
  for (const raw of targets) {
    const t = normalizeName(raw);
    if (!t) continue;
    if (n === t) consider(1, `exact '${raw}'`);
    else if (n.startsWith(`${t}_`) || n.endsWith(`_${t}`)) consider(0.8, `prefix/suffix '${raw}'`);
    else if (nSyn === t.split("_").map(synonymKey).join("_")) consider(0.7, `synonym of '${raw}'`);
    else if (
      n.includes(t) ||
      t.includes(n) ||
      t
        .split("_")
        .map(synonymKey)
        .some(
          (k) =>
            k.startsWith("#") && nTokens.map(synonymKey).includes(k) && !["#3", "#4"].includes(k),
        )
    )
      consider(0.5, `substring/partial '${raw}'`);
  }
  return best;
}

function descriptionMatch(tool: ToolDef, errorText: string): number {
  const desc = tokens(`${tool.description ?? ""}`);
  if (!desc.length) return 0;
  const errTokens = new Set(tokens(errorText));
  const hits = new Set(desc.filter((w) => errTokens.has(w)));
  const lengthFactor = Math.min(1, Math.sqrt(30 / Math.max(30, desc.length)));
  return round(Math.min(1, hits.size / 2) * lengthFactor);
}

function contextMatch(tool: ToolDef, context: Exclude<ErrorContext, "retry">): number {
  const hay = ` ${(tool.description ?? "").toLowerCase()} ${normalizeName(tool.name).replace(/_/g, " ")} `;
  const hits = RECOVERY_KEYWORDS[context].filter((k) =>
    new RegExp(`\\b${escapeRe(k)}\\b`).test(hay),
  );
  return round(Math.min(1, hits.length / 2));
}

function paramMatches(param: string, implied: string[]): boolean {
  const p = normalizeName(param);
  return implied.some(
    (i) => p === i || p.split("_").includes(i) || p.endsWith(`_${i}`) || p.startsWith(`${i}_`),
  );
}

function schemaMatch(
  tool: ToolDef,
  context: Exclude<ErrorContext, "retry">,
  errorText: string,
): number {
  const required = tool.inputSchema?.required ?? [];
  const implied = [...IMPLIED_PARAMS[context]];
  // Any parameter name literally mentioned in the error text is implied too.
  for (const p of Object.keys(tool.inputSchema?.properties ?? {})) {
    if (new RegExp(`\\b${escapeRe(p)}\\b`, "i").test(errorText)) implied.push(normalizeName(p));
  }
  if (required.length === 0) return 0.5; // nothing required, nothing contradicted: soft partial
  const matched = required.filter((r) => paramMatches(r, implied)).length;
  if (matched === required.length) return 1;
  if (matched > 0) return 0.5;
  return 0;
}

function metadataMatch(tool: ToolDef, context: ErrorContext, isFailingTool: boolean): number {
  const a = tool.annotations;
  if (a?.destructiveHint === true) return 0;
  if (context === "retry") {
    if (!isFailingTool) return 0;
    if (a?.readOnlyHint === true || a?.idempotentHint === true) return 1;
    return 0.5;
  }
  if (a && (a.destructiveHint === false || a.readOnlyHint === true)) return 1;
  return 0.5;
}

function round(n: number): number {
  return Math.round(n * 1000) / 1000;
}

// ---------------------------------------------------------------------------
// Selection
// ---------------------------------------------------------------------------

export interface SelectInput {
  errorText: string;
  /** The tool whose call produced the error (the call to repeat on retry). */
  failingTool?: string;
  tools: ToolDef[];
  contextHints?: Partial<Record<ErrorContext, string[]>>;
}

export function scoreTools(
  input: SelectInput,
  cfg: Config,
  context: ErrorContext,
): { candidates: ToolCandidate[]; why: Map<string, string> } {
  const w = effectiveWeights(cfg);
  const why = new Map<string, string>();
  const mentioned = input.tools
    .filter(
      (t) =>
        t.name.length > 2 &&
        new RegExp(`(?<![\\w-])${escapeRe(t.name)}(?![\\w-])`).test(input.errorText),
    )
    .map((t) => t.name);

  const candidates = input.tools.map((tool, listIndex): ToolCandidate => {
    const isFailing = tool.name === input.failingTool;
    let signals: SignalScores;
    let nameWhy: string;
    if (context === "retry") {
      const nm = isFailing
        ? { score: 1, why: "failing tool (call to repeat)" }
        : nameMatch(tool.name, mentioned);
      nameWhy = nm.why;
      signals = {
        name_match: nm.score,
        // In retry context the failing tool by definition performs the failed operation.
        description_match: isFailing ? 1 : 0,
        error_context_match: isFailing ? 1 : 0,
        schema_match: isFailing ? 1 : 0,
        metadata_match: metadataMatch(tool, context, isFailing),
      };
    } else {
      const nm = nameMatch(tool.name, [...mentioned, ...CANONICAL_NAMES[context]]);
      nameWhy = nm.why;
      signals = {
        name_match: nm.score,
        description_match: descriptionMatch(tool, input.errorText),
        error_context_match: contextMatch(tool, context),
        schema_match: cfg.tool_selection.schema_match.enabled
          ? schemaMatch(tool, context, input.errorText)
          : 0,
        metadata_match: metadataMatch(tool, context, isFailing),
      };
    }
    const confidence = round(
      signals.name_match * w.name_match +
        signals.description_match * w.description_match +
        signals.error_context_match * w.error_context_match +
        signals.schema_match * w.schema_match +
        signals.metadata_match * w.metadata_match,
    );
    why.set(tool.name, nameWhy);
    return {
      tool: tool.name,
      confidence,
      signals,
      requiredParams: tool.inputSchema?.required?.length ?? 0,
      listIndex,
    };
  });
  return { candidates, why };
}

function fmtSignals(c: ToolCandidate): string {
  const s = c.signals;
  return `name ${s.name_match.toFixed(2)}, desc ${s.description_match.toFixed(2)}, ctx ${s.error_context_match.toFixed(2)}, schema ${s.schema_match.toFixed(2)}, meta ${s.metadata_match.toFixed(2)}`;
}

/**
 * Rank tools and pick one, applying the Section 6.1 tie-breaking rules:
 *   within tie_margin of the top: (1) higher error-context match, (2) higher name match,
 *   (3) fewer required parameters, then — if the top two are both ≥ threshold and still tied
 *   after rules 1–3 — fall back to deletion (rule 5); otherwise (4) tools/list order.
 */
export function selectTool(input: SelectInput, cfg: Config): Selection {
  const { context, matched } = extractContext(input.errorText, input.contextHints);
  const min = cfg.tool_selection.min_confidence;
  const rationale: string[] = [];
  if (!context) {
    rationale.push(
      "no error context matched (retry/credential_set/auth_refresh/setup) → no tool can be selected",
    );
    return {
      context: null,
      tool: null,
      confidence: 0,
      candidates: [],
      rationale,
      ambiguous: false,
    };
  }
  rationale.push(`context=${context} (matched: ${matched.join(", ")})`);
  if (!input.tools.length) {
    rationale.push("tools/list unknown or empty → no tool can be selected");
    return { context, tool: null, confidence: 0, candidates: [], rationale, ambiguous: false };
  }
  if (context === "retry" && !input.failingTool) {
    rationale.push("retry context but the failing tool is unknown → no tool can be selected");
  }

  const { candidates, why } = scoreTools(input, cfg, context);
  const top = Math.max(...candidates.map((c) => c.confidence));
  const margin = cfg.tool_selection.tie_margin;
  const group = candidates.filter((c) => c.confidence >= top - margin - 1e-9);
  const rest = candidates
    .filter((c) => c.confidence < top - margin - 1e-9)
    .sort((a, b) => b.confidence - a.confidence || a.listIndex - b.listIndex);
  const byRules = (a: ToolCandidate, b: ToolCandidate) =>
    b.signals.error_context_match - a.signals.error_context_match ||
    b.signals.name_match - a.signals.name_match ||
    a.requiredParams - b.requiredParams;
  group.sort((a, b) => byRules(a, b) || a.listIndex - b.listIndex);
  const ranked = [...group, ...rest];
  const best = ranked[0]!;
  const second = ranked[1];

  rationale.push(
    `top: ${best.tool} ${best.confidence.toFixed(2)} [${fmtSignals(best)}; name: ${why.get(best.tool)}]`,
  );
  if (second)
    rationale.push(
      `runner-up: ${second.tool} ${second.confidence.toFixed(2)} [${fmtSignals(second)}]`,
    );

  let ambiguous = false;
  if (group.length > 1) {
    rationale.push(`tie group (within ${margin}): ${group.map((g) => g.tool).join(", ")}`);
    if (
      second &&
      group.includes(second) &&
      byRules(best, second) === 0 &&
      best.confidence >= min &&
      second.confidence >= min
    ) {
      ambiguous = true;
      rationale.push(
        "top two both ≥ threshold and tied after rules 1–3 → ambiguous, fall back to deletion (tie rule 5)",
      );
    }
  }

  let tool: string | null = null;
  if (ambiguous) {
    // already explained
  } else if (best.confidence >= min) {
    tool = best.tool;
    rationale.push(`selected ${best.tool} (${best.confidence.toFixed(2)} ≥ ${min})`);
  } else {
    rationale.push(`best ${best.confidence.toFixed(2)} < ${min} → fall back to deletion`);
  }
  return { context, tool, confidence: best.confidence, candidates: ranked, rationale, ambiguous };
}
