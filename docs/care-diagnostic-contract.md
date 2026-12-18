# Frihet Care — read-only contextual diagnostic contract (FRI-275)

Status: **contract + tests only.** `src/care-diagnostic.ts` is a library. It is not
registered as an MCP tool on any profile and adds no permission. It is compiled into
`dist/`, so it ships in the npm tarball and can be deep-imported (`package.json` has no
`exports` map); nothing in the package imports it. Owner of the next step (exposure, UX):
CTO UX.

Goal: explain why one case is blocked, with the user's explicit consent for exactly that
case and company, without changing anything, and keep the user's work intact.

ERP references below are Frihet-ERP at `f89a5c973e6aa388916169e47027508b39bdcf7e`
(read-only), cited as `path:line`.

## Input

| Field | Type | Rule |
|---|---|---|
| `sessionCompanyId` | `() => string \| undefined` | Live read of the session's company. Re-read before every request and before answering. Missing → stop `session_expired`. |
| `clientCompanyId` | `string` | **Integrator precondition.** The company whose API key built `client`. The public API exposes no company id (`functions/src/publicApi.ts:3586` `GET /v1/context` answers a business name and tax id, `:3629`), so the library cannot check the key itself; it only stops when this declared value differs from the session (`company_switched`). A client built with another company's key would read that company. |
| `caseRef` | `{ kind, documentId }` | `kind` ∈ `invoice_correction_blocked`, `imported_invoice_history`. `documentId` must match `^[A-Za-z0-9_-]{1,128}$`, otherwise stop `case_invalid` before any read. |
| `client.maxRetries` | `0` | **Integrator precondition.** Read from the client object passed in, not observed on the wire: a wrapper that reports `0` but re-sends underneath (for example over a default `FrihetClient`) is not detected. |
| `consent` | `() => { companyId, caseRef, status } \| undefined` | Live read. Must be `status: "granted"`, for the session company, and for exactly the same `caseRef` (kind and id). |

The client parameter is typed `Pick<IFrihetClient, "getInvoice" | "listSeries"> & { maxRetries }`
(`CARE_DIAGNOSTIC_READS`). Both methods back MCP tools advertised `readOnlyHint: true`
(`get_invoice`, `list_series`). On the wire: `GET /invoices/{id}`, `GET /series`. Nothing else.
The client must be built with `new FrihetClient(key, url, { maxRetries: 0 })`: `FrihetClient`
re-sends a 429 inside one call (`src/client.ts`, `request`), where no guard runs. Any other
`maxRetries` → stop `backend_unavailable` before any request. Given that precondition, every
request on the wire is preceded by a consent and company check.

## What the public API exposes (MEDIUM-3, review round 1)

Pinned in `src/__tests__/fixtures/care-diagnostic-exposed-fields.json`; test (f) records every
top-level field the diagnostic reads over the whole matrix and fails if one is not listed there
(nested keys, such as `items[].quantity`, are not recorded).

- `GET /v1/invoices/{id}` returns the **stored document**: `publicApi.ts:8594-8613` → `getResource`
  → `:8980` `serializeFirestore({ id: doc.id, ...data })` → `:1056` `invoiceApiFields`, which only
  rewrites `paymentUrl`. No allowlist: a field absent in the response is absent in Firestore,
  which is what the ERP rules read too. Two caveats, both handled:
  - Timestamps arrive as ISO strings (`:685`). Only `importedAt` is affected. The importer writes
    checked store a string (`apps/erp/services/dataImportService.ts:1271`, `:1408`); other writers
    were not audited. If one stored a Timestamp, the ERP issuance rule would not fire while the
    diagnostic still states "imported, no source recorded", which is true of the record.
  - A stored `id` field overrides `doc.id` (`:8980`). The diagnostic stops (`case_invalid`) unless
    the returned `id` equals the consented `documentId`.
- `GET /v1/series` is an allowlist: `{ id, name, pattern, prefix, purpose, documentFamily }`
  (`publicApi.ts:3802-3816`, from `functions/src/numberingCore.ts:1063` `summarizeWorkspaceSeries`).

Result: no rule of round 0 depended on an unexposed field, so no case shrank for that reason.

## Output (closed shape)

