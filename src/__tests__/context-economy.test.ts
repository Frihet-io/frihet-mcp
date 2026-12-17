/**
 * Context-economy ratchet (docs/conformance/context-economy-2027.json).
 *
 * 1. The tools/list projection on the general surfaces only removes
 *    constraint-free constructs: every difference against the raw SDK output,
 *    for every real tool, must be one of the four documented removals.
 * 2. Byte budgets: the agent-visible tools/list and the progressive-discovery
 *    path may not grow past these numbers without a deliberate budget bump.
 *    Regenerate the report with `node scripts/measure-context-economy.mjs --write`.
 * 3. Reviewed profiles (OpenAI, Claude) keep their frozen descriptors: the
 *    projection is not installed there.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { IFrihetClient } from "../client-interface.js";
import {
  DRAFT_DEPENDENT_KEYWORDS,
  DRAFT_DEPENDENT_KEYWORD_PATTERN,
  compactJsonSchema,
  compactToolDescriptor,
  installContextEconomyToolsList,
} from "../context-economy.js";
import {
  localMcpSurfaceComposition,
  registerMcpSurface,
  remoteMcpSurfaceComposition,
  type McpSurfaceComposition,
} from "../server-composition.js";
import { registerAllTools } from "../tools/register-all.js";

/** Budgets: measured on this change + small headroom. Lower them when you win bytes. */
const BUDGET = {
  fullLocalToolsListBytes: 370_000, // f7538bb: 398,956 -> 366,596
  remoteGroupedToolsListBytes: 325_000, // f7538bb: 354,805 -> 321,908
  remoteGroupedMeanTaskBytes: 8_400, // search_tools(limit 5)+describe_tool, f7538bb: 9,640 -> 7,975
  remoteGroupedMeanDefaultSearchBytes: 27_000, // search_tools(query) default limit, f7538bb: 32,357 -> 25,966
  claudeGroupedMeanTaskBytes: 8_400, // f7538bb: 9,660 -> 7,987 (results only; descriptors frozen)
} as const;

const TASKS = [
  "facturas pendientes de cobro",
  "crea un cliente nuevo",
  "borrador del modelo 303 IVA",
  "list my recent expenses",
  "concilia el banco con facturas",
];

const noApi = new Proxy({}, {
  get: (_target, prop) => {
    if (typeof prop !== "string" || ["then", "isDemoClient", "constructor"].includes(prop)) return undefined;
    return () => { throw new Error(`context-economy test must not call the ERP API (${String(prop)})`); };
  },
}) as IFrihetClient;

const bytes = (value: unknown) => Buffer.byteLength(JSON.stringify(value), "utf8");

async function connect(server: McpServer) {
  const client = new Client({ name: "context-economy-test", version: "1.0.0" }, { capabilities: {} });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(b), client.connect(a)]);
  return { client, close: () => Promise.allSettled([client.close(), server.close()]) };
}

async function surface(composition: McpSurfaceComposition) {
  const server = new McpServer({ name: "Frihet", version: "0.0.0-test" });
  registerMcpSurface(server, noApi, composition);
  return connect(server);
}

const ALLOWED_REMOVALS = new Set(["$schema", "minimum", "maximum", "additionalProperties"]);

/**
 * Walk raw and compact in lockstep. Every key present in raw but absent in
 * compact must be an allowed constraint-free removal; nothing else may differ.
 */
function assertOnlyNeutralRemovals(raw: unknown, compact: unknown, path: string, inProperties = false): void {
  if (Array.isArray(raw)) {
    assert.ok(Array.isArray(compact), `${path}: array became ${typeof compact}`);
    assert.equal(compact.length, raw.length, `${path}: array length changed`);
    raw.forEach((item, i) => assertOnlyNeutralRemovals(item, compact[i], `${path}[${i}]`));
    return;
  }
  if (typeof raw !== "object" || raw === null) {
    assert.deepEqual(compact, raw, `${path}: value changed`);
    return;
  }
  assert.equal(typeof compact, "object", `${path}: object became ${typeof compact}`);
  const c = compact as Record<string, unknown>;
  for (const [key, value] of Object.entries(raw)) {
    if (key in c) {
      const isData = !inProperties && ["enum", "const", "default", "examples"].includes(key);
      if (isData) assert.deepEqual(c[key], value, `${path}.${key}: data changed`);
      else assertOnlyNeutralRemovals(value, c[key], `${path}.${key}`, !inProperties && key === "properties");
      continue;
    }
    assert.ok(!inProperties && ALLOWED_REMOVALS.has(key), `${path}.${key}: removed a non-neutral key`);
    if (key === "$schema") assert.equal(value, "http://json-schema.org/draft-07/schema#", `${path}.$schema`);
    if (key === "minimum") assert.equal(value, -Number.MAX_SAFE_INTEGER, `${path}.minimum`);
    if (key === "maximum") assert.equal(value, Number.MAX_SAFE_INTEGER, `${path}.maximum`);
    if (key === "additionalProperties") assert.deepEqual(value, {}, `${path}.additionalProperties`);
  }
  for (const key of Object.keys(c)) assert.ok(key in raw, `${path}.${key}: key added`);
}

