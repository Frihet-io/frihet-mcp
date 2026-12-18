/**
 * End-to-end pin for the reviewed host's OAuth flow with both accepted RFC 8707
 * resource identifiers.
 *
 * Runs the exact locked workers-oauth-provider 0.3.0 dist (only its
 * `cloudflare:workers` import line is replaced by a local base class, which the
 * provider uses solely for handler type detection) together with the real
 * OAuthTokenFamilyExchange and OAuthStateStore. KV and the Durable Object
 * namespace are in-memory fakes. The flow mirrors index.ts: DCR ->
 * authorize (boundary check) -> completeAuthorization -> POST /token guarded by
 * the token family -> settle -> refresh -> API call on /mcp.
 */

import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath, pathToFileURL } from "node:url";

import {
  buildOpenAIUserInfo,
  FRIHET_CONNECTOR_SCOPE,
  OAUTH_PROVIDER_REVIEW_OPTIONS,
  OPENAI_REVIEW_MCP_RESOURCE,
  OPENAI_REVIEW_OAUTH_RESOURCES,
  OPENAI_REVIEW_OAUTH_SCOPES,
  OPENAI_REVIEW_ORIGIN,
  validateOAuthBoundary,
} from "../../../../src/openai-review-oauth.ts";
import { OAuthStateStore } from "../oauth-state-store.ts";
import {
  OAUTH_GRANT_ABSOLUTE_CAP_SECONDS,
  slideOAuthApiKey,
} from "../oauth-provisioning.ts";
import { isOAuthAccessTokenFamilyActive, OAuthTokenFamilyExchange } from "../oauth-token-family.ts";

const PROVIDER_IMPORT_LINE = 'import { WorkerEntrypoint } from "cloudflare:workers";';

type LockedProvider = {
  OAuthProvider: new (options: Record<string, unknown>) => {
    fetch(request: Request, env: Record<string, unknown>, ctx: unknown): Promise<Response>;
  };
  getOAuthApi: (options: Record<string, unknown>, env: Record<string, unknown>) => unknown;
};

let lockedProvider: Promise<LockedProvider> | undefined;

/** Imports the patched copy once per test file and deletes the temp copy right after. */
function loadLockedProvider(): Promise<LockedProvider> {
  lockedProvider ??= importLockedProvider();
  return lockedProvider;
}

