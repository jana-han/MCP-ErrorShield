/**
 * Observe → Enable conversion metric: how many observed servers were enabled, and how fast.
 *
 *   observed_7d : servers whose observe-mode activity spans ≥ 7 days
 *   badge_ok    : of those, servers whose current badge is green or yellow
 *   enabled_14d : of those, servers switched to delete_only / rewrite_* (server or global scope)
 *                 within 14 days of their first observe event
 *   conversion  = enabled_14d / observed_7d   (target ≥ 30%)
 */
import type { Config } from "./config.js";
import type { ShieldEvent } from "./events.js";
import { type Badge, summarizeServer } from "./report.js";
import type { State } from "./state.js";

const DAY = 86_400_000;

export interface FunnelRow {
  server: string;
  observeStart: string;
  observedDays: number;
  badge: Badge;
  enabledAt: string | null;
  enabledMode: string | null;
  stage: "observing" | "observed_7d" | "badge_ok" | "enabled_14d";
}

export interface FunnelResult {
  rows: FunnelRow[];
  observed7d: number;
  badgeOk: number;
  enabled14d: number;
  conversion: number | null;
  target: number;
  meetsTarget: boolean | null;
}

export function computeFunnel(
  events: ShieldEvent[],
  state: State,
  cfg: Config,
  now = new Date(),
): FunnelResult {
  const servers = [...new Set(events.map((e) => e.server))].sort();
  const rows: FunnelRow[] = [];
  for (const server of servers) {
    const obs = events
      .filter((e) => e.server === server && "mode" in e && e.mode === "observe")
      .map((e) => Date.parse(e.ts));
    if (!obs.length) continue;
    const start = Math.min(...obs);
    const enable = state.history
      .filter(
        (h) => h.mode && h.mode !== "observe" && (h.server === server || !h.server) && !h.category,
      )
      .map((h) => ({ t: Date.parse(h.ts), mode: h.mode! }))
      .filter((h) => h.t >= start)
      .sort((a, b) => a.t - b.t)[0];
    const end = enable ? enable.t : Math.max(now.getTime(), ...obs);
    const observedDays = (end - start) / DAY;
    const badge = summarizeServer(server, events, cfg).badge;
    let stage: FunnelRow["stage"] = "observing";
    if (observedDays >= 7) {
      stage = "observed_7d";
      if (badge !== "red") {
        stage = "badge_ok";
        if (enable && enable.t - start <= 14 * DAY) stage = "enabled_14d";
      }
    }
    rows.push({
      server,
      observeStart: new Date(start).toISOString(),
      observedDays: Math.round(observedDays * 10) / 10,
      badge,
      enabledAt: enable ? new Date(enable.t).toISOString() : null,
      enabledMode: enable?.mode ?? null,
      stage,
    });
  }
  const observed7d = rows.filter((r) => r.stage !== "observing").length;
  const badgeOk = rows.filter((r) => r.stage === "badge_ok" || r.stage === "enabled_14d").length;
  const enabled14d = rows.filter((r) => r.stage === "enabled_14d").length;
  const conversion = observed7d ? enabled14d / observed7d : null;
  return {
    rows,
    observed7d,
    badgeOk,
    enabled14d,
    conversion,
    target: 0.3,
    meetsTarget: conversion === null ? null : conversion >= 0.3,
  };
}
