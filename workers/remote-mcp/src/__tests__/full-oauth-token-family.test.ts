/**
 * #336 step 2, after a full grant exists: RFC 8707 `resource` (L1), refresh
 * replay (M3) and the background cleanup of an unknown attempt.
 *
 * Runs the production `index.ts` with the release contract switched to `ready`
 * in this process only, over the exact locked workers-oauth-provider dist, the
 * production Durable Object with its production key-revocation authorities, and
 * the in-memory ERP authority, which asserts the full URL and full credential
 * on every call.
 */
import assert from "node:assert/strict";
import { register } from "node:module";
import { test, type TestContext } from "node:test";

const ORIGIN = "https://mcp.frihet.io";
const FULL_URL =
  "https://europe-west1-gen-lang-client-0335716041.cloudfunctions.net/fullOAuthApiKeyProvisioning";
const FULL_SECRET = "full-route-test-service-secret-0123456789abcdef";
const REDIRECT_URI = "https://client.example/oauth/callback";
const VERIFIER = "v".repeat(64);

// auth-handler.ts reads the contract when it is first imported, so it is
// switched before any module that imports it. Test-only: the file stays `hold`.
const contract = (await import("../../full-oauth-release-contract.json")).default as Record<string, unknown>;
assert.equal(contract.status, "hold", "the checked-in contract stays closed");
Object.assign(contract, {
  status: "ready",
  authorityUrl: FULL_URL,
  credentialName: "FRIHET_FULL_OAUTH_API_KEY",
  sharedOpenAiCredentialAllowed: false,
});
const {
  FakeDurableObjectNamespace, FakeErpAuthority, FakeKv, FIREBASE_PROJECT_ID, firebasePublicJwks,
  loadLockedProvider, mintIdToken, productionStateStore, USER_ID,
} = await import("./support/oauth-route-harness.ts");
register(new URL("./support/production-index-loader.mjs", import.meta.url));
const production = (await import("../index.ts") as unknown as {
  default: { fetch(request: Request, env: unknown, ctx: unknown): Promise<Response> };
}).default;
const { guardFullTokenRequest } = await import("../auth-handler.ts");
const recorder = globalThis as unknown as { __recordedOAuthProviderFetch?: unknown };

type Json = Record<string, unknown>;
type Answer = { status: number; body: Json };

async function s256(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Buffer.from(digest).toString("base64url");
}