async function importLockedProvider(): Promise<LockedProvider> {
  const source = readFileSync(
    fileURLToPath(
      new URL(
        "../../node_modules/@cloudflare/workers-oauth-provider/dist/oauth-provider.js",
        import.meta.url,
      ),
    ),
    "utf8",
  );
  const newline = source.indexOf("\n");
  assert.equal(
    source.slice(0, newline),
    PROVIDER_IMPORT_LINE,
    "the locked provider entry changed; re-review this harness",
  );
  const dir = mkdtempSync(join(tmpdir(), "frihet-oauth-provider-"));
  try {
    const file = join(dir, "oauth-provider.mjs");
    writeFileSync(file, `class WorkerEntrypoint {}${source.slice(newline)}`);
    return await import(pathToFileURL(file).href) as LockedProvider;
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

class FakeKv {
  readonly values = new Map<string, string>();

  async get(key: string, options?: { type?: string } | string): Promise<unknown> {
    const value = this.values.get(key);
    if (value === undefined) return null;
    const type = typeof options === "string" ? options : options?.type;
    return type === "json" ? JSON.parse(value) : value;
  }

  async put(key: string, value: unknown): Promise<void> {
    this.values.set(key, typeof value === "string" ? value : JSON.stringify(value));
  }

  async delete(key: string): Promise<void> {
    this.values.delete(key);
  }

  async list(options: { prefix?: string } = {}) {
    const prefix = options.prefix ?? "";
    return {
      keys: [...this.values.keys()]
        .filter((name) => name.startsWith(prefix))
        .map((name) => ({ name })),
      list_complete: true,
      cursor: "",
    };
  }
}

class FakeStorage {
  readonly values = new Map<string, unknown>();

  async get<T>(key: string): Promise<T | undefined> {
    const value = this.values.get(key);
    return value === undefined ? undefined : structuredClone(value) as T;
  }

  async put(key: string, value: unknown): Promise<void> {
    this.values.set(key, structuredClone(value));
  }

  async delete(key: string): Promise<boolean> {
    return this.values.delete(key);
  }

  async transaction<T>(callback: (transaction: DurableObjectTransaction) => Promise<T>): Promise<T> {
    const snapshot = new Map(
      [...this.values].map(([key, value]) => [key, structuredClone(value)]),
    );
    try {
      return await callback(this as unknown as DurableObjectTransaction);
    } catch (error) {
      this.values.clear();
      for (const [key, value] of snapshot) this.values.set(key, value);
      throw error;
    }
  }

  async setAlarm(): Promise<void> {}

  async deleteAll(): Promise<void> {
    this.values.clear();
  }
}

class FakeState {
  readonly storage = new FakeStorage();
  private queue: Promise<void> = Promise.resolve();

  blockConcurrencyWhile<T>(callback: () => Promise<T>): Promise<T> {
    const prior = this.queue;
    let release!: () => void;
    this.queue = new Promise<void>((resolve) => {
      release = resolve;
    });
    return prior.then(callback).finally(release);
  }
}

class FakeDurableObjectNamespace {
  private readonly stores = new Map<string, OAuthStateStore>();

  idFromName(name: string): DurableObjectId {
    return { name } as unknown as DurableObjectId;
  }

  get(id: DurableObjectId): DurableObjectStub {
    const name = (id as unknown as { name: string }).name;
    let store = this.stores.get(name);
    if (!store) {
      store = new OAuthStateStore(new FakeState() as unknown as DurableObjectState, {
        OAUTH_KV: {} as KVNamespace,
        FRIHET_API_BASE: "https://api.frihet.io",
        FRIHET_OPENAI_MODE: "true",
      });
      this.stores.set(name, store);
    }
    return {
      fetch: (input: RequestInfo | URL, init?: RequestInit) =>
        store!.fetch(new Request(input, init)),
    } as unknown as DurableObjectStub;
  }
}

const USER_ID = "firebase-reviewer";
const REDIRECT_URI = "https://claude.ai/api/mcp/auth_callback";
const CODE_VERIFIER = "v".repeat(64);
const BINDING = {
  uid: USER_ID,
  keyId: "AbCdEfGhIjKlMnOpQrSt",
  accessProfile: "openai",
  oauthResource: OPENAI_REVIEW_ORIGIN,
} as const;
const PROPS = {
  apiKey: `fri_${"A".repeat(43)}`,
  keyId: BINDING.keyId,
  apiKeyExpiresAt: new Date(Date.now() + 30 * 24 * 60 * 60 * 1000).toISOString(),
  userId: USER_ID,
  email: "reviewer@example.com",
  emailVerified: true,
  accessProfile: "openai",
  oauthScope: FRIHET_CONNECTOR_SCOPE,
  oauthScopes: [...OPENAI_REVIEW_OAUTH_SCOPES],
  oauthIssuer: OPENAI_REVIEW_ORIGIN,
  oauthAudience: OPENAI_REVIEW_MCP_RESOURCE,
  oauthResource: OPENAI_REVIEW_ORIGIN,
  authMethod: "oauth",
};
const ctx = { waitUntil() {}, passThroughOnException() {} };

async function s256(value: string): Promise<string> {
  const digest = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(value));
  return Buffer.from(digest).toString("base64url");
}

type CallbackFactory = (
  exchange: OAuthTokenFamilyExchange | undefined,
  options: { props: unknown; grantType?: string },
) => Promise<Record<string, unknown>>;

async function harness(callbackFactory?: CallbackFactory, slidingRenewal = false) {
  const { OAuthProvider, getOAuthApi } = await loadLockedProvider();
  const kv = new FakeKv();
  const namespace = new FakeDurableObjectNamespace();
  const env: Record<string, unknown> = { OAUTH_KV: kv };

  const providerOptions = (exchange?: OAuthTokenFamilyExchange) => ({
    ...OAUTH_PROVIDER_REVIEW_OPTIONS,
    apiHandler: { fetch: async () => new Response("reviewed-mcp") },
    defaultHandler: { fetch: async () => new Response("not found", { status: 404 }) },
    tokenExchangeCallback: async (options: { props: unknown; grantType?: string }) => {
      if (callbackFactory) return callbackFactory(exchange, options);
      if (exchange) await exchange.reserve(options as never, BINDING);
      return {
        accessTokenProps: options.props,
        newProps: options.props,
        accessTokenScope: [...OPENAI_REVIEW_OAUTH_SCOPES],
        accessTokenTTL: 3600,
      };
    },
  });
  const provider = (exchange?: OAuthTokenFamilyExchange) =>
    new OAuthProvider(providerOptions(exchange));

  /** index.ts pre-provider /token boundary + guarded provider + settle. */
  async function token(form: URLSearchParams) {
    const resources = form.getAll("resource");
    const boundary = validateOAuthBoundary(
      {
        resource: resources.length === 0 ? undefined : resources.length === 1 ? resources[0] : resources,
        scope: undefined,
        requireResource: false,
        requireScope: false,
      },
      OPENAI_REVIEW_OAUTH_RESOURCES,
    );
    assert.equal(boundary.ok, true, "the Worker token boundary must admit this request");
    const exchange = OAuthTokenFamilyExchange.fromForm(
      form,
      namespace as unknown as DurableObjectNamespace,
      kv as unknown as KVNamespace,
      OPENAI_REVIEW_OAUTH_RESOURCES,
      slidingRenewal,
    );
    assert.ok(exchange, "token family guard must engage");
    let settlement: Awaited<ReturnType<OAuthTokenFamilyExchange["settle"]>>;
    let raw: { status: number; body: Record<string, unknown> } | undefined;
    try {
      const response = await provider(exchange).fetch(
        new Request(`${OPENAI_REVIEW_ORIGIN}/token`, {
          method: "POST",
          headers: { "Content-Type": "application/x-www-form-urlencoded" },
          body: form.toString(),
        }),
        env,
        ctx,
      );
      raw = { status: response.status, body: await response.clone().json() as Record<string, unknown> };
      settlement = await exchange.settle(response);
    } catch (error) {
      // index.ts: a throw is settled by the guard; with no validated lease it
      // is a plain invalid_grant that carries no revocation authority.
      const thrown = await exchange.settleThrown(error);
      settlement = thrown ?? {
        response: new Response(JSON.stringify({ error: "invalid_grant" }), { status: 400 }),
        revokeGrant: exchange.hasValidatedCredential(),
      } as typeof settlement;
    }
    const body = await settlement.response.clone().json() as Record<string, unknown>;
    return { settlement, body, raw };
  }

  async function authorize(resource: string): Promise<{ clientId: string; code: string }> {
    const registration = await provider().fetch(
      new Request(`${OPENAI_REVIEW_ORIGIN}/register`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          redirect_uris: [REDIRECT_URI],
          token_endpoint_auth_method: "none",
          grant_types: ["authorization_code", "refresh_token"],
          response_types: ["code"],
          client_name: "Claude",
        }),
      }),
      env,
      ctx,
    );
    assert.equal(registration.status, 201);
    const clientId = (await registration.json() as { client_id: string }).client_id;

    const url = new URL(`${OPENAI_REVIEW_ORIGIN}/authorize`);
    url.search = new URLSearchParams({
      response_type: "code",
      client_id: clientId,
      redirect_uri: REDIRECT_URI,
      scope: OPENAI_REVIEW_OAUTH_SCOPES.join(" "),
      state: "state-1",
      code_challenge: await s256(CODE_VERIFIER),
      code_challenge_method: "S256",
      resource,
    }).toString();
    const helpers = getOAuthApi(providerOptions(), env) as {
      parseAuthRequest(request: Request): Promise<{ resource?: string; scope: string[] }>;
      completeAuthorization(options: Record<string, unknown>): Promise<{ redirectTo: string }>;
    };
    const oauthReq = await helpers.parseAuthRequest(new Request(url));
    assert.deepEqual(
      validateOAuthBoundary(
        { resource: oauthReq.resource, scope: oauthReq.scope, requireResource: true, requireScope: true },
        OPENAI_REVIEW_OAUTH_RESOURCES,
      ),
      { ok: true },
    );
    const { redirectTo } = await helpers.completeAuthorization({
      request: oauthReq,
      userId: USER_ID,
      metadata: {},
      scope: oauthReq.scope,
      props: { ...PROPS, oauthAudience: resource },
    });
    const code = new URL(redirectTo).searchParams.get("code");
    assert.ok(code);
    return { clientId, code };
  }

  async function callMcp(accessToken: string, origin = OPENAI_REVIEW_ORIGIN) {
    return provider().fetch(
      new Request(`${origin}/mcp`, {
        method: "POST",
        headers: { Authorization: `Bearer ${accessToken}` },
        body: "{}",
      }),
      env,
      ctx,
    );
  }

  async function userInfo(accessToken: string) {
    const helpers = getOAuthApi(providerOptions(), env) as {
      unwrapToken(token: string): Promise<Parameters<typeof buildOpenAIUserInfo>[0]>;
    };
    return buildOpenAIUserInfo(await helpers.unwrapToken(accessToken));
  }

  /** Durable token-family status as the MCP route sees it. */
  const familyActive = (accessToken: string) => isOAuthAccessTokenFamilyActive(
    namespace as unknown as DurableObjectNamespace,
    new Request(`${OPENAI_REVIEW_ORIGIN}/mcp`, { headers: { Authorization: `Bearer ${accessToken}` } }),
    USER_ID,
  );

  return { authorize, token, callMcp, userInfo, kv, familyActive };
}

