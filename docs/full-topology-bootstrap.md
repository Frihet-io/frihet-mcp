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

Not handled by the Worker for full grants yet, and mandatory before step 2 / step 3 (`status: "ready"`):

- Verify PKCE S256 enforcement (`code_challenge_method=S256`, 43-char base64url
  `code_challenge`, non-empty `state`, `response_type=code` on `/authorize` and
  `/callback`, and single 43..128-char RFC 7636 `code_verifier` + 16 KiB body
  cap on `/token`) remains covered and green.
- Wire Durable Object `OAuthTokenFamilyExchange` and `OAuthTokenFamilyRevocation`
  (`workers/remote-mcp/src/oauth-token-family.ts`) onto the `full` profile so
  refresh-token rotation replay detection tombstones the token family and
  revokes both the KV grant and its bound ERP API key (`M3`).
- Validate the RFC 8707 `resource` parameter (`https://mcp.frihet.io` when
  supplied, rejecting foreign or malformed resource URIs) on `full`
  `/authorize`, `/callback`, and `/token` (`L1`).
- The state alarm cannot reconcile an unknown full attempt.
  `revokeBackendCorrelation` still throws for `full`. A retry of the same login
  state does reconcile it, but only within the state's TTL (10 minutes from
  `/authorize`) and its 5 attempts. After that an orphan key lives until it
  expires (30 days).
- Full grants carry no key binding for revoking the key on refresh-family
  replay or grant replacement. The 30-day key expires on its own.
