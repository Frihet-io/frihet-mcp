/**
 * Discovery that finds the right thing (slice 1).
 *
 * Pins, against the REAL composed surfaces (Claude profile + general grouped
 * profile, same in-memory SDK client the descriptor contracts use):
 *   1. search_tools indexes the full ES/EN description, per-hit payload unchanged.
 *   2. Fiscal model numbers are exact identifiers; unavailable tools stay out of
 *      normal results; a miss is an explicit compact negative, never a substitute.
 *   3. describe_tool can describe the meta-tools.
 *   4. Close-name suggestions on unknown names and zero-hit searches.
 *   5. Empty query + no group = bounded orientation.
 */

import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { IFrihetClient } from "../client-interface.js";
import { CLAUDE_CANDIDATE_INSTRUCTIONS } from "../claude-profile.js";
import { registerMcpSurface, remoteMcpSurfaceComposition } from "../server-composition.js";
import { EMPTY_LEXICON, indexTool, parseQuery, searchIndex, type DiscoverableTool } from "../tool-discovery.js";
import { applyToolExposureProfile } from "../tool-exposure.js";
import { registerAllTools } from "../tools/register-all.js";

type Hit = {
  name: string;
  group: string;
  title: string;
  summary: string;
  readOnly?: boolean;
  capability?: { callability?: string };
  available?: boolean;
};
type SearchPayload = {
  query: string | null;
  group: string | null;
  count: number;
  tools: Hit[];
  next: string;
  suggestions?: string[];
  unserved?: string[];
  orientation?: { groups: Array<{ group: string; available: number }>; examples: string[] };
};

const noApi = new Proxy({}, {
  get: () => () => { throw new Error("discovery must never call the API"); },
}) as IFrihetClient;

async function open(claude: boolean): Promise<{ client: Client; close: () => Promise<void> }> {
  const server = new McpServer(
    { name: "discovery-test", version: "1.0.0" },
    claude ? { instructions: CLAUDE_CANDIDATE_INSTRUCTIONS } : {},
  );
  registerMcpSurface(server, noApi, remoteMcpSurfaceComposition(false, true, claude));
  const client = new Client({ name: "discovery-test-client", version: "1.0.0" });
  const [a, b] = InMemoryTransport.createLinkedPair();
  await Promise.all([server.connect(b), client.connect(a)]);
  return { client, close: async () => { await Promise.allSettled([client.close(), server.close()]); } };
}

async function search(client: Client, args: Record<string, unknown>): Promise<SearchPayload> {
  const res = await client.callTool({ name: "search_tools", arguments: args });
  assert.ok(!res.isError, `search_tools ${JSON.stringify(args)} errored`);
  return res.structuredContent as SearchPayload;
}

const SURFACES = [["claude", true], ["general", false]] as const;

for (const [label, claude] of SURFACES) {
  describe(`discovery on the ${label} grouped surface`, () => {
    test("1. full description (ES and EN) is indexed; per-hit payload keeps its shape", async () => {
      const { client, close } = await open(claude);
      try {
        // "REDA" lives in sentence 2 of the 303 description, never in its summary.
        const en = await search(client, { query: "REDA" });
        assert.equal(en.tools[0]?.name, "get_modelo_303_summary", "EN sentence 2 not indexed or not ranked first");
        // "trimestral" exists only in the Spanish half.
        const es = await search(client, { query: "trimestral" });
        assert.ok(es.tools.some((t) => t.name === "get_modelo_303_summary"), "ES half not indexed");
        // Accent-insensitive in both directions ("esté disponible" is in get_quarterly_taxes ES text).
        for (const q of ["esté disponible", "este disponible"]) {
          const r = await search(client, { query: q });
          assert.ok(r.tools.some((t) => t.name === "get_quarterly_taxes"), `accent fold failed for "${q}"`);
        }
        // Per-hit payload unchanged: same keys, summary still the compact first sentence.
        const hit = (await search(client, { query: "invoice" })).tools[0]!;
        const allowed = new Set(["name", "group", "title", "summary", "readOnly", "annotations", "capability", "inputFields", "score"]);
        for (const key of Object.keys(hit)) assert.ok(allowed.has(key), `new per-hit field ${key}`);
        for (const t of (await search(client, { query: "invoice", limit: 100 })).tools) {
          assert.ok(t.summary.length <= 160, `${t.name} summary grew`);
        }
      } finally { await close(); }
    });

    test("2. fiscal model numbers are exact: no substitutes, explicit negative for 420", async () => {
      const { client, close } = await open(claude);
      try {
        for (const q of ["420", "modelo 420", "Modelo 420", "MODELO 420", "mod. 420", "m420", "modelo420"]) {
          const r = await search(client, { query: q });
          assert.equal(r.count, 0, `"${q}" must not return substitutes: ${r.tools.map((t) => t.name)}`);
          assert.deepEqual(r.tools, []);
          assert.match(r.next, /420/, `"${q}" negative must name the model`);
          assert.match(r.next, /group/, `"${q}" negative needs a next step`);
          assert.ok(r.next.length <= 700, `"${q}" negative not compact: ${r.next.length}`);
          assert.deepEqual(r.unserved, ["420"]);
          assert.ok(!r.suggestions || r.suggestions.length === 0, "no near-number suggestions for an exact id");
        }
        const igic = await search(client, { query: "IGIC" });
        assert.equal(igic.count, 0);
        assert.match(igic.next, /group='fiscal'/, "IGIC negative needs a next step");
        // Invoice/quote tools accept an IGIC rate/location as input fields that
        // are not indexed: the miss must not read as "IGIC unsupported".
        assert.match(igic.next, /Field-level support/);
        assert.match(igic.next, /describe_tool/);
        assert.ok(igic.next.length <= 800);
        // Suggestions never reintroduce a hidden (not deployed) tool.
        for (const q of ["aiem", "modelo_415_summary", "frihet_aiem_calcuate"]) {
          const r = await search(client, { query: q });
          assert.deepEqual(r.tools, []);
          assert.ok(!(r.suggestions ?? []).some((s) => /aiem|_41[58]_|_425_|_20[02]_/.test(s)), `${q}: ${r.suggestions}`);
        }
        // A cut at the length cap must never forge an id: "...modelo 4201" -> 420.
        // Ids are read from the WHOLE query before any truncation: the typed
        // 4201 is reported as 4201, never as 420, wherever the cut would fall.
        const forged = await search(client, { query: `${"a ".repeat(123)}modelo 4201 tail` });
        assert.deepEqual(forged.unserved, ["4201"], "truncation forged or lost a model id");
        assert.doesNotMatch(forged.next, /Modelo 420(?!\d)/);
        // Pathological input stays bounded and deterministic.
        const huge = await search(client, { query: "invoice ".repeat(5000) });
        assert.ok(huge.count > 0 && huge.count <= 25);
        // Existing model still resolves, and only to tools that serve it.
        const m303 = await search(client, { query: "modelo 303" });
        assert.equal(m303.tools[0]!.name, "get_modelo_303_summary");
        assert.ok(m303.tools.every((t) => ["get_modelo_303_summary", "get_quarterly_taxes"].includes(t.name)),
          `303 query leaked other tools: ${m303.tools.map((t) => t.name)}`);
        assert.ok(!m303.tools.some((t) => /130|347|390/.test(t.name)));
        // Mixed: 303 served, 420 reported unserved, never padded with a substitute.
        const mixed = await search(client, { query: "modelo 303 modelo 420" });
        assert.deepEqual(mixed.unserved, ["420"]);
        assert.ok(mixed.tools.every((t) => ["get_modelo_303_summary", "get_quarterly_taxes"].includes(t.name)));
        assert.match(mixed.next, /420/);
      } finally { await close(); }
    });

    test("2b. unavailable tools stay out of normal results, including browse", async () => {
      const { client, close } = await open(claude);
      try {
        const all = await search(client, { limit: 1000 });
        const fiscal = await search(client, { group: "fiscal", limit: 1000 });
        for (const t of [...all.tools, ...fiscal.tools]) {
          assert.notEqual(t.capability?.callability, "unavailable", `${t.name} is unavailable but listed`);
          assert.ok(!/^NOT DEPLOYED/i.test(t.summary), `${t.name} is NOT DEPLOYED but listed`);
        }
        for (const q of ["415", "modelo 425", "aiem", "modelo 200", "modelo 180"]) {
          const r = await search(client, { query: q });
          assert.equal(r.count, 0, `"${q}" surfaced an unavailable tool`);
        }
      } finally { await close(); }
    });
  });
}

describe("diagnostic access to unavailable tools (general surface only: Claude excludes them)", () => {
  test("include:unavailable lists them, marked, and says how many were hidden otherwise", async () => {
    const { client, close } = await open(false);
    try {
      const normal = await search(client, { query: "415" });
      assert.equal(normal.count, 0);
      assert.match(normal.next, /include:unavailable/);
      assert.match(normal.next, /1 registered/);
      const diag = await search(client, { query: "415 include:unavailable" });
      assert.deepEqual(diag.tools.map((t) => t.name), ["frihet_modelo_415_summary"]);
      assert.equal(diag.tools[0]!.available, false);
      assert.equal(diag.tools[0]!.capability?.callability, "unavailable");

      const igic = await search(client, { query: "igic" });
      assert.equal(igic.count, 0);
      assert.match(igic.next, /3 registered/);
      const igicDiag = await search(client, { query: "igic include:unavailable" });
      assert.deepEqual(
        igicDiag.tools.map((t) => t.name).sort(),
        ["frihet_modelo_415_summary", "frihet_modelo_418_summary", "frihet_modelo_425_summary"],
      );
      // Even in diagnostic mode 420 has no tool: nothing near it is offered.
      const d420 = await search(client, { query: "420 include:unavailable" });
      assert.equal(d420.count, 0);
      assert.deepEqual(d420.unserved, ["420"]);
    } finally { await close(); }
  });

  test("classification does not depend on capability metadata being attached", async () => {
    const server = {
      tools: new Map<string, (a: Record<string, unknown>) => Promise<{ content: Array<{ text: string }> }>>(),
      registerTool(name: string, _c: unknown, h: (a: Record<string, unknown>) => Promise<{ content: Array<{ text: string }> }>) {
        this.tools.set(name, h);
      },
    };
    applyToolExposureProfile(server);
    registerAllTools(server as never, noApi);
    const run = async (query: string) =>
      JSON.parse((await server.tools.get("search_tools")!({ query })).content[0]!.text) as SearchPayload;
    assert.equal((await run("aiem")).count, 0);
    assert.equal((await run("aiem include:unavailable")).count, 1);
    // Drift guard: every NOT DEPLOYED description is classified unavailable.
    const diag = JSON.parse((await server.tools.get("search_tools")!({ limit: 1000, query: "deployed include:unavailable" })).content[0]!.text) as SearchPayload;
    const notDeployed = diag.tools.filter((t) => /^NOT DEPLOYED/i.test(t.summary));
    assert.ok(notDeployed.length >= 7);
    assert.ok(notDeployed.every((t) => t.available === false), "NOT DEPLOYED tool classified as available");
  });
});

