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
  OAUTH_AUTHORITY_CODES,
  OAUTH_GRANT_ABSOLUTE_CAP_SECONDS,
  OAUTH_PROVISIONING_CONTRACT,
  OAUTH_RENEWAL_BACKOFF_MS,
  parseRenewedOAuthApiKey,
  renewOAuthApiKey,
  renewOAuthApiKeyBestEffort,
  shouldRenewOAuthApiKey,
  slideOAuthApiKey,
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
  assert.equal((await renewOAuthApiKeyBestEffort(ENV, OPENAI, current)).outcome, "renewed");
  assert.equal((await renewOAuthApiKeyBestEffort(ENV, CLAUDE, current)).outcome, "renewed");
  const fails: Array<[string, Parameters<typeof renewOAuthApiKeyBestEffort>[0], () => Promise<Response>]> = [
    ["missing secret", { FRIHET_API_BASE: ENV.FRIHET_API_BASE }, ok],
    ["bad api base", { ...ENV, FRIHET_API_BASE: "not a url" }, ok],
    ["500", ENV, async () => new Response("x", { status: 500 })],
    ["throws", ENV, async () => { throw new Error("net"); }],
    ["201", ENV, async () => new Response(JSON.stringify({ keyId: KEY_ID, expiresAt: inDays(30) }), { status: 201 })],
    ["bad json", ENV, async () => new Response("{", { status: 200 })],
    ["405 (pre-ERP)", ENV, async () => new Response("x", { status: 405 })],
    ["401", ENV, async () => new Response("x", { status: 401 })],
    ["400", ENV, async () => new Response("x", { status: 400 })],
    ["503", ENV, async () => new Response("x", { status: 503 })],
    ["timeout", ENV, async () => { throw new DOMException("t", "TimeoutError"); }],
    ["200 beyond one window", ENV, async () => new Response(JSON.stringify({ keyId: KEY_ID, expiresAt: inDays(40) }), { status: 200 })],
  ];
  for (const [label, env, fetchImpl] of fails) {
    impl = fetchImpl;
    assert.deepEqual(await renewOAuthApiKeyBestEffort(env, OPENAI, current), { outcome: "transient" }, label);
  }
  impl = async () => new Response(JSON.stringify({ code: "OAUTH_KEY_NOT_RENEWABLE" }), { status: 409 });
  assert.deepEqual(await renewOAuthApiKeyBestEffort(ENV, OPENAI, current), { outcome: "reconnect" }, "409");
  const rejections: Array<[string, () => Promise<Response>]> = [
    ["404", async () => new Response("x", { status: 404 })],
    ["200 with a foreign keyId", async () => new Response(JSON.stringify({ keyId: "ZzZzZzZzZzZzZzZzZzZz", expiresAt: inDays(30) }), { status: 200 })],
  ];
  for (const [label, fetchImpl] of rejections) {
    impl = fetchImpl;
    assert.deepEqual(await renewOAuthApiKeyBestEffort(ENV, OPENAI, current), { outcome: "rejected" }, label);
  }
  impl = ok;
  assert.deepEqual(await renewOAuthApiKeyBestEffort(
    { ...ENV, FRIHET_CLAUDE_OAUTH_API_KEY: SECRET }, CLAUDE, current,
  ), { outcome: "transient" }, "claude secret must differ from openai");
  assert.deepEqual(await renewOAuthApiKeyBestEffort(ENV, {
    uid: "u", keyId: KEY_ID, accessProfile: "full", oauthResource: "https://mcp.frihet.io",
  }, current), { outcome: "rejected" }, "full has no authority");
});

test("source pins: index.ts renews only on refresh, after reserve, and never returns refreshTokenTTL on refresh", () => {
  const source = readFileSync(fileURLToPath(new URL("../index.ts", import.meta.url)), "utf8");
  const reserve = source.indexOf("await exchange.reserve(options, apiKeyBinding);");
  const renew = source.indexOf("slideOAuthApiKey(", reserve);
  assert.ok(reserve > 0 && renew > reserve, "renewal call sits after reserve");
  assert.equal(source.indexOf("slideOAuthApiKey("), renew, "and is the only call site");
  assert.match(source.slice(reserve, renew), /slidingRenewal && options\.grantType === GrantType\.REFRESH_TOKEN/u);
  assert.match(source, /options\.grantType === GrantType\.AUTHORIZATION_CODE\s*\?\s*\{ refreshTokenTTL: slidingRenewal \? OAUTH_GRANT_ABSOLUTE_CAP_SECONDS : credentialTtlSeconds \}/u);
  // The key-lifetime guard stays the load-bearing idle cutoff.
  assert.match(source, /Number\.isFinite\(expiresAtMs\) && credentialTtlSeconds < 1\)/u);
  assert.match(source, /!Number\.isFinite\(expiresAtMs\)\s*\|\|\s*credentialTtlSeconds > 31 \* 24 \* 60 \* 60/u);
});

