/**
 * gestoria_aging_consolidated follows the published API contract (#440).
 *
 * The contract is POST /v1/gestoria/aging in workers/remote-mcp/public/openapi.json:
 *   - the body requires `workspaceIds` with 1..200 strings; `asOf` is an optional date;
 *   - the 200 body (`data`) carries `workspaces`, `currencySummaries`,
 *     `rejectedWorkspaceIds`, `failedWorkspaceIds`, the `consolidated*` totals
 *     (null when open balances span more than one currency), `asOf` and `generatedAt`.
 *
 * Every case goes through the MCP SDK (in-memory transport), so the input
 * validation, the output-schema validation and the text an agent reads are
 * the ones a real client gets. The API is a synthetic in-process client: no
 * network, no account.
 *
 * Run: npm run build && node --test dist/__tests__/gestoria-aging-contract.test.js
 */

import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { registerGestoriaTools } from "../tools/gestoria.js";
import { DemoFrihetClient } from "../demo-client.js";
import type { IFrihetClient } from "../client-interface.js";

const TOOL = "gestoria_aging_consolidated";
const AS_OF = "2026-12-20";
const ZERO = { current: 0, days1_30: 0, days31_60: 0, days61_90: 0, days90plus: 0 };

type Rec = Record<string, unknown>;

interface Harness {
  client: Client;
  calls: Rec[];
  close: () => Promise<void>;
}

async function connect(apiClient: Partial<IFrihetClient>, calls: Rec[] = []): Promise<Harness> {
  const server = new McpServer({ name: "aging-contract-test", version: "1.0.0" });
  registerGestoriaTools(server, apiClient as IFrihetClient);
  const client = new Client({ name: "aging-contract-test-client", version: "1.0.0" });
  const [clientSide, serverSide] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(serverSide), client.connect(clientSide)]);
  return {
    client,
    calls,
    close: async () => {
      await Promise.allSettled([client.close(), server.close()]);
    },
  };
}

/** A synthetic API that records each body it receives and answers with `answer`. */
async function withApi(answer: (input: Rec) => Rec, run: (h: Harness) => Promise<void>): Promise<void> {
  const calls: Rec[] = [];
  const h = await connect(
    {
      async getGestoriaAgingConsolidated(input: Rec) {
        calls.push(structuredClone(input));
        return structuredClone(answer(input));
      },
    } as unknown as Partial<IFrihetClient>,
    calls,
  );
  try {
    await run(h);
  } finally {
    await h.close();
  }
}

function ids(n: number): string[] {
  return Array.from({ length: n }, (_, i) => `ws-${i}`);
}

function summary(currency: string, bucket: keyof typeof ZERO, amount: number) {
  return { currency, buckets: { ...ZERO, [bucket]: amount }, grandTotal: amount, totalOverdue: bucket === "current" ? 0 : amount };
}

function debtor(i: number, currency: string, amount: number) {
  return { clientId: `client-${i}`, clientName: `Synthetic client ${i}`, currency, totalOutstanding: amount, daysOldestInvoice: 50, invoiceCount: 1 };
}

/** One workspace with a single-currency open balance. */
function singleCurrencyWorkspace(workspaceId: string, currency: string, amount: number, i = 0) {
  const s = summary(currency, "days31_60", amount);
  const topDebtors = [debtor(i, currency, amount)];
  return {
    workspaceId, ownerName: `Synthetic company ${i}`, asOf: AS_OF,
    currencySummaries: [{ ...s, topDebtors }],
    buckets: s.buckets, grandTotal: s.grandTotal, totalOverdue: s.totalOverdue, currency, topDebtors,
  };
}

/** A complete, well-formed API `data` body. */
function report(over: Rec = {}): Rec {
  return {
    workspaces: [],
    rejectedWorkspaceIds: [],
    failedWorkspaceIds: [],
    currencySummaries: [],
    consolidatedBuckets: { ...ZERO },
    consolidatedTotal: 0,
    consolidatedOverdue: 0,
    asOf: AS_OF,
    generatedAt: `${AS_OF}T12:00:00.000Z`,
    ...over,
  };
}

