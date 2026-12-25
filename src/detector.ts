/**
 * Deterministic detector for human-oriented next steps in MCP tool error text (AC-001).
 *
 * Four categories only: terminal_command, config_change, web_page, bare_wait.
 * Confidence is binary (1.0 / 0.0). A clause is only flagged when it reads as a directive
 * (imperative, "you must…", "to fix this…") AND a category rule fires. Everything else —
 * including bare URLs and diagnostics such as "GITHUB_TOKEN is not set" — is left untouched.
 */
import type { Detection, PatternCategory } from "./types.js";

const CLI_BINARIES =
  "npx|npm|pnpm|yarn|bun|pip|pip3|pipx|uv|uvx|poetry|brew|apt|apt-get|yum|dnf|gh|gcloud|gsutil|aws|az|kubectl|helm|docker|podman|git|curl|wget|export|source|chmod|sudo|python|python3|node|deno|cargo|go|make|claude|mcp|terraform|heroku|vercel|netlify|firebase|supabase|stripe|wrangler|op|vault|ssh|ssh-add|setx";

const DIRECTIVE_START = new RegExp(
  "^(?:please\\s+|kindly\\s+|first,?\\s+|then,?\\s+|and\\s+|or\\s+)*" +
    "(?:" +
    [
      "run(?:ning)?",
      "execute",
      "type",
      "install",
      "re-?install",
      "set(?:\\s+up)?",
      "add",
      "update",
      "configure",
      "edit",
      "change",
      "define",
      "export",
      "visit",
      "go\\s+to",
      "open",
      "navigate",
      "see",
      "check",
      "refer",
      "sign\\s+in",
      "log\\s?in",
      "head\\s+(?:over\\s+)?to",
      "browse\\s+to",
      "create",
      "generate",
      "obtain",
      "get\\s+(?:a|an|your)",
      "wait",
      "retry",
      "try",
      "reload",
      "restart",
      "relaunch",
      "ensure",
      "make\\s+sure",
      "verify",
      "contact",
      "ask",
      "re-?authenticate",
      "re-?authorize",
      "authenticate",
      "authorize",
      "provide",
      "specify",
      "enable",
      "grant",
      "follow",
      "click",
      "consider",
      "upgrade",
      "download",
      "replace",
      "rotate",
      "regenerate",
      "renew",
      "copy",
      "paste",
      "store",
      "save",
      "put",
      "place",
      "use",
    ].join("|") +
    ")\\b" +
    "|^you(?:'ll)?\\s+(?:must|should|need|can|could|may|might|will\\s+need|have\\s+to)\\b" +
    "|^(?:in\\s+order\\s+)?to\\s+(?:fix|resolve|continue|proceed|authenticate|re-?authenticate|get\\s+started|get|obtain|create|generate|enable|use|access|set\\s+up|configure)\\b" +
    "|^(?:this\\s+can\\s+be\\s+fixed|this\\s+is\\s+fixed|fix\\s+this)\\b",
  "i",
);

/** Leading subordinate clauses that belong to the following step ("If this persists, visit …"). */
const SUBORDINATE_START = /^(?:if|when|once|after|before|until|unless|for|in\s+order\s+to|to)\b/i;

interface Rule {
  id: string;
  category: PatternCategory;
  test: (clause: string, ctx: RuleContext) => boolean;
}

interface RuleContext {
  toolNames: string[];
  /** The whole sentence the clause belongs to (a tool named anywhere in it makes a wait non-bare). */
  sentence?: string;
}

const URL_TOKEN = /\u0000U\d+\u0000/;
const CODE_TOKEN_RE = /\u0000C(\d+)\u0000/g;

