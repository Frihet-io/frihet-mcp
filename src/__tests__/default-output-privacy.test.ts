/**
 * Output privacy boundary for every server profile, including the default
 * (full) profile served over stdio and by the remote full host.
 *
 * Government tax identifiers, bank account identifiers, webhook signing
 * secrets and authentication credentials must not reach the MCP client in
 * `structuredContent`, text content or dynamic resources. Business fields that
 * agents legitimately need (payment links, request ids, document numbers)
 * must survive.
 */
import assert from "node:assert/strict";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport, getDefaultEnvironment } from "@modelcontextprotocol/sdk/client/stdio.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod/v4";
import type { IFrihetClient } from "../client-interface.js";
import { DemoFrihetClient } from "../demo-client.js";
import { DEMO_TEST_IBAN } from "../demo-fixtures.js";
import { policyOutputCategory, redactPolicyOutput } from "../redaction.js";
import {
  localMcpSurfaceComposition,
  registerMcpSurface,
  remoteMcpSurfaceComposition,
  type McpSurfaceComposition,
} from "../server-composition.js";

const TAX_ID = "B99887766";
const VAT = "ESB99887766";
const NESTED_NIF = "12345678Z";
const VENDOR_TAX = "X7654321L";
const IBAN = "ES7620770024003102575766";
const NESTED_IBAN = "DE89370400440532013000";
const ACCOUNT_NUMBER = 98765432109876;
const SIGNING_SECRET = "whsec_synthetic_signing_value_0001";
const API_KEY_SECRET = "fri_synthetic_api_key_secret_value_0002";
const PRIVATE_VALUES = [TAX_ID, VAT, NESTED_NIF, VENDOR_TAX, IBAN, NESTED_IBAN, String(ACCOUNT_NUMBER), SIGNING_SECRET, API_KEY_SECRET];

const clientRecord = (): Record<string, unknown> => ({
  id: "client_synthetic",
  name: "Synthetic Customer SL",
  email: "billing@example.invalid",
  taxId: TAX_ID,
  tax_id: TAX_ID,
  taxIdNormalized: TAX_ID.toLowerCase(),
  VAT_NUMBER: VAT,
  vatId: VAT,
  searchTokens: ["synthetic", "customer", TAX_ID.toLowerCase()],
  contacts: [
    { name: "Contact", nif: NESTED_NIF, bank: { iban: NESTED_IBAN, bic: "COBADEFFXXX" } },
    { name: "Other", vendorTaxId: VENDOR_TAX, hasSecret: true, idDocument: { type: "dni", number: NESTED_NIF } },
  ],
  bankAccount: { iban: IBAN, holder: "Synthetic Customer SL" },
  accountNumber: ACCOUNT_NUMBER,
  apiKeySecret: API_KEY_SECRET,
  notes: `Customer ${TAX_ID} pays to ${IBAN}`,
  // Business fields that must survive the boundary.
  paymentUrl: "https://pay.example.invalid/l/abc",
  requestId: "req_synthetic_1",
  documentNumber: "F-2026-0001",
});

function stubApi(): IFrihetClient {
  return new Proxy({}, {
    get: (_target, method) => async () => {
      if (method === "listClients") return { data: [clientRecord()], total: 1, limit: 20, offset: 0 };
      if (method === "getClient") return clientRecord();
      if (method === "listBankAccounts") {
        return {
          data: [{ id: "bank_synthetic", alias: "Main", iban: IBAN, accountNumber: String(ACCOUNT_NUMBER), currency: "EUR", balance: 10 }],
          total: 1, limit: 20, offset: 0,
        };
      }
      if (method === "getBankAccount") return { id: "bank_synthetic", alias: "Main", iban: IBAN, currency: "EUR", balance: 10 };
      if (method === "exportPayroll") {
        return {
          month: "2026-10", format: "a3",
          employees: [{
            id: "employee_synthetic", name: "Synthetic Employee", nss: "281234567840", irpfPct: 10,
            salaryGrossAnnual: 30000, convenioColectivo: null, categoriaProfesional: null,
            prorrateoPagasExtras: false, formaPago: "transferencia", iban: IBAN,
          }],
          summary: { exportedCount: 1, skippedNotReady: 0, totalGrossAnnual: 30000 },
        };
      }
      if (method === "createWebhook") {
        return {
          id: "webhook_synthetic", name: "Synthetic", url: "https://example.invalid/hook",
          events: ["invoice.created"], status: "active", hasSecret: true, secret: SIGNING_SECRET,
        };
      }
      if (method === "getBusinessContext") {
        return { business: { name: "Synthetic SL", taxId: TAX_ID, iban: IBAN, country: "ES" }, plan: { name: "pro" } };
      }
      return { id: "synthetic" };
    },
  }) as IFrihetClient;
}

