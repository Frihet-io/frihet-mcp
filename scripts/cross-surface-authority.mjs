#!/usr/bin/env node
/**
 * Cross-surface contract authority (V2) for Frihet MCP consumers.
 *
 * ── Why this exists (replacing contract-fetch.mjs) ──────────────────────────
 * The previous script (`contract-fetch.mjs`) was a live HTTP check against
 * `api.frihet.io/v1/openapi.json` that graceful-skipped on network failure.
 * That is observation, not authority — a producer PR that breaks a consumer
 * contract cannot be caught by a gate that turns green when the network is
 * down. V2 is the smallest mechanism that actually catches producer→consumer
 * drift deterministically:
 *
 *   1. SOURCE. Reads `workers/remote-mcp/public/openapi.json` — the public
 *      projection committed to this repo. This is the artifact `scripts/sync-
 *      openapi.mjs` writes when it has verified the live canonical spec. This
 *      gate trusts it: an edit by hand of both files passes here.
 *
 *   2. OFFLINE. `--check` does NOT call `fetch()`. Network is irrelevant.
 *      Drift is detected by reading two committed files; nothing else.
 *
 *   3. CONSUMER-SPECIFIC REQUIRED CONTRACT. Each consumer repo carries its
 *      own `scripts/cross-surface-authority.required.json`. In this repo it
 *      pins every operationId the projection had at the last `--update`, not
 *      only the ones the MCP client calls, with: method and path, accepted
 *      credentials, response codes, the names the request accepts (parameters
 *      and top-level JSON body fields), what it demands, and the top-level
 *      body limits it can compare one by one: its type, the ALONE list below,
 *      `additionalProperties: false` and forbidden fields.
 *      A body that uses any other keyword (`not`, `patternProperties`…), that
 *      accepts more than one type, or that closes or limits one branch of a
 *      `oneOf`/`anyOf`, is also pinned as a whole: any change in it is red, a
 *      description included.
 *      NOT compared in the other bodies: annotations (the NEUTRAL list below,
 *      `readOnly` among them, and `x-` keys), the types, formats and nested
 *      content of each field and of the elements of a list. Never compared:
 *      parameter schemas, response bodies, `servers`, and whether a `oneOf`
 *      rejects two branches sent together. A `$dynamicRef` is not followed.
 *
 *   4. FAIL-CLOSED. No graceful skip in `--check`. A missing or unparseable
 *      file exits 2. A missing operation, a credential that stops working, a
 *      lost or newly demanded input, a new uninterpreted keyword, a lost
 *      response code, or a pinned part that cannot be read exits 1 and names
 *      the operation. When the gate cannot tell if a change is harmless, it
 *      is red: the reviewer reads the diff of `--update` and decides.
 *
 * It is intentionally narrower than `scripts/sync-openapi.mjs` (which verifies
 * the committed projection matches the live canonical) and narrower than
 * `scripts/published-artifact-drift.mjs` (which verifies the published tarball
 * matches this repo). Three different problems, three different gates.
 *
 * ── Usage ──────────────────────────────────────────────────────────────────
 *   node scripts/cross-surface-authority.mjs            # default = --check
 *   node scripts/cross-surface-authority.mjs --check    # PR gate, offline
 *   node scripts/cross-surface-authority.mjs --diff     # show what would fail
 *   node scripts/cross-surface-authority.mjs --update   # regenerate required.json
 *
 * `--update` is OFFLINE too — it reads only the committed projection and
 * re-emits `cross-surface-authority.required.json`. Run it in the PR that
 * changes the projection: its diff is what the reviewer reads.
 *
 * ── Exit codes ─────────────────────────────────────────────────────────────
 *   0  OK — required contract matches the projection (within the
 *          consumer-specific subset)
 *   1  DRIFT — operation removed or moved, credential no longer accepted,
 *              or now optional, request input lost or newly demanded, new
 *              body limit or uninterpreted keyword, a change in a body pinned
 *              as a whole, response code lost, operation unreadable.
 *              New operations are listed and exit 0;
 *              other additions exit 0 and only change the fingerprint.
 *              `--diff` prints the same findings and always exits 0.
 *   2  UNAVAILABLE — required files missing or unparseable, a path item
 *              whose `$ref` cannot be followed, an operationId used twice, or an operation that
 *              `--update` cannot pin (it writes nothing)
 */

