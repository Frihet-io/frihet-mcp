/**
 * Gate: the compiled files that npm would publish carry no comments, and the
 * published files carry none of the references to private source files,
 * trackers or pull requests that the patterns below know how to spell. The
 * allowance map is empty; an exception added to it is pinned by content.
 *
 * It is a tripwire for those spellings, not a proof that nothing internal
 * ships: a reference written another way passes.
 *
 * It scans what `npm pack` would ship (the `files` globs of package.json applied
 * to the built `dist/`), not a hand-kept list, so a new shipped file is covered
 * without touching this test. Every shipped file that is text (no NUL byte) is
 * read for references; comments are checked in the compiled `.js` and `.d.ts`
 * under `dist/`. Run after `npm run build`.
 *
 * `tsc` keeps a `/*!` comment at the top of a file even with `removeComments`;
 * it fails here on purpose (remove it from the source).
 */

import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { readdirSync, readFileSync } from "node:fs";
import { basename, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";

const ROOT = resolve(fileURLToPath(new URL("../../", import.meta.url)));

function shippedText(): string[] {
  const out = execFileSync("npm", ["pack", "--dry-run", "--json", "--ignore-scripts"], {
    cwd: ROOT,
    encoding: "utf8",
    stdio: ["ignore", "pipe", "ignore"],
    maxBuffer: 64 * 1024 * 1024,
  });
  const files = (JSON.parse(out)[0].files as Array<{ path: string }>).map((f) => f.path);
  return files.sort();
}

/** Comments in a JavaScript or declaration file, as `line: text`. Shebang and `//# sourceMappingURL=` are allowed. */
function commentsIn(file: string, text: string): string[] {
  const sf = ts.createSourceFile(file, text, ts.ScriptTarget.Latest, false, file.endsWith(".d.ts") ? ts.ScriptKind.TS : ts.ScriptKind.JS);
  const seen = new Set<number>();
  const found: string[] = [];
  const take = (ranges: ts.CommentRange[] | undefined): void => {
    for (const r of ranges ?? []) {
      if (seen.has(r.pos)) continue;
      seen.add(r.pos);
      const body = text.slice(r.pos, r.end);
      if (/^\/\/# sourceMappingURL=\S+$/u.test(body)) continue;
      found.push(`${sf.getLineAndCharacterOfPosition(r.pos).line + 1}: ${body.split("\n")[0].slice(0, 80)}`);
    }
  };
  const walk = (node: ts.Node): void => {
    take(ts.getLeadingCommentRanges(text, node.pos));
    take(ts.getTrailingCommentRanges(text, node.end));
    for (const child of node.getChildren(sf)) walk(child);
  };
  walk(sf);
  return found;
}

/** Base names of this repository's own sources under `src/`: public, so naming them is allowed. */
const OWN_SOURCE_NAMES: ReadonlySet<string> = new Set(
  (readdirSync(join(ROOT, "src"), { recursive: true }) as string[]).map((f) => basename(String(f))).filter((n) => /\.tsx?$/u.test(n)),
);
/** `x.ts` of this repository, or the `x.d.ts` compiled from it. */
const isOwnSource = (name: string): boolean => OWN_SOURCE_NAMES.has(name) || OWN_SOURCE_NAMES.has(name.replace(/\.d\.ts$/u, ".ts"));

/**
 * Private references, found line by line. Known limits, on purpose:
 * - A foreign source file is a `.ts` or `.tsx` name (dotted names and `.d.ts`
 *   included) that is not a base name of `src/`. A private file that shares its
 *   base name with one of ours passes. The check applies to `dist/` only,
 *   because the README and the examples name files of the user.
 * - `Node.js:22` reads as file:line and `the ERP #1` as a pull request. A
 *   number after the repository name counts only behind `#`, `PR` or
 *   `pull request` (any spaces or tabs around them, or in a `/pulls/` or
 *   `/issues/` URL), so a year does not.
 * A legitimate match is added to the allowance map below, with its content.
 */
const PRIVATE_REFERENCES: ReadonlyArray<readonly [string, RegExp]> = [
  ["private path", /functions\/src\/|apps\/erp\//gu],
  ["source file:line", /\.(?:[cm]?[jt]sx?|rules|py):\d+/gu],
  ["tracker id", /\b(?:FRI|fri)-\d+/gu],
  ["private pull request", /\bERP\s*(?:PR\s*)?#\d+|Frihet-ERP\s*(?:(?:PR|pull\s+request)\s*#?|#)\d+|Frihet-ERP\/(?:pulls?|issues)\/\d+/giu],
  ["foreign source file", /(?<![\w.-])[A-Za-z0-9_-]+(?:\.[A-Za-z0-9_-]+)*\.tsx?\b/gu],
];
const DIST_ONLY: ReadonlySet<string> = new Set(["foreign source file"]);

function referencesIn(line: string, inDist = true): Array<readonly [string, string]> {
  if (/^\/\/# sourceMappingURL=\S+$/u.test(line)) return [];
  const found: Array<readonly [string, string]> = [];
  for (const [label, re] of PRIVATE_REFERENCES) {
    if (!inDist && DIST_ONLY.has(label)) continue;
    for (const m of line.matchAll(re)) {
      if (label === "foreign source file" && isOwnSource(m[0])) continue;
      found.push([label, m[0]]);
    }
  }
  return found;
}

/**
 * Reviewed exceptions, keyed `file|label`. None today: no published file may
 * match a pattern above. An entry is pinned by content: the number of matches
 * and the sha256 of the sorted matched substrings. Another number, a further
 * occurrence or a removed one fails, each with its own message.
 */
const KNOWN_RUNTIME_STRINGS: ReadonlyMap<string, { readonly count: number; readonly sha256: string }> = new Map();

const digest = (matches: string[]): string => createHash("sha256").update(JSON.stringify([...matches].sort())).digest("hex");

/** Offences of a set of matches (`file|label` -> matched substrings) against the allowances. */
function offences(found: ReadonlyMap<string, string[]>, allowances = KNOWN_RUNTIME_STRINGS): string[] {
  const out: string[] = [];
  for (const [key, matches] of found) {
    const allowed = allowances.get(key);
    if (!allowed) out.push(`${key}: ${matches.length} match(es), none allowed, e.g. ${matches[0]}`);
    else if (matches.length > allowed.count) out.push(`${key}: ${matches.length - allowed.count} more occurrence(s) than the allowed ${allowed.count}`);
    else if (matches.length < allowed.count) out.push(`${key}: an allowed occurrence is gone (${matches.length} of ${allowed.count}); remove the allowance`);
    else if (digest(matches) !== allowed.sha256) out.push(`${key}: same number of occurrences but the matched text changed`);
  }
  for (const key of allowances.keys()) if (!found.has(key)) out.push(`${key}: stale allowance, nothing matches any more`);
  return out;
}

describe("published files: comments and known private references", () => {
  const files = shippedText();
  const comments = new Map<string, string[]>();
  const found = new Map<string, string[]>();
  const binary: string[] = [];
  for (const f of files) {
    const buf = readFileSync(join(ROOT, f));
    if (buf.includes(0)) {
      binary.push(f);
      continue;
    }
    const text = buf.toString("utf8");
    // Comments are stripped by tsc, so only compiled output is held to it.
    const c = f.startsWith("dist/") && /\.(?:js|d\.ts)$/u.test(f) ? commentsIn(f, text) : [];
    if (c.length) comments.set(f, c);
    for (const line of text.split("\n")) {
      for (const [label, match] of referencesIn(line, f.startsWith("dist/"))) found.set(`${f}|${label}`, [...(found.get(`${f}|${label}`) ?? []), match]);
    }
  }

  test("the shipped set is the built output and every text file is read", () => {
    assert.ok(files.length > 100, `expected the built dist in the package, got ${files.length} files (run npm run build first)`);
    assert.ok(files.includes("dist/index.js"));
    assert.ok(binary.every((f) => /\.(?:png|jpe?g|gif|ico|webp|woff2?)$/u.test(f)), `unexpected binary files: ${binary.join(", ")}`);
  });

  test("no source comment ships in any compiled .js or .d.ts", () => {
    const total = [...comments.values()].reduce((n, c) => n + c.length, 0);
    const sample = [...comments].slice(0, 5).map(([f, c]) => `${f} ${c[0]}`).join("\n  ");
    assert.equal(
      total,
      0,
      `${total} comments in ${comments.size} shipped files (removeComments in tsconfig.json strips them; a /*! comment at the top of a source file survives it and has to go from the source). First:\n  ${sample}`,
    );
  });

  test("no compiled file points to a source map", () => {
    // The maps are not in the package, so a sourceMappingURL line points to nothing.
    const pointing = files.filter((f) => f.startsWith("dist/") && /\.(?:js|d\.ts)$/u.test(f)
      && /^\/\/# sourceMappingURL=/mu.test(readFileSync(join(ROOT, f), "utf8")));
    assert.deepEqual(pointing.slice(0, 5), [], `${pointing.length} shipped files end with a sourceMappingURL line (sourceMap and declarationMap are off in tsconfig.json)`);
    assert.equal(files.some((f) => f.endsWith(".map")), false, "no source map ships");
  });

  test("no known private reference ships beyond the pinned allowance", () => {
    const bad = offences(found);
    assert.deepEqual(bad, [], `internal references in shipped files:\n  ${bad.join("\n  ")}`);
  });

  test("the detector sees comments and references (it is not vacuous)", () => {
    assert.equal(commentsIn("x.js", "#!/usr/bin/env node\nconst a = 'http://x//y'; // note\n/* b */ let c;\n//# sourceMappingURL=x.js.map\n").length, 2);
    assert.equal(commentsIn("x.d.ts", "/** doc */\nexport declare const a: number;\n").length, 1);
    assert.equal(commentsIn("x.js", "#!/usr/bin/env node\nconst re = /\\/\\//; const t = `a // b`;\n").length, 0);
    const labels = (line: string, inDist = true): string[] => referencesIn(line, inDist).map(([l]) => l);
    const ownName = [...OWN_SOURCE_NAMES].find((n) => !n.includes(".test.") && !n.endsWith(".tsx"))!;
    for (const [label, sample] of [
      ["private path", "see functions/src/a"],
      ["source file:line", "a.ts:5"],
      ["source file:line", "handler.js:1234"],
      ["source file:line", "worker.cjs:12"],
      ["source file:line", "handler.mts:7"],
      ["source file:line", "zzz.rules:120"],
      ["tracker id", "FRI-12"],
      ["tracker id", "fri-12"],
      ["private pull request", "ERP #12"],
      ["private pull request", "ERP#12"],
      ["private pull request", "erp #12"],
      ["private pull request", "ERP PR #12"],
      ["private pull request", "Frihet-ERP PR 12"],
      ["private pull request", "Frihet-ERP pull request 12"],
      ["private pull request", "Frihet-ERP #12"],
      ["private pull request", "frihet-erp#12"],
      ["private pull request", "Frihet-ERP/pull/12"],
      ["private pull request", "Frihet-ERP/pulls/12"],
      ["private pull request", "Frihet-ERP  #12"],
      ["private pull request", "Frihet-ERP\t#12"],
      ["private pull request", "Frihet-ERP #2027"],
      ["private pull request", "Frihet-ERP PR 2027"],
      ["private pull request", "Frihet-ERP  PR  12"],
      ["private pull request", "ERP  #12"],
      ["foreign source file", "see zzz-not-in-this-repo.ts for the handler"],
      ["foreign source file", "see zzz-not-in-this-repo.test.ts"],
      ["foreign source file", "see zzz-not-in-this-repo.d.ts"],
    ] as const) assert.ok(labels(sample).includes(label), `${label}: ${sample}`);
    assert.deepEqual(labels(`see ${ownName} for the helper`), [], "a file of this repository is not private");
    assert.deepEqual(labels(`see ${ownName.replace(/\.ts$/u, ".d.ts")}`), [], "nor is the declaration file compiled from it");
    assert.deepEqual(labels("create zzz-your-server.ts in your project", false), [], "outside dist a file name is the user's");
    assert.deepEqual(labels("see functions/src/a", false), ["private path"], "outside dist the other patterns still apply");
    assert.deepEqual(labels("open Mon-Fri-9h"), [], "a weekday is not a tracker id");
    assert.deepEqual(labels("Frihet-ERP 2027"), [], "the repository name followed by a year is not a pull request");
    assert.deepEqual(labels("frihet-erp 12 tools"), [], "nor by a bare number");
    assert.deepEqual(labels("2027"), [], "a bare year is not a pull request");
    assert.deepEqual(labels("Frihet-ERP\t2027"), [], "nor the name, a tab and a year");
    assert.deepEqual(labels("//# sourceMappingURL=index.d.ts.map"), []);
    assert.deepEqual(labels("//# sourceMappingURL=index.js.map and functions/src/a"), ["private path"], "only the exact map line is skipped");
    assert.equal(KNOWN_RUNTIME_STRINGS.size, 0, "no private reference is allowed in the published files");
    // An allowance, when one is added, is pinned by content.
    const key = "dist/x.js|private pull request";
    const real = ["ERP #1", "ERP #2"];
    const pinned = new Map([[key, { count: real.length, sha256: digest(real) }]]);
    assert.deepEqual(offences(new Map([[key, real]]), pinned), []);
    assert.equal(offences(new Map([[key, [...real, "ERP #9"]]]), pinned).length, 1, "a further occurrence fails");
    assert.equal(offences(new Map([[key, real.slice(1)]]), pinned).length, 1, "a removed occurrence fails");
    assert.equal(offences(new Map([[key, ["ERP #1", "ERP #3"]]]), pinned).length, 1, "another number fails");
    assert.equal(offences(new Map(), pinned).length, 1, "a stale allowance fails");
    assert.equal(offences(new Map([[key, real]])).length, 1, "with no allowance any match fails");
  });
});
