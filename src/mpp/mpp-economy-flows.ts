/**
 * MPP Agentic Economy Kernel extending `src/mpp-sandbox.ts` (#271) and
 * enforcing ADR 0024 (`0024-machine-payments-boundary-v0.md`), #3127, #1641,
 * and #881.
 *
 * Pure shadow-only evaluation kernel:
 *   - Zero network sinks, timers, dynamic execution, or `node:*` imports.
 *   - Zero MCP tool registration and zero AR/AP/GL persistence side effects.
 *   - Fail-closed credential, replay, budget, representation, and fiscal receipt gates.
 */

import {
  MPP_MCP_PAYMENT_REQUIRED_CODE,
  MPP_META_RECEIPT_KEY,
  MPP_PROTOCOL_VERSION,
  MPP_SPT_MIN_AMOUNT_MINOR_USD,
  MPP_USDC_MIN_AMOUNT_MINOR,
  fingerprintMppArtifact,
  type MppPaymentMethod,
} from "../mpp-sandbox.js";
import { sha256Hex } from "../telemetry-spans.js";

export const MPP_ECONOMY_EXECUTION_MODE = "shadow_only" as const;
export const MPP_SETTLEMENT_AUTHORITY = "adapter_observation_only" as const;

const MIN_HMAC_KEY_UTF8_BYTES = 32;
const SHA256_BLOCK_BYTES = 64;

const LIVE_CREDENTIAL_PREFIXES = [
  "fri_live_",
  "frh_live_",
  "rk_live_",
  "sk_live_",
  "pk_live_",
  "profile_live_",
  "whsec_live_",
] as const;

const CONTROL_CHAR_RE = /[\x00-\x1f\x7f]/u;
const UTF8_ENCODER = new TextEncoder();

// Standard FIPS 180-4 SHA-256 constants for raw byte-array HMAC computation.
const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

const SHA256_INIT = new Uint32Array([
  0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
  0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
]);

export interface AgentSpendAccountingRecord {
  workspaceId: string;
  agentId: string;
  projectId: string;
  budgetId: string;
  operationAttemptId: string;
  purpose: string;
  authorizationPolicyId: string;
  accountingDomain: "AP_EXPENSE_STAGING";
  isFiscalInvoice: boolean;
  vatDeductibleEligible: boolean;
  voucherStage: "receipt_only_non_deductible" | "matched_fiscal_invoice";
  receiptDigest: string;
  amountMismatch: boolean;
  paymentReceipt: {
    receiptId: string;
    amountMinorUnits: number;
    currency: "EUR" | "USD";
    paymentMethod: "stripe_spt" | "tempo_usdc";
    settledAtIso: string;
  };
  supplierFiscalInvoice?: {
    invoiceNumber: string;
    supplierTaxId: string;
    supplierName: string;
    issueDate: string;
    subtotalMinorUnits: number;
    taxMinorUnits: number;
    totalMinorUnits: number;
    provenanceConfirmed: boolean;
    documentHash: string;
  };
}

export interface AgentSpendGroupSummary {
  agentId: string;
  totalMinorUnits: number;
  totalsByCurrency: Partial<Record<"EUR" | "USD", number>>;
  count: number;
  projects: string[];
}

export interface ProjectSpendGroupSummary {
  projectId: string;
  totalMinorUnits: number;
  totalsByCurrency: Partial<Record<"EUR" | "USD", number>>;
  count: number;
  receiptOnlyCount: number;
  fiscallyCompleteCount: number;
}

export interface AgentWorkforceSpendRollup {
  workspaceId: string;
  totalRecords: number;
  totalsByCurrency: Partial<Record<"EUR" | "USD", number>>;
  byAgent: Record<string, AgentSpendGroupSummary>;
  byProject: Record<string, ProjectSpendGroupSummary>;
  missingFiscalInvoiceCount: number;
  fiscallyCompleteCount: number;
}

function rotr(value: number, bits: number): number {
  return (value >>> bits) | (value << (32 - bits));
}

