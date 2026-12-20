import assert from "node:assert/strict";
import { describe, test } from "node:test";

import {
  BATCH_BILLING_AUTHORITY_BOUNDARY,
  DEFAULT_MIN_OCR_CONFIDENCE,
  ERP_CTO_CONTRACT_MATRIX_106,
  OAUTH_KEY_LIFECYCLE_CONTRACT,
  QUOTE_CONVERSION_ENDPOINT_CONTRACT,
  applyBatchItemOutcome,
  assertDelegatedInvoicePayloadHasNoServerFiscalOverrides,
  buildBatchItemIdempotencyKey,
  buildReceiptDuplicateDetectionKey,
  classifyQuoteConvertApiError,
  computeSlidingRenewalExpiry,
  createBatchRecoveryTracker,
  evaluateProgressiveOAuthCoordination,
  evaluateQuoteAtomicCasPrecondition,
  getPendingBatchRecoveryItems,
  oauthCandidateProvisionRequestSchema,
  oauthCandidateProvisionResponseSchema,
  oauthRevokeRequestSchema,
  oauthSlidingRenewRequestSchema,
  oauthSlidingRenewResponseSchema,
  quoteConvertRequestBodySchema,
  quoteConvertSuccessSchema,
  validateReceiptOcrProvenance,
} from "../platform-106/erp-contract-coordination.js";
import {
  FRIHET_READ_FIRST_SCOPE,
  FRIHET_READ_FIRST_SCOPES,
  FRIHET_WRITE_STEP_UP_SCOPE,
  QUOTE_ATOMIC_CAS_ERP_GATE,
} from "../platform-106/progressive-oauth-and-demo.js";

