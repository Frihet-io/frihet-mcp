/**
 * Context economy for the open (non-reviewed) tools/list surfaces.
 *
 * Every byte of tools/list is paid by the agent on every session, before any
 * work starts. The SDK serialises Zod schemas with a few constructs that carry
 * no constraint at all, so this projection drops exactly those and nothing
 * else:
 *
 *   1. `$schema: "http://json-schema.org/draft-07/schema#"` on each input and
 *      output schema root. MCP 2025-11-25 defines a default dialect, and the
 *      catalogue only uses keywords that read the same in draft-07 and 2020-12
 *      (a ratchet test fails if a draft-dependent keyword such as `$ref`,
 *      `definitions` or array-form `items` ever appears).
 *   2. `minimum: -Number.MAX_SAFE_INTEGER` / `maximum: Number.MAX_SAFE_INTEGER`,
 *      which Zod emits for every `.int()`. JSON numbers past 2^53 cannot be
 *      represented by the clients anyway, the server still validates the exact
 *      Zod schema on every call, and the 16-digit literal collides with
 *      payment-card DLP detectors (multimodel-blind-eval-2027.json,
 *      dlpInteroperabilityFinding).
 *   3. `additionalProperties: {}` — the empty schema, identical to omission.
 *   4. `execution: { taskSupport: "forbidden" }` — the protocol default when
 *      `execution` is absent.
 *   5. `propertyNames: { type: "string" }` — JSON object keys are always
 *      strings, so the constraint can never fail (Zod emits it for every
 *      `z.record(z.string(), …)`). Any other propertyNames schema is kept.
 *   6. `type: "string"` next to an `enum` whose members are ALL strings: the
 *      enum already restricts the instance to those strings. An enum with any
 *      non-string member keeps its `type`.
 *   (5 and 6 are validator-identical; the differential Ajv test in
 *   context-economy.test.ts runs every real tool schema before vs after.)
 *
 * Tool names, descriptions, required/optional fields, enums, annotations and
 * `_meta` are untouched, and so are the handlers (call-time validation still
 * runs on the registered Zod schemas). The reviewed OpenAI and Claude profiles
 * are frozen descriptor contracts, so server-composition installs this only on
 * the general surfaces (full stdio and the grouped mcp.frihet.io Worker).
 */

import {
  getLiteralValue,
  getObjectShape,
  type AnyObjectSchema,
} from "@modelcontextprotocol/sdk/server/zod-compat.js";

const DRAFT_07 = "http://json-schema.org/draft-07/schema#";

/**
 * Keywords whose meaning differs between draft-07 and 2020-12 (or exists in only
 * one of them). Dropping `$schema` is neutral only while none of these reaches
 * the wire; the ratchet test greps the general surfaces for this pattern.
 */
export const DRAFT_DEPENDENT_KEYWORDS = [
  "$ref", "$defs", "definitions", "dependencies", "additionalItems", "prefixItems",
  "$recursiveRef", "$dynamicRef", "$recursiveAnchor",
  "unevaluatedProperties", "unevaluatedItems", "dependentSchemas", "dependentRequired",
  "minContains", "maxContains", "$anchor", "$dynamicAnchor", "contentSchema",
] as const;
export const DRAFT_DEPENDENT_KEYWORD_PATTERN = new RegExp(
  `"(?:${DRAFT_DEPENDENT_KEYWORDS.map((k) => k.replace(/[$]/gu, "\\$&")).join("|")})":`,
  "u",
);

/** Keywords whose value is a map of NAME -> schema: names are data, only the values are schemas. */
const SCHEMA_MAP_KEYWORDS = new Set([
  "properties", "patternProperties", "$defs", "definitions", "dependentSchemas", "dependencies",
]);

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

function isEmptySchema(value: unknown): boolean {
  return isRecord(value) && Object.keys(value).length === 0;
}

/**
 * Remove constraint-free constructs from a JSON Schema, recursively. Schema
 * maps (properties, patternProperties, $defs, definitions, dependentSchemas,
 * dependencies) are walked as maps: a name literally equal to a keyword
 * (`minimum`, `additionalProperties`) is kept.
 */
