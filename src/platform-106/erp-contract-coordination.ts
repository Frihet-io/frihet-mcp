/**
 * Platform 1.0.6 ERP CTO Contract Coordination (pure TypeScript, zero network/fetch calls).
 *
 * Formalizes schemas, Zod preconditions, and thin coordination helpers for the 4
 * cross-repo ERP <-> MCP contracts while keeping fiscal math, tax rates, hash
 * chains, and document numbering strictly authoritative inside Frihet-ERP:
 *
 * (a) Atomic Quote CAS (`assertQuotePreconditions` requested vs live
 *     `POST /api/v1/quotes/:id/convert` returning `409 QUOTE_NOT_ACCEPTED` / stale `updatedAt`).
 * (b) Batch billing delegation (`POST /api/v1/invoices` with `Idempotency-Key` +
 *     partial-batch recovery state tracking without local tax/numbering logic).
 * (c) Receipt/PDF OCR provenance (`openai/fileParams`, `attachmentId`,
 *     `sourceSha256`, `ocrConfidence`, duplicate detection key, explicit
 *     `extractedTotal`, and non-authoritative tax withholding hint).
 * (d) Progressive SEP-2350 OAuth coordination (`FRIHET_READ_FIRST_SCOPE` vs
 *     `FRIHET_WRITE_STEP_UP_SCOPE` aligned with `oauthApiKey.ts` `{ uid, correlationId }`,
 *     sliding renewal, and tombstone-verified revocation).
 */

import { z } from "zod/v4";
import {
  FRIHET_READ_FIRST_SCOPE,
  FRIHET_READ_FIRST_SCOPES,
  FRIHET_WRITE_STEP_UP_SCOPE,
  QUOTE_ATOMIC_CAS_ERP_GATE,
  evaluateStepUpAuthorization,
  validateOpenAiFileDescriptor,
  type OpenAiFileDescriptor,
  type OperationScopeAnnotations,
  type StepUpAuthorizationDecision,
} from "./progressive-oauth-and-demo.js";

// ---------------------------------------------------------------------------
// (a) Atomic Quote CAS & Conversion Coordination
// ---------------------------------------------------------------------------

export const QUOTE_STATUS_VALUES = [
  "draft",
  "sent",
  "accepted",
  "rejected",
  "expired",
  "converted",
] as const;

export const QUOTE_CONVERSION_ENDPOINT_CONTRACT = Object.freeze({
  method: "POST" as const,
  pathTemplate: "/api/v1/quotes/:id/convert" as const,
  erpSourceEvidence: "The Frihet API quote conversion endpoint, POST /api/v1/quotes/:id/convert, as deployed" as const,
  requestBodyStrictEmpty: true as const,
  successStatuses: Object.freeze([200, 201] as const),
  conflictCodes: Object.freeze(["QUOTE_NOT_ACCEPTED"] as const),
  preconditionErrorCodes: Object.freeze(["QUOTE_CONVERSION_PRECONDITION_FAILED"] as const),
  authoritativeOwner: "Frihet-ERP" as const,
});

export const quoteConvertRequestBodySchema = z.object({}).strict();

export const quoteConvertSuccessSchema = z
  .object({
    success: z.literal(true),
    quoteId: z.string().trim().min(1),
    invoiceId: z.string().trim().min(1),
    outcome: z.string().trim().min(1),
  })
  .strict();

export const quoteCasPreconditionSchema = z
  .object({
    quoteId: z.string().trim().min(1).max(128),
    operation: z.enum(["update_draft_quote", "convert_quote"]),
    ifStatus: z.enum(QUOTE_STATUS_VALUES).optional(),
    ifUpdatedAt: z.string().trim().min(1).max(64).optional(),
  })
  .strict();

export type QuoteCasPreconditionInput = z.infer<typeof quoteCasPreconditionSchema>;

export interface QuoteSnapshotForCas {
  readonly id: string;
  readonly status?: string | null;
  readonly updatedAt?: string | null;
  readonly convertedInvoiceId?: string | null;
}

