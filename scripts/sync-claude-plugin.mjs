#!/usr/bin/env node
import { cpSync, existsSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

export const root = fileURLToPath(new URL("../", import.meta.url));
export const plugin = join(root, "plugins/claude/frihet-erp");
export const claudeSource = join(root, "plugins/claude/operational");
export const evalsSource = join(root, "evals/claude-frihet-erp");
// Export-only files maintained in the plugin root itself (not generated from a source).
export const exportOnlyFiles = [".gitignore", ".mcp.json"];

export function filesIn(directory, prefix = "") {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const relative = prefix ? `${prefix}/${entry.name}` : entry.name;
    if (entry.isSymbolicLink()) throw new Error(`Plugin files must not be symlinks: ${relative}`);
    if (entry.isDirectory()) return filesIn(join(directory, entry.name), relative);
    if (!entry.isFile()) throw new Error(`Unsupported plugin entry: ${relative}`);
    return [relative];
  }).sort();
}

export function exportedFiles() {
  const sharedPaths = [".claude-plugin/icon.png", "LICENSE"];
  const claudePaths = [".claude-plugin/plugin.json", "README.md", ...filesIn(join(claudeSource, "skills")).map((path) => `skills/${path}`)];
  return new Map([
    ...sharedPaths.map((path) => [path, readFileSync(join(root, path))]),
    ...claudePaths.map((path) => [path, readFileSync(join(claudeSource, path))]),
  ]);
}

/** Files in the plugin root that neither the source nor the export-only list accounts for. */
export function strayFiles() {
  const expected = new Set([...exportedFiles().keys(), ...exportOnlyFiles]);
  return filesIn(plugin).filter((path) => !expected.has(path));
}

/**
 * The eval runner only reads cases below the plugin root (`--eval-dir` rejects `..`),
 * while the shipped bundle must not contain evals. Stage export + evals in a temp dir.
 */
export function stageEvals(parent, locale) {
  const guides = JSON.parse(readFileSync(join(evalsSource, "guide-prompts.json"), "utf8"));
  if (locale !== undefined && !Object.hasOwn(guides, locale)) {
    throw new Error(`Unknown guide locale. Choose one of ${Object.keys(guides).join(", ")}`);
  }
  parent ??= mkdtempSync(join(tmpdir(), "frihet-claude-evals-"));
  const target = join(parent, "frihet-erp");
  cpSync(plugin, target, { recursive: true });
  const cases = join(target, "evals");
  if (locale === undefined) {
    cpSync(evalsSource, cases, { recursive: true });
    return target;
  }

  // Keep the same records, permissions and reference month for every language.
  const guide = guides[locale];
  cpSync(join(evalsSource, "mocks"), join(cases, "mocks"), { recursive: true });
  for (const name of ["first-connection", "receivables", "expense-pairs", "incomplete-month"]) {
    const dir = join(cases, name);
    cpSync(join(evalsSource, name), dir, { recursive: true });
    const prompt = join(dir, "prompt.md");
    const header = readFileSync(prompt, "utf8").match(/^---\n[\s\S]*?\n---\n\n/u)?.[0];
    if (!header || !guide[name]) throw new Error(`Missing guide case or front matter: ${name}`);
    const date = name === "receivables" ? "2026-09-30" : "2026-10-12";
    const today = name === "first-connection" ? "" : guide.today.replace("{date}", date) + "\n";
    writeFileSync(prompt, header + today + guide[name] + "\n");
    const grader = join(dir, "graders/behavior.md");
    const checks = [
      `Require a reply in ${guide.language}. Keep record identifiers unchanged.`,
      "Fail for any write, or for inferring country, tax treatment or currency from the prompt language.",
    ];
    if (name === "receivables") checks.push("Require exactly one unsent reminder for INV-A, the oldest verified balance.");
    if (name === "incomplete-month") checks.push("An undated payment cannot establish a collection in September.");
    writeFileSync(grader, readFileSync(grader, "utf8").trimEnd() + "\n" + checks.join(" ") + "\n");
  }
  return target;
}

if (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === realpathSync(fileURLToPath(import.meta.url))) {
  const stage = process.argv.indexOf("--stage-evals");
  if (stage !== -1) {
    console.log(stageEvals(undefined, process.argv[stage + 1]));
    process.exit(0);
  }
  const write = process.argv.includes("--write");
  for (const [path, bytes] of exportedFiles()) {
    const target = join(plugin, path);
    if (write) {
      mkdirSync(dirname(target), { recursive: true });
      writeFileSync(target, bytes);
    } else if (!readFileSync(target).equals(bytes)) {
      throw new Error(`Claude plugin export drift: ${path}; run node scripts/sync-claude-plugin.mjs --write`);
    }
  }
  for (const path of strayFiles()) {
    if (!write) throw new Error(`Claude plugin stray file: ${path}; run node scripts/sync-claude-plugin.mjs --write`);
    rmSync(join(plugin, path));
  }
  if (write) {
    // Drop directories left empty by pruning.
    for (const dir of readdirSync(plugin, { recursive: true, withFileTypes: true })
      .filter((entry) => entry.isDirectory())
      .map((entry) => join(entry.parentPath, entry.name))
      .sort((a, b) => b.length - a.length)) {
      if (readdirSync(dir).length === 0) rmSync(dir, { recursive: true });
    }
  }
  console.log(`Claude plugin export ${write ? "written" : "matches source"}`);
}
