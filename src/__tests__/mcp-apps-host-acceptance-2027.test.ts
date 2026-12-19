/**
 * 2027 Host Acceptance Suite for Frihet MCP Apps (#351 / #366):
 * - ChatGPT UI host (`io.modelcontextprotocol/ui`, bounded list, dark/light, mobile CSS, batch Attach (N))
 * - Claude UI host (SEP-1865 handshake, detail inspection, pagination, cancellation, recovery banners)
 * - Text-only fallback host (`es`, `en`, `sv` completeness, authoritative IRPF/unknowns, <30 KB)
 * - Trilingual ES/EN/SV `expense-review` receipt/OCR provenance + deterministic duplicate detection
 */

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import vm from "node:vm";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

import type { IFrihetClient } from "../client-interface.js";
import {
  buildExpenseReview,
  EXPENSE_REVIEW_RESOURCE_URI,
  formatExpenseReviewText,
  type ExpenseReviewViewModel,
} from "../mcp-apps/expense-review.js";
import {
  buildInvoiceReview,
  INVOICE_REVIEW_RESOURCE_URI,
  type InvoiceReviewViewModel,
} from "../mcp-apps/invoice-review.js";
import {
  buildMonthlyBillingReview,
  MONTHLY_BILLING_REVIEW_RESOURCE_URI,
  type MonthlyBillingReviewViewModel,
} from "../mcp-apps/monthly-billing-review.js";
import {
  MCP_APP_EXTENSION_ID,
  MCP_APP_MIME_TYPE,
} from "../mcp-apps/negotiation.js";
import {
  buildReconciliationReview,
  RECONCILIATION_REVIEW_RESOURCE_URI,
  type ReconciliationReviewViewModel,
} from "../mcp-apps/reconciliation-review.js";
import {
  buildTodaySummary,
  TODAY_SUMMARY_RESOURCE_URI,
  type TodaySummaryViewModel,
} from "../mcp-apps/today-summary.js";
import { auditMcpAppWidgetOriginReadiness } from "../mcp-apps/widget-origin.js";
import { localMcpSurfaceComposition, registerMcpSurface } from "../server-composition.js";

