#!/usr/bin/env node

/**
 * Frihet MCP Server
 *
 * Model Context Protocol server for Frihet ERP.
 * Provides AI-powered access to invoices, expenses, clients, products, quotes, and webhooks.
 *
 * Authentication: Set the FRIHET_API_KEY environment variable with your Frihet API key.
 * Transport: stdio (designed for CLI tools like Claude Code, Cursor, Windsurf).
 */

import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";

import { FrihetClient } from "./client.js";
import { DemoFrihetClient } from "./demo-client.js";
import type { IFrihetClient } from "./client-interface.js";
import { normalizePublicApiBaseUrl } from "./api-origin.js";

// Single source of truth for the server version: package.json (read at runtime
// from dist/../package.json). Hardcoding it here caused repeated version drift
// (server.json/index.ts/console out of sync → audit:mcp-refs gate failure).
// Reading it once means a `npm version` bump is the ONLY place version lives.
const PKG_VERSION: string = (() => {
  try {
    const pkgPath = join(dirname(fileURLToPath(import.meta.url)), "..", "package.json");
    return JSON.parse(readFileSync(pkgPath, "utf8")).version as string;
  } catch {
    return "0.0.0";
  }
})();
import { OPENAI_ALLOWED_TOOL_COUNT, OPENAI_EXCLUDED_COUNT, OPENAI_EXCLUDED_RESOURCE_COUNT } from "./openai-profile.js";
import { OPENAI_V7_ALLOWED_TOOL_COUNT } from "./openai-v7/openai-v7-profile.js";
import { OPENAI_V8_ALLOWED_TOOL_COUNT } from "./openai-v8/openai-v8-profile.js";
import { CLAUDE_CANDIDATE_INSTRUCTIONS, CLAUDE_CANDIDATE_TOOLS } from "./claude-profile.js";
import { GOOGLE_INSTRUCTIONS, GOOGLE_CANDIDATE_TOOL_COUNT } from "./google-profile.js";
import { MUSE_INSTRUCTIONS, MUSE_CANDIDATE_TOOL_COUNT } from "./muse-profile.js";
import { resolveToolMode, GROUPED_META_TOOL_COUNT } from "./tool-exposure.js";
import {
  localMcpSurfaceComposition,
  registerMcpSurface,
} from "./server-composition.js";
import {
  AGENT_SERVER_INSTRUCTIONS,
  API_KEY_LOCATION,
} from "./agent-onboarding.js";
import { log } from "./logger.js";
import { registerShutdownHook } from "./metrics.js";
import { setTraceContext } from "./observability.js";

const USAGE = `Usage: frihet-mcp [--version | --help]

@frihet/mcp-server ${PKG_VERSION}: MCP server for Frihet ERP over stdio.
With no flag it starts the server and waits for an MCP client on stdin.

Environment:
  FRIHET_API_KEY     Your Frihet API key (starts with fri_). Required unless FRIHET_DEMO is set.
                     Create one at https://app.frihet.io/settings/api
  FRIHET_DEMO        1 or true: example data, no key, no network calls.
  FRIHET_API_URL     API base URL (default https://api.frihet.io/v1).
  FRIHET_TOOL_MODE   full (default) or grouped.
  FRIHET_MCP_DEBUG   1 or true: debug logs on stderr.

Documentation: https://github.com/Frihet-io/frihet-mcp#readme`;

