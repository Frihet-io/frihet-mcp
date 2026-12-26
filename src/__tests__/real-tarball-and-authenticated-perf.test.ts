/**
 * Real tarball and authenticated performance verification suite:
 *   1. Authentic reproducible `.tgz` packaging + byte-content Merkle hash parity
 *   2. Production tarball cleanly excludes QA sandbox, harness, journeys, and canary artifacts
 *   3. Clean-room installed binary E2E (no install-time script, missing-key fail-closed, Demo 168 tools,
 *      OpenAI v8 52 tools / 4 MCP Apps, Claude 129 tools, and real localhost HTTP compatibility)
 *   4. Authenticated 5-stage runtime telemetry (`auth_session`, `upstream_api`,
 *      `domain_fiscal_transform`, `policy_redaction`, `mcp_wire_serialize`) + Langfuse non-PII capture
 *   5. Quantified pre/post latency optimization (`end-to-end-latency-2027.json` + ERP coordination artifact)
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";

const REPO_ROOT = path.resolve(import.meta.dirname, "..", "..");

describe("Real .tgz Release Proof & Authenticated End-to-End Performance", () => {
  test("real .tgz packaging is reproducible by content hash, excludes QA artifacts, and runs from unpacked install", () => {
    const out = execFileSync(
      process.execPath,
      [path.join(REPO_ROOT, "scripts/verify-installed-tarball-e2e.mjs"), "--json"],
      { cwd: REPO_ROOT, encoding: "utf8", timeout: 60_000 },
    );
    const pack = JSON.parse(out);
    assert.equal(pack.targetVersion, "3.1.4");
    assert.equal(pack.reproducibleAcrossTwoCleanPacks, true);
    assert.match(pack.contentMerkleSha256, /^[a-f0-9]{64}$/u);
    assert.equal(pack.missingTransitiveImports, 0);
    assert.equal(pack.exclusionsVerified.qaSandboxRuntimeExcluded, true);
    assert.equal(pack.exclusionsVerified.lumenJourneysExcluded, true);
    assert.equal(pack.exclusionsVerified.qaHarnessExcluded, true);
    assert.equal(pack.exclusionsVerified.canaryExcluded, true);
    assert.equal(pack.exclusionsVerified.testsExcluded, true);
    assert.equal(pack.exclusionsVerified.sourceMapsExcluded, true);

    const checks = pack.cleanRoomInstalledChecks;
    assert.deepEqual(checks.installLifecycleScripts, []);
    assert.equal(checks.missingKeyExitCode, 1);
    assert.equal(checks.demoStdioTools, 168);
    assert.equal(checks.openaiV8StdioTools, 52);
    assert.deepEqual(checks.openaiV8McpAppTools, [
      "review_expenses",
      "review_invoices",
      "review_monthly_billing",
      "review_today",
    ]);
    assert.equal(checks.claudeStdioTools, 129);
    assert.equal(checks.installedHttpCompatPassed, true);

    const rcOut = execFileSync(
      process.execPath,
      [path.join(REPO_ROOT, "scripts/prepare-semver-release-candidate.mjs"), "--check"],
      { cwd: REPO_ROOT, encoding: "utf8", timeout: 60_000 },
    );
    assert.match(rcOut, /GREEN — release candidate 3\.1\.4 verified/u);

    // The records of the published 3.1.0, 3.1.1, 3.1.2 and 3.1.3 are never regenerated.
    for (const [version, sha] of [
      ["3.1.0", "d8cb37566b4593059803aa5c340b276bf284be7970ffd2ee5ece881ae50a5c9a"],
      ["3.1.1", "02f7a04ef13fdc683fb12721d92a8590978daac1503d02526285d41b48e8ed47"],
      ["3.1.2", "1c70186dc7c79c765185cbaa13027643ac55c6c2ceb0b0494294f3cfb31fec77"],
      ["3.1.3", "d94513b195fe310d0cc669f6ea486caa831fa634a2c31a574f83f9c30c9083e6"],
    ]) {
      const record = readFileSync(path.join(REPO_ROOT, `docs/conformance/release-candidate-${version}.json`));
      assert.equal(createHash("sha256").update(record).digest("hex"), sha, `release-candidate-${version}.json must stay as published`);
    }
  });

  test("authenticated 5-stage performance and Langfuse non-PII capture artifacts are valid v2", () => {
    const perfDoc = JSON.parse(
      readFileSync(path.join(REPO_ROOT, "docs/conformance/end-to-end-latency-2027.json"), "utf8"),
    );
    assert.equal(perfDoc.schemaVersion, "2027-e2e-latency-v2");
    const stages = perfDoc.observedColdAndWarmSamples.inProcessRuntime.stageTelemetry.stages;
    for (const s of [
      "auth_session",
      "upstream_api",
      "domain_fiscal_transform",
      "policy_redaction",
      "mcp_wire_serialize",
    ]) {
      assert.ok(stages[s].count >= 30, `Expected stage ${s} count >= 30`);
    }

    const authE2e = perfDoc.observedColdAndWarmSamples.authenticatedQaHttpEndToEnd;
    assert.equal(authE2e.beforeOptimization.coldSampleCount, 30);
    assert.equal(authE2e.afterOptimization.coldSampleCount, 30);
    assert.equal(authE2e.beforeOptimization.warmSampleCount, 75);
    assert.equal(authE2e.afterOptimization.warmSampleCount, 75);
    assert.ok(authE2e.quantifiedImprovement.warmP50DeltaPct > 0);
    assert.equal(authE2e.quantifiedImprovement.langfusePiiLeaksTotal, 0);
    assert.equal(authE2e.quantifiedImprovement.auditConsistencyBeforeAndAfterPct, 100);

    const coordPath = path.join(REPO_ROOT, "docs/conformance/erp-context-latency-coordination-2027.json");
    assert.equal(existsSync(coordPath), true);
    const coord = JSON.parse(readFileSync(coordPath, "utf8"));
    assert.equal(coord.editedByMcpAgent, false);
    assert.equal(coord.measuredPostOptimizationProjection.auditRecordsPreservedPct, 100);
  });
});
