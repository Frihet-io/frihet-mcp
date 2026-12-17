---
name: monthly-billing-and-codex
description: >-
  Plan monthly recurring client drafts, edit draft invoices with atomic
  preconditions, convert quotes or clone invoices to drafts across 17 languages.
license: MIT
---

# Monthly Billing & Draft Lifecycle (`monthly-billing-and-codex`)

Work in the user's language across all 17 Frihet languages (`es`, `en`, `pt-BR`, `fr`, `de`, `it`, `sv`, `nb`, `da`, `fi`, `nl`, `tr`, `pl`, `ro`, `el`, `hu`, `ja`) or whichever language the user writes in. Never invent rates, document numbers, quantities, or missing withholding rates, and keep read-only planning completely separate from explicit authorized writes (`confirm: true`).

## Supported tools in this workflow

- **Read-only billing preparation center & visual review:** `review_monthly_billing` (visual MCP App `ui://frihet/monthly-billing-review.html` unifying habitual clients, recurring templates, unbilled billable hours, billable expenses, accepted quotes, series, and period status), `prepare_monthly_billing_plan`, `list_series`, `period_close_status`, `review_today`, `review_invoices`, `review_expenses`
- **Safe draft lifecycle & batch writes (all require `confirm: true`):** `execute_monthly_billing_batch` (atomic period guard + per-item idempotency + recoverable partial failures), `update_draft_invoice`, `convert_quote_to_draft_invoice` (blocks double conversion unless `allowAdditionalDraft: true`), `clone_invoice_to_draft`, `create_invoice` (supports optional `seriesId`)
- **Supporting read-only lookups:** `get_invoice`, `list_invoices`, `get_quote`, `list_quotes`, `search_clients`

## 1. Planning monthly habitual-client invoicing (`prepare_monthly_billing_plan`)

1. Whenever the user asks *"Prepare this month's invoices for my habitual clients"*, *"Who haven't we billed yet for 2026-12?"*, or runs a monthly close check:
   - Call `prepare_monthly_billing_plan` with `targetMonth` (`YYYY-MM`), optional `lookbackMonths` (1–3, default 1), and optional `clientId`.
   - `prepare_monthly_billing_plan` executes **zero writes** (`mutationsExecuted: 0`) and returns each habitual client's `clientId`, `requiresClientIdLookup` flag, latest reference line items, `fiscalBreakdown`, `alreadyBilledInTargetMonth` / `existingTargetInvoices`, `taxConsistency` (`"consistent"` vs `"varies_requires_user_choice"`), and `recommendedIdempotencyKey`.
2. **Never auto-draft or auto-skip silently:**
   - Skip or warn cleanly on any candidate where `alreadyBilledInTargetMonth === true` unless the user explicitly instructs creating an additional draft.
   - If `requiresClientIdLookup === true`, resolve the canonical `clientId` via `search_clients` before creating a draft.
   - If `taxConsistency === "varies_requires_user_choice"` or `fiscalBreakdown.withholdingStatus === "unknown"`, ask the user to confirm the exact `taxRate` and `irpfRate` before writing—never assume zero withholding.
3. **One explicit authorization step before writing:**
   - Summarize the ready candidates (`clientName`, `clientId`, line items, taxes, `recommendedIdempotencyKey`) and execute `clone_invoice_to_draft` or `create_invoice` only after user confirmation (`confirm: true`), passing `recommendedIdempotencyKey` as `idempotencyKey` so retries never duplicate drafts or double-advance counters.

## 2. Atomic draft invoice editing (`update_draft_invoice`)

1. **Draft-only CAS boundary:**
   - `update_draft_invoice` ALWAYS sends `ifStatus="draft"` to Frihet's transactional backend (`PATCH /v1/invoices/:id`) and accepts an optional `ifUpdatedAt` revision token when available in the current session (note: `get_invoice` in the reviewed OpenAI DTO omits `updatedAt`, so `ifStatus="draft"` guarantees atomic draft enforcement even without `ifUpdatedAt`).
   - If an invoice was issued, sent, fiscally hashed, or modified concurrently, the backend refuses with HTTP `409` (`INVOICE_STATUS_PRECONDITION_FAILED` / `INVOICE_REVISION_PRECONDITION_FAILED`). Never retry blindly; inspect with `get_invoice` (`id`) and explain clearly if the invoice is no longer a draft.
2. Requires `id`, at least one patch field (`clientId`, `clientName`, `items`, `issueDate`, `dueDate`, `taxRate`, `irpfRate`, `discountRate`, `notes`), and `confirm: true`. Returns authoritative `fiscalBreakdown` and canonical `appUrl` link.

## 3. Converting quotes & cloning invoices into drafts (`convert_quote_to_draft_invoice`, `clone_invoice_to_draft`)

- **Quote conversion (`convert_quote_to_draft_invoice`):** Pass `quoteId`, optional `issueDate`/`dueDate`, optional `idempotencyKey`, and `confirm: true`. Preserves stored line items, canonical `clientId`, currency, and stored tax/withholding rates from the quote without inventing missing amounts (refuses if line items are missing or invalid).
- **Invoice cloning (`clone_invoice_to_draft`):** Pass `sourceInvoiceId`, optional `issueDate`/`dueDate`, optional `idempotencyKey`, and `confirm: true`. Clones stored line items, client identity, series, currency, and stored tax/withholding rates into a fresh numbered **draft** (`status: "draft"`).
- **External effects disclosure:** Both tools advance the workspace invoice numbering counter, count toward monthly invoice usage, and may deliver owner-configured webhooks or admin/accountant notifications. Neither tool issues, emails, or collects payment on the resulting draft; use the returned `appUrl` link in `app.frihet.io` to review or issue.

## 4. Timeout & retry safety for agents and Codex workflows

- Always supply deterministic `idempotencyKey` values (8–64 safe characters, e.g., `recommendedIdempotencyKey` from `prepare_monthly_billing_plan`) on batch or agentic retries of `create_invoice`, `convert_quote_to_draft_invoice`, `clone_invoice_to_draft`, and `create_expense`.
- On any timeout or ambiguous transport error, never execute a second unguarded write with a different key: call `list_invoices` / `review_invoices` / `review_expenses` first to check current state.
- **Recurring & batch playbook cadence (host-dependent):** Where the host supports recurring tasks or schedules, schedule only the read-only center (`review_monthly_billing` / `prepare_monthly_billing_plan`) on the 1st of the month so the user can review conflicts, hourly rates, and series before giving explicit confirmation (`confirm: true`) to `execute_monthly_billing_batch`. Hosts without background scheduling run this workflow interactively on demand.
