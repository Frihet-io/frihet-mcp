/**
 * OpenAI Connector v7 / Package 1.0.3 candidate tests (#4541, #4299, #321).
 */

import assert from "node:assert/strict";
import { describe, test } from "node:test";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

import type { IFrihetClient } from "../client-interface.js";
import { OPENAI_ALLOWED_TOOL_COUNT } from "../openai-profile.js";
import { OPENAI_V7_ALLOWED_TOOL_COUNT } from "../openai-v7/openai-v7-profile.js";
import { localMcpSurfaceComposition, registerMcpSurface } from "../server-composition.js";

function makeV7MockClient(overrides: Partial<IFrihetClient> = {}): IFrihetClient {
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

async function connectOpenAiServer(api: IFrihetClient, openaiCandidateV7: boolean) {
  const server = new McpServer({ name: "openai-v7-test", version: "1.0.3" });
  registerMcpSurface(
    server,
    api,
    localMcpSurfaceComposition(true, false, false, false, false, { openaiCandidateV7 }),
  );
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

describe("OpenAI Connector v7 / 1.0.3 candidate (#4541, #4299, #321)", () => {
  test("exposes 37 tools when opt-in enabled while keeping default OpenAI profile frozen at 33", async () => {
    const v6Conn = await connectOpenAiServer(makeV7MockClient(), false);
    const v7Conn = await connectOpenAiServer(makeV7MockClient(), true);
    try {
      const v6Tools = await v6Conn.client.listTools();
      assert.equal(v6Tools.tools.length, OPENAI_ALLOWED_TOOL_COUNT);
      assert.equal(v6Tools.tools.some((t) => t.name === "search_clients"), false);

      const v7Tools = await v7Conn.client.listTools();
      assert.equal(v7Tools.tools.length, OPENAI_V7_ALLOWED_TOOL_COUNT);
      for (const expectedName of [
        "search_clients",
        "search_vendors",
        "get_daily_operational_brief",
        "get_business_period_summary",
      ]) {
        assert.ok(v7Tools.tools.some((t) => t.name === expectedName), `Missing ${expectedName} in v7`);
      }

      const createInv = v7Tools.tools.find((t) => t.name === "create_invoice");
      assert.ok(createInv, "create_invoice missing");
      const props = (createInv.inputSchema as { properties?: Record<string, unknown> }).properties ?? {};
      const required = (createInv.inputSchema as { required?: string[] }).required ?? [];
      assert.ok("clientId" in props);
      assert.ok("irpfRate" in props);
      assert.ok("idempotencyKey" in props);
      assert.ok("createClientIfMissing" in props);
      assert.equal("clientTaxId" in props, false);
      assert.equal("status" in props, false);
      assert.equal("seriesId" in props, false);
      assert.equal(required.includes("clientName"), false);

      assert.throws(
        () =>
          registerMcpSurface(
            new McpServer({ name: "invalid", version: "1.0.3" }),
            makeV7MockClient(),
            localMcpSurfaceComposition(false, false, false, false, false, { openaiCandidateV7: true }),
          ),
        /FRIHET_OPENAI_MODE=true/,
      );
    } finally {
      await Promise.all([v6Conn.close(), v7Conn.close()]);
    }
  });

  test("authoritative IRPF breakdown (2000 + 7% IGIC - 7% IRPF = 2000.00) & unknown withholding fail closed", async () => {
    const receivedCalls: Array<{ payload: Record<string, unknown>; idempotencyKey?: string }> = [];
    const { client, close } = await connectOpenAiServer(
      makeV7MockClient({
        createInvoice: async (payload, idempotencyKey) => {
          receivedCalls.push({ payload, idempotencyKey });
          return {
            id: idempotencyKey === "idem-draft-0001" ? "inv_v7_1" : "inv_v7_2",
            documentNumber: "F2026-0301",
            clientId: String(payload.clientId ?? "cli_1"),
            clientName: "Estudio Canarias SL",
            status: "draft",
            currency: "EUR",
            issueDate: "2026-12-14",
            dueDate: "2027-01-14",
            items: payload.items,
            taxRate: payload.taxRate,
            irpfRate: payload.irpfRate,
            clientTaxId: "B12345678",
            iban: "ES9121000418450200051332",
            notes: "Cuenta cliente B12345678 IBAN ES9121000418450200051332",
          };
        },
        getInvoice: async (id) =>
          id === "inv_v7_1"
            ? {
                id,
                documentNumber: "F2026-0301",
                clientId: "cli_canarias",
                clientName: "Estudio Canarias SL",
                status: "sent",
                currency: "EUR",
                items: [{ description: "Consultoría fiscal", quantity: 1, unitPrice: 2000 }],
                taxRate: 7,
                irpfRate: 7,
                clientTaxId: "B12345678",
              }
            : {
                id,
                documentNumber: "F2026-0302",
                clientId: "cli_canarias",
                clientName: "Estudio Canarias SL",
                status: "sent",
                currency: "EUR",
                items: [{ description: "Anticipo obra", quantity: 1, unitPrice: 2000 }],
                taxRate: 7,
                prepayment: 200,
              },
        listInvoices: async () => ({
          data: [
            {
              id: "inv_list_unknown",
              documentNumber: "F2026-0303",
              clientId: "cli_canarias",
              clientName: "Estudio Canarias SL",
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
      }),
      true,
    );

    try {
      const created = await client.callTool({
        name: "create_invoice",
        arguments: {
          clientId: "cli_canarias",
          items: [{ description: "Consultoría fiscal", quantity: 1, unitPrice: 2000 }],
          taxRate: 7,
          irpfRate: 7,
          idempotencyKey: "idem-draft-0001",
          confirm: true,
        },
      });
      assert.equal(created.isError, undefined);
      assert.equal(receivedCalls[0]?.idempotencyKey, "idem-draft-0001");
      assert.equal(receivedCalls[0]?.payload.irpfRate, 7);
      assert.equal(receivedCalls[0]?.payload.status, "draft");

      const sc = created.structuredContent as Record<string, unknown>;
      assert.equal(sc.total, 2000);
      assert.equal("clientTaxId" in sc, false);
      assert.equal("irpfRate" in sc, false);
      const fb = sc.fiscalBreakdown as Record<string, unknown>;
      assert.deepEqual(fb, {
        currency: "EUR",
        subtotal: 2000,
        discountAmount: 0,
        indirectTaxRate: 7,
        indirectTaxAmount: 140,
        surchargeRate: 0,
        surchargeAmount: 0,
        withholdingStatus: "applied",
        withholdingRatePct: 7,
        withholdingAmount: 140,
        netTotal: 2000,
        unpaidBalanceDeterminable: false,
        provenance: "derived_from_items",
      });
      assert.ok(!String(sc.notes ?? "").includes("B12345678"));
      assert.ok(!String(sc.notes ?? "").includes("ES9121000418450200051332"));

      // Missing both clientId and clientName fails before hitting backend
      const missingClient = await client.callTool({
        name: "create_invoice",
        arguments: {
          items: [{ description: "Consultoría", quantity: 1, unitPrice: 100 }],
          confirm: true,
        },
      });
      assert.equal(missingClient.isError, true);
      assert.ok(firstText(missingClient).includes("clientId"));

      // Replay with identical idempotencyKey vs distinct key propagates cleanly
      const replay = await client.callTool({
        name: "create_invoice",
        arguments: {
          clientId: "cli_canarias",
          items: [{ description: "Consultoría fiscal", quantity: 1, unitPrice: 2000 }],
          taxRate: 7,
          irpfRate: 7,
          idempotencyKey: "idem-draft-0001",
          confirm: true,
        },
      });
      assert.equal((replay.structuredContent as Record<string, unknown>).id, "inv_v7_1");

      const distinct = await client.callTool({
        name: "create_invoice",
        arguments: {
          clientId: "cli_canarias",
          items: [{ description: "Consultoría fiscal", quantity: 1, unitPrice: 2000 }],
          taxRate: 7,
          irpfRate: 7,
          idempotencyKey: "idem-draft-0002",
          confirm: true,
        },
      });
      assert.equal((distinct.structuredContent as Record<string, unknown>).id, "inv_v7_2");

      // get_invoice with prepayment sets withholdingStatus = "unknown" and netTotal = null
      const unknownInv = await client.callTool({ name: "get_invoice", arguments: { id: "inv_v7_2" } });
      const unknownSc = unknownInv.structuredContent as Record<string, unknown>;
      assert.equal(unknownSc.total, undefined);
      assert.equal((unknownSc.fiscalBreakdown as Record<string, unknown>).withholdingStatus, "unknown");
      assert.equal((unknownSc.fiscalBreakdown as Record<string, unknown>).netTotal, null);

      // list_invoices partial row without total or irpfRate preserves withholdingStatus = "unknown" & omits total
      const listed = await client.callTool({ name: "list_invoices", arguments: {} });
      const row = (listed.structuredContent as { data: Array<Record<string, unknown>> }).data[0]!;
      assert.equal(row.total, undefined);
      assert.equal((row.fiscalBreakdown as Record<string, unknown>).withholdingStatus, "unknown");
      assert.equal((row.fiscalBreakdown as Record<string, unknown>).netTotal, null);
    } finally {
      await close();
    }
  });

  test("4 homonyms -> search_clients -> clientId disambiguation, NIF query refusal & cross-workspace 403", async () => {
    const clients = [
      { id: "cli_1", name: "Grupo Norte Consulting", stage: "active", city: "Madrid", totalInvoiced: 12000, taxId: "B11111111" },
      { id: "cli_2", name: "Grupo Norte Logistics", stage: "lead", city: "Bilbao", totalInvoiced: 0, taxId: "B22222222" },
      { id: "cli_3", name: "Grupo Norte Tech", stage: "active", city: "Valencia", totalInvoiced: 5400, taxId: "B33333333" },
      { id: "cli_4", name: "Grupo Norte Retail", stage: "inactive", city: "Sevilla", totalInvoiced: 900, taxId: "B44444444" },
    ];
    const { client, close } = await connectOpenAiServer(
      makeV7MockClient({
        listClients: async () => ({ data: clients, total: clients.length, limit: 100, offset: 0 }),
        createInvoice: async (payload) => {
          if (payload.clientId === "cli_foreign_ws") {
            throw { statusCode: 403, errorCode: "CLIENT_FORBIDDEN", message: "Client does not belong to workspace" };
          }
          if (!payload.clientId && String(payload.clientName).includes("Grupo Norte")) {
            throw { statusCode: 409, errorCode: "CLIENT_NAME_AMBIGUOUS", message: "CLIENT_NAME_AMBIGUOUS: 4 matches" };
          }
          return {
            id: "inv_resolved",
            documentNumber: "F2026-0400",
            clientId: payload.clientId ?? "cli_3",
            clientName: "Grupo Norte Tech",
            status: "draft",
            currency: "EUR",
            issueDate: "2026-12-14",
            dueDate: "2027-01-14",
            items: payload.items,
            taxRate: payload.taxRate ?? 21,
            irpfRate: payload.irpfRate ?? 0,
          };
        },
      }),
      true,
    );

    try {
      // 1. Ambiguous clientName -> v7 guidance points directly to search_clients + clientId
      const ambiguous = await client.callTool({
        name: "create_invoice",
        arguments: {
          clientName: "Grupo Norte",
          items: [{ description: "Auditoría", quantity: 1, unitPrice: 500 }],
          confirm: true,
        },
      });
      assert.equal(ambiguous.isError, true);
      assert.ok(firstText(ambiguous).includes("search_clients"));
      assert.ok(firstText(ambiguous).includes("clientId"));

      // 2. NIF search query refused fail-closed
      const nifSearch = await client.callTool({
        name: "search_clients",
        arguments: { query: "B11111111" },
      });
      assert.equal(nifSearch.isError, true);
      assert.ok(firstText(nifSearch).includes("commercial name only"));

      // 3. Commercial search returns 4 homonyms without taxId
      const searchRes = await client.callTool({
        name: "search_clients",
        arguments: { query: "Grupo Norte" },
      });
      assert.equal(searchRes.isError, undefined);
      const searchSc = searchRes.structuredContent as { matchStatus: string; matches: Array<Record<string, unknown>> };
      assert.equal(searchSc.matchStatus, "ambiguous");
      assert.equal(searchSc.matches.length, 4);
      for (const m of searchSc.matches) {
        assert.equal("taxId" in m, false);
      }

      // 4. Create invoice with resolved clientId
      const okRes = await client.callTool({
        name: "create_invoice",
        arguments: {
          clientId: "cli_3",
          items: [{ description: "Auditoría", quantity: 1, unitPrice: 500 }],
          taxRate: 21,
          irpfRate: 15,
          idempotencyKey: "idem-resolved-cli3",
          confirm: true,
        },
      });
      assert.equal(okRes.isError, undefined);
      assert.equal((okRes.structuredContent as Record<string, unknown>).clientId, "cli_3");

      // 5. Cross-workspace clientId refused cleanly (no silent fallback)
      const crossWs = await client.callTool({
        name: "create_invoice",
        arguments: {
          clientId: "cli_foreign_ws",
          items: [{ description: "Auditoría", quantity: 1, unitPrice: 500 }],
          confirm: true,
        },
      });
      assert.equal(crossWs.isError, true);

      // 6. Invalid idempotencyKey charset rejected at schema boundary
      const badIdem = await client.callTool({
        name: "create_invoice",
        arguments: {
          clientId: "cli_3",
          items: [{ description: "Auditoría", quantity: 1, unitPrice: 500 }],
          idempotencyKey: "bad/key?chars",
          confirm: true,
        },
      });
      assert.equal(badIdem.isError, true);

      // 7. create_quote supports clientId-only + irpfRate without v6 omission notice
      const quoteClient = await connectOpenAiServer(
        makeV7MockClient({
          createQuote: async (payload) => ({
            id: "quo_v7_1",
            documentNumber: "P2026-0001",
            clientId: String(payload.clientId),
            clientName: "Grupo Norte Tech",
            status: "draft",
            currency: "EUR",
            issueDate: "2026-12-14",
            items: payload.items,
            taxRate: payload.taxRate ?? 7,
            irpfRate: payload.irpfRate ?? 7,
          }),
        }),
        true,
      );
      try {
        const quoteOk = await quoteClient.client.callTool({
          name: "create_quote",
          arguments: {
            clientId: "cli_3",
            items: [{ description: "Proyecto", quantity: 1, unitPrice: 2000 }],
            taxRate: 7,
            irpfRate: 7,
            confirm: true,
          },
        });
        assert.equal(quoteOk.isError, undefined);
        const quoteText = firstText(quoteOk);
        assert.ok(quoteText.includes("2000.00 EUR"));
        assert.ok(!quoteText.includes("does not accept IRPF"));

        const quoteMissing = await quoteClient.client.callTool({
          name: "create_quote",
          arguments: {
            items: [{ description: "Proyecto", quantity: 1, unitPrice: 100 }],
            confirm: true,
          },
        });
        assert.equal(quoteMissing.isError, true);
      } finally {
        await quoteClient.close();
      }
    } finally {
      await close();
    }
  });
});
