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

const EXPECTED_TRANSLATION_LOCALES = [
  "da-DK",
  "de-DE",
  "el-GR",
  "es-ES",
  "fi-FI",
  "fr-FR",
  "hu-HU",
  "it-IT",
  "ja-JP",
  "nb-NO",
  "nl-NL",
  "pl-PL",
  "pt-BR",
  "ro-RO",
  "sv-SE",
  "tr-TR",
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

test("generate-openai-104-submission --check passes parity and official JSON schema", () => {
  execFileSync(process.execPath, ["scripts/generate-openai-104-submission.mjs", "--check"], {
    cwd: root,
    stdio: "pipe",
  });
  const schema = readJson("marketplace/openai/chatgpt-app-submission.v1.schema.json");
  const submission = readJson("marketplace/openai-1.0.4/chatgpt-app-submission.json");
  const ajv = new Ajv2020({ allErrors: true, strict: true });
  const validate = ajv.compile(schema);
  assert.equal(validate(submission), true, JSON.stringify(validate.errors));
  assert.equal(Object.keys(submission.tools).length, 37);
});

test("1.0.4 global plugin manifest opens worldwide distribution, aligns brand identity, and translates all 16 non-English Frihet locales", () => {
  const plugin = readJson("marketplace/openai-1.0.4/plugin.json");
  const mcp = readJson("marketplace/openai-1.0.4/mcp.json");
  const openai = plugin.extensions["com.openai"];
  const listing = openai.interface;
  const pub = openai.publication;

  assert.equal(plugin.name, "frihet");
  assert.equal(plugin.version, "1.0.4");
  assert.equal(listing.displayName, "Frihet");
  assert.ok(listing.displayName.length <= 30, `displayName length ${listing.displayName.length} > 30`);
  assert.equal(listing.shortDescription, "Invoices, expenses, CRM & ERP");
  assert.ok(listing.shortDescription.length <= 30, `shortDescription length ${listing.shortDescription.length} > 30`);
  assert.equal(listing.brandColor, "#171717");
  assert.equal(listing.brandColorDark, "#F5F5F5");

  assert.deepEqual(pub.countries, []);
  assert.deepEqual(Object.keys(pub.translations).sort(), EXPECTED_TRANSLATION_LOCALES);

  const bannedUserCopy = /\b(?:pyme|pymes|sme|smes|small business|verifactu|holded|aut[oó]nomos)\b|71\s+(?:countries|pa[ií]ses)|\b3[137]\s+tools\b|VICTOR BERTHELIUS PATO/iu;
  assert.doesNotMatch(plugin.description, bannedUserCopy);
  assert.doesNotMatch(listing.longDescription, bannedUserCopy);
  assert.doesNotMatch(listing.longDescription, /\b(?:IRPF|IVA|IGIC|AEAT)\b/u);

  for (const [locale, entry] of Object.entries(pub.translations)) {
    assert.equal(typeof entry.subtitle, "string", `${locale} missing subtitle`);
    assert.ok(!entry.subtitle.includes("\n") && !entry.subtitle.includes("\t"), `${locale} subtitle must be single line`);
    assert.ok(entry.subtitle.length >= 1 && entry.subtitle.length <= 30, `${locale} subtitle length ${entry.subtitle.length} out of range`);
    assert.equal(typeof entry.description, "string", `${locale} missing description`);
    assert.ok(entry.description.length >= 100 && entry.description.length <= 4000, `${locale} description length ${entry.description.length} out of range`);
    assert.ok(!/[\t\x00-\x09\x0B-\x1F\x7F]/u.test(entry.description), `${locale} description has unsupported control characters`);
    assert.doesNotMatch(entry.description, bannedUserCopy, `${locale} description contains disallowed branding or legal copy`);
    if (locale !== "es-ES") {
      assert.doesNotMatch(entry.description, /\b(?:IRPF|IVA|IGIC|AEAT)\b/u, `${locale} description leaks local Spanish tax acronyms`);
    }
  }

  for (const kw of plugin.keywords) {
    assert.doesNotMatch(kw, /^(?:pymes?|autonomos|irpf|iva|igic|verifactu|holded)$/iu, `Global keyword list must omit ${kw}`);
  }
  assert.match(pub.release_notes, /VICTOR BERTHELIUS PATO/);
  assert.equal(listing.defaultPrompt.length, 3);
  for (const prompt of listing.defaultPrompt) {
    assert.ok(prompt.length <= 128);
    assert.doesNotMatch(prompt, /\b(?:IRPF|IVA|IGIC)\b/u);
  }
  assert.equal(mcp.mcpServers.frihet.url, "https://openai-mcp.frihet.io/mcp");
});

test("1.0.4 skills declare 17-language jurisdiction-neutral guidance and cover all 37 tools", () => {
  const submission = readJson("marketplace/openai-1.0.4/chatgpt-app-submission.json");
  const expectedTools = new Set(Object.keys(submission.tools));
  assert.equal(expectedTools.size, 37);

  const covered = new Set();
  for (const skillName of EXPECTED_SKILLS) {
    const rel = `marketplace/openai-1.0.4/skills/${skillName}/SKILL.md`;
    const md = readFileSync(join(root, rel), "utf8");
    const { description, body } = parseFrontmatterDescription(md, rel);
    assert.doesNotMatch(description, /\bUse (?:when|after)\b/i, `${rel} description still leaks 'Use when/after'`);
    assert.ok(description.length <= 220, `${rel} frontmatter description too long (${description.length})`);
    assert.match(body, /17 Frihet languages/u, `${rel} must declare 17-language support`);
    assert.match(body, /never infer(?:ring)? (?:country|tax jurisdiction)/iu, `${rel} must avoid inferring tax jurisdiction from chat language`);
    const [supportedSection = ""] = body.split(/^## 1\./mu);
    for (const [, token] of supportedSection.matchAll(/`([a-z0-9_]+)`/gu)) {
      if (expectedTools.has(token)) covered.add(token);
    }
  }
  assert.deepEqual([...covered].sort(), [...expectedTools].sort());
});

test("package-openai-plugin-104.py builds deterministic 9-entry frihet-1.0.4.zip without mutating frozen 1.0.2 or 1.0.3 assets", () => {
  const guarded = [
    "marketplace/openai/plugin.json",
    "marketplace/openai/chatgpt-app-submission.json",
    "marketplace/openai-1.0.3/plugin.json",
    "marketplace/openai-1.0.3/chatgpt-app-submission.json",
  ];
  const before = guarded.map((p) => createHash("sha256").update(readFileSync(join(root, p))).digest("hex"));
  const scratchDir = mkdtempSync(join(tmpdir(), "frihet-104-zip-"));
  try {
    const zipPath = execFileSync("python3", ["scripts/package-openai-plugin-104.py", scratchDir], {
      cwd: root,
      encoding: "utf8",
    }).trim();
    assert.ok(existsSync(zipPath), `Expected ZIP at ${zipPath}`);
    const first = createHash("sha256").update(readFileSync(zipPath)).digest("hex");
    execFileSync(
      "python3",
      [
        "-c",
        `import sys, zipfile
with zipfile.ZipFile(sys.argv[1], "r") as zf:
    expected = {
        "plugin.json", "mcp.json",
        "assets/frihet-composer.png", "assets/frihet-composer-dark.png", "assets/frihet-directory-dark.png",
        "skills/frihet-workspace/SKILL.md", "skills/invoices-and-quotes/SKILL.md",
        "skills/expenses-and-vendors/SKILL.md", "skills/clients-crm/SKILL.md",
    }
    assert set(zf.namelist()) == expected, f"Unexpected ZIP entries: {zf.namelist()}"
`,
        zipPath,
      ],
      { cwd: root, stdio: "pipe" },
    );
    const secondZip = execFileSync("python3", ["scripts/package-openai-plugin-104.py", scratchDir], {
      cwd: root,
      encoding: "utf8",
    }).trim();
    const second = createHash("sha256").update(readFileSync(secondZip)).digest("hex");
    assert.equal(first, second, "1.0.4 ZIP archive must be deterministic");
  } finally {
    rmSync(scratchDir, { recursive: true, force: true });
  }
  const after = guarded.map((p) => createHash("sha256").update(readFileSync(join(root, p))).digest("hex"));
  assert.deepEqual(before, after);
});
