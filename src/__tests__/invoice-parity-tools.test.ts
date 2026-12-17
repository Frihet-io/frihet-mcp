import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import { describe, test } from "node:test";
import { erpServer, fixture, mcpSurface } from "./helpers/erp-parity.js";
import { DemoFrihetClient } from "../demo-client.js";
import { demoInvoices, demoQuotes } from "../demo-fixtures.js";
import { CAPABILITY_META_KEY } from "../capability-truth.js";

const ID = "inv_2026_104";

describe("Headless issuance and series OpenAPI parity", () => {
  test("issue_invoice preserves fiscal status URL and forwards the caller key without body or email", async (t) => {
    const envelope = fixture<{ data: Record<string, unknown>; fiscal: Record<string, unknown> }>("invoice-issue");
    const { backend, requests } = await erpServer(t, (_req, res) => res.end(JSON.stringify(envelope)));
    const client = await mcpSurface(t, backend);
    const result = await client.callTool({ name: "issue_invoice", arguments: { id: ID, confirm: true, idempotencyKey: "issue-key-1" } });
    assert.equal(result.isError, undefined);
    assert.deepEqual(result.structuredContent, { ...envelope.data, fiscal: envelope.fiscal });
    assert.equal(requests.length, 1);
    assert.equal(requests[0].method, "POST");
    assert.equal(requests[0].url.pathname, `/v1/invoices/${ID}/issue`);
    assert.equal(requests[0].body, "");
    assert.equal(requests[0].headers["idempotency-key"], "issue-key-1");
    const tool = (await client.listTools()).tools.find((tool) => tool.name === "issue_invoice")!;
    assert.deepEqual(tool.annotations, { readOnlyHint: false, destructiveHint: true, idempotentHint: true, openWorldHint: true });
    assert.deepEqual((tool._meta?.[CAPABILITY_META_KEY] as { externalSideEffects: string[] }).externalSideEffects,
      ["webhook_delivery_or_configuration", "fiscal_or_einvoice_submission"]);
  });

  test("same issuance key converges, including a rate-limited retry; omitted keys are generated", async (t) => {
    let limited = true;
    const numbers = new Map<string, string>();
    const { backend, requests } = await erpServer(t, (req, res) => {
      if (limited) {
        limited = false;
        res.statusCode = 429;
        res.setHeader("Retry-After", "0");
        res.end(JSON.stringify({ error: "rate_limited" }));
        return;
      }
      const key = String(req.headers["idempotency-key"]);
      if (!numbers.has(key)) numbers.set(key, `F${numbers.size + 1}`);
      const envelope = fixture<{ data: Record<string, unknown> }>("invoice-issue");
      envelope.data.documentNumber = numbers.get(key);
      res.end(JSON.stringify(envelope));
    });
    const client = await mcpSurface(t, backend);
    const args = { id: ID, confirm: true, idempotencyKey: "same-issuance" };
    const first = await client.callTool({ name: "issue_invoice", arguments: args });
    const second = await client.callTool({ name: "issue_invoice", arguments: args });
    assert.equal(first.isError, undefined);
    assert.equal(second.isError, undefined);
    assert.deepEqual(first.structuredContent, second.structuredContent);
    assert.equal(numbers.size, 1);
    assert.deepEqual(requests.map((r) => r.headers["idempotency-key"]), ["same-issuance", "same-issuance", "same-issuance"]);
    await client.callTool({ name: "issue_invoice", arguments: { id: ID, confirm: true } });
    assert.match(String(requests.at(-1)!.headers["idempotency-key"]), /^[a-f0-9-]{36}$/i);
  });

  test("confirmation guard and strict issue schema reject unapproved or unsupported fields locally", async (t) => {
    const { backend, requests } = await erpServer(t, (_req, res) => res.end("{}"));
    const client = await mcpSurface(t, backend);
    for (const args of [
      { id: ID, confirm: false }, { id: ID }, { confirm: true },
      { id: ID, confirm: true, seriesId: "other" }, { id: ID, confirm: true, to: "x@example.com" },
      { id: ID, confirm: true, idempotencyKey: " " }, { id: ID, confirm: true, idempotencyKey: "x".repeat(65) },
    ]) {
      assert.equal((await client.callTool({ name: "issue_invoice", arguments: args })).isError, true);
    }
    assert.equal(requests.length, 0);
  });

  for (const status of [403, 404, 409, 422]) {
    test(`issuance HTTP ${status} cannot become success or echo raw errors`, async (t) => {
      const { backend } = await erpServer(t, (_req, res) => {
        res.statusCode = status;
        res.end(JSON.stringify({ error: "fri_live_PRIVATE-provider-body", code: "ALREADY_ISSUED" }));
      });
      const client = await mcpSurface(t, backend);
      const result = await client.callTool({ name: "issue_invoice", arguments: { id: ID, confirm: true } });
      assert.equal(result.isError, true);
      assert.equal(result.structuredContent, undefined);
      assert.equal(JSON.stringify(result).includes("fri_live_PRIVATE"), false);
    });
  }

  test("missing fiscal sibling fails output validation instead of losing the status contract silently", async (t) => {
    const { backend } = await erpServer(t, (_req, res) => res.end(JSON.stringify({ data: fixture<{data: unknown}>("invoice-issue").data })));
    const client = await mcpSurface(t, backend);
    assert.equal((await client.callTool({ name: "issue_invoice", arguments: { id: ID, confirm: true } })).isError, true);
  });

  test("list_series preserves default, rectificativa and unresolved configuration without invented pagination", async (t) => {
    const envelope = fixture("invoice-series");
    const { backend, requests } = await erpServer(t, (_req, res) => res.end(JSON.stringify(envelope)));
    const client = await mcpSurface(t, backend);
    const result = await client.callTool({ name: "list_series", arguments: {} });
    assert.equal(result.isError, undefined);
    assert.deepEqual(result.structuredContent, { data: envelope.data });
    assert.equal(requests[0].method, "GET");
    assert.equal(requests[0].url.pathname, "/v1/series");
    assert.equal(requests[0].url.search, "");
    assert.equal(requests[0].headers["idempotency-key"], undefined);
    const tool = (await client.listTools()).tools.find((tool) => tool.name === "list_series")!;
    assert.equal(tool.annotations?.readOnlyHint, true);
  });

  test("list_series rejects pagination and write arguments with no request", async (t) => {
    const { backend, requests } = await erpServer(t, (_req, res) => res.end("{}"));
    const client = await mcpSurface(t, backend);
    for (const args of [{ limit: 5 }, { offset: 0 }, { seriesId: "default" }]) {
      assert.equal((await client.callTool({ name: "list_series", arguments: args })).isError, true);
    }
    assert.equal(requests.length, 0);
  });

  test("empty series lists validate; raw/malformed envelopes fail closed", async (t) => {
    let body: unknown = { data: [] };
    const { backend } = await erpServer(t, (_req, res) => res.end(JSON.stringify(body)));
    const client = await mcpSurface(t, backend);
    assert.deepEqual((await client.callTool({ name: "list_series", arguments: {} })).structuredContent, { data: [] });
    for (body of [{ data: {} }, { data: [{ id: "bad" }] }, {}]) {
      assert.equal((await client.callTool({ name: "list_series", arguments: {} })).isError, true);
    }
  });
});

