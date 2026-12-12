import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

import { OAUTH_PROVIDER_REVIEW_OPTIONS } from "../../../../src/openai-review-oauth.ts";
import {
  OAUTH_API_KEY_PROVISIONING_URL,
  CLAUDE_OAUTH_API_KEY_PROVISIONING_URL,
} from "../api-url.ts";
import {
  OAUTH_GRANT_ABSOLUTE_CAP_SECONDS,
  OAUTH_PROVISIONING_CONTRACT,
  parseRenewedOAuthApiKey,
  renewOAuthApiKey,
  renewOAuthApiKeyBestEffort,
  shouldRenewOAuthApiKey,
} from "../oauth-provisioning.ts";

const DAY_MS = 24 * 60 * 60 * 1000;
const SECRET = "s".repeat(40);
const KEY_ID = "AbCdEfGhIjKlMnOpQrSt";
const OPENAI = {
  uid: "firebase-user",
  keyId: KEY_ID,
  accessProfile: "openai",
  oauthResource: "https://openai-mcp.frihet.io",
} as const;
const CLAUDE_CORRELATION = "0b9d3f43-6f57-4c9b-8a53-1c5a9e5d7a11";
const CLAUDE = {
  uid: "firebase-user",
  keyId: KEY_ID,
  accessProfile: "claude",
  oauthResource: "https://claude-mcp.frihet.io",
  correlationId: CLAUDE_CORRELATION,
} as const;
const ENV = { FRIHET_OAUTH_API_KEY: SECRET, FRIHET_CLAUDE_OAUTH_API_KEY: "c".repeat(40), FRIHET_API_BASE: "https://api.frihet.io" };
const inDays = (days: number) => new Date(Date.now() + days * DAY_MS).toISOString();

test("renewOAuthApiKey sends an owner-bound PATCH with the service secret only, no redirects", async () => {
  let seen: { url: string; init?: RequestInit } | undefined;
  await renewOAuthApiKey(OAUTH_API_KEY_PROVISIONING_URL, SECRET, OPENAI, async (url, init) => {
    seen = { url: String(url), init };
    return new Response("{}", { status: 200 });
  });
  assert.equal(seen?.url, OAUTH_API_KEY_PROVISIONING_URL);
  assert.equal(seen?.init?.method, "PATCH");
  assert.equal(seen?.init?.redirect, "manual");
  assert.ok(seen?.init?.signal, "bounded by a timeout");
  assert.deepEqual(seen?.init?.headers, { "Content-Type": "application/json", "x-frihet-oauth-key": SECRET });
  assert.deepEqual(JSON.parse(String(seen?.init?.body)), { uid: OPENAI.uid, keyId: KEY_ID });
  // Wire parity with the ERP golden: method and request keys are the contract's.
  assert.equal(seen?.init?.method, OAUTH_PROVISIONING_CONTRACT.renewMethod);
  assert.deepEqual(Object.keys(JSON.parse(String(seen?.init?.body))).sort(), [...OAUTH_PROVISIONING_CONTRACT.renewRequestKeys]);

  await renewOAuthApiKey(CLAUDE_OAUTH_API_KEY_PROVISIONING_URL, SECRET, CLAUDE, async (_url, init) => {
    seen = { url: "", init };
    return new Response("{}", { status: 200 });
  });
  // Claude with a bound correlation: body is STILL exactly the contract keys.
  assert.deepEqual(Object.keys(JSON.parse(String(seen?.init?.body))).sort(), [...OAUTH_PROVISIONING_CONTRACT.renewRequestKeys]);
  assert.deepEqual(JSON.parse(String(seen?.init?.body)), { uid: CLAUDE.uid, keyId: KEY_ID });
});

test("renewOAuthApiKey refuses untrusted URLs, weak secrets, bad keyIds, bad correlations and the full profile before any fetch", () => {
  const never = async () => { throw new Error("fetch must not run"); };
  assert.throws(() => renewOAuthApiKey("https://evil.example/oauth", SECRET, OPENAI, never), /not trusted/u);
  assert.throws(() => renewOAuthApiKey(CLAUDE_OAUTH_API_KEY_PROVISIONING_URL, SECRET, OPENAI, never), /not trusted/u);
  assert.throws(() => renewOAuthApiKey(OAUTH_API_KEY_PROVISIONING_URL, "short", OPENAI, never), /service authentication/u);
  assert.throws(() => renewOAuthApiKey(OAUTH_API_KEY_PROVISIONING_URL, SECRET, { ...OPENAI, keyId: "bad" }, never), /identifier/u);
    assert.throws(() => renewOAuthApiKey(OAUTH_API_KEY_PROVISIONING_URL, SECRET, {
    uid: "u", keyId: KEY_ID, accessProfile: "full", oauthResource: "https://mcp.frihet.io",
  }, never), /exact OpenAI or Claude/u);
});

