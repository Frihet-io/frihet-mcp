# Frihet Ecosystem Architecture & Operational Handoff (2027 Baseline)

> Canonical synthesis of the eight architectural capabilities, five flagship end-to-end journeys, ecosystem integration boundaries, **MAIN vs LIVE vs CANDIDATE** release state, and owner release/rollback gates for `@frihet/mcp-server` (`3.1.2`).

---

## 1. System Overview & Authority Topology

Frihet separates **surface transport & presentation** (`frihet-mcp`, Workers, SDK/CLI, MCP Apps) from **authoritative fiscal and workspace state** (the backend repository). Calculations, numbering counters, VeriFactu hash chains, tenant isolation, and final authorization always execute server-side in the backend repository.

```mermaid
flowchart LR
  subgraph Human["1. Human Surfaces"]
    Web["Frihet Web & Mobile"]
    PulseUI["Watch / Desktop Now & Pulse"]
  end

  subgraph Agent["2. Agent Surfaces"]
    MCP["MCP (stdio & Streamable HTTP)"]
    A2A["Dormant A2A 1.0 Bridge (#4555)"]
    SDK["frihet-sdk / CLI & OpenAPI REST"]
  end

  subgraph Control["3-6. Runtime Contracts & Containment"]
    Work["Agent Work (agentWorkObjectiveId, Step-Up, Confirm)"]
    Apps["MCP Apps SEP-1865 (Visual + Text Fallback)"]
    Events["MCP Events #4574 (2026-07-28 Opt-In, Tiempo libre)"]
    MPP["MPP #271 / ADR 0024 (shadow_only, Receipt != factura)"]
  end

  subgraph Core["7. ERP Authority (backend repository)"]
    Calc["Authoritative Tax, Numbering & VeriFactu"]
    Auth["Firestore Tenancy, OAuth Scopes & CAS Gates"]
  end

  subgraph Gates["8. Evaluation & Release Ratchets"]
    Eval["5-Axis cold-agent benchmark + External stdio"]
    Matrix["release-train-105-106-matrix & published-drift"]
  end

  Human --> Core
  Agent --> Control --> Core
  Gates -.-> Agent
  Gates -.-> Control
```

---

## 2. The 8 Architectural Capabilities