/** EUR and SEK across two workspaces, one rejected id and one failed id. */
function mixedPartialReport(): Rec {
  const eur = singleCurrencyWorkspace("ws-eur", "EUR", 120, 0);
  const sek = singleCurrencyWorkspace("ws-sek", "SEK", 900, 1);
  return report({
    workspaces: [eur, sek],
    rejectedWorkspaceIds: ["ws-denied"],
    failedWorkspaceIds: ["ws-failed"],
    currencySummaries: [summary("EUR", "days31_60", 120), summary("SEK", "days31_60", 900)],
    consolidatedBuckets: null,
    consolidatedTotal: null,
    consolidatedOverdue: null,
  });
}

interface CallResult {
  isError?: boolean;
  content?: Array<{ type: string; text?: string }>;
  structuredContent?: Rec;
}

async function call(h: Harness, args: Rec): Promise<CallResult> {
  return (await h.client.callTool({ name: TOOL, arguments: args })) as CallResult;
}

function text(result: CallResult): string {
  return (result.content ?? []).map((c) => c.text ?? "").join("\n");
}

/** Rejected by the server before the API is called: either a JSON-RPC -32602 or an isError result. */
async function assertRejectedBeforeApi(h: Harness, args: Rec, label: string): Promise<void> {
  const before = h.calls.length;
  let rejected = false;
  try {
    rejected = (await call(h, args)).isError === true;
  } catch (error) {
    if ((error as { code?: number }).code !== -32602) throw error;
    rejected = true;
  }
  assert.equal(h.calls.length, before, `${label}: the invalid call reached the API client`);
  assert.ok(rejected, `${label}: no validation error`);
}

/* ------------------------------------------------------------------ */

describe("gestoria_aging_consolidated input follows the published request body", () => {
  test("tools/list requires workspaceIds with 1..200 items, asOf is a date and bustCache is gone", async () => {
    await withApi(() => report(), async (h) => {
      const tool = (await h.client.listTools()).tools.find((t) => t.name === TOOL);
      assert.ok(tool, "tool listed");
      const input = tool.inputSchema as { required?: string[]; properties: Record<string, Rec> };
      assert.deepEqual(input.required, ["workspaceIds"]);
      assert.equal(input.properties.workspaceIds.minItems, 1);
      assert.equal(input.properties.workspaceIds.maxItems, 200);
      assert.equal(input.properties.asOf.format, "date");
      assert.ok(!("bustCache" in input.properties), "bustCache promises a cache the API does not have");
      assert.ok(tool.outputSchema, "the tool announces an output schema");
    });
  });

  test("0 workspaces (omitted or empty), 201 workspaces and a non-date asOf never reach the API", async () => {
    await withApi(() => report(), async (h) => {
      await assertRejectedBeforeApi(h, {}, "omitted");
      await assertRejectedBeforeApi(h, { workspaceIds: [] }, "empty");
      await assertRejectedBeforeApi(h, { workspaceIds: ids(201) }, "201");
      await assertRejectedBeforeApi(h, { workspaceIds: ["ws-0"], asOf: "20/12/2026" }, "asOf not YYYY-MM-DD");
      assert.equal(h.calls.length, 0);
    });
  });

  test("1 and 200 workspaces reach the API with exactly workspaceIds and asOf; a stray bustCache is not forwarded", async () => {
    await withApi(() => report(), async (h) => {
      const one = await call(h, { workspaceIds: ["ws-0"] });
      assert.ok(!one.isError, text(one));
      const many = await call(h, { workspaceIds: ids(200), asOf: AS_OF, bustCache: true });
      assert.ok(!many.isError, text(many));
      assert.equal(h.calls.length, 2);
      assert.deepEqual(Object.keys(h.calls[0]).filter((k) => h.calls[0][k] !== undefined), ["workspaceIds"]);
      assert.deepEqual(h.calls[0].workspaceIds, ["ws-0"]);
      assert.deepEqual(h.calls[1].workspaceIds, ids(200));
      assert.equal(h.calls[1].asOf, AS_OF);
      assert.ok(!("bustCache" in h.calls[1]), "bustCache reached the API client");
    });
  });
});

