import { mkdtempSync as make, rmSync } from "node:fs";

const made = [];
process.on("exit", () => {
  for (const dir of made) rmSync(dir, { recursive: true, force: true });
});

/** `fs.mkdtempSync`, but the folder is removed when the test file ends. */
export function mkdtempSync(prefix) {
  const dir = make(prefix);
  made.push(dir);
  return dir;
}
