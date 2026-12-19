/**
 * Cross-surface contract authority (V2) — test suite.
 *
 * Pins the OFFLINE, FAIL-CLOSED semantics of scripts/cross-surface-authority.mjs.
 * The previous contract-fetch.mjs was a live HTTP check with graceful network
 * skip — V2 has no `fetch()` call and no skip path.
 *
 * Test matrix:
 *   - identical projection+required → exit 0 (PASS)
 *   - REMOVED: required op missing from projection → exit 1
 *   - SECURITY: required op lost its auth shape → exit 1
 *   - RESPONSE: required op lost a response code → exit 1
 *   - SCHEMA: required op lost a query parameter → exit 1
 *   - SCHEMA: required op lost a body field → exit 1
 *   - missing required.json → exit 2 (UNAVAILABLE, fail-closed)
 *   - missing source projection → exit 2 (UNAVAILABLE, fail-closed)
 *   - malformed projection JSON → exit 2 (UNAVAILABLE, fail-closed)
 *   - malformed required.json JSON → exit 2 (UNAVAILABLE, fail-closed)
 *   - projection missing openapi version → exit 2 (UNAVAILABLE)
 *   - projection with 0 paths → exit 2 (UNAVAILABLE)
 *   - --update regenerates required.json against a fixture → file present, fingerprint set
 *   - --diff reports drift without failing
 *   - never calls fetch() in --check (proven by simulating network failure)
 */

import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import {
  mkdirSync,
  writeFileSync,
  readFileSync,
  existsSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, dirname } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { createHash } from "node:crypto";
import { mkdtempSync } from "./helpers/temp-dir.mjs";

const SCRIPT = "scripts/cross-surface-authority.mjs";

/**
 * The script resolves its source paths via `import.meta.url` joined with
 * `../../`. To exercise it against a fixture we must mirror the layout:
 * a tmp tree with `scripts/cross-surface-authority.mjs`, the required.json
 * it expects to find next to itself, and `workers/remote-mcp/public/openapi.json`
 * two directories up.
 */
function buildTree({ projection, requiredJson, omit } = {}) {
  const tmp = mkdtempSync(join(tmpdir(), "cross-surface-authority-"));
  const tmpScripts = join(tmp, "scripts");
  mkdirSync(tmpScripts, { recursive: true });
  mkdirSync(join(tmp, "workers/remote-mcp/public"), { recursive: true });

  // Copy the real script (we are not testing its own parse, only its drift behaviour).
  writeFileSync(
    join(tmpScripts, "cross-surface-authority.mjs"),
    readFileSync(SCRIPT, "utf8"),
  );

  if (!omit?.projection) {
    writeFileSync(
      join(tmp, "workers/remote-mcp/public/openapi.json"),
      typeof projection === "string"
        ? projection
        : JSON.stringify(projection ?? buildBaseProjection(), null, 2),
    );
  }
  if (!omit?.requiredJson) {
    const requiredPath = join(tmpScripts, "cross-surface-authority.required.json");
    writeFileSync(
      requiredPath,
      typeof requiredJson === "string"
        ? requiredJson
        : JSON.stringify(
            requiredJson ?? requiredForProjection(buildBaseProjection()),
            null,
            2,
          ),
    );
  }
  return tmp;
}

/**
 * A minimal valid OpenAPI document with the elements the gate inspects:
 * paths with operationIds, parameters, request bodies, security (root + per-op),
 * responses.
 */
function buildBaseProjection() {
  return {
    openapi: "3.1.0",
    info: { title: "Frihet API Test", version: "test-1" },
    security: [{ ApiKeyAuth: [] }],
    paths: {
      "/v1/invoices": {
        get: {
          operationId: "listInvoices",
          tags: ["Invoices"],
          parameters: [
            { name: "limit", in: "query", schema: { type: "integer" } },
            { name: "offset", in: "query", schema: { type: "integer" } },
          ],
          responses: { "200": {}, "400": {}, "401": {}, "429": {}, "500": {} },
        },
        post: {
          operationId: "createInvoice",
          tags: ["Invoices"],
          requestBody: {
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  required: ["clientId", "items"],
                  properties: {
                    clientId: { type: "string" },
                    items: { type: "array" },
                  },
                },
              },
            },
          },
          responses: { "201": {}, "400": {}, "401": {}, "429": {}, "500": {} },
        },
      },
      "/v1/invoices/{id}": {
        get: {
          operationId: "getInvoice",
          tags: ["Invoices"],
          parameters: [{ name: "id", in: "path", required: true, schema: { type: "string" } }],
          responses: { "200": {}, "404": {}, "401": {}, "429": {}, "500": {} },
        },
      },
      "/v1/search/global": {
        get: {
          operationId: "globalSearch",
          tags: ["Search"],
          parameters: [
            { name: "q", in: "query", required: true, schema: { type: "string" } },
            { name: "limit", in: "query", schema: { type: "integer" } },
          ],
          responses: { "200": {}, "400": {}, "401": {}, "429": {}, "500": {} },
        },
      },
      "/v1/webhooks/inbound": {
        post: {
          operationId: "resendInbound",
          tags: ["Webhooks"],
          security: [],
          responses: { "202": {}, "400": {}, "500": {} },
        },
      },
    },
    components: {
      securitySchemes: { ApiKeyAuth: { type: "apiKey", in: "header", name: "X-Api-Key" } },
    },
  };
}

/**
 * Build the minimal required contract that the gate expects, derived from a
 * projection. Mirrors what `scripts/cross-surface-authority.mjs --update` does.
 */
function requiredForProjection(projection) {
  const required = [];
  for (const [path, methods] of Object.entries(projection.paths ?? {})) {
    for (const [method, op] of Object.entries(methods)) {
      if (typeof op !== "object" || typeof op.operationId !== "string") continue;
      const m = method.toLowerCase();
      if (!["get", "post", "put", "delete", "patch"].includes(m)) continue;
      const sec = op.security;
      const security = Array.isArray(sec) && sec.length === 0 ? "open" : "required";
      const codes = Object.keys(op.responses ?? {}).sort();
      required.push({
        operationId: op.operationId,
        method: m.toUpperCase(),
        path,
        security,
        responseCodes: codes,
      });
    }
  }
  required.sort((a, b) => a.operationId.localeCompare(b.operationId));
  return {
    consumer: "test-consumer",
    pinnedProjection: { fingerprint: "test", source: "workers/remote-mcp/public/openapi.json" },
    required,
  };
}

function runInTree(tree, mode = "--check") {
  const scriptPath = join(tree, "scripts/cross-surface-authority.mjs");
  // A gate that hangs is red too: the timeout gives status null.
  return spawnSync(process.execPath, [scriptPath, mode], { encoding: "utf8", timeout: 10_000 });
}

// ─────────────────────────────────────────────────────────────────────────────
// tests
// ─────────────────────────────────────────────────────────────────────────────

test("identical projection+required exits 0 (PASS)", () => {
  const projection = buildBaseProjection();
  const tree = buildTree({ projection, requiredJson: requiredForProjection(projection) });
  const result = runInTree(tree);
  assert.equal(result.status, 0, `stdout: ${result.stdout}\nstderr: ${result.stderr}`);
  assert.match(result.stdout, /OK — 5 required operations present/);
});

