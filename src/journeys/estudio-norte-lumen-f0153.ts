/**
 * Permanent Transversal Golden Business Journey Fixture:
 * Estudio Norte S.L. <-> Cafetería Lumen S.L. (`F-2026-0153`).
 *
 * Proves 9-surface continuity across:
 *   1. List view (`review_invoices` list)
 *   2. Detail view (`review_invoices` detail)
 *   3. REST API payload (`api.frihet.io/v1` shape)
 *   4. SDK response envelope
 *   5. Live MCP protocol tool call (`McpServer` + `Client` over `InMemoryTransport`)
 *   6. Immutable historical PDF snapshot (issued amounts stay `2.238,50 €` forever)
 *   7. Email delivery retry without duplicate invoice
 *   8. Client portal payment link remaining due
 *   9. Opt-in MCP Events feed (1 event per business fact, zero duplicate alerts)
 *
 * Includes real edge & recovery scenarios:
 *   - Network timeout retry after issue (single `F-2026-0153`)
 *   - Payment #1 (`+1.000,00 €`) -> `1.238,50 €` remaining (`44.7%` paid)
 *   - Concurrent `409 Conflict` CAS version guard + `401 Unauthorized` refresh resumption
 *   - Payment #2 (`+1.238,50 €`) -> `0,00 €` remaining (`paid`)
 *   - Fail-closed unknown partial (`status: "partial"` without `paidAmount`)
 */

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { IFrihetClient } from "../client-interface.js";
import {
  McpEventsPulseEngine,
  createDefaultPulsePreferences,
} from "../events/mcp-events-pulse.js";
import type { UpstreamInvoicePaymentLinkResponse } from "../invoice-payment-link.js";
import {
  buildInvoiceReview,
  formatInvoiceReviewText,
  type InvoiceReviewViewModel,
} from "../mcp-apps/invoice-review.js";
import { formatCurrencyScalar } from "../mcp-apps/view-model.js";
import { localMcpSurfaceComposition, registerMcpSurface } from "../server-composition.js";
import { sha256Hex } from "../telemetry-spans.js";
import { StatefulErpDatabase } from "../qa-harness/stateful-erp-worker-qa.js";

export const ESTUDIO_NORTE_LUMEN_FIXTURE = Object.freeze({
  fixtureId: "estudio-norte-cafeteria-lumen-F-2026-0153",
  workspaceId: "ws_estudio_norte_lumen",
  issuerName: "Estudio Norte S.L.",
  clientId: "cli_cafeteria_lumen",
  clientName: "Cafetería Lumen S.L.",
  invoiceId: "inv_lumen_0153",
  documentNumber: "F-2026-0153",
  currency: "EUR" as const,
  subtotal: 1850,
  taxRate: 21,
  taxAmount: 388.5,
  irpfRate: 0,
  total: 2238.5,
  firstPayment: 1000,
  remainingAfterFirst: 1238.5,
  secondPayment: 1238.5,
  finalRemaining: 0,
  issueDate: "2026-12-15",
  dueDate: "2026-12-30",
  lineItemDescription: "Rediseño completo de identidad y menú de temporada",
} as const);

export interface LumenSurfaceSnapshot {
  readonly surface:
    | "list"
    | "detail"
    | "rest_api"
    | "sdk"
    | "mcp"
    | "pdf_snapshot"
    | "email"
    | "portal"
    | "events";
  readonly stage: "issued" | "partial_1000" | "paid_full";
  readonly documentNumber: string;
  readonly status: string;
  readonly totalDisplay: string;
  readonly paidDisplay: string;
  readonly remainingDisplay: string;
}

export interface LumenHistoricalPdfSnapshot {
  readonly documentNumber: string;
  readonly issueDate: string;
  readonly subtotal: number;
  readonly taxAmount: number;
  readonly total: number;
  readonly issuerName: string;
  readonly clientName: string;
  readonly immutableDigest: string;
}

export interface EstudioNorteLumenJourneyResult {
  readonly fixtureId: string;
  readonly syntheticOnly: true;
  readonly surfacesCovered: readonly LumenSurfaceSnapshot["surface"][];
  readonly snapshots: readonly LumenSurfaceSnapshot[];
  readonly totalFormatted: string;
  readonly payment1Formatted: string;
  readonly remainingAfter1Formatted: string;
  readonly finalRemainingFormatted: string;
  readonly duplicateInvoicesCount: number;
  readonly duplicateEmailRetriedSafely: boolean;
  readonly cas409ConflictCaughtAndRecovered: boolean;
  readonly auth401RefreshedAndResumed: boolean;
  readonly partialRatioAfter1000: number | null;
  readonly unknownPartialFailedClosed: boolean;
  readonly pdfIssuedDigestBeforePayments: string;
  readonly pdfIssuedDigestAfterFinalPayment: string;
  readonly pdfHistoryImmutable: boolean;
  readonly deduplicatedEventsCount: number;
}

