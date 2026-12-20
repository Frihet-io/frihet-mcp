/**
 * Gate: the files that npm would publish carry no source comments and no
 * references to private source files, trackers or pull requests.
 *
 * It scans what `npm pack` would ship (the `files` globs of package.json applied
 * to the built `dist/`), not a hand-kept list, so a new shipped file is covered
 * without touching this test. Run after `npm run build`.
 */

import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { join, resolve } from "node:path";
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
  return files.filter((p) => /\.(?:js|d\.ts|json|md)$/u.test(p)).sort();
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

/**
 * Private references. A reference to a pull request of the private repository is
 * written `Frihet-ERP#N`, `Frihet-ERP #N`, `Frihet-ERP/pull/N` or `ERP #N`.
 */
const PRIVATE_REFERENCES: ReadonlyArray<readonly [string, RegExp]> = [
  ["private path", /functions\/src\/|apps\/erp\//u],
  ["source file:line", /\.tsx?:\d{2,}/u],
  ["tracker id", /\bFRI-\d+/u],
  ["private pull request", /\bERP #\d+|Frihet-ERP ?#\d+|Frihet-ERP\/(?:pull|issues)\/\d+/u],
];

/**
 * Runtime strings an agent reads (reasons a tool is unavailable under the Claude profile),
 * pinned byte-for-byte by the approved-profile pins. They name a private pull request and are
 * left as they are in this change; each entry is an exact expected count, so a new occurrence fails.
 */
const KNOWN_RUNTIME_STRINGS: ReadonlyMap<string, number> = new Map([["dist/claude-profile.js|private pull request", 6]]);

describe("published files carry no internal references", () => {
  const files = shippedText();
  const comments = new Map<string, string[]>();
  const references = new Map<string, string[]>();
  for (const f of files) {
    const text = readFileSync(join(ROOT, f), "utf8");
    // Comments are stripped by tsc, so only compiled output is held to it; scripts/postinstall.js is hand-written and ships as is.
    const c = f.startsWith("dist/") ? commentsIn(f, text) : [];
    if (c.length) comments.set(f, c);
    text.split("\n").forEach((line, i) => {
      for (const [label, re] of PRIVATE_REFERENCES) if (re.test(line)) references.set(`${f}|${label}`, [...(references.get(`${f}|${label}`) ?? []), `${i + 1}: ${line.trim().slice(0, 100)}`]);
    });
  }

  test("the shipped set is the built output", () => {
    assert.ok(files.length > 100, `expected the built dist in the package, got ${files.length} code files (run npm run build first)`);
    assert.ok(files.includes("dist/index.js"));
  });

  test("no source comment ships in any .js or .d.ts", () => {
    const total = [...comments.values()].reduce((n, c) => n + c.length, 0);
    const sample = [...comments].slice(0, 5).map(([f, c]) => `${f} ${c[0]}`).join("\n  ");
    assert.equal(total, 0, `${total} comments in ${comments.size} shipped files (set removeComments in tsconfig.json). First:\n  ${sample}`);
  });

  test("no private path, file:line, tracker id or private pull request ships", () => {
    const offending: string[] = [];
    for (const [key, lines] of references) {
      const allowed = KNOWN_RUNTIME_STRINGS.get(key) ?? 0;
      if (lines.length !== allowed) offending.push(`${key} x${lines.length} (allowed ${allowed}) e.g. ${lines[0]}`);
    }
    for (const key of KNOWN_RUNTIME_STRINGS.keys()) if (!references.has(key)) offending.push(`stale allowance: ${key}`);
    assert.deepEqual(offending, [], `internal references in shipped files:\n  ${offending.join("\n  ")}`);
  });

  test("the detector sees comments and references (it is not vacuous)", () => {
    assert.equal(commentsIn("x.js", "#!/usr/bin/env node\nconst a = 'http://x//y'; // note\n/* b */ let c;\n//# sourceMappingURL=x.js.map\n").length, 2);
    assert.equal(commentsIn("x.d.ts", "/** doc */\nexport declare const a: number;\n").length, 1);
    assert.equal(commentsIn("x.js", "#!/usr/bin/env node\nconst re = /\\/\\//; const t = `a // b`;\n").length, 0);
    for (const [label, sample] of [["private path", "functions/src/a.ts"], ["source file:line", "a.ts:123"], ["tracker id", "FRI-12"], ["private pull request", "ERP #12"]] as const) {
      assert.ok(PRIVATE_REFERENCES.find(([l]) => l === label)![1].test(sample), label);
    }
  });
});
