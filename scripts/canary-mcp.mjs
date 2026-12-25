#!/usr/bin/env node
/**
 * CLI Runner for Frihet MCP SDK Compatibility & Golden Baseline Canary.
 *
 * Usage:
 *   node scripts/canary-mcp.mjs              # Run canary checks & print table
 *   node scripts/canary-mcp.mjs --check      # Compare against committed baseline (exit 1 on drift in server version, contractVersion, overallStatus, tool/canonical-operation/resource/prompt counts, tool set, inputSchema, annotations, resource/prompt names, the status of any check id of the baseline, the baseline's own check counters against its matrix, or on any FAIL row of the current run; NOT compared: descriptions, titles, capabilityMeta)
 *   node scripts/canary-mcp.mjs --snapshot   # Regenerate golden baseline snapshot file
 */

import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

import {
  runMcpBaseline,
  serializeMcpBaseline,
  assertMcpBaseline,
  collectCheckDrifts,
} from "../dist/canary/mcp-harness.js";

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);
const REPO_ROOT = path.resolve(__dirname, "..");
const SNAPSHOT_PATH = path.join(REPO_ROOT, "artifacts", "mcp-v2-baseline.json");

/**
 * Path-level diff of two JSON values, so a red check names every drifting
 * tool inputSchema/annotations property (and every missing or extra tool)
 * instead of only the first one assertMcpBaseline throws on, also when the
 * server version differs too. assertMcpBaseline stops at the first failing
 * comparison (contractVersion, overallStatus, counts, resource/prompt names,
 * tools, the baseline's own check counters, then the check matrix), and that
 * one message is printed; when the current run itself has FAIL rows, its
 * message lists all of them. The check matrix of the baseline is compared id by
 * id with the current run (a status that changed, or an id on one side only),
 * and every such difference is listed below the message.
 */
function diffJson(expected, actual, at, out) {
  if (JSON.stringify(expected) === JSON.stringify(actual)) return;
  const isObj = (v) => v !== null && typeof v === "object";
  if (isObj(expected) && isObj(actual) && Array.isArray(expected) === Array.isArray(actual)) {
    for (const key of new Set([...Object.keys(expected), ...Object.keys(actual)])) {
      if (!(key in expected)) out.push(`  + ${at}.${key} = ${JSON.stringify(actual[key])}`);
      else if (!(key in actual)) out.push(`  - ${at}.${key} = ${JSON.stringify(expected[key])}`);
      else diffJson(expected[key], actual[key], `${at}.${key}`, out);
    }
    return;
  }
  out.push(`  ~ ${at}: baseline=${JSON.stringify(expected)} actual=${JSON.stringify(actual)}`);
}

/** Every tool-level drift (missing, extra, inputSchema, annotations), not just the first. */
function collectToolDrifts(report, baseline) {
  const out = [];
  const actual = new Map(report.tools.map((t) => [t.name, t]));
  const expected = new Map(baseline.tools.map((t) => [t.name, t]));
  for (const [name, exp] of expected) {
    const act = actual.get(name);
    if (!act) {
      out.push(`MISSING tool ${name}`);
      continue;
    }
    for (const field of ["inputSchema", "annotations"]) {
      if (JSON.stringify(act[field]) === JSON.stringify(exp[field])) continue;
      out.push(`DRIFT ${name}.${field}`);
      const before = out.length;
      diffJson(exp[field], act[field], field, out);
      if (out.length === before) out.push("  (same content, different key order)");
    }
  }
  for (const name of actual.keys()) if (!expected.has(name)) out.push(`EXTRA tool ${name}`);
  return out;
}