export type QuoteCasEvaluationResult =
  | {
      readonly allowed: true;
      readonly mode: "convert_via_endpoint" | "already_converted_idempotent" | "update_draft_quote";
      readonly endpoint: string;
      readonly requestBody: Record<string, never>;
      readonly invoiceId?: string;
    }
  | {
      readonly allowed: false;
      readonly httpStatus: 409 | 422;
      readonly code:
        | "ERP_QUOTE_CAS_NOT_DEPLOYED"
        | "QUOTE_NOT_ACCEPTED"
        | "QUOTE_STATUS_PRECONDITION_FAILED"
        | "QUOTE_REVISION_PRECONDITION_FAILED";
      readonly message: string;
      readonly retryable: false;
      readonly missingErpGuard?: string;
      readonly erpSourceEvidence?: string;
    };

/**
 * Evaluate client-side / coordination preconditions for quote update or conversion.
 *
 * - `update_draft_quote` stays fail-closed while `QUOTE_ATOMIC_CAS_ERP_GATE.gated`
 *   is true unless `erpAssertQuotePreconditionsDeployed: true` is explicitly passed
 *   after the ERP side ships `assertQuotePreconditions`.
 * - `convert_quote` mirrors `POST /api/v1/quotes/:id/convert`: requires
 *   `status === "accepted"` (409 `QUOTE_NOT_ACCEPTED` otherwise), honors optional
 *   exact-token `ifUpdatedAt`, and treats an existing `convertedInvoiceId` /
 *   `status === "converted"` as an idempotent already-converted outcome.
 */
export function evaluateQuoteAtomicCasPrecondition(
  rawPrecondition: QuoteCasPreconditionInput,
  snapshot: QuoteSnapshotForCas,
  options?: { readonly erpAssertQuotePreconditionsDeployed?: boolean },
): QuoteCasEvaluationResult {
  const parsed = quoteCasPreconditionSchema.parse(rawPrecondition);
  const actualStatus = typeof snapshot.status === "string" ? snapshot.status.trim() : null;
  const actualUpdatedAt =
    typeof snapshot.updatedAt === "string" && snapshot.updatedAt.trim().length > 0
      ? snapshot.updatedAt.trim()
      : null;

  if (parsed.operation === "update_draft_quote") {
    const guardDeployed =
      options?.erpAssertQuotePreconditionsDeployed === true || !QUOTE_ATOMIC_CAS_ERP_GATE.gated;
    if (!guardDeployed) {
      return {
        allowed: false,
        httpStatus: 409,
        code: "ERP_QUOTE_CAS_NOT_DEPLOYED",
        message:
          "update_draft_quote is gated until Frihet-ERP deploys assertQuotePreconditions on resource === 'quotes'.",
        retryable: false,
        missingErpGuard: QUOTE_ATOMIC_CAS_ERP_GATE.missingErpGuard,
        erpSourceEvidence: QUOTE_ATOMIC_CAS_ERP_GATE.erpSourceEvidence,
      };
    }
    const expectedStatus = parsed.ifStatus ?? "draft";
    if (actualStatus !== expectedStatus) {
      return {
        allowed: false,
        httpStatus: 409,
        code: "QUOTE_STATUS_PRECONDITION_FAILED",
        message: `Quote status precondition failed: expected '${expectedStatus}', found '${actualStatus ?? "unknown"}'.`,
        retryable: false,
      };
    }
    if (parsed.ifUpdatedAt !== undefined && actualUpdatedAt !== parsed.ifUpdatedAt) {
      return {
        allowed: false,
        httpStatus: 409,
        code: "QUOTE_REVISION_PRECONDITION_FAILED",
        message: "Quote revision precondition failed: updatedAt does not match ifUpdatedAt.",
        retryable: false,
      };
    }
    return {
      allowed: true,
      mode: "update_draft_quote",
      endpoint: `/api/v1/quotes/${encodeURIComponent(parsed.quoteId)}`,
      requestBody: {},
    };
  }

  // convert_quote coordination against POST /api/v1/quotes/:id/convert
  if (parsed.ifUpdatedAt !== undefined && actualUpdatedAt !== parsed.ifUpdatedAt) {
    return {
      allowed: false,
      httpStatus: 409,
      code: "QUOTE_REVISION_PRECONDITION_FAILED",
      message: "Quote conversion blocked: stale updatedAt token detected before POST /api/v1/quotes/:id/convert.",
      retryable: false,
    };
  }

  const convertedInvoiceId =
    typeof snapshot.convertedInvoiceId === "string" && snapshot.convertedInvoiceId.trim().length > 0
      ? snapshot.convertedInvoiceId.trim()
      : undefined;
  if (actualStatus === "converted" || convertedInvoiceId !== undefined) {
    return {
      allowed: true,
      mode: "already_converted_idempotent",
      endpoint: `/api/v1/quotes/${encodeURIComponent(parsed.quoteId)}/convert`,
      requestBody: {},
      ...(convertedInvoiceId ? { invoiceId: convertedInvoiceId } : {}),
    };
  }

  if (actualStatus !== "accepted") {
    return {
      allowed: false,
      httpStatus: 409,
      code: "QUOTE_NOT_ACCEPTED",
      message: "Only an accepted quote can be converted.",
      retryable: false,
    };
  }

  return {
    allowed: true,
    mode: "convert_via_endpoint",
    endpoint: `/api/v1/quotes/${encodeURIComponent(parsed.quoteId)}/convert`,
    requestBody: quoteConvertRequestBodySchema.parse({}),
  };
}