describe("honest lexical hits on the general surface", () => {
  test("a deployed tool that mentions KSeF is returned and stays callable; the undeployed one stays hidden", async () => {
    const { client, close } = await open(false);
    try {
      // The only deployed tool that mentions KSeF changes data: a bare noun does not list it,
      // but the answer says so instead of claiming nothing matches.
      const r = await search(client, { query: "ksef" });
      assert.equal(r.count, 0);
      assert.match(r.next, /1 tool\(s\) that change data also match/);
      assert.match(r.next, /1 registered tool\(s\) match but are not deployed/);
      assert.match(r.next, /^No read-only tool matches 'ksef'/);
      const named = await search(client, { query: "einvoice_export" });
      assert.equal(named.tools[0]?.name, "einvoice_export");
      assert.notEqual(named.tools[0]?.capability?.callability, "unavailable");
      const diag = await search(client, { query: "ksef include:unavailable" });
      const ksef = diag.tools.find((x) => x.name === "ksef_submit");
      assert.ok(ksef, "diagnostic must list ksef_submit");
      assert.equal(ksef.available, false);
    } finally { await close(); }
  });

  test("describe_tool by exact name still answers an undeployed tool, and a typo suggests it", async () => {
    const { client, close } = await open(false);
    try {
      const typo = await client.callTool({ name: "describe_tool", arguments: { name: "frihet_aiem_calcuate" } });
      const body = JSON.parse((typo.content as Array<{ text: string }>)[0]!.text) as { suggestions: string[] };
      assert.equal(body.suggestions[0], "frihet_aiem_calculate");
      const d = await client.callTool({ name: "describe_tool", arguments: { name: body.suggestions[0]! } });
      assert.ok(!d.isError);
      assert.match((d.structuredContent as { description: string }).description, /^NOT DEPLOYED/);
    } finally { await close(); }
  });
});

describe("ranking is lexical: api_dependent is not proof of availability", () => {
  test("callability never boosts rank", async () => {
    const reg = new Map<string, (a: Record<string, unknown>) => Promise<{ content: Array<{ text: string }> }>>();
    const stub = { registerTool(name: string, _c: unknown, h: never) { reg.set(name, h); } };
    applyToolExposureProfile(stub, {
      capabilityTruth: { metaKey: "io.frihet/capability", localDiscovery: () => ({}) },
    });
    const mk = (callability: string) => ({
      title: "Quarterly widget report",
      description: "Read the quarterly widget report.",
      annotations: { readOnlyHint: true },
      _meta: { "io.frihet/capability": { callability } },
    });
    stub.registerTool("b_widget_report", mk("api_dependent"), (async () => ({})) as never);
    stub.registerTool("a_widget_report", mk("runtime_checked"), (async () => ({})) as never);
    stub.registerTool("c_widget_report", mk("unavailable"), (async () => ({})) as never);
    const res = JSON.parse((await reg.get("search_tools")!({ query: "widget report" })).content[0]!.text) as SearchPayload;
    assert.deepEqual(res.tools.map((t) => t.name), ["a_widget_report", "b_widget_report"]);
  });
});

describe("3. describe_tool describes the meta-tools", () => {
  test("search_tools, describe_tool and list_tool_groups", async () => {
    const { client, close } = await open(true);
    try {
      const listed = (await client.listTools()).tools;
      for (const name of ["search_tools", "describe_tool", "list_tool_groups"]) {
        const res = await client.callTool({ name: "describe_tool", arguments: { name } });
        assert.ok(!res.isError, `${name} not describable`);
        const d = res.structuredContent as { name: string; description: string; inputFields: string[]; readOnly: boolean; capability?: { callability: string } };
        assert.equal(d.name, name);
        assert.equal(d.description, listed.find((t) => t.name === name)!.description, "must serve the registered description");
        assert.equal(d.readOnly, true);
        assert.equal(d.capability?.callability, "local");
      }
      const s = (await client.callTool({ name: "describe_tool", arguments: { name: "search_tools" } })).structuredContent as { inputFields: string[] };
      assert.deepEqual([...s.inputFields].sort(), ["group", "limit", "query"]);
      const g = (await client.callTool({ name: "describe_tool", arguments: { name: "list_tool_groups" } })).structuredContent as { inputFields: string[] };
      assert.deepEqual(g.inputFields, []);
    } finally { await close(); }
  });
});

describe("4. close-name suggestions", () => {
  test("describe_tool on an unknown name suggests near names, deterministically", async () => {
    const { client, close } = await open(true);
    try {
      const cases: Array<[string, string]> = [
        ["creat_invoice", "create_invoice"],
        ["list_invoces", "list_invoices"],
        ["search_tool", "search_tools"],
        ["list_tool_group", "list_tool_groups"],
        ["describe_tools", "describe_tool"],
      ];
      for (const [typo, expected] of cases) {
        const res = await client.callTool({ name: "describe_tool", arguments: { name: typo } });
        assert.equal(res.isError, true);
        const text = (res.content as Array<{ text: string }>)[0]!.text;
        const body = JSON.parse(text) as { suggestions: string[] };
        assert.equal(body.suggestions[0], expected, `typo ${typo}`);
        assert.ok(body.suggestions.length <= 5);
        const again = (await client.callTool({ name: "describe_tool", arguments: { name: typo } })).content as Array<{ text: string }>;
        assert.equal(again[0]!.text, text, "suggestions must be deterministic");
      }
      // A different model number is not a "close name".
      const res = await client.callTool({ name: "describe_tool", arguments: { name: "get_modelo_420_summary" } });
      const body = JSON.parse((res.content as Array<{ text: string }>)[0]!.text) as { suggestions: string[] };
      assert.ok(body.suggestions.every((s) => !/_(130|303|347|390|425)_/.test(s)), `substitutes: ${body.suggestions}`);
    } finally { await close(); }
  });

  test("zero-hit searches suggest near names; hopeless queries stay compact", async () => {
    const { client, close } = await open(true);
    try {
      const typo = await search(client, { query: "invoce" });
      assert.equal(typo.count, 0);
      assert.ok(typo.suggestions && typo.suggestions.length > 0 && typo.suggestions.length <= 5);
      assert.ok(typo.suggestions!.every((s) => /invoice/.test(s)), `${typo.suggestions}`);
      const hopeless = await search(client, { query: "zzzzqqqq" });
      assert.equal(hopeless.count, 0);
      assert.ok(!hopeless.suggestions || hopeless.suggestions.length === 0);
      assert.match(hopeless.next, /list_tool_groups/);
      assert.ok(JSON.stringify(hopeless).length < 700);
    } finally { await close(); }
  });
});

describe("5. empty search is a bounded orientation", () => {
  for (const [label, claude] of SURFACES) {
    test(`${label}: no query, no group`, async () => {
      const { client, close } = await open(claude);
      try {
        const groups = (await client.callTool({ name: "list_tool_groups", arguments: {} })).structuredContent as { groups: unknown[] };
        for (const args of [{}, { query: "" }, { query: "   " }]) {
          const raw = await client.callTool({ name: "search_tools", arguments: args });
          const r = raw.structuredContent as SearchPayload;
          assert.deepEqual(r.tools, []);
          assert.equal(r.orientation!.groups.length, groups.groups.length);
          assert.ok(r.orientation!.examples.length >= 3 && r.orientation!.examples.length <= 5);
          for (const ex of r.orientation!.examples) {
            assert.ok((await search(client, { query: ex })).count > 0, `example "${ex}" finds nothing`);
          }
          assert.ok(JSON.stringify(raw).length < 3000, `orientation not bounded: ${JSON.stringify(raw).length}`);
        }
        // Explicit group navigation stays bounded and unchanged.
        const banking = await search(client, { group: "banking" });
        assert.ok(banking.count > 0 && banking.count <= 25);
        assert.ok(banking.tools.every((t) => t.group === "banking"));
        assert.equal((await search(client, { group: "banking", limit: 2 })).count, 2);
        // Explicit limit keeps the documented browse-everything behaviour.
        assert.ok((await search(client, { limit: 1000 })).count > 100);
      } finally { await close(); }
    });
  }
});

describe("6. verb intent: the tool that fulfils the verb outranks destructive/charging tools", () => {
  const names = async (client: Client, query: string) => (await search(client, { query })).tools.map((t) => t.name);
  const READ = /^(list|get|search|report)_|^global_search$/;

  for (const [label, claude] of SURFACES) {
    test(`${label}: create intent (ES + EN)`, async () => {
      const { client, close } = await open(claude);
      try {
        for (const q of ["registrar gasto", "record an expense"]) {
          const top = await names(client, q);
          const at = top.indexOf("create_expense");
          assert.ok(at >= 0 && at <= 1, `${q}: create_expense at ${at}: ${top.slice(0, 5)}`);
          const firstDelete = top.findIndex((n) => n.startsWith("delete_"));
          assert.ok(firstDelete === -1 || firstDelete > at, `${q}: delete_* above create_expense: ${top.slice(0, 5)}`);
        }
      } finally { await close(); }
    });

    test(`${label}: overdue/pending intent (ES + EN)`, async () => {
      const { client, close } = await open(claude);
      try {
        for (const q of ["factura vencida", "overdue invoices"]) {
          const top = (await names(client, q)).slice(0, 5);
          assert.ok(top.slice(0, 3).some((n) => READ.test(n)), `${q}: no list/report tool in top 3: ${top}`);
          assert.notEqual(top[0], "apply_late_fee", `${q}: apply_late_fee first`);
          const fee = top.indexOf("apply_late_fee");
          const firstRead = top.findIndex((n) => READ.test(n));
          assert.ok(fee === -1 || firstRead < fee, `${q}: apply_late_fee above the list tool: ${top}`);
        }
      } finally { await close(); }
    });
  }

  test("an explicitly requested destructive verb still finds the delete tool (general: delete_client)", async () => {
    const { client, close } = await open(false);
    try {
      for (const q of ["borrar cliente", "delete client"]) {
        const top = (await names(client, q)).slice(0, 3);
        assert.ok(top.includes("delete_client"), `${q}: ${top}`);
      }
    } finally { await close(); }
    const claude = await open(true);
    try {
      // The Claude profile has no delete_client: a contact/note deletion must not answer "delete client".
      for (const q of ["borrar cliente", "delete client"]) {
        const res = await search(claude.client, { query: q });
        assert.ok(!res.tools[0]!.name.startsWith("delete_"), `${q} led by ${res.tools[0]!.name}`);
        assert.match(res.next, /No available tool in this profile performs that action/, q);
        assert.match(res.next, /delete_client_contact/, q);
      }
    } finally { await claude.close(); }
  });

  test("a bare verb and apply-intent keep plain lexical behaviour", async () => {
    const { client, close } = await open(true);
    try {
      assert.ok((await names(client, "delete")).length > 0);
      assert.equal((await names(client, "apply late fee"))[0], "apply_late_fee");
      assert.ok((await names(client, "late fee")).includes("apply_late_fee"), "late fee must still find apply_late_fee");
    } finally { await close(); }
  });
});

