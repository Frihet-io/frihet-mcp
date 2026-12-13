import assert from "node:assert/strict";
import { existsSync, readFileSync } from "node:fs";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";

import {
  DEMO_NOTEBOOK,
  LIVE_NOTEBOOK,
  checkNotebookText,
  checkReadmes,
  checkRepo,
  findSecrets,
  loadToolSets,
  requirementsMcpPin,
} from "../check-colab-notebooks.mjs";

const ROOT = resolve(dirname(fileURLToPath(import.meta.url)), "../..");
const read = (rel) => readFileSync(join(ROOT, rel), "utf8");
const exists = (rel) => existsSync(join(ROOT, rel));
const version = JSON.parse(read("package.json")).version;
const requirementsMcp = requirementsMcpPin(read("examples/colab/requirements-ci.txt"));
const toolSets = await loadToolSets(ROOT); // the built server's own tools/list (npm test builds first)
const ctx = { version, requirementsMcp, exists, ...toolSets };
const BADGE = "https://colab.research.google.com/github/Frihet-io/frihet-mcp/blob/main/examples/colab/";

const nbText = (name) => read(`examples/colab/${name}`);
/** Parse, let `fn` mutate the notebook, re-serialise, run the gate. */
const mutated = (name, fn, overrides = {}) => {
  const nb = JSON.parse(nbText(name));
  fn(nb);
  return checkNotebookText(JSON.stringify(nb, null, 1), name, { ...ctx, ...overrides });
};
const lastCode = (nb) => nb.cells.filter((c) => c.cell_type === "code").at(-1);
const appendCode = (nb, line) => lastCode(nb).source.push(`\n${line}`);
const expectFail = (problems, pattern) => assert.match(problems.join("\n"), pattern);

test("the committed notebooks, READMEs and pins pass the whole gate", async () => {
  assert.deepEqual(await checkRepo(ROOT, toolSets), []);
});

test("the read-only set comes from the built server, not a list in this gate", () => {
  const { readOnly, allTools } = toolSets;
  assert.ok(allTools.size > 100 && readOnly.size > 50 && readOnly.size < allTools.size);
  for (const name of ["get_business_context", "list_invoices", "list_expenses", "list_clients"]) assert.ok(readOnly.has(name), name);
  for (const name of ["delete_invoice", "create_invoice", "send_invoice", "create_client"]) assert.ok(allTools.has(name) && !readOnly.has(name), name);
});

test("a notebook with an output or an execution_count is rejected", () => {
  expectFail(mutated(DEMO_NOTEBOOK, (nb) => { nb.cells.find((c) => c.cell_type === "code").outputs = [{ output_type: "stream", name: "stdout", text: ["hi"] }]; }), /has 1 output/u);
  expectFail(mutated(DEMO_NOTEBOOK, (nb) => { nb.cells.find((c) => c.cell_type === "code").execution_count = 3; }), /execution_count must be null/u);
  expectFail(mutated(DEMO_NOTEBOOK, (nb) => { delete nb.cells.find((c) => c.cell_type === "code").outputs; }), /needs an outputs array/u);
});

test("structural damage is rejected: bad JSON, nbformat 3, missing ids, Colab output metadata, widgets, attachments", () => {
  expectFail(checkNotebookText("{not json", DEMO_NOTEBOOK, ctx), /invalid JSON/u);
  expectFail(mutated(DEMO_NOTEBOOK, (nb) => { nb.nbformat = 3; }), /nbformat must be 4/u);
  expectFail(mutated(DEMO_NOTEBOOK, (nb) => { delete nb.cells[0].id; }), /missing id/u);
  expectFail(mutated(DEMO_NOTEBOOK, (nb) => { nb.cells[1].id = nb.cells[0].id; }), /duplicate id/u);
  expectFail(mutated(DEMO_NOTEBOOK, (nb) => { nb.cells.find((c) => c.cell_type === "code").metadata = { colab: { outputId: "abc" } }; }), /outputId/u);
  expectFail(mutated(DEMO_NOTEBOOK, (nb) => { nb.metadata.widgets = {}; }), /widgets/u);
  expectFail(mutated(DEMO_NOTEBOOK, (nb) => { nb.cells[0].attachments = { "a.png": {} }; }), /attachments/u);
  expectFail(mutated(DEMO_NOTEBOOK, (nb) => { nb.cells[0].source = 5; }), /source must be/u);
});