export interface QuoteConvertApiErrorClassification {
  readonly code: string;
  readonly httpStatus: number;
  readonly retryable: boolean;
  readonly remediation: string;
}

export function classifyQuoteConvertApiError(
  httpStatus: number,
  code?: string,
): QuoteConvertApiErrorClassification {
  const normalizedCode = (code ?? "").trim().toUpperCase();
  if (httpStatus === 409 || normalizedCode === "QUOTE_NOT_ACCEPTED") {
    return {
      code: normalizedCode || "QUOTE_NOT_ACCEPTED",
      httpStatus: 409,
      retryable: false,
      remediation: "Read the quote with get_quote and confirm status is 'accepted' before converting.",
    };
  }
  if (httpStatus === 422 || normalizedCode === "QUOTE_CONVERSION_PRECONDITION_FAILED") {
    return {
      code: normalizedCode || "QUOTE_CONVERSION_PRECONDITION_FAILED",
      httpStatus: 422,
      retryable: false,
      remediation: "Inspect quote line items, client link, and currency in get_quote before retrying conversion.",
    };
  }
  if (httpStatus === 404 || normalizedCode === "QUOTE_NOT_FOUND") {
    return {
      code: normalizedCode || "QUOTE_NOT_FOUND",
      httpStatus: 404,
      retryable: false,
      remediation: "Verify the quote ID with list_quotes.",
    };
  }
  if (httpStatus === 403 || normalizedCode === "FORBIDDEN") {
    return {
      code: normalizedCode || "FORBIDDEN",
      httpStatus: 403,
      retryable: false,
      remediation: "Ensure the active OAuth grant or API key includes workspace write permissions.",
    };
  }
  return {
    code: normalizedCode || "QUOTE_CONVERT_ERROR",
    httpStatus,
    retryable: httpStatus >= 500 || httpStatus === 429,
    remediation: "Inspect get_quote and list_invoices before retrying to avoid duplicate drafts.",
  };
}

// ---------------------------------------------------------------------------
// (b) Batch Billing Delegation & Partial-Batch Recovery State Tracking
// ---------------------------------------------------------------------------

export const IDEMPOTENCY_KEY_REGEX = /^[A-Za-z0-9._:-]{8,64}$/u;
export const BATCH_ID_REGEX = /^[A-Za-z0-9._:-]{8,40}$/u;
export const CALENDAR_MONTH_REGEX = /^(\d{4})-(0[1-9]|1[0-2])$/u;

export const BATCH_BILLING_AUTHORITY_BOUNDARY = Object.freeze({
  endpoint: "POST /api/v1/invoices" as const,
  idempotencyHeader: "Idempotency-Key" as const,
  maxSelectionsPerBatch: 10 as const,
  authoritativeMathOwner: "Frihet-ERP" as const,
  authoritativeNumberingOwner: "Frihet-ERP" as const,
  mcpComputesLocalTotals: false as const,
  mcpAssignsDocumentNumbers: false as const,
});

export const SERVER_OWNED_FISCAL_FIELDS = Object.freeze([
  "documentNumber",
  "invoiceNumber",
  "verifactuHash",
  "hashChain",
  "issuerFiscalZone",
] as const);

export const batchItemOutcomeStatusSchema = z.enum([
  "pending",
  "created_draft",
  "skipped_already_billed",
  "skipped_already_converted",
  "refused_missing_data",
  "blocked_closed_period",
  "failed_recoverable",
]);

export type BatchItemOutcomeStatus = z.infer<typeof batchItemOutcomeStatusSchema>;

