/**
 * #336 step 2: the full profile (mcp.frihet.io) provisions OAuth API keys
 * through its own ERP authority, `fullOAuthApiKeyProvisioning`, with its own
 * credential binding, and only while full-oauth-release-contract.json is
 * `ready`. The checked-in contract is `hold`, so production is unchanged; the
 * ready path runs here on a test-only fixture handed to createAuthHandler.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { register } from "node:module";
import { test, type TestContext } from "node:test";

import {
  CLAUDE_OAUTH_API_KEY_PROVISIONING_URL,
  FULL_OAUTH_API_KEY_PROVISIONING_URL,
  OAUTH_API_KEY_PROVISIONING_URL,
  resolveOAuthApiKeyUrl,
} from "../api-url.ts";
import { authHandler, createAuthHandler, guardFullTokenRequest, OAUTH_FULL_TOKEN_MAX_BODY_BYTES } from "../auth-handler.ts";
import {
  FULL_OAUTH_CREDENTIAL_NAME,
  FULL_OAUTH_PROVISIONING_CONTRACT,
  isFullOAuthReleaseReady,
  OAUTH_AUTHORITY_CODES,
  resolveOAuthServiceSecret,
} from "../oauth-provisioning.ts";
import { OAuthStateStore, storeOAuthState } from "../oauth-state-store.ts";
import {
  FakeDurableObjectNamespace,
  FakeErpAuthority,
  FakeKv,
  FIREBASE_PROJECT_ID,
  firebasePublicJwks,
  mintIdToken,
  USER_ID,
} from "./support/oauth-route-harness.ts";

const FULL_URL =
  "https://europe-west1-gen-lang-client-0335716041.cloudfunctions.net/fullOAuthApiKeyProvisioning";
const FULL_SECRET = "full-route-test-service-secret-0123456789abcdef";
const OPENAI_SECRET = "openai-route-test-service-secret-0123456789abcdef";
const CLAUDE_SECRET = "claude-route-test-service-secret-0123456789abcdef";
const REDIRECT_URI = "https://client.example/oauth/callback";

const checkedIn = JSON.parse(
  readFileSync(new URL("../../full-oauth-release-contract.json", import.meta.url), "utf8"),
) as Record<string, unknown>;

/** Test-only: what step 3 is expected to check in. Never production config. */
const READY_FIXTURE = Object.freeze({
  schemaVersion: 1,
  status: "ready",
  reason: "test-fixture",
  accessProfile: "full",
  oauthResource: "https://mcp.frihet.io",
  authorityUrl: FULL_URL,
  credentialName: "FRIHET_FULL_OAUTH_API_KEY",
  sharedOpenAiCredentialAllowed: false,
});

// ---------------------------------------------------------------------------
// Contract mirror
// ---------------------------------------------------------------------------

test("Full contract mirrors ERP FULL_OAUTH_PROVISIONING_CONTRACT byte for byte", () => {
  // ERP functions/src/oauthApiKey.ts @ origin/main f89a5c973e6aa388916169e47027508b39bdcf7e.
  assert.deepEqual(FULL_OAUTH_PROVISIONING_CONTRACT, {
    contractVersion: "2026-11-21",
    accessProfile: "full",
    oauthResource: "https://mcp.frihet.io",
    authorityUrl: FULL_URL,
    permissions: ["read", "write"],
    candidateLifetimeDays: 30,
    correlationNamespace: "full-",
  });
  assert.equal(FULL_OAUTH_API_KEY_PROVISIONING_URL, FULL_URL);
  assert.equal(FULL_OAUTH_PROVISIONING_CONTRACT.authorityUrl, FULL_OAUTH_API_KEY_PROVISIONING_URL);
  // ERP fullOAuthApiKeyProvisioning.ts binds runWith({ secrets: ['FRIHET_FULL_OAUTH_API_KEY'] }).
  assert.equal(FULL_OAUTH_CREDENTIAL_NAME, "FRIHET_FULL_OAUTH_API_KEY");
});

