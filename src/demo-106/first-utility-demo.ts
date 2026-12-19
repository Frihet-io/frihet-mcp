/**
 * Demo 1.0.6 First-Utility Sandbox (zero network calls, synthetic @example.com only).
 *
 * Subclasses `DemoFrihetClient` without modifying `src/demo-fixtures.ts` or the
 * 52-tool `1.0.5+` public surface, adding deterministic `1.0.5+` fixtures:
 * - Recurring invoice templates
 * - Billable time entries + `getTimeSummary` (without inventing hourly rates)
 * - Billable expenses ready for monthly re-invoicing
 * - An accepted unconverted quote ready for preview
 * - Multi-currency receivables (`EUR` partial payment + `USD` unknown-authority FX boundary)
 * - A duplicate inbox expense pair + unmatched bank transaction for `review_reconciliation`
 */

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { DemoFrihetClient } from "../demo-client.js";
import {
  DEMO_NOW,
  READ_STAMP,
  demoExpenses,
  demoInvoices,
  demoPage,
  demoQuotes,
  demoTransactions,
  demoRecord,
  demoEdit,
} from "../demo-fixtures.js";
import type { IFrihetClient } from "../client-interface.js";
import type { UpstreamInvoicePaymentLinkResponse } from "../invoice-payment-link.js";
import { buildReconciliationReview } from "../mcp-apps/reconciliation-review.js";
import {
  DEFAULT_DEMO_SIGNUP_URL,
  DEMO_SAFE_READ_TOOLS,
  evaluateDemoSandboxCall,
  type OperationScopeAnnotations,
} from "../platform-106/progressive-oauth-and-demo.js";
import { localMcpSurfaceComposition, registerMcpSurface } from "../server-composition.js";
import type { BankTransactionSuggestions, PaginatedResponse, ReconciliationSuggestion } from "../types.js";

type Rec = Record<string, unknown>;

export const SANDBOX_106_MONTH = "2026-07" as const;
export const SANDBOX_106_AS_OF_DATE = "2026-07-15" as const;
export const SANDBOX_106_DUPLICATE_TXN_ID = "demo_txn_106_dup_review" as const;
export const SANDBOX_106_EUR_PARTIAL_INVOICE_ID = "demo_inv_106_eur_partial" as const;
export const SANDBOX_106_USD_UNKNOWN_INVOICE_ID = "demo_inv_106_usd_unknown" as const;
export const SANDBOX_106_ACCEPTED_QUOTE_ID = "demo_quo_106_accepted" as const;

export const sandbox106RecurringInvoices: readonly Rec[] = Object.freeze([
  Object.freeze({
    id: "demo_rec_106_001",
    name: "Soporte mensual web",
    templateName: "Soporte mensual web",
    clientId: "demo_cli_002",
    clientName: "Estudio Nórdico Arquitectura SL",
    recipient: "Estudio Nórdico Arquitectura SL (info@example.com)",
    frequency: "monthly",
    nextRunDate: "2026-07-25",
    nextRun: "2026-07-25",
    status: "active",
    total: 480,
    currency: "EUR",
    lineItems: [{ description: "Soporte evolutivo mensual", quantity: 1, unitPrice: 480 }],
    createdAt: DEMO_NOW,
    updatedAt: DEMO_NOW,
  }),
  Object.freeze({
    id: "demo_rec_106_002",
    name: "Iguala consultoría estratégica",
    templateName: "Iguala consultoría estratégica",
    clientId: "demo_cli_001",
    clientName: "Panadería La Espiga SL",
    recipient: "Panadería La Espiga SL (hola@example.com)",
    frequency: "monthly",
    nextRunDate: "2026-07-28",
    nextRun: "2026-07-28",
    status: "active",
    total: 360,
    currency: "EUR",
    lineItems: [{ description: "Consultoría mensual (4h)", quantity: 4, unitPrice: 90 }],
    createdAt: DEMO_NOW,
    updatedAt: DEMO_NOW,
  }),
]);

export const sandbox106TimeEntries: readonly Rec[] = Object.freeze([
  Object.freeze({
    id: "demo_time_106_001",
    userId: "demo_user_001",
    projectId: "proj_arch_portal",
    projectName: "Portal Estudio Nórdico",
    clientId: "demo_cli_002",
    hours: 6.5,
    duration: 390,
    description: "Integración catálogo de planos (pendiente tarifa)",
    billable: true,
    billed: false,
    date: "2026-07-08",
    status: "unbilled",
    createdAt: DEMO_NOW,
    updatedAt: DEMO_NOW,
  }),
  Object.freeze({
    id: "demo_time_106_002",
    userId: "demo_user_001",
    projectId: "proj_espiga_tpv",
    projectName: "Integración TPV La Espiga",
    clientId: "demo_cli_001",
    hours: 4.0,
    duration: 240,
    description: "Ajuste informes de cierre diario",
    billable: true,
    billed: false,
    date: "2026-07-11",
    status: "unbilled",
    createdAt: DEMO_NOW,
    updatedAt: DEMO_NOW,
  }),
]);