export const batchSelectionPreconditionSchema = z
  .object({
    mode: z.enum(["clone_invoice", "convert_quote", "custom_items"]),
    clientId: z.string().trim().min(1).max(128).optional(),
    sourceInvoiceId: z.string().trim().min(1).max(128).optional(),
    quoteId: z.string().trim().min(1).max(128).optional(),
    allowDuplicateClientDraft: z.boolean().optional(),
  })
  .strict();

export const batchBillingDelegationSchema = z
  .object({
    targetMonth: z.string().regex(CALENDAR_MONTH_REGEX, "Use YYYY-MM format"),
    batchId: z.string().trim().regex(BATCH_ID_REGEX, "Use 8-40 safe batch characters"),
    selections: z.array(batchSelectionPreconditionSchema).min(1).max(10),
    confirm: z.literal(true),
  })
  .strict();

export interface BatchItemRecoveryRecord {
  readonly index: number;
  readonly mode: "clone_invoice" | "convert_quote" | "custom_items";
  readonly retryIdempotencyKey: string;
  readonly status: BatchItemOutcomeStatus;
  readonly invoiceId: string | null;
  readonly attempts: number;
  readonly lastMessage: string | null;
}

export interface BatchRecoveryTrackerState {
  readonly batchId: string;
  readonly targetMonth: string;
  readonly authoritativeMathOwner: "Frihet-ERP";
  readonly authoritativeNumberingOwner: "Frihet-ERP";
  readonly items: readonly BatchItemRecoveryRecord[];
}

/**
 * Derive a deterministic per-item `Idempotency-Key` safe for `POST /api/v1/invoices`.
 */
export function buildBatchItemIdempotencyKey(batchId: string, index: number): string {
  const normalizedBatch = batchId.trim();
  if (!BATCH_ID_REGEX.test(normalizedBatch)) {
    throw new Error("Invalid batchId for idempotency key derivation");
  }
  if (!Number.isInteger(index) || index < 0 || index >= BATCH_BILLING_AUTHORITY_BOUNDARY.maxSelectionsPerBatch) {
    throw new Error("Batch item index must be an integer between 0 and 9");
  }
  const key = `${normalizedBatch}-item-${index}`.slice(0, 64);
  if (!IDEMPOTENCY_KEY_REGEX.test(key)) {
    throw new Error("Derived idempotency key failed format validation");
  }
  return key;
}

/**
 * Initialize a partial-batch recovery tracker before delegating items to `POST /api/v1/invoices`.
 */
export function createBatchRecoveryTracker(
  input: z.infer<typeof batchBillingDelegationSchema>,
): BatchRecoveryTrackerState {
  const parsed = batchBillingDelegationSchema.parse(input);
  return {
    batchId: parsed.batchId,
    targetMonth: parsed.targetMonth,
    authoritativeMathOwner: "Frihet-ERP",
    authoritativeNumberingOwner: "Frihet-ERP",
    items: parsed.selections.map((sel, index) => ({
      index,
      mode: sel.mode,
      retryIdempotencyKey: buildBatchItemIdempotencyKey(parsed.batchId, index),
      status: "pending",
      invoiceId: null,
      attempts: 0,
      lastMessage: null,
    })),
  };
}

/**
 * Record an ERP outcome for a single batch item without mutating prior tracker state.
 */
export function applyBatchItemOutcome(
  state: BatchRecoveryTrackerState,
  update: {
    readonly index: number;
    readonly status: Exclude<BatchItemOutcomeStatus, "pending">;
    readonly invoiceId?: string | null;
    readonly message?: string | null;
  },
): BatchRecoveryTrackerState {
  const validatedStatus = batchItemOutcomeStatusSchema.parse(update.status);
  return {
    ...state,
    items: state.items.map((item) =>
      item.index === update.index
        ? {
            ...item,
            status: validatedStatus,
            invoiceId: update.invoiceId ?? item.invoiceId,
            attempts: item.attempts + 1,
            lastMessage: update.message ?? item.lastMessage,
          }
        : item,
    ),
  };
}

/**
 * Return only items eligible for partial-batch recovery (`pending` or `failed_recoverable`)
 * along with their preserved `Idempotency-Key`.
 */
export function getPendingBatchRecoveryItems(
  state: BatchRecoveryTrackerState,
): ReadonlyArray<{ readonly index: number; readonly retryIdempotencyKey: string }> {
  return state.items
    .filter((item) => item.status === "pending" || item.status === "failed_recoverable")
    .map((item) => ({
      index: item.index,
      retryIdempotencyKey: item.retryIdempotencyKey,
    }));
}