test("the Worker code table holds exactly the ERP OAUTH_API_KEY_ERROR_CODES", () => {
  // ERP functions/src/oauthApiKey.ts OAUTH_API_KEY_ERROR_CODES @ origin/main f89a5c97, in its order.
  const erpCodes = [
    "OAUTH_METHOD_NOT_ALLOWED", "OAUTH_SERVICE_UNAVAILABLE", "OAUTH_SERVICE_UNAUTHORIZED",
    "FIREBASE_TOKEN_REQUIRED", "FIREBASE_TOKEN_INVALID", "FIREBASE_TOKEN_REVOKED", "FIREBASE_TOKEN_EXPIRED",
    "FIREBASE_USER_DISABLED", "FIREBASE_USER_UNAVAILABLE", "FIREBASE_AUTH_UNAVAILABLE",
    "OAUTH_REQUEST_INVALID", "OAUTH_USER_BINDING_MISMATCH", "OAUTH_CORRELATION_INVALID",
    "OAUTH_REVOCATION_REQUEST_INVALID", "OAUTH_RENEWAL_REQUEST_INVALID", "OAUTH_CORRELATION_CONSUMED",
    "CLAUDE_QA_UNAVAILABLE", "CLAUDE_QA_UNAUTHORIZED", "FULL_OAUTH_EMAIL_UNVERIFIED",
    "OAUTH_KEY_NOT_FOUND", "OAUTH_KEY_NOT_RENEWABLE",
    "OAUTH_PROVISION_FAILED", "OAUTH_REVOKE_FAILED", "OAUTH_RENEW_FAILED",
  ];
  assert.deepEqual(Object.keys(OAUTH_AUTHORITY_CODES).sort(), [...erpCodes].sort());
});

// ---------------------------------------------------------------------------
// Authority URL and credential binding
// ---------------------------------------------------------------------------

test("resolveOAuthApiKeyUrl('full') is the dedicated Full authority, never OpenAI's or Claude's", () => {
  for (const base of [undefined, "", "https://api.frihet.io", "https://api.frihet.io/v1"]) {
    const url = resolveOAuthApiKeyUrl(base, "full");
    assert.equal(url, FULL_URL);
    assert.notEqual(url, OAUTH_API_KEY_PROVISIONING_URL);
    assert.notEqual(url, CLAUDE_OAUTH_API_KEY_PROVISIONING_URL);
  }
  // FRIHET_API_BASE is still validated, and never selects the destination.
  assert.throws(() => resolveOAuthApiKeyUrl("https://evil.example/v1", "full"), /not trusted/u);
});

test("the Full credential is its own binding: missing, short or shared fails closed, never falls back", () => {
  const full = "f".repeat(32);
  assert.equal(resolveOAuthServiceSecret({ FRIHET_FULL_OAUTH_API_KEY: full }, "full"), full);
  assert.equal(resolveOAuthServiceSecret({
    FRIHET_OAUTH_API_KEY: OPENAI_SECRET,
    FRIHET_CLAUDE_OAUTH_API_KEY: CLAUDE_SECRET,
    FRIHET_FULL_OAUTH_API_KEY: full,
  }, "full"), full);
  for (const env of [
    {},
    { FRIHET_OAUTH_API_KEY: OPENAI_SECRET },
    { FRIHET_CLAUDE_OAUTH_API_KEY: CLAUDE_SECRET },
    { FRIHET_OAUTH_API_KEY: OPENAI_SECRET, FRIHET_FULL_OAUTH_API_KEY: "short" },
    { FRIHET_FULL_OAUTH_API_KEY: `${full}\n` },
  ]) {
    assert.throws(() => resolveOAuthServiceSecret(env, "full"), /not configured/u, JSON.stringify(Object.keys(env)));
  }
  // sharedOpenAiCredentialAllowed: false, and no Claude reuse either.
  assert.throws(() => resolveOAuthServiceSecret({
    FRIHET_OAUTH_API_KEY: OPENAI_SECRET,
    FRIHET_FULL_OAUTH_API_KEY: OPENAI_SECRET,
  }, "full"), /must be separate from OpenAI and Claude/u);
  assert.throws(() => resolveOAuthServiceSecret({
    FRIHET_CLAUDE_OAUTH_API_KEY: CLAUDE_SECRET,
    FRIHET_FULL_OAUTH_API_KEY: CLAUDE_SECRET,
  }, "full"), /must be separate from OpenAI and Claude/u);
});

// ---------------------------------------------------------------------------
// Release gate
// ---------------------------------------------------------------------------

test("the checked-in release contract is hold, so the Worker's Full gate is closed", () => {
  assert.equal(checkedIn.status, "hold");
  assert.equal(checkedIn.sharedOpenAiCredentialAllowed, false);
  assert.equal(isFullOAuthReleaseReady(checkedIn), false);
  assert.equal(isFullOAuthReleaseReady(READY_FIXTURE), true);
});

