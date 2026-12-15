import assert from "node:assert/strict";
import { createHmac } from "node:crypto";
import { describe, test } from "node:test";

import { MPP_MCP_PAYMENT_REQUIRED_CODE } from "../mpp-sandbox.js";
import {
  MPP_ECONOMY_EXECUTION_MODE,
  MPP_SETTLEMENT_AUTHORITY,
  assertShadowOnlyMppCredential,
  buildAgentWorkforceSpendRollup,
  classifyMppOperationAttempt,
  computeKeyedHmacSha256Hex,
  evaluateAgentSpendBudget,
  evaluateMachinePaymentProtocolFit,
  negotiateAgentPayableInvoiceRepresentation,
  stageAgentPaymentReceiptForAccounting,
  type AgentSpendAccountingRecord,
} from "../mpp/mpp-economy-flows.js";

describe("MPP Agentic Economy Kernel (ADR 0024)", () => {
  test("exports shadow-only execution and observation-only settlement constants", () => {
    assert.equal(MPP_ECONOMY_EXECUTION_MODE, "shadow_only");
    assert.equal(MPP_SETTLEMENT_AUTHORITY, "adapter_observation_only");
  });

  test("computeKeyedHmacSha256Hex enforces >=32-byte key and matches RFC 4231 / node:crypto", () => {
    // Under 32 bytes must throw RangeError
    assert.throws(() => computeKeyedHmacSha256Hex("\x0b".repeat(20), "Hi There"), RangeError);
    assert.throws(() => computeKeyedHmacSha256Hex("a".repeat(31), "msg"), RangeError);
    assert.throws(() => computeKeyedHmacSha256Hex("€".repeat(10), "msg"), RangeError); // 30 UTF-8 bytes

    // 11 * 3 = 33 UTF-8 bytes succeeds and matches node:crypto
    const utf8Key = "€".repeat(11);
    assert.equal(
      computeKeyedHmacSha256Hex(utf8Key, "factura-verifactu-ñ"),
      createHmac("sha256", Buffer.from(utf8Key, "utf8"))
        .update("factura-verifactu-ñ", "utf8")
        .digest("hex"),
    );

    // RFC 4231 Test Case #1: 0x0b * 20 zero-padded to 32 bytes produces exact RFC 4231 digest
    const paddedRfc4231Key = "\x0b".repeat(20) + "\x00".repeat(12);
    assert.equal(
      computeKeyedHmacSha256Hex(paddedRfc4231Key, "Hi There"),
      "b0344c61d8db38535ca8afceaf0bf12b881dc200c9833da726e9376c2e32cff7",
    );

    // Key > 64 bytes exercises SHA-256 key-hashing normalization path
    const longKey = "k".repeat(96);
    assert.equal(
      computeKeyedHmacSha256Hex(longKey, ""),
      createHmac("sha256", Buffer.from(longKey, "utf8")).update("", "utf8").digest("hex"),
    );
  });

  test("assertShadowOnlyMppCredential fails closed on missing flag, non-test profile, or live prefixes", () => {
    const validEnv = { FRIHET_MPP_EXPERIMENTAL: "true" };

    assert.doesNotThrow(() =>
      assertShadowOnlyMppCredential({
        profileId: "profile_test_sandbox_01",
        credentialToken: "spt_test_token_abc",
        env: validEnv,
      }),
    );

    // Missing or disabled experimental flag
    assert.throws(
      () =>
        assertShadowOnlyMppCredential({
          profileId: "profile_test_sandbox_01",
          env: {},
        }),
      /FRIHET_MPP_EXPERIMENTAL/,
    );
    assert.throws(
      () =>
        assertShadowOnlyMppCredential({
          profileId: "profile_test_sandbox_01",
          env: { FRIHET_MPP_EXPERIMENTAL: "false" },
        }),
      /FRIHET_MPP_EXPERIMENTAL/,
    );

    // Missing profile_test_ prefix
    for (const badProfile of ["profile_prod_01", "openai", "claude", ""]) {
      assert.throws(() =>
        assertShadowOnlyMppCredential({
          profileId: badProfile,
          env: validEnv,
        }),
      );
    }

    // Live credential / profile prefixes must fail closed even inside test profile strings
    for (const livePrefix of ["fri_live_", "sk_live_", "pk_live_", "profile_live_", "whsec_live_"]) {
      assert.throws(() =>
        assertShadowOnlyMppCredential({
          profileId: `profile_test_${livePrefix}001`,
          env: validEnv,
        }),
      );
      assert.throws(() =>
        assertShadowOnlyMppCredential({
          profileId: "profile_test_sandbox_01",
          credentialToken: `${livePrefix}secret_token`,
          env: validEnv,
        }),
      );
    }
  });

  test("classifyMppOperationAttempt isolates workspaces and detects replay, semantic_conflict, and evidence_conflict", () => {
    const ledger = new Map<string, { semanticHash: string; evidenceDigest: string }>();

    const first = classifyMppOperationAttempt(ledger, {
      workspaceId: "ws_alpha",
      operationAttemptId: "attempt_001",
      semanticPayload: { amountMinor: 50, currency: "USD", nested: { b: 2, a: 1 } },
      evidenceDigest: "ev_sha256_aaa",
    });
    assert.equal(first.classification, "fresh_attempt");

    // Reordered JSON keys with identical semantics + evidence => idempotent_replay
    const replay = classifyMppOperationAttempt(ledger, {
      workspaceId: "ws_alpha",
      operationAttemptId: "attempt_001",
      semanticPayload: { nested: { a: 1, b: 2 }, currency: "USD", amountMinor: 50 },
      evidenceDigest: "ev_sha256_aaa",
    });
    assert.equal(replay.classification, "idempotent_replay");
    assert.equal(replay.semanticHash, first.semanticHash);
    assert.equal(replay.scopedKey, first.scopedKey);

    // Same workspace + attemptId, changed semanticPayload => semantic_conflict
    const semanticConflict = classifyMppOperationAttempt(ledger, {
      workspaceId: "ws_alpha",
      operationAttemptId: "attempt_001",
      semanticPayload: { amountMinor: 51, currency: "USD", nested: { a: 1, b: 2 } },
      evidenceDigest: "ev_sha256_aaa",
    });
    assert.equal(semanticConflict.classification, "semantic_conflict");
    assert.notEqual(semanticConflict.semanticHash, first.semanticHash);

    // Same workspace + attemptId + semanticPayload, changed evidenceDigest => evidence_conflict
    const evidenceConflict = classifyMppOperationAttempt(ledger, {
      workspaceId: "ws_alpha",
      operationAttemptId: "attempt_001",
      semanticPayload: { amountMinor: 50, currency: "USD", nested: { a: 1, b: 2 } },
      evidenceDigest: "ev_sha256_bbb",
    });
    assert.equal(evidenceConflict.classification, "evidence_conflict");

    // Different workspace with identical operationAttemptId MUST NOT collide
    const otherWorkspace = classifyMppOperationAttempt(ledger, {
      workspaceId: "ws_beta",
      operationAttemptId: "attempt_001",
      semanticPayload: { amountMinor: 50, currency: "USD", nested: { a: 1, b: 2 } },
      evidenceDigest: "ev_sha256_aaa",
    });
    assert.equal(otherWorkspace.classification, "fresh_attempt");
    assert.notEqual(otherWorkspace.scopedKey, first.scopedKey);
  });

  test("evaluateAgentSpendBudget enforces categories, daily cap, sandbox method caps, and approval ceilings", () => {
    const baseInput = {
      workspaceId: "ws_1",
      agentId: "agent_procurement",
      projectId: "proj_q4",
      budgetId: "bud_api",
      currency: "USD" as const,
      paymentMethod: "stripe_spt" as const,
      vendorCategory: "cloud_api",
      allowedCategories: ["cloud_api", "micro_api_call"],
      spentTodayMinorUnits: 20,
      dailyCapMinorUnits: 100,
      autonomousApprovalCeilingMinorUnits: 25,
    };

    const approved = evaluateAgentSpendBudget({ ...baseInput, amountMinorUnits: 25 });
    assert.equal(approved.allowed, true);
    assert.equal(approved.status, "approved_shadow");
    assert.equal(approved.executable, false);
    assert.equal(approved.executionMode, "shadow_only");
    assert.equal(approved.remainingDailyMinorUnits, 55);

    const needsHuman = evaluateAgentSpendBudget({ ...baseInput, amountMinorUnits: 40 });
    assert.equal(needsHuman.allowed, false);
    assert.equal(needsHuman.status, "requires_human_approval");
    assert.equal(needsHuman.executable, false);
    assert.equal(needsHuman.remainingDailyMinorUnits, 80);

    const sptCapExceeded = evaluateAgentSpendBudget({ ...baseInput, amountMinorUnits: 51 });
    assert.equal(sptCapExceeded.allowed, false);
    assert.equal(sptCapExceeded.status, "method_cap_exceeded");

    const usdcApproved = evaluateAgentSpendBudget({
      ...baseInput,
      paymentMethod: "tempo_usdc",
      amountMinorUnits: 1,
    });
    assert.equal(usdcApproved.allowed, true);
    assert.equal(usdcApproved.status, "approved_shadow");

    const usdcCapExceeded = evaluateAgentSpendBudget({
      ...baseInput,
      paymentMethod: "tempo_usdc",
      amountMinorUnits: 2,
    });
    assert.equal(usdcCapExceeded.allowed, false);
    assert.equal(usdcCapExceeded.status, "method_cap_exceeded");

    const budgetExceeded = evaluateAgentSpendBudget({
      ...baseInput,
      spentTodayMinorUnits: 85,
      amountMinorUnits: 20,
    });
    assert.equal(budgetExceeded.allowed, false);
    assert.equal(budgetExceeded.status, "budget_exceeded");

    const categoryDenied = evaluateAgentSpendBudget({
      ...baseInput,
      vendorCategory: "luxury_travel",
      amountMinorUnits: 10,
    });
    assert.equal(categoryDenied.allowed, false);
    assert.equal(categoryDenied.status, "category_denied");
  });

  test("negotiateAgentPayableInvoiceRepresentation negotiates 402 vs human portal vs 409 without mutating AR", () => {
    const sentInvoice = {
      invoiceId: "inv_100",
      workspaceId: "ws_1",
      status: "sent" as const,
      currency: "EUR" as const,
      totalMinorUnits: 12100,
      portalPaymentUrl: "https://app.frihet.io/pay/inv_100",
    };

    // Draft and paid invoices are non-payable -> 409
    for (const nonPayableStatus of ["draft", "paid"] as const) {
      const res = negotiateAgentPayableInvoiceRepresentation({
        acceptHeader: "application/payment-request+json",
        env: { FRIHET_MPP_EXPERIMENTAL: "true" },
        profileId: "profile_test_buyer",
        invoice: { ...sentInvoice, status: nonPayableStatus },
      });
      assert.equal(res.statusCode, 409);
      assert.equal(res.representation, "not_payable");
      assert.equal(res.executable, false);
      assert.equal(res.arLedgerMutated, false);
    }

    // Machine-preferred Accept + experimental flag + test profile => 402 shadow challenge
    for (const machineAccept of ["application/payment-request+json", "application/problem+json"]) {
      const challengeRes = negotiateAgentPayableInvoiceRepresentation({
        acceptHeader: machineAccept,
        env: { FRIHET_MPP_EXPERIMENTAL: "true" },
        profileId: "profile_test_buyer",
        invoice: { ...sentInvoice, status: "overdue" },
      });
      assert.equal(challengeRes.statusCode, 402);
      assert.equal(challengeRes.representation, "mpp_402_shadow_challenge");
      assert.equal(challengeRes.executable, false);
      assert.equal(challengeRes.arLedgerMutated, false);
      assert.equal(challengeRes.challenge?.executionMode, "shadow_only");
      assert.equal(challengeRes.challenge?.settlementAuthority, "adapter_observation_only");
      assert.equal(challengeRes.challenge?.jsonRpcCode, MPP_MCP_PAYMENT_REQUIRED_CODE);
    }

    // Human Accept, disabled flag, or live profile => 200 human portal link
    for (const caseInput of [
      {
        acceptHeader: "text/html, application/xhtml+xml",
        env: { FRIHET_MPP_EXPERIMENTAL: "true" },
        profileId: "profile_test_buyer",
      },
      {
        acceptHeader: "text/html;q=1.0, application/payment-request+json;q=0.5",
        env: { FRIHET_MPP_EXPERIMENTAL: "true" },
        profileId: "profile_test_buyer",
      },
      {
        acceptHeader: "application/payment-request+json",
        env: {},
        profileId: "profile_test_buyer",
      },
      {
        acceptHeader: "application/payment-request+json",
        env: { FRIHET_MPP_EXPERIMENTAL: "true" },
        profileId: "profile_live_customer",
      },
    ]) {
      const portalRes = negotiateAgentPayableInvoiceRepresentation({
        ...caseInput,
        invoice: sentInvoice,
      });
      assert.equal(portalRes.statusCode, 200);
      assert.equal(portalRes.representation, "human_portal_link");
      assert.equal(portalRes.executable, false);
      assert.equal(portalRes.arLedgerMutated, false);
      assert.equal(portalRes.portalUrl, sentInvoice.portalPaymentUrl);
    }
  });

  test("stageAgentPaymentReceiptForAccounting enforces Receipt != factura and provenance/amount parity", () => {
    const baseStaging = {
      workspaceId: "ws_1",
      agentId: "agent_ops",
      projectId: "proj_infra",
      budgetId: "bud_ops",
      operationAttemptId: "att_500",
      purpose: "API data lookup",
      authorizationPolicyId: "pol_read_01",
      paymentReceipt: {
        receiptId: "rcpt_test_1",
        amountMinorUnits: 1210,
        currency: "EUR" as const,
        paymentMethod: "stripe_spt" as const,
        settledAtIso: "2026-11-02T10:00:00.000Z",
      },
    };

    // 1. Receipt only (no supplier fiscal invoice) => non-deductible staging
    const receiptOnly = stageAgentPaymentReceiptForAccounting(baseStaging);
    assert.equal(receiptOnly.accountingDomain, "AP_EXPENSE_STAGING");
    assert.equal(receiptOnly.isFiscalInvoice, false);
    assert.equal(receiptOnly.vatDeductibleEligible, false);
    assert.equal(receiptOnly.voucherStage, "receipt_only_non_deductible");
    assert.equal(receiptOnly.amountMismatch, false);
    assert.match(receiptOnly.receiptDigest, /^[0-9a-f]{64}$/);

    // 2. Unconfirmed provenance => remains non-deductible
    const unconfirmed = stageAgentPaymentReceiptForAccounting({
      ...baseStaging,
      supplierFiscalInvoice: {
        invoiceNumber: "F-2026-001",
        supplierTaxId: "ESB12345678",
        supplierName: "Proveedor API SL",
        issueDate: "2026-11-02",
        subtotalMinorUnits: 1000,
        taxMinorUnits: 210,
        totalMinorUnits: 1210,
        provenanceConfirmed: false,
        documentHash: "sha256_doc_1",
      },
    });
    assert.equal(unconfirmed.isFiscalInvoice, false);
    assert.equal(unconfirmed.vatDeductibleEligible, false);
    assert.equal(unconfirmed.voucherStage, "receipt_only_non_deductible");
    assert.equal(unconfirmed.amountMismatch, false);

    // 3. Total mismatch => amountMismatch=true and non-deductible
    const mismatched = stageAgentPaymentReceiptForAccounting({
      ...baseStaging,
      supplierFiscalInvoice: {
        invoiceNumber: "F-2026-002",
        supplierTaxId: "ESB12345678",
        supplierName: "Proveedor API SL",
        issueDate: "2026-11-02",
        subtotalMinorUnits: 1000,
        taxMinorUnits: 210,
        totalMinorUnits: 1210,
        provenanceConfirmed: true,
        documentHash: "sha256_doc_2",
      },
      paymentReceipt: {
        ...baseStaging.paymentReceipt,
        amountMinorUnits: 1200,
      },
    });
    assert.equal(mismatched.amountMismatch, true);
    assert.equal(mismatched.isFiscalInvoice, false);
    assert.equal(mismatched.vatDeductibleEligible, false);
    assert.equal(mismatched.voucherStage, "receipt_only_non_deductible");

    // 4. Broken tax math => non-deductible
    const badTaxMath = stageAgentPaymentReceiptForAccounting({
      ...baseStaging,
      supplierFiscalInvoice: {
        invoiceNumber: "F-2026-003",
        supplierTaxId: "ESB12345678",
        supplierName: "Proveedor API SL",
        issueDate: "2026-11-02",
        subtotalMinorUnits: 1000,
        taxMinorUnits: 200,
        totalMinorUnits: 1210,
        provenanceConfirmed: true,
        documentHash: "sha256_doc_3",
      },
    });
    assert.equal(badTaxMath.isFiscalInvoice, false);
    assert.equal(badTaxMath.vatDeductibleEligible, false);
    assert.equal(badTaxMath.voucherStage, "receipt_only_non_deductible");

    // 5. Provenance confirmed + valid math + matching total => matched_fiscal_invoice
    const matched = stageAgentPaymentReceiptForAccounting({
      ...baseStaging,
      supplierFiscalInvoice: {
        invoiceNumber: "F-2026-004",
        supplierTaxId: "ESB12345678",
        supplierName: "Proveedor API SL",
        issueDate: "2026-11-02",
        subtotalMinorUnits: 1000,
        taxMinorUnits: 210,
        totalMinorUnits: 1210,
        provenanceConfirmed: true,
        documentHash: "sha256_doc_4",
      },
    });
    assert.equal(matched.amountMismatch, false);
    assert.equal(matched.isFiscalInvoice, true);
    assert.equal(matched.vatDeductibleEligible, true);
    assert.equal(matched.voucherStage, "matched_fiscal_invoice");
  });

  test("buildAgentWorkforceSpendRollup enforces workspace isolation and aggregates agents, projects, and currencies", () => {
    const rec1 = stageAgentPaymentReceiptForAccounting({
      workspaceId: "ws_alpha",
      agentId: "agent_a",
      projectId: "proj_1",
      budgetId: "bud_1",
      operationAttemptId: "att_1",
      purpose: "Lookup 1",
      authorizationPolicyId: "pol_1",
      paymentReceipt: {
        receiptId: "rcpt_1",
        amountMinorUnits: 50,
        currency: "USD",
        paymentMethod: "stripe_spt",
        settledAtIso: "2026-11-02T10:00:00.000Z",
      },
    }).record;

    const rec2 = stageAgentPaymentReceiptForAccounting({
      workspaceId: "ws_alpha",
      agentId: "agent_a",
      projectId: "proj_2",
      budgetId: "bud_1",
      operationAttemptId: "att_2",
      purpose: "Lookup 2",
      authorizationPolicyId: "pol_1",
      paymentReceipt: {
        receiptId: "rcpt_2",
        amountMinorUnits: 1210,
        currency: "EUR",
        paymentMethod: "stripe_spt",
        settledAtIso: "2026-11-02T10:05:00.000Z",
      },
      supplierFiscalInvoice: {
        invoiceNumber: "F-2026-10",
        supplierTaxId: "ESB12345678",
        supplierName: "Proveedor",
        issueDate: "2026-11-02",
        subtotalMinorUnits: 1000,
        taxMinorUnits: 210,
        totalMinorUnits: 1210,
        provenanceConfirmed: true,
        documentHash: "doc_hash_10",
      },
    }).record;

    const foreignRecord: AgentSpendAccountingRecord = stageAgentPaymentReceiptForAccounting({
      workspaceId: "ws_beta",
      agentId: "agent_a",
      projectId: "proj_1",
      budgetId: "bud_foreign",
      operationAttemptId: "att_foreign",
      purpose: "Should never appear in ws_alpha rollup",
      authorizationPolicyId: "pol_foreign",
      paymentReceipt: {
        receiptId: "rcpt_foreign",
        amountMinorUnits: 99999,
        currency: "EUR",
        paymentMethod: "stripe_spt",
        settledAtIso: "2026-11-02T10:10:00.000Z",
      },
    }).record;

    const rollup = buildAgentWorkforceSpendRollup({
      workspaceId: "ws_alpha",
      records: [rec1, rec2, foreignRecord],
    });

    assert.equal(rollup.workspaceId, "ws_alpha");
    assert.equal(rollup.totalRecords, 2);
    assert.deepEqual(rollup.totalsByCurrency, { USD: 50, EUR: 1210 });
    assert.equal(rollup.missingFiscalInvoiceCount, 1);
    assert.equal(rollup.fiscallyCompleteCount, 1);
    assert.equal(rollup.byAgent.agent_a.count, 2);
    assert.equal(rollup.byAgent.agent_a.totalMinorUnits, 1260);
    assert.deepEqual(rollup.byAgent.agent_a.projects, ["proj_1", "proj_2"]);
    assert.equal(rollup.byProject.proj_1.receiptOnlyCount, 1);
    assert.equal(rollup.byProject.proj_1.fiscallyCompleteCount, 0);
    assert.equal(rollup.byProject.proj_2.receiptOnlyCount, 0);
    assert.equal(rollup.byProject.proj_2.fiscallyCompleteCount, 1);
  });

  test("evaluateMachinePaymentProtocolFit classifies MPP, x402, AP2, and UCP as non-executable in production", () => {
    const mpp = evaluateMachinePaymentProtocolFit("mpp_http_402");
    assert.equal(mpp.decision, "adopt_shadow_sandbox");
    assert.equal(mpp.executableInProd, false);

    const x402 = evaluateMachinePaymentProtocolFit("x402");
    assert.equal(x402.decision, "interoperate_observation_only");
    assert.equal(x402.executableInProd, false);

    const ucp = evaluateMachinePaymentProtocolFit("ucp");
    assert.equal(ucp.decision, "interoperate_observation_only");
    assert.equal(ucp.executableInProd, false);

    const ap2 = evaluateMachinePaymentProtocolFit("ap2");
    assert.equal(ap2.decision, "defer_no_custody");
    assert.equal(ap2.executableInProd, false);
  });
});