describe("gestoria_aging_consolidated output follows the published 200 body", () => {
  test("one currency: the API fields come back unchanged, not partial, with the consolidated total in that currency", async () => {
    const data = report({
      workspaces: [singleCurrencyWorkspace("ws-0", "EUR", 120)],
      currencySummaries: [summary("EUR", "days31_60", 120)],
      consolidatedBuckets: { ...ZERO, days31_60: 120 },
      consolidatedTotal: 120,
      consolidatedOverdue: 120,
    });
    await withApi(() => data, async (h) => {
      const result = await call(h, { workspaceIds: ["ws-0"], asOf: AS_OF });
      assert.ok(!result.isError, text(result));
      const s = result.structuredContent!;
      for (const key of Object.keys(data)) assert.deepEqual(s[key], data[key], key);
      assert.equal(s.partial, false);
      const t = text(result);
      assert.match(t, /1 of 1 requested workspace/);
      assert.match(t, /Consolidated total: 120 EUR, overdue 120 EUR/);
      assert.doesNotMatch(t, /PARTIAL REPORT/);
      for (const legacy of ["totals", "byWorkspace", "topOverdue"]) assert.ok(!(legacy in s), legacy);
    });
  });

  test("EUR and SEK: per-currency totals, null consolidated totals explained and never filled or summed", async () => {
    const data = mixedPartialReport();
    await withApi(() => data, async (h) => {
      const result = await call(h, { workspaceIds: ["ws-eur", "ws-sek", "ws-denied", "ws-failed"], asOf: AS_OF });
      assert.ok(!result.isError, text(result));
      const s = result.structuredContent!;
      for (const key of Object.keys(data)) assert.deepEqual(s[key], data[key], key);
      assert.equal(s.consolidatedTotal, null);
      assert.equal(s.consolidatedOverdue, null);
      assert.equal(s.consolidatedBuckets, null);
      const t = text(result);
      assert.match(t, /- EUR: total 120, overdue 120/);
      assert.match(t, /- SEK: total 900, overdue 900/);
      assert.match(t, /No single consolidated total: open balances span 2 currencies \(EUR, SEK\)/);
      assert.doesNotMatch(t, /\b1020\b/, "EUR and SEK were summed");
    });
  });

  test("zero balance: zero consolidated totals, no currency, stated as no open balance", async () => {
    const data = report({
      workspaces: [{ workspaceId: "ws-0", ownerName: "Synthetic company 0", asOf: AS_OF, currencySummaries: [], buckets: { ...ZERO }, grandTotal: 0, totalOverdue: 0, currency: null, topDebtors: [] }],
    });
    await withApi(() => data, async (h) => {
      const result = await call(h, { workspaceIds: ["ws-0"] });
      assert.ok(!result.isError, text(result));
      const s = result.structuredContent!;
      for (const key of Object.keys(data)) assert.deepEqual(s[key], data[key], key);
      assert.equal(s.partial, false);
      assert.match(text(result), /No open balance in the 1 reported workspace/);
    });
  });

  test("a rejected workspace makes the report partial and is not counted as a zero balance", async () => {
    const data = report({
      workspaces: [singleCurrencyWorkspace("ws-0", "EUR", 120)],
      rejectedWorkspaceIds: ["ws-denied"],
      currencySummaries: [summary("EUR", "days31_60", 120)],
      consolidatedBuckets: { ...ZERO, days31_60: 120 },
      consolidatedTotal: 120,
      consolidatedOverdue: 120,
    });
    await withApi(() => data, async (h) => {
      const result = await call(h, { workspaceIds: ["ws-0", "ws-denied"] });
      assert.ok(!result.isError, text(result));
      assert.equal(result.structuredContent!.partial, true);
      assert.deepEqual(result.structuredContent!.rejectedWorkspaceIds, ["ws-denied"]);
      const t = text(result);
      assert.match(t, /PARTIAL REPORT/);
      assert.match(t, /1 rejected \(caller is not an authorised member\): ws-denied/);
      assert.match(t, /not zero balances/);
      assert.match(t, /1 of 2 requested workspaces reported/);
    });
  });

  test("a failed workspace makes the report partial; totals exclude it", async () => {
    const data = report({
      workspaces: [singleCurrencyWorkspace("ws-0", "EUR", 120)],
      failedWorkspaceIds: ["ws-failed"],
      currencySummaries: [summary("EUR", "days31_60", 120)],
      consolidatedBuckets: { ...ZERO, days31_60: 120 },
      consolidatedTotal: 120,
      consolidatedOverdue: 120,
    });
    await withApi(() => data, async (h) => {
      const result = await call(h, { workspaceIds: ["ws-0", "ws-failed"] });
      assert.ok(!result.isError, text(result));
      assert.equal(result.structuredContent!.partial, true);
      const t = text(result);
      assert.match(t, /PARTIAL REPORT/);
      assert.match(t, /1 failed \(could not be checked or computed in this request\): ws-failed/);
      assert.match(t, /every total below excludes them/);
    });
  });

  test("two currencies with a rejected and a failed id: both reasons are stated", async () => {
    await withApi(() => mixedPartialReport(), async (h) => {
      const result = await call(h, { workspaceIds: ["ws-eur", "ws-sek", "ws-denied", "ws-failed"] });
      assert.ok(!result.isError, text(result));
      assert.equal(result.structuredContent!.partial, true);
      const t = text(result);
      assert.match(t, /2 of 4 requested workspaces reported/);
      assert.match(t, /ws-denied/);
      assert.match(t, /ws-failed/);
    });
  });

  test("an answer without failedWorkspaceIds is an error, never a complete report", async () => {
    const data = report();
    delete data.failedWorkspaceIds;
    await withApi(() => data, async (h) => {
      const result = await call(h, { workspaceIds: ["ws-0"] });
      assert.equal(result.isError, true, text(result));
      assert.equal(h.calls.length, 1);
    });
  });

  test("the old shape (totals, byWorkspace, topOverdue) is an error, not a report", async () => {
    await withApi(
      () => ({ totals: { current: 0, "30_60": 0, "60_90": 0, "90_plus": 0 }, byWorkspace: [], topOverdue: [] }),
      async (h) => {
        const result = await call(h, { workspaceIds: ["ws-0"] });
        assert.equal(result.isError, true, text(result));
      },
    );
  });
});

