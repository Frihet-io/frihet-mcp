import assert from "node:assert/strict";
import { register } from "node:module";
import { test } from "node:test";

// Reuse the existing TypeScript transform hook; no OAuth entrypoint is loaded.
register("./support/production-index-loader.mjs", import.meta.url);
const { FrihetClient } = await import("../client.ts");

test("Worker inherits FACe receipt unwrapping and keeps consultation a GET", async (t) => {
  const calls = [];
  const submission = { status: "submitted", numeroRegistro: "TEST-WORKER-FACE", codigo: "0", descripcion: "Registrada", idempotent: true };
  const status = { numeroRegistro: "TEST-WORKER-FACE", estadoTramitacion: null, codigo: null, descripcion: null, motivo: null };
  t.mock.method(globalThis, "fetch", async (url, init) => {
    calls.push({ url, method: init.method, body: init.body });
    return new Response(JSON.stringify({ data: init.method === "GET" ? status : submission, meta: { requestId: "synthetic" } }));
  });
  const client = new FrihetClient("fri_synthetic", "https://api.frihet.io/v1");
  assert.deepEqual(await client.faceSubmit({ invoiceId: "inv/worker", mode: "mock" }), submission);
  assert.deepEqual(await client.faceStatus({ invoiceId: "inv/worker" }), status);
  assert.deepEqual(calls, [
    { url: "https://api.frihet.io/v1/invoices/inv%2Fworker/face/submit", method: "POST", body: '{"mode":"mock"}' },
    { url: "https://api.frihet.io/v1/invoices/inv%2Fworker/face/status", method: "GET", body: undefined },
  ]);
});