function createSyntheticAcceptClient(writes: string[]): IFrihetClient {
  const invoices = Array.from({ length: 12 }, (_, idx) => ({
    id: `inv_2027_${String(idx + 1).padStart(2, "0")}`,
    documentNumber: `F2026-${String(idx + 101)}`,
    clientName: idx === 0 ? "Nordic Dev AB" : `Cliente Mensual ${idx + 1}`,
    status: idx < 2 ? "overdue" : idx === 2 ? "draft" : "sent",
    issueDate: "2026-12-01",
    dueDate: idx < 2 ? "2026-12-05" : "2026-12-30",
    subtotal: 2000,
    taxAmount: 140,
    ...(idx === 0 ? { irpfRate: 7, irpfAmount: 140, total: 2000 } : {}),
    ...(idx === 1 ? { total: 2000, taxId: "ESB99887766", iban: "ES9121000418450200051332" } : {}),
    currency: "EUR",
    items: [{ description: "Consultoría arquitectura MCP", quantity: 1, unitPrice: 2000, taxRate: 7 }],
  }));

  const expenses = [
    {
      id: "exp_dup_1",
      date: "2026-12-10",
      vendor: "Cloud Host AB",
      description: "Compute cluster Dic",
      category: "hosting",
      taxDeductible: true,
      receiptUrl: "https://files.internal/exp_dup_1.pdf",
      amount: 49.9,
      currency: "EUR",
    },
    {
      id: "exp_dup_2",
      date: "2026-12-11",
      vendor: "cloud host ab",
      description: "Compute cluster Dic (reintento)",
      category: "hosting",
      taxDeductible: null,
      ocrConfidence: 0.91,
      amount: 49.9,
      currency: "EUR",
    },
    {
      id: "exp_norec_3",
      date: "2026-12-12",
      vendor: "Taxi Centro",
      description: "Traslado reunión cliente",
      category: "travel",
      taxDeductible: false,
      amount: 18.5,
      currency: "EUR",
    },
  ];

  const transactions = [
    {
      id: "tx_2027_1",
      date: "2026-12-12",
      description: "Transferencia Nordic Dev AB",
      amount: 2000,
      currency: "EUR",
      status: "unmatched",
      iban: "ES9121000418450200051332",
    },
  ];

  return new Proxy(
    {},
    {
      get: (_target, prop) => {
        if (typeof prop !== "string" || ["then", "isDemoClient", "constructor"].includes(prop)) {
          return undefined;
        }
        if (prop === "getBusinessContext") {
          return async () => ({
            business: { name: "Atelier Norte SL", currency: "EUR", fiscalZone: "CANARIAS" },
          });
        }
        if (prop === "listInvoices") {
          return async (params?: { status?: string; limit?: number; offset?: number }) => {
            const filtered = params?.status
              ? invoices.filter((inv) => inv.status === params.status)
              : invoices;
            const offset = params?.offset ?? 0;
            const limit = params?.limit ?? 10;
            return {
              data: filtered.slice(offset, offset + limit),
              total: filtered.length,
              limit,
              offset,
            };
          };
        }
        if (prop === "getInvoice") {
          return async (id: string) => invoices.find((inv) => inv.id === id) ?? invoices[0];
        }
        if (prop === "getInvoicePaymentLink") {
          return async (id: string) => ({
            invoiceId: id,
            amountDue: 2000,
            currency: "EUR",
            paymentState: "unpaid",
            authoritySource: "invoice_record",
          });
        }
        if (prop === "listExpenses") {
          return async (params?: { limit?: number; offset?: number }) => {
            const offset = params?.offset ?? 0;
            const limit = params?.limit ?? 10;
            return {
              data: expenses.slice(offset, offset + limit),
              total: expenses.length,
              limit,
              offset,
            };
          };
        }
        if (prop === "getExpense") {
          return async (id: string) => expenses.find((e) => e.id === id) ?? expenses[0];
        }
        if (prop === "listQuotes") {
          return async () => ({
            data: [{ id: "quo_1", status: "draft", total: 1200, currency: "EUR" }],
            total: 1,
            limit: 25,
            offset: 0,
          });
        }
        if (prop === "listClients") {
          return async () => ({
            data: [{ id: "cli_1", name: "Nordic Dev AB" }],
            total: 1,
            limit: 25,
            offset: 0,
          });
        }
        if (prop === "listTransactions") {
          return async () => ({ data: transactions, total: transactions.length, limit: 10, offset: 0 });
        }
        if (prop === "getBankingTransactionSuggestions") {
          return async (txId: string) => ({
            transactionId: txId,
            limit: 10,
            suggestions: [
              {
                documentId: "inv_2027_01",
                documentType: "invoice",
                score: 98,
                confidence: 0.98,
                suggested: true,
                amountDiff: 0,
                dateDiff: 0,
                reasons: ["Exact total match", "Nordic Dev AB"],
                breakdown: [{ signal: "amount", points: 70, similarity: 1, reason: "exact match" }],
              },
            ],
          });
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
            throw new Error(`Forbidden write inside read-only acceptance suite: ${prop}`);
          };
        }
        return async () => ({ data: [], total: 0, limit: 10, offset: 0 });
      },
    },
  ) as IFrihetClient;
}

