/**
 * The README badge and both banner images state the size of the catalogue.
 * They are edited by hand, so this test compares the number and the noun.
 */

import { describe, test } from "node:test";
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";

const root = (path: string) => fileURLToPath(new URL(`../../${path}`, import.meta.url));
const read = (path: string) => readFileSync(root(path), "utf8");

function badge(): { count: string; noun: string } {
  const match = /badge\/catalogue-(\d+)_(operations)-/u.exec(read("README.md"));
  assert.ok(match, "README has no catalogue badge");
  return { count: match[1], noun: match[2] };
}

function banner(path: string): { count: string; noun: string } {
  const matches = [...read(path).matchAll(/&#x2713;\s+(\d+)\s+(?:canonical\s+)?(operations|tools)\b/gu)];
  assert.equal(matches.length, 1, `${path} must state the count exactly once`);
  return { count: matches[0][1], noun: matches[0][2] };
}

describe("catalogue size on the README badge and the banners", () => {
  for (const path of ["assets/banner.svg", "assets/banner-light.svg"]) {
    test(`${path} states the number and noun of the README badge`, () => {
      assert.deepEqual(banner(path), badge());
    });
  }
});
