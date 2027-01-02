# Full-profile Worker topology bootstrap

Companion to [`openai-topology-bootstrap.md`](./openai-topology-bootstrap.md),
which explains why Cloudflare cannot roll a Worker back across a Durable Object
class lifecycle change. That reasoning applies unchanged to the full-profile
Worker (`mcp.frihet.io`); it is not repeated here.

## What is irreversible

`workers/remote-mcp/wrangler.toml` declares migration `v2`, which creates the
`OAuthStateStore` Durable Object class. The live full-profile Worker predates
`v2`. The first deployment of a build that contains `v2` applies it, and from
then on recovery is forward-only: a failure is fixed by deploying a newer
reviewed commit, never by returning to the previous version.

## Guard

`workers/remote-mcp/full-topology-baseline.json` is the reviewed target
topology plus a baseline status.

- `pending-bootstrap`: the `deploy-worker` job in
  `.github/workflows/release-mcp-npm.yml` stops before any Cloudflare call.
- `established` (current, captured 2026-11-27): the job additionally reads the 100%-active Cloudflare version
  just in time and refuses to deploy unless its full topology equals the
  recorded baseline, including the migration tag.

`scripts/check-full-worker-topology.mjs` implements both checks. It also fails
if `wrangler.toml` drifts from the reviewed target in the baseline file. The file
is parsed with the Worker-locked Wrangler's own offline reader
(`experimental_readRawConfig`, resolved only from `workers/remote-mcp/node_modules`),
so indented or quoted keys and commented table headers are read with Wrangler's own
TOML semantics (the reader runs on a copy of the file; which file Wrangler reads at
deploy time is pinned separately by `--config wrangler.toml` and a test that no
redirect config exists). If that Wrangler is not installed, or the invocation path
cannot be resolved, the gate blocks. Only the listed top-level keys and tables are
accepted; `[alias]`, `[observability]` and `[dev]` must equal the reviewed content
exactly (an alias redirects modules inside the production bundle).

`scripts/__tests__/release-workflow-contract.test.mjs` derives, from the workflow
text, every job that runs the checker or the contract test itself (`npm test`
included) and fails unless `npm ci --prefix workers/remote-mcp --ignore-scripts`
(same `if:`) precedes it in that job; in the release workflow a SHA-pinned
`setup-node` must precede the install too. Today the release jobs are `preflight`,
`gates` and `deploy-worker`; `ci.yml` and `deploy-openai-mcp.yml` pass the install-order check. The test also pins the job wiring (ordering, no `if:`, no
`continue-on-error`).

## Scope of the guard

The guard covers the CI release path only. It runs in the `preflight` job (so
a pending baseline stops the release before any npm version is published) and
again in `deploy-worker`. `npm run deploy` in `workers/remote-mcp`, and direct
Wrangler, API or dashboard changes, are unguarded local paths: they would apply
migration `v2` without consulting the baseline. Wrangler is pointed explicitly
at `wrangler.toml` in CI so it cannot resolve a different config than the
checker reads.

The same test runs a fail-closed lexical scan of every workflow, every script in
the root and `workers/*` manifests, and the repository scripts reachable from them:
any `wrangler` occurrence that is not read-only, a dry-run, `--env openai` or a
reviewed line is reported, as are unresolvable subcommands. It does not see a
command whose name is assembled at run time, code fetched from outside the
repository, or files under `__tests__`; review owns those.

## Who decides

The repository owner alone decides when to apply `v2`. Moving the status to
`established` is a separately reviewed change that records the live topology
captured after that first, owner-approved deployment. Neither the checker nor
the workflow performs the bootstrap deployment.

## Full OAuth authority (#336)

Status: implemented in the Worker behind the hold. Not available.

New OAuth connections to `mcp.frihet.io` need an API key from an ERP
authority. The full profile has its own:

- Authority: `fullOAuthApiKeyProvisioning`
  (`FULL_OAUTH_API_KEY_PROVISIONING_URL` in `workers/remote-mcp/src/api-url.ts`).
  It is never the OpenAI or Claude function.
- Worker credential: the `FRIHET_FULL_OAUTH_API_KEY` binding. If it is missing,
  too short, or equal to the OpenAI or Claude credential, the callback answers
  503 (the retry answer for `OAUTH_SERVICE_UNAVAILABLE`) and sends nothing.
