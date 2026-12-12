#!/usr/bin/env node
import { cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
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
export function stageEvals(parent = mkdtempSync(join(tmpdir(), "frihet-claude-evals-"))) {
  const target = join(parent, "frihet-erp");
  cpSync(plugin, target, { recursive: true });
  cpSync(evalsSource, join(target, "evals"), { recursive: true });
  return target;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  if (process.argv.includes("--stage-evals")) {
    console.log(stageEvals());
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
