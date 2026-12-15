/**
 * 2027 Golden Business Journeys (J1-J8) Comprehensive QA Certification Suite.
 *
 * Exercises all 8 Golden Journeys through `StatefulErpWorkerQaHarness` (stateful ERP
 * persistence + Cloudflare Worker OAuth/SEP-2350 gateway + real `McpServer`/`Client`
 * over `InMemoryTransport`) across three host profiles:
 *   1. `chatgpt` (OpenAI v8 + `io.modelcontextprotocol/ui` + `window.openai`)
 *   2. `claude` (SEP-1865 MCP Apps without `window.openai`)
 *   3. `codex_cli` (text-only CLI fallback)
 *
 * Certifies:
 *   - J1-J8 end-to-end journeys
 *   - Concurrency & idempotency deduplication (0 duplicate invoices) + quote CAS 409
 *   - Mid-journey OAuth session expiry (401 TOKEN_EXPIRED), refresh, and non-repeating resumption
 *   - Dynamic UI `widgetState` selection changes & live VM HTML5 shell `tools/call` roundtrips
 *   - SEP-2350 progressive read-first (`frihet:workspace.read`) -> step-up (`frihet:workspace.manage`)
 *   - Exact IGIC/IVA + IRPF fiscal arithmetic (missing IRPF never zeroed) & currency isolation (EUR/USD/GBP)
 *   - 1-of-N partial failure recovery (`partial: true`, preserved records, `failedItemIds`, 0-dup retry)
 */

import assert from "node:assert/strict";
import { describe, test } from "node:test";
import vm from "node:vm";

import type { CallToolResult } from "@modelcontextprotocol/sdk/types.js";

import { computeAuthoritativeDocumentBreakdown } from "../fiscal-document-breakdown.js";
import { EXPENSE_REVIEW_RESOURCE_URI } from "../mcp-apps/expense-review.js";
import { INVOICE_REVIEW_RESOURCE_URI } from "../mcp-apps/invoice-review.js";
import { MONTHLY_BILLING_REVIEW_RESOURCE_URI } from "../mcp-apps/monthly-billing-review.js";
import { RECONCILIATION_REVIEW_RESOURCE_URI } from "../mcp-apps/reconciliation-review.js";
import { TODAY_SUMMARY_RESOURCE_URI } from "../mcp-apps/today-summary.js";
import {
  FRIHET_READ_FIRST_SCOPE,
  FRIHET_READ_FIRST_SCOPES,
  FRIHET_WRITE_STEP_UP_SCOPE,
} from "../platform-106/progressive-oauth-and-demo.js";
import {
  StatefulErpDatabase,
  StatefulErpWorkerQaHarness,
  type QaHostProfile,
  type QaJourneyCheckpoint,
  type QaWidgetStatePayload,
  type StatefulErpSeedData,
} from "../qa-harness/stateful-erp-worker-qa.js";
import { SENSITIVE_FIELD_NAMES } from "../redaction.js";

function firstText(res: CallToolResult): string {
  const arr = Array.isArray(res.content) ? res.content : [];
  const block = arr[0] as { text?: unknown } | undefined;
  return typeof block?.text === "string" ? block.text : "";
}

