/** Append-only JSONL event log consumed by `report` and `funnel`. */
import { appendFile, existsSync, mkdirSync, readFileSync } from "node:fs";
import { dirname } from "node:path";
import type {
  ErrorContext,
  HostAction,
  Mode,
  PatternCategory,
  ProposedAction,
  SignalScores,
} from "./types.js";

export const SWALLOW_WARNING =
  "This host may not surface `isError: true` errors to the model; rewriting may have no effect.";

export interface DetectionEvent {
  type: "detection";
  ts: string;
  server: string;
  tool: string;
  client?: string;
  mode: Mode;
  modeSource: string;
  proposedAction: ProposedAction;
  appliedAction: ProposedAction;
  categories: PatternCategory[];
  rules: string[];
  context: ErrorContext | null;
  selectedTool: string | null;
  topCandidate: string | null;
  confidence: number;
  topSignals?: SignalScores;
  ambiguous: boolean;
  hostAction: HostAction | null;
  borderline: boolean;
  rationale: string[];
  safety: string[];
  latencyMs: number;
  original: string;
  deleted: string;
  rewritten: string;
  /** tools/list snapshot file (in `<log dir>/tools/`) this error was scored against. */
  toolsSnapshot?: string;
  hostWarning?: string;
}

export interface SessionEvent {
  type: "session";
  ts: string;
  server: string;
  client?: string;
  clientVersion?: string;
  mode: Mode;
}

export interface WarningEvent {
  type: "warning";
  ts: string;
  server: string;
  client?: string;
  kind: "host_swallowing";
  reason: string;
  message: string;
}

export type ShieldEvent = DetectionEvent | SessionEvent | WarningEvent;

export class EventLog {
  constructor(public readonly path: string) {
    mkdirSync(dirname(path), { recursive: true });
  }
  write(ev: ShieldEvent): void {
    // Fire-and-forget: logging must never add latency to the tool call path.
    appendFile(this.path, `${JSON.stringify(ev)}\n`, () => {});
  }
}

export function readEvents(path: string): ShieldEvent[] {
  if (!existsSync(path)) return [];
  const out: ShieldEvent[] = [];
  for (const line of readFileSync(path, "utf8").split("\n")) {
    if (!line.trim()) continue;
    try {
      out.push(JSON.parse(line) as ShieldEvent);
    } catch {
      /* skip corrupt line */
    }
  }
  return out;
}

export function truncate(s: string, n = 1000): string {
  return s.length > n ? `${s.slice(0, n)}…` : s;
}