- Contract mirror: `FULL_OAUTH_PROVISIONING_CONTRACT` in
  `workers/remote-mcp/src/oauth-provisioning.ts`, copied from ERP
  `functions/src/oauthApiKey.ts` (the commit is cited there).
- R3 error codes: the full profile honours codes and requires one. An unknown
  code, a code on the wrong status, or a failure without a code is `stop`.
- PKCE S256: `/authorize` and `/callback` require `response_type=code`, a
  non-empty single `state`, exact uppercase `code_challenge_method=S256`, and a
  43-character base64url `code_challenge` (`allowPlainPKCE: false` in the OAuth
  library is not relied upon alone). On `/token`, `grant_type=authorization_code`
  requires a single 43..128-character RFC 7636 `code_verifier`, and every
  `POST /token` form body is bounded to 16 KiB (`application/x-www-form-urlencoded`).
- Scope: every full key is read+write, so the full host accepts only scope
  `read write`. Any other `/authorize` request gets 400 `invalid_scope` before a
  state is stored or a key is requested. On `/token`, once the release contract
  is `ready`, a code or refresh request that names any other scope gets the same
  error; omitting `scope` keeps the grant's. While the contract is on `hold`,
  `/token` skips the scope-narrowing refusal so pre-existing full grants in
  `OAUTH_KV` are not stranded during refresh.
- Resource (RFC 8707): `https://mcp.frihet.io`, the same with a trailing slash,
  `https://mcp.frihet.io/mcp`, or none. These are what MCP clients send: the
  published metadata verbatim, its URL-normalised form, the connector URL, or
  nothing. Every grant is stored under `https://mcp.frihet.io`, whichever was
  sent. Any other single value gets 400 `invalid_target`: another host, scheme,
  port or path (`/mcp/` included, which this server does not serve), a query or
  a fragment. A repeated `resource` gets 400 `invalid_request`. On `/token` both
  refusals also apply on `hold`, and come before the OAuth library runs, so they
  do not cost the client its code or refresh token.
- Refresh-token reuse: every use of the code or refresh token of a grant issued
  through this authority goes through its token family in `OAUTH_STATE`. Once
  the family sees a second use, it ends; its alarm then deletes the grant and
  revokes the key at the full authority, by provisioning correlation, until the
  authority proves it.
  - Two renewals at the same time with the same token: at most one gets tokens,
    and the family ends either way. Both clients have to sign in again.
  - A client that retries because it never read the response: the same. The
    Worker cannot tell that retry from a stolen token, and the reviewed hosts
    already answer this way. Signing in again creates a new grant and key.
  - A grant from before this authority carries no correlation, and its key was
    not issued here. On `hold` its renewal is unchanged and outside this rule.
    Once `ready`, its next renewal gets `invalid_grant` and the user signs in
    again. Such a grant lasts 30 days from its own sign-in. If it was stored
    without a resource, its tokens carry none, even when the client sends one.
  - Going back to `hold` keeps the protection for grants issued while `ready`.
    Leave `FRIHET_FULL_OAUTH_API_KEY` bound: without it the alarm cannot revoke
    their keys, and keeps retrying.
- When the family cannot be reached, `/token` tells two cases apart:
  - 400 `invalid_grant` only if the grant is refused for good or its family has
    already ended, so its cleanup is queued.
  - 503 `temporarily_unavailable` with `Retry-After` in any other case. If
    nothing was spent, the same request then works. If the code or token had
    been spent, the retry ends the family. A family check or revocation that
    fails is repeated once before this answer.
  - A client that never retries: if the family had recorded the use, its alarm
    ends the family after 60 seconds.
- Codes and revocation: a code reaches the OAuth library only while its grant is
  waiting for exactly that code, and the family alone decides whether another
  value is a reuse. A revocation that stopped after the grant was deleted
  answers 503, and its retry still ends the family and revokes the key.

`/authorize` and `/callback` open only when
`workers/remote-mcp/full-oauth-release-contract.json` passes
`isFullOAuthReleaseReady`: `status: "ready"`, this exact `authorityUrl`,
`credentialName: "FRIHET_FULL_OAUTH_API_KEY"` and
`sharedOpenAiCredentialAllowed: false`. The checked-in contract is `hold`, so
both routes still answer 503 `temporarily_unavailable` and the release
preflight still refuses `npm-and-worker`.

Steps that remain, in order:

