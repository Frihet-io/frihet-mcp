/**
 * End-to-end verification tests for Frihet MCP Apps surfaces:
 * `reconciliation-review`, `expense-review`, `today-summary` («Hoy»),
 * and PR #362 shell/bridge hardening fixes (#351 Slices 2-3).
 */

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import vm from "node:vm";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

import type { IFrihetClient } from "../client-interface.js";
import { DemoFrihetClient } from "../demo-client.js";
import {
  buildExpenseReview,
  EXPENSE_REVIEW_RESOURCE_URI,
  formatExpenseReviewText,
  type ExpenseReviewViewModel,
} from "../mcp-apps/expense-review.js";
import { computeMcpAppHtmlSha256, renderMcpAppHtml } from "../mcp-apps/html-shell.js";
import {
  buildInvoiceReview,
  INVOICE_REVIEW_RESOURCE_URI,
  type InvoiceReviewViewModel,
} from "../mcp-apps/invoice-review.js";
import {
  buildMonthlyBillingReview,
  formatMonthlyBillingReviewText,
  MONTHLY_BILLING_REVIEW_RESOURCE_URI,
  type MonthlyBillingReviewViewModel,
} from "../mcp-apps/monthly-billing-review.js";
import {
  MCP_APP_EXTENSION_ID,
  MCP_APP_MIME_TYPE,
} from "../mcp-apps/negotiation.js";
import {
  buildReconciliationReview,
  formatReconciliationReviewText,
  RECONCILIATION_REVIEW_RESOURCE_URI,
  type ReconciliationReviewViewModel,
} from "../mcp-apps/reconciliation-review.js";
import { registerMcpApps } from "../mcp-apps/register.js";
import {
  buildTodaySummary,
  formatTodaySummaryText,
  TODAY_SUMMARY_RESOURCE_URI,
  type TodaySummaryViewModel,
} from "../mcp-apps/today-summary.js";
import { generateDailyOperationalBrief } from "../workflows/daily-operational-brief.js";
import { classifyMcpAppClientError, formatMoneyTriState, type TriStateAmount } from "../mcp-apps/view-model.js";
import { auditMcpAppWidgetOriginReadiness } from "../mcp-apps/widget-origin.js";
import { localMcpSurfaceComposition, registerMcpSurface } from "../server-composition.js";

function makeReadOnlyGuardClient(
  overrides: Partial<IFrihetClient> = {},
  writes: string[] = [],
): IFrihetClient {
  return new Proxy(
    {},
    {
      get: (_target, prop) => {
        if (typeof prop !== "string" || ["then", "isDemoClient", "constructor"].includes(prop)) {
          return undefined;
        }
        if (prop in overrides) {
          return overrides[prop as keyof IFrihetClient];
        }
        if (
          prop.startsWith("create") ||
          prop.startsWith("update") ||
          prop.startsWith("delete") ||
          prop.startsWith("issue") ||
          prop.startsWith("send") ||
          prop.startsWith("mark") ||
          prop.startsWith("apply") ||
          prop.startsWith("refund") ||
          prop === "matchTransactionToInvoice" ||
          prop === "categorizeTransaction"
        ) {
          return () => {
            writes.push(prop);
            throw new Error(`Unexpected write on read-only review view: ${prop}`);
          };
        }
        return async () => ({ data: [], total: 0, limit: 10, offset: 0 });
      },
    },
  ) as IFrihetClient;
}

async function connectMcpAppsHost(
  api: IFrihetClient,
  opts: { uiClient?: boolean; clientName?: string } = {},
) {
  const server = new McpServer({ name: "frihet-mcp-apps-surfaces-test", version: "1.0.0" });
  registerMcpSurface(
    server,
    api,
    localMcpSurfaceComposition(false, false, false, false, false, { mcpAppsMode: true }),
  );
  const client = new Client(
    { name: opts.clientName ?? "test-host", version: "1.0.0" },
    opts.uiClient
      ? {
          capabilities: {
            extensions: {
              [MCP_APP_EXTENSION_ID]: { mimeTypes: [MCP_APP_MIME_TYPE] },
            },
          } as never,
        }
      : { capabilities: {} },
  );
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(st), client.connect(ct)]);
  return {
    client,
    close: () => Promise.allSettled([client.close(), server.close()]),
  };
}

