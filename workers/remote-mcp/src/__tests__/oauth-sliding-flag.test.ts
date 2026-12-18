/**
 * OAUTH_SLIDING_RENEWAL decouples the Worker deploy from the ERP: with the
 * flag OFF (absent, the declared "false", or anything but "true"/"1"/"drain")
 * the Worker serves the pages main served, byte for byte. The page hashes
 * below were captured from origin/main f5b070a through the production Worker
 * entry point (same loader as this file), so a flag-OFF regression in any
 * served lifetime copy fails here, also with the vars wrangler.toml and
 * wrangler.claude.toml actually declare. The code paths are behaviourally
 * equivalent to main, not identical (see oauth-sliding-renewal.ts).
 *
 * Lifetimes with the flag OFF are pinned behaviourally next to their code:
 * - code exchange keeps refreshTokenTTL = key lifetime and refresh never
 *   PATCHes: oauth-sliding-production.test.ts "flag OFF (...)";
 * - new token family falls back to 30 days: oauth-token-family.test.ts
 *   "flag OFF (main): a new family keeps the 30-day fallback";
 * - grant-replacement horizon stays 31 days: oauth-state-store.test.ts, main's
 *   own "grant replacement: a retried commit keeps the outbox, and the horizon
 *   ends it" test, unchanged;
 * - expired-key cleanup runs in every mode, but for a grant made OFF it is
 *   reachable only at the grant's very end: oauth-sliding-production.test.ts
 *   "expired key, flag ...";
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
import {
  isOAuthSlidingRenewalEnabled,
  logOAuthSlidingRenewalModeOnce,
  mayHoldSlidingGrants,
  oauthSlidingRenewalMode,
  servedLoginPage,
  SLIDING_RENEWAL_COPY,
  withSlidingRenewalCopy,
} from "../oauth-sliding-renewal.ts";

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

type Vars = Record<string, unknown>;

/** `flag` overrides OAUTH_SLIDING_RENEWAL (null = absent); `declared` = wrangler vars per host. */
async function servedPages(
  flag: unknown,
  declared: { openai: Vars; claude: Vars } = {
    openai: { FRIHET_OPENAI_MODE: "true", FRIHET_TOOL_MODE: "full" },
    claude: { FRIHET_OPENAI_MODE: "false", FRIHET_CLAUDE_MODE: "true", FRIHET_TOOL_MODE: "grouped" },
  },
): Promise<Record<keyof typeof MAIN_PAGES, string>> {
  const base = { FRIHET_API_BASE: "https://api.frihet.io/v1", COOKIE_ENCRYPTION_KEY: "k".repeat(64) };
  const withFlag = (vars: Vars) => {
    const { OAUTH_SLIDING_RENEWAL: _declared, ...rest } = vars;
    return flag === undefined ? vars : flag === null ? rest : { ...rest, OAUTH_SLIDING_RENEWAL: flag };
  };
  const envs = {
    openai: { ...base, ...withFlag(declared.openai) },
    claude: { ...base, ...withFlag(declared.claude) },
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
    }), accessProfile, envs[accessProfile === "claude" ? "claude" : "openai"]);
    out[`login:${accessProfile}`] = `${html.length} ${sha(html)}`;
    bodies[`login:${accessProfile}`] = html;
  }
  lastBodies = bodies;
  return out as Record<keyof typeof MAIN_PAGES, string>;
}
let lastBodies: Record<string, string> = {};

const OFF_VALUES: unknown[] = [null, "", "false", "0", "off", "on", "yes", "no", "drained", "tru e", false, 1, 0, {}];
const ON_VALUES: unknown[] = ["true", "1", "TRUE", " true", "True\n", " 1 ", true];
const DRAIN_VALUES: unknown[] = ["drain", "DRAIN", " Drain\t"];

