/**
 * #400 part 1: the per-stage timing summary reaches the shutdown log, and only in a bounded form.
 */
import { test } from "node:test";
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { log } from "../logger.js";

const entry = path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "index.js");

test("the shutdown log of a real stdio process carries the per-stage summary", async (t) => {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) if (v !== undefined && !k.startsWith("FRIHET")) env[k] = v;
  env.FRIHET_DEMO = "1";
  const child = spawn(process.execPath, [entry], { env, stdio: ["pipe", "pipe", "pipe"] });
  const killer = setTimeout(() => child.kill("SIGKILL"), 20_000);
  t.after(() => { clearTimeout(killer); child.kill("SIGKILL"); });
  let out = "";
  let err = "";
  child.stdout.on("data", (d) => { out += d; });
  child.stderr.on("data", (d) => { err += d; });
  const exited = new Promise((resolve) => child.on("exit", resolve));
  const send = (m: object) => child.stdin.write(JSON.stringify({ jsonrpc: "2.0", ...m }) + "\n");
  const answered = async (id: number) => {
    for (let i = 0; i < 400; i++) {
      if (out.split("\n").some((l) => l.startsWith("{") && JSON.parse(l).id === id)) return;
      await new Promise((r) => setTimeout(r, 25));
    }
    throw new Error(`no answer to ${id}: ${err.slice(-500)}`);
  };

  send({ id: 1, method: "initialize", params: { protocolVersion: "2025-06-18", capabilities: {}, clientInfo: { name: "t", version: "0" } } });
  await answered(1);
  send({ method: "notifications/initialized" });
  send({ id: 2, method: "tools/call", params: { name: "list_invoices", arguments: {} } });
  await answered(2);
  child.kill("SIGTERM");
  await exited;

  const line = err.split("\n").filter((l) => l.startsWith("{")).map((l) => JSON.parse(l))
    .find((l) => l.operation === "shutdown_metrics");
  assert.ok(line, `no shutdown_metrics line in: ${err.slice(-500)}`);
  const summary = line.metadata.stageTelemetry;
  assert.ok(summary, JSON.stringify(line));
  assert.ok(summary.totalSamples >= 1);
  assert.ok(summary.stages.upstream_api.count >= 1);
  assert.ok(Number.isInteger(summary.stages.upstream_api.p95Ms));
});

test("only closed stage names and rounded non-negative numbers cross the log boundary", (t) => {
  const lines: string[] = [];
  t.mock.method(console, "error", (s: string) => { lines.push(s); });
  log({
    level: "info",
    message: "shutdown",
    operation: "shutdown_metrics",
    metadata: {
      stageTelemetry: {
        totalSamples: 3,
        dominantStage: "secret@example.com",
        stages: {
          upstream_api: { count: 2, p95Ms: 12.6, maxMs: -1, totalMs: "9", coldP95Ms: null, note: "secret@example.com" },
          "secret@example.com": { count: 1 },
        },
        extra: "secret@example.com",
      },
    },
  });
  const summary = JSON.parse(lines[0]).metadata.stageTelemetry;
  assert.deepEqual(summary, {
    totalSamples: 3,
    dominantStage: null,
    stages: { upstream_api: { count: 2, p95Ms: 13, coldP95Ms: null } },
  });
  assert.ok(!lines[0].includes("secret"));
});