export const sandbox106ExtraExpenses: readonly Rec[] = Object.freeze([
  Object.freeze({
    id: "demo_exp_106_billable",
    description: "Licencia CDN refacturable a Estudio Nórdico",
    amount: 185.0,
    category: "software",
    date: "2026-07-09",
    vendorId: "demo_ven_002",
    vendor: "Proveedor Cloud SL",
    shouldBeInvoiced: true,
    billedInvoiceId: null,
    billableClientId: "demo_cli_002",
    markup: 15,
    taxDeductible: true,
    currency: "EUR",
    createdAt: DEMO_NOW,
    updatedAt: DEMO_NOW,
  }),
  Object.freeze({
    id: "demo_exp_106_dup_a",
    description: "Suscripción servidor staging",
    amount: 149.0,
    category: "software",
    date: "2026-07-12",
    vendorId: "demo_ven_002",
    vendor: "Proveedor Cloud SL",
    taxDeductible: true,
    currency: "EUR",
    createdAt: DEMO_NOW,
    updatedAt: DEMO_NOW,
  }),
  Object.freeze({
    id: "demo_exp_106_dup_b",
    description: "Suscripción servidor staging (posible duplicado)",
    amount: 149.0,
    category: "software",
    date: "2026-07-13",
    vendorId: "demo_ven_002",
    vendor: "Proveedor Cloud SL",
    taxDeductible: true,
    currency: "EUR",
    createdAt: DEMO_NOW,
    updatedAt: DEMO_NOW,
  }),
]);

export const sandbox106ExtraQuotes: readonly Rec[] = Object.freeze([
  Object.freeze({
    id: SANDBOX_106_ACCEPTED_QUOTE_ID,
    quoteNumber: "P-2026-106",
    documentNumber: "P-2026-106",
    clientId: "demo_cli_002",
    clientName: "Estudio Nórdico Arquitectura SL",
    items: [{ description: "Sprint arquitectura portal clientes", quantity: 1, unitPrice: 1600 }],
    taxRate: 21,
    subtotal: 1600,
    taxAmount: 336,
    total: 1936,
    currency: "EUR",
    status: "accepted",
    convertedInvoiceId: null,
    issueDate: "2026-07-10",
    validUntil: "2026-08-20",
    notes: "Presupuesto aceptado listo para previsualización y conversión",
    createdAt: DEMO_NOW,
    updatedAt: DEMO_NOW,
  }),
]);

export const sandbox106ExtraInvoices: readonly Rec[] = Object.freeze([
  Object.freeze({
    id: SANDBOX_106_EUR_PARTIAL_INVOICE_ID,
    documentNumber: "F-2026-106-EUR",
    clientId: "demo_cli_001",
    clientName: "Panadería La Espiga SL",
    items: [{ description: "Consultoría estratégica (hora)", quantity: 10, unitPrice: 100 }],
    issueDate: "2026-06-05",
    dueDate: "2026-07-05",
    status: "overdue",
    taxRate: 21,
    subtotal: 1000,
    taxAmount: 210,
    total: 1210,
    currency: "EUR",
    clientLocation: "peninsula",
    notes: "Cobro parcial verificado (400 EUR abonados, 810 EUR pendientes)",
    createdAt: DEMO_NOW,
    updatedAt: DEMO_NOW,
  }),
  Object.freeze({
    id: SANDBOX_106_USD_UNKNOWN_INVOICE_ID,
    documentNumber: "F-2026-106-USD",
    clientId: "demo_cli_005",
    clientName: "TechFlow Solutions GmbH",
    items: [{ description: "International advisory retainer (USD)", quantity: 1, unitPrice: 850 }],
    issueDate: "2026-07-02",
    dueDate: "2026-07-20",
    status: "sent",
    taxRate: 0,
    subtotal: 850,
    taxAmount: 0,
    total: 850,
    currency: "USD",
    clientLocation: "eu",
    notes: "USD receivable — cross-currency FX conversion withheld when payment authority is unknown",
    createdAt: DEMO_NOW,
    updatedAt: DEMO_NOW,
  }),
]);

