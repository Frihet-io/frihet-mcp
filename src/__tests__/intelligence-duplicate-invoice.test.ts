/**
 * Regression test for duplicate_invoice (intelligence.ts).
 *
 * Bug: duplicate_invoice fetched the FULL raw stored invoice (getInvoice returns
 * the entire Firestore doc) and spread it into createInvoice, only blacklisting
 * 6 fields. The create endpoint validates against a Zod `.strict()` schema that
 * REJECTS unknown keys → HTTP 400, so any paid/sent/cancelled/e-invoiced invoice
 * failed to duplicate. Fix: allowlist-PICK only the writable create fields.
 *
 * This test asserts the body sent to createInvoice contains ONLY allowlisted
 * fields, including declared fiscal classification (no payments/verifactu/
 * documentNumber/total/…).
 */

import { test, describe } from "node:test";
import assert from "node:assert/strict";

interface ToolConfig {
  title: string;
  description: string;
  annotations?: Record<string, unknown>;
  inputSchema: Record<string, unknown>;
  outputSchema?: unknown;
}
type ToolHandler = (args: Record<string, unknown>) => Promise<{
  content: Array<{ type: string; text: string }>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
}>;

class StubMcpServer {
  tools: Map<string, { name: string; config: ToolConfig; handler: ToolHandler }> = new Map();
  registerTool(name: string, config: ToolConfig, handler: ToolHandler): void {
    this.tools.set(name, { name, config, handler });
  }
}

// A realistic FULL stored invoice doc as getInvoice returns it: writable fields
// PLUS many stored-only fields the strict create schema rejects.
const STORED_INVOICE = {
  id: "inv_123",
  documentNumber: "2026-0042",
  status: "paid",
  total: 1210,
  createdAt: "2026-05-01T10:00:00Z",
  updatedAt: "2026-05-02T10:00:00Z",
  // ── writable (must be copied) ──
  clientName: "Acme Corp",
  clientId: "cli_9",
  clientAddress: "Gran Via 1, Madrid",
  clientTaxId: "B12345678",
  items: [{ description: "Consulting", quantity: 10, unitPrice: 100 }],
  dueDate: "2026-06-01",
  notes: "Thanks",
  taxRate: 21,
  irpfRate: 15,
  equivalenceSurchargeRate: 0,
  clientLocation: "peninsula",
  prepayment: 0,
  seriesId: "A",
  operationType: "service",
  fiscalTreatment: "not_subject_location",
  // ── stored-only (must NOT be copied — would 400 the strict create schema) ──
  payments: [{ amount: 1210, date: "2026-05-10" }],
  amountPaid: 1210,
  verifactu: { hash: "abc", chained: true },
  eInvoice: { format: "facturae" },
  poNumber: "PO-77",
  discountRate: 5,
  createdBy: "user_x",
  sentTo: "billing@acme.com",
  sentAt: "2026-05-02T10:00:00Z",
  cancelledAt: null,
  attachments: ["a.pdf"],
} as const;

const REJECTED_FIELDS = [
  "payments", "amountPaid", "verifactu", "eInvoice",
  "poNumber", "discountRate", "createdBy", "sentTo", "sentAt",
  "cancelledAt", "attachments", "documentNumber", "total", "createdAt", "updatedAt", "id",
];
const COPYABLE_FIELDS = [
  "clientName", "clientId", "clientAddress", "clientTaxId", "items",
  "notes", "taxRate", "irpfRate", "equivalenceSurchargeRate",
  "clientLocation", "prepayment", "seriesId", "operationType", "fiscalTreatment",
];

async function makeServerCapturing(captured: { body?: Record<string, unknown> }): Promise<StubMcpServer> {
  const server = new StubMcpServer();
  const client = {
    getInvoice: async (_id: string) => ({ ...STORED_INVOICE }),
    createInvoice: async (data: Record<string, unknown>) => {
      captured.body = data;
      return { id: "inv_dup", status: "draft", ...data };
    },
  } as unknown as import("../client-interface.js").IFrihetClient;

  const { registerIntelligenceTools } = await import("../tools/intelligence.js");
  registerIntelligenceTools(
    server as unknown as import("@modelcontextprotocol/sdk/server/mcp.js").McpServer,
    client,
  );
  return server;
}

