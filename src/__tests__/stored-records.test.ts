/**
 * The tools of sales, reservations, properties, bank transactions, anomalies and tax submissions against rows as the app
 * stores them.
 *
 * Their own tests used rows written with the words of the output schemas ("succeeded", "confirmed", "posted"), so nothing
 * showed that the SDK rejects an answer with a word that only the app uses. Here a real FrihetClient talks to a local
 * server that returns stored rows and, like the API, compares the status filter with the stored value. The calls go
 * through the SDK client, which validates each answer against the output schema.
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

type Row = Record<string, unknown>;

const at = (day: number) => new Date(Date.UTC(2026, 10, day, 9)).toISOString();

const sale = (id: string, status: string, day: number, extra: Row = {}): Row => ({
  id, workspaceUid: "ws_1", terminalId: "term_1", cashSessionId: "cash_1", status, saleNumber: `T-${id}`,
  lines: [{ productId: "p1", sku: "CAFE", name: "Café", quantity: 2, unitPriceCents: 150, discountCents: 0 }],
  subtotalCents: 280, taxCents: 20, discountCents: 0, totalCents: 300, tipCents: 0, paymentMethod: "cash", amountReceivedCents: null,
  currency: "EUR", soldAt: at(day), createdAt: at(day), updatedAt: at(day), customerNif: null, customerName: null, deletedAt: null, ...extra,
});
const reservation = (id: string, status: string, day: number): Row => ({
  id, propertyId: "prop_1", guestId: "X1234567", propertySnapshot: { name: "Casa Teide" }, status, guests: 2, channel: "Airbnb", nights: 0,
  guest: { name: "Ana", surname: "Pérez", documentType: "Passport", documentNumber: "X1234567", dateOfBirth: "1990-01-01T00:00:00.000Z", nationality: "ES" },
  checkIn: at(day), checkOut: at(day + 3), amountCents: 24050, currency: "EUR", compliance: "Not Started", finance: "Paid", confirmationCode: "HMX1",
  notes: "Llega tarde", createdAt: at(1), updatedAt: at(1), deletedAt: null, archivedAt: null,
});
const STORED: Record<string, Row[]> = {
  "/pos/sales": [
    sale("s1", "completed", 5), sale("s2", "pending_payment", 4), sale("s3", "capture_pending", 3),
    sale("s4", "refunded", 2, { refundedAmountCents: 300 }), sale("s5", "void", 1), sale("s6", "archived_by_migration", 1),
    // Newest first, like the list: 130 of each pending status, one after the other.
    ...Array.from({ length: 260 }, (_, i) => sale(`b${i}`, i % 2 ? "capture_pending" : "pending_payment", 0, { terminalId: "term_big", soldAt: new Date(Date.UTC(2026, 0, 1) - i * 60_000).toISOString() })),
  ],
  "/stay/reservations": [
    reservation("r1", "Confirmed", 3), reservation("r2", "Checked In", 4), reservation("r3", "Pending", 5),
    reservation("r4", "Checked Out", 6), reservation("r5", "Cancelled", 7), reservation("r6", "Confirmed", 8),
  ],
  "/stay/properties": [
    { id: "p1", name: "Casa Teide", type: "Villa", address: "Calle Mayor 1", city: "La Laguna", bedrooms: 2, bathrooms: 1, maxGuests: 4, ownerId: "own_1",
      ownerName: "Luz", ownerPhone: "600000000", commissionRate: 15, licenseNumber: "VV-38-1", status: "Active", registryAccess: { user: "u", password: "SECRET-PASSWORD" }, createdAt: at(1) },
    { id: "p2", name: "Piso", type: "Apartment", address: "", city: "Santa Cruz", maxGuests: 2, status: "Maintenance" },
  ],
  "/banking/accounts": [
    { id: "c1", provider: "csv", bankName: null, accountName: "Cuenta", accountNumber: null, iban: "ES7921000813610123456789", currency: null, isActive: true, lastSyncAt: null, createdAt: null, updatedAt: null },
  ],
  "/banking/transactions": [
    { id: "t1", connectionId: "c1", transactionId: "x1", date: "2026-11-05", amount: 121, currency: "EUR", description: "Cobro", reconciled: true, status: "matched", category: null, createdAt: at(5), updatedAt: at(5) },
    { id: "t2", connectionId: "c1", transactionId: "x2", date: "2026-11-04", amount: -20, currency: "EUR", description: "Taxi", reconciled: false, status: "raw" },
    { id: "t3", connectionId: "c1", transactionId: "x3", date: "2026-11-03", amount: -9, currency: "EUR", description: "Comisión", reconciled: false },
    { id: "t4", connectionId: "c1", transactionId: "x4", date: "2026-11-02", amount: -5, currency: "EUR", description: "Interna", reconciled: false, status: "excluded" },
    { id: "t5", connectionId: "c1", transactionId: "x5", date: "2026-11-01", amount: -7, currency: "EUR", description: "Luz", reconciled: false, status: "recognized" },
    { id: "t6", connectionId: "c1", transactionId: "x6", date: "2026-10-31", amount: -8, currency: "EUR", description: "Agua", reconciled: true, status: "categorized" },
  ],
  "/anomalies": [
    { id: "e1:daily_exceeded:2026-11-05", employeeId: "e1", type: "daily_exceeded", severity: "warning", messageKey: "overtime.daily", date: "2026-11-05" },
    { id: "e1:annual_exceeded:2026-11-05", employeeId: "e1", type: "annual_exceeded", severity: "critical", messageKey: "overtime.annual", date: "2026-11-05" },
  ],
};

/** What the API answers to the status of a tax submission and to a new one. The id of the invoice is the state. */
const verifactu = (status: string): Row => ({
  invoiceId: status, status, accepted: status === "accepted", csv: status === "accepted" ? "CSV-1" : null, submittedAt: at(5), retryCount: 0,
  lastError: status === "accepted" ? null : "1117", sandbox: null, aeatWarnings: [],
});
const resubmitted = (status: string): Row => status === "skipped"
  ? { invoiceId: status, skipped: true, reason: "verifactu_skipped_non_spanish_issuer", message: "VeriFactu does not apply to this issuer" }
  : { invoiceId: status, success: status === "accepted", status, accepted: status === "accepted", csv: null, error: status === "accepted" ? null : "1117", aeatWarnings: [] };