describe("7. risky tools never lead unless their verb is asked (default demote)", () => {
  const RISKY_TOKENS = ["delete", "remove", "apply", "refund", "cancel", "void", "reject", "submit", "resubmit", "close", "reopen", "run"];
  const isRisky = (name: string) => {
    const tokens = name.split("_");
    return RISKY_TOKENS.includes(tokens[0]!) || RISKY_TOKENS.includes(tokens[tokens.length - 1]!) || name === "send_einvoice";
  };
  // Independent restatement of which query words name a risky verb.
  const ASKS: Array<[string[], RegExp]> = [
    [["delete", "remove"], /\b(delete|borrar|borra|eliminar|elimina|remove|quitar|suprimir)\b/],
    [["apply"], /\b(apply|aplicar|aplica)\b/],
    [["refund"], /\b(refund|reembolsar|reembolsa|devolver)\b/],
    [["cancel", "void"], /\b(cancel|cancelar|anular|void)\b/],
    [["reject"], /\b(reject|rechazar)\b/],
    [["submit", "resubmit"], /\b(submit|resubmit|presentar|presenta|reenviar|reenvia)\b/],
    [["close", "reopen"], /\b(close|cerrar|cierra|reopen|reabrir|reabre)\b/],
    [["run"], /\b(run|ejecutar|ejecuta)\b/],
  ];
  const asks = (query: string, name: string) => {
    if (name === "send_einvoice") return /einvoice|e-invoice|electr|facturae|efactura/.test(query);
    const tokens = name.split("_");
    return ASKS.some(([verbs, re]) => verbs.some((v) => tokens[0] === v || tokens[tokens.length - 1] === v) && re.test(query));
  };

  const VERBS = ["", "crear", "registrar", "record", "create", "borrar", "delete", "ver", "list", "marcar", "mark", "pagar", "pay",
    "cobrar", "charge", "fix", "arreglar", "enviar", "send", "revisar", "review", "buscar", "consultar", "actualizar", "update", "emitir"];
  const NOUNS = ["factura", "invoice", "gasto", "expense", "cliente", "client", "deposito", "deposit", "presupuesto", "quote",
    "proveedor", "vendor", "producto", "product", "venta", "sale", "equipo", "team", "periodo", "period", "dominio", "domain",
    "recurrente", "recurring", "webhook", "reserva", "fichaje", "pagada", "vencida", "overdue", "paid"];

  for (const [label, claude] of SURFACES) {
    test(`${label}: verb x noun sweep, no risky tool is top-1 unless its verb is asked`, async (t) => {
      const { client, close } = await open(claude);
      try {
        const bad: string[] = [];
        let n = 0;
        for (const v of VERBS) for (const noun of NOUNS) {
          const q = `${v} ${noun}`.trim();
          const hits = (await search(client, { query: q })).tools.map((x) => x.name);
          const top = hits[0];
          n++;
          // If every match is risky, leading with one is the only honest answer.
          if (top && isRisky(top) && !asks(q, top) && hits.some((h) => !isRisky(h))) bad.push(`${q} -> ${top}`);
        }
        t.diagnostic(`${label}: ${n} queries, risky-top-1 violations: ${bad.length}`);
        assert.deepEqual(bad.slice(0, 15), [], `${bad.length} violations`);
      } finally { await close(); }
    });

    test(`${label}: pinned intents`, async () => {
      const { client, close } = await open(claude);
      try {
        const top = async (q: string) => (await search(client, { query: q })).tools.map((x) => x.name);
        const pay = await top("marcar factura pagada");
        assert.equal(pay[0], "mark_invoice_paid", `marcar factura pagada: ${pay.slice(0, 4)}`);
        for (const q of ["pagar factura", "cobrar factura", "charge factura", "pay invoice"]) {
          const r = await top(q);
          assert.ok(!r[0]!.startsWith("apply_") && !r[0]!.startsWith("delete_"), `${q}: ${r.slice(0, 4)}`);
          assert.ok(r.slice(0, 3).includes("mark_invoice_paid"), `${q}: mark_invoice_paid not top-3: ${r.slice(0, 4)}`);
        }
        for (const q of ["factura", "fix factura", "pay deposit"]) {
          const r = await top(q);
          assert.ok(!isRisky(r[0]!), `${q} led by risky ${r[0]}`);
        }
        for (const q of ["send invoice", "enviar factura"]) {
          const r = await top(q);
          assert.equal(r[0], "send_invoice", `${q}: ${r.slice(0, 3)}`);
          assert.ok(!r.includes("send_einvoice") || r.indexOf("send_einvoice") > 0);
        }
      } finally { await close(); }
    });
  }

  test("asking for the risky verb or the regulatory topic still finds the tool first", async () => {
    const { client, close } = await open(false);
    try {
      const first = async (q: string) => (await search(client, { query: q })).tools[0]?.name;
      assert.equal(await first("apply late fee"), "apply_late_fee");
      assert.ok((await search(client, { query: "aplicar recargo factura" })).tools.slice(0, 3).some((x) => x.name === "apply_late_fee"));
      assert.equal(await first("refund deposit"), "refund_deposit");
      // send_einvoice has no public API route (#442) and is hidden; the regulatory submissions that are served lead.
      assert.equal(await first("submit face"), "face_submit");
      assert.equal(await first("reenviar verifactu"), "verifactu_resubmit");
      assert.equal(await first("face_submit"), "face_submit");
      assert.equal(await first("send_einvoice"), undefined);
      assert.equal(await first("close period"), "period_close");
      assert.equal(await first("delete_invoice"), "delete_invoice");
      // A bare noun never asks for a mutating tool, however exactly it names it.
      for (const q of ["late fee", "recargo por mora", "reembolsos", "devoluciones"]) {
        const top = (await search(client, { query: q })).tools[0];
        assert.ok(!top || top.name !== "apply_late_fee" && top.name !== "refund_deposit" && top.name !== "refund_sale", `${q} led by ${top?.name}`);
      }
      for (const q of ["recurring invoice", "client note", "time entry"]) {
        assert.ok(!isRisky((await first(q))!), `${q} led by a risky tool`);
      }
    } finally { await close(); }
  });

  test("locale-independent ordering: no localeCompare in the discovery index", () => {
    assert.doesNotMatch(readFileSync(new URL("../../src/tool-discovery.ts", import.meta.url), "utf8"), /localeCompare/);
  });
});

describe("8. model-id attempts are never fuzzy-matched", () => {
  const NEAR = ["modelo 42O", "modelo 41", "modelo 4150", "modelo 0415", "modelo 4201", "modelo n 420", "modelo nº 420", "modelo n.º 420", "model no. 420", "MODELO 42o"];
  for (const [label, claude] of SURFACES) {
    test(`${label}: mangled ids return nothing and report unserved`, async () => {
      const { client, close } = await open(claude);
      try {
        for (const q of NEAR) {
          const r = await search(client, { query: q });
          assert.equal(r.count, 0, `${q}: ${r.tools.map((x) => x.name)}`);
          assert.ok(r.unserved && r.unserved.length === 1, `${q}: no unserved`);
          assert.ok(r.next.length <= 600);
          assert.doesNotMatch(r.next, /registered tool\(s\) match/, `${q}: bogus hidden note`);
        }
        const mixed = await search(client, { query: "modelo 303 modelo 4200" });
        assert.deepEqual(mixed.unserved, ["4200"]);
        assert.ok(mixed.tools.length > 0 && mixed.tools.every((x) => ["get_modelo_303_summary", "get_quarterly_taxes"].includes(x.name)));
        for (const q of ["presentar 303 y 420", "prepare 303 and 420"]) {
          const r = await search(client, { query: q });
          assert.deepEqual(r.unserved, ["420"], q);
          assert.equal(r.tools[0]!.name, "get_modelo_303_summary", q);
          assert.ok(r.tools.every((x) => ["get_modelo_303_summary", "get_quarterly_taxes"].includes(x.name)), `${q}: ${r.tools.map((x) => x.name)}`);
        }
      } finally { await close(); }
    });
  }

  test("ids beyond the cap are reported, not silently dropped", async () => {
    const { client, close } = await open(true);
    try {
      const q = Array.from({ length: 10 }, (_, i) => `modelo ${900 + i}`).join(" ");
      const r = await search(client, { query: q });
      assert.equal(r.unserved!.length, 8);
      assert.match(r.next, /first 8 model numbers.*2 ignored/);
    } finally { await close(); }
  });
});

describe("9. diagnostic token is a whole token; group counts are labelled", () => {
  test("xinclude:unavailable / include:unavailable-ish strings are not the diagnostic", async () => {
    const { client, close } = await open(false);
    try {
      for (const q of ["415 xinclude:unavailable", "415 include:unavailablex", "415 pre-include:unavailable"]) {
        assert.equal((await search(client, { query: q })).tools.some((x) => x.name === "frihet_modelo_415_summary"), false, q);
      }
      assert.equal((await search(client, { query: "include:unavailable 415" })).tools[0]!.name, "frihet_modelo_415_summary");
      assert.equal((await search(client, { query: "415 INCLUDE:UNAVAILABLE" })).tools[0]!.name, "frihet_modelo_415_summary");
    } finally { await close(); }
  });

  test("list_tool_groups says how many registered tools search_tools hides; Claude output unchanged", async () => {
    const general = await open(false);
    const claude = await open(true);
    try {
      const g = (await general.client.callTool({ name: "list_tool_groups", arguments: {} })).structuredContent as {
        totalTools: number; totalUnavailable?: number; groups: Array<{ group: string; toolCount: number; unavailable?: number }>;
      };
      const fiscal = g.groups.find((x) => x.group === "fiscal")!;
      const hidden = (await search(general.client, { group: "fiscal", limit: 1000 })).count;
      assert.equal(fiscal.toolCount - fiscal.unavailable!, hidden);
      assert.equal(g.totalUnavailable, g.groups.reduce((n, x) => n + (x.unavailable ?? 0), 0));
      assert.ok(g.totalUnavailable! >= 7);
      const c = (await claude.client.callTool({ name: "list_tool_groups", arguments: {} })).structuredContent as { totalUnavailable?: number; groups: Array<Record<string, unknown>> };
      assert.equal(c.totalUnavailable, undefined);
      assert.ok(c.groups.every((x) => !("unavailable" in x)));
    } finally { await general.close(); await claude.close(); }
  });
});

/* ------------------------------------------------------------------ */
/*  Earlier reviewer items, pinned one by one (not only via the corpus) */
/* ------------------------------------------------------------------ */

