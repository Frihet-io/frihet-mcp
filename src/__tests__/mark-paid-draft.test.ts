/**
 * `mark_invoice_paid` on a draft (#330). The API can mark an invoice that was never issued as paid by issuing it, with its
 * definitive number, and can bring back a cancelled one. The tool reads the invoice first and does not write in either case.
 */
import { after, before, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { FrihetClient } from "../client.js";
import { DemoFrihetClient } from "../demo-client.js";
import { initLangfuse } from "../observability.js";
import { localMcpSurfaceComposition, registerMcpSurface } from "../server-composition.js";

let server: Server, baseUrl: string;
let requests: string[] = [];
before(async () => {
  server = createServer((req, res) => {
    const [, id, action] = /\/invoices\/([^/]+)(\/paid)?$/.exec(new URL(req.url ?? "/", "http://localhost").pathname) ?? [];
    requests.push(`${req.method} ${id}${action ?? ""}`);
    res.setHeader("Content-Type", "application/json");
    if (id === "missing") return void res.writeHead(404).end(JSON.stringify({ error: "Invoice not found" }));
    if (id === "limited") return void res.writeHead(429, { "Retry-After": "0" }).end(JSON.stringify({ error: "rate_limit_exceeded" }));
    if (id === "broken") return void res.writeHead(500).end(JSON.stringify({ error: "Internal error" }));
    if (id === "denied") return void res.writeHead(403).end(JSON.stringify({ error: "Forbidden" }));
    const unreadable = ({ empty: "null", object: "{}", list: "[]", text: '"x"', nodata: '{"data":null}', nostatus: '{"id":"nostatus","total":121}', emptystatus: '{"id":"emptystatus","status":"","total":121}', arraystatus: '{"id":"arraystatus","status":["sent"],"total":121}' } as Record<string, string>)[id ?? ""];
    if (unreadable && !action) return void res.end(unreadable);
    res.end(JSON.stringify(action ? { success: true, status: "paid", paidAt: "2026-12-01" }
      : { id, status: id, clientName: "Acme", items: [], total: 121, issueDate: "2026-12-01" }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => new Promise<void>((resolve) => server.close(() => resolve())));
beforeEach(() => { requests = []; });

for (const claude of [false, true]) {
  describe(`mark_invoice_paid, ${claude ? "Claude" : "general"} profile (#330)`, () => {
    let client: Client, mcp: McpServer;
    before(async () => {
      initLangfuse({});
      mcp = new McpServer({ name: "mark-paid", version: "1.0.0" });
      registerMcpSurface(mcp, new FrihetClient("fri_test_key", baseUrl), localMcpSurfaceComposition(false, true, claude));
      client = new Client({ name: "mark-paid-test", version: "1.0.0" });
      const [ct, st] = InMemoryTransport.createLinkedPair();
      await Promise.all([client.connect(ct), mcp.connect(st)]);
      await client.listTools();
    });
    after(() => Promise.allSettled([client.close(), mcp.close()]));
    const pay = (id: string) => client.callTool({ name: "mark_invoice_paid", arguments: { id, paidDate: "2026-12-01" } });

    for (const status of ["draft", "cancelled"]) test(`${status}: refused before any write, and the answer says why and what to do`, async () => {
      const result = await pay(status);
      assert.equal(result.isError, true);
      assert.deepEqual(requests, [`GET ${status}`]);
      const text = JSON.stringify(result.content);
      for (const part of [/No action was performed/, /definitive number/, /ask the user before issuing it/, /does not mark cancelled invoices or credit notes/]) assert.match(text, part);
    });

    test("an issued invoice is marked as paid", async () => {
      for (const status of ["sent", "overdue", "partial", "paid"]) {
        requests = [];
        const result = await pay(status);
        assert.notEqual(result.isError, true, status);
        assert.deepEqual(requests, [`GET ${status}`, `POST ${status}/paid`]);
        assert.equal((result.structuredContent as { status: string }).status, "paid");
      }
    });

    test("an invoice that cannot be read is not marked as paid, and the answer does not say that it may have been", async () => {
      for (const [id, expected] of [["missing", /not found|NOT_FOUND/i], ["denied", /denied/i], ...["limited", "broken", "empty", "object", "list", "text", "nodata", "nostatus", "emptystatus", "arraystatus", "scheduled", "Sent"].map((id) => [id, /could not (?:be )?read (?:this invoice )?or (?:its status was not recognised|did not recognise its status)/] as const)] as const) {
        requests = [];
        const result = await pay(id);
        assert.equal(result.isError, true, id);
        assert.ok(requests.length > 0 && requests.every((r) => r === `GET ${id}`), requests.join()); // the client repeats a 429
        const text = JSON.stringify(result.content);
        assert.match(text, expected, id);
        if (id !== "missing" && id !== "denied") {
          // The whole unread answer, both languages on the general profile, with the advice
          const answer = (result.content as Array<{ text: string }>).map((block) => block.text).join("\n");
          assert.ok(answer.includes(claude
            ? "INVOICE_UNREAD: Frihet could not read this invoice or did not recognise its status, so it was not marked as paid. No action was performed. Try again later, or check the invoice in Frihet."
            : "Error: this invoice could not be read or its status was not recognised, so it was not marked as paid. No action was performed. Try again later, or check the invoice in Frihet. / " +
              "Error: no se pudo leer esta factura o no se reconoció su estado, así que no se marcó como pagada. No se realizó ninguna acción. Inténtalo más tarde o revisa la factura en Frihet."), id);
        }
        assert.doesNotMatch(text, /could not (?:complete or )?confirm/, id);
        assert.equal(result._meta?.["io.frihet/operationOutcomeUnknown"], undefined, id);
      }
    });
  });
}

test("demo mode: an example invoice that was sent can be marked as paid, and a draft cannot", async () => {
  const mcp = new McpServer({ name: "mark-paid-demo", version: "1.0.0" }), client = new Client({ name: "mark-paid-demo-test", version: "1.0.0" });
  const demo = new DemoFrihetClient();
  registerMcpSurface(mcp, demo, localMcpSurfaceComposition(false, true, false));
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await Promise.all([client.connect(ct), mcp.connect(st)]);
  try {
    for (const [status, refused] of [["sent", false], ["draft", true]] as const) {
      const example = (await demo.listInvoices({ status })).data[0]!;
      const result = await client.callTool({ name: "mark_invoice_paid", arguments: { id: example.id as string } });
      assert.equal(result.isError === true, refused, status);
    }
  } finally { await Promise.allSettled([client.close(), mcp.close()]); }
});
