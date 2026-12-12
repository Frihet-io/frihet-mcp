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
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { IFrihetClient } from "../client-interface.js";
import { CLAUDE_CANDIDATE_INSTRUCTIONS } from "../claude-profile.js";
import { registerMcpSurface, remoteMcpSurfaceComposition } from "../server-composition.js";
import { applyToolExposureProfile } from "../tool-exposure.js";
import { registerAllTools } from "../tools/register-all.js";

type Hit = {
  name: string;
  group: string;
  title: string;
  summary: string;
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
  orientation?: { groups: Array<{ group: string; toolCount: number }>; examples: string[] };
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
          assert.ok(r.next.length <= 600, `"${q}" negative not compact: ${r.next.length}`);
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
        assert.ok(igic.next.length <= 600);
        // Suggestions never reintroduce a hidden (not deployed) tool.
        for (const q of ["aiem", "modelo_415_summary", "frihet_aiem_calcuate"]) {
          const r = await search(client, { query: q });
          assert.deepEqual(r.tools, []);
          assert.ok(!(r.suggestions ?? []).some((s) => /aiem|_41[58]_|_425_|_20[02]_/.test(s)), `${q}: ${r.suggestions}`);
        }
        // A cut at the length cap must never forge an id: "...modelo 4201" -> 420.
        const forged = await search(client, { query: `${"a ".repeat(123)}modelo 4201 tail` });
        assert.equal(forged.unserved, undefined, "truncation forged a model id");
        assert.doesNotMatch(forged.next, /Modelo 420/);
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
      const r = await search(client, { query: "ksef" });
      assert.ok(r.count >= 1);
      assert.ok(r.tools.every((t) => t.name !== "ksef_submit" && t.capability?.callability !== "unavailable"));
      assert.match(r.next, /1 registered tool\(s\) match but are not deployed/);
      const diag = await search(client, { query: "ksef include:unavailable" });
      assert.equal(diag.tools[0]!.name, "ksef_submit");
      assert.equal(diag.tools[0]!.available, false);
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
      for (const q of ["borrar cliente", "delete client"]) {
        assert.ok((await names(claude.client, q))[0]!.startsWith("delete_"), q);
      }
    } finally { await claude.close(); }
  });

  test("a bare verb and apply-intent keep plain lexical behaviour", async () => {
    const { client, close } = await open(true);
    try {
      assert.ok((await names(client, "delete")).length > 0);
      assert.equal((await names(client, "apply late fee"))[0], "apply_late_fee");
      assert.equal((await names(client, "late fee"))[0], "apply_late_fee");
    } finally { await close(); }
  });
});