test("the Full gate opens only for this exact authority and credential", () => {
  const mutations: Array<Record<string, unknown>> = [
    { status: "hold" },
    { status: "READY" },
    { schemaVersion: 2 },
    { accessProfile: "openai" },
    { oauthResource: "https://openai-mcp.frihet.io" },
    { authorityUrl: OAUTH_API_KEY_PROVISIONING_URL },
    { authorityUrl: CLAUDE_OAUTH_API_KEY_PROVISIONING_URL },
    // The release-workflow test's ready fixture: valid for the workflow, not this source.
    { authorityUrl: "https://api.frihet.io/oauth/full/provision" },
    { authorityUrl: `${FULL_URL}/` },
    { authorityUrl: null },
    { credentialName: "FRIHET_OAUTH_API_KEY" },
    { credentialName: "FRIHET_CLAUDE_OAUTH_API_KEY" },
    { credentialName: null },
    { sharedOpenAiCredentialAllowed: true },
    { sharedOpenAiCredentialAllowed: undefined },
    { sharedOpenAiCredentialAllowed: "false" },
  ];
  for (const mutation of mutations) {
    assert.equal(isFullOAuthReleaseReady({ ...READY_FIXTURE, ...mutation }), false, JSON.stringify(mutation));
  }
  for (const value of [undefined, null, "ready", [], [READY_FIXTURE], 1]) {
    assert.equal(isFullOAuthReleaseReady(value), false, JSON.stringify(value));
  }
});

// ---------------------------------------------------------------------------
// Routes
// ---------------------------------------------------------------------------

type Completion = { request: { scope: string[] }; userId: string; scope: string[]; props: Record<string, unknown> };

async function fullHost(t: TestContext, envOverrides: Record<string, unknown> = {}) {
  const events: string[] = [];
  const logs: string[] = [];
  t.mock.method(console, "error", (...args: unknown[]) => {
    logs.push(args.map(String).join(" "));
  });
  t.mock.method(console, "log", () => undefined);
  const erp = new FakeErpAuthority(events, FULL_URL, FULL_SECRET);
  t.mock.method(globalThis, "fetch", erp.fetch);
  const kv = new FakeKv();
  kv.values.set("firebase-public-keys", await firebasePublicJwks());
  const completions: Completion[] = [];
  const env: Record<string, unknown> = {
    OAUTH_KV: kv,
    FIREBASE_PROJECT_ID,
    FRIHET_OPENAI_MODE: "false",
    FRIHET_TOOL_MODE: "grouped",
    FRIHET_OAUTH_API_KEY: OPENAI_SECRET,
    FRIHET_FULL_OAUTH_API_KEY: FULL_SECRET,
    OAUTH_PROVIDER: {
      async parseAuthRequest(request: Request) {
        const params = new URL(request.url).searchParams;
        return {
          responseType: "code",
          clientId: params.get("client_id") ?? "",
          redirectUri: params.get("redirect_uri") ?? "",
          scope: (params.get("scope") ?? "").split(" ").filter(Boolean),
          state: params.get("state") ?? "",
          codeChallenge: params.get("code_challenge") ?? "",
          codeChallengeMethod: "S256",
        };
      },
      async lookupClient(clientId: string) {
        return { clientId, clientName: "Synthetic client", redirectUris: [REDIRECT_URI] };
      },
      async listUserGrants() {
        return { items: [], cursor: undefined };
      },
      async completeAuthorization(options: Completion) {
        completions.push(options);
        return { redirectTo: `${REDIRECT_URI}?code=${options.userId}:grant0123456789ab:secret&state=s` };
      },
      async revokeGrant() {},
    },
    ...envOverrides,
  };
  for (const [key, value] of Object.entries(envOverrides)) {
    if (value === undefined) delete env[key];
  }
  env.OAUTH_STATE = new FakeDurableObjectNamespace(
    env,
    events,
    (state, storeEnv) => new OAuthStateStore(state as unknown as DurableObjectState, storeEnv as never),
  );
  const ready = createAuthHandler(READY_FIXTURE);

  async function authorize(handler: { fetch: typeof authHandler.fetch }, scope: string): Promise<Response> {
    const query = new URLSearchParams({
      response_type: "code",
      client_id: "synthetic-client",
      redirect_uri: REDIRECT_URI,
      scope,
      state: "s",
      code_challenge: "c".repeat(43),
      code_challenge_method: "S256",
    });
    return handler.fetch(new Request(`https://mcp.frihet.io/authorize?${query}`), env as unknown as Env);
  }

  async function login(handler = ready, scope = "read write"): Promise<string> {
    const page = await authorize(handler, scope);
    assert.equal(page.status, 200);
    const match = /<script type="application\/json" id="server-data">(.*?)<\\?\/script>/su.exec(await page.text());
    assert.ok(match, "login page must embed its server data");
    return (JSON.parse(match[1]!) as { stateKey: string }).stateKey;
  }

  async function callback(handler: { fetch: typeof authHandler.fetch }, stateKey: string, idToken: string) {
    const response = await handler.fetch(new Request("https://mcp.frihet.io/callback", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ stateKey, idToken, locale: "es" }),
    }), env as unknown as Env);
    return { status: response.status, body: await response.json() as Record<string, unknown> };
  }

  return { env, erp, events, logs, completions, ready, authorize, login, callback };
}