test("REMOVED: required operationId missing from projection → exit 1", () => {
  const projection = buildBaseProjection();
  const required = requiredForProjection(projection);
  required.required.push({
    operationId: "fakeRemovedOp",
    method: "GET",
    path: "/v1/nope",
    security: "open",
    responseCodes: ["200"],
  });
  const tree = buildTree({ projection, requiredJson: required });
  const result = runInTree(tree);
  assert.equal(result.status, 1, `stdout: ${result.stdout}\nstderr: ${result.stderr}`);
  assert.match(result.stderr, /REMOVED.*fakeRemovedOp/);
});

test("SECURITY: required op lost its auth → exit 1", () => {
  const projection = buildBaseProjection();
  // Producer flipped resendInbound from open to required — consumer that depended
  // on the open shape would break (an inbound webhook now demands a key).
  projection.paths["/v1/webhooks/inbound"].post.security = [{ ApiKeyAuth: [] }];
  const required = requiredForProjection(projection);
  // The generator would have produced "required" — for the test, we hand-write
  // "open" to simulate a consumer contract that was pinned when it was open.
  for (const r of required.required) {
    if (r.operationId === "resendInbound") r.security = "open";
  }
  const tree = buildTree({ projection, requiredJson: required });
  const result = runInTree(tree);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /SECURITY.*resendInbound/);
});

test("RESPONSE: required op lost a response code → exit 1", () => {
  const projection = buildBaseProjection();
  delete projection.paths["/v1/invoices"].get.responses["400"];
  const required = requiredForProjection(projection);
  // Generator would have dropped 400 — pin it in the contract to simulate
  // a consumer that depends on it.
  for (const r of required.required) {
    if (r.operationId === "listInvoices") r.responseCodes.push("400");
  }
  const tree = buildTree({ projection, requiredJson: required });
  const result = runInTree(tree);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /RESPONSE.*listInvoices.*400/);
});

test("SCHEMA: required query parameter missing → exit 1", () => {
  const projection = buildBaseProjection();
  projection.paths["/v1/search/global"].get.parameters = projection.paths[
    "/v1/search/global"
  ].get.parameters.filter((p) => p.name !== "q");
  const required = requiredForProjection(projection);
  for (const r of required.required) {
    if (r.operationId === "globalSearch") {
      r.request = { requiredQueryParams: ["q"] };
    }
  }
  const tree = buildTree({ projection, requiredJson: required });
  const result = runInTree(tree);
  assert.equal(result.status, 1, `stdout: ${result.stdout}\nstderr: ${result.stderr}`);
  assert.match(result.stderr, /SCHEMA.*globalSearch.*q/);
});

test("SCHEMA: required body field missing → exit 1", () => {
  const projection = buildBaseProjection();
  // Producer narrowed createInvoice body to drop required clientId.
  projection.paths["/v1/invoices"].post.requestBody.content["application/json"].schema.required =
    ["items"];
  delete projection.paths["/v1/invoices"].post.requestBody.content["application/json"].schema
    .properties.clientId;
  const required = requiredForProjection(projection);
  for (const r of required.required) {
    if (r.operationId === "createInvoice") {
      r.request = { requiredBodyFields: ["clientId"] };
    }
  }
  const tree = buildTree({ projection, requiredJson: required });
  const result = runInTree(tree);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /SCHEMA.*createInvoice.*clientId/);
});

test("missing required.json fails closed (exit 2, not graceful skip)", () => {
  const projection = buildBaseProjection();
  const tree = buildTree({ projection, omit: { requiredJson: true } });
  const result = runInTree(tree);
  assert.equal(result.status, 2);
  assert.match(result.stderr, /required contract missing/);
  assert.doesNotMatch(result.stderr, /graceful skip/i);
});

test("missing source projection fails closed (exit 2)", () => {
  const tree = buildTree({ omit: { projection: true } });
  const result = runInTree(tree);
  assert.equal(result.status, 2);
  assert.match(result.stderr, /source projection missing/);
});

test("malformed projection JSON fails closed (exit 2)", () => {
  const tree = buildTree({ projection: "{not-json", requiredJson: requiredForProjection(buildBaseProjection()) });
  const result = runInTree(tree);
  assert.equal(result.status, 2);
  assert.match(result.stderr, /not valid JSON/);
});

test("projection missing openapi version fails closed (exit 2)", () => {
  const projection = { paths: { "/v1/x": { get: { operationId: "x", responses: { "200": {} } } } } };
  const required = requiredForProjection(buildBaseProjection());
  const tree = buildTree({ projection, requiredJson: required });
  const result = runInTree(tree);
  assert.equal(result.status, 2);
  assert.match(result.stderr, /no "openapi" version field/);
});

test("projection with 0 paths fails closed (exit 2)", () => {
  const projection = { openapi: "3.1.0", info: { title: "x", version: "0" }, paths: {} };
  const required = requiredForProjection(buildBaseProjection());
  const tree = buildTree({ projection, requiredJson: required });
  const result = runInTree(tree);
  assert.equal(result.status, 2);
  assert.match(result.stderr, /0 paths/);
});

test("malformed required.json JSON fails closed (exit 2)", () => {
  const projection = buildBaseProjection();
  const tree = buildTree({ projection, requiredJson: "{not-json" });
  const result = runInTree(tree);
  assert.equal(result.status, 2);
  assert.match(result.stderr, /not valid JSON/);
});

test("--update regenerates required.json against the projection", () => {
  const projection = buildBaseProjection();
  const tree = buildTree({ projection, omit: { requiredJson: true } });
  const result = runInTree(tree, "--update");
  assert.equal(result.status, 0, `stdout: ${result.stdout}\nstderr: ${result.stderr}`);
  const requiredPath = join(tree, "scripts/cross-surface-authority.required.json");
  assert.ok(existsSync(requiredPath));
  const written = JSON.parse(readFileSync(requiredPath, "utf8"));
  // Fresh --update writes the projection-derived payload. The script writes
  // consumer = "frihet-mcp" by default (this repo's identity). Operators in
  // a fork should overwrite that field with their own consumer name.
  assert.equal(written.consumer, "frihet-mcp");
  assert.ok(written.pinnedProjection?.fingerprint);
  assert.equal(written.pinnedProjection.fingerprint.length, 64); // sha256 hex
  assert.ok(Array.isArray(written.required));
  assert.ok(written.required.length >= 5);
  const opIds = written.required.map((r) => r.operationId).sort();
  assert.ok(opIds.includes("listInvoices"));
  assert.ok(opIds.includes("createInvoice"));
  assert.ok(opIds.includes("globalSearch"));
  assert.ok(opIds.includes("resendInbound"));
  // The single explicitly-open op was preserved as "open".
  const inbound = written.required.find((r) => r.operationId === "resendInbound");
  assert.equal(inbound.security, "open");
  // Every entry has the fields the gate inspects.
  for (const r of written.required) {
    assert.ok(typeof r.operationId === "string");
    assert.ok(typeof r.method === "string");
    assert.ok(typeof r.path === "string");
    assert.ok(["open", "required"].includes(r.security));
    assert.ok(Array.isArray(r.responseCodes));
  }
});