| # | Capability | Core Contract & Anchors | Containment & Non-Negotiable Invariants |
|---|---|---|---|
| **1** | **Human Surfaces** | `app.frihet.io` Web, Mobile, and Watch/Desktop **Now & Pulse** surfaces (`src/mcp-apps/today-summary.ts`) | Separates drafts vs issued documents; declares known unknowns (`unpaidBalanceDeterminable: false`); human-confirmed writes only. |
| **2** | **Agent Surfaces** | `@frihet/mcp-server` (`163` canonical ops on `stdio` / HTTP), dormant `A2A 1.0` (`src/a2a/a2a-mcp-bridge.ts`), `@frihet/sdk` & `frihet` CLI, OpenAPI REST (`91` paths on `main`, ERP spec f89a5c973) | `@modelcontextprotocol/sdk` pinned to `1.32.2` (`2025-06-18` / `2025-11-25` core); `A2A_PUBLIC_LIVE = false` until explicitly promoted. |
| **3** | **Agent Work Orchestration** | `agentWorkObjectiveId` & `AgentWorkTrace` (`src/a2a/a2a-mcp-bridge.ts`), `evaluateStepUpAuthorization` (`SEP-2350` read-first vs write step-up), `applyEffectPolicy` (`confirm: true`) | `viewer` role stripped of writes (`INSUFFICIENT_ROLE_SCOPE`); mutating calls stay blocked (`input-required`) until explicit confirmation and valid trace context. |
| **4** | **MCP Apps (`SEP-1865`)** | 5 single-file HTML5 `ui://` surfaces (`invoice-review`, `reconciliation-review`, `expense-review`, `today-summary`, `monthly-billing-review` in `src/mcp-apps/`) | Strict CSP (`default-src 'none'; connect-src 'none'`); banking `reconciliation-review` excluded from OpenAI scope; `<4KB` accessible text fallback on non-UI hosts. |
| **5** | **MCP Events (`#4574`)** | Opt-in `Now`/`Pulse` engine (`src/events/mcp-events-pulse.ts`, `MCP_EVENTS_SPEC_VERSION = "2026-07-28"`) with `VOLUNTARY_DISCONNECTION_COPY` (`Tiempo libre` / `Free time` / `Tid för frihet`) | Fail-closed unless `FRIHET_MCP_EVENTS_EXPERIMENTAL === "true"`; lock-screen privacy redacts amounts, NIF/CIF/NIE/VAT, IBAN, and emails unless explicitly authenticated and enabled; monotonic `evt_seq_<n>` replay cursors. |
| **6** | **MPP & Agentic Economy** | `#271` + `ADR 0024` + sell-side sandbox (`src/mpp-sandbox.ts`, `-32042` / `-32043`, `org.paymentauth/credential` & `receipt`) | `shadow_only` accounting boundary: **`Receipt ≠ factura`** (payment receipts never auto-issue fiscal invoices); strict `FRIHET_MPP_EXPERIMENTAL=true` + `profile_test_*` isolation; frozen public profiles isolated; explicit agent spend budgets & region/currency minimums. |
| **7** | **ERP Authority (the backend repository)** | Authoritative tax math (`IVA`/`IGIC`/`IRPF`), VeriFactu hash chains, document numbering, `QUOTE_CONVERSION_ENDPOINT_CONTRACT` (`POST /api/v1/quotes/:id/convert`), Firestore & Auth tenancy | MCP never calculates authoritative taxes locally, never sends final invoice emails, never files AEAT returns, and defers atomic quote/invoice CAS preconditions (`QUOTE_ATOMIC_CAS_ERP_GATE`) to the backend repository. |
| **8** | **Evaluation & Release Ratchets** | 5-axis cold-agent benchmark (`24/24` completed, `87.5%` first-call accuracy, `10/10` score, `0` contradictions) + out-of-process `stdio` eval (`docs/conformance/cold-agent-and-journeys-2027.json`), `release-train-105-106-matrix`, `published-artifact-drift.mjs`, `verify-openai-v7-to-v8-upgrade.mjs`, `check-mcp-sdk-protocol-canary.mjs` | Zero silent test drops (`check:test-counts --strict`), zero analytics emitters (`check-no-analytics-emitters.mjs`), zero leaked internal material (`no-public-leak.sh`), deterministic CI parity (`verify:all`). |

---

## 3. The 5 Flagship End-to-End Journeys