test("hold (checked-in contract): the Full routes refuse with zero authority traffic, even with the Full binding set", async (t) => {
  const h = await fullHost(t);
  for (const handler of [authHandler, createAuthHandler(checkedIn)]) {
    const page = await h.authorize(handler, "read write");
    assert.equal(page.status, 503);
    assert.equal((await page.json() as Record<string, unknown>).error, "temporarily_unavailable");
    const result = await h.callback(handler, crypto.randomUUID(), await mintIdToken());
    assert.equal(result.status, 503);
    assert.equal(result.body.error, "temporarily_unavailable");
  }
  assert.equal(h.erp.requests.length, 0);
  assert.deepEqual(h.events, [], "no state is stored or reserved while on hold");
});

test("ready (test fixture): a Full login provisions through the Full authority with the Full credential", async (t) => {
  const h = await fullHost(t);
  const stateKey = await h.login();
  const result = await h.callback(h.ready, stateKey, await mintIdToken());
  assert.equal(result.status, 200, JSON.stringify(result.body));
  assert.match(String(result.body.redirectTo), /^https:\/\/client\.example\/oauth\/callback\?code=/u);
  // FakeErpAuthority asserts URL === FULL_URL and x-frihet-oauth-key === FULL_SECRET on every call.
  assert.deepEqual(h.erp.requests.map((r) => r.method), ["POST"]);
  assert.deepEqual(Object.keys(h.erp.requests[0]!.body).sort(), ["correlationId", "uid"]);
  assert.equal(h.erp.requests[0]!.body.uid, USER_ID);
  assert.equal(h.erp.activeKeyIds().length, 1);
  assert.equal(h.completions.length, 1);
  const { props, scope } = h.completions[0]!;
  assert.deepEqual(scope, ["read", "write"]);
  assert.equal(props.accessProfile, "full");
  assert.equal(props.oauthResource, "https://mcp.frihet.io");
  assert.equal(props.apiKey, h.erp.issuedApiKeys()[0]);
  assert.equal(props.keyId, h.erp.activeKeyIds()[0]);
});

test("ready (test fixture): an unknown Full attempt is reconciled at the Full authority before a retry may send", async (t) => {
  const h = await fullHost(t);
  const stateKey = await h.login();
  // The key is minted but the response is lost, and the inline reconcile fails too.
  h.erp.postFaults.push({ kind: "lost-after" });
  h.erp.deleteFaults.push({ kind: "network" });
  const lost = await h.callback(h.ready, stateKey, await mintIdToken());
  assert.equal(lost.status, 502);
  assert.equal(h.erp.activeKeyIds().length, 1, "the orphan key is still live");
  const retried = await h.callback(h.ready, stateKey, await mintIdToken());
  assert.equal(retried.status, 200, JSON.stringify(retried.body));
  const [firstPost, failedDelete, reconcile, secondPost] = h.erp.requests;
  assert.deepEqual(h.erp.requests.map((r) => r.method), ["POST", "DELETE", "DELETE", "POST"]);
  assert.equal(failedDelete!.body.correlationId, firstPost!.body.correlationId);
  assert.equal(reconcile!.body.correlationId, firstPost!.body.correlationId);
  assert.notEqual(secondPost!.body.correlationId, firstPost!.body.correlationId);
  assert.equal(h.erp.activeKeyIds().length, 1, "one authorization, one live key");
  assert.equal(h.completions[0]!.props.keyId, h.erp.activeKeyIds()[0]);
});

test("ready (test fixture): a request narrower than read+write is refused before state or provisioning", async (t) => {
  const h = await fullHost(t);
  for (const scope of ["read", "write", "", "read read", "read write admin"]) {
    const page = await h.authorize(h.ready, scope);
    assert.equal(page.status, 400, `scope=${scope}`);
    const body = await page.json() as Record<string, unknown>;
    assert.equal(body.error, "invalid_scope");
    assert.match(String(body.error_description), /No permissions have been granted/u);
  }
  assert.deepEqual(h.events, [], "no state stored");
  assert.equal(h.erp.requests.length, 0);
});

test("ready (test fixture): /callback re-checks the stored scope before any provisioning", async (t) => {
  const h = await fullHost(t);
  // /authorize never stores these, so the state is written directly.
  for (const scope of [["read"], ["read", "write", "admin"]]) {
    const stateKey = crypto.randomUUID();
    await storeOAuthState(h.env.OAUTH_STATE as never, stateKey, JSON.stringify({
      responseType: "code", clientId: "synthetic-client", redirectUri: REDIRECT_URI, scope, state: "s",
    }));
    const result = await h.callback(h.ready, stateKey, await mintIdToken());
    assert.equal(result.status, 400, JSON.stringify(scope));
    assert.equal(result.body.error, "invalid_scope");
  }
  assert.equal(h.erp.requests.length, 0);
  assert.equal(h.completions.length, 0);
});

