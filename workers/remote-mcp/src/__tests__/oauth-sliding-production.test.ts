/**
 * Drives the PRODUCTION `tokenExchangeCallback` of src/index.ts (through the
 * test-only loader, like claude-production-allowlist-gates.test.ts) for the
 * sliding-renewal behaviour: no replica of the callback is involved. The only
 * fakes are the DO/KV bindings and the ERP authority (globalThis.fetch).
 */
import assert from "node:assert/strict";
import { register } from "node:module";
import { before, test } from "node:test";

import { CLAUDE_ORIGIN } from "../oauth-profile.ts";
import { FRIHET_CONNECTOR_SCOPE, OPENAI_REVIEW_OAUTH_SCOPES } from "../../../../src/openai-review-oauth.ts";

const DAY_MS = 24 * 60 * 60 * 1000;
const UID = "claude-qa-allowed-user";
const GRANT_ID = "g".repeat(16);
const TOKEN_SECRET = "s".repeat(32);
const CREDENTIAL = `${UID}:${GRANT_ID}:${TOKEN_SECRET}`;
const KEY_ID = "AbCdEfGhIjKlMnOpQrSt";
const CORRELATION = "7fac6e06-e24c-4a74-9460-4e213b683f13";

type Handler = { fetch(request: Request, env: unknown, ctx: unknown): Promise<Response> };
type Callback = (options: Record<string, unknown>) => Promise<Record<string, unknown>> | Record<string, unknown>;
type Recorded = { tokenExchangeCallback?: Callback };

let production: { default: Handler };

before(async () => {
  register(new URL("./support/production-index-loader.mjs", import.meta.url));
  production = await import("../index.ts") as unknown as { default: Handler };
});

const sha256 = async (value: string) =>
  Array.from(new Uint8Array(await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value))))
    .map((byte) => byte.toString(16).padStart(2, "0")).join("");

const props = (keyRemainingMs: number) => ({
  apiKey: `fri_${"A".repeat(43)}`,
  keyId: KEY_ID,
  apiKeyExpiresAt: new Date(Date.now() + keyRemainingMs).toISOString(),
  correlationId: CORRELATION,
  locale: "es",
  userId: UID,
  email: "qa@example.com",
  emailVerified: true,
  accessProfile: "claude",
  authMethod: "oauth",
  oauthScope: FRIHET_CONNECTOR_SCOPE,
  oauthScopes: [...OPENAI_REVIEW_OAUTH_SCOPES],
  oauthIssuer: CLAUDE_ORIGIN,
  oauthResource: CLAUDE_ORIGIN,
  oauthAudience: `${CLAUDE_ORIGIN}/mcp`,
});