function sha256Bytes(bytes: Uint8Array): Uint8Array {
  const bitLen = bytes.length * 8;
  const paddedLen = Math.ceil((bytes.length + 9) / SHA256_BLOCK_BYTES) * SHA256_BLOCK_BYTES;
  const padded = new Uint8Array(paddedLen);
  padded.set(bytes);
  padded[bytes.length] = 0x80;

  const view = new DataView(padded.buffer);
  const highBits = Math.floor(bitLen / 0x100000000);
  const lowBits = bitLen >>> 0;
  view.setUint32(paddedLen - 8, highBits, false);
  view.setUint32(paddedLen - 4, lowBits, false);

  const hash = new Uint32Array(SHA256_INIT);
  const schedule = new Uint32Array(64);

  for (let offset = 0; offset < paddedLen; offset += SHA256_BLOCK_BYTES) {
    for (let i = 0; i < 16; i += 1) {
      schedule[i] = view.getUint32(offset + i * 4, false);
    }
    for (let i = 16; i < 64; i += 1) {
      const s0 = rotr(schedule[i - 15], 7) ^ rotr(schedule[i - 15], 18) ^ (schedule[i - 15] >>> 3);
      const s1 = rotr(schedule[i - 2], 17) ^ rotr(schedule[i - 2], 19) ^ (schedule[i - 2] >>> 10);
      schedule[i] = (schedule[i - 16] + s0 + schedule[i - 7] + s1) >>> 0;
    }

    let a = hash[0];
    let b = hash[1];
    let c = hash[2];
    let d = hash[3];
    let e = hash[4];
    let f = hash[5];
    let g = hash[6];
    let h = hash[7];

    for (let i = 0; i < 64; i += 1) {
      const s1 = rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25);
      const ch = (e & f) ^ (~e & g);
      const temp1 = (h + s1 + ch + SHA256_K[i] + schedule[i]) >>> 0;
      const s0 = rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22);
      const maj = (a & b) ^ (a & c) ^ (b & c);
      const temp2 = (s0 + maj) >>> 0;

      h = g;
      g = f;
      f = e;
      e = (d + temp1) >>> 0;
      d = c;
      c = b;
      b = a;
      a = (temp1 + temp2) >>> 0;
    }

    hash[0] = (hash[0] + a) >>> 0;
    hash[1] = (hash[1] + b) >>> 0;
    hash[2] = (hash[2] + c) >>> 0;
    hash[3] = (hash[3] + d) >>> 0;
    hash[4] = (hash[4] + e) >>> 0;
    hash[5] = (hash[5] + f) >>> 0;
    hash[6] = (hash[6] + g) >>> 0;
    hash[7] = (hash[7] + h) >>> 0;
  }

  const out = new Uint8Array(32);
  const outView = new DataView(out.buffer);
  for (let i = 0; i < hash.length; i += 1) {
    outView.setUint32(i * 4, hash[i], false);
  }
  return out;
}

function bytesToHex(bytes: Uint8Array): string {
  let hex = "";
  for (let i = 0; i < bytes.length; i += 1) {
    hex += bytes[i].toString(16).padStart(2, "0");
  }
  return hex;
}

function assertNonEmptyCleanString(value: unknown, fieldName: string): string {
  if (typeof value !== "string" || value.trim().length === 0 || CONTROL_CHAR_RE.test(value)) {
    throw new RangeError(`MPP economy kernel requires a clean non-empty string for '${fieldName}'.`);
  }
  return value.trim();
}

function assertPositiveSafeInt(value: unknown, fieldName: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value <= 0) {
    throw new RangeError(`MPP economy kernel requires a positive safe integer for '${fieldName}'.`);
  }
  return value;
}

function assertNonNegativeSafeInt(value: unknown, fieldName: string): number {
  if (typeof value !== "number" || !Number.isSafeInteger(value) || value < 0) {
    throw new RangeError(`MPP economy kernel requires a non-negative safe integer for '${fieldName}'.`);
  }
  return value;
}

function hasLiveCredentialPrefix(value: string): boolean {
  const lower = value.toLowerCase();
  return LIVE_CREDENTIAL_PREFIXES.some((prefix) => lower.includes(prefix));
}