/**
 * Ensure an outbound `POST /api/v1/invoices` delegation payload never supplies
 * server-owned fiscal numbering, hash chain, or issuer jurisdiction fields.
 */
export function assertDelegatedInvoicePayloadHasNoServerFiscalOverrides(
  payload: Record<string, unknown>,
): { readonly valid: true } | { readonly valid: false; readonly forbiddenFields: readonly string[] } {
  const forbiddenFields = SERVER_OWNED_FISCAL_FIELDS.filter(
    (field) => field in payload && payload[field] !== undefined,
  );
  if (forbiddenFields.length > 0) {
    return { valid: false, forbiddenFields };
  }
  return { valid: true };
}

// ---------------------------------------------------------------------------
// (c) Receipt / PDF OCR Provenance Contract
// ---------------------------------------------------------------------------

export const SHA256_HEX_REGEX = /^[a-f0-9]{64}$/u;
export const DEFAULT_MIN_OCR_CONFIDENCE = 0.7 as const;

export const receiptTaxWithholdingHintSchema = z
  .object({
    vatRateHint: z.number().finite().min(0).max(100).nullable(),
    vatAmountHint: z.number().finite().min(0).nullable(),
    irpfWithholdingRateHint: z.number().finite().min(0).max(100).nullable(),
    irpfWithholdingAmountHint: z.number().finite().min(0).nullable(),
    authoritativeSource: z.literal("ocr_hint_pending_erp_validation"),
  })
  .strict();

export const receiptOcrProvenanceInputSchema = z
  .object({
    fileParam: z.unknown(),
    attachmentId: z.string().trim().min(1).max(128),
    sourceSha256: z.string().trim().toLowerCase().regex(SHA256_HEX_REGEX, "sourceSha256 must be 64 lowercase hex chars"),
    ocrConfidence: z.number().finite().min(0).max(1),
    extractedTotal: z.number().finite().positive().max(10_000_000),
    currency: z.string().trim().toUpperCase().regex(/^[A-Z]{3}$/u, "Use ISO 4217 3-letter currency"),
    extractedDate: z.string().regex(/^\d{4}-\d{2}-\d{2}$/u).nullable(),
    vendorNameHint: z.string().trim().min(1).max(200).nullable(),
    duplicateDetectionKey: z.string().trim().min(1).max(160).optional(),
    taxWithholdingHint: receiptTaxWithholdingHintSchema.optional(),
  })
  .strict();

export type ReceiptOcrProvenanceInput = z.infer<typeof receiptOcrProvenanceInputSchema>;

export interface ValidatedReceiptOcrProvenance {
  readonly valid: true;
  readonly fileDescriptor: OpenAiFileDescriptor;
  readonly fileOrigin: string;
  readonly attachmentId: string;
  readonly sourceSha256: string;
  readonly ocrConfidence: number;
  readonly requiresManualVerification: boolean;
  readonly extractedTotal: number;
  readonly currency: string;
  readonly extractedDate: string | null;
  readonly vendorNameHint: string | null;
  readonly duplicateDetectionKey: string;
  readonly recommendedIdempotencyKey: string;
  readonly taxWithholdingHint: z.infer<typeof receiptTaxWithholdingHintSchema> | null;
}

export interface InvalidReceiptOcrProvenance {
  readonly valid: false;
  readonly reason: string;
}

/**
 * Derive a deterministic duplicate-detection key combining the binary SHA-256
 * prefix, normalized vendor label, total in minor units, and extracted date.
 */
export function buildReceiptDuplicateDetectionKey(params: {
  readonly sourceSha256: string;
  readonly vendorNameHint?: string | null;
  readonly extractedTotal: number;
  readonly extractedDate?: string | null;
}): string {
  const shaPrefix = params.sourceSha256.trim().toLowerCase().slice(0, 16);
  const vendorSlug = (params.vendorNameHint ?? "unknown")
    .trim()
    .toLowerCase()
    .replace(/[^a-z0-9]+/gu, "-")
    .replace(/^-|-$/gu, "")
    .slice(0, 32) || "unknown";
  const cents = Math.round(params.extractedTotal * 100);
  const datePart = params.extractedDate ?? "undated";
  return `sha:${shaPrefix}|v:${vendorSlug}|c:${cents}|d:${datePart}`.slice(0, 160);
}