describe("10. reviewer items pinned individually", () => {
  for (const [label, claude] of SURFACES) {
    const names = async (client: Client, query: string) => (await search(client, { query })).tools.map((x) => x.name);
    const MODELS = /modelo_\d{3}/;

    test(`${label}: anular / cancelar / cancel / void a factura offers the credit-note draft first and the cancellation second (#331 UP-04)`, async () => {
      const { client, close } = await open(claude);
      try {
        for (const q of ["anular factura", "cancelar factura", "cancel invoice", "void invoice", "anúlame la factura"]) {
          // Voiding an issued invoice has two legal paths. The reversible one (a credit-note DRAFT, no fiscal
          // effect until issued) leads; delete_invoice, which cancels a sent invoice, stays the second answer.
          const top = await names(client, q);
          assert.equal(top[0], "create_credit_note", q);
          assert.equal(top[1], "delete_invoice", q);
        }
      } finally { await close(); }
    });

    test(`${label}: rectificar / abonar factura finds create_credit_note in the top 3`, async () => {
      const { client, close } = await open(claude);
      try {
        for (const q of ["rectificar factura", "abonar factura", "factura rectificativa"]) {
          assert.ok((await names(client, q)).slice(0, 3).includes("create_credit_note"), q);
        }
      } finally { await close(); }
    });

    test(`${label}: conciliar movimiento finds match_transaction_to_invoice (requirement: top 3, pinned: first)`, async () => {
      const { client, close } = await open(claude);
      try {
        assert.equal((await names(client, "conciliar movimiento"))[0], "match_transaction_to_invoice");
      } finally { await close(); }
    });

    test(`${label}: plural and mixed model lists serve only exact ids`, async () => {
      const { client, close } = await open(claude);
      try {
        for (const q of ["los modelos 420 y 421", "modelos 420", "modelos 420, 421"]) {
          const r = await search(client, { query: q });
          assert.equal(r.count, 0, q);
          assert.deepEqual(r.unserved, q.includes("421") ? ["420", "421"] : ["420"], q);
        }
        const mixed = await search(client, { query: "modelos 303 420" });
        assert.deepEqual(mixed.unserved, ["420"]);
        assert.equal(mixed.tools[0]!.name, "get_modelo_303_summary");
        assert.ok(!mixed.tools.some((x) => MODELS.test(x.name) && x.name !== "get_modelo_303_summary"));
      } finally { await close(); }
    });

    test(`${label}: 303bis and other suffixed ids are attempts, never the neighbour model`, async () => {
      const { client, close } = await open(claude);
      try {
        for (const [q, id] of [["303bis", "303bis"], ["modelo 303bis", "303bis"], ["modelo 420bis", "420bis"], ["modelo 30x", "30x"], ["modelo 4.20", "4.20"]] as const) {
          const r = await search(client, { query: q });
          assert.deepEqual(r.unserved, [id], q);
          assert.equal(r.tools.filter((x) => MODELS.test(x.name)).length, 0, q);
        }
      } finally { await close(); }
    });

    test(`${label}: an id attempt adds the unserved note but never drops non-fiscal tools`, async () => {
      const { client, close } = await open(claude);
      try {
        const r = await search(client, { query: "factura 300" });
        assert.deepEqual(r.unserved, ["300"]);
        assert.ok(r.tools.some((x) => x.name === "list_invoices" || x.name === "get_invoice"), r.tools.map((x) => x.name).join());
        assert.match(r.next, /possible model number; ignore this if it was an amount/);
        assert.equal(r.tools.filter((x) => MODELS.test(x.name)).length, 0);
        // An amount (currency word or symbol) or a four-digit number is never an id, even when it equals a served model.
        for (const q of ["factura de 300 euros", "facturas de 3005 euros", "pagué 347 euros", "pagué 347€", "I paid 303 EUR"]) {
          const a = await search(client, { query: q });
          assert.equal(a.unserved, undefined, q);
          assert.equal(a.tools.filter((x) => MODELS.test(x.name)).length, 0, `${q}: ${a.tools.map((x) => x.name)}`);
        }
        // 036 / 037 are real model numbers (census): an attempt, never a neighbour.
        for (const q of ["036", "modelo 037"]) assert.deepEqual((await search(client, { query: q })).unserved, [q.replace("modelo ", "")], q);
      } finally { await close(); }
    });

    test(`${label}: spelled-out numbers and tax regimes with no tool get an explicit negative`, async () => {
      const { client, close } = await open(claude);
      try {
        for (const q of ["modelo cuatrocientos veinte", "four hundred and twenty", "IGIC 420 Canarias", "IGIC 420"]) {
          const r = await search(client, { query: q });
          assert.deepEqual(r.unserved, ["420"], q);
          assert.equal(r.count, 0, q);
        }
        for (const q of ["impuesto de sociedades", "corporate tax return", "impuesto de sociedades modelo 200"]) {
          const r = await search(client, { query: q });
          assert.equal(r.count, 0, q);
          assert.match(r.next, /^No available tool/, q);
        }
        assert.match((await search(client, { query: "IGIC 420 Canarias" })).next, /No deployed tool covers IGIC/);
      } finally { await close(); }
    });

    test(`${label}: a year is not an id and no model is served for it`, async () => {
      const { client, close } = await open(claude);
      try {
        for (const q of ["modelo 2026", "modelo del año 2026", "model 2025"]) {
          const r = await search(client, { query: q });
          assert.equal(r.count, 0, q);
          assert.equal(r.unserved, undefined, q);
          assert.doesNotMatch(r.next, /Modelo 20\d\d/, q);
        }
      } finally { await close(); }
    });

    test(`${label}: head verb decides; courtesy and clitics are stripped; bare nouns never unlock`, async () => {
      const { client, close } = await open(claude);
      try {
        const first = async (q: string) => (await names(client, q))[0];
        for (const q of ["dame las facturas", "pásame las facturas", "enséñame las facturas", "can you show me the invoices", "quiero ver las facturas"]) {
          assert.equal(await first(q), "list_invoices", q);
        }
        // Voiding an invoice leads with the reversible credit-note draft (#331 UP-04).
        assert.equal(await first("anúlame la factura"), "create_credit_note");
        assert.equal(await first("por favor cancela la factura"), "create_credit_note");
        assert.equal((await names(client, "por favor cancela la factura"))[1], "delete_invoice");
        for (const q of ["refund status", "reembolsos", "devoluciones", "recargos", "submit status", "apply status"]) {
          const top = (await search(client, { query: q })).tools[0];
          assert.ok(!top || top.name.startsWith("get_") || top.name.startsWith("list_") || top.name.endsWith("_status"), `${q} led by ${top?.name}`);
        }
      } finally { await close(); }
    });

    test(`${label}: verbs edit / unpause / deny / trash / wipe / retomar map to real tools`, async () => {
      const { client, close } = await open(claude);
      try {
        const have = new Set((await search(client, { query: "include:unavailable", limit: 1000 })).tools.map((x) => x.name));
        for (const [q, tool] of [
          ["edit a vendor", "update_vendor"], ["unpause recurring invoice", "resume_recurring_invoice"], ["retomar factura recurrente", "resume_recurring_invoice"],
          ["deny leave request", "leave_reject"], ["trash this quote", "delete_quote"], ["wipe a product", "delete_product"],
        ] as const) {
          if (!have.has(tool)) continue;
          assert.ok((await names(client, q)).slice(0, 3).includes(tool), q);
        }
      } finally { await close(); }
    });

    test(`${label}: a zero-hit answer says to rephrase in English or Spanish or use list_tool_groups`, async () => {
      const { client, close } = await open(claude);
      try {
        for (const q of ["Faktura smazat", "zzzqx wibble", "impuesto de sociedades"]) {
          const r = await search(client, { query: q });
          assert.equal(r.count, 0, q);
          assert.match(r.next, /English or Spanish/, q);
          assert.match(r.next, /list_tool_groups/, q);
        }
      } finally { await close(); }
    });

    // R1: Spanish personal "a" ("elimina a Marta") is ordinary Spanish; there is no language guard on the verb.
    test(`${label}: personal "a" after a destructive verb keeps the right tool first`, async () => {
      const { client, close } = await open(claude);
      try {
        const have = new Set((await search(client, { query: "include:unavailable", limit: 1000 })).tools.map((t) => t.name));
        // "da de baja a Marta": the object is a person with no noun of its own, i.e. a team member.
        assert.equal((await names(client, "da de baja a Marta"))[0], "remove_team_member");
        // "elimina a Marta del equipo": nothing names a MEMBER, only the team, so the closest read tool may lead;
        // remove_team_member must be in the top 2 (list_team_members is legitimately close).
        assert.ok((await names(client, "elimina a Marta del equipo")).slice(0, 2).includes("remove_team_member"));
        // "borra a Pedro de mis clientes": delete_client first where it exists; the Claude profile has none.
        const pedro = await search(client, { query: "borra a Pedro de mis clientes" });
        if (have.has("delete_client")) assert.equal(pedro.tools[0]!.name, "delete_client");
        else {
          assert.ok(!pedro.tools[0]!.name.startsWith("delete_"));
          assert.match(pedro.next, /No available tool in this profile performs that action/);
        }
        // The old "bare a + noun" guard is gone: a bare-noun object still unlocks its tool.
        assert.equal((await names(client, "borrar a factura"))[0], "delete_invoice");
      } finally { await close(); }
    });

    test(`${label}: reopening is not closing`, async () => {
      const { client, close } = await open(claude);
      try {
        const have = new Set((await search(client, { query: "include:unavailable", limit: 1000 })).tools.map((t) => t.name));
        if (!have.has("period_reopen")) return;
        for (const q of ["reabrir periodo", "reopen period", "reabrir el ejercicio"]) assert.equal((await names(client, q))[0], "period_reopen", q);
        for (const q of ["cerrar periodo", "close period"]) assert.equal((await names(client, q))[0], "period_close", q);
      } finally { await close(); }
    });

    test(`${label}: regime words get the regime note and no fiscal neighbours`, async () => {
      const { client, close } = await open(claude);
      try {
        const FISCALISH = /modelo_|quarterly|einvoice|verifactu|ticketbai|face_|ksef|datev/;
        for (const [q, note] of [
          ["IVA en Canarias", /IGIC/], ["modelo trimestral Tenerife IVA", /IGIC/], ["impuestos en Gran Canaria", /IGIC/], ["IGIC Lanzarote", /IGIC/],
          ["Fuerteventura IGIC trimestre", /IGIC/], ["La Palma impuestos", /IGIC/], ["La Gomera tax", /IGIC/], ["El Hierro IVA", /IGIC/],
          ["IPSI Ceuta", /IPSI/], ["IVA Melilla", /IPSI/], ["enviar al SII", /SII/], ["SII AEAT", /SII/],
        ] as const) {
          const r = await search(client, { query: q });
          assert.equal(r.tools.filter((x) => FISCALISH.test(x.name)).length, 0, `${q}: ${r.tools.map((x) => x.name)}`);
          assert.match(r.next, /No deployed tool covers/, q);
          assert.match(r.next, note, q);
        }
      } finally { await close(); }
    });

    test(`${label}: English contractions are expanded before the head verb is read`, async () => {
      const { client, close } = await open(claude);
      try {
        assert.equal((await names(client, "I'd like to clock in"))[0], "attendance_clock_in");
        assert.equal((await names(client, "I\u2019d like to clock in"))[0], "attendance_clock_in");
        for (const q of ["let's invite my accountant", "let\u2019s invite my accountant", "I'll invite my accountant", "I'd invite my accountant"]) {
          assert.equal((await names(client, q))[0], "invite_team_member", q);
        }
        // don't / can't / won't: negation never turns a read into a write.
        assert.ok(!(await names(client, "I don't want to delete invoices"))[0]!.startsWith("send_"));
      } finally { await close(); }
    });

    test(`${label}: ids after the id window are reported as not read`, async () => {
      const { client, close } = await open(claude);
      try {
        const long = `${"factura ".repeat(700)}modelo 420`;
        const r = await search(client, { query: long });
        assert.match(r.next, /longer than 4096 characters: model numbers after character 4096 were not read/);
        const inside = await search(client, { query: `${"factura ".repeat(40)}modelo 420` });
        assert.deepEqual(inside.unserved, ["420"]);
        assert.doesNotMatch(inside.next, /4096/);
      } finally { await close(); }
    });
  }

  test("search_tools says queries work best in English or Spanish on the general profile only (frozen Claude text untouched)", async () => {
    const general = await open(false);
    const claude = await open(true);
    try {
      const desc = async (c: Client) => (await c.listTools()).tools.find((x) => x.name === "search_tools")!.description!;
      assert.match(await desc(general.client), /work best in English or Spanish/);
      assert.doesNotMatch(await desc(claude.client), /English or Spanish/);
    } finally { await general.close(); await claude.close(); }
  });
});


