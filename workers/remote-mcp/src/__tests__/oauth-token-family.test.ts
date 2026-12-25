import assert from "node:assert/strict";
import { test } from "node:test";

import type { TokenExchangeCallbackOptions } from "@cloudflare/workers-oauth-provider";
import {
  isOAuthAccessTokenFamilyActive,
  OAuthTokenFamilyExchange,
  OAuthTokenFamilyGuardError,
  OAuthTokenFamilyRevocation,
} from "../oauth-token-family.ts";
import { OAuthStateStore } from "../oauth-state-store.ts";
import {
  FRIHET_CONNECTOR_SCOPE,
  OPENAI_REVIEW_MCP_RESOURCE,
  OPENAI_REVIEW_OAUTH_RESOURCES,
  OPENAI_REVIEW_OAUTH_SCOPES,
  OPENAI_REVIEW_ORIGIN,
} from "../../../../src/openai-review-oauth.ts";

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

class FakeKv {
  readonly values = new Map<string, unknown>();

  async get<T>(key: string): Promise<T | null> {
    const value = this.values.get(key);
    return value === undefined ? null : structuredClone(value) as T;
  }

  putJson(key: string, value: unknown): void {
    this.values.set(key, structuredClone(value));
  }
}

const USER_ID = "firebase-user";
const GRANT_ID = "g".repeat(16);
const CLIENT_ID = "c".repeat(16);
const CODE = `${USER_ID}:${GRANT_ID}:${"A".repeat(32)}`;
const REFRESH_0 = `${USER_ID}:${GRANT_ID}:${"B".repeat(32)}`;
const REFRESH_1 = `${USER_ID}:${GRANT_ID}:${"C".repeat(32)}`;
const ACCESS_0 = `${USER_ID}:${GRANT_ID}:${"D".repeat(32)}`;
const BINDING = {
  uid: USER_ID,
  keyId: "AbCdEfGhIjKlMnOpQrSt",
  accessProfile: "openai",
  oauthResource: "https://openai-mcp.frihet.io",
} as const;

async function providerHash(raw: string): Promise<string> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    new TextEncoder().encode(raw),
  );
  return Array.from(new Uint8Array(digest))
    .map((byte) => byte.toString(16).padStart(2, "0"))
    .join("");
}

function callbackOptions(grantType: "authorization_code" | "refresh_token") {
  return {
    grantType,
    clientId: CLIENT_ID,
    userId: USER_ID,
    scope: [...OPENAI_REVIEW_OAUTH_SCOPES],
    requestedScope: [...OPENAI_REVIEW_OAUTH_SCOPES],
    props: {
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
      oauthAudience: OPENAI_REVIEW_ORIGIN,
      oauthResource: BINDING.oauthResource,
      authMethod: "oauth",
    },
  } as unknown as TokenExchangeCallbackOptions;
}

function tokenResponse(
  refreshToken = REFRESH_0,
  overrides: Record<string, unknown> = {},
): Response {
  return new Response(JSON.stringify({
    access_token: ACCESS_0,
    refresh_token: refreshToken,
    token_type: "bearer",
    expires_in: 3600,
    scope: OPENAI_REVIEW_OAUTH_SCOPES.join(" "),
    resource: "https://openai-mcp.frihet.io",
    ...overrides,
  }), {
    status: 200,
    headers: { "Content-Type": "application/json" },
  });
}

function invalidGrant(): Response {
  return new Response(JSON.stringify({ error: "invalid_grant" }), {
    status: 400,
    headers: { "Content-Type": "application/json" },
  });
}

function exchangeFor(
  grantType: "authorization_code" | "refresh_token",
  credential: string,
  namespace: FakeDurableObjectNamespace,
  kv: FakeKv,
  slidingRenewal = false,
): OAuthTokenFamilyExchange {
  const form = new URLSearchParams({ grant_type: grantType });
  form.set(grantType === "authorization_code" ? "code" : "refresh_token", credential);
  const exchange = OAuthTokenFamilyExchange.fromForm(
    form,
    namespace as unknown as DurableObjectNamespace,
    kv as unknown as KVNamespace,
    OPENAI_REVIEW_OAUTH_RESOURCES,
    slidingRenewal,
  );
  assert.ok(exchange);
  return exchange;
}

