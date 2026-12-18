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
 *      openapi.mjs` writes when it has verified the live canonical spec. It
 *      cannot describe an API other than the one the producer is shipping.
 *
 *   2. OFFLINE. `--check` does NOT call `fetch()`. Network is irrelevant.
 *      Drift is detected by reading two committed files; nothing else.
 *
 *   3. CONSUMER-SPECIFIC REQUIRED CONTRACT. Each consumer repo carries its
 *      own `scripts/cross-surface-authority.required.json`. In this repo it
 *      pins EVERY operationId of the projection, not only the ones the MCP
 *      client calls, with: security schemes, response codes, the names the
 *      request accepts (parameters and top-level body fields) and which of
 *      them are mandatory. Types, formats and nested fields are not pinned.
 *
 *   4. FAIL-CLOSED. No graceful skip in `--check`. Missing files, missing
 *      operations, changed security, lost or newly mandatory inputs, missing
 *      response codes → exit 1 with concrete diagnostics. `--check` cannot pass when
 *      any of these is unresolved.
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
 *   1  DRIFT — operation removed, security changed, request input lost or
 *              newly mandatory, response code removed. An addition the
 *              contract does not pin is reported and exits 0.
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
      out.set(op.operationId, {
        method: m,
        path,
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

/**
 * The alternatives a caller may authenticate with, as comparable strings:
 * `[{A: []}, {B: ["x"], C: []}]` → ["A", "B(x) + C"]. Empty when open.
 */
function securitySchemes(op, root) {
  const sec = op.security ?? root?.security ?? [];
  return sec
    .filter((alt) => alt && typeof alt === "object")
    .map((alt) => Object.entries(alt)
      .map(([name, scopes]) => (scopes?.length ? `${name}(${[...scopes].sort().join(",")})` : name))
      .sort()
      .join(" + "))
    .sort();
}

/** Follows local `$ref`s. A ref that does not resolve gives `undefined`, so what it declared counts as lost. */
function deref(node, root) {
  for (let hops = 0; node?.$ref && hops < 20; hops++) {
    node = node.$ref
      .replace(/^#\//, "")
      .split("/")
      .reduce((o, key) => o?.[key.replace(/~1/g, "/").replace(/~0/g, "~")], root);
  }
  return node?.$ref ? undefined : node;
}

/**
 * Top-level names an object schema accepts and demands, through `$ref` and `allOf`.
 * A `oneOf`/`anyOf` demands one of its branches, written as "one of (a | b+c)";
 * when some branch demands nothing, it demands nothing.
 */
function objectNames(schema, root, depth = 0) {
  const node = deref(schema, root);
  const names = new Set();
  const mandatory = new Set();
  if (!node || typeof node !== "object" || depth > 20) return { names, mandatory };
  for (const n of Object.keys(node.properties ?? {})) names.add(n);
  for (const n of node.required ?? []) { names.add(n); mandatory.add(n); }
  for (const part of node.allOf ?? []) {
    const sub = objectNames(part, root, depth + 1);
    for (const n of sub.names) names.add(n);
    for (const n of sub.mandatory) mandatory.add(n);
  }
  for (const branches of [node.oneOf, node.anyOf]) {
    if (!Array.isArray(branches) || branches.length === 0) continue;
    const subs = branches.map((b) => objectNames(b, root, depth + 1));
    for (const sub of subs) for (const n of sub.names) names.add(n);
    if (subs.every((sub) => sub.mandatory.size > 0)) {
      const options = [...new Set(subs.map((sub) => [...sub.mandatory].sort().join("+")))].sort();
      mandatory.add(options.length === 1 ? options[0] : `one of (${options.join(" | ")})`);
    }
  }
  return { names, mandatory };
}

/** What a request accepts and what it demands. Names only: no types, no nested fields. */
function requestShape(op, root) {
  const params = (op.parameters ?? []).map((p) => deref(p, root)).filter((p) => typeof p?.name === "string");
  const named = (where) => params.filter((p) => p.in === where).map((p) => p.name).sort();
  const requestBody = deref(op.requestBody, root);
  const schema = requestBody?.content?.["application/json"]?.schema;
  const body = objectNames(schema, root);
  return {
    hasJsonBody: Boolean(schema && typeof schema === "object"),
    requiredQueryParams: named("query"),
    requiredPathParams: named("path"),
    requiredHeaders: named("header"),
    requiredBodyFields: [...body.names].sort(),
    mandatory: [
      ...params.filter((p) => p.required).map((p) => `${p.in} ${p.name}`),
      ...(requestBody?.required ? ["body"] : []),
      ...[...body.mandatory].map((n) => `body ${n}`),
    ].sort(),
  };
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
 *   - SCHEMA        : a pinned request field/parameter is missing, or a new one is mandatory
 *   - RESPONSE      : a required response code is missing
 *   - METHOD/PATH   : operationId resolved at a different method or path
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

    // method/path sanity (defensive — usually matches by construction)
    if (req.method && found.method.toUpperCase() !== req.method.toUpperCase()) {
      findings.push({
        op: id,
        category: "METHOD/PATH",
        message: `operationId "${id}" resolved at ${found.method.toUpperCase()} ${found.path} (expected ${req.method.toUpperCase()})`,
      });
    }

    // SECURITY
    if (req.security) {
      const actual = effectiveSecurity(found.operation, projection);
      const expected = req.security;
      if (!securityMatches(actual, expected)) {
        findings.push({
          op: id,
          category: "SECURITY",
          message: `operationId "${id}" security drifted: expected ${formatSecurity(expected)}, actual ${formatSecurity(actual)}`,
        });
      }
    }
    if (Array.isArray(req.effectiveSecuritySchemes)) {
      const actual = securitySchemes(found.operation, projection);
      const lost = req.effectiveSecuritySchemes.filter((alt) => !actual.includes(alt));
      if (lost.length > 0) {
        findings.push({
          op: id,
          category: "SECURITY",
          message: `operationId "${id}" no longer accepts: ${lost.join(", ")} (now: ${actual.join(", ") || "open"})`,
        });
      }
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

    // SCHEMA (request parameters / body required fields)
    if (req.request && typeof req.request === "object") {
      const schemaFindings = detectSchemaDrift(id, found.operation, req.request, projection);
      findings.push(...schemaFindings);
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
 * `request` pins two things:
 *   1. `requiredQueryParams`, `requiredPathParams`, `requiredHeaders`, `requiredBodyFields`:
 *      names the operation must still accept.
 *   2. `mandatory`: everything the operation may demand. Anything else it demands is drift.
 *
 * We do a NAMES-ONLY check, not a deep type diff: a type, a format or a nested
 * field that changes is not seen here.
 */
function detectSchemaDrift(opId, op, req, root) {
  const shape = requestShape(op, root);
  const findings = [];
  const fail = (message) => findings.push({ op: opId, category: "SCHEMA", message: `operationId "${opId}" ${message}` });

  for (const [key, label] of [
    ["requiredQueryParams", "query parameter"],
    ["requiredPathParams", "path parameter"],
    ["requiredHeaders", "header parameter"],
  ]) {
    for (const want of req[key] ?? []) {
      if (!shape[key].includes(want)) fail(`${label} "${want}" is missing`);
    }
  }

  const wantBody = req.requiredBodyFields ?? [];
  if (wantBody.length > 0 && !shape.hasJsonBody) {
    fail(`has no JSON request body — required body fields ${JSON.stringify(wantBody)} cannot be satisfied`);
  } else {
    for (const want of wantBody) {
      if (!shape.requiredBodyFields.includes(want)) fail(`body field "${want}" is missing`);
    }
  }

  if (Array.isArray(req.mandatory)) {
    for (const demand of shape.mandatory) {
      if (!req.mandatory.includes(demand)) fail(`now demands ${demand}`);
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

      // `security` says only whether a key is needed: "open" or "required".
      // `effectiveSecuritySchemes` says which ones are accepted, so a switch
      // from ApiKeyAuth to OAuth is caught too.
      const sec = effectiveSecurity(op, projection);
      const securityTag = sec.kind === "open" ? "open" : "required";
      const codes = Object.keys(op.responses ?? {}).sort();

      const { hasJsonBody: _, ...request } = requestShape(op, projection);
      const entry = {
        operationId: op.operationId,
        method: m.toUpperCase(),
        path,
        security: securityTag,
        effectiveSecuritySchemes: securitySchemes(op, projection),
        responseCodes: codes,
        request,
      };
      required.push(entry);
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