async function fullWorker(t: TestContext) {
  // The full Worker bundles the unpatched dist, like the OpenAI one.
  const { OAuthProvider, getOAuthApi } = await loadLockedProvider("openai");
  const clock = { offsetMs: 0 };
  const startedAt = Date.now();
  t.mock.method(Date, "now", () => startedAt + clock.offsetMs);
  for (const level of ["log", "warn", "error"] as const) t.mock.method(console, level, () => undefined);
  const events: string[] = [];
  const erp = new FakeErpAuthority(events, FULL_URL, FULL_SECRET);
  t.mock.method(globalThis, "fetch", erp.fetch);
  const kv = new FakeKv();
  kv.values.set("firebase-public-keys", await firebasePublicJwks());
  const env: Json = {
    OAUTH_KV: kv,
    FIREBASE_PROJECT_ID,
    FRIHET_OPENAI_MODE: "false",
    FRIHET_CLAUDE_MODE: "false",
    FRIHET_TOOL_MODE: "grouped",
    FRIHET_API_BASE: "https://api.frihet.io/v1",
    FRIHET_OAUTH_API_KEY: "openai-route-test-service-secret-0123456789abcdef",
    FRIHET_FULL_OAUTH_API_KEY: FULL_SECRET,
  };
  const namespace = new FakeDurableObjectNamespace(env, events, productionStateStore);
  env.OAUTH_STATE = namespace;
  let options: Json = {};
  recorder.__recordedOAuthProviderFetch = (providerOptions: Json, request: Request, providerEnv: Json, ctx: unknown) => {
    options = {
      ...providerOptions,
      // Stands in for the MCP session object: the provider has already
      // authenticated the token and matched its audience against /mcp.
      apiHandler: { fetch: async (_request: Request, _env: unknown, context: { props: Json }) => Response.json({ keyId: context.props.keyId }) },
    };
    return new OAuthProvider(options).fetch(request, providerEnv, ctx);
  };
  t.after(() => {
    delete recorder.__recordedOAuthProviderFetch;
    contract.status = "ready";
  });

  const send = (path: string, init?: RequestInit) =>
    production.fetch(new Request(`${ORIGIN}${path}`, init), env, { waitUntil() {}, passThroughOnException() {} });
  const answer = async (response: Response): Promise<Answer> => {
    const text = await response.text();
    return { status: response.status, body: text ? JSON.parse(text) as Json : {} };
  };
  const postJson = (path: string, body: unknown) =>
    send(path, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });

  async function registerClient(): Promise<string> {
    const registered = await answer(await postJson("/register", {
      redirect_uris: [REDIRECT_URI],
      token_endpoint_auth_method: "none",
      grant_types: ["authorization_code", "refresh_token"],
      response_types: ["code"],
      client_name: "Synthetic client",
    }));
    assert.equal(registered.status, 201);
    return String(registered.body.client_id);
  }
  async function authorize(clientId: string, resource?: string, scope = "read write"): Promise<Response> {
    const query = new URLSearchParams({
      response_type: "code",
      client_id: clientId,
      redirect_uri: REDIRECT_URI,
      scope,
      state: "s",
      code_challenge: await s256(VERIFIER),
      code_challenge_method: "S256",
      ...(resource === undefined ? {} : { resource }),
    });
    return send(`/authorize?${query}`);
  }
  async function startLogin(clientId: string, resource?: string, scope?: string): Promise<string> {
    const page = await authorize(clientId, resource, scope);
    assert.equal(page.status, 200, `resource=${String(resource)}`);
    const match = /<script type="application\/json" id="server-data">(.*?)<\\?\/script>/su.exec(await page.text());
    assert.ok(match, "login page must embed its server data");
    return (JSON.parse(match[1]!) as { stateKey: string }).stateKey;
  }
  const callback = async (stateKey: string): Promise<Answer> =>
    answer(await postJson("/callback", { stateKey, idToken: await mintIdToken(), locale: "es" }));
  const codeOf = (redirectTo: unknown): string => new URL(String(redirectTo)).searchParams.get("code")!;
  async function login(clientId: string, resource?: string, scope?: string): Promise<string> {
    const result = await callback(await startLogin(clientId, resource, scope));
    assert.equal(result.status, 200, JSON.stringify(result.body));
    return codeOf(result.body.redirectTo);
  }
  const token = async (form: Record<string, string>): Promise<Answer> => answer(await send("/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: new URLSearchParams(form).toString(),
  }));
  const redeem = (clientId: string, code: string, extra: Record<string, string> = {}) => token({
    grant_type: "authorization_code", code, client_id: clientId, redirect_uri: REDIRECT_URI, code_verifier: VERIFIER, ...extra,
  });
  const refresh = (clientId: string, refreshToken: unknown, extra: Record<string, string> = {}) => token({
    grant_type: "refresh_token", refresh_token: String(refreshToken), client_id: clientId, ...extra,
  });
  const mcp = async (accessToken: unknown): Promise<number> => (await send("/mcp", {
    method: "POST",
    headers: { Authorization: `Bearer ${String(accessToken)}`, "Content-Type": "application/json" },
    body: "{}",
  })).status;
  /** DCR, login and code exchange: one connected client holding one live key. */
  async function connect(clientId?: string, resource?: string) {
    const id = clientId ?? await registerClient();
    const tokens = await redeem(id, await login(id, resource));
    assert.equal(tokens.status, 200, JSON.stringify(tokens.body));
    return { clientId: id, tokens: tokens.body };
  }
  /** A grant written before the full authority existed: no provisioning correlation. */
  const legacyCode = (clientId: string, resource?: string) => grantCode(clientId, { resource });
  /** A grant written directly into the library, for shapes the login never produces. */
  async function grantCode(
    clientId: string,
    { resource, scope = ["read", "write"], props = {} }: { resource?: string; scope?: string[]; props?: Json } = {},
  ): Promise<string> {
    const { redirectTo } = await (getOAuthApi(options, env) as unknown as {
      completeAuthorization(input: unknown): Promise<{ redirectTo: string }>;
    }).completeAuthorization({
      request: {
        responseType: "code", clientId, redirectUri: REDIRECT_URI, scope, state: "s",
        codeChallenge: await s256(VERIFIER), codeChallengeMethod: "S256", resource,
      },
      userId: USER_ID,
      metadata: {},
      scope,
      props: {
        apiKey: `fri_${"L".repeat(43)}`, keyId: "LegacyKeyId000000000", userId: USER_ID,
        accessProfile: "full", oauthResource: ORIGIN, authMethod: "oauth", ...props,
      },
    });
    return codeOf(redirectTo);
  }
  /** Advance the clock and fire what is due, as the runtime would. */
  async function runAlarms(advanceMs = 10): Promise<void> {
    clock.offsetMs += advanceMs;
    for (const { state, store } of [...namespace.objects.values()]) {
      if (state.storage.alarmAt === null || state.storage.alarmAt > Date.now()) continue;
      state.storage.alarmAt = null;
      await store.alarm();
    }
  }
  const correlationDeletes = () => erp.requests.filter(({ method, body }) => method === "DELETE" && "correlationId" in body);
  const assertRevoked = () => {
    assert.deepEqual(erp.activeKeyIds(), [], "the backend key is revoked");
    assert.deepEqual(kv.grantKeys(), [], "the grant is gone from KV");
    assert.equal(erp.requests.some(({ method, body }) => method === "DELETE" && "keyId" in body), false,
      "a full key is only revoked by correlation, which needs the authority's proof");
  };

  return {
    env, kv, erp, events, namespace, registerClient, authorize, startLogin, callback, login, token, redeem,
    refresh, mcp, connect, legacyCode, grantCode, runAlarms, correlationDeletes, assertRevoked,
  };
}

