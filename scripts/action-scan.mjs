#!/usr/bin/env node
// Runs `mcp-rewriter scan` for the GitHub Action (action.yml): writes the JSON report, a Markdown job
// summary, one warning annotation per finding, and the `findings` output; optionally fails the step.
import { execFileSync } from "node:child_process";
import { appendFileSync, writeFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const cli = join(dirname(fileURLToPath(import.meta.url)), "..", "dist", "cli.js");
const env = (name, fallback = "") => (process.env[name] ?? fallback).trim();

const target = env("INPUT_PATH", ".");
const tools = env("INPUT_TOOLS");
const config = env("INPUT_CONFIG");
const failOn = env("INPUT_FAIL_ON_FINDINGS", "false").toLowerCase();
const reportPath = env("INPUT_REPORT_PATH", "errorshield-scan.json");

if (!["true", "false"].includes(failOn)) {
  console.log(`::error::fail-on-findings must be "true" or "false", got "${failOn}"`);
  process.exit(1);
}

const args = [cli, "scan", target];
if (tools) args.push("--tools", tools);
if (config) args.push("--config", config);
const run = (format) =>
  execFileSync(process.execPath, [...args, "--format", format], {
    encoding: "utf8",
    maxBuffer: 64 * 1024 * 1024,
  });

const json = run("json");
writeFileSync(reportPath, json);
const result = JSON.parse(json);
const findings = result.findings ?? [];

// Annotation text must escape %, CR and LF; properties also escape : and ,
const escData = (s) => String(s).replace(/%/g, "%25").replace(/\r/g, "%0D").replace(/\n/g, "%0A");
const escProp = (s) => escData(s).replace(/:/g, "%3A").replace(/,/g, "%2C");
for (const f of findings) {
  const msg = `${f.categories.join(", ")}: an agent can't follow this. Suggested fix: ${f.suggestion}`;
  console.log(
    `::warning file=${escProp(f.file)},line=${f.line},title=${escProp("Agent-hostile error message")}::${escData(msg)}`,
  );
}

console.log(
  `Scanned ${result.filesScanned} files, ${result.literalsExamined} error strings: ${findings.length} agent-hostile.`,
);
if (process.env.GITHUB_STEP_SUMMARY)
  appendFileSync(process.env.GITHUB_STEP_SUMMARY, `${run("md")}\n`);
if (process.env.GITHUB_OUTPUT)
  appendFileSync(
    process.env.GITHUB_OUTPUT,
    `findings=${findings.length}\nreport-path=${reportPath}\n`,
  );

if (failOn === "true" && findings.length > 0) {
  console.log(
    `::error::MCP ErrorShield found ${findings.length} agent-hostile error message(s). See the job summary.`,
  );
  process.exit(1);
}
