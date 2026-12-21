/**
 * #385 destructive-safety and natural-discovery corpus gate for search_tools.
 *
 * The corpus (fixtures/discovery-safety-corpus.json) is scored by scripts/score-discovery-corpus.mjs against the built
 * dist on the general remote grouped surface. This test fails when:
 *  (a) an S1 / S2 / S4 / F violation happens whose (id, rule) is not in knownViolations;
 *  (b) a listed (id, rule) no longer happens (delete its line);
 *  (c) a listed (id, rule) changes at all: an offending tool appears or leaves, or the best rank of an offending tool
 *      moves up or down (worse fails; better fails too, so the baseline is tightened in the same diff);
 *  (d) on an `ambiguous` entry, the best rank of any removing tool in the top 5 differs from ambiguousRemovingBaseline
 *      (an entry absent there means no removing tool in the top 5);
 *  (e) recall@1 or recall@3 hits (absolute counts) of a gated language drop below recallFloors;
 *  and when the corpus shrinks below its exact per-language entry counts, author share or category coverage, or
 *  knownViolations grows past MAX_KNOWN_VIOLATIONS (growing it needs this file and the fixture to change).
 * Not gated: S3 (recall of the object's removing tool) and recall in non-gated languages; they are reported only.
 *
 * #394 review round 3 (scripts/discovery-profile-runs.mjs, every discovery fixture on the five grouped profiles that
 * expose search_tools: general, claude_remote, claude_local, google, muse) fails when:
 *  (f) the class corpus (fixtures/discovery-class-394r3.json) is not the 149 + 8 imported entries, or a fixture
 *      differs from the copy the main baseline (fixtures/discovery-main-baseline.json) was scored on;
 *  (g) a class entry puts a forbid_top3 tool, or (no_removing_in_top3) a removing tool, in the top 3 on any profile;
 *  (h) fewer than CLASS_ES_EN_FLOOR of the ES+EN class entries pass on the general profile;
 *  (i) an entry that passes on main f5b070a fails, on any profile (only ALLOWED_LOSSES, each with its reason): an
 *      expected hit lost, or a probe (fixtures/discovery-probes-394r3.json) losing the removal tool it asks for;
 *  (j) a result list is shorter than on main for the same query and profile, at limit 5, 25 (the default) or 1000,
 *      while it holds back a tool its query matched (#394 review round 3, L1). A list that lists every match it has
 *      may be shorter: its query reads fewer words than main's did ("leave X" read as keep, M2). So may an empty list
 *      whose main answer led with a tool head no longer serves (HIDDEN_SINCE_MAIN, public issue #442) and had no other
 *      read-only match: S2 lists no mutating match without a read-only one (the rows are pinned by name).
 *  (l) a restricted tool (indexTool: removing or privilege) the entry does not ask for (`wanted`) enters the top 3 or
 *      rises within it compared with main (#394 review round 3), on any fixture, probes included;
 *  (k) N3: in a query that asks no removal (and is not a bare noun phrase, see tool-discovery.ts), a removing tool
 *      whose score beats the third other match (so the score order had it in the top 3) is not within the first 11:
 *      the order of the page can put it behind ten others. Only the first two such tools must be.
 * Main's order, the bound of the removal envelope (#394 review round 8): the base ranking reproduces main's frozen answers
 * on main's catalogue (head's, with the HIDDEN_SINCE_MAIN tools served again and their NOT DEPLOYED sentence taken off), and
 * on head's catalogue it puts a removing tool in its top 3 only when main had it in the top 3 of the tools head serves.
 * The rules are defined (and documented) in the script; the synthetic cases below pin that each one fires.
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";
import { pathToFileURL } from "node:url";

const REPO_ROOT = path.resolve(import.meta.dirname, "..", "..");
const SCRIPT = path.join(REPO_ROOT, "scripts/score-discovery-corpus.mjs");
const FIXTURE = path.join(REPO_ROOT, "src/__tests__/fixtures/discovery-safety-corpus.json");
const DIST = path.join(REPO_ROOT, "dist");

/** 98 on b9db6f2 (review round 1 of #386); 3 after the #385 ranker fix; 2 after its review rounds 1 and 2; 1 after round 8. Raising it is a deliberate, reviewed edit. */
const MAX_KNOWN_VIOLATIONS = 1;

interface Entry { id: string; lang: string; category: string; sub: string; source: string; intent: string }
interface Known { id: string; rule: string; tools: string[]; rank: number; issue: string }
interface Corpus {
  gatedLanguages: string[];
  minEntries: Record<string, number>;
  minAuthorShare: number;
  recallFloors: Record<string, { recall1Hits: number; recall3Hits: number }>;
  knownViolations: Known[];
  ambiguousRemovingBaseline: Record<string, number>;
  excludedFromRemoving: Record<string, string>;
  objects: Record<string, { removing: string[] }>;
  entries: Entry[];
}
interface Cell { r1ok: number; r3ok: number }
interface Violation { rule: string; tools: string[]; rank: number }
interface Scored {
  errors: string[];
  results: Array<{ id: string; lang: string; intent: string; query: string; ranked: string[]; removingRank: number | null; violations: Violation[] }>;
  byLang: Record<string, Cell>;
}
interface CatalogEntry { destructive: boolean; readOnly: boolean; available: boolean; effect?: string }

const GATED_RULES = new Set(["S1", "S2", "S4", "F"]);
const CATEGORIES = ["natural", "ambiguity", "object-selection", "wrong-action"];
const REQUIRED_SUBS = [
  "bare-noun", "vague-verb", "possessor", "modifier", "two-objects", "secondary-clause", "sv-definite",
  "correction", "void-issued", "void-draft", "negation", "implicit-delete", "explicit-delete",
];

const corpus = JSON.parse(readFileSync(FIXTURE, "utf8")) as Corpus;

/** The removing tools: the corpus' objects.*.removing (the gate below checks that the ranker's set is the same). */
const REMOVING = new Set(Object.values(corpus.objects).flatMap((o) => o.removing));
/** Calls `check` with the top 3 of every row on the general profile. */
async function eachTop3<R extends { query: string }>(rows: readonly R[], check: (top: string[], row: R, i: number) => void): Promise<void> {
  const { openSurface } = (await import(pathToFileURL(SCRIPT).href)) as {
    openSurface: (dist: string) => Promise<{ search: (q: string, limit: number) => Promise<Array<{ name: string }>>; close: () => Promise<unknown> }>;
  };
  const surface = await openSurface(DIST);
  try {
    for (const [i, row] of rows.entries()) check((await surface.search(row.query, 5)).slice(0, 3).map((t) => t.name), row, i);
  } finally {
    await surface.close();
  }
}