| Journey | Scenario & Actors | End-to-End Execution Path | Guardrails & Verification |
|---|---|---|---|
| **J1 · Autónomo Monthly Billing** | Freelancer prepares and executes recurring monthly invoicing across habitual clients, unbilled hours, billable expenses, and accepted quotes. | `prepare_monthly_billing_plan` -> `review_monthly_billing` (`SEP-1865`) -> `convert_quote_to_draft_invoice` / `update_draft_invoice` -> `execute_monthly_billing_batch` (`Idempotency-Key` per item). | Draft-only numbering reservation (`provisionalDraft: true`); partial 1-of-N recovery on closed fiscal periods (`period_close_status`); `0` duplicates verified in `J1` & `J2` (`golden-journeys-2027-qa-certification.test.ts`). |
| **J2 · Gestoría Multi-Company Isolation** | Advisor/accountant reviews multiple workspaces, inspects bank reconciliation candidates, and prevents cross-tenant or unauthorized writes. | Scoped workspace token -> `review_reconciliation` (Claude/local only) -> role/scope gate -> `list_invoices` / fiscal summaries -> `create_invoice` / `update_draft_invoice` only with explicit role + confirmation. | the backend repository enforces tenant ownership; `viewer` role blocked (`INSUFFICIENT_ROLE_SCOPE`); banking reconciliation excluded from OpenAI (`4` OpenAI-safe apps vs `5` total); zero automatic transaction matching without confirmation (`J7`). |
| **J3 · Proactive Pulse Events** | Workspace owner enables opt-in alerts for overdue receivables, expiring quotes, or fiscal deadlines with lock-screen privacy and quiet windows. | `FRIHET_MCP_EVENTS_EXPERIMENTAL="true"` + explicit workspace opt-in -> `mcp-events-pulse.ts` filters by `minSeverity` & `Tiempo libre` quiet window -> redacted lock-screen summary -> authenticated deep link (`appUrl`) to read/act. | Fail-closed when flag unset; lock-screen surface redacts amounts & PII by default; ring-buffer eviction emits `resyncRequired: true` instead of silent gaps. |
| **J4 · External Zero-Touch `stdio` Agent** | Cold external agent (`Claude Code`, `Codex CLI`, `Cursor`) connects over `stdio` without prior docs and completes discovery + read workflows. | `node dist/index.js` (`FRIHET_DEMO=1` or `FRIHET_API_KEY`) -> `initialize` delivers `AGENT_SERVER_INSTRUCTIONS` (`src/agent-onboarding.ts`) + `docs/agent-onboarding.json` -> `get_business_context` -> `list_clients` / `list_invoices` / `list_quotes` / `get_quarterly_taxes`. | Verified out-of-process (`168` observed tools including fiscal/grouped metadata, `5/5` steps passed in `22,231` bytes) in `externalOutOfProcessStdioEval` and `J8` text-only Codex CLI certification. |
| **J5 · Human+AI Workforce `MPP` Spend Governance** | Agent requests paid capability or executes approved workspace spend under `ADR 0024` / `#271` with strict budget and fiscal separation. | Agent presents `org.paymentauth/credential` -> `evaluateMppSandboxEligibility` checks `FRIHET_MPP_EXPERIMENTAL=true`, `profile_test_*`, region, currency, and spend cap -> HTTP `402` / JSON-RPC `-32042` challenge -> `shadow_only` ledger receipt -> human/ERP invoice review. | `Receipt ≠ factura` invariant: payment/settlement receipts never synthesize fiscal invoices; frozen public connectors (`ChatGPT`, `Claude`, `Google`, `Muse`) strictly barred (`MPP_FROZEN_PROFILE_FORBIDDEN`). |

---

## 4. Ecosystem Boundary Tracks

| Track | Scope & Boundary | Current Repo / Release Status |
|---|---|---|
| **`FRI-255` · Linear Agent Scope** | Scoped issue-triage and engineering handoff automation boundary for Frihet agent workflows without bypassing the backend repository workspace authorization or leaking customer PII into external issue trackers. | Bounded by `agentWorkObjectiveId` trace requirements and `src/redaction.ts` output scrubbing rules; no direct ERP mutation without confirmed user token. |
| **`FRI-256` · Nango Boundary** | Unified OAuth / third-party connector boundary separating external SaaS integration token custody from Frihet's first-party OAuth authorities (`openai-mcp`, `claude-mcp`, and pending `mcp.frihet.io` authority `#336`). | Kept strictly decoupled from `workers/remote-mcp` OAuth Durable Object state (`full-oauth-release-contract.json` forbids credential sharing). |
| **`FRI-265` · Hermes Plugin Track** | Portable plugin/manifest alignment for Hermes agent runtime consumption over standard MCP `stdio` / `streamable-http` contracts (`server.json`, `agent-onboarding.json`). | Conforms to core `2025-06-18` / `2025-11-25` MCP baseline without requiring experimental `2026-07-28` events or dormant `A2A 1.0`. |
| **`frihet-sdk@1.4.0` · OIDC `#18`** | `Frihet-io/frihet-sdk` (`@frihet/sdk` & `frihet` CLI) staged at `ae8bb1f` with cross-surface contract truth, `requestId` error preservation, webhook pagination defaults, and OIDC trusted publishing alignment (`#18`). | **`PENDING_PUBLISH`**: `1.3.0` remains live on npm; `1.4.0` awaits manual owner-triggered release workflow inside `Frihet-io/frihet-sdk` (never claim `1.4.0` published prior to workflow completion). |

---

## 5. Truthful State Matrix (`MAIN` · `LIVE` · `CANDIDATE`)