const RULES: Rule[] = [
  // ---- terminal_command -------------------------------------------------
  {
    id: "T1:code-span-command",
    category: "terminal_command",
    test: (c, ctx) =>
      codeSpans(c, ctx).some(
        (s) =>
          new RegExp(`^(?:\\$\\s*)?(?:${CLI_BINARIES})(?:\\s|$)`, "i").test(s.trim()) ||
          /^\$\s+\S/.test(s.trim()),
      ),
  },
  {
    id: "T2:run-command",
    category: "terminal_command",
    test: (c) =>
      new RegExp(
        `\\b(?:run|running|execute|type)\\s+(?:the\\s+(?:following\\s+)?(?:command\\s+)?|this\\s+command\\s+)?["']?(?:${CLI_BINARIES})\\b`,
        "i",
      ).test(c),
  },
  {
    id: "T3:terminal-reference",
    category: "terminal_command",
    test: (c) =>
      /\b(?:in|from|using|with)\s+(?:your|the|a)\s+(?:terminal|shell|command[\s-]line|console\s+window|cli)\b/i.test(
        c,
      ),
  },
  {
    id: "T4:package-install",
    category: "terminal_command",
    test: (c) =>
      /\b(?:npm|pip|pip3|brew|apt(?:-get)?|cargo|gem|go)\s+(?:install|i|add|get)\b/i.test(c),
  },
  // ---- config_change ----------------------------------------------------
  {
    id: "C1:config-file-or-env",
    category: "config_change",
    test: (c) =>
      /\b(?:set|add|update|configure|define|provide|edit|change|specify|put|place|store|save|include|export|pass|supply)\b.*(?:(?<![\w.])\.env\b|\b(?:environment\s+variables?|env\s+vars?|config(?:uration)?\s+file|settings(?:\.json)?\b|claude_desktop_config(?:\.json)?|mcp\.json|config\.(?:json|ya?ml|toml)|(?:your|the)\s+(?:mcp\s+)?(?:config|configuration|server\s+config|client\s+config)\b))/i.test(
        c,
      ),
  },
  {
    id: "C2:set-env-var-name",
    category: "config_change",
    test: (c) =>
      /\b(?:set|export|add|provide|define|configure|specify|supply)\b[^.]*?\b[A-Z][A-Z0-9]*_[A-Z0-9_]+\b/.test(
        c,
      ),
  },
  {
    id: "C3:update-your-config",
    category: "config_change",
    test: (c) =>
      /\b(?:update|check|edit|fix|review|modify)\s+(?:your|the)\s+(?:mcp\s+)?(?:config|configuration|settings|credentials\s+file)\b/i.test(
        c,
      ),
  },
  // ---- web_page ---------------------------------------------------------
  {
    id: "W1:directive-url",
    category: "web_page",
    test: (c) => URL_TOKEN.test(c),
  },
  {
    id: "W2:browser",
    category: "web_page",
    test: (c) =>
      /\b(?:in|via|from|using|with|through)\s+(?:your|the|a)\s+(?:web\s+)?browser\b/i.test(c),
  },
  {
    id: "W3:named-web-page",
    category: "web_page",
    test: (c) =>
      /\b(?:visit|go\s+to|open|navigate\s+to|head\s+(?:over\s+)?to|log\s?in\s+to|sign\s+in\s+to|check|in|on|from|via)\s+(?:the|your)\s+(?:[\w-]+\s+){0,3}(?:dashboard|settings\s+page|developer\s+(?:portal|console|settings)|console|website|web\s*site|portal|account\s+page|billing\s+page|page)\b/i.test(
        c,
      ),
  },
  // ---- bare_wait --------------------------------------------------------
  {
    id: "B1:bare-wait",
    category: "bare_wait",
    test: (c, ctx) => {
      if (mentionsTool(ctx.sentence ?? c, ctx.toolNames)) return false;
      if (isBareWaitPhrase(c)) return true;
      const lead = stripLead(c);
      // "Wait before retrying." / "Please retry." — but not "Retry with a valid token" (that asks for a different call).
      // The verb must read as an instruction ("Retry the request.", "Wait a moment"), not a description
      // ("retry then follows the happy sequence", "retry ignores errorPath", "(retry/credential_set/…)").
      return (
        /^(?:please\s+)?(?:wait|retry|try\s+again|try\s+later|back\s*off)\b(?=\s*(?:$|[.!,;:)]|(?:later|again|in|after|shortly|soon|the|this|that|it|your|a\s+(?:moment|bit|few|minute|second)|until|before|once|now|or|and|by|if|when|for\s+(?:\d+|a\b|an\b|some))\b))/i.test(
          lead,
        ) && !/\b(?:with|using|via|after\s+\w+ing|once\s+you)\b/i.test(lead)
      );
    },
  },
];

