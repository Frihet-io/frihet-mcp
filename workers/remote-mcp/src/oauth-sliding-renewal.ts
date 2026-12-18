/**
 * Sliding OAuth renewal: the Worker env flag and the served copy it switches.
 *
 * `OAUTH_SLIDING_RENEWAL` ("true" or "1"; absent = OFF) gates EVERYTHING the
 * renewal changes: the 365-day grant cap at code exchange (index.ts), the
 * 365-day token-family fallback (oauth-token-family.ts), the 365-day
 * grant-replacement horizon (oauth-state-store.ts), the renewal PATCH and its
 * back-off (oauth-provisioning.ts slideOAuthApiKey), expired-key cleanup
 * (index.ts) and the copy below. OFF is byte-for-byte the pre-renewal Worker:
 * oauth-sliding-flag.test.ts pins the served pages against hashes captured
 * from main. Turn it on only after the ERP answers the PATCH (no 405) in
 * production.
 *
 * COPY STATUS: PENDING VIKTOR'S APPROVAL. Every sentence below is written to
 * be literally true with the flag ON whether or not the ERP renewal is live
 * ("unless renewed" is conditional), for connections made before the flag
 * (their credential still expires within 30 days of connecting), and after
 * the ERP ships.
 */

export function isOAuthSlidingRenewalEnabled(env: { OAUTH_SLIDING_RENEWAL?: unknown } | undefined): boolean {
  const value = env?.OAUTH_SLIDING_RENEWAL;
  return value === "true" || value === "1";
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
  env: { OAUTH_SLIDING_RENEWAL?: unknown } | undefined,
): string {
  return accessProfile === "claude" && isOAuthSlidingRenewalEnabled(env)
    ? withSlidingRenewalCopy(html, SLIDING_RENEWAL_COPY.claudeLogin)
    : html;
}
