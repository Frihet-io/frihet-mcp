# Sliding OAuth key renewal (reviewed OpenAI and Claude hosts)

Status: behind the Worker env flag `OAUTH_SLIDING_RENEWAL`, **OFF by default**.
The flag-ON user-facing copy is **pending owner approval**.

## Flag

`OAUTH_SLIDING_RENEWAL` has three modes. The value is trimmed and lower-cased:

- `"true"`, `"1"` or the TOML boolean `true` → **ON**;
- `"drain"` → **drain**;
- anything else, including absent → **OFF**.

Both reviewed hosts declare it in the repo, so a deploy cannot silently drop a
dashboard value: `wrangler.toml` `[env.openai.vars]` and `wrangler.claude.toml`
`[vars]` both say `OAUTH_SLIDING_RENEWAL = "false"`. Changing the mode means
changing that line in a PR. The Worker logs the effective mode once per isolate
(`{"component":"oauth-sliding-renewal","mode":...}`); the flag is not exposed in
`/health` or any other served output, so OFF stays identical.

What "OFF = main" means, exactly: the served pages are byte-identical to main
(hash-pinned against main in `workers/remote-mcp/src/__tests__/oauth-sliding-flag.test.ts`,
also with the vars the two wrangler files declare), and the lifetimes are main's.
The code paths are behaviourally equivalent to main except for two observable
differences: one log line per isolate with the effective mode, and the
expired-key cleanup below, which runs in every mode. For a grant made OFF (it
ends with its key) the cleanup is reachable only in a window at the grant's
very end, under 1 s of rounding plus the duration of the code-exchange
callback (library 0.3.0 reads its clock after the callback), where it revokes
a grant and key that would end within about a minute anyway. Source of truth:
`workers/remote-mcp/src/oauth-sliding-renewal.ts`.

Turn it on only after the ERP renewal endpoint answers the PATCH in production
(a probe with a synthetic keyId returns 404/409, not 405).

| What | OFF (main) | ON | drain (rollback) |
|---|---|---|---|
| Grant (KV) lifetime set at code exchange | key lifetime (≤30 d) | 365 d from connecting | key lifetime (≤30 d) |
| New token-family (DO) fallback | 30 d | 365 d | 30 d |
| Grant-replacement hand-off horizon | 31 d | 365 d | 365 d |
| Renewal PATCH on refresh | never | when the key has <29 d left | never |
| ERP answers the PATCH with 409 (`reconnect`) | n/a | the token family is revoked on that refresh; 400 `invalid_grant` | n/a (no PATCH) |
| Refresh with an expired key | 400 `invalid_grant`; the family is tombstoned, so its outbox revokes grant and backend key (for a grant made OFF, reachable only at its very end, see above) | same | same |
| Served lifetime copy | main's | `SLIDING_RENEWAL_COPY` | `SLIDING_RENEWAL_COPY` |

## Renewal (flag ON)

On a refresh, after the token-family `reserve` (so a replay never reaches the ERP),
`slideOAuthApiKey` PATCHes the same key at most once, with a 5 s timeout,
and never throws. The outcome is stored in the grant props:

- success: the new `apiKeyExpiresAt`; at most one PATCH per day of activity;
- transient (5xx, 405, 401, 400, network, timeout, malformed 200):
  `renewalBackoffUntil = now + 24 h`;
- rejected (404, a 200 naming another keyId) or a success that still leaves
  the key inside the renewal window (the ERP's 365-day cap):
  `renewalBackoffUntil = key expiry`, so no further attempt for that key;
- 409 (R3 `OAUTH_KEY_NOT_RENEWABLE`, action `reconnect`: disabled account,
  password reset, inactive or expired key, withdrawn Claude admission): the
  callback throws while it holds the lease, so the token family is revoked
  (grant and backend key through its outbox) and the client gets 400
  `invalid_grant` "reconnect Frihet" on that same refresh. A password reset
  therefore ends the session within one refresh, not when the key expires.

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

## Rollback: ON → drain, never ON → OFF

Roll back by setting `OAUTH_SLIDING_RENEWAL = "drain"` in both wrangler files.
Drain stops every renewal PATCH and binds new grants to their key (as OFF), but
keeps the flag-ON copy and the 365-day grant-replacement horizon, because grants
made while ON keep their 365-day KV lifetime. Every key of such a grant expires
within 30 days of its last renewal; the next refresh then tombstones the family
and its outbox revokes the grant and the backend key. The flag-ON copy is
literally true in drain: credentials are not renewed, and every grant ends no
later than 365 days after connecting.

**When OFF becomes safe again:** once drain has been live on that host for
**32 days**: the maximum key life the Worker accepts (31 days: the ERP's 30-day
window plus the parser's 1 day of tolerance, `OAUTH_RENEWAL_MAX_AHEAD_MS` and
the `31 * 24 * 60 * 60` bound in `validateReviewedTokenExchange`) plus 1 day of
grace, counted from the moment the drain deploy went live, not from when the
decision was made. After that no key renewed while ON is alive: every ON-era
grant that refreshes is refused with 400 `invalid_grant` and cleaned up, in any
mode, including OFF.

Residual after those 32 days (LOW-2, below): an ON-era grant that is never
refreshed again keeps its KV record, with encrypted props and a dead key, until
its TTL, at most 365 days after connecting. It cannot authenticate anything.
If even that record must be covered by the copy being served, wait **366 days**
of drain (365 + 1 day of grace) before OFF. Which of the two rules applies is
an owner decision.

Grants left idle after their key expired (no further refresh) are not cleaned
up early: they keep their KV record until its TTL, at most 365 days after
connecting. The flag-ON copy says so ("no later than 365 days"). A Durable
Object alarm at key expiry could end them sooner; it is not implemented.

Turning ON → OFF directly while ON-era grants are alive is unsafe: those grants
would keep refreshing until their key expires while the served copy promises
30 days. The expired-key cleanup runs in every mode, so they would still be
cleaned up on their next refresh, but the copy would be wrong in the meantime.

## Review round 2 (PR #311)

- MEDIUM-1 (rollback safety): expired-key cleanup runs in every mode; new
  `drain` mode is the documented rollback; the flag is declared `"false"` in
  both wrangler files and the identity test runs with those declared vars.
- LOW-1: a test pins the 5 s PATCH abort signal.
- LOW-2: not implemented (see above); documented.
- LOW-3: tolerant parsing (trim, case, boolean `true`, `drain`) and one log
  line per isolate with the effective mode.
- LOW-4: "byte-for-byte" now says exactly what is proven: served pages and
  lifetimes identical, code paths behaviourally equivalent.
- LOW-5: a 409 `reconnect` from the ERP revokes the token family on that
  refresh.

The flag-ON copy remains **PENDING VIKTOR'S APPROVAL**.
