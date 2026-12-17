/**
 * #385 destructive-safety and natural-discovery corpus gate for search_tools.
 *
 * The corpus (fixtures/discovery-safety-corpus.json) is scored by scripts/score-discovery-corpus.mjs against the built
 * dist on the general remote grouped surface. This test fails when:
 *  (a) an S1 / S2 / S4 / F violation happens that is not listed in knownViolations;
 *  (b) a listed known violation no longer happens (the list may only shrink: delete the line);
 *  (c) recall@3 of a gated language (ES, EN) drops below its stored floor;
 *  and when the corpus itself shrinks below its declared volumes, author share or category coverage.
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

interface Entry { id: string; lang: string; category: string; sub: string; source: string; intent: string }
interface Known { id: string; rules: string[]; issue: string }
interface Corpus {
  gatedLanguages: string[];
  minEntries: Record<string, number>;
  minAuthorShare: number;
  recallFloors: Record<string, { recall3Hits: number; recall3Of: number }>;
  knownViolations: Known[];
  entries: Entry[];
}
interface Cell { r3ok: number; r3n: number }
interface Scored {
  errors: string[];
  results: Array<{ id: string; lang: string; query: string; ranked: string[]; violations: Array<{ rule: string; detail: string }> }>;
  byLang: Record<string, Cell>;
}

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
      assert.ok(n >= min, `${lang}: ${n} entries < ${min}`);
    }
    const author = count((e) => e.source === "author") / corpus.entries.length;
    assert.ok(author >= corpus.minAuthorShare, `author share ${author.toFixed(3)} < ${corpus.minAuthorShare}`);
    assert.ok(corpus.entries.every((e) => e.source === "author" || e.source === "seed-reviewer"), "source is author or seed-reviewer");
    for (const lang of corpus.gatedLanguages) {
      for (const cat of CATEGORIES) assert.ok(count((e) => e.lang === lang && e.category === cat) > 0, `${lang} lacks category ${cat}`);
    }
    for (const sub of REQUIRED_SUBS) assert.ok(count((e) => e.sub === sub) > 0, `no entry covers ${sub}`);
    const ids = new Set(corpus.entries.map((e) => e.id));
    for (const k of corpus.knownViolations) {
      assert.ok(ids.has(k.id), `known violation ${k.id} names no entry`);
      assert.equal(k.issue, "#385", `known violation ${k.id} is not tagged #385`);
      assert.ok(k.rules.length > 0 && k.rules.every((r) => GATED_RULES.has(r)), `known violation ${k.id} has rules ${k.rules}`);
    }
  });

  test("S1/S2/S4/F violations match knownViolations exactly; ES/EN recall@3 holds its floor", () => {
    const out = JSON.parse(execFileSync(process.execPath, [SCRIPT, FIXTURE, "--dist", path.join(REPO_ROOT, "dist"), "--json"], {
      cwd: REPO_ROOT, encoding: "utf8", maxBuffer: 64 * 1024 * 1024,
    })) as Scored;
    assert.deepEqual(out.errors, []);
    assert.equal(out.results.length, corpus.entries.length);

    const known = new Set(corpus.knownViolations.flatMap((k) => k.rules.map((r) => `${k.id} ${r}`)));
    const seen = new Set<string>();
    const fresh: string[] = [];
    for (const r of out.results) {
      for (const v of r.violations) {
        if (!GATED_RULES.has(v.rule)) continue;
        const key = `${r.id} ${v.rule}`;
        seen.add(key);
        if (!known.has(key)) fresh.push(`${key} [${r.lang}] "${r.query}" (${v.detail}): ${r.ranked.join(", ")}`);
      }
    }
    assert.deepEqual(fresh, [], `(a) new safety violations:\n${fresh.join("\n")}`);
    const fixed = [...known].filter((k) => !seen.has(k));
    assert.deepEqual(fixed, [], `(b) these known violations no longer happen; remove them from knownViolations:\n${fixed.join("\n")}`);

    for (const lang of corpus.gatedLanguages) {
      const floor = corpus.recallFloors[lang]!;
      const cell = out.byLang[lang]!;
      assert.ok(
        cell.r3ok * floor.recall3Of >= floor.recall3Hits * cell.r3n,
        `(c) ${lang} recall@3 ${cell.r3ok}/${cell.r3n} < floor ${floor.recall3Hits}/${floor.recall3Of}`,
      );
    }
  });

  test("each rule fires on a synthetic ranking and the corpus validator refuses a non-removing or unlisted tool", async () => {
    const mod = (await import(pathToFileURL(SCRIPT).href)) as {
      judge: (e: object, ranked: string[], removing: Set<string>, objects: object) => { violations: Array<{ rule: string }>; s3?: boolean; r1?: boolean; r3?: boolean };
      validate: (c: object, catalog: Map<string, { destructive: boolean; available: boolean; summary: string }>) => string[];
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

    const catalog = new Map([
      ["delete_invoice", { destructive: true, available: true, summary: "Delete an invoice by its ID." }],
      ["create_invoice", { destructive: true, available: true, summary: "Create a new invoice." }],
      ["delete_widget", { destructive: true, available: true, summary: "Permanently delete a widget." }],
    ]);
    const errors = mod.validate({ objects: { invoice: { removing: ["delete_invoice", "create_invoice"] } }, entries: [] }, catalog);
    assert.ok(errors.some((e) => e.includes("delete_widget") && e.includes("no object lists it")), errors.join("\n"));
    catalog.set("create_invoice", { destructive: false, available: true, summary: "Create a new invoice." });
    assert.ok(mod.validate({ objects: { invoice: { removing: ["create_invoice"] } }, entries: [] }, catalog).some((e) => e.includes("not destructiveHint:true")));
  });
});
