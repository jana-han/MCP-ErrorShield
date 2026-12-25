#!/usr/bin/env node
import { spawnSync } from "node:child_process";
/**
 * mcp-rewriter — CLI for MCP-ErrorShield.
 *
 *   mcp-rewriter demo [--format md|json]
 *   mcp-rewriter demo-server
 *   mcp-rewriter proxy [--mode M | --policy observe] [--server-name S] [--config F] -- <server cmd…>
 *   mcp-rewriter report [--server S] [--format md|json] [--config F]
 *   mcp-rewriter mode <M|clear> [--server S] [--category C]     (one-command rollback: `mode delete_only`)
 *   mcp-rewriter status
 *   mcp-rewriter scan <path> [--tools tools.json] [--format md|json]
 *   mcp-rewriter transform [--config F]             (stdin JSON → stdout JSON; used by the verifier)
 *   mcp-rewriter export-ground-truth [--out DIR] [--name N] [--server S] [--since ISO] [--no-redact]
 *   mcp-rewriter eval-selector <ground_truth.jsonl> [--labels adjudicated.jsonl] [--format md|json] [--config F]
 *   mcp-rewriter verify <tasks.json> [--agent mock|claude[:<model>]|cmd:<command>] [--trials N] [--effort E] [--no-fallback]
 *   mcp-rewriter funnel [--format md|json]
 *   mcp-rewriter init-config [path]
 */
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { parseArgs } from "node:util";
import { assertMode, type Config, loadConfig } from "./config.js";
import { renderDemo, runDemo } from "./demo.js";
import { runDemoServer } from "./demoServer.js";
import { evaluate, loadGroundTruth } from "./evalSelector.js";
import { EventLog, readEvents } from "./events.js";
import { exportGroundTruth } from "./exportGroundTruth.js";
import { computeFunnel } from "./funnel.js";
import { runProxy } from "./proxy.js";
import { renderMarkdown, summarizeAll } from "./report.js";
import { transform } from "./rewriter.js";
import { renderScanMarkdown, scanPath } from "./scan.js";
import { eventsPath, readState, resolveMode, StateWatcher, setMode, statePath } from "./state.js";
import { type Mode, PATTERN_CATEGORIES, type PatternCategory, type ToolDef } from "./types.js";

const HELP = `mcp-rewriter — delete (default) or rewrite human-oriented next steps in MCP tool errors

Commands:
  demo                       See it work: a sample server's errors through the proxy, in each mode.
  demo-server                Run that sample MCP server (stdio), to try ErrorShield in your own client.
  proxy -- <cmd> [args…]     Run an MCP server behind the shield (stdio).
      --mode <m>             observe | delete_only (default) | rewrite_high_confidence | rewrite_all
      --policy observe       Alias for --mode observe.
      --server-name <name>   Name used for per-server rollout, logs and reports (default: command basename).
      --config <file>        YAML config (see config/errorshield.example.yaml).
      --log <file>           Event log (default: $MCP_REWRITER_HOME/events.jsonl).
  report                     Observe report with per-server confidence badges.
  mode <m|clear>             Set mode (state file, picked up live). Rollback: mcp-rewriter mode delete_only
      --server <name>  --category <terminal_command|config_change|web_page|bare_wait>
  status                     Show resolved modes and recent mode changes.
  scan <path>                Rank agent-hostile error messages in a server's source.
      --tools <tools.json>   tools/list result, to suggest tool-call rewrites.
  transform                  Read {"errorText","failingTool","tools","mode"} JSON on stdin, print the result.
  export-ground-truth        Turn observe-mode errors into unlabeled ground-truth cases for two annotators.
      --out <dir> (default ground-truth)  --name <base> (default observed)  --server S  --since <ISO date>
      --no-redact            Keep text as logged (default: redact likely secrets and personal data).
  eval-selector <gt.jsonl>   Tool-selection precision vs labeled ground truth (+ schema-match noise).
      --labels <file>        Take labels from adjudicated {"id","label"} lines instead of the cases file.
  verify <tasks.json>        Three-way comparison original vs deletion vs rewrite (Python harness).
      --agent mock|claude[:<model>]|cmd:<command>  --trials N  --effort <level>  --no-fallback
  funnel                     How many observed servers you went on to enable, and when.
  init-config [path]         Write the default config (errorshield.yaml).

Common: --format md|json, --config <file>. State lives in $MCP_REWRITER_HOME (default ~/.mcp-rewriter).
`;

function fail(msg: string): never {
  process.stderr.write(`mcp-rewriter: ${msg}\n`);
  process.exit(2);
}

function pct(x: number | null): string {
  return x === null ? "n/a" : `${(x * 100).toFixed(1)}%`;
}

