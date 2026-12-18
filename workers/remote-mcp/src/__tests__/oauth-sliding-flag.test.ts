/**
 * OAUTH_SLIDING_RENEWAL decouples the Worker deploy from the ERP: with the
 * flag absent (or any value but "true"/"1") the Worker serves exactly what
 * main served. The page hashes below were captured from origin/main f5b070a
 * through the production Worker entry point (same loader as this file), so a
 * flag-OFF regression in any served lifetime copy fails here.
 *
 * Lifetimes with the flag OFF are pinned behaviourally next to their code:
 * - code exchange keeps refreshTokenTTL = key lifetime and refresh never
 *   PATCHes: oauth-sliding-production.test.ts "flag OFF (...)";
 * - new token family falls back to 30 days: oauth-token-family.test.ts
 *   "flag OFF (main): a new family keeps the 30-day fallback";
 * - grant-replacement horizon stays 31 days: oauth-state-store.test.ts, main's
 *   own "grant replacement: a retried commit keeps the outbox, and the horizon
 *   ends it" test, unchanged;
 * - expired key is not revoked: oauth-sliding-production.test.ts "expired key,
 *   flag OFF";
 * and by the constant pins at the end of this file.
 */
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { register } from "node:module";
import { before, test } from "node:test";
import { fileURLToPath } from "node:url";

import { OAUTH_PROVIDER_REVIEW_OPTIONS } from "../../../../src/openai-review-oauth.ts";
import { getLoginPage } from "../login-page.ts";
import { isOAuthSlidingRenewalEnabled, servedLoginPage, SLIDING_RENEWAL_COPY, withSlidingRenewalCopy } from "../oauth-sliding-renewal.ts";

type Handler = { fetch(request: Request, env: unknown, ctx: unknown): Promise<Response> };
let production: Handler;

before(async () => {
  register(new URL("./support/production-index-loader.mjs", import.meta.url));
  production = (await import("../index.ts") as unknown as { default: Handler }).default;
});

/** status (pages only), length and sha256 captured from origin/main f5b070a. */
const MAIN_PAGES = {
  "openai/privacy": "200 6946 f227b2da1cf9cbf62f174312327129949f547c8661139de6c1b8ea985f09da45",
  "openai/support": "200 3755 4c20b7ca09c486cd7c127d2352dcc5a201d3799aca4d86f40f193deea99209c2",
  "claude/privacy": "200 2299 a8df72b43f444e799f46c270701151748cfb1ba7806f1f327da64b014d56b585",
  "claude/support": "200 1427 130ef7127eefec2e99e2d505305120529ccbd6a600fc3acc8686cc75d7875095",
  "login:claude": "13184 59dfc4fc0b44fdf720c8fb60676c3d5842727c5dc2831e41d18b825659676eeb",
  "login:openai": "15021 8ef66bdf5d9067587ca010ce1692c4c41f1e5e8ba7d7f6e3379ecce7935e9b16",
  "login:full": "12280 02a723d1a648d2b3b6aabf4ad781d8554f1419b3c7dbb01419fa70a73a6e0275",
} as const;

const sha = (text: string) => createHash("sha256").update(text).digest("hex");
const ORIGINS = { openai: "https://openai-mcp.frihet.io", claude: "https://claude-mcp.frihet.io" } as const;

async function servedPages(flag: string | null): Promise<Record<keyof typeof MAIN_PAGES, string>> {
  const base = {
    FRIHET_API_BASE: "https://api.frihet.io/v1",
    COOKIE_ENCRYPTION_KEY: "k".repeat(64),
    ...(flag === null ? {} : { OAUTH_SLIDING_RENEWAL: flag }),
  };
  const envs = {
    openai: { ...base, FRIHET_OPENAI_MODE: "true", FRIHET_TOOL_MODE: "full" },
    claude: { ...base, FRIHET_OPENAI_MODE: "false", FRIHET_CLAUDE_MODE: "true", FRIHET_TOOL_MODE: "grouped" },
  };
  const out: Record<string, string> = {};
  const bodies: Record<string, string> = {};
  for (const profile of ["openai", "claude"] as const) {
    for (const path of ["/privacy", "/support"]) {
      const response = await production.fetch(new Request(`${ORIGINS[profile]}${path}`), envs[profile], { waitUntil() {}, passThroughOnException() {} });
      const body = await response.text();
      out[`${profile}${path}`] = `${response.status} ${body.length} ${sha(body)}`;
      bodies[`${profile}${path}`] = body;
    }
  }
  for (const accessProfile of ["claude", "openai", "full"] as const) {
    const html = servedLoginPage(getLoginPage({
      stateKey: "state", clientId: "client", firebaseProjectId: "project", accessProfile,
      clientName: "Client", redirectUri: "https://claude.ai/api/mcp/auth_callback",
    }), accessProfile, flag === null ? {} : { OAUTH_SLIDING_RENEWAL: flag });
    out[`login:${accessProfile}`] = `${html.length} ${sha(html)}`;
    bodies[`login:${accessProfile}`] = html;
  }
  lastBodies = bodies;
  return out as Record<keyof typeof MAIN_PAGES, string>;
}
let lastBodies: Record<string, string> = {};