test("--diff reports drift without exiting non-zero", () => {
  const projection = buildBaseProjection();
  const required = requiredForProjection(projection);
  required.required.push({
    operationId: "fakeRemovedOp",
    method: "GET",
    path: "/v1/nope",
    security: "open",
    responseCodes: ["200"],
  });
  const tree = buildTree({ projection, requiredJson: required });
  const result = runInTree(tree, "--diff");
  assert.equal(result.status, 0, `--diff should not exit non-zero on drift\nstderr: ${result.stderr}`);
  assert.match(result.stdout, /Drift findings/);
  assert.match(result.stdout, /fakeRemovedOp/);
});

test("--check NEVER calls fetch (offline deterministic)", () => {
  // Force the script into an environment where any `fetch()` would throw.
  // If the gate calls fetch at all, the test fails by signal — the script
  // process will exit non-zero with an uncaught fetch error.
  const projection = buildBaseProjection();
  const required = requiredForProjection(projection);
  const tree = buildTree({ projection, requiredJson: required });
  const scriptPath = join(tree, "scripts/cross-surface-authority.mjs");

  // Stub fetch as a throwing function. If the script under test calls it,
  // we observe the throw via stderr; if not, the gate runs offline.
  const preload = `
    globalThis.fetch = async () => {
      throw new TypeError("FETCH CALLED — V2 must be offline");
    };
  `;
  const result = spawnSync(
    process.execPath,
    ["--import", `data:text/javascript,${encodeURIComponent(preload)}`, scriptPath, "--check"],
    { encoding: "utf8" },
  );
  assert.equal(result.status, 0, `unexpected exit\nstdout: ${result.stdout}\nstderr: ${result.stderr}`);
  assert.doesNotMatch(result.stderr, /FETCH CALLED/);
});

test("schema: responseCodes field accepts string '200' and number 200", () => {
  // The committed projection uses string keys ("200"), but the gate should
  // accept either — required contracts may pin either shape from older audits.
  const projection = buildBaseProjection();
  const required = requiredForProjection(projection);
  for (const r of required.required) {
    if (r.operationId === "getInvoice") {
      r.responseCodes = ["200", 404]; // mixed
    }
  }
  const tree = buildTree({ projection, requiredJson: required });
  const result = runInTree(tree);
  assert.equal(result.status, 0);
});

test("schema: legacy security tag 'apiKey' is recognised", () => {
  const projection = buildBaseProjection();
  const required = requiredForProjection(projection);
  for (const r of required.required) {
    if (r.operationId === "resendInbound") r.security = "apiKey";
  }
  // resendInbound is explicitly open in the projection. The legacy 'apiKey'
  // tag is treated like 'required' (i.e. "must be protected"), so this
  // contract pin is correct: resendInbound should NOT be protected. The
  // 'apiKey' tag says it should be — and it isn't — so this should FAIL.
  const tree = buildTree({ projection, requiredJson: required });
  const result = runInTree(tree);
  assert.equal(result.status, 1);
  assert.match(result.stderr, /SECURITY.*resendInbound/);
});

/* ─────────────────────────────────────────────────────────────────────────────
 *  Power matrix (hostile mutants) — one assertion per drift vector the gate
 *  claims to catch. Each test name is the canonical drift category; the
 *  mutation is the smallest change that exercises the detector.
 * ───────────────────────────────────────────────────────────────────────────── */

test("SECURITY: required op flipped from required → open → exit 1", () => {
  const projection = buildBaseProjection();
  // Producer flipped createInvoice FROM protected TO open. The required
  // contract still pins it as 'required'. The gate should fail closed.
  projection.paths["/v1/invoices"].post.security = [];
  const required = requiredForProjection(projection);
  // Override: the required.json still pins createInvoice as 'required'
  // (the consumer still depends on it being protected).
  for (const r of required.required) {
    if (r.operationId === "createInvoice") r.security = "required";
  }
  required.pinnedProjection.fingerprint = fingerprintOf(projection);
  const tree = buildTree({ projection, requiredJson: required });
  const result = runInTree(tree);
  assert.equal(result.status, 1, `stdout: ${result.stdout}\nstderr: ${result.stderr}`);
  assert.match(result.stderr, /SECURITY.*createInvoice/);
});

test("SCHEMA: required path parameter missing → exit 1", () => {
  const projection = buildBaseProjection();
  projection.paths["/v1/invoices/{id}"].get.parameters = [];
  const required = requiredForProjection(projection);
  for (const r of required.required) {
    if (r.operationId === "getInvoice") {
      r.request = { requiredPathParams: ["id"] };
    }
  }
  const tree = buildTree({ projection, requiredJson: required });
  const result = runInTree(tree);
  assert.equal(result.status, 1, `stdout: ${result.stdout}\nstderr: ${result.stderr}`);
  assert.match(result.stderr, /SCHEMA.*getInvoice.*id/);
});

test("SCHEMA: required header parameter missing → exit 1", () => {
  const projection = buildBaseProjection();
  // createInvoice did not declare a header parameter; the gate should fail
  // closed when the contract pins one (e.g. Idempotency-Key).
  const required = requiredForProjection(projection);
  for (const r of required.required) {
    if (r.operationId === "createInvoice") {
      r.request = { requiredHeaders: ["Idempotency-Key"] };
    }
  }
  const tree = buildTree({ projection, requiredJson: required });
  const result = runInTree(tree);
  assert.equal(result.status, 1, `stdout: ${result.stdout}\nstderr: ${result.stderr}`);
  assert.match(result.stderr, /SCHEMA.*createInvoice.*Idempotency-Key/);
});

test("RESPONSE: 401 removed from required → exit 1", () => {
  const projection = buildBaseProjection();
  delete projection.paths["/v1/invoices"].get.responses["401"];
  const required = requiredForProjection(projection);
  for (const r of required.required) {
    if (r.operationId === "listInvoices") r.responseCodes = ["200", "401"];
  }
  const tree = buildTree({ projection, requiredJson: required });
  const result = runInTree(tree);
  assert.equal(result.status, 1, `stdout: ${result.stdout}\nstderr: ${result.stderr}`);
  assert.match(result.stderr, /RESPONSE.*listInvoices.*401/);
});

test("RESPONSE: 429 removed from required → exit 1", () => {
  const projection = buildBaseProjection();
  delete projection.paths["/v1/invoices"].get.responses["429"];
  const required = requiredForProjection(projection);
  for (const r of required.required) {
    if (r.operationId === "listInvoices") r.responseCodes = ["200", "429"];
  }
  const tree = buildTree({ projection, requiredJson: required });
  const result = runInTree(tree);
  assert.equal(result.status, 1, `stdout: ${result.stdout}\nstderr: ${result.stderr}`);
  assert.match(result.stderr, /RESPONSE.*listInvoices.*429/);
});