test("renewOAuthApiKey surfaces a redirect as an error instead of following it", async () => {
  await assert.rejects(() => renewOAuthApiKey(OAUTH_API_KEY_PROVISIONING_URL, SECRET, OPENAI, async () =>
    new Response(null, { status: 302, headers: { Location: "https://evil.example" } })));
});

test("parseRenewedOAuthApiKey accepts only the exact tuple and never moves expiry backwards", () => {
  const current = inDays(2);
  const good = inDays(30);
  assert.equal(parseRenewedOAuthApiKey({ keyId: KEY_ID, expiresAt: good }, OPENAI, current), good);
  assert.equal(parseRenewedOAuthApiKey({ keyId: KEY_ID, expiresAt: current }, OPENAI, current), current, "already at cap: no-op renewal is fine");
  for (const payload of [
    null, [], "x", {},
    { keyId: KEY_ID },
    { keyId: KEY_ID, expiresAt: good, apiKey: `fri_${"A".repeat(43)}` },
    { keyId: "ZzZzZzZzZzZzZzZzZzZz", expiresAt: good },
    { keyId: KEY_ID, expiresAt: 123 },
    { keyId: KEY_ID, expiresAt: "2030-01-01" },
    { keyId: KEY_ID, expiresAt: inDays(1) },
    { keyId: KEY_ID, expiresAt: new Date(Date.now() + 30_000).toISOString() },
    { keyId: KEY_ID, expiresAt: inDays(32) },
  ]) {
    assert.equal(parseRenewedOAuthApiKey(payload, OPENAI, current), undefined, JSON.stringify(payload));
  }
});

test("renewOAuthApiKeyBestEffort never throws, whatever the environment or authority does", async (context) => {
  const current = inDays(5);
  const ok = async () => new Response(JSON.stringify({ keyId: KEY_ID, expiresAt: inDays(30) }), { status: 200 });
  let impl: (url: string | URL | Request, init?: RequestInit) => Promise<Response> = ok;
  context.mock.method(globalThis, "fetch", (url: string | URL | Request, init?: RequestInit) => impl(url, init));
  assert.ok(await renewOAuthApiKeyBestEffort(ENV, OPENAI, current));
  assert.ok(await renewOAuthApiKeyBestEffort(ENV, CLAUDE, current));
  const fails: Array<[string, Parameters<typeof renewOAuthApiKeyBestEffort>[0], () => Promise<Response>]> = [
    ["missing secret", { FRIHET_API_BASE: ENV.FRIHET_API_BASE }, ok],
    ["bad api base", { ...ENV, FRIHET_API_BASE: "not a url" }, ok],
    ["500", ENV, async () => new Response("x", { status: 500 })],
    ["throws", ENV, async () => { throw new Error("net"); }],
    ["201", ENV, async () => new Response(JSON.stringify({ keyId: KEY_ID, expiresAt: inDays(30) }), { status: 201 })],
    ["bad json", ENV, async () => new Response("{", { status: 200 })],
  ];
  for (const [label, env, fetchImpl] of fails) {
    impl = fetchImpl;
    assert.equal(await renewOAuthApiKeyBestEffort(env, OPENAI, current), undefined, label);
  }
  impl = ok;
  assert.equal(await renewOAuthApiKeyBestEffort(
    { ...ENV, FRIHET_CLAUDE_OAUTH_API_KEY: SECRET }, CLAUDE, current,
  ), undefined, "claude secret must differ from openai");
  assert.equal(await renewOAuthApiKeyBestEffort(ENV, {
    uid: "u", keyId: KEY_ID, accessProfile: "full", oauthResource: "https://mcp.frihet.io",
  }, current), undefined, "full has no authority");
});

test("source pins: index.ts renews only on refresh, after reserve, and never returns refreshTokenTTL on refresh", () => {
  const source = readFileSync(fileURLToPath(new URL("../index.ts", import.meta.url)), "utf8");
  const reserve = source.indexOf("await exchange.reserve(options, apiKeyBinding);");
  const renew = source.indexOf("renewOAuthApiKeyBestEffort(", reserve);
  assert.ok(reserve > 0 && renew > reserve, "renewal call sits after reserve");
  assert.match(source.slice(reserve, renew), /options\.grantType === GrantType\.REFRESH_TOKEN/u);
  assert.match(source, /options\.grantType === GrantType\.AUTHORIZATION_CODE\s*\?\s*\{ refreshTokenTTL: OAUTH_GRANT_ABSOLUTE_CAP_SECONDS \}/u);
  assert.doesNotMatch(source, /refreshTokenTTL: credentialTtlSeconds/u);
  // The key-lifetime guard stays the load-bearing idle cutoff.
  assert.match(source, /credentialTtlSeconds < 1\s*\|\|\s*credentialTtlSeconds > 31 \* 24 \* 60 \* 60/u);
});

