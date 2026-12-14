import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import Ajv2020 from "ajv/dist/2020.js";

const rootUrl = new URL("../../", import.meta.url);
const root = fileURLToPath(rootUrl);
const readJson = (rel) => JSON.parse(readFileSync(new URL(rel, rootUrl), "utf8"));

const EXPECTED_SKILLS = [
  "clients-crm",
  "expenses-and-vendors",
  "frihet-workspace",
  "invoices-and-quotes",
];

function parseFrontmatterDescription(markdown, skillPath) {
  const match = markdown.match(/^---\n([\s\S]*?)\n---\n([\s\S]*)$/u);
  assert.ok(match, `${skillPath} must start with YAML frontmatter`);
  const [, rawFrontmatter, body] = match;
  const descMatch = rawFrontmatter.match(/^description:\s*>-\n((?:  [^\n]+\n?)+)/mu);
  assert.ok(descMatch, `${skillPath} frontmatter must declare folded description`);
  const description = descMatch[1]
    .split("\n")
    .map((line) => line.trim())
    .filter(Boolean)
    .join(" ");
  return { description, body };
}

test("generate-openai-103-submission --check passes parity and official JSON schema", () => {
  execFileSync(process.execPath, ["scripts/generate-openai-103-submission.mjs", "--check"], {
    cwd: root,
    stdio: "pipe",
  });
  const schema = readJson("marketplace/openai/chatgpt-app-submission.v1.schema.json");
  const submission = readJson("marketplace/openai-1.0.3/chatgpt-app-submission.json");
  const ajv = new Ajv2020({ allErrors: true, strict: true });
  const validate = ajv.compile(schema);
  assert.equal(validate(submission), true, JSON.stringify(validate.errors));
  assert.equal(Object.keys(submission.tools).length, 37);
});

test("1.0.3 / v7 plugin manifest enforces bilingual ASO metadata, 30-char limits, and privacy rules", () => {
  const plugin = readJson("marketplace/openai-1.0.3/plugin.json");
  const mcp = readJson("marketplace/openai-1.0.3/mcp.json");
  const openai = plugin.extensions["com.openai"];
  const listing = openai.interface;

  assert.equal(plugin.name, "frihet");
  assert.equal(plugin.version, "1.0.3");
  assert.equal(listing.displayName, "Frihet: Facturas & Invoicing");
  assert.ok(listing.displayName.length <= 30, `displayName length ${listing.displayName.length} > 30`);
  assert.equal(listing.shortDescription, "Facturas, gastos, CRM & ERP");
  assert.ok(listing.shortDescription.length <= 30, `shortDescription length ${listing.shortDescription.length} > 30`);

  const es = openai.publication.translations["es-ES"];
  assert.equal(es.subtitle, "Facturas, gastos, CRM y ERP");
  assert.ok(es.subtitle.length <= 30);

  assert.equal(plugin.keywords.length, 25);
  for (const kw of ["factura", "facturas", "facturacion", "invoices", "irpf", "igic"]) {
    assert.ok(plugin.keywords.includes(kw), `Missing bilingual ASO keyword ${kw}`);
  }

  assert.doesNotMatch(listing.longDescription, /VICTOR BERTHELIUS PATO/i);
  assert.doesNotMatch(es.description, /VICTOR BERTHELIUS PATO/i);
  assert.match(openai.publication.release_notes, /VICTOR BERTHELIUS PATO/);
  assert.equal(listing.defaultPrompt.length, 3);
  assert.equal(mcp.mcpServers.frihet.url, "https://openai-mcp.frihet.io/mcp");
});

test("1.0.3 / v7 skills avoid 'Use when' frontmatter truncation and cover all 37 tools", () => {
  const submission = readJson("marketplace/openai-1.0.3/chatgpt-app-submission.json");
  const expectedTools = new Set(Object.keys(submission.tools));
  assert.equal(expectedTools.size, 37);

  const covered = new Set();
  for (const skillName of EXPECTED_SKILLS) {
    const rel = `marketplace/openai-1.0.3/skills/${skillName}/SKILL.md`;
    const md = readFileSync(join(root, rel), "utf8");
    const { description, body } = parseFrontmatterDescription(md, rel);
    assert.doesNotMatch(description, /\bUse (?:when|after)\b/i, `${rel} description still leaks 'Use when/after'`);
    assert.ok(description.length <= 220, `${rel} frontmatter description too long (${description.length})`);
    const [supportedSection = ""] = body.split(/^## 1\./mu);
    for (const [, token] of supportedSection.matchAll(/`([a-z0-9_]+)`/gu)) {
      if (expectedTools.has(token)) covered.add(token);
    }
  }
  assert.deepEqual([...covered].sort(), [...expectedTools].sort());
});

test("package-openai-plugin-103.py builds deterministic frihet-1.0.3.zip without mutating frozen 1.0.2 assets", () => {
  const frozenBefore = ["marketplace/openai/plugin.json", "marketplace/openai/chatgpt-app-submission.json"].map((p) =>
    createHash("sha256").update(readFileSync(join(root, p))).digest("hex"),
  );
  try {
    const zipPath = execFileSync("python3", ["scripts/package-openai-plugin-103.py"], {
      cwd: root,
      encoding: "utf8",
    }).trim();
    assert.ok(existsSync(zipPath), `Expected ZIP at ${zipPath}`);
    const first = createHash("sha256").update(readFileSync(zipPath)).digest("hex");
    const secondZip = execFileSync("python3", ["scripts/package-openai-plugin-103.py"], {
      cwd: root,
      encoding: "utf8",
    }).trim();
    const second = createHash("sha256").update(readFileSync(secondZip)).digest("hex");
    assert.equal(first, second, "1.0.3 ZIP archive must be deterministic");
  } finally {
    rmSync(join(root, "marketplace/openai-1.0.3/dist"), { recursive: true, force: true });
  }
  const frozenAfter = ["marketplace/openai/plugin.json", "marketplace/openai/chatgpt-app-submission.json"].map((p) =>
    createHash("sha256").update(readFileSync(join(root, p))).digest("hex"),
  );
  assert.deepEqual(frozenBefore, frozenAfter);
});
