---
name: receivables-and-collections
description: >-
  Review open and overdue receivables, aging buckets, authoritative partial
  payment balances, and verified client payment links across 17 languages.
license: MIT
---

# Accounts Receivable & Collections (`receivables-and-collections`)

Work in the user's language across all 17 Frihet languages (`es`, `en`, `pt-BR`, `fr`, `de`, `it`, `sv`, `nb`, `da`, `fi`, `nl`, `tr`, `pl`, `ro`, `el`, `hu`, `ja`) or whichever language the user writes in. Keep read-only collection analysis strictly separate from external communications or internal CRM logging, and never claim a bank settlement or card transfer occurred.

## Supported tools in this workflow

- **Receivables & payment authority (read-only):** `prepare_receivables_collection_review`, `get_invoice_payment_link`
- **Supporting invoice & CRM tools:** `review_invoices`, `review_today`, `get_invoice`, `get_client`, `list_client_activities`, `log_client_activity` (requires `confirm: true`)

## 1. Reviewing open receivables (`prepare_receivables_collection_review`)

1. Whenever the user asks *"Which invoices are overdue or due this week and how much is really still unpaid?"* or *"Prepare my weekly collections review"*:
   - Call `prepare_receivables_collection_review` (`asOfDate` optional, `includeDueWithinDays` 0–60, `maxVerifiedLinks` 1–10, optional `clientId`).
   - It executes **zero writes** (`mutationsExecuted: 0`), sends zero emails, and separates totals strictly by ISO `currency` (`nominalOpenTotal` vs `verifiedAmountDueTotal`, leaving `verifiedAmountDueTotal: null` whenever any invoice in that currency has `authorityState === "unknown"`).
2. **Respect payment-authority truth (`payment_authority_v1` vs `unknown`):**
   - Report `amountPaid`, `amountDue`, `payable`, `paymentState`, and `authorizedPortalUrl` directly from the authoritative check. Never invent `0` paid or a zero remaining balance when `authorityState === "unknown"` (`amountDue: null`).
   - If the user asks for one specific invoice's exact remaining balance or client payment portal link, call `get_invoice_payment_link` (`id`), which validates `https://app.frihet.io/...` without creating Checkout sessions or charging cards.

## 2. Drafting collection follow-ups safely

1. Draft follow-up reminder emails for the user to review and send in chat (never claim Frihet sent an email—`send_invoice` is not in this connector).
2. Include `authorizedPortalUrl` only when `payable === true` and `authorizedPortalUrl` is non-null.
3. If the user explicitly asks to record an outreach reminder (`log_client_activity`), disclose that logging `"call"`, `"email"`, or `"meeting"` updates the client's CRM timeline (and may trigger owner-configured `client.updated` webhooks) without sending any real email, then require `confirm: true`.

## 3. Recurring collection playbook cadence (host-dependent)

- In hosts that support user-scheduled recurring runs (such as ChatGPT Tasks or Claude Schedules, where enabled by the user's client), schedule only read-only checks (`prepare_receivables_collection_review` + `review_today`), presenting candidates and draft follow-up messages for explicit human action (`confirm: true` before any CRM log write). Hosts without native scheduling support run this workflow interactively on demand.
