/**
 * R3: closed authority error-code table, per-profile `requireCode`, and the
 * two places the Worker interprets an authority failure (provision callback,
 * keyId revoke cleanup). The no-code behaviour itself is pinned separately in
 * r3-no-code-characterization.test.ts.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { DEFAULT_CLEANUP_AUTHORITIES } from "../oauth-state-store.ts";
import {
  classifyOAuthAuthorityFailure,
  isOAuthKeyAlreadyRevoked,
  OAUTH_AUTHORITY_CODES,
  OAUTH_HONOR_CODES,
  OAUTH_REQUIRE_CODE,
  readOAuthAuthorityErrorBody,
} from "../oauth-provisioning.ts";
import { createOAuthRouteHarness, mintIdToken } from "./support/oauth-route-harness.ts";

// The ledger table, verbatim (frihet-mcp-r3-oauth-codes.md, ERP 12-dic-2026).
// Deliberately NOT derived from the implementation: a typo in either copy fails.
const LEDGER_TABLE = `
OAUTH_METHOD_NOT_ALLOWED · 405 · provision, revoke, renew · stop
OAUTH_SERVICE_UNAVAILABLE · 503 · provision, revoke, renew · retry
OAUTH_SERVICE_UNAUTHORIZED · 401 · provision, revoke, renew · stop
FIREBASE_TOKEN_REQUIRED · 401 · provision · reconnect
FIREBASE_TOKEN_INVALID · 401 · provision · reconnect
FIREBASE_TOKEN_REVOKED · 401 · provision · reconnect
FIREBASE_TOKEN_EXPIRED · 401 · provision · reconnect
FIREBASE_USER_DISABLED · 401 · provision · stop
FIREBASE_USER_UNAVAILABLE · 401 · provision · stop
FIREBASE_AUTH_UNAVAILABLE · 503 · provision, renew · retry
OAUTH_REQUEST_INVALID · 400 · provision · stop
OAUTH_USER_BINDING_MISMATCH · 403 · provision · stop
OAUTH_CORRELATION_INVALID · 400 · provision · stop
OAUTH_REVOCATION_REQUEST_INVALID · 400 · revoke · stop
OAUTH_RENEWAL_REQUEST_INVALID · 400 · renew · stop
CLAUDE_QA_UNAVAILABLE · 503 · provision, renew (claude) · retry
CLAUDE_QA_UNAUTHORIZED · 403 · provision (claude) · stop
FULL_OAUTH_EMAIL_UNVERIFIED · 403 · provision (full) · reconnect
OAUTH_CORRELATION_CONSUMED · 409 · provision · stop
OAUTH_KEY_NOT_FOUND · 404 · revoke (correlationId|keyId|recoveryIntent), renew · stop
OAUTH_KEY_NOT_RENEWABLE · 409 · renew · reconnect
OAUTH_PROVISION_FAILED · 500 · provision · retry
OAUTH_REVOKE_FAILED · 500 · revoke · retry
OAUTH_RENEW_FAILED · 500 · renew · retry
`;

type Endpoint = "provision" | "revoke" | "renew";
type Row = { code: string; status: number; endpoints: Endpoint[]; profiles?: string[]; action: string };

function parseLedger(): Row[] {
  return LEDGER_TABLE.trim().split("\n").map((line) => {
    const [code, status, endpointsCell, action] = line.split(" · ");
    assert.ok(code && status && endpointsCell && action, line);
    const profiles = [...endpointsCell.matchAll(/\((claude|full)\)/gu)].map((m) => m[1]!);
    const endpoints = endpointsCell
      .replace(/\([^)]*\)/gu, "")
      .split(",")
      .map((e) => e.trim())
      .filter(Boolean) as Endpoint[];
    return { code, status: Number(status), endpoints, ...(profiles.length ? { profiles: [...new Set(profiles)] } : {}), action };
  });
}

const ROWS = parseLedger();

test("the code map equals the ledger table: 24 codes, statuses, endpoints, profiles and actions", () => {
  assert.equal(ROWS.length, 24);
  assert.deepEqual(Object.keys(OAUTH_AUTHORITY_CODES).sort(), ROWS.map((r) => r.code).sort());
  for (const row of ROWS) {
    const entry = (OAUTH_AUTHORITY_CODES as Record<string, { status: number; endpoints: readonly string[]; profiles?: readonly string[]; action: string }>)[row.code];
    assert.ok(entry, row.code);
    assert.equal(entry.status, row.status, `${row.code} status`);
    assert.equal(entry.action, row.action, `${row.code} action`);
    assert.deepEqual([...entry.endpoints].sort(), [...row.endpoints].sort(), `${row.code} endpoints`);
    assert.deepEqual(entry.profiles ? [...entry.profiles].sort() : undefined, row.profiles, `${row.code} profiles`);
  }
  assert.equal(Object.isFrozen(OAUTH_AUTHORITY_CODES), true, "the map is closed at runtime too");
});

test("requireCode is one boolean per profile; claude stays false (frozen backend, directory review); full requires a code", () => {
  assert.deepEqual(Object.keys(OAUTH_REQUIRE_CODE).sort(), ["claude", "full", "openai"]);
  assert.equal(typeof OAUTH_REQUIRE_CODE.openai, "boolean");
  assert.equal(OAUTH_REQUIRE_CODE.claude, false);
  // A new authority with no pre-R3 handler: a code-less failure is stop.
  assert.equal(OAUTH_REQUIRE_CODE.full, true);
  assert.equal(Object.isFrozen(OAUTH_REQUIRE_CODE), true);
});

test("honorCodes is one boolean per profile; claude stays false until its own reviewed re-admission", () => {
  assert.deepEqual(Object.keys(OAUTH_HONOR_CODES).sort(), ["claude", "full", "openai"]);
  assert.equal(OAUTH_HONOR_CODES.claude, false);
  assert.equal(OAUTH_HONOR_CODES.openai, true);
  assert.equal(OAUTH_HONOR_CODES.full, true);
  assert.equal(Object.isFrozen(OAUTH_HONOR_CODES), true);
});

const PROFILES = ["openai", "claude"] as const;
/** Pure-function loops also cover full; the route harness below is openai/claude only. */
const TABLE_PROFILES = ["openai", "claude", "full"] as const;
const FLAGS = [false, true] as const;

