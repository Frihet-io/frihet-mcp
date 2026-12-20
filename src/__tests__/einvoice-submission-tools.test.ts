/**
 * Tests for the e-invoice submission MCP tools — FACe, TicketBAI, KSeF, einvoice_export.
 *
 * Uses Node.js built-in test runner (node:test + node:assert) — no extra deps.
 * Run: npm test (after build: node --test dist/__tests__/einvoice-submission-tools.test.js)
 *
 * Coverage:
 *   1. Tool registration — all 6 submission tools registered
 *   2. 404 — the tool says what the API did not find
 *   3. Success path — live client data passed through correctly
 *   4. Error paths — 403/422/500 are rethrown (not swallowed)
 *   5. ksef_submit stub — always returns _notImplemented=true
 *   6. Stub response shapes match declared outputSchema fields
 */

import { test, describe, before, after, beforeEach } from "node:test";
import assert from "node:assert/strict";
import { createServer, type IncomingMessage, type Server } from "node:http";
import type { AddressInfo } from "node:net";

import { FrihetClient } from "../client.js";
import { DemoFrihetClient } from "../demo-client.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { registerEInvoiceTools } from "../tools/einvoice.js";

const FACE_RECEIPT = {
  status: "submitted", numeroRegistro: "TEST-FACE-001", codigo: "0",
  descripcion: "Registrada", idempotent: true,
};
const FACE_STATUS = {
  numeroRegistro: "TEST-FACE-001", estadoTramitacion: "3100", codigo: "TRANSPORT-OK",
  descripcion: "Rechazada", motivo: "Synthetic rejection reason",
};