```ts
{
  cause: { status: "verified" | "unknown", code: CareCauseCode, explanation: { es, en } },
  availableVersion: "current" | "unknown",   // "current" = the fix is in the user's hands today
  nextSafeStep: { code: CareNextStepCode, es, en },
  humanRoute:   { code: "frihet_support", es, en },   // the only human route: every open path ends at support
  stopped?:     { reason: CareStopReason, es, en },
}
```

- Every string in the output is a copy of an entry of the static tables in
  `src/care-diagnostic.ts` (`answer`): mutating one output never changes another. No value
  from a record (notes, names, emails, addresses, line descriptions, tax ids, amounts, ids) is
  ever copied into it.
- `verified` only when the record data proves the condition. Whatever the public API
  cannot see is `unknown`, with a human route. Never a guess.
- `availableVersion` never names a release number: `current` (user can act now) or `unknown`.
  Only one row answers `current`: a draft original, which is edited without issuing anything. A
  draft that is itself a correction or a POS document is not an original and answers `unknown`.
- Copy: Spanish and English, one voice, calm, no blame; tells the user their work is safe
  and what not to do (create another draft, import again).

## Stop conditions (general help, no request after the stop)

| Condition | Detected | `stopped.reason` |
|---|---|---|
| Consent revoked or withdrawn | before every request and before answering | `consent_revoked` |
| Consent for another case | before every request | `consent_out_of_scope` |
| Company switched (session, consent or declared client company ≠ the session company at start) | before every request and before answering | `company_switched` |
| Session expired (HTTP 401) or no session company | on the read / at start | `session_expired` |
| Backend function not deployed (HTTP 404 / 405), or a client that retries | on the read / at start | `backend_unavailable` |
| Malformed case reference, or the record read is not the consented document | at start / after the read | `case_invalid` |

A stop always answers `cause: unknown / stopped`, `nextSafeStep: general_help`,
`humanRoute: frihet_support`. A consent revoked *during* the last read stops too: the
diagnosis never answers from data read under a lost consent.

Other read failures (403, 429, 5xx, network) are not stops: `cause: unknown / read_failed`,
next step from `classifyToolRecovery` (`retry_later` only when the recovery ladder says
retryable), human route `frihet_support`.

## Case 1 — `invoice_correction_blocked` (class of ERP #4534)

`documentId` = the original invoice the user wants to correct.

Server order (`functions/src/rectificativaNumberingAuthority.ts` `issueDifferenceRectificativa`, `:132`):
**activation first** (`:153` `RECTIFICATION_NOT_ACTIVATED`, Admin-only flag
`users/{uid}/featureFlags/difference_rectificative_v1`), then the correction draft's own state,
then the original (`:179-182` `RECTIFICATION_ORIGINAL_INVALID`), its nature (`:184-185`
`DOCUMENT_NATURE_UNSUPPORTED` for a simplified original, else `RECTIFICATION_ORIGINAL_NATURE_REQUIRED`),
issuer (`:197`), jurisdiction (`:199`), and the series last (`:304-308` `RECTIFICATION_SERIES_REQUIRED`).

Activation is not readable through the public API. So the diagnostic evaluates only the
conditions it can read (original → nature → series) and, for every one of them except a draft
original (no `rectificativa`, `source` not `pos`, `type` not `pos_receipt`), answers `availableVersion: unknown`, route `frihet_support`, and a next step that says
activation cannot be checked from here and is checked first. A verified finding is a condition
the server refuses on; it is never presented as the whole answer.

Mirrors:
- `apps/erp/shared/rectificativaAuthorityContract.ts:127` `hasCompleteInvoiceNatureProof`,
  condition for condition: the proof written at issuance when the checkbox "I declare this
  document is a complete invoice" is ticked.
- `apps/erp/components/invoices/RectificativaCreationDialog.tsx:249-251`: a series with
  `purpose: "rectificativa"` and `documentFamily: "complete"` is required.

## Case 2 — `imported_invoice_history` (class of ERP #2318)

`documentId` = one imported invoice.

- `apps/erp/shared/historicalImportBatchContract.ts:45` `getHistoricalImportIssuanceIssue`
  (`IMPORTED_INVOICE_PROVENANCE_UNRESOLVED`) and `:34` `HistoricalImportSourceSystem`
  (`csv | holded | google_sheets`). A `sourceSystem` outside that type is reported; an absent
  one is not (no ERP gate requires it).
