#!/usr/bin/env sh
# Add ErrorShield-wrapped servers to Claude Code. Everything after the first `--` is the command
# Claude Code runs; everything after the second is the server ErrorShield wraps.

# The demo server, with rewriting on, to see what changes:
claude mcp add demo -- mcp-rewriter proxy --server-name demo --mode rewrite_all -- mcp-rewriter demo-server

# A real server, in observe mode first:
claude mcp add github -e GITHUB_PERSONAL_ACCESS_TOKEN="$GITHUB_PERSONAL_ACCESS_TOKEN" \
  -- mcp-rewriter proxy --server-name github --policy observe -- npx -y @modelcontextprotocol/server-github
