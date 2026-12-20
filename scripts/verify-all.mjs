#!/usr/bin/env node
// `npm run verify:all`: run exactly what the pull_request workflows run, in the
// same order, so "green locally" means "green in CI".
//
// Each step names the CI step it mirrors (`workflow` + `ci`) and carries the
// exact `run:` lines. scripts/__tests__/verify-all-parity.test.mjs parses the
// workflows and fails if a CI `run:` step has no counterpart here (or differs),
// unless it is in the test's explicit allowlist. Streams output, stops at the
// first failure, prints a step -> pass/fail/time table.
//
//   --skip-install   skip the two `npm ci` steps (they rewrite node_modules)
//   --list           print the step list and exit
import { spawn, spawnSync } from "node:child_process";
import { appendFileSync, existsSync, mkdtempSync, readFileSync, realpathSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "..");

// kind "actionlint" mirrors the CI `uses: docker://rhysd/actionlint@sha` step.
// `count` names the package whose TAP log check-test-counts reuses.
// `install` steps are skipped by --skip-install.
export const STEPS = [
  { workflow: "ci.yml", ci: "Validate GitHub Actions workflows", kind: "actionlint" },
  { workflow: "ci.yml", ci: "Lockfile integrity (pre-install)", run: [
    "test ! -e npm-shrinkwrap.json",
    "test ! -e .npmrc",
    "test ! -e workers/remote-mcp/npm-shrinkwrap.json",
    "test ! -e workers/remote-mcp/.npmrc",
    'echo "2868f406ae8f91cc7b144d7e5a3c988687526c3a2b55d580efa4e27c5cd8925f  package-lock.json" | sha256sum --check --strict -',
    'echo "13d47e01b431c8dff83e31486b7f9ba90dd05f7ab3c183484239f3f06bda855c  workers/remote-mcp/package-lock.json" | sha256sum --check --strict -',
  ] },
  { workflow: "ci.yml", ci: "Install", install: true, run: ["npm ci --ignore-scripts"] },
  { workflow: "ci.yml", ci: "Install Worker dependencies", install: true, run: ["npm ci --prefix workers/remote-mcp --ignore-scripts"] },
  { workflow: "ci.yml", ci: "No public leak (competitor comparison / business secret)", run: ["bash scripts/no-public-leak.sh"] },
  { workflow: "ci.yml", ci: "Analytics tripwire (no unregistered emitters)", run: [
    "node --test scripts/__tests__/analytics-tripwire.test.mjs",
    "node scripts/check-no-analytics-emitters.mjs",
  ] },
  { workflow: "ci.yml", ci: "Claude candidate fixture digest pin", run: ["node scripts/generate-claude-candidate-contract.mjs --check-pin"] },
  // `prep` runs before the CI lines and is not part of the parity comparison: CI starts from a
  // fresh checkout, but locally tsc never deletes stale dist/__tests__/*.js, so a deleted test
  // suite would keep running (and keep the count gate green) without this.
  { workflow: "ci.yml", ci: "Build", prep: ["rm -rf dist"], run: ["npm run build"] },
  { workflow: "ci.yml", ci: "Analytics tripwire (published build artifacts)", run: ["node scripts/check-no-analytics-emitters.mjs --built"] },
  { workflow: "ci.yml", ci: "Test", count: "root", run: ["npm test"] },
  { workflow: "ci.yml", ci: "Cursor plugin packaging and source startup", run: ["node --test scripts/__tests__/cursor-plugin-package.test.mjs"] },
  { workflow: "ci.yml", ci: "Worker typecheck and test", count: "worker", run: [
    "npm run typecheck --prefix workers/remote-mcp",
    "npm test --prefix workers/remote-mcp",
  ] },
  { workflow: "ci.yml", ci: "Test count gate (no deleted suites)", run: ["npm run check:test-counts"] },
  { workflow: "ci.yml", ci: "Colab notebooks (static gate and headless execution)", run: [
    "node scripts/check-colab-notebooks.mjs",
    "node scripts/run-colab-notebooks.mjs",
  ] },
  { workflow: "ci.yml", ci: "Conformance baseline anti-false-green gate", run: ["npm run gate:conformance-baseline"] },
  { workflow: "ci.yml", ci: "Claude source profile and isolated topology", run: [
    "npm run gate:claude-candidate",
    "npm run gate:claude-hosted-source",
  ] },
  { workflow: "ci.yml", ci: "OpenAI review descriptor freeze", run: ["npm run gate:openai-review-descriptor"] },
  { workflow: "ci.yml", ci: "OpenAI submission artifact parity", run: ["npm run gate:openai-submission"] },
  { workflow: "ci.yml", ci: "Generated public capability truth", run: ["npm run gate:public-capability-truth"] },
  { workflow: "ci.yml", ci: "MCP golden baseline (tool schema drift)", run: ["npm run canary:mcp:check"] },
  { workflow: "ci.yml", ci: "Agent onboarding descriptor parity", run: ["npm run gate:agent-onboarding"] },
  { workflow: "ci.yml", ci: "Drift audit (self)", run: ["npm run audit:mcp-refs -- --repo frihet-mcp"] },
  { workflow: "ci.yml", ci: "Package OpenAI portable plugin bundle", run: [
    "npm run package:openai-plugin",
    "(cd marketplace/openai/dist && sha256sum --check --strict frihet-1.0.2.zip.sha256)",
  ] },
  { workflow: "cross-surface-authority.yml", ci: "Run cross-surface authority gate", run: ["node scripts/cross-surface-authority.mjs --check"] },
  { workflow: "cross-surface-authority.yml", ci: "Run cross-surface authority unit tests", run: ["npm run test:cross-surface-authority"] },
];