test("the guard keeps a client that writes the scope in the other order", async (t) => {
  const h = await fullWorker(t);
  const clientId = await h.registerClient();
  const first = await h.redeem(clientId, await h.login(clientId, undefined, "write read"));
  assert.deepEqual([first.status, first.body.scope], [200, "read write"]);
  const second = await h.refresh(clientId, first.body.refresh_token, { scope: "write read" });
  assert.deepEqual([second.status, second.body.scope], [200, "read write"]);
  assert.equal(h.erp.activeKeyIds().length, 1, "the key stays active");
});

// ---------------------------------------------------------------------------
// L1: RFC 8707 resource
// ---------------------------------------------------------------------------

/** What real clients send: PRM verbatim, its URL-normalised form, the connector URL, or nothing. */
const OWN_RESOURCES = [undefined, "", ORIGIN, `${ORIGIN}/`, `${ORIGIN}/mcp`] as const;
const FOREIGN_RESOURCES = [
  "https://openai-mcp.frihet.io", "https://claude-mcp.frihet.io/mcp", "https://api.frihet.io", "https://evil.example/mcp",
  "http://mcp.frihet.io", "https://mcp.frihet.io:8443", "https://mcp.frihet.io.evil.example", "https://user@mcp.frihet.io",
  // URL parsing would turn the next two into this host; the comparison is of text.
  "https://MCP.FRIHET.IO", `${ORIGIN}:443`, `${ORIGIN}/MCP`,
  `${ORIGIN}/mcp/`, `${ORIGIN}/mcpx`, `${ORIGIN}/mcp?x=1`, `${ORIGIN}/#f`, "mcp.frihet.io", "/mcp", " ",
] as const;

test("L1: full /authorize answers invalid_target for a foreign or malformed resource and stores nothing", async (t) => {
  const h = await fullWorker(t);
  const clientId = await h.registerClient();
  for (const resource of FOREIGN_RESOURCES) {
    const page = await h.authorize(clientId, resource);
    assert.equal(page.status, 400, resource);
    assert.equal((JSON.parse(await page.text()) as Json).error, "invalid_target", resource);
  }
  assert.deepEqual(h.events, [], "no state stored and no key requested");
});

test("L1: every own resource form connects, and the grant is bound to the published resource", async (t) => {
  const h = await fullWorker(t);
  for (const atLogin of OWN_RESOURCES) {
    const clientId = await h.registerClient();
    for (const atToken of OWN_RESOURCES) {
      const label = `${String(atLogin)} -> ${String(atToken)}`;
      const extra = atToken === undefined ? {} : { resource: atToken };
      const first = await h.redeem(clientId, await h.login(clientId, atLogin), extra);
      assert.equal(first.status, 200, `${label} ${JSON.stringify(first.body)}`);
      assert.equal(first.body.resource, ORIGIN, label);
      assert.equal(first.body.scope, "read write", label);
      assert.equal(await h.mcp(first.body.access_token), 200, label);
      // A client may change how it spells the resource between releases.
      const next = await h.refresh(clientId, first.body.refresh_token, extra);
      assert.equal(next.status, 200, `${label} ${JSON.stringify(next.body)}`);
      assert.equal(await h.mcp(next.body.access_token), 200, label);
    }
  }
});

