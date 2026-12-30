/**
 * Stdio MCP proxy. Sits between the host (client) and a downstream MCP server:
 *
 *   host ⇄ [StdioServerTransport | ErrorShield | StdioClientTransport] ⇄ downstream server
 *
 * Every message is forwarded unchanged except `tools/call` results with `isError: true`, which are
 * passed through the rewriter according to the resolved mode. Protocol-level JSON-RPC errors are
 * never touched (non-goal). On any internal failure the original message is forwarded (fail-open).
 */
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import type { Transport } from "@modelcontextprotocol/sdk/shared/transport.js";
import type { JSONRPCMessage } from "@modelcontextprotocol/sdk/types.js";
import type { Config } from "./config.js";
import { type EventLog, SWALLOW_WARNING, truncate } from "./events.js";
import { redact } from "./redact.js";
import { transform } from "./rewriter.js";
import { resolveMode, type StateWatcher } from "./state.js";
import { snapshotName, writeSnapshot } from "./toolsSnapshot.js";
import type { Mode, ToolDef } from "./types.js";

type Id = string | number;

/** Error text as it goes into the event log: secrets redacted first, then cut to length. */
const logText = (s: string) => truncate(redact(s).text);

interface Pending {
  method: string;
  tool?: string;
  cursor?: unknown;
}

export interface ShieldCoreOptions {
  server: string;
  cfg: Config;
  cliMode?: Mode;
  log?: EventLog;
  state?: StateWatcher;
  /** Optional stderr diagnostics sink. */
  warn?: (msg: string) => void;
  /** Directory for tools/list snapshots that detection events refer to (see toolsSnapshot.ts). */
  snapshotDir?: string;
  now?: () => number;
}

/**
 * Transport-agnostic message processor. `fromClient` / `fromServer` return the message to forward.
 * Kept separate from the transports so it can be unit-tested without spawning processes.
 */
export class ShieldCore {
  readonly pending = new Map<Id, Pending>();
  tools: ToolDef[] = [];
  /** Snapshot file of the current complete tools/list, if snapshots are on. */
  toolsSnapshot?: string;
  client?: { name?: string; version?: string };
  private lastErrorAt: number | null = null;
  private swallowWarned = false;
  private readonly now: () => number;

  constructor(private readonly opts: ShieldCoreOptions) {
    this.now = opts.now ?? (() => Date.now());
  }

  warn(msg: string): void {
    this.opts.warn?.(msg);
  }

  private modeNow() {
    const state = this.opts.state?.get() ?? { servers: {}, history: [] };
    return resolveMode(this.opts.server, this.opts.cfg, state, this.opts.cliMode);
  }

  fromClient(msg: JSONRPCMessage): JSONRPCMessage {
    const m = msg as { id?: Id; method?: string; params?: Record<string, unknown> };
    if (m.method) this.lastErrorAt = null; // host kept going → not a swallow-and-exit
    if (m.method && m.id !== undefined) {
      if (m.method === "tools/call")
        this.pending.set(m.id, { method: m.method, tool: String(m.params?.name ?? "") });
      else if (m.method === "tools/list")
        this.pending.set(m.id, { method: m.method, cursor: m.params?.cursor });
      else if (m.method === "initialize") {
        const info = m.params?.clientInfo as { name?: string; version?: string } | undefined;
        this.client = info;
        this.opts.log?.write({
          type: "session",
          ts: new Date(this.now()).toISOString(),
          server: this.opts.server,
          client: info?.name,
          clientVersion: info?.version,
          mode: this.modeNow().mode,
        });
        if (info?.name && this.opts.cfg.host_swallowing.known_hosts.includes(info.name)) {
          this.emitSwallowWarning(`client "${info.name}" is listed in host_swallowing.known_hosts`);
        }
      }
    }
    return msg;
  }

  fromServer(msg: JSONRPCMessage): JSONRPCMessage {
    const m = msg as { id?: Id; method?: string; result?: Record<string, unknown> };
    if (m.method || m.id === undefined) return msg; // server→client request or notification
    const p = this.pending.get(m.id);
    if (!p) return msg;
    this.pending.delete(m.id);
    if (!m.result) return msg; // JSON-RPC protocol error: never rewritten
    try {
      if (p.method === "tools/list") {
        const tools = (m.result.tools as ToolDef[] | undefined) ?? [];
        this.tools = p.cursor ? [...this.tools, ...tools] : tools;
        if (this.opts.snapshotDir && !m.result.nextCursor) {
          this.toolsSnapshot = snapshotName(this.opts.server, this.tools);
          writeSnapshot(this.opts.snapshotDir, this.toolsSnapshot, this.tools, (e) =>
            this.warn(`[errorshield] could not save tools snapshot: ${e.message}`),
          );
        }
        return msg;
      }
      if (p.method === "tools/call" && m.result.isError === true)
        return this.handleToolError(msg, m.result, p.tool ?? "");
    } catch (err) {
      this.opts.warn?.(
        `[errorshield] internal error, forwarding original: ${(err as Error).message}`,
      );
    }
    return msg;
  }