async function connect(api: IFrihetClient, composition: McpSurfaceComposition) {
  const server = new McpServer({ name: "output-privacy-test", version: "1.0.0" });
  registerMcpSurface(server, api, composition);
  const client = new Client({ name: "output-privacy-client", version: "1.0.0" });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await Promise.all([client.connect(ct), server.connect(st)]);
  return { client, close: () => Promise.allSettled([client.close(), server.close()]) };
}

function assertNoPrivateValues(label: string, value: unknown, extra: readonly string[] = []): void {
  const serialized = JSON.stringify(value);
  for (const secret of [...PRIVATE_VALUES, ...extra]) {
    assert.equal(serialized.includes(secret), false, `${label} leaked ${secret}`);
    assert.equal(serialized.toLowerCase().includes(secret.toLowerCase()), false, `${label} leaked ${secret} (case-folded)`);
  }
}

const compositions: Array<[string, McpSurfaceComposition]> = [
  ["default local profile", localMcpSurfaceComposition(false, false)],
  ["default local profile (grouped)", localMcpSurfaceComposition(false, true)],
  ["remote full host (grouped)", remoteMcpSurfaceComposition(false, true)],
  ["remote full host (full tools)", remoteMcpSurfaceComposition(false, false)],
];

for (const [label, composition] of compositions) {
  test(`${label}: client reads withhold tax and bank identifiers, keep business fields`, async () => {
    const { client, close } = await connect(stubApi(), composition);
    try {
      for (const call of [
        { name: "list_clients", arguments: {} },
        { name: "get_client", arguments: { id: "client_synthetic" } },
      ]) {
        const result = await client.callTool(call);
        assert.notEqual(result.isError, true, `${call.name} failed: ${JSON.stringify(result.content)}`);
        assertNoPrivateValues(`${label} ${call.name}`, result);
        const structured = result.structuredContent as Record<string, unknown>;
        const record = (call.name === "list_clients" ? (structured.data as Record<string, unknown>[])[0] : structured)!;
        for (const key of ["taxId", "tax_id", "taxIdNormalized", "VAT_NUMBER", "vatId", "apiKeySecret"]) {
          assert.equal(key in record, false, `${call.name} kept ${key}`);
        }
        assert.equal(record.paymentUrl, "https://pay.example.invalid/l/abc");
        assert.equal(record.requestId, "req_synthetic_1");
        assert.equal(record.documentNumber, "F-2026-0001");
        assert.equal(record.name, "Synthetic Customer SL");
        const contacts = record.contacts as Record<string, unknown>[];
        assert.equal(contacts[1]!.hasSecret, true, "boolean flags are not credentials");
        assert.equal((contacts[0]!.bank as Record<string, unknown>).bic, "COBADEFFXXX");
        assert.match(JSON.stringify(result.content), /Synthetic Customer SL/);
      }
    } finally { await close(); }
  });

  test(`${label}: bank accounts expose only the last 4 digits`, async () => {
    const { client, close } = await connect(stubApi(), composition);
    try {
      const list = await client.callTool({ name: "list_bank_accounts", arguments: {} });
      assert.notEqual(list.isError, true, JSON.stringify(list.content));
      assertNoPrivateValues(`${label} list_bank_accounts`, list);
      const account = ((list.structuredContent as Record<string, unknown>).data as Record<string, unknown>[])[0]!;
      assert.equal(account.ibanLast4, "5766");
      const single = await client.callTool({ name: "get_bank_account", arguments: { id: "bank_synthetic" } });
      assert.notEqual(single.isError, true, JSON.stringify(single.content));
      assertNoPrivateValues(`${label} get_bank_account`, single);
      assert.equal((single.structuredContent as Record<string, unknown>).ibanLast4, "5766");
    } finally { await close(); }
  });

  test(`${label}: payroll export and webhook creation stay valid without identifiers or secrets`, async () => {
    const { client, close } = await connect(stubApi(), composition);
    try {
      const payroll = await client.callTool({ name: "payroll_export", arguments: { format: "a3", month: "2026-10" } });
      assert.notEqual(payroll.isError, true, JSON.stringify(payroll.content));
      assertNoPrivateValues(`${label} payroll_export`, payroll);
      const employee = ((payroll.structuredContent as Record<string, unknown>).employees as Record<string, unknown>[])[0]!;
      assert.equal(employee.iban, "****5766");

      const webhook = await client.callTool({
        name: "create_webhook",
        arguments: { name: "Synthetic", url: "https://example.invalid/hook", events: ["invoice.created"], secret: SIGNING_SECRET, confirm: true },
      });
      assert.notEqual(webhook.isError, true, JSON.stringify(webhook.content));
      assertNoPrivateValues(`${label} create_webhook`, webhook);
      assert.equal((webhook.structuredContent as Record<string, unknown>).hasSecret, true);
    } finally { await close(); }
  });
}

