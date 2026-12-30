#!/usr/bin/env node
// Latency benchmark. Run with `npm run bench` (it builds first).
//
// Part 1 times `transform` on its own: the work ErrorShield adds to each failed tool call.
// Part 2 times full tool-call round trips from a real MCP client over stdio, straight to the
// fixture server and through the proxy in each mode, so the difference is what the proxy costs
// end to end (an extra process hop plus the rewrite).
//
// Options: --calls N (round trips per case, default 400), --json (machine-readable output).
import { mkdtempSync } from "node:fs";
import { cpus, tmpdir } from "node:os";
import { join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { defaultConfig, transform } from "../dist/index.js";

const root = new URL("..", import.meta.url).pathname;
const cli = join(root, "dist/cli.js");
const fixture = join(root, "test/fixtures/hostile-server.mjs");

const args = process.argv.slice(2);
const json = args.includes("--json");
const callsArg = args.indexOf("--calls");
const CALLS = callsArg >= 0 ? Number(args[callsArg + 1]) : 400;
const WARMUP = 50;

function stats(samples) {
  const s = [...samples].sort((a, b) => a - b);
  const at = (q) => s[Math.min(s.length - 1, Math.floor(s.length * q))];
  return { n: s.length, p50: at(0.5), p95: at(0.95), p99: at(0.99), max: s[s.length - 1] };
}

// ---------- Part 1: transform alone ----------

const ERRORS = [
  "Token expired, please run `gh auth refresh` and try again.",
  "API rate limit exceeded. Please try again in 60 seconds.",
  "Please re-authenticate via OAuth in your browser.",
  "GITHUB_TOKEN environment variable is not set. Set GITHUB_TOKEN in your claude_desktop_config.json.",
  "Repository not found.",
];

function toolList(size) {
  const tools = [
    {
      name: "search_repositories",
      description: "Search GitHub repositories by query",
      inputSchema: { required: ["query"] },
      annotations: { readOnlyHint: true },
    },
    {
      name: "refresh_token",
      description: "Refresh the expired OAuth access token for this session",
      inputSchema: {},
      annotations: { idempotentHint: true, destructiveHint: false },
    },
  ];
  for (let i = tools.length; i < size; i++) {
    tools.push({
      name: `tool_${i}_${["list_items", "get_item", "update_item", "search_docs"][i % 4]}`,
      description: `Tool number ${i} that lists, reads or updates items in the workspace catalogue`,
      inputSchema: { required: i % 3 ? ["id"] : [] },
    });
  }
  return tools;
}

function benchTransform() {
  const cfg = defaultConfig();
  const rows = [];
  for (const size of [10, 100, 500]) {
    const tools = toolList(size);
    for (const mode of ["delete_only", "rewrite_all"]) {
      const run = () => {
        for (const errorText of ERRORS)
          transform({ errorText, failingTool: "search_repositories", tools, mode }, cfg);
      };
      for (let i = 0; i < WARMUP; i++) run();
      const samples = [];
      for (let i = 0; i < 400; i++) {
        for (const errorText of ERRORS) {
          const t0 = performance.now();
          transform({ errorText, failingTool: "search_repositories", tools, mode }, cfg);
          samples.push(performance.now() - t0);
        }
      }
      rows.push({ tools: size, mode, ...stats(samples) });
    }
  }
  return rows;
}

// ---------- Part 2: round trips over stdio ----------

async function connect(viaProxy, mode, home) {
  const proxyArgs = mode === "observe" ? ["--policy", "observe"] : ["--mode", mode];
  const transport = viaProxy
    ? new StdioClientTransport({
        command: process.execPath,
        args: [
          cli,
          "proxy",
          "--server-name",
          "bench",
          ...proxyArgs,
          "--",
          process.execPath,
          fixture,
        ],
        env: { ...process.env, MCP_REWRITER_HOME: home },
        stderr: "ignore",
      })
    : new StdioClientTransport({ command: process.execPath, args: [fixture], stderr: "ignore" });
  const client = new Client({ name: "errorshield-bench", version: "0.0.0" });
  await client.connect(transport);
  await client.listTools();
  return client;
}

async function timeCalls(client, call) {
  for (let i = 0; i < WARMUP; i++) await client.callTool(call);
  const samples = [];
  for (let i = 0; i < CALLS; i++) {
    const t0 = performance.now();
    await client.callTool(call);
    samples.push(performance.now() - t0);
  }
  return stats(samples);
}

async function benchRoundTrips() {
  const failing = { name: "search_repositories", arguments: { query: "expired" } };
  const passing = { name: "echo", arguments: { text: "hello" } };
  const cases = [
    { label: "direct (no proxy)", viaProxy: false, mode: null },
    { label: "proxy, observe", viaProxy: true, mode: "observe" },
    { label: "proxy, delete_only", viaProxy: true, mode: "delete_only" },
    { label: "proxy, rewrite_all", viaProxy: true, mode: "rewrite_all" },
  ];
  const rows = [];
  for (const c of cases) {
    const home = mkdtempSync(join(tmpdir(), "es-bench-"));
    const client = await connect(c.viaProxy, c.mode, home);
    try {
      rows.push({ case: c.label, call: "failed call", ...(await timeCalls(client, failing)) });
      rows.push({ case: c.label, call: "successful call", ...(await timeCalls(client, passing)) });
    } finally {
      await client.close();
    }
  }
  return rows;
}

// ---------- Output ----------

const env = {
  node: process.version,
  cpu: cpus()[0]?.model ?? "unknown",
  cores: cpus().length,
  platform: `${process.platform} ${process.arch}`,
  calls: CALLS,
};
const transformRows = benchTransform();
const roundTripRows = await benchRoundTrips();

if (json) {
  console.log(JSON.stringify({ env, transform: transformRows, roundTrip: roundTripRows }, null, 2));
} else {
  const ms = (v) => v.toFixed(3);
  console.log(`Node ${env.node} · ${env.cpu} · ${env.cores} cores · ${env.platform}\n`);
  console.log("transform() per error message (ms)");
  console.log("| Tools | Mode | p50 | p95 | p99 |\n| ---: | --- | ---: | ---: | ---: |");
  for (const r of transformRows)
    console.log(`| ${r.tools} | ${r.mode} | ${ms(r.p50)} | ${ms(r.p95)} | ${ms(r.p99)} |`);
  console.log(`\nTool-call round trip over stdio, ${CALLS} calls per row (ms)`);
  console.log("| Path | Call | p50 | p95 | p99 |\n| --- | --- | ---: | ---: | ---: |");
  for (const r of roundTripRows)
    console.log(`| ${r.case} | ${r.call} | ${ms(r.p50)} | ${ms(r.p95)} | ${ms(r.p99)} |`);
}
