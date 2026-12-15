import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { IFrihetClient } from "../client-interface.js";
import { localMcpSurfaceComposition } from "../server-composition.js";
import { registerQuoteTools } from "../tools/quotes.js";
import { erpServer, mcpSurface } from "./helpers/erp-parity.js";

// #344 — synthetic ids/names only. The backend double records what create_quote
// puts on the wire; client resolution itself lives in the Frihet API.
const ITEMS = [{ description: "Diseno de propuesta", quantity: 1, unitPrice: 1200 }];
const createdQuote = {
  id: "quo_1",
  quoteNumber: "P-2026-001",
  clientId: "client_A",
  clientName: "Cliente Ejemplo",
  items: ITEMS,
  status: "draft",
  issueDate: "2026-12-15",
};

describe("create_quote client identity (#344)", () => {
  test("clientId-only happy path omits clientName and forwards clientId cleanly", async (t) => {
    const { backend, requests } = await erpServer(t, (_req, res) => {
      res.end(JSON.stringify({ data: createdQuote }));
    });
    const client = await mcpSurface(t, backend);
    const tool = (await client.listTools()).tools.find((x) => x.name === "create_quote")!;
    const required = (tool.inputSchema as { required?: string[] }).required ?? [];
    assert.equal(required.includes("clientName"), false);
    assert.ok(required.includes("items"));
    assert.ok("clientId" in (tool.inputSchema.properties ?? {}));
    assert.ok("createClientIfMissing" in (tool.inputSchema.properties ?? {}));

    const result = await client.callTool({
      name: "create_quote",
      arguments: { clientId: "client_A", items: ITEMS },
    });
    assert.equal(result.isError, undefined);
    assert.equal(requests.length, 1);
    const body = JSON.parse(requests[0]!.body) as Record<string, unknown>;
    assert.equal(body.clientId, "client_A");
    assert.equal("clientName" in body, false);
    assert.equal(body.status, "draft");
  });

  test("clientName + createClientIfMissing (omitted default true, explicit true, and explicit false) behaves consistently with create_invoice", async (t) => {
    const { backend, requests } = await erpServer(t, (_req, res) => {
      res.end(JSON.stringify({ data: createdQuote }));
    });
    const client = await mcpSurface(t, backend);

    const omittedDefault = await client.callTool({
      name: "create_quote",
      arguments: {
        clientName: "Cliente Default",
        items: ITEMS,
      },
    });
    assert.equal(omittedDefault.isError, undefined);

    const optIn = await client.callTool({
      name: "create_quote",
      arguments: {
        clientName: "Cliente Ejemplo",
        createClientIfMissing: true,
        items: ITEMS,
      },
    });
    assert.equal(optIn.isError, undefined);
    assert.equal(requests.length, 2);

    const bodyDefault = JSON.parse(requests[0]!.body) as Record<string, unknown>;
    assert.equal(bodyDefault.clientName, "Cliente Default");
    assert.equal("createClientIfMissing" in bodyDefault, false);
    assert.equal("clientId" in bodyDefault, false);
    assert.equal(bodyDefault.status, "draft");

    const body = JSON.parse(requests[1]!.body) as Record<string, unknown>;
    assert.equal(body.clientName, "Cliente Ejemplo");
    assert.equal(body.createClientIfMissing, true);
    assert.equal("clientId" in body, false);
    assert.equal(body.status, "draft");
  });

  test("missing both clientId and clientName fails closed with zero API calls", async (t) => {
    const { backend, requests } = await erpServer(t, (_req, res) => res.end("{}"));
    const client = await mcpSurface(t, backend);

    for (const args of [
      { items: ITEMS },
      { clientId: "   ", items: ITEMS },
      { clientName: "   ", items: ITEMS },
      { clientId: "", clientName: "  ", items: ITEMS },
    ]) {
      const result = await client.callTool({ name: "create_quote", arguments: args });
      assert.equal(result.isError, true);
    }
    assert.equal(requests.length, 0);

    // Direct handler call (bypassing Zod schema parsing) also fails closed.
    const rawServer = new McpServer({ name: "raw-quote-handler", version: "1.0.0" });
    let directCalls = 0;
    const mockClient = {
      createQuote: async () => {
        directCalls += 1;
        return createdQuote;
      },
    } as unknown as IFrihetClient;
    registerQuoteTools(rawServer, mockClient);
    // eslint-disable-next-line @typescript-eslint/no-explicit-any
    const tool = (rawServer as any)._registeredTools?.["create_quote"];
    const directRes = await tool.handler({ clientId: "   ", clientName: "", items: ITEMS });
    assert.equal(directRes.isError, true);
    assert.match(directRes.content[0].text, /clientId or clientName is required/);
    assert.equal(directCalls, 0);
  });

  test("404 CLIENT_NOT_FOUND and 409 CLIENT_NAME_AMBIGUOUS emit static guidance without echoing fake IDs or names", async (t) => {
    const fakeId = "client_SECRET_123";
    const fakeName = "Confidencial SL";
    const cases: Array<[number, string, RegExp, Record<string, unknown>]> = [
      [404, "CLIENT_NOT_FOUND", /No client with that clientId exists/, { clientId: fakeId, items: ITEMS }],
      [409, "CLIENT_NAME_AMBIGUOUS", /Several clients in this workspace share that name/, { clientName: fakeName, items: ITEMS }],
      [422, "CLIENT_NOT_FOUND_BY_NAME", /No client matches that name/, { clientName: fakeName, createClientIfMissing: false, items: ITEMS }],
    ];

    for (const [status, code, expected, args] of cases) {
      const { backend } = await erpServer(t, (_req, res) => {
        res.statusCode = status;
        res.end(JSON.stringify({
          error: code,
          message: `Secret detail for ${fakeId} (${fakeName})`,
          detail: { candidates: [{ id: fakeId, name: fakeName }] },
        }));
      });
      const client = await mcpSurface(t, backend);
      const result = await client.callTool({ name: "create_quote", arguments: args });
      assert.equal(result.isError, true);
      const text = JSON.stringify(result);
      assert.match(text, expected);
      assert.equal(text.includes(fakeId), false, `${code} must not echo backend clientId`);
      assert.equal(text.includes(fakeName), false, `${code} must not echo backend clientName`);
    }
  });

  test("OpenAI v6 strips clientId and createClientIfMissing and requires clientName; OpenAI v8 and full local expose clientId", async (t) => {
    const { backend: v6Backend, requests: v6Requests } = await erpServer(t, (_req, res) => {
      res.end(JSON.stringify({ data: createdQuote }));
    });
    const v6Client = await mcpSurface(
      t,
      v6Backend,
      localMcpSurfaceComposition(true, false),
    );
    const v6Tool = (await v6Client.listTools()).tools.find((x) => x.name === "create_quote")!;
    const v6Props = v6Tool.inputSchema.properties ?? {};
    const v6Required = (v6Tool.inputSchema as { required?: string[] }).required ?? [];
    assert.equal("clientId" in v6Props, false);
    assert.equal("createClientIfMissing" in v6Props, false);
    assert.ok(v6Required.includes("clientName"));

    const v6Rejected = await v6Client.callTool({
      name: "create_quote",
      arguments: { clientId: "client_A", items: ITEMS, confirm: true },
    });
    assert.equal(v6Rejected.isError, true);
    assert.equal(v6Requests.length, 0);

    const { backend: v8Backend, requests: v8Requests } = await erpServer(t, (_req, res) => {
      res.end(JSON.stringify({ data: createdQuote }));
    });
    const v8Client = await mcpSurface(
      t,
      v8Backend,
      localMcpSurfaceComposition(true, false, false, false, false, { openaiCandidateV8: true }),
    );
    const v8Tool = (await v8Client.listTools()).tools.find((x) => x.name === "create_quote")!;
    const v8Props = v8Tool.inputSchema.properties ?? {};
    const v8Required = (v8Tool.inputSchema as { required?: string[] }).required ?? [];
    assert.ok("clientId" in v8Props);
    assert.equal(v8Required.includes("clientName"), false);

    const v8Ok = await v8Client.callTool({
      name: "create_quote",
      arguments: { clientId: "client_A", items: ITEMS, confirm: true },
    });
    assert.equal(v8Ok.isError, undefined);
    assert.equal(v8Requests.length, 1);
    const v8Body = JSON.parse(v8Requests[0]!.body) as Record<string, unknown>;
    assert.equal(v8Body.clientId, "client_A");
    assert.equal("clientName" in v8Body, false);
  });
});
