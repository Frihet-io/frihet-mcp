import assert from "node:assert/strict";
import { describe, test } from "node:test";
import type { IFrihetClient } from "../client-interface.js";
import { applyOpenAIProfile } from "../openai-profile.js";
import { registerAllTools } from "../tools/register-all.js";
import { localMcpSurfaceComposition, remoteMcpSurfaceComposition } from "../server-composition.js";
import { FrihetApiError } from "../client.js";
import { erpServer, mcpSurface } from "./helpers/erp-parity.js";

// #4299 — synthetic ids/names only. The backend double records what the tool
// actually puts on the wire; client resolution itself lives in the Frihet API.
const ITEMS = [{ description: "Servicio mensual", quantity: 1, unitPrice: 350 }];
const created = { id: "inv_1", clientId: "client_A", clientName: "Cliente Ejemplo", items: ITEMS, status: "draft", documentNumber: "F-1" };

describe("create_invoice client identity (#4299)", () => {
  test("clientId alone is accepted and sent verbatim; no clientName is invented", async (t) => {
    const { backend, requests } = await erpServer(t, (_req, res) => res.end(JSON.stringify({ data: created })));
    const client = await mcpSurface(t, backend);
    const tool = (await client.listTools()).tools.find((x) => x.name === "create_invoice")!;
    const required = (tool.inputSchema as { required?: string[] }).required ?? [];
    assert.equal(required.includes("clientName"), false);
    assert.ok(required.includes("items"));
    assert.ok("clientId" in (tool.inputSchema.properties ?? {}));
    const result = await client.callTool({ name: "create_invoice", arguments: { clientId: "client_A", items: ITEMS } });
    assert.equal(result.isError, undefined);
    const body = JSON.parse(requests[0].body);
    assert.equal(body.clientId, "client_A");
    assert.equal("clientName" in body, false);
    assert.equal("idempotencyKey" in body, false, "the retry key is a header, never a body field");
  });

  test("neither clientId nor clientName is refused locally with zero requests", async (t) => {
    const { backend, requests } = await erpServer(t, (_req, res) => res.end("{}"));
    const client = await mcpSurface(t, backend);
    for (const args of [{ items: ITEMS }, { clientId: "   ", items: ITEMS }]) {
      const result = await client.callTool({ name: "create_invoice", arguments: args });
      assert.equal(result.isError, true);
    }
    assert.equal(requests.length, 0);
  });

  test("createClientIfMissing is forwarded; idempotencyKey becomes the Idempotency-Key header and survives a retry", async (t) => {
    const { backend, requests } = await erpServer(t, (_req, res) => res.end(JSON.stringify({ data: created })));
    const client = await mcpSurface(t, backend);
    const args = { clientName: "Cliente Ejemplo", createClientIfMissing: false, idempotencyKey: "intent-0001", items: ITEMS };
    await client.callTool({ name: "create_invoice", arguments: args });
    await client.callTool({ name: "create_invoice", arguments: args });
    assert.deepEqual(requests.map((r) => r.headers["idempotency-key"]), ["intent-0001", "intent-0001"]);
    assert.equal(JSON.parse(requests[0].body).createClientIfMissing, false);
  });

  test("without a caller key every call still gets a fresh generated key (unchanged default)", async (t) => {
    const { backend, requests } = await erpServer(t, (_req, res) => res.end(JSON.stringify({ data: created })));
    const client = await mcpSurface(t, backend);
    for (let i = 0; i < 2; i += 1) await client.callTool({ name: "create_invoice", arguments: { clientName: "Cliente Ejemplo", items: ITEMS } });
    const keys = requests.map((r) => String(r.headers["idempotency-key"]));
    assert.notEqual(keys[0], keys[1]);
    assert.match(keys[0], /^[a-f0-9-]{36}$/i);
  });

  test("an idempotencyKey the API or fetch would refuse is rejected locally: zero requests, no 'outcome unknown'", async (t) => {
    const { backend, requests } = await erpServer(t, (_req, res) => res.end(JSON.stringify({ data: created })));
    const client = await mcpSurface(t, backend);
    for (const idempotencyKey of ["clave-\u20ACuro", "a/b", ".", "..", "__reserved__", "tab\there"]) {
      const result = await client.callTool({ name: "create_invoice", arguments: { clientName: "Cliente Ejemplo", idempotencyKey, items: ITEMS } });
      assert.equal(result.isError, true, idempotencyKey);
      const text = JSON.stringify(result);
      assert.match(text, /No action was performed/, idempotencyKey);
      assert.doesNotMatch(text, /could not confirm/, idempotencyKey);
    }
    assert.equal(requests.length, 0);
    // A Latin-1 key stays valid (the API accepts it and fetch can send it).
    const ok = await client.callTool({ name: "create_invoice", arguments: { clientName: "Cliente Ejemplo", idempotencyKey: "pedido-año-1", items: ITEMS } });
    assert.equal(ok.isError, undefined);
    assert.equal(requests.length, 1);
  });

  for (const [code, mustMention] of [["CLIENT_NAME_AMBIGUOUS", /clientId \(with a NEW idempotencyKey/], ["CLIENT_NOT_FOUND_BY_NAME", /nothing was created/]] as const) {
    test(`${code} gives static guidance and never echoes backend ids/names`, async (t) => {
      const { backend } = await erpServer(t, (_req, res) => {
        res.statusCode = code === "CLIENT_NAME_AMBIGUOUS" ? 409 : 422;
        res.end(JSON.stringify({
          error: code, message: "SECRET-backend-text",
          candidates: [{ id: "client_A", name: "Cliente Ejemplo", hasEmail: true }],
        }));
      });
      const client = await mcpSurface(t, backend);
      const result = await client.callTool({ name: "create_invoice", arguments: { clientName: "Cliente Ejemplo", items: ITEMS } });
      assert.equal(result.isError, true);
      const text = JSON.stringify(result);
      assert.match(text, mustMention);
      assert.equal(text.includes("SECRET-backend-text"), false);
      assert.equal(text.includes("client_A"), false);
    });
  }
});

// #4299 — provisional drafts: a draft without a caller number must not consume a number.
const provisionalReply = { ...created, id: "inv_draft_1", documentNumber: "" };
const sent = (body: string) => JSON.parse(body) as Record<string, unknown>;

describe("create_invoice provisionalDraft (#4299)", () => {
  for (const status of [undefined, "draft"] as const) {
    test(`status ${status ?? "absent"} + no documentNumber sends provisionalDraft:true; output never shows a number`, async (t) => {
      const { backend, requests } = await erpServer(t, (_req, res) => res.end(JSON.stringify({ data: provisionalReply })));
      const client = await mcpSurface(t, backend);
      const result = await client.callTool({ name: "create_invoice", arguments: { clientId: "client_A", items: ITEMS, ...(status ? { status } : {}) } });
      assert.equal(result.isError, undefined);
      assert.equal(sent(requests[0].body).provisionalDraft, true);
      assert.equal(sent(requests[0].body).status, "draft");
      const text = JSON.stringify(result.content);
      assert.match(text, /without an invoice number/);
      assert.match(text, /inv_draft_1/);
      assert.equal(/"documentNumber"/.test(text), false, "the empty number is not rendered as a field");
    });
  }

  test("a real documentNumber is shown when the API returns one", async (t) => {
    const { backend } = await erpServer(t, (_req, res) => res.end(JSON.stringify({ data: { ...created, documentNumber: "F-77" } })));
    const client = await mcpSurface(t, backend);
    const result = await client.callTool({ name: "create_invoice", arguments: { clientId: "client_A", items: ITEMS } });
    assert.match(JSON.stringify(result.content), /F-77/);
    assert.doesNotMatch(JSON.stringify(result.content), /without an invoice number/);
  });

  test("a supplied documentNumber is honored and never combined with provisionalDraft", async (t) => {
    const { backend, requests } = await erpServer(t, (_req, res) => res.end(JSON.stringify({ data: created })));
    const client = await mcpSurface(t, backend);
    await client.callTool({ name: "create_invoice", arguments: { clientId: "client_A", items: ITEMS, documentNumber: "F-100", confirm: true } });
    assert.equal(sent(requests[0].body).documentNumber, "F-100");
    assert.equal("provisionalDraft" in sent(requests[0].body), false);
  });

  for (const status of ["sent", "paid", "overdue", "cancelled"]) {
    test(`status ${status} never sends provisionalDraft`, async (t) => {
      const { backend, requests } = await erpServer(t, (_req, res) => res.end(JSON.stringify({ data: created })));
      const client = await mcpSurface(t, backend);
      await client.callTool({ name: "create_invoice", arguments: { clientId: "client_A", items: ITEMS, status, confirm: true } });
      assert.equal(requests.length, 1);
      assert.equal(sent(requests[0].body).status, status);
      assert.equal("provisionalDraft" in sent(requests[0].body), false);
    });
  }

  // Every composition: a JSON caller can never opt out (provisionalDraft:false) nor force the flag on.
  const COMPOSITIONS: Array<[string, () => ReturnType<typeof localMcpSurfaceComposition>]> = [
    ["general local", () => localMcpSurfaceComposition(false, false, false, false, false)],
    ["general local grouped", () => localMcpSurfaceComposition(false, true, false, false, false)],
    ["general remote", () => remoteMcpSurfaceComposition(false, false, false, false, false)],
    ["general remote grouped", () => remoteMcpSurfaceComposition(false, true, false, false, false)],
    ["claude remote grouped", () => remoteMcpSurfaceComposition(false, true, true, false, false)],
    ["claude local", () => localMcpSurfaceComposition(false, false, true, false, false)],
  ];
  for (const [label, make] of COMPOSITIONS) {
    test(`a caller cannot inject provisionalDraft (false opt-out, or true on a numbered status) [${label}]`, async (t) => {
      const { backend, requests } = await erpServer(t, (_req, res) => res.end(JSON.stringify({ data: provisionalReply })));
      const client = await mcpSurface(t, backend, make());
      const tool = (await client.listTools()).tools.find((x) => x.name === "create_invoice");
      if (!tool) { assert.equal(label.startsWith("general"), false, "general compositions expose create_invoice"); return; }
      assert.equal("provisionalDraft" in (tool.inputSchema.properties ?? {}), false, "never part of the public schema");
      await client.callTool({ name: "create_invoice", arguments: { clientId: "client_A", items: ITEMS, provisionalDraft: false } });
      await client.callTool({ name: "create_invoice", arguments: { clientId: "client_A", items: ITEMS, status: "sent", confirm: true, provisionalDraft: true } });
      assert.equal(requests.length, 2);
      assert.equal(sent(requests[0].body).provisionalDraft, true);
      assert.equal("provisionalDraft" in sent(requests[1].body), false);
    });
  }

  test("status variants outside the enum and blank documentNumbers are refused with zero requests", async (t) => {
    const { backend, requests } = await erpServer(t, (_req, res) => res.end(JSON.stringify({ data: created })));
    const client = await mcpSurface(t, backend);
    const bad = [
      { status: " draft " }, { status: "DRAFT" }, { status: "Draft" }, { status: "" },
      { documentNumber: "" }, { documentNumber: "   " }, { documentNumber: "\t\n" },
      { documentNumber: "", confirm: true }, { documentNumber: "   ", confirm: true },
    ];
    for (const extra of bad) {
      let result;
      try {
        result = await client.callTool({ name: "create_invoice", arguments: { clientId: "client_A", items: ITEMS, ...extra } });
      } catch {
        continue; // protocol-level rejection: nothing was sent either
      }
      assert.equal(result.isError, true, JSON.stringify(extra));
    }
    assert.equal(requests.length, 0);
  });

  test("update_invoice never sends provisionalDraft (create-only)", async (t) => {
    const { backend, requests } = await erpServer(t, (_req, res) => res.end(JSON.stringify({ data: created })));
    const client = await mcpSurface(t, backend);
    await client.callTool({ name: "update_invoice", arguments: { id: "inv_1", notes: "x", provisionalDraft: true } });
    await client.callTool({ name: "update_invoice", arguments: { id: "inv_1", status: "draft" } });
    assert.ok(requests.length >= 1);
    for (const r of requests) assert.equal(r.body.includes("provisionalDraft"), false);
  });

  test("the reviewed OpenAI profile keeps its numbered-draft behaviour (contract v6 discloses the reservation)", async () => {
    const calls: Record<string, unknown>[] = [];
    const stub = new Proxy({}, { get: (_t, prop) => async (input?: Record<string, unknown>) => {
      if (prop === "createInvoice") { calls.push(input ?? {}); return created; }
      return { data: [], total: 0, limit: 10, offset: 0 };
    } }) as IFrihetClient;
    const tools = new Map<string, (input: Record<string, unknown>) => Promise<unknown>>();
    const server = { registerTool: (name: string, _c: unknown, h: (i: Record<string, unknown>) => Promise<unknown>) => { tools.set(name, h); }, registerPrompt() {}, registerResource() {} };
    applyOpenAIProfile(server);
    registerAllTools(server as never, stub);
    await tools.get("create_invoice")!({ clientName: "Cliente Ejemplo", items: ITEMS, confirm: true });
    assert.equal(calls.length, 1);
    assert.equal("provisionalDraft" in calls[0], false);
  });
});

describe("create_invoice backend error codes never echo ids, names, messages or detail (#4299)", () => {
  const FAKE = "client_FAKE_9f3a";
  const cases: Array<[number, string, RegExp]> = [
    [404, "CLIENT_NOT_FOUND", /No client with that clientId exists/],
    [409, "CLIENT_NAME_AMBIGUOUS", /Several clients/],
    [422, "CLIENT_NOT_FOUND_BY_NAME", /nothing was created/],
    [409, "IDEMPOTENCY_KEY_REUSED", /Idempotency-Key was reused/],
    [409, "IDEMPOTENCY_REQUEST_IN_PROGRESS", /could not confirm whether/],
  ];
  // Both envelope shapes: the code in `error`, or prose in `error` and the code in `code`.
  const envelopes: Array<[string, (code: string) => Record<string, unknown>]> = [
    ["error=code", (code) => ({ error: code, message: `Client ${FAKE} (Acme Fake SL) missing`, detail: { candidates: [{ id: FAKE, name: "Acme Fake SL" }] } })],
    ["code field", (code) => ({ error: `Client ${FAKE} (Acme Fake SL) missing`, code, message: `Client ${FAKE} (Acme Fake SL) missing`, detail: { candidates: [{ id: FAKE, name: "Acme Fake SL" }] } })],
  ];
  for (const [status, code, expected] of cases) {
    for (const [shape, make] of envelopes) {
      test(`${status} ${code} (${shape}) is mapped by code with bounded guidance`, async (t) => {
        const { backend } = await erpServer(t, (_req, res) => { res.statusCode = status; res.end(JSON.stringify(make(code))); });
        const client = await mcpSurface(t, backend);
        const result = await client.callTool({ name: "create_invoice", arguments: { clientId: FAKE, items: ITEMS } });
        assert.equal(result.isError, true);
        const text = JSON.stringify(result);
        assert.match(text, expected);
        assert.equal(text.includes(FAKE), false);
        assert.equal(text.includes("Acme Fake"), false);
      });
    }
  }
});

describe("create_invoice unnumbered-draft label follows the request (#4299 F3)", () => {
  test("status sent + documentNumber whose reply lacks documentNumber is NOT labelled as an unnumbered draft", async (t) => {
    const { backend } = await erpServer(t, (_req, res) => res.end(JSON.stringify({ data: { id: "inv_9", status: "sent" } })));
    const client = await mcpSurface(t, backend);
    const result = await client.callTool({ name: "create_invoice", arguments: { clientId: "client_A", items: ITEMS, status: "sent", documentNumber: "F-100", confirm: true } });
    assert.equal(result.isError, undefined);
    assert.doesNotMatch(JSON.stringify(result.content), /without an invoice number/);
    assert.match(JSON.stringify(result.content), /Invoice created/);
  });
});

describe("Google and Muse compositions force draft and so send provisionalDraft (#4299 F4)", () => {
  for (const [label, make] of [
    ["google", () => localMcpSurfaceComposition(false, false, false, true, false)],
    ["muse", () => localMcpSurfaceComposition(false, false, false, false, true)],
  ] as const) {
    test(`${label}: draft create_invoice sends provisionalDraft:true`, async (t) => {
      const { backend, requests } = await erpServer(t, (_req, res) => res.end(JSON.stringify({ data: provisionalReply })));
      const client = await mcpSurface(t, backend, make());
      const tool = (await client.listTools()).tools.find((x) => x.name === "create_invoice");
      assert.ok(tool, `${label} composition exposes create_invoice`);
      await client.callTool({ name: "create_invoice", arguments: { clientName: "Cliente Ejemplo", items: ITEMS, confirm: true } });
      assert.equal(requests.length, 1);
      assert.equal(sent(requests[0].body).status, "draft");
      assert.equal(sent(requests[0].body).provisionalDraft, true);
    });
  }
});

// #4299 F2 — a prose `error` with a `code` is only re-keyed for the codes handleToolError knows.
// Expectations below are what origin/main produced for the same envelopes (probed, not derived).
describe("API error envelopes: only keyed codes are read from `code` (#4299 F2)", () => {
  const unchanged: Array<[number, Record<string, unknown>, string, string]> = [
    [404, { error: "Resource was not found for this key", code: "NOT_FOUND" }, "Resource was not found for this key", "Resource was not found for this key"],
    [404, { error: "NOT_FOUND", code: "NOT_FOUND" }, "NOT_FOUND", "NOT_FOUND"],
    [404, { error: "Document missing", code: "INVOICE_NOT_FOUND", message: "custom" }, "Document missing", "custom"],
    [409, { error: "Period is closed", code: "PERIOD_CLOSED_UNKNOWN" }, "Period is closed", "Period is closed"],
    [422, { error: "Bad things happened", code: "invalid_thing" }, "Bad things happened", "Bad things happened"],
    [409, { error: "CODE_A", code: "CODE_B" }, "CODE_A", "CODE_A"],
    [400, { error: "Validation failed", code: 5 }, "Validation failed", "Validation failed"],
    [400, { error: "Validation failed" }, "Validation failed", "Validation failed"],
    [400, { code: "CLIENT_NOT_FOUND" }, "http_400", "Bad Request"],
    [500, { message: "boom", code: "INTERNAL" }, "http_500", "boom"],
  ];
  for (const [status, body, errorCode, message] of unchanged) {
    test(`${status} ${JSON.stringify(body)} behaves exactly as on main`, async (t) => {
      const { backend } = await erpServer(t, (_req, res) => { res.statusCode = status; res.end(JSON.stringify(body)); });
      const error = await backend.getInvoice("x").then(() => undefined, (e: unknown) => e) as FrihetApiError;
      assert.equal(error.errorCode, errorCode);
      assert.equal(error.message, message);
    });
  }
  for (const code of ["CLIENT_NOT_FOUND", "CLIENT_NAME_AMBIGUOUS", "CLIENT_NOT_FOUND_BY_NAME", "IDEMPOTENCY_KEY_REUSED", "IDEMPOTENCY_REQUEST_IN_PROGRESS"]) {
    test(`prose error + keyed code ${code} is read from code; the prose stays the message`, async (t) => {
      const { backend } = await erpServer(t, (_req, res) => { res.statusCode = 409; res.end(JSON.stringify({ error: "Some prose here", code })); });
      const error = await backend.getInvoice("x").then(() => undefined, (e: unknown) => e) as FrihetApiError;
      assert.equal(error.errorCode, code);
      assert.equal(error.message, "Some prose here");
    });
  }

  test("permissions_me on a prose 404 with code NOT_FOUND still returns the lookup-unavailable result (withBackendGuard, as on main)", async (t) => {
    const { backend } = await erpServer(t, (_req, res) => { res.statusCode = 404; res.end(JSON.stringify({ error: "Resource was not found for this key", code: "NOT_FOUND" })); });
    const client = await mcpSurface(t, backend);
    const result = await client.callTool({ name: "permissions_me", arguments: {} });
    assert.equal(result.isError, true);
    assert.match(JSON.stringify(result.content), /could not resolve the requested resource or endpoint/);
    assert.equal(result.structuredContent, undefined, "the official client refuses the data of this error");
  });

  test("a 404 with a non-client code gets no client hint (the 404 allowance is CLIENT_NOT_FOUND only)", async (t) => {
    const { backend } = await erpServer(t, (_req, res) => { res.statusCode = 404; res.end(JSON.stringify({ error: "PERIOD_CLOSED" })); });
    const client = await mcpSurface(t, backend);
    const result = await client.callTool({ name: "get_invoice", arguments: { id: "inv_1" } });
    assert.equal(result.isError, true);
    assert.doesNotMatch(JSON.stringify(result.content), /closed|clientId/i);
  });
});
