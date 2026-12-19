import { mkdtempSync as make, rmSync } from "node:fs";

const made = [];
process.on("exit", () => {
  for (const dir of made) rmSync(dir, { recursive: true, force: true });
});

/** Makes a temporary folder and removes it, with all it has, when the process exits. A process killed by a signal leaves it. */
export function mkdtempSync(prefix) {
  const dir = make(prefix);
  made.push(dir);
  return dir;
}