for (const status of ["ready", "hold"]) {
  test(`L1: on ${status}, a foreign resource at full /token is refused before the code or refresh token is spent`, async (t) => {
    const h = await fullWorker(t);
    const clientId = await h.registerClient();
    const code = await h.login(clientId);
    contract.status = status;
    for (const resource of FOREIGN_RESOURCES) {
      const refused = await h.redeem(clientId, code, { resource });
      assert.deepEqual([refused.status, refused.body.error], [400, "invalid_target"], resource);
    }
    const first = await h.redeem(clientId, code);
    assert.equal(first.status, 200, "the code survives every refusal");
    for (const resource of FOREIGN_RESOURCES) {
      const refused = await h.refresh(clientId, first.body.refresh_token, { resource });
      assert.deepEqual([refused.status, refused.body.error], [400, "invalid_target"], resource);
    }
    assert.equal((await h.refresh(clientId, first.body.refresh_token)).status, 200, "so does the refresh token");
    await h.runAlarms();
    assert.equal(h.erp.activeKeyIds().length, 1);
  });
}

test("L1: removing the resource leaves the rest of the token request as the client sent it", async () => {
  const headers = { "Content-Type": "application/x-www-form-urlencoded", Authorization: "Basic Y2xpZW50OnNlY3JldA==" };
  const { request } = await guardFullTokenRequest(new Request(`${ORIGIN}/token`, {
    method: "POST",
    headers,
    body: `z=1&grant_type=refresh_token&resource=${encodeURIComponent(`${ORIGIN}/`)}&refresh_token=a%3Ab%3Ac&z=2&a=3`,
  }));
  assert.equal(await request.text(), "z=1&grant_type=refresh_token&refresh_token=a%3Ab%3Ac&z=2&a=3");
  for (const [name, value] of Object.entries(headers)) assert.equal(request.headers.get(name), value);
});

test("L1: a grant stored under any other resource releases no token", async (t) => {
  const h = await fullWorker(t);
  const clientId = await h.registerClient();
  await h.connect(clientId);
  const code = await h.grantCode(clientId, { resource: `${ORIGIN}/mcp`, props: { correlationId: crypto.randomUUID() } });
  const refused = await h.redeem(clientId, code);
  assert.deepEqual([refused.status, refused.body.error], [400, "invalid_grant"]);
});

test("L1: full /callback re-checks the stored resource before any provisioning", async (t) => {
  const h = await fullWorker(t);
  const stateKey = await h.startLogin(await h.registerClient());
  const { storage } = h.namespace.object(stateKey).state;
  const record = await storage.get<{ payload: string }>("oauth_request");
  // /authorize never stores this, so the state is rewritten directly.
  await storage.put("oauth_request", {
    ...record!, payload: JSON.stringify({ ...JSON.parse(record!.payload) as Json, resource: "https://evil.example/mcp" }),
  });
  const result = await h.callback(stateKey);
  assert.deepEqual([result.status, result.body.error], [400, "invalid_target"]);
  assert.equal(h.erp.requests.length, 0);
});

// ---------------------------------------------------------------------------
// M3: refresh-token replay
// ---------------------------------------------------------------------------

test("M3: reusing a spent refresh token revokes the family, its grant and its backend key", async (t) => {
  const h = await fullWorker(t);
  const { clientId, tokens } = await h.connect();
  const second = await h.refresh(clientId, tokens.refresh_token);
  assert.equal(second.status, 200, JSON.stringify(second.body));
  assert.notEqual(second.body.refresh_token, tokens.refresh_token);
  assert.equal(h.erp.activeKeyIds().length, 1);

  const replay = await h.refresh(clientId, tokens.refresh_token);
  assert.deepEqual([replay.status, replay.body.error], [400, "invalid_grant"]);
  const successor = await h.refresh(clientId, second.body.refresh_token);
  assert.deepEqual([successor.status, successor.body.error], [400, "invalid_grant"], "the whole family stops, not one token");

  await h.runAlarms();
  h.assertRevoked();
  assert.equal(h.correlationDeletes().length, 1);
  assert.equal(h.correlationDeletes()[0]!.body.correlationId, h.erp.postCorrelations[0]);
  assert.equal(await h.mcp(second.body.access_token), 401, "issued access tokens go with the grant");
});