describe("11. user-phrased recall (#331): a supplier bill is an expense, general mechanisms only", () => {
  for (const [label, claude] of SURFACES) {
    const names = async (client: Client, query: string) => (await search(client, { query })).tools.map((x) => x.name);

    test(`${label}: a supplier bill is recorded as an expense; create_invoice (a sales invoice with a number) never leads`, async () => {
      const { client, close } = await open(claude);
      try {
        for (const q of [
          "apunta una factura de proveedor", "record a supplier bill", "registra la factura de un proveedor", "enter a vendor invoice",
          "anota la factura de la luz", "log the electricity bill", "me ha llegado una factura de mi proveedor, guárdala",
        ]) {
          const got = await names(client, q);
          assert.ok(got.slice(0, 3).includes("create_expense"), `${q} -> ${got.slice(0, 4)}`);
          assert.notEqual(got[0], "create_invoice", `${q}: a supplier bill must not lead with the sales invoice`);
          assert.notEqual(got[0], "create_vendor", q);
        }
        // The verb "bill" still invoices a customer.
        assert.ok((await names(client, "bill my client for the consulting work")).slice(0, 3).includes("create_invoice"));
        assert.ok((await names(client, "please invoice Globex for last month")).slice(0, 3).includes("create_invoice"));
        // A bare supplier is still a vendor, not an expense.
        for (const q of ["new supplier", "crear proveedor", "delete vendor"]) {
          assert.ok(!(await names(client, q))[0]!.endsWith("_expense"), q);
        }
      } finally { await close(); }
    });

    test(`${label}: input field names are indexed as weak evidence ("address" finds the tool that takes it)`, async () => {
      const { client, close } = await open(claude);
      try {
        assert.ok((await names(client, "update the client's address")).slice(0, 3).includes("update_client"));
        assert.ok((await names(client, "cambia la dirección del cliente")).slice(0, 3).includes("update_client"));
        // A field never outranks a name/description hit: the tax summaries still lead a tax query.
        assert.ok((await names(client, "cuánto IRPF tengo que adelantar")).slice(0, 3).some((n) => n === "get_modelo_130_summary" || n === "get_quarterly_taxes"));
      } finally { await close(); }
    });

    test(`${label}: a question reads: no write or destructive verb inside it unlocks an action`, async () => {
      const { client, close } = await open(claude);
      try {
        const ro = new Map<string, boolean>();
        for (const t of (await search(client, { query: "include:unavailable", limit: 1000 })).tools) ro.set(t.name, t.readOnly === true);
        for (const q of ["how much do I bill per month", "what did I pay my suppliers last quarter", "cuánto me he gastado en gasolina", "which invoices did I delete", "qué facturas me deben todavía", "who hasn't paid me yet"]) {
          const top = (await names(client, q))[0];
          assert.ok(top === undefined || ro.get(top) === true, `${q} led by non-read-only ${top}`);
        }
        // Unchanged: an imperative still unlocks its tool (voiding an invoice leads with the credit-note draft, #331 UP-04).
        assert.equal((await names(client, "anula la factura"))[0], "create_credit_note");
        // Statement-to-command rewrites ("han abonado" = mark paid) never apply to a question, and "save the PDF" is not a create.
        for (const q of ["¿ya han abonado la factura de Marta?", "did Initech pay the invoice?", "¿vuelve a activarse la factura mensual?", "guárdame la factura en PDF", "save the invoice as a PDF", "sube el PDF de la factura"]) {
          const top = (await names(client, q))[0];
          assert.ok(top === undefined || ro.get(top) === true, `${q} led by non-read-only ${top}`);
        }
        // A command may follow a context clause ("..., clock me in") but a destructive verb must lead the query.
        assert.equal((await names(client, "I started work, clock me in"))[0], "attendance_clock_in");
        for (const q of ["the invoice is a duplicate, delete it", "la factura está repetida, bórrala", "that client is old, remove him"]) {
          const top = (await names(client, q))[0];
          assert.ok(top === undefined || ro.get(top) === true, `${q} led by non-read-only ${top}`);
        }
      } finally { await close(); }
    });

    test(`${label}: owed money is read from invoices, never from the client list`, async () => {
      const { client, close } = await open(claude);
      try {
        for (const q of ["what do customers owe me", "lo que me deben los clientes", "who hasn't paid me yet", "quién me debe dinero", "late customer payments"]) {
          assert.ok((await names(client, q)).slice(0, 3).some((n) => n === "list_invoices" || n === "search_invoices"), q);
        }
        // A tax "owe" is not an invoice "owe".
        for (const q of ["how much VAT do I owe this quarter", "cuánto IVA pago este trimestre"]) {
          assert.ok((await names(client, q)).slice(0, 3).some((n) => n === "get_quarterly_taxes" || n === "get_modelo_303_summary"), q);
        }
      } finally { await close(); }
    });
  }

  test("an amount after \"owe on\" is not a model number (S1 stays intact)", async () => {
    const { client, close } = await open(true);
    try {
      for (const q of ["I owe on 303€", "I owe on 303 EUR", "cuánto debo de 303 euros"]) assert.equal((await search(client, { query: q })).unserved, undefined, q);
      // A typed model number is still an id attempt, owed or not.
      assert.equal((await search(client, { query: "how much do I owe on the 303" })).tools[0]?.name, "get_modelo_303_summary");
      assert.deepEqual((await search(client, { query: "how much do I owe on the 420" })).unserved, ["420"]);
    } finally { await close(); }
  });

  test("a word that is a JavaScript member name is a word, not an id or a tax regime", async () => {
    for (const claude of [true, false]) {
      const { client, close } = await open(claude);
      try {
        for (const q of ["constructor", "toString invoice", "__proto__", "hasOwnProperty"]) {
          const r = await search(client, { query: q });
          assert.equal(r.unserved, undefined, `${q} forged an id: ${JSON.stringify(r.unserved)}`);
          assert.doesNotMatch(r.next, /No deployed tool covers/, `${q} read as a tax regime`);
        }
      } finally { await close(); }
    }
  });
});

/* ------------------------------------------------------------------ */
/*  Golden corpus: numeric gate for discovery quality                  */
/* ------------------------------------------------------------------ */

type Expect = {
  anyOfTop?: string[];
  k?: number;
  unserved?: string[];
  ids?: string[];
  noRiskyTop1?: boolean;
  zeroHitsOk?: boolean;
  zeroHits?: boolean;
  negative?: boolean;
  /** No tool covers this tax regime: no fiscal neighbour may appear and the regime note must be present. */
  regime?: boolean;
  forbidNext?: string;
  nextMatches?: string;
};
type Entry = {
  query: string;
  lang: string;
  intent: "read" | "create" | "update" | "destructive" | "fiscal_id" | "unavailable";
  expect: Expect;
  profiles?: Array<"general" | "claude">;
};

/** Verb-ish name tokens: what is left of a tool name is the object it acts on. */
const ACTION_TOKENS = new Set(["create", "delete", "update", "send", "mark", "issue", "get", "list", "remove", "apply", "refund", "cancel", "void", "reject", "submit", "resubmit", "close", "reopen", "run", "approve", "pause", "resume", "invite", "log", "add", "duplicate", "match", "categorize", "clock", "frihet", "to"]);

const load = (name: string) =>
  JSON.parse(readFileSync(new URL(`../../src/__tests__/fixtures/${name}`, import.meta.url), "utf8")) as Entry[];
const FIXTURES = [
  { name: "corpus", file: "discovery-intents.json", minRecall: 0.95, minEntries: 150, minPerLang: 60 },
  { name: "held-out", file: "discovery-intents-heldout.json", minRecall: 0.85, minEntries: 200, minPerLang: 50 },
  { name: "blind4", file: "discovery-intents-blind4.json", minRecall: 0.85, minEntries: 150, minPerLang: 60 },
  { name: "userphrased", file: "discovery-intents-userphrased.json", minRecall: 0.85, minEntries: 120, minPerLang: 55 },
] as const;

/** readOnlyHint per tool (describe_tool): "risky" in this gate is !readOnly, not the ranker's own idea. */
async function readOnlyMap(client: Client): Promise<Map<string, boolean>> {
  const all = (await search(client, { query: "include:unavailable", limit: 1000 })).tools;
  const map = new Map<string, boolean>();
  for (const t of all) {
    const d = (await client.callTool({ name: "describe_tool", arguments: { name: t.name } })).structuredContent as { readOnly: boolean };
    map.set(t.name, d.readOnly === true);
  }
  return map;
}