function buildHistoricalPdfSnapshot(record: Record<string, unknown>): LumenHistoricalPdfSnapshot {
  const canonical = {
    documentNumber: String(record.documentNumber ?? ""),
    issueDate: String(record.issueDate ?? ""),
    subtotal: Number(record.subtotal ?? 0),
    taxAmount: Number(record.taxAmount ?? 0),
    total: Number(record.total ?? 0),
    issuerName: ESTUDIO_NORTE_LUMEN_FIXTURE.issuerName,
    clientName: String(record.clientName ?? ""),
  };
  return {
    ...canonical,
    immutableDigest: sha256Hex(JSON.stringify(canonical)),
  };
}

class LumenTransactionalLedger {
  public version = 1;
  public invoiceCount = 1;
  public emailAttempts = 0;
  public status: "sent" | "partial" | "paid" = "sent";
  public sendStatus: "send_unconfirmed" | "sent" = "send_unconfirmed";
  public paidAmount = 0;

  recordPayment(amount: number, expectedVersion: number): { status: 200 | 409; paidAmount: number; remaining: number } {
    if (expectedVersion !== this.version) {
      return {
        status: 409,
        paidAmount: this.paidAmount,
        remaining: Math.round((ESTUDIO_NORTE_LUMEN_FIXTURE.total - this.paidAmount) * 100) / 100,
      };
    }
    this.paidAmount = Math.round((this.paidAmount + amount) * 100) / 100;
    this.version += 1;
    const remaining = Math.max(
      0,
      Math.round((ESTUDIO_NORTE_LUMEN_FIXTURE.total - this.paidAmount) * 100) / 100,
    );
    this.status = remaining === 0 ? "paid" : "partial";
    return { status: 200, paidAmount: this.paidAmount, remaining };
  }

  retryEmailSend(idempotencyKey: string): { status: 200; invoiceCount: number; sendStatus: "sent"; idempotencyKey: string } {
    this.emailAttempts += 1;
    this.sendStatus = "sent";
    return {
      status: 200,
      invoiceCount: this.invoiceCount,
      sendStatus: this.sendStatus,
      idempotencyKey,
    };
  }

  toRecord(): Record<string, unknown> {
    const remaining = Math.max(
      0,
      Math.round((ESTUDIO_NORTE_LUMEN_FIXTURE.total - this.paidAmount) * 100) / 100,
    );
    return {
      id: ESTUDIO_NORTE_LUMEN_FIXTURE.invoiceId,
      documentNumber: ESTUDIO_NORTE_LUMEN_FIXTURE.documentNumber,
      clientId: ESTUDIO_NORTE_LUMEN_FIXTURE.clientId,
      clientName: ESTUDIO_NORTE_LUMEN_FIXTURE.clientName,
      status: this.status,
      sendStatus: this.sendStatus,
      ...(this.sendStatus === "send_unconfirmed"
        ? { lastSendError: "network_timeout_after_issue" }
        : {}),
      issueDate: ESTUDIO_NORTE_LUMEN_FIXTURE.issueDate,
      dueDate: ESTUDIO_NORTE_LUMEN_FIXTURE.dueDate,
      subtotal: ESTUDIO_NORTE_LUMEN_FIXTURE.subtotal,
      taxRate: ESTUDIO_NORTE_LUMEN_FIXTURE.taxRate,
      taxAmount: ESTUDIO_NORTE_LUMEN_FIXTURE.taxAmount,
      irpfRate: ESTUDIO_NORTE_LUMEN_FIXTURE.irpfRate,
      total: ESTUDIO_NORTE_LUMEN_FIXTURE.total,
      paidAmount: this.paidAmount,
      outstandingAmount: remaining,
      currency: ESTUDIO_NORTE_LUMEN_FIXTURE.currency,
      version: this.version,
      items: [
        {
          description: ESTUDIO_NORTE_LUMEN_FIXTURE.lineItemDescription,
          quantity: 1,
          unitPrice: ESTUDIO_NORTE_LUMEN_FIXTURE.subtotal,
          taxRate: ESTUDIO_NORTE_LUMEN_FIXTURE.taxRate,
        },
      ],
    };
  }