function buildBaselineSeed(): StatefulErpSeedData {
  return {
    initialNowMs: Date.parse("2026-12-15T10:00:00.000Z"),
    business: {
      name: "Atelier Canarias SL",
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
        id: "ser_main",
        name: "General",
        pattern: "FAC-{YYYY}-{N}",
        prefix: "FAC-",
        purpose: "ordinary",
        documentFamily: "complete",
        nextNumber: 300,
      },
    ],
    clients: [
      {
        id: "cli_acme",
        name: "Acme Atlantic SL",
        stage: "customer",
        email: "ap@acme.example",
        clientTaxId: "B35000001",
        iban: "ES9121000418450200051332",
      },
      {
        id: "cli_pacific",
        name: "Pacific Digital Inc",
        stage: "customer",
        email: "billing@pacific.example",
      },
      {
        id: "cli_thames",
        name: "Thames Advisory Ltd",
        stage: "customer",
        email: "finance@thames.example",
      },
      {
        id: "cli_gamma",
        name: "Gamma Soluciones SL",
        stage: "customer",
      },
      {
        id: "cli_nordic",
        name: "Nordic Studio AB",
        stage: "customer",
      },
    ],
    vendors: [
      { id: "ven_aws", name: "AWS Europe" },
      { id: "ven_taxi", name: "Taxi Centro" },
    ],
    products: [
      { id: "prod_ret", name: "Monthly Advisory Retainer", unitPrice: 2000, currency: "EUR" },
    ],
    invoices: [
      {
        id: "inv_nov_nordic",
        documentNumber: "FAC-2026-100",
        clientId: "cli_nordic",
        clientName: "Nordic Studio AB",
        seriesId: "ser_main",
        status: "sent",
        issueDate: "2026-11-08",
        dueDate: "2026-12-08",
        currency: "EUR",
        taxRate: 7,
        irpfRate: 7,
        subtotal: 2000,
        taxAmount: 140,
        irpfAmount: 140,
        total: 2000,
        items: [{ description: "Monthly Advisory", quantity: 1, unitPrice: 2000 }],
      },
      {
        id: "inv_nov_acme",
        documentNumber: "FAC-2026-101",
        clientId: "cli_acme",
        clientName: "Acme Atlantic SL",
        seriesId: "ser_main",
        status: "overdue",
        issueDate: "2026-11-05",
        dueDate: "2026-11-20",
        currency: "EUR",
        taxRate: 7,
        irpfRate: 7,
        subtotal: 2000,
        taxAmount: 140,
        irpfAmount: 140,
        total: 2000,
        clientTaxId: "B35000001",
        iban: "ES9121000418450200051332",
        items: [{ description: "Monthly Advisory", quantity: 1, unitPrice: 2000 }],
      },
      {
        id: "inv_dec_usd",
        documentNumber: "FAC-2026-102",
        clientId: "cli_pacific",
        clientName: "Pacific Digital Inc",
        seriesId: "ser_main",
        status: "sent",
        issueDate: "2026-12-02",
        dueDate: "2026-12-18",
        currency: "USD",
        taxRate: 0,
        irpfRate: 0,
        total: 1500,
        items: [{ description: "Architecture Audit", quantity: 1, unitPrice: 1500 }],
      },
      {
        id: "inv_dec_gbp",
        documentNumber: "FAC-2026-103",
        clientId: "cli_thames",
        clientName: "Thames Advisory Ltd",
        seriesId: "ser_main",
        status: "sent",
        issueDate: "2026-12-03",
        dueDate: "2026-12-20",
        currency: "GBP",
        taxRate: 0,
        irpfRate: 0,
        total: 900,
        items: [{ description: "Cross-border Review", quantity: 1, unitPrice: 900 }],
      },
      {
        id: "inv_draft_cas",
        documentNumber: "FAC-2026-104",
        clientId: "cli_acme",
        clientName: "Acme Atlantic SL",
        seriesId: "ser_main",
        status: "draft",
        issueDate: "2026-12-14",
        dueDate: "2027-01-14",
        currency: "EUR",
        taxRate: 7,
        irpfRate: 7,
        subtotal: 2000,
        taxAmount: 140,
        irpfAmount: 140,
        total: 2000,
        items: [{ description: "Advisory Draft", quantity: 1, unitPrice: 2000 }],
        version: 1,
        updatedAt: "2026-12-15T10:00:00.000Z",
      },
      {
        id: "inv_suppressed_irpf",
        documentNumber: "FAC-2026-105",
        clientId: "cli_acme",
        clientName: "Acme Atlantic SL",
        seriesId: "ser_main",
        status: "paid",
        issueDate: "2026-12-01",
        dueDate: "2026-12-10",
        currency: "EUR",
        subtotal: 2000,
        taxAmount: 140,
        total: 2000,
        items: [{ description: "Retainer w/ suppressed IRPF", quantity: 1, unitPrice: 2000, taxRate: 7 }],
      },
    ],
    quotes: [
      {
        id: "q_acc_1",
        quoteNumber: "PRES-2026-09",
        clientId: "cli_gamma",
        clientName: "Gamma Soluciones SL",
        status: "accepted",
        currency: "EUR",
        taxRate: 7,
        irpfRate: 7,
        total: 2000,
        issueDate: "2026-12-01",
        items: [{ description: "IGIC + IRPF Advisory Sprint", quantity: 1, unitPrice: 2000 }],
        version: 1,
        updatedAt: "2026-12-15T10:00:00.000Z",
      },
      {
        id: "q_cas_race",
        quoteNumber: "PRES-2026-10",
        clientId: "cli_gamma",
        clientName: "Gamma Soluciones SL",
        status: "accepted",
        currency: "EUR",
        taxRate: 21,
        irpfRate: 15,
        total: 1060,
        issueDate: "2026-12-05",
        items: [{ description: "Implementation Pack", quantity: 1, unitPrice: 1000 }],
        version: 3,
        updatedAt: "2026-12-15T09:55:00.000Z",
      },
    ],
    expenses: [
      {
        id: "exp_aws_old",
        description: "AWS Nov Compute",
        amount: 99,
        currency: "EUR",
        date: "2026-12-11",
        vendorId: "ven_aws",
        vendor: "AWS Europe",
        category: "hosting",
        taxDeductible: true,
        receiptUrl: "https://files.internal/exp_aws_old.pdf",
      },
      {
        id: "exp_aws_dup",
        description: "AWS Nov Compute (duplicate scan)",
        amount: 99,
        currency: "EUR",
        date: "2026-12-12",
        vendorId: "ven_aws",
        vendor: "aws europe",
        category: "hosting",
        taxDeductible: true,
        ocrConfidence: 0.92,
      },
      {
        id: "exp_billable_1",
        description: "Cloud Pass-through",
        amount: 150,
        currency: "USD",
        date: "2026-12-03",
        vendor: "AWS Europe",
        vendorId: "ven_aws",
        category: "cloud",
        taxDeductible: true,
        shouldBeInvoiced: true,
        billedInvoiceId: null,
        markup: 10,
      },
    ],
    recurringInvoices: [
      {
        id: "rec_beta",
        name: "Beta Monthly Support",
        clientId: "cli_acme",
        clientName: "Acme Atlantic SL",
        frequency: "monthly",
        nextRunDate: "2026-12-15",
        active: true,
        status: "active",
        total: 800,
        currency: "EUR",
      },
    ],
    timeEntries: [
      {
        id: "tm_1",
        projectId: "proj_mig",
        projectName: "Platform Migration",
        hours: 3,
        duration: 180,
        billable: true,
        billed: false,
        date: "2026-12-04",
        status: "unbilled",
      },
    ],
    transactions: [
      {
        id: "tx_eur_1",
        accountId: "acc_eur",
        date: "2026-12-12",
        description: "Transferencia Acme Atlantic SL",
        amount: 2000,
        currency: "EUR",
        status: "unmatched",
      },
      {
        id: "tx_usd_1",
        accountId: "acc_usd",
        date: "2026-12-13",
        description: "Wire Pacific Digital Inc",
        amount: 1500,
        currency: "USD",
        status: "matched",
        matchedDocId: "inv_dec_usd",
      },
    ],
    suggestionsByTxId: {
      tx_eur_1: {
        transactionId: "tx_eur_1",
        limit: 10,
        suggestions: [
          {
            documentId: "inv_nov_acme",
            documentType: "invoice",
            score: 97,
            confidence: 0.97,
            suggested: true,
            amountDiff: 0,
            dateDiff: 2,
            reasons: ["Exact amount match", "Client name match"],
            breakdown: [{ signal: "amount", points: 70, similarity: 1, reason: "exact match" }],
          },
        ],
      },
    },
    clientActivities: {
      cli_acme: [
        {
          id: "act_seed_1",
          type: "email",
          title: "Initial statement sent",
          date: "2026-12-05",
        },
      ],
    },
    paymentLinks: {
      inv_nov_acme: {
        invoiceId: "inv_nov_acme",
        invoiceNumber: "FAC-2026-101",
        status: "overdue",
        payable: true,
        unavailableReason: null,
        paymentState: "ready",
        paymentUrl: "https://app.frihet.io/pay/ws_qa/inv_nov_acme/tok_verified_1234567890",
        currency: "EUR",
        totalAmount: 2000,
        amountPaid: 500,
        amountDue: 1500,
        authoritySource: "payment_authority_v1",
        authorityState: "verified",
        tokenPolicy: { version: "v1", expires: false, revalidatesOnOpenAndPay: true },
        observedAt: "2026-12-15T10:00:00Z",
      },
      inv_dec_usd: {
        invoiceId: "inv_dec_usd",
        invoiceNumber: "FAC-2026-102",
        status: "sent",
        payable: false,
        unavailableReason: "authority_state_unknown",
        paymentState: "unknown",
        paymentUrl: "https://app.frihet.io/pay/ws_qa/inv_dec_usd/tok_unverified_1234567890",
        currency: "USD",
        totalAmount: 1500,
        amountPaid: 200,
        amountDue: 1300,
        authoritySource: "legacy_projection",
        authorityState: "unknown",
        tokenPolicy: { version: "v1", expires: false, revalidatesOnOpenAndPay: true },
        observedAt: "2026-12-15T10:00:00Z",
      },
      inv_dec_gbp: {
        invoiceId: "inv_dec_gbp",
        invoiceNumber: "FAC-2026-103",
        status: "sent",
        payable: true,
        unavailableReason: null,
        paymentState: "ready",
        paymentUrl: "https://app.frihet.io/pay/ws_qa/inv_dec_gbp/tok_verified_gbp_123456",
        currency: "GBP",
        totalAmount: 900,
        amountPaid: 0,
        amountDue: 900,
        authoritySource: "payment_authority_v1",
        authorityState: "verified",
        tokenPolicy: { version: "v1", expires: false, revalidatesOnOpenAndPay: true },
        observedAt: "2026-12-15T10:00:00Z",
      },
    },
  };
}

function assertNoSensitiveKeysDeep(value: unknown, path = "root"): void {
  if (!value || typeof value !== "object") return;
  if (Array.isArray(value)) {
    value.forEach((item, idx) => assertNoSensitiveKeysDeep(item, `${path}[${idx}]`));
    return;
  }
  for (const [k, v] of Object.entries(value as Record<string, unknown>)) {
    assert.equal(
      (SENSITIVE_FIELD_NAMES as readonly string[]).includes(k),
      false,
      `Sensitive key "${k}" leaked at ${path}`,
    );
    assertNoSensitiveKeysDeep(v, `${path}.${k}`);
  }
}

interface MountedShellDomNode {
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
  querySelectorAll: (selector: string) => MountedShellDomNode[];
  focus: () => void;
}

