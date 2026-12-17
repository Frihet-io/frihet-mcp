#!/usr/bin/env node
/**
 * Context-economy measurement (bytes / estimated tokens an agent pays per task).
 *
 * For every surface composition used by benchmark-cold-agent-and-journeys.mjs
 * (plus the two real grouped hosts: mcp.frihet.io default and the Claude
 * Worker), this script connects an in-memory MCP client and measures:
 *   - tools/list: tool count, total bytes, bytes split by field, top-15 tools
 *   - initialize instructions bytes
 *   - progressive-discovery path for typical tasks (grouped surfaces only):
 *     search_tools(query, limit 5) + describe_tool(top hit), full JSON-RPC
 *     result bytes (content + structuredContent)
 *
 * Bytes are UTF-8 bytes of the compact JSON serialisation (what a JSON-RPC
 * transport carries). Tokens are estimated as ceil(bytes / 4) — a coarse,
 * tokenizer-agnostic approximation; real tokenizers differ by ±25% and JSON
 * punctuation usually tokenises worse than prose.
 *
 * Flags:
 *   --write   Write the report to docs/conformance/context-economy-2027.json
 *   --check   Compare the live measurement with the committed report (exact)
 *   (none)    Print the report to stdout
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync, writeFileSync } from "node:fs";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

import { AGENT_SERVER_INSTRUCTIONS } from "../dist/agent-onboarding.js";
import { CLAUDE_CANDIDATE_INSTRUCTIONS } from "../dist/claude-profile.js";
import {
  localMcpSurfaceComposition,
  registerMcpSurface,
  remoteMcpSurfaceComposition,
} from "../dist/server-composition.js";

const REPORT_PATH = new URL("../docs/conformance/context-economy-2027.json", import.meta.url);

/** Typical cold-agent tasks (subset of the FRI-260 24-task benchmark). */
export const TYPICAL_TASKS = [
  { id: "T1", query: "facturas pendientes de cobro" },
  { id: "T2", query: "crea un cliente nuevo" },
  { id: "T3", query: "borrador del modelo 303 IVA" },
  { id: "T4", query: "list my recent expenses" },
  { id: "T5", query: "concilia el banco con facturas" },
];

export const SURFACES = [
  {
    id: "full_local",
    label: "Full local npm stdio (FRIHET_TOOL_MODE unset = full)",
    host: "npm @frihet/mcp-server default",
    composition: () => localMcpSurfaceComposition(false, false, false),
    instructions: AGENT_SERVER_INSTRUCTIONS,
  },
  {
    id: "remote_grouped",
    label: "Remote grouped discovery remoteMcpSurfaceComposition(false,true,false)",
    host: "mcp.frihet.io default Worker ([vars] FRIHET_TOOL_MODE=grouped)",
    composition: () => remoteMcpSurfaceComposition(false, true, false),
    instructions: "",
  },
  {
    id: "claude_grouped_remote",
    label: "Claude Worker remoteMcpSurfaceComposition(false,true,true)",
    host: "Claude connector Worker (wrangler.claude.toml FRIHET_TOOL_MODE=grouped)",
    composition: () => remoteMcpSurfaceComposition(false, true, true),
    instructions: CLAUDE_CANDIDATE_INSTRUCTIONS,
  },
  {
    id: "claude_full_local",
    label: "Claude profile full mode localMcpSurfaceComposition(false,false,true)",
    host: "npm FRIHET_CLAUDE_MODE=1 (benchmark claudeSet)",
    composition: () => localMcpSurfaceComposition(false, false, true),
    instructions: CLAUDE_CANDIDATE_INSTRUCTIONS,
  },
  {
    id: "openai_v8",
    label: "OpenAI candidate v8 localMcpSurfaceComposition(true,…,{openaiCandidateV8})",
    host: "OpenAI v8 candidate (frozen reviewed descriptors)",
    composition: () => localMcpSurfaceComposition(true, false, false, false, false, { openaiCandidateV8: true }),
    instructions: AGENT_SERVER_INSTRUCTIONS,
  },
  {
    id: "openai_v7",
    label: "OpenAI candidate v7 localMcpSurfaceComposition(true,…,{openaiCandidateV7})",
    host: "OpenAI v7 candidate (frozen reviewed descriptors)",
    composition: () => localMcpSurfaceComposition(true, false, false, false, false, { openaiCandidateV7: true }),
    instructions: AGENT_SERVER_INSTRUCTIONS,
  },
];