function canonicalizeJson(value: unknown): string {
  if (value === null) return "null";
  if (typeof value === "boolean") return value ? "true" : "false";
  if (typeof value === "number") {
    if (!Number.isFinite(value)) {
      throw new RangeError("Canonical JSON cannot encode non-finite numbers.");
    }
    return JSON.stringify(Object.is(value, -0) ? 0 : value);
  }
  if (typeof value === "string") return JSON.stringify(value);
  if (value instanceof Date) return JSON.stringify(value.toISOString());
  if (Array.isArray(value)) {
    return `[${value.map((item) => (item === undefined ? "null" : canonicalizeJson(item))).join(",")}]`;
  }
  if (typeof value === "object") {
    const record = value as Record<string, unknown>;
    const keys = Object.keys(record).sort((a, b) => (a < b ? -1 : a > b ? 1 : 0));
    const entries: string[] = [];
    for (const key of keys) {
      const prop = record[key];
      if (prop === undefined || typeof prop === "function" || typeof prop === "symbol") {
        continue;
      }
      entries.push(`${JSON.stringify(key)}:${canonicalizeJson(prop)}`);
    }
    return `{${entries.join(",")}}`;
  }
  throw new TypeError(`Unsupported value type in canonical JSON: ${typeof value}`);
}

/**
 * Pure RFC 2104 HMAC-SHA-256 over UTF-8 inputs using pure FIPS 180-4 SHA-256
 * over raw byte arrays (zero `node:crypto` imports). Enforces ADR 0024's
 * minimum 32-byte key requirement.
 */
export function computeKeyedHmacSha256Hex(secretKeyUtf8: string, messageUtf8: string): string {
  if (typeof secretKeyUtf8 !== "string" || typeof messageUtf8 !== "string") {
    throw new TypeError("secretKeyUtf8 and messageUtf8 must be strings.");
  }

  const keyBytes = UTF8_ENCODER.encode(secretKeyUtf8);
  if (keyBytes.length < MIN_HMAC_KEY_UTF8_BYTES) {
    throw new RangeError(
      `HMAC secret key must be at least ${MIN_HMAC_KEY_UTF8_BYTES} UTF-8 bytes (received ${keyBytes.length}).`,
    );
  }

  const normalizedKey = new Uint8Array(SHA256_BLOCK_BYTES);
  if (keyBytes.length > SHA256_BLOCK_BYTES) {
    normalizedKey.set(sha256Bytes(keyBytes));
  } else {
    normalizedKey.set(keyBytes);
  }

  const ipad = new Uint8Array(SHA256_BLOCK_BYTES);
  const opad = new Uint8Array(SHA256_BLOCK_BYTES);
  for (let i = 0; i < SHA256_BLOCK_BYTES; i += 1) {
    ipad[i] = normalizedKey[i] ^ 0x36;
    opad[i] = normalizedKey[i] ^ 0x5c;
  }

  const messageBytes = UTF8_ENCODER.encode(messageUtf8);
  const innerInput = new Uint8Array(SHA256_BLOCK_BYTES + messageBytes.length);
  innerInput.set(ipad, 0);
  innerInput.set(messageBytes, SHA256_BLOCK_BYTES);
  const innerHash = sha256Bytes(innerInput);

  const outerInput = new Uint8Array(SHA256_BLOCK_BYTES + innerHash.length);
  outerInput.set(opad, 0);
  outerInput.set(innerHash, SHA256_BLOCK_BYTES);
  return bytesToHex(sha256Bytes(outerInput));
}

/**
 * Fail-closed shadow-only credential and profile guard per ADR 0024.
 */
export function assertShadowOnlyMppCredential(input: {
  profileId: string;
  credentialToken?: string;
  env: Record<string, string | undefined>;
}): void {
  if (!input || typeof input !== "object") {
    throw new TypeError("Credential guard requires an input object.");
  }
  if (input.env?.FRIHET_MPP_EXPERIMENTAL !== "true") {
    throw new Error("FRIHET_MPP_EXPERIMENTAL=true is required for MPP shadow-only evaluation.");
  }
  if (typeof input.profileId !== "string" || CONTROL_CHAR_RE.test(input.profileId) || input.profileId.trim() !== input.profileId) {
    throw new Error("MPP shadow-only profileId must be a clean, untrimmed-free string.");
  }
  if (!input.profileId.startsWith("profile_test_")) {
    throw new Error("MPP shadow-only guard requires a profileId with prefix 'profile_test_'.");
  }
  if (hasLiveCredentialPrefix(input.profileId)) {
    throw new Error("Live credential or profile prefix detected in profileId; blocked by shadow-only boundary.");
  }
  if (input.credentialToken !== undefined) {
    if (
      typeof input.credentialToken !== "string" ||
      input.credentialToken.trim().length === 0 ||
      CONTROL_CHAR_RE.test(input.credentialToken)
    ) {
      throw new Error("MPP credentialToken must be a clean non-empty string when provided.");
    }
    if (hasLiveCredentialPrefix(input.credentialToken)) {
      throw new Error("Live credential prefix detected in credentialToken; blocked by shadow-only boundary.");
    }
  }
}

