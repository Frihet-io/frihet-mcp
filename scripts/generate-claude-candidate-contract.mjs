#!/usr/bin/env node
// Writes the Claude candidate fixture and keeps FIXTURE_SHA256 in scripts/claude-hosted-acceptance.mjs
// in step with it. --check fails when the fixture drifts from the capture or the pin from the fixture;
// --check-pin checks only the pin and needs no build.
import { createHash } from "node:crypto";
import { realpathSync } from "node:fs";
import { readFile, writeFile } from "node:fs/promises";
import { fileURLToPath } from "node:url";

export const FIXTURE_PATH = new URL("../src/__tests__/fixtures/claude-candidate-contract.json", import.meta.url);
export const ACCEPTANCE_PATH = new URL("./claude-hosted-acceptance.mjs", import.meta.url);
const PIN_LINE = /^const FIXTURE_SHA256 = "([0-9a-f]{64})";$/gm;

export const sha256 = (bytes) => createHash("sha256").update(bytes).digest("hex");

/** The pinned digest; throws unless the source holds exactly one well-formed pin line. */
export function readFixturePin(source) {
  const matches = [...source.matchAll(PIN_LINE)];
  if (matches.length !== 1) {
    throw new Error(`expected exactly one 'const FIXTURE_SHA256 = "<64 hex>";' line in the acceptance script, found ${matches.length}`);
  }
  return matches[0][1];
}

/** The source with its single pin line set to `digest`. */
export function writeFixturePin(source, digest) {
  if (!/^[0-9a-f]{64}$/.test(digest)) throw new Error(`not a sha256 hex digest: ${digest}`);
  readFixturePin(source);
  return source.replace(PIN_LINE, `const FIXTURE_SHA256 = "${digest}";`);
}

/** null when the pin equals the sha256 of the fixture bytes, else the reason. */
export function fixturePinDrift(fixtureBytes, acceptanceSource) {
  const actual = sha256(fixtureBytes);
  const pinned = readFixturePin(acceptanceSource);
  return actual === pinned
    ? null
    : `FIXTURE_SHA256 in scripts/claude-hosted-acceptance.mjs is ${pinned}, but the fixture hashes to ${actual}; run npm run generate:claude-candidate`;
}

async function main() {
  if (process.argv.includes("--check-pin")) {
    // Pin only: no build needed, so CI runs it before the suites.
    const drift = fixturePinDrift(await readFile(FIXTURE_PATH), await readFile(ACCEPTANCE_PATH, "utf8"));
    if (drift) throw new Error(drift);
    console.log("Claude candidate fixture digest pin in step");
    return;
  }
  const { captureClaudeCandidateContract, serializeClaudeCandidateContract } = await import("../dist/claude-candidate-contract.js");
  const captured = await captureClaudeCandidateContract();
  const serialized = serializeClaudeCandidateContract(captured);
  const acceptance = await readFile(ACCEPTANCE_PATH, "utf8");
  if (process.argv.includes("--check")) {
    const fixture = await readFile(FIXTURE_PATH);
    if (fixture.toString("utf8") !== serialized) {
      throw new Error("Claude candidate descriptor drift; regenerate and review the SDK capture");
    }
    const drift = fixturePinDrift(fixture, acceptance);
    if (drift) throw new Error(drift);
    console.log(`Claude candidate matches: ${captured.catalogue.canonicalOperations} operations, ${Object.keys(captured.catalogue.aliases).length} aliases, ${captured.resources.local.length}/${captured.resources.remote.length} local/remote resources, ${captured.prompts.length} prompts; fixture digest pin in step`);
  } else {
    // Validate the pin line before touching anything: a bad acceptance script writes nothing.
    const pinned = writeFixturePin(acceptance, sha256(Buffer.from(serialized, "utf8")));
    await writeFile(FIXTURE_PATH, serialized);
    if (pinned !== acceptance) await writeFile(ACCEPTANCE_PATH, pinned);
    console.log(`Wrote ${fileURLToPath(FIXTURE_PATH)} and its digest pin`);
  }
}

if (process.argv[1] && fileURLToPath(import.meta.url) === realpathSync(process.argv[1])) await main();