test("default local profile: dynamic business resource withholds identifiers", async () => {
  const { client, close } = await connect(stubApi(), localMcpSurfaceComposition(false, false));
  try {
    const resource = await client.readResource({ uri: "frihet://business-profile" });
    assertNoPrivateValues("frihet://business-profile", resource);
    assert.match(JSON.stringify(resource), /Synthetic SL/);
  } finally { await close(); }
});

test("FRIHET_DEMO=1 over stdio: fixture tax ids and the test IBAN never reach the client", async () => {
  const demo = new DemoFrihetClient();
  const fixtureRecords = [
    ...(await demo.listClients({ limit: 100 })).data,
    ...(await demo.listVendors({ limit: 100 })).data,
  ] as Record<string, unknown>[];
  const fixtureTaxIds = fixtureRecords
    .map((record) => record.taxId).filter((value): value is string => typeof value === "string");
  assert.ok(fixtureTaxIds.includes("B12345678"), "fixture precondition");

  const entry = fileURLToPath(new URL("../index.js", import.meta.url));
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [entry],
    env: { ...getDefaultEnvironment(), FRIHET_DEMO: "1" },
    stderr: "pipe",
  });
  const client = new Client({ name: "demo-stdio-privacy-client", version: "1.0.0" });
  try {
    await client.connect(transport);
    for (const name of ["list_clients", "list_vendors", "list_bank_accounts"]) {
      const result = await client.callTool({ name, arguments: {} });
      assert.notEqual(result.isError, true, `${name} failed: ${JSON.stringify(result.content)}`);
      assertNoPrivateValues(`demo ${name}`, result, [...fixtureTaxIds, DEMO_TEST_IBAN]);
      assert.equal((result.structuredContent as Record<string, unknown>)._demo, true);
    }
  } finally { await client.close(); }
});

test("output without withheld fields is returned unchanged, including embedded JSON text", () => {
  const embedded = '{"amount": 1.10, "big": 12345678901234567890, "note":"kept"}';
  const result = {
    content: [{ type: "text", text: `Invoice:\n${embedded}` }, { type: "text", text: embedded }],
    structuredContent: { id: "inv_1", total: 1.1, raw: embedded, items: [{ taxRate: 21, ibanLast4: "1332", bankAccountId: "acc_1" }] },
  };
  const out = redactPolicyOutput(result);
  assert.deepEqual(out, result);
  assert.equal(JSON.stringify(out), JSON.stringify(result));
  assert.notEqual(out, result, "returns a clone, never the live object");
});

test("every output schema stays satisfiable after the boundary: removed keys optional, masked keys strings", () => {
  const offenders: string[] = [];
  const unwrap = (schema: z.ZodType): z.ZodType => {
    let current = schema;
    for (;;) {
      const def = (current as unknown as { def: { type: string; innerType?: z.ZodType } }).def;
      if ((def.type === "optional" || def.type === "nullable" || def.type === "default") && def.innerType) current = def.innerType;
      else return current;
    }
  };
  const walk = (schema: unknown, tool: string, path: string, depth = 0): void => {
    if (depth > 24 || !(schema instanceof z.ZodType)) return;
    const def = (schema as unknown as { def: Record<string, unknown> & { type: string } }).def;
    if (def.type === "object") {
      for (const [key, child] of Object.entries(def.shape as Record<string, z.ZodType>)) {
        const category = policyOutputCategory(key);
        const childType = (child as unknown as { def: { type: string } }).def.type;
        if (category === "remove" && childType !== "optional" && unwrap(child) instanceof z.ZodBoolean === false) {
          offenders.push(`${tool}${path}.${key} is required but removed`);
        }
        if (category === "mask" && !(unwrap(child) instanceof z.ZodString)) {
          offenders.push(`${tool}${path}.${key} is masked but not a string`);
        }
        walk(child, tool, `${path}.${key}`, depth + 1);
      }
      return;
    }
    for (const key of ["innerType", "element", "valueType", "catchall"]) walk(def[key], tool, path, depth + 1);
    for (const option of (def.options as unknown[] | undefined) ?? []) walk(option, tool, path, depth + 1);
  };
  const capture = {
    registerTool(name: string, config: { outputSchema?: unknown }) {
      const schema = config.outputSchema;
      walk(schema instanceof z.ZodType ? schema : schema ? z.object(schema as z.ZodRawShape) : undefined, name, "");
    },
    registerResource() {},
    registerPrompt() {},
  };
  registerMcpSurface(capture as unknown as McpServer, stubApi(), localMcpSurfaceComposition(false, false));
  assert.deepEqual(offenders, []);
});