for (const requireCode of FLAGS) {
  for (const profile of TABLE_PROFILES) {
    test(`classify ${profile} requireCode=${requireCode}: every table row, and every way to miss it`, () => {
      for (const row of ROWS) {
        for (const endpoint of ["provision", "revoke", "renew"] as const) {
          const applies = row.endpoints.includes(endpoint) && (!row.profiles || row.profiles.includes(profile));
          const verdict = classifyOAuthAuthorityFailure(profile, endpoint, row.status, { code: row.code }, requireCode);
          const label = `${row.code} on ${endpoint}`;
          if (applies) {
            assert.deepEqual(verdict, { kind: "decided", action: row.action, code: row.code }, label);
          } else {
            assert.deepEqual(verdict, { kind: "decided", action: "stop" }, `${label} is stop`);
          }
          // A known code on a status that is not its own is stop, never retry.
          for (const status of [200, 400, 401, 403, 404, 405, 409, 410, 429, 500, 502, 503].filter((s) => s !== row.status)) {
            assert.deepEqual(
              classifyOAuthAuthorityFailure(profile, endpoint, status, { code: row.code }, requireCode),
              { kind: "decided", action: "stop" },
              `${label} at ${status}`,
            );
          }
        }
      }
    });

    test(`classify ${profile} requireCode=${requireCode}: unknown, mangled and non-string codes are stop`, () => {
      const hostile: unknown[] = [
        "OAUTH_FUTURE_CODE", "IDEMPOTENT_TUPLE_REVOKED_USE_NEW_CORRELATION", "",
        "oauth_service_unavailable", "Oauth_Service_Unavailable",
        " OAUTH_SERVICE_UNAVAILABLE", "OAUTH_SERVICE_UNAVAILABLE ", "OAUTH_SERVICE_UNAVAILABLE\n", "OAUTH_SERVICE_UNAVAILABLE\u0000",
        "constructor", "__proto__", "toString", "hasOwnProperty", "prototype",
        503, 0, null, true, false, ["OAUTH_SERVICE_UNAVAILABLE"], { code: "OAUTH_SERVICE_UNAVAILABLE" },
        "x".repeat(100_000),
      ];
      for (const code of hostile) {
        assert.deepEqual(
          classifyOAuthAuthorityFailure(profile, "provision", 503, { code }, requireCode),
          { kind: "decided", action: "stop" },
          JSON.stringify(code)?.slice(0, 60),
        );
      }
    });

    test(`classify ${profile} requireCode=${requireCode}: a body without a code is ${requireCode ? "stop" : "legacy"}`, () => {
      const absent: unknown[] = [undefined, null, "", "plain text", 5, [], [{ code: "OAUTH_SERVICE_UNAVAILABLE" }], {}, { error: "Not found" }, { Code: "OAUTH_SERVICE_UNAVAILABLE" }];
      for (const body of absent) {
        for (const status of [401, 404, 405, 503]) {
          assert.deepEqual(
            classifyOAuthAuthorityFailure(profile, "provision", status, body, requireCode),
            requireCode ? { kind: "decided", action: "stop" } : { kind: "legacy" },
            `${status} ${JSON.stringify(body)}`,
          );
        }
      }
    });
  }
}