import { readFileSync, writeFileSync, existsSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { dirname, join } from "node:path";
import { createHash } from "node:crypto";

const root = join(dirname(fileURLToPath(import.meta.url)), "..");
const PROJECTION = join(root, "workers/remote-mcp/public/openapi.json");
const REQUIRED = join(root, "scripts/cross-surface-authority.required.json");

const args = new Set(process.argv.slice(2));
const CHECK = args.has("--check") || !args.has("--update");
const UPDATE = args.has("--update");
const DIFF = args.has("--diff");

/* ──────────────────────────────────────────────────────────────────────────── */
/*  Helpers                                                                    */
/* ──────────────────────────────────────────────────────────────────────────── */

/** Stable serialization: object keys sorted; arrays in source order. */
function stable(value) {
  if (Array.isArray(value)) return value.map(stable);
  if (value && typeof value === "object") {
    return Object.fromEntries(
      Object.keys(value).sort().map((k) => [k, stable(value[k])]),
    );
  }
  return value;
}

function fingerprint(doc) {
  return createHash("sha256").update(JSON.stringify(stable(doc))).digest("hex");
}

/**
 * Walk `paths.<path>.<method>` and return one record per operationId present.
 * OpenAPI 3.0/3.1 both place operationId at the operation level.
 */
function indexByOperationId(doc) {
  const out = new Map();
  const unnamed = [];
  const stop = (message) => {
    console.error(`FAIL: ${message}`);
    process.exit(2);
  };
  for (const [path, written] of Object.entries(doc.paths ?? {})) {
    let pathItem = written;
    if (written?.$ref !== undefined) {
      if (Object.keys(written).some((k) => !["$ref", "summary", "description"].includes(k))) {
        stop(`path ${path} mixes a $ref with its own content: OpenAPI does not say which one wins.`);
      }
      try {
        pathItem = resolveRef(written.$ref, doc);
      } catch (err) {
        stop(`path ${path} cannot be read: ${err.message}`);
      }
      if (pathItem.$ref !== undefined) stop(`path ${path} points to another $ref: the gate follows only one.`);
    }
    if (!pathItem || typeof pathItem !== "object") continue;
    for (const [method, op] of Object.entries(pathItem)) {
      const m = method.toLowerCase();
      if (!["get", "post", "put", "delete", "patch"].includes(m)) continue;
      if (!op || typeof op !== "object") continue;
      if (typeof op.operationId !== "string") {
        unnamed.push(`${m.toUpperCase()} ${path}`);
        continue;
      }
      if (out.has(op.operationId)) {
        stop(`operationId "${op.operationId}" appears twice in the projection: the gate cannot tell which one is pinned.`);
      }
      out.set(op.operationId, { method: m, path, pathItem, operation: op });
    }
  }
  if (unnamed.length > 0) console.log(`            ${unnamed.length} operations have no operationId and are not checked: ${unnamed.join(", ")}`);
  return out;
}

/**
 * The effective security for an operation:
 *   - `[]` (an empty array on the op) = explicitly OPEN (no auth needed)
 *   - `[{ApiKeyAuth: []}]` on the op or on the root = protected by ApiKeyAuth
 *   - absent op-level security, absent root security = unprotected (rare)
 *
 * Returns one of: { kind: "open" }, { kind: "apiKey", name: string },
 * or { kind: "other", schemes: object } for OAuth2/OpenID/etc.
 */
function effectiveSecurity(op, root) {
  const sec = op.security;
  if (sec === undefined) {
    // inherit root
    const rootSec = root?.security;
    if (!rootSec || (Array.isArray(rootSec) && rootSec.length === 0)) {
      return { kind: "open" };
    }
    return classifySchemes(rootSec);
  }
  if (Array.isArray(sec) && sec.length === 0) {
    return { kind: "open" };
  }
  return classifySchemes(sec);
}

function classifySchemes(arr) {
  const out = [];
  for (const entry of arr) {
    if (!entry || typeof entry !== "object") continue;
    out.push(...Object.keys(entry));
  }
  if (out.length === 0) return { kind: "open" };
  // Only for contracts that carry the `security` tag and no `acceptedCredentials`.
  const hasApiKey = out.includes("ApiKeyAuth");
  const hasOther = out.some((s) => s !== "ApiKeyAuth");
  if (hasApiKey && !hasOther) return { kind: "apiKey", name: "ApiKeyAuth" };
  if (hasOther) return { kind: "other", schemes: [...new Set(out)].sort() };
  return { kind: "open" };
}

/*
 * The readers below throw on anything they cannot read: a `$ref` that does not
 * resolve, a list that is not a list. `detectDrift` turns that into a finding,
 * because the gate cannot vouch for what it did not read.
 */

/** Returns `value` when it is absent or has the expected kind; throws otherwise. */
function expect(value, kind, what) {
  const actual = Array.isArray(value) ? "array" : value === null ? "null" : typeof value;
  if (value !== undefined && actual !== kind) throw new Error(`${what} is ${actual}, not ${kind}`);
  return value;
}

function resolveRef(ref, root) {
  if (typeof ref !== "string" || !ref.startsWith("#/")) throw new Error(`$ref ${JSON.stringify(ref)} is not local`);
  const target = ref
    .slice(2)
    .split("/")
    .reduce((o, key) => o?.[key.replace(/~1/g, "/").replace(/~0/g, "~")], root);
  if (!target || typeof target !== "object") throw new Error(`$ref ${ref} does not resolve`);
  return target;
}

/** For parameters, bodies and security schemes, where a `$ref` replaces the node. */
function deref(node, root) {
  for (let hops = 0; node?.$ref !== undefined; hops++) {
    if (hops > 20) throw new Error(`$ref ${node.$ref} is circular`);
    node = resolveRef(node.$ref, root);
  }
  return node;
}

const within = (a, b) => a.every((x) => b.includes(x));

/** Drops repeated options and the ones that ask for more than another option. */
function minimalOptions(options) {
  const unique = [...new Map(options.map((o) => [JSON.stringify(o), o])).values()];
  if (unique.length > 500) throw new Error("too many oneOf/anyOf combinations");
  return unique.filter((o) => !unique.some((other) => other !== o && within(other, o)));
}

/** Keywords read by `objectShape`, and keywords that demand nothing or belong to what the header says is not compared. */
const READ = ["$ref", "required", "properties", "allOf", "oneOf", "anyOf"];
const NEUTRAL = [
  "title", "description", "default", "example", "examples", "deprecated", "readOnly", "writeOnly", "externalDocs", "xml",
  "$comment", "$schema", "$anchor", "$defs", "definitions", "format", "items",
];
const WHOLE = "body as a whole";
/** Limits that do not depend on what is written around them: a new one is red, and without one a body accepts more. */
const ALONE = ["minProperties", "maxProperties", "minItems", "maxItems", "uniqueItems", "dependentRequired"];

/** Keywords whose value is data: a `$ref` in there is text. And keywords whose keys are names that the document chooses. */
const DATA = ["default", "example", "examples", "const", "enum"];
const NAMED = ["properties", "patternProperties", "dependentSchemas", "dependencies", "$defs", "definitions"];

/** Fingerprint of a body as it is written, with every schema that its `$ref`s reach, through any number of them. */
function wholeBody(schema, root) {
  const targets = {};
  const visit = (value, names = false) => {
    if (!value || typeof value !== "object") return;
    if (typeof value.$ref === "string" && !Object.hasOwn(targets, value.$ref)) visit(targets[value.$ref] = resolveRef(value.$ref, root));
    for (const [key, child] of Object.entries(value)) if (names || !DATA.includes(key)) visit(child, !names && NAMED.includes(key));
  };
  visit(schema);
  return fingerprint({ schema, targets });
}

/**
 * Reads the top level of an object schema:
 *   - names: what it declares or demands, minus what a closed part rejects.
 *     `additionalProperties: false` sees only the `properties` written next to it,
 *     so it also rejects the fields that other parts declare;
 *   - sufficient: every minimal set of names that is enough. `required: [items]`
 *     plus `anyOf: [{required: [a]}, {required: [b]}]` gives [["a", "items"], ["b", "items"]];
 *   - constraints: the `ALONE` limits, closed parts, forbidden fields and a type other than object, with their place and value;
 *   - types: the JSON type of each part that has one (a list of types is in `opaque`);
 *   - opaque: the places it cannot compare one by one. With one, the body is pinned as a whole.
 * In OpenAPI 3.1 the keys next to a `$ref` count, so the target is one more
 * part, like the ones in `allOf`.
 */
function objectShape(schema, root, place = "body", refs = []) {
  if (schema === undefined || schema === true) return { names: [], closures: [], sufficient: [[]], constraints: [], opaque: [], types: [] };
  if (schema === false) throw new Error(`${place} accepts nothing`);
  expect(schema, "object", place);
  const properties = expect(schema.properties, "object", `${place}.properties`) ?? {};
  const required = [...new Set(expect(schema.required, "array", `${place}.required`) ?? [])].sort();
  const names = new Set([...Object.keys(properties), ...required]);
  const closures = schema.additionalProperties === false ? [Object.keys(properties)] : [];
  const constraints = [];
  const opaque = [];
  const types = new Set();
  for (const [name, value] of Object.entries(properties)) {
    if (value === false) constraints.push(`${place}.properties.${name}: false`);
    else if (value !== true) expect(value, "object", `${place}.properties.${name}`);
  }
  for (const [key, value] of Object.entries(schema)) {
    if (READ.includes(key) || (NEUTRAL.includes(key) && !(key === "items" && value === false)) || key.startsWith("x-")) continue;
    if (key === "type") {
      const [type, ...others] = [value].flat();
      types.add(type);
      if (others.length > 0) opaque.push(`${place}.type`);
      else if (type !== "object") constraints.push(`${place}.type: ${JSON.stringify(value)}`);
      continue;
    }
    if (key === "additionalProperties" && value === true) continue;
    // A closed part (`additionalProperties: false`) is compared by its names, in `closures`.
    if (ALONE.includes(key) || (key === "additionalProperties" && value === false)) constraints.push(`${place}.${key}: ${JSON.stringify(value)}`);
    else opaque.push(`${place}.${key}`);
  }

  const parts = [];
  if (schema.$ref !== undefined) {
    if (refs.includes(schema.$ref)) throw new Error(`$ref ${schema.$ref} is circular`);
    parts.push(objectShape(resolveRef(schema.$ref, root), root, place, [...refs, schema.$ref]));
  }
  for (const [i, part] of (expect(schema.allOf, "array", `${place}.allOf`) ?? []).entries()) {
    parts.push(objectShape(part, root, `${place}.allOf[${i}]`, refs));
  }
  for (const key of ["oneOf", "anyOf"]) {
    const branches = expect(schema[key], "array", `${place}.${key}`)?.map((b, i) => objectShape(b, root, `${place}.${key}[${i}]`, refs));
    if (!branches) continue;
    if (branches.length === 0) throw new Error(`${place}.${key} is empty`);
    const accepted = branches.flatMap((b) => b.names);
    // A limit on one branch depends on the other branches: without the wider one, the body accepts less.
    if (branches.some((b) => b.constraints.length > 0 || b.opaque.length > 0)) opaque.push(`${place}.${key}`);
    parts.push({
      names: accepted,
      closures: branches.every((b) => b.closures.length > 0) ? [accepted] : [],
      sufficient: branches.flatMap((b) => b.sufficient),
      constraints: branches.flatMap((b) => b.constraints),
      opaque: [],
      types: branches.every((b) => b.types.length > 0) ? branches.flatMap((b) => b.types) : [],
    });
  }
  let sufficient = [required];
  for (const part of parts) {
    for (const n of part.names) names.add(n);
    closures.push(...part.closures);
    constraints.push(...part.constraints);
    opaque.push(...part.opaque);
    part.types.forEach((t) => types.add(t));
    sufficient = minimalOptions(sufficient.flatMap((a) => part.sufficient.map((b) => [...new Set([...a, ...b])].sort())));
  }
  return { names: [...names].filter((n) => closures.every((c) => c.includes(n))), closures, sufficient, constraints, opaque, types: [...types] };
}

/** What a request accepts and what it demands. This is the `request` block of the contract. */
function requestShape({ operation, pathItem }, root) {
  const params = new Map();
  for (const node of [pathItem, operation]) {
    for (const raw of expect(node.parameters, "array", "parameters") ?? []) {
      const p = deref(raw, root);
      if (typeof p?.name !== "string" || typeof p.in !== "string") throw new Error("a parameter has no name or no location");
      expect(p.required, "boolean", `${p.in} ${p.name}: required`);
      params.set(`${p.in} ${p.name}`, p); // the operation overrides its path item
    }
  }
  const named = (where) => [...params.values()].filter((p) => p.in === where).map((p) => p.name).sort();
  const requestBody = expect(deref(operation.requestBody, root), "object", "requestBody");
  expect(requestBody?.required, "boolean", "requestBody.required");
  const json = expect(expect(requestBody?.content, "object", "requestBody.content")?.["application/json"], "object", "the JSON content");
  const body = json ? objectShape(json.schema, root) : null;
  if (body && body.types.length !== 1) body.opaque.push("no single type");
  if (body?.opaque.length > 0) body.constraints.push(`${WHOLE} (because of ${body.opaque.join(", ")}): ${wholeBody(json.schema, root)}`);
  return {
    requiredQueryParams: named("query"),
    requiredPathParams: named("path"),
    requiredHeaders: named("header"),
    requiredBodyFields: body ? [...body.names].sort() : [],
    mandatoryParams: [...params].filter(([, p]) => p.required).map(([key]) => key).sort(),
    bodyRequired: requestBody?.required === true,
    sufficientBodies: body ? body.sufficient : null,
    otherConstraints: body ? body.constraints.sort() : [],
  };
}

/**
 * The alternatives a caller may authenticate with. Each one is the list of
 * credentials it needs together, described by what the caller sends
 * ("apiKey header X-API-Key"), not by the name the document gives to it.
 * An open operation has one alternative that needs nothing.
 */
function acceptedCredentials(op, root) {
  const alternatives = [];
  for (const alternative of expect(op.security, "array", "security") ?? expect(root.security, "array", "the root security") ?? []) {
    alternatives.push(Object.entries(expect(alternative, "object", "a security alternative")).map(([name, scopes]) => {
      const def = deref(root.components?.securitySchemes?.[name], root);
      if (typeof def?.type !== "string") throw new Error(`security scheme ${name} is not defined`);
      const sends = [def.type, def.in, def.name, def.scheme].filter(Boolean).join(" ");
      return { credential: ["apiKey", "http"].includes(def.type) ? sends : `${sends} ${name}`, scopes: [...scopes].sort() };
    }));
  }
  return alternatives.length > 0 ? alternatives : [[]];
}

function formatCredentials(alternative) {
  return alternative.map((c) => c.credential + (c.scopes.length > 0 ? ` (${c.scopes.join(", ")})` : "")).join(" + ") || "no credential";
}

/* ──────────────────────────────────────────────────────────────────────────── */
/*  File loading (fail-closed)                                                 */
/* ──────────────────────────────────────────────────────────────────────────── */

function loadProjection() {
  if (!existsSync(PROJECTION)) {
    console.error(
      `FAIL: source projection missing at ${PROJECTION}. ` +
        `Run \`node scripts/sync-openapi.mjs\` to regenerate the committed projection, ` +
        `then re-run this gate.`,
    );
    process.exit(2);
  }
  let raw;
  try {
    raw = readFileSync(PROJECTION, "utf8");
  } catch (err) {
    console.error(
      `FAIL: cannot read ${PROJECTION}: ${err instanceof Error ? err.message : String(err)}`,
    );
    process.exit(2);
  }
  let doc;
  try {
    doc = JSON.parse(raw);
  } catch (err) {
    console.error(
      `FAIL: ${PROJECTION} is not valid JSON: ${err instanceof Error ? err.message : String(err)}. ` +
        `The committed projection is corrupted; regenerate via sync-openapi.mjs.`,
    );
    process.exit(2);
  }
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) {
    console.error(`FAIL: ${PROJECTION} is not a JSON object.`);
    process.exit(2);
  }
  if (typeof doc.openapi !== "string") {
    console.error(
      `FAIL: ${PROJECTION} has no "openapi" version field. This is not an OpenAPI document.`,
    );
    process.exit(2);
  }
  if (!doc.paths || typeof doc.paths !== "object" || Object.keys(doc.paths).length === 0) {
    console.error(`FAIL: ${PROJECTION} is an OpenAPI document with 0 paths.`);
    process.exit(2);
  }
  return doc;
}