- `apps/erp/lib/accounting/receivableOpenAmount.ts:321` `invoiceReceivable`, rules R1–R14 in
  order, first match wins. Before any inconsistency is reported, the rules that make a record
  *not a receivable*, or *UNKNOWN* for lack of sound input, run first:
  - not a receivable → never "inconsistent": draft / cancelled (R1), substitution `S` (R2),
    every `type: 'credit_note'` and `source: 'pos'` + `originalSaleId` (R3, `:235`), a POS
    receipt or kitchen ticket settled at the till (R3, `:275`, `POS_SETTLED_METHODS` `:144`),
    credit lines only (R5a, `:250`), negative total (R6);
  - UNKNOWN → `not_evaluable`: unconfirmed POS / kitchen settlement (R3), Payment Authority V1
    (R4), non-array items, zero-value lines with a payment cache, unsound calculation input
    (R5, `:196`: lines, document tax rate, rates, non-numeric money fields), currency invalid
    **or absent** (the workspace default is not read), a non-zero `prepayment`, deposits (R9).
  - Then the states the ERP itself cannot settle (R7, R10, R12, R13 are UNKNOWN there, R11 is
    PENDING) are what the diagnostic calls inconsistent: `invalid_paid_basis` (R7), `overpaid` (R10), `paid_by_status_amount_unrecorded` (R11),
    `reopened_with_full_paid_basis` (R12), `partial_without_paid_amount` (R13) and the
    outstanding-cache check (R14) answer `import_balance_inconsistent`, with the 1-cent
    tolerance of `apps/erp/lib/accounting/legacyPaymentSettlement.ts:37`.

Evaluation order: source identity → source system → status → balance.
Safe retry: every verified import finding answers "leave the record as it is, do not import
the file again" — a re-import would duplicate history.

## Case matrix (case × condition → output)

Pinned in `src/__tests__/care-diagnostic.test.ts`: the case rows by `MATRIX`; the
`/series`, `read_failed`, id and stop rows by the (c), (d), (e) and review-round-1 suites.

| Case | Condition (synthetic fixture) | cause | code | availableVersion | nextSafeStep | humanRoute | reads |
|---|---|---|---|---|---|---|---|
| 1 | original is a draft | verified | `original_not_eligible` | current | `review_original_invoice` | `frihet_support` | 1 |
| 1 | original is itself a correction / cancelled / a POS receipt (drafts of a correction or of a POS document included) | verified | `original_not_eligible` | unknown | `choose_issued_original_contact_support` | `frihet_support` | 1 |
| 1 | original is a simplified invoice | verified | `original_is_simplified` | unknown | `keep_draft_contact_support` | `frihet_support` | 1 |
| 1 | complete-invoice checkbox unchecked at issuance (no nature proof) | verified | `complete_invoice_declaration_missing` | unknown | `request_fiscal_review_keep_draft` | `frihet_support` | 1 |
| 1 | nature proof bound to another number | verified | `complete_invoice_declaration_missing` | unknown | `request_fiscal_review_keep_draft` | `frihet_support` | 1 |
| 1 | no correction series for complete invoices (incl. no series at all) | verified | `correction_series_missing` | unknown | `configure_series_and_contact_support` | `frihet_support` | 2 |
| 1 | everything observable OK (activation not readable) | unknown | `activation_not_observable` | unknown | `keep_draft_contact_support` | `frihet_support` | 2 |
| 1 | invoice without status | unknown | `not_evaluable` | unknown | `keep_draft_contact_support` | `frihet_support` | 1 |
| 1 | `/series` without a `data` array | unknown | `not_evaluable` | unknown | `keep_draft_contact_support` | `frihet_support` | 2 |
| 2 | `importedAt` set, no `source`, number not final | verified | `import_source_identity_missing` | unknown | `keep_record_do_not_reimport` | `frihet_support` | 1 |
| 2 | `source: historical_import`, `sourceSystem` present and unknown | verified | `import_source_system_unknown` | unknown | `keep_record_do_not_reimport` | `frihet_support` | 1 |
| 2 | status outside Frihet statuses | verified | `import_status_invalid` | unknown | `keep_record_do_not_reimport` | `frihet_support` | 1 |
| 2 | paid, amount unrecorded / overpaid / sent but fully paid / cache disagrees / negative paid basis | verified | `import_balance_inconsistent` | unknown | `keep_record_do_not_reimport` | `frihet_support` | 1 |
| 2 | credit note (`type: credit_note`), credit lines only, POS or kitchen settled at the till, POS refund by provenance, negative total, substitution `S`, consistent partial, `sourceSystem` absent, not an imported record | unknown | `no_import_finding` | unknown | `general_help` | `frihet_support` | 1 |
| 2 | POS settlement unconfirmed, Payment Authority V1, deposits, `total` missing, currency invalid or absent, non-numeric money, `prepayment` ≠ 0, tax rate missing, zero-value lines with a cache | unknown | `not_evaluable` | unknown | `keep_record_do_not_reimport` | `frihet_support` | 1 |
| any | 429 / 503 / network / non-API exception | unknown | `read_failed` | unknown | `general_help` (`retry_later` if retryable) | `frihet_support` | 1 |
| any | record id ≠ consented id | unknown | `stopped` (`case_invalid`) | unknown | `general_help` | `frihet_support` | 1 |
| any | each other stop condition above | unknown | `stopped` | unknown | `general_help` | `frihet_support` | 0–2, none after the stop |

