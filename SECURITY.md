# Security policy

ErrorShield sits between an MCP client and an MCP server and changes the text of tool errors. A flaw
in it can mislead an agent, leak data from error messages or break the stdio stream, so security
reports are taken seriously.

## Supported versions

The project is pre-1.0. Only the latest release on `main` gets security fixes.

## Reporting a vulnerability

**Please don't open a public issue.** Report it privately through GitHub:

1. Go to the repository's **Security** tab.
2. Click **Report a vulnerability**.
3. Describe the problem, how to reproduce it, and what an attacker could do with it.

You should get an acknowledgement within 7 days. We'll keep you updated on the fix and credit you in
the release notes unless you'd rather stay anonymous.

## What's in scope

- A rewrite or `[HOST_ACTION]` that a malicious server can steer to make an agent call an
  unintended tool or take an unintended action.
- Error text, arguments or other data from one call leaking into another, into logs or into reports.
- Input that crashes the proxy, hangs it, or corrupts the JSON-RPC stream.
- Problems in the verification harness that could expose API keys or credentials.

Out of scope: vulnerabilities in the MCP servers or clients that ErrorShield wraps, and anything
that needs an already compromised machine.

## Keeping secrets out of reports

Remove API keys, tokens and personal data from error messages, logs and episode files before you
share them, in a report or anywhere else.