function loadRequired() {
  if (!existsSync(REQUIRED)) {
    console.error(
      `FAIL: required contract missing at ${REQUIRED}. ` +
        `Run \`node scripts/cross-surface-authority.mjs --update\` to regenerate it. ` +
        `A missing required contract is a fail-closed condition — the gate cannot claim ` +
        `the consumer needs nothing of the producer.`,
    );
    process.exit(2);
  }
  let raw;
  try {
    raw = readFileSync(REQUIRED, "utf8");
  } catch (err) {
    console.error(
      `FAIL: cannot read ${REQUIRED}: ${err instanceof Error ? err.message : String(err)}`,
    );
    process.exit(2);
  }
  let doc;
  try {
    doc = JSON.parse(raw);
  } catch (err) {
    console.error(
      `FAIL: ${REQUIRED} is not valid JSON: ${err instanceof Error ? err.message : String(err)}.`,
    );
    process.exit(2);
  }
  if (!doc || typeof doc !== "object" || Array.isArray(doc)) {
    console.error(`FAIL: ${REQUIRED} is not a JSON object.`);
    process.exit(2);
  }
  if (!doc.consumer || typeof doc.consumer !== "string") {
    console.error(
      `FAIL: ${REQUIRED} has no "consumer" string field. Identify which consumer repo this contract pins.`,
    );
    process.exit(2);
  }
  if (!doc.pinnedProjection || typeof doc.pinnedProjection !== "object") {
    console.error(
      `FAIL: ${REQUIRED} has no "pinnedProjection" object. Pin the source it was generated against.`,
    );
    process.exit(2);
  }
  if (!Array.isArray(doc.required)) {
    console.error(
      `FAIL: ${REQUIRED} has no "required" array. List the operationIds this consumer depends on.`,
    );
    process.exit(2);
  }
  return doc;
}