test("M3: two concurrent renewals of one token leave no usable family, whichever lands first", async (t) => {
  const h = await fullWorker(t);
  const { clientId, tokens } = await h.connect();
  const race = await Promise.all([h.refresh(clientId, tokens.refresh_token), h.refresh(clientId, tokens.refresh_token)]);
  assert.ok(race.some(({ status }) => status === 400), JSON.stringify(race.map(({ status }) => status)));
  for (const { status, body } of race) {
    if (status === 400) assert.equal(body.error, "invalid_grant");
    // One that answered before the other arrived holds a dead family.
    else assert.equal((await h.refresh(clientId, body.refresh_token)).status, 400);
  }
  await h.runAlarms();
  h.assertRevoked();
});

test("M3: retrying after a lost response counts as reuse, and signing in again works", async (t) => {
  const h = await fullWorker(t);
  const { clientId, tokens } = await h.connect();
  // The rotation landed, but the client never read this response.
  assert.equal((await h.refresh(clientId, tokens.refresh_token)).status, 200);
  const retry = await h.refresh(clientId, tokens.refresh_token);
  assert.deepEqual([retry.status, retry.body.error], [400, "invalid_grant"]);
  const again = await h.connect(clientId);
  await h.runAlarms();
  assert.equal(await h.mcp(again.tokens.access_token), 200);
  assert.equal((await h.refresh(clientId, again.tokens.refresh_token)).status, 200);
  assert.equal(h.erp.activeKeyIds().length, 1, "only the new connection's key is live");
});

test("M3: a key whose revocation is not proven stays queued until the authority proves it", async (t) => {
  const h = await fullWorker(t);
  const { clientId, tokens } = await h.connect();
  await h.refresh(clientId, tokens.refresh_token);
  await h.refresh(clientId, tokens.refresh_token);
  h.erp.deleteFaults.push({ kind: "network" }, { kind: "status", status: 404 }, { kind: "not-proof" });
  for (let round = 1; round <= 3; round += 1) {
    await h.runAlarms(5 * 60 * 1000);
    assert.equal(h.correlationDeletes().length, round, "a transport error, a 404 and a bare 200 are not proof");
  }
  await h.runAlarms(5 * 60 * 1000);
  assert.equal(h.correlationDeletes().length, 4);
  h.assertRevoked();
  await h.runAlarms(5 * 60 * 1000);
  assert.equal(h.correlationDeletes().length, 4, "and the queue is then empty");
});

/** The first code exchange, or a renewal, over a fresh connection. */
async function credentialUse(h: Awaited<ReturnType<typeof fullWorker>>, kind: "code" | "refresh token") {
  const clientId = await h.registerClient();
  if (kind === "code") {
    const code = await h.login(clientId);
    return () => h.redeem(clientId, code);
  }
  const { tokens } = await h.connect(clientId);
  return () => h.refresh(clientId, tokens.refresh_token);
}