export function compactJsonSchema(schema: unknown, root = true): unknown {
  if (Array.isArray(schema)) return schema.map((item) => compactJsonSchema(item, false));
  if (!isRecord(schema)) return schema;
  const out: Record<string, unknown> = {};
  const stringEnum = Array.isArray(schema.enum)
    && schema.enum.length > 0
    && schema.enum.every((member) => typeof member === "string");
  for (const [key, value] of Object.entries(schema)) {
    if (key === "type" && value === "string" && stringEnum) continue;
    if (key === "propertyNames" && isRecord(value) && Object.keys(value).length === 1 && value.type === "string") continue;
    if (root && key === "$schema" && value === DRAFT_07) continue;
    if (key === "minimum" && value === -Number.MAX_SAFE_INTEGER) continue;
    if (key === "maximum" && value === Number.MAX_SAFE_INTEGER) continue;
    if (key === "additionalProperties" && isEmptySchema(value)) continue;
    if (SCHEMA_MAP_KEYWORDS.has(key) && isRecord(value)) {
      out[key] = Object.fromEntries(
        Object.entries(value).map(([name, child]) => [name, compactJsonSchema(child, false)]),
      );
      continue;
    }
    // `enum`, `const`, `default`, `examples` hold data, not schemas.
    if (key === "enum" || key === "const" || key === "default" || key === "examples") {
      out[key] = value;
      continue;
    }
    out[key] = compactJsonSchema(value, false);
  }
  return out;
}

/** Project one listed tool descriptor. Unknown shapes pass through untouched. */
export function compactToolDescriptor(tool: unknown): unknown {
  if (!isRecord(tool)) return tool;
  const out: Record<string, unknown> = { ...tool };
  if (isRecord(tool.inputSchema)) out.inputSchema = compactJsonSchema(tool.inputSchema);
  if (isRecord(tool.outputSchema)) out.outputSchema = compactJsonSchema(tool.outputSchema);
  if (
    isRecord(tool.execution)
    && Object.keys(tool.execution).length === 1
    && tool.execution.taskSupport === "forbidden"
  ) {
    delete out.execution;
  }
  return out;
}

function requestSchemaMethod(requestSchema: unknown): unknown {
  const shape = getObjectShape(requestSchema as AnyObjectSchema);
  return shape?.method ? getLiteralValue(shape.method) : undefined;
}

const PATCHED = new WeakSet<object>();

/**
 * Wrap the SDK tools/list handler with {@link compactToolDescriptor}. Must run
 * before the first registerTool (the SDK installs its handler lazily there):
 * afterwards the SDK handler is already bound, the wrapper would never see it
 * and the projection would silently not apply, so that case throws.
 * Matches the method structurally so the Worker's separate SDK copy works too.
 */
// eslint-disable-next-line @typescript-eslint/no-explicit-any
export function installContextEconomyToolsList(server: any): void {
  const protocol = server?.server;
  if (
    protocol === null
    || typeof protocol !== "object"
    || typeof protocol.setRequestHandler !== "function"
    || PATCHED.has(protocol)
  ) {
    return;
  }
  if (
    server._toolHandlersInitialized === true
    || Object.keys(server._registeredTools ?? {}).length > 0
    || protocol._requestHandlers?.has?.("tools/list") === true
  ) {
    throw new Error(
      "installContextEconomyToolsList must run before the first registerTool: the SDK tools/list handler is already installed and cannot be wrapped",
    );
  }
  PATCHED.add(protocol);
  const originalSetRequestHandler = protocol.setRequestHandler.bind(protocol);
  // eslint-disable-next-line @typescript-eslint/no-explicit-any
  protocol.setRequestHandler = (requestSchema: any, handler: any) => {
    if (requestSchemaMethod(requestSchema) !== "tools/list") {
      return originalSetRequestHandler(requestSchema, handler);
    }
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    return originalSetRequestHandler(requestSchema, async (request: any, extra: any) => {
      const result = await handler(request, extra);
      if (!isRecord(result) || !Array.isArray(result.tools)) return result;
      return { ...result, tools: result.tools.map(compactToolDescriptor) };
    });
  };
}