/* ──────────────────────────────────────────────────────────────────────────── */
/*  Drift detection                                                            */
/* ──────────────────────────────────────────────────────────────────────────── */

/**
 * For each required operationId, return the list of drift findings.
 * Each finding is `{ op, category, message }`.
 *
 * Categories:
 *   - REMOVED       : operationId missing from the projection
 *   - SECURITY      : operation lost its expected security shape
 *   - SCHEMA        : a pinned request field/parameter is missing, or the request demands more
 *   - RESPONSE      : a required response code is missing
 *   - METHOD/PATH   : operationId resolved at a different method or path (placeholder names do not count here; SCHEMA pins them)
 *   - UNREADABLE    : some part of the operation cannot be read, so it cannot be compared
 */
function detectDrift(required, byOp, projection) {
  const findings = [];

  for (const req of required) {
    const id = req.operationId;
    const found = byOp.get(id);
    if (!found) {
      findings.push({
        op: id,
        category: "REMOVED",
        message: `operationId "${id}" is not present in the committed projection — the producer dropped it`,
      });
      continue;
    }

    const samePath = (a, b) => a.replace(/\{[^}]*\}/g, "{}") === b.replace(/\{[^}]*\}/g, "{}");
    if ((req.method && found.method.toUpperCase() !== req.method.toUpperCase()) || (req.path && !samePath(found.path, req.path))) {
      findings.push({
        op: id,
        category: "METHOD/PATH",
        message: `operationId "${id}" resolved at ${found.method.toUpperCase()} ${found.path} (expected ${req.method ?? ""} ${req.path ?? ""})`,
      });
    }

    try {
      findings.push(...detectSecurityDrift(id, found.operation, req, projection));
      if (req.request && typeof req.request === "object") {
        findings.push(...detectSchemaDrift(id, requestShape(found, projection), req.request));
      }
    } catch (err) {
      findings.push({ op: id, category: "UNREADABLE", message: `operationId "${id}" cannot be compared: ${err.message}` });
    }

    // RESPONSE CODES
    if (Array.isArray(req.responseCodes) && req.responseCodes.length > 0) {
      const actualCodes = Object.keys(found.operation.responses ?? {});
      const missing = req.responseCodes.filter((c) => !actualCodes.includes(String(c)));
      if (missing.length > 0) {
        findings.push({
          op: id,
          category: "RESPONSE",
          message: `operationId "${id}" response codes lost: ${missing.join(", ")} (have: ${actualCodes.sort().join(", ")})`,
        });
      }
    }

  }

  return findings;
}