test("a stale or missing server pin fails, so a release bump must update the notebooks", () => {
  expectFail(checkNotebookText(nbText(DEMO_NOTEBOOK), DEMO_NOTEBOOK, { ...ctx, version: "3.0.2" }), /must be @frihet\/mcp-server@3\.0\.2/u);
  expectFail(checkNotebookText(nbText(LIVE_NOTEBOOK), LIVE_NOTEBOOK, { ...ctx, version: "4.0.0" }), /must be @frihet\/mcp-server@4\.0\.0/u);
  expectFail(mutated(DEMO_NOTEBOOK, (nb) => { appendCode(nb, "# npx -y @frihet/mcp-server@latest"); }), /@frihet\/mcp-server@latest/u);
  expectFail(mutated(DEMO_NOTEBOOK, (nb) => { appendCode(nb, "# npx -y @frihet/mcp-server"); }), /launches @frihet\/mcp-server;/u);
  expectFail(mutated(DEMO_NOTEBOOK, (nb) => { for (const c of nb.cells) c.source = c.source.map((l) => l.replaceAll("@frihet/mcp-server@3.0.1", "")); }), /no `@frihet\/mcp-server@<version>` launch/u);
  expectFail(mutated(DEMO_NOTEBOOK, (nb) => { nb.cells[0].source.push(`\nUses @frihet/mcp-server@2.0.2.`); }), /markdown mentions/u);
});

test("pip pins must be exact and mcp must equal what CI executes", () => {
  expectFail(checkNotebookText(nbText(DEMO_NOTEBOOK), DEMO_NOTEBOOK, { ...ctx, requirementsMcp: "9.9.9" }), /differs from examples\/colab\/requirements-ci\.txt/u);
  expectFail(mutated(DEMO_NOTEBOOK, (nb) => { appendCode(nb, "%pip install -q requests"); }), /unpinned package "requests"/u);
  expectFail(mutated(DEMO_NOTEBOOK, (nb) => { appendCode(nb, "%pip install -q mcp"); }), /unpinned package "mcp"/u);
  assert.equal(requirementsMcpPin("# c\nmcp==1.2.3\nnbclient==1\n"), "1.2.3");
  assert.equal(requirementsMcpPin("mcp>=1\n"), null);
});

const POSITIVE_CONTROLS = {
  "private key": `-----BEGIN ${"OPENSSH"} PRIVATE KEY-----`, // assembled so scripts/no-public-leak.sh does not flag this file
  "github token": `ghp_${"a1B2".repeat(9)}`,
  "frihet api key": `fri_${"a1B2c3D4".repeat(3)}`,
  "sk- key": `sk-${"abcd1234".repeat(4)}`,
  "aws key id": `AKIA${"0123456789ABCDEF"}`,
  "google api key": `AIza${"a1B2c3D4e5".repeat(3)}XYZab`,
  "slack token": "xoxb-1234567890-abcdef",
  jwt: "eyJhbGciOiJIUzI1.eyJzdWIiOiIxMjM0NTY3.SflKxwRJSMeKKF2QT4fw",
  "bearer token": `Authorization: Bearer ${"abcd1234".repeat(4)}`,
  "credential assignment": 'api_key = "abcdefgh12345678"',
  IBAN: "DE89 3704 0044 0532 0130 00",
  "personal e-mail": "someone@gmail.com",
  "FRIHET_API_KEY assignment": "FRIHET_API_KEY=realvalue1234",
};

test("every secret pattern has a positive control and reports its name, not the value", () => {
  for (const [name, sample] of Object.entries(POSITIVE_CONTROLS)) {
    const hits = findSecrets(`some text ${sample} more`);
    assert.ok(hits.includes(name), `${name} not detected in ${JSON.stringify(sample)} (got ${hits})`);
    assert.ok(!hits.join().includes(sample));
  }
});