/** Builds the real guarded provider for one /token request and returns its callback. */
async function guardedCallback(
  grantType: "refresh_token" | "authorization_code",
  grant: { expiresAt?: number },
  begin: Record<string, unknown> = { outcome: "started", leaseId: CORRELATION },
): Promise<Callback> {
  const hash = await sha256(CREDENTIAL);
  let begins = 0;
  const env = {
    FRIHET_OPENAI_MODE: "false",
    FRIHET_CLAUDE_MODE: "true",
    FRIHET_API_BASE: "https://api.frihet.io/v1",
    COOKIE_ENCRYPTION_KEY: "k".repeat(64),
    FRIHET_CLAUDE_QA_UIDS: JSON.stringify([UID]),
    FRIHET_OAUTH_API_KEY: "o".repeat(40),
    FRIHET_CLAUDE_OAUTH_API_KEY: "c".repeat(40),
    OAUTH_KV: {
      get: async () => ({
        resource: CLAUDE_ORIGIN,
        ...(grantType === "refresh_token" ? { refreshTokenId: hash } : { authCodeId: hash }),
        ...grant,
      }),
    },
    OAUTH_STATE: {
      idFromName: (name: string) => name,
      get: () => ({
        fetch: async (url: string) => {
          const path = new URL(url).pathname;
          if (path === "/token-family/begin") {
            // First begin of a brand-new family is "missing" (code exchange).
            if (grantType === "authorization_code" && ++begins === 1) return Response.json({ outcome: "missing" });
            return Response.json(begin);
          }
          return new Response(null, { status: 204 });
        },
      }),
    },
  };
  const form = new URLSearchParams({
    grant_type: grantType, client_id: "synthetic-client", resource: `${CLAUDE_ORIGIN}/mcp`,
    ...(grantType === "refresh_token" ? { refresh_token: CREDENTIAL } : {
      code: CREDENTIAL, redirect_uri: "https://claude.ai/api/mcp/auth_callback", code_verifier: "v".repeat(64),
    }),
  });
  const response = await production.default.fetch(
    new Request(`${CLAUDE_ORIGIN}/token`, { method: "POST", body: form }),
    env,
    { waitUntil() {}, passThroughOnException() {} },
  );
  assert.equal(response.status, 204, "the recorder captured the production guarded provider");
  const recorded = (globalThis as unknown as { __recordedOAuthProviders: Recorded[] }).__recordedOAuthProviders;
  const callback = recorded[recorded.length - 1].tokenExchangeCallback;
  assert.ok(callback);
  return callback;
}

const exchangeOptions = (grantType: string, keyRemainingMs: number) => ({
  grantType,
  scope: [...OPENAI_REVIEW_OAUTH_SCOPES],
  requestedScope: [...OPENAI_REVIEW_OAUTH_SCOPES],
  props: props(keyRemainingMs),
  userId: UID,
});

type AuthorityCall = { url: string; method: string; body: Record<string, unknown>; secret: string };

function mockAuthority(
  context: { mock: { method: (o: object, n: string, f: unknown) => unknown } },
  answer: () => Promise<Response>,
): AuthorityCall[] {
  const calls: AuthorityCall[] = [];
  context.mock.method(globalThis, "fetch", async (url: unknown, init?: RequestInit) => {
    calls.push({
      url: String(url),
      method: String(init?.method),
      body: JSON.parse(String(init?.body)) as Record<string, unknown>,
      secret: String((init?.headers as Record<string, string>)["x-frihet-oauth-key"]),
    });
    return answer();
  });
  return calls;
}

const grantSecs = (days: number) => Math.floor((Date.now() + days * DAY_MS) / 1000);
const renewedBody = (days: number) => async () => Response.json({
  keyId: KEY_ID, expiresAt: new Date(Date.now() + days * DAY_MS).toISOString(),
});

test("production refresh near key expiry renews once, adopts the renewed expiry in BOTH props, never returns refreshTokenTTL", async (context) => {
  const calls = mockAuthority(context, renewedBody(30));
  const callback = await guardedCallback("refresh_token", { expiresAt: grantSecs(300) });
  const result = await callback(exchangeOptions("refresh_token", 20 * DAY_MS)) as {
    newProps: { apiKeyExpiresAt: string }; accessTokenProps: { apiKeyExpiresAt: string }; accessTokenTTL: number;
  };
  assert.equal(calls.length, 1);
  assert.equal(calls[0].method, "PATCH");
  assert.equal(calls[0].url, "https://europe-west1-gen-lang-client-0335716041.cloudfunctions.net/claudeOAuthApiKeyProvisioning");
  assert.equal(calls[0].secret, "c".repeat(40), "the Claude profile uses its own secret");
  assert.deepEqual(calls[0].body, { keyId: KEY_ID, uid: UID }, "exactly the contract request keys, correlation included in props only");
  const renewedMs = Date.parse(result.newProps.apiKeyExpiresAt);
  assert.ok(renewedMs - Date.now() > 29 * DAY_MS, "newProps carry the renewed expiry (kills 'drop renewed props')");
  assert.equal(result.accessTokenProps.apiKeyExpiresAt, result.newProps.apiKeyExpiresAt);
  assert.equal("refreshTokenTTL" in result, false, "library 0.3.0 answers invalid_request otherwise");
  assert.ok(result.accessTokenTTL <= 3600 && result.accessTokenTTL >= 1);
});