test("every provider-valid Firebase UID shape remains inside both guards", () => {
  const namespace = new FakeDurableObjectNamespace();
  const kv = new FakeKv();
  const firebaseUids = [
    "tenant/user",
    ".",
    "..",
    "user with spaces",
    "usuario-ñ",
    "emoji-🛡️",
    `nul\0uid`,
    "u".repeat(128),
  ];

  for (const userId of firebaseUids) {
    const credential = `${userId}:${GRANT_ID}:${"Z".repeat(32)}`;
    // This is the exact structural test used by pinned provider 0.3.0 before
    // it verifies the generated credential hash against KV.
    assert.equal(credential.split(":").length, 3, `provider grammar for ${JSON.stringify(userId)}`);

    const exchangeForm = new URLSearchParams({
      grant_type: "refresh_token",
      refresh_token: credential,
    });
    assert.ok(OAuthTokenFamilyExchange.fromForm(
      exchangeForm,
      namespace as unknown as DurableObjectNamespace,
      kv as unknown as KVNamespace,
      OPENAI_REVIEW_OAUTH_RESOURCES,
      false,
    ), `exchange guard for ${JSON.stringify(userId)}`);

    const revocationForm = new URLSearchParams({ token: credential });
    assert.ok(OAuthTokenFamilyRevocation.fromForm(
      revocationForm,
      namespace as unknown as DurableObjectNamespace,
      kv as unknown as KVNamespace,
    ), `revocation guard for ${JSON.stringify(userId)}`);
  }
});

async function initializeThroughAuthorizationCode(
  namespace: FakeDurableObjectNamespace,
  kv: FakeKv,
): Promise<void> {
  const grantKey = `grant:${USER_ID}:${GRANT_ID}`;
  kv.putJson(grantKey, {
    clientId: CLIENT_ID,
    resource: OPENAI_REVIEW_ORIGIN,
    authCodeId: await providerHash(CODE),
    expiresAt: Math.floor(Date.now() / 1000) + 30 * 24 * 60 * 60,
  });
  const exchange = exchangeFor("authorization_code", CODE, namespace, kv);
  await exchange.reserve(callbackOptions("authorization_code"), BINDING);
  kv.putJson(grantKey, {
    clientId: CLIENT_ID,
    resource: OPENAI_REVIEW_ORIGIN,
    refreshTokenId: await providerHash(REFRESH_0),
    expiresAt: Math.floor(Date.now() / 1000) + 30 * 24 * 60 * 60,
  });
  const settled = await exchange.settle(tokenResponse());
  assert.equal(settled.response.status, 200);
  assert.equal(settled.revokeGrant, false);
}

test("flag ON: a new family outlives the 30-day key window: active at day 45, dead past the 365-day cap", async (context) => {
  const t0 = Date.now();
  let now = t0;
  context.mock.method(Date, "now", () => now);
  const namespace = new FakeDurableObjectNamespace();
  const kv = new FakeKv();
  const grantKey = `grant:${USER_ID}:${GRANT_ID}`;
  // Production shape at code exchange: the temp grant carries NO expiresAt, so
  // the family expiry comes from the fallback constant under test.
  kv.putJson(grantKey, {
    clientId: CLIENT_ID,
    resource: OPENAI_REVIEW_ORIGIN,
    authCodeId: await providerHash(CODE),
  });
  const exchange = exchangeFor("authorization_code", CODE, namespace, kv, true);
  await exchange.reserve(callbackOptions("authorization_code"), BINDING);
  kv.putJson(grantKey, {
    clientId: CLIENT_ID,
    resource: OPENAI_REVIEW_ORIGIN,
    refreshTokenId: await providerHash(REFRESH_0),
    expiresAt: Math.floor(now / 1000) + 365 * 24 * 60 * 60,
  });
  assert.equal((await exchange.settle(tokenResponse())).response.status, 200);

  const accessRequest = new Request("https://openai-mcp.frihet.io/mcp", {
    headers: { Authorization: `Bearer ${ACCESS_0}` },
  });
  const active = () => isOAuthAccessTokenFamilyActive(
    namespace as unknown as DurableObjectNamespace,
    accessRequest,
    USER_ID,
  );
  assert.equal(await active(), true);
  now = t0 + 45 * 24 * 60 * 60 * 1000;
  assert.equal(await active(), true, "the old 30-day fallback would have killed the family here");
  now = t0 + 364 * 24 * 60 * 60 * 1000;
  assert.equal(await active(), true);
  now = t0 + 366 * 24 * 60 * 60 * 1000;
  assert.equal(await active(), false, "the absolute cap still ends the connection");
});

