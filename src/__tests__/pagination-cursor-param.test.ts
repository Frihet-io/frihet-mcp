/**
 * Pagination cursor wire-param contract.
 *
 * Bug (verified live): the client built the cursor-pagination query as
 * `after: params?.after`, but the ERP backend reads `req.query.cursor`
 * (functions/src/publicApi.ts:6472 in Frihet-ERP) and returns `nextCursor`.
 * The cursor token therefore never reached the backend, every "next page"
 * request fell back to offset=0, and cursor-based pagination looped on
 * page 1 forever.
 *
 * Current state (post-fix): `after` remains the caller-facing param name on
 * every public list/search method below — tools/*.ts and other callers keep
 * passing `{ after }` unchanged, it's a naming alias only. The wire query
 * key actually sent to the backend is `cursor` (see the doc comment atop
 * `FrihetClient` in src/client.ts); `after` itself is never sent.
 *
 * This spins up a local node:http server (acting as the ERP backend), points
 * a REAL FrihetClient at it, and asserts — for EVERY paginated public method
 * that accepts `after` (the 8 call sites in src/client.ts where the wire
 * query builder has `cursor: apiCursor(params?.after)`) — that the captured query
 * string contains `cursor=<token>` and NOT `after=<token>` when a pagination
 * token is passed.
 *
 * Run: npm test (after build)
 */

import { test, describe, before, after } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { createServer, type Server, type IncomingMessage } from "node:http";
import type { AddressInfo } from "node:net";

import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { FrihetClient } from "../client.js";
import { applyClaudeCandidateProfile } from "../claude-profile.js";
import { claudeToolResult } from "../claude-output-privacy.js";
import { registerOpenAI103CandidateTools } from "../openai-103/openai-expansion-103.js";
import { registerClientTools } from "../tools/clients.js";
import { registerVendorTools } from "../tools/vendors.js";
import { localMcpSurfaceComposition, registerMcpSurface, remoteMcpSurfaceComposition } from "../server-composition.js";
import { initLangfuse } from "../observability.js";
import { clientItemOutput, vendorItemOutput, paginatedOutput, partialScanText } from "../tools/shared.js";
import { partialScanNotice } from "../partial-scan.js";
import type { IFrihetClient } from "../client-interface.js";
import { erpServer, mcpSurface } from "./helpers/erp-parity.js";

interface CapturedRequest {
  method: string;
  path: string; // pathname only (no query)
  query: URLSearchParams;
}

const captured: CapturedRequest[] = [];

let server: Server;
let baseUrl: string;

before(async () => {
  server = createServer((req: IncomingMessage, res) => {
    const url = new URL(req.url ?? "/", "http://localhost");
    captured.push({
      method: req.method ?? "",
      path: url.pathname,
      query: url.searchParams,
    });

    res.setHeader("Content-Type", "application/json");
    res.end(JSON.stringify({ data: [], total: 0, limit: 20, offset: 0 }));
  });

  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  baseUrl = `http://127.0.0.1:${port}`;
});

after(async () => {
  await new Promise<void>((resolve) => server.close(() => resolve()));
});

function makeClient(): FrihetClient {
  return new FrihetClient("fri_test_key", baseUrl);
}

function lastRequest(): CapturedRequest {
  return captured[captured.length - 1]!;
}

const CURSOR_TOKEN = Buffer.from('{"__id":"inv_123"}').toString("base64url"); // the shape the API returns

/**
 * Every public FrihetClient method whose wire-query builder in src/client.ts
 * sends `cursor: apiCursor(params?.after)` — i.e. every method that accepts a
 * caller-facing `after` pagination token. Verified via
 * `grep -n "cursor: apiCursor(" src/client.ts` (8 call sites). Each entry drives the real method with
 * `{ after: CURSOR_TOKEN }` the same way a real caller (or tools/*.ts) would.
 * Add new paginated methods here as they ship so coverage stays exhaustive.
 */
const PAGINATED_ENDPOINTS: Array<{
  method: string;
  invoke: (client: FrihetClient) => Promise<unknown>;
}> = [
  { method: "listInvoices", invoke: (c) => c.listInvoices({ after: CURSOR_TOKEN, limit: 20 }) },
  { method: "searchInvoices", invoke: (c) => c.searchInvoices("acme", { after: CURSOR_TOKEN }) },
  { method: "listExpenses", invoke: (c) => c.listExpenses({ after: CURSOR_TOKEN }) },
  { method: "listClients", invoke: (c) => c.listClients({ after: CURSOR_TOKEN }) },
  { method: "listProducts", invoke: (c) => c.listProducts({ after: CURSOR_TOKEN }) },
  { method: "listQuotes", invoke: (c) => c.listQuotes({ after: CURSOR_TOKEN }) },
  { method: "listVendors", invoke: (c) => c.listVendors({ after: CURSOR_TOKEN }) },
  { method: "listDeposits", invoke: (c) => c.listDeposits({ after: CURSOR_TOKEN }) },
];

describe("Pagination cursor wire param — every list/search method must send `cursor`, not `after`", () => {
  for (const { method, invoke } of PAGINATED_ENDPOINTS) {
    test(`${method}({ after: token }) → query string has cursor=token, no after param`, async () => {
      const client = makeClient();
      await invoke(client);

      const req = lastRequest();
      assert.equal(
        req.query.get("cursor"),
        CURSOR_TOKEN,
        `${method}: backend reads req.query.cursor — token must land there`,
      );
      assert.equal(
        req.query.get("after"),
        null,
        `${method}: the \`after\` param is not read by the backend and must not be sent`,
      );
    });
  }
});

// The ERP routes of these lists read `limit` and `offset` and no cursor, so a
// call with `after` used to get the first page again (#399).
const OFFSET_ONLY_LISTS = [
  "leave_list", "list_kitchen_tickets", "list_menu_items", "list_properties",
  "list_reservations", "list_sales", "list_time_entries", "list_transactions",
];