for (const resource of OPENAI_REVIEW_OAUTH_RESOURCES) {
  for (const sendResourceAtToken of [false, true]) {
    test(`authorize -> token -> refresh -> /mcp succeeds for resource ${resource}${sendResourceAtToken ? " (echoed at /token)" : ""}`, async () => {
      const { authorize, token, callMcp, userInfo } = await harness();
      const { clientId, code } = await authorize(resource);

      const codeForm = new URLSearchParams({
        grant_type: "authorization_code",
        code,
        client_id: clientId,
        redirect_uri: REDIRECT_URI,
        code_verifier: CODE_VERIFIER,
      });
      if (sendResourceAtToken) codeForm.set("resource", resource);
      const first = await token(codeForm);
      assert.equal(first.settlement.response.status, 200, JSON.stringify(first.body));
      assert.equal(first.settlement.revokeGrant, false);
      assert.equal(first.body.resource, resource);
      assert.equal(first.body.scope, OPENAI_REVIEW_OAUTH_SCOPES.join(" "));

      const refreshForm = new URLSearchParams({
        grant_type: "refresh_token",
        refresh_token: String(first.body.refresh_token),
        client_id: clientId,
      });
      if (sendResourceAtToken) refreshForm.set("resource", resource);
      const refreshed = await token(refreshForm);
      assert.equal(refreshed.settlement.response.status, 200, JSON.stringify(refreshed.body));
      assert.equal(refreshed.settlement.revokeGrant, false);
      assert.equal(refreshed.body.resource, resource);

      const api = await callMcp(String(refreshed.body.access_token));
      assert.equal(api.status, 200);
      assert.equal(await api.text(), "reviewed-mcp");
      assert.deepEqual(await userInfo(String(refreshed.body.access_token)), {
        sub: USER_ID,
        email: "reviewer@example.com",
        email_verified: true,
      });

      const crossHost = await callMcp(String(refreshed.body.access_token), "https://mcp.frihet.io");
      assert.equal(crossHost.status, 401, "a reviewed-host token must not authorize the full host");
    });
  }
}