describe("Invoice and quote ordering matches the API query contract", () => {
  for (const resource of ["invoices", "quotes"] as const) {
    test(`${resource} latest dated query uses server ordering before pagination and forwards its cursor`, async (t) => {
      const rows = [
        { id: "a-old", issueDate: "2020-01-01", documentNumber: "F-1" },
        { id: "b-legacy" },
        { id: "c-tie", issueDate: "2026-12-01", documentNumber: "F-8" },
        { id: "d-tie", issueDate: "2026-12-01", documentNumber: "F-9" },
        { id: "z-new", issueDate: "2026-12-12", documentNumber: "F-2" },
        { id: "y-future", issueDate: "2040-01-01", documentNumber: "F-3" },
        { id: "x-draft", issueDate: "2026-12-12" },
        { id: "w-blank", issueDate: "2019-01-01", documentNumber: "" },
      ];
      const { backend, requests } = await erpServer(t, (req, res) => {
        const from = req.url.searchParams.get("from");
        const to = req.url.searchParams.get("to");
        const matching = rows.filter((row) => (!from || (row.issueDate !== undefined && row.issueDate >= from))
          && (!to || (row.issueDate !== undefined && row.issueDate <= to)));
        const ordered = from || to ? matching.filter((row) => row.documentNumber !== undefined).sort((a, b) =>
          String(b.issueDate).localeCompare(String(a.issueDate)) || String(b.documentNumber).localeCompare(String(a.documentNumber))) : [...matching].sort((a, b) => a.id < b.id ? -1 : 1);
        const limit = Number(req.url.searchParams.get("limit") ?? 50);
        const offset = Number(req.url.searchParams.get("offset") ?? 0);
        const cursor = req.url.searchParams.get("cursor");
        const cursorId = cursor ? (JSON.parse(Buffer.from(cursor, "base64url").toString()) as { __id: string }).__id : undefined;
        const start = cursorId ? ordered.findIndex((row) => row.id === cursorId) + 1 : offset;
        const data = ordered.slice(start, start + limit);
        const nextCursor = data.length === limit ? Buffer.from(JSON.stringify({ __id: data.at(-1)!.id })).toString("base64url") : undefined;
        res.end(JSON.stringify({ data, total: matching.length, limit, offset, ...(nextCursor ? { nextCursor } : {}) }));
      });
      const client = await mcpSurface(t, backend);
      const first = await client.callTool({ name: `list_${resource}`, arguments: { to: "2026-12-12", limit: 3 } });
      assert.equal(first.isError, undefined);
      assert.deepEqual(((first.structuredContent as { data: { id: string }[] }).data).map((row) => row.id), ["z-new", "d-tie", "c-tie"]);
      const cursor = (first.structuredContent as { nextCursor: string }).nextCursor;
      assert.equal(JSON.parse(Buffer.from(cursor, "base64url").toString()).__id, "c-tie");
      assert.equal((first.structuredContent as { total: number }).total, 6);
      const second = await client.callTool({ name: `list_${resource}`, arguments: { to: "2026-12-12", limit: 3, after: cursor } });
      assert.deepEqual(((second.structuredContent as { data: { id: string }[] }).data).map((row) => row.id), ["a-old", "w-blank"]);
      assert.equal(requests[0].url.searchParams.get("to"), "2026-12-12");
      assert.equal(requests[0].url.searchParams.get("limit"), "3");
      assert.equal(requests[1].url.searchParams.get("cursor"), cursor);
      assert.equal((second.structuredContent as { total: number }).total, 6);
      assert.equal((second.structuredContent as { nextCursor?: string }).nextCursor, undefined);
      const scan = await client.callTool({ name: `list_${resource}`, arguments: { limit: 3 } });
      assert.deepEqual(((scan.structuredContent as { data: { id: string }[] }).data).map((row) => row.id), ["a-old", "b-legacy", "c-tie"]);
      assert.equal(requests[2].url.searchParams.has("from"), false);
      assert.equal(requests[2].url.searchParams.has("to"), false);
      // A full final visible page still has a cursor even when total counts an invisible draft.
      let after: string | undefined;
      const visible: string[] = [];
      let pages = 0;
      do {
        const result = await client.callTool({ name: `list_${resource}`, arguments: { to: "2026-12-12", limit: 1, ...(after ? { after } : {}) } });
        const page = result.structuredContent as { data: { id: string }[]; total: number; nextCursor?: string };
        assert.equal(page.total, 6);
        visible.push(...page.data.map((row) => row.id));
        after = page.nextCursor;
        pages++;
        assert.ok(pages <= 6);
      } while (after);
      assert.deepEqual(visible, ["z-new", "d-tie", "c-tie", "a-old", "w-blank"]);
      assert.equal(pages, 6, 'last cursor leads to an empty page, not the invisible sixth counted row');
    });
  }
});

