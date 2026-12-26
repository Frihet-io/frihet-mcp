# Changelog

All notable changes to `@frihet/mcp-server` are documented here.

## [Unreleased]

- **`documentNumber` no longer reads as an import field.** Its description said "Externally-issued number for import". An agent that followed it to copy invoices already issued in another program, and then sent them, would issue them a second time. In `create_invoice` the text now says the number is for an invoice Frihet issues now; in `update_invoice`, that it cannot be set or changed there, which is what the API answers. Description only: the input is validated as before.

## [3.1.3] — 2026-12-21

Patch release over 3.1.2. What changes for a user: `send_einvoice`, `get_einvoice_status`, `validate_einvoice_xml` and `export_datev` are labelled unavailable (the public API has no route for them) and `search_tools` hides them; `gestoria_aging_consolidated` returns the API's aging report instead of failing every call, with a new input and output shape; an HTTP 501 from the API is a definite answer, not an unknown outcome (except `ticketbai_submit`, which stays fail-closed, and a 501 that carries one of the four unknown-outcome error codes (`request_timeout`, `network_error`, `response_timeout`, `invalid_response_after_success`)); `search_tools` no longer puts `delete_invoice` in the top 3 for requests that do not ask to delete (#469); the grouped `list_tool_groups` text no longer lists TicketBAI (#454); the OpenAI v8 `clone_invoice_to_draft` description no longer ends with an issue number; the e-invoice refusals are logged and counted as failed calls; the grouped catalogue no longer asks for `confirm=true` on tools that cannot run; example e-mail addresses in the descriptions of six tools use reserved domains. Measured against the published 3.1.2 (the npm tarball: 217 files, content hash `cccbcb8c174f…`, the one the 3.1.2 release record pins), with `tools/list`, `prompts/list`, `resources/list` and the server instructions read over stdio from this tree built, in 15 configurations (default and grouped, each also in demo mode; the OpenAI reviewed, v7 and v8 profiles; Claude full and grouped, and Claude and OpenAI in demo mode; Google and Muse, full and grouped): no tool is added, removed or renamed in any of them, tool order is unchanged, and prompts, resources and instructions are identical (only `serverInfo.version` moves). Tool counts per configuration are the same as in 3.1.2: 168 (default, demo), 171 (grouped, demo grouped), 33 / 37 / 52 (OpenAI reviewed / v7 / v8; 33 in demo), 129 / 132 (Claude full / grouped; 129 in demo) and 18 / 21 (Google and Muse, full / grouped). With descriptions set aside, names, annotations, input schemas and output schemas are identical except for five tools in the default and grouped configurations (and their demo modes): `gestoria_aging_consolidated` (input and output schema, see the migration notes; its capability label goes from `deferred` to `runtime_checked`) and the four e-invoice tools above (`_meta["io.frihet/capability"].callability` goes from `runtime_checked` to `unavailable`). Descriptions differ on 11 tools in the default full configuration (10 in grouped; 5 in OpenAI reviewed and v7, 6 in OpenAI v8 and Claude full, 1 in Google and Muse full, none in Claude, Google and Muse grouped). Size of the `tools/list` JSON, 3.1.2 to 3.1.3, in bytes: default 370,361 to 373,336 (+2,975); grouped 321,228 to 323,215 (+1,987); OpenAI reviewed 79,087 to 79,127; v7 176,643 to 176,683; v8 263,111 to 263,144; Claude full 309,925 to 309,973; Google full 46,192 to 46,200; Muse full 46,168 to 46,176; Claude grouped (292,469), Google grouped and Muse grouped (45,067) do not move. The package has the same 217 files and unpacks to 2,330,063 bytes against 2,315,611 for 3.1.2.

**Migration notes (breaking for callers):**

