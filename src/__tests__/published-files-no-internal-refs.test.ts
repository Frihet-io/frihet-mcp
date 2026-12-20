/**
 * Gate: the files that npm would publish carry no source comments and no
 * references to private source files, trackers or pull requests.
 *
 * It scans what `npm pack` would ship (the `files` globs of package.json applied
 * to the built `dist/`), not a hand-kept list, so a new shipped file is covered
 * without touching this test. Every shipped file that is text (no NUL byte) is
 * read for references; comments are checked in the compiled `.js` and `.d.ts`
 * under `dist/`. Run after `npm run build`.
 *
 * `tsc` keeps `/*!` comments even with `removeComments`; one of those would
 * fail here on purpose.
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

/** File names of this repository's own sources: public, so naming them is allowed. */
const OWN_SOURCE_NAMES: ReadonlySet<string> = new Set(
  (readdirSync(join(ROOT, "src"), { recursive: true }) as string[]).map((f) => basename(String(f))).filter((n) => /\.tsx?$/u.test(n)),
);

/**
 * Private references, found line by line. A source file name is private unless
 * it is a file of this repository's `src/`.
 */
const PRIVATE_REFERENCES: ReadonlyArray<readonly [string, RegExp]> = [
  ["private path", /functions\/src\/|apps\/erp\//gu],
  ["source file:line", /\.(?:tsx?|jsx?|mjs):\d+/gu],
  ["tracker id", /\bFRI-\d+/giu],
  ["private pull request", /\bERP ?#\d+|Frihet-ERP ?(?:PR ?)?#?\d+|Frihet-ERP\/(?:pull|issues)\/\d+/gu],
  ["foreign source file", /(?<![\w.-])[A-Za-z0-9_-]+\.tsx?\b/gu],
];

function referencesIn(line: string): Array<readonly [string, string]> {
  if (line.startsWith("//# sourceMappingURL=")) return [];
  const found: Array<readonly [string, string]> = [];
  for (const [label, re] of PRIVATE_REFERENCES) {
    for (const m of line.matchAll(re)) {
      if (label === "foreign source file" && OWN_SOURCE_NAMES.has(m[0])) continue;
      found.push([label, m[0]]);
    }
  }
  return found;
}

/**
 * Six reasons the Claude profile gives for leaving six e-invoicing tools out
 * carry a milestone and a pull request of the private repository in parentheses.
 * They are not read by an agent over stdio and the approved-profile pins do not
 * cover them (removing the parenthesis leaves `--check-profile-pins` green).
 * What fixes the text is `src/__tests__/fixtures/claude-candidate-contract.json`,
 * and the same text is in `marketplace/anthropic/SUBMISSION.md`, so they are left
 * for #444, which already tracks the wording of that map. The allowance is pinned by content:
 * the number of matches and the sha256 of the sorted matched substrings. Another
 * number, a further occurrence or a removed one fails, each with its own message.
 */
const KNOWN_RUNTIME_STRINGS: ReadonlyMap<string, { readonly count: number; readonly sha256: string }> = new Map([
  ["dist/claude-profile.js|private pull request", { count: 6, sha256: "4e466a265bb9c65da90a787a2144d211180347bdf42975c6efef0e6254085650" }],
]);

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

describe("published files carry no internal references", () => {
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
    // Comments are stripped by tsc, so only compiled output is held to it; scripts/postinstall.js is hand-written and ships as is.
    const c = f.startsWith("dist/") && /\.(?:js|d\.ts)$/u.test(f) ? commentsIn(f, text) : [];
    if (c.length) comments.set(f, c);
    for (const line of text.split("\n")) {
      for (const [label, match] of referencesIn(line)) found.set(`${f}|${label}`, [...(found.get(`${f}|${label}`) ?? []), match]);
    }
  }

  test("the shipped set is the built output and every text file is read", () => {
    assert.ok(files.length > 100, `expected the built dist in the package, got ${files.length} files (run npm run build first)`);
    assert.ok(files.includes("dist/index.js"));
    assert.ok(binary.every((f) => /\.(?:png|jpe?g|gif|ico|webp|woff2?)$/u.test(f)), `unexpected binary files: ${binary.join(", ")}`);
  });

  test("no source comment ships in any .js or .d.ts", () => {
    const total = [...comments.values()].reduce((n, c) => n + c.length, 0);
    const sample = [...comments].slice(0, 5).map(([f, c]) => `${f} ${c[0]}`).join("\n  ");
    assert.equal(total, 0, `${total} comments in ${comments.size} shipped files (set removeComments in tsconfig.json). First:\n  ${sample}`);
  });

  test("no private path, source file, file:line, tracker id or private pull request ships", () => {
    const bad = offences(found);
    assert.deepEqual(bad, [], `internal references in shipped files:\n  ${bad.join("\n  ")}`);
  });

  test("the detector sees comments and references (it is not vacuous)", () => {
    assert.equal(commentsIn("x.js", "#!/usr/bin/env node\nconst a = 'http://x//y'; // note\n/* b */ let c;\n//# sourceMappingURL=x.js.map\n").length, 2);
    assert.equal(commentsIn("x.d.ts", "/** doc */\nexport declare const a: number;\n").length, 1);
    assert.equal(commentsIn("x.js", "#!/usr/bin/env node\nconst re = /\\/\\//; const t = `a // b`;\n").length, 0);
    const labels = (line: string): string[] => referencesIn(line).map(([l]) => l);
    const ownName = [...OWN_SOURCE_NAMES][0];
    for (const [label, sample] of [
      ["private path", "see functions/src/a"],
      ["source file:line", "a.ts:5"],
      ["source file:line", "handler.js:1234"],
      ["tracker id", "FRI-12"],
      ["tracker id", "fri-12"],
      ["private pull request", "ERP #12"],
      ["private pull request", "ERP#12"],
      ["private pull request", "Frihet-ERP PR 12"],
      ["private pull request", "Frihet-ERP #12"],
      ["private pull request", "Frihet-ERP/pull/12"],
      ["foreign source file", "see zzz-not-in-this-repo.ts for the handler"],
    ] as const) assert.ok(labels(sample).includes(label), `${label}: ${sample}`);
    assert.deepEqual(labels(`see ${ownName} for the helper`), [], "a file of this repository is not private");
    assert.deepEqual(labels("//# sourceMappingURL=index.d.ts.map"), []);
    assert.deepEqual(labels("export declare const a: number; // index.d.ts"), []);
    // The allowance is pinned by content.
    const key = [...KNOWN_RUNTIME_STRINGS.keys()][0];
    const { count, sha256 } = KNOWN_RUNTIME_STRINGS.get(key)!;
    const same = Array.from({ length: count }, () => "ERP #1");
    const real = new Map([[key, found.get(key) ?? []]]);
    assert.deepEqual(offences(real), []);
    assert.equal(offences(new Map([[key, [...real.get(key)!, "ERP #9"]]])).length, 1, "a further occurrence fails");
    assert.equal(offences(new Map([[key, real.get(key)!.slice(1)]])).length, 1, "a removed occurrence fails");
    assert.equal(offences(new Map([[key, same]])).length, 1, "another number fails");
    assert.equal(offences(new Map()).length, 1, "a stale allowance fails");
    assert.equal(sha256.length, 64);
  });
});
