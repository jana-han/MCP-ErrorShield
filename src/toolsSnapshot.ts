/**
 * tools/list snapshots for observe mode. A labeled ground-truth case is only meaningful together with
 * the tool list the server offered when the error happened, so the proxy keeps one file per distinct
 * list and every detection event names the file it was scored against.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, writeFile } from "node:fs";
import { join } from "node:path";
import type { ToolDef } from "./types.js";

export function safeName(s: string): string {
  return s.replace(/[^\w.-]+/g, "_").slice(0, 64) || "server";
}

/** `<server>-<first 8 hex of sha256(tools)>.json`: the same list always maps to the same file. */
export function snapshotName(server: string, tools: ToolDef[]): string {
  const hash = createHash("sha256").update(JSON.stringify(tools)).digest("hex").slice(0, 8);
  return `${safeName(server)}-${hash}.json`;
}

/** Write the snapshot unless it exists. Fire-and-forget: never delays the tools/list response. */
export function writeSnapshot(
  dir: string,
  name: string,
  tools: ToolDef[],
  onError?: (e: Error) => void,
): void {
  const path = join(dir, name);
  if (existsSync(path)) return;
  try {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  } catch (e) {
    onError?.(e as Error);
    return;
  }
  writeFile(path, `${JSON.stringify(tools, null, 2)}\n`, { mode: 0o600 }, (e) => e && onError?.(e));
}