for (const kind of ["code", "refresh token"] as const) {
  test(`M3: when the family cannot be reached, the ${kind} is not spent and the answer is a 503`, async (t) => {
    const h = await fullWorker(t);
    const use = await credentialUse(h, kind);
    h.namespace.fail("/token-family/begin", "before");
    const unavailable = await use();
    assert.deepEqual([unavailable.status, unavailable.body.error], [503, "temporarily_unavailable"]);
    await h.runAlarms(61_000);
    assert.equal(h.erp.activeKeyIds().length, 1, "nothing was ended");
    const retried = await use();
    assert.equal(retried.status, 200, JSON.stringify(retried.body));
    assert.equal(await h.mcp(retried.body.access_token), 200);
  });

  test(`M3: when nobody reports back on a ${kind} in use, its family ends by itself`, async (t) => {
    const h = await fullWorker(t);
    const use = await credentialUse(h, kind);
    if (kind === "code") {
      // A code's first use also creates its family. Losing that answer spends nothing.
      h.namespace.fail("/token-family", "after");
      assert.equal((await use()).status, 503);
    }
    // The family recorded the use, its answer was lost and the client never retries.
    h.namespace.fail("/token-family/begin", "after");
    assert.equal((await use()).status, 503);
    await h.runAlarms(59_000);
    assert.equal(h.erp.activeKeyIds().length, 1, "a use still in time is left alone");
    await h.runAlarms(2_000);
    await h.runAlarms();
    h.assertRevoked();
  });

  for (const when of ["before", "after"] as const) {
    test(`M3: when a ${kind} rotation cannot be recorded (${when}), the family ends`, async (t) => {
      const h = await fullWorker(t);
      const use = await credentialUse(h, kind);
      h.namespace.fail("/token-family/commit", when);
      h.namespace.fail("/token-family/revoke", "before");
      const refused = await use();
      assert.deepEqual([refused.status, refused.body.error], [400, "invalid_grant"]);
      await h.runAlarms();
      h.assertRevoked();
    });

    test(`M3: while a ${kind} rotation can be neither recorded (${when}) nor undone, the answer is a 503 and the retry ends the family`, async (t) => {
      const h = await fullWorker(t);
      const use = await credentialUse(h, kind);
      h.namespace.fail("/token-family/commit", when);
      h.namespace.fail("/token-family/revoke", "before", 2);
      assert.equal((await use()).status, 503);
      const refused = await use();
      assert.deepEqual([refused.status, refused.body.error], [400, "invalid_grant"]);
      await h.runAlarms();
      h.assertRevoked();
    });
  }
}

test("M3: one failed check does not hide the reuse of a token two renewals old", async (t) => {
  const h = await fullWorker(t);
  const { clientId, tokens } = await h.connect();
  const second = await h.refresh(clientId, tokens.refresh_token);
  assert.equal((await h.refresh(clientId, second.body.refresh_token)).status, 200);
  h.namespace.fail("/token-family/check", "before", 2);
  assert.equal((await h.refresh(clientId, tokens.refresh_token)).status, 503, "two failures: unknown, so not a refusal");
  h.namespace.fail("/token-family/check", "before");
  assert.equal((await h.refresh(clientId, tokens.refresh_token)).status, 400);
  await h.runAlarms();
  h.assertRevoked();
});

test("M3: a code its grant is not waiting for is refused and changes nothing", async (t) => {
  const h = await fullWorker(t);
  const other = await h.registerClient();
  const { clientId, tokens } = await h.connect();
  const [userId, grantId] = String(tokens.refresh_token).split(":");
  for (const secret of ["x".repeat(32), "x", String(tokens.refresh_token).split(":")[2]!]) {
    for (const id of [clientId, other]) {
      const refused = await h.redeem(id, `${userId}:${grantId}:${secret}`);
      assert.deepEqual([refused.status, refused.body.error], [400, "invalid_grant"]);
    }
  }
  await h.runAlarms();
  assert.equal(h.kv.grantKeys().length, 1);
  assert.equal(await h.mcp(tokens.access_token), 200);
  assert.equal((await h.refresh(clientId, tokens.refresh_token)).status, 200);
  assert.equal(h.erp.activeKeyIds().length, 1);
});

test("M3: a code used again while its first exchange is still being recorded ends the family", async (t) => {
  const h = await fullWorker(t);
  const clientId = await h.registerClient();
  const code = await h.login(clientId);
  const { get } = h.namespace;
  let second: Promise<Answer> | undefined;
  h.namespace.get = function (this: typeof h.namespace, id) {
    const stub = get.call(this, id);
    return {
      fetch: async (input: string, init?: RequestInit) => {
        // The library has stored the rotation; the family has not.
        if (input.endsWith("/token-family/commit") && !second) await (second = h.redeem(clientId, code));
        return stub.fetch(input, init);
      },
    } as unknown as DurableObjectStub;
  };
  assert.equal((await h.redeem(clientId, code)).status, 400);
  assert.equal((await second)?.status, 400);
  await h.runAlarms();
  h.assertRevoked();
});

test("M3: replaying an authorization code revokes what it produced", async (t) => {
  const h = await fullWorker(t);
  const clientId = await h.registerClient();
  const code = await h.login(clientId);
  assert.equal((await h.redeem(clientId, code)).status, 200);
  assert.equal((await h.redeem(clientId, code)).status, 400);
  await h.runAlarms();
  h.assertRevoked();
});

