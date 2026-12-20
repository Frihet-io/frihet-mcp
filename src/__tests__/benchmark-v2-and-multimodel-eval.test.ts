/**
 * Verification suite (Benchmark V2 & Blind Multi-Model Generalist Eval):
 * 1. Benchmark V2 4-regime taxonomy separation (`unassistedDiscovery`,
 *    `directedSemanticExecution`, `deterministicExternalStdioClient`, `realGeneralistLlmAgents`)
 *    plus `#331` user-phrased discovery corpus while keeping the 24-task cold-agent benchmark comparable.
 * 2. Strict source blindness & DLP minimization invariants on `multimodel-generalist-agent-runner.mjs`.
 * 3. Offline deterministic CI verification of `docs/conformance/multimodel-blind-eval-2027.json`
 *    (3 distinct generalist models, 36 trajectories across ES/EN/SV and 4 profiles,
 *    0 CJK leaks, 0 local paths, and 12/12 bogus fake-green oracle rejection).
 */

import assert from "node:assert/strict";
import { execFileSync } from "node:child_process";
import { readFileSync } from "node:fs";
import path from "node:path";
import { describe, test } from "node:test";

const REPO_ROOT = path.resolve(import.meta.dirname, "..", "..");

describe("Benchmark V2 Taxonomy & Blind Multi-Model Generalist Eval", () => {
  test("benchmark-cold-agent-and-journeys.mjs --check preserves cold-agent comparability and separates 4 V2 regimes", () => {
    const out = execFileSync(
      process.execPath,
      [path.join(REPO_ROOT, "scripts/benchmark-cold-agent-and-journeys.mjs"), "--check"],
      { cwd: REPO_ROOT, encoding: "utf8" },
    );
    assert.match(out, /GREEN — cold-agent/u);

    const artifact = JSON.parse(
      readFileSync(path.join(REPO_ROOT, "docs/conformance/cold-agent-and-journeys-2027.json"), "utf8"),
    );
    assert.equal(artifact.fri260ColdAgent24.totalTasks, 24);
    assert.equal(artifact.goldenJourneysSummary.passedJourneys, 8);

    const v2 = artifact.benchmarkV2Taxonomy;
    assert.equal(v2.schemaVersion, "2027-benchmark-v2-taxonomy");
    assert.equal(v2.unassistedDiscovery.oracleLeakageInToolChoice, false);
    assert.equal(v2.unassistedDiscovery.solverFallbackToExpectedTools, false);
    assert.equal(v2.unassistedDiscovery.totalTasks, 24);
    assert.ok(v2.unassistedDiscovery.strictTop1AccurateCount >= 18);
    assert.equal(v2.unassistedDiscovery.userPhrased331Corpus.totalQueries, 12);

    assert.equal(v2.directedSemanticExecution.oracleConsultedForToolSelection, true);
    assert.equal(v2.directedSemanticExecution.tasksSemanticVerified, 24);
    assert.equal(v2.directedSemanticExecution.bogusMutationRejectedCount, 24);

    assert.equal(v2.deterministicExternalStdioClient.isRealGeneralistLlm, false);
    assert.equal(v2.deterministicExternalStdioClient.solverZeroImportsVerified, true);
    assert.equal(v2.deterministicExternalStdioClient.casesPassed, 10);

    assert.equal(v2.realGeneralistLlmAgents.runnerZeroOracleVisibility, true);
    assert.equal(v2.realGeneralistLlmAgents.modelsEvaluated.length, 3);
    assert.equal(v2.realGeneralistLlmAgents.totalTrajectories, 36);
    assert.equal(v2.realGeneralistLlmAgents.cjkLeaksDetected, 0);
  });

  test("multimodel-generalist-agent-runner.mjs enforces strict zero-import isolation and schema data minimization", () => {
    const runnerSrc = readFileSync(
      path.join(REPO_ROOT, "scripts/multimodel-generalist-agent-runner.mjs"),
      "utf8",
    );
    assert.doesNotMatch(runnerSrc, /^\s*import\s/mu, "Blind LLM runner must have zero imports");
    assert.doesNotMatch(runnerSrc, /\b(?:NV|CA|BL)-\d+/u, "Blind LLM runner must not embed task IDs");
    assert.doesNotMatch(runnerSrc, /expectedTools|NOVEL_TASK_GRADERS/u, "Blind LLM runner must not read oracles");
    assert.match(runnerSrc, /CJK_IDEOPGRAPH_RE/u, "Chinese-guard check missing");
    assert.match(runnerSrc, /9007199254740991/u, "Recursive MAX_SAFE_INTEGER stripper missing");
    assert.match(runnerSrc, /minimizeToolDescription/u, "Docstring Example: sanitizer missing");
  });

  test("eval-multimodel-generalist-agents.mjs --check verifies 3-model 36-trajectory artifact offline and 12/12 anti-fake-green rejection", () => {
    const out = execFileSync(
      process.execPath,
      [path.join(REPO_ROOT, "scripts/eval-multimodel-generalist-agents.mjs"), "--check"],
      { cwd: REPO_ROOT, encoding: "utf8" },
    );
    assert.match(out, /GREEN — multimodel-blind-eval-2027 verified offline: models=3, trajectories=36/u);
    assert.match(out, /cjkLeaks=0, antiFakeGreen=12\/12 rejected/u);
  });
});