const bytes = (value) => (value === undefined ? 0 : Buffer.byteLength(JSON.stringify(value), "utf8"));
const tokens = (b) => Math.ceil(b / 4);

function createNoApiProxy() {
  return new Proxy({}, {
    get: (_target, prop) => {
      if (typeof prop !== "string" || ["then", "isDemoClient", "constructor"].includes(prop)) return undefined;
      return () => { throw new Error(`Context-economy measurement must not call the ERP API (${prop})`); };
    },
  });
}

async function connect(composition, instructions) {
  const server = new McpServer({ name: "Frihet", version: "0.0.0-measure" }, instructions ? { instructions } : undefined);
  registerMcpSurface(server, createNoApiProxy(), composition);
  const client = new Client({ name: "context-economy", version: "1.0.0" }, { capabilities: {} });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(b), client.connect(a)]);
  return { client, close: () => Promise.allSettled([client.close(), server.close()]) };
}

function splitTool(tool) {
  const { description, inputSchema, outputSchema, annotations, _meta, ...rest } = tool;
  return {
    description: bytes(description),
    inputSchema: bytes(inputSchema),
    outputSchema: bytes(outputSchema),
    annotationsAndMeta: bytes(annotations) + bytes(_meta),
    other: bytes(rest),
  };
}

/** Full result bytes plus the share duplicated between text content and structuredContent. */
function resultBytes(result) {
  const content = bytes(result.content);
  const structured = bytes(result.structuredContent);
  return { total: bytes(result), content, structuredContent: structured };
}

export async function measureSurface(surface) {
  const { client, close } = await connect(surface.composition(), surface.instructions);
  try {
    const { tools } = await client.listTools();
    const split = { description: 0, inputSchema: 0, outputSchema: 0, annotationsAndMeta: 0, other: 0 };
    const perTool = tools.map((tool) => {
      const s = splitTool(tool);
      for (const k of Object.keys(split)) split[k] += s[k];
      return { name: tool.name, bytes: bytes(tool), ...s };
    });
    const listBytes = bytes({ tools });
    const instructionsBytes = Buffer.byteLength(client.getInstructions() ?? "", "utf8");
    const names = new Set(tools.map((t) => t.name));
    const report = {
      id: surface.id,
      label: surface.label,
      host: surface.host,
      toolCount: tools.length,
      toolsListBytes: listBytes,
      toolsListTokensEst: tokens(listBytes),
      bytesByField: split,
      top15: perTool.sort((a, b) => b.bytes - a.bytes || a.name.localeCompare(b.name)).slice(0, 15)
        .map(({ name, bytes: b, description, inputSchema, outputSchema }) => ({ name, bytes: b, description, inputSchema, outputSchema })),
      initializeInstructionsBytes: instructionsBytes,
      progressiveDiscovery: names.has("search_tools") && names.has("describe_tool"),
    };
    if (report.progressiveDiscovery) {
      const tasks = [];
      for (const task of TYPICAL_TASKS) {
        const search = await client.callTool({ name: "search_tools", arguments: { query: task.query, limit: 5 } });
        const top = search.structuredContent?.tools?.[0]?.name ?? null;
        const describe = top ? await client.callTool({ name: "describe_tool", arguments: { name: top } }) : { content: [] };
        const s = resultBytes(search);
        const d = resultBytes(describe);
        // Agents that omit `limit` get the server default (25 hits).
        const searchDefault = await client.callTool({ name: "search_tools", arguments: { query: task.query } });
        tasks.push({
          id: task.id,
          query: task.query,
          topHit: top,
          searchBytes: s,
          describeBytes: d,
          taskBytes: s.total + d.total,
          searchDefaultLimitBytes: bytes(searchDefault),
        });
      }
      const sum = tasks.reduce((n, t) => n + t.taskBytes, 0);
      const groups = await client.callTool({ name: "list_tool_groups", arguments: {} });
      report.discovery = {
        listToolGroupsBytes: bytes(groups),
        meanSearchDefaultLimitBytes: Math.round(tasks.reduce((n, t) => n + t.searchDefaultLimitBytes, 0) / tasks.length),
        tasks,
        meanTaskBytes: Math.round(sum / tasks.length),
        meanTaskTokensEst: tokens(Math.round(sum / tasks.length)),
      };
    }
    report.coldStartBytes = listBytes + instructionsBytes;
    report.coldStartTokensEst = tokens(report.coldStartBytes);
    return report;
  } finally {
    await close();
  }
}