test("the grant cap, the DO fallback and the DO init bound agree (365 days <= 366); OFF keeps 30 days", () => {
  assert.equal(OAUTH_GRANT_ABSOLUTE_CAP_SECONDS, 365 * 24 * 60 * 60);
  assert.equal(OAUTH_PROVISIONING_CONTRACT.renewAbsoluteCapDays, 365);
  const family = readFileSync(fileURLToPath(new URL("../oauth-token-family.ts", import.meta.url)), "utf8");
  assert.match(family, /const REFRESH_TOKEN_TTL_MS = 30 \* 24 \* 60 \* 60 \* 1000;/u);
  assert.match(family, /const SLIDING_REFRESH_TOKEN_TTL_MS = 365 \* 24 \* 60 \* 60 \* 1000;/u);
  const store = readFileSync(fileURLToPath(new URL("../oauth-state-store.ts", import.meta.url)), "utf8");
  assert.match(store, /expiresAtMs > Date\.now\(\) \+ 366 \* 24 \* 60 \* 60 \* 1000/u);
  assert.match(store, /const SLIDING_GRANT_REPLACEMENT_HORIZON_MS = 365 \* 24 \* 60 \* 60 \* 1000;/u);
});

test("shouldRenewOAuthApiKey: renew only below 29 days, while the grant covers the furthest accepted expiry, and outside any back-off", () => {
  const now = 1_800_000_000_000;
  const key = (days: number) => new Date(now + days * DAY_MS).toISOString();
  assert.equal(shouldRenewOAuthApiKey(key(20), now + 300 * DAY_MS, undefined, now), true);
  assert.equal(shouldRenewOAuthApiKey(key(28.9), now + 300 * DAY_MS, undefined, now), true);
  assert.equal(shouldRenewOAuthApiKey(key(29), now + 300 * DAY_MS, undefined, now), false, "hourly refreshes stay off the authority");
  // LOW-2: the parser accepts up to 31 days ahead, so the grant must cover 31.
  assert.equal(shouldRenewOAuthApiKey(key(1), now + 31 * DAY_MS, undefined, now), true, "grant covers the furthest accepted expiry");
  assert.equal(shouldRenewOAuthApiKey(key(1), now + 31 * DAY_MS - 1, undefined, now), false, "an accepted renewal could outlive the grant");
  assert.equal(shouldRenewOAuthApiKey(key(1), undefined, undefined, now), false);
  assert.equal(shouldRenewOAuthApiKey("not a date", now + 300 * DAY_MS, undefined, now), false);
  // MEDIUM-2: back-off.
  assert.equal(shouldRenewOAuthApiKey(key(20), now + 300 * DAY_MS, now + 1, now), false, "inside the back-off");
  assert.equal(shouldRenewOAuthApiKey(key(20), now + 300 * DAY_MS, now, now), true, "back-off ends at its instant");
  for (const ignored of ["9999999999999", Number.NaN, null, {}]) {
    assert.equal(shouldRenewOAuthApiKey(key(20), now + 300 * DAY_MS, ignored, now), true, String(ignored));
  }
});

test("LOW-2: no expiry the parser accepts can outlive a grant the gate admitted", () => {
  const now = Date.now();
  const grant = now + 31 * DAY_MS;
  assert.equal(shouldRenewOAuthApiKey(inDays(1), grant, undefined, now), true);
  // The furthest expiry the parser accepts is exactly the grant's.
  const furthest = new Date(now + 31 * DAY_MS - 1000).toISOString();
  assert.equal(parseRenewedOAuthApiKey({ keyId: KEY_ID, expiresAt: furthest }, OPENAI, inDays(1)), furthest);
  assert.ok(Date.parse(furthest) <= grant);
  assert.equal(parseRenewedOAuthApiKey({ keyId: KEY_ID, expiresAt: new Date(now + 31 * DAY_MS + 1000).toISOString() }, OPENAI, inDays(1)), undefined);
});

test("the approved (flag OFF) OpenAI privacy literal and date are untouched in index.ts", () => {
  const source = readFileSync(fileURLToPath(new URL("../index.ts", import.meta.url)), "utf8");
  assert.match(source, /refresh tokens no later than 30 days, and the bound backend credential no later than its grant/u);
  assert.match(source, /OPENAI_PRIVACY_LAST_UPDATED = "October 8, 2026"/u);
});