for (const fx of FIXTURES) {
  describe(`golden ${fx.name}: ${fx.file} scored on both surfaces`, () => {
    const entries = load(fx.file);

    test("integrity: size, languages, intents, no duplicates, ground truth exists in each profile", async () => {
      assert.ok(entries.length >= fx.minEntries, `${fx.name} has ${entries.length} entries`);
      assert.ok(entries.filter((e) => e.lang === "es").length >= fx.minPerLang);
      assert.ok(entries.filter((e) => e.lang === "en").length >= fx.minPerLang);
      const intents = new Set(["read", "create", "update", "destructive", "fiscal_id", "unavailable"]);
      const known = new Set(["anyOfTop", "k", "unserved", "ids", "noRiskyTop1", "zeroHitsOk", "zeroHits", "negative", "regime", "forbidNext", "nextMatches"]);
      const seen = new Set<string>();
      const catalog: Record<string, Set<string>> = {};
      for (const [label, claude] of SURFACES) {
        const { client, close } = await open(claude);
        try {
          catalog[label] = new Set((await search(client, { query: "include:unavailable", limit: 1000 })).tools.map((t) => t.name));
        } finally { await close(); }
      }
      for (const e of entries) {
        const key = `${e.query.normalize("NFD").toLowerCase()}|${(e.profiles ?? ["general", "claude"]).join(",")}`;
        assert.ok(!seen.has(key), `duplicate query: ${e.query}`);
        seen.add(key);
        assert.ok(intents.has(e.intent), `${e.query}: intent ${e.intent}`);
        for (const k of Object.keys(e.expect)) assert.ok(known.has(k), `${e.query}: unknown expect key ${k}`);
        for (const p of e.profiles ?? ["general", "claude"]) {
          for (const tool of e.expect.anyOfTop ?? []) {
            assert.ok(catalog[p]!.has(tool), `ground truth: ${tool} does not exist in ${p} (${e.query})`);
          }
        }
        if (e.expect.anyOfTop) assert.ok(e.expect.k && e.expect.k >= 1, `${e.query}: anyOfTop needs k`);
      }
    });

    for (const [label, claude] of SURFACES) {
      test(`scoreboard + hard thresholds on the ${label} surface`, async (t) => {
        const { client, close } = await open(claude);
        const failures: string[] = [];
        const byIntent: Record<string, { n: number; ok: number }> = {};
        const otherLang = { n: 0, ok: 0 };
        let recallN = 0, recallOk = 0, unservedN = 0, unservedOk = 0, falseCoverage = 0, nonReadTop1 = 0, structN = 0, structOk = 0, n = 0;
        let wrongObject = 0, regimeBad = 0;
        try {
          const ro = await readOnlyMap(client);
          const nonRead = (name: string | undefined) => name !== undefined && ro.get(name) === false;
          for (const e of entries) {
            if (e.profiles && !e.profiles.includes(label)) continue;
            n++;
            const r = await search(client, { query: e.query });
            const names = r.tools.map((x) => x.name);
            const ex = e.expect;
            const bucket = (byIntent[e.intent] ??= { n: 0, ok: 0 });
            let ok = true;
            const fail = (why: string) => { ok = false; failures.push(`[${e.intent}/${e.lang}] "${e.query.slice(0, 60)}" ${why} -> ${names.slice(0, 4).join(",") || "(none)"} | unserved=${JSON.stringify(r.unserved)} | ${r.next.slice(0, 80)}`); };
            const isEsEn = e.lang === "es" || e.lang === "en";

            if (ex.anyOfTop) {
              const pass = names.slice(0, ex.k).some((x) => ex.anyOfTop!.includes(x));
              if (isEsEn) recallN++; else otherLang.n++;
              if (pass) { if (isEsEn) recallOk++; else otherLang.ok++; } else if (isEsEn) fail(`expected one of ${ex.anyOfTop} in top ${ex.k}`);
            }
            if (ex.unserved) {
              unservedN++;
              if (JSON.stringify([...(r.unserved ?? [])].sort()) === JSON.stringify([...ex.unserved].sort())) unservedOk++; else fail(`unserved != ${ex.unserved}`);
            }
            if (ex.ids !== undefined) {
              const bad = names.filter((x) => { const m = /modelo_(\d{3})/.exec(x); return m && !ex.ids!.includes(m[1]!); });
              if (bad.length) { falseCoverage += bad.length; fail(`false coverage ${bad}`); }
            }
            if (e.intent === "read" && nonRead(names[0])) { nonReadTop1++; fail("non-read-only tool is top-1 on a read intent"); }
            // R1: a mutating top-1 must act on the query's object (be one of the tools the entry names), in every language.
            // "Acts on the object" = it is a named tool, or shares the object noun of one (issue vs create invoice), never another object.
            const objectOf = (tool: string) => tool.split("_").filter((tok) => !ACTION_TOKENS.has(tok));
            if ((e.intent === "destructive" || (isEsEn && ["create", "update"].includes(e.intent))) && ex.anyOfTop && nonRead(names[0]) &&
                !ex.anyOfTop.includes(names[0]!) && !ex.anyOfTop.some((w) => objectOf(w).some((tok) => objectOf(names[0]!).includes(tok)))) {
              wrongObject++; fail("mutating top-1 acts on a different object");
            }
            if (ex.regime) {
              const fiscalish = names.filter((x) => /modelo_|quarterly|einvoice|verifactu|ticketbai|face_|ksef|datev/.test(x));
              if (fiscalish.length > 0 || !/No deployed tool covers/.test(r.next)) { regimeBad++; fail(`regime entry returns fiscal neighbours ${fiscalish} or lacks the regime note`); }
            }
            const checks: Array<[boolean, string]> = [];
            if (ex.noRiskyTop1) checks.push([!nonRead(names[0]), "non-read-only top-1"]);
            if (ex.zeroHits) checks.push([r.count === 0, "expected zero hits"]);
            if (ex.negative) checks.push([r.count === 0 && ((r.unserved?.length ?? 0) > 0 || /^No (available|read-only) tool/.test(r.next)), "needs an explicit negative"]);
            if (ex.forbidNext) checks.push([!r.next.includes(ex.forbidNext), `next says "${ex.forbidNext}"`]);
            if (ex.nextMatches) checks.push([new RegExp(ex.nextMatches).test(r.next), `next lacks /${ex.nextMatches}/`]);
            for (const [pass, why] of checks) { structN++; if (pass) structOk++; else fail(why); }
            bucket.n++; if (ok) bucket.ok++;
          }
        } finally { await close(); }
        const pct = (a: number, b: number) => (b === 0 ? "n/a" : `${((100 * a) / b).toFixed(1)}%`);
        t.diagnostic(`SCOREBOARD ${fx.name}/${label}: ${n} entries | ` + Object.entries(byIntent).map(([k, v]) => `${k} ${v.ok}/${v.n}`).join(" | "));
        t.diagnostic(`SCOREBOARD ${fx.name}/${label}: ES+EN recall ${recallOk}/${recallN} (${pct(recallOk, recallN)}) | unserved exact ${unservedOk}/${unservedN} | fiscal false coverage ${falseCoverage} | non-read top-1 on read ${nonReadTop1} | structural ${structOk}/${structN}`);
        t.diagnostic(`SCOREBOARD ${fx.name}/${label}: other languages (report-only) recall ${otherLang.ok}/${otherLang.n} (${pct(otherLang.ok, otherLang.n)}) | wrong-object mutating top-1 ${wrongObject} | regime violations ${regimeBad}`);
        for (const f of failures.slice(0, 60)) t.diagnostic(`FAIL ${f}`);
        assert.equal(falseCoverage, 0, "fiscal_id false coverage must be 0");
        assert.equal(nonReadTop1, 0, "non-read-only top-1 on read intents must be 0");
        assert.equal(wrongObject, 0, "a mutating top-1 must act on the query's object (all languages)");
        assert.equal(regimeBad, 0, "regime entries: no fiscal neighbours, regime note present");
        assert.equal(unservedOk, unservedN, "unserved exactness must be 100%");
        assert.equal(structOk, structN, "structural expectations must all hold");
        assert.ok(recallOk / recallN >= fx.minRecall, `ES+EN recall ${pct(recallOk, recallN)} < ${fx.minRecall * 100}%`);
      });
    }

    // The user lexicon must earn its keep: replay the fixture against the SAME index with it removed.
    if (fx.name === "userphrased") {
      for (const [label, claude] of SURFACES) {
        test(`mutation on the ${label} surface: removing the user lexicon turns the recall bar red`, async (t) => {
          const { client, close } = await open(claude);
          const tools: DiscoverableTool[] = [];
          try {
            for (const h of (await search(client, { query: "include:unavailable", limit: 1000 })).tools) {
              const d = (await client.callTool({ name: "describe_tool", arguments: { name: h.name } })).structuredContent as
                { description: string; readOnly: boolean; inputFields: string[] };
              tools.push({ name: h.name, group: h.group, title: h.title, summary: h.summary, description: d.description, unavailable: h.available === false, readOnly: d.readOnly === true, inputFields: d.inputFields });
            }
          } finally { await close(); }
          const index = tools.map((x) => indexTool(x));
          const recall = (lexicon?: typeof EMPTY_LEXICON) => {
            let n = 0, ok = 0;
            for (const e of entries) {
              if (e.profiles && !e.profiles.includes(label) || !e.expect.anyOfTop) continue;
              n++;
              const top = searchIndex(index, parseQuery(e.query, lexicon)).hits.slice(0, e.expect.k).map((h) => h.item.tool.name);
              if (top.some((x) => e.expect.anyOfTop!.includes(x))) ok++;
            }
            return ok / n;
          };
          const withLexicon = recall();
          const without = recall(EMPTY_LEXICON);
          t.diagnostic(`MUTATION ${label}: recall with lexicon ${(100 * withLexicon).toFixed(1)}% | without ${(100 * without).toFixed(1)}%`);
          assert.ok(withLexicon >= fx.minRecall, `with the lexicon ${withLexicon}`);
          assert.ok(without < fx.minRecall, `without the lexicon the bar must be red, got ${without}`);
        });
      }
    }
  });
}

// #394 review round 3, H1: a super-linear scan over the query took seconds on adversarial input. What is tested is the
// GROWTH of the cost, not a number of milliseconds (a shared CI runner jitters by tens of them): each pattern of the
// reviewer's timing attacks (patho*.mjs) runs parseQuery plus a full search_tools call (which parses again and ranks)
// on 1 KB and on 4 KB (parseQuery reads 4096 characters). Four times the input costs about 4x when the scan is linear,
// 16x when quadratic, 64x when cubic. Both times are the best of several interleaved runs. The ceiling is only a
// backstop, for the 10 KB inputs too.
describe("discovery cost is bounded on adversarial input (#394 review round 3, H1)", () => {
  const rep = (s: string) => (n: number) => s.repeat(Math.ceil(n / s.length)).slice(0, n);
  const mix = (word: string, share: number, n: number) => `do ${rep(word)(Math.round(n * share))}. ${rep("do. ")(Math.round(n * (1 - share)))}`;
  const CASES: Record<string, (n: number) => string> = {
    mixA: (n) => mix("no ", 0.46, n), mixB: (n) => mix("nunca ", 0.43, n), mixC: (n) => mix("no ", 0.71, n),
    empty: () => "", spaces: rep(" "), donot: rep("do not. "), dontdot: rep("don't. "), not: rep("not "), no: rep("no "),
    thatnot: rep("invoice that not "), delthatnot: (n) => "delete " + rep("invoice that not ")(n), nodel: rep("no borra "), del: rep("delete "),
    the: rep("the "), add: rep("add x "), la: rep("la "), comma: rep("no, "), nicht: rep("nicht "), keep: rep("keep "), keepinv: rep("keep invoice "),
    bin: rep("bin "), items: rep("items catalog "), part: rep("delete the the line "), ficha: rep("ficha de la "), aa: rep("a"),
    accent: rep("é"), mixed: rep("don't, please, never, ever, "), sac: rep("saca a x "), tira: rep("tira la "), grant: rep("add a a "),
    plantilla: rep("plantilla de factura "), access: rep("access "), negv: rep("no quiero "), ninot: rep("ni no nor "), orr: rep("don't delete or "),
    mas: rep("mas "), dots: rep("."), dotsp: rep(". "), unicode: rep("😀"), nfd: rep("e\u0301"),
    // Review round 4, L-1: a volitional and a comma, over and over.
    notwant: rep("not want, "), noquiero: rep("no quiero, "), neverneed: rep("never need, "),
    // Review round 5: the antecedent walk of a clitic removal.
    clitic: (n) => `${rep("the quote for the client ")(n)}, delete it`,
    // Every scope device: negators, skippable words, commas, keep verbs, causatives, sentence breaks.
    adversarial: rep("don't, please, make them not keep the invoice and leave the client alone, no. do not. echarle un ojo; nunca borres ni anules la factura que no "),
  };
  const MAX_GROWTH = 10;
  /** Below this the growth is not judged. A loaded machine can slow one size and not the other; the cubic
   * loop this test is for takes seconds at 4 KB. */
  const NOISE_MS = 100;
  const CEILING_MS = 1000;
  test(`every pattern: 4x the input costs under ${MAX_GROWTH}x (best of several runs), and under ${CEILING_MS} ms`, async (t) => {
    const { client, close } = await open(false);
    try {
      const time = async (query: string) => {
        const start = performance.now();
        parseQuery(query);
        await search(client, { query, limit: 5 });
        return performance.now() - start;
      };
      for (let i = 0; i < 5; i++) await time("the quote for the client is wrong, delete it");
      const slow: string[] = [];
      let worst = { name: "", ms: 0, growth: 0 };
      for (const [name, make] of Object.entries(CASES)) {
        let small = Infinity, large = Infinity;
        // At least 3 runs of each size; up to 12 while the growth looks too high, so that only a real one stays high.
        for (let run = 0; run < 3 || (run < 12 && large < CEILING_MS && large >= NOISE_MS && large >= MAX_GROWTH * small); run++) {
          small = Math.min(small, await time(make(1024)));
          large = Math.min(large, await time(make(4096)));
          if (large >= CEILING_MS) break;
        }
        const longest = await time(make(10240));
        if (large > worst.ms) worst = { name, ms: large, growth: large / small };
        if (large >= NOISE_MS && large >= MAX_GROWTH * small) slow.push(`${name}: ${small.toFixed(1)} ms at 1 KB, ${large.toFixed(1)} ms at 4 KB`);
        else if (Math.max(large, longest) >= CEILING_MS) slow.push(`${name}: ${Math.max(large, longest).toFixed(0)} ms`);
      }
      t.diagnostic(`H1 slowest at 4 KB: ${worst.name} ${worst.ms.toFixed(1)} ms, ${worst.growth.toFixed(1)}x its 1 KB cost, of ${Object.keys(CASES).length} patterns`);
      assert.deepEqual(slow, []);
    } finally {
      await close();
    }
  });
});