- **`gestoria_aging_consolidated` input and output (#440).** Input: `workspaceIds` is required, with 1 to 200 ids (it was optional, "defaults to the authenticated gestor"); 0 or 201 ids are refused before any request; `asOf` must be a `YYYY-MM-DD` date; `bustCache` is gone (a caller that still sends it gets the same report, because the server drops arguments the tool does not declare). Output: `totals`, `byWorkspace` and `topOverdue` are gone (the API never returned them, so every call ended in an output-validation error); the structured output is now the API's `data` unchanged (`workspaces`, `currencySummaries`, `rejectedWorkspaceIds`, `failedWorkspaceIds`, `consolidatedBuckets`, `consolidatedTotal`, `consolidatedOverdue`, `asOf`, `generatedAt`) plus `partial`; the schema requires `workspaces`, both id lists, `currencySummaries` and `partial`. In TypeScript, the exported zod schema `gestoriaAgingConsolidatedOutput` (`dist/tools/shared.d.ts`) changes shape the same way, and `getGestoriaAgingConsolidated` on `IFrihetClient`, `FrihetClient` and the demo client takes a required `params` with required `workspaceIds` and no `bustCache`.
- **Exported owner strings (#463).** In `dist/platform-106/erp-contract-coordination.js` and its `.d.ts`, `authoritativeOwner`, `authoritativeMathOwner` and `authoritativeNumberingOwner` are `"Frihet API"` where they were the private repository name: seven string values at four sites (`QUOTE_CONVERSION_ENDPOINT_CONTRACT`, `BATCH_BILLING_AUTHORITY_BOUNDARY`, the state returned by `createBatchRecoveryTracker`, `ERP_CTO_CONTRACT_MATRIX_106`) and the two literal types of `BatchRecoveryTrackerState`, which were literal types before and now carry the new value. A caller that compares these strings, or annotates them with the old literal, must follow. Nothing in a tool answer, description or schema reads them.
- **Deferred and unavailable tools in the grouped catalogue (#447).** The one-line description of a tool that cannot run no longer ends with "Requires confirm=true."; on the default grouped surface that is `period_close`, `period_reopen`, `gestoria_message_send`, `gestoria_template_bulk_send`, `ksef_submit` and `send_einvoice` (measured: the sentence is present in 3.1.2 and absent now). The schema still requires `confirm` where it did, and the local full descriptions keep their text.
- **The four e-invoice and DATEV tools (#442).** They are still registered and their handlers are unchanged: a call reaches the API and answers "unavailable" on its 404. `search_tools` no longer returns them unless the query carries `include:unavailable`; their descriptions open with "NOT DEPLOYED", and the capability label is `unavailable`.
- **A 501 from the API (#441), except `ticketbai_submit`, which stays fail-closed, and a 501 that carries one of the four unknown-outcome error codes (`request_timeout`, `network_error`, `response_timeout`, `invalid_response_after_success`).** The answer now says nothing was done and that retrying will not help, carries no `io.frihet/operationOutcomeUnknown`, and `_meta["io.frihet/recovery"]` is `{ outcomeStatus: "not_started", retryable: false, retryStrategy: "do_not_retry", updateMode: "none" }`. `RecoveryRetryStrategy` in `dist/recovery-ladder.d.ts` gains the member `"do_not_retry"`, so an exhaustive `switch` over it needs a case.

### Changed

- **`send_einvoice`, `get_einvoice_status`, `validate_einvoice_xml` and `export_datev` are labelled unavailable, and `search_tools` hides them (#442).** The public API has no route for any of the four. Capability truth now classes them `unavailable` (runtime_checked 40 → 36, unavailable 8 → 12 in the public capability contract). Each description opens with one "NOT DEPLOYED: the public API has no ... route" sentence, and their README rows say `NOT_DEPLOYED`. The handlers are unchanged: a call still reaches the API and answers "unavailable" on its 404. A search that finds only these tools answers with the existing note "N registered tool(s) match but are not deployed; add include:unavailable to the query to list them", and `include:unavailable` lists them. Full local `tools/list` grows 372803 → 373288 bytes, the grouped remote one 323134 → 323215.
- **Example e-mail addresses in tool descriptions use reserved domains, and the OpenAI-only clone description no longer ends a phrase with an issue number.** `create_client`, `update_client`, `create_client_contact`, `create_vendor`, `update_vendor` and `frihet_portal_onboard_link_generate` showed `acme.com`, `office.com`, `supplier.com` and `empresa.com`; they now show subdomains of the reserved `example.com` (for instance `billing@acme.example.com`), which keep the company word that discovery matches on. `clone_invoice_to_draft` lost "(#344)" from its description. A new test reads tools/list on 16 surfaces, and describe_tool for every catalogue name on the grouped ones, and fails on an e-mail whose domain is not reserved or a Frihet domain, and on any "(#N)". No tool name, schema or tool count changes (168 local full).
- **The README banners say "163 canonical operations", the noun and number of the README badge.** They said "163 tools registered" while the local full profile serves 168 tool names. A test compares both SVGs with the badge.
- **The public tree no longer links to private issues or names the private backend repository or an internal design programme.** The Muse README says "This profile is tracked outside this repository." and the Zapier README says the webhook delivery is "implemented in the Frihet API backend services", with no issue links. The latency artifact, its coordination artifact and the 21-issues reconciliation record say "the backend"; the CI drift-audit comment and an e-invoice test comment no longer name the repository. `workers/remote-mcp/public/releases.json` (served at `/releases.json`) says "the backend" in the 3.1.0 note: that one reaches users only with the next Worker deploy. The agent-views verifier and its artifact are now `scripts/verify-agent-views-and-invoice-continuity.mjs` and `docs/conformance/agent-views-and-invoice-continuity.json` (`artifactVersion` `agent-views-2026-12-16`). The text of the two latency artifacts was edited by hand to match the generator; `--check` covers their numbers, not these strings. Everything else is repository only, not in the package.
- **Seven exported owner strings say "Frihet API" instead of the private repository name, and about 120 comments no longer name that repository or use internal process words.** In `src/platform-106/erp-contract-coordination.ts`, `authoritativeOwner`, `authoritativeMathOwner` and `authoritativeNumberingOwner` were the private repository name and are now `"Frihet API"`. That is seven string values at four sites (`QUOTE_CONVERSION_ENDPOINT_CONTRACT`, `BATCH_BILLING_AUTHORITY_BOUNDARY`, the state returned by `createBatchRecoveryTracker` and `ERP_CTO_CONTRACT_MATRIX_106`) plus the two literal types of `BatchRecoveryTrackerState`, all in the compiled `dist/platform-106/erp-contract-coordination.js` and `.d.ts`. Nothing in a tool answer, tool description or schema changes; the constants are not read anywhere else in the package. The rest is comments, test titles and prose under `src/`, `scripts/`, `workers/` and `docs/` (the build strips comments), plus eight pinned file hashes in `scripts/check-no-analytics-emitters.mjs` that moved with them.
- **The release-train matrix says 3.1.2 is live (repository only, not in the package).** `docs/release-train-105-106-matrix.md` and its JSON listed 3.1.1 as live on npm with 3.1.2 as the candidate; they now list 3.1.2 (npm `latest`, `b36d0d7`; the Official MCP Registry lists it as latest and active) as live, 3.1.3 as the candidate and 3.1.2 as the rollback target. The drift telemetry is the latest run of the drift workflow on `main` (run 50637283274, taken 14:26 UTC before npm served 3.1.2, so it reports `UNPUBLISHED_VERSION` and `REMOTE_VERSION_DRIFT`); its time is now shown. The "& Official MCP Registry" wording follows the version the registry lists (new `registryVersion` field), no longer the absence of drift findings, so a run that predates a publication cannot drop it.
- **Five more test files named in the published `package.json` have descriptive names, and the repository drops an internal tracker id and a private repository name.** In the `test` script, `d4b-hr-payroll-onboarding-tools`, `einvoice-day4-tools`, `mcp-apps-polish-11-10`, `mpp-economy-adr0024` and `security-containment-gate0` are now `hr-payroll-onboarding-tools`, `einvoice-submission-tools`, `mcp-apps-interaction-polish`, `mpp-economy-contract` and `security-containment` (same tests, same count; their titles and header comments lost the internal words). The committed benchmark artifact `docs/conformance/cold-agent-and-journeys-2027.json` renames its first key (the old name carried an internal tracker id) to `coldAgent24`, replaces `baselineReference.issue` with `reference` and sets `benchmarkVersion` to `2027-v3`; the benchmark script and the three tests that read it moved with it, and its `--check` is green. The ecosystem architecture document and the release-train matrix (generator and generated files) say "the backend repository" where they named it. The release-candidate 3.1.3 record was regenerated because `package.json` is part of the package content hash.
- **The Phase 0 conformance record names the source tree it was generated from, not a commit that a squash merge drops (repository only, not in the package).** `versions.serverSha` in `docs/conformance/phase0/baseline.json` and `evidence.json` held the commit the capture started from; a squash merge leaves that commit out of the history of `main`, and the 3.1.0 value was already not an ancestor. The field is now `versions.serverSrcTree`, the output of `git rev-parse HEAD:src` at generation time; it matches a tree in `main` only if `src` does not change between the generation and the merge, so Phase 0 is regenerated as the last commit of a release pull request. It is still the one masked provenance field, and the validator still checks its format (40 hex, now worded "git tree id"). The baseline's `issue` field no longer carries a private tracker reference. `npm run conformance:phase0:check` runs the harness and is green (32 scenarios, PASS=5, 11 inspector cases), so the results did not move.
- **The grouped catalogue no longer asks for `confirm=true` on a tool that cannot run, and a test checks the deferred set against the public OpenAPI (#447).** In grouped mode (`FRIHET_TOOL_MODE=grouped`, the mcp.frihet.io default), the one-line description of a tool whose `confirm` is required ended with "Requires confirm=true." also when its capability is `deferred` or `unavailable`, which invited an agent to ask a person to confirm a call that answers HTTP 501 or "unavailable". It is no longer appended for those tools; on the mcp.frihet.io composition that is `period_close`, `period_reopen`, `gestoria_message_send`, `gestoria_template_bulk_send` and `ksef_submit`, and its `tools/list` shrinks from 321,228 to 321,113 bytes (115 bytes, 28 fewer estimated tokens; `docs/conformance/context-economy-2027.json` and `cold-agent-and-journeys-2027.json` regenerated). The schema still requires `confirm` and `describe_tool` still lists it. Callable confirm-gated tools keep the note, and the approved OpenAI, Claude, Google and Muse profile pins do not move. A new test in `public-capability-truth.test.ts` calls each deferred tool through the real client and requires that the two operations the committed OpenAPI marks `x-frihet-availability: deferred` (`createStayReservations`, `syncStayChannel`) are exactly the routes of `create_reservation` and `sync_channel`, both labelled deferred, that no other tool calls either operation (every registered handler is called), and that every other deferred tool is a named exception: five call routes the OpenAPI does not list, and `gestoria_aging_consolidated` calls a route the OpenAPI documents as live; the route exists, and the tool stays deferred until its contract matches the API (public issue #440).
- **Release projections now agree on 3.1.3.** The catalogue has 163 canonical operations. `localFull` exposes 168 tool names, 11 resources, and 10 prompts; `remoteGrouped` exposes 171 tool names, 7 resources, and 10 prompts; `openaiFull` remains 33 tool names, 0 resources, and 0 prompts by default. The package, lockfile, MCP Registry source descriptor, Glama descriptor, Anthropic connector manifest, skills, Colab notebooks, and default Worker release metadata carry 3.1.3.

### Fixed

- **On the queries of #442, `delete_invoice` no longer takes the top-3 slot a hidden e-invoice tool leaves, unless the query asks for a removal.** Once the four tools above leave the results, `delete_invoice` took their slot (#3) on 5 queries of the issue: four company names ("envía la factura a Elimina Plagas", "a Quita Pelusas SL", "a Borra Manchas SL", "a Elimina Sorolls SL") and "i never said delete the invoice". A removal word right after a preposition is now read as part of a name, unless it is an infinitive ("vamos a eliminar la factura" still asks for a removal) or the next word is an article, a pronoun, the record itself or an id ("help with delete invoice 42", "hjälp med radera fakturan" and "necesito ayuda con borra factura 7" keep delete_invoice where main has it, #3, #3 and #1). A negated verb of saying or asking ("never said", "didn't ask you to", "nunca dije") now negates the removal it reports, up to a comma ("I didn't say that, delete the invoice" still asks). On the general grouped surface the five queries now give `send_invoice` or `get_invoice` first and no removal tool in the top 3; the two explicit requests "once you've checked it, delete the old invoice" and "the invoice isn't valid delete it" give `delete_invoice` at #3, on a score tied with #4: only the name order (`delete_` before `duplicate_`) keeps it there, and a test turns red if a new tool breaks the tie. The base ranking is unchanged.

- **A 501 from the API is a definite answer, not an unknown outcome (#441).** Every 5xx used to get "Frihet could not confirm whether this request completed. Read the current record before deciding whether to retry" with `_meta["io.frihet/operationOutcomeUnknown"]: true`. A 501 now gets `Error: Not implemented (HTTP 501): the server does not implement this operation, so nothing was done. Retrying will not help.` (with the Spanish text after it), no `io.frihet/operationOutcomeUnknown` flag, and `_meta["io.frihet/recovery"]` changes from `{ outcomeStatus: "unknown_check_recent", retryable: false, retryStrategy: "read_state_before_retry", updateMode: "none" }` to `{ outcomeStatus: "not_started", retryable: false, retryStrategy: "do_not_retry", updateMode: "none" }`; `do_not_retry` is a new `retryStrategy` value. A client that branches on that flag or on the recovery object sees the difference. This is what `period_close` and `period_reopen` promised ("will surface the 501 as an error"), and what `sync_channel`, `create_reservation` and the gestoría tools that the API answers with 501 now return. `ticketbai_submit` is the exception: a fiscal submission stays fail-closed, so a 501 there keeps its own outcome-unknown answer (do not report the invoice as filed or as not sent, and confirm with the Hacienda Foral before sending again). A 501 whose error code is one of the four that mean an unknown outcome (`request_timeout`, `network_error`, `response_timeout`, `invalid_response_after_success`) and every other 5xx keep the unknown-outcome answer. The Claude profile, which renders errors from these flags only, keeps its generic text for a 501, but its `_meta` no longer carries `io.frihet/operationOutcomeUnknown: true` for a 501.
- **The grouped catalogue's "Fiscal & compliance" text no longer lists TicketBAI (#454).** The text is served in `list_tool_groups` and in the grouped `tools/list`; it named TicketBAI next to VeriFactu with no condition. The `ticketbai_*` tool descriptions keep the condition. `list_tool_groups` is 22 bytes smaller (4,132 to 4,110); the full local `tools/list` does not carry this text and does not move. Reaches users with the next package release (and with a remote-mcp Worker deploy for the grouped remote host).
- **E-invoice refusals are logged and counted as failed calls (#458).** Eight answers of the e-invoice tools returned a result instead of failing, so the server logged them as successful calls, counted no error and wrote no `tool_error` log line: the 404 answers of `einvoice_export`, `face_submit`, `face_status`, `ticketbai_submit` and `ticketbai_status`, and the local refusals of `face_submit` and `ticketbai_submit` without `confirm=true` and of `ticketbai_submit` with `sandbox=true`. Each is now logged and counted as a failed call, as the 422 and outcome-unknown answers of `ticketbai_submit` already were; the local refusals are logged as failed calls with status 400 and code `client_error`, like a 400 from the API. What the agent receives does not change: the same text, `isError: true`, no `_meta` and no `structuredContent`, byte for byte.
- **The Claude profile's reasons for leaving out eight deferred tools no longer say that their handlers defer execution (#444).** No handler defers anything: each calls the API. For `period_close`, `period_reopen`, `gestoria_message_send`, `gestoria_messages_list`, `gestoria_template_bulk_send`, `create_reservation` and `sync_channel` the reason is now "The backing public API route answers HTTP 501 (deferred); capability truth marks this deferred." `gestoria_aging_consolidated` gets its own reason, without the 501, because the public OpenAPI documents its route, `POST /v1/gestoria/aging`, as live: capability truth marks it deferred, and public issue #440 tracks that label. The reasons changed in `dist/claude-profile.js`, the Claude candidate contract (regenerated) and `marketplace/anthropic/SUBMISSION.md`, which now has one row for the seven tools and one for `gestoria_aging_consolidated`. The same eight tools stay out of the Claude profile, and its `tools/list` does not change.
- **MCP-owned surfaces state the TicketBAI condition instead of sandbox, preview or plain compliance (#454).** The Postman requests "Get TicketBAI Sandbox Status" and "Submit to TicketBAI (Sandbox Preview)" are now "Get Stored TicketBAI Submission" and "Submit to TicketBAI (environment set by the workspace)". Their descriptions say what `ticketbai_status` and `ticketbai_submit` say: the submission goes to the environment (test or production) stored in the workspace's TicketBAI integration, Frihet's settings cannot create that integration, the answer does not say which environment answered, and the QR goes on an invoice only after a person has confirmed production. The submit request no longer sends `{"sandbox": true}` and now has no body, which the published OpenAPI allows (its request body is optional and its only property is the ignored flag): the API does not honour a test-mode flag, it uses the environment stored in the integration, and the MCP tools never send one. The Postman README, the Antigravity READMEs (both copies), the Antigravity rules, the repository-root `rules/AGENTS.md` and `docs/tool-exposure-modes.md` say "TicketBAI submission only through a TicketBAI integration the workspace already has" (the two rules files add the environment and that a result is not a tax filing and its QR is not printed on an invoice until a person confirms production; the Antigravity READMEs add the environment); the Dify provider and the Antigravity plugin descriptions drop TicketBAI from their compliance list. `marketplace/README.md` and both Antigravity READMEs no longer promise "explicit human confirmation" for irreversible submissions: the server's own guard is `confirm=true`, a local interlock the agent sets (on the remote host, e-invoicing submission also needs its own permission), so they say to ask a person first. The `/llms.txt` text of `workers/api-proxy/worker.js` drops its unconditioned TicketBAI mention; it reaches users only when that worker is deployed. A test now checks each sentence of these surfaces and fails on sandbox or preview, compliance or compliant, "is confirmed", "safe to retry" or "human confirmation" next to TicketBAI. No tool, schema or answer changes. Not changed here: `workers/remote-mcp/public/openapi.json` still calls the TicketBAI routes "sandbox/preview", because it is a pinned copy of the API's own definition.
- **`canary:mcp --check` compares the check matrix of the baseline (repository only, not in the package).** `assertMcpBaseline` never read `checkMatrix`, so a check that was `PASS` in `artifacts/mcp-v2-baseline.json` and is `NOT_EXERCISED` or `UNSUPPORTED` today, an emptied matrix, or a hand-edited counter all exited 0 (reproduced on a staged baseline before the change). It now fails with `Check matrix drift` for any check id whose status changed or that exists on one side only (each listed as `id: PASS -> NOT_EXERCISED`, also printed by the script as "All check drifts"), and with `Baseline inconsistent` when the baseline's `summary.checks` counters do not match its own matrix or a check id repeats. A change in either direction asks for `npm run canary:mcp:snapshot`. Against the committed baseline the check still passes. 7 tests added (6 in `mcp-baseline-gate-holes`, 1 on the script); a repeated check id in either side is also rejected.
- **Regenerating the Claude candidate fixture updates its digest pin, and the candidate gate fails when the two differ (#462; repository only, not in the package).** `scripts/claude-hosted-acceptance.mjs` accepts `src/__tests__/fixtures/claude-candidate-contract.json` only when its sha256 equals `FIXTURE_SHA256`, a constant edited by hand. `npm run generate:claude-candidate` now writes that constant together with the fixture, and `node scripts/generate-claude-candidate-contract.mjs --check` (run by `npm run gate:claude-candidate` in the CI step "Claude source profile and isolated topology") also fails when the pin is not the digest of the committed fixture, naming both digests. `--check-pin` checks only the pin, needs no build, and runs as the CI step "Claude candidate fixture digest pin" before the build and `npm test`, so a stale pin fails first. With a stale pin, `--check` exited 0 before this change and exits 1 after it; regenerating restores the pin byte for byte. Without exactly one pin line in the acceptance script, regenerating fails before it writes either file. 5 tests added to `claude-hosted-acceptance.test.mjs`: the committed pin is in step, a stale pin is reported and rewritten, a missing or doubled pin line or a non-digest is refused, `--check-pin` exits 0 on a pin in step and 1 on a stale one, and regenerating against a script without a pin line exits 1 and leaves the fixture and the script as they were.
- **The MCP registry publish workflow installs a named, checksum-verified `mcp-publisher` (repository only, not in the package).** `publish-mcp-registry.yml` downloaded `releases/latest` of the publisher and piped it into `tar`, then ran it with the registry key. It now downloads release `v1.8.41`, checks the archive against its pinned sha256 (the value in the release's checksums file, equal to a download made for this change) and fails before extracting if it differs. Five tests in `release-workflow-contract.test.mjs` pin it: they run the step against a valid archive with the pinned hash (installed) and a valid archive with another hash (stops before extracting), and reject any escape from `set -e` on the checksum line.
- **`gestoria_aging_consolidated` returns the API's aging report instead of failing every call (#440).** Its output schema described `totals`, `byWorkspace` and `topOverdue`, which `POST /v1/gestoria/aging` never returns, so the API's 200 answer ended in `-32602 Output validation error` and no caller got a report. The structured output is now the API's `data` unchanged (`workspaces`, `currencySummaries`, `rejectedWorkspaceIds`, `failedWorkspaceIds`, `consolidatedBuckets`, `consolidatedTotal` and `consolidatedOverdue`, which are null when open balances span more than one currency, `asOf`, `generatedAt`) plus `partial`, true when a requested workspace failed, as the OpenAPI defines it (the API can raise it, but cannot clear it while a workspace failed). The text says how many of the requested workspaces reported, gives one line per currency, never adds currencies together, explains a null consolidated total instead of filling it, labels failed workspaces as a partial report and rejected ones (not an authorised member) as excluded, both left out of every total and never shown as zero balances. The output schema requires only what decides completeness and coverage (the two id lists, `currencySummaries`, `workspaces` and each workspace's `workspaceId`); any other field may be absent, and the text then says "not given" instead of 0. An answer without one of those four lists is a tool error that names it, not a complete report and not an output-validation error. Repeated ids count once. Input: `workspaceIds` is required with 1 to 200 ids, as the OpenAPI says, and `asOf` must be a `YYYY-MM-DD` date; 0 or 201 ids are refused before any request is made. The demo answers in the same shape. The capability label is `runtime_checked` instead of `deferred` (runtime_checked 40 to 41, deferred 8 to 7), so it is no longer a named exception of the OpenAPI parity test in `public-capability-truth.test.ts`; the tool stays out of the Claude profile. The full local tools/list grows from 370,361 to 372,803 bytes (the declared output schema). **Migration:** send `workspaceIds` (1 to 200) on every call, and read `currencySummaries` and the `consolidated*` fields instead of `totals`, `byWorkspace` and `topOverdue`. This is a fix within 3.1.x, not a major release: the old output fields never came back from the API, so no call could succeed with them, and the published API contract already required 1 to 200 `workspaceIds`; 20 tests in `gestoria-aging-contract.test.ts` drive the tool through the MCP SDK (0, 1, 200 and 201 workspaces, repeated ids, one currency, EUR with SEK, zero balance, rejected, failed, a `partial` sent by the API, missing lists and fields, the old shape, the demo) and pin the HTTP body `{workspaceIds, asOf}` and the `{data, meta}` unwrap of `FrihetClient` on a simulated fetch.

### Removed

- **`bustCache` on `gestoria_aging_consolidated` (#440).** The REST route computes the report on every call and has no cache to refresh (the OpenAPI marks `bustCache` as not honoured), so the parameter promised an effect that did not exist. It is gone from the tool, the client and the client interface; a caller that still sends it gets the same report, because the server drops arguments the tool does not declare.

## [3.1.2] — 2026-12-20

Patch release over 3.1.1. What changes for a user: the descriptions of `ticketbai_submit` and `ticketbai_status` (and the output-schema descriptions of their `qrUrl`, `estado` and `errors` fields) say where a TicketBAI submission goes, when the QR may be printed and what a 422 can mean, and the answers to a 422 or an unknown outcome say it too; installing the package runs no script; `--version` and `--help` answer without an API key; the compiled files carry no source-map references; the package has 217 files, one fewer, and unpacks to 2,315,611 bytes against 2,318,672 for 3.1.1. No tool is added or removed and no input or output schema changes shape: against the published 3.1.1, `tools/list` was compared in 15 configurations (default and grouped, each also in demo mode; the OpenAI reviewed, v7 and v8 profiles; Claude full and grouped, and Claude and OpenAI in demo mode; Google and Muse, full and grouped); with descriptions set aside, names, input schemas and output schemas are identical in all of them, and the only text that differs is the tool and field descriptions of those two tools, in the default and grouped configurations.

### Added

- **`--version` and `--help`.** `npx @frihet/mcp-server --version` prints the package version and exits 0; `--help` prints a short usage (five environment variables: `FRIHET_API_KEY`, `FRIHET_DEMO`, `FRIHET_API_URL`, `FRIHET_TOOL_MODE` and `FRIHET_MCP_DEBUG`, and a link to the README) and exits 0. Both answer before any environment check, so they work without `FRIHET_API_KEY`; before, the command exited 1 asking for the key, or, with a key, started the server and waited on stdin.

### Changed

- **The Claude profile's reasons for leaving out six e-invoicing tools no longer cite a private reference.** The reasons for `einvoice_export`, `face_status`, `face_submit`, `ticketbai_status`, `ticketbai_submit` and `send_einvoice` (in `dist/claude-profile.js`, the Claude candidate contract and `marketplace/anthropic/SUBMISSION.md`) dropped a parenthesis with a milestone and a pull request number of a private repository; the rest of each sentence is unchanged. The Claude profile's `tools/list` is unchanged (`--check-profile-pins` green). The published-files gate now allows no private reference at all (it allowed these six).
- **The compiled files no longer point to source maps that are not in the package.** 210 `.js` and `.d.ts` files under `dist/` ended with a `//# sourceMappingURL=` line, while the maps were excluded from the package. `tsconfig.json` now turns `sourceMap` and `declarationMap` off, so the build emits neither maps nor those lines. Measured on that change alone with `npm pack --dry-run --json`: the tarball went from 525023 to 523216 bytes and the unpacked size from 2318167 to 2309359 bytes (217 files either way); the release totals are in the lead above.
- **Ten test files named in the published `package.json` have descriptive names.** In its `test` script, ten test file names carried a tracker id, private pull request numbers or internal process words; they are renamed (contents unchanged apart from titles and comments, same number of tests).

### Fixed

- **The release workflow waits up to 10 minutes for the npm registry (repository only, not in the package).** The `verify-npm` job gave up after 2 minutes (12 attempts, 10 s apart) for the tarball and 30 seconds (6 attempts, 5 s apart) for `gitHead`; on 2026-12-20 npm served the new version about 4 minutes after `npm publish` and the job failed until it was re-run. Both waits are now 60 attempts, 10 s apart, each notice shows the measured elapsed seconds, the download of the registry tarball sits inside the same wait as the `npm view` that returns it, the wait stops at a 10-minute deadline (each `npm view` and download has its own timeout, the job has a 30-minute backstop), and the failure message stays when the wait runs out.
- **The release-candidate record no longer calls a generation-time count "verified".** `liveDriftSnapshotAtGeneration.source` in `docs/conformance/release-candidate-<version>.json` is now `git_history_snapshot_at_generation` (it was `git_history_verified`): the commit and file counts since the published npm commit are taken when the record is generated, not checked against the final history. The 3.1.0 and 3.1.1 records are published and unchanged; the next record carries the new value.
- **Publishing to the MCP registry is a no-op when the version is already listed (repository only, not in the package).** `publish-mcp-registry.yml` now reads the public registry first and, if `io.frihet/erp` is listed at the version in `server.json` (exact name and version, entries with status deleted do not count), skips install, validate and publish with a notice, so creating a GitHub Release for an already published version no longer leaves a red run. If the registry cannot be read, it publishes as before and the notice says so.
- **README e-invoice rows.** The `send_einvoice` and `get_einvoice_status` rows now say that each tool returns `unavailable` when its backend is not deployed for the workspace, as the tool descriptions already state. Two table rows; no tool, schema or behaviour changes.
- **Public tree hygiene.** An internal submission note with local paths was removed from the repository, the ChatGPT 1.0.3 eval script reads the backend checkout from `FRIHET_BACKEND_FUNCTIONS_DIR` instead of a hard-coded path, old CHANGELOG sections no longer cite a private repository, and two docs no longer give the old count of 157 (one of them now states 163 canonical operations and 171 names in the grouped profile). None of these files ship in the npm package.
- **`ticketbai_submit` says when it sends and what its answer does not say.** The description said the tool submits and returns a QR code URL "for printing on the invoice", and that the certificate is configured in workspace settings. It now says, in English and Spanish, that the API sends the invoice to the Hacienda Foral only in the environment (test or production) stored in the workspace's TicketBAI integration, that Frihet's settings cannot create that integration, that without one nothing is sent (the API refuses the call, or returns the stored answer of an invoice it had already accepted), and that an accepted answer does not say which environment answered, so it must not be reported as a tax filing nor its QR printed on an invoice unless a person confirms the environment is production. The input schema, the local refusal of `sandbox=true` and the answers do not change.
- **`ticketbai_status` says it reads Frihet's record, not the Hacienda Foral.** Its description now says, in English and Spanish, that it does not ask the Hacienda Foral and that the stored record does not say whether the submission went to the test or the production environment, as well as that a rejected or interrupted submission is not stored. The answers do not change.
- **The `send_einvoice` unavailable answer no longer calls the TicketBAI route live.** When the dispatch route is absent, the workaround said "face_submit (Spain B2G) or ticketbai_submit (Basque Country) — those endpoints are live". It now points to `face_submit` and says that `ticketbai_submit` sends nothing unless the workspace already has a TicketBAI integration.
- **The `send_einvoice` workaround says that `face_submit` files for real by default.** It pointed to `face_submit` without saying that its default mode is production, which files the invoice with FACe for real when the workspace has a certificate loaded. It now says so and asks the agent to confirm with a person before calling it.
- **README, `context7.json` and the compliance guide agree with the TicketBAI tools.** They said "Frihet does not submit through TicketBAI/BATUZ" while the tool description said it submits. The README rows of `ticketbai_submit` and `ticketbai_status` now say what each tool does and when the call is refused, and `context7.json` and `docs/error-handling-and-compliance.md` now say that Frihet does not offer TicketBAI/BATUZ filing, that its settings cannot set up the TicketBAI integration `ticketbai_submit` needs, that without one the API sends nothing, and that a TicketBAI result must never be presented as a tax filing unless a person has confirmed that the submission went to the production environment.
- **A 422 from `ticketbai_submit` no longer reads as a plain validation failure, and does not invite a blind retry.** The answer was the shared "Unprocessable entity. Semantic validation failed.", which reads as "nothing happened". The API answers this route with 422 when the workspace has no TicketBAI integration or the record of the previous invoice of the chain is incomplete (nothing is sent), when the Hacienda Foral received the invoice and rejected it, and when the Hacienda Foral could not be reached or did not answer after retries, in which case it may have registered the invoice although Frihet stored nothing. Every such 422 now gets one fixed answer, in English and Spanish, that names these causes as examples, says the answer does not tell which, says `ticketbai_status` will not show it, and asks that the invoice is not submitted again until a person has confirmed with the Hacienda Foral whether it is registered. Nothing from the response body is forwarded, and the answer carries no recovery metadata. A 422 whose error code the shared handler reads as outcome unknown gets the outcome-unknown answer below. The call is now logged and counted in the tool metrics as a failed call; it was recorded as a success. Other tools and other status codes do not change.
- **An unknown outcome from `ticketbai_submit` no longer says to read the record before retrying.** For a 5xx answer, a network failure, a timeout, an invalid answer after success or a request still in progress, the answer was the shared "Read the current record before deciding whether to retry". After a failed submission there is no record (`ticketbai_status` answers 404), while the Hacienda Foral may already have registered the invoice. These answers now get one fixed text, in English and Spanish: the outcome is unknown, the Hacienda Foral may have registered the invoice, `ticketbai_status` may show nothing even then, and the invoice is not submitted again until a person has confirmed with the Hacienda Foral whether it is registered. Nothing from the response body is forwarded, the answer carries no recovery metadata, and the call is logged and counted as failed. 400, 403, 404, 409 (other than a request in progress) and 429 keep the shared answers.
- **The TicketBAI output schemas carry the same condition as the descriptions.** The `qrUrl` field of the `ticketbai_submit` and `ticketbai_status` output schemas was described as the "QR code URL to print on the invoice". It now says that the answer (or the stored record) does not say whether the test or the production environment issued it, and that it is printed on an invoice only when a person has confirmed that the submission went to the production environment. The `estado` field no longer gives `'rejected'` as an example: only accepted submissions are stored, so another value can come only from an older record. The `errors` field of `ticketbai_status` no longer says it holds the Hacienda's messages "if rejected": rejected submissions are not stored, so it does not show why a submission was rejected, and errors of a rejection can come only from an older record. Field types do not change.

- **Release projections now agree on 3.1.2.** The catalogue has 163 canonical operations. `localFull` exposes 168 tool names, 11 resources, and 10 prompts; `remoteGrouped` exposes 171 tool names, 7 resources, and 10 prompts; `openaiFull` remains 33 tool names, 0 resources, and 0 prompts by default. The package, lockfile, MCP Registry source descriptor, Glama descriptor, Anthropic connector manifest, skills, Colab notebooks, and default Worker release metadata carry 3.1.2.

### Removed

- **The install script.** Installing the package no longer runs `node scripts/postinstall.js` (it only printed a banner; bun blocks it, and supply-chain scanners flag install scripts), and `scripts/postinstall.js` is no longer in the package. The package declares no `preinstall`, `install`, `postinstall` or `prepare` script, and `npm run gate:analytics` fails if one is added.

## [3.1.1] — 2026-12-20

Patch release over 3.1.0: no tool is added or removed, and no input or output schema changes.

### Fixed

- **The banner states the catalogue count, and the audit now reads it.** `assets/banner.svg` and `assets/banner-light.svg`, the image at the top of the README that ships in the npm package, said 157 tools registered while the catalogue has 163. `scripts/audit-mcp-refs.mjs` did not read either file, so it reported OK; both are now in its file list, and the stale count fails the audit. Both files say 163, and the comment that asked a human to keep the number in step now says the audit does. Nothing else in the images changes.

- **Tools the API does not run say so in their first sentence (#434).** `sync_channel`, `create_reservation`, `gestoria_message_send`, `gestoria_messages_list` and `gestoria_template_bulk_send` call routes that the public API answers with HTTP 501, and their descriptions opened with the action as if it worked; the grouped catalogue, which keeps only the first sentence, showed nothing else. Their first sentence now opens with `NOT IMPLEMENTED, do not call:`, and the next one names the route and the 501. `sync_channel` adds that channels already sync on their own by scheduled iCal polling, and `create_reservation` that reservations are created in Frihet itself. `period_close` and `period_reopen` put the same marker before "TRUST AREA". `ksef_submit` opens with `NOT DEPLOYED:`, says it never calls the API and returns a labelled unavailable error, and its description and unavailable answer say "the Frihet backend" instead of a repository name. A test now requires every tool labelled `deferred` or `unavailable` to open its first sentence with one of the two markers, on the general surface and in the grouped catalogue. The one exception is `gestoria_aging_consolidated`, whose route works and whose label is tracked in #440. The six not-deployed fiscal tools (Modelo 180, 200, 202, 415, 418 and AIEM) had a first sentence longer than 160 characters, so the grouped catalogue and the `search_tools` summary cut it before the part that says the tool never returns data; it now fits, and the test also requires that the first sentence of a `deferred` or `unavailable` tool is not cut by that 160-character cap.

- **`global_search` and `search_workspace_context` say when their search is partial.** When the API answered that a global search did not read every match, the text of `global_search` (general, grouped, MCP Apps and the remote general profile) and of `search_workspace_context` (OpenAI v8) was the same as for a complete answer, and only `truncated` in `structuredContent` said otherwise, so an agent that reads the text could take a partial list for a complete one. That text now starts with a notice: results can be missing and the total can be too low, a record must not be taken as missing, and the list tool of each type searched, read page by page without a text search, reaches the rest. `global_search` gives the notice in English and Spanish, `search_workspace_context` in English. The Claude profile does not change: its text is the JSON of the answer and already shows `truncated`. No input or output schema changes, and answers without the flag do not change.

- **`describe_tool` answers for the fiscal aliases that `tools/list` shows (#395).** On the grouped surfaces, `describe_tool("frihet_modelo_303_summary")` (and 130, 390, 347 and 180, each where `tools/list` lists it) now returns the canonical tool's description, under its canonical name, instead of an error. An alias that a surface does not list stays unknown there. On `claude_grouped_local` and `claude_grouped_remote` the four `describe_tool` answers for the listed aliases change accordingly; `tools/list` does not change.

- **No derived total when a stored amount disagrees with the lines (#400).** For a document without a stored total, the server no longer derives one when a stored withholding, surcharge, tax (`tax`, `taxAmount` or `totalTax`) or subtotal differs from what the lines and rates give by more than 0.01 once both are rounded to cents; the total is reported as unavailable instead. Tax and subtotal stay as the lines and rates give them; a stored withholding or surcharge amount is shown as stored; an unknown withholding shows no rate or amount, as before. A contradiction (a zero rate with a positive amount) is answered as before. A stored total is still used as is. Affects the answers of `get_invoice`, `get_quote`, `create_invoice`, `create_quote` and the invoice and quote lists on the OpenAI profiles, the OpenAI draft and receivables tools, `get_business_period_summary`, `search_clients` and `search_vendors` (OpenAI v7 and v8), `review_invoices`, `review_monthly_billing`, `prepare_monthly_billing_plan` (which keeps its tax decision and shows no amount), `get_daily_operational_brief` and `review_today`. Nothing is written differently.
- **The shutdown log carries the per-stage timing summary (#400).** The `shutdown_metrics` line of a stdio process that served tool calls now includes the closed list of pipeline stages with bounded counters and timings, the total of samples and the dominant stage. Other keys and values are dropped.

- **`mark_invoice_paid` writes only for an issued status.** It goes on only when the stored status is exactly `sent`, `partial`, `overdue` or `paid`. An empty, unknown or wrongly cased status is no longer written: it gets the same answer as a missing or non-text status, which were already refused. That answer now reads "could not be read or its status was not recognised".
- **`review_invoices`: an outstanding amount above the total.** For a sent, overdue or partial invoice, a stored outstanding amount larger than the invoice total now makes the unpaid balance unavailable instead of being skipped.
- **MCP Apps: the "Open in Frihet" button is hidden when it cannot be used.** On screens whose rows give no app link it no longer shows as a disabled button.
- **Release projections now agree on 3.1.1.** The catalogue has 163 canonical operations. `localFull` exposes 168 tool names, 11 resources, and 10 prompts; `remoteGrouped` exposes 171 tool names, 7 resources, and 10 prompts; `openaiFull` remains 33 tool names, 0 resources, and 0 prompts by default. The package, lockfile, MCP Registry source descriptor, Glama descriptor, Anthropic connector manifest, skills, Colab notebooks, and default Worker release metadata carry 3.1.1.

### Changed

- **The compiled files in the package carry no source comments, and far fewer references to private source.** `tsc` now emits the compiled JavaScript and declaration files without comments (`removeComments`); each still ends with its `sourceMappingURL` line, and the hand-written `scripts/postinstall.js` keeps its own comments. The package is smaller than 3.1.0 as published: about 526 kB packed instead of 693 kB, and 2.32 MB unpacked instead of 2.74 MB, in 218 files (3.1.0 has 216). Paths, line numbers and `.ts` file names of backend source, tracker ids and pull requests of the private repository are gone from the files under `dist/`, except six strings of one module, the reasons the Claude profile gives for leaving six e-invoicing tools out, tracked in #444. Still published: the `test` script of `package.json` lists three test files named after a tracker id and two pull requests, and one demo string names `firestore.rules`. Values that named backend source files now say where the evidence is in plain words (`erpSourceEvidence` of `QUOTE_CONVERSION_ENDPOINT_CONTRACT`, `OAUTH_KEY_LIFECYCLE_CONTRACT` and `QUOTE_ATOMIC_CAS_ERP_GATE`, the `summary` of the last one, `erpSurface` of the OAuth entry of `ERP_CTO_CONTRACT_MATRIX_106`, and the message of the quote precondition gate). This change leaves `tools/list` of every profile byte-identical: it changes no tool description, schema or name. A new test, `published-files-no-internal-refs`, reads every text file that `npm pack` would ship and fails on a comment in a compiled file and on the spellings it knows of private paths, `file.ts:123` references, tracker ids, pull requests of the private repository and, under `dist/`, source file names that are not files of this repository. It is a tripwire for those spellings, not a proof that nothing internal ships.
- **A search that the API did not finish now says so (#409).** A text search in the API stops at a limit of 500 records, and the API says when it reached that limit. The server dropped that, so in a company with more records a search could answer "no results", or a total that is too low, as if it were complete. `search_invoices`, `list_products`, `list_clients` and `list_vendors` now keep the results and say, in the text before them and in every profile, that the result is partial and that repeating the call without the text search and reading every page reaches every record. `list_products` with `isActive: true` and no text does the same when one page reads 500 records; its total is right, and `nextCursor` goes on. On the OpenAI v7 and v8 profiles, the text of `search_clients` says it when the recent invoices of the clients come from such a search. The notice is only in the text: no output schema changes, and `structuredContent` has no new field. Without that limit, the answers do not change.
- **The care diagnostic no longer flags an unrecognised source system.** For an imported invoice, `dist/care-diagnostic.js` no longer answers `import_source_system_unknown`; the code is gone from `CareCauseCode`, and the invoice goes on to the status and balance checks. An invoice with `importedAt` set, no `source` and a number that is not final (`documentNumberFinal` is not `true`) still gets `import_source_identity_missing`, as before. No MCP tool uses this module, so no tool answer changes.

### Removed

- **The refusal of a partial search in `list_clients` and `list_vendors` (#409).** They had code to answer an error with `_meta["io.frihet/searchScanTruncated"]`, which never ran with the real API. They now answer with the results and the notice.

## [3.1.0] — 2026-12-19

### Added

- **OpenAI v8 candidate profile (opt-in).** `FRIHET_OPENAI_CANDIDATE_V8=1` together with `FRIHET_OPENAI_MODE=true` (not with grouped tool mode) serves 52 tools, 4 MCP Apps resources and no prompts. That is the 37 tools of the v7 candidate plus 15: four `review_*` tools (`review_invoices`, `review_expenses`, `review_today`, `review_monthly_billing`, each with a `ui://frihet/*.html` resource), `get_invoice_payment_link`, `list_series`, `period_close_status`, `prepare_monthly_billing_plan`, `prepare_receivables_collection_review`, `prepare_expense_document_inbox`, `search_workspace_context`, and four tools that take `confirm`: `execute_monthly_billing_batch`, `update_draft_invoice`, `convert_quote_to_draft_invoice`, `clone_invoice_to_draft`. The profile also adds `seriesId` to `create_invoice`; `vendorId`, `idempotencyKey` and `allowPossibleDuplicate` to `create_expense` (a probable duplicate expense is refused unless `allowPossibleDuplicate=true`); and an `appUrl` output field on `get_invoice`, `create_invoice`, `get_expense`, `create_expense`, `update_expense`, `get_quote`, `create_quote`. The default OpenAI profile (33 tools) and the v7 candidate (37 tools) keep their tool sets. Setting the v8 flag without `FRIHET_OPENAI_MODE=true` now exits with an error; 3.0.1 ignored it.
- **MCP Apps: monthly billing review.** New read-only `review_monthly_billing` tool and `ui://frihet/monthly-billing-review.html` resource, available with `FRIHET_MCP_APPS=1` (172 -> 173 tools, 15 -> 16 resources) and in the v8 profile. It reads invoices, recurring invoices, billable time entries and the time summary, unbilled billable expenses, accepted quotes that are not converted, invoice series and the current fiscal period, and performs no writes.
- **`create_quote` accepts `clientId` alone (#344).** On stdio full, grouped, MCP Apps mode, Google and Muse, `clientName` is no longer required when `clientId` is given, and the new `createClientIfMissing=false` makes a name that matches nothing fail instead of creating a client (demo mode simulates the quote and does not fail). The call fails with "clientId or clientName is required" when neither is present. The OpenAI v7 candidate already accepted `clientId` alone, and v8 does too; the default OpenAI profile and the Claude profile still require `clientName`. Without a `status`, stdio full, grouped, MCP Apps mode and the Claude profile now send `status: "draft"`; in 3.0.1 they left the field out.
- **Runtime stage timing.** Calls to catalogue tools are now timed in memory per stage (`auth_session`, `upstream_api`, `domain_fiscal_transform`, `policy_redaction`, `mcp_wire_serialize`), and the summary is available in process through `getMetrics()`. It is not written to the log, and no network sink is added. `auth_session` only measures work when a hook is registered programmatically, and `domain_fiscal_transform` only while `review_invoices` computes totals.
- **MCP Apps reuse the workspace business context for up to 30 s.** The five review apps read `getBusinessContext` through a per-client cache (max 64 entries, keyed by workspace and a hash of the credential), used for `FrihetClient` and the demo client only.
- **`FrihetClient` option `maxRetries` (0-3, default 3).** Library option only: nothing in `src/index.ts` sets it, so the stdio server behaves as before.

### Changed

- **Context economy on the general surfaces.** `tools/list` on full stdio, grouped and MCP Apps mode no longer carries constraint-free schema constructs: root `$schema` draft-07 markers (336 occurrences in the full list), `-/+Number.MAX_SAFE_INTEGER` bounds on integers (76 occurrences of `9007199254740991`), `additionalProperties: {}`, `propertyNames: {type: "string"}` and the default `execution: {taskSupport: "forbidden"}`. The projection is applied to the `tools/list` response only; handlers and registered schemas are unchanged. The OpenAI, Claude, Google and Muse profiles are not compacted. The grouped meta-tools `list_tool_groups`, `search_tools` and `describe_tool` return compact JSON text (previously 2-space indented), on every grouped profile including Claude, Google and Muse. Measured with `scripts/measure-context-economy.mjs` on 3.0.1 and on this release: full stdio `tools/list` 398,096 -> 366,416 B; grouped 354,570 -> 320,684 B; mean search+describe task on the grouped surface 9,639 -> 7,906 B. Ratcheted by `context-economy.test` and `docs/conformance/context-economy-2027.json`.
- **`search_tools` discovery.** Swedish vocabulary and phrases (invoices, quotes, expenses, clients, suppliers, products, bank, tax; "visa", "skapa", "radera", "skicka", "betala") and rewrite rules were added for Spanish/English expense-ticket ("ticket de gasolina", "fuel receipt") and client-field phrases (#331).
- **MCP Apps shell and apps (`review_invoices`, `review_expenses`, `review_reconciliation`, `review_today`, `review_monthly_billing`).** The `locale` argument now accepts 17 values (`es`, `en`, `sv`, `pt-BR`, `fr`, `de`, `it`, `nb`, `da`, `fi`, `nl`, `tr`, `pl`, `ro`, `el`, `hu`, `ja`; was `es`, `en`). Full server-side text and shell copy exist for `es`, `en`, `sv`; for the other 14 locales only the refresh/attach/prepare/previous/next buttons, the invoice status labels, the amount-state labels and the currency format are localized, and the rest is in English. `review_invoices` gained status `partial`; its unpaid balance now subtracts the paid amount (or uses the `outstandingAmount` that the API gives), and is unavailable (`null`) when it cannot be computed, for example for a partial invoice with neither, or when they do not agree with the total (3.0.1 gave the full total); the paid amount is never shown as zero when the API gives none; and a delivery-continuity field marks a draft, or an issued invoice whose send is not confirmed. Checked rows now also survive a change of the status filter (3.0.1 kept them across pages but cleared them on a filter), so a row that the filter hides can still be attached; the selection chip says how many checked rows are not shown. The screens also gained a search over the loaded rows, a "Clear selection" button and a "Prepare in chat" button that sends the selection to the chat as a user message; `review_monthly_billing` also has an "Open in Frihet" link; `review_expenses` shows receipt provenance (original / OCR / none) and flags probable duplicates; statuses are also drawn as shapes, not only colour; the plain-text fallback for hosts without UI is cut at 3,960 UTF-8 bytes with a "N more" line.
- **Policy redaction.** The withheld-value copies are sorted once per result instead of once per scanned string.
- **OpenAI default profile `create_quote` descriptor.** Same schema; the property order inside `clientName` differs from 3.0.1, so the descriptor is not byte-identical.
- **Package contents.** `dist/canary/` (the internal MCP baseline harness, shipped in 3.0.1) is no longer included in the tarball. The package also contains modules that no entry point imports; they add no tool, resource, prompt, environment variable or behavior.

### Fixed

- **Release projections now agree on 3.1.0.** The catalogue has 163 canonical operations. `localFull` exposes 168 tool names, 11 resources, and 10 prompts; `remoteGrouped` exposes 171 tool names, 7 resources, and 10 prompts; `openaiFull` remains 33 tool names, 0 resources, and 0 prompts by default. The package, lockfile, MCP Registry source descriptor, Glama descriptor, Anthropic connector manifest, skills, Colab notebooks, and default Worker release metadata carry 3.1.0.
- **`search_tools` rarely puts a removing tool you did not ask for near the top (#385).** The query is read for intent (verb, object, negation, "keep X"). On a sample of 500 natural queries in 8 languages, a removing tool nobody asked for (`delete_*`, `leave_cancel`, `remove_team_member`) is in the first three 1 time, against 72 in 3.0.1, and the requested tool is there 331 times, against 262. In the 260 queries of that sample that do not ask for a removal, a removing tool is in the first five 69 times, against 96, and in the first ten 90 times, against 135. In the whole page of 25 it is there more often, 210 against 150, because many queries that returned little or nothing now return a much longer page. These numbers are for the grouped general profile. On the grouped Claude profile, the same 260 queries list one in the first three 0 times (41 in 3.0.1), in the first five 52 (75), in the first ten 90 (120) and in the whole page 204 (146) (#422). When you do ask for a removal, the removing tool can rank higher than in 3.0.1 ("get rid of duplicate clients"), and in some phrases lower ("marca la factura 12 como nula", from #3 or #4 to #11). Some requests to change a role or give access list the access tool lower than 3.0.1 did. Removal requests in French, Italian, German, Portuguese, Catalan or Swedish may not rank the removing tool in the first three, and some do not find it at all ("elimina il fornitore Conti"), as in 3.0.1.
- **Correcting or voiding an issued invoice leads with the credit note (#331).** "corrige la factura", "fix the invoice I issued", "anula la factura" and "void invoice" now rank `create_credit_note` first; 3.0.1 did not list it in the first ten. `delete_invoice` comes second for the two void phrases, where 3.0.1 ranked it first, and is not in the first three for the two correction phrases. For a draft ("cancel the draft invoice") and for explicit deletion verbs ("borrar factura") `delete_invoice` still ranks first.
- **`review_today` answers in the requested language (#401).** Priority titles, reasons, next steps and known unknowns were in Spanish in every locale. They are now in Swedish for `sv` and in English for every other locale except `es`. `get_daily_operational_brief` still answers in Spanish.
- **The daily brief reads the plan and the currency the API returns (#402).** `get_daily_operational_brief` and `review_today` now warn when the monthly allowance of invoices, expense scans or AI messages is at 80% or more; in 3.0.1 that warning never appeared with the real API. Amounts without a currency of their own use the business currency instead of always EUR.
- **Asking for the next page no longer returns the first one (#399).** Some lists took `after` although the API pages them only by `offset` (`list_sales`, `list_reservations`, `list_properties`, `list_kitchen_tickets`, `list_menu_items`, `list_transactions`, `list_time_entries`, `leave_list`), a text search ignores it (`search_invoices` with `query`, `list_products` with `q`), and a value that is not a cursor, such as a document ID, made the API drop `offset` too. Those calls returned the first page again. They are now refused before any request, with `_meta["io.frihet/cursorUnsupported"]`, and the answer says to use `offset`. The schemas do not change.
- **`search_clients` and `search_vendors` end (#410).** On the OpenAI v7 and v8 profiles, a call that continued from a cursor could return a position that was already read, so an agent that followed `nextCursor` never finished.
- **`refund_sale` says what it cannot do (#399).** Its description promised a refund to the original payment method. The API refuses a sale paid on an external card terminal (`card_external`): a person opens the sale in the Frihet app first and follows its instructions before touching the terminal. For a cash sale the call only records the refund, and a person gives the cash to the customer. If the call fails, the text says to read the sale, not to retry, and not to tell the customer that it was refunded.
- **Sales, reservations, properties, bank data and anomalies can be read (#412).** In 3.0.1 the output schemas of these tools did not accept many of the words the app stores, so one completed sale, any reservation, any property or a matched bank transaction made the whole answer fail with `-32602`, and `match_transaction_to_invoice` reported an error after the match was done. The rows are now translated (`completed` is `succeeded`), and the word of the app is in `storedStatus` or `storedSeverity`. The `status` filters of sales and reservations ask for the stored words. `pending` and `posted` bank transactions and `no_show` reservations, which no stored row has, are refused before any request, also in demo mode, with `_meta["io.frihet/statusUnsupported"]`. Reservations and properties return a fixed list of fields instead of the whole stored record; `guestId` is no longer returned. The tools that return these records, and `verifactu_status` and `verifactu_resubmit`, now leave out the fields of the record whose value is `null`; a `null` inside a nested value, such as a line of a sale, stays.
- **`review_reconciliation` knows which transactions are reconciled (#416).** A transaction reconciled as `categorized` was shown as unmatched with no candidates, and the linked document and the account were missing. A `status` filter that no stored row has now says so instead of looking like an empty bank. When it looks for one transaction and does not find it, it says that the transaction does not exist only if it read every row without filters; with a filter, or after the 250 rows that it reads at most, it says that the transaction can still exist (#423).
- **The state of a VeriFactu submission reaches the agent (#417).** `verifactu_status` failed with `-32602` when the stored state was `submitted`, `rejected`, `error` or `halted`, or when the submission had no recorded environment, and `verifactu_resubmit` did when the new submission ended in `rejected` or `error`. `submitted` is now `pending` and `error` is `failed`; `rejected` and `halted` come without `status`, because the first cannot be sent again unchanged and the second has a cause to fix first. The word of the app is in `storedStatus`, and without a recorded environment the answer says `environment: "unknown"`.
- **`ticketbai_submit` refuses `sandbox: true` (#417).** The API ignores that option and uses the environment set in the workspace, so a submission meant as a test could be a real one. It is refused before any request. `ticketbai_status`, which always failed in 3.0.1, reads the stored submission and says so when there is none.
- **The text of an error always arrives (#419).** The official TypeScript client checks the data of an error against the output schema of the tool, and throws the whole answer away when it does not match. With a 404 whose `error` is a text such as "Not found", that happened in 33 tools of the full profile and 18 of the Claude one. An error now carries `structuredContent` only when the output schema accepts it, so a client that read `structuredContent.error` or `_unavailable` no longer finds them in those tools. `isError` and the text do not change. The output schema of `gestoria_messages_list` now also accepts fields beside `messages` and `hasMore`.
- **A wrong id is no longer "not deployed" (#418).** `einvoice_export`, `face_submit`, `face_status` and `ticketbai_submit` told the agent that the endpoint was not deployed when the API did not find the invoice or its submission. They now say what was not found, and whether something was sent.
- **Demo mode answers fit their schema (#419).** Many tools that read or edit a record give `NOT_FOUND` when the demo does not have it; before, the client refused many of those answers, and some tools answered for any id. An edit returns the whole example record, and an invoice or a quote with its new amounts. A simulated invoice or quote has its client and dates, which the OpenAI profiles need.
- **`kitchen_flow_summary` on the Claude profile (#419).** It failed when the API left out an optional number of a station.
- **Seven API errors say what to do (#416).** `INVOICE_CANCELLED`, `INVOICE_STATE_CHANGED`, `UNKNOWN_SERIES_ID`, `MISSING_FISCAL_INFO`, `ALREADY_CLOCKED_IN`, `ALREADY_CLOCKED_OUT` and `NO_ACTIVE_SHIFT` only said "conflict" or "semantic validation failed". The Claude profile keeps its general texts.
- **`mark_invoice_paid` refuses a draft or a cancelled invoice (#330).** The API can mark a draft as paid by issuing it with its definitive number, and can turn a cancelled invoice into a paid one. The tool now reads the invoice first, and writes nothing in those two cases or when it cannot read the invoice. When that read fails for any reason other than a 400, 401, 403 or 404 (for example a 409, a 429, a 5xx, a timeout or a network error), or returns an invoice without a status, the answer says that the invoice could not be read and carries `io.frihet/invoiceUnread` instead of the recovery metadata of the error. A 400, 401, 403 or 404 keeps its usual answer.
- **Swedish texts of the review screens (#405).** Counts and adjectives agree with their noun ("1 faktura", "2 fakturor").
- **MCP Apps: unknown is not zero, stale results are ignored (#351).** Missing reconciliation confidence or score is shown as "Missing" instead of 0; a tool result that arrives after a newer request or after cancellation is dropped; the selected row follows its id across refreshes.

## [3.0.1] — 2026-12-14

### Fixed

- **Recent-document queries and demo-mode ordering (#350).** `DemoFrihetClient.listInvoices` and `listQuotes` now match the ERP query contract: date-filtered queries (`from` or `to`) exclude rows without a stored `documentNumber` and sort by `issueDate`, `documentNumber`, `id` descending while keeping `total` equal to all matching records; undated queries sort by `id` ascending. Synchronized `skill/references/workflows.md`, `skills/frihet-mcp/references/workflows.md`, and plugin document skills with a new `Documentos más recientes` section covering workspace civil cutoff (`to`), filter preservation across `after` cursors, `nextCursor` exhaustion, and separation of undated/unnumbered historical rows.
- **OpenAI v6 authoritative net totals & withholding truth (#364).** Added `src/fiscal-document-breakdown.ts` for tri-state withholding classification (`known` / `none` / `unknown`) and net total calculation across `invoice-review` and OpenAI v6 document outputs without changing the frozen 33-tool OpenAI v6 contract or schemas; only backfills list `row.total` when withholding is not `unknown`, subtracts stored `rawIrpfAmount` / `rawSurchargeAmount` on consistent omitted-rate totals, and fails closed on contradictory projections. Also added Dec 15 widget-origin audit and benchmark coverage.
- **Claude admission 503 diagnostics & directory disclosure gate (#359, #360).** Added structured non-PII `warn` diagnostics (`{stage, policy}`) on Claude Worker `503` admission denials (#345 / #360) and contract-derived effect disclosure gating across directory manifests (#359).
- **Published-SoT AST audit for 3.0.0 wrappers (#347).** Extended `scripts/audit-mcp-refs.mjs` to accept the exact `registerTool` wrapper shapes introduced in 3.0.0 (`dist/effect-policy.js` and `dist/server-composition.js`) so cross-repo published-tarball audits complete instead of exiting inconclusive.
- **OpenAI public-surface `auth.scopes` check (#355, Fixes #341).** Pointed `scripts/check-openai-public-surface.mjs` (`rootProfile`, `discoveryProfile`, `manifestProfile`) at `[FRIHET_CONNECTOR_SCOPE]` instead of `authorizationServer.scopes_supported`. Hosted Worker code and the frozen reviewed descriptor are unchanged.

### Added

- **Opt-in OpenAI v7 / 1.0.3 candidate profile (#365).** Added `FRIHET_OPENAI_CANDIDATE_V7=1|true` (`src/openai-v7/openai-v7-profile.ts`, `docs/openai-v7-candidate.md`) adding `clientId`, `irpfRate`, bounded `idempotencyKey`, and closed `fiscalBreakdown` without altering default-off frozen v6 (`33` tools).
- **Opt-in SEP-1865 MCP Apps surfaces (#362, #363, Refs #351).** Added shared UI foundation and opt-in `review_invoices`, `review_reconciliation`, `review_expenses`, and `review_today` surfaces (blocked on frozen OpenAI and Claude profiles).
- **Verifiable action authorization contract (#361).** Added runtime authorization/freshness contract and Claude `#333` confirm parity gate.
- **Public Open-in-Colab notebooks and CI gates (#349).** Added `examples/colab/01-quickstart-demo.ipynb` (zero-secret demo mode showing tool listing, read-only calls, and `confirm: true` refusal) and `examples/colab/02-connect-your-account.ipynb` (Colab Secrets only, guarded `read_only()` helper), enforced by `scripts/check-colab-notebooks.mjs` and headless execution of the demo notebook in `scripts/run-colab-notebooks.mjs`.

### Changed

- **Local-stdio plugin surface alignment (#348).** Pinned Cursor, Gemini, and Antigravity plugin manifests, Cursor `mcp.json` examples, MCP Registry README example, and plugin skill metadata/counts (`163` canonical operations, `168` `localFull` tool names) to the published 3.0.0 line, and refreshed `docs/distribution/destination-matrix.md`.
- **Claude plugin first-connection guidance and read-only evals (#356).** Updated `plugins/claude/frihet-erp`, `plugins/claude/operational`, and `evals/claude-frihet-erp` with first-connection guidance, first-use localization across all 17 ERP languages, and staged read-only scenarios while preserving the `#350` latest-document guidance. Not part of the npm tarball.
- **Release projections now agree on 3.0.1.** The catalogue has 163 canonical operations. `localFull` exposes 168 tool names, 11 resources, and 10 prompts; `remoteGrouped` exposes 171 tool names, 7 resources, and 10 prompts; `openaiFull` remains 33 tool names, 0 resources, and 0 prompts by default. The package, lockfile, MCP Registry source descriptor, Glama descriptor, Anthropic connector manifest, skills, Colab notebooks, and default Worker release metadata carry 3.0.1.

### Merged since 3.0.0

#347, #348, #349, #350, #355, #356, #358, #359, #360, #361, #362, #363, #364 and #365.

## [3.0.0] — 2026-12-12

### BREAKING

**For clients of the general composition only** (the npm/stdio package and the remote full host `mcp.frihet.io`, the latter only once it is redeployed). An invocation-time effect policy (`src/effect-policy.ts`, #329, calibrated in #330/#332) makes tools that change the world refuse a call without a literal `confirm: true`, before the API client runs. The policy is not installed in the Claude and OpenAI profiles: OpenAI already requires `confirm` on every write; the Claude profile has no MCP-side interlock for 15 tools and for the invoice/quote paths below until the contract decision in issue #214. Details: `docs/effect-policy.md`.

Final behaviour (one statement, superseding the first #329 wording):

- **21 tools newly require `confirm: true`** on every call, joining the 17 that already did (38 in total): `create_webhook`, `delete_client`, `delete_client_contact`, `delete_client_note`, `delete_deposit`, `delete_expense`, `delete_product`, `delete_vendor`, `delete_webhook`, `frihet_gl_entry_approve`, `frihet_gl_entry_reject`, `frihet_portal_domain_remove`, `gestoria_message_send`, `gestoria_template_bulk_send`, `invite_team_member`, `ksef_submit`, `leave_approve`, `leave_reject`, `send_einvoice`, `update_team_member_role`, `update_webhook`.
- **4 tools require `confirm: true` only conditionally** (an optional input otherwise): `create_invoice` and `update_invoice` when `status` is `sent` or `cancelled`, or when `documentNumber` is supplied; `create_quote` and `update_quote` when `status` is present and is not `draft`. A call with no status, `draft`, `paid`, `overdue` or `partial` (invoices) and no `documentNumber` runs with no friction. `paid`, `overdue` and `partial` are refused by the backend with a 409 and nothing is written (API owner, 12 Dec 2026, #330), so the interlock does not add a round-trip before that refusal. The first #329 wording ("status present and not draft" for invoices) no longer applies. Quotes keep the fail-closed rule because it is unknown whether quote status `sent` emails the client.
- `confirm: true` is an interlock, not proof of human approval: the model supplies the field itself, and the server cannot verify that the user authorized the call.

### Added

- **Human confirmation via MCP elicitation (pilot, non-breaking; npm/stdio package).** A call to `create_invoice`, `update_invoice`, `create_quote` or `update_quote` whose trigger fires with `confirm` absent now asks the person through the client when the client declared the `elicitation` capability, instead of returning the refusal. `accept` with `confirm: true` proceeds once; `decline`, `cancel`, an error or a timeout (120 s) refuse with zero API calls. An explicit `confirm: false` is still a refusal and asks nothing. Clients without the capability, and `confirm: true` sent by the agent, behave as before. The always-guarded tools (the 21 above) are not elicited in default mode: their `confirm` is a required boolean, so an omitted one is rejected by schema validation first. New opt-in stronger mode `FRIHET_REQUIRE_HUMAN_CONFIRM=true` (or `1`; default off; any other non-empty value other than `false`/`0` logs one warning on the first server composition and stays off) requires the person's answer even when the agent sent `confirm: true`, and refuses clients that cannot elicit. The elicitation text lists the fired trigger(s) first, then declared argument names (plus an enum `status`), never other values. The answer comes from the client, which the server cannot authenticate. Whether the remote Worker reads the variable is not verified on workerd (`docs/effect-policy.md`, "Human confirmation via elicitation"). (#338)
- **`create_invoice` client identity and retry key** (all profiles except the reviewed OpenAI profile, whose contract v6 is unchanged; follows a backend change): `clientName` is now optional when `clientId` is sent (`clientId` itself was already an optional input in 2.0.3); new `createClientIfMissing` (only with `clientName`; `false` fails instead of creating a client when no name matches) and `idempotencyKey` (1 to 64 characters; sent as the `Idempotency-Key` header, never in the body; the key is meant to make a retry with the same value not create a second draft; deduplication is done by the API). A call with neither `clientId` nor `clientName` is refused locally. 404 `CLIENT_NOT_FOUND`, 409 `CLIENT_NAME_AMBIGUOUS` and 422 `CLIENT_NOT_FOUND_BY_NAME` return static guidance without echoing backend ids, names or messages; API errors are keyed on the machine `code` when `error` carries prose. Name resolution lives in the Frihet API. (#322)
- **Provisional drafts.** A `create_invoice` call with `status` absent or `draft` and no `documentNumber` is sent with `provisionalDraft: true`: the draft is created without an invoice number and without consuming a sequence; the API assigns the number when the draft is issued (API v139 `provisionalDraft` description; issuing is `update_invoice` with status `sent`, which needs `confirm: true`, or `issue_invoice`). The tool output refers to the draft by its id. A supplied `documentNumber` or any other status never sends the flag, a blank `documentNumber` is refused locally, and `update_invoice` never sends it. `duplicate_invoice` creates the same unnumbered draft. The reviewed OpenAI profile keeps numbered drafts, as its contract discloses. (#322)
- **Maintainer tooling (not in the npm tarball):** `npm run verify:all` runs the pull_request workflow steps in CI order, with a parity test that fails when a CI `run:` step has no counterpart, and `expected-test-counts.json` plus `scripts/check-test-counts.mjs` fail CI when a per-package test count drops (#342); `npm run probe:destinations` and `docs/distribution/destination-matrix.md`, a manual probe and a dated snapshot of what each destination serves (#340).

### Changed

- **Effect policy for the general composition** (#329, #330, #332), as described above. `docs/agent-onboarding.json` now lists `confirm` inputs per profile (`humanAuthority.confirmByProfile`, replacing the single `confirmRequired` list), with conditional triggers expressed as `in` / `except` / `present` rules.
- **Tool discovery** (#328): grouped `search_tools` indexes the full ES/EN description accent-insensitively, treats 3-digit model numbers as exact identifiers (no substitute model), hides undeployed tools unless `include:unavailable` is present, answers misses with a compact negative plus close-name suggestions, and returns an orientation for an empty query; `describe_tool` describes the meta-tools; `list_tool_groups` reports an `unavailable` count when non-zero. No tool descriptor, schema or frozen-contract change; the Claude profile pins its `search_tools` text.
- **`search_tools` recall for user-phrased queries** (#339, Refs #331): input-field names are indexed as weak evidence (never for ids, regimes or safety); a synonym lexicon maps phrases to the right object, for example a supplier bill, receipt or ticket is an expense and never a sales invoice, `abono` is a credit note, `anticipo` is a deposit; interrogatives never unlock an action; lookup tables are prototype-safe (`constructor` was read as a model id and a tax regime). Measured on the new 144-query ES/EN fixture `src/__tests__/fixtures/discovery-intents-userphrased.json`: recall before, from the #339 commit, 68/131 (Claude surface) and 73/140 (general); after, on this tree, 126/129 and 134/138 (the fixture lost two entries that had no stock capability, so the denominators differ); wrong-object mutating top-1 on the user-phrased fixture 3 before, 0 after. Tool ranking only; no descriptor changed.
- **Remote Worker OAuth authority error codes (R3)** (#337, `workers/remote-mcp`, not in the npm tarball): the Worker classifies provisioning and key-revocation failures from a closed 24-code table (`OAUTH_AUTHORITY_CODES`; anything unlisted or mismatched in status, endpoint or profile is a stop), reads the error body bounded (4 KiB, 2 s) and never logs or echoes it. `requireCode` stays `false` for both hosted profiles (the OpenAI flip waits on the API side); `honorCodes` is `true` for openai and `false` for claude. This code takes effect only when the corresponding Worker is redeployed, which this release does not do.
- Public OpenAPI mirror `workers/remote-mcp/public/openapi.json` synced to canonical public API v139 (client identity on invoices and quotes, conflict responses), so `gate:openapi-fresh` is green again (#343). Not in the npm tarball.
- `expense-batch` prompt resolves the tax territory with `get_business_context` instead of silently assuming mainland IVA when `fiscalZone` is omitted (#327).
- Release workflow: `verify-npm` retries the npm registry metadata readback after OIDC publish instead of failing with a false E404 (#320).
- Test wiring: seven suites that no script ran are now part of `npm test`, and a gate fails when a test file is neither wired nor declared live-only (#326).
- Security patch of locked dependencies in the root and Worker lockfiles (cross-spawn, undici, ws, sharp, esbuild; #334). The published package's own `dependencies` are unchanged.
- Claude plugin bundle `1.18.0-preview.5` (#323, #324): evals moved out of the plugin root, per-field directory policy gate, export pruning. This changes the plugin source only; it is not part of the npm tarball.
- **Hosted profiles are unchanged by this release.** The hosted OpenAI (`openai-mcp.frihet.io`) and Claude (`claude-mcp.frihet.io`) Workers are not redeployed, so what they serve does not change; nothing here lands on them until a separate, owner-run Worker deploy. The Claude candidate descriptor for `create_invoice` changes in source for the NEXT directory candidate (fixture and pinned SHA regenerated in #322); the candidate already submitted is on a separate ref and is untouched.
- **Release projections now agree on 3.0.0.** The catalogue has 163 canonical operations. `localFull` exposes 168 tool names, 11 resources, and 10 prompts; `remoteGrouped` exposes 171 tool names, 7 resources, and 10 prompts; `openaiFull` remains 33 tool names, 0 resources, and 0 prompts. The package, lockfile, MCP Registry source descriptor, Glama descriptor, Anthropic connector manifest, skills and default Worker release metadata carry 3.0.0. This changelog does not assert a hosted Worker deployment or directory acceptance.

### Upgrading from 2.0.x

For callers of the npm/stdio package, and of the remote full host after it is redeployed:

1. Any saved call, automation or prompt that invokes one of the 21 tools above must now pass `confirm: true`. Without it the tool returns a refusal and the API is never called.
2. If you create or update invoices with `status: "sent"` or `"cancelled"`, or with a caller-chosen `documentNumber`, or quotes with a non-draft status, add `confirm: true`. Drafts are unchanged.
3. Set `confirm: true` only after the person has explicitly authorized that exact call. It is a local interlock against accidental calls, not an approval record. If your MCP client declares the `elicitation` capability, a call to one of the four conditional tools that omits `confirm` shows the person a prompt instead of returning the refusal; to require the person's answer even when the agent sends `confirm: true`, set `FRIHET_REQUIRE_HUMAN_CONFIRM=true` (default off; a client that cannot elicit is then refused).
4. `create_invoice` drafts no longer carry an invoice number when created: a draft (status absent or `draft`, no `documentNumber`) is created unnumbered, and the number is assigned when it is issued. Callers that read `documentNumber` from a `create_invoice` or `duplicate_invoice` response of such a draft will find no number there: use the invoice id, and read the number after the draft is issued. The reviewed OpenAI profile keeps numbered drafts.
5. `create_invoice` accepts `clientId` without `clientName`, plus `createClientIfMissing` and `idempotencyKey`. To retry safely after a lost response, send the same `idempotencyKey` on the retry; without a key, a retry can create a second draft.
6. Grouped `search_tools` (`FRIHET_TOOL_MODE=grouped`, and the remote full host) changed behaviour (#328, #339): an empty query returns an orientation instead of the first 25 tools; registered-but-undeployed tools are hidden unless the query carries `include:unavailable`; fiscal model numbers are matched exactly and never substituted; user-phrased queries rank the intended tool higher. Callers that parsed the old empty-query listing must call `search_tools` with a query or `group`.
7. To stay on the previous contract, pin the exact previous version, 2.0.3. Caret ranges anchored on 2.x do not move to 3.x.

### Merged since 2.0.3

#320, #323, #324, #326, #327, #328, #329, #332 (which carries #330), #334, #337, #338, #339, #340, #342, #343 and #322.

## [2.0.3] — 2026-12-06

### Added

- Five canonical operations since the published 2.0.2 artifact (158 to 163): read-only `get_banking_transaction_suggestions`, `get_quote_pdf`, `get_invoice_payment_link` and `list_series`; plus `issue_invoice` with explicit confirmation and idempotency. The payment-link operation was an opt-in contract in 2.0.2 and is now registered in the main catalogue. The reviewed OpenAI and Claude tool inventories remain unchanged.

### Changed

- Updated Spanish fiscal read guidance for RDL 43/2026: Modelo 130 uses the requested period and year-to-date limits; the calendar distinguishes REDA from ordinary IVA, IGIC and IPSI. These guidance changes do not submit fiscal filings.
- Clarified that creating an invoice draft counts toward monthly invoice usage even when analytics are declined. The underlying Frihet service may send the invoice-creation event to PostHog only under the connected account's separate analytics choice.
- Added bounded remediation hints for 409/422 API errors and refreshed the source OpenAPI projection and offline cross-surface authority for the 163-operation catalogue. This changelog does not assert a hosted Worker deployment or directory acceptance.
- Disabled automatic Worker invocation URL logs while retaining sanitized application logs; this source privacy policy covers the full and inherited OpenAI profiles plus the isolated Claude configuration (#307).
- Corrected FACe receipt interpretation and status-envelope handling: canonical registry and processing fields are preserved, incomplete receipts remain uncertain, and replay without a reported original mode does not claim a live or simulated submission (#308).
- Exposed and forwarded the four existing optional participant/reference fields for Peppol XML export. Participant IDs are explicit, stored reference/PO fallbacks remain with the ERP, and XML preparation does not issue or send the invoice (#309).
- Routed photos and PDFs of receipts and incoming supplier invoices to capture in Frihet Expenses. The README and bundled expenses skills look up recorded expenses with `get_expense` or `list_expenses`, continue pending captures in the app, and keep `create_expense` behind verified fields and explicit authorization (#310).
- Applied one output privacy boundary to tool and resource results in every server profile: the default stdio profile, the remote full host, and the reviewed profiles, which keep their stricter redaction on top. Government tax identifiers, signing secrets, and credentials are removed; bank identifiers keep only their last 4 characters; copies of withheld values are scrubbed from text and embedded JSON. `list_bank_accounts` and `get_bank_account` return `ibanLast4`, and the client and vendor list descriptions state that tax IDs are not included. Other contact fields, such as email, are unchanged (#312).
- Scrubbed copies of withheld tax and bank identifiers from free-text fields, such as document notes and descriptions, and from text blocks in every server profile, including profiles that apply their own stricter field removal (#313).
- Scrubbed formatted copies of withheld tax and bank identifiers across separators, optional ISO prefixes, and IBAN domestic bodies, aligned `get_invoice_einvoice` scope docs, and added HTTP `409` remediation guidance for non-deletable expenses in `delete_expense` (#314, #315).
- Aligned `einvoice_export` scope docs with `get_invoice_einvoice`, scrubbed `payroll_export` SSN/DNI copies across all profiles, and added profile output-privacy tests (#316).
- Added root `context7.json`, English technical reference docs (`docs/`), and README truth alignments (#317).
- **Release projections now agree on 2.0.3 for the npm package.** The catalogue has 163 canonical operations. `localFull` exposes 168 tool names, 11 resources, and 10 prompts; `remoteGrouped` exposes 171 tool names, 7 resources, and 10 prompts; `openaiFull` remains 33 tool names, 0 resources, and 0 prompts. The package, lockfile, and MCP Registry source descriptor carry 2.0.3; published directory pins remain subject to their own release process.

## [2.0.2] — 2026-11-09

### Added

- **Purchase-order read tools (`list_purchase_orders` and `get_purchase_order`, ADR 0027 S2, #223).** Exposes the read-only `/v1/purchase-orders` surface (`status`, `vendorId`, `limit`, `offset` on list; `id` on get) under `purchase-orders:read | purchase-orders:* | *`. Write operations remain unexposed pending human-authority semantics.
- **Dedicated invoice portal payment link MCP contract (`get_invoice_payment_link`, #281, with a backend change).** Adds an opt-in candidate contract (`src/invoice-payment-link.ts`) for retrieving a hosted customer payment link for an issued/sent/overdue invoice (bringing total shipped tool contracts across default and opt-in modules to 159).
- **ChatGPT 1.0.3 candidate package (#259) and MPP M0–M4 sell-side sandbox eligibility (#271).** Adds the 37-tool / 4-skill OpenAI 1.0.3 candidate bundle and HTTP 402 / MCP Payment Protocol sell-side sandbox verification (`src/mpp-sandbox.ts`).

### Changed

- **Release projections now agree on 2.0.2 and the generated runtime inventory.** The catalogue has 163 canonical operations (including the source additions under Unreleased). `localFull` exposes 168 tool names, 11 resources, and 10 prompts; `remoteGrouped` exposes 171 tool names, 7 resources, and 10 prompts; `openaiFull` remains 33 tool names, 0 resources, and 0 prompts. The package, lockfile, MCP Registry server descriptor, README, Glama descriptor, Anthropic connector, skills, and default Worker release metadata carry the same current version/count truth.

## [2.0.1] — 2026-11-08

### Changed

- **Public README front page rewritten for distribution and quick start (#277).** Leads with distribution surfaces, quick start, and grouped vs. local capability truth; collapses the full operation reference table so npm and GitHub readers reach installation and authentication first without changing any shipped tool, resource, or prompt.
- **MCP Registry listing metadata and published-drift issue reporting (#274).** Adds `websiteUrl` and light/dark icons to `server.json`, compares `https://mcp.frihet.io/health` version against npm `latest` in `scripts/published-artifact-drift.mjs`, and opens/refreshes/closes a tracking issue from `.github/workflows/published-drift.yml`.
- **Release projections now agree on 2.0.1 and the generated runtime inventory.** The catalogue has 156 canonical operations (157 measured in 1.17.0, minus the two withdrawn tools, plus `global_search`; #124 withdrew the dead `onboarding_status` / `onboarding_persona_set` tools pending the backend shipping the `/v1/onboarding/*` family). `localFull` exposes 161 tool names, 11 resources, and 10 prompts; `remoteGrouped` exposes 164 tool names, 7 resources, and 10 prompts; `openaiFull` remains 33 tool names, 0 resources, and 0 prompts. The package, lockfile, MCP Registry server descriptor, README, Glama descriptor, Anthropic connector, skills, and default Worker release metadata carry the same current version/count truth.

## [2.0.0] — 2026-11-05

### BREAKING

This is a major release. The tool contract changed against `1.17.0` (the last published version): 2 tools were removed, 13 tools changed their required or accepted inputs in a way that makes some previously valid calls fail, and 5 tools changed additively. The list below was produced by instantiating the `v1.17.0` build and this source and diffing `tools/list` (names, `inputSchema.required`, properties, enums, formats and annotations); the surface is 162 tool names in 1.17.0 and 161 here (156 canonical operations plus 5 fiscal aliases). Resources (11) and prompts (10) are unchanged. Output shapes were not compared field by field.

`1.18.0` was prepared in the repository but never published to npm. Its changes ship here, and the CHANGELOG entries that were filed under it are part of this section.

**What users on `latest` will see.** `npm install @frihet/mcp-server`, `npx @frihet/mcp-server` and any unpinned MCP client configuration resolve to the new major (`2.x`) instead of the previous release on the next install or cache refresh. Caret ranges anchored on the 1.x line do not move to the new major. Agent prompts, automations and saved tool calls that name a removed tool receive a tool-not-found error, and calls that omit a newly required input or send a removed input receive a validation error before any request reaches the API.

To stay on the old contract, pin the exact previous version, 1.17.0.

#### Removed tools (2)

| Tool | Migration |
|---|---|
| `onboarding_status` | No replacement. The ERP `/v1/onboarding/*` family is not shipped (#124). Remove the call. |
| `onboarding_persona_set` | No replacement. Remove the call. |

#### Tools with changed inputs that break existing calls (13)

| Tool | Change | Migration |
|---|---|---|
| `face_submit` | `confirm` is now required | Pass `confirm: true` after the user authorizes the submission. |
| `ticketbai_submit` | `confirm` is now required | Pass `confirm: true` after the user authorizes the submission. |
| `run_recurring_now` | `confirm` is now required; `openWorldHint` is now `true` | Pass `confirm: true`; it authorizes invoice creation, configured webhooks and possible fiscal issuance. |
| `create_deposit` | `clientName`, `date` (`YYYY-MM-DD`) and `description` are now required; `amount` must now be greater than 0 (was unbounded, so 0 and negative amounts now fail); `notes` and `status` removed; unknown properties are rejected; length limits added | Send the three fields; move any `notes` text into `description`; stop sending `status`. |
| `update_deposit` | `amount`, when sent, must now be greater than 0 (0 and negative amounts now fail); `notes` and `status` removed; unknown properties are rejected; same length and date limits as `create_deposit` | Move `notes` text into `description`; stop sending `status`. |
| `apply_deposit` | `invoiceId`, `invoiceNumber` and `amount` (greater than 0) are now required; `notes` removed; unknown properties are rejected | Send the invoice id and number and the amount to apply; drop `notes`. |
| `refund_deposit` | `reason` and `notes` removed; optional `amount` added (omit it for the remaining balance); `idempotentHint` is now `false`; unknown properties are rejected | Drop `reason` and `notes`; pass `amount` for a partial refund. `confirm` was already required. |
| `einvoice_export` | `format` no longer accepts `facturx-extended`, `facturx-basic`, `facturx-minimum`; `fa-2-ksef` added; `readOnlyHint` is now `false` | Use `facturx-en16931` (Factur-X profiles other than EN 16931 now fail instead of collapsing to it) or another listed format. |
| `frihet_bank_rule_create` | `conditions` and `actions` replaced by required `bankConditions`, `action` and `actionConfig` | Rename `conditions` to `bankConditions`; replace the `actions` list with one `action` plus its `actionConfig` payload (see the field descriptions for each action). |
| `frihet_gl_entry_reject` | required `reason` replaced by required `note` | Send the rejection text as `note`. |
| `gestoria_aging_consolidated` | `ownerUid` removed; `workspaceIds`, `asOf` and `bustCache` added (all optional) | Stop sending `ownerUid`; use `workspaceIds` to select workspaces. |
| `anomaly_list` | `severity` is now `warning` or `critical` (was `low`, `medium`, `high`, `critical`); `type` is a closed enum (`daily_exceeded`, `weekly_exceeded`, `annual_approaching`, `annual_exceeded`, `missing_break`) | Map `low`/`medium` to `warning` and `high` to `critical`; use one of the listed `type` values. |
| `leave_request_create` | `type` is now one of `vacation`, `sick`, `personal`, `parental`, `bereavement`, `other` (was a free string) | Map custom leave labels to the closest listed value. |

#### Additive changes (5, not breaking)

`global_search` (new, read-only); `create_invoice` and `update_invoice` accept `fiscalTreatment`; `attendance_clock_in` and `attendance_clock_out` accept `idempotencyKey`; `list_team_members.status` also accepts `expired` and `invalid`.

### Added

- **No-Code & Visual Agent Ecosystems (Dify, Flowise, Make.com).** Added official tool manifests and configurations under `marketplace/`:
  - `marketplace/dify/`: Dify Tool Provider specification (`provider.yaml`) with bilingual English/Spanish labels and draft-only invoice creation.
  - `marketplace/flowise/`: Flowise Custom Tool node (`frihet_custom_tool.js`) for LangChain/LangGraph canvas agents.
  - `marketplace/make/`: Make.com (Integromat) App Definition (`app-definition.json`) with HMAC-SHA256 webhooks and REST actions.
- **Official Postman Collection v2.1.0 (`marketplace/postman/`).** Added production Postman collection and environment files with pre-configured requests and automated test assertions validating HTTP 200/201 and draft status enforcement.
- **GitHub Copilot Integration Suite (`marketplace/copilot/`).** Added `.github/copilot-instructions.md` and VS Code MCP settings for GitHub Copilot Workspace and Copilot Chat.
- **Automated Cross-Platform Marketplace Contract Guard (`scripts/check-marketplace-contracts.mjs` / `npm run check:marketplace`).** Added verification script checking all JSON/YAML manifests, draft-only invariant preservation, and secret leak prevention across 23 marketplace surfaces.
- **Multi-Agent & AI Framework Toolkits (Vercel AI SDK, Google Genkit, AutoGen, LlamaIndex).** Expanded Frihet ERP native toolkits under `marketplace/`:
  - `marketplace/vercel-ai/`: Native AI SDK Core tools with Zod schemas and Next.js App Router example route (`example-nextjs.ts`).
  - `marketplace/genkit/`: Google Genkit toolkit with Gemini 1.5/2.0 Pro/Flash flows (`example-flow.ts`) and Zod parameter validation.
  - `marketplace/autogen/`: Microsoft AutoGen v0.4+ Python enterprise agent tools with Pydantic v2 schemas and runnable multi-agent script (`example_autogen.py`).
  - `marketplace/llamaindex/`: LlamaIndex `FrihetToolSpec` with FunctionTools, draft-only invariant enforcement, and runnable agent (`example_agent.py`).
- **Zapier Actions & MCP Integration (`marketplace/zapier/`).** Added official definition for Zapier AI Actions and Triggers (`invoice_paid`, `invoice_created`, `create_draft_invoice`, `create_client`) with HMAC-SHA256 signature verification.
- **Cursor IDE Integration Kit (`marketplace/cursor/`).** Added production-ready `.cursor/mcp.json` configuration and semantic `.cursor/rules/frihet.mdc` rules grounding Cursor Composer and Agent mode in non-destructive draft invoicing and European/Spanish VAT/IGIC regimes.
- **Claude Code CLI Integration Guide (`marketplace/anthropic/claude-code.md`).** Documented one-line stdio and SSE streaming connections for Anthropic's Claude Code terminal agent and Claude Desktop.
- **Raycast Extension Manifest (`marketplace/raycast/`).** Added extension package manifest and commands (`search-invoices`, `monthly-summary`, `create-draft-expense`) for macOS founders.
- **Multi-Surface Distribution & Ecosystem Matrix (`marketplace/README.md`).** Centralized public contract facts and tracking matrix spanning 18 official distribution surfaces across MCP registries, AI agent frameworks, automation platforms, and IDE extensions.
- **Google Connected Apps Platform Curated Profile (#262).** Added an 18-tool curated profile (`GOOGLE_CONNECTED_APPS_TOOL_NAMES`) in `src/google-profile.ts` conforming strictly to Google's October 2026 guidelines. Enforces draft-only mutations for invoices/quotes/expenses, deep output redaction for European tax IDs and bank accounts, and `readOnlyHint: true` on analytical queries.
- **Meta Muse Official Connector Package.** Added official integration package and manifest in `marketplace/muse/` declaring the 18-tool small-business profile, OAuth/API-key gateway bindings, and draft-only financial invariants (resolving a backend issue).
- **Multi-Agent Python Toolkits (CrewAI & LangChain/LangGraph).** Added native agent toolkits under `marketplace/crewai/` and `marketplace/langchain/` with Pydantic v2 schemas, strict type-checking, runnable multi-agent CFO/Collections examples, and LangGraph human-in-the-loop (`interrupt_before=["frihet_draft_invoice"]`) safety patterns.
- **Smithery CI Configuration (`smithery.yaml`).** Added root Smithery server manifest for zero-config indexing and containerized agent execution.
- **Official MCP Registry Specification Documentation.** Added reference guide and publication instructions in `marketplace/mcp-registry/` tracking the canonical `server.json` manifest (`io.frihet/erp`).
- **`global_search` adds one read-only, workspace-scoped canonical operation (#168).** It wraps `GET /v1/search/global` across invoices, expenses, vendors, clients, and products with `q` (1–200 characters), an optional five-value `types` filter, `limit` 1–50, and `offset` 0–1000. Its result uses the endpoint's own `{ data, total, limit, offset, hasMore, query, types, truncated? }` envelope; this is intentionally not described as the standard single-resource pagination envelope. The OpenAI allow-list is unchanged. All 10 focused tests in `src/__tests__/search-tools.test.ts` are now executed by `npm test`.
- **A fail-closed release pipeline for npm and the full-profile Worker (#171, #173).** The ten-job workflow verifies the exact `origin/main` source, runs release gates, packs deterministic npm evidence, authorizes the protected environment, publishes through npm OIDC, compares the registry tarball byte-for-byte with the local pack, verifies npm `gitHead`, and, for the `npm-and-worker` target, explicitly deploys only the default Wrangler environment at `mcp.frihet.io`, reads back its source SHA/version, creates the exact-SHA GitHub Release, and then starts downstream refreshes. CI runs the real `actionlint` parser, while 37 executable tests in `scripts/__tests__/release-workflow-contract.test.mjs` freeze the dependency graph, dry-run non-mutation, permissions, lockfile authority, toolchain, and provenance checks. Before the first irreversible mutation, authorization also verifies the required configured credentials and the required full-profile Worker secret names; it never reads or prints Worker secret values.
- **`frihet://config/invoice-statuses` now includes the `partial` status and explicit transition paths (#198).** A partially paid invoice with a remaining balance can move to paid, overdue, or cancelled, and the resource lists only real invoice webhook events (a partial payment is reported as `invoice.payment_status_updated`).
- **`npm run check:openai-public-surface` checks the reviewed host's public responses (#185).** It runs with bounded time and size, no credentials, no followed redirects and no tool execution, and distinguishes a contradiction from an inconclusive network or upstream failure. The reviewed host's public root no longer links the full OpenAPI catalogue.
- **An explicit `npm-only` release target (#193).** It publishes and verifies the existing v1 package through the protected `npm-release` environment without deploying a Worker, creating a GitHub Release, or triggering registry cascades; `npm-and-worker` keeps the reviewed Full OAuth hold.

### Security

- **The provisioning service credential is no longer sent to the public API.** The OAuth Worker attached it as the `x-frihet-oauth-key` header to every tool-call request, although only the API-key provisioning endpoints read it. The tool client no longer accepts it; the provisioning calls keep it. A wire test asserts no public API request carries the header or the value. The credential should be rotated after this ships.

### Fixed

- **Client rate-limit handling follows RFC 9110 `Retry-After` (#199).** Only digit-only seconds and the three HTTP-date formats are honored; malformed values fall back to exponential backoff. A server wait that exceeds the cumulative retry budget (default 30000 ms, `retryBudgetMs`) fails with `rate_limit_deferred` and the seconds to wait, and the same `Idempotency-Key` is replayed on every retry.
- **Fiscal modelo summaries request the period the ERP actually reads and fail closed on a mismatch (#180).** 303/130 send `quarter` and 390/347 send `year`; summaries whose returned modelo or period does not match the request are withheld with `MODELO_MISMATCH` or `PERIOD_MISMATCH`. Seven tools whose backend routes do not exist (for example `get_modelo_180_summary`, `frihet_aiem_calculate`) return `NOT_DEPLOYED` without a network call.
- **Full-server invoice create/update preserves explicit fiscal classification (#192).** `operationType` and `fiscalTreatment` are forwarded unchanged, and `duplicate_invoice` preserves both; the ERP remains the fiscal authority. The reviewed 33-tool OpenAI profile keeps both fields omitted.
- **EU VAT rates and the Bulgarian currency in the config resources are current (#200).** Standard VAT is 25.5 for FI, 23 for SK, 24 for EE and 21 for RO; Bulgaria now uses EUR, and the BGN entry is kept only for formatting historical documents.
- **`frihet://overdue-invoices` declares its pagination (#198).** It returns the first page of up to 100 items with `{ data, total, limit, offset, hasMore, note }`.
- **Redirects are rejected safely in Cloudflare workerd (#195).** Network calls use manual redirect mode and a shared validator, so redirect responses are refused without forwarding credentials or exposing `Location` or the body.
- **List and get responses no longer carry fractional content priorities (#179).** Some MCP clients, including Codex CLI 0.153.4, reject them with `Unexpected response type`; audiences, tool annotations, and mutation/error responses are unchanged. This is a compatibility workaround, not a claim that the priorities violate MCP.
- **E-invoice export and submission now match the ERP contract (#163).** Supported export aliases map to exact ERP enum values and consume the inline XML response; unsupported Factur-X profiles fail instead of collapsing to EN 16931. FACe and TicketBAI submissions carry conservative capability metadata and local confirmation interlocks.
- **Nine non-OAuth, non-fiscal client contract drifts no longer cause silent 400 responses (#167).** Attendance mutations forward idempotency keys; GL rejection sends `note`; gestoria aging uses the canonical POST body; deposit application requires the ERP fields; bank-rule creation uses the current engine shape; anomaly and leave enums match the backend; and the late-fee description now states that the operation updates flags rather than creating a debit note.
- **The Worker resolves the production `nanoid` advisory without widening its dependency graph (#160).** `agents` remains at 0.7.5 and the single resolved `nanoid` copy is pinned to 5.1.16.

### Changed

- **The MCP SDK is pinned to 1.31.0 and two high advisories are patched (#189).** `fast-uri` is 3.1.8 and `js-yaml` is 4.3.2; no tool or application OAuth code changed.
- **The Cursor plugin manifest declares its `FRIHET_API_KEY` variable (#184).** No credential or default is stored.
- **The reference audit detects more stale tool-count claims (#181).** It accepts qualifiers other than `MCP`, matches non-ASCII tool nouns, adds the Danish and Norwegian nouns, and watches the ERP locale files.
- **README lists the live GitHub MCP Registry entry (#183).** Speculative Claude marketplace install commands were removed while availability is pending.
- **OpenAI and directory submission material is source-only preparation (#175, #177, #178, #186, #187, #188, #190, #191, #194, #196, #197).** It covers the exact-SHA reviewed-profile release workflow and its evidence uploads, client-neutral copy on the reviewed host, the exact `openid email frihet:workspace.manage` scope set with OIDC discovery and a verified `/userinfo`, and a portable plugin package named `frihet` for a new listing. The reviewed profile stays at 33 tool names; none of this is deployed or submitted by this release.
- **Cross-surface authority V2 is offline and fail-closed (#166).** `scripts/cross-surface-authority.mjs` checks the committed OpenAPI projection against the consumer-required operation, security, response, and schema fields. It does not claim to prove that the projection equals live ERP by itself; `gate:openapi-fresh` remains the separate canonical-source check.
- **The OAuth provisioning contract mirrors profile-scoped permissions (#164, #170).** The reviewed mirror records `read`/`write` for the OpenAI profile and adds `einvoice:*` only for the full profile. ERP remains the runtime authority that writes stored permissions; the MCP-side addition is a drift-detection contract, not a scope grant.
- **Release projections now agree on 2.0.0 and the generated runtime inventory.** The catalogue has 156 canonical operations (157 measured in 1.17.0, minus the two withdrawn tools, plus `global_search`; #124 withdrew the dead `onboarding_status` / `onboarding_persona_set` tools pending the backend shipping the `/v1/onboarding/*` family). `localFull` exposes 161 tool names, 11 resources, and 10 prompts; `remoteGrouped` exposes 164 tool names, 7 resources, and 10 prompts; `openaiFull` remains 33 tool names, 0 resources, and 0 prompts. The package, lockfile, MCP Registry server descriptor, README, Glama descriptor, Anthropic connector, skills, and default Worker release metadata carry the same current version/count truth. The separately reviewed OpenAI submission artifacts remain frozen and are not hand-edited by this release prep.

## [1.17.1] — 2026-08-30

### Fixed

- **npm provenance anchor restored and future ambiguous publishes blocked.** `1.17.0` was published from a Git worktree and npm 10 omitted the packument `gitHead`, leaving the fail-closed published-artifact drift gate unable to anchor the otherwise verified tarball to repository history. The publish-time guard now requires a clean full Git clone at the exact `origin/main` commit and rejects any pre-existing ignored `dist/` tree before the build, so npm records the release commit and cannot pack stale generated bytes; runtime behavior is unchanged apart from release metadata.

## [1.17.0] — 2026-08-30

### Added

- **Agent-native onboarding through the MCP protocol and a generated descriptor (#152).** `initialize.instructions` now gives an agent the authentication, capability-discovery, draft-first, human-authority, and failure-recovery contract without operator-specific setup or drift-prone surface counts. `docs/agent-onboarding.json` is generated through the real MCP SDK from the registered surface, included in the package allowlist, and byte-compared by `gate:agent-onboarding`; the documented Claude Code and Codex installation paths were also verified against their real configuration formats before being published in the repository.
- **Published-artifact drift detection and a clean-tree publish anchor (#154, #155).** `scripts/published-artifact-drift.mjs` compares repository, npm, and MCP Registry state using npm `gitHead`, classifies measurable divergence, and treats unavailable evidence as unverifiable rather than green. The scheduled detector deliberately remains outside pull-request blocking, while `scripts/assert-publish-anchor.mjs` runs first in `prepublishOnly` and refuses a dirty publish tree, including untracked files that npm would pack.
- **Official external MCP conformance baseline for the current v1 server (#1578 Phase 0).** The first time an external process has spoken the MCP wire protocol to this server and scored it against the spec — PR #148's canary links a client over `InMemoryTransport` in-process (`"harnessMode": "in-process-sdk-client"`, `"protocolVersion": null`) and never runs the Inspector it pins. `@modelcontextprotocol/conformance@0.1.16` speaks Streamable HTTP only, so `scripts/conformance/http-bridge.mjs` relays JSON-RPC verbatim to the stdio server; everything the relay implements itself is classified `bridge-under-test` and can never be scored as a server pass. `@modelcontextprotocol/inspector@2.3.0` runs separately over native stdio and covers what the conformance fixtures structurally cannot: real Frihet resource URIs, real prompts, and a real read-only tool call. Result: **5 of 32 official scenarios reach a verdict about this server**, 0 defects, 27 not applicable — and two scenarios the harness scored SUCCESS (`tools-call-simple-text`, `tools-call-error`) are recorded as NOT_APPLICABLE because the transcript shows it was calling `test_simple_text` / `test_error_handling`, tools this server has never exposed, and the not-found error satisfied the assertion. Baseline, evidence and the coverage the suite does *not* give us: `docs/conformance/PHASE0-BASELINE.md`. Evidence/test-only: no runtime code changed.
- **A generated, schema-validated submission contract for the official ChatGPT connector (#157).** The repository freezes an exact surface of 33 fully described business tools with no discovery tools, prompts, resources, or parallel REST/OpenAPI contract; five positive and three negative review cases, legal/support ownership, OAuth metadata, capability truth, and the marketplace submission are generated or structurally checked in CI. This is repository and release-candidate evidence only: it does not claim that the connector has been submitted, approved, or deployed.

### Fixed

- **OAuth state, token rotation, and replay cleanup now fail closed at the durable authority (#157).** Authorization state is single-use in a Durable Object, carries an exact ten-minute `expiresAtMs`, checks expiry inside the serialized consume operation, rejects the exact boundary, and remains correct when an alarm is delayed. Validated authorization-code and refresh-token families are serialized by user/grant identity; concurrent or spent-token reuse atomically writes a tombstone, cleanup intent, and retry alarm before an `invalid_grant` response can escape. Cleanup pre-arms its next attempt, persists partial acknowledgements across restarts, retries grant and bound backend-key revocation with bounded backoff without abandoning the outbox, and keeps the tombstone until family expiry. Every already-issued access token is rechecked against that durable family before it can reach an MCP session, so stale OAuth KV cannot reactivate a tombstoned grant.
- **The Phase 0 conformance gate compares results rather than a capture commit (#153).** `versions.serverSha` is the single frozen provenance-only field masked during comparison; SDK/protocol/harness versions, tarball hashes, package version, capabilities, inventories, and the complete 32-scenario matrix remain byte-compared. Mutation coverage proves real result drift still turns the gate red.
- **Reviewed webhook, CRM activity, and client-tax-ID contracts now match current ERP truth (#139).** Webhook reads use one unpaginated GET, expose the current name/status/metadata/hasSecret shape, normalize the raw Firestore delivery timestamp, and fail closed on stored-secret leakage while preserving the caller-supplied create secret only once. CRM activity logging no longer accepts the rejected `date` input and now declares server-stamped `timestamp`/`createdBy` output. The official ChatGPT resubmission now freezes a narrower surface of exactly 33 fully described business tools with no discovery meta-tools, removes `clientTaxId` from invoice/quote mutation inputs, and redacts both camel/snake variants; direct MCP keeps its existing input contract.
- **HR/payroll/period reads now match the live ERP DTOs (#138).** `overtime_report`, `payroll_export`, `payroll_checklist`, and `period_close_status` unwrap one standard `{ data, meta }` envelope and expose the exact current read shapes. Fabricated quarterly/cost/file/status fields and the unsupported payroll label were removed; the backwards-compatible `periodId` input is now restricted to a `YYYY` fiscal-year label. Real-client and real-SDK tests pin one GET, output validation, demo parity, and legacy-shape rejection without changing fiscal close/reopen behavior.
- **`get_invoice_pdf` / `get_invoice_einvoice` died on real document bodies (#1393).** The generic client JSON-parsed raw PDF/XML success bodies. Document reads now perform one fetch per successful attempt, keep timeout and cancellation active through a bounded stream, and preserve 429/error handling without an unbounded body read. Invoice PDFs return request identity plus base64 bytes; stored e-invoices dispatch honestly between strict UTF-8 XML (5 MiB cap) and Factur-X PDF (25 MiB cap), including `Content-Disposition` filenames. Unexpected MIME, malformed bytes, and empty artifacts fail closed. The generic JSON request path is unchanged. Schemas, interface signatures, descriptions, demo fixtures, and adversarial transport tests are aligned with the live ERP response contract.

### Changed

- **The full-host OpenAPI artifact is regenerated from the direct canonical API origin at 84 paths (#157).** The committed `workers/remote-mcp/public/openapi.json` matches the `publicApi` Cloud Function response rather than an edge cache or hand-maintained copy. The Worker release command is fail-closed and ordered as analytics audit → committed/canonical OpenAPI check → `wrangler deploy` → live readback. This release candidate does not assert that any Worker or public alias already serves those bytes; deployment and post-deploy readback remain separate authorized operations.
- **The analytics tripwire is parser-backed and freezes the executable egress surface (#157).** Source, built artifacts, package lifecycle/configuration, embedded resources, Worker entrypoints, and every approved network sink are inventoried with exact counts and hashes; disclosure prose remains legal, while new SDKs, emitter shapes, dynamic loaders, executable HTML, or unreviewed sinks fail CI and `prepublishOnly`.
- **`PUBLISHED_SURFACE` includes `docs/agent-onboarding.json`.** The generated descriptor is part of the package allowlist, so published-artifact drift must cover its bytes; the frozen surface widened by exactly that one path rather than treating all of `docs/` as runtime surface.

## [1.16.6] — 2026-08-06

### Fixed

- **Every MCP-originated request is now attributable.** The client sends two source markers (#115): `X-Frihet-Source: mcp` (explicit, survives direct Cloud Function access) and a `frihet-mcp/<version>` `User-Agent` (survives the `api.frihet.io` edge proxy, whose request-header allowlist forwards `user-agent` but strips `x-frihet-source`). The backend classifier (`detectApiInvoiceSource`) tags these creates as `source: 'mcp'` instead of `'api'`, making MCP adoption measurable in analytics. Pinned by `src/__tests__/source-header-contract.test.ts`.
- `package-lock.json` refreshed — it had drifted to 1.16.0 while `package.json` advanced to 1.16.5 (#116).

## [1.16.5] — 2026-07-29

### Fixed

- **`create_credit_note` failed 100% of the time.** The API client never sent an `Idempotency-Key` header — `grep -ri idempotency src/` returned 0 hits, and the same grep over the previously published tarball returned 0 too (positive control: `X-API-Key` → 1 hit). `POST /v1/invoices/:id/credit-note` requires the header, so every call from every agent (Claude · ChatGPT · Cursor · Cline · the `mcp.frihet.io` Worker, which bundles this same client) came back `400 · IDEMPOTENCY_KEY_REQUIRED` with 0 drafts created. Reproduced against `api.frihet.io`, not inferred: with the header the same request reaches the handler (`404 · INVOICE_NOT_FOUND` on a non-existent invoice).
- **The 429 retry re-POSTed the mutation with no key at all** — precisely the duplicate an idempotency key exists to prevent. Retries now replay the *same* key rather than minting a new one.
- Two docs promised the mechanism and no line implemented it (`AGENTS.md` "API client must respect `Idempotency-Key`", `CLAUDE.md` "every mutating tool MUST support `Idempotency-Key`. Test it."). Pinned by `src/__tests__/idempotency-key-contract.test.ts` — 5 of its 6 assertions fail if the header is removed.

### Changed

- Every mutating request (`POST`/`PUT`/`PATCH`/`DELETE`) now carries a freshly minted `Idempotency-Key`; reads never do. `create_credit_note` accepts an optional `idempotencyKey` input so a caller-driven retry replays the stored `201` instead of creating a second draft.
- **`create_credit_note` description corrected to the contract the server actually implements.** It said the tool "generates VeriFactu-compliant R1-R5 rectificativa"; it creates a **draft** — no fiscal number, no hash, not submitted to VeriFactu — always by differences (`TipoRectificativa = I`), with the R-type derived from `reason` (only R1 and R4 are reachable), for the full amount only, behind the `pro` plan. The `fullCredit` description was inverted: it claimed `true` = tipo S substitution / `false` = tipo I partial, when `false` is rejected with `400 PARTIAL_CREDIT_NOT_IMPLEMENTED` and the method is always I.
- Demo-mode fixture (`FRIHET_DEMO=1`) now mirrors the live 201 body (`status: "draft"`, `rectificationMethod: "I"`, `totalCredited`) and derives the R-type from `reason` instead of hardcoding `R4`.

## [1.16.4] — 2026-07-21

### Fixed

- **postinstall banner** printed a hardcoded stale version (`v1.5.2`) and a 404 docs link (`docs.frihet.io/mcp`) on every install — now reads the version from `package.json` at runtime (can't re-drift) and links the working `docs.frihet.io/desarrolladores/mcp-server`.
- **Worker `/health`** queried the legacy `us-central1` Cloud Functions region (which 404s) and reported the dependency as `ok` because the check accepted any status `< 500`. Now queries the canonical `europe-west1` region and only counts a 2xx as healthy.
- **Tool-count drift** in the Worker's JSON-LD / discovery payloads: two surfaces still advertised `94 MCP tools` and the JSON-LD `featureList` said `151` (real count is 157). Root-caused rather than patched — see below.

### Changed

- **Drift root-cause eliminated with SoT + gate**, not manual replacements: the `audit:mcp-refs` gate now (1) matches `N MCP tools` (the intervening word let `151/94 MCP tools` slip past the tighter `N tools` pattern), (2) scans `scripts/postinstall.js` and `workers/remote-mcp/src/server-meta.ts`, and (3) asserts the Worker's `FULL_TOOL_COUNT` constant equals the counted SoT. `--fix` auto-syncs `N MCP tools` occurrences.
- **New `gate:no-legacy-region`** (wired into `prepublishOnly`) fails the build if the legacy Cloud Functions host prefix reappears anywhere — the region confusion is recurring, so it's now blocked at the gate. CSP `connect-src` in the OpenAI profile moved to `europe-west1`.
- **Tarball slimmed**: `dist/__tests__` and sourcemaps excluded from the published package; only `scripts/postinstall.js` ships from `scripts/`.

### Fixed (assets)

- Demo GIF: re-framed the Dashboard scene so the pan stops above a buggy `Antigüedad de Cobros` widget that rendered `NaNd cobro medio` (an upstream ERP display defect). Asset-only, raw-served (shipped earlier as a hotfix).

## [1.16.3] — 2026-07-21

### Changed

- Reworked the README product demo into a 3-surface tour — Dashboard (natural-language "Pregúntale a Frihet" ask) → Facturas split view (line items, IGIC, Pagada) → Analytics chart — framed in a browser-chrome mockup with Ken-Burns motion and crossfades. Replaces the flatter two-surface v1. No tool changes; GIF served via raw-GitHub URL, excluded from the npm tarball.

## [1.16.2] — 2026-07-21

### Added

- Animated product demo in the README — Dashboard → Facturas tour (rounded window, no tool changes).

## [1.16.1] — 2026-07-21

### Fixed

- Worker zod-alias regression restoring `tools/list` param descriptions (#84).

### Docs

- Corrected banner tool count (35 → 157), documented Kitchen/Restaurant tools, labeled `ksef_submit` as a pending stub, shortened npm description, canonical Smithery/Glama/OpenAPI links.

## [1.16.0] — 2026-07-18

### Added

- outputSchema coverage 138 → 160/160.

### Changed

- Honest OAuth consent-scope disclosure (#82).

## [1.15.3] — 2026-07-18

### Added

- **`FRIHET_DEMO` mode** — fixture-backed demo, no API key required, nothing persisted. Set `FRIHET_DEMO=1` to serve realistic PII-safe example data (invoices with IVA/IGIC, expenses, clients, products, banking) with zero network calls; writes are simulated and fiscal/e-invoice/payroll actions return a labeled simulation, never a real submission. Lets an agent evaluate the full tool surface via `npx -y @frihet/mcp-server` without signup.

## [1.15.2] — 2026-07-18

### Fixed

- **List pagination no longer loops on page 1** (#71): the client sent the pagination token as `after`, but the API reads `req.query.cursor`. Every `list_*` tool now pages correctly with `cursor`; a regression test pins the parameter name (`pagination-cursor-param.test.ts`).

## [1.15.1] — 2026-07-12

### Changed

- Metadata-only release — no code changes vs 1.15.0. README/npm claims aligned with verified public facts (pricing tiers 9/29/Premium, 139 supported country tax profiles, honest data-residency wording); `server.json` synced (audit-server-version gate); README tool-count line refreshed (157 tools).

## [1.15.0] — 2026-07-11

### Fixed

- **Invoices (and every other resource) were inoperable through MCP mutations** (#64, #65): the Frihet API wraps responses in a `{data, meta}` envelope, but the client returned it raw. Single-object `get_*` reads (#64) and **all mutations** (#65) now unwrap the envelope, so `create_invoice`, `update_invoice`, `pay_invoice`, etc. return the actual resource instead of an envelope that broke downstream tool chains.
- **Over-strict output schemas relaxed** (#65): mutation `outputSchema`s rejected valid API responses, making agents treat successful calls as failures. Schemas are now permissive where the API is; an anti-envelope tripwire test guards the whole surface (`schema-envelope-guard.test.ts`).
- **`verifactu_status` returns honest 404 semantics** (#65): a missing VeriFactu record now reads as "not submitted" instead of a hard error.
- **OAuth key provisioning hits the CF origin, not `api.frihet.io`** (#56): fixes remote-MCP key exchange behind the same-zone Worker.

### Added

- **Cursor plugin marketplace manifest** (#54) and ChatGPT/marketplace submission kit refresh with UTM attribution + `llms-install.md` (#52).
- **Projectable field selection opt-in** on supported reads (#65).

### Security / Public surface

- ChatGPT (OpenAI) profile hardening: submission metadata (#57), resources hidden from the profile (#58), sensitive OpenAPI schema variants stripped (#59).
- Public MCP surface scrubbed of competitor comparison + business-secret material (#60); public tool list trimmed of roadmap/internal-leak signals (#53).

## [1.14.5] — 2026-06-23

### Added

- **`create_invoice` / `update_invoice` expose the full ES fiscal field set the API already accepts.** The schemas previously only allowed `clientName/items/issueDate/dueDate/status/notes/taxRate`, so agents could not set `irpfRate` (retención IRPF — critical for Spanish autónomos), `equivalenceSurchargeRate`, `clientId`, `clientTaxId`, `clientAddress`, `clientLocation`, `prepayment`, `discountRate`, `seriesId`, `documentNumber`, `poNumber`, or `operationType`. The backend accepted all of these — the MCP Zod was just too narrow. No client/transport change (the HTTP client already passes fields through).
- **`create_quote` / `update_quote` gain `clientId`, `clientTaxId`, `clientAddress`, `issueDate`, `dueDate`, `taxRate`, `irpfRate`, `equivalenceSurchargeRate`, `clientLocation`** for parity with the invoice subset the API supports on quotes.

## [1.14.4] — 2026-06-22

### Fixed

- **`duplicate_invoice` no longer 400s on paid/sent invoices** (#47): it fetched the full raw stored invoice and spread it into the strict create schema, which rejects unknown keys (`payments`, `verifactu`, `operationType`, `poNumber`, …). Now it allowlist-picks only writable fields. Every paid/sent/cancelled/e-invoiced invoice was affected; a fresh draft duplicated fine.

### Security (Trust)

- **Langfuse traces no longer leak PII/credentials** (#46): the tracer captured raw tool output before the OpenAI redaction wrapper ran, so `taxId`/NIF/CIF, IBAN, webhook secrets, and auth tokens reached the external Langfuse service in every profile mode. Redaction now happens inside observability (shared `src/redaction.ts`) before the trace is built.
- **OpenAI `outputSchema` no longer declares `taxId`/`secret`** (#46): the descriptor advertised government IDs/credentials even though runtime redacted the values; now stripped at every depth.
- **OAuth callback fingerprints uid/email in logs** (#46), honoring "No PII logged".
- **Worker version + tool count single-sourced** from `package.json` (#46) so root/health/metadata surfaces can no longer drift apart; `audit:mcp-refs` now scans `auth-handler.ts`.

## [1.14.3] — 2026-06-21

### Fixed

- **Killed 5 fabricated-compliance-identifier stubs** (#45, compliance/Trust Area): the einvoice tools no longer mint fake registration identifiers (`RCF_stub*`, `TBAI-stub*`, fabricated `qrUrl`, fake `"accepted"`/`"submitted"` status) when the backend transport is unavailable. They now return an honest `unavailable` result so an agent never reports a phantom AEAT/TicketBAI confirmation it can act on. 4 tool descriptions corrected to stop advertising stub behaviour as live.
- **Version drift killed structurally**: the server version now reads from `package.json` at runtime (`PKG_VERSION` in `src/index.ts`) instead of three hardcoded literals that repeatedly desynced (`server.json` / `index.ts` / startup console). `npm version` is now the single place the version lives. `audit:mcp-refs` (run in `prepublishOnly`) stays as the cross-repo backstop.

## [1.14.2] — 2026-06-20

### Fixed

- **MCP↔CF contract integrity** (#42): `modeloCode` alignment, Firestore `Timestamp` serialize seam, pagination `offset`, and `/quarterly-draft` fix so MCP tool output matches what the Cloud Function actually returns.
- **Honest stub accounting** (#43, compliance): tools no longer fabricate success when the backend returns 404. A missing/unwired endpoint now surfaces an explicit error instead of a fake-OK — critical for Trust Area (agents must not act on phantom confirmations).

## [1.14.1] — 2026-06-15

### Changed

- **Banking tools un-staled** (#40, #41): banking surface wired to the live Cloud Function (#848) + E2E smoke. einvoice tools wired al CF vivo.

## [1.14.0] — 2026-06-16

### Added

- **6 Kitchen KDS tools** (Wave 6, #36): `list_kitchen_tickets`, `get_kitchen_ticket`, `update_kitchen_ticket`, `list_kitchen_stations`, `kitchen_flow_summary` + station/menu-item surface over `/v1/kitchen/*`. Brings the catalog to **157 tools**.

### Changed

- **`update_kitchen_ticket` status is now a strict enum** (#37): `on_hold | queued | preparing | ready | served | voided` instead of `z.string()`. Rejects ambiguous status input at the schema boundary rather than forwarding a typo to the KDS backend.

## [1.13.1] — 2026-06-15

### Changed

- **Grouped tool-exposure now LIVE on the remote agent endpoint** (`mcp.frihet.io`). The Cloudflare Worker is deployed with `FRIHET_TOOL_MODE=grouped`, so agents connecting to the remote endpoint get progressive disclosure (terse summaries + 3 discovery meta-tools) instead of a flat 151-tool wall. The npm package stays `full` by default — local clients (Claude Code, Cursor) manage their own context. All tool names, schemas and handlers unchanged; every tool stays invocable by name.
- **Typed `inputSchema` on the discovery meta-tools.** `search_tools` now advertises `{ query, group, limit }` and `describe_tool` advertises `{ name }` as real Zod schemas, so MCP clients receive typed argument hints in `tools/list` instead of an empty schema. `list_tool_groups` stays argument-free. No handler behaviour change (handlers already read args defensively).

## [1.13.0] — 2026-06-15

### Added

- **Opt-in grouped tool-exposure mode** (`FRIHET_TOOL_MODE=grouped`) — progressive disclosure for agents. Three meta-tools (`list_tool_groups`, `search_tools`, `describe_tool`) surface the 151-tool catalogue on demand by domain (invoicing, fiscal/compliance, banking, CRM, HR/payroll, stay, POS, intelligence…) instead of a flat wall of descriptions, taming context-rot while keeping full fiscal depth available. Default (`full`/unset) is **byte-identical** — existing clients unaffected; all tool names, schemas, annotations and handlers unchanged, every tool stays invocable. Wired into both stdio and the remote Cloudflare Worker. See `docs/tool-exposure-modes.md`.

### Changed

- README resources corrected from 8 to 11 (added Currencies, Countries, Plan Limits resources) and prompts corrected from 7 to 10 (added year-end-close, cash-flow-forecast, invoice-aging-review).
- `glama.json` description corrected from 152 to 151 tools.
- `skill/SKILL.md` metadata version corrected from 1.9.0-beta.1 to 1.13.0.
- Worker `schema.org` metadata: `softwareVersion` corrected from 1.9.0-beta.1 to 1.13.0; feature list updated to reflect 151 tools + full compliance surface.
- `workers/remote-mcp/public/releases.json`: added 1.13.0 entry; `mcp_server.version` corrected to 1.13.0.
- `server.json` description updated to lead with fiscal compliance depth (VeriFactu/TicketBAI/Facturae) rather than brittle tool count.
- Marketplace submissions (`cursor/SUBMISSION.md`, `anthropic/SUBMISSION.md`, `marketplace/README.md`) updated to 1.13.0 with correct tool/resource/prompt counts.

### Distribution

- Added `marketplace/anthropic/connector/` — DXT/MCPB manifest bundle scaffold for the Anthropic Claude Connectors Directory.

## [1.12.0] — 2026-06-10

### Changed

- Stable release — promotes the beta build below to npm `latest`, shipping all 151 tools and matching the remote endpoint (`mcp.frihet.io`).
- README distribution footnote updated (beta note removed); startup banner and server metadata report `1.12.0`.

## [1.12.0-beta.1] — 2026-05-16

### Added

- **D4-B — HR / Payroll / Onboarding / Permissions / Period close (19 new tools across 5 new files + 1 webhook test)**: wraps D1+D2 backend features previously absent from MCP surface (D3-T6 audit finding).
  - **HR (9 tools, `src/tools/hr.ts`)**: `leave_request_create`, `leave_approve`, `leave_reject`, `leave_cancel`, `leave_list`, `attendance_clock_in`, `attendance_clock_out`, `overtime_report`, `anomaly_list`. Wraps REST `/v1/leaves`, `/v1/time-entries`, `/v1/anomalies`.
  - **Webhook trust (1 tool, extended `src/tools/webhooks.ts`)**: `test_webhook` — fire synthetic event to verify endpoint reachability + signature validation. REST `POST /v1/webhooks/:id/test`.
  - **Payroll (2 tools, `src/tools/payroll.ts`)**: `payroll_export` (normalized employee data with an echoed A3/Contasol/Sage/SILTRA destination label, not a generated provider file), `payroll_checklist` (employee readiness per payroll month). REST `/v1/payroll/prep/export`, `/v1/payroll/prep/employees`. Frihet stages data → gestoria processes payroll.
  - **Onboarding (2 tools, `src/tools/onboarding.ts`)**: `onboarding_status`, `onboarding_persona_set` (autonomo/empresa/agencia/gestoria). REST `/v1/onboarding/status`, `/v1/onboarding/persona`.
  - **Permissions (2 tools, `src/tools/permissions.ts`)**: `permissions_matrix`, `permissions_me`. REST `/v1/permissions/matrix`, `/v1/permissions/me`.
  - **Period close (3 tools, `src/tools/accountingClose.ts`)**: `period_close_status`, `period_close` (TRUST AREA: `confirm=true` gate), `period_reopen` (TRUST AREA: `confirm=true` + reason required). REST `/v1/periods/current`, `/v1/periods/close`, `/v1/periods/:id/reopen`.
- 12 new output schemas in `shared.ts`: `leaveRequestItemOutput`, `attendanceEntryItemOutput`, `overtimeReportOutput`, `anomalyItemOutput`, `webhookTestResultOutput`, `payrollExportOutput`, `payrollChecklistOutput`, `onboardingStatusOutput`, `onboardingPersonaResultOutput`, `permissionsMatrixOutput`, `permissionsMeOutput`, `periodStatusOutput`.
- 19 new `IFrihetClient` methods + HTTP implementations in `FrihetClient`.
- `d4b-hr-payroll-onboarding-tools.test.ts` — 41 new tests covering registration counts, happy paths, trust-area `confirm=false` gates, and 404 error propagation.

### Changed

- Total tool count: **133 → 152 tools**.
- Bumped `package.json` version to `1.12.0-beta.1`.
- `register-all.ts` updated to register 5 new tool modules; comment reflects 152 tools.
- Test script includes new `d4b-hr-payroll-onboarding-tools.test.js`.

### Notes

- At this beta's release, the ERP endpoints were still planned for a parallel D4-A wave and surfaced 404 as `isError=true`. The payroll routes now return normalized JSON with an echoed destination label; the former provider-file/extension TODOs did not become shipped capabilities.
- `period_close` and `period_reopen` follow the Trust Area `confirm=true` gate pattern (same as `match_transaction_to_invoice`).
- Npm publish deferred to D15 batch.

## [1.11.0-beta.1] — 2026-05-13

### Added

- **Day 4 Wave — E-Invoicing REST tools (6 tools)**: per-invoice endpoints wrapping the backend's e-invoicing, FACe and TicketBAI routes.
  - `einvoice_export` — export an invoice as XML in a specific format (Facturae/XRechnung-CII/XRechnung-UBL/Factur-X/FatturaPA/PEPPOL-BIS-3/UBL/CII). `signed=true` returns XAdES-enveloped Facturae for FACe/AEAT. REST: `POST /v1/invoices/:id/einvoice/export`.
  - `face_submit` — submit a Facturae invoice to the Spanish FACe B2G portal (mock/sandbox/production modes, requires DIR3 codes on recipient). REST: `POST /v1/invoices/:id/face/submit`.
  - `face_status` — poll the FACe submission status by invoice ID (status codes: 1200=Registrada, 1300=Contabilizándose, 1400=Contabilizada, 2400=Anulada, 3100=Rechazada). REST: `GET /v1/invoices/:id/face/status`.
  - `ticketbai_submit` — submit to the Basque Country TicketBAI system (territory auto-routed: Bizkaia→BATUZ/LROE, Gipuzkoa, Álava; sandbox flag; returns TBAI identifier + QR URL). REST: `POST /v1/invoices/:id/ticketbai/submit`.
  - `ticketbai_status` — poll hacienda foral acknowledgement status for a TicketBAI submission. REST: `GET /v1/invoices/:id/ticketbai/status`.
  - `ksef_submit` — **stub only** — forward-compatible stub for Poland KSeF national e-invoicing. Returns `_notImplemented=true` with activation guidance until the backend route ships. REST planned: `POST /v1/invoices/:id/ksef/submit`.
- 6 new output schemas in `einvoice.ts`: `einvoiceExportOutput`, `faceSubmitOutput`, `faceStatusOutput`, `ticketbaiSubmitOutput`, `ticketbaiStatusOutput`, `kSeFSubmitOutput`.
- 5 new Day 4 interface methods in `IFrihetClient` + HTTP implementations in `FrihetClient` (`exportEInvoice`, `faceSubmit`, `faceStatus`, `ticketbaiSubmit`, `ticketbaiStatus`).
- `einvoice-day4-tools.test.ts` — 35 new tests covering registration, 404-fallback stubs, live client success paths, 403 error handling, and KSeF always-stub behavior.

### Changed

- Total tool count: **127 → 133 tools**.
- Bumped `package.json` version to `1.11.0-beta.1`.
- Updated `package.json` description to include FACe, TicketBAI, and KSeF coverage.
- `register-all.ts` comment updated to reflect 133 tools.
- `einvoice-tools.test.ts` updated to expect 10 einvoice tools (4 original + 6 Day 4).
- Test script includes new `einvoice-day4-tools.test.js`.

### Notes

- All 5 live tools (`einvoice_export`, `face_{submit,status}`, `ticketbai_{submit,status}`) include 404-fallback stubs so the server remains usable while CF endpoints are deploying.
- `ksef_submit` is intentionally always-stub to future-proof the API surface — activation requires only removing the stub block when PR #417 merges.
- 404-fallback pattern mirrors existing Day 3 einvoice tools for consistency.

---

## [1.10.0-beta.3] — 2026-05-11

### Added

- **Wave Fase 1 — Gestoria (5 tools)**: surface accountant workflows to AI assistants.
  - `gestoria_message_send` — send a message in a contextual thread between gestor and client (parent: documentRequest, filingItem, or obligation).
  - `gestoria_messages_list` — paginate a thread newest-first using `before` cursor; returns `hasMore` flag.
  - `gestoria_template_create` — create a reusable document request template (title, description, due-date offset, attachment requirement, variables).
  - `gestoria_template_bulk_send` — bulk send a template to up to 500 client workspaces; honours `allowGestoriaCommunications=false` opt-out (RGPD). Maps to the backend callable `gestoriaBulkSendRequests`.
  - `gestoria_aging_consolidated` — cross-client AR aging report with totals by bucket (current / 30-60 / 60-90 / 90+), per-workspace breakdown, and top overdue invoices. Defaults to authenticated gestor.
- 6 new output schemas in `shared.ts`: `gestoriaMessageItemOutput`, `gestoriaMessageSendResultOutput`, `gestoriaTemplateItemOutput`, `gestoriaTemplateCreateResultOutput`, `gestoriaBulkSendResultOutput`, `gestoriaAgingConsolidatedOutput`.
- 5 new interface methods in `IFrihetClient` + HTTP implementations in `FrihetClient`.

### Changed

- Total tool count: 106 → **111 tools**.
- Bumped `package.json` version to `1.10.0-beta.3`; aligned `server.json` description and version.
- Updated README badge, hero copy, and tools section with new Gestoria family.

### Notes

- ERP backend REST routes `/v1/gestoria/*` are planned and will proxy the corresponding Firebase callables (eu-west1) + Firestore reads. Tools are wired now and will surface 404 errors until the REST shell ships in the backend.
- App Check is required (mcp.frihet.io worker is App Check enforced).
- No new tests in this beta — REST surface arrives with Wave Fase 1; unit-level coverage will land alongside the test suite that mocks the new endpoints (parity with team / recurring families).

---

## [1.9.0-beta.1] — 2026-05-10

### Added

- **Wave 6 — Banking (5 tools)**: `list_bank_accounts`, `get_bank_account`, `list_transactions`, `categorize_transaction`, `match_transaction_to_invoice` (Trust Area: requires `confirm=true`). REST surface: `/v1/banking/*`.
- **Wave 6 — Fiscal (8 tools)**: `get_modelo_303_summary` (IVA quarterly), `get_modelo_130_summary` (IRPF estimated), `get_modelo_390_summary` (IVA annual), `get_modelo_180_summary` (IRPF rentals annual), `get_modelo_347_summary` (operations >€3,005 recap), `verifactu_status`, `verifactu_resubmit` (Trust Area + audit trail: requires `confirm=true`), `ticketbai_status` (Basque Country, province field). REST surface: `/v1/fiscal/*`.
- **Wave 6 — Time Tracking (4 tools)**: `list_time_entries`, `create_time_entry`, `update_time_entry`, `delete_time_entry` (soft-delete, Trust Area: requires `confirm=true`). REST surface: `/v1/time/entries`.
- **Wave 6 — Recurring Invoices (2 tools)**: `list_recurring_invoices`, `run_recurring_now` (manual trigger, `draftOnly` flag). REST surface: `/v1/recurring/invoices`.
- 7 new output schemas added to `shared.ts`: `BankAccount`, `BankTransaction`, `FiscalModeloSummary`, `VeriFactuStatus`, `TicketBaiStatus`, `TimeEntry`, `RecurringInvoice`.
- 19 new interface methods in `IFrihetClient` and HTTP implementations in `FrihetClient`.
- 4 new test files: `banking-tools.test.ts`, `fiscal-tools.test.ts`, `time-tools.test.ts`, `recurring-tools.test.ts` (~35 new tests).

### Changed

- Total tool count: 75 → **94 tools**.
- Updated package description, README badge, and `register-all.ts` to wire all 4 new families.

### Notes

- ERP backend endpoints `/v1/banking/*`, `/v1/fiscal/*`, `/v1/time/*`, `/v1/recurring/*` are planned. Tools are wired now and will surface 404 errors until the backend ships.
- Trust Area tools (`match_transaction_to_invoice`, `verifactu_resubmit`, `delete_time_entry`) require explicit `confirm=true` and fail-open with clear error messages.

---

## [1.8.0-beta.1] — 2026-05-10

### Added
- **Wave 4 — Stay v1 (5 tools)**: `list_reservations`, `get_reservation`, `create_reservation`, `list_properties`, `sync_channel`. Full vacation rental management surface exposed to AI assistants.
- **Wave 5 — POS v1 (4 tools)**: `list_terminals`, `get_sale`, `list_sales`, `refund_sale`. Point-of-sale tools with Trust Area confirmation gate on `refund_sale` (requires `confirm=true`).
- Output schemas for Stay and POS added to `shared.ts`: `reservationItemOutput`, `propertyItemOutput`, `posTerminalItemOutput`, `posSaleItemOutput`.
- New client interface methods and HTTP client implementations for `/v1/stay/*` and `/v1/pos/*` endpoints.

### Changed
- Total tool count: 66 → **75 tools**.
- Updated package description and README badge to reflect 75-tool count.
- `register-all.ts` updated to wire Stay + POS tool families.

### Notes
- ERP backend endpoints `/v1/stay/*` and `/v1/pos/*` are planned in the backend. Tools are wired and will surface 404 errors until the backend ships.

---

## [1.5.3] — 2026-03-28

### Added
- **Tool #53 — `create_credit_note`**: Create credit notes linked to existing invoices with full line-item control. _(Correction, 1.16.5: "full line-item control" was never true. The endpoint has no line-level or partial credit — `fullCredit: false` returns `400 PARTIAL_CREDIT_NOT_IMPLEMENTED`. Left in place rather than rewritten, since this entry is a released record.)_
- **Tool #54 — `get_invoice_einvoice`**: Retrieve the EN16931-compliant e-invoice (XML/UBL) for any issued invoice.
- **Tool #55 — `apply_late_fee`**: Apply a late payment fee to an overdue invoice, with configurable rate and description.

### Changed
- Total tool count: 52 → **55 tools**.
- Updated package description to reflect 55-tool count.

---

## [1.5.2] — 2026-03-24

### Added
- 52 tools covering invoicing, expenses, clients, products, quotes, CRM, webhooks, VeriFactu, accounting, and AI-powered reports.
- Smart alerts, purchase orders, and AI cash-flow forecast tools.

---

## [1.5.0] — 2026-03-21

### Added
- Initial public release with 52 tools.
- Full MCP protocol compliance.
- Works with Claude Desktop, Cursor, Windsurf, Cline, and any MCP-compatible client.