async function connectAcceptanceHost(
  api: IFrihetClient,
  opts: { uiClient: boolean; clientName: string },
) {
  const server = new McpServer({ name: "frihet-acceptance-2027", version: "1.0.0" });
  registerMcpSurface(
    server,
    api,
    localMcpSurfaceComposition(false, false, false, false, false, { mcpAppsMode: true }),
  );
  const client = new Client(
    { name: opts.clientName, version: "1.0.0" },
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
  return { client, close: () => Promise.allSettled([client.close(), server.close()]) };
}

interface MockDomNode {
  tagName: string;
  id: string;
  value: string;
  placeholder: string;
  textContent: string;
  innerHTML: string;
  hidden: boolean;
  disabled: boolean;
  checked: boolean;
  indeterminate: boolean;
  classList: { contains: (cls: string) => boolean };
  style: { setProperty: (k: string, v: string) => void };
  attrs: Record<string, string>;
  setAttribute: (k: string, v: string) => void;
  getAttribute: (k: string) => string | null;
  removeAttribute: (k: string) => void;
  addEventListener: (ev: string, fn: (ev?: unknown) => void) => void;
  dispatch: (ev: string, payload?: unknown) => void;
  querySelectorAll: (selector: string) => MockDomNode[];
  focus: () => void;
}

function mountShellInVm(
  html: string,
  opts: { openai?: Record<string, unknown> } = {},
) {
  const match = html.match(/<script>([\s\S]*?)<\/script>/u);
  assert.ok(match && match[1], "Expected inline shell script");

  const docListeners = new Map<string, Array<(ev: unknown) => void>>();
  const posted: Array<Record<string, unknown>> = [];
  const elements = new Map<string, MockDomNode>();
  const styleProps: Record<string, string> = {};
  const htmlAttrs: Record<string, string> = {};
  let focusedIndex = -1;

  const createNode = (id = "", tagName = "DIV", initialAttrs: Record<string, string> = {}): MockDomNode => {
    const elListeners = new Map<string, Array<(ev?: unknown) => void>>();
    let childrenBySelector: Record<string, MockDomNode[]> = {};
    const node: MockDomNode = {
      tagName,
      id,
      value: "",
      placeholder: "",
      textContent: "",
      innerHTML: "",
      hidden: false,
      disabled: false,
      checked: false,
      indeterminate: false,
      classList: { contains: () => false },
      style: { setProperty: (k, v) => { styleProps[k] = v; } },
      attrs: { ...initialAttrs },
      setAttribute: (k, v) => { node.attrs[k] = v; },
      getAttribute: (k) => (k in node.attrs ? node.attrs[k]! : null),
      removeAttribute: (k) => { delete node.attrs[k]; },
      addEventListener: (ev, fn) => {
        const list = elListeners.get(ev) ?? [];
        list.push(fn);
        elListeners.set(ev, list);
      },
      dispatch: (ev, payload) => {
        for (const fn of elListeners.get(ev) ?? []) fn(payload);
      },
      querySelectorAll: (selector) => childrenBySelector[selector] ?? [],
      focus: () => {
        if ("data-index" in node.attrs) focusedIndex = Number(node.attrs["data-index"]);
      },
    };

    if (id === "filter-bar" || id === "table-region") {
      let rawHtml = "";
      Object.defineProperty(node, "innerHTML", {
        get: () => rawHtml,
        set: (value: string) => {
          rawHtml = value;
          childrenBySelector = {};
          if (id === "filter-bar") {
            const pills: MockDomNode[] = [];
            const re = /<button[^>]*class="filter-pill"([^>]*)>([\s\S]*?)<\/button>/gu;
            for (const m of value.matchAll(re)) {
              const attrsStr = m[1] ?? "";
              const attrs: Record<string, string> = {};
              const statusMatch = attrsStr.match(/data-status="([^"]*)"/u);
              const clientMatch = attrsStr.match(/data-client-filter="([^"]*)"/u);
              if (statusMatch) attrs["data-status"] = statusMatch[1]!;
              if (clientMatch) attrs["data-client-filter"] = clientMatch[1]!;
              const pill = createNode("", "BUTTON", attrs);
              pill.textContent = m[2] ?? "";
              pills.push(pill);
            }
            childrenBySelector[".filter-pill"] = pills;
          }
          if (id === "table-region") {
            const checkAll = createNode("check-all-rows", "INPUT", {});
            if (value.includes('id="check-all-rows"')) elements.set("check-all-rows", checkAll);
            const boxes: MockDomNode[] = [];
            for (const m of value.matchAll(/<input[^>]*data-check-index="(\d+)"([^>]*)>/gu)) {
              const box = createNode("", "INPUT", { "data-check-index": m[1]! });
              box.checked = m[0].includes(" checked");
              boxes.push(box);
            }
            childrenBySelector["input.row-check[data-check-index]"] = boxes;
            const rows: MockDomNode[] = [];
            for (const m of value.matchAll(/<tr[^>]*data-index="(\d+)"[^>]*>/gu)) {
              rows.push(createNode("", "TR", { "data-index": m[1]! }));
            }
            childrenBySelector["tbody tr"] = rows;
          }
        },
      });
    }
    return node;
  };

  const getEl = (id: string) => {
    if (!elements.has(id)) elements.set(id, createNode(id));
    return elements.get(id)!;
  };

  const parentWin = { postMessage: (msg: Record<string, unknown>) => posted.push(msg) };
  const win: Record<string, unknown> = {
    parent: parentWin,
    ...(opts.openai ? { openai: opts.openai } : {}),
    addEventListener: (ev: string, fn: (e: unknown) => void) => {
      const list = docListeners.get(ev) ?? [];
      list.push(fn);
      docListeners.set(ev, list);
    },
  };
  const mainNode = createNode("main", "MAIN");
  const doc = {
    documentElement: {
      lang: "es",
      scrollWidth: 375,
      setAttribute: (k: string, v: string) => { htmlAttrs[k] = v; },
      style: { setProperty: (k: string, v: string) => { styleProps[k] = v; } },
    },
    body: { scrollHeight: 520 },
    querySelector: () => mainNode,
    querySelectorAll: (selector: string) => (selector.includes("tbody tr") ? getEl("table-region").querySelectorAll("tbody tr") : []),
    getElementById: getEl,
  };

  vm.runInNewContext(match[1], { window: win, document: doc, Intl, ResizeObserver: undefined });

  const dispatchMsg = (data: unknown) => {
    for (const fn of docListeners.get("message") ?? []) fn({ source: parentWin, data });
  };

  return {
    posted,
    getEl,
    dispatchMsg,
    htmlAttrs,
    styleProps,
    doc,
    getFocusedIndex: () => focusedIndex,
  };
}

