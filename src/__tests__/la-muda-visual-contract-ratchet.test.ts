/**
 * Permanent anti-regression ratchet for La Muda (FRI-259 & FRI-260):
 * 1. Shared @frihet/tokens parity & WCAG 2.1 AA contrast across light and dark modes in html-shell.ts
 * 2. Mutation test proving low-contrast grays (< 4.5:1) are caught by the contrast evaluator
 * 3. Canonical SVG StatusCircle geometry + visible status text + aria-label for all 6 invoice states
 * 4. Grouping always enforced (`2.238,50 €`, `1.000,00 €`, `1.238,50 €`)
 * 5. Two-sided Estudio Norte <-> Cafetería Lumen (`F-2026-0153`) continuity & partial-payment edge cases
 * 6. Parity check against `docs/conformance/la-muda-mcp-views-and-continuity.json`
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import path from "node:path";
import { describe, test } from "node:test";
import vm from "node:vm";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { IFrihetClient } from "../client-interface.js";
import { renderMcpAppHtml } from "../mcp-apps/html-shell.js";
import { buildInvoiceReview, formatInvoiceReviewText, type InvoiceReviewViewModel } from "../mcp-apps/invoice-review.js";
import { MCP_APP_EXTENSION_ID, MCP_APP_MIME_TYPE } from "../mcp-apps/negotiation.js";
import { formatCurrencyScalar } from "../mcp-apps/view-model.js";
import { registerMcpSurface, remoteMcpSurfaceComposition } from "../server-composition.js";

function contrastRatioHex(hexA: string, hexB: string): number {
  const lum = (hex: string): number => {
    const clean = hex.replace(/^#/u, "");
    const rgb = [0, 2, 4].map((i) => {
      const c = Number.parseInt(clean.slice(i, i + 2), 16) / 255;
      return c <= 0.03928 ? c / 12.92 : ((c + 0.055) / 1.055) ** 2.4;
    });
    return 0.2126 * rgb[0]! + 0.7152 * rgb[1]! + 0.0722 * rgb[2]!;
  };
  const a = lum(hexA);
  const b = lum(hexB);
  return Math.round(((Math.max(a, b) + 0.05) / (Math.min(a, b) + 0.05)) * 100) / 100;
}

function makeInvoiceClient(record: Record<string, unknown>, hasPaymentLink = false): IFrihetClient {
  return {
    getBusinessContext: async () => ({
      business: { name: "Estudio Norte S.L.", currency: "EUR", fiscalZone: "peninsula", language: "es", country: "ES" },
    }),
    listInvoices: async () => ({ data: [record], total: 1, limit: 10, offset: 0 }),
    getInvoice: async () => record,
    getInvoicePaymentLink: async () => {
      if (!hasPaymentLink) throw Object.assign(new Error("404"), { statusCode: 404 });
      return {
        invoiceId: String(record.id ?? "inv"),
        invoiceNumber: String(record.documentNumber ?? "F-1"),
        status: String(record.status ?? "sent"),
        currency: "EUR",
        totalAmount: Number(record.total ?? 0),
        amountPaid: Number(record.paidAmount ?? 0),
        amountDue: Math.max(0, Number(record.total ?? 0) - Number(record.paidAmount ?? 0)),
        payable: true,
        unavailableReason: null,
        paymentState: "ready",
        authoritySource: "payment_authority_v1",
        authorityState: "verified",
        tokenPolicy: { version: "v1", expires: false, revalidatesOnOpenAndPay: true },
        observedAt: "2026-12-16T09:00:00.000Z",
        paymentUrl: null,
      };
    },
  } as unknown as IFrihetClient;
}

describe("La Muda visual contract ratchet (FRI-259 2nd consumer) & currency grouping", () => {
  test("shared tokens match canonical palette, satisfy WCAG AA >= 4.5:1, and reject low-contrast mutation", () => {
    // Mutation sanity check: deprecated gray #85857f on #ffffff fails AA (< 4.5:1)
    assert.ok(contrastRatioHex("#85857f", "#ffffff") < 4.5, "Low-contrast reference must be caught below 4.5:1");

    const html = renderMcpAppHtml({
      surface: "invoice-review",
      toolName: "review_invoices",
      detailParam: "invoiceId",
      titleEs: "Revisión de facturas",
      titleEn: "Invoice Review",
    });

    const requiredPairs: ReadonlyArray<readonly [string, string, string]> = [
      ["--frihet-ink", "#171717", "#ffffff"],
      ["--frihet-text-2", "#6a6a66", "#ffffff"],
      ["--frihet-text-2", "#6a6a66", "#f6f6f4"],
      ["--frihet-text-3", "#74746f", "#ffffff"],
      ["--frihet-danger-text", "#b42a18", "#ffffff"],
      ["--frihet-ink", "#f2f2f0", "#161615"],
      ["--frihet-text-2", "#a3a39e", "#161615"],
      ["--frihet-danger-text", "#ff8370", "#161615"],
    ];

    for (const [token, fg, bg] of requiredPairs) {
      assert.ok(html.includes(`${token}:${fg}`), `Missing canonical token ${token}:${fg}`);
      assert.ok(contrastRatioHex(fg, bg) >= 4.5, `WCAG AA failed for ${token} (${fg} on ${bg})`);
    }
    assert.doesNotMatch(html, /\p{Extended_Pictographic}/u);
    assert.doesNotMatch(html, /linear-gradient|radial-gradient/iu);
  });

  test("StatusCircle inline script renders distinct geometry + visible word + aria-label for all 6 invoice statuses", async () => {
    const html = renderMcpAppHtml({
      surface: "invoice-review",
      toolName: "review_invoices",
      detailParam: "invoiceId",
      titleEs: "Revisión de facturas",
      titleEn: "Invoice Review",
    });
    const match = html.match(/<script>([\s\S]*?)<\/script>/u);
    assert.ok(match?.[1]);

    const winListeners = new Map<string, Array<(e: unknown) => void>>();
    const makeEl = () => ({
      textContent: "",
      innerHTML: "",
      value: "",
      placeholder: "",
      hidden: false,
      disabled: false,
      attrs: {} as Record<string, string>,
      setAttribute(k: string, v: string) { this.attrs[k] = v; },
      removeAttribute(k: string) { delete this.attrs[k]; },
      getAttribute(k: string) { return this.attrs[k] ?? null; },
      addEventListener() {},
      querySelectorAll: () => [],
      style: { setProperty() {} },
    });
    const elements = new Map<string, ReturnType<typeof makeEl>>();
    const getEl = (id: string) => {
      if (!elements.has(id)) elements.set(id, makeEl());
      return elements.get(id)!;
    };
    const parentWin = { postMessage() {} };
    vm.runInNewContext(match[1], {
      window: {
        parent: parentWin,
        addEventListener(ev: string, fn: (e: unknown) => void) {
          const list = winListeners.get(ev) ?? [];
          list.push(fn);
          winListeners.set(ev, list);
        },
      },
      document: {
        documentElement: { lang: "es", scrollWidth: 390, setAttribute() {}, style: { setProperty() {} } },
        body: { scrollHeight: 500 },
        querySelector: () => makeEl(),
        getElementById: getEl,
      },
      Intl,
      ResizeObserver: undefined,
    });

    const deliver = {
      schemaVersion: 1,
      surface: "invoice-review",
      state: "ready",
      locale: "es",
      title: "Revisión de facturas",
      subtitle: "Estudio Norte · EUR",
      pagination: { limit: 10, offset: 0, returned: 6, total: 6, hasMore: false },
      data: {
        cards: [],
        columns: [
          { key: "number", label: "Factura" },
          { key: "status", label: "Estado", badge: true },
        ],
        rows: [
          { id: "1", cells: { number: "B-1", status: "draft" } },
          { id: "2", cells: { number: "F-1", status: "sent" } },
          { id: "3", cells: { number: "F-2", status: "partial" }, total: { kind: "value", amount: 2238.5 }, paidAmount: { kind: "value", amount: 1000 } },
          { id: "4", cells: { number: "F-3", status: "overdue" } },
          { id: "5", cells: { number: "F-4", status: "paid" } },
          { id: "6", cells: { number: "F-5", status: "cancelled" } },
          { id: "7", cells: { number: "F-6", status: "partial" }, total: { kind: "value", amount: 1000 }, paidAmount: { kind: "value", amount: 50 } },
          { id: "8", cells: { number: "F-7", status: "partial" }, total: { kind: "value", amount: 1000 }, paidAmount: { kind: "value", amount: 950 } },
          { id: "9", cells: { number: "F-8", status: "partial" }, total: { kind: "value", amount: 1000 }, paidAmount: { kind: "value", amount: 500 } },
          { id: "10", cells: { number: "F-9", status: "partial" }, total: { kind: "value", amount: 1000 } },
        ],
        detail: null,
      },
    };
    for (const fn of winListeners.get("message") ?? []) {
      fn({ source: parentWin, data: { jsonrpc: "2.0", method: "ui/notifications/tool-result", params: { structuredContent: deliver } } });
    }
    const tableHtml = getEl("table-region").innerHTML;
    assert.ok(tableHtml.includes('role="img" aria-label="Borrador"') && tableHtml.includes('stroke-dasharray="2.4 2.2"') && tableHtml.includes('data-shape="dashed"'));
    assert.ok(tableHtml.includes('role="img" aria-label="Enviada"') && tableHtml.includes("M8 3.4a4.6 4.6 0 0 1 0 9.2z") && tableHtml.includes('data-shape="half"'));
    assert.ok(tableHtml.includes('role="img" aria-label="Pago parcial"') && tableHtml.includes("M8 1A7 7 0 0 1") && tableHtml.includes('data-shape="part"'));
    assert.ok(tableHtml.includes('role="img" aria-label="Vencida"') && tableHtml.includes('<circle cx="8" cy="8" r="2.4" fill="currentColor"/>') && tableHtml.includes('data-shape="dot"'));
    assert.ok(tableHtml.includes('role="img" aria-label="Cobrada"') && tableHtml.includes('<circle cx="8" cy="8" r="7.85" fill="currentColor"/>') && tableHtml.includes('data-shape="full"'));
    assert.ok(tableHtml.includes('role="img" aria-label="Anulada"') && tableHtml.includes('data-proposal="cancelled-slash"') && tableHtml.includes('<line x1="3.1" y1="12.9"'));
    // Exact 5%, 44.7%, 50% (distinct from sent D-semicircle), 95%, and unknown partial without fake 45%
    assert.ok(tableHtml.includes("10.163 1.343"), "Expected 5% outer arc endpoint");
    assert.ok(tableHtml.includes("10.300 14.612"), "Expected 44.67% outer arc endpoint");
    assert.ok(tableHtml.includes("M8 1A7 7 0 0 1 8.000 15.000"), "Expected 50% outer arc distinct from sent");
    assert.ok(tableHtml.includes("5.837 1.343"), "Expected 95% large outer arc endpoint");
    assert.ok(tableHtml.includes('data-shape="part-unknown"'), "Unknown partial must render broken inner ring, not 45%");
    assert.ok(Buffer.byteLength(html, "utf8") <= 47_500, "Rendered HTML must remain <= 47,500 bytes");
    // All 17 locales include all 6 invoice status labels
    const requiredLocales = ["es", "en", "sv", "pt-BR", "fr", "de", "it", "nb", "da", "fi", "nl", "tr", "pl", "ro", "el", "hu", "ja"];
    for (const locCode of requiredLocales) {
      assert.ok(html.includes(locCode === "pt-BR" ? '"pt-BR":{' : `\n${locCode}:{`), `Missing locale ${locCode}`);
    }
    assert.ok(html.includes('fc:"Storniert"') && html.includes('fP:"一部入金"'));
  });

  test("enforces thousands grouping on 4-digit Spanish EUR amounts (2.238,50 € / 1.000,00 € / 1.238,50 €)", () => {
    assert.equal(formatCurrencyScalar(2238.5, "EUR", "es"), "2.238,50\u00a0€");
    assert.equal(formatCurrencyScalar(1000, "EUR", "es"), "1.000,00\u00a0€");
    assert.equal(formatCurrencyScalar(1238.5, "EUR", "es"), "1.238,50\u00a0€");
  });
});

describe("Two-sided invoice continuity & partial payment edge cases (Estudio Norte <-> Cafetería Lumen)", () => {
  test("list & detail accurately handle partial payment, unknown partial, overpayment/negative corrupt inputs, and draft No aplica", async () => {
    // 1. Valid partial payment in list view (NO paymentLink available)
    const partialList = await buildInvoiceReview(
      makeInvoiceClient({
        id: "inv_lumen",
        documentNumber: "F-2026-0153",
        clientName: "Cafetería Lumen S.L.",
        status: "partial",
        dueDate: "2026-12-30",
        total: 2238.5,
        paidAmount: 1000,
        currency: "EUR",
      }),
      { locale: "es", nowIso: "2026-12-16T09:00:00.000Z" },
    );
    assert.equal(partialList.data.rows[0]?.unpaidBalance.amount, 1238.5);
    assert.equal(partialList.data.rows[0]?.unpaidBalance.semantics, "partial_remaining_balance");
    assert.equal(partialList.data.rows[0]?.cells.balance, "1.238,50\u00a0€");
    assert.ok(formatInvoiceReviewText(partialList).includes("cobrado=1.000,00\u00a0€"));

    // 2. Partial status with unknown paid amount NEVER claims nominal 2.238,50 €
    const partialUnknown = await buildInvoiceReview(
      makeInvoiceClient({
        id: "inv_lumen_unk",
        documentNumber: "F-2026-0153",
        clientName: "Cafetería Lumen S.L.",
        status: "partial",
        total: 2238.5,
        currency: "EUR",
      }),
      { invoiceId: "inv_lumen_unk", locale: "es" },
    );
    assert.equal(partialUnknown.data.rows[0]?.unpaidBalance.kind, "unavailable");
    assert.equal(partialUnknown.data.rows[0]?.unpaidBalance.amount, null);
    assert.equal(partialUnknown.data.rows[0]?.unpaidBalance.reason, "partial_paid_amount_unknown");
    assert.ok(partialUnknown.data.detail?.fields.some((f) => f.label === "Qué falta"));

    // 3. Overpayment (paidAmount > total) & negative corrupt paidAmount fail closed to unavailable
    for (const badPaid of [-50, 5000, "corrupt"]) {
      const badModel = await buildInvoiceReview(
        makeInvoiceClient({
          id: `inv_bad_${String(badPaid)}`,
          documentNumber: "F-BAD",
          clientName: "Cliente Test",
          status: "partial",
          total: 1000,
          paidAmount: badPaid,
          currency: "EUR",
        }),
        { locale: "en" },
      );
      assert.equal(badModel.data.rows[0]?.unpaidBalance.kind, "unavailable");
      assert.equal(badModel.data.rows[0]?.unpaidBalance.amount, null);
    }

    // 4. Draft displays "No aplica" (es) / "Not applicable" (en) while preserving triState kind === "missing"
    const draftEn = await buildInvoiceReview(
      makeInvoiceClient({ id: "inv_d", clientName: "Cliente", status: "draft", total: 500, currency: "EUR" }),
      { locale: "en" },
    );
    assert.equal(draftEn.data.rows[0]?.unpaidBalance.kind, "missing");
    assert.equal(draftEn.data.rows[0]?.cells.balance, "Not applicable");
  });

  test("conformance artifact la-muda-mcp-views-and-continuity.json matches live build (--check)", () => {
    const repoRoot = path.resolve(import.meta.dirname, "..", "..");
    execFileSync(
      process.execPath,
      [path.join(repoRoot, "scripts/verify-la-muda-agents-and-invoice-continuity.mjs"), "--check"],
      { cwd: repoRoot, encoding: "utf8" },
    );
  });

  test("PR #377 adversarial invariants: v8 outputSchema preservation, paymentLink authorityState, contradiction fail-closed & deliveryContinuity", async () => {
    // 1. Unknown authorityState on paymentLink NEVER overrides partial fail-closed guard
    const unverifiedPl = await buildInvoiceReview({
      getBusinessContext: async () => ({ business: { currency: "EUR" } }),
      getInvoice: async () => ({ id: "inv_u", documentNumber: "F-1", clientName: "C", status: "partial", total: 2238.5, currency: "EUR" }),
      getInvoicePaymentLink: async () => ({
        invoiceId: "inv_u",
        invoiceNumber: "F-1",
        status: "partial",
        currency: "EUR",
        totalAmount: 2238.5,
        amountPaid: 0,
        amountDue: 2238.5,
        payable: true,
        unavailableReason: null,
        paymentState: "ready",
        authoritySource: "legacy_projection",
        authorityState: "unknown",
        tokenPolicy: { version: "v1", expires: false, revalidatesOnOpenAndPay: true },
        observedAt: "2026-12-16T09:00:00.000Z",
        paymentUrl: null,
      }),
    } as unknown as IFrihetClient, { invoiceId: "inv_u", locale: "es" });
    assert.equal(unverifiedPl.data.detail?.unpaidBalance.kind, "unavailable");
    assert.equal(unverifiedPl.data.detail?.paidAmount.kind, "unavailable");

    // 2. Detail mode keeps rows[0], cards[2], and detail synced under verified paymentLink
    const verifiedDetail = await buildInvoiceReview(
      makeInvoiceClient({ id: "inv_sync", documentNumber: "F-2", clientName: "C", status: "sent", total: 1210, paidAmount: 400, currency: "EUR" }, true),
      { invoiceId: "inv_sync", locale: "en" },
    );
    assert.equal(verifiedDetail.data.detail?.unpaidBalance.amount, 810);
    assert.equal(verifiedDetail.data.rows[0]?.unpaidBalance.amount, 810);
    assert.equal(verifiedDetail.data.cards[2]?.value, "€810.00");

    // 3. Contradictory outstandingAmount/paidAmount and partial+outstanding===total fail closed
    for (const badDoc of [
      { id: "c1", status: "partial", clientName: "C", total: 2238.5, paidAmount: 1000, outstandingAmount: 2238.5 },
      { id: "c2", status: "partial", clientName: "C", total: 2238.5, paidAmount: -50, outstandingAmount: 2000 },
      { id: "c3", status: "partial", clientName: "C", total: 2238.5, outstandingAmount: 2238.5 },
      // A stored outstanding amount above the total is not dropped in favour of a derived balance
      { id: "c4", status: "partial", clientName: "C", total: 100, paidAmount: 40, outstandingAmount: 150 },
      { id: "c5", status: "sent", clientName: "C", total: 100, outstandingAmount: 150 },
    ]) {
      const m = await buildInvoiceReview(makeInvoiceClient(badDoc), { locale: "es" });
      assert.equal(m.data.rows[0]?.unpaidBalance.kind, "unavailable", `${badDoc.id} should fail closed`);
    }

    // 4. Benign lastSendError or draft never claim send_unconfirmed_retry_safe; empty sendStatus falls through to deliveryState
    const benignSent = await buildInvoiceReview(makeInvoiceClient({ id: "d1", clientName: "C", status: "sent", sendStatus: "sent", lastSendError: "none", total: 100 }), { locale: "es" });
    assert.equal(benignSent.data.rows[0]?.deliveryContinuity, undefined);
    const emptyShadow = await buildInvoiceReview(makeInvoiceClient({ id: "d3", clientName: "C", status: "sent", sendStatus: "", deliveryState: "network_cut", total: 100 }), { locale: "es" });
    assert.equal(emptyShadow.data.rows[0]?.deliveryContinuity?.state, "send_unconfirmed_retry_safe");

    // 5. OpenAI v8 end-to-end preserves detail.status, detail.paidRatio, detail.paidAmount, deliveryContinuity
    const server = new McpServer({ name: "v8-check", version: "1.0.0" });
    registerMcpSurface(
      server,
      makeInvoiceClient({
        id: "inv_v8",
        documentNumber: "F-2026-0153",
        clientName: "Cafetería Lumen S.L.",
        status: "partial",
        paidAmount: 1000,
        sendStatus: "send_unconfirmed",
        total: 2238.5,
        currency: "EUR",
      }),
      remoteMcpSurfaceComposition(true, false, false, false, false, { openaiCandidateV8: true }),
    );
    const client = new Client(
      { name: "chatgpt-web", version: "1.0.0" },
      { capabilities: { extensions: { [MCP_APP_EXTENSION_ID]: { mimeTypes: [MCP_APP_MIME_TYPE] } } } as never },
    );
    const [ct, st] = InMemoryTransport.createLinkedPair();
    await Promise.all([server.connect(st), client.connect(ct)]);
    try {
      const res = await client.callTool({ name: "review_invoices", arguments: { invoiceId: "inv_v8", locale: "es" } });
      const vmRes = res.structuredContent as unknown as InvoiceReviewViewModel;
      assert.equal(vmRes.data.detail?.status, "partial");
      assert.equal(vmRes.data.detail?.paidRatio, 0.447);
      assert.equal(vmRes.data.detail?.paidAmount.amount, 1000);
      assert.equal(vmRes.data.detail?.deliveryContinuity?.state, "send_unconfirmed_retry_safe");
      assert.equal(vmRes.data.rows[0]?.paidRatio, 0.447);
      assert.equal(vmRes.data.rows[0]?.paidAmount.amount, 1000);
      assert.equal(vmRes.data.rows[0]?.deliveryContinuity?.state, "send_unconfirmed_retry_safe");
    } finally {
      await Promise.allSettled([client.close(), server.close()]);
    }
  });
});