test("H1(a): ready /authorize refuses code_challenge_method=S256 when code_challenge is omitted or malformed", async (t) => {
  const h = await fullHost(t);
  for (const challenge of [undefined, "", "short", "c".repeat(42), "c".repeat(44), `${"c".repeat(42)}=`]) {
    const query = new URLSearchParams({
      response_type: "code",
      client_id: "synthetic-client",
      redirect_uri: REDIRECT_URI,
      scope: "read write",
      state: "s",
      code_challenge_method: "S256",
    });
    if (challenge !== undefined) query.set("code_challenge", challenge);
    const response = await h.ready.fetch(new Request(`https://mcp.frihet.io/authorize?${query}`), h.env as unknown as Env);
    assert.equal(response.status, 400, `challenge=${String(challenge)}`);
    assert.equal((await response.json() as Record<string, unknown>).error, "invalid_request");
  }
  assert.deepEqual(h.events, [], "no state stored");
  assert.equal(h.erp.requests.length, 0);
});

test("H1(b): ready /authorize refuses lowercase s256 or non-S256 code_challenge_method", async (t) => {
  const h = await fullHost(t);
  for (const method of ["s256", "plain", "PLAIN", "S512", ""]) {
    const query = new URLSearchParams({
      response_type: "code",
      client_id: "synthetic-client",
      redirect_uri: REDIRECT_URI,
      scope: "read write",
      state: "s",
      code_challenge: "c".repeat(43),
      code_challenge_method: method,
    });
    const response = await h.ready.fetch(new Request(`https://mcp.frihet.io/authorize?${query}`), h.env as unknown as Env);
    assert.equal(response.status, 400, `method=${method}`);
    assert.equal((await response.json() as Record<string, unknown>).error, "invalid_request");
  }
  assert.deepEqual(h.events, [], "no state stored");
  assert.equal(h.erp.requests.length, 0);
});

test("H1(c): ready /authorize and /callback enforce non-empty state, single-occurrence params, and response_type=code", async (t) => {
  const h = await fullHost(t);
  const validBase = () => new URLSearchParams({
    response_type: "code",
    client_id: "synthetic-client",
    redirect_uri: REDIRECT_URI,
    scope: "read write",
    state: "s",
    code_challenge: "c".repeat(43),
    code_challenge_method: "S256",
  });
  const badQueries: Array<[string, URLSearchParams]> = [
    ["missing state", (() => { const q = validBase(); q.delete("state"); return q; })()],
    ["empty state", (() => { const q = validBase(); q.set("state", "   "); return q; })()],
    ["response_type=token", (() => { const q = validBase(); q.set("response_type", "token"); return q; })()],
    ["duplicate code_challenge", (() => { const q = validBase(); q.append("code_challenge", "d".repeat(43)); return q; })()],
    ["duplicate code_challenge_method", (() => { const q = validBase(); q.append("code_challenge_method", "S256"); return q; })()],
    ["duplicate scope", (() => { const q = validBase(); q.append("scope", "read write"); return q; })()],
    ["duplicate resource", (() => { const q = validBase(); q.append("resource", "https://mcp.frihet.io"); q.append("resource", "https://mcp.frihet.io"); return q; })()],
  ];
  for (const [label, query] of badQueries) {
    const response = await h.ready.fetch(new Request(`https://mcp.frihet.io/authorize?${query}`), h.env as unknown as Env);
    assert.equal(response.status, 400, label);
    assert.equal((await response.json() as Record<string, unknown>).error, "invalid_request", label);
  }
  assert.deepEqual(h.events, [], "no state stored on invalid authorize query");

  for (const badStored of [
    { responseType: "code", clientId: "synthetic-client", redirectUri: REDIRECT_URI, scope: ["read", "write"], state: "s", codeChallengeMethod: "S256" },
    { responseType: "code", clientId: "synthetic-client", redirectUri: REDIRECT_URI, scope: ["read", "write"], state: "s", codeChallenge: "c".repeat(43), codeChallengeMethod: "s256" },
    { responseType: "code", clientId: "synthetic-client", redirectUri: REDIRECT_URI, scope: ["read", "write"], state: "", codeChallenge: "c".repeat(43), codeChallengeMethod: "S256" },
    { responseType: "token", clientId: "synthetic-client", redirectUri: REDIRECT_URI, scope: ["read", "write"], state: "s", codeChallenge: "c".repeat(43), codeChallengeMethod: "S256" },
  ]) {
    const stateKey = crypto.randomUUID();
    await storeOAuthState(h.env.OAUTH_STATE as never, stateKey, JSON.stringify(badStored));
    const result = await h.callback(h.ready, stateKey, await mintIdToken());
    assert.equal(result.status, 400, JSON.stringify(badStored));
    assert.equal(result.body.error, "invalid_request");
  }
  assert.equal(h.erp.requests.length, 0);
});