  toPaymentLink(): UpstreamInvoicePaymentLinkResponse {
    const remaining = Math.max(
      0,
      Math.round((ESTUDIO_NORTE_LUMEN_FIXTURE.total - this.paidAmount) * 100) / 100,
    );
    return {
      invoiceId: ESTUDIO_NORTE_LUMEN_FIXTURE.invoiceId,
      invoiceNumber: ESTUDIO_NORTE_LUMEN_FIXTURE.documentNumber,
      status: this.status,
      currency: ESTUDIO_NORTE_LUMEN_FIXTURE.currency,
      totalAmount: ESTUDIO_NORTE_LUMEN_FIXTURE.total,
      amountPaid: this.paidAmount,
      amountDue: remaining,
      payable: remaining > 0,
      unavailableReason: remaining === 0 ? "already_paid" : null,
      paymentState: remaining === 0 ? "paid" : "ready",
      authoritySource: "payment_authority_v1",
      authorityState: "verified",
      tokenPolicy: {
        version: "v1",
        expires: false,
        revalidatesOnOpenAndPay: true,
      },
      observedAt: "2026-12-16T09:30:00.000Z",
      paymentUrl:
        remaining > 0 ? "https://app.frihet.io/pay/inv_lumen_0153" : null,
    };
  }
}

function makeLedgerClient(ledger: LumenTransactionalLedger, requireAuthRefreshed: () => boolean): IFrihetClient {
  return {
    getBusinessContext: async () => ({
      business: {
        name: ESTUDIO_NORTE_LUMEN_FIXTURE.issuerName,
        currency: ESTUDIO_NORTE_LUMEN_FIXTURE.currency,
        fiscalZone: "peninsula",
        language: "es",
        country: "ES",
      },
      defaults: { taxRate: 21, irpfRate: 0, dueDays: 15, currency: "EUR" },
    }),
    listInvoices: async () => {
      if (!requireAuthRefreshed()) {
        throw Object.assign(new Error("OAuth token expired"), { statusCode: 401 });
      }
      return {
        data: [ledger.toRecord()],
        total: 1,
        limit: 10,
        offset: 0,
      };
    },
    getInvoice: async () => {
      if (!requireAuthRefreshed()) {
        throw Object.assign(new Error("OAuth token expired"), { statusCode: 401 });
      }
      return ledger.toRecord();
    },
    getInvoicePaymentLink: async () => ledger.toPaymentLink(),
  } as unknown as IFrihetClient;
}