test("compactJsonSchema drops only constraint-free constructs", () => {
  const schema = {
    $schema: "http://json-schema.org/draft-07/schema#",
    type: "object",
    properties: {
      offset: { type: "integer", minimum: 0, maximum: Number.MAX_SAFE_INTEGER },
      delta: { type: "integer", minimum: -Number.MAX_SAFE_INTEGER, maximum: 10 },
      // A property literally named like a keyword is data, not a keyword.
      minimum: { type: "integer", minimum: -Number.MAX_SAFE_INTEGER },
      additionalProperties: { type: "object", additionalProperties: {} },
      mode: { enum: [{ additionalProperties: {} }], default: { maximum: Number.MAX_SAFE_INTEGER } },
      nested: { type: "object", additionalProperties: false, properties: { $schema: { type: "string" } } },
    },
    additionalProperties: {},
    required: ["offset"],
  };
  assert.deepEqual(compactJsonSchema(schema), {
    type: "object",
    properties: {
      offset: { type: "integer", minimum: 0 },
      delta: { type: "integer", maximum: 10 },
      minimum: { type: "integer" },
      additionalProperties: { type: "object" },
      mode: { enum: [{ additionalProperties: {} }], default: { maximum: Number.MAX_SAFE_INTEGER } },
      nested: { type: "object", additionalProperties: false, properties: { $schema: { type: "string" } } },
    },
    required: ["offset"],
  });
  // A different dialect is a real statement and stays.
  assert.deepEqual(
    compactJsonSchema({ $schema: "https://json-schema.org/draft/2020-12/schema", type: "object" }),
    { $schema: "https://json-schema.org/draft/2020-12/schema", type: "object" },
  );
  // Only the protocol-default execution block is dropped.
  assert.equal("execution" in (compactToolDescriptor({ name: "t", execution: { taskSupport: "forbidden" } }) as object), false);
  assert.deepEqual(
    (compactToolDescriptor({ name: "t", execution: { taskSupport: "optional" } }) as { execution: unknown }).execution,
    { taskSupport: "optional" },
  );
  // ...and only when taskSupport is its sole key.
  assert.deepEqual(
    (compactToolDescriptor({ name: "t", execution: { taskSupport: "forbidden", ttl: 1 } }) as { execution: unknown }).execution,
    { taskSupport: "forbidden", ttl: 1 },
  );
  // Property maps are walked as maps: a property NAMED additionalProperties whose schema is the
  // empty schema {} is a real field, not the keyword, so it is kept (in properties and patternProperties).
  assert.deepEqual(
    compactJsonSchema({
      type: "object",
      additionalProperties: false,
      properties: { additionalProperties: {} },
      patternProperties: { additionalProperties: {} },
    }),
    {
      type: "object",
      additionalProperties: false,
      properties: { additionalProperties: {} },
      patternProperties: { additionalProperties: {} },
    },
  );
});

test("compactJsonSchema walks $defs, definitions, dependentSchemas and dependencies as name -> schema maps", () => {
  const body = { type: "object", additionalProperties: {}, properties: { n: { type: "integer", minimum: -Number.MAX_SAFE_INTEGER } } };
  const compactBody = { type: "object", properties: { n: { type: "integer" } } };
  for (const keyword of ["$defs", "definitions", "dependentSchemas", "dependencies"]) {
    const compacted = compactJsonSchema({
      type: "object",
      [keyword]: {
        // Entry NAMES equal to keywords are data and must survive; their VALUES are compacted.
        // An entry NAMED additionalProperties whose schema is {} is a real entry, not the keyword.
        additionalProperties: {},
        minimum: body,
        plain: body,
      },
    }) as Record<string, Record<string, unknown>>;
    assert.deepEqual(
      compacted[keyword],
      { additionalProperties: {}, minimum: compactBody, plain: compactBody },
      `${keyword} must be walked as a map`,
    );
  }
  // dependencies/dependentRequired also carry property-name arrays: untouched.
  assert.deepEqual(
    compactJsonSchema({ dependencies: { a: ["b"] }, dependentRequired: { minimum: ["maximum"] } }),
    { dependencies: { a: ["b"] }, dependentRequired: { minimum: ["maximum"] } },
  );
});