test("grouped discovery still documents sensitive input parameters by name", async () => {
  const { client, close } = await connect(stubApi(), remoteMcpSurfaceComposition(false, true));
  try {
    for (const [tool, field] of [["create_client", "taxId"], ["update_client", "taxId"], ["create_webhook", "secret"], ["frihet_tax_id_vies_lookup", "vatNumber"]] as const) {
      const result = await client.callTool({ name: "describe_tool", arguments: { name: tool } });
      assert.notEqual(result.isError, true, JSON.stringify(result.content));
      const fields = (result.structuredContent as { inputFields?: unknown }).inputFields;
      assert.ok(Array.isArray(fields) && fields.includes(field), `${tool} must still list ${field}`);
    }
  } finally { await close(); }
});

test("redaction stays linear on long whitespace runs", () => {
  const run = " ".repeat(100_000);
  const result = {
    content: [{ type: "text", text: `{"taxId": "${TAX_ID}",${run}"name": "x"}${run}` }],
    structuredContent: { id: "c1", taxId: TAX_ID, notes: run, items: [{ description: run }] },
  };
  const started = performance.now();
  const out = redactPolicyOutput(result);
  const elapsed = performance.now() - started;
  assertNoPrivateValues("whitespace run", out);
  assert.equal((out.structuredContent as Record<string, unknown>).notes, run);
  assert.ok(elapsed < 200, `redaction took ${elapsed.toFixed(0)} ms on 100k-space runs`);
});

// Reviewed profiles sit behind the same boundary. Each composition a host can
// select (stdio: any mode, full or grouped; Worker: OpenAI full) must withhold
// the identifiers through a real client call, not only keep its tool count.
const reviewedCompositions: Array<[string, McpSurfaceComposition]> = [
  ["remote OpenAI profile", remoteMcpSurfaceComposition(true, false)],
];
for (const grouped of [false, true]) {
  const mode = grouped ? "grouped" : "full";
  reviewedCompositions.push(
    [`local OpenAI profile (${mode})`, localMcpSurfaceComposition(true, grouped)],
    [`local Google profile (${mode})`, localMcpSurfaceComposition(false, grouped, false, true)],
    [`local Muse profile (${mode})`, localMcpSurfaceComposition(false, grouped, false, false, true)],
  );
}

for (const [label, composition] of reviewedCompositions) {
  test(`${label}: client reads withhold tax and bank identifiers`, async () => {
    const { client, close } = await connect(stubApi(), composition);
    try {
      for (const call of [
        { name: "list_clients", arguments: {} },
        { name: "get_client", arguments: { id: "client_synthetic" } },
      ]) {
        const result = await client.callTool(call);
        assert.notEqual(result.isError, true, `${label} ${call.name} failed: ${JSON.stringify(result.content)}`);
        assertNoPrivateValues(`${label} ${call.name}`, result);
        assert.match(JSON.stringify(result), /Synthetic Customer SL/, `${label} ${call.name} returned no client record`);
      }
    } finally { await close(); }
  });
}