/**
 * Workspace-scoped idempotency & conflict classification for MPP attempts.
 * Never allows cross-workspace collision on `operationAttemptId`.
 */
export function classifyMppOperationAttempt(
  ledger: Map<string, { semanticHash: string; evidenceDigest: string }>,
  input: {
    workspaceId: string;
    operationAttemptId: string;
    semanticPayload: Record<string, unknown>;
    evidenceDigest: string;
  },
): {
  classification: "fresh_attempt" | "idempotent_replay" | "semantic_conflict" | "evidence_conflict";
  scopedKey: string;
  semanticHash: string;
} {
  const workspaceId = assertNonEmptyCleanString(input.workspaceId, "workspaceId");
  const operationAttemptId = assertNonEmptyCleanString(input.operationAttemptId, "operationAttemptId");
  const evidenceDigest = assertNonEmptyCleanString(input.evidenceDigest, "evidenceDigest");

  if (!input.semanticPayload || typeof input.semanticPayload !== "object" || Array.isArray(input.semanticPayload)) {
    throw new TypeError("semanticPayload must be a plain object.");
  }

  const scopedKey = JSON.stringify([workspaceId, operationAttemptId]);
  const semanticHash = sha256Hex(canonicalizeJson(input.semanticPayload));

  const existing = ledger.get(scopedKey);
  if (!existing) {
    ledger.set(scopedKey, { semanticHash, evidenceDigest });
    return {
      classification: "fresh_attempt",
      scopedKey,
      semanticHash,
    };
  }

  if (existing.semanticHash !== semanticHash) {
    return {
      classification: "semantic_conflict",
      scopedKey,
      semanticHash,
    };
  }

  if (existing.evidenceDigest !== evidenceDigest) {
    return {
      classification: "evidence_conflict",
      scopedKey,
      semanticHash,
    };
  }

  return {
    classification: "idempotent_replay",
    scopedKey,
    semanticHash,
  };
}

/**
 * Shadow-only agent spend budget evaluator with category allowlist, daily cap,
 * sandbox payment method micro-cap (`50` minor units for `stripe_spt`, `1` minor
 * unit for `tempo_usdc`), and autonomous approval ceiling.
 */