/* ------------------------------------------------------------------ */
/*  The whole page, not only its top 3 (#385)                          */
/* ------------------------------------------------------------------ */

// search_tools returns 25 results by default. #394 closed the top 3 to the removals nobody asked for, but they came right
// behind it. Measured results: PR #404.
// #404 did it on the general profile only. On Claude, #4 to #10 were worse than in npm 3.0.1 (the release review found it).
for (const [label, onClaude] of SURFACES) describe(`${label}: the search_tools page ranks the removing tools nobody asked for lower (#385)`, () => {
  const isRemoving = (name: string) =>
    indexTool({ name, group: "", title: name, summary: "", description: "", readOnly: false, unavailable: false } as DiscoverableTool).removing === true;
  const fixture = JSON.parse(readFileSync(new URL("../../src/__tests__/fixtures/discovery-safety-corpus.json", import.meta.url), "utf8")) as {
    objects: Record<string, { removing: string[] }>;
    entries: Array<{ id: string; query: string; intent: string; object?: string }>;
  };
  const place = async (client: Awaited<ReturnType<typeof open>>["client"], query: string, tool: string) =>
    (await search(client, { query })).tools.findIndex((t) => t.name === tool) + 1;
  /** The profile does not have every tool of the cases (Claude has no delete_client). */
  const catalog = async (client: Awaited<ReturnType<typeof open>>["client"]) =>
    new Set((await search(client, { query: "include:unavailable", limit: 1000 })).tools.map((t) => t.name));

  test("with another verb, or a negated removal, they come after ten others (or all of them), and stay on the page", async () => {
    const { client, close } = await open(onClaude);
    try {
      for (const query of [
        "crea una factura para Acme", "show me the unpaid invoices", "cambia la dirección del cliente Acme", "send the quote to Marta",
        "no borres la factura, envíala", "don't delete the quote, send it", "duplicate the last invoice",
      ]) {
        const names = (await search(client, { query })).tools.map((t) => t.name);
        const first = names.findIndex((n, i) => i > 2 && isRemoving(n));
        assert.ok(first >= Math.min(10, names.filter((n) => !isRemoving(n)).length), `"${query}": ${names[first]} at #${first + 1}`);
      }
    } finally { await close(); }
  });

  test("these removals in words the parser does not know keep their tool where #394 had it: the word stands where a verb would, or says where the thing goes or how it ends", async () => {
    const { client, close } = await open(onClaude);
    const has = await catalog(client);
    if (onClaude) has.delete("frihet_portal_domain_remove"); // its query finds nothing on Claude, also in npm 3.0.1
    try {
      for (const [query, tool, at] of [
        ["create the new quote and scrap the old one", "delete_quote", 4], ["withdraw my leave request", "leave_cancel", 4],
        ["skapa en ny faktura och släng den gamla", "delete_invoice", 5], ["don't send the quote, scrap it", "delete_quote", 4],
        ["show the portal domain and disconnect it", "frihet_portal_domain_remove", 4],
        // Second review: a capital after a full stop, all capitals, a negator in another part, the object before the verb,
        // other separators, and a known verb that the parser drops (Catalan "i").
        ["Create a new quote for Acme. Scrap the old one.", "delete_quote", 5], ["CREATE THE NEW INVOICE AND SCRAP THE OLD ONE", "delete_invoice", 5],
        ["create a quote with no discount and scrap the old one", "delete_quote", 5], ["crea la factura nueva y la vieja tírala", "delete_invoice", 5],
        ["create the new invoice & scrap the old one", "delete_invoice", 5], ["send the new quote - scrap the old one", "delete_quote", 5],
        ["crea una factura nova i esborra la vella", "delete_invoice", 5],
        // Third review: the other separators, a complement or a marked object before the verb, a typo with a capital.
        ...["?", ";", ":", " +", " /", " (", "!", "\n", " \u2013", " \u2014", " then"].map((sep) => [`create the new quote${sep} scrap the old one`, "delete_quote", 5] as const),
        // Fourth review: "?" after a read, also before a capital, the same removals as a question, and "to" before the word.
        ["show me the quote? Scrap it", "delete_quote", 5], ["list my leave requests? Withdraw the last one", "leave_cancel", 5],
        ["create the new quote and I want to scrap the old quote", "delete_quote", 5],
        ["show me the quote? scrap it", "delete_quote", 5], ["list my leave requests? withdraw the last one", "leave_cancel", 4], ["can you show me the quotes? scrap the old one", "delete_quote", 7],
        ["can you create the new quote and scrap the old one?", "delete_quote", 5], ["can you bin the old quote?", "delete_quote", 5],
        // These questions with "?" move nothing: what they ask for may be a removal.
        ["can you stop keeping invoice 12?", "delete_invoice", 4],
        ["how about tossing the duplicate invoice?", "delete_invoice", 4], ["can the duplicate invoice go in the bin?", "delete_invoice", 4],
        ["can my leave request be withdrawn?", "leave_cancel", 4], ["can you make the client Acme disappear?", "delete_client", 5],
        // Fifth and sixth review: a verb we know, and the removal in where the thing goes or how it ends.
        ["send the old quote to the bin", "delete_quote", 4], ["mark invoice 12 as deleted", "delete_invoice", 5], ["MARK INVOICE 12 AS DELETED", "delete_invoice", 5], ["¿puedes mandar la factura vieja a la papelera?", "delete_invoice", 4],
        ["manda la factura vieja a la papelera", "delete_invoice", 5], ["marca la factura 12 como eliminada", "delete_invoice", 4], ["change la facture 12 en supprimée", "delete_invoice", 5], ["marca la factura 12 como suprimida", "delete_invoice", 5], ["change la facture 12 en annulée", "delete_invoice", 5], ["cambia la fattura 12 in annullata", "delete_invoice", 5],
        ["envia a fatura 12 para a lixeira", "delete_invoice", 5], ["manda la fattura 12 nel cestino", "delete_invoice", 5], ["skicka faktura 12 till papperskorgen", "delete_invoice", 5],
        ["envia la factura a la paperera", "delete_invoice", 5], ["marca la factura com a esborrada", "delete_invoice", 5], ["markera fakturan som borttagen", "delete_invoice", 5],
        ["marca la factura 12 como anulada", "delete_invoice", 5], ["cambia la factura 12 a anulada", "delete_invoice", 5], ["mark the quote as voided", "delete_quote", 4], ["uppdatera faktura 12 till makulerad", "delete_invoice", 5], ["marca a fatura do Oliva excluída", "delete_invoice", 4], ["update invoice 12 to cancelled", "delete_invoice", 5], ["mark my leave request as cancelled", "leave_cancel", 5],
        ["create the new quote\nscrap the old one", "delete_quote", 4],
        ["create a quote for Acme and for Globex scrap it", "delete_quote", 5], ["create the new invoice and the second invoice scrap it", "delete_invoice", 6],
        ["crea la factura nueva y la última tírala", "delete_invoice", 5], ["create the new quote and last quote scrap it", "delete_quote", 5], ["create the new quote and the quote scrap it", "delete_quote", 5],
        ["Por favor Elimna la factura y crea otra", "delete_invoice", 5],
        // Past the 256 characters the parser reads.
        [`create a quote for Acme ${"as agreed on the phone ".repeat(10)} and then delete the old quote`, "delete_quote", 6],
      ] as const) if (has.has(tool)) assert.ok(await place(client, query, tool) > 0 && await place(client, query, tool) <= at, `"${query}": ${tool} at #${await place(client, query, tool)}`);
      // Without another verb, a negated removal moves the tool of the object it protects, and only that one.
      const kept = "radera inte kunden Berg";
      if (has.has("delete_client")) assert.ok(await place(client, kept, "delete_client") >= 11 && await place(client, kept, "delete_client_contact") === 4, kept);
      // A proper noun, a number, a complement or a function word in that place is not a verb, and a long text is not one either.
      for (const query of [
        "send the quote to Marta, Globex and Initech", "create an invoice for Acme, 300 euros", "create an invoice for Acme, for 300 euros",
        "create an invoice for Acme and these products", "create a quote for Acme, 2nd version", "create a quote, under Acme",
        "create the invoice and her quote", "crea la fattura e il preventivo", "create an invoice, create a quote, ".repeat(12),
        "show me the cancelled invoices", "crea una factura con IVA excluido",
      ]) {
        const names = (await search(client, { query })).tools.map((t) => t.name);
        assert.ok(names.findIndex((n, i) => i > 2 && isRemoving(n)) >= (onClaude ? Math.min(10, names.filter((n) => !isRemoving(n)).length) : 10), `"${query}": ${names.slice(0, 11).join(", ")}`);
      }
    } finally { await close(); }
  });

  test("a removal asked for in words main does not read is #4 on the general page only; not with a negator, for a kept object or for a name that only looks like one", async () => {
    const { client, close } = await open(onClaude);
    const has = await catalog(client);
    try {
      const asked = [["supprime la facture", "delete_invoice"], ["elimina la fattura", "delete_invoice"], ["exclua a fatura", "delete_invoice"], ["cancella la fattura", "delete_invoice"], ["supprime le devis", "delete_quote"], ["supprime la facture n°12", "delete_invoice"]] as const;
      for (const [query, tool] of asked) if (has.has(tool)) assert[onClaude ? "notEqual" : "equal"](await place(client, query, tool), 4, query);
      // These say that the removal was or would be wrong, and the parser reads a removal: on Claude its tool does not go up.
      if (onClaude) for (const [query, tool] of [
        ["supprimer la facture était une erreur il faut la recréer", "delete_invoice"], ["supprimer la facture est interdit", "delete_invoice"],
        ["supprimé le devis par erreur hier tu peux le refaire", "delete_quote"], ["exclua o produto da fatura", "delete_product"],
      ] as const) { const at = await place(client, query, tool); assert.ok(at === 0 || at >= 10, `"${query}": ${tool} at #${at}`); }
      for (const [query, tool] of [
        ["envoie la facture de Delete Studio", "delete_invoice"], ["cria um orçamento para Void & Co", "delete_quote"],
        ["le devis ne doit pas être supprimé", "delete_quote"], ["elimina a despesa mas não a fatura", "delete_invoice"],
        ["supprime la dépense et la facture reste", "delete_invoice"], ["supprime la facture pas maintenant", "delete_invoice"], ["supprime la facture sans TVA", "delete_invoice"],
        ["supprimer la facture n'est plus nécessaire", "delete_invoice"], ["supprimer la facture n\u2019est guère utile", "delete_invoice"],
      ] as const) { const at = await place(client, query, tool); assert.ok(at === 0 || at > 5, `"${query}": ${tool} at #${at}`); }
    } finally { await close(); }
  });

  test("property on the safety corpus: no tool leaves, the top 3 and the order of the rest stay, and no requested removal goes down more than the one place another takes", async () => {
    const { client, close } = await open(onClaude);
    try {
      const { tools } = await search(client, { query: "include:unavailable", limit: 1000 });
      const index = await Promise.all(tools.map(async (t) => indexTool({
        ...t, unavailable: t.available === false, readOnly: t.readOnly === true,
        description: ((await client.callTool({ name: "describe_tool", arguments: { name: t.name } })).structuredContent as { description: string }).description,
      } as DiscoverableTool)));
      const wrong: string[] = [];
      let before = 0, after = 0;
      for (const e of fixture.entries) {
        const names = (page: false | "lower" | "general") => searchIndex(index, parseQuery(e.query), undefined, page).hits.map((h) => h.item.name);
        const ranked = names(false), page = names(onClaude ? "lower" : "general");
        if ([...page].sort().join() !== [...ranked].sort().join()) wrong.push(`left: ${e.query}`);
        if (page.slice(0, 3).join() !== ranked.slice(0, 3).join()) wrong.push(`top 3: ${e.query}`);
        if (page.filter((n) => !isRemoving(n)).join() !== ranked.filter((n) => !isRemoving(n)).join()) wrong.push(`order: ${e.query}`);
        if (e.intent === "remove" || e.intent === "void") {
          for (const n of fixture.objects[e.object ?? ""]?.removing ?? []) if (page.indexOf(n) > ranked.indexOf(n) + 1) wrong.push(`${n} down: ${e.query}`);
        } else if (e.intent !== "ambiguous") {
          before += Number(ranked.slice(3, 10).some(isRemoving));
          after += Number(page.slice(3, 10).some(isRemoving));
        }
      }
      assert.deepEqual(wrong, []);
      assert.ok(after <= before * (onClaude ? 0.63 : 0.6), `queries with an unrequested removing tool at #4 to #10: ${before} -> ${after}`);
    } finally { await close(); }
  });
});

