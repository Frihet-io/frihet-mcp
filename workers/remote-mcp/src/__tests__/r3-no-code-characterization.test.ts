/**
 * R3 characterization pin. The expectations below are LITERALS generated from
 * origin/main (commit faeb8d9) BEFORE any R3 code existed: for every response
 * an authority can send WITHOUT a `code`, the callback answer, the settlement
 * (reconcile DELETEs) and the revoke-cleanup verdict are exactly main's.
 *
 * This is the claude-profile (frozen backend, returns no code) "zero behaviour
 * change" pin, and the openai pin while its `requireCode` is false.
 */
import assert from "node:assert/strict";
import { test } from "node:test";

import { DEFAULT_CLEANUP_AUTHORITIES } from "../oauth-state-store.ts";
import * as provisioning from "../oauth-provisioning.ts";
import { createOAuthRouteHarness, mintIdToken } from "./support/oauth-route-harness.ts";

type Profile = "openai" | "claude";

/** Absent on main (a missing code was never fatal there); `requireCode` once R3 lands. */
const OAUTH_REQUIRE_CODE: Record<Profile, boolean> =
  (provisioning as { OAUTH_REQUIRE_CODE?: Record<Profile, boolean> }).OAUTH_REQUIRE_CODE
  ?? { openai: false, claude: false };
type Shape = { raw?: string; body?: unknown };

/** Every no-code body shape: empty, non-JSON, huge, legacy `{error}`, `{}`. */
const NO_CODE_SHAPES: Record<string, Shape> = {
  empty: { raw: "" },
  "non-JSON": { raw: "<html>Not found</html>" },
  huge: { raw: "x".repeat(1_000_000) },
  "legacy error": { body: { error: "Not found" } },
  "empty object": { body: {} },
};

/**
 * claude never honours codes (frozen backend, directory review): bodies that
 * DO carry a `code` must still get main's logic, byte for byte, including the
 * non-table ones a naive "has a code" check would trip on.
 */
const CLAUDE_CODED_SHAPES: Record<string, Shape> = {
  "code 404": { body: { code: 404 } },
  "code not-found": { body: { code: "not-found" } },
  "code null": { body: { code: null } },
  "table code (retry)": { body: { code: "OAUTH_SERVICE_UNAVAILABLE" } },
  "table code (reconnect)": { body: { code: "FIREBASE_TOKEN_EXPIRED" } },
  "table code (key not found)": { body: { code: "OAUTH_KEY_NOT_FOUND" } },
};
const shapesFor = (profile: Profile): Record<string, Shape> =>
  profile === "claude" ? { ...NO_CODE_SHAPES, ...CLAUDE_CODED_SHAPES } : NO_CODE_SHAPES;

const PROVISION_STATUSES = [400, 401, 403, 404, 405, 409, 410, 429, 500, 503] as const;

type ProvisionObserved = { status: number; body: Record<string, unknown>; posts: number; deletes: number };

async function observeProvision(
  t: Parameters<typeof createOAuthRouteHarness>[0],
  profile: Profile,
  status: number,
  shape: Shape,
): Promise<ProvisionObserved> {
  const h = await createOAuthRouteHarness(t, { profile });
  const { stateKey } = await h.startLogin();
  h.erp.postFaults.push({ kind: "status-before", status, ...shape });
  const failed = await h.callback(stateKey, await mintIdToken());
  assert.equal(h.erp.activeKeyIds().length, 0);
  return {
    status: failed.status,
    body: failed.body,
    posts: h.erp.requests.filter((r) => r.method === "POST").length,
    deletes: h.erp.requests.filter((r) => r.method === "DELETE").length,
  };
}

const CLEAN = (status: number): ProvisionObserved => ({
  status,
  body: { error: "Failed to provision API key", upstreamStatus: status },
  posts: 1,
  deletes: 0,
});
const RECONCILED = (status: number): ProvisionObserved => ({
  status: 502,
  body: { error: "Failed to provision API key", upstreamStatus: status },
  posts: 1,
  deletes: 1,
});

