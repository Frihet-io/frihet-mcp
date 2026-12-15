# ChatGPT 1.0.5 Global Epic Candidate Package (`marketplace/openai-1.0.5`)

This directory packages the **1.0.5** (`v8`) global 17-language epic candidate of the Frihet ChatGPT & Codex connector while keeping `marketplace/openai/` (`1.0.2`, 33 tools), `marketplace/openai-1.0.3/` (`1.0.3`, 37 tools), and `marketplace/openai-1.0.4/` (`1.0.4`, 37 tools global) untouched:

- **Endpoint & OAuth boundary**: `https://openai-mcp.frihet.io/mcp`, issuer/resource `https://openai-mcp.frihet.io`, scopes `openid email frihet:workspace.manage`.
- **Legal controller & trademark ownership**: Frihet is the trade name owned and operated in Spain by `VICTOR BERTHELIUS PATO`, accredited on `/privacy`, `/support`, `/es/terms`, and `publication.release_notes`.
- **44-tool `v8` runtime expansion (`FRIHET_OPENAI_CANDIDATE_V8=1`)**:
  1. **3 decoupled OpenAI-safe 17-locale MCP Apps (`ui://frihet/*.html`)**: `review_today`, `review_invoices`, and `review_expenses` with interactive `ui/message` follow-up actions, compact plain-text equivalents, and `review_reconciliation` excluded because banking remains outside the OpenAI scope.
  2. **4 high-leverage billing & draft lifecycle tools**: `prepare_monthly_billing_plan` (read-only habitual-client lookback + target-month duplicate guard + `fiscalBreakdown`), `update_draft_invoice` (atomic `ifStatus="draft"` + optional `ifUpdatedAt` precondition, refusing 409 on issued/hashed invoices), `convert_quote_to_draft_invoice`, and `clone_invoice_to_draft`.
  3. **Expense integrity & deep links**: `create_expense` adds canonical `vendorId`, `idempotencyKey` (with payload-fingerprint conflict check), and a best-effort ±3-day duplicate guard (`allowPossibleDuplicate: true` override); single-record outputs expose canonical `https://app.frihet.io/...` `appUrl` handoff links.
- **5 guided skills across 17 languages (`publication.countries: []`)**: `frihet-workspace`, `invoices-and-quotes`, `expenses-and-vendors`, `clients-crm`, and `monthly-billing-and-codex`.

Regenerate and verify deterministically:

```bash
npm run generate:openai-105-submission
npm run package:openai-105-plugin
```