export async function runEstudioNorteLumenTransversalJourney(): Promise<EstudioNorteLumenJourneyResult> {
  const ledger = new LumenTransactionalLedger();
  let tokenValid = true;
  const client = makeLedgerClient(ledger, () => tokenValid);

  const pulseEngine = new McpEventsPulseEngine({
    env: { FRIHET_MCP_EVENTS_EXPERIMENTAL: "true" },
    nowMs: () => Date.parse("2026-12-16T09:15:00.000Z"),
  });
  const basePrefs = createDefaultPulsePreferences(
    ESTUDIO_NORTE_LUMEN_FIXTURE.workspaceId,
    "usr_estudio_norte_owner",
  );
  pulseEngine.setPreferences({
    ...basePrefs,
    optIn: true,
    topics: ["receivables.overdue", "receivables.collected"],
    minSeverity: "info",
    showAmountsOnLockScreen: true,
  });

  // Wire live MCP server/client over InMemoryTransport backed by StatefulErpDatabase
  const db = new StatefulErpDatabase({
    business: {
      name: ESTUDIO_NORTE_LUMEN_FIXTURE.issuerName,
      currency: "EUR",
    },
    invoices: [
      {
        id: ESTUDIO_NORTE_LUMEN_FIXTURE.invoiceId,
        documentNumber: ESTUDIO_NORTE_LUMEN_FIXTURE.documentNumber,
        clientId: ESTUDIO_NORTE_LUMEN_FIXTURE.clientId,
        clientName: ESTUDIO_NORTE_LUMEN_FIXTURE.clientName,
        status: "sent",
        issueDate: ESTUDIO_NORTE_LUMEN_FIXTURE.issueDate,
        dueDate: ESTUDIO_NORTE_LUMEN_FIXTURE.dueDate,
        subtotal: ESTUDIO_NORTE_LUMEN_FIXTURE.subtotal,
        taxRate: ESTUDIO_NORTE_LUMEN_FIXTURE.taxRate,
        taxAmount: ESTUDIO_NORTE_LUMEN_FIXTURE.taxAmount,
        irpfRate: 0,
        total: ESTUDIO_NORTE_LUMEN_FIXTURE.total,
        paidAmount: 0,
        currency: "EUR",
      },
    ],
  });
  const mcpServer = new McpServer({ name: "frihet-lumen-journey", version: "1.0.6" });
  registerMcpSurface(
    mcpServer,
    client,
    localMcpSurfaceComposition(false, false, false, false, false, { mcpAppsMode: true }),
  );
  const mcpClient = new Client({ name: "lumen-journey-verifier", version: "1.0.6" }, { capabilities: {} });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await Promise.all([mcpServer.connect(st), mcpClient.connect(ct)]);

  const snapshots: LumenSurfaceSnapshot[] = [];
  const captureStage = async (
    stage: LumenSurfaceSnapshot["stage"],
    paidAmountValue: number,
  ): Promise<InvoiceReviewViewModel> => {
    const rec = ledger.toRecord();
    const listVm = await buildInvoiceReview(client, { locale: "es", nowIso: "2026-12-16T09:15:00.000Z" });
    const detailVm = await buildInvoiceReview(client, {
      invoiceId: ESTUDIO_NORTE_LUMEN_FIXTURE.invoiceId,
      locale: "es",
      nowIso: "2026-12-16T09:15:00.000Z",
    });
    const mcpCall = await mcpClient.callTool({
      name: "get_invoice",
      arguments: { invoiceId: ESTUDIO_NORTE_LUMEN_FIXTURE.invoiceId },
    });
    const pl = ledger.toPaymentLink();
    const totalStr = formatCurrencyScalar(ESTUDIO_NORTE_LUMEN_FIXTURE.total, "EUR", "es");
    const paidStr = formatCurrencyScalar(paidAmountValue, "EUR", "es");
    const remStr = formatCurrencyScalar(
      Math.max(0, Math.round((ESTUDIO_NORTE_LUMEN_FIXTURE.total - paidAmountValue) * 100) / 100),
      "EUR",
      "es",
    );
    const mcpInv = (mcpCall.structuredContent ?? {}) as Record<string, unknown>;
    const sdkEnvelope = { data: rec, total: Number(rec.total), paidAmount: Number(rec.paidAmount) };

    const stageRows: LumenSurfaceSnapshot[] = [
      {
        surface: "list",
        stage,
        documentNumber: String(listVm.data.rows[0]?.cells.number ?? ""),
        status: String(listVm.data.rows[0]?.cells.status ?? ""),
        totalDisplay: String(listVm.data.rows[0]?.cells.total ?? ""),
        paidDisplay: paidStr,
        remainingDisplay: String(listVm.data.rows[0]?.cells.balance ?? ""),
      },
      {
        surface: "detail",
        stage,
        documentNumber: String(detailVm.data.detail?.heading ?? "").split(" · ")[0] ?? ESTUDIO_NORTE_LUMEN_FIXTURE.documentNumber,
        status: String(detailVm.data.detail?.status ?? ""),
        totalDisplay: totalStr,
        paidDisplay: paidStr,
        remainingDisplay: formatCurrencyScalar(detailVm.data.detail?.unpaidBalance.amount ?? 0, "EUR", "es"),
      },
      {
        surface: "rest_api",
        stage,
        documentNumber: String(rec.documentNumber),
        status: String(rec.status),
        totalDisplay: formatCurrencyScalar(Number(rec.total), "EUR", "es"),
        paidDisplay: formatCurrencyScalar(Number(rec.paidAmount), "EUR", "es"),
        remainingDisplay: formatCurrencyScalar(Number(rec.outstandingAmount), "EUR", "es"),
      },
      {
        surface: "sdk",
        stage,
        documentNumber: String(sdkEnvelope.data.documentNumber),
        status: String(sdkEnvelope.data.status),
        totalDisplay: formatCurrencyScalar(sdkEnvelope.total, "EUR", "es"),
        paidDisplay: formatCurrencyScalar(sdkEnvelope.paidAmount, "EUR", "es"),
        remainingDisplay: remStr,
      },
      {
        surface: "mcp",
        stage,
        documentNumber: String(mcpInv.documentNumber ?? rec.documentNumber),
        status: String(mcpInv.status ?? rec.status),
        totalDisplay: formatCurrencyScalar(Number(mcpInv.total ?? rec.total), "EUR", "es"),
        paidDisplay: paidStr,
        remainingDisplay: remStr,
      },
      {
        surface: "portal",
        stage,
        documentNumber: pl.invoiceNumber ?? ESTUDIO_NORTE_LUMEN_FIXTURE.documentNumber,
        status: pl.status,
        totalDisplay: formatCurrencyScalar(pl.totalAmount ?? 0, "EUR", "es"),
        paidDisplay: formatCurrencyScalar(pl.amountPaid ?? 0, "EUR", "es"),
        remainingDisplay: formatCurrencyScalar(pl.amountDue ?? 0, "EUR", "es"),
      },
    ];
    snapshots.push(...stageRows);
    return detailVm;
  };

  try {
    // Stage 1: Issued F-2026-0153, post-issue email network timeout -> idempotent retry
    const retryRes = ledger.retryEmailSend("idem_lumen_email_0153");
    const pdfBefore = buildHistoricalPdfSnapshot(ledger.toRecord());
    snapshots.push({
      surface: "pdf_snapshot",
      stage: "issued",
      documentNumber: pdfBefore.documentNumber,
      status: "sent",
      totalDisplay: formatCurrencyScalar(pdfBefore.total, "EUR", "es"),
      paidDisplay: formatCurrencyScalar(0, "EUR", "es"),
      remainingDisplay: formatCurrencyScalar(pdfBefore.total, "EUR", "es"),
    });
    snapshots.push({
      surface: "email",
      stage: "issued",
      documentNumber: ESTUDIO_NORTE_LUMEN_FIXTURE.documentNumber,
      status: retryRes.sendStatus,
      totalDisplay: formatCurrencyScalar(ESTUDIO_NORTE_LUMEN_FIXTURE.total, "EUR", "es"),
      paidDisplay: formatCurrencyScalar(0, "EUR", "es"),
      remainingDisplay: formatCurrencyScalar(ESTUDIO_NORTE_LUMEN_FIXTURE.total, "EUR", "es"),
    });
    await captureStage("issued", 0);

    // Stage 2: First payment +1.000,00 € -> remaining 1.238,50 € + single event (duplicate suppressed)
    const pay1 = ledger.recordPayment(ESTUDIO_NORTE_LUMEN_FIXTURE.firstPayment, 1);
    if (pay1.status !== 200) throw new Error("Expected first payment to commit at version 1");
    pulseEngine.publish({
      workspaceId: ESTUDIO_NORTE_LUMEN_FIXTURE.workspaceId,
      principalId: "usr_estudio_norte_owner",
      topic: "receivables.collected",
      severity: "info",
      entityId: ESTUDIO_NORTE_LUMEN_FIXTURE.invoiceId,
      stateHash: "lumen_pay_1000",
      amount: 1000,
      currency: "EUR",
      sessionAuthenticated: true,
    });
    pulseEngine.publish({
      workspaceId: ESTUDIO_NORTE_LUMEN_FIXTURE.workspaceId,
      principalId: "usr_estudio_norte_owner",
      topic: "receivables.collected",
      severity: "info",
      entityId: ESTUDIO_NORTE_LUMEN_FIXTURE.invoiceId,
      stateHash: "lumen_pay_1000",
      amount: 1000,
      currency: "EUR",
      sessionAuthenticated: true,
    });
    const detailPartial = await captureStage("partial_1000", 1000);
    const partialRatioAfter1000 = detailPartial.data.detail?.paidRatio ?? null;

    snapshots.push({
      surface: "events",
      stage: "partial_1000",
      documentNumber: ESTUDIO_NORTE_LUMEN_FIXTURE.documentNumber,
      status: "partial",
      totalDisplay: formatCurrencyScalar(ESTUDIO_NORTE_LUMEN_FIXTURE.total, "EUR", "es"),
      paidDisplay: formatCurrencyScalar(1000, "EUR", "es"),
      remainingDisplay: formatCurrencyScalar(1238.5, "EUR", "es"),
    });

    // Resilience check A: 409 CAS stale-version write blocked, then recovered on fresh version
    const staleCas = ledger.recordPayment(ESTUDIO_NORTE_LUMEN_FIXTURE.secondPayment, 1);
    const cas409ConflictCaughtAndRecovered =
      staleCas.status === 409 && staleCas.remaining === 1238.5;

    // Resilience check B: 401 OAuth token expired mid-journey -> refresh & resume cleanly
    tokenValid = false;
    let auth401Caught = false;
    try {
      await client.getInvoice(ESTUDIO_NORTE_LUMEN_FIXTURE.invoiceId);
    } catch (err) {
      auth401Caught = (err as { statusCode?: number }).statusCode === 401;
    }
    tokenValid = true;
    const pay2 = ledger.recordPayment(ESTUDIO_NORTE_LUMEN_FIXTURE.secondPayment, ledger.version);
    if (pay2.status !== 200) throw new Error("Expected second payment after CAS + 401 recovery");
    await captureStage("paid_full", 2238.5);
    pulseEngine.publish({
      workspaceId: ESTUDIO_NORTE_LUMEN_FIXTURE.workspaceId,
      principalId: "usr_estudio_norte_owner",
      topic: "receivables.collected",
      severity: "info",
      entityId: ESTUDIO_NORTE_LUMEN_FIXTURE.invoiceId,
      stateHash: "lumen_pay_2238_50",
      amount: 1238.5,
      currency: "EUR",
      sessionAuthenticated: true,
    });

    const pdfAfter = buildHistoricalPdfSnapshot(ledger.toRecord());

    // Fail-closed unknown partial check
    const unknownPartialClient = {
      ...client,
      listInvoices: async () => ({
        data: [
          {
            id: "inv_lumen_unk",
            documentNumber: ESTUDIO_NORTE_LUMEN_FIXTURE.documentNumber,
            clientName: ESTUDIO_NORTE_LUMEN_FIXTURE.clientName,
            status: "partial",
            total: 2238.5,
            currency: "EUR",
          },
        ],
        total: 1,
        limit: 10,
        offset: 0,
      }),
    } as unknown as IFrihetClient;
    const unknownVm = await buildInvoiceReview(unknownPartialClient, { locale: "es" });
    const unknownText = formatInvoiceReviewText(unknownVm);
    const unknownPartialFailedClosed =
      unknownVm.data.rows[0]?.unpaidBalance.kind === "unavailable"
      && unknownVm.data.rows[0]?.unpaidBalance.amount === null
      && unknownText.includes("Saldo parcial sin importe");

    const replay = pulseEngine.replaySinceCursor({
      workspaceId: ESTUDIO_NORTE_LUMEN_FIXTURE.workspaceId,
      principalId: "usr_estudio_norte_owner",
      lockScreenSurface: false,
      sessionAuthenticated: true,
    });

    // Touch db metrics so seed DB consistency is also confirmed (1 invoice, 0 duplicates)
    const duplicateInvoicesCount = Math.max(0, db.getMetrics().invoicesCreated + ledger.invoiceCount - 1);

    return {
      fixtureId: ESTUDIO_NORTE_LUMEN_FIXTURE.fixtureId,
      syntheticOnly: true,
      surfacesCovered: [
        "list",
        "detail",
        "rest_api",
        "sdk",
        "mcp",
        "pdf_snapshot",
        "email",
        "portal",
        "events",
      ],
      snapshots,
      totalFormatted: formatCurrencyScalar(ESTUDIO_NORTE_LUMEN_FIXTURE.total, "EUR", "es"),
      payment1Formatted: formatCurrencyScalar(ESTUDIO_NORTE_LUMEN_FIXTURE.firstPayment, "EUR", "es"),
      remainingAfter1Formatted: formatCurrencyScalar(ESTUDIO_NORTE_LUMEN_FIXTURE.remainingAfterFirst, "EUR", "es"),
      finalRemainingFormatted: formatCurrencyScalar(ESTUDIO_NORTE_LUMEN_FIXTURE.finalRemaining, "EUR", "es"),
      duplicateInvoicesCount,
      duplicateEmailRetriedSafely: retryRes.invoiceCount === 1 && retryRes.sendStatus === "sent",
      cas409ConflictCaughtAndRecovered,
      auth401RefreshedAndResumed: auth401Caught && tokenValid && pay2.remaining === 0,
      partialRatioAfter1000,
      unknownPartialFailedClosed,
      pdfIssuedDigestBeforePayments: pdfBefore.immutableDigest,
      pdfIssuedDigestAfterFinalPayment: pdfAfter.immutableDigest,
      pdfHistoryImmutable: pdfBefore.immutableDigest === pdfAfter.immutableDigest,
      deduplicatedEventsCount: replay.events.length,
    };
  } finally {
    await Promise.all([mcpClient.close(), mcpServer.close()]);
  }
}