/**
 * Validate `openai/fileParams` together with receipt OCR provenance metadata.
 * Rejects unsafe URLs/MIME types and flags low-confidence extractions without
 * inventing missing totals or overriding ERP tax authority.
 */
export function validateReceiptOcrProvenance(
  raw: unknown,
  options?: { readonly minConfidence?: number },
): ValidatedReceiptOcrProvenance | InvalidReceiptOcrProvenance {
  const parsed = receiptOcrProvenanceInputSchema.safeParse(raw);
  if (!parsed.success) {
    const firstIssue = parsed.error.issues[0];
    return {
      valid: false,
      reason: firstIssue ? `${firstIssue.path.join(".") || "input"}:${firstIssue.message}` : "invalid_provenance_input",
    };
  }

  const data = parsed.data;
  const fileCheck = validateOpenAiFileDescriptor(data.fileParam);
  if (!fileCheck.valid) {
    return { valid: false, reason: `fileParam:${fileCheck.reason}` };
  }

  const minConfidence = options?.minConfidence ?? DEFAULT_MIN_OCR_CONFIDENCE;
  const canonicalDupKey = buildReceiptDuplicateDetectionKey({
    sourceSha256: data.sourceSha256,
    vendorNameHint: data.vendorNameHint,
    extractedTotal: data.extractedTotal,
    extractedDate: data.extractedDate,
  });

  if (data.duplicateDetectionKey !== undefined && data.duplicateDetectionKey !== canonicalDupKey) {
    return {
      valid: false,
      reason: "duplicateDetectionKey_mismatch",
    };
  }

  const recommendedIdempotencyKey = `ocr-${data.sourceSha256.slice(0, 16)}-${Math.round(data.extractedTotal * 100)}`.slice(0, 64);

  return {
    valid: true,
    fileDescriptor: fileCheck.descriptor,
    fileOrigin: fileCheck.origin,
    attachmentId: data.attachmentId,
    sourceSha256: data.sourceSha256,
    ocrConfidence: data.ocrConfidence,
    requiresManualVerification: data.ocrConfidence < minConfidence,
    extractedTotal: data.extractedTotal,
    currency: data.currency,
    extractedDate: data.extractedDate,
    vendorNameHint: data.vendorNameHint,
    duplicateDetectionKey: canonicalDupKey,
    recommendedIdempotencyKey,
    taxWithholdingHint: data.taxWithholdingHint ?? null,
  };
}

// ---------------------------------------------------------------------------
// (d) Progressive SEP-2350 OAuth Coordination (aligned with oauthApiKey.ts)
// ---------------------------------------------------------------------------

const SAFE_FIREBASE_UID_REGEX = /^[^/\0]{1,128}$/u;
const KEY_ID_REGEX = /^[A-Za-z0-9]{20}$/u;
const RECOVERY_RUN_ID_REGEX = /^gh[1-9][0-9]*a[1-9][0-9]*$/u;

export const OAUTH_KEY_LIFECYCLE_CONTRACT = Object.freeze({
  contractVersion: "2026-12-01" as const,
  erpSourceEvidence: "The Frihet API OAuth API-key lifecycle endpoints (issue, renew, revoke), as deployed" as const,
  readFirstScope: FRIHET_READ_FIRST_SCOPE,
  writeStepUpScope: FRIHET_WRITE_STEP_UP_SCOPE,
  readFirstScopes: FRIHET_READ_FIRST_SCOPES,
  candidateRequestKeys: Object.freeze(["correlationId", "uid"] as const),
  responseKeys: Object.freeze(["apiKey", "expiresAt", "keyId"] as const),
  candidateLifetimeDays: 30 as const,
  renewMethod: "PATCH" as const,
  renewRequestKeys: Object.freeze(["keyId", "uid"] as const),
  renewResponseKeys: Object.freeze(["expiresAt", "keyId"] as const),
  renewSlidingDays: 30 as const,
  renewAbsoluteCapDays: 365 as const,
  revokeMethod: "DELETE" as const,
  deleteResponseIsIndependentProof: false as const,
  liveCanaryProbePath: "/api/v1/permissions/me" as const,
  expectedActiveStatus: 200 as const,
  expectedRevokedStatus: 401 as const,
  crashRecoveryEvidence: "correlation-tombstone-plus-zero-active-keys" as const,
});