test("classify honours a code only as an own JSON property, never via the prototype chain", () => {
  const polluted = JSON.parse('{"__proto__": {"code": "OAUTH_SERVICE_UNAVAILABLE"}}');
  assert.deepEqual(classifyOAuthAuthorityFailure("openai", "provision", 503, polluted, false), { kind: "legacy" });
  const inherited = Object.create({ code: "OAUTH_SERVICE_UNAVAILABLE" });
  assert.deepEqual(classifyOAuthAuthorityFailure("openai", "provision", 503, inherited, false), { kind: "legacy" });
});

function streamed(chunks: Array<string | Uint8Array>, options: { stall?: boolean } = {}): Response {
  const encoder = new TextEncoder();
  let cancelled = false;
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      const next = chunks.shift();
      if (next === undefined) {
        if (options.stall) await new Promise(() => {});
        controller.close();
        return;
      }
      controller.enqueue(typeof next === "string" ? encoder.encode(next) : next);
    },
    cancel() { cancelled = true; },
  });
  const response = new Response(body, { status: 503 });
  Object.defineProperty(response, "wasCancelled", { get: () => cancelled });
  return response;
}

const wasCancelled = (response: Response): boolean => (response as unknown as { wasCancelled: boolean }).wasCancelled;

test("readOAuthAuthorityErrorBody: JSON in, anything unusable is undefined and never throws", async () => {
  assert.deepEqual(await readOAuthAuthorityErrorBody(new Response('{"code":"OAUTH_SERVICE_UNAVAILABLE"}')), { code: "OAUTH_SERVICE_UNAVAILABLE" });
  assert.deepEqual(await readOAuthAuthorityErrorBody(streamed(['{"code":', '"OAUTH_KEY_NOT_FOUND"}'])), { code: "OAUTH_KEY_NOT_FOUND" });
  for (const bad of [new Response(null), new Response(""), new Response("<html>Not found</html>"), new Response("{"), new Response(new Uint8Array([0xff, 0xfe, 0x7b]))]) {
    assert.equal(await readOAuthAuthorityErrorBody(bad), undefined);
  }
});

