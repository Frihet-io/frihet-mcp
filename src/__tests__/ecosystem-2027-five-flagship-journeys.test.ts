/**
 * Strategic 2027 Ecosystem Flagship Certification Suite (5 End-to-End Journeys).
 *
 * Pure deterministic certification (zero network calls, synthetic non-PII data only):
 *   1. Autonomo monthly billing from ChatGPT v8 + SEP-1865 MCP App -> idempotent draft -> Frihet web handoff
 *   2. Gestoria multi-company expense, receipt OCR provenance, and Pulse event isolation
 *   3. MCP Events (Pulse) lock-screen privacy redaction, Tiempo libre queuing, fail-closed Calm All-Clear & playbook resumption
 *   4. External cold agent discovery over real out-of-process StdioClientTransport (FRIHET_DEMO=1 + grouped) & #352 onboarding diagnosis
 *   5. Human + AI organization autonomous spend governance via MPP (ADR 0024 + A2A 1.0 + Receipt != factura + rollup)
 */

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { fileURLToPath } from "node:url";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport, getDefaultEnvironment } from "@modelcontextprotocol/sdk/client/stdio.js";
import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";

import {
  A2ABridgeValidationError,
  A2ADormantContainmentError,
  A2AMcpBridge,
  A2A_PROTOCOL_VERSION,
  A2A_PUBLIC_LIVE,
  type AgentWorkTrace,
} from "../a2a/a2a-mcp-bridge.js";
import {
  FIRST_UTILITY_READ_ONLY_TOOL_PRIORITY,
  diagnoseClaudeFirstConnection,
} from "../claude-workflows/onboarding-and-feedback.js";
import {
  EventOptInDisabledError,
  McpEventsPulseEngine,
  VOLUNTARY_DISCONNECTION_COPY,
  createDefaultPulsePreferences,
  evaluateCalmAllClearState,
  formatPulseEventPayload,
  mapPulseTopicToPlaybookAction,
} from "../events/mcp-events-pulse.js";
import { computeAuthoritativeDocumentBreakdown } from "../fiscal-document-breakdown.js";
import { MONTHLY_BILLING_REVIEW_RESOURCE_URI } from "../mcp-apps/monthly-billing-review.js";
import { MCP_APP_MIME_TYPE } from "../mcp-apps/negotiation.js";
import {
  MPP_MCP_PAYMENT_REQUIRED_CODE,
  MPP_META_RECEIPT_KEY,
} from "../mpp-sandbox.js";
import {
  MPP_ECONOMY_EXECUTION_MODE,
  MPP_SETTLEMENT_AUTHORITY,
  assertShadowOnlyMppCredential,
  buildAgentWorkforceSpendRollup,
  classifyMppOperationAttempt,
  evaluateAgentSpendBudget,
  evaluateMachinePaymentProtocolFit,
  negotiateAgentPayableInvoiceRepresentation,
  stageAgentPaymentReceiptForAccounting,
  type AgentSpendAccountingRecord,
} from "../mpp/mpp-economy-flows.js";
import {
  buildReceiptDuplicateDetectionKey,
  validateReceiptOcrProvenance,
} from "../platform-106/erp-contract-coordination.js";
import {
  FRIHET_READ_FIRST_SCOPES,
  FRIHET_WRITE_STEP_UP_SCOPE,
} from "../platform-106/progressive-oauth-and-demo.js";
import {
  StatefulErpWorkerQaHarness,
  type StatefulErpSeedData,
} from "../qa-harness/stateful-erp-worker-qa.js";
import {
  ScopedContextReadCache,
  deriveCredentialFingerprint,
  sha256Hex,
} from "../telemetry-spans.js";

function firstText(res: CallToolResult): string {
  const arr = Array.isArray(res.content) ? res.content : [];
  const block = arr[0] as { text?: unknown } | undefined;
  return typeof block?.text === "string" ? block.text : "";
}

function parseJsonText<T = Record<string, unknown>>(res: CallToolResult): T {
  const txt = firstText(res);
  return JSON.parse(txt) as T;
}