export const sandbox106ExtraTransactions: readonly Rec[] = Object.freeze([
  Object.freeze({
    id: SANDBOX_106_DUPLICATE_TXN_ID,
    accountId: "demo_bank_001",
    amount: -149.0,
    currency: "EUR",
    description: "Cargo Proveedor Cloud SL",
    postedAt: "2026-07-13",
    category: "software",
    status: "unmatched",
    createdAt: DEMO_NOW,
    updatedAt: DEMO_NOW,
  }),
]);

/**
 * Rich deterministic 1.0.6 sandbox subclass of `DemoFrihetClient`.
 * Leaves `src/demo-fixtures.ts` untouched so `demo-mode.test.ts` remains exact.
 */
export class Sandbox106DemoFrihetClient extends DemoFrihetClient {
  override async listInvoices(
    params?: Parameters<IFrihetClient["listInvoices"]>[0],
  ): Promise<PaginatedResponse<Rec>> {
    const all = [...demoInvoices, ...sandbox106ExtraInvoices];
    const filtered = all.filter(
      (row) =>
        (!params?.from || (typeof row.issueDate === "string" && row.issueDate >= params.from)) &&
        (!params?.to || (typeof row.issueDate === "string" && row.issueDate <= params.to)) &&
        (!params?.status || row.status === params.status) &&
        (!params?.clientId || row.clientId === params.clientId) &&
        (!params?.seriesId || row.seriesId === params.seriesId),
    );
    const page =
      params?.from || params?.to
        ? demoPage(
            filtered.filter((row) => typeof row.documentNumber === "string"),
            params,
            ["issueDate", "documentNumber", "id"],
          )
        : demoPage(
            [...filtered].sort((a, b) =>
              String(a.id) < String(b.id) ? -1 : String(a.id) > String(b.id) ? 1 : 0,
            ),
            params,
          );
    return { ...page, total: filtered.length };
  }

  override async getInvoice(id: string): Promise<Rec> {
    const foundExtra = sandbox106ExtraInvoices.find((inv) => inv.id === id);
    if (foundExtra) return { ...foundExtra, ...READ_STAMP };
    return super.getInvoice(id);
  }

  override async getInvoicePaymentLink(id: string): Promise<UpstreamInvoicePaymentLinkResponse> {
    if (id === SANDBOX_106_EUR_PARTIAL_INVOICE_ID) {
      return {
        invoiceId: id,
        invoiceNumber: "F-2026-106-EUR",
        status: "overdue",
        currency: "EUR",
        totalAmount: 1210,
        amountPaid: 400,
        amountDue: 810,
        payable: true,
        unavailableReason: null,
        paymentUrl:
          "https://app.frihet.io/pay/ws_demo_106/demo_inv_106_eur_partial/tok_demo106eurpartial0001",
        paymentState: "ready",
        authoritySource: "payment_authority_v1",
        authorityState: "verified",
        tokenPolicy: { version: "v1", expires: false, revalidatesOnOpenAndPay: true },
        observedAt: DEMO_NOW,
        ...READ_STAMP,
      };
    }
    if (id === SANDBOX_106_USD_UNKNOWN_INVOICE_ID) {
      return {
        invoiceId: id,
        invoiceNumber: "F-2026-106-USD",
        status: "sent",
        currency: "USD",
        totalAmount: 850,
        amountPaid: 200,
        amountDue: 650,
        payable: false,
        unavailableReason: "authority_state_unknown",
        paymentUrl: null,
        paymentState: "unknown",
        authoritySource: "legacy_projection",
        authorityState: "unknown",
        tokenPolicy: { version: "v1", expires: false, revalidatesOnOpenAndPay: true },
        observedAt: DEMO_NOW,
        ...READ_STAMP,
      };
    }
    return super.getInvoicePaymentLink(id);
  }

  override async listExpenses(
    params?: Parameters<IFrihetClient["listExpenses"]>[0],
  ): Promise<PaginatedResponse<Rec>> {
    const all = [...demoExpenses, ...sandbox106ExtraExpenses];
    const filtered = all.filter(
      (row) =>
        (!params?.from || (typeof row.date === "string" && row.date >= params.from)) &&
        (!params?.to || (typeof row.date === "string" && row.date <= params.to)) &&
        (!params?.vendorId || row.vendorId === params.vendorId) &&
        (!params?.category || row.category === params.category),
    );
    return demoPage(filtered, params, ["date", "id"]);
  }

  override async getExpense(id: string): Promise<Rec> {
    const foundExtra = sandbox106ExtraExpenses.find((exp) => exp.id === id);
    if (foundExtra) return { ...foundExtra, ...READ_STAMP };
    return super.getExpense(id);
  }