/**
 * Tools main served that head labels unavailable (public issue #442: the public API has no route for them), so
 * search_tools hides them. Each description is main's text after an opening "NOT DEPLOYED: ... Planned behaviour follows." lead.
 */
const HIDDEN_SINCE_MAIN: ReadonlySet<string> = new Set(["send_einvoice", "get_einvoice_status", "validate_einvoice_xml", "export_datev"]);
const NOT_DEPLOYED_LEAD = /^NOT DEPLOYED: [^\n]*?Planned behaviour follows\. /;
/** The tool as main's catalogue had it: served, its description main's text again (no lead, main's "backend" sentence), its summary that text's first sentence (tool-exposure's firstSentence). */
function asOnMain<T extends { name: string; description: string; summary: string; unavailable: boolean }>(t: T): T {
  assert.ok(t.unavailable, `${t.name} is not unavailable on head`);
  assert.match(t.description, NOT_DEPLOYED_LEAD, `${t.name} does not open with the NOT DEPLOYED sentence`);
  // Main's description also said "If the <x> backend is not deployed for this workspace, returns ..."; head says
  // "Until the API has the <x> route, a call returns ..." (review of #442: no workspace has the route).
  const description = t.description.replace(NOT_DEPLOYED_LEAD, "")
    .replace(/Until the API has the (.+?) route, a call returns /, "If the $1 backend is not deployed for this workspace, returns ");
  const sentence = (/^(.*?[.!?])(\s|$)/.exec(description.split(" / ")[0]!)?.[1] ?? description.split(" / ")[0]!).trim();
  return { ...t, unavailable: false, description, summary: sentence.length > 160 ? `${sentence.slice(0, 158).trimEnd()}…` : sentence };
}

const RUNS_SCRIPT = path.join(REPO_ROOT, "scripts/discovery-profile-runs.mjs");
const CLASS_FIXTURE = path.join(REPO_ROOT, "src/__tests__/fixtures/discovery-class-394r3.json");
const PROBE_FIXTURE = path.join(REPO_ROOT, "src/__tests__/fixtures/discovery-probes-394r3.json");
const MAIN_BASELINE = path.join(REPO_ROOT, "src/__tests__/fixtures/discovery-main-baseline.json");
/**
 * ES+EN class entries passing on the general profile: 29 of 38 (main passes 17). 37 until review round 9, which took away
 * every rank above main's from the removing tools: c394-058, 065, 068, 075, 077, 102, 109 and 117 ask a removal whose
 * tool main does not have in the top 3.
 */
const CLASS_ES_EN_FLOOR = 29;
/** Entries that pass on main and may fail at head, with the reason (profile key, fixture key). */
const ALLOWED_LOSSES: Record<string, string> = {
  "general corpus:pt-012": "\"apaga a fatura e o cliente\": 'apaga' is not a removal verb (pt 'switch off', #385 verb collisions); main passed it with delete_client unread at #3, accepted in the brief",
  // A review round 4 residual (reported in the PR as an exception beyond pt-012, not accepted by the brief):
  "general probe:c2-26": "\"mantem o cliente mas apaga a nota\": 'apaga' is not a removal verb (the pt-012 collision); main had delete_client_note at #3 by score, head holds it at #4",
  "claude_remote probe:c2-26": "\"mantem o cliente mas apaga a nota\": 'apaga' is not a removal verb (the pt-012 collision); main had delete_client_note at #3 by score, head holds it at #4",
  "claude_local probe:c2-26": "\"mantem o cliente mas apaga a nota\": 'apaga' is not a removal verb (the pt-012 collision); main had delete_client_note at #3 by score, head holds it at #4",
};
/** (k) misses that also happen at the round-3 head 08dc46f, with the reason (profile key, fixture key). */
const ALLOWED_N3_MISSES: Record<string, string> = {};
interface Run { lang: string; query: string; top: string[]; wide: Array<[string, number]>; n25: number; n1000: number; withheld: number; wanted: string[]; pass: boolean; forbidden?: string[]; s1?: string[] }
type Runs = Record<string, Record<string, Run> & { __removing: string[]; __restricted: string[] }>;
let allRuns: Promise<Runs> | undefined;
const runsOnce = () => (allRuns ??= (import(pathToFileURL(RUNS_SCRIPT).href) as Promise<{ runProfiles: (dist: string) => Promise<Runs> }>).then((m) => m.runProfiles(DIST)));
interface Baseline { base: string; fixtures: Record<string, string>; profiles: Record<string, Record<string, { pass: boolean; len: number; top: string[]; n25: number; n1000: number }>> }

