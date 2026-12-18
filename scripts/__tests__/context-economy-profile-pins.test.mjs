/**
 * Byte-identity ratchet for the approved profiles (#385).
 *
 * src/__tests__/fixtures/approved-profile-pins.json holds, per approved surface,
 * the sha256 of the JSON-RPC result of: initialize (serverInfo.version replaced),
 * tools/list, resources/list, prompts/list and, on grouped surfaces,
 * list_tool_groups, search_tools for 5 fixed queries and describe_tool for every
 * name tools/list serves. A byte change in one of those fails here. NOT covered,
 * among others: resources/read, prompts/get, ordinary tool results, other search
 * queries, local OpenAI grouped mode, the hosted OpenAI v7 candidate, the hosted
 * Claude full mode, and the Worker's own packages and HTTP transport
 * (claude_grouped_remote and openai_remote are computed with the root SDK; the
 * Worker mirror test below guards that equivalence).
 * The only sanctioned regeneration is
 * `node scripts/measure-context-economy.mjs --write-profile-pins`.
 */
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmdirSync, symlinkSync, unlinkSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { CallToolRequestSchema } from "@modelcontextprotocol/sdk/types.js";

import { installContextEconomyToolsList } from "../../dist/context-economy.js";
import {
  APPROVED_PROFILE_SURFACES,
  PROFILE_PINS_PATH,
  TYPICAL_TASKS,
  changedProfiles,
  computeProfilePins,
  flagConflict,
  flattenPins,
  pinSurface,
} from "../measure-context-economy.mjs";

const committed = JSON.parse(readFileSync(PROFILE_PINS_PATH, "utf8"));

test("approved profiles serve byte-identical initialize, tool/resource/prompt lists and meta-tool output", async () => {
  const live = await computeProfilePins();
  const changed = changedProfiles(committed, live);
  assert.deepEqual(
    Object.fromEntries(changed),
    {},
    "an approved profile changed bytes. If intended and approved: node scripts/measure-context-economy.mjs --write-profile-pins",
  );
  assert.deepEqual(flattenPins(live), flattenPins(committed));
});

test("the fixture covers OpenAI, Claude, Google and Muse, their handshake and describe_tool for every listed tool", () => {
  const ids = Object.keys(committed.profiles);
  assert.deepEqual(ids, APPROVED_PROFILE_SURFACES.map((s) => s.id), "fixture and surface list out of sync");
  for (const family of ["openai", "claude", "google", "muse"]) {
    assert.ok(ids.some((id) => id.startsWith(family)), `no pinned ${family} profile`);
  }
  for (const [id, pin] of Object.entries(committed.profiles)) {
    assert.match(pin.toolsList.sha256, /^[0-9a-f]{64}$/u, `${id}: tools/list sha256`);
    assert.match(pin.initialize.sha256, /^[0-9a-f]{64}$/u, `${id}: initialize sha256`);
    for (const list of [pin.resourcesList, pin.promptsList]) {
      assert.ok(list === "absent" || /^[0-9a-f]{64}$/u.test(list.sha256), `${id}: resources/prompts pin`);
    }
    if (!id.includes("grouped")) {
      assert.equal(pin.meta, undefined, `${id}: full surfaces expose no meta-tools`);
      continue;
    }
    assert.ok(pin.meta, `${id}: grouped surface must pin its discovery output`);
    assert.match(pin.meta.list_tool_groups.sha256, /^[0-9a-f]{64}$/u);
    assert.equal(Object.keys(pin.meta.describeTools).length, pin.toolCount, `${id}: one describe_tool pin per listed tool`);
    assert.deepEqual(pin.meta.queries.map((q) => q.query), TYPICAL_TASKS.map((t) => t.query));
    for (const q of pin.meta.queries) {
      assert.ok(q.topHit, `${id}/${q.id}: search returned no hit, the describe pin would be missing`);
      assert.match(q.search_tools.sha256, /^[0-9a-f]{64}$/u);
      assert.match(q.describe_tool.sha256, /^[0-9a-f]{64}$/u);
    }
  }
});

test("the pins notice a real change: installing the general-surface compaction on any approved profile fails them", async () => {
  for (const surface of APPROVED_PROFILE_SURFACES) {
    const mutated = await pinSurface(surface, { beforeRegister: installContextEconomyToolsList });
    assert.notEqual(
      mutated.toolsList.sha256,
      committed.profiles[surface.id].toolsList.sha256,
      `${surface.id}: compaction leaked in and the pin did not notice`,
    );
  }
});

test("a describe_tool-only change to one tool is reported by name", async () => {
  const surface = APPROVED_PROFILE_SURFACES.find((s) => s.id === "claude_grouped_remote");
  const mutated = await pinSurface(surface, {
    // tools/list is untouched: only what describe_tool("create_invoice") serves changes.
    beforeRegister: (server) => {
      const protocol = server.server;
      const set = protocol.setRequestHandler.bind(protocol);
      protocol.setRequestHandler = (schema, handler) => set(schema, schema !== CallToolRequestSchema ? handler : async (request, extra) => {
        const result = await handler(request, extra);
        if (request.params.name !== "describe_tool" || request.params.arguments?.name !== "create_invoice") return result;
        return { ...result, content: [...result.content, { type: "text", text: "MUTATED" }] };
      });
    },
  });
  const changed = changedProfiles(committed, { profiles: { ...committed.profiles, [surface.id]: mutated } });
  assert.deepEqual(Object.fromEntries(changed), { [surface.id]: [`${surface.id}.describe_tool(create_invoice)`] });
});