test("H1(d): Full POST /token authorization_code rejects missing, duplicate, or malformed PKCE code_verifier", async (t) => {
  t.mock.method(console, "log", () => undefined);
  t.mock.method(console, "warn", () => undefined);
  register(new URL("./support/production-index-loader.mjs", import.meta.url));
  const production = await import("../index.ts") as unknown as {
    default: { fetch(request: Request, env: unknown, ctx: unknown): Promise<Response> };
  };
  const recorder = globalThis as unknown as { __recordedOAuthProviderFetch?: unknown };
  recorder.__recordedOAuthProviderFetch = async (_options: unknown, request: Request) => new Response(await request.text());
  t.after(() => delete recorder.__recordedOAuthProviderFetch);
  const token = (body: string) => production.default.fetch(
    new Request("https://mcp.frihet.io/token", {
      method: "POST",
      headers: { "Content-Type": "application/x-www-form-urlencoded" },
      body,
    }),
    { FRIHET_OPENAI_MODE: "false", FRIHET_CLAUDE_MODE: "false" },
    { waitUntil() {}, passThroughOnException() {} },
  );
  for (const [bad, expectedError] of [
    ["grant_type=authorization_code&code=abc", "invalid_grant"],
    [`grant_type=authorization_code&code=abc&code_verifier=${"v".repeat(42)}`, "invalid_grant"],
    [`grant_type=authorization_code&code=abc&code_verifier=${"v".repeat(129)}`, "invalid_grant"],
    [`grant_type=authorization_code&code=abc&code_verifier=${"v".repeat(42)}+`, "invalid_grant"],
    [`grant_type=authorization_code&code=abc&code_verifier=${"v".repeat(43)}&code_verifier=${"w".repeat(43)}`, "invalid_request"],
  ] as const) {
    const response = await token(bad);
    assert.equal(response.status, 400, bad);
    assert.equal((await response.json() as Record<string, unknown>).error, expectedError, bad);
  }
});

test("M1 & M2 & ready /token: bounded 16 KiB form body, held refresh compatibility, and ready scope-narrowing refusal", async (t) => {
  t.mock.method(console, "log", () => undefined);
  t.mock.method(console, "warn", () => undefined);
  register(new URL("./support/production-index-loader.mjs", import.meta.url));
  const production = await import("../index.ts") as unknown as {
    default: { fetch(request: Request, env: unknown, ctx: unknown): Promise<Response> };
  };
  const recorder = globalThis as unknown as { __recordedOAuthProviderFetch?: unknown };
  recorder.__recordedOAuthProviderFetch = async (_options: unknown, request: Request) => new Response(await request.text());
  t.after(() => delete recorder.__recordedOAuthProviderFetch);
  const prodToken = (body: string, contentType = "application/x-www-form-urlencoded") => production.default.fetch(
    new Request("https://mcp.frihet.io/token", { method: "POST", headers: { "Content-Type": contentType }, body }),
    { FRIHET_OPENAI_MODE: "false", FRIHET_CLAUDE_MODE: "false" },
    { waitUntil() {}, passThroughOnException() {} },
  );

  // M1: >16 KiB POST /token fails closed (413) before reaching the provider, without unbounded formData().
  const oversized = await prodToken(`grant_type=refresh_token&refresh_token=${"r".repeat(OAUTH_FULL_TOKEN_MAX_BODY_BYTES + 1)}`);
  assert.equal(oversized.status, 413);
  assert.equal((await oversized.json() as Record<string, unknown>).error, "invalid_request");
  assert.equal(oversized.headers.get("Cache-Control"), "no-store");

  // M1: multipart smuggling (content-type merely containing urlencoded) is rejected (400).
  const multipart = await prodToken(
    "--b\r\nContent-Disposition: form-data; name=\"grant_type\"\r\n\r\nrefresh_token\r\n--b--\r\n",
    "multipart/form-data; boundary=b; x=application/x-www-form-urlencoded",
  );
  assert.equal(multipart.status, 400);
  assert.equal((await multipart.json() as Record<string, unknown>).error, "invalid_request");

  // M2: while checked-in full-oauth-release-contract.json is "hold", legacy held refresh flows with narrow scope are not stranded.
  const heldLegacyRefresh = await prodToken("grant_type=refresh_token&refresh_token=rt&scope=read");
  assert.equal(heldLegacyRefresh.status, 200);
  assert.equal(await heldLegacyRefresh.text(), "grant_type=refresh_token&refresh_token=rt&scope=read");

  // Ready contract: scope narrowing on authorization_code or refresh_token is refused (400 invalid_scope).
  const validVerifier = `&code_verifier=${"v".repeat(43)}`;
  const refused = async (response: Response | undefined, label: string) => {
    assert.ok(response, label);
    assert.equal(response.status, 400, label);
    assert.equal((await response.json() as Record<string, unknown>).error, "invalid_scope", label);
    assert.equal(response.headers.get("Cache-Control"), "no-store", label);
  };
  for (const [grant, extra] of [["authorization_code", validVerifier], ["refresh_token", ""]] as const) {
    for (const scope of ["scope=read", "scope=write", "scope=read+write+admin", "scope=read+read", "scope=+"]) {
      const guarded = await guardFullTokenRequest(new Request("https://mcp.frihet.io/token", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: `grant_type=${grant}${extra}&${scope}`,
      }), READY_FIXTURE);
      await refused(guarded.response, `${grant} ${scope}`);
    }
    // Duplicate scope parameters fail closed as invalid_request.
    for (const dupScope of ["scope=read&scope=write", "scope=read+write&scope=read"]) {
      const guarded = await guardFullTokenRequest(new Request("https://mcp.frihet.io/token", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: `grant_type=${grant}${extra}&${dupScope}`,
      }), READY_FIXTURE);
      assert.equal(guarded.response?.status, 400, `${grant} ${dupScope}`);
      assert.equal(((await guarded.response?.json()) as Record<string, unknown>).error, "invalid_request");
    }
    // Omitted, empty, or exact "read write" passes through with rebuilt bounded request body intact.
    for (const scope of ["", "&scope=", "&scope=read+write", "&scope=write+read"]) {
      const expectedBody = `grant_type=${grant}&client_id=c${extra}${scope}`;
      const guarded = await guardFullTokenRequest(new Request("https://mcp.frihet.io/token", {
        method: "POST",
        headers: { "Content-Type": "application/x-www-form-urlencoded" },
        body: expectedBody,
      }), READY_FIXTURE);
      assert.equal(guarded.response, undefined, `${grant} ${scope}`);
      assert.equal(await guarded.request.text(), expectedBody);
    }
  }
  // Revocation is not issuance.
  assert.equal((await prodToken("token=t&scope=read")).status, 200);
});

