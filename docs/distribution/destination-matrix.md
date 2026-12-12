# Distribution destination matrix

**Dated snapshot, 12 Dec 2026 (probes run 14:19-14:23 UTC), taken at `main` = `a83820b`.
It is not live truth.** Every cell is either evidence (an `E<n>` command below, run that
day) or `unknown`. Only public, unauthenticated sources were used: `npm view`, the public
registry API, plain GETs with `User-Agent: frihet-probe/1`, and this repository. No login,
no authenticated endpoint. Apple and non-MCP marketplaces are out of scope. A served version
says what a probe returned, not whether the surface works behind OAuth.

Refresh: see [How to refresh this file](#how-to-refresh-this-file).

## Matrix

| # | Destination | Artifact / endpoint | SERVED (live probe) | On main | Gap | Source of truth here | Release path | Gates | Owner / decision pending | Evidence |
|---|---|---|---|---|---|---|---|---|---|---|
| 1 | npm | `@frihet/mcp-server` | `latest` = `2.0.3`, `gitHead` `2eaa167`, published 2026-12-07T11:09Z; `beta` = `1.12.0-beta.1` | `2.0.3` (`package.json`) | Same version string, different content: 10 commits since `gitHead` (`git rev-list --count 2eaa167..origin/main`), 9 published-surface files per [#276](https://github.com/Frihet-io/frihet-mcp/issues/276). Next package version is not cut. | `package.json`, `server.json` | `release-mcp-npm.yml`, `workflow_dispatch` (inputs `version`, `release_target` = `npm-only` or `npm-and-worker`, `dry_run`); OIDC trusted publish | preflight (anchor = `origin/main` HEAD, clean tree), gates, build-pack, `authorize-release` (protected environment), `verify-npm`; `prepublishOnly`; daily `published-drift.yml` (currently red) | [#276](https://github.com/Frihet-io/frihet-mcp/issues/276); draft [#335](https://github.com/Frihet-io/frihet-mcp/pull/335) (3.0.0 prep) | E1, E2 |
| 2 | Official MCP registry | `io.frihet/erp` | `2.0.2`, `isLatest: true`, published 2026-11-21T13:40Z; 18 versions listed | `2.0.3` (`server.json`, `package.json` `mcpName`) | One patch behind npm (`REGISTRY_BEHIND_NPM`). No GitHub Release exists after `v1.17.0`, and `npm-only` creates none. | `server.json` | `publish-mcp-registry.yml`: `release: published` or `workflow_dispatch`; DNS auth. The 3 latest runs were all `workflow_dispatch` (E4) | `mcp-publisher validate` in the workflow; `published-drift.yml` detects `REGISTRY_BEHIND_NPM` | [#276](https://github.com/Frihet-io/frihet-mcp/issues/276). Decision: dispatch the registry workflow for 2.0.3, or fold into the next release. | E3, E4 |
| 3 | `mcp.frihet.io` (full profile, Worker `frihet-remote-mcp`) | `https://mcp.frihet.io/mcp` | `/` and `/health` `version` `2.0.2`; `releaseVersion` `2.0.2-hotfix.1`; `releaseSha` `9cfdc20`; root reports 166 tools, 10 prompts, 7 resources. `/.well-known/mcp` 200; PRM at `/.well-known/oauth-protected-resource` 200; path-inserted PRM `.../mcp` **404**; unauthenticated `tools/list` -> **401** `invalid_token` (not public). | `2.0.3` (`workers/remote-mcp/src/server-meta.ts` derives the version from `package.json`) | Hosted is behind npm and main. `9cfdc20` is **not** an ancestor of `main`; it is on branch `hotfix/redaction-on-d673492`. Served metadata disagrees with itself: description says "157-operation catalogue", `catalogue_operations_count` says 158. | `workers/remote-mcp/wrangler.toml`, `workers/remote-mcp/full-oauth-release-contract.json` | `release-mcp-npm.yml` with `release_target = npm-and-worker` (`deploy-worker`, `verify-worker`). **Blocked**: contract `status: hold`, so preflight stops. | Release contract `hold` (reason `separate-full-oauth-authority-not-implemented`); `authorize-release`; `verify-worker` readback of `/health.releaseSha` | [#336](https://github.com/Frihet-io/frihet-mcp/issues/336) (needs a dedicated full-profile OAuth authority on the API side) | E5, E6, E7, E8 |
| 4 | `claude-mcp.frihet.io` (Claude profile, Worker `frihet-claude-mcp`) | `https://claude-mcp.frihet.io/mcp` | `/` `version` `1.18.0`, 132 tools, 1 resource, 2 prompts; `/health` `releaseSha` `d6258b4`, `releaseVersion` `null`. PRM both forms 200. Unauthenticated `tools/list` -> **401**. | `2.0.3` (same derivation) | Served build is `d6258b4` (2026-10-21, #248), an ancestor of `main`, 86 commits behind; the diff touches Worker OAuth code, `claude-profile.ts` and `wrangler.claude.toml`. | `workers/remote-mcp/wrangler.claude.toml`, `src/claude-profile.ts`, `scripts/check-claude-hosted-release.mjs` | No GitHub workflow deploys it. Manual: `npm run deploy:claude` in `workers/remote-mcp` (E9). | `deploy:claude` chain: `gate:analytics`, `gate:claude-candidate`, `gate:openai-review-descriptor`, `check-claude-hosted-release.mjs`; CI | [#214](https://github.com/Frihet-io/frihet-mcp/issues/214) (directory), [#333](https://github.com/Frihet-io/frihet-mcp/issues/333) (confirm interlocks in the next candidate). Whether to redeploy before directory submission: no public decision found. | E5, E6, E7, E9 |
| 5 | `openai-mcp.frihet.io` (reviewed OpenAI profile, Worker `frihet-openai-mcp`) | `https://openai-mcp.frihet.io/mcp` | `/health` `version` and `releaseVersion` `1.18.0`, `releaseSha` `fd59f0a`; root describes 33 reviewed tools (no `version` field). PRM both forms 200. Unauthenticated `tools/list` -> **401**. | Runtime `2.0.3`; reviewed profile `1.16.6` (expected values printed by `check:openai-public-surface`) | `fd59f0a` (2026-10-08, #211) is an ancestor of `main`, 132 commits behind. The repo's own public-surface check **exits 1**: `healthProvenance`, `rootProfile`, `discoveryProfile`, `manifestProfile` fail. Cause not established here. Plugin manifests: `marketplace/openai` 1.0.2, `marketplace/openai-1.0.3` candidate; provider-side state `unknown`. | `workers/remote-mcp/wrangler.toml` (`[env.openai]`), `src/openai-profile.ts`, `marketplace/openai/` | `deploy-openai-mcp.yml`, `workflow_dispatch` (`source_sha`, `dry_run` default true, `change_freeze_id`, `owner_confirmation`) | frozen-descriptor gate (`gate:openai-review-descriptor`), preflight, gates, `wrangler-dry-run`, `capture-rollback-state`, `verify-public`, `rollback-openai` | No open public issue names it. [#253](https://github.com/Frihet-io/frihet-mcp/issues/253) (Release Control 1.18.0, last updated 2026-11-27) predates this state. | E5, E6, E7, E10 |
| 6 | Claude Plugin Directory | Plugin bundle `plugins/claude/frihet-erp` on ref `fix/claude-connector-directory-ready` (head `e18c2ab`) | Directory state: **unknown** (portal not publicly readable; not logged into). Bundle at the ref: `frihet-erp` `1.18.0-preview.5`, tree `4771519b`. | Same tree `4771519b` on `main`; `main` is 86 commits ahead of the ref, the ref has 1 commit not on `main` (#325). | Bundle equal on both. The ref's root `.claude-plugin/plugin.json` still says `1.18.0-preview.2`; `main`'s says `preview.5`. Which path the portal reads is not established here: #214 names the `plugins/claude/frihet-erp` tree. Detection, scan, submission and acceptance: see #214. | `plugins/claude/operational` (source), `plugins/claude/frihet-erp` (export), `scripts/sync-claude-plugin.mjs` | Bundle-only backport PR to the ref (#325, merged), then the directory's scheduled check; "Submit latest version" is a portal action. | `scripts/__tests__/claude-plugin-package.test.mjs` (in `npm test`); per-field directory policy gate ([#324](https://github.com/Frihet-io/frihet-mcp/pull/324), as cited in #214) | [#214](https://github.com/Frihet-io/frihet-mcp/issues/214) (owner approval to submit once detected) | E11, E12 |
| 7 | Cursor plugin | `plugins/frihet-erp` via `.cursor-plugin/marketplace.json` | **unknown**. No public listing or version endpoint established; `cursor.com/marketplace` returns 200 but that is a page, not a listing (E13). | `2.0.2` in `plugins/frihet-erp/.cursor-plugin/plugin.json` and `marketplace.json`; the plugin pins `@frihet/mcp-server@2.0.2` | Pin is one patch behind npm `latest` and `package.json` (2.0.3). | `plugins/frihet-erp/`, `.cursor-plugin/marketplace.json`, `marketplace/cursor/SUBMISSION.md` | None automated in this repo; `SUBMISSION.md` says operational steps live outside it. | `scripts/__tests__/cursor-plugin-package.test.mjs` (CI step "Cursor plugin packaging and source startup") | No public issue found. unknown | E13, E14 |
| 8a | Google profile | `src/google-profile.ts`, `FRIHET_GOOGLE_MODE=true` (18 tools) | **unknown**. No public destination found: no `marketplace/google`, no hosted host, no public issue. The source comment says the tool set was "submitted" to a developer preview; that is a code comment, not evidence. | Present in source; `dist/__tests__/google-profile.test.js` is in `npm test`. | Not applicable (no served artifact). | `src/google-profile.ts`, `src/index.ts`, `src/server-composition.ts` | none (local stdio mode only) | Profile tests; mutual-exclusion check across OpenAI/Claude/Google/Muse flags | unknown | E15 |
| 8b | Muse profile | `src/muse-profile.ts`, `FRIHET_MUSE_MODE=true` (18 tools) | **unknown**. `marketplace/muse/README.md` says `SOURCE_PREPARED` and "does not establish submission, partner approval ... or an enabled remote Muse service". | Present in source; `dist/__tests__/muse-profile.test.js` in `npm test`. | Not applicable (no served artifact). | `src/muse-profile.ts`, `marketplace/muse/README.md` | none | Profile tests | unknown | E15 |
| 9 | GitHub MCP Registry page | `github.com/mcp/io.frihet/erp` | Page returns 200 (E13). Version shown: unknown (not read). | n/a | unknown | derived from #2 | follows the official registry | n/a | [#276](https://github.com/Frihet-io/frihet-mcp/issues/276) via the registry row | E13 |
| 10 | Glama | `glama.ai/mcp/servers/Frihet-io/frihet-mcp` | Page returns 200; version unknown (not read). | `glama.json` `2.0.3` | unknown | `glama.json` | none in this repo | none | unknown | E13 |
| 11 | Smithery | URL named in `smithery.yaml` (`smithery.ai/server/frihet/frihet-mcp`) | **404** to this probe. A listing elsewhere is not excluded. | `smithery.yaml` has no version | unknown | `smithery.yaml` | none in this repo | none | unknown | E13 |
| 12 | Gemini CLI extension / Antigravity | `gemini-extension.json`, `marketplace/antigravity`, `.antigravity-plugin` | **unknown**. Both point at the full host (#3). | `2.0.2` in all three manifests | One patch behind `package.json`; they inherit whatever #3 serves. | those files | none in this repo | none found | unknown | E14 |

## Reading the table

- Served vs main, by row: npm 2.0.3 / 2.0.3 (content 10 commits behind); registry 2.0.2 / 2.0.3; `mcp.frihet.io` 2.0.2-hotfix.1 / 2.0.3; `claude-mcp` 1.18.0 / 2.0.3; `openai-mcp` 1.18.0 / 2.0.3 (profile 1.16.6); Claude plugin directory unknown / bundle `1.18.0-preview.5` on both refs; Cursor unknown / 2.0.2.
- Hosted Workers take their version string from `package.json` at deploy time, so `1.18.0` means "built when `package.json` said 1.18.0". It is not a separate profile version. The reviewed-profile version for OpenAI is separate (1.16.6).
- All three hosted hosts answer unauthenticated `tools/list` with 401 and a `WWW-Authenticate` challenge. Tool counts above come from each root document, not from `tools/list`.

## Known gaps (12 Dec 2026)

- [#336](https://github.com/Frihet-io/frihet-mcp/issues/336): `mcp.frihet.io` cannot be redeployed. The full-profile OAuth release contract is on `hold`, and the release workflow correctly refuses `npm-and-worker`. Main-branch changes (effect policy, discovery fixes, Worker dependency patches) reach npm/stdio users only.
- [#276](https://github.com/Frihet-io/frihet-mcp/issues/276): published drift is red. Codes: `PUBLISHED_SURFACE_DRIFT` (npm), `REGISTRY_BEHIND_NPM`, `REMOTE_VERSION_DRIFT`.
- [#253](https://github.com/Frihet-io/frihet-mcp/issues/253): Release Control for 1.18.0, last updated 2026-11-27. Its prepared-state claims predate everything in this snapshot; do not read it as current state.
- [#333](https://github.com/Frihet-io/frihet-mcp/issues/333): MCP-side confirm interlocks for the next Claude connector candidate. The served `claude-mcp` build (`d6258b4`) predates the effect-policy work on `main`.
- [#214](https://github.com/Frihet-io/frihet-mcp/issues/214): Claude Directory tracker, including the plugin directory state (detection, scan, submission, acceptance), which this file cannot read.
- Observed here, no public issue found: the OpenAI public-surface check exits 1 (row 5); the ref's root `.claude-plugin/plugin.json` is stale (row 6); the Cursor plugin pin lags npm (row 7); served `/.well-known/mcp` on `mcp.frihet.io` is internally inconsistent (row 3).

## Evidence

All commands were run on 2026-12-12 between 14:19 and 14:23 UTC from the checkout at `main` = `a83820b`. `UA="frihet-probe/1"`.

```sh
# E1  npm
npm view @frihet/mcp-server dist-tags version gitHead time.modified --json
npm view @frihet/mcp-server time --json | jq -c '{"2.0.2":."2.0.2","2.0.3":."2.0.3"}'
# E2  content gap behind npm gitHead
git rev-list --count 2eaa1676602f442a2c7acfd4984da535c269786a..origin/main        # 10
# E3  official registry (same query the drift detector uses)
curl -sS -A "$UA" "https://registry.modelcontextprotocol.io/v0/servers?search=io.frihet/erp&version=latest" | jq -c '.servers[]|{v:.server.version,l:._meta["io.modelcontextprotocol.registry/official"].isLatest}'
# E4  registry publish runs and releases
gh run list -R Frihet-io/frihet-mcp -w "Publish to MCP Registry" -L 3 --json conclusion,createdAt,event,headSha
gh release list -R Frihet-io/frihet-mcp -L 4
# E5  hosted hosts (h = mcp | claude-mcp | openai-mcp)
for p in / /health /.well-known/mcp /.well-known/oauth-protected-resource /.well-known/oauth-protected-resource/mcp /.well-known/oauth-authorization-server; do curl -sS -A "$UA" -w "%{http_code}\n" "https://$h.frihet.io$p"; done
# E6  unauthenticated tools/list (expected: 401)
curl -sS -A "$UA" -X POST "https://$h.frihet.io/mcp" -H 'content-type: application/json' -H 'accept: application/json, text/event-stream' -d '{"jsonrpc":"2.0","id":1,"method":"tools/list"}' -D -
# E7  is the served build on main, and how far behind
git merge-base --is-ancestor <releaseSha> origin/main ; git rev-list --count <releaseSha>..origin/main
#     mcp.frihet.io 9cfdc20 -> not an ancestor (git branch -r --contains 9cfdc20 -> origin/hotfix/redaction-on-d673492)
#     claude-mcp   d6258b4 -> ancestor, 86 behind;  openai-mcp fd59f0a -> ancestor, 132 behind
# E8  full-profile release contract
cat workers/remote-mcp/full-oauth-release-contract.json                            # status: hold
# E9  Claude Worker deploy path (no workflow deploys it)
grep -n "deploy:claude" workers/remote-mcp/package.json ; grep -il claude .github/workflows/*.yml
# E10 repo's own public-surface check for the OpenAI host
npm run check:openai-public-surface ; echo "exit=$?"                                # exit=1; 4 failing checks
# E11 plugin bundle at the directory source ref
git fetch origin fix/claude-connector-directory-ready
git show origin/fix/claude-connector-directory-ready:plugins/claude/frihet-erp/.claude-plugin/plugin.json | jq -c '{name,version}'
git rev-parse origin/fix/claude-connector-directory-ready:plugins/claude/frihet-erp origin/main:plugins/claude/frihet-erp   # both 4771519b
git rev-list --left-right --count origin/main...origin/fix/claude-connector-directory-ready                                 # 86 1
# E12 directory state is only in the tracker
gh issue view 214 -R Frihet-io/frihet-mcp --json comments
# E13 listing pages
for u in https://smithery.ai/server/frihet/frihet-mcp https://glama.ai/mcp/servers/Frihet-io/frihet-mcp https://github.com/mcp/io.frihet/erp https://cursor.com/marketplace; do curl -sS -A "$UA" -o /dev/null -w "$u %{http_code}\n" -L --max-redirs 3 "$u"; done   # 404 200 200 200
# E14 manifest versions on main
for f in $(git ls-files | grep -E 'plugin\.json$|marketplace\.json$|gemini-extension\.json$'); do echo "$f $(jq -r '.version // .metadata.version' $f)"; done
# E15 profiles
grep -n "FRIHET_GOOGLE_MODE\|FRIHET_MUSE_MODE" src/index.ts ; ls marketplace | grep -i -E 'google|muse'
```

## How to refresh this file

This file is a dated snapshot, not live truth. Re-run the probes and edit the cells; do not edit a cell without a command and a date behind it.

```sh
git fetch origin main && git checkout -B docs/refresh origin/main
npm run probe:destinations          # npm, registry, three hosts: served version, tools, sha (manual; network only here)
npm run gate:published-drift        # repo vs npm vs registry vs remote, same comparator as the daily job
npm run check:openai-public-surface # OpenAI host vs the reviewed profile
```

Then run E3-E15 above for the rows the first three do not cover, and update the date, the `main` SHA and each `E<n>`.
Directory and portal state (Claude Plugin Directory, any provider review) is not readable without a login; read it from the tracker issue, or leave it `unknown`.
`scripts/destination-probe.mjs` prints the first table only. It imports nothing outside Node, sends unauthenticated GETs with the neutral User-Agent, and is not part of the published package or a runtime sink.