describe("FACe canonical receipts through the real client and SDK", () => {
  for (const enveloped of [true, false]) {
    test(`reads submit replay and status without losing receipt fields (envelope=${enveloped})`, async (t) => {
      const calls: Array<{ url: string; method: string }> = [];
      t.mock.method(globalThis, "fetch", async (url: URL, init: RequestInit) => {
        calls.push({ url: String(url), method: init.method! });
        const payload = String(url).endsWith("/face/submit") ? FACE_RECEIPT : FACE_STATUS;
        return new Response(JSON.stringify(enveloped ? { data: payload, meta: { requestId: "test-request" } } : payload));
      });
      const server = new McpServer({ name: "face-receipt-test", version: "0.0.0" });
      registerEInvoiceTools(server, new FrihetClient("fri_synthetic", "https://transport.invalid/v1"));
      const client = new Client({ name: "face-receipt-test", version: "0.0.0" });
      const [a, b] = InMemoryTransport.createLinkedPair();
      await Promise.all([client.connect(a), server.connect(b)]);
      try {
        const submitted = await client.callTool({ name: "face_submit", arguments: { invoiceId: "inv/receipt", mode: "production", confirm: true } });
        assert.notEqual(submitted.isError, true);
        assert.match(JSON.stringify(submitted.content), /TEST-FACE-001/);
        assert.doesNotMatch(JSON.stringify(submitted.content), /queued|undefined/);
        assert.match(JSON.stringify(submitted.content), /Existing receipt returned; no new submission/);
        assert.deepEqual(submitted.structuredContent && Object.fromEntries(Object.entries(FACE_RECEIPT).map(([key]) => [key, (submitted.structuredContent as Record<string, unknown>)[key]])), FACE_RECEIPT);
        assert.equal((submitted.structuredContent as Record<string, unknown>).submittedAt, undefined);
        assert.equal((submitted.structuredContent as Record<string, unknown>).registroFACe, FACE_RECEIPT.numeroRegistro);
        const status = await client.callTool({ name: "face_status", arguments: { invoiceId: "inv/receipt" } });
        assert.notEqual(status.isError, true);
        assert.match(JSON.stringify(status.content), /TEST-FACE-001/);
        assert.match(JSON.stringify(status.content), /3100/);
        assert.match(JSON.stringify(status.content), /Synthetic rejection reason/);
        for (const [key, value] of Object.entries(FACE_STATUS)) assert.equal((status.structuredContent as Record<string, unknown>)[key], value);
        assert.equal((status.structuredContent as Record<string, unknown>).statusCode, FACE_STATUS.estadoTramitacion);
        assert.equal((status.structuredContent as Record<string, unknown>).statusDescription, FACE_STATUS.descripcion);
        assert.equal((status.structuredContent as Record<string, unknown>).rejectionReason, FACE_STATUS.motivo);
        assert.equal((status.structuredContent as Record<string, unknown>).data, undefined);
        assert.deepEqual(calls.map(({ method }) => method), ["POST", "GET"]);
        assert.ok(calls.every(({ url }) => url.includes("inv%2Freceipt/face/")));
      } finally { await client.close(); await server.close(); }
    });
  }

  for (const requestedMode of ["production", "mock"]) {
    test(`replay without original mode remains unknown when requesting ${requestedMode}`, async (t) => {
      const replay = { ...FACE_RECEIPT, codigo: "", descripcion: "" };
      t.mock.method(globalThis, "fetch", async () => new Response(JSON.stringify({ data: replay })));
      const server = await makeServer(new FrihetClient("fri_synthetic", "https://transport.invalid/v1"));
      const result = await server.tools.get("face_submit")!.handler({ invoiceId: "inv_replay", mode: requestedMode, confirm: true });
      assert.notEqual(result.isError, true);
      assert.match(result.content[0]!.text, /Existing receipt returned; no new submission/);
      assert.match(result.content[0]!.text, /original mode.*unknown/i);
      assert.doesNotMatch(result.content[0]!.text, /mock simulation requested|Requested mode:|FACe submission receipt:/);
      assert.equal(result.structuredContent!.codigo, "");
      assert.equal(result.structuredContent!.descripcion, "");
    });
  }

  test("fresh sandbox request is pre-production intent, not effective-mode evidence", async (t) => {
    t.mock.method(globalThis, "fetch", async () => new Response(JSON.stringify({ data: { ...FACE_RECEIPT, idempotent: false } })));
    const server = await makeServer(new FrihetClient("fri_synthetic", "https://transport.invalid/v1"));
    const result = await server.tools.get("face_submit")!.handler({ invoiceId: "inv_sandbox", mode: "sandbox", confirm: true });
    assert.match(result.content[0]!.text, /sandbox.*pre-production/i);
    assert.match(result.content[0]!.text, /effective mode.*unknown/i);
    assert.match(result.content[0]!.text, /not proof of a live portal submission/i);
  });

  test("status without mode reports recorded state without production attribution", async (t) => {
    t.mock.method(globalThis, "fetch", async () => new Response(JSON.stringify({ data: FACE_STATUS })));
    const server = await makeServer(new FrihetClient("fri_synthetic", "https://transport.invalid/v1"));
    const result = await server.tools.get("face_status")!.handler({ invoiceId: "inv_status" });
    assert.match(result.content[0]!.text, /recorded state only/i);
    assert.match(result.content[0]!.text, /mode.*unknown/i);
    assert.equal(result.structuredContent!.codigo, "TRANSPORT-OK");
    assert.equal(result.structuredContent!.statusCode, "3100");
  });

  test("missing receipt stays uncertain without resubmission advice or a retry", async (t) => {
    let calls = 0;
    t.mock.method(globalThis, "fetch", async () => { calls++; return new Response(JSON.stringify({ data: { status: "submitted" } })); });
    const server = await makeServer(new FrihetClient("fri_synthetic", "https://transport.invalid/v1"));
    const result = await server.tools.get("face_submit")!.handler({ invoiceId: "inv_unknown", mode: "production", confirm: true });
    assert.equal(result.isError, true);
    assert.equal(result.structuredContent, undefined);
    assert.equal(result._meta?.["io.frihet/operationOutcomeUnknown"], true);
    assert.match(result.content[0]!.text, /verify|support|face_status/i);
    assert.doesNotMatch(result.content[0]!.text, /queued|undefined|no registro was created|try again|resubmit/i);
    assert.equal(calls, 1);
  });

  test("null status is unknown and extra canonical receipt fields survive", async (t) => {
    const status = { ...FACE_STATUS, estadoTramitacion: null, codigo: null, descripcion: null, motivo: null, extraReceiptFact: "preserved" };
    t.mock.method(globalThis, "fetch", async () => new Response(JSON.stringify({ data: status })));
    const server = await makeServer(new FrihetClient("fri_synthetic", "https://transport.invalid/v1"));
    const result = await server.tools.get("face_status")!.handler({ invoiceId: "inv_unknown_status" });
    assert.notEqual(result.isError, true);
    for (const [key, value] of Object.entries(status)) assert.equal(result.structuredContent![key], value);
    assert.match(result.content[0]!.text, /unknown|not provided/i);
    assert.doesNotMatch(result.content[0]!.text, /undefined|1200|Registrada/);
  });

  test("canonical receipts preserve legitimate extra facts and supplied legacy aliases", async (t) => {
    const receipt = { ...FACE_RECEIPT, registroFACe: FACE_RECEIPT.numeroRegistro, submittedAt: "2026-01-01T12:00:00Z", extraReceiptFact: "preserved" };
    t.mock.method(globalThis, "fetch", async () => new Response(JSON.stringify({ data: receipt })));
    const server = await makeServer(new FrihetClient("fri_synthetic", "https://transport.invalid/v1"));
    const result = await server.tools.get("face_submit")!.handler({ invoiceId: "inv_existing", mode: "production", confirm: true });
    assert.notEqual(result.isError, true);
    assert.deepEqual(result.structuredContent, receipt);
  });

  for (const name of ["face_submit", "face_status"]) {
    test(`${name} refuses an alias-only incomplete receipt without fabricating canonical fields`, async (t) => {
      t.mock.method(globalThis, "fetch", async () => new Response(JSON.stringify({ data: { registroFACe: "TEST-LEGACY", status: "submitted", statusCode: "1200" } })));
      const server = await makeServer(new FrihetClient("fri_synthetic", "https://transport.invalid/v1"));
      const result = await server.tools.get(name)!.handler({ invoiceId: "inv_legacy", mode: "production", confirm: true });
      assert.equal(result.isError, true);
      assert.equal(result.structuredContent, undefined);
      assert.equal(result._meta?.["io.frihet/operationOutcomeUnknown"], true);
      assert.match(result.content[0]!.text, /unknown/);
      assert.doesNotMatch(result.content[0]!.text, /undefined|queued|No registro was created|try again|resubmit/i);
    });
    for (const status of [409, 422]) {
      test(`${name} preserves HTTP ${status} as an error with one transport call`, async (t) => {
        let calls = 0;
        t.mock.method(globalThis, "fetch", async () => { calls++; return new Response(JSON.stringify({ error: "Synthetic refusal" }), { status }); });
        const server = await makeServer(new FrihetClient("fri_synthetic", "https://transport.invalid/v1"));
        const result = await server.tools.get(name)!.handler({ invoiceId: "inv_refused", mode: "production", confirm: true });
        assert.equal(result.isError, true);
        assert.equal(calls, 1);
        assert.doesNotMatch(JSON.stringify(result.structuredContent ?? {}), /TEST-FACE|TEST-LEGACY/);
      });
    }
  }

  test("demo is simulated and fresh mock requests are qualified", async (t) => {
    t.mock.method(globalThis, "fetch", async () => new Response(JSON.stringify({ data: { ...FACE_RECEIPT, idempotent: false } })));
    for (const client of [new DemoFrihetClient(), new FrihetClient("fri_synthetic", "https://transport.invalid/v1")]) {
      const server = await makeServer(client);
      const result = await server.tools.get("face_submit")!.handler({ invoiceId: "inv_demo", mode: "mock", confirm: true });
      assert.notEqual(result.isError, true);
      assert.match(result.content[0]!.text, /simulat/i);
      if (client instanceof DemoFrihetClient) {
        assert.equal(result.structuredContent!._demo, true);
        assert.match(result.structuredContent!._demoNotice as string, /no submission/);
      }
    }
  });
});

