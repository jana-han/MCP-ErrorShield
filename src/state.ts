/**
 * Mode state + one-command rollback (US-002, AC-007).
 *
 * The state file is the control plane: `mcp-rewriter mode delete_only [--server s] [--category c]`
 * writes it, and running proxies re-read it (mtime-checked) on every error response, so a rollback
 * takes effect immediately without restarting the host.
 *
 * Precedence (most specific wins): state server+category > state server > state global
 *   > static config (rollout.servers / rollout.patterns / mode) > CLI --mode > default delete_only.
 * Per-category modes never loosen the server mode: the most conservative applies.
 */
import { existsSync, mkdirSync, readFileSync, renameSync, statSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { dirname, join } from "node:path";
import type { Config } from "./config.js";
import type { Mode, PatternCategory } from "./types.js";

export interface ModeChange {
  ts: string;
  mode: Mode | null; // null = override cleared
  server?: string;
  category?: PatternCategory;
}

export interface State {
  global?: Mode;
  servers: Record<string, { mode?: Mode; patterns?: Partial<Record<PatternCategory, Mode>> }>;
  history: ModeChange[];
}

export function homeDir(): string {
  return process.env.MCP_REWRITER_HOME ?? join(homedir(), ".mcp-rewriter");
}

export function statePath(): string {
  return join(homeDir(), "state.json");
}

export function eventsPath(): string {
  return join(homeDir(), "events.jsonl");
}

export function emptyState(): State {
  return { servers: {}, history: [] };
}

export function readState(path = statePath()): State {
  if (!existsSync(path)) return emptyState();
  try {
    const s = JSON.parse(readFileSync(path, "utf8")) as Partial<State>;
    return { global: s.global, servers: s.servers ?? {}, history: s.history ?? [] };
  } catch {
    return emptyState();
  }
}

export function writeState(state: State, path = statePath()): void {
  mkdirSync(dirname(path), { recursive: true, mode: 0o700 });
  const tmp = `${path}.${process.pid}.tmp`;
  writeFileSync(tmp, JSON.stringify(state, null, 2), { mode: 0o600 });
  renameSync(tmp, path); // atomic swap so proxies never read a half-written file
}

export function setMode(
  mode: Mode | null,
  opts: { server?: string; category?: PatternCategory } = {},
  path = statePath(),
  now = new Date(),
): State {
  const state = readState(path);
  const { server, category } = opts;
  if (server) {
    const entry = state.servers[server] ?? {};
    state.servers[server] = entry;
    if (category) {
      entry.patterns ??= {};
      if (mode) entry.patterns[category] = mode;
      else delete entry.patterns[category];
    } else if (mode) entry.mode = mode;
    else delete entry.mode;
  } else if (category) {
    throw new Error("--category requires --server (per-pattern rollout is scoped to a server)");
  } else if (mode) {
    state.global = mode;
  } else {
    delete state.global;
  }
  state.history.push({
    ts: now.toISOString(),
    mode,
    ...(server ? { server } : {}),
    ...(category ? { category } : {}),
  });
  writeState(state, path);
  return state;
}

/** Cached reader: re-parses only when the file's mtime changes. */
export class StateWatcher {
  private mtime = -1;
  private cached: State = emptyState();
  constructor(private readonly path = statePath()) {}
  get(): State {
    try {
      const m = statSync(this.path).mtimeMs;
      if (m !== this.mtime) {
        this.mtime = m;
        this.cached = readState(this.path);
      }
    } catch {
      this.mtime = -1;
      this.cached = emptyState();
    }
    return this.cached;
  }
}

export interface ResolvedMode {
  mode: Mode;
  categoryModes: Partial<Record<PatternCategory, Mode>>;
  source: string;
}

export function resolveMode(
  server: string,
  cfg: Config,
  state: State,
  cliMode?: Mode,
): ResolvedMode {
  const s = state.servers[server];
  let mode: Mode;
  let source: string;
  if (s?.mode) [mode, source] = [s.mode, "state:server"];
  else if (state.global) [mode, source] = [state.global, "state:global"];
  else if (cfg.rollout.per_server && cfg.rollout.servers[server])
    [mode, source] = [cfg.rollout.servers[server]!, "config:server"];
  else if (cliMode) [mode, source] = [cliMode, "cli"];
  else [mode, source] = [cfg.mode, "config"];
  const categoryModes = cfg.rollout.per_pattern
    ? { ...cfg.rollout.patterns, ...(s?.patterns ?? {}) }
    : {};
  return { mode, categoryModes, source };
}