// Profile wrappers that delete withheld keys in place must not stop the
// boundary from scrubbing copies of those values in document free text.
test("every profile scrubs copies of withheld values from document notes and descriptions", async () => {
  const demo = new DemoFrihetClient();
  const inject = (record: unknown): unknown =>
    record !== null && typeof record === "object" && !Array.isArray(record) && typeof (record as { id?: unknown }).id === "string"
      ? { ...record, clientTaxId: TAX_ID, iban: IBAN, notes: `Pay to ${IBAN}, CIF ${TAX_ID}`, description: `CIF ${TAX_ID} / ${IBAN}` }
      : record;
  const api = new Proxy(demo, {
    get: (target, method) => {
      const value = (target as unknown as Record<PropertyKey, unknown>)[method];
      if (typeof value !== "function") return value;
      return async (...args: unknown[]) => {
        const result = await (value as (...a: unknown[]) => Promise<unknown>).apply(target, args);
        const list = result as { data?: unknown[] } | null;
        return list && Array.isArray(list.data) ? { ...list, data: list.data.map(inject) } : inject(result);
      };
    },
  }) as unknown as IFrihetClient;
  const ids = {
    get_invoice: (await demo.listInvoices({ limit: 1 })).data[0]!.id,
    get_quote: (await demo.listQuotes({ limit: 1 })).data[0]!.id,
    get_expense: (await demo.listExpenses({ limit: 1 })).data[0]!.id,
  };
  const profiles: Array<[string, McpSurfaceComposition]> = [
    ["default local", localMcpSurfaceComposition(false, false)],
    ["remote full host", remoteMcpSurfaceComposition(false, false)],
    ["local OpenAI", localMcpSurfaceComposition(true, false)],
    ["remote OpenAI", remoteMcpSurfaceComposition(true, false)],
    ["local Claude", localMcpSurfaceComposition(false, false, true)],
    ["local Google", localMcpSurfaceComposition(false, false, false, true)],
    ["local Muse", localMcpSurfaceComposition(false, false, false, false, true)],
  ];
  for (const [label, composition] of profiles) {
    const { client, close } = await connect(api, composition);
    try {
      const listed = new Set((await client.listTools()).tools.map((tool) => tool.name));
      let calls = 0;
      for (const [name, args] of [
        ["get_invoice", { id: ids.get_invoice }], ["get_quote", { id: ids.get_quote }],
        ["get_expense", { id: ids.get_expense }], ["list_expenses", {}],
      ] as const) {
        if (!listed.has(name)) continue;
        const result = await client.callTool({ name, arguments: args });
        assert.notEqual(result.isError, true, `${label} ${name} failed: ${JSON.stringify(result.content)}`);
        assertNoPrivateValues(`${label} ${name}`, result);
        calls++;
      }
      assert.ok(calls > 0, `${label} exercised no document tool`);
    } finally { await close(); }
  }
});