test("draft-keyword ratchet pattern covers every dialect-dependent keyword", () => {
  for (const keyword of [
    "unevaluatedProperties", "dependentSchemas", "dependentRequired", "minContains", "$anchor", "$dynamicAnchor", "contentSchema",
    "$ref", "$defs", "definitions", "dependencies", "additionalItems", "prefixItems", "$recursiveRef", "$dynamicRef",
  ]) {
    assert.ok((DRAFT_DEPENDENT_KEYWORDS as readonly string[]).includes(keyword), `${keyword} missing from the list`);
    assert.match(JSON.stringify({ [keyword]: {} }), DRAFT_DEPENDENT_KEYWORD_PATTERN, `${keyword} not detected on the wire`);
  }
  // `$` is escaped: "$ref" must not match an unrelated "xref" key, and ordinary keywords stay clean.
  assert.doesNotMatch(JSON.stringify({ xref: {}, type: "object", properties: { minimum: {} }, items: {} }), DRAFT_DEPENDENT_KEYWORD_PATTERN);
});

test("installContextEconomyToolsList throws instead of silently not applying after the first registerTool", async () => {
  const late = new McpServer({ name: "late", version: "0" });
  registerAllTools(late, noApi);
  assert.throws(() => installContextEconomyToolsList(late), /before the first registerTool/u);
  // Same when the SDK handler was bound by a single registration.
  const one = new McpServer({ name: "one", version: "0" });
  one.registerTool("t", { description: "d", inputSchema: {} }, async () => ({ content: [] }));
  assert.throws(() => installContextEconomyToolsList(one), /before the first registerTool/u);
  // On time: applies, and a repeat call stays a harmless no-op.
  const early = new McpServer({ name: "early", version: "0" });
  installContextEconomyToolsList(early);
  installContextEconomyToolsList(early);
  early.registerTool("t", { description: "d", inputSchema: { n: z.number().int() } }, async () => ({ content: [] }));
  const { client, close } = await connect(early);
  try {
    assert.doesNotMatch(JSON.stringify((await client.listTools()).tools), /9007199254740991|draft-07/u);
  } finally {
    await close();
  }
});

test("every real tool descriptor differs from the raw SDK output only by neutral removals", async () => {
  const rawServer = new McpServer({ name: "raw", version: "0" });
  registerAllTools(rawServer, noApi);
  const compactServer = new McpServer({ name: "compact", version: "0" });
  installContextEconomyToolsList(compactServer);
  registerAllTools(compactServer, noApi);
  const raw = await connect(rawServer);
  const compact = await connect(compactServer);
  try {
    const rawTools = (await raw.client.listTools()).tools;
    const compactTools = (await compact.client.listTools()).tools;
    assert.ok(rawTools.length > 150, `expected the full ERP catalogue, got ${rawTools.length}`);
    assert.deepEqual(compactTools.map((t) => t.name), rawTools.map((t) => t.name));
    rawTools.forEach((tool, i) => {
      const c = compactTools[i] as Record<string, unknown>;
      const { execution, inputSchema, outputSchema, ...rest } = tool;
      const { inputSchema: ci, outputSchema: co, ...cRest } = c;
      assert.deepEqual(cRest, rest, `${tool.name}: name/title/description/annotations/_meta must be identical`);
      if (execution && !("execution" in c)) assert.deepEqual(execution, { taskSupport: "forbidden" });
      assertOnlyNeutralRemovals(inputSchema, ci, `${tool.name}.inputSchema`);
      assertOnlyNeutralRemovals(outputSchema, co, `${tool.name}.outputSchema`);
      assert.ok(bytes(c) <= bytes(tool), `${tool.name}: compact descriptor grew`);
    });
  } finally {
    await raw.close();
    await compact.close();
  }
});