const TBAI = { accepted: true, csv: "CSV-9", tbaiIdentifier: "TBAI-9", qrUrl: "https://example.test/qr" };
const taxAnswer = (method: string, path: string): Row | undefined => {
  const [, word, action] = /^\/fiscal\/verifactu\/([^/]+)\/(status|resubmit)$/.exec(path) ?? [];
  if (word === "test" || word === "real") return { ...verifactu("accepted"), sandbox: word === "test" }; // the environment was recorded
  if (word) return action === "status" ? verifactu(word) : resubmitted(word);
  const [, id, step] = /^\/invoices\/([^/]+)\/ticketbai\/(submit|status)$/.exec(path) ?? [];
  if (id && step === "submit" && method === "POST") return { ...TBAI, ...(id === "again" ? { idempotent: true } : {}) };
  if (id && step === "status") return { ...TBAI, accepted: id !== "rejected", estado: id, submittedAt: at(5), errors: id === "rejected" ? ["B4_2000003"] : null };
  return undefined;
};

let server: Server, baseUrl: string;
let requests: URL[] = [], bodies: string[] = [];
before(async () => {
  server = createServer((req, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    requests.push(url);
    res.setHeader("Content-Type", "application/json");
    if (url.pathname.endsWith("/ticketbai/submit")) req.on("data", (body: Buffer) => bodies.push(String(body)));
    if (url.pathname === "/invoices/none/ticketbai/status") return void res.writeHead(404).end(JSON.stringify({ error: "No TicketBAI submission found for this invoice." }));
    const tax = taxAnswer(req.method ?? "", url.pathname);
    if (tax) return void req.on("end", () => res.end(JSON.stringify({ data: tax, meta: {} }))).resume();
    const [, path, id] = /^(\/(?:pos\/sales|stay\/reservations|stay\/properties|banking\/accounts|banking\/transactions|anomalies))(?:\/([^/]+))?/.exec(url.pathname) ?? [];
    const stored = STORED[path ?? ""] ?? [];
    if (req.method === "POST" && !id) return void res.end(JSON.stringify({ data: stored[0], meta: {} }));
    if (id) return void res.end(JSON.stringify({ data: stored.find((r) => r.id === id), meta: {} }));
    const status = url.searchParams.get("status"), limit = Number(url.searchParams.get("limit") ?? 50), offset = Number(url.searchParams.get("offset") ?? 0);
    const terminalId = url.searchParams.get("terminalId");
    const rows = stored.filter((r) => (!status || r.status === status) && (!terminalId || r.terminalId === terminalId));
    res.end(JSON.stringify({ data: rows.slice(offset, offset + limit), total: rows.length, limit, offset }));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
});
after(() => new Promise<void>((resolve) => server.close(() => resolve())));
beforeEach(() => { requests = []; bodies = []; });

for (const claude of [false, true]) {
  describe(`Rows as the app stores them, ${claude ? "Claude" : "general"} profile`, () => {
    let client: Client, mcp: McpServer;
    before(async () => {
      initLangfuse({});
      mcp = new McpServer({ name: "stored-records", version: "1.0.0" });
      registerMcpSurface(mcp, new FrihetClient("fri_test_key", baseUrl), localMcpSurfaceComposition(false, true, claude));
      client = new Client({ name: "stored-records-test", version: "1.0.0" });
      const [ct, st] = InMemoryTransport.createLinkedPair();
      await Promise.all([client.connect(ct), mcp.connect(st)]);
      await client.listTools(); // the SDK client validates answers against the schemas it has listed
    });
    after(() => Promise.allSettled([client.close(), mcp.close()]));

    const call = async (name: string, args: Row = {}) => {
      const result = await client.callTool({ name, arguments: args });
      assert.notEqual(result.isError, true, `${name}: ${JSON.stringify(result.content)}`);
      return { page: result.structuredContent as Row & { data: Row[]; total: number; limit: number; offset: number }, text: JSON.stringify(result.content) };
    };
    const ids = (page: { data: Row[] }) => page.data.map((r) => r.id);
    const words = (page: { data: Row[] }, field = "status", stored = "storedStatus") => page.data.map((r) => [r[field], r[stored]]);

    test("a list of sales has every sale, with the stored word when it differs or the schema does not know it", async () => {
      const { page } = await call("list_sales", { terminalId: "term_1" });
      assert.deepEqual(words(page), [
        ["succeeded", "completed"], ["pending", "pending_payment"], ["pending", "capture_pending"], ["refunded", undefined], ["cancelled", "void"], [undefined, "archived_by_migration"],
      ]);
      const { page: one } = await call("get_sale", { id: "s1" });
      assert.equal(one.status, "succeeded");
      assert.equal(one.totalCents, 300);
      assert.equal("customerName" in one, false, "an empty field is left out");
    });

    test("the status filter of sales asks for the stored words", async () => {
      for (const [status, expected] of [["succeeded", ["s1"]], ["refunded", ["s4"]], ["cancelled", ["s5"]], ["partially_refunded", []], ["pending", ["s2", "s3"]]] as const) {
        const { page } = await call("list_sales", { status, terminalId: "term_1" });
        assert.deepEqual([ids(page), page.total], [expected, expected.length], status);
        assert.ok(requests.every((r) => r.searchParams.get("terminalId") === "term_1"));
      }
      const { page } = await call("list_sales", { status: "pending", terminalId: "term_1", limit: 1, offset: 1 });
      assert.deepEqual([ids(page), page.total, page.limit, page.offset], [["s3"], 2, 1, 1]);
    });

    test("a page far into two stored states keeps the order of the list", async () => {
      const { page } = await call("list_sales", { status: "pending", terminalId: "term_big", from: "2025-01-01", limit: 20, offset: 235 });
      assert.deepEqual([ids(page), page.total], [Array.from({ length: 20 }, (_, i) => `b${235 + i}`), 260]);
      assert.ok(requests.every((r) => r.searchParams.get("from") === "2025-01-01"));
      assert.equal(requests.length, 4, "two pages of each state");
    });

    test("a list of reservations has every one, and nothing of the identity of the guest but the name", async () => {
      const { page, text } = await call("list_reservations");
      assert.deepEqual(words(page), [
        ["confirmed", "Confirmed"], ["confirmed", "Checked In"], ["pending", "Pending"], ["completed", "Checked Out"], ["cancelled", "Cancelled"], ["confirmed", "Confirmed"],
      ]);
      const { page: one, text: oneText } = await call("get_reservation", { id: "r1" });
      assert.deepEqual([one.guestName, one.propertyName, one.guestCount, one.totalAmount, one.channel, one.finance, "nights" in one], ["Ana Pérez", "Casa Teide", 2, 240.5, "Airbnb", "Paid", false]);
      for (const t of [text, oneText, JSON.stringify(page), JSON.stringify(one)]) assert.doesNotMatch(t, /X1234567|1990-01-01|documentNumber|dateOfBirth/);
    });

    test("the status filter of reservations finds the guests who already checked in, in the order of the list", async () => {
      const { page } = await call("list_reservations", { status: "confirmed" });
      assert.deepEqual([ids(page), page.total], [["r1", "r2", "r6"], 3]);
      assert.deepEqual(ids((await call("list_reservations", { status: "confirmed", limit: 2, offset: 1 })).page), ["r2", "r6"]);
      assert.deepEqual(ids((await call("list_reservations", { status: "completed" })).page), ["r4"]);
      requests = [];
      await call("list_reservations", { status: "confirmed", propertyId: "prop_1", checkInFrom: "2026-11-01", checkInTo: "2026-11-30" });
      assert.deepEqual(requests.map((r) => ["propertyId", "checkInFrom", "checkInTo"].map((k) => r.searchParams.get(k))), Array(2).fill(["prop_1", "2026-11-01", "2026-11-30"]));
    });

    if (!claude) test("a created reservation is translated too", async () => {
      const { page, text } = await call("create_reservation", { propertyId: "prop_1", checkIn: "2026-11-03", checkOut: "2026-11-06", guestCount: 2, guest: { name: "Ana" } });
      assert.deepEqual([page.status, page.storedStatus, page.guestCount], ["confirmed", "Confirmed", 2]);
      assert.doesNotMatch(text, /X1234567/);
    });

    test("properties keep their address, and never show the stored credentials", async () => {
      const { page, text } = await call("list_properties");
      assert.deepEqual(page.data.map((p) => [p.address, p.capacity, p.isActive, p.licenseNumber]), [[{ street: "Calle Mayor 1", city: "La Laguna" }, 4, true, "VV-38-1"], [{ city: "Santa Cruz" }, 2, false, undefined]]);
      assert.doesNotMatch(text + JSON.stringify(page), /SECRET-PASSWORD|registryAccess|600000000/);
    });

    test("bank transactions: every row, and the answer of a match that the API did", async () => {
      const { page } = await call("list_transactions");
      assert.deepEqual(words(page), [["posted", "matched"], ["pending", "raw"], [undefined, undefined], ["excluded", undefined], ["pending", "recognized"], ["posted", "categorized"]]);
      const { page: matched } = await call("match_transaction_to_invoice", { transactionId: "t1", documentId: "inv_1", documentType: "invoice", confirm: true });
      assert.deepEqual([matched.status, matched.storedStatus, matched.reconciled], ["posted", "matched", true]);
      const { page: categorized } = await call("categorize_transaction", { id: "t2", category: "travel" });
      assert.deepEqual([categorized.status, categorized.storedStatus], ["pending", "raw"]);
    });

    test("bank accounts with empty fields", async () => {
      const { page, text } = await call("list_bank_accounts");
      assert.deepEqual(page.data, [{ id: "c1", provider: "csv", accountName: "Cuenta", isActive: true, ibanLast4: "6789" }]);
      assert.doesNotMatch(text, /ES79/);
      assert.equal((await call("get_bank_account", { id: "c1" })).page.ibanLast4, "6789");
    });

    test("a status that the app does not store is refused before any request", async () => {
      for (const [name, status] of [["list_transactions", "pending"], ["list_transactions", "posted"], ["list_reservations", "no_show"]] as const) {
        const result = await client.callTool({ name, arguments: { status } });
        assert.equal(result.isError, true, status);
        assert.equal(requests.length, 0, status);
        assert.match(JSON.stringify(result.content), /without 'status'/, status);
      }
      assert.deepEqual(ids((await call("list_transactions", { status: "excluded" })).page), ["t4"]);
    });

    test("anomalies of both severities", async () => {
      const { page } = await call("anomaly_list");
      assert.deepEqual(words(page, "severity", "storedSeverity"), [["medium", "warning"], ["critical", undefined]]);
    });

    test("every answer about a VeriFactu submission reaches the agent, and only an error invites to resubmit", async () => {
      const said: Row = { pending: "pending", submitted: "pending", accepted: "accepted", rejected: undefined, error: "failed", halted: undefined };
      for (const [stored, status] of Object.entries(said)) {
        const { page } = await call("verifactu_status", { invoiceId: stored });
        assert.deepEqual([page.status, page.storedStatus, page.accepted, page.environment], [status, status === stored ? undefined : stored, stored === "accepted", "unknown"], stored);
      }
      for (const invoiceId of ["test", "real"]) {
        const { page } = await call("verifactu_status", { invoiceId });
        assert.deepEqual([page.status, page.sandbox, "environment" in page], ["accepted", invoiceId === "test", false], invoiceId);
      }
      for (const answer of ["accepted", "rejected", "error", "skipped"]) {
        const { page, text } = await call("verifactu_resubmit", { invoiceId: answer, confirm: true });
        assert.deepEqual([page.status, page.skipped], [said[answer], answer === "skipped" ? true : undefined], answer);
        assert.equal("environment" in page, false);
        // The Claude profile shows the data without a title.
        if (!claude) assert.match(text, answer === "skipped" ? /VeriFactu: nothing was sent/ : /VeriFactu Resubmitted/, answer);
      }
    });

    // The Claude profile does not have these two tools.
    if (!claude) test("TicketBAI: the stored answer is read, and a test submission is refused before any request", async () => {
      const refused = await client.callTool({ name: "ticketbai_submit", arguments: { invoiceId: "inv_1", sandbox: true, confirm: true } });
      assert.equal(refused.isError, true);
      assert.equal(requests.length, 0);
      assert.match(JSON.stringify(refused.content), /No request was sent.*Ask a person/);
      for (const sandbox of [undefined, false]) {
        const { page, text } = await call("ticketbai_submit", { invoiceId: "inv_1", sandbox, confirm: true });
        assert.deepEqual([page.accepted, page.tbaiIdentifier, page.csv], [true, "TBAI-9", "CSV-9"]);
        assert.match(text, /submission accepted.*TBAI-9.*CSV-9.*example\.test\/qr.*the one set in the workspace/);
        assert.doesNotMatch(text, /Simulated/);
      }
      assert.deepEqual(bodies, ["{}", "{}"], "the flag is never sent");
      assert.match((await call("ticketbai_submit", { invoiceId: "again", confirm: true })).text, /Nothing was sent again.*the one of that earlier submission/);
      const { page, text } = await call("ticketbai_status", { invoiceId: "rejected" });
      assert.deepEqual([page.accepted, page.estado, page.tbaiIdentifier], [false, "rejected", "TBAI-9"]);
      assert.match(text, /Status: rejected.*Accepted: no.*TBAI-9.*CSV-9.*example\.test\/qr.*Submitted at: 2.*Errors: B4_2000003/);
      assert.doesNotMatch(text, /undefined/);
      const none = await client.callTool({ name: "ticketbai_status", arguments: { invoiceId: "none" } });
      assert.equal(none.isError, true);
      assert.match(JSON.stringify(none.content), /does not prove that nothing was sent/);
      const { text: description } = await call("describe_tool", { name: "ticketbai_status" });
      for (const word of ["estado", "accepted", "TBAI identifier", "CSV", "QR URL", "submittedAt", "errors"]) assert.ok(description.includes(word), word);
      assert.doesNotMatch(description, /rejectionReason|territory/);
    });
  });
}

test("demo mode says that no TicketBAI submission was made", async () => {
  const mcp = new McpServer({ name: "stored-demo", version: "1.0.0" }), client = new Client({ name: "stored-demo-test", version: "1.0.0" });
  registerMcpSurface(mcp, new DemoFrihetClient(), localMcpSurfaceComposition(false, true, false));
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await Promise.all([client.connect(ct), mcp.connect(st)]);
  try {
    await client.listTools();
    for (const name of ["ticketbai_submit", "ticketbai_status"]) {
      const result = await client.callTool({ name, arguments: { invoiceId: "demo_inv_001", ...(name === "ticketbai_submit" ? { confirm: true } : {}) } });
      assert.match(JSON.stringify(result.content), /no submission was made/, name);
    }
  } finally { await Promise.allSettled([client.close(), mcp.close()]); }
});

test("demo mode still says that a created reservation was not saved", async () => {
  const mcp = new McpServer({ name: "stored-demo", version: "1.0.0" }), client = new Client({ name: "stored-demo-test", version: "1.0.0" });
  registerMcpSurface(mcp, new DemoFrihetClient(), localMcpSurfaceComposition(false, true, false));
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await Promise.all([client.connect(ct), mcp.connect(st)]);
  try {
    const result = await client.callTool({ name: "create_reservation", arguments: { propertyId: "demo_prop_001", checkIn: "2026-11-03", checkOut: "2026-11-06", guestCount: 2 } });
    assert.equal((result.structuredContent as Row)._demo, true, JSON.stringify(result.content));
    assert.match(JSON.stringify(result.content), /not persisted/);
  } finally { await Promise.allSettled([client.close(), mcp.close()]); }
});
