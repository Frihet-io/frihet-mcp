/**
 * End-to-End Golden Business Journeys (2027 Pack 1.0.5+ Megasprint).
 *
 * Tests full multi-step ERP business cycles through real MCP protocol transports
 * (v8 ChatGPT, non-UI ChatGPT, and Claude/text-only fallback) and measures payload size,
 * zero unintended writes, closed-period / partial-failure recovery, and idempotency.
 */

import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

import { FrihetApiError } from "../client.js";
import type { IFrihetClient } from "../client-interface.js";
import { SENSITIVE_FIELD_NAMES } from "../redaction.js";
import { localMcpSurfaceComposition, registerMcpSurface } from "../server-composition.js";

function makeJourneyClient(overrides: Partial<IFrihetClient> = {}): IFrihetClient {
  return new Proxy(
    {},
    {
      get: (_target, prop) => {
        if (typeof prop !== "string" || ["then", "isDemoClient", "constructor"].includes(prop)) {
          return undefined;
        }
        if (prop in overrides) return overrides[prop as keyof IFrihetClient];
        return async () => ({ data: [], total: 0, limit: 10, offset: 0 });
      },
    },
  ) as IFrihetClient;
}

async function connectSurface(
  api: IFrihetClient,
  mode: "v8" | "claude",
  capabilities: Record<string, unknown> = {},
  clientName = "ChatGPT",
) {
  const server = new McpServer({ name: `golden-${mode}`, version: "1.0.5" });
  const comp =
    mode === "v8"
      ? localMcpSurfaceComposition(true, false, false, false, false, { openaiCandidateV8: true })
      : localMcpSurfaceComposition(false, false, true, false, false, { claudeCandidateNext: true });
  registerMcpSurface(server, api, comp);
  const client = new Client({ name: clientName, version: "1.0.5" }, { capabilities });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(st), client.connect(ct)]);
  return { client, close: () => Promise.allSettled([client.close(), server.close()]) };
}

function firstText(res: unknown): string {
  const obj = typeof res === "object" && res !== null ? (res as { content?: unknown }) : undefined;
  const arr = Array.isArray(obj?.content) ? obj.content : [];
  const block = arr[0] as { text?: unknown } | undefined;
  return typeof block?.text === "string" ? block.text : "";
}

function assertBoundedPayload(res: unknown, label: string, maxBytes = 30_000): void {
  const structuredBytes = Buffer.byteLength(JSON.stringify((res as { structuredContent?: unknown })?.structuredContent ?? {}), "utf8");
  assert.ok(structuredBytes <= maxBytes, `${label} structuredContent too large (${structuredBytes} > ${maxBytes})`);
}

function assertNoSensitiveKeys(obj: unknown, path = "root"): void {
  if (!obj || typeof obj !== "object") return;
  if (Array.isArray(obj)) {
    obj.forEach((v, i) => assertNoSensitiveKeys(v, `${path}[${i}]`));
    return;
  }
  for (const [k, v] of Object.entries(obj as Record<string, unknown>)) {
    assert.equal(
      (SENSITIVE_FIELD_NAMES as readonly string[]).includes(k),
      false,
      `Disallowed sensitive key "${k}" at ${path}`,
    );
    assertNoSensitiveKeys(v, `${path}.${k}`);
  }
}