export function evaluateAgentSpendBudget(input: {
  workspaceId: string;
  agentId: string;
  projectId: string;
  budgetId: string;
  amountMinorUnits: number;
  currency: "USD" | "EUR";
  paymentMethod: MppPaymentMethod;
  vendorCategory: string;
  allowedCategories: readonly string[];
  spentTodayMinorUnits: number;
  dailyCapMinorUnits: number;
  autonomousApprovalCeilingMinorUnits: number;
}): {
  allowed: boolean;
  status:
    | "approved_shadow"
    | "requires_human_approval"
    | "budget_exceeded"
    | "category_denied"
    | "method_cap_exceeded";
  executable: false;
  executionMode: "shadow_only";
  remainingDailyMinorUnits: number;
  reason: string;
} {
  assertNonEmptyCleanString(input.workspaceId, "workspaceId");
  assertNonEmptyCleanString(input.agentId, "agentId");
  assertNonEmptyCleanString(input.projectId, "projectId");
  assertNonEmptyCleanString(input.budgetId, "budgetId");
  const vendorCategory = assertNonEmptyCleanString(input.vendorCategory, "vendorCategory");
  const amountMinorUnits = assertPositiveSafeInt(input.amountMinorUnits, "amountMinorUnits");
  const spentTodayMinorUnits = assertNonNegativeSafeInt(input.spentTodayMinorUnits, "spentTodayMinorUnits");
  const dailyCapMinorUnits = assertNonNegativeSafeInt(input.dailyCapMinorUnits, "dailyCapMinorUnits");
  const autonomousCeiling = assertNonNegativeSafeInt(
    input.autonomousApprovalCeilingMinorUnits,
    "autonomousApprovalCeilingMinorUnits",
  );

  const currentRemaining = Math.max(0, dailyCapMinorUnits - spentTodayMinorUnits);
  const allowedCategorySet = new Set(input.allowedCategories.map((cat) => cat.trim()));

  if (!allowedCategorySet.has(vendorCategory)) {
    return {
      allowed: false,
      status: "category_denied",
      executable: false,
      executionMode: MPP_ECONOMY_EXECUTION_MODE,
      remainingDailyMinorUnits: currentRemaining,
      reason: `Vendor category '${vendorCategory}' is not in the budget allowlist.`,
    };
  }

  if (spentTodayMinorUnits + amountMinorUnits > dailyCapMinorUnits) {
    return {
      allowed: false,
      status: "budget_exceeded",
      executable: false,
      executionMode: MPP_ECONOMY_EXECUTION_MODE,
      remainingDailyMinorUnits: currentRemaining,
      reason: `Daily spend cap exceeded (${spentTodayMinorUnits} + ${amountMinorUnits} > ${dailyCapMinorUnits} ${input.currency} minor units).`,
    };
  }

  const methodCap = input.paymentMethod === "stripe_spt"
    ? MPP_SPT_MIN_AMOUNT_MINOR_USD
    : MPP_USDC_MIN_AMOUNT_MINOR;

  if (amountMinorUnits > methodCap) {
    return {
      allowed: false,
      status: "method_cap_exceeded",
      executable: false,
      executionMode: MPP_ECONOMY_EXECUTION_MODE,
      remainingDailyMinorUnits: currentRemaining,
      reason: `Amount ${amountMinorUnits} minor units exceeds ${input.paymentMethod} sandbox cap (${methodCap} minor units).`,
    };
  }

  if (amountMinorUnits > autonomousCeiling) {
    return {
      allowed: false,
      status: "requires_human_approval",
      executable: false,
      executionMode: MPP_ECONOMY_EXECUTION_MODE,
      remainingDailyMinorUnits: currentRemaining,
      reason: `Amount ${amountMinorUnits} minor units exceeds autonomous approval ceiling (${autonomousCeiling}); human confirmation required.`,
    };
  }

  return {
    allowed: true,
    status: "approved_shadow",
    executable: false,
    executionMode: MPP_ECONOMY_EXECUTION_MODE,
    remainingDailyMinorUnits: Math.max(0, dailyCapMinorUnits - spentTodayMinorUnits - amountMinorUnits),
    reason: `Shadow spend approved within ${input.paymentMethod} cap and autonomous ceiling.`,
  };
}

function parseAcceptHeaderPreference(acceptHeader: string): {
  prefersMpp402: boolean;
} {
  const tokens = acceptHeader
    .split(",")
    .map((part) => part.trim())
    .filter((part) => part.length > 0);

  let mppQuality = -1;
  let htmlQuality = -1;

  for (const token of tokens) {
    const [rawMediaType, ...params] = token.split(";").map((s) => s.trim().toLowerCase());
    let quality = 1;
    for (const param of params) {
      if (param.startsWith("q=")) {
        const parsed = Number(param.slice(2));
        if (Number.isFinite(parsed) && parsed >= 0 && parsed <= 1) {
          quality = parsed;
        }
      }
    }
    if (rawMediaType === "application/payment-request+json" || rawMediaType === "application/problem+json") {
      if (quality > mppQuality) mppQuality = quality;
    } else if (rawMediaType === "text/html" || rawMediaType === "application/xhtml+xml") {
      if (quality > htmlQuality) htmlQuality = quality;
    }
  }

  return {
    prefersMpp402: mppQuality > 0 && mppQuality >= htmlQuality,
  };
}

/**
 * Content-negotiates between a human payment portal link and an experimental
 * MPP HTTP 402 shadow challenge for payable invoices (`sent` / `overdue`).
 * Never mutates the accounts-receivable (AR) ledger.
 */