## Proofs (tests)

| Proof | How |
|---|---|
| (a) only read calls | A real `FrihetClient` against a local `node:http` server: every request is `GET`. A spy client over the whole matrix touches exactly `CARE_DIAGNOSTIC_READS`. `registerAllTools` capture: `get_invoice` and `list_series` are `readOnlyHint: true`. |
| (b) no private data in output | Every fixture carries a marker in `notes`, `internalNotes`, `privateNotes`, `clientName`, `clientEmail`, `clientAddress`, `terms`, `items[].description`, series `name`, plus a synthetic tax id; asserted absent from every output. `sanitizeClaudeOutput(out)` is a no-op on every output. |
| (c) URL allowlist, company scope | URL allowlist `^/invoices/{consented id}$`, `^/series$`; no query string; no `admin|support|global|workspace|company|users|gestoria` segment; path-escaping ids refused with zero reads; a consent or declared client company for another company stops with zero reads; a record with another id stops. These do **not** prove the API key belongs to the session company — that is the `clientCompanyId` precondition. |
| (d) stops | One test per stop condition, asserting the reason and the exact number of requests (none after the stop), including session and consent switched together. |
| (e) unknown → human route | Every `unknown` row has `availableVersion: unknown` and a human route; every Case 1 row except the draft original has `availableVersion: unknown`, route support and, when it leads to issuing, the activation caveat. |
| (f) exposed fields | Every top-level invoice and series field read across the matrix is in the exposed-fields fixture (ERP path:line + SHA). |
| retries | A client with `maxRetries ≠ 0` is refused with zero requests; with `maxRetries: 0`, a 429 is one request, no wait, `read_failed`. |

## Deliberately excluded

- **Tool registration / profile exposure.** No profile, descriptor or permission changes.
- **The activation flag itself.** Admin-only in the ERP; not readable through the public
  API. Reported as `unknown`, never as the cause, and named in every next step that leads to
  issuing a correction.
- **Issuer, jurisdiction, payment state of the correction draft, registered totals, credit
  balance** (other `RECTIFICATION_*` refusals). They need profile or VeriFactu data this
  contract does not read. When everything readable is fine the answer is
  `unknown / activation_not_observable`; when a readable condition fails, it is reported as
  verified with `availableVersion: unknown` and the support route, because these gates may
  refuse too.
- **Recomputing the gross from invoice lines.** Case 2 compares against the stored `total`;
  the ERP recomputes it with the invoice engine (`legacyPaymentSettlement.ts:185`). Inputs
  are R5-sound by then, but a stored total that disagrees with its lines is not detected.
- **Batch-level import diagnosis** (`historicalImportBatches` is Admin-only) and scanning
  other records: one case = one document.
- **Distinguishing "route not deployed" from "document not found" on 404.** Both stop with
  `backend_unavailable`; the copy says "not available right now", not "not deployed".
- **Any write or repair.** The diagnostic never changes data and sends one request per read.
