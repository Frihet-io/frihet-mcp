/**
 * OpenAI Connector v8 / Package 1.0.5 Epic Megasprint tests.
 */

import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

import { FrihetApiError } from "../client.js";
import type { IFrihetClient } from "../client-interface.js";
import { MCP_APP_LOCALES } from "../mcp-apps/view-model.js";
import { OPENAI_ALLOWED_TOOL_COUNT } from "../openai-profile.js";
import { OPENAI_V7_ALLOWED_TOOL_COUNT } from "../openai-v7/openai-v7-profile.js";
import { OPENAI_V8_ALLOWED_TOOL_COUNT } from "../openai-v8/openai-v8-profile.js";
import { SENSITIVE_FIELD_NAMES } from "../redaction.js";
import { localMcpSurfaceComposition, registerMcpSurface } from "../server-composition.js";

function makeV8MockClient(overrides: Partial<IFrihetClient> = {}): IFrihetClient {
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

async function connectV8Server(
  api: IFrihetClient,
  mode: "v6" | "v7" | "v8",
  capabilities: Record<string, unknown> = {},
  clientName = "ChatGPT",
) {
  const server = new McpServer({ name: `openai-${mode}-test`, version: "1.0.5" });
  registerMcpSurface(
    server,
    api,
    localMcpSurfaceComposition(true, false, false, false, false, {
      ...(mode === "v7" ? { openaiCandidateV7: true } : {}),
      ...(mode === "v8" ? { openaiCandidateV8: true } : {}),
    }),
  );
  const client = new Client({ name: clientName, version: "1.0.5" }, { capabilities });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(st), client.connect(ct)]);
  return {
    client,
    close: () => Promise.allSettled([client.close(), server.close()]),
  };
}

function firstText(res: unknown): string {
  const obj = typeof res === "object" && res !== null ? (res as { content?: unknown }) : undefined;
  const arr = Array.isArray(obj?.content) ? obj.content : [];
  const block = arr[0] as { text?: unknown } | undefined;
  return typeof block?.text === "string" ? block.text : "";
}

function collectJsonSchemaKeys(schema: unknown, acc: Set<string> = new Set()): Set<string> {
  if (!schema || typeof schema !== "object") return acc;
  if (Array.isArray(schema)) {
    for (const item of schema) collectJsonSchemaKeys(item, acc);
    return acc;
  }
  const obj = schema as Record<string, unknown>;
  if (obj.properties && typeof obj.properties === "object") {
    for (const [key, val] of Object.entries(obj.properties as Record<string, unknown>)) {
      acc.add(key);
      collectJsonSchemaKeys(val, acc);
    }
  }
  if (obj.items) collectJsonSchemaKeys(obj.items, acc);
  if (obj.additionalProperties && typeof obj.additionalProperties === "object") {
    collectJsonSchemaKeys(obj.additionalProperties, acc);
  }
  for (const composite of ["anyOf", "oneOf", "allOf"]) {
    if (obj[composite]) collectJsonSchemaKeys(obj[composite], acc);
  }
  return acc;
}