export function negotiateAgentPayableInvoiceRepresentation(input: {
  acceptHeader: string;
  env: Record<string, string | undefined>;
  profileId: string;
  invoice: {
    invoiceId: string;
    workspaceId: string;
    status: "sent" | "overdue" | "draft" | "paid";
    currency: "EUR" | "USD";
    totalMinorUnits: number;
    portalPaymentUrl: string;
  };
}): {
  statusCode: 200 | 402 | 409;
  representation: "human_portal_link" | "mpp_402_shadow_challenge" | "not_payable";
  executable: false;
  arLedgerMutated: false;
  challenge?: Record<string, unknown>;
  portalUrl?: string;
} {
  const { invoice } = input;
  const invoiceId = assertNonEmptyCleanString(invoice.invoiceId, "invoice.invoiceId");
  const workspaceId = assertNonEmptyCleanString(invoice.workspaceId, "invoice.workspaceId");
  const portalPaymentUrl = assertNonEmptyCleanString(invoice.portalPaymentUrl, "invoice.portalPaymentUrl");
  const totalMinorUnits = assertPositiveSafeInt(invoice.totalMinorUnits, "invoice.totalMinorUnits");

  if (invoice.status !== "sent" && invoice.status !== "overdue") {
    return {
      statusCode: 409,
      representation: "not_payable",
      executable: false,
      arLedgerMutated: false,
    };
  }

  const { prefersMpp402 } = parseAcceptHeaderPreference(input.acceptHeader ?? "");
  const isExperimental = input.env?.FRIHET_MPP_EXPERIMENTAL === "true";
  const isTestProfile =
    typeof input.profileId === "string" &&
    input.profileId.startsWith("profile_test_") &&
    !CONTROL_CHAR_RE.test(input.profileId) &&
    input.profileId.trim() === input.profileId &&
    !hasLiveCredentialPrefix(input.profileId);

  if (prefersMpp402 && isExperimental && isTestProfile) {
    const challengeFingerprint = fingerprintMppArtifact(
      "challenge",
      `${workspaceId}:${invoiceId}:${invoice.currency}:${totalMinorUnits}`,
    );
    return {
      statusCode: 402,
      representation: "mpp_402_shadow_challenge",
      executable: false,
      arLedgerMutated: false,
      challenge: {
        protocolVersion: MPP_PROTOCOL_VERSION,
        executionMode: MPP_ECONOMY_EXECUTION_MODE,
        settlementAuthority: MPP_SETTLEMENT_AUTHORITY,
        invoiceId,
        workspaceId,
        currency: invoice.currency,
        totalMinorUnits,
        jsonRpcCode: MPP_MCP_PAYMENT_REQUIRED_CODE,
        challengeFingerprint,
      },
    };
  }

  return {
    statusCode: 200,
    representation: "human_portal_link",
    executable: false,
    arLedgerMutated: false,
    portalUrl: portalPaymentUrl,
  };
}

/**
 * Stages an agent payment receipt into `AP_EXPENSE_STAGING` while strictly
 * enforcing `Receipt != factura`: a payment receipt alone is NEVER a fiscal
 * invoice and NEVER VAT-deductible unless matched against a provenance-confirmed
 * supplier fiscal invoice with valid tax math and exact amount parity.
 */