test("flag OFF (main): a new family keeps the 30-day fallback and dies before day 31", async (context) => {
  const t0 = Date.now();
  let now = t0;
  context.mock.method(Date, "now", () => now);
  const namespace = new FakeDurableObjectNamespace();
  const kv = new FakeKv();
  const grantKey = `grant:${USER_ID}:${GRANT_ID}`;
  kv.putJson(grantKey, {
    clientId: CLIENT_ID,
    resource: OPENAI_REVIEW_ORIGIN,
    authCodeId: await providerHash(CODE),
  });
  const exchange = exchangeFor("authorization_code", CODE, namespace, kv, false);
  await exchange.reserve(callbackOptions("authorization_code"), BINDING);
  kv.putJson(grantKey, {
    clientId: CLIENT_ID,
    resource: OPENAI_REVIEW_ORIGIN,
    refreshTokenId: await providerHash(REFRESH_0),
    expiresAt: Math.floor(now / 1000) + 30 * 24 * 60 * 60,
  });
  assert.equal((await exchange.settle(tokenResponse())).response.status, 200);
  const accessRequest = new Request("https://openai-mcp.frihet.io/mcp", {
    headers: { Authorization: `Bearer ${ACCESS_0}` },
  });
  const active = () => isOAuthAccessTokenFamilyActive(
    namespace as unknown as DurableObjectNamespace,
    accessRequest,
    USER_ID,
  );
  now = t0 + 29 * 24 * 60 * 60 * 1000;
  assert.equal(await active(), true);
  now = t0 + 31 * 24 * 60 * 60 * 1000;
  assert.equal(await active(), false, "flag OFF keeps the pre-renewal 30-day family");
});

test("generic failures before the provider callback carry no revocation authority", async () => {
  const namespace = new FakeDurableObjectNamespace();
  const kv = new FakeKv();
  const exchange = exchangeFor("authorization_code", CODE, namespace, kv);

  assert.equal(exchange.hasValidatedCredential(), false);
  assert.equal(await exchange.settleThrown(new Error("provider rejected request")), undefined);
  assert.equal(exchange.hasValidatedCredential(), false);
});

test("the provider callback records validation only after family binding matches", async () => {
  const namespace = new FakeDurableObjectNamespace();
  const kv = new FakeKv();
  kv.putJson(`grant:${USER_ID}:${GRANT_ID}`, {
    clientId: CLIENT_ID,
    resource: OPENAI_REVIEW_ORIGIN,
    authCodeId: await providerHash(CODE),
    expiresAt: Math.floor(Date.now() / 1000) + 30 * 24 * 60 * 60,
  });

  const mismatch = exchangeFor("authorization_code", CODE, namespace, kv);
  await assert.rejects(
    () => mismatch.reserve(
      { ...callbackOptions("authorization_code"), userId: "another-user" },
      BINDING,
    ),
    OAuthTokenFamilyGuardError,
  );
  assert.equal(mismatch.hasValidatedCredential(), false);

  const exchange = exchangeFor("authorization_code", CODE, namespace, kv);
  await exchange.reserve(callbackOptions("authorization_code"), BINDING);
  assert.equal(exchange.hasValidatedCredential(), true);
});

test("two accepted authorization-code exchanges release zero token responses", async () => {
  const namespace = new FakeDurableObjectNamespace();
  const kv = new FakeKv();
  kv.putJson(`grant:${USER_ID}:${GRANT_ID}`, {
    clientId: CLIENT_ID,
    resource: OPENAI_REVIEW_ORIGIN,
    authCodeId: await providerHash(CODE),
    expiresAt: Math.floor(Date.now() / 1000) + 30 * 24 * 60 * 60,
  });

  const left = exchangeFor("authorization_code", CODE, namespace, kv);
  const right = exchangeFor("authorization_code", CODE, namespace, kv);
  const reservations = await Promise.allSettled([
    left.reserve(callbackOptions("authorization_code"), BINDING),
    right.reserve(callbackOptions("authorization_code"), BINDING),
  ]);
  assert.equal(reservations.filter((result) => result.status === "fulfilled").length, 1);
  assert.equal(reservations.filter((result) => result.status === "rejected").length, 1);

  const winnerIndex = reservations.findIndex((result) => result.status === "fulfilled");
  const winner = winnerIndex === 0 ? left : right;
  const loser = winnerIndex === 0 ? right : left;
  const loserReason = reservations[winnerIndex === 0 ? 1 : 0];
  assert.equal(loserReason?.status, "rejected");
  if (loserReason?.status !== "rejected") return;
  assert.ok(loserReason.reason instanceof OAuthTokenFamilyGuardError);

  const losingSettlement = await loser.settleThrown(loserReason.reason);
  assert.equal(losingSettlement?.response.status, 400);
  const winningSettlement = await winner.settle(tokenResponse());
  assert.equal(winningSettlement.response.status, 400);
  assert.equal(winningSettlement.revokeGrant, true);
});