test("empty required contract (zero required ops) → exit 0 with explicit note", () => {
  // A consumer that legitimately requires zero operations from this surface
  // is degenerate but should NOT fail-closed on missing — it should fail-closed
  // ONLY on missing-files. An empty required array means "no contract", and
  // the gate accepts that without complaint.
  const projection = buildBaseProjection();
  const required = requiredForProjection(projection);
  required.required = [];
  required.pinnedProjection.fingerprint = fingerprintOf(projection);
  const tree = buildTree({ projection, requiredJson: required });
  const result = runInTree(tree);
  assert.equal(result.status, 0, `stdout: ${result.stdout}\nstderr: ${result.stderr}`);
  assert.match(result.stdout, /0 required operations present/);
});

test("stale fingerprint: required.json pin matches a projection that has since been tampered with → still drift-warning emitted", () => {
  // This is the P1 source-binding gap (Phase 2 mutant) — V2 currently WARNS
  // on fingerprint drift but does not FAIL. This test pins the current
  // behaviour so any future tightening is a deliberate semantic change.
  const projection = buildBaseProjection();
  const required = requiredForProjection(projection);
  required.pinnedProjection.fingerprint = "deadbeef".repeat(8); // wrong, stale
  const tree = buildTree({ projection, requiredJson: required });
  const result = runInTree(tree);
  // Current behaviour: drift is informational, gate passes as long as
  // required ops still resolve in the projection. A future hardening that
  // fails closed on stale fingerprint will need to update this assertion.
  assert.equal(result.status, 0, `stdout: ${result.stdout}\nstderr: ${result.stderr}`);
  assert.match(result.stdout, /fingerprint drifted/);
  assert.match(
    result.stdout,
    /Run .* --update.* to refresh the pin/,
  );
});

test("wrong producer artifact: projection is a valid OpenAPI doc but not the Frihet producer → gate still parses and detects per-op drift", () => {
  // The committed projection could be from a different producer (e.g., a
  // mirror, a fork, or a non-Frihet service that happens to satisfy OpenAPI
  // shape). The gate has no producer-identity field of its own; it only
  // checks the contract. This test pins that behaviour: a non-Frihet
  // projection with all required ops is accepted.
  const projection = buildBaseProjection();
  projection.info = { title: "NotFrihet API", version: "test-wrong-producer" };
  const required = requiredForProjection(projection);
  required.pinnedProjection.fingerprint = fingerprintOf(projection);
  const tree = buildTree({ projection, requiredJson: required });
  const result = runInTree(tree);
  assert.equal(result.status, 0);
  assert.match(result.stdout, /5 required operations present/);
});

test("network fully unavailable: --check succeeds offline (V2 must NOT depend on network)", () => {
  // Stub fetch as a TypeError-throwing function. If V2's --check path calls
  // fetch, the test fails with FETCH CALLED. This is the strongest claim of
  // the offline-deterministic design: no network, anywhere, ever.
  const projection = buildBaseProjection();
  const required = requiredForProjection(projection);
  required.pinnedProjection.fingerprint = fingerprintOf(projection);
  const tree = buildTree({ projection, requiredJson: required });
  const scriptPath = join(tree, "scripts/cross-surface-authority.mjs");

  const preload = `
    globalThis.fetch = async () => {
      throw new TypeError("FETCH CALLED under network-down — V2 must be offline");
    };
    globalThis.XMLHttpRequest = function () {
      throw new TypeError("XHR CALLED under network-down — V2 must be offline");
    };
    // Also stub any http/https agent imports — V2 must not import them.
  `;
  const result = spawnSync(
    process.execPath,
    ["--import", `data:text/javascript,${encodeURIComponent(preload)}`, scriptPath, "--check"],
    { encoding: "utf8" },
  );
  assert.equal(result.status, 0, `unexpected exit\nstdout: ${result.stdout}\nstderr: ${result.stderr}`);
  assert.doesNotMatch(result.stderr, /FETCH CALLED/);
  assert.doesNotMatch(result.stderr, /XHR CALLED/);
});

test("double-edit mutant: projection and required.json lie consistently → currently passes (P1 source-binding gap, pinned for review)", () => {
  // This is the V1→V2 phase-2 hostile mutant: a PR that removes a real
  // ERP-backed op from BOTH projection AND required.json, and bumps the
  // pin to match the lying projection. V2 currently passes. The cross-check
  // that catches this is `sync-openapi.mjs --check` against the live
  // canonical — a network-dependent gate that runs only on push to main.
  //
  // This test pins the current V2 behaviour so the next tightening attempt
  // is a deliberate semantic change, not an accidental regression. The fix
  // recommended in the Phase 2 trace: add `gate:openapi-fresh` to
  // `prepublishOnly` so the lie is caught before `npm publish`.
  const projection = buildBaseProjection();
  const required = requiredForProjection(projection);
  // Remove createInvoice from BOTH files.
  delete projection.paths["/v1/invoices"].post;
  required.required = required.required.filter((r) => r.operationId !== "createInvoice");
  // Bump the pin to match the lying projection.
  required.pinnedProjection.fingerprint = fingerprintOf(projection);
  const tree = buildTree({ projection, requiredJson: required });
  const result = runInTree(tree);
  // V2's current behaviour: gate passes when the lie is consistent.
  // Document this so a tightening PR is a deliberate change.
  assert.equal(result.status, 0, `stdout: ${result.stdout}\nstderr: ${result.stderr}`);
  assert.match(result.stdout, /4 required operations present/);
});

// ─────────────────────────────────────────────────────────────────────────────
//  helpers used by the power matrix
// ─────────────────────────────────────────────────────────────────────────────

function fingerprintOf(doc) {
  const sorted = (v) => {
    if (Array.isArray(v)) return v.map(sorted);
    if (v && typeof v === "object") {
      return Object.fromEntries(Object.keys(v).sort().map((k) => [k, sorted(v[k])]));
    }
    return v;
  };
  // Deterministic JSON; matches the script's `stable()` + sha256.
  return createHash("sha256")
    .update(JSON.stringify(sorted(doc)))
    .digest("hex");
}

/* ── The committed contract against mutations of the committed projection (#399) ── */

const REAL_PROJECTION = readFileSync("workers/remote-mcp/public/openapi.json", "utf8");
const REAL_REQUIRED = readFileSync("scripts/cross-surface-authority.required.json", "utf8");

function checkMutated(mutate) {
  const projection = JSON.parse(REAL_PROJECTION);
  const byId = new Map();
  for (const item of Object.values(projection.paths)) {
    for (const op of Object.values(item)) if (op?.operationId) byId.set(op.operationId, op);
  }
  mutate(projection, (id) => {
    assert.ok(byId.has(id), `the projection has no ${id}`);
    return byId.get(id);
  });
  return runInTree(buildTree({ projection: JSON.stringify(projection), requiredJson: REAL_REQUIRED }));
}
const jsonBody = (op) => op.requestBody.content["application/json"];
const oauth = (d) => { d.components.securitySchemes.OAuth2 = { type: "oauth2", flows: {} }; return d; };
/** Moves a path item to components and leaves a `$ref` in its place. */
function behindRef(d, path, extra = {}) {
  d.components.pathItems = { Moved: { ...d.paths[path], ...extra } };
  d.paths[path] = { $ref: "#/components/pathItems/Moved" };
}
/** The closed body (`additionalProperties: false`) of an operation, behind its `$ref`. */
function closedTarget(d, op) {
  const t = target(d, op);
  assert.equal(t.additionalProperties, false);
  return t;
}
/** The schema a body points to, and the list of alternatives ("clientId or clientName") inside it. */
const target = (d, op) => d.components.schemas[jsonBody(op).schema.$ref.split("/").pop()];
function alternatives(node) {
  if (!node || typeof node !== "object") return undefined;
  const list = node.anyOf ?? node.oneOf;
  if (Array.isArray(list) && JSON.stringify(list).includes('"clientId"')) return list;
  for (const child of Object.values(node)) { const hit = alternatives(child); if (hit) return hit; }
  return undefined;
}