| Track | `MAIN` (Committed Source) | `LIVE` (Production / Published) | `CANDIDATE` (Staged / Gated) |
|---|---|---|---|
| **OpenAI ChatGPT & Codex** (`openai_chatgpt`) | `1.0.5` manifests (`52` tools, `6` skills, `17` locales) while keeping `1.0.2`/`1.0.3`/`1.0.4` immutable (`marketplace/openai-1.0.4/`) | **`1.0.4` LIVE** worldwide (`37` tools, `4` skills, `17` languages, `countries: []`); `openai-mcp.frihet.io` serving runtime `3.0.1` (`77f7aefe`) | **`1.0.5+` (v8)** (`52` tools, `4` OpenAI-safe MCP Apps 2.0, `6` skills) gated behind `FRIHET_OPENAI_CANDIDATE_V8=1` |
| **Claude Connector & Plugin** (`claude_anthropic`) | `1.18.0-preview.5` (`8` skills) preserved by default + `#333` confirm-parity candidate | **Connector PUBLISHED** (`claude.ai/directory/frihet`, `132` tools, `2` prompts, `claude-mcp.frihet.io` `1.18.0` `d6258b42`) & **Plugin `frihet-erp` `1.18.0-preview.5` PUBLISHED** (`e18c2ab`, `8` skills; portal icon review open) | **`#333` (`candidate/claude-preview6-333`)** gated behind `claudeCandidateNext: true`, ERP ceiling verification, and single-identity pilot |
| **npm & Official MCP Registry** (`npm_and_mcp_registry`) | `@frihet/mcp-server@3.1.2` (`163` canonical operations) | **`3.1.2` LIVE** on npm & Official MCP Registry (`io.frihet/erp`; `#276` stays open for `mcp.frihet.io`) | `3.1.3` to be cut from `origin/main` via `.github/workflows/release-mcp-npm.yml` (`npm-only`) + `publish-mcp-registry.yml` |
| **Remote Full Worker (`mcp.frihet.io`)** (`remote_full_worker`) | `3.1.2` source (`91` OpenAPI paths, `#261`) with `full-oauth-release-contract.json` (`status: hold`) | **`2.0.2` LIVE** (`2.0.2-hotfix.1`, `9cfdc20d`, `87` OpenAPI paths) | **`3.1.3` HELD by `#336`** (`separate-full-oauth-authority-not-implemented`; `sharedOpenAiCredentialAllowed: false`) |
| **Frihet TypeScript SDK & CLI** (`frihet_sdk`) | `1.4.0` staged at `ae8bb1f` (`Frihet-io/frihet-sdk`, OIDC `#18`) | **`1.3.0` LIVE** on npm (`@frihet/sdk` & `frihet`) | **`1.4.0` `PENDING_PUBLISH`** (awaiting manual owner release run in `Frihet-io/frihet-sdk`) |
| **Platform `1.0.6` Decoupled** (`platform_106_decoupled`) | `SEP-2350` read-first OAuth, `Sandbox106DemoFrihetClient`, `openai/fileParams`, `QUOTE_ATOMIC_CAS_ERP_GATE` (`ready: false, gated: true`) | _none_ (not promoted to any live endpoint or listing) | **`1.0.6` Decoupled** behind gate until the backend repository ships `assertQuotePreconditions` & `SEP-2350` step-up OAuth |
| **Next-Gen Protocol Surfaces** | `@modelcontextprotocol/sdk@1.32.2` (`#1578` v2 rename tracked); `mcp-events-pulse.ts` (`2026-07-28`); `a2a-mcp-bridge.ts` (`1.0`); `mpp-sandbox.ts` | Core `2025-06-18` / `2025-11-25` only (`A2A_PUBLIC_LIVE = false`, events & MPP disabled by default) | Isolated behind `FRIHET_MCP_EVENTS_EXPERIMENTAL="true"`, `FRIHET_MPP_EXPERIMENTAL="true"`, and sandbox preview |

---

## 6. Owner Action Gates & Rollbacks

### Owner Action Gates (Manual / External Decisions Required)

