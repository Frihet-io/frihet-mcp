# Demo 1.0.6 First-Utility Walkthrough

Zero-account, zero-network sandbox walkthrough implemented in [`src/demo-106/first-utility-demo.ts`](../src/demo-106/first-utility-demo.ts) without modifying [`src/demo-fixtures.ts`](../src/demo-fixtures.ts) or increasing the 52-tool `1.0.5+` public surface.

## Sandbox Extension (`Sandbox106DemoFrihetClient`)

`Sandbox106DemoFrihetClient` subclasses `DemoFrihetClient` (`isDemoClient = true`) using only synthetic `@example.com` identities and deterministic `2026-07` fixtures:

1. **Recurring invoice templates (`listRecurringInvoices`, `getRecurringInvoice`)**: two active monthly templates (`demo_rec_106_001` for `demo_cli_002`, `demo_rec_106_002` for `demo_cli_001`).
2. **Billable time entries & summary (`listTimeEntries`, `getTimeEntry`, `getTimeSummary`)**: `10.5` unbilled billable hours across two projects (`proj_arch_portal` 6.5h, `proj_espiga_tpv` 4.0h) reported strictly by duration without inventing hourly rates.
3. **Billable expenses (`listExpenses`, `getExpense`)**: unbilled pass-through expense (`demo_exp_106_billable`, `shouldBeInvoiced: true`, `markup: 15`) plus a duplicate inbox expense pair (`demo_exp_106_dup_a` and `demo_exp_106_dup_b`, `149.00 EUR`, 1 day apart for `Proveedor Cloud SL`).
4. **Accepted quote ready for preview (`listQuotes`, `getQuote`)**: `demo_quo_106_accepted` (`P-2026-106`, `status: "accepted"`, `convertedInvoiceId: null`, `1936.00 EUR`).
5. **Multi-currency receivables & authority boundaries (`listInvoices`, `getInvoice`, `getInvoicePaymentLink`, `listClientActivities`)**:
   - `demo_inv_106_eur_partial` (`EUR`): `payment_authority_v1` (`verified`), `totalAmount: 1210`, `amountPaid: 400`, `amountDue: 810`, signed portal URL.
   - `demo_inv_106_usd_unknown` (`USD`): `legacy_projection` (`unknown`), `authority_state_unknown` — `prepare_receivables_collection_review` keeps `EUR` and `USD` in separate currency buckets and forces unverified `amountDue` and `authorizedPortalUrl` to `null` without cross-currency FX fabrication.
6. **Reconciliation duplicate-pair preview (`listTransactions`, `getBankingTransactionSuggestions`, `buildReconciliationReview`)**: unmatched bank transaction `demo_txn_106_dup_review` (`-149.00 EUR`) surfaces both `demo_exp_106_dup_b` and `demo_exp_106_dup_a` as scored candidates with `autoSelected: null` and `mutationsExecuted: 0`.

## Read-Only Containment (`evaluateDemo106SandboxCall`)

- Enforces the 29-tool `DEMO_SAFE_READ_TOOLS` allowlist with `readOnlyHint: true`.
- Rejects all mutating tools (`create_invoice`, `execute_monthly_billing_batch`, `convert_quote_to_draft_invoice`, `create_expense`, etc.) and non-allowlisted tools (`review_reconciliation`, `list_bank_accounts`) with `code: "READ_ONLY_SANDBOX"` and actionable `signupUrl` guidance (`https://app.frihet.io/signup`).

## First-Utility Walkthrough Metrics (`runDemo106FirstUtilityWalkthrough`)

Runs over the real MCP SDK (`InMemoryTransport`) against the `openaiCandidateV8` surface (`52` registered tools):

1. `review_today` — immediate cold-start utility on step 1 (`stepsToFirstUtility: 1`).
2. `prepare_monthly_billing_plan` (`2026-07`) — recurring templates, unbilled billable hours, billable expense, and accepted quote.
3. `prepare_receivables_collection_review` (`2026-07-15`) — separated `EUR` partial balance (`810`) and `USD` unknown-authority null boundary.
4. `prepare_expense_document_inbox` — detects duplicate receipt candidate against the sandbox inbox before any write.
