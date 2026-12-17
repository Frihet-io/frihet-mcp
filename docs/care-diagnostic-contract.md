# Frihet Care — read-only contextual diagnostic contract (FRI-275)

Status: **contract + tests only.** `src/care-diagnostic.ts` is a library. It is not
registered as an MCP tool on any profile, adds no permission and changes no approved
surface. Owner of the next step (exposure, UX): CTO UX.

Goal: explain why one case is blocked, with the user's explicit consent for exactly that
case and company, without changing anything, and keep the user's work intact.

## Input

| Field | Type | Rule |
|---|---|---|
| `sessionCompanyId` | `() => string \| undefined` | Live read of the session's company. Re-read before every data read and before answering. Missing → stop `session_expired`. |
| `caseRef` | `{ kind, documentId }` | `kind` ∈ `invoice_correction_blocked`, `imported_invoice_history`. `documentId` must match `^[A-Za-z0-9_-]{1,128}$`, otherwise stop `case_invalid` before any read. |
| `consent` | `() => { companyId, caseRef, status } \| undefined` | Live read. Must be `status: "granted"`, for the session company, and for exactly the same `caseRef` (kind and id). |

The client parameter is typed `Pick<IFrihetClient, "getInvoice" | "listSeries">`
(`CARE_DIAGNOSTIC_READS`). Both back MCP tools advertised `readOnlyHint: true`
(`get_invoice`, `list_series`). On the wire: `GET /invoices/{id}`, `GET /series`. Nothing else.

## Output (closed shape)

```ts
{
  cause: { status: "verified" | "unknown", code: CareCauseCode, explanation: { es, en } },
  availableVersion: "current" | "unknown",   // "current" = the fix is in the user's hands today
  nextSafeStep: { code: CareNextStepCode, es, en },
  humanRoute:   { code: "workspace_admin" | "frihet_support", es, en },
  stopped?:     { reason: CareStopReason, es, en },
}
```

- Every string in the output comes from the static tables in `src/care-diagnostic.ts`. No
  value from a record (notes, names, tax ids, amounts, ids) is ever copied into it.
- `verified` only when the record data proves the condition. Whatever the public API
  cannot see is `unknown`, with a human route. Never a guess.
- `availableVersion` never names a release number. No fix in this contract ships in a
  release, so the value is `current` (user can act now) or `unknown`.
- Copy: Spanish and English, one voice, calm, no blame; tells the user their work is safe
  and what not to do (create another draft, import again).

## Stop conditions (general help, no data read after the stop)

| Condition | Detected | `stopped.reason` |
|---|---|---|
| Consent revoked or withdrawn | before every read and before answering | `consent_revoked` |
| Consent for another case | before the first read | `consent_out_of_scope` |
| Company switched mid-diagnosis (session ≠ consent company, or changed since start) | before every read and before answering | `company_switched` |
| Session expired (HTTP 401) or no session company | on the read / at start | `session_expired` |
| Backend function not deployed (HTTP 404 / 405) | on the read | `backend_unavailable` |
| Malformed case reference | at start | `case_invalid` |

A stop always answers `cause: unknown / stopped`, `nextSafeStep: general_help`,
`humanRoute: frihet_support`. A consent revoked *during* the last read stops too: the
diagnosis never answers from data read under a lost consent.

Other read failures (403, 5xx, network) are not stops: `cause: unknown / read_failed`,
next step from `classifyToolRecovery` (`retry_later` only when the recovery ladder says
retryable), human route `frihet_support`.

## Case 1 — `invoice_correction_blocked` (class of ERP #4534)

`documentId` = the original invoice the user wants to correct. Modelled from Frihet-ERP
`origin/main`:

- `functions/src/rectificativaNumberingAuthority.ts` `issueDifferenceRectificativa`:
  `RECTIFICATION_NOT_ACTIVATED` (Admin-only flag `users/{uid}/featureFlags/difference_rectificative_v1`,
  granted by nobody in the product), `RECTIFICATION_ORIGINAL_INVALID`,
  `RECTIFICATION_ORIGINAL_NATURE_REQUIRED`.
