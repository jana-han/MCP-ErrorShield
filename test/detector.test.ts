import { describe, expect, it } from "vitest";
import { detect } from "../src/detector.js";

const cats = (t: string, toolNames: string[] = []) =>
  detect(t, { toolNames }).detections.map((d) => d.category);

describe("detector (AC-001: four categories, binary confidence, ambiguous untouched)", () => {
  it.each([
    [
      "Bad credentials. Run `gh auth login` to re-authenticate.",
      "terminal_command",
      "Bad credentials.",
    ],
    [
      "Token expired, please run `gh auth refresh` and try again.",
      "terminal_command",
      "Token expired.",
    ],
    ["Missing dependency. Run npm install foo first.", "terminal_command", "Missing dependency."],
    [
      "GITHUB_TOKEN environment variable is not set. Set GITHUB_TOKEN in your claude_desktop_config.json.",
      "config_change",
      "GITHUB_TOKEN environment variable is not set.",
    ],
    [
      "Missing credentials. Set DB_API_KEY in your .env file.",
      "config_change",
      "Missing credentials.",
    ],
    [
      "Unauthorized. Update your MCP configuration with a valid key.",
      "config_change",
      "Unauthorized.",
    ],
    [
      "Invalid API key. Get a new key at https://example.com/settings/keys.",
      "web_page",
      "Invalid API key.",
    ],
    [
      "Missing credentials (see https://example.com/docs/auth).",
      "web_page",
      "Missing credentials.",
    ],
    ["Access denied. Go to the developer portal to enable the API.", "web_page", "Access denied."],
    [
      "Invalid API key. Generate a new one in the developer portal: https://example.com/keys",
      "web_page",
      "Invalid API key.",
    ],
    [
      "API rate limit exceeded. Please try again in 60 seconds.",
      "bare_wait",
      "API rate limit exceeded.",
    ],
    ["Too many requests; wait before retrying.", "bare_wait", "Too many requests."],
  ])("%s", (text, category, remainder) => {
    const r = detect(text);
    expect(r.detections.map((d) => d.category)).toContain(category);
    expect(r.detections.every((d) => d.confidence === 1)).toBe(true);
    expect(r.remainder).toBe(remainder);
  });

  it.each([
    "Repository not found.",
    "GITHUB_TOKEN is not set.",
    "Failed to open browser.",
    "Command `npm install` failed with exit code 1.",
    "Documentation: https://docs.example.com/errors/42",
    "Retry with a valid token.",
    "Config file config.json is malformed at line 3.",
  ])("leaves non-directive / ambiguous text untouched: %s", (text) => {
    const r = detect(text);
    expect(r.detections).toEqual([]);
  });

  it.each([
    "First poll fails with a 503; retry then follows the happy sequence",
    "retry ignores errorPath and proceeds, so the client does not loop on the same error.",
    "no error context matched (retry/credential_set/auth_refresh/setup) → no tool can be selected",
    "wait for input",
  ])("does not flag a description of retrying or waiting: %s", (text) => {
    expect(cats(text)).toEqual([]);
  });

  it.each([
    "Active credentials changed while the request was in flight. Retry the request.",
    "Local daemon startup is still in progress. Retry the command; the lock has been preserved.",
    "Rate limited, try again later",
    "Please wait a moment before trying again.",
    "Retry.",
    "Quota exceeded. Wait for 30 seconds.",
    "Failed to start trial. Please try again or visit your Sentry settings.",
    "Analysis state lost. Please try again by running the analysis tool.",
    "Unlink the existing issue first; retry if another link operation was in progress.",
  ])("still flags an instruction to retry or wait: %s", (text) => {
    expect(cats(text)).toContain("bare_wait");
  });

  it("a wait that names a server tool is not bare", () => {
    expect(
      cats("Rate limited. Wait, then call search_repositories again.", ["search_repositories"]),
    ).toEqual([]);
    expect(cats("Rate limited. Wait before retrying.", ["search_repositories"])).toEqual([
      "bare_wait",
    ]);
  });

  it("attaches a leading conditional clause to the step", () => {
    const r = detect("Not found. If the problem persists, visit https://status.example.com.");
    expect(r.remainder).toBe("Not found.");
    expect(r.detections[0]!.span).toContain("If the problem persists");
  });

  it("keeps multi-sentence diagnostics and dotted filenames intact", () => {
    const r = detect(
      "Request failed (HTTP 401). The token in ~/.config/app/config.json was rejected. Please edit your config file and restart.",
    );
    expect(r.remainder).toBe(
      "Request failed (HTTP 401). The token in ~/.config/app/config.json was rejected.",
    );
  });

  it("is deterministic", () => {
    const t = "Token expired, please run `gh auth refresh` and try again.";
    expect(detect(t)).toEqual(detect(t));
  });
});