function mountLiveHtmlShellInVm(
  html: string,
  harness: StatefulErpWorkerQaHarness,
  windowOpenAi?: {
    widgetState?: QaWidgetStatePayload;
    setWidgetState?: (next: QaWidgetStatePayload) => void;
  },
) {
  const match = html.match(/<script>([\s\S]*?)<\/script>/u);
  assert.ok(match && match[1], "Expected inline HTML5 script inside MCP App shell");

  const docListeners = new Map<string, Array<(ev: unknown) => void>>();
  const posted: Array<Record<string, unknown>> = [];
  const elements = new Map<string, MountedShellDomNode>();

  const createNode = (
    id = "",
    tagName = "DIV",
    initialAttrs: Record<string, string> = {},
  ): MountedShellDomNode => {
    const elListeners = new Map<string, Array<(ev?: unknown) => void>>();
    let childrenBySelector: Record<string, MountedShellDomNode[]> = {};
    const node: MountedShellDomNode = {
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
      style: { setProperty: () => {} },
      attrs: { ...initialAttrs },
      setAttribute: (k, v) => {
        node.attrs[k] = v;
      },
      getAttribute: (k) => (k in node.attrs ? node.attrs[k]! : null),
      removeAttribute: (k) => {
        delete node.attrs[k];
      },
      addEventListener: (ev, fn) => {
        const list = elListeners.get(ev) ?? [];
        list.push(fn);
        elListeners.set(ev, list);
      },
      dispatch: (ev, payload) => {
        for (const fn of elListeners.get(ev) ?? []) fn(payload);
      },
      querySelectorAll: (selector) => childrenBySelector[selector] ?? [],
      focus: () => {},
    };

    if (id === "filter-bar" || id === "table-region") {
      let rawHtml = "";
      Object.defineProperty(node, "innerHTML", {
        get: () => rawHtml,
        set: (value: string) => {
          rawHtml = value;
          childrenBySelector = {};
          if (id === "filter-bar") {
            const pills: MountedShellDomNode[] = [];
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
            const boxes: MountedShellDomNode[] = [];
            for (const m of value.matchAll(/<input[^>]*data-check-index="(\d+)"([^>]*)>/gu)) {
              const box = createNode("", "INPUT", { "data-check-index": m[1]! });
              box.checked = m[0].includes(" checked");
              boxes.push(box);
            }
            childrenBySelector["input.row-check[data-check-index]"] = boxes;
            const rows: MountedShellDomNode[] = [];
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

  const dispatchMsg = (data: unknown) => {
    for (const fn of docListeners.get("message") ?? []) fn({ source: parentWin, data });
  };

  const parentWin = {
    postMessage: (msg: Record<string, unknown>) => {
      posted.push(msg);
      if (msg.method === "tools/call" && typeof msg.id === "string") {
        const params = msg.params as { name: string; arguments?: Record<string, unknown> };
        void harness.callTool(params.name, params.arguments ?? {}).then((res) => {
          dispatchMsg({
            jsonrpc: "2.0",
            id: msg.id,
            result: res,
          });
        });
      }
    },
  };

  const win: Record<string, unknown> = {
    parent: parentWin,
    ...(windowOpenAi ? { openai: windowOpenAi } : {}),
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
      setAttribute: () => {},
      style: { setProperty: () => {} },
    },
    body: { scrollHeight: 540 },
    querySelector: () => mainNode,
    querySelectorAll: (selector: string) =>
      selector.includes("tbody tr") ? getEl("table-region").querySelectorAll("tbody tr") : [],
    getElementById: getEl,
  };

  vm.runInNewContext(match[1], { window: win, document: doc, Intl, ResizeObserver: undefined });

  return {
    posted,
    getEl,
    dispatchMsg,
    win,
  };
}

describe("2027 Golden Business Journeys QA Certification (J1-J8)", () => {
  test("J1-J8 end-to-end stateful certification across ChatGPT, Claude SEP-1865, and Codex CLI", async () => {
    // J1: Monthly Billing Preparation Center -> review_monthly_billing -> prepare_monthly_billing_plan -> execute_monthly_billing_batch
    {
      const harness = await StatefulErpWorkerQaHarness.create({
        hostProfile: "chatgpt",
        seed: buildBaselineSeed(),
        initialScopes: [...FRIHET_READ_FIRST_SCOPES, FRIHET_WRITE_STEP_UP_SCOPE],
      });
      try {
        const uiRes = await harness.callTool("review_monthly_billing", {
          targetMonth: "2026-12",
          lookbackMonths: 2,
          locale: "es",
        });
        assert.notEqual(uiRes.isError, true, firstText(uiRes));
        assert.equal((uiRes.structuredContent as { _adapter: string })._adapter, "chatgpt-bounded");
        assert.equal(harness.db.getMetrics().invoicesCreated, 0);

        const planRes = await harness.callTool("prepare_monthly_billing_plan", {
          targetMonth: "2026-12",
          lookbackMonths: 2,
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
        assert.equal(plan.acceptedUnconvertedQuotes.length, 2);
        assert.equal(plan.availableSeries.length, 1);

        const batchArgs = {
          targetMonth: "2026-12",
          batchId: "batch-j1-2026-12",
          seriesId: "ser_main",
          issueDate: "2026-12-15",
          selections: [
            { mode: "clone_invoice" as const, sourceInvoiceId: "inv_nov_nordic" },
            { mode: "convert_quote" as const, quoteId: "q_acc_1" },
          ],
          confirm: true,
        };
        const execRes = await harness.callTool("execute_monthly_billing_batch", batchArgs);
        assert.notEqual(execRes.isError, true, firstText(execRes));
        const report1 = harness.normalizeMonthlyBillingBatchResult(execRes);
        assert.equal(report1.partial, false);
        assert.equal(report1.createdCount, 2);
        assert.equal(report1.failedCount, 0);
        assert.equal(report1.succeededRecordIds.length, 2);
        assert.equal(harness.db.getMetrics().invoicesCreated, 2);

        const execRetry = await harness.callTool("execute_monthly_billing_batch", batchArgs);
        assert.notEqual(execRetry.isError, true);
        assert.equal(harness.db.getMetrics().invoicesCreated, 2, "Idempotent batch retry must create 0 duplicates");
      } finally {
        await harness.close();
      }
    }

    // J2: Partial failure recovery (1-of-N) and closed-period gating
    {
      const harness = await StatefulErpWorkerQaHarness.create({
        hostProfile: "chatgpt",
        seed: buildBaselineSeed(),
        initialScopes: [...FRIHET_READ_FIRST_SCOPES, FRIHET_WRITE_STEP_UP_SCOPE],
      });
      try {
        harness.db.setPeriodStatus("closed");
        const closedRes = await harness.callTool("execute_monthly_billing_batch", {
          targetMonth: "2026-12",
          batchId: "batch-j2-closed",
          selections: [
            {
              mode: "custom_items",
              clientId: "cli_acme",
              clientName: "Acme Atlantic SL",
              taxRate: 7,
              irpfRate: 7,
              items: [{ description: "Service", quantity: 1, unitPrice: 2000 }],
            },
          ],
          confirm: true,
        });
        assert.equal(closedRes.isError, true);
        const closedReport = harness.normalizeMonthlyBillingBatchResult(closedRes);
        assert.equal(closedReport.periodBlocked, true);
        assert.equal(harness.db.getMetrics().invoicesCreated, 0);

        harness.db.setPeriodStatus("open");
        harness.db.injectCreateInvoiceFailureOnce("cli_fail_once");
        const batchArgs = {
          targetMonth: "2026-12",
          batchId: "batch-j2-partial",
          seriesId: "ser_main",
          issueDate: "2026-12-15",
          selections: [
            {
              mode: "custom_items" as const,
              clientId: "cli_ok_a",
              clientName: "Alpha Ok",
              taxRate: 21,
              items: [{ description: "Item A", quantity: 1, unitPrice: 100 }],
            },
            {
              mode: "custom_items" as const,
              clientId: "cli_fail_once",
              clientName: "Transient Fail",
              taxRate: 7,
              irpfRate: 7,
              items: [{ description: "Item B", quantity: 1, unitPrice: 2000 }],
            },
            {
              mode: "custom_items" as const,
              clientId: "cli_ok_c",
              clientName: "Gamma Ok",
              taxRate: 21,
              items: [{ description: "Item C", quantity: 1, unitPrice: 300 }],
            },
          ],
          confirm: true,
        };
        const partialRes = await harness.callTool("execute_monthly_billing_batch", batchArgs);
        assert.notEqual(partialRes.isError, true);
        const partialReport = harness.normalizeMonthlyBillingBatchResult(partialRes);
        assert.equal(partialReport.partial, true);
        assert.equal(partialReport.createdCount, 2);
        assert.equal(partialReport.failedCount, 1);
        assert.equal(partialReport.succeededRecordIds.length, 2);
        assert.deepEqual(partialReport.failedItemIds, ["batch-j2-partial-item-1"]);
        assert.equal(harness.db.getMetrics().invoicesCreated, 2);

        const retryRes = await harness.callTool("execute_monthly_billing_batch", batchArgs);
        assert.notEqual(retryRes.isError, true, firstText(retryRes));
        const retryReport = harness.normalizeMonthlyBillingBatchResult(retryRes);
        assert.equal(retryReport.partial, false);
        assert.equal(retryReport.createdCount, 3);
        assert.equal(retryReport.failedCount, 0);
        assert.deepEqual(retryReport.failedItemIds, []);
        assert.equal(harness.db.getMetrics().invoicesCreated, 3, "Idempotent retry must finish with 0 duplicates");
      } finally {
        await harness.close();
      }
    }

    // J3: Quote -> Draft conversion + double conversion guard + atomic CAS update_draft_invoice
    {
      const harness = await StatefulErpWorkerQaHarness.create({
        hostProfile: "codex_cli",
        seed: buildBaselineSeed(),
        initialScopes: [...FRIHET_READ_FIRST_SCOPES, FRIHET_WRITE_STEP_UP_SCOPE],
      });
      try {
        const convRes = await harness.callTool("convert_quote_to_draft_invoice", {
          quoteId: "q_acc_1",
          confirm: true,
        });
        assert.notEqual(convRes.isError, true, firstText(convRes));
        const convSc = convRes.structuredContent as {
          id: string;
          fiscalBreakdown: { netTotal: number; indirectTaxAmount: number; withholdingAmount: number };
        };
        assert.equal(convSc.fiscalBreakdown.indirectTaxAmount, 140);
        assert.equal(convSc.fiscalBreakdown.withholdingAmount, 140);
        assert.equal(convSc.fiscalBreakdown.netTotal, 2000);

        const storedDraft = harness.db.invoices.get(convSc.id)!;
        const initialUpdatedAt = String(storedDraft.updatedAt);

        const updOk = await harness.callTool("update_draft_invoice", {
          id: convSc.id,
          ifUpdatedAt: initialUpdatedAt,
          notes: "PO-2027-CERT",
          confirm: true,
        });
        assert.notEqual(updOk.isError, true, firstText(updOk));

        const staleConflict = await harness.callTool("update_draft_invoice", {
          id: convSc.id,
          ifUpdatedAt: initialUpdatedAt,
          notes: "Stale concurrent edit",
          confirm: true,
        });
        assert.equal(staleConflict.isError, true);
        assert.match(firstText(staleConflict), /HTTP 409 conflict/iu);
      } finally {
        await harness.close();
      }
    }

    // J4: Accounts Receivable collection + payment authority + CRM follow-up log
    {
      const harness = await StatefulErpWorkerQaHarness.create({
        hostProfile: "chatgpt",
        seed: buildBaselineSeed(),
        initialScopes: [...FRIHET_READ_FIRST_SCOPES, FRIHET_WRITE_STEP_UP_SCOPE],
      });
      try {
        const recRes = await harness.callTool("prepare_receivables_collection_review", {
          asOfDate: "2026-12-15",
          includeDueWithinDays: 7,
        });
        assert.notEqual(recRes.isError, true, firstText(recRes));
        const sc = recRes.structuredContent as {
          mutationsExecuted: number;
          totalsByCurrency: Array<{ currency: string; nominalOpenTotal: number; verifiedAmountDueTotal: number | null }>;
          priorityItems: Array<{ invoiceId: string; amountDue: number | null; authorizedPortalUrl: string | null }>;
        };
        assert.equal(sc.mutationsExecuted, 0);
        assert.deepEqual(
          sc.totalsByCurrency.map((b) => b.currency).sort(),
          ["EUR", "GBP", "USD"],
          "EUR, USD, and GBP totals must remain isolated",
        );
        const usdItem = sc.priorityItems.find((i) => i.invoiceId === "inv_dec_usd")!;
        assert.equal(usdItem.amountDue, null);
        assert.equal(usdItem.authorizedPortalUrl, null);

        const linkRes = await harness.callTool("get_invoice_payment_link", { id: "inv_nov_acme" });
        assert.notEqual(linkRes.isError, true, firstText(linkRes));

        const logRes = await harness.callTool("log_client_activity", {
          clientId: "cli_acme",
          type: "email",
          title: "Payment reminder FAC-2026-101",
          confirm: true,
        });
        assert.notEqual(logRes.isError, true, firstText(logRes));
        assert.equal(harness.db.getMetrics().activitiesLogged, 1);
      } finally {
        await harness.close();
      }
    }

    // J5: Multi-receipt Expense Document Inbox preflight + idempotent creation
    {
      const harness = await StatefulErpWorkerQaHarness.create({
        hostProfile: "chatgpt",
        seed: buildBaselineSeed(),
        initialScopes: [...FRIHET_READ_FIRST_SCOPES, FRIHET_WRITE_STEP_UP_SCOPE],
      });
      try {
        const inboxRes = await harness.callTool("prepare_expense_document_inbox", {
          documents: [
            {
              documentRef: "rcpt_clean",
              vendorName: "AWS Europe",
              description: "S3 Storage Dec",
              amount: 42,
              date: "2026-12-14",
              taxDeductible: true,
            },
            {
              documentRef: "rcpt_intra_dup",
              vendorName: "AWS Europe",
              description: "S3 Storage Dec copy",
              amount: 42,
              date: "2026-12-14",
              taxDeductible: true,
            },
            {
              documentRef: "rcpt_ws_dup",
              vendorName: "AWS Europe",
              description: "AWS Nov duplicate",
              amount: 99,
              date: "2026-12-12",
              taxDeductible: true,
            },
          ],
        });
        assert.notEqual(inboxRes.isError, true, firstText(inboxRes));
        const inboxSc = inboxRes.structuredContent as {
          readyCount: number;
          duplicateCount: number;
          items: Array<{ recommendedIdempotencyKey: string }>;
        };
        assert.equal(inboxSc.readyCount, 1);
        assert.equal(inboxSc.duplicateCount, 2);
        assert.equal(harness.db.getMetrics().expensesCreated, 0);

        const expArgs = {
          description: "S3 Storage Dec",
          amount: 42,
          date: "2026-12-14",
          vendorId: "ven_aws",
          taxDeductible: true,
          idempotencyKey: inboxSc.items[0]!.recommendedIdempotencyKey,
          confirm: true,
        };
        const created1 = await harness.callTool("create_expense", expArgs);
        assert.notEqual(created1.isError, true, firstText(created1));
        const created2 = await harness.callTool("create_expense", expArgs);
        assert.notEqual(created2.isError, true, firstText(created2));
        assert.equal(harness.db.getMetrics().expensesCreated, 1, "Idempotent expense retry must not duplicate");
      } finally {
        await harness.close();
      }
    }

    // J6: Cross-workspace context search PII guard + clean deep links
    {
      const harness = await StatefulErpWorkerQaHarness.create({
        hostProfile: "codex_cli",
        seed: buildBaselineSeed(),
      });
      try {
        for (const blockedQuery of ["B35000001", "ES9121000418450200051332", "IBAN: ES91 2100 0418 4502 0005 1332"]) {
          const blocked = await harness.callTool("search_workspace_context", { query: blockedQuery });
          assert.equal(blocked.isError, true, `Expected PII query to be rejected: ${blockedQuery}`);
        }
        const safe = await harness.callTool("search_workspace_context", { query: "Acme" });
        assert.notEqual(safe.isError, true, firstText(safe));
        assertNoSensitiveKeysDeep(safe.structuredContent);
      } finally {
        await harness.close();
      }
    }

    // J7: Daily Attention (Hoy) -> Invoice Review -> Draft CAS 409 when transitioned to sent
    {
      const harness = await StatefulErpWorkerQaHarness.create({
        hostProfile: "chatgpt",
        seed: buildBaselineSeed(),
        initialScopes: [...FRIHET_READ_FIRST_SCOPES, FRIHET_WRITE_STEP_UP_SCOPE],
      });
      try {
        const today = await harness.callTool("review_today", { locale: "es" });
        assert.notEqual(today.isError, true, firstText(today));
        const invReview = await harness.callTool("review_invoices", { locale: "es" });
        assert.notEqual(invReview.isError, true, firstText(invReview));

        // Transition inv_draft_cas in ERP directly (simulating concurrent web app issuance)
        await harness.db.updateInvoice("inv_draft_cas", { status: "sent" });
        const conflict = await harness.callTool("update_draft_invoice", {
          id: "inv_draft_cas",
          notes: "Late edit after issue",
          confirm: true,
        });
        assert.equal(conflict.isError, true);
        assert.match(firstText(conflict), /HTTP 409 conflict/iu);
      } finally {
        await harness.close();
      }
    }

    // J8: Cross-Host Portability across ChatGPT, Claude SEP-1865, and Codex CLI over shared stateful ERP
    {
      const sharedDb = new StatefulErpDatabase(buildBaselineSeed());
      const chatgpt = await StatefulErpWorkerQaHarness.create({ hostProfile: "chatgpt", db: sharedDb });
      const claude = await StatefulErpWorkerQaHarness.create({ hostProfile: "claude", db: sharedDb });
      const codex = await StatefulErpWorkerQaHarness.create({ hostProfile: "codex_cli", db: sharedDb });
      const codexFull = await StatefulErpWorkerQaHarness.create({
        hostProfile: "codex_cli",
        surfaceMode: "mcp_apps_full",
        db: sharedDb,
      });

      try {
        const [dGpt, dClaude, dCodex] = await Promise.all([
          chatgpt.describeSurface(),
          claude.describeSurface(),
          codex.describeSurface(),
        ]);
        assert.equal(dGpt.adapterId, "chatgpt-bounded");
        assert.equal(dGpt.hasWindowOpenAi, true);
        assert.equal(dGpt.toolNames.includes("review_reconciliation"), false);

        assert.equal(dClaude.adapterId, "standard-mcp-app");
        assert.equal(dClaude.hasWindowOpenAi, false);
        assert.equal(dClaude.toolNames.includes("review_reconciliation"), true);

        assert.equal(dCodex.adapterId, "text-only");
        assert.equal(dCodex.supportsUi, false);
        assert.equal(dCodex.hasWindowOpenAi, false);

        const [rGpt, rClaude, rCodex] = await Promise.all([
          chatgpt.callTool("review_invoices", { locale: "en" }),
          claude.callTool("review_invoices", { locale: "en" }),
          codex.callTool("review_invoices", { locale: "en" }),
        ]);
        const scGpt = rGpt.structuredContent as { _adapter: string; data: { totalsByCurrency: unknown } };
        const scClaude = rClaude.structuredContent as { _adapter: string; data: { totalsByCurrency: unknown } };
        const scCodex = rCodex.structuredContent as { _adapter: string; data: { totalsByCurrency: unknown } };

        assert.equal(scGpt._adapter, "chatgpt-bounded");
        assert.equal(scClaude._adapter, "standard-mcp-app");
        assert.equal(scCodex._adapter, "text-only");
        assert.deepEqual(scGpt.data.totalsByCurrency, scClaude.data.totalsByCurrency);
        assert.deepEqual(scClaude.data.totalsByCurrency, scCodex.data.totalsByCurrency);

        const [reconClaude, reconCodex] = await Promise.all([
          claude.callTool("review_reconciliation", { locale: "en" }),
          codexFull.callTool("review_reconciliation", { locale: "en" }),
        ]);
        assert.notEqual(reconClaude.isError, true);
        assert.notEqual(reconCodex.isError, true);
        assert.equal((reconClaude.structuredContent as { _adapter: string })._adapter, "standard-mcp-app");
        assert.equal((reconCodex.structuredContent as { _adapter: string })._adapter, "text-only");
      } finally {
        await Promise.all([chatgpt.close(), claude.close(), codex.close(), codexFull.close()]);
      }
    }
  });

  test("Concurrency & Idempotency: simultaneous create_invoice + prepare_monthly_billing_plan deduplicate cleanly and quote CAS detects stale 409", async () => {
    const harness = await StatefulErpWorkerQaHarness.create({
      hostProfile: "chatgpt",
      seed: buildBaselineSeed(),
      initialScopes: [...FRIHET_READ_FIRST_SCOPES, FRIHET_WRITE_STEP_UP_SCOPE],
    });
    try {
      // 5 concurrent create_invoice calls with identical Idempotency-Key -> 1 invoice created, 0 duplicates
      const concurrentInvoices = await Promise.all(
        Array.from({ length: 5 }, () =>
          harness.callTool("create_invoice", {
            clientId: "cli_acme",
            seriesId: "ser_main",
            issueDate: "2026-12-15",
            taxRate: 7,
            irpfRate: 7,
            idempotencyKey: "conc-inv-2026-12-001",
            items: [{ description: "Concurrent Retainer", quantity: 1, unitPrice: 2000 }],
            confirm: true,
          }),
        ),
      );
      for (const res of concurrentInvoices) {
        assert.notEqual(res.isError, true, firstText(res));
      }
      const createdIds = new Set(
        concurrentInvoices.map((r) => String((r.structuredContent as { id?: string }).id)),
      );
      assert.equal(createdIds.size, 1, "All 5 concurrent calls must resolve to the exact same invoice ID");
      assert.equal(harness.db.getMetrics().invoicesCreated, 1, "0 duplicate invoices created");

      // Concurrent prepare_monthly_billing_plan calls produce 0 mutations and deterministic keys
      const plans = await Promise.all([
        harness.callTool("prepare_monthly_billing_plan", { targetMonth: "2026-12", lookbackMonths: 2 }),
        harness.callTool("prepare_monthly_billing_plan", { targetMonth: "2026-12", lookbackMonths: 2 }),
        harness.callTool("prepare_monthly_billing_plan", { targetMonth: "2026-12", lookbackMonths: 2 }),
      ]);
      for (const p of plans) {
        assert.notEqual(p.isError, true, firstText(p));
        assert.equal((p.structuredContent as { mutationsExecuted: number }).mutationsExecuted, 0);
      }
      assert.equal(harness.db.getMetrics().invoicesCreated, 1);

      // Concurrent execute_monthly_billing_batch calls with the same batchId deduplicate via per-item Idempotency-Key
      const batchCalls = await Promise.all([
        harness.callTool("execute_monthly_billing_batch", {
          targetMonth: "2026-12",
          batchId: "conc-batch-2026-12",
          selections: [{ mode: "convert_quote", quoteId: "q_acc_1" }],
          confirm: true,
        }),
        harness.callTool("execute_monthly_billing_batch", {
          targetMonth: "2026-12",
          batchId: "conc-batch-2026-12",
          selections: [{ mode: "convert_quote", quoteId: "q_acc_1" }],
          confirm: true,
        }),
      ]);
      for (const b of batchCalls) {
        assert.notEqual(b.isError, true, firstText(b));
      }
      assert.equal(harness.db.getMetrics().invoicesCreated, 2, "Concurrent batch with same batchId must create only 1 additional invoice");

      // Concurrent quote conversion CAS detects stale updatedAt/version returning HTTP 409 without mutating twice
      const raceQuote = harness.db.quotes.get("q_cas_race")!;
      const staleUpdatedAt = String(raceQuote.updatedAt);
      const staleVersion = Number(raceQuote.version);

      const raceOutcomes = await Promise.allSettled([
        harness.db.convertQuoteAtomicCas("q_cas_race", {
          ifUpdatedAt: staleUpdatedAt,
          ifVersion: staleVersion,
          issueDate: "2026-12-15",
        }),
        harness.db.convertQuoteAtomicCas("q_cas_race", {
          ifUpdatedAt: staleUpdatedAt,
          ifVersion: staleVersion,
          issueDate: "2026-12-15",
        }),
        harness.db.convertQuoteAtomicCas("q_cas_race", {
          ifUpdatedAt: staleUpdatedAt,
          ifVersion: staleVersion,
          issueDate: "2026-12-15",
        }),
      ]);
      const fulfilled = raceOutcomes.filter((o) => o.status === "fulfilled");
      const rejected = raceOutcomes.filter((o) => o.status === "rejected");
      assert.equal(fulfilled.length, 1, "Exactly one concurrent quote CAS conversion may succeed");
      assert.equal(rejected.length, 2, "Stale concurrent CAS conversions must reject");
      for (const rej of rejected) {
        const err = rej.reason as { statusCode?: number; errorCode?: string };
        assert.equal(err.statusCode, 409);
      }
      assert.equal(harness.db.getMetrics().quotesConverted, 1, "Quote must not mutate twice");
      assert.equal(harness.db.getMetrics().invoicesCreated, 3, "Only 1 invoice created by winning quote CAS");
    } finally {
      await harness.close();
    }
  });

  test("Session Expiry & Re-auth Resumption: mid-journey 401 TOKEN_EXPIRED refreshes cleanly and resumes without repeating succeeded steps", async () => {
    const harness = await StatefulErpWorkerQaHarness.create({
      hostProfile: "claude",
      seed: buildBaselineSeed(),
      initialScopes: [...FRIHET_READ_FIRST_SCOPES, FRIHET_WRITE_STEP_UP_SCOPE],
      sessionTtlMs: 60_000,
    });
    try {
      const checkpoint: QaJourneyCheckpoint = {
        journeyId: "j-reauth-resumption",
        completedSteps: [],
        stepResults: {},
      };

      const steps = [
        {
          id: "step_1_review_today",
          execute: () => harness.callTool("review_today", { locale: "es" }),
        },
        {
          id: "step_2_create_first_draft",
          execute: () =>
            harness.callTool("create_invoice", {
              clientId: "cli_acme",
              taxRate: 7,
              irpfRate: 7,
              idempotencyKey: "resume-step2-inv-001",
              items: [{ description: "Phase 1", quantity: 1, unitPrice: 2000 }],
              confirm: true,
            }),
        },
        {
          id: "step_3_expire_and_create_second_draft",
          execute: () =>
            harness.callTool("create_invoice", {
              clientId: "cli_gamma",
              taxRate: 21,
              idempotencyKey: "resume-step3-inv-002",
              items: [{ description: "Phase 2", quantity: 1, unitPrice: 500 }],
              confirm: true,
            }),
        },
      ];

      // Run step 1 & step 2, then expire session before step 3
      const partialRun = await harness.runResumableJourney(checkpoint, [
        steps[0]!,
        steps[1]!,
        {
          id: steps[2]!.id,
          execute: async () => {
            harness.advanceTimeMs(65_000); // expire token mid-journey
            return steps[2]!.execute();
          },
        },
      ]);

      assert.equal(partialRun.completed, false);
      assert.equal(partialRun.pausedAtStepId, "step_3_expire_and_create_second_draft");
      assert.equal(partialRun.checkpoint.lastError?.httpStatus, 401);
      assert.equal(partialRun.checkpoint.lastError?.errorCode, "TOKEN_EXPIRED");
      assert.deepEqual(partialRun.checkpoint.completedSteps, [
        "step_1_review_today",
        "step_2_create_first_draft",
      ]);
      assert.equal(harness.db.getMetrics().invoicesCreated, 1);

      // Upstream ERP 401 on MCP App renders expired recovery state cleanly
      harness.refreshSession(60_000);
      harness.db.injectNextUpstream401(1);
      const expiredAppRes = await harness.callTool("review_invoices", { locale: "en" });
      assert.equal((expiredAppRes.structuredContent as { state: string }).state, "expired");
      assert.equal(
        (expiredAppRes.structuredContent as { error?: { code: string } }).error?.code,
        "expired",
      );

      // Resume after re-auth: step 1 & step 2 are skipped (never repeated!), step 3 finishes cleanly
      const resumed = await harness.runResumableJourney(checkpoint, steps);
      assert.equal(resumed.completed, true);
      assert.equal(resumed.pausedAtStepId, null);
      assert.deepEqual(resumed.skippedAlreadyCompleted, [
        "step_1_review_today",
        "step_2_create_first_draft",
      ]);
      assert.deepEqual(resumed.executedInThisRun, ["step_3_expire_and_create_second_draft"]);
      assert.equal(harness.db.getMetrics().invoicesCreated, 2);
    } finally {
      await harness.close();
    }
  });

  test("Dynamic UI widgetState selection changes & callTool across all 5 MCP Apps and 3 host profiles (incl. live VM shell)", async () => {
    const sharedDb = new StatefulErpDatabase(buildBaselineSeed());
    const chatgpt = await StatefulErpWorkerQaHarness.create({ hostProfile: "chatgpt", db: sharedDb });
    const claude = await StatefulErpWorkerQaHarness.create({ hostProfile: "claude", db: sharedDb });
    const codex = await StatefulErpWorkerQaHarness.create({
      hostProfile: "codex_cli",
      surfaceMode: "mcp_apps_full",
      db: sharedDb,
    });

    try {
      // 1. Exercise widgetState controller across all 5 MCP Apps on Claude (all 5) and ChatGPT (4 OpenAI-safe) and Codex CLI (text-only)
      const allFiveApps = [
        "review_today",
        "review_monthly_billing",
        "review_invoices",
        "review_expenses",
        "review_reconciliation",
      ] as const;

      for (const appName of allFiveApps) {
        const claudeCtrl = claude.createWidgetController(appName, "en");
        assert.equal(claudeCtrl.windowOpenAi, undefined, "Claude SEP-1865 must NOT expose window.openai");

        const codexCtrl = codex.createWidgetController(appName, "en");
        assert.equal(codexCtrl.windowOpenAi, undefined, "Codex CLI must NOT expose window.openai");

        // Initial unfiltered callTool
        const initialClaude = await claudeCtrl.invokeSelectionCall();
        const initialCodex = await codexCtrl.invokeSelectionCall();
        assert.notEqual(initialClaude.result.isError, true);
        assert.notEqual(initialCodex.result.isError, true);
        assert.ok(initialClaude.selectedRows.length >= 1, `${appName} expected >=1 rows`);
        assert.equal(initialClaude.selectedRows.length, initialCodex.selectedRows.length);

        // Add row IDs, then remove one ID and apply search filter
        const firstId = String(initialClaude.selectedRows[0]!.id);
        claudeCtrl.addSelectedRowIds([firstId, "non_existent_row"]);
        claudeCtrl.removeSelectedRowIds(["non_existent_row"]);
        const narrowedClaude = await claudeCtrl.invokeSelectionCall();
        assert.deepEqual(
          narrowedClaude.selectedRows.map((r) => r.id),
          [firstId],
        );

        // On ChatGPT (all except review_reconciliation), verify window.openai widgetState persistence + callTool
        if (appName !== "review_reconciliation") {
          const gptCtrl = chatgpt.createWidgetController(appName, "es");
          assert.ok(gptCtrl.windowOpenAi, "ChatGPT profile must expose window.openai");
          gptCtrl.addSelectedRowIds([firstId]);
          assert.deepEqual(gptCtrl.windowOpenAi!.widgetState.privateContent.checkedIds, [firstId]);
          gptCtrl.removeSelectedRowIds([firstId]);
          assert.deepEqual(gptCtrl.windowOpenAi!.widgetState.privateContent.checkedIds, []);

          if (appName === "review_invoices") {
            gptCtrl.setStatusFilter("overdue");
            const overdueRes = await gptCtrl.invokeSelectionCall();
            assert.ok(overdueRes.selectedRows.length >= 1);
            for (const row of overdueRes.selectedRows) {
              assert.equal(row.status, "overdue");
            }
          }
          if (appName === "review_expenses") {
            gptCtrl.setClientFilter("duplicates");
            const dupRes = await gptCtrl.invokeSelectionCall();
            assert.equal(dupRes.selectedRows.length, 2);
          }
          if (appName === "review_monthly_billing") {
            gptCtrl.setClientFilter("accepted_quote");
            const quoteRows = await gptCtrl.invokeSelectionCall({ targetMonth: "2026-12" });
            assert.equal(quoteRows.selectedRows.length, 2);
          }
          if (appName === "review_today") {
            gptCtrl.setSearchFilter("Acme");
            const acmeToday = await gptCtrl.invokeSelectionCall();
            assert.ok(acmeToday.selectedRows.length >= 1);
          }
        }
      }

      // 2. Mount real HTML5 shells inside node:vm for ChatGPT (with window.openai) and Claude (without window.openai)
      const persistedGptStates: QaWidgetStatePayload[] = [];
      const invHtmlGpt = (await chatgpt.readUiResource(INVOICE_REVIEW_RESOURCE_URI)).html;
      const vmGpt = mountLiveHtmlShellInVm(invHtmlGpt, chatgpt, {
        widgetState: {
          modelContent: "",
          privateContent: { locale: "es", q: "Acme", checkedIds: ["inv_nov_acme"] },
        },
        setWidgetState: (next) => {
          persistedGptStates.push(next);
        },
      });
      const gptInit = vmGpt.posted.find((m) => m.method === "ui/initialize")!;
      vmGpt.dispatchMsg({ jsonrpc: "2.0", id: gptInit.id, result: { hostContext: { theme: "light" } } });
      await new Promise((r) => setTimeout(r, 15));

      const initialInvCall = await chatgpt.callTool("review_invoices", { locale: "es" });
      vmGpt.dispatchMsg({
        jsonrpc: "2.0",
        method: "ui/notifications/tool-result",
        params: { structuredContent: initialInvCall.structuredContent },
      });

      // Only Acme row matches hydrated q="Acme"; toggle checkbox off then back on and click filter pill "overdue" -> triggers live tools/call
      const gptBoxes = vmGpt.getEl("table-region").querySelectorAll("input.row-check[data-check-index]");
      assert.equal(gptBoxes.length, 3, "Hydrated q='Acme' filters to the 3 Acme invoices");
      assert.equal(gptBoxes[0]!.checked, true, "Hydrated widgetState checkedIds must check inv_nov_acme");
      gptBoxes[0]!.checked = false;
      gptBoxes[0]!.dispatch("change");
      assert.deepEqual(
        Array.from(persistedGptStates.at(-1)?.privateContent.checkedIds ?? []),
        [],
      );

      gptBoxes[0]!.checked = true;
      gptBoxes[0]!.dispatch("change");
      assert.deepEqual(
        Array.from(persistedGptStates.at(-1)?.privateContent.checkedIds ?? []),
        ["inv_nov_acme"],
      );

      // Clear search filter and click overdue pill -> routes real tools/call to ChatGPT McpServer
      vmGpt.getEl("search-input").value = "";
      vmGpt.getEl("search-input").dispatch("input");
      const overduePill = vmGpt
        .getEl("filter-bar")
        .querySelectorAll(".filter-pill")
        .find((p) => p.attrs["data-status"] === "overdue")!;
      overduePill.dispatch("click");
      await new Promise((r) => setTimeout(r, 25));
      assert.ok(
        vmGpt.posted.some(
          (m) =>
            m.method === "tools/call"
            && (m.params as { name?: string; arguments?: { status?: string } }).name === "review_invoices"
            && (m.params as { arguments?: { status?: string } }).arguments?.status === "overdue",
        ),
        "Clicking overdue pill must invoke live review_invoices tools/call with status=overdue",
      );

      // Claude SEP-1865 without window.openai mounting reconciliation-review, today-summary, expense-review, monthly-billing-review
      for (const [uri, toolName] of [
        [RECONCILIATION_REVIEW_RESOURCE_URI, "review_reconciliation"],
        [TODAY_SUMMARY_RESOURCE_URI, "review_today"],
        [EXPENSE_REVIEW_RESOURCE_URI, "review_expenses"],
        [MONTHLY_BILLING_REVIEW_RESOURCE_URI, "review_monthly_billing"],
      ] as const) {
        const html = (await claude.readUiResource(uri)).html;
        const vmClaude = mountLiveHtmlShellInVm(html, claude);
        assert.equal("openai" in vmClaude.win, false, "Claude SEP-1865 host must not define window.openai");
        const init = vmClaude.posted.find((m) => m.method === "ui/initialize")!;
        vmClaude.dispatchMsg({ jsonrpc: "2.0", id: init.id, result: {} });
        await new Promise((r) => setTimeout(r, 15));

        const initial = await claude.callTool(toolName, {
          locale: "en",
          ...(toolName === "review_monthly_billing" ? { targetMonth: "2026-12" } : {}),
        });
        vmClaude.dispatchMsg({
          jsonrpc: "2.0",
          method: "ui/notifications/tool-result",
          params: { structuredContent: initial.structuredContent },
        });
        const boxes = vmClaude.getEl("table-region").querySelectorAll("input.row-check[data-check-index]");
        assert.ok(boxes.length >= 1, `${toolName} rendered rows on Claude SEP-1865`);
        boxes[0]!.checked = true;
        boxes[0]!.dispatch("change");
        vmClaude.getEl("btn-attach").dispatch("click");
        const attachCall = vmClaude.posted.filter((m) => m.method === "ui/update-model-context").at(-1);
        assert.ok(attachCall, `${toolName} emitted ui/update-model-context on Claude`);

        vmClaude.getEl("btn-refresh").dispatch("click");
        await new Promise((r) => setTimeout(r, 25));
        assert.ok(
          vmClaude.posted.some(
            (m) => m.method === "tools/call" && (m.params as { name?: string }).name === toolName,
          ),
          `${toolName} #btn-refresh dispatched live tools/call on Claude`,
        );
      }

      assert.equal(sharedDb.getMetrics().invoicesCreated, 0, "Dynamic UI interactions must execute 0 writes");
    } finally {
      await Promise.all([chatgpt.close(), claude.close(), codex.close()]);
    }
  });

  test("SEP-2350 Authorization: read-first permits reads/MCP Apps, rejects writes with 403 insufficient_scope + step-up hint, and succeeds after manage upgrade", async () => {
    for (const hostProfile of ["chatgpt", "claude", "codex_cli"] as const satisfies readonly QaHostProfile[]) {
      const harness = await StatefulErpWorkerQaHarness.create({
        hostProfile,
        seed: buildBaselineSeed(),
        initialScopes: [...FRIHET_READ_FIRST_SCOPES], // openid, email, frihet:workspace.read
      });
      try {
        // Read tools and MCP App previews succeed with read-first token
        const readList = await harness.callTool("list_invoices", { limit: 5 });
        assert.notEqual(readList.isError, true, firstText(readList));
        const appPreview = await harness.callTool("review_today", { locale: "en" });
        assert.notEqual(appPreview.isError, true, firstText(appPreview));

        // Write tools fail closed with HTTP 403 insufficient_scope and challenge frihet:workspace.manage
        const deniedInvoice = await harness.callTool("create_invoice", {
          clientId: "cli_acme",
          taxRate: 7,
          irpfRate: 7,
          items: [{ description: "Blocked Write", quantity: 1, unitPrice: 2000 }],
          confirm: true,
        });
        assert.equal(deniedInvoice.isError, true);
        const deniedMeta = deniedInvoice._meta as Record<string, unknown>;
        assert.equal(deniedMeta["io.frihet/httpStatus"], 403);
        assert.equal(deniedMeta["io.frihet/errorCode"], "insufficient_scope");
        assert.equal(deniedMeta["io.frihet/requiredScope"], FRIHET_WRITE_STEP_UP_SCOPE);
        assert.equal(deniedMeta["io.frihet/challengeScope"], FRIHET_WRITE_STEP_UP_SCOPE);
        assert.match(String(deniedMeta["io.frihet/wwwAuthenticate"]), /error="insufficient_scope"/u);
        assert.match(String(deniedMeta["io.frihet/wwwAuthenticate"]), /scope="frihet:workspace\.manage"/u);
        assert.deepEqual(deniedMeta["io.frihet/clientAccumulatedScopes"], [
          "openid",
          "email",
          FRIHET_READ_FIRST_SCOPE,
          FRIHET_WRITE_STEP_UP_SCOPE,
        ]);
        assert.equal(harness.db.getMetrics().invoicesCreated, 0);

        // Step-up scope upgrade to frihet:workspace.manage completes write end-to-end
        harness.stepUpScopes([FRIHET_WRITE_STEP_UP_SCOPE]);
        const allowedInvoice = await harness.callTool("create_invoice", {
          clientId: "cli_acme",
          taxRate: 7,
          irpfRate: 7,
          items: [{ description: "Authorized Write", quantity: 1, unitPrice: 2000 }],
          confirm: true,
        });
        assert.notEqual(allowedInvoice.isError, true, firstText(allowedInvoice));
        assert.equal(harness.db.getMetrics().invoicesCreated, 1);

        // Demo session containment check
        harness.setDemoSession(true);
        const demoRead = await harness.callTool("review_invoices", { locale: "es" });
        assert.notEqual(demoRead.isError, true);
        const demoWriteBlocked = await harness.callTool("create_expense", {
          description: "Demo blocked",
          amount: 10,
          taxDeductible: true,
          confirm: true,
        });
        assert.equal(demoWriteBlocked.isError, true);
        assert.equal(
          (demoWriteBlocked._meta as Record<string, unknown>)["io.frihet/errorCode"],
          "DEMO_READ_ONLY_SIGNUP_REQUIRED",
        );
      } finally {
        await harness.close();
      }
    }
  });

  test("Exact Fiscal Integrity (IGIC/IVA + IRPF, suppressed IRPF never zeroed) & Multi-Currency Isolation (EUR vs USD vs GBP)", async () => {
    const harness = await StatefulErpWorkerQaHarness.create({
      hostProfile: "chatgpt",
      seed: buildBaselineSeed(),
      initialScopes: [...FRIHET_READ_FIRST_SCOPES, FRIHET_WRITE_STEP_UP_SCOPE],
    });
    try {
      // 1. 2000 + 7% IGIC (140) - 7% IRPF (-140) = 2000.00 EUR net payable
      const igicIrpfInv = await harness.callTool("create_invoice", {
        clientId: "cli_acme",
        seriesId: "ser_main",
        issueDate: "2026-12-15",
        taxRate: 7,
        irpfRate: 7,
        items: [{ description: "Canarias Advisory", quantity: 1, unitPrice: 2000 }],
        confirm: true,
      });
      assert.notEqual(igicIrpfInv.isError, true, firstText(igicIrpfInv));
      const invSc = igicIrpfInv.structuredContent as {
        id: string;
        total: number;
        fiscalBreakdown: {
          subtotal: number;
          indirectTaxRate: number;
          indirectTaxAmount: number;
          withholdingRatePct: number;
          withholdingAmount: number;
          withholdingStatus: string;
          netTotal: number;
        };
      };
      assert.equal(invSc.total, 2000);
      assert.equal(invSc.fiscalBreakdown.subtotal, 2000);
      assert.equal(invSc.fiscalBreakdown.indirectTaxRate, 7);
      assert.equal(invSc.fiscalBreakdown.indirectTaxAmount, 140);
      assert.equal(invSc.fiscalBreakdown.withholdingRatePct, 7);
      assert.equal(invSc.fiscalBreakdown.withholdingAmount, 140);
      assert.equal(invSc.fiscalBreakdown.withholdingStatus, "applied");
      assert.equal(invSc.fiscalBreakdown.netTotal, 2000);
      const storedErpInv = harness.db.invoices.get(invSc.id)!;
      assert.equal(storedErpInv.subtotal, 2000);
      assert.equal(storedErpInv.taxAmount, 140);
      assert.equal(storedErpInv.irpfAmount, 140);
      assert.equal(storedErpInv.total, 2000);

      // 2. Suppressed/missing IRPF must NEVER silently collapse to 0
      const partialMissingIrpf = computeAuthoritativeDocumentBreakdown(
        {
          currency: "EUR",
          items: [{ description: "Advisory", quantity: 1, unitPrice: 2000, taxRate: 7 }],
        },
        { defaultCurrency: "EUR", isPartialProjection: true },
      );
      assert.equal(partialMissingIrpf.withholdingStatus, "unknown");
      assert.equal(partialMissingIrpf.irpfRate, null);
      assert.equal(partialMissingIrpf.irpfAmount, null);
      assert.equal(partialMissingIrpf.netTotal, null);
      assert.equal(partialMissingIrpf.provenance, "unavailable");

      // In review_invoices detail for inv_suppressed_irpf (stored total=2000 with subtotal=2000 & tax=140 -> omitted IRPF),
      // IRPF field reports "Unavailable" / "No disponible", never "0.00 EUR"
      const suppressedDetailRes = await harness.callTool("review_invoices", {
        invoiceId: "inv_suppressed_irpf",
        locale: "en",
      });
      assert.notEqual(suppressedDetailRes.isError, true, firstText(suppressedDetailRes));
      const detail = (suppressedDetailRes.structuredContent as {
        data: { detail: { fields: Array<{ label: string; value: string }> } | null };
      }).data.detail!;
      const irpfField = detail.fields.find((f) => f.label.includes("IRPF"));
      assert.ok(irpfField, "Expected IRPF detail field");
      assert.equal(irpfField.value, "Unavailable");

      // 3. Multi-currency isolation: EUR vs USD vs GBP never summed into a single combined figure
      const multiCurrReview = await harness.callTool("review_invoices", { locale: "en", limit: 10 });
      assert.notEqual(multiCurrReview.isError, true, firstText(multiCurrReview));
      const mcData = (multiCurrReview.structuredContent as {
        data: {
          totalsByCurrency: Record<string, { amount: number; currency: string; documentCount: number }>;
          unpaidByCurrency: Record<string, { amount: number; currency: string; documentCount: number }>;
        };
      }).data;

      assert.deepEqual(Object.keys(mcData.totalsByCurrency).sort(), ["EUR", "GBP", "USD"]);
      assert.equal(mcData.totalsByCurrency.USD?.amount, 1500);
      assert.equal(mcData.totalsByCurrency.GBP?.amount, 900);
      assert.equal(mcData.totalsByCurrency.EUR?.currency, "EUR");
      // Ensure EUR bucket equals exact sum of EUR invoices (2000*4 = 8000) and does NOT absorb USD (1500) or GBP (900)
      assert.equal(mcData.totalsByCurrency.EUR?.amount, 10000);
      assert.equal(mcData.totalsByCurrency.EUR?.documentCount, 5);
    } finally {
      await harness.close();
    }
  });
});