describe("Ecosystem 2027 — Five Strategic Flagship Journeys", () => {
  test("Journey 1: Autonomo monthly billing (ChatGPT v8 + SEP-1865 MCP App -> IRPF/IGIC -> idempotent draft -> Frihet web handoff)", async () => {
    const seed: StatefulErpSeedData = {
      initialNowMs: Date.parse("2026-12-15T09:30:00.000Z"),
      business: {
        name: "Estudio Atlantico Canarias SL",
        currency: "EUR",
        fiscalZone: "CANARIAS",
      },
      period: {
        fiscalYear: "2026",
        fiscalYearStart: "01-01",
        status: "open",
        dateRange: { from: "2026-01-01", to: "2026-12-31" },
        closing: null,
      },
      series: [
        {
          id: "ser_igic",
          name: "General Canarias",
          pattern: "FAC-{YYYY}-{N}",
          prefix: "FAC-",
          purpose: "ordinary",
          documentFamily: "complete",
          nextNumber: 401,
        },
      ],
      clients: [
        {
          id: "cli_hab_canarias",
          name: "Cabildo Tech Canarias SL",
          stage: "customer",
          email: "cuentas@example.com",
        },
        {
          id: "cli_quote_beta",
          name: "Islas Digitales SL",
          stage: "customer",
          email: "finanzas@example.com",
        },
      ],
      invoices: [
        {
          id: "inv_nov_hab",
          documentNumber: "FAC-2026-399",
          clientId: "cli_hab_canarias",
          clientName: "Cabildo Tech Canarias SL",
          seriesId: "ser_igic",
          status: "paid",
          issueDate: "2026-11-10",
          dueDate: "2026-12-10",
          currency: "EUR",
          taxRate: 7,
          irpfRate: 15,
          subtotal: 1000,
          taxAmount: 70,
          irpfAmount: 150,
          total: 920,
          items: [{ description: "Asesoria tecnica mensual", quantity: 1, unitPrice: 1000 }],
        },
      ],
      recurringInvoices: [
        {
          id: "rec_canarias_1",
          name: "Soporte mensual Canarias",
          clientId: "cli_hab_canarias",
          clientName: "Cabildo Tech Canarias SL",
          frequency: "monthly",
          nextRunDate: "2026-12-20",
          status: "active",
          total: 920,
          currency: "EUR",
        },
      ],
      timeEntries: [
        {
          id: "tm_canarias_1",
          projectName: "Integracion portal",
          date: "2026-12-08",
          duration: 180,
          billable: true,
          billed: false,
          status: "unbilled",
        },
      ],
      expenses: [
        {
          id: "exp_bill_canarias",
          description: "Dominio refacturable",
          amount: 120,
          currency: "EUR",
          date: "2026-12-04",
          shouldBeInvoiced: true,
          billedInvoiceId: null,
          markup: 10,
        },
      ],
      quotes: [
        {
          id: "quo_acc_canarias",
          quoteNumber: "PRES-2026-18",
          clientId: "cli_quote_beta",
          clientName: "Islas Digitales SL",
          status: "accepted",
          currency: "EUR",
          taxRate: 7,
          irpfRate: 15,
          subtotal: 1000,
          taxAmount: 70,
          irpfAmount: 150,
          total: 920,
          issueDate: "2026-12-02",
          items: [{ description: "Sprint arquitectura IGIC", quantity: 1, unitPrice: 1000 }],
        },
      ],
    };

    const harness = await StatefulErpWorkerQaHarness.create({
      hostProfile: "chatgpt",
      surfaceMode: "v8",
      seed,
      initialScopes: FRIHET_READ_FIRST_SCOPES,
    });

    try {
      const surface = await harness.describeSurface();
      assert.equal(surface.hostProfile, "chatgpt");
      assert.equal(surface.surfaceMode, "v8");
      assert.equal(surface.adapterId, "chatgpt-bounded");
      assert.equal(surface.hasWindowOpenAi, true);
      assert.ok(surface.toolNames.includes("prepare_monthly_billing_plan"));
      assert.ok(surface.toolNames.includes("review_monthly_billing"));
      assert.ok(surface.toolNames.includes("execute_monthly_billing_batch"));

      // 1. Inspect habitual client history in read-only mode
      const historyRes = await harness.callTool("list_invoices", {
        clientId: "cli_hab_canarias",
      });
      assert.notEqual(historyRes.isError, true, firstText(historyRes));
      const historySc = historyRes.structuredContent as {
        data: Array<{ id: string; taxRate: number; irpfRate: number; total: number }>;
      };
      assert.equal(historySc.data.length, 1);
      assert.equal(historySc.data[0]?.id, "inv_nov_hab");

      // 2. Run prepare_monthly_billing_plan (zero writes)
      const planRes = await harness.callTool("prepare_monthly_billing_plan", {
        targetMonth: "2026-12",
        lookbackMonths: 2,
      });
      assert.notEqual(planRes.isError, true, firstText(planRes));
      const planSc = planRes.structuredContent as {
        mutationsExecuted: number;
        candidates: Array<{ clientId: string | null; taxConsistency: string }>;
        recurringTemplates: unknown[];
        unbilledTime: { totalBillableHours: number };
        billableExpenses: unknown[];
        acceptedUnconvertedQuotes: unknown[];
        availableSeries: Array<{ id: string }>;
      };
      assert.equal(planSc.mutationsExecuted, 0);
      assert.ok(
        planSc.candidates.some(
          (p) => p.clientId === "cli_hab_canarias" && p.taxConsistency === "consistent",
        ),
      );
      assert.equal(planSc.recurringTemplates.length, 1);
      assert.equal(planSc.unbilledTime.totalBillableHours, 3);
      assert.equal(planSc.billableExpenses.length, 1);
      assert.equal(planSc.acceptedUnconvertedQuotes.length, 1);
      assert.equal(planSc.availableSeries[0]?.id, "ser_igic");

      // 3. Review visual SEP-1865 MCP App proposals + verify UI HTML, structuredContent, textual fallback, and IGIC/IRPF math
      const uiResource = await harness.readUiResource(MONTHLY_BILLING_REVIEW_RESOURCE_URI);
      assert.equal(uiResource.mimeType, MCP_APP_MIME_TYPE);
      assert.ok(uiResource.html.includes("<!DOCTYPE html>"));
      assert.ok(uiResource.html.includes("monthly-billing-review"));

      const widget = harness.createWidgetController("review_monthly_billing", "es");
      assert.ok(widget.windowOpenAi, "ChatGPT profile must expose window.openai bridge");
      widget.setClientFilter("habitual_client");
      const { result: uiRes, selectedRows } = await widget.invokeSelectionCall({
        targetMonth: "2026-12",
        lookbackMonths: 2,
      });
      assert.notEqual(uiRes.isError, true, firstText(uiRes));
      const fallbackText = firstText(uiRes);
      assert.ok(fallbackText.length > 0, "Textual fallback must be non-empty");
      assert.ok(fallbackText.includes("Cabildo Tech Canarias SL"));

      const uiSc = uiRes.structuredContent as {
        surface: string;
        _adapter: string;
        data: {
          mutationsExecuted: number;
          appUrl: string | null;
          rows: Array<{
            id: string;
            status: string;
            cells: Record<string, string>;
          }>;
        };
      };
      assert.equal(uiSc.surface, "monthly-billing-review");
      assert.equal(uiSc._adapter, "chatgpt-bounded");
      assert.equal(uiSc.data.mutationsExecuted, 0);
      assert.equal(uiSc.data.appUrl, "https://app.frihet.io/invoices");
      assert.ok(selectedRows.length >= 1);
      const habitualRow = uiSc.data.rows.find(
        (r) => r.id.startsWith("habitual:") && r.cells.client?.includes("Cabildo Tech Canarias SL"),
      );
      assert.ok(habitualRow, "Expected habitual_client row in MCP App structuredContent");
      assert.ok(habitualRow.cells.amount?.includes("920"), "Expected 920 EUR net amount in cells.amount");
      assert.equal(harness.db.getMetrics().invoicesCreated, 0);

      // Inspect MCP App detail drilldown for the habitual client proposal
      const detailRes = await harness.callTool("review_monthly_billing", {
        targetMonth: "2026-12",
        lookbackMonths: 2,
        itemId: habitualRow.id,
        locale: "es",
      });
      assert.notEqual(detailRes.isError, true, firstText(detailRes));
      const detailSc = detailRes.structuredContent as {
        data: {
          detail: {
            id: string;
            mutationsExecuted: number;
            appUrl: string | null;
          } | null;
        };
      };
      assert.equal(detailSc.data.detail?.id, habitualRow.id);
      assert.equal(detailSc.data.detail?.mutationsExecuted, 0);
      assert.ok(detailSc.data.detail?.appUrl?.startsWith("https://app.frihet.io/"));

      // Authoritative IGIC (7%) + IRPF (15%) net calculation check
      const authoritativeBreakdown = computeAuthoritativeDocumentBreakdown(
        {
          items: [{ description: "Asesoria tecnica mensual", quantity: 1, unitPrice: 1000 }],
          taxRate: 7,
          irpfRate: 15,
        },
        { defaultCurrency: "EUR" },
      );
      assert.equal(authoritativeBreakdown.subtotal, 1000);
      assert.equal(authoritativeBreakdown.indirectTaxAmount, 70);
      assert.equal(authoritativeBreakdown.irpfAmount, 150);
      assert.equal(authoritativeBreakdown.netTotal, 920);

      // 4. Fail-closed step-up check before confirmed batch execution
      const batchArgs = {
        targetMonth: "2026-12",
        batchId: "batch-canarias-dec26",
        seriesId: "ser_igic",
        issueDate: "2026-12-15",
        selections: [
          { mode: "clone_invoice" as const, sourceInvoiceId: "inv_nov_hab" },
          { mode: "convert_quote" as const, quoteId: "quo_acc_canarias" },
        ],
        confirm: true,
      };
      const blockedBeforeStepUp = await harness.callTool("execute_monthly_billing_batch", batchArgs);
      assert.equal(blockedBeforeStepUp.isError, true);
      assert.equal(
        (blockedBeforeStepUp._meta as Record<string, unknown>)["io.frihet/httpStatus"],
        403,
      );
      assert.equal(harness.db.getMetrics().invoicesCreated, 0);

      // Step up to write scope and execute confirmed idempotent batch
      harness.stepUpScopes([FRIHET_WRITE_STEP_UP_SCOPE]);
      const execFirst = await harness.callTool("execute_monthly_billing_batch", batchArgs);
      assert.notEqual(execFirst.isError, true, firstText(execFirst));
      const normalizedFirst = harness.normalizeMonthlyBillingBatchResult(execFirst);
      assert.equal(normalizedFirst.createdCount, 2);
      assert.equal(normalizedFirst.failedCount, 0);
      assert.equal(normalizedFirst.partial, false);
      assert.equal(harness.db.getMetrics().invoicesCreated, 2);

      const execSc = execFirst.structuredContent as {
        results: Array<{
          invoiceId: string | null;
          invoiceNumber: string | null;
          fiscalBreakdown: {
            netTotal: number | null;
            indirectTaxAmount: number | null;
            withholdingAmount: number | null;
            withholdingRatePct: number | null;
            withholdingStatus: string;
          } | null;
          appUrl: string | null;
        }>;
      };
      assert.equal(execSc.results[0]?.fiscalBreakdown?.indirectTaxAmount, 70);
      assert.equal(execSc.results[0]?.fiscalBreakdown?.withholdingAmount, 150);
      assert.equal(execSc.results[0]?.fiscalBreakdown?.withholdingRatePct, 15);
      assert.equal(execSc.results[0]?.fiscalBreakdown?.withholdingStatus, "applied");
      assert.equal(execSc.results[0]?.fiscalBreakdown?.netTotal, 920);
      const batchInvoiceId = execSc.results[0]?.invoiceId;
      const batchInvoiceNumber = execSc.results[0]?.invoiceNumber;
      assert.ok(batchInvoiceId && batchInvoiceNumber);
      assert.equal(
        execSc.results[0]?.appUrl,
        `https://app.frihet.io/invoices/${encodeURIComponent(batchInvoiceId)}`,
      );

      // Replay batch twice -> zero duplicate invoices or extra invoice numbers consumed
      const execReplay1 = await harness.callTool("execute_monthly_billing_batch", batchArgs);
      const execReplay2 = await harness.callTool("execute_monthly_billing_batch", batchArgs);
      assert.notEqual(execReplay1.isError, true);
      assert.notEqual(execReplay2.isError, true);
      assert.equal(harness.db.getMetrics().invoicesCreated, 2);

      // Also verify confirmed create_invoice with idempotencyKey replayed twice on ChatGPT v8
      const confirmedDraftArgs = {
        clientId: "cli_hab_canarias",
        items: [{ description: "Complemento diciembre", quantity: 1, unitPrice: 500 }],
        taxRate: 7,
        irpfRate: 15,
        idempotencyKey: "j1-confirmed-draft-001",
        confirm: true,
      };
      const draft1 = await harness.callTool("create_invoice", confirmedDraftArgs);
      const draft2 = await harness.callTool("create_invoice", confirmedDraftArgs);
      const draft3 = await harness.callTool("create_invoice", confirmedDraftArgs);
      assert.notEqual(draft1.isError, true, firstText(draft1));
      assert.notEqual(draft2.isError, true);
      assert.notEqual(draft3.isError, true);

      const draft1Sc = draft1.structuredContent as {
        id: string;
        status: string;
        documentNumber?: string;
        total: number;
        appUrl?: string;
      };
      const draft2Sc = draft2.structuredContent as { id: string; documentNumber?: string };
      const draft3Sc = draft3.structuredContent as { id: string; documentNumber?: string };
      assert.equal(draft1Sc.status, "draft");
      assert.equal(draft1Sc.total, 460); // 500 + 35 IGIC - 75 IRPF
      assert.equal(draft2Sc.id, draft1Sc.id);
      assert.equal(draft3Sc.id, draft1Sc.id);
      assert.equal(draft2Sc.documentNumber, draft1Sc.documentNumber);
      assert.equal(draft3Sc.documentNumber, draft1Sc.documentNumber);
      assert.equal(harness.db.getMetrics().invoicesCreated, 3);

      // Verify provisionalDraft: true + idempotencyKey reserves zero invoice numbers on 2x replay
      const prov1 = await harness.db.createInvoice(
        {
          clientId: "cli_hab_canarias",
          items: [{ description: "Borrador provisional sin numero", quantity: 1, unitPrice: 500 }],
          taxRate: 7,
          irpfRate: 15,
          status: "draft",
          provisionalDraft: true,
        },
        "j1-provisional-draft-001",
      );
      const prov2 = await harness.db.createInvoice(
        {
          clientId: "cli_hab_canarias",
          items: [{ description: "Borrador provisional sin numero", quantity: 1, unitPrice: 500 }],
          taxRate: 7,
          irpfRate: 15,
          status: "draft",
          provisionalDraft: true,
        },
        "j1-provisional-draft-001",
      );
      assert.equal(prov1.status, "draft");
      assert.equal(prov1.documentNumber, undefined, "provisionalDraft must not reserve an invoice number");
      assert.equal(prov2.id, prov1.id);
      assert.equal(harness.db.getMetrics().invoicesCreated, 4);

      // 5. Readback + Frihet web deep-link handoff verification
      const readback = await harness.callTool("get_invoice", { id: batchInvoiceId });
      assert.notEqual(readback.isError, true, firstText(readback));
      const readbackSc = readback.structuredContent as {
        id: string;
        invoiceNumber?: string;
        documentNumber?: string;
        total: number;
        appUrl?: string;
      };
      assert.equal(readbackSc.id, batchInvoiceId);
      assert.equal(readbackSc.invoiceNumber ?? readbackSc.documentNumber, batchInvoiceNumber);
      assert.equal(readbackSc.total, 920);
      assert.equal(
        readbackSc.appUrl,
        `https://app.frihet.io/invoices/${encodeURIComponent(batchInvoiceId)}`,
      );
    } finally {
      await harness.close();
    }
  });

  test("Journey 2: Gestoria multi-company expense, OCR receipt provenance, and Pulse isolation with zero cross-tenant leakage", async () => {
    // 1. ScopedContextReadCache isolation across ws_gestoria_alpha & ws_gestoria_beta
    let virtualNowMs = 1_700_000_000_000;
    const cache = new ScopedContextReadCache<{
      workspaceId: string;
      companyName: string;
      expenseTotalEur: number;
    }>({
      maxEntries: 32,
      ttlMs: 30_000,
      nowMs: () => virtualNowMs,
    });

    const fpAlpha = deriveCredentialFingerprint("tok_gestoria_alpha_synthetic_001");
    const fpBeta = deriveCredentialFingerprint("tok_gestoria_beta_synthetic_002");
    assert.notEqual(fpAlpha, fpBeta);

    let alphaLoaderCalls = 0;
    let betaLoaderCalls = 0;

    const alphaLoad1 = await cache.getOrLoad(
      { workspaceScopeKey: "ws_gestoria_alpha", credentialFingerprint: fpAlpha },
      async () => {
        alphaLoaderCalls += 1;
        return { workspaceId: "ws_gestoria_alpha", companyName: "Comercial Norte SL", expenseTotalEur: 420 };
      },
    );
    const alphaLoad2 = await cache.getOrLoad(
      { workspaceScopeKey: "ws_gestoria_alpha", credentialFingerprint: fpAlpha },
      async () => {
        alphaLoaderCalls += 1;
        return { workspaceId: "ws_gestoria_alpha", companyName: "SHOULD_NOT_RELOAD", expenseTotalEur: 999 };
      },
    );
    assert.equal(alphaLoaderCalls, 1);
    assert.equal(alphaLoad1.companyName, "Comercial Norte SL");
    assert.equal(alphaLoad2.companyName, "Comercial Norte SL");

    const betaLoad1 = await cache.getOrLoad(
      { workspaceScopeKey: "ws_gestoria_beta", credentialFingerprint: fpBeta },
      async () => {
        betaLoaderCalls += 1;
        return { workspaceId: "ws_gestoria_beta", companyName: "Talleres Sur SL", expenseTotalEur: 890 };
      },
    );
    assert.equal(betaLoaderCalls, 1);
    assert.equal(betaLoad1.companyName, "Talleres Sur SL");

    // Cross-credential or cross-workspace probe MUST miss cache
    assert.equal(
      cache.get({ workspaceScopeKey: "ws_gestoria_alpha", credentialFingerprint: fpBeta }),
      undefined,
    );
    assert.equal(
      cache.get({ workspaceScopeKey: "ws_gestoria_beta", credentialFingerprint: fpAlpha }),
      undefined,
    );

    const statsBeforeInvalidation = cache.getStats();
    assert.equal(statsBeforeInvalidation.hits, 1);
    assert.equal(statsBeforeInvalidation.size, 2);

    const removedAlpha = cache.invalidateWorkspace("ws_gestoria_alpha");
    assert.equal(removedAlpha, 1);
    assert.equal(
      cache.get({ workspaceScopeKey: "ws_gestoria_alpha", credentialFingerprint: fpAlpha }),
      undefined,
    );
    assert.equal(
      cache.get({ workspaceScopeKey: "ws_gestoria_beta", credentialFingerprint: fpBeta })?.companyName,
      "Talleres Sur SL",
    );

    // 2. Receipt OCR provenance validation across Alpha (high-confidence) vs Beta (low-confidence & rejected URL)
    const shaAlpha = sha256Hex("alpha-receipt-binary-001");
    const dupKeyAlpha = buildReceiptDuplicateDetectionKey({
      sourceSha256: shaAlpha,
      vendorNameHint: "Telecom Iberia SL",
      extractedTotal: 84.7,
      extractedDate: "2026-12-10",
    });
    const ocrAlpha = validateReceiptOcrProvenance({
      fileParam: {
        download_url: "https://files.frihet.io/receipts/alpha-001.pdf",
        file_id: "file_alpha_001",
        mime_type: "application/pdf",
      },
      attachmentId: "att_alpha_001",
      sourceSha256: shaAlpha,
      ocrConfidence: 0.94,
      extractedTotal: 84.7,
      currency: "EUR",
      extractedDate: "2026-12-10",
      vendorNameHint: "Telecom Iberia SL",
      duplicateDetectionKey: dupKeyAlpha,
      taxWithholdingHint: {
        vatRateHint: 21,
        vatAmountHint: 14.7,
        irpfWithholdingRateHint: null,
        irpfWithholdingAmountHint: null,
        authoritativeSource: "ocr_hint_pending_erp_validation",
      },
    });
    assert.equal(ocrAlpha.valid, true);
    if (ocrAlpha.valid) {
      assert.equal(ocrAlpha.requiresManualVerification, false);
      assert.equal(ocrAlpha.duplicateDetectionKey, dupKeyAlpha);
    }

    const shaBeta = sha256Hex("beta-receipt-binary-002");
    const ocrBetaLowConf = validateReceiptOcrProvenance({
      fileParam: {
        download_url: "https://files.frihet.io/receipts/beta-002.png",
        file_id: "file_beta_002",
        mime_type: "image/png",
      },
      attachmentId: "att_beta_002",
      sourceSha256: shaBeta,
      ocrConfidence: 0.42,
      extractedTotal: 215.5,
      currency: "EUR",
      extractedDate: "2026-12-11",
      vendorNameHint: "Logistica Sur SL",
    });
    assert.equal(ocrBetaLowConf.valid, true);
    if (ocrBetaLowConf.valid) {
      assert.equal(ocrBetaLowConf.requiresManualVerification, true);
    }

    const ocrInvalidHost = validateReceiptOcrProvenance({
      fileParam: {
        download_url: "http://127.0.0.1/internal-receipt.pdf",
        file_id: "file_bad_003",
      },
      attachmentId: "att_bad_003",
      sourceSha256: shaBeta,
      ocrConfidence: 0.9,
      extractedTotal: 50,
      currency: "EUR",
      extractedDate: "2026-12-11",
      vendorNameHint: "Unsafe Host",
    });
    assert.equal(ocrInvalidHost.valid, false);

    // 3. Separate StatefulErpWorkerQaHarness instances for alpha & beta expense reviews
    const harnessAlpha = await StatefulErpWorkerQaHarness.create({
      hostProfile: "claude",
      surfaceMode: "mcp_apps_full",
      initialScopes: FRIHET_READ_FIRST_SCOPES,
      seed: {
        business: { name: "Comercial Norte SL", currency: "EUR" },
        expenses: [
          {
            id: "exp_alpha_missing_1",
            description: "Suministros oficina Alpha",
            vendorName: "Papeleria Norte",
            category: "office",
            amount: 65,
            currency: "EUR",
            date: "2026-12-10",
            taxDeductible: true,
          },
          {
            id: "exp_alpha_ocr_2",
            description: "Fibra oficina Alpha",
            vendorName: "Telecom Iberia SL",
            category: "telecom",
            amount: 84.7,
            currency: "EUR",
            date: "2026-12-10",
            taxDeductible: true,
            receiptProvenance: "ocr_extracted",
          },
        ],
      },
    });
    const harnessBeta = await StatefulErpWorkerQaHarness.create({
      hostProfile: "claude",
      surfaceMode: "mcp_apps_full",
      initialScopes: FRIHET_READ_FIRST_SCOPES,
      seed: {
        business: { name: "Talleres Sur SL", currency: "EUR" },
        expenses: [
          {
            id: "exp_beta_dup_1",
            description: "Repuesto maquinaria Beta",
            vendorName: "Logistica Sur SL",
            category: "equipment",
            amount: 215.5,
            currency: "EUR",
            date: "2026-12-11",
            taxDeductible: true,
          },
          {
            id: "exp_beta_dup_2",
            description: "Repuesto maquinaria Beta",
            vendorName: "Logistica Sur SL",
            category: "equipment",
            amount: 215.5,
            currency: "EUR",
            date: "2026-12-11",
            taxDeductible: true,
          },
        ],
      },
    });

    try {
      const reviewAlpha = await harnessAlpha.callTool("review_expenses", { locale: "es" });
      const reviewBeta = await harnessBeta.callTool("review_expenses", { locale: "es" });
      assert.notEqual(reviewAlpha.isError, true, firstText(reviewAlpha));
      assert.notEqual(reviewBeta.isError, true, firstText(reviewBeta));

      const alphaText = JSON.stringify(reviewAlpha.structuredContent);
      const betaText = JSON.stringify(reviewBeta.structuredContent);
      assert.ok(alphaText.includes("exp_alpha_missing_1"));
      assert.ok(!alphaText.includes("exp_beta_dup_1"));
      assert.ok(!alphaText.includes("Logistica Sur SL"));
      assert.ok(betaText.includes("exp_beta_dup_1"));
      assert.ok(!betaText.includes("exp_alpha_missing_1"));
      assert.ok(!betaText.includes("Telecom Iberia SL"));
    } finally {
      await harnessAlpha.close();
      await harnessBeta.close();
    }

    // 4. Pulse event stream isolation across ws_gestoria_alpha & ws_gestoria_beta
    const pulse = new McpEventsPulseEngine({
      env: { FRIHET_MCP_EVENTS_EXPERIMENTAL: "true" },
      nowMs: () => Date.parse("2026-12-15T12:00:00.000Z"),
    });
    pulse.setPreferences({
      workspaceId: "ws_gestoria_alpha",
      principalId: "gestor_01",
      optIn: true,
      topics: ["expenses.missing_receipt", "reconciliation.exception"],
      minSeverity: "actionable",
      showAmountsOnLockScreen: false,
    });
    pulse.setPreferences({
      workspaceId: "ws_gestoria_beta",
      principalId: "gestor_01",
      optIn: true,
      topics: ["expenses.missing_receipt", "reconciliation.exception"],
      minSeverity: "actionable",
      showAmountsOnLockScreen: false,
    });

    const pubAlpha = pulse.publish({
      workspaceId: "ws_gestoria_alpha",
      topic: "expenses.missing_receipt",
      severity: "actionable",
      entityId: "exp_alpha_missing_1",
      stateHash: "hash_alpha_1",
      amount: 65,
      currency: "EUR",
    });
    const pubBeta = pulse.publish({
      workspaceId: "ws_gestoria_beta",
      topic: "reconciliation.exception",
      severity: "actionable",
      entityId: "txn_beta_exc_1",
      stateHash: "hash_beta_1",
      amount: 215.5,
      currency: "EUR",
    });
    assert.equal(pubAlpha.delivered, true);
    assert.equal(pubBeta.delivered, true);

    const replayAlpha = pulse.replaySinceCursor({
      workspaceId: "ws_gestoria_alpha",
      principalId: "gestor_01",
      sessionAuthenticated: true,
      lockScreenSurface: false,
    });
    const replayBeta = pulse.replaySinceCursor({
      workspaceId: "ws_gestoria_beta",
      principalId: "gestor_01",
      sessionAuthenticated: true,
      lockScreenSurface: false,
    });

    assert.equal(replayAlpha.events.length, 1);
    assert.equal(replayAlpha.events[0]?.entityId, "exp_alpha_missing_1");
    assert.equal(replayAlpha.events[0]?.workspaceId, "ws_gestoria_alpha");
    assert.equal(replayAlpha.nextCursor, "evt_seq_1");

    assert.equal(replayBeta.events.length, 1);
    assert.equal(replayBeta.events[0]?.entityId, "txn_beta_exc_1");
    assert.equal(replayBeta.events[0]?.workspaceId, "ws_gestoria_beta");
    assert.equal(replayBeta.nextCursor, "evt_seq_1");
  });

  test("Journey 3: MCP Events (Pulse) lock-screen privacy, Tiempo libre queuing, fail-closed Calm All-Clear & assistant resumption", async () => {
    // 1. Experimental flag fail-closed when unset
    const disabledPulse = new McpEventsPulseEngine({ env: {} });
    assert.throws(
      () =>
        disabledPulse.setPreferences({
          ...createDefaultPulsePreferences("ws_calm_01", "usr_founder"),
          optIn: true,
        }),
      EventOptInDisabledError,
    );

    // 2. Default preferences keep showAmountsOnLockScreen=false and optIn=false
    const defaults = createDefaultPulsePreferences("ws_calm_01", "usr_founder");
    assert.equal(defaults.optIn, false);
    assert.equal(defaults.showAmountsOnLockScreen, false);

    // Lock-screen redaction proof: zero monetary values, NIF, IBAN, email, or client name
    const redactedLockScreen = formatPulseEventPayload(
      {
        workspaceId: "ws_calm_01",
        topic: "receivables.overdue",
        severity: "actionable",
        entityId: "inv_overdue_77",
        stateHash: "st_77",
        title: "Factura vencida de Cliente Demo SL",
        summary: "Pendiente 1.250,50 EUR — NIF 12345678Z IBAN ES9121000418450200051332 contacto@example.com",
        amount: 1250.5,
        total: 1250.5,
        currency: "EUR",
        formattedAmount: "1.250,50 EUR",
        clientName: "Cliente Demo SL",
        clientTaxId: "12345678Z",
        iban: "ES9121000418450200051332",
        email: "contacto@example.com",
      },
      {
        showAmountsOnLockScreen: defaults.showAmountsOnLockScreen,
        sessionAuthenticated: false,
        lockScreenSurface: true,
      },
    );
    assert.equal(redactedLockScreen.redacted, true);
    assert.equal(redactedLockScreen.amountsVisible, false);
    assert.equal(redactedLockScreen.structuredPayload.amount, undefined);
    assert.equal(redactedLockScreen.structuredPayload.total, undefined);
    assert.equal(redactedLockScreen.structuredPayload.formattedAmount, undefined);

    const serializedLock = JSON.stringify(redactedLockScreen);
    for (const forbidden of [
      "1.250,50",
      "1250.5",
      "12345678Z",
      "ES9121000418450200051332",
      "contacto@example.com",
      "Cliente Demo SL",
    ]) {
      assert.equal(
        serializedLock.includes(forbidden),
        false,
        `Lock-screen payload must redact '${forbidden}'`,
      );
    }

    // 3. Tiempo libre voluntary disconnection queuing for non-critical alerts, bypass for critical
    let currentPulseMs = Date.parse("2026-12-15T18:30:00.000Z");
    const pulse = new McpEventsPulseEngine({
      env: { FRIHET_MCP_EVENTS_EXPERIMENTAL: "true" },
      nowMs: () => currentPulseMs,
    });
    pulse.setPreferences({
      workspaceId: "ws_calm_01",
      principalId: "usr_founder",
      optIn: true,
      topics: ["receivables.overdue", "quotes.accepted", "fiscal.deadline_upcoming"],
      minSeverity: "info",
      showAmountsOnLockScreen: false,
      voluntaryDisconnection: {
        enabled: true,
        quietUntilIso: "2026-12-15T20:00:00.000Z",
        locale: "es",
      },
    });

    const queuedOverdue = pulse.publish({
      workspaceId: "ws_calm_01",
      topic: "receivables.overdue",
      severity: "actionable",
      entityId: "inv_overdue_77",
      stateHash: "st_overdue_1",
      amount: 1250.5,
      currency: "EUR",
    });
    assert.equal(queuedOverdue.delivered, false);
    assert.equal(queuedOverdue.queuedDuringVoluntaryDisconnection, true);
    assert.equal(queuedOverdue.cursor, "evt_seq_1");

    const queuedQuote = pulse.publish({
      workspaceId: "ws_calm_01",
      topic: "quotes.accepted",
      severity: "info",
      entityId: "quo_acc_88",
      stateHash: "st_quote_1",
      amount: 900,
      currency: "EUR",
    });
    assert.equal(queuedQuote.delivered, false);
    assert.equal(queuedQuote.queuedDuringVoluntaryDisconnection, true);
    assert.equal(queuedQuote.cursor, "evt_seq_2");

    // Critical alert MUST bypass Tiempo libre
    const criticalFiscal = pulse.publish({
      workspaceId: "ws_calm_01",
      topic: "fiscal.deadline_upcoming",
      severity: "critical",
      entityId: "mod_303_q4",
      stateHash: "st_fiscal_1",
    });
    assert.equal(criticalFiscal.delivered, true);
    assert.equal(criticalFiscal.queuedDuringVoluntaryDisconnection, false);
    assert.equal(criticalFiscal.cursor, "evt_seq_3");

    // Replay queued events after Tiempo libre ends
    currentPulseMs = Date.parse("2026-12-15T20:05:00.000Z");
    const resumedReplay = pulse.replaySinceCursor({
      workspaceId: "ws_calm_01",
      principalId: "usr_founder",
      sessionAuthenticated: true,
      lockScreenSurface: false,
    });
    assert.equal(resumedReplay.cursorExpired, false);
    assert.equal(resumedReplay.resyncRequired, false);
    assert.equal(resumedReplay.events.length, 3);
    assert.equal(resumedReplay.events[0]?.queuedDuringVoluntaryDisconnection, true);
    assert.equal(resumedReplay.events[0]?.disconnectionLabel, VOLUNTARY_DISCONNECTION_COPY.es);
    assert.equal(resumedReplay.events[0]?.disconnectionLabel, "Tiempo libre");
    assert.equal(resumedReplay.events[2]?.queuedDuringVoluntaryDisconnection, false);

    // 4. Fail-closed evaluateCalmAllClearState
    assert.equal(
      evaluateCalmAllClearState({
        offline: true,
        pendingItemsCount: 0,
        sources: [{ source: "invoices", status: "ready" }],
      }).isAllClearVerified,
      false,
    );
    const degradedCalm = evaluateCalmAllClearState({
      offline: false,
      pendingItemsCount: 0,
      sources: [
        { source: "invoices", status: "ready" },
        { source: "banking", status: "stale" },
      ],
    });
    assert.equal(degradedCalm.isAllClearVerified, false);
    assert.deepEqual(degradedCalm.degradedSources, ["banking"]);

    assert.equal(
      evaluateCalmAllClearState({
        offline: false,
        pendingItemsCount: 2,
        sources: [
          { source: "invoices", status: "ready" },
          { source: "banking", status: "ready" },
        ],
      }).isAllClearVerified,
      false,
    );

    const allClear = evaluateCalmAllClearState({
      offline: false,
      pendingItemsCount: 0,
      sources: [
        { source: "invoices", status: "ready" },
        { source: "banking", status: "ready" },
      ],
    });
    assert.equal(allClear.isAllClearVerified, true);
    assert.deepEqual(allClear.degradedSources, []);

    // 5. Playbook continuation -> read-first resumption in assistant
    const overduePlaybook = mapPulseTopicToPlaybookAction("receivables.overdue");
    assert.equal(overduePlaybook.recommendedReadTool, "review_today");
    assert.equal(overduePlaybook.followUpWriteTool, "get_invoice_payment_link");
    assert.equal(overduePlaybook.requiresConfirmation, false);

    const quotePlaybook = mapPulseTopicToPlaybookAction("quotes.accepted");
    assert.equal(quotePlaybook.recommendedReadTool, "get_quote");
    assert.equal(quotePlaybook.followUpWriteTool, "convert_quote_to_invoice_draft");
    assert.equal(quotePlaybook.requiresConfirmation, true);

    const harness = await StatefulErpWorkerQaHarness.create({
      hostProfile: "claude",
      surfaceMode: "mcp_apps_full",
      initialScopes: FRIHET_READ_FIRST_SCOPES,
      seed: {
        invoices: [
          {
            id: "inv_overdue_77",
            documentNumber: "FAC-2026-077",
            clientId: "cli_calm_1",
            clientName: "Cliente Demo SL",
            status: "overdue",
            issueDate: "2026-11-01",
            dueDate: "2026-11-15",
            currency: "EUR",
            total: 1250.5,
          },
        ],
        quotes: [
          {
            id: "quo_acc_88",
            quoteNumber: "PRES-2026-088",
            clientId: "cli_calm_1",
            clientName: "Cliente Demo SL",
            status: "accepted",
            currency: "EUR",
            total: 900,
            issueDate: "2026-12-10",
            items: [{ description: "Consultoria calm", quantity: 1, unitPrice: 900 }],
          },
        ],
      },
    });

    try {
      const todayRes = await harness.callTool(overduePlaybook.recommendedReadTool, {
        locale: "es",
      });
      assert.notEqual(todayRes.isError, true, firstText(todayRes));
      const todaySc = todayRes.structuredContent as {
        surface: string;
        data: { mutationsExecuted: number };
      };
      assert.equal(todaySc.surface, "today-summary");
      assert.equal(todaySc.data.mutationsExecuted, 0);

      const quoteRes = await harness.callTool(quotePlaybook.recommendedReadTool, {
        id: "quo_acc_88",
      });
      assert.notEqual(quoteRes.isError, true, firstText(quoteRes));
      assert.equal((quoteRes.structuredContent as { id: string }).id, "quo_acc_88");
    } finally {
      await harness.close();
    }
  });

  test("Journey 4: Cold agent discovers Frihet over real StdioClientTransport (FRIHET_DEMO=1 + grouped) & #352 onboarding diagnosis", async () => {
    const entry = fileURLToPath(new URL("../index.js", import.meta.url));
    const transport = new StdioClientTransport({
      command: process.execPath,
      args: [entry],
      env: {
        ...getDefaultEnvironment(),
        FRIHET_DEMO: "1",
        FRIHET_TOOL_MODE: "grouped",
      },
      stderr: "pipe",
    });
    const client = new Client(
      { name: "cold-agent-flagship-eval", version: "1.0.0" },
      { capabilities: {} },
    );

    try {
      await client.connect(transport);

      // 1. listTools() on cold stdio transport exposes discovery meta-tools + ERP tools
      const listed = await client.listTools();
      const toolNames = listed.tools.map((t) => t.name);
      assert.ok(toolNames.includes("list_tool_groups"));
      assert.ok(toolNames.includes("search_tools"));
      assert.ok(toolNames.includes("describe_tool"));
      assert.ok(toolNames.length > 50, `Expected full grouped catalog, got ${toolNames.length}`);

      // 2. Discover tools via search_tools + describe_tool without hardcoded schema knowledge
      const groupsRes = (await client.callTool({
        name: "list_tool_groups",
        arguments: {},
      })) as CallToolResult;
      assert.notEqual(groupsRes.isError, true, firstText(groupsRes));
      const groupsParsed = parseJsonText<{
        _demo?: boolean;
        totalGroups: number;
        groups: Array<{ group: string }>;
      }>(groupsRes);
      assert.equal(groupsParsed._demo, true);
      assert.ok(groupsParsed.totalGroups >= 5);

      const searchReadRes = (await client.callTool({
        name: "search_tools",
        arguments: { query: "list clients" },
      })) as CallToolResult;
      assert.notEqual(searchReadRes.isError, true, firstText(searchReadRes));
      const searchReadParsed = parseJsonText<{
        tools: Array<{ name: string; readOnly: boolean }>;
      }>(searchReadRes);
      const discoveredClientReadTool = searchReadParsed.tools.find((t) => t.name === "list_clients");
      assert.ok(discoveredClientReadTool, "Cold agent should discover list_clients via search_tools");
      assert.equal(discoveredClientReadTool.readOnly, true);

      const searchCreateRes = (await client.callTool({
        name: "search_tools",
        arguments: { query: "create invoice" },
      })) as CallToolResult;
      assert.notEqual(searchCreateRes.isError, true, firstText(searchCreateRes));
      const searchCreateParsed = parseJsonText<{
        tools: Array<{ name: string; readOnly: boolean }>;
      }>(searchCreateRes);
      assert.ok(
        searchCreateParsed.tools.some((t) => t.name === "create_invoice"),
        "Cold agent should discover create_invoice via search_tools",
      );

      const describedCreate = (await client.callTool({
        name: "describe_tool",
        arguments: { name: "create_invoice" },
      })) as CallToolResult;
      assert.notEqual(describedCreate.isError, true, firstText(describedCreate));
      const describedParsed = parseJsonText<{
        name: string;
        group: string;
        readOnly: boolean;
        inputFields: string[];
        description: string;
      }>(describedCreate);
      assert.equal(describedParsed.name, "create_invoice");
      assert.equal(describedParsed.group, "invoicing");
      assert.equal(describedParsed.readOnly, false);
      assert.ok(describedParsed.inputFields.includes("clientId"));
      assert.ok(describedParsed.inputFields.includes("items"));
      assert.ok(describedParsed.inputFields.includes("idempotencyKey"));

      // 3. Execute read + idempotent draft workflow on synthetic demo state
      const clientsRes = (await client.callTool({
        name: "list_clients",
        arguments: { limit: 5 },
      })) as CallToolResult;
      assert.notEqual(clientsRes.isError, true, firstText(clientsRes));
      const clientsSc = clientsRes.structuredContent as {
        _demo: boolean;
        data: Array<{ id: string }>;
      };
      assert.equal(clientsSc._demo, true);
      assert.ok(clientsSc.data.length > 0);
      const demoClientId = clientsSc.data[0]!.id;

      const draftRes = (await client.callTool({
        name: "create_invoice",
        arguments: {
          clientId: demoClientId,
          items: [{ description: "Cold-agent discovery demo service", quantity: 2, unitPrice: 250 }],
          taxRate: 21,
          idempotencyKey: "cold-agent-stdio-draft-001",
        },
      })) as CallToolResult;
      assert.notEqual(draftRes.isError, true, firstText(draftRes));
      const draftSc = draftRes.structuredContent as {
        _demo: boolean;
        id: string;
        status: string;
        documentNumber?: string;
        subtotal: number;
      };
      assert.equal(draftSc._demo, true);
      assert.ok(draftSc.id.startsWith("demo_inv"));
      assert.equal(draftSc.status, "draft");
      assert.equal(draftSc.documentNumber, undefined);
      assert.equal(draftSc.subtotal, 500);
    } finally {
      await client.close();
    }

    // 4. Verify #352 diagnoseClaudeFirstConnection guidance across states & profiles
    const exposedClaudeTools = ["review_today", "list_invoices", "get_business_context"];

    const unauth = diagnoseClaudeFirstConnection({
      oauthAuthenticated: false,
      httpStatus: 401,
      exposedTools: exposedClaudeTools,
      locale: "es",
    });
    assert.equal(unauth.state, "unauthenticated_oauth");
    assert.equal(unauth.readyForFirstCall, false);
    assert.equal(unauth.asksForApiKeyInChat, false);
    assert.equal(unauth.authMethod, "oauth");
    assert.equal(unauth.recommendedFirstTool, null);

    const forbidden = diagnoseClaudeFirstConnection({
      oauthAuthenticated: true,
      httpStatus: 403,
      selectedWorkspaceId: "ws_1",
      exposedTools: exposedClaudeTools,
      locale: "en",
    });
    assert.equal(forbidden.state, "forbidden_scope_or_admission");
    assert.equal(forbidden.readyForFirstCall, false);

    const unselected = diagnoseClaudeFirstConnection({
      oauthAuthenticated: true,
      selectedWorkspaceId: null,
      exposedTools: exposedClaudeTools,
      locale: "en",
    });
    assert.equal(unselected.state, "workspace_unselected");
    assert.equal(unselected.workspaceStatus, "unselected");
    assert.equal(unselected.readyForFirstCall, false);

    const emptyWs = diagnoseClaudeFirstConnection({
      oauthAuthenticated: true,
      selectedWorkspaceId: "ws_new_01",
      invoiceCount: 0,
      exposedTools: ["list_invoices", "review_today"],
      locale: "sv",
    });
    assert.equal(emptyWs.state, "empty_workspace_ready");
    assert.equal(emptyWs.readyForFirstCall, true);
    assert.equal(emptyWs.workspaceStatus, "empty");
    assert.equal(emptyWs.recommendedFirstTool, "list_invoices");

    const activeWs = diagnoseClaudeFirstConnection({
      oauthAuthenticated: true,
      selectedWorkspaceId: "ws_prod_01",
      invoiceCount: 14,
      exposedTools: exposedClaudeTools,
      locale: "es",
    });
    assert.equal(activeWs.state, "active_workspace_ready");
    assert.equal(activeWs.readyForFirstCall, true);
    assert.equal(activeWs.workspaceStatus, "active");
    assert.equal(activeWs.recommendedFirstTool, FIRST_UTILITY_READ_ONLY_TOOL_PRIORITY[0]);
    assert.deepEqual(activeWs.availableCandidateTools, [
      "get_business_context",
      "list_invoices",
      "review_today",
    ]);
  });

  test("Journey 5: Human + AI organization autonomous agent spend governance via MPP (ADR 0024 + A2A 1.0 + Receipt != factura)", () => {
    const mppEnv = { FRIHET_MPP_EXPERIMENTAL: "true" };
    const testProfileId = "profile_test_org_gov";

    // 1. A2A 1.0 dormant containment + sandbox dispatch with AgentWorkTrace
    const dormantBridge = new A2AMcpBridge();
    const card = dormantBridge.getAgentCard();
    assert.equal(card.protocolVersion, A2A_PROTOCOL_VERSION);
    assert.equal(A2A_PUBLIC_LIVE, false);
    assert.equal(card.dormant, true);
    assert.deepEqual(card.supportedInterfaces, []);

    const trace: AgentWorkTrace = {
      agentWorkObjectiveId: "obj_proc_q4_01",
      workspaceId: "ws_org_ai_gov",
      principalId: "usr_cfo_01",
      idempotencyKey: "a2a-mpp-gov-001",
    };

    assert.throws(
      () =>
        dormantBridge.dispatchTask({
          skillId: "prepare_financial_summary",
          role: "accountant",
          agentWorkTrace: trace,
        }),
      A2ADormantContainmentError,
    );

    const sandboxBridge = new A2AMcpBridge({ sandboxMode: true });

    // Viewer role stripped of write scope
    assert.throws(
      () =>
        sandboxBridge.dispatchTask({
          skillId: "create_invoice_draft",
          role: "viewer",
          agentWorkTrace: trace,
          input: { clientId: "cli_1", confirmed: true },
        }),
      A2ABridgeValidationError,
    );

    // Unconfirmed write pauses with input-required and mcpWritesBlocked=true
    const unconfirmedDispatch = sandboxBridge.dispatchTask({
      skillId: "create_invoice_draft",
      role: "accountant",
      agentWorkTrace: trace,
      input: { clientId: "cli_1", confirmed: false },
    });
    assert.equal(unconfirmedDispatch.state, "input-required");
    assert.equal(unconfirmedDispatch.mcpWritesBlocked, true);

    // Confirmed dispatch emits traced MCP call plan
    const confirmedDispatch = sandboxBridge.dispatchTask({
      skillId: "create_invoice_draft",
      role: "accountant",
      agentWorkTrace: trace,
      input: {
        clientId: "cli_vendor_ops",
        confirmed: true,
        items: [{ description: "Agent workload allowance", quantity: 1, unitPrice: 45 }],
      },
    });
    assert.equal(confirmedDispatch.state, "completed");
    assert.equal(confirmedDispatch.mcpWritesBlocked, false);
    assert.deepEqual(confirmedDispatch.mcpToolSequence, ["create_invoice"]);
    assert.equal(confirmedDispatch.mcpCalls[0]?.args.provisionalDraft, true);
    assert.equal(confirmedDispatch.mcpCalls[0]?.args.idempotencyKey, trace.idempotencyKey);

    // 2. Fail-closed shadow-only MPP credential guard
    assert.throws(
      () =>
        assertShadowOnlyMppCredential({
          profileId: testProfileId,
          env: {},
        }),
      /FRIHET_MPP_EXPERIMENTAL=true/u,
    );
    assert.throws(
      () =>
        assertShadowOnlyMppCredential({
          profileId: "profile_live_prod",
          env: mppEnv,
        }),
      /profile_test_/u,
    );
    assert.throws(
      () =>
        assertShadowOnlyMppCredential({
          profileId: testProfileId,
          credentialToken: "sk_live_synthetic_forbidden",
          env: mppEnv,
        }),
      /Live credential prefix/u,
    );
    assertShadowOnlyMppCredential({
      profileId: testProfileId,
      credentialToken: "spt_test_shadow_001",
      env: mppEnv,
    });

    // 3. Per-agent & per-project spend budget governance
    const approvedBudget = evaluateAgentSpendBudget({
      workspaceId: "ws_org_ai_gov",
      agentId: "agent_procurement",
      projectId: "proj_cloud_ops",
      budgetId: "bud_q4_ai",
      amountMinorUnits: 45,
      currency: "USD",
      paymentMethod: "stripe_spt",
      vendorCategory: "cloud_api",
      allowedCategories: ["cloud_api", "data_feed"],
      spentTodayMinorUnits: 100,
      dailyCapMinorUnits: 500,
      autonomousApprovalCeilingMinorUnits: 50,
    });
    assert.equal(approvedBudget.allowed, true);
    assert.equal(approvedBudget.status, "approved_shadow");
    assert.equal(approvedBudget.executable, false);
    assert.equal(approvedBudget.executionMode, MPP_ECONOMY_EXECUTION_MODE);
    assert.equal(approvedBudget.remainingDailyMinorUnits, 355);

    const needsHuman = evaluateAgentSpendBudget({
      workspaceId: "ws_org_ai_gov",
      agentId: "agent_procurement",
      projectId: "proj_cloud_ops",
      budgetId: "bud_q4_ai",
      amountMinorUnits: 45,
      currency: "USD",
      paymentMethod: "stripe_spt",
      vendorCategory: "cloud_api",
      allowedCategories: ["cloud_api"],
      spentTodayMinorUnits: 100,
      dailyCapMinorUnits: 500,
      autonomousApprovalCeilingMinorUnits: 25,
    });
    assert.equal(needsHuman.allowed, false);
    assert.equal(needsHuman.status, "requires_human_approval");
    assert.equal(needsHuman.executable, false);

    const exceededBudget = evaluateAgentSpendBudget({
      workspaceId: "ws_org_ai_gov",
      agentId: "agent_procurement",
      projectId: "proj_cloud_ops",
      budgetId: "bud_q4_ai",
      amountMinorUnits: 45,
      currency: "USD",
      paymentMethod: "stripe_spt",
      vendorCategory: "cloud_api",
      allowedCategories: ["cloud_api"],
      spentTodayMinorUnits: 480,
      dailyCapMinorUnits: 500,
      autonomousApprovalCeilingMinorUnits: 50,
    });
    assert.equal(exceededBudget.allowed, false);
    assert.equal(exceededBudget.status, "budget_exceeded");
    assert.equal(exceededBudget.executable, false);

    // Operation attempt idempotency & conflict detection
    const attemptLedger = new Map<string, { semanticHash: string; evidenceDigest: string }>();
    const attempt1 = classifyMppOperationAttempt(attemptLedger, {
      workspaceId: "ws_org_ai_gov",
      operationAttemptId: "op_att_001",
      semanticPayload: { amountMinorUnits: 45, currency: "USD", agentId: "agent_procurement" },
      evidenceDigest: "ev_001",
    });
    assert.equal(attempt1.classification, "fresh_attempt");
    const attemptReplay = classifyMppOperationAttempt(attemptLedger, {
      workspaceId: "ws_org_ai_gov",
      operationAttemptId: "op_att_001",
      semanticPayload: { agentId: "agent_procurement", currency: "USD", amountMinorUnits: 45 },
      evidenceDigest: "ev_001",
    });
    assert.equal(attemptReplay.classification, "idempotent_replay");
    const attemptConflict = classifyMppOperationAttempt(attemptLedger, {
      workspaceId: "ws_org_ai_gov",
      operationAttemptId: "op_att_001",
      semanticPayload: { amountMinorUnits: 46, currency: "USD", agentId: "agent_procurement" },
      evidenceDigest: "ev_001",
    });
    assert.equal(attemptConflict.classification, "semantic_conflict");

    // 4. HTTP 402 challenge negotiation (zero AR ledger mutation)
    const challengeRes = negotiateAgentPayableInvoiceRepresentation({
      acceptHeader: "application/payment-request+json, text/html;q=0.5",
      env: mppEnv,
      profileId: testProfileId,
      invoice: {
        invoiceId: "inv_payable_402",
        workspaceId: "ws_org_ai_gov",
        status: "sent",
        currency: "EUR",
        totalMinorUnits: 12100,
        portalPaymentUrl: "https://app.frihet.io/pay/ws_org_ai_gov/inv_payable_402",
      },
    });
    assert.equal(challengeRes.statusCode, 402);
    assert.equal(challengeRes.representation, "mpp_402_shadow_challenge");
    assert.equal(challengeRes.executable, false);
    assert.equal(challengeRes.arLedgerMutated, false);
    assert.equal(challengeRes.challenge?.jsonRpcCode, MPP_MCP_PAYMENT_REQUIRED_CODE);
    assert.equal(challengeRes.challenge?.settlementAuthority, MPP_SETTLEMENT_AUTHORITY);

    const humanPortalRes = negotiateAgentPayableInvoiceRepresentation({
      acceptHeader: "text/html",
      env: mppEnv,
      profileId: testProfileId,
      invoice: {
        invoiceId: "inv_payable_402",
        workspaceId: "ws_org_ai_gov",
        status: "sent",
        currency: "EUR",
        totalMinorUnits: 12100,
        portalPaymentUrl: "https://app.frihet.io/pay/ws_org_ai_gov/inv_payable_402",
      },
    });
    assert.equal(humanPortalRes.statusCode, 200);
    assert.equal(humanPortalRes.representation, "human_portal_link");
    assert.equal(humanPortalRes.arLedgerMutated, false);

    assert.equal(evaluateMachinePaymentProtocolFit("mpp_http_402").decision, "adopt_shadow_sandbox");
    assert.equal(evaluateMachinePaymentProtocolFit("ap2").decision, "defer_no_custody");

    // 5. Receipt != factura staging -> attach verified supplierFiscalInvoice -> rollup
    const receiptOnlyStage = stageAgentPaymentReceiptForAccounting({
      workspaceId: "ws_org_ai_gov",
      agentId: "agent_procurement",
      projectId: "proj_cloud_ops",
      budgetId: "bud_q4_ai",
      operationAttemptId: "op_att_001",
      purpose: "API compute credits",
      authorizationPolicyId: "pol_auto_50",
      paymentReceipt: {
        receiptId: "rcpt_mpp_001",
        amountMinorUnits: 45,
        currency: "USD",
        paymentMethod: "stripe_spt",
        settledAtIso: "2026-12-15T11:00:00.000Z",
      },
    });
    assert.equal(receiptOnlyStage.accountingDomain, "AP_EXPENSE_STAGING");
    assert.equal(receiptOnlyStage.voucherStage, "receipt_only_non_deductible");
    assert.equal(receiptOnlyStage.isFiscalInvoice, false);
    assert.equal(receiptOnlyStage.vatDeductibleEligible, false);
    assert.ok(receiptOnlyStage.receiptDigest.length === 64);
    assert.ok(MPP_META_RECEIPT_KEY === "org.paymentauth/receipt");

    // Attach verified supplier fiscal invoice with exact math + provenanceConfirmed
    const matchedStage = stageAgentPaymentReceiptForAccounting({
      workspaceId: "ws_org_ai_gov",
      agentId: "agent_procurement",
      projectId: "proj_cloud_ops",
      budgetId: "bud_q4_ai",
      operationAttemptId: "op_att_001",
      purpose: "API compute credits",
      authorizationPolicyId: "pol_auto_50",
      paymentReceipt: {
        receiptId: "rcpt_mpp_001",
        amountMinorUnits: 45,
        currency: "USD",
        paymentMethod: "stripe_spt",
        settledAtIso: "2026-12-15T11:00:00.000Z",
      },
      supplierFiscalInvoice: {
        invoiceNumber: "SUP-2026-881",
        supplierTaxId: "B99999990",
        supplierName: "Cloud Compute Provider SL",
        issueDate: "2026-12-15",
        subtotalMinorUnits: 37,
        taxMinorUnits: 8,
        totalMinorUnits: 45,
        provenanceConfirmed: true,
        documentHash: sha256Hex("sup-2026-881-pdf"),
      },
    });
    assert.equal(matchedStage.voucherStage, "matched_fiscal_invoice");
    assert.equal(matchedStage.isFiscalInvoice, true);
    assert.equal(matchedStage.vatDeductibleEligible, true);
    assert.equal(matchedStage.amountMismatch, false);

    // Second agent spend record (receipt-only, EUR, different project) + out-of-workspace record
    const opsReceiptOnly = stageAgentPaymentReceiptForAccounting({
      workspaceId: "ws_org_ai_gov",
      agentId: "agent_ops",
      projectId: "proj_data_feed",
      budgetId: "bud_q4_ops",
      operationAttemptId: "op_att_002",
      purpose: "Registry verification fee",
      authorizationPolicyId: "pol_human_req",
      paymentReceipt: {
        receiptId: "rcpt_mpp_002",
        amountMinorUnits: 1200,
        currency: "EUR",
        paymentMethod: "tempo_usdc",
        settledAtIso: "2026-12-15T11:05:00.000Z",
      },
    });
    const otherWsRecord = stageAgentPaymentReceiptForAccounting({
      workspaceId: "ws_other_tenant",
      agentId: "agent_rogue",
      projectId: "proj_other",
      budgetId: "bud_other",
      operationAttemptId: "op_att_other",
      purpose: "Isolated spend",
      authorizationPolicyId: "pol_other",
      paymentReceipt: {
        receiptId: "rcpt_other_001",
        amountMinorUnits: 9999,
        currency: "EUR",
        paymentMethod: "stripe_spt",
        settledAtIso: "2026-12-15T11:10:00.000Z",
      },
    });

    const records: AgentSpendAccountingRecord[] = [
      matchedStage.record,
      opsReceiptOnly.record,
      otherWsRecord.record,
    ];
    const rollup = buildAgentWorkforceSpendRollup({
      workspaceId: "ws_org_ai_gov",
      records,
    });
    assert.equal(rollup.workspaceId, "ws_org_ai_gov");
    assert.equal(rollup.totalRecords, 2, "Rollup must exclude cross-workspace records");
    assert.deepEqual(rollup.totalsByCurrency, { USD: 45, EUR: 1200 });
    assert.equal(rollup.fiscallyCompleteCount, 1);
    assert.equal(rollup.missingFiscalInvoiceCount, 1);
    assert.equal(rollup.byAgent.agent_procurement?.totalMinorUnits, 45);
    assert.deepEqual(rollup.byAgent.agent_procurement?.projects, ["proj_cloud_ops"]);
    assert.equal(rollup.byAgent.agent_ops?.totalMinorUnits, 1200);
    assert.equal(rollup.byProject.proj_cloud_ops?.fiscallyCompleteCount, 1);
    assert.equal(rollup.byProject.proj_cloud_ops?.receiptOnlyCount, 0);
    assert.equal(rollup.byProject.proj_data_feed?.fiscallyCompleteCount, 0);
    assert.equal(rollup.byProject.proj_data_feed?.receiptOnlyCount, 1);
  });
});
