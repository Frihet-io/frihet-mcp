# Error Handling and Compliance Boundaries

## HTTP & MCP Error Handling

Frihet MCP translates upstream HTTP statuses and client-side guards into structured MCP errors (`isError: true`) with typed `_meta` flags and remediation hints.

### Validation (`422` / `400` & Local Schema Checks)

- Invalid dates (`2026-02-29` in a non-leap year), invalid period strings (`2026-Q5`), malformed IDs, or missing required fields return an actionable validation error without mutating workspace state.
- On local validation failure, reviewed profiles emit `_meta["io.frihet/localValidationRejected"] = true`. Fix the parameter and retry; do not repeat unchanged inputs.

### Conflicts & Preconditions (`409`)

- Operations blocked by accounting or lifecycle invariants return HTTP `409` (`_meta["io.frihet/conflict"] = true`).
- Examples:
  - Attempting `delete_expense` on an expense already posted to the general ledger (`EXPENSE_LEDGER_POSTED_NOT_DELETABLE`), locked by booking (`EXPENSE_BOOKED_NOT_DELETABLE`), or linked to a billed invoice/PO (`EXPENSE_BILLED_INVOICE_NOT_DELETABLE`, `PO_BILLED_EXPENSE_NOT_DELETABLE`). Such expenses cannot be deleted via API/MCP; manage them in the Frihet web app.
  - Attempting `delete_quote` on a non-clean draft or sent/accepted quote, or `issue_invoice` on an incompatible state.
- Read the current record (`get_invoice`, `get_expense`, `get_quote`) before deciding on a corrective action.

### Idempotency (`idempotencyKey`)

- Tools supporting retries (such as `issue_invoice`, `create_credit_note`, and payment/mutation flows) accept `idempotencyKey`.
- Reuse the exact same `idempotencyKey` only when retrying the exact same logical request after a network timeout or uncertain outcome (`_meta["io.frihet/operationOutcomeUnknown"] = true`). Never reuse an `idempotencyKey` with modified parameters.

### Rate Limits (`429` & `Retry-After`)

- Frihet API enforces plan-tier rate limits and returns `429 Too Many Requests` with a `Retry-After` header.
- The MCP client re-sends a request after a `429` (up to 3 times by default), waiting as `Retry-After` says within a bounded wait budget (`src/client.ts`). It does not retry any other response, `5xx` included.
- When a tool still surfaces `429` after retries, pause before issuing additional calls and narrow list pagination (`limit` / `after`) rather than polling in a tight loop.

### Human-Authority Confirmation (`confirm=true`)

Irreversible, financial, or third-party-visible tools (including `send_invoice`, `issue_invoice`, `delete_invoice`, `delete_quote`, `delete_recurring_invoice`, `delete_time_entry`, `match_transaction_to_invoice`, `refund_deposit`, `refund_sale`, `remove_team_member`, `run_recurring_now`, `face_submit`, `verifactu_resubmit`, `period_close`, `period_reopen`) check `confirm === true` before making any API request. If omitted or `false`, the server returns `_meta["io.frihet/confirmationRequired"] = true` with zero side effects.

## Regulatory and Domain Boundaries

Always verify workspace fiscal configuration with `get_business_context` and `frihet://tax/rates` instead of assuming tax rules.

### VeriFactu vs Canary Islands IGIC vs TicketBAI/BATUZ

- **Peninsula / Mainland IVA (VeriFactu):** Frihet supports VeriFactu hash-chain issuance and status/resubmission workflows (`issue_invoice`, `verifactu_status`, `verifactu_resubmit`) for Spanish IVA workspaces.
- **Canary Islands (IGIC):** Frihet does **not** submit VeriFactu records for Canary Islands IGIC. The IGIC Modelo tools in the catalogue (`frihet_modelo_415_summary`, `frihet_modelo_425_summary`, `frihet_modelo_418_summary`, `frihet_aiem_calculate`) have no deployed backend endpoint and return `NOT_DEPLOYED`.
- **Basque Country (TicketBAI / BATUZ):** Frihet does not offer TicketBAI/BATUZ filing: its settings cannot set up the TicketBAI integration that `ticketbai_submit` needs, and without one the API sends nothing. Never present a TicketBAI result as a tax filing unless a person has confirmed that the submission went to the production environment.

### Banking Boundary

- Frihet's banking tools (`list_bank_accounts`, `get_bank_account`, `list_transactions`, `get_banking_transaction_suggestions`, `categorize_transaction`, `match_transaction_to_invoice`, `frihet_bank_rules_list`, `frihet_bank_rule_create`) operate on **imported statement/file and workspace API banking data**.
- Frihet MCP does not initiate bank transfers or claim live PSD2 open-banking aggregation.

### Payroll Preparation Boundary

- `payroll_checklist` and `payroll_export` are read-only preparation tools returning normalized JSON readiness data (`a3`, `contasol`, `sage`, `siltra` are echoed destination labels only).
- Frihet does **not** calculate payroll, generate provider-specific binary/XML payroll files, or execute salary disbursements.