for (const family of ["Invoices", "Quotes"] as const) test(`demo ${family} orders the whole matching set before slicing`, async () => {
  const fixtures = family === "Invoices" ? demoInvoices : demoQuotes;
  const previous = fixtures.slice();
  fixtures.splice(0, fixtures.length,
    { id: "a-old", issueDate: "2020-01-01", documentNumber: "F-1" },
    { id: "b-legacy" },
    { id: "c-tie", issueDate: "2026-12-01", documentNumber: "F-8" },
    { id: "d-tie", issueDate: "2026-12-01", documentNumber: "F-9" },
    { id: "z-new", issueDate: "2026-12-12", documentNumber: "F-2" },
    { id: "y-future", issueDate: "2040-01-01", documentNumber: "F-3" },
    { id: "x-draft", issueDate: "2026-12-12" },
    { id: "w-blank", issueDate: "2019-01-01", documentNumber: "" });
  try {
    const api = new DemoFrihetClient();
    const list = (params: Parameters<DemoFrihetClient["listInvoices"]>[0]) => api[`list${family}`](params);
    const ids = (page: { data: Record<string, unknown>[] }) => page.data.map((row) => row.id);
    assert.deepEqual(ids(await list({ limit: 3 })), ["a-old", "b-legacy", "c-tie"]);
    assert.deepEqual(ids(await list({ to: "2026-12-12", limit: 3 })), ["z-new", "d-tie", "c-tie"]);
    const second = await list({ to: "2026-12-12", limit: 3, offset: 3 });
    assert.deepEqual(ids(second), ["a-old", "w-blank"]);
    assert.equal(second.total, 6);
    const exhausted = await list({ to: "2026-12-12", limit: 3, offset: 5 });
    assert.deepEqual(exhausted.data, []);
    assert.equal(exhausted.total, 6, 'the count includes a dated draft lacking documentNumber');
    assert.deepEqual(ids(await list({ from: "1900-01-01", limit: 3 })), ["y-future", "z-new", "d-tie"]);
  } finally { fixtures.splice(0, fixtures.length, ...previous); }
});