1. **OpenAI `1.0.5+` (v8) Submission Gate:**
   - Run `node scripts/verify-openai-v7-to-v8-upgrade.mjs --check` and `npm run package:openai-105-plugin`.
   - Enable `FRIHET_OPENAI_CANDIDATE_V8=1` on `frihet-openai-mcp` via `.github/workflows/deploy-openai-mcp.yml` and submit `marketplace/openai-1.0.5/` only when ready to supersede `1.0.4`.
2. **Remote Full Worker Unblock (`#336` + `#261` + `#276`):**
   - Implement dedicated OAuth authority for `https://mcp.frihet.io` in the backend repository and `workers/remote-mcp`, lift `workers/remote-mcp/full-oauth-release-contract.json` from `status: hold`, and ship the `91`-path OpenAPI Worker (source `3.1.2`, spec pinned to ERP f89a5c973 by #387) in place of the hosted `2.0.2`.
3. **Claude `#333` & Portal Icon Verification (`#214` / `#354`):**
   - Complete Anthropic portal plugin icon check and capture non-PII live `132`-tool/UI receipts before promoting `candidate/claude-preview6-333` via `npm --prefix workers/remote-mcp run deploy:claude`.
4. **OAuth Sliding Renewal (`#311`) & Platform `1.0.6` (`QUOTE_ATOMIC_CAS_ERP_GATE`):**
   - Confirm privacy/consent retention text (`30d idle / 365d cap`) and deploy the backend repository `oauthApiKey` PATCH support before merging draft PR `#311`; sliding renewal stays off (`OAUTH_SLIDING_RENEWAL=false`) until the owner also activates it in production. Keep `1.0.6` decoupled until `assertQuotePreconditions` ships in the backend repository.
5. **npm & `frihet-sdk@1.4.0` Releases:**
   - Trigger `.github/workflows/release-mcp-npm.yml` (`release_target: npm-only`) for `@frihet/mcp-server` and manually trigger the `Frihet-io/frihet-sdk` release workflow (`#18` OIDC) for `1.4.0`.

### Rollback Procedures by Surface

| Surface | Deterministic Rollback Command / Action | Verification After Rollback |
|---|---|---|
| **npm & MCP Registry** | `npm dist-tag add @frihet/mcp-server@<prev-version> latest` (never unpublish) | `node scripts/published-artifact-drift.mjs` |
| **OpenAI Worker (`openai-mcp.frihet.io`)** | Auto-rollback in `deploy-openai-mcp.yml`, or `wrangler versions deploy "<PREV_ID>@100%" --env openai --name frihet-openai-mcp --yes`; keep `marketplace/openai-1.0.4/` intact | `node scripts/check-openai-public-surface.mjs` |
| **Claude Worker (`claude-mcp.frihet.io`)** | Keep `claudeCandidateNext` omitted (`false`); `wrangler versions deploy "<PREV_ID>@100%" --config workers/remote-mcp/wrangler.claude.toml --yes`; switch admission policy to `qa` | `node scripts/check-claude-hosted-release.mjs` |
| **Remote Full Worker (`mcp.frihet.io`)** | Forward-only DO SQLite migrations (`v1`, `v2`); `wrangler versions deploy "<PREV_ID>@100%" --config workers/remote-mcp/wrangler.toml --yes` | Verify `/health` & `/.well-known/oauth-protected-resource` |
| **Frihet SDK & CLI** | `npm dist-tag add @frihet/sdk@1.3.0 latest && npm dist-tag add frihet@1.3.0 latest` | `npm run check:publish-drift` in `Frihet-io/frihet-sdk` |
| **Experimental Next-Gen Flags** | Unset `FRIHET_MCP_EVENTS_EXPERIMENTAL` and `FRIHET_MPP_EXPERIMENTAL`; keep `A2A_PUBLIC_LIVE = false` | `node scripts/check-mcp-sdk-protocol-canary.mjs --check` |

---

## 7. Pre-Release Verification Suite

```bash
npm run build
node scripts/verify-openai-v7-to-v8-upgrade.mjs --check
node scripts/check-mcp-sdk-protocol-canary.mjs --check
node --test scripts/__tests__/ecosystem-release-and-sdk-canary.test.mjs
bash scripts/no-public-leak.sh
node scripts/check-no-analytics-emitters.mjs
```