for (const claude of [false, true]) {
  describe(`Lists that take \`after\`, ${claude ? "Claude" : "general"} profile (#399)`, () => {
    let client: Client;
    let mcp: McpServer;
    before(async () => {
      initLangfuse({});
      mcp = new McpServer({ name: "offset-lists", version: "1.0.0" });
      registerMcpSurface(mcp, makeClient(), localMcpSurfaceComposition(false, true, claude));
      client = new Client({ name: "offset-lists-test", version: "1.0.0" });
      const [ct, st] = InMemoryTransport.createLinkedPair();
      await Promise.all([client.connect(ct), mcp.connect(st)]);
    });
    after(async () => {
      await Promise.allSettled([client.close(), mcp.close()]);
    });

    test("every one either sends the cursor or refuses before any request", async () => {
      const refused: string[] = [];
      for (const tool of (await client.listTools()).tools) {
        if (!tool.inputSchema.properties?.after) continue;
        const requests = captured.length;
        const result = await client.callTool({ name: tool.name, arguments: { after: CURSOR_TOKEN } });
        if (captured.length === requests) refused.push(tool.name);
        else assert.equal(lastRequest().query.get("cursor"), CURSOR_TOKEN, tool.name);
        assert.equal(result.isError === true, captured.length === requests, tool.name);
      }
      assert.deepEqual(refused.sort(), OFFSET_ONLY_LISTS);
    });

    // The schema calls it a "document ID", but the API reads only the cursor it returned. In the lists that read
    // it, anything else drops `offset` too and returns the first page, except in list_products with `isActive: true`.
    test("every one refuses a document ID, and a blank `after` leaves `offset` in force", async () => {
      for (const tool of (await client.listTools()).tools) {
        if (!tool.inputSchema.properties?.after) continue;
        for (const after of ["inv_123", "Zk3PqT9xLmN2vB7cR5wY", "MTIz" /* 123 */, "bnVsbA" /* null */]) {
          const requests = captured.length;
          const result = await client.callTool({ name: tool.name, arguments: { after, offset: 20 } });
          assert.equal(captured.length, requests, `${tool.name} sent ${after} as a cursor`);
          assert.equal(result.isError, true, tool.name);
          assert.equal(result._meta?.["io.frihet/cursorUnsupported"], true, tool.name);
          assert.match((result.content as Array<{ text: string }>)[0]!.text, /'offset'/, tool.name);
        }
        const paged = await client.callTool({ name: tool.name, arguments: { after: "  ", offset: 20 } });
        assert.notEqual(paged.isError, true, tool.name);
        assert.equal(lastRequest().query.get("offset"), "20", tool.name);
        assert.equal(lastRequest().query.has("cursor"), false, tool.name);
      }
    });

    // The API skips what is not base64 and stops at the first "=": a cursor copied with its quotes still pages.
    test("a cursor the API can read is sent as it came", async () => {
      const accented = Buffer.from('{"__id":"inv_123","name":"Ñandú »?"}').toString("base64");
      for (const after of [`"${CURSOR_TOKEN}"`, `\`${CURSOR_TOKEN}\``, `<${CURSOR_TOKEN}>`, `${CURSOR_TOKEN}.`, `${CURSOR_TOKEN}===`, accented, accented.replace(/=+$/, "").replace(/\+/g, "-").replace(/\//g, "_")]) {
        const result = await client.callTool({ name: "list_invoices", arguments: { after } });
        assert.notEqual(result.isError, true, after);
        assert.equal(lastRequest().query.get("cursor"), after);
      }
    });

    // The API slices a text search by `offset` and returns before it reads the cursor.
    test("a text search never takes a cursor, and pages by offset", async () => {
      const searched: string[] = [];
      for (const tool of (await client.listTools()).tools) {
        const text = ["q", "query"].find((p) => tool.inputSchema.properties?.[p]);
        if (!text || !tool.inputSchema.properties?.after) continue;
        searched.push(tool.name);
        const requests = captured.length;
        const refused = await client.callTool({ name: tool.name, arguments: { [text]: "acme", after: CURSOR_TOKEN } });
        assert.equal(captured.length, requests, `${tool.name} sent a cursor the API ignores`);
        assert.equal(refused.isError, true, tool.name);
        assert.match((refused.content as Array<{ text: string }>)[0]!.text, /'offset'/, tool.name);
        const paged = await client.callTool({ name: tool.name, arguments: { [text]: "acme", offset: 20, after: " " } });
        assert.notEqual(paged.isError, true, tool.name);
        assert.equal(lastRequest().query.get("q"), "acme", tool.name);
        assert.equal(lastRequest().query.get("offset"), "20", tool.name);
        // A blank text is no search: the cursor works.
        if (OFFSET_ONLY_LISTS.includes(tool.name)) continue;
        await client.callTool({ name: tool.name, arguments: { [text]: "  ", after: CURSOR_TOKEN } });
        assert.equal(lastRequest().query.get("cursor"), CURSOR_TOKEN, tool.name);
        const sent = captured.length;
        assert.equal((await client.callTool({ name: tool.name, arguments: { [text]: "  ", after: "inv_123" } })).isError, true, tool.name);
        assert.equal(captured.length, sent, tool.name);
      }
      assert.deepEqual(searched.sort(), ["list_clients", "list_menu_items", "list_products", "list_properties", "list_vendors", "search_invoices"]);
    });

    for (const name of OFFSET_ONLY_LISTS) {
      test(`${name} refuses a cursor and says to page by offset`, async () => {
        const result = await client.callTool({ name, arguments: { after: CURSOR_TOKEN, limit: 20 } });
        assert.equal(result.isError, true);
        assert.equal(result.structuredContent, undefined);
        assert.equal(result._meta?.["io.frihet/cursorUnsupported"], true);
        const text = (result.content as Array<{ text: string }>)[0]!.text;
        for (const part of claude ? ["use 'offset' if the tool has it"] : ["use 'offset' if the tool has it", "usa 'offset' si la herramienta lo tiene"]) assert.ok(text.includes(part), part);
        for (const part of claude ? ["No action was performed"] : ["No action was performed", "No se realizó ninguna acción"]) assert.ok(text.includes(part), part);
        assert.ok(!text.includes(CURSOR_TOKEN), "the refusal must not echo the input");
      });

      test(`${name} pages by offset, also when a client fills after with blanks`, async () => {
        for (const extra of [{}, { after: "" }, { after: "  " }]) {
          const requests = captured.length;
          const result = await client.callTool({ name, arguments: { limit: 20, offset: 20, ...extra } });
          assert.notEqual(result.isError, true);
          assert.equal(captured.length, requests + 1);
          assert.equal(lastRequest().query.get("offset"), "20");
          assert.equal(lastRequest().query.has("cursor"), false);
          assert.equal(lastRequest().query.has("after"), false);
        }
      });
    }
  });
}

describe("Product active filter wire contract", () => {
  for (const value of [true, false] as const) {
    test(`listProducts({ isActive: ${value} }) sends the literal boolean string`, async () => {
      const client = makeClient();
      await client.listProducts({ isActive: value });
      assert.equal(lastRequest().query.get("isActive"), String(value));
    });
  }
});

describe("Client & Vendor search, normalization, and listResources limitation truthfulness", () => {
  test("list_clients applies consistent search criteria on page 1 and page 2 when query has zero total matches", async () => {
    const queriedTerms: string[] = [];
    const mockClient = {
      listClients: async (params: { q?: string; offset?: number; limit?: number }) => {
        queriedTerms.push(`${params.q}|${params.offset ?? 0}`);
        if (params.q === "CanariasBlue") {
          return { data: [], total: 0, limit: params.limit ?? 20, offset: params.offset ?? 0 };
        }
        if (params.q === "Canarias Blue") {
          const start = params.offset ?? 0;
          return {
            data: [{ id: `cli_${start + 1}`, name: "Canarias Blue S.L.", address: "Calle Mayor 1" }],
            total: 35,
            limit: params.limit ?? 20,
            offset: start,
          };
        }
        return { data: [], total: 0, limit: 20, offset: 0 };
      },
      getClient: async () => ({ id: "cli_1", name: "Canarias Blue S.L." }),
    } as unknown as IFrihetClient;

    const tools = new Map<string, (args: any) => Promise<any>>();
    const fakeServer = {
      registerTool: (name: string, _opts: unknown, handler: (args: any) => Promise<any>) => {
        tools.set(name, handler);
      },
    } as unknown as McpServer;

    registerClientTools(fakeServer, mockClient);
    const listClientsTool = tools.get("list_clients")!;

    // Page 1
    const page1 = await listClientsTool({ q: "CanariasBlue", offset: 0, limit: 20 });
    assert.equal(page1.structuredContent.total, 35);
    assert.equal(page1.structuredContent.data.length, 1);
    assert.equal(page1.structuredContent.data[0].id, "cli_1");
    assert.deepEqual(page1.structuredContent.data[0].address, { street: "Calle Mayor 1" });

    // Page 2: with offset=20
    const page2 = await listClientsTool({ q: "CanariasBlue", offset: 20, limit: 20 });
    assert.equal(page2.structuredContent.total, 35);
    assert.equal(page2.structuredContent.data.length, 1);
    assert.equal(page2.structuredContent.data[0].id, "cli_21");

    assert.ok(queriedTerms.includes("Canarias Blue|0"), "Page 1 must query split terms");
    assert.ok(queriedTerms.includes("Canarias Blue|20"), "Page 2 must query split terms with matching offset");
  });

  test("list_clients and list_vendors refuse q+after before any request, in the general and Claude profiles", async () => {
    const queriedTerms: string[] = [];
    const list = async (params: { q?: string; offset?: number; limit?: number; after?: string }) => {
      queriedTerms.push(`${params.q ?? ""}|${params.offset ?? 0}|${params.after ?? ""}`);
      return { data: [], total: undefined as unknown as number, limit: params.limit ?? 20, offset: params.offset ?? 0 };
    };
    const mockClient = { listClients: list, listVendors: list } as unknown as IFrihetClient;

    const tools = new Map<string, (args: any) => Promise<any>>();
    const fakeServer = {
      registerTool: (name: string, _opts: unknown, handler: (args: any) => Promise<any>) => {
        tools.set(name, handler);
      },
    } as unknown as McpServer;

    registerClientTools(fakeServer, mockClient);
    registerVendorTools(fakeServer, mockClient);
    const listClientsTool = tools.get("list_clients")!;
    const listVendorsTool = tools.get("list_vendors")!;

    // 1. Exhausted page 2 with undefined total: does not fallback and returns clean empty page
    await listClientsTool({ q: "SLCanarias", offset: 20, limit: 20 });
    assert.deepEqual(queriedTerms, ["SLCanarias|20|"], "Must not fallback when total is undefined on page 2+");

    // 2. Direct handler: combining q with after cursor refuses conservatively without calling backend
    queriedTerms.length = 0;
    const cursorSearchRes = await listClientsTool({ q: "CanariasBlue", after: "cur_1" });
    const vendorCursorSearchRes = await listVendorsTool({ q: "VendorBlue", after: "cur_1" });
    assert.deepEqual(queriedTerms, [], "Must fail closed before calling backend when q and after are combined");
    assert.equal(cursorSearchRes.isError, true);
    assert.equal(cursorSearchRes.structuredContent, undefined);
    assert.match(cursorSearchRes.content[0].text, /ignores 'after'|ignora 'after'/i);
    assert.equal(vendorCursorSearchRes.isError, true);
    assert.equal(vendorCursorSearchRes.structuredContent, undefined);

    // 3. Claude profile: a static, PII-free text replaces the one of the tool.
    const claudeServer = new McpServer({ name: "claude-cursor-test", version: "1.0.0" });
    applyClaudeCandidateProfile(claudeServer);
    registerClientTools(claudeServer, mockClient);
    const claudeClient = new Client({ name: "claude-cursor-client", version: "1.0.0" });
    const [claudeCt, claudeSt] = InMemoryTransport.createLinkedPair();
    await Promise.all([claudeClient.connect(claudeCt), claudeServer.connect(claudeSt)]);
    try {
      const claudeQAfter = await claudeClient.callTool({
        name: "list_clients",
        arguments: { q: "CanariasBlue", after: "cur_1" },
      });
      assert.equal(claudeQAfter.isError, true, "Claude profile must receive isError=true when q and after are combined");
      assert.equal(claudeQAfter.structuredContent, undefined);
      const claudeQAfterText = (claudeQAfter.content as Array<{ type: string; text: string }>)[0]!.text;
      assert.equal(
        claudeQAfterText,
        "CURSOR_WITH_QUERY_UNSUPPORTED: Text search ('q') cannot be combined with cursor pagination ('after') because the ERP backend slices search results by 'offset'/'limit' and ignores 'after'. No action was performed. Use 'offset' and 'limit' when searching with 'q', or omit 'q' when paginating with 'after'.",
      );
      assert.equal(
        (claudeQAfter._meta as Record<string, unknown> | undefined)?.["io.frihet/cursorWithQueryUnsupported"],
        true,
      );
    } finally {
      await Promise.allSettled([claudeClient.close(), claudeServer.close()]);
    }
  });

  test("client normalization preserves identity, NIF backfill, projected fields, null scalars, flat root address fields, and ERP zip/province/countryCode addresses", async () => {
    const mockClient = {
      listClients: async (params: { fields?: string }) => {
        if (params.fields === "id,name") {
          return {
            data: [{ id: "cli_proj", name: "Projected Client" }],
            total: 1,
            limit: 20,
            offset: 0,
          };
        }
        return { data: [], total: 0, limit: 20, offset: 0 };
      },
      getClient: async (id: string) => {
        if (id === "null_fields_and_nif") {
          return {
            id,
            name: "Legacy Fiscal Client",
            email: null,
            phone: null,
            stage: null,
            taxId: null,
            nif: "B99887766",
            address: null,
            createdAt: null,
            updatedAt: null,
            customAttr: "preserved",
          };
        }
        if (id === "flat_root_address") {
          return {
            id,
            name: "Flat Root Address Client",
            street: "Calle León y Castillo 20",
            city: "Las Palmas",
            province: "Las Palmas",
            zip: "35004",
            countryCode: "ES",
          };
        }
        return {
          id,
          name: "ERP Canonical Address Client",
          taxId: "B12345678",
          address: {
            street: "Av. Maritima 10",
            city: "Las Palmas",
            province: "Las Palmas",
            zip: "35001",
            countryCode: "ES",
          },
        };
      },
      createClient: async (input: Record<string, unknown>) => ({
        id: "cli_created",
        ...input,
        address: {
          street: "Calle Triana 5",
          city: "Las Palmas",
          province: "Las Palmas",
          zip: "35002",
          country: "ES",
          countryCode: "ES",
        },
      }),
      updateClient: async (id: string, data: Record<string, unknown>) => ({
        id,
        name: "Updated Client",
        ...data,
        address: "Calle String Legacy 42",
      }),
    } as unknown as IFrihetClient;

    const tools = new Map<string, (args: any) => Promise<any>>();
    const fakeServer = {
      registerTool: (name: string, _opts: unknown, handler: (args: any) => Promise<any>) => {
        tools.set(name, handler);
      },
    } as unknown as McpServer;

    registerClientTools(fakeServer, mockClient);

    const projected = await tools.get("list_clients")!({ fields: "id,name" });
    assert.deepEqual(projected.structuredContent.data[0], { id: "cli_proj", name: "Projected Client" });
    assert.equal(paginatedOutput(clientItemOutput, { projectable: true }).safeParse(projected.structuredContent).success, true);

    const legacy = await tools.get("get_client")!({ id: "null_fields_and_nif" });
    assert.equal("address" in legacy.structuredContent, false);
    assert.equal("email" in legacy.structuredContent, false);
    assert.equal("phone" in legacy.structuredContent, false);
    assert.equal("stage" in legacy.structuredContent, false);
    assert.equal(legacy.structuredContent.taxId, "B99887766");
    assert.equal(legacy.structuredContent.nif, "B99887766");
    assert.equal(legacy.structuredContent.customAttr, "preserved");
    assert.equal(clientItemOutput.safeParse(legacy.structuredContent).success, true);

    const flatRoot = await tools.get("get_client")!({ id: "flat_root_address" });
    const parsedFlatRoot = clientItemOutput.safeParse(flatRoot.structuredContent);
    assert.equal(parsedFlatRoot.success, true);
    assert.deepEqual(parsedFlatRoot.data?.address, {
      street: "Calle León y Castillo 20",
      city: "Las Palmas",
      state: "Las Palmas",
      postalCode: "35004",
      country: "ES",
    });

    const canonical = await tools.get("get_client")!({ id: "erp_addr" });
    const parsedCanonical = clientItemOutput.safeParse(canonical.structuredContent);
    assert.equal(parsedCanonical.success, true);
    assert.equal(parsedCanonical.data?.address?.state, "Las Palmas");
    assert.equal(parsedCanonical.data?.address?.postalCode, "35001");
    assert.equal(parsedCanonical.data?.address?.country, "ES");

    const created = await tools.get("create_client")!({ name: "New Client" });
    const parsedCreated = clientItemOutput.safeParse(created.structuredContent);
    assert.equal(parsedCreated.success, true);
    assert.equal(parsedCreated.data?.address?.postalCode, "35002");
    assert.equal(parsedCreated.data?.address?.state, "Las Palmas");

    const updated = await tools.get("update_client")!({ id: "cli_1", phone: "+34600000000" });
    const parsedUpdated = clientItemOutput.safeParse(updated.structuredContent);
    assert.equal(parsedUpdated.success, true);
    assert.deepEqual(parsedUpdated.data?.address, { street: "Calle String Legacy 42" });
  });

  test("vendor tools normalize string/null/flat/ERP-canonical addresses, backfill taxId, and honor listResources search bounds", async () => {
    const queriedVendors: string[] = [];
    const mockClient = {
      listVendors: async (params: { q?: string; offset?: number; limit?: number; after?: string }) => {
        queriedVendors.push(`${params.q ?? ""}|${params.offset ?? 0}|${params.after ?? ""}`);
        if (params.q === "Canarias_Blue") {
          return { data: [], total: 0, limit: 20, offset: 0 };
        }
        if (params.q === "Canarias Blue") {
          return {
            data: [{
              id: "ven_1",
              name: "Canarias Blue Suministros",
              email: null,
              taxId: null,
              cif: "B76543210",
              address: "Poligono Industrial 3",
              city: "Telde",
              province: "Las Palmas",
              zip: "35200",
              countryCode: "ES",
            }],
            total: 1,
            limit: 20,
            offset: 0,
          };
        }
        if (params.q === "Truncated_Vendor") {
          return { data: [], total: 0, limit: 20, offset: 0 };
        }
        if (params.q === "Truncated Vendor") {
          return {
            data: [],
            total: 0,
            limit: 20,
            offset: 0,
            truncated: true,
          };
        }
        return { data: [], total: 0, limit: 20, offset: 0 };
      },
      getVendor: async (id: string) => {
        if (id === "ven_flat") {
          return {
            id,
            name: "Proveedor Raiz Plana",
            street: "Calle Mayor 7",
            city: "La Laguna",
            province: "Santa Cruz de Tenerife",
            zip: "38201",
            countryCode: "ES",
          };
        }
        return {
          id,
          name: "Proveedor Canarias",
          address: { street: "Calle 1", province: "Santa Cruz de Tenerife", zip: "38001", countryCode: "ES" },
        };
      },
      createVendor: async (input: Record<string, unknown>) => ({
        id: "ven_new",
        ...input,
        address: null,
      }),
      updateVendor: async (id: string, data: Record<string, unknown>) => ({
        id,
        name: "Proveedor Editado",
        ...data,
        address: "Av. Canarias 12",
      }),
    } as unknown as IFrihetClient;

    const tools = new Map<string, (args: any) => Promise<any>>();
    const fakeServer = {
      registerTool: (name: string, _opts: unknown, handler: (args: any) => Promise<any>) => {
        tools.set(name, handler);
      },
    } as unknown as McpServer;

    registerVendorTools(fakeServer, mockClient);

    const listed = await tools.get("list_vendors")!({ q: "Canarias_Blue" });
    assert.ok(queriedVendors.includes("Canarias Blue|0|"));
    assert.deepEqual(listed.structuredContent.data[0].address, {
      street: "Poligono Industrial 3",
      city: "Telde",
      state: "Las Palmas",
      postalCode: "35200",
      country: "ES",
    });
    assert.equal(listed.structuredContent.data[0].taxId, "B76543210");
    assert.equal("email" in listed.structuredContent.data[0], false);
    assert.equal(vendorItemOutput.safeParse(listed.structuredContent.data[0]).success, true);

    // The retry with split words was partial: the answer says so, although the first search was complete.
    const truncFallback = await tools.get("list_vendors")!({ q: "Truncated_Vendor" });
    assert.equal(truncFallback.isError, undefined);
    assert.match(truncFallback.content[0].text, /^PARTIAL RESULT.*500 records/);

    const fetched = await tools.get("get_vendor")!({ id: "ven_1" });
    const parsedFetched = vendorItemOutput.safeParse(fetched.structuredContent);
    assert.equal(parsedFetched.success, true);
    assert.equal(parsedFetched.data?.address?.state, "Santa Cruz de Tenerife");
    assert.equal(parsedFetched.data?.address?.postalCode, "38001");
    assert.equal(parsedFetched.data?.address?.country, "ES");

    const fetchedFlat = await tools.get("get_vendor")!({ id: "ven_flat" });
    const parsedFlat = vendorItemOutput.safeParse(fetchedFlat.structuredContent);
    assert.equal(parsedFlat.success, true);
    assert.deepEqual(parsedFlat.data?.address, {
      street: "Calle Mayor 7",
      city: "La Laguna",
      state: "Santa Cruz de Tenerife",
      postalCode: "38201",
      country: "ES",
    });

    const created = await tools.get("create_vendor")!({ name: "Vendor Null Addr" });
    assert.equal("address" in created.structuredContent, false);
    assert.equal(vendorItemOutput.safeParse(created.structuredContent).success, true);

    const updated = await tools.get("update_vendor")!({ id: "ven_1", phone: "+34928000000" });
    assert.deepEqual(updated.structuredContent.address, { street: "Av. Canarias 12" });
    assert.equal(vendorItemOutput.safeParse(updated.structuredContent).success, true);
  });
});


/**
 * A text search in the API stops at a limit of 500 records (read, or for clients matched); then it answers `truncated: true` (#409).
 * Real FrihetClient, real HTTP, and the official client, which checks each answer against the published output schema.
 * The schemas are approved and closed, so only the text says it.
 */
describe("A search that the API did not finish says that it is partial, in its text only (#409)", () => {
  type Row = Record<string, unknown>;
  const ROWS: Record<string, Row> = {
    "/v1/invoices": { id: "inv_1", clientName: "Acme", documentNumber: "F-1", status: "paid", issueDate: "2026-07-01", total: 121, items: [] },
    "/v1/products": { id: "prd_1", name: "Acme service", unitPrice: 25, taxRate: 21, isActive: true },
    "/v1/clients": { id: "cli_1", name: "Acme" },
    "/v1/vendors": { id: "ven_1", name: "Acme" },
  };
  const ALL = ["search_invoices", "list_products", "list_clients", "list_vendors"];
  // The last column is the sha256 of the answers without the flag, taken from the code before #409. A change of the text or
  // data of these four tools that has nothing to do with #409 moves it: then take the new value from the test output.
  const PROFILES = [
    ["general", localMcpSurfaceComposition(false, false), ALL, "c01f0febbc51712e615eb28c778bc09740930528aa7ae1c1cccc33a386beb059"],
    ["grouped", localMcpSurfaceComposition(false, true), ALL, "c01f0febbc51712e615eb28c778bc09740930528aa7ae1c1cccc33a386beb059"],
    ["apps", localMcpSurfaceComposition(false, false, false, false, false, { mcpAppsMode: true }), ALL, "c01f0febbc51712e615eb28c778bc09740930528aa7ae1c1cccc33a386beb059"],
    ["claude", localMcpSurfaceComposition(false, false, true), ALL, "e1ae88c15dd3dc79a26491ef09d8907fac002bbeaf657e694ed4e2f1fad930b9"],
    ["claude grouped", localMcpSurfaceComposition(false, true, true), ALL, "e1ae88c15dd3dc79a26491ef09d8907fac002bbeaf657e694ed4e2f1fad930b9"],
    ["claude next", localMcpSurfaceComposition(false, false, true, false, false, { claudeCandidateNext: true }), ALL, "e1ae88c15dd3dc79a26491ef09d8907fac002bbeaf657e694ed4e2f1fad930b9"],
    ["openai", localMcpSurfaceComposition(true, false), ALL, "fa6bf8aad7f8cd72d419f68bfa3232828c52967c0f53257c255fabbd5a1c005c"],
    ["openai v7", localMcpSurfaceComposition(true, false, false, false, false, { openaiCandidateV7: true }), ALL, "19c1f6c8eb3fa747995732e911e7719fc546ce2c6c97b3cff098c1ea45046e7c"],
    ["openai v8", localMcpSurfaceComposition(true, false, false, false, false, { openaiCandidateV8: true }), ALL, "19c1f6c8eb3fa747995732e911e7719fc546ce2c6c97b3cff098c1ea45046e7c"],
    ["google", localMcpSurfaceComposition(false, false, false, true), ALL.slice(0, 3), "c581ba7404005ed97b731ddb76cbb89c238d3a1035aa5203bcb19c7bf26545c9"],
    ["muse", localMcpSurfaceComposition(false, false, false, false, true), ALL.slice(0, 3), "c581ba7404005ed97b731ddb76cbb89c238d3a1035aa5203bcb19c7bf26545c9"],
  ] as const;
  // The whole advice is pinned: only a call without the text search reaches every record on every affected tool.
  const NOTICE = /^PARTIAL RESULT: the API stopped this search at its limit of 500 records, so results can be missing and the total can be too low\. Do not conclude that a record does not exist\. To find the rest, repeat the call without the text search and read every page\.(?= \/ RESULTADO PARCIAL| Frihet returned|\n)/;
  const textOf = (result: Row) => (result.content as Array<{ text: string }>).map((block) => block.text).join("\n");

  for (const [profile, composition, names, pin] of PROFILES) {
    test(`${profile}: the results stay, with the notice before them and no new field`, async (t) => {
      let extra: Row = {};
      let empty = false;
      const { backend, requests } = await erpServer(t, ({ url }, res) => {
        const data = empty ? [] : [ROWS[url.pathname]];
        res.end(JSON.stringify({ data, total: data.length, limit: 5, offset: 0, ...extra, meta: { requestId: "req_1" } }));
      });
      const client = await mcpSurface(t, backend, composition);
      const { tools } = await client.listTools();
      assert.deepEqual(names.filter((name) => !tools.some((tool) => tool.name === name)), []);
      assert.deepEqual(ALL.filter((name) => tools.some((tool) => tool.name === name)), [...names], "a tool of this profile is not covered");

      const unflagged: Row[] = [];
      for (const name of names) {
        const tool = tools.find((item) => item.name === name)!;
        // The OpenAI profiles have no text search in the two directories.
        const text = ["query", "q"].find((key) => tool.inputSchema.properties?.[key]);
        const call = async () => {
          const before = requests.length;
          const result = await client.callTool({ name, arguments: { ...(text ? { [text]: "acme" } : {}), limit: 5 } }) as Row;
          assert.equal(requests.length, before + 1, name);
          assert.equal(requests.at(-1)!.url.searchParams.get("q"), text ? "acme" : null, name);
          assert.equal(result.isError, undefined, name);
          return result;
        };

        for (empty of [false, true]) {
          extra = {};
          const whole = await call();
          unflagged.push(whole);
          const page = whole.structuredContent as { data: Row[]; total: number };
          assert.deepEqual([page.data.length, page.total], empty ? [0, 0] : [1, 1], name);

          extra = { truncated: true };
          const partial = await call();
          assert.deepEqual(partial.structuredContent, page, name);
          assert.match(textOf(partial), NOTICE, name);
          // The notice, and then exactly the answer without the flag.
          assert.ok(textOf(partial).endsWith(textOf(whole)), name);
          assert.doesNotMatch(textOf(partial).slice(0, -textOf(whole).length), /_1|Found|returned/, name);
          assert.doesNotMatch(JSON.stringify(partial), /truncated/, name);
          assert.deepEqual(Object.keys(partial), Object.keys(whole), name);

          // Any value that is not `true` says nothing.
          for (extra of [{ truncated: false }, { truncated: "true" }]) assert.deepEqual(await call(), whole, name);
        }
      }
      assert.equal(createHash("sha256").update(JSON.stringify(unflagged)).digest("hex"), pin, "an answer without the flag changed");
    });
  }

  test("no descriptor of these tools says `truncated`: the approved profiles did not approve that field", async (t) => {
    const { backend } = await erpServer(t, (_req, res) => res.end("{}"));
    const approved = [
      ...PROFILES.map(([profile, composition]) => [profile, composition] as const),
      ["openai remote", remoteMcpSurfaceComposition(true, false)],
      ["claude grouped remote", remoteMcpSurfaceComposition(false, true, true)],
      ["google grouped", localMcpSurfaceComposition(false, true, false, true)],
      ["muse grouped", localMcpSurfaceComposition(false, true, false, false, true)],
    ] as const;
    for (const [profile, composition] of approved) {
      const client = await mcpSurface(t, backend, composition);
      const tools = (await client.listTools()).tools.filter(({ name }) => ALL.includes(name) || name === "search_clients");
      const expected = /google|muse/.test(profile) ? 3 : /v7|v8/.test(profile) ? 5 : 4;
      assert.equal(tools.length, expected, profile);
      for (const tool of tools) assert.doesNotMatch(JSON.stringify(tool), /truncated/i, `${profile}: ${tool.name}`);
    }
  });

  test("the general text has the notice in Spanish too, and before the rows, where a long answer is not cut", async (t) => {
    const rows = Array.from({ length: 100 }, (_, i) => ({ id: `prd_${i}`, name: "x".repeat(1_000) }));
    const { backend } = await erpServer(t, (_req, res) => res.end(JSON.stringify({ data: rows, total: 100, limit: 100, offset: 0, truncated: true })));
    const client = await mcpSurface(t, backend);
    const text = textOf(await client.callTool({ name: "list_products", arguments: { q: "x" } }) as Row);
    assert.match(text, /\[Response truncated\./);
    assert.match(text, /^PARTIAL RESULT: the API stopped this search at its limit of 500 records, so results can be missing and the total can be too low\. Do not conclude that a record does not exist\. To find the rest, repeat the call without the text search and read every page\. \/ RESULTADO PARCIAL: la API detuvo esta búsqueda en su límite de 500 registros, así que pueden faltar resultados y el total puede ser demasiado bajo\. No concluyas que un registro no existe\. Para encontrar el resto, repite la llamada sin la búsqueda de texto y lee todas las páginas\.\n\nFound 100/);
  });

  // This list reads 500 records, keeps the active ones, and gives a cursor to go on. Its total is right.
  test("list_products by `isActive` says to continue from the cursor, not that the total is wrong", async (t) => {
    // Both languages pinned whole: an added, removed or changed sentence fails
    const EN = "PARTIAL RESULT: this call read only the first 500 records from its position, so more results can exist even if this page is short or empty. To go on, repeat the call with 'after' set to nextCursor.";
    const ES = "RESULTADO PARCIAL: esta llamada solo leyó los primeros 500 registros desde su posición, así que puede haber más resultados aunque esta página sea corta o esté vacía. Para seguir, repite la llamada con 'after' igual a nextCursor.";
    let bilingual = 0;
    const nextCursor = Buffer.from('{"__id":"prd_500"}').toString("base64url");
    const { backend } = await erpServer(t, (_req, res) => res.end(JSON.stringify({ data: [], total: 3, limit: 5, offset: 0, nextCursor, truncated: true })));
    for (const [profile, composition] of PROFILES) {
      const client = await mcpSurface(t, backend, composition);
      await client.listTools();
      const result = await client.callTool({ name: "list_products", arguments: { isActive: true, limit: 5 } }) as Row;
      assert.deepEqual(result.structuredContent, { data: [], total: 3, limit: 5, offset: 0, nextCursor }, profile);
      const text = textOf(result);
      assert.ok(text.startsWith(EN), profile);
      const after = text.slice(EN.length);
      if (after.startsWith(" / ")) {
        bilingual++;
        assert.ok(after.startsWith(` / ${ES}\n\nFound `), profile);
      } else {
        assert.match(after, /^(\n| Frihet returned)/, profile);
      }
      assert.doesNotMatch(textOf(result), /total can be/, profile);
    }
    assert.ok(bilingual > 0);
  });

  // "CanariasBlue" finds nothing, so the two directories look for "Canarias Blue" too. A partial first search does not stop that.
  test("list_clients and list_vendors still retry with split words, and say it if either search was partial", async (t) => {
    let partialQuery = "";
    let found = true;
    const { backend, requests } = await erpServer(t, ({ url }, res) => {
      const q = url.searchParams.get("q");
      const data = found && q === "Canarias Blue" ? [ROWS[url.pathname]] : [];
      res.end(JSON.stringify({ data, total: data.length, limit: 20, offset: 0, ...(q === partialQuery ? { truncated: true } : {}) }));
    });
    const client = await mcpSurface(t, backend);
    await client.listTools();
    for (const name of ["list_clients", "list_vendors"]) {
      for (partialQuery of ["CanariasBlue", "Canarias Blue", ""]) {
        for (found of [true, false]) {
          const label = `${name}, partial: "${partialQuery}", found: ${found}`;
          requests.length = 0;
          const result = await client.callTool({ name, arguments: { q: "CanariasBlue" } }) as Row;
          assert.deepEqual(requests.map(({ url }) => url.searchParams.get("q")), ["CanariasBlue", "Canarias Blue"], label);
          const page = result.structuredContent as { data: Row[] };
          assert.equal(page.data.length, found ? 1 : 0, label);
          assert.ok(!("truncated" in page), label);
          if (partialQuery) assert.match(textOf(result), NOTICE, label);
          else assert.doesNotMatch(textOf(result), /PARTIAL/, label);
        }
      }
    }
  });

  // The client keeps the flag in every page. A list with no notice of its own must not fail because of it.
  test("a list that has no text search still answers if the API sends the flag", async (t) => {
    const { backend } = await erpServer(t, (_req, res) =>
      res.end(JSON.stringify({ data: [ROWS["/v1/invoices"]], total: 1, limit: 5, offset: 0, truncated: true })));
    for (const [profile, composition] of PROFILES) {
      const client = await mcpSurface(t, backend, composition);
      await client.listTools();
      const result = await client.callTool({ name: "list_invoices", arguments: { limit: 5 } }) as Row;
      assert.equal(result.isError, undefined, profile);
      assert.equal((result.structuredContent as { data: Row[] }).data.length, 1, profile);
      assert.doesNotMatch(JSON.stringify(result), /truncated/, profile);
    }
  });

  // In the global search the flag is in the schema, and it also means that a type has more hits than were read, so the
  // advice about 500 records and about repeating without the text would be false there. It has its own notice.
  // Both languages pinned whole: an added, removed or changed sentence fails.
  const GLOBAL_EN = "PARTIAL RESULT: the API did not read every match of this search in at least one of the types searched, so results can be missing and the total can be too low. Do not conclude that a record does not exist. To find the rest, read the list tool of each type searched (list_invoices, list_expenses, list_vendors, list_clients or list_products) page by page, without a text search.";
  const GLOBAL_ES = "RESULTADO PARCIAL: la API no leyó todas las coincidencias de esta búsqueda en al menos uno de los tipos buscados, así que pueden faltar resultados y el total puede ser demasiado bajo. No concluyas que un registro no existe. Para encontrar el resto, lee la herramienta de listado de cada tipo buscado (list_invoices, list_expenses, list_vendors, list_clients o list_products) página a página, sin búsqueda de texto.";
  const GLOBAL_ROWS = [{ type: "clients", id: "cli_1", name: "Acme" }, { type: "invoices", id: "inv_1", documentNumber: "F-1", total: 121 }];
  const globalPage = (extra: Row, data: Row[] = GLOBAL_ROWS) =>
    ({ data, total: data.length, limit: 25, offset: 0, hasMore: false, query: "acme", types: ["clients", "invoices"], ...extra });

  for (const [profile, composition] of [
    ...PROFILES.filter(([name]) => ["general", "grouped", "apps"].includes(name)),
    ["remote general", remoteMcpSurfaceComposition(false, false)],
  ] as const) {
    test(`${profile}: global_search says in its text that a global search is partial, and keeps its flag`, async (t) => {
      let answer: Row = {};
      const { backend } = await erpServer(t, (_req, res) => res.end(JSON.stringify(answer)));
      const client = await mcpSurface(t, backend, composition);
      await client.listTools();
      const call = async (page: Row) => {
        answer = page;
        const result = await client.callTool({ name: "global_search", arguments: { q: "acme" } }) as Row;
        assert.equal(result.isError, undefined, profile);
        assert.deepEqual(result.structuredContent, page, profile);
        return textOf(result);
      };
      for (const data of [GLOBAL_ROWS, []]) {
        const whole = await call(globalPage({}, data));
        assert.doesNotMatch(whole, /PARTIAL|RESULTADO/, profile);
        // Any value that is not `true` says nothing.
        assert.equal(await call(globalPage({ truncated: false }, data)), whole, profile);
        // The notice in both languages, and then exactly the text of the same answer without the flag.
        assert.equal(await call(globalPage({ truncated: true }, data)), `${GLOBAL_EN} / ${GLOBAL_ES}\n\n${whole}`, profile);
      }
    });
  }

  // Its text is the JSON of the data, so the flag is already there; the default notice about 500 records would be false.
  test("claude: global_search keeps its flag in the JSON of its text and gets no notice", async (t) => {
    const page = globalPage({ truncated: true });
    const { backend } = await erpServer(t, (_req, res) => res.end(JSON.stringify(page)));
    for (const [profile, composition] of PROFILES.filter(([name]) => name.startsWith("claude"))) {
      const client = await mcpSurface(t, backend, composition);
      await client.listTools();
      const result = await client.callTool({ name: "global_search", arguments: { q: "acme" } }) as Row;
      // The privacy boundary of this profile drops some fields of the rows; the flag stays.
      assert.equal((result.structuredContent as Row).truncated, true, profile);
      assert.equal(textOf(result), JSON.stringify(result.structuredContent, null, 2), profile);
    }
    // Neither does an answer of another shape, where the flag would mean something else.
    const other = claudeToolResult({ content: [], structuredContent: { entries: [], truncated: true } }, "audit_gl_entries") as Row;
    assert.deepEqual(other.structuredContent, { entries: [], truncated: true });
    assert.doesNotMatch(textOf(other), /PARTIAL RESULT/);
  });

  // The profile writes its own text for this tool and keeps the English notice in it, as for the other tools.
  test("openai v8: search_workspace_context says in its text that the search is partial", async (t) => {
    let answer: Row = {};
    const { backend } = await erpServer(t, (_req, res) => res.end(JSON.stringify(answer)));
    const composition = PROFILES.find(([name]) => name === "openai v8")![1];
    const client = await mcpSurface(t, backend, composition);
    await client.listTools();
    const FIXED = "Frihet returned the reviewed search_workspace_context result in structuredContent.";
    for (const data of [GLOBAL_ROWS, []]) {
      const call = async (extra: Row) => {
        answer = globalPage(extra, data);
        const result = await client.callTool({ name: "search_workspace_context", arguments: { query: "acme" } }) as Row;
        assert.equal(result.isError, undefined);
        const out = result.structuredContent as { truncated: boolean; returned: number; types: string[] };
        assert.deepEqual([out.truncated, out.returned, out.types], [extra.truncated === true, data.length, ["clients", "invoices"]]);
        return textOf(result);
      };
      assert.equal(await call({}), FIXED);
      assert.equal(await call({ truncated: false }), FIXED);
      assert.equal(await call({ truncated: true }), `${GLOBAL_EN} ${FIXED}`);
    }
  });

  // The notice of the global search is chosen by the tool that answers, never by the fields of the answer: an answer of
  // another tool that carries `query` and `types` gets exactly what it got before that notice existed.
  const DEFAULT_EN = "PARTIAL RESULT: the API stopped this search at its limit of 500 records, so results can be missing and the total can be too low. Do not conclude that a record does not exist. To find the rest, repeat the call without the text search and read every page.";
  const DEFAULT_ES = "RESULTADO PARCIAL: la API detuvo esta búsqueda en su límite de 500 registros, así que pueden faltar resultados y el total puede ser demasiado bajo. No concluyas que un registro no existe. Para encontrar el resto, repite la llamada sin la búsqueda de texto y lee todas las páginas.";
  const SHAPE = { query: "acme", types: ["clients"], truncated: true };

  test("(a) the helpers give a page with `query` and `types` the notice about 500 records, and a record none", () => {
    assert.equal(partialScanText({ data: [], total: 0, limit: 5, offset: 0, ...SHAPE }), `${DEFAULT_EN} / ${DEFAULT_ES}\n\n`);
    assert.deepEqual(partialScanNotice({ data: [], ...SHAPE }), { en: DEFAULT_EN, es: DEFAULT_ES });
    assert.deepEqual(partialScanNotice({ id: "cli_1", ...SHAPE }), undefined);
  });

  test("(a) general: list_products with `query` and `types` in the API answer gets the notice about 500 records", async (t) => {
    const { backend } = await erpServer(t, (_req, res) => res.end(JSON.stringify({ data: [ROWS["/v1/products"]], total: 1, limit: 5, offset: 0, ...SHAPE })));
    const client = await mcpSurface(t, backend);
    await client.listTools();
    const result = await client.callTool({ name: "list_products", arguments: { q: "acme", limit: 5 } }) as Row;
    assert.ok(textOf(result).startsWith(`${DEFAULT_EN} / ${DEFAULT_ES}\n\nFound 1 `));
    assert.doesNotMatch(textOf(result), /types searched/);
  });

  test("(b) claude: a tool that is not a search, answering `query`, `types` and the flag without `data`, gets no notice", async (t) => {
    const answer = { id: "cli_1", name: "Acme", ...SHAPE };
    const { backend } = await erpServer(t, ({ method }, res) =>
      res.end(JSON.stringify(method === "GET" ? { data: [], total: 0, limit: 20, offset: 0 } : answer)));
    for (const [profile, composition] of PROFILES.filter(([name]) => name === "claude" || name === "claude grouped")) {
      const client = await mcpSurface(t, backend, composition);
      await client.listTools();
      const result = await client.callTool({ name: "create_client", arguments: { name: "Acme" } }) as Row;
      assert.equal(result.isError, undefined, profile);
      // The flag stays in the data, and the text is only its JSON.
      assert.deepEqual(result.structuredContent, answer, profile);
      assert.equal((result.content as unknown[]).length, 1, profile);
      assert.equal(textOf(result), JSON.stringify(answer, null, 2), profile);
    }
  });

  test("(c) openai: the same answer of create_client keeps the fixed sentence alone", async (t) => {
    // Reads (a lookup before the write) get an empty page; the write gets the answer.
    const { backend } = await erpServer(t, ({ method }, res) =>
      res.end(JSON.stringify(method === "GET" ? { data: [], total: 0, limit: 20, offset: 0 } : { id: "cli_1", name: "Acme", ...SHAPE })));
    for (const [profile, composition] of PROFILES.filter(([name]) => name.startsWith("openai"))) {
      const client = await mcpSurface(t, backend, composition);
      const tool = (await client.listTools()).tools.find(({ name }) => name === "create_client")!;
      const confirm = tool.inputSchema.properties?.confirm ? { confirm: true } : {};
      const result = await client.callTool({ name: "create_client", arguments: { name: "Acme", ...confirm } }) as Row;
      assert.equal(result.isError, undefined, `${profile}: ${textOf(result)}`);
      assert.equal(textOf(result), "Frihet completed create_client. The reviewed result and any disclosed external effects are available in structuredContent.", profile);
    }
  });

  // The notice of the global search depends on the tool and the flag, not on `types`.
  test("(d) the notice of the global search does not need `types`", () => {
    const notice = (partialScanNotice as (answer: unknown, kind?: string) => { en: string; es: string } | undefined)({ data: [], truncated: true }, "global_search");
    assert.deepEqual(notice, { en: GLOBAL_EN, es: GLOBAL_ES });
  });

  test("(d) global_search with empty `types`, and search_workspace_context without them, keep the notice", async (t) => {
    let answer: Row = {};
    const { backend } = await erpServer(t, (_req, res) => res.end(JSON.stringify(answer)));
    const general = await mcpSurface(t, backend);
    await general.listTools();
    answer = globalPage({ truncated: true, types: [] });
    const result = await general.callTool({ name: "global_search", arguments: { q: "acme" } }) as Row;
    assert.equal(result.isError, undefined);
    assert.deepEqual(result.structuredContent, answer);
    assert.ok(textOf(result).startsWith(`${GLOBAL_EN} / ${GLOBAL_ES}\n\nFound 2 `));
    // search_workspace_context fills in the types searched when the API does not send them.
    const v8 = await mcpSurface(t, backend, PROFILES.find(([name]) => name === "openai v8")![1]);
    await v8.listTools();
    const { types: _types, ...withoutTypes } = globalPage({ truncated: true });
    answer = withoutTypes;
    const searched = await v8.callTool({ name: "search_workspace_context", arguments: { query: "acme" } }) as Row;
    assert.equal(textOf(searched), `${GLOBAL_EN} Frihet returned the reviewed search_workspace_context result in structuredContent.`);
  });

  for (const [profile, composition] of PROFILES.filter(([name]) => name === "openai v7" || name === "openai v8")) {
    test(`${profile}: search_clients says in its text that the invoices of a client can be missing`, async (t) => {
      let truncated = true;
      const { backend } = await erpServer(t, ({ url }, res) => {
        const data = url.pathname === "/v1/clients" ? [ROWS["/v1/clients"]] : [];
        res.end(JSON.stringify({ data, total: data.length, limit: 5, offset: 0, ...(truncated && url.pathname === "/v1/invoices" ? { truncated: true } : {}) }));
      });
      const client = await mcpSurface(t, backend, composition);
      await client.listTools();
      const read = async () => {
        const result = await client.callTool({ name: "search_clients", arguments: { query: "Acme" } }) as Row;
        assert.equal(result.isError, undefined);
        assert.doesNotMatch(JSON.stringify(result), /truncated/);
        const data = result.structuredContent as { disambiguationNote: string; matchStatus: string; matches: Array<{ context: Row }> };
        // The directory itself was read in full.
        assert.equal(data.matchStatus, "exact");
        assert.deepEqual(data.matches[0]!.context, { recentInvoices: [], recentActivities: [] });
        assert.doesNotMatch(data.disambiguationNote, /500/);
        return textOf(result);
      };
      const partial = await read();
      // The text of the tool itself, which the profile replaces, says it too.
      const tools = new Map<string, (args: Row) => Promise<Row>>();
      registerOpenAI103CandidateTools({ registerTool: (name: string, _config: unknown, handler: (args: Row) => Promise<Row>) => tools.set(name, handler) } as unknown as McpServer, backend);
      // Both languages pinned whole
      const EN = "PARTIAL RESULT: only the first 500 invoices were searched for the recent invoices of these clients, so recentInvoices can be incomplete or empty. Do not conclude that a client has no invoices. The field coverage is about the clients, not about their invoices.";
      const ES = "RESULTADO PARCIAL: las facturas recientes de estos clientes solo se buscaron en las primeras 500 facturas, así que recentInvoices puede estar incompleto o vacío. No concluyas que un cliente no tiene facturas. El campo coverage se refiere a los clientes, no a sus facturas.";
      assert.ok(textOf(await tools.get("search_clients")!({ query: "Acme" })).startsWith(`${EN} / ${ES}\n\nClient Search:`));
      truncated = false;
      const whole = await read();
      assert.ok(partial.startsWith(EN));
      assert.match(partial.slice(EN.length), /^(\n| Frihet returned)/);
      assert.ok(partial.endsWith(whole));
      assert.doesNotMatch(whole, /PARTIAL|500/);
    });
  }
});
