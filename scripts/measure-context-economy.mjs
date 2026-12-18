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
 *   --check-profile-pins   Compare the live bytes with the fixture (exit 1 on drift in a pinned result)
 *   What is pinned is listed above APPROVED_PROFILE_SURFACES. The two pin flags
 *   cannot be combined with each other or with the report flags (exit 2).
 *
 * Any other argument, including a flag written as `--flag=value`, exits 2.
 */

import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { createInterface } from "node:readline";
import { fileURLToPath, pathToFileURL } from "node:url";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { LATEST_PROTOCOL_VERSION } from "@modelcontextprotocol/sdk/types.js";

import { AGENT_SERVER_INSTRUCTIONS } from "../dist/agent-onboarding.js";
import { CLAUDE_CANDIDATE_INSTRUCTIONS } from "../dist/claude-profile.js";
import { FISCAL_MODELO_ALIASES } from "../dist/fiscal-aliases.js";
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
      remoteSurfaces: "composed in-process with the root SDK and zod, not with the Worker's installed copies or transport",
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
 * Approved profiles (OpenAI, Claude, Google, Muse). Pinned per surface as sha256
 * of the JSON-RPC `result`:
 *   - initialize (instructions, serverInfo, capabilities; serverInfo.version is
 *     replaced by a placeholder so a release bump does not move the pin)
 *   - tools/list, resources/list, prompts/list ("absent" without the capability)
 *   - grouped surfaces only: list_tool_groups, search_tools for the TYPICAL_TASKS
 *     queries, and describe_tool for EVERY name tools/list serves (for the fiscal
 *     aliases on claude grouped that is the "No tool named" error, as served)
 * NOT pinned, among others: resources/read, prompts/get, ordinary tool call
 * results, search_tools for any other query, local OpenAI grouped mode, the
 * hosted OpenAI v7 candidate and the hosted Claude full mode.
 *
 * `stdio` surfaces: initialize and the three lists are also read from a spawned
 * `dist/index.js` with that env (the production stdio server), and its tools/list
 * must equal the in-process one.
 *
 * `claude_grouped_remote` and `openai_remote` (what the frihet-openai-mcp host,
 * i.e. ChatGPT, is configured to serve; it sends no instructions) are
 * EQUIVALENCES, not Worker bytes: they are composed here with the root SDK and
 * zod, mirroring the construction in workers/remote-mcp/src/index.ts. The pins
 * test checks those source lines, the OpenAI host's wrangler vars and that the
 * Worker lockfile resolves the same SDK and zod versions; the Worker's `agents`
 * HTTP transport is not exercised.
 */
export const APPROVED_PROFILE_SURFACES = [
  { id: "openai_reviewed", stdio: { FRIHET_OPENAI_MODE: "true" }, composition: () => localMcpSurfaceComposition(true, false, false) },
  { id: "openai_v7", stdio: { FRIHET_OPENAI_MODE: "true", FRIHET_OPENAI_CANDIDATE_V7: "1" }, composition: () => localMcpSurfaceComposition(true, false, false, false, false, { openaiCandidateV7: true }) },
  { id: "openai_v8", stdio: { FRIHET_OPENAI_MODE: "true", FRIHET_OPENAI_CANDIDATE_V8: "1" }, composition: () => localMcpSurfaceComposition(true, false, false, false, false, { openaiCandidateV8: true }) },
  { id: "openai_remote", composition: () => remoteMcpSurfaceComposition(true, false, false) },
  { id: "claude_full", stdio: { FRIHET_CLAUDE_MODE: "true" }, composition: () => localMcpSurfaceComposition(false, false, true) },
  { id: "claude_grouped_local", stdio: { FRIHET_CLAUDE_MODE: "true", FRIHET_TOOL_MODE: "grouped" }, composition: () => localMcpSurfaceComposition(false, true, true) },
  { id: "claude_grouped_remote", instructions: CLAUDE_CANDIDATE_INSTRUCTIONS, composition: () => remoteMcpSurfaceComposition(false, true, true) },
  { id: "google_full", stdio: { FRIHET_GOOGLE_MODE: "true" }, composition: () => localMcpSurfaceComposition(false, false, false, true) },
  { id: "google_grouped", stdio: { FRIHET_GOOGLE_MODE: "true", FRIHET_TOOL_MODE: "grouped" }, composition: () => localMcpSurfaceComposition(false, true, false, true) },
  { id: "muse_full", stdio: { FRIHET_MUSE_MODE: "true" }, composition: () => localMcpSurfaceComposition(false, false, false, false, true) },
  { id: "muse_grouped", stdio: { FRIHET_MUSE_MODE: "true", FRIHET_TOOL_MODE: "grouped" }, composition: () => localMcpSurfaceComposition(false, true, false, false, true) },
];