for (const flag of [null, "", "false", "0", "off", "TRUE", " true", "yes"]) {
  test(`flag OFF (${JSON.stringify(flag)}): every served lifetime page is byte-identical to main`, async () => {
    assert.equal(isOAuthSlidingRenewalEnabled(flag === null ? {} : { OAUTH_SLIDING_RENEWAL: flag }), false);
    assert.deepEqual(await servedPages(flag), MAIN_PAGES);
  });
}

for (const flag of ["true", "1"]) {
  test(`flag ON (${flag}): exactly the lifetime pages change, and none keeps a 30-day-only promise`, async () => {
    const pages = await servedPages(flag);
    for (const unchanged of ["openai/support", "login:openai", "login:full"] as const) {
      assert.equal(pages[unchanged], MAIN_PAGES[unchanged], unchanged);
    }
    for (const changed of ["openai/privacy", "claude/privacy", "claude/support", "login:claude"] as const) {
      assert.notEqual(pages[changed], MAIN_PAGES[changed], changed);
      assert.match(pages[changed], /^(200 )?\d+ [0-9a-f]{64}$/u);
    }
    const body = lastBodies;
    assert.match(body["openai/privacy"], /Last updated: December 18, 2026/u);
    assert.match(body["openai/privacy"], /The bound backend credential expires within 30 days unless renewed while the connection is in use, and no later than its grant\. Refresh tokens and the OAuth grant records are retained no longer than 365 days after you connect/u);
    assert.doesNotMatch(body["openai/privacy"], /refresh tokens no later than 30 days/u);
    assert.match(body["claude/support"], /Credentials expire within 30 days unless renewed while the connection is in use, and no later than 365 days after you connect\./u);
    assert.match(body["claude/privacy"], /the refresh authorization and the OAuth grant records end no later than 365 days after you connect/u);
    assert.doesNotMatch(body["claude/privacy"], /refresh authorization expire within 30 days/u);
    assert.match(body["login:claude"], /within 30 days unless renewed while the connection is in use, and no later than 365 days after you connect; reconnect/u);
    // The copy never claims more than the mechanism guarantees: no "without
    // use" idle promise (renewal can fail or be backed off) and no approval.
    for (const text of Object.values(body)) {
      assert.doesNotMatch(text, /without use|approved/iu);
    }
  });
}

test("copy swaps are exact: a missing or duplicated anchor throws instead of serving the old promise", () => {
  assert.throws(() => withSlidingRenewalCopy("nothing here", SLIDING_RENEWAL_COPY.claudeSupport), /exactly once/u);
  const twice = "Credentials expire within 30 days. Credentials expire within 30 days.";
  assert.throws(() => withSlidingRenewalCopy(twice, SLIDING_RENEWAL_COPY.claudeSupport), /exactly once/u);
  // "$&"-style replacement patterns in the new copy are never interpreted.
  assert.equal(withSlidingRenewalCopy("a X b", [["X", "$&$&"]]), "a $&$& b");
});

test("flag OFF lifetime constants keep main's values", () => {
  assert.equal(OAUTH_PROVIDER_REVIEW_OPTIONS.refreshTokenTTL, 2592000, "main provider default (30 d)");
  assert.equal(OAUTH_PROVIDER_REVIEW_OPTIONS.accessTokenTTL, 3600);
  const read = (file: string) => readFileSync(fileURLToPath(new URL(`../${file}`, import.meta.url)), "utf8");
  assert.match(read("oauth-token-family.ts"), /const REFRESH_TOKEN_TTL_MS = 30 \* 24 \* 60 \* 60 \* 1000;/u);
  assert.match(read("oauth-token-family.ts"), /slidingRenewal \? SLIDING_REFRESH_TOKEN_TTL_MS : REFRESH_TOKEN_TTL_MS/u);
  const store = read("oauth-state-store.ts");
  assert.match(store, /const STATE_RECONCILE_HORIZON_MS = 31 \* 24 \* 60 \* 60 \* 1000;/u);
  assert.match(store, /\? SLIDING_GRANT_REPLACEMENT_HORIZON_MS\s*: STATE_RECONCILE_HORIZON_MS\)/u);
  assert.match(read("index.ts"), /refreshTokenTTL: slidingRenewal \? OAUTH_GRANT_ABSOLUTE_CAP_SECONDS : credentialTtlSeconds/u);
});