test("placeholders, the demo IBAN and example addresses are not secrets", () => {
  const clean = [
    "FRIHET_API_KEY=fri_your_key_here", "FRIHET_API_KEY=<key>", 'env={"FRIHET_API_KEY": API_KEY}', 'userdata.get("FRIHET_API_KEY")',
    "ES9121000418450200051332", "hola@example.com", "npx -y @frihet/mcp-server@3.0.1", "API_KEY = userdata.get('x')",
  ];
  for (const text of clean) assert.deepEqual(findSecrets(text), [], text);
});

test("a key leaked into a code cell, a markdown cell, cell metadata or a notebook-level field fails", () => {
  const leak = `fri_${"Zz9Yy8Xx7Ww6".repeat(2)}`;
  expectFail(mutated(LIVE_NOTEBOOK, (nb) => { appendCode(nb, `KEY = "${leak}"`); }), /secret-looking string: frihet api key/u);
  expectFail(mutated(DEMO_NOTEBOOK, (nb) => { nb.cells[0].source.push(`\nkey: ${leak}`); }), /frihet api key/u);
  expectFail(mutated(DEMO_NOTEBOOK, (nb) => { nb.cells[0].metadata = { note: leak }; }), /frihet api key/u);
  expectFail(mutated(DEMO_NOTEBOOK, (nb) => { nb.metadata.colab.name = leak; }), /frihet api key/u);
  expectFail(mutated(DEMO_NOTEBOOK, (nb) => { appendCode(nb, `import os; os.environ["FRIHET_API_KEY"] = "${leak}"`); }), /frihet api key|credential assignment/u);
  assert.ok(!mutated(LIVE_NOTEBOOK, (nb) => { appendCode(nb, `KEY = "${leak}"`); }).join("\n").includes(leak), "the report must not echo the secret");
});

