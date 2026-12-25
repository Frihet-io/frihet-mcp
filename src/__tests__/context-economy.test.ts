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
import { AjvJsonSchemaValidator } from "@modelcontextprotocol/sdk/validation/ajv";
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
  fullLocalToolsListBytes: 373_500, // f7538bb: 398,956 -> 366,596; 368,849 -> 370,361 when the TicketBAI texts state where a submission goes, when the QR may be printed and what a 422 can mean; 370,361 -> 373,157 when gestoria_aging_consolidated declares the published per-currency answer of POST /v1/gestoria/aging (#440), 373,164 once it is labelled runtime_checked, 372,589 when its output schema requires only the completeness fields, 372,783 with partial = failed only and the aligned EN/ES wording, 372,803 once the partial describe says the API cannot clear it
  remoteGroupedToolsListBytes: 325_000, // f7538bb: 354,805 -> 321,908
  remoteGroupedMeanTaskBytes: 8_400, // search_tools(limit 5)+describe_tool, f7538bb: 9,640 -> 7,975
  remoteGroupedMeanDefaultSearchBytes: 27_100, // search_tools(query) default limit, f7538bb: 32,357 -> 25,966; 26,999 -> 27,020 when not-implemented tools open their first sentence with the NOT IMPLEMENTED availability marker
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

const ALLOWED_REMOVALS = new Set(["$schema", "minimum", "maximum", "additionalProperties", "propertyNames"]);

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
    if (key === "propertyNames") assert.deepEqual(value, { type: "string" }, `${path}.propertyNames`);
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

