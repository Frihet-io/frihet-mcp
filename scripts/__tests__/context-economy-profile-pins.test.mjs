/**
 * Byte-identity ratchet for the approved profiles (#385).
 *
 * src/__tests__/fixtures/approved-profile-pins.json holds the sha256 of the
 * exact bytes the OpenAI, Claude, Google and Muse profiles serve (tools/list
 * and, where exposed, list_tool_groups + search_tools/describe_tool for 5 fixed
 * queries). Any byte change fails here. The only sanctioned regeneration is
 * `node scripts/measure-context-economy.mjs --write-profile-pins`.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";

import { installContextEconomyToolsList } from "../../dist/context-economy.js";
import {
  APPROVED_PROFILE_SURFACES,
  PROFILE_PINS_PATH,
  TYPICAL_TASKS,
  changedProfiles,
  computeProfilePins,
  flattenPins,
  pinSurface,
} from "../measure-context-economy.mjs";

const committed = JSON.parse(readFileSync(PROFILE_PINS_PATH, "utf8"));

test("approved profiles serve byte-identical tools/list and meta-tool output", async () => {
  const live = await computeProfilePins();
  const changed = changedProfiles(committed, live);
  assert.deepEqual(
    Object.fromEntries(changed),
    {},
    "an approved profile changed bytes. If intended and approved: node scripts/measure-context-economy.mjs --write-profile-pins",
  );
  assert.deepEqual(flattenPins(live), flattenPins(committed));
});

test("the fixture covers OpenAI, Claude, Google and Muse and every meta tool they expose", () => {
  const ids = Object.keys(committed.profiles);
  assert.deepEqual(ids, APPROVED_PROFILE_SURFACES.map((s) => s.id), "fixture and surface list out of sync");
  for (const family of ["openai", "claude", "google", "muse"]) {
    assert.ok(ids.some((id) => id.startsWith(family)), `no pinned ${family} profile`);
  }
  for (const [id, pin] of Object.entries(committed.profiles)) {
    assert.match(pin.toolsList.sha256, /^[0-9a-f]{64}$/u, `${id}: tools/list sha256`);
    if (!id.includes("grouped")) {
      assert.equal(pin.meta, undefined, `${id}: full surfaces expose no meta-tools`);
      continue;
    }
    assert.ok(pin.meta, `${id}: grouped surface must pin its discovery output`);
    assert.match(pin.meta.list_tool_groups.sha256, /^[0-9a-f]{64}$/u);
    assert.deepEqual(pin.meta.queries.map((q) => q.query), TYPICAL_TASKS.map((t) => t.query));
    for (const q of pin.meta.queries) {
      assert.ok(q.topHit, `${id}/${q.id}: search returned no hit, the describe pin would be missing`);
      assert.match(q.search_tools.sha256, /^[0-9a-f]{64}$/u);
      assert.match(q.describe_tool.sha256, /^[0-9a-f]{64}$/u);
    }
  }
});

test("the pins notice a real change: installing the general-surface compaction on any approved profile fails them", async () => {
  for (const surface of APPROVED_PROFILE_SURFACES) {
    const mutated = await pinSurface(surface, { beforeRegister: installContextEconomyToolsList });
    assert.notEqual(
      mutated.toolsList.sha256,
      committed.profiles[surface.id].toolsList.sha256,
      `${surface.id}: compaction leaked in and the pin did not notice`,
    );
  }
});

test("changedProfiles names exactly the profiles whose pinned bytes differ", () => {
  const tampered = structuredClone(committed);
  tampered.profiles.google_grouped.meta.queries[2].describe_tool.sha256 = "0".repeat(64);
  tampered.profiles.openai_v8.toolsList.sha256 = "1".repeat(64);
  const changed = changedProfiles(committed, tampered);
  assert.deepEqual([...changed.keys()].sort(), ["google_grouped", "openai_v8"]);
  assert.deepEqual(changed.get("google_grouped"), ["google_grouped.T3.describe_tool"]);
  assert.equal(changedProfiles(committed, committed).size, 0);
});