test("LOW-3: the flag parses to exactly three modes; everything unknown is OFF", () => {
  const mode = (value: unknown) => oauthSlidingRenewalMode(value === null ? {} : { OAUTH_SLIDING_RENEWAL: value });
  for (const value of OFF_VALUES) assert.equal(mode(value), "off", JSON.stringify(value));
  for (const value of ON_VALUES) assert.equal(mode(value), "on", JSON.stringify(value));
  for (const value of DRAIN_VALUES) assert.equal(mode(value), "drain", JSON.stringify(value));
  assert.equal(oauthSlidingRenewalMode(undefined), "off");
  // ON-only (PATCH, 365-day grant) versus ON-or-drain (copy, horizon, cleanup).
  assert.deepEqual(
    [isOAuthSlidingRenewalEnabled({ OAUTH_SLIDING_RENEWAL: "drain" }), mayHoldSlidingGrants({ OAUTH_SLIDING_RENEWAL: "drain" })],
    [false, true],
  );
  assert.deepEqual(
    [isOAuthSlidingRenewalEnabled({ OAUTH_SLIDING_RENEWAL: "false" }), mayHoldSlidingGrants({ OAUTH_SLIDING_RENEWAL: "false" })],
    [false, false],
  );
});

// Declared before any production fetch in this file (node:test runs tests in
// declaration order), so this is the isolate's first log call.
test("LOW-3: the effective mode is logged once per isolate, never served", (context) => {
  const lines: unknown[] = [];
  context.mock.method(console, "log", (line: unknown) => { lines.push(line); });
  logOAuthSlidingRenewalModeOnce({ OAUTH_SLIDING_RENEWAL: " Drain " });
  logOAuthSlidingRenewalModeOnce({ OAUTH_SLIDING_RENEWAL: "true" });
  assert.deepEqual(lines, ['{"component":"oauth-sliding-renewal","mode":"drain"}']);
});

for (const flag of OFF_VALUES) {
  test(`flag OFF (${JSON.stringify(flag)}): every served lifetime page is byte-identical to main`, async () => {
    assert.equal(isOAuthSlidingRenewalEnabled(flag === null ? {} : { OAUTH_SLIDING_RENEWAL: flag }), false);
    assert.equal(mayHoldSlidingGrants(flag === null ? {} : { OAUTH_SLIDING_RENEWAL: flag }), false);
    assert.deepEqual(await servedPages(flag), MAIN_PAGES);
  });
}

/** Plain `KEY = "value"` lines of one TOML table, as wrangler deploys them. */
function declaredVars(file: string, table: string): Vars {
  const toml = readFileSync(fileURLToPath(new URL(`../../${file}`, import.meta.url)), "utf8");
  const start = toml.indexOf(`\n[${table}]\n`);
  assert.ok(start >= 0, `${file} declares [${table}]`);
  const body = toml.slice(start + table.length + 4).split(/\n\[/u)[0];
  const vars: Vars = {};
  for (const line of body.split("\n")) {
    if (/^\s*(#|$)/u.test(line)) continue;
    const match = /^([A-Z0-9_]+) = "([^"\\]*)"$/u.exec(line);
    assert.ok(match, `${file} [${table}]: unparsed line ${JSON.stringify(line)}`);
    vars[match[1]] = match[2];
  }
  return vars;
}

test("MEDIUM-1(c): both reviewed hosts declare the flag \"false\" and serve main's pages with exactly their declared vars", async () => {
  const declared = {
    openai: declaredVars("wrangler.toml", "env.openai.vars"),
    claude: declaredVars("wrangler.claude.toml", "vars"),
  };
  assert.equal(declared.openai.OAUTH_SLIDING_RENEWAL, "false");
  assert.equal(declared.claude.OAUTH_SLIDING_RENEWAL, "false");
  assert.equal(declared.openai.FRIHET_OPENAI_MODE, "true");
  assert.equal(declared.claude.FRIHET_CLAUDE_MODE, "true");
  assert.deepEqual(await servedPages(undefined, declared), MAIN_PAGES);
});

for (const flag of [...ON_VALUES, ...DRAIN_VALUES]) {
  test(`flag ${JSON.stringify(flag)} (ON or drain): exactly the lifetime pages change, and none keeps a 30-day-only promise`, async () => {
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