test("readOAuthAuthorityErrorBody: an already-consumed or locked body is undefined, not a throw", async () => {
  const consumed = new Response('{"code":"OAUTH_SERVICE_UNAVAILABLE"}');
  await consumed.text();
  assert.equal(await readOAuthAuthorityErrorBody(consumed), undefined);
  const locked = new Response('{"code":"OAUTH_SERVICE_UNAVAILABLE"}');
  locked.body?.getReader();
  assert.equal(await readOAuthAuthorityErrorBody(locked), undefined);
});

test("readOAuthAuthorityErrorBody: a huge body is cut off at a few KiB and cancelled", async () => {
  const response = streamed(Array.from({ length: 4000 }, () => "x".repeat(1024)));
  assert.equal(await readOAuthAuthorityErrorBody(response), undefined);
  assert.equal(wasCancelled(response), true);
  // A valid-looking but oversized JSON object is refused, not truncated into a code.
  const padded = `{"code":"OAUTH_SERVICE_UNAVAILABLE","pad":"${"x".repeat(10_000)}"}`;
  assert.equal(await readOAuthAuthorityErrorBody(new Response(padded)), undefined);
});

test("readOAuthAuthorityErrorBody: a stalled body gives up on a timer instead of delaying the answer", async (t) => {
  t.mock.timers.enable({ apis: ["setTimeout"] });
  const response = streamed(['{"code":'], { stall: true });
  const pending = readOAuthAuthorityErrorBody(response);
  await new Promise<void>((resolve) => setImmediate(resolve));
  t.mock.timers.tick(2_000);
  assert.equal(await pending, undefined);
  assert.equal(wasCancelled(response), true);
});

// ---------------------------------------------------------------------------
// Revoke cleanup verdict (keyId path)
// ---------------------------------------------------------------------------

for (const profile of TABLE_PROFILES) {
  // honorCodes=false bypasses the table entirely: main's `ok || 404`, whatever the body says.
  test(`isOAuthKeyAlreadyRevoked ${profile} honorCodes=false is main's verdict for every body, coded or not`, async () => {
    const bodies: unknown[] = [
      undefined, { error: "Not found" }, { code: 404 }, { code: "not-found" }, { code: null }, { code: "" },
      { code: "OAUTH_KEY_NOT_FOUND" }, { code: "OAUTH_SERVICE_UNAUTHORIZED" }, { code: "OAUTH_SERVICE_UNAVAILABLE" },
    ];
    for (const requireCode of FLAGS) {
      for (const status of [200, 204, 400, 401, 403, 404, 405, 409, 500, 503]) {
        for (const body of bodies) {
          const response = new Response(status === 204 || body === undefined ? null : JSON.stringify(body), { status });
          assert.equal(
            await isOAuthKeyAlreadyRevoked(response, profile, false, requireCode),
            status < 300 || status === 404,
            `${status} ${JSON.stringify(body)} requireCode=${requireCode}`,
          );
          // The table was bypassed: the body was never even read.
          if (status !== 200 && status !== 204) assert.equal(response.bodyUsed, false);
        }
      }
    }
  });

  for (const requireCode of FLAGS) {
    test(`isOAuthKeyAlreadyRevoked ${profile} honorCodes=true requireCode=${requireCode}`, async () => {
      const answer = (status: number, body?: unknown, raw?: string) =>
        isOAuthKeyAlreadyRevoked(
          raw !== undefined ? new Response(raw, { status }) : new Response(body === undefined ? null : JSON.stringify(body), { status }),
          profile,
          true,
          requireCode,
        );
      assert.equal(await answer(200, { revoked: true }), true);
      assert.equal(await answer(204), true);
      // A bare 404 is "not found" only for a handler that predates R3 codes.
      assert.equal(await answer(404), !requireCode);
      assert.equal(await answer(404, undefined, "Not found"), !requireCode);
      assert.equal(await answer(404, { error: "Not found" }), !requireCode);
      // The authority's own "no such key" is always an already-revoked key.
      assert.equal(await answer(404, { code: "OAUTH_KEY_NOT_FOUND" }), true);
      // Any other code on a 404, or a mangled one, never proves revocation.
      for (const code of ["OAUTH_SERVICE_UNAVAILABLE", "OAUTH_SERVICE_UNAUTHORIZED", "oauth_key_not_found", " OAUTH_KEY_NOT_FOUND", "OAUTH_FUTURE", null, 404, ["OAUTH_KEY_NOT_FOUND"]]) {
        assert.equal(await answer(404, { code }), false, JSON.stringify(code));
      }
      // Status mismatch / other failures never prove revocation, coded or not.
      for (const status of [400, 401, 403, 405, 409, 500, 503]) {
        assert.equal(await answer(status, { code: "OAUTH_KEY_NOT_FOUND" }), false, `${status}`);
        assert.equal(await answer(status), false, `${status}`);
      }
    });
  }
}

