/**
 * `mark_invoice_paid` on a draft (#330). The API marks an invoice that was never issued as paid by issuing it: it gets its
 * definitive number and cannot be deleted any more. The tool reads the invoice first and refuses a draft without writing.
 */
import { after, before, beforeEach, describe, test } from "node:test";
import assert from "node:assert/strict";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { FrihetClient } from "../client.js";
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

    test("a draft is refused before any write, and the answer says why and what to do", async () => {
      const result = await pay("draft");
      assert.equal(result.isError, true);
      assert.deepEqual(requests, ["GET draft"]);
      const text = JSON.stringify(result.content);
      assert.match(text, /still a draft/);
      assert.match(text, /definitive number/);
      assert.match(text, /No action was performed/);
    });

    test("an issued invoice is marked as paid", async () => {
      for (const status of ["sent", "overdue", "partial"]) {
        requests = [];
        const result = await pay(status);
        assert.notEqual(result.isError, true, status);
        assert.deepEqual(requests, [`GET ${status}`, `POST ${status}/paid`]);
        assert.equal((result.structuredContent as { status: string }).status, "paid");
      }
    });

    test("an invoice that cannot be read is not marked as paid", async () => {
      const result = await pay("missing");
      assert.equal(result.isError, true);
      assert.deepEqual(requests, ["GET missing"]);
    });
  });
}