describe("OpenAI Connector v8 / 1.0.5 Epic Megasprint", () => {
  test("exposes 52 tools & 4 OpenAI-safe ui:// resources in v8 without drifting v6 (33) or v7 (37)", async () => {
    const v6Conn = await connectV8Server(makeV8MockClient(), "v6");
    const v7Conn = await connectV8Server(makeV8MockClient(), "v7");
    const v8Conn = await connectV8Server(makeV8MockClient(), "v8");
    try {
      const v6Tools = await v6Conn.client.listTools();
      assert.equal(v6Tools.tools.length, OPENAI_ALLOWED_TOOL_COUNT);
      await assert.rejects(
        () => v6Conn.client.listResources(),
        (err: unknown) => err instanceof Error && err.message.includes("-32601"),
      );

      const v7Tools = await v7Conn.client.listTools();
      assert.equal(v7Tools.tools.length, OPENAI_V7_ALLOWED_TOOL_COUNT);
      await assert.rejects(
        () => v7Conn.client.listResources(),
        (err: unknown) => err instanceof Error && err.message.includes("-32601"),
      );

      const v8Tools = await v8Conn.client.listTools();
      const v8Res = await v8Conn.client.listResources();
      assert.equal(v8Tools.tools.length, OPENAI_V8_ALLOWED_TOOL_COUNT);

      const uris = v8Res.resources.map((r) => r.uri).sort();
      assert.deepEqual(uris, [
        "ui://frihet/expense-review.html",
        "ui://frihet/invoice-review.html",
        "ui://frihet/monthly-billing-review.html",
        "ui://frihet/today-summary.html",
      ]);
      assert.equal(uris.includes("ui://frihet/reconciliation-review.html"), false);
      assert.equal(v8Tools.tools.some((t) => t.name === "review_reconciliation"), false);

      for (const uiTool of ["review_today", "review_invoices", "review_expenses", "review_monthly_billing"]) {
        const descriptor = v8Tools.tools.find((t) => t.name === uiTool);
        assert.ok(descriptor, `${uiTool} must be exposed in v8`);
        const meta = descriptor._meta as { ui?: { resourceUri?: string } } | undefined;
        assert.ok(meta?.ui?.resourceUri?.startsWith("ui://frihet/"), `${uiTool} must keep _meta.ui.resourceUri`);
        assert.ok(descriptor.outputSchema, `${uiTool} must expose a closed outputSchema in v8`);
      }

      const restricted = [
        ...SENSITIVE_FIELD_NAMES,
        "_demo",
        "_demoNotice",
        "createdAt",
        "updatedAt",
        "cancelledVia",
      ];
      for (const tool of v8Tools.tools) {
        assert.ok(tool.outputSchema, `${tool.name} missing outputSchema in v8`);
        const keys = collectJsonSchemaKeys(tool.outputSchema);
        for (const bad of restricted) {
          assert.equal(keys.has(bad), false, `${tool.name} outputSchema must omit restricted key "${bad}"`);
        }
      }

      assert.throws(
        () =>
          registerMcpSurface(
            new McpServer({ name: "invalid", version: "1.0.5" }),
            makeV8MockClient(),
            localMcpSurfaceComposition(false, false, false, false, false, { openaiCandidateV8: true }),
          ),
        /FRIHET_OPENAI_MODE=true/,
      );
    } finally {
      await Promise.all([v6Conn.close(), v7Conn.close(), v8Conn.close()]);
    }
  });

  test("v8 MCP Apps preserve compact fallback text, pass schema projection, and support all 17 UI locales", async () => {
    const api = makeV8MockClient({
      getBusinessContext: async () => ({ business: { name: "Atelier Nordic", currency: "EUR" }, defaults: {}, plan: {} }),
      listInvoices: async () => ({
        data: [
          {
            id: "inv_1",
            documentNumber: "FAC-2026-01",
            clientName: "Acme Studio",
            status: "overdue",
            issueDate: "2026-11-01",
            dueDate: "2026-11-15",
            total: 1210,
            currency: "EUR",
          },
        ],
        total: 1,
        limit: 10,
        offset: 0,
      }),
      listExpenses: async () => ({
        data: [
          {
            id: "exp_1",
            description: "Cloud compute",
            amount: 48.5,
            date: "2026-12-01",
            vendor: "Nordic Cloud",
            category: "software",
            taxDeductible: true,
          },
        ],
        total: 1,
        limit: 10,
        offset: 0,
      }),
      listQuotes: async () => ({ data: [], total: 0, limit: 10, offset: 0 }),
    });

    const conn = await connectV8Server(
      api,
      "v8",
      { extensions: { "io.modelcontextprotocol/ui": { mimeTypes: ["text/html;profile=mcp-app"] } } },
      "ChatGPT",
    );
    try {
      for (const [toolName, args] of [
        ["review_today", { locale: "ja" }],
        ["review_invoices", { locale: "sv" }],
        ["review_expenses", { locale: "es" }],
        ["review_monthly_billing", { targetMonth: "2026-12", locale: "fr" }],
      ] as const) {
        const res = await conn.client.callTool({ name: toolName, arguments: { ...args } });
        assert.notEqual(res.isError, true, `${toolName} failed: ${firstText(res)}`);
        const txt = firstText(res);
        assert.doesNotMatch(txt, /^Frihet returned the reviewed /);
        const structured = res.structuredContent as Record<string, unknown>;
        assert.equal(structured.locale, args.locale);
        assert.equal(structured._adapter, "chatgpt-bounded");
      }

      const resources = await conn.client.listResources();
      for (const r of resources.resources) {
        const read = await conn.client.readResource({ uri: r.uri });
        const html = (read.contents[0] as { text?: string })?.text ?? "";
        assert.ok(Buffer.byteLength(html, "utf8") < 50_000, `${r.uri} exceeded 50KB html limit`);
        assert.match(html, /id="btn-followup"/);
        assert.match(html, /ui\/message/);
        for (const loc of MCP_APP_LOCALES) {
          assert.ok(html.includes(`"${loc}"`) || html.includes(`${loc}:`), `${r.uri} missing locale ${loc}`);
        }
      }
    } finally {
      await conn.close();
    }
  });

  test("prepare_monthly_billing_plan detects billed clients, tax variations, and never mutates", async () => {
    let createdCount = 0;
    const api = makeV8MockClient({
      getBusinessContext: async () => ({ business: { name: "Studio", currency: "EUR" }, defaults: {}, plan: {} }),
      listInvoices: async () => ({
        data: [
          {
            id: "inv_nov_acme",
            documentNumber: "F-101",
            clientId: "cli_acme",
            clientName: "Acme Corp",
            status: "sent",
            issueDate: "2026-11-05",
            currency: "EUR",
            taxRate: 21,
            irpfRate: 15,
            items: [{ description: "Monthly retainer", quantity: 1, unitPrice: 1000 }],
          },
          {
            id: "inv_oct_beta",
            documentNumber: "F-099",
            clientId: "cli_beta",
            clientName: "Beta Lab",
            status: "paid",
            issueDate: "2026-10-10",
            currency: "EUR",
            taxRate: 21,
            items: [{ description: "Support", quantity: 1, unitPrice: 500 }],
          },
          {
            id: "inv_nov_beta",
            documentNumber: "F-105",
            clientId: "cli_beta",
            clientName: "Beta Lab",
            status: "sent",
            issueDate: "2026-11-10",
            currency: "EUR",
            taxRate: 7,
            items: [{ description: "Support", quantity: 1, unitPrice: 500 }],
          },
          {
            id: "inv_dec_beta",
            documentNumber: "F-112",
            clientId: "cli_beta",
            clientName: "Beta Lab",
            status: "draft",
            issueDate: "2026-12-02",
            currency: "EUR",
          },
        ],
        total: 4,
        limit: 100,
        offset: 0,
      }),
      createInvoice: async () => {
        createdCount++;
        return {};
      },
    });

    const conn = await connectV8Server(api, "v8");
    try {
      const res = await conn.client.callTool({
        name: "prepare_monthly_billing_plan",
        arguments: { targetMonth: "2026-12", lookbackMonths: 2 },
      });
      assert.notEqual(res.isError, true);
      const sc = res.structuredContent as {
        mutationsExecuted: number;
        candidateCount: number;
        readyToDraftCount: number;
        candidates: Array<{
          clientId: string | null;
          sourceInvoiceNumber: string | null;
          alreadyBilledInTargetMonth: boolean;
          existingTargetInvoices: Array<{ id: string; invoiceNumber: string | null; status: string }>;
          taxConsistency: string;
          recommendedIdempotencyKey: string;
          fiscalBreakdown: { netTotal: number | null; withholdingStatus: string };
        }>;
      };
      assert.equal(createdCount, 0);
      assert.equal(sc.mutationsExecuted, 0);
      assert.equal(sc.candidateCount, 2);
      assert.equal(sc.readyToDraftCount, 1);

      const acme = sc.candidates.find((c) => c.clientId === "cli_acme")!;
      assert.equal(acme.alreadyBilledInTargetMonth, false);
      assert.equal(acme.sourceInvoiceNumber, "F-101");
      assert.equal(acme.taxConsistency, "consistent");
      assert.equal(acme.fiscalBreakdown.netTotal, 1060);
      assert.equal(acme.fiscalBreakdown.withholdingStatus, "applied");
      assert.equal(acme.recommendedIdempotencyKey, "monthly-2026-12-cli_acme");

      const beta = sc.candidates.find((c) => c.clientId === "cli_beta")!;
      assert.equal(beta.alreadyBilledInTargetMonth, true);
      assert.equal(beta.existingTargetInvoices[0]?.invoiceNumber, "F-112");
      assert.equal(beta.taxConsistency, "varies_requires_user_choice");
    } finally {
      await conn.close();
    }
  });

  test("update_draft_invoice enforces confirm, atomic ifStatus=draft CAS, strips PII/timestamps, and surfaces 409 conflict", async () => {
    const patchCalls: Array<{ id: string; body: Record<string, unknown> }> = [];
    let shouldConflict = false;
    const api = makeV8MockClient({
      updateInvoice: async (id, body) => {
        patchCalls.push({ id, body });
        if (shouldConflict) {
          throw new FrihetApiError(409, "INVOICE_STATUS_PRECONDITION_FAILED", "Only drafts can be edited");
        }
        return {
          id,
          documentNumber: "F-DRAFT-12",
          clientId: "cli_1",
          clientName: "Acme",
          status: "draft",
          items: body.items ?? [{ description: "Advisory", quantity: 1, unitPrice: 2000 }],
          taxRate: 7,
          irpfRate: 7,
          notes: body.notes ?? "PO-42",
          createdAt: "2026-12-01T00:00:00Z",
          updatedAt: "2026-12-15T00:00:00Z",
          clientTaxId: "B12345678",
        };
      },
    });

    const conn = await connectV8Server(api, "v8");
    try {
      const noConfirm = await conn.client.callTool({
        name: "update_draft_invoice",
        arguments: { id: "inv_d1", notes: "PO-42", confirm: false } as Record<string, unknown>,
      });
      assert.equal(noConfirm.isError, true);
      assert.match(firstText(noConfirm), /confirm|expected true|-32602/i);
      assert.equal(patchCalls.length, 0);

      const emptyPatch = await conn.client.callTool({
        name: "update_draft_invoice",
        arguments: { id: "inv_d1", confirm: true },
      });
      assert.equal(emptyPatch.isError, true);
      assert.equal(patchCalls.length, 0);

      const ok = await conn.client.callTool({
        name: "update_draft_invoice",
        arguments: {
          id: "inv_d1",
          ifUpdatedAt: "2026-12-01T00:00:00Z",
          notes: "Updated note",
          confirm: true,
        },
      });
      assert.notEqual(ok.isError, true, firstText(ok));
      assert.equal(patchCalls[0]?.body.ifStatus, "draft");
      assert.equal(patchCalls[0]?.body.status, "draft");
      assert.equal(patchCalls[0]?.body.ifUpdatedAt, "2026-12-01T00:00:00Z");
      const sc = ok.structuredContent as Record<string, unknown>;
      assert.equal(sc.invoiceNumber, "F-DRAFT-12");
      assert.equal("documentNumber" in sc, false);
      assert.equal(sc.appUrl, "https://app.frihet.io/invoices/inv_d1");
      assert.equal((sc.fiscalBreakdown as { netTotal: number }).netTotal, 2000);
      assert.equal("createdAt" in sc, false);
      assert.equal("updatedAt" in sc, false);
      assert.equal("clientTaxId" in sc, false);

      shouldConflict = true;
      const conflict = await conn.client.callTool({
        name: "update_draft_invoice",
        arguments: { id: "inv_d1", notes: "Late edit", confirm: true },
      });
      assert.equal(conflict.isError, true);
      assert.match(firstText(conflict), /HTTP 409 conflict/i);
      assert.doesNotMatch(firstText(conflict), /Only drafts can be edited/);
      assert.match(firstText(conflict), /get_invoice\('inv_d1'\)/);
      assert.equal((conflict._meta as Record<string, unknown>)?.["io.frihet/conflict"], true);
      assert.equal((conflict._meta as Record<string, unknown>)?.["io.frihet/retryable"], false);
    } finally {
      await conn.close();
    }
  });

  test("convert_quote_to_draft_invoice and clone_invoice_to_draft enforce confirm, forbid item fabrication, and attach appUrl", async () => {
    const createCalls: Array<{ payload: Record<string, unknown>; idempotencyKey?: string }> = [];
    const api = makeV8MockClient({
      getQuote: async (id) =>
        id === "q_empty"
          ? { id, clientId: "cli_1", clientName: "Acme", items: [] }
          : {
              id,
              clientId: "cli_1",
              clientName: "Acme",
              currency: "EUR",
              taxRate: 21,
              irpfRate: 15,
              items: [{ description: "Design sprint", quantity: 2, unitPrice: 500 }],
              notes: "From quote",
            },
      getInvoice: async (id) => ({
        id,
        clientId: "cli_2",
        clientName: "Nordic",
        seriesId: "SER-2026",
        currency: "EUR",
        taxRate: 21,
        items: [{ description: "Retainer", quantity: 1, unitPrice: 1200 }],
      }),
      createInvoice: async (payload, idempotencyKey) => {
        createCalls.push({ payload, idempotencyKey });
        return {
          id: `inv_new_${createCalls.length}`,
          documentNumber: `F-2026-${createCalls.length}`,
          status: "draft",
          ...payload,
        };
      },
    });

    const conn = await connectV8Server(api, "v8");
    try {
      const noConfQ = await conn.client.callTool({
        name: "convert_quote_to_draft_invoice",
        arguments: { quoteId: "q_1" } as Record<string, unknown>,
      });
      assert.equal(noConfQ.isError, true);

      const emptyQ = await conn.client.callTool({
        name: "convert_quote_to_draft_invoice",
        arguments: { quoteId: "q_empty", confirm: true },
      });
      assert.equal(emptyQ.isError, true);
      assert.match(firstText(emptyQ), /refusing to fabricate/i);
      assert.equal(createCalls.length, 0);

      const convOk = await conn.client.callTool({
        name: "convert_quote_to_draft_invoice",
        arguments: { quoteId: "q_1", issueDate: "2026-12-15", idempotencyKey: "q2d_custom_01", confirm: true },
      });
      assert.notEqual(convOk.isError, true);
      assert.equal(createCalls[0]?.idempotencyKey, "q2d_custom_01");
      assert.equal(createCalls[0]?.payload.status, "draft");
      const convSc = convOk.structuredContent as Record<string, unknown>;
      assert.equal(convSc.sourceQuoteId, "q_1");
      assert.equal(convSc.invoiceNumber, "F-2026-1");
      assert.equal("documentNumber" in convSc, false);
      assert.equal(convSc.appUrl, "https://app.frihet.io/invoices/inv_new_1");
      assert.equal((convSc.fiscalBreakdown as { netTotal: number }).netTotal, 1060);

      const cloneOk = await conn.client.callTool({
        name: "clone_invoice_to_draft",
        arguments: { sourceInvoiceId: "inv_src_1", issueDate: "2026-12-16", confirm: true },
      });
      assert.notEqual(cloneOk.isError, true);
      assert.equal(createCalls[1]?.payload.seriesId, "SER-2026");
      const cloneSc = cloneOk.structuredContent as Record<string, unknown>;
      assert.equal(cloneSc.sourceInvoiceId, "inv_src_1");
      assert.equal(cloneSc.invoiceNumber, "F-2026-2");
      assert.equal("documentNumber" in cloneSc, false);
      assert.equal(cloneSc.appUrl, "https://app.frihet.io/invoices/inv_new_2");
      assert.equal((cloneSc.fiscalBreakdown as { netTotal: number }).netTotal, 1452);
    } finally {
      await conn.close();
    }
  });

  test("create_expense in v8 preserves vendorId, blocks +/-3d duplicates, rejects mismatched idempotencyKey, and replays identical retries", async () => {
    const expenseListQueries: Array<Record<string, unknown>> = [];
    const createdExpenses: Array<Record<string, unknown>> = [];
    const existingRows = [
      {
        id: "exp_existing_77",
        description: "Cloud hosting",
        amount: 49,
        date: "2026-12-10",
        vendorId: "ven_cloud",
        vendor: "Cloud Host",
        taxDeductible: true,
      },
    ];

    const api = makeV8MockClient({
      listExpenses: async (q) => {
        expenseListQueries.push((q ?? {}) as Record<string, unknown>);
        return { data: existingRows, total: existingRows.length, limit: 50, offset: 0 };
      },
      createExpense: async (payload) => {
        createdExpenses.push(payload);
        return {
          id: `exp_created_${createdExpenses.length}`,
          ...payload,
        };
      },
    });

    const conn = await connectV8Server(api, "v8");
    try {
      const blocked = await conn.client.callTool({
        name: "create_expense",
        arguments: {
          description: "Cloud hosting renewal",
          amount: 49,
          date: "2026-12-12",
          vendorId: "ven_cloud",
          taxDeductible: true,
          confirm: true,
        },
      });
      assert.equal(blocked.isError, true);
      assert.match(firstText(blocked), /Possible duplicate expense detected: existing expense exp_existing_77/);
      assert.equal(createdExpenses.length, 0);
      assert.equal(expenseListQueries[0]?.vendorId, "ven_cloud");
      assert.equal(expenseListQueries[0]?.from, "2026-12-09");
      assert.equal(expenseListQueries[0]?.to, "2026-12-15");

      const firstOk = await conn.client.callTool({
        name: "create_expense",
        arguments: {
          description: "Separate second charge",
          amount: 49,
          date: "2026-12-12",
          vendorId: "ven_cloud",
          taxDeductible: true,
          allowPossibleDuplicate: true,
          idempotencyKey: "exp_retry_key_001",
          confirm: true,
        },
      });
      assert.notEqual(firstOk.isError, true, firstText(firstOk));
      assert.equal(createdExpenses.length, 1);
      assert.equal(createdExpenses[0]?.vendorId, "ven_cloud");
      assert.equal((firstOk.structuredContent as Record<string, unknown>).appUrl, "https://app.frihet.io/expenses/exp_created_1");

      const replayOk = await conn.client.callTool({
        name: "create_expense",
        arguments: {
          description: "Separate second charge",
          amount: 49,
          date: "2026-12-12",
          vendorId: "ven_cloud",
          taxDeductible: true,
          allowPossibleDuplicate: true,
          idempotencyKey: "exp_retry_key_001",
          confirm: true,
        },
      });
      assert.notEqual(replayOk.isError, true);
      assert.equal(createdExpenses.length, 1, "Identical idempotencyKey retry must not invoke backend write twice");

      const mismatch = await conn.client.callTool({
        name: "create_expense",
        arguments: {
          description: "Different expense reusing same key",
          amount: 88,
          date: "2026-12-12",
          vendorId: "ven_cloud",
          taxDeductible: true,
          idempotencyKey: "exp_retry_key_001",
          confirm: true,
        },
      });
      assert.equal(mismatch.isError, true);
      assert.match(firstText(mismatch), /already used with different expense parameters/i);
      assert.equal(createdExpenses.length, 1);
    } finally {
      await conn.close();
    }
  });

  test("v8 1.0.5+ preserves seriesId on create_invoice, exposes list_series & period_close_status, and prevents double quote conversion", async () => {
    const createdInvoices: Array<Record<string, unknown>> = [];
    const api = makeV8MockClient({
      listSeries: async () => ({ data: [{ id: "ser_custom", name: "Advisory", pattern: "ADV-{N}", prefix: "ADV-", purpose: "ordinary", documentFamily: "complete" }] }),
      getCurrentPeriod: async () => ({ fiscalYear: "2026", fiscalYearStart: "01-01", status: "open", dateRange: { from: "2026-01-01", to: "2026-12-31" }, closing: null }),
      getQuote: async (id) => ({
        id,
        clientId: "cli_1",
        clientName: "Acme",
        status: "accepted",
        convertedInvoiceId: "inv_existing_99",
        items: [{ description: "Work", quantity: 1, unitPrice: 100 }],
      }),
      createInvoice: async (payload) => {
        createdInvoices.push(payload);
        return {
          id: "inv_ser_1",
          documentNumber: "ADV-1",
          clientName: "Acme",
          issueDate: "2026-12-15",
          dueDate: "2027-01-15",
          status: "draft",
          ...payload,
        };
      },
    });

    const conn = await connectV8Server(api, "v8");
    try {
      const series = await conn.client.callTool({ name: "list_series", arguments: {} });
      assert.notEqual(series.isError, true);

      const period = await conn.client.callTool({ name: "period_close_status", arguments: {} });
      assert.notEqual(period.isError, true);

      const inv = await conn.client.callTool({
        name: "create_invoice",
        arguments: {
          clientId: "cli_1",
          seriesId: "ser_custom",
          taxRate: 7,
          irpfRate: 7,
          items: [{ description: "Advisory", quantity: 1, unitPrice: 1000 }],
          confirm: true,
        },
      });
      assert.notEqual(inv.isError, true, firstText(inv));
      assert.equal(createdInvoices[0]?.seriesId, "ser_custom");

      const blockedDoubleConv = await conn.client.callTool({
        name: "convert_quote_to_draft_invoice",
        arguments: { quoteId: "q_already", confirm: true },
      });
      assert.equal(blockedDoubleConv.isError, true);
      assert.match(firstText(blockedDoubleConv), /already converted to invoice 'inv_existing_99'/i);
    } finally {
      await conn.close();
    }
  });
});