test("a failing renewal logs safely even when the binding's keyId is not a string", async (context) => {
  const logged = context.mock.method(console, "error", () => {});
  context.mock.method(globalThis, "fetch", async () => new Response("x", { status: 500 }));
  for (const keyId of [undefined, null, 42, {}] as unknown[]) {
    const result = await renewOAuthApiKeyBestEffort(
      ENV, { ...OPENAI, keyId } as never, inDays(5),
    );
    assert.deepEqual(result, { outcome: "transient" });
  }
  assert.ok(logged.mock.calls.length >= 4, "each failure was logged, none threw");
});

test("the provider default refreshTokenTTL stays main's 30 days; only the flag-ON code exchange sets the cap", () => {
  assert.equal(OAUTH_PROVIDER_REVIEW_OPTIONS.refreshTokenTTL, 2592000);
});

test("a successful renewal is logged at info level, only failures use console.error", async (context) => {
  const info = context.mock.method(console, "info", () => {});
  const error = context.mock.method(console, "error", () => {});
  context.mock.method(globalThis, "fetch", async () =>
    new Response(JSON.stringify({ keyId: KEY_ID, expiresAt: inDays(30) }), { status: 200 }));
  assert.equal((await renewOAuthApiKeyBestEffort(ENV, OPENAI, inDays(5))).outcome, "renewed");
  assert.equal(info.mock.calls.length, 1);
  assert.match(String(info.mock.calls[0].arguments[0]), /"outcome":"renewed"/u);
  assert.equal(error.mock.calls.length, 0);
});

test("LOW-1: every R3 `renew` row agrees with the status-only renewal classification", async (context) => {
  let status = 0;
  context.mock.method(globalThis, "fetch", async () => new Response("{}", { status }));
  context.mock.method(console, "error", () => {});
  const renewRows = Object.entries(OAUTH_AUTHORITY_CODES)
    .filter(([, entry]) => (entry.endpoints as readonly string[]).includes("renew"));
  assert.ok(renewRows.length >= 9, "the table still lists renew rows");
  for (const [code, entry] of renewRows) {
    status = entry.status;
    const { outcome } = await renewOAuthApiKeyBestEffort(ENV, OPENAI, inDays(5));
    if (entry.action === "retry") assert.equal(outcome, "transient", code);
    else if (entry.action === "reconnect") assert.equal(outcome, "reconnect", code);
    else if (entry.status === 404) assert.equal(outcome, "rejected", code);
    else {
      // Documented divergence: 405/401/400 `stop` rows back off 24 h instead.
      assert.ok([405, 401, 400].includes(entry.status), `${code}: undocumented stop row`);
      assert.equal(outcome, "transient", code);
    }
  }
});

/** Drives the production slideOAuthApiKey hourly over one key's life. */
async function patchesOverOneKeyLife(
  context: { mock: { method: (...args: never[]) => unknown } },
  answer: () => Response,
): Promise<{ patches: number; renewals: number }> {
  const t0 = 1_800_000_000_000;
  let now = t0;
  (context.mock.method as (o: object, n: string, f: unknown) => unknown)(Date, "now", () => now);
  (context.mock.method as (o: object, n: string, f: unknown) => unknown)(console, "error", () => {});
  (context.mock.method as (o: object, n: string, f: unknown) => unknown)(console, "info", () => {});
  let patches = 0;
  (context.mock.method as (o: object, n: string, f: unknown) => unknown)(globalThis, "fetch", async () => {
    patches += 1;
    return answer();
  });
  const grantExpiresAtMs = t0 + 365 * DAY_MS;
  let props: { apiKeyExpiresAt: string; renewalBackoffUntil?: number } = {
    apiKeyExpiresAt: new Date(t0 + 30 * DAY_MS).toISOString(),
  };
  let renewals = 0;
  // Hourly refresh until the CURRENT key is within the validate cutoff.
  for (now = t0 + 3_600_000; Date.parse(props.apiKeyExpiresAt) - now > 61_000 && now < t0 + 60 * DAY_MS; now += 3_600_000) {
    const next = await slideOAuthApiKey(ENV, OPENAI, props, grantExpiresAtMs);
    assert.notEqual(next, "reconnect");
    if (next === "reconnect") break;
    if (next.apiKeyExpiresAt !== props.apiKeyExpiresAt) renewals += 1;
    props = next;
  }
  return { patches, renewals };
}

test("MEDIUM-2 boundaries: hourly refresh with the PATCH always failing costs at most 31 attempts per key life (was 695)", async (context) => {
  for (const status of [500, 503, 405, 401, 400]) {
    const { patches, renewals } = await patchesOverOneKeyLife(context, () => new Response("x", { status }));
    assert.equal(renewals, 0);
    assert.ok(patches >= 28 && patches <= 31, `${status}: ${patches} attempts`);
    context.mock.restoreAll();
  }
});