export function stageAgentPaymentReceiptForAccounting(input: {
  workspaceId: string;
  agentId: string;
  projectId: string;
  budgetId: string;
  operationAttemptId: string;
  purpose: string;
  authorizationPolicyId: string;
  paymentReceipt: {
    receiptId: string;
    amountMinorUnits: number;
    currency: "EUR" | "USD";
    paymentMethod: "stripe_spt" | "tempo_usdc";
    settledAtIso: string;
  };
  supplierFiscalInvoice?: {
    invoiceNumber: string;
    supplierTaxId: string;
    supplierName: string;
    issueDate: string;
    subtotalMinorUnits: number;
    taxMinorUnits: number;
    totalMinorUnits: number;
    provenanceConfirmed: boolean;
    documentHash: string;
  };
}): {
  accountingDomain: "AP_EXPENSE_STAGING";
  isFiscalInvoice: boolean;
  vatDeductibleEligible: boolean;
  voucherStage: "receipt_only_non_deductible" | "matched_fiscal_invoice";
  receiptDigest: string;
  amountMismatch: boolean;
  record: AgentSpendAccountingRecord;
} {
  const workspaceId = assertNonEmptyCleanString(input.workspaceId, "workspaceId");
  const agentId = assertNonEmptyCleanString(input.agentId, "agentId");
  const projectId = assertNonEmptyCleanString(input.projectId, "projectId");
  const budgetId = assertNonEmptyCleanString(input.budgetId, "budgetId");
  const operationAttemptId = assertNonEmptyCleanString(input.operationAttemptId, "operationAttemptId");
  const purpose = assertNonEmptyCleanString(input.purpose, "purpose");
  const authorizationPolicyId = assertNonEmptyCleanString(input.authorizationPolicyId, "authorizationPolicyId");

  const receiptId = assertNonEmptyCleanString(input.paymentReceipt.receiptId, "paymentReceipt.receiptId");
  const receiptAmount = assertPositiveSafeInt(input.paymentReceipt.amountMinorUnits, "paymentReceipt.amountMinorUnits");
  const settledAtIso = assertNonEmptyCleanString(input.paymentReceipt.settledAtIso, "paymentReceipt.settledAtIso");

  const receiptDigest = sha256Hex(
    `${MPP_META_RECEIPT_KEY}:${canonicalizeJson({
      workspaceId,
      operationAttemptId,
      receiptId,
      amountMinorUnits: receiptAmount,
      currency: input.paymentReceipt.currency,
      paymentMethod: input.paymentReceipt.paymentMethod,
      settledAtIso,
    })}`,
  );

  let amountMismatch = false;
  let isFiscalInvoice = false;
  let vatDeductibleEligible = false;
  let voucherStage: "receipt_only_non_deductible" | "matched_fiscal_invoice" = "receipt_only_non_deductible";

  const inv = input.supplierFiscalInvoice;
  if (inv !== undefined) {
    const subtotalValid = Number.isSafeInteger(inv.subtotalMinorUnits) && inv.subtotalMinorUnits >= 0;
    const taxValid = Number.isSafeInteger(inv.taxMinorUnits) && inv.taxMinorUnits >= 0;
    const totalValid = Number.isSafeInteger(inv.totalMinorUnits) && inv.totalMinorUnits > 0;
    const mathValid = subtotalValid && taxValid && totalValid && inv.subtotalMinorUnits + inv.taxMinorUnits === inv.totalMinorUnits;
    amountMismatch = inv.totalMinorUnits !== receiptAmount;

    const isCleanNonEmpty = (value: unknown): value is string =>
      typeof value === "string" && value.trim().length > 0 && !CONTROL_CHAR_RE.test(value);
    const fieldsValid =
      isCleanNonEmpty(inv.invoiceNumber) &&
      isCleanNonEmpty(inv.supplierTaxId) &&
      isCleanNonEmpty(inv.supplierName) &&
      isCleanNonEmpty(inv.issueDate) &&
      isCleanNonEmpty(inv.documentHash);

    if (inv.provenanceConfirmed === true && mathValid && !amountMismatch && fieldsValid) {
      isFiscalInvoice = true;
      vatDeductibleEligible = true;
      voucherStage = "matched_fiscal_invoice";
    }
  }

  const record: AgentSpendAccountingRecord = {
    workspaceId,
    agentId,
    projectId,
    budgetId,
    operationAttemptId,
    purpose,
    authorizationPolicyId,
    accountingDomain: "AP_EXPENSE_STAGING",
    isFiscalInvoice,
    vatDeductibleEligible,
    voucherStage,
    receiptDigest,
    amountMismatch,
    paymentReceipt: {
      receiptId,
      amountMinorUnits: receiptAmount,
      currency: input.paymentReceipt.currency,
      paymentMethod: input.paymentReceipt.paymentMethod,
      settledAtIso,
    },
    ...(inv !== undefined ? { supplierFiscalInvoice: { ...inv } } : {}),
  };

  return {
    accountingDomain: "AP_EXPENSE_STAGING",
    isFiscalInvoice,
    vatDeductibleEligible,
    voucherStage,
    receiptDigest,
    amountMismatch,
    record,
  };
}

/**
 * Aggregates staged agent spend strictly scoped to a single `workspaceId`.
 * Cross-workspace records are excluded to preserve tenant isolation.
 */
