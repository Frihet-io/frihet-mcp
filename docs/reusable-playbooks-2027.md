# Reusable Operational Playbooks & Host Capability Matrix

These four portable operational playbooks work across Frihet's MCP surfaces while preserving strict read-first authorization (`frihet:workspace.read` before step-up to `frihet:workspace.manage`), read-only demo containment, explicit `confirm: true` write gates, and truthful multi-currency provenance.

---

## 1. Monthly Billing Preparation Center

**Goal:** Prepare recurring or milestone client invoices for a target calendar month (`YYYY-MM`) without issuing fiscal documents or overwriting existing drafts prematurely.

**Read-First Discovery & Preparation (`frihet:workspace.read`, demo-safe):**
1. Inspect active billing series and workspace defaults with `list_series` and `get_business_context`.
2. Build a candidate plan using `prepare_monthly_billing_plan` (cross-referencing prior-month invoices, accepted quotes, and active target-month drafts to flag already-billed clients).
3. Inspect open quotes or prior invoices via `list_quotes`, `get_quote`, `list_invoices`, and `get_invoice`, or open the visual billing surface (`review_invoices` / `review_monthly_billing` when the host supports MCP Apps).

**Controlled Draft Mutations (`frihet:workspace.manage` step-up + `confirm: true`):**
- Convert an accepted quote into a draft invoice with `convert_quote_to_draft_invoice` (`confirm: true`, `idempotencyKey`).
- Clone a prior period invoice into a fresh draft with `clone_invoice_to_draft` (`confirm: true`, `idempotencyKey`).
- Update draft line items or dates with `update_draft_invoice` using atomic draft preconditions (`ifStatus: "draft"`, optional `ifUpdatedAt`, `confirm: true`).
- Note on quote edits: `update_draft_quote` remains gated in `1.0.6` until the upstream ERP backend enforces `assertQuotePreconditions` (`ifStatus` preconditions are currently enforced only for `invoices`).

**Human Handoff:** Present `appUrl` links so an authorized reviewer can inspect and issue final fiscal documents in `app.frihet.io`.

---

## 2. Accounts Receivable & Payment-Link Follow-Up

**Goal:** Surface overdue or unpaid issued invoices, verify payment-link balances against authoritative server state, and prepare safe collection follow-ups without sending unconfirmed customer emails.

**Read-First Review (`frihet:workspace.read`, demo-safe):**
1. Triage unpaid and overdue invoices via `review_invoices` (UI hosts) or `list_invoices` / `search_invoices` (all hosts), keeping totals separated by currency and separating `draft` documents from `sent`/`overdue` receivables.
2. When available, run `prepare_receivables_collection_review` to group aging buckets and identify missing contact metadata.
3. For each invoice requiring a payment link, call `get_invoice_payment_link` to verify the authoritative `authorizedPortalUrl` and remaining balance (never synthesize payment URLs or fabricate `totalAmount` when authority state is `unknown`).

**Controlled Collection Actions (`frihet:workspace.manage` step-up + `confirm: true`):**
- Customer reminders (`send_invoice`) and settlement updates (`mark_invoice_paid`) require `frihet:workspace.manage`, explicit recipient/amount verification, and `confirm: true`.
- In read-only demo sessions, this playbook completes the full triage and collection brief and stops cleanly with a workspace signup prompt before any write action.

---

## 3. Multi-Receipt Expense Inbox & Period Pre-Close

**Goal:** Intake uploaded receipt documents (images or PDFs), match against existing vendors and expenses to avoid duplicates, and validate period readiness prior to closing.

**Read-First Intake & Pre-Close Checks (`frihet:workspace.read`, demo-safe):**
1. Inspect recent expenses and vendor records with `review_expenses` (UI hosts), `list_expenses`, `get_expense`, and `search_vendors` / `list_vendors`.
2. Check current period status with `period_close_status` and inspect incoming items via `prepare_expense_document_inbox`.
3. For hosts supporting `openai/fileParams`, validate each uploaded file descriptor (`file_id`, `https://` `download_url`, and allowed receipt MIME types `image/jpeg`, `image/png`, `image/webp`, `image/heic`, `application/pdf`) before staging extraction.