test("MEDIUM-2: a definitive rejection (404, foreign keyId) costs exactly one attempt for the rest of that key's life", async (context) => {
  for (const answer of [
    () => new Response("x", { status: 404 }),
    () => new Response(JSON.stringify({ keyId: "ZzZzZzZzZzZzZzZzZzZz", expiresAt: inDays(30) }), { status: 200 }),
  ]) {
    const { patches } = await patchesOverOneKeyLife(context, answer);
    assert.equal(patches, 1);
    context.mock.restoreAll();
  }
});

test("MEDIUM-2: a healthy authority costs at most one PATCH per day of activity", async (context) => {
  const { patches, renewals } = await patchesOverOneKeyLife(context, () => new Response(JSON.stringify({
    keyId: KEY_ID, expiresAt: new Date(Date.now() + 30 * DAY_MS).toISOString(),
  }), { status: 200 }));
  // 60 days of hourly refreshes (loop bound): every PATCH renews, and the next
  // is due only once the key drops below 29 days (25 h later with hourly refresh).
  assert.equal(patches, renewals);
  assert.ok(patches >= 55 && patches <= 60, `${patches} PATCHes in 60 days`);
});

test("MEDIUM-2: an authority that caps the key (no-op or short renewal) is not asked again for that key", async (context) => {
  // Always answers the SAME expiry (the ERP's createdAt + 365 d cap).
  const capped = new Date(1_800_000_000_000 + 30 * DAY_MS).toISOString();
  const { patches } = await patchesOverOneKeyLife(context, () => new Response(JSON.stringify({ keyId: KEY_ID, expiresAt: capped }), { status: 200 }));
  assert.equal(patches, 1);
});

test("slideOAuthApiKey persists and clears renewalBackoffUntil exactly", async (context) => {
  const now = 1_800_000_000_000;
  context.mock.method(Date, "now", () => now);
  context.mock.method(console, "error", () => {});
  context.mock.method(console, "info", () => {});
  let answer = () => new Response("x", { status: 503 });
  context.mock.method(globalThis, "fetch", async () => answer());
  const key = new Date(now + 10 * DAY_MS).toISOString();
  const grant = now + 300 * DAY_MS;
  const base = { apiKeyExpiresAt: key, keep: "me" };
  const transient = await slideOAuthApiKey(ENV, OPENAI, base, grant);
  assert.deepEqual(transient, { ...base, renewalBackoffUntil: now + OAUTH_RENEWAL_BACKOFF_MS });
  assert.equal(await slideOAuthApiKey(ENV, OPENAI, transient, grant), transient, "same object while backing off");
  answer = () => new Response("x", { status: 404 });
  const rejected = await slideOAuthApiKey(ENV, OPENAI, { ...base, renewalBackoffUntil: now - 1 }, grant);
  assert.deepEqual(rejected, { ...base, renewalBackoffUntil: Date.parse(key) });
  answer = () => new Response("x", { status: 409 });
  assert.equal(
    await slideOAuthApiKey(ENV, OPENAI, { ...base, renewalBackoffUntil: now - 1 }, grant),
    "reconnect",
    "LOW-5: a 409 is the caller's cue to revoke the family, never a persisted back-off",
  );
  const renewedAt = new Date(now + 30 * DAY_MS).toISOString();
  answer = () => new Response(JSON.stringify({ keyId: KEY_ID, expiresAt: renewedAt }), { status: 200 });
  const renewed = await slideOAuthApiKey(ENV, OPENAI, { ...base, renewalBackoffUntil: now - 1 }, grant);
  assert.deepEqual(renewed, { ...base, apiKeyExpiresAt: renewedAt }, "a full renewal clears the back-off");
  assert.equal(await slideOAuthApiKey(ENV, OPENAI, base, undefined), base, "unknown grant: no call, same object");
});

test("LOW-1: the renewal PATCH is bounded by a 5 s abort signal, and an abort degrades to transient", async (context) => {
  const requested: number[] = [];
  const signals: AbortSignal[] = [];
  const controller = new AbortController();
  context.mock.method(AbortSignal, "timeout", (ms: number) => {
    requested.push(ms);
    return controller.signal;
  });
  context.mock.method(console, "error", () => {});
  context.mock.method(globalThis, "fetch", (_url: unknown, init?: RequestInit) => new Promise<Response>((_resolve, reject) => {
    signals.push(init!.signal!);
    init!.signal!.addEventListener("abort", () => reject(init!.signal!.reason));
    controller.abort(new DOMException("timed out", "TimeoutError"));
  }));
  assert.deepEqual(await renewOAuthApiKeyBestEffort(ENV, CLAUDE, inDays(5)), { outcome: "transient" });
  assert.deepEqual(requested, [5_000], "kills a longer (or missing) renewal timeout");
  assert.equal(signals[0], controller.signal, "the PATCH carries that very signal");
});
