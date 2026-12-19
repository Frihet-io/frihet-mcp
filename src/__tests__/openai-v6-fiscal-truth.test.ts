/**
 * P0 OpenAI v6 compatibility hotfix & Dec 15, 2026 widget-origin readiness tests (#4541, #4299, #321, #351).
 */

import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

import type { IFrihetClient } from "../client-interface.js";
import { computeAuthoritativeDocumentBreakdown } from "../fiscal-document-breakdown.js";
import { buildInvoiceReview } from "../mcp-apps/invoice-review.js";
import { renderMcpAppHtml } from "../mcp-apps/html-shell.js";
import {
  auditMcpAppWidgetOriginReadiness,
  computeOpenAiGeneratedWidgetOrigin,
} from "../mcp-apps/widget-origin.js";
import { localMcpSurfaceComposition, registerMcpSurface } from "../server-composition.js";

function makeOpenAiV6MockClient(overrides: Partial<IFrihetClient> = {}): IFrihetClient {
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

async function connectV6Server(api: IFrihetClient) {
  const server = new McpServer({ name: "openai-v6-test", version: "1.18.0" });
  registerMcpSurface(server, api, localMcpSurfaceComposition(true, false, false));
  const client = new Client({ name: "ChatGPT", version: "1.0.0" }, { capabilities: {} });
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

describe("OpenAI v6 authoritative net payable & withholding truth (#4541, #321)", () => {
  test("get_invoice returns net 2000.00 EUR for 2000 base + 7% IGIC - 7% IRPF when total omitted (never 2140)", async () => {
    const { client, close } = await connectV6Server(
      makeOpenAiV6MockClient({
        getInvoice: async () => ({
          id: "inv_irpf_case",
          documentNumber: "F2026-0099",
          clientId: "cli_active",
          clientName: "Empresa Canaria SL",
          status: "sent",
          currency: "EUR",
          issueDate: "2026-12-01",
          dueDate: "2026-12-31",
          items: [{ description: "Asesoría fiscal mensual", quantity: 1, unitPrice: 2000 }],
          taxRate: 7,
          irpfRate: 7,
        }),
      }),
    );
    try {
      const res = await client.callTool({ name: "get_invoice", arguments: { id: "inv_irpf_case" } });
      assert.equal(res.isError, undefined);
      const sc = res.structuredContent as Record<string, unknown>;
      assert.equal(sc.total, 2000);
      assert.equal("irpfRate" in sc, false);
      assert.equal("irpfRetained" in sc, false);
      const text = firstText(res);
      assert.ok(text.includes("2000.00 EUR"), `Expected authoritative 2000.00 EUR in: ${text}`);
      assert.ok(text.includes("-140.00 EUR at 7%"), `Expected IRPF withholding disclosure in: ${text}`);
      assert.ok(!text.includes("2140"));
    } finally {
      await close();
    }
  });

  test("distinguishes zero withholding from unknown withholding without summing taxRate blindly", async () => {
    const unknownBreakdown = computeAuthoritativeDocumentBreakdown(
      {
        items: [{ description: "Servicio", quantity: 1, unitPrice: 2000 }],
        taxRate: 7,
        prepayment: 200,
      },
      { isPartialProjection: false },
    );
    assert.equal(unknownBreakdown.withholdingStatus, "unknown");
    assert.equal(unknownBreakdown.netTotal, null);

    // Malformed non-numeric irpfRate must fail closed as unknown (never collapse to 0)
    const malformedIrpf = computeAuthoritativeDocumentBreakdown(
      {
        items: [{ description: "Servicio", quantity: 1, unitPrice: 2000 }],
        taxRate: 7,
        irpfRate: "15",
      },
      { isPartialProjection: false },
    );
    assert.equal(malformedIrpf.withholdingStatus, "unknown");
    assert.equal(malformedIrpf.netTotal, null);

    // Stored irpfAmount without irpfRate/total must subtract stored withholding (never emit 2140 or irpfRate=0)
    const amountOnlyIrpf = computeAuthoritativeDocumentBreakdown(
      {
        items: [{ description: "Servicio", quantity: 1, unitPrice: 2000 }],
        taxRate: 7,
        irpfAmount: 140,
      },
      { isPartialProjection: false },
    );
    assert.equal(amountOnlyIrpf.withholdingStatus, "applied");
    assert.equal(amountOnlyIrpf.irpfRate, null);
    assert.equal(amountOnlyIrpf.irpfAmount, 140);
    assert.equal(amountOnlyIrpf.netTotal, 2000);

    // Without a stored total, a stored amount that disagrees with the lines and rates leaves the total unavailable (#400)
    const line100 = { items: [{ quantity: 1, unitPrice: 100 }], taxRate: 21 };
    const derivedTotal = (fields: Record<string, unknown>) =>
      computeAuthoritativeDocumentBreakdown({ ...line100, ...fields }, { isPartialProjection: false }).netTotal;
    for (const disagreeing of [
      { irpfRate: 0, irpfAmount: 15 },
      { irpfRate: 15, irpfAmount: 99 },
      { irpfRate: 15, irpfAmount: 0 },
      { equivalenceSurchargeRate: 5.2, surchargeAmount: 9 },
      { taxAmount: 5 },
      { tax: 5 },
      { totalTax: 5 },
      { subtotal: 100, tax: 5 },
      { taxAmount: 21.02 },
      { taxRate: undefined, taxAmount: 21 },
      { subtotal: 500 },
    ]) {
      assert.equal(derivedTotal(disagreeing), null, JSON.stringify(disagreeing));
    }
    assert.equal(derivedTotal({}), 121);
    assert.equal(derivedTotal({ tax: 21, taxAmount: 21.01 }), 121);
    // A tax that disagrees leaves a known zero withholding as none; a contradictory surcharge leaves it unknown, as on
    // main; a partial projection cannot establish it
    const status = (doc: Record<string, unknown>, isPartialProjection = false) =>
      computeAuthoritativeDocumentBreakdown({ ...line100, ...doc }, { isPartialProjection }).withholdingStatus;
    assert.equal(status({ irpfRate: 0, taxAmount: 5 }), "none");
    assert.equal(status({ irpfRate: 0, equivalenceSurchargeRate: 0, surchargeAmount: 9 }), "unknown");
    assert.equal(status({ irpfRate: 0, taxAmount: 5 }, true), "unknown");
    assert.equal(status({ irpfRate: 15, irpfAmount: 99 }), "applied");
    // Only the total is withheld: the rest of the breakdown is as without the disagreement, and a stored amount stays
    const breakdown = (doc: Record<string, unknown>) =>
      computeAuthoritativeDocumentBreakdown({ ...line100, ...doc }, { isPartialProjection: false });
    const { netTotal: _n, provenance: _p, ...agreeing } = breakdown({});
    const { netTotal, provenance, ...disagreeing } = breakdown({ tax: 5 });
    assert.deepEqual([netTotal, provenance, disagreeing], [null, "unavailable", agreeing]);
    assert.deepEqual([disagreeing.irpfRate, disagreeing.irpfAmount, disagreeing.surchargeRate, disagreeing.surchargeAmount], [0, 0, 0, 0]);
    assert.equal(breakdown({ irpfRate: 15, irpfAmount: 99 }).irpfAmount, 99);
    assert.equal(breakdown({ irpfRate: 15, taxAmount: 5 }).irpfAmount, 15);
    // An unknown withholding shows no rate or amount, as on main
    for (const doc of [{ irpfRate: 0, taxAmount: 5 }, { irpfRate: 0, irpfAmount: 0, taxAmount: 5 }]) {
      const partial = computeAuthoritativeDocumentBreakdown({ ...line100, ...doc }, { isPartialProjection: true });
      assert.deepEqual([partial.withholdingStatus, partial.irpfRate, partial.irpfAmount, partial.netTotal], ["unknown", null, null, null]);
    }
    // A surcharge amount without a rate is not compared, so the total stays; with a rate it is, and it is shown as stored
    assert.equal(derivedTotal({ surchargeAmount: 9 }), 130);
    const surcharge = breakdown({ equivalenceSurchargeRate: 5.2, surchargeAmount: 9 });
    assert.deepEqual([surcharge.netTotal, surcharge.surchargeRate, surcharge.surchargeAmount], [null, 5.2, 9]);
    const unratedSurcharge = breakdown({ surchargeAmount: 9, tax: 5 });
    // A stored withholding amount without a rate shows no rate; the indirect rate is the one of the lines
    const unratedWithholding = breakdown({ irpfAmount: 15, tax: 5 });
    assert.deepEqual([unratedWithholding.withholdingStatus, unratedWithholding.irpfRate, unratedWithholding.irpfAmount], ["applied", null, 15]);
    const lineRate = computeAuthoritativeDocumentBreakdown({ items: [{ quantity: 1, unitPrice: 100, taxRate: 10 }], taxRate: 21, tax: 5 }, { isPartialProjection: false });
    assert.deepEqual([lineRate.netTotal, lineRate.indirectTaxRate, lineRate.indirectTaxAmount], [null, 10, 10]);
    // A disagreeing stored subtotal is not shown as the subtotal: it stays as the lines give it
    const storedSubtotal = breakdown({ subtotal: 500 });
    assert.deepEqual([storedSubtotal.netTotal, storedSubtotal.subtotal], [null, 100]);
    assert.deepEqual([unratedSurcharge.netTotal, unratedSurcharge.surchargeRate, unratedSurcharge.surchargeAmount], [null, null, 9]);
    assert.equal(derivedTotal({ irpfRate: 15, irpfAmount: 15, taxAmount: 21, subtotal: 100 }), 106);
    assert.equal(derivedTotal({ irpfRate: 15, irpfAmount: 15.01 }), 106);
    assert.equal(derivedTotal({ equivalenceSurchargeRate: 5.2, surchargeAmount: 5.2 }), 126.2);
    assert.equal(derivedTotal({ discountRate: 10, subtotal: 90 }), 108.9);
    assert.equal(derivedTotal({ discountRate: 10, subtotal: 100 }), 108.9);
    assert.equal(derivedTotal({ irpfRate: 15, irpfAmount: 99, total: 106 }), 106);

    // Partial projection without total or IRPF must not fabricate netTotal or list row total
    const partialUnknown = computeAuthoritativeDocumentBreakdown(
      {
        items: [{ description: "Servicio", quantity: 1, unitPrice: 2000 }],
        taxRate: 7,
      },
      { isPartialProjection: true },
    );
    assert.equal(partialUnknown.withholdingStatus, "unknown");
    assert.equal(partialUnknown.netTotal, null);

    const { client, close } = await connectV6Server(
      makeOpenAiV6MockClient({
        listInvoices: async () => ({
          data: [
            {
              id: "inv_list_partial",
              documentNumber: "F2026-0102",
              clientName: "Cliente Lista SL",
              status: "sent",
              currency: "EUR",
              items: [{ description: "Servicio", quantity: 1, unitPrice: 2000 }],
              taxRate: 7,
            },
          ],
          total: 1,
          limit: 10,
          offset: 0,
        }),
        getInvoice: async (id) =>
          id === "inv_zero_irpf"
            ? {
                id,
                documentNumber: "F2026-0100",
                clientId: "cli_1",
                clientName: "Cliente Sin Retención",
                status: "sent",
                currency: "EUR",
                items: [{ description: "Licencia anual", quantity: 2, unitPrice: 150.125 }],
                taxRate: 21,
                discountRate: 10,
                irpfRate: 0,
              }
            : {
                id,
                documentNumber: "F2026-0101",
                clientId: "cli_1",
                clientName: "Cliente Anticipo",
                status: "sent",
                currency: "EUR",
                items: [{ description: "Proyecto", quantity: 1, unitPrice: 1000 }],
                taxRate: 21,
                prepayment: 100,
              },
      }),
    );
    try {
      const zeroRes = await client.callTool({ name: "get_invoice", arguments: { id: "inv_zero_irpf" } });
      const zeroSc = zeroRes.structuredContent as Record<string, unknown>;
      // round(2 * 150.13) = 300.26 -> discount 10% (30.03) -> subtotal 270.23 -> IVA 21% (56.75) -> 326.98
      assert.equal(zeroSc.total, 326.98);
      assert.ok(firstText(zeroRes).includes("no IRPF withholding recorded"));

      const unavailRes = await client.callTool({ name: "get_invoice", arguments: { id: "inv_prepay" } });
      const unavailSc = unavailRes.structuredContent as Record<string, unknown>;
      assert.equal(unavailSc.total, undefined);
      assert.ok(firstText(unavailRes).includes("do NOT reconstruct total"));

      const listRes = await client.callTool({ name: "list_invoices", arguments: {} });
      const listSc = listRes.structuredContent as { data?: Array<Record<string, unknown>> };
      assert.equal(listSc.data?.[0]?.total, undefined);
    } finally {
      await close();
    }
  });

  test("create_invoice discloses v6 IRPF omission and 409 CLIENT_NAME_AMBIGUOUS forbids blind retry", async () => {
    const { client, close } = await connectV6Server(
      makeOpenAiV6MockClient({
        createInvoice: async (body) => {
          if (String(body.clientName).includes("Homónimo")) {
            throw {
              statusCode: 409,
              errorCode: "CLIENT_NAME_AMBIGUOUS",
              message: "CLIENT_NAME_AMBIGUOUS: Multiple contacts matched",
            };
          }
          return {
            id: "inv_draft_1",
            documentNumber: "F2026-0102",
            clientId: "cli_new",
            clientName: body.clientName,
            status: "draft",
            issueDate: "2026-12-14",
            dueDate: "2027-01-14",
            items: body.items,
            taxRate: body.taxRate ?? 7,
          };
        },
      }),
    );
    try {
      const created = await client.callTool({
        name: "create_invoice",
        arguments: {
          clientName: "Cliente Nuevo SL",
          items: [{ description: "Consultoría", quantity: 1, unitPrice: 1000 }],
          taxRate: 7,
          confirm: true,
        },
      });
      const createdText = firstText(created);
      assert.ok(createdText.includes("1070.00 EUR"));
      assert.ok(createdText.includes("do NOT simulate it via discountRate or notes"));

      const conflict = await client.callTool({
        name: "create_invoice",
        arguments: {
          clientName: "Cliente Homónimo SL",
          items: [{ description: "Mensualidad", quantity: 1, unitPrice: 350 }],
          taxRate: 7,
          confirm: true,
        },
      });
      assert.equal(conflict.isError, true);
      const conflictText = firstText(conflict);
      assert.ok(conflictText.includes("does not accept clientId"));
      assert.ok(conflictText.includes("do NOT retry"));
    } finally {
      await close();
    }
  });

  test("MCP App invoice-review matches 2000 base + 7% IGIC - 7% IRPF = 2000.00 and passes Dec 15 widget-origin audit", async () => {
    const view = await buildInvoiceReview(
      makeOpenAiV6MockClient({
        getBusinessContext: async () => ({ business: { name: "Canarias Estudio", currency: "EUR", fiscalZone: "CANARIAS" } }),
        getInvoice: async () => ({
          id: "inv_canarias_irpf",
          documentNumber: "F2026-0200",
          clientName: "Cliente SL",
          status: "sent",
          currency: "EUR",
          items: [{ description: "Consultoría", quantity: 1, unitPrice: 2000 }],
          taxRate: 7,
          irpfRate: 7,
        }),
      }),
      { invoiceId: "inv_canarias_irpf", locale: "es" },
    );
    const fields = view.data.detail?.fields ?? [];
    assert.ok(fields.some((f) => f.label === "Base" && f.value.includes("2.000")));
    assert.ok(fields.some((f) => f.label === "IVA / IGIC" && f.value.includes("140")));
    assert.ok(fields.some((f) => f.label === "IRPF" && f.value.includes("-140") && f.value.includes("(7%)")));
    assert.ok(fields.some((f) => f.label === "Total" && f.value.includes("2.000")));

    // Parity check when upstream supplies withholdingRate instead of irpfRate
    const aliasView = await buildInvoiceReview(
      makeOpenAiV6MockClient({
        getBusinessContext: async () => ({ business: { name: "Canarias Estudio", currency: "EUR", fiscalZone: "CANARIAS" } }),
        getInvoice: async () => ({
          id: "inv_withholding_alias",
          documentNumber: "F2026-0201",
          clientName: "Cliente SL",
          status: "sent",
          currency: "EUR",
          items: [{ description: "Consultoría", quantity: 1, unitPrice: 2000 }],
          taxRate: 7,
          withholdingRate: 7,
        }),
      }),
      { invoiceId: "inv_withholding_alias", locale: "es" },
    );
    const aliasFields = aliasView.data.detail?.fields ?? [];
    assert.ok(aliasFields.some((f) => f.label === "IRPF" && f.value.includes("-140") && f.value.includes("(7%)")));
    assert.ok(aliasFields.some((f) => f.label === "Total" && f.value.includes("2.000")));

    const origin = await computeOpenAiGeneratedWidgetOrigin("https://openai-mcp.frihet.io/mcp");
    assert.match(origin, /^https:\/\/mcp-endpoint-[0-9a-f]{32}\.web-sandbox\.oaiusercontent\.com$/u);

    const html = renderMcpAppHtml({
      surface: "invoice-review",
      toolName: "review_invoices",
      detailParam: "invoiceId",
      titleEs: "Revisión de facturas",
      titleEn: "Invoice Review",
    });
    const report = auditMcpAppWidgetOriginReadiness(html, { ui: { csp: {} } });
    assert.equal(report.compatible, true, `Unexpected widget-origin issues: ${report.issues.join("; ")}`);
  });
});