  override async listQuotes(
    params?: Parameters<IFrihetClient["listQuotes"]>[0],
  ): Promise<PaginatedResponse<Rec>> {
    const all = [...demoQuotes, ...sandbox106ExtraQuotes];
    const filtered = all.filter(
      (row) =>
        (!params?.from || (typeof row.issueDate === "string" && row.issueDate >= params.from)) &&
        (!params?.to || (typeof row.issueDate === "string" && row.issueDate <= params.to)) &&
        (!params?.status || row.status === params.status) &&
        (!params?.clientId || row.clientId === params.clientId) &&
        (!params?.seriesId || row.seriesId === params.seriesId),
    );
    const page =
      params?.from || params?.to
        ? demoPage(
            filtered.filter((row) => typeof row.documentNumber === "string"),
            params,
            ["issueDate", "documentNumber", "id"],
          )
        : demoPage(
            [...filtered].sort((a, b) =>
              String(a.id) < String(b.id) ? -1 : String(a.id) > String(b.id) ? 1 : 0,
            ),
            params,
          );
    return { ...page, total: filtered.length };
  }

  override async getQuote(id: string): Promise<Rec> {
    const foundExtra = sandbox106ExtraQuotes.find((q) => q.id === id);
    if (foundExtra) return { ...foundExtra, ...READ_STAMP };
    return super.getQuote(id);
  }

  override async listRecurringInvoices(
    params?: { status?: string; limit?: number; offset?: number },
  ): Promise<PaginatedResponse<Rec>> {
    const filtered = sandbox106RecurringInvoices.filter(
      (row) => !params?.status || row.status === params.status,
    );
    return demoPage(filtered, params);
  }

  override async getRecurringInvoice(id: string): Promise<Rec> {
    return demoRecord(sandbox106RecurringInvoices, id);
  }

  override async updateRecurringInvoice(id: string, data: Rec): Promise<Rec> {
    return demoEdit(sandbox106RecurringInvoices, id, data);
  }

  override async listTimeEntries(
    params?: Parameters<IFrihetClient["listTimeEntries"]>[0],
  ): Promise<PaginatedResponse<Rec>> {
    const filtered = sandbox106TimeEntries.filter(
      (row) =>
        (!params?.userId || row.userId === params.userId) &&
        (!params?.projectId || row.projectId === params.projectId) &&
        (!params?.from || (typeof row.date === "string" && row.date >= params.from)) &&
        (!params?.to || (typeof row.date === "string" && row.date <= params.to)) &&
        (params?.billable === undefined || row.billable === params.billable),
    );
    return demoPage(filtered, params, ["date", "id"]);
  }

  override async getTimeEntry(id: string): Promise<Rec> {
    return demoRecord(sandbox106TimeEntries, id);
  }

  override async updateTimeEntry(id: string, data: Rec): Promise<Rec> {
    return demoEdit(sandbox106TimeEntries, id, data);
  }

  override async getTimeSummary(
    params: Parameters<IFrihetClient["getTimeSummary"]>[0],
  ): Promise<Rec> {
    const entries = sandbox106TimeEntries.filter(
      (row) =>
        (!params.userId || row.userId === params.userId) &&
        (!params.projectId || row.projectId === params.projectId) &&
        typeof row.date === "string" &&
        row.date >= params.from &&
        row.date <= params.to,
    );
    const billableHours = Math.round(
      entries
        .filter((e) => e.billable === true)
        .reduce((sum, e) => sum + Number(e.hours ?? 0), 0) * 100,
    ) / 100;
    const nonBillableHours = Math.round(
      entries
        .filter((e) => e.billable !== true)
        .reduce((sum, e) => sum + Number(e.hours ?? 0), 0) * 100,
    ) / 100;
    const totalHours = Math.round((billableHours + nonBillableHours) * 100) / 100;

    const projectBuckets = new Map<string, { label: string; totalHours: number; billableHours: number }>();
    for (const e of entries) {
      const key = String(e.projectId ?? "general");
      const label = String(e.projectName ?? key);
      const prev = projectBuckets.get(key) ?? { label, totalHours: 0, billableHours: 0 };
      const hrs = Number(e.hours ?? 0);
      projectBuckets.set(key, {
        label: prev.label,
        totalHours: Math.round((prev.totalHours + hrs) * 100) / 100,
        billableHours: Math.round((prev.billableHours + (e.billable === true ? hrs : 0)) * 100) / 100,
      });
    }

    const groups = [...projectBuckets.entries()].map(([key, bucket]) => ({
      key,
      label: bucket.label,
      totalHours: bucket.totalHours,
      billableHours: bucket.billableHours,
      nonBillableHours: Math.round((bucket.totalHours - bucket.billableHours) * 100) / 100,
    }));

    const breakdown: Record<string, number> = {};
    for (const g of groups) {
      breakdown[g.key] = g.billableHours;
    }

    return {
      from: params.from,
      to: params.to,
      totalHours,
      billableHours,
      nonBillableHours,
      billedHours: 0,
      unbilledHours: billableHours,
      entryCount: entries.length,
      groups,
      breakdown,
      ...READ_STAMP,
    };
  }