for (const [label, overrides] of [
  ["missing", { FRIHET_FULL_OAUTH_API_KEY: undefined }],
  ["too short", { FRIHET_FULL_OAUTH_API_KEY: "short" }],
  ["shared with OpenAI", { FRIHET_FULL_OAUTH_API_KEY: OPENAI_SECRET }],
] as const) {
  test(`ready (test fixture): a ${label} Full binding answers like OAUTH_SERVICE_UNAVAILABLE (retry), sends nothing, never uses FRIHET_OAUTH_API_KEY`, async (t) => {
    const h = await fullHost(t, overrides);
    const stateKey = await h.login();
    const eventsAfterLogin = h.events.length;
    const result = await h.callback(h.ready, stateKey, await mintIdToken());
    assert.equal(result.status, 503);
    assert.deepEqual(result.body, { error: "Frihet is temporarily unavailable. Please try again in a moment." });
    assert.equal(h.events.length, eventsAfterLogin, "no login attempt is spent");
    assert.equal(h.erp.requests.length, 0, "nothing sent with any credential");
    assert.equal(h.completions.length, 0);
    assert.ok(h.logs.some((line) => line.includes('"level":"error"') && line.includes('"operation":"oauth_callback"')));
    assert.ok(!h.logs.some((line) => line.includes(OPENAI_SECRET) || line.includes(FULL_SECRET)));
  });
}