test("the grant cap, the DO fallback and the DO init bound agree (365 days <= 366)", () => {
  assert.equal(OAUTH_GRANT_ABSOLUTE_CAP_SECONDS, 365 * 24 * 60 * 60);
  assert.equal(OAUTH_PROVISIONING_CONTRACT.renewAbsoluteCapDays, 365);
  const family = readFileSync(fileURLToPath(new URL("../oauth-token-family.ts", import.meta.url)), "utf8");
  assert.match(family, /const REFRESH_TOKEN_TTL_MS = 365 \* 24 \* 60 \* 60 \* 1000;/u);
  const store = readFileSync(fileURLToPath(new URL("../oauth-state-store.ts", import.meta.url)), "utf8");
  assert.match(store, /expiresAtMs > Date\.now\(\) \+ 366 \* 24 \* 60 \* 60 \* 1000/u);
});

test("shouldRenewOAuthApiKey: renew only when the key is below 29 days AND the grant covers a full window; unknown grant fails closed", () => {
  const now = 1_800_000_000_000;
  const key = (days: number) => new Date(now + days * DAY_MS).toISOString();
  assert.equal(shouldRenewOAuthApiKey(key(20), now + 300 * DAY_MS, now), true);
  assert.equal(shouldRenewOAuthApiKey(key(28.9), now + 300 * DAY_MS, now), true);
  assert.equal(shouldRenewOAuthApiKey(key(29), now + 300 * DAY_MS, now), false, "hourly refreshes stay off the authority");
  assert.equal(shouldRenewOAuthApiKey(key(1), now + 30 * DAY_MS, now), true, "grant covers exactly one window");
  assert.equal(shouldRenewOAuthApiKey(key(1), now + 30 * DAY_MS - 1, now), false, "the key must never outlive its grant");
  assert.equal(shouldRenewOAuthApiKey(key(1), undefined, now), false);
  assert.equal(shouldRenewOAuthApiKey("not a date", now + 300 * DAY_MS, now), false);
});

test("the OpenAI privacy notice no longer promises 30-day refresh tokens and carries the new date", () => {
  const source = readFileSync(fileURLToPath(new URL("../index.ts", import.meta.url)), "utf8");
  assert.doesNotMatch(source, /refresh tokens no later than 30 days/u);
  assert.match(source, /access to the connector expires after about 30 days without use, and no later than 365 days after you connect/u);
  assert.match(source, /OPENAI_PRIVACY_LAST_UPDATED = "December 1, 2026"/u);
});

test("a failing renewal logs safely even when the binding's keyId is not a string", async (context) => {
  const logged = context.mock.method(console, "error", () => {});
  context.mock.method(globalThis, "fetch", async () => new Response("x", { status: 500 }));
  for (const keyId of [undefined, null, 42, {}] as unknown[]) {
    const result = await renewOAuthApiKeyBestEffort(
      ENV, { ...OPENAI, keyId } as never, inDays(5),
    );
    assert.equal(result, undefined);
  }
  assert.ok(logged.mock.calls.length >= 4, "each failure was logged, none threw");
});

test("the provider default refreshTokenTTL equals the absolute connection cap the callback sets", () => {
  assert.equal(OAUTH_PROVIDER_REVIEW_OPTIONS.refreshTokenTTL, OAUTH_GRANT_ABSOLUTE_CAP_SECONDS);
});

test("a successful renewal is logged at info level, only failures use console.error", async (context) => {
  const info = context.mock.method(console, "info", () => {});
  const error = context.mock.method(console, "error", () => {});
  context.mock.method(globalThis, "fetch", async () =>
    new Response(JSON.stringify({ keyId: KEY_ID, expiresAt: inDays(30) }), { status: 200 }));
  assert.ok(await renewOAuthApiKeyBestEffort(ENV, OPENAI, inDays(5)));
  assert.equal(info.mock.calls.length, 1);
  assert.match(String(info.mock.calls[0].arguments[0]), /"outcome":"renewed"/u);
  assert.equal(error.mock.calls.length, 0);
});