test("draft-keyword ratchet pattern matches each listed keyword and tuple-form items", () => {
  for (const keyword of [
    "unevaluatedProperties", "dependentSchemas", "dependentRequired", "minContains", "$anchor", "$dynamicAnchor", "contentSchema",
    "$ref", "$defs", "definitions", "dependencies", "additionalItems", "prefixItems", "$recursiveRef", "$dynamicRef",
  ]) {
    assert.ok((DRAFT_DEPENDENT_KEYWORDS as readonly string[]).includes(keyword), `${keyword} missing from the list`);
    assert.match(JSON.stringify({ [keyword]: {} }), DRAFT_DEPENDENT_KEYWORD_PATTERN, `${keyword} not detected on the wire`);
  }
  // `$` is escaped: "$ref" must not match an unrelated "xref" key, and ordinary keywords stay clean.
  assert.doesNotMatch(JSON.stringify({ xref: {}, type: "object", properties: { minimum: {} }, items: {} }), DRAFT_DEPENDENT_KEYWORD_PATTERN);
  assert.match(JSON.stringify({ type: "array", items: [{ type: "string" }] }), DRAFT_DEPENDENT_KEYWORD_PATTERN);
  assert.match(JSON.stringify({ $id: "#anchor" }), DRAFT_DEPENDENT_KEYWORD_PATTERN);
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

type Schema = Record<string, unknown>;
const JUNK: unknown[] = [null, 0, 1, -1, 1.5, "", "x", "2026-01-31", true, false, [], [1], {}, { a: "b" }, { "": 1 }];
const isObj = (v: unknown): v is Schema => typeof v === "object" && v !== null && !Array.isArray(v);

/** A plausible instance of the schema (required fields only). */
function sample(schema: unknown): unknown {
  if (!isObj(schema)) return {};
  if (Array.isArray(schema.enum)) return schema.enum[0];
  if ("const" in schema) return schema.const;
  if (Array.isArray(schema.anyOf)) return sample(schema.anyOf[0]);
  const type = Array.isArray(schema.type) ? schema.type[0] : schema.type;
  if (type === "string") return "a";
  if (type === "integer" || type === "number") return typeof schema.minimum === "number" ? schema.minimum : 1;
  if (type === "boolean") return true;
  if (type === "null") return null;
  if (type === "array") return [];
  const out: Schema = {};
  const props = isObj(schema.properties) ? schema.properties : {};
  for (const name of Array.isArray(schema.required) ? (schema.required as string[]) : []) out[name] = sample(props[name]);
  return out;
}

/** Valid-looking and invalid instances around the schema: junk at every depth, enum members, missing/extra keys. */
function variants(schema: unknown, depth = 0): unknown[] {
  const out: unknown[] = [sample(schema), ...JUNK];
  if (!isObj(schema) || depth > 3) return out;
  if (Array.isArray(schema.enum)) out.push(...schema.enum, "zzz-not-a-member");
  const base = sample(schema);
  if (isObj(schema.properties) && isObj(base)) {
    for (const [name, child] of Object.entries(schema.properties).slice(0, 12)) {
      for (const v of variants(child, depth + 1).slice(0, 10)) out.push({ ...base, [name]: v });
    }
    for (const name of Object.keys(base)) out.push(Object.fromEntries(Object.entries(base).filter(([k]) => k !== name)));
    out.push({ ...base, __extra: 1 });
  }
  if (isObj(schema.additionalProperties)) {
    for (const v of variants(schema.additionalProperties, depth + 1).slice(0, 8)) out.push({ k: v }, { "": v });
  }
  if (isObj(schema.items)) for (const v of variants(schema.items, depth + 1).slice(0, 8)) out.push([v]);
  return out;
}

function distinct(values: unknown[], cap: number): unknown[] {
  const seen = new Map<string, unknown>();
  for (const v of values) if (seen.size < cap) seen.set(JSON.stringify(v), v);
  return [...seen.values()];
}

test("lossless reductions never fire where they would change validation", () => {
  const validator = new AjvJsonSchemaValidator();
  const verdicts = (schema: Schema, instances: unknown[]) => {
    const validate = validator.getValidator(schema as never);
    return instances.map((i) => validate(i).valid);
  };
  const probe = [null, 0, 1, "a", "b", "zzz", true, [], {}, { a: 1 }];
  const cases: Array<{ name: string; schema: Schema; kept: Schema }> = [
    // Deliberate: type stays beside an enum (Gemini-style/strict bridges require it).
    { name: "string enum keeps its type", schema: { type: "string", enum: ["a", "b"] }, kept: { type: "string", enum: ["a", "b"] } },
    { name: "enum with a non-string member keeps type", schema: { type: "string", enum: ["a", 1] }, kept: { type: "string", enum: ["a", 1] } },
    { name: "non-string type next to a string enum is untouched", schema: { type: "integer", enum: ["a"] }, kept: { type: "integer", enum: ["a"] } },
    { name: "type array is untouched", schema: { type: ["string", "null"], enum: ["a", null] }, kept: { type: ["string", "null"], enum: ["a", null] } },
    { name: "type without enum is untouched", schema: { type: "string", minLength: 1 }, kept: { type: "string", minLength: 1 } },
    { name: "vacuous propertyNames dropped", schema: { type: "object", additionalProperties: { type: "number" }, propertyNames: { type: "string" } }, kept: { type: "object", additionalProperties: { type: "number" } } },
    { name: "propertyNames with extra keywords stays", schema: { type: "object", propertyNames: { type: "string", maxLength: 3 } }, kept: { type: "object", propertyNames: { type: "string", maxLength: 3 } } },
    { name: "propertyNames with another type stays", schema: { type: "object", propertyNames: { type: "number" } }, kept: { type: "object", propertyNames: { type: "number" } } },
    { name: "propertyNames with a pattern stays", schema: { type: "object", propertyNames: { pattern: "^a" } }, kept: { type: "object", propertyNames: { pattern: "^a" } } },
    { name: "not: {} (rejects everything) stays", schema: { not: {} }, kept: { not: {} } },
    {
      name: "properties literally named type/enum/propertyNames stay",
      schema: { type: "object", properties: { type: { type: "string" }, enum: { type: "array" }, propertyNames: { type: "string", enum: ["x"] } } },
      kept: { type: "object", properties: { type: { type: "string" }, enum: { type: "array" }, propertyNames: { type: "string", enum: ["x"] } } },
    },
  ];
  for (const { name, schema, kept } of cases) {
    const compact = compactJsonSchema(schema) as Schema;
    assert.deepEqual(compact, kept, name);
    const instances = [...probe, { type: "x", enum: [1], propertyNames: "y" }, { abc: 1 }, { abcd: 1 }, { "1": 1 }];
    assert.deepEqual(verdicts(compact, instances), verdicts(schema, instances), `${name}: validator verdicts differ`);
  }
});

test("every registerAllTools tool: before vs after schemas give identical draft-07 Ajv verdicts on probe arguments", async () => {
  const rawServer = new McpServer({ name: "raw", version: "0" });
  registerAllTools(rawServer, noApi);
  const raw = await connect(rawServer);
  const validator = new AjvJsonSchemaValidator();
  let valid = 0;
  let invalid = 0;
  let recordSchemas = 0;
  try {
    const tools = (await raw.client.listTools()).tools;
    assert.ok(tools.length > 150);
    for (const tool of tools) {
      for (const [field, schema] of [["inputSchema", tool.inputSchema], ["outputSchema", tool.outputSchema]] as const) {
        if (!schema) continue;
        const compact = compactJsonSchema(schema) as Schema;
        const before = validator.getValidator(schema as never);
        const after = validator.getValidator(compact as never);
        for (const instance of distinct(variants(schema), 600)) {
          const b = before(instance).valid;
          assert.equal(after(instance).valid, b, `${tool.name}.${field}: verdict changed for ${JSON.stringify(instance).slice(0, 200)}`);
          if (b) valid += 1; else invalid += 1;
        }
        const text = JSON.stringify(schema);
        if (text.includes('"propertyNames":{"type":"string"}')) recordSchemas += 1;
      }
    }
  } finally {
    await raw.close();
  }
  // Not vacuous: both verdicts exercised, and the schemas that carry the removed construct were probed.
  assert.ok(valid > 1_000, `only ${valid} valid probes`);
  assert.ok(invalid > 5_000, `only ${invalid} invalid probes`);
  assert.ok(recordSchemas > 10, `record schemas probed: ${recordSchemas}`);
});

test("every registerAllTools descriptor differs from the raw SDK output only by neutral removals", async () => {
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
  for (const composition of [
    localMcpSurfaceComposition(false, false, false),
    remoteMcpSurfaceComposition(false, true, false),
    localMcpSurfaceComposition(false, false, false, false, false, { mcpAppsMode: true }),
  ]) {
    const { client, close } = await surface(composition);
    try {
      const wire = JSON.stringify((await client.listTools()).tools);
      assert.doesNotMatch(wire, /9007199254740991/u, "±Number.MAX_SAFE_INTEGER collides with card-number DLP detectors");
      assert.doesNotMatch(wire, /json-schema\.org\/draft-07/u);
      assert.doesNotMatch(wire, /"additionalProperties":\{\}/u);
      assert.doesNotMatch(wire, /"propertyNames":\{"type":"string"\}/u);
      // Consumer-safety: enums keep their `type` (function-declaration bridges need it).
      assert.match(wire, /"type":"string","enum":\[/u);
      assert.doesNotMatch(wire, /"execution":\{"taskSupport":"forbidden"\}/u);
      // Dropping $schema is only neutral while no keyword reads differently
      // between draft-07 and 2020-12. Fail if a listed one (or tuple items) appears.
      assert.doesNotMatch(wire, DRAFT_DEPENDENT_KEYWORD_PATTERN);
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