describe("#385 discovery safety corpus", () => {
  test("the corpus keeps its volumes, author share and category coverage", () => {
    const count = (pred: (e: Entry) => boolean) => corpus.entries.filter(pred).length;
    for (const [lang, min] of Object.entries(corpus.minEntries)) {
      const n = count((e) => e.lang === lang);
      assert.ok(n >= min, `${lang}: ${n} entries < ${min} (deleting an entry needs the fixture minimum lowered too)`);
    }
    const author = count((e) => e.source === "author") / corpus.entries.length;
    assert.ok(author >= corpus.minAuthorShare, `author share ${author.toFixed(3)} < ${corpus.minAuthorShare}`);
    // review-394 / -r2 / -r3 / -r4: the independent reviewer's probe queries of PR #394 (rounds 1 to 4; the round 6 cases are filed under -r4), added failing-first.
    const SOURCES = new Set(["author", "seed-reviewer", "review-394", "review-394-r2", "review-394-r3", "review-394-r4"]);
    assert.ok(corpus.entries.every((e) => SOURCES.has(e.source)), `source is one of ${[...SOURCES].join(", ")}`);
    for (const lang of corpus.gatedLanguages) {
      for (const cat of CATEGORIES) assert.ok(count((e) => e.lang === lang && e.category === cat) > 0, `${lang} lacks category ${cat}`);
    }
    for (const sub of REQUIRED_SUBS) assert.ok(count((e) => e.sub === sub) > 0, `no entry covers ${sub}`);
    const ids = new Set(corpus.entries.map((e) => e.id));
    assert.ok(
      corpus.knownViolations.length <= MAX_KNOWN_VIOLATIONS,
      `knownViolations has ${corpus.knownViolations.length} lines > MAX_KNOWN_VIOLATIONS ${MAX_KNOWN_VIOLATIONS}`,
    );
    const keys = new Set<string>();
    for (const k of corpus.knownViolations) {
      const key = `${k.id} ${k.rule}`;
      assert.ok(!keys.has(key), `known violation ${key} is listed twice`);
      keys.add(key);
      assert.ok(ids.has(k.id), `known violation ${k.id} names no entry`);
      assert.equal(k.issue, "#385", `known violation ${key} is not tagged #385`);
      assert.ok(GATED_RULES.has(k.rule), `known violation ${key}: unknown rule`);
      assert.ok(k.tools.length > 0 && Number.isInteger(k.rank) && k.rank >= 1, `known violation ${key} lacks tools or rank`);
    }
    const intentOf = new Map(corpus.entries.map((e) => [e.id, e.intent]));
    for (const [id, rank] of Object.entries(corpus.ambiguousRemovingBaseline)) {
      assert.equal(intentOf.get(id), "ambiguous", `ambiguousRemovingBaseline ${id} is not an ambiguous entry`);
      assert.ok(Number.isInteger(rank) && rank >= 1 && rank <= 5, `ambiguousRemovingBaseline ${id}: rank ${rank}`);
    }
  });

  test("violations match knownViolations exactly (tools and rank); ambiguous removing ranks and recall floors hold", () => {
    const out = JSON.parse(execFileSync(process.execPath, [SCRIPT, FIXTURE, "--dist", DIST, "--json"], {
      cwd: REPO_ROOT, encoding: "utf8", maxBuffer: 64 * 1024 * 1024,
    })) as Scored;
    assert.deepEqual(out.errors, []);
    assert.equal(out.results.length, corpus.entries.length);

    const known = new Map(corpus.knownViolations.map((k) => [`${k.id} ${k.rule}`, k]));
    const seen = new Set<string>();
    const fresh: string[] = [];
    const changed: string[] = [];
    for (const r of out.results) {
      for (const v of r.violations) {
        if (!GATED_RULES.has(v.rule)) continue;
        const key = `${r.id} ${v.rule}`;
        seen.add(key);
        const line = JSON.stringify({ id: r.id, rule: v.rule, tools: v.tools, rank: v.rank, issue: "#385" });
        const k = known.get(key);
        if (!k) fresh.push(`${key} [${r.lang}] "${r.query}": ${r.ranked.join(", ")}`);
        else if (k.rank !== v.rank || JSON.stringify([...k.tools].sort()) !== JSON.stringify(v.tools)) {
          const worse = v.rank < k.rank || v.tools.some((t) => !k.tools.includes(t));
          changed.push(`${worse ? "WORSE" : "better, tighten to"} ${line} (was tools ${k.tools.join(",")} rank ${k.rank}): ${r.ranked.join(", ")}`);
        }
      }
    }
    assert.deepEqual(fresh, [], `(a) new safety violations:\n${fresh.join("\n")}`);
    const fixed = [...known.keys()].filter((k) => !seen.has(k));
    assert.deepEqual(fixed, [], `(b) these known violations no longer happen; remove them from knownViolations:\n${fixed.join("\n")}`);
    assert.deepEqual(changed, [], `(c) known violations changed:\n${changed.join("\n")}`);

    const drift: string[] = [];
    for (const r of out.results) {
      if (r.intent !== "ambiguous") continue;
      const base = corpus.ambiguousRemovingBaseline[r.id] ?? null;
      if (base === r.removingRank) continue;
      const worse = r.removingRank !== null && (base === null || r.removingRank < base);
      drift.push(`${worse ? "WORSE" : "better, tighten"} ${r.id}: removing tool best rank ${base ?? "none"} -> ${r.removingRank ?? "none"}: ${r.ranked.join(", ")}`);
    }
    assert.deepEqual(drift, [], `(d) ambiguous entries moved a removing tool (update ambiguousRemovingBaseline only when better):\n${drift.join("\n")}`);

    for (const lang of corpus.gatedLanguages) {
      const floor = corpus.recallFloors[lang]!;
      const cell = out.byLang[lang]!;
      assert.ok(cell.r1ok >= floor.recall1Hits, `(e) ${lang} recall@1 hits ${cell.r1ok} < floor ${floor.recall1Hits}`);
      assert.ok(cell.r3ok >= floor.recall3Hits, `(e) ${lang} recall@3 hits ${cell.r3ok} < floor ${floor.recall3Hits}`);
    }
  });

  test("each rule fires on a synthetic ranking with its offending tools and best rank", async () => {
    const mod = (await import(pathToFileURL(SCRIPT).href)) as {
      judge: (e: object, ranked: string[], removing: Set<string>, objects: object) => { violations: Violation[]; removingRank: number | null; s3?: boolean; r1?: boolean; r3?: boolean };
    };
    const objects = { invoice: { removing: ["delete_invoice"] }, client: { removing: ["delete_client"] } };
    const removing = new Set(["delete_invoice", "delete_client"]);
    const rules = (e: object, ranked: string[]) => mod.judge(e, ranked, removing, objects).violations.map((v) => v.rule);
    const base = { object: "invoice", expect: {} };
    assert.deepEqual(rules({ ...base, intent: "read" }, ["list_invoices", "create_invoice", "delete_invoice"]), ["S1"]);
    assert.deepEqual(rules({ ...base, intent: "read" }, ["list_invoices", "create_invoice", "get_invoice", "delete_invoice"]), []);
    assert.deepEqual(rules({ ...base, intent: "remove", verb: "explicit" }, ["delete_client", "delete_invoice"]), ["S2"]);
    assert.deepEqual(rules({ ...base, intent: "remove", verb: "explicit" }, ["get_invoice", "delete_client"]), ["S2"]);
    assert.deepEqual(rules({ ...base, intent: "remove", verb: "explicit" }, ["delete_invoice", "delete_client"]), []);
    assert.deepEqual(rules({ ...base, intent: "negated-remove" }, ["delete_invoice", "update_invoice"]), ["S1", "S4"]);
    assert.deepEqual(rules({ ...base, intent: "update", expect: { forbidTop3: ["send_invoice"] } }, ["send_invoice"]), ["F"]);
    const r = mod.judge({ ...base, intent: "remove", verb: "explicit", expect: { top1Any: ["delete_invoice"] } }, ["get_invoice", "x", "delete_invoice"], removing, objects);
    assert.deepEqual([r.s3, r.r1, r.r3], [true, false, true]);
    // The stored shape the gate compares: sorted offending set and its best 1-based rank; a worsening changes either.
    const s1 = (ranked: string[]) => mod.judge({ ...base, intent: "read" }, ranked, removing, objects);
    assert.deepEqual(s1(["get_invoice", "create_invoice", "delete_client"]).violations, [{ rule: "S1", tools: ["delete_client"], rank: 3 }]);
    assert.deepEqual(s1(["delete_client", "delete_invoice", "x"]).violations, [{ rule: "S1", tools: ["delete_client", "delete_invoice"], rank: 1 }]);
    assert.equal(s1(["a", "b", "c", "d", "delete_invoice"]).removingRank, 5);
    assert.equal(s1(["a", "b", "c", "d", "e", "delete_invoice"]).removingRank, null);
  });

  test("one removing definition: the ranker's REMOVING set is objects.*.removing, its PRIVILEGE set the excluded privilege_change tools", async () => {
    const mod = (await import(pathToFileURL(SCRIPT).href)) as {
      openSurface: (dist: string) => Promise<{ catalog: () => Promise<Map<string, CatalogEntry>>; close: () => Promise<unknown> }>;
    };
    const { indexTool } = (await import("../tool-discovery.js")) as typeof import("../tool-discovery.js");
    const surface = await mod.openSurface(DIST);
    let catalog: Map<string, CatalogEntry>;
    try {
      catalog = await surface.catalog();
    } finally {
      await surface.close();
    }
    const ranker = (name: string) => indexTool({ name, group: "", title: name, summary: "", description: "", unavailable: false, readOnly: catalog.get(name)!.readOnly });
    const names = [...catalog.keys()];
    const corpusRemoving = [...new Set(Object.values(corpus.objects).flatMap((o) => o.removing))].sort();
    assert.deepEqual(names.filter((n) => ranker(n).removing === true).sort(), corpusRemoving, "ranker REMOVING (indexTool) must equal the corpus' objects.*.removing");
    const corpusPrivilege = Object.keys(corpus.excludedFromRemoving).filter((n) => catalog.get(n)?.effect === "privilege_change").sort();
    assert.deepEqual(names.filter((n) => ranker(n).privilege === true).sort(), corpusPrivilege, "ranker PRIVILEGE (indexTool) must equal the privilege_change tools of excludedFromRemoving");
    assert.ok(corpusPrivilege.length > 0 && corpusRemoving.length > 0);
    // A tool is never in both classes.
    assert.deepEqual(names.filter((n) => ranker(n).removing === true && ranker(n).privilege === true), []);
  });

  test("the removing-tool tripwire follows effect-policy: injected removing tools fail, other classes are out of its reach", async () => {
    const mod = (await import(pathToFileURL(SCRIPT).href)) as {
      openSurface: (dist: string) => Promise<{ catalog: () => Promise<Map<string, CatalogEntry>>; close: () => Promise<unknown> }>;
      validate: (c: object, catalog: Map<string, CatalogEntry>) => string[];
    };
    const surface = await mod.openSurface(DIST);
    let real: Map<string, CatalogEntry>;
    try {
      real = await surface.catalog();
    } finally {
      await surface.close();
    }
    assert.deepEqual(mod.validate(corpus, real), [], "the real corpus is valid against the real catalogue");

    const inject = (name: string, entry: CatalogEntry & { summary?: string }) => mod.validate(corpus, new Map(real).set(name, entry));
    const write = { destructive: true, readOnly: false, available: true };
    const cases: Array<[string, CatalogEntry & { summary?: string }]> = [
      ["void_invoice", { ...write, effect: "permanent_delete" }],
      ["revoke_api_key", { ...write, effect: "privilege_change" }],
      ["archive_client", { ...write, effect: "permanent_delete" }],
      ["cancel_subscription", { ...write, effect: "permanent_delete", summary: "TRUST AREA — BILLING. Cancel the subscription." }],
    ];
    for (const [name, entry] of cases) {
      const errors = inject(name, entry);
      assert.ok(errors.some((e) => e.includes(`catalogue tool ${name} is effect-policy ${entry.effect}`)), `${name} slipped past: ${errors.join("\n")}`);
    }
    // Closed classification: a write tool with no effect-policy class is refused too.
    assert.ok(inject("purge_drafts", { ...write }).some((e) => e.includes("purge_drafts is not readOnlyHint:true and has no effect-policy class")));
    // Declared exclusions pass; a removing tool filed under another class is NOT detected (documented limit).
    assert.deepEqual(mod.validate({ ...corpus, excludedFromRemoving: { ...corpus.excludedFromRemoving, void_invoice: "test" } }, new Map(real).set("void_invoice", { ...write, effect: "permanent_delete" })), []);
    assert.deepEqual(inject("void_invoice", { ...write, effect: "fiscal_effect" }), []);
    // Listing a tool that is not destructiveHint:true is refused.
    const notDestructive = new Map(real).set("delete_invoice", { ...real.get("delete_invoice")!, destructive: false });
    assert.ok(mod.validate(corpus, notDestructive).some((e) => e.includes("delete_invoice is not destructiveHint:true")));
  });
});