describe("duplicate_invoice — allowlist pick", () => {
  test("sends ONLY writable fields to createInvoice (no strict-schema rejects)", async () => {
    const captured: { body?: Record<string, unknown> } = {};
    const server = await makeServerCapturing(captured);
    const tool = server.tools.get("duplicate_invoice");
    assert.ok(tool, "duplicate_invoice should be registered");

    const result = await tool.handler({ id: "inv_123" });
    assert.notEqual(result.isError, true, "duplicate should not error");
    assert.ok(captured.body, "createInvoice should have been called");

    for (const f of REJECTED_FIELDS) {
      assert.equal(f in captured.body!, false, `create body must NOT carry stored-only field "${f}"`);
    }
    for (const f of COPYABLE_FIELDS) {
      assert.equal(f in captured.body!, true, `create body must carry writable field "${f}"`);
    }
    assert.equal(captured.body!.operationType, STORED_INVOICE.operationType);
    assert.equal(captured.body!.fiscalTreatment, STORED_INVOICE.fiscalTreatment);
    assert.equal(captured.body!.status, "draft", "status forced to draft");
    assert.equal(typeof captured.body!.issueDate, "string", "issueDate set");
  });

  test("duplicate is an unnumbered provisional draft: provisionalDraft:true on the wire, no number shown (#4299)", async () => {
    const captured: { body?: Record<string, unknown> } = {};
    const server = new StubMcpServer();
    const client = {
      getInvoice: async (_id: string) => ({ ...STORED_INVOICE }),
      createInvoice: async (data: Record<string, unknown>) => {
        captured.body = data;
        return { id: "inv_dup", status: "draft", documentNumber: "", clientName: "Acme Corp" };
      },
    } as unknown as import("../client-interface.js").IFrihetClient;
    const { registerIntelligenceTools } = await import("../tools/intelligence.js");
    registerIntelligenceTools(server as unknown as import("@modelcontextprotocol/sdk/server/mcp.js").McpServer, client);
    const result = await server.tools.get("duplicate_invoice")!.handler({ id: "inv_123" });
    assert.equal(captured.body!.provisionalDraft, true);
    assert.equal("documentNumber" in captured.body!, false, "the original number is never copied");
    const text = result.content.map((c) => c.text).join("\n");
    assert.match(text, /without an invoice number/);
    assert.match(text, /inv_dup/);
    assert.equal(/"documentNumber"/.test(text), false, "an empty number is not rendered as a field");
  });

  test("honors newIssueDate + newDueDate overrides", async () => {
    const captured: { body?: Record<string, unknown> } = {};
    const server = await makeServerCapturing(captured);
    const tool = server.tools.get("duplicate_invoice")!;

    await tool.handler({ id: "inv_123", newIssueDate: "2026-07-01", newDueDate: "2026-08-01" });
    assert.equal(captured.body!.issueDate, "2026-07-01");
    assert.equal(captured.body!.dueDate, "2026-08-01");
  });

  test("strips null optional fields, calculated line-item fields, structured address extras, and rejects invalid calendar newIssueDate", async () => {
    const captured: { body?: Record<string, unknown>; calls: number } = { calls: 0 };
    const server = new StubMcpServer();
    const client = {
      getInvoice: async (_id: string) => ({
        id: "inv_nulls",
        documentNumber: "2026-0099",
        documentNumberFinal: true,
        status: "sent",
        clientName: "Nulls & Extras S.L.",
        clientId: "",
        clientTaxId: null,
        notes: null,
        seriesId: null,
        dueDate: null,
        taxRate: 7,
        irpfRate: 15,
        equivalenceSurchargeRate: 0,
        clientLocation: "canarias",
        operationType: "service",
        fiscalTreatment: "not_subject_location",
        verifactu: { hash: "deadbeef", chained: true },
        eInvoice: { status: "submitted" },
        payments: [{ amount: 500, date: "2026-10-01" }],
        amountPaid: 500,
        clientAddress: {
          street: " Calle Real 10 ",
          city: "Arrecife",
          zip: "35500",
          province: "Las Palmas",
          countryCode: "ES",
          extraUiField: "must_be_stripped",
          state: null,
        },
        items: [
          {
            id: "item_1",
            description: "Maintenance",
            quantity: 3,
            unitPrice: 150,
            total: 450,
            taxRate: 7,
            discount: 0,
            productId: "prod_99",
          },
        ],
      }),
      createInvoice: async (data: Record<string, unknown>) => {
        captured.calls += 1;
        captured.body = data;
        return { id: "inv_dup_clean", status: "draft", notes: null, dueDate: null, ...data };
      },
    } as unknown as import("../client-interface.js").IFrihetClient;

    const { registerIntelligenceTools } = await import("../tools/intelligence.js");
    registerIntelligenceTools(
      server as unknown as import("@modelcontextprotocol/sdk/server/mcp.js").McpServer,
      client,
    );

    const tool = server.tools.get("duplicate_invoice")!;

    // 1. Calendar-invalid newIssueDate must fail closed before calling getInvoice / createInvoice
    const invalidDateRes = await tool.handler({ id: "inv_nulls", newIssueDate: "2026-02-31" });
    assert.equal(invalidDateRes.isError, true);
    assert.equal(captured.calls, 0);

    // 2. Valid call sanitizes null fields, calculated item fields, and issued VeriFactu metadata
    const res = await tool.handler({ id: "inv_nulls", newIssueDate: "2026-10-17" });
    assert.notEqual(res.isError, true);
    assert.equal(captured.calls, 1);
    const body = captured.body!;
    assert.equal("notes" in body, false, "null notes must be omitted");
    assert.equal("clientTaxId" in body, false, "null clientTaxId must be omitted");
    assert.equal("seriesId" in body, false, "null seriesId must be omitted");
    assert.equal("dueDate" in body, false, "null dueDate must be omitted");
    assert.equal("clientId" in body, false, "empty clientId must be omitted");
    assert.equal("documentNumber" in body, false, "documentNumber must never be copied");
    assert.equal("documentNumberFinal" in body, false, "documentNumberFinal must never be copied");
    assert.equal("verifactu" in body, false, "verifactu state must never be copied");
    assert.equal("eInvoice" in body, false, "eInvoice state must never be copied");
    assert.equal("payments" in body, false, "payments must never be copied");
    assert.equal(body.status, "draft", "status must always be forced to draft");
    assert.deepEqual(body.clientAddress, {
      street: "Calle Real 10",
      city: "Arrecife",
      zip: "35500",
      province: "Las Palmas",
      countryCode: "ES",
    });
    assert.deepEqual(body.items, [
      {
        id: "item_1",
        description: "Maintenance",
        quantity: 3,
        unitPrice: 150,
      },
    ]);
    // Null fields echoed by createInvoice are stripped from structuredContent so invoiceItemOutput validates
    assert.equal("notes" in (res.structuredContent ?? {}), false);
    assert.equal("dueDate" in (res.structuredContent ?? {}), false);
  });

  test("rejects line items with missing, null, non-finite, or invalid quantity/unitPrice/description without calling createInvoice, and preserves explicit zeros", async () => {
    const writes: Record<string, unknown>[] = [];
    let currentItems: unknown = [];

    const server = new StubMcpServer();
    const client = {
      getInvoice: async (_id: string) => ({
        id: "inv_econ",
        clientName: "Economic Integrity S.L.",
        items: currentItems,
      }),
      createInvoice: async (data: Record<string, unknown>) => {
        writes.push(data);
        return { id: "inv_dup_econ", status: "draft", ...data };
      },
    } as unknown as import("../client-interface.js").IFrihetClient;

    const { registerIntelligenceTools } = await import("../tools/intelligence.js");
    registerIntelligenceTools(
      server as unknown as import("@modelcontextprotocol/sdk/server/mcp.js").McpServer,
      client,
    );
    const tool = server.tools.get("duplicate_invoice")!;

    const invalidCases: Array<{ label: string; items: unknown }> = [
      { label: "undefined items", items: undefined },
      { label: "null items", items: null },
      { label: "empty items array", items: [] },
      { label: "missing quantity", items: [{ description: "Item", unitPrice: 100 }] },
      { label: "null quantity", items: [{ description: "Item", quantity: null, unitPrice: 100 }] },
      { label: "empty string quantity", items: [{ description: "Item", quantity: "   ", unitPrice: 100 }] },
      { label: "NaN quantity", items: [{ description: "Item", quantity: Number.NaN, unitPrice: 100 }] },
      { label: "Infinity quantity", items: [{ description: "Item", quantity: Number.POSITIVE_INFINITY, unitPrice: 100 }] },
      { label: "non-numeric string quantity", items: [{ description: "Item", quantity: "two", unitPrice: 100 }] },
      { label: "boolean quantity", items: [{ description: "Item", quantity: false, unitPrice: 100 }] },
      { label: "missing unitPrice", items: [{ description: "Item", quantity: 2 }] },
      { label: "null unitPrice", items: [{ description: "Item", quantity: 2, unitPrice: null }] },
      { label: "empty string unitPrice", items: [{ description: "Item", quantity: 2, unitPrice: "" }] },
      { label: "NaN unitPrice", items: [{ description: "Item", quantity: 2, unitPrice: Number.NaN }] },
      { label: "Infinity unitPrice", items: [{ description: "Item", quantity: 2, unitPrice: Number.NEGATIVE_INFINITY }] },
      { label: "non-numeric string unitPrice", items: [{ description: "Item", quantity: 2, unitPrice: "free" }] },
      { label: "missing description", items: [{ description: "   ", quantity: 2, unitPrice: 50 }] },
    ];

    for (const tc of invalidCases) {
      currentItems = tc.items;
      const res = await tool.handler({ id: "inv_econ" });
      assert.equal(res.isError, true, `Must reject ${tc.label}`);
      assert.equal(writes.length, 0, `Must perform ZERO writes on ${tc.label}`);
    }

    // Explicit legitimate zero values (numeric 0 or string "0") MUST be preserved
    currentItems = [
      { id: "line_free", description: "Complimentary onboarding", quantity: 1, unitPrice: 0 },
      { id: "line_zero_qty", description: "Placeholder line", quantity: 0, unitPrice: "0" },
    ];
    const validZeroRes = await tool.handler({ id: "inv_econ" });
    assert.notEqual(validZeroRes.isError, true, "Explicit zero values must be allowed");
    assert.equal(writes.length, 1, "Explicit zero values should call createInvoice once");
    assert.deepEqual(writes[0]!.items, [
      { id: "line_free", description: "Complimentary onboarding", quantity: 1, unitPrice: 0 },
      { id: "line_zero_qty", description: "Placeholder line", quantity: 0, unitPrice: 0 },
    ]);
  });

  test("rejects incomplete invoices missing both items and clientName (or missing clientName alone) with zero createInvoice calls", async () => {
    const writes: Record<string, unknown>[] = [];
    let currentOriginal: Record<string, unknown> = {};

    const server = new StubMcpServer();
    const client = {
      getInvoice: async (_id: string) => currentOriginal,
      createInvoice: async (data: Record<string, unknown>) => {
        writes.push(data);
        return { id: "inv_should_not_happen", status: "draft", ...data };
      },
    } as unknown as import("../client-interface.js").IFrihetClient;

    const { registerIntelligenceTools } = await import("../tools/intelligence.js");
    registerIntelligenceTools(
      server as unknown as import("@modelcontextprotocol/sdk/server/mcp.js").McpServer,
      client,
    );
    const tool = server.tools.get("duplicate_invoice")!;

    // 1. Both items and clientName missing simultaneously (no synthetic route bypass)
    currentOriginal = { id: "inv_bare", clientId: "cli_1", email: "a@example.com", status: "draft" };
    const bareRes = await tool.handler({ id: "inv_bare" });
    assert.equal(bareRes.isError, true, "Must reject invoice missing both clientName and items");
    assert.equal(writes.length, 0, "Must perform ZERO writes when both clientName and items are missing");

    // 2. Valid items present, but clientName is missing or whitespace-only
    currentOriginal = {
      id: "inv_no_client_name",
      clientName: "   ",
      items: [{ description: "Valid item", quantity: 1, unitPrice: 100 }],
    };
    const noNameRes = await tool.handler({ id: "inv_no_client_name" });
    assert.equal(noNameRes.isError, true, "Must reject invoice with empty clientName");
    assert.equal(writes.length, 0, "Must perform ZERO writes when clientName is empty");
  });
});