// Every ERP code, as the Full authority would send it on provision, mapped to
// the Worker outcome. Both columns are written out by hand, never derived from
// the Worker's own table: `erp` is the HTTP status at the emission sites in ERP
// functions/src/oauthApiKey.ts (@ f89a5c97), `expected` follows the runbook
// table (docs/runbooks/oauth-mcp-provisioning-contract.md).
const RETRY = { status: 503, body: { error: "Frihet is temporarily unavailable. Please try again in a moment." } };
const RECONNECT = { status: 401, body: { error: "Your sign-in expired. Please sign in again." } };
const stopAt = (status: number) => ({
  status: [400, 401, 403, 429].includes(status) ? status : 502,
  body: { error: "Failed to provision API key", upstreamStatus: status },
});
const stop = (erp: number) => ({ erp, expected: stopAt(erp) });
const FULL_PROVISION_OUTCOMES: Record<string, { erp: number; expected: { status: number; body: Record<string, unknown> } }> = {
  OAUTH_METHOD_NOT_ALLOWED: stop(405),
  OAUTH_SERVICE_UNAVAILABLE: { erp: 503, expected: RETRY },
  OAUTH_SERVICE_UNAUTHORIZED: stop(401),
  FIREBASE_TOKEN_REQUIRED: { erp: 401, expected: RECONNECT },
  FIREBASE_TOKEN_INVALID: { erp: 401, expected: RECONNECT },
  FIREBASE_TOKEN_REVOKED: { erp: 401, expected: RECONNECT },
  FIREBASE_TOKEN_EXPIRED: { erp: 401, expected: RECONNECT },
  FIREBASE_USER_DISABLED: stop(401),
  FIREBASE_USER_UNAVAILABLE: stop(401),
  FIREBASE_AUTH_UNAVAILABLE: { erp: 503, expected: RETRY },
  OAUTH_REQUEST_INVALID: stop(400),
  OAUTH_USER_BINDING_MISMATCH: stop(403),
  OAUTH_CORRELATION_INVALID: stop(400),
  // Not a provision code: stop.
  OAUTH_REVOCATION_REQUEST_INVALID: stop(400),
  OAUTH_RENEWAL_REQUEST_INVALID: stop(400),
  OAUTH_CORRELATION_CONSUMED: stop(409),
  // Another profile's code: stop.
  CLAUDE_QA_UNAVAILABLE: stop(503),
  CLAUDE_QA_UNAUTHORIZED: stop(403),
  FULL_OAUTH_EMAIL_UNVERIFIED: { erp: 403, expected: RECONNECT },
  OAUTH_KEY_NOT_FOUND: stop(404),
  OAUTH_KEY_NOT_RENEWABLE: stop(409),
  OAUTH_PROVISION_FAILED: { erp: 500, expected: RETRY },
  OAUTH_REVOKE_FAILED: stop(500),
  OAUTH_RENEW_FAILED: stop(500),
};

test("ready (test fixture): every R3 code on a Full provision maps to a defined Worker outcome; unknown and code-less fail closed", async (t) => {
  assert.deepEqual(
    Object.fromEntries(Object.entries(OAUTH_AUTHORITY_CODES).map(([code, entry]) => [code, entry.status])),
    Object.fromEntries(Object.entries(FULL_PROVISION_OUTCOMES).map(([code, { erp }]) => [code, erp])),
  );
  const cases: Array<{ label: string; status: number; body: unknown; expected: { status: number; body: Record<string, unknown> } }> = [
    ...Object.entries(FULL_PROVISION_OUTCOMES).map(([code, { erp, expected }]) => ({
      label: code, status: erp, body: { error: "synthetic", code }, expected,
    })),
    // A retry code on the wrong status, an unknown code, and the entry point's code-less answers.
    { label: "OAUTH_SERVICE_UNAVAILABLE@500", status: 500, body: { code: "OAUTH_SERVICE_UNAVAILABLE" }, expected: stopAt(500) },
    { label: "unknown@503", status: 503, body: { code: "OAUTH_FUTURE_CODE" }, expected: stopAt(503) },
    { label: "code-less 404", status: 404, body: { error: "Not found" }, expected: stopAt(404) },
    { label: "code-less 405", status: 405, body: { error: "Method not allowed" }, expected: stopAt(405) },
    { label: "code-less 401", status: 401, body: { error: "Invalid service authentication" }, expected: stopAt(401) },
    { label: "code-less 503", status: 503, body: { error: "unavailable" }, expected: stopAt(503) },
  ];
  for (const { label, status, body, expected } of cases) {
    const h = await fullHost(t);
    const stateKey = await h.login();
    h.erp.postFaults.push({ kind: "status-before", status, body });
    const result = await h.callback(h.ready, stateKey, await mintIdToken());
    assert.deepEqual(result, expected, label);
    assert.equal(h.completions.length, 0, label);
    assert.equal(h.erp.activeKeyIds().length, 0, label);
    const posts = h.erp.requests.filter((r) => r.method === "POST").length;
    const deletes = h.erp.requests.filter((r) => r.method === "DELETE").length;
    assert.equal(posts, 1, `${label}: a single-use correlation is never re-POSTed`);
    // Settlement stays status-driven: 400/401/403/429 are clean, the rest reconcile.
    assert.equal(deletes, [400, 401, 403, 429].includes(status) ? 0 : 1, label);
    assert.ok(!JSON.stringify(result).includes("synthetic"), `${label}: authority text never echoed`);
  }
});

test("ready fixture does not change the reviewed OpenAI and Claude routes", async () => {
  for (const profile of ["openai", "claude"] as const) {
    const response = await createAuthHandler(READY_FIXTURE).fetch(new Request(`https://${profile}-mcp.frihet.io/authorize`), {
      FRIHET_OPENAI_MODE: String(profile === "openai"),
      FRIHET_CLAUDE_MODE: String(profile === "claude"),
    } as Env);
    assert.equal(response.status, 400);
    assert.equal((await response.json() as Record<string, unknown>).error, "invalid_request");
  }
});