function main(): void {
  // Answered before any environment check, so they work without a key.
  if (process.argv.includes("--version")) {
    console.log(PKG_VERSION);
    return;
  }
  if (process.argv.includes("--help")) {
    console.log(USAGE);
    return;
  }
  const openaiMode = process.env.FRIHET_OPENAI_MODE === "true";
  const openaiCandidateV7 = process.env.FRIHET_OPENAI_CANDIDATE_V7 === "1" || process.env.FRIHET_OPENAI_CANDIDATE_V7 === "true";
  const openaiCandidateV8 = process.env.FRIHET_OPENAI_CANDIDATE_V8 === "1" || process.env.FRIHET_OPENAI_CANDIDATE_V8 === "true";
  const claudeMode = process.env.FRIHET_CLAUDE_MODE === "true";
  const googleMode = process.env.FRIHET_GOOGLE_MODE === "true";
  const museMode = process.env.FRIHET_MUSE_MODE === "true";
  const mcpAppsMode = process.env.FRIHET_MCP_APPS === "1" || process.env.FRIHET_MCP_APPS === "true";
  const activeModes = [openaiMode, claudeMode, googleMode, museMode].filter(Boolean).length;
  if (activeModes > 1) {
    console.error("Error: FRIHET_OPENAI_MODE, FRIHET_CLAUDE_MODE, FRIHET_GOOGLE_MODE, and FRIHET_MUSE_MODE are mutually exclusive");
    process.exit(1);
  }
  if (openaiCandidateV7 && !openaiMode) {
    console.error("Error: FRIHET_OPENAI_CANDIDATE_V7 requires FRIHET_OPENAI_MODE=true");
    process.exit(1);
  }
  if (openaiCandidateV8 && !openaiMode) {
    console.error("Error: FRIHET_OPENAI_CANDIDATE_V8 requires FRIHET_OPENAI_MODE=true");
    process.exit(1);
  }
  if (mcpAppsMode && activeModes > 0) {
    console.error("Error: FRIHET_MCP_APPS cannot be combined with FRIHET_OPENAI_MODE, FRIHET_CLAUDE_MODE, FRIHET_GOOGLE_MODE, or FRIHET_MUSE_MODE");
    process.exit(1);
  }
  const apiKey = process.env.FRIHET_API_KEY;

  // Demo mode: FRIHET_DEMO=1|true serves fixture-backed example data with NO
  // network calls and NO API key required. It's an explicit opt-in, so it wins
  // even if a real key happens to be present. See demo-client.ts / demo-fixtures.ts.
  const demoFlag = process.env.FRIHET_DEMO;
  const demoMode = demoFlag === "1" || demoFlag === "true";

  if (!demoMode && !apiKey) {
    // Human-readable first, then one machine-readable line. An agent that only
    // gets prose here has to guess; the JSON line gives it a code to branch on
    // and the two recoveries that actually exist. /settings/api is the real,
    // routable screen — there is no "Developers" section in the app.
    console.error(
      "Error: FRIHET_API_KEY environment variable is required.\n\n" +
        "Get your API key:\n" +
        "  1. Create a free account at https://app.frihet.io\n" +
        "  2. Open https://app.frihet.io/settings/api\n" +
        "  3. Create a key (it starts with fri_) and add it to your MCP configuration\n\n" +
        "Or try it instantly with no key: set FRIHET_DEMO=1 for example data.\n\n" +
        "Documentation: https://docs.frihet.io/desarrolladores/mcp-server\n",
    );
    console.error(
      JSON.stringify({
        error: {
          code: "FRIHET_API_KEY_MISSING",
          message: "FRIHET_API_KEY environment variable is required",
          obtainAt: API_KEY_LOCATION,
          recovery: [
            { action: "set_env", env: { FRIHET_API_KEY: "fri_<key>" } },
            { action: "run_without_credentials", env: { FRIHET_DEMO: "1" } },
          ],
          docs: "https://docs.frihet.io/desarrolladores/mcp-server",
        },
      }),
    );
    process.exit(1);
  }

  const baseUrlRaw = process.env.FRIHET_API_URL;
  let baseUrl: string | undefined;

  if (!demoMode && baseUrlRaw !== undefined) {
    try {
      baseUrl = normalizePublicApiBaseUrl(baseUrlRaw);
    } catch (error) {
      console.error(
        `Error: ${error instanceof Error ? error.message : "FRIHET_API_URL is invalid"}.\n` +
          "It must be a canonical https:// URL with a trusted frihet.io hostname.\n",
      );
      process.exit(1);
    }
  }

  const client: IFrihetClient = demoMode
    ? new DemoFrihetClient()
    : new FrihetClient(apiKey as string, baseUrl);

  if (demoMode) {
    console.error(
      "[frihet-mcp] DEMO MODE — serving example fixtures, no real data, nothing persisted",
    );
  }

  // Set the fixed protocol fact for Langfuse (reads LANGFUSE_* from process.env automatically).
  // Client identity is deliberately omitted from telemetry.
  setTraceContext({
    mcpVersion: "mcp/1.0",
  });

  const server = new McpServer({
    name: "frihet-erp",
    version: PKG_VERSION,
    description: claudeMode
      ? `Local Claude candidate for Frihet: ${CLAUDE_CANDIDATE_TOOLS.size} canonical operations with reviewed fiscal aliases, 1 currencies resource and 2 receivables prompts. Optional grouped discovery adds 3 names. API-dependent operations require live workspace verification; this is not a published Directory connector.`
      : googleMode
      ? `Frihet ERP profile for Google Connected Apps (Gemini & Search): ${GOOGLE_CANDIDATE_TOOL_COUNT} canonical operations with draft-only human-in-the-loop protection.`
      : museMode
      ? `Frihet ERP connector for Meta Muse: ${MUSE_CANDIDATE_TOOL_COUNT} canonical operations with draft-only human-in-the-loop protection.`
      :
      "AI-native MCP server for Frihet ERP — invoices, expenses, clients, products, quotes, webhooks, and deposits. " +
      "Provides a catalogue of 163 canonical operations; fiscal aliases and optional grouped discovery names are reported separately. " +
      "The local package serves 11 resources (7 static + 4 API-backed) and 10 workflow prompts " +
      "with full Spanish tax compliance (IVA, IGIC, IPSI).",
  }, {
    // Delivered by `initialize` to every MCP client, which hands it to the model
    // before the first tool call. This is the only onboarding channel that costs
    // the operator zero configuration. Source: src/agent-onboarding.ts.
    instructions: claudeMode
      ? CLAUDE_CANDIDATE_INSTRUCTIONS
      : googleMode
      ? GOOGLE_INSTRUCTIONS
      : museMode
      ? MUSE_INSTRUCTIONS
      : AGENT_SERVER_INSTRUCTIONS,
  });

  const toolMode = resolveToolMode();

  if (toolMode === "grouped") {
    log({
      level: "info",
      message: `Grouped tool-exposure active — tools collapsed to terse summaries, ${GROUPED_META_TOOL_COUNT} discovery meta-tools added (list_tool_groups, search_tools, describe_tool); full depth served on demand`,
      operation: "startup",
    });
  }

  if (openaiMode) {
    const allowedCount = openaiCandidateV8
      ? OPENAI_V8_ALLOWED_TOOL_COUNT
      : openaiCandidateV7
        ? OPENAI_V7_ALLOWED_TOOL_COUNT
        : OPENAI_ALLOWED_TOOL_COUNT;
    log({
      level: "info",
      message: `OpenAI safety profile active — ${allowedCount} tools allowed, prompts hidden, ${OPENAI_EXCLUDED_COUNT} defense-in-depth exclusions, ${OPENAI_EXCLUDED_RESOURCE_COUNT} resources excluded, gov IDs + credentials redacted`,
      operation: "startup",
    });
  }

  registerMcpSurface(
    server,
    client,
    {
      ...localMcpSurfaceComposition(openaiMode, toolMode === "grouped", claudeMode, googleMode, museMode),
      ...(openaiCandidateV7 ? { openaiCandidateV7: true } : {}),
      ...(openaiCandidateV8 ? { openaiCandidateV8: true } : {}),
      ...(mcpAppsMode ? { mcpAppsMode: true } : {}),
    },
  );

  // Register shutdown hook to log final metrics summary
  registerShutdownHook();

  // Connect via stdio transport
  const transport = new StdioServerTransport();
  server.connect(transport).then(() => {
    console.error(`[frihet-mcp] v${PKG_VERSION} | capability truth enabled | https://github.com/Frihet-io/frihet-mcp`);
    log({
      level: "info",
      message: "Frihet MCP server running on stdio",
      operation: "startup",
      metadata: { version: PKG_VERSION, transport: "stdio" },
    });
  }).catch((error: unknown) => {
    log({
      level: "error",
      message: "Failed to start Frihet MCP server",
      operation: "startup",
      error: { message: error instanceof Error ? error.message : String(error) },
    });
    process.exit(1);
  });
}

main();