export async function measureAll() {
  const surfaces = [];
  for (const surface of SURFACES) surfaces.push(await measureSurface(surface));
  return {
    schema: "frihet.context-economy/v1",
    method: {
      bytes: "UTF-8 bytes of compact JSON (JSON.stringify) of the MCP result object as returned to the client",
      tokens: "estimated as ceil(bytes/4); tokenizer-agnostic approximation, real counts vary ±25%",
      transport: "in-memory MCP client/server (no network, no ERP API calls)",
      typicalTask: "search_tools(query, limit 5) + describe_tool(top hit) result bytes",
    },
    surfaces,
  };
}

/** Headline numbers per surface, used for the frozen pre-change baseline block. */
export function summarize(report) {
  return Object.fromEntries(report.surfaces.map((s) => [s.id, {
    toolCount: s.toolCount,
    toolsListBytes: s.toolsListBytes,
    initializeInstructionsBytes: s.initializeInstructionsBytes,
    ...(s.discovery ? {
      meanTaskBytes: s.discovery.meanTaskBytes,
      meanSearchDefaultLimitBytes: s.discovery.meanSearchDefaultLimitBytes,
      listToolGroupsBytes: s.discovery.listToolGroupsBytes,
    } : {}),
  }]));
}

function readCommitted() {
  try {
    return JSON.parse(readFileSync(REPORT_PATH, "utf8"));
  } catch {
    return undefined;
  }
}

const isMain = process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href;
if (isMain) {
  const report = await measureAll();
  // The pre-change baseline is measured once on the base commit and carried
  // forward verbatim, so the report always shows before -> after.
  const committed = readCommitted();
  if (committed?.baseline) report.baseline = committed.baseline;
  if (process.argv.includes("--write-baseline")) {
    const commit = execFileSync("git", ["rev-parse", "--short", "HEAD"], { encoding: "utf8" }).trim();
    report.baseline = { commit, note: "measured on the base commit before the context-economy change", surfaces: summarize(report) };
  }
  report.current = summarize(report);
  const json = `${JSON.stringify(report, null, 2)}\n`;
  if (process.argv.includes("--write") || process.argv.includes("--write-baseline")) {
    writeFileSync(REPORT_PATH, json);
    console.log(`wrote ${REPORT_PATH.pathname}`);
  } else if (process.argv.includes("--check")) {
    const committed = readFileSync(REPORT_PATH, "utf8");
    assert.equal(json, committed, "context-economy report drifted: run `node scripts/measure-context-economy.mjs --write`");
    console.log("context-economy report matches committed baseline");
  } else {
    process.stdout.write(json);
  }
  for (const s of report.surfaces) {
    console.error(`${s.id.padEnd(22)} tools=${String(s.toolCount).padStart(3)} list=${s.toolsListBytes}B (~${s.toolsListTokensEst} tok)` +
      (s.discovery ? ` task=${s.discovery.meanTaskBytes}B` : ""));
  }
}