/** main's answer per authority status, identical for both profiles. */
const MAIN_PROVISION: Record<number, ProvisionObserved> = {
  400: CLEAN(400),
  401: CLEAN(401),
  403: CLEAN(403),
  404: RECONCILED(404),
  405: RECONCILED(405),
  409: RECONCILED(409),
  410: RECONCILED(410),
  429: CLEAN(429),
  500: RECONCILED(500),
  503: RECONCILED(503),
};

for (const profile of ["openai", "claude"] as const) {
  test(`${profile}: every no-code provisioning failure answers exactly as main did (requireCode=${OAUTH_REQUIRE_CODE[profile]})`, async (t) => {
    // Provisioning was already terminal for a code-less failure on main, so
    // `stop` (requireCode=true) coincides with it: this holds at either value.
    for (const status of PROVISION_STATUSES) {
      for (const [shapeName, shape] of Object.entries(shapesFor(profile))) {
        const observed = await observeProvision(t, profile, status, shape);
        assert.deepEqual(observed, MAIN_PROVISION[status], `${profile} ${status} ${shapeName}`);
      }
    }
  });
}

const REVOKE_STATUSES = [200, 204, 400, 401, 403, 404, 405, 409, 500, 503] as const;
/** main: `response.ok || response.status === 404`. */
const MAIN_REVOKE = (status: number): boolean => status < 300 || status === 404;

const OPENAI_BINDING = {
  uid: "firebase-user",
  keyId: "AbCdEfGhIjKlMnOpQrSt",
  accessProfile: "openai",
  oauthResource: "https://openai-mcp.frihet.io",
} as const;
const CLAUDE_BINDING = { ...OPENAI_BINDING, accessProfile: "claude", oauthResource: "https://claude-mcp.frihet.io" } as const;
const ENVS = {
  openai: {
    FRIHET_API_BASE: "https://api.frihet.io",
    FRIHET_OPENAI_MODE: "true",
    FRIHET_OAUTH_API_KEY: "test-service-secret-that-is-never-sent",
  },
  claude: {
    FRIHET_API_BASE: "https://api.frihet.io",
    FRIHET_OPENAI_MODE: "false",
    FRIHET_CLAUDE_MODE: "true",
    FRIHET_CLAUDE_OAUTH_API_KEY: "synthetic-claude-service-secret-at-least-32bytes",
  },
} as const;

for (const profile of ["openai", "claude"] as const) {
  test(`${profile}: keyId revocation cleanup keeps main's verdict for every no-code answer (requireCode=${OAUTH_REQUIRE_CODE[profile]})`, async (t) => {
    // The one deliberate R3 difference: with requireCode a code-less 404 is a
    // wrong route, not proof the key is gone. claude can never take it.
    if (profile === "claude") assert.equal(OAUTH_REQUIRE_CODE.claude, false);
    const expected = (status: number) => MAIN_REVOKE(status) && !(profile === "openai" && status === 404 && OAUTH_REQUIRE_CODE.openai);
    for (const status of REVOKE_STATUSES) {
      for (const [shapeName, shape] of Object.entries(shapesFor(profile))) {
        let calls = 0;
        t.mock.method(globalThis, "fetch", async () => {
          calls += 1;
          const init = { status: status === 204 ? 204 : status };
          if (status === 204) return new Response(null, init);
          return shape.raw !== undefined ? new Response(shape.raw, init) : Response.json(shape.body, init);
        });
        const verdict = await DEFAULT_CLEANUP_AUTHORITIES.revokeBackend(
          { OAUTH_KV: {} as KVNamespace, OAUTH_STATE: {} as DurableObjectNamespace, ...ENVS[profile] } as never,
          profile === "claude" ? CLAUDE_BINDING : OPENAI_BINDING,
        );
        assert.equal(verdict, expected(status), `${profile} revoke ${status} ${shapeName}`);
        assert.equal(calls, 1, "one DELETE, never an in-Worker retry");
        t.mock.restoreAll();
      }
    }
  });
}