test("a /token resource outside the authorized grant is refused without issuing tokens", async () => {
  const { authorize, token } = await harness();
  const { clientId, code } = await authorize(OPENAI_REVIEW_MCP_RESOURCE);
  const form = new URLSearchParams({
    grant_type: "authorization_code",
    code,
    client_id: clientId,
    redirect_uri: REDIRECT_URI,
    code_verifier: CODE_VERIFIER,
    resource: OPENAI_REVIEW_ORIGIN,
  });
  const result = await token(form);
  assert.equal(result.settlement.response.status, 400);
  assert.equal("access_token" in result.body, false);
  assert.equal("refresh_token" in result.body, false);
});

// ---------------------------------------------------------------------------
// Sliding renewal (W1-W3), flag OAUTH_SLIDING_RENEWAL ON. The callback below
// mirrors index.ts createGuardedOpenAIProvider: validate (expired key: tombstone
// the family) -> reserve -> (refresh only) slideOAuthApiKey (409: throw) -> result with
// refreshTokenTTL ONLY on the code exchange. The renewal step itself
// (slideOAuthApiKey, with its back-off) is the production function.
// ---------------------------------------------------------------------------

const DAY_MS = 24 * 60 * 60 * 1000;
const SERVICE_SECRET = "s".repeat(40);

