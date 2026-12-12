# Changelog

All notable changes to `@frihet/mcp-server` are documented here.

## [Unreleased]

### Added

- Human confirmation via MCP elicitation (pilot, general compositions only; non-breaking). A conditional tool call (`create_invoice`, `update_invoice`, `create_quote`, `update_quote`) whose trigger fires with `confirm` absent now asks the person through the client when the client declared the `elicitation` capability: accept with `confirm: true` proceeds once; decline, cancel, error or timeout refuse with zero API calls. An explicit `confirm: false` is still a refusal and asks nothing. Clients without the capability and `confirm: true` from the agent behave exactly as before; tools with their own `confirm` are not elicited in default mode. New opt-in stronger mode `FRIHET_REQUIRE_HUMAN_CONFIRM=true` (or `1`; default off, any other value logs one warning on the first server composition and stays off) requires the person's answer even with `confirm: true` and refuses clients that cannot elicit; under `nodejs_compat` the remote Worker may read it as a var (not verified on workerd; it fails closed if set). The elicitation text lists the fired trigger(s) first, then declared argument names (plus an enum `status`), never other values. See `docs/effect-policy.md` "Human confirmation via elicitation".

### Changed

- **BREAKING for clients of the general composition (npm/stdio and the remote full host).** Added an invocation-time effect policy (`src/effect-policy.ts`). 21 more tools now refuse a call without `confirm: true`, before the API client runs, joining the 17 that already did: permanent deletes such as `delete_client` and `delete_expense`, `send_einvoice`, `ksef_submit`, `gestoria_message_send`, `gestoria_template_bulk_send`, `invite_team_member`, `update_team_member_role`, `create_webhook`, `update_webhook`, and the leave and GL approvals. Callers that invoked these without `confirm` must now pass `confirm: true`. `create_invoice` and `update_invoice` take an optional `confirm`, required when `status` is present and not `draft` or when `documentNumber` is supplied; `create_quote` and `update_quote` when `status` is present and not `draft`. Calls with no status or a draft status are unchanged. `confirm: true` is an interlock, not proof of human approval.
- Calibrated the invoice interlock with backend evidence (API owner, 12 Dec 2026, see #330). `create_invoice` and `update_invoice` now require `confirm: true` only when `status` is `sent` or `cancelled`, or when `documentNumber` is supplied. `paid`, `overdue` (and `partial`) are refused by the backend with a 409 and no write, so they no longer ask for `confirm` first. Quote interlocks are unchanged (whether quote status `sent` emails the client is unknown, so it stays fail-closed). `docs/agent-onboarding.json` triggers use the new `in` rule.
- The new interlocks apply to the general compositions only. The hosted Claude and OpenAI profiles keep their frozen reviewed descriptors and gain none: OpenAI already requires `confirm` on every write, while the Claude profile has no MCP-side interlock for 15 tools and for the non-draft status and `documentNumber` paths until the contract decision in issue #214. `docs/agent-onboarding.json` now lists `confirm` inputs per profile (`confirmByProfile`, replacing the single `confirmRequired` list). See `docs/effect-policy.md`.
- `create_invoice` (all profiles except the reviewed OpenAI profile, which is unchanged) accepts an existing client by `clientId`, with `clientName` optional when `clientId` is sent; adds `createClientIfMissing` and a retry `idempotencyKey` (sent as the `Idempotency-Key` header, never in the body); and returns bounded guidance for `CLIENT_NOT_FOUND` (404), `CLIENT_NAME_AMBIGUOUS` (409) and `CLIENT_NOT_FOUND_BY_NAME` (422) without echoing backend ids, names or messages. API errors are keyed on the machine `code` when `error` carries prose. Client resolution by name lives in the Frihet API. Refs Frihet-ERP #4299. A draft created with status absent or `draft` and no `documentNumber` is sent with `provisionalDraft: true`: it has no invoice number (nothing consumed, fully deletable) and gets its number when issued; the tool output refers to it by id. A supplied `documentNumber` or any other status never sends the flag, a blank `documentNumber` is refused locally, and `update_invoice` never sends it. `duplicate_invoice` creates the same unnumbered provisional draft. The reviewed OpenAI profile keeps numbered drafts, as its contract discloses. The Claude candidate descriptor for `create_invoice` changes for the NEXT candidate (fixture and its pinned SHA regenerated in this change); the candidate already submitted to the directory is unchanged, it lives on a separate ref and this change does not touch it.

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
- **Dedicated invoice portal payment link MCP contract (`get_invoice_payment_link`, #281 / Frihet-ERP #3161).** Adds an opt-in candidate contract (`src/invoice-payment-link.ts`) for retrieving a hosted customer payment link for an issued/sent/overdue invoice (bringing total shipped tool contracts across default and opt-in modules to 159).
- **ChatGPT 1.0.3 candidate package (#259) and MPP M0–M4 sell-side sandbox eligibility (#271).** Adds the 37-tool / 4-skill OpenAI 1.0.3 candidate bundle and HTTP 402 / MCP Payment Protocol sell-side sandbox verification (`src/mpp-sandbox.ts`).

### Changed

- **Release projections now agree on 2.0.2 and the generated runtime inventory.** The catalogue has 163 canonical operations (including the source additions under Unreleased). `localFull` exposes 168 tool names, 11 resources, and 10 prompts; `remoteGrouped` exposes 171 tool names, 7 resources, and 10 prompts; `openaiFull` remains 33 tool names, 0 resources, and 0 prompts. The package, lockfile, MCP Registry server descriptor, README, Glama descriptor, Anthropic connector, skills, and default Worker release metadata carry the same current version/count truth.

## [2.0.1] — 2026-11-08

### Changed

- **Public README front page rewritten for distribution and quick start (#277).** Leads with distribution surfaces, quick start, and grouped vs. local capability truth; collapses the full operation reference table so npm and GitHub readers reach installation and authentication first without changing any shipped tool, resource, or prompt.
- **MCP Registry listing metadata and published-drift issue reporting (#274).** Adds `websiteUrl` and light/dark icons to `server.json`, compares `https://mcp.frihet.io/health` version against npm `latest` in `scripts/published-artifact-drift.mjs`, and opens/refreshes/closes a tracking issue from `.github/workflows/published-drift.yml`.
- **Release projections now agree on 2.0.1 and the generated runtime inventory.** The catalogue has 156 canonical operations (157 measured in 1.17.0, minus the two withdrawn tools, plus `global_search`; #124 withdrew the dead `onboarding_status` / `onboarding_persona_set` tools pending Frihet-ERP shipping the `/v1/onboarding/*` family). `localFull` exposes 161 tool names, 11 resources, and 10 prompts; `remoteGrouped` exposes 164 tool names, 7 resources, and 10 prompts; `openaiFull` remains 33 tool names, 0 resources, and 0 prompts. The package, lockfile, MCP Registry server descriptor, README, Glama descriptor, Anthropic connector, skills, and default Worker release metadata carry the same current version/count truth.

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
- **Meta Muse Official Connector Package.** Added official integration package and manifest in `marketplace/muse/` declaring the 18-tool small-business profile, OAuth/API-key gateway bindings, and draft-only financial invariants (resolving [berthelius/Frihet-ERP#2291](https://github.com/berthelius/Frihet-ERP/issues/2291)).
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
- **Release projections now agree on 2.0.0 and the generated runtime inventory.** The catalogue has 156 canonical operations (157 measured in 1.17.0, minus the two withdrawn tools, plus `global_search`; #124 withdrew the dead `onboarding_status` / `onboarding_persona_set` tools pending Frihet-ERP shipping the `/v1/onboarding/*` family). `localFull` exposes 161 tool names, 11 resources, and 10 prompts; `remoteGrouped` exposes 164 tool names, 7 resources, and 10 prompts; `openaiFull` remains 33 tool names, 0 resources, and 0 prompts. The package, lockfile, MCP Registry server descriptor, README, Glama descriptor, Anthropic connector, skills, and default Worker release metadata carry the same current version/count truth. The separately reviewed OpenAI submission artifacts remain frozen and are not hand-edited by this release prep.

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

- **D4-B megasprint — HR / Payroll / Onboarding / Permissions / Period close (19 new tools across 5 new files + 1 webhook test)**: wraps D1+D2 Frihet-ERP features previously absent from MCP surface (D3-T6 audit finding).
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

- **Day 4 Wave — E-Invoicing REST tools (6 tools)**: per-invoice endpoints wrapping Frihet-ERP PR #414, FACe PR #411, and TicketBAI PR #356.
  - `einvoice_export` — export an invoice as XML in a specific format (Facturae/XRechnung-CII/XRechnung-UBL/Factur-X/FatturaPA/PEPPOL-BIS-3/UBL/CII). `signed=true` returns XAdES-enveloped Facturae for FACe/AEAT. REST: `POST /v1/invoices/:id/einvoice/export`.
  - `face_submit` — submit a Facturae invoice to the Spanish FACe B2G portal (mock/sandbox/production modes, requires DIR3 codes on recipient). REST: `POST /v1/invoices/:id/face/submit`.
  - `face_status` — poll the FACe submission status by invoice ID (status codes: 1200=Registrada, 1300=Contabilizándose, 1400=Contabilizada, 2400=Anulada, 3100=Rechazada). REST: `GET /v1/invoices/:id/face/status`.
  - `ticketbai_submit` — submit to the Basque Country TicketBAI system (territory auto-routed: Bizkaia→BATUZ/LROE, Gipuzkoa, Álava; sandbox flag; returns TBAI identifier + QR URL). REST: `POST /v1/invoices/:id/ticketbai/submit`.
  - `ticketbai_status` — poll hacienda foral acknowledgement status for a TicketBAI submission. REST: `GET /v1/invoices/:id/ticketbai/status`.
  - `ksef_submit` — **stub only** — forward-compatible stub for Poland KSeF national e-invoicing. Returns `_notImplemented=true` with activation guidance until Frihet-ERP PR #417 merges to main. REST planned: `POST /v1/invoices/:id/ksef/submit`.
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
  - `gestoria_template_bulk_send` — bulk send a template to up to 500 client workspaces; honours `allowGestoriaCommunications=false` opt-out (RGPD). Maps to Frihet-ERP callable `gestoriaBulkSendRequests` (PR #383).
  - `gestoria_aging_consolidated` — cross-client AR aging report with totals by bucket (current / 30-60 / 60-90 / 90+), per-workspace breakdown, and top overdue invoices. Defaults to authenticated gestor.
- 6 new output schemas in `shared.ts`: `gestoriaMessageItemOutput`, `gestoriaMessageSendResultOutput`, `gestoriaTemplateItemOutput`, `gestoriaTemplateCreateResultOutput`, `gestoriaBulkSendResultOutput`, `gestoriaAgingConsolidatedOutput`.
- 5 new interface methods in `IFrihetClient` + HTTP implementations in `FrihetClient`.

### Changed

- Total tool count: 106 → **111 tools**.
- Bumped `package.json` version to `1.10.0-beta.3`; aligned `server.json` description and version.
- Updated README badge, hero copy, and tools section with new Gestoria family.

### Notes

- ERP backend REST routes `/v1/gestoria/*` are planned and will proxy the corresponding Firebase callables (eu-west1) + Firestore reads. Tools are wired now and will surface 404 errors until the REST shell ships in Frihet-ERP Wave Fase 1 closure (PRs #383 merged, #384 + #385 pending).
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
- ERP backend endpoints `/v1/stay/*` and `/v1/pos/*` land in Frihet-ERP S2 sprint. Tools are wired and will surface 404 errors until the backend ships.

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