let currentCodeSpans: string[] = [];

function codeSpans(clause: string, _ctx: RuleContext): string[] {
  const out: string[] = [];
  for (const m of clause.matchAll(CODE_TOKEN_RE)) {
    const idx = Number(m[1]);
    const s = currentCodeSpans[idx];
    if (s !== undefined) out.push(s);
  }
  return out;
}

function escapeRe(s: string): string {
  return s.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

export function mentionsTool(text: string, toolNames: string[]): boolean {
  const restored = restore(text);
  return toolNames.some(
    (n) => n.length > 2 && new RegExp(`(?<![\\w-])${escapeRe(n)}(?![\\w-])`).test(restored),
  );
}

let currentUrls: string[] = [];

function protect(text: string): string {
  currentCodeSpans = [];
  currentUrls = [];
  let t = text.replace(/`([^`\n]+)`/g, (_m, inner: string) => {
    currentCodeSpans.push(inner);
    return `\u0000C${currentCodeSpans.length - 1}\u0000`;
  });
  t = t.replace(/\bhttps?:\/\/[^\s<>"')\]]+[^\s<>"')\].,;:!?]/gi, (m) => {
    currentUrls.push(m);
    return `\u0000U${currentUrls.length - 1}\u0000`;
  });
  return t;
}

function restore(text: string): string {
  return text
    .replace(/\u0000C(\d+)\u0000/g, (_m, i: string) => `\`${currentCodeSpans[Number(i)] ?? ""}\``)
    .replace(/\u0000U(\d+)\u0000/g, (_m, i: string) => currentUrls[Number(i)] ?? "");
}

/** Split protected text into sentences, keeping the separators attached so text can be rebuilt. */
function splitSentences(t: string): string[] {
  const parts: string[] = [];
  // A sentence ends at . ! ? followed by whitespace/end (so "config.json" and "v1.2" stay intact) or a newline.
  const re = /[\s\S]*?(?:[.!?]+(?=\s|$)|\n+|$)[ \t]*/g;
  for (const m of t.matchAll(re)) if (m[0].length) parts.push(m[0]);
  return parts.length ? parts : [t];
}

/** Split a sentence into clauses at , ; : – — boundaries (separator kept with the preceding clause). */
function splitClauses(sentence: string): string[] {
  const out: string[] = [];
  // ":" directly before a URL does not split ("…in the developer portal: https://…" is one step).
  const re = /(?:[^,;:\u2013\u2014]|:(?=\s*\u0000U))+(?:[,;:\u2013\u2014]\s*|$)/g;
  // Also split on " - " used as a dash.
  const dashSafe = sentence.replace(/\s-\s/g, " \u2013 ");
  for (const m of dashSafe.matchAll(re)) if (m[0].length) out.push(m[0]);
  return out.length ? out : [sentence];
}

