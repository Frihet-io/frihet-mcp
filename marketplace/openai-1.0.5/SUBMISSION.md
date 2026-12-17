# ChatGPT 1.0.5+ Global Business-Cycles Package (`marketplace/openai-1.0.5`)

This directory packages the **1.0.5** (`v8`) global 17-language complete business-cycles candidate of the Frihet ChatGPT & Codex connector while keeping `marketplace/openai/` (`1.0.2`, 33 tools), `marketplace/openai-1.0.3/` (`1.0.3`, 37 tools), and `marketplace/openai-1.0.4/` (`1.0.4`, 37 tools global) untouched:

- **Endpoint & OAuth boundary**: `https://openai-mcp.frihet.io/mcp`, issuer/resource `https://openai-mcp.frihet.io`, scopes `openid email frihet:workspace.manage`.
- **Legal controller & trademark ownership**: Frihet is the trade name owned and operated in Spain by `VICTOR BERTHELIUS PATO`, accredited on `/privacy`, `/support`, `/es/terms`, and `publication.release_notes`.
- **52-tool `v8` runtime expansion (`FRIHET_OPENAI_CANDIDATE_V8=1`)**:
  1. **4 decoupled OpenAI-safe 17-locale MCP Apps 2.0 (`ui://frihet/*.html`)**: `review_today`, `review_monthly_billing`, `review_invoices`, and `review_expenses` with `window.openai` ephemeral widget state (`setWidgetState`), progressive `ui/notifications/tool-input-partial`, `ui/open-link` handoff, interactive `ui/message` follow-ups, compact plain-text equivalents, and `review_reconciliation` excluded because banking remains outside the OpenAI scope.
  2. **Monthly Billing Preparation Center + Recoverable Batch Execution**: `prepare_monthly_billing_plan` (habitual clients + recurring templates + unbilled billable hours + billable expenses + accepted quotes + series + period status), `execute_monthly_billing_batch` (`confirm=true`, per-item idempotency keys, closed-period check, partial error recovery), atomic CAS `update_draft_invoice`, `convert_quote_to_draft_invoice` (with double-conversion guard), and `clone_invoice_to_draft`, plus `create_invoice` optional `seriesId` from `list_series`.
  3. **Collections, Multi-Receipt Inbox & Cross-Workspace Search**: `prepare_receivables_collection_review` + read-only `get_invoice_payment_link` (`payment_authority_v1` partial-payment balances), `prepare_expense_document_inbox` (1–20 receipts pre-flight with intra-batch and workspace ±3d deduplication + `period_close_status` check), and `search_workspace_context` (closed PII-free DTO refusing tax-ID/IBAN queries).
- **6 guided skills across 17 languages (`publication.countries: []`)**: `frihet-workspace`, `invoices-and-quotes`, `expenses-and-vendors`, `clients-crm`, `monthly-billing-and-codex`, and `receivables-and-collections`.

Regenerate and verify deterministically:

```bash
npm run generate:openai-105-submission
npm run package:openai-105-plugin
```