describe("MCP Apps all 5 surfaces registration & isolation (#351)", () => {
  test("registers all 5 ui:// resources and 5 read-only review_* tools within 50 KB and widget-origin readiness", async () => {
    const { client, close } = await connectMcpAppsHost(new DemoFrihetClient(), {
      uiClient: true,
      clientName: "Antigravity",
    });
    try {
      const resources = await client.listResources();
      const uris = new Set(resources.resources.map((r) => r.uri));
      assert.equal(uris.has(INVOICE_REVIEW_RESOURCE_URI), true);
      assert.equal(uris.has(RECONCILIATION_REVIEW_RESOURCE_URI), true);
      assert.equal(uris.has(EXPENSE_REVIEW_RESOURCE_URI), true);
      assert.equal(uris.has(TODAY_SUMMARY_RESOURCE_URI), true);
      assert.equal(uris.has(MONTHLY_BILLING_REVIEW_RESOURCE_URI), true);

      const tools = await client.listTools();
      for (const [name, uri] of [
        ["review_invoices", INVOICE_REVIEW_RESOURCE_URI],
        ["review_reconciliation", RECONCILIATION_REVIEW_RESOURCE_URI],
        ["review_expenses", EXPENSE_REVIEW_RESOURCE_URI],
        ["review_today", TODAY_SUMMARY_RESOURCE_URI],
        ["review_monthly_billing", MONTHLY_BILLING_REVIEW_RESOURCE_URI],
      ] as const) {
        const t = tools.tools.find((item) => item.name === name);
        assert.ok(t, `Missing tool ${name}`);
        assert.equal(t.annotations?.readOnlyHint, true);
        assert.equal(t.annotations?.destructiveHint, false);
        assert.deepEqual((t._meta as Record<string, unknown>)?.ui, {
          resourceUri: uri,
          visibility: ["model", "app"],
        });
      }

      for (const rawName of ["list_transactions", "list_expenses", "get_banking_transaction_suggestions"]) {
        const rawTool = tools.tools.find((item) => item.name === rawName)!;
        assert.equal((rawTool._meta as Record<string, unknown> | undefined)?.ui, undefined);
      }

      for (const uri of [
        INVOICE_REVIEW_RESOURCE_URI,
        RECONCILIATION_REVIEW_RESOURCE_URI,
        EXPENSE_REVIEW_RESOURCE_URI,
        TODAY_SUMMARY_RESOURCE_URI,
        MONTHLY_BILLING_REVIEW_RESOURCE_URI,
      ]) {
        const res = await client.readResource({ uri });
        const content = res.contents[0] as { text?: string; _meta?: Record<string, unknown> };
        const html = content.text ?? "";
        assert.ok(Buffer.byteLength(html, "utf8") < 50_000, `${uri} exceeded 50_000 bytes`);
        assert.ok(html.includes("default-src 'none'"));
        assert.ok(!/https?:\/\//iu.test(html));
        const originReport = auditMcpAppWidgetOriginReadiness(html, content._meta);
        assert.equal(originReport.compatible, true, `Widget origin audit failed for ${uri}: ${originReport.issues.join("; ")}`);
        const digest = await computeMcpAppHtmlSha256(html);
        assert.match(digest, /^[0-9a-f]{64}$/u);
      }
    } finally {
      await close();
    }

    const excludedServer = new McpServer({ name: "exclude-test", version: "1.0.0" });
    registerMcpApps(excludedServer, new DemoFrihetClient(), {
      excludeSurfaces: new Set(["monthly-billing-review"]),
    });
    const exClient = new Client({ name: "test", version: "1.0.0" }, { capabilities: {} });
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([excludedServer.connect(st), exClient.connect(ct)]);
    try {
      const exTools = await exClient.listTools();
      const exRes = await exClient.listResources();
      assert.equal(exTools.tools.some((t) => t.name === "review_monthly_billing"), false);
      assert.equal(exRes.resources.some((r) => r.uri === MONTHLY_BILLING_REVIEW_RESOURCE_URI), false);
    } finally {
      await Promise.allSettled([exClient.close(), excludedServer.close()]);
    }
  });
});

describe("reconciliation-review safety (#351): missing is not zero, no auto-selection", () => {
  type Sug = Record<string, unknown>;
  const detailFor = async (suggestions: Sug[], mode: "detail" | "list" = "detail", status?: string) => {
    const writes: string[] = [];
    const api = makeReadOnlyGuardClient(
      {
        getBusinessContext: async () => ({ business: { name: "Acme Iberia SL", currency: "EUR", fiscalZone: "PENINSULA" } }),
        listTransactions: async () => ({
          data: [{ id: "tx_1", date: "2026-11-10", description: "Transferencia", amount: 100, currency: "EUR", status: "unmatched" }],
          total: 1,
          limit: 10,
          offset: 0,
        }),
        getBankingTransactionSuggestions: async (txId: string) =>
          ({ transactionId: txId, limit: 10, suggestions }) as unknown as Awaited<ReturnType<IFrihetClient["getBankingTransactionSuggestions"]>>,
      },
      writes,
    );
    const model = await buildReconciliationReview(api, { ...(mode === "detail" ? { transactionId: "tx_1" } : {}), status, locale: "en" });
    assert.deepEqual(writes, []);
    return model;
  };
  const sug = (id: string, extra: Sug): Sug => ({
    documentId: id, documentType: "invoice", suggested: false, amountDiff: 0, dateDiff: 0, reasons: ["r"], breakdown: [], ...extra,
  });

  test("rows as the app stores them: a reconciled one is not pending, and no candidates are asked for it", async () => {
    const asked: string[] = [];
    const stored = [
      { id: "t1", connectionId: "acc_1", date: "2026-11-05", description: "Cobro", amount: 121, currency: "EUR", status: "matched", reconciled: true, reconciledWith: "invoice", reconciledId: "inv_9" },
      { id: "t2", connectionId: "acc_1", date: "2026-11-04", description: "Cuota", amount: -90, currency: "EUR", status: "categorized" },
      { id: "t3", connectionId: "acc_1", date: "2026-11-03", description: "Compra", amount: -15, currency: "EUR", status: "recognized", reconciled: false },
      { id: "t4", connectionId: "acc_1", date: "2026-11-02", description: "Sync", amount: -7, currency: "EUR", reconciled: false },
      { id: "t5", connectionId: "acc_1", date: "2026-11-01", description: "Traspaso", amount: 50, currency: "EUR", status: "excluded", reconciled: false },
      { id: "t6", connectionId: "acc_2", date: "2026-10-31", description: "Antiguo", amount: 5, currency: "EUR", reconciled: true },
    ];
    const api = makeReadOnlyGuardClient({
      getBusinessContext: async () => ({ business: { name: "Acme Iberia SL", currency: "EUR" } }),
      listTransactions: async (p?: { status?: string }) => {
        const data = stored.filter((r) => !p?.status || r.status === p.status);
        return { data, total: data.length, limit: 10, offset: 0 };
      },
      listInvoices: async () => ({ data: [], total: 0, limit: 50, offset: 0 }),
      listExpenses: async () => ({ data: [], total: 0, limit: 50, offset: 0 }),
      getBankingTransactionSuggestions: async (transactionId: string) => { asked.push(transactionId); return { transactionId, limit: 5, suggestions: [] }; },
    } as unknown as Parameters<typeof makeReadOnlyGuardClient>[0], []);
    const list = await buildReconciliationReview(api, { locale: "en" });
    assert.deepEqual(list.data.rows.map((r) => r.cells.candidates), ["Matched (inv_9)", "Matched", "0", "0", "Excluded", "Matched"]);
    assert.deepEqual(asked, ["t3", "t4"]);
    assert.equal(list.data.cards.find((c) => c.label === "Unmatched")?.value, "2");
    const detail = await buildReconciliationReview(api, { transactionId: "t1", locale: "en" });
    const field = (label: string) => detail.data.detail?.fields.find((f) => f.label === label)?.value;
    assert.deepEqual([field("Account ID"), field("Linked document")], ["acc_1", "inv_9"]);
    assert.deepEqual(asked, ["t3", "t4"], "nor in the detail of a reconciled row");

    // A word that the app never stores finds nothing: that is not the same as "there are none".
    const wrong = await buildReconciliationReview(api, { status: "posted", locale: "en" });
    assert.equal(wrong.state, "empty");
    assert.match(formatReconciliationReviewText(wrong), /raw, recognized, matched, categorized or excluded/);
    assert.match(wrong.data.note, /raw, recognized, matched, categorized or excluded/);
    const emptyApi = makeReadOnlyGuardClient({
      getBusinessContext: async () => ({ business: {} }),
      listTransactions: async () => ({ data: [], total: 0, limit: 10, offset: 0 }),
    } as unknown as Parameters<typeof makeReadOnlyGuardClient>[0], []);
    for (const status of ["raw", "recognized", "matched", "categorized", "excluded"]) {
      const none = await buildReconciliationReview(emptyApi, { status, locale: "en" });
      assert.equal(none.state, "empty");
      assert.doesNotMatch(formatReconciliationReviewText(none) + none.data.note, /raw, recognized/, status);
    }
    const found = await detailFor([], "list", "new_word");
    assert.deepEqual([found.state, /raw, recognized/.test(found.data.note)], ["ready", false], "a word that does find rows is not unknown");
    const demo = await buildReconciliationReview(new DemoFrihetClient(), { status: "zzz", locale: "en" });
    assert.equal(demo.state, "empty");
    assert.doesNotMatch(formatReconciliationReviewText(demo) + demo.data.note, /raw, recognized/);
  });

  test("one transaction: it says that it does not exist only when every row was read without filters", async () => {
    const rows = Array.from({ length: 300 }, (_, i) => ({ id: `t${i}`, date: "2026-12-01", amount: 5, description: "Card", status: "raw" }));
    const ask = async (count: number, input: Parameters<typeof buildReconciliationReview>[1]) => {
      const api = {
        getBusinessContext: async () => ({ currency: "EUR" }),
        listTransactions: async ({ status, limit = 50, offset = 0 }: { status?: string; limit?: number; offset?: number }) => {
          const all = rows.slice(0, count).filter((row) => !status || row.status === status);
          return { data: all.slice(offset, offset + limit), total: all.length, limit, offset };
        },
        listInvoices: async () => ({ data: [], total: 0, limit: 50, offset: 0 }),
        listExpenses: async () => ({ data: [], total: 0, limit: 50, offset: 0 }),
        getBankingTransactionSuggestions: async (transactionId: string) => ({ transactionId, limit: 5, suggestions: [] }),
      } as unknown as IFrihetClient;
      const model = await buildReconciliationReview(api, input);
      return [model.state, model.error?.code, model.error?.message, model.error?.remediation].join(" | ");
    };
    const absent = /^error \| not_found \| Bank transaction not found in the authorized workspace\. \| Refresh the authorized transaction list before inspecting candidates\.$/;
    const unread = /^error \| not_found \| The transaction is not among the ones read\. It can still exist: only those that match the filters are read, and 250 at most\. \| Repeat without filters, or with filters that include it, such as its account and its dates\.$/;
    assert.match(await ask(250, { transactionId: "other", locale: "en" }), absent);
    assert.match(await ask(251, { transactionId: "other", locale: "en" }), unread);
    assert.match(await ask(300, { transactionId: "t299", locale: "en" }), unread); // it exists, after the last row read
    assert.match(await ask(300, { transactionId: "t249", locale: "en" }), /^ready /);
    for (const filter of [{ status: "matched" }, { accountId: "a" }, { from: "2026-01-01" }, { to: "2026-12-31" }]) {
      assert.match(await ask(3, { transactionId: filter.status ? "t1" : "other", locale: "en", ...filter }), unread, JSON.stringify(filter));
    }
    assert.match(await ask(3, { transactionId: "t1", status: "matched", locale: "es" }), / \| El movimiento no está entre los leídos\. Puede existir: solo se leen los que cumplen los filtros, y como máximo 250\. \| Repite sin filtros, o con filtros que lo incluyan, como su cuenta y sus fechas\.$/);
    assert.match(await ask(3, { transactionId: "t1", status: "matched", locale: "sv" }), / \| Transaktionen finns inte bland dem som lästes\. Den kan ändå finnas: bara de som matchar filtren läses, och högst 250\. \| Försök igen utan filter, eller med filter som omfattar den, till exempel dess konto och datum\.$/);
  });

  test("empty suggestions: nothing is selected and the text says so", async () => {
    const model = await detailFor([]);
    assert.equal(model.data.autoSelected, null);
    assert.equal(model.data.detail?.autoSelected, null);
    assert.equal(model.data.detail?.candidates.length, 0);
    assert.ok(formatReconciliationReviewText(model).includes("No candidate matches suggested"));
  });

  test("tie between the top two candidates: nothing is selected, both stay listed", async () => {
    const model = await detailFor([
      sug("inv_a", { score: 90, confidence: 0.9, suggested: true }),
      sug("inv_b", { score: 90, confidence: 0.9, suggested: true }),
    ]);
    assert.equal(model.data.autoSelected, null);
    assert.equal(model.data.detail?.autoSelected, null);
    assert.equal(model.data.detail?.candidates.length, 2);
    assert.equal(model.data.mutationsExecuted, 0);
  });

  test("single low-confidence candidate: nothing is selected (the code has no threshold; autoSelected is a constant null, so no cutoff is asserted)", async () => {
    const model = await detailFor([sug("inv_low", { score: 3, confidence: 0.03 })]);
    assert.equal(model.data.autoSelected, null);
    assert.equal(model.data.detail?.autoSelected, null);
    assert.equal(model.data.detail?.candidates.length, 1);
  });

  test("missing confidence/score renders as unknown, a real 0 renders as 0%", async () => {
    const model = await detailFor([
      sug("inv_missing", {}),
      sug("inv_nan", { score: "n/a", confidence: Number.NaN }),
      sug("inv_zero", { score: 0, confidence: 0 }),
    ]);
    const [missing, nan, zero] = model.data.detail!.candidates;
    assert.equal(missing!.confidence, null);
    assert.equal(missing!.score, null);
    assert.equal(nan!.confidence, null);
    assert.equal(zero!.confidence, 0);
    assert.equal(zero!.score, 0);
    const [iMissing, iNan, iZero] = model.data.detail!.items;
    assert.equal(iMissing!.confidence, "Missing (Missing)");
    assert.equal(iNan!.confidence, "Missing (Missing)");
    assert.equal(iZero!.confidence, "0% (0)");
    const text = formatReconciliationReviewText(model);
    assert.ok(text.includes("inv_missing | conf=Missing"));
    assert.ok(text.includes("inv_zero | conf=0%"));
    assert.ok(!/inv_missing \| conf=0%/u.test(text));
  });

  test("list view: top candidate with real 0 shows 0%, with missing or non-finite confidence shows Missing", async () => {
    const zero = await detailFor([sug("inv_zero", { score: 0, confidence: 0 })], "list");
    assert.equal(zero.data.rows[0]!.cells.candidates, "1 (0%)");
    const missing = await detailFor([sug("inv_missing", {})], "list");
    assert.equal(missing.data.rows[0]!.cells.candidates, "1 (Missing)");
    const nonFinite = await detailFor([sug("inv_nan", { score: "n/a", confidence: Number.NaN })], "list");
    assert.equal(nonFinite.data.rows[0]!.cells.candidates, "1 (Missing)");
    // the row field itself is sanitised in list mode (suggestions per row) and in detail mode
    assert.equal(nonFinite.data.rows[0]!.topConfidence, null);
    const nonFiniteDetail = await detailFor([sug("inv_str", { score: 1, confidence: "n/a" })]);
    assert.equal(nonFiniteDetail.data.rows[0]!.topConfidence, null);
    assert.equal(nonFiniteDetail.data.rows[0]!.cells.candidates, "1 (Missing)");
    const none = await detailFor([], "list");
    assert.equal(none.data.rows[0]!.cells.candidates, "0");
  });
});

describe("reconciliation-review surface (#351 Slice 2)", () => {
  test("surfaces candidate matches and diffs with zero automatic selection and zero writes", async () => {
    const writes: string[] = [];
    const api = makeReadOnlyGuardClient(
      {
        getBusinessContext: async () => ({ business: { name: "Acme Iberia SL", currency: "EUR", fiscalZone: "PENINSULA" } }),
        listTransactions: async () => ({
          data: [
            {
              id: "tx_1",
              date: "2026-11-10",
              description: "Transferencia Cliente Norte",
              amount: 1210,
              currency: "EUR",
              status: "unmatched",
              accountId: "acc_main",
              iban: "ES9121000418450200051332",
            },
            {
              id: "tx_2",
              date: "2026-11-11",
              description: "Comisión TPV",
              amount: -18.5,
              currency: "EUR",
              status: "matched",
              matchedDocumentId: "exp_9",
            },
          ],
          total: 2,
          limit: 10,
          offset: 0,
        }),
        getBankingTransactionSuggestions: async (txId) => ({
          transactionId: txId,
          limit: 10,
          suggestions: [
            {
              documentId: "inv_101",
              documentType: "invoice",
              score: 96,
              confidence: 0.96,
              suggested: true,
              amountDiff: 0,
              dateDiff: 1,
              reasons: ["Exact gross amount", "Counterparty match"],
              breakdown: [{ signal: "amount", points: 60, similarity: 1, reason: "exact match" }],
            },
            {
              documentId: "inv_102",
              documentType: "invoice",
              score: 52,
              confidence: 0.52,
              suggested: false,
              amountDiff: -120,
              dateDiff: 4,
              reasons: ["Similar client prefix"],
              breakdown: [{ signal: "counterparty", points: 32, similarity: 0.7, reason: "partial prefix" }],
            },
          ],
        }),
        listInvoices: async () => ({
          data: [{ id: "inv_101", documentNumber: "F2026-101", clientName: "Cliente Norte SL" }],
          total: 1,
          limit: 50,
          offset: 0,
        }),
      },
      writes,
    );

    const { client, close } = await connectMcpAppsHost(api, { uiClient: true, clientName: "Antigravity" });
    try {
      const detailCall = await client.callTool({
        name: "review_reconciliation",
        arguments: { transactionId: "tx_1", locale: "es" },
      });
      const model = detailCall.structuredContent as unknown as ReconciliationReviewViewModel;
      assert.equal(model.state, "ready");
      assert.equal(model.data.autoSelected, null);
      assert.equal(model.data.mutationsExecuted, 0);
      assert.equal(model.data.detail?.autoSelected, null);
      assert.equal(model.data.detail?.candidates.length, 2);
      assert.ok(model.data.detail?.candidates[0]?.documentLabel.includes("F2026-101"));
      assert.ok(!JSON.stringify(model).includes("ES9121000418450200051332"));
      assert.deepEqual(writes, []);
      const text = formatReconciliationReviewText(model);
      assert.ok(text.includes("F2026-101"));
      assert.ok(text.includes("96%"));
    } finally {
      await close();
    }

    // Canonical DemoFrihetClient transactions use `postedAt`, `matchedDocId`, and `status: "posted"`
    const demoRecon = await buildReconciliationReview(new DemoFrihetClient(), { locale: "es" });
    assert.equal(demoRecon.state, "ready");
    assert.equal(demoRecon.data.rows.length, 4);
    const txn1 = demoRecon.data.rows.find((r) => r.id === "demo_txn_001");
    assert.equal(txn1?.date, "2026-07-03");
    assert.equal(txn1?.matchedDocId, "demo_inv_001");
    assert.ok(txn1?.cells.candidates.includes("demo_inv_001"));
    assert.equal(demoRecon.data.cards[1]?.value, "2");

    const demoDetail = await buildReconciliationReview(new DemoFrihetClient(), { transactionId: "demo_txn_001", locale: "en" });
    assert.equal(demoDetail.state, "ready");
    assert.ok(demoDetail.data.detail?.fields.some((f) => f.label === "Linked document" && f.value === "demo_inv_001"));

    // Bounded pagination finds a transaction located past index 50
    const pagedClient = makeReadOnlyGuardClient({
      getBusinessContext: async () => ({ business: { currency: "EUR" } }),
      listTransactions: async (params) => {
        const off = params?.offset ?? 0;
        if (off === 0) {
          return {
            data: Array.from({ length: 50 }, (_, idx) => ({
              id: `tx_p1_${idx}`,
              postedAt: "2026-11-01",
              description: "Movimiento página 1",
              amount: 10,
              status: "posted",
            })),
            total: 52,
            limit: 50,
            offset: 0,
          };
        }
        return {
          data: [{ id: "tx_page2_target", postedAt: "2026-11-02", description: "Movimiento página 2", amount: 99, status: "pending" }],
          total: 52,
          limit: 50,
          offset: 50,
        };
      },
      getBankingTransactionSuggestions: async (txId) => ({
        transactionId: txId,
        limit: 10,
        suggestions: [],
      }),
    });
    const page2Detail = await buildReconciliationReview(pagedClient, { transactionId: "tx_page2_target", locale: "es" });
    assert.equal(page2Detail.state, "ready");
    assert.equal(page2Detail.data.detail?.id, "tx_page2_target");
  });

  test("rejects transactionId mismatch and degrades cleanly on 403/501 without echoing secrets", async () => {
    const mismatchClient = makeReadOnlyGuardClient({
      getBusinessContext: async () => ({ business: { currency: "EUR" } }),
      listTransactions: async () => ({
        data: [{ id: "tx_real", date: "2026-11-10", description: "Pago", amount: 50, status: "unmatched" }],
        total: 1,
        limit: 50,
        offset: 0,
      }),
      getBankingTransactionSuggestions: async () => ({
        transactionId: "tx_OTHER",
        limit: 10,
        suggestions: [{ documentId: "inv_secret", documentType: "invoice", score: 99, confidence: 0.99, suggested: true, amountDiff: 0, dateDiff: 0, reasons: [], breakdown: [] }],
      }),
    });

    const mismatchModel = await buildReconciliationReview(mismatchClient, { transactionId: "tx_real", locale: "en" });
    assert.equal(mismatchModel.state, "error");
    assert.equal(mismatchModel.data.detail, null);
    assert.ok(!JSON.stringify(mismatchModel).includes("inv_secret"));

    const unavailableClient = makeReadOnlyGuardClient({
      getBusinessContext: async () => ({ business: { currency: "EUR" } }),
      listTransactions: async () => ({
        data: [{ id: "tx_1", date: "2026-11-10", description: "Pago", amount: 50, status: "unmatched" }],
        total: 1,
        limit: 50,
        offset: 0,
      }),
      getBankingTransactionSuggestions: async () => {
        throw { statusCode: 501, errorCode: "NOT_DEPLOYED", message: "internal stack Bearer frh_secret_xyz" };
      },
    });
    const unavailModel = await buildReconciliationReview(unavailableClient, { transactionId: "tx_1", locale: "en" });
    assert.equal(unavailModel.state, "ready");
    assert.equal(unavailModel.data.suggestionsUnavailableCount, 1);
    assert.ok(!JSON.stringify(unavailModel).includes("frh_secret_xyz"));

    const deniedClient = makeReadOnlyGuardClient({
      getBusinessContext: async () => ({ business: { currency: "EUR" } }),
      listTransactions: async () => {
        throw { statusCode: 403, errorCode: "FORBIDDEN", message: "tenant violation Bearer abc" };
      },
    });
    const deniedModel = await buildReconciliationReview(deniedClient, { locale: "es" });
    assert.equal(deniedModel.state, "denied");
    assert.equal(deniedModel.error?.code, "denied");
    assert.ok(!JSON.stringify(deniedModel).includes("abc"));
  });
});

describe("expense-review & today-summary surfaces (#351 Slice 3)", () => {
  test("expense-review flags missing vendor/category, separates currencies, and preserves tri-state 0", async () => {
    const writes: string[] = [];
    const api = makeReadOnlyGuardClient(
      {
        getBusinessContext: async () => ({ business: { name: "Consultora Sur", currency: "EUR" } }),
        listExpenses: async () => ({
          data: [
            { id: "exp_zero", description: "Bonificación cuota", amount: 0, currency: "EUR", vendor: "Banco X", category: "bank", taxDeductible: false, date: "2026-11-01" },
            { id: "exp_missing", description: "Ticket sin asignar", amount: undefined, currency: "EUR", vendor: "", category: "", date: "2026-11-02" },
            { id: "exp_usd", description: "Cloud SaaS USD", amount: 42.5, currency: "USD", vendor: "Cloud Corp", category: "software", taxDeductible: true, date: "2026-11-03" },
          ],
          total: 3,
          limit: 10,
          offset: 0,
        }),
        getExpense: async (id) => ({
          id,
          description: "Ticket sin asignar <img src=x onerror=alert(1)>",
          amount: 19.99,
          currency: "EUR",
          date: "2026-11-02",
        }),
      },
      writes,
    );

    const model = await buildExpenseReview(api, { locale: "es", nowIso: "2026-11-15T09:00:00Z" });
    assert.equal(model.state, "ready");
    assert.equal(model.data.missingVendorCount, 1);
    assert.equal(model.data.missingCategoryCount, 1);
    assert.equal(model.data.rows[0]?.amount.kind, "value");
    assert.equal(model.data.rows[0]?.amount.amount, 0);
    assert.equal(model.data.rows[1]?.amount.kind, "missing");
    assert.equal(model.data.totalsByCurrency.EUR?.amount, 0);
    assert.equal(model.data.totalsByCurrency.USD?.amount, 42.5);
    assert.deepEqual(writes, []);

    const { client, close } = await connectMcpAppsHost(api, { uiClient: true, clientName: "ChatGPT" });
    try {
      const res = await client.callTool({
        name: "review_expenses",
        arguments: { expenseId: "exp_missing", locale: "en" },
      });
      const detailModel = res.structuredContent as unknown as ExpenseReviewViewModel;
      assert.equal(detailModel.state, "ready");
      assert.ok(detailModel.data.detail?.fields.some((f) => f.value.includes("Missing vendor")));
      const fallback = formatExpenseReviewText(detailModel);
      assert.ok(fallback.includes("Expense Review"));
    } finally {
      await close();
    }
  });

  test("today-summary wraps operational brief honestly with zero mutations and chatgpt-bounded compactness", async () => {
    const writes: string[] = [];
    const { client, close } = await connectMcpAppsHost(new DemoFrihetClient(), {
      uiClient: true,
      clientName: "ChatGPT",
    });
    try {
      const listRes = await client.callTool({
        name: "review_today",
        arguments: { limit: 6, staleAfterDays: 3, locale: "es" },
      });
      const model = listRes.structuredContent as unknown as TodaySummaryViewModel;
      assert.equal(model.state, "ready");
      assert.equal(model.data.mutationsExecuted, 0);
      assert.equal(model.data.realOutstandingBalanceDeterminable, false);
      assert.ok(model.data.knownUnknowns.length > 0);
      assert.ok(model.data.rows.length > 0 && model.data.rows.length <= 6);
      assert.equal(
        (listRes._meta?.["io.frihet/mcpAppMetrics"] as { adapterId?: string })?.adapterId,
        "chatgpt-bounded",
      );
      const payloadLen = JSON.stringify(listRes.structuredContent).length;
      assert.ok(payloadLen < 7500, `Expected compact chatgpt-bounded payload, got ${payloadLen}`);

      const firstId = model.data.rows[0]!.id;
      const detailRes = await client.callTool({
        name: "review_today",
        arguments: { itemId: firstId, locale: "en" },
      });
      const detailModel = detailRes.structuredContent as unknown as TodaySummaryViewModel;
      assert.equal(detailModel.data.detail?.mutationsExecuted, 0);
      assert.ok((detailModel.data.detail?.items.length ?? 0) > 0);

      const textFallback = formatTodaySummaryText(detailModel);
      assert.ok(textFallback.includes("Today Operational Summary"));
    } finally {
      await close();
    }
    const direct = await buildTodaySummary(makeReadOnlyGuardClient({}, writes), { itemId: "nonexistent", locale: "en" });
    assert.equal(direct.state, "error");
    assert.equal(direct.error?.code, "not_found");
    assert.deepEqual(writes, []);
  });

  test("today-summary says every priority, reason, next step and known unknown in the requested language", async () => {
    const page = (data: Array<Record<string, unknown>>, total = data.length) => async () => ({ data, total, limit: 20, offset: 0 });
    const api = makeReadOnlyGuardClient({
      getBusinessContext: async () => ({ business: { name: "Acme Ltd", currency: "EUR" }, plan: { name: "free", invoices: { used: 12, limit: 999 }, expenses: { used: 4, limit: 5 }, aiMessages: { used: 3, limit: 30 } } }),
      listInvoices: page([
        { id: "i1", documentNumber: "F-1", clientName: "Acme", status: "overdue", dueDate: "2026-11-01", total: 100 },
        { id: "i2", documentNumber: "F-2", status: "sent", dueDate: "2026-11-02", total: 50 },
        { id: "i3", documentNumber: "F-3", clientName: "Beta", status: "draft", total: 10 },
      ], 40),
      listQuotes: page([{ id: "q1", documentNumber: "Q-1", clientName: "Acme", status: "draft", total: 5 }]),
      listExpenses: page([{ id: "e1", description: "Taxi", amount: 12, date: "2026-11-03" }, { id: "e2", description: "Bus", vendor: "", amount: 3, date: "2026-11-04" }]),
      listClients: page([{ id: "c1", name: "Acme (sin proveedor)" }]),
      listClientActivities: page([{ id: "a1", type: "call", title: "Renewal" }]),
    });
    const nowIso = "2026-11-15T09:00:00Z";
    const brief = await generateDailyOperationalBrief(api, { asOfDate: "2026-11-15", pageLimit: 20 });
    const categories = ["overdue_invoice", "draft_invoice", "expense_review", "client_followup", "plan_quota"];
    assert.deepEqual(brief.priorities.map((p) => p.category), categories);

    const spanish = /factura|borrador|gasto|vencid|(?<!Acme \(sin )proveedor|categor[ií]a|deducib|cuota|seguimiento|última|cobertura|importe|cliente|fact\.|pres\.|revisar|inspeccionar|comprobar|evitar|(?<!\p{L})(?:de|el|los|(?<!avstämt )saldos?)(?!\p{L})/iu;
    const all = async (locale: "es" | "en" | "sv" | "fr" | "ja") => {
      const list = await buildTodaySummary(api, { locale, nowIso });
      const details = await Promise.all(list.data.rows.map((r) => buildTodaySummary(api, { locale, nowIso, itemId: r.id })));
      return { list, details, text: [list, ...details].map((m) => JSON.stringify(m.data) + formatTodaySummaryText(m)).join("\n") };
    };
    const en = await all("en");
    for (const locale of ["en", "sv", "fr", "ja"] as const) {
      const { list, details, text } = await all(locale);
      assert.deepEqual(list.data.rows.map((r) => r.category), categories);
      assert.equal(details.length, categories.length);
      assert.equal(list.data.knownUnknowns.length, brief.knownUnknowns.length, `${locale}: an unknown is missing`);
      // Swedish writes "kategori" and "leverantör"; the pattern only has the Spanish forms. "Saldo" is also Swedish.
      assert.equal(spanish.exec(text)?.[0], undefined, `${locale}: Spanish text left: ${text.slice(Math.max(0, (spanish.exec(text)?.index ?? 0) - 40), (spanish.exec(text)?.index ?? 0) + 60)}`);
      for (const fact of ["F-1", "F-2", "F-3", "Taxi", "Renewal", "4/5", "3/40"]) assert.ok(text.includes(fact), `${locale}: lost ${fact}`);
      if (locale === "sv") assert.notEqual(list.data.rows[0]!.title, en.list.data.rows[0]!.title);
      else assert.equal(list.data.rows[0]!.title, en.list.data.rows[0]!.title);
    }
    const starts = { en: ["2 issued invoices", "1 draft invoice ", "2 expenses", "Activity logged with Acme (sin proveedor)", "Monthly quota at 80% · expense scans: 4/5"], sv: ["2 förfallna", "1 fakturautkast", "2 utgifter", "Registrerad aktivitet med Acme (sin proveedor)", "Månadskvoten förbrukad till 80 % · utgiftsskanningar: 4/5"] };
    const priority = { en: ["high", "medium", "low"], sv: ["hög", "medel", "låg"], es: ["alta", "media", "baja"] };
    for (const locale of ["en", "sv", "es"] as const) {
      const { list, details } = await all(locale);
      details.forEach((m, i) => {
        assert.equal(m.data.detail!.fields[0]!.value, list.data.rows[i]!.cells.priority, `${locale}: the detail and the table name the priority differently`);
        assert.ok(priority[locale].includes(m.data.detail!.fields[0]!.value), `${locale}: ${m.data.detail!.fields[0]!.value}`);
      });
    }
    const quotas = {
      en: ["invoices: 9/10", "expense scans: 4/5", "AI messages: 30/30", "Leave what is not urgent until the monthly quota renews."],
      sv: ["fakturor: 9/10", "utgiftsskanningar: 4/5", "AI-meddelanden: 30/30", "Vänta med det som inte är brådskande tills månadskvoten förnyas."],
    };
    const allQuotas = makeReadOnlyGuardClient({ getBusinessContext: async () => ({ plan: { name: "free", invoices: { used: 9, limit: 10 }, expenses: { used: 4, limit: 5 }, aiMessages: { used: 30, limit: 30 } } }) });
    for (const locale of ["en", "sv"] as const) {
      const rows = (await buildTodaySummary(allQuotas, { locale, nowIso })).data.rows.filter((r) => r.category === "plan_quota");
      const detail = JSON.stringify((await buildTodaySummary(allQuotas, { locale, nowIso, itemId: rows[1]!.id })).data.detail);
      const [advice] = quotas[locale].slice(-1);
      rows.forEach((r, i) => assert.ok(r.title.endsWith(quotas[locale][i]!), `${locale}: ${r.title}`));
      assert.equal(rows.length, 3);
      assert.ok(detail.includes(advice!), `${locale}: ${detail}`);
    }
    const ask = { en: "Ask for confirmation before you", sv: "Be om bekräftelse innan du" };
    for (const locale of ["en", "sv"] as const) {
      const { list, details, text } = await all(locale);
      list.data.rows.forEach((r, i) => assert.ok(r.title.startsWith(starts[locale][i]!), `${locale}: ${r.title}`));
      // log_client_activity and update_expense do not ask by themselves in MCP Apps mode: the text tells the caller to ask.
      for (const i of [0, 2, 3]) assert.ok(details[i]!.data.detail!.fields.some((f) => f.value.includes(ask[locale])), `${locale}: ${categories[i]} does not say to ask for confirmation`);
      assert.ok(!text.includes("()"), `${locale}: empty placeholder`);
    }
    // Spanish keeps the brief's own words, which get_daily_operational_brief also returns.
    const es = await all("es");
    es.details.forEach((m, i) => {
      assert.equal(m.data.detail!.heading, brief.priorities[i]!.title);
      assert.ok(m.data.detail!.fields.some((f) => f.value.slice(0, 60) === brief.priorities[i]!.why.slice(0, 60)));
      assert.ok(m.data.detail!.fields.some((f) => f.value.slice(0, 60) === brief.priorities[i]!.suggestedNextAction.description.slice(0, 60)));
    });
    assert.equal(es.list.data.knownUnknowns[0]!.slice(0, 60), brief.knownUnknowns[0]!.slice(0, 60));
  });

  test("today-summary agrees with one record in Swedish, and names the gaps with a noun", async () => {
    const page = (data: Array<Record<string, unknown>>) => async () => ({ data, total: data.length, limit: 20, offset: 0 });
    const api = makeReadOnlyGuardClient({
      getBusinessContext: async () => ({ business: { name: "Acme AB", currency: "SEK" } }),
      listInvoices: page([
        { id: "i1", documentNumber: "F-1", clientName: "Acme", status: "overdue", dueDate: "2026-11-01", total: 100 },
        { id: "i2", documentNumber: "F-2", clientName: "Beta", status: "draft", total: 10 },
      ]),
      listQuotes: page([]),
      listExpenses: page([{ id: "e1", description: "Taxi", amount: 12, date: "2026-11-03" }]),
      listClients: page([]),
    });
    const nowIso = "2026-11-15T09:00:00Z";
    const list = await buildTodaySummary(api, { locale: "sv", nowIso });
    const details = await Promise.all(list.data.rows.map((r) => buildTodaySummary(api, { locale: "sv", nowIso, itemId: r.id })));
    const text = [list, ...details].map((m) => JSON.stringify(m.data) + formatTodaySummaryText(m)).join("\n");
    for (const right of ["1 förfallen · ", "1 utgift att granska", "1 postreferens · ", "kända luckor", "Förfallodag före 2026-11-15", "varken utfärdats eller skickats"]) assert.ok(text.includes(right), `missing: ${right}`);
    // Plural forms next to a 1, "unknown" without its noun, and a limitation called a border.
    const wrong = /(?<![\d.,])1 (?:förfallna|utgifter|postreferenser)|\((?:a|er|ar)\)|postref\.|okända(?! \p{L})|okända ·|gräns(?:er)?(?!\p{L})|utgångna|varken utfärdade/iu;
    assert.equal(wrong.exec(text)?.[0], undefined, text.slice(Math.max(0, (wrong.exec(text)?.index ?? 0) - 60), (wrong.exec(text)?.index ?? 0) + 60));
  });
});

describe("PR #362 hardening fixes (shell security, error fallback, query persistence)", () => {
  test("errorCode fallback and query preservation work on invoice-review & html-shell", async () => {
    const classified = classifyMcpAppClientError({ errorCode: "NOT_DEPLOYED", message: "secret token" }, "en");
    assert.equal(classified.error.code, "unavailable");

    const api = makeReadOnlyGuardClient({
      getBusinessContext: async () => ({ business: { currency: "EUR" } }),
      listInvoices: async () => ({
        data: [{ id: "inv_1", documentNumber: "F1", clientName: "Cliente", status: "sent", total: 100 }],
        total: 1,
        limit: 10,
        offset: 0,
      }),
    });
    const invModel = await buildInvoiceReview(api, { status: "sent", from: "2026-01-01", locale: "es" });
    assert.deepEqual(invModel.query, { status: "sent", from: "2026-01-01" });

    const html = renderMcpAppHtml({
      surface: "reconciliation-review",
      toolName: "review_reconciliation",
      detailParam: "transactionId",
      titleEs: "Conciliación",
      titleEn: "Reconciliation",
    });
    assert.ok(html.includes("Object.create(null)"));
    assert.ok(html.includes("window.parent === window || event.source !== window.parent"));
    assert.ok(html.includes("Object.prototype.hasOwnProperty.call(pendingRequests"));
    assert.ok(html.includes("detail.itemColumns"));
    assert.ok(!html.includes('data-label="Concepto"'));

    // Execute inline script syntax & check zero-prototype/source protection with mock DOM
    const match = html.match(/<script>([\s\S]*?)<\/script>/u);
    assert.ok(match && match[1]);
    const listeners = new Map<string, Array<(ev: unknown) => void>>();
    const posted: Array<Record<string, unknown>> = [];
    const attrsByEl = new Map<string, Record<string, string>>();
    const makeEl = (elId = "") => {
      const elListeners = new Map<string, Array<() => void>>();
      const attrs: Record<string, string> = {};
      if (elId) attrsByEl.set(elId, attrs);
      return {
        textContent: "",
        innerHTML: "",
        hidden: false,
        disabled: false,
        style: { setProperty: () => {} },
        setAttribute: (k: string, v: string) => { attrs[k] = v; },
        removeAttribute: (k: string) => { delete attrs[k]; },
        addEventListener: (ev: string, fn: () => void) => {
          const arr = elListeners.get(ev) ?? [];
          arr.push(fn);
          elListeners.set(ev, arr);
        },
        dispatchClick: () => {
          for (const fn of elListeners.get("click") ?? []) fn();
        },
        querySelectorAll: () => [],
        focus: () => {},
      };
    };
    const elements = new Map<string, ReturnType<typeof makeEl>>();
    const getEl = (id: string) => {
      if (!elements.has(id)) elements.set(id, makeEl(id));
      return elements.get(id)!;
    };
    const parentWin = { postMessage: (msg: Record<string, unknown>) => posted.push(msg) };
    const win: Record<string, unknown> = {
      parent: parentWin,
      addEventListener: (ev: string, fn: (e: unknown) => void) => {
        const list = listeners.get(ev) ?? [];
        list.push(fn);
        listeners.set(ev, list);
      },
    };
    const doc = {
      documentElement: { lang: "es", scrollWidth: 375, setAttribute: () => {}, style: { setProperty: () => {} } },
      body: { scrollHeight: 400 },
      querySelector: () => makeEl(),
      getElementById: getEl,
    };
    vm.runInNewContext(match[1], {
      window: win,
      document: doc,
      Intl,
      ResizeObserver: undefined,
    });
    assert.ok(posted.length >= 1, "Expected ui/initialize RPC message");

    const msgListeners = listeners.get("message") ?? [];
    const dispatchMsg = (data: unknown, source: unknown = parentWin) => {
      for (const fn of msgListeners) fn({ source, data });
    };

    // Resolve ui/initialize so bridgeReady = true, then deliver a ready view model
    const initRpc = posted.find((m) => m.method === "ui/initialize")!;
    dispatchMsg({ jsonrpc: "2.0", id: initRpc.id, result: { hostContext: { theme: "dark" } } });
    await new Promise((r) => setTimeout(r, 10));

    dispatchMsg({
      jsonrpc: "2.0",
      method: "ui/notifications/tool-result",
      params: {
        structuredContent: {
          schemaVersion: 1,
          surface: "reconciliation-review",
          state: "ready",
          locale: "es",
          title: "Conciliación",
          subtitle: "Acme · EUR",
          pagination: { limit: 10, offset: 0, returned: 1, total: 1, hasMore: false },
          data: {
            cards: [{ label: "Movimientos", value: "1 / 1" }],
            columns: [{ key: "description", label: "Concepto" }],
            rows: [{ id: "tx_keep", cells: { description: "Cobro intacto" } }],
            detail: null,
          },
        },
      },
    });
    const renderedTableHtml = getEl("table-region").innerHTML;
    assert.ok(renderedTableHtml.includes("Cobro intacto"));

    // Verify prototype-pollution style msg.id ("toString") does not crash or invoke pendingRequests["toString"]
    dispatchMsg({ jsonrpc: "2.0", id: "toString", result: {} });
    // Verify spoofed same-window event source when standalone cannot trigger tool-result
    dispatchMsg({ jsonrpc: "2.0", method: "ui/notifications/tool-result", params: { isError: true } }, win);

    // Trigger interactive btn-refresh -> tools/call returning { isError: true } (FrihetApiError, no structuredContent)
    getEl("btn-refresh").dispatchClick();
    const call1 = posted.filter((m) => m.method === "tools/call").at(-1)!;
    dispatchMsg({ jsonrpc: "2.0", id: call1.id, result: { isError: true, content: [{ type: "text", text: "error" }] } });
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(attrsByEl.get("status-banner")?.["data-kind"], "bad");
    assert.ok(getEl("status-banner").textContent.includes("MCP"));
    assert.equal(getEl("table-region").innerHTML, renderedTableHtml);

    // Trigger interactive btn-refresh -> tools/call returning withToolLogging unexpected_error without surface
    getEl("btn-refresh").dispatchClick();
    const call2 = posted.filter((m) => m.method === "tools/call").at(-1)!;
    dispatchMsg({
      jsonrpc: "2.0",
      id: call2.id,
      result: { isError: true, structuredContent: { error: "unexpected_error", errorClass: "Error" } },
    });
    await new Promise((r) => setTimeout(r, 10));
    assert.equal(attrsByEl.get("status-banner")?.["data-kind"], "bad");
    assert.ok(getEl("status-banner").textContent.includes("MCP"));
    assert.equal(getEl("table-region").innerHTML, renderedTableHtml);
  });
});

describe("monthly-billing-review surface (MCP Apps 2.0)", () => {
  test("unifies 5 billing sources, preserves uninvented rates, checks series/period, and executes zero writes", async () => {
    const writes: string[] = [];
    const api = makeReadOnlyGuardClient(
      {
        getBusinessContext: async () => ({ business: { name: "Estudio Iberia SL", currency: "EUR", fiscalZone: "PENINSULA" } }),
        listInvoices: async () => ({
          data: [
            {
              id: "inv_nov_acme",
              documentNumber: "F2026-201",
              clientId: "cli_acme",
              clientName: "Acme Corp",
              status: "sent",
              issueDate: "2026-11-10",
              currency: "EUR",
              taxRate: 21,
              irpfRate: 15,
              items: [{ description: "Monthly retainer", quantity: 1, unitPrice: 1000 }],
            },
            {
              id: "inv_oct_beta",
              documentNumber: "F2026-180",
              clientId: "cli_beta",
              clientName: "Beta Lab",
              status: "paid",
              issueDate: "2026-10-10",
              currency: "EUR",
              taxRate: 21,
              items: [{ description: "Advisory", quantity: 1, unitPrice: 500 }],
            },
            {
              id: "inv_nov_beta",
              documentNumber: "F2026-205",
              clientId: "cli_beta",
              clientName: "Beta Lab",
              status: "sent",
              issueDate: "2026-11-12",
              currency: "EUR",
              taxRate: 7,
              items: [{ description: "Advisory", quantity: 1, unitPrice: 500 }],
            },
            {
              id: "inv_dec_beta",
              documentNumber: "F2026-220",
              clientId: "cli_beta",
              clientName: "Beta Lab",
              status: "draft",
              issueDate: "2026-12-03",
              currency: "EUR",
            },
          ],
          total: 4,
          limit: 100,
          offset: 0,
        }),
        listRecurringInvoices: async () => ({
          data: [
            {
              id: "rec_1",
              templateName: "Soporte mensual",
              clientId: "cli_gamma",
              recipient: "Gamma SA",
              frequency: "monthly",
              nextRun: "2026-12-15",
              status: "active",
              lineItems: [{ description: "Soporte", quantity: 1, unitPrice: 300 }],
            },
          ],
          total: 1,
          limit: 25,
          offset: 0,
        }),
        listTimeEntries: async () => ({
          data: [
            { id: "te_1", projectId: "proj_norate", projectName: "Proyecto Alpha", hours: 5, billable: true, date: "2026-12-05", description: "Backend API" },
            { id: "te_2", projectId: "proj_rated", projectName: "Proyecto Rated", hours: 4, hourlyRate: 80, billable: true, date: "2026-12-06", description: "Audit" },
          ],
          total: 2,
          limit: 50,
          offset: 0,
        }),
        getTimeSummary: async () => ({
          from: "2026-12-01",
          to: "2026-12-31",
          totalHours: 9,
          billableHours: 9,
          nonBillableHours: 0,
          groups: [
            { key: "proj_norate", label: "Proyecto Alpha", totalHours: 5, billableHours: 5, nonBillableHours: 0 },
            { key: "proj_rated", label: "Proyecto Rated", totalHours: 4, billableHours: 4, nonBillableHours: 0 },
          ],
        }),
        listExpenses: async () => ({
          data: [
            { id: "exp_billable", description: "Dominio cliente", amount: 25, currency: "EUR", vendor: "Registrar", shouldBeInvoiced: true, date: "2026-12-04" },
            { id: "exp_already", description: "Ya facturado", amount: 50, currency: "EUR", shouldBeInvoiced: true, billedInvoiceId: "inv_99", date: "2026-12-04" },
            { id: "exp_internal", description: "Interno", amount: 12, currency: "EUR", shouldBeInvoiced: false, date: "2026-12-04" },
          ],
          total: 3,
          limit: 50,
          offset: 0,
        }),
        listQuotes: async () => ({
          data: [
            { id: "quo_open", documentNumber: "P2026-09", clientId: "cli_delta", clientName: "Delta SL", status: "accepted", total: 1450, currency: "EUR" },
            { id: "quo_conv", documentNumber: "P2026-08", clientId: "cli_old", clientName: "Old SL", status: "accepted", convertedInvoiceId: "inv_old", total: 900, currency: "EUR" },
          ],
          total: 2,
          limit: 25,
          offset: 0,
        }),
        listSeries: async () => ({
          data: [{ id: "ser_main", name: "General", prefix: "F2026", pattern: "F2026-{SEQ}", purpose: "ordinary" }],
        }),
        getCurrentPeriod: async () => ({
          fiscalYear: "2026",
          status: "open",
          dateRange: { from: "2026-01-01", to: "2026-12-31" },
        }),
      },
      writes,
    );

    const { client, close } = await connectMcpAppsHost(api, { uiClient: true, clientName: "Antigravity" });
    try {
      const res = await client.callTool({
        name: "review_monthly_billing",
        arguments: { targetMonth: "2026-12", lookbackMonths: 2, locale: "es" },
      });
      assert.notEqual(res.isError, true);
      const model = res.structuredContent as unknown as MonthlyBillingReviewViewModel;
      assert.equal(model.surface, "monthly-billing-review");
      assert.equal(model.state, "ready");
      assert.equal(model.data.mutationsExecuted, 0);
      assert.equal(model.data.seriesOptions.length, 1);
      assert.equal(model.data.periodStatus?.status, "open");
      assert.deepEqual(model.query, { targetMonth: "2026-12", lookbackMonths: 2 });

      const acme = model.data.rows.find((r) => r.id === "habitual:cli_acme")!;
      assert.equal(acme.alreadyBilledInTargetMonth, false);
      assert.equal(acme.taxConsistency, "consistent");
      assert.equal(acme.recommendedIdempotencyKey, "monthly-2026-12-cli_acme");
      assert.equal(acme.appUrl, "https://app.frihet.io/invoices/inv_nov_acme");

      const beta = model.data.rows.find((r) => r.id === "habitual:cli_beta")!;
      assert.equal(beta.alreadyBilledInTargetMonth, true);
      assert.equal(beta.taxConsistency, "varies_requires_user_choice");

      const rec = model.data.rows.find((r) => r.id === "recurring:rec_1")!;
      assert.equal(rec.sourceKind, "recurring_template");
      assert.equal(rec.amount.kind, "value");

      const noRateHours = model.data.rows.find((r) => r.id === "time:proj_norate")!;
      assert.equal(noRateHours.rateStatus, "requires_user_rate");
      assert.equal(noRateHours.amount.kind, "missing");
      assert.equal(noRateHours.amount.amount, null);

      const ratedHours = model.data.rows.find((r) => r.id === "time:proj_rated")!;
      assert.equal(ratedHours.rateStatus, "stored_rate");
      assert.equal(ratedHours.amount.kind, "value");
      assert.equal(ratedHours.amount.amount, 320);

      assert.equal(model.data.rows.some((r) => r.id === "expense:exp_billable"), true);
      assert.equal(model.data.rows.some((r) => r.id === "expense:exp_already"), false);
      assert.equal(model.data.rows.some((r) => r.id === "expense:exp_internal"), false);

      assert.equal(model.data.rows.some((r) => r.id === "quote:quo_open"), true);
      assert.equal(model.data.rows.some((r) => r.id === "quote:quo_conv"), false);

      const detailRes = await client.callTool({
        name: "review_monthly_billing",
        arguments: { targetMonth: "2026-12", itemId: "quote:quo_open", locale: "en" },
      });
      const detailModel = detailRes.structuredContent as unknown as MonthlyBillingReviewViewModel;
      assert.equal(detailModel.state, "ready");
      assert.equal(detailModel.data.detail?.appUrl, "https://app.frihet.io/quotes/quo_open");
      assert.equal(detailModel.data.detail?.mutationsExecuted, 0);

      const textFallback = formatMonthlyBillingReviewText(model);
      assert.ok(textFallback.includes("Revisión de facturación mensual"));
      assert.ok(textFallback.includes("monthly-2026-12-cli_acme"));
      assert.deepEqual(writes, []);
    } finally {
      await close();
    }

    // Best-effort degradation when optional endpoints reject
    const partialClient = makeReadOnlyGuardClient({
      getBusinessContext: async () => ({ business: { currency: "EUR" } }),
      listInvoices: async () => ({ data: [], total: 0, limit: 100, offset: 0 }),
      listRecurringInvoices: async () => { throw new Error("not deployed"); },
      listTimeEntries: async () => { throw new Error("not deployed"); },
      getTimeSummary: async () => { throw new Error("not deployed"); },
      listSeries: async () => { throw new Error("not deployed"); },
      getCurrentPeriod: async () => { throw new Error("501"); },
    });
    const partialModel = await buildMonthlyBillingReview(partialClient, { targetMonth: "2026-12", locale: "en" });
    assert.equal(partialModel.state, "empty");
    assert.equal(partialModel.data.mutationsExecuted, 0);

    const notFoundModel = await buildMonthlyBillingReview(api, { targetMonth: "2026-12", itemId: "missing_item", locale: "en" });
    assert.equal(notFoundModel.state, "error");
    assert.equal(notFoundModel.error?.code, "not_found");
  });
});

describe("the review screens agree with 0, 1 and 2 records in Swedish (#405)", () => {
  const page = (data: Array<Record<string, unknown>>) => async () => ({ data, total: data.length, limit: 20, offset: 0 });
  const business = async () => ({ business: { name: "Acme AB", currency: "SEK" } });
  const has = (model: unknown, texts: string[]) => {
    const json = JSON.stringify(model);
    for (const t of texts) assert.ok(json.includes(t), `"${t}" is missing`);
    assert.doesNotMatch(json, /\((?:er|ar)\)|möjliga dub\.|Ej tillgänglig(?!t|a)|saknas\/ej tillgänglig(?!t)/u);
  };
  const times = <T>(n: number, make: (i: number) => T) => Array.from({ length: n }, (_, i) => make(i));

  test("expenses: deductible records and possible duplicates", async () => {
    // Duplicates are marked in pairs, so there is never one.
    const texts = [["0 poster", "0 möjliga dubbletter"], ["1 post\"", "2 möjliga dubbletter"], ["2 poster", "4 möjliga dubbletter"]];
    for (const n of [0, 1, 2]) {
      const twin = (i: number, taxDeductible: boolean) => ({ id: `e${i}${taxDeductible}`, date: `2026-11-0${i + 1}`, vendor: `Shop ${i}`, description: "Taxi", category: "travel", amount: 10 + i, currency: "SEK", taxDeductible });
      const api = makeReadOnlyGuardClient({ getBusinessContext: business, listExpenses: page([{ id: "other", date: "2026-11-09", vendor: "Solo", description: "Bus", category: "travel", amount: 3, currency: "SEK", taxDeductible: false }, ...times(n, (i) => [twin(i, true), twin(i, false)]).flat()]) });
      has(await buildExpenseReview(api, { locale: "sv", nowIso: "2026-11-15T09:00:00Z" }), [...texts[n]!, "saknas/ej tillgängligt", "Markerat som avdragsgillt"]);
    }
    const one = { id: "e1", date: "2026-11-01", vendor: "Shop", description: "Taxi", category: "travel", amount: 10, currency: "SEK" };
    const api = makeReadOnlyGuardClient({ getBusinessContext: business, getExpense: async () => one, listExpenses: page([one]) });
    has(await buildExpenseReview(api, { expenseId: "e1", locale: "sv" }), ["À-pris"]);
  });

  test("reconciliation: suggestion lookups that fail", async () => {
    const client = (n: number) => makeReadOnlyGuardClient({
      getBusinessContext: business,
      listTransactions: page(times(n, (i) => ({ id: `tx_${i}`, date: "2026-11-10", description: "Överföring", amount: 100 + i, currency: "SEK", status: "unmatched" }))),
      getBankingTransactionSuggestions: async () => { throw new Error("not deployed"); },
    });
    const texts = ["", "1 förslagsuppslagning ej tillgänglig\"", "2 förslagsuppslagningar ej tillgängliga"];
    for (const n of [1, 2]) {
      const json = JSON.stringify(await buildReconciliationReview(client(n), { locale: "sv" }));
      for (const t of [texts[n]!, '"Avstängt"']) assert.ok(json.includes(t), `"${t}" is missing`);
      assert.doesNotMatch(json, /\((?:er|ar)\)/u);
    }
    // The note of a row is about its "förslag", which are plural.
    const detail = (await buildReconciliationReview(client(1), { transactionId: "tx_0", locale: "sv" })).data;
    has(detail.rows, ["Ej tillgängliga"]);
    has(detail.detail, ["Inaktiverat (endast"]);
  });

  test("monthly billing: invoices in the lookback and clients already billed", async () => {
    const invoice = (client: number, month: string) => ({ id: `i${client}${month}`, documentNumber: `F-${client}-${month}`, clientId: `c${client}`, clientName: `Kund ${client}`, status: "sent", issueDate: `2026-${month}-05`, total: 100, currency: "SEK" });
    const build = (data: Array<Record<string, unknown>>, itemId?: string) =>
      buildMonthlyBillingReview(makeReadOnlyGuardClient({ getBusinessContext: business, listInvoices: page(data), getInvoice: async (id: string) => data.find((d) => d.id === id)! }), { targetMonth: "2026-12", locale: "sv", ...(itemId ? { itemId } : {}) });
    const billed = ["0 redan fakturerade ·", "1 redan fakturerad ·", "2 redan fakturerade ·"];
    for (const n of [0, 1, 2]) has(await build([...times(3, (i) => invoice(i, "11")), ...times(n, (i) => invoice(i, "12"))]), [billed[n]!]);
    const id = (await build([invoice(0, "11")])).data.rows[0]!.id;
    has(await build([invoice(0, "11")], id), ["1 faktura i historik"]);
    has(await build([invoice(0, "11"), invoice(0, "10")], id), ["2 fakturor i historik"]);
  });

  test("an unknown amount is neuter", () => {
    assert.equal(formatMoneyTriState({ kind: "unavailable" } as unknown as TriStateAmount, "sv"), "Ej tillgängligt");
  });
});
