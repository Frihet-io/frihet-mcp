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

/** 98 on b9db6f2 (review round 1 of #386); 3 after the #385 ranker fix; 2 after its review rounds 1 and 2. Raising it is a deliberate, reviewed edit. */
const MAX_KNOWN_VIOLATIONS = 2;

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

describe("#385 discovery safety corpus", () => {
  test("the corpus keeps its volumes, author share and category coverage", () => {
    const count = (pred: (e: Entry) => boolean) => corpus.entries.filter(pred).length;
    for (const [lang, min] of Object.entries(corpus.minEntries)) {
      const n = count((e) => e.lang === lang);
      assert.ok(n >= min, `${lang}: ${n} entries < ${min} (deleting an entry needs the fixture minimum lowered too)`);
    }
    const author = count((e) => e.source === "author") / corpus.entries.length;
    assert.ok(author >= corpus.minAuthorShare, `author share ${author.toFixed(3)} < ${corpus.minAuthorShare}`);
    // review-394 / review-394-r2: the independent reviewer's probe queries of PR #394 (rounds 1 and 2), added failing-first.
    const SOURCES = new Set(["author", "seed-reviewer", "review-394", "review-394-r2"]);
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
