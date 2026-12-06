# Quickstart

Connect an AI assistant or coding agent to [Frihet ERP](https://frihet.io) via the Model Context Protocol (MCP), either over hosted Streamable HTTP (`https://mcp.frihet.io/mcp`) or locally via stdio (`npx -y @frihet/mcp-server`).

## Surface Overview

- **Canonical operations:** `163` tools across invoicing, expenses, clients/CRM, quotes, banking reconciliation, webhooks, tax summaries, and e-invoicing
- **Local full profile (`FRIHET_TOOL_MODE=full`, stdio default):** `168` tool names (`163` canonical operations + `5` fiscal `modelo` aliases), `11` resources (`7` static + `4` live workspace resources), `10` prompts
- **Hosted grouped profile (`FRIHET_TOOL_MODE=grouped`, `https://mcp.frihet.io/mcp` default):** `171` tool names (`168` + `3` discovery meta-tools: `list_tool_groups`, `search_tools`, `describe_tool`), `7` static resources, `10` prompts
- **Zero-network demo mode:** set `FRIHET_DEMO=1` to test locally with synthetic fixture data and no API key

> **Environment variable note:** Tool exposure is controlled by `FRIHET_TOOL_MODE` (`full` or `grouped`). There is no `MCP_PROFILE` or `minimal` mode; curated reviewed profiles use dedicated flags (`FRIHET_OPENAI_MODE=true`, `FRIHET_CLAUDE_MODE=true`, `FRIHET_GOOGLE_MODE=true`, `FRIHET_MUSE_MODE=true`).

## Option 1: Hosted Streamable HTTP (Recommended)

Endpoint: `https://mcp.frihet.io/mcp` (live version reported at `https://mcp.frihet.io/health`).

Clients supporting OAuth 2.1 with PKCE and Dynamic Client Registration (DCR) can connect directly to `https://mcp.frihet.io/mcp` and sign in via browser without copying an API key.

For headless or API-key clients, pass your workspace key (`fri_...` from [app.frihet.io/settings/api](https://app.frihet.io/settings/api)) as a Bearer header:

```json
{
  "mcpServers": {
    "frihet": {
      "type": "streamable-http",
      "url": "https://mcp.frihet.io/mcp",
      "headers": {
        "Authorization": "Bearer fri_your_key_here"
      }
    }
  }
}
```

## Option 2: Local stdio (`npx -y @frihet/mcp-server`)

Requires Node.js `22.23.4+`, `24.22.1+`, or `26.12.1+`.

### Claude Code

Local stdio:

```bash
claude mcp add frihet -s user -e FRIHET_API_KEY=fri_your_key_here -- npx -y @frihet/mcp-server
claude mcp list
```

Hosted Streamable HTTP:

```bash
claude mcp add --transport http frihet https://mcp.frihet.io/mcp
```

### Claude Desktop, Cursor, Windsurf, Antigravity

Standard MCP JSON configuration (`stdio` with optional grouped progressive disclosure):

```json
{
  "mcpServers": {
    "frihet": {
      "command": "npx",
      "args": ["-y", "@frihet/mcp-server"],
      "env": {
        "FRIHET_API_KEY": "fri_your_key_here",
        "FRIHET_TOOL_MODE": "grouped"
      }
    }
  }
}
```

Common configuration file locations:

| Client | Configuration Path |
|---|---|
| Claude Desktop | `~/Library/Application Support/Claude/claude_desktop_config.json` |
| Cursor | `.cursor/mcp.json` or `~/.cursor/mcp.json` |
| Windsurf | `~/.windsurf/mcp.json` |
| Antigravity | `~/.gemini/antigravity/mcp_config.json` |

### Codex CLI

Codex uses TOML (`~/.codex/config.toml`), not JSON. Register the server with the CLI:

```bash
codex mcp add frihet --env FRIHET_API_KEY=fri_your_key_here -- npx -y @frihet/mcp-server
codex mcp list
```

To enable grouped discovery on Codex:

```bash
codex mcp add frihet --env FRIHET_API_KEY=fri_your_key_here --env FRIHET_TOOL_MODE=grouped -- npx -y @frihet/mcp-server
```

### Demo Mode (No Account or Network)

```bash
FRIHET_DEMO=1 npx -y @frihet/mcp-server
```

Demo mode serves synthetic records in memory (`_demo: true`), persists nothing, and makes zero outbound API calls.