describe("Platform 1.0.6 ERP CTO Contract Coordination", () => {
  describe("(a) Atomic Quote CAS & Conversion Coordination", () => {
    test("matches live POST /api/v1/quotes/:id/convert strict empty body and response contract", () => {
      assert.equal(QUOTE_CONVERSION_ENDPOINT_CONTRACT.method, "POST");
      assert.equal(QUOTE_CONVERSION_ENDPOINT_CONTRACT.pathTemplate, "/api/v1/quotes/:id/convert");
      assert.equal(QUOTE_CONVERSION_ENDPOINT_CONTRACT.erpSourceEvidence, "Frihet backend source: quote conversion handler");
      assert.equal(QUOTE_CONVERSION_ENDPOINT_CONTRACT.requestBodyStrictEmpty, true);
      assert.equal(quoteConvertRequestBodySchema.safeParse({}).success, true);
      assert.equal(quoteConvertRequestBodySchema.safeParse({ extra: true }).success, false);

      assert.equal(
        quoteConvertSuccessSchema.safeParse({
          success: true,
          quoteId: "quo_123",
          invoiceId: "inv_456",
          outcome: "created",
        }).success,
        true,
      );
      assert.equal(
        quoteConvertSuccessSchema.safeParse({
          success: false,
          quoteId: "quo_123",
          invoiceId: "inv_456",
          outcome: "created",
        }).success,
        false,
      );
    });

    test("keeps update_draft_quote gated until the backend deploys assertQuotePreconditions and evaluates CAS semantics", () => {
      assert.equal(QUOTE_ATOMIC_CAS_ERP_GATE.gated, true);
      const gated = evaluateQuoteAtomicCasPrecondition(
        {
          quoteId: "quo_1",
          operation: "update_draft_quote",
          ifStatus: "draft",
          ifUpdatedAt: "2026-07-15T10:00:00.000Z",
        },
        {
          id: "quo_1",
          status: "draft",
          updatedAt: "2026-07-15T10:00:00.000Z",
        },
      );
      assert.equal(gated.allowed, false);
      if (!gated.allowed) {
        assert.equal(gated.httpStatus, 409);
        assert.equal(gated.code, "ERP_QUOTE_CAS_NOT_DEPLOYED");
        assert.equal(gated.missingErpGuard, "assertQuotePreconditions");
        assert.equal(gated.message, "update_draft_quote is gated until the Frihet API enforces status preconditions for quotes.");
      }

      // Post-ERP-deploy simulation checks status + exact updatedAt CAS
      const allowedDraft = evaluateQuoteAtomicCasPrecondition(
        {
          quoteId: "quo_1",
          operation: "update_draft_quote",
          ifStatus: "draft",
          ifUpdatedAt: "2026-07-15T10:00:00.000Z",
        },
        {
          id: "quo_1",
          status: "draft",
          updatedAt: "2026-07-15T10:00:00.000Z",
        },
        { erpAssertQuotePreconditionsDeployed: true },
      );
      assert.equal(allowedDraft.allowed, true);

      const staleDraft = evaluateQuoteAtomicCasPrecondition(
        {
          quoteId: "quo_1",
          operation: "update_draft_quote",
          ifStatus: "draft",
          ifUpdatedAt: "2026-07-15T09:00:00.000Z",
        },
        {
          id: "quo_1",
          status: "draft",
          updatedAt: "2026-07-15T10:00:00.000Z",
        },
        { erpAssertQuotePreconditionsDeployed: true },
      );
      assert.equal(staleDraft.allowed, false);
      if (!staleDraft.allowed) {
        assert.equal(staleDraft.httpStatus, 409);
        assert.equal(staleDraft.code, "QUOTE_REVISION_PRECONDITION_FAILED");
      }
    });

    test("convert_quote enforces 409 QUOTE_NOT_ACCEPTED, stale updatedAt, and idempotent converted replay", () => {
      const nonAccepted = evaluateQuoteAtomicCasPrecondition(
        { quoteId: "quo_sent", operation: "convert_quote" },
        { id: "quo_sent", status: "sent", updatedAt: "2026-07-15T10:00:00.000Z" },
      );
      assert.equal(nonAccepted.allowed, false);
      if (!nonAccepted.allowed) {
        assert.equal(nonAccepted.httpStatus, 409);
        assert.equal(nonAccepted.code, "QUOTE_NOT_ACCEPTED");
        assert.equal(nonAccepted.retryable, false);
      }

      const staleConvert = evaluateQuoteAtomicCasPrecondition(
        { quoteId: "quo_acc", operation: "convert_quote", ifUpdatedAt: "2026-07-14T10:00:00.000Z" },
        { id: "quo_acc", status: "accepted", updatedAt: "2026-07-15T10:00:00.000Z" },
      );
      assert.equal(staleConvert.allowed, false);
      if (!staleConvert.allowed) {
        assert.equal(staleConvert.httpStatus, 409);
        assert.equal(staleConvert.code, "QUOTE_REVISION_PRECONDITION_FAILED");
      }

      const readyConvert = evaluateQuoteAtomicCasPrecondition(
        { quoteId: "quo_acc", operation: "convert_quote", ifUpdatedAt: "2026-07-15T10:00:00.000Z" },
        { id: "quo_acc", status: "accepted", updatedAt: "2026-07-15T10:00:00.000Z" },
      );
      assert.deepEqual(readyConvert, {
        allowed: true,
        mode: "convert_via_endpoint",
        endpoint: "/api/v1/quotes/quo_acc/convert",
        requestBody: {},
      });

      const alreadyConverted = evaluateQuoteAtomicCasPrecondition(
        { quoteId: "quo_conv", operation: "convert_quote" },
        { id: "quo_conv", status: "converted", convertedInvoiceId: "inv_999" },
      );
      assert.deepEqual(alreadyConverted, {
        allowed: true,
        mode: "already_converted_idempotent",
        endpoint: "/api/v1/quotes/quo_conv/convert",
        requestBody: {},
        invoiceId: "inv_999",
      });

      const classified409 = classifyQuoteConvertApiError(409, "QUOTE_NOT_ACCEPTED");
      assert.equal(classified409.retryable, false);
      assert.equal(classified409.code, "QUOTE_NOT_ACCEPTED");
    });
  });

  describe("(b) Batch Billing Delegation & Partial-Batch Recovery", () => {
    test("keeps fiscal math and document numbering authoritative in the Frihet API", () => {
      assert.equal(BATCH_BILLING_AUTHORITY_BOUNDARY.endpoint, "POST /api/v1/invoices");
      assert.equal(BATCH_BILLING_AUTHORITY_BOUNDARY.idempotencyHeader, "Idempotency-Key");
      assert.equal(BATCH_BILLING_AUTHORITY_BOUNDARY.authoritativeMathOwner, "Frihet API");
      assert.equal(BATCH_BILLING_AUTHORITY_BOUNDARY.authoritativeNumberingOwner, "Frihet API");
      assert.equal(BATCH_BILLING_AUTHORITY_BOUNDARY.mcpComputesLocalTotals, false);
      assert.equal(BATCH_BILLING_AUTHORITY_BOUNDARY.mcpAssignsDocumentNumbers, false);

      assert.deepEqual(
        assertDelegatedInvoicePayloadHasNoServerFiscalOverrides({
          clientId: "cli_1",
          status: "draft",
          items: [{ description: "Retainer", quantity: 1, unitPrice: 500 }],
        }),
        { valid: true },
      );

      const badOverride = assertDelegatedInvoicePayloadHasNoServerFiscalOverrides({
        clientId: "cli_1",
        documentNumber: "F-2026-999",
        verifactuHash: "forged",
      });
      assert.equal(badOverride.valid, false);
      if (!badOverride.valid) {
        assert.deepEqual(badOverride.forbiddenFields, ["documentNumber", "verifactuHash"]);
      }
    });

    test("tracks partial-batch outcomes and preserves per-item idempotency keys on recovery", () => {
      assert.equal(buildBatchItemIdempotencyKey("batch-2026-07-01", 0), "batch-2026-07-01-item-0");
      assert.throws(() => buildBatchItemIdempotencyKey("bad", 0));
      assert.throws(() => buildBatchItemIdempotencyKey("batch-2026-07-01", 10));

      let state = createBatchRecoveryTracker({
        targetMonth: "2026-07",
        batchId: "batch-2026-07-01",
        selections: [
          { mode: "clone_invoice", sourceInvoiceId: "inv_1" },
          { mode: "convert_quote", quoteId: "quo_1" },
          { mode: "custom_items", clientId: "cli_3" },
        ],
        confirm: true,
      });

      assert.equal(state.items.length, 3);
      assert.equal(getPendingBatchRecoveryItems(state).length, 3);

      state = applyBatchItemOutcome(state, {
        index: 0,
        status: "created_draft",
        invoiceId: "inv_new_0",
        message: "Created draft",
      });
      state = applyBatchItemOutcome(state, {
        index: 1,
        status: "failed_recoverable",
        message: "Transient 503",
      });
      state = applyBatchItemOutcome(state, {
        index: 2,
        status: "skipped_already_billed",
        message: "Already billed in 2026-07",
      });

      assert.deepEqual(getPendingBatchRecoveryItems(state), [
        { index: 1, retryIdempotencyKey: "batch-2026-07-01-item-1" },
      ]);

      // Retry item 1 with preserved Idempotency-Key
      state = applyBatchItemOutcome(state, {
        index: 1,
        status: "created_draft",
        invoiceId: "inv_new_1",
        message: "Recovered on retry",
      });
      assert.deepEqual(getPendingBatchRecoveryItems(state), []);
      assert.equal(state.items[1]?.attempts, 2);
      assert.equal(state.items[1]?.invoiceId, "inv_new_1");
    });
  });

  describe("(c) Receipt / PDF OCR Provenance Contract", () => {
    const validSha = "a".repeat(64);
    const validFileParam = {
      download_url: "https://files.oaiusercontent.com/receipts/staging.pdf?sig=abc",
      file_id: "file_01OCR",
      mime_type: "application/pdf",
      file_name: "staging-july.pdf",
    };

    test("validates high-confidence receipt provenance, deterministic duplicate key, and withholding hint", () => {
      const expectedDupKey = buildReceiptDuplicateDetectionKey({
        sourceSha256: validSha,
        vendorNameHint: "Proveedor Cloud SL",
        extractedTotal: 149.0,
        extractedDate: "2026-07-13",
      });

      const res = validateReceiptOcrProvenance({
        fileParam: validFileParam,
        attachmentId: "att_106_01",
        sourceSha256: validSha.toUpperCase(),
        ocrConfidence: 0.94,
        extractedTotal: 149.0,
        currency: "eur",
        extractedDate: "2026-07-13",
        vendorNameHint: "Proveedor Cloud SL",
        duplicateDetectionKey: expectedDupKey,
        taxWithholdingHint: {
          vatRateHint: 21,
          vatAmountHint: 25.86,
          irpfWithholdingRateHint: null,
          irpfWithholdingAmountHint: null,
          authoritativeSource: "ocr_hint_pending_erp_validation",
        },
      });

      assert.equal(res.valid, true);
      if (res.valid) {
        assert.equal(res.requiresManualVerification, false);
        assert.equal(res.currency, "EUR");
        assert.equal(res.sourceSha256, validSha);
        assert.equal(res.duplicateDetectionKey, expectedDupKey);
        assert.equal(res.recommendedIdempotencyKey, `ocr-${validSha.slice(0, 16)}-14900`);
        assert.equal(res.taxWithholdingHint?.authoritativeSource, "ocr_hint_pending_erp_validation");
      }
    });

    test("flags low OCR confidence for manual verification and rejects bad URLs, hashes, or mismatched keys", () => {
      const lowConf = validateReceiptOcrProvenance({
        fileParam: validFileParam,
        attachmentId: "att_106_02",
        sourceSha256: validSha,
        ocrConfidence: DEFAULT_MIN_OCR_CONFIDENCE - 0.15,
        extractedTotal: 42.5,
        currency: "EUR",
        extractedDate: null,
        vendorNameHint: null,
      });
      assert.equal(lowConf.valid, true);
      if (lowConf.valid) {
        assert.equal(lowConf.requiresManualVerification, true);
      }

      const unsafeUrl = validateReceiptOcrProvenance({
        fileParam: { ...validFileParam, download_url: "https://127.0.0.1/receipt.pdf" },
        attachmentId: "att_106_03",
        sourceSha256: validSha,
        ocrConfidence: 0.9,
        extractedTotal: 10,
        currency: "EUR",
        extractedDate: "2026-07-13",
        vendorNameHint: "Test",
      });
      assert.equal(unsafeUrl.valid, false);

      const badHash = validateReceiptOcrProvenance({
        fileParam: validFileParam,
        attachmentId: "att_106_04",
        sourceSha256: "not-sha256",
        ocrConfidence: 0.9,
        extractedTotal: 10,
        currency: "EUR",
        extractedDate: "2026-07-13",
        vendorNameHint: "Test",
      });
      assert.equal(badHash.valid, false);

      const dupMismatch = validateReceiptOcrProvenance({
        fileParam: validFileParam,
        attachmentId: "att_106_05",
        sourceSha256: validSha,
        ocrConfidence: 0.9,
        extractedTotal: 10,
        currency: "EUR",
        extractedDate: "2026-07-13",
        vendorNameHint: "Test",
        duplicateDetectionKey: "sha:wrong",
      });
      assert.equal(dupMismatch.valid, false);
      if (!dupMismatch.valid) {
        assert.equal(dupMismatch.reason, "duplicateDetectionKey_mismatch");
      }
    });
  });

  describe("(d) Progressive SEP-2350 OAuth Coordination (aligned with oauthApiKey.ts)", () => {
    const validKeyId = "AbCdEfGhIjKlMnOpQrSt";
    const resourceMetadataUrl = "https://mcp.frihet.io/.well-known/oauth-protected-resource/mcp";

    test("validates oauthApiKey.ts candidate provisioning, sliding renewal, and revocation schemas", () => {
      assert.equal(OAUTH_KEY_LIFECYCLE_CONTRACT.erpSourceEvidence, "Frihet backend source: OAuth API-key provisioning contract");
      assert.equal(OAUTH_KEY_LIFECYCLE_CONTRACT.readFirstScope, FRIHET_READ_FIRST_SCOPE);
      assert.equal(OAUTH_KEY_LIFECYCLE_CONTRACT.writeStepUpScope, FRIHET_WRITE_STEP_UP_SCOPE);
      assert.equal(OAUTH_KEY_LIFECYCLE_CONTRACT.candidateLifetimeDays, 30);
      assert.equal(OAUTH_KEY_LIFECYCLE_CONTRACT.renewAbsoluteCapDays, 365);
      assert.equal(OAUTH_KEY_LIFECYCLE_CONTRACT.deleteResponseIsIndependentProof, false);

      assert.equal(
        oauthCandidateProvisionRequestSchema.safeParse({
          uid: "user_123",
          correlationId: "corr-abc-123",
        }).success,
        true,
      );
      assert.equal(
        oauthCandidateProvisionRequestSchema.safeParse({
          uid: "user_123",
          correlationId: "corr-abc-123",
          profile: "openai",
        }).success,
        false,
      );

      assert.equal(
        oauthCandidateProvisionResponseSchema.safeParse({
          apiKey: "fri_test_key_value",
          keyId: validKeyId,
          expiresAt: "2026-08-14T10:00:00.000Z",
        }).success,
        true,
      );
      assert.equal(
        oauthSlidingRenewRequestSchema.safeParse({ keyId: validKeyId, uid: "user_123" }).success,
        true,
      );
      assert.equal(
        oauthSlidingRenewResponseSchema.safeParse({
          keyId: validKeyId,
          expiresAt: "2026-08-20T10:00:00.000Z",
        }).success,
        true,
      );

      assert.equal(
        oauthRevokeRequestSchema.safeParse({
          mode: "recoveryIntent",
          uid: "user_123",
          correlationId: "corr-1",
          operation: "recover-cleanup",
          runId: "gh12345a67",
          identityEmail: "qa@example.com",
        }).success,
        true,
      );
    });

    test("computes exact sliding renewal max(old, min(now + 30d, createdAt + 365d))", () => {
      const normalRenew = computeSlidingRenewalExpiry({
        createdAtIso: "2026-07-01T00:00:00.000Z",
        currentExpiresAtIso: "2026-07-31T00:00:00.000Z",
        nowIso: "2026-07-25T00:00:00.000Z",
      });
      assert.equal(normalRenew.nextExpiresAtIso, "2026-08-24T00:00:00.000Z");
      assert.equal(normalRenew.cappedAtAbsoluteMax, false);
      assert.equal(normalRenew.expiredBeforeRenewal, false);

      // Near 365-day absolute cap
      const cappedRenew = computeSlidingRenewalExpiry({
        createdAtIso: "2026-01-01T00:00:00.000Z",
        currentExpiresAtIso: "2026-12-20T00:00:00.000Z",
        nowIso: "2026-12-15T00:00:00.000Z",
      });
      assert.equal(cappedRenew.nextExpiresAtIso, "2027-01-01T00:00:00.000Z");
      assert.equal(cappedRenew.cappedAtAbsoluteMax, true);
    });

    test("coordinates read-first step-up challenge, renewal recommendation, and revoked/expired 401 fail-closed", () => {
      const readNearExpiry = evaluateProgressiveOAuthCoordination({
        grantedScopes: FRIHET_READ_FIRST_SCOPES,
        toolName: "list_invoices",
        annotations: { readOnlyHint: true },
        resourceMetadataUrl,
        keyState: {
          keyId: validKeyId,
          uid: "user_123",
          correlationId: "corr-1",
          revoked: false,
          createdAtIso: "2026-07-01T00:00:00.000Z",
          expiresAtIso: "2026-07-18T00:00:00.000Z",
          nowIso: "2026-07-15T00:00:00.000Z",
        },
      });
      assert.equal(readNearExpiry.allowed, true);
      if (readNearExpiry.allowed) {
        assert.equal(readNearExpiry.scopeDecision.scope, "frihet:workspace.read");
        assert.equal(readNearExpiry.renewalRecommended, true);
        assert.deepEqual(readNearExpiry.suggestedRenewRequest, {
          keyId: validKeyId,
          uid: "user_123",
        });
      }

      const writeStepUpNeeded = evaluateProgressiveOAuthCoordination({
        grantedScopes: FRIHET_READ_FIRST_SCOPES,
        toolName: "create_invoice",
        annotations: { readOnlyHint: false },
        resourceMetadataUrl,
        keyState: {
          keyId: validKeyId,
          uid: "user_123",
          correlationId: "corr-1",
          revoked: false,
          createdAtIso: "2026-07-01T00:00:00.000Z",
          expiresAtIso: "2026-07-31T00:00:00.000Z",
          nowIso: "2026-07-15T00:00:00.000Z",
        },
      });
      assert.equal(writeStepUpNeeded.allowed, false);
      if (!writeStepUpNeeded.allowed) {
        assert.equal(writeStepUpNeeded.httpStatus, 403);
        assert.equal(writeStepUpNeeded.error, "insufficient_scope");
        assert.equal(writeStepUpNeeded.scopeDecision?.requiredScope, "frihet:workspace.manage");
        assert.equal(writeStepUpNeeded.reauthRequired, false);
      }

      const revokedKey = evaluateProgressiveOAuthCoordination({
        grantedScopes: ["openid", "email", FRIHET_WRITE_STEP_UP_SCOPE],
        toolName: "list_invoices",
        annotations: { readOnlyHint: true },
        resourceMetadataUrl,
        keyState: {
          keyId: validKeyId,
          uid: "user_123",
          correlationId: "corr-1",
          revoked: true,
          createdAtIso: "2026-07-01T00:00:00.000Z",
          expiresAtIso: "2026-07-31T00:00:00.000Z",
          nowIso: "2026-07-15T00:00:00.000Z",
        },
      });
      assert.equal(revokedKey.allowed, false);
      if (!revokedKey.allowed) {
        assert.equal(revokedKey.httpStatus, 401);
        assert.equal(revokedKey.error, "invalid_token");
        assert.equal(revokedKey.reauthRequired, true);
      }
    });

    test("ERP_CTO_CONTRACT_MATRIX_106 enumerates all 4 contracts", () => {
      assert.equal(ERP_CTO_CONTRACT_MATRIX_106.length, 4);
      assert.equal(
        ERP_CTO_CONTRACT_MATRIX_106.find((c) => c.id === "progressive_sep2350_oauth")?.erpSurface,
        "OAuth API-key provisioning ({ uid, correlationId }, PATCH renew, DELETE revoke)",
      );
      assert.deepEqual(
        ERP_CTO_CONTRACT_MATRIX_106.map((c) => c.id),
        [
          "quote_atomic_cas",
          "batch_billing_delegation",
          "receipt_ocr_provenance",
          "progressive_sep2350_oauth",
        ],
      );
    });
  });
});