/**
 * `acceptedCredentials` says what worked: each alternative must still be enough,
 * and an operation that needed a key must still need one. Contracts without it
 * carry only the `security` tag.
 */
function detectSecurityDrift(opId, op, req, root) {
  const findings = [];
  const fail = (message) => findings.push({ op: opId, category: "SECURITY", message: `operationId "${opId}" ${message}` });
  if (req.security && !req.acceptedCredentials) {
    const actual = effectiveSecurity(op, root);
    if (!securityMatches(actual, req.security)) {
      fail(`security drifted: expected ${formatSecurity(req.security)}, actual ${formatSecurity(actual)}`);
    }
  }
  if (Array.isArray(req.acceptedCredentials)) {
    const now = acceptedCredentials(op, root);
    const enough = (had, asked) => asked.every((c) => had.some((h) => h.credential === c.credential && within(c.scopes, h.scopes)));
    for (const had of req.acceptedCredentials) {
      if (!now.some((asked) => enough(had, asked))) {
        fail(`no longer accepts ${formatCredentials(had)} (now: ${now.map(formatCredentials).join(" | ")})`);
      }
    }
    const anonymous = (alternatives) => alternatives.some((a) => a.length === 0);
    if (anonymous(now) && !anonymous(req.acceptedCredentials)) fail("now accepts calls without a credential");
  }
  return findings;
}