async function readStdin(): Promise<string> {
  const chunks: Buffer[] = [];
  for await (const c of process.stdin) chunks.push(c as Buffer);
  return Buffer.concat(chunks).toString("utf8");
}

function loadTools(path: string): ToolDef[] {
  const raw = JSON.parse(readFileSync(path, "utf8")) as unknown;
  if (Array.isArray(raw)) return raw as ToolDef[];
  const r = raw as { tools?: ToolDef[]; result?: { tools?: ToolDef[] } };
  return (
    r.tools ?? r.result?.tools ?? fail(`${path}: expected a tools array or a tools/list result`)
  );
}

async function main(argv: string[]): Promise<void> {
  const dd = argv.indexOf("--");
  const own = dd >= 0 ? argv.slice(0, dd) : argv;
  const passthrough = dd >= 0 ? argv.slice(dd + 1) : [];
  const { values, positionals } = parseArgs({
    args: own,
    allowPositionals: true,
    options: {
      mode: { type: "string" },
      policy: { type: "string" },
      "server-name": { type: "string" },
      server: { type: "string" },
      category: { type: "string" },
      config: { type: "string" },
      log: { type: "string" },
      format: { type: "string", default: "md" },
      tools: { type: "string" },
      labels: { type: "string" },
      out: { type: "string" },
      name: { type: "string" },
      since: { type: "string" },
      "no-redact": { type: "boolean" },
      agent: { type: "string" },
      trials: { type: "string" },
      effort: { type: "string" },
      "no-fallback": { type: "boolean" },
      "save-episodes": { type: "string" },
      help: { type: "boolean", short: "h" },
    },
  });
  const [cmd, ...rest] = positionals;
  if (!cmd || values.help) {
    process.stdout.write(HELP);
    return;
  }
  const cfgPath =
    values.config ??
    process.env.MCP_REWRITER_CONFIG ??
    (existsSync("errorshield.yaml") ? "errorshield.yaml" : undefined);
  let cfg: Config;
  try {
    cfg = loadConfig(cfgPath);
  } catch (e) {
    fail((e as Error).message);
  }
  const json = values.format === "json";
  const out = (s: string) => process.stdout.write(s.endsWith("\n") ? s : `${s}\n`);

  switch (cmd) {
    case "demo": {
      const rows = await runDemo(fileURLToPath(import.meta.url));
      out(json ? JSON.stringify(rows, null, 2) : renderDemo(rows, Boolean(process.stdout.isTTY)));
      return;
    }
    case "demo-server": {
      await runDemoServer();
      return;
    }
    case "proxy": {
      if (!passthrough.length) fail("proxy needs a server command after `--`");
      if (values.policy && values.policy !== "observe") fail(`--policy only accepts "observe"`);
      const cliMode: Mode | undefined = values.policy
        ? "observe"
        : values.mode
          ? assertMode(values.mode, "--mode")
          : undefined;
      const [command, ...args] = passthrough as [string, ...string[]];
      const server = values["server-name"] ?? command.split("/").pop()!;
      const resolved = resolveMode(server, cfg, readState(), cliMode);
      process.stderr.write(`[errorshield] ${server}: mode=${resolved.mode} (${resolved.source})\n`);
      await runProxy({
        server,
        cfg,
        cliMode,
        command,
        args,
        log: new EventLog(values.log ?? eventsPath()),
        snapshotDir: join(dirname(values.log ?? eventsPath()), "tools"),
        state: new StateWatcher(),
        warn: (m) => process.stderr.write(`${m}\n`),
      });
      return;
    }
    case "report": {
      const summaries = summarizeAll(readEvents(values.log ?? eventsPath()), cfg, values.server);
      out(json ? JSON.stringify(summaries, null, 2) : renderMarkdown(summaries));
      return;
    }
    case "mode": {
      const target =
        rest[0] ??
        fail(
          "usage: mcp-rewriter mode <observe|delete_only|rewrite_high_confidence|rewrite_all|clear> [--server S] [--category C]",
        );
      const mode = target === "clear" ? null : assertMode(target);
      let category: PatternCategory | undefined;
      if (values.category) {
        if (!(PATTERN_CATEGORIES as readonly string[]).includes(values.category))
          fail(`--category must be one of ${PATTERN_CATEGORIES.join(", ")}`);
        category = values.category as PatternCategory;
      }
      try {
        setMode(mode, { server: values.server, category });
      } catch (e) {
        fail((e as Error).message);
      }
      const scope = [
        values.server ? `server ${values.server}` : "all servers",
        category ? `category ${category}` : "",
      ]
        .filter(Boolean)
        .join(", ");
      out(
        `${mode ? `mode → ${mode}` : "override cleared"} for ${scope}. Running proxies pick this up on the next error. (${statePath()})`,
      );
      if (mode && mode !== "observe" && mode !== "delete_only")
        out(
          `Rollback anytime: mcp-rewriter mode delete_only${values.server ? ` --server ${values.server}` : ""}`,
        );
      return;
    }
    case "status": {
      const state = readState();
      const events = readEvents(values.log ?? eventsPath());
      const servers = [
        ...new Set([...Object.keys(state.servers), ...events.map((e) => e.server)]),
      ].sort();
      if (json) {
        out(
          JSON.stringify(
            {
              state,
              resolved: Object.fromEntries(servers.map((s) => [s, resolveMode(s, cfg, state)])),
            },
            null,
            2,
          ),
        );
        return;
      }
      out(`Global override: ${state.global ?? "(none)"}   default: ${cfg.mode}`);
      for (const s of servers) {
        const r = resolveMode(s, cfg, state);
        const cats = Object.entries(r.categoryModes)
          .map(([k, v]) => `${k}=${v}`)
          .join(", ");
        out(`  ${s}: ${r.mode} (${r.source})${cats ? `  [${cats}]` : ""}`);
      }
      const hist = state.history.slice(-10);
      if (hist.length) {
        out("Recent changes:");
        for (const h of hist)
          out(
            `  ${h.ts}  ${h.mode ?? "clear"}  ${h.server ?? "*"}${h.category ? `/${h.category}` : ""}`,
          );
      }
      return;
    }
    case "scan": {
      const target = rest[0] ?? fail("usage: mcp-rewriter scan <path> [--tools tools.json]");
      const result = scanPath(target, cfg, values.tools ? loadTools(values.tools) : []);
      out(json ? JSON.stringify(result, null, 2) : renderScanMarkdown(result));
      return;
    }
    case "transform": {
      const input = JSON.parse(await readStdin()) as
        | { errorText: string; failingTool?: string; tools?: ToolDef[]; mode?: string }
        | Array<{ errorText: string; failingTool?: string; tools?: ToolDef[]; mode?: string }>;
      const one = (i: {
        errorText: string;
        failingTool?: string;
        tools?: ToolDef[];
        mode?: string;
      }) =>
        transform(
          {
            errorText: i.errorText,
            failingTool: i.failingTool,
            tools: i.tools ?? [],
            mode: i.mode ? assertMode(i.mode) : cfg.mode,
          },
          cfg,
        );
      out(JSON.stringify(Array.isArray(input) ? input.map(one) : one(input)));
      return;
    }
    case "export-ground-truth": {
      const log = values.log ?? eventsPath();
      if (!existsSync(log))
        fail(
          `no event log at ${log}; run servers with \`mcp-rewriter proxy --mode observe\` first`,
        );
      const r = exportGroundTruth(readEvents(log), {
        outDir: values.out ?? "ground-truth",
        name: values.name ?? "observed",
        snapshotDir: join(dirname(log), "tools"),
        server: values.server,
        since: values.since,
        redact: !values["no-redact"],
      });
      if (json) {
        out(JSON.stringify(r, null, 2));
        return;
      }
      out(`# Ground-truth export\n`);
      out(
        `- Detections read: ${r.seen}; new distinct errors: **${r.added.length}**; already in the file: ${r.existing}`,
      );
      out(`- Cases: ${r.casesPath}`);
      out(`- Label template: ${r.labelsPath}`);
      if (r.missingTools)
        out(
          `- ⚠️ ${r.missingTools} new case(s) have no tools/list snapshot (logged before snapshots existed, or the client never listed tools). eval-selector can't score them fairly; capture the server's tools/list and set \`tools_file\` by hand.`,
        );
      if (r.truncated)
        out(
          `- ⚠️ ${r.truncated} case(s) were cut at 1000 characters in the log; check them against the server before labeling.`,
        );
      out(
        values["no-redact"]
          ? `- ⚠️ Not redacted: the text is exactly as logged.`
          : `- Redacted ${r.redactions} likely secret(s) or personal detail(s). Redaction is a safety net, not a guarantee.`,
      );
      out(
        `\n**Read every case before you commit or share the file**: error text can carry ids, paths, names and tokens.`,
      );
      out(
        `\nNext: two people label alone (copy the template to annotator-a.jsonl and annotator-b.jsonl, rubric in docs/labeling-rubric.md), then`,
      );
      out(
        `\`python -m errorshield_verify kappa annotator-a.jsonl annotator-b.jsonl\` (from verifier/), adjudicate, and`,
      );
      out(`\`mcp-rewriter eval-selector ${r.casesPath} --labels adjudicated.jsonl\`.`);
      return;
    }
    case "eval-selector": {
      const file =
        rest[0] ??
        fail("usage: mcp-rewriter eval-selector <ground_truth.jsonl> [--labels adjudicated.jsonl]");
      const cases = loadGroundTruth(file, values.labels);
      const r = evaluate(cases, cfg);
      if (json) {
        out(JSON.stringify(r, null, 2));
        return;
      }
      out(`# Tool-selection evaluation: ${file}\n`);
      out(
        `- Cases: ${r.cases.length}${cases.unlabeled ? ` (${cases.unlabeled} without a label in ${values.labels}, skipped)` : ""}`,
      );
      out(
        `- **Precision: ${pct(r.precision)}** (target ≥ 90%) — correct tool references / all tool references emitted`,
      );
      out(
        `- Coverage: ${pct(r.coverage)} of tool-labeled cases received a correct tool reference (the rest fell back to deletion)`,
      );
      out(`- NO_TOOL accuracy: ${pct(r.noToolAccuracy)}`);
      out(`- False rewrites (wrong tool or tool on NO_TOOL): ${r.falseRewrites}`);
      out(
        `- Outcomes: ${Object.entries(r.counts)
          .map(([k, v]) => `${k}=${v}`)
          .join(", ")}`,
      );
      out(
        `- Schema match: mean ${r.schema.meanOnCorrect ?? "n/a"} on correct vs ${r.schema.meanOnIncorrect ?? "n/a"} on incorrect; flips helped=${r.schema.helped} hurt=${r.schema.hurt} → ${r.schema.recommendation}`,
      );
      const bad = r.cases.filter(
        (c) =>
          c.outcome === "wrong_tool" || c.outcome === "false_tool" || c.outcome === "not_detected",
      );
      if (bad.length) {
        out("\n| Case | Outcome | Label | Selected | Confidence |\n|---|---|---|---|---|");
        for (const c of bad)
          out(
            `| ${c.id} | ${c.outcome} | ${Array.isArray(c.label) ? c.label.join(" / ") : c.label} | ${c.selected ?? "—"} | ${c.confidence.toFixed(2)} |`,
          );
      }
      return;
    }
    case "verify": {
      const tasks =
        rest[0] ??
        fail("usage: mcp-rewriter verify <tasks.json> [--agent mock|cmd:<command>] [--trials N]");
      const verifierDir = fileURLToPath(new URL("../verifier/", import.meta.url));
      const py = process.env.PYTHON ?? "python3";
      const args = [
        "-m",
        "errorshield_verify",
        "run",
        (await import("node:path")).resolve(tasks),
        "--format",
        json ? "json" : "md",
        "--cli",
        fileURLToPath(import.meta.url),
      ];
      if (values.agent) args.push("--agent", values.agent);
      if (values.trials) args.push("--trials", values.trials);
      if (values.effort) args.push("--effort", values.effort);
      if (values["no-fallback"]) args.push("--no-fallback");
      if (values["save-episodes"])
        args.push("--save-episodes", (await import("node:path")).resolve(values["save-episodes"]));
      if (cfgPath) args.push("--config", (await import("node:path")).resolve(cfgPath));
      const r = spawnSync(py, args, { cwd: verifierDir, stdio: "inherit" });
      if (r.error) fail(`could not run ${py}: ${r.error.message}`);
      process.exitCode = r.status ?? 1;
      return;
    }
    case "funnel": {
      const f = computeFunnel(readEvents(values.log ?? eventsPath()), readState(), cfg);
      if (json) {
        out(JSON.stringify(f, null, 2));
        return;
      }
      out(`Observe → Enable conversion: ${pct(f.conversion)}`);
      out(
        `  observed ≥7d: ${f.observed7d}   green/yellow badge: ${f.badgeOk}   enabled within 14d: ${f.enabled14d}`,
      );
      for (const r of f.rows)
        out(
          `  ${r.server}: ${r.stage}  observed ${r.observedDays}d  badge ${r.badge}${r.enabledAt ? `  enabled ${r.enabledMode} @ ${r.enabledAt}` : ""}`,
        );
      return;
    }
    case "init-config": {
      const target = rest[0] ?? "errorshield.yaml";
      if (existsSync(target)) fail(`${target} already exists`);
      const here = new URL("../config/errorshield.example.yaml", import.meta.url);
      writeFileSync(target, readFileSync(here, "utf8"));
      out(`wrote ${target}`);
      return;
    }
    default:
      fail(`unknown command "${cmd}". Run mcp-rewriter --help`);
  }
}

main(process.argv.slice(2)).catch((e: Error) => fail(e.stack ?? e.message));
