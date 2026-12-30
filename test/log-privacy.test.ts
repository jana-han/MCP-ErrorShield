import { mkdtempSync, readFileSync, statSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";
import { describe, expect, it } from "vitest";
import { defaultConfig } from "../src/config.js";
import { type DetectionEvent, EventLog, type ShieldEvent } from "../src/events.js";
import { ShieldCore } from "../src/proxy.js";
import { redact } from "../src/redact.js";
import { writeState } from "../src/state.js";
import { writeSnapshot } from "../src/toolsSnapshot.js";
import { GH_TOOLS } from "./helpers.js";

const TOKEN = "ghp_abcdefghijklmnopqrstuvwxyz0123456789";
const ERROR = `Bad credentials for token ${TOKEN}. Run \`gh auth login\` to re-authenticate.`;

function failCall(events: ShieldEvent[] | null, log?: EventLog) {
  const core = new ShieldCore({
    server: "s",
    cfg: defaultConfig(),
    log: log ?? ({ write: (e: ShieldEvent) => events?.push(e) } as never),
  });
  const send = (msg: object) => core.fromClient(msg as JSONRPCMessage);
  const recv = (msg: object) => core.fromServer(msg as JSONRPCMessage);
  send({ jsonrpc: "2.0", id: 1, method: "tools/list", params: {} });
  recv({ jsonrpc: "2.0", id: 1, result: { tools: GH_TOOLS } });
  send({
    jsonrpc: "2.0",
    id: 2,
    method: "tools/call",
    params: { name: "search_repositories", arguments: {} },
  });
  return recv({
    jsonrpc: "2.0",
    id: 2,
    result: { isError: true, content: [{ type: "text", text: ERROR }] },
  }) as { result: { content: Array<{ text: string }> } };
}

const flush = () => new Promise((r) => setTimeout(r, 50));
const modeOf = (p: string) => statSync(p).mode & 0o777;
const posix = process.platform !== "win32";

describe("event log privacy", () => {
  it("redacts secrets in logged error text, but not in what the agent sees", () => {
    const events: ShieldEvent[] = [];
    const out = failCall(events);
    const ev = events.find((e) => e.type === "detection") as DetectionEvent;
    expect(ev).toBeDefined();
    for (const field of [ev.original, ev.deleted, ev.rewritten]) {
      expect(field).not.toContain(TOKEN);
    }
    expect(ev.original).toContain("<redacted");
    // The forwarded message is the agent's to see: only the human step is removed.
    expect(out.result.content[0]!.text).toContain(TOKEN);
  });

  it("never writes the secret to the log file", async () => {
    const dir = mkdtempSync(join(tmpdir(), "es-log-"));
    const path = join(dir, "home", "events.jsonl");
    failCall(null, new EventLog(path));
    await flush();
    const text = readFileSync(path, "utf8");
    expect(text).toContain('"type":"detection"');
    expect(text).not.toContain(TOKEN);
  });

  it.runIf(posix)(
    "creates the log, state and snapshot files readable only by their owner",
    async () => {
      const dir = mkdtempSync(join(tmpdir(), "es-modes-"));
      const home = join(dir, "home");
      const log = new EventLog(join(home, "events.jsonl"));
      failCall(null, log);
      writeState({ servers: {}, history: [] }, join(home, "state.json"));
      writeSnapshot(join(home, "snapshots"), "s.json", GH_TOOLS);
      await flush();
      expect(modeOf(home)).toBe(0o700);
      expect(modeOf(join(home, "events.jsonl"))).toBe(0o600);
      expect(modeOf(join(home, "state.json"))).toBe(0o600);
      expect(modeOf(join(home, "snapshots"))).toBe(0o700);
      expect(modeOf(join(home, "snapshots", "s.json"))).toBe(0o600);
    },
  );
});

describe("redact", () => {
  it("gives the same text when run twice, and finds nothing new", () => {
    const once = redact(`${ERROR} See /home/alice/.config and mail bob@example.com`);
    expect(once.count).toBeGreaterThan(0);
    expect(redact(once.text)).toEqual({ text: once.text, count: 0 });
  });
});