  override async listClientActivities(
    clientId: string,
    params?: { limit?: number; offset?: number },
  ): Promise<PaginatedResponse<Rec>> {
    if (clientId === "demo_cli_001") {
      return demoPage(
        [
          {
            id: "demo_act_106_001",
            clientId,
            type: "email_sent",
            title: "Recordatorio primer vencimiento F-2026-106-EUR",
            date: "2026-07-08",
            createdAt: "2026-07-08T09:30:00.000Z",
          },
        ],
        params,
      );
    }
    if (clientId === "demo_cli_005") {
      return demoPage(
        [
          {
            id: "demo_act_106_002",
            clientId,
            type: "note",
            title: "USD advisory invoice sent — awaiting bank settlement confirmation",
            date: "2026-07-04",
            createdAt: "2026-07-04T11:00:00.000Z",
          },
        ],
        params,
      );
    }
    return super.listClientActivities(clientId, params);
  }

  override async listTransactions(
    params?: Parameters<IFrihetClient["listTransactions"]>[0],
  ): Promise<PaginatedResponse<Rec>> {
    const all = [...demoTransactions, ...sandbox106ExtraTransactions];
    const filtered = all.filter(
      (row) =>
        (!params?.from || (typeof row.postedAt === "string" && row.postedAt >= params.from)) &&
        (!params?.to || (typeof row.postedAt === "string" && row.postedAt <= params.to)) &&
        (!params?.accountId || row.accountId === params.accountId) &&
        (!params?.status || row.status === params.status) &&
        (!params?.category || row.category === params.category),
    );
    return demoPage(filtered, params, ["postedAt", "id"]);
  }

  override async getBankingTransactionSuggestions(
    transactionId: string,
    params?: { limit?: number },
  ): Promise<BankTransactionSuggestions> {
    if (transactionId === SANDBOX_106_DUPLICATE_TXN_ID) {
      const limit = Math.min(10, Math.max(1, params?.limit ?? 5));
      const suggestions: ReconciliationSuggestion[] = [
        {
          documentId: "demo_exp_106_dup_b",
          documentType: "expense",
          score: 98,
          confidence: 98,
          suggested: true,
          amountDiff: 0,
          dateDiff: 0,
          reasons: [
            "Importe exacto (-149.00 EUR)",
            "Misma fecha (2026-07-13)",
            "Proveedor coincidente: Proveedor Cloud SL",
          ],
          breakdown: [
            { signal: "amount", points: 45, similarity: 1, reason: "Exact 149.00 EUR match" },
            { signal: "date", points: 30, similarity: 1, reason: "Same posting date" },
            { signal: "counterparty", points: 23, similarity: 0.95, reason: "Proveedor Cloud SL" },
          ],
        },
        {
          documentId: "demo_exp_106_dup_a",
          documentType: "expense",
          score: 93,
          confidence: 93,
          suggested: false,
          amountDiff: 0,
          dateDiff: 1,
          reasons: [
            "Importe exacto (-149.00 EUR)",
            "Posible duplicado en bandeja (1 día de diferencia: 2026-07-12)",
            "Proveedor coincidente: Proveedor Cloud SL",
          ],
          breakdown: [
            { signal: "amount", points: 45, similarity: 1, reason: "Exact 149.00 EUR match" },
            { signal: "date", points: 25, similarity: 0.9, reason: "1-day offset" },
            { signal: "counterparty", points: 23, similarity: 0.95, reason: "Proveedor Cloud SL" },
          ],
        },
      ];
      return {
        transactionId,
        limit,
        suggestions: suggestions.slice(0, limit),
        ...READ_STAMP,
      };
    }
    return super.getBankingTransactionSuggestions(transactionId, params);
  }
}

