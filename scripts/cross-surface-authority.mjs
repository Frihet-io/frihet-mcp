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
 *      and top-level JSON body fields) and what it demands.
 *      NOT compared: types, formats, enums, nested fields, response bodies,
 *      `dependentRequired`, `if`/`then`, `not`, and whether a `oneOf` rejects
 *      two branches sent together.
 *
 *   4. FAIL-CLOSED. No graceful skip in `--check`. A missing or unparseable
 *      file exits 2. A missing operation, a credential that stops working, a
 *      lost or newly demanded input, a lost response code, or a part of a
 *      pinned operation that cannot be read exits 1, with the operation named.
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
 *              request input lost or newly demanded, response code lost,
 *              operation unreadable. New operations are listed and exit 0;
 *              other additions exit 0 and only change the fingerprint.
 *   2  UNAVAILABLE — required files missing or unparseable (fail-closed)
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
  if (!doc || !doc.paths || typeof doc.paths !== "object") return out;
  for (const [path, methods] of Object.entries(doc.paths)) {
    if (!methods || typeof methods !== "object") continue;
    for (const [method, op] of Object.entries(methods)) {
      const m = method.toLowerCase();
      if (!["get", "post", "put", "delete", "patch"].includes(m)) continue;
      if (!op || typeof op !== "object") continue;
      if (typeof op.operationId !== "string") continue;
      if (out.has(op.operationId)) {
        console.error(`FAIL: operationId "${op.operationId}" appears twice in the projection: the gate cannot tell which one is pinned.`);
        process.exit(2);
      }
      out.set(op.operationId, {
        method: m,
        path,
        pathItem: methods,
        operation: op,
      });
    }
  }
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
  // Treat any scheme other than "ApiKeyAuth" as "other" so the script
  // surfaces non-trivial drift (OAuth, OpenID) instead of silently passing.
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

/**
 * Top-level names an object schema accepts, and every minimal set of names that
 * is enough: `required: [items]` plus `anyOf: [{required: [a]}, {required: [b]}]`
 * gives [["a", "items"], ["b", "items"]]. In OpenAPI 3.1 the keys next to a
 * `$ref` count, so the target is one more part, like the ones in `allOf`.
 */
function objectShape(schema, root, refs = []) {
  if (schema === undefined || schema === true) return { names: new Set(), sufficient: [[]] };
  if (!schema || typeof schema !== "object" || Array.isArray(schema)) throw new Error(`${JSON.stringify(schema)} is not a schema`);
  const { $ref, ...own } = schema;
  const required = [...new Set(own.required ?? [])].sort();
  const names = new Set([...Object.keys(own.properties ?? {}).filter((n) => own.properties[n] !== false), ...required]);
  const parts = [];
  if ($ref !== undefined) {
    if (refs.includes($ref)) throw new Error(`$ref ${$ref} is circular`);
    parts.push(objectShape(resolveRef($ref, root), root, [...refs, $ref]));
  }
  for (const part of own.allOf ?? []) parts.push(objectShape(part, root, refs));
  for (const key of ["oneOf", "anyOf"]) {
    if (own[key] === undefined) continue;
    const branches = [];
    for (const branch of own[key]) branches.push(objectShape(branch, root, refs));
    parts.push({ names: branches.flatMap((b) => [...b.names]), sufficient: branches.flatMap((b) => b.sufficient) });
  }
  let sufficient = [required];
  for (const part of parts) {
    for (const n of part.names) names.add(n);
    sufficient = minimalOptions(sufficient.flatMap((a) => part.sufficient.map((b) => [...new Set([...a, ...b])].sort())));
  }
  return { names, sufficient };
}

/** What a request accepts and what it demands. This is the `request` block of the contract. */
function requestShape({ operation, pathItem }, root) {
  const params = new Map();
  for (const raw of [...(pathItem.parameters ?? []), ...(operation.parameters ?? [])]) {
    const p = deref(raw, root);
    if (typeof p?.name !== "string" || typeof p.in !== "string") throw new Error("a parameter has no name or no location");
    params.set(`${p.in} ${p.name}`, p); // the operation overrides its path item
  }
  const named = (where) => [...params.values()].filter((p) => p.in === where).map((p) => p.name).sort();
  const requestBody = deref(operation.requestBody, root);
  const json = requestBody?.content?.["application/json"];
  const body = json ? objectShape(json.schema, root) : null;
  return {
    requiredQueryParams: named("query"),
    requiredPathParams: named("path"),
    requiredHeaders: named("header"),
    requiredBodyFields: body ? [...body.names].sort() : [],
    mandatoryParams: [...params].filter(([, p]) => p.required).map(([key]) => key).sort(),
    bodyRequired: requestBody?.required === true,
    sufficientBodies: body ? body.sufficient : null,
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
  for (const alternative of op.security ?? root.security ?? []) {
    alternatives.push(Object.entries(alternative).map(([name, scopes]) => {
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
 *   - METHOD/PATH   : operationId resolved at a different method or path (placeholder names do not count)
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

/** `security` says whether a key is needed; `acceptedCredentials`, which ones worked. Each must still be enough. */
function detectSecurityDrift(opId, op, req, root) {
  const findings = [];
  const fail = (message) => findings.push({ op: opId, category: "SECURITY", message: `operationId "${opId}" ${message}` });
  if (req.security) {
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
 * `pinned` is the `request` block of one operation. Two questions:
 *   1. Does the operation still accept every pinned name?
 *   2. Is a request that was enough still enough? A request may carry less than
 *      before and still pass, so a relaxed demand is not drift.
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
  for (const [path, methods] of Object.entries(projection.paths ?? {})) {
    if (!methods || typeof methods !== "object") continue;
    for (const [method, op] of Object.entries(methods)) {
      const m = method.toLowerCase();
      if (!["get", "post", "put", "delete", "patch"].includes(m)) continue;
      if (!op || typeof op !== "object") continue;
      if (typeof op.operationId !== "string") continue;

      try {
        const entry = {
          operationId: op.operationId,
          method: m.toUpperCase(),
          path,
          security: effectiveSecurity(op, projection).kind === "open" ? "open" : "required",
          acceptedCredentials: acceptedCredentials(op, projection),
          responseCodes: Object.keys(op.responses ?? {}).sort(),
          request: requestShape({ operation: op, pathItem: methods }, projection),
        };
        required.push(entry);
      } catch (err) {
        console.error(`FAIL: operationId "${op.operationId}" cannot be pinned: ${err.message}. Nothing was written.`);
        process.exit(2);
      }
    }
  }
  required.sort((a, b) => a.operationId.localeCompare(b.operationId));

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
        `Either restore the contract in the producer (Frihet-ERP publicApi), ` +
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