test("notebook 02 cannot reach a write tool: literal, second call site, dynamic name or confirm", () => {
  expectFail(mutated(LIVE_NOTEBOOK, (nb) => { appendCode(nb, 'await read_only(s, "delete_invoice", {"id": "x"})'); }), /calls delete_invoice: not read-only/u);
  expectFail(mutated(LIVE_NOTEBOOK, (nb) => { appendCode(nb, 'await read_only(s, "create_client", {"name": "x"})'); }), /calls create_client: not read-only/u);
  expectFail(mutated(LIVE_NOTEBOOK, (nb) => { appendCode(nb, 'WRITES = ["send_invoice"]'); }), /mentions the non-read-only tool send_invoice/u);
  expectFail(mutated(LIVE_NOTEBOOK, (nb) => { appendCode(nb, 'await read_only(s, "no_such_tool")'); }), /no such tool on the built server/u);
  expectFail(mutated(LIVE_NOTEBOOK, (nb) => { appendCode(nb, 'await s.call_tool("list_invoices", {})'); }), /exactly one call_tool\( .* found 2/u);
  expectFail(mutated(LIVE_NOTEBOOK, (nb) => { appendCode(nb, 'await s.call_tool("de" + "lete_invoice", {"confirm": True})'); }), /exactly one call_tool\(|`confirm`/u);
  expectFail(mutated(LIVE_NOTEBOOK, (nb) => { appendCode(nb, 'args = {"confirm": True}'); }), /must not mention `confirm`/u);
  expectFail(mutated(LIVE_NOTEBOOK, (nb) => { for (const c of nb.cells) if (c.cell_type === "code") c.source = c.source.map((l) => l.replace("readOnlyHint", "title")); }), /after the guard/u);
  // Literal names stay clean, but the helper's guard is neutered in each way a refactor could do it.
  const neuter = (from, to) => mutated(LIVE_NOTEBOOK, (nb) => { for (const c of nb.cells) if (c.cell_type === "code") c.source = c.source.map((l) => l.replace(from, to)); });
  expectFail(neuter("if not (hint and hint.readOnlyHint):", "if False and not (hint and hint.readOnlyHint):"), /after the guard/u);
  expectFail(neuter("if not (hint and hint.readOnlyHint):", "if not (hint and hint.readOnlyHint) or True:"), /after the guard/u);
  expectFail(neuter("raise RuntimeError(f\"{name} is not", "pass  # raise RuntimeError(f\"{name} is not"), /after the guard/u);
  expectFail(neuter("raise RuntimeError(f\"{name} is not marked read-only; this notebook never calls it\")", "print(1)"), /after the guard/u);
  assert.deepEqual(neuter("hint = tools[name].annotations", "hint = tools[name].annotations  # kept"), [], "a harmless edit still passes");
  expectFail(mutated(LIVE_NOTEBOOK, (nb) => { for (const c of nb.cells) if (c.cell_type === "code") c.source = c.source.map((l) => l.replace(/read_only\(s, "[a-z_]+"/g, "other(s, \"x\"")); }), /calls no tool through read_only/u);
  // The same notebook against a server whose list_invoices stopped being read-only: the derived set decides.
  const shrunk = new Set([...toolSets.readOnly].filter((n) => n !== "list_invoices"));
  expectFail(checkNotebookText(nbText(LIVE_NOTEBOOK), LIVE_NOTEBOOK, { ...ctx, readOnly: shrunk }), /calls list_invoices: not read-only on the built server/u);
});

test("a NEW notebook cannot dodge the read-only rule by not being named 02", () => {
  const copy = JSON.parse(nbText(LIVE_NOTEBOOK));
  appendCode(copy, 'await read_only(s, "delete_invoice", {"id": "x"})');
  const raw = JSON.stringify(copy, null, 1).replaceAll("02-connect-your-account.ipynb", "03-extra.ipynb");
  expectFail(checkNotebookText(raw, "03-extra.ipynb", ctx), /calls delete_invoice: not read-only/u);
  const clean = JSON.stringify(JSON.parse(nbText(LIVE_NOTEBOOK)), null, 1).replaceAll("02-connect-your-account.ipynb", "03-extra.ipynb");
  assert.deepEqual(checkNotebookText(clean, "03-extra.ipynb", { ...ctx, exists: (r) => r.endsWith("03-extra.ipynb") || exists(r) }), [], "an unmodified copy under a new name is fine");
});

test("notebook 02 takes the key only from Colab Secrets and never prints it", () => {
  expectFail(mutated(LIVE_NOTEBOOK, (nb) => { appendCode(nb, 'SERVER_CMD = os.environ.get("FRIHET_MCP_CMD")'); }), /must use the pinned npx command/u);
  expectFail(mutated(LIVE_NOTEBOOK, (nb) => { appendCode(nb, "raise RuntimeError(res.content[0].text)"); }), /do not display server error payloads/u);
  expectFail(mutated(LIVE_NOTEBOOK, (nb) => { appendCode(nb, "import getpass; K = getpass.getpass()"); }), /must not come from input\(\)\/getpass/u);
  expectFail(mutated(LIVE_NOTEBOOK, (nb) => { appendCode(nb, 'import os; K = os.environ["FRIHET_API_KEY"]'); }), /must not come from/u);
  expectFail(mutated(LIVE_NOTEBOOK, (nb) => { appendCode(nb, "print(API_KEY)"); }), /never print the key/u);
  expectFail(mutated(LIVE_NOTEBOOK, (nb) => { appendCode(nb, 'print(f"using {params}")'); }), /never print the key/u);
  expectFail(mutated(LIVE_NOTEBOOK, (nb) => { for (const c of nb.cells) if (c.cell_type === "code") c.source = c.source.map((l) => l.replace('userdata.get("FRIHET_API_KEY")', '"x"')); }), /Colab Secrets/u);
});

test("notebook 01 stays zero-secret, demo-only and CI-overridable", () => {
  expectFail(mutated(DEMO_NOTEBOOK, (nb) => { appendCode(nb, "from google.colab import userdata"); }), /must not read secrets/u);
  expectFail(mutated(DEMO_NOTEBOOK, (nb) => { appendCode(nb, 'K = "FRIHET_API_KEY"'); }), /must not read secrets/u);
  expectFail(mutated(DEMO_NOTEBOOK, (nb) => { for (const c of nb.cells) if (c.cell_type === "code") c.source = c.source.map((l) => l.replace('"FRIHET_DEMO": "1"', '"X": "1"')); }), /FRIHET_DEMO/u);
  expectFail(mutated(DEMO_NOTEBOOK, (nb) => { for (const c of nb.cells) if (c.cell_type === "code") c.source = c.source.map((l) => l.replaceAll("FRIHET_MCP_CMD", "OTHER")); }), /honour FRIHET_MCP_CMD/u);
  // Mentioning the variable is not honouring it: CI would silently test the published package, not the local build.
  expectFail(mutated(DEMO_NOTEBOOK, (nb) => { for (const c of nb.cells) if (c.cell_type === "code") c.source = c.source.map((l) => l.replace('os.environ.get("FRIHET_MCP_CMD", ', "(")); }), /honour FRIHET_MCP_CMD via os\.environ\.get/u);
});

test("Colab badge URLs: wrong repo, wrong branch, missing file, missing self-badge, README gaps", () => {
  const colabReadme = read("examples/colab/README.md");
  const rootReadme = read("README.md");
  const base = { colabReadme, rootReadme, notebooks: [DEMO_NOTEBOOK, LIVE_NOTEBOOK], exists, version, requirementsMcp };
  assert.deepEqual(checkReadmes(base), []);
  expectFail(checkReadmes({ ...base, colabReadme: colabReadme.replaceAll("examples/colab/01-quickstart-demo.ipynb", "examples/colab/00-gone.ipynb") }), /missing file: .*00-gone/u);
  expectFail(checkReadmes({ ...base, colabReadme: colabReadme.replaceAll("Frihet-io/frihet-mcp/blob/main", "Frihet-io/frihet-mcp/blob/dev") }), /outside/u);
  expectFail(checkReadmes({ ...base, rootReadme: rootReadme.replaceAll("Frihet-io/frihet-mcp", "someone/else") }), /outside/u);
  expectFail(checkReadmes({ ...base, rootReadme: rootReadme.replaceAll(`${BADGE}01-quickstart-demo.ipynb`, "") }), /no "Open in Colab" link/u);
  expectFail(checkReadmes({ ...base, notebooks: [...base.notebooks, "03-new.ipynb"] }), /no badge URL for 03-new\.ipynb/u);
  expectFail(checkReadmes({ ...base, colabReadme: `${colabReadme}\nnpx -y @frihet/mcp-server@2.0.2` }), /must be @3\.0\.0|must be @/u);
  expectFail(checkReadmes({ ...base, colabReadme: `${colabReadme}\nmcp==0.0.1` }), /requirements-ci\.txt pins/u);
  expectFail(checkReadmes({ ...base, colabReadme: `${colabReadme}\nFRIHET_API_KEY=fri_${"a1B2c3D4".repeat(3)}` }), /frihet api key/u);
  expectFail(mutated(DEMO_NOTEBOOK, (nb) => { nb.cells[0].source = nb.cells[0].source.map((l) => l.replace(`${BADGE}01-quickstart-demo.ipynb`, `${BADGE}nope.ipynb`)); }), /missing file|its own Open-in-Colab badge/u);
});

test("CI runs the static gate and the headless execution of the notebooks", () => {
  const ci = read(".github/workflows/ci.yml");
  assert.match(ci, /node scripts\/check-colab-notebooks\.mjs\n\s+node scripts\/run-colab-notebooks\.mjs/u);
  const exec = read("scripts/run-colab-notebooks.mjs");
  assert.match(exec, /FRIHET_MCP_CMD = `node \$\{dist\}`/u);
  assert.match(exec, /requirements-ci\.txt/u);
  for (const line of read("examples/colab/requirements-ci.txt").split("\n").filter((l) => l && !l.startsWith("#"))) assert.match(line, /^[A-Za-z0-9_.-]+==\d[\w.]*$/u, `not an exact pin: ${line}`);
});
