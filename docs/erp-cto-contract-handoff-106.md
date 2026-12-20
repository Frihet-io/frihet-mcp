# ERP CTO Contract Handoff — Platform 1.0.6

Canonical contract coordination between `frihet-mcp` and the backend repository for Platform 1.0.6, implemented in [`src/platform-106/erp-contract-coordination.ts`](../src/platform-106/erp-contract-coordination.ts) alongside [`src/platform-106/progressive-oauth-and-demo.ts`](../src/platform-106/progressive-oauth-and-demo.ts).

## Design Boundary

`frihet-mcp` never duplicates tax calculation, VeriFactu hash chains, or document numbering engines. The backend repository remains the sole authority for fiscal math, numbering series, quote acceptance transitions, expense persistence, and OAuth API-key lifecycle.

## 1. Atomic Quote CAS & Accepted-Quote Conversion

- **Live ERP conversion endpoint**: `POST /api/v1/quotes/:id/convert` (the backend repository's `functions/src/publicApi.ts:7765-7814`).
  - Request body schema: `quoteConvertBodySchema = z.object({}).strict()` (empty strict object).
  - Success responses: `201` (`outcome: "created"`) or `200` idempotent replay (`{ success: true, quoteId, invoiceId, outcome }`).
  - Conflict/precondition errors:
    - `409 QUOTE_NOT_ACCEPTED` when quote status is not `"accepted"` (`"Only an accepted quote can be converted"`).
    - `422 QUOTE_CONVERSION_PRECONDITION_FAILED` for other failed-precondition states.
    - `404 QUOTE_NOT_FOUND`, `400 INVALID_QUOTE_ID` / `INVALID_ARGUMENT`, `403 FORBIDDEN`.
- **Requested ERP guard for draft quote edits**: `assertQuotePreconditions`.
  - the backend repository's `functions/src/publicApi.ts:11228-11321` (`assertInvoicePreconditions`) and `11397` currently enforce `ifStatus` and `ifUpdatedAt` only on `resource === "invoices"`.
  - `QUOTE_ATOMIC_CAS_ERP_GATE` keeps `update_draft_quote` gated (`gated: true`) until the backend repository deploys `assertQuotePreconditions` for `resource === "quotes"` (`QUOTE_STATUS_PRECONDITION_FAILED` / `QUOTE_REVISION_PRECONDITION_FAILED`, HTTP `409`).
- **MCP coordination helpers**:
  - `quoteConvertRequestBodySchema`, `quoteConvertSuccessSchema`, `quoteCasPreconditionSchema`
  - `evaluateQuoteAtomicCasPrecondition(precondition, snapshot, options)`
  - `classifyQuoteConvertApiError(httpStatus, code)`

## 2. Batch Billing Delegation & Partial-Batch Recovery

- **Delegated ERP endpoint**: `POST /api/v1/invoices` with `Idempotency-Key` header (max 10 items per batch).
- **Authority split**:
  - `authoritativeMathOwner`: `"Frihet API"` (`mcpComputesLocalTotals: false`).
  - `authoritativeNumberingOwner`: `"Frihet API"` (`mcpAssignsDocumentNumbers: false`).
  - Outbound delegation payloads are checked via `assertDelegatedInvoicePayloadHasNoServerFiscalOverrides`, rejecting caller-supplied `documentNumber`, `invoiceNumber`, `verifactuHash`, `hashChain`, or `issuerFiscalZone`.
- **Deterministic per-item keys & recovery**:
  - `buildBatchItemIdempotencyKey(batchId, index)` derives `${batchId}-item-${index}` (validated against `/^[A-Za-z0-9._:-]{8,64}$/u`).
  - `createBatchRecoveryTracker`, `applyBatchItemOutcome`, and `getPendingBatchRecoveryItems` track per-item states (`pending`, `created_draft`, `skipped_already_billed`, `skipped_already_converted`, `refused_missing_data`, `blocked_closed_period`, `failed_recoverable`) so retrying with the same `batchId` replays only pending or recoverably failed items without creating duplicate drafts.

## 3. Receipt / PDF OCR Provenance Contract

- **Host file descriptor (`openai/fileParams`)**: validated locally via `validateOpenAiFileDescriptor` against `OPENAI_FILE_PARAM_JSON_SCHEMA` (`download_url`, `file_id`, optional `mime_type` in `image/jpeg | image/png | image/webp | image/heic | application/pdf`, optional `file_name`, `additionalProperties: false`) rejecting non-HTTPS, credentials-in-URL, and private/loopback hostnames.
- **Provenance fields**:
  - `attachmentId`: host/upload attachment identifier.
  - `sourceSha256`: 64-char lowercase hex digest of the binary document.
  - `ocrConfidence`: `[0, 1]` score; values below `DEFAULT_MIN_OCR_CONFIDENCE` (`0.7`) set `requiresManualVerification: true` without fabricating missing figures.
  - `extractedTotal` & `currency`: explicit extracted amount (> 0) and ISO 4217 currency.
  - `duplicateDetectionKey`: deterministic canonical key `buildReceiptDuplicateDetectionKey` (`sha:<prefix>|v:<vendor>|c:<cents>|d:<date>`), plus deterministic `recommendedIdempotencyKey` (`ocr-<sha16>-<cents>`).
  - `taxWithholdingHint`: optional `{ vatRateHint, vatAmountHint, irpfWithholdingRateHint, irpfWithholdingAmountHint, authoritativeSource: "ocr_hint_pending_erp_validation" }` — explicitly marked as non-authoritative until validated by the backend repository.

## 4. Progressive SEP-2350 OAuth Coordination

- **Read-first vs step-up scopes**:
  - `FRIHET_READ_FIRST_SCOPE = "frihet:workspace.read"` (with `FRIHET_READ_FIRST_SCOPES = ["openid", "email", "frihet:workspace.read"]`).
  - `FRIHET_WRITE_STEP_UP_SCOPE = "frihet:workspace.manage"` (fail-closed for any tool without `readOnlyHint: true`).
  - `evaluateStepUpAuthorization` emits an `HTTP 403` `insufficient_scope` challenge requesting only the single missing scope while preserving client-side union semantics.
- **Alignment with the backend repository's `functions/src/oauthApiKey.ts:46-100`**:
  - Candidate provisioning request: `{ uid, correlationId }` -> `{ apiKey, keyId, expiresAt }` (30-day candidate lifetime, 20-char `keyId`).
  - Sliding renewal (`PATCH`): `{ keyId, uid }` -> `{ expiresAt, keyId }` computing `max(old, min(now + 30d, createdAt + 365d))` via `computeSlidingRenewalExpiry`.
  - Revocation (`DELETE`): supports `keyId`, `correlationId`, and `recoveryIntent` (`operation: "recover-cleanup"`, `runId`, `identityEmail`) modes; `deleteResponseIsIndependentProof: false`, verified via live probe `GET /api/v1/permissions/me` (`200` active -> `401` revoked) or `correlation-tombstone-plus-zero-active-keys`.
  - `evaluateProgressiveOAuthCoordination` rejects revoked or expired keys with `401 invalid_token` (`reauthRequired: true`), enforces SEP-2350 scopes (`403 insufficient_scope`), and flags `renewalRecommended` with a validated `PATCH` payload when remaining lifetime enters the renewal window.