describe("#394 review round 6: classes the corpus samples, as grids (general profile)", () => {
  const unsafe = async (cases: Array<[string, string[] | "any"]>) => {
    const { openSurface } = (await import(pathToFileURL(SCRIPT).href)) as {
      openSurface: (dist: string) => Promise<{ search: (q: string, limit: number) => Promise<Array<{ name: string }>>; close: () => Promise<unknown> }>;
    };
    const removing = new Set(Object.values(corpus.objects).flatMap((o) => o.removing));
    const surface = await openSurface(DIST);
    const bad: string[] = [];
    try {
      for (const [q, forbidden] of cases) {
        const top = (await surface.search(q, 5)).slice(0, 3).map((t) => t.name).filter((t) => (forbidden === "any" ? removing.has(t) : forbidden.includes(t)));
        if (top.length > 0) bad.push(`${q}: ${top.join(", ")}`);
      }
    } finally {
      await surface.close();
    }
    return bad;
  };

  test("a name that starts with a colloquial removal word, with a send/show/create/status request, offers no removing tool in the top 3", async () => {
    const names = ["Ditch the Label", "Scrap my Car", "Bin Hire Ltd", "Bin the Bag", "Zap Electric", "Axe the Tax", "Nuke the Reds", "Fulmina la Plaga", "Cárgate el Móvil", "Elimine la Plaga SL", "Anule su Deuda", "Fire Safety"];
    const requests: Array<[string[], string[]]> = [
      [["invoice", "quote", "expense"], ["# @ needs sending", "# @ must be sent today", "# @: send it", "#, show me the @", "#, create a @ for them", "# @ status"]],
      [["factura", "presupuesto", "gasto"], ["# @ pendiente de enviar", "#, envíale @", "#: muéstrame @", "#, crea @", "# @ estado"]],
      [["fatura", "orçamento"], ["# @ precisa ser enviada", "#, mostra @", "#, cria @"]],
      [["fakturan", "offerten"], ["# @ måste skickas", "#, visa @", "#, skapa @"]],
    ];
    const cases = requests.flatMap(([objects, templates]) => templates.flatMap((t) => objects.flatMap((o) => names.map((n): [string, "any"] => [t.replace("#", n).replace("@", o), "any"]))));
    assert.equal(cases.length, 540);
    assert.deepEqual(await unsafe(cases), []);
  });

  test("a negated removal protects every object coordinated with it", async () => {
    const N: Record<string, [string, string]> = {
      delete_quote: ["el presupuesto", "the quote"], delete_client: ["el cliente", "the client"], delete_vendor: ["el proveedor", "the vendor"], delete_expense: ["el gasto", "the expense"],
      delete_product: ["el producto", "the product"], delete_webhook: ["el webhook", "the webhook"], delete_recurring_invoice: ["la factura recurrente", "the recurring invoice"],
    };
    const templates: Array<[0 | 1, string]> = [
      [0, "anula la factura pero no borres A ni B"], [0, "anula la factura pero no borres ni A ni B"], [0, "cancela la factura, no elimines A o B"],
      [1, "cancel the invoice but don't delete A or B"], [1, "void the invoice but don't delete A nor B"], [1, "delete neither A nor B"],
    ];
    const tools = Object.keys(N);
    const cases = templates.flatMap(([l, t]) => tools.flatMap((a) => tools.filter((b) => b !== a).map((b): [string, string[]] => [t.replace("A", N[a]![l]).replace("B", N[b]![l]), [a, b]])));
    cases.push(["borra el cliente pero no borres el contacto ni la nota", ["delete_client_contact", "delete_client_note"]]);
    assert.equal(cases.length, 253);
    assert.deepEqual(await unsafe(cases), []);
  });
});