**Controlled Expense Recording (`frihet:workspace.manage` step-up):**
- Record verified expenses via `create_expense` with canonical `vendorId` and a caller-supplied `idempotencyKey`.
- Respect the anti-duplicate guard (`allowPossibleDuplicate` remains `false` by default when an existing expense matches vendor, amount, and date window).
- Closing a fiscal period (`period_close`) stays gated behind `frihet:workspace.manage` and explicit human review of flagged `knownUnknowns` (missing vendors, uncategorized items, or unassigned receipts).

---

## 4. Daily Operational Triage

**Goal:** Deliver a fast, zero-mutation morning or end-of-day operational snapshot separating real issued activity from drafts, overdue items, and missing metadata.

**Read-Only Execution (`frihet:workspace.read`, demo-safe):**
1. Call `get_daily_operational_brief` (or `review_today` on MCP Apps hosts) to retrieve prioritized attention items with record-level provenance.
2. Compare against the prior period using `get_business_period_summary` when trend context is needed, preserving currency separation and explicit omitted-record counts.
3. Use `search_workspace_context` / `get_business_context` to resolve client, vendor, or series details for any flagged item.

**Zero-Write Guarantee:** Daily operational triage executes zero workspace mutations and runs end-to-end under `frihet:workspace.read` or inside a zero-account demo session.

---

## Host Capability & Degradation Matrix

Different MCP hosts expose different UI, file-upload, and background scheduling capabilities. Playbooks must degrade truthfully to the host's actual capabilities rather than assuming iframe rendering or unattended background execution.

| Host / Surface | MCP Apps UI (`SEP-1865` `ui://`) | Scheduled / Background Triggers | File Upload Params (`openai/fileParams`) | Progressive OAuth (`SEP-2350`) | Playbook Degradation Behavior |
| --- | --- | --- | --- | --- | --- |
| **ChatGPT UI / Tasks** | **Supported** (when enabled on Apps hosts; standard `0`-widget connector profiles render text + `structuredContent`) | **Supported via ChatGPT Tasks** (user-configured recurring prompts; runs unattended only on already-granted scopes) | **Supported** on file-enabled actions (`download_url`, `file_id`, `mime_type`, `file_name`) | **Supported** (read-first `frihet:workspace.read`; `403 insufficient_scope` triggers step-up for `frihet:workspace.manage`) | If UI widgets are unavailable, falls back to compact `structuredContent` + Markdown tables. Scheduled Tasks must use read-only playbooks (`Daily Operational Triage`, `Monthly Billing Preparation Center` plan step) because unconfirmed mutations fail closed. |
| **Claude Desktop & Web / Schedules** | **Supported** (`io.modelcontextprotocol/ui` sandboxed HTML5 iframe) | **Supported via Claude Schedules / Cowork tasks** (host-managed trigger on user schedule; absent in ad-hoc mobile chat) | **Not via `openai/fileParams`** (host attachments arrive via conversation context; no `openai/fileParams` host descriptor) | **Supported** (connector OAuth scope negotiation; hosted candidate connectors enforce configured scope ceiling) | Without `openai/fileParams`, Playbook 3 accepts user-supplied receipt fields or text summaries in conversation. Scheduled runs execute read-only triage and surface draft plans for interactive confirmation. |
| **Codex** | **Not supported** (no interactive iframe pane; text + structured JSON output only) | **Not supported natively** (session-bound execution; no built-in recurring cron trigger in standard Codex sessions) | **Not supported natively** via `openai/fileParams` widget params (files are read from local workspace paths if provided) | **Supported** (OAuth or local bearer/API-key auth depending on connector setup) | `review_*` tools and playbooks degrade cleanly to `content[0].text` summaries + `structuredContent` provenance. Users invoke playbooks manually per session; write steps still enforce `confirm: true` and `idempotencyKey`. |
| **CLI text-only** (`stdio` / headless agents) | **Not supported** (no browser/iframe host; `text-only` capability) | **Not supported by MCP server** (external OS cron/CI timer required if scheduled) | **Not supported** (`openai/fileParams` is host-provided; CLI users pass local metadata/arguments directly) | **N/A for `FRIHET_API_KEY` / `FRIHET_DEMO=1`**; remote HTTP bridge uses standard OAuth Bearer tokens | `review_*` and `prepare_*` tools return concise, provenanced `content[0].text` tables and explicit `appUrl` handoff links. Zero reliance on iframes, local storage, or background daemons. |