test("two accepted uses of one current refresh token tombstone before either 200 escapes", async () => {
  const namespace = new FakeDurableObjectNamespace();
  const kv = new FakeKv();
  await initializeThroughAuthorizationCode(namespace, kv);

  const left = exchangeFor("refresh_token", REFRESH_0, namespace, kv);
  const right = exchangeFor("refresh_token", REFRESH_0, namespace, kv);
  const reservations = await Promise.allSettled([
    left.reserve(callbackOptions("refresh_token"), BINDING),
    right.reserve(callbackOptions("refresh_token"), BINDING),
  ]);
  assert.equal(reservations.filter((result) => result.status === "fulfilled").length, 1);
  assert.equal(reservations.filter((result) => result.status === "rejected").length, 1);

  const winnerIndex = reservations.findIndex((result) => result.status === "fulfilled");
  const winner = winnerIndex === 0 ? left : right;
  const loser = winnerIndex === 0 ? right : left;
  const loserReason = reservations[winnerIndex === 0 ? 1 : 0];
  assert.equal(loserReason?.status, "rejected");
  if (loserReason?.status !== "rejected") return;

  const losingSettlement = await loser.settleThrown(loserReason.reason);
  assert.equal(losingSettlement?.response.status, 400);
  const winningSettlement = await winner.settle(tokenResponse(REFRESH_1));
  assert.equal(winningSettlement.response.status, 400);
  assert.equal(winningSettlement.revokeGrant, true);
});

test("access tokens fail closed against the durable family tombstone even while KV may be stale", async () => {
  const namespace = new FakeDurableObjectNamespace();
  const kv = new FakeKv();
  await initializeThroughAuthorizationCode(namespace, kv);
  const accessRequest = new Request("https://openai-mcp.frihet.io/mcp", {
    headers: { Authorization: `Bearer ${ACCESS_0}` },
  });
  assert.equal(await isOAuthAccessTokenFamilyActive(
    namespace as unknown as DurableObjectNamespace,
    accessRequest,
    USER_ID,
  ), true);

  const first = exchangeFor("refresh_token", REFRESH_0, namespace, kv);
  const replay = exchangeFor("refresh_token", REFRESH_0, namespace, kv);
  await first.reserve(callbackOptions("refresh_token"), BINDING);
  await assert.rejects(
    () => replay.reserve(callbackOptions("refresh_token"), BINDING),
    (error: unknown) => error instanceof OAuthTokenFamilyGuardError
      && error.reason === "replay",
  );

  assert.equal(await isOAuthAccessTokenFamilyActive(
    namespace as unknown as DurableObjectNamespace,
    accessRequest,
    USER_ID,
  ), false);
  assert.equal(await isOAuthAccessTokenFamilyActive(
    namespace as unknown as DurableObjectNamespace,
    accessRequest,
    "another-user",
  ), false);

  const malformedNamespace = {
    idFromName: () => ({}) as DurableObjectId,
    get: () => ({
      fetch: async () => new Response("not-json", { status: 200 }),
    }) as unknown as DurableObjectStub,
  } as unknown as DurableObjectNamespace;
  assert.equal(await isOAuthAccessTokenFamilyActive(
    malformedNamespace,
    accessRequest,
    USER_ID,
  ), false);
});

test("a spent authorization code detected after the provider rejects it revokes the family", async () => {
  const namespace = new FakeDurableObjectNamespace();
  const kv = new FakeKv();
  await initializeThroughAuthorizationCode(namespace, kv);

  const replay = exchangeFor("authorization_code", CODE, namespace, kv);
  const settlement = await replay.settle(invalidGrant());
  assert.equal(settlement.response.status, 400);
  assert.equal(settlement.revokeGrant, true);
  assert.deepEqual(settlement.apiKeyBinding, BINDING);

  const current = exchangeFor("refresh_token", REFRESH_0, namespace, kv);
  await assert.rejects(
    () => current.reserve(callbackOptions("refresh_token"), BINDING),
    (error: unknown) => error instanceof OAuthTokenFamilyGuardError
      && error.reason === "revoked",
  );
});