test("M3: RFC 7009 revocation of a refresh token revokes the key, but only for its own client", async (t) => {
  const h = await fullWorker(t);
  const { clientId, tokens } = await h.connect();
  const other = await h.registerClient();
  assert.equal((await h.token({ token: String(tokens.refresh_token), client_id: other })).status, 200, "RFC 7009: always 200");
  await h.runAlarms();
  assert.equal(h.erp.activeKeyIds().length, 1, "another client cannot revoke it");
  const second = await h.refresh(clientId, tokens.refresh_token);
  assert.equal(second.status, 200, "and the family is intact");
  assert.equal((await h.token({ token: String(second.body.refresh_token), client_id: clientId })).status, 200);
  await h.runAlarms();
  h.assertRevoked();
});

test("M3: a revocation that stops halfway is finished by its retry", async (t) => {
  const h = await fullWorker(t);
  const { clientId, tokens } = await h.connect();
  const revoke = () => h.token({ token: String(tokens.refresh_token), client_id: clientId });
  // The library has already deleted the grant when the family cannot be reached.
  h.namespace.fail("/token-family/revoke", "before", 2);
  assert.equal((await revoke()).status, 503, "RFC 7009: the client must assume the token still exists");
  assert.deepEqual(h.kv.grantKeys(), []);
  assert.equal((await h.token({ token: String(tokens.refresh_token), client_id: "unknown-client" })).status, 401);
  await h.runAlarms();
  assert.equal(h.erp.activeKeyIds().length, 1, "only an authenticated client can finish it");
  assert.equal((await revoke()).status, 200);
  await h.runAlarms();
  h.assertRevoked();
});

test("M3: renewing with a grant that is already gone ends its family", async (t) => {
  const h = await fullWorker(t);
  const { clientId, tokens } = await h.connect();
  for (const key of h.kv.grantKeys()) await h.kv.delete(key);
  assert.equal((await h.refresh(clientId, tokens.refresh_token)).status, 400);
  await h.runAlarms();
  h.assertRevoked();
});

test("M3: a grant that differs from the full authority's in any one field is refused unspent", async (t) => {
  const h = await fullWorker(t);
  const clientId = await h.registerClient();
  await h.connect(clientId);
  const correlationId = crypto.randomUUID();
  const genuine = { resource: ORIGIN, props: { correlationId } };
  const accepted = await h.redeem(clientId, await h.grantCode(clientId, genuine));
  assert.equal(accepted.status, 200, `the fixture itself is valid: ${JSON.stringify(accepted.body)}`);
  for (const [field, grant, extra] of [
    ["accessProfile", { props: { accessProfile: "openai" } }],
    ["authMethod", { props: { authMethod: "api-key" } }],
    ["oauthResource", { props: { oauthResource: "https://openai-mcp.frihet.io" } }],
    ["userId", { props: { userId: "someone-else" } }],
    ["keyId", { props: { keyId: undefined } }],
    ["correlationId", { props: { correlationId: "not-a-uuid" } }],
    ["scope", { scope: ["read", "write", "admin"] }, { scope: "read write" }],
  ] as [string, { scope?: string[]; props?: Json }, Record<string, string>?][]) {
    const code = await h.grantCode(clientId, { ...genuine, ...grant, props: { correlationId, ...grant.props } });
    const before = JSON.stringify([...h.kv.values]);
    const refused = await h.redeem(clientId, code, extra);
    assert.deepEqual([refused.status, refused.body.error], [400, "invalid_grant"], field);
    assert.equal(JSON.stringify([...h.kv.values]), before, `${field}: the code is still pending`);
  }
});

test("M3: signing in again with the same client revokes the key of the grant it replaces", async (t) => {
  const h = await fullWorker(t);
  const first = await h.connect();
  const [firstKey] = h.erp.activeKeyIds();
  const second = await h.connect(first.clientId);
  // One alarm hands the old grant to its family, the next revokes its key.
  await h.runAlarms();
  await h.runAlarms();
  assert.equal(h.erp.activeKeyIds().length, 1);
  assert.notEqual(h.erp.activeKeyIds()[0], firstKey);
  assert.equal((await h.refresh(first.clientId, second.tokens.refresh_token)).status, 200);
});