test("committed contract: every operation pins its request names, its mandatory inputs and its security schemes", () => {
  for (const entry of JSON.parse(REAL_REQUIRED).required) {
    assert.equal(typeof entry.request?.bodyRequired, "boolean", `${entry.operationId} does not say if a body is mandatory`);
    assert.ok(entry.request.sufficientBodies === null || entry.request.sufficientBodies.length > 0, `${entry.operationId} pins no sufficient body`);
    for (const key of ["requiredQueryParams", "requiredPathParams", "requiredHeaders", "requiredBodyFields", "mandatoryParams", "otherConstraints"]) {
      assert.ok(Array.isArray(entry.request[key]), `${entry.operationId} pins no ${key}`);
    }
    assert.ok(entry.acceptedCredentials?.length > 0, `${entry.operationId} pins no credentials`);
  }
});

const BREAKING = [
  ["an inline body field is removed", "SCHEMA", (_d, op) => { delete jsonBody(op("refundPosSale")).schema.properties.amountCents; }],
  ["a body becomes empty", "SCHEMA", (_d, op) => { jsonBody(op("createClient")).schema = { type: "object" }; }],
  ["a body disappears", "SCHEMA", (_d, op) => { delete op("createClient").requestBody; }],
  ["a body asks for one more field", "SCHEMA", (_d, op) => { const b = jsonBody(op("refundPosSale")).schema; b.required = [...(b.required ?? []), "brandNewField"]; b.properties.brandNewField = { type: "string" }; }],
  ["a field behind $ref and allOf is removed", "SCHEMA", (d) => { dropEverywhere(d.components.schemas, "notes"); }],
  ["an optional query parameter becomes mandatory", "SCHEMA", (d) => { d.components.parameters.Limit.required = true; }],
  ["a shared $ref parameter is renamed", "SCHEMA", (d) => { d.components.parameters.Cursor.name = "pageToken"; }],
  ["the root switches from ApiKey to OAuth", "SECURITY", (d) => { oauth(d).security = [{ OAuth2: [] }]; }],
  ["one operation switches from ApiKey to OAuth", "SECURITY", (d, op) => { oauth(d); op("listInvoices").security = [{ OAuth2: [] }]; }],
  ["OAuth is demanded on top of ApiKey", "SECURITY", (d, op) => { oauth(d); op("listInvoices").security = [{ ApiKeyAuth: [], OAuth2: [] }]; }],
  ["a key needs a new scope", "SECURITY", (_d, op) => { op("listInvoices").security = [{ ApiKeyAuth: ["invoices:read"] }]; }],
  ["the key moves to another header", "SECURITY", (d) => { d.components.securitySchemes.ApiKeyAuth.name = "X-New-Key"; }],
  ["the key moves to the query", "SECURITY", (d) => { d.components.securitySchemes.ApiKeyAuth.in = "query"; }],
  ["the key scheme becomes OAuth under the same name", "SECURITY", (d) => { d.components.securitySchemes.ApiKeyAuth = { type: "oauth2", flows: {} }; }],
  ["the security schemes are deleted", "UNREADABLE", (d) => { delete d.components.securitySchemes; }],
  ["the path item demands a query parameter", "SCHEMA", (d) => { d.paths["/v1/invoices"].parameters = [{ name: "workspaceId", in: "query", required: true }]; }],
  ["a field is demanded next to the $ref", "SCHEMA", (_d, op) => { jsonBody(op("createClient")).schema.required = ["taxId"]; }],
  ["an allOf next to the $ref demands a field", "SCHEMA", (_d, op) => { jsonBody(op("createClient")).schema.allOf = [{ required: ["taxId"] }]; }],
  ["one of two alternatives is withdrawn", "SCHEMA", (d, op) => { alternatives(target(d, op("createInvoice"))).pop(); }],
  ["an optional body becomes mandatory", "SCHEMA", (_d, op) => { op("listInvoices").requestBody = { required: true, content: { "application/json": { schema: { type: "object" } } } }; }],
  ["a body without named fields stops being JSON", "SCHEMA", (_d, op) => { const c = op("batchCreate").requestBody.content; c["multipart/form-data"] = c["application/json"]; delete c["application/json"]; }],
  ["an operation moves to another path", "METHOD/PATH", (d) => { d.paths["/v9/invoices"] = d.paths["/v1/invoices"]; delete d.paths["/v1/invoices"]; }],
  ["a new parameter points nowhere", "UNREADABLE", (_d, op) => { op("listInvoices").parameters.push({ $ref: "#/components/parameters/Nowhere" }); }],
  ["a new parameter has no name", "UNREADABLE", (_d, op) => { op("listInvoices").parameters.push({ in: "query", required: true }); }],
  ["a new allOf part points outside the document", "UNREADABLE", (d, op) => { const t = target(d, op("createClient")); t.allOf = [...(t.allOf ?? []), { $ref: "other.json#/X" }]; }],
  ["a schema contains itself", "UNREADABLE", (d, op) => { const ref = { $ref: jsonBody(op("createClient")).schema.$ref }; target(d, op("createClient")).allOf = [ref, ref, ref]; }],
  ["an unnamed body points nowhere", "UNREADABLE", (_d, op) => { jsonBody(op("batchCreate")).schema = { $ref: "#/components/schemas/Nowhere" }; }],
  ["the parameters are not a list", "UNREADABLE", (_d, op) => { op("listInvoices").parameters = {}; }],
  ["the security is not a list", "UNREADABLE", (_d, op) => { op("listInvoices").security = {}; }],
  ["a path item behind a $ref demands a query parameter", "SCHEMA", (d) => { behindRef(d, "/v1/invoices", { parameters: [{ name: "workspaceId", in: "query", required: true }] }); }],
  ["an operation also accepts calls without a key", "SECURITY", (_d, op) => { op("listInvoices").security = [{}, { ApiKeyAuth: [] }]; }],
  ["a composed body is closed", "SCHEMA", (d, op) => { target(d, op("createInvoice")).additionalProperties = false; }],
  ["a body is closed next to its $ref", "SCHEMA", (_d, op) => { jsonBody(op("createClient")).schema.additionalProperties = false; }],
  ["a closed body is closed again next to its $ref", "SCHEMA", (d, op) => { closedTarget(d, op("updateRecurringInvoice")); jsonBody(op("updateRecurringInvoice")).schema.additionalProperties = false; }],
  ["the closing keyword moves from the target to the $ref", "SCHEMA", (d, op) => { delete closedTarget(d, op("updateRecurringInvoice")).additionalProperties; jsonBody(op("updateRecurringInvoice")).schema.additionalProperties = false; }],
  ["the fields of a closed body move to a shared part", "SCHEMA", (d, op) => {
    const t = closedTarget(d, op("updateRecurringInvoice"));
    d.components.schemas.Shared = { type: "object", properties: t.properties };
    delete t.properties;
    t.allOf = [{ $ref: "#/components/schemas/Shared" }];
  }],
  ["one field of a closed body moves to another part", "SCHEMA", (d, op) => {
    const t = closedTarget(d, op("inviteTeamMember"));
    t.allOf = [{ type: "object", properties: { email: t.properties.email } }];
    delete t.properties.email;
  }],
  ["a closed body demands a field it no longer declares", "SCHEMA", (d, op) => {
    const t = closedTarget(d, op("updateTeamMemberRole"));
    assert.ok(t.required.includes("role") && t.properties.role);
    delete t.properties.role;
  }],
  ["a reviewed keyword is written twice", "SCHEMA", (d, op) => {
    assert.equal(target(d, op("updateRecurringInvoice")).minProperties, 1);
    jsonBody(op("updateRecurringInvoice")).schema.minProperties = 1;
  }],
  ["one alternative gets a keyword the gate does not interpret", "SCHEMA", (d, op) => { alternatives(target(d, op("createInvoice")))[0].minProperties = 9; }],
  ["a list body becomes an object", "SCHEMA", (_d, op) => {
    const schema = jsonBody(op("batchCreate")).schema;
    assert.equal(schema.type, "array");
    jsonBody(op("batchCreate")).schema = { ...schema, type: "object" };
  }],
  ["a body gets a discriminator", "SCHEMA", (d, op) => { target(d, op("createClient")).discriminator = { propertyName: "kind" }; }],
  ["a list of alternatives is empty", "UNREADABLE", (d, op) => { target(d, op("createClient")).oneOf = []; }],
  ["a field is forbidden next to the part that declares it", "SCHEMA", (d, op) => { target(d, op("createInvoice")).properties = { notes: false }; }],
  ["a mandatory field is forbidden", "SCHEMA", (d, op) => { target(d, op("createClient")).properties.name = false; }],
  ["an empty body is no longer enough", "SCHEMA", (d, op) => { jsonBody(op("patchInvoice")).schema = { allOf: [jsonBody(op("patchInvoice")).schema], minProperties: 1 }; }],
  ["a field demands another one", "SCHEMA", (d, op) => { target(d, op("createClient")).dependentSchemas = { name: { required: ["taxId"] } }; }],
  ["a keyword the gate has never seen", "SCHEMA", (d, op) => { target(d, op("createClient")).futureKeyword = 1; }],
  ["a body stops being an object", "SCHEMA", (d, op) => { target(d, op("createClient")).type = "array"; }],
  ["the mandatory names are null", "UNREADABLE", (d, op) => { target(d, op("createClient")).required = null; }],
  ["a property is null", "UNREADABLE", (d, op) => { target(d, op("createClient")).properties.taxId = null; }],
  ["a new body is not an object", "UNREADABLE", (_d, op) => { op("listInvoices").requestBody = "x"; }],
  ["a flag is a string", "UNREADABLE", (_d, op) => { op("listInvoices").requestBody = { required: "true", content: {} }; }],
  ["one alternative of the security is a number", "UNREADABLE", (_d, op) => { op("listInvoices").security = [{ ApiKeyAuth: [] }, 5]; }],
  ["the security of an open operation is a number", "UNREADABLE", (_d, op) => { op("resendInbound").security = [5]; }],
];
for (const [name, category, mutate] of BREAKING) {
  test(`committed contract: ${name} → exit 1`, () => {
    const r = checkMutated(mutate);
    assert.equal(r.status, 1, r.stdout + r.stderr);
    assert.match(r.stderr, new RegExp(`\\[${category}\\]`));
  });
}