const fmt = (ms) => `${(ms / 1000).toFixed(1)}s`;

function run(script, logFile) {
  return new Promise((done) => {
    const child = spawn("bash", ["-e", "-c", script], { cwd: ROOT, stdio: ["ignore", "pipe", "pipe"], env: process.env });
    for (const [stream, sink] of [[child.stdout, process.stdout], [child.stderr, process.stderr]]) {
      stream.on("data", (chunk) => { sink.write(chunk); if (logFile) appendFileSync(logFile, chunk); });
    }
    child.on("close", (code) => done(code ?? 1));
  });
}

function actionlintScript() {
  const image = readFileSync(join(ROOT, ".github/workflows/ci.yml"), "utf8").match(/docker:\/\/(\S+)/u)?.[1];
  const has = (cmd, args) => spawnSync(cmd, args, { stdio: "ignore" }).status === 0;
  if (image && has("docker", ["info"])) return `docker run --rm -v "$PWD":/repo -w /repo ${image}`;
  if (has("actionlint", ["-version"])) return "actionlint"; // ponytail: local binary may differ from the pinned image version
  return null;
}

async function main(argv) {
  if (argv.includes("--list")) {
    STEPS.forEach((s, i) => console.log(`${String(i + 1).padStart(2)}. [${s.workflow}] ${s.ci}`));
    return 0;
  }
  const skipInstall = argv.includes("--skip-install");
  const ciNode = readFileSync(join(ROOT, ".github/workflows/ci.yml"), "utf8").match(/node-version:\s*["']?([\d.]+)/u)?.[1];
  if (ciNode && process.version !== `v${ciNode}`) console.warn(`WARNING: local Node ${process.version} != CI Node v${ciNode}; green here may not be green in CI.`);

  const logDir = mkdtempSync(join(tmpdir(), "verify-all-"));
  process.env.FRIHET_TEST_LOG_DIR = logDir; // check-test-counts reuses these logs instead of re-running the suites
  const rows = [];
  let failed = false;
  for (const step of STEPS) {
    if (failed) { rows.push([step, "not run", 0]); continue; }
    let script = [...(step.prep ?? []), ...(step.run ?? [])].join("\n") || undefined;
    let skip = step.install && skipInstall ? "--skip-install" : null;
    if (step.kind === "actionlint") {
      script = actionlintScript();
      skip = script ? null : "neither docker nor actionlint available";
    }
    if (skip) { rows.push([step, `SKIP (${skip})`, 0]); continue; }
    console.log(`\n=== [${step.workflow}] ${step.ci} ===`);
    const t0 = Date.now();
    const code = await run(script, step.count && join(logDir, `${step.count}.log`));
    rows.push([step, code === 0 ? "pass" : `FAIL (exit ${code})`, Date.now() - t0]);
    failed = code !== 0;
  }
  console.log("\nverify:all summary");
  rows.forEach(([s, status, ms], i) => console.log(`${String(i + 1).padStart(2)}. ${status.padEnd(12)} ${fmt(ms).padStart(7)}  ${s.ci}`));
  const skipped = rows.filter(([, st]) => st.startsWith("SKIP")).length;
  console.log(failed ? "\nverify:all FAILED" : `\nverify:all passed${skipped ? ` (${skipped} step(s) skipped, so this is NOT full CI parity)` : ""}`);
  return failed ? 1 : 0;
}

if (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) process.exit(await main(process.argv.slice(2)));