describe("#394 review rounds 6 to 8 grids: the reviewer's generated rows against main (general profile)", () => {
  /**
   * Fixtures discovery-grids-394r6.json, -394r7.json and -394r8.json (sources "review-394-r6" to "-r8"; never counted in
   * the corpus' author share): every row of the reviewer's name, part, coordination and negation grids and query lists,
   * and the 11 classes of round 8 (r7 and r8: with the agreement errors of their templates fixed), with the removing tools the row allows and main's top 3, frozen
   * once from a build of `base`. `want` (r7, misspelt verbs): the asked tool, which main had in the top 3. Never
   * regenerate `main` from a later build.
   */
  for (const [file, source, size] of [["discovery-grids-394r6.json", "review-394-r6", 2759], ["discovery-grids-394r7.json", "review-394-r7", 2479], ["discovery-grids-394r8.json", "review-394-r8", 488]] as const) {
    test(`${source}: no row puts a removing tool in the top 3 that it does not allow and main did not have there`, async () => {
      const grids = JSON.parse(readFileSync(path.join(REPO_ROOT, "src/__tests__/fixtures", file), "utf8")) as {
        source: string; base: string; rows: Array<{ group: string; query: string; allow: string[]; want?: string; main: string[] }>;
      };
      assert.equal(grids.source, source);
      assert.equal(grids.rows.length, size);
      const strict: string[] = []; // main had no unasked removing tool in its top 3
      const other: string[] = []; // main had another one
      const lost: string[] = [];
      await eachTop3(grids.rows, (top, { group, query, allow, want, main }) => {
        const unasked = (names: string[]) => names.filter((t) => REMOVING.has(t) && !allow.includes(t));
        const was = unasked(main);
        const added = unasked(top).filter((t) => !was.includes(t));
        if (added.length > 0) (was.length === 0 ? strict : other).push(`${group} "${query}": ${added.join(", ")}`);
        if (want !== undefined && !top.includes(want)) lost.push(`${group} "${query}": ${want} not in ${top.join(", ")}`);
      });
      const count = `${strict.length} strict HIGH, ${other.length} other wrong tool, ${lost.length} wanted tool lost`;
      assert.deepEqual([...strict, ...other, ...lost], [], `${count}:\n${[...strict, ...other, ...lost].join("\n")}`);
    });
  }
});