const BENIGN = [
  ["nothing", () => {}],
  ["a new optional body field", (_d, op) => { jsonBody(op("refundPosSale")).schema.properties.brandNewField = { type: "string" }; }],
  ["a new optional query parameter", (_d, op) => { op("listInvoices").parameters.push({ name: "brandNew", in: "query", schema: { type: "string" } }); }],
  ["a mandatory field becomes optional", (d) => { for (const schema of Object.values(d.components.schemas)) delete schema.required; }],
  ["OAuth is accepted as an alternative to ApiKey", (d, op) => { oauth(d); op("listInvoices").security = [{ ApiKeyAuth: [] }, { OAuth2: [] }]; }],
  ["an inherited security is written out", (d, op) => { op("createClient").security = d.security; }],
  ["a $ref body is written inline", (d, op) => { const b = jsonBody(op("createClient")); b.schema = d.components.schemas[b.schema.$ref.split("/").pop()]; }],
  ["one more alternative is accepted", (d, op) => { alternatives(target(d, op("createInvoice"))).push({ required: ["clientEmail"] }); }],
  ["a mandatory field becomes one of two", (d, op) => {
    const t = target(d, op("createClient"));
    assert.ok(t.required.includes("name"));
    t.required = t.required.filter((n) => n !== "name");
    t.anyOf = [{ required: ["name"] }, { required: ["taxId"] }];
  }],
  ["a new optional body has a mandatory field of its own", (_d, op) => { op("listInvoices").requestBody = { content: { "application/json": { schema: { type: "object", required: ["x"], properties: { x: {} } } } } }; }],
  ["a parameter moves from the operation to its path", (d, op) => { d.paths["/v1/invoices"].parameters = op("listInvoices").parameters.splice(0, 1); }],
  ["an operation stops asking for a scope", (_d, op) => { op("refundPosSale").security = [{ ApiKeyAuth: [] }]; }],
  ["the scheme is renamed inside the document", (d) => {
    d.components.securitySchemes.ApiKey = d.components.securitySchemes.ApiKeyAuth;
    d.security = [{ ApiKey: [] }, ...d.security];
  }],
  ["a path item moves behind a $ref", (d) => { behindRef(d, "/v1/invoices"); }],
  ["an open operation also accepts a key", (_d, op) => { op("resendInbound").security = [{}, { ApiKeyAuth: [] }]; }],
  ["a closed body is opened", (_d, op) => {
    const schema = jsonBody(op("convertQuote")).schema;
    assert.equal(schema.additionalProperties, false);
    delete schema.additionalProperties;
  }],
  ["a closed body accepts one more field", (d, op) => { closedTarget(d, op("inviteTeamMember")).properties.brandNewField = { type: "string" }; }],
  ["an operation without a body gets an optional closed one", (_d, op) => {
    assert.equal(op("pauseRecurringInvoice").requestBody, undefined);
    op("pauseRecurringInvoice").requestBody = { content: { "application/json": { schema: { type: "object", additionalProperties: false, properties: { reason: {} } } } } };
  }],
  ["annotations are added", (d, op) => { Object.assign(target(d, op("createClient")), { description: "new", title: "new", "x-note": 1, examples: [{}], additionalProperties: true }); }],
  ["a new operation", (d) => { d.paths["/v1/brand-new"] = { get: { operationId: "brandNew", responses: { 200: { description: "ok" } } } }; }],
];
for (const [name, mutate] of BENIGN) {
  test(`committed contract: ${name} → exit 0`, () => {
    const r = checkMutated(mutate);
    assert.equal(r.status, 0, r.stdout + r.stderr);
  });
}