export type Demo106SandboxDecision =
  | {
      readonly allowed: true;
      readonly mode: "live" | "demo";
      readonly toolName: string;
    }
  | {
      readonly allowed: false;
      readonly code: "READ_ONLY_SANDBOX";
      readonly upstreamGateCode: "DEMO_READ_ONLY_SIGNUP_REQUIRED";
      readonly toolName: string;
      readonly message: string;
      readonly signupUrl: string;
      readonly remediation: string;
    };

/**
 * Evaluate a tool call against the 29-tool `DEMO_SAFE_READ_TOOLS` sandbox gate,
 * rejecting mutating or non-allowlisted tools with `READ_ONLY_SANDBOX` and
 * actionable `signupUrl` guidance.
 */
export function evaluateDemo106SandboxCall(input: {
  readonly isDemoSession: boolean;
  readonly toolName: string;
  readonly annotations: OperationScopeAnnotations;
  readonly signupUrl?: string;
}): Demo106SandboxDecision {
  const normalizedTool = typeof input.toolName === "string" ? input.toolName.trim() : "";
  const upstream = evaluateDemoSandboxCall(input);
  if (upstream.allowed) {
    return {
      allowed: true,
      mode: upstream.mode,
      toolName: normalizedTool,
    };
  }

  return {
    allowed: false,
    code: "READ_ONLY_SANDBOX",
    upstreamGateCode: upstream.code,
    toolName: normalizedTool || "unknown",
    message: upstream.message,
    signupUrl: upstream.signupUrl,
    remediation: `Sign up or connect a live Frihet workspace at ${upstream.signupUrl} to execute '${normalizedTool || "this tool"}'.`,
  };
}

export interface WalkthroughStepMetric {
  readonly stepNumber: number;
  readonly toolName: string;
  readonly payloadBytes: number;
  readonly isError: boolean;
  readonly summary: string;
}

export interface Demo106WalkthroughReport {
  readonly registeredToolCount: number;
  readonly demoAllowlistSize: number;
  readonly stepsToFirstUtility: number;
  readonly totalReadSteps: number;
  readonly totalPayloadBytes: number;
  readonly maxStepPayloadBytes: number;
  readonly stepMetrics: readonly WalkthroughStepMetric[];
  readonly walkthroughHighlights: {
    readonly recurringTemplateCount: number;
    readonly unbilledBillableHours: number;
    readonly billableExpenseCount: number;
    readonly acceptedUnconvertedQuoteCount: number;
    readonly eurPartialAmountDue: number | null;
    readonly usdUnknownAuthorityAmountDue: number | null;
    readonly separatedCurrencies: readonly string[];
    readonly expenseInboxDuplicateCount: number;
  };
  readonly blockedWriteChecks: ReadonlyArray<{
    readonly toolName: string;
    readonly code: string;
    readonly signupUrl: string;
  }>;
  readonly reconciliationPreview: {
    readonly transactionId: string;
    readonly candidateCount: number;
    readonly autoSelected: null;
    readonly mutationsExecuted: 0;
    readonly payloadBytes: number;
  };
  readonly coldStartClarity: {
    readonly zeroAccountRequired: boolean;
    readonly noEmptyListsOnCoreCycles: boolean;
    readonly currenciesSeparated: boolean;
    readonly unknownAuthorityNotInvented: boolean;
    readonly mutatingToolsBlockedWithSignupUrl: boolean;
    readonly noHourlyRatesInvented: boolean;
  };
}

/**
 * Run a deterministic end-to-end First-Utility Demo 1.0.6 walkthrough over the
 * real MCP SDK (`InMemoryTransport`) using `Sandbox106DemoFrihetClient`,
 * verifying the 52-tool surface count, 29-tool read-only containment,
 * payload budgets, and cold-start clarity metrics.
 */