test("unknown structured credentials cannot tombstone an active family", async () => {
  const namespace = new FakeDurableObjectNamespace();
  const kv = new FakeKv();
  await initializeThroughAuthorizationCode(namespace, kv);

  const unknown = `${USER_ID}:${GRANT_ID}:${"Z".repeat(32)}`;
  const unknownExchange = exchangeFor("refresh_token", unknown, namespace, kv);
  const rejected = await unknownExchange.settle(invalidGrant());
  assert.equal(rejected.revokeGrant, false);

  const current = exchangeFor("refresh_token", REFRESH_0, namespace, kv);
  await current.reserve(callbackOptions("refresh_token"), BINDING);
});

test("a provider success with widened token metadata is withheld and revokes the family", async () => {
  const namespace = new FakeDurableObjectNamespace();
  const kv = new FakeKv();
  kv.putJson(`grant:${USER_ID}:${GRANT_ID}`, {
    clientId: CLIENT_ID,
    resource: OPENAI_REVIEW_ORIGIN,
    authCodeId: await providerHash(CODE),
    expiresAt: Math.floor(Date.now() / 1000) + 30 * 24 * 60 * 60,
  });
  const exchange = exchangeFor("authorization_code", CODE, namespace, kv);
  await exchange.reserve(callbackOptions("authorization_code"), BINDING);

  const settlement = await exchange.settle(tokenResponse(REFRESH_0, {
    resource: "https://mcp.frihet.io",
  }));
  assert.equal(settlement.response.status, 400);
  assert.equal(settlement.revokeGrant, true);
  assert.deepEqual(settlement.apiKeyBinding, BINDING);
});

test("a legacy previous refresh token is treated as replay, never as family head", async () => {
  const namespace = new FakeDurableObjectNamespace();
  const kv = new FakeKv();
  kv.putJson(`grant:${USER_ID}:${GRANT_ID}`, {
    clientId: CLIENT_ID,
    resource: OPENAI_REVIEW_ORIGIN,
    refreshTokenId: await providerHash(REFRESH_1),
    previousRefreshTokenId: await providerHash(REFRESH_0),
    expiresAt: Math.floor(Date.now() / 1000) + 30 * 24 * 60 * 60,
  });

  const previous = exchangeFor("refresh_token", REFRESH_0, namespace, kv);
  await assert.rejects(
    () => previous.reserve(callbackOptions("refresh_token"), BINDING),
    (error: unknown) => error instanceof OAuthTokenFamilyGuardError
      && error.reason === "replay",
  );
  const current = exchangeFor("refresh_token", REFRESH_1, namespace, kv);
  await assert.rejects(
    () => current.reserve(callbackOptions("refresh_token"), BINDING),
    (error: unknown) => error instanceof OAuthTokenFamilyGuardError
      && error.reason === "revoked",
  );
});

test("RFC 7009 revocation is client-bound and refresh revocation tombstones the family", async () => {
  const namespace = new FakeDurableObjectNamespace();
  const kv = new FakeKv();
  await initializeThroughAuthorizationCode(namespace, kv);

  const attackerForm = new URLSearchParams({
    token: REFRESH_0,
    client_id: "attacker-client",
  });
  const attacker = OAuthTokenFamilyRevocation.fromForm(
    attackerForm,
    namespace as unknown as DurableObjectNamespace,
    kv as unknown as KVNamespace,
  );
  assert.ok(attacker);
  const attackerRequest = new Request("https://openai-mcp.frihet.io/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: attackerForm.toString(),
  });
  const protectedAttackerRequest = await attacker.protectRequest(attackerRequest, attackerForm);
  const protectedAttackerForm = new URLSearchParams(await protectedAttackerRequest.text());
  assert.equal(protectedAttackerForm.get("token"), "invalid");
  assert.equal((await attacker.settle(new Response(null, { status: 200 }))).revokeGrant, false);

  const ownerForm = new URLSearchParams({ token: REFRESH_0, client_id: CLIENT_ID });
  const owner = OAuthTokenFamilyRevocation.fromForm(
    ownerForm,
    namespace as unknown as DurableObjectNamespace,
    kv as unknown as KVNamespace,
  );
  assert.ok(owner);
  const ownerRequest = new Request("https://openai-mcp.frihet.io/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: ownerForm.toString(),
  });
  assert.equal(await owner.protectRequest(ownerRequest, ownerForm), ownerRequest);
  const ownerSettlement = await owner.settle(new Response(null, { status: 200 }));
  assert.equal(ownerSettlement.revokeGrant, true);
  assert.deepEqual(ownerSettlement.apiKeyBinding, BINDING);
});