  private handleToolError(
    msg: JSONRPCMessage,
    result: Record<string, unknown>,
    tool: string,
  ): JSONRPCMessage {
    const content = (result.content as Array<{ type: string; text?: string }> | undefined) ?? [];
    const resolved = this.modeNow();
    let changed = false;
    let recovery: Record<string, unknown> | null = null;
    const newContent = content.map((item) => {
      if (item.type !== "text" || typeof item.text !== "string" || !item.text.trim()) return item;
      const t0 = performance.now();
      const r = transform(
        {
          errorText: item.text,
          failingTool: tool,
          tools: this.tools,
          mode: resolved.mode,
          categoryModes: resolved.categoryModes,
        },
        this.opts.cfg,
      );
      const latencyMs = Math.round((performance.now() - t0) * 1000) / 1000;
      if (!r.detections.length) return item;
      const top = r.selection?.candidates[0];
      this.opts.log?.write({
        type: "detection",
        ts: new Date(this.now()).toISOString(),
        server: this.opts.server,
        tool,
        client: this.client?.name,
        mode: r.mode,
        modeSource: resolved.source,
        proposedAction: r.proposedAction,
        appliedAction: r.appliedAction,
        categories: r.detections.map((d) => d.category),
        rules: r.detections.map((d) => d.rule),
        context: r.selection?.context ?? null,
        selectedTool: r.selection?.tool ?? null,
        topCandidate: top?.tool ?? null,
        confidence: r.selection?.confidence ?? 0,
        topSignals: top?.signals,
        ambiguous: r.selection?.ambiguous ?? false,
        hostAction: r.hostAction,
        borderline: r.borderline,
        rationale: r.selection?.rationale ?? [],
        safety: r.safety,
        latencyMs,
        original: logText(r.original),
        deleted: logText(r.deleted),
        rewritten: logText(r.rewritten),
        ...(this.toolsSnapshot ? { toolsSnapshot: this.toolsSnapshot } : {}),
        ...(this.swallowWarned ? { hostWarning: SWALLOW_WARNING } : {}),
      });
      if (r.borderline) {
        this.opts.warn?.(
          `[errorshield] borderline: ${tool} tool=${top?.tool}@${r.selection?.confidence.toFixed(2)} host_action=${r.hostAction}`,
        );
      }
      if (r.output !== item.text) {
        changed = true;
        if (r.appliedAction === "rewrite_tool" || r.appliedAction === "host_action") {
          recovery = {
            action: r.appliedAction,
            tool: r.appliedAction === "rewrite_tool" ? r.selection?.tool : undefined,
            host_action: r.appliedAction === "host_action" ? r.hostAction : undefined,
            context: r.selection?.context,
            confidence: r.selection?.confidence,
          };
        }
        return { ...item, text: r.output };
      }
      return item;
    });
    // Any isError result counts for the swallow signal: if the host drops errors, it drops all of them.
    this.lastErrorAt = this.now();
    if (!changed) return msg;
    const newResult: Record<string, unknown> = { ...result, content: newContent };
    if (this.opts.cfg.emit_meta) {
      const meta = { ...((result._meta as Record<string, unknown> | undefined) ?? {}) };
      meta["errorshield/recovery"] = recovery ?? { action: "delete" };
      newResult._meta = meta;
    }
    return { ...(msg as object), result: newResult } as JSONRPCMessage;
  }

  /** Called when the host side closes. A close right after an error with no further request is a swallow signal. */
  onClientClosed(): void {
    if (
      this.lastErrorAt !== null &&
      this.now() - this.lastErrorAt <= this.opts.cfg.host_swallowing.exit_window_ms
    ) {
      this.emitSwallowWarning(
        `session ended ${this.now() - this.lastErrorAt} ms after an isError result with no further request`,
      );
    }
  }

  private emitSwallowWarning(reason: string): void {
    this.swallowWarned = true;
    this.opts.warn?.(`[errorshield] WARNING: ${SWALLOW_WARNING} (${reason})`);
    this.opts.log?.write({
      type: "warning",
      ts: new Date(this.now()).toISOString(),
      server: this.opts.server,
      client: this.client?.name,
      kind: "host_swallowing",
      reason,
      message: SWALLOW_WARNING,
    });
  }
}

export interface ProxyOptions extends ShieldCoreOptions {
  command: string;
  args: string[];
}

/** Wire the core between two transports. Exposed for tests (in-memory transports). */
export async function connect(
  core: ShieldCore,
  upstream: Transport,
  downstream: Transport,
): Promise<void> {
  let closing = false;
  const closeAll = async () => {
    if (closing) return;
    closing = true;
    await Promise.allSettled([upstream.close(), downstream.close()]);
  };
  upstream.onmessage = (msg) => {
    void downstream
      .send(core.fromClient(msg))
      .catch((e: Error) => core.warn(`[errorshield] send downstream failed: ${e.message}`));
  };
  downstream.onmessage = (msg) => {
    void upstream
      .send(core.fromServer(msg))
      .catch((e: Error) => core.warn(`[errorshield] send upstream failed: ${e.message}`));
  };
  upstream.onclose = () => {
    core.onClientClosed();
    void closeAll();
  };
  downstream.onclose = () => void closeAll();
  upstream.onerror = (e) => core.warn(`[errorshield] host transport error: ${e.message}`);
  downstream.onerror = (e) => core.warn(`[errorshield] server transport error: ${e.message}`);
  await downstream.start();
  await upstream.start();
}

export async function runProxy(opts: ProxyOptions): Promise<void> {
  const core = new ShieldCore(opts);
  const downstream = new StdioClientTransport({
    command: opts.command,
    args: opts.args,
    env: Object.fromEntries(
      Object.entries(process.env).filter((e): e is [string, string] => typeof e[1] === "string"),
    ),
    stderr: "inherit",
  });
  const upstream = new StdioServerTransport();
  // StdioServerTransport does not notice stdin EOF on its own; treat it as the host closing.
  process.stdin.on("end", () => void upstream.close());
  await connect(core, upstream, downstream);
  await new Promise<void>((resolve) => {
    const prev = downstream.onclose;
    downstream.onclose = () => {
      prev?.();
      resolve();
    };
  });
}
