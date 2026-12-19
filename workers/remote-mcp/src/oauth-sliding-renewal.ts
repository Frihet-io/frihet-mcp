/**
 * Sliding OAuth renewal: the Worker env flag and the served copy it switches.
 *
 * `OAUTH_SLIDING_RENEWAL` has three modes (see oauthSlidingRenewalMode):
 * - OFF (default; declared "false" in wrangler.toml [env.openai.vars] and
 *   wrangler.claude.toml [vars]): the pre-renewal lifetimes. Served pages are
 *   byte-identical to main (oauth-sliding-flag.test.ts pins their hashes, also
 *   with the declared vars), lifetimes are main's, and the code paths are
 *   behaviourally equivalent except for two observable differences: one log
 *   line per isolate (logOAuthSlidingRenewalModeOnce) and the expired-key
 *   cleanup below.
 * - ON: the 365-day grant cap at code exchange (index.ts), the 365-day
 *   token-family fallback (oauth-token-family.ts), the renewal PATCH and its
 *   back-off (oauth-provisioning.ts slideOAuthApiKey), revocation on a 409
 *   from the ERP, the 365-day grant-replacement horizon
 *   (oauth-state-store.ts) and the copy below. Turn it on only after the ERP
 *   answers the PATCH (no 405) in production.
 * - drain: the rollback state. No PATCH and new grants are bound to their key
 *   (as OFF), but the copy below and the 365-day replacement horizon stay,
 *   because grants made while ON can live up to 365 days.
 *
 * Expired-key cleanup (index.ts: a refresh that finds its key dead tombstones
 * the token family) runs in EVERY mode. For a grant made OFF or drain, which
 * ends with its key, it is reachable only in a window at the grant's very end
 * (under 1 s of rounding plus the code-exchange callback's duration), where
 * it revokes a grant and key that would end within about a minute anyway.
 *
 * Rollback: ON -> drain, never ON -> OFF while keys renewed ON can be alive.
 * OFF is safe again once drain has been live for 32 days: the longest key life
 * the Worker accepts (31 d) + 1 day grace, counted from when drain went live.
 * An ON-era grant never refreshed again keeps its KV record (dead key) up to
 * 365 days; see docs/oauth-sliding-renewal.md for that residual.
 *
 * COPY STATUS: PENDING VIKTOR'S APPROVAL. Every sentence below is written to
 * be literally true with the flag ON or drain, whether or not the ERP renewal
 * is live ("unless renewed" is conditional), for connections made before the
 * flag (their credential still expires within 30 days of connecting), and
 * after the ERP ships.
 */

export type OAuthSlidingRenewalMode = "off" | "on" | "drain";
type FlagEnv = { OAUTH_SLIDING_RENEWAL?: unknown } | undefined;

/**
 * Boolean `true`, or a string that is "true", "1" (ON) or "drain" after trim
 * and lower-casing. Anything else, including absent, is OFF (fail closed).
 */
export function oauthSlidingRenewalMode(env: FlagEnv): OAuthSlidingRenewalMode {
  const value = env?.OAUTH_SLIDING_RENEWAL;
  if (value === true) return "on";
  if (typeof value !== "string") return "off";
  const normalized = value.trim().toLowerCase();
  if (normalized === "true" || normalized === "1") return "on";
  return normalized === "drain" ? "drain" : "off";
}

/** ON only: renewal PATCH, 365-day grant at code exchange and family fallback. */
export function isOAuthSlidingRenewalEnabled(env: FlagEnv): boolean {
  return oauthSlidingRenewalMode(env) === "on";
}

/** ON or drain: 365-day grants may be alive, so serve their copy and horizon. */
export function mayHoldSlidingGrants(env: FlagEnv): boolean {
  return oauthSlidingRenewalMode(env) !== "off";
}

let modeLogged = false;

/** One log line per isolate with the effective mode; never served output. */
export function logOAuthSlidingRenewalModeOnce(env: FlagEnv): void {
  if (modeLogged) return;
  modeLogged = true;
  console.log(JSON.stringify({ component: "oauth-sliding-renewal", mode: oauthSlidingRenewalMode(env) }));
}

type CopySwap = readonly [from: string, to: string];

/**
 * Flag-ON variant of an approved (flag OFF) text: each `from` must occur
 * exactly once and is replaced, so the OFF text stays the untouched literal
 * and copy drift throws (caught by tests) instead of serving the old promise.
 */
export function withSlidingRenewalCopy(text: string, swaps: readonly CopySwap[]): string {
  return swaps.reduce((current, [from, to]) => {
    if (current.split(from).length !== 2) throw new Error("Sliding-renewal copy anchor must occur exactly once");
    return current.replace(from, () => to);
  }, text);
}

const CREDENTIAL_LIFETIME =
  "within 30 days unless renewed while the connection is in use, and no later than 365 days after you connect";

export const SLIDING_RENEWAL_COPY = {
  claudeSupport: [
    ["Credentials expire within 30 days.", `Credentials expire ${CREDENTIAL_LIFETIME}.`],
  ],
  claudePrivacy: [
    [
      "Access tokens last up to one hour; the underlying credential and refresh authorization expire within 30 days.",
      "Access tokens last up to one hour. The underlying credential expires within 30 days unless renewed while the connection is in use; the refresh authorization and the OAuth grant records end no later than 365 days after you connect, and a refresh that finds the credential expired revokes them sooner.",
    ],
  ],
  claudeLogin: [
    ["within 30 days; reconnect if the underlying credential expires.", `${CREDENTIAL_LIFETIME}; reconnect if the underlying credential expires.`],
  ],
  openaiPrivacy: [
    ["Last updated: October 8, 2026", "Last updated: December 18, 2026"],
    [
      "OAuth access tokens expire no later than one hour, refresh tokens no later than 30 days, and the bound backend credential no later than its grant; any can end sooner through expiry or revocation.",
      "OAuth access tokens expire no later than one hour. The bound backend credential expires within 30 days unless renewed while the connection is in use, and no later than its grant. Refresh tokens and the OAuth grant records are retained no longer than 365 days after you connect; a refresh that finds the backend credential expired revokes them sooner. Any of these can end sooner through expiry or revocation.",
    ],
  ],
} as const satisfies Record<string, readonly CopySwap[]>;

/** Consent page as served: the Claude lifetime sentence switches with the flag. */
export function servedLoginPage(
  html: string,
  accessProfile: string,
  env: FlagEnv,
): string {
  return accessProfile === "claude" && mayHoldSlidingGrants(env)
    ? withSlidingRenewalCopy(html, SLIDING_RENEWAL_COPY.claudeLogin)
    : html;
}
