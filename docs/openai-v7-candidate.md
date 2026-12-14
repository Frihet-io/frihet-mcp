# OpenAI Connector v7 / Package 1.0.3 Candidate

**Activation flag:** `FRIHET_OPENAI_CANDIDATE_V7=1` (opt-in only; requires `FRIHET_OPENAI_MODE=true` and `FRIHET_TOOL_MODE=full`).
When unset or `"false"`, the OpenAI surface stays strictly on the frozen **v6** 33-tool reviewed contract (`gate:openai-review-descriptor`).

## Inventory & Capabilities (37 Tools)

- **33 Core Reviewed Business Tools** (unchanged allowlist/redaction boundary).
- **4 Read-Only Discovery & Brief Tools** (from `src/openai-103/openai-expansion-103.ts`):
  - `search_clients` — Commercial-name-only client lookup (rejects NIF/NIE/CIF/VAT oracle queries; omits government tax IDs and street addresses, while returning bounded commercial contact previews: `name`, `stage`, `email`, `phone`).
  - `search_vendors` — Commercial-name-only vendor lookup (same privacy projection: omits tax IDs and street addresses; returns `name`, `email`, `phone`).
  - `get_daily_operational_brief` — Multi-currency provenanced daily summary.
  - `get_business_period_summary` — Period summary with explicit coverage and omitted-total provenance.

## Invoicing Improvements (`#4541`, `#4299`, `#321`)

1. **Authoritative Net & Closed `fiscalBreakdown`**:
   - `get_invoice`, `create_invoice`, `list_invoices`, and `search_invoices` expose `total` (when determinable and withholding is not `"unknown"`) and a closed `fiscalBreakdown` object (`currency`, `subtotal`, `discountAmount`, `indirectTaxRate`, `indirectTaxAmount`, `surchargeRate`, `surchargeAmount`, `withholdingStatus`, `withholdingRatePct`, `withholdingAmount`, `netTotal`, `unpaidBalanceDeterminable: false`, `provenance`).
   - Unknown withholding (e.g. partial row projections without `total`/`irpfRate` or unsupported modifiers) never collapses to `0` (`withholdingStatus: "unknown"`, `netTotal: null`).
2. **Canonical `clientId`, `irpfRate`, `createClientIfMissing`, & `idempotencyKey`**:
   - `create_invoice` accepts `clientId` (making `clientName` optional when `clientId` is provided), `createClientIfMissing`, `irpfRate` (`0..100`), and `idempotencyKey` (`8..64` safe chars), while keeping `clientTaxId`, `clientAddress`, `clientLocation`, `seriesId`, and `status` stripped and `status: "draft"` + `confirm: true` enforced.
   - `create_quote` unstrips `clientId` (making `clientName` optional when `clientId` is supplied) and `irpfRate`.
   - On `409 CLIENT_NAME_AMBIGUOUS`, v7 returns actionable guidance to call `search_clients` and retry with the explicit `clientId` and a fresh `idempotencyKey`.

## OpenAI Release Lane Separation (`#62` Policy)

| Change Type | OpenAI Review Surface | Notes |
|---|---|---|
| Runtime v6-compatible fixes (authoritative breakdown text, error guidance) | Server deploy only (`openai-mcp.frihet.io`) | Zero descriptor change; keeps frozen v6 hash (`gate:openai-review-descriptor`). |
| New/changed MCP tools or schemas (`v7`: 37 tools, `clientId`, `irpfRate`, `idempotencyKey`, `fiscalBreakdown`) | Continuous MCP tool review on `candidate/openai-v7-103` | Deployed only after explicit owner rollout authorization. |
| Skills (`marketplace/openai/skills/*`), icon, metadata, version `1.0.3` ZIP | Package ZIP review | Submit separately via `marketplace/openai/SUBMISSION.md`. |

## Deferred Write Tools

- `update_draft_invoice` remains excluded from v7 until Frihet ERP exposes an atomic draft-only PATCH precondition in backend/API (`ERP #4499` / `MCP #344`), avoiding TOCTOU race conditions against issued/locked documents.
