/**
 * Wave 2 Verification Suite:
 * 1. Anti-fake-green semantic oracle mutation test across all 24 FRI-260 cold-agent tasks
 * 2. Five-layer benchmark parity (`benchmark-cold-agent-and-journeys.mjs --check`)
 * 3. Blind external stdio evaluator (`eval-blind-external-agent.mjs --check`) + solver blindness boundary
 * 4. Reproducible 3.1.0 semver candidate (`prepare-semver-release-candidate.mjs --check`) + frozen 3.0.1 & decoupled lanes
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";

const REPO_ROOT = path.resolve(import.meta.dirname, "..", "..");

describe("Wave 2 Benchmark Truth, Blind External Stdio Eval & Semver 3.1.0 Candidate", () => {
  test("anti-fake-green mutation: all 24 semantic oracles reject bogus { ok: true } non-empty responses", async () => {
    const mod = await import(
      path.join(REPO_ROOT, "scripts/benchmark-cold-agent-and-journeys.mjs")
    );
    const oracles = mod.TASK_SEMANTIC_ORACLES as Record<string, unknown>;
    const evalFn = mod.evaluateColdTaskSemanticOracle as (
      id: string,
      res: unknown,
    ) => { passed: boolean; reason: string };

    const taskIds = Object.keys(oracles);
    assert.equal(taskIds.length, 24, "Expected all 24 CA-01..CA-24 semantic oracles");

    const bogusFakeGreenResponse = {
      isError: false,
      content: [{ type: "text", text: JSON.stringify({ ok: true, padding: "non_empty_123456" }) }],
      structuredContent: { ok: true, status: "ok", summary: "generic filler" },
    };

    let bogusPassedCount = 0;
    for (const id of taskIds) {
      const verdict = evalFn(id, bogusFakeGreenResponse);
      if (verdict.passed) bogusPassedCount += 1;
    }
    assert.equal(
      bogusPassedCount,
      0,
      `Bogus response passed ${bogusPassedCount}/24 oracles; wireBytes>10 anti-fake-green guard failed`,
    );
  });

  test("cold-agent-and-journeys-2027.json enforces 5 explicit layers and passes --check", () => {
    const out = execFileSync(
      process.execPath,
      [path.join(REPO_ROOT, "scripts/benchmark-cold-agent-and-journeys.mjs"), "--check"],
      { cwd: REPO_ROOT, encoding: "utf8" },
    );
    assert.match(out, /GREEN — FRI-260/u);

    const artifact = JSON.parse(
      readFileSync(path.join(REPO_ROOT, "docs/conformance/cold-agent-and-journeys-2027.json"), "utf8"),
    );
    const layers = artifact.fri260ColdAgent24.verificationLayers;
    assert.equal(layers.discovery.total, 24);
    assert.equal(layers.profileAvailability.openaiV8Available, 14);
    assert.equal(layers.profileAvailability.openaiV8OutOfScope, 10);
    assert.equal(layers.profileAvailability.fullProfileAvailable, 24);
    assert.equal(layers.execution.tasksExecuted, 24);
    assert.equal(layers.semanticOutcomeVerification.tasksSemanticVerified, 24);
    assert.equal(layers.hostVerificationBoundary.hostMode, "in_memory_and_local_stdio_protocol_only");
    assert.equal(layers.hostVerificationBoundary.liveExternalHostClaimed, false);
  });

  test("blind external stdio evaluator passes --check with strictly isolated solver source", () => {
    const solverSrc = readFileSync(path.join(REPO_ROOT, "scripts/blind-solver-agent.mjs"), "utf8");
    assert.doesNotMatch(solverSrc, /\b(?:CA|BL)-\d+/u, "Blind solver must never embed benchmark task IDs");
    assert.doesNotMatch(solverSrc, /\.\.\/src\/|docs\/conformance/u, "Blind solver must not import repo or conformance fixtures");
    assert.doesNotMatch(solverSrc, /import\s/u, "Blind solver must have zero external module imports");

    const out = execFileSync(
      process.execPath,
      [path.join(REPO_ROOT, "scripts/eval-blind-external-agent.mjs"), "--check"],
      { cwd: REPO_ROOT, encoding: "utf8" },
    );
    assert.match(out, /GREEN — blind external stdio eval 10\/10/u);
  });

  test("release candidate 3.1.0 is reproducible while package.json remains frozen at 3.0.1 and lanes #336/#311/#333 stay decoupled", () => {
    const pkg = JSON.parse(readFileSync(path.join(REPO_ROOT, "package.json"), "utf8"));
    assert.equal(pkg.version, "3.0.1");

    const rcOut = execFileSync(
      process.execPath,
      [path.join(REPO_ROOT, "scripts/prepare-semver-release-candidate.mjs"), "--check"],
      { cwd: REPO_ROOT, encoding: "utf8" },
    );
    assert.match(rcOut, /GREEN — release candidate 3\.1\.0 verified/u);

    const matrixOut = execFileSync(
      process.execPath,
      [path.join(REPO_ROOT, "scripts/prepare-release-train-matrix.mjs"), "--check"],
      { cwd: REPO_ROOT, encoding: "utf8" },
    );
    assert.match(matrixOut, /GREEN — release-train matrix/u);
  });
});