for (const [label, keyRemainingDays, grant] of [
  ["the key still has more than 29 days", 29.5, { expiresAt: grantSecs(300) }],
  ["the grant cannot cover a full sliding window", 20, { expiresAt: grantSecs(20) }],
  ["the grant expiry is unknown", 20, {}],
] as const) {
  test(`production refresh does NOT call the authority when ${label}`, async (context) => {
    const calls = mockAuthority(context, renewedBody(30));
    const callback = await guardedCallback("refresh_token", grant);
    const options = exchangeOptions("refresh_token", keyRemainingDays * DAY_MS);
    const result = await callback(options) as { newProps: { apiKeyExpiresAt: string } };
    assert.equal(calls.length, 0);
    assert.equal(result.newProps.apiKeyExpiresAt, options.props.apiKeyExpiresAt, "props untouched");
  });
}

for (const [label, answer, expectLog] of [
  ["a 500", async () => new Response("boom", { status: 500 }), /"status":500/u],
  ["a 405 (Worker shipped before the ERP)", async () => new Response("no", { status: 405 }), /"status":405/u],
  ["a 401 (secret mismatch)", async () => new Response("no", { status: 401 }), /"status":401/u],
  ["a timeout", async () => { throw new DOMException("t", "TimeoutError"); }, /"reason":"TimeoutError"/u],
  ["an unparseable 200", async () => new Response("<html>", { status: 200 }), /"reason":"SyntaxError"/u],
] as const) {
  test(`production refresh survives ${label}: current props returned, no throw, observable log without secrets`, async (context) => {
    const logged = context.mock.method(console, "error", () => {});
    const calls = mockAuthority(context, answer);
    const callback = await guardedCallback("refresh_token", { expiresAt: grantSecs(300) });
    const options = exchangeOptions("refresh_token", 20 * DAY_MS);
    const result = await callback(options) as { newProps: { apiKeyExpiresAt: string } };
    assert.equal(calls.length, 1);
    assert.equal(result.newProps.apiKeyExpiresAt, options.props.apiKeyExpiresAt);
    assert.equal("refreshTokenTTL" in result, false);
    const lines = logged.mock.calls.map((call) => String(call.arguments[0])).filter((line) => line.includes("oauth-renewal"));
    assert.equal(lines.length, 1, lines.join("\n"));
    assert.match(lines[0], /"outcome":"failed"/u);
    assert.match(lines[0], expectLog);
    assert.ok(!lines[0].includes(KEY_ID) && !lines[0].includes("c".repeat(40)) && !lines[0].includes("fri_"), "no key id, secret or credential");
  });
}

test("production code exchange pins the grant to the 365-day cap and never calls the authority", async (context) => {
  const calls = mockAuthority(context, renewedBody(30));
  const callback = await guardedCallback("authorization_code", {});
  const result = await callback(exchangeOptions("authorization_code", 30 * DAY_MS - 5 * 60_000)) as { refreshTokenTTL?: number };
  assert.equal(result.refreshTokenTTL, 365 * 24 * 60 * 60, "kills 'no/short refreshTokenTTL at code exchange'");
  assert.equal(calls.length, 0);
});

test("production replayed refresh is rejected before any renewal", async (context) => {
  const calls = mockAuthority(context, renewedBody(30));
  const callback = await guardedCallback("refresh_token", { expiresAt: grantSecs(300) }, { outcome: "replay" });
  await assert.rejects(async () => callback(exchangeOptions("refresh_token", 20 * DAY_MS)));
  assert.equal(calls.length, 0, "a replay never reaches the authority");
});