test("general surfaces: no DLP-colliding bounds, no dialect boilerplate, no draft-dependent keywords", async () => {
  for (const composition of [localMcpSurfaceComposition(false, false, false), remoteMcpSurfaceComposition(false, true, false)]) {
    const { client, close } = await surface(composition);
    try {
      const wire = JSON.stringify((await client.listTools()).tools);
      assert.doesNotMatch(wire, /9007199254740991/u, "±Number.MAX_SAFE_INTEGER collides with card-number DLP detectors");
      assert.doesNotMatch(wire, /json-schema\.org\/draft-07/u);
      assert.doesNotMatch(wire, /"additionalProperties":\{\}/u);
      assert.doesNotMatch(wire, /"execution":\{"taskSupport":"forbidden"\}/u);
      // Dropping $schema is only neutral while no keyword reads differently
      // between draft-07 and 2020-12. Fail loudly if one ever appears.
      assert.doesNotMatch(wire, DRAFT_DEPENDENT_KEYWORD_PATTERN);
      assert.doesNotMatch(wire, /"items":\[/u);
    } finally {
      await close();
    }
  }
});

test("reviewed profiles keep their frozen SDK descriptors (projection not installed)", async () => {
  for (const composition of [
    localMcpSurfaceComposition(false, false, true),
    remoteMcpSurfaceComposition(false, true, true),
    localMcpSurfaceComposition(true, false, false, false, false, { openaiCandidateV8: true }),
    localMcpSurfaceComposition(true, false, false, false, false, { openaiCandidateV7: true }),
  ]) {
    const { client, close } = await surface(composition);
    try {
      const wire = JSON.stringify((await client.listTools()).tools);
      assert.match(wire, /json-schema\.org\/draft-07/u, "frozen descriptors still carry the SDK $schema");
    } finally {
      await close();
    }
  }
});

async function discoveryBytes(composition: McpSurfaceComposition) {
  const { client, close } = await surface(composition);
  try {
    let task = 0;
    let defaultSearch = 0;
    for (const query of TASKS) {
      const search = await client.callTool({ name: "search_tools", arguments: { query, limit: 5 } });
      const top = (search.structuredContent as { tools: Array<{ name: string }> }).tools[0]!.name;
      const describe = await client.callTool({ name: "describe_tool", arguments: { name: top } });
      // Text mirrors structuredContent compactly (still parseable JSON).
      for (const result of [search, describe]) {
        const text = (result.content as Array<{ text: string }>)[0]!.text;
        assert.deepEqual(JSON.parse(text), result.structuredContent);
        assert.equal(text, JSON.stringify(result.structuredContent));
      }
      task += bytes(search) + bytes(describe);
      defaultSearch += bytes(await client.callTool({ name: "search_tools", arguments: { query } }));
    }
    return {
      list: bytes({ tools: (await client.listTools()).tools }),
      meanTask: Math.round(task / TASKS.length),
      meanDefaultSearch: Math.round(defaultSearch / TASKS.length),
    };
  } finally {
    await close();
  }
}

test("byte budgets: tools/list and the progressive-discovery path do not regress", async () => {
  const { client, close } = await surface(localMcpSurfaceComposition(false, false, false));
  try {
    const full = bytes({ tools: (await client.listTools()).tools });
    assert.ok(full <= BUDGET.fullLocalToolsListBytes, `full local tools/list ${full} B > budget ${BUDGET.fullLocalToolsListBytes} B`);
  } finally {
    await close();
  }
  const grouped = await discoveryBytes(remoteMcpSurfaceComposition(false, true, false));
  assert.ok(grouped.list <= BUDGET.remoteGroupedToolsListBytes, `grouped tools/list ${grouped.list} B > budget ${BUDGET.remoteGroupedToolsListBytes} B`);
  assert.ok(grouped.meanTask <= BUDGET.remoteGroupedMeanTaskBytes, `grouped mean task ${grouped.meanTask} B > budget ${BUDGET.remoteGroupedMeanTaskBytes} B`);
  assert.ok(grouped.meanDefaultSearch <= BUDGET.remoteGroupedMeanDefaultSearchBytes, `grouped default search ${grouped.meanDefaultSearch} B > budget ${BUDGET.remoteGroupedMeanDefaultSearchBytes} B`);
  const claude = await discoveryBytes(remoteMcpSurfaceComposition(false, true, true));
  assert.ok(claude.meanTask <= BUDGET.claudeGroupedMeanTaskBytes, `claude grouped mean task ${claude.meanTask} B > budget ${BUDGET.claudeGroupedMeanTaskBytes} B`);
});