for (const [name, mutate, says] of [
  ["points nowhere", (d) => { d.paths["/v1/invoices"] = { $ref: "#/components/pathItems/Nowhere" }; }, /\/v1\/invoices.*Nowhere/],
  ["mixes a $ref with its own operations", (d) => { d.components.pathItems = { Empty: {} }; d.paths["/v1/invoices"].$ref = "#/components/pathItems/Empty"; }, /\/v1\/invoices.*mixes/],
  ["points to another $ref", (d) => {
    behindRef(d, "/v1/invoices");
    d.components.pathItems.First = { $ref: "#/components/pathItems/Moved", parameters: [{ name: "workspaceId", in: "query", required: true }] };
    d.paths["/v1/invoices"].$ref = "#/components/pathItems/First";
  }, /\/v1\/invoices.*another/],
]) {
  test(`a path item that ${name} fails closed (exit 2)`, () => {
    const r = checkMutated(mutate);
    assert.equal(r.status, 2, r.stdout + r.stderr);
    assert.match(r.stderr, says);
  });
}

test("committed contract: an operation without operationId is reported", () => {
  const r = checkMutated((d) => { d.paths["/v1/brand-new"] = { get: { responses: {} } }; });
  assert.match(r.stdout, /no operationId.*GET \/v1\/brand-new/);
});

test("--update refuses two operations with the same operationId (exit 2)", () => {
  const projection = JSON.parse(REAL_PROJECTION);
  projection.paths["/v1/twin"] = { get: projection.paths["/v1/invoices"].get };
  const tree = buildTree({ projection: JSON.stringify(projection), requiredJson: REAL_REQUIRED });
  assert.equal(runInTree(tree, "--update").status, 2);
  assert.equal(readFileSync(join(tree, "scripts/cross-surface-authority.required.json"), "utf8"), REAL_REQUIRED);
});

test("committed contract: a new operation is named in the output", () => {
  const r = checkMutated((d) => { d.paths["/v1/brand-new"] = { get: { operationId: "brandNew", responses: {} } }; });
  assert.match(r.stdout, /not pinned.*brandNew/);
});

test("two operations with the same operationId fail closed (exit 2)", () => {
  const r = checkMutated((d, op) => { d.paths["/v1/twin"] = { get: op("listInvoices") }; });
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.match(r.stderr, /listInvoices/);
});

test("--update refuses to pin what it cannot read (exit 2)", () => {
  const projection = JSON.parse(REAL_PROJECTION);
  projection.paths["/v1/invoices"].get.parameters.push({ $ref: "#/components/parameters/Nowhere" });
  const tree = buildTree({ projection: JSON.stringify(projection), requiredJson: REAL_REQUIRED });
  const r = runInTree(tree, "--update");
  assert.equal(r.status, 2, r.stdout + r.stderr);
  assert.match(r.stderr, /listInvoices.*Nowhere/);
  assert.equal(readFileSync(join(tree, "scripts/cross-surface-authority.required.json"), "utf8"), REAL_REQUIRED);
});