describe("2027 End-to-End Golden Business Journeys", () => {
  test("J1: Monthly Billing Preparation Center -> review_monthly_billing -> execute_monthly_billing_batch & idempotent retry", async () => {
    const createCalls: Array<{ payload: Record<string, unknown>; idempotencyKey?: string }> = [];
    const seenKeys = new Map<string, Record<string, unknown>>();
    const api = makeJourneyClient({
      getBusinessContext: async () => ({ business: { name: "Nordic Studio", currency: "EUR" }, defaults: {}, plan: {} }),
      getCurrentPeriod: async () => ({ fiscalYear: "2026", fiscalYearStart: "01-01", status: "open", dateRange: { from: "2026-01-01", to: "2026-12-31" }, closing: null }),
      listSeries: async () => ({ data: [{ id: "ser_main", name: "General", pattern: "FAC-{YYYY}-{N}", prefix: "FAC-", purpose: "ordinary", documentFamily: "complete" }] }),
      listInvoices: async (q) => {
        const all = [
          {
            id: "inv_nov_1",
            documentNumber: "FAC-101",
            clientId: "cli_acme",
            clientName: "Acme Corp",
            status: "sent",
            issueDate: "2026-11-05",
            currency: "EUR",
            taxRate: 7,
            irpfRate: 7,
            items: [{ description: "Monthly Advisory", quantity: 1, unitPrice: 2000 }],
          },
        ];
        const filtered = all.filter((inv) => (!q?.from || inv.issueDate >= q.from) && (!q?.to || inv.issueDate <= q.to));
        return { data: filtered, total: filtered.length, limit: 100, offset: 0 };
      },
      getInvoice: async (id) => ({
        id,
        documentNumber: "FAC-101",
        clientId: "cli_acme",
        clientName: "Acme Corp",
        seriesId: "ser_main",
        status: "sent",
        issueDate: "2026-11-05",
        currency: "EUR",
        taxRate: 7,
        irpfRate: 7,
        items: [{ description: "Monthly Advisory", quantity: 1, unitPrice: 2000 }],
      }),
      listRecurringInvoices: async () => ({
        data: [{ id: "rec_1", name: "Beta Support", clientId: "cli_beta", clientName: "Beta Lab", frequency: "monthly", nextRunDate: "2026-12-15", active: true, total: 800, currency: "EUR" }],
        total: 1,
        limit: 10,
        offset: 0,
      }),
      listTimeEntries: async () => ({
        data: [{ id: "tm_1", projectName: "Platform Migration", duration: 180, billable: true, invoiceId: null, status: "unbilled" }],
        total: 1,
        limit: 10,
        offset: 0,
      }),
      getTimeSummary: async () => ({ totalHours: 3, billableHours: 3, nonBillableHours: 0, billedHours: 0, unbilledHours: 3 }),
      listExpenses: async () => ({
        data: [{ id: "exp_bill_1", description: "Cloud Pass-through", amount: 150, currency: "EUR", date: "2026-12-03", shouldBeInvoiced: true, billedInvoiceId: null, markup: 10 }],
        total: 1,
        limit: 10,
        offset: 0,
      }),
      listQuotes: async () => ({
        data: [{ id: "q_acc_1", quoteNumber: "PRES-9", clientId: "cli_gamma", clientName: "Gamma SL", status: "accepted", total: 1200, currency: "EUR", issueDate: "2026-12-01" }],
        total: 1,
        limit: 10,
        offset: 0,
      }),
      getQuote: async () => ({
        id: "q_acc_1",
        clientId: "cli_gamma",
        clientName: "Gamma SL",
        status: "accepted",
        currency: "EUR",
        taxRate: 21,
        items: [{ description: "Discovery Sprint", quantity: 1, unitPrice: 1200 }],
      }),
      createInvoice: async (payload, idempotencyKey) => {
        if (idempotencyKey && seenKeys.has(idempotencyKey)) {
          return seenKeys.get(idempotencyKey)!;
        }
        createCalls.push({ payload, idempotencyKey });
        const doc = {
          id: `inv_batch_${createCalls.length}`,
          documentNumber: `FAC-12-${createCalls.length}`,
          status: "draft",
          ...payload,
        };
        if (idempotencyKey) seenKeys.set(idempotencyKey, doc);
        return doc;
      },
    });

    const conn = await connectSurface(api, "v8", { extensions: { "io.modelcontextprotocol/ui": { mimeTypes: ["text/html;profile=mcp-app"] } } });
    try {
      const uiRes = await conn.client.callTool({
        name: "review_monthly_billing",
        arguments: { targetMonth: "2026-12", lookbackMonths: 2, locale: "es" },
      });
      assert.notEqual(uiRes.isError, true, firstText(uiRes));
      assertBoundedPayload(uiRes, "review_monthly_billing");
      assert.equal(createCalls.length, 0, "UI surface must execute 0 writes");

      const planRes = await conn.client.callTool({
        name: "prepare_monthly_billing_plan",
        arguments: { targetMonth: "2026-12", lookbackMonths: 2 },
      });
      assert.notEqual(planRes.isError, true, firstText(planRes));
      const plan = planRes.structuredContent as {
        mutationsExecuted: number;
        recurringTemplates: unknown[];
        unbilledTime: { totalBillableHours: number };
        billableExpenses: unknown[];
        acceptedUnconvertedQuotes: unknown[];
        availableSeries: unknown[];
      };
      assert.equal(plan.mutationsExecuted, 0);
      assert.equal(plan.recurringTemplates.length, 1);
      assert.equal(plan.unbilledTime.totalBillableHours, 3);
      assert.equal(plan.billableExpenses.length, 1);
      assert.equal(plan.acceptedUnconvertedQuotes.length, 1);
      assert.equal(plan.availableSeries.length, 1);

      const batchArgs = {
        targetMonth: "2026-12",
        batchId: "batch-2026-12-run1",
        seriesId: "ser_main",
        issueDate: "2026-12-15",
        selections: [
          { mode: "clone_invoice" as const, sourceInvoiceId: "inv_nov_1" },
          { mode: "convert_quote" as const, quoteId: "q_acc_1" },
        ],
        confirm: true,
      };
      const execRes = await conn.client.callTool({ name: "execute_monthly_billing_batch", arguments: batchArgs });
      assert.notEqual(execRes.isError, true, firstText(execRes));
      const execSc = execRes.structuredContent as { createdCount: number; failedCount: number; results: Array<{ fiscalBreakdown: { netTotal: number } | null; retryIdempotencyKey: string }> };
      assert.equal(execSc.createdCount, 2);
      assert.equal(execSc.failedCount, 0);
      assert.equal(execSc.results[0]?.fiscalBreakdown?.netTotal, 2000);
      assert.equal(execSc.results[0]?.retryIdempotencyKey, "batch-2026-12-run1-item-0");

      await conn.client.callTool({ name: "execute_monthly_billing_batch", arguments: batchArgs });
      assert.equal(createCalls.length, 2, "Idempotent batch retry must reuse idempotency keys without duplicate creation");
    } finally {
      await conn.close();
    }
  });

  test("J2: Partial failure recovery and closed-period gating in execute_monthly_billing_batch", async () => {
    let closedPeriod = true;
    let createCount = 0;
    const api = makeJourneyClient({
      getCurrentPeriod: async () => ({
        fiscalYear: "2026",
        fiscalYearStart: "01-01",
        status: closedPeriod ? "closed" : "open",
        dateRange: { from: "2026-01-01", to: "2026-12-31" },
        closing: null,
      }),
      createInvoice: async (payload) => {
        createCount++;
        if (payload.clientId === "cli_fail") {
          throw new Error("Transient upstream timeout");
        }
        return { id: `inv_ok_${createCount}`, documentNumber: `F-${createCount}`, status: "draft", ...payload };
      },
    });

    const conn = await connectSurface(api, "v8");
    try {
      const blocked = await conn.client.callTool({
        name: "execute_monthly_billing_batch",
        arguments: {
          targetMonth: "2026-12",
          batchId: "batch-closed-01",
          selections: [{ mode: "custom_items", clientId: "cli_1", clientName: "Alpha", taxRate: 21, items: [{ description: "S1", quantity: 1, unitPrice: 100 }] }],
          confirm: true,
        },
      });
      assert.equal(blocked.isError, true);
      assert.equal((blocked.structuredContent as { periodBlocked: boolean; mutationsExecuted: number }).periodBlocked, true);
      assert.equal(createCount, 0);

      closedPeriod = false;
      const partial = await conn.client.callTool({
        name: "execute_monthly_billing_batch",
        arguments: {
          targetMonth: "2026-12",
          batchId: "batch-partial-01",
          selections: [
            { mode: "custom_items", clientId: "cli_ok1", clientName: "Ok One", taxRate: 21, items: [{ description: "A", quantity: 1, unitPrice: 100 }] },
            { mode: "custom_items", clientId: "cli_fail", clientName: "Fail Two", taxRate: 21, items: [{ description: "B", quantity: 1, unitPrice: 200 }] },
            { mode: "custom_items", clientId: "cli_ok3", clientName: "Ok Three", taxRate: 21, items: [{ description: "C", quantity: 1, unitPrice: 300 }] },
          ],
          confirm: true,
        },
      });
      assert.notEqual(partial.isError, true);
      const sc = partial.structuredContent as { createdCount: number; failedCount: number; results: Array<{ status: string; retryIdempotencyKey: string }> };
      assert.equal(sc.createdCount, 2);
      assert.equal(sc.failedCount, 1);
      assert.equal(sc.results[1]?.status, "failed_recoverable");
      assert.equal(sc.results[1]?.retryIdempotencyKey, "batch-partial-01-item-1");
    } finally {
      await conn.close();
    }
  });

  test("J3: Quote -> Draft Invoice conversion, double-conversion guard, and atomic CAS update", async () => {
    let quoteConvertedId: string | undefined;
    const api = makeJourneyClient({
      getQuote: async (id) => ({
        id,
        clientId: "cli_1",
        clientName: "Acme",
        status: "accepted",
        currency: "EUR",
        taxRate: 7,
        irpfRate: 7,
        ...(quoteConvertedId ? { convertedInvoiceId: quoteConvertedId } : {}),
        items: [{ description: "Sprint", quantity: 1, unitPrice: 2000 }],
      }),
      createInvoice: async (payload) => {
        quoteConvertedId = "inv_from_q1";
        return { id: "inv_from_q1", documentNumber: "F-90", status: "draft", ...payload };
      },
      updateInvoice: async (id, body) => ({
        id,
        documentNumber: "F-90",
        status: "draft",
        items: [{ description: "Sprint", quantity: 1, unitPrice: 2000 }],
        taxRate: 7,
        irpfRate: 7,
        notes: body.notes,
      }),
    });

    const conn = await connectSurface(api, "v8");
    try {
      const conv = await conn.client.callTool({
        name: "convert_quote_to_draft_invoice",
        arguments: { quoteId: "q_1", confirm: true },
      });
      assert.notEqual(conv.isError, true);
      assert.equal((conv.structuredContent as { fiscalBreakdown: { netTotal: number } }).fiscalBreakdown.netTotal, 2000);

      const doubleConv = await conn.client.callTool({
        name: "convert_quote_to_draft_invoice",
        arguments: { quoteId: "q_1", confirm: true },
      });
      assert.equal(doubleConv.isError, true);
      assert.match(firstText(doubleConv), /already converted to invoice 'inv_from_q1'/i);

      const upd = await conn.client.callTool({
        name: "update_draft_invoice",
        arguments: { id: "inv_from_q1", notes: "PO-77", confirm: true },
      });
      assert.notEqual(upd.isError, true);
      assert.equal((upd.structuredContent as { notes: string }).notes, "PO-77");
    } finally {
      await conn.close();
    }
  });

  test("J4: Accounts Receivable collection cycle + read-only stored payment link + CRM follow-up log", async () => {
    let checkoutSessionsCreated = 0;
    const loggedActivities: Array<Record<string, unknown>> = [];
    const api = makeJourneyClient({
      listInvoices: async () => ({
        data: [
          {
            id: "inv_due_eur",
            documentNumber: "F-201",
            clientId: "cli_1",
            clientName: "Acme",
            status: "overdue",
            issueDate: "2026-10-01",
            dueDate: "2026-11-15",
            total: 1210,
            currency: "EUR",
          },
          {
            id: "inv_due_usd",
            documentNumber: "F-202",
            clientId: "cli_2",
            clientName: "Pacific Inc",
            status: "sent",
            issueDate: "2026-12-01",
            dueDate: "2026-12-18",
            total: 500,
            currency: "USD",
          },
        ],
        total: 2,
        limit: 10,
        offset: 0,
      }),
      getInvoicePaymentLink: async (id) =>
        id === "inv_due_eur"
          ? {
              invoiceId: id,
              invoiceNumber: "F-201",
              status: "overdue",
              payable: true,
              unavailableReason: null,
              paymentState: "ready" as const,
              paymentUrl: "https://app.frihet.io/pay/ws_1/inv_due_eur/tok_1234567890abcdef",
              currency: "EUR",
              totalAmount: 1210,
              amountPaid: 400,
              amountDue: 810,
              authoritySource: "payment_authority_v1" as const,
              authorityState: "verified" as const,
              tokenPolicy: { version: "v1" as const, expires: false as const, revalidatesOnOpenAndPay: true as const },
              observedAt: "2026-12-15T06:00:00Z",
            }
          : {
              invoiceId: id,
              invoiceNumber: "F-202",
              status: "sent",
              payable: false,
              unavailableReason: "authority_state_unknown" as const,
              paymentState: "unknown" as const,
              paymentUrl: "https://app.frihet.io/pay/ws_1/inv_due_usd/tok_1234567890abcdef",
              currency: "USD",
              totalAmount: 500,
              amountPaid: 100,
              amountDue: 400,
              authoritySource: "legacy_projection" as const,
              authorityState: "unknown" as const,
              tokenPolicy: { version: "v1" as const, expires: false as const, revalidatesOnOpenAndPay: true as const },
              observedAt: "2026-12-15T06:00:00Z",
            },
      logClientActivity: async (_cid, body) => {
        loggedActivities.push(body);
        return { id: "act_1", type: String(body.type ?? "email"), title: String(body.title ?? "Follow-up"), timestamp: "2026-12-15T06:00:00Z" };
      },
      createInvoice: async () => {
        checkoutSessionsCreated++;
        return {};
      },
    });

    const conn = await connectSurface(api, "v8");
    try {
      const rec = await conn.client.callTool({
        name: "prepare_receivables_collection_review",
        arguments: { asOfDate: "2026-12-15", includeDueWithinDays: 7 },
      });
      assert.notEqual(rec.isError, true, firstText(rec));
      const sc = rec.structuredContent as {
        overdueCount: number;
        dueSoonCount: number;
        totalsByCurrency: Array<{ currency: string; nominalOpenTotal: number; verifiedAmountDueTotal: number | null }>;
        priorityItems: Array<{ invoiceId: string; authorizedPortalUrl: string | null; amountDue: number | null; paymentState: string | null }>;
        mutationsExecuted: number;
      };
      assert.equal(sc.mutationsExecuted, 0);
      assert.equal(sc.overdueCount, 1);
      assert.equal(sc.dueSoonCount, 1);
      assert.equal(sc.totalsByCurrency.length, 2, "Currencies EUR and USD must remain separate");
      const eurBucket = sc.totalsByCurrency.find((b) => b.currency === "EUR")!;
      assert.equal(eurBucket.verifiedAmountDueTotal, 810);
      assert.equal(sc.priorityItems[0]?.authorizedPortalUrl, "https://app.frihet.io/pay/ws_1/inv_due_eur/tok_1234567890abcdef");
      const usdItem = sc.priorityItems.find((p) => p.invoiceId === "inv_due_usd")!;
      assert.equal(usdItem.amountDue, null, "Unknown authority must null unverified upstream balance");
      assert.equal(usdItem.authorizedPortalUrl, null, "Unknown/unpayable authority must suppress portal link");

      const linkRead = await conn.client.callTool({ name: "get_invoice_payment_link", arguments: { id: "inv_due_eur" } });
      assert.notEqual(linkRead.isError, true);
      assert.equal(checkoutSessionsCreated, 0);

      const act = await conn.client.callTool({
        name: "log_client_activity",
        arguments: { clientId: "cli_1", type: "email", title: "Gentle reminder F-201", confirm: true },
      });
      assert.notEqual(act.isError, true);
      assert.equal(loggedActivities.length, 1);
    } finally {
      await conn.close();
    }
  });

  test("J5: Multi-receipt Expense Document Inbox preflight + vendor resolution + idempotent creation", async () => {
    const created: Array<Record<string, unknown>> = [];
    const api = makeJourneyClient({
      getCurrentPeriod: async () => ({ fiscalYear: "2026", fiscalYearStart: "01-01", status: "open", dateRange: { from: "2026-01-01", to: "2026-12-31" }, closing: null }),
      listVendors: async () => ({ data: [{ id: "ven_aws", name: "AWS Europe" }], total: 1, limit: 10, offset: 0 }),
      listExpenses: async () => ({
        data: [{ id: "exp_old", description: "AWS Nov", amount: 99, date: "2026-12-11", vendorId: "ven_aws" }],
        total: 1,
        limit: 10,
        offset: 0,
      }),
      createExpense: async (payload) => {
        created.push(payload);
        return { id: `exp_new_${created.length}`, ...payload };
      },
    });

    const conn = await connectSurface(api, "v8");
    try {
      const inbox = await conn.client.callTool({
        name: "prepare_expense_document_inbox",
        arguments: {
          documents: [
            { documentRef: "rec_clean", vendorName: "AWS Europe", description: "Cloud S3", amount: 42, date: "2026-12-14", taxDeductible: true },
            { documentRef: "rec_intra_dup", vendorName: "AWS Europe", description: "Cloud S3 copy", amount: 42, date: "2026-12-14", taxDeductible: true },
            { documentRef: "rec_ws_dup", vendorName: "AWS Europe", description: "AWS Dec dup", amount: 99, date: "2026-12-12", taxDeductible: true },
            { documentRef: "rec_incomplete", vendorName: "Figma", description: "Seats" },
          ],
        },
      });
      assert.notEqual(inbox.isError, true, firstText(inbox));
      assert.equal(created.length, 0);
      const sc = inbox.structuredContent as {
        readyCount: number;
        duplicateCount: number;
        missingDataCount: number;
        items: Array<{ documentRef: string; vendorResolution: string; duplicateStatus: string; readyToRecord: boolean; recommendedIdempotencyKey: string }>;
      };
      assert.equal(sc.readyCount, 1);
      assert.equal(sc.duplicateCount, 2);
      assert.equal(sc.missingDataCount, 1);
      assert.equal(sc.items[0]?.vendorResolution, "matched_existing");
      assert.equal(sc.items[1]?.duplicateStatus, "intra_batch_duplicate");
      assert.equal(sc.items[2]?.duplicateStatus, "workspace_duplicate_3d");

      const expRes = await conn.client.callTool({
        name: "create_expense",
        arguments: {
          description: "Cloud S3",
          amount: 42,
          date: "2026-12-14",
          vendorId: "ven_aws",
          taxDeductible: true,
          idempotencyKey: sc.items[0]!.recommendedIdempotencyKey,
          confirm: true,
        },
      });
      assert.notEqual(expRes.isError, true);
      assert.equal(created.length, 1);
    } finally {
      await conn.close();
    }
  });

  test("J6: Cross-Workspace Context Search blocks NIF/IBAN lookups and returns clean deep-linked hits", async () => {
    const api = makeJourneyClient({
      globalSearch: async ({ q, types, limit, offset }) => ({
        query: q,
        types: types ?? ["clients", "invoices"],
        total: 2,
        limit: limit ?? 15,
        offset: offset ?? 0,
        hasMore: false,
        data: [
          { type: "clients", id: "cli_acme", title: "Acme Global SL", subtitle: "Retainer client", status: "active", clientTaxId: "B99999999" },
          { type: "invoices", id: "inv_9", title: "FAC-2026-009", subtitle: "Acme Global SL", status: "overdue", date: "2026-12-01", total: 1500, currency: "EUR" },
        ],
      }),
    });

    const conn = await connectSurface(api, "v8");
    try {
      const blockedNif = await conn.client.callTool({
        name: "search_workspace_context",
        arguments: { query: "B99999999" },
      });
      assert.equal(blockedNif.isError, true);

      const blockedIban = await conn.client.callTool({
        name: "search_workspace_context",
        arguments: { query: "ES9121000418450200051332" },
      });
      assert.equal(blockedIban.isError, true);

      const blockedLabeledIban = await conn.client.callTool({
        name: "search_workspace_context",
        arguments: { query: "IBAN: ES91 2100 0418 4502 0005 1332" },
      });
      assert.equal(blockedLabeledIban.isError, true);

      const blockedMixedCard = await conn.client.callTool({
        name: "search_workspace_context",
        arguments: { query: "Acme 4111 1111 1111 1111" },
      });
      assert.equal(blockedMixedCard.isError, true);

      const safeCommercialPrefix = await conn.client.callTool({
        name: "search_workspace_context",
        arguments: { query: "ES21 Services Ltd" },
      });
      assert.notEqual(safeCommercialPrefix.isError, true, "Legitimate commercial query with ES21 prefix must not false-positive as IBAN");

      const safe = await conn.client.callTool({
        name: "search_workspace_context",
        arguments: { query: "Acme" },
      });
      assert.notEqual(safe.isError, true);
      assertNoSensitiveKeys(safe.structuredContent);
      const hits = (safe.structuredContent as { results: Array<{ appUrl: string | null; nextReadTool: string }> }).results;
      assert.equal(hits[0]?.appUrl, "https://app.frihet.io/clients/cli_acme");
      assert.equal(hits[1]?.nextReadTool, "get_invoice");
    } finally {
      await conn.close();
    }
  });

  test("J7: Daily Attention (Hoy) -> Invoice Review -> Atomic Draft Conflict 409 handling", async () => {
    const api = makeJourneyClient({
      getBusinessContext: async () => ({ business: { name: "Studio", currency: "EUR" }, defaults: {}, plan: {} }),
      listInvoices: async () => ({
        data: [{ id: "inv_d1", documentNumber: "F-01", clientName: "Acme", status: "draft", issueDate: "2026-12-14", total: 500, currency: "EUR" }],
        total: 1,
        limit: 10,
        offset: 0,
      }),
      updateInvoice: async () => {
        throw new FrihetApiError(409, "INVOICE_STATUS_PRECONDITION_FAILED", "No longer draft");
      },
    });

    const conn = await connectSurface(api, "v8", { extensions: { "io.modelcontextprotocol/ui": { mimeTypes: ["text/html;profile=mcp-app"] } } });
    try {
      const today = await conn.client.callTool({ name: "review_today", arguments: { locale: "en" } });
      assert.notEqual(today.isError, true);
      assertBoundedPayload(today, "review_today");

      const invUi = await conn.client.callTool({ name: "review_invoices", arguments: { locale: "en" } });
      assert.notEqual(invUi.isError, true);
      assertBoundedPayload(invUi, "review_invoices");

      const conflict = await conn.client.callTool({
        name: "update_draft_invoice",
        arguments: { id: "inv_d1", notes: "Late change", confirm: true },
      });
      assert.equal(conflict.isError, true);
      assert.match(firstText(conflict), /HTTP 409 conflict/i);
    } finally {
      await conn.close();
    }
  });

  test("J8: Cross-Host Portability (ChatGPT UI vs ChatGPT text-only fallback) & KPI invariants", async () => {
    const api = makeJourneyClient({
      getBusinessContext: async () => ({ business: { name: "Atelier", currency: "EUR" }, defaults: {}, plan: {} }),
      listInvoices: async () => ({
        data: [{ id: "inv_1", documentNumber: "F-10", clientId: "cli_1", clientName: "Acme", status: "sent", issueDate: "2026-12-01", total: 1000, currency: "EUR" }],
        total: 1,
        limit: 10,
        offset: 0,
      }),
    });

    const uiConn = await connectSurface(api, "v8", { extensions: { "io.modelcontextprotocol/ui": { mimeTypes: ["text/html;profile=mcp-app"] } } }, "ChatGPT");
    const textConn = await connectSurface(api, "v8", {}, "Codex CLI");
    try {
      const resUi = await uiConn.client.callTool({ name: "review_invoices", arguments: { locale: "en" } });
      const resText = await textConn.client.callTool({ name: "review_invoices", arguments: { locale: "en" } });
      assert.notEqual(resUi.isError, true);
      assert.notEqual(resText.isError, true);

      const scUi = resUi.structuredContent as { _adapter: string; totals: unknown };
      const scText = resText.structuredContent as { _adapter: string; totals: unknown };
      assert.equal(scUi._adapter, "chatgpt-bounded");
      assert.equal(scText._adapter, "text-only");
      assert.deepEqual(scUi.totals, scText.totals, "Financial totals must match across UI and text-only hosts");
      assertBoundedPayload(resUi, "review_invoices(ui)");
      assertBoundedPayload(resText, "review_invoices(text-only)");
    } finally {
      await Promise.all([uiConn.close(), textConn.close()]);
    }
  });
});