type AuthorityCall = { method: string; body: Record<string, unknown> };

function slidingCallback(
  context: { mock: { method: (...args: never[]) => unknown } },
  authority: (call: AuthorityCall) => Promise<Response>,
  calls: AuthorityCall[],
): CallbackFactory {
  // The production leaf takes no injectable fetch (the analytics gate forbids
  // passing a network primitive), so the authority is faked at globalThis.fetch.
  (context.mock.method as (o: object, n: string, f: unknown) => unknown)(globalThis, "fetch", async (_url: unknown, init?: RequestInit) => {
    const call = { method: String(init?.method), body: JSON.parse(String(init?.body)) as Record<string, unknown> };
    calls.push(call);
    return authority(call);
  });
  return async (exchange, options) => {
    const props = options.props as Record<string, unknown> & { apiKeyExpiresAt: string };
    // validateReviewedTokenExchange: an expired/near-expiry key is refused
    // BEFORE reserve (no lease); flag ON tombstones the family for cleanup.
    if (Date.parse(props.apiKeyExpiresAt) - Date.now() <= 60_000) {
      if (options.grantType === "refresh_token" && exchange) await exchange.revoke().catch(() => undefined);
      throw new Error("Reviewed OAuth credential lifetime is invalid");
    }
    if (exchange) await exchange.reserve(options as never, BINDING);
    let nextProps = props;
    let ttl = 3600;
    if (options.grantType === "refresh_token" && exchange) {
      const slid = await slideOAuthApiKey(
        { FRIHET_OAUTH_API_KEY: SERVICE_SECRET, FRIHET_API_BASE: "https://api.frihet.io" },
        BINDING,
        props,
        exchange.grantExpiryMs,
      );
      // 409 `reconnect`: throw while the lease is held (index.ts does the same).
      if (slid === "reconnect") throw new Error("Reviewed OAuth credential must reconnect");
      nextProps = slid;
    }
    ttl = Math.min(3600, Math.floor((Date.parse(nextProps.apiKeyExpiresAt) - Date.now()) / 1000) - 60);
    return {
      accessTokenProps: nextProps,
      newProps: nextProps,
      accessTokenScope: [...OPENAI_REVIEW_OAUTH_SCOPES],
      accessTokenTTL: ttl,
      ...(options.grantType === "authorization_code"
        ? { refreshTokenTTL: OAUTH_GRANT_ABSOLUTE_CAP_SECONDS }
        : {}),
    };
  };
}