test("every profile scrubs formatted tax IDs, spaced/dashed IBANs, domestic bodies, and prefix variants without false positives", async () => {
  const ES_IBAN = "ES9121000418450200051332";
  const ES_DOMESTIC = "21000418450200051332";
  const DE_DOMESTIC = "370400440532013000";
  const PREFIXED_NIF = "ESB99887766";
  const BARE_NIF = "B99887766";
  const DOTTED_DNI = "12.345.678-Z";

  const formattedLeaks = [
    "B-99.887.766",
    "B 99 887 766",
    "b-99.887.766",
    "ES-B-99.887.766",
    "ESB99887766",
    "B99887766",
    DOTTED_DNI,
    "12345678Z",
    "ES91 2100 0418 4502 0005 1332",
    "ES91-2100-0418-4502-0005-1332",
    "ES91.2100.0418.4502.0005.1332",
    ES_IBAN,
    ES_DOMESTIC,
    "2100-0418-45-0200051332",
    "2100 0418 45 0200051332",
    "DE89 3704 0044 0532 0130 00",
    "3704 0044 0532 0130 00",
    DE_DOMESTIC,
  ];

  // 1. Direct unit coverage on redactPolicyOutput: stored country-prefixed NIF,
  //    bare NIF receiving prefixed text, formatted IBANs & domestic bodies,
  //    plus false-positive protection on normal invoice numbers/dates/amounts/IDs.
  const directInput = {
    content: [{
      type: "text",
      text: [
        "Invoice F-2026-0001 dated 2026-12-06 amount 1234.56 EUR (998877.66)",
        "Pay to B-99.887.766 / b 99 887 766 / ES-B-99.887.766 / 12.345.678-Z",
        "Wire: ES91 2100 0418 4502 0005 1332 or ES91-2100-0418-4502-0005-1332",
        "CCC: 21000418450200051332 / 2100-0418-45-0200051332 / 3704 0044 0532 0130 00",
        "Keep short=1332 order=1234567890 ref=F-2026-0001",
      ].join("\n"),
    }],
    structuredContent: {
      id: "inv_synthetic_1",
      documentNumber: "F-2026-0001",
      taxId: PREFIXED_NIF,
      altTaxId: BARE_NIF,
      dni: NESTED_NIF,
      iban: ES_IBAN,
      secondaryIban: "DE89 3704 0044 0532 0130 00",
      shortPin: "1234",
      notes: "Pay to B-99.887.766 or ES91 2100 0418 4502 0005 1332 (CCC 2100 0418 45 0200051332); keep F-2026-0001, 2026-12-06, 1234.56, 1234",
    },
  };
  const directOut = redactPolicyOutput(directInput);
  assertNoPrivateValues("direct formatted variants", directOut, formattedLeaks);
  const directNotes = (directOut.structuredContent as Record<string, unknown>).notes as string;
  assert.match(directNotes, /^Pay to \[redacted\] or \*\*\*\*1332 \(CCC \*\*\*\*1332\); keep F-2026-0001, 2026-12-06, 1234\.56, 1234$/u);
  const directText = (directOut.content as Array<{ text: string }>)[0]!.text;
  assert.match(directText, /Invoice F-2026-0001 dated 2026-12-06 amount 1234\.56 EUR \(998877\.66\)/u);
  assert.match(directText, /Keep short=1332 order=1234567890 ref=F-2026-0001/u);

  // Bare stored tax ID must still scrub country-prefixed variants in free text,
  // while leaving prose prepositions like "Pay to " intact.
  const bareStored = redactPolicyOutput({
    structuredContent: {
      id: "c_bare",
      taxId: BARE_NIF,
      accountNumber: ES_DOMESTIC,
      notes: "Pay to B-99.887.766 or VAT ESB99887766 / ES-B-99.887.766; IBAN ES91 2100 0418 4502 0005 1332",
    },
  });
  assertNoPrivateValues("bare stored variants", bareStored, [
    "B-99.887.766", "ESB99887766", "ES-B-99.887.766", BARE_NIF, ES_IBAN, ES_DOMESTIC, "ES91 2100 0418 4502 0005 1332",
  ]);
  assert.equal(
    (bareStored.structuredContent as Record<string, unknown>).notes,
    "Pay to [redacted] or VAT [redacted] / [redacted]; IBAN ****1332",
  );

  // Token-boundary guard: withheld values must not scrub inside longer alphanumeric
  // tokens such as a 10-digit order number or an extended reference code.
  const boundaryGuard = redactPolicyOutput({
    structuredContent: {
      id: "c_num",
      taxId: "12345678",
      altTaxId: BARE_NIF,
      notes: "Order 1234567890 ref order_B998877660 dated 2026-12-06 amount 1234.56; exact 12345678 and B-99.887.766",
    },
  });
  assert.equal(
    (boundaryGuard.structuredContent as Record<string, unknown>).notes,
    "Order 1234567890 ref order_B998877660 dated 2026-12-06 amount 1234.56; exact [redacted] and [redacted]",
  );

  // 2. End-to-end across default, Claude, and remote/full server profiles.
  const formattedApi = new Proxy({}, {
    get: (_target, method) => async () => {
      if (method === "getClient") {
        return {
          id: "client_fmt",
          name: "Synthetic Formatted SL",
          taxId: PREFIXED_NIF,
          nif: NESTED_NIF,
          bankAccount: { iban: ES_IBAN, holder: "Synthetic Formatted SL" },
          notes: "Order INV-9001 dated 2026-12-06 amount 1234.56; CIF B-99.887.766, DNI 12.345.678-Z, IBAN ES91 2100 0418 4502 0005 1332, CCC 2100-0418-45-0200051332",
        };
      }
      if (method === "getInvoice") {
        return {
          id: "inv_fmt",
          documentNumber: "F-2026-0001",
          clientName: "Synthetic Formatted SL",
          clientTaxId: BARE_NIF,
          iban: ES_IBAN,
          date: "2026-12-06",
          total: 1234.56,
          notes: "Order INV-9001 VAT ESB99887766 / B 99 887 766; transfer ES91-2100-0418-4502-0005-1332 or 21000418450200051332",
          items: [{ description: "Service ES-B-99.887.766", quantity: 1, unitPrice: 1234.56 }],
        };
      }
      return { id: "synthetic" };
    },
  }) as IFrihetClient;

  const profileMatrix: Array<[string, McpSurfaceComposition]> = [
    ["default local", localMcpSurfaceComposition(false, false)],
    ["default local (grouped)", localMcpSurfaceComposition(false, true)],
    ["remote full host (full)", remoteMcpSurfaceComposition(false, false)],
    ["remote full host (grouped)", remoteMcpSurfaceComposition(false, true)],
    ["local Claude", localMcpSurfaceComposition(false, true, true)],
    ["remote Claude", remoteMcpSurfaceComposition(false, true, true)],
    ["remote OpenAI", remoteMcpSurfaceComposition(true, false)],
    ["local Google", localMcpSurfaceComposition(false, false, false, true)],
    ["local Muse", localMcpSurfaceComposition(false, false, false, false, true)],
  ];

  for (const [label, composition] of profileMatrix) {
    const { client, close } = await connect(formattedApi, composition);
    try {
      for (const [tool, id] of [["get_client", "client_fmt"], ["get_invoice", "inv_fmt"]] as const) {
        const result = await client.callTool({ name: tool, arguments: { id } });
        assert.notEqual(result.isError, true, `${label} ${tool} failed: ${JSON.stringify(result.content)}`);
        assertNoPrivateValues(`${label} ${tool}`, result, formattedLeaks);
        const serialized = JSON.stringify(result);
        if (!label.includes("OpenAI")) {
          assert.match(serialized, /Order INV-9001/, `${label} ${tool} dropped benign order reference`);
        }
        if (tool === "get_invoice") {
          assert.match(serialized, /1234\.56/, `${label} ${tool} dropped benign amount`);
          if (label.startsWith("default") || label.startsWith("remote full")) {
            assert.match(serialized, /F-2026-0001/, `${label} ${tool} dropped benign invoice number`);
          }
        }
      }
    } finally { await close(); }
  }
});

