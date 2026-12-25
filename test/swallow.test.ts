import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";
import { describe, expect, it } from "vitest";
import { defaultConfig } from "../src/config.js";
import type { ShieldEvent } from "../src/events.js";
import { ShieldCore } from "../src/proxy.js";
import { GH_TOOLS } from "./helpers.js";

function setup(knownHosts: string[] = []) {
  const cfg = defaultConfig();
  cfg.host_swallowing.known_hosts = knownHosts;
  const events: ShieldEvent[] = [];
  const warnings: string[] = [];
  let t = 1_000;
  const core = new ShieldCore({
    server: "s",
    cfg,
    log: { write: (e: ShieldEvent) => events.push(e) } as never,
    warn: (m) => warnings.push(m),
    now: () => t,
  });
  const advance = (ms: number) => (t += ms);
  const send = (msg: object) => core.fromClient(msg as JSONRPCMessage);
  const recv = (msg: object) => core.fromServer(msg as JSONRPCMessage);
  send({
    jsonrpc: "2.0",
    id: 1,
    method: "initialize",
    params: { clientInfo: { name: "foundry-like", version: "1" } },
  });
  send({ jsonrpc: "2.0", id: 2, method: "tools/list", params: {} });
  recv({ jsonrpc: "2.0", id: 2, result: { tools: GH_TOOLS } });
  return { core, events, warnings, advance, send, recv };
}

const errorCall = (s: ReturnType<typeof setup>, id: number) => {
  s.send({
    jsonrpc: "2.0",
    id,
    method: "tools/call",
    params: { name: "search_repositories", arguments: {} },
  });
  return s.recv({
    jsonrpc: "2.0",
    id,
    result: {
      isError: true,
      content: [{ type: "text", text: "Token expired, please run `gh auth refresh`." }],
    },
  }) as {
    result: { content: Array<{ text: string }> };
  };
};

describe("host-swallowing detection (AC-008)", () => {
  it("warns when the host ends the session right after an isError result", () => {
    const s = setup();
    errorCall(s, 3);
    s.advance(300);
    s.core.onClientClosed();
    expect(s.warnings.join("\n")).toMatch(/may not surface `isError: true` errors/);
    expect(s.events.some((e) => e.type === "warning")).toBe(true);
  });
  it("does not warn when the host keeps going after the error", () => {
    const s = setup();
    errorCall(s, 3);
    s.send({ jsonrpc: "2.0", id: 4, method: "tools/call", params: { name: "refresh_token" } });
    s.advance(300);
    s.core.onClientClosed();
    expect(s.events.some((e) => e.type === "warning")).toBe(false);
  });
  it("warns up front for hosts listed in known_hosts and tags later detections", () => {
    const s = setup(["foundry-like"]);
    errorCall(s, 3);
    const det = s.events.find((e) => e.type === "detection") as { hostWarning?: string };
    expect(det.hostWarning).toMatch(/may have no effect/);
  });
  it("never rewrites JSON-RPC protocol errors", () => {
    const s = setup();
    s.send({ jsonrpc: "2.0", id: 9, method: "tools/call", params: { name: "x" } });
    const msg = {
      jsonrpc: "2.0",
      id: 9,
      error: { code: -32602, message: "Run `npm install` first." },
    };
    expect(s.recv(msg)).toBe(msg);
  });
  it("uses the tool list captured from tools/list", () => {
    const s = setup();
    expect(s.core.tools.map((t) => t.name)).toContain("refresh_token");
    expect(errorCall(s, 5).result.content[0]!.text).toBe("Token expired.");
  });
});