const okRenewal = async (): Promise<Response> =>
  new Response(JSON.stringify({
    keyId: BINDING.keyId,
    expiresAt: new Date(Date.now() + 30 * DAY_MS).toISOString(),
  }), { status: 200, headers: { "Content-Type": "application/json" } });

async function exchangeCode(h: Awaited<ReturnType<typeof harness>>) {
  const { clientId, code } = await h.authorize(OPENAI_REVIEW_MCP_RESOURCE);
  const first = await h.token(new URLSearchParams({
    grant_type: "authorization_code",
    code,
    client_id: clientId,
    redirect_uri: REDIRECT_URI,
    code_verifier: CODE_VERIFIER,
  }));
  assert.equal(first.settlement.response.status, 200, JSON.stringify(first.body));
  return { clientId, first };
}

const refreshForm = (clientId: string, refreshToken: unknown) => new URLSearchParams({
  grant_type: "refresh_token",
  refresh_token: String(refreshToken),
  client_id: clientId,
});

test("sliding window: refreshing daily for 45 days stays valid and renews the key each time", async (context) => {
  const t0 = Date.now();
  let now = t0;
  context.mock.method(Date, "now", () => now);
  const calls: AuthorityCall[] = [];
  const h = await harness(slidingCallback(context, okRenewal, calls), true);
  const { clientId, first } = await exchangeCode(h);
  let refreshToken = first.body.refresh_token;
  for (let day = 1; day <= 45; day += 1) {
    now = t0 + day * DAY_MS;
    const result = await h.token(refreshForm(clientId, refreshToken));
    assert.equal(result.settlement.response.status, 200, `day ${day}: ${JSON.stringify(result.body)}`);
    assert.equal(result.settlement.revokeGrant, false, `day ${day}`);
    refreshToken = result.body.refresh_token;
  }
  assert.ok(calls.length > 0 && calls.length < 45, `renewal is rare, not per refresh (${calls.length})`);
  assert.ok(calls.every((call) => call.method === "PATCH"
    && JSON.stringify(Object.entries(call.body).sort()) === JSON.stringify([["keyId", BINDING.keyId], ["uid", USER_ID]])));
  const api = await h.callMcp(String((await h.token(refreshForm(clientId, refreshToken))).body.access_token));
  assert.equal(api.status, 200, "the connection still works at day 45");
});

test("sliding window: more than 30 days idle fails because the key expired, never renews, and tombstones the family", async (context) => {
  const t0 = Date.now();
  let now = t0;
  context.mock.method(Date, "now", () => now);
  const calls: AuthorityCall[] = [];
  const h = await harness(slidingCallback(context, okRenewal, calls), true);
  const { clientId, first } = await exchangeCode(h);
  now = t0 + 31 * DAY_MS;
  assert.equal(await h.familyActive(String(first.body.access_token)), true, "the 365-day family outlives the key");
  const idle = await h.token(refreshForm(clientId, first.body.refresh_token));
  assert.equal(idle.settlement.response.status, 400);
  assert.equal(idle.body.error, "invalid_grant");
  assert.equal(calls.length, 0, "an expired key is never resurrected (no PATCH); cleanup runs later from the DO outbox");
  assert.equal(
    await h.familyActive(String(first.body.access_token)),
    false,
    "the dead connection's family is tombstoned; its outbox revokes the grant and key",
  );
});