test("get_invoice_einvoice and einvoice_export scope exception: unredacted XML/PDF on unreviewed profiles, excluded on reviewed profiles", async () => {
  const E_INVOICE_NIF = "B99887766";
  const E_INVOICE_IBAN = "ES9121000418450200051332";
  const einvoiceApi = new Proxy({}, {
    get: (_target, method) => async () => {
      if (method === "getInvoiceEInvoice") {
        return {
          id: "inv_einvoice_1",
          contentType: "application/xml",
          sizeBytes: 120,
          xml: `<Invoice><SellerTaxID>${E_INVOICE_NIF}</SellerTaxID><IBAN>${E_INVOICE_IBAN}</IBAN></Invoice>`,
          filename: "inv_einvoice_1.xml",
        };
      }
      if (method === "exportEInvoice") {
        return {
          invoiceId: "inv_einvoice_1",
          format: "facturae",
          signed: false,
          filename: "inv_einvoice_1.xml",
          contentType: "application/xml",
          xml: `<Facturae><SellerTaxID>${E_INVOICE_NIF}</SellerTaxID><IBAN>${E_INVOICE_IBAN}</IBAN></Facturae>`,
        };
      }
      return { id: "synthetic" };
    },
  }) as IFrihetClient;

  for (const [label, composition] of [
    ["default local", localMcpSurfaceComposition(false, false)],
    ["remote full host", remoteMcpSurfaceComposition(false, false)],
  ] as const) {
    const { client, close } = await connect(einvoiceApi, composition);
    try {
      const listed = (await client.listTools()).tools;
      const getTool = listed.find((entry) => entry.name === "get_invoice_einvoice");
      assert.ok(getTool, `${label} must expose get_invoice_einvoice`);
      assert.match(getTool.description ?? "", /tax IDs and IBANs unredacted/iu);

      const getResult = await client.callTool({ name: "get_invoice_einvoice", arguments: { id: "inv_einvoice_1" } });
      assert.notEqual(getResult.isError, true, JSON.stringify(getResult.content));
      const getStructured = getResult.structuredContent as { xml?: string };
      assert.ok(getStructured.xml?.includes(E_INVOICE_NIF), `${label} must preserve seller tax ID in get_invoice_einvoice XML`);
      assert.ok(getStructured.xml?.includes(E_INVOICE_IBAN), `${label} must preserve IBAN in get_invoice_einvoice XML`);

      const exportTool = listed.find((entry) => entry.name === "einvoice_export");
      assert.ok(exportTool, `${label} must expose einvoice_export`);
      assert.match(exportTool.description ?? "", /tax IDs and IBANs unredacted/iu);

      const exportResult = await client.callTool({
        name: "einvoice_export",
        arguments: { invoiceId: "inv_einvoice_1", format: "facturae" },
      });
      assert.notEqual(exportResult.isError, true, JSON.stringify(exportResult.content));
      const exportStructured = exportResult.structuredContent as { xml?: string };
      assert.ok(exportStructured.xml?.includes(E_INVOICE_NIF), `${label} must preserve seller tax ID in einvoice_export XML`);
      assert.ok(exportStructured.xml?.includes(E_INVOICE_IBAN), `${label} must preserve IBAN in einvoice_export XML`);
    } finally { await close(); }
  }

  for (const [label, composition] of [
    ["local Claude", localMcpSurfaceComposition(false, true, true)],
    ["remote OpenAI", remoteMcpSurfaceComposition(true, false)],
    ["local Google", localMcpSurfaceComposition(false, false, false, true)],
    ["local Muse", localMcpSurfaceComposition(false, false, false, false, true)],
  ] as const) {
    const { client, close } = await connect(einvoiceApi, composition);
    try {
      const listed = (await client.listTools()).tools.map((entry) => entry.name);
      assert.equal(listed.includes("get_invoice_einvoice"), false, `${label} must exclude get_invoice_einvoice`);
      assert.equal(listed.includes("einvoice_export"), false, `${label} must exclude einvoice_export`);
    } finally { await close(); }
  }
});

