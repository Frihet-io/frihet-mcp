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

import { assertMcpBaseline, runMcpBaseline, type McpBaselineReport } from "../canary/mcp-harness.js";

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
});