for (const [label, authority] of [
  ["a 500", async () => new Response("boom", { status: 500 })],
  ["a 404", async () => new Response("{}", { status: 404 })],
  ["a network error", async () => { throw new Error("connect failed"); }],
  ["a timeout abort", async () => { throw new DOMException("timed out", "TimeoutError"); }],
  ["a 200 with a foreign keyId", async () => new Response(JSON.stringify({
    keyId: "ZzZzZzZzZzZzZzZzZzZz",
    expiresAt: new Date(Date.now() + 30 * DAY_MS).toISOString(),
  }), { status: 200 })],
  ["a 200 with an expiry beyond one window", async () => new Response(JSON.stringify({
    keyId: BINDING.keyId,
    expiresAt: new Date(Date.now() + 90 * DAY_MS).toISOString(),
  }), { status: 200 })],
  ["a 200 with a non-JSON body", async () => new Response("<html>", { status: 200 })],
] as const) {
  test(`a failing renewal (${label}) neither revokes nor throws: refresh succeeds with the current props`, async (context) => {
    const t0 = Date.now();
    let now = t0;
    context.mock.method(Date, "now", () => now);
    const calls: AuthorityCall[] = [];
    const h = await harness(slidingCallback(context, authority, calls), true);
    const { clientId, first } = await exchangeCode(h);
    now = t0 + 2 * DAY_MS;
    const result = await h.token(refreshForm(clientId, first.body.refresh_token));
    assert.equal(result.settlement.response.status, 200, JSON.stringify(result.body));
    assert.equal(result.settlement.revokeGrant, false);
    assert.equal(calls.length, 1);
    assert.deepEqual(calls.map((call) => call.method), ["PATCH"], "no DELETE");
    // The family is intact: the next refresh still works.
    const again = await h.token(refreshForm(clientId, result.body.refresh_token));
    assert.equal(again.settlement.response.status, 200);
    assert.equal(again.settlement.revokeGrant, false);
  });
}

test("a replayed refresh token never reaches the renewal authority and still revokes", async (context) => {
  const t0 = Date.now();
  let now = t0;
  context.mock.method(Date, "now", () => now);
  const calls: AuthorityCall[] = [];
  const h = await harness(slidingCallback(context, okRenewal, calls), true);
  const { clientId, first } = await exchangeCode(h);
  now = t0 + 2 * DAY_MS; // key now below the renewal threshold
  const spent = first.body.refresh_token;
  const second = await h.token(refreshForm(clientId, spent));
  assert.equal(second.settlement.response.status, 200);
  assert.equal(calls.length, 1);
  const replay = await h.token(refreshForm(clientId, spent));
  assert.notEqual(replay.settlement.response.status, 200);
  assert.equal(replay.settlement.revokeGrant, true, "replay keeps revoking the connection");
  assert.equal(calls.length, 1, "the replay did not renew");
});

test("library 0.3.0 pins: a refresh that returns refreshTokenTTL is invalid_request, the code exchange pins the grant to the 365-day cap", async (context) => {
  const t0 = Date.now();
  context.mock.method(Date, "now", () => t0);
  // Wrong shape (what a naive implementation would do): TTL on refresh too.
  const bad = await harness(async (exchange, options) => {
    if (exchange) await exchange.reserve(options as never, BINDING);
    return {
      accessTokenProps: options.props,
      newProps: options.props,
      accessTokenScope: [...OPENAI_REVIEW_OAUTH_SCOPES],
      accessTokenTTL: 3600,
      refreshTokenTTL: OAUTH_GRANT_ABSOLUTE_CAP_SECONDS,
    };
  });
  const { clientId, first } = await exchangeCode(bad);
  const refused = await bad.token(refreshForm(clientId, first.body.refresh_token));
  assert.equal(refused.raw?.status, 400, "raw library response");
  assert.equal(refused.raw?.body.error, "invalid_request");
  assert.match(String(refused.raw?.body.error_description), /refreshTokenTTL cannot be changed/u);
  assert.equal(refused.settlement.response.status, 400);

  // Right shape: grant expiry is the cap, set once at the code exchange.
  const good = await harness(slidingCallback(context, okRenewal, []), true);
  await exchangeCode(good);
  const grants = [...good.kv.values].filter(([key]) => key.startsWith("grant:"));
  assert.equal(grants.length, 1);
  const expiresAt = (JSON.parse(grants[0]![1]) as { expiresAt: number }).expiresAt;
  assert.equal(expiresAt, Math.floor(t0 / 1000) + OAUTH_GRANT_ABSOLUTE_CAP_SECONDS);
});