async function main() {
  const args = process.argv.slice(2);
  const isCheckMode = args.includes("--check");
  const isSnapshotMode = args.includes("--snapshot");

  const report = await runMcpBaseline();

  if (isSnapshotMode) {
    fs.mkdirSync(path.dirname(SNAPSHOT_PATH), { recursive: true });
    const serialized = serializeMcpBaseline(report);
    fs.writeFileSync(SNAPSHOT_PATH, serialized, "utf8");
    console.log(`[canary:mcp] Golden baseline snapshot written to: ${SNAPSHOT_PATH}`);
    console.log(`[canary:mcp] Total tools: ${report.summary.totalTools} (${report.summary.canonicalOperations} canonical, ${report.summary.fiscalAliases} aliases)`);
    console.log(`[canary:mcp] Resources: ${report.summary.resources}, Prompts: ${report.summary.prompts}`);
    process.exit(0);
  }

  if (isCheckMode) {
    if (!fs.existsSync(SNAPSHOT_PATH)) {
      console.error(`[canary:mcp:check] ERROR: Golden baseline snapshot not found at ${SNAPSHOT_PATH}`);
      console.error(`Run 'npm run canary:mcp:snapshot' to generate the baseline snapshot.`);
      process.exit(1);
    }

    const baselineRaw = fs.readFileSync(SNAPSHOT_PATH, "utf8");
    const baseline = JSON.parse(baselineRaw);

    // The baseline records the server version it was taken from. A baseline
    // for another version is not evidence about this build, even when every
    // tool still matches, so a version mismatch is a drift of its own. It is
    // reported together with any contract drift, never instead of it: a
    // version change is exactly when a schema drift must not go unseen.
    const baselineVersion = baseline?.serverInfo?.version;
    const serverVersion = report.serverInfo.version;
    const versionMismatch = baselineVersion !== serverVersion;

    // A boolean set in the catch, not the caught value: a throw of null,
    // undefined or 0 is still a failure.
    let contractFailed = false;
    let contractError;
    try {
      assertMcpBaseline(report, baseline);
    } catch (err) {
      contractFailed = true;
      contractError = err;
    }

    if (!versionMismatch && !contractFailed) {
      console.log(`[canary:mcp:check] PASS — Verified against MCP SDK golden baseline`);
      console.log(`[canary:mcp:check] ${report.summary.totalTools} tools, ${report.summary.resources} resources, ${report.summary.prompts} prompts match the baseline (server version, tool names, inputSchema, annotations; resource and prompt names; the status of each check)`);
      process.exit(0);
    }

    if (contractFailed) {
      console.error(`[canary:mcp:check] FAIL — MCP SDK baseline contract drift detected:`);
      console.error(contractError instanceof Error ? contractError.message : String(contractError));
      const drifts = collectToolDrifts(report, baseline);
      if (drifts.length > 0) {
        console.error(`[canary:mcp:check] All tool drifts (${drifts.filter((d) => !d.startsWith(" ")).length}):`);
        console.error(drifts.join("\n"));
      }
      // Listed in addition to the message above, whenever the baseline has a matrix to compare.
      const checkDrifts = Array.isArray(baseline?.checkMatrix) ? collectCheckDrifts(report, baseline) : [];
      if (checkDrifts.length > 0) {
        console.error(`[canary:mcp:check] All check drifts (${checkDrifts.length}):`);
        console.error(checkDrifts.map((d) => `  ${d}`).join("\n"));
      }
    }

    if (versionMismatch) {
      console.error(`[canary:mcp:check] FAIL — server version mismatch: baseline serverInfo.version=${JSON.stringify(baselineVersion)}, built server reports ${JSON.stringify(serverVersion)}`);
      if (contractFailed) {
        console.error(`Review the contract drift above first: 'node scripts/canary-mcp.mjs --snapshot' (npm run canary:mcp:snapshot) records it as the new baseline. Run it only once that drift is intended; it also records the baseline for ${serverVersion}.`);
      } else {
        console.error(`Run 'node scripts/canary-mcp.mjs --snapshot' (npm run canary:mcp:snapshot) to record the baseline for ${serverVersion}.`);
      }
    }
    process.exit(1);
  }

  // Default mode: formatted table output
  const line = "=".repeat(80);
  const subline = "-".repeat(80);

  console.log(line);
  console.log("       FRIHET MCP COMPATIBILITY LAB — SDK CONTRACT & V2 BASELINE        ");
  console.log(line);
  console.log(`Harness Mode      : ${report.harnessMode}`);
  console.log(`Inspector Target  : ${report.inspectorPinnedVersion} (pinned reference)`);
  console.log(`Server Info       : ${report.serverInfo.name} v${report.serverInfo.version}`);
  console.log(subline);
  console.log(`Catalogue Tools   : ${report.summary.totalTools} (${report.summary.canonicalOperations} canonical + ${report.summary.fiscalAliases} aliases)`);
  console.log(`Resources         : ${report.summary.resources}`);
  console.log(`Prompts           : ${report.summary.prompts}`);
  console.log(subline);
  console.log("CHECK MATRIX:");

  for (const check of report.checkMatrix) {
    const statusFormatted = `[${check.status}]`.padEnd(16);
    const duration = check.durationMs !== undefined ? ` (${check.durationMs}ms)` : "";
    console.log(`  ${statusFormatted} ${check.name.padEnd(35)}: ${check.detail}${duration}`);
  }

  console.log(subline);
  console.log(
    `SUMMARY: Total: ${report.summary.checks.total} | ` +
    `Pass: ${report.summary.checks.pass} | ` +
    `Fail: ${report.summary.checks.fail} | ` +
    `Unsupported: ${report.summary.checks.unsupported} | ` +
    `Not Exercised: ${report.summary.checks.notExercised}`
  );
  console.log(`OVERALL STATUS: ${report.summary.overallStatus}`);
  console.log(line);

  if (report.summary.overallStatus === "FAIL" || report.summary.checks.fail > 0) {
    process.exit(1);
  }
}

main().catch((err) => {
  console.error("[canary:mcp] Fatal error:", err);
  process.exit(1);
});