const ALIAS_NAMES = new Set(Object.keys(FISCAL_MODELO_ALIASES));

const pinOf = (resultJson) => ({
  bytes: Buffer.byteLength(resultJson, "utf8"),
  sha256: createHash("sha256").update(resultJson, "utf8").digest("hex"),
});

const PKG_VERSION = JSON.parse(readFileSync(new URL("../package.json", import.meta.url), "utf8")).version;
const HARNESS_VERSION = "0.0.0-pin";

function pinInitialize(json, expectedVersion) {
  const result = JSON.parse(json);
  assert.equal(result.serverInfo.version, expectedVersion, "unexpected serverInfo.version");
  result.serverInfo.version = "<version>";
  return pinOf(JSON.stringify(result));
}

/** initialize + lists, from raw `result` JSON strings returned by `request(method)`. */
async function pinHandshake(initializeJson, expectedVersion, request) {
  const { capabilities } = JSON.parse(initializeJson);
  const listed = async (capability, method) => {
    if (!capabilities[capability]) return "absent";
    const json = await request(method);
    assert.equal(JSON.parse(json).nextCursor, undefined, `${method} is paginated: pin every page`);
    return pinOf(json);
  };
  return {
    initialize: pinInitialize(initializeJson, expectedVersion),
    resourcesList: await listed("resources", "resources/list"),
    promptsList: await listed("prompts", "prompts/list"),
  };
}

/** Raw JSON-RPC over stdio against the built server. The env is NOT inherited. */
async function withStdioServer(env, run) {
  const child = spawn(process.execPath, [fileURLToPath(new URL("../dist/index.js", import.meta.url))], {
    env: { PATH: process.env.PATH, FRIHET_API_KEY: "synthetic-pins-no-api-calls", ...env },
    stdio: ["pipe", "pipe", "pipe"],
  });
  let stderr = "";
  child.stderr.on("data", (chunk) => { stderr += chunk; });
  const lines = createInterface({ input: child.stdout })[Symbol.asyncIterator]();
  const write = (message) => child.stdin.write(`${JSON.stringify({ jsonrpc: "2.0", ...message })}\n`);
  let nextId = 0;
  const request = async (method, params = {}) => {
    const id = ++nextId;
    write({ id, method, params });
    const timer = setTimeout(() => child.kill(), 30_000);
    try {
      const { value, done } = await lines.next();
      assert.ok(!done, `stdio server closed during ${method}: ${stderr.slice(-2000)}`);
      const message = JSON.parse(value);
      assert.equal(message.id, id, `unexpected message during ${method}`);
      assert.ok(message.result, `${method} returned an error`);
      return JSON.stringify(message.result);
    } finally {
      clearTimeout(timer);
    }
  };
  try {
    const initialize = await request("initialize", {
      protocolVersion: LATEST_PROTOCOL_VERSION,
      capabilities: {},
      clientInfo: { name: "profile-pins", version: "1.0.0" },
    });
    write({ method: "notifications/initialized" });
    return await run(initialize, request);
  } finally {
    child.kill();
  }
}