function securityMatches(actual, expected) {
  if (expected === "open") return actual.kind === "open";
  if (expected === "required") return actual.kind !== "open";
  // Legacy tags (older required.json snapshots) — keep recognising them so a
  // --update is not required to bump the schema version.
  if (expected === "apiKey") return actual.kind === "apiKey";
  if (expected === "inherited") return actual.kind === "apiKey";
  return false;
}

function formatSecurity(sec) {
  if (sec === "open") return "open";
  if (sec === "required") return "required (some scheme)";
  if (sec === "apiKey") return "apiKey (ApiKeyAuth)";
  if (sec === "inherited") return "inherited (root: ApiKeyAuth)";
  return JSON.stringify(sec);
}

/**
 * `pinned` is the `request` block of one operation. Three questions:
 *   1. Does the operation still accept every pinned name?
 *   2. Is a request that was enough still enough? A request may carry less than
 *      before and still pass, so a relaxed demand is not drift.
 *   3. Is there a body keyword the gate does not interpret and nobody reviewed?
 */
function detectSchemaDrift(opId, shape, pinned) {
  const findings = [];
  const fail = (message) => findings.push({ op: opId, category: "SCHEMA", message: `operationId "${opId}" ${message}` });

  for (const [key, label] of [
    ["requiredQueryParams", "query parameter"],
    ["requiredPathParams", "path parameter"],
    ["requiredHeaders", "header parameter"],
  ]) {
    for (const want of pinned[key] ?? []) {
      if (!shape[key].includes(want)) fail(`${label} "${want}" is missing`);
    }
  }
  if (pinned.mandatoryParams) {
    for (const demand of shape.mandatoryParams) {
      if (!pinned.mandatoryParams.includes(demand)) fail(`now demands ${demand}`);
    }
  }
  if (pinned.bodyRequired === false && shape.bodyRequired) fail("now demands a body");

  const wantBody = pinned.requiredBodyFields ?? [];
  if (!shape.sufficientBodies) {
    if (wantBody.length > 0 || pinned.sufficientBodies) {
      fail(`has no JSON request body — required body fields ${JSON.stringify(wantBody)} cannot be satisfied`);
    }
    return findings;
  }
  for (const want of wantBody) {
    if (!shape.requiredBodyFields.includes(want)) fail(`body field "${want}" is missing`);
  }
  // An operation that had no JSON body had no body to constrain.
  if (pinned.otherConstraints && pinned.sufficientBodies) {
    const reviewed = [...pinned.otherConstraints];
    for (const constraint of shape.otherConstraints) {
      const i = reviewed.indexOf(constraint);
      if (i >= 0) reviewed.splice(i, 1); // the same keyword twice is a new constraint
      else fail(`has a constraint this gate does not interpret: ${constraint.slice(0, 200)}. It can be harmless: review it, then run --update`);
    }
    // A lost limit lets more through, with two exceptions: a body that was not an object, and loses its type, may no longer
    // accept what it did, and a body pinned as a whole may change in any way.
    for (const lost of reviewed.filter((c) => c.startsWith(WHOLE) || /^[^:]*(?<!\.properties)\.type: /.test(c))) fail(`no longer has ${lost.slice(0, 200)}. It can be harmless: review it, then run --update`);
  }
  for (const had of pinned.sufficientBodies ?? []) {
    if (!shape.sufficientBodies.some((asked) => within(asked, had))) {
      fail(`a body with [${had.join(", ")}] is no longer enough (now: ${shape.sufficientBodies.map((o) => `[${o.join(", ")}]`).join(" or ")})`);
    }
  }
  return findings;
}