export function buildAgentWorkforceSpendRollup(input: {
  workspaceId: string;
  records: readonly AgentSpendAccountingRecord[];
}): AgentWorkforceSpendRollup {
  const workspaceId = assertNonEmptyCleanString(input.workspaceId, "workspaceId");
  const totalsByCurrency: Partial<Record<"EUR" | "USD", number>> = {};
  const byAgentMap = new Map<string, AgentSpendGroupSummary>();
  const byProjectMap = new Map<string, ProjectSpendGroupSummary>();
  const agentProjects = new Map<string, Set<string>>();

  let totalRecords = 0;
  let missingFiscalInvoiceCount = 0;
  let fiscallyCompleteCount = 0;

  for (const record of input.records) {
    if (record.workspaceId !== workspaceId) {
      continue;
    }

    totalRecords += 1;
    const { currency, amountMinorUnits } = record.paymentReceipt;
    totalsByCurrency[currency] = (totalsByCurrency[currency] ?? 0) + amountMinorUnits;

    const isComplete =
      record.isFiscalInvoice === true &&
      record.vatDeductibleEligible === true &&
      record.voucherStage === "matched_fiscal_invoice";

    if (isComplete) {
      fiscallyCompleteCount += 1;
    } else {
      missingFiscalInvoiceCount += 1;
    }

    let agentSummary = byAgentMap.get(record.agentId);
    if (!agentSummary) {
      agentSummary = {
        agentId: record.agentId,
        totalMinorUnits: 0,
        totalsByCurrency: {},
        count: 0,
        projects: [],
      };
      byAgentMap.set(record.agentId, agentSummary);
      agentProjects.set(record.agentId, new Set<string>());
    }
    agentSummary.totalMinorUnits += amountMinorUnits;
    agentSummary.totalsByCurrency[currency] = (agentSummary.totalsByCurrency[currency] ?? 0) + amountMinorUnits;
    agentSummary.count += 1;
    agentProjects.get(record.agentId)?.add(record.projectId);

    let projectSummary = byProjectMap.get(record.projectId);
    if (!projectSummary) {
      projectSummary = {
        projectId: record.projectId,
        totalMinorUnits: 0,
        totalsByCurrency: {},
        count: 0,
        receiptOnlyCount: 0,
        fiscallyCompleteCount: 0,
      };
      byProjectMap.set(record.projectId, projectSummary);
    }
    projectSummary.totalMinorUnits += amountMinorUnits;
    projectSummary.totalsByCurrency[currency] = (projectSummary.totalsByCurrency[currency] ?? 0) + amountMinorUnits;
    projectSummary.count += 1;
    if (isComplete) {
      projectSummary.fiscallyCompleteCount += 1;
    } else {
      projectSummary.receiptOnlyCount += 1;
    }
  }

  for (const [agentId, summary] of byAgentMap.entries()) {
    summary.projects = [...(agentProjects.get(agentId) ?? [])].sort();
  }

  const byAgent = Object.fromEntries(byAgentMap) as Record<string, AgentSpendGroupSummary>;
  const byProject = Object.fromEntries(byProjectMap) as Record<string, ProjectSpendGroupSummary>;

  return {
    workspaceId,
    totalRecords,
    totalsByCurrency,
    byAgent,
    byProject,
    missingFiscalInvoiceCount,
    fiscallyCompleteCount,
  };
}

/**
 * Classifies machine payment protocols against Frihet's ADR 0024 boundary:
 * shadow-only sandbox adoption, observation-only interoperability, or custody deferral.
 */
export function evaluateMachinePaymentProtocolFit(
  protocol: "mpp_http_402" | "x402" | "ap2" | "ucp",
): {
  protocol: string;
  decision: "adopt_shadow_sandbox" | "interoperate_observation_only" | "defer_no_custody";
  rationale: string;
  executableInProd: false;
} {
  switch (protocol) {
    case "mpp_http_402":
      return {
        protocol,
        decision: "adopt_shadow_sandbox",
        rationale:
          "MPP HTTP 402 challenge/credential/receipt aligns with Frihet's shadow-only sandbox under FRIHET_MPP_EXPERIMENTAL=true and profile_test_* gating without granting payment or accounting authority.",
        executableInProd: false,
      };
    case "x402":
      return {
        protocol,
        decision: "interoperate_observation_only",
        rationale:
          "x402 V2 uses scheme-specific lifecycles (pending, escrow, upfront settlement) and wallet signatures that must remain behind an observation-only adapter without equating wallet keys to Frihet user identity.",
        executableInProd: false,
      };
    case "ucp":
      return {
        protocol,
        decision: "interoperate_observation_only",
        rationale:
          "UCP covers merchant discovery, checkout, and order orchestration rather than a payment rail; Frihet observes checkout and order facts read-only without inferring settlement finality.",
        executableInProd: false,
      };
    case "ap2":
      return {
        protocol,
        decision: "defer_no_custody",
        rationale:
          "AP2 delegated payment mandates require attested server spend authority and regulated provider custody boundaries; Frihet ERP holds no funds, wallets, or custody and defers live execution.",
        executableInProd: false,
      };
    default:
      throw new RangeError(`Unsupported machine payment protocol: ${String(protocol)}`);
  }
}