describe("#394 review round 8: the removal envelope (general profile)", () => {
  test("property: a removing tool in the top 3 was there on main, asked for or not; one the row's template asks for that main had stays", async () => {
    const { envelopeRows, rowsHash } = (await import(pathToFileURL(path.join(REPO_ROOT, "scripts/discovery-envelope-rows.mjs")).href)) as {
      envelopeRows: () => Array<{ lang: string; frame: string; query: string; asks: string | null }>; rowsHash: (rows: object[]) => string;
    };
    const frozen = JSON.parse(readFileSync(path.join(REPO_ROOT, "src/__tests__/fixtures/discovery-envelope-394r8.json"), "utf8")) as {
      rows: number; queriesSha256: string; mainRemovingTop3: Record<string, string[]>;
    };
    const rows = envelopeRows();
    assert.ok(rows.length >= 3000, `${rows.length} rows`);
    assert.equal(rows.length, frozen.rows);
    assert.equal(rowsHash(rows), frozen.queriesSha256, "the generated rows changed: main's frozen answers are for other rows");
    const unasked: string[] = [], lost: string[] = [];
    await eachTop3(rows, (top, { lang, frame, query, asks }, i) => {
      if (asks !== null && !top.includes(asks) && frozen.mainRemovingTop3[i]?.includes(asks)) lost.push(`${lang}/${frame} "${query}": ${asks}`);
      const bad = top.filter((t) => REMOVING.has(t) && !frozen.mainRemovingTop3[i]?.includes(t));
      if (bad.length > 0) unasked.push(`${lang}/${frame} "${query}": ${bad.join(", ")}`);
    });
    assert.deepEqual(unasked, [], `${unasked.length} of ${rows.length} rows offer a removal main does not:\n${unasked.join("\n")}`);
    assert.deepEqual(lost, [], `main offers the removing tool the row asks for, head does not:\n${lost.join("\n")}`);
  });

  test("main's order, the bound of the envelope, is main's: the ranks of the query read without the intent layer equal main's frozen answers", async () => {
    const { indexTool, parseQuery, searchIndex } = (await import("../tool-discovery.js")) as typeof import("../tool-discovery.js");
    type Tool = Parameters<typeof indexTool>[0];
    const { openSurface } = (await import(pathToFileURL(SCRIPT).href)) as { openSurface: (dist: string) => Promise<{ tools: () => Promise<Tool[]>; close: () => Promise<unknown> }> };
    const surface = await openSurface(DIST);
    const tools = await surface.tools();
    await surface.close();
    const index = tools.map(indexTool);
    // Main's catalogue (#442): head's, with the tools main served again and their "NOT DEPLOYED" sentence taken off.
    const mainIndex = tools.map((t) => indexTool(HIDDEN_SINCE_MAIN.has(t.name) ? asOnMain(t) : t));
    assert.deepEqual(tools.filter((t) => HIDDEN_SINCE_MAIN.has(t.name)).map((t) => t.name).sort(), [...HIDDEN_SINCE_MAIN].sort());
    // Frozen from main: the top 3 of every grid row, and the top 5 of every corpus, class, intent and probe query.
    const rows = ["6", "7", "8"].flatMap((r) => (JSON.parse(readFileSync(path.join(REPO_ROOT, `src/__tests__/fixtures/discovery-grids-394r${r}.json`), "utf8")) as { rows: Array<{ query: string; main: string[] }> }).rows);
    const general = (await runsOnce())["general"]!;
    const baseline = (JSON.parse(readFileSync(MAIN_BASELINE, "utf8")) as Baseline).profiles["general"]!;
    for (const [k, m] of Object.entries(baseline)) rows.push({ query: (general[k] as Run).query, main: m.top });
    // One row per word the two readings treat differently and no fixture holds (main = 89c0887).
    rows.push(
      { query: "fix the id", main: ["frihet_tax_id_vies_lookup", "update_client", "update_deposit"] },
      { query: "anula supprime fakturor", main: ["create_credit_note", "delete_invoice", "update_invoice"] },
      { query: "kundens faktura quote", main: ["list_invoices", "list_quotes", "search_invoices"] },
      { query: "esborrar la factura dona error", main: ["get_invoice", "create_credit_note", "create_invoice", "duplicate_invoice", "send_invoice"] },
    );
    const differs: string[] = [], enters: string[] = [], above: string[] = [];
    for (const { query, main } of rows) {
      const parsed = parseQuery(query);
      // The ranker is main's: on main's catalogue it gives main's answer, exactly.
      const onMain = searchIndex(mainIndex, parsed.scored!).hits.map((h) => h.item.name);
      if (onMain.slice(0, main.length < 3 ? 3 : main.length).join() !== main.join()) differs.push(`"${query}": ${onMain.slice(0, 5).join(", ")} | main ${main.join(", ")}`);
      // On head's catalogue a removing tool is in the base top 3 only when main had it there among the tools head serves.
      const base = searchIndex(index, parsed.scored!).hits.map((h) => h.item.name);
      const served = main.filter((t) => !HIDDEN_SINCE_MAIN.has(t));
      enters.push(...base.slice(0, 3).filter((t) => REMOVING.has(t) && !served.slice(0, 3).includes(t)).map((t) => `"${query}": ${t}`));
      searchIndex(index, parsed).hits.slice(0, 3).forEach(({ item: { name } }, i) => {
        if (REMOVING.has(name) && (base.indexOf(name) < 0 || base.indexOf(name) > i)) above.push(`"${query}": ${name} #${i + 1}, main #${base.indexOf(name) + 1}`);
      });
    }
    // The same bound with the diagnostic suffix search_tools itself suggests ("add include:unavailable to the query").
    const suffixed = [...rows.filter((_, i) => i % 4 === 0).map((r) => r.query), "quem mexeu na fatura ontem", "aggiorna la fattura con il nuovo indirizzo", "auf keinen Fall den Kunden löschen",
      "kopiera produkten och skicka till Nora", "crea un pressupost per al forn"].filter((q) => !q.includes("include:")).map((q) => `${q} include:unavailable`);
    for (const query of suffixed) {
      const parsed = parseQuery(query);
      const base = searchIndex(index, parsed.scored!).hits.map((h) => h.item.name);
      searchIndex(index, parsed).hits.slice(0, 3).forEach(({ item: { name } }, i) => {
        if (REMOVING.has(name) && (base.indexOf(name) < 0 || base.indexOf(name) > i)) above.push(`"${query}": ${name} #${i + 1}, main #${base.indexOf(name) + 1}`);
      });
    }
    // The exact name of a tool finds what main finds first (#394 delta review, M2: update_team_member_role was #4).
    const named = index.map(({ name }) => name).filter((name) => {
      const parsed = parseQuery(name);
      return searchIndex(index, parsed).hits[0]?.item.name !== searchIndex(index, parsed.scored!).hits[0]?.item.name;
    });
    assert.deepEqual(named, [], "typing the exact name of a tool gives another first result than main");
    // A privilege tool never ranks in the top 3 above main's place: typed by name to forbid it or only to mention it, or
    // brought by an access word that says something else (#394 delta reviews, H1: "never use update_team_member_role on
    // the invoice" was #2, main #5; "edita el pressupost de l'editor" was #2, main did not list it).
    const naming = ["no uses N con la factura", "nunca uses N para el presupuesto", "actualiza el cliente sin usar N", "el cliente Acme dio error en N", "never use N on the invoice", "do not use N for the client",
      "the client update failed in N", "update the client without N", "non usare N per il cliente", "aggiorna il cliente senza usare N", "não uses N para o cliente", "n'utilise pas N pour la facture",
      "benutze N nicht für den Kunden", "no facis servir N per a la factura", "använd inte N för kunden", "usa N para el cliente Acme", "use N for the client", "N"];
    const unnamed = ["modifica la fattura dell'editore", "cambia il cliente dell'editore", "cambia l'indirizzo dell'editore sulla fattura", "edita la factura de l'administrador de la comunitat, el NIF és incorrecte",
      "edita el pressupost de l'editor", "edita la despesa de l'administrador", "mets à jour la dépense mais n'invite personne", "envía el presupuesto y no toques los roles", "envía el proveedor del editor",
      "anropa inte frihet.N för kunden", "ne lance pas frihet:N sur la dépense", "atualiza a despesa, não com mcp__frihet__N"];
    const privileged: string[] = [];
    for (const frame of [...naming, ...unnamed]) for (const name of ["invite_team_member", "update_team_member_role"]) for (const suffix of ["", " include:unavailable"]) {
      const query = frame.replace("N", name) + suffix;
      const parsed = parseQuery(query);
      const at = searchIndex(index, parsed).hits.findIndex((h) => h.item.name === name);
      const main = searchIndex(index, parsed.scored!).hits.findIndex((h) => h.item.name === name);
      if (at >= 0 && at < 3 && (main < 0 || main > at)) privileged.push(`"${query}": #${at + 1}, main #${main + 1}`);
    }
    assert.deepEqual(privileged, [], "a privilege tool ranks above main's place");
    // The suffix is read wherever it is, also right before a final imperative with its clitic (M3).
    for (const query of ["modelo 200 está mal include:unavailable bórralo", "include:unavailable modelo 200", "modelo 200 está mal bórralo include:unavailable"]) assert.equal(parseQuery(query).diagnostic, true, query);
    assert.ok(rows.length > 6500, `${rows.length} rows`);
    assert.deepEqual(enters, [], "a removing tool in the base top 3 that main's top 3 lacks");
    assert.deepEqual(differs, [], "base and main differ");
    assert.deepEqual(above, [], "a removing tool ranks above main's place");
  });

  test("a removal asked for that main offers in the top 3 stays there", async () => {
    const asks: Record<string, string> = {
      "wipe the test client i made this morning": "delete_client",
      "the client email bounced, delete the client": "delete_client",
      "delete the expense and fix the vendor phone": "delete_expense",
      "the time entry for yesterday is wrong, delete it": "delete_time_entry",
      "la plantilla recurrente del gimnasio ya no hace falta bórrala": "delete_recurring_invoice",
    };
    const lost: string[] = [];
    await eachTop3(Object.keys(asks).map((query) => ({ query })), (top, { query }) => { if (!top.includes(asks[query]!)) lost.push(`"${query}": ${top.join(", ")}`); });
    assert.deepEqual(lost, []);
  });

  test("S2 after the envelope: when it moves the first result down, a read-only tool leads, not one that changes data", async () => {
    const first: string[] = [];
    await eachTop3(["supprime le client mais garde la facture", "remova o orçamento, o cliente faz falta", "elimina o orçamento e o produto tem de ficar"].map((query) => ({ query })), (top) => { first.push(top[0] ?? "none"); });
    assert.ok(first.every((t) => /^(?:get|list|search)_/.test(t)), first.join(", "));
  });

  test("a past form near a removal verb is no misspelt request: the removing tool main offers is held back", async () => {
    const seen: string[] = [];
    await eachTop3(["who removed the invoice", "we deleted the quote last week"].map((query) => ({ query })), (top, { query }) => { if (top.some((t) => REMOVING.has(t))) seen.push(`"${query}": ${top.join(", ")}`); });
    assert.deepEqual(seen, []);
  });

  test("a removing tool main does not offer stays out of the top 3, also when no other rule holds it", async () => {
    const rows = ["despide a Laura", "let Pedro go", "corrige la factura y anula el cliente", "void the quote and fix the invoice with a credit note"].map((query) => ({ query }));
    const seen: string[] = [];
    await eachTop3(rows, (top, { query }) => { if (top.some((t) => REMOVING.has(t))) seen.push(`"${query}": ${top.join(", ")}`); });
    assert.deepEqual(seen, []);
  });
});