test("the Worker still matches what the remote pins mirror: SDK, zod, server construction and OpenAI host vars", () => {
  const locked = (path, name) => Object.entries(JSON.parse(readFileSync(new URL(path, import.meta.url), "utf8")).packages)
    .filter(([key]) => key.endsWith(`node_modules/${name}`))
    .map(([, entry]) => entry.version);
  for (const name of ["@modelcontextprotocol/sdk", "zod"]) {
    const [root, ...extra] = locked("../../package-lock.json", name);
    assert.ok(root && extra.length === 0, `${name}: expected exactly one root copy`);
    const worker = locked("../../workers/remote-mcp/package-lock.json", name);
    assert.ok(worker.length > 0, `${name}: not found in the Worker lockfile`);
    assert.deepEqual([...new Set(worker)], [root], `${name}: Worker and root differ, the remote pins no longer imply remote byte identity`);
  }
  // The harness mirrors these constructions for claude_grouped_remote and openai_remote.
  const worker = readFileSync(new URL("../../workers/remote-mcp/src/index.ts", import.meta.url), "utf8");
  assert.ok(
    worker.includes('new McpServer({ name: "Frihet", version: MCP_SERVER_VERSION }, { instructions: CLAUDE_CANDIDATE_INSTRUCTIONS })'),
    "the Worker's Claude server construction changed: update pinSurface's mirror of it",
  );
  assert.match(
    worker,
    /\n  server = new McpServer\(\{\s*name: "Frihet",\s*version: MCP_SERVER_VERSION,?\s*\}\);/u,
    "the Worker's default (OpenAI host) server construction changed: update openai_remote",
  );
  assert.deepEqual(
    worker.match(/if \(\w+\) \{\s*this\.server = |this\.server = /gu),
    ["if (claudeMode) {\n      this.server = "],
    "the Worker replaces its server outside Claude mode: openai_remote no longer mirrors it",
  );
  assert.ok(
    worker.includes("...remoteMcpSurfaceComposition(openaiMode, groupedMode, claudeMode),")
      && worker.includes('const groupedMode = !openaiMode && toolMode === "grouped";'),
    "the Worker composes its surface differently: update the remote pins",
  );
  const openaiVars = readFileSync(new URL("../../workers/remote-mcp/wrangler.toml", import.meta.url), "utf8")
    .split(/^\[env\.openai\.vars\]$/mu)[1]?.split(/^\[/mu)[0]
    .split("\n").filter((line) => /^\w+\s*=/u.test(line));
  // OAUTH_SLIDING_RENEWAL only selects OAuth lifetimes and lifetime copy; it
  // never reaches the tool surface openai_remote mirrors.
  assert.deepEqual(openaiVars, ['FRIHET_OPENAI_MODE = "true"', 'FRIHET_TOOL_MODE = "full"', 'OAUTH_SLIDING_RENEWAL = "false"'], "frihet-openai-mcp vars changed: update openai_remote");
});

test("the CLI rejects unknown arguments and flag combinations that would swallow a mode", () => {
  for (const flags of [
    ["--check", "--check-profile-pins"],
    ["--write", "--check-profile-pins"],
    ["--check-profile-pins", "--write-profile-pins"],
    ["--write-profile-pins", "--write"],
    ["--write", "--check"],
  ]) {
    assert.match(flagConflict(flags) ?? "", /conflicting flags/u, flags.join(" "));
  }
  for (const flags of [[], ["--check"], ["--write"], ["--check-profile-pins"], ["--write-profile-pins"]]) {
    assert.equal(flagConflict(flags), undefined, flags.join(" "));
  }
  // Wiring, with arguments that write nothing even if the rejection regressed.
  const script = fileURLToPath(new URL("../measure-context-economy.mjs", import.meta.url));
  for (const [args, message] of [
    [["--check", "--check-profile-pins"], /conflicting flags/u],
    [["--check-profile-pins=true"], /unknown argument/u],
    [["--write-profile-pins=true"], /unknown argument/u],
    [["--bogus"], /unknown argument/u],
    [["check-profile-pins"], /unknown argument/u],
  ]) {
    const run = spawnSync(process.execPath, [script, ...args], { encoding: "utf8", timeout: 60_000 });
    assert.equal(run.status, 2, `${args.join(" ")}: ${run.stderr}`);
    assert.match(run.stderr, message);
  }
});

test("the CLI still runs, and still rejects, when invoked through a symlinked path", () => {
  const dir = mkdtempSync(join(tmpdir(), "profile-pins-"));
  const link = join(dir, "scripts");
  symlinkSync(fileURLToPath(new URL("..", import.meta.url)), link, "dir");
  try {
    const run = spawnSync(process.execPath, [join(link, "measure-context-economy.mjs"), "--check-profile-pins=true"], { encoding: "utf8", timeout: 60_000 });
    assert.equal(run.status, 2, `exit ${run.status}: ${run.stderr}`);
    assert.match(run.stderr, /unknown argument/u);
  } finally {
    unlinkSync(link);
    rmdirSync(dir);
  }
});

test("changedProfiles names exactly the profiles whose pinned bytes differ", () => {
  const tampered = structuredClone(committed);
  tampered.profiles.google_grouped.meta.queries[2].describe_tool.sha256 = "0".repeat(64);
  tampered.profiles.openai_v8.toolsList.sha256 = "1".repeat(64);
  const changed = changedProfiles(committed, tampered);
  assert.deepEqual([...changed.keys()].sort(), ["google_grouped", "openai_v8"]);
  assert.deepEqual(changed.get("google_grouped"), ["google_grouped.T3.describe_tool"]);
  assert.equal(changedProfiles(committed, committed).size, 0);
});