- `apps/erp/shared/rectificativaAuthorityContract.ts` `hasCompleteInvoiceNatureProof`: the
  proof written at issuance when the checkbox "I declare this document is a complete
  invoice" is ticked. Mirrored condition-for-condition in the library.
- `apps/erp/components/invoices/RectificativaCreationDialog.tsx`: a series with
  `purpose: "rectificativa"` and `documentFamily: "complete"` is required.

Evaluation order: eligibility → nature proof → series → (activation, unobservable).

## Case 2 — `imported_invoice_history` (class of ERP #2318)

`documentId` = one imported invoice. Modelled from Frihet-ERP `origin/main`:

- `apps/erp/shared/historicalImportBatchContract.ts` `getHistoricalImportIssuanceIssue`
  (`IMPORTED_INVOICE_PROVENANCE_UNRESOLVED`) and `HistoricalImportSourceSystem`
  (`csv | holded | google_sheets`).
- `apps/erp/lib/accounting/receivableOpenAmount.ts` `invoiceReceivable`: status set and the
  balance rules `invalid_paid_basis`, `overpaid`, `paid_by_status_amount_unrecorded`,
  `reopened_with_full_paid_basis`, `partial_without_paid_amount`, `cacheDisagrees`, with
  the 1-cent tolerance of `legacyPaymentSettlement.ts`. Records the ERP does not treat as
  receivables (draft, cancelled, substitution `S`, negative total) are never "inconsistent";
  records it cannot classify (Payment Authority V1, deposits, amount paid below prepayment)
  are `not_evaluable`.

Evaluation order: source identity → source system → status → balance.
Safe retry: every verified import finding answers "leave the record as it is, do not import
the file again" — a re-import would duplicate history.

## Case matrix (case × condition → output)

Pinned in `src/__tests__/care-diagnostic.test.ts`: the case rows by `MATRIX`; the
`/series`, `read_failed` and stop rows by the (d) and (e) suites.

| Case | Condition (synthetic fixture) | cause | code | availableVersion | nextSafeStep | humanRoute | reads |
|---|---|---|---|---|---|---|---|
| 1 | original is a draft | verified | `original_not_eligible` | current | `review_original_invoice` | `frihet_support` | 1 |
| 1 | original is itself a correction | verified | `original_not_eligible` | current | `review_original_invoice` | `frihet_support` | 1 |
| 1 | complete-invoice checkbox unchecked at issuance (no nature proof) | verified | `complete_invoice_declaration_missing` | unknown | `request_fiscal_review_keep_draft` | `frihet_support` | 1 |
| 1 | nature proof bound to another number | verified | `complete_invoice_declaration_missing` | unknown | `request_fiscal_review_keep_draft` | `frihet_support` | 1 |
| 1 | no correction series for complete invoices | verified | `correction_series_missing` | current | `configure_correction_series` | `workspace_admin` | 2 |
| 1 | everything observable OK (activation not readable) | unknown | `activation_not_observable` | unknown | `keep_draft_contact_support` | `frihet_support` | 2 |
| 1 | invoice without status | unknown | `not_evaluable` | unknown | `keep_draft_contact_support` | `frihet_support` | 1 |
| 1 | `/series` without a `data` array | unknown | `not_evaluable` | unknown | `keep_draft_contact_support` | `frihet_support` | 2 |
| 2 | `importedAt` set, no `source`, number not final | verified | `import_source_identity_missing` | unknown | `keep_record_do_not_reimport` | `frihet_support` | 1 |
| 2 | `source: historical_import`, unknown `sourceSystem` | verified | `import_source_system_unknown` | unknown | `keep_record_do_not_reimport` | `frihet_support` | 1 |
| 2 | status outside Frihet statuses | verified | `import_status_invalid` | unknown | `keep_record_do_not_reimport` | `frihet_support` | 1 |
| 2 | paid, amount unrecorded | verified | `import_balance_inconsistent` | unknown | `keep_record_do_not_reimport` | `frihet_support` | 1 |
| 2 | overpaid | verified | `import_balance_inconsistent` | unknown | `keep_record_do_not_reimport` | `frihet_support` | 1 |
| 2 | sent but fully paid | verified | `import_balance_inconsistent` | unknown | `keep_record_do_not_reimport` | `frihet_support` | 1 |
| 2 | outstanding cache disagrees | verified | `import_balance_inconsistent` | unknown | `keep_record_do_not_reimport` | `frihet_support` | 1 |
| 2 | negative paid basis | verified | `import_balance_inconsistent` | unknown | `keep_record_do_not_reimport` | `frihet_support` | 1 |
| 2 | imported credit note (negative `total`) | unknown | `no_import_finding` | unknown | `general_help` | `frihet_support` | 1 |
| 2 | substitution correction (`rectificativa.tipo: S`) | unknown | `no_import_finding` | unknown | `general_help` | `frihet_support` | 1 |
| 2 | Payment Authority V1 record | unknown | `not_evaluable` | unknown | `keep_record_do_not_reimport` | `frihet_support` | 1 |
| 2 | deposit settlements present | unknown | `not_evaluable` | unknown | `keep_record_do_not_reimport` | `frihet_support` | 1 |
| 2 | consistent partial payment | unknown | `no_import_finding` | unknown | `general_help` | `frihet_support` | 1 |
| 2 | `total` missing | unknown | `not_evaluable` | unknown | `keep_record_do_not_reimport` | `frihet_support` | 1 |
| 2 | not an imported record | unknown | `no_import_finding` | unknown | `general_help` | `frihet_support` | 1 |
| any | 503 / network / non-API exception | unknown | `read_failed` | unknown | `general_help` (`retry_later` if retryable) | `frihet_support` | 1 |
| any | each stop condition above | unknown | `stopped` | unknown | `general_help` | `frihet_support` | 0–2, none after the stop |