const workflowPaths = [
  "skill/references/workflows.md", "skills/frihet-mcp/references/workflows.md",
  "plugins/frihet-erp/skills/frihet-mcp/references/workflows.md",
  "plugins/claude/operational/skills/frihet-mcp/references/workflows.md",
  "plugins/claude/frihet-erp/skills/frihet-mcp/references/workflows.md",
];
const documentSkillPaths = [
  "plugins/frihet-erp/skills/documentos/SKILL.md",
  "plugins/claude/operational/skills/documentos/SKILL.md",
  "plugins/claude/frihet-erp/skills/documentos/SKILL.md",
];
const readGuide = (path: string) => readFileSync(new URL(`../../${path}`, import.meta.url), "utf8");
test("latest-document skills require civil cutoff, server pagination and explicit coverage limits", () => {
  for (const path of workflowPaths) {
    const text = readGuide(path).split("## Documentos más recientes")[1]?.split("\n## ")[0];
    assert.ok(text, path);
    assert.match(text, /list_invoices.*list_quotes/);
    assert.match(text, /fecha civil.*zona horaria/s);
    assert.match(text, /to.*fecha de corte.*limit.*3/s);
    assert.match(text, /issueDate.*documentNumber.*ID/s);
    assert.match(text, /after.*filtros/s);
    assert.match(text, /nextCursor.*total/s);
    assert.match(text, /sin fecha.*sin número/s);
    assert.match(text, /una página.*últimos/s);
    assert.doesNotMatch(text, /\d{4}-\d{2}-\d{2}/);
  }
  for (const path of documentSkillPaths) {
    assert.match(readGuide(path), /últimas facturas.*presupuestos/s);
    assert.match(readGuide(path), /references\/workflows\.md#documentos-más-recientes/);
  }
});
test("latest-document workflow and skill copies stay synchronized", () => {
  for (const path of workflowPaths) assert.equal(readGuide(path), readGuide(workflowPaths[0]!));
  assert.equal(
    readGuide("plugins/claude/frihet-erp/skills/documentos/SKILL.md"),
    readGuide("plugins/claude/operational/skills/documentos/SKILL.md"),
  );
  const latestSection = (path: string) =>
    readGuide(path).split("Para consultar las últimas facturas y presupuestos, sigue")[1];
  for (const path of documentSkillPaths) {
    assert.ok(latestSection(path), path);
    assert.equal(latestSection(path), latestSection(documentSkillPaths[0]!));
    assert.match(readGuide(path), /Also use\s+for últimas facturas y presupuestos,\s+latest invoices or latest quotes\./u);
  }
});
