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

/** `sliding: null` = OAUTH_SLIDING_RENEWAL absent from env; omitted = "true". */
type GuardedOptions = { sliding?: string | null; doPaths?: string[] };

function tokenEnv(
  grantType: "refresh_token" | "authorization_code",
  grant: { expiresAt?: number },
  hash: string,
  begin: Record<string, unknown>,
  { sliding = "true", doPaths = [] }: GuardedOptions,
) {
  let begins = 0;
  return {
    ...(sliding === null ? {} : { OAUTH_SLIDING_RENEWAL: sliding }),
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
          doPaths.push(path);
          if (path === "/token-family/revoke") return Response.json({ outcome: "revoked" });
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
}

function tokenRequest(grantType: "refresh_token" | "authorization_code"): Request {
  const form = new URLSearchParams({
    grant_type: grantType, client_id: "synthetic-client", resource: `${CLAUDE_ORIGIN}/mcp`,
    ...(grantType === "refresh_token" ? { refresh_token: CREDENTIAL } : {
      code: CREDENTIAL, redirect_uri: "https://claude.ai/api/mcp/auth_callback", code_verifier: "v".repeat(64),
    }),
  });
  return new Request(`${CLAUDE_ORIGIN}/token`, { method: "POST", body: form });
}

/** Builds the real guarded provider for one /token request and returns its callback. */
async function guardedCallback(
  grantType: "refresh_token" | "authorization_code",
  grant: { expiresAt?: number },
  begin: Record<string, unknown> = { outcome: "started", leaseId: CORRELATION },
  guarded: GuardedOptions = {},
): Promise<Callback> {
  const env = tokenEnv(grantType, grant, await sha256(CREDENTIAL), begin, guarded);
  const response = await production.default.fetch(
    tokenRequest(grantType),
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
  test(`production refresh survives ${label}: current key kept, 24 h back-off persisted, no throw, observable log without secrets`, async (context) => {
    const now = Date.now();
    context.mock.method(Date, "now", () => now);
    const logged = context.mock.method(console, "error", () => {});
    const calls = mockAuthority(context, answer);
    const callback = await guardedCallback("refresh_token", { expiresAt: grantSecs(300) });
    const options = exchangeOptions("refresh_token", 20 * DAY_MS);
    const result = await callback(options) as {
      newProps: { apiKeyExpiresAt: string; renewalBackoffUntil?: number };
      accessTokenProps: { renewalBackoffUntil?: number };
    };
    assert.equal(calls.length, 1);
    assert.equal(result.newProps.apiKeyExpiresAt, options.props.apiKeyExpiresAt);
    assert.equal(result.newProps.renewalBackoffUntil, now + DAY_MS, "transient: retry in 24 h, not on the next refresh");
    assert.equal(result.accessTokenProps.renewalBackoffUntil, result.newProps.renewalBackoffUntil);
    assert.equal("refreshTokenTTL" in result, false);
    const lines = logged.mock.calls.map((call) => String(call.arguments[0])).filter((line) => line.includes("oauth-renewal"));
    assert.equal(lines.length, 1, lines.join("\n"));
    assert.match(lines[0], /"outcome":"transient"/u);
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

test("production refresh: a 404 rejection backs off for the rest of that key's life", async (context) => {
  context.mock.method(console, "error", () => {});
  const calls = mockAuthority(context, async () => Response.json({ code: "OAUTH_KEY_NOT_FOUND" }, { status: 404 }));
  const callback = await guardedCallback("refresh_token", { expiresAt: grantSecs(300) });
  const options = exchangeOptions("refresh_token", 20 * DAY_MS);
  const result = await callback(options) as { newProps: { apiKeyExpiresAt: string; renewalBackoffUntil?: number } };
  assert.equal(calls.length, 1);
  assert.equal(result.newProps.renewalBackoffUntil, Date.parse(options.props.apiKeyExpiresAt));
});

/** Runs one /token refresh through the production entry point with `callback` driving the guarded provider. */
async function refreshThroughWorker(
  options: ReturnType<typeof exchangeOptions>,
  guarded: GuardedOptions,
): Promise<{ response: Response; threw: unknown; revokedInCallback: boolean }> {
  const env = tokenEnv("refresh_token", { expiresAt: grantSecs(300) }, await sha256(CREDENTIAL), { outcome: "started", leaseId: CORRELATION }, guarded);
  const hooks = globalThis as unknown as { __recordedOAuthProviderFetch?: (recorded: Recorded) => Promise<Response> };
  let threw: unknown;
  let revokedInCallback = false;
  hooks.__recordedOAuthProviderFetch = async (recorded) => {
    try {
      await recorded.tokenExchangeCallback!(options);
    } catch (error) {
      threw = error;
      throw error;
    } finally {
      revokedInCallback = guarded.doPaths?.includes("/token-family/revoke") ?? false;
    }
    return new Response(null, { status: 204 });
  };
  try {
    const response = await production.default.fetch(tokenRequest("refresh_token"), env, { waitUntil() {}, passThroughOnException() {} });
    return { response, threw, revokedInCallback };
  } finally {
    delete hooks.__recordedOAuthProviderFetch;
  }
}

for (const sliding of ["true", " TRUE "]) {
  test(`LOW-5 (flag ${JSON.stringify(sliding)}): a 409 \`reconnect\` from the ERP revokes the token family on that refresh`, async (context) => {
    context.mock.method(console, "error", () => {});
    const calls = mockAuthority(context, async () => Response.json({ code: "OAUTH_KEY_NOT_RENEWABLE" }, { status: 409 }));
    const doPaths: string[] = [];
    const { response, threw, revokedInCallback } = await refreshThroughWorker(exchangeOptions("refresh_token", 20 * DAY_MS), { sliding, doPaths });
    assert.equal(calls.length, 1, "exactly one PATCH");
    assert.ok(threw instanceof Error, "the callback throws after reserve");
    assert.equal(revokedInCallback, false, "the callback itself does not revoke: settleThrown does, with the lease");
    assert.ok(doPaths.indexOf("/token-family/begin") >= 0, "the lease was held");
    assert.ok(doPaths.indexOf("/token-family/revoke") > doPaths.indexOf("/token-family/begin"), "then the family is tombstoned");
    assert.equal(response.status, 400);
    assert.deepEqual(await response.json(), {
      error: "invalid_grant",
      error_description: "OAuth token rotation failed closed; reconnect Frihet.",
    });
  });
}

test("LOW-5: other definitive answers (404, foreign keyId) and transient ones never revoke the family", async (context) => {
  context.mock.method(console, "error", () => {});
  for (const answer of [
    async () => Response.json({ code: "OAUTH_KEY_NOT_FOUND" }, { status: 404 }),
    async () => Response.json({ keyId: "ZzZzZzZzZzZzZzZzZzZz", expiresAt: new Date(Date.now() + 30 * DAY_MS).toISOString() }),
    async () => new Response("x", { status: 503 }),
  ]) {
    const calls = mockAuthority(context, answer);
    const doPaths: string[] = [];
    const { response, threw, revokedInCallback } = await refreshThroughWorker(exchangeOptions("refresh_token", 20 * DAY_MS), { doPaths });
    assert.equal(calls.length, 1);
    assert.equal(threw, undefined, "the callback returns normally");
    assert.equal(revokedInCallback, false, "the renewal itself revokes nothing");
    // The fake provider then answers 204, which settle() refuses as a token
    // response (fail closed); that later revoke is the harness, not renewal.
    await response.body?.cancel();
    context.mock.restoreAll();
  }
});

test("production refresh honours a persisted back-off: no PATCH, props untouched", async (context) => {
  const calls = mockAuthority(context, renewedBody(30));
  const callback = await guardedCallback("refresh_token", { expiresAt: grantSecs(300) });
  const options = exchangeOptions("refresh_token", 20 * DAY_MS);
  const backedOff = { ...options, props: { ...options.props, renewalBackoffUntil: Date.now() + DAY_MS } };
  const result = await callback(backedOff) as { newProps: Record<string, unknown> };
  assert.equal(calls.length, 0);
  assert.deepEqual(result.newProps, backedOff.props);
});

for (const sliding of [null, "false", "0", "yes", "drain", " Drain "]) {
  test(`flag ${String(sliding)} (OFF or drain): refresh never calls the authority and code exchange keeps the key-bound grant`, async (context) => {
    const calls = mockAuthority(context, renewedBody(30));
    const refresh = await guardedCallback("refresh_token", { expiresAt: grantSecs(300) }, undefined, { sliding });
    const options = exchangeOptions("refresh_token", 20 * DAY_MS);
    const result = await refresh(options) as { newProps: Record<string, unknown>; accessTokenTTL: number };
    assert.equal(calls.length, 0, "no PATCH with the flag off or drain");
    assert.deepEqual(result.newProps, options.props, "props byte-identical: no back-off field");
    assert.equal("refreshTokenTTL" in result, false);

    const code = await guardedCallback("authorization_code", {}, undefined, { sliding });
    const keyRemainingMs = 30 * DAY_MS - 5 * 60_000;
    const exchanged = await code(exchangeOptions("authorization_code", keyRemainingMs)) as { refreshTokenTTL?: number };
    const expected = Math.floor(keyRemainingMs / 1000) - 60;
    assert.ok(
      exchanged.refreshTokenTTL !== undefined && Math.abs(exchanged.refreshTokenTTL - expected) <= 1,
      `main lifetime: grant ends with its key (${exchanged.refreshTokenTTL} vs ${expected})`,
    );
    assert.equal(calls.length, 0);
  });
}

// MEDIUM-1(a): the cleanup runs in EVERY mode, so a rollback can never leave a
// grant made while ON (365-day KV lifetime) refreshable-but-dead and uncleaned.
for (const sliding of ["true", "drain", "false", null]) {
  test(`expired key, flag ${sliding ?? "absent"}: the refresh is refused before reserve and the family is tombstoned for cleanup`, async (context) => {
    const calls = mockAuthority(context, renewedBody(30));
    const doPaths: string[] = [];
    const callback = await guardedCallback("refresh_token", { expiresAt: grantSecs(300) }, undefined, { sliding, doPaths });
    doPaths.length = 0;
    await assert.rejects(async () => callback(exchangeOptions("refresh_token", 30_000)), /credential lifetime is invalid/u);
    assert.equal(calls.length, 0, "never renews a dead key");
    assert.equal(doPaths.includes("/token-family/begin"), false, "no lease");
    assert.equal(doPaths.includes("/token-family/revoke"), true);
  });
}

for (const sliding of ["true", "drain", null]) {
  test(`LOW-3: once the key has expired the client gets a clean 400 invalid_grant re-auth signal (flag ${sliding ?? "absent"})`, async (context) => {
    mockAuthority(context, renewedBody(30));
    const doPaths: string[] = [];
    const env = tokenEnv("refresh_token", { expiresAt: grantSecs(300) }, await sha256(CREDENTIAL), { outcome: "started", leaseId: CORRELATION }, { sliding, doPaths });
    const hooks = globalThis as unknown as { __recordedOAuthProviderFetch?: (options: Recorded) => Promise<Response> };
    hooks.__recordedOAuthProviderFetch = async (options) => {
      await options.tokenExchangeCallback!(exchangeOptions("refresh_token", 30_000));
      return new Response(null, { status: 204 });
    };
    try {
      const response = await production.default.fetch(tokenRequest("refresh_token"), env, { waitUntil() {}, passThroughOnException() {} });
      assert.equal(response.status, 400, "never a 5xx that clients retry in a loop");
      assert.deepEqual(await response.json(), {
        error: "invalid_grant",
        error_description: "OAuth token rotation failed closed; reconnect Frihet.",
      });
      assert.equal(response.headers.get("Cache-Control"), "no-store");
      assert.equal(doPaths.includes("/token-family/revoke"), true, "every mode cleans up");
    } finally {
      delete hooks.__recordedOAuthProviderFetch;
    }
  });
}

test("pre-flag connection: a grant that ends with its key is never renewed, and dies at its original horizon with the same re-auth signal", async (context) => {
  // A grant made with the flag OFF expires ~60 s before its key (main's
  // refreshTokenTTL = key lifetime). Turning the flag on does not extend it:
  // the gate needs the grant to cover 31 days. The user reconnects once, within
  // 30 days of their original connection, and the NEW grant is renewable.
  const calls = mockAuthority(context, renewedBody(30));
  for (const keyRemainingDays of [20, 5, 1]) {
    const callback = await guardedCallback("refresh_token", { expiresAt: grantSecs(keyRemainingDays) - 60 });
    const options = exchangeOptions("refresh_token", keyRemainingDays * DAY_MS);
    const result = await callback(options) as { newProps: Record<string, unknown> };
    assert.deepEqual(result.newProps, options.props, `${keyRemainingDays} d left: no renewal, no back-off`);
  }
  assert.equal(calls.length, 0);
});