const OPENAI_BINDING = {
  uid: "firebase-user", keyId: "AbCdEfGhIjKlMnOpQrSt", accessProfile: "openai", oauthResource: "https://openai-mcp.frihet.io",
} as const;
const CLAUDE_BINDING = { ...OPENAI_BINDING, accessProfile: "claude", oauthResource: "https://claude-mcp.frihet.io" } as const;
const ENVS = {
  openai: { FRIHET_API_BASE: "https://api.frihet.io", FRIHET_OPENAI_MODE: "true", FRIHET_OAUTH_API_KEY: "test-service-secret-that-is-never-sent" },
  claude: { FRIHET_API_BASE: "https://api.frihet.io", FRIHET_OPENAI_MODE: "false", FRIHET_CLAUDE_MODE: "true", FRIHET_CLAUDE_OAUTH_API_KEY: "synthetic-claude-service-secret-at-least-32bytes" },
} as const;

for (const profile of PROFILES) {
  test(`${profile}: production revokeBackend applies the shipped policy (honorCodes=${OAUTH_HONOR_CODES[profile]}, requireCode=${OAUTH_REQUIRE_CODE[profile]})`, async (t) => {
    const honors = OAUTH_HONOR_CODES[profile];
    let calls = 0;
    let next = () => new Response(null, { status: 404 });
    t.mock.method(globalThis, "fetch", async () => { calls += 1; return next(); });
    const revoke = () => DEFAULT_CLEANUP_AUTHORITIES.revokeBackend(
      { OAUTH_KV: {} as KVNamespace, OAUTH_STATE: {} as DurableObjectNamespace, ...ENVS[profile] } as never,
      profile === "claude" ? CLAUDE_BINDING : OPENAI_BINDING,
    );
    assert.equal(await revoke(), !(honors && OAUTH_REQUIRE_CODE[profile]));
    next = () => Response.json({ code: "OAUTH_KEY_NOT_FOUND" }, { status: 404 });
    assert.equal(await revoke(), true);
    next = () => Response.json({ code: 404 }, { status: 404 });
    assert.equal(await revoke(), !honors, "a non-table code on a 404 is main's `true` only while codes are not honoured");
    next = () => Response.json({ code: "OAUTH_SERVICE_UNAUTHORIZED" }, { status: 401 });
    assert.equal(await revoke(), false, "an unauthorized revoke may leave a live key: not done");
    next = () => Response.json({ code: "OAUTH_REVOKE_FAILED" }, { status: 500 });
    assert.equal(await revoke(), false, "retry stays with the existing alarm outbox");
    assert.equal(calls, 5, "one DELETE per attempt: no in-Worker retry loop");
  });
}

// ---------------------------------------------------------------------------
// Provision callback
// ---------------------------------------------------------------------------

const GENERIC_STOP = (status: number) => ({ error: "Failed to provision API key", upstreamStatus: status });
// login-page.ts prints `error` verbatim and never `error_description`: these are the
// exact client-visible bodies (same `{ error: "<human text>" }` shape as "Invalid Firebase token").
const RETRY_BODY = { error: "Frihet is temporarily unavailable. Please try again in a moment." };
const RECONNECT_BODY = { error: "Your sign-in expired. Please sign in again." };