export const safeFirebaseUidSchema = z
  .string()
  .refine(
    (v) => SAFE_FIREBASE_UID_REGEX.test(v) && v !== "." && v !== "..",
    "Invalid Firebase UID",
  );

export const oauthCandidateProvisionRequestSchema = z
  .object({
    uid: safeFirebaseUidSchema,
    correlationId: z.string().trim().min(1).max(128),
  })
  .strict();

export const oauthCandidateProvisionResponseSchema = z
  .object({
    apiKey: z.string().min(1),
    keyId: z.string().regex(KEY_ID_REGEX),
    expiresAt: z.iso.datetime(),
  })
  .strict();

export const oauthSlidingRenewRequestSchema = z
  .object({
    keyId: z.string().regex(KEY_ID_REGEX),
    uid: safeFirebaseUidSchema,
  })
  .strict();

export const oauthSlidingRenewResponseSchema = z
  .object({
    expiresAt: z.iso.datetime(),
    keyId: z.string().regex(KEY_ID_REGEX),
  })
  .strict();

export const oauthRevokeRequestSchema = z.discriminatedUnion("mode", [
  z
    .object({
      mode: z.literal("keyId"),
      uid: safeFirebaseUidSchema,
      keyId: z.string().regex(KEY_ID_REGEX),
    })
    .strict(),
  z
    .object({
      mode: z.literal("correlationId"),
      uid: safeFirebaseUidSchema,
      correlationId: z.string().trim().min(1).max(128),
    })
    .strict(),
  z
    .object({
      mode: z.literal("recoveryIntent"),
      uid: safeFirebaseUidSchema,
      correlationId: z.string().trim().min(1).max(128),
      operation: z.literal("recover-cleanup"),
      runId: z.string().regex(RECOVERY_RUN_ID_REGEX),
      identityEmail: z.email(),
    })
    .strict(),
]);

export interface SlidingRenewalComputation {
  readonly nextExpiresAtIso: string;
  readonly cappedAtAbsoluteMax: boolean;
  readonly expiredBeforeRenewal: boolean;
}

/**
 * Mirror `Frihet-ERP/functions/src/oauthApiKey.ts` sliding expiry rule:
 * `max(old, min(now + 30d, createdAt + 365d))`.
 */
export function computeSlidingRenewalExpiry(params: {
  readonly createdAtIso: string;
  readonly currentExpiresAtIso: string;
  readonly nowIso: string;
}): SlidingRenewalComputation {
  const createdMs = Date.parse(params.createdAtIso);
  const currentMs = Date.parse(params.currentExpiresAtIso);
  const nowMs = Date.parse(params.nowIso);
  if (!Number.isFinite(createdMs) || !Number.isFinite(currentMs) || !Number.isFinite(nowMs)) {
    throw new Error("Invalid ISO timestamp for sliding renewal computation");
  }

  const dayMs = 86_400_000;
  const slidingMs = nowMs + OAUTH_KEY_LIFECYCLE_CONTRACT.renewSlidingDays * dayMs;
  const absoluteCapMs = createdMs + OAUTH_KEY_LIFECYCLE_CONTRACT.renewAbsoluteCapDays * dayMs;
  const boundedMs = Math.min(slidingMs, absoluteCapMs);
  const nextMs = Math.max(currentMs, boundedMs);

  return {
    nextExpiresAtIso: new Date(nextMs).toISOString(),
    cappedAtAbsoluteMax: slidingMs >= absoluteCapMs,
    expiredBeforeRenewal: nowMs > currentMs,
  };
}

export interface ProgressiveOAuthCoordinationInput {
  readonly grantedScopes: readonly string[];
  readonly toolName: string;
  readonly annotations: OperationScopeAnnotations;
  readonly resourceMetadataUrl: string;
  readonly keyState: {
    readonly keyId: string;
    readonly uid: string;
    readonly correlationId: string;
    readonly revoked: boolean;
    readonly createdAtIso: string;
    readonly expiresAtIso: string;
    readonly nowIso: string;
    readonly renewThresholdDays?: number;
  };
}

export type ProgressiveOAuthCoordinationDecision =
  | {
      readonly allowed: true;
      readonly scopeDecision: Extract<StepUpAuthorizationDecision, { readonly allowed: true }>;
      readonly renewalRecommended: boolean;
      readonly suggestedRenewRequest: z.infer<typeof oauthSlidingRenewRequestSchema> | null;
    }
  | {
      readonly allowed: false;
      readonly httpStatus: 401 | 403;
      readonly error: "invalid_token" | "insufficient_scope";
      readonly scopeDecision: Extract<StepUpAuthorizationDecision, { readonly allowed: false }> | null;
      readonly reauthRequired: boolean;
    };