/* ──────────────────────────────────────────────────────────────────────────── */
/*  Regeneration (offline, source-bound)                                       */
/* ──────────────────────────────────────────────────────────────────────────── */

/**
 * Regenerate `scripts/cross-surface-authority.required.json` against the
 * committed projection. Offline: no `fetch()` calls. The script reads the
 * committed `openapi.json` and pins every operationId it exposes, also the ones
 * the MCP client does not call: nothing here reads `src/`.
 */
function regenerate(projection) {
  const fp = fingerprint(projection);
  const version = projection?.info?.version ?? null;
  const rootSecurity = projection?.security ?? null;

  const required = [];
  for (const [operationId, found] of indexByOperationId(projection)) {
    const op = found.operation;
    try {
      const accepted = acceptedCredentials(op, projection);
      required.push({
        operationId,
        method: found.method.toUpperCase(),
        path: found.path,
        security: accepted.some((a) => a.length === 0) ? "open" : "required",
        acceptedCredentials: accepted,
        responseCodes: Object.keys(op.responses ?? {}).sort(),
        request: requestShape(found, projection),
      });
    } catch (err) {
      console.error(`FAIL: operationId "${operationId}" cannot be pinned: ${err.message}. Nothing was written.`);
      process.exit(2);
    }
  }
  required.sort((a, b) => (a.operationId < b.operationId ? -1 : 1));

  const payload = {
    consumer: "frihet-mcp",
    pinnedProjection: {
      source: "workers/remote-mcp/public/openapi.json",
      fingerprint: fp,
      openapiVersion: projection.openapi ?? null,
      infoVersion: version,
      // The projection's root security — recorded so a future operator can
      // see what `inherited` actually inherits without re-reading the file.
      rootSecurity,
      frozenAt: new Date().toISOString().slice(0, 10),
    },
    required,
  };
  writeFileSync(REQUIRED, `${JSON.stringify(payload, null, 2)}\n`);
  return payload;
}