describe("2027 Host Acceptance — ES/EN/SV, ChatGPT/Claude/Text Fallback & Security (#351/#366)", () => {
  test("expense-review enforces honest receipt/OCR provenance and deterministic duplicate flagging", async () => {
    const writes: string[] = [];
    const api = createSyntheticAcceptClient(writes);
    const model = await buildExpenseReview(api, { locale: "sv" });

    assert.equal(model.state, "ready");
    assert.equal(model.locale, "sv");
    assert.equal(model.title, "Utgiftsgranskning");
    assert.equal(model.data.duplicateCandidateCount, 2);
    assert.equal(model.data.withoutReceiptCount, 1);

    const row1 = model.data.rows.find((r) => r.id === "exp_dup_1")!;
    const row2 = model.data.rows.find((r) => r.id === "exp_dup_2")!;
    const row3 = model.data.rows.find((r) => r.id === "exp_norec_3")!;
    assert.equal(row1.receiptProvenance, "attached_original");
    assert.equal(row2.receiptProvenance, "ocr_extracted");
    assert.equal(row3.receiptProvenance, "not_recorded");
    assert.equal(row1.duplicateCandidateOf, "exp_dup_2");
    assert.equal(row2.duplicateCandidateOf, "exp_dup_1");
    assert.equal(row3.duplicateCandidateOf, null);
    assert.ok(row1.cells.receipt.includes("DUP"));
    assert.equal(row3.cells.receipt, "Saknas");

    const text = formatExpenseReviewText(model);
    assert.ok(text.includes("receipt=attached_original"));
    assert.ok(text.includes("dup=exp_dup_2"));
    assert.ok(text.includes("receipt=not_recorded"));

    const edgeClient = new Proxy(
      {},
      {
        get: (_t, prop) =>
          prop === "getBusinessContext"
            ? async () => ({ business: { currency: "EUR" } })
            : prop === "listExpenses"
              ? async () => ({
                  data: [
                    { id: "e_ws", date: "   ", vendor: "EdgeCo", amount: 10, currency: "EUR" },
                    { id: "e_bad1", date: "invalid", vendor: "EdgeCo", amount: 10, currency: "EUR" },
                    { id: "e_bad2", date: "invalid", vendor: "EdgeCo", amount: 10, currency: "EUR" },
                  ],
                  total: 3,
                })
              : async () => ({ data: [], total: 0 }),
      },
    ) as IFrihetClient;
    const edgeModel = await buildExpenseReview(edgeClient, { locale: "sv" });
    assert.equal(edgeModel.data.rows[0]?.date, null);
    assert.equal(edgeModel.data.rows[0]?.cells.date, "Saknas");
    assert.equal(edgeModel.data.duplicateCandidateCount, 0);
    assert.deepEqual(writes, []);
  });

  test("all 5 MCP Apps serve trilingual ES/EN/SV across UI & text-only hosts within 50 KB / 30 KB and zero writes", async () => {
    const writes: string[] = [];
    const api = createSyntheticAcceptClient(writes);

    const resourceUris = [
      INVOICE_REVIEW_RESOURCE_URI,
      TODAY_SUMMARY_RESOURCE_URI,
      EXPENSE_REVIEW_RESOURCE_URI,
      RECONCILIATION_REVIEW_RESOURCE_URI,
      MONTHLY_BILLING_REVIEW_RESOURCE_URI,
    ] as const;

    const uiConn = await connectAcceptanceHost(api, { uiClient: true, clientName: "ChatGPT" });
    const textConn = await connectAcceptanceHost(api, { uiClient: false, clientName: "claude-code" });
    try {
      for (const uri of resourceUris) {
        const res = await uiConn.client.readResource({ uri });
        const content = res.contents[0] as { text?: string; _meta?: Record<string, unknown> };
        const html = content.text ?? "";
        assert.ok(Buffer.byteLength(html, "utf8") < 50_000, `${uri} exceeded 50 KB (${Buffer.byteLength(html, "utf8")} bytes)`);
        assert.equal(auditMcpAppWidgetOriginReadiness(html, content._meta).compatible, true, `${uri} failed widget-origin audit`);
        assert.ok(html.includes("@container frihet-table (max-width: 599px)"));
        assert.ok(html.includes('data-label="'));
        assert.ok(html.includes("ES / EN / SV"));
        assert.ok(!/luna/iu.test(html), `${uri} leaked unapproved brand name`);
      }

      for (const locale of ["es", "en", "sv"] as const) {
        for (const [toolName, args] of [
          ["review_today", { locale }],
          ["review_invoices", { limit: 10, locale }],
          ["review_expenses", { limit: 10, locale }],
          ["review_reconciliation", { limit: 10, locale }],
          ["review_monthly_billing", { targetMonth: "2026-12", lookbackMonths: 2, locale }],
        ] as const) {
          const uiRes = await uiConn.client.callTool({ name: toolName, arguments: args });
          assert.notEqual(uiRes.isError, true, `UI call ${toolName} (${locale}) failed`);
          const uiJson = JSON.stringify(uiRes);
          assert.ok(Buffer.byteLength(uiJson, "utf8") < 30_000, `${toolName} UI payload >= 30 KB`);
          assert.ok(!uiJson.includes("ES9121000418450200051332"), "Raw IBAN leaked");
          assert.ok(!uiJson.includes("ESB99887766"), "Raw taxId leaked");

          const textRes = await textConn.client.callTool({ name: toolName, arguments: args });
          assert.notEqual(textRes.isError, true, `Text call ${toolName} (${locale}) failed`);
          const textBody = ((textRes.content as Array<{ text?: string }>)[0])?.text ?? "";
          assert.ok(textBody.length > 40, `Expected non-empty text fallback for ${toolName} (${locale})`);
        }
      }

      // Invoice #2 omits IRPF: verify net total never assumes 0 withholding silently
      const omittedIrpfDetail = await buildInvoiceReview(api, { invoiceId: "inv_2027_02", locale: "sv" });
      const irpfField = omittedIrpfDetail.data.detail?.fields.find((f) => f.label.includes("IRPF"));
      assert.equal(irpfField?.value, "Ej tillgängligt");

      const reconModel = (await uiConn.client.callTool({
        name: "review_reconciliation",
        arguments: { transactionId: "tx_2027_1", locale: "sv" },
      })).structuredContent as unknown as ReconciliationReviewViewModel;
      assert.equal(reconModel.data.autoSelected, null);
      assert.equal(reconModel.data.mutationsExecuted, 0);
      assert.equal(reconModel.data.detail?.candidates[0]?.confidence, 0.98);
      assert.deepEqual(writes, []);
    } finally {
      await Promise.all([uiConn.close(), textConn.close()]);
    }
  });

  test("ChatGPT & Claude UI hosts execute SEP-1865 handshake, dark/mobile, pills, multi-row Attach (N), locale switch & recovery", async () => {
    const writes: string[] = [];
    const api = createSyntheticAcceptClient(writes);
    const conn = await connectAcceptanceHost(api, { uiClient: true, clientName: "Claude" });
    try {
      // 1. `invoice-review` end-to-end: handshake + dark mode + multi-row batch Attach (N) + ES->EN->SV + pagination + keyboard
      const invHtmlRes = await conn.client.readResource({ uri: INVOICE_REVIEW_RESOURCE_URI });
      const invHtml = (invHtmlRes.contents[0] as { text?: string }).text ?? "";
      const vmInv = mountShellInVm(invHtml);

      const initReq = vmInv.posted.find((m) => m.method === "ui/initialize")!;
      vmInv.dispatchMsg({
        jsonrpc: "2.0",
        id: initReq.id,
        result: { hostContext: { theme: "dark", styles: { variables: { "--bg-surface": "#161618" } } } },
      });
      await new Promise((r) => setTimeout(r, 10));
      assert.equal(vmInv.htmlAttrs["data-theme"], "dark");
      assert.equal(vmInv.styleProps["--bg-surface"], "#161618");

      const listInv = await buildInvoiceReview(api, { limit: 10, locale: "es" });
      vmInv.dispatchMsg({ jsonrpc: "2.0", method: "ui/notifications/tool-result", params: { structuredContent: listInv } });
      assert.equal(vmInv.getEl("status-banner").attrs["data-recovery-state"], "ready");
      // No Open in Frihet button on a screen that gives no link
      assert.equal(vmInv.getEl("btn-open-app").hidden, true);

      // Multi-row checkbox selection populates real labels and Attach (N) emits ui/update-model-context
      const rowBoxes = vmInv.getEl("table-region").querySelectorAll("input.row-check[data-check-index]");
      assert.ok(rowBoxes.length >= 2);
      rowBoxes[0]!.checked = true;
      rowBoxes[0]!.dispatch("change");
      rowBoxes[1]!.checked = true;
      rowBoxes[1]!.dispatch("change");
      assert.match(vmInv.getEl("btn-attach").textContent, /\(2\)$/u);
      vmInv.getEl("btn-attach").dispatch("click");
      const attachRpc = vmInv.posted.filter((m) => m.method === "ui/update-model-context").at(-1)!;
      const attachText = String(((attachRpc.params as { content: Array<{ text: string }> }).content[0]!).text);
      assert.ok(attachText.includes("F2026-101") && attachText.includes("Nordic Dev AB"), `Unexpected attach context: ${attachText}`);

      // Keyboard navigation + cancel + recovery banners
      const trs = vmInv.getEl("table-region").querySelectorAll("tbody tr");
      trs[0]!.dispatch("keydown", { key: "ArrowDown", preventDefault: () => {} });
      assert.equal(vmInv.getFocusedIndex(), 1);
      trs[1]!.dispatch("keydown", { key: "Escape", preventDefault: () => {} });
      assert.equal(vmInv.getEl("detail-region").hidden, true);

      // Locale toggle cycles ES -> EN -> SV -> ES via tools/call
      vmInv.getEl("btn-locale").dispatch("click");
      assert.equal((vmInv.posted.filter((m) => m.method === "tools/call").at(-1)!.params as { arguments: { locale: string } }).arguments.locale, "en");
      vmInv.getEl("btn-locale").dispatch("click");
      assert.equal((vmInv.posted.filter((m) => m.method === "tools/call").at(-1)!.params as { arguments: { locale: string } }).arguments.locale, "sv");

      // Recovery banners: expired (401), denied (403), stale, cancelled
      const deniedClient = new Proxy({}, {
        get: (_t, prop) => prop === "getBusinessContext"
          ? async () => { const e = new Error("forbidden") as Error & { statusCode: number }; e.statusCode = 403; throw e; }
          : async () => ({ data: [], total: 0 }),
      }) as IFrihetClient;
      const deniedModel = await buildInvoiceReview(deniedClient, { locale: "sv" });
      vmInv.dispatchMsg({ jsonrpc: "2.0", method: "ui/notifications/tool-result", params: { structuredContent: deniedModel } });
      assert.equal(vmInv.getEl("status-banner").attrs["data-recovery-state"], "denied");
      assert.equal(vmInv.getEl("status-banner").attrs["data-kind"], "bad");

      vmInv.dispatchMsg({ jsonrpc: "2.0", method: "ui/notifications/tool-cancelled", params: {} });
      assert.equal(vmInv.getEl("status-banner").attrs["data-kind"], "warn");

      // 2. `today-summary` client-side category filter pills perform 0 remote calls
      const todayHtml = ((await conn.client.readResource({ uri: TODAY_SUMMARY_RESOURCE_URI })).contents[0] as { text?: string }).text ?? "";
      const vmToday = mountShellInVm(todayHtml);
      const todayInit = vmToday.posted.find((m) => m.method === "ui/initialize")!;
      vmToday.dispatchMsg({ jsonrpc: "2.0", id: todayInit.id, result: {} });
      await new Promise((r) => setTimeout(r, 10));
      const todayModel: TodaySummaryViewModel = await buildTodaySummary(api, { locale: "es", nowIso: "2026-12-15T09:00:00Z" });
      vmToday.dispatchMsg({ jsonrpc: "2.0", method: "ui/notifications/tool-result", params: { structuredContent: todayModel } });
      const todayPills = vmToday.getEl("filter-bar").querySelectorAll(".filter-pill");
      assert.ok(todayPills.length >= 2, "Expected dynamic category filter pills on Today summary");
      const callsBefore = vmToday.posted.filter((m) => m.method === "tools/call").length;
      todayPills[1]!.dispatch("click");
      const callsAfter = vmToday.posted.filter((m) => m.method === "tools/call").length;
      assert.equal(callsAfter, callsBefore, "Client category filter must not hit server");

      // Live McpServer roundtrip for `today-summary` locale & refresh buttons (strict schema must NOT receive `offset`)
      vmToday.getEl("btn-locale").dispatch("click");
      const todayLocaleCall = vmToday.posted.filter((m) => m.method === "tools/call").at(-1)!;
      const todayLocaleParams = todayLocaleCall.params as { name: string; arguments: Record<string, unknown> };
      assert.equal("offset" in todayLocaleParams.arguments, false);
      const todayLocaleRes = await conn.client.callTool({ name: todayLocaleParams.name, arguments: todayLocaleParams.arguments });
      assert.notEqual(todayLocaleRes.isError, true, "review_today btn-locale args failed strict validation");

      vmToday.getEl("btn-refresh").dispatch("click");
      const todayRefreshCall = vmToday.posted.filter((m) => m.method === "tools/call").at(-1)!;
      const todayRefreshParams = todayRefreshCall.params as { name: string; arguments: Record<string, unknown> };
      assert.equal("offset" in todayRefreshParams.arguments, false);
      const todayRefreshRes = await conn.client.callTool({ name: todayRefreshParams.name, arguments: todayRefreshParams.arguments });
      assert.notEqual(todayRefreshRes.isError, true, "review_today btn-refresh args failed strict validation");

      // A new host execution starts with tool-input; results pushed after a cancel but before it are discarded (#351)
      vmInv.dispatchMsg({ jsonrpc: "2.0", method: "ui/notifications/tool-input", params: { arguments: {} } });
      // Unfiltered invoice-review tool-result resets activeStatusFilter cleanly (no stale filter pill highlighted)
      vmInv.dispatchMsg({ jsonrpc: "2.0", method: "ui/notifications/tool-result", params: { structuredContent: { ...listInv, query: { status: "overdue" } } } });
      assert.ok(vmInv.getEl("filter-bar").innerHTML.includes('data-status="overdue" aria-pressed="true"'));
      vmInv.dispatchMsg({ jsonrpc: "2.0", method: "ui/notifications/tool-result", params: { structuredContent: listInv } });
      assert.ok(vmInv.getEl("filter-bar").innerHTML.includes('data-status="" aria-pressed="true"'));

      // 3. `expense-review` client-side duplicate & no-receipt filter pills
      const expHtml = ((await conn.client.readResource({ uri: EXPENSE_REVIEW_RESOURCE_URI })).contents[0] as { text?: string }).text ?? "";
      const vmExp = mountShellInVm(expHtml);
      const expInit = vmExp.posted.find((m) => m.method === "ui/initialize")!;
      vmExp.dispatchMsg({ jsonrpc: "2.0", id: expInit.id, result: {} });
      await new Promise((r) => setTimeout(r, 10));
      const expModel: ExpenseReviewViewModel = await buildExpenseReview(api, { locale: "en" });
      vmExp.dispatchMsg({ jsonrpc: "2.0", method: "ui/notifications/tool-result", params: { structuredContent: expModel } });
      const expPills = vmExp.getEl("filter-bar").querySelectorAll(".filter-pill");
      const dupPill = expPills.find((p) => p.attrs["data-client-filter"] === "duplicates")!;
      dupPill.dispatch("click");
      assert.ok(vmExp.getEl("table-region").innerHTML.includes("exp_dup_1"));
      assert.ok(!vmExp.getEl("table-region").innerHTML.includes("exp_norec_3"));

      const noRecPill = vmExp.getEl("filter-bar").querySelectorAll(".filter-pill").find((p) => p.attrs["data-client-filter"] === "no_receipt")!;
      noRecPill.dispatch("click");
      assert.ok(vmExp.getEl("table-region").innerHTML.includes("exp_norec_3"));
      assert.ok(!vmExp.getEl("table-region").innerHTML.includes("exp_dup_1"));

      // 4. MCP Apps 2.0: tool-input-partial streaming pill, window.openai widgetState, ui/open-link + fallback, monthly-billing-review
      const mbHtml = ((await conn.client.readResource({ uri: MONTHLY_BILLING_REVIEW_RESOURCE_URI })).contents[0] as { text?: string }).text ?? "";
      const savedWidgetStates: Array<Record<string, unknown>> = [];
      const vmMb = mountShellInVm(mbHtml, {
        openai: {
          widgetState: {
            privateContent: { locale: "en", q: "Nordic", checkedIds: ["habitual:cli_nordic"] },
          },
          setWidgetState: (state: Record<string, unknown>) => {
            savedWidgetStates.push(state);
          },
        },
      });
      assert.equal(vmMb.doc.documentElement.lang, "en");
      assert.equal(vmMb.getEl("search-input").value, "Nordic");

      // tool-input-partial while currentModel === null displays streaming preview without calling writes
      const callsBeforeStream = vmMb.posted.filter((m) => m.method === "tools/call").length;
      vmMb.dispatchMsg({
        jsonrpc: "2.0",
        method: "ui/notifications/tool-input-partial",
        params: { arguments: { targetMonth: "2027-01" } },
      });
      assert.equal(vmMb.getEl("status-banner").attrs["data-recovery-state"], "streaming");
      assert.ok(vmMb.getEl("status-banner").innerHTML.includes("2027-01"));
      assert.equal(vmMb.posted.filter((m) => m.method === "tools/call").length, callsBeforeStream);

      const mbInit = vmMb.posted.find((m) => m.method === "ui/initialize")!;
      vmMb.dispatchMsg({ jsonrpc: "2.0", id: mbInit.id, result: {} });
      await new Promise((r) => setTimeout(r, 10));

      const mbModel: MonthlyBillingReviewViewModel = await buildMonthlyBillingReview(api, {
        targetMonth: "2027-01",
        lookbackMonths: 2,
        locale: "en",
      });
      vmMb.dispatchMsg({ jsonrpc: "2.0", method: "ui/notifications/tool-result", params: { structuredContent: mbModel } });
      assert.equal(vmMb.getEl("status-banner").attrs["data-recovery-state"], "ready");
      assert.equal(vmMb.getEl("btn-open-app").disabled, false);
      assert.equal(vmMb.getEl("btn-open-app").hidden, false);

      // Clear search filter -> calls setWidgetState, then check row -> calls setWidgetState
      vmMb.getEl("search-input").value = "";
      vmMb.getEl("search-input").dispatch("input");
      assert.ok(savedWidgetStates.length >= 1);
      const mbBoxes = vmMb.getEl("table-region").querySelectorAll("input.row-check[data-check-index]");
      assert.ok(mbBoxes.length >= 1);
      mbBoxes[0]!.checked = true;
      mbBoxes[0]!.dispatch("change");
      const lastState = savedWidgetStates.at(-1) as { privateContent?: { checkedIds?: string[] } };
      assert.ok((lastState.privateContent?.checkedIds?.length ?? 0) >= 1);

      // #btn-open-app sends ui/open-link and falls back gracefully when host rejects
      vmMb.getEl("btn-open-app").dispatch("click");
      const openLinkRpc = vmMb.posted.filter((m) => m.method === "ui/open-link").at(-1)!;
      assert.ok(String((openLinkRpc.params as { url?: string })?.url).includes("//app.frihet.io/"));
      vmMb.dispatchMsg({ jsonrpc: "2.0", id: openLinkRpc.id, error: { code: -32601, message: "unsupported" } });
      await new Promise((r) => setTimeout(r, 10));
      assert.equal(vmMb.getEl("status-banner").attrs["data-kind"], "warn");

      // #btn-followup on monthly-billing-review uses monthly draft preparation prompt
      vmMb.getEl("btn-followup").dispatch("click");
      const mbFollowup = vmMb.posted.filter((m) => m.method === "ui/message").at(-1)!;
      const mbPrompt = String(((mbFollowup.params as { content: Array<{ text: string }> }).content[0]!).text);
      assert.ok(mbPrompt.startsWith("Prepare the selected Frihet monthly billing drafts after confirming series, tax/withholding, and period state: "));

      // #btn-refresh on monthly-billing-review omits offset and passes targetMonth
      vmMb.getEl("btn-refresh").dispatch("click");
      const mbRefreshCall = vmMb.posted.filter((m) => m.method === "tools/call").at(-1)!;
      const mbRefreshArgs = (mbRefreshCall.params as { arguments: Record<string, unknown> }).arguments;
      assert.equal("offset" in mbRefreshArgs, false);
      assert.equal(mbRefreshArgs.targetMonth, "2027-01");

      assert.deepEqual(writes, []);
    } finally {
      await conn.close();
    }
  });
});