test("payroll_export strips passthrough DNI/SSN/taxId and scrubs formatted copies across default, grouped, and Claude profiles", async () => {
  const PAYROLL_DNI = "12345678Z";
  const PAYROLL_SSN = "987654321";
  const PAYROLL_IBAN = "ES9121000418450200051332";
  const PAYROLL_DOMESTIC = "21000418450200051332";
  const payrollApi = new Proxy({}, {
    get: (_target, method) => async () => {
      if (method === "exportPayroll") {
        return {
          month: "2026-10",
          format: "a3",
          employees: [{
            id: "emp_1",
            name: "Synthetic Payroll Employee",
            nss: "281234567840",
            dni: PAYROLL_DNI,
            ssn: PAYROLL_SSN,
            irpfPct: 12,
            salaryGrossAnnual: 36000,
            convenioColectivo: null,
            categoriaProfesional: null,
            prorrateoPagasExtras: false,
            formaPago: "transferencia",
            iban: PAYROLL_IBAN,
            notes: `DNI 12.345.678-Z SSN 987-65-4321 IBAN ES91 2100 0418 4502 0005 1332 CCC ${PAYROLL_DOMESTIC}`,
          }],
          summary: { exportedCount: 1, skippedNotReady: 0, totalGrossAnnual: 36000 },
        };
      }
      return { id: "synthetic" };
    },
  }) as IFrihetClient;

  const leaked = [
    PAYROLL_DNI, "12.345.678-Z",
    PAYROLL_SSN, "987-65-4321",
    PAYROLL_IBAN, "ES91 2100 0418 4502 0005 1332", PAYROLL_DOMESTIC,
  ];

  for (const [label, composition, expectNssPresent] of [
    ["default local", localMcpSurfaceComposition(false, false), true],
    ["default local (grouped)", localMcpSurfaceComposition(false, true), true],
    ["remote full host (grouped)", remoteMcpSurfaceComposition(false, true), true],
    ["local Claude", localMcpSurfaceComposition(false, true, true), false],
  ] as const) {
    const { client, close } = await connect(payrollApi, composition);
    try {
      const result = await client.callTool({ name: "payroll_export", arguments: { format: "a3", month: "2026-10" } });
      assert.notEqual(result.isError, true, `${label}: ${JSON.stringify(result.content)}`);
      assertNoPrivateValues(`${label} payroll_export`, result, leaked);
      const employee = ((result.structuredContent as Record<string, unknown>).employees as Record<string, unknown>[])[0]!;
      assert.equal("dni" in employee, false, `${label} kept dni`);
      assert.equal("ssn" in employee, false, `${label} kept ssn`);
      if (expectNssPresent) {
        assert.equal(employee.iban, "****1332");
        assert.equal(employee.nss, "281234567840");
      } else {
        assert.equal("iban" in employee, false, `${label} kept iban`);
        assert.equal("nss" in employee, false, `${label} kept nss`);
      }
    } finally { await close(); }
  }
});