async function provisionWith(
  t: Parameters<typeof createOAuthRouteHarness>[0],
  profile: (typeof PROFILES)[number],
  status: number,
  body: unknown,
) {
  const h = await createOAuthRouteHarness(t, { profile });
  const { stateKey } = await h.startLogin();
  const idToken = await mintIdToken();
  h.erp.postFaults.push({ kind: "status-before", status, body });
  const failed = await h.callback(stateKey, idToken);
  assert.equal(h.erp.activeKeyIds().length, 0);
  return {
    failed,
    posts: h.erp.requests.filter((r) => r.method === "POST").length,
    deletes: h.erp.requests.filter((r) => r.method === "DELETE").length,
    leaked: (needle: string) => JSON.stringify(failed).includes(needle) || h.logs.some((l) => l.includes(needle)),
  };
}

for (const profile of PROFILES) {
  // Shipped policy: openai honours codes; claude runs main's logic whatever the body says.
  const honors = OAUTH_HONOR_CODES[profile];

  test(`${profile} callback (honorCodes=${honors}): retry codes answer the exact retry body (no re-POST, still reconciled)`, async (t) => {
    const cases: Array<[string, number]> = [["OAUTH_SERVICE_UNAVAILABLE", 503], ["FIREBASE_AUTH_UNAVAILABLE", 503], ["OAUTH_PROVISION_FAILED", 500]];
    if (profile === "claude") cases.push(["CLAUDE_QA_UNAVAILABLE", 503]);
    for (const [code, status] of cases) {
      const r = await provisionWith(t, profile, status, { code });
      assert.equal(r.failed.status, honors ? 503 : 502, code);
      assert.deepEqual(r.failed.body, honors ? RETRY_BODY : GENERIC_STOP(status), code);
      assert.equal(r.posts, 1, "the single-use correlation is never re-POSTed");
      assert.equal(r.deletes, 1, "settlement is unchanged: a 5xx may have written a key");
    }
  });

  test(`${profile} callback (honorCodes=${honors}): reconnect codes answer the exact sign-in-again body (clean, no reconcile)`, async (t) => {
    for (const code of ["FIREBASE_TOKEN_REQUIRED", "FIREBASE_TOKEN_INVALID", "FIREBASE_TOKEN_REVOKED", "FIREBASE_TOKEN_EXPIRED"]) {
      const r = await provisionWith(t, profile, 401, { code });
      assert.equal(r.failed.status, 401, code);
      assert.deepEqual(r.failed.body, honors ? RECONNECT_BODY : GENERIC_STOP(401), code);
      assert.equal(r.posts, 1);
      assert.equal(r.deletes, 0);
    }
  });

  test(`${profile} callback: stop codes, unknown codes and table mismatches keep the terminal answer`, async (t) => {
    const stops: Array<[unknown, number]> = [
      ["OAUTH_REQUEST_INVALID", 400], ["OAUTH_CORRELATION_INVALID", 400], ["OAUTH_USER_BINDING_MISMATCH", 403],
      ["FIREBASE_USER_DISABLED", 401], ["OAUTH_SERVICE_UNAUTHORIZED", 401], ["OAUTH_METHOD_NOT_ALLOWED", 405],
      ["OAUTH_CORRELATION_CONSUMED", 409], ["CLAUDE_QA_UNAUTHORIZED", 403],
      // unknown / mangled / non-string / mismatched: never a retry or reconnect
      ["OAUTH_FUTURE_CODE", 503], ["oauth_service_unavailable", 503], [" OAUTH_SERVICE_UNAVAILABLE", 503], [503, 503], [null, 503], [["OAUTH_SERVICE_UNAVAILABLE"], 503],
      ["OAUTH_SERVICE_UNAVAILABLE", 500], ["OAUTH_PROVISION_FAILED", 503], ["FIREBASE_TOKEN_EXPIRED", 403], ["FIREBASE_TOKEN_EXPIRED", 500],
      // wrong endpoint / wrong profile for this callback
      ["OAUTH_KEY_NOT_RENEWABLE", 409], ["OAUTH_RENEW_FAILED", 500], ["OAUTH_REVOKE_FAILED", 500], ["FULL_OAUTH_EMAIL_UNVERIFIED", 403],
      ["IDEMPOTENT_TUPLE_REVOKED_USE_NEW_CORRELATION", 410],
    ];
    if (profile === "openai") stops.push(["CLAUDE_QA_UNAVAILABLE", 503]);
    const clean = new Set([400, 401, 403, 429]);
    for (const [code, status] of stops) {
      const r = await provisionWith(t, profile, status, { code });
      const label = `${JSON.stringify(code)} @ ${status}`;
      assert.equal(r.failed.status, clean.has(status) ? status : 502, label);
      assert.deepEqual(r.failed.body, GENERIC_STOP(status), label);
      assert.equal(r.deletes, clean.has(status) ? 0 : 1, label);
    }
  });

  test(`${profile} callback: nothing from the authority body reaches the client or the logs`, async (t) => {
    const marker = "MARKER-uid-keyId-email@example.test-requestId-9f3a";
    for (const [code, status] of [["OAUTH_SERVICE_UNAVAILABLE", 503], ["FIREBASE_TOKEN_EXPIRED", 401], ["OAUTH_REQUEST_INVALID", 400], ["NOT_A_CODE", 503]] as const) {
      const r = await provisionWith(t, profile, status, { code, message: marker, uid: marker, keyId: marker, email: marker, requestId: marker, apiKey: marker });
      assert.equal(r.leaked(marker), false, code);
      assert.equal(r.leaked(code), false, `the code itself is not echoed either: ${code}`);
    }
  });

  test(`${profile} callback: client-visible bodies for one code per action are exactly these literals`, async (t) => {
    const reconnect = await provisionWith(t, profile, 401, { code: "FIREBASE_TOKEN_EXPIRED" });
    const retry = await provisionWith(t, profile, 503, { code: "OAUTH_SERVICE_UNAVAILABLE" });
    const stop = await provisionWith(t, profile, 400, { code: "OAUTH_REQUEST_INVALID" });
    assert.deepEqual([reconnect.failed.status, retry.failed.status, stop.failed.status], honors ? [401, 503, 400] : [401, 502, 400]);
    assert.deepEqual(reconnect.failed.body, honors
      ? { error: "Your sign-in expired. Please sign in again." }
      : { error: "Failed to provision API key", upstreamStatus: 401 });
    assert.deepEqual(retry.failed.body, honors
      ? { error: "Frihet is temporarily unavailable. Please try again in a moment." }
      : { error: "Failed to provision API key", upstreamStatus: 503 });
    assert.deepEqual(stop.failed.body, { error: "Failed to provision API key", upstreamStatus: 400 });
  });

  test(`${profile} callback: a revoke-only code on a failed provision never turns into success`, async (t) => {
    for (const status of [400, 401, 403, 404, 500, 503]) {
      const r = await provisionWith(t, profile, status, { code: "OAUTH_KEY_NOT_FOUND" });
      assert.equal("redirectTo" in r.failed.body, false);
      assert.deepEqual(r.failed.body, GENERIC_STOP(status));
    }
  });

  test(`${profile} callback: pre-R3 handlers (404 Not found, 405, 401) answer as main whichever way requireCode is set`, async (t) => {
    // Provisioning was already terminal for these on main, so `stop` (requireCode=true)
    // and `legacy` (requireCode=false) coincide here by design; the requireCode
    // difference is exercised at classify() and at revoke cleanup above.
    for (const [status, body] of [[404, { error: "Not found" }], [405, { error: "Method not allowed" }], [401, { error: "Invalid service authentication" }]] as const) {
      const r = await provisionWith(t, profile, status, body);
      const clean = status === 401;
      assert.equal(r.failed.status, clean ? 401 : 502);
      assert.deepEqual(r.failed.body, GENERIC_STOP(status));
      assert.equal(r.deletes, clean ? 0 : 1);
    }
  });
}
