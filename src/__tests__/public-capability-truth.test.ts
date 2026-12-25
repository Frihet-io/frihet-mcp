import assert from "node:assert/strict";
import { readdirSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { LOCAL_FULL_TOOLS, REMOTE_GROUPED_TOOLS } from "./helpers/surface-counts.js";

import {
  CAPABILITY_META_KEY,
  buildPublicCapabilityTruth,
} from "../capability-truth.js";
import {
  assertPublicCapabilityContract,
  capturePublicCapabilityContract,
  type PublicCapabilityContract,
} from "../public-capability-contract.js";

const EXPECTED = JSON.parse(
  readFileSync(
    fileURLToPath(
      new URL(
        "../../src/__tests__/fixtures/public-capability-contract.json",
        import.meta.url,
      ),
    ),
    "utf8",
  ),
) as PublicCapabilityContract;
const WRANGLER_TOML = readFileSync(
  fileURLToPath(
    new URL("../../workers/remote-mcp/wrangler.toml", import.meta.url),
  ),
  "utf8",
);
const ROOT_INDEX_SOURCE = readFileSync(
  fileURLToPath(new URL("../../src/index.ts", import.meta.url)),
  "utf8",
);
const WORKER_INDEX_SOURCE = readFileSync(
  fileURLToPath(
    new URL("../../workers/remote-mcp/src/index.ts", import.meta.url),
  ),
  "utf8",
);
const TOOL_SOURCE_DIRECTORY = fileURLToPath(
  new URL("../../src/tools/", import.meta.url),
);

const ALIAS_NAMES = new Set([
  "frihet_modelo_303_summary",
  "frihet_modelo_130_summary",
  "frihet_modelo_390_summary",
  "frihet_modelo_180_summary",
  "frihet_modelo_347_summary",
]);
const DISCOVERY_NAMES = new Set([
  "list_tool_groups",
  "search_tools",
  "describe_tool",
]);
// Labelled unavailable (public issue #442: the public API has no route for them) while their
// handlers keep the 404 fallback, so a call still answers "unavailable" and never a false success.
const UNAVAILABLE_WITH_FALLBACK = new Set([
  "send_einvoice",
  "get_einvoice_status",
  "validate_einvoice_xml",
  "export_datev",
]);

const DEFERRED_NAMES = new Set([
  "period_close",
  "period_reopen",
  "gestoria_message_send",
  "gestoria_messages_list",
  "gestoria_template_bulk_send",
  "create_reservation",
  "sync_channel",
]);

function canonicalRemoteTools(contract: PublicCapabilityContract) {
  return contract.surfaces.remoteGrouped.tools.filter(
    (tool) => !ALIAS_NAMES.has(tool.name) && !DISCOVERY_NAMES.has(tool.name),
  );
}

function backendGuardedNames(): Set<string> {
  const names = new Set<string>();
  for (const file of readdirSync(TOOL_SOURCE_DIRECTORY)) {
    if (!file.endsWith(".ts") || file === "backend-availability.ts") continue;
    const source = readFileSync(join(TOOL_SOURCE_DIRECTORY, file), "utf8");
    for (const match of source.matchAll(/withBackendGuard\(\s*"([^"]+)"/g)) {
      names.add(match[1]);
    }
  }
  return names;
}

function strictEInvoiceFallbackNames(): Set<string> {
  const source = readFileSync(join(TOOL_SOURCE_DIRECTORY, "einvoice.ts"), "utf8");
  const registrations = [...source.matchAll(/server\.registerTool\(\s*"([^"]+)"/g)];
  const names = new Set<string>();
  for (const [index, registration] of registrations.entries()) {
    const start = registration.index ?? 0;
    const end = registrations[index + 1]?.index ?? source.length;
    if (source.slice(start, end).includes("if (isNotFoundError(err))")) {
      names.add(registration[1]);
    }
  }
  return names;
}

function assertCallabilityMatchesRuntimeGuards(
  contract: PublicCapabilityContract,
  guarded = backendGuardedNames(),
  strictFallbacks = strictEInvoiceFallbackNames(),
): void {
  const runtimeChecked = new Set(
    canonicalRemoteTools(contract)
      .filter((tool) => tool.capability?.callability === "runtime_checked")
      .map((tool) => tool.name),
  );
  const expected = new Set(
    [...guarded].filter((name) => !DEFERRED_NAMES.has(name)),
  );
  for (const name of strictFallbacks) if (!UNAVAILABLE_WITH_FALLBACK.has(name)) expected.add(name);
  assert.deepEqual([...runtimeChecked].sort(), [...expected].sort());
  for (const name of UNAVAILABLE_WITH_FALLBACK) {
    assert.ok(strictFallbacks.has(name), `${name} lost its 404 fallback`);
    assert.equal(
      canonicalRemoteTools(contract).find((tool) => tool.name === name)?.capability?.callability,
      "unavailable",
    );
  }
}

const actualPromise = capturePublicCapabilityContract();

test("known deferred and unavailable operations fail closed", () => {
  assert.equal(buildPublicCapabilityTruth("period_close", {}).callability, "deferred");
  assert.equal(buildPublicCapabilityTruth("create_reservation", {}).callability, "deferred");
  assert.equal(buildPublicCapabilityTruth("ksef_submit", {}).callability, "unavailable");
});

test("generated remote profiles match the committed Worker configuration", () => {
  assert.equal(
    [...WRANGLER_TOML.matchAll(/^FRIHET_TOOL_MODE\s*=\s*"grouped"$/gm)].length,
    1,
    "only the full Worker profile opts into grouped mode",
  );
  assert.match(
    WRANGLER_TOML,
    /^FRIHET_OPENAI_MODE\s*=\s*"true"$/m,
    "OpenAI Worker profile must remain explicitly scoped",
  );
  assert.match(
    ROOT_INDEX_SOURCE,
    /localMcpSurfaceComposition\(openaiMode, toolMode === "grouped", claudeMode(?:, googleMode(?:, museMode)?)?\)/,
  );
  assert.match(
    WORKER_INDEX_SOURCE,
    /const groupedMode = !openaiMode && toolMode === "grouped"/,
  );
});

test("catalogue membership never becomes an unconditional available claim", () => {
  const truth = buildPublicCapabilityTruth("list_invoices", { readOnlyHint: true });
  assert.equal(truth.registered, true);
  assert.equal(truth.callability, "api_dependent");
  assert.notEqual(truth.callability as string, "available");
  assert.equal(CAPABILITY_META_KEY, "io.frihet/capability");
});

test("external side effects are explicit and closed by default", () => {
  const send = buildPublicCapabilityTruth("send_invoice", {});
  assert.equal(send.externalInteraction, true);
  assert.deepEqual(send.externalSideEffects, [
    "email_or_invitation",
    "webhook_delivery_or_configuration",
    "fiscal_or_einvoice_submission",
  ]);

  const read = buildPublicCapabilityTruth("list_invoices", { readOnlyHint: true });
  assert.equal(read.externalInteraction, false);
  assert.deepEqual(read.externalSideEffects, []);
});

test("real SDK surfaces match the generated public capability contract", async () => {
  const actual = await actualPromise;
  assert.doesNotThrow(() => assertPublicCapabilityContract(actual, EXPECTED));
  assert.deepEqual(
    Object.fromEntries(
      Object.entries(actual.surfaces).map(([name, surface]) => [
        name,
        {
          tools: surface.tools.length,
          resources: surface.resources.length,
          prompts: surface.prompts.length,
        },
      ]),
    ),
    {
      localFull: { tools: LOCAL_FULL_TOOLS, resources: 11, prompts: 10 },
      remoteGrouped: { tools: REMOTE_GROUPED_TOOLS, resources: 7, prompts: 10 },
      openaiFull: { tools: 33, resources: 0, prompts: 0 },
    },
  );
});

test("full-surface action hints expose destructive and external effects", async () => {
  const { tools } = (await actualPromise).surfaces.remoteGrouped;
  const byName = new Map(tools.map((tool) => [tool.name, tool]));

  assert.deepEqual(byName.get("send_invoice")?.annotations, {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: true,
  });
  assert.deepEqual(byName.get("frihet_portal_domain_verify")?.annotations, {
    readOnlyHint: false,
    destructiveHint: true,
    idempotentHint: false,
    openWorldHint: true,
  });
  for (const name of ["send_einvoice", "face_submit", "ticketbai_submit"]) {
    assert.deepEqual(byName.get(name)?.annotations, {
      readOnlyHint: false,
      destructiveHint: true,
      idempotentHint: false,
      openWorldHint: true,
    });
  }
  assert.deepEqual(byName.get("einvoice_export")?.annotations, {
    readOnlyHint: false,
    destructiveHint: false,
    idempotentHint: true,
    openWorldHint: false,
  });
  assert.equal(byName.get("einvoice_export")?.capability?.writesFrihet, true);
  assert.equal(byName.get("delete_webhook")?.annotations?.openWorldHint, true);
  assert.equal(byName.get("refund_sale")?.capability?.externalInteraction, true);
  assert.deepEqual(byName.get("refund_sale")?.capability?.externalSideEffects, [
    "money_movement",
  ]);

  const externalNames = tools
    .filter((tool) => tool.capability?.externalInteraction)
    .map((tool) => tool.name)
    .sort();
  assert.deepEqual(externalNames, [
    "create_client",
    "create_credit_note",
    "create_expense",
    "create_invoice",
    "create_product",
    "create_quote",
    "create_webhook",
    "delete_invoice",
    "delete_quote",
    "delete_webhook",
    "duplicate_invoice",
    "face_status",
    "face_submit",
    "frihet_portal_domain_add",
    "frihet_portal_domain_remove",
    "frihet_portal_domain_verify",
    "frihet_tax_id_vies_lookup",
    "gestoria_message_send",
    "gestoria_template_bulk_send",
    "invite_team_member",
    "issue_invoice",
    "log_client_activity",
    "mark_invoice_paid",
    "refund_sale",
    "run_recurring_now",
    "send_einvoice",
    "send_invoice",
    "send_quote",
    "sync_channel",
    "test_webhook",
    "ticketbai_submit",
    "update_client",
    "update_expense",
    "update_invoice",
    "update_product",
    "update_quote",
    "update_webhook",
    "verifactu_resubmit",
  ]);
});

test("canonical callability classes remain conservative and exhaustive", async () => {
  const contract = await actualPromise;
  const counts: Record<string, number> = {};
  for (const tool of canonicalRemoteTools(contract)) {
    const callability = tool.capability?.callability;
    assert.ok(callability);
    counts[callability] = (counts[callability] ?? 0) + 1;
  }
  // 180/415/418/425/AIEM/200/202 moved runtime_checked → unavailable: Frihet-ERP
  // has no route for them (publicApi.ts serves fiscal/modelo/{303,130,390,347}
  // only; no /igic/* and no /is/* route).
  // onboarding_status / onboarding_persona_set withdrawn via #124: removed
  // entirely from the catalogue instead of being runtime_checked, so the
  // runtime_checked count drops by 2 (their inner withBackendGuard still
  // exists in src/tools/onboarding.ts and remains the reference pattern).
  // list_purchase_orders / get_purchase_order (ADR 0027 S2, read-only GET routes) are
  // api_dependent: +2 over the 100 above. W4 adds five API-dependent operations:
  // payment link, headless issuance, invoice series, quote PDF and bank suggestions.
  // #440: gestoria_aging_consolidated moves from deferred to runtime_checked
  // (live route, contract tested in gestoria-aging-contract.test.ts).
  // send_einvoice, get_einvoice_status, validate_einvoice_xml and export_datev moved
  // runtime_checked → unavailable (public issue #442): the public API has no route for them.
  assert.deepEqual(counts, {
    api_dependent: 107,
    runtime_checked: 37,
    deferred: 7,
    unavailable: 12,
  });
  const deferred = canonicalRemoteTools(contract)
    .filter((tool) => tool.capability?.callability === "deferred")
    .map((tool) => tool.name)
    .sort();
  assert.deepEqual(deferred, [...DEFERRED_NAMES].sort());
  assertCallabilityMatchesRuntimeGuards(contract);
});

test("grouped discovery returns the same public truth as tools/list", async () => {
  const contract = await actualPromise;
  const listed = contract.surfaces.remoteGrouped.tools.find(
    (tool) => tool.name === "send_invoice",
  );
  assert.ok(listed);
  assert.deepEqual(contract.surfaces.remoteGrouped.discovery, {
    searchTools: listed,
    describeTool: listed,
  });
  for (const name of DISCOVERY_NAMES) {
    assert.equal(
      contract.surfaces.remoteGrouped.tools.find((tool) => tool.name === name)
        ?.capability?.canonicalOperation,
      name,
    );
  }
});

test("mutation: resource-count drift turns the generated gate red", async () => {
  const actual = structuredClone(await actualPromise);
  actual.surfaces.remoteGrouped.resources.pop();
  assert.throws(() => assertPublicCapabilityContract(actual, EXPECTED));
});

test("mutation: external-side-effect annotation drift turns the gate red", async () => {
  const actual = structuredClone(await actualPromise);
  const sendInvoice = actual.surfaces.remoteGrouped.tools.find(
    (tool) => tool.name === "send_invoice",
  );
  assert.ok(sendInvoice?.annotations);
  sendInvoice.annotations.openWorldHint = false;
  assert.throws(() => assertPublicCapabilityContract(actual, EXPECTED));
});

test("mutation: catalogue/capability conflation turns the gate red", async () => {
  const actual = structuredClone(await actualPromise);
  const listInvoices = actual.surfaces.remoteGrouped.tools.find(
    (tool) => tool.name === "list_invoices",
  );
  assert.ok(listInvoices?.capability);
  (listInvoices.capability as { callability: string }).callability = "available";
  assert.throws(() => assertPublicCapabilityContract(actual, EXPECTED));
});

test("mutation: runtime-guard/callability drift turns the semantic check red", async () => {
  const actual = await actualPromise;
  const guarded = backendGuardedNames();
  guarded.delete("get_modelo_303_summary");
  assert.throws(() =>
    assertCallabilityMatchesRuntimeGuards(
      actual,
      guarded,
      strictEInvoiceFallbackNames(),
    ),
  );

  const strictFallbacks = strictEInvoiceFallbackNames();
  strictFallbacks.delete("send_einvoice");
  assert.throws(() =>
    assertCallabilityMatchesRuntimeGuards(
      actual,
      backendGuardedNames(),
      strictFallbacks,
    ),
  );
});

test("mutation: grouped discovery truth drift turns the generated gate red", async () => {
  const actual = structuredClone(await actualPromise);
  const discovery = actual.surfaces.remoteGrouped.discovery;
  assert.ok(discovery?.searchTools.capability);
  delete discovery.searchTools.capability;
  assert.throws(() => assertPublicCapabilityContract(actual, EXPECTED));
});

/* The deferred set agrees with the committed OpenAPI (#447) */

interface OpenApiOperation { operationId?: string; "x-frihet-availability"?: string }
const OPENAPI = JSON.parse(
  readFileSync(fileURLToPath(new URL("../../workers/remote-mcp/public/openapi.json", import.meta.url)), "utf8"),
) as { paths: Record<string, Record<string, OpenApiOperation>> };

/** Every operation the committed OpenAPI marks deferred, and the tool that calls it. */
const OPENAPI_DEFERRED_TOOLS: Readonly<Record<string, string>> = {
  createStayReservations: "create_reservation",
  syncStayChannel: "sync_channel",
};

/**
 * Deferred tools whose route the committed OpenAPI does not mark deferred, and why.
 * "absent": the OpenAPI has no operation at the route the tool calls.
 * "documented": the OpenAPI documents the route without the deferred marker.
 */
const DEFERRED_WITHOUT_OPENAPI_MARKER: Readonly<Record<string, "absent" | "documented">> = {
  period_close: "absent",
  period_reopen: "absent",
  gestoria_message_send: "absent",
  gestoria_messages_list: "absent",
  gestoria_template_bulk_send: "absent",
  // gestoria_aging_consolidated was the "documented" exception: its route, POST /v1/gestoria/aging,
  // is live in the OpenAPI. Since #440 it follows that contract and is runtime_checked, so it is
  // no longer deferred and no longer an exception.
};

function openApiOperations(): Array<{ method: string; path: string; operation: OpenApiOperation }> {
  const out: Array<{ method: string; path: string; operation: OpenApiOperation }> = [];
  for (const [path, item] of Object.entries(OPENAPI.paths)) {
    for (const [method, operation] of Object.entries(item)) {
      if (operation && typeof operation === "object" && typeof operation.operationId === "string") {
        out.push({ method: method.toUpperCase(), path, operation });
      }
    }
  }
  return out;
}

/** The OpenAPI operation whose method and path template match a recorded request. */
function operationFor(request: string) {
  const [method, pathname] = request.split(" ");
  return openApiOperations().find((op) =>
    op.method === method &&
    new RegExp(`^${op.path.replace(/[.*+?^$()|[\]\\]/g, "\\$&").replace(/\\?\{[^}]+\\?\}/g, "[^/]+")}$`).test(pathname),
  );
}

/**
 * Calls each tool once through the real client against a fetch that answers 501, and records its
 * requests. `names` null calls every registered tool.
 */
async function recordedRequests(names: readonly string[] | null): Promise<Map<string, string[]>> {
  const { registerAllTools } = await import("../tools/register-all.js");
  const { FrihetClient } = await import("../client.js");
  const handlers = new Map<string, (args: Record<string, unknown>) => Promise<unknown>>();
  registerAllTools(
    { registerTool: (name: string, _config: unknown, handler: (args: Record<string, unknown>) => Promise<unknown>) => { handlers.set(name, handler); }, registerPrompt() {}, registerResource() {} } as never,
    new FrihetClient("fri_synthetic_not_a_credential", "https://api.example.test/v1", { maxRetries: 0 }),
  );
  const args = { type: "quarterly", periodId: "p_1", reason: "r", confirm: true, workspaceId: "w_1", workspaceIds: ["w_1"], parentType: "invoice", parentId: "i_1", body: "b", templateId: "t_1", clientWorkspaceIds: ["w_1"], propertyId: "p_1", checkIn: "2027-01-01", checkOut: "2027-01-02", guestCount: 1, channelId: "c_1", direction: "push" };
  const seen = new Map<string, string[]>();
  const originalFetch = globalThis.fetch;
  try {
    for (const name of names ?? [...handlers.keys()]) {
      const requests: string[] = [];
      globalThis.fetch = (async (url: string | URL, init?: RequestInit) => {
        requests.push(`${init?.method ?? "GET"} ${new URL(String(url)).pathname}`);
        return new Response(JSON.stringify({ error: "NOT_IMPLEMENTED" }), { status: 501, headers: { "content-type": "application/json" } });
      }) as typeof fetch;
      const handler = handlers.get(name);
      assert.ok(handler, `${name} is not registered`);
      await handler(args);
      seen.set(name, requests);
    }
  } finally {
    globalThis.fetch = originalFetch;
  }
  return seen;
}

const deferredTools = (contract: PublicCapabilityContract) =>
  canonicalRemoteTools(contract).filter((tool) => tool.capability?.callability === "deferred").map((tool) => tool.name).sort();

test("every operation the committed OpenAPI marks deferred is named, and only those", () => {
  const marked = openApiOperations()
    .filter((op) => op.operation["x-frihet-availability"] === "deferred")
    .map((op) => op.operation.operationId!)
    .sort();
  assert.ok(marked.length > 0, "the OpenAPI marks no operation deferred: the probe is broken");
  assert.deepEqual(marked, Object.keys(OPENAPI_DEFERRED_TOOLS).sort());
});

test("each OpenAPI-deferred operation is called by a tool in the deferred set, and that tool calls exactly that operation", async () => {
  const contract = await actualPromise;
  const deferred = new Set(deferredTools(contract));
  const requests = await recordedRequests(Object.values(OPENAPI_DEFERRED_TOOLS));
  for (const [operationId, tool] of Object.entries(OPENAPI_DEFERRED_TOOLS)) {
    assert.ok(deferred.has(tool), `${tool} calls the deferred operation ${operationId} but is not labelled deferred`);
    const calls = requests.get(tool)!;
    assert.equal(calls.length, 1, `${tool} sent ${calls.length} requests: ${calls.join(", ")}`);
    assert.equal(operationFor(calls[0]!)?.operation.operationId, operationId, `${tool} called ${calls[0]}`);
  }
});

test("no tool outside the deferred set calls an operation the OpenAPI marks deferred", async () => {
  const contract = await actualPromise;
  const deferred = new Set(deferredTools(contract));
  const requests = await recordedRequests(null);
  const callers = new Map<string, string[]>();
  for (const [tool, calls] of requests) {
    for (const call of calls) {
      const operation = operationFor(call);
      if (operation?.operation["x-frihet-availability"] !== "deferred") continue;
      const id = operation.operation.operationId!;
      callers.set(id, [...(callers.get(id) ?? []), tool]);
    }
  }
  // Every handler ran, and the probe saw the mapped callers: an empty or partial probe is not a pass.
  assert.ok(requests.size > 100, `only ${requests.size} handlers were called`);
  assert.deepEqual(
    Object.fromEntries([...callers].map(([id, tools]) => [id, [...new Set(tools)].sort()]).sort()),
    Object.fromEntries(Object.entries(OPENAPI_DEFERRED_TOOLS).map(([id, tool]) => [id, [tool]]).sort()),
    "each operation the OpenAPI marks deferred is called only by its mapped deferred tool",
  );
  for (const tools of callers.values()) for (const tool of tools) assert.ok(deferred.has(tool), `${tool} is not labelled deferred`);
});

test("every deferred tool maps to an OpenAPI-deferred operation or is a named exception, and each exception still holds", async () => {
  const contract = await actualPromise;
  const deferred = deferredTools(contract);
  const mapped = new Set(Object.values(OPENAPI_DEFERRED_TOOLS));
  assert.deepEqual(
    deferred.filter((name) => !mapped.has(name)),
    Object.keys(DEFERRED_WITHOUT_OPENAPI_MARKER).sort(),
    "a deferred tool is neither mapped nor a named exception, or an exception is no longer deferred",
  );
  const requests = await recordedRequests(Object.keys(DEFERRED_WITHOUT_OPENAPI_MARKER));
  for (const [tool, reason] of Object.entries(DEFERRED_WITHOUT_OPENAPI_MARKER)) {
    const calls = requests.get(tool)!;
    assert.equal(calls.length, 1, `${tool} sent ${calls.length} requests: ${calls.join(", ")}`);
    const operation = operationFor(calls[0]!);
    assert.notEqual(operation?.operation["x-frihet-availability"], "deferred", `${tool}: the OpenAPI now marks ${calls[0]} deferred; map it`);
    assert.equal(operation ? "documented" : "absent", reason, `${tool} calls ${calls[0]}`);
  }
});