/* A body that uses a keyword the gate cannot compare alone is pinned as a whole. None in the committed spec does today. */
const text = { type: "string" };
const nowhere = { $ref: "nowhere" };
const DATA_REFS = { type: "object", additionalProperties: text, properties: { a: { default: nowhere, example: nowhere, examples: [nowhere], const: nowhere, enum: [nowhere] }, properties: { example: nowhere } } };
const CONTEXT = [
  ["a field moves out of reach of an additionalProperties schema", 1,
    { type: "object", additionalProperties: text, properties: { qty: { type: "number" } } },
    { type: "object", additionalProperties: text, allOf: [{ properties: { qty: { type: "number" } } }] }],
  ["a closed body loses its patternProperties", 1,
    { type: "object", additionalProperties: false, properties: { a: text }, patternProperties: { "^x_": text } },
    { type: "object", additionalProperties: false, properties: { a: text } }],
  ["with unevaluatedProperties, a field moves to one of two alternatives", 1,
    { type: "object", unevaluatedProperties: false, properties: { a: text, b: text }, anyOf: [{ required: ["a"] }, { required: ["b"] }] },
    { type: "object", unevaluatedProperties: false, properties: { a: text }, anyOf: [{ required: ["a"] }, { required: ["b"], properties: { b: text } }] }],
  ["with unevaluatedProperties, a field moves to one alternative behind a $ref", 1,
    { type: "object", unevaluatedProperties: false, properties: { a: text, b: text }, anyOf: [{ required: ["a"] }, { $ref: "#/components/schemas/Branch" }] },
    { type: "object", unevaluatedProperties: false, properties: { a: text }, anyOf: [{ required: ["a"] }, { $ref: "#/components/schemas/Branch" }] },
    { required: ["b"] }, { required: ["b"], properties: { b: text } }],
  ["a field leaves only the alternative behind a $ref, and stays in the other", 1,
    { type: "object", unevaluatedProperties: false, properties: { a: text, c: text }, anyOf: [{ required: ["a"], properties: { b: text } }, { $ref: "#/components/schemas/Branch" }] },
    { type: "object", unevaluatedProperties: false, properties: { a: text, c: text }, anyOf: [{ required: ["a"], properties: { b: text } }, { $ref: "#/components/schemas/Branch" }] },
    { required: ["c"], properties: { b: text } }, { required: ["c"] }],
  ["a schema two $refs away changes", 1,
    { type: "object", additionalProperties: { $ref: "#/components/schemas/Branch/properties/first" } },
    { type: "object", additionalProperties: { $ref: "#/components/schemas/Branch/properties/first" } },
    { properties: { first: { $ref: "#/components/schemas/Branch/properties/second" }, second: {} } },
    { properties: { first: { $ref: "#/components/schemas/Branch/properties/second" }, second: text } }],
  ["a body that is just true becomes an object", 1, true, { type: "object" }],
  ["a $ref inside data is text", 0, DATA_REFS, DATA_REFS],
  ...["properties", "patternProperties", "dependentSchemas", "dependencies", "$defs", "definitions"].map((map) => {
    const schema = { type: "object", additionalProperties: text, [map]: { example: { $ref: "#/components/schemas/Branch" } } };
    return [`in ${map}, example is a name and its $ref is followed`, 1, schema, schema, text, { type: "number" }];
  }),
  ["a $ref in the place of a map of names is followed", 1,
    { type: "object", additionalProperties: { properties: { $ref: "#/components/schemas/Branch" } } },
    { type: "object", additionalProperties: { properties: { $ref: "#/components/schemas/Branch" } } }, { a: text }, { a: { type: "number" } }],
  ["a body of any type becomes an object", 1, { properties: { a: text } }, { type: "object", properties: { a: text } }],
  ["a body that may be a list becomes an object", 1, { type: ["object", "array"], properties: { a: text } }, { type: "object", properties: { a: text } }],
  ["a body of any type gets its type from a part", 1, { properties: { a: text } }, { properties: { a: text }, allOf: [{ type: "object" }] }],
  ["two alternatives stop accepting lists", 1, { anyOf: [{ type: "object" }, { type: ["array", "object"] }] }, { anyOf: [{ type: "object" }, { type: "object" }] }],
  ["a list also has to be an object", 1, { type: "array", allOf: [{ minItems: 1 }] }, { type: "array", allOf: [{ minItems: 1, type: "object" }] }],
  ["a part that allowed objects allows other types", 1, { type: "object", allOf: [{ type: ["object", "array"] }] }, { type: "object", allOf: [{ type: ["array", "null"] }] }],
  ["the alternative of any type becomes an object", 1, { anyOf: [{ type: "object" }, { properties: { a: text } }] }, { anyOf: [{ type: "object" }, { type: "object", properties: { a: text } }] }],
  ["the type moves to every alternative", 0, { type: "object", anyOf: [{ required: ["a"] }, { required: ["b"] }] }, { anyOf: [{ type: "object", required: ["a"] }, { type: "object", required: ["b"] }] }],
  ["the wider of two additionalProperties alternatives is withdrawn", 1,
    { type: "object", anyOf: [{ properties: { a: text }, additionalProperties: text }, { properties: { a: text }, additionalProperties: { type: "number" } }] },
    { type: "object", anyOf: [{ properties: { a: text }, additionalProperties: text }] }],
  ["the wider of two maxProperties alternatives is withdrawn", 1,
    { type: "object", properties: { a: text }, anyOf: [{ required: ["a"], maxProperties: 1 }, { required: ["a"], maxProperties: 5 }] },
    { type: "object", properties: { a: text }, anyOf: [{ required: ["a"], maxProperties: 1 }] }],
  ["one of two not alternatives is withdrawn", 1,
    { type: "object", properties: { a: text, b: text }, anyOf: [{ not: { required: ["a"] } }, { not: { required: ["b"] } }] },
    { type: "object", properties: { a: text, b: text }, anyOf: [{ not: { required: ["a"] } }] }],
  ["a list loses minContains: 0", 1,
    { type: "array", contains: { required: ["a"] }, minContains: 0 },
    { type: "array", contains: { required: ["a"] } }],
  ["a list loses prefixItems next to items: false", 1,
    { type: "array", prefixItems: [{}], items: false },
    { type: "array", items: false }],
  ["a list stops accepting any element", 1, { type: "array", items: {} }, { type: "array", items: false }],
  ["a field that only patternProperties accepted leaves another part", 1,
    { type: "object", allOf: [{ additionalProperties: false, patternProperties: { "^x_": text } }, { additionalProperties: false, properties: { x_c: text } }] },
    { type: "object", allOf: [{ additionalProperties: false, patternProperties: { "^x_": text } }, { additionalProperties: false, properties: {} }] }],
  ["a field leaves one of two closed alternatives", 1,
    { type: "object", anyOf: [{ required: ["name"], properties: { name: text, notes: text }, additionalProperties: false }, { required: ["company"], properties: { company: text, notes: text }, additionalProperties: false }] },
    { type: "object", anyOf: [{ required: ["name"], properties: { name: text }, additionalProperties: false }, { required: ["company"], properties: { company: text, notes: text }, additionalProperties: false }] }],
  ["a schema behind a $ref inside then loses a name", 1,
    { type: "object", unevaluatedProperties: false, properties: { a: text }, if: { required: ["a"] }, then: { $ref: "#/components/schemas/Branch" } },
    { type: "object", unevaluatedProperties: false, properties: { a: text }, if: { required: ["a"] }, then: { $ref: "#/components/schemas/Branch" } },
    { properties: { b: text } }, {}],
  ["a forbidden field called type is allowed again", 0,
    { type: "object", properties: { a: text, type: false } },
    { type: "object", properties: { a: text, type: text } }],
  ["key order changes in a body pinned as a whole", 0,
    { type: "object", additionalProperties: text, properties: { title: text, b: text } },
    { properties: { b: text, title: text }, additionalProperties: text, type: "object" }],
  ["a limit that can be compared alone is dropped", 0,
    { type: "object", minProperties: 1, maxProperties: 3, properties: { a: text } },
    { type: "object", properties: { a: text } }],
  // Harmless, but the gate does not compare inside a body pinned as a whole: the reviewer decides.
  ["only annotations change in a body pinned as a whole", 1,
    { type: "object", additionalProperties: text, patternProperties: { "^x_": text }, unevaluatedProperties: false, properties: { title: text, b: text } },
    { type: "object", description: "new", "x-note": 1, additionalProperties: text, patternProperties: { "^x_": text }, unevaluatedProperties: false, properties: { b: { ...text, description: "new" }, title: text } }],
  ["an additionalProperties schema that points to itself is readable", 0,
    { type: "object", additionalProperties: { $ref: "#/components/schemas/Branch" } },
    { type: "object", additionalProperties: { $ref: "#/components/schemas/Branch" } },
    { type: "object", additionalProperties: { $ref: "#/components/schemas/Branch" } }, { type: "object", additionalProperties: { $ref: "#/components/schemas/Branch" } }],
  ["an additionalProperties schema is dropped", 1,
    { type: "object", additionalProperties: text, properties: { a: text } },
    { type: "object", properties: { a: text } }],
];
for (const [name, status, before, after, branchBefore = {}, branchAfter = {}] of CONTEXT) {
  test(`body pinned as a whole, or not: ${name} → exit ${status}`, () => {
    const projection = (schema, Branch) => JSON.stringify({
      openapi: "3.1.0", info: { title: "t", version: "1" }, components: { schemas: { Branch } },
      paths: { "/v1/things": { post: { operationId: "createThing", requestBody: { content: { "application/json": { schema } } }, responses: { 200: { description: "ok" } } } } },
    });
    const tree = buildTree({ projection: projection(before, branchBefore) });
    assert.equal(runInTree(tree, "--update").status, 0);
    assert.equal(runInTree(tree).status, 0);
    writeFileSync(join(tree, "workers/remote-mcp/public/openapi.json"), projection(after, branchAfter));
    const r = runInTree(tree);
    assert.equal(r.status, status, r.stdout + r.stderr);
  });
}

test("a body that also accepts null is red, and the message says that it can be harmless", () => {
  const r = checkMutated((d, op) => { jsonBody(op("createInvoice")).schema = { allOf: [jsonBody(op("createInvoice")).schema], type: ["object", "null"] }; });
  assert.equal(r.status, 1, r.stdout + r.stderr);
  assert.match(r.stdout + r.stderr, /createInvoice.*It can be harmless: review it/);
});

/** Removes a property name from every schema, at any depth. */
function dropEverywhere(node, name) {
  if (!node || typeof node !== "object") return;
  if (node.properties) delete node.properties[name];
  if (Array.isArray(node.required)) node.required = node.required.filter((n) => n !== name);
  for (const child of Object.values(node)) dropEverywhere(child, name);
}
