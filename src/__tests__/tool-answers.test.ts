/**
 * Every tool, called through the official client, which checks each answer against the output schema that the tool
 * published and throws the whole answer away when it does not match.
 *
 * Three kinds of answer got lost that way: the ones of the demo mode for records it has only in part, the errors that carry
 * data, and the ones where the Claude privacy filter filled a field that was absent.
 */
import { after, before, describe, test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod/v4";
import { FrihetClient } from "../client.js";
import type { IFrihetClient } from "../client-interface.js";
import { DemoFrihetClient } from "../demo-client.js";
import * as fixtures from "../demo-fixtures.js";
import { initLangfuse } from "../observability.js";
import { localMcpSurfaceComposition, registerMcpSurface } from "../server-composition.js";

type Row = Record<string, unknown>;
type JsonSchema = { type?: string; enum?: unknown[]; const?: unknown; anyOf?: JsonSchema[]; items?: JsonSchema; properties?: Record<string, JsonSchema>; required?: string[]; minimum?: number };

const PROFILES = [
  ["general", localMcpSurfaceComposition(false, true)], ["claude", localMcpSurfaceComposition(false, true, true)],
  ["openai", localMcpSurfaceComposition(true, false)], ["google", localMcpSurfaceComposition(false, false, false, true)],
  ["muse", localMcpSurfaceComposition(false, false, false, false, true)],
  ["openai v7", localMcpSurfaceComposition(true, false, false, false, false, { openaiCandidateV7: true })],
  ["openai v8", localMcpSurfaceComposition(true, false, false, false, false, { openaiCandidateV8: true })],
  ["claude next", localMcpSurfaceComposition(false, false, true, false, false, { claudeCandidateNext: true })],
  ["apps", localMcpSurfaceComposition(false, false, false, false, false, { mcpAppsMode: true })],
] as const;

/** The kinds of record that the demo has, and an id of each. */
const IDS: Array<[RegExp, string]> = [[/client/i, "demo_cli_001"], [/invoice|document/i, "demo_inv_001"], [/expense/i, "demo_exp_001"],
  [/product/i, "demo_prd_001"], [/vendor/i, "demo_ven_001"], [/purchase/i, "demo_po_001"], [/quote/i, "demo_quo_001"],
  [/transaction/i, "demo_txn_001"], [/account/i, "demo_bank_001"]];

/** The required arguments of a tool, with values of the kind that each one asks for. */
function exampleArguments(tool: string, schema: JsonSchema): Row {
  const value = (key: string, s: JsonSchema): unknown => {
    if (s.enum) return s.enum[0];
    if (s.const !== undefined) return s.const;
    if (s.anyOf) return value(key, s.anyOf[0]!);
    if (s.type === "number" || s.type === "integer") return Math.max(1, s.minimum ?? 1);
    if (s.type === "boolean") return true;
    if (s.type === "array") return [value(key, s.items ?? { type: "string" })];
    if (s.type === "object") return object(s);
    if (tool === "describe_tool") return "get_client";
    if (/countryCode/i.test(key)) return "ES";
    if (/url/i.test(key)) return "https://example.com/hook";
    if (/email/i.test(key)) return "a@example.com";
    if (/month|period/i.test(key)) return "2026-07";
    if (/date|^from$|^to$|check(?:In|Out)|At$|start|end/i.test(key)) return "2026-07-03";
    return IDS.find(([kind]) => kind.test(key === "id" ? tool : key))?.[1] ?? "demo_other_001";
  };
  const object = (s: JsonSchema): Row => Object.fromEntries((s.required ?? []).map((key) => [key, value(key, s.properties![key]!)]));
  // What some tools ask for and their schema does not say: a client for a new document, and something to change in an edit.
  const keys = Object.keys(schema.properties ?? {});
  const change = tool.startsWith("update_") ? ["description", "phone", "notes"].find((key) => keys.includes(key)) : undefined;
  const optional = keys.filter((key) => key === "confirm" || key === change || (key === "clientName" && tool.startsWith("create_")));
  return { ...object(schema), ...Object.fromEntries(optional.map((key) => [key, value(key, schema.properties![key]!)])), ...(tool === "update_deposit" ? { amount: 5 } : {}) };
}

const NOT_FOUND_TEXT = /404|not.?found|could not be found|did not find|not deployed|submission is stored/i;

let api: Server, baseUrl: string, requests = 0;
before(async () => {
  initLangfuse({});
  api = createServer((req, res) => {
    requests++;
    req.resume();
    res.writeHead(404, { "content-type": "application/json" });
    res.end(JSON.stringify({ error: "Record not found" }));
  });
  await new Promise<void>((resolve) => api.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${(api.address() as AddressInfo).port}`;
});
after(() => new Promise<void>((resolve) => api.close(() => resolve())));

test("the data of an error is kept when the client accepts it, and only then", async () => {
  const mcp = new McpServer({ name: "probe", version: "1.0.0" }), client = new Client({ name: "probe-test", version: "1.0.0" });
  registerMcpSurface(mcp, new DemoFrihetClient(), localMcpSurfaceComposition(false, true));
  const code = z.string().optional(), detail = z.string().optional();
  const probes: Array<[string, z.ZodTypeAny | undefined, Row, boolean]> = [
    ["probe_fits", z.object({ code, detail }), { detail: "b", code: "a" }, true], // the order of the keys does not matter
    ["probe_closed", z.object({ code }), { code: "a", extra: 1 }, false],
    ["probe_nested", z.object({ row: z.object({ code }) }), { row: { code: "a", extra: 1 } }, false],
    ["probe_open", z.object({ code }).passthrough(), { code: "a", extra: 1 }, true],
    ["probe_wrong", z.object({ code }), { code: 1 }, false],
    ["probe_free", undefined, { anything: 1 }, true],
  ];
  for (const [name, outputSchema, data] of probes) {
    mcp.registerTool(name, { description: name, inputSchema: {}, ...(outputSchema ? { outputSchema } : {}) } as Parameters<typeof mcp.registerTool>[1],
      (async () => ({ isError: true, content: [{ type: "text", text: `why ${name}` }], structuredContent: data })) as never);
  }
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await Promise.all([client.connect(ct), mcp.connect(st)]);
  try {
    await client.listTools();
    for (const [name, , data, kept] of probes) {
      const result = await client.callTool({ name, arguments: {} });
      assert.deepEqual([result.isError, (result.content as Array<{ text: string }>)[0]!.text, result.structuredContent], [true, `why ${name}`, kept ? data : undefined], name);
    }
  } finally { await Promise.allSettled([client.close(), mcp.close()]); }
});

for (const [profile, composition] of PROFILES) {
  describe(`Every tool through the official client: ${profile}`, () => {
    const withClient = async (backend: IFrihetClient, run: (client: Client, tools: Awaited<ReturnType<Client["listTools"]>>["tools"]) => Promise<void>) => {
      const mcp = new McpServer({ name: "answers", version: "1.0.0" }), client = new Client({ name: "answers-test", version: "1.0.0" });
      registerMcpSurface(mcp, backend, composition);
      const [ct, st] = InMemoryTransport.createLinkedPair();
      await Promise.all([client.connect(ct), mcp.connect(st)]);
      try { await run(client, (await client.listTools()).tools); } finally { await Promise.allSettled([client.close(), mcp.close()]); }
    };

    test("demo mode: the client accepts every answer, and only a missing record or an absent backend is an error", async () => {
      await withClient(new DemoFrihetClient(), async (client, tools) => {
        const missing: string[] = [], refused: string[] = [];
        for (const tool of tools) {
          const args = exampleArguments(tool.name, tool.inputSchema as JsonSchema);
          const result = await client.callTool({ name: tool.name, arguments: args });
          const text = JSON.stringify(result.content);
          assert.doesNotMatch(text, /-32602|reviewed output contract/, `${tool.name} ${JSON.stringify(args)}`);
          if (!result.isError) continue;
          if (/not.found/i.test(text)) missing.push(tool.name);
          else if (!/not deployed|not yet|unavailable|no disponible/i.test(text)) refused.push(`${tool.name} ${JSON.stringify(args)}: ${text}`);
        }
        // The demo has no deposits, reservations, sales, channels, time entries, kitchen tickets or recurring invoices.
        const expected = ["get_deposit", "get_kitchen_ticket", "get_recurring_invoice", "get_reservation", "get_sale", "get_time_entry", "refund_sale", "sync_channel", "update_deposit", "update_kitchen_ticket", "update_recurring_invoice", "update_time_entry"];
        assert.deepEqual(refused, []);
        assert.deepEqual(missing.sort(), expected.filter((name) => tools.some((tool) => tool.name === name)));
      });
    });

    test("demo mode: an edit keeps the rest of the example record, and an unknown record is not invented", async () => {
      await withClient(new DemoFrihetClient(), async (client, tools) => {
        const names = tools.map((tool) => tool.name);
        for (const name of ["get_client", "get_invoice", "get_expense"].filter((tool) => names.includes(tool))) {
          const unknown = await client.callTool({ name, arguments: { id: "demo_unknown" } });
          assert.equal(unknown.isError, true, name);
          assert.match(JSON.stringify(unknown.content), /not.found/i, name);
        }
        const openai = profile.startsWith("openai");
        if (names.includes("update_invoice")) {
          const items = [{ description: "Hora", quantity: 2, unitPrice: 50 }]; // demo_inv_009: 1.800 + 21 % - 15 %
          const edits: Array<[string, Row, Row]> = [
            ["demo_inv_001", { items }, { subtotal: 100, taxAmount: 21, total: 121, clientName: fixtures.demoInvoices[0]!.clientName }],
            ["demo_inv_009", { irpfRate: 0 }, { irpfAmount: 0, total: 2178 }],
            ["demo_inv_009", { irpfRate: 7 }, { irpfAmount: 126, total: 2052 }],
            ["demo_inv_001", { items, discountRate: 10 }, { subtotal: 100, taxAmount: 18.9, total: 108.9 }],
            ["demo_inv_001", { items, equivalenceSurchargeRate: 5.2 }, { taxAmount: 21, total: 126.2 }],
            ["demo_inv_001", { items, discountRate: 5, taxRate: 4 }, { taxAmount: 3.8, total: 98.8 }],
            ["demo_inv_001", { items: [{ description: "Hora", quantity: 1, unitPrice: 11.03 }], discountRate: 10 }, { taxAmount: 2.09, total: 12.02 }], // the base is rounded before the tax
            ["demo_inv_009", { discountRate: 10 }, { subtotal: 1800, taxAmount: 340.2, irpfAmount: 243, total: 1717.2 }],
            ["demo_inv_009", { taxRate: 10 }, { taxAmount: 180, total: 1710 }],
            ["demo_inv_001", { items, prepayment: 10 }, { taxAmount: 21, total: 111 }],
            ["demo_inv_009", { prepayment: 100 }, { subtotal: 1800, total: 1808 }],
            ["demo_inv_001", { clientId: "demo_cli_002", clientName: "Otro nombre" }, { clientName: "Otro nombre" }],
            ["demo_inv_001", { clientId: "demo_cli_002" }, { clientName: fixtures.demoClients.find((row) => row.id === "demo_cli_002")!.name }],
          ];
          for (const [id, change, expected] of edits) {
            const { structuredContent } = await client.callTool({ name: "update_invoice", arguments: { id, ...change } });
            assert.deepEqual(Object.fromEntries(Object.keys(expected).map((key) => [key, (structuredContent as Row)[key]])), expected, JSON.stringify(change));
          }
        }
        if (names.includes("update_quote")) {
          const { structuredContent } = await client.callTool({ name: "update_quote", arguments: { id: "demo_quo_001", taxRate: 10 } });
          assert.equal((structuredContent as Row).total, 5280);
        }
        if (names.includes("create_invoice")) {
          const second = fixtures.demoClients.find((row) => row.id === "demo_cli_002")!;
          const create = async (who: Row) => (await client.callTool({ name: "create_invoice", arguments: { ...who, items: [{ description: "Hora", quantity: 2, unitPrice: 50 }], ...(openai ? { confirm: true } : {}) } })).structuredContent as Row;
          assert.equal((await create({ clientName: second.name })).clientId, second.id);
          if (profile !== "openai") assert.equal((await create({ clientId: second.id })).clientName, second.name); // OpenAI v6 asks for the name
          const structuredContent = await create({ clientName: "Ana", ...(openai ? {} : { createClientIfMissing: true }) });
          if (profile !== "openai") assert.equal(structuredContent.total, 121); // the OpenAI v6 output has no total
          assert.ok(!("createClientIfMissing" in structuredContent));
          const { documentNumber, invoiceNumber } = structuredContent as Row;
          assert.deepEqual([documentNumber, invoiceNumber], openai ? [undefined, "DEMO-F-0001"] : [undefined, undefined]); // only OpenAI numbers a draft
        }
        if (names.includes("verifactu_resubmit")) {
          const { structuredContent } = await client.callTool({ name: "verifactu_resubmit", arguments: { invoiceId: "demo_inv_001", confirm: true } });
          assert.equal((structuredContent as Row).status, "pending");
        }
        if (!names.includes("update_client")) return;
        const result = await client.callTool({ name: "update_client", arguments: { id: "demo_cli_001", phone: "600000000", ...(openai ? { confirm: true } : {}) } });
        const edited = result.structuredContent as Row;
        assert.deepEqual([edited.name, edited.phone], [fixtures.demoClients.find((row) => row.id === "demo_cli_001")!.name, "600000000"]);
        if (!openai) assert.match(edited._demoNotice as string, /not persisted/);
      });
    });

    if (profile.startsWith("openai")) test("a write that breaks after it was sent still says that it may have completed", async () => {
      const backend = new FrihetClient("fri_test_key", baseUrl);
      backend.createClient = async () => { throw new TypeError("the API answered something else"); };
      await withClient(backend, async (client) => {
        const result = await client.callTool({ name: "create_client", arguments: { name: "Ana", confirm: true } });
        assert.match(JSON.stringify(result.content), /may already have completed this write/);
        assert.equal(result._meta?.["io.frihet/operationMayHaveCompleted"], true);
      });
    });

    test("when the API answers 404, the text of the error says so", async () => {
      await withClient(new FrihetClient("fri_test_key", baseUrl), async (client, tools) => {
        let errors = 0;
        for (const tool of tools) {
          const sent = requests;
          const result = await client.callTool({ name: tool.name, arguments: exampleArguments(tool.name, tool.inputSchema as JsonSchema) });
          if (result.isError !== true || requests === sent) continue; // refused before any request
          errors++;
          assert.match((result.content as Array<{ text: string }>)[0]!.text, NOT_FOUND_TEXT, tool.name);
        }
        assert.ok(errors > tools.length / 2, `${errors} of ${tools.length}`);
      });
    });
  });
}