test("same-client access-token revocation does not destroy the refresh family", async () => {
  const namespace = new FakeDurableObjectNamespace();
  const kv = new FakeKv();
  await initializeThroughAuthorizationCode(namespace, kv);
  kv.putJson(`token:${USER_ID}:${GRANT_ID}:${await providerHash(ACCESS_0)}`, {
    expiresAt: Math.floor(Date.now() / 1000) + 3600,
    grant: { clientId: CLIENT_ID },
  });

  const form = new URLSearchParams({ token: ACCESS_0, client_id: CLIENT_ID });
  const revocation = OAuthTokenFamilyRevocation.fromForm(
    form,
    namespace as unknown as DurableObjectNamespace,
    kv as unknown as KVNamespace,
  );
  assert.ok(revocation);
  const request = new Request("https://openai-mcp.frihet.io/token", {
    method: "POST",
    headers: { "Content-Type": "application/x-www-form-urlencoded" },
    body: form.toString(),
  });
  assert.equal(await revocation.protectRequest(request, form), request);
  assert.equal((await revocation.settle(new Response(null, { status: 200 }))).revokeGrant, false);

  const current = exchangeFor("refresh_token", REFRESH_0, namespace, kv);
  await current.reserve(callbackOptions("refresh_token"), BINDING);
});

async function reservedAuthorizationCode(
  grantResource: unknown,
): Promise<OAuthTokenFamilyExchange> {
  const namespace = new FakeDurableObjectNamespace();
  const kv = new FakeKv();
  kv.putJson(`grant:${USER_ID}:${GRANT_ID}`, {
    clientId: CLIENT_ID,
    ...(grantResource === undefined ? {} : { resource: grantResource }),
    authCodeId: await providerHash(CODE),
    expiresAt: Math.floor(Date.now() / 1000) + 30 * 24 * 60 * 60,
  });
  const exchange = exchangeFor("authorization_code", CODE, namespace, kv);
  await exchange.reserve(callbackOptions("authorization_code"), BINDING);
  return exchange;
}

for (const resource of OPENAI_REVIEW_OAUTH_RESOURCES) {
  test(`settle releases the token response when it echoes the grant resource ${resource}`, async () => {
    const exchange = await reservedAuthorizationCode(resource);
    const settlement = await exchange.settle(tokenResponse(REFRESH_0, { resource }));
    assert.equal(settlement.response.status, 200);
    assert.equal(settlement.revokeGrant, false);
  });
}

for (const [label, grantResource, responseResource] of [
  ["a response resource that differs from the grant", OPENAI_REVIEW_MCP_RESOURCE, OPENAI_REVIEW_ORIGIN],
  ["a grant without a stored resource", undefined, OPENAI_REVIEW_ORIGIN],
  ["a foreign grant resource echoed by the response", "https://mcp.frihet.io", "https://mcp.frihet.io"],
  ["a non-string grant resource", [OPENAI_REVIEW_MCP_RESOURCE], OPENAI_REVIEW_MCP_RESOURCE],
] as const) {
  test(`settle withholds tokens and revokes the family for ${label}`, async () => {
    const exchange = await reservedAuthorizationCode(grantResource);
    const settlement = await exchange.settle(tokenResponse(REFRESH_0, { resource: responseResource }));
    assert.equal(settlement.response.status, 400);
    assert.equal(settlement.revokeGrant, true);
  });
}

test("the exchange guard refuses to engage without the reviewed resource set", () => {
  const form = new URLSearchParams({ grant_type: "authorization_code", code: CODE });
  for (const accepted of [undefined, []]) {
    assert.throws(
      () => OAuthTokenFamilyExchange.fromForm(
        form,
        new FakeDurableObjectNamespace() as unknown as DurableObjectNamespace,
        new FakeKv() as unknown as KVNamespace,
        accepted as unknown as readonly string[],
        false,
      ),
      /reviewed resource set/u,
    );
  }
});

test("the exchange guard refuses to engage without an explicit sliding-renewal flag", () => {
  const form = new URLSearchParams({ grant_type: "authorization_code", code: CODE });
  for (const flag of [undefined, "true", 1]) {
    assert.throws(
      () => OAuthTokenFamilyExchange.fromForm(
        form,
        new FakeDurableObjectNamespace() as unknown as DurableObjectNamespace,
        new FakeKv() as unknown as KVNamespace,
        OPENAI_REVIEW_OAUTH_RESOURCES,
        flag as unknown as boolean,
      ),
      /sliding-renewal flag/u,
    );
  }
});