/* ──────────────────────────────────────────────────────────────────────────── */
/*  Main                                                                       */
/* ──────────────────────────────────────────────────────────────────────────── */

function main() {
  const projection = loadProjection();

  if (UPDATE) {
    const payload = regenerate(projection);
    console.log(
      `wrote      ${REQUIRED}  (${payload.required.length} required operations, fingerprint ${payload.pinnedProjection.fingerprint.slice(0, 12)}…)`,
    );
    console.log("OK (update)");
    return;
  }

  const requiredDoc = loadRequired();
  const byOp = indexByOperationId(projection);

  console.log(`projection  ${PROJECTION}`);
  console.log(
    `            openapi ${projection.openapi}, info.version ${projection.info?.version ?? "?"}, ${byOp.size} operationIds`,
  );
  console.log(
    `required    consumer=${requiredDoc.consumer}, ${requiredDoc.required.length} required ops`,
  );
  const fp = fingerprint(projection);
  const pinnedFp = requiredDoc.pinnedProjection?.fingerprint ?? null;
  if (pinnedFp === fp) {
    console.log(`            fingerprint matches pinned (${fp.slice(0, 12)}…)`);
  } else {
    console.log(
      `            fingerprint drifted: pinned=${pinnedFp ? pinnedFp.slice(0, 12) + "…" : "(none)"}, actual=${fp.slice(0, 12)}…`,
    );
    console.log(
      `            → projection changed since required.json was last regenerated. ` +
        `Run \`node scripts/cross-surface-authority.mjs --update\` to refresh the pin ` +
        `(after reviewing the projection diff).`,
    );
  }

  const pinnedIds = new Set(requiredDoc.required.map((r) => r.operationId));
  const unpinned = [...byOp.keys()].filter((id) => !pinnedIds.has(id));
  if (unpinned.length > 0) {
    console.log(`            ${unpinned.length} operations not pinned: ${unpinned.join(", ")}`);
  }

  const findings = detectDrift(requiredDoc.required, byOp, projection);

  if (DIFF) {
    if (findings.length === 0) {
      console.log("\nNo drift. (--diff)");
      return;
    }
    console.log(`\nDrift findings (${findings.length}):`);
    for (const f of findings) {
      console.log(`  [${f.category}] ${f.message}`);
    }
    return;
  }

  // CHECK mode (default)
  if (findings.length > 0) {
    console.error(`\nFAIL (${findings.length}):`);
    const byCat = new Map();
    for (const f of findings) {
      byCat.set(f.category, (byCat.get(f.category) ?? 0) + 1);
    }
    for (const [cat, n] of [...byCat.entries()].sort()) {
      console.error(`  ${cat}: ${n}`);
    }
    for (const f of findings.slice(0, 50)) {
      console.error(`  - [${f.category}] ${f.message}`);
    }
    if (findings.length > 50) {
      console.error(`  … ${findings.length - 50} more`);
    }
    console.error(
      `\nProducer→consumer drift detected. The committed projection ${PROJECTION} ` +
        `no longer satisfies the consumer-required contract at ${REQUIRED}. ` +
        `Either restore the contract in the producer (the backend repository's publicApi), ` +
        `or update the consumer contract in this same PR after reviewing the projection diff.`,
    );
    process.exit(1);
  }

  // Pin-drift is informational, not a failure, as long as the consumer-required
  // contract still resolves inside the new projection. A producer that ships a
  // benign addition does not require a required.json bump.
  console.log(`\nOK — ${requiredDoc.required.length} required operations present, no security/schema/response drift`);
}

main();