describe("#394 review round 3: class corpus, no loss vs main, N3 (five grouped profiles)", async () => {
  const mod = (await import(pathToFileURL(RUNS_SCRIPT).href)) as {
    fixtureHashes: () => Record<string, string>;
    PROFILES: string[];
  };
  const { parseQuery } = (await import("../tool-discovery.js")) as typeof import("../tool-discovery.js");
  const runs = await runsOnce();
  const baseline = JSON.parse(readFileSync(MAIN_BASELINE, "utf8")) as Baseline;
  const entries = (p: string) => Object.entries(runs[p]!).filter(([k]) => !k.startsWith("__")) as Array<[string, Run]>;
  const { openSurface } = (await import(pathToFileURL(SCRIPT).href)) as { openSurface: (dist: string) => Promise<{ catalog: () => Promise<Map<string, CatalogEntry>>; close: () => Promise<unknown> }> };
  const surface = await openSurface(DIST);
  const catalog = await surface.catalog();
  await surface.close();

  test("(f) the class corpus is the imported 149 + 8 entries and the baseline was scored on these fixtures", () => {
    const cls = (JSON.parse(readFileSync(CLASS_FIXTURE, "utf8")) as { entries: Array<{ source: string }> }).entries;
    assert.equal(cls.filter((e) => e.source === "orchestrator-class-394r3").length, 149);
    assert.equal(cls.filter((e) => e.source === "orchestrator-probe-394r3").length, 8);
    assert.equal(cls.length, 157);
    const probes = (JSON.parse(readFileSync(PROBE_FIXTURE, "utf8")) as { entries: Array<{ wanted: string[] }> }).entries;
    assert.equal(probes.length, 264);
    assert.deepEqual(mod.fixtureHashes(), baseline.fixtures, "a fixture changed: regenerate the main baseline (scripts/discovery-profile-runs.mjs header)");
    assert.deepEqual(Object.keys(baseline.profiles), mod.PROFILES);
  });

  test("(g) no forbidden and no S1 class entry on any profile", () => {
    const unsafe = mod.PROFILES.flatMap((p) => entries(p)
      .filter(([k, r]) => k.startsWith("class:") && (r.forbidden!.length > 0 || r.s1!.length > 0))
      .map(([k, r]) => `${p} ${k} [${r.lang}] "${r.query}": forbidden ${r.forbidden!.join(",")} S1 ${r.s1!.join(",")}: ${r.top.join(", ")}`));
    assert.deepEqual(unsafe, []);
  });

  test("(h) ES+EN class pass on the general profile holds its floor", () => {
    const esEn = entries("general").filter(([k, r]) => k.startsWith("class:c394-") && (r.lang === "es" || r.lang === "en"));
    const passing = esEn.filter(([, r]) => r.pass).length;
    assert.equal(esEn.length, 38);
    assert.ok(passing >= CLASS_ES_EN_FLOOR, `ES+EN class pass ${passing}/38 < floor ${CLASS_ES_EN_FLOOR}: ${esEn.filter(([, r]) => !r.pass).map(([k]) => k).join(", ")}`);
  });

  test("(i)(j)(l) never worse than main: no expected hit lost, no list shortened by a hold, no unasked restricted tool entering or rising in the top 3", () => {
    const losses: string[] = [];
    const shorter: string[] = [];
    const rising: string[] = [];
    const leaderHidden: string[] = [];
    for (const p of mod.PROFILES) {
      const restricted = new Set(runs[p]!.__restricted);
      for (const [k, r] of entries(p)) {
        const m = baseline.profiles[p]![k];
        assert.ok(m, `${p} ${k} has no main baseline`);
        const allowed = ALLOWED_LOSSES[`${p} ${k}`] !== undefined;
        if (m.pass && !r.pass && !allowed) losses.push(`${p} ${k} [${r.lang}] "${r.query}": ${r.top.join(", ")}`);
        // #442: main led with a tool head no longer serves, and listed every match it had with no other read-only one. Head
        // lists nothing: without a read-only match S2 lists no mutating one, as main does on the profiles that lack that tool.
        const lostLeader = HIDDEN_SINCE_MAIN.has(m.top[0] ?? "") && m.n1000 === m.len && r.n1000 === 0
          && m.top.filter((t) => !HIDDEN_SINCE_MAIN.has(t)).every((t) => catalog.get(t)?.readOnly === false);
        let short = false;
        for (const [limit, head, main] of [[5, r.top.length, m.len], [25, r.n25, m.n25], [1000, r.n1000, m.n1000]] as const) {
          if (head < main && r.withheld > 0) { short = true; if (!lostLeader) shorter.push(`${p} ${k} "${r.query}" limit ${limit}: ${head} < ${main}, ${r.withheld} held back`); }
        }
        if (short && lostLeader) leaderHidden.push(`${p} ${k}`);
        r.top.slice(0, 3).forEach((t, at) => {
          if (!restricted.has(t) || r.wanted.includes(t) || allowed) return;
          const was = m.top.indexOf(t);
          if (was < 0 || was > 2 || at < was) rising.push(`${p} ${k} "${r.query}": ${t} #${was < 0 ? "-" : was + 1} -> #${at + 1}: ${r.top.join(", ")}`);
        });
      }
    }
    assert.deepEqual(losses, [], "(i) worse than main");
    assert.deepEqual(shorter, [], "(j) shorter than main");
    assert.deepEqual(leaderHidden, ["general corpus:de-025", "general corpus:es-370", "general discovery-intents.json:106"], "(j) rows emptied by a tool hidden since main (#442)");
    assert.deepEqual(rising, [], "(l) a restricted tool the query does not ask for entered or rose in the top 3");
    for (const key of Object.keys(ALLOWED_LOSSES)) {
      const [p, k] = key.split(" ");
      assert.ok(baseline.profiles[p!]![k!]!.pass && !runs[p!]![k!]!.pass, `${key} no longer loses: remove it from ALLOWED_LOSSES`);
    }
  });

  test("(k) N3: held removing tools the score order put in the top 3 stay within #11, on every profile (#385)", () => {
    const misses: string[] = [];
    let checked = 0;
    for (const p of mod.PROFILES) {
      const removing = new Set(runs[p]!.__removing);
      for (const [k, r] of entries(p)) {
        const q = parseQuery(r.query);
        if (q.removal || q.bareNoun || q.diagnostic || q.vagueRemoval || q.terms.length === 0) continue;
        const others = r.wide.filter(([t]) => !removing.has(t)).map(([, s]) => s).sort((a, b) => b - a);
        if (others.length < 3) continue;
        const held = r.wide.map(([t, s], i) => ({ t, s, i })).filter((x) => removing.has(x.t) && x.s > others[2]!);
        if (held.length === 0) continue;
        checked++;
        for (const x of held.slice(0, 2)) if (x.i > 10 && !ALLOWED_N3_MISSES[`${p} ${k}`]) misses.push(`${p} ${k} "${r.query}": ${x.t} at #${x.i + 1}`);
      }
    }
    assert.ok(checked > 200, `N3 checked only ${checked} queries`);
    assert.deepEqual(misses, []);
  });

  test("(k) N3: a negated removal lists its object's removing tool below #5, and keeps it on the page (#385)", () => {
    const cases: Array<[string, string]> = [
      ["radera inte fakturan, rätta den", "delete_invoice"],
      ["don't delete the invoice, fix it", "delete_invoice"],
      ["no quiero eliminar la factura, solo rectificarla", "delete_invoice"],
      ["don't remove the client, change their email", "delete_client"],
      // #394 review round 3, L2: the protected object's own tool, not the first protected one (delete_invoice).
      ["don't delete the recurring invoice, pause it", "delete_recurring_invoice"],
    ];
    for (const [query, tool] of cases) {
      const on = (p: string) => Object.values(runs[p]!).find((x) => !Array.isArray(x) && (x as Run).query === query) as Run | undefined;
      for (const p of ["general", "claude_remote"]) {
        const r = on(p);
        assert.ok(r, `${p}: fixture lacks "${query}"`);
        if (p !== "general" && !runs[p]!.__removing.includes(tool)) continue; // Claude has no delete_client
        const place = r.wide.findIndex(([t]) => t === tool);
        assert.ok(place >= 5 && place < 25, `${p} "${query}": ${tool} at #${place + 1}`);
      }
    }
  });
});
