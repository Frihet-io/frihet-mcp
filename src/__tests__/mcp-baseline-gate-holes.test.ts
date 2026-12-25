/**
 * Pins the holes of `assertMcpBaseline` closed in PR #398 review round 1 (M1):
 * a baseline that lost a tool entry but kept its counter, tools present on only
 * one side, and resources/prompts that changed name but kept their count.
 * The committed artifact is the expected side; the live harness is the actual side.
 */

import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

import { assertMcpBaseline, collectCheckDrifts, runMcpBaseline, type McpBaselineReport } from "../canary/mcp-harness.js";

const BASELINE_PATH = fileURLToPath(new URL("../../artifacts/mcp-v2-baseline.json", import.meta.url));

describe("assertMcpBaseline — gate holes (PR #398 M1)", () => {
  let actual: McpBaselineReport;
  const committed = (): McpBaselineReport => JSON.parse(readFileSync(BASELINE_PATH, "utf8")) as McpBaselineReport;

  test("control: the committed baseline passes against the live harness", async () => {
    actual = await runMcpBaseline();
    assert.doesNotThrow(() => assertMcpBaseline(actual, committed()));
  });

  test("baseline without its delete_client entry (counter untouched) → RED", () => {
    const expected = committed();
    assert.ok(expected.tools.some((t) => t.name === "delete_client"), "fixture premise: delete_client is in the baseline");
    expected.tools = expected.tools.filter((t) => t.name !== "delete_client");
    assert.throws(() => assertMcpBaseline(actual, expected), /tools\.length 167 !== summary\.totalTools 168/);
  });

  test("tool present only in the baseline, or only in actual (counters consistent) → RED, named", () => {
    const renamed = committed();
    renamed.tools[0]!.name = "zz_not_a_real_tool";
    assert.throws(() => assertMcpBaseline(actual, renamed), /Extra tool in actual, absent from baseline: /);

    const swapped = structuredClone(actual);
    swapped.tools[0]!.name = "zz_extra_tool";
    assert.throws(() => assertMcpBaseline(swapped, committed()), /Extra tool in actual, absent from baseline: zz_extra_tool/);
  });

  test("resources[0] renamed (count untouched) → RED", () => {
    const expected = committed();
    const original = expected.resources[0]!;
    expected.resources[0] = `${original}-renamed`;
    assert.throws(() => assertMcpBaseline(actual, expected), (e: Error) => e.message.includes("resources drift") && e.message.includes(original));
  });

  test("prompts[0] renamed (count untouched) → RED", () => {
    const expected = committed();
    const original = expected.prompts[0]!;
    expected.prompts[0] = `${original}_renamed`;
    assert.throws(() => assertMcpBaseline(actual, expected), (e: Error) => e.message.includes("prompts drift") && e.message.includes(original));
  });
  test("a check that was PASS in the baseline and is another status today → RED, named", () => {
    for (const status of ["UNSUPPORTED", "NOT_EXERCISED"] as const) {
      const degraded = structuredClone(actual);
      const target = degraded.checkMatrix.find((c) => c.status === "PASS")!;
      target.status = status;
      assert.throws(
        () => assertMcpBaseline(degraded, committed()),
        (e: Error) => e.message.includes("Check matrix drift") && e.message.includes(`${target.id}: PASS -> ${status}`),
      );
    }
  });

  test("a check that was not exercised in the baseline and passes today is a drift too (refresh the snapshot)", () => {
    const expected = committed();
    const target = expected.checkMatrix.find((c) => c.status === "NOT_EXERCISED")!;
    const improved = structuredClone(actual);
    improved.checkMatrix.find((c) => c.id === target.id)!.status = "PASS";
    assert.throws(() => assertMcpBaseline(improved, expected), (e: Error) => e.message.includes(`${target.id}: NOT_EXERCISED -> PASS`));
  });

  test("a check id missing from the baseline, or missing from the current run → RED, named", () => {
    const expected = committed();
    const dropped = expected.checkMatrix[0]!.id;
    const withoutOne = structuredClone(expected);
    withoutOne.checkMatrix = withoutOne.checkMatrix.slice(1);
    withoutOne.summary.checks.total -= 1;
    withoutOne.summary.checks[expected.checkMatrix[0]!.status === "PASS" ? "pass" : expected.checkMatrix[0]!.status === "NOT_EXERCISED" ? "notExercised" : "unsupported"] -= 1;
    assert.throws(() => assertMcpBaseline(actual, withoutOne), (e: Error) => e.message.includes(`${dropped}: present in the current run, absent from the baseline`));

    const fewer = structuredClone(actual);
    fewer.checkMatrix = fewer.checkMatrix.slice(1);
    assert.throws(() => assertMcpBaseline(fewer, expected), (e: Error) => e.message.includes(`${dropped}: in the baseline, absent from the current run`));
  });

  test("an emptied checkMatrix in the baseline, or a counter that no longer matches it → RED", () => {
    const emptied = committed();
    emptied.checkMatrix = [];
    assert.throws(() => assertMcpBaseline(actual, emptied), /Baseline inconsistent: checkMatrix has 0 entries but summary\.checks\.total/);

    const counter = committed();
    counter.summary.checks.pass += 1;
    assert.throws(() => assertMcpBaseline(actual, counter), /Baseline inconsistent: summary\.checks\.pass/);
  });

  test("a repeated check id, in the baseline or in the current run (counters consistent) → RED", () => {
    const counterOf = { PASS: "pass", FAIL: "fail", UNSUPPORTED: "unsupported", NOT_EXERCISED: "notExercised" } as const;
    const repeated = committed();
    const first = repeated.checkMatrix[0]!;
    repeated.checkMatrix.push({ ...first });
    repeated.summary.checks.total += 1;
    repeated.summary.checks[counterOf[first.status]] += 1;
    assert.throws(() => assertMcpBaseline(actual, repeated), /Duplicate check id detected in expected baseline checkMatrix/);

    const doubled = structuredClone(actual);
    doubled.checkMatrix.push({ ...doubled.checkMatrix[0]! });
    assert.throws(() => assertMcpBaseline(doubled, committed()), /Duplicate check id detected in actual baseline checkMatrix/);
  });

  test("collectCheckDrifts lists every difference, and none for the committed baseline", () => {
    assert.deepEqual(collectCheckDrifts(actual, committed()), []);
    const changed = structuredClone(actual);
    changed.checkMatrix[0]!.status = changed.checkMatrix[0]!.status === "PASS" ? "NOT_EXERCISED" : "PASS";
    changed.checkMatrix[1]!.status = changed.checkMatrix[1]!.status === "PASS" ? "NOT_EXERCISED" : "PASS";
    assert.equal(collectCheckDrifts(changed, committed()).length, 2);
  });
});