describe("gestoria_aging_consolidated demo answer", () => {
  test("the demo client answers in the published shape and passes the output schema", async () => {
    const h = await connect(new DemoFrihetClient());
    try {
      const result = await call(h, { workspaceIds: ["demo-a", "demo-b"], asOf: AS_OF });
      assert.ok(!result.isError, text(result));
      const s = result.structuredContent!;
      for (const key of Object.keys(report())) assert.ok(Object.hasOwn(s, key), `missing in the demo: ${key}`);
      for (const legacy of ["totals", "byWorkspace", "topOverdue"]) assert.ok(!(legacy in s), legacy);
      assert.deepEqual((s.workspaces as Rec[]).map((w) => w.workspaceId), ["demo-a", "demo-b"]);
      assert.equal(s.asOf, AS_OF);
      assert.equal(s.partial, false);
    } finally {
      await h.close();
    }
  });
});

describe("gestoria_aging_consolidated description matches the API", () => {
  test("the published operation is the one this test encodes", () => {
    const spec = JSON.parse(readFileSync(new URL("../../workers/remote-mcp/public/openapi.json", import.meta.url), "utf8"));
    const op = spec.paths["/v1/gestoria/aging"].post;
    const body = op.requestBody.content["application/json"].schema;
    assert.deepEqual(body.required, ["workspaceIds"]);
    assert.equal(body.properties.workspaceIds.minItems, 1);
    assert.equal(body.properties.workspaceIds.maxItems, 200);
    const data = op.responses["200"].content["application/json"].schema.properties.data;
    assert.deepEqual(Object.keys(data.properties).sort(), Object.keys(report()).sort());
  });

  test("the description promises no cache control, no invoice list and no default workspace", async () => {
    await withApi(() => report(), async (h) => {
      const tool = (await h.client.listTools()).tools.find((t) => t.name === TOOL)!;
      const d = tool.description ?? "";
      assert.doesNotMatch(d, /cache/i);
      assert.doesNotMatch(d, /top overdue invoices/i);
      assert.doesNotMatch(d, /defaults to the authenticated/i);
      assert.match(d, /different currencies are not added up/i);
      assert.match(d, /partial/i);
    });
  });
});
