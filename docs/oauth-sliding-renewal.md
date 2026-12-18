# Sliding OAuth key renewal (reviewed OpenAI and Claude hosts)

Status: behind the Worker env flag `OAUTH_SLIDING_RENEWAL`, **OFF by default**.
The flag-ON user-facing copy is **pending owner approval**.

## Flag

`OAUTH_SLIDING_RENEWAL` = `"true"` or `"1"` turns it on; anything else (including
absent) is OFF. OFF is the pre-renewal Worker byte for byte: same served pages
(hash-pinned against main in `workers/remote-mcp/src/__tests__/oauth-sliding-flag.test.ts`),
same lifetimes, no renewal call. Source of truth: `workers/remote-mcp/src/oauth-sliding-renewal.ts`.

Turn it on only after the ERP renewal endpoint answers the PATCH in production
(a probe with a synthetic keyId returns 404/409, not 405).

| What | OFF (main) | ON |
|---|---|---|
| Grant (KV) lifetime set at code exchange | key lifetime (≤30 d) | 365 d from connecting |
| New token-family (DO) fallback | 30 d | 365 d |
| Grant-replacement hand-off horizon | 31 d | 365 d |
| Renewal PATCH on refresh | never | when the key has <29 d left |
| Refresh with an expired key | 400 `invalid_grant`, nothing revoked | same 400; the token family is tombstoned, so its outbox revokes the grant and the backend key |
| Served lifetime copy | main's | `SLIDING_RENEWAL_COPY` |

## Renewal (flag ON)

On a refresh, after the token-family `reserve` (so a replay never reaches the ERP),
`slideOAuthApiKey` PATCHes the same key at most once, with a 5 s timeout,
and never throws. The outcome is stored in the grant props:

- success: the new `apiKeyExpiresAt`; at most one PATCH per day of activity;
- transient (5xx, 405, 401, 400, network, timeout, malformed 200):
  `renewalBackoffUntil = now + 24 h`;
- rejected (404, 409, a 200 naming another keyId) or a success that still leaves
  the key inside the renewal window (the ERP's 365-day cap):
  `renewalBackoffUntil = key expiry`, so no further attempt for that key.

With the PATCH always failing and an hourly refresh, a key's 30-day life costs
at most 31 attempts (before the back-off it was 695).

## Invariants and who enforces them

- **The key never outlives its grant.** Worker side: the gate asks only while the
  grant covers the furthest expiry the Worker accepts (now + 31 d), and the
  parser rejects anything further. ERP side: the ERP must not extend a key beyond
  `min(now + 30 d, createdAt + 365 d)`. The Worker cannot undo an over-long
  extension the ERP has already written; that bound depends on the ERP.
- **No connection outlives 365 days.** The grant and token family are fixed at
  the code exchange; library 0.3.0 rejects `refreshTokenTTL` on refresh.

## Connections made before the flag is turned on

Their grant was created with main's lifetime (it ends about 60 s before its
key), so the gate never renews them. They behave exactly as on main: within
30 days of the original connection the refresh returns 400 `invalid_grant`
("reconnect Frihet") and the user reconnects once. The new connection is
renewable. Pinned by the "pre-flag connection" test in
`oauth-sliding-production.test.ts`.

## Rollback (ON → OFF)

No more renewals; every key expires within 30 days of its last renewal. Grants
created while ON keep their 365-day KV lifetime, and with the flag OFF an expired
key no longer tombstones its family, so those records stay until their TTL even
though the served copy returns to main's 30-day wording. Clean up or keep the
flag-ON copy if you roll back.
