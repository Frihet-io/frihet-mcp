import assert from "node:assert/strict";
import { register } from "node:module";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";

register("./support/production-index-loader.mjs", import.meta.url);
const { FrihetMCP } = await import("../index.ts");

test("full Worker serves fiscal guidance and preserves read-only ERP status for the requested quarter", async (t) => {
  const boe = "https://www.boe.es/diario_boe/txt.php?id=BOE-A-2026-24701";
  const scenarioByPeriod = new Map([
    ["2026-Q4", { status: "ready", rate: 20, reason: "pre-2027", expenseDeduction: { rate: 10, cap: 3000 } }],
    ["2027-Q1", { status: "needs-review", rate: 20, reason: "reference-year", expenseDeduction: { rate: 0, cap: 0 } }],
    ["2027-Q2", { status: "ready", rate: 19, reason: "reference-turnover", expenseDeduction: { rate: 0, cap: 0 } }],
    ["2027-Q3", { status: "ready", rate: 18, reason: "average-rate-option", expenseDeduction: { rate: 0, cap: 0 }, fixedPayment: 120 }],
    ["2027-Q4", { status: "exempt", rate: 0, reason: "low-turnover-negative-differential", expenseDeduction: { rate: 0, cap: 0 } }],
  ]);
  const modelo130ByPeriod = new Map(Array.from(scenarioByPeriod, ([period, scenario]) => {
    const c12 = scenario.status === "exempt" ? 0 : 120;
    return [period, {
      modeloCode: "130", period, readonly: true,
      modelo130: {
        basis: "ytd", porcentaje: scenario.rate, regulatory: { ...scenario, sourceUrl: boe },
        pagoFraccionado: c12, casillas: { c12, c19: null }, notModelled: ["c19"],
      },
    }];
  }));
  const modelo303 = {
    modeloCode: "303", period: "2027-Q2", readonly: true, modelo303: { resultado: 200 },
    vatRegulatory: {
      status: "active",
      reason: "confirmed-census-option",
      payments: ["2027-04-20", "2027-07-20", "2027-10-20"].map(date => ({ date, amount: 100 })),
      annualDeadline: "2028-01-31",
      sourceUrl: boe,
    },
  };
  const requests = [];
  t.mock.method(globalThis, "fetch", async (input, init) => {
    const url = new URL(input);
    assert.equal(url.origin, "https://api.frihet.io");
    assert.equal(init.method, "GET");
    assert.equal(url.searchParams.size, 1);
    const period = url.searchParams.get("quarter");
    requests.push([url.pathname, period]);
    if (url.pathname === "/v1/fiscal/modelo/303") {
      return Response.json({ data: modelo303 });
    }
    assert.equal(url.pathname, "/v1/fiscal/modelo/130");
    const data = modelo130ByPeriod.get(period);
    assert.ok(data);
    return Response.json({ data });
  });

  const server = new McpServer({ name: "frihet-fiscal-worker-fixture", version: "1.0.0" });
  await FrihetMCP.prototype.init.call({
    server,
    env: { FRIHET_OPENAI_MODE: "false", FRIHET_API_BASE: "https://api.frihet.io/v1", FRIHET_TOOL_MODE: "full" },
    props: { apiKey: "fri_synthetic_transport_fixture", accessProfile: "full" },
  });
  const client = new Client({ name: "frihet-worker-fiscal-fixture", version: "1.0.0" });
  const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
  t.after(() => Promise.allSettled([client.close(), server.close()]));
  await Promise.all([client.connect(clientTransport), server.connect(serverTransport)]);

  const { messages } = await client.getPrompt({
    name: "quarterly-tax-prep", arguments: { quarter: "2027-Q2", fiscalZone: "peninsula" },
  });
  assert.match(messages[0].content.text, /get_modelo_130_summary with period=2027-Q2/);
  assert.match(messages[0].content.text, /vatRegulatory\.status/);
  assert.doesNotMatch(messages[0].content.text, /20\s*%/);
  const { tools } = await client.listTools();
  const quarterly = tools.find(({ name }) => name === "get_quarterly_taxes");
  assert.match(quarterly?.description, /Modelo 303 for IVA territory/);
  assert.doesNotMatch(quarterly?.description, /IGIC/);

  for (const [period, data] of modelo130ByPeriod) {
    const result = await client.callTool({ name: "get_modelo_130_summary", arguments: { period } });
    assert.equal(result.isError, undefined);
    assert.deepEqual(result.structuredContent, data);
    assert.match(result.content[0].text, /"notModelled"/);
  }
  const vat = await client.callTool({ name: "get_modelo_303_summary", arguments: { period: "2027-Q2" } });
  assert.equal(vat.isError, undefined);
  assert.deepEqual(vat.structuredContent, modelo303);
  assert.deepEqual(requests, [
    ...[...modelo130ByPeriod.keys()].map(period => ["/v1/fiscal/modelo/130", period]),
    ["/v1/fiscal/modelo/303", "2027-Q2"],
  ]);
});