/** `beforeRegister(server)` exists so tests can prove the pins notice a change (e.g. the compaction leaking in). */
export async function pinSurface(surface, { beforeRegister } = {}) {
  const server = new McpServer(
    { name: "Frihet", version: HARNESS_VERSION },
    surface.instructions ? { instructions: surface.instructions } : undefined,
  );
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
  assert.equal(results.size, 1, "expected only the initialize result after connect");
  const [initializeJson] = results.values();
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
    const handshake = surface.stdio
      ? await withStdioServer(surface.stdio, async (initialize, request) => {
        // A beforeRegister mutation exists only in-process, so there is nothing to compare then.
        if (!beforeRegister) {
          assert.deepEqual(
            pinOf(await request("tools/list")),
            pinOf(list.json),
            `${surface.id}: the in-process composition is not what dist/index.js serves`,
          );
        }
        return pinHandshake(initialize, PKG_VERSION, request);
      })
      : await pinHandshake(initializeJson, HARNESS_VERSION, async (method) =>
        (await served(() => (method === "resources/list" ? client.listResources() : client.listPrompts()))).json);
    const pin = { toolCount: names.size, ...handshake, toolsList: pinOf(list.json) };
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
      const describeTools = {};
      const unknown = [];
      for (const name of names) {
        const described = await served(() => client.callTool({ name: "describe_tool", arguments: { name } }));
        if (described.response.isError) unknown.push(name);
        describeTools[name] = pinOf(described.json).sha256;
      }
      // Known gap, pinned as served: fiscal aliases are listed but describe_tool does not know them.
      assert.deepEqual(unknown.filter((name) => !ALIAS_NAMES.has(name)), [], `${surface.id}: describe_tool rejects listed tools`);
      // describe_tool only answers catalogue and meta-tool names, so the listed names it accepted, minus
      // the 3 meta-tools, are catalogue entries; an equal count means none of the catalogue is unlisted.
      assert.equal(groups.response.structuredContent.totalTools + 3 + unknown.length, names.size, `${surface.id}: catalogue and tools/list differ`);
      pin.meta = { list_tool_groups: pinOf(groups.json), queries, describeTools };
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
    note: "sha256 of the JSON-RPC result of initialize (version replaced), tools/list, resources/list and prompts/list per approved profile, plus, on grouped profiles, list_tool_groups, search_tools(limit 5) for 5 fixed queries and describe_tool for every listed name. claude_grouped_remote and openai_remote are computed with the root SDK as equivalences, not from the Worker. Never edit by hand and never re-snapshot to turn a red test green: regenerate only with `node scripts/measure-context-economy.mjs --write-profile-pins` when an approved-surface change is intended and approved.",
    profiles,
  };
}

/** Flat `profile.path -> sha256` view, for readable diffs. */
export function flattenPins(pins) {
  const flat = {};
  for (const [id, p] of Object.entries(pins.profiles)) {
    flat[`${id}.tools/list`] = p.toolsList.sha256;
    for (const [method, pin] of [["initialize", p.initialize], ["resources/list", p.resourcesList], ["prompts/list", p.promptsList]]) {
      flat[`${id}.${method}`] = pin === "absent" ? pin : pin?.sha256;
    }
    if (p.meta) {
      flat[`${id}.list_tool_groups`] = p.meta.list_tool_groups.sha256;
      for (const q of p.meta.queries) {
        flat[`${id}.${q.id}.search_tools`] = q.search_tools.sha256;
        if (q.describe_tool) flat[`${id}.${q.id}.describe_tool`] = q.describe_tool.sha256;
      }
      for (const [name, sha256] of Object.entries(p.meta.describeTools ?? {})) flat[`${id}.describe_tool(${name})`] = sha256;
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

const PIN_FLAGS = ["--write-profile-pins", "--check-profile-pins"];
const REPORT_FLAGS = ["--write", "--write-baseline", "--check"];

/** Reject what would be silently ignored: unknown arguments, and combinations where one mode swallows another. */
export function flagConflict(args) {
  const known = [...PIN_FLAGS, ...REPORT_FLAGS];
  const unknown = args.filter((a) => !known.includes(a));
  if (unknown.length > 0) return `unknown argument: ${unknown.join(" ")} (known: ${known.join(" ")})`;
  const given = (flags) => flags.filter((f) => args.includes(f));
  const pinFlags = given(PIN_FLAGS);
  const reportFlags = given(REPORT_FLAGS);
  const conflict = pinFlags.length > 1 || (pinFlags.length > 0 && reportFlags.length > 0)
    || (reportFlags.includes("--check") && reportFlags.length > 1);
  return conflict ? `conflicting flags: ${[...pinFlags, ...reportFlags].join(" ")} (run one mode at a time)` : undefined;
}

function readCommitted() {
  try {
    return JSON.parse(readFileSync(REPORT_PATH, "utf8"));
  } catch {
    return undefined;
  }
}

// realpath: through a symlink (macOS /tmp) a literal comparison is false, and every mode would do nothing and exit 0.
const isMain = process.argv[1] && existsSync(process.argv[1])
  && import.meta.url === pathToFileURL(realpathSync(process.argv[1])).href;
if (isMain) {
  const conflict = flagConflict(process.argv.slice(2));
  if (conflict) {
    console.error(conflict);
    process.exit(2);
  }
}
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