/**
 * Coordinate SEP-2350 step-up scope authorization with `oauthApiKey.ts` bound key
 * lifecycle (revocation, expiry, and sliding renewal readiness).
 */
export function evaluateProgressiveOAuthCoordination(
  input: ProgressiveOAuthCoordinationInput,
): ProgressiveOAuthCoordinationDecision {
  safeFirebaseUidSchema.parse(input.keyState.uid);
  const nowMs = Date.parse(input.keyState.nowIso);
  const expiresMs = Date.parse(input.keyState.expiresAtIso);
  if (!Number.isFinite(nowMs) || !Number.isFinite(expiresMs)) {
    throw new Error("Invalid ISO timestamp in keyState");
  }

  if (input.keyState.revoked || nowMs >= expiresMs) {
    return {
      allowed: false,
      httpStatus: 401,
      error: "invalid_token",
      scopeDecision: null,
      reauthRequired: true,
    };
  }

  const scopeDecision = evaluateStepUpAuthorization({
    grantedScopes: input.grantedScopes,
    toolName: input.toolName,
    annotations: input.annotations,
    resourceMetadataUrl: input.resourceMetadataUrl,
  });

  if (!scopeDecision.allowed) {
    return {
      allowed: false,
      httpStatus: 403,
      error: "insufficient_scope",
      scopeDecision,
      reauthRequired: false,
    };
  }

  const thresholdDays = input.keyState.renewThresholdDays ?? 7;
  const remainingMs = expiresMs - nowMs;
  const renewalRecommended = remainingMs <= thresholdDays * 86_400_000;

  return {
    allowed: true,
    scopeDecision,
    renewalRecommended,
    suggestedRenewRequest:
      renewalRecommended && KEY_ID_REGEX.test(input.keyState.keyId)
        ? { keyId: input.keyState.keyId, uid: input.keyState.uid }
        : null,
  };
}

// ---------------------------------------------------------------------------
// Unified 1.0.6 ERP CTO Contract Readiness Matrix
// ---------------------------------------------------------------------------

export const ERP_CTO_CONTRACT_MATRIX_106 = Object.freeze([
  Object.freeze({
    id: "quote_atomic_cas" as const,
    title: "Atomic Quote CAS & Accepted-Quote Conversion",
    erpSurface: "POST /api/v1/quotes/:id/convert + requested assertQuotePreconditions",
    mcpOwner: "src/platform-106/erp-contract-coordination.ts",
    status: QUOTE_ATOMIC_CAS_ERP_GATE.gated ? ("partially_gated" as const) : ("ready" as const),
    liveConvertVerified: true,
    updateDraftQuoteGated: QUOTE_ATOMIC_CAS_ERP_GATE.gated,
  }),
  Object.freeze({
    id: "batch_billing_delegation" as const,
    title: "Batch Billing Delegation & Partial-Batch Recovery",
    erpSurface: "POST /api/v1/invoices (Idempotency-Key)",
    mcpOwner: "src/platform-106/erp-contract-coordination.ts",
    status: "ready" as const,
    authoritativeMathOwner: "Frihet-ERP" as const,
    authoritativeNumberingOwner: "Frihet-ERP" as const,
  }),
  Object.freeze({
    id: "receipt_ocr_provenance" as const,
    title: "Receipt/PDF OCR Provenance & Duplicate Key",
    erpSurface: "POST /api/v1/expenses + openai/fileParams",
    mcpOwner: "src/platform-106/erp-contract-coordination.ts",
    status: "ready" as const,
    minConfidenceDefault: DEFAULT_MIN_OCR_CONFIDENCE,
  }),
  Object.freeze({
    id: "progressive_sep2350_oauth" as const,
    title: "Progressive SEP-2350 OAuth & Key Lifecycle",
    erpSurface: "oauthApiKey.ts ({ uid, correlationId }, PATCH renew, DELETE revoke)",
    mcpOwner: "src/platform-106/erp-contract-coordination.ts",
    status: "ready" as const,
    readFirstScope: FRIHET_READ_FIRST_SCOPE,
    writeStepUpScope: FRIHET_WRITE_STEP_UP_SCOPE,
  }),
] as const);
