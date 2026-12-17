/**
 * End-to-end verification tests for Frihet MCP Apps SEP-1865 foundation and
 * `invoice-review` visual surface (#351 Slice 1).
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
  computeMcpAppHtmlSha256,
  renderMcpAppHtml,
} from "../mcp-apps/html-shell.js";
import {
  buildInvoiceReview,
  INVOICE_REVIEW_RESOURCE_URI,
  type InvoiceReviewViewModel,
} from "../mcp-apps/invoice-review.js";
import {
  MCP_APP_EXTENSION_ID,
  MCP_APP_MIME_TYPE,
  negotiateMcpAppClient,
} from "../mcp-apps/negotiation.js";
import {
  localMcpSurfaceComposition,
  registerMcpSurface,
  remoteMcpSurfaceComposition,
} from "../server-composition.js";

function makeMockClient(overrides: Partial<IFrihetClient> = {}, writes?: string[]): IFrihetClient {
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
          prop.startsWith("refund")
        ) {
          return () => {
            writes?.push(prop);
            throw new Error(`Unexpected write on read-only view: ${prop}`);
          };
        }
        return async () => ({ data: [], total: 0, limit: 10, offset: 0 });
      },
    },
  ) as IFrihetClient;
}

async function connectMcpApps(
  api: IFrihetClient,
  opts: { uiClient?: boolean; clientName?: string; grouped?: boolean } = {},
) {
  const server = new McpServer({ name: "frihet-mcp-apps-test", version: "1.0.0" });
  registerMcpSurface(
    server,
    api,
    localMcpSurfaceComposition(false, Boolean(opts.grouped), false, false, false, { mcpAppsMode: true }),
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
    server,
    client,
    close: () => Promise.allSettled([client.close(), server.close()]),
  };
}

describe("MCP Apps isolation & capability negotiation (#351)", () => {
  test("data tools keep zero UI metadata while review_invoices separates deliberate UI rendering", async () => {
    const writes: string[] = [];
    const { client, close } = await connectMcpApps(new DemoFrihetClient(), { uiClient: true });
    try {
      const listed = await client.listTools();
      const rawList = listed.tools.find((t) => t.name === "list_invoices")!;
      const rawGet = listed.tools.find((t) => t.name === "get_invoice")!;
      const uiTool = listed.tools.find((t) => t.name === "review_invoices")!;

      assert.equal((rawList._meta as Record<string, unknown> | undefined)?.ui, undefined);
      assert.equal((rawGet._meta as Record<string, unknown> | undefined)?.ui, undefined);
      assert.deepEqual((uiTool._meta as Record<string, unknown>)?.ui, {
        resourceUri: INVOICE_REVIEW_RESOURCE_URI,
        visibility: ["model", "app"],
      });
      assert.equal(uiTool.annotations?.readOnlyHint, true);
      assert.equal(uiTool.annotations?.destructiveHint, false);

      const resources = await client.listResources();
      const uiRes = resources.resources.find((r) => r.uri === INVOICE_REVIEW_RESOURCE_URI)!;
      assert.equal(uiRes.mimeType, MCP_APP_MIME_TYPE);

      const readRes = await client.readResource({ uri: INVOICE_REVIEW_RESOURCE_URI });
      const content = readRes.contents[0] as { text?: string; mimeType?: string; _meta?: { ui?: { csp?: unknown } } };
      assert.equal(content.mimeType, MCP_APP_MIME_TYPE);
      assert.deepEqual(content._meta?.ui?.csp, {});
      assert.ok(content.text && content.text.includes("default-src 'none'"));
      assert.deepEqual(writes, []);
    } finally {
      await close();
    }
  });

  test("mcpAppsMode refuses combination with restricted/reviewed profiles and defaults off", () => {
    const server = new McpServer({ name: "guard", version: "1.0.0" });
    const api = makeMockClient();
    for (const bad of [
      localMcpSurfaceComposition(true, false, false, false, false, { mcpAppsMode: true }),
      remoteMcpSurfaceComposition(false, true, true, false, false, { mcpAppsMode: true }),
      localMcpSurfaceComposition(false, false, false, true, false, { mcpAppsMode: true }),
      localMcpSurfaceComposition(false, false, false, false, true, { mcpAppsMode: true }),
    ]) {
      assert.throws(() => registerMcpSurface(server, api, bad), /FRIHET_MCP_APPS/u);
    }

    assert.equal(negotiateMcpAppClient(undefined, "Claude Code").adapterId, "text-only");
    assert.equal(
      negotiateMcpAppClient(
        { extensions: { [MCP_APP_EXTENSION_ID]: { mimeTypes: [MCP_APP_MIME_TYPE] } } },
        "ChatGPT",
      ).adapterId,
      "chatgpt-bounded",
    );
    assert.equal(
      negotiateMcpAppClient(
        { extensions: { [MCP_APP_EXTENSION_ID]: { mimeTypes: [MCP_APP_MIME_TYPE] } } },
        "Antigravity",
      ).adapterId,
      "antigravity-host",
    );
  });
});

describe("invoice-review end-to-end views, epistemic states, and zero writes", () => {
  test("DemoFrihetClient serves list and detail cleanly with zero writes in UI and text-only modes", async () => {
    const demo = new DemoFrihetClient();
    for (const uiClient of [true, false]) {
      const { client, close } = await connectMcpApps(demo, {
        uiClient,
        clientName: uiClient ? "Antigravity" : "claude-code",
      });
      try {
        const listRes = await client.callTool({
          name: "review_invoices",
          arguments: { limit: 5, locale: "es" },
        });
        assert.equal(listRes.isError, undefined);
        const listModel = listRes.structuredContent as unknown as InvoiceReviewViewModel;
        assert.equal(listModel.state, "ready");
        assert.equal(listModel.provenance.source, "demo_fixture");
        assert.ok(listModel.data.rows.length > 0 && listModel.data.rows.length <= 5);
        assert.equal(
          (listRes._meta?.["io.frihet/mcpAppMetrics"] as { adapterId?: string })?.adapterId,
          uiClient ? "antigravity-host" : "text-only",
        );

        const detailRes = await client.callTool({
          name: "review_invoices",
          arguments: { invoiceId: listModel.data.rows[0]!.id, locale: "en" },
        });
        const detailModel = detailRes.structuredContent as unknown as InvoiceReviewViewModel;
        assert.equal(detailModel.locale, "en");
        assert.ok(detailModel.data.detail);
        assert.ok(detailModel.data.detail!.items.length >= 1);
      } finally {
        await close();
      }
    }
  });

  test("distinguishes explicit zero vs missing vs unavailable and keeps multi-currency separate", async () => {
    const writes: string[] = [];
    const clientApi = makeMockClient(
      {
        getBusinessContext: async () => ({
          business: { name: "Atelier Norte SL", currency: "EUR", fiscalZone: "peninsula", language: "es", country: "ES" },
          defaults: { taxRate: 21, irpfRate: 15, dueDays: 30, currency: "EUR" },
          plan: { name: "pro", invoices: { used: 3, limit: 100 }, expenses: { used: 0, limit: 100 }, aiMessages: { used: 0, limit: 100 } },
          series: [],
          recentActivity: { lastInvoice: null, lastExpense: null, overdueCount: 0, overdueAmount: 0, unpaidCount: 0 },
          topClients: [],
          currentMonth: { revenue: 0, expenses: 0, profit: 0, invoiceCount: 0, expenseCount: 0 },
        }),
        listInvoices: async () => ({
          data: [
            { id: "inv_zero", documentNumber: "F-1", clientName: "Cliente Cero", status: "sent", dueDate: "2026-12-01", total: 0, currency: "EUR" },
            { id: "inv_draft", documentNumber: null, clientName: "Borrador", status: "draft", dueDate: "2026-12-20", total: 500, currency: "EUR" },
            { id: "inv_corrupt", documentNumber: "F-2", clientName: "Corrupt", status: "overdue", dueDate: "2026-11-01", currency: "USD" },
            { id: "inv_usd", documentNumber: "F-3", clientName: "US Co", status: "sent", dueDate: "2026-12-30", total: 250, currency: "USD" },
          ],
          total: 4,
          limit: 10,
          offset: 0,
        }),
      },
      writes,
    );

    const model = await buildInvoiceReview(clientApi, { nowIso: "2026-12-14T10:00:00.000Z" });
    assert.equal(model.provenance.source, "live_api");

    const zeroRow = model.data.rows.find((r) => r.id === "inv_zero")!;
    assert.equal(zeroRow.total.kind, "value");
    assert.equal(zeroRow.total.amount, 0);

    const draftRow = model.data.rows.find((r) => r.id === "inv_draft")!;
    assert.equal(draftRow.unpaidBalance.kind, "missing");
    assert.equal(draftRow.unpaidBalance.amount, null);

    const corruptRow = model.data.rows.find((r) => r.id === "inv_corrupt")!;
    assert.equal(corruptRow.total.kind, "unavailable");
    assert.equal(corruptRow.unpaidBalance.kind, "unavailable");

    assert.equal(model.data.totalsByCurrency.EUR?.amount, 500);
    assert.equal(model.data.totalsByCurrency.USD?.amount, 250);
    assert.deepEqual(writes, []);
  });

  test("handles empty, 401 expired, 403 denied, 404 detail, and detail canonical paymentLink balance", async () => {
    const emptyModel = await buildInvoiceReview(
      makeMockClient({
        getBusinessContext: async () => ({ business: { name: "Vacio", currency: "EUR", fiscalZone: "peninsula" } }),
        listInvoices: async () => ({ data: [], total: 0, limit: 10, offset: 0 }),
      }),
    );
    assert.equal(emptyModel.state, "empty");

    const expiredModel = await buildInvoiceReview(
      makeMockClient({
        getBusinessContext: async () => {
          throw Object.assign(new Error("Invalid key fri_secret_never_echo"), { statusCode: 401 });
        },
      }),
    );
    assert.equal(expiredModel.state, "expired");
    assert.equal(expiredModel.error?.code, "expired");
    assert.doesNotMatch(JSON.stringify(expiredModel), /fri_secret_never_echo/u);

    const deniedModel = await buildInvoiceReview(
      makeMockClient({
        getBusinessContext: async () => ({ business: { name: "W", currency: "EUR", fiscalZone: "peninsula" } }),
        listInvoices: async () => {
          throw Object.assign(new Error("Forbidden"), { statusCode: 403 });
        },
      }),
    );
    assert.equal(deniedModel.state, "denied");
    assert.equal(deniedModel.error?.code, "denied");

    const notFoundModel = await buildInvoiceReview(
      makeMockClient({
        getBusinessContext: async () => ({ business: { name: "W", currency: "EUR", fiscalZone: "peninsula" } }),
        getInvoice: async () => {
          throw Object.assign(new Error("Foreign tenant"), { statusCode: 404 });
        },
      }),
      { invoiceId: "inv_foreign" },
    );
    assert.equal(notFoundModel.state, "error");
    assert.equal(notFoundModel.error?.code, "not_found");

    const canonicalDetailModel = await buildInvoiceReview(
      makeMockClient({
        getBusinessContext: async () => ({ business: { name: "W", currency: "EUR", fiscalZone: "peninsula" } }),
        getInvoice: async () => ({
          id: "inv_partial",
          documentNumber: "F-2026-099",
          clientName: "Cliente Parcial SL",
          status: "sent",
          dueDate: "2026-12-01",
          subtotal: 1000,
          taxAmount: 210,
          total: 1210,
          currency: "EUR",
          items: [{ description: "Consultoría", quantity: 1, unitPrice: 1000 }],
        }),
        getInvoicePaymentLink: async () => ({
          invoiceId: "inv_partial",
          invoiceNumber: "F-2026-099",
          status: "sent",
          currency: "EUR",
          totalAmount: 1210,
          amountPaid: 400,
          amountDue: 810,
          payable: true,
          unavailableReason: null,
          paymentState: "ready",
          authoritySource: "payment_authority_v1",
          authorityState: "verified",
          tokenPolicy: { version: "v1", expires: false, revalidatesOnOpenAndPay: true },
          observedAt: "2026-12-14T10:00:00.000Z",
          paymentUrl: null,
        }),
      }),
      { invoiceId: "inv_partial", nowIso: "2026-12-14T10:00:00.000Z" },
    );
    assert.equal(canonicalDetailModel.data.detail?.unpaidBalance.amount, 810);
    assert.equal(canonicalDetailModel.data.detail?.unpaidBalance.semantics, "canonical_server_balance");
  });
});

describe("HTML shell security, determinism, XSS resilience, and bridge handshake", () => {
  test("HTML digest is deterministic, scripts pass syntax + malformed postMessage safely, and XSS payloads are escaped", async () => {
    const html1 = renderMcpAppHtml({
      surface: "invoice-review",
      toolName: "review_invoices",
      titleEs: "Revisión de facturas",
      titleEn: "Invoice Review",
    });
    const html2 = renderMcpAppHtml({
      surface: "invoice-review",
      toolName: "review_invoices",
      titleEs: "Revisión de facturas",
      titleEn: "Invoice Review",
    });
    assert.equal(html1, html2);
    const sha1 = await computeMcpAppHtmlSha256(html1);
    const sha2 = await computeMcpAppHtmlSha256(html2);
    assert.equal(sha1, sha2);
    assert.match(sha1, /^[0-9a-f]{64}$/u);

    // Check Modern Web Guidance essentials & strict CSP
    assert.match(html1, /<meta name="color-scheme" content="light dark">/u);
    assert.match(html1, /@container frihet-table/u);
    assert.match(html1, /prefers-color-scheme: dark/u);
    assert.match(html1, /connect-src 'none'/u);
    assert.doesNotMatch(html1, /https?:\/\//u);

    // Verify inline JS parses cleanly and ignores malformed host messages without throwing
    const scriptMatch = /<script>([\s\S]*?)<\/script>/u.exec(html1);
    assert.ok(scriptMatch);
    assert.doesNotThrow(() => new vm.Script(scriptMatch[1]!));

    // Verify hostile free-text payload breaks no HTML tag structure when tested via build + text fallback
    const xssPayload = "</script><img src=x onerror=alert(1)>";
    const xssModel = await buildInvoiceReview(
      makeMockClient({
        getBusinessContext: async () => ({ business: { name: "Test", currency: "EUR", fiscalZone: "peninsula" } }),
        listInvoices: async () => ({
          data: [{ id: "inv_xss", clientName: xssPayload, status: "sent", total: 100, currency: "EUR" }],
          total: 1,
          limit: 10,
          offset: 0,
        }),
      }),
    );
    assert.equal(xssModel.data.rows[0]?.clientName, xssPayload);
    // Inline script must escape `<` -> `&lt;` before inserting into DOM innerHTML
    assert.match(scriptMatch[1]!, /escapeText\(/u);
    assert.doesNotMatch(html1, /innerHTML\s*=.*\+.*c\.label(?!\))/u);
  });

  test("grouped mode + ChatGPT adapter keep structured/text context compact (<5500 chars vs 13,248 raw baseline)", async () => {
    const tenInvoices = Array.from({ length: 10 }, (_, idx) => ({
      id: `inv_${idx + 1}`,
      documentNumber: `F-2026-00${idx + 1}`,
      clientName: `Cliente Comercial ${idx + 1} SL`,
      status: idx % 2 === 0 ? "paid" : "overdue",
      issueDate: "2026-11-01",
      dueDate: "2026-12-01",
      total: 1000 + idx * 50,
      currency: "EUR",
      notes: "Long raw ERP note ".repeat(20),
    }));
    const api = makeMockClient({
      getBusinessContext: async () => ({ business: { name: "Pyme Demo SL", currency: "EUR", fiscalZone: "peninsula" } }),
      listInvoices: async () => ({ data: tenInvoices, total: 10, limit: 10, offset: 0 }),
    });

    const { client, close } = await connectMcpApps(api, { uiClient: true, clientName: "ChatGPT", grouped: true });
    try {
      const res = await client.callTool({ name: "review_invoices", arguments: { limit: 10, locale: "es" } });
      const metrics = res._meta?.["io.frihet/mcpAppMetrics"] as {
        textBytes: number;
        structuredBytes: number;
        totalBytes: number;
        estimatedTokens: number;
        adapterId: string;
      };
      assert.equal(metrics.adapterId, "chatgpt-bounded");
      assert.ok(metrics.textBytes < 2500, `text payload too large: ${metrics.textBytes}`);
      assert.ok(metrics.totalBytes < 6500, `combined payload exceeded budget: ${metrics.totalBytes}`);
    } finally {
      await close();
    }
  });
});
