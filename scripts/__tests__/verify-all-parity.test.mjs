import assert from "node:assert/strict";
import { readFileSync, readdirSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

import { STEPS } from "../verify-all.mjs";
import { compareCount, parseTapTests } from "../check-test-counts.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const WORKFLOWS = join(ROOT, ".github/workflows");

// CI `run:` steps that verify-all deliberately does NOT repeat. Key: "<workflow> :: <step name>".
const ALLOWLIST = new Map([
  ["cross-surface-authority.yml :: Install dependencies", "same tree as ci.yml `Install` (npm ci vs npm ci --ignore-scripts: the package declares no install script, only dependency install scripts differ); a second reinstall adds time, not coverage"],
  ["cross-surface-authority.yml :: Build", "dist/ was already built by ci.yml `Build` from the same sources"],
]);

/** Minimal parser for the regular `steps:` lists of our workflows (no yaml dependency). */
export function parseSteps(text) {
  const lines = text.split("\n");
  const steps = [];
  for (let i = 0; i < lines.length; i++) {
    const header = /^(\s*)steps:\s*$/u.exec(lines[i]);
    if (!header) continue;
    const itemIndent = header[1].length + 2;
    let cur = null;
    for (i++; i < lines.length; i++) {
      const line = lines[i];
      const indent = line.length - line.trimStart().length;
      if (line.trim() !== "" && indent < itemIndent) { i--; break; }
      let body = line;
      if (line.startsWith(`${" ".repeat(itemIndent)}- `)) {
        cur = { name: null, uses: null, run: null };
        steps.push(cur);
        body = `${" ".repeat(itemIndent + 2)}${line.slice(itemIndent + 2)}`;
      }
      const field = /^\s{2}(?:\s*)(name|uses|run):\s*(.*)$/u.exec(body);
      if (!cur || !field || indent < itemIndent || body.length - body.trimStart().length !== itemIndent + 2) continue;
      const [, key, rawValue] = field;
      const value = rawValue.replace(/\s+#.*$/u, "").replace(/^(["'])(.*)\1$/u, "$2");
      if (key === "run" && /^\|[-+]?$/u.test(value)) {
        const block = [];
        for (i++; i < lines.length && (lines[i].trim() === "" || lines[i].startsWith(" ".repeat(itemIndent + 4))); i++) block.push(lines[i].slice(itemIndent + 4));
        i--;
        cur.run = block.join("\n").split("\n").map((l) => l.trim()).filter(Boolean);
      } else if (key === "run") cur.run = [value];
      else cur[key] = value;
    }
  }
  return steps;
}

const pullRequestWorkflows = () => readdirSync(WORKFLOWS).filter((f) => /\.ya?ml$/u.test(f))
  .map((f) => ({ file: f, text: readFileSync(join(WORKFLOWS, f), "utf8") }))
  .filter(({ text }) => /^ {2}pull_request:|^on:.*\bpull_request\b/mu.test(text.split(/^jobs:/mu)[0]));

/** Problems between CI steps and verify-all steps; [] means no drift. */
export function findDrift(workflows, steps, allowlist) {
  const problems = [];
  for (const { file, text } of workflows) {
    const ci = parseSteps(text).filter((s) => s.run || s.uses?.startsWith("docker://rhysd/actionlint"));
    const covered = [];
    for (const s of ci) {
      const key = `${file} :: ${s.name}`;
      const mine = steps.find((v) => v.workflow === file && v.ci === s.name);
      if (allowlist.has(key)) { if (mine) problems.push(`allowlisted but also present: ${key}`); continue; }
      if (!mine) { problems.push(`CI step has no verify-all counterpart: ${key}`); continue; }
      if (s.run && JSON.stringify(mine.run) !== JSON.stringify(s.run)) problems.push(`commands differ for ${key}: CI ${JSON.stringify(s.run)} vs verify-all ${JSON.stringify(mine.run)}`);
      covered.push(s.name);
    }
    const mineOrder = steps.filter((v) => v.workflow === file).map((v) => v.ci);
    if (JSON.stringify(mineOrder.filter((n) => covered.includes(n))) !== JSON.stringify(covered)) problems.push(`order differs from ${file}`);
    for (const n of mineOrder) if (!ci.some((s) => s.name === n)) problems.push(`verify-all step not in ${file}: ${n}`);
  }
  for (const key of allowlist.keys()) {
    const [file, name] = key.split(" :: ");
    if (!workflows.some((w) => w.file === file && parseSteps(w.text).some((s) => s.name === name && s.run))) problems.push(`stale allowlist entry: ${key}`);
  }
  for (const v of steps) if (!workflows.some((w) => w.file === v.workflow)) problems.push(`verify-all references non-PR workflow ${v.workflow}`);
  return problems;
}

test("every pull_request workflow run: step has a verify-all counterpart (same commands, same order)", () => {
  const workflows = pullRequestWorkflows();
  assert.deepEqual(workflows.map((w) => w.file).sort(), ["ci.yml", "cross-surface-authority.yml"], "a new pull_request workflow needs verify-all steps or an allowlist entry");
  assert.deepEqual(findDrift(workflows, STEPS, ALLOWLIST), []);
});

test("the drift detector catches a removed or altered verify-all step", () => {
  const workflows = pullRequestWorkflows();
  const missing = STEPS.filter((s) => s.ci !== "Worker typecheck and test");
  assert.match(findDrift(workflows, missing, ALLOWLIST).join("\n"), /no verify-all counterpart: ci\.yml :: Worker typecheck and test/u);
  const altered = STEPS.map((s) => (s.ci === "Build" ? { ...s, run: ["npm run build -- --noEmit"] } : s));
  assert.match(findDrift(workflows, altered, ALLOWLIST).join("\n"), /commands differ for ci\.yml :: Build/u);
  const swapped = [STEPS[3], STEPS[2], ...STEPS.slice(0, 2), ...STEPS.slice(4)];
  assert.match(findDrift(workflows, swapped, ALLOWLIST).join("\n"), /order differs from ci\.yml/u);
});

test("test count gate parses TAP summaries and fails on drops, notices rises", () => {
  assert.equal(parseTapTests("# tests 3\n# pass 3\n...\n# tests 2025\n# pass 2025\n"), 2028);
  assert.equal(parseTapTests("ℹ tests 7\n"), 7);
  assert.equal(parseTapTests("no summary here"), null);
  assert.equal(parseTapTests("    # tests 99 nested subtest line is indented\n"), null);
  assert.equal(compareCount("p", 10, 10).status, "ok");
  assert.equal(compareCount("p", 10, 9).status, "drop");
  assert.equal(compareCount("p", 10, 11).status, "rise");
  assert.equal(compareCount("p", 10, null).status, "unparsed");
});
