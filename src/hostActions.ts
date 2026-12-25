/**
 * Host-action detection — Section 6.2.
 *
 * Some recoveries cannot be performed by calling any server tool (e.g. the host must run an OAuth
 * flow). For those the rewriter emits `[HOST_ACTION: <action>]` instead of inventing a tool
 * reference.
 */
import type { Config } from "./config.js";
import type { HostAction } from "./types.js";

export interface HostActionMatch {
  action: HostAction;
  matched: string;
}

const cache = new Map<string, RegExp>();

function compile(pattern: string): RegExp {
  let re = cache.get(pattern);
  if (!re) {
    re = new RegExp(`(?<![\\w-])(?:${pattern})(?![\\w-])`, "i");
    cache.set(pattern, re);
  }
  return re;
}

/**
 * The host action mentioned first in the text wins ("Set the X environment variable and restart
 * the server" → set_environment); equal positions fall back to config order. Deterministic.
 */
export function matchHostAction(text: string, cfg: Config): HostActionMatch | null {
  let best: (HostActionMatch & { index: number }) | null = null;
  for (const p of cfg.host_action_patterns) {
    const m = compile(p.pattern).exec(text);
    if (m && (best === null || m.index < best.index))
      best = { action: p.action, matched: m[0], index: m.index };
  }
  return best ? { action: best.action, matched: best.matched } : null;
}

export function hostActionSignal(action: HostAction): string {
  return `[HOST_ACTION: ${action}]`;
}