test("M3: a grant older than the full authority must sign in again once the gate is open, and nothing is rotated", async (t) => {
  const h = await fullWorker(t);
  const clientId = await h.registerClient();
  contract.status = "hold";
  const legacy = await h.redeem(clientId, await h.legacyCode(clientId, `${ORIGIN}/`));
  assert.equal(legacy.status, 200, JSON.stringify(legacy.body));
  contract.status = "ready";
  const before = JSON.stringify([...h.kv.values]);
  const refused = await h.refresh(clientId, legacy.body.refresh_token);
  assert.deepEqual([refused.status, refused.body.error], [400, "invalid_grant"]);
  assert.equal(JSON.stringify([...h.kv.values]), before);
  assert.equal(h.erp.requests.length, 0, "its key was not issued by this authority, so nothing is sent to it");
});

test("hold: a grant older than the full authority keeps renewing as before", async (t) => {
  const h = await fullWorker(t);
  const clientId = await h.registerClient();
  contract.status = "hold";
  for (const resource of [undefined, `${ORIGIN}/`, `${ORIGIN}/mcp`]) {
    const extra = resource ? { resource } : {};
    const first = await h.redeem(clientId, await h.legacyCode(clientId, resource), extra);
    assert.equal(first.status, 200, JSON.stringify(first.body));
    assert.equal(first.body.resource, resource);
    const second = await h.refresh(clientId, first.body.refresh_token, { scope: "read" });
    assert.deepEqual([second.status, second.body.scope], [200, "read"]);
    // The library accepts the previous token once more; nothing here changes that.
    const repeated = await h.refresh(clientId, first.body.refresh_token, extra);
    assert.equal(repeated.status, 200, JSON.stringify(repeated.body));
    assert.equal(await h.mcp(repeated.body.access_token), 200);
  }
  assert.deepEqual(h.events, []);
});

test("hold after ready: a grant issued while open keeps its replay protection", async (t) => {
  const h = await fullWorker(t);
  const { clientId, tokens } = await h.connect(undefined, `${ORIGIN}/`);
  contract.status = "hold";
  const narrowed = await h.refresh(clientId, tokens.refresh_token, { scope: "read" });
  assert.deepEqual([narrowed.status, narrowed.body.error], [400, "invalid_scope"], "never a read label on a read+write key");
  const second = await h.refresh(clientId, tokens.refresh_token, { resource: `${ORIGIN}/` });
  assert.equal(second.status, 200, JSON.stringify(second.body));
  contract.status = "ready";
  const third = await h.refresh(clientId, second.body.refresh_token);
  assert.equal(third.status, 200, "the family kept pace, so reopening disconnects nobody");
  contract.status = "hold";
  assert.equal((await h.refresh(clientId, second.body.refresh_token)).status, 400);
  await h.runAlarms();
  h.assertRevoked();
});

// ---------------------------------------------------------------------------
// Background cleanup of an unknown attempt
// ---------------------------------------------------------------------------

test("the state alarm revokes a full key whose login was abandoned after a lost response", async (t) => {
  const h = await fullWorker(t);
  const stateKey = await h.startLogin(await h.registerClient());
  // The key is minted, its response is lost and the inline reconcile fails.
  h.erp.postFaults.push({ kind: "lost-after" });
  h.erp.deleteFaults.push({ kind: "network" });
  assert.equal((await h.callback(stateKey)).status, 502);
  assert.equal(h.erp.activeKeyIds().length, 1, "the orphan key is live");

  const secret = h.env.FRIHET_FULL_OAUTH_API_KEY;
  delete h.env.FRIHET_FULL_OAUTH_API_KEY;
  await h.runAlarms(10 * 60 * 1000);
  assert.equal(h.correlationDeletes().length, 1, "without its own credential nothing is sent");
  assert.equal(h.erp.activeKeyIds().length, 1);

  h.env.FRIHET_FULL_OAUTH_API_KEY = secret;
  await h.runAlarms(5 * 60 * 1000);
  assert.deepEqual(h.erp.activeKeyIds(), [], "the attempt stayed queued and is now proven revoked");
  assert.equal(h.correlationDeletes().at(-1)!.body.correlationId, h.erp.postCorrelations[0]);
  assert.equal(h.namespace.object(stateKey).state.storage.values.size, 0, "nothing is left behind");
});
