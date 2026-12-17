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
 *
 * Approved-profile byte pins (separate from the report above):
 *   --write-profile-pins   Regenerate src/__tests__/fixtures/approved-profile-pins.json and
 *                          print which profile changed. The ONLY sanctioned way to
 *                          change that fixture, and a change means an approved
 *                          surface changed: that needs an explicit decision, not a re-snapshot.
 *   --check-profile-pins   Compare the live bytes with the fixture (exit 1 on any drift)
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";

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
export const PROFILE_PINS_PATH = new URL("../src/__tests__/fixtures/approved-profile-pins.json", import.meta.url);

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

const TOOL_FIELDS = ["name", "title", "description", "inputSchema", "outputSchema", "annotations", "_meta", "execution"];

/**
 * Per-field VALUE bytes of one listed tool. `other` = any field not named above;
 * `structure` = what is left of the descriptor (braces, quotes, key names, commas),
 * so the fields always sum to the tool's full bytes.
 */
function splitTool(tool) {
  const split = Object.fromEntries(TOOL_FIELDS.map((f) => [f, bytes(tool[f])]));
  split.other = Object.entries(tool).filter(([k]) => !TOOL_FIELDS.includes(k)).reduce((n, [, v]) => n + bytes(v), 0);
  split.structure = bytes(tool) - Object.values(split).reduce((n, v) => n + v, 0);
  return split;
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
    const split = Object.fromEntries([...TOOL_FIELDS, "other", "structure"].map((f) => [f, 0]));
    const perTool = tools.map((tool) => {
      const s = splitTool(tool);
      for (const k of Object.keys(split)) split[k] += s[k];
      return { ...s, name: tool.name, bytes: bytes(tool) };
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

/**
 * Approved profiles (OpenAI, Claude, Google, Muse). Their tools/list and
 * meta-tool output are frozen review artifacts: each is pinned as sha256 of the
 * exact JSON-RPC `result` bytes the server serialises, tapped on the server
 * transport (before the client SDK parses and re-validates anything).
 */
export const APPROVED_PROFILE_SURFACES = [
  { id: "openai_reviewed", composition: () => localMcpSurfaceComposition(true, false, false) },
  { id: "openai_v7", composition: () => localMcpSurfaceComposition(true, false, false, false, false, { openaiCandidateV7: true }) },
  { id: "openai_v8", composition: () => localMcpSurfaceComposition(true, false, false, false, false, { openaiCandidateV8: true }) },
  { id: "claude_full", composition: () => localMcpSurfaceComposition(false, false, true) },
  { id: "claude_grouped_local", composition: () => localMcpSurfaceComposition(false, true, true) },
  { id: "claude_grouped_remote", composition: () => remoteMcpSurfaceComposition(false, true, true) },
  { id: "google_full", composition: () => localMcpSurfaceComposition(false, false, false, true) },
  { id: "google_grouped", composition: () => localMcpSurfaceComposition(false, true, false, true) },
  { id: "muse_full", composition: () => localMcpSurfaceComposition(false, false, false, false, true) },
  { id: "muse_grouped", composition: () => localMcpSurfaceComposition(false, true, false, false, true) },
];

const pinOf = (resultJson) => ({
  bytes: Buffer.byteLength(resultJson, "utf8"),
  sha256: createHash("sha256").update(resultJson, "utf8").digest("hex"),
});

/** `beforeRegister(server)` exists so tests can prove the pins notice a change (e.g. the compaction leaking in). */
export async function pinSurface(surface, { beforeRegister } = {}) {
  const server = new McpServer({ name: "Frihet", version: "0.0.0-pin" });
  beforeRegister?.(server);
  registerMcpSurface(server, createNoApiProxy(), surface.composition());
  const client = new Client({ name: "profile-pins", version: "1.0.0" }, { capabilities: {} });
  const [a, b] = InMemoryTransport.createLinkedPair();
  // Server-side tap: the JSON-RPC result exactly as the server serialises it.
  const results = new Map();
  const send = b.send.bind(b);
  b.send = (message, options) => {
    if (message && "result" in message && message.id !== undefined) results.set(message.id, JSON.stringify(message.result));
    return send(message, options);
  };
  await Promise.all([server.connect(b), client.connect(a)]);
  const served = async (call) => {
    const before = new Set(results.keys());
    const response = await call();
    const fresh = [...results.keys()].filter((id) => !before.has(id));
    assert.equal(fresh.length, 1, "expected exactly one server response per call");
    return { response, json: results.get(fresh[0]) };
  };
  try {
    const list = await served(() => client.listTools());
    assert.equal(list.response.nextCursor, undefined, "tools/list is paginated: pin every page");
    const names = new Set(list.response.tools.map((t) => t.name));
    const pin = { toolCount: names.size, toolsList: pinOf(list.json) };
    if (names.has("search_tools") && names.has("describe_tool") && names.has("list_tool_groups")) {
      const groups = await served(() => client.callTool({ name: "list_tool_groups", arguments: {} }));
      const queries = [];
      for (const task of TYPICAL_TASKS) {
        const search = await served(() => client.callTool({ name: "search_tools", arguments: { query: task.query, limit: 5 } }));
        const topHit = search.response.structuredContent?.tools?.[0]?.name ?? null;
        const entry = { id: task.id, query: task.query, topHit, search_tools: pinOf(search.json) };
        if (topHit) {
          entry.describe_tool = pinOf((await served(() => client.callTool({ name: "describe_tool", arguments: { name: topHit } }))).json);
        }
        queries.push(entry);
      }
      pin.meta = { list_tool_groups: pinOf(groups.json), queries };
    }
    return pin;
  } finally {
    await Promise.allSettled([client.close(), server.close()]);
  }
}

export async function computeProfilePins() {
  const profiles = {};
  for (const surface of APPROVED_PROFILE_SURFACES) profiles[surface.id] = await pinSurface(surface);
  return {
    schema: "frihet.approved-profile-pins/v1",
    note: "sha256 of the exact JSON-RPC result bytes served by each approved profile (tools/list, plus list_tool_groups and search_tools(limit 5)+describe_tool(top hit) for 5 fixed queries where the profile exposes them). Never edit by hand and never re-snapshot to turn a red test green: regenerate only with `node scripts/measure-context-economy.mjs --write-profile-pins` when an approved-surface change is intended and approved.",
    profiles,
  };
}

/** Flat `profile.path -> sha256` view, for readable diffs. */
export function flattenPins(pins) {
  const flat = {};
  for (const [id, p] of Object.entries(pins.profiles)) {
    flat[`${id}.tools/list`] = p.toolsList.sha256;
    if (p.meta) {
      flat[`${id}.list_tool_groups`] = p.meta.list_tool_groups.sha256;
      for (const q of p.meta.queries) {
        flat[`${id}.${q.id}.search_tools`] = q.search_tools.sha256;
        if (q.describe_tool) flat[`${id}.${q.id}.describe_tool`] = q.describe_tool.sha256;
      }
    }
  }
  return flat;
}

/** Names of the approved profiles whose pinned bytes differ between two pin sets. */
export function changedProfiles(before, after) {
  const a = flattenPins(before);
  const b = flattenPins(after);
  const changed = new Map();
  for (const key of new Set([...Object.keys(a), ...Object.keys(b)])) {
    if (a[key] !== b[key]) {
      const id = key.split(".")[0];
      changed.set(id, [...(changed.get(id) ?? []), key]);
    }
  }
  return changed;
}

function readCommitted() {
  try {
    return JSON.parse(readFileSync(REPORT_PATH, "utf8"));
  } catch {
    return undefined;
  }
}

const isMain = process.argv[1] && import.meta.url === new URL(`file://${process.argv[1]}`).href;
if (isMain && (process.argv.includes("--write-profile-pins") || process.argv.includes("--check-profile-pins"))) {
  const live = await computeProfilePins();
  const committed = existsSync(PROFILE_PINS_PATH) ? JSON.parse(readFileSync(PROFILE_PINS_PATH, "utf8")) : { profiles: {} };
  const changed = changedProfiles(committed, live);
  for (const surface of APPROVED_PROFILE_SURFACES) {
    const keys = changed.get(surface.id);
    console.error(`${surface.id.padEnd(22)} ${keys ? `CHANGED (${keys.length}): ${keys.join(", ")}` : "unchanged"}`);
  }
  if (process.argv.includes("--write-profile-pins")) {
    writeFileSync(PROFILE_PINS_PATH, `${JSON.stringify(live, null, 2)}\n`);
    console.log(`wrote ${PROFILE_PINS_PATH.pathname} (${changed.size} profile(s) changed)`);
  } else if (changed.size > 0) {
    console.error("approved-profile bytes drifted from the pinned fixture");
    process.exitCode = 1;
  } else {
    console.log("approved-profile pins match");
  }
} else if (isMain) {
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
