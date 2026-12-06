/**
 * The full remote host composes the shared MCP surface exactly like
 * `FrihetMCP.init()` in ../index.ts, with the profile and tool mode bound in
 * wrangler.toml. Tax identifiers and bank identifiers must not reach the MCP
 * client from that host either.
 */
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { resolveWorkerAccessProfile } from "../oauth-profile.ts";
// Root build output: the strip-only test runner cannot load the root client
// source, and CI builds the root package before the Worker suite runs.
import { registerMcpSurface, remoteMcpSurfaceComposition } from "../../../../dist/server-composition.js";
import { resolveToolMode } from "../../../../dist/tool-exposure.js";
import type { IFrihetClient } from "../../../../dist/client-interface.js";

const TAX_ID = "B99887766";
const IBAN = "ES7620770024003102575766";

/** Top-level [vars] of the deployed full host (wrangler.toml). */
function fullHostVars(): Record<string, string> {
  const toml = readFileSync(new URL("../../wrangler.toml", import.meta.url), "utf8");
  const block = toml.split(/^\[vars\]\s*$/mu)[1]?.split(/^\[/mu)[0] ?? "";
  return Object.fromEntries([...block.matchAll(/^(FRIHET_[A-Z_]+)\s*=\s*"([^"]*)"/gmu)].map((m) => [m[1]!, m[2]!]));
}

const api = new Proxy({}, {
  get: (_target, method) => async () => {
    const client = { id: "client_synthetic", name: "Synthetic SL", taxId: TAX_ID, nif: TAX_ID, notes: `NIF ${TAX_ID}` };
    if (method === "listClients") return { data: [client], total: 1, limit: 20, offset: 0 };
    if (method === "listBankAccounts") {
      return { data: [{ id: "bank_synthetic", alias: "Main", iban: IBAN, accountNumber: IBAN, currency: "EUR" }], total: 1, limit: 20, offset: 0 };
    }
    return client;
  },
}) as IFrihetClient;

test("full remote host: client and bank reads withhold tax ids and full IBANs", async () => {
  const vars = fullHostVars();
  const profile = resolveWorkerAccessProfile(vars);
  assert.equal(profile, "full", "wrangler.toml [vars] binds the full host");
  const openaiMode = profile === "openai";
  const groupedMode = !openaiMode && resolveToolMode({ FRIHET_TOOL_MODE: vars.FRIHET_TOOL_MODE }) === "grouped";

  const server = new McpServer({ name: "full-host-privacy", version: "1.0.0" });
  registerMcpSurface(
    server as unknown as Parameters<typeof registerMcpSurface>[0],
    api,
    remoteMcpSurfaceComposition(openaiMode, groupedMode, profile === "claude"),
  );
  const client = new Client({ name: "full-host-privacy-client", version: "1.0.0" });
  const [ct, st] = InMemoryTransport.createLinkedPair();
  await Promise.all([client.connect(ct), server.connect(st)]);
  try {
    const clients = await client.callTool({ name: "list_clients", arguments: {} });
    assert.notEqual(clients.isError, true, JSON.stringify(clients.content));
    assert.doesNotMatch(JSON.stringify(clients), new RegExp(TAX_ID, "iu"));
    assert.match(JSON.stringify(clients), /Synthetic SL/u);

    const accounts = await client.callTool({ name: "list_bank_accounts", arguments: {} });
    assert.notEqual(accounts.isError, true, JSON.stringify(accounts.content));
    assert.doesNotMatch(JSON.stringify(accounts), new RegExp(IBAN, "iu"));
    const account = ((accounts.structuredContent as Record<string, unknown>).data as Record<string, unknown>[])[0]!;
    assert.equal(account.ibanLast4, "5766");
  } finally {
    await Promise.allSettled([client.close(), server.close()]);
  }
});