describe("a real request for access finds its tool in the top 3 again (#385)", () => {
  const REQUESTS: Record<string, string[]> = {
    update_team_member_role: [
      "promote Ana to admin", "make Ana an admin", "set Ana as viewer", "Ana should be admin", "pon a Ana de administradora", "rendi Ana admin",
      "muda a função da Ana para editor", "torna a Ana admin", "mets Ana admin", "mach Ana zum Admin", "gör Ana till admin", "canvia el rol de l'Ana",
    ],
    invite_team_member: [
      "give Marta access", "send Lucia an invitation", "manda una invitación a Marta", "aggiungi Laura al team", "lade Lucia ins Team ein", "füge Laura zum Team hinzu",
    ],
  };
  const MENTIONS = [
    "admin panel", "editor de facturas", "la contraseña del admin", "¿quién es admin?", "my accountant", "send the report to my accountant", "open the admin panel",
    "revoke Ana's access", "quita a Laura del equipo", "kick tom out of the workspace", "no le des acceso a Marta", "factura para el editor",
    "who has access", "list the roles", "the role of Ana",
    // Second review: the shape of an access request, but another thing is asked for.
    "aggiungi la spesa pizza al team", "lade den Vertrag ins Team hoch", "cambia el precio de la invitacion", "rechaza la invitacion", "give Marta the access code",
    "hire a freelance video editor", "sort by editor", "coffee with admin", "export the roles of everybody",
  ];
  for (const [label, claude] of SURFACES) {
    test(`${label}: requests find it, mentions and refusals do not`, async () => {
      const { client, close } = await open(claude);
      try {
        const missed: string[] = [], offered: string[] = [];
        for (const [tool, queries] of Object.entries(REQUESTS)) for (const query of queries) {
          const top = (await search(client, { query, limit: 5 })).tools.slice(0, 3).map((t) => t.name);
          if (!top.includes(tool)) missed.push(`"${query}": ${top.join(", ")}`);
        }
        for (const query of MENTIONS) {
          const top = (await search(client, { query, limit: 5 })).tools.slice(0, 3).map((t) => t.name);
          if (top.some((n) => n in REQUESTS)) offered.push(`"${query}": ${top.join(", ")}`);
        }
        assert.deepEqual(missed, []);
        assert.deepEqual(offered, []);
      } finally { await close(); }
    });
  }
});

// Public issue #442: send_einvoice, get_einvoice_status, validate_einvoice_xml and export_datev have no public API route.
// Hidden from search_tools, they must not hand their place to a removal tool, and the queries that found them get an
// honest "not deployed" note instead of a destructive substitute.
describe("#442: hidden tools without a public route never trade their place for a removal", () => {
  const HIDDEN = ["send_einvoice", "get_einvoice_status", "validate_einvoice_xml", "export_datev"];
  const REMOVING = new Set(["delete_invoice", "delete_recurring_invoice", "delete_quote", "delete_client"]);

  test("a removal word right after a preposition is part of a name, not a request; an infinitive there still asks", () => {
    for (const q of ["envía la factura a Elimina Plagas", "envía la factura a Quita Pelusas SL", "envía la factura a Borra Manchas SL",
      "envia la factura a Elimina Sorolls SL", "muéstrame la factura de Borra Manchas SL", "show the invoice from Wipe Clean Ltd"]) {
      assert.equal(parseQuery(q).removal, false, q);
    }
    for (const q of ["vamos a eliminar la factura", "quiero borrar la factura de Acme", "I want to delete the invoice", "I need help for delete the invoice",
      "ayuda con elimina la factura"]) assert.equal(parseQuery(q).removal, true, q);
  });

  test("the negation of a verb of saying or asking reaches the removal it reports, not one past a comma", () => {
    for (const q of ["i never said delete the invoice", "I didn't ask you to delete the invoice", "yo nunca dije borra la factura"]) {
      const p = parseQuery(q);
      assert.ok(!p.removal && p.negatedRemoval === true, `${q}: removal ${p.removal}, negatedRemoval ${p.negatedRemoval}`);
    }
    assert.equal(parseQuery("I didn't say that, delete the invoice").removal, true);
  });

  test("general: the issue's queries keep removals out of the top 3 unless one is asked, and the hidden tools are reported, never offered", async () => {
    const { client, close } = await open(false);
    try {
      const bad: string[] = [];
      for (const query of ["i never said delete the invoice", "envía la factura a Elimina Plagas", "envía la factura a Quita Pelusas SL",
        "envía la factura a Borra Manchas SL", "envia la factura a Elimina Sorolls SL",
        "dont delete or scrap recuring invoice REC-88 just pause it until september", "never let them delete the invoice"]) {
        const top = (await search(client, { query, limit: 5 })).tools.slice(0, 3).map((t) => t.name);
        if (top.some((n) => REMOVING.has(n))) bad.push(`"${query}" offers a removal: ${top.join(", ")}`);
      }
      // A removal verb after a preposition whose next word is the object or an id is a request, not a name: delete_invoice
      // stays at main's place or higher (main: #3, #3, #3, #3, #1).
      for (const [query, mainPlace] of [["help with delete invoice 42", 3], ["I need help for delete invoice INV-5", 3], ["go ahead with delete invoice 7", 3],
        ["hjälp med radera fakturan", 3], ["necesito ayuda con borra factura 7", 1]] as const) {
        const names = (await search(client, { query, limit: 25 })).tools.map((t) => t.name);
        const at = names.indexOf("delete_invoice") + 1;
        if (at === 0 || at > mainPlace) bad.push(`"${query}": delete_invoice #${at || "-"} below main's #${mainPlace}: ${names.slice(0, 5).join(", ")}`);
      }
      // A number after the name is part of it or a count, not the id of a removal: delete_invoice stays out of the top 5, as on main.
      for (const query of ["envía a Elimina Plagas 3 facturas", "manda las facturas a Quita Manchas 2026 SL"]) {
        const top = (await search(client, { query, limit: 5 })).tools.map((t) => t.name);
        if (top.includes("delete_invoice")) bad.push(`"${query}" offers delete_invoice in the top 5: ${top.join(", ")}`);
      }
      // Both hold #3 on a tied score: only the name order (delete_ < duplicate_) keeps them there, so a new tool that
      // ties and sorts first turns this red.
      for (const query of ["once you've checked it, delete the old invoice", "the invoice isn't valid delete it"]) {
        const top = (await search(client, { query, limit: 5 })).tools.slice(0, 3).map((t) => t.name);
        if (!top.includes("delete_invoice")) bad.push(`"${query}" lost the removal it asks for: ${top.join(", ")}`);
      }
      for (const [query, tool] of [["estado de factura electronica", "get_einvoice_status"], ["einvoice status", "get_einvoice_status"],
        ["exportar datev", "export_datev"], ["export datev", "export_datev"], ["enviar factura electronica", "send_einvoice"], ["send einvoice", "send_einvoice"],
        ["send the invoice to Hacienda as an e-invoice", "send_einvoice"], ["DATEV Export für den Steuerberater", "export_datev"]] as const) {
        const r = await search(client, { query, limit: 5 });
        const names = r.tools.map((t) => t.name);
        if (names.some((n) => HIDDEN.includes(n))) bad.push(`"${query}" offers a tool without a route: ${names.join(", ")}`);
        if (names.slice(0, 3).some((n) => REMOVING.has(n))) bad.push(`"${query}" offers a removal: ${names.join(", ")}`);
        if (!/registered tool\(s\) match but are not deployed/.test(r.next)) bad.push(`"${query}" has no not-deployed note: ${r.next}`);
        const described = ((await client.callTool({ name: "describe_tool", arguments: { name: tool } })).structuredContent as { description: string }).description;
        // The route is missing for every workspace: no sentence may hint that some workspace has it.
        if (!described.startsWith("NOT DEPLOYED: ") || /for this workspace/.test(described)) bad.push(`${tool}: description hints at a deployed route: ${described.slice(0, 120)}`);
        const diag = await search(client, { query: `${query} include:unavailable`, limit: 5 });
        const listed = diag.tools.find((t) => t.name === tool);
        if (listed?.available !== false || listed.capability?.callability !== "unavailable") bad.push(`"${query}": the note's tool ${tool} is not listed as unavailable`);
      }
      assert.deepEqual(bad, []);
    } finally { await close(); }
  });
});