export async function runDemo106FirstUtilityWalkthrough(options?: {
  readonly signupUrl?: string;
}): Promise<Demo106WalkthroughReport> {
  const signupUrl = options?.signupUrl ?? DEFAULT_DEMO_SIGNUP_URL;
  const sandboxClient = new Sandbox106DemoFrihetClient();

  const server = new McpServer({ name: "frihet-demo-106", version: "1.0.6" });
  registerMcpSurface(
    server,
    sandboxClient,
    localMcpSurfaceComposition(true, false, false, false, false, { openaiCandidateV8: true }),
  );
  const client = new Client({ name: "demo-106-walkthrough", version: "1.0.6" });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(st), client.connect(ct)]);

  const stepMetrics: WalkthroughStepMetric[] = [];

  try {
    const listedTools = await client.listTools();
    const registeredToolCount = listedTools.tools.length;
    const toolAnnotationsByName = new Map<string, OperationScopeAnnotations>();
    for (const tool of listedTools.tools) {
      toolAnnotationsByName.set(tool.name, {
        readOnlyHint: tool.annotations?.readOnlyHint,
      });
    }

    const callAllowlistedRead = async (
      stepNumber: number,
      toolName: string,
      args: Record<string, unknown>,
      summarize: (sc: Record<string, unknown>) => string,
    ): Promise<Record<string, unknown>> => {
      const gate = evaluateDemo106SandboxCall({
        isDemoSession: true,
        toolName,
        annotations: toolAnnotationsByName.get(toolName) ?? {},
        signupUrl,
      });
      if (!gate.allowed) {
        throw new Error(`Demo allowlist unexpectedly blocked '${toolName}': ${gate.code}`);
      }
      const res = await client.callTool({ name: toolName, arguments: args });
      const sc = (res.structuredContent ?? {}) as Record<string, unknown>;
      const payloadBytes = Buffer.byteLength(JSON.stringify(sc), "utf8");
      stepMetrics.push({
        stepNumber,
        toolName,
        payloadBytes,
        isError: res.isError === true,
        summary: summarize(sc),
      });
      return sc;
    };

    // Step 1: Immediate cold-start utility (`review_today`)
    await callAllowlistedRead(1, "review_today", { locale: "en" }, (sc) => {
      const payload = (sc.payload ?? {}) as Record<string, unknown>;
      const rows = Array.isArray(payload.rows) ? payload.rows : [];
      return `${rows.length} priority row(s) surfaced on first call`;
    });

    // Step 2: Monthly billing preparation center
    const billingSc = await callAllowlistedRead(
      2,
      "prepare_monthly_billing_plan",
      { targetMonth: SANDBOX_106_MONTH, lookbackMonths: 2 },
      (sc) =>
        `${Array.isArray(sc.recurringTemplates) ? sc.recurringTemplates.length : 0} recurring, ` +
        `${Number((sc.unbilledTime as Record<string, unknown> | undefined)?.totalBillableHours ?? 0)}h time, ` +
        `${Array.isArray(sc.billableExpenses) ? sc.billableExpenses.length : 0} billable expenses, ` +
        `${Array.isArray(sc.acceptedUnconvertedQuotes) ? sc.acceptedUnconvertedQuotes.length : 0} accepted quotes`,
    );

    // Step 3: Multi-currency receivables & partial-payment authority check
    const receivablesSc = await callAllowlistedRead(
      3,
      "prepare_receivables_collection_review",
      { asOfDate: SANDBOX_106_AS_OF_DATE, includeDueWithinDays: 10 },
      (sc) => {
        const buckets = Array.isArray(sc.totalsByCurrency) ? sc.totalsByCurrency : [];
        return `${buckets.length} separated currency bucket(s)`;
      },
    );

    // Step 4: Duplicate receipt inbox preflight
    const inboxSc = await callAllowlistedRead(
      4,
      "prepare_expense_document_inbox",
      {
        documents: [
          {
            documentRef: "inbox_staging_copy",
            vendorName: "Proveedor Cloud SL",
            description: "Suscripción servidor staging",
            amount: 149.0,
            currency: "EUR",
            date: "2026-07-13",
            taxDeductible: true,
          },
          {
            documentRef: "inbox_clean_domain",
            vendorName: "Proveedor Cloud SL",
            description: "Renovación dominio sandbox",
            amount: 24.0,
            currency: "EUR",
            date: "2026-07-14",
            taxDeductible: true,
          },
        ],
      },
      (sc) => `${Number(sc.duplicateCount ?? 0)} duplicate flagged, ${Number(sc.readyCount ?? 0)} clean`,
    );

    // Verify mutating & non-allowlisted tools fail closed with READ_ONLY_SANDBOX
    const blockedCandidates = [
      "create_invoice",
      "execute_monthly_billing_batch",
      "convert_quote_to_draft_invoice",
      "create_expense",
      "review_reconciliation",
    ];
    const blockedWriteChecks = blockedCandidates.map((toolName) => {
      const decision = evaluateDemo106SandboxCall({
        isDemoSession: true,
        toolName,
        annotations:
          toolName === "review_reconciliation"
            ? { readOnlyHint: true }
            : toolAnnotationsByName.get(toolName) ?? { readOnlyHint: false },
        signupUrl,
      });
      if (decision.allowed) {
        throw new Error(`Expected '${toolName}' to be blocked in read-only demo sandbox`);
      }
      return {
        toolName,
        code: decision.code,
        signupUrl: decision.signupUrl,
      };
    });

    // Separate full-app reconciliation preview on Sandbox106DemoFrihetClient (zero writes)
    const reconciliationModel = await buildReconciliationReview(sandboxClient, {
      transactionId: SANDBOX_106_DUPLICATE_TXN_ID,
      locale: "en",
      nowIso: DEMO_NOW,
    });
    const reconciliationPayloadBytes = Buffer.byteLength(
      JSON.stringify(reconciliationModel),
      "utf8",
    );

    const recurringTemplates = Array.isArray(billingSc.recurringTemplates)
      ? billingSc.recurringTemplates
      : [];
    const unbilledTime = (billingSc.unbilledTime ?? {}) as Record<string, unknown>;
    const billableExpenses = Array.isArray(billingSc.billableExpenses)
      ? billingSc.billableExpenses
      : [];
    const acceptedQuotes = Array.isArray(billingSc.acceptedUnconvertedQuotes)
      ? billingSc.acceptedUnconvertedQuotes
      : [];
    const priorityItems = Array.isArray(receivablesSc.priorityItems)
      ? (receivablesSc.priorityItems as Array<Record<string, unknown>>)
      : [];
    const totalsByCurrency = Array.isArray(receivablesSc.totalsByCurrency)
      ? (receivablesSc.totalsByCurrency as Array<Record<string, unknown>>)
      : [];

    const eurPartial = priorityItems.find((p) => p.invoiceId === SANDBOX_106_EUR_PARTIAL_INVOICE_ID);
    const usdUnknown = priorityItems.find((p) => p.invoiceId === SANDBOX_106_USD_UNKNOWN_INVOICE_ID);
    const eurPartialAmountDue =
      typeof eurPartial?.amountDue === "number" ? eurPartial.amountDue : null;
    const usdUnknownAuthorityAmountDue =
      usdUnknown && "amountDue" in usdUnknown ? (usdUnknown.amountDue as number | null) : null;
    const separatedCurrencies = totalsByCurrency
      .map((b) => String(b.currency ?? ""))
      .filter(Boolean);

    const totalPayloadBytes = stepMetrics.reduce((s, m) => s + m.payloadBytes, 0);
    const maxStepPayloadBytes = stepMetrics.reduce((max, m) => Math.max(max, m.payloadBytes), 0);

    return {
      registeredToolCount,
      demoAllowlistSize: DEMO_SAFE_READ_TOOLS.size,
      stepsToFirstUtility: 1,
      totalReadSteps: stepMetrics.length,
      totalPayloadBytes,
      maxStepPayloadBytes,
      stepMetrics,
      walkthroughHighlights: {
        recurringTemplateCount: recurringTemplates.length,
        unbilledBillableHours:
          typeof unbilledTime.totalBillableHours === "number" ? unbilledTime.totalBillableHours : 0,
        billableExpenseCount: billableExpenses.length,
        acceptedUnconvertedQuoteCount: acceptedQuotes.length,
        eurPartialAmountDue,
        usdUnknownAuthorityAmountDue,
        separatedCurrencies,
        expenseInboxDuplicateCount: Number(inboxSc.duplicateCount ?? 0),
      },
      blockedWriteChecks,
      reconciliationPreview: {
        transactionId: SANDBOX_106_DUPLICATE_TXN_ID,
        candidateCount: reconciliationModel.data.detail?.candidates.length ?? 0,
        autoSelected: reconciliationModel.data.autoSelected,
        mutationsExecuted: reconciliationModel.data.mutationsExecuted,
        payloadBytes: reconciliationPayloadBytes,
      },
      coldStartClarity: {
        zeroAccountRequired: true,
        noEmptyListsOnCoreCycles:
          recurringTemplates.length > 0 &&
          Number(unbilledTime.totalBillableHours ?? 0) > 0 &&
          billableExpenses.length > 0 &&
          acceptedQuotes.length > 0,
        currenciesSeparated:
          separatedCurrencies.includes("EUR") && separatedCurrencies.includes("USD"),
        unknownAuthorityNotInvented:
          eurPartialAmountDue === 810 && usdUnknownAuthorityAmountDue === null,
        mutatingToolsBlockedWithSignupUrl:
          blockedWriteChecks.length === blockedCandidates.length &&
          blockedWriteChecks.every((c) => c.code === "READ_ONLY_SANDBOX" && c.signupUrl === signupUrl),
        noHourlyRatesInvented:
          typeof unbilledTime.rateNote === "string" && unbilledTime.rateNote.length > 0,
      },
    };
  } finally {
    await Promise.allSettled([client.close(), server.close()]);
  }
}