describe("einvoice_export Peppol routing through the real SDK and HTTP client", () => {
  test("passes exactly the supplied routing and optional references without inventing fields", async (t) => {
    const calls: Array<{ url: string; body: unknown; key: string | undefined }> = [];
    t.mock.method(globalThis, "fetch", async (url: string, init: RequestInit) => {
      calls.push({ url, body: JSON.parse(init.body as string), key: (init.headers as Record<string, string>)["Idempotency-Key"] });
      return new Response(JSON.stringify({ data: { xml: '<SyntheticExport/>', format: (calls.at(-1)!.body as Record<string, unknown>).format, signed: false, contentType: "application/xml", filename: "synthetic.xml" } }));
    });
    const server = new McpServer({ name: "peppol-routing-test", version: "0.0.0" });
    registerEInvoiceTools(server, new FrihetClient("fri_synthetic", "https://transport.invalid/v1"));
    const client = new Client({ name: "peppol-routing-test", version: "0.0.0" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([client.connect(a), server.connect(b)]);
    const ids = { senderParticipantId: "0088:TEST-SENDER", receiverParticipantId: "0088:TEST-RECEIVER" };
    try {
      for (const options of [
        { ...ids, buyerReference: "BUYER-TEST", purchaseOrderReference: "PO-TEST" },
        ids, // References may be resolved from the stored invoice/client by ERP.
        { ...ids, buyerReference: "BUYER-ONLY" },
        { ...ids, purchaseOrderReference: "PO-ONLY" },
        { ...ids, buyerReference: "", purchaseOrderReference: "" },
      ]) {
        const result = await client.callTool({ name: "einvoice_export", arguments: { invoiceId: "inv/routing", format: "peppol-bis-3", signed: false, ...options } });
        assert.notEqual(result.isError, true);
        assert.deepEqual(calls.at(-1)!.body, { format: "PEPPOL-BIS-3", signed: false, ...options });
        assert.equal(calls.at(-1)!.url, "https://transport.invalid/v1/invoices/inv%2Frouting/einvoice/export");
        assert.ok(calls.at(-1)!.key);
        assert.equal((result.structuredContent as Record<string, unknown>).xml, '<SyntheticExport/>');
        assert.doesNotMatch(JSON.stringify(result.content), /delivered|sent to Peppol|issued successfully/i);
      }
      const trimmed = await client.callTool({ name: "einvoice_export", arguments: { invoiceId: "inv_trimmed", format: "peppol-bis-3", senderParticipantId: " 0088:TEST-SENDER ", receiverParticipantId: " 0088:TEST-RECEIVER ", buyerReference: " BUYER-TEST ", purchaseOrderReference: " PO-TEST " } });
      assert.notEqual(trimmed.isError, true);
      assert.deepEqual(calls.at(-1)!.body, { format: "PEPPOL-BIS-3", ...ids, buyerReference: "BUYER-TEST", purchaseOrderReference: "PO-TEST" });
      const generic = await client.callTool({ name: "einvoice_export", arguments: { invoiceId: "inv_generic", format: "ubl" } });
      assert.notEqual(generic.isError, true);
      assert.deepEqual(calls.at(-1)!.body, { format: "UBL" });
      const beforeInvalid = calls.length;
      for (const invalid of [{ senderParticipantId: 123 }, { receiverParticipantId: "x".repeat(257) }]) {
        const result = await client.callTool({ name: "einvoice_export", arguments: { invoiceId: "inv_bad", format: "peppol-bis-3", ...invalid } });
        assert.equal(result.isError, true);
      }
      assert.equal(calls.length, beforeInvalid);
    } finally { await client.close(); await server.close(); }
  });

  test("ERP semantic refusal stays 422/error without XML, fallback or automatic resend", async (t) => {
    let calls = 0;
    t.mock.method(globalThis, "fetch", async (_url: string, init: RequestInit) => {
      calls++;
      assert.deepEqual(JSON.parse(init.body as string), { format: "PEPPOL-BIS-3" });
      return new Response(JSON.stringify({ error: "E-invoice generation failed", issues: [{ rule: "R010", severity: "error" }] }), { status: 422 });
    });
    const server = new McpServer({ name: "peppol-refusal-test", version: "0.0.0" });
    registerEInvoiceTools(server, new FrihetClient("fri_synthetic", "https://transport.invalid/v1"));
    const client = new Client({ name: "peppol-refusal-test", version: "0.0.0" });
    const [a, b] = InMemoryTransport.createLinkedPair();
    await Promise.all([client.connect(a), server.connect(b)]);
    try {
      const result = await client.callTool({ name: "einvoice_export", arguments: { invoiceId: "inv_missing_routing", format: "peppol-bis-3" } });
      assert.equal(result.isError, true);
      assert.equal(result.structuredContent, undefined);
      assert.equal(calls, 1);
      assert.doesNotMatch(JSON.stringify(result), /SyntheticExport|_stub|_unavailable|export ready/i);
    } finally { await client.close(); await server.close(); }
  });

  test("demo routing remains a stamped synthetic XML without a real transport", async (t) => {
    let calls = 0;
    t.mock.method(globalThis, "fetch", async () => { calls++; throw new Error("Demo must not fetch"); });
    const server = await makeServer(new DemoFrihetClient());
    const result = await server.tools.get("einvoice_export")!.handler({ invoiceId: "demo", format: "peppol-bis-3", senderParticipantId: "0088:TEST-SENDER", receiverParticipantId: "0088:TEST-RECEIVER" });
    assert.notEqual(result.isError, true);
    assert.equal(result.structuredContent!._demo, true);
    assert.match(result.structuredContent!.xml as string, /DemoEInvoice/);
    assert.equal(calls, 0);
  });
});

// ── Minimal McpServer stub ───────────────────────────────────────────────────

interface ToolConfig {
  title: string;
  description: string;
  annotations?: Record<string, unknown>;
  inputSchema: Record<string, unknown>;
  outputSchema?: unknown;
}

type ToolHandler = (args: Record<string, unknown>) => Promise<{
  content: Array<{ type: string; text: string }>;
  structuredContent?: Record<string, unknown>;
  isError?: boolean;
  _meta?: Record<string, unknown>;
}>;

interface RegisteredTool {
  name: string;
  config: ToolConfig;
  handler: ToolHandler;
}

class StubMcpServer {
  tools: Map<string, RegisteredTool> = new Map();

  registerTool(name: string, config: ToolConfig, handler: ToolHandler): void {
    this.tools.set(name, { name, config, handler });
  }
}

/** The whole text of each 404: what the API did not find, and what that says about a submission. */
const NOT_FOUND_TEXT = {
  einvoice_export: [
    "the API did not find this invoice, so this call exported nothing. Check the id.",
    "La API no ha encontrado esta factura, así que esta llamada no ha exportado nada. Revisa el id.",
  ],
  face_submit: [
    "the API did not find this invoice, so this call sent nothing to FACe. Check the id.",
    "La API no ha encontrado esta factura, así que esta llamada no ha enviado nada a FACe. Revisa el id.",
  ],
  face_status: [
    "the API did not find a FACe submission that it can read for this invoice. Usually none is stored, or the id is wrong. This does not prove that nothing was sent.",
    "La API no ha encontrado un envío a FACe de esta factura que pueda leer. Lo habitual es que no haya ninguno guardado o que el id sea incorrecto. Esto no prueba que no se envió nada.",
  ],
  ticketbai_submit: [
    "the API did not find this invoice, so this call sent nothing to TicketBAI. Check the id.",
    "La API no ha encontrado esta factura, así que esta llamada no ha enviado nada a TicketBAI. Revisa el id.",
  ],
  ticketbai_status: [
    "no accepted TicketBAI submission is stored for this invoice, or the id is wrong. A rejected or interrupted submission is not stored, so this does not prove that nothing was sent.",
    "No hay ningún envío TicketBAI aceptado guardado para esta factura, o el id es incorrecto. Uno rechazado o interrumpido no se guarda, así que esto no prueba que no se envió nada.",
  ],
} as const;
const notFound = (tool: keyof typeof NOT_FOUND_TEXT) =>
  ({ content: [{ type: "text", text: `Error: ${NOT_FOUND_TEXT[tool].join(" / ")}` }], isError: true });

// ── Client stubs ─────────────────────────────────────────────────────────────

/** Simulates the API answering 404: it did not find the record. */
function make404Client(): import("../client-interface.js").IFrihetClient {
  const notFound = () => {
    const err = Object.assign(new Error("Not Found"), { statusCode: 404, errorCode: "not_found" });
    return Promise.reject(err);
  };
  return {
    exportEInvoice: notFound,
    faceSubmit: notFound,
    faceStatus: notFound,
    ticketbaiSubmit: notFound,
    ticketbaiStatus: notFound,
    // kSeFSubmit: not wired in client — tool is always-stub
  } as unknown as import("../client-interface.js").IFrihetClient;
}

/** Simulates a 403 Forbidden error (auth failure — should rethrow, not stub). */
function make403Client(): import("../client-interface.js").IFrihetClient {
  const forbidden = () => {
    const err = Object.assign(new Error("Forbidden"), { statusCode: 403, errorCode: "forbidden" });
    return Promise.reject(err);
  };
  return {
    exportEInvoice: forbidden,
    faceSubmit: forbidden,
    faceStatus: forbidden,
    ticketbaiSubmit: forbidden,
    ticketbaiStatus: forbidden,
  } as unknown as import("../client-interface.js").IFrihetClient;
}

/**
 * Simulates a 500 from a LIVE CF — e.g. a real FACe/TicketBAI signature or
 * submission failure. COMPLIANCE: must rethrow (isError), NEVER masked as a
 * success stub. This is the case the genuine-404-only fallback contract guards.
 */
function make500Client(): import("../client-interface.js").IFrihetClient {
  const serverError = () => {
    const err = Object.assign(new Error("Signature/submission failed"), {
      statusCode: 500,
      errorCode: "signature_failed",
    });
    return Promise.reject(err);
  };
  return {
    exportEInvoice: serverError,
    faceSubmit: serverError,
    faceStatus: serverError,
    ticketbaiSubmit: serverError,
    ticketbaiStatus: serverError,
  } as unknown as import("../client-interface.js").IFrihetClient;
}

/** Simulates CF endpoints live and returning real data. */
function makeLiveClient(): import("../client-interface.js").IFrihetClient {
  return {
    exportEInvoice: async () => ({
      xml: "<?xml version=\"1.0\"?><Facturae>live</Facturae>",
      contentType: "application/xml",
      filename: "inv_123-facturae.xml",
      format: "Facturae",
      signed: true,
    }),
    faceSubmit: async () => ({
      numeroRegistro: "RCF_LIVE_20260513_001",
      status: "submitted" as const,
      codigo: "0",
      descripcion: "Registrada",
    }),
    faceStatus: async () => ({
      numeroRegistro: "RCF_LIVE_20260513_001",
      estadoTramitacion: "1400",
      codigo: "1400",
      descripcion: "Contabilizada",
      motivo: null,
    }),
    ticketbaiSubmit: async () => ({
      accepted: true,
      csv: "CSV-LIVE",
      tbaiIdentifier: "TBAI-00001-20260513-LIVE",
      qrUrl: "https://batuz.eus/QRTBAI/?id=TBAI-00001-20260513-LIVE",
    }),
    ticketbaiStatus: async () => ({
      accepted: true,
      csv: "CSV-LIVE",
      tbaiIdentifier: "TBAI-00001-20260513-LIVE",
      estado: "accepted",
      qrUrl: "https://batuz.eus/QRTBAI/?id=TBAI-00001-20260513-LIVE",
      submittedAt: "2026-05-13T10:00:00.000Z",
      errors: null,
    }),
  } as unknown as import("../client-interface.js").IFrihetClient;
}

// ── Helper to register the submission tools on a fresh server ─────────────────────────

async function makeServer(client: import("../client-interface.js").IFrihetClient): Promise<StubMcpServer> {
  const server = new StubMcpServer();
  const { registerEInvoiceTools } = await import("../tools/einvoice.js");
  registerEInvoiceTools(server as unknown as import("@modelcontextprotocol/sdk/server/mcp.js").McpServer, client);
  return server;
}

interface CapturedExportRequest {
  method: string;
  path: string;
  body: Record<string, unknown>;
}

const capturedExportRequests: CapturedExportRequest[] = [];
let exportBoundaryServer: Server;
let exportBoundaryBaseUrl: string;

function readJsonBody(req: IncomingMessage): Promise<Record<string, unknown>> {
  return new Promise((resolve) => {
    let raw = "";
    req.on("data", (chunk) => (raw += chunk));
    req.on("end", () => resolve(raw ? JSON.parse(raw) as Record<string, unknown> : {}));
  });
}

before(async () => {
  exportBoundaryServer = createServer(async (req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    const body = await readJsonBody(req);
    capturedExportRequests.push({
      method: req.method ?? "",
      path: url.pathname,
      body,
    });
    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({
      data: {
        xml: `<?xml version="1.0"?><Invoice format="${String(body["format"])}"/>`,
        contentType: "application/xml",
        filename: "INV-1.xml",
        signed: body["signed"] === true,
        format: body["format"],
      },
    }));
  });
  await new Promise<void>((resolve) => exportBoundaryServer.listen(0, "127.0.0.1", resolve));
  const { port } = exportBoundaryServer.address() as AddressInfo;
  exportBoundaryBaseUrl = `http://127.0.0.1:${port}`;
});

after(async () => {
  await new Promise<void>((resolve, reject) =>
    exportBoundaryServer.close((error) => error ? reject(error) : resolve()),
  );
});

// ── Registration tests ────────────────────────────────────────────────────────

describe("E-Invoice Submission Tools — Registration", () => {
  let server: StubMcpServer;

  beforeEach(async () => {
    server = await makeServer(make404Client());
  });

  test("registers exactly 10 e-invoice tools (4 original + 6 submission)", () => {
    assert.equal(server.tools.size, 10, `Expected 10 tools, got ${server.tools.size}`);
  });

  test("registers einvoice_export", () => {
    assert.ok(server.tools.has("einvoice_export"), "einvoice_export not registered");
  });

  test("registers face_submit", () => {
    assert.ok(server.tools.has("face_submit"), "face_submit not registered");
  });

  test("registers face_status", () => {
    assert.ok(server.tools.has("face_status"), "face_status not registered");
  });

  test("registers ticketbai_submit", () => {
    assert.ok(server.tools.has("ticketbai_submit"), "ticketbai_submit not registered");
  });

  test("registers ticketbai_status", () => {
    assert.ok(server.tools.has("ticketbai_status"), "ticketbai_status not registered");
  });

  test("registers ksef_submit", () => {
    assert.ok(server.tools.has("ksef_submit"), "ksef_submit not registered");
  });

  test("all submission tools have titles", () => {
    const day4 = ["einvoice_export", "face_submit", "face_status", "ticketbai_submit", "ticketbai_status", "ksef_submit"];
    for (const name of day4) {
      const tool = server.tools.get(name);
      assert.ok(tool, `${name} not registered`);
      assert.ok(tool!.config.title, `${name} missing title`);
    }
  });
});

// ── einvoice_export tests ─────────────────────────────────────────────────────

describe("einvoice_export — 404 says what was not found (no fabrication)", () => {
  test("404 → isError, the whole text and no data", async () => {
    const server = await makeServer(make404Client());
    const tool = server.tools.get("einvoice_export")!;
    const result = await tool.handler({ invoiceId: "inv_001", format: "facturae", signed: true });
    assert.deepEqual(result, notFound("einvoice_export"));
  });

  test("403 error returns isError response (not stub)", async () => {
    const server = await makeServer(make403Client());
    const tool = server.tools.get("einvoice_export")!;
    const result = await tool.handler({ invoiceId: "inv_003", format: "ubl" });
    // withToolLogging converts non-404 errors to error content — should NOT be a stub
    assert.equal((result as Record<string, unknown>)["isError"], true, "403 should produce isError response");
    assert.equal((result.structuredContent as Record<string, unknown> | undefined)?.["_stub"], undefined, "403 should not produce a stub");
  });
});

describe("einvoice_export — live client", () => {
  test("live → real inline XML from CF, no fabricated URL", async () => {
    const server = await makeServer(makeLiveClient());
    const tool = server.tools.get("einvoice_export")!;
    const result = await tool.handler({ invoiceId: "inv_123", format: "facturae", signed: true });
    const sc = result.structuredContent!;
    assert.match(sc["xml"] as string, /Facturae>live/);
    assert.equal(sc["contentType"], "application/xml");
    assert.equal(sc["xmlUrl"], undefined);
    assert.equal(sc["format"], "Facturae");
    assert.equal(sc["signed"], true);
    assert.equal(sc["_stub"], undefined);
    const { einvoiceExportOutput } = await import("../tools/einvoice.js");
    assert.equal(einvoiceExportOutput.safeParse(sc).success, true);
    assert.equal(einvoiceExportOutput.safeParse({
      xmlUrl: "https://stale.invalid/invoice.xml",
      filename: "invoice.xml",
      format: "facturae",
      signed: true,
    }).success, false, "the stale URL response shape must fail output validation");
  });

  test("export schema accepts every mapped format and refuses unsupported Factur-X profiles", async () => {
    const server = await makeServer(makeLiveClient());
    const field = server.tools.get("einvoice_export")!.config.inputSchema["format"] as {
      safeParse(value: unknown): { success: boolean };
    };
    for (const format of [
      "facturae",
      "xrechnung-cii",
      "xrechnung-ubl",
      "facturx-en16931",
      "fatturapa",
      "peppol-bis-3",
      "fa-2-ksef",
      "ubl",
      "cii",
    ]) {
      assert.equal(field.safeParse(format).success, true, `${format} must be exposed by the tool schema`);
    }
    for (const profile of ["facturx-extended", "facturx-basic", "facturx-minimum"]) {
      assert.equal(field.safeParse(profile).success, false, `${profile} must fail closed`);
    }
  });
});

describe("einvoice_export — real HTTP boundary", () => {
  const formatCases = [
    ["facturae", "Facturae"],
    ["xrechnung-cii", "XRechnung-CII"],
    ["xrechnung-ubl", "XRechnung-UBL"],
    ["facturx-en16931", "Factur-X"],
    ["fatturapa", "FatturaPA"],
    ["peppol-bis-3", "PEPPOL-BIS-3"],
    ["fa-2-ksef", "FA-2-KSeF"],
    ["ubl", "UBL"],
    ["cii", "CII"],
  ] as const;

  test("maps every supported ergonomic value to the strict ERP enum and returns inline XML", async () => {
    capturedExportRequests.length = 0;
    const client = new FrihetClient("fri_test_key", exportBoundaryBaseUrl);
    for (const [mcpFormat, apiFormat] of formatCases) {
      const result = await client.exportEInvoice({
        invoiceId: "inv/strict",
        format: mcpFormat,
        signed: mcpFormat === "facturae",
      });
      const output = result as unknown as Record<string, unknown>;
      const request = capturedExportRequests.at(-1)!;
      assert.equal(request.method, "POST");
      assert.equal(request.path, "/invoices/inv%2Fstrict/einvoice/export");
      assert.deepEqual(request.body, {
        format: apiFormat,
        signed: mcpFormat === "facturae",
      });
      assert.equal(output["format"], apiFormat);
      assert.equal(output["contentType"], "application/xml");
      assert.match(output["xml"] as string, new RegExp(`format="${apiFormat}"`));
      assert.equal("xmlUrl" in output, false);
    }
  });

  test("unsupported Factur-X profiles fail before any HTTP request", async () => {
    const client = new FrihetClient("fri_test_key", exportBoundaryBaseUrl);
    for (const profile of ["facturx-extended", "facturx-basic", "facturx-minimum"]) {
      const beforeCount = capturedExportRequests.length;
      await assert.rejects(
        (client.exportEInvoice as (params: {
          invoiceId: string;
          format: string;
        }) => Promise<unknown>)({ invoiceId: "inv_1", format: profile }),
        /unsupported e-invoice export format/i,
      );
      assert.equal(capturedExportRequests.length, beforeCount, `${profile} reached the API`);
    }
  });
});

// ── face_submit tests ─────────────────────────────────────────────────────────

describe("face_submit — 404 says what was not found (no fabrication)", () => {
  test("404 → isError, the whole text and no data", async () => {
    const server = await makeServer(make404Client());
    const tool = server.tools.get("face_submit")!;
    const result = await tool.handler({ invoiceId: "inv_face_001", mode: "production", confirm: true });
    assert.deepEqual(result, notFound("face_submit"));
  });

  test("403 error returns isError response (not stub)", async () => {
    const server = await makeServer(make403Client());
    const tool = server.tools.get("face_submit")!;
    const result = await tool.handler({ invoiceId: "inv_face_403", mode: "production", confirm: true });
    assert.equal((result as Record<string, unknown>)["isError"], true, "403 should produce isError response");
  });
});

describe("face_submit — live client", () => {
  test("live → real registroFACe, no _stub flag", async () => {
    const server = await makeServer(makeLiveClient());
    const tool = server.tools.get("face_submit")!;
    const result = await tool.handler({ invoiceId: "inv_face_live", mode: "production", confirm: true });
    const sc = result.structuredContent!;
    assert.equal(sc["registroFACe"], "RCF_LIVE_20260513_001");
    assert.equal(sc["status"], "submitted");
    assert.equal(sc["_stub"], undefined);
  });
});

describe("fiscal submit interlocks", () => {
  for (const name of ["face_submit", "ticketbai_submit"] as const) {
    test(`${name} declares required confirm and refuses false/missing with zero calls`, async () => {
      const calls: string[] = [];
      const client = new Proxy({}, {
        get: (_target, property) => async () => {
          calls.push(String(property));
          return {};
        },
      }) as import("../client-interface.js").IFrihetClient;
      const server = await makeServer(client);
      const tool = server.tools.get(name)!;
      const confirm = tool.config.inputSchema["confirm"] as {
        safeParse(value: unknown): { success: boolean };
      };
      assert.equal(confirm.safeParse(undefined).success, false);

      for (const args of [
        { invoiceId: "inv_interlock", confirm: false },
        { invoiceId: "inv_interlock" },
      ]) {
        const result = await tool.handler(args);
        assert.equal(result.isError, true);
        assert.match(result.content[0]!.text, /confirm=true/i);
      }
      assert.deepEqual(calls, []);
    });
  }

  test("confirm is consumed locally and never forwarded to either API method", async () => {
    const received: Array<Record<string, unknown>> = [];
    const client = {
      faceSubmit: async (params: Record<string, unknown>) => {
        received.push(params);
        return {
          numeroRegistro: "RCF_1",
          status: "submitted",
          codigo: "0",
          descripcion: "Registrada",
        };
      },
      ticketbaiSubmit: async (params: Record<string, unknown>) => {
        received.push(params);
        return {
          accepted: true,
          csv: "CSV_1",
          tbaiIdentifier: "TBAI_1",
          qrUrl: "https://example.test/qr",
        };
      },
    } as unknown as import("../client-interface.js").IFrihetClient;
    const server = await makeServer(client);
    await server.tools.get("face_submit")!.handler({
      invoiceId: "inv_face",
      mode: "sandbox",
      confirm: true,
    });
    await server.tools.get("ticketbai_submit")!.handler({
      invoiceId: "inv_tbai",
      sandbox: false,
      confirm: true,
    });
    assert.deepEqual(received, [
      { invoiceId: "inv_face", mode: "sandbox" },
      { invoiceId: "inv_tbai" },
    ]);
  });
});

// ── face_status tests ─────────────────────────────────────────────────────────

describe("face_status — 404 says what was not found (no fabrication)", () => {
  test("404 → isError, the whole text and no data", async () => {
    const server = await makeServer(make404Client());
    const tool = server.tools.get("face_status")!;
    const result = await tool.handler({ invoiceId: "inv_face_001" });
    assert.deepEqual(result, notFound("face_status"));
  });

  test("403 error returns isError response (not stub)", async () => {
    const server = await makeServer(make403Client());
    const tool = server.tools.get("face_status")!;
    const result = await tool.handler({ invoiceId: "inv_face_403" });
    assert.equal((result as Record<string, unknown>)["isError"], true, "403 should produce isError response");
  });
});

describe("face_status — live client", () => {
  test("live → statusCode 1400 (Contabilizada), no _stub", async () => {
    const server = await makeServer(makeLiveClient());
    const tool = server.tools.get("face_status")!;
    const result = await tool.handler({ invoiceId: "inv_face_live" });
    const sc = result.structuredContent!;
    assert.equal(sc["statusCode"], "1400");
    assert.equal(sc["statusDescription"], "Contabilizada");
    assert.equal(sc["_stub"], undefined);
  });
});

// ── ticketbai_submit tests ────────────────────────────────────────────────────

describe("ticketbai_submit — 404 says what was not found (no fabrication)", () => {
  test("404 → isError, the whole text and no data", async () => {
    const server = await makeServer(make404Client());
    const tool = server.tools.get("ticketbai_submit")!;
    const result = await tool.handler({ invoiceId: "inv_tbai_001", confirm: true });
    assert.deepEqual(result, notFound("ticketbai_submit"));
  });

  test("403 error returns isError response (not stub)", async () => {
    const server = await makeServer(make403Client());
    const tool = server.tools.get("ticketbai_submit")!;
    const result = await tool.handler({ invoiceId: "inv_tbai_403", confirm: true });
    assert.equal((result as Record<string, unknown>)["isError"], true, "403 should produce isError response");
  });
});

describe("ticketbai_submit — live client", () => {
  test("live → real identifier, accepted, qrUrl present", async () => {
    const server = await makeServer(makeLiveClient());
    const tool = server.tools.get("ticketbai_submit")!;
    const result = await tool.handler({ invoiceId: "inv_tbai_live", confirm: true });
    const sc = result.structuredContent!;
    assert.equal(sc["tbaiIdentifier"], "TBAI-00001-20260513-LIVE");
    assert.equal(sc["accepted"], true);
    assert.ok((sc["qrUrl"] as string).includes("TBAI"));
    assert.equal(sc["_stub"], undefined);
  });
});

// ── ticketbai_status tests ────────────────────────────────────────────────────

describe("ticketbai_status — 404 says that no submission is stored (no fabrication)", () => {
  test("404 → isError, the whole text and no data", async () => {
    const server = await makeServer(make404Client());
    const tool = server.tools.get("ticketbai_status")!;
    const result = await tool.handler({ invoiceId: "inv_tbai_001" });
    assert.deepEqual(result, notFound("ticketbai_status"));
  });

  test("403 error returns isError response (not stub)", async () => {
    const server = await makeServer(make403Client());
    const tool = server.tools.get("ticketbai_status")!;
    const result = await tool.handler({ invoiceId: "inv_tbai_403" });
    assert.equal((result as Record<string, unknown>)["isError"], true, "403 should produce isError response");
  });
});

describe("ticketbai_status — live client", () => {
  test("live → real identifier and accepted status", async () => {
    const server = await makeServer(makeLiveClient());
    const tool = server.tools.get("ticketbai_status")!;
    const result = await tool.handler({ invoiceId: "inv_tbai_live" });
    const sc = result.structuredContent!;
    assert.equal(sc["tbaiIdentifier"], "TBAI-00001-20260513-LIVE");
    assert.equal(sc["estado"], "accepted");
    assert.equal(sc["_stub"], undefined);
  });
});

// ── Compliance smoke: live CF wiring + real-failure-never-masked-as-success ───
//
// These 5 tools have a LIVE Cloud Function server-side (Frihet-ERP publicApi.ts).
// 1. On a live success the tool must return the REAL CF payload (no _stub flag),
//    proving the client method (correct /invoices/:id/{...} path) was hit, not a stub.
// 2. On a 500 (genuine FACe/TicketBAI signature/submission failure) the tool must
//    surface an error (isError) and MUST NOT emit a success stub. A masked failure
//    would tell the user agent the invoice was submitted/accepted when it was not.

const LIVE_TOOLS: Array<{
  name: string;
  args: Record<string, unknown>;
  /** A field whose value is unique to the live (non-stub) response. */
  liveAssert: (sc: Record<string, unknown>) => void;
}> = [
  {
    name: "einvoice_export",
    args: { invoiceId: "inv_smoke", format: "facturae", signed: true },
    liveAssert: (sc) => assert.match(sc["xml"] as string, /Facturae>live/),
  },
  {
    name: "face_submit",
    args: { invoiceId: "inv_smoke", mode: "production", confirm: true },
    liveAssert: (sc) => assert.equal(sc["registroFACe"], "RCF_LIVE_20260513_001"),
  },
  {
    name: "face_status",
    args: { invoiceId: "inv_smoke" },
    liveAssert: (sc) => assert.equal(sc["statusCode"], "1400"),
  },
  {
    name: "ticketbai_submit",
    args: { invoiceId: "inv_smoke", confirm: true },
    liveAssert: (sc) => assert.equal(sc["tbaiIdentifier"], "TBAI-00001-20260513-LIVE"),
  },
  {
    name: "ticketbai_status",
    args: { invoiceId: "inv_smoke" },
    liveAssert: (sc) => assert.equal(sc["tbaiIdentifier"], "TBAI-00001-20260513-LIVE"),
  },
];

describe("Compliance smoke — 5 live einvoice tools hit the real CF", () => {
  for (const { name, args, liveAssert } of LIVE_TOOLS) {
    test(`${name}: live → real CF payload, no _stub`, async () => {
      const server = await makeServer(makeLiveClient());
      const tool = server.tools.get(name)!;
      const result = await tool.handler(args);
      const sc = result.structuredContent!;
      assert.equal(sc["_stub"], undefined, `${name} returned a stub on a live CF response`);
      assert.notEqual(
        (result as Record<string, unknown>)["isError"],
        true,
        `${name} reported isError on a live success`,
      );
      liveAssert(sc);
    });
  }
});

describe("Compliance smoke — real CF failure (500) never masked as success", () => {
  for (const { name, args } of LIVE_TOOLS) {
    test(`${name}: 500 → isError, NOT a success stub`, async () => {
      const server = await makeServer(make500Client());
      const tool = server.tools.get(name)!;
      const result = await tool.handler(args);
      // A genuine signature/submission failure must surface as an error...
      assert.equal(
        (result as Record<string, unknown>)["isError"],
        true,
        `${name} did not surface 500 as an error`,
      );
      // ...must not say what only a 404 proves, because the submission can have been sent...
      assert.doesNotMatch(JSON.stringify(result.content), /sent nothing|exported nothing|did not find|is stored/);
      // ...and must NOT be dressed up as a successful stub.
      const sc = (result.structuredContent ?? {}) as Record<string, unknown>;
      assert.notEqual(sc["_stub"], true, `${name} masked a 500 failure as a success stub`);
      assert.equal(sc["status"], undefined, `${name} emitted a success status on a 500 failure`);
    });
  }
});

// ── ksef_submit tests ─────────────────────────────────────────────────────────

describe("ksef_submit — always-stub (endpoint not yet exposed)", () => {
  test("returns _notImplemented=true regardless of client", async () => {
    // Test with both 404 and live clients — ksef_submit is always-stub
    for (const clientFactory of [make404Client, makeLiveClient]) {
      const server = await makeServer(clientFactory());
      const tool = server.tools.get("ksef_submit")!;
      const result = await tool.handler({ invoiceId: "inv_ksef_001", mode: "production" });
      const sc = result.structuredContent!;
      assert.equal(sc["_notImplemented"], true, "_notImplemented should be true");
      assert.ok(typeof sc["_note"] === "string", "_note should be present");
      assert.ok((sc["_note"] as string).includes("infra-ready"), "_note should reflect honest KSeF infra-ready status");
      assert.ok(typeof sc["_plannedEndpoint"] === "string", "_plannedEndpoint should be set");
    }
  });

  test("invoiceId and mode echoed back in structuredContent", async () => {
    const server = await makeServer(make404Client());
    const tool = server.tools.get("ksef_submit")!;
    const result = await tool.handler({ invoiceId: "inv_ksef_002", mode: "sandbox" });
    const sc = result.structuredContent!;
    assert.equal(sc["invoiceId"], "inv_ksef_002");
    assert.equal(sc["mode"], "sandbox");
  });

  test("mode defaults to production when omitted", async () => {
    const server = await makeServer(make404Client());
    const tool = server.tools.get("ksef_submit")!;
    const result = await tool.handler({ invoiceId: "inv_ksef_003" });
    const sc = result.structuredContent!;
    assert.equal(sc["mode"], "production");
  });

  test("content block explains how to work around missing endpoint", async () => {
    const server = await makeServer(make404Client());
    const tool = server.tools.get("ksef_submit")!;
    const result = await tool.handler({ invoiceId: "inv_ksef_004", mode: "mock" });
    const text = result.content[0]!.text;
    assert.ok(text.includes("infra-ready"), "Content should reflect honest unavailable/infra-ready status");
    assert.ok(text.includes("einvoice_export"), "Content should suggest einvoice_export as workaround");
  });

  test("does not throw — always returns graceful stub", async () => {
    const server = await makeServer(make404Client());
    const tool = server.tools.get("ksef_submit")!;
    // Should NOT throw even though endpoint doesn't exist
    const result = await tool.handler({ invoiceId: "inv_ksef_005", mode: "production" });
    assert.ok(result.content.length > 0);
    assert.ok(result.structuredContent);
  });
});
