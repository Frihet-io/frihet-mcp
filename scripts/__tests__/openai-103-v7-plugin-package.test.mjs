import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { execFileSync } from "node:child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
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

test("1.0.3 / v7 skills avoid 'Use when' frontmatter truncation and cover all 37 tools without unapproved names", () => {
  const submission = readJson("marketplace/openai-1.0.3/chatgpt-app-submission.json");
  const expectedTools = new Set(Object.keys(submission.tools));
  assert.equal(expectedTools.size, 37);

  const outOfScopeTools = new Set([
    "delete_product",
    "update_invoice",
    "delete_invoice",
    "send_invoice",
    "mark_invoice_paid",
    "update_quote",
    "delete_expense",
    "delete_vendor",
    "delete_client",
    "list_transactions",
    "list_bank_accounts",
  ]);
  const covered = new Set();
  for (const skillName of EXPECTED_SKILLS) {
    const rel = `marketplace/openai-1.0.3/skills/${skillName}/SKILL.md`;
    const md = readFileSync(join(root, rel), "utf8");
    const { description, body } = parseFrontmatterDescription(md, rel);
    assert.doesNotMatch(description, /\bUse (?:when|after)\b/i, `${rel} description still leaks 'Use when/after'`);
    assert.ok(description.length <= 220, `${rel} frontmatter description too long (${description.length})`);
    const [supportedSection = "", ...restSections] = body.split(/^## 1\./mu);
    const workflowSection = restSections.join("## 1.");
    for (const [, token] of supportedSection.matchAll(/`([a-z0-9_]+)`/gu)) {
      assert.ok(!outOfScopeTools.has(token), `${rel} Supported tools lists out-of-scope tool ${token}`);
      if (expectedTools.has(token)) covered.add(token);
    }
    for (const [, token] of workflowSection.matchAll(/`([a-z]+_[a-z0-9_]+)`/gu)) {
      if (outOfScopeTools.has(token)) continue;
      if (token.includes("_")) {
        assert.ok(expectedTools.has(token) || ["client_created", "product_created", "product_updated", "quote_updated", "quote_created", "expense_created", "expense_updated", "client_updated", "invoice_created"].includes(token) || !/^(?:list|get|create|update|delete|search|send|mark|apply|duplicate|log|run)_/u.test(token), `${rel} references unexpected tool token ${token}`);
      }
    }
  }
  assert.deepEqual([...covered].sort(), [...expectedTools].sort());
});

test("package-openai-plugin-103.py builds deterministic 9-entry frihet-1.0.3.zip with valid 512x512 PNGs without mutating frozen 1.0.2 assets", () => {
  const frozenBefore = ["marketplace/openai/plugin.json", "marketplace/openai/chatgpt-app-submission.json"].map((p) =>
    createHash("sha256").update(readFileSync(join(root, p))).digest("hex"),
  );
  const scratchDir = mkdtempSync(join(tmpdir(), "frihet-103-zip-"));
  try {
    const zipPath = execFileSync("python3", ["scripts/package-openai-plugin-103.py", scratchDir], {
      cwd: root,
      encoding: "utf8",
    }).trim();
    assert.ok(existsSync(zipPath), `Expected ZIP at ${zipPath}`);
    const first = createHash("sha256").update(readFileSync(zipPath)).digest("hex");
    execFileSync(
      "python3",
      [
        "-c",
        `import json, sys, zipfile
with zipfile.ZipFile(sys.argv[1], "r") as zf:
    expected = {
        "plugin.json", "mcp.json",
        "assets/frihet-composer.png", "assets/frihet-composer-dark.png", "assets/frihet-directory-dark.png",
        "skills/frihet-workspace/SKILL.md", "skills/invoices-and-quotes/SKILL.md",
        "skills/expenses-and-vendors/SKILL.md", "skills/clients-crm/SKILL.md",
    }
    assert set(zf.namelist()) == expected, f"Unexpected ZIP entries: {zf.namelist()}"
    for name in expected:
        if name.endswith(".png"):
            data = zf.read(name)
            assert data[:8] == b"\\x89PNG\\r\\n\\x1a\\n"
            assert int.from_bytes(data[16:20], "big") == 512
            assert int.from_bytes(data[20:24], "big") == 512
`,
        zipPath,
      ],
      { cwd: root, stdio: "pipe" },
    );
    const secondZip = execFileSync("python3", ["scripts/package-openai-plugin-103.py", scratchDir], {
      cwd: root,
      encoding: "utf8",
    }).trim();
    const second = createHash("sha256").update(readFileSync(secondZip)).digest("hex");
    assert.equal(first, second, "1.0.3 ZIP archive must be deterministic");
  } finally {
    rmSync(scratchDir, { recursive: true, force: true });
  }
  const frozenAfter = ["marketplace/openai/plugin.json", "marketplace/openai/chatgpt-app-submission.json"].map((p) =>
    createHash("sha256").update(readFileSync(join(root, p))).digest("hex"),
  );
  assert.deepEqual(frozenBefore, frozenAfter);
});
