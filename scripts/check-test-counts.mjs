#!/usr/bin/env node
// Per-package test-count gate: a detector for deleted suites.
//
// expected-test-counts.json pins the exact `# tests N` total of each package's
// test command. A count that DROPS fails (a suite was deleted, skipped out of
// the glob, or stopped loading); lowering an expected count therefore has to
// touch the versioned counts file in the SAME diff. A count that RISES only
// prints a notice asking for a bump, and fails only under --strict.
//
// Counts come from the node:test TAP summary. If FRIHET_TEST_LOG_DIR holds
// `<package>.log` (verify-all tees the test steps there) those logs are parsed;
// otherwise the package's test command is run here (CI path).
import { spawnSync } from "node:child_process";
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

/** Sum every `# tests N` summary (one per `node --test` invocation in a chained script). Null = none found. */
export function parseTapTests(output) {
  const hits = [...output.matchAll(/^(?:# |ℹ )tests (\d+)\s*$/gmu)];
  return hits.length === 0 ? null : hits.reduce((sum, m) => sum + Number(m[1]), 0);
}

/** Pure verdict for one package: { status: "ok" | "drop" | "rise" | "unparsed", message }. */
export function compareCount(name, expected, actual) {
  if (actual === null) return { status: "unparsed", message: `${name}: no TAP "# tests N" summary found, so the count cannot be verified` };
  if (actual < expected) {
    return { status: "drop", message: `${name}: ${actual} tests < expected ${expected} (-${expected - actual}). A suite was deleted or stopped loading. If the drop is intended, lower it in expected-test-counts.json in this same diff.` };
  }
  if (actual > expected) {
    return { status: "rise", message: `${name}: ${actual} tests > expected ${expected} (+${actual - expected}). Bump expected-test-counts.json to ${actual}.` };
  }
  return { status: "ok", message: `${name}: ${actual} tests (expected ${expected})` };
}

function readCount(name, pkg, logDir) {
  const log = logDir && join(logDir, `${name}.log`);
  if (log && existsSync(log)) return { output: readFileSync(log, "utf8"), exit: 0, source: "verify-all log" };
  console.log(`running \`${pkg.run}\` to count ${name} tests...`);
  const r = spawnSync("bash", ["-e", "-c", pkg.run], { cwd: ROOT, encoding: "utf8", maxBuffer: 256 * 1024 * 1024 });
  return { output: `${r.stdout ?? ""}\n${r.stderr ?? ""}`, exit: r.status ?? 1, source: "re-run" };
}

export function main(argv, env = process.env) {
  const strict = argv.includes("--strict");
  const { packages } = JSON.parse(readFileSync(join(ROOT, "expected-test-counts.json"), "utf8"));
  let failed = false;
  for (const [name, pkg] of Object.entries(packages)) {
    const { output, exit, source } = readCount(name, pkg, env.FRIHET_TEST_LOG_DIR);
    if (exit !== 0) {
      console.error(`FAIL ${name}: \`${pkg.run}\` exited ${exit}; the count is meaningless while tests fail`);
      failed = true;
      continue;
    }
    const v = compareCount(name, pkg.tests, parseTapTests(output));
    const bad = v.status === "drop" || v.status === "unparsed" || (v.status === "rise" && strict);
    console.log(`${bad ? "FAIL" : v.status === "rise" ? "NOTICE" : "ok"} ${v.message} [${source}]`);
    failed ||= bad;
  }
  return failed ? 1 : 0;
}

if (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) process.exit(main(process.argv.slice(2)));
