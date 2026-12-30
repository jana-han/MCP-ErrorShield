/**
 * Redaction of likely secrets and personal data in error text. Used before error text is written
 * to the event log, and again when logged errors are exported for labeling. A safety net, not a
 * guarantee. Running it twice gives the same text, so already-redacted text is left alone.
 */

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
  [/(\/(?:Users|home)\/)(?!<user>)[^/\s"'`]+/g, "$1<user>"],
  [/([A-Za-z]:\\Users\\)(?!<user>)[^\\\s"'`]+/g, "$1<user>"],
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
