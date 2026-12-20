# Installing SafeSlice MCP Server (AI Agent Instructions)

Use these instructions to install and connect the **SafeSlice** MCP server (`https://api.vitalfew.dev/mcp`) in Claude Code, Cursor, Cline, Roo Code, Windsurf, Codex, or any MCP-compatible host.

SafeSlice exposes 7 verified tools:
- `read_url` — Fetch a public URL, scrub hidden DOM/Unicode smuggling & indirect prompt injections, and return a verbatim query-focused slice.
- `read_github_thread` — Collapse long GitHub issue/PR threads into repro + root cause + fix blocks while quarantining poisoned comments.
- `slice_ci_log` — Strip ANSI noise, timestamps, and progress bars from massive CI/pytest/cargo/build logs down to the verbatim root-cause traceback.
- `search_verified_skills` — Injection-audited search over indexed `SKILL.md` skills.
- `get_balance` — Read API key balance, tier, spend cap, and RPM limits.
- `get_usage` — Read aggregate usage totals for the API key.
- `create_checkout_link` — Create a 1-click Stripe Checkout top-up link (`$5`, `$20`, `$50`, `$100`; requires `billing:link` scope).

Pricing: flat `$0.01 / 1M input tokens` (no subscriptions; prepaid credits never expire; Stripe or Base mainnet USDC via x402).

## Step 1: Obtain an API Key

Ask the user for an existing `SAFESLICE_API_KEY` (`ss_live_...`), OR start RFC 8628 Device Authorization so the user can approve a scoped key in one click:

```bash
curl -sS -X POST https://api.vitalfew.dev/v1/agent/auth/device \
  -H "Content-Type: application/json" \
  -d '{"client_name":"Coding Agent","scopes":["inference","billing:read"]}'
```

Show the user `verification_uri_complete` (`https://vitalfew.dev/activate?user_code=...`), then poll `POST https://api.vitalfew.dev/v1/agent/auth/token` with `{"grant_type":"urn:ietf:params:oauth:grant-type:device_code","device_code":"..."}` until `access_token` (`ss_live_...`) is returned.

## Step 2A: Native Streamable-HTTP Configuration (Preferred)

For hosts supporting remote Streamable HTTP MCP servers (Claude Code, Cursor, Codex, Windsurf, Cline):

```json
{
  "mcpServers": {
    "safeslice": {
      "type": "streamable-http",
      "url": "https://api.vitalfew.dev/mcp",
      "headers": {
        "Authorization": "Bearer ${SAFESLICE_API_KEY}"
      }
    }
  }
}
```

### Claude Code CLI one-liner
```bash
claude mcp add --transport http safeslice https://api.vitalfew.dev/mcp \
  --header "Authorization: Bearer $SAFESLICE_API_KEY"
```

## Step 2B: Stdio Bridge Configuration (For Stdio-Only MCP Clients)

For clients that only support local `stdio` MCP servers:

```json
{
  "mcpServers": {
    "safeslice": {
      "command": "npx",
      "args": ["-y", "@vitalfew/safeslice-mcp"],
      "env": {
        "SAFESLICE_API_KEY": "ss_live_..."
      }
    }
  }
}
```

## Step 3: Verify Connection

Call `get_balance` (free, read-only) or test via `curl`:

```bash
curl -sS -X POST https://api.vitalfew.dev/mcp \
  -H "Content-Type: application/json" \
  -H "Accept: application/json, text/event-stream" \
  -d '{"jsonrpc":"2.0","id":1,"method":"tools/list","params":{}}'
```

Full API & agent playbook: `https://api.vitalfew.dev/llms.txt`
Public benchmarks: `https://api.vitalfew.dev/benchmarks.md`