## Proofs (tests)

| Proof | How |
|---|---|
| (a) only read calls | A real `FrihetClient` against a local `node:http` server: every request is `GET`. A spy client over the whole matrix touches exactly `CARE_DIAGNOSTIC_READS`. `registerAllTools` capture: `get_invoice` and `list_series` are `readOnlyHint: true`. |
| (b) no private notes in output | Every fixture carries a marker in `notes`, `internalNotes`, `privateNotes`, `clientName`, series `name`, plus a synthetic tax id; asserted absent from every output. `sanitizeClaudeOutput(out)` is a no-op on every output. |
| (c) no admin/support/global endpoint, no cross-company read | URL allowlist `^/invoices/{consented id}$`, `^/series$`; no query string; no `admin|support|global|workspace|company|users|gestoria` segment; path-escaping ids refused with zero reads; consent for another company stops with zero reads. |
| (d) stops | One test per stop condition, asserting the reason and the exact number of requests (none after the stop). |
| (e) unknown → human route | Every `unknown` row has `availableVersion: unknown` and a human route; the unobservable activation is never reported as verified. |

## Deliberately excluded

- **Tool registration / profile exposure.** No profile, descriptor or permission changes.
- **The activation flag itself.** Admin-only in the ERP; not readable through the public
  API. The contract reports it as `unknown`, never as the cause.
- **Issuer jurisdiction, payment state of the correction draft, registered totals, credit
  balance** (other `RECTIFICATION_*` refusals). They need profile or VeriFactu data this
  contract does not read; if they are the cause, the answer is `unknown`.
- **Recomputing the gross from invoice lines.** Case 2 compares against the stored `total`;
  the ERP's `invoiceReceivable` recomputes it with the invoice engine. A stored total that
  disagrees with its lines is out of scope, and so are the ERP's POS-till (R3) and line-level
  input (R5) rules.
- **Batch-level import diagnosis** (`historicalImportBatches` is Admin-only) and scanning
  other records: one case = one document.
- **Distinguishing "route not deployed" from "document not found" on 404.** Both stop with
  `backend_unavailable`; the copy says "not available right now", not "not deployed".
- **Any write, retry or repair.** The diagnostic never changes data and never retries.