1. ERP: release manifest entry, the `FRIHET_FULL_OAUTH_API_KEY` secret, and the
   deploy of `fullOAuthApiKeyProvisioning`. This is an owner decision (Level 3).
2. Contract: `status: "ready"` with its pins. Adding the Worker secret changes the
   live topology, so `full-topology-baseline.json` must be captured again.
3. Redeploy through the sanctioned workflow, then probe PRM, the 401 with
   `resource_metadata`, and the tools/list count.

Mandatory before step 2 / step 3 (`status: "ready"`). Closed in the source, and
each must stay covered and green. Code paths are under `workers/remote-mcp/src/`;
test files under `workers/remote-mcp/src/__tests__/`:

- PKCE S256 on `/authorize`, `/callback` and `/token`, and the 16 KiB body cap:
  `auth-handler.ts` (`validateAuthorizeQuery`,
  `validateStoredFullAuthorizeRequest`, `guardFullTokenRequest`). Tests `H1(a)`
  to `H1(d)` and `M1 & M2` in `full-oauth-authority.test.ts`.
- Resource on `/authorize`, `/callback` and `/token` (`L1`): `auth-handler.ts`
  (`isFullOAuthResource`). Tests `L1` in `full-oauth-token-family.test.ts`.
- Refresh-token reuse, code reuse and RFC 7009 revocation (`M3`): `index.ts`
  (`createFullTokenProvider`) over `oauth-token-family.ts`
  (`withholdUnknownCode`, `endOrphanedFamily`). Tests `M3`, `hold` and
  `hold after ready` in `full-oauth-token-family.test.ts`.
- One failed call to the family: `index.ts` (`fullTokenFailureResponse`),
  `oauth-token-family.ts` (`repeatFamilyCalls`) and the alarm in
  `oauth-state-store.ts`. Tests `M3: when …`, `M3: while …`,
  `M3: one failed check` and `M3: a revocation that stops halfway` in the same
  file.
- Key binding for reuse and for grant replacement: the grant keeps its
  provisioning correlation (`auth-handler.ts`, `/callback`) and
  `oauth-state-store.ts` (`parseApiKeyBinding`, `revokeBackend`) revokes by it.
  Tests `M3: a key whose revocation is not proven` and
  `M3: signing in again with the same client` in the same file.
- An attempt whose outcome is unknown when its login expires: the state alarm
  revokes it by correlation and retries for 31 days
  (`oauth-state-store.ts`, `revokeBackendCorrelation`). Test
  `the state alarm revokes a full key` in the same file.

Known limits, not closed by the above:

- An access token already issued is not checked against its token family on the
  full `/mcp`, as it is on the reviewed hosts. After a reuse it stops when the
  alarm has deleted it from `OAUTH_KV`, which is eventually consistent, or when
  the ERP rejects the revoked key. Its own lifetime is one hour.
- A login that finishes but whose code is never exchanged leaves a key that
  nothing can use. It expires on its own after 30 days. The same happens if the
  client never retries after one of these: a revocation that got a 503 once its
  grant was deleted, or a renewal that the family recorded but could neither
  confirm nor undo.
- A grant from before this authority: after its `invalid_grant` on `ready`, its
  last access token still works for up to one hour, and its key stays active
  until it expires or is revoked in the ERP. Signing in again does not revoke it.
- A stored family whose key binding this Worker cannot read is refused, and its
  cleanup stops: the alarm fails and is not set again. No path here writes one,
  except the rollback below.
- Every test here uses an in-memory ERP authority. The live one has not been
  exercised by this Worker.

Rolling back the Worker to a version from before this change, once full grants
have been issued:

- That version cannot read their families. Their alarms fail, and Cloudflare
  stops retrying a failing alarm after six attempts, so pending revocations
  stop, and that version does not detect reuse on this host. Returning to this
  version does not start them again by itself.
- To close sign-in, set the contract to `hold` and deploy this version again.
  Do not roll back for that.
- If the older version has to run, first set `hold` and deploy this version, so
  that no new grant appears. Then revoke in the ERP every key that
  `fullOAuthApiKeyProvisioning` issued and is still active; this repository has
  no tool for that. Waiting 31 days after the last sign-in does the same, since
  a renewal does not extend a key. Only then roll back.
- If it was already rolled back, revoke those keys in the ERP in any case.
- Do not delete the stored records to make the older version start.