function stripLead(clause: string): string {
  return clause
    .replace(/^[\s(["'*•\-–—>]+/, "")
    .replace(/^(?:error|note|hint|tip|fix|solution|suggestion|action)\s*:\s*/i, "");
}

function isDirective(clause: string): boolean {
  return DIRECTIVE_START.test(stripLead(clause));
}

/** A clause like "Please try again later." or "Retry after 30 seconds." counts as a directive even mid-sentence. */
function isBareWaitPhrase(clause: string): boolean {
  return /\b(?:please\s+)?(?:try\s+again\s+(?:later|in|after|shortly|soon)|retry\s+(?:later|after|in|shortly)|wait\s+(?:before|a\s+(?:few|moment|bit|minute|second)|\d+|for\s+(?:\d+|a\b|an\b|some|the\s+(?:rate|limit|quota|cooldown))|until|and)|try\s+later)\b/i.test(
    clause,
  );
}

function matchRules(clause: string, ctx: RuleContext): Rule | null {
  const directive = isDirective(clause);
  for (const rule of RULES) {
    if (rule.category === "bare_wait") {
      if ((directive || isBareWaitPhrase(clause)) && rule.test(clause, ctx)) return rule;
      continue;
    }
    if (directive && rule.test(clause, ctx)) return rule;
  }
  return null;
}

export interface DetectOptions {
  /** Tool names exposed by the server; a wait/retry step that names one of them is not "bare". */
  toolNames?: string[];
}

export interface DetectResult {
  detections: Detection[];
  /** The error text with every detected step removed and punctuation tidied. */
  remainder: string;
}

/** Detect human-oriented steps and compute the deletion remainder in one pass. */
export function detect(text: string, opts: DetectOptions = {}): DetectResult {
  const ctx: RuleContext = { toolNames: opts.toolNames ?? [] };
  const protectedText = protect(text);
  const detections: Detection[] = [];
  const kept: string[] = [];

  // Remove parentheticals that are pure pointers: "(see https://…)", "(run `x`)".
  const parenRe = /\s*\(([^()]*)\)/g;
  const withoutParens = protectedText.replace(parenRe, (full, inner: string) => {
    const rule = matchRules(inner, ctx);
    if (rule) {
      detections.push({
        category: rule.category,
        confidence: 1,
        span: restore(full).trim(),
        rule: rule.id,
      });
      return "";
    }
    return full;
  });

  for (const sentence of splitSentences(withoutParens)) {
    ctx.sentence = sentence;
    const clauses = splitClauses(sentence);
    const isStep = clauses.map((c) => matchRules(c, ctx));
    // Attach a leading subordinate clause to the step that follows it.
    const remove = isStep.map((r) => r !== null);
    for (let i = 0; i < clauses.length - 1; i++) {
      if (!remove[i] && remove[i + 1] && SUBORDINATE_START.test(stripLead(clauses[i]!)))
        remove[i] = true;
    }
    // Trailing purpose clauses after a step ("Run `x`, then retry") belong to the step.
    for (let i = 1; i < clauses.length; i++) {
      if (
        !remove[i] &&
        remove[i - 1] &&
        /^(?:\s*)(?:then|and|or|to|so\s+that)\b/i.test(clauses[i]!)
      )
        remove[i] = true;
    }
    let buffer = "";
    let pendingRule: Rule | null = null;
    const flush = () => {
      if (buffer && pendingRule) {
        detections.push({
          category: pendingRule.category,
          confidence: 1,
          span: restore(buffer).trim(),
          rule: pendingRule.id,
        });
      }
      buffer = "";
      pendingRule = null;
    };
    for (let i = 0; i < clauses.length; i++) {
      const c = clauses[i]!;
      if (remove[i]) {
        buffer += c;
        pendingRule = pendingRule ?? isStep[i] ?? null;
        if (!pendingRule) {
          // subordinate clause: look ahead for the rule that triggered it
          for (let j = i + 1; j < clauses.length && remove[j]; j++)
            if (isStep[j]) {
              pendingRule = isStep[j]!;
              break;
            }
        }
      } else {
        flush();
        kept.push(c);
      }
    }
    flush();
    // keep sentence boundary spacing between sentences
    if (kept.length && !/\s$/.test(kept[kept.length - 1]!)) kept[kept.length - 1] += " ";
  }

  const remainder = tidy(restore(kept.join("")));
  return { detections, remainder };
}

/** Clean up punctuation left behind by deletions. */
export function tidy(s: string): string {
  let t = s
    .replace(/[ \t]+/g, " ")
    .replace(/ *\n */g, "\n")
    .replace(/\n{3,}/g, "\n\n");
  t = t.replace(/\s+([.,;:!?])/g, "$1");
  t = t.replace(/[,;:\u2013\u2014-]+\s*$/gm, ".");
  t = t.replace(/([,;:])\s*\./g, ".");
  t = t.replace(/\.{2,}/g, ".");
  t = t.trim();
  if (t && !/[.!?)\]"'`]$/.test(t)) t += ".";
  return t;
}

/** Convenience: detections only, filtered to confidence >= threshold. */
export function detectSteps(text: string, opts: DetectOptions = {}, threshold = 0.8): Detection[] {
  return detect(text, opts).detections.filter((d) => d.confidence >= threshold);
}
